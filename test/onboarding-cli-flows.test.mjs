// Feature-based test suite: phase1to5-integrated-r1-courses.test.mjs + phase1to5-integrated-r1-onboarding.test.mjs + phase1to5-integrated-r2-init-cli.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCoursesAdd } from "../src/cli/courses-cmd.mjs";
import { loadCourseFolderConfig, matchesCourseCode, taskCourseCode } from "../src/core/config.mjs";
import { getSyllabusInfo, getTimetable } from "../src/index.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/* === former phase1to5-integrated-r1-courses.test.mjs === */
{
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
}

/* === former phase1to5-integrated-r1-onboarding.test.mjs === */
await (async () => {
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

const PLAYWRIGHT_STUB_PACKAGE_JSON = JSON.stringify({
  name: "playwright",
  version: "1.65.1",
  type: "module",
  main: "index.js",
});
const PLAYWRIGHT_STUB_SOURCE =
  'export const chromium = { executablePath: () => process.env.UF_FAKE_CHROMIUM || "" };\n';
const CHEERIO_STUB_PACKAGE_JSON = JSON.stringify({
  name: "cheerio",
  version: "1.2.0",
  main: "index.js",
});
const CHEERIO_STUB_SOURCE = [
  "exports.load = function load() {",
  "  const api = () => api;",
  "  api.remove = () => api;",
  "  api.each = () => api;",
  "  api.removeAttr = () => api;",
  "  api.html = () => '';",
  "  return api;",
  "};",
  "",
].join("\n");

// The exported public snapshot intentionally excludes node_modules. When this test runs
// directly against a fresh snapshot (or a bare checkout), provide minimal runtime stubs
// for top-level imports only, and remove them again on process exit.
function ensureTestRuntimeDependencies() {
  const nodeModulesDir = path.join(REPO_ROOT, "node_modules");
  const nodeModulesExisted = fs.existsSync(nodeModulesDir);
  const createdDirs = [];
  const ensurePackage = (name, packageJson, source) => {
    const pkgDir = path.join(nodeModulesDir, name);
    if (fs.existsSync(pkgDir)) return;
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), packageJson);
    fs.writeFileSync(path.join(pkgDir, "index.js"), source);
    createdDirs.push(pkgDir);
  };
  ensurePackage("playwright", PLAYWRIGHT_STUB_PACKAGE_JSON, PLAYWRIGHT_STUB_SOURCE);
  ensurePackage("cheerio", CHEERIO_STUB_PACKAGE_JSON, CHEERIO_STUB_SOURCE);
  if (createdDirs.length > 0) {
    process.on("exit", () => {
      for (const dir of createdDirs.reverse()) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
      if (!nodeModulesExisted) {
        try {
          fs.rmdirSync(nodeModulesDir);
        } catch {
          // Ignore if not empty (e.g. another dependency was installed concurrently).
        }
      }
    });
  }
}

ensureTestRuntimeDependencies();
const { runDoctor } = await import("../src/cli/doctor.mjs");
const { runInit } = await import("../src/cli/init.mjs");

function resolveReadmePath() {
  const publicReadme = path.join(REPO_ROOT, "README.public.md");
  if (fs.existsSync(publicReadme)) return publicReadme;
  const snapshotReadme = path.join(REPO_ROOT, "README.md");
  assert.equal(
    fs.existsSync(snapshotReadme),
    true,
    "Expected README.public.md (source repo) or README.md (exported public snapshot)"
  );
  return snapshotReadme;
}

const README_PATH = resolveReadmePath();

function makeTempDir(prefix = "uf-p15r1-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestEnv(tmpRoot) {
  const home = path.join(tmpRoot, "home");
  const configDir = path.join(home, ".config", "university-fetch");
  const cacheDir = path.join(home, ".cache", "university-fetch");
  return {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: cacheDir,
  };
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function writeFakeExec(dir, name, content = "#!/bin/sh\nexit 0\n") {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function runCli(args, { env, input } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: { ...env },
    input,
    encoding: "utf8",
    timeout: 20000,
  });
}

function passingSpawn(cmd) {
  if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
  if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" };
  return { status: 1, stdout: "", stderr: "" };
}

function makeDoctorFixture(tmpRoot, env, { baseDir, profileDir, manifestPath, courseMapPath } = {}) {
  const fakeChrome = writeFakeExec(path.join(tmpRoot, "bin"), "chrome");
  const resolvedBase = baseDir || path.join(tmpRoot, "materials");
  const resolvedProfile = profileDir || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile");
  const resolvedManifest = manifestPath || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const resolvedMap = courseMapPath || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");

  fs.mkdirSync(resolvedBase, { recursive: true });
  fs.mkdirSync(resolvedProfile, { recursive: true });
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: resolvedBase,
    default_faculty_code: "AK",
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  writeJson(resolvedMap, {
    version: 1,
    base_dir: resolvedBase,
    courses: [{ canonical_code: "C0101", folder: "Sample", keys: ["webclass:C0101"] }],
  });
  writeJson(resolvedManifest, { version: 1, base_dir: resolvedBase, entries: {} });

  return {
    env,
    platform: "linux",
    nodeVersion: "22.14.0",
    chromiumPath: fakeChrome,
    spawn: passingSpawn,
    probeMoodle: async () => true,
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend: "none" },
      moodle: { configured: false, username: null, backend: "none" },
    }),
    courseMapPath: resolvedMap,
    manifestPath: resolvedManifest,
    profileDir: resolvedProfile,
  };
}

function extractFencedCodeBlocks(markdown, language) {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  let current = null;
  let startLine = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (current === null) {
      const match = line.match(/^```([A-Za-z0-9_-]*)\s*$/);
      if (match && match[1] === language) {
        current = [];
        startLine = i + 1;
      }
    } else if (/^```\s*$/.test(line)) {
      blocks.push({ code: current.join("\n"), startLine });
      current = null;
    } else {
      current.push(line);
    }
  }
  return blocks;
}

function findExecutable(name) {
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep searching.
    }
  }
  return null;
}

function createInstallTestProject(tmpRoot) {
  const projectRoot = path.join(tmpRoot, "project");
  for (const rel of ["scripts", "bin", "src", "config", "package.json"]) {
    fs.cpSync(path.join(REPO_ROOT, rel), path.join(projectRoot, rel), { recursive: true });
  }
  const playwrightDir = path.join(projectRoot, "node_modules", "playwright");
  fs.mkdirSync(playwrightDir, { recursive: true });
  fs.writeFileSync(path.join(playwrightDir, "package.json"), PLAYWRIGHT_STUB_PACKAGE_JSON);
  fs.writeFileSync(path.join(playwrightDir, "index.js"), PLAYWRIGHT_STUB_SOURCE);
  const cheerioDir = path.join(projectRoot, "node_modules", "cheerio");
  fs.mkdirSync(cheerioDir, { recursive: true });
  fs.writeFileSync(path.join(cheerioDir, "package.json"), CHEERIO_STUB_PACKAGE_JSON);
  fs.writeFileSync(path.join(cheerioDir, "index.js"), CHEERIO_STUB_SOURCE);
  return projectRoot;
}

function runInstallScriptWithMinimalPath(tmpRoot, projectRoot, { includeBrowserTools }) {
  const toolDir = path.join(tmpRoot, "tools");
  fs.mkdirSync(toolDir, { recursive: true });
  const hostTools = ["uname", "dirname", "readlink", "chmod", "mkdir", "ln", "cat"];
  fs.symlinkSync(process.execPath, path.join(toolDir, "node"));
  const bashPath = findExecutable("bash") || "/bin/bash";
  for (const name of hostTools) {
    const target = findExecutable(name);
    assert.ok(target, `host tool "${name}" must be available for install.sh test`);
    fs.symlinkSync(target, path.join(toolDir, name));
  }
  const fakeChrome = writeFakeExec(toolDir, "fake-chrome", "#!/bin/sh\nexit 0\n");
  writeFakeExec(toolDir, "qpdf", "#!/bin/sh\necho 'qpdf version 11.9.0'\n");
  writeFakeExec(toolDir, "python3", "#!/bin/sh\necho 'UF_PY_OK 3.8.0'\n");
  writeFakeExec(toolDir, "npm", "#!/bin/sh\necho '10.9.0'\n");
  if (includeBrowserTools) {
    writeFakeExec(toolDir, "lsof", "#!/bin/sh\necho 'lsof stub'\n");
    writeFakeExec(toolDir, "ps", "#!/bin/sh\necho 'ps stub'\n");
  }

  const home = path.join(tmpRoot, "home");
  const configDir = path.join(home, ".config", "university-fetch");
  writeJson(path.join(configDir, "runtime.json"), {
    version: 2,
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  const binDir = path.join(tmpRoot, "bin-out");
  const env = {
    HOME: home,
    PATH: toolDir,
    UF_FAKE_CHROMIUM: fakeChrome,
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(home, ".cache", "university-fetch"),
    LANG: "en_US.UTF-8",
  };
  return spawnSync(
    bashPath,
    [path.join(projectRoot, "scripts", "install.sh"), "--skip-install", "--bin-dir", binDir],
    {
      env,
      cwd: tmpRoot,
      encoding: "utf8",
      timeout: 30000,
    }
  );
}

// P15R1-F3 (Medium): lsof / ps dependency checks in doctor and install.sh + README prerequisites
test("P15R1-F3: doctor checks lsof/ps on POSIX and emits actionable Linux install guidance", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorFixture(tmp, env);

  // Both tools missing on Linux -> warn with actionable apt-get guidance while ok stays true.
  const missingReport = await runDoctor({
    ...deps,
    platform: "linux",
    commandExists: () => false,
  });
  for (const binary of ["lsof", "ps"]) {
    const check = missingReport.checks.find((c) => c.id === `dep.${binary}`);
    assert.ok(check, `doctor must report dep.${binary}`);
    assert.equal(check.category, "dependencies");
    assert.equal(check.status, "warn");
    assert.match(check.message, new RegExp(`\\b${binary}\\b`));
    assert.ok(
      check.next_steps.some((step) => step.includes("sudo apt-get install -y lsof procps")),
      `expected Linux install hint in dep.${binary} next_steps: ${JSON.stringify(check.next_steps)}`
    );
  }
  assert.equal(missingReport.ok, true);
  assert.equal(missingReport.status, "warn");

  // Default spawn-based probe treats ENOENT as missing and a runnable binary as available.
  const enoent = Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" });
  const defaultProbeReport = await runDoctor({
    ...deps,
    platform: "linux",
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
      if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" };
      if (cmd === "lsof") return { status: null, stdout: "", stderr: "", error: enoent };
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(defaultProbeReport.checks.find((c) => c.id === "dep.lsof").status, "warn");
  assert.equal(defaultProbeReport.checks.find((c) => c.id === "dep.ps").status, "ok");

  // macOS hint references the system paths; win32 skips these POSIX-only checks.
  const darwinReport = await runDoctor({
    ...deps,
    platform: "darwin",
    commandExists: () => false,
  });
  const darwinCheck = darwinReport.checks.find((c) => c.id === "dep.lsof");
  assert.equal(darwinCheck.status, "warn");
  assert.match(darwinCheck.next_steps[0], /\/usr\/sbin\/lsof/);
  assert.match(darwinCheck.next_steps[0], /\/bin\/ps/);

  const winReport = await runDoctor({
    ...deps,
    platform: "win32",
    commandExists: () => false,
  });
  assert.equal(
    winReport.checks.some((c) => c.id === "dep.lsof" || c.id === "dep.ps"),
    false
  );
});

test("P15R1-F3: scripts/install.sh warns when lsof or ps is absent from PATH", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const syntax = spawnSync("bash", ["-n", INSTALL_SCRIPT], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const projectRoot = createInstallTestProject(tmp);

  const missingResult = runInstallScriptWithMinimalPath(
    path.join(tmp, "missing"),
    projectRoot,
    { includeBrowserTools: false }
  );
  assert.equal(
    missingResult.status,
    0,
    `install.sh failed without lsof/ps: ${missingResult.stderr}\n${missingResult.stdout}`
  );
  assert.match(missingResult.stdout, /\[WARN\][^\n]*Missing browser ownership verification tool\(s\):[^\n]*lsof[^\n]*ps/);
  assert.match(missingResult.stdout, /browser ownership/i);
  if (process.platform === "linux") {
    assert.ok(
      missingResult.stdout.includes("sudo apt-get install -y lsof procps"),
      `expected Linux lsof/procps install hint in install.sh output:\n${missingResult.stdout}`
    );
  }

  const presentResult = runInstallScriptWithMinimalPath(
    path.join(tmp, "present"),
    projectRoot,
    { includeBrowserTools: true }
  );
  assert.equal(
    presentResult.status,
    0,
    `install.sh failed with lsof/ps present: ${presentResult.stderr}\n${presentResult.stdout}`
  );
  assert.ok(
    presentResult.stdout.includes("[OK] Browser ownership verification tools available (lsof, ps)"),
    `expected OK tool line when lsof/ps are present:\n${presentResult.stdout}`
  );
  assert.ok(!presentResult.stdout.includes("Missing browser ownership verification tool"));
});

// P15R1-F5 (Medium): init --create-base-dir for non-interactive / fresh onboarding
test("P15R1-F5: init --yes --create-base-dir creates a missing base_dir with safety guards", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Fresh empty HOME + --yes --create-base-dir creates base_dir.
  const fresh1 = path.join(tmp, "fresh-create");
  const env1 = makeTestEnv(fresh1);
  const dest1 = path.join(fresh1, "home", "Documents", "University");
  const createRes = await runInit({
    env: env1,
    platform: "linux",
    isTTY: false,
    yes: true,
    createBaseDir: true,
    facultyCode: "AK",
    baseDir: dest1,
    backend: "none",
    vpnMode: "external",
  });
  assert.equal(createRes.ok, true);
  assert.equal(createRes.base_dir_created, true);
  assert.equal(fs.existsSync(dest1), true);
  assert.equal(createRes.runtime.base_dir, dest1);
  const savedRuntime = JSON.parse(fs.readFileSync(createRes.config_path, "utf8"));
  assert.equal(savedRuntime.base_dir, dest1);

  // 2. Without --create-base-dir, non-interactive init preserves existing behavior.
  const fresh2 = path.join(tmp, "fresh-no-create");
  const env2 = makeTestEnv(fresh2);
  const dest2 = path.join(fresh2, "home", "Documents", "University");
  const noCreateRes = await runInit({
    env: env2,
    platform: "linux",
    isTTY: false,
    yes: true,
    facultyCode: "AK",
    baseDir: dest2,
    backend: "none",
    vpnMode: "external",
  });
  assert.equal(noCreateRes.ok, true);
  assert.equal(noCreateRes.base_dir_created, false);
  assert.equal(fs.existsSync(dest2), false);

  // 3. CLI flag parsing: --create-base-dir creates, --create-base-dir=false does not.
  const fresh3 = path.join(tmp, "cli-create");
  const env3 = makeTestEnv(fresh3);
  const dest3 = path.join(fresh3, "home", "Documents", "University");
  const cliCreate = runCli(
    [
      "init",
      "--yes",
      "--base-dir",
      dest3,
      "--create-base-dir",
      "--faculty-code",
      "AK",
      "--backend",
      "none",
      "--vpn-mode",
      "external",
    ],
    { env: env3 }
  );
  assert.equal(cliCreate.status, 0, cliCreate.stderr || cliCreate.stdout);
  const cliCreateJson = JSON.parse(cliCreate.stdout);
  assert.equal(cliCreateJson.ok, true);
  assert.equal(cliCreateJson.base_dir_created, true);
  assert.equal(fs.existsSync(dest3), true);

  const fresh4 = path.join(tmp, "cli-no-create");
  const env4 = makeTestEnv(fresh4);
  const dest4 = path.join(fresh4, "home", "Documents", "University");
  const cliNoCreate = runCli(
    [
      "init",
      "--yes",
      "--base-dir",
      dest4,
      "--create-base-dir=false",
      "--faculty-code",
      "AK",
      "--backend",
      "none",
      "--vpn-mode",
      "external",
    ],
    { env: env4 }
  );
  assert.equal(cliNoCreate.status, 0, cliNoCreate.stderr || cliNoCreate.stdout);
  const cliNoCreateJson = JSON.parse(cliNoCreate.stdout);
  assert.equal(cliNoCreateJson.base_dir_created, false);
  assert.equal(fs.existsSync(dest4), false);

  // 4. Safety guards: repository config/, symlinks, and unmounted external mount roots are refused.
  const guardEnv = makeTestEnv(path.join(tmp, "guards"));
  const repoConfigDest = path.join(REPO_ROOT, "config", "p15r1-should-not-exist");
  await assert.rejects(
    () =>
      runInit({
        env: guardEnv,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: repoConfigDest,
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(repoConfigDest), false);

  const repoLink = path.join(tmp, "repo-config-link");
  fs.symlinkSync(path.join(REPO_ROOT, "config"), repoLink, "dir");
  await assert.rejects(
    () =>
      runInit({
        env: guardEnv,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: path.join(repoLink, "p15r1-should-not-exist"),
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "config", "p15r1-should-not-exist")), false);

  const danglingTarget = path.join(tmp, "dangling-target");
  const danglingLink = path.join(tmp, "dangling-base-link");
  fs.symlinkSync(danglingTarget, danglingLink, "dir");
  await assert.rejects(
    () =>
      runInit({
        env: guardEnv,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: danglingLink,
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(danglingTarget), false);

  const uniqueSuffix = `p15r1-unmounted-${process.pid}-${Date.now()}`;
  for (const externalPath of [
    path.join("/Volumes", uniqueSuffix, "materials"),
    path.join("/mnt", uniqueSuffix, "materials"),
  ]) {
    await assert.rejects(
      () =>
        runInit({
          env: guardEnv,
          platform: "linux",
          isTTY: false,
          yes: true,
          createBaseDir: true,
          baseDir: externalPath,
          backend: "none",
          vpnMode: "disabled",
        }),
      (err) => err.code === "INVALID_ARGUMENT",
      `expected ${externalPath} to be refused`
    );
    assert.equal(fs.existsSync(externalPath), false);
  }
});

// P15R1-F7 (Low): doctor accepts --timetable and uses explicit override over malformed default
test("P15R1-F7: doctor --timetable overrides a malformed default timetable", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorFixture(tmp, env);

  const malformedTimetablePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "timetable.json");
  fs.writeFileSync(malformedTimetablePath, "{ malformed timetable json");

  const validTimetablePath = path.join(tmp, "valid-timetable.json");
  writeJson(validTimetablePath, { classes: [], overrides: [] });

  // Without override, doctor reports config.timetable error and suggests --timetable.
  const brokenReport = await runDoctor({ ...deps, platform: "linux", commandExists: () => true });
  const brokenCheck = brokenReport.checks.find((c) => c.id === "config.timetable");
  assert.ok(brokenCheck, "expected config.timetable error for malformed default timetable");
  assert.equal(brokenCheck.status, "error");
  assert.match(brokenCheck.next_steps.join("\n"), /--timetable/);

  // With explicit timetablePath, doctor loads the valid file and clears the error.
  const fixedReport = await runDoctor({
    ...deps,
    platform: "linux",
    commandExists: () => true,
    timetablePath: validTimetablePath,
  });
  assert.equal(
    fixedReport.checks.some((c) => c.id === "config.timetable"),
    false,
    JSON.stringify(fixedReport.checks.find((c) => c.id === "config.timetable"))
  );
  assert.equal(fixedReport.ok, true);

  // CLI: --timetable is accepted on doctor (no INVALID_ARGUMENT) and clears config.timetable.
  const cliBroken = runCli(
    ["doctor", "--vpn-mode", "disabled", "--backend", "none", "--pretty"],
    { env }
  );
  const cliBrokenJson = JSON.parse(cliBroken.stdout);
  assert.ok(
    Array.isArray(cliBrokenJson.checks) &&
      cliBrokenJson.checks.some((c) => c.id === "config.timetable" && c.status === "error"),
    cliBroken.stdout
  );

  const cliFixed = runCli(
    [
      "doctor",
      "--vpn-mode",
      "disabled",
      "--backend",
      "none",
      "--timetable",
      validTimetablePath,
      "--pretty",
    ],
    { env }
  );
  const cliFixedJson = JSON.parse(cliFixed.stdout);
  assert.equal(cliFixedJson.error, undefined, cliFixed.stdout);
  assert.ok(Array.isArray(cliFixedJson.checks), cliFixed.stdout);
  assert.equal(
    cliFixedJson.checks.some((c) => c.id === "config.timetable"),
    false,
    JSON.stringify(cliFixedJson.checks.find((c) => c.id === "config.timetable"))
  );

  // Help documents both new flags.
  const helpRes = runCli(["--help"], { env });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--timetable <path>/);
  assert.match(helpRes.stdout, /--create-base-dir/);
});

// P15R1-F2 (README) / F3 (README) / F6 (Low): onboarding README correctness and bash syntax
test("P15R1-F2/F3/F6: README documents pipe-for-MCP-only, lsof/procps, --create-base-dir, and S0001 keys", () => {
  const readmeText = fs.readFileSync(README_PATH, "utf8");

  // F2: CLI config examples must NOT switch browser.transport to pipe globally.
  assert.doesNotMatch(
    readmeText,
    /config\s+set\s+browser\.transport\s+pipe/,
    "README must not recommend `config set browser.transport pipe` for CLI workflows"
  );
  assert.ok(readmeText.includes("cdp"), "README must document keeping the default cdp transport for CLI");
  assert.match(
    readmeText,
    /CLI[\s\S]{0,240}cdp|cdp[\s\S]{0,240}CLI/,
    "README must explain CLI workflows keep the default cdp transport"
  );
  assert.match(
    readmeText,
    /セッションのみの Cookie|セッション Cookie/,
    "README must explain that pipe transport drops session-only cookies across CLI commands"
  );
  const jsonBlocks = extractFencedCodeBlocks(readmeText, "json");
  const mcpBlock = jsonBlocks.find((block) => block.code.includes("mcpServers"));
  assert.ok(mcpBlock, "README must include an MCP client config JSON snippet");
  const mcpConfig = JSON.parse(mcpBlock.code);
  assert.equal(
    mcpConfig.mcpServers["university-fetch"].env.UNIVERSITY_FETCH_BROWSER_TRANSPORT,
    "pipe"
  );

  // F3: Linux prerequisites and install commands include lsof and procps.
  const prereqStart = readmeText.indexOf("### 1. 前提ソフトウェア");
  const prereqEnd = readmeText.indexOf("### 2. インストール", prereqStart);
  assert.ok(prereqStart >= 0 && prereqEnd > prereqStart, "README must contain prerequisites section");
  const prerequisites = readmeText.slice(prereqStart, prereqEnd);
  assert.match(prerequisites, /\blsof\b/);
  assert.match(prerequisites, /\bprocps\b/);
  assert.match(prerequisites, /\bps\b/);
  assert.match(prerequisites, /sudo apt-get install -y[^\n]*\bqpdf\b[^\n]*\blsof\b[^\n]*\bprocps\b/);
  assert.doesNotMatch(
    prerequisites,
    /sudo apt-get install -y[^\n]*\bpython3\b/,
    "Python is optional (oci_vault only) and must not be listed in the required apt-get install command"
  );
  assert.match(prerequisites, /brew install[^\n]*\blsof\b/);

  // F5: non-interactive init example includes --create-base-dir.
  const initYesLines = readmeText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("university-fetch init --yes"));
  assert.ok(initYesLines.length >= 1, "README must include a non-interactive init --yes example");
  for (const line of initYesLines) {
    assert.ok(line.includes("--create-base-dir"), `non-interactive init example must include --create-base-dir: ${line}`);
  }

  // F6: first courses add example maps both webclass:S0001 and moodle:9001.
  const s0001Lines = readmeText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("university-fetch courses add --code S0001"));
  assert.ok(s0001Lines.length >= 1, "README must include a S0001 courses add example");
  assert.ok(s0001Lines[0].includes("--webclass-code S0001"), s0001Lines[0]);
  assert.ok(s0001Lines[0].includes("--moodle-id 9001"), s0001Lines[0]);

  // All README bash blocks must pass bash -n.
  const bashBlocks = extractFencedCodeBlocks(readmeText, "bash");
  assert.ok(bashBlocks.length > 0, "README must contain bash code blocks");
  for (const block of bashBlocks) {
    const result = spawnSync("bash", ["-n"], { input: block.code, encoding: "utf8" });
    assert.equal(
      result.status,
      0,
      `bash -n failed for README bash block starting at line ${block.startLine}: ${result.stderr}`
    );
  }
});
})();

/* === former phase1to5-integrated-r2-init-cli.test.mjs === */
await (async () => {
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");

const PLAYWRIGHT_STUB_PACKAGE_JSON = JSON.stringify({
  name: "playwright",
  version: "1.65.1",
  type: "module",
  main: "index.js",
});
const PLAYWRIGHT_STUB_SOURCE =
  'export const chromium = { executablePath: () => process.env.UF_FAKE_CHROMIUM || "" };\n';
const CHEERIO_STUB_PACKAGE_JSON = JSON.stringify({
  name: "cheerio",
  version: "1.2.0",
  main: "index.js",
});
const CHEERIO_STUB_SOURCE = [
  "exports.load = function load() {",
  "  const api = () => api;",
  "  api.remove = () => api;",
  "  api.each = () => api;",
  "  api.removeAttr = () => api;",
  "  api.html = () => '';",
  "  return api;",
  "};",
  "",
].join("\n");

// The exported public snapshot intentionally excludes node_modules. When this test runs
// directly against a fresh snapshot (or a bare checkout), provide minimal runtime stubs
// for top-level imports only, and remove them again on process exit.
function ensureTestRuntimeDependencies() {
  const nodeModulesDir = path.join(REPO_ROOT, "node_modules");
  const nodeModulesExisted = fs.existsSync(nodeModulesDir);
  const createdDirs = [];
  const ensurePackage = (name, packageJson, source) => {
    const pkgDir = path.join(nodeModulesDir, name);
    if (fs.existsSync(pkgDir)) return;
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), packageJson);
    fs.writeFileSync(path.join(pkgDir, "index.js"), source);
    createdDirs.push(pkgDir);
  };
  ensurePackage("playwright", PLAYWRIGHT_STUB_PACKAGE_JSON, PLAYWRIGHT_STUB_SOURCE);
  ensurePackage("cheerio", CHEERIO_STUB_PACKAGE_JSON, CHEERIO_STUB_SOURCE);
  if (createdDirs.length > 0) {
    process.on("exit", () => {
      for (const dir of createdDirs.reverse()) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
      if (!nodeModulesExisted) {
        try {
          fs.rmdirSync(nodeModulesDir);
        } catch {
          // Ignore if not empty (e.g. another dependency was installed concurrently).
        }
      }
    });
  }
}

ensureTestRuntimeDependencies();
const { runInit } = await import("../src/cli/init.mjs");

function makeTempDir(prefix = "uf-p15r2-init-cli-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestEnv(tmpRoot) {
  const home = path.join(tmpRoot, "home");
  const configDir = path.join(home, ".config", "university-fetch");
  const cacheDir = path.join(home, ".cache", "university-fetch");
  return {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: cacheDir,
  };
}

function runCli(args, { env, input } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: { ...env },
    input,
    encoding: "utf8",
    timeout: 20000,
  });
}

test("P15R2-F4: init rejects unmounted external mount points (including symlinked aliases) and allows mounted volumes", async (t) => {
  const tmp = makeTempDir("uf-p15r2-f4-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const externalRoot = path.join(tmp, "external-root");
  const mountPoint = path.join(externalRoot, "usb");
  fs.mkdirSync(mountPoint, { recursive: true });
  // An unmounted mount-point stub is an ordinary directory on the parent filesystem.
  assert.equal(fs.statSync(mountPoint).dev, fs.statSync(externalRoot).dev);

  // 1. Existing empty mount-point directory (unmounted) is rejected by the default dev check.
  const env1 = makeTestEnv(path.join(tmp, "unmounted"));
  const baseDir1 = path.join(mountPoint, "materials");
  await assert.rejects(
    () =>
      runInit({
        env: env1,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: baseDir1,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [externalRoot],
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /unmounted|mounted/i.test(err.message)
  );
  assert.equal(fs.existsSync(baseDir1), false);
  assert.equal(
    fs.existsSync(path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );
  assert.equal(
    fs.existsSync(path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );

  // 2. A symlinked parent pointing at the unmounted mount point must not bypass the guard.
  const aliasToMount = path.join(tmp, "link-to-mnt");
  fs.symlinkSync(mountPoint, aliasToMount, "dir");
  const env2 = makeTestEnv(path.join(tmp, "symlink-mount"));
  const baseDir2 = path.join(aliasToMount, "materials");
  await assert.rejects(
    () =>
      runInit({
        env: env2,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: baseDir2,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [externalRoot],
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /unmounted|mounted/i.test(err.message)
  );
  assert.equal(fs.existsSync(baseDir2), false);
  assert.equal(fs.existsSync(baseDir1), false);
  assert.equal(
    fs.existsSync(path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );

  // 3. A symlinked parent pointing at the external root itself is also caught.
  const aliasToRoot = path.join(tmp, "link-to-external-root");
  fs.symlinkSync(externalRoot, aliasToRoot, "dir");
  const env3 = makeTestEnv(path.join(tmp, "symlink-root"));
  const baseDir3 = path.join(aliasToRoot, "usb", "materials");
  await assert.rejects(
    () =>
      runInit({
        env: env3,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: baseDir3,
        backend: "none",
        vpnMode: "disabled",
        externalStorageRoots: [externalRoot],
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /unmounted|mounted/i.test(err.message)
  );
  assert.equal(fs.existsSync(baseDir3), false);
  assert.equal(
    fs.existsSync(path.join(env3.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );

  // 4. Missing mount-point directory under an injected external root is also rejected.
  const missingRoot = path.join(tmp, "missing-root");
  fs.mkdirSync(missingRoot, { recursive: true });
  const envMissing = makeTestEnv(path.join(tmp, "missing-mount"));
  const missingBase = path.join(missingRoot, "absent-drive", "materials");
  await assert.rejects(
    () =>
      runInit({
        env: envMissing,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: missingBase,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [missingRoot],
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /unmounted|mounted/i.test(err.message)
  );
  assert.equal(fs.existsSync(path.join(missingRoot, "absent-drive")), false);
  assert.equal(
    fs.existsSync(path.join(envMissing.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );

  // 5. A genuinely mounted external volume succeeds cleanly.
  const mountedRoot = path.join(tmp, "mounted-root");
  const mountedMount = path.join(mountedRoot, "drive");
  fs.mkdirSync(mountedMount, { recursive: true });
  const envMounted = makeTestEnv(path.join(tmp, "mounted"));
  const mountedBase = path.join(mountedMount, "materials");
  const mountChecks = [];
  const mountedResult = await runInit({
    env: envMounted,
    platform: "linux",
    isTTY: false,
    yes: true,
    createBaseDir: true,
    baseDir: mountedBase,
    backend: "none",
    vpnMode: "disabled",
    externalRoots: [{ path: mountedRoot, mountDepth: 1 }],
    isMountedFn: (mountPointPath) => {
      mountChecks.push(mountPointPath);
      return true;
    },
  });
  assert.equal(mountedResult.ok, true);
  assert.equal(mountedResult.base_dir_created, true);
  assert.equal(fs.existsSync(mountedBase), true);
  assert.equal(mountedResult.runtime.base_dir, mountedBase);
  assert.ok(mountChecks.length > 0, "isMountedFn must be consulted for external roots");
  assert.ok(
    mountChecks.every((p) => path.resolve(p) === path.resolve(mountedMount)),
    `expected mount checks on ${mountedMount}, saw ${JSON.stringify(mountChecks)}`
  );

  // 6. An already-existing base_dir on a mounted external volume also succeeds.
  const envMountedExisting = makeTestEnv(path.join(tmp, "mounted-existing"));
  const existingResult = await runInit({
    env: envMountedExisting,
    platform: "linux",
    isTTY: false,
    yes: true,
    createBaseDir: false,
    baseDir: mountedBase,
    backend: "none",
    vpnMode: "disabled",
    externalRoots: [mountedRoot],
    isMountedFn: () => true,
  });
  assert.equal(existingResult.ok, true);
  assert.equal(existingResult.base_dir_created, false);
  assert.equal(existingResult.runtime.base_dir, mountedBase);
});

test("P15R3-F4: init validates every distinct lexical, canonical, and intermediate external mount point", async (t) => {
  const tmp = makeTempDir("uf-p15r3-f4-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // A single configured external root with a mounted volume and an unmounted volume.
  const externalRoot = path.join(tmp, "Volumes");
  const mountedVol = path.join(externalRoot, "MountedVol");
  const unmountedVol = path.join(externalRoot, "UnmountedVol");
  const unmountedPlaceholder = path.join(unmountedVol, "placeholder");
  fs.mkdirSync(mountedVol, { recursive: true });
  fs.mkdirSync(unmountedPlaceholder, { recursive: true });
  const canonicalMountedVol = fs.realpathSync(mountedVol);
  const canonicalUnmountedVol = fs.realpathSync(unmountedVol);

  // Directory symlink on the mounted volume pointing at the unmounted volume's placeholder.
  const linkOnMountedVol = path.join(mountedVol, "link");
  fs.symlinkSync(unmountedPlaceholder, linkOnMountedVol, "dir");

  const env = makeTestEnv(path.join(tmp, "cli"));
  const baseDirThroughLink = path.join(linkOnMountedVol, "materials");
  const mountChecks = [];
  const isMountedFn = (mountPointPath) => {
    const resolved = fs.realpathSync(mountPointPath);
    mountChecks.push(resolved);
    if (resolved === canonicalMountedVol) return true;
    if (resolved === canonicalUnmountedVol) return false;
    throw new Error(`unexpected external mount point check: ${mountPointPath}`);
  };

  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: baseDirThroughLink,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [{ path: externalRoot, mountDepth: 1 }],
        isMountedFn,
      }),
    (err) =>
      err.code === "INVALID_ARGUMENT" &&
      /unmounted|mounted/i.test(err.message) &&
      (err.message.includes(canonicalUnmountedVol) || err.message.includes(unmountedVol))
  );

  // Both the lexical mount (mounted) and canonical destination mount (unmounted) must be checked.
  assert.ok(
    mountChecks.includes(canonicalMountedVol),
    `expected lexical mount check for ${canonicalMountedVol}, saw ${JSON.stringify(mountChecks)}`
  );
  assert.ok(
    mountChecks.includes(canonicalUnmountedVol),
    `expected canonical mount check for ${canonicalUnmountedVol}, saw ${JSON.stringify(mountChecks)}`
  );

  // Rejection must happen before any directory or configuration writes.
  assert.equal(fs.existsSync(baseDirThroughLink), false);
  assert.equal(fs.existsSync(path.join(unmountedPlaceholder, "materials")), false);
  assert.equal(fs.existsSync(path.join(mountedVol, "materials")), false);
  assert.equal(fs.existsSync(env.UNIVERSITY_FETCH_CONFIG_DIR), false);
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );

  // An intermediate symlink target on another external mount must also be validated before
  // following the chain to the unmounted destination.
  const mountedA = path.join(externalRoot, "MountedA");
  const mountedB = path.join(externalRoot, "MountedB");
  fs.mkdirSync(mountedA, { recursive: true });
  fs.mkdirSync(mountedB, { recursive: true });
  const canonicalMountedA = fs.realpathSync(mountedA);
  const canonicalMountedB = fs.realpathSync(mountedB);
  const linkB = path.join(mountedB, "link-b");
  fs.symlinkSync(unmountedPlaceholder, linkB, "dir");
  const linkA = path.join(mountedA, "link-a");
  fs.symlinkSync(linkB, linkA, "dir");

  const chainEnv = makeTestEnv(path.join(tmp, "cli-chain"));
  const chainBaseDir = path.join(linkA, "materials");
  const chainChecks = [];
  await assert.rejects(
    () =>
      runInit({
        env: chainEnv,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: chainBaseDir,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [externalRoot],
        isMountedFn: (mountPointPath) => {
          const resolved = fs.realpathSync(mountPointPath);
          chainChecks.push(resolved);
          if (resolved === canonicalMountedA || resolved === canonicalMountedB) return true;
          if (resolved === canonicalUnmountedVol) return false;
          throw new Error(`unexpected external mount point check: ${mountPointPath}`);
        },
      }),
    (err) =>
      err.code === "INVALID_ARGUMENT" &&
      /unmounted|mounted/i.test(err.message) &&
      (err.message.includes(canonicalUnmountedVol) || err.message.includes(unmountedVol))
  );
  assert.ok(
    chainChecks.includes(canonicalMountedA),
    `expected lexical mount check for ${canonicalMountedA}, saw ${JSON.stringify(chainChecks)}`
  );
  assert.ok(
    chainChecks.includes(canonicalMountedB),
    `expected intermediate mount check for ${canonicalMountedB}, saw ${JSON.stringify(chainChecks)}`
  );
  assert.ok(
    chainChecks.includes(canonicalUnmountedVol),
    `expected canonical mount check for ${canonicalUnmountedVol}, saw ${JSON.stringify(chainChecks)}`
  );
  assert.equal(fs.existsSync(chainBaseDir), false);
  assert.equal(fs.existsSync(path.join(unmountedPlaceholder, "materials")), false);
  assert.equal(fs.existsSync(chainEnv.UNIVERSITY_FETCH_CONFIG_DIR), false);
});

test("P15R3V-F4: init rejects intermediate external mount traversed before parent traversal collapses", async (t) => {
  const tmp = makeTempDir("uf-p15r3v-f4-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const externalRoot = path.join(tmp, "Volumes");
  const mountedA = path.join(externalRoot, "A");
  const unmountedB = path.join(externalRoot, "B");
  const mountedC = path.join(externalRoot, "C");
  fs.mkdirSync(mountedA, { recursive: true });
  fs.mkdirSync(path.join(unmountedB, "sub"), { recursive: true });
  fs.mkdirSync(mountedC, { recursive: true });
  const canonicalMountedA = fs.realpathSync(mountedA);
  const canonicalUnmountedB = fs.realpathSync(unmountedB);
  const canonicalMountedC = fs.realpathSync(mountedC);

  // A/link descends into unmounted B/sub and climbs back out to mounted C via `..`.
  fs.symlinkSync("../B/sub/../../C", path.join(mountedA, "link"), "dir");

  const env = makeTestEnv(path.join(tmp, "cli"));
  const baseDir = path.join(mountedA, "link", "materials");
  const mountChecks = [];
  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [{ path: externalRoot, mountDepth: 1 }],
        isMountedFn: (mountPointPath) => {
          const resolved = fs.realpathSync(mountPointPath);
          mountChecks.push(resolved);
          if (resolved === canonicalMountedA || resolved === canonicalMountedC) return true;
          if (resolved === canonicalUnmountedB) return false;
          throw new Error(`unexpected external mount point check: ${mountPointPath}`);
        },
      }),
    (err) =>
      err.code === "INVALID_ARGUMENT" &&
      /unmounted|mounted/i.test(err.message) &&
      (err.message.includes(canonicalUnmountedB) || err.message.includes(unmountedB))
  );

  assert.ok(
    mountChecks.includes(canonicalMountedA),
    `expected lexical mount check for ${canonicalMountedA}, saw ${JSON.stringify(mountChecks)}`
  );
  assert.ok(
    mountChecks.includes(canonicalUnmountedB),
    `expected intermediate mount check for ${canonicalUnmountedB}, saw ${JSON.stringify(mountChecks)}`
  );
  assert.ok(
    mountChecks.includes(canonicalMountedC),
    `expected destination mount check for ${canonicalMountedC}, saw ${JSON.stringify(mountChecks)}`
  );

  // Rejection must happen before any directory creation or configuration writes.
  assert.equal(fs.existsSync(path.join(mountedC, "materials")), false);
  assert.equal(fs.existsSync(path.join(externalRoot, "A", "link", "materials")), false);
  assert.equal(fs.existsSync(env.UNIVERSITY_FETCH_CONFIG_DIR), false);
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );
});

test("P15R2-F6: login rejects explicitly empty or bare --source before browser/VPN side effects", (t) => {
  const tmp = makeTempDir("uf-p15r2-f6-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = {
    ...makeTestEnv(path.join(tmp, "cli")),
    UNIVERSITY_FETCH_VPN_SOCKET_PATH: path.join(tmp, "vpn.sock"),
  };
  const profileDir = path.join(tmp, "profile-should-not-exist");

  const cases = [
    ["login", "--source=", "--profile-dir", profileDir, "--vpn-mode", "disabled", "--pretty"],
    ["login", "--source", "", "--profile-dir", profileDir, "--vpn-mode", "disabled", "--pretty"],
    ["login", "--source", "--profile-dir", profileDir, "--vpn-mode", "disabled", "--pretty"],
  ];
  for (const args of cases) {
    const res = runCli(args, { env });
    assert.notEqual(
      res.status,
      0,
      `expected failure for ${JSON.stringify(args)}: ${res.stdout}\n${res.stderr}`
    );
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false, res.stdout);
    assert.equal(json.error?.code, "INVALID_ARGUMENT", res.stdout);
    assert.match(String(json.error?.message || ""), /--source/i);
    assert.equal(
      fs.existsSync(profileDir),
      false,
      `profile dir must not be created for ${JSON.stringify(args)}`
    );
    assert.equal(
      fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile")),
      false
    );
    assert.equal(fs.existsSync(env.UNIVERSITY_FETCH_VPN_SOCKET_PATH), false);
    assert.equal(
      fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
      false
    );
  }
});

test("P15R2-F7: init rejects existing non-directory --base-dir and preserves existing configuration", async (t) => {
  const tmp = makeTempDir("uf-p15r2-f7-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const env = makeTestEnv(path.join(tmp, "cli"));
  const oldBase = path.join(tmp, "old-base");
  fs.mkdirSync(oldBase, { recursive: true });
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const initialRuntimeText =
    JSON.stringify(
      {
        version: 2,
        base_dir: oldBase,
        default_faculty_code: "AA",
        auth: { backend: "none" },
        vpn: { mode: "external" },
      },
      null,
      2
    ) + "\n";
  const initialMapText =
    JSON.stringify(
      {
        version: 1,
        base_dir: oldBase,
        courses: [{ canonical_code: "C0101", folder: "KeepMe", keys: ["webclass:C0101"] }],
      },
      null,
      2
    ) + "\n";
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(runtimePath, initialRuntimeText);
  fs.writeFileSync(mapPath, initialMapText);

  const regularFile = path.join(tmp, "regular-file");
  fs.writeFileSync(regularFile, "not a directory\n");

  const assertConfigUntouched = () => {
    assert.equal(fs.readFileSync(runtimePath, "utf8"), initialRuntimeText);
    assert.equal(fs.readFileSync(mapPath, "utf8"), initialMapText);
    assert.equal(fs.lstatSync(regularFile).isFile(), true);
    assert.equal(fs.existsSync(`${runtimePath}.lock`), false);
    assert.equal(fs.existsSync(`${mapPath}.lock`), false);
  };

  // runInit non-interactive with and without --create-base-dir.
  for (const createBaseDir of [false, true]) {
    await assert.rejects(
      () =>
        runInit({
          env,
          platform: "linux",
          isTTY: false,
          yes: true,
          createBaseDir,
          baseDir: regularFile,
          facultyCode: "AK",
          backend: "none",
          vpnMode: "disabled",
        }),
      (err) => err.code === "INVALID_ARGUMENT" && /not a directory/i.test(err.message)
    );
    assertConfigUntouched();
  }

  // CLI subprocess with and without --create-base-dir.
  for (const extraArgs of [[], ["--create-base-dir"], ["--create-base-dir=false"]]) {
    const res = runCli(
      [
        "init",
        "--yes",
        "--base-dir",
        regularFile,
        "--faculty-code",
        "AK",
        "--backend",
        "none",
        "--vpn-mode",
        "disabled",
        ...extraArgs,
      ],
      { env }
    );
    assert.notEqual(res.status, 0, res.stdout || res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false, res.stdout);
    assert.equal(json.error?.code, "INVALID_ARGUMENT", res.stdout);
    assert.match(String(json.error?.message || ""), /not a directory/i);
    assertConfigUntouched();
  }

  // Interactive: selecting the regular file as base_dir fails without writing config.
  let interactivePrompts = 0;
  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: true,
        stderr: { write: () => {} },
        doctorFn: async () => ({
          summary: { ok: 1, warn: 0, error: 0, skipped: 0 },
          checks: [],
        }),
        promptFn: async () => {
          interactivePrompts += 1;
          return interactivePrompts === 1 ? "AK" : regularFile;
        },
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /not a directory/i.test(err.message)
  );
  assert.equal(interactivePrompts, 2);
  assertConfigUntouched();

  // Symlinked base_dir (even a symlink to an existing directory) is refused.
  const realDir = path.join(tmp, "real-dir");
  fs.mkdirSync(realDir, { recursive: true });
  const dirLink = path.join(tmp, "dir-link");
  fs.symlinkSync(realDir, dirLink, "dir");
  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: false,
        yes: true,
        baseDir: dirLink,
        facultyCode: "AK",
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /symlink|symbolic link/i.test(err.message)
  );
  assertConfigUntouched();
});
})();
