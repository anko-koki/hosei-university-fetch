import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertUniqueCourseMap,
  loadCourseFolderConfig,
  validateCourseMapCourses,
} from "../src/core/config.mjs";
import { readTimetableConfigSync } from "../src/layers/syllabus.mjs";
import { listSiteCourses, loadCourseSitesConfig } from "../src/sources/site.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CONFIG_DIR = path.join(REPO_ROOT, "config");
const COURSE_MAP_PATH = path.join(CONFIG_DIR, "course-folders.json");
const COURSE_SITES_PATH = path.join(CONFIG_DIR, "course-sites.json");
const TIMETABLE_PATH = path.join(CONFIG_DIR, "timetable.json");

test("phase4: repository config templates are valid empty zero-course/zero-site configs", () => {
  if (![COURSE_MAP_PATH, COURSE_SITES_PATH, TIMETABLE_PATH].every((file) => fs.existsSync(file))) {
    // Isolated no-config/ verification copy: nothing to template-check here.
    assert.equal(fs.existsSync(CONFIG_DIR), false);
    return;
  }

  const rawCourseMap = JSON.parse(fs.readFileSync(COURSE_MAP_PATH, "utf8"));
  assert.equal(rawCourseMap.base_dir, "~/Documents/university-materials");
  assert.deepEqual(rawCourseMap.courses, []);
  const courseMap = loadCourseFolderConfig(COURSE_MAP_PATH, { env: { HOME: "/tmp/phase4-home" } });
  assert.equal(courseMap.path, COURSE_MAP_PATH);
  assert.equal(courseMap.baseDir, "/tmp/phase4-home/Documents/university-materials");
  assert.equal(courseMap.version, 1);
  assert.deepEqual(courseMap.courses, []);
  validateCourseMapCourses(courseMap.courses, { strict: true });
  assertUniqueCourseMap(courseMap.courses);

  const rawSites = JSON.parse(fs.readFileSync(COURSE_SITES_PATH, "utf8"));
  assert.deepEqual(rawSites.courses, []);
  const sites = loadCourseSitesConfig({ courseSitesPath: COURSE_SITES_PATH, env: {} });
  assert.deepEqual(sites.courses, []);
  const listedSites = listSiteCourses({ courseSitesPath: COURSE_SITES_PATH, env: {} });
  assert.deepEqual(listedSites.courses, []);

  const rawTimetable = JSON.parse(fs.readFileSync(TIMETABLE_PATH, "utf8"));
  assert.deepEqual(rawTimetable.classes, []);
  assert.deepEqual(rawTimetable.overrides, []);
  assert.equal(rawTimetable.default_faculty_code, null);
  const timetable = readTimetableConfigSync({ timetablePath: TIMETABLE_PATH, env: {} });
  assert.deepEqual(timetable.classes, []);
  assert.deepEqual(timetable.overrides, []);
  assert.equal(timetable.default_faculty_code ?? null, null);
  assert.ok(timetable.calendar && typeof timetable.calendar === "object");
  for (const key of ["periods", "no_classes", "classes_on_holidays", "makeup_days"]) {
    assert.ok(Array.isArray(timetable.calendar[key] ?? []), `${key} must be an array`);
    assert.equal((timetable.calendar[key] ?? []).length, 0);
  }
});

test("phase4: vpn-helper-linux is no longer bundled in university-fetch", () => {
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, "vpn-helper-linux")),
    false,
    "vpn-helper-linux must not be bundled; Linux helper lives in https://github.com/anko-koki/hoppi-vpn-helper"
  );
});
