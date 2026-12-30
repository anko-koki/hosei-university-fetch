import { fixtureMapPath, fixtureTimetablePath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { getSyllabusInfo, getTimetable } from "../src/index.mjs";
import { createMcpHandler, MCP_TOOLS } from "../src/mcp/server.mjs";
import {
  extractCoursesFromTimetable,
  formatWebClassCourseName,
  normalizeScheduleSlots,
  normalizeWebClassTimetableLinks,
  parsePeriodLabel,
  parseScheduleSlotsFromName,
  parseWeekdayHeader,
} from "../src/sources/webclass.mjs";

function syllabusHtml({ year = 2026, code, termLabel = "秋学期授業", classroom = "各学部・研究科等の時間割等で確認", dates = [] }) {
  const planRows = dates.map((d, i) => `<tr><td>第${i + 1}回 (${d})</td><td>講義</td></tr>`).join("");
  const planTable = planRows ? `<table><tr><th>授業計画</th><th>内容</th></tr>${planRows}</table>` : "";
  return `<table>${Object.entries({ 年度: year, 授業コード: code, 開講時期: termLabel, 教室名称: classroom })
    .map(([label, value]) => `<tr><td><span class="jp">${label}</span></td><td>${value}</td></tr>`).join("")}</table>${planTable}`;
}

function catalogHtml(...rows) {
  return new Response(`<h2><span class="jp">（${rows.length}件）</span></h2><ul>` +
    rows.map(({ course_code, syllabus_id, course_name = "科目", year = 2026, label = "春学期授業/Spring", faculty = "AK" }) =>
      `<li class="jp"><a href="preview.php?no_id=${syllabus_id}&amp;nendo=${year}&amp;gakubueng=${faculty}">
        <h3 class="subjectTitle"><span class="jp">${course_name}</span></h3><h4><span class="jp">教員</span></h4>
        <div class="subjectListSummary">
          <p><span class="item jp">授業コード</span>：${course_code}</p>
          <p><span class="item jp">開講時期</span>：${label}</p>
        </div></a></li>`).join("") + "</ul>");
}

test("WebClass timetable parsers handle Japanese/English headers, fullwidth digits, multi-slot names and clean display names", () => {
  assert.deepEqual(["日曜日", "月曜日", "火", "水曜", "木曜日", "金", "Sat", "Monday"].map(parseWeekdayHeader), [0, 1, 2, 3, 4, 5, 6, 1]);
  assert.equal(parseWeekdayHeader("その他"), null);
  assert.deepEqual(["1限", "２限", "3時限", "4", "8限"].map(parsePeriodLabel), [1, 2, 3, 4, 8]);
  assert.equal(parsePeriodLabel("集中"), null);
  assert.deepEqual(parseScheduleSlotsFromName("模擬解析1 (2026-秋学期-火1)"), [{ weekday: 2, period: 1 }]);
  assert.deepEqual(parseScheduleSlotsFromName("実験 (2026-秋学期-火3-4)"), [{ weekday: 2, period: 3 }, { weekday: 2, period: 4 }]);
  assert.deepEqual(parseScheduleSlotsFromName("英語 (2026-秋学期-月2・木2)"), [{ weekday: 1, period: 2 }, { weekday: 4, period: 2 }]);
  assert.deepEqual(parseScheduleSlotsFromName("サンプル集中B (2026-秋学期)"), []);
  assert.equal(formatWebClassCourseName("» 模擬理解２ (2026-秋学期-木1)"), "模擬理解2");
  assert.equal(formatWebClassCourseName("» 模擬共同制作 (2026-秋学期-金3)-_C1088_2_portal_sample"), "模擬共同制作");
  assert.equal(formatWebClassCourseName("» 模擬数学１ (2026-秋学期-木3)"), "模擬数学1");
  assert.deepEqual(normalizeScheduleSlots([{ weekday: 4, period: 2 }, { weekday: 1, period: 2 }, { weekday: 1, period: 2 }, { weekday: 9, period: 1 }]), [
    { weekday: 1, period: 2 }, { weekday: 4, period: 2 },
  ]);

  const normalized = normalizeWebClassTimetableLinks([
    { text: "» 模擬演習2 (2026-秋学期-月2)", href: "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1014_2_portal_a/login?acs_=1", tableFound: true, cellSlots: [{ colHeader: "月曜日", rowLabel: "2限" }] },
    { text: "» 模擬演習2 (2026-秋学期-月2)", href: "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1014_2_portal_a/login?acs_=1", tableFound: true, cellSlots: [{ colHeader: "木曜日", rowLabel: "2限" }] },
    { text: "» 模擬演習2 (2026-秋学期-月2)", href: "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1014_2_portal_a/login?acs_=1", tableFound: true, cellSlots: null },
    { text: "» サンプル集中B (2026-秋学期)", href: "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1020_2_portal_b/login?acs_=1", tableFound: true, cellSlots: null },
  ]);
  assert.deepEqual(normalized.courses.map(c => [c.course_code, c.schedule_slots]), [
    ["C1014", [{ weekday: 1, period: 2 }, { weekday: 4, period: 2 }]],
    ["C1020", []],
  ]);
});

test("extractCoursesFromTimetable extracts grid slots, rowSpans, multi-slot courses and intensive courses from WebClass HTML", async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><html><body>
    <table id="schedule-table" class="schedule-table">
      <tr><th></th><th>月曜日</th><th>火曜日</th><th>水曜日</th><th>木曜日</th><th>金曜日</th><th>土曜日</th></tr>
      <tr>
        <td class="schedule-table-class_order">1限</td>
        <td class="blank"></td>
        <td><a href="https://lms2025.hosei.ac.jp/webclass/course.php/26_C1013_2_portal_x/login?acs_=abc">&raquo; 模擬解析1 (2026-秋学期-火1)</a></td>
        <td class="blank"></td>
        <td><a href="https://lms2025.hosei.ac.jp/webclass/course.php/26_C1019_2_portal_y/login?acs_=abc">&raquo; 模擬理解２ (2026-秋学期-木1)</a></td>
        <td class="blank"></td>
        <td class="active-blank"></td>
      </tr>
      <tr>
        <td class="schedule-table-class_order">2限</td>
        <td><a href="https://lms2025.hosei.ac.jp/webclass/course.php/26_C1014_2_portal_m/login?acs_=abc">&raquo; 模擬演習2 (2026-秋学期-月2)</a></td>
        <td rowspan="2"><a href="https://lms2025.hosei.ac.jp/webclass/course.php/26_C1012_2_portal_p/login?acs_=abc">&raquo; 模擬実習3 (2026-秋学期-火2)</a></td>
        <td class="blank"></td>
        <td><a href="https://lms2025.hosei.ac.jp/webclass/course.php/26_C1014_2_portal_m/login?acs_=abc">&raquo; 模擬演習2 (2026-秋学期-月2)</a></td>
        <td class="blank"></td>
        <td class="active-blank"></td>
      </tr>
      <tr>
        <td class="schedule-table-class_order">3限</td>
        <td class="blank"></td>
        <td class="blank"></td>
        <td class="blank"></td>
        <td><a href="https://lms2025.hosei.ac.jp/webclass/course.php/26_C1088_2_portal_z/login?acs_=abc">&raquo; 模擬共同制作 (2026-秋学期-金3)-_C1088_2_portal_z</a></td>
        <td class="active-blank"></td>
      </tr>
    </table>
    <div class="visible-xs list-group schedule-list">
      <a href="https://lms2025.hosei.ac.jp/webclass/course.php/26_C1013_2_portal_x/login?acs_=abc">&raquo; 模擬解析1 (2026-秋学期-火1)</a>
    </div>
    <h4>集中・その他</h4>
    <div class="course-data-box-normal">
      <div class="course-title"><a href="https://lms2025.hosei.ac.jp/webclass/course.php/26_C1020_2_portal_k/login?acs_=abc">&raquo; サンプル集中B (2026-秋学期)</a></div>
    </div>
  </body></html>`);

  const { courses, warnings } = await extractCoursesFromTimetable(page);
  assert.deepEqual(warnings, []);
  const byCode = Object.fromEntries(courses.map(c => [c.course_code, c.schedule_slots]));
  assert.deepEqual(byCode.C1013, [{ weekday: 2, period: 1 }]);
  assert.deepEqual(byCode.C1019, [{ weekday: 4, period: 1 }]);
  assert.deepEqual(byCode.C1014, [{ weekday: 1, period: 2 }, { weekday: 4, period: 2 }]);
  assert.deepEqual(byCode.C1012, [{ weekday: 2, period: 2 }, { weekday: 2, period: 3 }]);
  assert.deepEqual(byCode.C1088, [{ weekday: 5, period: 3 }]);
  assert.deepEqual(byCode.C1020, []);
});

test("getTimetable builds dynamic skeleton from WebClass, filters other terms, supplements Moodle-only, and never resurrects dropped WebClass courses", async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "uf-timetable-dynamic-"));
  t.after(() => rm(cacheDir, { force: true, recursive: true }));

  // Note: C1023 (水2) is deliberately omitted from WebClass to verify dropped courses are not resurrected.
  // Spring, prior-year, and untagged courses are included to verify semester filtering.
  const listCourses = t.mock.fn(async () => ({
    courses: [
      { course_code: "C1013", course_name: "模擬解析1 (2026-秋学期-火1)", course_url: "https://lms2025.hosei.ac.jp/webclass/course.php/26_C1013_2/login", schedule_slots: [{ weekday: 2, period: 1 }] },
      { course_code: "C1012", course_name: "模擬実習3 (2026-秋学期-火2)", schedule_slots: [{ weekday: 2, period: 2 }] },
      { course_code: "C1017", course_name: "模擬科学 (2026-秋学期-火3)", schedule_slots: [{ weekday: 2, period: 3 }] },
      { course_code: "C1018", course_name: "模擬表現２ (2026-秋学期-水3)", schedule_slots: [{ weekday: 3, period: 3 }] },
      { course_code: "C1016", course_name: "サンプルシステム2 (2026-秋学期-金1)", schedule_slots: [{ weekday: 5, period: 1 }] },
      { course_code: "C1088", course_name: "模擬共同制作 (2026-秋学期-金3)-_C1088_2_portal_sample", schedule_slots: [{ weekday: 5, period: 3 }] },
      { course_code: "J9001", course_name: "通年演習 (2026-通年-火4)", schedule_slots: [{ weekday: 2, period: 4 }] },
      { course_code: "C1020", course_name: "サンプル集中B (2026-秋学期)", schedule_slots: [] },
      { course_code: "J0005", course_name: "春学期科目 (2026-春学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] },
      { course_code: "J0099", course_name: "昨年度科目 (2025-秋学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] },
      { course_code: "J0088", course_name: "学期不明ガイダンス", schedule_slots: [{ weekday: 2, period: 5 }] },
    ],
  }));

  const fixtureClasses = JSON.parse(await readFile(fixtureTimetablePath, "utf8")).classes;
  t.mock.method(globalThis, "fetch", async (url) => {
    const params = new URL(url).searchParams;
    const kodo = params.get("kodo_2");
    if (kodo === "J9001") {
      return catalogHtml({ course_code: "J9001", syllabus_id: 2690001, course_name: "通年演習", year: 2026, label: "通年", faculty: "AK" });
    }
    if (kodo) {
      const match = fixtureClasses.find(c => c.course_code === kodo && c.syllabus_id);
      if (match) {
        return catalogHtml({
          course_code: match.course_code,
          syllabus_id: match.syllabus_id,
          course_name: match.course_name,
          year: 2026,
          label: match.intensive ? "秋学期集中" : "秋学期授業",
          faculty: match.syllabus_faculty ?? "AK",
        });
      }
      return catalogHtml();
    }
    const id = params.get("no_id");
    const map = {
      9100001: { code: "C1013" },
      9100002: { code: "C1012" },
      9100003: { code: "C1017" },
      9100005: { code: "C1018" },
      9100007: { code: "C1089" },
      9100008: { code: "C1020", termLabel: "秋学期集中" },
      9100009: { code: "C1021", termLabel: "秋学期集中" },
      2690001: { code: "J9001", termLabel: "通年", classroom: "W401" },
    };
    const spec = map[id];
    assert.ok(spec, `Unexpected syllabus ID ${id}`);
    return new Response(syllabusHtml(spec));
  });

  const opts = { cacheDir, courseMapPath: fixtureMapPath, listCourses };
  const tuesday = await getTimetable({ date: "2026-12-22", ...opts });
  assert.equal(tuesday.schedule_source, "webclass");
  assert.equal(tuesday.schedule_cache, "miss");
  assert.equal(tuesday.calendar.status, "regular");
  assert.deepEqual(tuesday.classes.map(c => [c.period, c.course_code, c.course_name, c.room, c.room_source]), [
    [1, "C1013", "模擬解析1", "R101", "faculty_timetable"],
    [2, "C1012", "模擬実習3", "模擬ラボ", "faculty_timetable"],
    [3, "C1017", "模擬科学", "R101", "faculty_timetable"],
    [4, "J9001", "通年演習", "W401", "syllabus"],
  ]);
  assert.deepEqual(tuesday.intensive_unconfirmed.map(c => c.course_code), ["C1020", "C1021"]);
  assert.deepEqual(tuesday.warnings, [{ code: "WEBCLASS_ROSTER_PARTIAL", partial: true,
    excluded_count: 1, warning_codes: ["WEBCLASS_COURSE_UNVERIFIED"] }]);

  // Wednesday: C1023 was omitted from WebClass and must NOT be resurrected; C1018 remains.
  const wednesday = await getTimetable({ date: "2026-12-23", ...opts });
  assert.equal(wednesday.schedule_cache, "hit");
  assert.deepEqual(wednesday.classes.map(c => [c.period, c.course_code, c.course_name, c.room]), [
    [3, "C1018", "模擬表現2", "R305"],
  ]);

  // Friday: canonical code C1088 -> C1089, C1016 override applies from 2026-11-20.
  const friday = await getTimetable({ date: "2026-12-18", ...opts });
  assert.deepEqual(friday.classes.map(c => [c.period, c.course_code, c.course_name, c.room, c.room_source]), [
    [1, "C1016", "サンプルシステム2", "R308", "override"],
    [3, "C1089", "模擬共同制作", null, "unconfirmed"],
  ]);

  // Winter break: outside regular term, intensive courses still tracked.
  const winterBreak = await getTimetable({ date: "2026-12-26", ...opts });
  assert.equal(winterBreak.calendar.status, "outside_regular_term");
  assert.deepEqual(winterBreak.classes, []);
  assert.deepEqual(winterBreak.intensive_unconfirmed.map(c => c.course_code), ["C1020", "C1021"]);

  // Only one WebClass call across all four dates, and cache file never stores URLs or secrets.
  assert.equal(listCourses.mock.callCount(), 1);
  const rawCache = await readFile(path.join(cacheDir, (await fs.readdir(cacheDir)).find(name => name.startsWith("webclass-v4-2026-fall-"))), "utf8");
  assert.equal(rawCache.includes("course.php"), false);
  assert.equal(rawCache.includes("acs_"), false);
});

test("getTimetable adapts to a new semester without config edits and isolates old aliases and overrides", async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "uf-timetable-newterm-"));
  t.after(() => rm(cacheDir, { force: true, recursive: true }));

  const listCourses = t.mock.fn(async () => ({
    courses: [
      { course_code: "C1088", course_name: "新学期ソフト演習 (2027-春学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] },
      { course_code: "C1016", course_name: "別学期同名コード (2027-春学期-金2)", schedule_slots: [{ weekday: 5, period: 2 }] },
      { course_code: "J9900", course_name: "春集中講義 (2027-春学期)", schedule_slots: [] },
      { course_code: "C1013", course_name: "昨年度科目 (2026-秋学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] },
    ],
  }));

  t.mock.method(globalThis, "fetch", async (url) => {
    const params = new URL(url).searchParams;
    assert.equal(params.get("nendo"), "2027");
    if (params.get("kodo_2") === "C1088") {
      return catalogHtml({ course_code: "C1088", syllabus_id: 2700658, course_name: "新学期ソフト演習", year: 2027, label: "春学期授業", faculty: "AK" });
    }
    if (params.get("kodo_2") === "J9900") {
      return catalogHtml({ course_code: "J9900", syllabus_id: 2709900, course_name: "春集中講義", year: 2027, label: "春学期集中", faculty: "AK" });
    }
    if (params.get("kodo_2") === "C1016") {
      return catalogHtml({ course_code: "C1016", syllabus_id: 2700405, course_name: "別学期同名コード", year: 2027, label: "春学期授業", faculty: "AK" });
    }
    const id = params.get("no_id");
    if (id === "2700658") return new Response(syllabusHtml({ year: 2027, code: "C1088", termLabel: "春学期授業", classroom: "W305" }));
    if (id === "2709900") return new Response(syllabusHtml({ year: 2027, code: "J9900", termLabel: "春学期集中", classroom: "W201", dates: ["2027/05/11"] }));
    if (id === "2700405") return new Response(syllabusHtml({ year: 2027, code: "C1016", termLabel: "春学期授業", classroom: "W309" }));
    throw new Error(`Unexpected url ${url}`);
  });

  // 2027-05-11 is Tuesday in 2027 spring.
  const tuesday = await getTimetable({ date: "2027-05-11", cacheDir, courseMapPath: fixtureMapPath, listCourses });
  assert.equal(tuesday.schedule_source, "webclass");
  assert.equal(tuesday.calendar.status, "unconfirmed");
  assert.equal(tuesday.calendar.url, null);
  assert.ok(tuesday.warnings.some(w => w.code === "CALENDAR_UNCONFIGURED"));
  // C1088 must NOT be remapped to C1089 in 2027 spring; J9900 intensive date matches 2027-05-11.
  assert.deepEqual(tuesday.classes.map(c => [c.course_code, c.period, c.room, c.room_source, c.class_status]), [
    ["C1088", 1, "W305", "syllabus", "scheduled"],
    ["J9900", null, "W201", "syllabus", "syllabus_date"],
  ]);
  assert.deepEqual(tuesday.intensive_unconfirmed, []);

  // 2027-05-14 is Friday: open-ended 2026-fall override for C1016 (R305) must NOT leak into 2027 spring.
  const friday = await getTimetable({ date: "2027-05-14", cacheDir, courseMapPath: fixtureMapPath, listCourses });
  assert.deepEqual(friday.classes.map(c => [c.course_code, c.room, c.room_source]), [
    ["C1016", "W309", "syllabus"],
  ]);
});

test("WebClass outage and unparsed table fall back honestly for same period, retry after 15 minutes, and fail closed for other periods", async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "uf-timetable-fallback-"));
  t.after(() => rm(cacheDir, { force: true, recursive: true }));

  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let mode = "fail";
  const listCourses = t.mock.fn(async () => {
    if (mode === "fail") throw Object.assign(new Error("WebClass login expired"), { code: "SESSION_REQUIRED" });
    if (mode === "unparsed") {
      return { courses: [{ course_code: "C1013", course_name: "模擬解析1 (2026-秋学期)" }] };
    }
    return {
      courses: [
        { course_code: "C1013", course_name: "模擬解析1 (2026-秋学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] },
        { course_code: "C1012", course_name: "模擬実習3 (2026-秋学期-火2)", schedule_slots: [{ weekday: 2, period: 2 }] },
        { course_code: "C1017", course_name: "模擬科学 (2026-秋学期-火3)", schedule_slots: [{ weekday: 2, period: 3 }] },
      ],
    };
  });

  const fixtureClasses = JSON.parse(await readFile(fixtureTimetablePath, "utf8")).classes;
  t.mock.method(globalThis, "fetch", async (url) => {
    const params = new URL(url).searchParams;
    const kodo = params.get("kodo_2");
    if (kodo) {
      const match = fixtureClasses.find(c => c.course_code === kodo && c.syllabus_id);
      return match
        ? catalogHtml({
          course_code: match.course_code,
          syllabus_id: match.syllabus_id,
          course_name: match.course_name,
          year: 2026,
          label: match.intensive ? "秋学期集中" : "秋学期授業",
          faculty: match.syllabus_faculty ?? "AK",
        })
        : catalogHtml();
    }
    const id = params.get("no_id");
    const code = { 9100001: "C1013", 9100002: "C1012", 9100003: "C1017", 9100008: "C1020", 9100009: "C1021" }[id];
    return new Response(syllabusHtml({ code }));
  });

  const opts = { cacheDir, courseMapPath: fixtureMapPath, listCourses };

  // 1. Outage falls back to static config with explicit warning.
  const fallback = await getTimetable({ date: "2026-12-22", ...opts });
  assert.equal(fallback.schedule_source, "timetable_fallback");
  assert.equal(fallback.warnings[0].code, "SESSION_REQUIRED");
  assert.equal(fallback.warnings[0].fallback, "timetable");
  assert.deepEqual(fallback.classes.map(c => [c.period, c.course_code, c.room]), [
    [1, "C1013", "R101"],
    [2, "C1012", "模擬ラボ"],
    [3, "C1017", "R101"],
  ]);

  // 2. Failure is cached for 15 minutes (no repeated login attempts).
  now += 15 * 60 * 1000 - 1;
  const cachedFallback = await getTimetable({ date: "2026-12-22", ...opts });
  assert.equal(cachedFallback.schedule_cache, "hit");
  assert.equal(cachedFallback.schedule_source, "timetable_fallback");
  assert.equal(listCourses.mock.callCount(), 1);

  // 3. After 15 minutes, retries: unparsed table still falls back with WEBCLASS_TIMETABLE_UNPARSED.
  mode = "unparsed";
  now += 1;
  const unparsed = await getTimetable({ date: "2026-12-22", ...opts });
  assert.equal(unparsed.schedule_source, "timetable_fallback");
  assert.equal(unparsed.warnings[0].code, "WEBCLASS_TIMETABLE_UNPARSED");
  assert.equal(unparsed.warnings[0].fallback, "timetable");

  // 4. After 15m retry TTL expires on unparsed roster, recovers cleanly to dynamic WebClass.
  mode = "ok";
  now += 15 * 60 * 1000 + 1;
  const recovered = await getTimetable({ date: "2026-12-22", ...opts });
  assert.equal(recovered.schedule_source, "webclass");
  assert.deepEqual(recovered.warnings, []);

  // 5. Outage for an unconfigured semester fails closed (never serves 2026 fall config for 2027 spring).
  mode = "fail";
  await assert.rejects(
    getTimetable({ date: "2027-05-11", ...opts }),
    { code: "SESSION_REQUIRED" }
  );
});

test("getTimetable and getSyllabusInfo share the 24-hour WebClass roster cache and coalesce concurrent cold reads", async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "uf-timetable-cache-"));
  t.after(() => rm(cacheDir, { force: true, recursive: true }));

  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const listCourses = t.mock.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return {
      courses: [
        { course_code: "C1015", course_name: "模擬調査1 (2026-秋学期-木2)", schedule_slots: [{ weekday: 4, period: 2 }] },
      ],
    };
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    const params = new URL(url).searchParams;
    if (params.get("kodo_2") === "C1015") {
      return catalogHtml({ course_code: "C1015", syllabus_id: 9100006, course_name: "模擬調査1", year: 2026, label: "秋学期授業" });
    }
    if (params.get("kodo_2") === "C1021") {
      return catalogHtml({ course_code: "C1021", syllabus_id: 9100009, course_name: "集中演習（模擬技術）", year: 2026, label: "秋学期集中" });
    }
    const id = params.get("no_id");
    const code = { 9100006: "C1015", 9100009: "C1021" }[id];
    return new Response(
      `<h2 class="subjectTitle"><span class="jp">模擬調査1</span></h2><h3><span class="jp">教員</span></h3>` +
      syllabusHtml({ code }) +
      `<h3 class="subjectSubTitle"><span class="jp">成績評価の方法と基準</span></h3><div class="subjectDetail">試験100%</div>`
    );
  });

  const opts = { cacheDir, courseMapPath: fixtureMapPath, listCourses };
  const [tt1, tt2, syl] = await Promise.all([
    getTimetable({ date: "2026-12-17", ...opts }),
    getTimetable({ date: "2026-12-17", ...opts }),
    getSyllabusInfo({ ...opts, year: 2026, term: "fall", course: "模擬調査1" }),
  ]);
  assert.equal(listCourses.mock.callCount(), 1);
  assert.equal(tt1.classes[0].course_code, "C1015");
  assert.equal(tt2.classes[0].course_code, "C1015");
  assert.equal(syl.courses[0].course_code, "C1015");

  // Still cached at 24h - 1ms, expires at 24h.
  now += 24 * 60 * 60 * 1000 - 1;
  assert.equal((await getTimetable({ date: "2026-12-17", ...opts })).schedule_cache, "hit");
  assert.equal(listCourses.mock.callCount(), 1);

  now += 1;
  assert.equal((await getTimetable({ date: "2026-12-17", ...opts })).schedule_cache, "miss");
  assert.equal(listCourses.mock.callCount(), 2);
});

test("getTimetable refuses to pick a sole dynamic catalog match when another row failed to parse", async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "uf-timetable-failed-row-"));
  t.after(() => rm(cacheDir, { force: true, recursive: true }));
  const listCourses = async () => ({
    courses: [
      { course_code: "J9123", course_name: "新科目 (2027-春学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] },
    ],
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => catalogHtml(
    { course_code: "J9123", syllabus_id: 2700001, course_name: "", year: 2027, label: "春学期授業", faculty: "AK" },
    { course_code: "J9123", syllabus_id: 2700002, course_name: "別学部", year: 2027, label: "春学期授業", faculty: "AN" },
  ));
  const result = await getTimetable({ date: "2027-05-11", cacheDir, courseMapPath: fixtureMapPath, listCourses });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(result.classes[0].room, null);
  assert.equal(result.classes[0].room_source, "unconfirmed");
  assert.equal(result.classes[0].syllabus_url, null);
  assert.ok(result.warnings.some(w => w.code === "SYLLABUS_UNAVAILABLE" && w.course_code === "J9123"));
  assert.deepEqual(result.warnings.find(w => w.code === "SYLLABUS_PARTIAL"),
    { code: "SYLLABUS_PARTIAL", total: 2, failed_rows: 1, course_code: "J9123" });
});

test("MCP get_timetable preserves read-only schema and rejects internal overrides", async () => {
  const tool = MCP_TOOLS.find(item => item.name === "get_timetable");
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["date"]);
  const { handleMessage } = createMcpHandler();
  for (const args of [{ cacheDir: "/tmp" }, { listCourses: true }, { courseMapPath: "/tmp/x" }]) {
    const { result } = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_timetable", arguments: args } });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error.code, "INVALID_ARGUMENT");
  }
});
