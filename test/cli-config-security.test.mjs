// Feature-based test suite: phase3-round4.test.mjs + phase3-round5.test.mjs + phase3-round6.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REPO_CONFIG_DIR, canonicalizePathForCheck, isRepoConfigPath, withFileLockSync, writeJsonFilesAtomicPrivate, assertSafeDirectoryCreationTarget, hasRepoConfigCreationPrefix, resolveAllPaths, sanitizeAllPathsForDisplay, REPO_ROOT_DIR } from "../src/cli/common.mjs";
import { runConfigPath, runConfigSet, runConfigShow, runConfigUnset } from "../src/cli/config-cmd.mjs";
import { runCoursesAdd, runCoursesInit } from "../src/cli/courses-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import { resolveProfileDir } from "../src/browser/context.mjs";
import { REPO_COURSE_MAP_PATH, assertUniqueCourseMap, validateCourseMapCourses, validatePendingJournalStructure, resolveCourseFolder } from "../src/core/config.mjs";
import { redactCredentialUris, redactText, hasCredentialUri, publicResult } from "../src/core/redact.mjs";
import { resolveCacheDir, resolvePythonBin } from "../src/core/runtime-config.mjs";
import { performance } from "node:perf_hooks";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { sanitizeDisplayPath } from "../src/core/redact-uri.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import { resolveMoodleCourseIdFromConfig } from "../src/sources/moodle.mjs";

/* === former phase3-round4.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function makeTempDir(prefix = "uf-p3r4-") {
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
    timeout: 15000,
  });
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeFakeExec(dir, name, content = "#!/bin/sh\nexit 0\n") {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeDoctorDeps(tmpRoot, env, overrides = {}) {
  const fakeChrome = writeFakeExec(path.join(tmpRoot, "bin"), "chrome");
  const baseDir = overrides.baseDir || path.join(tmpRoot, "materials");
  const profileDir = overrides.profileDir || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile");
  const manifestPath = overrides.manifestPath || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const courseMapPath = overrides.courseMapPath || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");

  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"),
    JSON.stringify({
      version: 2,
      base_dir: baseDir,
      default_faculty_code: "AK",
      auth: { backend: "none" },
      vpn: { mode: "disabled" },
    })
  );
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      courses: [],
    })
  );
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, base_dir: baseDir, entries: {} }));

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
    courseMapPath,
    manifestPath,
    profileDir,
    ...overrides,
  };
}

function playwrightBrowsersPath() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  const platformDefault = process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Caches", "ms-playwright")
    : process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ms-playwright")
      : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "ms-playwright");
  const candidates = [
    platformDefault,
    path.join(os.homedir(), ".cache", "ms-playwright"),
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.userInfo().homedir, ".cache", "ms-playwright"),
    path.join(os.userInfo().homedir, "Library", "Caches", "ms-playwright"),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || platformDefault;
}

function installEnv(tmp, env, binDir) {
  const pwBrowsers = playwrightBrowsersPath();
  return { ...env, PATH: `${binDir}:${env.PATH}`, PLAYWRIGHT_BROWSERS_PATH: pwBrowsers };
}

// P3R4-F1 (High): credential-bearing URIs are redacted centrally before resolution and at all CLI boundaries
test("P3R4-F1: credential-bearing paths are redacted across config, doctor, and init output", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(
    redactCredentialUris("https://user:p'CANARY_APOS@host/cache"),
    "https://host/cache"
  );
  assert.equal(
    redactCredentialUris("https:/user:CANARY_SLASH@host/profile"),
    "https:/host/profile"
  );
  assert.ok(!redactText("path https://user:p'CANARY_REDACT@host/x").includes("CANARY_REDACT"));
  assert.ok(!redactText("path https:/user:CANARY_REDACT2@host/x").includes("CANARY_REDACT2"));

  // config show CLI + API
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: "https://user:p'CANARY_BASE_APOS@host/materials",
    cache_dir: "https:/user:CANARY_CACHE@host/cache",
    python_bin: "https://user:CANARY_PY@host/python",
    browser: { profile_dir: "https://user:CANARY_PROFILE@host/profile" },
    vpn: { mode: "disabled", socket_path: "https:/user:CANARY_SOCKET@host/socket" },
    auth: { backend: "none" },
  });
  const showEnv = {
    ...env,
    UNIVERSITY_FETCH_CACHE_DIR: "https://user:p'CANARY_ENV_CACHE@host/cache",
    UNIVERSITY_FETCH_PROFILE_DIR: "https:/user:CANARY_ENV_PROFILE@host/profile",
  };
  const showRes = runCli(["config", "show"], { env: showEnv });
  assert.equal(showRes.status, 0, showRes.stderr);
  for (const canary of [
    "CANARY_BASE_APOS",
    "CANARY_CACHE",
    "CANARY_PY",
    "CANARY_PROFILE",
    "CANARY_SOCKET",
    "CANARY_ENV_CACHE",
    "CANARY_ENV_PROFILE",
  ]) {
    assert.ok(!showRes.stdout.includes(canary), `config show leaked ${canary}`);
  }
  assert.ok(!JSON.stringify(runConfigShow({ env: showEnv, platform: "linux" })).includes("CANARY"));

  // config path CLI + API
  const pathRes = runCli(["config", "path"], { env: showEnv });
  assert.equal(pathRes.status, 0, pathRes.stderr);
  assert.ok(!pathRes.stdout.includes("CANARY_ENV_CACHE"));
  assert.ok(!pathRes.stdout.includes("CANARY_ENV_PROFILE"));
  assert.ok(!JSON.stringify(runConfigPath({ env: showEnv })).includes("CANARY"));

  // doctor report
  const doctorEnv = makeTestEnv(path.join(tmp, "doctor"));
  const doctorDeps = makeDoctorDeps(tmp, doctorEnv);
  const doctorMapPath = path.join(tmp, "doctor-canary-map.json");
  writeJson(doctorMapPath, {
    version: 1,
    base_dir: "https://user:p'CANARY_DOC_BASE@host/materials",
    courses: [],
  });
  const docReport = await runDoctor({
    ...doctorDeps,
    courseMapPath: doctorMapPath,
    runtimeConfig: {
      version: 2,
      base_dir: "https://user:p'CANARY_DOC_BASE@host/materials",
      browser: { profile_dir: "https:/user:CANARY_DOC_PROFILE@host/profile" },
      auth: { backend: "none" },
      vpn: { mode: "disabled" },
    },
  });
  const docText = JSON.stringify(docReport);
  assert.ok(!docText.includes("CANARY_DOC_BASE"));
  assert.ok(!docText.includes("CANARY_DOC_PROFILE"));

  // init result
  const initEnv = makeTestEnv(path.join(tmp, "init"));
  fs.mkdirSync(initEnv.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(initEnv.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: "https://user:p'CANARY_INIT_BASE@host/materials",
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  const initRes = await runInit({
    env: initEnv,
    platform: "linux",
    isTTY: false,
    yes: true,
  });
  assert.equal(initRes.ok, true);
  assert.ok(!JSON.stringify(initRes).includes("CANARY_INIT_BASE"));
  assert.equal(initRes.runtime.base_dir, "https://host/materials");
});

// P3R4-F2 (High): installer containment handles missing/.. traversal, dev/ino identity, and post-mkdir revalidation
test("P3R4-F2: path containment resolves missing segments through .. and compares filesystem identity", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const linkDir = path.join(tmp, "config-link");
  fs.symlinkSync(REPO_CONFIG_DIR, linkDir);
  const missingThenDotDot = path.join(tmp, "newdir", "..", "config-link", "subdir");
  assert.equal(canonicalizePathForCheck(missingThenDotDot), path.join(REPO_CONFIG_DIR, "subdir"));
  assert.equal(isRepoConfigPath(missingThenDotDot), true);

  // Filesystem identity fallback: hide symlink resolution in lstat/readlink and rely on dev+ino ancestors.
  const mockRepoConfig = path.join(tmp, "mock-repo-config");
  fs.mkdirSync(mockRepoConfig, { recursive: true });
  const alias = path.join(tmp, "identity-alias");
  fs.symlinkSync(mockRepoConfig, alias);
  const identityFs = {
    lstatSync(p, ...args) {
      if (String(p) === alias) {
        return { isSymbolicLink: () => false, isDirectory: () => true };
      }
      return fs.lstatSync(p, ...args);
    },
    readlinkSync(p, ...args) {
      return fs.readlinkSync(p, ...args);
    },
    statSync(p, ...args) {
      return fs.statSync(p, ...args);
    },
  };
  assert.equal(
    isRepoConfigPath(path.join(alias, "p3r4-missing.json"), {
      fsImpl: identityFs,
      repoConfigDir: mockRepoConfig,
    }),
    true
  );

  // install.sh validates BIN_DIR/CONFIG_DIR both before and after mkdir.
  const installText = fs.readFileSync(INSTALL_SCRIPT, "utf8");
  assert.match(installText, /mkdir -p "\$\{BIN_DIR\}"\s+assert_outside_repo_config "BIN_DIR"/);
  assert.match(installText, /assert_outside_repo_config "CONFIG_DIR" "\$\{CONFIG_DIR\}"\s+chmod 700/);
});

// P3R4-F3 (Medium): browser profile creation and config set cannot target repository config/
test("P3R4-F3: browser profile creation and config set reject repository config/ destinations", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });

  const repoProfile = path.join(REPO_CONFIG_DIR, `p3r4-profile-${process.pid}`);
  assert.throws(
    () => resolveProfileDir(repoProfile, env, {}),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(repoProfile), false);

  const linkDir = path.join(tmp, "repo-link");
  fs.symlinkSync(REPO_CONFIG_DIR, linkDir);
  assert.throws(
    () => resolveProfileDir(path.join(linkDir, `p3r4-profile-${process.pid}`), env, {}),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  assert.throws(
    () => runConfigSet({ key: "browser.profile_dir", value: repoProfile, env }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => runConfigSet({ key: "browser.profile_dir", value: path.join(linkDir, "profile"), env }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(runtimePath), false);
});

// P3R4-F4 (Medium): lock error cleanup verifies inode + token and concurrent ENOENT releases retry
test("P3R4-F4: lock cleanup preserves replacement owners and retries concurrent ENOENT release", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const target = path.join(tmp, "runtime.json");
  const lockDir = `${target}.lock`;
  const ownerPath = path.join(lockDir, "owner.json");

  // 1. Replacement owner (new inode) is preserved when acquisition fails after owner creation.
  const realWriteFileSync = fs.writeFileSync;
  const replacementOwner = JSON.stringify({
    magic: "university-fetch-cli-lock-v1",
    token: "REPLACEMENT_TOKEN",
    pid: process.pid,
    created_at: Date.now(),
  });
  let replaced = false;
  fs.writeFileSync = (file, data, ...rest) => {
    if (!replaced && typeof file === "number") {
      replaced = true;
      const fdPath = ownerPath;
      try { fs.unlinkSync(fdPath); } catch { /* ignore */ }
      realWriteFileSync.call(fs, fdPath, replacementOwner);
      const err = new Error("simulated write failure");
      err.code = "EIO";
      throw err;
    }
    return realWriteFileSync.call(fs, file, data, ...rest);
  };
  try {
    assert.throws(() => withFileLockSync(target, () => "nope", { timeoutMs: 100 }), (err) => err.code === "EIO");
  } finally {
    fs.writeFileSync = realWriteFileSync;
  }
  assert.equal(replaced, true);
  assert.equal(fs.readFileSync(ownerPath, "utf8"), replacementOwner);
  fs.rmSync(lockDir, { recursive: true, force: true });

  // 2. Same inode but foreign token is also preserved.
  let overwritten = false;
  fs.writeFileSync = (file, data, ...rest) => {
    if (!overwritten && typeof file === "number") {
      overwritten = true;
      realWriteFileSync.call(fs, ownerPath, replacementOwner);
      const err = new Error("simulated write failure");
      err.code = "EIO";
      throw err;
    }
    return realWriteFileSync.call(fs, file, data, ...rest);
  };
  try {
    assert.throws(() => withFileLockSync(target, () => "nope", { timeoutMs: 100 }), (err) => err.code === "EIO");
  } finally {
    fs.writeFileSync = realWriteFileSync;
  }
  assert.equal(overwritten, true);
  assert.equal(readJson(ownerPath).token, "REPLACEMENT_TOKEN");
  fs.rmSync(lockDir, { recursive: true, force: true });

  // 3. owner.json disappearing between readdir and inspection retries acquisition.
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(ownerPath, JSON.stringify({
    magic: "university-fetch-cli-lock-v1",
    token: "releasing-token",
    pid: process.pid,
    created_at: Date.now(),
  }));
  const realReaddirSync = fs.readdirSync;
  let vanished = false;
  fs.readdirSync = (p, ...rest) => {
    if (!vanished && String(p) === lockDir) {
      vanished = true;
      fs.unlinkSync(ownerPath);
      fs.rmdirSync(lockDir);
      return ["owner.json"];
    }
    return realReaddirSync.call(fs, p, ...rest);
  };
  try {
    assert.equal(withFileLockSync(target, () => "recovered", { timeoutMs: 300 }), "recovered");
  } finally {
    fs.readdirSync = realReaddirSync;
  }
  assert.equal(vanished, true);
  assert.equal(fs.existsSync(lockDir), false);
});

// P3R4-F5 (Medium): first overlapping course edit seeds inherited repository mappings
test("P3R4-F5: overlapping first course edit preserves inherited repository courses and uses synthetic README example", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  assert.ok(readme.includes("courses add --code S0001 --folder"));
  assert.ok(readme.includes("--moodle-id 9001"));

  // Build an isolated synthetic repo copy with 2 inherited courses so this test
  // never depends on personal entries in the real repository config/.
  const fakeRepo = path.join(tmp, "fake-repo");
  fs.cpSync(path.join(REPO_ROOT, "src"), path.join(fakeRepo, "src"), { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(fakeRepo, "node_modules"));
  const repoMap = {
    version: 1,
    base_dir: path.join(tmp, "repo-default-base"),
    courses: [
      { canonical_code: "S2001", folder: "InheritedFirst", keys: ["webclass:S2001"] },
      { canonical_code: "S2002", folder: "InheritedSecond", keys: ["webclass:S2002", "moodle:9202"] },
    ],
  };
  writeJson(path.join(fakeRepo, "config", "course-folders.json"), repoMap);
  const { runCoursesAdd: runCoursesAddIso } = await import(
    `${pathToFileURL(path.join(fakeRepo, "src", "cli", "courses-cmd.mjs")).href}?p3r4f5=${Date.now()}`
  );
  const inheritedRow = repoMap.courses[0];
  const otherInherited = repoMap.courses[1];

  // 1. Overlapping add updates the inherited row instead of discarding all other inherited rows.
  const env1 = makeTestEnv(path.join(tmp, "overlap"));
  const res1 = await runCoursesAddIso({
    env: env1,
    isTTY: false,
    code: inheritedRow.canonical_code,
    folder: "P3R4OverlapFolder",
  });
  assert.equal(res1.action, "updated");
  assert.equal(res1.total_courses, repoMap.courses.length);
  const saved1 = readJson(res1.path);
  assert.equal(saved1.courses.length, repoMap.courses.length);
  assert.ok(saved1.courses.some((row) => row.folder === "P3R4OverlapFolder"));
  assert.ok(saved1.courses.some((row) => row.folder === otherInherited.folder));

  // 2. Normal folder conflict detection applies on top of seeded inherited rows.
  const env2 = makeTestEnv(path.join(tmp, "conflict"));
  await assert.rejects(
    () =>
      runCoursesAddIso({
        env: env2,
        isTTY: false,
        code: "ZZ9999",
        folder: otherInherited.folder,
      }),
    (err) => err.code === "COURSE_MAP_CONFLICT"
  );
});

// P3R4-F6 (Medium): cross-source course identities remain distinct through add and init updates
test("P3R4-F6: webclass:8202 and moodle:8202 remain distinct rows across add and init updates", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDir = path.join(tmp, "docs");
  fs.mkdirSync(baseDir, { recursive: true });
  const mapPath = path.join(tmp, "standalone-courses.json");

  const wc = await runCoursesAdd({
    env,
    isTTY: false,
    code: "webclass:8202",
    folder: "WC8202",
    courseMapPath: mapPath,
  });
  assert.equal(wc.action, "added");
  assert.equal(wc.total_courses, 1);
  assert.equal(wc.course.canonical_code, "webclass:8202");

  const md = await runCoursesAdd({
    env,
    isTTY: false,
    code: "moodle:8202",
    folder: "MD8202",
    courseMapPath: mapPath,
  });
  assert.equal(md.action, "added");
  assert.equal(md.total_courses, 2);
  assert.equal(md.course.canonical_code, "moodle:8202");
  const saved0 = readJson(mapPath);
  assert.equal(saved0.courses.length, 2);
  assert.deepEqual(saved0.courses.map((row) => row.canonical_code).sort(), ["moodle:8202", "webclass:8202"]);

  // Existing row WITHOUT canonical_code must not absorb moodle:8202.
  const mapPath2 = path.join(tmp, "legacy-courses.json");
  writeJson(mapPath2, {
    version: 1,
    base_dir: baseDir,
    courses: [{ folder: "LegacyWC", keys: ["webclass:8202"] }],
  });
  const md2 = await runCoursesAdd({
    env,
    isTTY: false,
    code: "moodle:8202",
    folder: "NewMoodle8202",
    courseMapPath: mapPath2,
  });
  assert.equal(md2.action, "added");
  assert.equal(md2.total_courses, 2);
  const saved2 = readJson(mapPath2);
  assert.equal(saved2.courses.length, 2);
  assert.ok(saved2.courses.some((row) => row.folder === "LegacyWC" && !row.canonical_code));
  assert.ok(saved2.courses.some((row) => row.folder === "NewMoodle8202" && row.keys.includes("moodle:8202")));

  // Interactive init discovering moodle:8202 against a webclass:8202-only row also keeps them distinct.
  const mapPath3 = path.join(tmp, "legacy-init-courses.json");
  writeJson(mapPath3, {
    version: 1,
    base_dir: baseDir,
    courses: [{ folder: "LegacyWC", keys: ["webclass:8202"] }],
  });
  const answers = ["y", "InitMoodle8202"];
  let idx = 0;
  const initRes = await runCoursesInit({
    env,
    isTTY: true,
    courseMapPath: mapPath3,
    stderr: { write: () => {} },
    promptFn: async () => answers[idx++] ?? "",
    listCoursesFn: async () => ({
      courses: [{ source: "moodle", course_code: "8202", course_name: "Moodle ThirtySeven" }],
      warnings: [],
    }),
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.added, 1);
  assert.equal(initRes.updated, 0);
  assert.equal(initRes.total_courses, 2);
  const saved3 = readJson(mapPath3);
  assert.equal(saved3.courses.length, 2);
  const legacyRow = saved3.courses.find((row) => row.folder === "LegacyWC");
  const moodleRow = saved3.courses.find((row) => row.folder === "InitMoodle8202");
  assert.ok(legacyRow && moodleRow);
  assert.equal(moodleRow.canonical_code, "moodle:8202");
  assert.ok(moodleRow.keys.includes("moodle:8202"));
});

// P3R4-F7 (Medium): coincident init destinations and duplicate atomic write targets are rejected
test("P3R4-F7: coincident init paths and duplicate write destinations fail before writes", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const env = makeTestEnv(tmp);
  const configDir = env.UNIVERSITY_FETCH_CONFIG_DIR;
  const coincident = path.join(configDir, "course-folders.json");
  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  await assert.rejects(
    () =>
      runInit({
        env: { ...env, UNIVERSITY_FETCH_RUNTIME_CONFIG: coincident },
        platform: "linux",
        isTTY: false,
        yes: true,
        baseDir,
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(coincident), false);
  assert.equal(fs.existsSync(`${coincident}.lock`), false);

  const duplicatePath = path.join(tmp, "dup.json");
  assert.throws(
    () =>
      writeJsonFilesAtomicPrivate([
        { filePath: duplicatePath, data: { a: 1 } },
        { filePath: duplicatePath, data: { a: 2 } },
      ]),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(duplicatePath), false);

  // Symlinked parent directories that alias the same physical destination are rejected too.
  const realDir = path.join(tmp, "real-dir");
  fs.mkdirSync(realDir, { recursive: true });
  const aliasDir = path.join(tmp, "alias-dir");
  fs.symlinkSync(realDir, aliasDir);
  assert.throws(
    () =>
      writeJsonFilesAtomicPrivate([
        { filePath: path.join(realDir, "same.json"), data: { a: 1 } },
        { filePath: path.join(aliasDir, "same.json"), data: { a: 2 } },
      ]),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(path.join(realDir, "same.json")), false);
});

// P3R4-F8 (Medium): config set/unset base_dir validates effective persistent destination against ledger/journal
test("P3R4-F8: config set/unset base_dir validates changed effective destination against manifest and pending", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. set base_dir against mismatched manifest is rejected
  const env1 = makeTestEnv(path.join(tmp, "set-manifest"));
  const oldBase = path.join(tmp, "old-base");
  const newBase = path.join(tmp, "new-base");
  fs.mkdirSync(oldBase, { recursive: true });
  fs.mkdirSync(newBase, { recursive: true });
  const rt1 = path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const manifest1 = path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  writeJson(rt1, { version: 2, base_dir: oldBase, auth: { backend: "none" }, vpn: { mode: "disabled" } });
  writeJson(manifest1, { version: 1, base_dir: oldBase, entries: {} });
  const rt1Before = fs.readFileSync(rt1, "utf8");
  assert.throws(
    () => runConfigSet({ key: "base_dir", value: newBase, env: env1 }),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );
  assert.equal(fs.readFileSync(rt1, "utf8"), rt1Before);

  // 2. set base_dir against a pending journal root is rejected
  const env2 = makeTestEnv(path.join(tmp, "set-pending"));
  const rt2 = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  writeJson(rt2, { version: 2, base_dir: oldBase, auth: { backend: "none" }, vpn: { mode: "disabled" } });
  const pendingDir = `${path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json")}.pending`;
  writeJson(path.join(pendingDir, "transaction.json"), {
    root: oldBase,
    updated_at: new Date().toISOString(),
    entries: {},
    files: [],
  });
  assert.throws(
    () => runConfigSet({ key: "base_dir", value: newBase, env: env2 }),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );
  assert.equal(readJson(rt2).base_dir, oldBase);

  // 3. unset base_dir validates the newly effective persistent base_dir.
  const env3 = makeTestEnv(path.join(tmp, "unset"));
  const rt3 = path.join(env3.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const manifest3 = path.join(env3.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  writeJson(rt3, { version: 2, base_dir: oldBase, auth: { backend: "none" }, vpn: { mode: "disabled" } });
  writeJson(manifest3, { version: 1, base_dir: oldBase, entries: {} });
  if (fs.existsSync(REPO_COURSE_MAP_PATH)) {
    assert.throws(
      () => runConfigUnset({ key: "base_dir", env: env3 }),
      (err) => err.code === "BASE_DIR_MISMATCH"
    );
    assert.equal(readJson(rt3).base_dir, oldBase);
  } else {
    // Without any repository fallback map the candidate effective base_dir becomes unset.
    const res = runConfigUnset({ key: "base_dir", env: env3 });
    assert.equal(res.changed, true);
    assert.equal(readJson(rt3).base_dir, undefined);
  }
});

// P3R4-F9 (Medium): pending journal file records validate staged filename, absolute dest, and 64-hex sha256
test("P3R4-F9: pending journal rejects unusable file records", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const manifestPath = path.join(tmp, "manifest.json");
  const pendingDir = `${manifestPath}.pending`;
  fs.mkdirSync(pendingDir, { recursive: true });
  const txPath = path.join(pendingDir, "transaction.json");
  const dest = path.join(tmp, "Course", "file.txt");
  const validFiles = [{ src: "0", dest, sha256: "A".repeat(64) }];

  writeJson(txPath, { root: tmp, updated_at: new Date().toISOString(), entries: {}, files: validFiles });
  assert.doesNotThrow(() => validatePendingJournalStructure(manifestPath));

  const invalidFileRecords = [
    { src: "0/../1", dest, sha256: "a".repeat(64) },
    { src: "../0", dest, sha256: "a".repeat(64) },
    { src: "not-numeric", dest, sha256: "a".repeat(64) },
    { src: "0\x00", dest, sha256: "a".repeat(64) },
    { src: " 0 ", dest, sha256: "a".repeat(64) },
    { src: "0", dest: "relative/path.txt", sha256: "a".repeat(64) },
    { src: "0", dest: path.join(tmp, "bad\x00dest.txt"), sha256: "a".repeat(64) },
    { src: "0", dest: path.join(tmp, "bad\ndest.txt"), sha256: "a".repeat(64) },
    { src: "0", dest, sha256: "abc" },
    { src: "0", dest, sha256: "g".repeat(64) },
    { src: "0", dest, sha256: "a".repeat(63) },
    { src: "0", dest, sha256: `${"a".repeat(63)} ` },
  ];
  for (const record of invalidFileRecords) {
    writeJson(txPath, {
      root: tmp,
      updated_at: new Date().toISOString(),
      entries: {},
      files: [record],
    });
    assert.throws(
      () => validatePendingJournalStructure(manifestPath),
      (err) => err.code === "LEDGER_READ_ERROR" && err.details?.reason === "invalid_transaction",
      `expected rejection for ${JSON.stringify(record)}`
    );
  }
});

// P3R4-F10 (Medium): config show resolves effective auth metadata with env precedence and surfaces resolver failures
test("P3R4-F10: config show reports effective auth metadata and explicit resolution warnings", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const rtPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  writeJson(rtPath, {
    version: 2,
    auth: {
      backend: "command",
      oci_vault_id: "file-vault",
      oci_python: "/file/python",
      command: ["file-secret-helper", "file-secret-arg"],
      credentials: {
        webclass: { username: "file-user", command: ["file-secret-helper", "file-secret-arg"] },
        moodle: { username: "file-moodle", command: ["file-secret-helper", "file-secret-arg"] },
      },
    },
  });

  const shown = runConfigShow({
    env: {
      ...env,
      UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault",
      UNIVERSITY_FETCH_OCI_VAULT_ID: "env-vault",
      UNIVERSITY_FETCH_OCI_PYTHON: "/env/python",
      UNIVERSITY_FETCH_AUTH_COMMAND: JSON.stringify(["/usr/bin/env-helper", "ENV_SECRET_ARG"]),
    },
    platform: "linux",
  });
  assert.equal(shown.effective.auth.backend, "oci_vault");
  assert.equal(shown.effective.auth.oci_vault_id, "env-vault");
  assert.equal(shown.effective.auth.oci_python, "/env/python");
  assert.deepEqual(shown.effective.auth.command, ["env-helper", "<1 arg(s) redacted>"]);
  assert.ok(!JSON.stringify(shown).includes("ENV_SECRET_ARG"));
  assert.ok(!JSON.stringify(shown).includes("file-secret-arg"));
  assert.equal(shown.user_overrides.auth.oci_vault_id, "file-vault");
  assert.equal(shown.user_overrides.auth.oci_python, "/file/python");
  assert.deepEqual(shown.user_overrides.auth.command, ["file-secret-helper", "<1 arg(s) redacted>"]);

  const broken = runConfigShow({
    env: {
      ...env,
      UNIVERSITY_FETCH_AUTH_COMMAND: "NOT_JSON",
    },
    platform: "linux",
  });
  assert.ok(Array.isArray(broken.warnings) && broken.warnings.length > 0);
  assert.equal(broken.effective.auth.command, undefined);
  assert.equal(broken.effective.auth.credentials?.webclass?.command, undefined);
  assert.ok(!JSON.stringify(broken.warnings).includes("file-secret-helper"));
});

// P3R4-F11 (Medium): doctor rejects runtime files containing prohibited plaintext credential keys
test("P3R4-F11: doctor errors on prohibited plaintext credential keys without exposing values", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorDeps(tmp, env);
  const baseDir = path.join(tmp, "materials");
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: baseDir,
    auth: { backend: "none", password: "CANARY_PLAINTEXT_PASSWORD" },
    vpn: { mode: "disabled" },
  });

  const report = await runDoctor(deps);
  const runtimeCheck = report.checks.find((c) => c.id === "config.runtime");
  assert.equal(runtimeCheck.status, "error");
  assert.equal(runtimeCheck.details.error_code, "RUNTIME_CONFIG_INVALID");
  assert.equal(runtimeCheck.details.prohibited_key, "auth.password");
  assert.match(runtimeCheck.message, /keyring|Keychain|oci_vault|command/i);
  assert.ok(!JSON.stringify(report).includes("CANARY_PLAINTEXT_PASSWORD"));
});

// P3R4-F12 (Medium): doctor distinguishes missing paths from inaccessible paths and checks R/W/X access
test("P3R4-F12: doctor classifies ENOTDIR/ELOOP as errors and only ENOENT as missing", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorDeps(tmp, env);

  const parentFile = path.join(tmp, "regular-file");
  fs.writeFileSync(parentFile, "not a directory");
  const enotdirBase = path.join(parentFile, "materials");
  const missingBase = path.join(tmp, "missing-materials");
  const loopBase = path.join(tmp, "loop-base");
  fs.symlinkSync(loopBase, loopBase);
  const enotdirProfile = path.join(parentFile, "profile");
  const loopProfile = path.join(tmp, "loop-profile");
  fs.symlinkSync(loopProfile, loopProfile);
  const missingProfile = path.join(tmp, "missing-profile");

  const baseMapPath = path.join(tmp, "base-check-map.json");
  const runWithBase = async (baseDir) => {
    writeJson(baseMapPath, { version: 1, base_dir: baseDir, courses: [] });
    return runDoctor({
      ...deps,
      courseMapPath: baseMapPath,
      runtimeConfig: {
        version: 2,
        base_dir: baseDir,
        auth: { backend: "none" },
        vpn: { mode: "disabled" },
      },
    });
  };

  const missingBaseReport = await runWithBase(missingBase);
  assert.equal(missingBaseReport.checks.find((c) => c.id === "storage.base_dir").status, "warn");

  for (const [badBase, expectedCode] of [
    [enotdirBase, "ENOTDIR"],
    [loopBase, "ELOOP"],
  ]) {
    const report = await runWithBase(badBase);
    const check = report.checks.find((c) => c.id === "storage.base_dir");
    assert.equal(check.status, "error");
    assert.equal(check.details.error_code, expectedCode);
  }

  const missingProfileReport = await runDoctor({ ...deps, profileDir: missingProfile });
  assert.equal(missingProfileReport.checks.find((c) => c.id === "browser.profile").status, "warn");

  for (const [badProfile, expectedCode] of [
    [enotdirProfile, "ENOTDIR"],
    [loopProfile, "ELOOP"],
  ]) {
    const report = await runDoctor({ ...deps, profileDir: badProfile });
    const check = report.checks.find((c) => c.id === "browser.profile");
    assert.equal(check.status, "error");
    assert.equal(check.details.error_code, expectedCode);
  }

  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const lockedBase = path.join(tmp, "locked-base");
    const lockedProfile = path.join(tmp, "locked-profile");
    fs.mkdirSync(lockedBase, { recursive: true });
    fs.mkdirSync(lockedProfile, { recursive: true });
    fs.chmodSync(lockedBase, 0o000);
    fs.chmodSync(lockedProfile, 0o000);
    try {
      const report = await runWithBase(lockedBase);
      assert.equal(report.checks.find((c) => c.id === "storage.base_dir").status, "error");
      const profileReport = await runDoctor({ ...deps, profileDir: lockedProfile });
      assert.equal(profileReport.checks.find((c) => c.id === "browser.profile").status, "error");
    } finally {
      fs.chmodSync(lockedBase, 0o700);
      fs.chmodSync(lockedProfile, 0o700);
    }
  }
});

// P3R4-F13 (Low): raw control rejection and NFKC key canonicalization precede strict validation/uniqueness
test("P3R4-F13: fullwidth qualified keys canonicalize before strict validation and uniqueness checks", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const row = { folder: "Fullwidth", keys: ["ＭＯＯＤＬＥ:８２０２", " WEBCLASS：Ｘ "] };
  assert.doesNotThrow(() => validateCourseMapCourses([row], { strict: true }));
  assert.deepEqual(row.keys, ["moodle:8202", "webclass:X"]);

  assert.throws(
    () =>
      assertUniqueCourseMap([
        { folder: "One", keys: ["ＭＯＯＤＬＥ:８２０２"] },
        { folder: "Two", keys: ["moodle:8202"] },
      ]),
    (err) => err.code === "COURSE_MAP_CONFLICT"
  );
  assert.throws(
    () => validateCourseMapCourses([{ folder: "Ctrl", keys: ["\x0bmoodle:8202"] }], { strict: true }),
    (err) => err.code === "COURSE_MAP_INVALID"
  );

  const env = makeTestEnv(tmp);
  const baseDir = path.join(tmp, "docs");
  fs.mkdirSync(baseDir, { recursive: true });
  const mapPath = path.join(tmp, "fullwidth-map.json");
  writeJson(mapPath, {
    version: 1,
    base_dir: baseDir,
    courses: [{ folder: "Fullwidth", keys: ["ＭＯＯＤＬＥ:８２０２"] }],
  });
  const updated = await runCoursesAdd({
    env,
    isTTY: false,
    code: "moodle:8202",
    folder: "UpdatedFullwidth",
    courseMapPath: mapPath,
  });
  assert.equal(updated.action, "updated");
  assert.equal(updated.total_courses, 1);
  const saved = readJson(mapPath);
  assert.deepEqual(saved.courses[0].keys, ["moodle:8202"]);
});

// P3R4-F14 (Low): install.sh resolves relative runtime overrides from the caller's cwd
test("P3R4-F14: install.sh remediation resolves relative UNIVERSITY_FETCH_RUNTIME_CONFIG from caller cwd", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const callerDir = path.join(tmp, "caller-cwd");
  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(callerDir, { recursive: true });
  fs.mkdirSync(baseDir, { recursive: true });
  writeJson(path.join(callerDir, "relative-runtime.json"), {
    version: 2,
    base_dir: baseDir,
    auth: { backend: "command" },
    vpn: { mode: "disabled" },
  });
  const binDir = path.join(tmp, "out-bin");
  const res = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", binDir], {
    cwd: callerDir,
    env: {
      ...installEnv(tmp, env, binDir),
      UNIVERSITY_FETCH_RUNTIME_CONFIG: "relative-runtime.json",
    },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(res.status, 0, res.stderr);
  const expectedPath = path.join(callerDir, "relative-runtime.json");
  assert.ok(res.stdout.includes(expectedPath), res.stdout);
  assert.ok(!res.stdout.includes(path.join(REPO_ROOT, "relative-runtime.json")));
});

// P3R4-F15 (Low): init returns the actually committed backend, VPN mode, and effective base_dir
test("P3R4-F15: init reports concurrently committed auth backend and VPN mode", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  writeJson(runtimePath, {
    version: 2,
    base_dir: baseDir,
    auth: { backend: "none" },
    vpn: { mode: "external" },
  });

  let injected = false;
  const res = await runInit({
    env,
    platform: "linux",
    isTTY: true,
    facultyCode: "AK",
    baseDir,
    stderr: { write: () => {} },
    doctorFn: async () => ({ summary: { ok: 1, warn: 0, error: 0, skipped: 0 }, checks: [] }),
    promptFn: async () => {
      if (!injected) {
        injected = true;
        runConfigSet({ key: "auth.backend", value: "secret_service", env });
        runConfigSet({ key: "vpn.mode", value: "helper", env });
      }
      return "";
    },
  });
  assert.equal(injected, true);
  assert.equal(res.ok, true);
  assert.equal(res.runtime.auth_backend, "secret_service");
  assert.equal(res.runtime.vpn_mode, "helper");
  assert.equal(res.runtime.base_dir, baseDir);
  const saved = readJson(runtimePath);
  assert.equal(saved.auth.backend, "secret_service");
  assert.equal(saved.vpn.mode, "helper");
  assert.equal(saved.base_dir, baseDir);
});
}

/* === former phase3-round5.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function makeTempDir(prefix = "uf-p3r5-") {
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

function runCli(args, { env, cwd, input } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: { ...env },
    input,
    encoding: "utf8",
    timeout: 15000,
  });
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeFakeExec(dir, name, content = "#!/bin/sh\nexit 0\n") {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeDoctorDeps(tmpRoot, env, overrides = {}) {
  const binDir = path.join(tmpRoot, "fake-bin");
  const chromium = writeFakeExec(binDir, "chromium");
  return {
    env,
    platform: "linux",
    nodeVersion: "22.14.0",
    chromiumPath: chromium,
    probeMoodle: async () => true,
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
      if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    getAuthStatusFn: () => ({
      webclass: { configured: false, backend: "none", username: null },
      moodle: { configured: false, backend: "none", username: null },
    }),
    ...overrides,
  };
}

function playwrightBrowsersPath() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  const platformDefault = process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Caches", "ms-playwright")
    : process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ms-playwright")
      : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "ms-playwright");
  const candidates = [
    platformDefault,
    path.join(os.homedir(), ".cache", "ms-playwright"),
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.userInfo().homedir, ".cache", "ms-playwright"),
    path.join(os.userInfo().homedir, "Library", "Caches", "ms-playwright"),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || platformDefault;
}

function makeInstallEnv(tmpRoot, env, binDir) {
  const fakeBin = path.join(tmpRoot, "install-fake-bin");
  writeFakeExec(fakeBin, "qpdf", "#!/bin/sh\necho 'qpdf version 11.9.0'\n");
  const pwBrowsers = playwrightBrowsersPath();
  return {
    ...env,
    PATH: `${binDir}:${fakeBin}:${process.env.PATH || "/usr/bin:/bin"}`,
    PLAYWRIGHT_BROWSERS_PATH: pwBrowsers,
    UNIVERSITY_FETCH_BIN_DIR: binDir,
  };
}

// P3R5-F1 (High): scheme-relative, nested, percent-encoded, single-slash & apostrophe credential URIs
test("P3R5-F1: encoded and scheme-relative credential URIs are fully redacted", () => {
  assert.equal(
    publicResult("https://example.org/?next=%2F%2Fdemo%3ACANARY%40host/path"),
    "[REDACTED]"
  );
  assert.equal(
    publicResult("https://example.org/?next=%252F%252Fdemo%253ACANARY%2540host/path"),
    "[REDACTED]"
  );
  assert.equal(
    redactCredentialUris("//demo:CANARY@host/path"),
    "//host/path"
  );
  assert.equal(
    redactCredentialUris("https://example.org/?next=//demo:CANARY@host/path"),
    "https://example.org/?next=//host/path"
  );
  assert.equal(
    redactCredentialUris("https://user:p'CANARY_APOS@host/cache"),
    "https://host/cache"
  );
  assert.equal(
    redactCredentialUris("https:/user:CANARY_SLASH@host/profile"),
    "https:/host/profile"
  );
  assert.equal(hasCredentialUri("//demo:CANARY@host/path"), true);
  assert.equal(hasCredentialUri("https://example.org/normal/@user/post"), false);
  assert.equal(hasCredentialUri("contact me at alice@example.com"), false);
  assert.equal(redactCredentialUris("contact me at alice@example.com"), "contact me at alice@example.com");
  assert.equal(redactCredentialUris("file:///tmp/@scope/pkg"), "file:///tmp/@scope/pkg");
  assert.ok(!redactText("path https://user:p'CANARY_R1@host/x").includes("CANARY_R1"));
  assert.ok(!redactText("path https:/user:CANARY_R2@host/x").includes("CANARY_R2"));
});

// P3R5-F3 (High): O(n) linear-time redactor (no quadratic backtracking)
test("P3R5-F3: credential URI redaction and publicResult run in linear time (< 50 ms on 32k chars)", () => {
  const repeatedA = "a".repeat(32000);
  const t0 = performance.now();
  assert.equal(redactCredentialUris(repeatedA), repeatedA);
  const dtRedact = performance.now() - t0;
  assert.ok(dtRedact < 50, `redactCredentialUris(32k 'a') took ${dtRedact.toFixed(1)} ms`);

  const t1 = performance.now();
  assert.equal(publicResult(repeatedA), repeatedA);
  const dtPublic = performance.now() - t1;
  assert.ok(dtPublic < 50, `publicResult(32k 'a') took ${dtPublic.toFixed(1)} ms`);

  const manyAts = "a@".repeat(16000);
  const t2 = performance.now();
  redactCredentialUris(manyAts);
  const dtAts = performance.now() - t2;
  assert.ok(dtAts < 50, `redactCredentialUris(32k 'a@') took ${dtAts.toFixed(1)} ms`);

  const longSchemeNoAt = `https://${"a".repeat(32000)}`;
  const t3 = performance.now();
  assert.equal(redactCredentialUris(longSchemeNoAt), longSchemeNoAt);
  const dtScheme = performance.now() - t3;
  assert.ok(dtScheme < 50, `redactCredentialUris(32k scheme) took ${dtScheme.toFixed(1)} ms`);
});

// P3R5-F2 (High): interactive init prompts, --help, and install.sh sanitize displayed paths
test("P3R5-F2: interactive init, --help, and install.sh redact credential-bearing paths in output", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. init interactive prompts
  const initEnv = makeTestEnv(path.join(tmp, "init"));
  fs.mkdirSync(initEnv.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const secretBase = path.join(tmp, "https://user:CANARY_INIT_PROMPT@host", "materials");
  writeJson(path.join(initEnv.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: secretBase,
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  const prompts = [];
  const initRes = await runInit({
    env: initEnv,
    platform: "linux",
    isTTY: true,
    facultyCode: "AK",
    backend: "none",
    vpnMode: "disabled",
    stderr: { write: () => {} },
    doctorFn: async () => ({ summary: { ok: 1, warn: 0, error: 0, skipped: 0 }, checks: [] }),
    promptFn: async (q) => {
      prompts.push(q);
      return ""; // accept default and decline directory creation
    },
  });
  assert.equal(initRes.ok, true);
  assert.ok(prompts.length >= 2, `expected prompts, got ${JSON.stringify(prompts)}`);
  for (const p of prompts) {
    assert.ok(!p.includes("CANARY_INIT_PROMPT"), `prompt leaked canary: ${p}`);
  }
  assert.ok(!JSON.stringify(initRes).includes("CANARY_INIT_PROMPT"));
  // Raw path remains intact on disk
  assert.equal(
    readJson(path.join(initEnv.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")).base_dir,
    secretBase
  );

  // 2. CLI --help
  const helpEnv = {
    ...makeTestEnv(path.join(tmp, "help")),
    UNIVERSITY_FETCH_MANIFEST_PATH: path.join(tmp, "https://user:CANARY_HELP_MANIFEST@host", "manifest.json"),
    UNIVERSITY_FETCH_PROFILE_DIR: path.join(tmp, "https://user:CANARY_HELP_PROFILE@host", "profile"),
  };
  const helpRes = runCli(["--help"], { env: helpEnv });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.ok(!helpRes.stdout.includes("CANARY_HELP_MANIFEST"), helpRes.stdout);
  assert.ok(!helpRes.stdout.includes("CANARY_HELP_PROFILE"), helpRes.stdout);

  // 3. install.sh output
  const instTmp = makeTempDir("uf-p3r5-inst-");
  t.after(() => fs.rmSync(instTmp, { recursive: true, force: true }));
  const instEnv = makeTestEnv(instTmp);
  const instBin = path.join(instTmp, "bin");
  const secretConfigDir = path.join(instTmp, "https://user:CANARY_INST_CFG@host", "cfg");
  const secretManifest = path.join(instTmp, "https://user:CANARY_INST_MAN@host", "manifest.json");
  const secretProfile = path.join(instTmp, "https://user:CANARY_INST_PROF@host", "profile");
  const instRes = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", instBin], {
    env: {
      ...makeInstallEnv(instTmp, instEnv, instBin),
      UNIVERSITY_FETCH_CONFIG_DIR: secretConfigDir,
      UNIVERSITY_FETCH_MANIFEST_PATH: secretManifest,
      UNIVERSITY_FETCH_PROFILE_DIR: secretProfile,
    },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(instRes.status, 0, instRes.stderr);
  for (const canary of ["CANARY_INST_CFG", "CANARY_INST_MAN", "CANARY_INST_PROF"]) {
    assert.ok(!instRes.stdout.includes(canary), `install.sh stdout leaked ${canary}`);
    assert.ok(!instRes.stderr.includes(canary), `install.sh stderr leaked ${canary}`);
  }
  // Operational directory creation still used raw path
  assert.equal(fs.existsSync(secretConfigDir), true);
});

// P3R5-F4 (Medium): coincident runtime, course-map, and manifest paths are rejected
test("P3R5-F4: config set/unset, courses add/init, and init reject coincident runtime/course-map/manifest paths", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const courseMapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const manifestPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  writeJson(manifestPath, { version: 1, entries: {} });
  writeJson(courseMapPath, { version: 1, base_dir: path.join(tmp, "mat"), courses: [] });
  writeJson(runtimePath, { version: 2, auth: { backend: "none" } });

  // config set/unset with runtime === course-folders.json
  const rtAsMapEnv = { ...env, UNIVERSITY_FETCH_RUNTIME_CONFIG: courseMapPath };
  assert.throws(
    () => runConfigSet({ key: "default_faculty_code", value: "AK", env: rtAsMapEnv }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => runConfigUnset({ key: "default_faculty_code", env: rtAsMapEnv }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  // config set/unset with runtime === manifest.json (via symlink)
  const rtManifestLink = path.join(tmp, "rt-manifest-link.json");
  fs.symlinkSync(manifestPath, rtManifestLink);
  const rtAsManifestEnv = { ...env, UNIVERSITY_FETCH_RUNTIME_CONFIG: rtManifestLink };
  assert.throws(
    () => runConfigSet({ key: "default_faculty_code", value: "AK", env: rtAsManifestEnv }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => runConfigUnset({ key: "default_faculty_code", env: rtAsManifestEnv }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  // courses add with courseMapPath === runtime.json or manifest.json
  await assert.rejects(
    () => runCoursesAdd({ code: "S0001", folder: "Sample", courseMapPath: runtimePath, env, isTTY: false }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  await assert.rejects(
    () => runCoursesAdd({ code: "S0001", folder: "Sample", courseMapPath: manifestPath, env, isTTY: false }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  // courses init with courseMapPath === manifest.json
  await assert.rejects(
    () =>
      runCoursesInit({
        courseMapPath: manifestPath,
        env,
        isTTY: true,
        stderr: { write: () => {} },
        promptFn: async () => "",
        listCoursesFn: async () => ({ ok: true, courses: [] }),
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  // init with runtime === manifest.json
  await assert.rejects(
    () => runInit({ env: rtAsManifestEnv, platform: "linux", isTTY: false, yes: true }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
});

// P3R5-F5 (Medium): persistent writable destinations cannot target repository config/
test("P3R5-F5: base_dir, cache_dir, and browser.profile_dir reject repository config/ targets", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  for (const [key, val] of [
    ["base_dir", path.join(REPO_CONFIG_DIR, "materials")],
    ["cache_dir", path.join(REPO_CONFIG_DIR, "cache")],
    ["browser.profile_dir", path.join(REPO_CONFIG_DIR, "profile")],
  ]) {
    assert.throws(
      () => runConfigSet({ key, value: val, env }),
      (err) => err.code === "INVALID_ARGUMENT",
      `expected config set ${key} to reject repo config/`
    );
  }

  assert.throws(
    () => resolveCacheDir("hoppii", { cacheDir: path.join(REPO_CONFIG_DIR, "cache"), env }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  await assert.rejects(
    () =>
      runCoursesAdd({
        code: "S0001",
        folder: "Sample",
        baseDir: path.join(REPO_CONFIG_DIR, "materials"),
        courseMapPath: path.join(tmp, "map.json"),
        env,
        isTTY: false,
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  await assert.rejects(
    () =>
      runCoursesInit({
        baseDir: path.join(REPO_CONFIG_DIR, "materials"),
        courseMapPath: path.join(tmp, "map.json"),
        env,
        isTTY: true,
        stderr: { write: () => {} },
        promptFn: async () => "",
        listCoursesFn: async () => ({ ok: true, courses: [] }),
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  const doctorEnv = { ...env };
  delete doctorEnv.UNIVERSITY_FETCH_CACHE_DIR;
  const repoConfigMapPath = path.join(tmp, "repo-config-map.json");
  writeJson(repoConfigMapPath, {
    version: 1,
    base_dir: path.join(REPO_CONFIG_DIR, "materials"),
    courses: [],
  });
  const report = await runDoctor({
    ...makeDoctorDeps(tmp, doctorEnv),
    courseMapPath: repoConfigMapPath,
    runtimeConfig: {
      version: 2,
      base_dir: path.join(REPO_CONFIG_DIR, "materials"),
      cache_dir: path.join(REPO_CONFIG_DIR, "cache"),
      browser: { profile_dir: path.join(REPO_CONFIG_DIR, "profile") },
      auth: { backend: "none" },
      vpn: { mode: "disabled" },
    },
  });
  assert.equal(report.checks.find((c) => c.id === "storage.base_dir").status, "error");
  assert.equal(report.checks.find((c) => c.id === "storage.cache_dir").status, "error");
  assert.equal(report.checks.find((c) => c.id === "browser.profile").status, "error");
});

// P3R5-F6 (Medium): refuse creating intermediate directories under repository config/
test("P3R5-F6: hasRepoConfigCreationPrefix and install.sh block <repo>/config/absent/../../bin", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const traversePath = `${REPO_CONFIG_DIR}/absent-for-review/../../bin-escape`;
  assert.equal(hasRepoConfigCreationPrefix(traversePath), true);
  assert.throws(
    () => assertSafeDirectoryCreationTarget(traversePath, "BIN_DIR"),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  const safeTraverse = `${tmp}/absent-safe/../final-safe`;
  assert.equal(hasRepoConfigCreationPrefix(safeTraverse), false);

  const env = makeTestEnv(tmp);
  const instRes = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", traversePath], {
    env: makeInstallEnv(tmp, env, traversePath),
    encoding: "utf8",
    timeout: 30000,
  });
  assert.notEqual(instRes.status, 0);
  assert.equal(fs.existsSync(path.join(REPO_CONFIG_DIR, "absent-for-review")), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "bin-escape")), false);
});

// P3R5-F7 (Medium): resolveAllPaths returns raw paths while display helpers redact
test("P3R5-F7: resolveAllPaths returns raw operational paths and config show/doctor inspect the real files", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const rawConfigDir = path.join(tmp, "https://user:CANARY_RAW@host", "cfg");
  const rawRuntime = path.join(rawConfigDir, "runtime.json");
  const rawManifest = path.join(rawConfigDir, "manifest.json");
  const rawProfile = path.join(rawConfigDir, "browser-profile");
  const rawBase = path.join(tmp, "materials");
  fs.mkdirSync(rawProfile, { recursive: true });
  fs.mkdirSync(rawBase, { recursive: true });
  writeJson(rawRuntime, {
    version: 2,
    base_dir: rawBase,
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  writeJson(rawManifest, {
    version: 1,
    base_dir: rawBase,
    entries: { "wc:X:1": { item_id: "wc:X:1" } },
  });

  const env = {
    HOME: path.join(tmp, "home"),
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: rawConfigDir,
  };
  const resolved = resolveAllPaths({ env });
  assert.equal(resolved.runtime_config.user, rawRuntime);
  assert.equal(resolved.runtime_config.active, rawRuntime);
  assert.equal(resolved.manifest, rawManifest);

  const displayed = sanitizeAllPathsForDisplay(resolved);
  assert.ok(!JSON.stringify(displayed).includes("CANARY_RAW"));

  const shown = runConfigShow({ env, platform: "linux" });
  assert.ok(!JSON.stringify(shown).includes("CANARY_RAW"));
  assert.equal(shown.effective.base_dir, rawBase);

  const doc = await runDoctor(makeDoctorDeps(tmp, env));
  assert.equal(doc.checks.find((c) => c.id === "config.runtime").status, "ok");
  assert.equal(doc.checks.find((c) => c.id === "storage.manifest").details.entry_count, 1);
  assert.equal(doc.checks.find((c) => c.id === "browser.profile").status, "ok");
  assert.ok(!JSON.stringify(doc).includes("CANARY_RAW"));

  const pathOut = runConfigPath({ env });
  assert.ok(!JSON.stringify(pathOut).includes("CANARY_RAW"));
});

// P3R5-F8 (Medium): two legacy source-qualified rows without canonical_code update cleanly in courses init
test("P3R5-F8: courses init updates legacy webclass:99001 and moodle:99001 rows without canonical_code conflict", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  const mapPath = path.join(tmp, "legacy-map.json");
  writeJson(mapPath, {
    version: 1,
    base_dir: baseDir,
    courses: [
      { folder: "WC", keys: ["webclass:99001"] },
      { folder: "MD", keys: ["moodle:99001"] },
    ],
  });

  const res = await runCoursesInit({
    env,
    courseMapPath: mapPath,
    isTTY: true,
    stderr: { write: () => {} },
    promptFn: async () => "",
    listCoursesFn: async () => ({
      ok: true,
      courses: [
        { source: "webclass", course_code: "99001", course_name: "WC Course" },
        { source: "moodle", course_code: "99001", course_name: "MD Course" },
      ],
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.updated, 2);
  assert.equal(res.total_courses, 2);
  const saved = readJson(mapPath);
  assert.equal(saved.courses[0].folder, "WC");
  assert.equal(saved.courses[0].canonical_code, undefined);
  assert.deepEqual(saved.courses[0].keys, ["webclass:99001"]);
  assert.equal(saved.courses[1].folder, "MD");
  assert.equal(saved.courses[1].canonical_code, undefined);
  assert.deepEqual(saved.courses[1].keys, ["moodle:99001"]);
});

// P3R5-F9 (Medium): concurrent lock acquisition retries through transient partial owner.json
test("P3R5-F9: withFileLockSync retries when owner.json is transiently empty/partial, fails closed for foreign content", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const target = path.join(tmp, "runtime.json");
  const lockDir = `${target}.lock`;
  const ownerPath = path.join(lockDir, "owner.json");

  // 1. Transient empty/incomplete owner.json released by concurrent process should succeed
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(ownerPath, '{"magic":"uni');
  const realReadFileSync = fs.readFileSync;
  let ownerReads = 0;
  fs.readFileSync = (p, ...args) => {
    if (String(p) === ownerPath) {
      ownerReads++;
      if (ownerReads === 1) {
        return "";
      }
      if (ownerReads === 2) {
        return '{"magic":"uni';
      }
      if (ownerReads === 3) {
        fs.unlinkSync(ownerPath);
        fs.rmdirSync(lockDir);
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
    }
    return realReadFileSync.call(fs, p, ...args);
  };
  try {
    const out = withFileLockSync(target, () => "acquired", { timeoutMs: 500 });
    assert.equal(out, "acquired");
    assert.ok(ownerReads >= 3);
  } finally {
    fs.readFileSync = realReadFileSync;
  }

  // 2. Foreign non-JSON owner.json fails closed immediately with CONFIG_LOCKED
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(ownerPath, "FOREIGN_CONTENT");
  assert.throws(
    () => withFileLockSync(target, () => "nope", { timeoutMs: 200 }),
    (err) => err.code === "CONFIG_LOCKED"
  );
  assert.equal(fs.readFileSync(ownerPath, "utf8"), "FOREIGN_CONTENT");
  fs.unlinkSync(ownerPath);
  fs.rmdirSync(lockDir);
});

// P3R5-F10 (Medium): doctor rejects browser.profile_dir inside repository config/
test("P3R5-F10: doctor reports error for browser profile inside repository config/", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const report = await runDoctor({
    ...makeDoctorDeps(tmp, env),
    profileDir: path.join(REPO_CONFIG_DIR, "browser-profile"),
  });
  const check = report.checks.find((c) => c.id === "browser.profile");
  assert.equal(check.status, "error");
  assert.equal(check.details.error_code, "INVALID_ARGUMENT");
});

// P3R5-F11 (Medium): install.sh resolves ~/..., manifest, and runtime browser.profile_dir identically to CLI
test("P3R5-F11: install.sh expands UNIVERSITY_FETCH_CONFIG_DIR='~/custom' and honors manifest/profile overrides", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const callerDir = path.join(tmp, "caller");
  const home = path.join(tmp, "home");
  const customCfgDir = path.join(home, "custom-cfg");
  const customManifest = path.join(tmp, "custom-manifest.json");
  const customProfile = path.join(tmp, "custom-profile");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(callerDir, { recursive: true });
  fs.mkdirSync(customCfgDir, { recursive: true });
  fs.mkdirSync(customProfile, { recursive: true });
  writeJson(path.join(customCfgDir, "runtime.json"), {
    version: 2,
    browser: { profile_dir: customProfile },
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  writeJson(customManifest, { version: 1, entries: { a: { item_id: "a" } } });

  const env = {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: "~/custom-cfg",
    UNIVERSITY_FETCH_MANIFEST_PATH: customManifest,
  };
  const res = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", binDir], {
    cwd: callerDir,
    env: makeInstallEnv(tmp, env, binDir),
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(path.join(callerDir, "~")), false);
  assert.ok(res.stdout.includes(customCfgDir), res.stdout);
  assert.ok(res.stdout.includes(customManifest), res.stdout);
  assert.ok(res.stdout.includes(customProfile), res.stdout);
});

// P3R5-F12 (Medium): newly supplied relative directory paths are resolved to absolute paths
test("P3R5-F12: init, config set, courses add, and courses init persist relative paths as absolute", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const origCwd = process.cwd();
  const workDir = path.join(tmp, "workdir");
  fs.mkdirSync(workDir, { recursive: true });
  process.chdir(workDir);
  t.after(() => process.chdir(origCwd));

  const env = makeTestEnv(tmp);
  runConfigSet({ key: "base_dir", value: "./materials", env });
  runConfigSet({ key: "cache_dir", value: "./cache", env });
  runConfigSet({ key: "browser.profile_dir", value: "./profile", env });
  runConfigSet({ key: "vpn.socket_path", value: "./vpn.sock", env });
  const savedRuntime = readJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"));
  assert.equal(savedRuntime.base_dir, path.resolve("./materials"));
  assert.equal(savedRuntime.cache_dir, path.resolve("./cache"));
  assert.equal(savedRuntime.browser.profile_dir, path.resolve("./profile"));
  assert.equal(savedRuntime.vpn.socket_path, path.resolve("./vpn.sock"));

  // Home-relative paths are preserved
  runConfigSet({ key: "base_dir", value: "~/Documents/uni", env });
  assert.equal(
    readJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")).base_dir,
    "~/Documents/uni"
  );

  // init resolves relative base_dir
  const initEnv = makeTestEnv(path.join(tmp, "init"));
  const initRes = await runInit({
    env: initEnv,
    platform: "linux",
    isTTY: false,
    yes: true,
    baseDir: "./init-materials",
    backend: "none",
    vpnMode: "disabled",
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.runtime.base_dir, path.resolve("./init-materials"));

  // courses add resolves relative base_dir
  const mapPath = path.join(tmp, "rel-map.json");
  await runCoursesAdd({
    env: initEnv,
    code: "S0001",
    folder: "Sample",
    baseDir: "./course-materials",
    courseMapPath: mapPath,
    isTTY: false,
  });
  assert.equal(readJson(mapPath).base_dir, path.resolve("./course-materials"));
});

// P3R5-F13 (Medium): Python 3.8+ scope in doctor.mjs and install.sh (ok/[INFO] normally, warn for oci_vault)
test("P3R5-F13: doctor and install.sh report Python 3.7 as ok/[INFO] by default and warn only for oci_vault", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const oldPythonSpawn = (cmd) => {
    if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
    if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.7.17\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };

  const report37 = await runDoctor(makeDoctorDeps(tmp, env, { spawn: oldPythonSpawn }));
  const pyCheck = report37.checks.find((c) => c.id === "deps.python3");
  assert.equal(pyCheck.status, "ok");
  assert.equal(pyCheck.details?.skipped, true);
  assert.equal(pyCheck.details?.optional_only_for, "oci_vault");
  assert.equal(pyCheck.details?.backend, "none");
  assert.match(pyCheck.message, /3\.8\+/);
  assert.match(pyCheck.message, /not required|optional/i);
  assert.match(pyCheck.message, /fetch-items/);
  assert.match(pyCheck.message, /get-course-updates/);
  assert.match(pyCheck.message, /oci_vault/);

  const ociReport = await runDoctor({
    ...makeDoctorDeps(tmp, env, { spawn: oldPythonSpawn }),
    runtimeConfig: {
      base_dir: path.join(tmp, "materials"),
      auth: { backend: "oci_vault" },
      vpn: { mode: "disabled" },
    },
  });
  const ociPyCheck = ociReport.checks.find((c) => c.id === "deps.python3");
  assert.equal(ociPyCheck.status, "warn");
  assert.match(ociPyCheck.message, /oci_vault/);
  assert.match(ociPyCheck.message, /3\.8\+/);
  assert.ok(
    ociPyCheck.next_steps.some((step) => /Install Python 3\.8\+|config set python_bin/.test(step))
  );

  const fakePy = writeFakeExec(
    path.join(tmp, "old-py"),
    "python3.7",
    "#!/bin/sh\necho 'UF_PY_OLD 3.7.17'\n"
  );
  const binDir = path.join(tmp, "bin");
  const instRes = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", binDir], {
    env: {
      ...makeInstallEnv(tmp, env, binDir),
      UNIVERSITY_FETCH_PYTHON: fakePy,
    },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(instRes.status, 0, instRes.stderr);
  assert.match(
    instRes.stdout,
    /\[INFO\] Python 3\.8\+ is optional and only required for the oci_vault auth backend; skipping Python probe/
  );
  assert.match(instRes.stdout, /not required|work without Python/i);
  assert.match(instRes.stdout, /oci_vault/);
  assert.ok(!instRes.stdout.includes("[OK] Python"));
  assert.ok(!instRes.stdout.split(/\r?\n/).some((line) => /^\[WARN\] Python/.test(line)));

  // With auth.backend=oci_vault in runtime.json, install.sh promotes the problem to [WARN] Python.
  const ociTmp = path.join(tmp, "oci-install");
  const ociEnv = makeTestEnv(ociTmp);
  writeJson(path.join(ociEnv.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: path.join(ociTmp, "materials"),
    auth: { backend: "oci_vault" },
    vpn: { mode: "disabled" },
  });
  const ociBinDir = path.join(ociTmp, "bin");
  const ociInstRes = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", ociBinDir], {
    env: {
      ...makeInstallEnv(ociTmp, ociEnv, ociBinDir),
      UNIVERSITY_FETCH_PYTHON: fakePy,
    },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(ociInstRes.status, 0, ociInstRes.stderr);
  assert.match(ociInstRes.stdout, /\[WARN\] Python 3\.8\+/);
  assert.match(ociInstRes.stdout, /oci_vault/);
  assert.ok(!ociInstRes.stdout.includes("[OK] Python"));
});

// P3R5-F14 (Low): prohibited credential key guidance is reported even alongside other runtime validation errors
test("P3R5-F14: doctor surfaces prohibited credential key guidance even when runtime.json has another validation error", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    browser: { port: 99999 },
    auth: { backend: "none", password: "CANARY_CO_ERROR_SECRET" },
    vpn: { mode: "disabled" },
  });
  const report = await runDoctor(makeDoctorDeps(tmp, env));
  const check = report.checks.find((c) => c.id === "config.runtime");
  assert.equal(check.status, "error");
  assert.equal(check.details.prohibited_key, "auth.password");
  assert.match(check.message, /keyring|Keychain|command|oci_vault/i);
  assert.ok(!JSON.stringify(report).includes("CANARY_CO_ERROR_SECRET"));
});

// P3R5-F15 (Low): raw control characters in duplicate keys are rejected before codeKey dedupe
test("P3R5-F15: courses add rejects raw control characters even when paired with an identical valid key", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const mapPath = path.join(tmp, "ctrl-map.json");
  writeJson(mapPath, {
    version: 1,
    base_dir: path.join(tmp, "materials"),
    courses: [{ folder: "Dup", keys: ["moodle:8202", "\tmoodle:8202"] }],
  });
  await assert.rejects(
    () =>
      runCoursesAdd({
        env,
        code: "S0001",
        folder: "Other",
        courseMapPath: mapPath,
        isTTY: false,
      }),
    (err) => err.code === "COURSE_MAP_INVALID"
  );
});

// P3R5-F16 (Low): second README courses add example succeeds on a default installation
test("P3R5-F16: README courses add example uses non-conflicting IDs", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const lines = readme.split(/\r?\n/).filter((l) => l.startsWith("university-fetch courses add "));
  assert.ok(lines.length >= 2, "expected at least two courses add examples in README.md");
  const second = lines[1];
  assert.ok(!second.includes("C0101"), `second example still conflicts with C0101: ${second}`);
  const env = makeTestEnv(tmp);
  const args = second
    .replace(/^university-fetch\s+/, "")
    .match(/(?:[^\s"]+|"[^"]*")+/g)
    .map((tok) => tok.replace(/^"|"$/g, ""));
  const res = runCli(args, { env });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
});

// P3R5-F17 (Low): doctor and config show include selected timetable.json for default_faculty_code
test("P3R5-F17: doctor and config show reflect default_faculty_code from user timetable.json", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "timetable.json"), {
    default_faculty_code: "AK",
    classes: [],
    overrides: [],
  });

  const shown = runConfigShow({ env, platform: "linux" });
  assert.equal(shown.effective.default_faculty_code, "AK");

  const report = await runDoctor(makeDoctorDeps(tmp, env));
  const facCheck = report.checks.find((c) => c.id === "config.default_faculty_code");
  assert.equal(facCheck.status, "ok");
  assert.equal(facCheck.details.code, "AK");
});

// P3R5-F18 (Low): config show reports clamped effective vpn.idle_timeout_ms while preserving raw override
test("P3R5-F18: config show applies resolveVpnIdleTimeoutMs clamp for effective vpn.idle_timeout_ms", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    auth: { backend: "none" },
    vpn: { mode: "helper", idle_timeout_ms: 999999 },
  });

  const shown = runConfigShow({ env, platform: "linux" });
  assert.equal(shown.effective.vpn.idle_timeout_ms, 270000);
  assert.equal(shown.user_overrides.vpn.idle_timeout_ms, 999999);
});
}

/* === former phase3-round6.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function makeTempDir(prefix = "uf-p3r6-") {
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

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeFakeExec(dir, name, content = "#!/bin/sh\nexit 0\n") {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function runCli(args, { env, cwd, input, preload } = {}) {
  const nodeArgs = [];
  if (preload) nodeArgs.push("--import", preload);
  nodeArgs.push(CLI_PATH, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd,
    env: { ...env },
    input,
    encoding: "utf8",
    timeout: 15000,
  });
}

function makeDoctorDeps(tmpRoot, env, overrides = {}) {
  const binDir = path.join(tmpRoot, "fake-bin");
  const chromium = writeFakeExec(binDir, "chromium");
  return {
    env,
    platform: "linux",
    nodeVersion: "22.14.0",
    chromiumPath: chromium,
    probeMoodle: async () => true,
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
      if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    getAuthStatusFn: () => ({
      webclass: { configured: false, backend: "none", username: null },
      moodle: { configured: false, backend: "none", username: null },
    }),
    ...overrides,
  };
}

function playwrightBrowsersPath() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  const platformDefault = process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Caches", "ms-playwright")
    : process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ms-playwright")
      : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "ms-playwright");
  const candidates = [
    platformDefault,
    path.join(os.homedir(), ".cache", "ms-playwright"),
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.userInfo().homedir, ".cache", "ms-playwright"),
    path.join(os.userInfo().homedir, "Library", "Caches", "ms-playwright"),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || platformDefault;
}

function makeInstallEnv(tmpRoot, env, binDir) {
  const fakeBin = path.join(tmpRoot, "install-fake-bin");
  writeFakeExec(fakeBin, "qpdf", "#!/bin/sh\necho 'qpdf version 11.9.0'\n");
  const pwBrowsers = playwrightBrowsersPath();
  return {
    ...env,
    PATH: `${binDir}:${fakeBin}:${process.env.PATH || "/usr/bin:/bin"}`,
    PLAYWRIGHT_BROWSERS_PATH: pwBrowsers,
    UNIVERSITY_FETCH_BIN_DIR: binDir,
  };
}

function itemFor(courseCode = "S0001") {
  return {
    item_id: `wc:${courseCode}:p3r6`,
    source: "webclass",
    course_code: courseCode,
    course_name: "Sample Course",
    title: "Sample item",
    resolved_type: "file",
    artifacts: [{ name: "sample.pdf", url: "https://example.test/sample.pdf" }],
  };
}

// ---------------------------------------------------------------------------
// P3R6-F1 (High): encoded credential URIs with apostrophe/extra encoding levels
// ---------------------------------------------------------------------------
test("P3R6-F1: encoded credential URIs with apostrophes and nested encoding stay redacted in linear time", () => {
  const apostrophe = "https://example.org/?next=%2F%2Fdemo%3Ap'CANARY_F1_APOS%40host%2Fpath";
  const nestedSlash = "https://example.org/?next=%2F%2Fdemo%3Ap%252FCANARY_F1_NESTED%40host%2Fpath";
  assert.equal(publicResult(apostrophe), "[REDACTED]");
  assert.equal(publicResult(nestedSlash), "[REDACTED]");
  assert.ok(!redactText(`visit ${apostrophe} today`).includes("CANARY_F1_APOS"));
  assert.ok(!redactText(`visit ${nestedSlash} today`).includes("CANARY_F1_NESTED"));
  assert.ok(!redactCredentialUris(`/tmp/out/%2F%2Fdemo%3Ap%252FCANARY_F1_PATH%40host`).includes("CANARY_F1_PATH"));

  const repeated = "a".repeat(32000);
  const t0 = performance.now();
  assert.equal(redactCredentialUris(repeated), repeated);
  const dtRedact = performance.now() - t0;
  assert.ok(dtRedact < 50, `redactCredentialUris(32k) took ${dtRedact.toFixed(1)} ms`);
  const t1 = performance.now();
  assert.equal(publicResult(repeated), repeated);
  const dtPublic = performance.now() - t1;
  assert.ok(dtPublic < 50, `publicResult(32k) took ${dtPublic.toFixed(1)} ms`);
});

// ---------------------------------------------------------------------------
// P3R6-F2 (High): displayed paths expose credentials through encoded/collapsed paths
// ---------------------------------------------------------------------------
test("P3R6-F2: interactive init, --help, config/doctor output, and install.sh sanitize encoded or collapsed credentials", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. interactive init prompt with a base_dir ending in an encoded credential URI
  const initEnv = makeTestEnv(path.join(tmp, "init"));
  fs.mkdirSync(initEnv.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const encodedBase = path.join(tmp, "materials", "%2F%2Fdemo%3ACANARY_F2_INIT%40host");
  writeJson(path.join(initEnv.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: encodedBase,
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  const prompts = [];
  const initRes = await runInit({
    env: initEnv,
    platform: "linux",
    isTTY: true,
    facultyCode: "AK",
    backend: "none",
    vpnMode: "disabled",
    stderr: { write: () => {} },
    doctorFn: async () => ({ summary: { ok: 1, warn: 0, error: 0, skipped: 0 }, checks: [] }),
    promptFn: async (q) => {
      prompts.push(q);
      return "";
    },
  });
  assert.equal(initRes.ok, true);
  assert.ok(prompts.length >= 2);
  for (const p of prompts) assert.ok(!p.includes("CANARY_F2_INIT"), `prompt leaked encoded credential: ${p}`);
  assert.ok(!JSON.stringify(initRes).includes("CANARY_F2_INIT"));

  // 2. path.resolve-collapsed scheme-relative credential in env overrides
  const collapsedEnv = {
    ...makeTestEnv(path.join(tmp, "collapsed")),
    UNIVERSITY_FETCH_MANIFEST_PATH: "//demo:CANARY_F2_COLLAPSED@host/path",
    UNIVERSITY_FETCH_PROFILE_DIR: "//demo:CANARY_F2_PROFILE@host/profile",
  };
  const helpRes = runCli(["--help"], { env: collapsedEnv });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.ok(!helpRes.stdout.includes("CANARY_F2_COLLAPSED"));
  assert.ok(!helpRes.stdout.includes("CANARY_F2_PROFILE"));

  const shown = runConfigShow({ env: collapsedEnv, platform: "linux" });
  const pathOut = runConfigPath({ env: collapsedEnv });
  const displayed = sanitizeAllPathsForDisplay(resolveAllPaths({ env: collapsedEnv }));
  for (const value of [shown, pathOut, displayed]) {
    const text = JSON.stringify(value);
    assert.ok(!text.includes("CANARY_F2_COLLAPSED"), `config output leaked manifest credential: ${text}`);
    assert.ok(!text.includes("CANARY_F2_PROFILE"), `config output leaked profile credential: ${text}`);
  }

  const doctorEnv = {
    ...makeTestEnv(path.join(tmp, "doctor")),
    UNIVERSITY_FETCH_MANIFEST_PATH: "//demo:CANARY_F2_DOCTOR@host/path",
  };
  const report = await runDoctor(makeDoctorDeps(tmp, doctorEnv));
  assert.ok(!JSON.stringify(report).includes("CANARY_F2_DOCTOR"));

  // 3. install.sh fallback never prints raw input when the zero-dep helper invocation fails
  const instTmp = makeTempDir("uf-p3r6-inst-");
  t.after(() => fs.rmSync(instTmp, { recursive: true, force: true }));
  const instEnv = makeTestEnv(instTmp);
  const instBin = path.join(instTmp, "bin");
  const fakeNodeDir = path.join(instTmp, "fake-node");
  writeFakeExec(
    fakeNodeDir,
    "node",
    `#!/bin/sh\nfor arg in "$@"; do\n  case "$arg" in\n    */src/core/redact-uri.mjs) exit 1;;\n  esac\ndone\nexec "${process.execPath}" "$@"\n`
  );
  const secretConfigDir = path.join(instTmp, "https://user:CANARY_F2_INSTALL@host", "cfg");
  const baseInstallEnv = makeInstallEnv(instTmp, instEnv, instBin);
  const instRes = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", instBin], {
    env: {
      ...baseInstallEnv,
      PATH: `${fakeNodeDir}:${baseInstallEnv.PATH}`,
      UNIVERSITY_FETCH_CONFIG_DIR: secretConfigDir,
    },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(instRes.status, 0, instRes.stderr);
  assert.ok(instRes.stdout.includes("[path redacted]"), instRes.stdout);
  assert.ok(!instRes.stdout.includes("CANARY_F2_INSTALL"));
  assert.ok(!instRes.stderr.includes("CANARY_F2_INSTALL"));
  assert.equal(fs.existsSync(secretConfigDir), true);
  const installText = fs.readFileSync(INSTALL_SCRIPT, "utf8");
  assert.match(installText, /redact-uri\.mjs/);
  assert.match(installText, /\[path redacted\]/);
  assert.equal(sanitizeDisplayPath("/tmp/%2F%2Fdemo%3ACANARY_F2_HELPER%40host"), "[REDACTED]");
});

// ---------------------------------------------------------------------------
// P3R6-F3 (Medium): course folder can resolve directly into repository config/
// ---------------------------------------------------------------------------
test("P3R6-F3: base_dir=<repo root> with folder=config is rejected across CLI, doctor, resolve, and fetch", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(baseDir, { recursive: true });

  const badMapPath = path.join(tmp, "bad-add-map.json");
  await assert.rejects(
    () =>
      runCoursesAdd({
        env,
        isTTY: false,
        code: "S0001",
        folder: "config",
        baseDir: REPO_ROOT_DIR,
        courseMapPath: badMapPath,
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(badMapPath), false);

  const initMapPath = path.join(tmp, "bad-init-map.json");
  await assert.rejects(
    () =>
      runCoursesInit({
        env,
        isTTY: true,
        baseDir: REPO_ROOT_DIR,
        courseMapPath: initMapPath,
        stderr: { write: () => {} },
        promptFn: async (question) => (question.includes("Folder name") ? "config" : ""),
        listCoursesFn: async () => ({
          ok: true,
          courses: [{ source: "webclass", course_code: "S0001", course_name: "Sample" }],
          warnings: [],
        }),
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  const cfg = {
    path: path.join(tmp, "map.json"),
    baseDir: REPO_ROOT_DIR,
    courses: [{ folder: "config", keys: ["webclass:S0001"], canonical_code: "S0001" }],
  };
  assert.throws(
    () => resolveCourseFolder({ source: "webclass", course_code: "S0001" }, { config: cfg }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () =>
      resolveCourseFolder(
        { source: "webclass", course_code: "S0001" },
        {
          config: { ...cfg, baseDir },
          destRoot: REPO_ROOT_DIR,
        }
      ),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  const doctorMapPath = path.join(tmp, "doctor-map.json");
  writeJson(doctorMapPath, {
    version: 1,
    base_dir: REPO_ROOT_DIR,
    courses: [{ folder: "config", keys: ["webclass:S0001"] }],
  });
  const report = await runDoctor({
    ...makeDoctorDeps(tmp, env),
    courseMapPath: doctorMapPath,
    manifestPath: path.join(tmp, "doctor-manifest.json"),
    profileDir: path.join(tmp, "doctor-profile"),
  });
  const baseCheck = report.checks.find((c) => c.id === "storage.base_dir");
  assert.equal(baseCheck.status, "error");
  assert.equal(baseCheck.details.error_code, "INVALID_ARGUMENT");

  const fetchMapPath = path.join(tmp, "fetch-map.json");
  writeJson(fetchMapPath, {
    version: 1,
    base_dir: REPO_ROOT_DIR,
    courses: [{ folder: "config", keys: ["webclass:S0001"] }],
  });
  await assert.rejects(
    () =>
      fetchItems({
        resolvedItems: [itemFor()],
        manifestPath: path.join(tmp, "fetch-manifest.json"),
        courseMapPath: fetchMapPath,
        env,
        downloader: async () => {
          throw new Error("network download must not start");
        },
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
});

// ---------------------------------------------------------------------------
// P3R6-F4 (Medium): manifest destinations inside repository config/ are writable
// ---------------------------------------------------------------------------
test("P3R6-F4: saveLedger, fetchItems, and doctor reject manifest paths inside repository config/", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const unique = `p3r6-f4-${process.pid}-${Date.now()}`;
  const repoManifest = path.join(REPO_CONFIG_DIR, `${unique}.json`);
  t.after(() => {
    for (const candidate of [
      repoManifest,
      `${repoManifest}.pending`,
      `${repoManifest}.lock`,
    ]) {
      try { fs.rmSync(candidate, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  const ledger = loadLedger(repoManifest, { env: makeTestEnv(tmp) });
  recordFetchedItem(ledger, { item_id: "wc:S0001:x", source: "webclass", title: "t", artifacts: [] });
  assert.throws(
    () => saveLedger(ledger, {}, { env: makeTestEnv(tmp) }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(repoManifest), false);

  const aliasDir = path.join(tmp, "repo-config-alias");
  fs.symlinkSync(REPO_CONFIG_DIR, aliasDir, "dir");
  const aliasManifest = path.join(aliasDir, `${unique}-alias.json`);
  const aliasLedger = loadLedger(aliasManifest, { env: makeTestEnv(tmp) });
  recordFetchedItem(aliasLedger, { item_id: "wc:S0001:y", source: "webclass", title: "t", artifacts: [] });
  assert.throws(
    () => saveLedger(aliasLedger, {}, { env: makeTestEnv(tmp) }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(path.join(REPO_CONFIG_DIR, `${unique}-alias.json`)), false);

  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  const mapPath = path.join(tmp, "map.json");
  writeJson(mapPath, {
    version: 1,
    base_dir: baseDir,
    courses: [{ folder: "Sample", keys: ["webclass:S0001"] }],
  });
  const env = {
    ...makeTestEnv(tmp),
    UNIVERSITY_FETCH_MANIFEST_PATH: repoManifest,
  };
  await assert.rejects(
    () =>
      fetchItems({
        resolvedItems: [itemFor()],
        manifestPath: repoManifest,
        courseMapPath: mapPath,
        env,
        downloader: async () => {
          throw new Error("network download must not start");
        },
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  await assert.rejects(
    () =>
      fetchItems({
        resolvedItems: [itemFor()],
        manifestPath: aliasManifest,
        courseMapPath: mapPath,
        env,
        downloader: async () => {
          throw new Error("network download must not start");
        },
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(repoManifest), false);

  const report = await runDoctor({
    ...makeDoctorDeps(tmp, env),
    manifestPath: repoManifest,
    profileDir: path.join(tmp, "profile"),
    courseMapPath: mapPath,
  });
  const manifestCheck = report.checks.find((c) => c.id === "storage.manifest");
  assert.equal(manifestCheck.status, "error");
  assert.equal(manifestCheck.details.error_code, "INVALID_ARGUMENT");

  const reportAlias = await runDoctor({
    ...makeDoctorDeps(tmp, env),
    manifestPath: aliasManifest,
    profileDir: path.join(tmp, "profile"),
    courseMapPath: mapPath,
  });
  assert.equal(reportAlias.checks.find((c) => c.id === "storage.manifest").status, "error");
});

// ---------------------------------------------------------------------------
// P3R6-F5 (Medium): config writers cannot occupy manifest .pending subtree or .lock
// ---------------------------------------------------------------------------
test("P3R6-F5: config set/unset, courses add/init, and init reject reserved manifest journal/lock paths early", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const manifestPath = path.join(tmp, "manifest.json");
  const pendingDir = `${manifestPath}.pending`;
  const lockPath = `${manifestPath}.lock`;
  const baseEnv = {
    ...makeTestEnv(tmp),
    UNIVERSITY_FETCH_MANIFEST_PATH: manifestPath,
  };

  // config set/unset inside .pending subtree and at .lock
  const nestedRuntime = path.join(pendingDir, "nested", "runtime.json");
  const runtimeEnv = { ...baseEnv, UNIVERSITY_FETCH_RUNTIME_CONFIG: nestedRuntime };
  assert.throws(
    () => runConfigSet({ key: "default_faculty_code", value: "AK", env: runtimeEnv }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => runConfigUnset({ key: "default_faculty_code", env: runtimeEnv }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(pendingDir), false);

  const lockRuntimeEnv = { ...baseEnv, UNIVERSITY_FETCH_RUNTIME_CONFIG: lockPath };
  assert.throws(
    () => runConfigSet({ key: "default_faculty_code", value: "AK", env: lockRuntimeEnv }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => runConfigUnset({ key: "default_faculty_code", env: lockRuntimeEnv }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.lock`), false);

  // courses add/init inside .pending subtree
  const badMap = path.join(pendingDir, "sub", "course-map.json");
  await assert.rejects(
    () => runCoursesAdd({ env: baseEnv, code: "S0001", folder: "Sample", courseMapPath: badMap, isTTY: false }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(pendingDir), false);
  await assert.rejects(
    () =>
      runCoursesInit({
        env: baseEnv,
        courseMapPath: badMap,
        isTTY: true,
        stderr: { write: () => {} },
        promptFn: async () => "",
        listCoursesFn: async () => ({ ok: true, courses: [], warnings: [] }),
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(pendingDir), false);

  // init with config directory inside .pending subtree
  const initEnv = {
    ...makeTestEnv(path.join(tmp, "init")),
    UNIVERSITY_FETCH_MANIFEST_PATH: manifestPath,
    UNIVERSITY_FETCH_CONFIG_DIR: pendingDir,
  };
  await assert.rejects(
    () => runInit({ env: initEnv, platform: "linux", isTTY: false, yes: true }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(pendingDir), false);
  await assert.rejects(
    () =>
      runInit({
        env: { ...baseEnv, UNIVERSITY_FETCH_RUNTIME_CONFIG: lockPath },
        platform: "linux",
        isTTY: false,
        yes: true,
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(lockPath), false);

  // Symlink alias into an existing .pending directory is also rejected
  fs.mkdirSync(pendingDir, { recursive: true });
  const alias = path.join(tmp, "pending-alias");
  fs.symlinkSync(pendingDir, alias, "dir");
  const aliasEnv = {
    ...baseEnv,
    UNIVERSITY_FETCH_RUNTIME_CONFIG: path.join(alias, "runtime.json"),
  };
  assert.throws(
    () => runConfigSet({ key: "default_faculty_code", value: "AK", env: aliasEnv }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.deepEqual(fs.readdirSync(pendingDir), []);
});

// ---------------------------------------------------------------------------
// P3R6-F6 (Medium): updating Moodle/WebClass IDs retains previous keys
// ---------------------------------------------------------------------------
test("P3R6-F6: courses add replaces old Moodle/WebClass keys and Moodle lookup matches exact qualified keys", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  const mapPath = path.join(tmp, "map.json");
  writeJson(mapPath, {
    version: 1,
    base_dir: baseDir,
    courses: [
      { canonical_code: "C0101", folder: "Math", keys: ["webclass:C0101", "moodle:8202"] },
      { canonical_code: "B0001", folder: "Other", keys: ["moodle:100"] },
    ],
  });

  const moodleUpdate = await runCoursesAdd({
    env,
    isTTY: false,
    code: "C0101",
    folder: "Math",
    moodleId: "99",
    courseMapPath: mapPath,
  });
  assert.equal(moodleUpdate.action, "updated");
  let saved = readJson(mapPath);
  let math = saved.courses.find((row) => row.folder === "Math");
  assert.deepEqual(math.keys, ["webclass:C0101", "moodle:99"]);
  assert.equal(math.canonical_code, "C0101");

  const webclassUpdate = await runCoursesAdd({
    env,
    isTTY: false,
    code: "C0101",
    folder: "Math",
    webclassCode: "J0099",
    courseMapPath: mapPath,
  });
  assert.equal(webclassUpdate.action, "updated");
  saved = readJson(mapPath);
  math = saved.courses.find((row) => row.folder === "Math");
  assert.deepEqual(math.keys, ["moodle:99", "webclass:J0099"]);
  assert.equal(math.canonical_code, "C0101");

  // New ID conflict with a different row must be rejected without modifying the map
  const before = fs.readFileSync(mapPath, "utf8");
  await assert.rejects(
    () =>
      runCoursesAdd({
        env,
        isTTY: false,
        code: "C0101",
        folder: "Math",
        moodleId: "100",
        courseMapPath: mapPath,
      }),
    (err) => err.code === "COURSE_MAP_CONFLICT"
  );
  assert.equal(fs.readFileSync(mapPath, "utf8"), before);

  // Qualified code update should also replace the stale old ID in canonical_code
  const qualifiedMap = path.join(tmp, "qualified-map.json");
  writeJson(qualifiedMap, {
    version: 1,
    base_dir: baseDir,
    courses: [{ canonical_code: "moodle:8202", folder: "MD", keys: ["moodle:8202"] }],
  });
  await runCoursesAdd({
    env,
    isTTY: false,
    code: "moodle:8202",
    folder: "MD",
    moodleId: "99",
    courseMapPath: qualifiedMap,
  });
  const qualifiedRow = readJson(qualifiedMap).courses[0];
  assert.deepEqual(qualifiedRow.keys, ["moodle:99"]);
  assert.equal(qualifiedRow.canonical_code, "moodle:99");

  // Exact qualified key lookup even if a row still has multiple moodle keys
  const legacyMap = path.join(tmp, "legacy-moodle-keys.json");
  writeJson(legacyMap, {
    version: 1,
    base_dir: baseDir,
    courses: [{ canonical_code: "C0101", folder: "Math", keys: ["moodle:8202", "moodle:99"] }],
  });
  assert.equal(resolveMoodleCourseIdFromConfig("moodle:99", { courseMapPath: legacyMap, env }), "99");
  assert.equal(resolveMoodleCourseIdFromConfig("moodle:8202", { courseMapPath: legacyMap, env }), "8202");
});

// ---------------------------------------------------------------------------
// P3R6-F7 (Medium): one-shot CLI commands close persistent pipe browsers on exit
// ---------------------------------------------------------------------------
test("P3R6-F7: CLI shutdown invokes closePipeBrowsers and ignores cleanup errors", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const preload = path.join(tmp, "f7-preload.mjs");
  const marker = path.join(tmp, "f7-marker.txt");
  fs.writeFileSync(
    preload,
    `import { registerHooks } from "node:module";
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url.endsWith("/src/browser/context.mjs")) {
      let source = String(result.source ?? "");
      source = source.replace(
        "export async function closePipeBrowsers() {",
        'export async function closePipeBrowsers() {\\n  (await import("node:fs")).writeFileSync(process.env.UF_R6_F7_MARKER || "", "called");\\n  throw new Error("cleanup boom");'
      );
      return { ...result, source };
    }
    return result;
  },
});
`
  );
  const env = {
    ...makeTestEnv(path.join(tmp, "env")),
    UF_R6_F7_MARKER: marker,
  };
  const res = runCli(["--help"], { env, preload });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(marker, "utf8"), "called");
});

// ---------------------------------------------------------------------------
// P3R6-F8 (Medium): failed lock-owner writes leave an unrecoverable lock
// ---------------------------------------------------------------------------
test("P3R6-F8: lock owner publication is atomic and write/publish failures leave no unrecoverable lock", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const target = path.join(tmp, "runtime.json");
  const lockDir = `${target}.lock`;

  // 1. writeFileSync failure (ENOSPC) removes the temp file and lock directory
  const realWriteFileSync = fs.writeFileSync;
  let writeAttempts = 0;
  fs.writeFileSync = (file, data, ...rest) => {
    if (typeof file === "number" && writeAttempts++ === 0) {
      const err = new Error("ENOSPC: no space left on device");
      err.code = "ENOSPC";
      throw err;
    }
    return realWriteFileSync.call(fs, file, data, ...rest);
  };
  try {
    assert.throws(
      () => withFileLockSync(target, () => "nope", { timeoutMs: 100 }),
      (err) => err.code === "ENOSPC"
    );
  } finally {
    fs.writeFileSync = realWriteFileSync;
  }
  assert.equal(writeAttempts, 1);
  assert.equal(fs.existsSync(lockDir), false);
  assert.equal(fs.existsSync(path.join(lockDir, "owner.json")), false);

  // Retry succeeds after the failed write
  let lockEntriesDuringFn = null;
  assert.equal(
    withFileLockSync(
      target,
      () => {
        lockEntriesDuringFn = fs.readdirSync(lockDir).sort();
        return "recovered";
      },
      { timeoutMs: 200 }
    ),
    "recovered"
  );
  assert.deepEqual(lockEntriesDuringFn, ["owner.json"]);
  assert.equal(fs.existsSync(lockDir), false);

  // 2. link/publish failure cleans up temp and lock directory
  const realLinkSync = fs.linkSync;
  let linkAttempts = 0;
  fs.linkSync = (from, to) => {
    if (linkAttempts++ === 0) {
      const err = new Error("ENOSPC: cannot link");
      err.code = "ENOSPC";
      throw err;
    }
    return realLinkSync.call(fs, from, to);
  };
  try {
    assert.throws(
      () => withFileLockSync(target, () => "nope", { timeoutMs: 100 }),
      (err) => err.code === "ENOSPC"
    );
  } finally {
    fs.linkSync = realLinkSync;
  }
  assert.equal(linkAttempts, 1);
  assert.equal(fs.existsSync(lockDir), false);
  assert.equal(withFileLockSync(target, () => "ok", { timeoutMs: 100 }), "ok");

  // 3. Replacement/foreign owner.json is preserved if publication fails
  const ownerPath = path.join(lockDir, "owner.json");
  const realWrite2 = fs.writeFileSync;
  let createdForeign = false;
  fs.writeFileSync = (file, data, ...rest) => {
    if (!createdForeign && typeof file === "number") {
      createdForeign = true;
      realWrite2.call(fs, ownerPath, "FOREIGN_OWNER");
      const err = new Error("EIO: simulated failure");
      err.code = "EIO";
      throw err;
    }
    return realWrite2.call(fs, file, data, ...rest);
  };
  try {
    assert.throws(() => withFileLockSync(target, () => "nope", { timeoutMs: 50 }));
  } finally {
    fs.writeFileSync = realWrite2;
  }
  assert.equal(createdForeign, true);
  assert.equal(fs.readFileSync(ownerPath, "utf8"), "FOREIGN_OWNER");
  fs.rmSync(lockDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// P3R6-F9 (Medium): invalid selected timetable configuration is silently ignored
// ---------------------------------------------------------------------------
test("P3R6-F9: doctor and config show surface invalid/missing timetable configuration with sanitized paths", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  const timetablePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "timetable.json");
  fs.writeFileSync(timetablePath, "{ this is not valid json");

  const report = await runDoctor(makeDoctorDeps(tmp, env));
  const timetableCheck = report.checks.find((c) => c.id === "config.timetable");
  assert.ok(timetableCheck, "expected config.timetable error check");
  assert.equal(timetableCheck.status, "error");
  assert.equal(timetableCheck.details.error_code, "TIMETABLE_INVALID");
  assert.equal(timetableCheck.details.path, timetablePath);
  assert.ok(timetableCheck.next_steps.length > 0);
  assert.ok(timetableCheck.next_steps.some((step) => /fix|remove|unset/i.test(step)));

  const shownInvalid = runConfigShow({ env, platform: "linux" });
  const invalidWarning = shownInvalid.warnings.find((w) => w.code === "TIMETABLE_INVALID");
  assert.ok(invalidWarning, JSON.stringify(shownInvalid.warnings));
  assert.ok(invalidWarning.message.includes(timetablePath));
  assert.match(invalidWarning.message, /fix|remove|unset/i);

  // Missing explicit override reports TIMETABLE_NOT_FOUND with a sanitized path
  const secretTimetable = path.join(
    tmp,
    "https://user:CANARY_F9_TIMETABLE@host",
    "timetable.json"
  );
  const overrideEnv = {
    ...env,
    UNIVERSITY_FETCH_TIMETABLE_PATH: secretTimetable,
  };
  const reportMissing = await runDoctor(makeDoctorDeps(tmp, overrideEnv));
  const missingCheck = reportMissing.checks.find((c) => c.id === "config.timetable");
  assert.equal(missingCheck.status, "error");
  assert.equal(missingCheck.details.error_code, "TIMETABLE_NOT_FOUND");
  assert.ok(!JSON.stringify(reportMissing).includes("CANARY_F9_TIMETABLE"));

  const shownMissing = runConfigShow({ env: overrideEnv, platform: "linux" });
  const missingWarning = shownMissing.warnings.find((w) => w.code === "TIMETABLE_NOT_FOUND");
  assert.ok(missingWarning, JSON.stringify(shownMissing.warnings));
  assert.ok(!JSON.stringify(missingWarning).includes("CANARY_F9_TIMETABLE"));
  assert.match(missingWarning.message, /host\/timetable\.json/);
  assert.match(missingWarning.message, /UNIVERSITY_FETCH_TIMETABLE_PATH/);
});

// ---------------------------------------------------------------------------
// P3R6-F10 (Medium): installer and CLI verify different Python interpreters
// ---------------------------------------------------------------------------
test("P3R6-F10: resolvePythonBin expands ~/, install.sh matches CLI python_bin/env resolution, and docs require Python 3.8+", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const expected = path.join(home, "venv", "bin", "python3");

  assert.equal(
    resolvePythonBin({ env: { HOME: home, UNIVERSITY_FETCH_PYTHON: "~/venv/bin/python3" }, runtimeConfig: {} }),
    expected
  );
  assert.equal(
    resolvePythonBin({ env: { HOME: home, UNIVERSITY_FETCH_PYTHON: "'~/venv/bin/python3'" }, runtimeConfig: {} }),
    expected
  );
  assert.equal(
    resolvePythonBin({ env: { HOME: home }, runtimeConfig: { python_bin: "~/venv/bin/python3" } }),
    expected
  );

  // Fake interpreter reports a distinctive version only our runtime/env-selected binary can produce.
  const fakePy = writeFakeExec(
    path.dirname(expected),
    "python3",
    "#!/bin/sh\nif [ \"$1\" = \"-c\" ]; then\n  echo 'UF_PY_OK 3.11.7'\n  exit 0\nfi\nexit 0\n"
  );

  // 1. runtime.json python_bin: "~/venv/bin/python3" with oci_vault (only backend that probes Python)
  const runtimeTmp = path.join(tmp, "runtime-install");
  const runtimeEnv = makeTestEnv(runtimeTmp);
  fs.mkdirSync(runtimeEnv.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(runtimeEnv.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    python_bin: "~/venv/bin/python3",
    auth: { backend: "oci_vault" },
    vpn: { mode: "disabled" },
  });
  const runtimeBin = path.join(runtimeTmp, "bin");
  const runtimeRes = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--skip-install", "--bin-dir", runtimeBin],
    {
      env: {
        ...makeInstallEnv(runtimeTmp, runtimeEnv, runtimeBin),
        HOME: home,
      },
      encoding: "utf8",
      timeout: 30000,
    }
  );
  assert.equal(runtimeRes.status, 0, runtimeRes.stderr);
  assert.match(runtimeRes.stdout, /\[OK\] Python 3\.11\.7/);
  assert.ok(runtimeRes.stdout.includes(fakePy), runtimeRes.stdout);

  // 2. UNIVERSITY_FETCH_PYTHON='~/venv/bin/python3' with UNIVERSITY_FETCH_CREDENTIAL_BACKEND=oci_vault
  const envTmp = path.join(tmp, "env-install");
  const envInstall = makeTestEnv(envTmp);
  const envBin = path.join(envTmp, "bin");
  const envRes = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--skip-install", "--bin-dir", envBin],
    {
      env: {
        ...makeInstallEnv(envTmp, envInstall, envBin),
        HOME: home,
        UNIVERSITY_FETCH_PYTHON: "'~/venv/bin/python3'",
        UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault",
      },
      encoding: "utf8",
      timeout: 30000,
    }
  );
  assert.equal(envRes.status, 0, envRes.stderr);
  assert.match(envRes.stdout, /\[OK\] Python 3\.11\.7/);
  assert.ok(envRes.stdout.includes(fakePy), envRes.stdout);

  // Standard backends only need Python for optional oci_vault; install.sh and docs state the scope.
  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const installText = fs.readFileSync(INSTALL_SCRIPT, "utf8");
  assert.match(readme, /Python 3\.8\+/);
  assert.match(readme, /oci_vault/);
  assert.match(installText, /Python 3\.8\+/);
  assert.match(installText, /not required|work without Python/i);
  assert.match(installText, /oci_vault/);

  // Non-oci_vault doctor skips the Python probe; oci_vault probes and warns when missing/old.
  let pythonProbeCalls = 0;
  const missingSpawn = (cmd) => {
    if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
    if (cmd === "python3") {
      pythonProbeCalls += 1;
      return { status: 1, stdout: "", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const standardReport = await runDoctor(makeDoctorDeps(tmp, makeTestEnv(tmp), { spawn: missingSpawn }));
  const standardPyCheck = standardReport.checks.find((check) => check.id === "deps.python3");
  assert.equal(standardPyCheck.status, "ok");
  assert.equal(standardPyCheck.details?.skipped, true);
  assert.equal(standardPyCheck.details?.backend, "none");
  assert.equal(pythonProbeCalls, 0, "standard backend must not probe python3");
  const ociReport = await runDoctor({
    ...makeDoctorDeps(tmp, makeTestEnv(tmp), { spawn: missingSpawn }),
    runtimeConfig: {
      base_dir: path.join(tmp, "materials"),
      auth: { backend: "oci_vault" },
      vpn: { mode: "disabled" },
    },
  });
  assert.equal(ociReport.checks.find((check) => check.id === "deps.python3").status, "warn");
  assert.ok(pythonProbeCalls > 0, "oci_vault backend must probe python3");
});

// ---------------------------------------------------------------------------
// P3R6-F11 (Low): doctor recommends login for invalid browser profile override
// ---------------------------------------------------------------------------
test("P3R6-F11: doctor reports invalid browser profile override as error without login guidance", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = {
    ...makeTestEnv(tmp),
    UNIVERSITY_FETCH_PROFILE_DIR: path.join(tmp, "bad\nprofile"),
  };
  const paths = resolveAllPaths({ env });
  assert.equal(paths.browser_profile_error?.code, "INVALID_ARGUMENT");

  const report = await runDoctor(makeDoctorDeps(tmp, env));
  const profileCheck = report.checks.find((c) => c.id === "browser.profile");
  assert.equal(profileCheck.status, "error");
  assert.equal(profileCheck.details.error_code, "INVALID_ARGUMENT");
  assert.match(profileCheck.message, /invalid|fix|unset/i);
  const steps = [profileCheck.message, ...(profileCheck.next_steps || [])].join(" ");
  assert.match(steps, /fix|unset/i);
  assert.ok(!/login/i.test(steps), `invalid override must not recommend login: ${steps}`);
});

// ---------------------------------------------------------------------------
// P3R6-F12 (Low): VPN timeout defaults can escape the supplied environment
// ---------------------------------------------------------------------------
test("P3R6-F12: config show default VPN idle timeout does not read process.env", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const previous = process.env.UNIVERSITY_FETCH_VPN_IDLE_TIMEOUT_MS;
  process.env.UNIVERSITY_FETCH_VPN_IDLE_TIMEOUT_MS = "60000";
  t.after(() => {
    if (previous === undefined) delete process.env.UNIVERSITY_FETCH_VPN_IDLE_TIMEOUT_MS;
    else process.env.UNIVERSITY_FETCH_VPN_IDLE_TIMEOUT_MS = previous;
  });

  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  const shown = runConfigShow({ env, platform: "linux" });
  assert.equal(shown.effective.vpn.idle_timeout_ms, 180000);

  const overridden = runConfigShow({
    env: { ...env, UNIVERSITY_FETCH_VPN_IDLE_TIMEOUT_MS: "0" },
    platform: "linux",
  });
  assert.equal(overridden.effective.vpn.idle_timeout_ms, 0);
});
}
