import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  REPO_CONFIG_DIR,
  assertSafeDirectoryCreationTarget,
  hasRepoConfigCreationPrefix,
  resolveAllPaths,
  sanitizeAllPathsForDisplay,
  withFileLockSync,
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
import {
  hasCredentialUri,
  publicResult,
  redactCredentialUris,
  redactText,
} from "../src/core/redact.mjs";
import { resolveCacheDir } from "../src/core/runtime-config.mjs";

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

// P3R5-F13 (Medium): Python 3.8+ recommended with warning in doctor.mjs and install.sh
test("P3R5-F13: doctor and install.sh warn on Python 3.7 and describe Python 3.8+ scope", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  const report37 = await runDoctor(
    makeDoctorDeps(tmp, env, {
      spawn: (cmd) => {
        if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
        if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.7.17\n", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
    })
  );
  const pyCheck = report37.checks.find((c) => c.id === "deps.python3");
  assert.equal(pyCheck.status, "warn");
  assert.match(pyCheck.message, /3\.8\+/);
  assert.match(pyCheck.message, /read-only CLI/i);
  assert.match(pyCheck.message, /fetch-items/);
  assert.match(pyCheck.message, /get-course-updates/);
  assert.match(pyCheck.message, /oci_vault/);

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
  assert.match(instRes.stdout, /\[WARN\][^\n]*Python 3\.8\+/);
  assert.match(instRes.stdout, /read-only CLI/i);
  assert.match(instRes.stdout, /oci_vault/);
  assert.ok(!instRes.stdout.includes("[OK] Python"));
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
