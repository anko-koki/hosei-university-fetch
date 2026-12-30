import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_CONFIG_KEYS,
  runConfigPath,
  runConfigSet,
  runConfigShow,
  runConfigUnset,
} from "../src/cli/config-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import { runCoursesAdd, runCoursesInit } from "../src/cli/courses-cmd.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function makeTempDir(prefix = "uf-phase3-") {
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

function writeFakeExec(dir, name) {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return filePath;
}

function makePassingDoctorDeps(tmpRoot, env, { baseDir, profileDir, manifestPath, courseMapPath } = {}) {
  const fakeChrome = writeFakeExec(path.join(tmpRoot, "bin"), "chrome");
  const resolvedBase = baseDir || path.join(tmpRoot, "materials");
  const resolvedProfile = profileDir || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile");
  const resolvedManifest = manifestPath || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const resolvedMap = courseMapPath || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");

  fs.mkdirSync(resolvedBase, { recursive: true });
  fs.mkdirSync(resolvedProfile, { recursive: true });
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"),
    JSON.stringify({
      version: 2,
      base_dir: resolvedBase,
      default_faculty_code: "AK",
      auth: { backend: "none" },
      vpn: { mode: "external" },
    })
  );
  fs.writeFileSync(
    resolvedMap,
    JSON.stringify({
      version: 1,
      base_dir: resolvedBase,
      courses: [{ canonical_code: "C0101", folder: "Sample", keys: ["webclass:C0101"] }],
    })
  );
  fs.writeFileSync(resolvedManifest, JSON.stringify({ version: 1, base_dir: resolvedBase, entries: {} }));

  return {
    env,
    platform: "linux",
    nodeVersion: "22.12.0",
    chromiumPath: fakeChrome,
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
      if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" };
      return { status: 1, stdout: "", stderr: "unexpected" };
    },
    probeMoodle: async () => true,
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend: "none", mode: "manual_browser_login" },
      moodle: { configured: false, username: null, backend: "none", mode: "manual_browser_login" },
    }),
    courseMapPath: resolvedMap,
    manifestPath: resolvedManifest,
    profileDir: resolvedProfile,
  };
}

test("config path returns all resolved path entries", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  const res = runConfigPath({ env });
  assert.equal(res.ok, true);
  assert.equal(res.paths.config_dir, env.UNIVERSITY_FETCH_CONFIG_DIR);
  assert.equal(res.paths.runtime_config.user, path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"));
  assert.ok(res.paths.runtime_config.repo.endsWith(path.join("config", "runtime.json")));
  assert.equal(res.paths.course_map.user, path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json"));
  assert.equal(res.paths.timetable.user, path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "timetable.json"));
  assert.equal(res.paths.course_sites.user, path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-sites.json"));
  assert.equal(res.paths.manifest, path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json"));
  assert.equal(res.paths.cache_dir, path.resolve(env.UNIVERSITY_FETCH_CACHE_DIR));
  assert.equal(res.paths.browser_profile, path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile"));
});

test("config set / show / unset validate allowlist, write atomically with 0600, and mask secrets", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");

  // Set representative keys across all allowlisted groups
  const setCases = [
    ["base_dir", path.join(tmp, "materials")],
    ["cache_dir", path.join(tmp, "cache")],
    ["default_faculty_code", "AK"],
    ["python_bin", "/usr/bin/python3"],
    ["browser.transport", "pipe"],
    ["browser.port", "19333"],
    ["browser.profile_dir", path.join(tmp, "profile")],
    ["vpn.mode", "disabled"],
    ["vpn.socket_path", "/tmp/test-vpn.sock"],
    ["vpn.idle_timeout_ms", "0"],
    ["auth.backend", "command"],
    ["auth.oci_vault_id", "ocid1.vault.oc1..example"],
    ["auth.oci_python", "/usr/bin/python3"],
    ["auth.credentials.webclass.username", "alice"],
    ["auth.credentials.moodle.username", "bob"],
    ["auth.credentials.webclass.secret_name", "wc-secret"],
    ["auth.credentials.moodle.secret_name", "md-secret"],
    ["auth.credentials.webclass.secret_ocid", "ocid1.vaultsecret.oc1..wc"],
    ["auth.credentials.moodle.secret_ocid", "ocid1.vaultsecret.oc1..md"],
    ["auth.credentials.webclass.vault_id", "ocid1.vault.oc1..wc"],
    ["auth.credentials.moodle.vault_id", "ocid1.vault.oc1..md"],
  ];
  assert.equal(setCases.length, ALLOWED_CONFIG_KEYS.length);

  for (const [key, val] of setCases) {
    const res = runConfigSet({ key, value: val, env });
    assert.equal(res.ok, true, `set ${key}`);
    assert.equal(res.path, runtimePath);
  }

  // Verify POSIX permissions on dir (0700) and file (0600)
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(env.UNIVERSITY_FETCH_CONFIG_DIR).mode & 0o777, 0o700);
    assert.equal(fs.statSync(runtimePath).mode & 0o777, 0o600);
  }

  // Inject sensitive raw command args and stray password field directly into user runtime.json
  const disk = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
  disk.auth.command = ["/opt/vault/op", "read", "op://Private/SuperSecretItem/password"];
  disk.auth.credentials.webclass.command = ["/usr/local/bin/my-pass-helper", "--token", "RAW_TOKEN_VALUE_123"];
  disk.auth.credentials.webclass.password = "SHOULD_NEVER_APPEAR";
  disk.api_key = "SHOULD_ALSO_NEVER_APPEAR";
  fs.writeFileSync(runtimePath, JSON.stringify(disk, null, 2));

  const shown = runConfigShow({ env, platform: "linux" });
  const serialized = JSON.stringify(shown);
  assert.equal(shown.ok, true);
  assert.equal(shown.effective.default_faculty_code, "AK");
  assert.equal(shown.effective.browser.transport, "pipe");
  assert.equal(shown.effective.browser.port, 19333);
  assert.equal(shown.effective.vpn.mode, "disabled");
  assert.equal(shown.effective.vpn.idle_timeout_ms, 0);
  assert.equal(shown.effective.auth.backend, "command");
  assert.equal(shown.effective.auth.credentials.webclass.username, "alice");
  assert.deepEqual(shown.effective.auth.command, ["op", "<2 arg(s) redacted>"]);
  assert.deepEqual(shown.effective.auth.credentials.webclass.command, ["my-pass-helper", "<2 arg(s) redacted>"]);
  assert.ok(!serialized.includes("SuperSecretItem"));
  assert.ok(!serialized.includes("RAW_TOKEN_VALUE_123"));
  assert.ok(!serialized.includes("SHOULD_NEVER_APPEAR"));
  assert.ok(!serialized.includes("SHOULD_ALSO_NEVER_APPEAR"));

  // Restore clean runtime.json (without injected password/api_key) before testing config unset
  delete disk.auth.credentials.webclass.password;
  delete disk.api_key;
  fs.writeFileSync(runtimePath, JSON.stringify(disk, null, 2));

  // Unset a nested key and verify clean removal
  const unsetRes = runConfigUnset({ key: "auth.credentials.moodle.vault_id", env });
  assert.equal(unsetRes.ok, true);
  assert.equal(unsetRes.changed, true);
  const afterUnset = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
  assert.equal(afterUnset.auth.credentials.moodle.vault_id, undefined);
  assert.equal(afterUnset.auth.credentials.moodle.username, "bob");

  // Reject invalid keys, password keys, invalid values, control chars, and repo config/ target
  for (const [badKey, badVal] of [
    ["unknown.key", "x"],
    ["auth.password", "hunter2"],
    ["auth.credentials.webclass.password", "hunter2"],
    ["auth.token", "tok123"],
    ["default_faculty_code", "NOT_A_FACULTY"],
    ["browser.transport", "websocket"],
    ["browser.port", "70000"],
    ["browser.port", "abc"],
    ["vpn.mode", "magic"],
    ["vpn.idle_timeout_ms", "-1"],
    ["auth.backend", "plaintext"],
    ["base_dir", "/tmp/bad\0path"],
    ["python_bin", "python3\n"],
  ]) {
    assert.throws(
      () => runConfigSet({ key: badKey, value: badVal, env }),
      (err) => err.code === "INVALID_ARGUMENT" && !err.message.includes("hunter2") && !err.message.includes("tok123"),
      `should reject ${badKey}=${JSON.stringify(badVal)}`
    );
  }

  assert.throws(
    () => runConfigSet({
      key: "base_dir",
      value: "/tmp/x",
      env: { ...env, UNIVERSITY_FETCH_RUNTIME_CONFIG: path.join(REPO_ROOT, "config", "runtime.json") },
    }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  // Corrupt existing runtime.json must NOT be clobbered
  fs.writeFileSync(runtimePath, "{corrupt json");
  assert.throws(
    () => runConfigSet({ key: "base_dir", value: "/tmp/ok", env }),
    (err) => err.code === "RUNTIME_CONFIG_INVALID"
  );
  assert.equal(fs.readFileSync(runtimePath, "utf8"), "{corrupt json");
});

test("doctor reports ok when all checks pass and skips subprocesses on unsafe debug env", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  const okReport = await runDoctor(makePassingDoctorDeps(tmp, env));
  assert.equal(okReport.ok, true);
  assert.equal(okReport.status, "ok");
  assert.equal(okReport.summary.error, 0);
  assert.equal(okReport.summary.warn, 0);
  assert.deepEqual(okReport.next_steps, []);

  // Unsafe NODE_DEBUG skips subprocesses
  let spawnCalled = false;
  const debugReport = await runDoctor({
    ...makePassingDoctorDeps(tmp, { ...env, NODE_DEBUG: "child_process" }),
    spawn: () => {
      spawnCalled = true;
      return { status: 0, stdout: "ok", stderr: "" };
    },
  });
  assert.equal(debugReport.ok, false);
  assert.equal(debugReport.status, "error");
  assert.equal(spawnCalled, false);
  const envCheck = debugReport.checks.find((c) => c.id === "env.debug_safety");
  assert.equal(envCheck.status, "error");
  assert.ok(envCheck.next_steps.length >= 1);
  assert.equal(debugReport.checks.find((c) => c.id === "deps.qpdf").status, "skipped");
  assert.equal(debugReport.checks.find((c) => c.id === "deps.python3").status, "skipped");

  // Unsafe DEBUG=pw:* also blocks
  const pwDebugReport = await runDoctor({
    ...makePassingDoctorDeps(tmp, { ...env, DEBUG: "pw:api" }),
    spawn: () => {
      spawnCalled = true;
      return { status: 0, stdout: "ok", stderr: "" };
    },
  });
  assert.equal(pwDebugReport.ok, false);
  assert.equal(spawnCalled, false);
});

test("doctor reports actionable OS hints, pending journal warning, auth states, and VPN modes", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDeps = makePassingDoctorDeps(tmp, env);

  // macOS missing qpdf hint & old node & missing chromium
  const macReport = await runDoctor({
    ...baseDeps,
    platform: "darwin",
    nodeVersion: "20.11.0",
    chromiumPath: path.join(tmp, "missing-chrome"),
    spawn: (cmd) => (cmd === "qpdf" ? { status: 1, error: new Error("ENOENT") } : { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" }),
  });
  assert.equal(macReport.ok, false);
  assert.match(macReport.checks.find((c) => c.id === "deps.qpdf").next_steps[0], /brew install qpdf/);
  assert.equal(macReport.checks.find((c) => c.id === "deps.node").status, "error");
  assert.match(macReport.checks.find((c) => c.id === "deps.chromium").next_steps[0], /playwright install chromium/);

  // Linux missing qpdf hint + .pending journal + secret_service unavailable + vpn disabled (no probe)
  const pendingDir = `${baseDeps.manifestPath}.pending`;
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.writeFileSync(
    path.join(pendingDir, "transaction.json"),
    JSON.stringify({ root: path.join(tmp, "materials"), updated_at: new Date().toISOString(), files: [], entries: {} })
  );
  let moodleProbed = false;
  const linuxReport = await runDoctor({
    ...baseDeps,
    platform: "linux",
    vpnMode: "disabled",
    backend: "secret_service",
    spawn: (cmd) => (cmd === "qpdf" ? { status: 1, error: new Error("ENOENT") } : { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" }),
    probeMoodle: async () => {
      moodleProbed = true;
      return true;
    },
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend: "secret_service", available: false, reason: "service_unavailable" },
      moodle: { configured: false, username: null, backend: "secret_service", available: false, reason: "service_unavailable" },
    }),
  });
  assert.equal(moodleProbed, false);
  assert.match(linuxReport.checks.find((c) => c.id === "deps.qpdf").next_steps[0], /apt install qpdf/);
  assert.equal(linuxReport.checks.find((c) => c.id === "storage.manifest").status, "warn");
  assert.equal(linuxReport.checks.find((c) => c.id === "storage.manifest").details.pending_exists, true);
  assert.equal(linuxReport.checks.find((c) => c.id === "auth.credentials").status, "warn");
  assert.match(linuxReport.checks.find((c) => c.id === "auth.credentials").message, /WSL2|headless/i);
  assert.equal(linuxReport.checks.find((c) => c.id === "vpn.moodle_reachability").status, "skipped");
  fs.rmSync(pendingDir, { recursive: true, force: true });

  // Ambiguous secret_service -> error
  const ambigReport = await runDoctor({
    ...baseDeps,
    backend: "secret_service",
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend: "secret_service", available: true, ambiguous: true },
      moodle: { configured: true, username: "bob", backend: "secret_service", available: true },
    }),
  });
  assert.equal(ambigReport.ok, false);
  assert.equal(ambigReport.checks.find((c) => c.id === "auth.credentials").status, "error");
  assert.match(ambigReport.checks.find((c) => c.id === "auth.credentials").next_steps[0], /auth-clear/);

  // VPN helper mode check
  const helperReport = await runDoctor({
    ...baseDeps,
    vpnMode: "helper",
    probeMoodle: async () => false,
    checkHelper: async () => ({
      running: false,
      state: "disconnected",
      supportsOwnedStop: false,
      recentLogs: ["SECRET_LOG_MUST_NOT_APPEAR"],
    }),
  });
  assert.equal(helperReport.ok, true); // warn only -> exit 0
  assert.equal(helperReport.status, "warn");
  assert.equal(helperReport.checks.find((c) => c.id === "vpn.helper").status, "warn");
  assert.ok(!JSON.stringify(helperReport).includes("SECRET_LOG_MUST_NOT_APPEAR"));
});

test("init enforces TTY_REQUIRED without --yes, supports --yes, and runs interactive wizard", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  // 1. Non-TTY without --yes
  const nonTty = await runInit({ env, platform: "linux", isTTY: false });
  assert.equal(nonTty.ok, false);
  assert.equal(nonTty.interactive_required, true);
  assert.equal(nonTty.error.code, "TTY_REQUIRED");
  assert.ok(Array.isArray(nonTty.required_options) && nonTty.required_options.length > 0);
  assert.ok(nonTty.next_steps.some((s) => s.includes("university-fetch login")));

  // 2. Non-TTY with --yes writes runtime.json without creating shadowing course-folders.json
  const destDir = path.join(tmp, "docs");
  const yesRes = await runInit({
    env,
    platform: "linux",
    isTTY: false,
    yes: true,
    facultyCode: "AK",
    baseDir: destDir,
    backend: "none",
    vpnMode: "external",
  });
  assert.equal(yesRes.ok, true);
  assert.equal(yesRes.mode, "non_interactive");
  assert.equal(yesRes.course_map_updated, false);
  assert.equal(fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")), false);
  assert.equal(yesRes.mcp_config.mcpServers["university-fetch"].env.UNIVERSITY_FETCH_BROWSER_TRANSPORT, "pipe");
  assert.ok(yesRes.next_steps.some((s) => s.includes("login")));
  const saved = JSON.parse(fs.readFileSync(yesRes.config_path, "utf8"));
  assert.equal(saved.default_faculty_code, "AK");
  assert.equal(saved.base_dir, destDir);
  assert.equal(saved.auth.backend, "none");
  assert.equal(saved.vpn.mode, "external");

  // 3. Interactive wizard preserves existing user courses while syncing base_dir
  const userMapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  fs.writeFileSync(
    userMapPath,
    JSON.stringify({
      version: 1,
      base_dir: path.join(tmp, "old"),
      courses: [{ canonical_code: "C0101", folder: "KeepMe", keys: ["webclass:C0101"] }],
    })
  );
  const interactiveBase = path.join(tmp, "new-docs");
  const answers = ["デザイン工学部", interactiveBase, "y", "secret_service", "helper"];
  let idx = 0;
  const stderrChunks = [];
  const intRes = await runInit({
    env,
    platform: "linux",
    isTTY: true,
    stderr: { write: (s) => stderrChunks.push(String(s)) },
    promptFn: async () => answers[idx++] ?? "",
    doctorFn: async () => ({
      summary: { ok: 4, warn: 0, error: 0, skipped: 0 },
      checks: [{ id: "deps.node", category: "dependencies", status: "ok", message: "Node OK" }],
    }),
  });
  assert.equal(intRes.ok, true);
  assert.equal(intRes.mode, "interactive");
  assert.equal(intRes.base_dir_created, true);
  assert.equal(fs.existsSync(interactiveBase), true);
  assert.equal(intRes.course_map_updated, true);
  assert.equal(intRes.runtime.default_faculty_code, "AN");
  assert.equal(intRes.runtime.auth_backend, "secret_service");
  assert.equal(intRes.runtime.vpn_mode, "helper");

  const updatedMap = JSON.parse(fs.readFileSync(userMapPath, "utf8"));
  assert.equal(updatedMap.base_dir, interactiveBase);
  assert.equal(updatedMap.courses.length, 1);
  assert.equal(updatedMap.courses[0].folder, "KeepMe");
});

test("courses init and courses add enforce TTY guard, sanitize folders, and merge safely", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const standaloneMapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");

  // 1. courses init non-TTY -> TTY_REQUIRED
  const nonTty = await runCoursesInit({ env, isTTY: false });
  assert.equal(nonTty.ok, false);
  assert.equal(nonTty.interactive_required, true);
  assert.equal(nonTty.error.code, "TTY_REQUIRED");
  assert.ok(nonTty.prerequisites.some((p) => p.includes("university-fetch login")));
  assert.ok(nonTty.next_steps.some((s) => s.includes("courses add")));

  // 2. courses add non-interactive add + update (explicit map keeps this fixture standalone)
  const added1 = await runCoursesAdd({
    env,
    isTTY: false,
    code: "C0101",
    folder: "Algorithms",
    webclassCode: "C0101",
    moodleId: "8202",
    alias: "アルゴリズム, アルゴ",
    baseDir: path.join(tmp, "materials"),
    courseMapPath: standaloneMapPath,
  });
  assert.equal(added1.ok, true);
  assert.equal(added1.action, "added");
  assert.equal(added1.total_courses, 1);
  assert.deepEqual(added1.course.keys, ["webclass:C0101", "moodle:8202"]);

  const added2 = await runCoursesAdd({
    env,
    isTTY: false,
    code: "C0102",
    folder: "Logic",
    courseMapPath: standaloneMapPath,
  });
  assert.equal(added2.action, "added");
  assert.equal(added2.total_courses, 2);

  const updated1 = await runCoursesAdd({
    env,
    isTTY: false,
    code: "C0101",
    folder: "AlgorithmsRenamed",
    alias: "Algo",
    courseMapPath: standaloneMapPath,
  });
  assert.equal(updated1.action, "updated");
  assert.equal(updated1.total_courses, 2);
  assert.equal(updated1.course.folder, "AlgorithmsRenamed");
  assert.ok(updated1.course.keys.includes("moodle:8202"));
  assert.ok(updated1.course.names.includes("Algo"));
  assert.ok(updated1.course.names.includes("アルゴリズム"));

  // Reject traversal, control chars, bad moodle-id, and repo config/ target
  for (const bad of ["../escape", "a/b", "a\\b", ".", "..", "bad\0name"]) {
    await assert.rejects(
      () => runCoursesAdd({ env, isTTY: false, code: "J9999", folder: bad }),
      (err) => err.code === "INVALID_ARGUMENT"
    );
  }
  await assert.rejects(
    () => runCoursesAdd({ env, isTTY: false, code: "J9999", folder: "Ok", moodleId: "not-a-number" }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  await assert.rejects(
    () => runCoursesAdd({
      env,
      isTTY: false,
      code: "J9999",
      folder: "Ok",
      courseMapPath: path.join(REPO_ROOT, "config", "course-folders.json"),
    }),
    (err) => err.code === "INVALID_ARGUMENT"
  );

  // 3. courses init interactive TTY with SESSION_REQUIRED
  const sessionErr = Object.assign(new Error("no session"), {
    code: "SESSION_REQUIRED",
    details: { source: "webclass" },
  });
  const sessRes = await runCoursesInit({
    env,
    isTTY: true,
    listCoursesFn: async () => {
      throw sessionErr;
    },
  });
  assert.equal(sessRes.ok, false);
  assert.equal(sessRes.error.code, "SESSION_REQUIRED");
  assert.ok(sessRes.next_steps.some((s) => s.includes("login")));

  // 4. courses init interactive TTY merges selected courses and skips declined ones
  const answers = ["y", "DataStructs", "n", "y", ""];
  let idx = 0;
  const initRes = await runCoursesInit({
    env,
    isTTY: true,
    courseMapPath: standaloneMapPath,
    stderr: { write: () => {} },
    promptFn: async () => answers[idx++] ?? "",
    listCoursesFn: async () => ({
      courses: [
        { source: "webclass", course_code: "J1001", course_name: "Data/Structures" },
        { source: "moodle", course_code: "99", course_name: "SkipMe" },
        { source: "moodle", course_code: "100", course_name: "Keep/Clean" },
        { source: "moodle", course_code: "100", course_name: "Keep/Clean" }, // duplicate
      ],
      warnings: [],
    }),
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.added, 2);
  assert.equal(initRes.updated, 0);
  assert.equal(initRes.skipped, 2); // 1 declined + 1 duplicate
  assert.equal(initRes.total_courses, 4); // preserved previous 2 courses!
  const finalMap = JSON.parse(fs.readFileSync(initRes.path, "utf8"));
  assert.ok(finalMap.courses.some((c) => c.folder === "Keep_Clean"));
  assert.ok(finalMap.courses.some((c) => c.folder === "Logic"));
});

test("CLI integration: help, config round-trip, init, courses, and scripts/install.sh", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  // --help onboarding guidance
  const helpRes = runCli(["--help"], { env });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /university-fetch init/);
  assert.match(helpRes.stdout, /university-fetch doctor/);
  assert.match(helpRes.stdout, /university-fetch config/);
  assert.match(helpRes.stdout, /university-fetch courses/);
  assert.match(helpRes.stdout, /UNIVERSITY_FETCH_BROWSER_TRANSPORT=pipe/);

  // config set / show / path / unset via CLI
  assert.equal(runCli(["config", "set", "default_faculty_code", "AP"], { env }).status, 0);
  assert.equal(runCli(["config", "set", "browser.transport", "pipe"], { env }).status, 0);
  const showRes = runCli(["config", "show"], { env });
  assert.equal(showRes.status, 0);
  const showJson = JSON.parse(showRes.stdout);
  assert.equal(showJson.effective.default_faculty_code, "AP");
  assert.equal(showJson.effective.browser.transport, "pipe");
  assert.equal(showJson.effective.auth.backend, process.platform === "darwin" ? "keychain" : "none");

  const pathRes = runCli(["config", "path"], { env });
  assert.equal(pathRes.status, 0);
  assert.equal(JSON.parse(pathRes.stdout).paths.config_dir, env.UNIVERSITY_FETCH_CONFIG_DIR);

  // password rejected via CLI without leaking password
  const badPwd = runCli(["config", "set", "auth.password", "SECRET_XYZ_999"], { env });
  assert.equal(badPwd.status, 1);
  assert.ok(!badPwd.stdout.includes("SECRET_XYZ_999"));
  assert.equal(JSON.parse(badPwd.stdout).error.code, "INVALID_ARGUMENT");

  assert.equal(runCli(["config", "unset", "default_faculty_code"], { env }).status, 0);

  // init non-TTY without --yes -> exit 1 TTY_REQUIRED
  const initFail = runCli(["init"], { env });
  assert.equal(initFail.status, 1);
  assert.equal(JSON.parse(initFail.stdout).error.code, "TTY_REQUIRED");

  // init --yes -> exit 0 with mcp_config
  const initOk = runCli(["init", "--yes", "--faculty-code", "AK", "--backend", "none", "--vpn-mode", "disabled"], { env });
  assert.equal(initOk.status, 0);
  const initJson = JSON.parse(initOk.stdout);
  assert.equal(initJson.ok, true);
  assert.equal(initJson.mcp_config.mcpServers["university-fetch"].env.UNIVERSITY_FETCH_BROWSER_TRANSPORT, "pipe");

  // courses init non-TTY -> exit 1 TTY_REQUIRED
  const coursesInitFail = runCli(["courses", "init"], { env });
  assert.equal(coursesInitFail.status, 1);
  assert.equal(JSON.parse(coursesInitFail.stdout).error.code, "TTY_REQUIRED");

  // courses add succeeds and rejects invalid subcommand flag
  const coursesAddOk = runCli(["courses", "add", "--code", "S0001", "--folder", "Algo"], { env });
  assert.equal(coursesAddOk.status, 0);
  assert.equal(JSON.parse(coursesAddOk.stdout).action, "added");

  const coursesAddBadFlag = runCli(["courses", "add", "--code", "S0001", "--folder", "Algo", "--headed"], { env });
  assert.equal(coursesAddBadFlag.status, 1);
  assert.equal(JSON.parse(coursesAddBadFlag.stdout).error.code, "INVALID_ARGUMENT");

  // doctor via CLI with vpn disabled (no network needed)
  const docRes = runCli(["doctor", "--vpn-mode", "disabled", "--backend", "none"], { env });
  const docJson = JSON.parse(docRes.stdout);
  assert.ok(["ok", "warn", "error"].includes(docJson.status));
  assert.equal(docRes.status, docJson.summary.error === 0 ? 0 : 1);

  // scripts/install.sh syntax and --help
  const syntaxRes = spawnSync("bash", ["-n", INSTALL_SCRIPT], { encoding: "utf8" });
  assert.equal(syntaxRes.status, 0, syntaxRes.stderr);
  const installHelp = spawnSync("bash", [INSTALL_SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(installHelp.status, 0);
  assert.match(installHelp.stdout, /--bin-dir/);
  assert.match(installHelp.stdout, /Linux default/);
});
