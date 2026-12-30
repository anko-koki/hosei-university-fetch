import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UniversityFetchError, listFacultyNews, getFacultyNewsItem } from "../src/index.mjs";
import { createMcpHandler, MCP_TOOLS } from "../src/mcp/server.mjs";

const info = { faculty: "理工学部", source: "info" };
const cis = { faculty: "情報科学部", year: 2026 };
const html = body => new Response(body, { headers: { "Content-Type": "text/html; charset=UTF-8" } });
const redirect = location => new Response(null, { status: 302, headers: { location } });
const cms = (...rows) => html(`<ul class="list-cmn-news">${rows.join("")}</ul>`);
const row = (id, day = "01", tag = "広報課", url = `/riko/info/article-${id}`) =>
  `<li class="item"><a class="link" href="${url}"><p class="text">お知らせ ${id}</p>
   <ul class="list-cmn-tag"><li>2026年04月${day}日</li><li class="item-tag">${tag}</li></ul></a></li>`;
const archive = (...rows) => html(`<div class="entries entries--archive">${rows.join("")}</div>`);
const post = (id, classes, url = "/info/students/guidance/") =>
  `<article class="row l_news ${classes}" data-item-url="${url}" data-uuid="${id}" data-secret="0">
   <a href="${url}"><span class="l_news_category">学部</span><time datetime="2026-09-01T10:00:00+09:00"></time>
   <time datetime="2026-10-10"></time><h1 class="l_news_title">履修登録 ${id}</h1></a></article>`;

async function setup(t, respond) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faculty-news-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cacheDir = path.join(root, "cache");
  /** @type {string[][]} */
  const calls = new Array();
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const parsed = new URL(url);
    calls.push([parsed.href, options.method, options.redirect, options.credentials]);
    return respond(parsed.pathname, calls.length);
  });
  const list = args => listFacultyNews({ ...args, cacheDir });
  const detail = args => getFacultyNewsItem({ ...args, cacheDir });
  return { list, detail, calls, cacheDir };
}

test("MCP advertises 15 faculties and round-trips detail_args with audited read-only handlers", async t => {
  const { list, detail, calls } = await setup(t, p => p === "/riko/info/" ? cms(row(1)) :
    html(`<h1 class="ttl-hero-detail">お知らせ</h1><div class="contents"><section class="sec-cmn">
      <p>履修<br>案内</p><a href="../file.pdf">資料</a><a href="/guide/">説明</a>
      <script>ignore()</script></section></div><footer>ignore</footer>`));
  const { handleMessage } = createMcpHandler({ handlers: { listFacultyNews: list, getFacultyNewsItem: detail } });
  const call = async (name, args) => {
    const response = await handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    });
    assert.ok(response);
    return JSON.parse(response.result.content[0].text);
  };
  const names = ["list_faculty_news", "get_faculty_news_item"];
  for (const name of names) {
    const tool = MCP_TOOLS.find(tool => tool.name === name);
    assert.ok(tool);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(new Set(tool.inputSchema.properties.faculty.enum).size, 15);
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const bad of [{ cacheDir: "/tmp" }, { url: "https://example.org/" }, { "token=FAKEVALUE": 1 }]) {
      const result = await call(name, { ...info, ...bad });
      assert.equal(result.error.code, "INVALID_ARGUMENT");
      assert.doesNotMatch(JSON.stringify(result), /FAKEVALUE/);
    }
  }
  assert.equal(calls.length, 0);
  const page = await call(names[0], info);
  const item = await call(names[1], page.items[0].detail_args);
  assert.equal(item.ok, true);
  assert.equal(item.item_id, page.items[0].item_id);
  assert.match(item.text, /^履修\n案内/);
  assert.doesNotMatch(item.text, /ignore/);
  assert.equal(item.attachments[0].url, "https://www.hosei.ac.jp/riko/file.pdf");
  assert.equal(item.links[0].url, "https://www.hosei.ac.jp/guide/");
  assert.deepEqual(item.cache, { list: "hit", detail: "miss" });
  assert.equal(item.safety_audit.total_requests, 1);
  assert.equal(item.safety_audit.mutating_requests_attempted, 0);
  assert.equal((await detail(page.items[0].detail_args)).cache.detail, "hit");
  assert.equal(calls.length, 2);
});

test("rejects malformed arguments and secret-like values before any HTTP or cache access", async t => {
  const { list, detail, calls, cacheDir } = await setup(t, () => cms());
  for (const bad of [{ faculty: "toString" }, { faculty: "token=FAKEVALUE" }, { ...info, source: null },
    { ...info, audience: ["students"] }, { ...cis, year: "2026" }, { ...cis, year: 2100 },
    { ...cis, source: "both" }, { ...info, year: 2026 }, { ...info, refresh: 1 }, { ...info, max_items: 501 },
    { ...info, max_items: 0 }, { ...info, query: "password=FAKEVALUE" }]) {
    await assert.rejects(list(bad), e => e instanceof UniversityFetchError && e.code === "INVALID_ARGUMENT" && !JSON.stringify(e).includes("FAKEVALUE"));
  }
  for (const item_id of ["https://www.hosei.ac.jp/", "token=FAKEVALUE", "faculty-news:" + "a".repeat(64) + "\n"]) {
    await assert.rejects(detail({ ...info, item_id }), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(calls.length, 0);
  await assert.rejects(fs.stat(cacheDir), { code: "ENOENT" });
});

test("CMS merges and sorts before limiting, unions student evidence and deduplicates by canonical URL", async t => {
  const { list, calls } = await setup(t, p => {
    if (p.endsWith("/important/")) return cms(row(4, "04"));
    if (p.includes("/zaigakusei/")) return cms(row(2, "02", "事務", "/riko/info/article-2/"));
    return cms(row(1), row(2, "02"), row(3, "03", "在学生・保護者の方へ"));
  });
  const all = await list({ faculty: info.faculty, max_items: 2 });
  assert.equal(all.total, 4);
  assert.equal(all.count, 2);
  assert.equal(all.truncated, true);
  assert.deepEqual(all.items.map(i => i.date), ["2026-04-04", "2026-04-03"]);
  const students = await list({ faculty: info.faculty, audience: "students" });
  assert.equal(students.count, 3);
  assert.equal(students.items[0].item_id, all.items[0].item_id);
  assert.deepEqual(students.items[2].sources, ["info", "zaigakusei"]);
  assert.deepEqual(students.items[2].tags, ["広報課", "事務"]);
  assert.equal(calls.length, 3);
  assert.equal(students.partial, false);
});

test("CIS follows year and slash redirects, uses publication time, classes and UUID, never fetches PDFs", async t => {
  const { list, detail, calls } = await setup(t, p => {
    if (p === "/news/") return redirect("/news/2026");
    if (p === "/news/2026") return redirect("/news/2026/");
    return archive(post(1, "l_cis l_internal", "/wp-content/uploads/test.PDF"),
      post(2, "l_common l_internal"), post(3, "l_gs l_general"), post(4, "l_cis l_general"));
  });
  const result = await list({ faculty: cis.faculty, audience: "students" });
  assert.equal(result.year, 2026);
  assert.equal(result.total, 2);
  assert.equal(result.items[0].date, "2026-09-01");
  assert.equal(result.items[1].organization, "l_common");
  assert.equal(result.items[0].visibility, "l_internal");
  const all = await list(cis);
  assert.equal(all.total, 4);
  assert.equal(new Set(all.items.map(i => i.item_id)).size, 4);
  const file = await detail(result.items[0].detail_args);
  assert.equal(file.text, null);
  assert.equal(file.attachments[0].extension, "pdf");
  assert.equal(file.safety_audit.total_requests, 0);
  assert.equal(calls.length, 3);
  for (const [url, ...opts] of calls) {
    assert.match(url, /^https:\/\/cis\.hosei\.ac\.jp\/news\//);
    assert.deepEqual(opts, ["GET", "manual", "omit"]);
  }
});

test("CIS body excludes forms, discards unsafe links and redacts secrets before caching", async t => {
  const { list, detail, calls, cacheDir } = await setup(t, p => p.startsWith("/news/") ?
    archive(post(1, "l_cis l_internal"), post(2, "l_common l_internal", "/news/?token=FAKEVALUE")) :
    html(`<article><div class="entry__content"><p>登録方法</p><p>password=FAKEVALUE</p>
      <a href="/mail?%2574oken%253DFAKEVALUE">秘密</a><a href="/abc.pdf">添付</a>
      <a href="https://example.org/info">参考</a><form>FAKEVALUE</form></div></article>`));
  const r = await list(cis);
  assert.equal(r.warnings[0].failed_rows, 1);
  const d = await detail(r.items[0].detail_args);
  assert.match(d.text, /登録方法/);
  assert.equal(d.partial, true);
  assert.equal(d.links.length, 1);
  assert.equal(d.attachments.length, 1);
  assert.equal(d.warnings.at(-1).count, 1);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify([r, d]), /FAKEVALUE/);
  for (const name of await fs.readdir(cacheDir)) {
    assert.doesNotMatch(await fs.readFile(path.join(cacheDir, name), "utf8"), /FAKEVALUE|<article>/);
  }
});

test("recognizes empty lists and filtered zero, rejects missing markup and all-row failure", async t => {
  const responses = [cms(), archive(post(1, "l_cis l_general")), html("<main>Maintenance</main>"), cms(row(1, "31")),
    archive(post(1, "l_internal")), archive(post(2, "l_cis l_general").replace('data-secret="0"', 'data-secret="1"'))];
  const { list } = await setup(t, () => responses.shift());
  assert.equal((await list(info)).count, 0);
  const { count, partial } = await list({ ...cis, audience: "students", refresh: true });
  assert.equal(count, 0);
  assert.equal(partial, false);
  for (const args of [info, info, cis, cis]) {
    await assert.rejects(list({ ...args, refresh: true }), { code: "FACULTY_NEWS_UNAVAILABLE" });
  }
});

test("reports partial row and source failures, never presents unverified zero or missing detail", async t => {
  const { list, detail } = await setup(t, p => p === "/riko/info/" ? cms(row(1), "<li>unknown</li>") :
    new Response(null, { status: 404 }));
  const partial = await list({ faculty: info.faculty });
  assert.equal(partial.count, 1);
  assert.equal(partial.partial, true);
  assert.equal(partial.warnings[0].failed_rows, 1);
  assert.equal(partial.warnings[1].source, "important");
  assert.equal(partial.warnings[1].reason, "not_found");
  await assert.rejects(list({ ...info, audience: "students" }), { code: "FACULTY_NEWS_UNAVAILABLE" });
  await assert.rejects(detail({ ...info, item_id: "faculty-news:" + "f".repeat(64) }), { code: "FACULTY_NEWS_UNAVAILABLE" });
});

test("blocks untrusted redirects before sending a second request and sanitizes audit and errors", async t => {
  const targets = ["http://www.hosei.ac.jp/riko/info/", "https://www.hosei.ac.jp.example.org/riko/info/",
    "https://user:FAKEVALUE@www.hosei.ac.jp/riko/info/", "https://www.hosei.ac.jp:444/riko/info/",
    "/login/", "/riko/info/?token=FAKEVALUE", "/riko/info/article-123/", "/riko/info/file.pdf",
    "https://cis.hosei.ac.jp/news/2026/"];
  const { list, calls } = await setup(t, (_, n) => redirect(targets[n - 1]));
  for (const [index] of targets.entries()) {
    await assert.rejects(list({ ...info, refresh: true }), e => {
      assert.ok(e instanceof UniversityFetchError);
      assert.equal(e.code, "FACULTY_NEWS_UNAVAILABLE");
      assert.equal(e.details.safety_audit.blocked_requests.length, 1);
      assert.doesNotMatch(JSON.stringify(e), /FAKEVALUE/);
      return true;
    });
    assert.equal(calls.length, index + 1);
  }
});

test("detail only resolves listed IDs, rejects unrelated links, attachment responses and unrecognized bodies", async t => {
  const responses = [cms(row(1), row(2, "01", "広報", "https://external.example/news/")),
    redirect("/riko/info/article-1/"), html("<main>login</main>"), cms(row(1)), new Response("pdf", { headers: { "Content-Type": "application/pdf" } })];
  const { list, detail, calls } = await setup(t, () => responses.shift());
  const page = await list(info);
  await assert.rejects(detail({ ...info, item_id: "faculty-news:" + "a".repeat(64) }), { code: "ITEM_NOT_FOUND" });
  await assert.rejects(detail(page.items[1].detail_args), { code: "UNSUPPORTED_NEWS_LINK" });
  assert.equal(calls.length, 1);
  await assert.rejects(detail(page.items[0].detail_args), { code: "FACULTY_NEWS_UNAVAILABLE" });
  assert.equal(calls.length, 3);
  await assert.rejects(detail({ ...page.items[0].detail_args, refresh: true }), { code: "FACULTY_NEWS_UNAVAILABLE" });
  assert.equal(calls.length, 5);
});

test("cache coalesces requests, writes private atomic files, expires, refreshes and recovers from corruption", async t => {
  const { list, calls, cacheDir } = await setup(t, (_, n) => cms(row(n)));
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  await Promise.all([list(info), list(info)]);
  assert.equal(calls.length, 1);
  assert.equal((await list(info)).cache.info, "hit");
  assert.equal((await fs.stat(cacheDir)).mode & 0o777, 0o700);
  const files = await fs.readdir(cacheDir);
  assert.equal(files.length, 1);
  const file = path.join(cacheDir, files[0]);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  clock.mock.mockImplementation(() => now + 30 * 60_000);
  assert.equal((await list(info)).items[0].title, "お知らせ 2");
  assert.equal((await list({ ...info, refresh: true })).items[0].title, "お知らせ 3");
  await fs.writeFile(file, "{");
  assert.equal((await list(info)).items[0].title, "お知らせ 4");
});

test("transport failures do not leak into retry cache and are retried after five minutes", async t => {
  const { list, calls, cacheDir } = await setup(t, (_, n) => {
    if (n === 1) throw new Error("password=FAKEVALUE");
    return cms(row(1));
  });
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  for (const state of ["miss", "hit"]) {
    await assert.rejects(list(info), e => e instanceof UniversityFetchError && e.details.cache.info === state && !JSON.stringify(e).includes("FAKEVALUE"));
  }
  assert.equal(calls.length, 1);
  assert.doesNotMatch(await fs.readFile(path.join(cacheDir, (await fs.readdir(cacheDir))[0]), "utf8"), /FAKEVALUE/);
  clock.mock.mockImplementation(() => now + 5 * 60_000);
  assert.equal((await list(info)).count, 1);
});

test("does not follow a different archive year or an article redirect to a file", async t => {
  const { list, detail, calls } = await setup(t, p => {
    if (p === "/news/2026/") return redirect("/news/2025/");
    if (p === "/riko/info/") return cms(row(1));
    return redirect("/files/test.pdf");
  });
  await assert.rejects(list(cis), { code: "FACULTY_NEWS_UNAVAILABLE" });
  const page = await list(info);
  await assert.rejects(detail(page.items[0].detail_args), { code: "FACULTY_NEWS_UNAVAILABLE" });
  assert.deepEqual(calls.map(([url]) => new URL(url).pathname), ["/news/2026/", "/riko/info/", "/riko/info/article-1"]);
});

test("redacts multiline password labels, colon secrets and double-encoded auth links from output and cache", async t => {
  const { list, detail, cacheDir } = await setup(t, p => p.startsWith("/news/") ?
    archive(post(1, "l_cis l_internal")) :
    html(`<article><div class="entry__content">
      <p>案内本文</p>
      <p>password=<br>TEST_A</p>
      <p>password: TEST_B</p>
      <a href="?%2561uth=TEST_C">参考</a>
      <a href="https://example.org/public">公開リンク</a>
    </div></article>`));
  const page = await list(cis);
  const item = await detail(page.items[0].detail_args);
  assert.match(item.text, /案内本文/);
  assert.deepEqual(item.links.map(l => l.url), ["https://example.org/public"]);
  assert.equal(item.warnings.at(-1).code, "FACULTY_NEWS_LINKS_SKIPPED");
  assert.equal(item.warnings.at(-1).count, 1);
  assert.doesNotMatch(JSON.stringify(item), /TEST_A|TEST_B|TEST_C/);
  for (const name of await fs.readdir(cacheDir)) {
    assert.doesNotMatch(await fs.readFile(path.join(cacheDir, name), "utf8"), /TEST_A|TEST_B|TEST_C/);
  }
});

test("CIS ignores articles outside .entries--archive and counts unknown archive children as parse failures", async t => {
  const sidebar = `<aside>${post(99, "l_common l_general")}</aside>`;
  const responses = [
    html(`${sidebar}<div class="entries entries--archive"><div class="new-card">changed</div></div>`),
    html(`${sidebar}<main>no archive container</main>`),
    html(`${sidebar}<div class="entries entries--archive">${post(1, "l_cis l_internal")}<div class="new-card">changed</div></div>`),
  ];
  const { list } = await setup(t, () => responses.shift());
  await assert.rejects(list({ ...cis, audience: "students", refresh: true }), { code: "FACULTY_NEWS_UNAVAILABLE" });
  await assert.rejects(list({ ...cis, audience: "students", refresh: true }), { code: "FACULTY_NEWS_UNAVAILABLE" });
  const partial = await list({ ...cis, audience: "students", refresh: true });
  assert.equal(partial.count, 1);
  assert.equal(partial.partial, true);
  assert.equal(partial.warnings[0].code, "FACULTY_NEWS_PARTIAL");
  assert.equal(partial.warnings[0].failed_rows, 1);
});

test("CIS current-year redirect refresh updates the canonical year cache used by detail lookup", async t => {
  let updated = false;
  const { list, detail } = await setup(t, p => {
    if (p === "/news/") return redirect("/news/2026/");
    if (p === "/news/2026/") return updated ? archive(post(10, "l_cis l_internal")) : archive();
    return html(`<article><div class="entry__content"><p>最新の履修案内</p></div></article>`);
  });
  assert.equal((await list(cis)).count, 0);
  updated = true;
  const refreshed = await list({ faculty: cis.faculty, audience: "students", refresh: true });
  assert.equal(refreshed.count, 1);
  const item = await detail(refreshed.items[0].detail_args);
  assert.equal(item.ok, true);
  assert.equal(item.cache.list, "hit");
  assert.match(item.text, /最新の履修案内/);
});

test("same-list deduplication preserves student evidence regardless of row order in CMS and CIS", async t => {
  const { list } = await setup(t, p => {
    if (p === "/riko/info/") return cms(row(1, "01", "広報課"), row(1, "01", "在学生"));
    if (p === "/riko/zaigakusei/info/") return cms();
    return archive(post(1, "l_cis l_general"), post(1, "l_cis l_internal"));
  });
  const cmsStudents = await list({ ...info, audience: "students" });
  assert.equal(cmsStudents.count, 1);
  assert.equal(cmsStudents.items[0].students, true);
  assert.deepEqual(cmsStudents.items[0].tags, ["広報課", "在学生"]);
  const cisStudents = await list({ ...cis, audience: "students" });
  assert.equal(cisStudents.count, 1);
  assert.equal(cisStudents.items[0].students, true);
  assert.equal(cisStudents.items[0].visibility, "l_internal");
});

test("detail_args from student-filtered CMS list preserves students=true on detail retrieval", async t => {
  const { list, detail } = await setup(t, p => {
    if (p === "/riko/info/") return cms(row(1, "01", "広報課"));
    if (p === "/riko/zaigakusei/info/") return cms(row(1, "01", "事務"));
    return html(`<h1 class="ttl-hero-detail">お知らせ</h1><div class="contents"><section class="sec-cmn"><p>本文</p></section></div>`);
  });
  const students = await list({ ...info, audience: "students" });
  assert.equal(students.count, 1);
  assert.equal(students.items[0].students, true);
  assert.equal(students.items[0].detail_args.source, "zaigakusei");
  const item = await detail(students.items[0].detail_args);
  assert.equal(item.students, true);
  assert.deepEqual(item.sources, ["zaigakusei"]);
});

test("concurrent cache misses coalesce even when fs.readFile is delayed", async t => {
  const { list, calls } = await setup(t, () => cms(row(1)));
  const originalReadFile = fs.readFile;
  let releaseFirst;
  let firstStarted = false;
  t.mock.method(fs, "readFile", async (...args) => {
    if (!firstStarted) {
      firstStarted = true;
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return originalReadFile(...args);
  });
  const p1 = list(info);
  const p2 = list(info);
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls.length, 1);
  assert.equal(r1.count, 1);
  assert.equal(r2.count, 1);
});

test("student tag matching rejects negated exclusion labels", async t => {
  const { list } = await setup(t, p => p === "/riko/info/"
    ? cms(row(1, "01", "在学生以外"), row(2, "02", "在学生を除く"), row(3, "03", "在学生・保護者の方へ"))
    : cms());
  const students = await list({ ...info, audience: "students" });
  assert.equal(students.count, 1);
  assert.equal(students.items[0].title, "お知らせ 3");
});

test("UNSUPPORTED_NEWS_LINK preserves list partial warnings in error details and MCP response", async t => {
  const { list, detail } = await setup(t, () =>
    cms(row(1, "01", "広報課", "https://external.example/news/"), "<li>broken</li>"));
  const { handleMessage } = createMcpHandler({ handlers: { listFacultyNews: list, getFacultyNewsItem: detail } });
  const page = await list(info);
  assert.equal(page.warnings[0].code, "FACULTY_NEWS_PARTIAL");
  const response = await handleMessage({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "get_faculty_news_item", arguments: page.items[0].detail_args },
  });
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "UNSUPPORTED_NEWS_LINK");
  assert.equal(payload.error.warnings[0].code, "FACULTY_NEWS_PARTIAL");
  assert.equal(payload.warnings[0].code, "FACULTY_NEWS_PARTIAL");
});

test("redacts secret anchor/attachment labels, bracketed/split secrets, client_secret and double-encoded signature", async t => {
  const { list, detail, cacheDir } = await setup(t, p => p.startsWith("/news/") ?
    archive(post(1, "l_cis l_internal")) :
    html(`<article><div class="entry__content">
      <p>公開本文</p>
      <p>password=<br><a href="/docs/">TEST_ANCHOR</a></p>
      <p>password:<br><a href="/docs/a.pdf">TEST_PDF</a></p>
      <p>password=<br><a href="/docs/b.pdf"><img alt="TEST_IMG_ALT"></a></p>
      <p>【password: TEST_BRACKET】</p>
      <p>password<br>=TEST_BREAK</p>
      <p>client_secret: TEST_CLIENT</p>
      <a href="/docs?%2573ignature=TEST_SIG">doc</a>
      <a href="https://example.org/safe">安全リンク</a>
    </div></article>`));
  const page = await list(cis);
  const item = await detail(page.items[0].detail_args);
  assert.match(item.text, /公開本文/);
  assert.equal(item.links.find(l => l.url === "https://cis.hosei.ac.jp/docs/").text, "[REDACTED]");
  assert.equal(item.attachments.find(a => a.url === "https://cis.hosei.ac.jp/docs/a.pdf").text, "[REDACTED]");
  assert.equal(item.attachments.find(a => a.url === "https://cis.hosei.ac.jp/docs/b.pdf").text, "[REDACTED]");
  assert.equal(item.links.find(l => l.url === "https://example.org/safe").text, "安全リンク");
  assert.equal(item.warnings.at(-1).code, "FACULTY_NEWS_LINKS_SKIPPED");
  assert.equal(item.warnings.at(-1).count, 1);
  const forbidden = /TEST_ANCHOR|TEST_PDF|TEST_IMG_ALT|TEST_BRACKET|TEST_BREAK|TEST_CLIENT|TEST_SIG/;
  assert.doesNotMatch(JSON.stringify(item), forbidden);
  for (const name of await fs.readdir(cacheDir)) {
    assert.doesNotMatch(await fs.readFile(path.join(cacheDir, name), "utf8"), forbidden);
  }
});

test("ignores legacy v1 cache entries so pre-fix secrets are never served from cache", async t => {
  const { createHash } = await import("node:crypto");
  const sha = text => createHash("sha256").update(text).digest("hex");
  const { list, detail, calls, cacheDir } = await setup(t, p => p.startsWith("/news/") ?
    archive(post(1, "l_cis l_internal")) :
    html(`<article><div class="entry__content"><p>安全な本文</p><p>password: TEST_B</p></div></article>`));
  const page = await list(cis);
  // Seed a legacy v1 cache file containing unsanitized secret values for the article URL.
  const articleUrl = "https://cis.hosei.ac.jp/info/students/guidance/";
  const v1Key = sha("faculty-news-v1:" + articleUrl);
  const v1Value = {
    text: "TEST_A\npassword: TEST_B",
    links: [{ url: "https://cis.hosei.ac.jp/?%2561uth=TEST_C", text: "参考" }],
    attachments: [],
    skipped_links: 0,
    fetched_at: new Date().toISOString(),
  };
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(cacheDir, v1Key + ".json"),
    JSON.stringify({ key: v1Key, value: v1Value, checksum: sha(v1Key + JSON.stringify(v1Value)) }),
    { mode: 0o600 }
  );
  const item = await detail(page.items[0].detail_args);
  assert.equal(item.cache.detail, "miss");
  assert.equal(calls.length, 2);
  assert.match(item.text, /安全な本文/);
  assert.doesNotMatch(JSON.stringify(item), /TEST_A|TEST_B|TEST_C/);
});

test("CIS cache stays synchronized bidirectionally and normalizes trailing slashes on redirect targets", async t => {
  let version = 1;
  let slashless = false;
  const { list, detail } = await setup(t, p => {
    if (p === "/news/") return redirect(slashless ? "/news/2026" : "/news/2026/");
    if (p === "/news/2026" || p === "/news/2026/") return archive(post(version, "l_cis l_internal"));
    return html(`<article><div class="entry__content"><p>記事本文 ${version}</p></div></article>`);
  });
  // Reverse direction: /news/ -> /news/2026/ refresh -> /news/ must see v2.
  const first = await list({ faculty: cis.faculty });
  assert.equal(first.items[0].title, "履修登録 1");
  version = 2;
  await list({ ...cis, refresh: true });
  const current = await list({ faculty: cis.faculty });
  assert.equal(current.cache.cis, "hit");
  assert.equal(current.items[0].title, "履修登録 2");
  const d2 = await detail(current.items[0].detail_args);
  assert.equal(d2.ok, true);
  assert.equal(d2.cache.list, "hit");
  // Slashless redirect target /news/ -> /news/2026 (200) shares canonical /news/2026/ cache.
  slashless = true;
  version = 3;
  const refreshed = await list({ faculty: cis.faculty, refresh: true });
  assert.equal(refreshed.items[0].title, "履修登録 3");
  const d3 = await detail(refreshed.items[0].detail_args);
  assert.equal(d3.ok, true);
  assert.equal(d3.cache.list, "hit");
  assert.equal(d3.title, "履修登録 3");
});

test("prevents stale non-refresh fetch from overwriting newer refresh and coalesces concurrent CIS current/year fetches", async t => {
  let releaseStale;
  let staleEntered;
  const staleReady = new Promise(resolve => { staleEntered = resolve; });
  let staleHit = false;
  const { list, calls } = await setup(t, async p => {
    if (p === "/riko/info/") {
      if (!staleHit) {
        staleHit = true;
        staleEntered();
        await new Promise(resolve => { releaseStale = resolve; });
        return cms(row(1));
      }
      return cms(row(2));
    }
    if (p === "/news/") return redirect("/news/2026/");
    if (p === "/news/2026/") {
      await new Promise(resolve => setTimeout(resolve, 15));
      return archive(post(1, "l_cis l_internal"));
    }
    return cms();
  });
  const stalePromise = list(info);
  await staleReady;
  const refreshResult = await list({ ...info, refresh: true });
  assert.equal(refreshResult.items[0].title, "お知らせ 2");
  releaseStale();
  await stalePromise;
  const after = await list(info);
  assert.equal(after.cache.info, "hit");
  assert.equal(after.items[0].title, "お知らせ 2");

  const beforeCisCalls = calls.length;
  const [cur, yr] = await Promise.all([list({ faculty: cis.faculty }), list(cis)]);
  assert.equal(cur.count, 1);
  assert.equal(yr.count, 1);
  const cisPaths = calls.slice(beforeCisCalls).map(([u]) => new URL(u).pathname);
  assert.equal(cisPaths.filter(p => p === "/news/2026/").length, 1);
});

test("positive student tag allowlist rejects negated phrasing and accepts official student tags", async t => {
  const { list } = await setup(t, p => p === "/riko/info/"
    ? cms(
        row(1, "01", "在学生は対象外"),
        row(2, "02", "在学生（対象外）"),
        row(3, "03", "在学生を除きます"),
        row(4, "04", "在学生以外の方へ"),
        row(5, "05", "在学生・保護者の方へ"),
        row(6, "06", "在学生の方へ"),
        row(7, "07", "在学者向け")
      )
    : cms());
  const students = await list({ ...info, audience: "students" });
  assert.deepEqual(students.items.map(i => i.title), ["お知らせ 7", "お知らせ 6", "お知らせ 5"]);
});

test("canonical source priority keeps title and date consistent between merged list and detail", async t => {
  const { list, detail } = await setup(t, p => {
    if (p === "/riko/info/") {
      return cms(`<li class="item"><a class="link" href="/riko/info/article-1"><p class="text">通常版</p>
        <ul class="list-cmn-tag"><li>2026年04月01日</li><li class="item-tag">広報課</li></ul></a></li>`);
    }
    if (p === "/riko/important/") {
      return cms(`<li class="item"><a class="link" href="/riko/info/article-1"><p class="text">重要版</p>
        <ul class="list-cmn-tag"><li>2026年04月05日</li><li class="item-tag">広報課</li></ul></a></li>`);
    }
    return html(`<h1 class="ttl-hero-detail">重要版</h1><div class="contents"><section class="sec-cmn"><p>本文</p></section></div>`);
  });
  const merged = await list({ faculty: info.faculty, source: "both" });
  assert.equal(merged.count, 1);
  assert.equal(merged.items[0].title, "重要版");
  assert.equal(merged.items[0].date, "2026-04-05");
  assert.equal(merged.items[0].detail_args.source, "important");
  const item = await detail(merged.items[0].detail_args);
  assert.equal(item.title, merged.items[0].title);
  assert.equal(item.date, merged.items[0].date);
  assert.equal(item.students, true);
});

test("audience=students can return more total CMS items than audience=all because zaigakusei is added", async t => {
  const makeRows = (prefix, count, tagFn) =>
    Array.from({ length: count }, (_, i) => row(`${prefix}-${i + 1}`, "01", tagFn(i), `/riko/info/article-${prefix}-${i + 1}`));
  const { list } = await setup(t, p => {
    if (p === "/riko/info/") return cms(...makeRows("info", 120, i => i < 20 ? "在学生・保護者の方へ" : "広報課"));
    if (p === "/riko/important/") return cms(...makeRows("imp", 3, () => "広報課"));
    if (p === "/riko/zaigakusei/info/") return cms(...makeRows("zai", 196, () => "事務"));
    return cms();
  });
  const all = await list({ faculty: info.faculty, source: "both", audience: "all", max_items: 500 });
  const students = await list({ faculty: info.faculty, source: "both", audience: "students", max_items: 500 });
  assert.equal(all.total, 123);
  assert.equal(students.total, 219);
  assert.equal(students.partial, false);
  const tool = MCP_TOOLS.find(entry => entry.name === "list_faculty_news");
  assert.match(tool.inputSchema.properties.audience.description, /zaigakusei/i);
  assert.match(tool.inputSchema.properties.source.description, /zaigakusei/i);
});

test("H1: redacts indented, leading-break, image-only and multiline anchors from text, links, attachments and cache", async t => {
  const { list, detail, cacheDir } = await setup(t, p => p.startsWith("/news/") ?
    archive(post(1, "l_cis l_internal")) :
    html(`<article><div class="entry__content">
      <p>公開見出し</p>
      <p>password=<br><a href="/doc/">
        TEST_INDENT
      </a></p>
      <p>password:<br><a href="/doc.pdf"><br>TEST_PDF</a></p>
      <p>password=<br><a href="/alt.pdf">
        <img alt="TEST_ALT">
      </a></p>
      <p>password:<br><a href="/split.pdf">TEST_PART1<br>TEST_PART2</a></p>
      <p><a href="https://example.org/ok">通常リンク</a></p>
    </div></article>`));
  const page = await list(cis);
  const first = await detail(page.items[0].detail_args);
  const cached = await detail(page.items[0].detail_args);
  assert.equal(cached.cache.detail, "hit");
  const forbidden = /TEST_INDENT|TEST_PDF|TEST_ALT|TEST_PART1|TEST_PART2/;
  for (const res of [first, cached]) {
    assert.match(res.text, /公開見出し/);
    assert.equal(res.links.find(l => l.url === "https://cis.hosei.ac.jp/doc/").text, "[REDACTED]");
    assert.equal(res.links.find(l => l.url === "https://example.org/ok").text, "通常リンク");
    assert.equal(res.attachments.find(a => a.url === "https://cis.hosei.ac.jp/doc.pdf").text, "[REDACTED]");
    assert.equal(res.attachments.find(a => a.url === "https://cis.hosei.ac.jp/alt.pdf").text, "[REDACTED]");
    assert.equal(res.attachments.find(a => a.url === "https://cis.hosei.ac.jp/split.pdf").text, "[REDACTED]");
    assert.doesNotMatch(JSON.stringify(res), forbidden);
  }
  for (const name of await fs.readdir(cacheDir)) {
    assert.doesNotMatch(await fs.readFile(path.join(cacheDir, name), "utf8"), forbidden);
  }
});

test("H2: redacts unseparated camelCase and delimited secret keys across inline and multiline forms", async t => {
  const { list, detail, cacheDir } = await setup(t, p => p.startsWith("/news/") ?
    archive(post(1, "l_cis l_internal")) :
    html(`<article><div class="entry__content">
      <p>通常本文</p>
      <p>accessToken: TEST_ACCESS</p>
      <p>refreshToken:<br>TEST_REFRESH</p>
      <p>csrfToken: TEST_CSRF</p>
      <p>csrfmiddlewaretoken=TEST_MW</p>
      <p>clientSecret: TEST_CLIENT_CAMEL</p>
      <p>client_secret: TEST_CLIENT_SNAKE</p>
      <p>apiKey: TEST_APIKEY</p>
      <p>sessionId: TEST_SESSID</p>
    </div></article>`));
  const page = await list(cis);
  const item = await detail(page.items[0].detail_args);
  assert.match(item.text, /通常本文/);
  const forbidden = /TEST_ACCESS|TEST_REFRESH|TEST_CSRF|TEST_MW|TEST_CLIENT_CAMEL|TEST_CLIENT_SNAKE|TEST_APIKEY|TEST_SESSID/;
  assert.doesNotMatch(JSON.stringify(item), forbidden);
  for (const name of await fs.readdir(cacheDir)) {
    assert.doesNotMatch(await fs.readFile(path.join(cacheDir, name), "utf8"), forbidden);
  }
});

test("H3 & v3 cache: keeps image alt out of body boundaries, avoids HTML injection, and ignores legacy v2 cache", async t => {
  const { createHash } = await import("node:crypto");
  const sha = text => createHash("sha256").update(text).digest("hex");
  const { list, detail, calls, cacheDir } = await setup(t, p => p.startsWith("/news/") ?
    archive(post(1, "l_cis l_internal")) :
    html(`<article><div class="entry__content">
      <p><a href="/icon/"><img alt="<b>SafeIcon</b>"></a>通常段落</p>
      <p><a href="/doc-icon/"><img alt="Docs"></a>password=<br>TEST_MERGE</p>
    </div></article>`));
  const page = await list(cis);
  // Seed a legacy v2 cache entry containing leaked secret values for the article URL.
  const articleUrl = "https://cis.hosei.ac.jp/info/students/guidance/";
  const v2Key = sha("faculty-news-v2:" + articleUrl);
  const v2Value = {
    text: "Docspassword=\nTEST_MERGE\nTEST_V2_LEAK",
    links: [{ url: "https://cis.hosei.ac.jp/doc/", text: "TEST_INDENT" }],
    attachments: [],
    skipped_links: 0,
    fetched_at: new Date().toISOString(),
  };
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(cacheDir, v2Key + ".json"),
    JSON.stringify({ key: v2Key, value: v2Value, checksum: sha(v2Key + JSON.stringify(v2Value)) }),
    { mode: 0o600 }
  );
  const item = await detail(page.items[0].detail_args);
  assert.equal(item.cache.detail, "miss");
  assert.equal(calls.length, 2);
  assert.match(item.text, /通常段落/);
  assert.doesNotMatch(item.text, /SafeIcon/);
  assert.equal(item.links.find(l => l.url === "https://cis.hosei.ac.jp/icon/").text, "<b>SafeIcon</b>");
  const cached = await detail(page.items[0].detail_args);
  assert.equal(cached.cache.detail, "hit");
  for (const res of [item, cached]) {
    assert.doesNotMatch(JSON.stringify(res), /TEST_MERGE|TEST_V2_LEAK|TEST_INDENT/);
  }
  for (const name of await fs.readdir(cacheDir)) {
    if (name === v2Key + ".json") continue;
    assert.doesNotMatch(await fs.readFile(path.join(cacheDir, name), "utf8"), /TEST_MERGE|TEST_V2_LEAK|TEST_INDENT/);
  }
});
