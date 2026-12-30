import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
const VPN_HELPER_DIR = path.join(REPO_ROOT, "vpn-helper-linux");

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

test("phase4: vpn-helper-linux requires explicit VPN username and OCI Vault configuration", () => {
  const script = `
import os
import sys

sys.path.insert(0, os.getcwd())
from hoppii_vpn_helper.config import DEFAULT_SOCKET_GROUP, DEFAULT_VPN_USERNAME, HelperConfig

assert DEFAULT_VPN_USERNAME == "", "must not ship a hardcoded default VPN username"
assert DEFAULT_SOCKET_GROUP == "", "must not ship a hardcoded default socket group"

for key in list(os.environ):
    if key.startswith(("VPN_HELPER_", "OCI_")):
        os.environ.pop(key, None)

try:
    HelperConfig.from_env()
except ValueError as exc:
    assert "VPN_HELPER_USERNAME" in str(exc), str(exc)
else:
    raise AssertionError("HelperConfig.from_env must reject missing VPN_HELPER_USERNAME")

os.environ["VPN_HELPER_USERNAME"] = "sample-user"
try:
    HelperConfig.from_env()
except ValueError as exc:
    assert "OCI Vault" in str(exc), str(exc)
else:
    raise AssertionError("HelperConfig.from_env must reject missing OCI Vault selectors")

os.environ["OCI_VPN_SECRET_OCID"] = "ocid1.vaultsecret.oc1.ap-tokyo-1.testvpnsecret1234567890abcdef"
cfg = HelperConfig.from_env()
assert cfg.vpn_username == "sample-user"
assert cfg.socket_group == ""

from hoppii_vpn_helper.credentials import CredentialNotConfiguredError, fetch_password_from_oci_vault

try:
    fetch_password_from_oci_vault(HelperConfig(vpn_username="sample-user"))
except CredentialNotConfiguredError as exc:
    assert "credential-not-configured" in str(exc), str(exc)
else:
    raise AssertionError("missing OCI Vault identifiers must fail clearly")

print("ok")
`;
  const result = spawnSync("python3", ["-B", "-c", script], {
    cwd: VPN_HELPER_DIR,
    env: {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: process.env.HOME || "/tmp",
      PYTHONDONTWRITEBYTECODE: "1",
    },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /ok/);
});
