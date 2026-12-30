import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  deleteCredentials,
  formatSessionRequiredGuidance,
  getAuthStatus,
  loadCredentials,
  loadCredentialsFromCommand,
  loadCredentialsFromOciVault,
  saveCredentials,
} from "../src/core/keychain.mjs";
import {
  resolveCommandAuthSourceConfig,
  resolveLegacyVpnCertPinPath,
  resolveOciVaultSourceConfig,
  resolvePrimaryVpnCertPinPath,
} from "../src/core/runtime-config.mjs";
import {
  createMoodleVpnFallback,
  readVpnCredentials,
  resolveTrustedCert,
} from "../src/core/vpn.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { commitCourseSnapshot } from "../src/core/course-snapshots.mjs";
import { inspectZipBuffer, verifyDownloadedBuffer } from "../src/core/verify.mjs";
import { extractZipSafely, fetchItems } from "../src/layers/fetch.mjs";
import { readWebClassSubpage, resolveMoodleItem, resolveWebClassItem } from "../src/layers/resolve.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { buildResolvedItem } from "../src/core/schema.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p2r2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMinimalZipBuffer(t, dir) {
  const zipPath = path.join(dir, "sample.zip");
  execFileSync(
    "python3",
    [
      "-c",
      "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n    z.writestr('hello.txt', 'hello world')\n",
      zipPath,
    ],
    { stdio: "ignore" }
  );
  return { zipPath, buffer: fs.readFileSync(zipPath) };
}

function makeFakeSecuritySpawn(entryByService = {}) {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const service = args[args.indexOf("-s") + 1];
    const entry = entryByService[service];
    queueMicrotask(() => {
      if (!entry) {
        child.stderr.emit("data", "The specified item could not be found in the keychain.");
        child.emit("close", 44);
        return;
      }
      if (args.includes("-w")) {
        child.stdout.emit("data", `${entry.password}\n`);
      } else {
        child.stdout.emit("data", `"acct"<blob>="${entry.username}"\n`);
      }
      child.emit("close", 0);
    });
    return child;
  };
  return { spawnFn, calls };
}

function makeFakeHelper({ onStart, statusRunning = true, supportsVault = false } = {}) {
  return {
    socketPath: "/tmp/uf-PRIVATE-HELPER-1234.sock",
    getStatus: async () =>
      statusRunning
        ? {
            running: true,
            activeSession: false,
            state: "disconnected",
            capabilities: supportsVault ? ["stop_owned", "attach", "vault_credentials"] : ["stop_owned", "attach"],
            supportsOwnedStop: true,
            supportsAttach: true,
            supportsVaultCredentials: supportsVault,
          }
        : { running: false, activeSession: false, state: "disconnected" },
    launch: ({ onError, onLog, onExit }) => {
      queueMicrotask(() => {
        onStart?.({ onError, onLog, onExit });
      });
      return {
        isAlive: () => false,
        detach: () => {},
        stop: async () => ({ stopped: true }),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// P2R2-F1 (High): Oversized Secret Service passwords must not destroy existing entries
// ---------------------------------------------------------------------------
test("P2R2-F1: rejects >=8192-byte secret_service passwords and non-empty store stderr before clearing", () => {
  const calls = [];
  const spawn = (_bin, args) => {
    calls.push(args);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };

  const oversized = "a".repeat(8192);
  assert.throws(
    () => saveCredentials("webclass", "new_user", oversized, { backend: "secret_service", env: {}, runtimeConfig: {}, spawn }),
    (err) => err.code === "INVALID_ARGUMENT" && !err.message.includes(oversized)
  );
  assert.equal(calls.length, 0, "must not invoke secret-tool for oversized passwords");

  // Multi-byte UTF-8 boundary (>= 8192 bytes even though length < 8192 chars)
  const multibyteOver = "あ".repeat(2731); // 8193 UTF-8 bytes
  assert.throws(
    () => saveCredentials("webclass", "new_user", multibyteOver, { backend: "secret_service", env: {}, runtimeConfig: {}, spawn }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.equal(calls.length, 0);

  // Exactly 8191 UTF-8 bytes is allowed
  const ok8191 = "a".repeat(8191);
  const res = saveCredentials("webclass", "new_user", ok8191, { backend: "secret_service", env: {}, runtimeConfig: {}, spawn });
  assert.equal(res.stored, true);
  assert.deepEqual(calls.map((c) => c[0]), ["search", "store", "clear"]);

  // Status 0 with non-empty stderr on store must fail and NEVER clear old entries
  const warnCalls = [];
  const storeWarnSpawn = (_bin, args) => {
    warnCalls.push(args);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n",
      };
    }
    if (args[0] === "store") {
      return { status: 0, stdout: "", stderr: "secret-tool: password is too long" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () => saveCredentials("webclass", "new_user", "short-pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: storeWarnSpawn }),
    { code: "CREDENTIAL_STORE_FAILED" }
  );
  assert.deepEqual(warnCalls.map((c) => c[0]), ["search", "store"]);

  // Status 0 with permission denied stderr on store classifies as CREDENTIAL_BACKEND_UNAVAILABLE
  const storePermCalls = [];
  const storePermSpawn = (_bin, args) => {
    storePermCalls.push(args);
    if (args[0] === "search") {
      return { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n" };
    }
    if (args[0] === "store") {
      return { status: 0, stdout: "", stderr: "secret-tool: Permission denied" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () => saveCredentials("webclass", "new_user", "short-pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: storePermSpawn }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );
  assert.deepEqual(storePermCalls.map((c) => c[0]), ["search", "store"]);
});

// ---------------------------------------------------------------------------
// P2R2-F2 (Medium): auth-clear --source all handles absent entries cleanly
// ---------------------------------------------------------------------------
test("P2R2-F2: deleteCredentials and auth-clear --source all handle missing first source cleanly", (t) => {
  const dir = makeTmpDir(t);
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const logFile = path.join(dir, "calls.log");
  const fakeSecretTool = path.join(binDir, "secret-tool");
  fs.writeFileSync(
    fakeSecretTool,
    `#!/usr/bin/env bash
echo "$@" >> "${logFile}"
if [[ "$1" == "search" ]]; then
  if [[ "$*" == *"university-fetch:moodle"* ]]; then
    echo "[/org/freedesktop/secrets/collection/login/2]" >&2
    echo "attribute.username = moodle_user" >&2
  fi
  exit 0
fi
if [[ "$1" == "clear" ]]; then
  if [[ "$*" == *"university-fetch:moodle"* ]]; then
    exit 0
  fi
  exit 1
fi
exit 1
`,
    { mode: 0o755 }
  );

  const cli = spawnSync(
    process.execPath,
    [CLI_PATH, "auth-clear", "--source", "all", "--backend", "secret_service"],
    {
      encoding: "utf8",
      env: { ...process.env, HOME: dir, UNIVERSITY_FETCH_CONFIG_DIR: dir, PATH: `${binDir}:${process.env.PATH}` },
    }
  );
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.results, [
    { source: "webclass", deleted: false, backend: "secret_service" },
    { source: "moodle", deleted: true, backend: "secret_service" },
  ]);
  const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(calls.filter((l) => l.startsWith("clear") && l.includes("webclass")).length, 0);
  assert.equal(calls.filter((l) => l.startsWith("clear") && l.includes("moodle")).length, 1);

  // Race: search saw entry, clear exited 1 with empty stderr, re-search confirms 0 entries -> deleted: false
  let searches = 0;
  const raceClearedSpawn = (_bin, args) => {
    if (args[0] === "search") {
      searches++;
      return searches === 1
        ? { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" }
        : { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
  assert.deepEqual(
    deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: raceClearedSpawn }),
    { source: "webclass", deleted: false, backend: "secret_service" }
  );

  // Clear exited 1 with empty stderr, re-search STILL finds entry -> CREDENTIAL_BACKEND_UNAVAILABLE
  const stillPresentSpawn = (_bin, args) => {
    if (args[0] === "search") {
      return { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
  assert.throws(
    () => deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: stillPresentSpawn }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F3 (Medium): EACCES/EPERM and status-0 diagnostic lines fail closed
// ---------------------------------------------------------------------------
test("P2R2-F3: EACCES/EPERM and status-0 diagnostic lines are classified as unavailable", () => {
  for (const errCode of ["EACCES", "EPERM"]) {
    const permSpawn = () => ({
      status: null,
      stdout: "",
      stderr: "",
      error: Object.assign(new Error(`spawn secret-tool ${errCode}`), { code: errCode }),
    });
    assert.throws(
      () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: permSpawn }),
      (err) => err.code === "CREDENTIAL_BACKEND_UNAVAILABLE" && err.details.reason === "permission_denied"
    );
    const st = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: permSpawn }).webclass;
    assert.deepEqual(st, {
      configured: false,
      username: null,
      backend: "secret_service",
      available: false,
      reason: "permission_denied",
    });
  }

  // Status 0 with diagnostic stderr line -> unavailable, not absence
  const diagOnlySpawn = () => ({ status: 0, stdout: "", stderr: "secret-tool: Permission denied\n" });
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: diagOnlySpawn }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );
  assert.equal(
    getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: diagOnlySpawn }).webclass.available,
    false
  );

  // Status 0 with both a diagnostic line AND valid metadata -> still unavailable!
  const mixedCalls = [];
  const mixedSpawn = (_bin, args) => {
    mixedCalls.push(args[0]);
    return {
      status: 0,
      stdout: "",
      stderr:
        "secret-tool: locked collection skipped\n" +
        "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n",
    };
  };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );
  assert.deepEqual(mixedCalls, ["search"]);
  assert.deepEqual(
    getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }).webclass,
    { configured: false, username: null, backend: "secret_service", available: false, reason: "service_unavailable" }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F4 (Medium): VPN Keychain subprocess enforces NODE_DEBUG guard and minimal env
// ---------------------------------------------------------------------------
test("P2R2-F4: readVpnCredentials checks NODE_DEBUG guard, passes allowlisted env, and propagates INSECURE_DEBUG_ENV", async () => {
  const mock = makeFakeSecuritySpawn({
    "university-fetch:vpn": { username: "vpnuser", password: "vpnpassword" },
  });
  const noisyEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/fake/home",
    TMPDIR: "/tmp",
    LANG: "en_US.UTF-8",
    UNIVERSITY_FETCH_AUTH_COMMAND: '["/secret/cmd"]',
    SECRET_TOKEN: "top-secret",
  };
  const creds = await readVpnCredentials({ platform: "darwin", exec: mock.spawnFn, env: noisyEnv });
  assert.equal(creds.username, "vpnuser");
  assert.equal(creds.credentialSource, "keychain");
  assert.deepEqual(mock.calls[0].opts.env, {
    PATH: "/usr/bin:/bin",
    HOME: "/fake/home",
    TMPDIR: "/tmp",
    LANG: "en_US.UTF-8",
  });

  // NODE_DEBUG=child_process throws INSECURE_DEBUG_ENV before spawning
  const debugMock = makeFakeSecuritySpawn({
    "university-fetch:vpn": { username: "vpnuser", password: "vpnpassword" },
  });
  await assert.rejects(
    () =>
      readVpnCredentials({
        platform: "darwin",
        exec: debugMock.spawnFn,
        env: { ...noisyEnv, NODE_DEBUG: "child_process" },
      }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  assert.equal(debugMock.calls.length, 0);

  // Propagates through createMoodleVpnFallback without being rewritten to VPN_UNAVAILABLE
  const fallback = createMoodleVpnFallback({
    platform: "darwin",
    env: { ...noisyEnv, NODE_DEBUG: "child_process" },
    helperClient: makeFakeHelper(),
    probe: async () => false,
    wait: async () => {},
  });
  await assert.rejects(
    () => fallback.withMoodleFallback(async () => "ok"),
    { code: "INSECURE_DEBUG_ENV" }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F5 (Medium): Exact raw username preservation and invalid metadata write guard
// ---------------------------------------------------------------------------
test("P2R2-F5: preserves whitespace in Secret Service username comparison and blocks store over invalid metadata", () => {
  const trailingSpaceSpawn = (_bin, args) => {
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr:
          "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = a\n" +
          "[/org/freedesktop/secrets/collection/login/2]\nattribute.username = a \n",
      };
    }
    throw new Error("should not call lookup or store");
  };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: trailingSpaceSpawn }),
    { code: "CREDENTIAL_AMBIGUOUS" }
  );
  assert.equal(
    getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: trailingSpaceSpawn }).webclass.ambiguous,
    true
  );

  const ctrlCalls = [];
  const ctrlMetadataSpawn = (_bin, args) => {
    ctrlCalls.push(args[0]);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = bad\x07user\n",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () => saveCredentials("webclass", "good_user", "good_pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: ctrlMetadataSpawn }),
    (err) => err.code === "CREDENTIAL_STORE_FAILED" && /auth-clear/.test(err.message)
  );
  assert.deepEqual(ctrlCalls, ["search"]);
});

// ---------------------------------------------------------------------------
// P2R2-F6 (Medium): Invalid primary VPN pin fails closed; empty {} falls back to legacy on macOS
// ---------------------------------------------------------------------------
test("P2R2-F6: invalid primary pin fails closed and {} primary consults valid legacy Hoppii Desk pin on darwin", async (t) => {
  const dir = makeTmpDir(t);
  const env = { HOME: dir, UNIVERSITY_FETCH_CONFIG_DIR: path.join(dir, ".config", "university-fetch") };
  const primaryPath = resolvePrimaryVpnCertPinPath({ env });
  const legacyPath = resolveLegacyVpnCertPinPath({ env });
  fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  fs.writeFileSync(legacyPath, JSON.stringify({ trustedCert: "a".repeat(64) }));

  // Primary has {} -> falls back to legacy pin on macOS and rejects mismatched live fingerprint b*64
  fs.writeFileSync(primaryPath, "{}");
  await assert.rejects(
    () => resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "b".repeat(64) }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "cert_mismatch"
  );
  const matched = await resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "a".repeat(64) });
  assert.equal(matched, "a".repeat(64));

  // Primary has malformed JSON -> fails closed with cert_pin_invalid (never accepts b*64)
  fs.writeFileSync(primaryPath, "{malformed");
  await assert.rejects(
    () => resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "b".repeat(64) }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "cert_pin_invalid" && !err.message.includes(primaryPath)
  );

  // Primary has malformed trustedCert value -> fails closed with cert_pin_invalid
  fs.writeFileSync(primaryPath, JSON.stringify({ trustedCert: "not-a-sha256" }));
  await assert.rejects(
    () => resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "b".repeat(64) }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "cert_pin_invalid"
  );

  // Primary is missing, legacy is malformed -> fails closed with cert_pin_invalid
  fs.rmSync(primaryPath);
  fs.writeFileSync(legacyPath, "{bad");
  await assert.rejects(
    () => resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "b".repeat(64) }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "cert_pin_invalid" && !err.message.includes(legacyPath)
  );
});

// ---------------------------------------------------------------------------
// P2R2-F7 (Medium): VPN errors never disclose local paths or raw helper diagnostics via MCP
// ---------------------------------------------------------------------------
test("P2R2-F7: VPN errors sanitize helper diagnostics, socket paths, pin paths, and omit recent_logs", async (t) => {
  const dir = makeTmpDir(t);
  const pinFile = path.join(dir, "PRIVATE-PIN-DIR", "vpn-config.json");
  fs.mkdirSync(path.dirname(pinFile), { recursive: true });
  fs.writeFileSync(pinFile, JSON.stringify({ trustedCert: "a".repeat(64) }));

  // 1. cert_mismatch omits pin path
  await assert.rejects(
    () => resolveTrustedCert({ configPath: pinFile, fetchCert: async () => "b".repeat(64) }),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "cert_mismatch" &&
      !JSON.stringify(err.toJSON()).includes("PRIVATE-PIN-DIR") &&
      !JSON.stringify(err.toJSON()).includes(pinFile)
  );

  // 2. helper_unavailable omits socket_path
  const downFallback = createMoodleVpnFallback({
    helperClient: makeFakeHelper({ statusRunning: false }),
    probe: async () => false,
    wait: async () => {},
  });
  await assert.rejects(
    () => downFallback.withMoodleFallback(async () => "ok"),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "helper_unavailable" &&
      !("socket_path" in err.details) &&
      !JSON.stringify(err.toJSON()).includes("PRIVATE-HELPER")
  );

  // 3. Helper CREDENTIAL_FETCH_FAILED diagnostic and raw log do NOT leak via MCP error payload
  const leakFallback = createMoodleVpnFallback({
    helperClient: makeFakeHelper({
      supportsVault: true,
      onStart: ({ onLog, onError, onExit }) => {
        onLog("diagnostic /home/demo/PRIVATE-HELPER: MARKER-87");
        onError({ code: "CREDENTIAL_FETCH_FAILED", message: "diagnostic /home/demo/PRIVATE-HELPER: MARKER-87" });
        onExit({ code: 1, stderr: "MARKER-87", errorCode: "CREDENTIAL_FETCH_FAILED" });
      },
    }),
    probe: async () => false,
    wait: async () => {},
    platform: "linux",
  });
  const mcp = createMcpHandler({
    handlers: {
      listCourses: async () => leakFallback.withMoodleFallback(async () => ({ ok: true })),
    },
  });
  const mcpRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "list_courses", arguments: { source: "moodle" } },
  });
  const serialized = JSON.stringify(mcpRes);
  assert.doesNotMatch(serialized, /PRIVATE-HELPER|MARKER-87|recent_logs|socket_path/);
});

// ---------------------------------------------------------------------------
// P2R2-F8 (Medium) & P2R2-F12 (Low): Sanitized Python subprocess errors & PYTHON_UNAVAILABLE
// ---------------------------------------------------------------------------
test("P2R2-F8 & P2R2-F12: Python subprocess errors are sanitized and missing/broken Python is not CORRUPT_ZIP", async (t) => {
  const dir = makeTmpDir(t);
  const { zipPath, buffer: validZip } = makeMinimalZipBuffer(t, dir);
  const missingPy = "/nonexistent/uf-secret-python-path";
  const manifestPath = path.join(dir, "PRIVATE-LEDGER", "manifest.json");

  // saveLedger with nonexistent interpreter hides interpreter and manifest path
  const ledger = loadLedger(manifestPath);
  recordFetchedItem(ledger, { item_id: "md:1:abc123def456", artifacts: [] });
  assert.throws(
    () => saveLedger(ledger, {}, { pythonBin: missingPy }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return err.code === "LEDGER_COMMIT_ERROR" && !json.includes(missingPy) && !json.includes("PRIVATE-LEDGER");
    }
  );

  // saveLedger with /bin/ls hides raw stderr
  assert.throws(
    () => saveLedger(ledger, {}, { pythonBin: "/bin/ls" }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return err.code === "LEDGER_COMMIT_ERROR" && !json.includes("/bin/ls") && !("stderr" in (err.details || {}));
    }
  );

  // commitCourseSnapshot with nonexistent interpreter
  await assert.rejects(
    () =>
      commitCourseSnapshot(
        path.join(dir, "PRIVATE-SNAP", "snap.json"),
        { version: 1, revision: 1, checked_at: "2026-01-01T00:00:00Z", items: {} },
        { pythonBin: missingPy }
      ),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return err.code === "SNAPSHOT_WRITE_ERROR" && !json.includes(missingPy) && !json.includes("PRIVATE-SNAP");
    }
  );

  // verifyDownloadedBuffer with missing python -> PYTHON_UNAVAILABLE (NOT CORRUPT_ZIP)
  const missingCheck = verifyDownloadedBuffer(validZip, { filename: "ok.zip", pythonBin: missingPy });
  assert.equal(missingCheck.ok, false);
  assert.equal(missingCheck.code, "PYTHON_UNAVAILABLE");
  assert.ok(!missingCheck.message.includes(missingPy));

  // verifyDownloadedBuffer with /bin/ls -> VERIFICATION_FAILED (no -c script or raw stderr)
  const lsCheck = verifyDownloadedBuffer(validZip, { filename: "ok.zip", pythonBin: "/bin/ls" });
  assert.equal(lsCheck.ok, false);
  assert.equal(lsCheck.code, "VERIFICATION_FAILED");
  assert.doesNotMatch(lsCheck.message, /\/bin\/ls|zipfile|import json|UF_ZIP_INVALID/);

  // inspectZipBuffer with real Python on corrupt zip still returns CORRUPT_ZIP with sanitized message
  const corruptZip = Buffer.from(validZip);
  corruptZip[42] ^= 0xff; // flip a payload byte inside 'hello.txt' to break CRC32
  const corruptCheck = verifyDownloadedBuffer(corruptZip, { filename: "bad.zip" });
  assert.equal(corruptCheck.ok, false);
  assert.equal(corruptCheck.code, "CORRUPT_ZIP");

  // extractZipSafely with a failing stub exposes zero paths, script names, or executables
  const falseStub = path.join(dir, "false");
  fs.writeFileSync(falseStub, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.throws(
    () => extractZipSafely(zipPath, path.join(dir, "extracted"), { pythonBin: falseStub }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "ZIP_EXTRACT_ERROR" &&
        !json.includes(falseStub) &&
        !json.includes("extract-zip.py") &&
        !json.includes(zipPath)
      );
    }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F9 (Low): Control characters rejected in passwords and raw env usernames
// ---------------------------------------------------------------------------
test("P2R2-F9: rejects control characters in passwords across all backends and raw env strings", () => {
  // saveCredentials
  assert.throws(
    () => saveCredentials("webclass", "u1", "pw\ttab", { backend: "secret_service", env: {}, runtimeConfig: {} }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.throws(
    () => saveCredentials("webclass", "u1", "pw\x7fdel", { backend: "keychain", env: {}, runtimeConfig: {} }),
    { code: "INVALID_ARGUMENT" }
  );

  // command backend (after first line extraction!)
  assert.throws(
    () =>
      loadCredentialsFromCommand("webclass", {
        env: {},
        runtimeConfig: { auth: { backend: "command", command: ["/bin/echo"], credentials: { webclass: { username: "u1" } } } },
        exec: () => "pw\ttab\nignored-second-line\n",
      }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
  assert.deepEqual(
    loadCredentialsFromCommand("webclass", {
      env: {},
      runtimeConfig: { auth: { backend: "command", command: ["/bin/echo"], credentials: { webclass: { username: "u1" } } } },
      exec: () => "clean-pw\nignored-metadata\n",
    }),
    { username: "u1", password: "clean-pw" }
  );

  // oci_vault backend
  assert.throws(
    () =>
      loadCredentialsFromOciVault("webclass", {
        env: {},
        runtimeConfig: { auth: { backend: "oci_vault", credentials: { webclass: { username: "u1", secret_ocid: "ocid1.test" } } } },
        exec: () => "pw\ttab",
      }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );

  // secret_service backend
  const ctrlLookupSpawn = (_bin, args) =>
    args[0] === "search"
      ? { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" }
      : { status: 0, stdout: "pw\ttab", stderr: "" };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: ctrlLookupSpawn }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );

  // keychain backend
  assert.throws(
    () =>
      loadCredentials("webclass", {
        backend: "keychain",
        platform: "darwin",
        env: {},
        runtimeConfig: {},
        spawn: (_bin, args) =>
          args.includes("-g")
            ? {
                status: 0,
                stdout: "",
                stderr: `password: 0x${Buffer.from("pw\ttab", "utf8").toString("hex")}\n`,
              }
            : { status: 0, stdout: '"acct"<blob>="u1"\n', stderr: "" },
      }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );

  // raw env usernames ending in \r must fail rather than be trimmed silently
  assert.throws(
    () =>
      resolveCommandAuthSourceConfig("webclass", {
        env: { UNIVERSITY_FETCH_WEBCLASS_USERNAME: "u1\r", UNIVERSITY_FETCH_AUTH_COMMAND: '["/bin/true"]' },
        runtimeConfig: {},
      }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
  assert.throws(
    () =>
      resolveOciVaultSourceConfig("moodle", {
        env: { UNIVERSITY_FETCH_MOODLE_USERNAME: "u1\r", UNIVERSITY_FETCH_MOODLE_SECRET_OCID: "ocid1.x" },
        runtimeConfig: {},
      }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F10 (Low): Consistent formatSessionRequiredGuidance on mid-operation session expiry
// ---------------------------------------------------------------------------
test("P2R2-F10: mid-operation session expiry branches use formatSessionRequiredGuidance", async (t) => {
  const dir = makeTmpDir(t);
  const noneConfig = { env: {}, runtimeConfig: { auth: { backend: "none" } } };
  const expectedWebClass = formatSessionRequiredGuidance("webclass", noneConfig);
  const expectedMoodle = formatSessionRequiredGuidance("moodle", noneConfig);

  // 1. readWebClassSubpage textbook redirect
  await assert.rejects(
    () =>
      readWebClassSubpage(
        { get: async () => ({ url: () => "https://idp.hosei.ac.jp/login", status: () => 200, text: async () => "" , dispose: async () => {} }) },
        "https://lms2025.hosei.ac.jp/webclass/txtbk_show_text.php?set_contents_id=AAA",
        { config: noneConfig }
      ),
    (err) => err.code === "SESSION_REQUIRED" && err.message === expectedWebClass
  );

  // 2. resolveMoodleItem redirect to login
  await assert.rejects(
    () =>
      resolveMoodleItem({
        item: {
          item_id: "md:1:abc123def456",
          source: "moodle",
          course_code: "1",
          course_name: "Test",
          title: "Doc",
          url: "https://cms.cis.k.hosei.ac.jp/mod/page/view.php?id=1",
        },
        page: { config: noneConfig },
        requestContext: {
          get: async () => ({
            url: () => "https://cms.cis.k.hosei.ac.jp/login/index.php",
            status: () => 200,
            headers: () => ({ "content-type": "text/html" }),
            text: async () => "<html></html>",
            dispose: async () => {},
          }),
        },
      }),
    (err) => err.code === "SESSION_REQUIRED" && err.message === expectedMoodle
  );

  // 3. resolveWebClassItem HTML frame login page
  await assert.rejects(
    () =>
      resolveWebClassItem({
        item: {
          item_id: "wc:1:abc123def456",
          source: "webclass",
          course_code: "1",
          course_name: "Test",
          title: "Page",
          type_label: "教材",
          url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
        },
        liveUrl: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
        page: {
          config: noneConfig,
          navigateForResolve: async () => ({ status: () => 200 }),
          waitForLoadState: async () => {},
          waitForTimeout: async () => {},
          goto: async () => {},
          url: () => "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
          frames: () => [
            {
              name: () => "AttachedQuestion",
              url: () => "https://lms2025.hosei.ac.jp/webclass/txtbk_frame.php",
              evaluate: async (fn) => {
                const src = String(fn);
                if (src.includes("outerHTML")) {
                  return "<html><head><title>ログイン</title></head><body><input type='password'></body></html>";
                }
                return { anchors: [], videos: [], iframeSrcs: [], nextBtn: false };
              },
            },
          ],
          evaluate: async (fn) => {
            const src = String(fn);
            if (src.includes("show_info") && src.includes("location.href")) return "";
            if (src.includes("TxtbkSession")) {
              return {
                url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
                persistentValues: "",
              };
            }
            if (src.includes("startButton")) {
              return {
                isLogin: false,
                url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
                title: "",
                text: "",
                startButton: null,
              };
            }
            return {
              directDataFiles: [],
              fileLinks: [],
              fileDownLinks: [],
              videoUrls: [],
              externalUrls: [],
              hasNextPage: false,
            };
          },
        },
        pwPage: { waitForTimeout: async () => {}, frames: () => [], mainFrame: () => ({}) },
        guard: { allowMaterialEntry: () => {} },
        requestContext: { get: async () => ({ url: () => "", status: () => 200, text: async () => "", dispose: async () => {} }) },
      }),
    (err) => err.code === "SESSION_REQUIRED" && err.message === expectedWebClass
  );

  // 4. fetchItems downloaded login HTML
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = path.join(dir, "course-map.json");
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      base_dir: baseDir,
      courses: [{ webclass_code: "C1", course_name: "Test", folder: "Test" }],
    })
  );
  const item = buildResolvedItem({
    item_id: "wc:C1:loginhtml0001",
    source: "webclass",
    course_code: "C1",
    course_name: "Test",
    title: "Slide",
    resolved_type: "single_file",
    artifacts: [{ name: "slide.pdf", url: "https://hoppii.hosei.ac.jp/webclass/download.php/slide.pdf", mime_hint: "application/pdf" }],
  });
  await assert.rejects(
    () =>
      fetchItems({
        resolvedItems: [item],
        manifestPath: path.join(dir, "manifest.json"),
        courseMapPath,
        destRoot: baseDir,
        env: {},
        runtimeConfig: { auth: { backend: "none" } },
        downloader: async () => ({
          buffer: Buffer.from("<html><head><title>Sign in</title></head><body><input type='password'></body></html>"),
          contentType: "text/html",
        }),
      }),
    (err) => err.code === "SESSION_REQUIRED" && err.message === expectedWebClass
  );
});

// ---------------------------------------------------------------------------
// P2R2-F11 (Low): Generic custom VPN readCredentials must not be labeled as Keychain
// ---------------------------------------------------------------------------
test("P2R2-F11: generic custom readCredentials omits Keychain guidance on auth_failed", async () => {
  const customFallback = createMoodleVpnFallback({
    helperClient: makeFakeHelper({
      onStart: ({ onLog, onExit }) => {
        onLog("ERROR:  Could not authenticate");
        onExit({ code: 1 });
      },
    }),
    readCredentials: async () => ({ username: "custom-user", password: "custom-password" }),
    resolveCert: async () => "a".repeat(64),
    probe: async () => false,
    wait: async () => {},
    platform: "darwin",
  });
  await assert.rejects(
    () => customFallback.withMoodleFallback(async () => "ok"),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "auth_failed" &&
      !/Keychain/i.test(err.message)
  );
});
