import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listCourses, listItems, resolveItems } from "../src/index.mjs";

const COURSE_URL = "https://courses.example.test/sample-course/";
const indexPage = (theme) => `
  <table>
    <tr><th>回 / No.</th><th>テーマ</th><th>内容</th><th>スライド</th></tr>
    <tr><td>010 (2026/12/02)</td><td>${theme}</td><td></td>
        <td><a href="10-flip-flop.tex#slides">tex</a></td></tr>
  </table>
  <a href="10-flip-flop.tex">duplicate</a>
  <a href="SpringCPU.pdf">春休みの自由練習</a>
  <a href="index-2022.html">旧版</a>
  <a href="https://example.org/foreign.pdf">foreign</a>
  <a href="../other/foreign.pdf">out of scope</a>
  <a href="sample.pdf?action=submit">action</a>
  <!-- <a href="hidden.pdf">コメント</a> -->
`;

test("site lists stable per-file IDs and uses shared resolve, layout, and ledger", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "university-fetch-site-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const manifestPath = path.join(tmp, "manifest.json");
  const destRoot = path.join(tmp, "materials");
  fs.mkdirSync(destRoot, { recursive: true });
  let requests = 0;
  let theme = "順序回路：ラッチとフリップフロップ";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests++;
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    if (url === COURSE_URL) return new Response(indexPage(theme));
    assert.equal(url, COURSE_URL + "10-flip-flop.tex");
    return new Response("\\documentclass{article}\n", { headers: { "Content-Type": "text/plain" } });
  });

  const courses = await listCourses({ source: "site" });
  assert.ok(courses.courses.some((course) => course.course_code === "C1023"));
  const listed = await listItems({ source: "site", course: "C1023", manifestPath, courseMapPath: fixtureMapPath });
  assert.deepEqual(listed.items.map((item) => [item.type, item.section, item.already_fetched]), [
    ["tex", "第10回", false],
    ["pdf", "", false],
  ]);
  const [tex, supplement] = listed.items;
  assert.match(tex.item_id, /^site:C1023:[a-f0-9]{12}$/);
  assert.equal(tex.url, COURSE_URL + "10-flip-flop.tex");

  theme = "名称を更新";
  const resolved = await resolveItems({
    source: "site", course: COURSE_URL, itemIds: [tex.item_id, "missing"], manifestPath,
  });
  assert.equal(resolved.resolved.length, 1);
  assert.equal(resolved.partial, true);
  assert.equal(resolved.resolved[0].item_id, tex.item_id);
  assert.match(resolved.resolved[0].title, /名称を更新/);
  assert.equal(resolved.warnings[0].code, "ITEM_NOT_FOUND");
  assert.equal(resolved.safety_audit.mutating_requests_attempted, 0);

  const result = await fetchItems({ resolvedItems: resolved, manifestPath, courseMapPath: fixtureMapPath, destRoot });
  assert.deepEqual(result.summary, { success: 1, skipped_duplicate: 0, failed: 0 });
  const texPath = path.join(destRoot, "模擬講義入門", "第10回", "10-flip-flop.tex");
  assert.equal(result.results[0].artifacts[0].path, texPath);
  assert.equal(fs.readFileSync(texPath, "utf8"), "\\documentclass{article}\n");
  const retry = await fetchItems({ resolvedItems: resolved, manifestPath, courseMapPath: fixtureMapPath, destRoot });
  assert.equal(retry.summary.skipped_duplicate, 1);
  assert.equal(requests, 3);

  const refreshed = await listItems({ source: "site", course: "模擬講義入門", manifestPath, courseMapPath: fixtureMapPath });
  assert.equal(refreshed.items[0].already_fetched, true);
  assert.equal(refreshed.items[1].item_id, supplement.item_id);
});

test("site validates the configured course and confines fetch artifacts before network access", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "university-fetch-site-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network request"));
  const manifestPath = path.join(tmp, "manifest.json");
  await assert.rejects(listItems({
    source: "site", course: "https://example.org/", manifestPath,
  }), { code: "UNMAPPED_COURSE" });
  const result = await fetchItems({
    resolvedItems: [{
      item_id: "site:C1023:test",
      source: "site",
      course_code: "C1023",
      course_name: "模擬講義入門",
      resolved_type: "single_file",
      artifacts: [{ name: "foreign.pdf", url: "https://example.org/foreign.pdf" }],
    }],
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot: tmp,
  });
  assert.equal(result.results[0].reason, "SAFETY_VIOLATION");
  assert.equal(network.mock.callCount(), 0);
  assert.equal(fs.existsSync(manifestPath), false);
});
