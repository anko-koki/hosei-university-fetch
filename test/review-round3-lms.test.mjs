import "./fixtures/config-fixtures.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DedicatedBrowser, ReadOnlyPage } from "../src/browser/context.mjs";
import { assertLedgerBaseDirMatches } from "../src/core/config.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { operationAudit } from "../src/core/audit.mjs";
import { authorizeRequest } from "../src/core/safety.mjs";
import { hasIncompleteListing, SessionRequiredError } from "../src/core/schema.mjs";
import { verifyDownloadedBuffer } from "../src/core/verify.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import {
  readWebClassSubpage,
  resolveMoodleItem,
  resolveWebClassItem,
} from "../src/layers/resolve.mjs";
import { normalizeMoodleRawItems, parseMoodleCourseState } from "../src/sources/moodle.mjs";
import { listWebClassItemsWithPage } from "../src/sources/webclass.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");

function mkTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-r3a-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCourseMap(dir, baseDir) {
  const mapPath = path.join(dir, "course-folders.json");
  fs.writeFileSync(
    mapPath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      courses: [
        { keys: ["site:C1023"], folder: "AlphaCourse", names: ["Alpha"] },
        { keys: ["site:J0420"], folder: "BetaCourse", names: ["Beta"] },
        { keys: ["moodle:501"], folder: "MoodleCourse", names: ["Moodle"] },
        { keys: ["webclass:J0001"], folder: "WebClassCourse", names: ["WC"] },
      ],
    })
  );
  return mapPath;
}

function makeZipBuffer(entries) {
  const py = `
import base64, io, json, sys, zipfile
spec = json.loads(sys.stdin.read())
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for name, content in spec.items():
        zf.writestr(name, content)
sys.stdout.write(base64.b64encode(buf.getvalue()).decode("ascii"))
`;
  const out = execFileSync("/usr/bin/python3", ["-c", py], {
    input: JSON.stringify(entries),
    encoding: "utf8",
  });
  return Buffer.from(out, "base64");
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

function makeMockResp(url, status = 200, { text = "", headers = {} } = {}) {
  return {
    url: () => url,
    status: () => status,
    ok: () => status >= 200 && status < 300,
    headers: () => ({ "content-type": "text/html; charset=utf-8", ...headers }),
    text: async () => text,
    body: async () => Buffer.from(text, "utf8"),
    dispose: async () => {},
  };
}

function makeFakeWebClassPage({
  url,
  navStatus = 200,
  html = "",
  pageTitle = "資料",
  pageText = "資料の閲覧を開始します",
  persistentValues = "",
  startButton = null,
  postNavStatus = 200,
  postHtml = "",
  postUrl = null,
  postPersistentValues = "",
  onStartClick = null,
}) {
  let currentUrl = url;
  let currentHtml = html;
  let currentPersistent = persistentValues;
  let currentStartBtn = startButton;
  let clickCount = 0;
  const frame = {
    name: () => "",
    url: () => currentUrl,
    evaluate: async (fn) => {
      const src = fn.toString();
      if (src.includes("outerHTML")) return currentHtml;
      if (src.includes("TxtbkSession[persistentValues]") && src.includes("location.href")) {
        return { url: currentUrl, persistentValues: currentPersistent };
      }
      if (src.includes("startButton")) {
        return {
          url: currentUrl,
          title: pageTitle,
          text: pageText,
          isLogin: false,
          startButton: currentStartBtn,
        };
      }
      if (src.includes("anchors")) {
        return { anchors: [], videos: [], iframeSrcs: [], nextBtn: false };
      }
      if (src.includes("location.href")) return "";
      if (src.includes("mbl=1")) return true;
      return null;
    },
    click: async () => {
      if (onStartClick) onStartClick(currentStartBtn);
      clickCount++;
      if (postUrl) currentUrl = postUrl;
      if (postHtml) currentHtml = postHtml;
      currentPersistent = postPersistentValues;
      currentStartBtn = null;
    },
  };
  const page = {
    navigateForResolve: async (target) => {
      currentUrl = target;
      return makeMockResp(target, navStatus, { text: currentHtml });
    },
    frames: () => [frame],
    url: () => currentUrl,
    waitForTimeout: async () => {},
    evaluate: (fn, arg) => frame.evaluate(fn, arg),
  };
  const pwPage = {
    mainFrame: () => frame,
    waitForNavigation: async () => makeMockResp(postUrl || currentUrl, postNavStatus),
    waitForLoadState: async () => {},
  };
  return { page, pwPage, frame, getClickCount: () => clickCount };
}

function makeRecordingGuard() {
  let materialEntry = null;
  let safeStartMatcher = null;
  let allowSafeStartCalls = 0;
  let lastSafeStartMatcher = null;
  return {
    get materialEntry() { return materialEntry; },
    get safeStartMatcher() { return safeStartMatcher; },
    get allowSafeStartCalls() { return allowSafeStartCalls; },
    get lastSafeStartMatcher() { return lastSafeStartMatcher; },
    allowMaterialEntry(url) { materialEntry = url; },
    allowOnceSafeStartPost(fn) {
      allowSafeStartCalls++;
      safeStartMatcher = fn;
      lastSafeStartMatcher = fn;
    },
    clearSafeStartPost() { safeStartMatcher = null; },
  };
}

// H1: WebClass direct links must independently verify start form material ID
test("H1: start form requires independent materialEntry for both direct and do_contents routes", async () => {
  const root = "https://lms2025.hosei.ac.jp/webclass/";
  const directEntry = `${root}show_info.php?set_contents_id=AAA`;
  const normalEntry = `${root}do_contents.php?set_contents_id=AAA`;
  const actionA = `${root}show_info.php?set_contents_id=AAA`;
  const actionB = `${root}show_info.php?set_contents_id=BBB`;

  for (const entry of [directEntry, normalEntry]) {
    const opts = { safeStart: () => true, materialEntry: entry };
    // A -> A allowed
    const auditOk = operationAudit();
    authorizeRequest(auditOk, actionA, "POST", "next=start", opts);
    assert.equal(auditOk.allowed_safe_starts.length, 1);
    // A -> B rejected
    assert.throws(
      () => authorizeRequest(operationAudit(), actionB, "POST", "next=start", opts),
      { code: "SAFETY_VIOLATION" }
    );
    assert.throws(
      () => authorizeRequest(operationAudit(), actionA, "POST", "next=start&contents_id=BBB", opts),
      { code: "SAFETY_VIOLATION" }
    );
  }

  // Missing/unknown source ID (null materialEntry or entry without ID) rejected
  for (const entry of [null, undefined, `${root}show_info.php`, `${root}do_contents.php`]) {
    assert.throws(
      () =>
        authorizeRequest(operationAudit(), actionA, "POST", "next=start", {
          safeStart: () => true,
          materialEntry: entry,
        }),
      { code: "SAFETY_VIOLATION" }
    );
  }

  // resolveWebClassItem sets guard.materialEntry and actually executes the safe start POST for direct show_info.php link (A -> A)
  const okAudit = operationAudit();
  const okGuard = makeRecordingGuard();
  let okPostSent = 0;
  const okFake = makeFakeWebClassPage({
    url: directEntry,
    html: "<html><body><p>中間開始画面</p></body></html>",
    pageTitle: "資料",
    pageText: "資料の閲覧を開始します",
    startButton: {
      value: "開始",
      action: actionA,
      body: "next=start",
      method: "post",
    },
    postUrl: actionA,
    postHtml: "<html><body><p>開始後の資料本文</p></body></html>",
    onStartClick: (btn) => {
      authorizeRequest(okAudit, btn.action, "POST", btn.body, {
        safeStart: okGuard.safeStartMatcher,
        materialEntry: okGuard.materialEntry,
      });
      okPostSent++;
    },
  });
  const res = await resolveWebClassItem({
    item: {
      item_id: "wc:J0001:111111111111",
      source: "webclass",
      course_code: "J0001",
      course_name: "WC",
      title: "Direct Material",
      kind_hint: "file",
      type_label: "資料",
      url: directEntry,
    },
    liveUrl: directEntry,
    page: okFake.page,
    pwPage: okFake.pwPage,
    guard: okGuard,
    requestContext: null,
  });
  assert.equal(okGuard.materialEntry, directEntry);
  assert.equal(okGuard.allowSafeStartCalls, 1);
  assert.equal(okFake.getClickCount(), 1);
  assert.equal(okPostSent, 1);
  assert.equal(okAudit.allowed_safe_starts.length, 1);
  assert.equal(okAudit.blocked_requests.length, 0);
  assert.equal(res.resolved_type, "html_content");
  assert.equal(res.requires_human, false);
  assert.match(res.artifacts[0].inline_content, /開始後の資料本文/);
  assert.doesNotMatch(res.artifacts[0].inline_content, /中間開始画面/);

  // Rejected cases (A -> B and missing source ID) must be blocked by authorizeRequest without sending POST
  for (const [label, entryUrl, actionUrl] of [
    ["A->B", directEntry, actionB],
    ["missing-id", `${root}show_info.php`, actionA],
  ]) {
    const badAudit = operationAudit();
    const badGuard = makeRecordingGuard();
    let badPostSent = 0;
    const badFake = makeFakeWebClassPage({
      url: entryUrl,
      html: "<html><body><p>中間開始画面</p></body></html>",
      pageTitle: "資料",
      pageText: "資料の閲覧を開始します",
      startButton: {
        value: "開始",
        action: actionUrl,
        body: "next=start",
        method: "post",
      },
      postUrl: actionUrl,
      postHtml: "<html><body><p>別教材本文</p></body></html>",
      onStartClick: (btn) => {
        authorizeRequest(badAudit, btn.action, "POST", btn.body, {
          safeStart: badGuard.safeStartMatcher,
          materialEntry: badGuard.materialEntry,
        });
        badPostSent++;
      },
    });
    await assert.rejects(
      resolveWebClassItem({
        item: {
          item_id: `wc:J0001:${label}`,
          source: "webclass",
          course_code: "J0001",
          course_name: "WC",
          title: `Direct Material ${label}`,
          kind_hint: "file",
          type_label: "資料",
          url: entryUrl,
        },
        liveUrl: entryUrl,
        page: badFake.page,
        pwPage: badFake.pwPage,
        guard: badGuard,
        requestContext: null,
      }),
      { code: "SAFETY_VIOLATION" }
    );
    assert.equal(badFake.getClickCount(), 0);
    assert.equal(badPostSent, 0);
    assert.equal(badAudit.allowed_safe_starts.length, 0);
    assert.equal(badAudit.blocked_requests.length, 1);
  }
});

// H2: WebClass TxtbkSession & subpage alias ID cross-verification
test("H2: WebClass rejects mismatched TxtbkSession contents_id and added subpage alias contents_id", async () => {
  const root = "https://lms2025.hosei.ac.jp/webclass/";
  const itemUrl = `${root}do_contents.php?set_contents_id=AAA`;

  // 1. TxtbkSession contents_id=BBB when item is AAA -> WEBCLASS_CONTENTS_MISMATCH
  const badSession = Buffer.from(
    phpSerialize({
      contents_id: "BBB",
      content: {
        1: { H2: "Page 1", FILE: "a.pdf", url: `${root}txtbk_show_text.php?set_contents_id=BBB&contents_url=/webclass/data/course/1/g/` },
        2: { H2: "Page 2", FILE: "b.pdf", url: `${root}txtbk_show_text.php?set_contents_id=BBB&contents_url=/webclass/data/course/1/g/` },
      },
    }),
    "utf8"
  ).toString("base64");
  const { page, pwPage } = makeFakeWebClassPage({
    url: itemUrl,
    persistentValues: badSession,
    html: "<html><body><p>ok</p></body></html>",
  });
  await assert.rejects(
    resolveWebClassItem({
      item: {
        item_id: "wc:J0001:222222222222",
        source: "webclass",
        course_code: "J0001",
        course_name: "WC",
        title: "Mismatch Session",
        kind_hint: "file",
        type_label: "資料",
        url: itemUrl,
      },
      liveUrl: itemUrl,
      page,
      pwPage,
      guard: makeRecordingGuard(),
      requestContext: null,
    }),
    { code: "WEBCLASS_CONTENTS_MISMATCH" }
  );

  // 2. Subpage response adding alias contents_id=BBB when request only had set_contents_id=AAA -> rejected
  const subReqUrl = `${root}txtbk_show_text.php?set_contents_id=AAA&page=2&acs_=old`;
  await assert.rejects(
    readWebClassSubpage(
      {
        get: async () =>
          makeMockResp(
            `${root}txtbk_show_text.php?set_contents_id=AAA&contents_id=BBB&page=2&acs_=old`,
            200,
            { text: "<p>教材</p>" }
          ),
      },
      subReqUrl
    ),
    { code: "WEBCLASS_SUBPAGE_UNAVAILABLE" }
  );

  // 3. Matching ID with changed acs_ -> allowed
  const okSub = await readWebClassSubpage(
    {
      get: async () =>
        makeMockResp(
          `${root}txtbk_show_text.php?set_contents_id=AAA&contents_id=AAA&page=2&acs_=new`,
          200,
          { text: "<p>教材</p>" }
        ),
    },
    subReqUrl
  );
  assert.equal(okSub.plainText, "教材");
});

// H3: WebClass HTTP 206 must fail and not overwrite course-updates snapshot
test("H3: ReadOnlyPage.navigate preserves status and HTTP 206 does not corrupt course-updates snapshot", async (t) => {
  const dir = mkTmp(t);
  const manifestPath = path.join(dir, "manifest.json");
  const snapshotDir = path.join(dir, "snapshots");

  // ReadOnlyPage.navigate returns goto Response
  const fakeResp = makeMockResp("https://lms2025.hosei.ac.jp/webclass/course.php/25_J0001_1/", 206);
  const roPage = new ReadOnlyPage(
    {
      goto: async () => fakeResp,
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    {}
  );
  const navOut = await roPage.navigate("https://lms2025.hosei.ac.jp/webclass/course.php/25_J0001_1/", { waitMs: 0 });
  assert.equal(navOut.status(), 206);

  // listWebClassItemsWithPage fails on HTTP 206
  const courseEntry = {
    course_code: "J0001",
    course_name: "WC",
    course_url: "https://lms2025.hosei.ac.jp/webclass/course.php/25_J0001_1/",
    _live_href: "https://lms2025.hosei.ac.jp/webclass/course.php/25_J0001_1/",
  };
  const makeListPage = (status, rawItems) => ({
    navigate: async () => makeMockResp(courseEntry.course_url, status),
    waitForCondition: async () => true,
    evaluate: async (fn) => {
      const src = fn.toString();
      if (src.includes("isLoginPage")) {
        return { url: courseEntry.course_url, title: "WC", isLoginPage: false };
      }
      return { results: rawItems, pageWarnings: [] };
    },
  });
  const twoItems = [
    { section: "第1回", title: "資料1", category: "資料", href: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=1", availability: "" },
    { section: "第1回", title: "資料2", category: "資料", href: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=2", availability: "" },
  ];
  const oneItem = [twoItems[0]];
  const statuses = [
    { status: 200, items: twoItems },
    { status: 206, items: oneItem },
    { status: 200, items: twoItems },
  ];
  let callIdx = 0;
  const readers = {
    webclass: {
      roster: async () => ({ courses: [courseEntry], warnings: [] }),
      list: async (entry, ledger) => {
        const cur = statuses[callIdx++];
        return listWebClassItemsWithPage(
          makeListPage(cur.status, cur.items),
          entry.course_url,
          ledger,
          { fromRoster: entry }
        );
      },
    },
  };

  // Run 1: HTTP 200 (2 items) -> baseline created
  const run1 = await getCourseUpdates(
    { source: "webclass", manifestPath, snapshotDir },
    { readers, mappings: [{ keys: ["webclass:J0001"], folder: "WC" }] }
  );
  assert.equal(run1.ok, true);
  assert.equal(run1.coverage[0].status, "baseline_created");
  assert.equal(run1.coverage[0].items, 2);

  // Run 2: HTTP 206 (1 item) -> fails, snapshot unchanged
  const run2 = await getCourseUpdates(
    { source: "webclass", manifestPath, snapshotDir },
    { readers, mappings: [{ keys: ["webclass:J0001"], folder: "WC" }] }
  );
  assert.equal(run2.ok, false);
  assert.equal(run2.coverage[0].status, "failed");

  // Run 3: HTTP 200 (2 items) -> compared with NO diff
  const run3 = await getCourseUpdates(
    { source: "webclass", manifestPath, snapshotDir },
    { readers, mappings: [{ keys: ["webclass:J0001"], folder: "WC" }] }
  );
  assert.equal(run3.ok, true);
  assert.equal(run3.coverage[0].status, "compared");
  assert.equal(run3.candidates.length, 0);
});

// H5: Destination directory colliding with regular file must not leave .pending behind
test("H5: destination file collision does not leave .pending and unrelated course succeeds", async (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "drive");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = makeCourseMap(dir, baseDir);
  const manifestPath = path.join(dir, "manifest.json");
  const pendingPath = manifestPath + ".pending";

  const alphaItem = {
    item_id: "md:501:aaaaaaaaaaaa",
    source: "moodle",
    course_code: "501",
    course_name: "Alpha",
    section: "第1回",
    title: "lec1",
    resolved_type: "single_file",
    artifacts: [{ name: "a.txt", url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/a.txt", mime_hint: "text/plain" }],
  };
  const betaItem = {
    item_id: "md:38:bbbbbbbbbbbb",
    source: "moodle",
    course_code: "38",
    course_name: "Beta",
    section: "第1回",
    title: "lec1",
    resolved_type: "single_file",
    artifacts: [{ name: "b.txt", url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/2/b.txt", mime_hint: "text/plain" }],
  };
  // Update course map for moodle:501 -> AlphaCourse, moodle:38 -> BetaCourse
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      courses: [
        { keys: ["moodle:501"], folder: "AlphaCourse", names: ["Alpha"] },
        { keys: ["moodle:38"], folder: "BetaCourse", names: ["Beta"] },
      ],
    })
  );

  // Case 1: Course folder collides with regular file
  const alphaPath = path.join(baseDir, "AlphaCourse");
  fs.writeFileSync(alphaPath, "not a dir");
  await assert.rejects(
    fetchItems({
      resolvedItems: [alphaItem],
      manifestPath,
      courseMapPath,
      destRoot: baseDir,
      downloader: async () => ({ buffer: Buffer.from("alpha-bytes"), contentType: "text/plain" }),
      vpnFallback: (fn) => fn(),
    }),
    (err) => err.code === "LEDGER_COMMIT_ERROR" && err.details?.pending_exists === false
  );
  assert.equal(fs.existsSync(pendingPath), false);

  // Unrelated Beta course succeeds
  const okBeta = await fetchItems({
    resolvedItems: [betaItem],
    manifestPath,
    courseMapPath,
    destRoot: baseDir,
    downloader: async () => ({ buffer: Buffer.from("beta-bytes"), contentType: "text/plain" }),
    vpnFallback: (fn) => fn(),
  });
  assert.equal(okBeta.summary.success, 1);
  assert.equal(fs.existsSync(pendingPath), false);

  // Case 2: Session subfolder collides with regular file
  fs.unlinkSync(alphaPath);
  fs.mkdirSync(alphaPath, { recursive: true });
  fs.writeFileSync(path.join(alphaPath, "第1回"), "not a dir");
  await assert.rejects(
    fetchItems({
      resolvedItems: [{ ...alphaItem, item_id: "md:501:cccccccccccc" }],
      manifestPath,
      courseMapPath,
      destRoot: baseDir,
      downloader: async () => ({ buffer: Buffer.from("alpha2-bytes"), contentType: "text/plain" }),
      vpnFallback: (fn) => fn(),
    }),
    (err) => err.code === "LEDGER_COMMIT_ERROR" && err.details?.pending_exists === false
  );
  assert.equal(fs.existsSync(pendingPath), false);
});

// M1: WebClass 404, 206, empty HTML, broken TxtbkSession must not resolve as html_content
test("M1: WebClass rejects 404, 206, empty HTML, and corrupt TxtbkSession; valid HTML succeeds", async () => {
  const url = "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA";
  const baseItem = {
    item_id: "wc:J0001:333333333333",
    source: "webclass",
    course_code: "J0001",
    course_name: "WC",
    title: "Mat",
    kind_hint: "file",
    type_label: "資料",
    url,
  };

  for (const status of [404, 206]) {
    const { page, pwPage } = makeFakeWebClassPage({
      url,
      navStatus: status,
      html: "<html><body><p>資料が見つかりません</p></body></html>",
    });
    const res = await resolveWebClassItem({
      item: baseItem, liveUrl: url, page, pwPage, guard: makeRecordingGuard(), requestContext: null,
    });
    assert.equal(res.resolved_type, "unavailable");
    assert.equal(res.requires_human, true);
    assert.equal(res.artifacts.length, 0);
  }

  // Empty body HTML
  {
    const { page, pwPage } = makeFakeWebClassPage({
      url,
      navStatus: 200,
      html: "<html><head><title>Empty</title></head><body><script>var x=1;</script></body></html>",
    });
    const res = await resolveWebClassItem({
      item: baseItem, liveUrl: url, page, pwPage, guard: makeRecordingGuard(), requestContext: null,
    });
    assert.equal(res.resolved_type, "unavailable");
    assert.equal(res.requires_human, true);
  }

  // Broken TxtbkSession[persistentValues]
  {
    const { page, pwPage } = makeFakeWebClassPage({
      url,
      navStatus: 200,
      persistentValues: Buffer.from("not-php-serialized", "utf8").toString("base64"),
      html: "<html><body><p>fallback</p></body></html>",
    });
    await assert.rejects(
      resolveWebClassItem({
        item: baseItem, liveUrl: url, page, pwPage, guard: makeRecordingGuard(), requestContext: null,
      }),
      { code: "WEBCLASS_SESSION_PARSE_ERROR" }
    );
  }

  // Valid HTML material succeeds
  {
    const { page, pwPage } = makeFakeWebClassPage({
      url,
      navStatus: 200,
      html: "<html><body><h1>講義資料</h1><p>内容テキスト</p></body></html>",
    });
    const res = await resolveWebClassItem({
      item: baseItem, liveUrl: url, page, pwPage, guard: makeRecordingGuard(), requestContext: null,
    });
    assert.equal(res.resolved_type, "html_content");
    assert.equal(res.requires_human, false);
    assert.equal(res.artifacts.length, 1);
  }
});

// M2: Moodle activity ID and module type mismatch detection
test("M2: Moodle detects activity module and ID mismatches in listing and resolve", async () => {
  const state = {
    cm: [
      { id: 12, module: "assign", name: "Type mismatch", url: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=12" },
      { id: 13, module: "assign", name: "ID mismatch", url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=33" },
      { id: 14, module: "resource", name: "Valid PDF", url: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=14" },
    ],
    section: [{ title: "Week 1", cmlist: [12, 13, 14] }],
  };
  const parsed = parseMoodleCourseState(state, { courseCode: "501", courseName: "Moodle", ledger: { entries: {} } });
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].title, "Valid PDF");
  assert.equal(hasIncompleteListing(parsed.warnings), true);
  assert.equal(parsed.warnings.filter((w) => w.reason === "MOODLE_ACTIVITY_MISMATCH").length, 2);

  // DOM-style raw entries check too
  const domRes = normalizeMoodleRawItems(
    [
      { id: "module-12", section: "W1", modname: "assign", title: "Bad", href: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=33" },
      { id: "module-15", section: "W1", modname: "resource", title: "Good", href: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=15" },
    ],
    { courseCode: "501", courseName: "Moodle", ledger: { entries: {} } }
  );
  assert.equal(domRes.items.length, 1);
  assert.equal(hasIncompleteListing(domRes.warnings), true);

  // resolveMoodleItem rejects mismatched item type/kind vs URL
  await assert.rejects(
    resolveMoodleItem({
      item: {
        item_id: "md:501:121212121212",
        source: "moodle",
        course_code: "501",
        course_name: "Moodle",
        title: "Spoofed",
        kind_hint: "assignment",
        type: "assign",
        url: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=33",
      },
      page: {},
      requestContext: {},
    }),
    { code: "MOODLE_ACTIVITY_MISMATCH" }
  );
});

// M3: Broken Moodle /mod/resource/ must become unavailable, never external_url
test("M3: broken Moodle resource becomes unavailable while embedded PDF and /mod/url/ succeed", async (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "drive");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = makeCourseMap(dir, baseDir);
  const manifestPath = path.join(dir, "manifest.json");

  const makeEvalPage = (result) => ({ evaluate: async () => result });
  const resUrl = "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=20";
  const broken = await resolveMoodleItem({
    item: { item_id: "md:501:202020202020", source: "moodle", course_code: "501", course_name: "Moodle", title: "Broken", kind_hint: "file", url: resUrl },
    requestContext: { get: async () => makeMockResp(resUrl, 200, { text: "<html><body><div id='region-main'>Error</div></body></html>" }) },
    page: makeEvalPage({ files: [], videos: [] }),
  });
  assert.equal(broken.resolved_type, "unavailable");
  assert.equal(broken.requires_human, true);

  const embedded = await resolveMoodleItem({
    item: { item_id: "md:501:212121212121", source: "moodle", course_code: "501", course_name: "Moodle", title: "Slides", kind_hint: "file", url: resUrl },
    requestContext: { get: async () => makeMockResp(resUrl, 200, { text: "<html><body></body></html>" }) },
    page: makeEvalPage({ files: [{ url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/slides.pdf", text: "slides.pdf" }], videos: [] }),
  });
  assert.equal(embedded.resolved_type, "single_file");
  assert.equal(embedded.artifacts.length, 1);

  const extUrl = "https://cms.cis.k.hosei.ac.jp/mod/url/view.php?id=22";
  const legitExternal = await resolveMoodleItem({
    item: { item_id: "md:501:222222222222", source: "moodle", course_code: "501", course_name: "Moodle", title: "Ref", kind_hint: "url", url: extUrl },
    requestContext: { get: async () => makeMockResp(extUrl, 200, { text: "<html><body></body></html>" }) },
    page: makeEvalPage({ externalUrl: "https://example.org/reference", intro: "" }),
  });
  assert.equal(legitExternal.resolved_type, "external_url");
  assert.equal(legitExternal.metadata.external_url, "https://example.org/reference");

  // fetchItems accepts real external_url and rejects LMS-internal external_url
  const fetched = await fetchItems({
    resolvedItems: [
      legitExternal,
      {
        item_id: "md:501:232323232323",
        source: "moodle",
        course_code: "501",
        course_name: "Moodle",
        title: "Spoofed internal",
        url: resUrl,
        resolved_type: "external_url",
        artifacts: [],
        metadata: { external_url: resUrl },
      },
    ],
    manifestPath,
    courseMapPath,
    destRoot: baseDir,
    downloader: async () => { throw new Error("should not download"); },
  });
  assert.equal(fetched.results[0].status, "success");
  assert.equal(fetched.results[1].status, "failed");
  assert.equal(fetched.results[1].reason, "ITEM_UNAVAILABLE");
});

// M4: Office error responses & truncated ZIP rejected
test("M4: verifyDownloadedBuffer rejects text/login error Office files and truncated ZIPs", () => {
  const validZip = makeZipBuffer({ "hello.txt": "world" });
  const validDocx = makeZipBuffer({
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": "<w:document/>",
  });

  assert.equal(verifyDownloadedBuffer(validDocx, { filename: "notes.docx" }).ok, true);
  assert.equal(verifyDownloadedBuffer(validZip, { filename: "archive.zip" }).ok, true);

  const textDocx = verifyDownloadedBuffer(Buffer.from("not found"), { filename: "notes.docx" });
  assert.equal(textDocx.ok, false);
  assert.equal(textDocx.code, "MIME_MISMATCH");

  const loginFragPptx = verifyDownloadedBuffer(
    Buffer.from('<form action="/login"><input type="password" name="pw"></form>'),
    { filename: "deck.pptx" }
  );
  assert.equal(loginFragPptx.ok, false);
  assert.equal(loginFragPptx.code, "MIME_MISMATCH");

  const truncatedZip = verifyDownloadedBuffer(Buffer.from([0x50, 0x4b, 0x03, 0x04]), {
    filename: "broken.zip",
  });
  assert.equal(truncatedZip.ok, false);
  assert.equal(truncatedZip.code, "CORRUPT_ZIP");
});

// M5: Manifest base_dir strict equality (parent <-> child, alpha <-> beta, symlink, legacy migration)
test("M5: base_dir mismatch rejected in both parent/child directions; symlink and legacy migrate cleanly", async (t) => {
  const dir = mkTmp(t);
  const parentDir = path.join(dir, "parent");
  const childDir = path.join(parentDir, "child");
  const betaDir = path.join(dir, "beta");
  const linkToChild = path.join(dir, "child-link");
  fs.mkdirSync(childDir, { recursive: true });
  fs.mkdirSync(betaDir, { recursive: true });
  fs.symlinkSync(childDir, linkToChild);

  const courseMapPath = makeCourseMap(dir, childDir);
  const item = {
    item_id: "md:501:d1d1d1d1d1d1",
    source: "moodle",
    course_code: "501",
    course_name: "Moodle",
    title: "a.txt",
    resolved_type: "single_file",
    artifacts: [{ name: "a.txt", url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/a.txt", mime_hint: "text/plain" }],
  };

  // 1. child -> parent rejected; alpha -> beta rejected; symlink -> allowed
  const manifestChild = path.join(dir, "manifest-child.json");
  await fetchItems({
    resolvedItems: [item],
    manifestPath: manifestChild,
    courseMapPath,
    destRoot: childDir,
    downloader: async () => ({ buffer: Buffer.from("ok"), contentType: "text/plain" }),
    vpnFallback: (fn) => fn(),
  });
  assert.ok(loadLedger(manifestChild).base_dir);
  assert.throws(() => assertLedgerBaseDirMatches(loadLedger(manifestChild), parentDir), { code: "BASE_DIR_MISMATCH" });
  assert.throws(() => assertLedgerBaseDirMatches(loadLedger(manifestChild), betaDir), { code: "BASE_DIR_MISMATCH" });
  assert.doesNotThrow(() => assertLedgerBaseDirMatches(loadLedger(manifestChild), linkToChild));

  // 2. parent -> child rejected
  const manifestParent = path.join(dir, "manifest-parent.json");
  await fetchItems({
    resolvedItems: [item],
    manifestPath: manifestParent,
    courseMapPath,
    destRoot: parentDir,
    downloader: async () => ({ buffer: Buffer.from("ok"), contentType: "text/plain" }),
    vpnFallback: (fn) => fn(),
  });
  assert.throws(() => assertLedgerBaseDirMatches(loadLedger(manifestParent), childDir), { code: "BASE_DIR_MISMATCH" });

  // 3. Legacy manifest (no base_dir) migrates on commit, then rejects parent
  const legacyManifest = path.join(dir, "manifest-legacy.json");
  const legacyLedger = loadLedger(legacyManifest);
  const legacyFile = path.join(childDir, "MoodleCourse", "old.txt");
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, "old");
  fs.writeFileSync(
    legacyManifest,
    JSON.stringify({
      version: 1,
      entries: {
        "md:501:000000000001": {
          item_id: "md:501:000000000001",
          artifacts: [{ name: "old.txt", path: legacyFile, size: 3, sha256: "0".repeat(64) }],
        },
      },
    })
  );
  await fetchItems({
    resolvedItems: [{ ...item, item_id: "md:501:e1e1e1e1e1e1" }],
    manifestPath: legacyManifest,
    courseMapPath,
    destRoot: childDir,
    downloader: async () => ({ buffer: Buffer.from("new"), contentType: "text/plain" }),
    vpnFallback: (fn) => fn(),
  });
  assert.ok(loadLedger(legacyManifest).base_dir);
  assert.throws(() => assertLedgerBaseDirMatches(loadLedger(legacyManifest), parentDir), { code: "BASE_DIR_MISMATCH" });
  void legacyLedger;
  void recordFetchedItem;
  void saveLedger;
});

// M9: CLI pipe preserves upstream partial failure and warnings (exit code 2)
test("M9: fetch-items --input - preserves upstream resolve partial flag, warnings, and exit code 2", async (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "drive");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = makeCourseMap(dir, baseDir);
  const manifestPath = path.join(dir, "manifest.json");

  const mock = path.join(dir, "mock-site.mjs");
  fs.writeFileSync(mock, `globalThis.fetch = async url => {
    if (url === "https://courses.example.test/sample-course/") return new Response('<table><tr><th>スライド</th></tr><tr><td><a href="sample.tex">file</a></td></tr></table>');
    if (url === "https://courses.example.test/sample-course/sample.tex") return new Response("hello");
    throw new Error("Unexpected request");
  };`);
  const env = { ...process.env, NODE_OPTIONS: "--import=" + mock };

  const listed = spawnSync(
    process.execPath,
    [CLI_PATH, "list-items", "--source", "site", "--course", "C1023", "--manifest", manifestPath],
    { encoding: "utf8", env }
  );
  assert.equal(listed.status, 0, listed.stderr || listed.stdout);
  const itemId = JSON.parse(listed.stdout).items[0].item_id;

  const resolved = spawnSync(
    process.execPath,
    [
      CLI_PATH, "resolve-items", "--source", "site", "--course", "C1023",
      "--items", `${itemId},site:C1023:deadbeef0000`,
      "--manifest", manifestPath,
    ],
    { encoding: "utf8", env }
  );
  assert.equal(resolved.status, 2, resolved.stdout);

  const fetched = spawnSync(
    process.execPath,
    [
      CLI_PATH, "fetch-items", "--input", "-",
      "--manifest", manifestPath, "--course-map", courseMapPath, "--dest-root", baseDir,
    ],
    { input: resolved.stdout, encoding: "utf8", env }
  );
  assert.equal(fetched.status, 2, fetched.stdout);
  const payload = JSON.parse(fetched.stdout);
  assert.equal(payload.partial, true);
  assert.ok(payload.warnings.some((w) => w.code === "ITEM_NOT_FOUND"));
});

// M10: browser.close() exception must not mask committed result or original error
test("M10: browser.close() error records BROWSER_CLOSE_ERROR warning without losing result or error", async (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "drive");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = makeCourseMap(dir, baseDir);

  let mode = "ok";
  t.mock.method(DedicatedBrowser, "launch", async () => ({
    downloadRequest: {
      get: async () => {
        if (mode === "session") {
          return makeMockResp("https://idp.hosei.ac.jp/openam/UI/Login", 200, { text: "login" });
        }
        if (mode === "partial_fail") {
          mode = "session";
          return makeMockResp("https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/a.txt", 200, {
            text: "ok-bytes",
            headers: { "content-type": "text/plain" },
          });
        }
        return makeMockResp("https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/a.txt", 200, {
          text: "ok-bytes",
          headers: { "content-type": "text/plain" },
        });
      },
    },
    close: async () => {
      throw new Error("cookie write failed");
    },
  }));

  const makeItem = (id) => ({
    item_id: id,
    source: "moodle",
    course_code: "501",
    course_name: "Moodle",
    title: id,
    resolved_type: "single_file",
    artifacts: [{ name: `${id.slice(-4)}.txt`, url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/a.txt", mime_hint: "text/plain" }],
  });

  // 1. All-success + close() error
  mode = "ok";
  const resOk = await fetchItems({
    resolvedItems: [makeItem("md:501:a00000000001")],
    manifestPath: path.join(dir, "m1.json"),
    courseMapPath,
    destRoot: baseDir,
    vpnFallback: (fn) => fn(),
  });
  assert.equal(resOk.ok, true);
  assert.equal(resOk.summary.success, 1);
  assert.ok(resOk.warnings.some((w) => w.code === "BROWSER_CLOSE_ERROR"));

  // 2. Partial-success (session error after 1 committed metadata item) + close() error
  mode = "session";
  const resPartial = await fetchItems({
    resolvedItems: [
      {
        item_id: "md:501:a00000000002",
        source: "moodle",
        course_code: "501",
        course_name: "Moodle",
        title: "External Ref",
        resolved_type: "external_url",
        url: "https://example.org/ref",
        artifacts: [],
        metadata: { external_url: "https://example.org/ref" },
      },
      makeItem("md:501:a00000000003"),
    ],
    manifestPath: path.join(dir, "m2.json"),
    courseMapPath,
    destRoot: baseDir,
    concurrency: 1,
    vpnFallback: (fn) => fn(),
  });
  assert.equal(resPartial.partial, true);
  assert.equal(resPartial.summary.success, 1);
  assert.equal(resPartial.summary.failed, 1);
  assert.ok(resPartial.warnings.some((w) => w.code === "BROWSER_CLOSE_ERROR"));

  // 3. Session expired with 0 committed + close() error -> SessionRequiredError preserved
  mode = "session";
  await assert.rejects(
    fetchItems({
      resolvedItems: [makeItem("md:501:a00000000004")],
      manifestPath: path.join(dir, "m3.json"),
      courseMapPath,
      destRoot: baseDir,
      vpnFallback: (fn) => fn(),
    }),
    SessionRequiredError
  );
});

// M12: CLI boolean flags must handle =false, =true, =1, =0, bare, and reject invalid values
test("M12: CLI boolean flags honor explicit false/true/1/0/bare and reject invalid values", () => {
  const run = (args) =>
    spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8" });

  // Invalid boolean value -> exit 1 INVALID_ARGUMENT
  const badForce = run(["fetch-items", "--input", "-", "--force=maybe"]);
  assert.equal(badForce.status, 1);
  assert.equal(JSON.parse(badForce.stdout).error.code, "INVALID_ARGUMENT");

  const badPretty = run(["auth-status", "--pretty=nope"]);
  assert.equal(badPretty.status, 1);
  assert.equal(JSON.parse(badPretty.stdout).error.code, "INVALID_ARGUMENT");

  // --all=false with no --items must fail INVALID_ARGUMENT (proving it was NOT treated as true)
  for (const flag of ["--all=false", "--all=0"]) {
    const res = run(["resolve-items", "--source", "site", "--course", "C1023", flag]);
    assert.equal(res.status, 1);
    assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  }

  // --force=false / --include-bundles=false accepted without error (reaches missing --input)
  for (const args of [
    ["fetch-items", "--force=false"],
    ["fetch-items", "--force=0"],
    ["fetch-items", "--force=true"],
    ["fetch-items", "--force=1"],
    ["fetch-items", "--force"],
    ["fetch-items", "--include-bundles=false"],
    ["fetch-items", "--include-bundles=true"],
    ["fetch-items", "--include-bundles=0"],
    ["fetch-items", "--include-bundles=1"],
    ["fetch-items", "--include-bundles"],
  ]) {
    const res = run(args);
    assert.equal(res.status, 1);
    assert.match(JSON.parse(res.stdout).error.message, /--input/);
  }
});
