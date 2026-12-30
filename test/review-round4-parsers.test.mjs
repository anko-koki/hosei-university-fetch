import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { dateMentions } from "../src/core/dates.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { publicResult, redactText } from "../src/core/redact.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { getDueItems, parseLmsItem, sweepBody } from "../src/layers/due.mjs";
import { listSiteItems } from "../src/sources/site.mjs";
import { parseMessageListHtml, parseNoticeListHtml } from "../src/sources/hoppii.mjs";
import { listHoppiiItems } from "../src/layers/hoppii.mjs";
import { catalogSearch, searchSyllabus } from "../src/layers/syllabus-catalog.mjs";
import { listFacultyNews, getFacultyNewsItem } from "../src/layers/faculty-news.mjs";
import { parseNewsList } from "../src/layers/faculty-news-html.mjs";
import { parseOpacDetailHtml } from "../src/layers/opac.mjs";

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
