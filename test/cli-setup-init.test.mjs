// Feature-based test suite: phase3-setup-cli.test.mjs + phase3-round1.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOWED_CONFIG_KEYS, runConfigPath, runConfigSet, runConfigShow, runConfigUnset } from "../src/cli/config-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import { runCoursesAdd, runCoursesInit } from "../src/cli/courses-cmd.mjs";
import { REPO_CONFIG_DIR, isRepoConfigPath, maskCommandArray, writeJsonAtomicPrivate } from "../src/cli/common.mjs";
import { loadCourseFolderConfig, validateCourseMapCourses } from "../src/core/config.mjs";
import { getAuthStatus } from "../src/core/keychain.mjs";
import { resolveBrowserProfileDir } from "../src/core/runtime-config.mjs";
import { normalizeProfileDir } from "../src/browser/context.mjs";

/* === former phase3-setup-cli.test.mjs === */
{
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

function makePassingDoctorDeps(tmpRoot, env, { baseDir, profileDir, manifestPath, courseMapPath, backend = "none" } = {}) {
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
      auth: { backend },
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

  // Unsafe NODE_DEBUG skips subprocesses (oci_vault makes the python probe applicable)
  let spawnCalled = false;
  const debugReport = await runDoctor({
    ...makePassingDoctorDeps(tmp, { ...env, NODE_DEBUG: "child_process" }, { backend: "oci_vault" }),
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
    ...makePassingDoctorDeps(tmp, { ...env, DEBUG: "pw:api" }, { backend: "oci_vault" }),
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
}

/* === former phase3-round1.test.mjs === */
{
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

// P3R1-F3 (High): Python probes stay safe on invalid interpreters without leaking stderr
test("P3R1-F3: doctor and install.sh handle invalid Python interpreters safely without leaking stderr", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDeps = makeDoctorDeps(tmp, env);
  const ociRuntimeConfig = {
    base_dir: path.join(tmp, "materials"),
    auth: { backend: "oci_vault" },
    vpn: { mode: "disabled" },
  };

  for (const badResult of [
    { status: 0, stdout: "", stderr: "STDERR_CANARY_TRUE" }, // /bin/true
    { status: 0, stdout: "UF_PY_OK 2.7.18\n", stderr: "STDERR_CANARY_PY2" }, // Python 2
    { status: 1, stdout: "UF_PY_OK 3.12.0\n", stderr: "STDERR_CANARY_FAIL" }, // non-zero exit
  ]) {
    const report = await runDoctor({
      ...baseDeps,
      runtimeConfig: ociRuntimeConfig,
      spawn: (cmd) => {
        if (cmd === "qpdf") return { status: 0, stdout: "qpdf 11\n", stderr: "" };
        if (cmd === "python3") return badResult;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    const pyCheck = report.checks.find((c) => c.id === "deps.python3");
    assert.equal(pyCheck.status, "warn");
    assert.match(pyCheck.message, /3\.8\+/);
    assert.match(pyCheck.message, /oci_vault/);
    assert.match(pyCheck.message, /fetch-items/);
    assert.match(pyCheck.message, /get-course-updates/);
    assert.ok(
      pyCheck.next_steps.some((step) => /Install Python 3\.8\+|config set python_bin/.test(step))
    );
    const text = JSON.stringify(report);
    assert.ok(!text.includes("STDERR_CANARY"), "doctor leaked raw stderr");
  }

  // install.sh probes Python only for oci_vault and warns (never [OK] Python).
  const fakeBin = path.join(tmp, "fake-bin");
  const badPy = writeFakeExec(fakeBin, "bad-py", "#!/bin/sh\necho INSTALL_STDERR_CANARY >&2\nexit 1\n");
  const resBad = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", path.join(tmp, "out-bin")], {
    env: {
      ...env,
      UNIVERSITY_FETCH_PYTHON: badPy,
      UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault",
    },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(resBad.status, 0, resBad.stderr);
  assert.match(resBad.stdout, /\[WARN\] Python[^\n]*3\.8\+/);
  assert.match(resBad.stdout, /oci_vault/);
  assert.match(resBad.stdout, /fetch-items/);
  assert.match(resBad.stdout, /get-course-updates/);
  assert.match(resBad.stdout, /UNIVERSITY_FETCH_PYTHON/);
  assert.ok(!resBad.stdout.includes("[OK] Python"));
  assert.ok(!resBad.stdout.includes("INSTALL_STDERR_CANARY") && !resBad.stderr.includes("INSTALL_STDERR_CANARY"));

  const fakeTrue = writeFakeExec(fakeBin, "fake-true", "#!/bin/sh\nexit 0\n");
  const resTrue = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", path.join(tmp, "out-bin")], {
    env: {
      ...env,
      UNIVERSITY_FETCH_PYTHON: fakeTrue,
      UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault",
    },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(resTrue.status, 0, resTrue.stderr);
  assert.match(resTrue.stdout, /\[WARN\] Python[^\n]*3\.8\+/);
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
}
