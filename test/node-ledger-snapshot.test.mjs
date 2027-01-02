import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commitCourseSnapshot, readCourseSnapshot } from "../src/core/course-snapshots.mjs";
import { withFileLock, withFileLockSync } from "../src/core/file-lock.mjs";
import { commitLedgerTransaction } from "../src/core/ledger-commit.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { REPO_CONFIG_DIR } from "../src/core/path-guard.mjs";
import { buildResolvedItem } from "../src/core/schema.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";

const FILE_LOCK_MODULE_URL = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/core/file-lock.mjs")
).href;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function makeTmpDir(t, prefix = "uf-node-ledger-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeArchiveMemberName(targetBytes) {
  assert.ok(Number.isInteger(targetBytes) && targetBytes > 0);
  const segments = [];
  let remaining = targetBytes;
  while (remaining > 0) {
    const separator = segments.length > 0 ? 1 : 0;
    const avail = remaining - separator;
    let take = Math.min(180, avail);
    if (avail - take === 1) take -= 1;
    assert.ok(take > 0, `cannot build member name of ${targetBytes} bytes`);
    segments.push("a".repeat(take));
    remaining -= separator + take;
  }
  const name = segments.join("/");
  assert.equal(Buffer.byteLength(name, "utf8"), targetBytes);
  return name;
}

function makeArchiveMemberNameWithShortBasename(targetBytes) {
  const dirBytes = targetBytes - "/f.txt".length;
  assert.ok(dirBytes > 0);
  return `${makeArchiveMemberName(dirBytes)}/f.txt`;
}

function uniqueConfigSentinel(label) {
  return path.join(
    REPO_CONFIG_DIR,
    `.node-ledger-${label}-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`
  );
}

test("withFileLockSync and withFileLock serialize access, use private lock metadata, and clean up", async (t) => {
  const dir = makeTmpDir(t);
  const target = path.join(dir, "nested", "state.json");
  let observedOwner = null;
  assert.equal(
    withFileLockSync(target, () => {
      const lockPath = `${target}.lock`;
      observedOwner = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      assert.equal(observedOwner.pid, process.pid);
      assert.equal(typeof observedOwner.nonce, "string");
      assert.ok(observedOwner.nonce.length >= 16);
      assert.ok(Number.isFinite(observedOwner.created_at));
      assert.equal(fs.lstatSync(lockPath).mode & 0o777, 0o600);
      return "sync-result";
    }),
    "sync-result"
  );
  assert.equal(fs.existsSync(`${target}.lock`), false);
  assert.deepEqual(
    fs.readdirSync(path.dirname(target)).filter((name) => name.includes("locktmp") || name.endsWith(".lock")),
    []
  );

  let active = 0;
  let maxActive = 0;
  const order = [];
  const job = (label) =>
    withFileLock(target, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`${label}-in`);
      await new Promise((resolve) => setTimeout(resolve, 25));
      order.push(`${label}-out`);
      active -= 1;
      return label;
    });
  assert.deepEqual(await Promise.all([job("a"), job("b")]), ["a", "b"]);
  assert.equal(maxActive, 1);
  assert.ok(
    order.join(",") === "a-in,a-out,b-in,b-out" || order.join(",") === "b-in,b-out,a-in,a-out",
    `unexpected serialization order: ${order.join(",")}`
  );
  assert.equal(fs.existsSync(`${target}.lock`), false);
});

test("withFileLockSync contends across processes and times out while preserving live locks", async (t) => {
  const dir = makeTmpDir(t);
  const target = path.join(dir, "cross-process.json");
  const childCode = `
    import { withFileLockSync } from ${JSON.stringify(FILE_LOCK_MODULE_URL)};
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    withFileLockSync(process.argv[1], () => {
      process.stdout.write("LOCKED\\n");
      Atomics.wait(sleep, 0, 0, 220);
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, target], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      if (buffer.includes("LOCKED")) resolve();
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (!buffer.includes("LOCKED")) reject(new Error(`child exited before locking (${code})`));
    });
  });
  const started = Date.now();
  try {
    assert.equal(withFileLockSync(target, () => "parent", { timeoutMs: 3000 }), "parent");
    assert.ok(Date.now() - started >= 100, "parent should wait for the child lock");
  } finally {
    child.kill();
    await new Promise((resolve) => child.once("close", resolve));
  }

  const liveTarget = path.join(dir, "live.json");
  const liveLock = `${liveTarget}.lock`;
  const liveLockPayload = JSON.stringify({
    pid: process.pid,
    nonce: "still-live-nonce",
    created_at: Date.now(),
  });
  fs.writeFileSync(liveLock, liveLockPayload, { mode: 0o600 });
  assert.throws(
    () => withFileLockSync(liveTarget, () => "never", { timeoutMs: 60 }),
    (err) => err.code === "CONFIG_LOCKED" && /lock/i.test(err.message) && err.details?.reason === "lock_timeout"
  );
  assert.equal(fs.readFileSync(liveLock, "utf8"), liveLockPayload);
  await assert.rejects(
    () => withFileLock(liveTarget, () => "never", { timeoutMs: 60 }),
    (err) => err.code === "CONFIG_LOCKED" && err.details?.reason === "lock_timeout"
  );
  assert.equal(fs.readFileSync(liveLock, "utf8"), liveLockPayload);
});

test("withFileLockSync rejects repository config paths, symlink lock files, and non-regular locks", async (t) => {
  const dir = makeTmpDir(t);
  const configTarget = uniqueConfigSentinel("lock-target");
  const configLock = `${configTarget}.lock`;
  t.after(() => {
    for (const candidate of [configTarget, configLock]) {
      try {
        fs.rmSync(candidate, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
  });
  assert.throws(
    () => withFileLockSync(configTarget, () => "never"),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED/.test(err.message)
  );
  assert.equal(fs.existsSync(configTarget), false);
  assert.equal(fs.existsSync(configLock), false);
  await assert.rejects(
    () => withFileLock(configTarget, () => "never"),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED/.test(err.message)
  );

  const target = path.join(dir, "external.json");
  const lockPath = `${target}.lock`;
  const configSentinel = uniqueConfigSentinel("lock-symlink");
  t.after(() => {
    try {
      fs.rmSync(configSentinel, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
  });
  fs.symlinkSync(configSentinel, lockPath);
  assert.throws(
    () => withFileLockSync(target, () => "never"),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED/.test(err.message)
  );
  assert.equal(fs.existsSync(configSentinel), false);
  fs.unlinkSync(lockPath);

  const externalTarget = path.join(dir, "other.json");
  fs.writeFileSync(externalTarget, "EXTERNAL");
  fs.symlinkSync(externalTarget, lockPath);
  assert.throws(
    () => withFileLockSync(target, () => "never"),
    (err) => err.code === "INVALID_ARGUMENT" && /symlink lock file path/i.test(err.message)
  );
  assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(externalTarget, "utf8"), "EXTERNAL");
  fs.unlinkSync(lockPath);

  fs.mkdirSync(lockPath);
  assert.throws(
    () => withFileLockSync(target, () => "never"),
    (err) => err.code === "INVALID_ARGUMENT" && /non-regular lock file path/i.test(err.message)
  );
  assert.equal(fs.lstatSync(lockPath).isDirectory(), true);
  fs.rmdirSync(lockPath);
});

test("withFileLockSync reclaims legacy, dead-PID, and stale corrupt locks but never EPERM-visible PIDs", (t) => {
  const root = makeTmpDir(t, "uf-node-ledger-lock-");
  {
    const target = path.join(root, "state.json");
    const lockPath = `${target}.lock`;

    // Legacy zero-byte lock file created by the old fcntl.flock helper.
    fs.writeFileSync(lockPath, "", { mode: 0o600 });
    let ownerDuringLock = null;
    assert.equal(
      withFileLockSync(target, () => {
        ownerDuringLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        return "recovered-empty";
      }),
      "recovered-empty"
    );
    assert.equal(ownerDuringLock.pid, process.pid);
    assert.equal(fs.existsSync(lockPath), false);

    // Dead PID lock (ESRCH) is reclaimed immediately.
    const exitedChild = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(Number.isInteger(exitedChild.pid) && exitedChild.pid > 0);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: exitedChild.pid, nonce: "dead-pid-nonce", created_at: Date.now() })
    );
    assert.equal(withFileLockSync(target, () => "recovered-dead", { timeoutMs: 500 }), "recovered-dead");
    assert.equal(fs.existsSync(lockPath), false);

    // Invalid PID with stale created_at is reclaimed; recent invalid PID is not.
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: "invalid", nonce: "old-invalid-pid", created_at: Date.now() - 60_000 })
    );
    assert.equal(withFileLockSync(target, () => "recovered-invalid", { timeoutMs: 500, staleMs: 1000 }), "recovered-invalid");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: "invalid", nonce: "recent-invalid-pid", created_at: Date.now() })
    );
    assert.throws(
      () => withFileLockSync(target, () => "never", { timeoutMs: 60, staleMs: 60_000 }),
      (err) => err.code === "CONFIG_LOCKED"
    );
    fs.unlinkSync(lockPath);

    // EPERM from kill(pid, 0) means alive: never reclaim (F-G0-03).
    const epermPid = 424242;
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: epermPid, nonce: "eperm-alive", created_at: Date.now() - 120_000 })
    );
    const realKill = process.kill;
    process.kill = (pid, signal) => {
      if (pid === epermPid && signal === 0) {
        const err = new Error("EPERM: operation not permitted");
        err.code = "EPERM";
        throw err;
      }
      return realKill.call(process, pid, signal);
    };
    try {
      assert.throws(
        () => withFileLockSync(target, () => "never", { timeoutMs: 80, staleMs: 10 }),
        (err) => err.code === "CONFIG_LOCKED"
      );
    } finally {
      process.kill = realKill;
    }
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).nonce, "eperm-alive");
    fs.unlinkSync(lockPath);

    // Corrupt non-empty lock: fresh waits then times out; stale is reclaimed.
    fs.writeFileSync(lockPath, "not-json-lock-payload");
    assert.throws(
      () => withFileLockSync(target, () => "never", { timeoutMs: 60, staleMs: 5000 }),
      (err) => err.code === "CONFIG_LOCKED" && /lock/i.test(err.message)
    );
    assert.equal(fs.readFileSync(lockPath, "utf8"), "not-json-lock-payload");
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, old, old);
    assert.equal(withFileLockSync(target, () => "recovered-corrupt", { timeoutMs: 500, staleMs: 1000 }), "recovered-corrupt");
    assert.equal(fs.existsSync(lockPath), false);

    // Release verifies the nonce and preserves a replacement owner's lock.
    const replacement = { pid: process.pid, nonce: "replacement-owner", created_at: Date.now() };
    assert.equal(
      withFileLockSync(target, () => {
        fs.unlinkSync(lockPath);
        fs.writeFileSync(lockPath, JSON.stringify(replacement));
        return "done";
      }),
      "done"
    );
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).nonce, "replacement-owner");
  }
});

test("commitCourseSnapshot commits atomically without Python and enforces revision and config guards", async (t) => {
  const dir = makeTmpDir(t);
  const file = path.join(dir, "snapshots", "site-abc.json");
  const snapshot = (revision, checkedAt = "2027-01-01T00:00:00.000Z") => ({
    version: 1,
    revision,
    checked_at: checkedAt,
    items: { "site:C1023:1": { title: "教材", available: true, first_seen_at: checkedAt } },
  });

  assert.equal(
    await commitCourseSnapshot(file, snapshot(1), { pythonBin: "/nonexistent/uf-python" }),
    true
  );
  const written = fs.readFileSync(file, "utf8");
  assert.ok(written.endsWith("\n"));
  assert.deepEqual(JSON.parse(written), snapshot(1));
  assert.equal(fs.existsSync(`${file}.lock`), false);
  assert.deepEqual(
    fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".lock") || name.includes(".tmp")),
    []
  );

  assert.equal(await commitCourseSnapshot(file, snapshot(2)), true);
  assert.equal(await commitCourseSnapshot(file, snapshot(1)), false);
  assert.equal(await commitCourseSnapshot(file, snapshot(4)), false);
  assert.equal((await readCourseSnapshot(file)).revision, 2);

  // Concurrent commits for the same next revision serialize: exactly one wins.
  const race = await Promise.all([
    commitCourseSnapshot(file, snapshot(3, "2027-01-03T00:00:00.000Z")),
    commitCourseSnapshot(file, snapshot(3, "2027-01-04T00:00:00.000Z")),
  ]);
  assert.deepEqual(race.sort(), [false, true]);
  assert.equal((await readCourseSnapshot(file)).revision, 3);

  // Atomic temp file lives beside the target with private permissions before rename.
  const renameCalls = [];
  const realRenameSync = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === file) {
      const stat = fs.statSync(from);
      renameCalls.push({
        from: String(from),
        to: String(to),
        dir: path.dirname(String(from)),
        mode: stat.mode & 0o777,
      });
    }
    return realRenameSync(from, to);
  };
  try {
    assert.equal(await commitCourseSnapshot(file, snapshot(4)), true);
  } finally {
    fs.renameSync = realRenameSync;
  }
  assert.equal(renameCalls.length, 1);
  assert.equal(renameCalls[0].dir, path.dirname(file));
  assert.equal(renameCalls[0].mode, 0o600);

  // Corrupt JSON and non-object existing snapshots are sanitized errors without paths.
  for (const [label, corrupt] of [["syntax", "{broken"], ["array", "[]"], ["null", "null"]]) {
    const badFile = path.join(dir, `corrupt-${label}.json`);
    fs.writeFileSync(badFile, corrupt);
    await assert.rejects(
      () => commitCourseSnapshot(badFile, snapshot(1), { pythonBin: "/nonexistent" }),
      (err) => {
        const json = JSON.stringify(err.toJSON());
        return (
          err.code === "SNAPSHOT_WRITE_ERROR" &&
          err.details?.reason === "corrupt_snapshot" &&
          !json.includes(badFile) &&
          !json.includes(dir)
        );
      }
    );
    assert.equal(fs.readFileSync(badFile, "utf8"), corrupt);
    assert.equal(fs.existsSync(`${badFile}.lock`), false);
  }

  // Repository config/ protection (including lock symlink into config/).
  const configFile = uniqueConfigSentinel("snapshot.json");
  t.after(() => {
    for (const candidate of [configFile, `${configFile}.lock`]) {
      try {
        fs.rmSync(candidate, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
  });
  await assert.rejects(
    () => commitCourseSnapshot(configFile, snapshot(1)),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED/.test(err.message)
  );
  assert.equal(fs.existsSync(configFile), false);
  assert.equal(fs.existsSync(`${configFile}.lock`), false);

  const external = path.join(dir, "external.json");
  const configSentinel = uniqueConfigSentinel("snapshot-sentinel");
  t.after(() => {
    try {
      fs.rmSync(configSentinel, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
  });
  fs.symlinkSync(configSentinel, `${external}.lock`);
  await assert.rejects(
    () => commitCourseSnapshot(external, snapshot(1)),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED/.test(err.message)
  );
  assert.equal(fs.existsSync(configSentinel), false);
  assert.equal(fs.existsSync(external), false);
});

test("saveLedger commits through Node, enforces conflicts and base_dir, and replays pending journals", async (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  const courseDir = path.join(base, "模擬実習3");
  fs.mkdirSync(base, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");
  const staged = path.join(dir, "note.txt");
  fs.writeFileSync(staged, "hello-node-ledger");
  const digest = sha256("hello-node-ledger");

  const ledger = loadLedger(manifestPath, { env: {} });
  recordFetchedItem(ledger, {
    item_id: "md:501:node00000001",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "配布資料",
    resolved_type: "single_file",
    artifacts: [{ name: "note.txt", url: "https://example.test/note.txt", sha256: digest, size: 17, mime: "text/plain" }],
  });
  assert.equal(
    saveLedger(
      ledger,
      { root: base, dest: courseDir, inputs: { "md:501:node00000001": [staged] } },
      { pythonBin: "/nonexistent/uf-python" }
    ),
    manifestPath
  );
  assert.equal(fs.readFileSync(path.join(courseDir, "note.txt"), "utf8"), "hello-node-ledger");
  const firstManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(firstManifest.entries["md:501:node00000001"].artifacts[0].path, path.join(courseDir, "note.txt"));
  assert.equal(fs.existsSync(`${manifestPath}.pending`), false);
  assert.equal(fs.existsSync(`${manifestPath}.lock`), false);

  // Direct commitLedgerTransaction call with no inputs publishes entry metadata.
  const directManifest = path.join(dir, "direct.json");
  const directEntries = {
    "site:C1:direct": {
      item_id: "site:C1:direct",
      artifacts: [{ name: "x.txt", path: path.join(base, "x.txt"), sha256: sha256("x"), size: 1, url: "" }],
    },
  };
  const returned = commitLedgerTransaction(directManifest, {
    root: base,
    entries: directEntries,
    previous: { "site:C1:direct": null },
    updated_at: "2027-01-01T00:00:00.000Z",
  });
  assert.deepEqual(returned, directEntries);
  assert.deepEqual(JSON.parse(fs.readFileSync(directManifest, "utf8")).entries, directEntries);

  // Optimistic lock conflict.
  const staleLedger = loadLedger(manifestPath, { env: {} });
  recordFetchedItem(staleLedger, {
    item_id: "md:501:node00000001",
    source: "moodle",
    title: "更新後",
    resolved_type: "single_file",
    artifacts: [{ name: "note.txt", url: "", sha256: digest, size: 17, mime: "text/plain" }],
  });
  const externallyUpdated = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  externallyUpdated.entries["md:501:node00000001"].title = "別プロセス更新";
  fs.writeFileSync(manifestPath, `${JSON.stringify(externallyUpdated, null, 2)}\n`);
  assert.throws(
    () => saveLedger(staleLedger, { root: base }),
    (err) =>
      err.code === "LEDGER_CONFLICT" &&
      err.message === "Another fetch updated this item. Retry with the current ledger."
  );
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf8")).entries["md:501:node00000001"].title, "別プロセス更新");

  // BASE_DIR_MISMATCH against recorded base_dir and recorded artifact paths.
  const otherBase = path.join(dir, "other-base");
  fs.mkdirSync(otherBase, { recursive: true });
  const mismatchLedger = loadLedger(manifestPath, { env: {} });
  recordFetchedItem(mismatchLedger, {
    item_id: "md:501:node00000002",
    source: "moodle",
    title: "別ベース",
    artifacts: [],
  });
  assert.throws(
    () => saveLedger(mismatchLedger, { root: otherBase }),
    (err) =>
      err.code === "BASE_DIR_MISMATCH" &&
      err.message === "Resolved base_dir does not match recorded manifest artifact path."
  );
  const wrongArtifactManifest = path.join(dir, "wrong-artifact.json");
  fs.writeFileSync(
    wrongArtifactManifest,
    JSON.stringify({
      version: 1,
      base_dir: base,
      entries: {
        "md:501:wrong": {
          item_id: "md:501:wrong",
          artifacts: [{ name: "x.txt", path: path.join(otherBase, "x.txt"), sha256: sha256("x"), size: 1 }],
        },
      },
    })
  );
  assert.throws(
    () => commitLedgerTransaction(wrongArtifactManifest, { root: base, entries: {}, previous: {}, updated_at: "now" }),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );

  // Pending journal replay publishes staged files and manifest entries together.
  const replayDir = path.join(dir, "replay");
  const replayBase = path.join(replayDir, "base");
  fs.mkdirSync(replayBase, { recursive: true });
  const replayManifest = path.join(replayDir, "manifest.json");
  const replayPending = `${replayManifest}.pending`;
  const replayFile = path.join(replayBase, "Course", "replayed.txt");
  fs.mkdirSync(replayPending, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(replayPending, "0"), "replayed-bytes");
  fs.writeFileSync(
    path.join(replayPending, "transaction.json"),
    JSON.stringify({
      root: replayBase,
      dest: path.join(replayBase, "Course"),
      updated_at: "2027-01-01T00:00:00.000Z",
      entries: {
        "site:C1:replay": {
          item_id: "site:C1:replay",
          artifacts: [{ name: "replayed.txt", path: replayFile, sha256: sha256("replayed-bytes"), size: 14 }],
        },
      },
      files: [{ src: "0", dest: replayFile, sha256: sha256("replayed-bytes") }],
    })
  );
  saveLedger(loadLedger(replayManifest, { env: {} }), { root: replayBase });
  assert.equal(fs.readFileSync(replayFile, "utf8"), "replayed-bytes");
  assert.equal(fs.existsSync(replayPending), false);
  const replayDoc = JSON.parse(fs.readFileSync(replayManifest, "utf8"));
  assert.equal(replayDoc.entries["site:C1:replay"].artifacts[0].path, replayFile);

  // Pending replay with mismatched root keeps the journal and sanitizes the error.
  const mismatchRootPending = `${replayManifest}.pending`;
  fs.mkdirSync(mismatchRootPending, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(mismatchRootPending, "transaction.json"),
    JSON.stringify({
      root: replayBase,
      updated_at: "2027-01-01T00:00:00.000Z",
      entries: {},
      files: [],
    })
  );
  const expectedRoot = path.join(replayDir, "expected-base");
  fs.mkdirSync(expectedRoot, { recursive: true });
  assert.throws(
    () => commitLedgerTransaction(replayManifest, { root: expectedRoot, entries: {}, previous: {}, updated_at: "now" }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.stderr === "Pending journal root does not match expected base_dir" &&
        err.details?.pending_exists === true &&
        !("pending_path" in (err.details || {})) &&
        !json.includes(replayManifest) &&
        !json.includes(replayBase) &&
        !json.includes(expectedRoot)
      );
    }
  );
  assert.equal(fs.existsSync(mismatchRootPending), true);
  assert.equal(fs.existsSync(path.join(mismatchRootPending, "transaction.json")), true);
});

test("commitLedgerTransaction enforces PATH_MAX (final and temp reserve) and NAME_MAX_BYTES=255", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { recursive: true });
  const staged = path.join(dir, "payload.bin");
  fs.writeFileSync(staged, "payload");
  const digest = sha256("payload");
  const platformPathMax = process.platform === "darwin" ? 1024 : 4096;
  const limit = Math.min(4000, platformPathMax - 64);

  const buildDelta = (manifestName, artifact) => ({
    root: base,
    dest: path.join(base, "Course"),
    updated_at: "2027-01-01T00:00:00.000Z",
    previous: { "md:501:path1": null },
    inputs: { "md:501:path1": [staged] },
    entries: {
      "md:501:path1": {
        item_id: "md:501:path1",
        artifacts: [artifact],
      },
    },
  });

  // finalBytes exceeds platform PATH_MAX/safe cap.
  {
    const dest = path.join(base, "Course");
    const prefix = `${path.join(dest, "bundle")}/`;
    const desiredFinalBytes = platformPathMax + 64;
    const memberName = makeArchiveMemberName(desiredFinalBytes - Buffer.byteLength(prefix));
    const manifest = path.join(dir, "pathmax-final.json");
    assert.throws(
      () =>
        commitLedgerTransaction(
          manifest,
          buildDelta(manifest, {
            name: "bundle.zip",
            sha256: digest,
            size: 7,
            path: "",
            extracted_files: [{ name: memberName, path: staged, sha256: digest, size: 7 }],
          })
        ),
      (err) => {
        const json = JSON.stringify(err.toJSON());
        return (
          err.code === "LEDGER_COMMIT_ERROR" &&
          err.details?.stderr === "path length limit exceeded" &&
          err.details?.pending_exists === false &&
          /path length/i.test(err.message) &&
          !json.includes(base) &&
          !json.includes(manifest)
        );
      }
    );
    assert.equal(fs.existsSync(`${manifest}.pending`), false);
    assert.equal(fs.existsSync(path.join(dest, "bundle")), false);
  }

  // finalBytes fits within limit, but the temp-file name reserve (parent + 1 + 32) does not.
  {
    const dest = path.join(base, "Course");
    const prefix = `${path.join(dest, "bundle")}/`;
    const desiredFinalBytes = limit - 10;
    const memberName = makeArchiveMemberNameWithShortBasename(desiredFinalBytes - Buffer.byteLength(prefix));
    const manifest = path.join(dir, "pathmax-tmp.json");
    assert.ok(Buffer.byteLength(prefix + memberName) <= limit);
    assert.ok(Buffer.byteLength(prefix + memberName) < platformPathMax);
    assert.throws(
      () =>
        commitLedgerTransaction(
          manifest,
          buildDelta(manifest, {
            name: "bundle.zip",
            sha256: digest,
            size: 7,
            path: "",
            extracted_files: [{ name: memberName, path: staged, sha256: digest, size: 7 }],
          })
        ),
      (err) =>
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.stderr === "path length limit exceeded" &&
        err.details?.pending_exists === false
    );
    assert.equal(fs.existsSync(`${manifest}.pending`), false);
  }

  // NAME_MAX_BYTES = 255 rejects oversized UTF-8 names without leaving .pending.
  {
    const manifest = path.join(dir, "name-max-reject.json");
    const overName = `${"あ".repeat(90)}.md`;
    assert.ok(Buffer.byteLength(overName, "utf8") > 255);
    assert.throws(
      () =>
        commitLedgerTransaction(
          manifest,
          buildDelta(manifest, { name: overName, sha256: digest, size: 7, path: "" })
        ),
      (err) => {
        const json = JSON.stringify(err.toJSON());
        return (
          err.code === "LEDGER_COMMIT_ERROR" &&
          /255 UTF-8 bytes/.test(err.details?.stderr || "") &&
          err.details?.pending_exists === false &&
          !json.includes(base) &&
          !json.includes(manifest)
        );
      }
    );
    assert.equal(fs.existsSync(`${manifest}.pending`), false);
    assert.equal(fs.existsSync(path.join(base, "Course")), false);
  }

  // A name of exactly 255 UTF-8 bytes is accepted.
  {
    const manifest = path.join(dir, "name-max-ok.json");
    const exactName = `${"a".repeat(251)}.txt`;
    assert.equal(Buffer.byteLength(exactName, "utf8"), 255);
    const delta = buildDelta(manifest, { name: exactName, sha256: digest, size: 7, path: "" });
    delta.previous = { "md:501:path1": null };
    commitLedgerTransaction(manifest, delta);
    assert.equal(fs.readFileSync(path.join(base, "Course", exactName), "utf8"), "payload");
  }
});

test("commitLedgerTransaction resolves duplicate names, avoids extraction folders, and scrubs legacy URL secrets", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  const courseDir = path.join(base, "Course");
  fs.mkdirSync(base, { recursive: true });
  const fileA = path.join(dir, "a.bin");
  const fileB = path.join(dir, "b.bin");
  fs.writeFileSync(fileA, "content-A");
  fs.writeFileSync(fileB, "content-B");
  const hashA = sha256("content-A");
  const hashB = sha256("content-B");
  const manifest = path.join(dir, "collision.json");
  const returned = commitLedgerTransaction(manifest, {
    root: base,
    dest: courseDir,
    updated_at: "2027-01-01T00:00:00.000Z",
    previous: { item: null },
    inputs: { item: [fileA, fileB] },
    entries: {
      item: {
        item_id: "item",
        artifacts: [
          { name: "handout.txt", sha256: hashA, size: 9, path: "" },
          { name: "handout.txt", sha256: hashB, size: 9, path: "" },
        ],
      },
    },
  });
  const [first, second] = returned.item.artifacts;
  assert.equal(first.name, "handout.txt");
  assert.equal(second.name, `handout_${hashB.slice(0, 8)}.txt`);
  assert.equal(fs.readFileSync(path.join(courseDir, "handout.txt"), "utf8"), "content-A");
  assert.equal(fs.readFileSync(path.join(courseDir, second.name), "utf8"), "content-B");

  // Existing files: identical content is adopted, different content gets a suffixed name.
  const existingSame = path.join(courseDir, "same.txt");
  fs.writeFileSync(existingSame, "same-bytes");
  const existingDifferent = path.join(courseDir, "diff.txt");
  fs.writeFileSync(existingDifferent, "old-bytes");
  const fileSame = path.join(dir, "same.src");
  const fileDiff = path.join(dir, "diff.src");
  fs.writeFileSync(fileSame, "same-bytes");
  fs.writeFileSync(fileDiff, "new-bytes");
  const sameHash = sha256("same-bytes");
  assert.equal(
    (() => {
      commitLedgerTransaction(manifest, {
        root: base,
        dest: courseDir,
        updated_at: "2027-01-01T00:00:01.000Z",
        previous: { "item2": null },
        inputs: { item2: [fileSame, fileDiff] },
        entries: {
          item2: {
            item_id: "item2",
            artifacts: [
              { name: "same.txt", sha256: sameHash, size: 10, path: "" },
              { name: "diff.txt", sha256: sha256("new-bytes"), size: 9, path: "" },
            ],
          },
        },
      });
      return true;
    })(),
    true
  );
  assert.equal(fs.readFileSync(existingSame, "utf8"), "same-bytes");
  assert.equal(fs.readFileSync(existingDifferent, "utf8"), "old-bytes");
  assert.equal(
    fs.existsSync(path.join(courseDir, `diff_${sha256("new-bytes").slice(0, 8)}.txt`)),
    true
  );

  // Pre-existing extraction directory is never adopted; a random suffixed folder is used.
  const existingFolder = path.join(courseDir, "bundle");
  fs.mkdirSync(existingFolder, { recursive: true });
  fs.writeFileSync(path.join(existingFolder, "unrelated.txt"), "KEEP");
  const stagedZip = path.join(dir, "bundle.zip");
  fs.writeFileSync(stagedZip, "ZIP-BYTES");
  const memberSrc = path.join(dir, "member.txt");
  fs.writeFileSync(memberSrc, "MEMBER");
  const zipHash = sha256("ZIP-BYTES");
  const memberHash = sha256("MEMBER");
  const returnedExtract = commitLedgerTransaction(manifest, {
    root: base,
    dest: courseDir,
    updated_at: "2027-01-01T00:00:02.000Z",
    previous: { extract: null },
    inputs: { extract: [stagedZip] },
    entries: {
      extract: {
        item_id: "extract",
        artifacts: [
          {
            name: "bundle.zip",
            sha256: zipHash,
            size: 9,
            path: "",
            extracted_files: [{ name: "member.txt", path: memberSrc, sha256: memberHash, size: 6 }],
          },
        ],
      },
    },
  });
  const extractedFolder = path.dirname(returnedExtract.extract.artifacts[0].extracted_files[0].path);
  assert.notEqual(extractedFolder, existingFolder);
  assert.match(path.basename(extractedFolder), /^bundle-[0-9a-f]{12}$/);
  assert.equal(fs.readFileSync(path.join(existingFolder, "unrelated.txt"), "utf8"), "KEEP");
  assert.deepEqual(fs.readdirSync(existingFolder), ["unrelated.txt"]);
  assert.equal(fs.readFileSync(path.join(extractedFolder, "member.txt"), "utf8"), "MEMBER");

  // Legacy URL scrub removes volatile query parameters case-insensitively.
  const scrubManifest = path.join(dir, "scrub.json");
  commitLedgerTransaction(scrubManifest, {
    updated_at: "2027-01-01T00:00:03.000Z",
    previous: { url: null },
    entries: {
      url: {
        item_id: "url",
        artifacts: [
          {
            name: "x.pdf",
            path: path.join(base, "x.pdf"),
            sha256: sha256("x"),
            size: 1,
            url: "https://example.test/doc?acs_=SECRET1&sesskey=SECRET2&ToKeN=SECRET3&SID=SECRET4&phpsessid=SECRET5&keep=yes&q=hello+world#frag",
          },
          {
            name: "y.pdf",
            path: path.join(base, "y.pdf"),
            sha256: sha256("y"),
            size: 1,
            url: "https://example.test/only?token=SECRET6",
          },
        ],
      },
    },
  });
  const scrubbedText = fs.readFileSync(scrubManifest, "utf8");
  for (const secret of ["SECRET1", "SECRET2", "SECRET3", "SECRET4", "SECRET5", "SECRET6"]) {
    assert.equal(scrubbedText.includes(secret), false, `${secret} must be removed from manifest`);
  }
  const scrubbed = JSON.parse(scrubbedText).entries.url.artifacts;
  assert.equal(scrubbed[0].url, "https://example.test/doc?keep=yes&q=hello+world#frag");
  assert.equal(scrubbed[1].url, "https://example.test/only");
});

test("commitLedgerTransaction blocks repository config paths everywhere and rejects symlinked destinations", async (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { recursive: true });
  const manifest = path.join(dir, "manifest.json");
  const protectedPath = uniqueConfigSentinel("ledger-protected");
  t.after(() => {
    for (const candidate of [protectedPath, `${protectedPath}.lock`]) {
      try {
        fs.rmSync(candidate, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
  });

  // target/lock inside config/
  assert.throws(
    () => commitLedgerTransaction(protectedPath, { entries: {}, previous: {}, updated_at: "now" }),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED/.test(err.message)
  );
  assert.equal(fs.existsSync(protectedPath), false);
  assert.equal(fs.existsSync(`${protectedPath}.lock`), false);

  // delta.root, delta.dest, and entry metadata inside config/
  for (const delta of [
    { root: protectedPath, entries: {}, previous: {}, updated_at: "now" },
    { dest: protectedPath, entries: {}, previous: {}, updated_at: "now" },
    {
      entries: {
        item: { artifacts: [{ name: "x", path: protectedPath, sha256: sha256("x"), size: 1 }] },
      },
      previous: {},
      updated_at: "now",
    },
    {
      root: base,
      entries: {
        item: {
          artifacts: [{ name: "x", sha256: sha256("x"), size: 1, extracted_files: [{ name: "y", local_path: path.join(protectedPath, "y") }] }],
        },
      },
      previous: {},
      updated_at: "now",
    },
  ]) {
    assert.throws(
      () => commitLedgerTransaction(manifest, delta),
      (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED/.test(err.message)
    );
  }
  assert.equal(fs.existsSync(manifest), false);

  // Pending journal file destination inside config/ is rejected and left untouched.
  const pendingManifest = path.join(dir, "pending-config.json");
  const pendingDir = `${pendingManifest}.pending`;
  fs.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
  const staged = path.join(pendingDir, "0");
  fs.writeFileSync(staged, "STAGED");
  fs.writeFileSync(
    path.join(pendingDir, "transaction.json"),
    JSON.stringify({
      root: base,
      dest: path.join(base, "Course"),
      updated_at: "now",
      entries: {},
      files: [{ src: "0", dest: protectedPath, sha256: sha256("STAGED") }],
    })
  );
  assert.throws(
    () => commitLedgerTransaction(pendingManifest, { root: base, entries: {}, previous: {}, updated_at: "now" }),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED/.test(err.message)
  );
  assert.equal(fs.existsSync(protectedPath), false);
  assert.equal(fs.existsSync(pendingManifest), false);
  assert.equal(fs.existsSync(path.join(pendingDir, "transaction.json")), true);

  // Symlinked destination parent beneath base_dir is rejected.
  const symlinkManifest = path.join(dir, "symlink-dest.json");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside, { recursive: true });
  const linkedCourse = path.join(base, "LinkedCourse");
  fs.symlinkSync(outside, linkedCourse);
  const stagedFile = path.join(dir, "staged.txt");
  fs.writeFileSync(stagedFile, "NEW");
  assert.throws(
    () =>
      commitLedgerTransaction(symlinkManifest, {
        root: base,
        dest: linkedCourse,
        updated_at: "now",
        previous: { item: null },
        inputs: { item: [stagedFile] },
        entries: { item: { item_id: "item", artifacts: [{ name: "a.txt", sha256: sha256("NEW"), size: 3, path: "" }] } },
      }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.stderr === "Linked path beneath destination root" &&
        err.details?.pending_exists === false &&
        !json.includes(base) &&
        !json.includes(manifest)
      );
    }
  );
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.lstatSync(linkedCourse).isSymbolicLink(), true);

  // Existing artifact symlink is never followed or trusted as matching bytes.
  const courseDir = path.join(base, "Course");
  fs.mkdirSync(courseDir, { recursive: true });
  const outsideFile = path.join(outside, "secret.txt");
  fs.writeFileSync(outsideFile, "OUTSIDE-SECRET");
  const artifactLink = path.join(courseDir, "lecture.txt");
  fs.symlinkSync(outsideFile, artifactLink);
  const incoming = path.join(dir, "incoming.txt");
  fs.writeFileSync(incoming, "INCOMING");
  const linkManifest = path.join(dir, "artifact-link.json");
  const result = commitLedgerTransaction(linkManifest, {
    root: base,
    dest: courseDir,
    updated_at: "now",
    previous: { item: null },
    inputs: { item: [incoming] },
    entries: {
      item: {
        item_id: "item",
        artifacts: [{ name: "lecture.txt", sha256: sha256("INCOMING"), size: 8, path: "" }],
      },
    },
  });
  assert.equal(result.item.artifacts[0].name, `lecture_${sha256("INCOMING").slice(0, 8)}.txt`);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "OUTSIDE-SECRET");
  assert.equal(fs.lstatSync(artifactLink).isSymbolicLink(), true);
});

test("commitLedgerTransaction preserves .pending on permission errors without leaking local paths", (t) => {
  const dir = makeTmpDir(t);
  const manifest = path.join(dir, "manifest.json");
  const pendingPath = `${manifest}.pending`;
  const readOnlyBase = path.join(dir, "readonly-base");
  fs.mkdirSync(readOnlyBase, { mode: 0o555 });
  t.after(() => {
    try {
      fs.chmodSync(readOnlyBase, 0o755);
    } catch {
      // Ignore cleanup failure.
    }
  });
  const staged = path.join(dir, "staged.txt");
  fs.writeFileSync(staged, "hello");
  const digest = sha256("hello");
  const delta = {
    root: readOnlyBase,
    dest: path.join(readOnlyBase, "Course"),
    updated_at: "now",
    previous: { item: null },
    inputs: { item: [staged] },
    entries: {
      item: {
        item_id: "item",
        artifacts: [{ name: "a.txt", url: "", sha256: digest, size: 5, path: "" }],
      },
    },
  };
  assert.throws(
    () => commitLedgerTransaction(manifest, delta),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.stderr === "Permission denied" &&
        err.details?.pending_exists === true &&
        !("pending_path" in (err.details || {})) &&
        !json.includes(manifest) &&
        !json.includes(pendingPath) &&
        !json.includes(readOnlyBase) &&
        !json.includes("staged.txt")
      );
    }
  );
  assert.equal(fs.existsSync(pendingPath), true);
  assert.equal(fs.existsSync(path.join(readOnlyBase, "Course")), false);
});

test("commitLedgerTransaction accepts an EEXIST race only when existing bytes match", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  const courseDir = path.join(base, "Course");
  fs.mkdirSync(base, { recursive: true });
  const manifest = path.join(dir, "eexist.json");
  const staged = path.join(dir, "staged.txt");
  fs.writeFileSync(staged, "race-bytes");
  const digest = sha256("race-bytes");
  const finalPath = path.join(courseDir, "a.txt");
  const realLinkSync = fs.linkSync;
  let injected = false;
  fs.linkSync = (from, to) => {
    if (!injected && to === finalPath) {
      injected = true;
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.writeFileSync(finalPath, "race-bytes");
    }
    return realLinkSync(from, to);
  };
  try {
    commitLedgerTransaction(manifest, {
      root: base,
      dest: courseDir,
      updated_at: "now",
      previous: { item: null },
      inputs: { item: [staged] },
      entries: {
        item: {
          item_id: "item",
          artifacts: [{ name: "a.txt", sha256: digest, size: 10, path: "" }],
        },
      },
    });
  } finally {
    fs.linkSync = realLinkSync;
  }
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(finalPath, "utf8"), "race-bytes");
  assert.equal(fs.existsSync(`${manifest}.pending`), false);
  assert.equal(
    JSON.parse(fs.readFileSync(manifest, "utf8")).entries.item.artifacts[0].path,
    finalPath
  );
});

test("commitLedgerTransaction sanitizes known manifest, destination, and unreadable-file errors", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { recursive: true });
  const staged = path.join(dir, "staged.txt");
  fs.writeFileSync(staged, "payload");
  const digest = sha256("payload");

  // Unsupported manifest format.
  const unsupported = path.join(dir, "unsupported.json");
  fs.writeFileSync(unsupported, JSON.stringify({ version: 2, entries: {} }));
  assert.throws(
    () => commitLedgerTransaction(unsupported, { entries: {}, previous: {}, updated_at: "now" }),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      err.details?.stderr === "Unsupported manifest format" &&
      err.details?.pending_exists === false &&
      !JSON.stringify(err.toJSON()).includes(unsupported)
  );
  assert.equal(fs.readFileSync(unsupported, "utf8"), JSON.stringify({ version: 2, entries: {} }));

  // Invalid manifest entry.
  const invalidEntries = path.join(dir, "invalid-entries.json");
  fs.writeFileSync(invalidEntries, JSON.stringify({ version: 1, entries: { bad: 123 } }));
  assert.throws(
    () => commitLedgerTransaction(invalidEntries, { entries: {}, previous: {}, updated_at: "now" }),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      err.details?.stderr === "Invalid manifest entry" &&
      err.details?.pending_exists === false
  );

  // Corrupt manifest JSON is sanitized.
  const corrupt = path.join(dir, "corrupt.json");
  fs.writeFileSync(corrupt, "{broken");
  assert.throws(
    () => commitLedgerTransaction(corrupt, { entries: {}, previous: {}, updated_at: "now" }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return err.code === "LEDGER_COMMIT_ERROR" && !json.includes(corrupt) && !json.includes(dir);
    }
  );
  assert.equal(fs.readFileSync(corrupt, "utf8"), "{broken");

  // Missing destination base_dir is not created.
  const missingBase = path.join(dir, "GoogleDrive-unmounted", "materials");
  const missingManifest = path.join(dir, "missing-base.json");
  assert.throws(
    () =>
      commitLedgerTransaction(missingManifest, {
        root: missingBase,
        dest: path.join(missingBase, "Course"),
        updated_at: "now",
        previous: { item: null },
        inputs: { item: [staged] },
        entries: { item: { item_id: "item", artifacts: [{ name: "a.txt", url: "", sha256: digest, size: 7, path: "" }] } },
      }),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      err.details?.stderr === "Destination base_dir does not exist" &&
      err.details?.pending_exists === false &&
      /Destination base_dir does not exist/i.test(err.message) &&
      !JSON.stringify(err.toJSON()).includes(missingBase)
  );
  assert.equal(fs.existsSync(missingBase), false);
  assert.equal(fs.existsSync(`${missingManifest}.pending`), false);

  // Unreadable existing destination file is reported as Cannot read existing file.
  const unreadableDir = path.join(base, "Unreadable");
  fs.mkdirSync(unreadableDir, { recursive: true });
  const unreadableFile = path.join(unreadableDir, "a.txt");
  fs.writeFileSync(unreadableFile, "old");
  fs.chmodSync(unreadableFile, 0o000);
  t.after(() => {
    try {
      fs.chmodSync(unreadableFile, 0o644);
    } catch {
      // Ignore cleanup failure.
    }
  });
  const unreadableManifest = path.join(dir, "unreadable.json");
  assert.throws(
    () =>
      commitLedgerTransaction(unreadableManifest, {
        root: base,
        dest: unreadableDir,
        updated_at: "now",
        previous: { item: null },
        inputs: { item: [staged] },
        entries: { item: { item_id: "item", artifacts: [{ name: "a.txt", url: "", sha256: digest, size: 7, path: "" }] } },
      }),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      err.details?.stderr === "Cannot read existing file" &&
      err.details?.pending_exists === false
  );
  assert.equal(fs.existsSync(`${unreadableManifest}.pending`), false);
});

test("B-F1: concurrent processes reclaiming a stale dead-PID lock never overlap or disturb a new live lock", { timeout: 30000 }, async (t) => {
  const dir = makeTmpDir(t);
  const target = path.join(dir, "shared.json");
  const lockPath = `${target}.lock`;
  const log = path.join(dir, "events.log");
  const exited = spawnSync(process.execPath, ["-e", ""]);
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: exited.pid, nonce: "stale-dead", created_at: Date.now() })
  );
  const childCode = `
    import fs from "node:fs";
    const [moduleUrl, targetPath, logPath, label] = process.argv.slice(1);
    const { withFileLockSync } = await import(moduleUrl);
    withFileLockSync(targetPath, () => {
      fs.appendFileSync(logPath, "IN-" + label + "\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 35);
      fs.appendFileSync(logPath, "OUT-" + label + "\\n");
    }, { timeoutMs: 8000, staleMs: 5000 });
  `;
  const count = 6;
  const children = Array.from({ length: count }, (_, index) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", childCode, FILE_LOCK_MODULE_URL, target, log, String(index)],
        { stdio: ["ignore", "ignore", "pipe"] }
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", (error) => resolve({ code: -1, stderr: String(error) }));
      child.on("close", (code) => resolve({ code, stderr }));
      t.after(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      });
    })
  );
  const results = await Promise.all(children);
  for (const [index, result] of results.entries()) {
    assert.equal(result.code, 0, `child ${index} failed: ${result.stderr}`);
  }

  const lines = fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(lines.length, count * 2);
  const seen = new Set();
  for (let index = 0; index < lines.length; index += 2) {
    assert.match(lines[index], /^IN-\d+$/);
    const label = lines[index].slice(3);
    assert.match(lines[index + 1], new RegExp(`^OUT-${label}$`));
    assert.equal(seen.has(label), false);
    seen.add(label);
  }
  assert.equal(seen.size, count);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(
    fs.readdirSync(dir).some((name) => name.includes(".reclaim.")),
    false
  );
});

test("B-F3: invalid artifact/extracted sha256 values fail before .pending creation", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { recursive: true });
  const staged = path.join(dir, "payload.bin");
  fs.writeFileSync(staged, "payload");
  const zipDigest = sha256("ZIP");
  const invalidShas = [
    undefined,
    "",
    123,
    null,
    "abc",
    "g".repeat(64),
    "a".repeat(63),
    "a".repeat(65),
  ];

  // Normal artifact sha256 must be 64 hex characters.
  for (const [index, badSha] of invalidShas.entries()) {
    const manifest = path.join(dir, `invalid-artifact-sha-${index}.json`);
    const artifact = { name: "a.txt", size: 7, path: "" };
    if (badSha !== undefined) artifact.sha256 = badSha;
    assert.throws(
      () =>
        commitLedgerTransaction(manifest, {
          root: base,
          dest: path.join(base, "Course"),
          updated_at: "now",
          previous: { item: null },
          inputs: { item: [staged] },
          entries: {
            item: { item_id: "item", artifacts: [artifact] },
          },
        }),
      (err) => {
        const json = JSON.stringify(err.toJSON());
        return (
          err.code === "LEDGER_COMMIT_ERROR" &&
          err.details?.stderr === "Invalid artifact sha256" &&
          err.details?.pending_exists === false &&
          !json.includes(base) &&
          !json.includes(manifest)
        );
      },
      `invalid artifact sha256 case ${index} (${String(badSha)})`
    );
    assert.equal(fs.existsSync(`${manifest}.pending`), false);
    assert.equal(fs.existsSync(manifest), false);
    assert.equal(fs.existsSync(`${manifest}.lock`), false);
  }

  // Extracted member sha256 must also be 64 hex characters.
  for (const [index, badSha] of invalidShas.entries()) {
    const manifest = path.join(dir, `invalid-extracted-sha-${index}.json`);
    const member = { name: "member.txt", path: staged, size: 7 };
    if (badSha !== undefined) member.sha256 = badSha;
    assert.throws(
      () =>
        commitLedgerTransaction(manifest, {
          root: base,
          dest: path.join(base, "Course"),
          updated_at: "now",
          previous: { item: null },
          inputs: { item: [staged] },
          entries: {
            item: {
              item_id: "item",
              artifacts: [
                {
                  name: "bundle.zip",
                  sha256: zipDigest,
                  size: 3,
                  path: "",
                  extracted_files: [member],
                },
              ],
            },
          },
        }),
      (err) => {
        const json = JSON.stringify(err.toJSON());
        return (
          err.code === "LEDGER_COMMIT_ERROR" &&
          err.details?.stderr === "Invalid archive member" &&
          err.details?.pending_exists === false &&
          !json.includes(base) &&
          !json.includes(manifest)
        );
      },
      `invalid extracted sha256 case ${index} (${String(badSha)})`
    );
    assert.equal(fs.existsSync(`${manifest}.pending`), false);
    assert.equal(fs.existsSync(manifest), false);
    assert.equal(fs.existsSync(`${manifest}.lock`), false);
  }
  assert.equal(fs.existsSync(path.join(base, "Course")), false);
});

test("B-F4: readCourseSnapshot sanitizes read errors without leaking real file paths", async (t) => {
  const dir = makeTmpDir(t);
  const snapDir = path.join(dir, "PRIVATE-SNAPSHOT-DIR");
  fs.mkdirSync(snapDir, { recursive: true });

  const corrupt = path.join(snapDir, "corrupt.json");
  fs.writeFileSync(corrupt, "{broken");
  await assert.rejects(
    () => readCourseSnapshot(corrupt),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "SNAPSHOT_READ_ERROR" &&
        err.message === "Could not read course snapshot." &&
        err.details?.reason === "invalid_snapshot" &&
        !json.includes("PRIVATE-SNAPSHOT-DIR") &&
        !json.includes(corrupt)
      );
    }
  );

  const unsupported = path.join(snapDir, "unsupported.json");
  fs.writeFileSync(unsupported, JSON.stringify({ version: 2, items: {} }));
  await assert.rejects(
    () => readCourseSnapshot(unsupported),
    (err) =>
      err.code === "SNAPSHOT_READ_ERROR" &&
      err.message === "Could not read course snapshot." &&
      err.details?.reason === "invalid_snapshot" &&
      !JSON.stringify(err.toJSON()).includes("PRIVATE-SNAPSHOT-DIR")
  );

  const denied = path.join(snapDir, "denied.json");
  fs.writeFileSync(denied, "{}");
  fs.chmodSync(denied, 0o000);
  t.after(() => {
    try {
      fs.chmodSync(denied, 0o644);
    } catch {
      // Ignore cleanup failure.
    }
  });
  await assert.rejects(
    () => readCourseSnapshot(denied),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "SNAPSHOT_READ_ERROR" &&
        err.message === "Could not read course snapshot." &&
        err.details?.reason === "permission_denied" &&
        !json.includes("PRIVATE-SNAPSHOT-DIR") &&
        !json.includes(denied)
      );
    }
  );

  assert.equal(await readCourseSnapshot(path.join(dir, "missing.json")), null);
});

test("B-F6: repeated retry contention honors timeoutMs and yields the event loop in async mode", async (t) => {
  const dir = makeTmpDir(t);
  const target = path.join(dir, "retry.json");
  const lockPath = `${target}.lock`;
  const exited = spawnSync(process.execPath, ["-e", ""]);
  const deadPid = exited.pid;
  const realLinkSync = fs.linkSync;
  let linkCalls = 0;

  fs.linkSync = (from, to) => {
    if (to === lockPath) {
      linkCalls += 1;
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: deadPid, nonce: `recreated-${linkCalls}`, created_at: Date.now() })
      );
      const err = new Error("EEXIST: file already exists");
      err.code = "EEXIST";
      throw err;
    }
    return realLinkSync(from, to);
  };
  try {
    const syncStarted = Date.now();
    assert.throws(
      () => withFileLockSync(target, () => "never", { timeoutMs: 80 }),
      (err) => err.code === "CONFIG_LOCKED" && err.details?.reason === "lock_timeout"
    );
    const syncElapsed = Date.now() - syncStarted;
    assert.ok(syncElapsed >= 60, `sync timeout returned too early: ${syncElapsed}ms`);
    assert.ok(syncElapsed < 2000, `sync timeout took too long: ${syncElapsed}ms`);
    assert.ok(linkCalls >= 2, "expected repeated retry attempts");

    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 5);
    const asyncStarted = Date.now();
    await assert.rejects(
      () => withFileLock(target, () => "never", { timeoutMs: 80 }),
      (err) => err.code === "CONFIG_LOCKED" && err.details?.reason === "lock_timeout"
    );
    const asyncElapsed = Date.now() - asyncStarted;
    clearTimeout(timer);
    assert.equal(timerFired, true, "async retry loop must yield to the event loop");
    assert.ok(asyncElapsed >= 60, `async timeout returned too early: ${asyncElapsed}ms`);
    assert.ok(asyncElapsed < 2000, `async timeout took too long: ${asyncElapsed}ms`);
  } finally {
    fs.linkSync = realLinkSync;
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
  }
});

test("A2R2-F1: live generation claims block reclaim until ESRCH, then the next generation reclaims safely", (t) => {
  const dir = makeTmpDir(t);
  const exited = spawnSync(process.execPath, ["-e", ""]);
  const target = path.join(dir, "generation-claim.json");
  const lockPath = `${target}.lock`;
  const deadLockText = JSON.stringify({
    pid: exited.pid,
    nonce: "seed-dead-nonce",
    created_at: Date.now() - 120_000,
  });
  fs.writeFileSync(lockPath, deadLockText, { mode: 0o600 });
  const lockStat = fs.lstatSync(lockPath);
  const targetKey = crypto
    .createHash("sha256")
    .update(`valid:${lockStat.dev}:${lockStat.ino}:seed-dead-nonce`)
    .digest("hex")
    .slice(0, 16);
  const gen0Path = `${lockPath}.reclaim.${targetKey}.0`;
  const gen1Path = `${lockPath}.reclaim.${targetKey}.1`;
  const liveClaimText = JSON.stringify({
    pid: process.pid,
    nonce: "live-gen0-claim",
    target_key: targetKey,
    created_at: Date.now() - 600_000,
  });
  fs.writeFileSync(gen0Path, liveClaimText, { mode: 0o600 });
  const oldTime = new Date(Date.now() - 600_000);
  fs.utimesSync(gen0Path, oldTime, oldTime);

  // A live claim owner is never displaced, no matter how old the claim metadata is.
  assert.throws(
    () => withFileLockSync(target, () => "never", { timeoutMs: 80, staleMs: 10 }),
    (err) => err.code === "CONFIG_LOCKED" && err.details?.reason === "lock_timeout"
  );
  assert.equal(fs.readFileSync(gen0Path, "utf8"), liveClaimText);
  assert.equal(fs.readFileSync(lockPath, "utf8"), deadLockText);
  assert.equal(fs.existsSync(gen1Path), false);

  // Once the gen-0 owner is certainly dead, another acquirer advances to gen 1, reclaims, and cleans up.
  fs.writeFileSync(
    gen0Path,
    JSON.stringify({
      pid: exited.pid,
      nonce: "dead-gen0-claim",
      target_key: targetKey,
      created_at: Date.now() - 600_000,
    }),
    { mode: 0o600 }
  );
  fs.utimesSync(gen0Path, oldTime, oldTime);
  let observedInside = null;
  assert.equal(
    withFileLockSync(
      target,
      () => {
        observedInside = { lockExists: fs.existsSync(lockPath) };
        return "recovered-after-esrch";
      },
      { timeoutMs: 1500, staleMs: 10 }
    ),
    "recovered-after-esrch"
  );
  assert.deepEqual(observedInside, { lockExists: true });
  assert.equal(fs.existsSync(gen0Path), false);
  assert.equal(fs.existsSync(gen1Path), false);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(
    fs.readdirSync(dir).some((name) => name.includes(".reclaim.")),
    false
  );
});

test("A2-F2: commitLedgerTransaction failures leave caller delta untouched and retryable", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { recursive: true });
  const stagedZip = path.join(dir, "staged-zip.bin");
  fs.writeFileSync(stagedZip, "zip-payload");
  const memberSource = path.join(dir, "member.txt");
  fs.writeFileSync(memberSource, "member-payload");

  const makeDelta = (root, dest) => ({
    root,
    dest,
    updated_at: "2027-01-01T00:00:00.000Z",
    previous: { item: { item_id: "item", artifacts: [] } },
    inputs: { item: [stagedZip] },
    entries: {
      item: {
        item_id: "item",
        artifacts: [
          {
            name: "bundle.zip",
            path: "",
            sha256: sha256("zip-payload"),
            size: 11,
            extracted_files: [
              {
                name: "member.txt",
                path: memberSource,
                sha256: sha256("member-payload"),
                size: 14,
              },
            ],
          },
        ],
      },
    },
  });

  // LEDGER_CONFLICT must not delete delta.previous or mutate entries; retry gives the same judgment.
  const conflictManifest = path.join(dir, "conflict.json");
  fs.writeFileSync(conflictManifest, JSON.stringify({ version: 1, entries: {} }));
  const conflictDelta = makeDelta(base, path.join(base, "Course"));
  const conflictOriginal = structuredClone(conflictDelta);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.throws(
      () => commitLedgerTransaction(conflictManifest, conflictDelta),
      (err) => err.code === "LEDGER_CONFLICT"
    );
    assert.deepEqual(conflictDelta, conflictOriginal);
    assert.equal(Object.hasOwn(conflictDelta, "previous"), true);
    assert.deepEqual(conflictDelta.previous, conflictOriginal.previous);
    assert.equal(Object.hasOwn(conflictDelta, "inputs"), true);
    assert.equal(conflictDelta.entries.item.artifacts[0].path, "");
    assert.equal(conflictDelta.entries.item.artifacts[0].extracted_files[0].path, memberSource);
  }

  // A later failure after prepare() must also leave the caller delta untouched.
  const readOnlyBase = path.join(dir, "readonly-base");
  fs.mkdirSync(readOnlyBase, { mode: 0o555 });
  t.after(() => {
    try {
      fs.chmodSync(readOnlyBase, 0o755);
    } catch {
      // Ignore cleanup failure.
    }
  });
  const readOnlyManifest = path.join(dir, "readonly.json");
  const readOnlyDelta = makeDelta(readOnlyBase, path.join(readOnlyBase, "Course"));
  readOnlyDelta.previous = { item: null };
  const readOnlyOriginal = structuredClone(readOnlyDelta);
  assert.throws(
    () => commitLedgerTransaction(readOnlyManifest, readOnlyDelta),
    (err) => err.code === "LEDGER_COMMIT_ERROR" && err.details?.pending_exists === true
  );
  assert.deepEqual(readOnlyDelta, readOnlyOriginal);
  assert.equal(readOnlyDelta.entries.item.artifacts[0].name, "bundle.zip");
  assert.equal(readOnlyDelta.entries.item.artifacts[0].path, "");
  assert.equal(readOnlyDelta.entries.item.artifacts[0].extracted_files[0].path, memberSource);
});

test("A2-F4: finishPending rejects incomplete or invalid journals and preserves .pending", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { recursive: true });
  const stagedContent = "STAGED-BYTES";
  const validSha = sha256(stagedContent);
  const validDest = path.join(base, "Course", "file.txt");
  const validUpdatedAt = "2027-01-01T00:00:00.000Z";
  const makeCase = (name, mutate, options = {}) => {
    const caseDir = path.join(dir, name);
    fs.mkdirSync(caseDir, { recursive: true });
    const manifest = path.join(caseDir, "manifest.json");
    const pending = `${manifest}.pending`;
    fs.mkdirSync(pending, { recursive: true, mode: 0o700 });
    if (options.stagedContent !== null) {
      fs.writeFileSync(path.join(pending, options.stagedName ?? "0"), options.stagedContent ?? stagedContent);
    }
    if (options.beforeMutate) options.beforeMutate({ pending, manifest, caseDir });
    const tx = {
      root: base,
      dest: path.join(base, "Course"),
      updated_at: validUpdatedAt,
      entries: {},
      files: [{ src: "0", dest: validDest, sha256: validSha }],
    };
    if (options.mutateTransaction) options.mutateTransaction(tx);
    mutate(tx);
    fs.writeFileSync(path.join(pending, "transaction.json"), JSON.stringify(tx));
    return { manifest, pending };
  };

  const variants = [
    ["entries-missing", (tx) => { delete tx.entries; }],
    ["entries-null", (tx) => { tx.entries = null; }],
    ["entries-array", (tx) => { tx.entries = []; }],
    ["updated-at-missing", (tx) => { delete tx.updated_at; }],
    ["updated-at-empty", (tx) => { tx.updated_at = "   "; }],
    ["files-not-array", (tx) => { tx.files = {}; }],
    ["file-spec-null", (tx) => { tx.files = [null]; }],
    ["file-sha-invalid", (tx) => { tx.files[0].sha256 = "abc"; }],
    ["file-src-traversal", (tx) => { tx.files[0].src = "../escape"; }],
    ["file-src-dotdot", (tx) => { tx.files[0].src = ".."; }],
    ["file-dest-relative", (tx) => { tx.files[0].dest = "relative/file.txt"; }],
    ["staged-missing", () => {}, { stagedContent: null }],
    [
      "staged-symlink",
      () => {},
      {
        stagedContent: null,
        beforeMutate: ({ pending, caseDir }) => {
          const target = path.join(caseDir, "outside.txt");
          fs.writeFileSync(target, stagedContent);
          fs.symlinkSync(target, path.join(pending, "0"));
        },
      },
    ],
    ["root-missing-with-files", (tx) => { delete tx.root; }],
  ];

  for (const [name, mutate, options = {}] of variants) {
    const { manifest, pending } = makeCase(name, mutate, options);
    const transactionText = fs.readFileSync(path.join(pending, "transaction.json"), "utf8");
    assert.throws(
      () => commitLedgerTransaction(manifest, { entries: {}, previous: {}, updated_at: "now" }),
      (err) => {
        const json = JSON.stringify(err.toJSON());
        return (
          err.code === "LEDGER_COMMIT_ERROR" &&
          err.details?.pending_exists === true &&
          !("pending_path" in (err.details || {})) &&
          !json.includes(manifest)
        );
      },
      name
    );
    assert.equal(fs.existsSync(manifest), false, `${name}: manifest must not be written`);
    assert.equal(fs.existsSync(pending), true, `${name}: .pending must remain`);
    assert.equal(fs.readFileSync(path.join(pending, "transaction.json"), "utf8"), transactionText);
    assert.equal(fs.existsSync(`${manifest}.lock`), false);
  }

  // saveLedger also rejects an invalid pending journal while preserving caller state and .pending.
  const saveCase = makeCase("save-ledger-entries-missing", (tx) => { delete tx.entries; });
  const ledger = loadLedger(saveCase.manifest, { env: {} });
  recordFetchedItem(ledger, { item_id: "save-item", source: "site", title: "x", artifacts: [] });
  const pendingEntry = ledger.entries["save-item"];
  assert.throws(
    () => saveLedger(ledger, { root: base }),
    (err) => err.code === "LEDGER_COMMIT_ERROR" && err.details?.pending_exists === true
  );
  assert.equal(fs.existsSync(saveCase.pending), true);
  assert.equal(ledger.exists, false);
  assert.equal(ledger.entries["save-item"], pendingEntry);
  assert.equal(ledger.pending.size, 1);
});

test("A2-F5: lock timeout maps to LEDGER_COMMIT_ERROR and keeps partial fetch success", async (t) => {
  const dir = makeTmpDir(t);
  const manifestPath = path.join(dir, "timeout-manifest.json");
  const lockPath = `${manifestPath}.lock`;
  const heldLock = JSON.stringify({ pid: process.pid, nonce: "held-live", created_at: Date.now() });

  // Direct saveLedger lock timeout conversion.
  fs.writeFileSync(lockPath, heldLock, { mode: 0o600 });
  const ledger = loadLedger(manifestPath, { env: {} });
  recordFetchedItem(ledger, { item_id: "timeout-item", source: "site", title: "x", artifacts: [] });
  const pendingEntry = ledger.entries["timeout-item"];
  assert.throws(
    () => saveLedger(ledger, {}, { timeoutMs: 60 }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.message === "Failed to commit ledger: lock acquisition timed out." &&
        err.details?.reason === "lock_timeout" &&
        err.details?.pending_exists === false &&
        !json.includes(manifestPath) &&
        !("pending_path" in (err.details || {}))
      );
    }
  );
  assert.equal(fs.readFileSync(lockPath, "utf8"), heldLock);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(ledger.exists, false);
  assert.equal(ledger.entries["timeout-item"], pendingEntry);
  assert.equal(ledger.pending.size, 1);
  fs.unlinkSync(lockPath);

  // Fetch partial success: the first item commits, then a live lock appears before the second commit.
  const fetchDir = path.join(dir, "fetch-partial");
  const base = path.join(fetchDir, "base");
  fs.mkdirSync(base, { recursive: true });
  const fetchManifest = path.join(fetchDir, "manifest.json");
  const fetchLockPath = `${fetchManifest}.lock`;
  const courseMapPath = path.join(fetchDir, "course-folders.json");
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      version: 1,
      base_dir: base,
      courses: [{ folder: "Course 1", keys: ["moodle:501"], names: ["Course 1"] }],
    })
  );
  const item1 = buildResolvedItem({
    item_id: "md:501:lock00000001",
    source: "moodle",
    course_code: "501",
    course_name: "Course 1",
    title: "Item 1",
    resolved_type: "single_file",
    artifacts: [{ name: "one.txt", url: "https://cms.cis.k.hosei.ac.jp/one.txt" }],
  });
  const item2 = buildResolvedItem({
    item_id: "md:501:lock00000002",
    source: "moodle",
    course_code: "501",
    course_name: "Course 1",
    title: "Item 2",
    resolved_type: "single_file",
    artifacts: [{ name: "two.txt", url: "https://cms.cis.k.hosei.ac.jp/two.txt" }],
  });

  const realDateNow = Date.now;
  const startReal = realDateNow();
  const realRenameSync = fs.renameSync;
  let tick = 0;
  let injected = false;
  fs.renameSync = (from, to) => {
    const result = realRenameSync(from, to);
    if (!injected && to === fetchManifest) {
      injected = true;
      // Replace the just-written manifest lock with a different live owner, then accelerate
      // the waiting deadline clock so item 2 hits the lock timeout promptly.
      fs.writeFileSync(fetchLockPath, heldLock, { mode: 0o600 });
      Date.now = () => (realDateNow() - startReal) * 1_000_000 + (tick++);
    }
    return result;
  };
  let second;
  try {
    second = await fetchItems({
      resolvedItems: [item1, item2],
      manifestPath: fetchManifest,
      courseMapPath,
      destRoot: base,
      downloader: async (url) => ({
        buffer: Buffer.from(url.endsWith("/one.txt") ? "one" : "two"),
        contentType: "text/plain",
      }),
      vpnFallback: (fn) => fn(),
    });
  } finally {
    Date.now = realDateNow;
    fs.renameSync = realRenameSync;
    fs.rmSync(fetchLockPath, { force: true });
  }

  assert.equal(injected, true);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.partial, true, JSON.stringify(second));
  assert.equal(second.summary.success, 1);
  assert.equal(second.summary.failed, 1);
  const firstResult = second.results.find((result) => result.item_id === item1.item_id);
  const secondResult = second.results.find((result) => result.item_id === item2.item_id);
  assert.equal(firstResult.status, "success");
  assert.equal(secondResult.status, "failed");
  assert.equal(secondResult.reason, "LEDGER_COMMIT_ERROR");
  assert.match(secondResult.message, /lock acquisition timed out/);
  const finalManifest = JSON.parse(fs.readFileSync(fetchManifest, "utf8"));
  assert.deepEqual(Object.keys(finalManifest.entries), [item1.item_id]);
});

test("A2R2-F3: artifact and input count mismatches fail before .pending creation", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { recursive: true });
  const staged = path.join(dir, "payload.bin");
  fs.writeFileSync(staged, "payload");
  const artifact = (name) => ({ name, path: "", sha256: sha256("payload"), size: 7 });
  const cases = [
    ["two-artifacts-one-input", [artifact("a.txt"), artifact("b.txt")], [staged]],
    ["one-artifact-two-inputs", [artifact("a.txt")], [staged, staged]],
    ["zero-artifacts-one-input", [], [staged]],
  ];

  for (const [name, artifacts, sources] of cases) {
    const manifest = path.join(dir, `${name}.json`);
    assert.throws(
      () =>
        commitLedgerTransaction(manifest, {
          root: base,
          dest: path.join(base, "Course"),
          updated_at: "2027-01-01T00:00:00.000Z",
          previous: { item: null },
          inputs: { item: sources },
          entries: { item: { item_id: "item", artifacts } },
        }),
      (err) => {
        const json = JSON.stringify(err.toJSON());
        return (
          err.code === "LEDGER_COMMIT_ERROR" &&
          err.details?.stderr === "Invalid commit delta: artifact and input counts do not match" &&
          err.details?.pending_exists === false &&
          !json.includes(base) &&
          !json.includes(manifest)
        );
      },
      name
    );
    assert.equal(fs.existsSync(`${manifest}.pending`), false, name);
    assert.equal(fs.existsSync(manifest), false, name);
    assert.equal(fs.existsSync(`${manifest}.lock`), false, name);
  }
  assert.equal(fs.existsSync(path.join(base, "Course")), false);
});

test("A2R2-F4: all pending files are pre-validated before any publication with zero side effects", async (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(base, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(base, "LinkedParent"));
  const stagedContent = "STAGED-BYTES";
  const validSha = sha256(stagedContent);

  const makePendingCase = (name, secondFile) => {
    const caseDir = path.join(dir, name);
    fs.mkdirSync(caseDir, { recursive: true });
    const manifest = path.join(caseDir, "manifest.json");
    const pending = `${manifest}.pending`;
    fs.mkdirSync(pending, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(pending, "0"), stagedContent);
    fs.writeFileSync(path.join(pending, "1"), stagedContent);
    fs.writeFileSync(path.join(pending, "bad"), stagedContent);
    const firstDest = path.join(base, "FirstCourse", "first.txt");
    const transaction = {
      root: base,
      dest: path.join(base, "DestRoot"),
      updated_at: "2027-01-01T00:00:00.000Z",
      entries: {},
      files: [
        { src: "0", dest: firstDest, sha256: validSha },
        secondFile,
      ],
    };
    fs.writeFileSync(path.join(pending, "transaction.json"), JSON.stringify(transaction));
    return { manifest, pending, firstDest, transactionText: fs.readFileSync(path.join(pending, "transaction.json"), "utf8") };
  };

  const secondVariants = [
    ["non-numeric-src", { src: "bad", dest: path.join(base, "SecondCourse", "second.txt"), sha256: validSha }],
    ["dest-outside-root", { src: "1", dest: path.join(outside, "second.txt"), sha256: validSha }],
    ["dest-symlink-parent", { src: "1", dest: path.join(base, "LinkedParent", "second.txt"), sha256: validSha }],
  ];

  for (const [variant, secondFile] of secondVariants) {
    for (const mode of ["no-expected-root", "expected-root"]) {
      const { manifest, pending, firstDest, transactionText } = makePendingCase(
        `${variant}-${mode}`,
        secondFile
      );
      const delta = mode === "no-expected-root"
        ? { entries: {}, previous: {}, updated_at: "2027-01-01T00:00:00.000Z" }
        : { root: base, entries: {}, previous: {}, updated_at: "2027-01-01T00:00:00.000Z" };
      assert.throws(
        () => commitLedgerTransaction(manifest, delta),
        (err) => err.code === "LEDGER_COMMIT_ERROR" && err.details?.pending_exists === true,
        `${variant} ${mode}`
      );
      assert.equal(fs.existsSync(firstDest), false, `${variant} ${mode}: first file must not be published`);
      assert.equal(fs.existsSync(path.join(base, "FirstCourse")), false, `${variant} ${mode}: first parent must not be created`);
      assert.equal(fs.existsSync(pending), true, `${variant} ${mode}: .pending must remain`);
      assert.equal(fs.readFileSync(path.join(pending, "transaction.json"), "utf8"), transactionText);
      assert.equal(fs.existsSync(manifest), false);
      assert.equal(fs.existsSync(`${manifest}.lock`), false);
    }
  }

  // saveLedger path also preserves .pending and avoids publication side effects.
  const saveCase = makePendingCase("save-ledger-outside-dest", {
    src: "1",
    dest: path.join(outside, "save-second.txt"),
    sha256: validSha,
  });
  const ledger = loadLedger(saveCase.manifest, { env: {} });
  assert.throws(
    () => saveLedger(ledger, { root: base }),
    (err) => err.code === "LEDGER_COMMIT_ERROR" && err.details?.pending_exists === true
  );
  assert.equal(fs.existsSync(saveCase.firstDest), false);
  assert.equal(fs.existsSync(saveCase.pending), true);
  assert.equal(ledger.exists, false);
});

test("A2R2-F5: delta.updated_at is validated before .pending creation", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { recursive: true });
  const staged = path.join(dir, "payload.bin");
  fs.writeFileSync(staged, "payload");
  const manifest = path.join(dir, "manifest.json");
  const dest = path.join(base, "Course");
  const makeDelta = (updatedAt, includeUpdatedAt = true) => {
    const delta = {
      root: base,
      dest,
      previous: { item: null },
      inputs: { item: [staged] },
      entries: {
        item: {
          item_id: "item",
          artifacts: [{ name: "a.txt", path: "", sha256: sha256("payload"), size: 7 }],
        },
      },
    };
    if (includeUpdatedAt) delta.updated_at = updatedAt;
    return delta;
  };

  for (const [label, delta] of [
    ["empty", makeDelta("")],
    ["whitespace", makeDelta("   ")],
    ["missing", makeDelta(undefined, false)],
    ["non-string", makeDelta(123)],
  ]) {
    assert.throws(
      () => commitLedgerTransaction(manifest, delta),
      (err) =>
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.stderr === "Invalid commit delta" &&
        err.details?.pending_exists === false,
      label
    );
    assert.equal(fs.existsSync(`${manifest}.pending`), false, `${label}: no .pending`);
    assert.equal(fs.existsSync(manifest), false, `${label}: no manifest`);
    assert.equal(fs.existsSync(`${manifest}.lock`), false, `${label}: no lock`);
    assert.equal(fs.existsSync(dest), false, `${label}: no destination side effects`);
  }

  // An immediately following valid commit succeeds cleanly.
  commitLedgerTransaction(manifest, makeDelta("2027-01-01T00:00:00.000Z"));
  assert.equal(fs.existsSync(`${manifest}.pending`), false);
  assert.equal(fs.existsSync(path.join(dest, "a.txt")), true);
  assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "payload");
  const doc = JSON.parse(fs.readFileSync(manifest, "utf8"));
  assert.equal(doc.entries.item.artifacts[0].path, path.join(dest, "a.txt"));
});

test("A2R3-F1: a failed reclaim keeps older generation claims, and corrupt claims never advance by mtime", (t) => {
  const dir = makeTmpDir(t);
  const exited = spawnSync(process.execPath, ["-e", ""]);
  const target = path.join(dir, "failed-reclaim.json");
  const lockPath = `${target}.lock`;
  const deadLockText = JSON.stringify({
    pid: exited.pid,
    nonce: "dead-target-nonce",
    created_at: Date.now() - 120_000,
  });
  fs.writeFileSync(lockPath, deadLockText, { mode: 0o600 });
  const lockStat = fs.lstatSync(lockPath);
  const targetKey = crypto
    .createHash("sha256")
    .update(`valid:${lockStat.dev}:${lockStat.ino}:dead-target-nonce`)
    .digest("hex")
    .slice(0, 16);
  const gen0Path = `${lockPath}.reclaim.${targetKey}.0`;
  const gen1Path = `${lockPath}.reclaim.${targetKey}.1`;
  const deadGen0Text = JSON.stringify({
    pid: exited.pid,
    nonce: "dead-gen0",
    target_key: targetKey,
    created_at: Date.now() - 120_000,
  });
  fs.writeFileSync(gen0Path, deadGen0Text, { mode: 0o600 });
  const oldTime = new Date(Date.now() - 120_000);
  fs.utimesSync(gen0Path, oldTime, oldTime);

  // A acquires gen 1 but the main-lock unlink fails with EACCES: gen 0 must remain in place.
  const realUnlinkSync = fs.unlinkSync;
  fs.unlinkSync = (filePath) => {
    if (filePath === lockPath) {
      const err = new Error("EACCES: permission denied, unlink");
      err.code = "EACCES";
      throw err;
    }
    return realUnlinkSync(filePath);
  };
  try {
    assert.throws(
      () => withFileLockSync(target, () => "never", { timeoutMs: 80, staleMs: 10 }),
      (err) => err.code === "CONFIG_LOCKED" && err.details?.reason === "lock_timeout"
    );
  } finally {
    fs.unlinkSync = realUnlinkSync;
  }
  assert.equal(fs.readFileSync(gen0Path, "utf8"), deadGen0Text);
  assert.equal(fs.existsSync(gen1Path), false);
  assert.equal(fs.readFileSync(lockPath, "utf8"), deadLockText);

  // A newcomer cannot take gen 0 while that claim path still exists.
  const probePath = path.join(dir, "claim-probe.tmp");
  fs.writeFileSync(probePath, "probe");
  assert.throws(
    () => fs.linkSync(probePath, gen0Path),
    (err) => err.code === "EEXIST"
  );
  fs.unlinkSync(probePath);

  // Once unlink succeeds, the target is reclaimed and the dead gen-0 claim is cleaned up.
  assert.equal(
    withFileLockSync(target, () => "recovered", { timeoutMs: 1000, staleMs: 10 }),
    "recovered"
  );
  assert.equal(fs.existsSync(gen0Path), false);
  assert.equal(fs.existsSync(gen1Path), false);
  assert.equal(fs.existsSync(lockPath), false);

  // A corrupt claim file never advances to gen + 1 based on mtime.
  const corruptTarget = path.join(dir, "corrupt-claim.json");
  const corruptLock = `${corruptTarget}.lock`;
  fs.writeFileSync(corruptLock, deadLockText, { mode: 0o600 });
  const corruptStat = fs.lstatSync(corruptLock);
  const corruptKey = crypto
    .createHash("sha256")
    .update(`valid:${corruptStat.dev}:${corruptStat.ino}:dead-target-nonce`)
    .digest("hex")
    .slice(0, 16);
  const corruptGen0 = `${corruptLock}.reclaim.${corruptKey}.0`;
  const corruptGen1 = `${corruptLock}.reclaim.${corruptKey}.1`;
  const corruptText = "not-json-claim-payload";
  fs.writeFileSync(corruptGen0, corruptText, { mode: 0o600 });
  fs.utimesSync(corruptGen0, oldTime, oldTime);
  assert.throws(
    () => withFileLockSync(corruptTarget, () => "never", { timeoutMs: 80, staleMs: 10 }),
    (err) => err.code === "CONFIG_LOCKED" && err.details?.reason === "lock_timeout"
  );
  assert.equal(fs.readFileSync(corruptGen0, "utf8"), corruptText);
  assert.equal(fs.existsSync(corruptGen1), false);
  assert.equal(fs.existsSync(corruptLock), true);
});

test("A2R3-F3: finishPending requires root and validates empty-files journals without deleting .pending", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(base, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const originalManifest = `${JSON.stringify({
    version: 1,
    entries: { keep: { item_id: "keep", artifacts: [] } },
  }, null, 2)}\n`;

  const cases = [
    {
      name: "missing-root",
      transaction: {
        updated_at: "2027-01-01T00:00:00.000Z",
        entries: {},
        files: [],
      },
    },
    {
      name: "outside-artifact-path",
      transaction: {
        root: base,
        updated_at: "2027-01-01T00:00:00.000Z",
        entries: {
          item: {
            item_id: "item",
            artifacts: [
              {
                name: "x.pdf",
                path: path.join(outside, "x.pdf"),
                sha256: sha256("x"),
                size: 1,
                url: "",
              },
            ],
          },
        },
        files: [],
      },
    },
  ];

  for (const { name, transaction } of cases) {
    const caseDir = path.join(dir, name);
    fs.mkdirSync(caseDir, { recursive: true });
    const manifest = path.join(caseDir, "manifest.json");
    const pending = `${manifest}.pending`;
    fs.mkdirSync(pending, { recursive: true, mode: 0o700 });
    fs.writeFileSync(manifest, originalManifest);
    const transactionText = JSON.stringify(transaction);
    fs.writeFileSync(path.join(pending, "transaction.json"), transactionText);
    assert.throws(
      () => commitLedgerTransaction(manifest, { entries: {}, previous: {}, updated_at: "2027-01-01T00:00:00.000Z" }),
      (err) => err.code === "LEDGER_COMMIT_ERROR" && err.details?.pending_exists === true,
      name
    );
    assert.equal(fs.readFileSync(manifest, "utf8"), originalManifest, `${name}: manifest must stay unchanged`);
    assert.equal(fs.existsSync(pending), true, `${name}: .pending must remain`);
    assert.equal(fs.readFileSync(path.join(pending, "transaction.json"), "utf8"), transactionText);
    assert.equal(fs.existsSync(`${manifest}.lock`), false);
  }
});

test("A2R3-F4: mixed new delta with outside-root entry fails before .pending creation and retry succeeds", (t) => {
  const dir = makeTmpDir(t);
  const base = path.join(dir, "base");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(base, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const staged = path.join(dir, "payload.bin");
  fs.writeFileSync(staged, "payload");
  const manifest = path.join(dir, "manifest.json");
  const dest = path.join(base, "Course");

  const goodArtifact = { name: "a.txt", path: "", sha256: sha256("payload"), size: 7 };
  const outsideArtifact = {
    name: "x.pdf",
    path: path.join(outside, "x.pdf"),
    sha256: sha256("outside"),
    size: 7,
  };
  const mixedDelta = {
    root: base,
    dest,
    updated_at: "2027-01-01T00:00:00.000Z",
    previous: { item1: null, item2: null },
    inputs: { item1: [staged] },
    entries: {
      item1: { item_id: "item1", artifacts: [goodArtifact] },
      item2: { item_id: "item2", artifacts: [outsideArtifact] },
    },
  };
  assert.throws(
    () => commitLedgerTransaction(manifest, mixedDelta),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      err.details?.pending_exists === false &&
      /Pending journal artifact path/i.test(err.details?.stderr || "")
  );
  assert.equal(fs.existsSync(`${manifest}.pending`), false);
  assert.equal(fs.existsSync(manifest), false);
  assert.equal(fs.existsSync(`${manifest}.lock`), false);
  assert.equal(fs.existsSync(dest), false);

  // An immediately following valid commit succeeds cleanly.
  const normalDelta = {
    root: base,
    dest,
    updated_at: "2027-01-01T00:00:00.000Z",
    previous: { item1: null },
    inputs: { item1: [staged] },
    entries: {
      item1: { item_id: "item1", artifacts: [{ ...goodArtifact, path: "" }] },
    },
  };
  commitLedgerTransaction(manifest, normalDelta);
  assert.equal(fs.existsSync(`${manifest}.pending`), false);
  assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "payload");
  const doc = JSON.parse(fs.readFileSync(manifest, "utf8"));
  assert.equal(doc.entries.item1.artifacts[0].path, path.join(dest, "a.txt"));
});
