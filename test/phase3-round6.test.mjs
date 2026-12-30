import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  REPO_CONFIG_DIR,
  REPO_ROOT_DIR,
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
import { resolveCourseFolder } from "../src/core/config.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import {
  publicResult,
  redactCredentialUris,
  redactText,
} from "../src/core/redact.mjs";
import { sanitizeDisplayPath } from "../src/core/redact-uri.mjs";
import { resolvePythonBin } from "../src/core/runtime-config.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import { resolveMoodleCourseIdFromConfig } from "../src/sources/moodle.mjs";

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
test("P3R6-F10: resolvePythonBin expands ~/, install.sh matches CLI python_bin/env resolution, and docs require Python 3.8+", (t) => {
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

  // 1. runtime.json python_bin: "~/venv/bin/python3"
  const runtimeTmp = path.join(tmp, "runtime-install");
  const runtimeEnv = makeTestEnv(runtimeTmp);
  fs.mkdirSync(runtimeEnv.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(runtimeEnv.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    python_bin: "~/venv/bin/python3",
    auth: { backend: "none" },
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
  assert.match(runtimeRes.stdout, /Python 3\.11\.7/);
  assert.ok(runtimeRes.stdout.includes(fakePy), runtimeRes.stdout);

  // 2. UNIVERSITY_FETCH_PYTHON='~/venv/bin/python3'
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
      },
      encoding: "utf8",
      timeout: 30000,
    }
  );
  assert.equal(envRes.status, 0, envRes.stderr);
  assert.match(envRes.stdout, /Python 3\.11\.7/);
  assert.ok(envRes.stdout.includes(fakePy), envRes.stdout);

  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const installText = fs.readFileSync(INSTALL_SCRIPT, "utf8");
  assert.match(readme, /Python 3\.8\+/);
  assert.match(installText, /Python 3\.8\+/);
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
