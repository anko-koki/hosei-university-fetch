import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assertBaseDirAvailable,
  assertLedgerBaseDirMatches,
  assertPendingJournalBaseDirMatches,
  loadCourseFolderConfig,
  areRecordedArtifactsPresent,
  loadLedger,
  recordFetchedItem,
  saveLedger,
  buildResolvedItem,
  fetchItems as fetchItemsPublic,
} from "../src/index.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import { parseLmsItem } from "../src/layers/due.mjs";

const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function mkTmp(t, prefix = "uf-drive-guard-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Medium 3: loadCourseFolderConfig merges user override on top of repo config while keeping explicit courseMapPath standalone", (t) => {
  const dir = mkTmp(t);
  const repoPath = path.join(dir, "repo-course-folders.json");
  const userPath = path.join(dir, "user-course-folders.json");
  const explicitPath = path.join(dir, "explicit-course-folders.json");
  const repoBase = path.join(dir, "repo-base");
  const driveBase = path.join(dir, "drive-base");

  fs.writeFileSync(
    repoPath,
    JSON.stringify({
      version: 1,
      base_dir: repoBase,
      courses: [
        { folder: "模擬講義入門", keys: ["site:C1023"], names: ["模擬講義入門"] },
        { folder: "新規科目", keys: ["moodle:999"], names: ["新規科目"] },
      ],
    })
  );
  fs.writeFileSync(userPath, JSON.stringify({ base_dir: driveBase }));
  fs.writeFileSync(
    explicitPath,
    JSON.stringify({
      version: 1,
      base_dir: repoBase,
      courses: [{ folder: "明示科目", keys: ["moodle:1"], names: ["明示科目"] }],
    })
  );

  // Merge mode: repo courses preserved, base_dir overridden by user config
  const merged = loadCourseFolderConfig(undefined, { repoPath, userPath });
  assert.equal(merged.baseDir, path.resolve(driveBase));
  assert.deepEqual(
    merged.courses.map((c) => c.folder),
    ["模擬講義入門", "新規科目"]
  );

  // Repo-only when user override is absent
  const repoOnly = loadCourseFolderConfig(undefined, {
    repoPath,
    userPath: path.join(dir, "absent.json"),
  });
  assert.equal(repoOnly.baseDir, path.resolve(repoBase));
  assert.equal(repoOnly.courses.length, 2);

  // Explicit courseMapPath ignores user override
  const explicit = loadCourseFolderConfig(explicitPath, { repoPath, userPath });
  assert.equal(explicit.baseDir, path.resolve(repoBase));
  assert.deepEqual(
    explicit.courses.map((c) => c.folder),
    ["明示科目"]
  );

  // Invalid JSON in user override still throws COURSE_MAP_INVALID
  fs.writeFileSync(userPath, "{ broken json");
  assert.throws(
    () => loadCourseFolderConfig(undefined, { repoPath, userPath }),
    (err) => err.code === "COURSE_MAP_INVALID"
  );

  // Empty base_dir in user override throws COURSE_MAP_INVALID (no silent fallback)
  fs.writeFileSync(userPath, JSON.stringify({ base_dir: "" }));
  assert.throws(
    () => loadCourseFolderConfig(undefined, { repoPath, userPath }),
    (err) => err.code === "COURSE_MAP_INVALID"
  );

  // Missing base_dir in explicit config throws COURSE_MAP_INVALID (no silent fallback)
  fs.writeFileSync(explicitPath, JSON.stringify({ version: 1, courses: [] }));
  assert.throws(
    () => loadCourseFolderConfig(explicitPath, { repoPath, userPath }),
    (err) => err.code === "COURSE_MAP_INVALID"
  );
});

test("High 5-a: fetchItems and saveLedger refuse unmounted/missing base_dir without creating it and surface sanitized commit errors", async (t) => {
  const dir = mkTmp(t);
  const missingBase = path.join(dir, "GoogleDrive-unmounted", "materials");
  const manifestPath = path.join(dir, "manifest.json");
  const item = buildResolvedItem({
    item_id: "md:501:aaaa00000001",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "配布資料",
    resolved_type: "single_file",
    artifacts: [{ name: "note.txt", url: "https://cms.cis.k.hosei.ac.jp/note.txt" }],
  });

  // 1. fetchItems stops with BASE_DIR_UNAVAILABLE before downloading or creating anything
  let downloaded = false;
  await assert.rejects(
    fetchItems({
      resolvedItems: [item],
      manifestPath,
      courseMapPath: fixtureMapPath,
      destRoot: missingBase,
      downloader: async () => {
        downloaded = true;
        return { buffer: Buffer.from("hello"), contentType: "text/plain" };
      },
    }),
    (err) => err.code === "BASE_DIR_UNAVAILABLE" && err.details?.base_dir === path.resolve(missingBase)
  );
  assert.equal(downloaded, false);
  assert.equal(fs.existsSync(missingBase), false);
  assert.equal(fs.existsSync(manifestPath), false);

  // 1b. Public fetchItems (lookup.mjs) also fails fast before any network/browser call
  await assert.rejects(
    fetchItemsPublic({
      resolvedItems: [{ item_id: "site:C1023:aaaa00000001" }],
      manifestPath,
      courseMapPath: fixtureMapPath,
      destRoot: missingBase,
    }),
    (err) => err.code === "BASE_DIR_UNAVAILABLE"
  );

  // 2. src/core/ledger-commit.mjs refuses missing root and saveLedger surfaces the sanitized reason
  const staged = path.join(dir, "staged.txt");
  fs.writeFileSync(staged, "hello");
  const ledger = loadLedger(manifestPath);
  recordFetchedItem(ledger, {
    item_id: item.item_id,
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "配布資料",
    resolved_type: "single_file",
    artifacts: [
      {
        name: "note.txt",
        url: "https://cms.cis.k.hosei.ac.jp/note.txt",
        sha256: hash("hello"),
        size: 5,
        mime: "text/plain",
      },
    ],
  });
  assert.throws(
    () =>
      saveLedger(ledger, {
        inputs: { [item.item_id]: [staged] },
        dest: path.join(missingBase, "模擬実習3"),
        root: missingBase,
      }),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      /Destination base_dir does not exist/i.test(err.message) &&
      /Destination base_dir does not exist/i.test(err.details?.stderr || "")
  );
  assert.equal(fs.existsSync(missingBase), false);

  // 3. Permission denied during publish leaves manifest.json.pending and mentions it in the error
  const readOnlyBase = path.join(dir, "readonly-base");
  fs.mkdirSync(readOnlyBase, { mode: 0o555 });
  try {
    assert.throws(
      () =>
        saveLedger(ledger, {
          inputs: { [item.item_id]: [staged] },
          dest: path.join(readOnlyBase, "模擬実習3"),
          root: readOnlyBase,
        }),
      (err) =>
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.pending_exists === true &&
        !("pending_path" in (err.details || {})) &&
        !err.message.includes(manifestPath + ".pending") &&
        /PermissionError|Permission denied/i.test(err.details?.stderr || "")
    );
    assert.equal(fs.existsSync(manifestPath + ".pending"), true);
  } finally {
    fs.chmodSync(readOnlyBase, 0o755);
  }
});

test("High 5-c: fetchItems rejects base_dir mismatch against recorded manifest paths (including merge fallback)", async (t) => {
  const dir = mkTmp(t);
  const driveBase = path.join(dir, "drive-base");
  const fallbackBase = path.join(dir, "documents-base");
  fs.mkdirSync(driveBase, { recursive: true });
  fs.mkdirSync(fallbackBase, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");

  const item = buildResolvedItem({
    item_id: "md:501:bbbb00000001",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "配布資料",
    resolved_type: "single_file",
    artifacts: [{ name: "note.txt", url: "https://cms.cis.k.hosei.ac.jp/note.txt" }],
  });

  // Initial fetch into driveBase succeeds
  const first = await fetchItems({
    resolvedItems: [item],
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot: driveBase,
    downloader: async () => ({ buffer: Buffer.from("content-v1"), contentType: "text/plain" }),
  });
  assert.equal(first.summary.success, 1);

  // Second fetch with a different base_dir (simulating ~/.config disappearance -> repo default) fails with BASE_DIR_MISMATCH
  let downloaded = false;
  await assert.rejects(
    fetchItems({
      resolvedItems: [item],
      manifestPath,
      courseMapPath: fixtureMapPath,
      destRoot: fallbackBase,
      downloader: async () => {
        downloaded = true;
        return { buffer: Buffer.from("content-v2"), contentType: "text/plain" };
      },
    }),
    (err) =>
      err.code === "BASE_DIR_MISMATCH" &&
      err.details?.resolved_base_dir === path.resolve(fallbackBase)
  );
  assert.equal(downloaded, false);
  assert.equal(fs.existsSync(path.join(fallbackBase, "模擬実習3")), false);

  // Verify guard also triggers when resolved via merged config (repo + removed user override)
  const repoPath = path.join(dir, "repo.json");
  fs.writeFileSync(repoPath, JSON.stringify({ version: 1, base_dir: fallbackBase, courses: [] }));
  const mergedWithoutUser = loadCourseFolderConfig(undefined, {
    repoPath,
    userPath: path.join(dir, "deleted-user-config.json"),
  });
  assert.throws(
    () => assertLedgerBaseDirMatches(loadLedger(manifestPath), mergedWithoutUser.baseDir),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );
});

test("Medium 5-b: ENOENT vs unreadable placeholder are distinguished in ledger, ledger commit, and due body reading", (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "base");
  const courseDir = path.join(baseDir, "模擬実習3");
  fs.mkdirSync(courseDir, { recursive: true });

  const missingFile = path.join(courseDir, "missing.txt");
  const unreadableFile = path.join(courseDir, "placeholder.md");
  const body = "# 課題\n\n## 説明\n\n2026年12月10日までに提出。\n";
  fs.writeFileSync(unreadableFile, body);
  const bodySize = Buffer.byteLength(body);
  const bodyHash = hash(body);

  // 1. areRecordedArtifactsPresent: ENOENT -> false
  assert.equal(
    areRecordedArtifactsPresent({
      artifacts: [{ path: missingFile, size: 5, sha256: hash("hello") }],
    }),
    false
  );

  // 2. areRecordedArtifactsPresent: unreadable existing file -> throws ARTIFACT_READ_ERROR
  fs.chmodSync(unreadableFile, 0o000);
  t.after(() => {
    if (fs.existsSync(unreadableFile)) fs.chmodSync(unreadableFile, 0o644);
  });
  assert.throws(
    () =>
      areRecordedArtifactsPresent({
        artifacts: [{ path: unreadableFile, size: bodySize, sha256: bodyHash }],
      }),
    (err) => err.code === "ARTIFACT_READ_ERROR" && err.details?.path === unreadableFile
  );

  // 3. ledger-commit matches(): unreadable existing target -> throws LEDGER_COMMIT_ERROR with stderr
  const manifestPath = path.join(dir, "manifest.json");
  const staged = path.join(dir, "staged.md");
  fs.writeFileSync(staged, body);
  const ledger = loadLedger(manifestPath);
  recordFetchedItem(ledger, {
    item_id: "md:501:placeholder1",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "課題",
    resolved_type: "assignment_info",
    artifacts: [
      {
        name: "placeholder.md",
        url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=1",
        sha256: bodyHash,
        size: bodySize,
        mime: "text/markdown",
      },
    ],
  });
  assert.throws(
    () =>
      saveLedger(ledger, {
        inputs: { "md:501:placeholder1": [staged] },
        dest: courseDir,
        root: baseDir,
      }),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      /Cannot read existing file|Permission denied/i.test(err.details?.stderr || "")
  );

  // 4. due.mjs parseLmsItem: unreadable markdown body emits LEDGER_BODY_READ_ERROR warning instead of silent drop
  const warnings = [];
  const dueLedger = {
    entries: {
      "md:501:placeholder1": {
        artifacts: [
          {
            name: "placeholder.md",
            path: unreadableFile,
            sha256: bodyHash,
            size: bodySize,
            url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=1",
          },
        ],
      },
    },
  };
  parseLmsItem(
    {
      item_id: "md:501:placeholder1",
      source: "moodle",
      kind_hint: "assignment",
      title: "課題",
      availability: "",
      section: "第1回",
    },
    {
      item_id: "md:501:placeholder1",
      source: "moodle",
      course_code: "501",
      canonical_course_code: "C1012",
      course_name: "模擬実習3-2026",
      course_url: "https://cms.cis.k.hosei.ac.jp/course/view.php?id=501",
      url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=1",
      item_url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=1",
      section: "第1回",
      title: "課題",
      kind: "assignment",
    },
    null,
    dueLedger,
    [],
    true,
    { onWarning: (w) => warnings.push(w) }
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "LEDGER_BODY_READ_ERROR");
  assert.equal(warnings[0].path, unreadableFile);
});

test("Pending journal replay guard: mismatched base_dir stops before writing anything, matching base_dir replays normally", async (t) => {
  const dir = mkTmp(t);
  const oldBase = path.join(dir, "old-documents-base");
  const newBase = path.join(dir, "new-drive-base");
  fs.mkdirSync(oldBase, { recursive: true });
  fs.mkdirSync(newBase, { recursive: true });

  const manifestPath = path.join(dir, "manifest.json");
  const pendingPath = manifestPath + ".pending";
  const oldCourseDir = path.join(oldBase, "模擬実習3");
  const oldFileDest = path.join(oldCourseDir, "pending-note.txt");
  const pendingBody = "pending-payload-v1";
  const pendingSha = hash(pendingBody);

  fs.mkdirSync(pendingPath, { recursive: true });
  fs.writeFileSync(path.join(pendingPath, "0"), pendingBody);
  fs.writeFileSync(
    path.join(pendingPath, "transaction.json"),
    JSON.stringify({
      root: oldBase,
      updated_at: "2026-12-06T00:00:00.000Z",
      entries: {
        "md:501:cccc00000001": {
          item_id: "md:501:cccc00000001",
          source: "moodle",
          course_code: "501",
          course_name: "模擬実習3-2026",
          title: "未完資料",
          resolved_type: "single_file",
          artifacts: [
            {
              name: "pending-note.txt",
              path: oldFileDest,
              sha256: pendingSha,
              size: Buffer.byteLength(pendingBody),
              mime: "text/plain",
            },
          ],
        },
      },
      files: [{ src: "0", dest: oldFileDest, sha256: pendingSha }],
    })
  );

  const nextItem = buildResolvedItem({
    item_id: "md:501:cccc00000002",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "新規資料",
    resolved_type: "single_file",
    artifacts: [{ name: "new-note.txt", url: "https://cms.cis.k.hosei.ac.jp/new-note.txt" }],
  });

  // 1. Direct guard check detects mismatch without leaking local paths
  assert.throws(
    () => assertPendingJournalBaseDirMatches(manifestPath, newBase),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "BASE_DIR_MISMATCH" &&
        err.details?.reason === "base_dir_mismatch" &&
        err.details?.pending_exists === true &&
        !("pending_path" in (err.details || {})) &&
        !("pending_root" in (err.details || {})) &&
        !("resolved_base_dir" in (err.details || {})) &&
        !json.includes(pendingPath) &&
        !json.includes(oldBase) &&
        !json.includes(newBase)
      );
    }
  );

  // 2. fetchItems stops with BASE_DIR_MISMATCH before replaying .pending or writing to oldBase
  let downloaded = false;
  await assert.rejects(
    fetchItems({
      resolvedItems: [nextItem],
      manifestPath,
      courseMapPath: fixtureMapPath,
      destRoot: newBase,
      downloader: async () => {
        downloaded = true;
        return { buffer: Buffer.from("should-not-download"), contentType: "text/plain" };
      },
    }),
    (err) =>
      err.code === "BASE_DIR_MISMATCH" &&
      err.details?.reason === "base_dir_mismatch" &&
      err.details?.pending_exists === true &&
      !("pending_path" in (err.details || {})) &&
      !JSON.stringify(err.toJSON()).includes(pendingPath)
  );
  assert.equal(downloaded, false);
  assert.equal(fs.existsSync(oldFileDest), false);
  assert.equal(fs.existsSync(oldCourseDir), false);
  assert.equal(fs.existsSync(path.join(newBase, "模擬実習3")), false);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(fs.existsSync(pendingPath), true);

  // 3. Public fetchItems (lookup.mjs) also fails fast with BASE_DIR_MISMATCH without touching oldBase
  await assert.rejects(
    fetchItemsPublic({
      resolvedItems: [{ item_id: "site:C1023:cccc00000002" }],
      manifestPath,
      courseMapPath: fixtureMapPath,
      destRoot: newBase,
    }),
    (err) =>
      err.code === "BASE_DIR_MISMATCH" &&
      err.details?.reason === "base_dir_mismatch" &&
      err.details?.pending_exists === true &&
      !("pending_path" in (err.details || {})) &&
      !JSON.stringify(err.toJSON()).includes(pendingPath)
  );
  assert.equal(fs.existsSync(oldFileDest), false);
  assert.equal(fs.existsSync(pendingPath), true);

  // 4. Direct saveLedger with mismatched root fails in the pure Node ledger commit before writing anything
  assert.throws(
    () => saveLedger(loadLedger(manifestPath), { root: newBase }),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      /Pending journal root/i.test(err.details?.stderr || "") &&
      err.details?.pending_exists === true &&
      !("pending_path" in (err.details || {}))
  );
  assert.equal(fs.existsSync(oldFileDest), false);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(fs.existsSync(pendingPath), true);

  // 5. Matching base_dir replays .pending normally and completes the fetch
  const res = await fetchItems({
    resolvedItems: [nextItem],
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot: oldBase,
    downloader: async () => ({ buffer: Buffer.from("new-payload-v2"), contentType: "text/plain" }),
  });
  assert.equal(res.summary.success, 1);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(fs.readFileSync(oldFileDest, "utf8"), pendingBody);
  const finalLedger = loadLedger(manifestPath);
  assert.ok(areRecordedArtifactsPresent(finalLedger.entries["md:501:cccc00000001"]));
  assert.ok(areRecordedArtifactsPresent(finalLedger.entries["md:501:cccc00000002"]));
});

test("Pending journal replay guard: unreadable transaction.json fails with LEDGER_READ_ERROR", (t) => {
  const dir = mkTmp(t);
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");
  const pendingPath = manifestPath + ".pending";
  fs.mkdirSync(pendingPath, { recursive: true });
  fs.writeFileSync(path.join(pendingPath, "transaction.json"), "{ invalid json");

  assert.throws(
    () => assertPendingJournalBaseDirMatches(manifestPath, base),
    (err) =>
      err.code === "LEDGER_READ_ERROR" &&
      err.details?.reason === "invalid_transaction" &&
      err.details?.pending_exists === true &&
      !("pending_path" in (err.details || {})) &&
      !JSON.stringify(err.toJSON()).includes(pendingPath)
  );
});
