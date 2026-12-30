import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolvePersistentBaseDir } from "../src/cli/common.mjs";
import { runConfigShow } from "../src/cli/config-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import {
  assertPendingJournalBaseDirMatches,
  loadCourseFolderConfig,
  validatePendingJournalStructure,
} from "../src/core/config.mjs";
import { REPO_CONFIG_DIR } from "../src/core/path-guard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTmpDir(t, prefix = "uf-p14r4-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEnv(root) {
  const home = path.join(root, "home");
  const configDir = path.join(home, ".config", "university-fetch");
  const cacheDir = path.join(home, ".cache", "university-fetch");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  return {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: cacheDir,
  };
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function writeFakeExec(dir, name, content) {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeDoctorDeps(root, env) {
  const fakeChrome = writeFakeExec(
    path.join(root, "bin"),
    "chrome",
    "#!/bin/sh\nexit 0\n"
  );
  const profileDir = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile");
  const manifestPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const defaultRuntimeBase = path.join(root, "default-runtime-materials");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(defaultRuntimeBase, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: defaultRuntimeBase,
    default_faculty_code: "AK",
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json"), {
    version: 1,
    base_dir: path.join(root, "default-user-materials"),
    courses: [],
  });
  return {
    env,
    platform: "linux",
    nodeVersion: "22.12.0",
    chromiumPath: fakeChrome,
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
      if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" };
      return { status: 1, stdout: "", stderr: "" };
    },
    probeMoodle: async () => false,
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend: "none", mode: "manual_browser_login" },
      moodle: { configured: false, username: null, backend: "none", mode: "manual_browser_login" },
    }),
    manifestPath,
    profileDir,
  };
}

// P14R4-F1: config show and doctor honor standalone course-map overrides over env/runtime base_dir.
test("P14R4-F1: override course map base_dir takes precedence and never falls back to runtime.json", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const overrideBase = path.join(root, "override-materials");
  const envBase = path.join(root, "env-materials");
  const overrideMap = path.join(root, "external-override-map.json");
  fs.mkdirSync(overrideBase, { recursive: true });
  fs.mkdirSync(envBase, { recursive: true });
  writeJson(overrideMap, {
    version: 1,
    base_dir: overrideBase,
    courses: [],
  });
  const overrideEnv = {
    ...env,
    UNIVERSITY_FETCH_COURSE_MAP: overrideMap,
    UNIVERSITY_FETCH_BASE_DIR: envBase,
  };
  const production = loadCourseFolderConfig(undefined, { env: overrideEnv });
  assert.equal(production.path, overrideMap);
  assert.equal(production.baseDir, overrideBase);

  const shown = runConfigShow({ env: overrideEnv, platform: "linux" });
  assert.equal(shown.ok, true);
  assert.equal(shown.effective.base_dir, overrideBase);
  assert.equal(shown.effective.base_dir_source, "env_course_map");
  assert.equal(shown.paths.course_map.active, overrideMap);

  const deps = makeDoctorDeps(root, overrideEnv);
  const report = await runDoctor({ ...deps, vpnMode: "disabled" });
  const mapCheck = report.checks.find((check) => check.id === "config.course_map");
  assert.equal(mapCheck.status, "ok");
  assert.equal(mapCheck.details.path, overrideMap);
  assert.equal(mapCheck.details.base_dir, overrideBase);
  assert.equal(mapCheck.details.source, "env_course_map");
  const baseCheck = report.checks.find((check) => check.id === "storage.base_dir");
  assert.equal(baseCheck.status, "ok");
  assert.equal(baseCheck.details.path, overrideBase);
  assert.equal(baseCheck.details.source, "env_course_map");

  fs.rmSync(overrideBase, { recursive: true, force: true });
  const missingBaseReport = await runDoctor({ ...deps, vpnMode: "disabled" });
  const missingBaseCheck = missingBaseReport.checks.find(
    (check) => check.id === "storage.base_dir"
  );
  assert.equal(missingBaseCheck.status, "warn");
  assert.equal(missingBaseCheck.details.source, "env_course_map");
  const remediation = missingBaseCheck.next_steps.join("\n");
  assert.ok(
    missingBaseCheck.next_steps.some(
      (step) => step.includes(overrideMap) && step.includes("UNIVERSITY_FETCH_COURSE_MAP")
    ),
    missingBaseCheck.next_steps
  );
  assert.ok(!remediation.includes("UNIVERSITY_FETCH_BASE_DIR"), remediation);
});

test("P14R4-F1: missing or base_dir-less override maps do not attribute runtime.json base_dir", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);

  // Missing UNIVERSITY_FETCH_COURSE_MAP override while runtime.json has base_dir.
  const missingMap = path.join(root, "missing-override-map.json");
  const missingEnv = { ...env, UNIVERSITY_FETCH_COURSE_MAP: missingMap };
  const missingShown = runConfigShow({ env: missingEnv, platform: "linux" });
  assert.equal(missingShown.ok, true);
  assert.equal(missingShown.effective.base_dir, null);
  assert.equal(missingShown.effective.base_dir_source, "env_course_map");
  assert.equal(missingShown.paths.course_map.active, missingMap);

  const missingDeps = makeDoctorDeps(root, missingEnv);
  const missingReport = await runDoctor({ ...missingDeps, vpnMode: "disabled" });
  const missingBaseCheck = missingReport.checks.find(
    (check) => check.id === "storage.base_dir"
  );
  assert.equal(missingBaseCheck.status, "warn");
  assert.equal(missingBaseCheck.details.source, "env_course_map");
  assert.notEqual(missingBaseCheck.details.path, path.join(root, "default-runtime-materials"));
  assert.ok(
    missingBaseCheck.next_steps.some(
      (step) => step.includes(missingMap) && step.includes("UNIVERSITY_FETCH_COURSE_MAP")
    ),
    missingBaseCheck.next_steps
  );

  // Override map exists but omits base_dir.
  const noBaseMap = path.join(root, "no-base-override-map.json");
  writeJson(noBaseMap, { version: 1, courses: [] });
  const noBaseEnv = { ...env, UNIVERSITY_FETCH_COURSE_MAP: noBaseMap };
  const noBaseShown = runConfigShow({ env: noBaseEnv, platform: "linux" });
  assert.equal(noBaseShown.ok, true);
  assert.equal(noBaseShown.effective.base_dir, null);
  assert.equal(noBaseShown.effective.base_dir_source, "env_course_map");

  const noBaseDeps = makeDoctorDeps(root, noBaseEnv);
  const noBaseReport = await runDoctor({ ...noBaseDeps, vpnMode: "disabled" });
  const noBaseMapCheck = noBaseReport.checks.find(
    (check) => check.id === "config.course_map"
  );
  assert.equal(noBaseMapCheck.status, "error");
  const noBaseBaseCheck = noBaseReport.checks.find(
    (check) => check.id === "storage.base_dir"
  );
  assert.equal(noBaseBaseCheck.status, "warn");
  assert.equal(noBaseBaseCheck.details.source, "env_course_map");
  assert.ok(
    noBaseBaseCheck.next_steps.some(
      (step) => step.includes(noBaseMap) && step.includes("UNIVERSITY_FETCH_COURSE_MAP")
    ),
    noBaseBaseCheck.next_steps
  );

  // Explicit --course-map override behaves standalone in doctor as well.
  const explicitDeps = makeDoctorDeps(root, env);
  const explicitReport = await runDoctor({
    ...explicitDeps,
    courseMapPath: noBaseMap,
    vpnMode: "disabled",
  });
  const explicitMapCheck = explicitReport.checks.find(
    (check) => check.id === "config.course_map"
  );
  assert.equal(explicitMapCheck.status, "error");
  assert.equal(explicitMapCheck.details.source, "explicit_course_map");
  const explicitBaseCheck = explicitReport.checks.find(
    (check) => check.id === "storage.base_dir"
  );
  assert.equal(explicitBaseCheck.status, "warn");
  assert.equal(explicitBaseCheck.details.source, "explicit_course_map");
  assert.notEqual(
    explicitBaseCheck.details.path,
    path.join(root, "default-runtime-materials")
  );
  assert.ok(
    explicitBaseCheck.next_steps.some((step) => step.includes(noBaseMap)),
    explicitBaseCheck.next_steps
  );
});

// P14R4-F2: init forwards explicit courseMapPath everywhere and resolves ~/ overrides.
test("P14R4-F2: init forwards explicit courseMapPath to base_dir discovery, doctor, and MCP config", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const explicitBase = path.join(root, "explicit-init-materials");
  const explicitMap = path.join(root, "explicit-init-map.json");
  fs.mkdirSync(explicitBase, { recursive: true });
  writeJson(explicitMap, {
    version: 1,
    base_dir: explicitBase,
    courses: [
      {
        canonical_code: "C9402",
        folder: "Synthetic F2 Course",
        keys: ["webclass:C9402", "moodle:9402"],
      },
    ],
  });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    default_faculty_code: "AK",
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });

  let doctorArgs = null;
  const res = await runInit({
    env,
    platform: "linux",
    isTTY: true,
    courseMapPath: explicitMap,
    stderr: { write: () => {} },
    promptFn: async () => "",
    doctorFn: async (args) => {
      doctorArgs = args;
      return {
        summary: { ok: 1, warn: 0, error: 0, skipped: 0 },
        checks: [],
      };
    },
    probeMoodle: async () => false,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, "interactive");
  assert.equal(doctorArgs?.courseMapPath, explicitMap);
  assert.equal(doctorArgs?.env, env);
  assert.equal(res.runtime.base_dir, explicitBase);
  assert.equal(
    res.mcp_config.mcpServers["university-fetch"].env.UNIVERSITY_FETCH_COURSE_MAP,
    explicitMap
  );
  const savedRuntime = JSON.parse(
    fs.readFileSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), "utf8")
  );
  assert.equal(savedRuntime.base_dir, explicitBase);
  const savedMap = JSON.parse(fs.readFileSync(explicitMap, "utf8"));
  assert.equal(savedMap.base_dir, explicitBase);
  assert.equal(savedMap.courses.length, 1);
  assert.equal(savedMap.courses[0].folder, "Synthetic F2 Course");
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );
});

test("P14R4-F2: init resolves tilde-prefixed explicit courseMapPath and preserves its base_dir", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const tildeMapPath = path.join(env.HOME, "explicit-init-map.json");
  const tildeBase = path.join(root, "tilde-init-materials");
  fs.mkdirSync(tildeBase, { recursive: true });
  writeJson(tildeMapPath, {
    version: 1,
    base_dir: tildeBase,
    courses: [],
  });

  assert.equal(
    resolvePersistentBaseDir({
      env,
      runtimeConfig: {},
      courseMapPath: "~/explicit-init-map.json",
    }),
    tildeBase
  );

  const res = await runInit({
    env,
    platform: "linux",
    isTTY: false,
    yes: true,
    courseMapPath: "~/explicit-init-map.json",
    facultyCode: "AK",
    backend: "none",
    vpnMode: "disabled",
    doctorFn: async () => ({
      summary: { ok: 0, warn: 0, error: 0, skipped: 0 },
      checks: [],
    }),
    probeMoodle: async () => false,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.runtime.base_dir, tildeBase);
  assert.equal(
    res.mcp_config.mcpServers["university-fetch"].env.UNIVERSITY_FETCH_COURSE_MAP,
    tildeMapPath
  );
  const savedRuntime = JSON.parse(
    fs.readFileSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), "utf8")
  );
  assert.equal(savedRuntime.base_dir, tildeBase);
  const savedMap = JSON.parse(fs.readFileSync(tildeMapPath, "utf8"));
  assert.equal(savedMap.base_dir, tildeBase);
});

// P14R4-F3: pending journal transaction root/dest inside repository config/ are rejected in Node and doctor.
test("P14R4-F3: pending journal root or dest inside repository config/ is rejected everywhere", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const validBase = path.join(root, "materials");
  fs.mkdirSync(validBase, { recursive: true });
  const protectedRepoSub = path.join(REPO_CONFIG_DIR, "synthetic-p14r4-sub");

  const assertConfigProtected = (fn, label) => {
    assert.throws(
      fn,
      (err) =>
        err.code === "INVALID_ARGUMENT" &&
        /CONFIG_PATH_PROTECTED|repository config/i.test(err.message),
      label
    );
  };

  // 1. Top-level transaction dest inside repository config/.
  const destCaseRoot = path.join(root, "dest-case");
  const destManifestPath = path.join(destCaseRoot, "manifest.json");
  const destPendingDir = `${destManifestPath}.pending`;
  fs.mkdirSync(destPendingDir, { recursive: true, mode: 0o700 });
  writeJson(path.join(destPendingDir, "transaction.json"), {
    root: validBase,
    dest: protectedRepoSub,
    updated_at: "2026-12-29T00:00:00Z",
    entries: {},
    files: [],
  });

  assertConfigProtected(
    () => validatePendingJournalStructure(destManifestPath),
    "validatePendingJournalStructure must reject tx.dest in repository config/"
  );
  assertConfigProtected(
    () => assertPendingJournalBaseDirMatches(destManifestPath, validBase),
    "assertPendingJournalBaseDirMatches must reject tx.dest in repository config/"
  );

  const destDeps = makeDoctorDeps(path.join(root, "dest-doctor"), env);
  const destReport = await runDoctor({
    ...destDeps,
    manifestPath: destManifestPath,
    vpnMode: "disabled",
  });
  const destManifestCheck = destReport.checks.find(
    (check) => check.id === "storage.manifest"
  );
  assert.equal(destManifestCheck.status, "error");
  assert.match(
    destManifestCheck.message,
    /CONFIG_PATH_PROTECTED|repository config/i
  );

  // 2. Transaction root inside repository config/, with doctor lacking any resolved base_dir.
  const rootCaseRoot = path.join(root, "root-case");
  const rootManifestPath = path.join(rootCaseRoot, "manifest.json");
  const rootPendingDir = `${rootManifestPath}.pending`;
  fs.mkdirSync(rootPendingDir, { recursive: true, mode: 0o700 });
  writeJson(path.join(rootPendingDir, "transaction.json"), {
    root: protectedRepoSub,
    dest: validBase,
    updated_at: "2026-12-29T00:00:00Z",
    entries: {},
    files: [],
  });

  assertConfigProtected(
    () => validatePendingJournalStructure(rootManifestPath),
    "validatePendingJournalStructure must reject tx.root in repository config/"
  );
  assertConfigProtected(
    () => assertPendingJournalBaseDirMatches(rootManifestPath, validBase),
    "assertPendingJournalBaseDirMatches must reject tx.root in repository config/"
  );

  const rootDeps = makeDoctorDeps(path.join(root, "root-doctor"), env);
  const unresolvedEnv = {
    ...rootDeps.env,
    UNIVERSITY_FETCH_COURSE_MAP: path.join(root, "missing-r4-map.json"),
  };
  const rootReport = await runDoctor({
    ...rootDeps,
    env: unresolvedEnv,
    manifestPath: rootManifestPath,
    vpnMode: "disabled",
  });
  assert.equal(
    rootReport.checks.find((check) => check.id === "storage.base_dir").status,
    "warn"
  );
  const rootManifestCheck = rootReport.checks.find(
    (check) => check.id === "storage.manifest"
  );
  assert.equal(rootManifestCheck.status, "error");
  assert.match(
    rootManifestCheck.message,
    /CONFIG_PATH_PROTECTED|repository config/i
  );
  assert.equal(
    fs.existsSync(path.join(rootPendingDir, "transaction.json")),
    true
  );
});
