import { fixtureMapPath, fixtureTimetablePath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { authorizeRequest, createAudit } from "../src/core/safety.mjs";
import { DedicatedBrowser, ReadOnlyPage } from "../src/browser/context.mjs";
import { canonicalDue, dateMentions } from "../src/core/dates.mjs";
import { diffTasks, getDueItems, getTimetable, listItems, sweepDueText } from "../src/index.mjs";
import { collectDue, courseAcademicPeriod, mergeCandidates, moodleDetailTargets, parseLmsItem, sweepBody } from "../src/layers/due.mjs";
import { compareTasks } from "../src/layers/diff-tasks.mjs";
import { parseSyllabus } from "../src/layers/timetable.mjs";
import { checkMoodleLoggedIn, clearMoodleCaches, getRecentMoodleCourseSnapshot, listMoodleCourses, listMoodleItems, listMoodleItemsWithPage } from "../src/sources/moodle.mjs";
import { fetchWebClassNotices, listWebClassItemsWithPage, mapWebClassKindHint, normalizeWebClassRawItems } from "../src/sources/webclass.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";

const courseUrl = "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1023_2_portal_x/login";
async function isolatedOptions(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "university-fetch-cross-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return { manifestPath: path.join(dir, "manifest.json"), courseMapPath: fixtureMapPath };
}
const base = {
  item_id: "wc:C1023:abc", source: "webclass", course_name: "模擬講義入門（2026-秋学期）",
  course_code: "C1023", canonical_course_code: "C1023", kind: "assignment",
  course_url: courseUrl, url: courseUrl, item_url: null, section: "第10回", title: "レポート",
};

test("dates preserve Tokyo, date-only evidence, invalid days, and unknown year", () => {
  assert.deepEqual(dateMentions("期限：2026年 12月 7日(月曜日) 10:40").map(x => x.due_at), ["2026-12-07T10:40:00+09:00"]);
  assert.deepEqual(dateMentions("Due: Monday, 7 December 2026, 10:40 PM").map(x => x.due_at), ["2026-12-07T22:40:00+09:00"]);
  assert.equal(dateMentions("2026-02-30").length, 0);
  assert.equal(dateMentions("12月4日")[0].due_at, null);
  assert.equal(canonicalDue("2026-12-07 01:40:00Z"), "2026-12-07T10:40:00+09:00");
  assert.equal(canonicalDue("2026-12-07"), "2026-12-07");
});

test("body dates stay verification candidates and relative dates use observed sessions", () => {
  const evidence = { text: "次回授業までに提出。\n1月8日までに提出。\n公開日は2026年11月11日。", url: courseUrl, location: "description" };
  const sessions = [{ date: "2026-12-02", section: "第10回" }, { date: "2026-12-16", section: "第11回" }];
  const results = sweepBody(base, [evidence], sessions);
  assert.deepEqual(results.map(r => [r.due_at, r.verify, r.candidate_kind]), [
    ["2026-12-16", true, "submission_deadline"], ["2027-01-08", true, "submission_deadline"],
    ["2026-11-11", true, "start"],
  ]);
  assert.equal(results[0].evidence.excerpt, "次回授業までに提出");
  assert.equal(sweepBody(base, [evidence])[0].due_at, null);
});

test("Moodle official due and submission status stay separate from conflicting prose", () => {
  const item = { kind_hint: "assignment", source: "moodle", title: base.title, availability: "" };
  const resolved = {
    metadata: { dates: ["開始: 2026/12/01 9:00", "期限: 2026/12/07 10:40"], submission_status: "評定のために提出済み" },
    artifacts: [{ kind: "info", inline_content: "# レポート\n\n## 説明\n\n2026年12月8日までに提出。\n" }],
  };
  const result = parseLmsItem(item, { ...base, source: "moodle" }, resolved, { entries: {} }, [], true);
  assert.equal(result.due.due_at, "2026-12-07T10:40:00+09:00");
  assert.equal(result.due.submission_status, "submitted");
  assert.deepEqual(result.candidates.map(r => [r.due_at, r.verify]), [["2026-12-08", true]]);
  const sweep = parseLmsItem(item, { ...base, source: "moodle" }, resolved, { entries: {} }, [], true, { sweepOnly: true });
  assert.deepEqual(sweep.candidates, []);
});

test("timetable enforces exact syllabus identity, persists cache and applies date-scoped override", async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "university-fetch-syllabus-"));
  t.after(() => rm(cacheDir, { force: true, recursive: true }));
  const listCourses = t.mock.fn(async () => ({
    courses: [
      { course_code: "C1016", course_name: "サンプルシステム2 (2026-秋学期-金1)", schedule_slots: [{ weekday: 5, period: 1 }] },
      { course_code: "C1088", course_name: "模擬共同制作 (2026-秋学期-金3)-_C1088_2_portal_sample", schedule_slots: [{ weekday: 5, period: 3 }] },
      { course_code: "C1020", course_name: "サンプル集中B (2026-秋学期)", schedule_slots: [] },
    ],
  }));
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(new URL(url).origin, "https://syllabus.hosei.ac.jp");
    const params = new URL(url).searchParams;
    const kodo = params.get("kodo_2");
    if (kodo) {
      const fixtureClasses = JSON.parse(await fs.readFile(fixtureTimetablePath, "utf8")).classes;
      const match = fixtureClasses.find(c => c.course_code === kodo && c.syllabus_id);
      if (!match) return new Response(`<h2><span class="jp">（0件）</span></h2><ul></ul>`);
      return new Response(`<h2><span class="jp">（1件）</span></h2><ul><li class="jp"><a href="preview.php?no_id=${match.syllabus_id}&amp;nendo=2026&amp;gakubueng=${match.syllabus_faculty ?? "AK"}"><h3 class="subjectTitle"><span class="jp">${match.course_name}</span></h3><h4><span class="jp">教員</span></h4><div class="subjectListSummary"><p><span class="item jp">授業コード</span>：${match.course_code}</p><p><span class="item jp">開講時期</span>：${match.intensive ? "秋学期集中" : "秋学期授業"}</p></div></a></li></ul>`);
    }
    const id = params.get("no_id");
    const code = { 9100008: "C1020", 9100007: "C1089", 9100009: "C1021" }[id];
    return new Response(`<table>${Object.entries({ "年度": 2026, "授業コード": code, "開講時期": "秋学期",
      "教室名称": "各学部・研究科等の時間割等で確認" }).map(([label, value]) =>
      `<tr><td><span class="jp">${label}</span></td><td>${value}</td></tr>`).join("")}</table>`);
  });
  const opts = { cacheDir, courseMapPath: fixtureMapPath, listCourses };
  const first = await getTimetable({ date: "2026-11-20", ...opts });
  assert.equal(first.schedule_source, "webclass");
  assert.equal(first.classes[0].room, "R308");
  assert.equal(first.classes[0].room_source, "override");
  assert.equal(first.classes[1].room, null);
  assert.equal(first.intensive_unconfirmed[0].course_code, "C1020");
  assert.ok(calls >= 2);
  const second = await getTimetable({ date: "2026-11-20", ...opts });
  assert.equal(second.safety_audit.total_requests, 0);
  assert.equal(second.schedule_cache, "hit");
  assert.equal(second.classes[1].syllabus_cache, "hit");
  assert.equal(listCourses.mock.callCount(), 1);
  const cancelled = await getTimetable({ date: "2026-11-11", ...opts });
  assert.deepEqual(cancelled.classes, []);
  assert.equal(cancelled.calendar.status, "no_classes");
  await assert.rejects(getTimetable({ date: "2026-02-30", ...opts }), { code: "INVALID_ARGUMENT" });
});

test("site schedule is read with GET, dates in notices remain candidates, and filtering is inclusive", async t => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://courses.example.test/sample-course/");
    assert.equal(options.method, "GET");
    return new Response(`<p>提出期限は2026年12月7日。</p>
      <table><tr><th>回</th><th>テーマ</th><th>内容</th><th>スライド</th></tr>
      <tr><td>2 (2026/12/04)</td><td>講義</td><td>次回までに提出。</td><td><a href="./2.pdf">PDF</a></td></tr>
      <tr><td>3 (2026/12/11)</td><td>講義</td><td>説明</td><td><a href="./3.pdf">PDF</a></td></tr></table>`);
  });
  const r = await getDueItems({ ...(await isolatedOptions(t)), source: "site", course: "C1023", from: "2026-12-07", to: "2026-12-07" });
  assert.ok(Object.values(r.by_deadline).every(items => items.length === 0));
  assert.equal(r.coverage[0].items, 2);
  assert.deepEqual(r.candidates.map(c => [c.due_at, c.verify]), [["2026-12-07", true]]);
});

test("Notion matching prefers activity links, flags changed dates, and does not infer cancellation from partial scans", () => {
  const shared = { ...base, source: "moodle", course_name: "模擬演習2-2026", course_code: "502",
    canonical_course_code: "C1014", submission_status: "unknown" };
  const url1 = "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=1";
  const tasks = [
    { ...shared, item_id: "md:502:abc", item_url: url1, title: "L01", due_at: "2026-12-07" },
    { ...shared, item_id: "md:502:def", item_url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=3", title: "L02", due_at: null },
  ];
  const rows = [
    { url: "one", title: "第1回レポート", course_code: "C1014", category: "大学課題",
      status: "未着手", formal_due_at: "2026-12-06", lms_key: "moodle:/mod/assign/view.php:1" },
    { url: "two", title: "第2回レポート", course_code: "C1014", category: "大学課題",
      status: "未着手", formal_due_at: null, lms_key: "moodle:/mod/assign/view.php:2" },
    { url: "three", title: "L02", course_code: "C1014", category: "大学課題",
      status: "取り下げ", formal_due_at: null, lms_key: null },
  ];
  const report = complete => compareTasks({ tasks, warnings: [],
    coverage: [{ source: "moodle", canonical_course_code: "C1014", listed: true, items: 8, complete, activity_presence_complete: complete }] }, rows, [{ keys: ["webclass:C1014", "moodle:502"] }]);
  assert.deepEqual(report(false).changed[0].reasons, ["formal_deadline_changed", "title_differs"]);
  assert.equal(report(false).unregistered.length, 0);
  assert.equal(report(false).possibly_cancelled.length, 0);
  assert.equal(report(true).possibly_cancelled[0].notion.url, "two");
});

test("only the scoped WebClass notice GET can pass the existing audit gate", () => {
  const url = courseUrl.replace("/login", "/api/timeline/messages");
  const audit = createAudit();
  assert.throws(() => authorizeRequest(audit, url, "GET"), { code: "SAFETY_VIOLATION" });
  assert.doesNotThrow(() => authorizeRequest(audit, url, "GET", null, { webClassTimeline: true }));
  for (const [target, method] of [[url, "POST"], [url + "?markread=1", "GET"], [url.replace("messages", "get-user-postable"), "GET"]]) {
    assert.throws(() => authorizeRequest(audit, target, method, null, { webClassTimeline: true }), { code: "SAFETY_VIOLATION" });
  }
});

test("MCP rejects hidden paths and malformed Notion snapshots before network access", async () => {
  const { handleMessage } = createMcpHandler();
  for (const [name, args] of [
    ["get_timetable", { cacheDir: "/etc" }], ["get_due_items", { days: 367 }],
    ["sweep_due_text", { source: "bad" }], ["diff_tasks", { notion_tasks: [{ url: "https://evil.invalid/" }] }],
  ]) {
    const { result } = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error.code, "INVALID_ARGUMENT");
  }
});

test("site's explicit year and deadline column are sufficient without body sweep", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(`
    <table><tr><th>回</th><th>テーマ</th><th>内容</th><th>提出期限</th><th>スライド</th></tr>
    <tr><td>2 (2026/12/04)</td><td>レポート</td><td>説明</td><td>2026/12/07</td><td><a href="./2.pdf">PDF</a></td></tr></table>`));
  const r = await getDueItems({ ...(await isolatedOptions(t)), source: "site", course: "C1023", include_body: false });
  assert.equal(r.by_course.C1023[0].due_at, "2026-12-07");
  assert.equal(r.by_course.C1023[0].evidence.location, "schedule_deadline_column");
  assert.deepEqual(r.candidates, []);
});

test("MCP diff_tasks matches site schedules by course and title and site materials by URL", async t => {
  const siteUrl = "https://courses.example.test/sample-course/";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, siteUrl);
    assert.equal(options.method, "GET");
    return new Response(`
      <table><tr><th>回</th><th>テーマ</th><th>内容</th><th>提出期限</th><th>スライド</th></tr>
      <tr><td>10 (2026/12/02)</td><td>レポート</td><td>説明</td><td>2026/12/07</td>
      <td><a href="./10.pdf">PDF</a><a href="./10.tex">TeX</a></td></tr></table>`);
  });
  t.mock.method(DedicatedBrowser, "launch", () => assert.fail("Site diff should not launch a browser"));
  const row = { category: "大学課題", status: "進行中", course_code: "site:C1023" };
  const notion_tasks = [
    { ...row, url: `https://www.notion.so/${"1".repeat(32)}`, title: "レポート", formal_due_at: "2026-12-06" },
    { ...row, url: `https://www.notion.so/${"2".repeat(32)}`, title: "第10回 レポート (10.pdf)", lms_url: siteUrl + "10.pdf#page=2" },
    { ...row, url: `https://www.notion.so/${"3".repeat(32)}`, title: "別のレポート", lms_url: siteUrl + "absent.pdf" },
  ];
  const isolated = await isolatedOptions(t);
  const { handleMessage } = createMcpHandler({
    handlers: { diffTasks: args => diffTasks({ ...isolated, ...args }) },
  });
  const listing = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.ok(listing.result.tools.find(tool => tool.name === "diff_tasks").inputSchema.properties.source.enum.includes("site"));
  const { result } = await handleMessage({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "diff_tasks", arguments: { source: "site", course: "C1023", notion_tasks } },
  });
  const diff = JSON.parse(result.content[0].text);
  assert.equal(diff.ok, true);
  assert.deepEqual(diff.counts, { matched: 1, changed: 1, unregistered: 0, possibly_cancelled: 0, ambiguous: 0 });
  assert.equal(diff.matched[0].match_by, "activity_url");
  assert.equal(diff.matched[0].lms.source, "site");
  assert.equal(diff.changed[0].match_by, "course_and_title");
  assert.deepEqual(diff.changed[0].reasons, ["formal_deadline_changed"]);
});

test("notice pagination is bounded, uses GET with no redirects, and preserves body evidence", async () => {
  const seen = [];
  const request = { get: async (url, options) => {
    const page = seen.push(url);
    assert.equal(options.maxRedirects, 0);
    return {
      ok: () => true, status: () => 200, dispose: async () => {},
      json: () => ({ status: "OK", requestPage: page, totalPages: 2, records: [{
        id: String(page), message_info: { text: "締切は12月7日<br>までです。<script>forbidden</script>" },
      }] }),
    };
  } };
  const result = await fetchWebClassNotices(request, courseUrl);
  assert.equal(result.complete, true);
  assert.equal(result.notices[0].text, "締切は12月7日\nまでです。");
  assert.equal(result.notices[1].id, "2");
  assert.equal(new URL(seen[1]).search, "?page=2");
});

test("only source-specific structured fields are formal deadlines", () => {
  const ledger = { entries: {} };
  const moodle = { kind_hint: "assignment", source: "moodle", title: base.title, availability: "終了: 2026/12/07 10:40" };
  const result = parseLmsItem(moodle, base, { metadata: { dates: ["終了日時: 2026/12/08 11:00"] } }, ledger, [], false);
  assert.equal(result.due, null);
  assert.deepEqual(result.candidates.map(x => x.candidate_kind), ["unknown", "unknown"]);
  const availability = "期限: 2026/12/07 10:40";
  assert.equal(parseLmsItem({ ...moodle, availability }, base, null, ledger, [], false).due, null);
  assert.ok(parseLmsItem({ ...moodle, availability, structured_dates: [availability] }, base, null, ledger, [], false).due);
  const webclass = { ...moodle, source: "webclass", url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?cid=1",
    availability: "期限: 2026/12/07 10:40" };
  assert.equal(parseLmsItem(webclass, base, null, ledger, [], false).due, null);
  webclass.availability = "提出期限: 2026/12/07 10:40";
  assert.equal(parseLmsItem(webclass, base, null, ledger, [], false).due.due_at, "2026-12-07T10:40:00+09:00");
});

test("mixed-date body text classifies each nearby label and groups matching evidence", () => {
  const documents = [
    { location: "item_listing", text: "開始予定：2026年12月1日 09:00 期限：2026年12月7日 10:40" },
    { location: "description", text: "提出期限は2026/12/07 10:40。PDFの公開期限は2026年12月9日。終了：2026年12月9日。" },
    { location: "description", text: "利用可能期間 2026/12/04 - 2026/12/10。" },
  ];
  const results = mergeCandidates(sweepBody(base, documents));
  assert.deepEqual(results.map(x => [x.due_at, x.candidate_kind]), [
    ["2026-12-01T09:00:00+09:00", "start"],
    ["2026-12-07T10:40:00+09:00", "submission_deadline"],
    ["2026-12-09", "availability_end"],
    ["2026-12-09", "unknown"],
    ["2026-12-10", "availability_end"],
  ]);
  assert.deepEqual(results[1].evidence_list.map(x => x.location), ["item_listing", "description"]);
});

test("WebClass uses only real item links and preserves explicit deadlines over listed availability", () => {
  const url = "https://lms2025.hosei.ac.jp/webclass/do_contents.php?cid=1";
  const period = "利用可能期間：2026/12/01 09:00 ～ 2026/12/09 23:59";
  const item = { source: "webclass", kind_hint: "assignment", title: base.title, availability: `詳細 / ${period} / ${period}` };
  const resolved = { artifacts: [{ kind: "info", inline_content: `## 説明\n${period}。提出期限：2026/12/08` }] };
  const parse = (overrides, info = base) => parseLmsItem({ ...item, ...overrides }, info, resolved, { entries: {} }, [], true);
  for (const unusable of ["", "javascript:void(0)", courseUrl + "#", "mailto:test@example.org",
    courseUrl + "?view=1", courseUrl + "?acs_=session&view=1#section"]) {
    const result = parse({ url: unusable });
    assert.equal(result.due, null);
    assert.deepEqual(result.candidates, []);
  }
  const result = parse({ kind_hint: "unknown", type_label: "提出フォーム" }, { ...base, item_url: url });
  assert.equal(result.due.deadline_basis, "availability_end");
  assert.equal(result.due.due_at, "2026-12-09T23:59:00+09:00");
  assert.equal(result.due.item_url, url);
  assert.deepEqual(result.candidates.map(x => x.due_at), ["2026-12-08"]);
  const explicit = parse({ url, availability: `${period} / 提出期限: 2026/12/07 10:40` });
  assert.equal(explicit.due.deadline_basis, "explicit_deadline");
  assert.equal(explicit.due.due_at, "2026-12-07T10:40:00+09:00");
  for (const kind_hint of ["unknown", "content"]) {
    const submission = parse({ url, kind_hint, type_label: "提出フォーム",
      availability: `${period} / 提出期限: 2026/12/07 10:40` });
    assert.equal(submission.due.kind, "assignment");
    assert.equal(submission.due.deadline_basis, "explicit_deadline");
    assert.equal(submission.due.due_at, "2026-12-07T10:40:00+09:00");
    assert.ok(submission.candidates.some(x => x.candidate_kind === "availability_end" &&
      x.due_at === "2026-12-09T23:59:00+09:00"));
  }
});

test("WebClass submission categories override URL hints without changing stored item IDs", () => {
  const href = "https://lms2025.hosei.ac.jp/webclass/do_contents.php?cid=1";
  assert.equal(mapWebClassKindHint("提出フォーム"), "assignment");
  assert.equal(mapWebClassKindHint("提出フォーム", href), "assignment");
  const { items } = normalizeWebClassRawItems([{ title: "提出フォーム", category: "提出フォーム", href }], {
    courseCode: "C1023", courseName: base.course_name, ledger: { entries: {} },
  });
  assert.equal(items[0].kind_hint, "assignment");
  assert.equal(items[0].item_id, "wc:C1023:79f91d44db79");
});

test("sweep excludes multiline availability while keeping separate start and submission dates", () => {
  for (const period of [
    "利用可能期間：\n開始：2026/12/01\n終了：2026/12/09",
    "利用可能期間：2026/12/01\n～ 2026/12/09",
    "利用可能期間：\n2026/12/01\n2026/12/09",
    "利用可能期間：開始：2026/12/01 終了：2026/12/09",
  ]) {
    const documents = [{
      text: `${period}\n開始：2026/12/10。提出期限：2026/12/11`,
      location: "description",
    }];
    assert.deepEqual(sweepBody(base, documents, [], { includeAvailability: false })
      .map(x => [x.due_at, x.candidate_kind]),
    [["2026-12-10", "start"], ["2026-12-11", "submission_deadline"]]);
  }
});

test("sweep keeps submissions following a single-date availability cutoff", () => {
  const period = "利用可能期間：2026/12/09まで";
  const sessions = [{ date: "2026-12-02", section: "第10回" }, { date: "2026-12-16", section: "第11回" }];
  for (const [text, due, expression] of [
    [`${period}\n2026/12/11までに提出`, "2026-12-11", "2026/12/11"],
    [`${period}、2026/12/11までに提出`, "2026-12-11", "2026/12/11"],
    [`${period}\n次回授業までに提出`, "2026-12-16", "次回授業まで"],
    [`${period}\n\n2026/12/11までに提出`, "2026-12-11", "2026/12/11"],
    ["利用可能期間：2026/12/11までに提出", "2026-12-11", "2026/12/11"],
  ]) {
    assert.deepEqual(sweepBody(base, [{ text }], sessions, { includeAvailability: false })
      .map(x => [x.due_at, x.candidate_kind, x.evidence.expression]), [[due, "submission_deadline", expression]], text);
  }
  for (const boundary of ["。", "\n\n"]) {
    const text = `利用可能期間：2026/12/09${boundary}2026/12/11まで`;
    assert.deepEqual(sweepBody(base, [{ text }], sessions, { includeAvailability: false })
      .map(x => x.due_at), ["2026-12-11"]);
  }
});

test("sweep does not misread next-date prefix labels as submission suffixes", () => {
  for (const text of [
    "利用可能期間：2026/12/01 締切は2026/12/11",
    "利用可能期間：2026/12/01 締め切りは2026/12/11",
    "利用可能期間：2026/12/01 締切りは2026/12/11",
    "利用可能期間：2026/12/01 締め切り：2026/12/11",
    "利用可能期間：2026/12/01 締切：2026/12/11",
    "利用可能期間：2026/12/01 締切日は2026/12/11",
    "利用可能期間：2026/12/01 締切日時：2026/12/11",
    "利用可能期間：2026/12/01 提出は2026/12/11",
    "利用可能期間：2026/12/01 提出期限は2026/12/11",
    "利用可能期間：2026/12/01 提出期限：2026/12/11",
    "利用可能期間：2026/12/01 提出の締切は2026/12/11",
    "利用可能期間：2026/12/01まで 締切は2026/12/11",
    "利用可能期間：2026/12/01 ～ 2026/12/09 締切は2026/12/11",
    "第1回 2026/12/01 締切は2026/12/11",
  ]) {
    assert.deepEqual(
      sweepBody(base, [{ text }], [], { includeAvailability: false })
        .map(x => [x.due_at, x.candidate_kind]),
      [["2026-12-11", "submission_deadline"]],
      text,
    );
  }
  assert.deepEqual(
    sweepBody(base, [{ text: "第1回 2026/12/01 締切は2026/12/11" }], [], { includeAvailability: true })
      .map(x => [x.due_at, x.candidate_kind]),
    [["2026-12-11", "submission_deadline"]],
  );
  for (const text of [
    "2026/12/11 締切",
    "2026/12/11締め切り",
    "2026/12/11 締切です",
    "2026/12/11 締め切りです",
    "2026/12/11までに提出",
    "2026/12/11 提出",
    "2026/12/11 締切日",
    "2026/12/11 締切（必着）",
  ]) {
    assert.deepEqual(
      sweepBody(base, [{ text }], [], { includeAvailability: false })
        .map(x => [x.due_at, x.candidate_kind]),
      [["2026-12-11", "submission_deadline"]],
      text,
    );
  }
});

test("get promotes linked WebClass chapter tests and surveys while sweep omits availability periods", async t => {
  const activityUrl = id => `https://lms2025.hosei.ac.jp/webclass/do_contents.php?cid=${id}`;
  const period = "利用可能期間 2026/12/01 09:00-2026/12/09 23:59";
  const page = {
    navigate: async () => {},
    waitForCondition: async () => {},
    evaluate: async fn => {
      const source = fn.toString();
      if (source.includes("courseLinkCount")) return { url: "https://lms2025.hosei.ac.jp/webclass/", courseLinkCount: 1 };
      if (source.includes("const anchors =")) return [{ text: "模擬講義入門", href: courseUrl }];
      if (source.includes("isLoginPage")) return { url: courseUrl, isLoginPage: false };
      return { pageWarnings: [], results: [
        { title: "殻項目 提出期限：2026/12/10", category: "レポート", availability: period, section: "第2回 (2026/12/08)" },
        { title: "レポート", category: "レポート", href: activityUrl(1), availability: period },
        { title: "資料", category: "資料", href: activityUrl(2), availability: period },
        { title: "小テスト", category: "テスト", href: activityUrl(3), availability: period },
        { title: "第10回 章末テスト２", category: "自習", href: activityUrl(6), availability: period },
        { title: "第10回 アンケート", category: "アンケート", href: activityUrl(7), availability: period },
        { title: "第10回 応用問題", category: "自習", href: activityUrl(8), availability: period },
        { title: "章末テスト解説", category: "自習", href: activityUrl(9), availability: period },
        { title: "章末テスト", category: "資料", href: activityUrl(10), availability: period },
        { title: "お知らせ：利用可能期間 2026/12/03 ～ 2026/12/06。提出期限：2026/12/11",
          category: "掲示板", href: activityUrl(4) },
        { title: "次回授業までに提出", category: "レポート", href: activityUrl(5), section: "第1回 (2026/12/01)" },
        { title: "コースリンク", category: "提出フォーム", href: courseUrl + "?acs_=session&view=1", availability: period },
      ] };
    },
  };
  t.mock.method(DedicatedBrowser, "launch", async () => ({
    withPage: fn => fn(page),
    close: async () => {},
    webClassTimelineRequest: { get: async () => ({
      ok: () => true, status: () => 200, dispose: async () => {},
      json: async () => ({ status: "OK", totalPages: 0, requestPage: 1, records: [] }),
    }) },
  }));
  const args = { ...(await isolatedOptions(t)), source: "webclass", course: "C1023" };
  const get = await getDueItems(args);
  assert.equal(get.coverage[0].items_excluded_no_url, 2);
  assert.deepEqual(get.by_course.C1023.map(x => [x.title, x.kind, x.due_at, x.deadline_basis]).sort(), [
    ["レポート", "assignment"], ["小テスト", "quiz"], ["第10回 章末テスト２", "quiz"], ["第10回 アンケート", "quiz"],
  ].map(([title, kind]) => [title, kind, "2026-12-09T23:59:00+09:00", "availability_end"]).sort());
  assert.deepEqual(get.candidates.filter(x => x.candidate_kind === "availability_end").map(x => x.due_at),
    ["2026-12-06", ...Array(4).fill("2026-12-09T23:59:00+09:00")]);
  assert.ok(get.candidates.every(x => x.item_url && x.candidate_kind !== "start"));
  const sweep = await sweepDueText(args);
  assert.equal(sweep.coverage[0].items_excluded_no_url, 2);
  assert.deepEqual(sweep.candidates.map(x => [x.due_at, x.candidate_kind]),
    [[null, "submission_deadline"], ["2026-12-11", "submission_deadline"]]);
  for (const result of [get, sweep]) {
    const relative = result.candidates.filter(x => x.title === "次回授業までに提出");
    assert.deepEqual(relative.map(x => [x.due_at, x.evidence.session_anchor]), [[null, "2026-12-01"]]);
  }
  assert.equal(sweep.confirmed, undefined);
});

test("academic scope resolves explicit course metadata and skips unknown courses before fetching", async t => {
  assert.deepEqual(courseAcademicPeriod({ course_name: "科目（2026-春学期）", course_url: courseUrl }), {
    academic_year: 2026, academic_term: "spring",
  });
  assert.deepEqual(courseAcademicPeriod({ course_name: "科目", _shortname: "2026秋期", course_url: "" }), {
    academic_year: 2026, academic_term: "fall",
  });
  assert.deepEqual(courseAcademicPeriod({ course_name: "科目", course_url: courseUrl }), {
    academic_year: 2026, academic_term: null,
  });
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Should not fetch an unknown-term site"); });
  const result = await getDueItems({ ...(await isolatedOptions(t)), source: "site", year: 2026, term: "fall" });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(result.coverage[0].scope, "unknown");
  assert.equal(result.coverage[0].listed, false);
  assert.equal(result.metrics.requests, 0);
});

test("WebClass listing uses its roster link and notices survive a later HTTP failure", async () => {
  const liveUrl = courseUrl + "?acs_=fresh";
  const navigated = [];
  const listed = await listWebClassItemsWithPage({
    navigate: async url => navigated.push(url),
    waitForCondition: async () => {},
    evaluate: async fn => fn.toString().includes("isLoginPage") ?
      { url: liveUrl, isLoginPage: false } : { results: [], pageWarnings: [{ code: "WEBCLASS_NO_TIMELINE_ITEMS" }] },
  }, courseUrl, { entries: {} }, { fromRoster: {
    source: "webclass", course_code: "C1014", course_name: "模擬演習2", course_url: courseUrl, _live_href: liveUrl,
  } });
  assert.deepEqual(navigated, [liveUrl]);
  assert.equal(listed.warnings[0].code, "WEBCLASS_NO_TIMELINE_ITEMS");
  let requests = 0;
  const result = await fetchWebClassNotices({ get: async () => ({
    ok: () => requests === 1, status: () => ++requests === 1 ? 200 : 503, dispose: async () => {},
    json: async () => ({ status: "OK", requestPage: 1, totalPages: 2, records: [{ message: "期限のお知らせ" }] }),
  }) }, courseUrl);
  assert.equal(result.complete, false);
  assert.equal(result.pages_read, 1);
  assert.equal(result.notices[0].text, "期限のお知らせ");
});

test("Moodle detail reads each URL once and skips sufficient structured data for diff", () => {
  const item = { source: "moodle", kind_hint: "assignment", title: "課題", section: "", course_name: "科目-2026",
    url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=17", availability: "期限: 2026/12/07 10:40",
    structured_dates: ["期限: 2026/12/07 10:40"] };
  const listed = { course: { course_url: "https://cms.cis.k.hosei.ac.jp/course/view.php?id=503" },
    items: [item, { ...item, title: "同じ活動" }] };
  assert.deepEqual(moodleDetailTargets(listed, true, false), [item]);
  assert.deepEqual(moodleDetailTargets(listed, false, true), []);
  assert.deepEqual(moodleDetailTargets(listed, false, false), [item]);
});

test("date extraction honors explicit offsets, fractional seconds and Japanese meridiem", () => {
  for (const [text, expected] of [
    ["期限: 2026-12-07T20:00:00Z", "2026-12-08T05:00:00+09:00"],
    ["期限: 2026-12-07T23:59:59.123-04:00", "2026-12-08T12:59:59+09:00"],
    ["期限: 2026-12-07T20:00-0400", "2026-12-08T09:00:00+09:00"],
    ["2026年12月7日 午後 4:00", "2026-12-07T16:00:00+09:00"],
    ["2026年12月7日 午前12時30分", "2026-12-07T00:30:00+09:00"],
  ]) assert.deepEqual(dateMentions(text).map(x => x.due_at), [expected]);
  for (const end of ["2026/12/09", "2026-12-09", "2026年12月9日"]) {
    assert.deepEqual(dateMentions(`2026/12/01 09:00-${end} 23:59`).map(x => x.due_at),
      ["2026-12-01T09:00:00+09:00", "2026-12-09T23:59:00+09:00"]);
  }
});

test("date extraction keeps the start of compact same-day ranges in Tokyo", () => {
  for (const end of ["12:00", "17:00"]) {
    const [mention] = dateMentions(`2026/12/01 09:00-${end}`);
    assert.equal(mention.due_at, "2026-12-01T09:00:00+09:00");
    assert.equal(mention.raw, "2026/12/01 09:00");
  }
  for (const text of ["2026-12-01T09:00-04:00", "2026/12/01 09:00 -04:00"]) {
    assert.equal(dateMentions(text)[0].due_at, "2026-12-01T22:00:00+09:00");
  }
});

test("exact URL is consumed once before title aliases and result groups are exclusive", () => {
  const url = "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=74";
  const task = { ...base, source: "moodle", course_code: "503", item_url: url, due_at: "2026-12-07" };
  const row = { url: "a", category: "大学課題", title: task.title, status: "未着手", course_code: "Ｍｏｏｄｌｅ：５０３",
    formal_due_at: task.due_at, lms_key: "moodle:/mod/assign/view.php:74" };
  const other = { ...task, item_id: "second", item_url: null };
  const mappings = [{ keys: ["webclass:C1015", "moodle:503"] }];
  const comparison = (tasks, rows) => compareTasks({ tasks, coverage: [], warnings: [] }, rows, mappings);
  const result = comparison([other, task], [row]);
  assert.deepEqual(result.counts, { matched: 1, changed: 0, unregistered: 1, possibly_cancelled: 0, ambiguous: 0 });
  assert.equal(result.matched[0].lms.item_id, task.item_id);
  assert.equal(result.matched[0].notion.canonical_course_code, "C1015");
  assert.equal(comparison([task], [{ ...row, course_code: "503", lms_key: null }]).matched[0].match_by, "course_and_title");
  assert.equal(comparison([task, { ...task, item_id: "duplicate" }], [row]).counts.ambiguous, 1);
});

test("presence coverage and a missing activity URL independently suppress cancellation", () => {
  const task = { ...base, source: "moodle", course_code: "502", item_url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=17" };
  const row = { url: "a", category: "大学課題", title: "別の課題", status: "未着手", course_code: "502",
    lms_key: "moodle:/mod/assign/view.php:19" };
  const compare = (tasks, flag) => compareTasks({ tasks, warnings: [], coverage: [{
    source: "moodle", canonical_course_code: "moodle:502", listed: true, complete: true, activity_presence_complete: flag,
  }] }, [row], []);
  assert.equal(compare([task], false).counts.possibly_cancelled, 0);
  assert.equal(compare([{ ...task, item_url: null }], true).counts.possibly_cancelled, 0);
  assert.equal(compare([task], true).counts.possibly_cancelled, 1);
});

test("unconfirmed regular slots stay out of classes on a makeup day", async t => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "university-fetch-makeup-"));
  t.after(() => rm(cacheDir, { force: true, recursive: true }));
  const listCourses = async () => ({
    courses: [
      { course_code: "C1016", course_name: "サンプルシステム2 (2026-秋学期-金1)", schedule_slots: [{ weekday: 5, period: 1 }] },
      { course_code: "C1088", course_name: "模擬共同制作 (2026-秋学期-金3)", schedule_slots: [{ weekday: 5, period: 3 }] },
    ],
  });
  t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
  const result = await getTimetable({ date: "2026-11-13", cacheDir, courseMapPath: fixtureMapPath, listCourses });
  assert.equal(result.calendar.status, "makeup_unconfirmed");
  assert.deepEqual(result.classes, []);
  assert.deepEqual(result.unconfirmed_regular_slots.map(x => x.course_code), ["C1016", "C1089"]);
});

test("invalid Notion page IDs and duplicates identify the exact row and field", async () => {
  const row = { url: "https://www.notion.so/Task-0123456789ab-cdef0123456789abcdef", title: "課題", category: "大学課題", status: "未着手" };
  const valid = { ...row, url: "https://www.notion.so/Task-0123456789abcdef0123456789abcdef" };
  const uuid = { ...row, url: "https://app.notion.com/p/01234567-89ab-cdef-0123-456789abcdef" };
  await assert.rejects(diffTasks({ notion_tasks: [valid, row] }), error => error.code === "INVALID_ARGUMENT" &&
    error.details.path === "notion_tasks[1].url" && /UUID/.test(error.details.reason));
  await assert.rejects(diffTasks({ notion_tasks: [valid, uuid] }), error =>
    error.details.path === "notion_tasks[1].url" && /Duplicate/.test(error.details.reason));
});

test("an academic scope scans only matching roster entries and keeps independent WebClass coverage", async t => {
  const spring = courseUrl.replace("C1023", "C1015");
  const fall = courseUrl.replace("C1023", "C1014");
  const undecided = courseUrl.replace("C1023", "C1019");
  const navigated = [];
  const page = {
    navigate: async url => navigated.push(url),
    waitForCondition: async () => {},
    evaluate: async fn => {
      const source = fn.toString();
      if (source.includes("courseLinkCount")) return { url: "https://lms2025.hosei.ac.jp/webclass/", courseLinkCount: 3 };
      if (source.includes("const anchors =")) return [
        { text: "模擬調査（2026-春学期）", href: spring },
        { text: "模擬演習（2026-秋学期）", href: fall },
        { text: "英語", href: undecided },
      ];
      if (source.includes("isLoginPage")) return { url: courseUrl, isLoginPage: false };
      return { results: [], pageWarnings: [{ code: "WEBCLASS_NO_TIMELINE_ITEMS" }] };
    },
  };
  t.mock.method(DedicatedBrowser, "launch", async () => ({
    withPage: fn => fn(page),
    close: async () => {},
    webClassTimelineRequest: { get: async () => ({
      ok: () => true, status: () => 200, dispose: async () => {},
      json: async () => ({
        status: "OK", totalPages: 1, requestPage: 1, records: [{ message: "提出期限：2026年12月7日" }],
      }),
    }) },
  }));
  const result = await getDueItems({ ...(await isolatedOptions(t)), source: "webclass", year: 2026, term: "fall" });
  assert.deepEqual(navigated, ["https://lms2025.hosei.ac.jp/webclass/", fall]);
  const coverage = Object.fromEntries(result.coverage.map(c => [c.course_code, c]));
  assert.equal(coverage.C1015.scope, "excluded");
  assert.equal(coverage.C1019.scope, "unknown");
  assert.equal(coverage.C1014.listing_complete, false);
  assert.equal(coverage.C1014.activity_presence_complete, false);
  assert.equal(coverage.C1014.notice_coverage.complete, true);
  assert.equal(coverage.C1014.notices, 1);
  assert.equal(result.candidates[0].candidate_kind, "submission_deadline");
  assert.equal(result.metrics.stages.webclass.roster.calls, 1);
  assert.equal(result.metrics.stages.webclass.listing.calls, 1);
});

test("an explicitly configured makeup slot can use a different weekday and period", async t => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "university-fetch-makeup-confirmed-"));
  t.after(() => rm(cacheDir, { force: true, recursive: true }));
  const timetablePath = path.join(cacheDir, "makeup.json");
  const config = JSON.parse(await fs.readFile(fixtureTimetablePath, "utf8"));
  config.calendar.makeup_classes = [{ date: "2026-11-13", course_code: "C1012", period: 4, room: "W123" }];
  await fs.writeFile(timetablePath, JSON.stringify(config));
  const listCourses = async () => ({
    courses: [
      { course_code: "C1012", course_name: "模擬実習3 (2026-秋学期-火2)", schedule_slots: [{ weekday: 2, period: 2 }] },
      { course_code: "C1016", course_name: "サンプルシステム2 (2026-秋学期-金1)", schedule_slots: [{ weekday: 5, period: 1 }] },
      { course_code: "C1088", course_name: "模擬共同制作 (2026-秋学期-金3)", schedule_slots: [{ weekday: 5, period: 3 }] },
    ],
  });
  t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
  const result = await getTimetable({ timetablePath, date: "2026-11-13", cacheDir, courseMapPath: fixtureMapPath, listCourses });
  assert.equal(result.calendar.status, "makeup_scheduled");
  assert.deepEqual(result.classes.map(x => [x.course_code, x.period, x.room, x.class_status]),
    [["C1012", 4, "W123", "makeup_confirmed"]]);
  assert.deepEqual(result.unconfirmed_regular_slots.map(x => x.course_code), ["C1016", "C1089"]);
});

const moodleOrigin = "https://cms.cis.k.hosei.ac.jp";
const moodleCourseUrl = `${moodleOrigin}/course/view.php?id=502`;
const moodleLoginUrl = `${moodleOrigin}/login/index.php`;
const emptyLedger = { entries: {} };
const moodleCourseState = JSON.stringify({
  section: [{ title: "第1回", cmlist: [10] }],
  cm: [{ id: 10, module: "resource", name: "資料1", url: `${moodleOrigin}/mod/resource/view.php?id=10`, uservisible: true }],
});

function moodleResponse(url, { status = 200, html, json, onDispose } = {}) {
  return {
    url: () => url, ok: () => status < 300, status: () => status,
    text: async () => html, json: async () => json, dispose: async () => onDispose?.(),
  };
}

test("Moodle HTTP roster avoids a tab on success and disposes both responses before browser fallback", async () => {
  for (const outcome of ["success", "missing-key", "post-fails", "empty-courses"]) {
    const urls = [];
    const disposed = [];
    const audit = createAudit();
    const page = {
      navigate: async url => { authorizeRequest(audit, url, "GET", null); urls.push(url); },
      waitForCondition: async () => true,
      evaluate: async (fn, calls) => {
        if (fn.toString().includes("hasLogout")) return { hasLogout: true };
        if (calls) return { ok: outcome === "empty-courses", reason: "empty", courses: [] };
        return [{ text: "模擬演習2", href: moodleCourseUrl }];
      },
    };
    const rosterUrl = `${moodleOrigin}/my/courses.php`;
    const cdp = {
      withPage: fn => {
        assert.notEqual(outcome, "success");
        assert.deepEqual(disposed, outcome === "missing-key" ? ["GET"] : ["GET", "POST"]);
        return fn(page);
      },
      request: {
        get: async url => {
          assert.equal(url, rosterUrl);
          authorizeRequest(audit, url, "GET", null);
          return moodleResponse(url, {
            html: outcome === "missing-key" ? "<html>No session key</html>" : '<script>M.cfg = {"sesskey":"roster-key"}</script>',
            onDispose: () => disposed.push("GET"),
          });
        },
        post: async (url, { data }) => {
          authorizeRequest(audit, url, "POST", data);
          assert.equal(new URL(url).searchParams.get("sesskey"), "roster-key");
          return moodleResponse(url, {
            status: outcome === "post-fails" ? 500 : 200,
            json: [{ data: { courses: outcome === "success" ? [{ id: 502, fullname: "模擬演習2", shortname: "2026秋" }] : [] } }],
            onDispose: () => disposed.push("POST"),
          });
        },
      },
    };
    const result = await listMoodleCourses(cdp, { useHttp: true, includeTermHints: true });
    assert.deepEqual(result.courses.map(c => c.course_code), ["502"], outcome);
    assert.deepEqual(disposed, outcome === "missing-key" ? ["GET"] : ["GET", "POST"]);
    if (outcome === "success") {
      assert.equal(result.courses[0]._shortname, "2026秋");
      assert.deepEqual(urls, []);
    } else {
      assert.deepEqual(urls, [rosterUrl, rosterUrl, `${moodleOrigin}/my/index.php`]);
      assert.equal(result.warnings[0].code, "MOODLE_AJAX_COURSE_LIST_FALLBACK");
    }
  }
});

test("Moodle requires a valid empty roster response when both DOM scans are empty", async () => {
  const invalid = { withPage: fn => fn({
    navigate: async () => {}, waitForCondition: async () => true,
    evaluate: async (_fn, calls) => calls ? { ok: true, courses: [{}] } : { hasLogout: true },
  }) };
  await assert.rejects(listMoodleCourses(invalid), { code: "MOODLE_ROSTER_UNRECOGNIZED" });
  for (const ok of [true, false]) {
    const cdp = { withPage: fn => fn({
      navigate: async () => {}, waitForCondition: async () => true,
      evaluate: async (fn, calls) => {
        if (fn.toString().includes("hasLogout")) return { hasLogout: true };
        return calls ? { ok, courses: [] } : [];
      },
    }) };
    if (ok) assert.deepEqual(await listMoodleCourses(cdp), { courses: [], warnings: [] });
    else await assert.rejects(listMoodleCourses(cdp), { code: "MOODLE_ROSTER_UNRECOGNIZED" });
  }
});

function moodleHttpFixture(initialKey, courseId = "502") {
  const calls = [];
  const state = { key: initialKey, html: null, redirect: false, expired: false };
  const cdp = {
    request: {
      get: async url => {
        assert.equal(url, `${moodleOrigin}/course/view.php?id=${courseId}`);
        calls.push("GET");
        return moodleResponse(state.redirect ? moodleLoginUrl : url, {
          html: state.html ?? `<h1>模擬演習2</h1><script>{"sesskey":"${state.key}"}</script>`,
          onDispose: () => calls.push("dispose GET"),
        });
      },
      post: async url => {
        const key = new URL(url).searchParams.get("sesskey");
        calls.push(`POST ${key}`);
        return moodleResponse(url, {
          json: state.expired ? [{ error: true, exception: { errorcode: "invalidsesskey" } }] : [{ data: moodleCourseState }],
          onDispose: () => calls.push("dispose POST"),
        });
      },
    },
    withPage: () => assert.fail("Fast HTTP path should not open a tab"),
  };
  return { cdp, calls, state };
}

test("list_items resolves the mapped Moodle alias C1015 through the same course as 503", async t => {
  const { cdp } = moodleHttpFixture("statistics", "503");
  cdp.guard = { audit: createAudit() };
  cdp.close = async () => {};
  t.mock.method(DedicatedBrowser, "launch", async () => cdp);
  const options = { ...(await isolatedOptions(t)), source: "moodle", vpnFallback: operation => operation() };
  const byCode = await listItems({ ...options, course: "C1015" });
  const byId = await listItems({ ...options, course: "503" });
  assert.equal(byCode.course.course_code, "503");
  assert.deepEqual(byCode.course, byId.course);
  assert.deepEqual(byCode.items, byId.items);
});

test("list_items reports incomplete Moodle data even when an activity survives", async t => {
  const { cdp } = moodleHttpFixture("first");
  cdp.guard = { audit: createAudit() };
  cdp.close = async () => {};
  const state = JSON.parse(moodleCourseState);
  state.section[0].cmlist.push(99);
  cdp.request.post = async url => moodleResponse(url, { json: [{ data: JSON.stringify(state) }] });
  t.mock.method(DedicatedBrowser, "launch", async () => cdp);
  const result = await listItems({ ...await isolatedOptions(t), source: "moodle", course: "502", vpnFallback: run => run() });
  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.warnings[0].code, "MOODLE_COURSE_STATE_INCOMPLETE");
});

test("Moodle rejects a redirected course page before using its heading or session", async () => {
  const { cdp } = moodleHttpFixture("first");
  cdp.request.get = async () => moodleResponse(moodleOrigin + "/course/view.php?id=99", { html: "<h1>別科目</h1>" });
  await assert.rejects(listMoodleItems(cdp, "502", emptyLedger), { code: "MOODLE_COURSE_MISMATCH" });
  const page = {
    navigate: async () => {}, waitForCondition: async () => true,
    evaluate: async () => ({ hasLogout: true, url: moodleOrigin + "/course/view.php?id=99" }),
  };
  await assert.rejects(listMoodleItemsWithPage(page, "502", emptyLedger), { code: "MOODLE_COURSE_MISMATCH" });
});

test("Moodle never imports another section or a partial HTTP response as a full section", async () => {
  const href = moodleOrigin + "/course/section.php?id=3";
  for (const [target, status, code] of [[href + "4", 200, "MOODLE_COURSE_MISMATCH"], [href, 206, "HTTP_ERROR"]]) {
    const page = { evaluate: async () => ({ results: [], pageWarnings: [], summarySections: [{ href }] }) };
    const requestContext = { get: async url => url === href ? moodleResponse(target, { status }) :
      moodleResponse(url, { html: "<h1>科目</h1>" }) };
    await assert.rejects(listMoodleItemsWithPage(page, "502", emptyLedger, {
      useAjax: false, useCourseHtml: true, requestContext,
    }), { code });
  }
});

test("Moodle reuses a sesskey without a course GET and isolates different HTTP contexts", async () => {
  const first = moodleHttpFixture("first");
  const second = moodleHttpFixture("second");
  for (const { cdp } of [first, second, first]) {
    const result = await listMoodleItems(cdp, "502", emptyLedger);
    assert.deepEqual(result.items.map(x => x.title), ["資料1"]);
  }
  assert.deepEqual(first.calls, ["GET", "dispose GET", "POST first", "dispose POST", "POST first", "dispose POST"]);
  assert.deepEqual(second.calls, ["GET", "dispose GET", "POST second", "dispose POST"]);

  first.state.expired = true;
  first.cdp.withPage = () => ({ items: [] });
  await listMoodleItems(first.cdp, "502", emptyLedger);
  assert.deepEqual(first.calls.splice(0).slice(-6),
    ["POST first", "dispose POST", "GET", "dispose GET", "POST first", "dispose POST"]);
  first.state.expired = false;
  first.state.key = "renewed";
  await listMoodleItems(first.cdp, "502", emptyLedger);
  assert.deepEqual(first.calls, ["GET", "dispose GET", "POST renewed", "dispose POST"]);
});

test("Moodle connections share course metadata only with the same browser profile and session cookie", async t => {
  t.after(() => clearMoodleCaches());
  const calls = [];
  const connect = (profile, cookie) => {
    const context = { request: {
      get: async url => {
        calls.push("GET");
        return { ...moodleResponse(url, { html: `<h1>模擬演習2</h1><script>{"sesskey":"${cookie}"}</script>` }), headers: () => ({}) };
      },
      post: async url => {
        calls.push(`POST ${new URL(url).searchParams.get("sesskey")}`);
        return { ...moodleResponse(url, { json: [{ data: moodleCourseState }] }), headers: () => ({}) };
      },
    } };
    const browser = new DedicatedBrowser(null, context, profile);
    browser.guard = { audit: createAudit() };
    browser.initialCookies = [{ name: "MoodleSession", domain: new URL(moodleOrigin).hostname, path: "/", value: cookie }];
    return browser;
  };
  await listMoodleItems(connect("/test/profile-a", "first"), "502", emptyLedger);
  const sameSession = connect("/test/profile-a", "first");
  assert.ok(getRecentMoodleCourseSnapshot("502", { requestContext: sameSession.request }));
  const home = await mkdtemp(path.join(os.tmpdir(), "snapshot-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await fs.writeFile(path.join(home, "course-folders.json"), JSON.stringify({ version: 1, base_dir: "~/courses",
    courses: [{ folder: "Caller alias", keys: ["moodle:502"] }] }));
  const options = { requestContext: sameSession.request, env: { HOME: home, UNIVERSITY_FETCH_CONFIG_DIR: home }, runtimeConfig: {} };
  assert.ok(getRecentMoodleCourseSnapshot("Caller alias", options));
  assert.ok(getRecentMoodleCourseSnapshot("Caller alias", { ...options, env: { HOME: home }, courseMapPath: "~/course-folders.json" }));
  await listMoodleItems(sameSession, "502", emptyLedger);
  const differentProfile = connect("/test/profile-b", "first");
  assert.equal(getRecentMoodleCourseSnapshot("502", { requestContext: differentProfile.request }), null);
  await listMoodleItems(differentProfile, "502", emptyLedger);
  const differentCookie = connect("/test/profile-a", "second");
  assert.equal(getRecentMoodleCourseSnapshot("502", { requestContext: differentCookie.request }), null);
  await listMoodleItems(differentCookie, "502", emptyLedger);
  assert.deepEqual(calls, ["GET", "POST first", "POST first", "GET", "POST first", "GET", "POST second"]);
});

test("Moodle automatic relogin invalidates the previous session's sesskey", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "university-fetch-test-command-"));
  const originalEnv = {
    UNIVERSITY_FETCH_CONFIG_DIR: process.env.UNIVERSITY_FETCH_CONFIG_DIR,
    UNIVERSITY_FETCH_CREDENTIAL_BACKEND: process.env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND,
    UNIVERSITY_FETCH_AUTH_COMMAND: process.env.UNIVERSITY_FETCH_AUTH_COMMAND,
    UNIVERSITY_FETCH_MOODLE_USERNAME: process.env.UNIVERSITY_FETCH_MOODLE_USERNAME,
  };
  t.after(async () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { force: true, recursive: true });
  });
  const credentialCommand = path.join(dir, "credential-command");
  await fs.writeFile(credentialCommand, "#!/bin/sh\nprintf '%s\\n' 'test-password'\n", { mode: 0o700 });
  process.env.UNIVERSITY_FETCH_CONFIG_DIR = dir;
  process.env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND = "command";
  process.env.UNIVERSITY_FETCH_AUTH_COMMAND = JSON.stringify([credentialCommand]);
  process.env.UNIVERSITY_FETCH_MOODLE_USERNAME = "test-user";
  const { cdp, calls, state } = moodleHttpFixture("old");
  await listMoodleItems(cdp, "502", emptyLedger);
  calls.length = 0;
  const page = {
    evaluate: async () => state.key === "old" ? { isLoginPath: true } : { hasLogout: true },
    waitForCondition: async () => true,
    submitLoginForm: async ({ username, password }) => {
      assert.equal(username, "test-user");
      assert.equal(password, "test-password");
      state.key = "new";
    },
  };
  await checkMoodleLoggedIn(page, cdp.request);
  await listMoodleItems(cdp, "502", emptyLedger);
  assert.deepEqual(calls, ["GET", "dispose GET", "POST new", "dispose POST"]);
});

test("Moodle course HTML runs the DOMParser, checks authentication and falls back to the live DOM", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const pwPage = await browser.newPage();
  const activity = (title, id) => `<li data-for="section"><h3 class="sectionname">第1回</h3>
    <ul><li class="activity modtype_assign" id="module-${id}">
    <a class="aalink" href="/mod/assign/view.php?id=${id}">${title}<span class="accesshide">課題</span></a>
    <div class="activity-dates"><div>期限: 2026/12/07 10:40</div></div></li></ul></li>`;
  const logout = '<a href="/login/logout.php">ログアウト</a>';
  const browserHtml = `<h1>模擬演習2</h1>${logout}<ul>${activity("ブラウザの課題", 11)}</ul>`;
  const visited = [];
  await pwPage.route("**/*", async route => {
    const url = route.request().url();
    visited.push(url);
    if (url === moodleCourseUrl) await route.fulfill({ contentType: "text/html; charset=utf-8", body: browserHtml });
    else await route.abort();
  });
  const page = new ReadOnlyPage(pwPage, null);
  const { cdp, calls, state } = moodleHttpFixture("cached");
  const listHtml = () => listMoodleItemsWithPage(page, "502", emptyLedger, {
    requestContext: cdp.request, useAjax: false, useCourseHtml: true, includeStructuredDates: true, waitForLoad: false,
  });

  state.html = `${logout}<h1>模擬演習2</h1><ul>${activity("HTTPの課題", 10)}</ul>`;
  const { items: [item] } = await listHtml();
  assert.equal(item.title, "HTTPの課題");
  assert.equal(item.section, "第1回");
  assert.equal(item.url, `${moodleOrigin}/mod/assign/view.php?id=10`);
  assert.deepEqual(item.structured_dates, ["期限: 2026/12/07 10:40"]);
  assert.deepEqual(visited, []);
  assert.deepEqual(calls.splice(0), ["GET", "dispose GET"]);

  for (const fallback of ["empty", "missing-logout", "login-redirect"]) {
    state.html = null;
    await listMoodleItems(cdp, "502", emptyLedger);
    calls.length = 0;
    state.html = fallback === "empty" ? logout : `<ul>${activity("未認証ページの課題", 99)}</ul>`;
    state.redirect = fallback === "login-redirect";
    const result = await listHtml();
    assert.deepEqual(result.items.map(x => x.title), ["ブラウザの課題"], fallback);
    assert.deepEqual(visited.splice(0), [moodleCourseUrl]);
    assert.deepEqual(calls.splice(0), ["GET", "dispose GET"]);

    state.html = null;
    state.redirect = false;
    if (fallback !== "empty") state.key = "fresh";
    await listMoodleItems(cdp, "502", emptyLedger);
    assert.deepEqual(calls.splice(0), fallback === "empty" ? ["POST cached", "dispose POST"] :
      ["GET", "dispose GET", "POST fresh", "dispose POST"]);
  }
});

test("collectDue rethrows Moodle HTTP network errors for VPN retry without duplicating partial results", async t => {
  t.after(() => clearMoodleCaches());
  let attempt = 0;
  const audit = createAudit();
  const page = {
    navigate: async () => assert.fail("Authenticated HTML should not need browser navigation"),
    evaluate: async () => ({
      courseHeading: "模擬演習2（2026-秋学期）",
      results: [{
        id: "module-10", section: "第1回", modname: "assign", title: "L01課題",
        href: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=10",
        availability: "期限: 2026/12/07 10:40",
        structuredDates: ["期限: 2026/12/07 10:40"],
      }],
      summarySections: [],
      pageWarnings: [],
    }),
  };
  t.mock.method(DedicatedBrowser, "launch", async () => ({
    withPage: fn => fn(page, page),
    close: async () => {},
    request: {
      get: async url => {
        authorizeRequest(audit, url, "GET", null);
        if (url.endsWith("/course/view.php?id=502") && attempt === 1) {
          throw Object.assign(new Error("net::ERR_CONNECTION_TIMED_OUT"), { code: "ETIMEDOUT" });
        }
        assert.match(url, /\/(?:my\/courses\.php|course\/view\.php\?id=502)$/);
        return {
          url: () => url,
          status: () => 200,
          text: async () => '<script>M.cfg = {"sesskey":"test-key"}</script>',
          dispose: async () => {},
        };
      },
      post: async (url, { data }) => {
        authorizeRequest(audit, url, "POST", data);
        return {
          status: () => 200,
          json: async () => [{ data: { courses: [
            { id: 99, fullname: "春科目（2026-春学期）", shortname: "2026春" },
            { id: 502, fullname: "模擬演習2（2026-秋学期）", shortname: "2026秋" },
          ] } }],
          dispose: async () => {},
        };
      },
    },
  }));
  let fallbackCalls = 0;
  const vpnFallback = async op => {
    fallbackCalls++;
    try {
      attempt = 1;
      return await op();
    } catch {
      attempt = 2;
      return await op();
    }
  };
  const result = await collectDue({ ...(await isolatedOptions(t)), source: "moodle", year: 2026, term: "fall", include_body: false }, { taskScan: true, vpnFallback });
  assert.equal(fallbackCalls, 1);
  assert.equal(attempt, 2);
  assert.equal(result.coverage.filter(c => c.course_code === "99").length, 1);
  assert.equal(result.coverage.filter(c => c.course_code === "502").length, 1);
  assert.equal(result.confirmed.length, 1);
  assert.equal(audit.total_requests, 6);
  assert.equal(audit.mutating_requests_attempted, 0);
});

test("get_due_items resolves the official project code C1089 to Moodle 506", async t => {
  const page = {
    navigate: async () => assert.fail("Authenticated HTML should not need browser navigation"),
    evaluate: async () => ({
      courseHeading: "模擬共同制作（教員甲）-2026",
      results: [{
        id: "module-10", section: "第1回", modname: "quiz", title: "小テスト",
        href: `${moodleOrigin}/mod/quiz/view.php?id=10`,
        availability: "受験期限: 2026/12/07 10:40",
        structuredDates: ["受験期限: 2026/12/07 10:40"],
      }],
      summarySections: [],
      pageWarnings: [],
    }),
  };
  t.mock.method(DedicatedBrowser, "launch", async () => ({
    withPage: fn => fn(page, page),
    close: async () => {},
    request: {
      get: async url => {
        assert.ok([`${moodleOrigin}/my/courses.php`, `${moodleOrigin}/course/view.php?id=506`].includes(url));
        return moodleResponse(url, { html: '<script>M.cfg = {"sesskey":"test-key"}</script>' });
      },
      post: async url => moodleResponse(url, { json: [{ data: { courses: [
        { id: 506, fullname: "模擬共同制作（教員甲）-2026", shortname: "模擬共同制作2026秋" },
      ] } }] }),
    },
  }));
  const options = { ...(await isolatedOptions(t)), source: "moodle", include_body: false };
  const noVpn = { vpnFallback: async op => op() };
  const byCode = await getDueItems({ ...options, course: "C1089" }, noVpn);
  const byId = await getDueItems({ ...options, course: "506" }, noVpn);
  assert.equal(byCode.coverage[0].course_code, "506");
  assert.equal(byCode.by_course.C1089[0].due_at, "2026-12-07T10:40:00+09:00");
  assert.deepEqual(byCode.by_deadline, byId.by_deadline);
  assert.deepEqual(byCode.candidates, byId.candidates);
});

test("dateMentions supports Japanese 0-hour meridiem, diffTasks trims leading space before New and flags missing formal due", () => {
  assert.deepEqual(dateMentions("2026年12月7日 午前0時00分").map(x => x.due_at), ["2026-12-07T00:00:00+09:00"]);
  assert.deepEqual(dateMentions("2026年12月7日 午後0時30分").map(x => x.due_at), ["2026-12-07T12:30:00+09:00"]);
  assert.deepEqual(dateMentions("7 December 2026, 0:30 AM"), []);

  const task = {
    ...base, source: "moodle", course_code: "502", canonical_course_code: "C1014",
    item_url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=100",
    title: "課題1", due_at: "2026-12-10T23:59:00+09:00",
  };
  const trimmedMatch = compareTasks({ tasks: [{ ...task, due_at: null }], coverage: [], warnings: [] }, [{
    url: "https://app.notion.com/p/0123456789abcdef0123456789abcdef",
    title: "　New 課題1", category: "大学課題", status: "未着手",
    course_code: "502", course_name: null, has_lms_url: false, lms_key: null, formal_due_at: null,
  }], []);
  assert.equal(trimmedMatch.matched.length, 1);

  const missingDue = compareTasks({ tasks: [task], coverage: [], warnings: [] }, [{
    url: "https://app.notion.com/p/0123456789abcdef0123456789abcdef",
    title: "課題1", category: "大学課題", status: "未着手",
    course_code: "502", course_name: null, has_lms_url: true,
    lms_key: "moodle:/mod/assign/view.php:100", formal_due_at: null,
  }], []);
  assert.equal(missingDue.changed.length, 1);
  assert.deepEqual(missingDue.changed[0].reasons, ["formal_deadline_missing"]);

  const closedMissingDue = compareTasks({ tasks: [task], coverage: [], warnings: [] }, [{
    url: "https://app.notion.com/p/0123456789abcdef0123456789abcdef",
    title: "課題1", category: "大学課題", status: "提出済み",
    course_code: "502", course_name: null, has_lms_url: true,
    lms_key: "moodle:/mod/assign/view.php:100", formal_due_at: null,
  }], []);
  assert.equal(closedMissingDue.matched.length, 1);
  assert.equal(closedMissingDue.changed.length, 0);
});

test("parseSyllabus matches configured term including full-year courses", () => {
  const html = termLabel => `<table>
    <tr><td><span class="jp">年度</span></td><td>2026</td></tr>
    <tr><td><span class="jp">授業コード</span></td><td>J0001</td></tr>
    <tr><td><span class="jp">開講時期</span></td><td>${termLabel}</td></tr>
    <tr><td><span class="jp">教室名称</span></td><td>Lab-A</td></tr>
  </table>`;
  assert.equal(parseSyllabus(html("春学期"), { year: 2026, code: "J0001", term: "spring" }).room, "Lab-A");
  assert.equal(parseSyllabus(html("通年"), { year: 2026, code: "J0001", term: "spring" }).room, "Lab-A");
  assert.throws(() => parseSyllabus(html("秋学期"), { year: 2026, code: "J0001", term: "spring" }));
  assert.equal(parseSyllabus(html("秋学期"), { year: 2026, code: "J0001", term: "fall" }).room, "Lab-A");
  assert.equal(parseSyllabus(html("通年"), { year: 2026, code: "J0001", term: "fall" }).room, "Lab-A");
  assert.throws(() => parseSyllabus(html("春学期"), { year: 2026, code: "J0001", term: "fall" }));
});

test("WebClass distinguishes unverified listings and damaged notice pages from confirmed empty feeds", async () => {
  const { extractCoursesFromTimetable } = await import("../src/sources/webclass.mjs");
  await assert.rejects(extractCoursesFromTimetable({ evaluate: async () => [] }), { code: "WEBCLASS_ROSTER_UNRECOGNIZED" });
  const listed = await listWebClassItemsWithPage({
    navigate: async () => {}, waitForCondition: async () => {},
    evaluate: async fn => fn.toString().includes("isLoginPage") ? { url: courseUrl, isLoginPage: false } : { results: [], pageWarnings: [] },
  }, courseUrl, emptyLedger, { fromRoster: { ...base, _live_href: courseUrl } });
  assert.equal(listed.warnings[0].code, "WEBCLASS_NO_TIMELINE_ITEMS");
  const read = (records, totalPages) => fetchWebClassNotices({ get: async () => ({
    ok: () => true, status: () => 200, dispose: async () => {},
    json: async () => ({ status: "OK", requestPage: 1, totalPages, records }),
  }) }, courseUrl);
  assert.equal((await read([], 0)).complete, true);
  assert.equal((await read([], 1)).complete, false);
  const mixed = await read([{ message: "提出期限" }, {}], 1);
  assert.equal(mixed.complete, false);
  assert.equal(mixed.notices[0].text, "提出期限");
});

test("Moodle detects an empty or still collapsed section even when other activities were read", async () => {
  for (const nested of [false, true]) {
    const section = { sectionName: "課題", href: moodleOrigin + "/course/section.php?id=3", expectedCount: null };
    const row = { title: "資料", href: moodleOrigin + "/mod/resource/view.php?id=2", modname: "resource" };
    const page = {
      evaluate: async (_, args) => Array.isArray(args[2]) ?
        [{ pageWarnings: [], results: nested ? [row] : [], summarySections: nested ? [section] : [] }] :
        { pageWarnings: [], results: [row], summarySections: [section] },
    };
    const listed = await listMoodleItemsWithPage(page, "502", emptyLedger, {
      useAjax: false, useCourseHtml: true, requestContext: { get: async url => moodleResponse(url, { html: "<h1>科目</h1>" }) },
    });
    assert.equal(listed.warnings[0].code, "MOODLE_SECTION_INCOMPLETE");
    assert.ok(listed.items.length);
  }
});
