import { configDir, fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { buildChromiumArgs, closePipeBrowsers, DedicatedBrowser, ReadOnlyPage, stopDedicatedBrowser } from "../src/browser/context.mjs";

import {
  loadCredentials,
  loadCredentialsFromOciVault,
  getAuthStatus,
  saveCredentials,
  deleteCredentials,
} from "../src/core/keychain.mjs";
import {
  createVpnHelperClient,
  createMoodleVpnFallback,
  VPN_OWNER,
} from "../src/core/vpn.mjs";
import { createAuthCircuitBreaker } from "../src/core/auth-breaker.mjs";
import {
  resolveVpnSocketPath,
  resolveCredentialBackend,
  resolveOciVaultSourceConfig,
} from "../src/core/runtime-config.mjs";
import { loadCourseFolderConfig } from "../src/core/config.mjs";
import { installReadOnlyRouteGuard } from "../src/core/safety.mjs";
import { checkMoodleLoggedIn } from "../src/sources/moodle.mjs";
import { enterWebClassViaHoppii } from "../src/sources/webclass.mjs";

const SAMPLE_CERT = "b".repeat(64);
const yieldWait = () => new Promise((r) => setTimeout(r, 5));

async function startLinuxMockHelper(behavior = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-linux-vpn-sock-"));
  const socketPath = path.join(tmpDir, "helper.sock");
  const state = {
    running: Boolean(behavior.initialRunning),
    owner: behavior.initialOwner || null,
    startPayloads: [],
    stopCalls: 0,
    attachCalls: 0,
    statusCalls: 0,
    activeLeases: new Set(),
  };
  let activeSocket = null;
  const openSockets = new Set();

  const server = net.createServer((socket) => {
    openSockets.add(socket);
    socket.on("close", () => {
      openSockets.delete(socket);
      for (const lease of [...state.activeLeases]) {
        if (lease.socket === socket) state.activeLeases.delete(lease);
      }
    });
    let buffer = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed);
        if (msg.type === "status") {
          state.statusCalls++;
          socket.write(
            `${JSON.stringify({
              type: "status",
              version: "1.0.0-linux",
              capabilities: behavior.capabilities ?? ["stop_owned", "attach", "circuit_breaker", "vault_credentials"],
              state: state.running ? "connected" : "disconnected",
              running: state.running,
              owner: state.owner,
              clients: [
                ...(state.owner ? [state.owner] : []),
                ...[...state.activeLeases].map((l) => l.id),
              ],
              recentLogs: [],
            })}\n`
          );
        } else if (msg.type === "start") {
          state.startPayloads.push(msg);
          if (typeof behavior.onStart === "function") {
            activeSocket = socket;
            behavior.onStart({ msg, socket, state });
          } else {
            activeSocket = socket;
            state.running = true;
            state.owner = msg.owner || VPN_OWNER;
            socket.write(`${JSON.stringify({ type: "started" })}\n`);
            socket.write(`${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`);
          }
        } else if (msg.type === "attach") {
          state.attachCalls++;
          if (behavior.disconnectOnAttach) state.running = false;
          if (behavior.rejectAttach) {
            socket.write(`${JSON.stringify({ type: "error", code: "ATTACH_REJECTED" })}\n`);
          } else if (!state.running) {
            socket.write(`${JSON.stringify({ type: "error", code: "SESSION_NOT_CONNECTED", message: "No connected session." })}\n`);
          } else {
            const leaseId = `lease:test-${state.attachCalls}`;
            state.activeLeases.add({ id: leaseId, socket });
            socket.write(`${JSON.stringify({ type: "attached", client: leaseId })}\n`);
          }
        } else if (msg.type === "stop_owned" && activeSocket === socket && msg.owner === state.owner) {
          state.stopCalls++;
          state.running = false;
          state.owner = null;
          socket.write(`${JSON.stringify({ type: "stopped", ok: true, wasRunning: true, state: "disconnected" })}\n`);
          socket.write(`${JSON.stringify({ type: "exit", code: 0 })}\n`);
          socket.end();
          activeSocket = null;
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    socketPath,
    state,
    async close() {
      for (const s of openSockets) {
        try { s.destroy(); } catch {}
      }
      await new Promise((r) => server.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("login failure does not expose the value from Playwright's fill call log", { timeout: 30_000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const login = "https://cms.cis.k.hosei.ac.jp/login/index.php";
  await page.setContent(`<form action="${login}"><input id="u"><input type="password" disabled id="p"><button>Login</button></form>`);
  const armed = [];
  const readOnly = new ReadOnlyPage({
    url: () => login,
    locator: selector => page.locator(selector),
    fill: (selector, value) => page.fill(selector, value, { timeout: 500 }),
  }, { allowLoginPost: frame => armed.push(frame) });
  await assert.rejects(readOnly.submitLoginForm({
    userSelector: "#u", passSelector: "#p", submitSelector: "button",
    username: "dummy-user", password: "dummy-password",
  }), error => {
    assert.equal(error.code, "SESSION_REQUIRED");
    assert.doesNotMatch(error.stack + JSON.stringify(error), /dummy-user|dummy-password/);
    return true;
  });
  assert.equal(await page.inputValue("#u"), "dummy-user");
  assert.deepEqual(armed, [null]);
});

test("Linux OCI Vault credential loader passes OCID via stdin, never exposes secrets, and reports auth status", () => {
  const runtimeConfig = {
    credential_backend: "oci_vault",
    oci_python: "/opt/oci-venv/bin/python",
    credentials: {
      webclass: {
        username: "sample-user",
        secret_ocid: "ocid1.vaultsecret.oc1.ap-tokyo-1.example-sso",
      },
      moodle: {
        username: "sample-user",
        secret_ocid: "ocid1.vaultsecret.oc1.ap-tokyo-1.example-moodle",
      },
    },
  };

  const calls = [];
  const fakeExec = (bin, args, opts) => {
    calls.push({ bin, args, input: JSON.parse(opts.input) });
    return "dummy-vault-secret";
  };

  const creds = loadCredentials("webclass", {
    platform: "linux",
    env: {},
    runtimeConfig,
    exec: fakeExec,
  });
  assert.deepEqual(creds, { username: "sample-user", password: "dummy-vault-secret" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "/opt/oci-venv/bin/python");
  assert.equal(calls[0].input.secret_ocid, "ocid1.vaultsecret.oc1.ap-tokyo-1.example-sso");

  const status = getAuthStatus({ platform: "linux", env: {}, runtimeConfig });
  assert.equal(status.webclass.configured, true);
  assert.equal(status.webclass.username, "sample-user");
  assert.equal(status.webclass.backend, "oci_vault");
  assert.equal(status.moodle.configured, true);

  // Unconfigured source returns null
  const missing = loadCredentialsFromOciVault("moodle", {
    env: {},
    runtimeConfig: {},
    exec: fakeExec,
  });
  assert.equal(missing, null);

  // Error from helper surfaces sanitized code without leaking secrets
  assert.throws(
    () =>
      loadCredentials("moodle", {
        platform: "linux",
        env: {},
        runtimeConfig,
        exec: () => {
          const e = new Error("command failed");
          e.stderr = JSON.stringify({
            code: "CREDENTIAL_NOT_CONFIGURED",
            message: "credential-not-configured: secret not found",
          });
          throw e;
        },
      }),
    (err) => err.code === "CREDENTIAL_NOT_CONFIGURED"
  );

  // saveCredentials and deleteCredentials are rejected on Linux (no plaintext storage)
  assert.throws(
    () => saveCredentials("webclass", "sample-user", "secret", { platform: "linux", env: { UNIVERSITY_FETCH_CONFIG_DIR: configDir }, runtimeConfig: {}, exec: assert.fail }),
    (err) => err.code === "UNSUPPORTED_OPERATION"
  );
  assert.throws(
    () => deleteCredentials("webclass", { platform: "linux", env: { UNIVERSITY_FETCH_CONFIG_DIR: configDir }, runtimeConfig: {}, exec: assert.fail }),
    (err) => err.code === "UNSUPPORTED_OPERATION"
  );
});

test("VPN client with vault_credentials skips client credential read and omits password in start", async () => {
  const helper = await startLinuxMockHelper();
  try {
    let readCredsCalled = 0;
    let reachable = false;
    const client = createVpnHelperClient({ socketPath: helper.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "linux",
      probe: async () => reachable,
      readCredentials: async () => {
        readCredsCalled++;
        return null;
      },
      resolveCert: async () => SAMPLE_CERT,
      wait: async () => {
        reachable = true;
        await yieldWait();
      },
      idleTimeoutMs: 0,
    });

    const result = await vpn.withMoodleFallback(async () => "moodle-ok");
    assert.equal(result, "moodle-ok");
    assert.equal(readCredsCalled, 0);
    assert.equal(helper.state.startPayloads.length, 1);
    const startMsg = helper.state.startPayloads[0];
    assert.equal("password" in startMsg, false);
    assert.equal("username" in startMsg, false);
    assert.equal("trustedCert" in startMsg, false);
    assert.equal(startMsg.mode, "split");
    assert.equal(helper.state.stopCalls, 1);
  } finally {
    await helper.close();
  }
});

test("VPN client on Linux does NOT fall back to full mode when split tunnel cannot reach Moodle", async () => {
  const helper = await startLinuxMockHelper();
  try {
    const client = createVpnHelperClient({ socketPath: helper.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "linux",
      probe: async () => false,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 60,
      probeIntervalMs: 10,
    });

    await assert.rejects(
      vpn.withMoodleFallback(async () => "never"),
      (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "tunnel_unreachable"
    );
    assert.equal(helper.state.startPayloads.length, 1);
    assert.equal(helper.state.startPayloads[0].mode, "split");
  } finally {
    await helper.close();
  }
});

test("VPN client distinguishes CIRCUIT_OPEN, CREDENTIAL_NOT_CONFIGURED, and CREDENTIAL_FETCH_FAILED", async () => {
  const cases = [
    {
      helperCode: "CIRCUIT_OPEN",
      helperMsg: "VPN circuit breaker is open (890s remaining).",
      expectedReason: "circuit_open",
    },
    {
      helperCode: "CREDENTIAL_NOT_CONFIGURED",
      helperMsg: "credential-not-configured: OCI Vault secret missing.",
      expectedReason: "credential_not_configured",
    },
    {
      helperCode: "CREDENTIAL_FETCH_FAILED",
      helperMsg: "OCI Vault lookup failed.",
      expectedReason: "credential_error",
    },
  ];

  for (const tc of cases) {
    const helper = await startLinuxMockHelper({
      onStart: ({ socket }) => {
        socket.write(
          `${JSON.stringify({
            type: "error",
            code: tc.helperCode,
            message: tc.helperMsg,
          })}\n`
        );
        socket.end();
      },
    });
    try {
      const client = createVpnHelperClient({ socketPath: helper.socketPath });
      const vpn = createMoodleVpnFallback({
        helperClient: client,
        platform: "linux",
        probe: async () => false,
        resolveCert: async () => SAMPLE_CERT,
        wait: yieldWait,
      });

      await assert.rejects(
        vpn.withMoodleFallback(async () => "never"),
        (err) =>
          err.code === "VPN_UNAVAILABLE" &&
          err.details.reason === tc.expectedReason &&
          err.details.helper_error_code === tc.helperCode
      );
    } finally {
      await helper.close();
    }
  }
});

test("VPN client sends attach when reusing an existing session and releases lease on completion", async () => {
  const helper = await startLinuxMockHelper({
    initialRunning: true,
    initialOwner: "other-client",
  });
  try {
    let probeCount = 0;
    const client = createVpnHelperClient({ socketPath: helper.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "linux",
      probe: async () => {
        probeCount++;
        // First probe fails (entering ensureVpnSession), subsequent probes succeed (reusing existing session)
        return probeCount > 1;
      },
      wait: yieldWait,
    });

    let leasesDuringOp = 0;
    const result = await vpn.withMoodleFallback(async () => {
      leasesDuringOp = helper.state.activeLeases.size;
      return "reused-ok";
    });

    assert.equal(result, "reused-ok");
    assert.equal(helper.state.attachCalls, 1);
    assert.equal(leasesDuringOp, 1);
    // Allow socket close event to propagate
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(helper.state.activeLeases.size, 0);
    assert.equal(helper.state.stopCalls, 0);
  } finally {
    await helper.close();
  }
});

test("Initial successful Moodle probe still acquires and releases a shared VPN lease", async () => {
  const helper = await startLinuxMockHelper({ initialRunning: true, initialOwner: "external" });
  try {
    const vpn = createMoodleVpnFallback({
      helperClient: createVpnHelperClient({ socketPath: helper.socketPath }),
      probe: async () => true,
    });
    await assert.rejects(vpn.withMoodleFallback(async () => {
      assert.equal(helper.state.activeLeases.size, 1);
      throw new Error("operation failed");
    }), /^Error: operation failed$/);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(helper.state.activeLeases.size, 0);
    assert.equal(helper.state.attachCalls, 1);
    assert.equal(helper.state.startPayloads.length, 0);
  } finally {
    await helper.close();
  }
});

test("Failed attach rechecks helper status and stops either VPN reuse path", async () => {
  for (const initiallyReachable of [true, false]) {
    const helper = await startLinuxMockHelper({
      initialRunning: true, initialOwner: "external", disconnectOnAttach: true,
    });
    try {
      let probes = 0;
      const vpn = createMoodleVpnFallback({
        helperClient: createVpnHelperClient({ socketPath: helper.socketPath }),
        probe: async () => initiallyReachable || ++probes > 1,
      });
      await assert.rejects(vpn.withMoodleFallback(() => assert.fail("operation ran without lease")),
        error => error.details?.reason === "existing_session_ended");
      assert.equal(helper.state.attachCalls, 1);
      assert.ok(helper.state.statusCalls >= 2);
      assert.equal(helper.state.startPayloads.length, 0);
    } finally {
      await helper.close();
    }
  }
});

test("A shared VPN that stays active after denying a lease cannot be used", async () => {
  const helper = await startLinuxMockHelper({
    initialRunning: true, initialOwner: "external", rejectAttach: true,
  });
  try {
    const vpn = createMoodleVpnFallback({
      helperClient: createVpnHelperClient({ socketPath: helper.socketPath }),
      probe: async () => true,
    });
    await assert.rejects(vpn.withMoodleFallback(() => assert.fail("Shared VPN requires a lease")),
      error => error.details?.reason === "attach_failed" && error.details.session_owner === "other_client");
    assert.equal(helper.state.attachCalls, 1);
    assert.equal(helper.state.statusCalls, 2);
    assert.equal(helper.state.startPayloads.length, 0);
  } finally {
    await helper.close();
  }
});

test("Auth circuit breaker opens after consecutive failures, isolates sources, resets on success, and expires after cooldown", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-cb-"));
  const statePath = path.join(tmpDir, "cb.json");
  let currentMs = 1_700_000_000_000;
  try {
    const breaker = createAuthCircuitBreaker({
      statePath,
      threshold: 3,
      cooldownSeconds: 600,
      now: () => currentMs,
    });

    breaker.assertAllowed("webclass");
    assert.equal(breaker.recordFailure("webclass", "login_failed").open, false);
    assert.equal(breaker.recordFailure("webclass", "login_failed").open, false);
    const opened = breaker.recordFailure("webclass", "login_failed");
    assert.equal(opened.open, true);
    assert.equal(opened.consecutive_failures, 3);
    assert.equal(opened.remaining_seconds, 600);

    // WebClass is blocked, Moodle is still allowed
    assert.throws(() => breaker.assertAllowed("webclass"), (err) => err.code === "AUTH_CIRCUIT_OPEN");
    breaker.assertAllowed("moodle");

    // Advances past cooldown -> allowed again
    currentMs += 600_001;
    breaker.assertAllowed("webclass");
    assert.equal(breaker.getStatus("webclass").open, false);

    // Failure then success resets counter
    breaker.recordFailure("moodle", "login_failed");
    assert.equal(breaker.getStatus("moodle").consecutive_failures, 1);
    breaker.recordSuccess("moodle");
    assert.equal(breaker.getStatus("moodle").consecutive_failures, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Config externalization resolves Linux socket path, env base_dir, and OCI Vault env vars", () => {
  assert.equal(
    resolveVpnSocketPath({ platform: "linux", env: {}, runtimeConfig: {} }),
    "/run/hoppii-vpn-helper.sock"
  );
  assert.equal(
    resolveVpnSocketPath({ platform: "darwin", env: {}, runtimeConfig: {} }),
    "/var/run/hoppii-vpn-helper.sock"
  );
  assert.equal(
    resolveVpnSocketPath({
      platform: "linux",
      env: { HOPPI_VPN_SOCKET_PATH: "/tmp/custom.sock" },
      runtimeConfig: { vpn_socket_path: "/run/other.sock" },
    }),
    "/tmp/custom.sock"
  );
  assert.equal(resolveCredentialBackend({ platform: "linux", env: {}, runtimeConfig: {} }), "none");
  assert.equal(resolveCredentialBackend({ platform: "linux", env: {}, runtimeConfig: { credential_backend: "oci_vault" } }), "oci_vault");
  assert.equal(resolveCredentialBackend({ platform: "darwin", env: {}, runtimeConfig: {} }), "keychain");

  const srcCfg = resolveOciVaultSourceConfig("webclass", {
    env: {
      UNIVERSITY_FETCH_SSO_USERNAME: "sample-user",
      UNIVERSITY_FETCH_SSO_SECRET_OCID: "ocid1.vaultsecret.test",
    },
    runtimeConfig: {},
  });
  assert.equal(srcCfg.configured, true);
  assert.equal(srcCfg.username, "sample-user");
  assert.equal(srcCfg.secretOcid, "ocid1.vaultsecret.test");

  const prev = process.env.UNIVERSITY_FETCH_BASE_DIR;
  try {
    process.env.UNIVERSITY_FETCH_BASE_DIR = "/tmp/uf-staging-test";
    const loaded = loadCourseFolderConfig(undefined, {
      repoPath: fixtureMapPath,
      userPath: null,
    });
    assert.equal(loaded.baseDir, path.resolve("/tmp/uf-staging-test"));
  } finally {
    if (prev === undefined) delete process.env.UNIVERSITY_FETCH_BASE_DIR;
    else process.env.UNIVERSITY_FETCH_BASE_DIR = prev;
  }
});

test("Route guard allowOnceConsentAgree permits exactly one agree POST on /openam/saml2/consent/", async () => {
  const idp = "https://idp.hosei.ac.jp";
  const consentFrame = { url: () => idp + "/openam/saml2/consent/" };
  const otherFrame = { url: () => idp + "/openam/XUI/" };
  const endpoint = idp + "/openam/json/saml2/consent/12345678-1234-1234-1234-123456789abc";
  let handle;
  const guard = await installReadOnlyRouteGuard({
    route: async (_, handler) => { handle = handler; },
  });

  const send = async (url, frame = consentFrame) => {
    let sent = false;
    await handle({
      request: () => ({
        url: () => url,
        method: () => "POST",
        frame: () => frame,
        postData: () => JSON.stringify({ attributes: ["uid"] }),
        isNavigationRequest: () => false,
      }),
      fetch: async () => {
        sent = true;
        return { headers: () => ({}), status: () => 200, dispose: async () => {} };
      },
      fulfill: async () => {},
      abort: async () => {},
    });
    return sent;
  };

  guard.setWebClassLoginFrame(consentFrame);
  // Blocked when not armed
  assert.equal(await send(endpoint + "?_action=agree"), false);

  assert.equal(guard.allowOnceConsentAgree(consentFrame), false);
  assert.equal(await send(endpoint + "?_action=getAttributes"), true);
  assert.equal(guard.allowOnceConsentAgree(consentFrame), true);
  assert.equal(await send(endpoint + "?_action=reject"), false);
  assert.equal(await send(endpoint + "?_action=agree", otherFrame), false);
  const otherRecord = endpoint.replace(/c$/, "d");
  assert.equal(await send(otherRecord + "?_action=agree"), false);
  assert.equal(await send(endpoint + "?_action=agree"), true);
  assert.equal(await send(endpoint + "?_action=agree"), false);

  assert.equal(await send(endpoint + "?_action=getAttributes"), true);
  assert.equal(await send(otherRecord + "?_action=getAttributes"), true);
  assert.equal(guard.allowOnceConsentAgree(consentFrame), false);
  assert.equal(await send(endpoint + "?_action=agree"), false);
});

test("Consent clicks the unique exact visible label and stops on an ambiguous screen", { timeout: 30_000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = "https://idp.hosei.ac.jp/openam/saml2/consent/";
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto(url);

  let allowed = 0;
  const consent = new ReadOnlyPage(page, {
    canApproveConsent: () => true,
    allowOnceConsentAgree: frame => {
      if (frame) allowed++;
      return Boolean(frame);
    },
  });
  await page.setContent(`<button>同意しない</button><button><span>同意</span></button>
    <button hidden>Accept</button>`);
  await page.evaluate(() => document.addEventListener("click", event => {
    document.body.dataset.clicked = event.target.textContent.trim();
  }));
  assert.equal(await consent.acceptOpenAmConsent({ timeoutMs: 500 }), true);
  assert.equal(await page.locator("body").getAttribute("data-clicked"), "同意");
  assert.equal(allowed, 1);

  await page.setContent('<button>同意</button><input type="submit" value="Accept">');
  assert.equal(await consent.acceptOpenAmConsent({ timeoutMs: 500 }), false);
  assert.equal(allowed, 1);
});

test("WebClass login auto-accepts OpenAM SAML consent page and continues to WebClass", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-wc-consent-"));
  const origEnv = {
    UNIVERSITY_FETCH_CONFIG_DIR: process.env.UNIVERSITY_FETCH_CONFIG_DIR,
    UNIVERSITY_FETCH_CREDENTIAL_BACKEND: process.env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND,
    UNIVERSITY_FETCH_AUTH_COMMAND: process.env.UNIVERSITY_FETCH_AUTH_COMMAND,
    UNIVERSITY_FETCH_WEBCLASS_USERNAME: process.env.UNIVERSITY_FETCH_WEBCLASS_USERNAME,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(origEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const credentialCommand = path.join(tmpDir, "credential-command");
  fs.writeFileSync(
    credentialCommand,
    "#!/bin/sh\nprintf '%s\\n' 'test-pass'\n",
    { mode: 0o700 }
  );
  process.env.UNIVERSITY_FETCH_CONFIG_DIR = tmpDir;
  process.env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND = "command";
  process.env.UNIVERSITY_FETCH_AUTH_COMMAND = JSON.stringify([credentialCommand]);
  process.env.UNIVERSITY_FETCH_WEBCLASS_USERNAME = "test-user";

  let phase = "webclass_direct";
  let consentClicks = 0;
  let failAfterSubmit = false;
  const page = {
    withWebClassLogin: (fn) => fn(),
    navigate: async (url) => {
      if (url.includes("/portal/login/login.php")) phase = "idp_form";
      else if (url.includes("/portal/sso/Parm.php")) phase = "webclass_landed";
      else if (url.includes("/portal/")) phase = "hoppii_unauth";
    },
    waitForCondition: async () => {
      if (phase === "consent" && failAfterSubmit) throw new Error("post-submit wait failed");
      return true;
    },
    submitLoginForm: async () => {
      phase = "consent";
    },
    acceptOpenAmConsent: async () => {
      consentClicks++;
      phase = "hoppii_authed";
      return true;
    },
    evaluate: async () => {
      if (phase === "webclass_direct") {
        return { url: "https://lms2025.hosei.ac.jp/webclass/login.php", title: "Login", isLoginPage: true, courseLinkCount: 0 };
      }
      if (phase === "hoppii_unauth") {
        return { url: "https://hoppii2025.hosei.ac.jp/portal/", title: "Hoppii", isIdp: false, hasPassword: false, ssoHref: null, hasLoginTrigger: true };
      }
      if (phase === "idp_form") {
        return { url: "https://idp.hosei.ac.jp/openam/XUI/", hasForm: true, hasParm: false };
      }
      if (phase === "consent") {
        return {
          url: "https://idp.hosei.ac.jp/openam/saml2/consent/",
          title: "Consent",
          ssoHref: null,
          mfaDetected: false,
          consentRequired: true,
        };
      }
      if (phase === "hoppii_authed") {
        return {
          url: "https://hoppii2025.hosei.ac.jp/portal/",
          title: "Hoppii",
          ssoHref: "https://hoppii2025.hosei.ac.jp/portal/sso/Parm.php?id=1",
          mfaDetected: false,
          consentRequired: false,
        };
      }
      return {
        url: "https://lms2025.hosei.ac.jp/webclass/",
        title: "WebClass",
        isLoginPage: false,
        courseLinkCount: 5,
      };
    },
  };

  const res = await enterWebClassViaHoppii(page);
  assert.equal(consentClicks, 1);
  assert.equal(res.courseLinkCount, 5);
  assert.equal(res.reused_session, false);

  phase = "webclass_direct";
  failAfterSubmit = true;
  await assert.rejects(enterWebClassViaHoppii(page), /post-submit wait failed/);
  const breaker = createAuthCircuitBreaker({ statePath: path.join(tmpDir, "auth-circuit-breaker.json") });
  assert.equal(breaker.getStatus("webclass").consecutive_failures, 1);
  assert.equal(breaker.getStatus("webclass").last_failure_reason, "login_outcome_unknown");
});

test("Auth breaker preserves all 600 concurrent failure records across processes", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-cb-parallel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, "state.json");
  const breakerUrl = new URL("../src/core/auth-breaker.mjs", import.meta.url).href;
  const exec = promisify(execFile);
  await Promise.all(Array.from({ length: 6 }, () => exec(process.execPath, [
    "--input-type=module", "-e", `
      import { createAuthCircuitBreaker } from ${JSON.stringify(breakerUrl)};
      const breaker = createAuthCircuitBreaker({ statePath: process.argv[1], threshold: 1000 });
      for (let i = 0; i < 100; i++) breaker.recordFailure("webclass");
    `, statePath,
  ])));
  const breaker = createAuthCircuitBreaker({ statePath, threshold: 1000 });
  assert.equal(breaker.getStatus("webclass").consecutive_failures, 600);
});

test("Auth breaker denies sending when the reservation cannot be saved", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-cb-unwritable-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, "state.json");
  const breaker = createAuthCircuitBreaker({ statePath });
  breaker.recordFailure("webclass");
  const rename = t.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("Read-only filesystem"), { code: "EROFS" });
  });
  try {
    assert.throws(() => breaker.beginAttempt("webclass"),
      error => error.code === "AUTH_CIRCUIT_OPEN" && error.details.reason === "state_unavailable");
  } finally {
    rename.mock.restore();
  }
  assert.equal(breaker.getStatus("webclass").consecutive_failures, 1);
});

test("Auth breaker precharges an unfinished attempt and denies overlapping submissions", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-cb-reserved-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, "state.json");
  const first = createAuthCircuitBreaker({ statePath });
  const other = createAuthCircuitBreaker({ statePath });
  const finish = first.beginAttempt("webclass");
  assert.equal(other.getStatus("webclass").consecutive_failures, 1);
  assert.throws(() => other.beginAttempt("webclass"),
    error => error.details?.reason === "attempt_in_progress");
  finish(null);
  assert.equal(other.getStatus("webclass").consecutive_failures, 0);
});

test("Moodle post-submit inspection exception is charged and a write failure blocks form submission", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-moodle-cb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const credentialCommand = path.join(dir, "credential-command");
  fs.writeFileSync(
    credentialCommand,
    "#!/bin/sh\nprintf '%s\\n' 'test-pass'\n",
    { mode: 0o700 }
  );
  const env = {
    UNIVERSITY_FETCH_CONFIG_DIR: dir,
    UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "command",
    UNIVERSITY_FETCH_AUTH_COMMAND: JSON.stringify([credentialCommand]),
    UNIVERSITY_FETCH_MOODLE_USERNAME: "test-user",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  let submitted = 0;
  const page = {
    evaluate: async () => {
      if (submitted) throw new Error("post-submit inspection failed");
      return { isLoginPath: true, hasPassword: true, hasLogout: false };
    },
    waitForCondition: async () => true,
    submitLoginForm: async () => { submitted++; },
  };
  const statePath = path.join(dir, "auth-circuit-breaker.json");
  await assert.rejects(checkMoodleLoggedIn(page), /post-submit inspection failed/);
  const status = createAuthCircuitBreaker({ statePath }).getStatus("moodle");
  assert.equal(status.consecutive_failures, 1);
  assert.equal(status.last_failure_reason, "login_outcome_unknown");

  fs.unlinkSync(statePath);
  fs.mkdirSync(statePath);
  submitted = 0;
  await assert.rejects(checkMoodleLoggedIn(page), { code: "AUTH_CIRCUIT_OPEN" });
  assert.equal(submitted, 0);
});

const TEST_BROWSER_LAUNCH_OPTIONS = Object.freeze({
  useMockKeychain: process.platform === "darwin",
  timeoutMs: 10_000,
});

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function cleanupTemporaryBrowserProfile(profileDir, port) {
  await closePipeBrowsers().catch(() => {});
  const pidMarker = path.join(profileDir, ".university-fetch-browser.pid");
  let pid = null;
  try {
    const parsed = Number(fs.readFileSync(pidMarker, "utf8").trim());
    if (Number.isSafeInteger(parsed) && parsed > 1) pid = parsed;
  } catch {
    // No dedicated CDP pid marker was written.
  }
  await stopDedicatedBrowser({ profileDir, port }).catch(() => {});
  if (pid !== null && isProcessAlive(pid)) {
    const kill = (signal) => {
      if (process.platform !== "win32") {
        try { process.kill(-pid, signal); } catch {}
      }
      try { process.kill(pid, signal); } catch {}
    };
    kill("SIGTERM");
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (isProcessAlive(pid)) kill("SIGKILL");
  }
  for (const marker of [
    pidMarker,
    path.join(profileDir, ".university-fetch-browser.mode"),
    path.join(profileDir, ".university-fetch-browser.identity"),
  ]) {
    fs.rmSync(marker, { force: true });
  }
}

test("P5R4-F8: --use-mock-keychain is opt-in and darwin-only for temporary Chromium launches", () => {
  const defaultArgs = buildChromiumArgs({ profileDir: "/tmp/p", port: 19222 });
  assert.equal(defaultArgs.includes("--use-mock-keychain"), false);
  const optInArgs = buildChromiumArgs({ profileDir: "/tmp/p", port: 19222, useMockKeychain: true });
  assert.equal(optInArgs.includes("--use-mock-keychain"), process.platform === "darwin");
  const truthyArgs = buildChromiumArgs({ profileDir: "/tmp/p", port: 19222, useMockKeychain: "true" });
  assert.equal(truthyArgs.includes("--use-mock-keychain"), false);
});

test("P5R4-F8: CDP launch timeout terminates the spawned Chromium process and clears markers", { timeout: 30_000 }, async t => {
  if (process.platform === "win32") {
    t.skip("POSIX shell fixture");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-browser-timeout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakePidPath = path.join(dir, "fake-browser.pid");
  const fakeExecutable = path.join(dir, "fake-chromium");
  fs.writeFileSync(
    fakeExecutable,
    `#!/bin/sh\necho $$ > ${JSON.stringify(fakePidPath)}\n/bin/sleep 60\n`,
    { mode: 0o700 }
  );

  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  t.mock.method(chromium, "executablePath", () => fakeExecutable);

  const started = Date.now();
  await assert.rejects(
    () => DedicatedBrowser.launch({
      profileDir: dir,
      port,
      env: {},
      runtimeConfig: {},
      timeoutMs: 400,
    }),
    err => err.code === "BROWSER_CONNECTION_ERROR" && err.details?.reason === "timeout"
  );
  assert.ok(Date.now() - started < 5000, "launch timeout must be bounded");
  const fakePid = Number(fs.readFileSync(fakePidPath, "utf8").trim());
  assert.ok(Number.isSafeInteger(fakePid) && fakePid > 1);
  assert.equal(isProcessAlive(fakePid), false, "spawned Chromium process must be terminated");
  assert.equal(fs.existsSync(path.join(dir, ".university-fetch-browser.pid")), false);
  assert.equal(fs.existsSync(path.join(dir, ".university-fetch-browser.mode")), false);
});

test("MCP pipe browser keeps session cookies across guarded operation contexts without a TCP debug listener", { timeout: 30_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-browser-pipe-"));
  const previous = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
  process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = "pipe";
  let port;
  t.after(async () => {
    try {
      await cleanupTemporaryBrowserProfile(dir, port);
    } finally {
      if (previous === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
      else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  ({ port } = probe.address());
  await new Promise(resolve => probe.close(resolve));
  const first = await DedicatedBrowser.launch({ profileDir: dir, port, ...TEST_BROWSER_LAUNCH_OPTIONS });
  try {
    const cdp = await first.persistentContext.browser().newBrowserCDPSession();
    assert.match((await cdp.send("Browser.getVersion")).product, /Chrome/);
    await cdp.detach();
    await assert.rejects(fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1000),
    }), error => error.cause?.code === "ECONNREFUSED");
    await first._context.addCookies([{ url: "https://lms2025.hosei.ac.jp", name: "test", value: "session" }]);
  } finally {
    await first.close();
  }

  const next = await DedicatedBrowser.launch({ profileDir: dir, ...TEST_BROWSER_LAUNCH_OPTIONS });
  try {
    assert.equal(next.persistentContext, first.persistentContext);
    assert.notEqual(next._context, first._context);
    assert.equal((await next._context.cookies()).find(cookie => cookie.name === "test")?.value, "session");
  } finally {
    await next.close();
  }
});

test("MCP pipe browser cleanly hands off from a running owned CDP daemon and preserves session cookies", { timeout: 30_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-browser-cdp-to-pipe-"));
  const previous = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
  delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;

  let port;
  t.after(async () => {
    try {
      await cleanupTemporaryBrowserProfile(dir, port);
    } finally {
      if (previous === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
      else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  ({ port } = probe.address());
  await new Promise(resolve => probe.close(resolve));

  // 1. Launch dedicated CDP daemon (simulating `login` or prior CLI run) and leave it running with a session cookie.
  const cdpOp = await DedicatedBrowser.launch({ profileDir: dir, port, ...TEST_BROWSER_LAUNCH_OPTIONS });
  try {
    await cdpOp._context.addCookies([{ url: "https://hoppii2025.hosei.ac.jp", name: "cdp_handoff", value: "preserved" }]);
  } finally {
    await cdpOp.close();
  }
  const beforeResp = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
  assert.equal(beforeResp.ok, true);

  // 2. Switch to pipe transport (e.g., long-running MCP server mode) and launch against the same profile.
  process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = "pipe";
  const pipeOp = await DedicatedBrowser.launch({ profileDir: dir, port, ...TEST_BROWSER_LAUNCH_OPTIONS });
  try {
    // Old CDP listener must be stopped cleanly and session cookie must be preserved in the pipe context.
    await assert.rejects(fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1000),
    }), error => error.cause?.code === "ECONNREFUSED");
    assert.equal((await pipeOp._context.cookies()).find(cookie => cookie.name === "cdp_handoff")?.value, "preserved");
  } finally {
    await pipeOp.close();
  }
});
