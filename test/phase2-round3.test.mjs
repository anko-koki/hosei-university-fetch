import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";

import {
  deleteCredentials,
  formatSessionRequiredGuidance,
  getAuthStatus,
  loadCredentials,
  loadCredentialsFromOciVault,
  saveCredentials,
} from "../src/core/keychain.mjs";
import { resolveOciVaultSourceConfig } from "../src/core/runtime-config.mjs";
import {
  createMoodleVpnFallback,
  readVpnCredentials,
  resolveTrustedCert,
} from "../src/core/vpn.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { commitCourseSnapshot } from "../src/core/course-snapshots.mjs";
import { inspectZipBuffer, verifyDownloadedBuffer } from "../src/core/verify.mjs";
import { extractZipSafely, fetchItems } from "../src/layers/fetch.mjs";
import { resolveWebClassItem } from "../src/layers/resolve.mjs";
import { buildChromiumLaunchEnv, DedicatedBrowser } from "../src/browser/context.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { buildResolvedItem, UniversityFetchError } from "../src/core/schema.mjs";

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p2r3-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeValidZipBuffer(dir) {
  const zipPath = path.join(dir, "sample.zip");
  const script = [
    "import sys, zipfile",
    "with zipfile.ZipFile(sys.argv[1], 'w') as zf:",
    "    zf.writestr('hello.txt', 'hello world')",
  ].join("\n");
  execFileSync("python3", ["-c", script, zipPath]);
  return { zipPath, buffer: fs.readFileSync(zipPath) };
}

function makeFakeHelper({
  statusRunning = true,
  activeSession = false,
  state = "disconnected",
  owner = null,
  supportsAttach = true,
  supportsVault = false,
  rejectAttach = false,
  onStart,
} = {}) {
  return {
    socketPath: "/tmp/uf-PRIVATE-R3.sock",
    getStatus: async () => ({
      running: statusRunning,
      activeSession,
      state,
      owner,
      capabilities: supportsVault
        ? ["stop_owned", "attach", "vault_credentials"]
        : ["stop_owned", "attach"],
      supportsOwnedStop: true,
      supportsAttach,
      supportsVaultCredentials: supportsVault,
    }),
    attach: async () => {
      if (rejectAttach) throw new Error("denied");
      return { attached: true, release: () => {} };
    },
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
// P2R3-F1 (Medium): Child-process debug guard & env filtering outside credential loaders
// ---------------------------------------------------------------------------
test("P2R3-F1: NODE_DEBUG=child_process fails closed across verify, ledger, snapshots, extract, vpn, and browser", async (t) => {
  const dir = makeTmpDir(t);
  const { zipPath, buffer: validZip } = makeValidZipBuffer(dir);
  const debugEnv = { NODE_DEBUG: "child_process", UNIVERSITY_FETCH_AUTH_COMMAND: '["/secret/cmd"]' };

  // verify.mjs (inspectZipBuffer + verifyDownloadedBuffer)
  assert.throws(
    () => inspectZipBuffer(validZip, { env: debugEnv }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  assert.throws(
    () => verifyDownloadedBuffer(validZip, { filename: "sample.zip", env: debugEnv }),
    { code: "INSECURE_DEBUG_ENV" }
  );

  // ledger.mjs (saveLedger)
  const manifestPath = path.join(dir, "manifest.json");
  const ledger = loadLedger(manifestPath);
  assert.throws(
    () => saveLedger(ledger, {}, { env: debugEnv }),
    { code: "INSECURE_DEBUG_ENV" }
  );

  // course-snapshots.mjs (commitCourseSnapshot)
  await assert.rejects(
    () =>
      commitCourseSnapshot(
        path.join(dir, "snap.json"),
        { version: 1, revision: 1, checked_at: "2026-01-01T00:00:00Z", items: {} },
        { env: debugEnv }
      ),
    { code: "INSECURE_DEBUG_ENV" }
  );

  // fetch.mjs (extractZipSafely)
  assert.throws(
    () => extractZipSafely(zipPath, path.join(dir, "extracted"), { env: debugEnv }),
    { code: "INSECURE_DEBUG_ENV" }
  );

  // browser/context.mjs (DedicatedBrowser.launch in pipe mode propagates INSECURE_DEBUG_ENV)
  await assert.rejects(
    () =>
      DedicatedBrowser.launch({
        profileDir: path.join(dir, "profile"),
        transport: "pipe",
        env: debugEnv,
        runtimeConfig: {},
      }),
    { code: "INSECURE_DEBUG_ENV" }
  );

  // browser/context.mjs env scrubber strips credential/auth env vars while keeping display/XDG/Playwright vars
  const scrubbed = buildChromiumLaunchEnv({
    PATH: "/usr/bin:/bin",
    HOME: "/home/demo",
    DISPLAY: ":0",
    XDG_RUNTIME_DIR: "/run/user/1000",
    PLAYWRIGHT_BROWSERS_PATH: "/opt/pw",
    UNIVERSITY_FETCH_AUTH_COMMAND: '["/secret/auth"]',
    UNIVERSITY_FETCH_WEBCLASS_COMMAND: '["/secret/wc"]',
    UNIVERSITY_FETCH_SSO_SECRET_OCID: "ocid1.secret",
    UNIVERSITY_FETCH_OCI_VAULT_ID: "ocid1.vault",
    UNIVERSITY_FETCH_MOODLE_USERNAME: "student1",
    UNIVERSITY_FETCH_MOODLE_PASSWORD: "pw",
    UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault",
  });
  assert.equal(scrubbed.DISPLAY, ":0");
  assert.equal(scrubbed.XDG_RUNTIME_DIR, "/run/user/1000");
  assert.equal(scrubbed.PLAYWRIGHT_BROWSERS_PATH, "/opt/pw");
  assert.equal(scrubbed.PATH, "/usr/bin:/bin");
  for (const key of [
    "UNIVERSITY_FETCH_AUTH_COMMAND",
    "UNIVERSITY_FETCH_WEBCLASS_COMMAND",
    "UNIVERSITY_FETCH_SSO_SECRET_OCID",
    "UNIVERSITY_FETCH_OCI_VAULT_ID",
    "UNIVERSITY_FETCH_MOODLE_USERNAME",
    "UNIVERSITY_FETCH_MOODLE_PASSWORD",
    "UNIVERSITY_FETCH_CREDENTIAL_BACKEND",
  ]) {
    assert.equal(key in scrubbed, false, `expected ${key} to be scrubbed from Chromium env`);
  }

  // vpn.mjs route check subprocess propagates INSECURE_DEBUG_ENV in a child process with NODE_DEBUG=child_process
  const probeScript = `
    import { createMoodleVpnFallback } from ${JSON.stringify(new URL("../src/core/vpn.mjs", import.meta.url).href)};
    const vpn = createMoodleVpnFallback({
      platform: "linux",
      env: process.env,
      helperClient: {
        socketPath: "/nonexistent/uf.sock",
        getStatus: async () => ({ running: false, activeSession: false, state: "disconnected", lastError: "ENOENT" }),
      },
      probe: async () => "192.0.2.1",
      wait: async () => {},
    });
    try {
      await vpn.withMoodleFallback(async () => "ok");
      console.log("UNEXPECTED_OK");
    } catch (err) {
      console.log(JSON.stringify({ code: err?.code }));
    }
  `;
  const proc = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      NODE_DEBUG: "child_process",
      UNIVERSITY_FETCH_AUTH_COMMAND: "PRIVATE_ENV_MARKER_R3",
    },
  });
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(JSON.parse(proc.stdout.trim()).code, "INSECURE_DEBUG_ENV");
  assert.equal(proc.stderr.includes("PRIVATE_ENV_MARKER_R3"), false);
});

// ---------------------------------------------------------------------------
// P2R3-F2 (Medium): VPN helper metadata allowlisting & security spawn error sanitization
// ---------------------------------------------------------------------------
test("P2R3-F2: VPN errors allowlist helper_error_code, sanitize session_owner, and redact security spawn errors", async () => {
  // 1. Arbitrary helper error code is omitted from details
  const codeFallback = createMoodleVpnFallback({
    platform: "linux",
    helperClient: makeFakeHelper({
      supportsVault: true,
      onStart: ({ onError, onExit }) => {
        onError({ code: "CREDENTIAL_PRIVATE_MARKER_87", message: "raw leak" });
        onExit({ code: 1, stderr: "raw stderr", errorCode: "CREDENTIAL_PRIVATE_MARKER_87" });
      },
    }),
    probe: async () => false,
    wait: async () => {},
  });
  await assert.rejects(
    () => codeFallback.withMoodleFallback(async () => "ok"),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "VPN_UNAVAILABLE" &&
        err.details.reason === "credential_error" &&
        !("helper_error_code" in err.details) &&
        !json.includes("CREDENTIAL_PRIVATE_MARKER_87")
      );
    }
  );

  // 2. Arbitrary session_owner string is mapped to "other_client" in message & details
  const ownerFallback = createMoodleVpnFallback({
    platform: "linux",
    helperClient: makeFakeHelper({
      activeSession: true,
      state: "connected",
      owner: "/home/demo/PRIVATE-OWNER",
      rejectAttach: true,
    }),
    probe: async () => false,
    wait: async () => {},
  });
  await assert.rejects(
    () => ownerFallback.withMoodleFallback(async () => "ok"),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "VPN_UNAVAILABLE" &&
        err.details.session_owner === "other_client" &&
        !json.includes("PRIVATE-OWNER") &&
        !json.includes("/home/demo")
      );
    }
  );

  // 3. Known safe session_owner ("hoppii-desk") is preserved
  const knownOwnerFallback = createMoodleVpnFallback({
    platform: "linux",
    helperClient: makeFakeHelper({
      activeSession: true,
      state: "connected",
      owner: "hoppii-desk",
      rejectAttach: true,
    }),
    probe: async () => true,
    wait: async () => {},
  });
  await assert.rejects(
    () => knownOwnerFallback.withMoodleFallback(async () => "ok"),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.session_owner === "hoppii-desk"
  );

  // 4. Raw security spawn error never exposes executable path
  const missingBin = "/private/path/to/security-missing";
  const failSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      child.emit("error", Object.assign(new Error(`spawn ${missingBin} ENOENT`), { code: "ENOENT" }));
    });
    return child;
  };
  await assert.rejects(
    () => readVpnCredentials({ platform: "darwin", env: {}, bin: missingBin, exec: failSpawn }),
    (err) => !err.message.includes(missingBin) && !err.message.includes("ENOENT")
  );
});

// ---------------------------------------------------------------------------
// P2R3-F3 (Medium): Ledger/snapshot malformed stdout & pending_path sanitization
// ---------------------------------------------------------------------------
test("P2R3-F3: ledger and snapshots sanitize malformed helper stdout and replace pending_path with pending_exists", async (t) => {
  const dir = makeTmpDir(t);
  const manifestPath = path.join(dir, "PRIVATE-HOME", "manifest.json");
  const pendingPath = manifestPath + ".pending";
  fs.mkdirSync(pendingPath, { recursive: true });
  const ledger = loadLedger(manifestPath);

  // /bin/echo exits 0 with script path prefix -> sanitized LEDGER_COMMIT_ERROR (never uncaught JSON.parse)
  assert.throws(
    () => saveLedger(ledger, {}, { pythonBin: "/bin/echo" }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.reason === "malformed_helper_output" &&
        err.details?.pending_exists === true &&
        !("pending_path" in (err.details || {})) &&
        !json.includes("commit-ledger.py") &&
        !json.includes(pendingPath) &&
        !json.includes("PRIVATE-HOME")
      );
    }
  );

  // commitCourseSnapshot with /bin/echo exits 0 with unexpected output -> SNAPSHOT_WRITE_ERROR
  await assert.rejects(
    () =>
      commitCourseSnapshot(
        path.join(dir, "PRIVATE-SNAP", "snap.json"),
        { version: 1, revision: 1, checked_at: "2026-01-01T00:00:00Z", items: {} },
        { pythonBin: "/bin/echo" }
      ),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "SNAPSHOT_WRITE_ERROR" &&
        err.details?.reason === "malformed_helper_output" &&
        !json.includes("commit-course-snapshot.py") &&
        !json.includes("PRIVATE-SNAP")
      );
    }
  );

  // fetchItems aborts after commit error with pending_exists: true (no pending_path leak)
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const cleanManifest = path.join(dir, "clean-manifest.json");
  const cleanPending = cleanManifest + ".pending";
  const courseMapPath = path.join(dir, "course-folders.json");
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({ base_dir: baseDir, courses: [{ folder: "C1", moodle_ids: ["501"] }] })
  );
  const item1 = buildResolvedItem({
    item_id: "md:501:111111111111",
    source: "moodle",
    course_code: "501",
    course_name: "Course 1",
    title: "Item 1",
    resolved_type: "single_file",
    artifacts: [{ name: "a.txt", url: "https://cms.cis.k.hosei.ac.jp/a.txt" }],
  });
  const item2 = buildResolvedItem({
    item_id: "md:501:222222222222",
    source: "moodle",
    course_code: "501",
    course_name: "Course 1",
    title: "Item 2",
    resolved_type: "single_file",
    artifacts: [{ name: "b.txt", url: "https://cms.cis.k.hosei.ac.jp/b.txt" }],
  });
  // First fetch succeeds so manifest exists with valid base_dir; then create a pending journal dir and force saveLedger error via /bin/echo
  await fetchItems({
    resolvedItems: [item1],
    manifestPath: cleanManifest,
    courseMapPath,
    destRoot: baseDir,
    downloader: async () => ({ buffer: Buffer.from("one"), contentType: "text/plain" }),
    vpnFallback: (fn) => fn(),
  });
  const res = await fetchItems({
    resolvedItems: [item2],
    manifestPath: cleanManifest,
    courseMapPath,
    destRoot: baseDir,
    pythonBin: "/bin/echo",
    downloader: async () => ({ buffer: Buffer.from("two"), contentType: "text/plain" }),
    vpnFallback: (fn) => fn(),
  }).catch((err) => ({ caught: err }));
  if (res.caught) {
    const json = JSON.stringify(res.caught.toJSON());
    assert.equal(res.caught.code, "LEDGER_COMMIT_ERROR");
    assert.equal("pending_path" in (res.caught.details || {}), false);
    assert.equal(json.includes(cleanPending), false);
  } else {
    const json = JSON.stringify(res);
    assert.equal(res.ok, false);
    assert.equal(json.includes("pending_path"), false);
    assert.equal(json.includes(cleanPending), false);
  }

  // MCP formatErrorPayload strips pending_path -> pending_exists
  const mcp = createMcpHandler({
    handlers: {
      fetchItems: async () => {
        throw new UniversityFetchError("LEDGER_READ_ERROR", "Pending journal error", {
          pending_path: "/PRIVATE-HOME/manifest.json.pending",
        });
      },
    },
  });
  const mcpResp = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "fetch_items", arguments: { resolved_items: [item1] } },
  });
  const parsedMcp = JSON.parse(mcpResp.result.content[0].text);
  assert.equal(mcpResp.result.isError, true);
  assert.equal(parsedMcp.error.pending_exists, true);
  assert.equal("pending_path" in parsedMcp.error, false);
  assert.equal(JSON.stringify(parsedMcp).includes("PRIVATE-HOME"), false);
});

// ---------------------------------------------------------------------------
// P2R3-F4 (Medium): Secret Service strict \n splitting & username-less metadata entries
// ---------------------------------------------------------------------------
test("P2R3-F4: Secret Service preserves CR in search metadata and treats username-less entries as invalid", () => {
  // 1. "attribute.username = a\nattribute.username = a\r\n" -> rejected as ambiguous/invalid (never collapsed to "a")
  const crDupSpawn = () => ({
    status: 0,
    stdout: "",
    stderr:
      "[/org/freedesktop/secrets/collection/login/1]\n" +
      "attribute.service = university-fetch:webclass\n" +
      "attribute.username = a\n" +
      "attribute.username = a\r\n",
  });
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: crDupSpawn }),
    { code: "CREDENTIAL_AMBIGUOUS" }
  );
  const crStatus = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: crDupSpawn }).webclass;
  assert.equal(crStatus.configured, false);
  assert.equal(crStatus.ambiguous, true);
  assert.throws(
    () => saveCredentials("webclass", "a", "pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: crDupSpawn }),
    { code: "CREDENTIAL_STORE_FAILED" }
  );

  // 1b. Single entry with trailing \r -> invalid metadata
  const singleCrSpawn = () => ({
    status: 0,
    stdout: "",
    stderr:
      "[/org/freedesktop/secrets/collection/login/1]\n" +
      "attribute.service = university-fetch:webclass\n" +
      "attribute.username = a\r\n",
  });
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: singleCrSpawn }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
  const singleCrStatus = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: singleCrSpawn }).webclass;
  assert.equal(singleCrStatus.configured, false);
  assert.equal(singleCrStatus.invalid, true);

  // 2. Entry with service/application metadata but NO username -> invalid, blocks store, and delete calls clear!
  const missingUserOps = [];
  const missingUserSpawn = (_bin, args) => {
    missingUserOps.push(args[0]);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr:
          "[/org/freedesktop/secrets/collection/login/9]\n" +
          "attribute.service = university-fetch:webclass\n" +
          "attribute.application = university-fetch\n",
      };
    }
    if (args[0] === "clear") {
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected op: ${args[0]}`);
  };

  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: missingUserSpawn }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
  assert.equal(
    getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: missingUserSpawn }).webclass.invalid,
    true
  );
  assert.throws(
    () => saveCredentials("webclass", "u1", "pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: missingUserSpawn }),
    { code: "CREDENTIAL_STORE_FAILED" }
  );
  assert.equal(missingUserOps.includes("store"), false);

  const cleared = deleteCredentials("webclass", {
    backend: "secret_service",
    env: {},
    runtimeConfig: {},
    spawn: missingUserSpawn,
  });
  assert.deepEqual(cleared, { source: "webclass", deleted: true, backend: "secret_service" });
  assert.equal(missingUserOps.includes("clear"), true);

  // 3. Two item blocks with only one username -> invalid
  const mismatchedBlocksSpawn = () => ({
    status: 0,
    stdout: "",
    stderr:
      "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" +
      "[/org/freedesktop/secrets/collection/login/2]\nattribute.service = university-fetch:webclass\n",
  });
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mismatchedBlocksSpawn }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
});

// ---------------------------------------------------------------------------
// P2R3-F5 (Medium): Explicitly null trustedCert fails closed
// ---------------------------------------------------------------------------
test("P2R3-F5: explicit null trustedCert fails closed with cert_pin_invalid", async (t) => {
  const dir = makeTmpDir(t);
  const pinPath = path.join(dir, "vpn-config.json");
  fs.writeFileSync(pinPath, JSON.stringify({ trustedCert: null }));

  await assert.rejects(
    () => resolveTrustedCert({ configPath: pinPath, fetchCert: async () => "a".repeat(64) }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "cert_pin_invalid"
  );

  // Omitted key is still treated as absent
  fs.writeFileSync(pinPath, JSON.stringify({}));
  const live = await resolveTrustedCert({ configPath: pinPath, fetchCert: async () => "a".repeat(64) });
  assert.equal(live, "a".repeat(64));
});

// ---------------------------------------------------------------------------
// P2R3-F6 (Medium): ZIP verification & extraction require completion markers and distinguish OSError
// ---------------------------------------------------------------------------
test("P2R3-F6: /bin/true does not pass ZIP verification or extraction; OSError maps to VERIFICATION_FAILED", (t) => {
  const dir = makeTmpDir(t);
  const { zipPath, buffer: validZip } = makeValidZipBuffer(dir);
  const corruptZip = Buffer.from(validZip);
  corruptZip[42] ^= 0xff;
  const trueStub = path.join(dir, "true");
  fs.writeFileSync(trueStub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  // verifyDownloadedBuffer with a no-op true stub on corrupt ZIP must fail with VERIFICATION_FAILED
  const trueCheck = verifyDownloadedBuffer(corruptZip, { filename: "bad.zip", pythonBin: trueStub });
  assert.equal(trueCheck.ok, false);
  assert.equal(trueCheck.code, "VERIFICATION_FAILED");

  // extractZipSafely with a no-op true stub must fail with unconfirmed_extract
  assert.throws(
    () => extractZipSafely(zipPath, path.join(dir, "out"), { pythonBin: trueStub }),
    (err) => err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "unconfirmed_extract"
  );

  // Fake python raising OSError during zipfile.ZipFile -> VERIFICATION_FAILED (NOT CORRUPT_ZIP)
  const osErrPy = path.join(dir, "oserr-py.sh");
  fs.writeFileSync(
    osErrPy,
    "#!/bin/sh\nprintf 'UF_ZIP_OSERROR: io_error' >&2\nexit 3\n",
    { mode: 0o755 }
  );
  const osErrCheck = inspectZipBuffer(validZip, { pythonBin: osErrPy });
  assert.equal(osErrCheck.valid, false);
  assert.equal(osErrCheck.infraError, true);
  assert.equal(osErrCheck.code, "VERIFICATION_FAILED");
});

// ---------------------------------------------------------------------------
// P2R3-F7 (Low): Whitespace-only store stderr blocks obsolete credential deletion
// ---------------------------------------------------------------------------
test("P2R3-F7: whitespace-only store stderr prevents deleting obsolete secret_service entry", () => {
  const ops = [];
  const wsStderrSpawn = (_bin, args) => {
    ops.push(args[0]);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n",
      };
    }
    if (args[0] === "store") {
      return { status: 0, stdout: "", stderr: " \n" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () => saveCredentials("webclass", "new_user", "new_pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: wsStderrSpawn }),
    { code: "CREDENTIAL_STORE_FAILED" }
  );
  assert.deepEqual(ops, ["search", "store"]);
});

// ---------------------------------------------------------------------------
// P2R3-F8 (Low): Trailing newlines are NOT stripped from OCI Vault or Secret Service passwords
// ---------------------------------------------------------------------------
test("P2R3-F8: trailing newlines in OCI Vault and Secret Service outputs are rejected", () => {
  assert.throws(
    () =>
      loadCredentialsFromOciVault("webclass", {
        env: {},
        runtimeConfig: {
          auth: {
            backend: "oci_vault",
            credentials: { webclass: { username: "u1", secret_ocid: "ocid1.test" } },
          },
        },
        exec: () => "example\n",
      }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );

  const trailingNewlineSpawn = (_bin, args) =>
    args[0] === "search"
      ? { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" }
      : { status: 0, stdout: "example\n", stderr: "" };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: trailingNewlineSpawn }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
});

// ---------------------------------------------------------------------------
// P2R3-F9 (Low): resolveWebClassItem passes effective config to formatSessionRequiredGuidance
// ---------------------------------------------------------------------------
test("P2R3-F9: resolveWebClassItem uses explicit config parameter on login landing page", async () => {
  const explicitConfig = { env: {}, runtimeConfig: { auth: { backend: "none" } } };
  const pageConfig = { env: {}, runtimeConfig: { auth: { backend: "secret_service" } } };
  const expected = formatSessionRequiredGuidance("webclass", explicitConfig);

  await assert.rejects(
    () =>
      resolveWebClassItem({
        item: {
          item_id: "wc:1:deadbeef1234",
          source: "webclass",
          course_code: "1",
          course_name: "Test",
          title: "Doc",
          type_label: "資料",
          url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
        },
        liveUrl: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
        config: explicitConfig,
        page: {
          config: pageConfig,
          navigateForResolve: async () => ({ status: () => 200 }),
          waitForTimeout: async () => {},
          frames: () => [{ url: () => "https://lms2025.hosei.ac.jp/webclass/login.php" }],
          evaluate: async () => ({
            url: "https://lms2025.hosei.ac.jp/webclass/login.php",
            isLogin: true,
            title: "Login",
            text: "",
            startButton: null,
          }),
        },
        pwPage: { mainFrame: () => ({}) },
        guard: { allowMaterialEntry: () => {} },
      }),
    (err) => err.code === "SESSION_REQUIRED" && err.message === expected
  );
});

// ---------------------------------------------------------------------------
// P2R3-F10 (Low): Custom VPN readCredentials returning null omits Keychain instructions
// ---------------------------------------------------------------------------
test("P2R3-F10: missing custom VPN credentials omit keychain_service and Keychain guidance", async () => {
  const fallback = createMoodleVpnFallback({
    platform: "linux",
    helperClient: makeFakeHelper({ supportsVault: false }),
    readCredentials: async () => null,
    probe: async () => false,
    wait: async () => {},
  });
  await assert.rejects(
    () => fallback.withMoodleFallback(async () => "ok"),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "credentials_missing" &&
      !("keychain_service" in err.details) &&
      !/Keychain/i.test(err.message)
  );
});

// ---------------------------------------------------------------------------
// P2R3-F11 (Low): OCI credential loading honors explicit pythonBin override
// ---------------------------------------------------------------------------
test("P2R3-F11: loadCredentials threads explicit pythonBin override into OCI Vault config", () => {
  const runtimeConfig = {
    auth: {
      backend: "oci_vault",
      credentials: {
        webclass: { username: "u1", secret_ocid: "ocid1.test" },
      },
    },
  };
  let seenBin = null;
  const creds = loadCredentials("webclass", {
    platform: "linux",
    env: {},
    runtimeConfig,
    pythonBin: "/override/python",
    exec: (bin) => {
      seenBin = bin;
      return "secret-value";
    },
  });
  assert.deepEqual(creds, { username: "u1", password: "secret-value" });
  assert.equal(seenBin, "/override/python");

  const resolved = resolveOciVaultSourceConfig("webclass", {
    env: {},
    runtimeConfig,
    pythonBin: "/override/python",
  });
  assert.equal(resolved.pythonBin, "/override/python");
});

// ---------------------------------------------------------------------------
// P2R3-F12 (Low): Invalid pythonBin leaves no .unpack-* staging directory behind
// ---------------------------------------------------------------------------
test("P2R3-F12: extractZipSafely validates pythonBin before creating .unpack-* staging directory", (t) => {
  const dir = makeTmpDir(t);
  const { zipPath } = makeValidZipBuffer(dir);
  const before = fs.readdirSync(dir);

  assert.throws(
    () => extractZipSafely(zipPath, path.join(dir, "out"), { pythonBin: "bad\0py" }),
    { code: "INVALID_ARGUMENT" }
  );

  const after = fs.readdirSync(dir);
  assert.deepEqual(after, before);
  assert.equal(after.some((name) => name.startsWith(".unpack-")), false);
});
