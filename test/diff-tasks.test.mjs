import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DedicatedBrowser } from "../src/browser/context.mjs";
import {
  courseMapping,
  loadCourseFolderConfig,
  matchesCourseCode,
  resolveCourseFolder,
  taskCourseCode,
} from "../src/core/config.mjs";
import { compareTasks, diffTasks } from "../src/layers/diff-tasks.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";

const siteUrl = "https://courses.example.test/sample-course/";
const siteHtml = `
  <table><tr><th>回</th><th>テーマ</th><th>内容</th><th>提出期限</th><th>スライド</th></tr>
  <tr><td>10 (2026/12/02)</td><td>レポート</td><td>説明</td><td>2026/12/07</td>
  <td><a href="./10.pdf">PDF</a></td></tr></table>`;

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function makeFixture(t, { courses, siteCourse }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r2-f5-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseDir = path.join(root, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = path.join(root, "course-folders.json");
  writeJson(courseMapPath, { version: 1, base_dir: baseDir, courses });
  const courseSitesPath = path.join(root, "course-sites.json");
  writeJson(courseSitesPath, {
    courses: [{ course_url: siteUrl, parser: "logic-schedule", ...siteCourse }],
  });
  const env = {
    HOME: path.join(root, "home"),
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: path.join(root, "config"),
    UNIVERSITY_FETCH_CACHE_DIR: path.join(root, "cache"),
  };
  return {
    courseMapPath,
    courseSitesPath,
    manifestPath: path.join(root, "manifest.json"),
    env,
  };
}

function mockSite(t) {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, siteUrl);
    assert.equal(options.method, "GET");
    return new Response(siteHtml);
  });
}

function moodleVpnFallback() {
  const vpnFallback = async (operation) => operation();
  vpnFallback.preflight = async () => {};
  return vpnFallback;
}

function mockMoodleCourse(t, { courseId = "42", courseName = "Biology", title = "レポート", due = "2026/12/07" } = {}) {
  const origin = "https://cms.cis.k.hosei.ac.jp";
  const rosterUrl = `${origin}/my/courses.php`;
  const courseUrl = `${origin}/course/view.php?id=${courseId}`;
  const itemUrl = `${origin}/mod/assign/view.php?id=1001`;
  const fakeResponse = (url, { html = "", json } = {}) => ({
    url: () => url,
    status: () => 200,
    text: async () => html,
    json: async () => json,
    dispose: async () => {},
  });
  const request = {
    get: async (rawUrl) => {
      if (rawUrl === rosterUrl || rawUrl === courseUrl) {
        return fakeResponse(rawUrl, { html: '<a href="/login/logout.php">Logout</a><script>{"sesskey":"sess"}</script>' });
      }
      throw new Error(`Unexpected Moodle GET ${rawUrl}`);
    },
    post: async (rawUrl, options) => {
      const method = options?.data?.[0]?.methodname;
      if (
        rawUrl.startsWith(`${origin}/lib/ajax/service.php`) &&
        method === "core_course_get_enrolled_courses_by_timeline_classification"
      ) {
        return fakeResponse(rawUrl, {
          json: [{ error: false, data: { courses: [{ id: Number(courseId), fullname: courseName, shortname: courseName }] } }],
        });
      }
      throw new Error(`Unexpected Moodle POST ${rawUrl} (${method})`);
    },
  };
  const topExtracted = {
    results: [{
      id: "module-1001",
      section: "第1回",
      modname: "assign",
      title,
      href: itemUrl,
      availability: `提出期限: ${due}`,
      structuredDates: [`提出期限: ${due}`],
      rawText: `${title} 提出期限: ${due}`,
    }],
    summarySections: [],
    pageWarnings: [],
  };
  const page = { evaluate: async () => topExtracted };
  const browser = {
    request,
    withPage: async (fn) => fn(page, page),
    close: async () => {},
  };
  t.mock.method(DedicatedBrowser, "launch", async () => browser);
}

async function callDiffTasksMcp(isolated, args) {
  const { handleMessage } = createMcpHandler({
    handlers: { diffTasks: (input) => diffTasks({ ...isolated, ...input }) },
  });
  return handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "diff_tasks", arguments: args },
  });
}

function notionRow(overrides = {}) {
  return {
    url: `https://www.notion.so/${"a".repeat(32)}`,
    title: "レポート",
    category: "大学課題",
    status: "進行中",
    formal_due_at: "2026-12-07",
    ...overrides,
  };
}

async function assertCliAndMcpMatch(isolated, { course, notion_tasks, expectedCanonical }) {
  const cli = await diffTasks({ ...isolated, source: "site", course, notion_tasks });
  assert.equal(cli.ok, true);
  assert.deepEqual(cli.counts, {
    matched: 1,
    changed: 0,
    unregistered: 0,
    possibly_cancelled: 0,
    ambiguous: 0,
  });
  assert.equal(cli.matched[0].match_by, "course_and_title");
  assert.equal(cli.matched[0].lms.canonical_course_code, expectedCanonical);
  assert.equal(cli.matched[0].notion.canonical_course_code, expectedCanonical);

  const { handleMessage } = createMcpHandler({
    handlers: { diffTasks: (args) => diffTasks({ ...isolated, ...args }) },
  });
  const { result } = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "diff_tasks", arguments: { source: "site", course, notion_tasks } },
  });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  const mcp = JSON.parse(result.content[0].text);
  assert.equal(mcp.ok, true);
  assert.equal(mcp.error, undefined);
  assert.deepEqual(mcp.counts, cli.counts);
  assert.equal(mcp.matched[0].match_by, "course_and_title");
  assert.equal(mcp.matched[0].lms.canonical_course_code, expectedCanonical);
  assert.equal(mcp.matched[0].notion.canonical_course_code, expectedCanonical);
}

test("P15R2-F5: names-only course-map entry without keys works through diffTasks and MCP diff_tasks", async (t) => {
  mockSite(t);
  const isolated = makeFixture(t, {
    courses: [{ folder: "Example", names: ["Example class"] }],
    siteCourse: { course_code: "C2001", course_name: "Example class" },
  });
  const mappings = loadCourseFolderConfig(isolated.courseMapPath, { env: isolated.env }).courses;
  assert.deepEqual(mappings, [{ folder: "Example", names: ["Example class"] }]);

  await assertCliAndMcpMatch(isolated, {
    course: "C2001",
    notion_tasks: [notionRow({ course_name: "Example class" })],
    expectedCanonical: "C2001",
  });
});

test("P15R2-F5: canonical-only course-map entry without keys works through diffTasks and MCP diff_tasks", async (t) => {
  mockSite(t);
  const isolated = makeFixture(t, {
    courses: [{ canonical_code: "S0009", folder: "Canon" }],
    siteCourse: { course_code: "S0009", course_name: "Site Course" },
  });

  await assertCliAndMcpMatch(isolated, {
    course: "S0009",
    notion_tasks: [notionRow({ course_name: "Canon" })],
    expectedCanonical: "S0009",
  });
});

test("P15R2-F5: canonical_code alias resolution strips webclass: and tolerates missing/non-array keys", () => {
  const task = {
    source: "site",
    course_code: "S0010",
    course_name: "Unrelated site name",
    item_id: "site:S0010:abc",
    item_url: null,
    kind: "assignment",
    title: "レポート",
    due_at: "2026-12-07",
  };
  const row = notionRow({ course_name: "Qualified class", lms_key: null, has_lms_url: false });

  for (const keys of [undefined, null, "webclass:S0010"]) {
    const mappings = [{
      folder: "Qualified",
      names: ["Qualified class"],
      canonical_code: "webclass:S0010",
      ...(keys === undefined ? {} : { keys }),
    }];
    const report = compareTasks(
      { tasks: [task], coverage: [], warnings: [], from: null, to: null, year: null, term: null, metrics: {} },
      [row],
      mappings
    );
    assert.equal(report.ok, true);
    assert.equal(report.counts.matched, 1);
    assert.equal(report.matched[0].notion.canonical_course_code, "S0010");
  }
});

test("P15R2-F5: config helpers tolerate course-map entries missing or with non-array keys", () => {
  const baseDir = path.join(os.tmpdir(), "uf-p15r2-f5-base");
  const mappings = [
    { folder: "Example", names: ["Example class"] },
    { canonical_code: "S0009", folder: "Canon" },
    { canonical_code: "webclass:S0010", folder: "Qualified" },
    { folder: "NullKeys", names: ["Null Keys"], keys: null },
    { folder: "StringKeys", names: ["String Keys"], keys: "webclass:C2001" },
  ];

  for (const mapping of mappings) {
    assert.doesNotThrow(() => courseMapping("site", "C2001", [mapping]));
    assert.doesNotThrow(() => taskCourseCode("site", "C2001", [mapping]));
    assert.doesNotThrow(() => matchesCourseCode("site", "C2001", "C2001", [mapping]));
  }
  assert.equal(courseMapping("site", "C2001", mappings), undefined);
  assert.equal(taskCourseCode("site", "C2001", mappings), "C2001");
  assert.equal(taskCourseCode("webclass", "S0009", mappings), "S0009");
  assert.equal(matchesCourseCode("site", "C2001", "C2001", mappings), true);
  assert.equal(matchesCourseCode("site", "C2001", "C9999", mappings), false);

  const config = { path: "/tmp/course-folders.json", baseDir, courses: mappings };
  const byName = resolveCourseFolder(
    { source: "site", course_code: "C2001", course_name: "Example class" },
    { config }
  );
  assert.equal(byName.folder_name, "Example");
  const byFolder = resolveCourseFolder({ course_name: "Canon" }, { config });
  assert.equal(byFolder.folder_name, "Canon");
  const byNullKeysName = resolveCourseFolder({ course_name: "Null Keys" }, { config });
  assert.equal(byNullKeysName.folder_name, "NullKeys");
  assert.throws(
    () => resolveCourseFolder({ source: "site", course_code: "C2001" }, { config }),
    (error) => error?.code === "UNMAPPED_COURSE"
  );
});

test("P15R3-F7: canonical-only numeric Moodle mapping canonical_code 42 folder Biology matches through diffTasks and MCP diff_tasks", async (t) => {
  mockMoodleCourse(t, { courseId: "42", courseName: "Biology" });
  const isolated = {
    ...makeFixture(t, {
      courses: [{ canonical_code: "42", folder: "Biology" }],
      siteCourse: { course_code: "C2001", course_name: "Example class" },
    }),
    vpnFallback: moodleVpnFallback(),
  };
  const notion_tasks = [notionRow({ course_name: "Biology" })];

  const cli = await diffTasks({ ...isolated, source: "moodle", course: "42", notion_tasks });
  assert.equal(cli.ok, true);
  assert.deepEqual(cli.counts, {
    matched: 1,
    changed: 0,
    unregistered: 0,
    possibly_cancelled: 0,
    ambiguous: 0,
  });
  assert.equal(cli.matched[0].match_by, "course_and_title");
  assert.equal(cli.matched[0].lms.source, "moodle");
  assert.equal(cli.matched[0].lms.course_code, "42");
  assert.equal(cli.matched[0].lms.canonical_course_code, "moodle:42");
  assert.equal(cli.matched[0].notion.canonical_course_code, "moodle:42");

  const { result } = await callDiffTasksMcp(isolated, {
    source: "moodle",
    course: "42",
    notion_tasks,
  });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  const mcp = JSON.parse(result.content[0].text);
  assert.equal(mcp.ok, true);
  assert.equal(mcp.error, undefined);
  assert.deepEqual(mcp.counts, cli.counts);
  assert.equal(mcp.matched[0].match_by, "course_and_title");
  assert.equal(mcp.matched[0].lms.canonical_course_code, "moodle:42");
  assert.equal(mcp.matched[0].notion.canonical_course_code, "moodle:42");
});

test("P15R3-F7: numeric WebClass vs Moodle identities stay distinct with canonical-only mappings", () => {
  const moodleOnly = [{ canonical_code: "42", folder: "Biology" }];
  const moodleConfig = { path: "/tmp/course-folders.json", baseDir: "/tmp", courses: moodleOnly };

  assert.deepEqual(courseMapping("moodle", "42", moodleOnly), moodleOnly[0]);
  assert.equal(courseMapping("webclass", "42", moodleOnly), undefined);
  assert.equal(taskCourseCode("moodle", "42", moodleOnly), "moodle:42");
  assert.equal(taskCourseCode("webclass", "42", moodleOnly), "42");
  assert.equal(taskCourseCode("site", "42", moodleOnly), "42");
  assert.equal(matchesCourseCode("moodle", "42", "moodle:42", moodleOnly), true);
  assert.equal(matchesCourseCode("moodle", "42", "42", moodleOnly), true);
  assert.equal(matchesCourseCode("webclass", "42", "moodle:42", moodleOnly), false);
  assert.equal(matchesCourseCode("moodle", "42", "webclass:42", moodleOnly), false);
  assert.equal(resolveCourseFolder({ source: "moodle", course_code: "42" }, { config: moodleConfig }).folder_name, "Biology");
  assert.throws(
    () => resolveCourseFolder({ source: "webclass", course_code: "42" }, { config: moodleConfig }),
    (error) => error?.code === "UNMAPPED_COURSE"
  );

  const collision = [
    { canonical_code: "42", folder: "Biology" },
    { canonical_code: "webclass:42", folder: "Web42" },
  ];
  const collisionConfig = { path: "/tmp/course-folders.json", baseDir: "/tmp", courses: collision };
  assert.equal(taskCourseCode("moodle", "42", collision), "moodle:42");
  assert.equal(taskCourseCode("webclass", "42", collision), "42");
  assert.equal(matchesCourseCode("moodle", "42", "webclass:42", collision), false);
  assert.equal(matchesCourseCode("webclass", "42", "moodle:42", collision), false);
  assert.equal(resolveCourseFolder({ source: "moodle", course_code: "42" }, { config: collisionConfig }).folder_name, "Biology");
  assert.equal(resolveCourseFolder({ source: "webclass", course_code: "42" }, { config: collisionConfig }).folder_name, "Web42");

  const moodleTask = {
    source: "moodle",
    course_code: "42",
    course_name: "Biology",
    item_id: "moodle:42:1001",
    item_url: null,
    kind: "assignment",
    title: "レポート",
    due_at: "2026-12-07",
  };
  const webclassTask = {
    source: "webclass",
    course_code: "42",
    course_name: "Web42",
    item_id: "webclass:42:1001",
    item_url: null,
    kind: "assignment",
    title: "レポート",
    due_at: "2026-12-07",
  };
  const biologyRow = notionRow({ course_name: "Biology", lms_key: null, has_lms_url: false });
  const web42Row = notionRow({
    url: `https://www.notion.so/${"b".repeat(32)}`,
    course_name: "Web42",
    lms_key: null,
    has_lms_url: false,
  });
  const report = compareTasks(
    { tasks: [moodleTask, webclassTask], coverage: [], warnings: [], from: null, to: null, year: null, term: null, metrics: {} },
    [biologyRow, web42Row],
    collision
  );
  assert.equal(report.ok, true);
  assert.deepEqual(report.counts, {
    matched: 2,
    changed: 0,
    unregistered: 0,
    possibly_cancelled: 0,
    ambiguous: 0,
  });
  assert.deepEqual(
    report.matched.map((entry) => [entry.lms.source, entry.lms.canonical_course_code, entry.notion.canonical_course_code]).sort(),
    [["moodle", "moodle:42", "moodle:42"], ["webclass", "42", "42"]]
  );

  const mismatched = compareTasks(
    { tasks: [webclassTask], coverage: [], warnings: [], from: null, to: null, year: null, term: null, metrics: {} },
    [biologyRow],
    moodleOnly
  );
  assert.equal(mismatched.ok, true);
  assert.equal(mismatched.counts.matched, 0);
  assert.equal(mismatched.counts.unregistered, 1);
  assert.equal(mismatched.unregistered[0].lms.canonical_course_code, "42");
});

test("P15R3-F7: numeric WebClass vs Moodle collision safety holds through diffTasks and MCP diff_tasks", async (t) => {
  mockMoodleCourse(t, { courseId: "42", courseName: "Biology" });
  const isolated = {
    ...makeFixture(t, {
      courses: [
        { canonical_code: "42", folder: "Biology" },
        { canonical_code: "webclass:42", folder: "Web42" },
      ],
      siteCourse: { course_code: "C2001", course_name: "Example class" },
    }),
    vpnFallback: moodleVpnFallback(),
  };

  for (const [label, notion_tasks, expected] of [
    [
      "moodle-name",
      [notionRow({ course_name: "Biology" })],
      { counts: { matched: 1, changed: 0, unregistered: 0, possibly_cancelled: 0, ambiguous: 0 }, canonical: "moodle:42" },
    ],
    [
      "webclass-only",
      [notionRow({ url: `https://www.notion.so/${"c".repeat(32)}`, course_name: "Web42" })],
      { counts: { matched: 0, changed: 0, unregistered: 1, possibly_cancelled: 0, ambiguous: 0 }, canonical: "42" },
    ],
    [
      "qualified-webclass",
      [notionRow({ url: `https://www.notion.so/${"d".repeat(32)}`, course_code: "webclass:42" })],
      { counts: { matched: 0, changed: 0, unregistered: 1, possibly_cancelled: 0, ambiguous: 0 }, canonical: "42" },
    ],
  ]) {
    const cli = await diffTasks({ ...isolated, source: "moodle", course: "42", notion_tasks });
    assert.equal(cli.ok, true, label);
    if (expected.counts.matched === 1) {
      assert.deepEqual(cli.counts, expected.counts, label);
      assert.equal(cli.matched[0].lms.canonical_course_code, expected.canonical, label);
      assert.equal(cli.matched[0].notion.canonical_course_code, expected.canonical, label);
    } else {
      assert.equal(cli.counts.matched, expected.counts.matched, label);
      assert.equal(cli.counts.unregistered, expected.counts.unregistered, label);
      assert.equal(cli.unregistered[0].lms.canonical_course_code, "moodle:42", label);
    }

    const { result } = await callDiffTasksMcp(isolated, {
      source: "moodle",
      course: "42",
      notion_tasks,
    });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    const mcp = JSON.parse(result.content[0].text);
    assert.equal(mcp.ok, true, label);
    assert.deepEqual(mcp.counts, cli.counts, label);
    if (expected.counts.matched === 1) {
      assert.equal(mcp.matched[0].lms.canonical_course_code, expected.canonical, label);
      assert.equal(mcp.matched[0].notion.canonical_course_code, expected.canonical, label);
    } else {
      assert.equal(mcp.unregistered[0].lms.canonical_course_code, "moodle:42", label);
    }
  }
});
