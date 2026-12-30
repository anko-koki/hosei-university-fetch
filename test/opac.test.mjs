import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { searchOpac, getOpacItem } from "../src/index.mjs";
import { auditedOperation } from "../src/core/audit.mjs";
import {
  OPAC_CACHE_TTLS,
  OPAC_ORIGIN,
  assertAllowedOpacUrl,
  buildOpacSearchUrl,
  classifyLibrary,
  classifyLoanStatus,
  parseDispStatCall,
  parseOpacDetailHtml,
  parseOpacSearchHtml,
  parsePublicationString,
  parseTitleStatement,
  resetOpacRuntimeState,
  sanitizeOnlineUrl,
  sanitizeOpacText,
  unsafeOpacQuery,
  validateBlstatHtml,
} from "../src/layers/opac.mjs";
import { createMcpHandler, MCP_TOOLS } from "../src/mcp/server.mjs";

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "opac");

async function loadFixture(name) {
  return readFile(path.join(FIXTURES_DIR, name), "utf8");
}

async function tempCache(t) {
  resetOpacRuntimeState();
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "uf-opac-"));
  t.after(() => {
    resetOpacRuntimeState();
    return rm(cacheDir, { force: true, recursive: true });
  });
  return cacheDir;
}

function searchListHtml({
  total = 2,
  querySummary = "検索キーワード：(全ての項目から: アルゴリズム)",
  items = [],
  isbnEntries = [],
  zeroHit = false,
  extraTabsHtml = "",
} = {}) {
  if (zeroHit) {
    return `<html><body><div id="list_tabs_0">
      <script>
        $(document).ready(function(){
          $("#search_none_msg_0").append('<p class="sta-info">該当する資料が学内に見つかりません。別の検索語で検索してください。</p>');
        });
      </script>
    </div>${extraTabsHtml}</body></html>`;
  }
  const lis = items
    .map((item, idx) => {
      const amode = item.amode ?? (item.datatype === "20" || item.datatype === "29" ? "12" : "11");
      const inputBibid = item.inputBibid ?? item.bibid ?? "";
      const hrefBibid = item.hrefBibid ?? item.bibid ?? "";
      return `<li>
        <div class="search-result-left">
          <div class="search-result-check">
            <input type="hidden" name="list_bibid" value="${inputBibid}">
            <input type="hidden" name="list_datatype" value="${item.datatype ?? "10"}">
            <span class="result-num">${item.rank ?? idx + 1}.</span>
          </div>
        </div>
        <div class="search-result-right">
          <p class="result-book-title">
            <a href="/opac/opac_details/?reqCode=fromlist&amp;lang=0&amp;amode=${amode}&amp;bibid=${hrefBibid}&amp;opkey=TEST_OPKEY&amp;start=1">${item.title ?? ""}</a>
          </p>
          <p class="result-book-publisher">${item.publisherRaw ?? ""}</p>
          <p class="book-type">${item.typeText ?? `図書 &lt;${hrefBibid}&gt;`}</p>
        </div>
      </li>`;
    })
    .join("\n");

  const imgScript = isbnEntries.length
    ? `<script>img_out_link_list_all('/opac/opac_imgoutlink/', '${JSON.stringify([isbnEntries])}', 'TEST_CSRF', 'google', '1');</script>`
    : "";

  return `<html><body>
    <div id="list_tabs_0">
      <p class="current-search-key">${querySummary}</p>
      <div class="sort-section">該当件数:${total.toLocaleString("en-US")}件 並び順: 関連度</div>
      <div id="search-result-list"><ul class="result-list">${lis}</ul></div>
    </div>
    ${extraTabsHtml}
    ${imgScript}
  </body></html>`;
}

function bookDetailHtml({
  bibid = "1400567270",
  includeBibidRow = true,
  extraBibidRow = null,
  category = "図書",
  reading = "アルゴリズム ニュウモン",
  titleTrd = "アルゴリズム入門 / 渡部有隆[著]",
  series = "(Compass algorithms)",
  pub = "東京 : マイナビ出版 , 2026.9",
  isbn = "9784839989286",
  ncid = "BD2092666X",
  authorsHtml = "渡部, 有隆 著者 &lt;ワタノベ, ユタカ&gt;<br>秋葉, 拓哉",
  holdings = [],
  extraHoldingRowsHtml = "",
} = {}) {
  const rows = holdings
    .map((h) => {
      const onlineCell = h.onlineUrl
        ? `<td class="w-btn-2 ONLINE"><a href="${h.onlineUrl}">URL</a></td>`
        : "";
      const condCell =
        h.rawCondHtml !== undefined
          ? h.rawCondHtml
          : h.blipkey
            ? `<span id="blstat_block_${h.blipkey}"></span><script>dispStatName('/opac/opac_blstat/', '50', '1', '${h.lkcd ?? "1"}', '${h.blipkey}', '${h.prlndflg ?? "0"}', '1', '${h.odrno ?? ""}', '1', '', '0', '%E8%BF%94%E5%8D%B4%E6%9C%9F%E9%99%90', 'waiting...');</script>`
            : (h.staticCond ?? "");
      return `<tr class="library-info-data">
        ${onlineCell}
        <td class="w-short-left LOCATION">${h.location}</td>
        <td class="w-short-left VOLUME">${h.volume ?? ""}</td>
        <td class="w-shorter CALLNO">${h.callno ?? ""}</td>
        <td class="w-shorter BARCODE">${h.barcode ?? ""}</td>
        <td class="w-shorter CONDITION">${condCell}</td>
        <td class="w-short-left COMMENTS">${h.comments ?? ""}</td>
        <td class="w-short-left RESTRICTION">${h.restriction ?? ""}</td>
      </tr>`;
    })
    .join("\n");

  return `<html><body>
    <h2 class="book-title">
      ${category ? `<span class="book-title-kana">＜${category}＞</span><br>` : ""}
      ${reading ? `<span class="book-title-kana">${reading}</span><br>` : ""}
      ${titleTrd !== null ? `<span class="book-title-trd">${titleTrd}</span>` : ""}
      ${series ? `<span id="PTBL" class="ptbl_list">${series}</span>` : ""}
    </h2>
    <table class="book-detail-table">
      <tr><th class="PUBLICATION">出版情報</th><td>${pub}</td></tr>
      ${isbn ? `<tr><th class="BBISBN">ISBN</th><td>${isbn}</td></tr>` : ""}
      <tr><th class="LANGUAGE">本文言語</th><td>日本語</td></tr>
    </table>
    <table class="book-detail-table">
      <tr><th class="AHDNG">著者標目</th><td>${authorsHtml}</td></tr>
      <tr><th class="BBCLS">分 類</th><td>NDC9:007.64<br>NDC10:007.64</td></tr>
      <tr><th class="BBSUBJECT">件 名</th><td>NDLSH:アルゴリズム<br>NDLSH:データ構造</td></tr>
      <tr><th class="BBNOTE">一般注記</th><td>参考文献: p476<br>改訂版</td></tr>
      ${includeBibidRow ? `<tr><th class="BBBIBID">書誌ID</th><td>${bibid}</td></tr>` : ""}
      ${extraBibidRow ? `<tr><th class="BBBIBID">書誌ID</th><td>${extraBibidRow}</td></tr>` : ""}
      ${ncid ? `<tr><th class="NCID">NCID</th><td>${ncid}</td></tr>` : ""}
    </table>
    <table class="library-info-table2">
      <tr>
        ${holdings.some((h) => h.onlineUrl) ? '<th class="ONLINE">URL</th>' : ""}
        <th class="LOCATION">配架場所</th><th class="VOLUME">巻 次</th>
        <th class="CALLNO">請求記号</th><th class="BARCODE">資料番号</th>
        <th class="CONDITION">状 態</th><th class="COMMENTS">コメント</th>
        <th class="RESTRICTION">利用注記</th>
      </tr>
      ${rows}
      ${extraHoldingRowsHtml}
    </table>
  </body></html>`;
}

test("I1 N5 N8: every OPAC fixture uses dummy credentials and clean ASCII whitespace", async () => {
  for (const name of await readdir(FIXTURES_DIR)) {
    const html = await loadFixture(name);
    assert.doesNotMatch(html, /[a-f0-9]{32,}/i, name);
    assert.doesNotMatch(html, /(?:opkey|tikey|sesskey|csrf(?:middleware)?token|token|sessionid|password)=(?!TEST_[A-Z_]+(?:[&"'\s]|$))[^&"'\s]+/i, name);
    assert.doesNotMatch(html, /[ \t]+$|^[ \t]* \t/m, name);
  }
});

// --- I1: Real-OPAC-derived anonymized fixtures ---
test("real anonymized OPAC fixtures parse accurately across books, ebooks, serials, ejournals, zero hits, and deleted records", async () => {
  // Real series book fixture includes a parent-series link (bibid=1010375663) inside
  // `.result-book-publisher` and must still resolve cleanly to record 1100150570.
  const searchBook = parseOpacSearchHtml(await loadFixture("search-book.html"), { page: 1, per_page: 20 });
  assert.equal(searchBook.total_count, 1);
  assert.equal(searchBook.items.length, 1);
  assert.equal(searchBook.items[0].item_id, "opac:1100150570");
  assert.equal(searchBook.items[0].title, "統計学入門");
  assert.equal(searchBook.items[0].publisher, "東京大学出版会");
  assert.equal(searchBook.items[0].publication_year, 1991);
  assert.equal(searchBook.items[0].series, "基礎統計学 / 東京大学教養学部統計学教室編 ; 1");
  assert.equal(searchBook.items[0].isbn, "9784130420655");
  assert.equal(searchBook.items[0].ncid, "BN06504534");
  assert.equal(searchBook.failed_rows, 0);

  const searchZero = parseOpacSearchHtml(await loadFixture("search-zero.html"), { page: 1, per_page: 20 });
  assert.equal(searchZero.total_count, 0);
  assert.deepEqual(searchZero.items, []);

  const detailBook = parseOpacDetailHtml(await loadFixture("detail-book-holdings.html"), {
    bibid: "1100150570",
    amode: "11",
  });
  assert.equal(detailBook.bibid, "1100150570");
  assert.equal(detailBook.title, "統計学入門");
  assert.equal(detailBook.holdings.length, 8);
  assert.equal(detailBook.failed_holding_rows, 0);
  assert.equal(detailBook.holdings[0].library, "市ヶ谷図書館");
  assert.equal(detailBook.holdings[0].disp_stat_params.blipkey, "BL1344476");
  assert.equal(detailBook.holdings[6].library, "学部資料室");
  assert.equal(detailBook.holdings[6].restriction, "禁帯出");

  const detailEbook = parseOpacDetailHtml(await loadFixture("detail-ebook.html"), {
    bibid: "EB01734890",
    amode: "11",
  });
  assert.equal(detailEbook.bibid, "EB01734890");
  assert.equal(detailEbook.holdings.length, 1);
  assert.equal(detailEbook.holdings[0].is_online, true);
  assert.equal(detailEbook.holdings[0].online_url, "https://kinoden.kinokuniya.co.jp/hosei_u/bookdetail/p/KP00116937");

  const detailSerial = parseOpacDetailHtml(await loadFixture("detail-serial.html"), {
    bibid: "2100003906",
    amode: "12",
  });
  assert.equal(detailSerial.bibid, "2100003906");
  assert.equal(detailSerial.record_type, "serial");
  assert.deepEqual(detailSerial.issn, ["04478053"]);
  assert.equal(detailSerial.serial_holdings.length, 2);
  assert.equal(detailSerial.serial_holdings[0].library, "小金井図書館");
  assert.equal(detailSerial.serial_holdings[1].library, "学部資料室");

  const detailEj = parseOpacDetailHtml(await loadFixture("detail-ejournal.html"), {
    bibid: "EJ00048849",
    amode: "12",
  });
  assert.equal(detailEj.bibid, "EJ00048849");
  assert.equal(detailEj.holdings.length, 1);
  assert.equal(detailEj.holdings[0].is_online, true);
  assert.equal(detailEj.holdings[0].library, "電子リソース");
  assert.match(detailEj.holdings[0].online_url, /^https:\/\/search\.ebscohost\.com\//);

  const detailDeleted = parseOpacDetailHtml(await loadFixture("detail-deleted.html"), {
    bibid: "9999999999",
    amode: "11",
  });
  assert.equal(detailDeleted.not_found, true);
});

// --- H1 & M7: Input validation, secret protection, and digest-only cache ---
test("H1 & M7: buildOpacSearchUrl rejects secrets, URLs, invalid types, control chars, and misaligned identifiers", () => {
  const built = buildOpacSearchUrl({
    title: "統計学入門",
    query: "データ解析",
    author: "東京大学",
    library: "市ヶ谷図書館",
    material_type: "book",
    year_from: 2020,
    year_to: 2026,
    sort: "year_desc",
    page: 2,
    per_page: 50,
  });
  const params = new URL(built.url).searchParams;
  assert.equal(params.get("con1_exp"), "all");
  assert.equal(params.get("kywd1_exp"), "データ解析");
  assert.equal(params.get("con2_exp"), "titlekey_ja");
  assert.equal(params.get("con3_exp"), "alkey");
  assert.deepEqual(params.getAll("dpmc_exp[]"), ["市ヶ谷図書館"]);
  assert.deepEqual(params.getAll("file_exp[]"), ["1"]);
  assert.equal(params.get("start"), "51");

  // Valid ISBN-10, ISBN-13, prefix, ISSN, NCID
  assert.equal(new URL(buildOpacSearchUrl({ isbn: "978-4-8399-8928-6" }).url).searchParams.get("kywd1_exp"), "9784839989286");
  assert.equal(new URL(buildOpacSearchUrl({ isbn: "4-7710-1390-X" }).url).searchParams.get("kywd1_exp"), "477101390X");
  assert.equal(new URL(buildOpacSearchUrl({ issn: "0447-8053" }).url).searchParams.get("kywd1_exp"), "04478053");
  assert.equal(new URL(buildOpacSearchUrl({ ncid: "bd2092666x" }).url).searchParams.get("kywd1_exp"), "BD2092666X");

  // H1: unsafeQuery rejects URLs, encoded credentials, passwords, opkey, bearer tokens
  for (const dangerous of [
    "https://example.com/secret",
    "password=hunter2",
    "api_key:sk_live_123",
    "opkey=SYNTHETIC_OPKEY_0001",
    "Bearer eyJhbGciOiJIUzI1NiJ9",
    "tok%65n%3dabc123",
    "user:pass@host.example",
    "www.hosei.ac.jp",
    "ｐａｓｓｗｏｒｄ＝１２３４",
  ]) {
    assert.equal(unsafeOpacQuery(dangerous), true, `Expected unsafe: ${dangerous}`);
    assert.throws(() => buildOpacSearchUrl({ query: dangerous }), { code: "INVALID_ARGUMENT" });
    assert.throws(() => buildOpacSearchUrl({ title: dangerous }), { code: "INVALID_ARGUMENT" });
  }

  // M7: strict schema-aligned runtime validation (no coercion, no INTERNAL_ERROR)
  for (const invalid of [
    null,
    [],
    {},
    { query: "   " },
    { query: "a\u0001b" },
    { query: "a\nb" },
    { query: " ".repeat(200) + "a" },
    { query: "a", title: "b", author: "c", publisher: "d" },
    { query: "a", material_type: ["book"] },
    { query: "a", sort: ["relevance"] },
    { query: "a", library: ["市ヶ谷図書館"] },
    { query: "a", library: "存在しない図書館" },
    { query: "a", material_type: "dvd" },
    { query: "a", year_from: 2025, year_to: 2020 },
    { query: "a", year_from: "2020" },
    { query: "a", sort: null },
    { query: "a", per_page: 500 },
    { query: "a", per_page: "20" },
    { query: "a", page: 0 },
    { query: "a", page: 51 },
    { isbn: "XXXX" },
    { isbn: "123" },
    { issn: "1234" },
    { issn: "ABCDEFGH" },
    { ncid: "AB" },
    { ncid: "bad id!" },
  ]) {
    assert.throws(() => buildOpacSearchUrl(invalid), { code: "INVALID_ARGUMENT" });
  }
});

test("H1: search cache stores only SHA-256 identity (no raw URL) and sanitizes transport errors", async (t) => {
  const cacheDir = await tempCache(t);
  let throwRawTransport = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (throwRawTransport) {
      throw new TypeError("fetch failed for https://opac.lib.hosei.ac.jp/opac/opac_search/?kywd1_exp=secret&token=abc");
    }
    return new Response(
      searchListHtml({
        total: 1,
        querySummary: "検索キーワード：統計学 password=leaked opkey=B999",
        items: [{ bibid: "1400567270", title: "統計学 / 著者", publisherRaw: "東京 : A社 , 2025" }],
      })
    );
  });

  // Unsafe input never touches fetch
  await assert.rejects(() => searchOpac({ query: "統計 password=secret", cacheDir, minDelayMs: 0 }), {
    code: "INVALID_ARGUMENT",
  });
  assert.equal(fetch.mock.callCount(), 0);

  // The summary is built from validated arguments only and never stored.
  const ok = await searchOpac({ query: "統計学", cacheDir, minDelayMs: 0 });
  assert.equal(ok.query_summary, "統計学");

  const files = await readdir(cacheDir);
  assert.equal(files.length, 1);
  const rawDisk = await readFile(path.join(cacheDir, files[0]), "utf8");
  const parsedDisk = JSON.parse(rawDisk);
  assert.equal("url" in parsedDisk, false);
  assert.equal("query_summary" in parsedDisk.value, false);
  assert.match(parsedDisk.identity, /^[a-f0-9]{64}$/);
  assert.equal(rawDisk.includes("opac_search"), false);
  assert.equal(rawDisk.includes("leaked"), false);

  // Transport exception message containing raw URL is never persisted or returned
  throwRawTransport = true;
  await assert.rejects(
    () => searchOpac({ query: "ネットワーク障害", cacheDir, minDelayMs: 0 }),
    (err) => {
      assert.equal(err.code, "OPAC_UNAVAILABLE");
      assert.equal(err.message, "OPAC request failed.");
      return true;
    }
  );
  const allDisk = await Promise.all((await readdir(cacheDir)).map((f) => readFile(path.join(cacheDir, f), "utf8")));
  for (const content of allDisk) {
    assert.equal(content.includes("token=abc"), false);
    assert.equal(content.includes("kywd1_exp=secret"), false);
  }
});

// --- H2 & M2: bibid cross-verification, tab scoping, all-row failure, missing rows, pagination ---
test("H2 & M2: search and detail reject mismatched/missing bibids, empty titles, cross-tab rows, and all-row failures", async (t) => {
  const cacheDir = await tempCache(t);

  // Search row with hidden ID != link ID is rejected as failed_row; tab 5 ignored; missing rows counted
  const mixedHtml = searchListHtml({
    total: 20,
    items: [
      { inputBibid: "1000000001", hrefBibid: "1000000002", title: "取り違え本 / 著者", publisherRaw: "東京 : A社 , 2025" },
      { bibid: "1400567270", title: "正常本 / 著者", publisherRaw: "東京 : B社 , 2025" },
    ],
    extraTabsHtml: `<div id="list_tabs_5"><ul class="result-list"><li>
      <input type="hidden" name="list_bibid" value="9999999999">
      <p class="result-book-title"><a href="/opac/opac_details/?amode=11&amp;bibid=9999999999">別タブ本</a></p>
    </li></ul></div>`,
  });
  const parsed = parseOpacSearchHtml(mixedHtml, { page: 1, per_page: 20 });
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].bibid, "1400567270");
  // 1 mismatched row + 18 missing rows (20 expected - 2 present) = 19 failed_rows
  assert.equal(parsed.failed_rows, 19);
  assert.equal(parsed.warnings[0].code, "PARTIAL_PARSE_FAILURE");
  assert.equal(parsed.has_next_page, false);
  assert.equal(parsed.next_page, null);

  // total=2, 1 failed row -> has_next_page must be FALSE (based on total/per_page, not items.length)
  const partialSmall = parseOpacSearchHtml(
    searchListHtml({
      total: 2,
      items: [
        { inputBibid: "A1", hrefBibid: "B2", title: "壊れた行" },
        { bibid: "1400567270", title: "正常行 / 著者" },
      ],
    }),
    { page: 1, per_page: 20 }
  );
  assert.equal(partialSmall.has_next_page, false);
  assert.equal(partialSmall.next_page, null);

  // All rows failing parse on non-empty search -> parse_error -> OPAC_UNAVAILABLE (not ok: true)
  const allBroken = parseOpacSearchHtml(
    searchListHtml({ total: 1, items: [{ inputBibid: "A1", hrefBibid: "B2", title: "壊れた行" }] }),
    { page: 1, per_page: 20 }
  );
  assert.ok(allBroken.parse_error);

  // Out-of-range page discards any stray first-page items and warns PAGE_OUT_OF_RANGE
  const oobWithStray = parseOpacSearchHtml(
    searchListHtml({ total: 5, items: [{ bibid: "1400567270", rank: 1, title: "先頭ページの誤返却" }] }),
    { page: 2, per_page: 20 }
  );
  assert.equal(oobWithStray.items.length, 0);
  assert.equal(oobWithStray.warnings[0].code, "PAGE_OUT_OF_RANGE");

  // Random "見つかりません" without #search_none_msg_0 must NOT be treated as 0 hits
  assert.throws(
    () => parseOpacSearchHtml("<html><body><div id='list_tabs_0'><p>ページが見つかりません</p></div></body></html>"),
    /Unrecognized OPAC search response/
  );

  // H2: Detail page missing BBBIBID, duplicate conflicting BBBIBID, or empty h2.book-title fails closed
  assert.equal(
    parseOpacDetailHtml(bookDetailHtml({ bibid: "1400567270", includeBibidRow: false }), { bibid: "1400567270" })
      .bibid_missing,
    true
  );
  assert.equal(
    parseOpacDetailHtml(bookDetailHtml({ bibid: "1400567270", extraBibidRow: "9999999999" }), { bibid: "1400567270" })
      .bibid_mismatch,
    true
  );
  assert.throws(
    () => parseOpacDetailHtml(bookDetailHtml({ bibid: "1400567270", category: "", reading: "", titleTrd: "" }), { bibid: "1400567270" }),
    /title missing/
  );

  // End-to-end: searchOpac throws OPAC_UNAVAILABLE on all-row parse failure; getOpacItem throws on missing BBBIBID
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("/opac/opac_search/")) {
      return new Response(searchListHtml({ total: 1, items: [{ inputBibid: "A1", hrefBibid: "B2", title: "壊れた行" }] }));
    }
    return new Response(bookDetailHtml({ bibid: "1400567270", includeBibidRow: false }));
  });
  await assert.rejects(() => searchOpac({ query: "全行失敗", cacheDir, minDelayMs: 0 }), { code: "OPAC_UNAVAILABLE" });
  await assert.rejects(() => getOpacItem({ bibid: "1400567270", record_type: "book", cacheDir, minDelayMs: 0 }), {
    code: "OPAC_UNAVAILABLE",
  });
});

// --- H3 & L1: Strict opac_blstat validation, calendar dates, reservation formats, ISBD multi-area ---
test("H3 & L1: validateBlstatHtml & classifyLoanStatus reject invalid 200 responses and parse edge cases accurately", () => {
  // Valid full-width space -> available
  assert.equal(validateBlstatHtml("　").valid, true);
  assert.equal(classifyLoanStatus({ statusRaw: "　", statusFetched: true }).availability, "available");

  // H3: 0-byte, ASCII blank, empty HTML doc, maintenance/login page, negated sentence MUST NOT be available/checked_out
  for (const bad of [
    "",
    "   \n\t ",
    "<html><body></body></html>",
    "<!DOCTYPE html><html><head><title>メンテナンス</title></head><body>メンテナンス中</body></html>",
    "<div>ログインしてください</div>",
    "ただいま貸出中の資料を確認できません",
  ]) {
    assert.equal(validateBlstatHtml(bad).valid, false, `Expected invalid blstat: ${JSON.stringify(bad)}`);
    const res = classifyLoanStatus({ statusRaw: bad, statusFetched: true });
    assert.equal(res.availability, "unknown");
    assert.equal(res.reservation_count, null);
    assert.ok(res.status_error);
  }

  // Real checked_out & on_hold & reservation formats
  const checkedOut = classifyLoanStatus({
    statusRaw: "貸出中[2027.01.12返却期限]<br />予約: 2人",
    statusFetched: true,
  });
  assert.equal(checkedOut.availability, "checked_out");
  assert.equal(checkedOut.due_date, "2027-01-12");
  assert.equal(checkedOut.reservation_count, 2);

  // L1: Invalid calendar date (2027.13.32) and hold expiry (取置期限) are NOT returned as due_date
  assert.equal(
    classifyLoanStatus({ statusRaw: "貸出中[2027.13.32返却期限]", statusFetched: true }).due_date,
    null
  );
  const holdExpiry = classifyLoanStatus({
    statusRaw: "取置中(市ヶ谷)[2027.01.20取置期限]<br />予約(1人)",
    statusFetched: true,
  });
  assert.equal(holdExpiry.availability, "on_hold");
  assert.equal(holdExpiry.due_date, null);
  assert.equal(holdExpiry.reservation_count, 1);

  // L1: Contradictory restriction="禁帯出" + statusRaw="貸出可"
  const contra = classifyLoanStatus({ statusRaw: "貸出可", restriction: "禁帯出", statusFetched: true });
  assert.equal(contra.availability, "in_library_only");
  assert.match(contra.status_text, /禁帯出/);

  // L1: Multi-area ISBD publication string
  const multiArea = parsePublicationString("改訂版. - 第2巻. - 東京 : A社 , 2020.");
  assert.equal(multiArea.edition, "改訂版");
  assert.equal(multiArea.volume_info, "第2巻");
  assert.equal(multiArea.publisher, "A社");
  assert.equal(multiArea.publication_year, 2020);

  // L1: Location containing 電子ブック classified as 電子リソース
  assert.equal(classifyLibrary("市:電子ブック"), "電子リソース");
  assert.equal(classifyLibrary("市:1F"), "市ヶ谷図書館");
  assert.equal(classifyLibrary("小:2閲1F学習"), "小金井図書館");
  assert.deepEqual(parseTitleStatement("統計学入門 / 東大"), {
    title: "統計学入門",
    author: "東大",
    title_statement: "統計学入門 / 東大",
  });
  assert.equal(
    parseDispStatCall(
      "dispStatName('/opac/opac_blstat/', '50', '1', '1', 'BL8009907', '1', '1', '0000032693', '1', '', '0', '%E8%BF%94%E5%8D%B4%E6%9C%9F%E9%99%90', 'waiting...');"
    ).blipkey,
    "BL8009907"
  );
});

// --- M6 & L2: URL guard strict params, audit counting, redaction, and online_url sanitization ---
test("M6 & L2: assertAllowedOpacUrl enforces param allowlists, counts blocked attempts, strips userinfo, and sanitizeOnlineUrl filters unsafe links", () => {
  assert.doesNotThrow(() =>
    assertAllowedOpacUrl(`${OPAC_ORIGIN}/opac/opac_search/?lang=0&amode=2&cmode=0&smode=1&kywd1_exp=a&con1_exp=all`)
  );
  assert.doesNotThrow(() =>
    assertAllowedOpacUrl(`${OPAC_ORIGIN}/opac/opac_details/?lang=0&amode=11&bibid=1400567270`)
  );
  assert.doesNotThrow(() =>
    assertAllowedOpacUrl(`${OPAC_ORIGIN}/opac/opac_blstat/?lang=0&blipkey=BL1344476`)
  );
  assert.doesNotThrow(() =>
    assertAllowedOpacUrl(`${OPAC_ORIGIN}/opac/opac_link/bibid/1400567270/`)
  );

  for (const [url, method] of [
    [`${OPAC_ORIGIN}/opac/opac_search/?lang=0&amode=2&cmode=0`, "POST"],
    [`http://opac.lib.hosei.ac.jp/opac/opac_search/?lang=0&amode=2&cmode=0`, "GET"],
    [`https://user:secret@opac.lib.hosei.ac.jp/opac/opac_search/?lang=0&amode=2&cmode=0`, "GET"],
    [`${OPAC_ORIGIN}/opac/opac_search/?lang=0&amode=2&cmode=0&extra=1`, "GET"],
    [`${OPAC_ORIGIN}/opac/opac_details/?lang=0&amode=11&bibid=1400567270&bibid=999`, "GET"],
    [`${OPAC_ORIGIN}/opac/opac_details/?lang=0&amode=11&bibid=1400567270&loginMode=disp`, "GET"],
    [`${OPAC_ORIGIN}/opac/odr/?lang=0&blkey=1038006&bibid=1010129759`, "GET"],
    [`${OPAC_ORIGIN}/opac/odr_stat/?lang=0`, "GET"],
    [`${OPAC_ORIGIN}/opac/ill/?lang=0`, "GET"],
    [`${OPAC_ORIGIN}/opac/bok_req/?lang=0`, "GET"],
    [`${OPAC_ORIGIN}/opac/rsv/?lang=0`, "GET"],
    [`${OPAC_ORIGIN}/opac/us_info/?lang=0`, "GET"],
    [`${OPAC_ORIGIN}/opac/myopac/bookmark/add/`, "GET"],
    [`${OPAC_ORIGIN}/opac/opac_search_localhold/`, "POST"],
  ]) {
    assert.throws(() => assertAllowedOpacUrl(url, { method }), { code: "SAFETY_VIOLATION" });
  }

  // M6: sanitizeOnlineUrl accepts clean HTTPS ebook URLs and rejects unsafe links
  assert.deepEqual(sanitizeOnlineUrl("https://kinoden.kinokuniya.co.jp/hosei_u/bookdetail/p/KP1"), {
    url: "https://kinoden.kinokuniya.co.jp/hosei_u/bookdetail/p/KP1",
    unsafe: false,
  });
  for (const unsafeUrl of [
    "http://ebook.example.com/item",
    "https://user:pass@ebook.example.com/item",
    "https://opac.lib.hosei.ac.jp/opac/odr/?bibid=123",
    "https://opac.lib.hosei.ac.jp/opac/opac_search/?loginMode=disp",
    "https://ebook.example.com/view?opkey=B123",
    "https://ebook.example.com/view?token=secret",
  ]) {
    assert.deepEqual(sanitizeOnlineUrl(unsafeUrl), { url: null, unsafe: true }, `Expected unsafe: ${unsafeUrl}`);
  }
});

test("L2 & L3: blocked OPAC URLs count in audit without userinfo/query, and 30m detail / 5m blstat / 5m out-of-range TTLs hold", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);

  // L2: auditedOperation records total_requests=1 and strips user:secret@ and query string
  const blockedOp = auditedOperation(async () => {
    assertAllowedOpacUrl("https://alice:hunter2@opac.lib.hosei.ac.jp/opac/odr/?secret=xyz");
  });
  await assert.rejects(
    () => blockedOp(),
    (err) => {
      assert.equal(err.code, "SAFETY_VIOLATION");
      assert.equal(err.details.safety_audit.total_requests, 1);
      assert.equal(err.details.safety_audit.mutating_requests_attempted, 1);
      assert.equal(err.details.safety_audit.blocked_requests[0].url, "https://opac.lib.hosei.ac.jp/opac/odr/");
      return true;
    }
  );

  // L3 + M1: clean detail caches 30m, blstat caches 5m, PAGE_OUT_OF_RANGE caches 5m retry TTL
  let detailCalls = 0;
  let blCalls = 0;
  let searchCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/opac/opac_search/") {
      searchCalls++;
      return new Response(searchListHtml({ total: 5, items: [] }));
    }
    if (parsed.pathname === "/opac/opac_details/") {
      detailCalls++;
      return new Response(
        bookDetailHtml({
          bibid: "1400567270",
          holdings: [{ location: "市:1F", barcode: "101", blipkey: "BL101" }],
        })
      );
    }
    if (parsed.pathname === "/opac/opac_blstat/") {
      blCalls++;
      return new Response("　");
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  // PAGE_OUT_OF_RANGE expires at 5m (retry TTL), not 30m
  await searchOpac({ query: "範囲外", page: 2, cacheDir, minDelayMs: 0 });
  assert.equal(searchCalls, 1);
  now += OPAC_CACHE_TTLS.search_retry_ms - 1;
  await searchOpac({ query: "範囲外", page: 2, cacheDir, minDelayMs: 0 });
  assert.equal(searchCalls, 1);
  now += 1;
  await searchOpac({ query: "範囲外", page: 2, cacheDir, minDelayMs: 0 });
  assert.equal(searchCalls, 2);

  // Clean detail (30m) vs blstat (5m)
  const d1 = await getOpacItem({ bibid: "1400567270", record_type: "book", cacheDir, minDelayMs: 0 });
  assert.equal(d1.cache.biblio, "miss");
  assert.equal(d1.cache.loan_status, "miss");
  assert.equal(detailCalls, 1);
  assert.equal(blCalls, 1);

  const metadataOnly = { bibid: "1400567270", record_type: "book", include_loan_status: false, cacheDir, minDelayMs: 0 };
  now += OPAC_CACHE_TTLS.loan_status_ms;
  assert.equal((await getOpacItem(metadataOnly)).cache.biblio, "hit");
  assert.equal(detailCalls, 1);
  const d2 = await getOpacItem({ ...metadataOnly, include_loan_status: true });
  assert.equal(d2.cache.biblio, "miss");
  assert.equal(d2.cache.loan_status, "miss");
  assert.equal(detailCalls, 2);
  assert.equal(blCalls, 2);

  now += OPAC_CACHE_TTLS.detail_ms - 1;
  assert.equal((await getOpacItem(metadataOnly)).cache.biblio, "hit");
  now++;
  assert.equal((await getOpacItem(metadataOnly)).cache.biblio, "miss");
  assert.equal(detailCalls, 3);
  assert.equal(blCalls, 2);
});

// --- M1, M4, M6, M8, L3: Caching TTLs, corrupted cache validation, per-copy provenance, partial failures ---
test("M1, M4, M6, M8 & L3: detail (30m) + loan_status (5m) cache separation, corrupted cache recovery, include_loan_status=false, and accurate accounting", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);

  let bl1Status = "　";
  let bl2Status = "貸出中[2027.01.12返却期限]<br />予約(1人)";
  let bl2HttpError = false;
  const calls = [];

  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, referer: init.headers?.Referer ?? null });
    const parsed = new URL(url);
    if (parsed.pathname === "/opac/opac_details/") {
      return new Response(
        bookDetailHtml({
          bibid: "1100150570",
          holdings: [
            { location: "市:1F", callno: "417/TO", barcode: "10101", blipkey: "BL1" },
            { location: "小:2閲1F学習", callno: "417/To46", barcode: "10501", blipkey: "BL2" },
            { location: "多:2F", callno: "417/M", barcode: "10201", rawCondHtml: "<script>brokenCall();</script>" },
            {
              location: "図:電子ジャーナル・電子ブック",
              barcode: "B001",
              blipkey: "BL4",
              lkcd: "5",
              onlineUrl: "https://opac.lib.hosei.ac.jp/opac/odr/?bibid=1100150570",
            },
          ],
          // Row missing td.LOCATION -> failed_holding_rows++
          extraHoldingRowsHtml: `<tr class="library-info-data"><td class="BARCODE">99999</td></tr>`,
        })
      );
    }
    if (parsed.pathname === "/opac/opac_blstat/") {
      const key = parsed.searchParams.get("blipkey");
      if (key === "BL1") return new Response(bl1Status);
      if (key === "BL2") {
        if (bl2HttpError) return new Response("error", { status: 503 });
        return new Response(bl2Status);
      }
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  // First fetch
  const first = await getOpacItem({ bibid: "1100150570", record_type: "book", cacheDir, minDelayMs: 0 });
  assert.equal(first.ok, true);
  assert.equal(first.failed_holding_rows, 1);
  assert.equal(first.warnings.some((w) => w.code === "HOLDING_PARSE_PARTIAL_FAILURE"), true);
  assert.equal(first.warnings.some((w) => w.code === "UNSAFE_ONLINE_URL_OMITTED"), true);
  assert.equal(first.warnings.some((w) => w.code === "HOLDING_STATUS_UNPARSED"), true);
  assert.equal(first.holdings[0].availability, "available");
  assert.equal(first.holdings[0].status_source, "live_blstat");
  assert.ok(first.holdings[0].status_fetched_at);
  assert.equal(first.holdings[1].availability, "checked_out");
  assert.equal(first.holdings[2].availability, "unknown");
  assert.equal(first.holdings[2].reservation_count, null);
  assert.equal(first.holdings[3].availability, "online");
  assert.equal(first.holdings[3].online_url, null); // unsafe /opac/odr/ link omitted!

  // M1: include_loan_status: false never returns stale/static available status
  const skipped = await getOpacItem({
    bibid: "1100150570",
    record_type: "book",
    include_loan_status: false,
    cacheDir,
    minDelayMs: 0,
  });
  assert.equal(skipped.holdings[0].availability, "unknown");
  assert.equal(skipped.holdings[0].status_source, "skipped");
  assert.equal(skipped.holdings[0].status_fetched_at, null);
  assert.equal(skipped.holdings[0].reservation_count, null);
  assert.equal(skipped.holdings[3].availability, "online");

  // L3: maxLoanStatusLookups: 0 genuinely resolves 0 copies (does not fall back to 30!)
  const cappedZero = await getOpacItem({
    bibid: "1100150570",
    record_type: "book",
    maxLoanStatusLookups: 0,
    cacheDir,
    minDelayMs: 0,
  });
  const truncZero = cappedZero.warnings.find((w) => w.code === "LOAN_STATUS_TRUNCATED");
  assert.equal(truncZero.attempted, 0);
  assert.equal(truncZero.succeeded, 0);
  assert.equal(truncZero.skipped, 2);

  // At 5m refresh the detail and both statuses, then exercise partial failure accounting.
  now += OPAC_CACHE_TTLS.loan_status_ms;
  bl1Status = ""; // H3: 0-byte invalid blstat!
  bl2HttpError = true;
  const bothFailed = await getOpacItem({
    bibid: "1100150570",
    record_type: "book",
    maxLoanStatusLookups: 2,
    cacheDir,
    minDelayMs: 0,
  });
  assert.equal(bothFailed.holdings[0].availability, "unknown");
  assert.equal(bothFailed.holdings[1].availability, "unknown");
  // M4: when ALL blstat lookups fail, loan_status_fetched_at MUST be null
  assert.equal(bothFailed.loan_status_fetched_at, null);
  assert.deepEqual(
    bothFailed.warnings.find((w) => w.code === "LOAN_STATUS_PARTIAL_FAILURE").holding_ids.sort(),
    ["BL1", "BL2"]
  );

  // M8: Corrupt detail cache with syntactically valid empty value {} -> ignored as cache miss!
  const cacheFiles = await readdir(cacheDir);
  const bibFile = cacheFiles.find((f) => f.startsWith("bib-v2-"));
  const origBib = JSON.parse(await readFile(path.join(cacheDir, bibFile), "utf8"));
  await writeFile(
    path.join(cacheDir, bibFile),
    JSON.stringify({ identity: origBib.identity, expires: now + 99999999, value: {} })
  );
  bl1Status = "　";
  bl2HttpError = false;
  now += OPAC_CACHE_TTLS.loan_status_retry_ms;
  const recovered = await getOpacItem({ bibid: "1100150570", record_type: "book", cacheDir, minDelayMs: 0 });
  assert.equal(recovered.cache.biblio, "miss");
  assert.equal(recovered.item_id, "opac:1100150570");
  assert.equal(recovered.holdings[0].availability, "available");
});

// --- M3: resolveOpacAmode strict redirect validation ---
test("M3: resolveOpacAmode verifies redirect bibid, allowed params, and rejects loginMode/spoofed targets", async (t) => {
  const cacheDir = await tempCache(t);
  t.mock.method(globalThis, "fetch", async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/opac/opac_link/bibid/2100003906/") {
      return new Response("", {
        status: 302,
        headers: { location: "http://opac.lib.hosei.ac.jp/opac/opac_details/?lang=0&amode=12&bibid=2100003906" },
      });
    }
    if (parsed.pathname === "/opac/opac_link/bibid/SPOOF001/") {
      return new Response("", {
        status: 302,
        headers: { location: "https://opac.lib.hosei.ac.jp/opac/opac_details/?lang=0&amode=12&bibid=OTHER999" },
      });
    }
    if (parsed.pathname === "/opac/opac_link/bibid/LOGIN001/") {
      return new Response("", {
        status: 302,
        headers: { location: "https://opac.lib.hosei.ac.jp/opac/opac_details/?lang=0&amode=11&bibid=LOGIN001&loginMode=disp" },
      });
    }
    if (parsed.pathname === "/opac/opac_link/bibid/9999999999/") {
      return new Response("", {
        status: 302,
        headers: {
          location: "http://opac.lib.hosei.ac.jp/opac/opac_search/?lang=0&amode=2&smode=1&con1_exp=bibid&kywd1_exp=9999999999",
        },
      });
    }
    if (parsed.pathname === "/opac/opac_link/bibid/WEIRD001/") {
      return new Response("", {
        status: 302,
        headers: { location: "http://opac.lib.hosei.ac.jp/opac/opac_search/?lang=0&amode=2&kywd=unrelated" },
      });
    }
    if (parsed.pathname === "/opac/opac_details/" && parsed.searchParams.get("bibid") === "2100003906") {
      return new Response(bookDetailHtml({ bibid: "2100003906", category: "雑誌", titleTrd: "情報処理 / 情報処理学会" }));
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const ok = await getOpacItem({ bibid: "2100003906", cacheDir, minDelayMs: 0 });
  assert.equal(ok.record_type, "serial");
  await assert.rejects(() => getOpacItem({ bibid: "SPOOF001", cacheDir, minDelayMs: 0 }), { code: "OPAC_UNAVAILABLE" });
  await assert.rejects(() => getOpacItem({ bibid: "LOGIN001", cacheDir, minDelayMs: 0 }), { code: "OPAC_UNAVAILABLE" });
  await assert.rejects(() => getOpacItem({ bibid: "WEIRD001", cacheDir, minDelayMs: 0 }), { code: "OPAC_UNAVAILABLE" });
  await assert.rejects(() => getOpacItem({ bibid: "9999999999", cacheDir, minDelayMs: 0 }), { code: "ITEM_NOT_FOUND" });
});

// --- M5: Global concurrency cap, HTTP 429 Retry-After backoff, consecutive failure abort ---
test("M5: global concurrency stays <= 2, HTTP 429 aborts and respects Retry-After, and consecutive failures abort", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);

  // 1) Process-wide global concurrency <= 2 across 3 simultaneous getOpacItem calls
  let inFlight = 0;
  let maxInFlight = 0;
  let mode = "concurrency";
  let blstatCalls = 0;

  t.mock.method(globalThis, "fetch", async (url) => {
    const parsed = new URL(url);
    if (mode === "concurrency") {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      if (parsed.pathname === "/opac/opac_details/") {
        const bibid = parsed.searchParams.get("bibid");
        return new Response(
          bookDetailHtml({
            bibid,
            holdings: [
              { location: "市:1F", barcode: `${bibid}1`, blipkey: `BL${bibid}1` },
              { location: "多:2F", barcode: `${bibid}2`, blipkey: `BL${bibid}2` },
            ],
          })
        );
      }
      return new Response("　");
    }

    if (mode === "rate_limit") {
      if (parsed.pathname === "/opac/opac_details/") {
        return new Response(
          bookDetailHtml({
            bibid: "RL0001",
            holdings: Array.from({ length: 10 }, (_, i) => ({
              location: "市:1F",
              barcode: `B${i}`,
              blipkey: `BLRL${i}`,
            })),
          })
        );
      }
      blstatCalls++;
      return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "120" } });
    }

    if (mode === "consecutive_503") {
      if (parsed.pathname === "/opac/opac_details/") {
        return new Response(
          bookDetailHtml({
            bibid: "ERR001",
            holdings: Array.from({ length: 10 }, (_, i) => ({
              location: "市:1F",
              barcode: `E${i}`,
              blipkey: `BLERR${i}`,
            })),
          })
        );
      }
      blstatCalls++;
      return new Response("Service Unavailable", { status: 503 });
    }

    throw new Error(`Unexpected URL: ${url}`);
  });

  await Promise.all([
    getOpacItem({ bibid: "C1", record_type: "book", cacheDir, minDelayMs: 0 }),
    getOpacItem({ bibid: "C2", record_type: "book", cacheDir, minDelayMs: 0 }),
    getOpacItem({ bibid: "C3", record_type: "book", cacheDir, minDelayMs: 0 }),
  ]);
  assert.ok(maxInFlight <= 2, `Expected global concurrency <= 2, saw ${maxInFlight}`);

  // 2) HTTP 429 with Retry-After: 120 aborts remaining lookups and blocks re-requests for 120s
  mode = "rate_limit";
  blstatCalls = 0;
  const rlRes = await getOpacItem({ bibid: "RL0001", record_type: "book", cacheDir, minDelayMs: 0 });
  assert.ok(blstatCalls <= 2, `Expected immediate abort on 429, saw ${blstatCalls} blstat calls`);
  assert.equal(rlRes.warnings.some((w) => w.code === "LOAN_STATUS_ABORTED" && w.reason === "rate_limited"), true);

  // At 61s (< 120s Retry-After): still inside backoff window -> 0 new fetch calls!
  now += 61000;
  const beforeBackoffCalls = blstatCalls;
  await assert.rejects(() => searchOpac({ query: "バックオフ確認", cacheDir, minDelayMs: 0 }), {
    code: "OPAC_UNAVAILABLE",
  });
  assert.equal(blstatCalls, beforeBackoffCalls);

  // 3) Consecutive 503s abort after 3 consecutive failures instead of hammering all 10 copies
  resetOpacRuntimeState();
  mode = "consecutive_503";
  blstatCalls = 0;
  const errRes = await getOpacItem({ bibid: "ERR001", record_type: "book", cacheDir, minDelayMs: 0 });
  assert.ok(blstatCalls <= 4, `Expected abort after 3 consecutive 503s, saw ${blstatCalls}`);
  assert.equal(
    errRes.warnings.some((w) => w.code === "LOAN_STATUS_ABORTED" && w.reason === "consecutive_failures"),
    true
  );
});

// --- MCP integration ---
test("MCP search_opac and get_opac_item expose aligned read-only schemas and reject bad args/overrides", async (t) => {
  const cacheDir = await tempCache(t);
  const searchTool = MCP_TOOLS.find((tool) => tool.name === "search_opac");
  const itemTool = MCP_TOOLS.find((tool) => tool.name === "get_opac_item");
  assert.equal(searchTool.annotations.readOnlyHint, true);
  assert.equal(searchTool.annotations.destructiveHint, false);
  assert.equal(searchTool.inputSchema.properties.issn.minLength, 8);
  assert.equal(searchTool.inputSchema.properties.ncid.minLength, 4);
  assert.equal(itemTool.annotations.readOnlyHint, true);
  assert.deepEqual(itemTool.inputSchema.required, ["bibid"]);

  t.mock.method(globalThis, "fetch", async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/opac/opac_search/") {
      return new Response(await loadFixture("search-book.html"));
    }
    if (parsed.pathname === "/opac/opac_details/") {
      return new Response(await loadFixture("detail-book-holdings.html"));
    }
    if (parsed.pathname === "/opac/opac_blstat/") {
      return new Response("　");
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const { handleMessage } = createMcpHandler({
    handlers: {
      searchOpac: (args) => searchOpac({ ...args, cacheDir, minDelayMs: 0 }),
      getOpacItem: (args) => getOpacItem({ ...args, cacheDir, minDelayMs: 0 }),
    },
  });

  const call = async (name, args) =>
    (await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;

  for (const [name, badArgs] of [
    ["search_opac", { query: "test", cacheDir: "/tmp" }],
    ["search_opac", { query: "test", minDelayMs: 0 }],
    ["search_opac", { query: "test", material_type: ["book"] }],
    ["search_opac", { query: "test", sort: ["relevance"] }],
    ["search_opac", { query: "https://evil.example/a" }],
    ["search_opac", { query: "password=1234" }],
    ["search_opac", { isbn: "XXXX" }],
    ["search_opac", {}],
    ["get_opac_item", { bibid: "1100150570", cacheDir: "/tmp" }],
    ["get_opac_item", { bibid: "1100150570", maxLoanStatusLookups: 999 }],
    ["get_opac_item", { bibid: "1100150570\n" }],
    ["get_opac_item", { bibid: "../bad" }],
  ]) {
    const res = await call(name, badArgs);
    assert.equal(res.isError, true, `Expected error for ${name} ${JSON.stringify(badArgs)}`);
    assert.equal(JSON.parse(res.content[0].text).error.code, "INVALID_ARGUMENT");
  }

  const searchRes = await call("search_opac", { title: "統計学入門", author: "東京大学教養学部" });
  assert.equal(searchRes.isError, false);
  const searchPayload = JSON.parse(searchRes.content[0].text);
  assert.equal(searchPayload.items[0].bibid, "1100150570");
  assert.equal(searchPayload.safety_audit.mutating_requests_attempted, 0);

  const detailRes = await call("get_opac_item", searchPayload.items[0].detail_args);
  assert.equal(detailRes.isError, false);
  const detailPayload = JSON.parse(detailRes.content[0].text);
  assert.equal(detailPayload.bibid, "1100150570");
  assert.equal(detailPayload.holdings_count, 8);
  assert.equal(detailPayload.holdings[0].library, "市ヶ谷図書館");
  assert.equal(detailPayload.holdings[0].availability, "available");
  assert.equal(detailPayload.holdings[0].status_source, "live_blstat");
  assert.equal(detailPayload.safety_audit.mutating_requests_attempted, 0);
});

const oneBook = () => searchListHtml({ total: 1, items: [{ bibid: "BK1", title: "統計学入門" }] });

test("N7: a successful search stays cached until exactly 30 minutes", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(oneBook()));
  const search = () => searchOpac({ query: "通常検索", cacheDir, minDelayMs: 0 });
  assert.equal((await search()).cache, "miss");
  now += 30 * 60_000 - 1;
  const hit = await search();
  assert.equal(hit.cache, "hit");
  assert.equal(hit.safety_audit.total_requests, 0);
  assert.equal(fetch.mock.callCount(), 1);
  now++;
  assert.equal((await search()).cache, "miss");
  assert.equal(fetch.mock.callCount(), 2);
});

test("N7: concurrent identical searches share one read-only request", async (t) => {
  const cacheDir = await tempCache(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(oneBook()));
  const search = () => searchOpac({ query: "並行検索", cacheDir, minDelayMs: 0 });
  const [first, concurrent] = await Promise.all([search(), search()]);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(new URL(url).origin, OPAC_ORIGIN);
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "error");
  assert.equal(first.cache, "miss");
  assert.equal(first.safety_audit.mutating_requests_attempted, 0);
  assert.deepEqual(first.items, concurrent.items);
  assert.equal(first.fetched_at, concurrent.fetched_at);
});

test("N7: a failed search retries at five minutes", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let failed = true;
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    failed ? new Response("Service Unavailable", { status: 503 }) : new Response(oneBook()));
  const search = () => searchOpac({ query: "障害テスト", cacheDir, minDelayMs: 0 });
  await assert.rejects(search, { code: "OPAC_UNAVAILABLE" });
  failed = false;
  now += 5 * 60_000 - 1;
  await assert.rejects(search, { code: "OPAC_UNAVAILABLE" });
  assert.equal(fetch.mock.callCount(), 1);
  now++;
  assert.equal((await search()).ok, true);
  assert.equal(fetch.mock.callCount(), 2);
});

test("H1 N1 N6: layered escapes, server echoes and forged transport messages never leak", async (t) => {
  const cacheDir = await tempCache(t);
  const encoded = (depth, text) => Array.from({ length: depth }).reduce(encodeURIComponent, text);
  const payload = "password=PRIVATE";
  let networkFailure = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (networkFailure) throw new Error("OPAC rate limited; https://example.org/?token=PRIVATE");
    return new Response(searchListHtml({
      total: 1, querySummary: encoded(10, payload) + " https://example.org/?token=PRIVATE",
      items: [{ bibid: "BK1", title: "統計学" }],
    }));
  });
  for (const query of [
    encoded(9, payload), encoded(40, payload), encoded(3, "ｐａｓｓｗｏｒｄ＝PRIVATE"),
    "Bearer eyJhbGci...", "Bearer AbCdEfgh123456", "https://example.org", "example.org/secret",
  ]) {
    await assert.rejects(searchOpac({ query, cacheDir, minDelayMs: 0 }), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(fetch.mock.callCount(), 0);
  for (const query of ["Bearer Bonds", "Node.js", "Node.js 入門"]) {
    const found = await searchOpac({ query, cacheDir, minDelayMs: 0 });
    assert.equal(found.query_summary, query);
    assert.doesNotMatch(JSON.stringify(found), /PRIVATE|example.org/);
  }
  networkFailure = true;
  await assert.rejects(searchOpac({ query: "失敗", cacheDir, minDelayMs: 0 }), {
    code: "OPAC_UNAVAILABLE", message: "OPAC request failed.",
  });
  for (const file of await readdir(cacheDir)) {
    assert.doesNotMatch(await readFile(path.join(cacheDir, file), "utf8"), /PRIVATE|example.org|query_summary|Bearer Bonds|Node\.js/);
  }
});

test("H2: every hidden ID, link parameter and book-type ID must be valid and unanimous", () => {
  const html = searchListHtml({ items: [{ bibid: "BK1", title: "検査対象" }, { bibid: "BK2", title: "正常" }] });
  for (const broken of [
    html.replace("</li>", '<input name="list_bibid" value="OTHER"></li>'),
    html.replace("</li>", '<input name="list_bibid"></li>'),
    html.replace("bibid=BK1", "bibid=BK1&amp;bibid=OTHER"),
    html.replace("bibid=BK1", "bibid=BK1&amp;bibid="),
    html.replace("</li>", '<a href="?bibid=BK1&amp;bibid=BAD%20ID">別リンク</a></li>'),
    html.replace("</li>", '<a href="?bibid=OTHER">別リンク</a></li>'),
    html.replace("bibid=BK1", "bibid=BK1&amp;bibid=BK1"),
    html.replace("</p>\n          <p class=\"book-type\">", ' (<a href="/opac/opac_details/?amode=11&amp;bibid=S1&amp;bibid=S2">不正シリーズ</a>)</p>\n          <p class="book-type">'),
    html.replace("</p>\n          <p class=\"book-type\">", ' (<a href="/opac/opac_details/?amode=11&amp;bibid=BK1&amp;bibid=BK1">重複同値シリーズ</a>)</p>\n          <p class="book-type">'),
    html.replace("</p>\n          <p class=\"book-type\">", ' (<a href="https://evil.example/opac/opac_details/?amode=11&amp;bibid=S1">外部シリーズ</a>)</p>\n          <p class="book-type">'),
    html.replace("</p>\n          <p class=\"book-type\">", ' (<a href="https://evil.example/opac/opac_details/?amode=11&amp;bibid=BK1">外部同値シリーズ</a>)</p>\n          <p class="book-type">'),
    html.replace(
      '<p class="result-book-title">\n            <a href="/opac/opac_details/?reqCode=fromlist&amp;lang=0&amp;amode=11&amp;bibid=BK1&amp;opkey=TEST_OPKEY&amp;start=1">検査対象</a>',
      '<p class="result-book-title"><a>href欠落書名</a>'
    ),
    html.replace("</li>", '<p class="result-book-cover"><a>href欠落表紙</a></p></li>'),
    html.replace("&lt;BK1&gt;", "&lt;BK1&gt; &lt;OTHER&gt;"),
    html.replace("</li>", '<span class="book-type">&lt;!&gt;</span></li>'),
    html.replace("</li>", '<span class="book-type">&lt;&gt;</span></li>'),
  ]) {
    const parsed = parseOpacSearchHtml(broken);
    assert.equal(parsed.failed_rows, 1);
    assert.deepEqual(parsed.items.map((item) => item.bibid), ["BK2"]);
  }
  const externalOnlyHtml = `<html><body><div id="list_tabs_0">
    <div class="sort-section">該当件数:1件 並び順: 関連度</div>
    <div id="search-result-list"><ul class="result-list"><li>
      <p class="result-book-title"><a href="https://evil.example/opac/opac_details/?bibid=OTHER">外部リンク書誌</a></p>
    </li></ul></div></div></body></html>`;
  const externalOnly = parseOpacSearchHtml(externalOnlyHtml);
  assert.equal(externalOnly.failed_rows, 1);
  assert.ok(externalOnly.parse_error);
});

test("M2: missing local tab and both zero-hit formats with rows fail parsing and public lookup", async (t) => {
  const cacheDir = await tempCache(t);
  let html;
  t.mock.method(globalThis, "fetch", async () => new Response(html));
  const pages = [
    oneBook().replace("list_tabs_0", "list_tabs_5"),
    oneBook().replace("該当件数:1件", "該当件数:0件"),
    searchListHtml({ zeroHit: true }).replace("</script>", '</script><ul class="result-list"><li>行</li></ul>'),
  ];
  for (const [index, body] of pages.entries()) {
    html = body;
    assert.ok(parseOpacSearchHtml(body).parse_error);
    await assert.rejects(searchOpac({ query: "異常" + index, cacheDir, minDelayMs: 0 }), { code: "OPAC_UNAVAILABLE" });
  }
});

test("H3 L1: allow only complete known status formats and pair each date with its own label", () => {
  const classify = (statusRaw) => classifyLoanStatus({ statusRaw, statusFetched: true });
  for (const [availability, labels] of Object.entries({
    available: ["配架中", "貸出可", "利用可"],
    on_hold: ["取置中(市ヶ谷)", "予約棚", "回送中", "移動中", "予約中"],
    checked_out: ["貸出中", "貸出中[2027.01.12返却期限]"],
    in_library_only: ["禁帯出", "館内利用", "貸出不可", "貸出禁止"],
    other: ["製本中", "修理中", "整理中"],
  })) {
    for (const label of labels) {
      assert.equal(classify(label).availability, availability, label);
      const result = classify(label + "<br>予約（３人）");
      assert.equal(result.availability, availability, label);
      assert.equal(result.reservation_count, 3);
    }
  }
  for (const label of ["貸出中 ではありません", "貸出中<br>現在取得できません", "貸出可 エラー", "取置中(不明)", "Service temporarily unavailable", "unknown", "確認中です", "貸出中[障害]", "謎<br>予約(1人)"]) {
    assert.equal(validateBlstatHtml(label).valid, false, label);
    assert.equal(classify(label).availability, "unknown");
    assert.equal(classify(label).reservation_count, null);
  }
  for (const dates of [
    " 取置期限 2027.01.01 返却期限 2027.01.02",
    "[取置期限 2027.01.01 返却期限 2027.01.02]",
    "[2027.01.01取置期限][2027.01.02返却期限]",
    "[2027.01.02返却期限] 取置期限 2027.01.01",
    " 返却期限 2027.01.02",
  ]) assert.equal(classify("貸出中" + dates).due_date, "2027-01-02", dates);
});

test("H3: unexpected 200 statuses warn, retry at 1 minute, and never count as successful checks", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const bad = ["貸出中 ではありません", "貸出中<br>現在取得できません", "Service temporarily unavailable"];
  const args = { bibid: "BK1", record_type: "book", cacheDir, minDelayMs: 0 };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const key = new URL(url).searchParams.get("blipkey");
    if (!key) return new Response(bookDetailHtml({
      bibid: args.bibid, holdings: bad.map((_, i) => ({ location: "市:1F", blipkey: "BL" + i })),
    }));
    calls++;
    return new Response(calls <= bad.length ? bad[Number(key.slice(2))] : "配架中");
  });
  const failed = await getOpacItem(args);
  assert.equal(failed.loan_status_fetched_at, null);
  assert.equal(failed.warnings.find((w) => w.code === "LOAN_STATUS_PARTIAL_FAILURE").failed_count, 3);
  assert.ok(failed.holdings.every((h) => h.availability === "unknown" && h.reservation_count === null));
  now += 59_999;
  assert.equal((await getOpacItem(args)).cache.loan_status, "hit");
  assert.equal(calls, 3);
  now++;
  const recovered = await getOpacItem(args);
  assert.ok(recovered.holdings.every((h) => h.availability === "available"));
  assert.equal(calls, 6);
});

test("M1 M4: refresh mutable lookup arguments and static text at 5m, never trust a broken script fallback", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const args = { bibid: "BK1", record_type: "book", cacheDir, minDelayMs: 0 };
  const lookups = [];
  let changed = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    const params = new URL(url).searchParams;
    if (params.has("blipkey")) {
      lookups.push([params.get("prlndflg"), params.get("odrno")]);
      return new Response(params.get("odrno") ? "貸出中" : "　");
    }
    return new Response(bookDetailHtml({ bibid: args.bibid, holdings: [
      { location: "市:1F", blipkey: "BL1", prlndflg: changed ? "1" : "0", odrno: changed ? "00023" : "" },
      { location: "多:2F", barcode: "B2", staticCond: changed ? "移動中" : "貸出可" },
      { location: "多:3F", barcode: "B3", rawCondHtml: "貸出可<script>broken();</script>" },
    ] }));
  });
  const initial = await getOpacItem(args);
  assert.deepEqual(initial.holdings.map((h) => h.availability), ["available", "available", "unknown"]);
  assert.deepEqual(initial.warnings.find((w) => w.code === "HOLDING_STATUS_UNPARSED").holding_ids, ["B3"]);
  assert.equal(initial.holdings[2].reservation_count, null);
  assert.equal(initial.holdings[1].status_source, "static_detail");
  assert.equal(initial.holdings[1].status_fetched_at, initial.holdings_fetched_at);
  changed = true;
  now += 299_999;
  assert.equal((await getOpacItem(args)).cache.biblio, "hit");
  now++;
  const skipped = await getOpacItem({ ...args, include_loan_status: false });
  assert.equal(skipped.cache.biblio, "hit");
  assert.equal(skipped.holdings[1].availability, "unknown");
  const refreshed = await getOpacItem(args);
  assert.deepEqual(lookups, [["0", ""], ["1", "00023"]]);
  assert.deepEqual(refreshed.holdings.map((h) => h.availability), ["checked_out", "on_hold", "unknown"]);
  assert.equal(refreshed.holdings[1].status_fetched_at, new Date(now).toISOString());
});

test("M3 L2: permalink search redirects and filter arrays reject extra parameters, repetitions and wrong values", async (t) => {
  const cacheDir = await tempCache(t);
  const filters = new URL(buildOpacSearchUrl({ query: "学内", material_type: "book", library: "多摩図書館" }).url);
  assert.doesNotThrow(() => assertAllowedOpacUrl(filters.href));
  for (const key of ["file_exp[]", "dpmc_exp[]"]) {
    const copy = new URL(filters);
    copy.searchParams.append(key, filters.searchParams.get(key));
    assert.throws(() => assertAllowedOpacUrl(copy.href), { code: "SAFETY_VIOLATION" });
  }

  let suffix;
  t.mock.method(globalThis, "fetch", async (url) => {
    const id = new URL(url).pathname.split("/").at(-2);
    return new Response(null, { status: 302, headers: {
      location: "/opac/opac_search/?amode=2&con1_exp=bibid&kywd1_exp=" + id + suffix,
    } });
  });
  const invalid = [
    "&lang=0&smode=1&kywd1_exp=OTHER", "&lang=0&smode=1&kywd1_exp=ID1",
    "&smode=1&cmode=5", "&smode=1&cmode=0&cmode=0", "&smode=1&lang=9",
    "&smode=1&extra=1", "&smode=1&opkey=BAD", "&smode=2", "&smode=1&loginMode=disp",
    "&smode=1&con1_exp=bibid", "&smode=1#fragment",
  ];
  for (const [i, bad] of invalid.entries()) {
    suffix = bad;
    await assert.rejects(getOpacItem({ bibid: "ID" + i, cacheDir, minDelayMs: 0 }), { code: "OPAC_UNAVAILABLE" });
  }
  suffix = "&lang=0&smode=1&cmode=0";
  await assert.rejects(getOpacItem({ bibid: "MISSING", cacheDir, minDelayMs: 0 }), { code: "ITEM_NOT_FOUND" });
});

test("M6: normalize internal paths and omit aliases and fragment credentials before caching and returning links", async (t) => {
  const cacheDir = await tempCache(t);
  const links = [
    "https://opac.lib.hosei.ac.jp./opac/%6fdr/",
    "https://sub.opac.lib.hosei.ac.jp./opac/opac_details/?bibid=1",
    "https://opac.lib.hosei.ac.jp/opac/anything",
    "https://books.example/%6Fpac%252Fodr/",
    "https://books.example/other%2F..%2Fopac%2Fill/",
    "https://books.example/?foo=ok#api_key=PRIVATE",
    "https://books.example/#/read?opkey=PRIVATE",
    "https://books.example/?access_token=PRIVATE",
    "https://books.example/#refresh%255Ftoken%253DPRIVATE",
    "https://books.example/?id_token=PRIVATE",
    "https://books.example/?redirect=%3Fapi-key%3DPRIVATE",
  ];
  for (const link of links) assert.deepEqual(sanitizeOnlineUrl(link), { url: null, unsafe: true }, link);
  const safe = "https://books.example/view?id=1#chapter2";
  const args = { cacheDir, minDelayMs: 0, bibid: "EB1", record_type: "book" };
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(bookDetailHtml({
    bibid: args.bibid, holdings: [...links, safe].map((onlineUrl) => ({ location: "図:電子ブック", onlineUrl })),
  })));
  for (let i = 0; i < 2; i++) {
    const result = await getOpacItem(args);
    assert.equal(result.warnings.find((w) => w.code === "UNSAFE_ONLINE_URL_OMITTED").omitted_count, links.length);
    assert.deepEqual(result.holdings.map((h) => h.online_url), [...links.map(() => null), safe]);
  }
  assert.equal(fetch.mock.callCount(), 1);
  const [file] = await readdir(cacheDir);
  assert.doesNotMatch(await readFile(path.join(cacheDir, file), "utf8"), /PRIVATE/);
});

test("M7: MCP patterns match raw ASCII identifier formats and document check digit enforcement", () => {
  const schema = MCP_TOOLS.find((tool) => tool.name === "search_opac").inputSchema.properties;
  for (const [field, valid, invalid] of [
    ["ncid", ["abcd", "BD2092666X"], ["ＡＢＣＤ", " ABCD", "ABCD ", "ab\ncd", "AB-CD"]],
    ["isbn", ["978-4-8399-8928-6", "9791234567896", "4-7710-1390-x", "9784", "978483998928"],
      ["1234567890123", "978--4", "９７８４", "-9784", "9784 ", "9784-"]],
    ["issn", ["0447-8053", "04478053", "2434-561X"], ["０４４７８０５３", "04478053 ", "0-4478053", "04--478053"]],
  ]) {
    const pattern = new RegExp(schema[field].pattern);
    for (const value of valid) {
      assert.ok(pattern.test(value), value);
      assert.doesNotThrow(() => buildOpacSearchUrl({ [field]: value }), value);
    }
    for (const value of invalid) {
      assert.equal(pattern.test(value), false, value);
      assert.throws(() => buildOpacSearchUrl({ [field]: value }), { code: "INVALID_ARGUMENT" });
    }
  }
  for (const [field, value] of [["isbn", "9784839989280"], ["isbn", "4771013901"], ["issn", "0447-8054"]]) {
    assert.match(schema[field].description, /check digit/);
    assert.throws(() => buildOpacSearchUrl({ [field]: value }), { code: "INVALID_ARGUMENT" });
  }
});

test("M8 N2: reject mixed cache variants, mismatched identities, malformed nested fields, and unsafe cached URLs", async (t) => {
  const cacheDir = await tempCache(t);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const args = { cacheDir, minDelayMs: 0 };
  const search = () => searchOpac({ ...args, query: "検索" });
  const detail = () => getOpacItem({ ...args, bibid: "BK1" });
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("opac_search/")) return new Response(oneBook());
    if (url.includes("opac_link/")) return new Response(null, {
      status: 302, headers: { location: "/opac/opac_details/?lang=0&amode=11&bibid=BK1" },
    });
    if (url.includes("opac_blstat/")) return new Response("貸出可");
    return new Response(bookDetailHtml({ bibid: "BK1", holdings: [{ location: "市:1F", blipkey: "BL1" }] }));
  });
  await search();
  await detail();
  assert.equal(fetch.mock.callCount(), 4);
  const corrupt = async (prefix, read, cases) => {
    const filename = path.join(cacheDir, (await readdir(cacheDir)).find((f) => f.startsWith(prefix)));
    const original = JSON.parse(await readFile(filename, "utf8"));
    for (const mutate of [
      (v) => { v.error = ""; }, (v) => { v.error = "OPAC request failed."; },
      (v) => { v.parse_error = "No usable rows in a non-empty OPAC search."; },
      (v) => { v.not_found = true; }, (v) => { v.error = null; }, ...cases,
    ]) {
      const entry = structuredClone(original);
      mutate(entry.value);
      await writeFile(filename, JSON.stringify(entry));
      const before = fetch.mock.callCount();
      const result = await read();
      assert.equal(fetch.mock.callCount(), before + 1, prefix + " " + mutate.toString());
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
      assert.deepEqual(JSON.parse(await readFile(filename, "utf8")).value, original.value);
    }
  };
  await corrupt("search-", search, [
    (v) => { v.items[0] = null; }, (v) => { v.items[0] = {}; },
    (v) => { v.items[0].detail_args.bibid = "OTHER"; },
    (v) => { v.items[0].source_url = "https://example.org/?token=PRIVATE"; },
    (v) => { v.query_summary = "password=PRIVATE"; },
    (v) => { v.warnings = [null]; },
    (v) => { v.items[0].title = ""; },
  ]);
  await corrupt("amode-", detail, [(v) => { v.amode = 11; }]);
  await corrupt("bib-", detail, [
    (v) => { v.bibid = "OTHER"; }, (v) => { v.amode = "12"; v.record_type = "serial"; },
    (v) => { v.holdings[0] = null; }, (v) => { v.holdings[0] = {}; },
    (v) => { delete v.holdings[0].barcode; }, (v) => { v.holdings[0].disp_stat_params = {}; },
    (v) => { v.holdings[0].disp_stat_params.blipkey = "OTHER"; },
    (v) => { v.holdings[0].disp_stat_params.odrno = "token=PRIVATE"; },
    (v) => { v.holdings[0].online_url = "https://books.example/#api_key=PRIVATE"; },
    (v) => { v.holdings[0].online_url = {}; },
    (v) => { v.serial_holdings = [null]; }, (v) => { v.serial_holdings = [{}]; },
  ]);
  await corrupt("blstat-", detail, [
    (v) => { v.status_html = "Service temporarily unavailable"; },
    (v) => { v.status_html = ""; },
  ]);
});

test("M5 N3 N4: a 429 wakes queued searches and stops throttled copies before sending", async (t) => {
  const cacheDir = await tempCache(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const limited = () => new Response(null, { status: 429, headers: { "retry-after": "60" } });
  let calls = 0;
  let copies = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("opac_search/")) {
      if (++calls === 2) started.resolve();
      await release.promise;
      return limited();
    }
    if (url.includes("opac_details/")) return new Response(bookDetailHtml({
      bibid: "BK1", holdings: [1, 2, 3].map((i) => ({ location: "多:2F", blipkey: "BL" + i })),
    }));
    copies++;
    return limited();
  });
  const search = (query, minDelayMs = 0) => searchOpac({ query, cacheDir, minDelayMs });
  const requests = Promise.allSettled([search("甲"), search("乙"), search("丙"), search("丁", 1000)]);
  await started.promise;
  await new Promise((resolve) => setTimeout(resolve, 15));
  release.resolve();
  const results = await requests;
  assert.ok(results.every((r) => r.reason?.code === "OPAC_UNAVAILABLE"));
  assert.equal(calls, 2);
  assert.equal(results.filter((r) => r.reason.details.safety_audit.total_requests === 0).length, 2);
  assert.equal((await readdir(cacheDir)).length, 2);

  resetOpacRuntimeState();
  const detail = await getOpacItem({ bibid: "BK1", record_type: "book", cacheDir, minDelayMs: 60 });
  assert.equal(copies, 1);
  assert.equal(detail.safety_audit.total_requests, 2);
  assert.equal(detail.warnings.find((w) => w.code === "LOAN_STATUS_ABORTED").aborted_count, 2);
  assert.equal((await readdir(cacheDir)).filter((name) => name.startsWith("blstat-")).length, 1);
});

test("M5 N3 N4: permalink 503 Retry-After applies globally, suppressed lookups leave no disk errors", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const args = { cacheDir, minDelayMs: 0 };
  const book = { ...args, bibid: "BK1", record_type: "book" };
  let busy = true;
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    const u = new URL(url);
    if (u.pathname.includes("opac_link/")) {
      if (busy) return new Response(null, { status: 503, headers: { "retry-after": "10" } });
      return new Response(null, { status: 302, headers: {
        location: "/opac/opac_details/?amode=11&bibid=" + u.pathname.split("/").at(-2),
      } });
    }
    if (u.pathname.includes("opac_details/")) return new Response(bookDetailHtml({
      bibid: u.searchParams.get("bibid"), holdings: [{ location: "多:2F", blipkey: "BL001" }],
    }));
    if (u.pathname.includes("opac_search/")) return new Response(oneBook());
    return new Response("配架中");
  });
  await getOpacItem({ ...book, include_loan_status: false });
  const resolve = () => getOpacItem({ ...args, bibid: "FIRST", include_loan_status: false });
  await assert.rejects(resolve, { code: "OPAC_UNAVAILABLE", message: "OPAC HTTP 503" });
  const amodeFile = (await readdir(cacheDir)).find((f) => f.startsWith("amode-"));
  const cached = JSON.parse(await readFile(path.join(cacheDir, amodeFile), "utf8"));
  assert.equal(cached.expires, now + 10_000);
  assert.equal(cached.value.retry_at_ms, cached.expires);
  busy = false;
  now += 9999;
  const search = () => searchOpac({ ...args, query: "待機" });
  const detail = () => getOpacItem({ ...book, bibid: "BK2", include_loan_status: false });
  const other = () => getOpacItem({ ...args, bibid: "OTHER", include_loan_status: false });
  for (const request of [search, detail, other]) {
    await assert.rejects(request, { code: "OPAC_UNAVAILABLE", message: "OPAC rate limited." });
  }
  const blocked = await getOpacItem(book);
  assert.equal(blocked.holdings[0].status_source, "aborted");
  assert.equal(blocked.warnings.find((w) => w.code === "LOAN_STATUS_ABORTED").reason, "rate_limited");
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal((await readdir(cacheDir)).length, 2);
  now++;
  for (const request of [search, detail, other, resolve]) assert.equal((await request()).ok, true);
  assert.equal((await getOpacItem(book)).holdings[0].availability, "available");
});

test("M5: operation deadline aborts permalink, detail, throttled and live requests including a stalled body", async (t) => {
  const cacheDir = await tempCache(t);
  const args = { cacheDir, minDelayMs: 0, operationTimeoutMs: 80 };
  const book = { ...args, record_type: "book" };
  const timeout = { code: "OPAC_UNAVAILABLE", message: "OPAC request timed out." };
  const signals = [];
  let mode = "hang";
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    if (mode === "live" && url.includes("opac_details/")) {
      return new Response(bookDetailHtml({
        bibid: "LIVE", holdings: [{ location: "市:1F", blipkey: "BL1" }],
      }));
    }
    signals.push(signal);
    if (mode === "body") return new Response(new ReadableStream());
    return new Promise(() => {});
  });
  await assert.rejects(getOpacItem({ ...args, bibid: "PERM" }), timeout);
  await assert.rejects(getOpacItem({ ...book, bibid: "BOOK" }), timeout);
  mode = "body";
  await assert.rejects(getOpacItem({ ...book, bibid: "BODY" }), timeout);
  await assert.rejects(searchOpac({ ...args, query: "待機", minDelayMs: 5000 }), timeout);
  mode = "live";
  const item = await getOpacItem({ ...book, bibid: "LIVE", operationTimeoutMs: 150 });
  assert.equal(item.holdings[0].availability, "unknown");
  assert.equal(item.warnings.find((w) => w.code === "LOAN_STATUS_ABORTED").reason, "operation_timeout");
  assert.equal(signals.length, 4);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal((await readdir(cacheDir)).length, 1);
});

test("M5: one deadline spans both redirect resolution and detail, with no fresh budget for blstat", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    now += 60;
    if (url.includes("opac_link/")) return new Response(null, { status: 302, headers: {
      location: "/opac/opac_details/?amode=11&bibid=BK1",
    } });
    return new Response(bookDetailHtml({ bibid: "BK1", holdings: [{ location: "多:2F", blipkey: "BL1" }] }));
  });
  await assert.rejects(getOpacItem({ bibid: "BK1", cacheDir, minDelayMs: 0, operationTimeoutMs: 100 }),
    { code: "OPAC_UNAVAILABLE", message: "OPAC request timed out." });
  assert.equal(fetch.mock.callCount(), 2);
});

test("M5: deadlines remove queued and coalesced waiters without canceling other callers", async (t) => {
  const cacheDir = await tempCache(t);
  const full = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 2) full.resolve();
    await gate.promise;
    return new Response(oneBook());
  });
  const search = (query, operationTimeoutMs) => searchOpac({ query, cacheDir, minDelayMs: 0, operationTimeoutMs });
  const first = Promise.all([search("先頭"), search("次")]);
  await full.promise;
  const timeout = { code: "OPAC_UNAVAILABLE", message: "OPAC request timed out." };
  try {
    await Promise.all([assert.rejects(search("先頭", 50), timeout), assert.rejects(search("待機", 50), timeout)]);
  } finally {
    gate.resolve();
  }
  assert.ok((await first).every((result) => result.ok));
  assert.equal(calls, 2);
  assert.equal((await readdir(cacheDir)).length, 2);
});

test("R1: reject short and base64-padded Bearer tokens while allowing normal book titles", async (t) => {
  const cacheDir = await tempCache(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(oneBook()));
  const { handleMessage } = createMcpHandler({
    handlers: {
      searchOpac: (args) => searchOpac({ ...args, cacheDir, minDelayMs: 0 }),
      getOpacItem: (args) => getOpacItem({ ...args, cacheDir, minDelayMs: 0 }),
    },
  });
  const callSearch = async (query) => {
    const msg = await handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search_opac", arguments: { query } },
    });
    return { isError: Boolean(msg.result.isError), payload: JSON.parse(msg.result.content[0].text) };
  };

  for (const secret of [
    "Bearer QUJDRA==",
    "Bearer abcdefghijk",
    "Bearer abc",
    "Bearer:secret",
    "BearerQUJDRA==",
    "B e a r e r QUJDRA==",
    "Be\u200barer abcdef",
    "Bearer %51%55%4A%44%52%41%3D%3D",
  ]) {
    const res = await callSearch(secret);
    assert.equal(res.isError, true, `expected rejection for ${secret}`);
    assert.equal(res.payload.error.code, "INVALID_ARGUMENT");
  }
  assert.equal(fetch.mock.callCount(), 0);

  for (const title of ["Bearer Bonds", "Bearer Shares", "Ring Bearer", "Node.js"]) {
    const res = await callSearch(title);
    assert.equal(res.isError, false, `expected acceptance for ${title}`);
    assert.equal(res.payload.query_summary, title);
  }
});

test("R3: omit URLs with path-embedded session or secret identifiers before caching and MCP output", async (t) => {
  const cacheDir = await tempCache(t);
  for (const badUrl of [
    "https://books.example/file;jsessionid=TEST_PRIVATE",
    "https://books.example/path/opkey=TEST_PRIVATE",
    "https://books.example/path;sessionid=TEST_PRIVATE",
    "https://books.example/path/%6a%73%65%73%73%69%6f%6e%69%64%3dTEST_PRIVATE",
  ]) {
    assert.deepEqual(sanitizeOnlineUrl(badUrl), { url: null, unsafe: true });
  }
  t.mock.method(globalThis, "fetch", async () => new Response(bookDetailHtml({
    bibid: "EB9",
    holdings: [{ location: "図:電子ブック", onlineUrl: "https://books.example/file;jsessionid=TEST_PRIVATE" }],
  })));
  const item = await getOpacItem({ bibid: "EB9", record_type: "book", cacheDir, minDelayMs: 0 });
  assert.equal(item.holdings[0].online_url, null);
  assert.ok(item.warnings.some((w) => w.code === "UNSAFE_ONLINE_URL_OMITTED"));
  assert.doesNotMatch(JSON.stringify(item), /TEST_PRIVATE/);
  for (const file of await readdir(cacheDir)) {
    assert.doesNotMatch(await readFile(path.join(cacheDir, file), "utf8"), /TEST_PRIVATE/);
  }
});

test("R4: a shorter-deadline first caller never aborts a longer-deadline concurrent caller", async (t) => {
  const cacheDir = await tempCache(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    calls++;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 100);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
    return new Response(oneBook());
  });
  const shortCall = searchOpac({ query: "共有期限", cacheDir, minDelayMs: 0, operationTimeoutMs: 30 });
  const longCall = searchOpac({ query: "共有期限", cacheDir, minDelayMs: 0, operationTimeoutMs: 800 });
  await assert.rejects(shortCall, { code: "OPAC_UNAVAILABLE", message: "OPAC request timed out." });
  const ok = await longCall;
  assert.equal(ok.ok, true);
  assert.equal(ok.items.length, 1);
  assert.equal(calls, 1);
});

test("R5: concurrent live-loan calls coalesce onto one detail refresh after a stale metadata hit", async (t) => {
  const cacheDir = await tempCache(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let detailCalls = 0;
  let blstatCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("opac_details/")) {
      detailCalls++;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return new Response(bookDetailHtml({
        bibid: "BK1",
        holdings: [{ location: "市:1F", blipkey: "BL001" }],
      }));
    }
    blstatCalls++;
    return new Response("配架中");
  });

  const warm = await getOpacItem({
    bibid: "BK1", record_type: "book", include_loan_status: false, cacheDir, minDelayMs: 0,
  });
  assert.equal(warm.cache.biblio, "miss");
  assert.equal(detailCalls, 1);

  now += 6 * 60 * 1000;
  const [meta, ...liveResults] = await Promise.all([
    getOpacItem({ bibid: "BK1", record_type: "book", include_loan_status: false, cacheDir, minDelayMs: 0 }),
    getOpacItem({ bibid: "BK1", record_type: "book", include_loan_status: true, cacheDir, minDelayMs: 0 }),
    getOpacItem({ bibid: "BK1", record_type: "book", include_loan_status: true, cacheDir, minDelayMs: 0 }),
    getOpacItem({ bibid: "BK1", record_type: "book", include_loan_status: true, cacheDir, minDelayMs: 0 }),
    getOpacItem({ bibid: "BK1", record_type: "book", include_loan_status: true, cacheDir, minDelayMs: 0 }),
  ]);
  assert.equal(meta.cache.biblio, "hit");
  assert.equal(liveResults.length, 4);
  assert.ok(liveResults.every((r) => r.holdings[0].availability === "available"));
  assert.equal(detailCalls, 2);
  assert.equal(blstatCalls, 1);
});

test("R6: reject tampered caches with mismatched metadata bibid or inconsistent search counts and ranks", async (t) => {
  const cacheDir = await tempCache(t);
  let detailFetches = 0;
  let searchFetches = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("opac_details/")) {
      detailFetches++;
      return new Response(bookDetailHtml({ bibid: "BK1", holdings: [{ location: "図:電子ブック" }] }));
    }
    searchFetches++;
    return new Response(searchListHtml({
      total: 2,
      items: [{ bibid: "BK1", title: "一冊目" }, { bibid: "BK2", title: "二冊目" }],
    }));
  });

  await getOpacItem({ bibid: "BK1", record_type: "book", include_loan_status: false, cacheDir, minDelayMs: 0 });
  assert.equal(detailFetches, 1);
  const bibFile = path.join(cacheDir, (await readdir(cacheDir)).find((f) => f.startsWith("bib-")));
  const bibCached = JSON.parse(await readFile(bibFile, "utf8"));
  bibCached.value.metadata["書誌ID"] = "OTHER";
  await writeFile(bibFile, JSON.stringify(bibCached));
  const refreshedDetail = await getOpacItem({
    bibid: "BK1", record_type: "book", include_loan_status: false, cacheDir, minDelayMs: 0,
  });
  assert.equal(refreshedDetail.cache.biblio, "miss");
  assert.equal(detailFetches, 2);
  assert.equal(refreshedDetail.metadata["書誌ID"], "BK1");

  await searchOpac({ query: "整合性", cacheDir, minDelayMs: 0 });
  assert.equal(searchFetches, 1);
  const searchFile = path.join(cacheDir, (await readdir(cacheDir)).find((f) => f.startsWith("search-")));
  const baseSearch = JSON.parse(await readFile(searchFile, "utf8"));

  // Contradiction 1: total_count=2, returned_count=1, failed_rows=0
  const missingRow = structuredClone(baseSearch);
  missingRow.value.items = missingRow.value.items.slice(0, 1);
  missingRow.value.returned_count = 1;
  await writeFile(searchFile, JSON.stringify(missingRow));
  assert.equal((await searchOpac({ query: "整合性", cacheDir, minDelayMs: 0 })).cache, "miss");
  assert.equal(searchFetches, 2);

  // Contradiction 2: out-of-range rank=32 on page 1 with total_count=2
  const badRank = structuredClone(baseSearch);
  badRank.value.items[0].rank = 32;
  await writeFile(searchFile, JSON.stringify(badRank));
  assert.equal((await searchOpac({ query: "整合性", cacheDir, minDelayMs: 0 })).cache, "miss");
  assert.equal(searchFetches, 3);
});

test("R8: sanitizeOpacText redacts server-derived secrets in search, detail, and cache while preserving normal subtitles", async (t) => {
  const cacheDir = await tempCache(t);
  assert.equal(sanitizeOpacText("The Secret : 引き寄せの法則"), "The Secret : 引き寄せの法則");
  assert.equal(sanitizeOpacText("Bearer Bonds"), "Bearer Bonds");
  assert.equal(sanitizeOpacText("統計学入門 opkey=TEST_SECRET"), "[REDACTED]");
  assert.equal(sanitizeOpacText("Bearer QUJDRA=="), "[REDACTED]");

  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("opac_search/")) {
      return new Response(searchListHtml({
        total: 1,
        items: [{ bibid: "BK1", title: "統計学入門 opkey=TEST_SECRET" }],
      }));
    }
    return new Response(bookDetailHtml({
      bibid: "BK1",
      titleTrd: "詳細書名 opkey=TEST_SECRET / 著者名",
      holdings: [{ location: "市:1F", comments: "備考 token=TEST_SECRET" }],
    }));
  });

  const searchRes = await searchOpac({ query: "テスト", cacheDir, minDelayMs: 0 });
  assert.equal(searchRes.items[0].title, "[REDACTED]");
  assert.doesNotMatch(JSON.stringify(searchRes), /TEST_SECRET/);

  const detailRes = await getOpacItem({
    bibid: "BK1", record_type: "book", include_loan_status: false, cacheDir, minDelayMs: 0,
  });
  assert.equal(detailRes.title, "[REDACTED]");
  assert.equal(detailRes.holdings[0].comments, "[REDACTED]");
  assert.doesNotMatch(JSON.stringify(detailRes), /TEST_SECRET/);

  for (const file of await readdir(cacheDir)) {
    assert.doesNotMatch(await readFile(path.join(cacheDir, file), "utf8"), /TEST_SECRET/);
  }
});

test("F1: reject invisible Unicode format chars, multi-occurrence Bearer obfuscation, and Bearer-like NCID/bibid", async (t) => {
  const cacheDir = await tempCache(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(oneBook()));

  for (const secret of [
    "Be\u2060arer QUJDRA==",
    "Be\u00adarer QUJDRA==",
    "Be\u034farer TEST_MARKER",
    "Be\ufe0farer TEST_MARKER",
    "Be\u{e0100}arer TEST_MARKER",
    "Be%CD%8Farer TEST_MARKER",
    "Be%EF%B8%8Farer TEST_MARKER",
    "Be%\u034f61rer TEST_MARKER",
    "Bearer Bonds B e a r e r QUJDRA==",
    "Bearer Bonds Bearer QUJDRA==",
    "op\u2060key=TEST_SECRET",
    "op\u034fkey=TEST_SECRET",
  ]) {
    assert.equal(unsafeOpacQuery(secret), true, `expected unsafeOpacQuery=true for ${JSON.stringify(secret)}`);
    assert.equal(sanitizeOpacText(secret), "[REDACTED]", `expected sanitizeOpacText redacted for ${JSON.stringify(secret)}`);
    await assert.rejects(searchOpac({ query: secret, cacheDir, minDelayMs: 0 }), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(searchOpac({ ncid: "BEARERABC", cacheDir, minDelayMs: 0 }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(getOpacItem({ bibid: "BEARERABC", cacheDir, minDelayMs: 0 }), { code: "INVALID_ARGUMENT" });
  assert.equal(fetch.mock.callCount(), 0);
  for (const normal of ["Bearer Bonds", "Node.js", "統計学入門"]) {
    assert.equal(unsafeOpacQuery(normal), false);
    assert.equal(sanitizeOpacText(normal), normal);
  }
  assert.equal(sanitizeOpacText("The Secret : 引き寄せの法則"), "The Secret : 引き寄せの法則");
});

test("F2: validate parsed and cached bibliographic identifier formats (isbn, issn, ncid, datatype)", async (t) => {
  const cacheDir = await tempCache(t);
  let searchMode = "polluted";
  let detailMode = "polluted";
  let searchFetches = 0;
  let detailFetches = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("opac_search/")) {
      searchFetches++;
      return new Response(searchListHtml({
        total: 1,
        items: [{
          bibid: "BK1",
          title: "識別子検証",
          datatype: searchMode === "polluted" ? "opkey=TEST_MARKER" : "10",
        }],
        isbnEntries: searchMode === "polluted"
          ? [{ bibid: "BK1", isbn: "opkey=TEST_MARKER" }]
          : [{ bibid: "BK1", isbn: "9784130420655" }],
      }));
    }
    detailFetches++;
    return new Response(bookDetailHtml({
      bibid: "BK1",
      ncid: detailMode === "polluted" ? "opkey=TEST_MARKER" : "BN06504534",
      holdings: [{ location: "図:電子ブック" }],
    }));
  });

  const searchRes = await searchOpac({ query: "識別子", cacheDir, minDelayMs: 0 });
  assert.equal(searchRes.items[0].isbn, null);
  assert.equal(searchRes.items[0].datatype, null);
  assert.doesNotMatch(JSON.stringify(searchRes), /TEST_MARKER/);

  const detailRes = await getOpacItem({
    bibid: "BK1", record_type: "book", include_loan_status: false, cacheDir, minDelayMs: 0,
  });
  assert.equal(detailRes.ncid, null);
  assert.equal(detailRes.metadata["NCID"], "[REDACTED]");
  assert.doesNotMatch(JSON.stringify(detailRes), /TEST_MARKER/);
  for (const file of await readdir(cacheDir)) {
    assert.doesNotMatch(await readFile(path.join(cacheDir, file), "utf8"), /TEST_MARKER/);
  }

  // Tampered disk caches containing invalid identifier formats must be rejected and refetched.
  searchMode = "clean";
  detailMode = "clean";
  const searchFile = path.join(cacheDir, (await readdir(cacheDir)).find((f) => f.startsWith("search-")));
  const bibFile = path.join(cacheDir, (await readdir(cacheDir)).find((f) => f.startsWith("bib-")));

  for (const field of ["isbn", "datatype", "ncid"]) {
    const entry = JSON.parse(await readFile(searchFile, "utf8"));
    entry.value.items[0][field] = "opkey=TEST_MARKER";
    await writeFile(searchFile, JSON.stringify(entry));
    const refreshed = await searchOpac({ query: "識別子", cacheDir, minDelayMs: 0 });
    assert.equal(refreshed.cache, "miss");
    assert.doesNotMatch(JSON.stringify(refreshed), /TEST_MARKER/);
  }
  assert.equal(searchFetches, 4);

  for (const mutate of [
    (v) => { v.ncid = "opkey=TEST_MARKER"; },
    (v) => { v.isbn = ["opkey=TEST_MARKER"]; },
    (v) => { v.issn = ["opkey=TEST_MARKER"]; },
  ]) {
    const entry = JSON.parse(await readFile(bibFile, "utf8"));
    mutate(entry.value);
    await writeFile(bibFile, JSON.stringify(entry));
    const refreshed = await getOpacItem({
      bibid: "BK1", record_type: "book", include_loan_status: false, cacheDir, minDelayMs: 0,
    });
    assert.equal(refreshed.cache.biblio, "miss");
    assert.doesNotMatch(JSON.stringify(refreshed), /TEST_MARKER/);
  }
  assert.equal(detailFetches, 4);
});

test("F3: redact fullwidth-colon secrets and sanitize raw title/publication before splitting", () => {
  assert.equal(sanitizeOpacText("備考：opkey=TEST_MARKER"), "[REDACTED]");
  assert.equal(sanitizeOpacText("The Secret : 引き寄せの法則"), "The Secret : 引き寄せの法則");

  const search = parseOpacSearchHtml(searchListHtml({
    total: 1,
    items: [{
      bibid: "BK1",
      title: "Authorization: Basic TEST_MARKER / 著者",
      publisherRaw: "Authorization: Basic TEST_MARKER",
    }],
  }));
  assert.equal(search.items[0].title, "[REDACTED]");
  assert.equal(search.items[0].author, null);
  assert.equal(search.items[0].publication_raw, "[REDACTED]");
  assert.equal(search.items[0].publisher, null);
  assert.doesNotMatch(JSON.stringify(search), /TEST_MARKER/);

  const detail = parseOpacDetailHtml(bookDetailHtml({
    bibid: "BK1",
    titleTrd: "Authorization: Basic TEST_MARKER / 著者",
    pub: "Authorization: Basic TEST_MARKER",
    holdings: [{ location: "市:1F", comments: "備考：opkey=TEST_MARKER" }],
  }), { bibid: "BK1", amode: "11" });
  assert.equal(detail.title, "[REDACTED]");
  assert.equal(detail.publication_raw, "[REDACTED]");
  assert.equal(detail.publisher, null);
  assert.equal(detail.holdings[0].comments, "[REDACTED]");
  assert.doesNotMatch(JSON.stringify(detail), /TEST_MARKER/);
});

test("F4: omit Hosei IdP URLs before caching and returning holdings", async (t) => {
  const cacheDir = await tempCache(t);
  assert.deepEqual(
    sanitizeOnlineUrl("https://idp.hosei.ac.jp/path?ticket=TEST_MARKER"),
    { url: null, unsafe: true }
  );
  t.mock.method(globalThis, "fetch", async () => new Response(bookDetailHtml({
    bibid: "EB10",
    holdings: [{ location: "図:電子ブック", onlineUrl: "https://idp.hosei.ac.jp/path?ticket=TEST_MARKER" }],
  })));
  const item = await getOpacItem({ bibid: "EB10", record_type: "book", cacheDir, minDelayMs: 0 });
  assert.equal(item.holdings[0].online_url, null);
  assert.ok(item.warnings.some((w) => w.code === "UNSAFE_ONLINE_URL_OMITTED"));
  assert.doesNotMatch(JSON.stringify(item), /TEST_MARKER/);
  for (const file of await readdir(cacheDir)) {
    assert.doesNotMatch(await readFile(path.join(cacheDir, file), "utf8"), /TEST_MARKER/);
  }
});

test("F5 & F6: avoid duplicate fallback ranks and reject mismatched PAGE_OUT_OF_RANGE warning fields", async (t) => {
  const cacheDir = await tempCache(t);

  // F5: duplicate or missing ranks in HTML must resolve to distinct in-range ranks.
  const dupRankHtml = searchListHtml({
    total: 2,
    items: [
      { bibid: "BK1", rank: 2, title: "一冊目" },
      { bibid: "BK2", rank: 2, title: "二冊目" },
    ],
  });
  const missingRankHtml = dupRankHtml.replace('<span class="result-num">2.</span>', '<span class="result-num">2.</span>')
    .replace(/(<span class="result-num">2\.<\/span>[\s\S]*?)<span class="result-num">2\.<\/span>/, '$1<span class="result-num"></span>');
  for (const html of [dupRankHtml, missingRankHtml]) {
    const parsed = parseOpacSearchHtml(html, { page: 1, per_page: 20 });
    assert.equal(parsed.items.length, 2);
    assert.deepEqual(parsed.items.map((i) => i.rank).sort((a, b) => a - b), [1, 2]);
  }

  let fetches = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    fetches++;
    if (url.includes("start=21")) return new Response(oneBook());
    return new Response(dupRankHtml);
  });
  // Verify F5 result also passes cache validation without failing searchOpac.
  const dupSearch = await searchOpac({ query: "重複順位", cacheDir, minDelayMs: 0 });
  assert.equal(dupSearch.ok, true);
  assert.equal(new Set(dupSearch.items.map((i) => i.rank)).size, 2);

  // F6: PAGE_OUT_OF_RANGE cached warning with injected total_count=999 must be rejected.
  const outRes = await searchOpac({ query: "範囲外", page: 2, cacheDir, minDelayMs: 0 });
  assert.equal(outRes.warnings[0].code, "PAGE_OUT_OF_RANGE");
  const files = await readdir(cacheDir);
  let outFile = null;
  for (const file of files) {
    const content = await readFile(path.join(cacheDir, file), "utf8");
    if (content.includes("PAGE_OUT_OF_RANGE")) {
      outFile = path.join(cacheDir, file);
      break;
    }
  }
  assert.ok(outFile);
  const tampered = JSON.parse(await readFile(outFile, "utf8"));
  tampered.value.warnings[0].total_count = 999;
  await writeFile(outFile, JSON.stringify(tampered));
  const before = fetches;
  const refreshed = await searchOpac({ query: "範囲外", page: 2, cacheDir, minDelayMs: 0 });
  assert.equal(refreshed.cache, "miss");
  assert.equal(fetches, before + 1);
  assert.equal(refreshed.warnings[0].total_count, undefined);
});

test("OPAC excludes nested IdP links before persistence and rejects standalone signed search parameters", () => {
  const nested = encodeURIComponent(encodeURIComponent("https://idp.hosei.ac.jp/path?other=TEST_MARKER"));
  assert.deepEqual(sanitizeOnlineUrl("https://books.example.org/?url=" + nested), { url: null, unsafe: true });
  for (const query of ["X-Amz-Signature=TEST_MARKER", "X-Goog-Credential=TEST_MARKER", "session_id=TEST_MARKER"]) {
    assert.equal(unsafeOpacQuery(query), true);
  }
});
