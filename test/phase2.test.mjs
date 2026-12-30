import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  resolveCourseFolder,
  UnmappedCourseError,
  detectMagicMime,
  verifyDownloadedBuffer,
  assertSafeResolveUrl,
  assertSafeDownloadUrl,
  classifyStartIntermediatePage,
  SafetyViolationError,
  loadLedger,
  recordFetchedItem,
  saveLedger,
  isAlreadyFetched,
  buildResolvedItem,
  buildStableItemId,
} from "../src/index.mjs";
import {
  parseContentDispositionFilename,
  parsePhpSerialized,
  resolveWebClassFileDownArtifacts,
} from "../src/layers/resolve.mjs";
import { mapWithConcurrency } from "../src/core/concurrency.mjs";
import { buildChromiumArgs, DEFAULT_VIEWPORT } from "../src/browser/context.mjs";
import { normalizeWebClassRawItems } from "../src/sources/webclass.mjs";
import { normalizeMoodleRawItems } from "../src/sources/moodle.mjs";

const SAMPLE_VALID_PDF = fs.readFileSync(new URL("./fixtures/one-page.pdf", import.meta.url));

test("WebClass resolves a Word attachment instead of its HTML preview and retains direct PDF URLs", async () => {
  const base = "https://lms2025.hosei.ac.jp/webclass";
  const wordLink = base + "/file_down.php?file_name=outline.docx";
  const pdfLink = base + "/file_down.php?file_name=lecture.pdf";
  const directPdf = base + "/data/course/lesson.pdf";
  const requests = [];
  const requestContext = {
    async get(url) {
      requests.push(url);
      return {
        ok: () => true,
        headers: () => ({ "content-type": "text/html; charset=UTF-8" }),
        text: async () => '<a href="/webclass/download.php/outline.docx">Download</a>',
      };
    },
  };

  const artifacts = await resolveWebClassFileDownArtifacts(
    [{ href: wordLink }, { href: pdfLink }],
    [base + "/data/course/preview.html", directPdf],
    { requestContext, title: "授業プリント" }
  );

  assert.deepEqual(requests, [wordLink]);
  assert.deepEqual(artifacts.map(({ name, url }) => [name, url]), [
    ["outline.docx", base + "/download.php/outline.docx"],
    ["lecture.pdf", directPdf],
  ]);
});

test("resolveCourseFolder maps known courses and rejects unknown courses with UNMAPPED_COURSE", () => {
  const wc = resolveCourseFolder(
    {
      source: "webclass",
      course_code: "C1011",
      course_name: "模擬数学１ (2026-秋学期-木3)",
    },
    { courseMapPath: fixtureMapPath }
  );
  assert.equal(wc.folder_name, "模擬数学１");
  assert.ok(wc.dest_dir.endsWith(path.join("Documents", "materials", "模擬数学１")));

  const md = resolveCourseFolder(
    {
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3-2026",
    },
    { courseMapPath: fixtureMapPath }
  );
  assert.equal(md.folder_name, "模擬実習3");
  assert.ok(md.dest_dir.endsWith(path.join("Documents", "materials", "模擬実習3")));

  assert.throws(
    () =>
      resolveCourseFolder(
        {
          source: "moodle",
          course_code: "99999",
          course_name: "未知のテスト科目",
        },
        { courseMapPath: fixtureMapPath }
      ),
    (err) => err instanceof UnmappedCourseError && err.code === "UNMAPPED_COURSE"
  );
});

test("PDF verification counts page dictionaries inside Flate-compressed object streams", () => {
  // Two blank pages generated with qpdf --object-streams=generate.
  const bytes = fs.readFileSync(new URL("./fixtures/compressed-pages.pdf", import.meta.url));
  assert.doesNotMatch(bytes.toString("latin1"), /\/Type\s*\/Page\b/);
  const checked = verifyDownloadedBuffer(bytes, { filename: "compressed-pages.pdf" });
  assert.equal(checked.ok, true);
  assert.equal(checked.pdf_pages, 2);
});

test("verifyDownloadedBuffer detects magic bytes, PDF validity, 0-byte, and HTML error/login pages", () => {
  // Valid PDF
  const okPdf = verifyDownloadedBuffer(SAMPLE_VALID_PDF, {
    filename: "lecture10.pdf",
    mimeHint: "application/pdf",
  });
  assert.equal(okPdf.ok, true);
  assert.equal(okPdf.mime, "application/pdf");
  assert.equal(okPdf.pdf_pages, 1);
  assert.equal(okPdf.sha256.length, 64);

  // Truncated PDF
  const badPdf = verifyDownloadedBuffer(Buffer.from("%PDF-1.4\ntruncated"), {
    filename: "broken.pdf",
    mimeHint: "application/pdf",
  });
  assert.equal(badPdf.ok, false);
  assert.equal(badPdf.code, "CORRUPT_PDF");

  // 0-byte file
  const empty = verifyDownloadedBuffer(Buffer.alloc(0), { filename: "empty.pdf" });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, "EMPTY_FILE");

  // Login HTML masquerading as PDF
  const loginHtml = Buffer.from(
    '<!doctype html><html><head><title>Hoppii ログイン</title></head><body><input type="password"></body></html>'
  );
  const loginCheck = verifyDownloadedBuffer(loginHtml, {
    filename: "lecture.pdf",
    mimeHint: "application/pdf",
  });
  assert.equal(loginCheck.ok, false);
  assert.equal(loginCheck.code, "SESSION_EXPIRED_HTML");

  // Generic HTML masquerading as PDF
  const errHtml = Buffer.from("<!doctype html><html><body>Some unexpected page</body></html>");
  const errCheck = verifyDownloadedBuffer(errHtml, {
    filename: "lecture.pdf",
    mimeHint: "application/pdf",
  });
  assert.equal(errCheck.ok, false);
  assert.equal(errCheck.code, "HTML_ERROR_PAGE");

  // Allowed HTML content page passes when allowHtml: true
  const allowedHtml = verifyDownloadedBuffer(errHtml, {
    filename: "chapter1.html",
    mimeHint: "text/html",
    allowHtml: true,
  });
  assert.equal(allowedHtml.ok, true);
  assert.equal(allowedHtml.mime, "text/html");

  // Jupyter notebook JSON
  const ipynb = Buffer.from(JSON.stringify({ cells: [], metadata: {}, nbformat: 4 }));
  assert.equal(detectMagicMime(ipynb, "03.ipynb"), "application/x-ipynb+json");
});

test("assertSafeResolveUrl and assertSafeDownloadUrl enforce read-only quiz/assign boundaries", () => {
  // Allowed: Moodle quiz/assign info pages (view.php) and WebClass file do_contents.php
  assert.doesNotThrow(() =>
    assertSafeResolveUrl("https://cms.cis.k.hosei.ac.jp/mod/quiz/view.php?id=100", { kindHint: "quiz" })
  );
  assert.doesNotThrow(() =>
    assertSafeResolveUrl("https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=200", { kindHint: "assignment" })
  );
  assert.doesNotThrow(() =>
    assertSafeResolveUrl("https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=abc", { kindHint: "file" })
  );

  // Blocked: WebClass do_contents.php for quiz or assignment
  assert.throws(
    () =>
      assertSafeResolveUrl("https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=abc", {
        kindHint: "quiz",
      }),
    SafetyViolationError
  );
  assert.throws(
    () =>
      assertSafeResolveUrl("https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=abc", {
        kindHint: "assignment",
      }),
    SafetyViolationError
  );

  // Blocked: quiz start/attempt & assign submit
  assert.throws(
    () => assertSafeResolveUrl("https://cms.cis.k.hosei.ac.jp/mod/quiz/startattempt.php?cmid=100"),
    SafetyViolationError
  );
  assert.throws(
    () => assertSafeResolveUrl("https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=200&action=editsubmission"),
    SafetyViolationError
  );
  assert.throws(
    () => assertSafeDownloadUrl("https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=200&action=submit"),
    SafetyViolationError
  );
});

test("parseContentDispositionFilename decodes RFC 5987, quoted, and Latin-1 mojibake UTF-8 filenames", () => {
  assert.equal(
    parseContentDispositionFilename('inline; filename="L10_DataVisualization.pdf"'),
    "L10_DataVisualization.pdf"
  );
  assert.equal(
    parseContentDispositionFilename("attachment; filename*=UTF-8''10%E6%8E%88%E6%A5%AD.pdf"),
    "10授業.pdf"
  );
  const mojibake = Buffer.from("模擬調査１_01.pdf", "utf8").toString("latin1");
  assert.equal(
    parseContentDispositionFilename(`inline; filename="${mojibake}"`),
    "模擬調査１_01.pdf"
  );
});

test("fetchItems saves inline WebClass assignment info without requesting its activity URL", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-inline-info-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const manifestPath = path.join(tmpDir, "manifest.json");
  const item = buildResolvedItem({
    item_id: "wc:C1023:086baffae7af",
    source: "webclass",
    course_code: "C1023",
    title: "logic-10-id-name.pdf",
    resolved_type: "assignment_info",
    artifacts: [{
      name: "logic-10-id-name.pdf_assignment_info.md",
      url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=example",
      mime_hint: "text/markdown",
      kind: "info",
      inline_content: "# logic-10-id-name.pdf\n\n課題情報\n",
    }],
  });
  const result = await fetchItems({
    resolvedItems: JSON.parse(JSON.stringify([item])),
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot: tmpDir,
    downloader: async () => assert.fail("Inline Markdown must not use the downloader"),
  });

  assert.equal(result.results[0].status, "success");
  assert.equal(result.timings_ms.download_ms, 0);
  const [saved] = result.results[0].artifacts;
  assert.equal(saved.mime, "text/markdown");
  assert.equal(fs.readFileSync(saved.path, "utf8"), item.artifacts[0].inline_content);
  assert.equal(isAlreadyFetched(loadLedger(manifestPath), item.item_id), true);
});

test("fetchItems rejects missing or malformed generated info without downloading or recording it", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-missing-info-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const manifestPath = path.join(tmpDir, "manifest.json");
  const artifact = {
    name: "assignment_info.md",
    url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=example",
    mime_hint: "text/markdown",
  };
  const result = await fetchItems({
    resolvedItems: [{
      item_id: "wc:C1023:missing",
      source: "webclass",
      course_code: "C1023",
      resolved_type: "assignment_info",
      artifacts: [artifact],
    }, {
      item_id: "md:501:malformed",
      source: "moodle",
      course_code: "501",
      resolved_type: "assignment_info",
      artifacts: [{ ...artifact, kind: "info", inline_content: { text: "Markdown" } }],
    }],
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot: tmpDir,
    vpnFallback: async () => assert.fail("Generated info must not use VPN"),
  });

  assert.deepEqual(result.results.map(({ status, reason }) => [status, reason]), [
    ["failed", "MISSING_INLINE_CONTENT"],
    ["failed", "MISSING_INLINE_CONTENT"],
  ]);
  assert.equal(result.timings_ms.browser_connect_ms, 0);
  assert.equal(result.timings_ms.download_ms, 0);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test("fetchItems still downloads real attachments alongside generated Moodle assignment info", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-assignment-attachment-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const attachmentUrl = "https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/intro/worksheet.pdf";
  const requested = [];
  const result = await fetchItems({
    resolvedItems: [{
      item_id: "md:501:assignment",
      source: "moodle",
      course_code: "501",
      resolved_type: "assignment_info",
      artifacts: [{
        name: "assignment_info.md",
        url: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=1",
        mime_hint: "text/markdown",
        kind: "info",
        inline_content: "# Assignment\n",
      }, {
        name: "worksheet.pdf",
        url: attachmentUrl,
        mime_hint: "application/pdf",
        kind: "attachment",
      }],
    }],
    manifestPath: path.join(tmpDir, "manifest.json"),
    courseMapPath: fixtureMapPath,
    destRoot: tmpDir,
    downloader: async (url) => {
      requested.push(url);
      return { buffer: SAMPLE_VALID_PDF, contentType: "application/pdf" };
    },
  });

  assert.equal(result.results[0].status, "success");
  assert.equal(result.results[0].artifacts.length, 2);
  assert.deepEqual(requested, [attachmentUrl]);
});

test("fetchItems saves verified files, records manifest.json, and is idempotent (skipped_duplicate) on re-run", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-fetch-test-"));
  const manifestPath = path.join(tmpDir, "manifest.json");
  const destRoot = path.join(tmpDir, "resume");
  fs.mkdirSync(destRoot, { recursive: true });

  let downloadCalls = 0;
  const mockDownloader = async (url) => {
    downloadCalls++;
    if (url.includes("good.pdf")) {
      return { buffer: SAMPLE_VALID_PDF, contentType: "application/pdf", finalUrl: url };
    }
    if (url.includes("broken.pdf")) {
      return { buffer: Buffer.alloc(0), contentType: "application/pdf", finalUrl: url };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const resolved = [
    buildResolvedItem({
      item_id: "wc:C1011:aaa111222333",
      source: "webclass",
      course_code: "C1011",
      course_name: "模擬数学１",
      title: "10授業の要点",
      resolved_type: "single_file",
      artifacts: [
        {
          name: "10授業の要点.pdf",
          url: "https://lms2025.hosei.ac.jp/webclass/data/good.pdf",
          mime_hint: "application/pdf",
        },
      ],
    }),
    buildResolvedItem({
      item_id: "md:9999:unmapped0001",
      source: "moodle",
      course_code: "9999",
      course_name: "未知の科目",
      title: "資料1",
      resolved_type: "single_file",
      artifacts: [
        {
          name: "a.pdf",
          url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/good.pdf",
          mime_hint: "application/pdf",
        },
      ],
    }),
    buildResolvedItem({
      item_id: "md:501:empty0000001",
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3-2026",
      title: "壊れたPDF",
      resolved_type: "single_file",
      artifacts: [
        {
          name: "broken.pdf",
          url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/2/broken.pdf",
          mime_hint: "application/pdf",
        },
      ],
    }),
    buildResolvedItem({
      item_id: "md:501:exturl000001",
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3-2026",
      title: "外部フォーム",
      resolved_type: "external_url",
      artifacts: [],
      metadata: { external_url: "https://docs.google.com/forms/example" },
    }),
  ];

  // First run
  const run1 = await fetchItems({
    resolvedItems: resolved,
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    actor: "test-suite",
    downloader: mockDownloader,
  });

  assert.equal(run1.ok, true);
  assert.equal(run1.summary.success, 2); // good.pdf + external_url metadata
  assert.equal(run1.summary.failed, 2); // UNMAPPED_COURSE + EMPTY_FILE
  assert.equal(run1.summary.skipped_duplicate, 0);
  assert.equal(downloadCalls, 2);

  const byId1 = Object.fromEntries(run1.results.map((r) => [r.item_id, r]));
  assert.equal(byId1["wc:C1011:aaa111222333"].status, "success");
  assert.equal(fs.existsSync(byId1["wc:C1011:aaa111222333"].artifacts[0].path), true);
  assert.equal(byId1["md:9999:unmapped0001"].status, "failed");
  assert.equal(byId1["md:9999:unmapped0001"].reason, "UNMAPPED_COURSE");
  assert.equal(fs.existsSync(path.join(destRoot, "未知の科目")), false);
  assert.equal(byId1["md:501:empty0000001"].status, "failed");
  assert.equal(byId1["md:501:empty0000001"].reason, "EMPTY_FILE");

  // Verify ledger persisted
  const ledger = loadLedger(manifestPath);
  assert.equal(isAlreadyFetched(ledger, "wc:C1011:aaa111222333"), true);
  assert.equal(isAlreadyFetched(ledger, "md:501:empty0000001"), false);
  assert.equal(ledger.entries["wc:C1011:aaa111222333"].actor, "test-suite");

  // Second run of the already-fetched items -> skipped_duplicate, 0 network downloads
  const callsBeforeRun2 = downloadCalls;
  const run2 = await fetchItems({
    resolvedItems: [resolved[0], resolved[3]],
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    actor: "test-suite",
    downloader: mockDownloader,
  });
  assert.equal(run2.summary.skipped_duplicate, 2);
  assert.equal(run2.summary.success, 0);
  assert.equal(downloadCalls, callsBeforeRun2);

  const urlLess = {
    item_id: "md:501:url-less",
    source: "moodle",
    course_code: "501",
    title: "未公開資料",
    artifacts: [],
    requires_human: true,
  };
  const unavailableRun = await fetchItems({
    resolvedItems: [
      buildResolvedItem({ ...urlLess, resolved_type: "unavailable" }),
      buildResolvedItem({ ...urlLess, item_id: "md:501:old-url-less", resolved_type: "external_url" }),
    ],
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    downloader: mockDownloader,
  });
  assert.deepEqual(unavailableRun.results.map((item) => item.reason), ["ITEM_UNAVAILABLE", "ITEM_UNAVAILABLE"]);
  assert.deepEqual(loadLedger(manifestPath).entries, ledger.entries);
  assert.equal(downloadCalls, callsBeforeRun2);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("fetchItems extracts ZIP archives and records extracted files in manifest.json", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-zip-test-"));
  const srcDir = path.join(tmpDir, "src");
  fs.mkdirSync(srcDir);
  fs.writeFileSync(path.join(srcDir, "hello.txt"), "hello zip world\n");
  const zipFile = path.join(tmpDir, "sample.zip");
  execFileSync("zip", ["-j", "-q", zipFile, path.join(srcDir, "hello.txt")]);
  const zipBuf = fs.readFileSync(zipFile);

  const manifestPath = path.join(tmpDir, "manifest.json");
  const destRoot = path.join(tmpDir, "resume");
  fs.mkdirSync(destRoot, { recursive: true });

  const resolved = [
    buildResolvedItem({
      item_id: "md:501:zip000000001",
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3-2026",
      title: "サンプルZIP",
      resolved_type: "zip",
      artifacts: [
        {
          name: "sample.zip",
          url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/99/sample.zip",
          mime_hint: "application/zip",
          extract: true,
        },
      ],
    }),
  ];

  const res = await fetchItems({
    resolvedItems: resolved,
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    actor: "test-suite",
    downloader: async (url) => ({
      buffer: zipBuf,
      contentType: "application/zip",
      finalUrl: url,
    }),
  });

  assert.equal(res.summary.success, 1);
  const art = res.results[0].artifacts[0];
  assert.equal(art.mime, "application/zip");
  assert.equal(art.extracted_files.length, 1);
  assert.equal(art.extracted_files[0].name, "hello.txt");
  assert.equal(fs.existsSync(art.extracted_files[0].path), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("ledger recordFetchedItem and saveLedger persist atomically", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-ledger-test-"));
  const manifestPath = path.join(tmpDir, "nested", "manifest.json");
  const ledger = loadLedger(manifestPath);
  recordFetchedItem(ledger, {
    item_id: "wc:C1011:abcdef012345",
    source: "webclass",
    course_code: "C1011",
    course_name: "模擬数学１",
    title: "テスト資料",
    resolved_type: "single_file",
    artifacts: [{ name: "a.pdf", path: "/tmp/a.pdf", sha256: "00", size: 10, mime: "application/pdf" }],
    actor: "antigravity",
  });
  saveLedger(ledger);

  const reloaded = loadLedger(manifestPath);
  assert.equal(reloaded.exists, true);
  assert.equal(isAlreadyFetched(reloaded, "wc:C1011:abcdef012345"), true);
  assert.equal(reloaded.entries["wc:C1011:abcdef012345"].actor, "antigravity");

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("list_items includes type_label (WebClass) and type (Moodle) without changing item_id", () => {
  const wcUrl = "https://lms2025.hosei.ac.jp/webclass/do_contents.php?reset_status=1&set_contents_id=sample_contents_id_01";
  const expectedWcId = buildStableItemId({
    source: "webclass",
    courseCode: "C1011",
    normalizedUrl: wcUrl,
    title: "サンプル資料01",
    section: "20990101",
    kindHint: "file",
  });

  const wcRes = normalizeWebClassRawItems(
    [
      {
        section: "20990101",
        title: "サンプル資料01",
        href: wcUrl,
        category: "資料",
        availability: "詳細 利用回数 1",
      },
      {
        section: "20990108",
        title: "サンプル課題",
        href: "",
        category: "レポート",
        availability: "",
      },
    ],
    { courseCode: "C1011", courseName: "模擬数学１", ledger: null }
  );
  assert.equal(wcRes.items[0].item_id, expectedWcId);
  assert.equal(wcRes.items[0].type_label, "資料");
  assert.equal(wcRes.items[1].type_label, "レポート");

  const mdUrl = "https://cms.cis.k.hosei.ac.jp/mod/resource/view.php?id=9201";
  const expectedMdId = buildStableItemId({
    source: "moodle",
    courseCode: "501",
    normalizedUrl: mdUrl,
    title: "サンプル資料（スライド）",
    section: "Unit01",
    kindHint: "resource",
  });

  const mdRes = normalizeMoodleRawItems(
    [
      { section: "Unit01", modname: "resource", title: "サンプル資料（スライド）", href: mdUrl, availability: "" },
      { section: "Unit02", modname: "folder", title: "Sample Folder (Unit02)", href: "https://cms.cis.k.hosei.ac.jp/mod/folder/view.php?id=9202", availability: "" },
      { section: "Unit01", modname: "assign", title: "サンプル課題", href: "https://cms.cis.k.hosei.ac.jp/mod/assign/view.php?id=9203", availability: "" },
    ],
    { courseCode: "501", courseName: "模擬実習3-2026", ledger: null }
  );
  assert.equal(mdRes.items[0].item_id, expectedMdId);
  assert.equal(mdRes.items[0].type, "resource");
  assert.equal(mdRes.items[1].type, "folder");
  assert.equal(mdRes.items[2].type, "assign");
});

test("classifyStartIntermediatePage allows only unambiguous learning-content viewing starts", () => {
  const safe = classifyStartIntermediatePage({
    typeLabel: "資料",
    kindHint: "file",
    pageTitle: "資料",
    pageText: "資料 TEDTALK資料 ¤ 利用可能時間 [2026/09/30 12:13〜2027/03/28 16:13] 開始 終了",
    formAction: "https://lms2025.hosei.ac.jp/webclass/show_info.php?set_contents_id=abc",
    pageUrl: "https://lms2025.hosei.ac.jp/webclass/show_info.php?set_contents_id=abc",
  });
  assert.equal(safe.safeToStart, true);
  for (const method of ["get", "dialog"]) {
    assert.equal(classifyStartIntermediatePage({
      typeLabel: "資料", kindHint: "file", pageTitle: "資料", pageText: "資料 開始",
      formAction: "https://lms2025.hosei.ac.jp/webclass/show_info.php?set_contents_id=abc",
      formMethod: method,
    }).safeToStart, false);
  }

  // Quiz / Survey / Report blocked
  const quiz = classifyStartIntermediatePage({
    typeLabel: "テスト",
    kindHint: "quiz",
    pageTitle: "テスト",
    pageText: "テスト 小テスト1 開始 終了",
    formAction: "https://lms2025.hosei.ac.jp/webclass/show_info.php?set_contents_id=xyz",
  });
  assert.equal(quiz.safeToStart, false);

  const survey = classifyStartIntermediatePage({
    typeLabel: "アンケート",
    kindHint: "quiz",
    pageTitle: "アンケート",
    pageText: "アンケート 回答してください 開始",
    formAction: "https://lms2025.hosei.ac.jp/webclass/show_info.php?set_contents_id=xyz",
  });
  assert.equal(survey.safeToStart, false);

  // Timed assessment text even with 資料 label blocked
  const timed = classifyStartIntermediatePage({
    typeLabel: "資料",
    kindHint: "file",
    pageTitle: "資料",
    pageText: "制限時間 30分 受験開始",
    formAction: "https://lms2025.hosei.ac.jp/webclass/show_info.php?set_contents_id=xyz",
  });
  assert.equal(timed.safeToStart, false);

  // Ambiguous page blocked
  const ambiguous = classifyStartIntermediatePage({
    typeLabel: "その他",
    kindHint: "unknown",
    pageTitle: "確認",
    pageText: "開始 終了",
    formAction: "https://lms2025.hosei.ac.jp/webclass/show_info.php?set_contents_id=xyz",
  });
  assert.equal(ambiguous.safeToStart, false);
  assert.match(ambiguous.reason, /AMBIGUOUS_START_PAGE/);
});

test("parsePhpSerialized decodes UTF-8 multi-part WebClass TxtbkSession payload", () => {
  const sample =
    'a:2:{s:7:"content";a:2:{i:1;a:2:{s:2:"H2";s:7:"Word版";s:4:"FILE";s:10:"a/test.pdf";}i:2;a:2:{s:2:"H2";s:6:"PDF版";s:6:"ATTACH";a:2:{s:8:"contents";s:4:"1234";s:9:"file_name";s:11:"資料1.pdf";}}}s:8:"end_page";s:1:"2";}';
  const parsed = parsePhpSerialized(sample);
  assert.equal(parsed.end_page, "2");
  assert.equal(parsed.content["1"].H2, "Word版");
  assert.equal(parsed.content["2"].H2, "PDF版");
  assert.equal(parsed.content["2"].ATTACH.file_name, "資料1.pdf");
});

test("detectMagicMime recognizes m4a audio", () => {
  const fakeM4a = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
  assert.equal(detectMagicMime(fakeM4a, "02_native.m4a"), "audio/mp4");
});

test("mapWithConcurrency preserves order and caps concurrent workers to <= 6", async () => {
  let active = 0;
  let maxActive = 0;
  const input = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const out = await mapWithConcurrency(input, 20, async (n) => {
    active++;
    if (active > maxActive) maxActive = active;
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.ok(maxActive <= 6, `Expected maxActive <= 6, got ${maxActive}`);
});

test("buildChromiumArgs runs headless by default with fixed 1280x800 viewport and headed only when requested", () => {
  const headlessArgs = buildChromiumArgs({ profileDir: "/tmp/p", port: 19222 });
  assert.ok(headlessArgs.includes("--headless=new"));
  assert.ok(headlessArgs.includes(`--window-size=${DEFAULT_VIEWPORT.width},${DEFAULT_VIEWPORT.height}`));

  const headedArgs = buildChromiumArgs({ profileDir: "/tmp/p", port: 19222, headed: true });
  assert.ok(!headedArgs.includes("--headless=new"));
  assert.ok(headedArgs.includes(`--window-size=${DEFAULT_VIEWPORT.width},${DEFAULT_VIEWPORT.height}`));
});
