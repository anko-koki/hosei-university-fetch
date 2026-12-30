import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getSyllabusInfo, searchSyllabus, getTimetable } from "../src/index.mjs";
import { parseSyllabus, readTimetableConfig } from "../src/layers/syllabus.mjs";
import { createMcpHandler, MCP_TOOLS } from "../src/mcp/server.mjs";
import { validatePeriod } from "../src/layers/syllabus-catalog.mjs";

const section = (label, body) => `<h3 class="subjectSubTitle active"><span class="jp">${label}</span>
  <span class="en">English</span></h3><div class="subjectDetail">${body}</div>`;
function page(code, grading = "課題（～50％）、試験（～50％）", extra = "") {
  return `<h2 class="subjectTitle"><div class="code">ABC</div><span class="jp">科目名</span><span class="en">Title</span></h2>
    <h3><span class="jp">担当　教員</span><span class="en">Teacher</span></h3>
    <table>${Object.entries({ 年度: 2026, 授業コード: code, 開講時期: "秋学期集中", 教室名称: "Lab-A" })
      .map(([k, v]) => `<tr><td><span class="jp">${k}</span></td><td>${v}</td></tr>`).join("")}</table>
    ${section("授業計画", "<p>注意書き</p><h4>第1回[対面/face to face]：復習：集合</h4><p>演習</p><h4>2[対面]：まとめ</h4>")}
    ${section("成績評価の方法と基準", `<p>${grading}</p>`)}
    ${section("テキスト（教科書）", "<p>上巻<br>下巻</p>")}
    ${section("参考書", "<p>特になし</p>")}
    ${section("学生が準備すべき機器他", "授業にPCを持ち込みます。")}${extra}`;
}

async function options(t) {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "uf-syllabus-"));
  t.after(() => rm(cacheDir, { force: true, recursive: true }));
  const { classes, year, term } = await readTimetableConfig();
  const listCourses = t.mock.fn(async () => ({
    courses: classes.filter(c => c.course_code !== "C1021").map(c => ({
      course_code: c.course_code === "C1089" ? "C1088" : c.course_code,
      course_name: `${c.course_name} (2026-秋学期)`,
      schedule_slots: c.weekday && c.period ? [{ weekday: c.weekday, period: c.period }] : [],
    })),
  }));
  return { cacheDir, courseMapPath: fixtureMapPath, year, term, listCourses };
}

function catalog(...rows) {
  return new Response(`<h2><span class="jp">（${rows.length}件）</span></h2><ul>` +
    rows.map(({ course_code, syllabus_id, course_name = "線形代数", year = 2026, label = "秋学期授業/Fall", faculty = "AK" }) =>
      `<li class="jp"><a href="preview.php?no_id=${syllabus_id}&amp;nendo=${year}&amp;gakubueng=${faculty}">
       <h3 class="subjectTitle"><span class="jp">${course_name}</span></h3><h4><span class="jp">教員 名</span></h4>
       <div class="subjectListSummary">
         <p><span class="item jp">授業コード</span><span class="en">Class code</span>：${course_code}</p>
         <p><span class="item jp">開講時期</span><span class="en">Term</span>：${label}</p>
       </div></a></li>`).join("") + "</ul>");
}

function codeSearch(url, classes) {
  const code = new URL(url).searchParams.get("kodo_2");
  return code && catalog(...classes.filter(c => c.course_code === code && c.syllabus_id).map(c => ({ ...c, faculty: c.syllabus_faculty })));
}

test("Japanese sections preserve qualifiers, session boundaries and complete source text", () => {
  const parse = html => parseSyllabus(html, { code: "C1017", year: 2026 }).info;
  const info = parse(page("C1017"));
  assert.equal(info.course_name, "科目名");
  assert.equal(info.instructor, "担当　教員");
  assert.deepEqual(info.grading.percentages, ["～50％", "～50％"]);
  assert.deepEqual(info.lesson_plan[0], { session: "第1回", format: "対面/face to face", theme: "復習：集合", description: "演習" });
  assert.equal(info.lesson_plan[1].theme, "まとめ");
  assert.equal(info.textbooks, "上巻\n下巻");
  assert.equal(info.references, "特になし");
  assert.ok(!("exam_scope" in info));
  assert.ok(!("exam_materials" in info));
  assert.ok(info.syllabus_text.includes("授業にPCを持ち込みます。"));
  const explicit = parse(page("C1017", "中間・期末で100%（期末試験：参照不可）。<br>未視聴多数は評価対象外。",
    section("試験範囲", "第2章") + section("授業の進め方と方法", "生成ＡＩは禁止。")));
  assert.deepEqual(explicit.grading.percentages, ["100%"]);
  assert.match(explicit.syllabus_text, /期末試験：参照不可/);
  assert.match(explicit.syllabus_text, /試験範囲\s+English\s+第2章/);
  assert.ok(explicit.notes.some(n => n.text.includes("生成ＡＩ")));
  assert.ok(explicit.notes.some(n => n.text.includes("評価対象外")));
  assert.deepEqual(parse(page("C1017", "小テストと最終テスト")).grading.percentages, []);
});

test("syllabus_text retains exam exceptions, scope continuations and line breaks across repeated headings", async t => {
  const opts = await options(t);
  const rules = ["試験は持込可。ただしスマホは禁止。", "試験範囲：第1章。第2章も含む。", "期末試験では\n教科書の持ち込み可。"];
  const html = page("C1015", rules[0], section("試験範囲", rules[1]) +
    section("試験範囲", rules[2].replace("\n", "<br>"))).replace("</table>",
    '<tr><td><span class="jp">備考（履修条件等）</span></td><td>持ち込み<br>原本のみ。</td></tr></table>');
  t.mock.method(globalThis, "fetch", async url => url.includes("kodo_2")
    ? catalog({ course_code: "C1015", syllabus_id: 9100006 }) : new Response(html));
  const result = await getSyllabusInfo({ ...opts, course: "C1015" });
  assert.equal(result.ok, true);
  const { syllabus_text } = result.courses[0];
  for (const rule of [...rules, "持ち込み\n原本のみ。"]) assert.ok(syllabus_text.includes(rule), rule);
});

test("course aliases, timetable and concurrent queries share GETs and retain timestamps for 24 hours", async t => {
  const opts = await options(t);
  const { classes } = await readTimetableConfig();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init.method, init.redirect]);
    const search = codeSearch(url, classes);
    if (search) return search;
    const id = new URL(url).searchParams.get("no_id");
    return new Response(page(classes.find(c => String(c.syllabus_id) === id).course_code));
  });
  const lookup = async course => (await getSyllabusInfo({ ...opts, course })).courses[0];
  const [first, same] = await Promise.all([lookup("模擬調査１"), lookup("moodle:503")]);
  assert.equal(first.course_code, "C1015");
  assert.equal(first.fetched_at, same.fetched_at);
  assert.ok(Number.isFinite(Date.parse(first.fetched_at)));
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0][0]).searchParams.get("kodo_2"), "C1015");
  assert.deepEqual(calls[0].slice(1), ["GET", "error"]);
  assert.deepEqual(calls.slice(1), [["https://syllabus.hosei.ac.jp/web/preview.php?no_id=9100006&nendo=2026&gakubueng=AK&t_mode=sp&radd=", "GET", "error"]]);
  now += 86400000 - 1;
  const cached = await lookup("c1015");
  assert.equal(cached.cache, "hit");
  assert.equal(cached.fetched_at, first.fetched_at);
  const timetable = await getTimetable({ date: "2026-12-03", cacheDir: opts.cacheDir });
  assert.equal(timetable.classes.find(c => c.course_code === "C1015").syllabus_cache, "hit");
  now++;
  assert.equal((await lookup("webclass:C1015")).cache, "miss");
  assert.equal((await lookup("C1088")).course_code, "C1089");
  assert.equal((await lookup("507")).course_code, "C1021");
  assert.equal((await lookup("模擬技術")).course_code, "C1021");
});

test("full term preserves partial failures, rejects a different class and retries after 15 minutes", async t => {
  const opts = await options(t);
  const { classes } = await readTimetableConfig();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async url => {
    const search = codeSearch(url, classes);
    if (search) return search;
    const id = new URL(url).searchParams.get("no_id");
    const entry = classes.find(c => String(c.syllabus_id) === id);
    if (entry.course_code === "C1015") return new Response(page("C1022"));
    if (entry.course_code === "C1011") return new Response("", { status: 503 });
    return new Response(page(entry.course_code));
  });
  const result = await getSyllabusInfo(opts);
  assert.equal(result.ok, false);
  assert.equal(result.courses.length, classes.length);
  const byCode = code => result.courses.find(c => c.course_code === code);
  assert.equal(byCode("C1016").error.code, "SYLLABUS_UNMAPPED");
  assert.equal(byCode("C1015").error.code, "SYLLABUS_UNAVAILABLE");
  assert.equal(byCode("C1015").grading, undefined);
  assert.match(byCode("C1011").error.message, /503/);
  assert.equal(byCode("C1021").lesson_plan.length, 2);
  assert.equal((await getSyllabusInfo({ ...opts, course: "all" })).safety_audit.total_requests, 0);
  now += 900000;
  // Two failed details and the negative C1016 search expire together.
  assert.equal((await getSyllabusInfo(opts)).safety_audit.total_requests, 3);
  assert.equal(opts.listCourses.mock.callCount(), 1);
});

test("read-only MCP rejects unsafe inputs and never fetches details for ambiguous or unmapped courses", async t => {
  const opts = await options(t);
  const tool = MCP_TOOLS.find(item => item.name === "get_syllabus_info");
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["course", "year", "term", "faculty_code", "syllabus_id"]);
  const { classes } = await readTimetableConfig();
  const fetch = t.mock.method(globalThis, "fetch", async url => codeSearch(url, classes) || new Response(page("C1015")));
  const { handleMessage } = createMcpHandler({ handlers: { getSyllabusInfo: args => getSyllabusInfo({ ...opts, ...args }) } });
  const call = async args => (await handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: tool.name, arguments: args } })).result;
  for (const args of [{ course: null }, { course: " " }, { course: "https://example.com" }, { cacheDir: "/" }, { courseMapPath: "/" },
    { course: "模擬調査１ (2026-春学期)" }, { year: null }, { year: "2026" }, { term: "winter" }, { syllabus_id: 1 }, { course: "C1015", syllabus_id: "../" }]) {
    assert.equal((await call(args)).isError, true);
  }
  const unmapped = JSON.parse((await call({ course: "サンプルシステム2" })).content[0].text);
  assert.equal(unmapped.courses[0].error.code, "SYLLABUS_UNMAPPED");
  const courseMapPath = path.join(opts.cacheDir, "mapping.json");
  await writeFile(courseMapPath, JSON.stringify({ base_dir: opts.cacheDir, courses: ["C1015", "C1011"].map(code =>
    ({ keys: ["webclass:" + code], names: ["同名"] })) }));
  await assert.rejects(getSyllabusInfo({ ...opts, courseMapPath, course: "同名" }), { code: "AMBIGUOUS_COURSE" });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(new URL(fetch.mock.calls[0].arguments[0]).searchParams.get("kodo_2"), "C1016");
  const success = JSON.parse((await call({ course: "C1015" })).content[0].text);
  assert.equal(success.ok, true);
  assert.equal(success.safety_audit.mutating_requests_attempted, 0);
});

test("WebClass drives new terms without carrying over old IDs, aliases, missing dates or dropped classes", async t => {
  const opts = await options(t);
  assert.deepEqual(validatePeriod({}, "2027-03-31"), { year: 2026, term: "fall" });
  assert.deepEqual(validatePeriod({}, "2027-04-01"), { year: 2027, term: "spring" });
  assert.deepEqual(validatePeriod({}, "2027-09-01"), { year: 2027, term: "fall" });
  const listCourses = t.mock.fn(async args => {
    assert.deepEqual(args, { source: "webclass", headed: false, env: undefined, runtimeConfig: undefined, port: undefined, profileDir: undefined });
    return { courses: [
      { course_code: "C1088", course_name: "新しい科目 (2027-春学期-月1)" },
      { course_code: "J0100", course_name: "旧年度 (2026-春学期)" },
      { course_code: "J0101", course_name: "別学期 (2027-秋学期)" },
      { course_code: "J0102", course_name: "不明" },
    ] };
  });
  const args = { ...opts, year: 2027, term: "spring", listCourses };
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    const params = new URL(url).searchParams;
    assert.equal(params.get("nendo"), "2027");
    if (params.get("kodo_2")) {
      assert.equal(params.get("kodo_2"), "C1088");
      return catalog({ course_code: "C1088", syllabus_id: 27, year: 2027, label: "春学期前半" });
    }
    return new Response(page("C1088").replace("2026", "2027").replace("秋学期", "春学期"));
  });
  const result = await getSyllabusInfo(args);
  assert.equal(result.ok, true);
  assert.deepEqual(result.courses.map(c => c.course_code), ["C1088"]);
  assert.equal(result.courses[0].enrollment_source, "webclass");
  assert.equal(result.courses[0].resolution, "catalog");
  assert.equal((await getSyllabusInfo({ ...args, course: "新しい科目" })).courses[0].syllabus_id, 27);
  assert.equal(listCourses.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 2);
});

test("MCP title search links to an exact non-enrolled class without LMS access, even for repeated codes", async t => {
  const { cacheDir, listCourses } = await options(t);
  const tool = MCP_TOOLS.find(item => item.name === "search_syllabus");
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.required, ["query"]);
  const { handleMessage } = createMcpHandler({ handlers: {
    searchSyllabus: args => searchSyllabus({ ...args, cacheDir }),
    getSyllabusInfo: args => getSyllabusInfo({ ...args, cacheDir, listCourses }),
  } });
  const call = async (name, args) => (await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: args } })).result;
  const rows = [
    { course_code: "C1022", syllabus_id: 9100015 },
    { course_code: "C1022", syllabus_id: 2604188 },
    { course_code: "C1022", syllabus_id: 2604189, label: "春学期授業" },
    { course_code: "C1022", syllabus_id: 9100004, year: 2025 },
    { course_code: "C1022", syllabus_id: 2604191, label: "不明" },
  ];
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    const { origin, searchParams } = new URL(url);
    assert.equal(origin, "https://syllabus.hosei.ac.jp");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    if (searchParams.has("kamokumei")) {
      assert.equal(searchParams.get("kamokumei"), "線形代数");
      return catalog(...rows);
    }
    if (searchParams.has("kodo_2")) return catalog(...rows);
    assert.equal(searchParams.get("no_id"), "9100015");
    return new Response(page("C1022"));
  });
  for (const args of [{}, { query: "  " }, { query: "a", cacheDir: "/" }, { query: "a", term: null },
    { query: "a", faculty: null }, { query: "a", faculty: "AK" }, { query: "a", faculty: "" }]) {
    assert.equal((await call(tool.name, args)).isError, true);
  }
  assert.equal(fetch.mock.callCount(), 0);
  const data = async (name, args) => JSON.parse((await call(name, args)).content[0].text);
  const result = await data(tool.name, { query: "線形代数", year: 2026 });
  assert.equal(result.candidates.length, 3);
  assert.equal(result.failed_rows, 1);
  assert.deepEqual(result.warnings, [{ code: "SYLLABUS_PARTIAL", failed_rows: 1, total: 5 }]);
  const candidate = result.candidates[0];
  assert.equal(candidate.instructor, "教員 名");
  assert.equal(candidate.faculty, "情報科学部");
  assert.equal(candidate.faculty_code, "AK");
  assert.equal(candidate.course_name, "線形代数");
  assert.deepEqual(candidate.detail_args, { course: "C1022", year: 2026, term: "fall", syllabus_id: 9100015, faculty_code: "AK" });
  const spring = await data(tool.name, { query: "線形代数", year: 2026, term: "spring" });
  assert.equal(spring.cache, "hit");
  assert.deepEqual(spring.candidates.map(c => c.syllabus_id), [2604189]);
  const details = async args => (await data("get_syllabus_info", { ...candidate.detail_args, ...args })).courses[0];
  const ambiguous = await details({ syllabus_id: undefined, faculty_code: undefined });
  assert.equal(ambiguous.error.code, "AMBIGUOUS_COURSE");
  assert.equal(ambiguous.error.failed_rows, 1);
  assert.equal((await details({ term: "spring" })).error.code, "SYLLABUS_UNMAPPED");
  assert.equal((await details({ course: "C1016" })).error.code, "SYLLABUS_UNMAPPED");
  const detail = await details({});
  assert.equal(detail.source_url, candidate.source_url);
  assert.equal(detail.course_code, "C1022");
  assert.ok(detail.syllabus_text.includes(detail.grading.text));
  assert.equal(fetch.mock.callCount(), 4);
  assert.equal(listCourses.mock.callCount(), 0);
});

test("faculty search sends the official option value, isolates caches and preserves unfiltered results", async t => {
  const { cacheDir } = await options(t);
  const tool = MCP_TOOLS.find(item => item.name === "search_syllabus");
  const choices = tool.inputSchema.properties.faculty.enum;
  assert.equal(new Set(choices).size, 57);
  for (const name of ["法学部", "グローバル教養学部", "デザイン工学部", "理工学部", "小金井共通"]) {
    assert.ok(choices.includes(name));
  }
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    const params = new URL(url).searchParams;
    requests.push(params.get("gakubu"));
    assert.equal(params.get("kamokumei"), "線形代数");
    assert.equal(params.has("gakubueng"), false);
    // Even if the catalog returns a mixed page, only return the requested faculty.
    return catalog(
      { course_code: "B2744", syllabus_id: 2603324, faculty: "AN", label: "春学期後半" },
      { course_code: "H5623", syllabus_id: 2612355, faculty: "AP", label: "通年" },
      { course_code: "H3258", syllabus_id: 33, faculty: "AZ3" },
      { course_code: "H0001", syllabus_id: 34, faculty: "NEW" });
  });
  const search = (faculty, term) => searchSyllabus({ query: "線形代数", year: 2026, faculty, term, cacheDir });
  const all = await search();
  assert.deepEqual(all.candidates.map(c => [c.faculty, c.faculty_code]), [
    ["デザイン工学部", "AN"], ["理工学部", "AP"], ["小金井共通", "AZ3"], [null, "NEW"],
  ]);
  assert.deepEqual((await search("デザイン工学部")).candidates, [all.candidates[0]]);
  assert.deepEqual((await search("理工学部", "fall")).candidates, [all.candidates[1]]);
  assert.deepEqual((await search("デザイン工学部", "fall")).candidates, []);
  assert.equal((await search()).cache, "hit");
  assert.deepEqual(requests, [null, "デザイン工学部", "理工学部"]);
});

test("MCP faculty candidate resolves via the verified non-enrolled code and its own preview link", async t => {
  const opts = await options(t);
  const { handleMessage } = createMcpHandler({ handlers: {
    searchSyllabus: args => searchSyllabus({ ...opts, ...args }),
    getSyllabusInfo: args => getSyllabusInfo({ ...opts, ...args }),
  } });
  const call = async (name, args) => JSON.parse((await handleMessage({ jsonrpc: "2.0", id: 1,
    method: "tools/call", params: { name, arguments: args } })).result.content[0].text);
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    const params = new URL(url).searchParams;
    if (params.has("no_id")) {
      assert.equal(params.get("gakubueng"), "AN");
      return new Response(page("B2744").replace("秋学期集中", "春学期後半"));
    }
    if (params.has("kodo_2")) {
      assert.equal(params.get("kodo_2"), "B2744");
      assert.equal(params.has("gakubu"), false);
    } else assert.equal(params.get("gakubu"), "デザイン工学部");
    return catalog({ course_code: "B2744", syllabus_id: 2603324, faculty: "AN", label: "春学期後半" });
  });
  const result = await call("search_syllabus", { query: "線形代数", faculty: "デザイン工学部", term: "spring" });
  const [candidate] = result.candidates;
  const detail = await call("get_syllabus_info", candidate.detail_args);
  assert.equal(detail.ok, true);
  assert.equal(detail.courses[0].source_url, candidate.source_url);
  assert.ok(detail.courses[0].syllabus_text.includes(detail.courses[0].grading.text));
  assert.equal(opts.listCourses.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 3);
});

test("code lookup rejects wrong semesters in the index and detail and cannot substitute a neighboring class", async t => {
  const opts = await options(t);
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    const code = new URL(url).searchParams.get("kodo_2");
    if (code === "C1022") return catalog({ course_code: code, syllabus_id: 9100015 });
    if (code === "C1016") return catalog({ course_code: "C1022", syllabus_id: 9100015 });
    if (code === "C1015") return catalog({ course_code: code, syllabus_id: 9100006, label: "春学期" });
    if (code === "C1017") return catalog({ course_code: code, syllabus_id: 9100003 });
    if (code) return catalog({ course_code: code, syllabus_id: 1, year: 2025 });
    return new Response(page(url.includes("9100015") ? "C1022" : "C1017").replace("秋学期", url.includes("9100015") ? "秋学期" : "春学期"));
  });
  const lookup = async course => (await getSyllabusInfo({ ...opts, course })).courses[0];
  for (const code of ["C1016", "C1015"]) {
    assert.equal((await lookup(code)).error.code, "SYLLABUS_UNMAPPED");
  }
  assert.equal((await lookup("C1011")).error.code, "SYLLABUS_UNAVAILABLE");
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal((await lookup("C1017")).error.code, "SYLLABUS_UNAVAILABLE");
  assert.equal((await lookup("c1022")).syllabus_id, 9100015);
  assert.equal(opts.listCourses.mock.callCount(), 0);
});

test("a failed row cannot leave a different faculty as the sole choice, and expires after 15 minutes", async t => {
  const opts = await options(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const correct = { course_code: "C1015", syllabus_id: 9100006, faculty: "AK" };
  const other = { course_code: "C1015", syllabus_id: 99, faculty: "AN" };
  let recovered = false;
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("kodo_2")) return recovered ? catalog(correct) : catalog({ ...correct, course_name: "" }, other);
    return new Response(page("C1015"));
  });
  const lookup = () => getSyllabusInfo({ ...opts, course: "模擬調査1" });
  const first = await lookup();
  assert.equal(first.ok, false);
  assert.equal(first.courses[0].error.code, "SYLLABUS_UNAVAILABLE");
  assert.equal(first.courses[0].error.failed_rows, 1);
  assert.deepEqual(first.warnings, [{ code: "SYLLABUS_PARTIAL", course_code: "C1015", failed_rows: 1, total: 2 }]);
  assert.equal(first.courses[0].source_url, null);
  recovered = true;
  now += 899999;
  assert.equal((await lookup()).ok, false);
  assert.equal(fetch.mock.callCount(), 1);
  now++;
  const retry = await lookup();
  assert.equal(retry.ok, true);
  assert.equal(retry.courses[0].syllabus_id, correct.syllabus_id);
  assert.equal(fetch.mock.callCount(), 3);
});

test("an unreadable row blocks automatic resolution without a timetable ID", async t => {
  const opts = await options(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => catalog(
    { course_code: "C1022", syllabus_id: 10, label: "" },
    { course_code: "C1022", syllabus_id: 11, faculty: "AN" }));
  const result = await getSyllabusInfo({ ...opts, course: "C1022" });
  assert.equal(result.ok, false);
  assert.equal(result.courses[0].error.failed_rows, 1);
  assert.equal(fetch.mock.callCount(), 1);
});

test("a complete but conflicting catalog ID needs an explicit non-enrolled selection", async t => {
  const opts = await options(t);
  const fetch = t.mock.method(globalThis, "fetch", async url => url.includes("kodo_2")
    ? catalog({ course_code: "C1015", syllabus_id: 99, faculty: "AN" }) : new Response(page("C1015")));
  const args = { ...opts, course: "C1015" };
  const conflict = await getSyllabusInfo(args);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.courses[0].error.code, "AMBIGUOUS_COURSE");
  assert.equal(fetch.mock.callCount(), 1);
  const selected = await getSyllabusInfo({ ...args, syllabus_id: 99 });
  assert.equal(selected.ok, true);
  assert.equal(selected.courses[0].enrollment_source, "code");
  assert.equal(selected.courses[0].syllabus_id, 99);
});

test("outage fallback is visible, verifies details and retries the failed search in 15 minutes", async t => {
  const opts = await options(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const listCourses = async () => { throw Object.assign(new Error("unavailable"), { code: "SESSION_REQUIRED" }); };
  const fetch = t.mock.method(globalThis, "fetch", async url => url.includes("web_search_show")
    ? new Response("", { status: 503 }) : new Response(page("C1015")));
  const lookup = () => getSyllabusInfo({ ...opts, listCourses, course: "模擬調査１" });
  const result = await lookup();
  assert.equal(result.warnings[0].fallback, "timetable");
  assert.equal(result.courses[0].resolution, "timetable_fallback");
  now += 899999;
  assert.equal((await lookup()).courses[0].cache, "hit");
  assert.equal(fetch.mock.callCount(), 2);
  now++;
  await lookup();
  assert.equal(fetch.mock.callCount(), 3);
  await assert.rejects(searchSyllabus({ ...opts, query: "線形代数" }), { code: "SYLLABUS_UNAVAILABLE" });
});

test("validate every period and embedded WebClass code before resolving a normalized course", async t => {
  const opts = await options(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => catalog());
  for (const course of [
    "模擬調査1 (2026-秋学期-木2)-_C1011_2", "C1015-_C1011_2", "模擬調査1-_C1015_2-_C1011_2",
    "模擬調査１（２０２６-秋学期）（２０２５-秋学期）", "模擬調査1 (2026-秋学期)(2026-春学期)",
    "模擬調査1 (2026-通年)(2026-秋学期)", "C1015 (2026-秋学期)(2026-不明)",
  ]) {
    await assert.rejects(getSyllabusInfo({ ...opts, course }), { code: "INVALID_ARGUMENT" }, course);
  }
  assert.equal(fetch.mock.callCount(), 0);
  const alias = await getSyllabusInfo({ ...opts, course: "模擬共同制作 (2026-秋学期-金3)-_C1088_2_portal_x" });
  assert.equal(alias.courses[0].course_code, "C1089");
});

test("unreadable non-empty catalogs never trigger timetable fallback or look unpublished", async t => {
  const opts = await options(t);
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("kodo_2=C1016")) return catalog();
    if (url.includes("kodo_2=C1011")) return new Response('<h2><span class="jp">（1件）</span></h2>');
    return catalog({ course_code: "C1015", syllabus_id: 9100006, course_name: "" });
  });
  await assert.rejects(searchSyllabus({ ...opts, query: "模擬調査" }), error =>
    error.code === "SYLLABUS_UNAVAILABLE" && error.details.failed_rows === 1 && error.details.total === 1);
  for (const course of ["C1015", "C1011"]) {
    const result = await getSyllabusInfo({ ...opts, course });
    assert.equal(result.ok, false);
    assert.equal(result.courses[0].error.code, "SYLLABUS_UNAVAILABLE");
    assert.equal(result.courses[0].error.failed_rows, 1);
  }
  const empty = await getSyllabusInfo({ ...opts, course: "C1016" });
  assert.equal(empty.courses[0].error.code, "SYLLABUS_UNMAPPED");
  assert.equal(fetch.mock.callCount(), 4);
});

test("faculty distinguishes duplicate IDs in search, MCP detail_args, concurrent requests and disk cache", async t => {
  const opts = await options(t);
  const row = { course_code: "C1022", syllabus_id: 77 };
  const previews = [];
  t.mock.method(globalThis, "fetch", async url => {
    const params = new URL(url).searchParams;
    if (!params.has("no_id")) return catalog(row, { ...row, faculty: "AN" });
    const faculty = params.get("gakubueng");
    previews.push(faculty);
    return new Response(page("C1022", faculty));
  });
  const { handleMessage } = createMcpHandler({ handlers: {
    getSyllabusInfo: args => getSyllabusInfo({ ...opts, ...args }),
  } });
  const detail = async args => {
    const { result } = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "get_syllabus_info", arguments: args } });
    return JSON.parse(result.content[0].text);
  };
  const { candidates } = await searchSyllabus({ ...opts, query: "線形代数" });
  assert.deepEqual(candidates.map(c => c.detail_args.faculty_code), ["AK", "AN"]);
  const args = { course: "C1022", syllabus_id: 77 };
  assert.equal((await detail(args)).courses[0].error.code, "AMBIGUOUS_COURSE");
  assert.equal((await detail({ ...args, faculty_code: "AP" })).courses[0].error.code, "SYLLABUS_UNMAPPED");
  for (const invalid of [{ ...args, faculty_code: "../" }, { course: "C1022", faculty_code: "AK" }]) {
    assert.equal((await detail(invalid)).error.code, "INVALID_ARGUMENT");
  }
  for (const cache of ["miss", "hit"]) {
    const results = await Promise.all(candidates.map(c => detail(c.detail_args)));
    for (const [i, result] of results.entries()) {
      assert.equal(result.ok, true);
      assert.equal(result.courses[0].cache, cache);
      assert.equal(result.courses[0].grading.text, candidates[i].faculty_code);
      assert.equal(result.courses[0].source_url, candidates[i].source_url);
    }
  }
  assert.deepEqual(previews.sort(), ["AK", "AN"]);
});

test("reject URLs and credential parameters before I/O, and persist only the search URL digest", async t => {
  const opts = await options(t);
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("transport")) throw new Error("Cannot fetch " + url);
    return catalog();
  });
  for (const query of ["講義 https://example.invalid/x", "ＨＴＴＰＳ：／／example.invalid", "www.example.invalid",
    "https%3A%2F%2Fexample.invalid", "acs_=demo", "sesskey%253Ddemo", "ＳＩＤ＝demo", "token:demo",
    "RelayState=demo", "PHPSESSID=demo", "SAMLRequest=demo", "SAMLResponse=demo", "Authorization: Bearer demo"]) {
    await assert.rejects(searchSyllabus({ ...opts, query }), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await readdir(opts.cacheDir), []);
  const query = "独自検索語";
  await searchSyllabus({ ...opts, query });
  assert.equal((await searchSyllabus({ ...opts, query })).cache, "hit");
  await assert.rejects(searchSyllabus({ ...opts, query: "transport" }), { code: "SYLLABUS_UNAVAILABLE" });
  const files = await readdir(opts.cacheDir);
  assert.equal(files.length, 2);
  for (const file of files) {
    const raw = await readFile(path.join(opts.cacheDir, file), "utf8");
    assert.match(JSON.parse(raw).identity, /^[a-f0-9]{64}$/);
    for (const value of [query, encodeURIComponent(query), "kamokumei", "transport", "https://"]) {
      assert.ok(!raw.includes(value));
    }
  }
});

test("WebClass coverage is shared, sanitized, excludes conflicts and retries partial rosters in 15 minutes", async t => {
  const opts = await options(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const good = { course_code: "C1013", course_name: "模擬解析1 (2026-秋学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] };
  const listCourses = t.mock.fn(async () => ({
    courses: [good,
      { ...good, course_code: "J0101", course_url: "https://example.invalid/course.php/25_J0101_2/login?acs_=demo" },
      { ...good, course_code: "J0102", course_name: "演習 (2026-秋学期)-_J0103_2" },
      { ...good, course_code: "J0104", academic_term: "spring" },
      { ...good, course_code: "J0105", course_url: "https://example.invalid/course.php/26_J0106_2/" },
      { ...good, course_code: "" },
      { ...good, course_code: "J0107", course_name: "旧年度 (2025-秋学期)" }],
    warnings: [{ code: "WEBCLASS_COURSE_CODE_MISSING", message: "acs_=demo" },
      { code: "WEBCLASS_COURSE_URL_EMPTY", message: "token=demo" }, { code: "sid=demo" }],
  }));
  const { classes } = await readTimetableConfig();
  t.mock.method(globalThis, "fetch", async url => codeSearch(url, classes) ||
    new Response(page(classes.find(c => String(c.syllabus_id) === new URL(url).searchParams.get("no_id")).course_code)));
  const args = { ...opts, listCourses };
  const all = await getSyllabusInfo({ ...args, course: "all" });
  const timetable = () => getTimetable({ ...args, date: "2026-12-22" });
  const tt = await timetable();
  assert.deepEqual(all.courses.map(c => c.course_code), ["C1013", "C1021"]);
  assert.deepEqual(tt.classes.map(c => c.course_code), ["C1013"]);
  const warning = { code: "WEBCLASS_ROSTER_PARTIAL", partial: true, excluded_count: 6,
    warning_codes: ["WEBCLASS_COURSE_CODE_MISSING", "WEBCLASS_COURSE_URL_EMPTY", "WEBCLASS_ROSTER_WARNING", "WEBCLASS_COURSE_UNVERIFIED"] };
  assert.deepEqual(tt.warnings, [warning]);
  assert.deepEqual(all.warnings, [warning]);
  const file = (await readdir(opts.cacheDir)).find(name => name.startsWith("webclass-"));
  assert.doesNotMatch(await readFile(path.join(opts.cacheDir, file), "utf8"), /demo|course\.php/);
  now += 899999;
  await timetable();
  assert.equal(listCourses.mock.callCount(), 1);
  now++;
  await timetable();
  assert.equal(listCourses.mock.callCount(), 2);
});

test("MCP marks total syllabus failure as an error while retaining partial successes", async t => {
  const opts = await options(t);
  t.mock.method(globalThis, "fetch", async url => {
    const code = new URL(url).searchParams.get("kodo_2");
    if (code === "C1015") return catalog({ course_code: code, syllabus_id: 9100006 });
    return code ? catalog() : new Response(page("C1015"));
  });
  const { handleMessage } = createMcpHandler({ handlers: {
    getSyllabusInfo: args => getSyllabusInfo({ ...opts, ...args }),
  } });
  for (const [course, isError, ok] of [["C1016", true, false], ["all", false, false], ["C1015", false, true]]) {
    const { result } = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "get_syllabus_info", arguments: { course } } });
    assert.equal(result.isError, isError);
    const data = JSON.parse(result.content[0].text);
    assert.equal(data.ok, ok);
    if (!ok) assert.equal(data.courses.find(c => c.course_code === "C1016").error.code, "SYLLABUS_UNMAPPED");
    if (!isError) assert.ok(data.courses.find(c => c.course_code === "C1015").syllabus_text);
  }
});

test("catalogs reject signed searches before HTTP and scrub roster, search and detail caches", async t => {
  const opts = await options(t);
  const marker = "SYNTHETIC_MARKER";
  const row = { course_code: "C1022", syllabus_id: 9100015, course_name: "教材 ?client_secret=" + marker };
  const network = t.mock.method(globalThis, "fetch", async url => url.includes("web_search_show") ?
    catalog(row) : new Response(page(row.course_code, "学期末 100% ?access_token=" + marker)));
  for (const query of ["X-Amz-Signature=demo", "clientSecret%253Ddemo", "cookie=demo", "opkey=demo", "p\u2060assword=demo"]) {
    await assert.rejects(searchSyllabus({ ...opts, query }), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(network.mock.callCount(), 0);
  const args = { ...opts, query: "講義" };
  const search = await searchSyllabus(args);
  assert.doesNotMatch(JSON.stringify(search), /SYNTHETIC_MARKER/);
  const [file] = await readdir(opts.cacheDir);
  const cachedFile = path.join(opts.cacheDir, file);
  const cache = JSON.parse(await readFile(cachedFile, "utf8"));
  cache.value.rows = [];
  await writeFile(cachedFile, JSON.stringify(cache));
  assert.equal((await searchSyllabus(args)).candidates.length, 1);
  assert.equal(network.mock.callCount(), 2);
  const detail = await getSyllabusInfo({ ...opts, ...search.candidates[0].detail_args });
  assert.equal(detail.ok, true);
  const { readWebClassRoster } = await import("../src/layers/syllabus.mjs");
  await readWebClassRoster({ ...opts, listCourses: async () => ({
    courses: [{ course_code: "C1022", course_name: "講義 sesskey=" + marker + " (2026-秋学期)" }],
  }) });
  for (const name of await readdir(opts.cacheDir)) {
    assert.doesNotMatch(await readFile(path.join(opts.cacheDir, name), "utf8"), /SYNTHETIC_MARKER/);
  }
});

test("a contradictory zero count, duplicate preview parameter or conflicting ID cannot select a syllabus", async t => {
  const opts = await options(t);
  const row = { course_code: "C1022", syllabus_id: 9100015 };
  const raw = await catalog(row).text();
  const html = [
    raw.replace("（1件）", "（0件）"),
    raw.replace("no_id=", "no_id=2&amp;no_id="),
    await catalog(row, { ...row, course_code: "C1015" }).text(),
    raw.replace("（1件）", "（,件）"),
  ];
  t.mock.method(globalThis, "fetch", async () => new Response(html.shift()));
  for (const query of ["a", "b", "c", "d"]) {
    await assert.rejects(searchSyllabus({ ...opts, query }), { code: "SYLLABUS_UNAVAILABLE" });
  }
  assert.equal(html.length, 0);
});
