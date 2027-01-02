// Feature-based test suite: review-round2.test.mjs + review-round3-lms.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { authorizeRequest, createAudit } from "../src/core/safety.mjs";
import { publicResult, redactText } from "../src/core/redact.mjs";
import { auditedOperation, operationAudit } from "../src/core/audit.mjs";
import { dateMentions } from "../src/core/dates.mjs";
import { commitLedgerTransaction } from "../src/core/ledger-commit.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { listWebClassItemsWithPage } from "../src/sources/webclass.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import { readWebClassSubpage, resolveMoodleItem, resolveWebClassFileDownArtifacts, sanitizeFilename, resolveWebClassItem } from "../src/layers/resolve.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import { getDueItems, parseLmsItem } from "../src/layers/due.mjs";
import { compareTasks } from "../src/layers/diff-tasks.mjs";
import { listSiteItems } from "../src/sources/site.mjs";
import { parseMessageListHtml, parseNoticeListHtml, sanitizeWarningMessage } from "../src/sources/hoppii.mjs";
import { listHoppiiItems, getHoppiiItem } from "../src/layers/hoppii.mjs";
import { catalogSearch } from "../src/layers/syllabus-catalog.mjs";
import { parseSyllabus } from "../src/layers/syllabus.mjs";
import { SessionRequiredError } from "../src/index.mjs";
import { courseSnapshotPath } from "../src/core/course-snapshots.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DedicatedBrowser, ReadOnlyPage } from "../src/browser/context.mjs";
import { assertLedgerBaseDirMatches } from "../src/core/config.mjs";
import { hasIncompleteListing, SessionRequiredError as SessionRequiredError$2 } from "../src/core/schema.mjs";
import { verifyDownloadedBuffer } from "../src/core/verify.mjs";
import { normalizeMoodleRawItems, parseMoodleCourseState } from "../src/sources/moodle.mjs";

/* === former review-round2.test.mjs === */
{
const SAMPLE_PDF = fs.readFileSync(new URL("./fixtures/one-page.pdf", import.meta.url));

function makeTmpDir(t, prefix = "uf-r2-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// #1: WebClass landing course mismatch
test("#1 WebClass rejects landing on a different course and preserves update snapshot revision", async (t) => {
  const dir = makeTmpDir(t);
  const snapshotDir = path.join(dir, "snapshots");
  const manifestPath = path.join(dir, "manifest.json");
  const j1 = {
    source: "webclass",
    course_code: "J0001",
    course_name: "科目1 (2026-秋学期)",
    course_url: "https://lms2025.hosei.ac.jp/webclass/course.php/26_J0001_2_portal_aaa/login",
    _live_href: "https://lms2025.hosei.ac.jp/webclass/course.php/26_J0001_2_portal_aaa/login?acs_=111",
  };
  const landings = [
    "https://lms2025.hosei.ac.jp/webclass/course.php/26_J0001_2_portal_aaa/",
    "https://lms2025.hosei.ac.jp/webclass/course.php/26_J0002_2_portal_bbb/",
    "https://lms2025.hosei.ac.jp/webclass/course.php/26_J0001_2_portal_aaa/",
  ];
  let call = 0;

  const makePage = (landedUrl) => ({
    navigate: async () => {},
    waitForCondition: async () => {},
    evaluate: async (fn) => {
      const src = fn.toString();
      if (src.includes("isLoginPage")) {
        return { url: landedUrl, title: "Course", isLoginPage: false };
      }
      return {
        results: [{
          section: "",
          title: landedUrl.includes("J0002") ? "別科目教材" : "正規教材",
          href: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=c1",
          category: "資料",
          availability: "",
          rawText: "教材",
        }],
        pageWarnings: [],
        courseHeading: "Course",
      };
    },
  });

  const ledger = loadLedger(manifestPath);
  const readers = {
    webclass: {
      roster: async () => ({ courses: [j1], warnings: [] }),
      list: async (entry, l) => listWebClassItemsWithPage(makePage(landings[call++]), entry.course_url, l, { fromRoster: entry }),
    },
  };

  const snapFile = courseSnapshotPath(snapshotDir, j1);
  const r1 = await getCourseUpdates(
    { source: "webclass", snapshotDir, manifestPath, courseMapPath: fixtureMapPath },
    { readers, now: () => new Date("2026-12-01T00:00:00.000Z") }
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.coverage[0].status, "baseline_created");
  const snap1 = JSON.parse(fs.readFileSync(snapFile, "utf8"));
  assert.equal(snap1.revision, 1);

  const r2 = await getCourseUpdates(
    { source: "webclass", snapshotDir, manifestPath, courseMapPath: fixtureMapPath },
    { readers, now: () => new Date("2026-12-02T00:00:00.000Z") }
  );
  assert.equal(r2.ok, false);
  assert.equal(r2.coverage[0].error.code, "WEBCLASS_COURSE_MISMATCH");
  const snap2 = JSON.parse(fs.readFileSync(snapFile, "utf8"));
  assert.equal(snap2.revision, 1);

  const r3 = await getCourseUpdates(
    { source: "webclass", snapshotDir, manifestPath, courseMapPath: fixtureMapPath },
    { readers, now: () => new Date("2026-12-03T00:00:00.000Z") }
  );
  assert.equal(r3.ok, true);
  assert.deepEqual(r3.candidates, []);
  const snap3 = JSON.parse(fs.readFileSync(snapFile, "utf8"));
  assert.equal(snap3.revision, 2);

  // Also test year mismatch on same course code and verify acs_ is redacted from error details
  const acsSecret = "SYNTH_ACS_SECRET_999";
  await assert.rejects(
    listWebClassItemsWithPage(
      makePage(`https://lms2025.hosei.ac.jp/webclass/course.php/25_J0001_2_portal_aaa/?acs_=${acsSecret}`),
      j1.course_url,
      ledger,
      { fromRoster: j1 }
    ),
    (err) => {
      assert.equal(err.code, "WEBCLASS_COURSE_MISMATCH");
      assert.doesNotMatch(JSON.stringify(err.toJSON()), new RegExp(acsSecret));
      return true;
    }
  );
});

// #2: WebClass start form alias parameter mismatch
test("#2 WebClass start form validates both set_contents_id and contents_id across action and body", () => {
  const root = "https://lms2025.hosei.ac.jp/webclass/";
  const options = {
    safeStart: () => true,
    materialEntry: root + "do_contents.php?set_contents_id=AAA",
  };

  // Valid matching cases
  const auditOk = createAudit();
  authorizeRequest(auditOk, root + "show_info.php?set_contents_id=AAA", "POST", "next=start", options);
  authorizeRequest(auditOk, root + "show_info.php?set_contents_id=AAA", "POST", "next=start&contents_id=AAA", options);
  authorizeRequest(auditOk, root + "show_info.php?contents_id=AAA", "POST", "next=start", options);
  assert.equal(auditOk.allowed_safe_starts.length, 3);

  // Invalid / mismatched / missing / duplicate cases
  const badCases = [
    // Alias conflict between action and body
    [root + "show_info.php?set_contents_id=AAA", "next=start&contents_id=BBB"],
    // contents_id alone mismatch
    [root + "show_info.php?contents_id=BBB", "next=start"],
    [root + "show_info.php", "next=start&contents_id=BBB"],
    // Missing target ID completely
    [root + "show_info.php", "next=start"],
    // Duplicates
    [root + "show_info.php?set_contents_id=AAA&set_contents_id=AAA", "next=start"],
    [root + "show_info.php?set_contents_id=AAA", "next=start&contents_id=AAA&contents_id=AAA"],
    // Empty id
    [root + "show_info.php?contents_id=", "next=start"],
  ];
  for (const [url, body] of badCases) {
    assert.throws(
      () => authorizeRequest(createAudit(), url, "POST", body, options),
      { code: "SAFETY_VIOLATION" },
      `Expected block for ${url} / ${body}`
    );
  }
});

// #3: Cookie / Set-Cookie header redaction
test("#3 Cookie and Set-Cookie headers with multiple cookies, mixed case, and newlines are fully redacted", async () => {
  const s1 = "SYNTH_COOKIE_ONE_987";
  const s2 = "SYNTH_MOODLE_TWO_654";
  const s3 = "SYNTH_SETCOOKIE_THREE_321";
  const samples = [
    `Request failed: Cookie: foo=${s1}; MoodleSession=${s2}; theme=dark`,
    `request failed:\ncookie: foo=${s1}; bar=${s2}\nset-cookie: sid=${s3}; Path=/; HttpOnly`,
    `Set-Cookie:\n  sid=${s3};\n  MoodleSession=${s2}\r\nContent-Type: text/plain`,
    `HTTP 500\r\nCOOKIE: a=${s1};\r\n b=${s2}\r\nX-Other: ok`,
  ];

  for (const sample of samples) {
    const r = redactText(sample);
    assert.doesNotMatch(r, new RegExp(`${s1}|${s2}|${s3}`));
    assert.equal(redactText(r), r);

    const w = sanitizeWarningMessage(new Error(sample));
    assert.doesNotMatch(w, new RegExp(`${s1}|${s2}|${s3}`));

    const op = auditedOperation(async () => {
      throw new Error(sample);
    });
    await assert.rejects(op(), (err) => {
      assert.doesNotMatch(err.message, new RegExp(`${s1}|${s2}|${s3}`));
      assert.doesNotMatch(JSON.stringify(err.toJSON()), new RegExp(`${s1}|${s2}|${s3}`));
      return true;
    });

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
    assert.doesNotMatch(JSON.stringify(resp), new RegExp(`${s1}|${s2}|${s3}`));

    const pub = publicResult({ message: sample, nested: [sample] });
    assert.doesNotMatch(JSON.stringify(pub), new RegExp(`${s1}|${s2}|${s3}`));
  }
});

// #4: Long filenames & ledger-commit UTF-8 byte validation
test("#4 Long Japanese filenames truncate safely on UTF-8 boundaries and commitLedgerTransaction rejects oversized names without leaving .pending", async (t) => {
  const dir = makeTmpDir(t);
  const destRoot = path.join(dir, "courses");
  fs.mkdirSync(destRoot, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");

  const longJp = "あ".repeat(90) + ".md";
  const safeName = sanitizeFilename(longJp);
  assert.ok(Buffer.byteLength(safeName, "utf8") <= 150);
  assert.ok(safeName.endsWith(".md"));
  assert.ok(!safeName.includes("\ufffd"));

  // Check UTF-8 byte boundary (mixture of ASCII + 3-byte Japanese chars)
  const mixed = "ab" + "漢".repeat(60) + ".pdf";
  const safeMixed = sanitizeFilename(mixed);
  assert.ok(Buffer.byteLength(safeMixed, "utf8") <= 150);
  assert.ok(safeMixed.endsWith(".pdf"));
  assert.ok(Buffer.from(safeMixed, "utf8").toString("utf8") === safeMixed);

  // Direct commitLedgerTransaction rejection of >255 UTF-8 byte filename leaves NO .pending
  const stageFile = path.join(dir, "src.bin");
  fs.writeFileSync(stageFile, Buffer.from("hello"));
  const digest = crypto.createHash("sha256").update("hello").digest("hex");
  const overName = "あ".repeat(90) + ".md";
  const courseDest = path.join(destRoot, "模擬講義入門");
  fs.mkdirSync(courseDest, { recursive: true });
  const badDelta = {
    root: destRoot,
    dest: courseDest,
    updated_at: new Date().toISOString(),
    previous: { "site:C1023:long1": null },
    inputs: { "site:C1023:long1": [stageFile] },
    entries: {
      "site:C1023:long1": {
        item_id: "site:C1023:long1",
        source: "site",
        course_code: "C1023",
        course_name: "模擬講義入門",
        title: "long",
        resolved_type: "single_file",
        artifacts: [{ name: overName, requested_name: overName, url: "", path: "", sha256: digest, size: 5, mime: "text/markdown" }],
        fetched_at: new Date().toISOString(),
        actor: "test",
      },
    },
  };
  assert.throws(
    () => commitLedgerTransaction(manifestPath, badDelta),
    (err) =>
      err.code === "LEDGER_COMMIT_ERROR" &&
      err.details?.pending_exists === false &&
      /255 UTF-8 bytes/.test(err.details?.stderr || err.message)
  );
  assert.equal(fs.existsSync(manifestPath + ".pending"), false);
  assert.equal(fs.existsSync(`${manifestPath}.lock`), false);

  // Subsequent unrelated short-filename fetch succeeds cleanly!
  const fetched = await fetchItems({
    resolvedItems: [{
      item_id: "site:C1023:short1",
      source: "site",
      course_code: "C1023",
      course_name: "模擬講義入門",
      title: "short",
      resolved_type: "single_file",
      artifacts: [{ name: "short.pdf", url: "https://courses.example.test/sample-course/short.pdf", mime_hint: "application/pdf" }],
    }],
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    downloader: async () => ({ buffer: SAMPLE_PDF, contentType: "application/pdf", finalUrl: "https://courses.example.test/sample-course/short.pdf" }),
  });
  assert.equal(fetched.ok, true);
  assert.equal(fetched.summary.success, 1);

  // Verify collision with long name stays <= 255 bytes
  const dup = await fetchItems({
    resolvedItems: [
      {
        item_id: "site:C1023:col1",
        source: "site",
        course_code: "C1023",
        course_name: "模擬講義入門",
        title: "c1",
        resolved_type: "single_file",
        artifacts: [{ name: longJp, kind: "info", inline_content: "first content", mime_hint: "text/markdown" }],
      },
      {
        item_id: "site:C1023:col2",
        source: "site",
        course_code: "C1023",
        course_name: "模擬講義入門",
        title: "c2",
        resolved_type: "single_file",
        artifacts: [{ name: longJp, kind: "info", inline_content: "second different content", mime_hint: "text/markdown" }],
      },
    ],
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
  });
  assert.equal(dup.summary.success, 2);
  for (const res of dup.results) {
    assert.ok(Buffer.byteLength(res.artifacts[0].name, "utf8") <= 255);
  }
  assert.notEqual(dup.results[0].artifacts[0].name, dup.results[1].artifacts[0].name);
});

// #5: Concurrent fetch with different base_dir vs same base_dir
test("#5 ledger commit rejects different base_dir under lock and allows concurrent same-base_dir commits", async (t) => {
  const dir = makeTmpDir(t);
  const alpha = path.join(dir, "alpha");
  const beta = path.join(dir, "beta");
  fs.mkdirSync(alpha, { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");

  // Simulate A loading empty ledger for alpha (paused)
  const ledgerA = loadLedger(manifestPath);
  recordFetchedItem(ledgerA, {
    item_id: "wc:C1011:alpha1",
    source: "webclass",
    course_code: "C1011",
    course_name: "模擬数学１",
    title: "alpha",
    resolved_type: "single_file",
    artifacts: [{ name: "a.pdf", url: "", sha256: "a".repeat(64), size: 1, mime: "application/pdf" }],
  });

  // B commits different item under beta
  const stageB = path.join(dir, "b.pdf");
  fs.writeFileSync(stageB, SAMPLE_PDF);
  const digestB = crypto.createHash("sha256").update(SAMPLE_PDF).digest("hex");
  const destBeta = path.join(beta, "模擬講義入門");
  fs.mkdirSync(destBeta, { recursive: true });
  const ledgerB = loadLedger(manifestPath);
  recordFetchedItem(ledgerB, {
    item_id: "site:C1023:beta1",
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "beta",
    resolved_type: "single_file",
    artifacts: [{ name: "b.pdf", url: "", sha256: digestB, size: SAMPLE_PDF.length, mime: "application/pdf" }],
  });
  saveLedger(ledgerB, { root: beta, dest: destBeta, inputs: { "site:C1023:beta1": [stageB] } });

  // A resumes and tries to commit under alpha -> MUST reject with BASE_DIR_MISMATCH
  const stageA = path.join(dir, "a.pdf");
  fs.writeFileSync(stageA, SAMPLE_PDF);
  const destAlpha = path.join(alpha, "模擬数学１");
  fs.mkdirSync(destAlpha, { recursive: true });
  assert.throws(
    () => saveLedger(ledgerA, { root: alpha, dest: destAlpha, inputs: { "wc:C1011:alpha1": [stageA] } }),
    { code: "BASE_DIR_MISMATCH" }
  );
  const afterConflict = loadLedger(manifestPath);
  assert.deepEqual(Object.keys(afterConflict.entries), ["site:C1023:beta1"]);

  // Same-root concurrent commits for two distinct item IDs both succeed
  const ledgerC1 = loadLedger(manifestPath);
  const ledgerC2 = loadLedger(manifestPath);
  const d1 = crypto.createHash("sha256").update("one").digest("hex");
  const d2 = crypto.createHash("sha256").update("two").digest("hex");
  const f1 = path.join(dir, "f1.txt");
  const f2 = path.join(dir, "f2.txt");
  fs.writeFileSync(f1, "one");
  fs.writeFileSync(f2, "two");
  recordFetchedItem(ledgerC1, {
    item_id: "site:C1023:c1",
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "c1",
    resolved_type: "single_file",
    artifacts: [{ name: "f1.txt", url: "", sha256: d1, size: 3, mime: "text/plain" }],
  });
  recordFetchedItem(ledgerC2, {
    item_id: "site:C1023:c2",
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "c2",
    resolved_type: "single_file",
    artifacts: [{ name: "f2.txt", url: "", sha256: d2, size: 3, mime: "text/plain" }],
  });
  saveLedger(ledgerC1, { root: beta, dest: destBeta, inputs: { "site:C1023:c1": [f1] } });
  saveLedger(ledgerC2, { root: beta, dest: destBeta, inputs: { "site:C1023:c2": [f2] } });
  const finalLedger = loadLedger(manifestPath);
  assert.deepEqual(Object.keys(finalLedger.entries).sort(), ["site:C1023:beta1", "site:C1023:c1", "site:C1023:c2"]);
});

// #6: WebClass mixed folder & top-level & nested folder listing (uses real DOM via Playwright)
test("#6 WebClass lists top-level, folder, mixed, and nested items once each with nearest folder heading", async () => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const pwPage = await context.newPage();
    const courseUrl = "https://lms2025.hosei.ac.jp/webclass/course.php/26_J0001_2_portal_aaa/";
    const matched = {
      source: "webclass",
      course_code: "J0001",
      course_name: "テスト科目",
      course_url: courseUrl,
      _live_href: courseUrl,
    };
    const pageAdapter = {
      navigate: async () => {},
      waitForCondition: async () => {},
      evaluate: async (fn) => {
        if (fn.toString().includes("isLoginPage")) {
          return { url: courseUrl, title: "Course", isLoginPage: false };
        }
        return pwPage.evaluate(fn);
      },
    };
    const item = (title, id) =>
      `<div class="cl-contentsList_listGroupItem"><div class="cm-contentsList_contentName"><a href="https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=${id}">${title}</a></div></div>`;

    const cases = [
      {
        name: "top-level only",
        html: `<body>${item("直下A", "a")}${item("直下B", "b")}</body>`,
        expected: [["", "直下A"], ["", "直下B"]],
      },
      {
        name: "folder only",
        html: `<body><section class="panel"><h2 class="panel-heading">第1回</h2>${item("教材1", "f1")}</section></body>`,
        expected: [["第1回", "教材1"]],
      },
      {
        name: "mixed top-level and folder",
        html: `<body>${item("直下1", "t1")}<section class="panel"><h2 class="panel-heading">第2回</h2>${item("フォルダ1", "f1")}</section>${item("直下2", "t2")}</body>`,
        expected: [["", "直下1"], ["第2回", "フォルダ1"], ["", "直下2"]],
      },
      {
        name: "nested folders",
        html: `<body><section class="panel"><h2 class="panel-heading">親フォルダ</h2><div class="cl-contentsList_folder"><h3 class="cl-contentsList_folderTitle">子フォルダ</h3>${item("子教材", "n1")}</div>${item("親教材", "n2")}</section></body>`,
        expected: [["子フォルダ", "子教材"], ["親フォルダ", "親教材"]],
      },
    ];

    for (const c of cases) {
      await pwPage.setContent(c.html);
      const listed = await listWebClassItemsWithPage(pageAdapter, courseUrl, { entries: {} }, { fromRoster: matched });
      assert.deepEqual(
        listed.items.map((x) => [x.section, x.title]),
        c.expected,
        `Case: ${c.name}`
      );
      assert.equal(new Set(listed.items.map((x) => x.item_id)).size, listed.items.length, `No duplicates in ${c.name}`);
    }
    await context.close();
  } finally {
    await browser.close();
  }
});

// #7: WebClass reversed same-extension attachments do not swap
test("#7 WebClass does not position-pair multiple attachments with the same extension", async () => {
  const base = "https://lms2025.hosei.ac.jp/webclass";
  const linkA = base + "/file_down.php?file_name=A.pdf";
  const linkB = base + "/file_down.php?file_name=B.pdf";
  const directB = base + "/data/course/B.pdf";
  const directA = base + "/data/course/A.pdf";
  const requested = [];
  const requestContext = {
    async get(url) {
      requested.push(url);
      const name = new URL(url).searchParams.get("file_name");
      return {
        ok: () => true,
        headers: () => ({ "content-type": "text/html; charset=UTF-8" }),
        text: async () => `<a href="/webclass/download.php/${name}">Download</a>`,
        dispose: async () => {},
      };
    },
  };

  const artifacts = await resolveWebClassFileDownArtifacts(
    [{ href: linkA }, { href: linkB }],
    [directB, directA],
    { requestContext, title: "逆順PDF" }
  );
  assert.deepEqual(requested, [linkA, linkB]);
  assert.deepEqual(
    artifacts.map(({ name, url }) => [name, url]),
    [
      ["A.pdf", base + "/download.php/A.pdf"],
      ["B.pdf", base + "/download.php/B.pdf"],
    ]
  );
});

// #8: Redirect to different chapter/page within same activity rejected
test("#8 Rejects redirects to a different chapter/page or dropped explicit id while allowing defaults and session token changes", async () => {
  const moodleUrl = "https://cms.cis.k.hosei.ac.jp/mod/book/view.php?id=1&chapterid=7";
  const makeResp = (finalUrl, html = '<div id="region-main"><p>content</p></div>') => ({
    url: () => finalUrl,
    status: () => 200,
    text: async () => html,
    dispose: async () => {},
  });
  const page = {
    evaluate: async () => ({ hasMain: true, html: "<p>content</p>", heading: "h", attachments: [], nextUrl: "" }),
  };

  // Different chapterid rejected
  await assert.rejects(
    resolveMoodleItem({
      item: { item_id: "md:1:a", source: "moodle", course_code: "1", course_name: "C", title: "Book", kind_hint: "content", url: moodleUrl },
      requestContext: { get: async () => makeResp("https://cms.cis.k.hosei.ac.jp/mod/book/view.php?id=1&chapterid=8") },
      page,
    }),
    { code: "MOODLE_ACTIVITY_MISMATCH" }
  );

  // Dropped explicit chapterid rejected
  await assert.rejects(
    resolveMoodleItem({
      item: { item_id: "md:1:a", source: "moodle", course_code: "1", course_name: "C", title: "Book", kind_hint: "content", url: moodleUrl },
      requestContext: { get: async () => makeResp("https://cms.cis.k.hosei.ac.jp/mod/book/view.php?id=1") },
      page,
    }),
    { code: "MOODLE_ACTIVITY_MISMATCH" }
  );

  // Initial request without chapterid redirecting to default chapterid=7 allowed
  const okDefault = await resolveMoodleItem({
    item: { item_id: "md:1:a", source: "moodle", course_code: "1", course_name: "C", title: "Book", kind_hint: "content", url: "https://cms.cis.k.hosei.ac.jp/mod/book/view.php?id=1" },
    requestContext: { get: async () => makeResp("https://cms.cis.k.hosei.ac.jp/mod/book/view.php?id=1&chapterid=7") },
    page,
  });
  assert.equal(okDefault.resolved_type, "html_content");

  // WebClass subpage: page=2 -> page=1 rejected, acs_ change allowed
  const wcSub = "https://lms2025.hosei.ac.jp/webclass/txtbk_show_text.php?set_contents_id=c1&page=2&acs_=old";
  await assert.rejects(
    readWebClassSubpage(
      { get: async () => makeResp("https://lms2025.hosei.ac.jp/webclass/txtbk_show_text.php?set_contents_id=c1&page=1&acs_=old", "<p>教材</p>") },
      wcSub
    ),
    { code: "WEBCLASS_SUBPAGE_UNAVAILABLE" }
  );
  const okSub = await readWebClassSubpage(
    { get: async () => makeResp("https://lms2025.hosei.ac.jp/webclass/txtbk_show_text.php?set_contents_id=c1&page=2&acs_=new", "<p>教材</p>") },
    wcSub
  );
  assert.equal(okSub.plainText, "教材");
});

// #9: Moodle empty HTML page rejected, image-only allowed
test("#9 Moodle rejects missing or empty #region-main content and accepts image-only materials", async () => {
  const item = {
    item_id: "md:1:p1",
    source: "moodle",
    course_code: "1",
    course_name: "C",
    title: "Page",
    kind_hint: "content",
    url: "https://cms.cis.k.hosei.ac.jp/mod/page/view.php?id=10",
  };
  const requestContext = {
    get: async () => ({
      url: () => item.url,
      status: () => 200,
      text: async () => "<html><body></body></html>",
      dispose: async () => {},
    }),
  };

  for (const mockData of [
    { hasMain: false, html: "", heading: "", attachments: [], nextUrl: "" },
    { hasMain: true, html: "   <script>alert(1)</script>  ", heading: "", attachments: [], nextUrl: "" },
  ]) {
    await assert.rejects(
      resolveMoodleItem({ item, requestContext, page: { evaluate: async () => mockData } }),
      { code: "MOODLE_CONTENT_EMPTY" }
    );
  }

  const imageOnly = await resolveMoodleItem({
    item,
    requestContext,
    page: {
      evaluate: async () => ({
        hasMain: true,
        html: '<p><img src="https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/diagram.png" alt="fig"></p>',
        heading: "",
        attachments: [],
        nextUrl: "",
      }),
    },
  });
  assert.equal(imageOnly.resolved_type, "html_content");
  assert.equal(imageOnly.artifacts.length, 1);
});

// #10: Course site 1-digit month/day and invalid date warnings
test("#10 Course site accepts 1-digit month/day deadlines and reports invalid dates as incomplete", async (t) => {
  const dir = makeTmpDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  const html = `
    <table>
      <tr><th>回 / No.</th><th>テーマ</th><th>内容</th><th>スライド</th><th>提出期限</th></tr>
      <tr><td>1 (2026/4/7)</td><td>初回</td><td>説明</td><td><a href="01.pdf">pdf</a></td><td>2026/4/14 23:59</td></tr>
      <tr><td>2 (2026/04/14)</td><td>2回目</td><td>説明</td><td><a href="02.pdf">pdf</a></td><td>2026/04/21 23:59</td></tr>
      <tr><td>3 (2026/2/30)</td><td>無効日付</td><td>説明</td><td><a href="03.pdf">pdf</a></td><td>2026/5/1 23:59</td></tr>
    </table>
  `;
  t.mock.method(globalThis, "fetch", async () => new Response(html));

  const listed = await listSiteItems("C1023", loadLedger(manifestPath), { courseMapPath: fixtureMapPath });
  assert.equal(listed.scheduleRows.length, 3);
  assert.equal(listed.scheduleRows[0].date, "2026-04-07");
  assert.equal(listed.scheduleRows[1].date, "2026-04-14");
  assert.equal(listed.scheduleRows[2].date, null);
  assert.ok(listed.warnings.some((w) => w.code === "SITE_SCHEDULE_DEADLINE_PARSE_ERROR"));

  const due = await getDueItems({
    source: "site",
    manifestPath,
    courseMapPath: fixtureMapPath,
    include_body: false,
  });
  assert.equal(due.coverage[0].complete, false);
  assert.ok(due.warnings.some((w) => w.code === "SITE_SCHEDULE_DEADLINE_PARSE_ERROR"));
  assert.equal(due.by_course.C1023.length, 3);
  assert.equal(due.by_course.C1023[0].due_at, "2026-04-14T23:59:00+09:00");
  assert.equal(due.by_course.C1023[1].due_at, "2026-04-21T23:59:00+09:00");
  assert.equal(due.by_course.C1023[2].due_at, "2026-05-01T23:59:00+09:00");

  const diff = compareTasks(
    { tasks: due.by_course.C1023, coverage: due.coverage, warnings: due.warnings },
    [],
    []
  );
  assert.equal(diff.unregistered.length, 3);
});

// #11: Numeric date AM/PM handling and contradiction rejection
test("#11 Numeric date AM/PM is parsed properly and contradictory meridians are never confirmed", () => {
  assert.deepEqual(dateMentions("2026/12/27 11:59 PM").map((x) => x.due_at), ["2026-12-27T23:59:00+09:00"]);
  assert.deepEqual(dateMentions("2026/12/27 12:00 AM").map((x) => x.due_at), ["2026-12-27T00:00:00+09:00"]);
  assert.deepEqual(dateMentions("2026/12/27 12:00 PM").map((x) => x.due_at), ["2026-12-27T12:00:00+09:00"]);
  assert.deepEqual(dateMentions("2026/12/27 11:59p.m.").map((x) => x.due_at), ["2026-12-27T23:59:00+09:00"]);
  assert.deepEqual(dateMentions("2026/12/27 午前 10:00").map((x) => x.due_at), ["2026-12-27T10:00:00+09:00"]);
  assert.deepEqual(dateMentions("2026/12/27 午後 11:59").map((x) => x.due_at), ["2026-12-27T23:59:00+09:00"]);

  // Contradictions
  assert.deepEqual(dateMentions("2026/12/27 13:00 PM"), []);
  assert.deepEqual(dateMentions("2026/12/27 午前 10:00 PM"), []);
  assert.deepEqual(dateMentions("2026/12/27 午後 10:00 AM"), []);

  // In parseLmsItem, contradictory official deadline stays unconfirmed (due: null) and flagged uncertain
  const parsed = parseLmsItem(
    {
      item_id: "wc:J0001:x",
      source: "webclass",
      kind_hint: "assignment",
      type_label: "レポート",
      title: "レポート1",
      section: "",
      availability: "提出期限: 2026/12/27 13:00 PM",
      url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=x",
    },
    {
      item_id: "wc:J0001:x",
      source: "webclass",
      course_code: "J0001",
      canonical_course_code: "J0001",
      course_name: "C (2026-秋学期)",
      course_url: "https://lms2025.hosei.ac.jp/webclass/course.php/26_J0001_2_portal_a/login",
      section: "",
      title: "レポート1",
      kind: "assignment",
      url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=x",
      item_url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=x",
    },
    null,
    { entries: {} },
    [],
    false
  );
  assert.equal(parsed.due, null);
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0].due_at, null);
  assert.equal(parsed.candidates[0].verify, true);
});

// #12: Hoppii unread 0 vs empty list
test("#12 Hoppii rejects unread-zero partial counts as empty list and prevents caching or false ITEM_NOT_FOUND", async (t) => {
  const dir = makeTmpDir(t);
  // Valid empty
  assert.deepEqual(parseMessageListHtml("<div>メッセージはありません</div>").warnings, []);
  assert.deepEqual(parseMessageListHtml("<div>合計 0件</div>").warnings, []);
  assert.deepEqual(parseNoticeListHtml("<div>お知らせはありません</div>").warnings, []);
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

  // Unread 0 with non-zero total or standalone unread 0 MUST be unrecognized
  for (const html of [
    "<div>未読 0 件 / 受信 12 件</div>",
    "<div>全 8 件（未読 0 件）</div>",
    "<div>未読 0 件</div>",
    "<div></div>",
  ]) {
    assert.equal(parseMessageListHtml(html).warnings[0]?.code, "HOPPII_MESSAGE_LIST_UNRECOGNIZED", html);
    assert.equal(parseNoticeListHtml(html).warnings[0]?.code, "HOPPII_BULLETIN_LIST_UNRECOGNIZED", html);
  }

  // getHoppiiItem throws ITEM_LOOKUP_INCOMPLETE instead of ITEM_NOT_FOUND
  const cacheDir = path.join(dir, "cache");
  const accountIdentity = { configured: true, backend: "keychain", username: "u1" };
  let calls = 0;
  const fakeBrowser = {
    close: async () => {},
    withPage: async (fn) => fn({}),
  };
  await assert.rejects(
    getHoppiiItem(
      { item_id: "hoppii:msg:12345", folder: "inbox", range: "all" },
      {
        cacheDir,
        accountIdentity,
        launchBrowser: async () => fakeBrowser,
        fetchMessages: async () => {
          calls++;
          return {
            items: [],
            complete: false,
            warnings: [{ code: "HOPPII_MESSAGE_LIST_UNRECOGNIZED", source: "messages", message: "bad html" }],
          };
        },
      }
    ),
    { code: "ITEM_LOOKUP_INCOMPLETE" }
  );
  // Should not have cached the unrecognized list
  const listed = await listHoppiiItems(
    { source: "messages", folder: "inbox", range: "all" },
    {
      cacheDir,
      accountIdentity,
      launchBrowser: async () => fakeBrowser,
      fetchMessages: async () => {
        calls++;
        return { items: [], complete: false, warnings: [{ code: "HOPPII_MESSAGE_LIST_UNRECOGNIZED", source: "messages", message: "bad html" }] };
      },
    }
  );
  assert.equal(calls, 2);
  assert.equal(listed.coverage[0].status, "partial");
});

// #13: Syllabus duplicate rows & conflicting detail fields
test("#13 Syllabus rejects duplicate catalog rows, total mismatch, and conflicting detail fields in either order", async (t) => {
  const rowHtml = (name) =>
    `<li class="jp"><a href="preview.php?no_id=1001&amp;gakubueng=cis&amp;nendo=2026"><div class="subjectTitle"><span class="jp">${name}</span></div><div class="subjectListSummary"><p><span class="item jp">授業コード</span>：C1023</p><p><span class="item jp">開講時期</span>：秋学期</p></div></a></li>`;

  const dir = makeTmpDir(t);
  let fetchCalls = 0;
  let currentHtml = "";
  t.mock.method(globalThis, "fetch", async () => {
    fetchCalls++;
    return new Response(currentHtml);
  });
  // Duplicate ID with same code and term -> failed_rows > 0
  currentHtml = `<h2><span class="jp">検索結果 (2件)</span></h2><ul>${rowHtml("A")}${rowHtml("A")}</ul>`;
  const dup = await catalogSearch({ year: 2026, code: "C1023", cacheDir: path.join(dir, "dup") });
  assert.ok(dup.failed_rows >= 2);
  assert.equal(dup.parse_error !== undefined || dup.rows.length === 0, true);

  // links.length > total -> parse_error
  currentHtml = `<h2><span class="jp">検索結果 (1件)</span></h2><ul>${rowHtml("A")}${rowHtml("B")}</ul>`;
  const over = await catalogSearch({ year: 2026, code: "C1023", cacheDir: path.join(dir, "over") });
  assert.ok(over.parse_error);
  assert.equal(over.parse_error, "Inconsistent syllabus result count.");
  assert.equal(fetchCalls, 2);

  // Conflicting year/code in BOTH orders (wrong->right, right->wrong)
  const tableHtml = (pairs) =>
    `<table>${pairs.map(([k, v]) => `<tr><td><span class="jp">${k}</span></td><td>${v}</td></tr>`).join("")}</table>`;

  for (const pairs of [
    [["年度", "2025"], ["年度", "2026"], ["授業コード", "C1023"], ["開講時期", "秋学期"], ["教室名称", "W201"]],
    [["年度", "2026"], ["年度", "2025"], ["授業コード", "C1023"], ["開講時期", "秋学期"], ["教室名称", "W201"]],
    [["年度", "2026"], ["授業コード", "J0001"], ["授業コード", "C1023"], ["開講時期", "秋学期"], ["教室名称", "W201"]],
    [["年度", "2026"], ["授業コード", "C1023"], ["授業コード", "J0001"], ["開講時期", "秋学期"], ["教室名称", "W201"]],
  ]) {
    assert.throws(
      () => parseSyllabus(tableHtml(pairs), { year: 2026, code: "C1023", term: "fall" }),
      /Conflicting duplicate values/
    );
  }
});

// #14: Moodle incomplete roster in getCourseUpdates
test("#14 getCourseUpdates propagates MOODLE_AJAX_COURSE_LIST_FALLBACK as partial and distinguishes missing courses", async (t) => {
  const dir = makeTmpDir(t);
  const snapshotDir = path.join(dir, "snapshots");
  const manifestPath = path.join(dir, "manifest.json");
  const course = { source: "moodle", course_code: "501", course_name: "PG3-2026", course_url: "https://cms.cis.k.hosei.ac.jp/course/view.php?id=501" };

  const normal = await getCourseUpdates(
    { source: "moodle", snapshotDir, manifestPath, courseMapPath: fixtureMapPath },
    {
      readers: {
        moodle: {
          roster: async () => ({ courses: [course], warnings: [] }),
          list: async () => ({ items: [{ item_id: "md:501:a", title: "x", url: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=1", kind_hint: "file" }], warnings: [] }),
        },
      },
    }
  );
  assert.equal(normal.ok, true);
  assert.equal(normal.partial, false);
  assert.equal(normal.coverage[0].roster_incomplete, undefined);

  const fallback = await getCourseUpdates(
    { source: "moodle", snapshotDir, manifestPath, courseMapPath: fixtureMapPath },
    {
      readers: {
        moodle: {
          roster: async () => ({
            courses: [course],
            warnings: [{ code: "MOODLE_AJAX_COURSE_LIST_FALLBACK", message: "fallback" }],
          }),
          list: async () => ({ items: [{ item_id: "md:501:a", title: "x", url: "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=1", kind_hint: "file" }], warnings: [] }),
        },
      },
    }
  );
  assert.equal(fallback.ok, true);
  assert.equal(fallback.partial, true);
  assert.equal(fallback.coverage[0].roster_incomplete, true);

  const miss = await getCourseUpdates(
    { source: "moodle", course: "999", snapshotDir, manifestPath, courseMapPath: fixtureMapPath },
    {
      readers: {
        moodle: {
          roster: async () => ({
            courses: [course],
            warnings: [{ code: "MOODLE_AJAX_COURSE_LIST_FALLBACK", message: "fallback" }],
          }),
          list: async () => ({ items: [], warnings: [] }),
        },
      },
    }
  );
  assert.equal(miss.ok, false);
  assert.equal(miss.partial, false);
  assert.equal(miss.coverage[0].error.code, "ROSTER_INCOMPLETE");

  const allFailedFallback = await getCourseUpdates(
    { source: "moodle", snapshotDir, manifestPath, courseMapPath: fixtureMapPath },
    {
      readers: {
        moodle: {
          roster: async () => ({
            courses: [course],
            warnings: [{ code: "MOODLE_AJAX_COURSE_LIST_FALLBACK", message: "fallback" }],
          }),
          list: async () => {
            throw Object.assign(new Error("course read failed"), { code: "HTTP_ERROR" });
          },
        },
      },
    }
  );
  assert.equal(allFailedFallback.ok, false);
  assert.equal(allFailedFallback.partial, false);
  assert.equal(allFailedFallback.coverage[0].status, "failed");
  assert.equal(allFailedFallback.coverage[0].roster_incomplete, true);
});

// #15: fetchItems session expiration preserves already-committed metadata item
test("#15 fetchItems preserves already-committed metadata result when a later download hits SessionRequiredError", async (t) => {
  const dir = makeTmpDir(t);
  const destRoot = path.join(dir, "courses");
  fs.mkdirSync(destRoot, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");

  const resolvedItems = [
    {
      item_id: "wc:C1011:meta1",
      source: "webclass",
      course_code: "C1011",
      course_name: "模擬数学１",
      title: "外部動画",
      resolved_type: "external_url",
      url: "https://example.org/video",
      artifacts: [],
      metadata: { external_url: "https://example.org/video" },
    },
    {
      item_id: "wc:C1011:dl1",
      source: "webclass",
      course_code: "C1011",
      course_name: "模擬数学１",
      title: "講義PDF",
      resolved_type: "single_file",
      artifacts: [{ name: "lecture.pdf", url: "https://lms2025.hosei.ac.jp/webclass/download.php/lecture.pdf", mime_hint: "application/pdf" }],
    },
  ];

  const first = await fetchItems({
    resolvedItems,
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    downloader: async () => {
      throw new SessionRequiredError("webclass", "Session expired");
    },
  });
  assert.equal(first.ok, true);
  assert.equal(first.partial, true);
  assert.deepEqual(first.summary, { success: 1, skipped_duplicate: 0, failed: 1 });
  assert.equal(first.results[0].status, "success");
  assert.equal(first.results[1].status, "failed");
  assert.equal(first.results[1].reason, "SESSION_REQUIRED");
  assert.ok(first.warnings.some((w) => w.code === "SESSION_REQUIRED"));

  // Ledger matches returned result
  const ledger = loadLedger(manifestPath);
  assert.deepEqual(Object.keys(ledger.entries), ["wc:C1011:meta1"]);

  // Retry after re-login: meta1 is skipped_duplicate, dl1 succeeds
  const retry = await fetchItems({
    resolvedItems,
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    downloader: async () => ({
      buffer: SAMPLE_PDF,
      contentType: "application/pdf",
      finalUrl: "https://lms2025.hosei.ac.jp/webclass/download.php/lecture.pdf",
    }),
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.partial, false);
  assert.deepEqual(retry.summary, { success: 1, skipped_duplicate: 1, failed: 0 });
  assert.equal(retry.results[0].status, "skipped_duplicate");
  assert.equal(retry.results[1].status, "success");

  // Single failing download with nothing committed still throws SessionRequiredError
  const emptyManifest = path.join(dir, "empty-manifest.json");
  await assert.rejects(
    fetchItems({
      resolvedItems: [resolvedItems[1]],
      manifestPath: emptyManifest,
      courseMapPath: fixtureMapPath,
      destRoot,
      downloader: async () => {
        throw new SessionRequiredError("webclass", "Session expired");
      },
    }),
    { code: "SESSION_REQUIRED" }
  );
});
}

/* === former review-round3-lms.test.mjs === */
{
  const SessionRequiredError = SessionRequiredError$2;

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
}
