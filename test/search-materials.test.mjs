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

function temporaryManifest(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-search-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "manifest.json");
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
  assert.deepEqual(new Set(all.results.map(row => row.source)), new Set(["site", "webclass", "moodle"]));

  const byCode = search({ query: "ＦＦ", course: "ｃ　１０２３" });
  assert.deepEqual(byCode, search({ query: "ff", course: "模擬 講義入門", source: "site" }));
  assert.deepEqual(byCode.results.map(row => row.path), [
    "/materials/handout.zip", "/materials/handout/src/example.v", "/materials/Notes Ａ.pdf", "/materials/slides_ab12.tex",
  ]);

  assert.deepEqual(search({ query: "ＮＯＴＥＳ a.PDF", source: "site" }), {
    ok: true, count: 1, results: [{
      item_id: sampleEntry.item_id, source: "site", course_code: "C1023", course_name: "模擬講義入門",
      title: sampleEntry.title, file_name: "Notes Ａ.pdf", path: "/materials/Notes Ａ.pdf", fetched_at, actor: "codex",
    }],
  });
  assert.equal(search({ query: "slides.tex" }).results[0].file_name, "slides_ab12.tex");
  assert.equal(search({ query: "example.v" }).results[0].path, "/materials/handout/src/example.v");
  assert.deepEqual(search({ query: "slides.tex", source: "moodle" }), { ok: true, count: 0, results: [] });
  assert.deepEqual(search({ query: "unmatched" }), { ok: true, count: 0, results: [] });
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
  assert.deepEqual(search(), { ok: true, count: 0, results: [] });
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
