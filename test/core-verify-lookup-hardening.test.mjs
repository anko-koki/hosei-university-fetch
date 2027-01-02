import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  loadLedger,
  recordFetchedItem,
  saveLedger,
  areRecordedArtifactsPresent,
  verifyDownloadedBuffer,
  detectMagicMime,
  inspectZipBuffer,
  buildResolvedItem,
  assertLedgerBaseDirMatches,
  resolveCourseFolder,
} from "../src/index.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import { commitLedgerTransaction } from "../src/core/ledger-commit.mjs";
import { createMcpHandler, MCP_TOOLS } from "../src/mcp/server.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "bin/university-fetch.mjs");
const LOOKUP_URL = new URL("../src/layers/lookup.mjs", import.meta.url).href;
const RESOLVE_URL = new URL("../src/layers/resolve.mjs", import.meta.url).href;
const FETCH_URL = new URL("../src/layers/fetch.mjs", import.meta.url).href;

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function mkTmp(t, prefix = "uf-r4-w2-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeZipBuffer(entries) {
  const py = [
    "import base64, io, json, sys, zipfile",
    "entries = json.loads(sys.argv[1])",
    "buf = io.BytesIO()",
    "with zipfile.ZipFile(buf, 'w', compression=zipfile.ZIP_DEFLATED) as zf:",
    "    for name, content in entries.items():",
    "        zf.writestr(name, content)",
    "sys.stdout.write(base64.b64encode(buf.getvalue()).decode('ascii'))",
  ].join("\n");
  const out = execFileSync("/usr/bin/python3", ["-c", py, JSON.stringify(entries)], {
    encoding: "utf8",
  });
  return Buffer.from(out, "base64");
}

function makeTestCourseMap(dir, baseDir, extraCourses = []) {
  const filePath = path.join(dir, "course-folders.json");
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      courses: [
        { folder: "模擬実習3", keys: ["moodle:501"], names: ["模擬実習3-2026"] },
        { folder: "模擬数学１", keys: ["webclass:C1011"], names: ["模擬数学１"] },
        ...extraCourses,
      ],
    })
  );
  return filePath;
}

function makeDeepMember(targetLen) {
  assert.ok(
    Number.isInteger(targetLen) && targetLen >= 1,
    `targetLen must be an integer >= 1, got ${targetLen}`
  );
  const segments = [];
  let remaining = targetLen;
  while (remaining > 0) {
    const separator = segments.length > 0 ? 1 : 0;
    const avail = remaining - separator;
    let take = Math.min(180, avail);
    // If another segment would be needed and only 1 byte would remain (just a slash),
    // borrow 1 byte from this segment so the next segment has at least 1 character + slash.
    if (avail - take === 1) take -= 1;
    assert.ok(take > 0 && take <= 180, `segment length ${take} invalid for targetLen ${targetLen}`);
    segments.push("a".repeat(take));
    remaining -= separator + take;
  }
  const member = segments.join("/");
  assert.equal(Buffer.byteLength(member), targetLen);
  return { member, segments };
}

// ---------------------------------------------------------------------------
// H5: ZIP extraction total path length > PATH_MAX must not leave .pending
// ---------------------------------------------------------------------------
test("H5: deep ZIP exceeding safe PATH_MAX fails without leaving .pending and next fetch succeeds", async (t) => {
  const dir = mkTmp(t);
  // Make baseDir deeper than the temporary staging directory so extraction succeeds
  // while the final destination exceeds the platform-specific safe path limit.
  const baseDir = path.join(dir, "b".repeat(200), "c".repeat(200), "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");
  const courseMapPath = makeTestCourseMap(dir, baseDir);

  const pathMax = Number(
    execFileSync("/usr/bin/python3", [
      "-c",
      "import os, sys; print(os.pathconf(sys.argv[1], 'PC_PATH_MAX'))",
      dir,
    ], { encoding: "utf8" }).trim()
  );
  const safeLimit = pathMax > 64 ? Math.min(4000, pathMax - 64) : Math.max(1, pathMax - 1);
  const stagingPrefix = path.join(
    os.tmpdir(),
    "uf-fetch-123456",
    "00000000-0000-0000-0000-000000000000-members"
  );
  const finalPrefix = path.join(baseDir, "模擬実習3", "deep");
  const deepMemberBytes = pathMax + 8 - Buffer.byteLength(finalPrefix) - 1;
  assert.ok(deepMemberBytes > 0);
  const { member: deepMember, segments } = makeDeepMember(deepMemberBytes);
  const deepZip = makeZipBuffer({ [deepMember]: "too deep for PATH_MAX\n" });

  // Verify each component is <255 bytes, staging fits below the safe path limit,
  // and the final path exceeds PATH_MAX at the final destination.
  assert.ok(segments.every((s) => Buffer.byteLength(s) < 255));
  const stagingBytes = Buffer.byteLength(path.join(stagingPrefix, deepMember));
  const finalBytes = Buffer.byteLength(path.join(finalPrefix, deepMember));
  assert.ok(stagingBytes < safeLimit, `staging path ${stagingBytes} must stay below safe limit ${safeLimit}`);
  assert.ok(stagingBytes < pathMax - 32, `staging path ${stagingBytes} must stay below PATH_MAX ${pathMax}`);
  assert.ok(finalBytes > pathMax, `final path ${finalBytes} must exceed PATH_MAX ${pathMax}`);
  assert.ok(finalBytes > safeLimit, `final path ${finalBytes} must exceed safe limit ${safeLimit}`);

  const deepItem = buildResolvedItem({
    item_id: "md:501:h5deep000001",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "深すぎるZIP",
    resolved_type: "zip",
    artifacts: [
      {
        name: "deep.zip",
        url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/deep.zip",
        mime_hint: "application/zip",
        extract: true,
      },
    ],
  });

  await assert.rejects(
    fetchItems({
      resolvedItems: [deepItem],
      manifestPath,
      courseMapPath,
      destRoot: baseDir,
      downloader: async () => ({ buffer: deepZip, contentType: "application/zip" }),
    }),
    (err) => err.code === "LEDGER_COMMIT_ERROR" && /path length/i.test(err.details?.stderr || err.message)
  );
  assert.equal(fs.existsSync(manifestPath + ".pending"), false, ".pending must not remain after PATH_MAX rejection");

  // Unrelated normal file fetch immediately afterwards must succeed
  const normalItem = buildResolvedItem({
    item_id: "md:501:h5ok00000002",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "通常資料",
    resolved_type: "single_file",
    artifacts: [
      {
        name: "normal.txt",
        url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/2/normal.txt",
        mime_hint: "text/plain",
      },
    ],
  });
  const okRes = await fetchItems({
    resolvedItems: [normalItem],
    manifestPath,
    courseMapPath,
    destRoot: baseDir,
    downloader: async () => ({ buffer: Buffer.from("hello world"), contentType: "text/plain" }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.summary.success, 1);
  assert.equal(fs.existsSync(manifestPath + ".pending"), false);
});

test("P5R4-F9: makeDeepMember keeps exact byte lengths and non-empty <=180-byte segments across 181-byte boundaries", () => {
  const boundaryLengths = [179, 180, 181, 182, 360, 361, 362, 363, 542, 543, 544];
  const lengths = new Set(boundaryLengths);
  for (let len = 1; len <= 600; len++) lengths.add(len);
  for (const len of lengths) {
    const { member, segments } = makeDeepMember(len);
    assert.equal(Buffer.byteLength(member), len, `member byte length for ${len}`);
    assert.equal(segments.join("/"), member);
    assert.ok(segments.length > 0);
    for (const segment of segments) {
      const bytes = Buffer.byteLength(segment);
      assert.ok(bytes >= 1 && bytes <= 180, `segment length ${bytes} for member length ${len}`);
    }
  }

  // Simulate the 37-byte TMPDIR from P5R4-F9: mkdtemp appends 1 + "uf-r4-w2-" (9) + 6 random chars.
  const syntheticTmpDir = "/tmp/uf-tmpdir-37-bytes-boundary-test";
  assert.equal(Buffer.byteLength(syntheticTmpDir), 37);
  const syntheticWorkDir = path.join(syntheticTmpDir, `uf-r4-w2-${"0".repeat(6)}`);
  const syntheticBaseDir = path.join(syntheticWorkDir, "b".repeat(200), "c".repeat(200), "base");
  const syntheticFinalPrefix = path.join(syntheticBaseDir, "模擬実習3", "deep");
  const pathMax = Number(
    execFileSync("/usr/bin/python3", [
      "-c",
      "import os, sys; print(os.pathconf(sys.argv[1], 'PC_PATH_MAX'))",
      os.tmpdir(),
    ], { encoding: "utf8" }).trim()
  );
  const deepMemberBytes = pathMax + 8 - Buffer.byteLength(syntheticFinalPrefix) - 1;
  const { member, segments } = makeDeepMember(deepMemberBytes);
  assert.equal(Buffer.byteLength(member), deepMemberBytes);
  assert.ok(segments.every(segment => {
    const bytes = Buffer.byteLength(segment);
    return bytes >= 1 && bytes <= 180;
  }));
});

// ---------------------------------------------------------------------------
// H6: Malformed legacy ledger entries
// ---------------------------------------------------------------------------
test("H6: legacy unavailable entry with artifacts:null commits safely; truly corrupt entries fail before creating .pending", async (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = makeTestCourseMap(dir, baseDir);

  // 1. Legacy entry with status:"unavailable", artifacts:null
  const legacyManifest = path.join(dir, "legacy-manifest.json");
  fs.writeFileSync(
    legacyManifest,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      entries: {
        "md:501:legacy000001": {
          item_id: "md:501:legacy000001",
          status: "unavailable",
          artifacts: null,
        },
        "md:501:legacy000002": {
          item_id: "md:501:legacy000002",
          status: "unavailable",
        },
      },
    })
  );
  const loadedLegacy = loadLedger(legacyManifest);
  assert.equal(loadedLegacy.warning, null);

  const newItem = buildResolvedItem({
    item_id: "md:501:h6ok00000001",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "新教材",
    resolved_type: "single_file",
    artifacts: [{ name: "new.txt", url: "https://cms.cis.k.hosei.ac.jp/new.txt", mime_hint: "text/plain" }],
  });
  const okRes = await fetchItems({
    resolvedItems: [newItem],
    manifestPath: legacyManifest,
    courseMapPath,
    destRoot: baseDir,
    downloader: async () => ({ buffer: Buffer.from("ok"), contentType: "text/plain" }),
  });
  assert.equal(okRes.summary.success, 1);
  assert.equal(fs.existsSync(legacyManifest + ".pending"), false);

  // 2. Corrupt entries: artifacts:"bad" and entry:123
  for (const [label, badEntries] of [
    ["artifacts-string", { "md:501:bad1": { item_id: "md:501:bad1", artifacts: "bad" } }],
    ["entry-number", { "md:501:bad2": 123 }],
    ["artifact-non-object", { "md:501:bad3": { item_id: "md:501:bad3", artifacts: ["oops"] } }],
  ]) {
    const badManifest = path.join(dir, `bad-${label}.json`);
    fs.writeFileSync(badManifest, JSON.stringify({ version: 1, base_dir: baseDir, entries: badEntries }));
    const loadedBad = loadLedger(badManifest);
    assert.equal(loadedBad.warning?.code, "LEDGER_READ_ERROR", `loadLedger must warn for ${label}`);

    // Direct commitLedgerTransaction invocation (bypassing loadLedger warning) must reject BEFORE creating .pending
    const staged = path.join(dir, `staged-${label}.txt`);
    fs.writeFileSync(staged, "payload");
    const payloadDigest = sha256(Buffer.from("payload"));
    assert.throws(
      () =>
        commitLedgerTransaction(badManifest, {
          root: baseDir,
          dest: path.join(baseDir, "模擬実習3"),
          inputs: { "md:501:h6next000001": [staged] },
          previous: { "md:501:h6next000001": null },
          updated_at: new Date().toISOString(),
          entries: {
            "md:501:h6next000001": {
              item_id: "md:501:h6next000001",
              source: "moodle",
              course_code: "501",
              title: "次教材",
              resolved_type: "single_file",
              artifacts: [{ name: "a.txt", url: "https://cms.cis.k.hosei.ac.jp/a.txt", path: "", sha256: payloadDigest, size: 7, mime: "text/plain" }],
            },
          },
        }),
      (err) =>
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.pending_exists === false &&
        /Invalid manifest entry/i.test(err.details?.stderr || err.message)
    );
    assert.equal(fs.existsSync(badManifest + ".pending"), false, `.pending must not be created for ${label}`);
    assert.equal(fs.existsSync(`${badManifest}.lock`), false, `.lock must be cleaned up for ${label}`);
  }
});

// ---------------------------------------------------------------------------
// M8: OOXML structural entry checks & WAV / WebM magic bytes
// ---------------------------------------------------------------------------
test("M8: rejects empty/plain/spoofed OOXML ZIPs and plaintext WAV/WebM, accepts valid minimal OOXML/WAV/WebM", () => {
  // 22-byte empty ZIP (EOCD only)
  const emptyZip = Buffer.from([
    0x50, 0x4b, 0x05, 0x06,
    0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0,
    0, 0,
  ]);
  assert.equal(emptyZip.length, 22);
  const emptyDocx = verifyDownloadedBuffer(emptyZip, { filename: "exam.docx" });
  assert.equal(emptyDocx.ok, false);
  assert.equal(emptyDocx.code, "CORRUPT_ZIP");

  // Normal ZIP disguised as .docx
  const plainZip = makeZipBuffer({ "hello.txt": "not a docx" });
  const plainDocx = verifyDownloadedBuffer(plainZip, { filename: "exam.docx" });
  assert.equal(plainDocx.ok, false);
  assert.equal(plainDocx.code, "CORRUPT_ZIP");

  // Valid minimal OOXML archives
  const validDocx = makeZipBuffer({ "[Content_Types].xml": "<Types/>", "word/document.xml": "<w:document/>" });
  const validPptx = makeZipBuffer({ "[Content_Types].xml": "<Types/>", "ppt/presentation.xml": "<p:presentation/>" });
  const validXlsx = makeZipBuffer({ "[Content_Types].xml": "<Types/>", "xl/workbook.xml": "<workbook/>" });

  // .xlsx spoofed as .docx must be rejected
  const spoofed = verifyDownloadedBuffer(validXlsx, { filename: "exam.docx" });
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.code, "CORRUPT_ZIP");

  // Valid OOXML passes
  assert.equal(verifyDownloadedBuffer(validDocx, { filename: "exam.docx" }).ok, true);
  assert.equal(verifyDownloadedBuffer(validPptx, { filename: "slides.pptx" }).ok, true);
  assert.equal(verifyDownloadedBuffer(validXlsx, { filename: "sheet.xlsx" }).ok, true);

  // Regular ZIP still passes inspectZipBuffer with no expectedMime
  assert.equal(inspectZipBuffer(plainZip).valid, true);
  assert.equal(verifyDownloadedBuffer(plainZip, { filename: "bundle.zip" }).ok, true);

  // WAV and WebM plaintext rejection & valid magic acceptance
  const plainText = Buffer.from("not found");
  const badWav = verifyDownloadedBuffer(plainText, { filename: "lesson.wav" });
  assert.equal(badWav.ok, false);
  assert.equal(badWav.code, "MIME_MISMATCH");

  const badWebm = verifyDownloadedBuffer(plainText, { filename: "lecture.webm" });
  assert.equal(badWebm.ok, false);
  assert.equal(badWebm.code, "MIME_MISMATCH");

  const validWav = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt ")]);
  assert.equal(detectMagicMime(validWav, "lesson.wav"), "audio/wav");
  assert.equal(verifyDownloadedBuffer(validWav, { filename: "lesson.wav" }).ok, true);

  const validWebm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
  assert.equal(detectMagicMime(validWebm, "lecture.webm"), "video/webm");
  assert.equal(verifyDownloadedBuffer(validWebm, { filename: "lecture.webm" }).ok, true);
});

// ---------------------------------------------------------------------------
// M9: allowHtml must not leak to html_content attachments
// ---------------------------------------------------------------------------
test("M9: html_content allows page HTML body and normal .txt attachment, rejects HTML error page for extensionless and .txt attachments", async (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = makeTestCourseMap(dir, baseDir);
  const manifestPath = path.join(dir, "manifest.json");
  const genericErrorHtml = Buffer.from("<!doctype html><html><body>File not found</body></html>");

  const items = [
    buildResolvedItem({
      item_id: "md:501:m9page000001",
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3-2026",
      title: "HTML本文",
      resolved_type: "html_content",
      artifacts: [
        {
          name: "page.html",
          url: "https://cms.cis.k.hosei.ac.jp/mod/page/view.php?id=1",
          mime_hint: "text/html",
          kind: "html_page",
          inline_content: "<!doctype html><html><body><h1>講義ノート</h1></body></html>",
        },
        {
          name: "readme.txt",
          url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/1/readme.txt",
          mime_hint: "text/plain",
          kind: "attachment",
        },
      ],
    }),
    buildResolvedItem({
      item_id: "md:501:m9noext00002",
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3-2026",
      title: "拡張子なし添付エラー",
      resolved_type: "html_content",
      artifacts: [
        {
          name: "資料",
          url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/2/noext",
          mime_hint: "",
          kind: "attachment",
        },
      ],
    }),
    buildResolvedItem({
      item_id: "md:501:m9txthtml003",
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3-2026",
      title: "txt添付エラー",
      resolved_type: "html_content",
      artifacts: [
        {
          name: "notes.txt",
          url: "https://cms.cis.k.hosei.ac.jp/pluginfile.php/3/notes.txt",
          mime_hint: "text/plain",
          kind: "attachment",
        },
      ],
    }),
  ];

  const res = await fetchItems({
    resolvedItems: items,
    manifestPath,
    courseMapPath,
    destRoot: baseDir,
    downloader: async (url) => {
      if (url.endsWith("/readme.txt")) {
        return { buffer: Buffer.from("valid plain text attachment"), contentType: "text/plain" };
      }
      return { buffer: genericErrorHtml, contentType: "text/html" };
    },
  });

  const byId = Object.fromEntries(res.results.map((r) => [r.item_id, r]));
  assert.equal(byId["md:501:m9page000001"].status, "success");
  assert.equal(byId["md:501:m9noext00002"].status, "failed");
  assert.equal(byId["md:501:m9noext00002"].reason, "HTML_ERROR_PAGE");
  assert.equal(byId["md:501:m9txthtml003"].status, "failed");
  assert.equal(byId["md:501:m9txthtml003"].reason, "HTML_ERROR_PAGE");
  assert.equal(res.partial, true);
});

// ---------------------------------------------------------------------------
// M10: internal resolveLive partial flag propagates through lookup.mjs, CLI, and MCP
// ---------------------------------------------------------------------------
test("M10: lookup.mjs propagates internal resolveLive partial flag and warnings to caller, CLI (exit 2), and MCP", async (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = makeTestCourseMap(dir, baseDir);
  const manifestPath = path.join(dir, "manifest.json");
  const inputPath = path.join(dir, "ids.json");
  const itemId = "md:501:0123456789ab";
  fs.writeFileSync(inputPath, JSON.stringify([{ item_id: itemId }]));

  const loaderCode = `
    export async function resolve(specifier, context, nextResolve) {
      if (context.parentURL === ${JSON.stringify(LOOKUP_URL)}) {
        if (specifier === "./resolve.mjs") return { url: "data:text/javascript,mock-resolve", shortCircuit: true };
        if (specifier === "./fetch.mjs") return { url: "data:text/javascript,mock-fetch", shortCircuit: true };
      }
      if (specifier === "../src/index.mjs" && context.parentURL === ${JSON.stringify(new URL("../bin/university-fetch.mjs", import.meta.url).href)}) {
        return { url: "data:text/javascript,mock-cli-index", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
    export async function load(url, context, nextLoad) {
      if (url === "data:text/javascript,mock-resolve") {
        return {
          format: "module",
          shortCircuit: true,
          source: \`export async function resolveItems() {
            return {
              ok: true,
              partial: true,
              resolved: [{ item_id: "${itemId}", source: "moodle", course_code: "501", resolved_type: "external_url", artifacts: [] }],
              warnings: [{ code: "MOODLE_ITEM_PARSE_ERROR", message: "activity id mismatch" }]
            };
          }\`
        };
      }
      if (url === "data:text/javascript,mock-fetch") {
        return {
          format: "module",
          shortCircuit: true,
          source: \`export async function fetchItems() {
            return {
              ok: true,
              partial: false,
              summary: { success: 1, skipped_duplicate: 0, failed: 0 },
              results: [{ item_id: "${itemId}", status: "success" }],
              warnings: []
            };
          }\`
        };
      }
      if (url === "data:text/javascript,mock-cli-index") {
        return {
          format: "module",
          shortCircuit: true,
          source: \`
            export * from ${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)};
            export { fetchItems } from ${JSON.stringify(LOOKUP_URL)};
          \`
        };
      }
      return nextLoad(url, context);
    }
  `;
  const preload = `data:text/javascript,${encodeURIComponent(`import { register } from "node:module"; register("data:text/javascript,${encodeURIComponent(loaderCode)}");`)}`;

  // 1. Direct lookup.mjs call with ID array
  const lookupProc = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      "--input-type=module",
      "-e",
      `import { fetchItems } from ${JSON.stringify(LOOKUP_URL)};
       const res = await fetchItems({
         resolvedItems: [{ item_id: "${itemId}" }],
         manifestPath: ${JSON.stringify(manifestPath)},
         courseMapPath: ${JSON.stringify(courseMapPath)},
         destRoot: ${JSON.stringify(baseDir)}
       });
       process.stdout.write(JSON.stringify(res));`,
    ],
    { encoding: "utf8" }
  );
  assert.equal(lookupProc.status, 0, lookupProc.stderr);
  const lookupRes = JSON.parse(lookupProc.stdout);
  assert.equal(lookupRes.ok, true);
  assert.equal(lookupRes.partial, true);
  assert.equal(lookupRes.warnings[0].code, "MOODLE_ITEM_PARSE_ERROR");

  // 2. CLI exit code 2 when partial: true
  const cliProc = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      CLI_PATH,
      "fetch-items",
      "--input",
      inputPath,
      "--manifest",
      manifestPath,
      "--course-map",
      courseMapPath,
      "--dest-root",
      baseDir,
    ],
    { encoding: "utf8" }
  );
  assert.equal(cliProc.status, 2, `Expected CLI exit code 2, got ${cliProc.status}: ${cliProc.stderr}`);
  const cliRes = JSON.parse(cliProc.stdout);
  assert.equal(cliRes.partial, true);
  assert.equal(cliRes.warnings[0].code, "MOODLE_ITEM_PARSE_ERROR");

  // 3. MCP preserves partial: true from fetchItems
  const { handleMessage } = createMcpHandler({
    handlers: {
      fetchItems: async () => lookupRes,
    },
  });
  const mcpRes = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "fetch_items", arguments: { resolved_items: [{ item_id: itemId }] } },
  });
  assert.equal(mcpRes.result.isError, false);
  const mcpPayload = JSON.parse(mcpRes.result.content[0].text);
  assert.equal(mcpPayload.partial, true);
  assert.equal(mcpPayload.warnings[0].code, "MOODLE_ITEM_PARSE_ERROR");
});

// ---------------------------------------------------------------------------
// M11: Ledger commit error after earlier committed item must preserve prior results
// ---------------------------------------------------------------------------
test("M11: commit error on 2nd item preserves 1st committed success with partial:true; 0 committed still throws", async (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = makeTestCourseMap(dir, baseDir);
  const manifestPath = path.join(dir, "manifest.json");

  // Place a regular file where item 2's course folder should be created -> LEDGER_COMMIT_ERROR
  fs.writeFileSync(path.join(baseDir, "模擬数学１"), "blocking file");

  const extItem = buildResolvedItem({
    item_id: "md:501:m11ext000001",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "外部リンク1",
    resolved_type: "external_url",
    artifacts: [],
    metadata: { external_url: "https://example.edu/video1" },
  });
  const blockedItem = buildResolvedItem({
    item_id: "wc:C1011:m11blk000002",
    source: "webclass",
    course_code: "C1011",
    course_name: "模擬数学１",
    title: "衝突資料2",
    resolved_type: "single_file",
    artifacts: [{ name: "a.txt", url: "https://lms2025.hosei.ac.jp/webclass/a.txt", mime_hint: "text/plain" }],
  });
  const trailingItem = buildResolvedItem({
    item_id: "md:501:m11trl000003",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "後続資料3",
    resolved_type: "single_file",
    artifacts: [{ name: "b.txt", url: "https://cms.cis.k.hosei.ac.jp/b.txt", mime_hint: "text/plain" }],
  });

  // 1. First item commits, second fails with LEDGER_COMMIT_ERROR -> partial: true with item 1 preserved
  const res = await fetchItems({
    resolvedItems: [extItem, blockedItem, trailingItem],
    manifestPath,
    courseMapPath,
    destRoot: baseDir,
    downloader: async () => ({ buffer: Buffer.from("content"), contentType: "text/plain" }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.partial, true);
  assert.equal(res.summary.success, 1);
  assert.equal(res.summary.failed, 2);
  assert.equal(res.results[0].status, "success");
  assert.equal(res.results[1].status, "failed");
  assert.equal(res.results[1].reason, "LEDGER_COMMIT_ERROR");
  assert.equal(res.results[2].status, "failed");
  assert.equal(res.results[2].reason, "SKIPPED_AFTER_COMMIT_ERROR");
  assert.ok(res.warnings.some((w) => w.code === "LEDGER_COMMIT_ERROR" && w.item_id === blockedItem.item_id));

  // Verify ledger consistency on disk
  const ledger = loadLedger(manifestPath);
  assert.ok(ledger.entries[extItem.item_id]);
  assert.equal(ledger.entries[blockedItem.item_id], undefined);
  assert.equal(ledger.entries[trailingItem.item_id], undefined);

  // 2. When 0 items have been committed, commit error still throws
  const freshManifest = path.join(dir, "fresh-manifest.json");
  await assert.rejects(
    fetchItems({
      resolvedItems: [blockedItem],
      manifestPath: freshManifest,
      courseMapPath,
      destRoot: baseDir,
      downloader: async () => ({ buffer: Buffer.from("content"), contentType: "text/plain" }),
    }),
    (err) => err.code === "LEDGER_COMMIT_ERROR"
  );
});

// ---------------------------------------------------------------------------
// M12: Distinct NFC vs NFD directories on Linux are NOT treated as identical
// ---------------------------------------------------------------------------
test("M12: Linux distinguishes NFC and NFD base dirs with different inodes while allowing symlink to same inode", async (t) => {
  if (process.platform === "darwin") {
    t.skip("Linux inode distinction test");
    return;
  }
  const dir = mkTmp(t);
  const nfcBase = path.join(dir, "サンプルデータ".normalize("NFC"));
  const nfdBase = path.join(dir, "サンプルデータ".normalize("NFD"));
  const symlinkToNfc = path.join(dir, "link-to-nfc");
  fs.mkdirSync(nfcBase);
  fs.mkdirSync(nfdBase);
  fs.symlinkSync(nfcBase, symlinkToNfc);

  assert.notEqual(nfcBase, nfdBase);
  assert.notEqual(fs.statSync(nfcBase).ino, fs.statSync(nfdBase).ino);

  const courseMapPath = makeTestCourseMap(dir, nfcBase);
  const manifestPath = path.join(dir, "manifest.json");
  const item = buildResolvedItem({
    item_id: "md:501:m12nfc000001",
    source: "moodle",
    course_code: "501",
    course_name: "模擬実習3-2026",
    title: "NFC教材",
    resolved_type: "single_file",
    artifacts: [{ name: "note.txt", url: "https://cms.cis.k.hosei.ac.jp/note.txt", mime_hint: "text/plain" }],
  });

  // First fetch into NFC dir succeeds
  const first = await fetchItems({
    resolvedItems: [item],
    manifestPath,
    courseMapPath,
    destRoot: nfcBase,
    downloader: async () => ({ buffer: Buffer.from("nfc content"), contentType: "text/plain" }),
  });
  assert.equal(first.summary.success, 1);

  // Second fetch into distinct NFD dir must fail with BASE_DIR_MISMATCH (never skipped_duplicate)
  assert.throws(
    () => assertLedgerBaseDirMatches(loadLedger(manifestPath), nfdBase),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );
  await assert.rejects(
    fetchItems({
      resolvedItems: [item],
      manifestPath,
      courseMapPath,
      destRoot: nfdBase,
      downloader: async () => ({ buffer: Buffer.from("nfd content"), contentType: "text/plain" }),
    }),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );

  // Symlink pointing to the same NFC inode must continue to be allowed and deduplicated
  const viaLink = await fetchItems({
    resolvedItems: [item],
    manifestPath,
    courseMapPath,
    destRoot: symlinkToNfc,
    downloader: async () => {
      throw new Error("should not re-download via symlink to same inode");
    },
  });
  assert.equal(viaLink.summary.skipped_duplicate, 1);
  assert.equal(fs.readdirSync(nfdBase).length, 0);
});

// ---------------------------------------------------------------------------
// M13: MCP fetch_items accepts README-documented resolve_items output object
// ---------------------------------------------------------------------------
test("M13: MCP fetch_items accepts array, partial envelope, ok:false envelope, and rejects invalid types", async () => {
  const fetchTool = MCP_TOOLS.find((tool) => tool.name === "fetch_items");
  assert.ok(Array.isArray(fetchTool.inputSchema.properties.resolved_items.oneOf));

  const seen = [];
  const { handleMessage } = createMcpHandler({
    handlers: {
      fetchItems: async (opts) => {
        seen.push(opts.resolvedItems);
        if (!Array.isArray(opts.resolvedItems) && opts.resolvedItems.ok === false) {
          return { ok: false, error: { code: "UPSTREAM_RESOLVE_FAILED", message: "resolve failed" }, warnings: opts.resolvedItems.warnings || [] };
        }
        return {
          ok: true,
          partial: Boolean(opts.resolvedItems?.partial),
          summary: { success: 1, skipped_duplicate: 0, failed: 0 },
          results: [{ item_id: "wc:C1011:0123456789ab", status: "success" }],
          warnings: opts.resolvedItems?.warnings || [],
        };
      },
    },
  });

  // (1) Normal array
  const r1 = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "fetch_items", arguments: { resolved_items: [{ item_id: "wc:C1011:0123456789ab" }] } },
  });
  assert.equal(r1.result.isError, false);
  assert.ok(Array.isArray(seen[0]));

  // (2) partial:true + warnings envelope
  const envelope = {
    ok: true,
    partial: true,
    resolved: [{ item_id: "wc:C1011:0123456789ab" }],
    warnings: [{ code: "RESOLVE_ITEM_ERROR", message: "one skipped" }],
  };
  const r2 = await handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "fetch_items", arguments: { resolved_items: envelope } },
  });
  assert.equal(r2.result.isError, false);
  const p2 = JSON.parse(r2.result.content[0].text);
  assert.equal(p2.partial, true);
  assert.equal(p2.warnings[0].code, "RESOLVE_ITEM_ERROR");
  assert.deepEqual(seen[1], envelope);

  // (3) ok:false envelope -> isError: true
  const r3 = await handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "fetch_items", arguments: { resolved_items: { ok: false, resolved: [], warnings: [{ code: "FAIL" }] } } },
  });
  assert.equal(r3.result.isError, true);

  // (4) Invalid type -> INVALID_ARGUMENT
  for (const bad of [42, "nope", {}, { resolved: "bad" }, []]) {
    const r4 = await handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "fetch_items", arguments: { resolved_items: bad } },
    });
    assert.equal(r4.result.isError, true);
    assert.equal(JSON.parse(r4.result.content[0].text).error.code, "INVALID_ARGUMENT");
  }
});

// ---------------------------------------------------------------------------
// L2: Valid course folder starting with ".." (e.g. "..archive") works
// ---------------------------------------------------------------------------
test("L2: folder '..' and '../outside' are rejected, while '..archive' succeeds on 1st and 2nd fetch", async (t) => {
  const dir = mkTmp(t);
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");
  const courseMapPath = makeTestCourseMap(dir, baseDir, [
    { folder: "..archive", keys: ["moodle:501"], names: ["Archive"] },
    { folder: "..", keys: ["moodle:502"], names: ["DotDot"] },
    { folder: "../outside", keys: ["moodle:503"], names: ["Escape"] },
  ]);

  assert.throws(
    () => resolveCourseFolder({ source: "moodle", course_code: "502" }, { courseMapPath, destRoot: baseDir }),
    (err) => err.code === "INVALID_COURSE_FOLDER"
  );
  assert.throws(
    () => resolveCourseFolder({ source: "moodle", course_code: "503" }, { courseMapPath, destRoot: baseDir }),
    (err) => err.code === "INVALID_COURSE_FOLDER"
  );

  const item = buildResolvedItem({
    item_id: "md:501:l2arch000001",
    source: "moodle",
    course_code: "501",
    course_name: "Archive",
    title: "資料",
    resolved_type: "single_file",
    artifacts: [{ name: "a.txt", url: "https://cms.cis.k.hosei.ac.jp/a.txt", mime_hint: "text/plain" }],
  });

  const first = await fetchItems({
    resolvedItems: [item],
    manifestPath,
    courseMapPath,
    destRoot: baseDir,
    downloader: async () => ({ buffer: Buffer.from("archive ok"), contentType: "text/plain" }),
  });
  assert.equal(first.summary.success, 1);

  const second = await fetchItems({
    resolvedItems: [item],
    manifestPath,
    courseMapPath,
    destRoot: baseDir,
    downloader: async () => {
      throw new Error("should not re-download ..archive item");
    },
  });
  assert.equal(second.summary.skipped_duplicate, 1);
});

// ---------------------------------------------------------------------------
// L3: CLI boolean flags consume space-separated values and reject invalid ones
// ---------------------------------------------------------------------------
test("L3: CLI handles --help false, --pretty nope, --headed false, --force=false, --force false, and bare --pretty", (t) => {
  const dir = mkTmp(t);
  const indexUrl = new URL("../src/index.mjs", import.meta.url).href;
  const loaderCode = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === "../src/index.mjs" && context.parentURL.endsWith("/bin/university-fetch.mjs")) {
        return { url: "data:text/javascript,mock-l3", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
    export async function load(url, context, nextLoad) {
      if (url === "data:text/javascript,mock-l3") {
        return {
          format: "module",
          shortCircuit: true,
          source: \`
            export * from ${JSON.stringify(indexUrl)};
            export async function listCourses(opts) {
              return { ok: true, cmd: "list-courses", opts, warnings: [] };
            }
            export async function fetchItems(opts) {
              return { ok: true, cmd: "fetch-items", force: opts.force, warnings: [] };
            }
            export async function getTimetable(opts) { return { ok: true, opts }; }
            export async function closeMoodleVpnSession() {}
          \`
        };
      }
      return nextLoad(url, context);
    }
  `;
  const preload = `data:text/javascript,${encodeURIComponent(`import { register } from "node:module"; register("data:text/javascript,${encodeURIComponent(loaderCode)}");`)}`;
  const inputPath = path.join(dir, "in.json");
  fs.writeFileSync(inputPath, "[]");

  const run = (args) =>
    spawnSync(process.execPath, ["--import", preload, CLI_PATH, ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: dir },
    });

  const timetable = run(["get-timetable", "--timetable", "custom.json", "--course-map", "map.json",
    "--faculty-code", "AK", "--cache-dir", "cache"]);
  assert.deepEqual(JSON.parse(timetable.stdout).opts, { timetablePath: "custom.json", courseMapPath: "map.json",
    facultyCode: "AK", cacheDir: "cache", headed: false });
  const courses = run(["list-courses", "--course-sites", "sites.json", "--vpn-mode", "disabled"]);
  assert.equal(JSON.parse(courses.stdout).opts.courseSitesPath, "sites.json");
  assert.equal(JSON.parse(courses.stdout).opts.vpnMode, "disabled");
  for (const args of [["list-courses", "--mystery"], ["auth-status", "--vpn-mode", "disabled"],
    ["login", "--vpn-mode", "invalid"], ["get-timetable", "--cache-dir"]]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /INVALID_ARGUMENT/);
  }

  // 1. --help false executes command instead of printing usage
  const helpFalse = run(["list-courses", "--source", "site", "--help", "false"]);
  assert.equal(helpFalse.status, 0, helpFalse.stderr);
  assert.equal(JSON.parse(helpFalse.stdout).cmd, "list-courses");

  // 2. --pretty nope -> exit 1 INVALID_ARGUMENT
  const prettyNope = run(["list-courses", "--source", "site", "--pretty", "nope"]);
  assert.equal(prettyNope.status, 1);
  assert.equal(JSON.parse(prettyNope.stdout).error.code, "INVALID_ARGUMENT");

  // 3. --headed false -> headed === false
  const headedFalse = run(["list-courses", "--source", "site", "--headed", "false"]);
  assert.equal(headedFalse.status, 0, headedFalse.stderr);
  assert.equal(JSON.parse(headedFalse.stdout).opts.headed, false);

  // 4. --force=false and --force false -> force === false
  const forceEq = run(["fetch-items", "--input", inputPath, "--force=false"]);
  assert.equal(forceEq.status, 0, forceEq.stderr);
  assert.equal(JSON.parse(forceEq.stdout).force, false);

  const forceSpace = run(["fetch-items", "--input", inputPath, "--force", "false"]);
  assert.equal(forceSpace.status, 0, forceSpace.stderr);
  assert.equal(JSON.parse(forceSpace.stdout).force, false);

  // 5. Bare --pretty (both trailing and before command name)
  const bareTrailing = run(["list-courses", "--source", "site", "--pretty"]);
  assert.equal(bareTrailing.status, 0, bareTrailing.stderr);
  assert.match(bareTrailing.stdout, /\n  "ok": true/);

  const bareLeading = run(["--pretty", "list-courses", "--source", "site"]);
  assert.equal(bareLeading.status, 0, bareLeading.stderr);
  assert.match(bareLeading.stdout, /\n  "ok": true/);
});
