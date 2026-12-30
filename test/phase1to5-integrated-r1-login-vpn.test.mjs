import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { chromium } from "playwright";

import {
  DedicatedBrowser,
  openManualLoginBrowser,
  stopDedicatedBrowser,
} from "../src/browser/context.mjs";
import { VpnUnavailableError } from "../src/core/schema.mjs";
import {
  MOODLE_HOST,
  VPN_OWNER,
  createMoodleVpnFallback,
} from "../src/core/vpn.mjs";

const SAMPLE_CREDS = { username: "sample-user", password: "super-secret-password-123" };
const SAMPLE_CERT = "c".repeat(64);
const yieldWait = () => new Promise((resolve) => setTimeout(resolve, 5));
const TEST_BROWSER_OPTIONS = Object.freeze({
  useMockKeychain: process.platform === "darwin",
  timeoutMs: 10_000,
});

function makeFakeHelper({ initial = {}, onStart, onStop } = {}) {
  const state = {
    running: true,
    activeSession: false,
    daemonState: "disconnected",
    owner: null,
    lastError: null,
    statusCalls: 0,
    startCalls: [],
    stopCalls: 0,
    attachCalls: 0,
    detachCalls: 0,
    ...initial,
  };
  let activeHandle = null;
  const client = {
    socketPath: `/tmp/uf-p15r1-fake-${Math.random().toString(36).slice(2)}.sock`,
    async getStatus() {
      state.statusCalls++;
      return {
        running: state.running,
        version: "1.2.2",
        capabilities: ["stop_owned", "attach"],
        supportsOwnedStop: true,
        supportsAttach: true,
        supportsVaultCredentials: false,
        state: state.daemonState,
        cleanupFailed: false,
        activeSession: state.activeSession,
        owner: state.owner,
        clients: null,
        socketPath: client.socketPath,
        lastError: state.lastError,
      };
    },
    launch({ params, onStarted = () => {}, onLog = () => {}, onExit = () => {} }) {
      state.startCalls.push({ ...params });
      let alive = true;
      const handle = {
        isAlive: () => alive,
        detach: () => {
          state.detachCalls++;
          alive = false;
        },
        async stop() {
          state.stopCalls++;
          if (onStop) {
            return onStop({
              state,
              handle,
              exit: (code = 0) => {
                alive = false;
                onExit({ code });
              },
            });
          }
          state.activeSession = false;
          state.daemonState = "disconnected";
          state.owner = null;
          alive = false;
          onExit({ code: 0 });
          return { stopped: true };
        },
      };
      activeHandle = handle;
      queueMicrotask(() => {
        if (onStart) {
          onStart({ params, state, onStarted, onLog, onExit, handle });
          return;
        }
        state.activeSession = true;
        state.daemonState = "connected";
        state.owner = params.owner;
        onStarted();
        onLog("INFO:   Tunnel is up and running.");
      });
      return handle;
    },
    async attach() {
      state.attachCalls++;
      return { attached: false, client: null, release: () => {} };
    },
  };
  return { client, state, getActiveHandle: () => activeHandle };
}

function makeController(helper, { mode = "helper", probe } = {}) {
  return createMoodleVpnFallback({
    helperClient: helper.client,
    platform: "linux",
    mode,
    env: {},
    runtimeConfig: {},
    probe: probe ?? (async () => helper.state.activeSession),
    readCredentials: async () => SAMPLE_CREDS,
    resolveCert: async () => SAMPLE_CERT,
    wait: yieldWait,
    connectTimeoutMs: 1500,
    probeIntervalMs: 5,
    idleTimeoutMs: 50,
    stopTimeoutMs: 200,
  });
}

async function getFreePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function cdpAlive(port) {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function cleanupDedicatedBrowser(profileDir, port) {
  const pidMarker = path.join(profileDir, ".university-fetch-browser.pid");
  let pid = null;
  try {
    const parsed = Number(fs.readFileSync(pidMarker, "utf8").trim());
    if (Number.isSafeInteger(parsed) && parsed > 1) pid = parsed;
  } catch {
    // No dedicated browser pid marker was written.
  }
  await stopDedicatedBrowser({ profileDir, port, runtimeConfig: {} }).catch(() => {});
  if (pid !== null && isProcessAlive(pid)) {
    const kill = (signal) => {
      if (process.platform !== "win32") {
        try {
          process.kill(-pid, signal);
        } catch {}
      }
      try {
        process.kill(pid, signal);
      } catch {}
    };
    kill("SIGTERM");
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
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
  fs.rmSync(profileDir, { recursive: true, force: true });
}

async function launchRunningDedicatedBrowser(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const port = await getFreePort();
  const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
  delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
  t.after(async () => {
    try {
      await cleanupDedicatedBrowser(dir, port);
    } finally {
      if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
      else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
    }
  });
  const operation = await DedicatedBrowser.launch({
    profileDir: dir,
    port,
    runtimeConfig: {},
    ...TEST_BROWSER_OPTIONS,
  });
  await operation.close();
  assert.equal(await cdpAlive(port), true, "dedicated CDP daemon must stay alive after close()");
  return { dir, port };
}

test(
  "P15R1-F1: helper manual login starts owned VPN, survives normal close, and releases only on explicit close",
  async (t) => {
    const helper = makeFakeHelper();
    const controller = makeController(helper);
    t.after(() => controller.close({ includeManualLogin: true }).catch(() => {}));

    const acquired = await controller.acquireForManualLogin();
    assert.deepEqual(acquired, { mode: "helper", via: "helper", owned: true, retained: true });
    assert.equal(helper.state.startCalls.length, 1);
    assert.equal(helper.state.startCalls[0].owner, VPN_OWNER);
    assert.equal(helper.state.startCalls[0].mode, "split");
    assert.equal(helper.getActiveHandle().isAlive(), true);
    assert.equal(controller.getState().hasOwnedSession, true);
    assert.equal(controller.getState().retainedForManualLogin, true);
    assert.equal(controller.getState().timerActive, false);

    // The idle timer must not tear down a manual-login tunnel.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(helper.state.stopCalls, 0);
    assert.equal(helper.state.activeSession, true);

    // Normal CLI exit calls close(): detach cleanly without stopping the tunnel.
    const closed = await controller.close();
    assert.equal(closed.stopped, false);
    assert.equal(helper.state.stopCalls, 0);
    assert.equal(helper.state.activeSession, true);
    assert.equal(helper.state.detachCalls, 1);
    assert.equal(controller.getState().hasOwnedSession, false);
    assert.equal(controller.getState().retainedForManualLogin, false);

    // Explicit includeManualLogin close stops the university-fetch-owned tunnel.
    const helper2 = makeFakeHelper();
    const controller2 = makeController(helper2);
    t.after(() => controller2.close({ includeManualLogin: true }).catch(() => {}));
    const acquired2 = await controller2.acquireForManualLogin();
    assert.equal(acquired2.owned, true);
    const released = await controller2.close({ includeManualLogin: true });
    assert.deepEqual(released, { stopped: true });
    assert.equal(helper2.state.stopCalls, 1);
    assert.equal(helper2.state.activeSession, false);
    assert.equal(controller2.getState().hasOwnedSession, false);
  }
);

test(
  "P15R1-F1: manual-login acquisition handles external, disabled, direct and absent-helper modes",
  async () => {
    // Helper mode with Moodle already reachable must not query or start the helper.
    const directClient = {
      socketPath: "/tmp/uf-p15r1-direct-unused.sock",
      getStatus: () => assert.fail("direct reachability must not query helper status"),
      launch: () => assert.fail("direct reachability must not start a tunnel"),
      attach: () => assert.fail("direct reachability must not attach"),
    };
    const direct = createMoodleVpnFallback({
      helperClient: directClient,
      platform: "linux",
      mode: "helper",
      probe: async () => true,
    });
    assert.deepEqual(await direct.acquireForManualLogin(), {
      mode: "helper",
      via: "direct",
      owned: false,
      retained: false,
    });

    // External mode: reachable is direct, unreachable fails without touching the helper.
    let externalProbes = 0;
    const externalOk = createMoodleVpnFallback({
      mode: "external",
      probe: async () => {
        externalProbes++;
        return true;
      },
      helperClient: { getStatus: () => assert.fail("external mode must not contact the helper") },
    });
    assert.deepEqual(await externalOk.acquireForManualLogin(), {
      mode: "external",
      via: "direct",
      owned: false,
      retained: false,
    });
    assert.equal(externalProbes, 1);

    const externalBad = createMoodleVpnFallback({
      mode: "external",
      probe: async () => false,
      helperClient: { getStatus: () => assert.fail("external mode must not contact the helper") },
    });
    await assert.rejects(
      () => externalBad.acquireForManualLogin(),
      (error) =>
        error.code === "VPN_UNAVAILABLE" &&
        error.details?.reason === "vpn_required" &&
        error.details?.vpn_mode === "external"
    );

    // Disabled mode fails fast and never contacts the helper.
    const disabled = createMoodleVpnFallback({
      mode: "disabled",
      helperClient: { getStatus: () => assert.fail("disabled mode must not contact the helper") },
    });
    await assert.rejects(
      () => disabled.acquireForManualLogin(),
      (error) =>
        error.code === "VPN_UNAVAILABLE" &&
        error.details?.reason === "moodle_disabled" &&
        error.details?.vpn_mode === "disabled"
    );

    // Helper absent fails with VPN_UNAVAILABLE and never starts anything.
    const helper = makeFakeHelper();
    helper.state.running = false;
    const controller = makeController(helper);
    await assert.rejects(
      () => controller.acquireForManualLogin(),
      (error) =>
        error.code === "VPN_UNAVAILABLE" && error.details?.reason === "helper_unavailable"
    );
    assert.equal(helper.state.startCalls.length, 0);
  }
);

test("P15R1-F1: explicit manual-login release never stops another client's VPN session", async (t) => {
  const helper = makeFakeHelper();
  const controller = makeController(helper);
  t.after(() => controller.close({ includeManualLogin: true }).catch(() => {}));

  await controller.acquireForManualLogin();
  assert.equal(helper.state.owner, VPN_OWNER);
  // Simulate another client taking over the helper session before explicit release.
  helper.state.owner = "hoppii-desk";
  helper.state.activeSession = true;
  const released = await controller.close({ includeManualLogin: true });
  assert.equal(released.stopped, false);
  assert.equal(helper.state.stopCalls, 0);
  assert.equal(helper.state.activeSession, true);
  assert.equal(helper.state.owner, "hoppii-desk");
});

test(
  "P15R1-F1: failed Chromium launch after helper VPN acquisition releases the owned manual-login tunnel",
  async (t) => {
    const helper = makeFakeHelper();
    const controller = makeController(helper);
    t.after(() => controller.close({ includeManualLogin: true }).catch(() => {}));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r1-launch-fail-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const port = await getFreePort();
    t.mock.method(chromium, "executablePath", () => path.join(dir, "missing-chromium"));

    await assert.rejects(
      () =>
        openManualLoginBrowser({
          source: "moodle",
          profileDir: path.join(dir, "profile"),
          port,
          env: {},
          runtimeConfig: {},
          vpnMode: "helper",
          probe: async () => helper.state.activeSession,
          vpnFallback: controller.withMoodleFallback,
        }),
      (error) => error.code === "BROWSER_LAUNCH_ERROR"
    );
    assert.equal(helper.state.startCalls.length, 1);
    assert.equal(helper.state.startCalls[0].owner, VPN_OWNER);
    assert.equal(helper.state.stopCalls, 1);
    assert.equal(helper.state.activeSession, false);
    assert.equal(controller.getState().hasOwnedSession, false);
  }
);

test(
  "P15R1-F1: stopDedicatedBrowser safely releases a university-fetch-owned manual-login VPN session",
  async (t) => {
    const helper = makeFakeHelper();
    const controller = makeController(helper);
    t.after(() => controller.close({ includeManualLogin: true }).catch(() => {}));
    await controller.acquireForManualLogin();
    assert.equal(helper.state.activeSession, true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r1-browser-stop-"));
    const port = await getFreePort();
    t.after(() => cleanupDedicatedBrowser(dir, port));

    const stopped = await stopDedicatedBrowser({
      profileDir: dir,
      port,
      env: {},
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(helper.state.stopCalls, 1);
    assert.equal(helper.state.activeSession, false);
    assert.equal(controller.getState().hasOwnedSession, false);
  }
);

test("P15R1-F1: browser-stop tolerates an absent or unconfigured VPN helper", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r1-browser-stop-safe-"));
  const port = await getFreePort();
  try {
    const stopped = await stopDedicatedBrowser({
      profileDir: dir,
      port,
      env: { UNIVERSITY_FETCH_VPN_SOCKET_PATH: path.join(dir, "missing-helper.sock") },
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "P15R1-F8: invalid login source rejects before any VPN or browser side effects",
  { timeout: 60_000 },
  async (t) => {
    const { dir, port } = await launchRunningDedicatedBrowser(t, "uf-p15r1-f8-");
    const pidMarker = path.join(dir, ".university-fetch-browser.pid");
    const pidBefore = fs.readFileSync(pidMarker, "utf8");
    const calls = [];
    const vpnFallback = (...args) => {
      calls.push(["fallback", args]);
      throw new Error("invalid source must not run the VPN fallback");
    };
    vpnFallback.preflight = (...args) => {
      calls.push(["preflight", args]);
      throw new Error("invalid source must not run VPN preflight");
    };
    vpnFallback.acquireForManualLogin = (...args) => {
      calls.push(["acquireForManualLogin", args]);
      throw new Error("invalid source must not acquire a VPN");
    };
    vpnFallback.retireIfDisabled = (...args) => {
      calls.push(["retireIfDisabled", args]);
      return Promise.resolve();
    };
    vpnFallback.close = (...args) => {
      calls.push(["close", args]);
      throw new Error("invalid source must not close a VPN");
    };

    for (const source of ["hoppii", "site", "typo", "", "   ", 42, null]) {
      await assert.rejects(
        () =>
          openManualLoginBrowser({
            source,
            profileDir: dir,
            port,
            env: {},
            runtimeConfig: {},
            vpnFallback,
          }),
        (error) =>
          error.code === "INVALID_ARGUMENT" &&
          error.message === "Invalid login source. Specify --source webclass, moodle, or all."
      );
    }
    assert.equal(calls.length, 0);
    assert.equal(await cdpAlive(port), true, "running dedicated browser must remain untouched");
    assert.equal(fs.readFileSync(pidMarker, "utf8"), pidBefore);
    assert.equal(isProcessAlive(Number(pidBefore)), true);
  }
);

test(
  "P15R1-F1: Moodle manual-login acquisition failure fails fast and leaves a running browser untouched",
  { timeout: 60_000 },
  async (t) => {
    const { dir, port } = await launchRunningDedicatedBrowser(t, "uf-p15r1-f1-preserve-");
    const pidMarker = path.join(dir, ".university-fetch-browser.pid");
    const pidBefore = fs.readFileSync(pidMarker, "utf8");
    let acquireCalls = 0;
    let closeCalls = 0;
    let retireCalls = 0;
    const failure = new VpnUnavailableError("共有VPNヘルパーを利用できません。", {
      reason: "helper_unavailable",
      moodle_host: MOODLE_HOST,
    });
    const vpnFallback = async () => assert.fail("manual login must not run a Moodle operation");
    vpnFallback.retireIfDisabled = async () => {
      retireCalls++;
    };
    vpnFallback.acquireForManualLogin = async () => {
      acquireCalls++;
      throw failure;
    };
    vpnFallback.close = async () => {
      closeCalls++;
    };

    await assert.rejects(
      () =>
        openManualLoginBrowser({
          source: "moodle",
          profileDir: dir,
          port,
          env: {},
          runtimeConfig: { vpn: { mode: "helper" } },
          vpnFallback,
        }),
      (error) => error === failure
    );
    assert.equal(acquireCalls, 1);
    assert.equal(closeCalls, 0);
    assert.equal(retireCalls, 0);
    assert.equal(await cdpAlive(port), true, "running dedicated browser must remain untouched");
    assert.equal(fs.readFileSync(pidMarker, "utf8"), pidBefore);
    assert.equal(isProcessAlive(Number(pidBefore)), true);
  }
);

test(
  "P15R1-F2: session-only and persistent cookies survive across two independent CLI CDP processes",
  { timeout: 90_000 },
  async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r1-cdp-")));
    const port = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedBrowser(dir, port);
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
      }
    });

    // 1. Launch the dedicated CDP browser (login-style), set both cookie kinds, then close only the client handle.
    const fixture = await DedicatedBrowser.launch({
      profileDir: dir,
      port,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    const sessionValue = "session-only-cookie-P15R1-F2";
    const persistentValue = "persistent-cookie-P15R1-F2";
    const persistentExpires = Math.floor(Date.now() / 1000) + 3600;
    try {
      await fixture._context.addCookies([
        {
          url: `https://${MOODLE_HOST}`,
          name: "UF_P15R1_SESSION",
          value: sessionValue,
        },
        {
          url: `https://${MOODLE_HOST}`,
          name: "UF_P15R1_PERSISTENT",
          value: persistentValue,
          expires: persistentExpires,
        },
      ]);
    } finally {
      await fixture.close();
    }
    assert.equal(await cdpAlive(port), true, "CDP daemon must stay alive after login-style close");

    // 2. Two independent child Node processes connect via default CDP transport and exit cleanly.
    const contextModuleUrl = new URL("../src/browser/context.mjs", import.meta.url).href;
    const childScript = `
      import { DedicatedBrowser } from ${JSON.stringify(contextModuleUrl)};
      const operation = await DedicatedBrowser.launch({
        profileDir: ${JSON.stringify(dir)},
        port: ${port},
        runtimeConfig: {},
        useMockKeychain: process.platform === "darwin",
        timeoutMs: 10000,
      });
      let cookies = [];
      try {
        cookies = (await operation._context.cookies()).filter(
          (cookie) => cookie.name === "UF_P15R1_SESSION" || cookie.name === "UF_P15R1_PERSISTENT"
        );
      } finally {
        await operation.close();
      }
      console.log(JSON.stringify({ pid: process.pid, cookies }));
    `;
    const childEnv = { ...process.env };
    delete childEnv.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete childEnv.DEBUG;
    delete childEnv.NODE_DEBUG;
    for (let i = 0; i < 2; i++) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
        encoding: "utf8",
        env: childEnv,
        timeout: 30_000,
      });
      assert.equal(
        child.status,
        0,
        `child process ${i + 1} failed: ${child.stderr || child.error?.message || ""}`
      );
      const output = child.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .pop();
      const parsed = JSON.parse(output);
      const session = parsed.cookies.find((cookie) => cookie.name === "UF_P15R1_SESSION");
      const persistent = parsed.cookies.find(
        (cookie) => cookie.name === "UF_P15R1_PERSISTENT"
      );
      assert.ok(session, `child process ${i + 1} must see the session-only cookie`);
      assert.ok(persistent, `child process ${i + 1} must see the persistent cookie`);
      assert.equal(session.value, sessionValue);
      assert.equal(persistent.value, persistentValue);
      assert.equal(session.expires, -1, "session-only cookie must remain a session cookie");
      assert.ok(
        persistent.expires > Math.floor(Date.now() / 1000),
        "persistent cookie must keep its future expiry"
      );
    }
    assert.equal(
      await cdpAlive(port),
      true,
      "CDP daemon must remain alive after both independent child processes exit"
    );
  }
);
