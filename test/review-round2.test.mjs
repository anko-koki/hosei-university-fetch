import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { authorizeRequest, createAudit } from "../src/core/safety.mjs";
import { publicResult, redactText } from "../src/core/redact.mjs";
import { auditedOperation } from "../src/core/audit.mjs";
import { dateMentions } from "../src/core/dates.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { listWebClassItemsWithPage } from "../src/sources/webclass.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import {
  readWebClassSubpage,
  resolveMoodleItem,
  resolveWebClassFileDownArtifacts,
  sanitizeFilename,
} from "../src/layers/resolve.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import { getDueItems } from "../src/layers/due.mjs";
import { parseLmsItem } from "../src/layers/due.mjs";
import { compareTasks } from "../src/layers/diff-tasks.mjs";
import { listSiteItems } from "../src/sources/site.mjs";
import {
  parseMessageListHtml,
  parseNoticeListHtml,
  sanitizeWarningMessage,
} from "../src/sources/hoppii.mjs";
import { listHoppiiItems, getHoppiiItem } from "../src/layers/hoppii.mjs";
import { catalogSearch } from "../src/layers/syllabus-catalog.mjs";
import { parseSyllabus } from "../src/layers/syllabus.mjs";
import { SessionRequiredError } from "../src/index.mjs";
import { courseSnapshotPath } from "../src/core/course-snapshots.mjs";

const COMMIT_LEDGER_PY = fileURLToPath(new URL("../scripts/commit-ledger.py", import.meta.url));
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

// #4: Long filenames & commit-ledger UTF-8 byte validation
test("#4 Long Japanese filenames truncate safely on UTF-8 boundaries and commit-ledger rejects oversized names without leaving .pending", async (t) => {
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

  // Direct commit-ledger.py rejection of >255 UTF-8 byte filename leaves NO .pending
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
    () => childProcess.execFileSync("/usr/bin/python3", [COMMIT_LEDGER_PY, manifestPath], {
      input: JSON.stringify(badDelta),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }),
    (err) => err.status !== 0 && /255 UTF-8 bytes/.test(err.stderr)
  );
  assert.equal(fs.existsSync(manifestPath + ".pending"), false);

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
test("#5 commit-ledger rejects different base_dir under lock and allows concurrent same-base_dir commits", async (t) => {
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
