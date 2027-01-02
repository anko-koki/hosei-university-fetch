// Feature-based test suite: phase4-public-cleanup.test.mjs + phase4-round2.test.mjs + phase4-round3.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertUniqueCourseMap, loadCourseFolderConfig, validateCourseMapCourses } from "../src/core/config.mjs";
import { readTimetableConfigSync } from "../src/layers/syllabus.mjs";
import { listSiteCourses, loadCourseSitesConfig } from "../src/sources/site.mjs";
import { isTemplatePlaceholderValue } from "../src/core/runtime-config.mjs";

/* === former phase4-public-cleanup.test.mjs === */
{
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
}

/* === former phase4-round2.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const README_PATH = path.join(REPO_ROOT, "README.md");

test("P4R2-F8: placeholder matching is bounded and accepts ordinary selector names", () => {
  for (const ordinary of [
    "replace_metadata",
    "my_replacement_secret",
    "vpn-replace-metadata",
    "student01",
    "ocid1.vaultsecret.oc1.ap-tokyo-1.amaaaaaaexampleexampleexampleexampleexampleexample",
  ]) {
    assert.equal(
      isTemplatePlaceholderValue(ordinary),
      false,
      `ordinary selector should not be treated as placeholder: ${ordinary}`
    );
  }
  for (const placeholder of [
    "<YOUR_SECRET>",
    "YOUR_GROUP",
    "your-student-id",
    "your-service-user-group",
    "replace_with_vpn_secret_name",
    "REPLACE_ME",
    "placeholder",
    "...",
    "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
    "ocid1.vault.oc1..replace_with_vault_ocid",
    "ocid1.vaultsecret.oc1.example.REPLACE_ME_WECLASS",
  ]) {
    assert.equal(
      isTemplatePlaceholderValue(placeholder),
      true,
      `template marker should be treated as placeholder: ${placeholder}`
    );
  }
});

test("P4R2-F6: diff-tasks example uses the synthetic Moodle identifier", () => {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const start = readme.indexOf("## 締切・時間割・タスク差分");
  const end = readme.indexOf("## 取得済み資料の検索");
  assert.ok(start >= 0 && end > start, "task section must exist");
  const section = readme.slice(start, end);
  assert.match(
    section,
    /university-fetch diff-tasks --source moodle --course moodle:1001 --input notion-tasks\.json --pretty/
  );
});
}

/* === former phase4-round3.test.mjs === */
{
test("P4R3-F8: bounded placeholder keywords accept custom selector names", () => {
  for (const ordinary of [
    "example-secretariat",
    "example-userdata",
    "your-userdata",
    "placeholdered",
    "replace_metadata",
  ]) {
    assert.equal(
      isTemplatePlaceholderValue(ordinary),
      false,
      `custom selector name must not be treated as placeholder: ${ordinary}`
    );
  }
  for (const placeholder of [
    "<YOUR_SECRET>",
    "YOUR_GROUP",
    "your-student-id",
    "your-service-user-group",
    "replace_with_vpn_secret_name",
    "REPLACE_ME",
    "placeholder",
    "placeholder_value",
    "replace_me",
    "example-secret",
    "example_user_name",
    "...",
    "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
    "ocid1.vault.oc1..replace_with_vault_ocid",
    "ocid1.vaultsecret.oc1.example.REPLACE_ME_WECLASS",
  ]) {
    assert.equal(
      isTemplatePlaceholderValue(placeholder),
      true,
      `template marker must still be treated as placeholder: ${placeholder}`
    );
  }
});
}
