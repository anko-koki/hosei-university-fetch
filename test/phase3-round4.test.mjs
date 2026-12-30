import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  REPO_CONFIG_DIR,
  canonicalizePathForCheck,
  isRepoConfigPath,
  withFileLockSync,
  writeJsonFilesAtomicPrivate,
} from "../src/cli/common.mjs";
import {
  runConfigPath,
  runConfigSet,
  runConfigShow,
  runConfigUnset,
} from "../src/cli/config-cmd.mjs";
import { runCoursesAdd, runCoursesInit } from "../src/cli/courses-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import { resolveProfileDir } from "../src/browser/context.mjs";
import {
  REPO_COURSE_MAP_PATH,
  assertUniqueCourseMap,
  validateCourseMapCourses,
  validatePendingJournalStructure,
} from "../src/core/config.mjs";
import { redactCredentialUris, redactText } from "../src/core/redact.mjs";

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
