import "./fixtures/config-fixtures.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { load } from "cheerio";

import { operationAudit } from "../src/core/audit.mjs";
import { authorizeRequest } from "../src/core/safety.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import {
  readWebClassSubpage,
  resolveMoodleItem,
  resolveWebClassItem,
} from "../src/layers/resolve.mjs";
import { readWebClassRoster } from "../src/layers/syllabus.mjs";
import { listMoodleItemsWithPage } from "../src/sources/moodle.mjs";
import {
  enterWebClassViaHoppii,
  fetchWebClassNotices,
  listWebClassCourses,
} from "../src/sources/webclass.mjs";

function mkTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-r4-lms-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function phpSerialize(value) {
  if (value === null || value === undefined) return "N;";
  if (typeof value === "number") return `i:${value};`;
  if (typeof value === "string") {
    const len = Buffer.byteLength(value, "utf8");
    return `s:${len}:"${value}";`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    const body = entries
      .map(([k, v]) => {
        const keyPart = /^\d+$/.test(k) ? `i:${Number(k)};` : phpSerialize(k);
        return `${keyPart}${phpSerialize(v)}`;
      })
      .join("");
    return `a:${entries.length}:{${body}}`;
  }
  throw new Error(`Unsupported type: ${typeof value}`);
}

function makeMockResp(url, status = 200, { text = "", headers = {}, json = null } = {}) {
  return {
    url: () => url,
    status: () => status,
    ok: () => status >= 200 && status < 300,
    headers: () => ({ "content-type": "text/html; charset=utf-8", ...headers }),
    text: async () => text,
    json: async () => (json !== null ? json : JSON.parse(text)),
    body: async () => Buffer.from(text, "utf8"),
    dispose: async () => {},
  };
}

function makeRecordingGuard() {
  let materialEntry = null;
  let safeStartMatcher = null;
  return {
    get materialEntry() { return materialEntry; },
    get safeStartMatcher() { return safeStartMatcher; },
    allowMaterialEntry(url) { materialEntry = url; },
    allowOnceSafeStartPost(fn) { safeStartMatcher = fn; },
    clearSafeStartPost() { safeStartMatcher = null; },
  };
}

function makeWebClassHarness({
  url,
  html = "<html><body><p>本文</p></body></html>",
  persistentValues = "",
  frames = null,
}) {
  let currentUrl = url;
  const makeFrame = ({ fUrl, fName = "", fHtml = html, anchors = [], videos = [], iframeSrcs = [] }) => ({
    name: () => fName,
    url: () => fUrl,
    evaluate: async (fn) => {
      const src = fn.toString();
      if (src.includes("outerHTML")) return fHtml;
      if (src.includes("TxtbkSession[persistentValues]") && src.includes("location.href")) {
        return { url: currentUrl, persistentValues };
      }
      if (src.includes("startButton")) {
        return {
          url: fUrl,
          title: "資料",
          text: "",
          isLogin: false,
          startButton: null,
        };
      }
      if (src.includes("anchors")) {
        const nextBtn = anchors.some((a) =>
          /TextbookClient\.nextPage|次へ|next/i.test(`${a.href} ${a.text}`)
        );
        return { anchors, videos, iframeSrcs, nextBtn };
      }
      if (src.includes("location.href")) return "";
      if (src.includes("mbl=1")) return true;
      return null;
    },
    click: async () => {},
  });

  const builtFrames = frames
    ? frames.map(makeFrame)
    : [makeFrame({ fUrl: currentUrl, fHtml: html })];

  const page = {
    navigateForResolve: async (target) => {
      currentUrl = target;
      return makeMockResp(target, 200, { text: html });
    },
    frames: () => builtFrames,
    url: () => currentUrl,
    waitForTimeout: async () => {},
    evaluate: (fn, arg) => builtFrames[0].evaluate(fn, arg),
  };
  const pwPage = {
    mainFrame: () => builtFrames[0],
    waitForNavigation: async () => makeMockResp(currentUrl, 200),
    waitForLoadState: async () => {},
  };
  return { page, pwPage };
}

/**
 * Lightweight cheerio-backed DOM adapter so evaluateOnHtml executes the real
 * extractor function serialized from resolve.mjs without launching Chromium.
 */
function makeCheerioDomPage() {
  const wrapEl = ($, node) => {
    const el = $(node);
    return {
      tagName: (node.tagName || "").toUpperCase(),
      get innerHTML() { return el.html() || ""; },
      get textContent() { return el.text() || ""; },
      getAttribute(name) {
        const v = el.attr(name);
        return v === undefined ? null : v;
      },
      querySelectorAll(selector) {
        return el.find(selector).toArray().map((n) => wrapEl($, n));
      },
      querySelector(selector) {
        const found = el.find(selector).first();
        return found.length ? wrapEl($, found.get(0)) : null;
      },
    };
  };

  return {
    evaluate: async (fn, [rawHtml, baseUrl, fnSrc]) => {
      assert.equal(typeof fn, "function");
      const $ = load(rawHtml);
      const doc = {
        querySelector(selector) {
          const found = $(selector).first();
          return found.length ? wrapEl($, found.get(0)) : null;
        },
        querySelectorAll(selector) {
          return $(selector).toArray().map((n) => wrapEl($, n));
        },
      };
      const resolveUrl = (href) => {
        if (!href) return "";
        try {
          return new URL(href, baseUrl).toString();
        } catch {
          return href;
        }
      };
      // eslint-disable-next-line no-new-func
      const extractor = new Function(`return (${fnSrc})`)();
      return extractor(doc, resolveUrl, baseUrl);
    },
  };
}

// H1: WebClass parent material ID vs subpages and frame attachments
test("H1: rejects mismatched IDs across subpages, single-page TxtbkSession, and normal frame attachments", async () => {
  const root = "https://lms2025.hosei.ac.jp/webclass/";
  const itemUrl = `${root}do_contents.php?set_contents_id=AAA`;
  const baseItem = {
    item_id: "wc:J0001:h1",
    source: "webclass",
    course_code: "J0001",
    course_name: "WC",
    section: "第1回",
    title: "MultiPart",
    kind_hint: "file",
    type_label: "資料",
    url: itemUrl,
  };

  // 1a. Multi-page TxtbkSession with subpage request URL lacking ID, response adding contents_id=BBB -> rejected
  const multiSession = Buffer.from(
    phpSerialize({
      contents_id: "AAA",
      content: {
        1: { H2: "Part 1", FILE: "", url: `${root}txtbk_show_text.php?page=1` },
        2: { H2: "Part 2", FILE: "", url: `${root}txtbk_show_text.php?page=2` },
      },
    }),
    "utf8"
  ).toString("base64");
  const h1a = makeWebClassHarness({ url: itemUrl, persistentValues: multiSession });
  await assert.rejects(
    resolveWebClassItem({
      item: baseItem,
      liveUrl: itemUrl,
      page: h1a.page,
      pwPage: h1a.pwPage,
      guard: makeRecordingGuard(),
      requestContext: {
        get: async (reqUrl) => {
          const pageNum = new URL(reqUrl).searchParams.get("page");
          const respUrl = pageNum === "2"
            ? `${root}txtbk_show_text.php?page=2&contents_id=BBB`
            : `${root}txtbk_show_text.php?page=1`;
          return makeMockResp(respUrl, 200, { text: "<p>教材本文</p>" });
        },
      },
    }),
    { code: "WEBCLASS_SUBPAGE_UNAVAILABLE" }
  );

  // 1b. Direct readWebClassSubpage with expectedIds=["AAA"] allows omitted ID and rejects added BBB
  const okSub = await readWebClassSubpage(
    {
      get: async () => makeMockResp(`${root}txtbk_show_text.php?page=1`, 200, { text: "<p>正常本文</p>" }),
    },
    `${root}txtbk_show_text.php?page=1`,
    { expectedIds: ["AAA"] }
  );
  assert.equal(okSub.plainText, "正常本文");

  await assert.rejects(
    readWebClassSubpage(
      {
        get: async () =>
          makeMockResp(`${root}txtbk_show_text.php?page=1&contents_id=BBB`, 200, { text: "<p>別教材</p>" }),
      },
      `${root}txtbk_show_text.php?page=1`,
      { expectedIds: ["AAA"] }
    ),
    { code: "WEBCLASS_SUBPAGE_UNAVAILABLE" }
  );

  // 1c. Multi-page TxtbkSession with omitted IDs on both request and response -> succeeds
  const h1c = makeWebClassHarness({ url: itemUrl, persistentValues: multiSession });
  const okMulti = await resolveWebClassItem({
    item: baseItem,
    liveUrl: itemUrl,
    page: h1c.page,
    pwPage: h1c.pwPage,
    guard: makeRecordingGuard(),
    requestContext: {
      get: async (reqUrl) => makeMockResp(reqUrl, 200, { text: "<p>正常パート</p>" }),
    },
  });
  assert.equal(okMulti.resolved_type, "multi_file");
  assert.equal(okMulti.artifacts.length, 2);

  // 2. Single-page TxtbkSession (pageKeys.length === 1) with content URL carrying BBB -> WEBCLASS_CONTENTS_MISMATCH
  const singleSessionBad = Buffer.from(
    phpSerialize({
      contents_id: "AAA",
      content: {
        1: { H2: "Only Part", FILE: "", url: `${root}txtbk_show_text.php?contents_id=BBB&page=1` },
      },
    }),
    "utf8"
  ).toString("base64");
  const h2 = makeWebClassHarness({ url: itemUrl, persistentValues: singleSessionBad });
  await assert.rejects(
    resolveWebClassItem({
      item: baseItem,
      liveUrl: itemUrl,
      page: h2.page,
      pwPage: h2.pwPage,
      guard: makeRecordingGuard(),
      requestContext: null,
    }),
    { code: "WEBCLASS_CONTENTS_MISMATCH" }
  );

  // 3a. Normal frame file_down.php?contents_id=BBB -> WEBCLASS_CONTENTS_MISMATCH
  for (const badHref of [
    `${root}file_down.php?contents_id=BBB&file_name=other.pdf`,
    `${root}file_down.php?set_contents_id=BBB&file_name=other.pdf`,
  ]) {
    const h3 = makeWebClassHarness({
      url: itemUrl,
      frames: [
        { fUrl: itemUrl, fHtml: "<html><body><p>本文</p></body></html>" },
        { fUrl: `${root}txtbk_show_text.php?page=1`, anchors: [{ text: "other.pdf", href: badHref }] },
      ],
    });
    await assert.rejects(
      resolveWebClassItem({
        item: baseItem,
        liveUrl: itemUrl,
        page: h3.page,
        pwPage: h3.pwPage,
        guard: makeRecordingGuard(),
        requestContext: null,
      }),
      { code: "WEBCLASS_CONTENTS_MISMATCH" }
    );
  }

  // 3b. Child frame URL itself carrying contents_id=BBB -> WEBCLASS_CONTENTS_MISMATCH
  const h3Child = makeWebClassHarness({
    url: itemUrl,
    frames: [
      { fUrl: itemUrl, fHtml: "<html><body><p>本文</p></body></html>" },
      { fUrl: `${root}txtbk_show_text.php?contents_id=BBB&page=1` },
    ],
  });
  await assert.rejects(
    resolveWebClassItem({
      item: baseItem,
      liveUrl: itemUrl,
      page: h3Child.page,
      pwPage: h3Child.pwPage,
      guard: makeRecordingGuard(),
      requestContext: null,
    }),
    { code: "WEBCLASS_CONTENTS_MISMATCH" }
  );

  // 4. Normal frame file_down.php without ID -> succeeds
  const h4 = makeWebClassHarness({
    url: itemUrl,
    frames: [
      { fUrl: itemUrl, fHtml: "<html><body><p>本文</p></body></html>" },
      {
        fUrl: `${root}txtbk_show_text.php?page=1`,
        anchors: [{ text: "ok.pdf", href: `${root}file_down.php?file_name=ok.pdf` }],
      },
    ],
  });
  const okAttach = await resolveWebClassItem({
    item: baseItem,
    liveUrl: itemUrl,
    page: h4.page,
    pwPage: h4.pwPage,
    guard: makeRecordingGuard(),
    requestContext: null,
  });
  assert.equal(okAttach.resolved_type, "single_file");
  assert.equal(okAttach.artifacts.length, 1);
});

// H2: Moodle browser path HTTP 206 must fail and leave course-updates snapshot untouched
test("H2: Moodle browser path rejects HTTP 206 on course and section navigations", async (t) => {
  const dir = mkTmp(t);
  const manifestPath = path.join(dir, "manifest.json");
  const snapshotDir = path.join(dir, "snapshots");
  const moodleOrigin = "https://cms.cis.k.hosei.ac.jp";
  const courseEntry = {
    source: "moodle",
    course_code: "501",
    course_name: "MoodleCourse",
    course_url: `${moodleOrigin}/course/view.php?id=501`,
  };
  const makeItems = (count) =>
    Array.from({ length: count }, (_, i) => ({
      section: "第1回",
      title: `資料${i + 1}`,
      modname: "resource",
      url: `${moodleOrigin}/mod/resource/view.php?id=${i + 1}`,
      availability: "",
      structuredDates: [],
    }));
  const makeListPage = (status, itemCount, { summarySections = [] } = {}) => ({
    navigate: async (target) => makeMockResp(target, status),
    waitForCondition: async () => true,
    evaluate: async (fn) => {
      const src = fn.toString();
      if (src.includes("hasLogout") || src.includes("logout.php") || src.includes("isLoginPage")) {
        return {
          url: courseEntry.course_url,
          title: "MoodleCourse",
          hasPassword: false,
          hasLogout: true,
          isLoginPath: false,
        };
      }
      return {
        courseHeading: "MoodleCourse",
        results: makeItems(itemCount),
        summarySections,
        pageWarnings: [],
      };
    },
  });

  const sequence = [
    { status: 200, count: 2 },
    { status: 206, count: 1 },
    { status: 200, count: 2 },
  ];
  let idx = 0;
  const readers = {
    moodle: {
      roster: async () => ({ courses: [courseEntry], warnings: [] }),
      list: async (entry, ledger) => {
        const cur = sequence[idx++];
        return listMoodleItemsWithPage(
          makeListPage(cur.status, cur.count),
          entry.course_code,
          ledger,
          { useAjax: false }
        );
      },
    },
  };

  // Run 1: 200 (2 items) -> baseline created
  const r1 = await getCourseUpdates(
    { source: "moodle", manifestPath, snapshotDir },
    { readers, mappings: [{ keys: ["moodle:501"], folder: "MoodleCourse" }] }
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.coverage[0].status, "baseline_created");
  assert.equal(r1.coverage[0].items, 2);

  // Run 2: 206 (1 item) -> fails without overwriting snapshot
  const r2 = await getCourseUpdates(
    { source: "moodle", manifestPath, snapshotDir },
    { readers, mappings: [{ keys: ["moodle:501"], folder: "MoodleCourse" }] }
  );
  assert.equal(r2.ok, false);
  assert.equal(r2.coverage[0].status, "failed");

  // Run 3: 200 (2 items) -> compared with zero diff
  const r3 = await getCourseUpdates(
    { source: "moodle", manifestPath, snapshotDir },
    { readers, mappings: [{ keys: ["moodle:501"], folder: "MoodleCourse" }] }
  );
  assert.equal(r3.ok, true);
  assert.equal(r3.coverage[0].status, "compared");
  assert.equal(r3.candidates.length, 0);

  // Section navigation returning HTTP 206 must also throw HTTP_ERROR
  const secUrl = `${moodleOrigin}/course/section.php?id=10`;
  const secPage = {
    navigate: async (target) => makeMockResp(target, target === secUrl ? 206 : 200),
    waitForCondition: async () => true,
    evaluate: async (fn) => {
      const src = fn.toString();
      if (src.includes("hasLogout") || src.includes("logout.php") || src.includes("isLoginPage")) {
        return {
          url: courseEntry.course_url,
          title: "MoodleCourse",
          hasPassword: false,
          hasLogout: true,
          isLoginPath: false,
        };
      }
      return {
        courseHeading: "MoodleCourse",
        results: makeItems(1),
        summarySections: [{ sectionName: "第2回", href: secUrl, expectedCount: 1 }],
        pageWarnings: [],
      };
    },
  };
  await assert.rejects(
    listMoodleItemsWithPage(secPage, courseEntry.course_code, { entries: {} }, { useAjax: false }),
    { code: "HTTP_ERROR" }
  );
});

// M1: WebClass multi-page material without TxtbkSession must not succeed with page 1 only
test("M1: rejects incomplete WebClass multi-page materials when nextPage link exists without TxtbkSession", async () => {
  const root = "https://lms2025.hosei.ac.jp/webclass/";
  const itemUrl = `${root}do_contents.php?set_contents_id=M1AAA`;
  const nextAnchor = { text: "次へ", href: "javascript:TextbookClient.nextPage()" };
  const baseItem = {
    item_id: "wc:J0001:m1",
    source: "webclass",
    course_code: "J0001",
    course_name: "WC",
    section: "第1回",
    title: "MultiPage",
    kind_hint: "file",
    type_label: "資料",
    url: itemUrl,
  };

  const cases = [
    {
      name: "html",
      frames: [{ fUrl: itemUrl, fHtml: "<html><body><p>1ページ目</p></body></html>", anchors: [nextAnchor] }],
    },
    {
      name: "attachment",
      frames: [{
        fUrl: itemUrl,
        fHtml: "<html><body><p>1ページ目</p></body></html>",
        anchors: [nextAnchor, { text: "p1.pdf", href: `${root}file_down.php?file_name=p1.pdf` }],
      }],
    },
    {
      name: "video",
      frames: [{
        fUrl: itemUrl,
        fHtml: "<html><body><p>1ページ目</p></body></html>",
        anchors: [nextAnchor],
        videos: ["https://lms2025.hosei.ac.jp/webclass/data/course/1/p1.mp4"],
      }],
    },
  ];

  for (const c of cases) {
    const h = makeWebClassHarness({ url: itemUrl, frames: c.frames });
    const res = await resolveWebClassItem({
      item: baseItem,
      liveUrl: itemUrl,
      page: h.page,
      pwPage: h.pwPage,
      guard: makeRecordingGuard(),
      requestContext: null,
    });
    assert.equal(res.resolved_type, "unavailable", `${c.name} must be unavailable`);
    assert.equal(res.requires_human, true, `${c.name} must require human`);
    assert.equal(res.artifacts.length, 0, `${c.name} must not emit partial artifacts`);
    assert.equal(res.metadata?.reason_code, "WEBCLASS_TEXTBOOK_INCOMPLETE");
  }

  // Single page without nextPage continues to succeed
  const single = makeWebClassHarness({
    url: itemUrl,
    frames: [{ fUrl: itemUrl, fHtml: "<html><body><p>単一ページ本文</p></body></html>", anchors: [] }],
  });
  const okRes = await resolveWebClassItem({
    item: baseItem,
    liveUrl: itemUrl,
    page: single.page,
    pwPage: single.pwPage,
    guard: makeRecordingGuard(),
    requestContext: null,
  });
  assert.equal(okRes.resolved_type, "html_content");
  assert.equal(okRes.requires_human, false);
});

// M2: WebClass roster & notices must reject HTTP 206
test("M2: WebClass roster rejects HTTP 206 without long TTL caching and notices return complete: false", async (t) => {
  const dir = mkTmp(t);
  const cacheDir = path.join(dir, "cache");
  const webclassHome = "https://lms2025.hosei.ac.jp/webclass/";

  // enterWebClassViaHoppii throws HTTP_ERROR on HTTP 206
  await assert.rejects(
    enterWebClassViaHoppii({
      navigate: async (u) => makeMockResp(u, 206),
      waitForCondition: async () => true,
      evaluate: async () => ({ url: webclassHome, title: "WebClass", isLoginPage: false, courseLinkCount: 1 }),
    }),
    { code: "HTTP_ERROR" }
  );

  // readWebClassRoster with listWebClassCourses throwing HTTP_ERROR caches only with retry TTL (<< 24h)
  const fakeCdp = {
    withPage: async (fn) =>
      fn({
        navigate: async (u) => makeMockResp(u, 206),
        waitForCondition: async () => true,
        evaluate: async () => ({ url: webclassHome, title: "WebClass", isLoginPage: false, courseLinkCount: 1 }),
      }),
  };
  const before = Date.now();
  const roster = await readWebClassRoster({
    year: 2026,
    term: "fall",
    cacheDir,
    listCourses: () => listWebClassCourses(fakeCdp),
  });
  assert.equal(roster.retry, true);
  assert.equal(roster.warning, "WEBCLASS_UNAVAILABLE");
  const cacheFile = path.join(cacheDir, fs.readdirSync(cacheDir).find(name => name.startsWith("webclass-v4-2026-fall-")));
  const cachedData = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  assert.ok(cachedData.expires - before <= 20 * 60 * 1000, "Must use retry TTL, not 24h TTL");

  // fetchWebClassNotices treats HTTP 206 as incomplete
  const courseUrl = "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1023_2_portal_aaa/";
  const noticeRes = await fetchWebClassNotices(
    {
      get: async (u) =>
        makeMockResp(u, 206, {
          headers: { "content-type": "application/json" },
          json: {
            status: "OK",
            requestPage: 1,
            totalPages: 1,
            records: [{ id: "1", message_info: { text: "部分応答" } }],
          },
        }),
    },
    courseUrl
  );
  assert.equal(noticeRes.complete, false);
  assert.equal(noticeRes.reason, "WEBCLASS_NOTICES_UNAVAILABLE");
});

// M3: WebClass notice URL normalization for trailing slash variants
test("M3: fetchWebClassNotices normalizes trailing slash and login variants and passes authorizeRequest", async () => {
  const base = "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1023_2_portal_aaa";
  const expected = `${base}/api/timeline/messages`;
  for (const inputUrl of [base, `${base}/`, `${base}/login`, `${base}/login/`]) {
    const requested = [];
    const res = await fetchWebClassNotices(
      {
        get: async (u) => {
          requested.push(u);
          authorizeRequest(operationAudit(), u, "GET", undefined, { webClassTimeline: true });
          return makeMockResp(u, 200, {
            headers: { "content-type": "application/json" },
            json: { status: "OK", requestPage: 1, totalPages: 0, records: [] },
          });
        },
      },
      inputUrl
    );
    assert.equal(res.complete, true, `Failed for ${inputUrl}`);
    assert.deepEqual(requested, [expected], `Unexpected URL for ${inputUrl}`);
  }
});

// M7: Moodle empty / login-fragment HTML handling for assign, quiz, and url
test("M7: Moodle rejects empty or login-fragment HTML for assign/quiz/url and keeps descriptionless assign/quiz", async () => {
  const moodleOrigin = "https://cms.cis.k.hosei.ac.jp";
  const domPage = makeCheerioDomPage();

  const emptyHtml = "<html><body></body></html>";
  const loginFragmentHtml = '<html><body><div class="loginbox"><a href="/login/">ログイン</a></div></body></html>';
  const normalAssignNoIntro = `
    <html><body>
      <div id="region-main">
        <h2>レポート1</h2>
        <table class="submissionstatustable">
          <tr><th>提出ステータス</th><td>未提出</td></tr>
        </table>
      </div>
    </body></html>`;
  const normalQuizNoIntro = `
    <html><body>
      <div id="region-main">
        <h2>確認小テスト1</h2>
        <div class="quizinfo"><p>制限時間: 20分</p></div>
      </div>
    </body></html>`;

  const makeCtx = (url, html) => ({
    get: async () => makeMockResp(url, 200, { text: html }),
  });

  // Assign & quiz empty HTML and login fragment HTML -> MOODLE_CONTENT_EMPTY
  for (const [mod, kind] of [["assign", "assignment"], ["quiz", "quiz"]]) {
    const url = `${moodleOrigin}/mod/${mod}/view.php?id=501`;
    const item = {
      item_id: `md:501:${mod}`,
      source: "moodle",
      course_code: "501",
      course_name: "MoodleCourse",
      section: "第1回",
      title: `${mod} title`,
      kind_hint: kind,
      type: mod,
      url,
    };
    for (const badHtml of [emptyHtml, loginFragmentHtml, '<div id="region-main">   </div>']) {
      await assert.rejects(
        resolveMoodleItem({ item, page: domPage, requestContext: makeCtx(url, badHtml) }),
        { code: "MOODLE_CONTENT_EMPTY" }
      );
    }
  }

  // URL activity empty HTML, login fragment, and self-link -> unavailable (never external_url=item.url)
  const modUrl = `${moodleOrigin}/mod/url/view.php?id=502`;
  const urlItem = {
    item_id: "md:501:url",
    source: "moodle",
    course_code: "501",
    course_name: "MoodleCourse",
    section: "第1回",
    title: "External Link",
    kind_hint: "url",
    type: "url",
    url: modUrl,
  };
  const selfLinkHtml = `<html><body><div id="region-main"><div class="urlworkaround"><a href="${modUrl}">Open</a></div></div></body></html>`;
  for (const badHtml of [emptyHtml, loginFragmentHtml, selfLinkHtml]) {
    const res = await resolveMoodleItem({
      item: urlItem,
      page: domPage,
      requestContext: makeCtx(modUrl, badHtml),
    });
    assert.equal(res.resolved_type, "unavailable");
    assert.equal(res.requires_human, true);
  }

  // Normal assignment & quiz without description (#region-main present with table/info) -> succeed
  const assignUrl = `${moodleOrigin}/mod/assign/view.php?id=503`;
  const assignOk = await resolveMoodleItem({
    item: {
      item_id: "md:501:assign-ok",
      source: "moodle",
      course_code: "501",
      course_name: "MoodleCourse",
      section: "第1回",
      title: "レポート1",
      kind_hint: "assignment",
      type: "assign",
      url: assignUrl,
    },
    page: domPage,
    requestContext: makeCtx(assignUrl, normalAssignNoIntro),
  });
  assert.equal(assignOk.resolved_type, "assignment_info");
  assert.equal(assignOk.metadata.submission_status, "未提出");

  const quizUrl = `${moodleOrigin}/mod/quiz/view.php?id=504`;
  const quizOk = await resolveMoodleItem({
    item: {
      item_id: "md:501:quiz-ok",
      source: "moodle",
      course_code: "501",
      course_name: "MoodleCourse",
      section: "第1回",
      title: "確認小テスト1",
      kind_hint: "quiz",
      type: "quiz",
      url: quizUrl,
    },
    page: domPage,
    requestContext: makeCtx(quizUrl, normalQuizNoIntro),
  });
  assert.equal(quizOk.resolved_type, "quiz_info");
  assert.deepEqual(quizOk.metadata.quiz_info, ["制限時間: 20分"]);
});
