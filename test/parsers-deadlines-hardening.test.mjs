// Feature-based test suite: review-round3-parsers.test.mjs + review-round4-parsers.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DedicatedBrowser } from "../src/browser/context.mjs";
import { dateMentions } from "../src/core/dates.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { publicResult, redactText } from "../src/core/redact.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { getDueItems, parseLmsItem, sweepDueText, sweepBody } from "../src/layers/due.mjs";
import { diffTasks } from "../src/layers/diff-tasks.mjs";
import { listSiteItems } from "../src/sources/site.mjs";
import { parseMessageListHtml, parseNoticeListHtml } from "../src/sources/hoppii.mjs";
import { listHoppiiItems, getHoppiiItem } from "../src/layers/hoppii.mjs";
import { catalogSearch, searchSyllabus } from "../src/layers/syllabus-catalog.mjs";
import { listFacultyNews, getFacultyNewsItem } from "../src/layers/faculty-news.mjs";
import { parseNewsList } from "../src/layers/faculty-news-html.mjs";
import { parseOpacDetailHtml } from "../src/layers/opac.mjs";

/* === former review-round3-parsers.test.mjs === */
{
function makeTmpDir(t, prefix = "uf-r3b-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- H4: Course site invalid session date does not crash due / sweep / diff ---
test("H4: invalid site schedule date preserves deadlines and warnings across get_due_items, sweep_due_text, and diff_tasks regardless of row order", async (t) => {
  // This fixture exercises only the WebClass and public site readers.
  process.env.UNIVERSITY_FETCH_VPN_MODE = "disabled";
  t.after(() => { delete process.env.UNIVERSITY_FETCH_VPN_MODE; });
  const dir = makeTmpDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  const validRow = `<tr><td>1 (2026/4/7)</td><td>初回</td><td>次回授業までに提出</td><td><a href="01.pdf">pdf</a></td><td>2026/4/14 23:59</td></tr>`;
  const invalidRow = `<tr><td>2 (2026/2/30)</td><td>無効日付</td><td>説明</td><td><a href="02.pdf">pdf</a></td><td>2026/5/1 23:59</td></tr>`;

  const wcCourseUrl = "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1023_2_portal_aaa/";
  const wcActivityUrl = "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=wc1";
  const mockPage = {
    navigate: async () => {},
    waitForCondition: async () => {},
    evaluate: async (fn) => {
      const src = fn.toString();
      if (src.includes("courseLinkCount")) {
        return { url: "https://lms2025.hosei.ac.jp/webclass/", title: "WebClass", isLoginPage: false, courseLinkCount: 1 };
      }
      if (src.includes("const anchors =")) {
        return [{ text: "模擬講義入門", href: wcCourseUrl }];
      }
      if (src.includes("isLoginPage")) {
        return { url: wcCourseUrl, title: "模擬講義入門", isLoginPage: false };
      }
      return {
        pageWarnings: [],
        results: [{
          section: "第1回",
          title: "レポート1",
          category: "レポート",
          href: wcActivityUrl,
          availability: "提出期限: 2026/4/20 23:59",
        }],
      };
    },
  };

  t.mock.method(DedicatedBrowser, "launch", async () => ({
    withPage: (fn) => fn(mockPage),
    close: async () => {},
    webClassTimelineRequest: {
      get: async () => ({
        ok: () => true,
        dispose: async () => {},
        json: async () => ({ status: "OK", totalPages: 0, requestPage: 1, records: [] }),
      }),
    },
  }));

  for (const [label, rows] of [
    ["valid-then-invalid", [validRow, invalidRow]],
    ["invalid-then-valid", [invalidRow, validRow]],
  ]) {
    const html = `
      <table>
        <tr><th>回 / No.</th><th>テーマ</th><th>内容</th><th>スライド</th><th>提出期限</th></tr>
        ${rows.join("\n")}
      </table>
    `;
    const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(html));
    try {
      const common = {
        source: "all",
        course: "C1023",
        manifestPath,
        courseMapPath: fixtureMapPath,
      };

      const due = await getDueItems({ ...common, include_body: true });
      assert.equal(due.ok, true, label);
      assert.ok(due.warnings.some((w) => w.code === "SITE_SCHEDULE_DEADLINE_PARSE_ERROR"), label);
      const siteDeadlines = due.by_course.C1023.filter((x) => x.source === "site").map((x) => x.due_at).sort();
      assert.deepEqual(siteDeadlines, ["2026-04-14T23:59:00+09:00", "2026-05-01T23:59:00+09:00"], label);
      assert.ok(due.by_course.C1023.some((x) => x.source === "webclass" && x.due_at === "2026-04-20T23:59:00+09:00"), label);

      const sweep = await sweepDueText(common);
      assert.equal(sweep.ok, true, label);
      assert.ok(sweep.warnings.some((w) => w.code === "SITE_SCHEDULE_DEADLINE_PARSE_ERROR"), label);

      const diff = await diffTasks({ ...common, notion_tasks: [] });
      assert.equal(diff.ok, true, label);
      assert.ok(diff.warnings.some((w) => w.code === "SITE_SCHEDULE_DEADLINE_PARSE_ERROR"), label);
      assert.equal(diff.unregistered.filter((x) => x.lms.source === "site").length, 2, label);
      assert.equal(diff.unregistered.filter((x) => x.lms.source === "webclass").length, 1, label);
    } finally {
      fetchMock.mock.restore();
    }
  }
});

// --- H6: JSON, escaped JSON, quoted spaces, and percent-encoded secrets ---
test("H6: redacts JSON, escaped JSON, quoted spaces, and percent-encoded headers across redactText, publicResult, MCP, and ledger", async (t) => {
  const dir = makeTmpDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  const secrets = ["FAKE1", "FAKE2", "FAKE3", "FAKE4", "FAKE5", "FAKE6", "FAKE7", "FAKE8"];
  const samples = [
    `Request failed: Cookie: first=FAKE1; another=FAKE2`,
    `Request failed: Set-Cookie: sid=FAKE1; theme=FAKE2`,
    `Request failed: Authorization: Bearer FAKE3`,
    `{"Cookie":"first=FAKE1; another=FAKE2","Authorization":"Bearer FAKE3","Set-Cookie":"sid=FAKE4; path=/"}`,
    `{\\"Cookie\\":\\"first=FAKE1; another=FAKE2\\",\\"Authorization\\":\\"Bearer FAKE3\\"}`,
    `%41uthorization%3A%20Bearer%20FAKE4`,
    `%43ookie%3A%20first%3DFAKE1%3B%20another%3DFAKE2`,
    `%41uthorization%3A Bearer FAKE4`,
    `%43ookie%3A first=FAKE1; another=FAKE2`,
    `%7B%22Cookie%22%3A%22first%3DFAKE1%3B%20another%3DFAKE2%22%2C%22Authorization%22%3A%22Bearer%20FAKE3%22%7D`,
    `password="my secret FAKE5 phrase"`,
    `token='part one FAKE6 part two'`,
    `password%3D%22my secret FAKE7 phrase%22`,
    `{"password": "my secret FAKE8 phrase"}`,
  ];
  const secretRe = new RegExp(secrets.join("|"));

  for (const sample of samples) {
    const redacted = redactText(sample);
    assert.doesNotMatch(redacted, secretRe, `redactText leaked in: ${sample} -> ${redacted}`);
    assert.equal(redactText(redacted), redacted, `redactText not idempotent for: ${sample}`);

    const pub = publicResult({ message: sample, nested: [{ detail: sample }], "Set-Cookie": "sid=FAKE1" });
    assert.doesNotMatch(JSON.stringify(pub), secretRe, `publicResult leaked in: ${sample}`);

    const handler = createMcpHandler({
      handlers: {
        listCourses: async () => {
          throw new Error(sample);
        },
      },
    });
    const resp = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_courses", arguments: {} },
    });
    assert.doesNotMatch(JSON.stringify(resp), secretRe, `MCP leaked in: ${sample}`);
  }

  // Persistence boundary (ledger)
  const ledger = loadLedger(manifestPath);
  recordFetchedItem(ledger, {
    item_id: "item:h6",
    title: samples[3],
    course_name: samples[4],
    artifacts: [{ name: "a.pdf", url: "https://example.test/a.pdf?%41uthorization%3A%20Bearer%20FAKE4" }],
  });
  saveLedger(ledger);
  assert.doesNotMatch(fs.readFileSync(manifestPath, "utf8"), secretRe);

  // Ordinary English word "bearer" is not falsely redacted
  for (const benign of [
    "The bearer bonds mature in December.",
    "Notes for the bearer of this certificate.",
    "50% discount on bearer instruments",
    "100%20bearer%20bonds",
  ]) {
    assert.equal(redactText(benign), benign);
  }
});

// --- M6: Course site missing or merged deadline column ---
test("M6: distinguishes legitimate empty deadline cell from missing cell and colspan merge", async (t) => {
  const dir = makeTmpDir(t);
  const manifestPath = path.join(dir, "manifest.json");

  const makePage = (rows) => `
    <table>
      <tr><th>回 / No.</th><th>テーマ</th><th>内容</th><th>スライド</th><th>提出期限</th></tr>
      ${rows}
    </table>
  `;

  const cases = [
    {
      name: "normal 5-col with deadline",
      row: `<tr><td>1 (2026/4/7)</td><td>回1</td><td>内容</td><td><a href="01.pdf">pdf</a></td><td>2026/4/14 23:59</td></tr>`,
      expectComplete: true,
      expectWarning: false,
      expectConfirmed: 1,
      expectCandidates: 0,
    },
    {
      name: "normal 5-col with empty deadline cell",
      row: `<tr><td>2 (2026/4/14)</td><td>回2</td><td>内容</td><td><a href="02.pdf">pdf</a></td><td></td></tr>`,
      expectComplete: true,
      expectWarning: false,
      expectConfirmed: 0,
      expectCandidates: 0,
    },
    {
      name: "4-cell row missing deadline column",
      row: `<tr><td>3 (2026/4/21)</td><td>回3</td><td>内容</td><td><a href="03.pdf">pdf</a></td></tr>`,
      expectComplete: false,
      expectWarning: true,
      expectConfirmed: 0,
      expectCandidates: 0,
    },
    {
      name: "colspan=2 merging slide and deadline with date text",
      row: `<tr><td>4 (2026/4/28)</td><td>回4</td><td>内容</td><td colspan="2"><a href="04.pdf">pdf</a> 2026/5/5 23:59</td></tr>`,
      expectComplete: false,
      expectWarning: true,
      expectConfirmed: 0,
      expectCandidates: 1,
    },
  ];

  for (const c of cases) {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(makePage(c.row)));
    try {
      const listed = await listSiteItems("C1023", loadLedger(manifestPath), { courseMapPath: fixtureMapPath });
      assert.equal(listed.warnings.length > 0, c.expectWarning, c.name);
      if (c.expectWarning) {
        assert.ok(listed.warnings.some((w) => w.code === "SITE_SCHEDULE_COLUMN_MISMATCH"), c.name);
      }
      const due = await getDueItems({
        source: "site",
        manifestPath,
        courseMapPath: fixtureMapPath,
        include_body: false,
      });
      assert.equal(due.coverage[0].complete, c.expectComplete, c.name);
      assert.equal((due.by_course.C1023 ?? []).length, c.expectConfirmed, c.name);
      assert.equal(due.candidates.length, c.expectCandidates, c.name);
      if (c.expectCandidates === 1) {
        assert.equal(due.candidates[0].due_at, "2026-05-05T23:59:00+09:00", c.name);
        assert.equal(due.candidates[0].verify, true, c.name);
      }
    } finally {
      fetchMock.mock.restore();
    }
  }
});

// --- M7: Partial / ambiguous timestamps in dateMentions and parseLmsItem ---
test("M7: handles weekday parens, half-hour JP time, parenthesized time, and duplicate AM/PM safely", () => {
  // dateMentions
  assert.deepEqual(dateMentions("2026/4/15 (23:59)"), []);
  assert.deepEqual(dateMentions("2026年4月15日 午後3時半").map((x) => x.due_at), ["2026-04-15T15:30:00+09:00"]);
  assert.deepEqual(dateMentions("2026/4/15 11:59 PM AM"), []);
  assert.deepEqual(dateMentions("2026/4/15 11:59 AM PM"), []);
  assert.deepEqual(dateMentions("2026/4/15 11:59 PM PM"), []);
  assert.deepEqual(dateMentions("2026/4/15 11:59 AM AM"), []);
  assert.deepEqual(dateMentions("2026/4/15 (水) 23:59").map((x) => x.due_at), ["2026-04-15T23:59:00+09:00"]);
  assert.deepEqual(dateMentions("2026/4/15 11:59 PM").map((x) => x.due_at), ["2026-04-15T23:59:00+09:00"]);

  const parse = (availability) =>
    parseLmsItem(
      {
        item_id: "wc:J0001:m7",
        source: "webclass",
        kind_hint: "assignment",
        type_label: "レポート",
        title: "レポートM7",
        section: "",
        availability,
        url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=m7",
      },
      {
        item_id: "wc:J0001:m7",
        source: "webclass",
        course_code: "J0001",
        canonical_course_code: "J0001",
        course_name: "C (2026-秋学期)",
        course_url: "https://lms2025.hosei.ac.jp/webclass/course.php/26_J0001_2_portal_a/login",
        section: "",
        title: "レポートM7",
        kind: "assignment",
        url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=m7",
        item_url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=m7",
      },
      null,
      { entries: {} },
      [],
      false
    );

  // Must NOT confirm wrong values
  for (const expr of [
    "提出期限: 2026/4/15 (23:59)",
    "提出期限: 2026/4/15 11:59 PM AM",
    "提出期限: 2026/4/15 11:59 AM PM",
    "提出期限: 2026/4/15 11:59 PM PM",
    "提出期限: 2026/4/15 (UTC)",
  ]) {
    const res = parse(expr);
    assert.equal(res.due, null, expr);
    assert.equal(res.candidates.length, 1, expr);
    assert.equal(res.candidates[0].due_at, null, expr);
    assert.equal(res.candidates[0].verify, true, expr);
  }

  // Valid deadlines still confirm accurately
  assert.equal(parse("提出期限: 2026年4月15日 午後3時半").due?.due_at, "2026-04-15T15:30:00+09:00");
  assert.equal(parse("提出期限: 2026/4/15 (水) 23:59").due?.due_at, "2026-04-15T23:59:00+09:00");
  assert.equal(parse("提出期限: 2026/4/15 11:59 PM").due?.due_at, "2026-04-15T23:59:00+09:00");
});

// --- M8: Hoppii unread-only empty text is unrecognized and never cached ---
test("M8: Hoppii rejects partial-filter empty texts as unrecognized and never caches them", async (t) => {
  const dir = makeTmpDir(t);
  const partialTexts = [
    "<div>未読のお知らせはありません</div>",
    "<div>未読メッセージはありません</div>",
    "<div>未読メッセージ 0件</div>",
    "<div>未読 (0件)</div>",
    "<div>未読（0件）</div>",
    "<div>新着のお知らせはありません</div>",
    "<div>既読メッセージ 0件</div>",
  ];
  for (const html of partialTexts) {
    assert.equal(parseMessageListHtml(html).warnings[0]?.code, "HOPPII_MESSAGE_LIST_UNRECOGNIZED", html);
    assert.equal(parseNoticeListHtml(html).warnings[0]?.code, "HOPPII_BULLETIN_LIST_UNRECOGNIZED", html);
  }

  // Valid empty lists and folders continue to succeed
  assert.deepEqual(parseMessageListHtml("<div>メッセージはありません</div>").warnings, []);
  assert.deepEqual(parseMessageListHtml("<div>該当するメッセージはありません</div>").warnings, []);
  assert.deepEqual(parseMessageListHtml("<div>合計 0件</div>").warnings, []);
  assert.deepEqual(parseNoticeListHtml("<div>お知らせはありません</div>").warnings, []);
  assert.deepEqual(parseNoticeListHtml("<div>該当するお知らせはありません</div>").warnings, []);
  assert.deepEqual(parseNoticeListHtml("<div>全 0件</div>").warnings, []);
  assert.deepEqual(
    parseMessageListHtml(
      '<input type="hidden" name="is_gadget" value="0"><input type="hidden" name="msg_req_idx" value=""><input type="hidden" name="user_idx" value="">',
      { folder: "sent" }
    ).warnings,
    []
  );
  assert.deepEqual(
    parseNoticeListHtml('<input type="hidden" id="NOTICE_IDX" value="">', { scope: "saved" }).warnings,
    []
  );

  // Verify unrecognized partial-filter results are NOT cached in listHoppiiItems / getHoppiiItem
  const fakeBrowser = { close: async () => {}, withPage: async (fn) => fn({}) };
  const accountIdentity = { configured: true, backend: "keychain", username: "u-m8" };

  let msgCalls = 0;
  const msgCache = path.join(dir, "msg-cache");
  for (let i = 0; i < 2; i++) {
    const listed = await listHoppiiItems(
      { source: "messages", folder: "inbox", range: "all" },
      {
        cacheDir: msgCache,
        accountIdentity,
        launchBrowser: async () => fakeBrowser,
        fetchMessages: async () => {
          msgCalls++;
          return parseMessageListHtml("<div>未読メッセージ 0件</div>");
        },
      }
    );
    assert.equal(listed.coverage[0].status, "partial");
    assert.equal(listed.warnings[0]?.code, "HOPPII_MESSAGE_LIST_UNRECOGNIZED");
  }
  assert.equal(msgCalls, 2);

  let bulCalls = 0;
  const bulCache = path.join(dir, "bul-cache");
  for (let i = 0; i < 2; i++) {
    const listed = await listHoppiiItems(
      { source: "bulletin", bulletin_scope: "active" },
      {
        cacheDir: bulCache,
        accountIdentity,
        launchBrowser: async () => fakeBrowser,
        fetchBulletin: async () => {
          bulCalls++;
          return parseNoticeListHtml("<div>未読のお知らせはありません</div>");
        },
      }
    );
    assert.equal(listed.coverage[0].status, "partial");
    assert.equal(listed.warnings[0]?.code, "HOPPII_BULLETIN_LIST_UNRECOGNIZED");
  }
  assert.equal(bulCalls, 2);
});

// --- M11: Conflicting identity fields inside one syllabus search <li> row ---
test("M11: syllabus catalog rejects conflicting duplicate fields inside one row in either order while allowing identical duplicates", async (t) => {
  const dir = makeTmpDir(t);
  const li = (id, name, paragraphs) =>
    `<li class="jp"><a href="preview.php?no_id=${id}&amp;gakubueng=AK&amp;nendo=2026"><div class="subjectTitle"><span class="jp">${name}</span></div><div class="subjectListSummary">${paragraphs.map(([k, v]) => `<p><span class="item jp">${k}</span>：${v}</p>`).join("")}</div></a></li>`;
  const page = (...rows) => `<h2><span class="jp">（${rows.length}件）</span></h2><ul>${rows.join("")}</ul>`;

  const badPairs = [
    ["code X1234/X4567", [["授業コード", "X1234"], ["授業コード", "X4567"], ["開講時期", "春学期"]]],
    ["code X4567/X1234", [["授業コード", "X4567"], ["授業コード", "X1234"], ["開講時期", "春学期"]]],
    ["term spring/fall", [["授業コード", "X1234"], ["開講時期", "春学期"], ["開講時期", "秋学期"]]],
    ["term fall/spring", [["授業コード", "X1234"], ["開講時期", "秋学期"], ["開講時期", "春学期"]]],
  ];

  for (const [idx, [label, pairs]] of badPairs.entries()) {
    const html = page(
      li(100, "正常科目", [["授業コード", "C1023"], ["開講時期", "秋学期"]]),
      li(101, "矛盾科目", pairs)
    );
    const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(html));
    try {
      const result = await searchSyllabus({
        query: "科目",
        year: 2026,
        cacheDir: path.join(dir, `case-${idx}`),
      });
      assert.equal(result.failed_rows, 1, label);
      assert.deepEqual(result.candidates.map((c) => c.syllabus_id), [100], label);
      assert.deepEqual(result.warnings, [{ code: "SYLLABUS_PARTIAL", failed_rows: 1, total: 2 }], label);

      // Single conflicting row only -> parse_error / unavailable
      fetchMock.mock.mockImplementation(async () => new Response(page(li(101, "矛盾科目", pairs))));
      const raw = await catalogSearch({ year: 2026, query: "矛盾", cacheDir: path.join(dir, `only-${idx}`) });
      assert.ok(raw.parse_error, label);
      assert.equal(raw.failed_rows, 1, label);
    } finally {
      fetchMock.mock.restore();
    }
  }

  // Duplicate identical values are allowed
  const dupOkHtml = page(
    li(200, "重複許容科目", [
      ["授業コード", "X1234"],
      ["授業コード", "X1234"],
      ["開講時期", "春学期"],
      ["開講時期", "春学期授業"],
    ])
  );
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(dupOkHtml));
  try {
    const ok = await searchSyllabus({ query: "重複", year: 2026, cacheDir: path.join(dir, "dup-ok") });
    assert.equal(ok.failed_rows, 0);
    assert.deepEqual(ok.candidates.map((c) => c.course_code), ["X1234"]);
  } finally {
    fetchMock.mock.restore();
  }
});

// --- L1: CIS faculty news conflicting UUID with different URLs ---
test("L1: CIS faculty news drops all colliding UUID rows regardless of order and rejects detail lookup", async (t) => {
  const dir = makeTmpDir(t);
  const post = (uuid, url, title) =>
    `<article class="row l_news l_cis l_internal" data-item-url="${url}" data-uuid="${uuid}" data-secret="0">
       <a href="${url}"><span class="l_news_category">学部</span>
       <time datetime="2026-09-01T10:00:00+09:00"></time>
       <h1 class="l_news_title">${title}</h1></a></article>`;
  const archive = (...rows) =>
    new Response(`<div class="entries entries--archive">${rows.join("")}</div>`, {
      headers: { "Content-Type": "text/html; charset=UTF-8" },
    });

  const urlA = "/wp-content/uploads/a.pdf";
  const urlB = "/wp-content/uploads/b.pdf";
  const base = new URL("https://cis.hosei.ac.jp/news/2026/");

  // Direct parseNewsList in both orders with a normal row present
  const normal = post("uuid-ok", "/info/students/guidance/", "正常記事");
  const parsedAB = parseNewsList(
    `<div class="entries entries--archive">${post("uuid-dup", urlA, "A")}${post("uuid-dup", urlB, "B")}${normal}</div>`,
    base, "情報科学部", "cis"
  );
  const parsedBA = parseNewsList(
    `<div class="entries entries--archive">${post("uuid-dup", urlB, "B")}${post("uuid-dup", urlA, "A")}${normal}</div>`,
    base, "情報科学部", "cis"
  );
  for (const parsed of [parsedAB, parsedBA]) {
    assert.deepEqual(parsed.items.map((i) => i.title), ["正常記事"]);
    assert.equal(parsed.failed_rows, 2);
    assert.equal(parsed.conflict_ids.length, 1);
  }

  // End-to-end listFacultyNews & getFacultyNewsItem reject conflicted UUID in both orders
  for (const [label, rows] of [
    ["A-then-B", [post("uuid-dup", urlA, "A"), post("uuid-dup", urlB, "B"), normal]],
    ["B-then-A", [post("uuid-dup", urlB, "B"), post("uuid-dup", urlA, "A"), normal]],
  ]) {
    const cacheDir = path.join(dir, label);
    const fetchMock = t.mock.method(globalThis, "fetch", async () => archive(...rows));
    try {
      const list = await listFacultyNews({ faculty: "情報科学部", year: 2026, cacheDir });
      assert.deepEqual(list.items.map((i) => i.title), ["正常記事"], label);
      assert.equal(list.partial, true, label);
      assert.ok(list.warnings.some((w) => w.code === "FACULTY_NEWS_ID_CONFLICT"), label);

      await assert.rejects(
        getFacultyNewsItem({
          faculty: "情報科学部",
          source: "cis",
          year: 2026,
          item_id: parsedAB.conflict_ids[0],
          cacheDir,
        }),
        { code: "FACULTY_NEWS_UNAVAILABLE" },
        label
      );
    } finally {
      fetchMock.mock.restore();
    }
  }

  // Same URL duplicate deduplicates to 1 item and succeeds
  const dedupCache = path.join(dir, "dedup");
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    archive(post("uuid-same", urlA, "同じURL"), post("uuid-same", urlA, "同じURL"))
  );
  try {
    const list = await listFacultyNews({ faculty: "情報科学部", year: 2026, cacheDir: dedupCache });
    assert.equal(list.items.length, 1);
    assert.equal(list.partial, false);
    const detail = await getFacultyNewsItem({ ...list.items[0].detail_args, cacheDir: dedupCache });
    assert.equal(detail.ok, true);
  } finally {
    fetchMock.mock.restore();
  }
});

// --- L2: OPAC headerless holdings tables ---
test("L2: OPAC parses holdings tables with header, without header (single/multi), and skips accordion helper rows", () => {
  const detailWrap = (tableHtml) => `<html><body>
    <h2 class="book-title"><span class="book-title-trd">アルゴリズム入門</span></h2>
    <table class="book-detail-table">
      <tr><th class="PUBLICATION">出版情報</th><td>東京 : テスト出版, 2026.</td></tr>
      <tr><th class="BBBIBID">書誌ID</th><td>1400567270</td></tr>
    </table>
    <table class="library-info-table2">${tableHtml}</table>
  </body></html>`;

  const row = (loc, barcode, callno) => `<tr>
    <td class="LOCATION">${loc}</td>
    <td class="VOLUME"></td>
    <td class="CALLNO">${callno}</td>
    <td class="BARCODE">${barcode}</td>
    <td class="CONDITION">貸出可</td>
  </tr>`;

  // Normal table with header
  const withHeader = parseOpacDetailHtml(
    detailWrap(
      `<tr><th class="LOCATION">配架場所</th><th class="VOLUME">巻次</th><th class="CALLNO">請求記号</th><th class="BARCODE">資料番号</th><th class="CONDITION">状態</th></tr>` +
      row("小金井図書館", "B001", "007.6/A") +
      row("市ヶ谷図書館", "B002", "007.6/B")
    ),
    { bibid: "1400567270" }
  );
  assert.deepEqual(withHeader.holdings.map((h) => h.barcode), ["B001", "B002"]);
  assert.equal(withHeader.failed_holding_rows, 0);

  // Headerless single holding row
  const headerlessOne = parseOpacDetailHtml(
    detailWrap(row("小金井図書館", "B101", "007.6/C")),
    { bibid: "1400567270" }
  );
  assert.deepEqual(headerlessOne.holdings.map((h) => h.barcode), ["B101"]);
  assert.equal(headerlessOne.failed_holding_rows, 0);

  // Headerless multiple holding rows
  const headerlessMany = parseOpacDetailHtml(
    detailWrap(row("小金井図書館", "B201", "007.6/D") + row("多摩図書館", "B202", "007.6/E")),
    { bibid: "1400567270" }
  );
  assert.deepEqual(headerlessMany.holdings.map((h) => h.barcode), ["B201", "B202"]);
  assert.equal(headerlessMany.failed_holding_rows, 0);

  // Responsive accordion helper row skipped, first real holding preserved
  const withAccordion = parseOpacDetailHtml(
    detailWrap(
      `<tr><td colspan="5"><a href="#collapse-1">詳細表示</a></td></tr>` +
      row("小金井図書館", "B301", "007.6/F")
    ),
    { bibid: "1400567270" }
  );
  assert.deepEqual(withAccordion.holdings.map((h) => h.barcode), ["B301"]);
  assert.equal(withAccordion.failed_holding_rows, 0);

  // td-only header row skipped
  const tdHeader = parseOpacDetailHtml(
    detailWrap(
      `<tr><td class="LOCATION">配架場所</td><td class="VOLUME">巻次</td><td class="CALLNO">請求記号</td><td class="BARCODE">資料番号</td><td class="CONDITION">状態</td></tr>` +
      row("小金井図書館", "B401", "007.6/G")
    ),
    { bibid: "1400567270" }
  );
  assert.deepEqual(tdHeader.holdings.map((h) => h.barcode), ["B401"]);
  assert.equal(tdHeader.failed_holding_rows, 0);
});
}

/* === former review-round4-parsers.test.mjs === */
{
function makeTmpDir(t, prefix = "uf-r4-w3-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- H3: Multiline JSON credentials and quoted Authorization headers ---
test("H3: redacts multiline JSON credentials and quoted Authorization values across all boundaries", async (t) => {
  const dir = makeTmpDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  const secretTokens = ["TESTKEY", "ABC", "DEF", "TEST KEY", "USERPASS"];
  const leakRe = /TESTKEY|TEST KEY|a=ABC|b=DEF|USERPASS/;
  const samples = [
    `{"Authorization":\n"Bearer TESTKEY","Cookie":\n"a=ABC; b=DEF"}`,
    `{"Authorization"\n:\n"Bearer TESTKEY",\r\n"Cookie"\r\n:\r\n"a=ABC; b=DEF"}`,
    `{\\"Authorization\\":\n\\"Bearer TESTKEY\\",\\"Cookie\\":\n\\"a=ABC; b=DEF\\"}`,
    `Authorization: Bearer "TESTKEY"`,
    `Authorization: Bearer 'TESTKEY'`,
    `Authorization: Bearer "TEST KEY"`,
    `Authorization: Basic 'USERPASS secret'`,
    `Authorization: "Bearer TEST KEY"`,
  ];

  for (const sample of samples) {
    const redacted = redactText(sample);
    assert.doesNotMatch(redacted, leakRe, `redactText leaked in: ${sample} -> ${redacted}`);
    assert.equal(redactText(redacted), redacted, `redactText not idempotent for: ${sample} -> ${redacted}`);

    const pub = publicResult({ message: sample, nested: [{ detail: sample }] });
    assert.doesNotMatch(JSON.stringify(pub), leakRe, `publicResult leaked in: ${sample}`);

    const handler = createMcpHandler({
      handlers: {
        listCourses: async () => {
          throw new Error(sample);
        },
      },
    });
    const resp = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_courses", arguments: {} },
    });
    assert.doesNotMatch(JSON.stringify(resp), leakRe, `MCP error leaked in: ${sample}`);

    const ledger = loadLedger(manifestPath);
    recordFetchedItem(ledger, {
      item_id: "item:h3",
      title: sample,
      course_name: "Test Course",
      artifacts: [],
    });
    saveLedger(ledger);
    const saved = fs.readFileSync(manifestPath, "utf8");
    assert.doesNotMatch(saved, leakRe, `ledger leaked in: ${sample}`);
    const parsed = JSON.parse(saved);
    assert.equal(parsed.entries["item:h3"].title, redacted);
  }

  // Ensure valid JSON shape is preserved for multiline JSON inputs
  const multilineJson = `{"Authorization":\n"Bearer TESTKEY","Cookie":\n"a=ABC; b=DEF"}`;
  const redactedJson = JSON.parse(redactText(multilineJson));
  assert.deepEqual(redactedJson, { Authorization: "[REDACTED]", Cookie: "[REDACTED]" });

  // Benign prose remains intact
  for (const ok of ["The bearer bonds mature in December.", "Normal course title"]) {
    assert.equal(redactText(ok), ok);
  }
  assert.ok(secretTokens.length > 0);
});

// --- H4: WebClass availability period unconsumed fragments and incomplete times ---
test("H4: incomplete or ambiguous times are never confirmed as deadlines in WebClass availability or explicit fields", () => {
  assert.deepEqual(dateMentions("2026/4/15 3時05"), []);
  assert.deepEqual(dateMentions("2026/4/15 3:5"), []);
  assert.deepEqual(dateMentions("2026/4/15 3時05分").map((x) => x.due_at), ["2026-04-15T03:05:00+09:00"]);
  assert.deepEqual(dateMentions("2026/4/15 3:05").map((x) => x.due_at), ["2026-04-15T03:05:00+09:00"]);
  assert.deepEqual(dateMentions("2026/4/15 3時").map((x) => x.due_at), ["2026-04-15T03:00:00+09:00"]);
  assert.deepEqual(dateMentions("2026/4/15 3時 2限").map((x) => x.due_at), ["2026-04-15T03:00:00+09:00"]);
  assert.deepEqual(dateMentions("2026/4/15 3時 2026/4/16").map((x) => x.due_at), [
    "2026-04-15T03:00:00+09:00",
    "2026-04-16",
  ]);

  const parse = (availability) =>
    parseLmsItem(
      {
        item_id: "wc:J0001:h4",
        source: "webclass",
        kind_hint: "assignment",
        type_label: "レポート",
        title: "レポートH4",
        section: "",
        availability,
        url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=h4",
      },
      {
        item_id: "wc:J0001:h4",
        source: "webclass",
        course_code: "J0001",
        canonical_course_code: "J0001",
        course_name: "C (2026-春学期)",
        course_url: "https://lms2025.hosei.ac.jp/webclass/course.php/26_J0001_1_portal_a/login",
        section: "",
        title: "レポートH4",
        kind: "assignment",
        url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=h4",
        item_url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=h4",
      },
      null,
      { entries: {} },
      [],
      false
    );

  const ambiguousExpressions = [
    "利用可能期間: 2026/4/01 09:00 - 2026/4/15 11:59 (PM)",
    "利用可能期間: 2026/4/01 09:00 - 2026/4/15 15:00 UTC",
    "利用可能期間: 2026/4/01 09:00 (GMT) - 2026/4/15 15:00",
    "利用可能期間: 2026/4/01 09:00 - 2026/4/15 3時05",
    "利用可能期間: 2026/4/01 09:00 - 2026/4/15 3:5",
    "提出期限: 2026/4/15 11:59 (PM)",
    "提出期限: 2026/4/15 15:00 UTC",
    "提出期限: 2026/4/15 3時05",
    "提出期限: 2026/4/15 3:5",
  ];

  for (const expr of ambiguousExpressions) {
    const res = parse(expr);
    assert.equal(res.due, null, expr);
    assert.equal(res.candidates.length, 1, expr);
    assert.equal(res.candidates[0].due_at, null, expr);
    assert.equal(res.candidates[0].verify, true, expr);
  }

  // Normal availability period confirms as availability_end
  const normalAvail = parse("利用可能期間: 2026/4/01 09:00 - 2026/4/15 23:59");
  assert.equal(normalAvail.due?.due_at, "2026-04-15T23:59:00+09:00");
  assert.equal(normalAvail.due?.deadline_basis, "availability_end");
  assert.equal(normalAvail.candidates.length, 0);

  // Explicit deadline takes priority over availability period (normal or ambiguous)
  const explicitOverNormal = parse("利用可能期間: 2026/4/01 09:00 - 2026/4/20 23:59 / 提出期限: 2026/4/15 23:59");
  assert.equal(explicitOverNormal.due?.due_at, "2026-04-15T23:59:00+09:00");
  assert.equal(explicitOverNormal.due?.deadline_basis, "explicit_deadline");

  const explicitOverAmbiguous = parse("利用可能期間: 2026/4/01 09:00 - 2026/4/20 15:00 UTC / 提出期限: 2026/4/15 23:59");
  assert.equal(explicitOverAmbiguous.due?.due_at, "2026-04-15T23:59:00+09:00");
  assert.equal(explicitOverAmbiguous.due?.deadline_basis, "explicit_deadline");
  assert.ok(explicitOverAmbiguous.candidates.some((c) => c.due_at === null && c.verify === true));
});

// --- M4: Course site 6-column schedule row missing cell shifts later column into dueColumn ---
test("M4: course site flags column-count mismatch so shifted answer-release date is never confirmed", async (t) => {
  const dir = makeTmpDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  const makePage = (row) => `
    <table>
      <tr><th>回 / No.</th><th>テーマ</th><th>内容</th><th>スライド</th><th>提出期限</th><th>解答公開日</th></tr>
      ${row}
    </table>
  `;

  const cases = [
    {
      name: "normal 6-cell row",
      row: `<tr><td>1 (2026/4/7)</td><td>回1</td><td>内容</td><td><a href="01.pdf">pdf</a></td><td>2026/4/14 23:59</td><td>2026/4/21 23:59</td></tr>`,
      expectComplete: true,
      expectWarning: false,
      expectConfirmed: ["2026-04-14T23:59:00+09:00"],
      expectCandidates: 0,
    },
    {
      name: "5-cell row missing deadline cell (answer date shifted into col 5)",
      row: `<tr><td>2 (2026/4/14)</td><td>回2</td><td>内容</td><td><a href="02.pdf">pdf</a></td><td>2026/4/21 23:59</td></tr>`,
      expectComplete: false,
      expectWarning: true,
      expectConfirmed: [],
      expectCandidates: 1,
    },
    {
      name: "5-cell row missing trailing answer-release column",
      row: `<tr><td>3 (2026/4/21)</td><td>回3</td><td>内容</td><td><a href="03.pdf">pdf</a></td><td>2026/4/28 23:59</td></tr>`,
      expectComplete: false,
      expectWarning: true,
      expectConfirmed: [],
      expectCandidates: 1,
    },
  ];

  for (const c of cases) {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(makePage(c.row)));
    try {
      const listed = await listSiteItems("C1023", loadLedger(manifestPath), { courseMapPath: fixtureMapPath });
      assert.equal(listed.warnings.some((w) => w.code === "SITE_SCHEDULE_COLUMN_MISMATCH"), c.expectWarning, c.name);
      const due = await getDueItems({
        source: "site",
        manifestPath,
        courseMapPath: fixtureMapPath,
        include_body: false,
      });
      assert.equal(due.coverage[0].complete, c.expectComplete, c.name);
      assert.deepEqual((due.by_course.C1023 ?? []).map((d) => d.due_at), c.expectConfirmed, c.name);
      assert.equal(due.candidates.length, c.expectCandidates, c.name);
      if (c.expectCandidates === 1) {
        assert.equal(due.candidates[0].verify, true, c.name);
      }
    } finally {
      fetchMock.mock.restore();
    }
  }
});

// --- M5: Next-session relative date picks earliest date > referenceDate ---
test("M5: sweepBody resolves next-session deadline to earliest valid future date regardless of schedule order", () => {
  const item = {
    item_id: "site:C1023:s1",
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    course_url: "https://courses.example.test/sample-course/",
    section: "第1回",
    title: "初回",
  };
  const docs = [{ text: "次回授業までに提出", url: item.course_url, location: "schedule_row" }];

  const sessionOrders = [
    ["ascending", [
      { section: "第1回", date: "2026-04-07" },
      { section: "第2回", date: "2026-04-14" },
      { section: "第3回", date: "2026-04-21" },
    ]],
    ["descending", [
      { section: "第3回", date: "2026-04-21" },
      { section: "第2回", date: "2026-04-14" },
      { section: "第1回", date: "2026-04-07" },
    ]],
    ["duplicates", [
      { section: "第3回", date: "2026-04-21" },
      { section: "第2回", date: "2026-04-14" },
      { section: "第2回補講", date: "2026-04-14" },
      { section: "第1回", date: "2026-04-07" },
    ]],
    ["mixed invalid dates", [
      { section: "無効1", date: "2026-02-30" },
      { section: "無効2", date: "2026-04-08x" },
      { section: "第3回", date: "2026-04-21" },
      { section: "第2回", date: "2026-04-14" },
      { section: "無効3", date: null },
      { section: "第1回", date: "2026-04-07" },
    ]],
  ];

  for (const [label, sessions] of sessionOrders) {
    const res = sweepBody(item, docs, sessions);
    assert.equal(res.length, 1, label);
    assert.equal(res[0].due_at, "2026-04-14", label);
    assert.equal(res[0].candidate_kind, "submission_deadline", label);
  }
});

// --- M6: Hoppii partial-filter zero counts must not be treated as full-list empty or cached ---
test("M6: Hoppii rejects unread-qualified zero counts as unrecognized and never caches them", async (t) => {
  const dir = makeTmpDir(t);
  const partialZeroHtmls = [
    "<div>未読メッセージは0件です</div>",
    "<div>未読のお知らせが0件あります</div>",
    "<div>未読数：0件</div>",
    "<div>0件（未読）</div>",
  ];

  for (const html of partialZeroHtmls) {
    assert.equal(parseMessageListHtml(html).warnings[0]?.code, "HOPPII_MESSAGE_LIST_UNRECOGNIZED", html);
    assert.equal(parseNoticeListHtml(html).warnings[0]?.code, "HOPPII_BULLETIN_LIST_UNRECOGNIZED", html);
  }

  // Legitimate empty lists and folders continue to succeed
  for (const okHtml of [
    "<div>メッセージはありません</div>",
    "<div>該当するメッセージはありません</div>",
    "<div>全 0件</div>",
    "<div>合計 0件</div>",
    "<div>検索結果 0件</div>",
    "<div>0件</div>",
  ]) {
    assert.deepEqual(parseMessageListHtml(okHtml).warnings, [], okHtml);
  }
  for (const okHtml of [
    "<div>お知らせはありません</div>",
    "<div>該当するお知らせはありません</div>",
    "<div>全 0件</div>",
    "<div>合計 0件</div>",
    "<div>検索結果 0件</div>",
    "<div>0件</div>",
  ]) {
    assert.deepEqual(parseNoticeListHtml(okHtml).warnings, [], okHtml);
  }
  assert.deepEqual(
    parseMessageListHtml(
      '<input type="hidden" name="is_gadget" value="0"><input type="hidden" name="msg_req_idx" value=""><input type="hidden" name="user_idx" value="">',
      { folder: "sent" }
    ).warnings,
    []
  );
  assert.deepEqual(
    parseNoticeListHtml('<input type="hidden" id="NOTICE_IDX" value="">', { scope: "saved" }).warnings,
    []
  );

  // Verify none of the 4 patterns are cached across two calls for both messages and bulletin
  const fakeBrowser = { close: async () => {}, withPage: async (fn) => fn({}) };
  const accountIdentity = { configured: true, backend: "keychain", username: "u-r4-m6" };

  for (const [idx, html] of partialZeroHtmls.entries()) {
    let msgCalls = 0;
    const msgCache = path.join(dir, `msg-${idx}`);
    for (let i = 0; i < 2; i++) {
      const listed = await listHoppiiItems(
        { source: "messages", folder: "inbox", range: "all" },
        {
          cacheDir: msgCache,
          accountIdentity,
          launchBrowser: async () => fakeBrowser,
          fetchMessages: async () => {
            msgCalls++;
            return parseMessageListHtml(html);
          },
        }
      );
      assert.equal(listed.coverage[0].status, "partial", html);
      assert.equal(listed.warnings[0]?.code, "HOPPII_MESSAGE_LIST_UNRECOGNIZED", html);
    }
    assert.equal(msgCalls, 2, `messages should not cache: ${html}`);

    let bulCalls = 0;
    const bulCache = path.join(dir, `bul-${idx}`);
    for (let i = 0; i < 2; i++) {
      const listed = await listHoppiiItems(
        { source: "bulletin", bulletin_scope: "active" },
        {
          cacheDir: bulCache,
          accountIdentity,
          launchBrowser: async () => fakeBrowser,
          fetchBulletin: async () => {
            bulCalls++;
            return parseNoticeListHtml(html);
          },
        }
      );
      assert.equal(listed.coverage[0].status, "partial", html);
      assert.equal(listed.warnings[0]?.code, "HOPPII_BULLETIN_LIST_UNRECOGNIZED", html);
    }
    assert.equal(bulCalls, 2, `bulletin should not cache: ${html}`);
  }
});

// --- M14: CIS faculty news conflict with broken row (invalid date or missing title) ---
test("M14: CIS faculty news detects UUID URL conflicts even when one colliding row has invalid date or missing title", async (t) => {
  const dir = makeTmpDir(t);
  const base = new URL("https://cis.hosei.ac.jp/news/2026/");
  const urlA = "/wp-content/uploads/a.pdf";
  const urlB = "/wp-content/uploads/b.pdf";

  const makePost = (uuid, url, title, dt = "2026-09-01T10:00:00+09:00") =>
    `<article class="row l_news l_cis l_internal" data-item-url="${url}" data-uuid="${uuid}" data-secret="0">
       <a href="${url}"><span class="l_news_category">学部</span>
       <time datetime="${dt}"></time>
       <h1 class="l_news_title">${title}</h1></a></article>`;

  const valid = makePost("uuid-dup", urlA, "正常行");
  const badDate = makePost("uuid-dup", urlB, "無効日付", "2026-02-30T10:00:00+09:00");
  const noTitle = makePost("uuid-dup", urlB, "");
  const other = makePost("uuid-ok", "/info/students/guidance/", "別記事");

  const cases = [
    ["valid + badDate", [valid, badDate, other]],
    ["badDate + valid", [badDate, valid, other]],
    ["valid + noTitle", [valid, noTitle, other]],
    ["noTitle + valid", [noTitle, valid, other]],
  ];

  for (const [idx, [label, rows]] of cases.entries()) {
    const html = `<div class="entries entries--archive">${rows.join("")}</div>`;
    const parsed = parseNewsList(html, base, "情報科学部", "cis");
    assert.deepEqual(parsed.items.map((i) => i.title), ["別記事"], label);
    assert.equal(parsed.conflict_ids.length, 1, label);
    assert.equal(parsed.failed_rows, 2, label);

    const cacheDir = path.join(dir, `case-${idx}`);
    const fetchMock = t.mock.method(globalThis, "fetch", async () =>
      new Response(html, { headers: { "Content-Type": "text/html; charset=UTF-8" } })
    );
    try {
      const list = await listFacultyNews({ faculty: "情報科学部", year: 2026, cacheDir });
      assert.deepEqual(list.items.map((i) => i.title), ["別記事"], label);
      assert.ok(list.warnings.some((w) => w.code === "FACULTY_NEWS_ID_CONFLICT"), label);

      await assert.rejects(
        getFacultyNewsItem({
          faculty: "情報科学部",
          source: "cis",
          year: 2026,
          item_id: parsed.conflict_ids[0],
          cacheDir,
        }),
        { code: "FACULTY_NEWS_UNAVAILABLE" },
        label
      );
    } finally {
      fetchMock.mock.restore();
    }
  }
});

// --- M15: Official syllabus duplicate ID detected before row-level field validation ---
test("M15: syllabus catalog excludes both rows on duplicate faculty:id even if one row has conflicting fields", async (t) => {
  const dir = makeTmpDir(t);
  const li = (id, name, pairs) =>
    `<li class="jp"><a href="preview.php?no_id=${id}&amp;gakubueng=AK&amp;nendo=2026"><div class="subjectTitle"><span class="jp">${name}</span></div><div class="subjectListSummary">${pairs.map(([k, v]) => `<p><span class="item jp">${k}</span>：${v}</p>`).join("")}</div></a></li>`;
  const page = (...rows) => `<h2><span class="jp">（${rows.length}件）</span></h2><ul>${rows.join("")}</ul>`;

  const goodRow = li(2601234, "正常科目", [["授業コード", "C1023"], ["開講時期", "秋学期"]]);
  const badFieldRow = li(2601234, "矛盾科目", [
    ["授業コード", "C1023"],
    ["授業コード", "J9999"],
    ["開講時期", "秋学期"],
  ]);
  const unrelatedRow = li(2609999, "別科目", [["授業コード", "J0420"], ["開講時期", "秋学期"]]);

  const cases = [
    ["normal then conflict", [goodRow, badFieldRow]],
    ["conflict then normal", [badFieldRow, goodRow]],
  ];

  for (const [idx, [label, pairRows]] of cases.entries()) {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(page(...pairRows)));
    try {
      const onlyDup = await catalogSearch({ year: 2026, query: "科目", cacheDir: path.join(dir, `only-${idx}`) });
      assert.ok(onlyDup.parse_error, label);
      assert.equal(onlyDup.failed_rows, 2, label);
      assert.equal(onlyDup.rows ?? undefined, undefined, label);

      fetchMock.mock.mockImplementation(async () => new Response(page(...pairRows, unrelatedRow)));
      const withOther = await searchSyllabus({ query: "科目", year: 2026, cacheDir: path.join(dir, `other-${idx}`) });
      assert.deepEqual(withOther.candidates.map((c) => c.syllabus_id), [2609999], label);
      assert.equal(withOther.failed_rows, 2, label);
      assert.deepEqual(withOther.warnings, [{ code: "SYLLABUS_PARTIAL", failed_rows: 2, total: 3 }], label);
    } finally {
      fetchMock.mock.restore();
    }
  }
});

// --- L1: OPAC headerless serial holdings table classification ---
test("L1: OPAC classifies headerless amode=12 serial summary rows into serial_holdings while keeping book rows in holdings", () => {
  const detailWrap = (tableHtml) => `<html><body>
    <h2 class="book-title"><span class="book-title-trd">Journal of Testing</span></h2>
    <table class="book-detail-table">
      <tr><th class="PUBLICATION">出版情報</th><td>東京 : テスト出版, 2020-.</td></tr>
      <tr><th class="BBBIBID">書誌ID</th><td>2100003999</td></tr>
    </table>
    <table class="library-info-table2">${tableHtml}</table>
  </body></html>`;

  const serialRow = `<tr>
    <td class="LOCATION">小金井図書館</td>
    <td class="VOLUMES">1(2020)-6(2025)</td>
    <td class="YEAR">2020-2025</td>
    <td class="CALLNO">P/007.6</td>
  </tr>`;

  const withHeader = parseOpacDetailHtml(
    detailWrap(
      `<tr><th class="LOCATION">配架場所</th><th class="VOLUMES">所蔵巻</th><th class="YEAR">所蔵年次</th><th class="CALLNO">請求記号</th></tr>` +
      serialRow
    ),
    { bibid: "2100003999", amode: "12" }
  );
  assert.equal(withHeader.serial_holdings.length, 1);
  assert.equal(withHeader.holdings.length, 0);
  assert.equal(withHeader.serial_holdings[0].years, "2020-2025");
  assert.equal(withHeader.serial_holdings[0].volumes, "1(2020)-6(2025)");

  const headerlessSerial = parseOpacDetailHtml(
    detailWrap(serialRow),
    { bibid: "2100003999", amode: "12" }
  );
  assert.equal(headerlessSerial.serial_holdings.length, 1);
  assert.equal(headerlessSerial.holdings.length, 0);
  assert.equal(headerlessSerial.serial_holdings[0].years, "2020-2025");
  assert.equal(headerlessSerial.serial_holdings[0].volumes, "1(2020)-6(2025)");

  const headerlessBook = parseOpacDetailHtml(
    detailWrap(
      `<tr>
        <td class="LOCATION">小金井図書館</td>
        <td class="VOLUME">第1巻</td>
        <td class="CALLNO">007.6/T</td>
        <td class="BARCODE">B9001</td>
        <td class="CONDITION">貸出可</td>
      </tr>`
    ),
    { bibid: "2100003999", amode: "11" }
  );
  assert.equal(headerlessBook.serial_holdings.length, 0);
  assert.equal(headerlessBook.holdings.length, 1);
  assert.equal(headerlessBook.holdings[0].barcode, "B9001");
});
}
