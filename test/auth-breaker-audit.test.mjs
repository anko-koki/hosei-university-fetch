// Feature-based test suite: phase2-round3.test.mjs + phase2-round4.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { deleteCredentials, formatSessionRequiredGuidance, getAuthStatus, loadCredentials, loadCredentialsFromOciVault, saveCredentials, assertNoUnsafePlaywrightDebug, loadCredentialsFromCommand } from "../src/core/keychain.mjs";
import { resolveOciVaultSourceConfig } from "../src/core/runtime-config.mjs";
import { createMoodleVpnFallback, readVpnCredentials, resolveTrustedCert } from "../src/core/vpn.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { commitCourseSnapshot } from "../src/core/course-snapshots.mjs";
import { inspectZipBuffer, verifyDownloadedBuffer, inspectPdfBuffer } from "../src/core/verify.mjs";
import { extractZipSafely, fetchItems } from "../src/layers/fetch.mjs";
import { resolveWebClassItem, resolveItems } from "../src/layers/resolve.mjs";
import { buildChromiumLaunchEnv, DedicatedBrowser, openManualLoginBrowser, ReadOnlyPage, spawnDedicatedChromium } from "../src/browser/context.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { buildResolvedItem, UniversityFetchError } from "../src/core/schema.mjs";
import { chromium } from "playwright";
import { assertPendingJournalBaseDirMatches } from "../src/core/config.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import { getDueItems } from "../src/layers/due.mjs";
import { getSyllabusInfo } from "../src/layers/syllabus.mjs";
import { getTimetable } from "../src/layers/timetable.mjs";
import { listHoppiiItems, getHoppiiItem } from "../src/layers/hoppii.mjs";
import { listCourses, listItems } from "../src/index.mjs";

/* === former phase2-round3.test.mjs === */
{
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
// P2R3-F3 (Medium): Ledger/snapshot Node failures & pending_path sanitization
// ---------------------------------------------------------------------------
test("P2R3-F3: ledger and snapshot failures stay sanitized, pythonBin is ignored, and pending_path becomes pending_exists", async (t) => {
  const dir = makeTmpDir(t);
  const manifestPath = path.join(dir, "PRIVATE-HOME", "manifest.json");
  const pendingPath = manifestPath + ".pending";
  fs.mkdirSync(pendingPath, { recursive: true });
  fs.writeFileSync(path.join(pendingPath, "transaction.json"), "{broken");
  const ledger = loadLedger(manifestPath);

  // A corrupt pending journal surfaces a sanitized LEDGER_COMMIT_ERROR with pending_exists (never pending_path).
  assert.throws(
    () => saveLedger(ledger, {}, { pythonBin: "/bin/echo" }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.stderr === "Invalid pending journal transaction" &&
        err.details?.pending_exists === true &&
        !("pending_path" in (err.details || {})) &&
        !json.includes("ledger-commit.mjs") &&
        !json.includes("scripts/") &&
        !json.includes(pendingPath) &&
        !json.includes("PRIVATE-HOME")
      );
    }
  );

  // pythonBin is ignored by the pure Node ledger commit.
  const echoManifest = path.join(dir, "echo-manifest.json");
  const echoLedger = loadLedger(echoManifest);
  recordFetchedItem(echoLedger, {
    item_id: "site:C1:echo1",
    source: "site",
    title: "Echo",
    artifacts: [],
  });
  assert.doesNotThrow(() => saveLedger(echoLedger, {}, { pythonBin: "/bin/echo" }));
  assert.equal(JSON.parse(fs.readFileSync(echoManifest, "utf8")).entries["site:C1:echo1"].item_id, "site:C1:echo1");

  // commitCourseSnapshot ignores pythonBin and succeeds normally.
  const snapshot = { version: 1, revision: 1, checked_at: "2026-01-01T00:00:00Z", items: {} };
  const echoSnapshotPath = path.join(dir, "echo-snap.json");
  assert.equal(await commitCourseSnapshot(echoSnapshotPath, snapshot, { pythonBin: "/bin/echo" }), true);
  assert.equal(JSON.parse(fs.readFileSync(echoSnapshotPath, "utf8")).revision, 1);

  // Snapshot errors are sanitized without leaking paths or helper script names.
  const corruptSnapshotPath = path.join(dir, "PRIVATE-SNAP", "snap.json");
  fs.mkdirSync(path.dirname(corruptSnapshotPath), { recursive: true });
  fs.writeFileSync(corruptSnapshotPath, "{broken");
  await assert.rejects(
    () => commitCourseSnapshot(corruptSnapshotPath, snapshot, { pythonBin: "/bin/echo" }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "SNAPSHOT_WRITE_ERROR" &&
        err.details?.reason === "corrupt_snapshot" &&
        !json.includes("course-snapshots.mjs") &&
        !json.includes("scripts/") &&
        !json.includes("PRIVATE-SNAP")
      );
    }
  );

  // fetchItems aborts after a real publish error with pending_exists: true (no pending_path leak)
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const cleanManifest = path.join(dir, "clean-manifest.json");
  const cleanPending = cleanManifest + ".pending";
  const courseMapPath = path.join(dir, "course-folders.json");
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      courses: [{ folder: "Course 1", keys: ["moodle:501"], names: ["Course 1"] }],
    })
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
  const firstFetch = await fetchItems({
    resolvedItems: [item1],
    manifestPath: cleanManifest,
    courseMapPath,
    destRoot: baseDir,
    downloader: async () => ({ buffer: Buffer.from("one"), contentType: "text/plain" }),
    vpnFallback: (fn) => fn(),
  });
  assert.equal(firstFetch.summary.success, 1, JSON.stringify(firstFetch));
  const courseDir = path.dirname(
    JSON.parse(fs.readFileSync(cleanManifest, "utf8")).entries[item1.item_id].artifacts[0].path
  );
  fs.chmodSync(courseDir, 0o555);
  let res;
  try {
    res = await fetchItems({
      resolvedItems: [item2],
      manifestPath: cleanManifest,
      courseMapPath,
      destRoot: baseDir,
      pythonBin: "/bin/echo",
      downloader: async () => ({ buffer: Buffer.from("two"), contentType: "text/plain" }),
      vpnFallback: (fn) => fn(),
    }).catch((err) => ({ caught: err }));
  } finally {
    fs.chmodSync(courseDir, 0o755);
  }
  if (res.caught) {
    const json = JSON.stringify(res.caught.toJSON());
    assert.equal(res.caught.code, "LEDGER_COMMIT_ERROR");
    assert.equal("pending_path" in (res.caught.details || {}), false);
    assert.equal(json.includes(cleanPending), false);
  } else {
    const json = JSON.stringify(res);
    const failedItem = res.results.find((result) => result.item_id === item2.item_id);
    assert.equal(failedItem.status, "failed");
    assert.equal(failedItem.reason, "LEDGER_COMMIT_ERROR");
    assert.equal(failedItem.pending_exists, true);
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
// P2R3-F6 (Medium): Pure Node ZIP verification & extraction ignore pythonBin and sanitize corruption
// ---------------------------------------------------------------------------
test("P2R3-F6: pure Node ZIP verification/extraction ignore pythonBin stubs and report CORRUPT_ZIP / ZIP_EXTRACT_ERROR", (t) => {
  const dir = makeTmpDir(t);
  const { zipPath, buffer: validZip } = makeValidZipBuffer(dir);
  const corruptZip = Buffer.from(validZip);
  corruptZip[42] ^= 0xff;
  const trueStub = path.join(dir, "true");
  fs.writeFileSync(trueStub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  // verifyDownloadedBuffer ignores the no-op pythonBin stub: corrupt ZIP -> CORRUPT_ZIP, valid ZIP -> ok.
  const corruptCheck = verifyDownloadedBuffer(corruptZip, { filename: "bad.zip", pythonBin: trueStub });
  assert.equal(corruptCheck.ok, false);
  assert.equal(corruptCheck.code, "CORRUPT_ZIP");
  const validCheck = verifyDownloadedBuffer(validZip, { filename: "ok.zip", pythonBin: trueStub });
  assert.equal(validCheck.ok, true);

  // extractZipSafely ignores the no-op pythonBin stub: valid ZIP extracts; corrupt ZIP fails with ZIP_EXTRACT_ERROR.
  const extractedDir = path.join(dir, "out");
  const extracted = extractZipSafely(zipPath, extractedDir, { pythonBin: trueStub });
  assert.equal(extracted.length, 1);
  assert.equal(fs.readFileSync(path.join(extractedDir, "hello.txt"), "utf8"), "hello world");
  const corruptZipPath = path.join(dir, "corrupt.zip");
  fs.writeFileSync(corruptZipPath, corruptZip);
  assert.throws(
    () => extractZipSafely(corruptZipPath, path.join(dir, "out-corrupt"), { pythonBin: trueStub }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "ZIP_EXTRACT_ERROR" &&
        !json.includes(trueStub) &&
        !json.includes(corruptZipPath)
      );
    }
  );

  // inspectZipBuffer ignores broken Python stubs: valid stays valid, corrupt returns CORRUPT_ZIP (never VERIFICATION_FAILED).
  const osErrPy = path.join(dir, "oserr-py.sh");
  fs.writeFileSync(
    osErrPy,
    "#!/bin/sh\nprintf 'UF_ZIP_OSERROR: io_error' >&2\nexit 3\n",
    { mode: 0o755 }
  );
  const osErrCheck = inspectZipBuffer(validZip, { pythonBin: osErrPy });
  assert.equal(osErrCheck.valid, true);
  assert.equal(osErrCheck.code, null);
  const corruptInspect = inspectZipBuffer(corruptZip, { pythonBin: osErrPy });
  assert.equal(corruptInspect.valid, false);
  assert.equal(corruptInspect.infraError, false);
  assert.equal(corruptInspect.code, "CORRUPT_ZIP");
  assert.doesNotMatch(corruptInspect.reason, /oserr-py|UF_ZIP_OSERROR|python/i);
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
// P2R3-F12 (Low): pythonBin validation happens before staging; nonexistent pythonBin is ignored by pure Node extraction
// ---------------------------------------------------------------------------
test("P2R3-F12: extractZipSafely rejects invalid pythonBin before staging and ignores nonexistent pythonBin for Node extraction", (t) => {
  const dir = makeTmpDir(t);
  const { zipPath } = makeValidZipBuffer(dir);
  const before = fs.readdirSync(dir);

  assert.throws(
    () => extractZipSafely(zipPath, path.join(dir, "out-invalid"), { pythonBin: "bad\0py", env: {} }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.equal(fs.existsSync(path.join(dir, "out-invalid")), false);
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith(".unpack-")), false);

  const outDir = path.join(dir, "out");
  const extracted = extractZipSafely(zipPath, outDir, { pythonBin: "/nonexistent/uf-python", env: {} });
  assert.equal(extracted.length, 1);
  assert.equal(fs.readFileSync(path.join(outDir, "hello.txt"), "utf8"), "hello world");

  const after = fs.readdirSync(dir);
  assert.equal(after.some((name) => name.startsWith(".unpack-")), false);
  assert.deepEqual(after.filter((name) => name !== "out"), before);
});
}

/* === former phase2-round4.test.mjs === */
{
function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p2r4-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o700 });
  return filePath;
}

// ---------------------------------------------------------------------------
// P2R4-F1 (Medium): Playwright debug guard & Chromium env allowlist
// ---------------------------------------------------------------------------
test("P2R4-F1: assertNoUnsafePlaywrightDebug rejects Playwright DEBUG patterns and buildChromiumLaunchEnv uses an allowlist", async (t) => {
  const dir = makeTmpDir(t);

  // Reject unsafe DEBUG patterns
  for (const val of [
    "pw:channel",
    "pw:*",
    "*",
    "foo,pw:api",
    "pw",
    "*,-pw:channel",
    "pw:*,-pw:api",
    "p*",
    "*channel",
    "PW:CHANNEL",
    "pw:custom",
    "foo,pw:bar*,-pw:bar",
  ]) {
    assert.throws(
      () => assertNoUnsafePlaywrightDebug({ DEBUG: val }),
      { code: "INSECURE_DEBUG_ENV" },
      `expected DEBUG=${val} to be rejected`
    );
  }

  // Allow safe DEBUG patterns (including negated pw:*)
  for (const val of [
    undefined,
    "",
    "   ",
    "app:info",
    "app:info,http:debug",
    "*,-pw:*",
    "*,-pw,-pw:*",
    "pw,-pw",
    "pw:channel,-pw:*",
    "p*,-pw:*",
  ]) {
    assert.doesNotThrow(
      () => assertNoUnsafePlaywrightDebug({ DEBUG: val }),
      `expected DEBUG=${String(val)} to be allowed`
    );
  }

  // Process env DEBUG=pw:channel is rejected even when caller env omits DEBUG
  const childCheck = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { assertNoUnsafePlaywrightDebug } from ${JSON.stringify(new URL("../src/core/keychain.mjs", import.meta.url).href)};
       try { assertNoUnsafePlaywrightDebug({}); console.log("UNEXPECTED_OK"); }
       catch (err) { console.log(JSON.stringify({ code: err?.code })); }`,
    ],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir, DEBUG: "pw:channel" },
    }
  );
  assert.equal(childCheck.status, 0, childCheck.stderr);
  assert.equal(JSON.parse(childCheck.stdout.trim()).code, "INSECURE_DEBUG_ENV");

  // Guard blocks DedicatedBrowser.launch (pipe & cdp), openManualLoginBrowser, and submitLoginForm
  await assert.rejects(
    () => DedicatedBrowser.launch({ profileDir: path.join(dir, "p1"), transport: "pipe", env: { DEBUG: "pw:channel" }, runtimeConfig: {} }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  await assert.rejects(
    () => DedicatedBrowser.launch({ profileDir: path.join(dir, "p2"), transport: "cdp", env: { DEBUG: "pw:*" }, runtimeConfig: {} }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  await assert.rejects(
    () => openManualLoginBrowser({ source: "webclass", profileDir: path.join(dir, "p3"), env: { DEBUG: "pw:api" }, runtimeConfig: {} }),
    { code: "INSECURE_DEBUG_ENV" }
  );

  let fillCalled = false;
  const fakePage = {
    url: () => "https://idp.hosei.ac.jp/openam/XUI/",
    locator: () => ({ first: () => ({ evaluate: async () => "https://idp.hosei.ac.jp/openam/XUI/" }) }),
    fill: async () => { fillCalled = true; },
  };
  const roPage = new ReadOnlyPage(fakePage, { allowLoginPost() {} });
  Object.defineProperty(roPage, "config", { value: { env: { DEBUG: "pw:channel" } } });
  await assert.rejects(
    () => roPage.submitLoginForm({
      userSelector: "#idToken1",
      passSelector: "#idToken2",
      submitSelector: "#loginButton_0",
      username: "u1",
      password: "SUPER_SECRET_PASSWORD_R4",
    }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  assert.equal(fillCalled, false);

  // buildChromiumLaunchEnv uses an allowlist and drops unrelated secrets
  const filtered = buildChromiumLaunchEnv({
    PATH: "/usr/bin:/bin",
    HOME: "/home/demo",
    DISPLAY: ":0",
    WAYLAND_DISPLAY: "wayland-0",
    XDG_RUNTIME_DIR: "/run/user/1000",
    LANG: "ja_JP.UTF-8",
    HTTP_PROXY: "http://proxy.local:8080",
    PLAYWRIGHT_BROWSERS_PATH: "/opt/pw",
    OP_SERVICE_ACCOUNT_TOKEN: "ops_SECRET_MARKER",
    OCI_VAULT_ID: "ocid1.vault.SECRET_MARKER",
    AWS_SECRET_ACCESS_KEY: "aws_SECRET_MARKER",
    UNIVERSITY_FETCH_AUTH_COMMAND: '["/secret/auth"]',
    UNIVERSITY_FETCH_SSO_SECRET_OCID: "ocid1.secret.MARKER",
    DEBUG: "pw:channel",
    NODE_DEBUG: "child_process",
    CUSTOM_APP_SECRET: "should-not-pass",
  });
  assert.equal(filtered.PATH, "/usr/bin:/bin");
  assert.equal(filtered.HOME, "/home/demo");
  assert.equal(filtered.DISPLAY, ":0");
  assert.equal(filtered.WAYLAND_DISPLAY, "wayland-0");
  assert.equal(filtered.XDG_RUNTIME_DIR, "/run/user/1000");
  assert.equal(filtered.LANG, "ja_JP.UTF-8");
  assert.equal(filtered.HTTP_PROXY, "http://proxy.local:8080");
  assert.equal(filtered.PLAYWRIGHT_BROWSERS_PATH, "/opt/pw");
  for (const key of [
    "OP_SERVICE_ACCOUNT_TOKEN",
    "OCI_VAULT_ID",
    "AWS_SECRET_ACCESS_KEY",
    "UNIVERSITY_FETCH_AUTH_COMMAND",
    "UNIVERSITY_FETCH_SSO_SECRET_OCID",
    "DEBUG",
    "NODE_DEBUG",
    "CUSTOM_APP_SECRET",
  ]) {
    assert.equal(key in filtered, false, `expected ${key} to be stripped`);
  }
});

// ---------------------------------------------------------------------------
// P2R4-F2 (Medium): PDF verification enforces child_process debug guard & filters env
// ---------------------------------------------------------------------------
test("P2R4-F2: inspectPdfBuffer blocks NODE_DEBUG=child_process before mkdtemp and filters qpdf env", (t) => {
  const dir = makeTmpDir(t);
  const pdfBuf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n");
  const debugEnv = { NODE_DEBUG: "child_process", UNIVERSITY_FETCH_AUTH_COMMAND: "PRIVATE_PDF_MARKER_R4" };

  const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("uf-pdf-"));
  assert.throws(() => inspectPdfBuffer(pdfBuf, { env: debugEnv }), { code: "INSECURE_DEBUG_ENV" });
  assert.throws(
    () => verifyDownloadedBuffer(pdfBuf, { filename: "lecture.pdf", env: debugEnv }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  const tmpAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("uf-pdf-"));
  assert.deepEqual(tmpAfter, tmpBefore);

  // Fake qpdf verifies secrets are not leaked into qpdf's env
  const binDir = path.join(dir, "bin");
  const envOut = path.join(dir, "qpdf-env.json");
  fs.mkdirSync(binDir);
  makeExecutable(
    path.join(binDir, "qpdf"),
    `#!${process.execPath}\n` +
      `const fs = require("node:fs");\n` +
      `fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify(process.env));\n` +
      `console.log("page 1: 3 0 R");\n`
  );
  const res = inspectPdfBuffer(pdfBuf, {
    env: {
      PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
      HOME: dir,
      UNIVERSITY_FETCH_AUTH_COMMAND: "SHOULD_NOT_LEAK",
      OP_SERVICE_ACCOUNT_TOKEN: "SHOULD_NOT_LEAK",
    },
  });
  assert.deepEqual(res, { valid: true, reason: null, pages: 1 });
  const seenEnv = JSON.parse(fs.readFileSync(envOut, "utf8"));
  assert.equal("UNIVERSITY_FETCH_AUTH_COMMAND" in seenEnv, false);
  assert.equal("OP_SERVICE_ACCOUNT_TOKEN" in seenEnv, false);
});

// ---------------------------------------------------------------------------
// P2R4-F3 (Medium): Pending-journal preflight errors omit local paths & raw excerpts
// ---------------------------------------------------------------------------
test("P2R4-F3: assertPendingJournalBaseDirMatches sanitizes paths and raw errors through MCP", async (t) => {
  const dir = makeTmpDir(t);
  const secretRoot = path.join(dir, "PRIVATE-R4");
  const otherRoot = path.join(dir, "OTHER-R4");
  fs.mkdirSync(secretRoot, { recursive: true });
  fs.mkdirSync(otherRoot, { recursive: true });
  const manifestPath = path.join(secretRoot, "manifest.json");
  const pendingPath = manifestPath + ".pending";
  fs.mkdirSync(pendingPath, { recursive: true });

  const assertSanitized = (fn, expectedCode, expectedReason) => {
    assert.throws(fn, (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === expectedCode &&
        err.details?.reason === expectedReason &&
        err.details?.pending_exists === true &&
        !("pending_path" in (err.details || {})) &&
        !("manifest_path" in (err.details || {})) &&
        !("resolved_base_dir" in (err.details || {})) &&
        !("pending_root" in (err.details || {})) &&
        !("recorded_path" in (err.details || {})) &&
        !json.includes("PRIVATE-R4") &&
        !json.includes("OTHER-R4") &&
        !json.includes("manifest.json") &&
        !json.includes("ENOENT") &&
        !json.includes("Unexpected token")
      );
    });
  };

  // 1. missing transaction.json
  assertSanitized(
    () => assertPendingJournalBaseDirMatches(manifestPath, secretRoot),
    "LEDGER_READ_ERROR",
    "missing_transaction"
  );

  // 2. malformed JSON
  fs.writeFileSync(path.join(pendingPath, "transaction.json"), "{ not-json");
  assertSanitized(
    () => assertPendingJournalBaseDirMatches(manifestPath, secretRoot),
    "LEDGER_READ_ERROR",
    "invalid_transaction"
  );

  // 3. unreadable transaction.json (directory instead of file -> EISDIR)
  fs.unlinkSync(path.join(pendingPath, "transaction.json"));
  fs.mkdirSync(path.join(pendingPath, "transaction.json"));
  assertSanitized(
    () => assertPendingJournalBaseDirMatches(manifestPath, secretRoot),
    "LEDGER_READ_ERROR",
    "unreadable_transaction"
  );
  fs.rmdirSync(path.join(pendingPath, "transaction.json"));

  // 4. base_dir mismatch
  fs.writeFileSync(
    path.join(pendingPath, "transaction.json"),
    JSON.stringify({
      root: otherRoot,
      updated_at: new Date().toISOString(),
      files: [{ src: "0", dest: path.join(otherRoot, "Course", "file.pdf"), sha256: "a".repeat(64) }],
      entries: {},
    })
  );
  assertSanitized(
    () => assertPendingJournalBaseDirMatches(manifestPath, secretRoot),
    "BASE_DIR_MISMATCH",
    "base_dir_mismatch"
  );

  // 5. MCP fetch_items surfaces sanitized payload with no local paths
  const mcp = createMcpHandler({
    handlers: {
      fetchItems: async () => {
        assertPendingJournalBaseDirMatches(manifestPath, secretRoot);
      },
    },
  });
  const resp = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "fetch_items",
      arguments: {
        resolved_items: [{ item_id: "md:501:111111111111" }],
      },
    },
  });
  assert.equal(resp.result.isError, true);
  const text = resp.result.content[0].text;
  const parsed = JSON.parse(text);
  assert.equal(parsed.error.code, "BASE_DIR_MISMATCH");
  assert.equal(parsed.error.reason, "base_dir_mismatch");
  assert.equal(parsed.error.pending_exists, true);
  assert.equal(text.includes("PRIVATE-R4"), false);
  assert.equal(text.includes("OTHER-R4"), false);
  assert.equal(text.includes("manifest.json"), false);
});

// ---------------------------------------------------------------------------
// P2R4-F4 (Medium): saveLedger preserves caller state on commit failure and applies committed clones only on success
// ---------------------------------------------------------------------------
test("P2R4-F4: saveLedger preserves ledger state on commit failures and commits cloned entries only on success", (t) => {
  const dir = makeTmpDir(t);
  const itemId = "md:501:111111111111";
  const stagedPath = path.join(dir, "staged.txt");
  fs.writeFileSync(stagedPath, "payload");
  const originalArtifactPath = "/tmp/original-a.pdf";
  const makeLedger = (manifestPath) => {
    const ledger = loadLedger(manifestPath);
    recordFetchedItem(ledger, {
      item_id: itemId,
      source: "moodle",
      course_code: "501",
      course_name: "Course",
      title: "Doc",
      resolved_type: "single_file",
      artifacts: [{ name: "a.pdf", path: originalArtifactPath, sha256: "a".repeat(64), size: 10, mime: "application/pdf" }],
    });
    return ledger;
  };
  const assertPendingStatePreserved = (ledger) => {
    const pendingEntry = ledger.pending.get(itemId);
    const previousEntry = ledger.previous.get(itemId);
    assert.equal(ledger.exists, false, "failed commit must not set ledger.exists=true");
    assert.equal(ledger.pending.size, 1, "failed commit must not clear ledger.pending");
    assert.equal(ledger.previous.size, 1, "failed commit must not clear ledger.previous");
    assert.equal(ledger.pending.has(itemId), true);
    assert.equal(ledger.previous.has(itemId), true);
    assert.equal(previousEntry, null);
    assert.equal(pendingEntry, ledger.entries[itemId]);
    assert.equal(pendingEntry.artifacts[0].name, "a.pdf");
    assert.equal(pendingEntry.artifacts[0].path, originalArtifactPath);
  };

  // 1. Missing base_dir fails before staging.
  const missingBase = path.join(dir, "missing-base");
  const missingManifest = path.join(dir, "missing-base.manifest.json");
  const missingLedger = makeLedger(missingManifest);
  assert.throws(
    () =>
      saveLedger(missingLedger, {
        root: missingBase,
        dest: path.join(missingBase, "Course"),
        inputs: { [itemId]: [stagedPath] },
      }),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      err.details?.stderr === "Destination base_dir does not exist" &&
      err.details?.pending_exists === false
  );
  assertPendingStatePreserved(missingLedger);
  assert.equal(fs.existsSync(missingBase), false);

  // 2. Read-only base fails during publish after prepare would have renamed artifact paths.
  const readOnlyBase = path.join(dir, "readonly-base");
  fs.mkdirSync(readOnlyBase);
  fs.chmodSync(readOnlyBase, 0o555);
  t.after(() => {
    try {
      fs.chmodSync(readOnlyBase, 0o755);
    } catch {
      // Ignore cleanup failure.
    }
  });
  const readOnlyManifest = path.join(dir, "readonly.manifest.json");
  const readOnlyLedger = makeLedger(readOnlyManifest);
  try {
    assert.throws(
      () =>
        saveLedger(readOnlyLedger, {
          root: readOnlyBase,
          dest: path.join(readOnlyBase, "Course"),
          inputs: { [itemId]: [stagedPath] },
        }),
      (err) =>
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.stderr === "Permission denied" &&
        err.details?.pending_exists === true
    );
  } finally {
    fs.chmodSync(readOnlyBase, 0o755);
  }
  assertPendingStatePreserved(readOnlyLedger);
  assert.equal(readOnlyLedger.entries[itemId].artifacts[0].path, originalArtifactPath);

  // 3. LEDGER_CONFLICT leaves previous/pending/entries untouched.
  const conflictManifest = path.join(dir, "conflict.manifest.json");
  const priorEntry = { item_id: itemId, title: "prior", artifacts: [] };
  fs.writeFileSync(conflictManifest, JSON.stringify({ version: 1, entries: { [itemId]: priorEntry } }));
  const conflictLedger = makeLedger(conflictManifest);
  const conflictExistsBefore = conflictLedger.exists;
  const conflictPendingEntry = conflictLedger.entries[itemId];
  const conflictPreviousEntry = conflictLedger.previous.get(itemId);
  fs.writeFileSync(
    conflictManifest,
    JSON.stringify({ version: 1, entries: { [itemId]: { ...priorEntry, title: "external" } } })
  );
  assert.throws(() => saveLedger(conflictLedger, {}), { code: "LEDGER_CONFLICT" });
  assert.equal(conflictLedger.exists, conflictExistsBefore);
  assert.equal(conflictLedger.pending.size, 1);
  assert.equal(conflictLedger.previous.size, 1);
  assert.equal(conflictLedger.pending.get(itemId), conflictPendingEntry);
  assert.equal(conflictLedger.entries[itemId], conflictPendingEntry);
  assert.equal(conflictLedger.previous.get(itemId), conflictPreviousEntry);
  assert.equal(conflictPendingEntry.artifacts[0].path, originalArtifactPath);
  assert.equal(JSON.parse(fs.readFileSync(conflictManifest, "utf8")).entries[itemId].title, "external");

  // 4. Successful commit reflects a deep clone and clears pending/previous.
  const writeBase = path.join(dir, "write-base");
  fs.mkdirSync(writeBase);
  const successManifest = path.join(dir, "success.manifest.json");
  const successLedger = makeLedger(successManifest);
  const oldPendingEntry = successLedger.entries[itemId];
  const oldPendingArtifact = oldPendingEntry.artifacts[0];
  saveLedger(successLedger, {
    root: writeBase,
    dest: path.join(writeBase, "Course"),
    inputs: { [itemId]: [stagedPath] },
  });
  assert.equal(successLedger.exists, true);
  assert.equal(successLedger.pending.size, 0);
  assert.equal(successLedger.previous.size, 0);
  const committedEntry = successLedger.entries[itemId];
  assert.notEqual(committedEntry, oldPendingEntry);
  assert.equal(oldPendingArtifact.path, originalArtifactPath);
  assert.equal(committedEntry.artifacts[0].path, path.join(writeBase, "Course", "a.pdf"));
  assert.equal(fs.readFileSync(committedEntry.artifacts[0].path, "utf8"), "payload");

  // Empty pending delta still succeeds (replay no-op).
  const emptyManifest = path.join(dir, "empty-delta.manifest.json");
  const emptyLedger = loadLedger(emptyManifest);
  assert.doesNotThrow(() => saveLedger(emptyLedger, {}));
  assert.equal(emptyLedger.exists, true);
});

// ---------------------------------------------------------------------------
// P2R4-F5 (Medium): Secret Service mixed username-less & duplicate entries
// ---------------------------------------------------------------------------
test("P2R4-F5: Secret Service detects mixed username-less and duplicate identical entries without item headers", () => {
  // 1. Mixed: 1 with username + 1 with only service/application (no [/org/...] headers on stderr)
  const mixedOps = [];
  const mixedSpawn = (_bin, args) => {
    mixedOps.push(args[0]);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "SECRET_MUST_BE_DISCARDED\n",
        stderr:
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n" +
          "attribute.username = alice\n" +
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n",
      };
    }
    if (args[0] === "clear") return { status: 0, stdout: "", stderr: "" };
    throw new Error(`unexpected op: ${args[0]}`);
  };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
  const mixedStatus = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }).webclass;
  assert.equal(mixedStatus.configured, false);
  assert.equal(mixedStatus.invalid, true);
  assert.equal(mixedStatus.ambiguous, true);
  assert.throws(
    () => saveCredentials("webclass", "alice", "pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }),
    { code: "CREDENTIAL_STORE_FAILED" }
  );
  assert.equal(mixedOps.includes("store"), false);
  assert.deepEqual(
    deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }),
    { source: "webclass", deleted: true, backend: "secret_service" }
  );
  assert.equal(mixedOps.includes("clear"), true);

  // 2. Duplicate identical username ("alice" twice, no [/org/...] headers on stderr)
  const dupOps = [];
  const dupSpawn = (_bin, args) => {
    dupOps.push(args[0]);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "SECRET_MUST_BE_DISCARDED\n",
        stderr:
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n" +
          "attribute.username = alice\n" +
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n" +
          "attribute.username = alice\n",
      };
    }
    if (args[0] === "clear") return { status: 0, stdout: "", stderr: "" };
    throw new Error(`unexpected op: ${args[0]}`);
  };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dupSpawn }),
    { code: "CREDENTIAL_AMBIGUOUS" }
  );
  const dupStatus = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dupSpawn }).webclass;
  assert.equal(dupStatus.configured, false);
  assert.equal(dupStatus.ambiguous, true);
  assert.throws(
    () => saveCredentials("webclass", "alice", "pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dupSpawn }),
    { code: "CREDENTIAL_AMBIGUOUS" }
  );
  assert.equal(dupOps.includes("store"), false);
  assert.deepEqual(
    deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dupSpawn }),
    { source: "webclass", deleted: true, backend: "secret_service" }
  );
  assert.equal(dupOps.includes("clear"), true);

  // 3. Single valid entry succeeds normally and discards stdout
  const validSpawn = (_bin, args) => {
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "SECRET_SEARCH_STDOUT\n",
        stderr:
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n" +
          "attribute.username = alice\n",
      };
    }
    if (args[0] === "lookup") {
      return { status: 0, stdout: "real-password", stderr: "" };
    }
    throw new Error(`unexpected op: ${args[0]}`);
  };
  assert.deepEqual(
    loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: validSpawn }),
    { username: "alice", password: "real-password" }
  );
});

// ---------------------------------------------------------------------------
// P2R4-F6 (Medium): Chromium launch failures sanitize paths and avoid uncaught errors
// ---------------------------------------------------------------------------
test("P2R4-F6: Chromium launch failures are caught, sanitized, and omit executable and profile paths", async (t) => {
  const dir = makeTmpDir(t);
  const privateProfile = path.join(dir, "PRIVATE-PROFILE-R4");
  const missingExe = path.join(dir, "PRIVATE-CHROME-MISSING");
  fs.mkdirSync(privateProfile, { recursive: true });

  t.mock.method(chromium, "executablePath", () => missingExe);

  await assert.rejects(
    () => spawnDedicatedChromium({ profileDir: privateProfile, port: 19999, env: {} }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "BROWSER_LAUNCH_ERROR" &&
        err.details?.reason === "binary_not_found" &&
        !("profile_dir" in (err.details || {})) &&
        !json.includes("PRIVATE-CHROME-MISSING") &&
        !json.includes("PRIVATE-PROFILE-R4")
      );
    }
  );

  // Pipe transport failure is sanitized and omits profile_dir and raw message
  t.mock.method(chromium, "launchPersistentContext", async () => {
    const e = new Error(`launch failed for ${privateProfile} with ${missingExe}`);
    e.code = "ENOENT";
    throw e;
  });
  await assert.rejects(
    () =>
      DedicatedBrowser.launch({
        profileDir: privateProfile,
        transport: "pipe",
        env: {},
        runtimeConfig: {},
      }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "BROWSER_CONNECTION_ERROR" &&
        err.details?.reason === "binary_not_found" &&
        !("profile_dir" in (err.details || {})) &&
        !json.includes("PRIVATE-PROFILE-R4") &&
        !json.includes("PRIVATE-CHROME-MISSING")
      );
    }
  );
});

// ---------------------------------------------------------------------------
// P2R4-F7 (Medium): Credential subprocess timeouts send SIGKILL and bound runtime
// ---------------------------------------------------------------------------
test("P2R4-F7: credential subprocess timeout uses SIGKILL and bounds children ignoring SIGTERM", (t) => {
  const dir = makeTmpDir(t);
  const sleeper = makeExecutable(
    path.join(dir, "ignore-sigterm.js"),
    `#!${process.execPath}\n` +
      `process.on("SIGTERM", () => {});\n` +
      `setTimeout(() => console.log("late-secret"), 800);\n`
  );

  // Real Node child ignoring SIGTERM finishes well before 800ms sleep
  const start = Date.now();
  assert.throws(
    () =>
      loadCredentialsFromCommand("webclass", {
        env: {},
        runtimeConfig: {
          auth: {
            backend: "command",
            credentials: { webclass: { username: "u1", command: [sleeper] } },
          },
        },
        timeoutMs: 150,
      }),
    (err) => err.code === "CREDENTIAL_FETCH_FAILED" && err.details?.reason === "timeout"
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 550, `expected timeout < 550ms, got ${elapsed}ms`);

  // Verify runSecretTool and loadCredentialsFromOciVault pass killSignal: SIGKILL (non-Windows)
  const expectedSignal = process.platform === "win32" ? "SIGTERM" : "SIGKILL";
  let secretToolSignal = null;
  getAuthStatus({
    backend: "secret_service",
    env: {},
    runtimeConfig: {},
    spawn: (_bin, _args, opts) => {
      secretToolSignal = opts.killSignal;
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(secretToolSignal, expectedSignal);

  let ociSignal = null;
  loadCredentialsFromOciVault("webclass", {
    env: {},
    runtimeConfig: {
      auth: {
        backend: "oci_vault",
        credentials: { webclass: { username: "u1", secret_ocid: "ocid1.test" } },
      },
    },
    exec: (_bin, _args, opts) => {
      ociSignal = opts.killSignal;
      return "ok-pw";
    },
  });
  assert.equal(ociSignal, expectedSignal);
});

// ---------------------------------------------------------------------------
// P2R4-F8 (Low): Synchronous VPN Keychain spawn failures & control-char account validation
// ---------------------------------------------------------------------------
test("P2R4-F8: readVpnCredentials sanitizes synchronous spawn errors and rejects control-char accounts", async () => {
  const secretArg = "PRIVATE_ACCOUNT_ARG_R4";
  await assert.rejects(
    () =>
      readVpnCredentials({
        platform: "darwin",
        env: {},
        service: secretArg,
        exec: () => {
          throw new TypeError(`The argument '${secretArg}' must be a string without null bytes`);
        },
      }),
    (err) => !err.message.includes(secretArg) && !err.message.includes("null bytes")
  );

  // Hex-encoded account containing NUL byte is rejected before second security invocation
  let calls = 0;
  const nulHexSpawn = () => {
    calls++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      const hex = Buffer.from("alice\x00evil", "utf8").toString("hex");
      child.stdout.emit("data", Buffer.from(`    "acct"<blob>=0x${hex}\n`));
      child.emit("close", 0);
    });
    return child;
  };
  await assert.rejects(
    () => readVpnCredentials({ platform: "darwin", env: {}, exec: nulHexSpawn }),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details?.reason === "keychain_invalid_account" &&
      !JSON.stringify(err.toJSON()).includes("alice")
  );
  assert.equal(calls, 1);
});

// ---------------------------------------------------------------------------
// P2R4-F9 (Low): High-level operations thread pythonBin into DedicatedBrowser.launch
// ---------------------------------------------------------------------------
test("P2R4-F9: high-level operations thread pythonBin into DedicatedBrowser.launch and page.config", async (t) => {
  const dir = makeTmpDir(t);
  const overridePy = "/override/python-r4";
  const seen = [];
  const fakeBrowser = {
    guard: { audit: { total_requests: 0, blocked_requests: [] } },
    config: { env: {}, runtimeConfig: {}, pythonBin: overridePy },
    request: {},
    withPage: async () => {
      throw new Error("STOP_AFTER_LAUNCH");
    },
    hoppiiSessionId: async () => null,
    close: async () => {},
  };

  t.mock.method(DedicatedBrowser, "launch", async (opts) => {
    seen.push(opts?.pythonBin);
    return fakeBrowser;
  });

  const noopVpn = async (fn) => fn();
  noopVpn.preflight = async () => {};
  const common = {
    profileDir: path.join(dir, "profile"),
    manifestPath: path.join(dir, "manifest.json"),
    courseMapPath: path.join(dir, "map.json"),
    env: { UNIVERSITY_FETCH_CONFIG_DIR: dir },
    runtimeConfig: {},
    vpnFallback: noopVpn,
    pythonBin: overridePy,
  };
  fs.writeFileSync(common.courseMapPath, JSON.stringify({ version: 1, base_dir: dir, courses: [] }));

  await getCourseUpdates({ ...common, source: "webclass" }).catch(() => {});
  await resolveItems({ ...common, source: "webclass", course: "C100", all: true }).catch(() => {});
  await fetchItems({
    ...common,
    resolvedItems: [
      buildResolvedItem({
        item_id: "wc:C100:111111111111",
        source: "webclass",
        course_code: "C100",
        course_name: "Course",
        title: "Doc",
        resolved_type: "single_file",
        artifacts: [{ name: "a.pdf", url: "https://lms2025.hosei.ac.jp/a.pdf" }],
      }),
    ],
    destRoot: dir,
  }).catch(() => {});
  await getDueItems({ ...common, source: "webclass" }).catch(() => {});
  await listCourses({ ...common, source: "webclass" }).catch(() => {});
  await listItems({ ...common, source: "webclass", course: "C100" }).catch(() => {});
  await listHoppiiItems({ ...common, source: "messages", cacheDir: path.join(dir, "hc1") }).catch(() => {});
  await getHoppiiItem({ ...common, item_id: "hoppii:msg:1", cacheDir: path.join(dir, "hc2") }).catch(() => {});

  // Wait: fetchItems won't call launch for unmapped course, so test mapped course for fetchItems
  fs.writeFileSync(
    common.courseMapPath,
    JSON.stringify({ version: 1, base_dir: dir, courses: [{ folder: "C100", keys: ["webclass:C100"] }] })
  );
  await fetchItems({
    ...common,
    resolvedItems: [
      buildResolvedItem({
        item_id: "wc:C100:111111111111",
        source: "webclass",
        course_code: "C100",
        course_name: "Course",
        title: "Doc",
        resolved_type: "single_file",
        artifacts: [{ name: "a.pdf", url: "https://lms2025.hosei.ac.jp/a.pdf" }],
      }),
    ],
    destRoot: dir,
  }).catch(() => {});

  // Verify syllabus & timetable forward pythonBin to listCourses
  const timetablePath = path.join(dir, "timetable.json");
  fs.writeFileSync(timetablePath, JSON.stringify({ year: 2026, term: "fall", classes: [] }));
  const rosterCalls = [];
  const fakeListCourses = async (opts) => {
    rosterCalls.push(opts?.pythonBin);
    return { courses: [], warnings: [] };
  };
  await getSyllabusInfo({
    course: "all",
    year: 2026,
    term: "fall",
    cacheDir: path.join(dir, "sc1"),
    timetablePath,
    env: common.env,
    runtimeConfig: {},
    listCourses: fakeListCourses,
    pythonBin: overridePy,
  }).catch(() => {});
  await getTimetable({
    date: "2026-10-15",
    cacheDir: path.join(dir, "sc2"),
    timetablePath,
    env: common.env,
    runtimeConfig: {},
    listCourses: fakeListCourses,
    pythonBin: overridePy,
  }).catch(() => {});

  assert.ok(seen.length >= 6, `expected >= 6 browser launch calls, got ${seen.length}`);
  assert.ok(seen.every((val) => val === overridePy), `expected every launch call to receive pythonBin=${overridePy}, got ${JSON.stringify(seen)}`);
  assert.deepEqual(rosterCalls, [overridePy, overridePy]);

  // Verify OCI Vault config reads threaded pythonBin from opConfig
  const ociCfg = resolveOciVaultSourceConfig("webclass", {
    env: {},
    runtimeConfig: {
      auth: { backend: "oci_vault", credentials: { webclass: { username: "u1", secret_ocid: "ocid1.test" } } },
    },
    pythonBin: overridePy,
  });
  assert.equal(ociCfg.pythonBin, overridePy);

  // MCP still rejects pythonBin
  const mcp = createMcpHandler();
  const mcpRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "resolve_items", arguments: { source: "webclass", course: "C100", all: true, pythonBin: overridePy } },
  });
  assert.equal(mcpRes.result.isError, true);
});

// ---------------------------------------------------------------------------
// P2R4-F10 (Low): Unexpected Secret Service execution failures report available: false
// ---------------------------------------------------------------------------
test("P2R4-F10: unexpected secret-tool spawn error reports available: false with reason execution_failed", () => {
  const emfileSpawn = () => ({
    status: null,
    stdout: "",
    stderr: "",
    error: Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" }),
  });

  const status = getAuthStatus({
    backend: "secret_service",
    env: {},
    runtimeConfig: {},
    spawn: emfileSpawn,
  }).webclass;
  assert.equal(status.available, false);
  assert.equal(status.configured, false);
  assert.equal(status.reason, "execution_failed");

  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: emfileSpawn }),
    (err) => err.code === "CREDENTIAL_BACKEND_UNAVAILABLE" && err.details?.reason === "execution_failed"
  );
});
}
