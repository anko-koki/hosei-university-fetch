import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { courseSnapshotPath } from "../src/core/course-snapshots.mjs";
import { getCourseUpdates } from "../src/index.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";

const site = { source: "site", course_code: "C1023", course_name: "模擬講義入門", course_url: "https://example.test/logic/" };
const other = { ...site, course_code: "J0420", course_url: "https://example.test/other/" };
const item = (item_id, title, url = "https://example.test/file.pdf", kind_hint = "file") =>
  ({ item_id, title, url, kind_hint });
const listing = (...items) => ({ items, warnings: [] });

async function fixture(t, list, courses = [site]) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "university-fetch-updates-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { source: "site", snapshotDir: path.join(dir, "snapshots"), manifestPath: path.join(dir, "manifest.json"), courseMapPath: fixtureMapPath };
  const readers = { site: { roster: () => ({ courses, warnings: [] }), list } };
  return {
    options, readers,
    file: courseSnapshotPath(options.snapshotDir, site),
    run: (at, args = {}) => getCourseUpdates({ ...options, ...args }, { readers, now: () => new Date(at) }),
  };
}

const first = "2026-12-01T00:00:00.000Z";
const second = "2026-12-02T00:00:00.000Z";
const third = "2026-12-03T00:00:00.000Z";

test("first successful listing creates a course baseline and a repeat produces no candidates", async t => {
  const { file, run } = await fixture(t, () => listing(item("keep", "教材")),
    [{ ...site, course_name: "模擬講義入門 (2026-秋学期-水2)" }]);
  const result = await run(first, { course: "ｃ１０２３" });
  assert.deepEqual(result.candidates, []);
  assert.equal(result.coverage[0].status, "baseline_created");
  const repeat = await run(second, { course: "模擬講義入門" });
  assert.deepEqual(repeat.candidates, []);
  assert.equal(repeat.coverage[0].status, "compared");
  assert.equal(repeat.coverage[0].previous_checked_at, first);
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.revision, 2);
  assert.equal(snapshot.checked_at, second);
  assert.deepEqual(snapshot.items.keep, { title: "教材", available: true, first_seen_at: first });
});

test("next_steps fetch suggestion only includes new candidates with a fetchable URL", async t => {
  const fetchable = item("site:C1023:aaaaaaaaaaaa", "通常教材");
  const invisible = item("site:C1023:bbbbbbbbbbbb", "限定公開", "", "file");
  const label = item("site:C1023:cccccccccccc", "ラベル", "", "label");
  let listed = [];
  const { run } = await fixture(t, () => listing(...listed));
  await run(first);
  listed = [fetchable, invisible, label];
  const result = await run(second);
  assert.deepEqual(
    result.candidates.map(candidate => [candidate.item_id, candidate.kind, candidate.available]).sort(),
    [
      [fetchable.item_id, "added", true],
      [invisible.item_id, "added", false],
      [label.item_id, "added", null],
    ].sort()
  );
  const suggestion = result.next_steps.find(step => step.kind === "fetch_suggestion");
  assert.ok(suggestion);
  assert.deepEqual(suggestion.item_ids, [fetchable.item_id]);
  assert.equal(suggestion.item_ids.includes(invisible.item_id), false);
  assert.equal(suggestion.item_ids.includes(label.item_id), false);
});

test("invalid runtime config fails before reading course updates", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "university-fetch-updates-runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtimePath = path.join(dir, "runtime.json");
  await writeFile(runtimePath, JSON.stringify({ followup_hints: { mode: "invalid" } }));
  const env = {
    HOME: path.join(dir, "home"),
    UNIVERSITY_FETCH_CONFIG_DIR: path.join(dir, "config"),
    UNIVERSITY_FETCH_CACHE_DIR: path.join(dir, "cache"),
    UNIVERSITY_FETCH_RUNTIME_CONFIG: runtimePath,
  };
  let rosterCalled = false;
  const readers = {
    site: {
      roster: () => {
        rosterCalled = true;
        return { courses: [], warnings: [] };
      },
      list: () => listing(),
    },
  };
  await assert.rejects(
    () => getCourseUpdates({
      source: "site",
      snapshotDir: path.join(dir, "snapshots"),
      manifestPath: path.join(dir, "manifest.json"),
      courseMapPath: fixtureMapPath,
      env,
    }, { readers }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
  assert.equal(rosterCalled, false);
});

test("lists additions, removals, renames and visible-link changes with ledger and timestamp evidence", async t => {
  let listed = listing(item("rename", "旧題"), item("remove", "削除"), item("unlock", "公開", ""),
    item("lock", "非公開"), item("label", "ラベル", "", "label"));
  const { options, run } = await fixture(t, () => listed);
  const manifest = JSON.stringify({ version: 1, entries: {
    rename: { status: "unavailable" }, remove: { artifacts: [] }, add: { artifacts: [] },
  } });
  await writeFile(options.manifestPath, manifest);
  await run(first);
  listed = listing(item("rename", "新題"), item("add", "追加"), item("unlock", "公開"),
    item("lock", "非公開", ""), item("label", "ラベル", undefined, "label"));
  const result = await run(second);
  const byKind = Object.fromEntries(result.candidates.map(candidate => [candidate.kind, candidate]));
  assert.equal(result.candidates.length, 5);
  assert.equal(byKind.added.item_id, "add");
  assert.equal(byKind.added.first_seen_at, second);
  assert.equal(byKind.added.previous_seen_at, null);
  assert.equal(byKind.added.already_fetched, true);
  assert.equal(byKind.removed.item_id, "remove");
  assert.equal(byKind.removed.already_fetched, true);
  assert.equal(byKind.removed.previous_seen_at, first);
  assert.deepEqual(byKind.renamed, {
    source: "site", course_code: "C1023", course_name: "模擬講義入門",
    kind: "renamed", item_id: "rename", title: "新題", previous_title: "旧題",
    first_seen_at: first, previous_seen_at: first, previous_available: true, available: true,
    already_fetched: false,
  });
  assert.equal(byKind.became_available.previous_available, false);
  assert.equal(byKind.became_available.available, true);
  assert.equal(byKind.became_unavailable.previous_available, true);
  assert.equal(byKind.became_unavailable.available, false);
  assert.equal(await readFile(options.manifestPath, "utf8"), manifest);
});

test("failed and incomplete listings preserve the previous snapshot while another course advances", async t => {
  let list = () => listing(item("old", "教材"));
  const { file, run } = await fixture(t, entry => list(entry), [site, other]);
  await run(first);
  const baseline = await readFile(file, "utf8");
  list = entry => {
    if (entry.course_code !== site.course_code) return listing(item("new", "追加"));
    throw Object.assign(new Error("timeout"), { code: "HTTP_ERROR" });
  };
  const failure = await run(second);
  assert.equal(failure.partial, true);
  assert.equal(failure.ok, true);
  assert.deepEqual(failure.coverage.map(row => row.status), ["failed", "compared"]);
  assert.equal(failure.coverage[0].error.code, "HTTP_ERROR");
  assert.equal(await readFile(file, "utf8"), baseline);

  list = () => ({ ...listing(), warnings: [{ code: "MOODLE_SECTION_SUMMARY_NO_LINK" }] });
  const partial = await run(second, { course: site.course_code });
  assert.equal(partial.ok, false);
  assert.equal(partial.coverage[0].error.code, "LISTING_INCOMPLETE");
  assert.deepEqual(partial.candidates, []);
  assert.equal(await readFile(file, "utf8"), baseline);

  list = () => listing(item("new", "追加"));
  const recovered = await run(third, { course: site.course_code });
  assert.deepEqual(recovered.candidates.map(row => row.kind), ["added", "removed"]);
  assert.equal(recovered.candidates[1].previous_seen_at, first);
});

test("a concurrent stale listing is re-read after a newer revision commits", async t => {
  const { promise: blocked, resolve: unblock } = Promise.withResolvers();
  const { promise: entered, resolve: markEntered } = Promise.withResolvers();
  let calls = 0;
  const { file, run } = await fixture(t, async () => {
    calls++;
    if (calls === 2) {
      markEntered();
      await blocked;
      return listing(item("old", "教材"));
    }
    return calls === 1 ? listing(item("old", "教材")) : listing(item("new", "追加"));
  });
  await run(first);
  const slow = run(third);
  await entered;
  try {
    assert.deepEqual((await run(second)).candidates.map(row => row.kind), ["added", "removed"]);
  } finally {
    unblock();
  }
  assert.deepEqual((await slow).candidates, []);
  assert.equal(calls, 4);
  assert.equal(JSON.parse(await readFile(file, "utf8")).revision, 3);
});

test("MCP dispatches course updates and rejects unsupported inputs", async () => {
  const fake = createMcpHandler({ handlers: { getCourseUpdates: async args => ({ ok: true, args }) } });
  const message = args => ({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "get_course_updates", arguments: args },
  });
  const args = { source: "site", course: site.course_code };
  const response = await fake.handleMessage(message(args));
  assert.deepEqual(JSON.parse(response.result.content[0].text).args, args);
  for (const invalid of [{ force: true }, { source: "bad" }, { course: " " }]) {
    const rejected = await createMcpHandler().handleMessage(message(invalid));
    assert.equal(rejected.result.isError, true);
    assert.equal(JSON.parse(rejected.result.content[0].text).error.code, "INVALID_ARGUMENT");
  }
});

test("resolves Moodle courses by mapped canonical course code (C1014, C1012, C1015) against the same baseline", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "university-fetch-moodle-updates-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const snapshotDir = path.join(dir, "snapshots");
  const manifestPath = path.join(dir, "manifest.json");

  const moodleCourses = [
    { source: "moodle", course_code: "502", course_name: "模擬演習2-2026", course_url: "https://cms.cis.k.hosei.ac.jp/course/view.php?id=502" },
    { source: "moodle", course_code: "501", course_name: "模擬実習3-2026", course_url: "https://cms.cis.k.hosei.ac.jp/course/view.php?id=501" },
    { source: "moodle", course_code: "503", course_name: "模擬調査1(教員乙)-2026", course_url: "https://cms.cis.k.hosei.ac.jp/course/view.php?id=503" },
  ];
  const webclassCourses = [
    { source: "webclass", course_code: "C1014", course_name: "模擬演習2 (2026-秋学期-木3)", course_url: "https://hoppii.hosei.ac.jp/webclass/course.php/26_C1014_001/" },
  ];
  const readers = {
    webclass: {
      roster: () => ({ courses: webclassCourses, warnings: [] }),
      list: entry => listing(item(`wc:${entry.course_code}:1`, "シラバス")),
    },
    moodle: {
      roster: () => ({ courses: moodleCourses, warnings: [] }),
      list: entry => listing(item(`md:${entry.course_code}:1`, `${entry.course_name} 配布資料`)),
    },
    site: {
      roster: () => ({ courses: [site], warnings: [] }),
      list: () => listing(item("site:C1023:1", "スライド")),
    },
  };
  const run = (at, args) => getCourseUpdates({ snapshotDir, manifestPath, courseMapPath: fixtureMapPath, ...args }, { readers, now: () => new Date(at) });

  // Create Moodle baseline for 模擬演習2 via numeric course ID "502"
  const baseline = await run(first, { source: "moodle", course: "502" });
  assert.equal(baseline.coverage.length, 1);
  assert.equal(baseline.coverage[0].status, "baseline_created");
  assert.equal(baseline.coverage[0].course_code, "502");
  assert.deepEqual(baseline.candidates, []);

  // Re-query the same Moodle course via canonical course code "C1014" (and full-width normalized form)
  const byCode = await run(second, { source: "moodle", course: "C1014" });
  assert.equal(byCode.coverage.length, 1);
  assert.equal(byCode.coverage[0].status, "compared");
  assert.equal(byCode.coverage[0].course_code, "502");
  assert.equal(byCode.coverage[0].previous_checked_at, first);
  assert.deepEqual(byCode.candidates, []);

  const byFullWidth = await run(third, { source: "moodle", course: "ｃ１０１４" });
  assert.equal(byFullWidth.coverage[0].status, "compared");
  assert.equal(byFullWidth.coverage[0].course_code, "502");
  assert.deepEqual(byFullWidth.candidates, []);

  const file = courseSnapshotPath(snapshotDir, moodleCourses[0]);
  assert.equal(JSON.parse(await readFile(file, "utf8")).revision, 3);

  // Other Moodle courses in the fixture
  const prog = await run(first, { source: "moodle", course: "C1012" });
  assert.equal(prog.coverage[0].status, "baseline_created");
  assert.equal(prog.coverage[0].course_code, "501");

  const stats = await run(first, { source: "moodle", course: "C1015" });
  assert.equal(stats.coverage[0].status, "baseline_created");
  assert.equal(stats.coverage[0].course_code, "503");

  // Cross-source lookup with source="all" and course="C1014" matches WebClass and Moodle, no_match on site
  const across = await run(third, { source: "all", course: "C1014" });
  assert.deepEqual(
    across.coverage.map(row => ({ source: row.source, course_code: row.course_code ?? null, status: row.status })),
    [
      { source: "webclass", course_code: "C1014", status: "baseline_created" },
      { source: "moodle", course_code: "502", status: "compared" },
      { source: "site", course_code: null, status: "no_match" },
    ],
  );

  // Unknown course code still reports COURSE_NOT_FOUND and leaves existing snapshot intact
  const beforeMissing = await readFile(file, "utf8");
  const missing = await run(third, { source: "moodle", course: "J9999" });
  assert.equal(missing.coverage[0].status, "failed");
  assert.equal(missing.coverage[0].error.code, "COURSE_NOT_FOUND");
  assert.equal(await readFile(file, "utf8"), beforeMissing);
});

test("partial Moodle state and collapsed section reads never publish false removals", async t => {
  const { parseMoodleCourseState } = await import("../src/sources/moodle.mjs");
  let listed = listing(item("old", "教材"));
  const { run, file } = await fixture(t, () => listed);
  await run(first);
  const previous = await readFile(file, "utf8");
  listed = parseMoodleCourseState({
    section: [{ cmlist: [1, 2] }],
    cm: [{ id: 1, module: "resource", name: "授業", url: "https://example.test/file" }],
  }, { courseCode: "502", courseName: "授業" });
  assert.equal(listed.items.length, 1);
  assert.equal(listed.warnings[0].code, "MOODLE_COURSE_STATE_INCOMPLETE");
  for (const code of ["MOODLE_COURSE_STATE_INCOMPLETE", "MOODLE_SECTION_INCOMPLETE", "WEBCLASS_NO_TIMELINE_ITEMS"]) {
    listed.warnings = [{ code }];
    const update = await run(second);
    assert.equal(update.coverage[0].error.code, "LISTING_INCOMPLETE");
    assert.deepEqual(update.candidates, []);
    assert.equal(await readFile(file, "utf8"), previous);
  }
});

test("course snapshot comparison uses scrubbed titles on both reads", async t => {
  const { file, run } = await fixture(t, () => listing(item("a", "token=TEST_ONLY")),
    [{ ...site, course_name: "教材 sesskey=TEST_ONLY" }]);
  await run(first);
  assert.doesNotMatch(await readFile(file, "utf8"), /TEST_ONLY/);
  assert.deepEqual((await run(second)).candidates, []);
});
