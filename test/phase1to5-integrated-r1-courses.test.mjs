import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runCoursesAdd } from "../src/cli/courses-cmd.mjs";
import { loadCourseFolderConfig, matchesCourseCode, taskCourseCode } from "../src/core/config.mjs";
import { getSyllabusInfo, getTimetable } from "../src/index.mjs";

function makeTempDir(prefix = "uf-p15r1-c-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEnv(root) {
  const home = path.join(root, "home");
  return {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: path.join(home, ".config", "university-fetch"),
    UNIVERSITY_FETCH_CACHE_DIR: path.join(home, ".cache", "university-fetch"),
  };
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

const section = (label, body) => `<h3 class="subjectSubTitle active"><span class="jp">${label}</span>
  <span class="en">English</span></h3><div class="subjectDetail">${body}</div>`;

function syllabusPage(
  code,
  {
    year = 2026,
    courseName = "合成科目",
    termLabel = "秋学期",
    classroom = "Lab-A",
  } = {}
) {
  return `<h2 class="subjectTitle"><div class="code">ABC</div><span class="jp">${courseName}</span><span class="en">Title</span></h2>
    <h3><span class="jp">担当　教員</span><span class="en">Teacher</span></h3>
    <table>${Object.entries({ 年度: year, 授業コード: code, 開講時期: termLabel, 教室名称: classroom })
      .map(([k, v]) => `<tr><td><span class="jp">${k}</span></td><td>${v}</td></tr>`).join("")}</table>
    ${section("授業計画", "<h4>第1回[対面]：導入</h4><p>説明</p>")}
    ${section("成績評価の方法と基準", "<p>課題（～50％）、試験（～50％）</p>")}
    ${section("テキスト（教科書）", "<p>上巻</p>")}
    ${section("参考書", "<p>特になし</p>")}`;
}

function catalogPage(rows) {
  return new Response(
    `<h2><span class="jp">（${rows.length}件）</span></h2><ul>` +
      rows
        .map(
          ({
            course_code,
            syllabus_id,
            course_name = "合成科目",
            year = 2026,
            label = "秋学期授業/Fall",
            faculty = "AK",
          }) =>
            `<li class="jp"><a href="preview.php?no_id=${syllabus_id}&amp;nendo=${year}&amp;gakubueng=${faculty}">
         <h3 class="subjectTitle"><span class="jp">${course_name}</span></h3><h4><span class="jp">教員 名</span></h4>
         <div class="subjectListSummary">
           <p><span class="item jp">授業コード</span><span class="en">Class code</span>：${course_code}</p>
           <p><span class="item jp">開講時期</span><span class="en">Term</span>：${label}</p>
         </div></a></li>`
        )
        .join("") +
      "</ul>"
  );
}

async function makeCourseFixture(t, courses = [{ code: "webclass:S0003", folder: "Three" }]) {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = makeEnv(root);
  const baseDir = path.join(root, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  const mapPath = path.join(root, "course-folders.json");
  for (const { code, folder } of courses) {
    const added = await runCoursesAdd({
      env,
      isTTY: false,
      code,
      folder,
      baseDir,
      courseMapPath: mapPath,
    });
    assert.equal(added.action, "added");
  }
  const saved = JSON.parse(fs.readFileSync(mapPath, "utf8"));
  const mappings = loadCourseFolderConfig(mapPath, { env }).courses;
  return { root, env, baseDir, mapPath, saved, mappings };
}

function writeTimetable(filePath, classes = []) {
  writeJson(filePath, {
    version: 1,
    year: 2026,
    term: "fall",
    default_faculty_code: "AK",
    calendar: {
      url: "https://calendar.example.test/",
      periods: [["2026-10-01", "2026-12-23"]],
      no_classes: [],
      makeup_days: [],
      classes_on_holidays: [],
    },
    classes,
    overrides: [],
  });
}

const S0003_CLASS = {
  course_code: "S0003",
  course_name: "合成科目",
  weekday: 4,
  period: 2,
  syllabus_id: 9100123,
  syllabus_faculty: "AK",
  faculty_room: "R-CONF",
};

async function makeSyllabusCache(t) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "uf-p15r1-c-cache-"));
  t.after(() => rmDir(dir));
  return dir;
}

function rmDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test("P15R1-F4: courses add stores qualified webclass canonical_code while task/matches codes resolve to S0003", async (t) => {
  const { saved, mappings } = await makeCourseFixture(t);

  assert.equal(saved.courses.length, 1);
  assert.equal(saved.courses[0].canonical_code, "webclass:S0003");
  assert.deepEqual(saved.courses[0].keys, ["webclass:S0003"]);

  assert.equal(taskCourseCode("webclass", "S0003", mappings), "S0003");
  assert.equal(taskCourseCode("webclass", "s0003", mappings), "S0003");
  assert.equal(matchesCourseCode("webclass", "S0003", "S0003", mappings), true);
  assert.equal(matchesCourseCode("webclass", "S0003", "webclass:S0003", mappings), true);
  assert.equal(matchesCourseCode("webclass", "S0003", "webclass:s0003", mappings), true);
});

test("P15R1-F4: getSyllabusInfo queries the catalog with S0003 for qualified webclass mappings", async (t) => {
  const { root, env, mapPath } = await makeCourseFixture(t);
  const timetablePath = path.join(root, "timetable.json");
  writeTimetable(timetablePath, [S0003_CLASS]);

  const catalogQueries = [];
  const detailIds = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const params = new URL(url).searchParams;
    const kodo = params.get("kodo_2");
    if (kodo !== null) {
      catalogQueries.push(kodo);
      return kodo === "S0003"
        ? catalogPage([{ course_code: "S0003", syllabus_id: 9100123 }])
        : catalogPage([]);
    }
    const detailId = params.get("no_id");
    detailIds.push(detailId);
    assert.equal(params.get("nendo"), "2026");
    assert.equal(params.get("gakubueng"), "AK");
    if (detailId === "9100123") return new Response(syllabusPage("S0003"));
    return new Response("missing", { status: 500 });
  });

  const cacheDir = await makeSyllabusCache(t);
  const result = await getSyllabusInfo({
    course: "S0003",
    year: 2026,
    term: "fall",
    cacheDir,
    courseMapPath: mapPath,
    timetablePath,
    facultyCode: "AK",
    env,
  });

  assert.equal(result.ok, true);
  assert.equal(result.courses.length, 1);
  assert.equal(result.courses[0].course_code, "S0003");
  assert.equal(result.courses[0].syllabus_id, 9100123);
  assert.deepEqual(result.courses[0].error, undefined);
  assert.deepEqual(catalogQueries, ["S0003"]);
  assert.equal(catalogQueries.includes("WEBCLASS:S0003"), false);
  assert.deepEqual(detailIds, ["9100123"]);

  const qualifiedCacheDir = await makeSyllabusCache(t);
  const qualified = await getSyllabusInfo({
    course: "webclass:S0003",
    year: 2026,
    term: "fall",
    cacheDir: qualifiedCacheDir,
    courseMapPath: mapPath,
    timetablePath,
    facultyCode: "AK",
    env,
  });
  assert.equal(qualified.ok, true);
  assert.equal(qualified.courses[0].course_code, "S0003");
  assert.deepEqual(catalogQueries, ["S0003", "S0003"]);
  assert.equal(catalogQueries.includes("WEBCLASS:S0003"), false);
});

test("P15R1-F4: getTimetable matches S0003 academic-period entries against qualified webclass mappings", async (t) => {
  const { root, env, mapPath } = await makeCourseFixture(t);
  const timetablePath = path.join(root, "timetable.json");
  writeTimetable(timetablePath, [S0003_CLASS]);

  const listCourses = t.mock.fn(async () => ({
    courses: [
      {
        course_code: "S0003",
        course_name: "合成科目 (2026-秋学期-木2)",
        course_url:
          "https://lms2025.hosei.ac.jp/webclass/course.php/26_S0003_2_portal_x/login",
        schedule_slots: [{ weekday: 4, period: 2 }],
      },
    ],
    warnings: [],
  }));

  const catalogQueries = [];
  const detailIds = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const params = new URL(url).searchParams;
    const kodo = params.get("kodo_2");
    if (kodo !== null) {
      catalogQueries.push(kodo);
      return kodo === "S0003"
        ? catalogPage([{ course_code: "S0003", syllabus_id: 9100123 }])
        : catalogPage([]);
    }
    const detailId = params.get("no_id");
    detailIds.push(detailId);
    if (detailId === "9100123") {
      return new Response(
        syllabusPage("S0003", { classroom: "各学部・研究科等の時間割等で確認" })
      );
    }
    return new Response("missing", { status: 500 });
  });

  const cacheDir = await makeSyllabusCache(t);
  const result = await getTimetable({
    date: "2026-12-03",
    cacheDir,
    courseMapPath: mapPath,
    timetablePath,
    facultyCode: "AK",
    listCourses,
    env,
  });

  assert.equal(result.ok, true);
  assert.equal(result.schedule_source, "webclass");
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(
    result.classes.map((c) => [c.course_code, c.course_name, c.period, c.room, c.room_source]),
    [["S0003", "合成科目", 2, "R-CONF", "faculty_timetable"]]
  );
  assert.equal(result.classes[0].syllabus_url.includes("no_id=9100123"), true);
  assert.deepEqual(catalogQueries, ["S0003"]);
  assert.equal(catalogQueries.includes("WEBCLASS:S0003"), false);
  assert.deepEqual(detailIds, ["9100123"]);
});

test("P15R1-F4: webclass:8202 and moodle:8202 remain distinct through task and match code resolution", async (t) => {
  const { saved, mappings } = await makeCourseFixture(t, [
    { code: "webclass:8202", folder: "WC8202" },
    { code: "moodle:8202", folder: "MD8202" },
  ]);

  assert.deepEqual(
    saved.courses.map((row) => [row.folder, row.canonical_code, row.keys]).sort(),
    [
      ["MD8202", "moodle:8202", ["moodle:8202"]],
      ["WC8202", "webclass:8202", ["webclass:8202"]],
    ]
  );

  assert.equal(taskCourseCode("webclass", "8202", mappings), "8202");
  assert.equal(taskCourseCode("moodle", "8202", mappings), "moodle:8202");
  assert.notEqual(
    taskCourseCode("webclass", "8202", mappings),
    taskCourseCode("moodle", "8202", mappings)
  );

  assert.equal(matchesCourseCode("webclass", "8202", "webclass:8202", mappings), true);
  assert.equal(matchesCourseCode("moodle", "8202", "moodle:8202", mappings), true);
  assert.equal(matchesCourseCode("webclass", "8202", "8202", mappings), true);
  assert.equal(matchesCourseCode("moodle", "8202", "8202", mappings), true);
  assert.equal(matchesCourseCode("webclass", "8202", "moodle:8202", mappings), false);
  assert.equal(matchesCourseCode("moodle", "8202", "webclass:8202", mappings), false);
});
