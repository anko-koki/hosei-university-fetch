import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

import {
  CREDENTIAL_BACKENDS,
  DEFAULT_VPN_KEYCHAIN_SERVICE,
  LEGACY_VPN_KEYCHAIN_SERVICE,
  VPN_KEYCHAIN_SERVICE,
  DEFAULT_CERT_PIN_PATH,
  UniversityFetchError,
  resolveCredentialBackend,
  resolveCommandAuthSourceConfig,
  resolveOciVaultSourceConfig,
  resolvePythonBin,
  resolveVpnKeychainService,
  resolveVpnCertPinPath,
  resolveConfigDir,
  readVpnCredentials,
  inspectZipBuffer,
  saveLedger,
  loadLedger,
  recordFetchedItem,
} from "../src/index.mjs";
import {
  formatSessionRequiredGuidance,
  loadCredentials,
  loadCredentialsFromCommand,
  saveCredentials,
  deleteCredentials,
  getAuthStatus,
} from "../src/core/keychain.mjs";
import { createMcpHandler, MCP_TOOLS } from "../src/mcp/server.mjs";
import { checkMoodleLoggedIn } from "../src/sources/moodle.mjs";
import { enterHoppiiPortal } from "../src/sources/webclass.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");

function makeTmpDir(t, prefix = "uf-phase2-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeSecuritySpawn(responses) {
  const calls = [];
  const spawnFn = (_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const serviceIdx = args.indexOf("-s");
    const service = serviceIdx >= 0 ? args[serviceIdx + 1] : "";
    const isSecret = args.includes("-w");
    const entry = responses[service];
    queueMicrotask(() => {
      if (!entry) {
        child.stderr.emit("data", "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.");
        child.emit("close", 44);
      } else if (isSecret) {
        child.stdout.emit("data", `${entry.password}\n`);
        child.emit("close", 0);
      } else {
        child.stdout.emit("data", `"acct"<blob>="${entry.username}"\n`);
        child.emit("close", 0);
      }
    });
    return child;
  };
  return { spawnFn, calls };
}

test("Item 1: none backend returns null, rejects save/delete, reports manual mode, and uses backend-aware session guidance", async () => {
  assert.deepEqual(CREDENTIAL_BACKENDS, ["none", "keychain", "secret_service", "command", "oci_vault"]);
  assert.equal(Object.isFrozen(CREDENTIAL_BACKENDS), true);

  let execCalls = 0;
  const exec = () => {
    execCalls++;
    throw new Error("should not be called");
  };

  const creds = loadCredentials("webclass", { backend: "none", env: {}, runtimeConfig: {}, exec });
  assert.equal(creds, null);
  assert.equal(execCalls, 0);

  for (const src of ["webclass", "moodle"]) {
    assert.throws(
      () => saveCredentials(src, "user", "secret-pass", { backend: "none", env: {}, runtimeConfig: {}, exec }),
      (err) =>
        err instanceof UniversityFetchError &&
        err.code === "UNSUPPORTED_OPERATION" &&
        err.details.backend === "none" &&
        err.details.source === src &&
        typeof err.details.remediation === "string" &&
        err.details.remediation.includes(`login --source ${src}`) &&
        !JSON.stringify(err.toJSON()).includes("secret-pass")
    );
    assert.throws(
      () => deleteCredentials(src, { backend: "none", env: {}, runtimeConfig: {}, exec }),
      (err) =>
        err instanceof UniversityFetchError &&
        err.code === "UNSUPPORTED_OPERATION" &&
        err.details.backend === "none" &&
        err.details.source === src
    );
  }
  assert.equal(execCalls, 0);

  const status = getAuthStatus({ backend: "none", env: {}, runtimeConfig: {}, exec });
  assert.deepEqual(status, {
    webclass: { configured: false, username: null, backend: "none", mode: "manual_browser_login" },
    moodle: { configured: false, username: null, backend: "none", mode: "manual_browser_login" },
  });

  // Backend-aware guidance
  const noneMsg = formatSessionRequiredGuidance("webclass", { backend: "none", runtimeConfig: {} });
  assert.match(noneMsg, /university-fetch login --source webclass/);
  assert.doesNotMatch(noneMsg, /Keychain/i);

  const secretSvcMsg = formatSessionRequiredGuidance("moodle", { backend: "secret_service", runtimeConfig: {} });
  assert.match(secretSvcMsg, /auth-set --source moodle --username <id>/);

  const cmdMsg = formatSessionRequiredGuidance("webclass", { backend: "command", runtimeConfig: {} });
  assert.match(cmdMsg, /command/);
  assert.doesNotMatch(cmdMsg, /auth-set/);

  const ociMsg = formatSessionRequiredGuidance("moodle", { backend: "oci_vault", runtimeConfig: {} });
  assert.match(ociMsg, /oci_vault/);
  assert.doesNotMatch(ociMsg, /auth-set/);

  // Real source login error surfaces backend-aware guidance without Keychain mention under none
  await assert.rejects(
    () =>
      checkMoodleLoggedIn({
        config: { backend: "none", runtimeConfig: {} },
        evaluate: async () => ({
          url: "https://cms.cis.k.hosei.ac.jp/login/index.php",
          title: "Login",
          hasPassword: true,
          hasLogout: false,
          isLoginPath: true,
        }),
      }),
    (err) => err.code === "SESSION_REQUIRED" && !/Keychain/i.test(err.message) && /login --source moodle/.test(err.message)
  );

  await assert.rejects(
    () =>
      enterHoppiiPortal({
        config: { backend: "none", runtimeConfig: {} },
        withWebClassLogin: (fn) => fn(),
        navigate: async () => {},
        waitForCondition: async () => true,
        evaluate: async () => ({
          url: "https://hoppii.hosei.ac.jp/portal/",
          title: "Hoppii",
          ssoHref: null,
          loginHref: "https://hoppii.hosei.ac.jp/portal/login/login.php",
        }),
      }),
    (err) => err.code === "SESSION_REQUIRED" && !/Keychain/i.test(err.message) && /login --source webclass/.test(err.message)
  );
});

test("Item 2: default credential backend by OS and invalid backend rejection", () => {
  assert.equal(resolveCredentialBackend({ platform: "darwin", env: {}, runtimeConfig: {} }), "keychain");
  assert.equal(resolveCredentialBackend({ platform: "linux", env: {}, runtimeConfig: {} }), "none");
  assert.equal(resolveCredentialBackend({ platform: "win32", env: {}, runtimeConfig: {} }), "none");
  assert.equal(resolveCredentialBackend({ platform: "linux", env: {}, runtimeConfig: { auth: { backend: "oci_vault" } } }), "oci_vault");
  assert.equal(resolveCredentialBackend({ platform: "linux", env: { UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "secret_service" }, runtimeConfig: {} }), "secret_service");
  assert.equal(resolveCredentialBackend({ platform: "linux", env: { UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "command" }, runtimeConfig: {} }), "command");
  assert.equal(resolveCredentialBackend({ platform: "darwin", env: {}, runtimeConfig: {}, backend: "none" }), "none");

  assert.throws(
    () => resolveCredentialBackend({ backend: "bogus", env: {}, runtimeConfig: {} }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.throws(
    () => resolveCredentialBackend({ env: { UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "bogus" }, runtimeConfig: {} }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.throws(
    () => resolveCredentialBackend({ env: {}, runtimeConfig: { auth: { backend: "bogus" } } }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
  assert.throws(
    () => resolveCredentialBackend({ env: {}, runtimeConfig: { credential_backend: "bogus" } }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
});

test("Item 3: secret_service backend stores via stdin, loads, clears, and sanitizes unavailable environments", () => {
  const calls = [];
  const fakeSpawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "must-never-leak\n",
        stderr:
          "[/org/freedesktop/secrets/collection/login/1]\nlabel = university-fetch (webclass)\nattribute.service = university-fetch:webclass\nattribute.application = university-fetch\nattribute.username = student01\n",
      };
    }
    if (args[0] === "clear") return { status: 0, stdout: "", stderr: "" };
    if (args[0] === "store") return { status: 0, stdout: "", stderr: "" };
    if (args[0] === "lookup") {
      return { status: 0, stdout: "super-secret-pw", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };

  const saved = saveCredentials("webclass", "student01", "super-secret-pw", {
    backend: "secret_service",
    env: {},
    runtimeConfig: {},
    spawn: fakeSpawn,
  });
  assert.deepEqual(saved, { source: "webclass", username: "student01", stored: true, backend: "secret_service" });
  assert.equal(calls[0].bin, "secret-tool");
  assert.equal(calls[0].args[0], "search");
  assert.equal(calls[1].bin, "secret-tool");
  assert.equal(calls[1].args[0], "store");
  assert.equal(calls[1].opts.input, "super-secret-pw");
  assert.ok(!calls[1].args.join(" ").includes("super-secret-pw"), "password must never be passed in argv");

  const loaded = loadCredentials("webclass", {
    backend: "secret_service",
    env: {},
    runtimeConfig: {},
    spawn: fakeSpawn,
  });
  assert.deepEqual(loaded, { username: "student01", password: "super-secret-pw" });

  const statusOk = getAuthStatus({
    backend: "secret_service",
    env: {},
    runtimeConfig: {},
    spawn: fakeSpawn,
  });
  assert.deepEqual(statusOk.webclass, {
    configured: true,
    username: "student01",
    backend: "secret_service",
    available: true,
  });
  assert.doesNotMatch(JSON.stringify(statusOk), /must-never-leak|super-secret-pw/);

  const cleared = deleteCredentials("webclass", {
    backend: "secret_service",
    env: {},
    runtimeConfig: {},
    spawn: fakeSpawn,
  });
  assert.deepEqual(cleared, { source: "webclass", deleted: true, backend: "secret_service" });

  // Not found (search exit 0 with empty stderr -> deleted: false without invoking clear)
  const notFoundSpawn = (_bin, args) => {
    if (args[0] === "lookup") return { status: 1, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.equal(loadCredentials("moodle", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: notFoundSpawn }), null);
  assert.deepEqual(deleteCredentials("moodle", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: notFoundSpawn }), {
    source: "moodle",
    deleted: false,
    backend: "secret_service",
  });
  assert.deepEqual(getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: notFoundSpawn }).moodle, {
    configured: false,
    username: null,
    backend: "secret_service",
    available: true,
  });

  // Binary missing (ENOENT)
  const enoentSpawn = () => ({
    status: null,
    stdout: "",
    stderr: "",
    error: Object.assign(new Error("spawn secret-tool ENOENT secret-leak"), { code: "ENOENT" }),
  });
  for (const fn of [
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: enoentSpawn }),
    () => saveCredentials("webclass", "u", "p", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: enoentSpawn }),
    () => deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: enoentSpawn }),
  ]) {
    assert.throws(
      fn,
      (err) =>
        err.code === "CREDENTIAL_BACKEND_UNAVAILABLE" &&
        err.details.backend === "secret_service" &&
        err.details.reason === "binary_not_found" &&
        !JSON.stringify(err.toJSON()).includes("secret-leak")
    );
  }
  const enoentStatus = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: enoentSpawn });
  assert.deepEqual(enoentStatus.webclass, {
    configured: false,
    username: null,
    backend: "secret_service",
    available: false,
    reason: "binary_not_found",
  });

  // D-Bus / WSL2 unavailable
  const dbusSpawn = () => ({
    status: 1,
    stdout: "",
    stderr: "GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: Cannot autolaunch D-Bus without X11 secret-val",
  });
  assert.throws(
    () => loadCredentials("moodle", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dbusSpawn }),
    (err) =>
      err.code === "CREDENTIAL_BACKEND_UNAVAILABLE" &&
      err.details.reason === "service_unavailable" &&
      !JSON.stringify(err.toJSON()).includes("secret-val")
  );
  const dbusStatus = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dbusSpawn });
  assert.deepEqual(dbusStatus.moodle, {
    configured: false,
    username: null,
    backend: "secret_service",
    available: false,
    reason: "service_unavailable",
  });
});

test("Item 4: command backend resolves config, uses shell:false, handles pass/op output, and sanitizes errors", () => {
  const runtimeConfig = {
    auth: {
      backend: "command",
      command: ["~/bin/cred-helper", "shared-arg"],
      credentials: {
        webclass: {
          username: "wc-user",
          command: ["op", "read", "op://Private/Hosei/password"],
        },
        moodle: {
          username: "md-user",
        },
      },
    },
  };
  const env = { HOME: "/home/alice", PATH: "/usr/bin:/bin" };

  const wcCfg = resolveCommandAuthSourceConfig("webclass", { env, runtimeConfig });
  assert.deepEqual(wcCfg, {
    source: "webclass",
    username: "wc-user",
    command: ["op", "read", "op://Private/Hosei/password"],
    configured: true,
  });

  const mdCfg = resolveCommandAuthSourceConfig("moodle", { env, runtimeConfig });
  assert.deepEqual(mdCfg, {
    source: "moodle",
    username: "md-user",
    command: ["/home/alice/bin/cred-helper", "shared-arg"],
    configured: true,
  });

  // Env overrides
  const envOverride = resolveCommandAuthSourceConfig("webclass", {
    env: {
      ...env,
      UNIVERSITY_FETCH_SSO_USERNAME: "sso-user",
      UNIVERSITY_FETCH_SSO_COMMAND: '["pass","show","uni/sso"]',
    },
    runtimeConfig,
  });
  assert.equal(envOverride.username, "sso-user");
  assert.deepEqual(envOverride.command, ["pass", "show", "uni/sso"]);

  // Invalid command configs rejected
  for (const badEnv of [
    "not-json",
    "{}",
    "[]",
    '[""]',
    '["op", 123]',
    '["op", "bad\\u0000arg"]',
  ]) {
    assert.throws(
      () =>
        resolveCommandAuthSourceConfig("webclass", {
          env: { ...env, UNIVERSITY_FETCH_AUTH_COMMAND: badEnv },
          runtimeConfig: {},
        }),
      { code: "RUNTIME_CONFIG_INVALID" }
    );
  }
  assert.throws(
    () => resolveCommandAuthSourceConfig("webclass", { env, runtimeConfig: { auth: { command: "op read x" } } }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );

  // Execution with pass-style multi-line output (takes line 1)
  const calls = [];
  const fakeExec = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return "first-line-secret\nusername: md-user\nurl: https://example.test\n";
  };
  const loaded = loadCredentials("moodle", { env, runtimeConfig, exec: fakeExec });
  assert.deepEqual(loaded, { username: "md-user", password: "first-line-secret" });
  assert.equal(calls[0].bin, "/home/alice/bin/cred-helper");
  assert.deepEqual(calls[0].args, ["shared-arg"]);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.env.UNIVERSITY_FETCH_AUTH_SOURCE, "moodle");
  assert.equal(calls[0].opts.env.UNIVERSITY_FETCH_AUTH_USERNAME, "md-user");

  // Unconfigured returns null
  assert.equal(loadCredentialsFromCommand("moodle", { env, runtimeConfig: {}, exec: fakeExec }), null);

  // Empty output -> CREDENTIAL_NOT_CONFIGURED
  assert.throws(
    () => loadCredentialsFromCommand("webclass", { env, runtimeConfig, exec: () => "\n" }),
    (err) => err.code === "CREDENTIAL_NOT_CONFIGURED" && err.details.backend === "command"
  );

  // Errors sanitized (no stderr/stdout/args leak)
  assert.throws(
    () =>
      loadCredentialsFromCommand("webclass", {
        env,
        runtimeConfig,
        exec: () => {
          const e = new Error("spawn op ENOENT");
          e.code = "ENOENT";
          e.stderr = "secret-stderr-leak";
          throw e;
        },
      }),
    (err) =>
      err.code === "CREDENTIAL_FETCH_FAILED" &&
      err.details.reason === "command_not_found" &&
      !JSON.stringify(err.toJSON()).includes("op://Private") &&
      !JSON.stringify(err.toJSON()).includes("secret-stderr-leak")
  );
  assert.throws(
    () =>
      loadCredentialsFromCommand("webclass", {
        env,
        runtimeConfig,
        exec: () => {
          const e = new Error("timeout");
          e.code = "ETIMEDOUT";
          throw e;
        },
      }),
    (err) => err.code === "CREDENTIAL_FETCH_FAILED" && err.details.reason === "timeout"
  );

  // save/delete unsupported
  assert.throws(() => saveCredentials("webclass", "u", "p", { env, runtimeConfig }), { code: "UNSUPPORTED_OPERATION" });
  assert.throws(() => deleteCredentials("webclass", { env, runtimeConfig }), { code: "UNSUPPORTED_OPERATION" });

  // getAuthStatus never exposes command args
  const status = getAuthStatus({ env, runtimeConfig });
  assert.deepEqual(status.webclass, {
    configured: true,
    username: "wc-user",
    backend: "command",
    command_configured: true,
  });
  assert.doesNotMatch(JSON.stringify(status), /op:\/\/Private|shared-arg|cred-helper/);
});

test("Item 5: resolvePythonBin removes hardcoded /usr/bin/python3 and oci-venv fallbacks", (t) => {
  assert.equal(resolvePythonBin({ env: {}, runtimeConfig: {} }), "python3");
  assert.equal(resolvePythonBin({ env: {}, runtimeConfig: { python_bin: "~/venv/bin/python" } }), path.join(os.homedir(), "venv/bin/python"));
  assert.equal(resolvePythonBin({ env: { UNIVERSITY_FETCH_PYTHON: "/custom/py" }, runtimeConfig: { python_bin: "/other/py" } }), "/custom/py");
  assert.equal(resolvePythonBin({ pythonBin: "/arg/py", env: { UNIVERSITY_FETCH_PYTHON: "/custom/py" }, runtimeConfig: {} }), "/arg/py");
  assert.throws(() => resolvePythonBin({ pythonBin: "bad\0py", env: {}, runtimeConfig: {} }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => resolvePythonBin({ env: {}, runtimeConfig: { python_bin: "bad\0py" } }), { code: "RUNTIME_CONFIG_INVALID" });

  // OCI Vault defaults pythonBin to resolvePythonBin() instead of a hardcoded home-directory oci-venv path
  const ociCfg = resolveOciVaultSourceConfig("webclass", { env: {}, runtimeConfig: {} });
  assert.equal(ociCfg.pythonBin, "python3");

  // verify/ledger accept pythonBin option
  assert.equal(inspectZipBuffer(Buffer.from("not-a-zip"), { pythonBin: "/nonexistent/py" }).valid, false);
  const dir = makeTmpDir(t);
  const ledger = loadLedger(path.join(dir, "manifest.json"), { env: {} });
  recordFetchedItem(ledger, { item_id: "wc:C1:abc123def456", artifacts: [] });
  assert.throws(
    () => saveLedger(ledger, {}, { pythonBin: "/nonexistent/uf-python" }),
    (err) => err.code === "LEDGER_COMMIT_ERROR"
  );

  // Confirm no hardcoded /usr/bin/python3 or hardcoded home-directory oci-venv path remain in src/
  const srcFiles = [
    "src/layers/fetch.mjs",
    "src/core/ledger.mjs",
    "src/core/course-snapshots.mjs",
    "src/core/verify.mjs",
    "src/core/runtime-config.mjs",
  ];
  for (const rel of srcFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.ok(!content.includes("/usr/bin/python3"), `${rel} must not hardcode /usr/bin/python3`);
    assert.ok(!content.includes("oci-venv/bin/python"), `${rel} must not hardcode a home-directory oci-venv path`);
  }
});

test("Item 6: generalized wording and backward-compatible VPN Keychain/cert-pin fallback", async () => {
  assert.equal(DEFAULT_VPN_KEYCHAIN_SERVICE, "university-fetch:vpn");
  assert.equal(LEGACY_VPN_KEYCHAIN_SERVICE, "local.hoppiidesk.app.vpn");
  assert.equal(VPN_KEYCHAIN_SERVICE, "university-fetch:vpn");
  assert.equal(resolveVpnKeychainService({ env: {}, runtimeConfig: {} }), "university-fetch:vpn");
  assert.equal(DEFAULT_CERT_PIN_PATH, path.join(resolveConfigDir(), "vpn-config.json"));

  // Cert pin fallback on darwin only when unconfigured and primary missing and legacy exists
  const env = { HOME: "/home/macuser" };
  const primaryPin = "/home/macuser/.config/university-fetch/vpn-config.json";
  const legacyPin = "/home/macuser/Library/Application Support/Hoppii Desk/vpn-config.json";
  assert.equal(
    resolveVpnCertPinPath({ platform: "darwin", env, runtimeConfig: {}, existsSync: (p) => p === legacyPin }),
    legacyPin
  );
  assert.equal(
    resolveVpnCertPinPath({ platform: "darwin", env, runtimeConfig: {}, existsSync: (p) => p === primaryPin || p === legacyPin }),
    primaryPin
  );
  assert.equal(
    resolveVpnCertPinPath({ platform: "linux", env, runtimeConfig: {}, existsSync: (p) => p === legacyPin }),
    primaryPin
  );

  // VPN Keychain: tries primary first, falls back to legacy on darwin when unconfigured
  const fallbackMock = makeFakeSecuritySpawn({
    [LEGACY_VPN_KEYCHAIN_SERVICE]: { username: "legacy-user", password: "legacy-password" },
  });
  const legacyCreds = await readVpnCredentials({ platform: "darwin", exec: fallbackMock.spawnFn });
  assert.deepEqual(legacyCreds, { username: "legacy-user", password: "legacy-password" });
  assert.equal(fallbackMock.calls[0][fallbackMock.calls[0].indexOf("-s") + 1], DEFAULT_VPN_KEYCHAIN_SERVICE);
  assert.equal(fallbackMock.calls[1][fallbackMock.calls[1].indexOf("-s") + 1], LEGACY_VPN_KEYCHAIN_SERVICE);

  // Explicit service does NOT fall back to legacy
  const explicitMock = makeFakeSecuritySpawn({
    [LEGACY_VPN_KEYCHAIN_SERVICE]: { username: "legacy-user", password: "legacy-password" },
  });
  const explicitRes = await readVpnCredentials({
    platform: "darwin",
    service: "custom.vpn.service",
    exec: explicitMock.spawnFn,
  });
  assert.equal(explicitRes, null);
  assert.equal(explicitMock.calls.length, 1);

  // Generalized tool descriptions and messages
  const searchTool = MCP_TOOLS.find((t) => t.name === "search_materials");
  const authTool = MCP_TOOLS.find((t) => t.name === "auth_status");
  const diffTool = MCP_TOOLS.find((t) => t.name === "diff_tasks");
  assert.doesNotMatch(searchTool.description, /Mac path/i);
  assert.match(searchTool.description, /local file path/i);
  assert.doesNotMatch(authTool.description, /macOS Keychain/i);
  assert.doesNotMatch(diffTool.description, /after reading the Notion rules/i);

  assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, "src/core/config.mjs"), "utf8"), /Google Drive/);
  assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, "scripts/commit-ledger.py"), "utf8"), /Google Drive/);
  assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, "src/core/auth-breaker.mjs"), "utf8"), /OCI Vault \/ Keychain/);
  assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, "src/core/vpn.mjs"), "utf8"), /Hoppi VPN メニューバーアプリ/);
});

test("Item 7: auth-status/auth-set/auth-clear support all backends with backward-compatible schema in MCP and CLI", async (t) => {
  const dir = makeTmpDir(t);
  const env = { ...process.env, UNIVERSITY_FETCH_CONFIG_DIR: dir, HOME: dir };

  // MCP auth_status includes backend, auth, and keychain (with backward compat when mock omits backend)
  const mcp = createMcpHandler({
    handlers: {
      getAuthStatus: async () => ({
        webclass: { configured: true, username: "u1", backend: "secret_service", available: true },
        moodle: { configured: false, username: null, backend: "secret_service", available: true },
      }),
    },
  });
  const mcpRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "auth_status", arguments: {} },
  });
  const mcpPayload = JSON.parse(mcpRes.result.content[0].text);
  assert.equal(mcpPayload.ok, true);
  assert.equal(mcpPayload.backend, "secret_service");
  assert.equal(mcpPayload.auth.webclass.backend, "secret_service");
  assert.equal(mcpPayload.keychain.webclass.configured, true);

  // Keychain status always includes backend: "keychain"
  const kcStatus = getAuthStatus({
    backend: "keychain",
    env: {},
    runtimeConfig: {},
    exec: () => '"acct"<blob>="kc-user"\n',
  });
  assert.deepEqual(kcStatus.webclass, { configured: true, username: "kc-user", backend: "keychain" });
  assert.deepEqual(kcStatus.moodle, { configured: true, username: "kc-user", backend: "keychain" });

  // MCP auth_status derives backend when mock omits it
  const legacyMcp = createMcpHandler({
    handlers: {
      getAuthStatus: async () => ({
        webclass: { configured: false, username: null },
        moodle: { configured: false, username: null },
      }),
    },
  });
  const legacyRes = await legacyMcp.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "auth_status", arguments: {} },
  });
  const legacyPayload = JSON.parse(legacyRes.result.content[0].text);
  assert.equal(legacyPayload.ok, true);
  assert.equal(typeof legacyPayload.backend, "string");
  assert.deepEqual(legacyPayload.auth, legacyPayload.keychain);

  // CLI auth-status defaults to none on linux (or explicit --backend)
  const cliStatusRaw = execFileSync(process.execPath, [CLI_PATH, "auth-status", "--backend", "none"], {
    env,
    encoding: "utf8",
  });
  const cliStatus = JSON.parse(cliStatusRaw);
  assert.equal(cliStatus.ok, true);
  assert.equal(cliStatus.backend, "none");
  assert.deepEqual(cliStatus.auth, cliStatus.keychain);
  assert.equal(cliStatus.auth.webclass.mode, "manual_browser_login");
  assert.equal(cliStatus.auth.moodle.backend, "none");

  // CLI rejects invalid --backend
  let invalidFailed = false;
  try {
    execFileSync(process.execPath, [CLI_PATH, "auth-status", "--backend", "invalid_backend"], {
      env,
      encoding: "utf8",
    });
  } catch (err) {
    invalidFailed = true;
    const out = JSON.parse(err.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "INVALID_ARGUMENT");
  }
  assert.equal(invalidFailed, true);

  // CLI auth-set with --backend none returns clear UNSUPPORTED_OPERATION error
  let setFailed = false;
  try {
    execFileSync(process.execPath, [CLI_PATH, "auth-set", "--source", "webclass", "--username", "u1", "--backend", "none"], {
      env,
      input: "dummy-pass\n",
      encoding: "utf8",
    });
  } catch (err) {
    setFailed = true;
    const out = JSON.parse(err.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "UNSUPPORTED_OPERATION");
    assert.equal(out.error.backend, "none");
    assert.doesNotMatch(err.stdout, /dummy-pass/);
  }
  assert.equal(setFailed, true);

  // CLI auth-clear with --backend command returns UNSUPPORTED_OPERATION error
  let clearFailed = false;
  try {
    execFileSync(process.execPath, [CLI_PATH, "auth-clear", "--source", "moodle", "--backend", "command"], {
      env,
      encoding: "utf8",
    });
  } catch (err) {
    clearFailed = true;
    const out = JSON.parse(err.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, "UNSUPPORTED_OPERATION");
    assert.equal(out.error.backend, "command");
  }
  assert.equal(clearFailed, true);
});
