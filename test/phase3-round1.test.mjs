import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  REPO_CONFIG_DIR,
  isRepoConfigPath,
  maskCommandArray,
  writeJsonAtomicPrivate,
} from "../src/cli/common.mjs";
import { runConfigSet, runConfigShow, runConfigUnset } from "../src/cli/config-cmd.mjs";
import { runCoursesAdd, runCoursesInit } from "../src/cli/courses-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import { loadCourseFolderConfig, validateCourseMapCourses } from "../src/core/config.mjs";
import { getAuthStatus } from "../src/core/keychain.mjs";
import { resolveBrowserProfileDir } from "../src/core/runtime-config.mjs";
import { normalizeProfileDir } from "../src/browser/context.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function makeTempDir(prefix = "uf-p3r1-") {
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

function writeFakeExec(dir, name, content = "#!/bin/sh\nexit 0\n") {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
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
      vpn: { mode: "external" },
    })
  );
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      courses: [{ canonical_code: "C0101", folder: "Sample", keys: ["webclass:C0101"] }],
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
    probeMoodle: async () => true,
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

// P3R1-F1 (High): Repository configuration protection via symlinks
test("P3R1-F1: rejects symlink bypasses into repo config/ across helpers and commands", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });

  const linkDir = path.join(tmp, "repo-config-link");
  fs.symlinkSync(REPO_CONFIG_DIR, linkDir);
  const viaDirLink = path.join(linkDir, "runtime.json");
  const danglingFileLink = path.join(tmp, "dangling-runtime.json");
  fs.symlinkSync(path.join(REPO_CONFIG_DIR, "nonexistent-p3r1.json"), danglingFileLink);

  assert.equal(isRepoConfigPath(viaDirLink), true);
  assert.equal(isRepoConfigPath(danglingFileLink), true);
  assert.throws(() => writeJsonAtomicPrivate(viaDirLink, { version: 2 }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => writeJsonAtomicPrivate(danglingFileLink, { version: 2 }), { code: "INVALID_ARGUMENT" });

  // Also reject overwriting a symlink even when pointing to a non-repo file
  const otherTarget = path.join(tmp, "real-target.json");
  const localLink = path.join(tmp, "local-link.json");
  fs.writeFileSync(otherTarget, "{}");
  fs.symlinkSync(otherTarget, localLink);
  assert.throws(() => writeJsonAtomicPrivate(localLink, { version: 2 }), { code: "INVALID_ARGUMENT" });

  const linkEnv = { ...env, UNIVERSITY_FETCH_RUNTIME_CONFIG: viaDirLink };
  assert.throws(() => runConfigSet({ key: "base_dir", value: "/tmp/x", env: linkEnv }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => runConfigUnset({ key: "base_dir", env: linkEnv }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(() => runInit({ env: linkEnv, isTTY: false, yes: true }), { code: "INVALID_ARGUMENT" });

  const mapLink = path.join(linkDir, "course-folders.json");
  await assert.rejects(
    () => runCoursesAdd({ env, isTTY: false, code: "J1000", folder: "F", courseMapPath: mapLink }),
    { code: "INVALID_ARGUMENT" }
  );
  await assert.rejects(
    () => runCoursesInit({
      env,
      isTTY: true,
      courseMapPath: mapLink,
      stderr: { write: () => {} },
      promptFn: async () => "n",
      listCoursesFn: async () => ({ courses: [], warnings: [] }),
    }),
    { code: "INVALID_ARGUMENT" }
  );
});

// P3R1-F2 (High): config show strict allowlist and hardened command masking
test("P3R1-F2: config show strips unrecognized secrets and masks malformed command[0]", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");

  fs.writeFileSync(
    runtimePath,
    JSON.stringify({
      version: 2,
      base_dir: path.join(tmp, "docs"),
      passphrase: "CANARY_PASSPHRASE",
      db_password: "CANARY_DB_PASSWORD",
      private_key: "CANARY_PRIVATE_KEY",
      extra_field: "CANARY_EXTRA",
      vpn: {
        mode: "external",
        api_token: "CANARY_VPN_TOKEN",
      },
      auth: {
        backend: "command",
        command: ["op read --token CMD_CANARY_ONE"],
        circuit_breaker: {
          threshold: 3,
          cooldown_seconds: 600,
          client_token: "CANARY_CB_TOKEN",
        },
        credentials: {
          webclass: {
            username: "alice",
            command: ["--token=CMD_CANARY_TWO", "secret"],
            secret_value: "CANARY_WC_SECRET",
          },
        },
      },
    })
  );

  assert.deepEqual(maskCommandArray(["op read --token CMD_CANARY_ONE"]), ["[redacted]"]);
  assert.deepEqual(maskCommandArray(["--token=CMD_CANARY_TWO", "secret"]), ["[redacted]", "<1 arg(s) redacted>"]);
  assert.deepEqual(maskCommandArray(["/usr/bin/op", "read", "secret"]), ["op", "<2 arg(s) redacted>"]);

  const cliRes = runCli(["config", "show"], { env });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const out = cliRes.stdout;
  for (const canary of [
    "CANARY_PASSPHRASE",
    "CANARY_DB_PASSWORD",
    "CANARY_PRIVATE_KEY",
    "CANARY_EXTRA",
    "CANARY_VPN_TOKEN",
    "CANARY_CB_TOKEN",
    "CANARY_WC_SECRET",
    "CMD_CANARY_ONE",
    "CMD_CANARY_TWO",
  ]) {
    assert.ok(!out.includes(canary), `config show leaked ${canary}`);
  }
  const parsed = JSON.parse(out);
  assert.deepEqual(parsed.effective.auth.command, ["[redacted]"]);
  assert.deepEqual(parsed.effective.auth.credentials.webclass.command, ["[redacted]", "<1 arg(s) redacted>"]);
  assert.equal(parsed.effective.auth.circuit_breaker.threshold, 3);
  assert.equal(parsed.effective.auth.circuit_breaker.client_token, undefined);
});

// P3R1-F3 (High): Python probes warn on invalid interpreters without leaking stderr
test("P3R1-F3: doctor and install.sh warn on invalid Python interpreters without leaking stderr", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDeps = makeDoctorDeps(tmp, env);

  for (const badResult of [
    { status: 0, stdout: "", stderr: "STDERR_CANARY_TRUE" }, // /bin/true
    { status: 0, stdout: "UF_PY_OK 2.7.18\n", stderr: "STDERR_CANARY_PY2" }, // Python 2
    { status: 1, stdout: "UF_PY_OK 3.12.0\n", stderr: "STDERR_CANARY_FAIL" }, // non-zero exit
  ]) {
    const report = await runDoctor({
      ...baseDeps,
      spawn: (cmd) => (cmd === "qpdf" ? { status: 0, stdout: "qpdf 11\n", stderr: "" } : badResult),
    });
    const pyCheck = report.checks.find((c) => c.id === "deps.python3");
    assert.equal(pyCheck.status, "warn");
    assert.match(pyCheck.message, /3\.8\+/);
    assert.match(pyCheck.message, /read-only CLI/i);
    assert.match(pyCheck.message, /fetch-items/);
    assert.match(pyCheck.message, /get-course-updates/);
    assert.match(pyCheck.message, /oci_vault/);
    const text = JSON.stringify(report);
    assert.ok(!text.includes("STDERR_CANARY"), "doctor leaked raw stderr");
  }

  // install.sh warns (and continues) when fake Python prints stderr and exits 1 or prints nothing
  const fakeBin = path.join(tmp, "fake-bin");
  const badPy = writeFakeExec(fakeBin, "bad-py", "#!/bin/sh\necho INSTALL_STDERR_CANARY >&2\nexit 1\n");
  const resBad = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", path.join(tmp, "out-bin")], {
    env: { ...env, UNIVERSITY_FETCH_PYTHON: badPy },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(resBad.status, 0, resBad.stderr);
  assert.match(resBad.stdout, /\[WARN\][^\n]*Python[^\n]*3\.8\+/);
  assert.match(resBad.stdout, /read-only CLI/i);
  assert.match(resBad.stdout, /fetch-items/);
  assert.match(resBad.stdout, /get-course-updates/);
  assert.match(resBad.stdout, /oci_vault/);
  assert.match(resBad.stdout, /UNIVERSITY_FETCH_PYTHON/);
  assert.ok(!resBad.stdout.includes("[OK] Python"));
  assert.ok(!resBad.stdout.includes("INSTALL_STDERR_CANARY") && !resBad.stderr.includes("INSTALL_STDERR_CANARY"));

  const fakeTrue = writeFakeExec(fakeBin, "fake-true", "#!/bin/sh\nexit 0\n");
  const resTrue = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", path.join(tmp, "out-bin")], {
    env: { ...env, UNIVERSITY_FETCH_PYTHON: fakeTrue },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(resTrue.status, 0, resTrue.stderr);
  assert.match(resTrue.stdout, /\[WARN\][^\n]*Python[^\n]*3\.8\+/);
  assert.ok(!resTrue.stdout.includes("[OK] Python"));
});

// P3R1-F4 (High): Keychain subprocess uses /usr/bin/security on darwin, minimal env, timeout, and distinguishes unavailable
test("P3R1-F4: keychain getAuthStatus hardens exec options and distinguishes unavailable vs missing", async (t) => {
  const captured = [];
  const resUnavailable = getAuthStatus({
    backend: "keychain",
    platform: "darwin",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: "/fake/home",
      SECRET_PARENT_ENV: "ENV_LEAK_CANARY",
    },
    exec: (bin, args, opts) => {
      captured.push({ bin, args, opts });
      const err = new Error("spawn ENOENT");
      err.code = "ENOENT";
      throw err;
    },
  });
  assert.equal(captured[0].bin, "/usr/bin/security");
  assert.equal(captured[0].opts.shell, false);
  assert.equal(captured[0].opts.timeout, 10000);
  assert.equal(captured[0].opts.env.SECRET_PARENT_ENV, undefined);
  assert.equal(captured[0].opts.env.HOME, "/fake/home");
  assert.equal(resUnavailable.webclass.available, false);
  assert.equal(resUnavailable.webclass.reason, "binary_not_found");

  const resNotFound = getAuthStatus({
    backend: "keychain",
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    exec: () => {
      const err = new Error("not found");
      err.status = 44;
      err.stderr = "The specified item could not be found in the keychain.";
      throw err;
    },
  });
  assert.equal(resNotFound.webclass.available, true);
  assert.equal(resNotFound.webclass.configured, false);

  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const report = await runDoctor({
    ...makeDoctorDeps(tmp, env),
    platform: "darwin",
    backend: "keychain",
    getAuthStatusFn: () => resUnavailable,
  });
  const authCheck = report.checks.find((c) => c.id === "auth.credentials");
  assert.equal(authCheck.status, "warn");
  assert.match(authCheck.message, /unavailable/i);
});

// P3R1-F5 (High): Re-running init preserves existing effective base_dir and rejects ledger mismatch
test("P3R1-F5: init preserves existing effective base_dir and refuses mismatched ledger change", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const origBase = path.join(tmp, "existing-materials");
  const newBase = path.join(tmp, "different-materials");
  fs.mkdirSync(origBase, { recursive: true });
  fs.mkdirSync(newBase, { recursive: true });
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });

  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json"),
    JSON.stringify({
      version: 1,
      base_dir: origBase,
      courses: [{ canonical_code: "C0101", folder: "Sample", keys: ["webclass:C0101"] }],
    })
  );
  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json"),
    JSON.stringify({
      version: 1,
      base_dir: origBase,
      entries: { "webclass:C0101:1": { status: "fetched", artifacts: [{ path: path.join(origBase, "Sample", "a.pdf") }] } },
    })
  );

  // Re-running init without --base-dir preserves origBase from course-folders.json
  const rerun = await runInit({
    env,
    platform: "linux",
    isTTY: false,
    yes: true,
    facultyCode: "AK",
  });
  assert.equal(rerun.ok, true);
  assert.equal(rerun.runtime.base_dir, origBase);

  // Explicitly changing base_dir when manifest has entries throws BASE_DIR_MISMATCH
  await assert.rejects(
    () => runInit({
      env,
      platform: "linux",
      isTTY: false,
      yes: true,
      baseDir: newBase,
    }),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );
});

// P3R1-F6 (High): Course upsert rejects key and folder conflicts
test("P3R1-F6: courses add rejects ambiguous cross-row key conflicts and duplicate folders", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  await runCoursesAdd({
    env,
    isTTY: false,
    code: "J0001",
    folder: "CourseOne",
    moodleId: "8202",
    baseDir: path.join(tmp, "docs"),
  });
  await runCoursesAdd({
    env,
    isTTY: false,
    code: "J0002",
    folder: "CourseTwo",
    moodleId: "38",
  });

  // Key moodle:38 belongs to J0002, not J0001
  await assert.rejects(
    () => runCoursesAdd({
      env,
      isTTY: false,
      code: "J0001",
      folder: "CourseOne",
      moodleId: "38",
    }),
    (err) => err.code === "COURSE_MAP_CONFLICT"
  );

  // Folder "courseone" (case-insensitive) belongs to J0001
  await assert.rejects(
    () => runCoursesAdd({
      env,
      isTTY: false,
      code: "C0104",
      folder: "courseone",
    }),
    (err) => err.code === "COURSE_MAP_CONFLICT"
  );
});

// P3R1-F7 (Medium): Dash-prefixed passwords never leak in flag errors
test("P3R1-F7: config set captures dash-prefixed values without echoing canaries", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  const res = runCli(["config", "set", "auth.password", "-CANARY_DASH_SECRET"], { env });
  assert.equal(res.status, 1);
  assert.ok(!res.stdout.includes("CANARY_DASH_SECRET"));
  assert.ok(!res.stderr.includes("CANARY_DASH_SECRET"));
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");

  const unknownFlag = runCli(["config", "show", "--SECRET_TOKEN_XYZ"], { env });
  assert.equal(unknownFlag.status, 1);
  assert.ok(!unknownFlag.stdout.includes("SECRET_TOKEN_XYZ"));
  assert.ok(!unknownFlag.stderr.includes("SECRET_TOKEN_XYZ"));
});

// P3R1-F8 (Medium): Interactive courses init groups existing course and preserves canonical identity/folder
test("P3R1-F8: courses init groups existing mapped entries and preserves canonical code and folder", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");

  fs.writeFileSync(
    mapPath,
    JSON.stringify({
      version: 1,
      base_dir: path.join(tmp, "docs"),
      courses: [
        {
          canonical_code: "C0101",
          folder: "MyCustomAlgoFolder",
          keys: ["webclass:C0101", "moodle:8202"],
        },
      ],
    })
  );

  const prompts = [];
  const res = await runCoursesInit({
    env,
    isTTY: true,
    stderr: { write: () => {} },
    promptFn: async (q) => {
      prompts.push(q);
      return ""; // accept defaults
    },
    listCoursesFn: async () => ({
      courses: [
        { source: "webclass", course_code: "C0101", course_name: "Algo WC" },
        { source: "moodle", course_code: "8202", course_name: "Algo Moodle" },
      ],
      warnings: [],
    }),
  });
  assert.equal(res.ok, true);
  // Both discovered items grouped into ONE prompt pair (Include + Folder)
  assert.equal(prompts.filter((q) => q.startsWith("Include ")).length, 1);
  assert.ok(prompts.some((q) => q.includes("[MyCustomAlgoFolder]")));

  const saved = JSON.parse(fs.readFileSync(mapPath, "utf8"));
  assert.equal(saved.courses.length, 1);
  assert.equal(saved.courses[0].canonical_code, "C0101");
  assert.equal(saved.courses[0].folder, "MyCustomAlgoFolder");
});

// P3R1-F9 (Medium): Concurrent edits preserved during interactive init / courses init
test("P3R1-F9: interactive init merges non-conflicting concurrent edits instead of clobbering", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  fs.writeFileSync(
    runtimePath,
    JSON.stringify({ version: 2, base_dir: path.join(tmp, "docs"), auth: { backend: "none" }, vpn: { mode: "external" } })
  );

  let injected = false;
  const res = await runInit({
    env,
    platform: "linux",
    isTTY: true,
    stderr: { write: () => {} },
    doctorFn: async () => ({ summary: { ok: 1, warn: 0, error: 0, skipped: 0 }, checks: [] }),
    promptFn: async () => {
      if (!injected) {
        injected = true;
        // Concurrent user edit sets browser.port
        runConfigSet({ key: "browser.port", value: "19299", env });
      }
      return ""; // accept defaults
    },
  });
  assert.equal(res.ok, true);
  const saved = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
  assert.equal(saved.browser.port, 19299);
});

// P3R1-F10 (Medium): Runtime writes validate complete candidate and allow targeted repair
test("P3R1-F10: config set rejects unrelated write on invalid runtime.json but allows targeted repair", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");

  fs.writeFileSync(
    runtimePath,
    JSON.stringify({ version: 2, vpn: { mode: "invalid-mode" } })
  );

  // Unrelated write fails closed
  assert.throws(
    () => runConfigSet({ key: "browser.port", value: "19300", env }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );

  // Targeted repair succeeds
  const repaired = runConfigSet({ key: "vpn.mode", value: "external", env });
  assert.equal(repaired.ok, true);

  // Password-like key already present blocks writes
  fs.writeFileSync(
    runtimePath,
    JSON.stringify({ version: 2, auth: { password: "LEAK" }, vpn: { mode: "external" } })
  );
  assert.throws(
    () => runConfigSet({ key: "browser.port", value: "19301", env }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
});

// P3R1-F11 (Medium): Course map validation, explicit map base_dir, output allowlist
test("P3R1-F11: courses add writes loadable explicit map, strips unknown fields, and doctor rejects malformed rows", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const explicitMap = path.join(tmp, "explicit-courses.json");

  const res = await runCoursesAdd({
    env,
    isTTY: false,
    code: "C0101",
    folder: "Algo",
    courseMapPath: explicitMap,
  });
  assert.equal(res.ok, true);
  // loadCourseFolderConfig succeeds on explicit map without --base-dir!
  const loaded = loadCourseFolderConfig(explicitMap, { env });
  assert.equal(loaded.courses.length, 1);
  assert.ok(loaded.baseDir);

  // Reject malformed rows
  assert.throws(() => validateCourseMapCourses([null], { strict: true }), { code: "COURSE_MAP_INVALID" });
  assert.throws(() => validateCourseMapCourses([{ canonical_code: "X", folder: "../oops" }], { strict: true }), { code: "COURSE_MAP_INVALID" });
  assert.throws(() => validateCourseMapCourses([{ canonical_code: "X", folder: "/abs" }], { strict: true }), { code: "COURSE_MAP_INVALID" });

  // Strip unknown fields on update
  const rawMap = JSON.parse(fs.readFileSync(explicitMap, "utf8"));
  rawMap.courses[0].api_token = "COURSE_CANARY_TOKEN";
  fs.writeFileSync(explicitMap, JSON.stringify(rawMap));
  const updated = await runCoursesAdd({
    env,
    isTTY: false,
    code: "C0101",
    folder: "Algo2",
    courseMapPath: explicitMap,
  });
  assert.equal(updated.course.api_token, undefined);

  // Doctor rejects malformed course map
  const docDeps = makeDoctorDeps(tmp, env, { courseMapPath: explicitMap });
  fs.writeFileSync(explicitMap, JSON.stringify({ version: 1, base_dir: tmp, courses: [null] }));
  const doc = await runDoctor(docDeps);
  assert.equal(doc.checks.find((c) => c.id === "config.course_map").status, "error");
});

// P3R1-F12 (Medium): Strict qualified course codes and --source validation
test("P3R1-F12: rejects malformed qualified course codes and --source site on courses init", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  for (const badCode of ["webclass:", "moodle:abc", "canvas:123", "site:foo"]) {
    await assert.rejects(
      () => runCoursesAdd({ env, isTTY: false, code: badCode, folder: "Ok" }),
      { code: "INVALID_ARGUMENT" }
    );
  }
  await assert.rejects(
    () => runCoursesInit({ env, isTTY: false, source: "site" }),
    { code: "INVALID_ARGUMENT" }
  );
  const cliBadSource = runCli(["courses", "init", "--source", "site"], { env });
  assert.equal(cliBadSource.status, 1);
  assert.equal(JSON.parse(cliBadSource.stdout).error.code, "INVALID_ARGUMENT");
});

// P3R1-F13 (Medium): Configured browser.profile_dir honored everywhere
test("P3R1-F13: resolveBrowserProfileDir and normalizeProfileDir honor runtime browser.profile_dir", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const customProfile = path.join(tmp, "custom-profile");
  const envProfile = path.join(tmp, "env-profile");
  const rt = { browser: { profile_dir: customProfile } };

  assert.equal(resolveBrowserProfileDir({ env, runtimeConfig: rt }), customProfile);
  assert.equal(normalizeProfileDir(undefined, env, rt), customProfile);
  assert.equal(
    resolveBrowserProfileDir({ env: { ...env, UNIVERSITY_FETCH_PROFILE_DIR: envProfile }, runtimeConfig: rt }),
    envProfile
  );
});

// P3R1-F14 (Medium): config show reflects env auth.backend and operational base_dir_source
test("P3R1-F14: config show applies env auth.backend override and reports base_dir_source", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const rtBase = path.join(tmp, "rt-base");
  const mapBase = path.join(tmp, "map-base");

  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"),
    JSON.stringify({ version: 2, base_dir: rtBase, auth: { backend: "command" } })
  );
  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json"),
    JSON.stringify({ version: 1, base_dir: mapBase, courses: [] })
  );

  const shown = runConfigShow({
    env: { ...env, UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "none" },
    platform: "linux",
  });
  assert.equal(shown.effective.auth.backend, "none");
  assert.equal(shown.effective.base_dir, mapBase);
  assert.equal(shown.effective.base_dir_source, "user_course_map");
});

// P3R1-F15 (Medium): Doctor detects incompatible ledger / pending journal base_dir
test("P3R1-F15: doctor reports error for BASE_DIR_MISMATCH and corrupt pending journal", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorDeps(tmp, env);
  const wrongBase = path.join(tmp, "other-base");
  fs.mkdirSync(wrongBase, { recursive: true });

  fs.writeFileSync(deps.manifestPath, JSON.stringify({ version: 1, base_dir: wrongBase, entries: {} }));
  const mismatchReport = await runDoctor(deps);
  assert.equal(mismatchReport.checks.find((c) => c.id === "storage.manifest").status, "error");
  assert.equal(mismatchReport.checks.find((c) => c.id === "storage.manifest").details.error_code, "BASE_DIR_MISMATCH");

  fs.writeFileSync(deps.manifestPath, JSON.stringify({ version: 1, base_dir: deps.baseDir, entries: {} }));
  const pendingDir = `${deps.manifestPath}.pending`;
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.writeFileSync(path.join(pendingDir, "transaction.json"), "{not-json");
  const pendingReport = await runDoctor(deps);
  assert.equal(pendingReport.checks.find((c) => c.id === "storage.manifest").status, "error");
});

// P3R1-F16 (Medium): Doctor rejects unusable browser profile and invalid browser env
test("P3R1-F16: doctor errors on invalid browser env and non-directory profile path", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const fileProfile = path.join(tmp, "not-a-dir");
  fs.writeFileSync(fileProfile, "file");

  const deps = {
    ...makeDoctorDeps(tmp, { ...env, UNIVERSITY_FETCH_BROWSER_TRANSPORT: "bogus" }),
    profileDir: fileProfile,
  };
  const report = await runDoctor(deps);
  assert.equal(report.checks.find((c) => c.id === "browser.config").status, "error");
  assert.equal(report.checks.find((c) => c.id === "browser.profile").status, "error");
});

// P3R1-F17 (Medium): Doctor reports failed/error/stopping VPN helpers
test("P3R1-F17: doctor reports cleanupFailed/error VPN helper as error and stopping as warn", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorDeps(tmp, env);

  const errReport = await runDoctor({
    ...deps,
    vpnMode: "helper",
    checkHelper: async () => ({ running: true, state: "connected", cleanupFailed: true }),
  });
  assert.equal(errReport.checks.find((c) => c.id === "vpn.helper").status, "error");

  const stateErrReport = await runDoctor({
    ...deps,
    vpnMode: "helper",
    checkHelper: async () => ({ running: true, state: "error" }),
  });
  assert.equal(stateErrReport.checks.find((c) => c.id === "vpn.helper").status, "error");

  const stoppingReport = await runDoctor({
    ...deps,
    vpnMode: "helper",
    checkHelper: async () => ({ running: true, state: "stopping" }),
  });
  assert.equal(stoppingReport.checks.find((c) => c.id === "vpn.helper").status, "warn");
});

// P3R1-F18, F19, F20: Installer installs MCP launcher, catches bad JSON safely, tightens config dir perms
test("P3R1-F18/F19/F20: install.sh installs MCP launcher, hides malformed JSON, and tightens config dir perms", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  if (process.platform !== "win32") {
    fs.chmodSync(env.UNIVERSITY_FETCH_CONFIG_DIR, 0o755);
  }

  const pwBrowsers = playwrightBrowsersPath();
  const installEnv = { ...env, PATH: `${binDir}:${env.PATH}`, PLAYWRIGHT_BROWSERS_PATH: pwBrowsers };

  // Malformed JSON canary must NOT appear in stdout/stderr
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  fs.writeFileSync(mapPath, "{ BAD_JSON_CANARY_12345");
  const badRes = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", binDir], {
    env: installEnv,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(badRes.status, 0);
  assert.ok(!badRes.stdout.includes("BAD_JSON_CANARY_12345"));
  assert.ok(!badRes.stderr.includes("BAD_JSON_CANARY_12345"));

  // Valid setup installs BOTH university-fetch and university-fetch-mcp and tightens dir to 0700
  fs.writeFileSync(mapPath, JSON.stringify({ version: 1, base_dir: tmp, courses: [] }));
  const okRes = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", binDir], {
    env: installEnv,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.ok(fs.lstatSync(path.join(binDir, "university-fetch")).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(binDir, "university-fetch-mcp")).isSymbolicLink());
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(env.UNIVERSITY_FETCH_CONFIG_DIR).mode & 0o777, 0o700);
  }
});

// P3R1-F21 (Low): Bare path flags rejected and remediation commands quote paths safely / preserve overrides
test("P3R1-F21: rejects bare path flags and single-quotes remediation paths with active overrides", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  for (const args of [
    ["doctor", "--profile-dir"],
    ["doctor", "--manifest"],
    ["doctor", "--browser-port"],
    ["init", "--yes", "--base-dir"],
    ["courses", "add", "--code", "--folder", "Algo"],
  ]) {
    const res = runCli(args, { env });
    assert.equal(res.status, 1, `expected failure for ${args.join(" ")}`);
    assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  }

  const oddDir = path.join(tmp, "dir$(id)'quote");
  const oddMapPath = path.join(tmp, "odd-map.json");
  fs.writeFileSync(
    oddMapPath,
    JSON.stringify({ version: 1, base_dir: oddDir, courses: [] })
  );
  const report = await runDoctor({
    ...makeDoctorDeps(tmp, env),
    backend: "keychain",
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend: "keychain", available: true },
      moodle: { configured: false, username: null, backend: "keychain", available: true },
    }),
    courseMapPath: oddMapPath,
    runtimeConfig: { version: 2, base_dir: oddDir, auth: { backend: "none" }, vpn: { mode: "disabled" } },
  });
  const baseCheck = report.checks.find((c) => c.id === "storage.base_dir");
  assert.ok(baseCheck.next_steps[0].includes("mkdir -p '"), "should POSIX single-quote paths");
  const authCheck = report.checks.find((c) => c.id === "auth.credentials");
  assert.ok(authCheck.next_steps[0].includes("--backend 'keychain'"), "should preserve explicit --backend override");
});
