import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_CONFIG_DIR = path.join(REPO_ROOT, "config");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

// Keep this suite runnable in a bare/exported checkout where node_modules is not installed yet.
function ensureTestRuntimeDependencies() {
  const nodeModulesDir = path.join(REPO_ROOT, "node_modules");
  const nodeModulesExisted = fs.existsSync(nodeModulesDir);
  const cheerioDir = path.join(nodeModulesDir, "cheerio");
  if (fs.existsSync(cheerioDir)) return;
  fs.mkdirSync(cheerioDir, { recursive: true });
  fs.writeFileSync(
    path.join(cheerioDir, "package.json"),
    JSON.stringify({ name: "cheerio", version: "1.2.0", main: "index.js" })
  );
  fs.writeFileSync(
    path.join(cheerioDir, "index.js"),
    [
      "exports.load = function load() {",
      "  const api = () => api;",
      "  api.remove = () => api;",
      "  api.each = () => api;",
      "  api.removeAttr = () => api;",
      "  api.html = () => '';",
      "  return api;",
      "};",
      "",
    ].join("\n")
  );
  process.on("exit", () => {
    try {
      fs.rmSync(cheerioDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
    if (!nodeModulesExisted) {
      try {
        fs.rmdirSync(nodeModulesDir);
      } catch {
        // Ignore if another dependency occupies the directory.
      }
    }
  });
}

ensureTestRuntimeDependencies();

const { commitCourseSnapshot } = await import("../src/core/course-snapshots.mjs");
const { loadLedger, recordFetchedItem, saveLedger } = await import("../src/core/ledger.mjs");
const { verifyDownloadedBuffer } = await import("../src/core/verify.mjs");
const { extractZipSafely } = await import("../src/layers/fetch.mjs");
const { withFileLock, withFileLockSync } = await import("../src/core/file-lock.mjs");
const { runDoctor } = await import("../src/cli/doctor.mjs");

const FILE_LOCK_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, "src", "core", "file-lock.mjs")).href;

const CLI_MCP_TOOLS = [
  ["auth_status", "auth-status"],
  ["list_courses", "list-courses"],
  ["list_items", "list-items"],
  ["resolve_items", "resolve-items"],
  ["fetch_items", "fetch-items"],
  ["get_due_items", "get-due-items"],
  ["sweep_due_text", "sweep-due-text"],
  ["get_timetable", "get-timetable"],
  ["get_syllabus_info", "get-syllabus-info"],
  ["search_syllabus", "search-syllabus"],
  ["search_opac", "search-opac"],
  ["get_opac_item", "get-opac-item"],
  ["list_faculty_news", "list-faculty-news"],
  ["get_faculty_news_item", "get-faculty-news-item"],
  ["diff_tasks", "diff-tasks"],
  ["search_materials", "search-materials"],
  ["get_course_updates", "get-course-updates"],
  ["list_hoppii_items", "list-hoppii-items"],
  ["get_hoppii_item", "get-hoppii-item"],
  ["ledger_check", "ledger-check"],
  ["brief", "brief"],
];

// ---------------------------------------------------------------------------
// Shared helpers (synthetic data only; never use real personal information)
// ---------------------------------------------------------------------------

function makeTmp(t, prefix = "uf-ind-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFakeExec(dir, name, content = "#!/bin/sh\nexit 0\n") {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function makeNoPythonEnv(t) {
  const root = makeTmp(t, "uf-ind-nopy-");
  const emptyBin = path.join(root, "empty-bin");
  const home = path.join(root, "home");
  fs.mkdirSync(emptyBin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return {
    HOME: home,
    PATH: emptyBin,
    TMPDIR: os.tmpdir(),
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    UNIVERSITY_FETCH_CONFIG_DIR: path.join(home, ".config", "university-fetch"),
  };
}

function assertPythonAbsent(env) {
  const probe = spawnSync("python3", ["--version"], { env, encoding: "utf8" });
  assert.ok(
    probe.error && probe.error.code === "ENOENT",
    `test environment must not resolve python3 (got status=${probe.status}, error=${probe.error?.code})`
  );
}

function pythonMissingOptions(env) {
  return { env, pythonBin: "/nonexistent/python3" };
}

function syntheticArtifact(name, content, url = "https://example.invalid/material.txt") {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  return {
    name,
    requested_name: name,
    url,
    path: "",
    sha256: sha256(buffer),
    size: buffer.length,
    mime: "text/plain",
  };
}

function syntheticEntry(itemId, artifact, title = "Synthetic Material") {
  return {
    item_id: itemId,
    source: "site",
    course_code: "C9001",
    course_name: "Sample Course",
    title,
    resolved_type: "single_file",
    artifacts: [artifact],
    fetched_at: "2027-01-01T00:00:00.000Z",
    actor: "test",
  };
}

// ---------------------------------------------------------------------------
// Pure Node ZIP builder (stored/deflated, ZIP64-free, optional data descriptor)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const DOS_TIME = 0;
const DOS_DATE = ((2027 - 1980) << 9) | (1 << 5) | 1;

function buildZip(entries) {
  const localParts = [];
  const central = [];
  let offset = 0;

  for (const spec of entries) {
    const name = Buffer.from(spec.name, "utf8");
    const method = spec.method ?? 8;
    const descriptor = Boolean(spec.dataDescriptor);
    const flags = (spec.flags ?? 0) | (descriptor ? 0x0008 : 0);

    let compressed;
    let uncompressedSize;
    let crc;
    if (spec.compressedData) {
      compressed = Buffer.from(spec.compressedData);
      uncompressedSize = spec.uncompressedSize;
      crc = spec.crc32 >>> 0;
    } else {
      const data = Buffer.isBuffer(spec.data)
        ? Buffer.from(spec.data)
        : Buffer.from(String(spec.data ?? ""), "utf8");
      uncompressedSize = data.length;
      crc = spec.crc32 !== undefined ? spec.crc32 >>> 0 : crc32(data);
      let payload = data;
      if (spec.corruptDataAfterCrc) {
        payload = Buffer.from(data);
        if (payload.length > 0) payload[0] ^= 0xff;
      }
      compressed = method === 0 ? payload : zlib.deflateRawSync(payload);
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DOS_TIME, 10);
    localHeader.writeUInt16LE(DOS_DATE, 12);
    localHeader.writeUInt32LE(descriptor ? 0 : crc >>> 0, 14);
    localHeader.writeUInt32LE(descriptor ? 0 : compressed.length >>> 0, 18);
    localHeader.writeUInt32LE(descriptor ? 0 : uncompressedSize >>> 0, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, name, compressed);
    let localEntryBytes = localHeader.length + name.length + compressed.length;

    if (descriptor) {
      const descriptorRecord = Buffer.alloc(16);
      descriptorRecord.writeUInt32LE(0x08074b50, 0);
      descriptorRecord.writeUInt32LE(crc >>> 0, 4);
      descriptorRecord.writeUInt32LE(compressed.length >>> 0, 8);
      descriptorRecord.writeUInt32LE(uncompressedSize >>> 0, 12);
      localParts.push(descriptorRecord);
      localEntryBytes += descriptorRecord.length;
    }

    central.push({
      name,
      flags,
      method,
      crc,
      compressedSize: compressed.length,
      uncompressedSize,
      externalAttr: spec.externalAttr ?? ((0o100644 << 16) >>> 0),
      versionMadeBy: spec.versionMadeBy ?? 20,
      offset,
    });
    offset += localEntryBytes;
  }

  const centralParts = [];
  for (const entry of central) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(entry.versionMadeBy, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(entry.flags, 8);
    header.writeUInt16LE(entry.method, 10);
    header.writeUInt16LE(DOS_TIME, 12);
    header.writeUInt16LE(DOS_DATE, 14);
    header.writeUInt32LE(entry.crc >>> 0, 16);
    header.writeUInt32LE(entry.compressedSize >>> 0, 20);
    header.writeUInt32LE(entry.uncompressedSize >>> 0, 24);
    header.writeUInt16LE(entry.name.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(entry.externalAttr >>> 0, 38);
    header.writeUInt32LE(entry.offset >>> 0, 42);
    centralParts.push(header, entry.name);
  }

  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

function deflateZeros(totalBytes) {
  return new Promise((resolve, reject) => {
    const deflater = zlib.createDeflateRaw({ level: 1 });
    const chunks = [];
    const zeroChunk = Buffer.alloc(1024 * 1024);
    let remaining = totalBytes;
    let crc = 0;
    let settled = false;

    deflater.on("data", (chunk) => chunks.push(chunk));
    deflater.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    deflater.on("end", () => {
      if (!settled) {
        settled = true;
        resolve({ compressedData: Buffer.concat(chunks), crc });
      }
    });

    const pump = () => {
      if (settled) return;
      while (remaining > 0) {
        const size = Math.min(zeroChunk.length, remaining);
        const part = size === zeroChunk.length ? zeroChunk : zeroChunk.subarray(0, size);
        remaining -= size;
        if (typeof zlib.crc32 === "function") crc = zlib.crc32(part, crc);
        if (!deflater.write(part)) {
          deflater.once("drain", pump);
          return;
        }
      }
      deflater.end();
    };
    pump();
  });
}

async function makeZipBombBuffer() {
  const uncompressedSize = 1024 ** 3 + 1024;
  const { compressedData, crc } = await deflateZeros(uncompressedSize);
  return buildZip([{
    name: "bomb.bin",
    method: 8,
    compressedData,
    uncompressedSize,
    crc32: crc,
  }]);
}

// ---------------------------------------------------------------------------
// File-lock child-process helper
// ---------------------------------------------------------------------------

function waitForMarker(markerPath, token, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      let content = "";
      try {
        content = fs.readFileSync(markerPath, "utf8");
      } catch {
        content = "";
      }
      if (content.includes(token)) {
        clearInterval(timer);
        resolve(content);
        return;
      }
      if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for marker ${token} in ${markerPath}`));
      }
    }, 10);
  });
}

async function startLockHolder(t, target, { holdMs = 400 } = {}) {
  const markerPath = path.join(path.dirname(target), `.lock-holder-${crypto.randomUUID()}.marker`);
  const childCode = `
import fs from "node:fs";
const [moduleUrl, targetPath, marker, holdRaw] = process.argv.slice(1);
const { withFileLockSync } = await import(moduleUrl);
const holdMs = Number(holdRaw);
withFileLockSync(targetPath, () => {
  fs.appendFileSync(marker, "entered\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
  fs.appendFileSync(marker, "about-to-release\\n");
}, { timeoutMs: 8000, staleMs: 60000 });
fs.appendFileSync(marker, "released\\n");
`;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", childCode, FILE_LOCK_MODULE_URL, target, markerPath, String(holdMs)],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  let stderr = "";
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  });
  try {
    await waitForMarker(markerPath, "entered", 3000);
  } catch (err) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    throw new Error(`${err.message}\nstdout=${stdout}\nstderr=${stderr}`);
  }
  return {
    child,
    markerPath,
    exitPromise,
    getStderr: () => stderr,
  };
}

function readMarkerLines(markerPath) {
  return fs.existsSync(markerPath)
    ? fs.readFileSync(markerPath, "utf8").split(/\r?\n/).filter(Boolean)
    : [];
}

// ---------------------------------------------------------------------------
// 1. Complete de-Pythonization
// ---------------------------------------------------------------------------

test("de-Python: legacy Python helper scripts are removed and oci-vault helper remains", () => {
  for (const rel of [
    "scripts/commit-course-snapshot.py",
    "scripts/extract-zip.py",
    "scripts/commit-ledger.py",
  ]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), false, `${rel} must not exist`);
  }
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, "scripts", "oci-vault-secret.py")),
    true,
    "scripts/oci-vault-secret.py must remain for the oci_vault backend"
  );
});

test("de-Python: commitCourseSnapshot creates, updates, reports conflicts, and rejects config/ without Python", async (t) => {
  const env = makeNoPythonEnv(t);
  assertPythonAbsent(env);
  const tmp = makeTmp(t, "uf-ind-snap-");
  const options = pythonMissingOptions(env);
  const target = path.join(tmp, "course-snapshot.json");
  const snapshotFor = (revision, title) => ({
    version: 1,
    revision,
    checked_at: "2027-01-01T00:00:00.000Z",
    items: {
      "synthetic-item": {
        title,
        first_seen_at: "2027-01-01T00:00:00.000Z",
        available: true,
      },
    },
  });

  assert.equal(await commitCourseSnapshot(target, snapshotFor(2, "Stale"), options), false);
  assert.equal(fs.existsSync(target), false, "a conflicting commit must not create the snapshot file");

  assert.equal(await commitCourseSnapshot(target, snapshotFor(1, "First"), options), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), snapshotFor(1, "First"));

  assert.equal(await commitCourseSnapshot(target, snapshotFor(2, "Second"), options), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), snapshotFor(2, "Second"));

  assert.equal(await commitCourseSnapshot(target, snapshotFor(4, "Future"), options), false);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(target, "utf8")),
    snapshotFor(2, "Second"),
    "a conflicting commit must leave the existing snapshot untouched"
  );

  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const repoTarget = path.join(REPO_CONFIG_DIR, `.ind-course-snapshot-${suffix}.json`);
  const before = fs.readdirSync(REPO_CONFIG_DIR).sort();
  t.after(() => {
    for (const p of [repoTarget, `${repoTarget}.lock`]) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  });
  await assert.rejects(
    async () => {
      await commitCourseSnapshot(repoTarget, snapshotFor(1, "Protected"), options);
    },
    (err) => err?.code === "INVALID_ARGUMENT" && /config/i.test(String(err.message))
  );
  assert.equal(fs.existsSync(repoTarget), false);
  assert.equal(fs.existsSync(`${repoTarget}.lock`), false);
  assert.deepEqual(fs.readdirSync(REPO_CONFIG_DIR).sort(), before);
});

test("de-Python: saveLedger publishes inputs and scrubs URL query secrets without Python", (t) => {
  const env = makeNoPythonEnv(t);
  assertPythonAbsent(env);
  const tmp = makeTmp(t, "uf-ind-ledger-");
  const baseDir = path.join(tmp, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const manifestPath = path.join(tmp, "manifest.json");
  const options = pythonMissingOptions(env);

  const legacySecrets = [
    "LEGACY_ACS_SECRET",
    "LEGACY_TOKEN_SECRET",
    "LEGACY_SESSKEY_SECRET",
    "LEGACY_SID_SECRET",
    "LEGACY_PHPSESSID_SECRET",
  ];
  const legacyItemId = "site:C9001:legacy0001";
  const legacyUrl =
    "https://example.invalid/legacy?acs_=LEGACY_ACS_SECRET&token=LEGACY_TOKEN_SECRET" +
    "&sesskey=LEGACY_SESSKEY_SECRET&sid=LEGACY_SID_SECRET&phpsessid=LEGACY_PHPSESSID_SECRET&keep=1";
  const legacyPayload = Buffer.from("legacy synthetic payload", "utf8");
  const legacyEntry = syntheticEntry(legacyItemId, {
    ...syntheticArtifact("legacy.txt", legacyPayload, legacyUrl),
  }, "Legacy Synthetic Material");
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      entries: { [legacyItemId]: legacyEntry },
    }, null, 2) + "\n"
  );

  const ledger = loadLedger(manifestPath, { env });
  assert.equal(ledger.exists, true);
  assert.equal(ledger.entries[legacyItemId].artifacts[0].url, legacyUrl);

  const itemId = "site:C9001:ind00000001";
  const payload = Buffer.from("synthetic payload v1", "utf8");
  const stagedPath = path.join(tmp, "staged-note.txt");
  fs.writeFileSync(stagedPath, payload);
  const newArtifact = syntheticArtifact(
    "note.txt",
    payload,
    "https://example.invalid/new?token=NEW_TOKEN_SECRET&keep=2"
  );
  recordFetchedItem(ledger, syntheticEntry(itemId, newArtifact, "Synthetic Material"));
  // Ensure the raw URL carrying a query secret reaches saveLedger and gets scrubbed there.
  ledger.entries[itemId].artifacts[0].url =
    "https://example.invalid/new?token=NEW_TOKEN_SECRET&keep=2";

  const destDir = path.join(baseDir, "Sample Course");
  saveLedger(
    ledger,
    { root: baseDir, dest: destDir, inputs: { [itemId]: [stagedPath] } },
    options
  );

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const published = manifest.entries[itemId];
  assert.ok(published, "published ledger entry must be recorded");
  assert.equal(published.artifacts[0].path, path.join(destDir, "note.txt"));
  assert.equal(fs.readFileSync(published.artifacts[0].path, "utf8"), "synthetic payload v1");
  assert.equal(sha256(fs.readFileSync(published.artifacts[0].path)), sha256(payload));
  assert.equal(fs.realpathSync(manifest.base_dir), fs.realpathSync(baseDir));
  assert.equal(fs.existsSync(`${manifestPath}.pending`), false);

  const raw = fs.readFileSync(manifestPath, "utf8");
  for (const secret of [...legacySecrets, "NEW_TOKEN_SECRET"]) {
    assert.equal(raw.includes(secret), false, `manifest must not retain secret ${secret}`);
  }
  for (const id of [legacyItemId, itemId]) {
    const url = new URL(manifest.entries[id].artifacts[0].url);
    for (const sensitive of ["acs_", "token", "sesskey", "sid", "phpsessid"]) {
      assert.equal(url.searchParams.has(sensitive), false, `${sensitive} must be scrubbed from ${id}`);
    }
  }
  assert.equal(new URL(manifest.entries[legacyItemId].artifacts[0].url).searchParams.get("keep"), "1");
  assert.equal(new URL(manifest.entries[itemId].artifacts[0].url).searchParams.get("keep"), "2");
});

test("de-Python: saveLedger replays an interrupted .pending journal without Python", (t) => {
  const env = makeNoPythonEnv(t);
  assertPythonAbsent(env);
  const tmp = makeTmp(t, "uf-ind-ledger-pending-");
  const baseDir = path.join(tmp, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const manifestPath = path.join(tmp, "manifest.json");
  const pendingDir = `${manifestPath}.pending`;
  fs.mkdirSync(pendingDir, { recursive: true });

  const payload = Buffer.from("replayed synthetic payload", "utf8");
  fs.writeFileSync(path.join(pendingDir, "0"), payload);
  const destDir = path.join(baseDir, "Replay Course");
  const destFile = path.join(destDir, "replayed.txt");
  const itemId = "site:C9001:replay0001";
  const entry = syntheticEntry(
    itemId,
    {
      ...syntheticArtifact("replayed.txt", payload, "https://example.invalid/replayed.txt"),
      path: destFile,
    },
    "Replayed Synthetic Material"
  );
  fs.writeFileSync(
    path.join(pendingDir, "transaction.json"),
    JSON.stringify({
      root: baseDir,
      dest: destDir,
      updated_at: "2027-01-01T00:00:00.000Z",
      entries: { [itemId]: entry },
      files: [{ src: "0", dest: destFile, sha256: sha256(payload) }],
    }, null, 2) + "\n"
  );

  const ledger = loadLedger(manifestPath, { env });
  saveLedger(ledger, { root: baseDir }, pythonMissingOptions(env));

  assert.equal(fs.existsSync(pendingDir), false, ".pending journal must be cleared after replay");
  assert.equal(fs.readFileSync(destFile, "utf8"), "replayed synthetic payload");
  const finalLedger = loadLedger(manifestPath, { env });
  assert.ok(finalLedger.entries[itemId]);
  assert.equal(finalLedger.entries[itemId].artifacts[0].path, destFile);
  assert.equal(fs.realpathSync(finalLedger.base_dir), fs.realpathSync(baseDir));
});

test("de-Python: saveLedger reports LEDGER_CONFLICT / BASE_DIR_MISMATCH and rejects config/ without Python", (t) => {
  const env = makeNoPythonEnv(t);
  assertPythonAbsent(env);
  const tmp = makeTmp(t, "uf-ind-ledger-conflict-");
  const options = pythonMissingOptions(env);

  // LEDGER_CONFLICT: a stale ledger snapshot tries to re-commit the same item.
  const baseDir = path.join(tmp, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const manifestPath = path.join(tmp, "manifest.json");
  const itemId = "site:C9001:race000001";
  const firstPayload = Buffer.from("first payload", "utf8");
  const secondPayload = Buffer.from("second payload", "utf8");
  const firstStage = path.join(tmp, "first.txt");
  const secondStage = path.join(tmp, "second.txt");
  fs.writeFileSync(firstStage, firstPayload);
  fs.writeFileSync(secondStage, secondPayload);

  const ledgerA = loadLedger(manifestPath, { env });
  const ledgerB = loadLedger(manifestPath, { env });
  recordFetchedItem(ledgerA, syntheticEntry(itemId, syntheticArtifact("note.txt", firstPayload)));
  recordFetchedItem(ledgerB, syntheticEntry(itemId, syntheticArtifact("note.txt", secondPayload)));
  const destDir = path.join(baseDir, "Sample Course");
  saveLedger(
    ledgerA,
    { root: baseDir, dest: destDir, inputs: { [itemId]: [firstStage] } },
    options
  );
  assert.throws(
    () => saveLedger(
      ledgerB,
      { root: baseDir, dest: destDir, inputs: { [itemId]: [secondStage] } },
      options
    ),
    (err) => err?.code === "LEDGER_CONFLICT"
  );
  const afterConflict = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(afterConflict.entries[itemId].artifacts[0].sha256, sha256(firstPayload));
  assert.equal(fs.readFileSync(path.join(destDir, "note.txt"), "utf8"), "first payload");

  // BASE_DIR_MISMATCH: an existing manifest committed under rootA refuses rootB.
  const rootA = path.join(tmp, "root-a");
  const rootB = path.join(tmp, "root-b");
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  const baseMismatchManifest = path.join(tmp, "manifest-mismatch.json");
  const itemA = "site:C9001:roota0001";
  const itemB = "site:C9001:rootb0001";
  const payloadA = Buffer.from("root a payload", "utf8");
  const payloadB = Buffer.from("root b payload", "utf8");
  const stageA = path.join(tmp, "stage-a.txt");
  const stageB = path.join(tmp, "stage-b.txt");
  fs.writeFileSync(stageA, payloadA);
  fs.writeFileSync(stageB, payloadB);

  const ledgerOne = loadLedger(baseMismatchManifest, { env });
  recordFetchedItem(ledgerOne, syntheticEntry(itemA, syntheticArtifact("a.txt", payloadA)));
  saveLedger(
    ledgerOne,
    {
      root: rootA,
      dest: path.join(rootA, "Course A"),
      inputs: { [itemA]: [stageA] },
    },
    options
  );
  const ledgerTwo = loadLedger(baseMismatchManifest, { env });
  recordFetchedItem(ledgerTwo, syntheticEntry(itemB, syntheticArtifact("b.txt", payloadB)));
  assert.throws(
    () => saveLedger(
      ledgerTwo,
      {
        root: rootB,
        dest: path.join(rootB, "Course B"),
        inputs: { [itemB]: [stageB] },
      },
      options
    ),
    (err) => err?.code === "BASE_DIR_MISMATCH"
  );
  const afterMismatch = loadLedger(baseMismatchManifest, { env });
  assert.deepEqual(Object.keys(afterMismatch.entries), [itemA]);
  assert.equal(fs.existsSync(path.join(rootB, "Course B")), false);
  assert.equal(fs.existsSync(`${baseMismatchManifest}.pending`), false);

  // config/ refusal
  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const repoManifest = path.join(REPO_CONFIG_DIR, `.ind-manifest-${suffix}.json`);
  const before = fs.readdirSync(REPO_CONFIG_DIR).sort();
  t.after(() => {
    for (const p of [repoManifest, `${repoManifest}.lock`]) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  });
  const repoLedger = loadLedger(repoManifest, { env });
  recordFetchedItem(repoLedger, {
    item_id: "site:C9001:config0001",
    source: "site",
    course_code: "C9001",
    course_name: "Sample Course",
    title: "Protected",
    resolved_type: "single_file",
    artifacts: [],
    actor: "test",
  });
  assert.throws(
    () => saveLedger(repoLedger, {}, options),
    (err) => err?.code === "INVALID_ARGUMENT" && /config/i.test(String(err.message))
  );
  assert.equal(fs.existsSync(repoManifest), false);
  assert.equal(fs.existsSync(`${repoManifest}.lock`), false);
  assert.deepEqual(fs.readdirSync(REPO_CONFIG_DIR).sort(), before);
});

test("de-Python: verifyDownloadedBuffer validates ZIP/OOXML and rejects CRC/missing-entry cases without Python", (t) => {
  const env = makeNoPythonEnv(t);
  assertPythonAbsent(env);
  const optionsFor = (filename) => ({ filename, env, pythonBin: "/nonexistent/python3" });

  const validZip = buildZip([{ name: "hello.txt", data: "hello world" }]);
  const zipResult = verifyDownloadedBuffer(validZip, optionsFor("bundle.zip"));
  assert.equal(zipResult.ok, true, JSON.stringify(zipResult));
  assert.equal(zipResult.code, null);

  const validDocx = buildZip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "word/document.xml", data: "<w:document/>" },
  ]);
  const docxResult = verifyDownloadedBuffer(validDocx, optionsFor("notes.docx"));
  assert.equal(docxResult.ok, true, JSON.stringify(docxResult));

  const corruptCrcZip = buildZip([{
    name: "payload.txt",
    data: "0123456789abcdef",
    method: 0,
    corruptDataAfterCrc: true,
  }]);
  const corruptResult = verifyDownloadedBuffer(corruptCrcZip, optionsFor("corrupt.zip"));
  assert.equal(corruptResult.ok, false);
  assert.equal(corruptResult.code, "CORRUPT_ZIP");

  const missingEntryDocx = buildZip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "word/other.xml", data: "<w:other/>" },
  ]);
  const missingResult = verifyDownloadedBuffer(missingEntryDocx, optionsFor("missing.docx"));
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.code, "CORRUPT_ZIP");
});

test("de-Python: extractZipSafely extracts normal and Data Descriptor ZIPs without Python", (t) => {
  const env = makeNoPythonEnv(t);
  assertPythonAbsent(env);
  const tmp = makeTmp(t, "uf-ind-zip-ok-");
  const options = pythonMissingOptions(env);

  const normalCase = path.join(tmp, "normal");
  fs.mkdirSync(normalCase, { recursive: true });
  const normalZip = path.join(normalCase, "sample.zip");
  fs.writeFileSync(normalZip, buildZip([{ name: "hello.txt", data: "hello world" }]));
  const normalOut = path.join(normalCase, "out");
  const extracted = extractZipSafely(normalZip, normalOut, options);
  assert.equal(fs.readFileSync(path.join(normalOut, "hello.txt"), "utf8"), "hello world");
  assert.ok(Array.isArray(extracted), "extractZipSafely must return the extracted file list");
  assert.ok(extracted.some((file) => file.name === "hello.txt"));

  const descriptorCase = path.join(tmp, "descriptor");
  fs.mkdirSync(descriptorCase, { recursive: true });
  const descriptorBuffer = buildZip([{
    name: "dd.txt",
    data: "data descriptor payload",
    dataDescriptor: true,
  }]);
  const descriptorZip = path.join(descriptorCase, "descriptor.zip");
  fs.writeFileSync(descriptorZip, descriptorBuffer);
  const descriptorOut = path.join(descriptorCase, "out");
  extractZipSafely(descriptorZip, descriptorOut, options);
  assert.equal(fs.readFileSync(path.join(descriptorOut, "dd.txt"), "utf8"), "data descriptor payload");
});

test("de-Python: extractZipSafely rejects Zip Slip, symlink entries, and Zip Bomb without Python", { timeout: 60000 }, async (t) => {
  const env = makeNoPythonEnv(t);
  assertPythonAbsent(env);
  const tmp = makeTmp(t, "uf-ind-zip-unsafe-");
  const options = pythonMissingOptions(env);

  // Zip Slip
  const slipCase = path.join(tmp, "slip");
  fs.mkdirSync(slipCase, { recursive: true });
  const slipZip = path.join(slipCase, "slip.zip");
  fs.writeFileSync(slipZip, buildZip([{ name: "../escape.txt", data: "escape attempt" }]));
  assert.throws(
    () => extractZipSafely(slipZip, path.join(slipCase, "out"), options),
    (err) => err?.code === "ZIP_EXTRACT_ERROR"
  );
  assert.equal(fs.existsSync(path.join(slipCase, "escape.txt")), false);

  // Symlink entry (Unix S_IFLNK = 0120000)
  const symlinkCase = path.join(tmp, "symlink");
  fs.mkdirSync(symlinkCase, { recursive: true });
  const sentinel = path.join(symlinkCase, "sentinel.txt");
  fs.writeFileSync(sentinel, "UNTOUCHED");
  const symlinkZip = path.join(symlinkCase, "symlink.zip");
  fs.writeFileSync(symlinkZip, buildZip([{
    name: "link.txt",
    data: "../sentinel.txt",
    versionMadeBy: 0x0314,
    externalAttr: (0o120777 << 16) >>> 0,
  }]));
  assert.throws(
    () => extractZipSafely(symlinkZip, path.join(symlinkCase, "out"), options),
    (err) => err?.code === "ZIP_EXTRACT_ERROR"
  );
  assert.equal(fs.readFileSync(sentinel, "utf8"), "UNTOUCHED");
  assert.equal(fs.existsSync(path.join(symlinkCase, "out", "link.txt")), false);

  // Zip Bomb (declared and actual decompressed size exceeds 1 GiB)
  const bombCase = path.join(tmp, "bomb");
  fs.mkdirSync(bombCase, { recursive: true });
  const bombZip = path.join(bombCase, "bomb.zip");
  fs.writeFileSync(bombZip, await makeZipBombBuffer());
  assert.throws(
    () => extractZipSafely(bombZip, path.join(bombCase, "out"), options),
    (err) => err?.code === "ZIP_EXTRACT_ERROR"
  );
  assert.equal(fs.existsSync(path.join(bombCase, "out", "bomb.bin")), false);
});

// ---------------------------------------------------------------------------
// 2. File-lock boundary
// ---------------------------------------------------------------------------

test("file-lock: withFileLockSync and withFileLock serialize concurrent access", { timeout: 30000 }, async (t) => {
  const tmp = makeTmp(t, "uf-ind-lock-parallel-");
  const targetSync = path.join(tmp, "sync-target.json");
  const holder = await startLockHolder(t, targetSync, { holdMs: 450 });

  const markerPath = holder.markerPath;
  const startedAt = Date.now();
  const syncResult = withFileLockSync(
    targetSync,
    () => {
      fs.appendFileSync(markerPath, "parent\n");
      return "sync-ok";
    },
    { timeoutMs: 5000, staleMs: 60000 }
  );
  const waitedMs = Date.now() - startedAt;
  assert.equal(syncResult, "sync-ok");
  assert.ok(waitedMs >= 150, `withFileLockSync must wait for the holder (waited ${waitedMs}ms)`);
  const syncLines = readMarkerLines(markerPath);
  assert.ok(syncLines.indexOf("about-to-release") >= 0);
  assert.ok(
    syncLines.indexOf("about-to-release") < syncLines.indexOf("parent"),
    `parent must enter after the holder releases the lock: ${syncLines.join(",")}`
  );
  const holderExit = await holder.exitPromise;
  assert.equal(holderExit.code, 0, holder.getStderr());

  const targetAsyncCrossProcess = path.join(tmp, "async-cross-process.json");
  const asyncHolder = await startLockHolder(t, targetAsyncCrossProcess, { holdMs: 350 });
  const asyncStartedAt = Date.now();
  const asyncCrossResult = await withFileLock(
    targetAsyncCrossProcess,
    async () => {
      fs.appendFileSync(asyncHolder.markerPath, "parent-async\n");
      return "async-cross-ok";
    },
    { timeoutMs: 5000, staleMs: 60000 }
  );
  const asyncWaitedMs = Date.now() - asyncStartedAt;
  assert.equal(asyncCrossResult, "async-cross-ok");
  assert.ok(asyncWaitedMs >= 100, `withFileLock must wait for the cross-process holder (waited ${asyncWaitedMs}ms)`);
  const asyncLines = readMarkerLines(asyncHolder.markerPath);
  assert.ok(
    asyncLines.indexOf("about-to-release") < asyncLines.indexOf("parent-async"),
    `async parent must enter after the holder releases the lock: ${asyncLines.join(",")}`
  );
  const asyncHolderExit = await asyncHolder.exitPromise;
  assert.equal(asyncHolderExit.code, 0, asyncHolder.getStderr());

  // In-process async concurrency: callbacks must never overlap.
  const targetAsyncLocal = path.join(tmp, "async-local.json");
  const order = [];
  let active = 0;
  let maxActive = 0;
  const runTask = (label) => withFileLock(
    targetAsyncLocal,
    async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`${label}:start`);
      await new Promise((resolve) => setTimeout(resolve, 80));
      order.push(`${label}:end`);
      active -= 1;
      return label;
    },
    { timeoutMs: 2000, staleMs: 5000 }
  );
  const results = await Promise.all([runTask("one"), runTask("two")]);
  assert.deepEqual(results, ["one", "two"]);
  assert.equal(maxActive, 1, `locked sections must not overlap: ${order.join(",")}`);
  assert.equal(order.length, 4);
  assert.equal(order[0].split(":")[0], order[1].split(":")[0]);
  assert.equal(order[1].endsWith(":end"), true);
  assert.equal(order[2].split(":")[0], order[3].split(":")[0]);
  assert.equal(order[3].endsWith(":end"), true);
});

test("file-lock: recovers legacy empty locks and dead-PID stale locks and rejects unsafe lock entries", { timeout: 30000 }, async (t) => {
  const tmp = makeTmp(t, "uf-ind-lock-recovery-");

  // Empty 0-byte legacy .lock file (left by old Python fcntl locks) is safely recovered.
  const legacySyncTarget = path.join(tmp, "legacy-sync.json");
  const legacySyncLock = `${legacySyncTarget}.lock`;
  fs.writeFileSync(legacySyncLock, "");
  const oldTime = new Date(Date.now() - 120_000);
  fs.utimesSync(legacySyncLock, oldTime, oldTime);
  assert.equal(
    withFileLockSync(legacySyncTarget, () => "legacy-sync-ok", { timeoutMs: 1000, staleMs: 200 }),
    "legacy-sync-ok"
  );
  assert.equal(fs.existsSync(legacySyncTarget), false);

  const legacyAsyncTarget = path.join(tmp, "legacy-async.json");
  const legacyAsyncLock = `${legacyAsyncTarget}.lock`;
  fs.writeFileSync(legacyAsyncLock, "");
  fs.utimesSync(legacyAsyncLock, oldTime, oldTime);
  assert.equal(
    await withFileLock(legacyAsyncTarget, async () => "legacy-async-ok", { timeoutMs: 1000, staleMs: 200 }),
    "legacy-async-ok"
  );

  // Dead PID stale lock recovery (child acquires then is SIGKILLed while holding the lock).
  const staleTarget = path.join(tmp, "stale.json");
  const staleHolder = await startLockHolder(t, staleTarget, { holdMs: 60000 });
  const lockPath = `${staleTarget}.lock`;
  assert.ok(fs.existsSync(lockPath), "holder must leave a lock entry while holding it");
  let liveCallbackRan = false;
  assert.throws(
    () => withFileLockSync(
      staleTarget,
      () => {
        liveCallbackRan = true;
      },
      { timeoutMs: 80, staleMs: 100 }
    ),
    (err) => Boolean(err) && /lock/i.test(`${err.code || ""} ${err.message || ""}`)
  );
  assert.equal(liveCallbackRan, false, "a live lock must not be stolen");
  staleHolder.child.kill("SIGKILL");
  await staleHolder.exitPromise;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    withFileLockSync(staleTarget, () => "recovered", { timeoutMs: 1500, staleMs: 100 }),
    "recovered",
    "a dead-PID stale lock must be recovered"
  );

  // Symlink .lock must be rejected without touching the symlink target.
  const symlinkTarget = path.join(tmp, "symlink-target.json");
  const symlinkSentinel = path.join(tmp, "symlink-sentinel.txt");
  fs.writeFileSync(symlinkSentinel, "SENTINEL");
  const symlinkLock = `${symlinkTarget}.lock`;
  fs.symlinkSync(symlinkSentinel, symlinkLock);
  let symlinkCallbackRan = false;
  assert.throws(
    () => withFileLockSync(symlinkTarget, () => {
      symlinkCallbackRan = true;
    }, { timeoutMs: 100, staleMs: 1000 }),
    (err) => err instanceof Error
  );
  await assert.rejects(
    async () => {
      await withFileLock(symlinkTarget, () => {
        symlinkCallbackRan = true;
      }, { timeoutMs: 100, staleMs: 1000 });
    },
    (err) => err instanceof Error
  );
  assert.equal(symlinkCallbackRan, false);
  assert.equal(fs.readFileSync(symlinkSentinel, "utf8"), "SENTINEL");
  assert.equal(fs.lstatSync(symlinkLock).isSymbolicLink(), true);

  // Directory .lock must be rejected and preserved.
  const directoryTarget = path.join(tmp, "directory-target.json");
  const directoryLock = `${directoryTarget}.lock`;
  fs.mkdirSync(directoryLock, { mode: 0o700 });
  const directorySentinel = path.join(directoryLock, "keep.txt");
  fs.writeFileSync(directorySentinel, "KEEP");
  assert.throws(
    () => withFileLockSync(directoryTarget, () => "nope", { timeoutMs: 100, staleMs: 1000 }),
    (err) => err instanceof Error
  );
  await assert.rejects(
    async () => {
      await withFileLock(directoryTarget, () => "nope", { timeoutMs: 100, staleMs: 1000 });
    },
    (err) => err instanceof Error
  );
  assert.equal(fs.existsSync(directoryLock), true);
  assert.equal(fs.readFileSync(directorySentinel, "utf8"), "KEEP");

  // Repository config/ targets are rejected before any filesystem write.
  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const repoTarget = path.join(REPO_CONFIG_DIR, `.ind-lock-target-${suffix}.json`);
  const before = fs.readdirSync(REPO_CONFIG_DIR).sort();
  t.after(() => {
    for (const p of [repoTarget, `${repoTarget}.lock`]) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  });
  assert.throws(
    () => withFileLockSync(repoTarget, () => "nope"),
    (err) => err?.code === "INVALID_ARGUMENT" && /config/i.test(String(err.message))
  );
  await assert.rejects(
    async () => {
      await withFileLock(repoTarget, () => "nope");
    },
    (err) => err?.code === "INVALID_ARGUMENT" && /config/i.test(String(err.message))
  );
  assert.equal(fs.existsSync(repoTarget), false);
  assert.equal(fs.existsSync(`${repoTarget}.lock`), false);
  assert.deepEqual(fs.readdirSync(REPO_CONFIG_DIR).sort(), before);
});

// ---------------------------------------------------------------------------
// 3. doctor and install.sh de-Python scope
// ---------------------------------------------------------------------------

async function runDoctorForBackend(t, backend) {
  const tmp = makeTmp(t, `uf-ind-doctor-${backend}-`);
  const env = makeNoPythonEnv(t);
  env.HOME = path.join(tmp, "home");
  env.UNIVERSITY_FETCH_CONFIG_DIR = path.join(tmp, "home", ".config", "university-fetch");
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  const fakeChromium = writeFakeExec(path.join(tmp, "bin"), "fake-chromium");
  const runtimeConfig = {
    base_dir: baseDir,
    auth: { backend },
    vpn: { mode: "disabled" },
  };
  const report = await runDoctor({
    env,
    platform: "linux",
    nodeVersion: "22.14.0",
    runtimeConfig,
    chromiumPath: fakeChromium,
    vpnMode: "disabled",
    backend,
    commandExists: (command) => !/python/i.test(String(command)),
    spawn: (cmd) => {
      const command = String(cmd);
      if (command === "qpdf") {
        return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
      }
      if (/python/i.test(command)) {
        const error = Object.assign(new Error("spawn python3 ENOENT"), { code: "ENOENT" });
        return { status: null, stdout: "", stderr: "", error };
      }
      return { status: 1, stdout: "", stderr: "" };
    },
    probeMoodle: async () => true,
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend },
      moodle: { configured: false, username: null, backend },
    }),
  });
  return report;
}

function doctorCheckText(check) {
  return [
    check.message || "",
    ...(Array.isArray(check.next_steps) ? check.next_steps : []),
    JSON.stringify(check.details || {}),
  ].join("\n");
}

test("doctor: missing Python is ok for non-oci_vault backends and warn for oci_vault with scoped guidance", async (t) => {
  for (const backend of ["none", "command"]) {
    const report = await runDoctorForBackend(t, backend);
    const pyCheck = report.checks.find((check) => check.id === "deps.python3");
    assert.ok(pyCheck, `deps.python3 check missing for backend ${backend}`);
    assert.equal(pyCheck.status, "ok", `${backend}: ${JSON.stringify(pyCheck)}`);
    const text = doctorCheckText(pyCheck);
    assert.match(text, /oci_vault/, `${backend}: guidance must scope Python to oci_vault`);
    assert.match(text, /Python/i, `${backend}: guidance must explain Python scope`);
    assert.match(
      text,
      /(?:only|solely|exclusiv|optional|not required|不要|任意|のみ|だけ|限定)/i,
      `${backend}: guidance must say Python is optional / oci_vault-only`
    );
  }

  const ociReport = await runDoctorForBackend(t, "oci_vault");
  const ociCheck = ociReport.checks.find((check) => check.id === "deps.python3");
  assert.ok(ociCheck, "deps.python3 check missing for oci_vault");
  assert.equal(ociCheck.status, "warn", JSON.stringify(ociCheck));
  const ociText = doctorCheckText(ociCheck);
  assert.match(ociText, /oci_vault/);
  assert.match(ociText, /Python/i);
});

function buildNoPythonToolDir(tmp) {
  const toolDir = path.join(tmp, "no-python-tools");
  fs.mkdirSync(toolDir, { recursive: true });
  const names = new Set();
  const skip = new Set(["node", "npm", "qpdf"]);
  for (const dir of ["/bin", "/usr/bin", "/usr/sbin", "/sbin"]) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (!name || names.has(name) || skip.has(name) || /^python/i.test(name)) continue;
      const source = path.join(dir, name);
      try {
        const stat = fs.statSync(source);
        if (!stat.isFile()) continue;
        fs.accessSync(source, fs.constants.X_OK);
        fs.symlinkSync(source, path.join(toolDir, name));
        names.add(name);
      } catch {
        // Skip non-executables and races.
      }
    }
  }
  fs.symlinkSync(process.execPath, path.join(toolDir, "node"));
  writeFakeExec(toolDir, "npm", "#!/bin/sh\necho '10.9.0'\n");
  writeFakeExec(toolDir, "qpdf", "#!/bin/sh\necho 'qpdf version 11.9.0'\n");
  return toolDir;
}

function createInstallProject(tmp) {
  const projectRoot = path.join(tmp, "project");
  for (const rel of ["scripts", "bin", "src", "config", "package.json"]) {
    fs.cpSync(path.join(REPO_ROOT, rel), path.join(projectRoot, rel), { recursive: true });
  }
  const nodeModules = path.join(projectRoot, "node_modules");
  fs.mkdirSync(nodeModules, { recursive: true });
  const realCheerio = path.join(REPO_ROOT, "node_modules", "cheerio");
  const cheerioDest = path.join(nodeModules, "cheerio");
  if (fs.existsSync(realCheerio)) {
    fs.symlinkSync(realCheerio, cheerioDest, "dir");
  } else {
    fs.mkdirSync(cheerioDest, { recursive: true });
    fs.writeFileSync(
      path.join(cheerioDest, "package.json"),
      JSON.stringify({ name: "cheerio", version: "1.2.0", main: "index.js" })
    );
    fs.writeFileSync(
      path.join(cheerioDest, "index.js"),
      [
        "exports.load = function load() {",
        "  const api = () => api;",
        "  api.remove = () => api;",
        "  api.each = () => api;",
        "  api.removeAttr = () => api;",
        "  api.html = () => '';",
        "  return api;",
        "};",
        "",
      ].join("\n")
    );
  }
  return projectRoot;
}

test("install.sh: succeeds without Python, never prints [OK] Python, and scopes Python to oci_vault", { timeout: 45000 }, (t) => {
  const tmp = makeTmp(t, "uf-ind-install-");
  const projectRoot = createInstallProject(tmp);
  const toolDir = buildNoPythonToolDir(tmp);
  assert.equal(
    fs.readdirSync(toolDir).some((name) => /^python/i.test(name)),
    false,
    "test PATH must not contain any python binary"
  );
  const home = path.join(tmp, "home");
  const configDir = path.join(home, ".config", "university-fetch");
  const cacheDir = path.join(tmp, "cache");
  const binDir = path.join(tmp, "bin-out");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  const env = {
    HOME: home,
    PATH: toolDir,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: cacheDir,
    UNIVERSITY_FETCH_BIN_DIR: binDir,
    UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "none",
    UNIVERSITY_FETCH_VPN_MODE: "disabled",
  };
  assertPythonAbsent(env);

  const result = spawnSync(
    "/bin/bash",
    [path.join(projectRoot, "scripts", "install.sh"), "--skip-install", "--skip-browser", "--bin-dir", binDir],
    { env, cwd: projectRoot, encoding: "utf8", timeout: 30000 }
  );
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.equal(/^\[OK\]\s*Python/m.test(combined), false, `must not print [OK] Python:\n${combined}`);

  const pythonLines = combined.split(/\r?\n/).filter((line) => /python/i.test(line));
  assert.ok(pythonLines.length > 0, `expected Python guidance in install output:\n${combined}`);
  const pythonText = pythonLines.join("\n");
  assert.match(pythonText, /oci_vault/, "install.sh must scope Python to oci_vault");
  assert.match(pythonText, /3\.8(?:\+|以上)/, "install.sh must mention Python 3.8+");
  assert.match(
    pythonText,
    /(?:only|solely|exclusiv|optional|not required|不要|任意|のみ|だけ|限定)/i,
    "install.sh must state that Python is optional / oci_vault-only"
  );
});

// ---------------------------------------------------------------------------
// 4. Test hygiene and feature-based reorganization
// ---------------------------------------------------------------------------

function listFilesRecursive(root, base = root) {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    const rel = path.relative(base, full);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, base));
    } else {
      out.push(rel);
    }
  }
  return out;
}

test("test hygiene: no legacy phase/review-round filenames remain and only private-*.test.mjs are private-dedicated", () => {
  const testDir = path.join(REPO_ROOT, "test");
  const allFiles = listFilesRecursive(testDir);
  const legacyPattern = /^(?:phase\d|phase1to|review-round)/;
  const legacyFiles = allFiles.filter((rel) => legacyPattern.test(path.basename(rel)));
  assert.deepEqual(
    legacyFiles,
    [],
    `legacy history-named test files must be reorganized: ${legacyFiles.join(", ")}`
  );

  const privateFiles = allFiles.filter((rel) => /private/i.test(path.basename(rel)));
  for (const rel of privateFiles) {
    assert.match(
      path.basename(rel),
      /^private-.*\.test\.mjs$/,
      `private-only test assets must use test/private-*.test.mjs: ${rel}`
    );
  }

  const isSourceRepo = fs.existsSync(path.join(REPO_ROOT, "README.public.md"));
  const privateTests = allFiles.filter((rel) => /^private-.*\.test\.mjs$/i.test(path.basename(rel)));
  if (!isSourceRepo) {
    assert.equal(
      privateTests.length,
      0,
      `public snapshot must not include private tests: ${privateTests.join(", ")}`
    );
  }

  const nonPrivateTestFiles = allFiles.filter((rel) =>
    rel.endsWith(".test.mjs") && !/^private-.*\.test\.mjs$/i.test(path.basename(rel))
  );
  const legacyNonPrivate = nonPrivateTestFiles.filter((rel) => legacyPattern.test(path.basename(rel)));
  assert.deepEqual(legacyNonPrivate, []);
});

// ---------------------------------------------------------------------------
// 5. README improvements and de-Python consistency
// ---------------------------------------------------------------------------

test("README: quick start, quick reference, de-Python scope, and all 21 tools are documented", () => {
  const sourceReadme = path.join(REPO_ROOT, "README.public.md");
  const snapshotReadme = path.join(REPO_ROOT, "README.md");
  const readmePath = fs.existsSync(sourceReadme) ? sourceReadme : snapshotReadme;
  assert.equal(fs.existsSync(readmePath), true, "README.public.md (source) or README.md (snapshot) must exist");
  const readme = fs.readFileSync(readmePath, "utf8");

  assert.match(readme, /クイックスタート|Quick Start/i, "README must include a quick start section");
  const quickStartIndex = readme.search(/クイックスタート|Quick Start/i);
  const quickStartSection = readme.slice(quickStartIndex, quickStartIndex + 3000);
  assert.match(
    quickStartSection,
    /university-fetch|npm run setup|scripts\/install\.sh/,
    "quick start must contain actionable setup/usage commands"
  );
  assert.match(readme, /早見表/, "README must include a quick reference table/section");

  const pythonWindows = [];
  for (const match of readme.matchAll(/Python/gi)) {
    const start = Math.max(0, match.index - 180);
    const end = Math.min(readme.length, match.index + match[0].length + 320);
    pythonWindows.push(readme.slice(start, end));
  }
  assert.ok(
    pythonWindows.some((window) =>
      /(?:不要|任意|optional|not required|no longer required|必須ではありません|必須ではない)/i.test(window)
    ),
    "README must state that general use does not require Python"
  );
  assert.ok(
    pythonWindows.some((window) =>
      /oci_vault/.test(window) &&
      /3\.8(?:\+|以上)/.test(window) &&
      /(?:only|solely|exclusiv|のみ|だけ|限定)/i.test(window)
    ),
    "README must state that Python 3.8+ is required only for oci_vault"
  );

  assert.equal(CLI_MCP_TOOLS.length, 21);
  for (const [mcpTool, cliCommand] of CLI_MCP_TOOLS) {
    assert.ok(readme.includes(mcpTool), `README must document MCP tool ${mcpTool}`);
    assert.ok(readme.includes(cliCommand), `README must document CLI command ${cliCommand}`);
  }
});
