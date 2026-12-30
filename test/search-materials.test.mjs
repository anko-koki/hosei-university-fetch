import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { searchMaterials } from "../src/index.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";

const fetched_at = "2026-12-02T09:01:20.697Z";
const sampleEntry = {
  item_id: "site:C1023:sample",
  source: "site",
  course_code: "C1023",
  course_name: "模擬講義入門",
  title: "第１０回 順序回路（ＦＦ）",
  actor: "codex",
  fetched_at,
  artifacts: [
    { name: "Notes Ａ.pdf", path: "/materials/Notes Ａ.pdf" },
    { name: "slides_ab12.tex", requested_name: "slides.tex", path: "/materials/slides_ab12.tex" },
    {
      name: "handout.zip", path: "/materials/handout.zip",
      extracted_files: [{ name: "src/example.v", path: "/materials/handout/src/example.v" }],
    },
  ],
};

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-search-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function temporaryManifest(t) {
  return path.join(temporaryDir(t), "manifest.json");
}

test("search matches normalized titles or filenames across sources and returns individual recorded paths", t => {
  t.mock.method(globalThis, "fetch", () => assert.fail("search must not fetch"));
  const manifestPath = temporaryManifest(t);
  const entries = Object.fromEntries([sampleEntry, ...["webclass", "moodle"].map((source, index) => ({
    ...sampleEntry,
    item_id: `${source}:sample`,
    source,
    course_code: String(index + 501),
    course_name: "別科目",
    artifacts: [sampleEntry.artifacts[0]],
  }))].map(entry => [entry.item_id, entry]));
  const original = JSON.stringify({ version: 1, entries });
  fs.writeFileSync(manifestPath, original);
  const search = args => searchMaterials(args, { manifestPath, courseMapPath: fixtureMapPath });

  const all = search({ query: "第10 回 順序回路(ff)" });
  assert.deepEqual(all, search({ query: "第１０回　順序回路（ＦＦ）", source: "all" }));
  assert.equal(all.count, 6);
  assert.equal(all.total_count, 6);
  assert.equal(all.truncated, false);
  assert.deepEqual(new Set(all.results.map(row => row.source)), new Set(["site", "webclass", "moodle"]));

  const byCode = search({ query: "ＦＦ", course: "ｃ　１０２３" });
  assert.deepEqual(byCode, search({ query: "ff", course: "模擬 講義入門", source: "site" }));
  assert.deepEqual(byCode.results.map(row => row.path), [
    "/materials/handout.zip", "/materials/handout/src/example.v", "/materials/Notes Ａ.pdf", "/materials/slides_ab12.tex",
  ]);

  assert.deepEqual(search({ query: "ＮＯＴＥＳ a.PDF", source: "site" }), {
    ok: true, count: 1, total_count: 1, truncated: false, results: [{
      item_id: sampleEntry.item_id, source: "site", course_code: "C1023", course_name: "模擬講義入門",
      title: sampleEntry.title, file_name: "Notes Ａ.pdf", path: "/materials/Notes Ａ.pdf", fetched_at, actor: "codex",
    }],
  });
  assert.equal(search({ query: "slides.tex" }).results[0].file_name, "slides_ab12.tex");
  assert.equal(search({ query: "example.v" }).results[0].path, "/materials/handout/src/example.v");
  assert.deepEqual(search({ query: "slides.tex", source: "moodle" }), {
    ok: true, count: 0, total_count: 0, truncated: false, results: [],
  });
  assert.deepEqual(search({ query: "unmatched" }), {
    ok: true, count: 0, total_count: 0, truncated: false, results: [],
  });
  assert.equal(fs.readFileSync(manifestPath, "utf8"), original);
});

test("search distinguishes unreadable manifests from a valid empty manifest", t => {
  const manifestPath = temporaryManifest(t);
  const search = () => searchMaterials({ query: "sample" }, { manifestPath, courseMapPath: fixtureMapPath });
  const error = { code: "LEDGER_READ_ERROR", details: { path: manifestPath } };
  assert.throws(search, error);
  fs.writeFileSync(manifestPath, "{");
  assert.throws(search, error);
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: [] }));
  assert.throws(search, error);
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: {} }));
  assert.deepEqual(search(), { ok: true, count: 0, total_count: 0, truncated: false, results: [] });
});

test("MCP dispatches search and reports invalid inputs and ledger errors", async t => {
  const manifestPath = temporaryManifest(t);
  const { handleMessage } = createMcpHandler({ handlers: {
    searchMaterials: args => searchMaterials(args, { manifestPath, courseMapPath: fixtureMapPath }),
  } });
  async function call(args) {
    const { result } = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "search_materials", arguments: args } });
    return { isError: result.isError, payload: JSON.parse(result.content[0].text) };
  }
  for (const args of [{}, { query: "　" }, { query: 1 }, { query: "x", source: "bad" },
    { query: "x", course: " " }, { query: "x", manifestPath }]) {
    const result = await call(args);
    assert.equal(result.isError, true);
    assert.equal(result.payload.error.code, "INVALID_ARGUMENT");
  }
  const missing = await call({ query: "ff" });
  assert.equal(missing.isError, true);
  assert.equal(missing.payload.error.code, "LEDGER_READ_ERROR");
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: { [sampleEntry.item_id]: sampleEntry } }));
  const found = await call({ query: "ff", source: "site", course: "C1023" });
  assert.equal(found.isError, false);
  assert.equal(found.payload.count, 4);
  assert.equal(found.payload.total_count, 4);
  assert.equal(found.payload.truncated, false);
});

test("search validates malformed manifest entries, skips unavailable items, and sorts results deterministically", t => {
  const manifestPath = temporaryManifest(t);
  const search = args => searchMaterials(args, { manifestPath, courseMapPath: fixtureMapPath });
  const error = { code: "LEDGER_READ_ERROR", details: { path: manifestPath } };

  for (const entries of [
    { bad: null },
    { bad: { title: "x", artifacts: "not-array" } },
    { bad: { title: "x", artifacts: [null] } },
    { bad: { title: "x", artifacts: [{ path: "/a.pdf", extracted_files: "not-array" }] } },
    { bad: { title: "x", artifacts: [{ path: "/a.pdf", extracted_files: [null] }] } },
  ]) {
    fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries }));
    assert.throws(() => search({ query: "x" }), error);
  }

  const unsortedEntries = {
    "wc:C1023:b": {
      item_id: "wc:C1023:b", source: "webclass", course_code: "C1023", course_name: "模擬講義入門",
      title: "講義資料", artifacts: [{ name: "z.pdf", path: "/materials/z.pdf" }],
    },
    "md:502:a": {
      item_id: "md:502:a", source: "moodle", course_code: 502, course_name: "模擬演習2",
      title: "講義資料", artifacts: [
        { name: "b.pdf", path: "/materials/b.pdf" },
        { name: "a.pdf", path: "/materials/a.pdf" },
      ],
    },
    "site:C1023:u": {
      item_id: "site:C1023:u", source: "site", course_code: "C1023", course_name: "模擬講義入門",
      title: "講義資料", status: "unavailable",
      artifacts: [{ name: "hidden.pdf", path: "/materials/hidden.pdf" }],
    },
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: unsortedEntries }));
  const numericCourse = search({ query: "講義資料", course: "502" });
  assert.deepEqual(numericCourse.results.map(r => r.path), ["/materials/a.pdf", "/materials/b.pdf"]);

  const all = search({ query: "講義資料" });
  assert.deepEqual(
    all.results.map(r => [r.source, String(r.course_code), r.item_id, r.path]),
    [
      ["moodle", "502", "md:502:a", "/materials/a.pdf"],
      ["moodle", "502", "md:502:a", "/materials/b.pdf"],
      ["webclass", "C1023", "wc:C1023:b", "/materials/z.pdf"],
    ]
  );
});

test("limit reports total_count and truncated while preserving sort order", t => {
  const manifestPath = temporaryManifest(t);
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ version: 1, entries: { [sampleEntry.item_id]: sampleEntry } })
  );
  const search = args => searchMaterials({ query: "ff", source: "site", ...args }, { manifestPath });
  const expectedPaths = [
    "/materials/handout.zip",
    "/materials/handout/src/example.v",
    "/materials/Notes Ａ.pdf",
    "/materials/slides_ab12.tex",
  ];

  const limited = search({ limit: 2 });
  assert.equal(limited.ok, true);
  assert.equal(limited.count, 2);
  assert.equal(limited.total_count, 4);
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.results.map(r => r.path), expectedPaths.slice(0, 2));
  assert.equal("missing_count" in limited, false);
  assert.equal(limited.results.every(r => !("exists" in r)), true);

  for (const limit of [4, 10]) {
    const full = search({ limit });
    assert.equal(full.count, 4);
    assert.equal(full.total_count, 4);
    assert.equal(full.truncated, false);
    assert.deepEqual(full.results.map(r => r.path), expectedPaths);
  }

  const baseline = search({});
  assert.equal(baseline.count, 4);
  assert.equal(baseline.total_count, 4);
  assert.equal(baseline.truncated, false);

  for (const bad of [0, -1, 1.5, "2", true, false, null, Number.NaN, Number.POSITIVE_INFINITY, 501, {}]) {
    assert.throws(
      () => search({ limit: bad }),
      (err) => err.code === "INVALID_ARGUMENT" && /limit/.test(err.message),
      `expected limit reject: ${JSON.stringify(bad)}`
    );
  }
});

test("extensions normalize case and leading dots and reject invalid values", t => {
  const manifestPath = temporaryManifest(t);
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ version: 1, entries: { [sampleEntry.item_id]: sampleEntry } })
  );
  const search = extensions =>
    searchMaterials({ query: "ff", source: "site", extensions }, { manifestPath });

  for (const extensions of [[".PDF"], ["pdf"], [" .PDF "]]) {
    const pdfOnly = search(extensions);
    assert.equal(pdfOnly.ok, true);
    assert.equal(pdfOnly.count, 1);
    assert.equal(pdfOnly.total_count, 1);
    assert.equal(pdfOnly.truncated, false);
    assert.deepEqual(pdfOnly.results.map(r => r.file_name), ["Notes Ａ.pdf"]);
  }

  const pdfAndTex = search([".pdf", " TEX "]);
  assert.deepEqual(pdfAndTex.results.map(r => r.file_name), ["Notes Ａ.pdf", "slides_ab12.tex"]);
  assert.equal(pdfAndTex.total_count, 2);

  const zipAndV = search(["zip", "v"]);
  assert.deepEqual(zipAndV.results.map(r => r.file_name), ["handout.zip", "example.v"]);

  const none = search(["pptx"]);
  assert.deepEqual(none, { ok: true, count: 0, total_count: 0, truncated: false, results: [] });

  for (const bad of [
    [],
    "pdf",
    null,
    [1],
    [null],
    [""],
    [" "],
    ["."],
    ["..pdf"],
    ["a..b"],
    ["pdf."],
    ["tar..gz"],
    ["../pdf"],
    ["pdf/evil"],
    ["pdf\\evil"],
    ["p df"],
    ["p\ndf"],
    ["pdf\u0000x"],
    ["a".repeat(33)],
  ]) {
    assert.throws(
      () => search(bad),
      (err) => err.code === "INVALID_ARGUMENT" && /extensions|extension/.test(err.message),
      `expected extensions reject: ${JSON.stringify(bad)}`
    );
  }
});

test("compound extensions match tar.gz and gz, ignore dotfiles, and preserve case-insensitivity", t => {
  const manifestPath = temporaryManifest(t);
  const entry = {
    item_id: "site:C1023:compound",
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "複合拡張子の資料",
    fetched_at,
    artifacts: [
      { name: "archive.tar.gz", path: "/materials/archive.tar.gz" },
      { name: "notes.PDF", path: "/materials/notes.PDF" },
      { name: ".pdf", path: "/materials/.pdf" },
    ],
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: { [entry.item_id]: entry } }));
  const search = extensions =>
    searchMaterials({ query: "複合拡張子の資料", extensions }, { manifestPath });

  assert.deepEqual(
    search(["tar.gz"]).results.map(r => r.file_name),
    ["archive.tar.gz"]
  );
  assert.deepEqual(
    search([".TAR.GZ"]).results.map(r => r.file_name),
    ["archive.tar.gz"]
  );
  assert.deepEqual(
    search(["gz"]).results.map(r => r.file_name),
    ["archive.tar.gz"]
  );
  assert.deepEqual(
    search(["pdf"]).results.map(r => r.file_name),
    ["notes.PDF"]
  );
  assert.deepEqual(
    search(["gz", "pdf"]).results.map(r => r.file_name),
    ["archive.tar.gz", "notes.PDF"]
  );
  assert.deepEqual(search(["tar"]), {
    ok: true,
    count: 0,
    total_count: 0,
    truncated: false,
    results: [],
  });
});

test("since filters by strict Tokyo date and ISO-8601 timestamp with timezone", t => {
  const manifestPath = temporaryManifest(t);
  const makeEntry = (id, fetchedAt, fileName) => ({
    item_id: `site:C1023:${id}`,
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "時系列資料",
    ...(fetchedAt === undefined ? {} : { fetched_at: fetchedAt }),
    artifacts: [{ name: fileName, path: `/materials/${fileName}` }],
  });
  const entries = {
    early: makeEntry("early", "2026-11-30T14:59:59Z", "early.pdf"),
    boundary: makeEntry("boundary", "2026-11-30T15:00:00Z", "boundary.pdf"),
    late: makeEntry("late", "2026-12-01T09:00:00+09:00", "late.pdf"),
    missing: makeEntry("missing", undefined, "missing-time.pdf"),
    invalid: makeEntry("invalid", "not-a-date", "invalid-time.pdf"),
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries }));
  const search = since =>
    searchMaterials({ query: "時系列資料", since }, { manifestPath });

  const unfiltered = searchMaterials({ query: "時系列資料" }, { manifestPath });
  assert.equal(unfiltered.count, 5);
  assert.equal(unfiltered.total_count, 5);

  const tokyoDay = search("2026-12-01");
  assert.deepEqual(tokyoDay.results.map(r => r.file_name), ["boundary.pdf", "late.pdf"]);
  assert.equal(tokyoDay.count, 2);
  assert.equal(tokyoDay.total_count, 2);
  assert.equal(tokyoDay.truncated, false);

  for (const since of [
    "2026-12-01T00:00:00+09:00",
    "2026-11-30T15:00:00Z",
  ]) {
    assert.deepEqual(
      search(since).results.map(r => r.file_name),
      ["boundary.pdf", "late.pdf"],
      since
    );
  }

  for (const since of [
    "2026-12-01T00:00:00Z",
    "2026-12-01T00:00Z",
    "2026-12-01T00:00:00.000Z",
  ]) {
    assert.deepEqual(search(since).results.map(r => r.file_name), ["late.pdf"], since);
  }

  // Valid offset up to +14:00 is accepted (cutoff is 2026-11-30T10:00:00Z).
  assert.deepEqual(
    search("2026-12-01T00:00:00+14:00").results.map(r => r.file_name),
    ["boundary.pdf", "early.pdf", "late.pdf"]
  );

  for (const bad of [
    "2026-02-30",
    "2026-13-01",
    "2026-00-10",
    "2026/12/01",
    "2026-12-1",
    "2026-12-01T00:00:00",
    "2026-12-01 00:00:00Z",
    "2026-12-01T24:00:00Z",
    "2026-12-01T00:60:00Z",
    "2026-12-01T00:00:60Z",
    "2026-12-01T00:00:00+15:00",
    "2026-12-01T00:00:00+14:01",
    "2026-12-01T00:00:00+09:60",
    "2026-12-01T00:00:00+0900",
    "",
    "   ",
    123,
    null,
    true,
    {},
  ]) {
    assert.throws(
      () => search(bad),
      (err) => err.code === "INVALID_ARGUMENT" && /since/.test(err.message),
      `expected since reject: ${JSON.stringify(bad)}`
    );
  }
});

test("since excludes entries with malformed fetched_at timestamps without failing the search", t => {
  const manifestPath = temporaryManifest(t);
  const makeEntry = (id, fetchedAt) => ({
    item_id: `site:C1023:${id}`,
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "厳密時刻フィルタ",
    fetched_at: fetchedAt,
    artifacts: [{ name: `${id}.pdf`, path: `/materials/${id}.pdf` }],
  });
  const entries = {
    valid: makeEntry("valid", "2026-12-05T10:00:00Z"),
    rollover: makeEntry("rollover", "2026-02-30T12:00:00Z"),
    noZone: makeEntry("noZone", "2026-12-05T10:00:00"),
    badOffset: makeEntry("badOffset", "2026-12-05T10:00:00+25:00"),
    missing: makeEntry("missing", undefined),
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries }));
  const search = since =>
    searchMaterials({ query: "厳密時刻フィルタ", since }, { manifestPath });

  const unfiltered = searchMaterials({ query: "厳密時刻フィルタ" }, { manifestPath });
  assert.equal(unfiltered.count, 5);
  assert.equal(unfiltered.total_count, 5);

  const filtered = search("2026-12-01");
  assert.equal(filtered.ok, true);
  assert.equal(filtered.count, 1);
  assert.equal(filtered.total_count, 1);
  assert.deepEqual(filtered.results.map(r => r.file_name), ["valid.pdf"]);

  const isoFiltered = search("2026-12-05T10:00:00Z");
  assert.equal(isoFiltered.ok, true);
  assert.deepEqual(isoFiltered.results.map(r => r.file_name), ["valid.pdf"]);
});

test("check_exists stats returned files safely and never fails the search", t => {
  const dir = temporaryDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  const realPdf = path.join(dir, "asset-real.pdf");
  const realTex = path.join(dir, "asset-real.tex");
  const missingPath = path.join(dir, "asset-missing.pdf");
  const dirPath = path.join(dir, "asset-dir.pdf");
  fs.writeFileSync(realPdf, "pdf");
  fs.writeFileSync(realTex, "tex");
  fs.mkdirSync(dirPath);
  let brokenPath = null;
  try {
    brokenPath = path.join(dir, "asset-broken.pdf");
    fs.symlinkSync(path.join(dir, "does-not-exist"), brokenPath);
  } catch {
    brokenPath = null;
  }
  const artifacts = [
    { name: "asset-real.pdf", path: realPdf },
    { name: "asset-real.tex", path: realTex },
    { name: "asset-missing.pdf", path: missingPath },
    { name: "asset-dir.pdf", path: dirPath },
    ...(brokenPath ? [{ name: "asset-broken.pdf", path: brokenPath }] : []),
  ];
  const entry = {
    item_id: "site:C1023:exists",
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "asset check",
    fetched_at,
    artifacts,
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: { [entry.item_id]: entry } }));
  const search = check_exists =>
    searchMaterials({ query: "asset", check_exists }, { manifestPath });

  const checked = search(true);
  assert.equal(checked.ok, true);
  assert.equal(checked.count, artifacts.length);
  assert.equal(checked.total_count, artifacts.length);
  assert.equal(checked.truncated, false);
  const byPath = new Map(checked.results.map(r => [r.path, r]));
  assert.equal(byPath.get(realPdf).exists, true);
  assert.equal(byPath.get(realTex).exists, true);
  assert.equal(byPath.get(missingPath).exists, false);
  assert.equal(byPath.get(dirPath).exists, false);
  if (brokenPath) assert.equal(byPath.get(brokenPath).exists, false);
  assert.equal(
    checked.missing_count,
    checked.results.filter(r => !r.exists).length
  );
  assert.equal(checked.missing_count, brokenPath ? 3 : 2);
  for (const result of checked.results) {
    assert.equal(typeof result.exists, "boolean");
  }

  for (const unchecked of [search(undefined), search(false)]) {
    assert.equal(unchecked.ok, true);
    assert.equal("missing_count" in unchecked, false);
    assert.equal(unchecked.results.every(r => !("exists" in r)), true);
  }

  // All-missing manifest still returns ok:true with missing_count.
  const allMissingPath = path.join(dir, "missing-manifest.json");
  const missingEntry = {
    ...entry,
    item_id: "site:C1023:all-missing",
    artifacts: [{ name: "asset-gone.pdf", path: path.join(dir, "asset-gone.pdf") }],
  };
  fs.writeFileSync(
    allMissingPath,
    JSON.stringify({ version: 1, entries: { [missingEntry.item_id]: missingEntry } })
  );
  const allMissing = searchMaterials(
    { query: "asset", check_exists: true },
    { manifestPath: allMissingPath }
  );
  assert.equal(allMissing.ok, true);
  assert.equal(allMissing.count, 1);
  assert.equal(allMissing.total_count, 1);
  assert.equal(allMissing.truncated, false);
  assert.equal(allMissing.missing_count, 1);
  assert.equal(allMissing.results[0].exists, false);

  for (const bad of ["true", "false", 1, 0, null, {}, []]) {
    assert.throws(
      () => search(bad),
      (err) => err.code === "INVALID_ARGUMENT" && /check_exists/.test(err.message),
      `expected check_exists reject: ${JSON.stringify(bad)}`
    );
  }
});

test("check_exists reports existing but unreadable files as exists:false without failing search", t => {
  const dir = temporaryDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  const readablePath = path.join(dir, "readable.pdf");
  const unreadablePath = path.join(dir, "unreadable.pdf");
  fs.writeFileSync(readablePath, "pdf");
  fs.writeFileSync(unreadablePath, "pdf");
  const entry = {
    item_id: "site:C1023:unreadable",
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "unreadable check",
    fetched_at,
    artifacts: [
      { name: "readable.pdf", path: readablePath },
      { name: "unreadable.pdf", path: unreadablePath },
    ],
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: { [entry.item_id]: entry } }));

  const originalAccessSync = fs.accessSync;
  let checkedReadableRok = false;
  let attemptedUnreadable = false;
  t.mock.method(fs, "accessSync", (targetPath, mode) => {
    if (targetPath === unreadablePath) {
      attemptedUnreadable = true;
      const err = new Error("permission denied");
      err.code = "EACCES";
      throw err;
    }
    if (targetPath === readablePath) {
      checkedReadableRok = mode === fs.constants.R_OK;
    }
    return originalAccessSync(targetPath, mode);
  });

  const result = searchMaterials(
    { query: "unreadable check", check_exists: true },
    { manifestPath }
  );
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  const byPath = new Map(result.results.map(r => [r.path, r]));
  assert.equal(byPath.get(readablePath).exists, true);
  assert.equal(byPath.get(unreadablePath).exists, false);
  assert.equal(result.missing_count, 1);
  assert.equal(attemptedUnreadable, true);
  assert.equal(checkedReadableRok, true);
});

test("MCP search_materials supports limit, extensions, since, check_exists and rejects invalid values", async t => {
  const dir = temporaryDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  const realPdf = path.join(dir, "mcp-doc.pdf");
  fs.writeFileSync(realPdf, "pdf");
  const missingPdf = path.join(dir, "mcp-doc-missing.pdf");
  const entries = {
    "site:C1023:new": {
      item_id: "site:C1023:new",
      source: "site",
      course_code: "C1023",
      course_name: "模擬講義入門",
      title: "MCP 資料 新しい",
      fetched_at: "2026-12-02T09:01:20.697Z",
      artifacts: [
        { name: "mcp-doc.pdf", path: realPdf },
        { name: "mcp-doc.tex", path: "/materials/mcp-doc.tex" },
        { name: "mcp-doc-missing.pdf", path: missingPdf },
      ],
    },
    "site:C1023:old": {
      item_id: "site:C1023:old",
      source: "site",
      course_code: "C1023",
      course_name: "模擬講義入門",
      title: "MCP 資料 古い",
      fetched_at: "2026-11-01T00:00:00Z",
      artifacts: [{ name: "mcp-old.pdf", path: "/materials/mcp-old.pdf" }],
    },
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries }));
  const { handleMessage } = createMcpHandler({ handlers: {
    searchMaterials: args => searchMaterials(args, { manifestPath }),
  } });
  async function call(args) {
    const { result } = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "search_materials", arguments: args } });
    return { isError: result.isError, payload: JSON.parse(result.content[0].text) };
  }

  const all = await call({ query: "mcp" });
  assert.equal(all.isError, false);
  assert.equal(all.payload.count, 4);
  assert.equal(all.payload.total_count, 4);
  assert.equal(all.payload.truncated, false);
  assert.equal("missing_count" in all.payload, false);
  assert.equal(all.payload.results.every(r => !("exists" in r)), true);

  const limited = await call({ query: "mcp", limit: 2 });
  assert.equal(limited.isError, false);
  assert.equal(limited.payload.count, 2);
  assert.equal(limited.payload.total_count, 4);
  assert.equal(limited.payload.truncated, true);

  const combined = await call({
    query: "mcp",
    extensions: [".PDF"],
    since: "2026-12-02",
    check_exists: true,
  });
  assert.equal(combined.isError, false);
  assert.equal(combined.payload.count, 2);
  assert.equal(combined.payload.total_count, 2);
  assert.equal(combined.payload.truncated, false);
  assert.equal(combined.payload.missing_count, 1);
  const byPath = new Map(combined.payload.results.map(r => [r.path, r]));
  assert.equal(byPath.get(realPdf).exists, true);
  assert.equal(byPath.get(missingPdf).exists, false);

  const withTex = await call({ query: "mcp", extensions: ["pdf", "tex"], since: "2026-12-02" });
  assert.equal(withTex.isError, false);
  assert.equal(withTex.payload.count, 3);
  assert.equal(withTex.payload.total_count, 3);
  assert.equal(withTex.payload.truncated, false);

  for (const args of [
    { query: "mcp", limit: "2" },
    { query: "mcp", limit: 0 },
    { query: "mcp", limit: 501 },
    { query: "mcp", limit: 1.5 },
    { query: "mcp", extensions: "pdf" },
    { query: "mcp", extensions: [] },
    { query: "mcp", extensions: ["../pdf"] },
    { query: "mcp", since: "2026-02-30" },
    { query: "mcp", since: "2026-12-01T00:00:00" },
    { query: "mcp", check_exists: "true" },
    { query: "mcp", check_exists: 1 },
  ]) {
    const result = await call(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(result.payload.error.code, "INVALID_ARGUMENT", JSON.stringify(args));
  }
});
