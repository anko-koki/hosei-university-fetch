// Feature-based test suite: phase3-round2.test.mjs + phase3-round3.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REPO_CONFIG_DIR, REPO_ROOT_DIR, canonicalizePathForCheck, isRepoConfigPath, maskCommandArray, withFileLockSync, assertPersistentBaseDirMatchesLedger, shellSingleQuote } from "../src/cli/common.mjs";
import { loadEditableUserRuntime, runConfigSet, runConfigShow } from "../src/cli/config-cmd.mjs";
import { runCoursesAdd, runCoursesInit } from "../src/cli/courses-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import { assertPendingJournalBaseDirMatches, validateCourseMapCourses, REPO_COURSE_MAP_PATH, assertUniqueCourseMap, validatePendingJournalStructure } from "../src/core/config.mjs";
import { getAuthStatus } from "../src/core/keychain.mjs";
import { assertNoPasswordLikeKeys, resolveBrowserProfileDir, resolveBrowserConfig } from "../src/core/runtime-config.mjs";
import { readWebClassRoster, supplementConfiguredCourses } from "../src/layers/syllabus.mjs";
import { resolveHoppiiCacheScope } from "../src/sources/hoppii.mjs";
import { loadLedger } from "../src/core/ledger.mjs";
import { resolveMoodleCourseIdFromConfig } from "../src/sources/moodle.mjs";

/* === former phase3-round2.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");
const README_PATH = path.join(REPO_ROOT, "README.md");

function makeTempDir(prefix = "uf-p3r2-") {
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

// P3R2-F1 (High): Ownership-verifiable lock prevents recursive deletion of unrelated data
test("P3R2-F1: withFileLockSync refuses to delete foreign locks and verifies owner token on release", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const target = path.join(tmp, "runtime.json");
  const lockDir = `${target}.lock`;

  // 1. Foreign directory containing user data must never be deleted (even if old)
  fs.mkdirSync(lockDir, { recursive: true });
  const keepFile = path.join(lockDir, "important.txt");
  fs.writeFileSync(keepFile, "DO_NOT_DELETE");
  const oldTime = new Date(Date.now() - 120_000);
  fs.utimesSync(lockDir, oldTime, oldTime);

  assert.throws(
    () => withFileLockSync(target, () => "nope", { timeoutMs: 50, staleMs: 1000 }),
    (err) => err.code === "CONFIG_LOCKED"
  );
  assert.equal(fs.readFileSync(keepFile, "utf8"), "DO_NOT_DELETE");
  fs.unlinkSync(keepFile);
  fs.rmdirSync(lockDir);

  // 2. Foreign file at lock path must fail with CONFIG_LOCKED and remain intact
  fs.writeFileSync(lockDir, "foreign-lock-file");
  assert.throws(
    () => withFileLockSync(target, () => "nope", { timeoutMs: 50, staleMs: 1000 }),
    (err) => err.code === "CONFIG_LOCKED"
  );
  assert.equal(fs.readFileSync(lockDir, "utf8"), "foreign-lock-file");
  fs.unlinkSync(lockDir);

  // 3. Stale owned lock (valid magic, dead PID, older than staleMs, only owner.json) IS recovered
  const deadPid = 999999999;
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(
    path.join(lockDir, "owner.json"),
    JSON.stringify({
      magic: "university-fetch-cli-lock-v1",
      token: "stale-token",
      pid: deadPid,
      created_at: Date.now() - 60_000,
    })
  );
  const recovered = withFileLockSync(target, () => "ok", { timeoutMs: 200, staleMs: 1000 });
  assert.equal(recovered, "ok");
  assert.equal(fs.existsSync(lockDir), false);

  // 4. Stale owned lock with unexpected extra file is NOT deleted
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(
    path.join(lockDir, "owner.json"),
    JSON.stringify({
      magic: "university-fetch-cli-lock-v1",
      token: "stale-token-2",
      pid: deadPid,
      created_at: Date.now() - 60_000,
    })
  );
  fs.writeFileSync(keepFile, "KEEP_ME");
  assert.throws(
    () => withFileLockSync(target, () => "nope", { timeoutMs: 50, staleMs: 1000 }),
    (err) => err.code === "CONFIG_LOCKED"
  );
  assert.equal(fs.readFileSync(keepFile, "utf8"), "KEEP_ME");
  fs.unlinkSync(keepFile);
  fs.unlinkSync(path.join(lockDir, "owner.json"));
  fs.rmdirSync(lockDir);

  // 5. Token mismatch during release preserves replacement owner's lock
  withFileLockSync(target, () => {
    const ownerPath = path.join(lockDir, "owner.json");
    const owner = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
    assert.equal(owner.magic, "university-fetch-cli-lock-v1");
    assert.equal(owner.pid, process.pid);
    fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, token: "replacement-owner-token" }));
  });
  assert.equal(fs.existsSync(lockDir), true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")).token,
    "replacement-owner-token"
  );
});

// P3R2-F2 (High): Nested symlink resolution preserves OS traversal semantics
test("P3R2-F2: isRepoConfigPath resolves nested symlinks step-by-step before applying ..", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Real filesystem test: /tmp/.../mock/src -> <repo>/src and /tmp/.../mock/repo-config -> /tmp/.../mock/src/../config
  const mockDir = path.join(tmp, "mock");
  fs.mkdirSync(mockDir, { recursive: true });
  const srcLink = path.join(mockDir, "src");
  fs.symlinkSync(path.join(REPO_ROOT_DIR, "src"), srcLink);
  const repoConfigLink = path.join(mockDir, "repo-config");
  // Use string concatenation so the literal symlink target preserves "../" across the symlink.
  fs.symlinkSync(`${srcLink}/../config`, repoConfigLink);

  const missingViaNested = path.join(repoConfigLink, "missing.json");
  assert.equal(canonicalizePathForCheck(missingViaNested), path.join(REPO_CONFIG_DIR, "missing.json"));
  assert.equal(isRepoConfigPath(missingViaNested), true);

  // Mock fsImpl test matching exact /mock/repo-config/missing.json scenario
  const symlinks = new Map([
    ["/mock/repo-config", "/mock/src/../config"],
    ["/mock/src", path.join(REPO_ROOT_DIR, "src")],
  ]);
  const mockFs = {
    lstatSync(p) {
      if (symlinks.has(p)) return { isSymbolicLink: () => true };
      if (p.endsWith("missing.json")) {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      return { isSymbolicLink: () => false };
    },
    readlinkSync(p) {
      if (!symlinks.has(p)) {
        const err = new Error("EINVAL");
        err.code = "EINVAL";
        throw err;
      }
      return symlinks.get(p);
    },
  };
  assert.equal(
    isRepoConfigPath("/mock/repo-config/missing.json", { fsImpl: mockFs }),
    true
  );

  // Fail closed on symlink loop (ELOOP)
  const loopFs = {
    lstatSync() {
      return { isSymbolicLink: () => true };
    },
    readlinkSync(p) {
      return p;
    },
  };
  assert.equal(isRepoConfigPath("/mock/loop", { fsImpl: loopFs }), true);
});

// P3R2-F3 (High): config show sanitizes effective/paths/user_overrides and tightens maskCommandArray
test("P3R2-F3: config show scrubs query tokens across all sections and masks URI schemes in command[0]", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });

  assert.deepEqual(maskCommandArray(["op://vault/item/CANARY_URI"]), ["[redacted]"]);
  assert.deepEqual(maskCommandArray(["op://vault/item/CANARY_URI", "arg"]), ["[redacted]", "<1 arg(s) redacted>"]);
  assert.deepEqual(maskCommandArray(["/usr/bin/op?token=CANARY_Q"]), ["[redacted]"]);
  assert.deepEqual(maskCommandArray(["/usr/bin/op=CANARY_EQ"]), ["[redacted]"]);
  assert.deepEqual(maskCommandArray(["/usr/bin/op", "read"]), ["op", "<1 arg(s) redacted>"]);

  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"),
    JSON.stringify({
      version: 2,
      base_dir: path.join(tmp, "docs?token=CANARY_BASE"),
      python_bin: "/usr/bin/python3?token=CANARY_PY",
      vpn: {
        mode: "helper",
        socket_path: "/tmp/uf.sock?token=CANARY_SOCK",
      },
      browser: {
        profile_dir: path.join(tmp, "profile?token=CANARY_PROF"),
      },
      auth: {
        backend: "command",
        command: ["op://vault/item/CANARY_OP_URI", "secret"],
        credentials: {
          webclass: { username: "alice" },
        },
      },
    })
  );

  const envWithCanary = {
    ...env,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(tmp, "cache?token=CANARY_CACHE"),
  };
  const res = runCli(["config", "show"], { env: envWithCanary });
  assert.equal(res.status, 0, res.stderr);
  for (const canary of [
    "CANARY_URI",
    "CANARY_BASE",
    "CANARY_PY",
    "CANARY_SOCK",
    "CANARY_PROF",
    "CANARY_OP_URI",
    "CANARY_CACHE",
  ]) {
    assert.ok(!res.stdout.includes(canary), `config show leaked ${canary}`);
  }
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.effective.auth.backend, "command");
  assert.equal(parsed.effective.auth.credentials.webclass.username, "alice");
  assert.deepEqual(parsed.effective.auth.command, ["[redacted]", "<1 arg(s) redacted>"]);
});

// P3R2-F4 (High): Runtime migration deep-merges legacy OCI credentials
test("P3R2-F4: loadEditableUserRuntime and config set preserve legacy OCI credentials during migration", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const rtPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");

  fs.writeFileSync(
    rtPath,
    JSON.stringify({
      version: 1,
      credential_backend: "oci_vault",
      oci_vault_id: "ocid1.vault.oc1..example",
      credentials: {
        webclass: {
          username: "wc-old",
          secret_ocid: "ocid1.vaultsecret.wc",
          vault_id: "ocid1.vault.wc",
        },
        moodle: {
          username: "md-old",
          secret_name: "moodle-secret-name",
        },
      },
      auth: {
        credentials: {
          webclass: {
            username: "wc-new",
          },
        },
      },
    })
  );

  const loaded = loadEditableUserRuntime(rtPath);
  assert.equal(loaded.auth.backend, "oci_vault");
  assert.equal(loaded.auth.credentials.webclass.username, "wc-new");
  assert.equal(loaded.auth.credentials.webclass.secret_ocid, "ocid1.vaultsecret.wc");
  assert.equal(loaded.auth.credentials.webclass.vault_id, "ocid1.vault.wc");
  assert.equal(loaded.auth.credentials.moodle.username, "md-old");
  assert.equal(loaded.auth.credentials.moodle.secret_name, "moodle-secret-name");

  // Also persists cleanly through config set
  const setRes = runConfigSet({ key: "browser.port", value: "19333", env });
  assert.equal(setRes.ok, true);
  const saved = JSON.parse(fs.readFileSync(rtPath, "utf8"));
  assert.equal(saved.auth.credentials.webclass.secret_ocid, "ocid1.vaultsecret.wc");
  assert.equal(saved.auth.credentials.moodle.secret_name, "moodle-secret-name");
  assert.equal(saved.browser.port, 19333);

  // Targeted repair on an otherwise invalid runtime.json ALSO preserves legacy OCI credentials
  fs.writeFileSync(
    rtPath,
    JSON.stringify({
      version: 1,
      vpn: { mode: "invalid-mode" },
      credential_backend: "oci_vault",
      credentials: {
        webclass: { username: "wc-old", secret_ocid: "ocid1.vaultsecret.repair" },
        moodle: { username: "md-old", secret_name: "md-repair" },
      },
      auth: {
        credentials: {
          webclass: { username: "wc-override" },
        },
      },
    })
  );
  const repaired = runConfigSet({ key: "vpn.mode", value: "external", env });
  assert.equal(repaired.ok, true);
  const repairedSaved = JSON.parse(fs.readFileSync(rtPath, "utf8"));
  assert.equal(repairedSaved.vpn.mode, "external");
  assert.equal(repairedSaved.auth.credentials.webclass.username, "wc-override");
  assert.equal(repairedSaved.auth.credentials.webclass.secret_ocid, "ocid1.vaultsecret.repair");
  assert.equal(repairedSaved.auth.credentials.moodle.secret_name, "md-repair");
});

// P3R2-F5 (High): init does not persist transient UNIVERSITY_FETCH_BASE_DIR and always validates ledger/.pending
test("P3R2-F5: init ignores transient env base_dir and rejects pending-only mismatch or corrupt manifest", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const transientDir = path.join(tmp, "transient-env-dir");
  const pendingRoot = path.join(tmp, "pending-root");
  fs.mkdirSync(transientDir, { recursive: true });
  fs.mkdirSync(pendingRoot, { recursive: true });
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });

  // 1. Transient env.UNIVERSITY_FETCH_BASE_DIR must NOT be persisted into runtime.json
  const initRes = await runInit({
    env: { ...env, UNIVERSITY_FETCH_BASE_DIR: transientDir },
    platform: "linux",
    isTTY: false,
    yes: true,
    facultyCode: "AK",
  });
  assert.equal(initRes.ok, true);
  assert.notEqual(initRes.runtime.base_dir, transientDir);

  // 2. Pending-only journal (no manifest.json!) mismatch must fail with BASE_DIR_MISMATCH
  const manifestPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const pendingDir = `${manifestPath}.pending`;
  fs.mkdirSync(pendingDir, { recursive: true });
  fs.writeFileSync(
    path.join(pendingDir, "transaction.json"),
    JSON.stringify({ root: pendingRoot, updated_at: new Date().toISOString(), entries: {}, files: [] })
  );
  await assert.rejects(
    () => runInit({ env, platform: "linux", isTTY: false, yes: true, baseDir: transientDir }),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );
  fs.rmSync(pendingDir, { recursive: true, force: true });

  // 3. Corrupt manifest.json must fail closed with LEDGER_READ_ERROR
  fs.writeFileSync(manifestPath, "{corrupt");
  await assert.rejects(
    () => runInit({ env, platform: "linux", isTTY: false, yes: true, baseDir: pendingRoot }),
    (err) => err.code === "LEDGER_READ_ERROR"
  );
});

// P3R2-F6 (High): Course normalization consistency across lookup, upsert, and grouping
test("P3R2-F6: courses lookup/upsert/grouping normalize keys identically via codeKey", async (t) => {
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
        { canonical_code: "J0001", folder: "FolderOne", keys: [" moodle:8202 "] },
        { canonical_code: "J0002", folder: "FolderTwo", keys: ["moodle:38"] },
      ],
    })
  );

  // Adding with canonicalized "moodle:8202" MUST match " moodle:8202 " instead of creating duplicate
  const added = await runCoursesAdd({
    env,
    isTTY: false,
    code: "J0001",
    folder: "FolderOneUpdated",
    moodleId: "8202",
  });
  assert.equal(added.action, "updated");
  assert.equal(added.total_courses, 2);

  // Updating J0002 to also claim moodle:8202 must detect cross-row conflict with " moodle:8202 "
  await assert.rejects(
    () => runCoursesAdd({
      env,
      isTTY: false,
      code: "J0002",
      folder: "FolderTwo",
      moodleId: "8202",
    }),
    (err) => err.code === "COURSE_MAP_CONFLICT"
  );

  // Interactive courses init also matches " moodle:8202 " identically and preserves canonical/folder
  const prompts = [];
  const initRes = await runCoursesInit({
    env,
    isTTY: true,
    stderr: { write: () => {} },
    promptFn: async (q) => {
      prompts.push(q);
      return "";
    },
    listCoursesFn: async () => ({
      courses: [{ source: "moodle", course_code: "8202", course_name: "Moodle 8202" }],
      warnings: [],
    }),
  });
  assert.equal(initRes.ok, true);
  assert.ok(prompts.some((q) => q.includes("[FolderOneUpdated]")));
});

// P3R2-F7 (High): Profile isolation across syllabus and hoppii cache scoping
test("P3R2-F7: readWebClassRoster and resolveHoppiiCacheScope isolate distinct runtimeConfig.browser.profile_dir", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const cacheDir = path.join(tmp, "cache");
  const profileA = path.join(tmp, "profile-a");
  const profileB = path.join(tmp, "profile-b");
  const rtA = { browser: { profile_dir: profileA } };
  const rtB = { browser: { profile_dir: profileB } };

  // Hoppii scope hashes must differ
  const identity = { configured: true, backend: "none", username: "alice", sessionId: "sess-1" };
  const scopeA = resolveHoppiiCacheScope({ env, runtimeConfig: rtA, accountIdentity: identity });
  const scopeB = resolveHoppiiCacheScope({ env, runtimeConfig: rtB, accountIdentity: identity });
  assert.ok(scopeA && scopeB);
  assert.notEqual(scopeA, scopeB);

  // WebClass roster cache must NOT leak enrollments across profiles (warm cache + concurrent)
  const makeListCourses = (code, name) => async () => ({
    courses: [{ course_code: code, course_name: name, year: 2026, term: "fall" }],
    warnings: [],
  });
  const rosterA1 = await readWebClassRoster({
    year: 2026,
    term: "fall",
    cacheDir,
    env,
    runtimeConfig: rtA,
    listCourses: makeListCourses("J0001", "Course A (2026-秋)"),
  });
  const rosterB1 = await readWebClassRoster({
    year: 2026,
    term: "fall",
    cacheDir,
    env,
    runtimeConfig: rtB,
    listCourses: makeListCourses("J0002", "Course B (2026-秋)"),
  });
  assert.equal(rosterA1.entries[0].course_code, "J0001");
  assert.equal(rosterB1.entries[0].course_code, "J0002");

  // Concurrent warm/cold isolation
  const [rA, rB] = await Promise.all([
    readWebClassRoster({
      year: 2026,
      term: "fall",
      cacheDir,
      env,
      runtimeConfig: rtA,
      listCourses: makeListCourses("J9999", "ShouldNotReplaceA"),
    }),
    readWebClassRoster({
      year: 2026,
      term: "fall",
      cacheDir,
      env,
      runtimeConfig: rtB,
      listCourses: makeListCourses("J8888", "ShouldNotReplaceB"),
    }),
  ]);
  assert.equal(rA.entries[0].course_code, "J0001");
  assert.equal(rB.entries[0].course_code, "J0002");
});

// P3R2-F8 (Medium): Non-string profileDir rejected across resolveBrowserProfileDir and CLI commands
test("P3R2-F8: rejects non-string profileDir values like boolean true centrally", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  assert.throws(
    () => resolveBrowserProfileDir({ profileDir: true, env }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  for (const args of [
    ["login", "--profile-dir"],
    ["browser-stop", "--profile-dir"],
    ["list-courses", "--profile-dir"],
  ]) {
    const res = runCli(args, { env });
    assert.equal(res.status, 1, `expected failure for ${args.join(" ")}`);
    assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  }
});

// P3R2-F9 (Medium): Interactive init rejects concurrent course-map base_dir edits before writing runtime.json
test("P3R2-F9: interactive init rejects concurrent course-map conflict without partial runtime.json write", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const rtPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const origBase = path.join(tmp, "orig");
  const concurrentBase = path.join(tmp, "concurrent");
  const chosenBase = path.join(tmp, "chosen");
  fs.mkdirSync(origBase, { recursive: true });
  fs.mkdirSync(concurrentBase, { recursive: true });
  fs.mkdirSync(chosenBase, { recursive: true });

  fs.writeFileSync(
    rtPath,
    JSON.stringify({ version: 2, base_dir: origBase, default_faculty_code: "AA", auth: { backend: "none" }, vpn: { mode: "external" } })
  );
  fs.writeFileSync(
    mapPath,
    JSON.stringify({ version: 1, base_dir: origBase, courses: [] })
  );
  const initialRtText = fs.readFileSync(rtPath, "utf8");

  let injected = false;
  await assert.rejects(
    () => runInit({
      env,
      platform: "linux",
      isTTY: true,
      baseDir: chosenBase,
      facultyCode: "AK",
      stderr: { write: () => {} },
      doctorFn: async () => ({ summary: { ok: 1, warn: 0, error: 0, skipped: 0 }, checks: [] }),
      promptFn: async () => {
        if (!injected) {
          injected = true;
          fs.writeFileSync(mapPath, JSON.stringify({ version: 1, base_dir: concurrentBase, courses: [] }));
        }
        return "";
      },
    }),
    (err) => err.code === "CONFIG_CONFLICT"
  );

  // Neither file was partially overwritten
  assert.equal(fs.readFileSync(rtPath, "utf8"), initialRtText);
  assert.equal(JSON.parse(fs.readFileSync(mapPath, "utf8")).base_dir, concurrentBase);
});

// P3R2-F10 (Medium): Interactive courses init rejects concurrent creation/removal/base_dir edits
test("P3R2-F10: courses init detects concurrent creation of a discovered course and base_dir conflicts", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const baseDir = path.join(tmp, "docs");
  fs.writeFileSync(mapPath, JSON.stringify({ version: 1, base_dir: baseDir, courses: [] }));

  // 1. Concurrent creation of the discovered course
  let injected = false;
  await assert.rejects(
    () => runCoursesInit({
      env,
      isTTY: true,
      stderr: { write: () => {} },
      promptFn: async () => {
        if (!injected) {
          injected = true;
          await runCoursesAdd({ env, isTTY: false, code: "C0103", folder: "ConcurrentFolder" });
        }
        return "";
      },
      listCoursesFn: async () => ({
        courses: [{ source: "webclass", course_code: "C0103", course_name: "New Course" }],
        warnings: [],
      }),
    }),
    (err) => err.code === "CONFIG_CONFLICT"
  );
  assert.equal(JSON.parse(fs.readFileSync(mapPath, "utf8")).courses[0].folder, "ConcurrentFolder");

  // 2. Concurrent removal/rename of an existing row
  injected = false;
  await assert.rejects(
    () => runCoursesInit({
      env,
      isTTY: true,
      stderr: { write: () => {} },
      promptFn: async () => {
        if (!injected) {
          injected = true;
          fs.writeFileSync(mapPath, JSON.stringify({ version: 1, base_dir: baseDir, courses: [] }));
        }
        return "";
      },
      listCoursesFn: async () => ({
        courses: [{ source: "webclass", course_code: "C0103", course_name: "ConcurrentFolder" }],
        warnings: [],
      }),
    }),
    (err) => err.code === "CONFIG_CONFLICT"
  );
});

// P3R2-F11 (Medium): Course output allowlisting rejects non-string array entries and validates final map
test("P3R2-F11: course validation rejects non-string array entries and sanitizes discovered control chars", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");

  // Non-string item in keys/names rejected by strict validation
  assert.throws(
    () => validateCourseMapCourses([{ canonical_code: "J0001", folder: "Ok", keys: [{ db_password: "CANARY" }] }], { strict: true }),
    (err) => err.code === "COURSE_MAP_INVALID"
  );
  assert.throws(
    () => validateCourseMapCourses([{ canonical_code: "J0001", folder: "Ok", names: [{ db_password: "CANARY" }] }], { strict: true }),
    (err) => err.code === "COURSE_MAP_INVALID"
  );

  // Discovered course name with control chars is sanitized and passes final map validation
  const res = await runCoursesInit({
    env,
    isTTY: true,
    baseDir: path.join(tmp, "docs"),
    stderr: { write: () => {} },
    promptFn: async () => "",
    listCoursesFn: async () => ({
      courses: [{ source: "webclass", course_code: "J0010", course_name: "Algo\x07\nName" }],
      warnings: [],
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.added, 1);
  const saved = JSON.parse(fs.readFileSync(mapPath, "utf8"));
  assert.ok(!/[\x00-\x1f\x7f]/.test(JSON.stringify(saved.courses)));
});

// P3R2-F12 (Medium): Password-like key detection covers full sensitive vocabulary and scopes exceptions
test("P3R2-F12: assertNoPasswordLikeKeys rejects broad sensitive keys and misplaced secret_name/secret_ocid", () => {
  for (const bad of [
    { authorization: "Bearer CANARY" },
    { cookie: "SID=CANARY" },
    { session: "CANARY" },
    { apikey: "CANARY" },
    { api_key: "CANARY" },
    { auth_header: "Bearer CANARY" },
    { credential: "CANARY" },
    { passphrase: "CANARY" },
    { private_key: "CANARY" },
    { auth: "Bearer CANARY" },
    { secret_name: "MISPLACED" },
    { vpn: { secret_ocid: "MISPLACED" } },
    { auth: { credentials: { webclass: { secret_name: { nested: "BAD" } } } } },
  ]) {
    assert.throws(
      () => assertNoPasswordLikeKeys(bad),
      (err) => err.code === "RUNTIME_CONFIG_INVALID",
      `expected rejection for ${JSON.stringify(bad)}`
    );
  }

  // Legitimate schema positions remain allowed
  assert.doesNotThrow(() =>
    assertNoPasswordLikeKeys({
      version: 2,
      auth: {
        backend: "oci_vault",
        credentials: {
          webclass: { username: "u", secret_ocid: "ocid1.vaultsecret.wc" },
          moodle: { username: "m", secret_name: "moodle-secret" },
        },
      },
    })
  );
  assert.doesNotThrow(() =>
    assertNoPasswordLikeKeys({
      version: 1,
      credential_backend: "oci_vault",
      credentials: {
        webclass: { username: "u", secret_name: "wc-secret" },
      },
    })
  );
});

// P3R2-F13 (Medium): Keychain non-interaction error is classified as unavailable, not missing item
test("P3R2-F13: keychain classifies SecKeychainSearchCopyNext interaction failure as available: false", () => {
  const res = getAuthStatus({
    backend: "keychain",
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    exec: () => {
      const err = new Error("security failed");
      err.status = 36;
      err.stderr = "security: SecKeychainSearchCopyNext: User interaction is not allowed.";
      throw err;
    },
  });
  assert.equal(res.webclass.available, false);
  assert.equal(res.webclass.reason, "keychain_locked");

  const notFound = getAuthStatus({
    backend: "keychain",
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    exec: () => {
      const err = new Error("security failed");
      err.status = 1;
      err.stderr = "security: The specified item could not be found in the keychain.";
      throw err;
    },
  });
  assert.equal(notFound.webclass.available, true);
  assert.equal(notFound.webclass.configured, false);
});

// P3R2-F14 (Medium): Installer rejects failing Python even if it prints UF_PY_OK 3.x
test("P3R2-F14: install.sh reports non-zero Python exit as a warning (never [OK]) even when stdout matches UF_PY_OK", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const fakeBin = path.join(tmp, "bin");
  const badPy = writeFakeExec(fakeBin, "fake-py", "#!/bin/sh\necho 'UF_PY_OK 3.12.1'\nexit 1\n");

  const res = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", path.join(tmp, "out")], {
    env: {
      ...env,
      UNIVERSITY_FETCH_PYTHON: badPy,
      UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault",
    },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[WARN\][^\n]*Python 3\.8\+[^\n]*version verification failed/);
  assert.match(res.stdout, /work without Python/i);
  assert.match(res.stdout, /fetch-items/);
  assert.match(res.stdout, /get-course-updates/);
  assert.match(res.stdout, /oci_vault/);
  assert.ok(!res.stdout.includes("[OK] Python"));
});

// P3R2-F15 (Medium): Structurally corrupt pending journals throw LEDGER_READ_ERROR and doctor reports error
test("P3R2-F15: doctor and assertPendingJournalBaseDirMatches reject structurally corrupt pending journals", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorDeps(tmp, env);
  const pendingDir = `${deps.manifestPath}.pending`;
  fs.mkdirSync(pendingDir, { recursive: true });

  for (const payload of [
    { root: deps.baseDir, entries: [], files: [] },
    { root: deps.baseDir, entries: {}, files: "not-an-array" },
    { root: deps.baseDir, entries: {}, files: [null] },
    { root: deps.baseDir, entries: { "wc:1": { artifacts: "bad" } }, files: [] },
  ]) {
    fs.writeFileSync(path.join(pendingDir, "transaction.json"), JSON.stringify(payload));
    assert.throws(
      () => assertPendingJournalBaseDirMatches(deps.manifestPath, deps.baseDir),
      (err) => err.code === "LEDGER_READ_ERROR" && err.details?.reason === "invalid_transaction"
    );
    const report = await runDoctor(deps);
    assert.equal(report.ok, false);
    assert.equal(report.checks.find((c) => c.id === "storage.manifest").status, "error");
  }
});

// P3R2-F16 (Medium): init preserves implicit VPN helper mode when vpn.socket_path is configured
test("P3R2-F16: init --yes preserves implicit helper mode when vpn.socket_path is set without vpn.mode", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const rtPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  fs.writeFileSync(
    rtPath,
    JSON.stringify({
      version: 2,
      base_dir: path.join(tmp, "docs"),
      vpn: { socket_path: "/tmp/custom-vpn-helper.sock" },
      auth: { backend: "none" },
    })
  );

  const res = await runInit({
    env,
    platform: "linux",
    isTTY: false,
    yes: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.runtime.vpn_mode, "helper");
  const saved = JSON.parse(fs.readFileSync(rtPath, "utf8"));
  assert.equal(saved.vpn.mode, "helper");
  assert.equal(saved.vpn.socket_path, "/tmp/custom-vpn-helper.sock");
});

// P3R2-F17 (Medium): Invalid config values (including --yes/--pretty/-h) never echo in CLI errors
test("P3R2-F17: config set consumes flag-like values as positional and never echoes rejected values", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  for (const val of ["--yes", "--pretty", "-h", "SECRET_ENUM_CANARY"]) {
    const res = runCli(["config", "set", "vpn.mode", val], { env });
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.error.code, "INVALID_ARGUMENT");
    assert.ok(!res.stdout.includes(val), `error echoed ${val}`);
    assert.ok(!res.stderr.includes(val), `stderr echoed ${val}`);
  }
  const facRes = runCli(["config", "set", "default_faculty_code", "SECRET_FAC_CANARY"], { env });
  assert.equal(facRes.status, 1);
  assert.ok(!facRes.stdout.includes("SECRET_FAC_CANARY"));
});

// P3R2-F18 (Medium): Partial course discovery propagates partial: true and never writes empty map on zero results
test("P3R2-F18: courses init refuses empty write on partial zero-course discovery and propagates partial flag", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");

  const zeroPartial = await runCoursesInit({
    env,
    isTTY: true,
    source: "all",
    courseMapPath: mapPath,
    stderr: { write: () => {} },
    promptFn: async () => "",
    listCoursesFn: async () => ({
      ok: true,
      partial: true,
      courses: [],
      warnings: [{ code: "SESSION_REQUIRED", source: "webclass" }],
    }),
  });
  assert.equal(zeroPartial.ok, false);
  assert.equal(zeroPartial.partial, true);
  assert.equal(fs.existsSync(mapPath), false);
  assert.ok(zeroPartial.next_steps.length > 0);

  const somePartial = await runCoursesInit({
    env,
    isTTY: true,
    source: "all",
    courseMapPath: mapPath,
    baseDir: path.join(tmp, "docs"),
    stderr: { write: () => {} },
    promptFn: async () => "",
    listCoursesFn: async () => ({
      ok: true,
      partial: true,
      courses: [{ source: "webclass", course_code: "C0101", course_name: "Algo" }],
      warnings: [{ code: "MOODLE_UNAVAILABLE", source: "moodle" }],
    }),
  });
  assert.equal(somePartial.ok, true);
  assert.equal(somePartial.partial, true);
  assert.equal(somePartial.added, 1);
});

// P3R2-F19 (Medium): doctor --browser-port 12345 still runs diagnostics when runtime.json is broken
test("P3R2-F19: doctor --browser-port emits full diagnostics despite broken runtime.json", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), "{broken");

  const res = runCli(["doctor", "--browser-port", "12345"], { env });
  const parsed = JSON.parse(res.stdout);
  assert.ok(Array.isArray(parsed.checks), "doctor should emit checks array");
  const rtCheck = parsed.checks.find((c) => c.id === "config.runtime");
  assert.equal(rtCheck.status, "error");
});

// P3R2-F20 (Low): Doctor remediation preserves active overrides and env precedence
test("P3R2-F20: doctor remediation includes active overrides and explains env precedence", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const customRt = path.join(tmp, "custom-rt.json");
  const missingBase = path.join(tmp, "missing-base");
  const missingMap = path.join(tmp, "missing-map.json");
  const missingProfile = path.join(tmp, "missing-profile");

  const report = await runDoctor({
    ...makeDoctorDeps(tmp, {
      ...env,
      UNIVERSITY_FETCH_RUNTIME_CONFIG: customRt,
    }),
    courseMapPath: missingMap,
    profileDir: missingProfile,
    port: 19444,
    vpnMode: "helper",
  });

  const rtCheck = report.checks.find((c) => c.id === "config.runtime");
  assert.ok(rtCheck.next_steps.some((s) => s.includes("UNIVERSITY_FETCH_RUNTIME_CONFIG")));

  const mapCheck = report.checks.find((c) => c.id === "config.course_map");
  const mapStep = mapCheck.next_steps[0];
  assert.ok(mapStep.includes(`--profile-dir '${missingProfile}'`));
  assert.ok(mapStep.includes("--browser-port '19444'"));
  assert.ok(mapStep.includes("--vpn-mode 'helper'"));
  assert.ok(mapStep.includes(`--course-map '${missingMap}'`));

  // Separate check for UNIVERSITY_FETCH_BASE_DIR env precedence (without explicit --course-map)
  const envBaseReport = await runDoctor({
    ...makeDoctorDeps(tmp, {
      ...env,
      UNIVERSITY_FETCH_BASE_DIR: missingBase,
    }),
    courseMapPath: undefined,
  });
  const baseCheck = envBaseReport.checks.find((c) => c.id === "storage.base_dir");
  assert.ok(baseCheck.next_steps.some((s) => s.includes("UNIVERSITY_FETCH_BASE_DIR")));
});

// P3R2-F21 (Low): Invalid runtime.json produces clear warning instead of silent installer abort
test("P3R2-F21: install.sh warns cleanly when auth-status fails on invalid runtime.json", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), "{broken-runtime");
  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json"),
    JSON.stringify({ version: 1, base_dir: tmp, courses: [] })
  );

  const pwBrowsers = playwrightBrowsersPath();
  const res = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", binDir], {
    env: { ...env, PATH: `${binDir}:${env.PATH}`, PLAYWRIGHT_BROWSERS_PATH: pwBrowsers },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /WARN.*Auth status check failed/i);
  assert.match(res.stdout, /university-fetch doctor/i);
});

// P3R2-F22 (Low): Doctor and install.sh validate qpdf --version strictly and emit only parsed version
test("P3R2-F22: doctor and install.sh reject arbitrary qpdf stdout and emit only parsed version", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorDeps(tmp, env);

  const badReport = await runDoctor({
    ...deps,
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "FAKE_QPDF_CANARY\n", stderr: "" };
      return { status: 0, stdout: "UF_PY_OK 3.12.0\n", stderr: "" };
    },
  });
  const badQpdf = badReport.checks.find((c) => c.id === "deps.qpdf");
  assert.equal(badQpdf.status, "error");
  assert.ok(!JSON.stringify(badReport).includes("FAKE_QPDF_CANARY"));

  const okReport = await runDoctor({
    ...deps,
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.1 (EXTRA_CANARY)\n", stderr: "" };
      return { status: 0, stdout: "UF_PY_OK 3.12.0\n", stderr: "" };
    },
  });
  const okQpdf = okReport.checks.find((c) => c.id === "deps.qpdf");
  assert.equal(okQpdf.status, "ok");
  assert.equal(okQpdf.details.version, "11.9.1");
  assert.ok(!JSON.stringify(okQpdf).includes("EXTRA_CANARY"));

  const fakeBin = path.join(tmp, "fake-qpdf-bin");
  writeFakeExec(fakeBin, "qpdf", "#!/bin/sh\necho 'NOT_QPDF_AT_ALL'\nexit 0\n");
  const installRes = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", path.join(tmp, "out")], {
    env: { ...env, PATH: `${fakeBin}:${env.PATH}` },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(installRes.status, 0);
  assert.ok(!installRes.stdout.includes("NOT_QPDF_AT_ALL"));
});

// P3R2-F23 (Low): README courses add examples are runnable without raw placeholder brackets
test("P3R2-F23: README courses add examples use runnable quoted syntax and document --course-map", () => {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const addLines = readme.split("\n").filter((l) => l.trim().startsWith("university-fetch courses add "));
  assert.ok(addLines.length >= 2, "expected at least two fenced courses add examples");
  for (const line of addLines) {
    assert.ok(!/[<>[\]]/.test(line), `courses add example contains placeholder brackets: ${line}`);
  }
  assert.match(readme, /--course-map/);
});
}

/* === former phase3-round3.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function makeTempDir(prefix = "uf-p3r3-") {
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

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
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

// P3R3-F1 (High): POSIX filenames containing literal backslashes are not split as separators
test("P3R3-F1: isRepoConfigPath resolves POSIX symlink names containing literal backslashes", (t) => {
  const tmp = fs.realpathSync(makeTempDir());
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  if (process.platform !== "win32") {
    const linkDir = path.join(tmp, "repo\\config-link");
    fs.symlinkSync(REPO_CONFIG_DIR, linkDir);
    const viaLink = path.join(linkDir, "runtime.json");
    assert.equal(canonicalizePathForCheck(viaLink), path.join(REPO_CONFIG_DIR, "runtime.json"));
    assert.equal(isRepoConfigPath(viaLink), true);

    // A literal backslash filename inside the directory is also preserved as one segment.
    const dirWithBackslash = path.join(tmp, "plain\\dir");
    fs.mkdirSync(dirWithBackslash, { recursive: true });
    fs.writeFileSync(path.join(dirWithBackslash, "file.json"), "{}");
    assert.equal(
      canonicalizePathForCheck(path.join(dirWithBackslash, "file.json")),
      path.resolve(dirWithBackslash, "file.json")
    );
  }
});

// P3R3-F2 (High): stale lock recovery is serialized and never removes a newly acquired live lock
test("P3R3-F2: stale lock recovery uses a recovery lock, re-verifies owner token, and preserves foreign owner.json", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const target = path.join(tmp, "runtime.json");
  const lockDir = `${target}.lock`;
  const ownerPath = path.join(lockDir, "owner.json");
  const recoverDir = `${lockDir}.recover`;
  const staleOwner = {
    magic: "university-fetch-cli-lock-v1",
    token: "stale-token",
    pid: 999999999,
    created_at: Date.now() - 60_000,
  };

  // 1. Existing recovery lock blocks recovery; stale lock is preserved.
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(ownerPath, JSON.stringify(staleOwner));
  fs.mkdirSync(recoverDir, { mode: 0o700 });
  assert.throws(
    () => withFileLockSync(target, () => "nope", { timeoutMs: 60, staleMs: 1000 }),
    (err) => err.code === "CONFIG_LOCKED"
  );
  assert.equal(readJson(ownerPath).token, "stale-token");
  assert.equal(fs.existsSync(lockDir), true);
  fs.rmdirSync(recoverDir);

  // 2. Owner replacement between initial observation and recovery re-read prevents deletion.
  const liveOwner = { ...staleOwner, token: "live-token", pid: process.pid, created_at: Date.now() };
  const realMkdirSync = fs.mkdirSync;
  let replaced = false;
  fs.mkdirSync = (p, options) => {
    if (String(p) === recoverDir && !replaced) {
      replaced = true;
      fs.writeFileSync(ownerPath, JSON.stringify(liveOwner));
    }
    return realMkdirSync.call(fs, p, options);
  };
  try {
    assert.throws(
      () => withFileLockSync(target, () => "nope", { timeoutMs: 80, staleMs: 1000 }),
      (err) => err.code === "CONFIG_LOCKED"
    );
  } finally {
    fs.mkdirSync = realMkdirSync;
  }
  assert.equal(replaced, true);
  assert.equal(readJson(ownerPath).token, "live-token");
  assert.equal(fs.existsSync(lockDir), true);
  assert.equal(fs.existsSync(recoverDir), false);
  fs.unlinkSync(ownerPath);
  fs.rmdirSync(lockDir);

  // 3. Successful stale recovery cleans up the recovery lock.
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(ownerPath, JSON.stringify(staleOwner));
  assert.equal(withFileLockSync(target, () => "ok", { timeoutMs: 200, staleMs: 1000 }), "ok");
  assert.equal(fs.existsSync(lockDir), false);
  assert.equal(fs.existsSync(recoverDir), false);

  // 4. Failure before exclusive owner creation never unlinks a foreign owner.json.
  const foreignOwner = path.join(lockDir, "owner.json");
  const realOpenSync = fs.openSync;
  fs.openSync = (p, flags, mode) => {
    if (String(p) === foreignOwner) {
      fs.writeFileSync(foreignOwner, "FOREIGN_OWNER");
      const err = new Error("EEXIST: file already exists");
      err.code = "EEXIST";
      throw err;
    }
    return realOpenSync.call(fs, p, flags, mode);
  };
  try {
    assert.throws(() => withFileLockSync(target, () => "nope", { timeoutMs: 50, staleMs: 1000 }));
  } finally {
    fs.openSync = realOpenSync;
  }
  assert.equal(fs.readFileSync(foreignOwner, "utf8"), "FOREIGN_OWNER");
  fs.rmSync(lockDir, { recursive: true, force: true });
});

// P3R3-F3 (High): config show and maskCommandArray never leak URI/credential-bearing values
test("P3R3-F3: config show serialized JSON removes URI scheme commands and credential-bearing path values", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });

  assert.deepEqual(maskCommandArray(["op:/vault/item/CANARY_SCHEME"]), ["[redacted]"]);
  assert.deepEqual(maskCommandArray(["op:/vault/item/CANARY_SCHEME", "arg"]), ["[redacted]", "<1 arg(s) redacted>"]);
  assert.deepEqual(maskCommandArray(["op://vault/item/CANARY_URI", "arg"]), ["[redacted]", "<1 arg(s) redacted>"]);

  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"),
    JSON.stringify({
      version: 2,
      base_dir: "https://user:CANARY_BASE_PASS@host/materials",
      cache_dir: "https://user:CANARY_CACHE_PASS@host/cache",
      python_bin: "https://user:CANARY_PY_PASS@host/python",
      browser: { profile_dir: "https:/user:CANARY_PROFILE_PASS@host/profile" },
      vpn: { mode: "helper", socket_path: "https://user:CANARY_SOCKET_PASS@host/socket" },
      auth: {
        backend: "command",
        command: ["op:/vault/item/CANARY_CMD", "secret"],
        credentials: {
          webclass: { username: "alice", command: ["op:/vault/item/CANARY_CMD2", "secret"] },
        },
      },
    })
  );

  const res = runCli(["config", "show"], {
    env: {
      ...env,
      UNIVERSITY_FETCH_CACHE_DIR: "https://user:CANARY_ENV_CACHE@host/cache",
    },
  });
  assert.equal(res.status, 0, res.stderr);
  for (const canary of [
    "CANARY_SCHEME",
    "CANARY_URI",
    "CANARY_BASE_PASS",
    "CANARY_CACHE_PASS",
    "CANARY_PY_PASS",
    "CANARY_PROFILE_PASS",
    "CANARY_SOCKET_PASS",
    "CANARY_ENV_CACHE",
    "CANARY_CMD",
    "CANARY_CMD2",
  ]) {
    assert.ok(!res.stdout.includes(canary), `config show leaked ${canary}`);
  }
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(parsed.effective.auth.command, ["[redacted]", "<1 arg(s) redacted>"]);
  assert.deepEqual(parsed.effective.auth.credentials.webclass.command, ["[redacted]", "<1 arg(s) redacted>"]);
  assert.equal(parsed.effective.browser.profile_dir.includes("CANARY"), false);
});

// P3R3-F4 (Medium): first edit of default user map seeds inherited repository mappings
test("P3R3-F4: courses add/init seed inherited repo courses for absent or base-only default user maps, not explicit maps", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Build an isolated synthetic repo copy with 2 inherited courses so this test
  // never depends on personal entries in the real repository config/.
  const fakeRepo = path.join(tmp, "fake-repo");
  fs.cpSync(path.join(REPO_ROOT, "src"), path.join(fakeRepo, "src"), { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(fakeRepo, "node_modules"));
  const repoMap = {
    version: 1,
    base_dir: path.join(tmp, "repo-default-base"),
    courses: [
      { canonical_code: "S1001", folder: "InheritedAlpha", keys: ["webclass:S1001"] },
      { canonical_code: "S1002", folder: "InheritedBeta", keys: ["webclass:S1002", "moodle:9102"] },
    ],
  };
  writeJson(path.join(fakeRepo, "config", "course-folders.json"), repoMap);
  const { runCoursesAdd: runCoursesAddIso, runCoursesInit: runCoursesInitIso } = await import(
    `${pathToFileURL(path.join(fakeRepo, "src", "cli", "courses-cmd.mjs")).href}?p3r3f4=${Date.now()}`
  );
  const inheritedFolder = repoMap.courses[0].folder;

  // 1. Absent default user map: adding a unique course preserves inherited repo rows.
  const env1 = makeTestEnv(path.join(tmp, "case1"));
  const added = await runCoursesAddIso({
    env: env1,
    isTTY: false,
    code: "ZZ9001",
    folder: "NewUniqueCourse",
  });
  const saved1 = readJson(added.path);
  assert.equal(saved1.courses.length, repoMap.courses.length + 1);
  assert.ok(saved1.courses.some((c) => c.folder === inheritedFolder));
  assert.ok(saved1.courses.some((c) => c.folder === "NewUniqueCourse"));

  // 2. Partial base_dir-only override: inherited rows are seeded too.
  const env2 = makeTestEnv(path.join(tmp, "case2"));
  const map2 = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const base2 = path.join(tmp, "docs2");
  writeJson(map2, { base_dir: base2 });
  const added2 = await runCoursesAddIso({
    env: env2,
    isTTY: false,
    code: "ZZ9002",
    folder: "PartialCourse",
  });
  const saved2 = readJson(added2.path);
  assert.equal(saved2.base_dir, base2);
  assert.equal(saved2.courses.length, repoMap.courses.length + 1);
  assert.ok(saved2.courses.some((c) => c.folder === inheritedFolder));

  // 3. Interactive courses init on a base-only override also preserves inherited rows.
  const env3 = makeTestEnv(path.join(tmp, "case3"));
  const map3 = path.join(env3.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const base3 = path.join(tmp, "docs3");
  writeJson(map3, { base_dir: base3 });
  const answers = ["y", "InitUniqueCourse"];
  let idx = 0;
  const initRes = await runCoursesInitIso({
    env: env3,
    isTTY: true,
    stderr: { write: () => {} },
    promptFn: async () => answers[idx++] ?? "",
    listCoursesFn: async () => ({
      courses: [{ source: "webclass", course_code: "ZZ9003", course_name: "Init Unique" }],
      warnings: [],
    }),
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.added, 1);
  const saved3 = readJson(initRes.path);
  assert.equal(saved3.courses.length, repoMap.courses.length + 1);
  assert.ok(saved3.courses.some((c) => c.folder === inheritedFolder));
  assert.ok(saved3.courses.some((c) => c.folder === "InitUniqueCourse"));

  // 4. Explicit standalone --course-map does not import repository courses.
  const env4 = makeTestEnv(path.join(tmp, "case4"));
  const explicitMap = path.join(tmp, "standalone-courses.json");
  const added4 = await runCoursesAddIso({
    env: env4,
    isTTY: false,
    code: "ZZ9004",
    folder: "Standalone",
    courseMapPath: explicitMap,
  });
  const saved4 = readJson(added4.path);
  assert.equal(saved4.courses.length, 1);
  assert.equal(saved4.courses[0].folder, "Standalone");
});

// P3R3-F5 (Medium): init validates both targets before writing and stages writes atomically with rollback
test("P3R3-F5: init rejects malformed maps and symlinks before writes and rolls back on second rename failure", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Malformed course map ("courses": 42) rejects without partial runtime write.
  const env1 = makeTestEnv(path.join(tmp, "malformed"));
  const rt1 = path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const map1 = path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const base1 = path.join(tmp, "base1");
  fs.mkdirSync(base1, { recursive: true });
  const originalRuntime = JSON.stringify({
    version: 2,
    base_dir: base1,
    default_faculty_code: "AA",
    auth: { backend: "none" },
    vpn: { mode: "external" },
  });
  fs.mkdirSync(env1.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(rt1, originalRuntime);
  fs.writeFileSync(map1, JSON.stringify({ version: 1, base_dir: base1, courses: 42 }));
  await assert.rejects(
    () => runInit({ env: env1, platform: "linux", isTTY: false, yes: true, facultyCode: "AK", baseDir: base1 }),
    (err) => err.code === "COURSE_MAP_INVALID"
  );
  assert.equal(fs.readFileSync(rt1, "utf8"), originalRuntime);
  assert.equal(readJson(map1).courses, 42);

  // 2. Symlinked course map is rejected before runtime.json is created.
  const env2 = makeTestEnv(path.join(tmp, "symlink"));
  const rt2 = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const map2 = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const base2 = path.join(tmp, "base2");
  const realTarget = path.join(tmp, "real-map.json");
  fs.mkdirSync(base2, { recursive: true });
  fs.mkdirSync(env2.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(realTarget, JSON.stringify({ version: 1, base_dir: base2, courses: [] }));
  fs.symlinkSync(realTarget, map2);
  await assert.rejects(
    () => runInit({ env: env2, platform: "linux", isTTY: false, yes: true, baseDir: base2 }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(rt2), false);
  assert.equal(fs.lstatSync(map2).isSymbolicLink(), true);

  // 3. Rename failure on second file rolls back the first file atomically.
  const env3 = makeTestEnv(path.join(tmp, "rollback"));
  const rt3 = path.join(env3.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const map3 = path.join(env3.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const base3 = path.join(tmp, "base3");
  fs.mkdirSync(base3, { recursive: true });
  fs.mkdirSync(env3.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const runtimeText3 = JSON.stringify(
    { version: 2, base_dir: base3, default_faculty_code: "AA", auth: { backend: "none" }, vpn: { mode: "external" } },
    null,
    2
  ) + "\n";
  const mapText3 = JSON.stringify({ version: 1, base_dir: base3, courses: [] }, null, 2) + "\n";
  fs.writeFileSync(rt3, runtimeText3);
  fs.writeFileSync(map3, mapText3);

  const realRenameSync = fs.renameSync;
  let failed = false;
  fs.renameSync = (from, to) => {
    if (!failed && path.resolve(String(to)) === path.resolve(map3)) {
      failed = true;
      const err = new Error("simulated second rename failure");
      err.code = "EIO";
      throw err;
    }
    return realRenameSync.call(fs, from, to);
  };
  try {
    await assert.rejects(
      () =>
        runInit({
          env: env3,
          platform: "linux",
          isTTY: false,
          yes: true,
          facultyCode: "AK",
          baseDir: base3,
        }),
      (err) => err.code === "CONFIG_WRITE_ERROR" && err.details?.rollback_attempted === true
    );
  } finally {
    fs.renameSync = realRenameSync;
  }
  assert.equal(failed, true);
  assert.equal(fs.readFileSync(rt3, "utf8"), runtimeText3);
  assert.equal(fs.readFileSync(map3, "utf8"), mapText3);
  const leftovers = fs
    .readdirSync(env3.UNIVERSITY_FETCH_CONFIG_DIR)
    .filter((name) => name.includes(".tmp"));
  assert.deepEqual(leftovers, []);
});

// P3R3-F6 (Medium): concurrent runtime base_dir edits are rejected even when defaults are accepted
test("P3R3-F6: init detects concurrent runtime base_dir changes when accepting defaults and validates pending journal", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const rtPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const baseA = path.join(tmp, "base-a");
  const baseB = path.join(tmp, "base-b");
  fs.mkdirSync(baseA, { recursive: true });
  fs.mkdirSync(baseB, { recursive: true });
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(rtPath, {
    version: 2,
    base_dir: baseA,
    auth: { backend: "none" },
    vpn: { mode: "external" },
  });
  writeJson(mapPath, { version: 1, base_dir: baseA, courses: [] });

  let injected = false;
  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: true,
        stderr: { write: () => {} },
        doctorFn: async () => ({ summary: { ok: 1, warn: 0, error: 0, skipped: 0 }, checks: [] }),
        promptFn: async () => {
          if (!injected) {
            injected = true;
            writeJson(rtPath, {
              version: 2,
              base_dir: baseB,
              auth: { backend: "none" },
              vpn: { mode: "external" },
            });
          }
          return "";
        },
      }),
    (err) => err.code === "CONFIG_CONFLICT"
  );
  assert.equal(injected, true);
  assert.equal(readJson(rtPath).base_dir, baseB);
  assert.equal(readJson(mapPath).base_dir, baseA);

  // Pending journal created while init is waiting must still reject the final base before writing.
  const env2 = makeTestEnv(path.join(tmp, "pending"));
  const rt2 = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const map2 = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  fs.mkdirSync(env2.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(rt2, {
    version: 2,
    base_dir: baseA,
    default_faculty_code: "AA",
    auth: { backend: "none" },
    vpn: { mode: "external" },
  });
  writeJson(map2, { version: 1, base_dir: baseA, courses: [] });
  const rt2Text = fs.readFileSync(rt2, "utf8");
  const map2Text = fs.readFileSync(map2, "utf8");
  const pendingDir = `${path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json")}.pending`;
  let injectedPending = false;
  await assert.rejects(
    () =>
      runInit({
        env: env2,
        platform: "linux",
        isTTY: true,
        stderr: { write: () => {} },
        doctorFn: async () => ({ summary: { ok: 1, warn: 0, error: 0, skipped: 0 }, checks: [] }),
        promptFn: async () => {
          if (!injectedPending) {
            injectedPending = true;
            fs.mkdirSync(pendingDir, { recursive: true });
            writeJson(path.join(pendingDir, "transaction.json"), {
              root: baseB,
              updated_at: new Date().toISOString(),
              entries: {},
              files: [],
            });
          }
          return "";
        },
      }),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );
  assert.equal(injectedPending, true);
  assert.equal(fs.readFileSync(rt2, "utf8"), rt2Text);
  assert.equal(fs.readFileSync(map2, "utf8"), map2Text);
});

// P3R3-F7 (Medium): courses commands ignore transient env base_dir and validate persisted base changes
test("P3R3-F7: courses add/init ignore transient env base_dir and validate base_dir changes against ledger", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Transient UNIVERSITY_FETCH_BASE_DIR is never persisted.
  const env1 = makeTestEnv(path.join(tmp, "transient"));
  const persistentBase = path.join(tmp, "persistent-base");
  const transientBase = path.join(tmp, "transient-base");
  fs.mkdirSync(persistentBase, { recursive: true });
  fs.mkdirSync(transientBase, { recursive: true });
  fs.mkdirSync(env1.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: persistentBase,
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  const added = await runCoursesAdd({
    env: { ...env1, UNIVERSITY_FETCH_BASE_DIR: transientBase },
    isTTY: false,
    code: "ZZ7001",
    folder: "TransientIgnored",
  });
  const saved = readJson(added.path);
  assert.notEqual(saved.base_dir, transientBase);
  assert.equal(path.resolve(saved.base_dir), path.resolve(persistentBase));

  // 2. Changing persisted base_dir when manifest/pending use another root is rejected.
  const env2 = makeTestEnv(path.join(tmp, "mismatch"));
  const mapPath = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const manifestPath = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const oldBase = path.join(tmp, "old-base");
  const newBase = path.join(tmp, "new-base");
  const transientIgnored = path.join(tmp, "ignored-base");
  for (const d of [oldBase, newBase, transientIgnored]) fs.mkdirSync(d, { recursive: true });
  writeJson(mapPath, { version: 1, base_dir: oldBase, courses: [] });
  writeJson(manifestPath, { version: 1, base_dir: oldBase, entries: {} });
  const beforeMap = fs.readFileSync(mapPath, "utf8");
  await assert.rejects(
    () =>
      runCoursesAdd({
        env: { ...env2, UNIVERSITY_FETCH_BASE_DIR: transientIgnored },
        isTTY: false,
        code: "ZZ7002",
        folder: "BlockedBaseChange",
        baseDir: newBase,
      }),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );
  assert.equal(fs.readFileSync(mapPath, "utf8"), beforeMap);

  // Pending journal root mismatch is also validated for courses init.
  fs.rmSync(manifestPath, { force: true });
  const pendingDir = `${manifestPath}.pending`;
  writeJson(path.join(pendingDir, "transaction.json"), {
    root: oldBase,
    updated_at: new Date().toISOString(),
    entries: {},
    files: [],
  });
  await assert.rejects(
    () =>
      runCoursesInit({
        env: env2,
        isTTY: true,
        baseDir: newBase,
        stderr: { write: () => {} },
        promptFn: async () => "",
        listCoursesFn: async () => ({
          courses: [{ source: "webclass", course_code: "ZZ7003", course_name: "PendingBlocked" }],
          warnings: [],
        }),
      }),
    (err) => err.code === "BASE_DIR_MISMATCH"
  );
  assert.equal(fs.readFileSync(mapPath, "utf8"), beforeMap);
});

// P3R3-F8 (Medium): manifest/pending access failures are LEDGER_READ_ERROR, not missing files
test("P3R3-F8: manifest and pending journal access failures surface as LEDGER_READ_ERROR", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Manifest path is a directory (EISDIR), not ENOENT.
  const env1 = makeTestEnv(path.join(tmp, "manifest-dir"));
  const manifest1 = path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  fs.mkdirSync(manifest1, { recursive: true });
  const ledger1 = loadLedger(manifest1, { env: env1 });
  assert.equal(ledger1.warning?.code, "LEDGER_READ_ERROR");

  const base1 = path.join(tmp, "base1");
  fs.mkdirSync(base1, { recursive: true });
  await assert.rejects(
    () => runInit({ env: env1, platform: "linux", isTTY: false, yes: true, baseDir: base1 }),
    (err) => err.code === "LEDGER_READ_ERROR"
  );

  // Parent path is a file (ENOTDIR), not ENOENT.
  const env2 = makeTestEnv(path.join(tmp, "manifest-enotdir"));
  fs.mkdirSync(env2.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const parentFile = path.join(tmp, "regular-file");
  fs.writeFileSync(parentFile, "not a directory");
  const manifest2 = path.join(parentFile, "manifest.json");
  const ledger2 = loadLedger(manifest2, { env: env2 });
  assert.equal(ledger2.warning?.code, "LEDGER_READ_ERROR");

  const deps = makeDoctorDeps(tmp, makeTestEnv(path.join(tmp, "doctor")));
  fs.rmSync(deps.manifestPath, { force: true });
  fs.mkdirSync(deps.manifestPath, { recursive: true });
  const report = await runDoctor(deps);
  const manifestCheck = report.checks.find((c) => c.id === "storage.manifest");
  assert.equal(manifestCheck.status, "error");
  assert.equal(manifestCheck.details.error_code, "LEDGER_READ_ERROR");

  // Pending path symlink loop (ELOOP) is reported as an error in doctor and fails closed in validation.
  const env3 = makeTestEnv(path.join(tmp, "pending-loop"));
  const deps3 = makeDoctorDeps(tmp, env3);
  const pendingLoop = `${deps3.manifestPath}.pending`;
  fs.symlinkSync(pendingLoop, pendingLoop);
  const report3 = await runDoctor(deps3);
  const pendingCheck = report3.checks.find((c) => c.id === "storage.manifest");
  assert.equal(pendingCheck.status, "error");
  assert.equal(pendingCheck.details.error_code, "LEDGER_READ_ERROR");
  assert.throws(
    () => assertPendingJournalBaseDirMatches(deps3.manifestPath, deps3.baseDir),
    (err) => err.code === "LEDGER_READ_ERROR"
  );
});

// P3R3-F9 (Medium): pending journal validation matches the replay contract
test("P3R3-F9: pending journal validation requires root, updated_at, entries, and full file specs", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const manifestPath = path.join(tmp, "manifest.json");
  const pendingDir = `${manifestPath}.pending`;
  fs.mkdirSync(pendingDir, { recursive: true });
  const txPath = path.join(pendingDir, "transaction.json");
  const dest = path.join(tmp, "Course", "file.txt");

  writeJson(txPath, {
    root: tmp,
    updated_at: new Date().toISOString(),
    entries: {},
    files: [{ src: "0", dest, sha256: "a".repeat(64) }],
  });
  assert.doesNotThrow(() => validatePendingJournalStructure(manifestPath));
  assert.doesNotThrow(() => assertPendingJournalBaseDirMatches(manifestPath, tmp));

  const invalidPayloads = [
    { root: tmp, entries: {} },
    { root: tmp, updated_at: new Date().toISOString(), entries: {} },
    { root: "", updated_at: new Date().toISOString(), entries: {}, files: [] },
    { root: tmp, updated_at: "", entries: {}, files: [] },
    { root: tmp, updated_at: new Date().toISOString(), entries: {}, files: [{ dest, sha256: "a".repeat(64) }] },
    { root: tmp, updated_at: new Date().toISOString(), entries: {}, files: [{ src: "0", dest }] },
    { root: tmp, updated_at: new Date().toISOString(), entries: {}, files: [{ src: "0", sha256: "a".repeat(64) }] },
  ];
  for (const payload of invalidPayloads) {
    writeJson(txPath, payload);
    assert.throws(
      () => validatePendingJournalStructure(manifestPath),
      (err) => err.code === "LEDGER_READ_ERROR" && err.details?.reason === "invalid_transaction",
      `expected rejection for ${JSON.stringify(payload)}`
    );
  }
});

// P3R3-F10 (Medium): course key normalization is consistent across lookups and saved edits
test("P3R3-F10: Moodle config lookup, syllabus source filtering, and saved keys share codeKey normalization", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const baseDir = path.join(tmp, "docs");
  fs.mkdirSync(baseDir, { recursive: true });

  writeJson(mapPath, {
    version: 1,
    base_dir: baseDir,
    courses: [
      { canonical_code: "J0001", folder: "Moodle8202", keys: [" moodle:8202 ", " WEBCLASS:X "], names: ["Moodle Course 8202"] },
      { canonical_code: "J0002", folder: "Other", keys: ["moodle:38"] },
    ],
  });

  assert.equal(
    resolveMoodleCourseIdFromConfig("Moodle Course 8202", { courseMapPath: mapPath, env }),
    "8202"
  );
  assert.equal(
    resolveMoodleCourseIdFromConfig(" moodle:8202 ", { courseMapPath: mapPath, env }),
    "8202"
  );

  const configured = [
    { course_code: "X", course_name: "WebClass X", source: "webclass" },
    { course_code: "8202", course_name: "Moodle 8202", source: "moodle" },
  ];
  const supplemented = supplementConfiguredCourses(
    configured,
    [{ folder: "WC", keys: [" WEBCLASS:X "] }],
    new Set()
  );
  assert.deepEqual(supplemented, [configured[1]]);

  const updated = await runCoursesAdd({
    env,
    isTTY: false,
    code: "J0002",
    folder: "Other2",
    moodleId: "38",
  });
  assert.equal(updated.action, "updated");
  const saved = readJson(mapPath);
  const row1 = saved.courses.find((c) => c.canonical_code === "J0001");
  assert.deepEqual(row1.keys, ["moodle:8202", "webclass:X"]);
  const row2 = saved.courses.find((c) => c.canonical_code === "J0002");
  assert.deepEqual(row2.keys, ["moodle:38"]);
});

// P3R3-F11 (Medium): discovery keeps unlinked cross-source courses with identical raw codes distinct
test("P3R3-F11: courses init does not merge webclass:99001 and moodle:99001 discovered with different names", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDir = path.join(tmp, "docs");
  fs.mkdirSync(baseDir, { recursive: true });
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const prompts = ["y", "WC Folder", "y", "MD Folder"];
  let idx = 0;
  const res = await runCoursesInit({
    env,
    isTTY: true,
    courseMapPath: mapPath,
    baseDir,
    stderr: { write: () => {} },
    promptFn: async () => prompts[idx++] ?? "",
    listCoursesFn: async () => ({
      courses: [
        { source: "webclass", course_code: "99001", course_name: "WebClass Example" },
        { source: "moodle", course_code: "99001", course_name: "Moodle Example" },
      ],
      warnings: [],
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.added, 2);
  assert.equal(res.updated, 0);
  const saved = readJson(res.path);
  assert.equal(saved.courses.length, 2);
  const wcRow = saved.courses.find((c) => c.folder === "WC Folder");
  const mdRow = saved.courses.find((c) => c.folder === "MD Folder");
  assert.ok(wcRow && mdRow);
  assert.ok(wcRow.keys.includes("webclass:99001"));
  assert.ok(mdRow.keys.includes("moodle:99001"));
  assert.notEqual(wcRow.canonical_code, mdRow.canonical_code);
});

// P3R3-F12 (Medium): literal dotted sensitive keys cannot bypass segment-based validation
test("P3R3-F12: assertNoPasswordLikeKeys rejects literal dotted sensitive key names", () => {
  for (const bad of [
    { "auth.credentials.moodle.secret_name": "CANARY_DOTTED" },
    { "credentials.webclass.secret_ocid": "CANARY_DOTTED_LEGACY" },
    { "auth.credentials.webclass.secret_ocid": "CANARY_DOTTED_WC" },
  ]) {
    assert.throws(
      () => assertNoPasswordLikeKeys(bad),
      (err) => err.code === "RUNTIME_CONFIG_INVALID",
      `expected rejection for ${JSON.stringify(bad)}`
    );
  }
  assert.doesNotThrow(() =>
    assertNoPasswordLikeKeys({
      version: 2,
      auth: {
        backend: "oci_vault",
        credentials: {
          webclass: { username: "u", secret_name: "name", secret_ocid: "ocid" },
          moodle: { username: "m", secret_ocid: "ocid" },
        },
      },
    })
  );
});

// P3R3-F13 (Medium): doctor/init reject ambiguous course maps with normalized duplicate keys/folders
test("P3R3-F13: doctor reports ambiguous course maps as errors and init refuses them", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorDeps(tmp, env);
  const baseDir = path.join(tmp, "materials");

  assert.throws(
    () =>
      assertUniqueCourseMap([
        { folder: "A", keys: ["webclass:A"] },
        { folder: "B", keys: [" webclass:a "] },
      ]),
    (err) => err.code === "COURSE_MAP_CONFLICT"
  );

  writeJson(deps.courseMapPath, {
    version: 1,
    base_dir: baseDir,
    courses: [
      { folder: "One", keys: ["webclass:A"] },
      { folder: "Two", keys: [" webclass:a "] },
    ],
  });
  const dupKeyReport = await runDoctor(deps);
  const dupKeyCheck = dupKeyReport.checks.find((c) => c.id === "config.course_map");
  assert.equal(dupKeyCheck.status, "error");
  assert.match(dupKeyCheck.message, /COURSE_MAP_CONFLICT/);

  writeJson(deps.courseMapPath, {
    version: 1,
    base_dir: baseDir,
    courses: [
      { folder: "Math", keys: ["webclass:A"] },
      { folder: " math ", keys: ["webclass:B"] },
    ],
  });
  const dupFolderReport = await runDoctor(deps);
  const dupFolderCheck = dupFolderReport.checks.find((c) => c.id === "config.course_map");
  assert.equal(dupFolderCheck.status, "error");
  assert.match(dupFolderCheck.message, /COURSE_MAP_CONFLICT/);

  const env2 = makeTestEnv(path.join(tmp, "init-duplicate"));
  const rtPath = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const mapPath = path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  fs.mkdirSync(env2.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(mapPath, {
    version: 1,
    base_dir: baseDir,
    courses: [
      { folder: "One", keys: ["webclass:A"] },
      { folder: "Two", keys: [" webclass:a "] },
    ],
  });
  await assert.rejects(
    () => runInit({ env: env2, platform: "linux", isTTY: false, yes: true, baseDir }),
    (err) => err.code === "COURSE_MAP_CONFLICT"
  );
  assert.equal(fs.existsSync(rtPath), false);
});

// P3R3-F14 (Medium): selecting a new OCI secret selector clears the other selector
test("P3R3-F14: config set secret_name clears secret_ocid and vice versa while preserving unrelated edits", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const rtPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  writeJson(rtPath, {
    version: 2,
    auth: {
      backend: "oci_vault",
      oci_vault_id: "ocid1.vault.test",
      credentials: {
        webclass: { username: "alice", secret_ocid: "ocid1.vaultsecret.old", vault_id: "ocid1.vault.test" },
      },
    },
  });

  runConfigSet({ key: "auth.credentials.webclass.secret_name", value: "new-secret-name", env });
  const afterName = readJson(rtPath).auth.credentials.webclass;
  assert.equal(afterName.secret_name, "new-secret-name");
  assert.equal(afterName.secret_ocid, undefined);
  assert.equal(afterName.vault_id, "ocid1.vault.test");

  runConfigSet({ key: "browser.port", value: "19333", env });
  const afterUnrelated = readJson(rtPath).auth.credentials.webclass;
  assert.equal(afterUnrelated.secret_name, "new-secret-name");
  assert.equal(afterUnrelated.secret_ocid, undefined);

  runConfigSet({ key: "auth.credentials.webclass.secret_ocid", value: "ocid1.vaultsecret.new", env });
  const afterOcid = readJson(rtPath).auth.credentials.webclass;
  assert.equal(afterOcid.secret_ocid, "ocid1.vaultsecret.new");
  assert.equal(afterOcid.secret_name, undefined);
});

// P3R3-F15 (Medium): config show reports effective env credential sources separately from file overrides
test("P3R3-F15: config show reflects env credential selectors/commands in effective auth and keeps file-only user_overrides", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const rtPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  writeJson(rtPath, {
    version: 2,
    auth: {
      backend: "oci_vault",
      oci_vault_id: "file-vault",
      command: ["op", "read", "file-secret"],
      credentials: {
        webclass: { username: "file-user", secret_ocid: "file-ocid" },
        moodle: { username: "file-moodle", secret_ocid: "file-moodle-ocid" },
      },
    },
  });

  const shown = runConfigShow({
    env: {
      ...env,
      UNIVERSITY_FETCH_WEBCLASS_USERNAME: "env-user",
      UNIVERSITY_FETCH_WEBCLASS_SECRET_NAME: "env-secret-name",
      UNIVERSITY_FETCH_OCI_VAULT_ID: "env-vault",
      UNIVERSITY_FETCH_MOODLE_COMMAND: JSON.stringify(["op", "read", "CANARY_COMMAND_ARG"]),
    },
    platform: "linux",
  });

  const webclass = shown.effective.auth.credentials.webclass;
  assert.equal(webclass.username, "env-user");
  assert.equal(webclass.vault_id, "env-vault");
  assert.equal(webclass.secret_name, "env-secret-name");
  assert.equal(webclass.secret_ocid, undefined);
  const moodle = shown.effective.auth.credentials.moodle;
  assert.equal(moodle.command[0], "op");
  assert.ok(moodle.command[1].includes("redacted"));
  assert.ok(!JSON.stringify(shown).includes("CANARY_COMMAND_ARG"));

  assert.equal(shown.user_overrides.auth.credentials.webclass.username, "file-user");
  assert.equal(shown.user_overrides.auth.credentials.webclass.secret_ocid, "file-ocid");
  assert.equal(shown.user_overrides.auth.credentials.webclass.secret_name, undefined);
  assert.equal(shown.user_overrides.auth.credentials.moodle.username, "file-moodle");
});

// P3R3-F16 (Medium): installer and interactive init refuse paths inside repository config/
test("P3R3-F16: coalesced install paths and interactive base_dir reject repository config/ locations", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const env = makeTestEnv(tmp);
  const blockedBase = path.join(REPO_CONFIG_DIR, `p3r3-interactive-${process.pid}`);
  const answers = ["", blockedBase];
  let idx = 0;
  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: true,
        stderr: { write: () => {} },
        doctorFn: async () => ({ summary: { ok: 1, warn: 0, error: 0, skipped: 0 }, checks: [] }),
        promptFn: async () => answers[idx++] ?? "",
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(blockedBase), false);

  const blockedBin = path.join(REPO_CONFIG_DIR, `p3r3-bin-${process.pid}`);
  const res1 = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", blockedBin], {
    env: installEnv(tmp, env, path.join(tmp, "no-bin")),
    encoding: "utf8",
    timeout: 20000,
  });
  assert.notEqual(res1.status, 0);
  assert.equal(fs.existsSync(blockedBin), false);

  const blockedConfig = path.join(REPO_CONFIG_DIR, `p3r3-config-${process.pid}`);
  const outBin = path.join(tmp, "out-bin");
  const res2 = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", outBin], {
    env: installEnv(tmp, { ...env, UNIVERSITY_FETCH_CONFIG_DIR: blockedConfig }, outBin),
    encoding: "utf8",
    timeout: 20000,
  });
  assert.notEqual(res2.status, 0);
  assert.equal(fs.existsSync(blockedConfig), false);
  assert.equal(fs.existsSync(outBin), false);
});

// P3R3-F17 (Low): port parsing is strict decimal and all operational path flags reject bare values
test("P3R3-F17: strict decimal browser ports and uniform bare path flag validation", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);

  for (const bad of ["1e3", "0x10", "12.5", "-1", "0", "65536", "+123"]) {
    assert.throws(
      () => resolveBrowserConfig({ port: bad, runtimeConfig: {} }),
      (err) => err.code === "INVALID_ARGUMENT"
    );
  }
  assert.throws(
    () => resolveBrowserConfig({ env: { UNIVERSITY_FETCH_BROWSER_PORT: "1e3" }, runtimeConfig: {} }),
    (err) => err.code === "RUNTIME_CONFIG_INVALID"
  );
  assert.equal(resolveBrowserConfig({ port: "65535", runtimeConfig: {} }).port, 65535);

  for (const args of [
    ["doctor", "--browser-port", "1e3"],
    ["config", "set", "browser.port", "1e3"],
    ["list-courses", "--browser-port", "1e3"],
  ]) {
    const res = runCli(args, { env });
    assert.equal(res.status, 1, args.join(" "));
    assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  }

  for (const args of [
    ["fetch-items", "--input"],
    ["fetch-items", "--dest-root"],
    ["list-courses", "--course-sites"],
    ["get-timetable", "--timetable"],
    ["get-timetable", "--cache-dir"],
    ["doctor", "--course-map"],
    ["doctor", "--manifest"],
    ["doctor", "--profile-dir"],
  ]) {
    const res = runCli(args, { env });
    assert.equal(res.status, 1, args.join(" "));
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.error.code, "INVALID_ARGUMENT", args.join(" "));
    assert.ok(!String(parsed.error.message).includes("ERR_INVALID_ARG_TYPE"), args.join(" "));
  }
});

// P3R3-F18 / P5R4-F11 (Low): credential remediation quotes the active runtime config path
test("P3R3-F18 / P5R4-F11: doctor and install.sh remediation reference the active runtime config path", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const customRuntime = path.join(tmp, "runtime'custom.json");
  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  writeJson(customRuntime, {
    version: 2,
    base_dir: baseDir,
    auth: { backend: "oci_vault", oci_vault_id: "ocid1.vault.test" },
    vpn: { mode: "disabled" },
  });
  const customEnv = { ...env, UNIVERSITY_FETCH_RUNTIME_CONFIG: customRuntime };
  const deps = makeDoctorDeps(tmp, customEnv);

  const missingStatus = () => ({
    webclass: { configured: false, username: null, backend: "oci_vault" },
    moodle: { configured: false, username: null, backend: "oci_vault" },
  });
  const expectedQuoted = shellSingleQuote(customRuntime);

  const ociReport = await runDoctor({
    ...deps,
    backend: "oci_vault",
    getAuthStatusFn: missingStatus,
  });
  const ociStep = ociReport.checks.find((c) => c.id === "auth.credentials").next_steps[0];
  assert.ok(ociStep.includes(expectedQuoted), ociStep);

  const cmdReport = await runDoctor({
    ...deps,
    backend: "command",
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend: "command" },
      moodle: { configured: false, username: null, backend: "command" },
    }),
  });
  const cmdStep = cmdReport.checks.find((c) => c.id === "auth.credentials").next_steps[0];
  assert.ok(cmdStep.includes(expectedQuoted), cmdStep);

  const installEnvVars = installEnv(tmp, env, path.join(tmp, "out-bin"));
  writeJson(customRuntime, {
    version: 2,
    base_dir: baseDir,
    auth: { backend: "oci_vault", oci_vault_id: "ocid1.vault.test" },
    vpn: { mode: "disabled" },
  });
  const res = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", path.join(tmp, "out-bin")], {
    env: { ...installEnvVars, UNIVERSITY_FETCH_RUNTIME_CONFIG: customRuntime },
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes(expectedQuoted), res.stdout);

  const installLine = res.stdout
    .split(/\r?\n/)
    .find((line) => line.includes("Configure auth.oci_vault_id"));
  assert.ok(installLine, res.stdout);
  const markerIndex = installLine.indexOf(" in ", installLine.indexOf("Configure auth.oci_vault_id"));
  assert.ok(markerIndex >= 0, installLine);
  const emittedQuoted = installLine.slice(markerIndex + " in ".length).replace(/\.$/, "");
  assert.equal(emittedQuoted, expectedQuoted, installLine);

  const syntax = spawnSync("bash", ["-n"], {
    input: `printf '%s' ${emittedQuoted}`,
    encoding: "utf8",
  });
  assert.equal(syntax.status, 0, syntax.stderr);
  const roundTrip = spawnSync("/bin/bash", ["-c", `printf '%s' ${emittedQuoted}`], {
    encoding: "utf8",
  });
  assert.equal(roundTrip.status, 0, roundTrip.stderr);
  assert.equal(roundTrip.stdout, customRuntime);
});

// P5R4-F11 (Low): install.sh single-quote escaping round-trips multiple apostrophes and shell metacharacters under /bin/bash
test("P5R4-F11: install.sh emits /bin/bash round-trippable quoted paths for multiple apostrophes and metacharacters", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const baseDir = path.join(tmp, "materials");
  fs.mkdirSync(baseDir, { recursive: true });

  const runtimeNames = [
    "runtime'custom.json",
    "a'b'c.json",
    "space ' quote $dollar `tick` \"dq\" \\back.json",
  ];
  for (const name of runtimeNames) {
    const customRuntime = path.join(tmp, name);
    writeJson(customRuntime, {
      version: 2,
      base_dir: baseDir,
      auth: { backend: "oci_vault", oci_vault_id: "ocid1.vault.test" },
      vpn: { mode: "disabled" },
    });
    const installEnvVars = installEnv(tmp, env, path.join(tmp, "out-bin"));
    const res = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", path.join(tmp, "out-bin")], {
      env: { ...installEnvVars, UNIVERSITY_FETCH_RUNTIME_CONFIG: customRuntime },
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(res.status, 0, `${name}: ${res.stderr}`);
    const installLine = res.stdout
      .split(/\r?\n/)
      .find((line) => line.includes("Configure auth.oci_vault_id"));
    assert.ok(installLine, `${name}: ${res.stdout}`);
    const markerIndex = installLine.indexOf(" in ", installLine.indexOf("Configure auth.oci_vault_id"));
    assert.ok(markerIndex >= 0, `${name}: ${installLine}`);
    const emittedQuoted = installLine.slice(markerIndex + " in ".length).replace(/\.$/, "");
    assert.equal(emittedQuoted, shellSingleQuote(customRuntime), `${name}: ${installLine}`);

    const syntax = spawnSync("bash", ["-n"], {
      input: `printf '%s' ${emittedQuoted}`,
      encoding: "utf8",
    });
    assert.equal(syntax.status, 0, `${name}: ${syntax.stderr}`);
    const roundTrip = spawnSync("/bin/bash", ["-c", `printf '%s' ${emittedQuoted}`], {
      encoding: "utf8",
    });
    assert.equal(roundTrip.status, 0, `${name}: ${roundTrip.stderr}`);
    assert.equal(roundTrip.stdout, customRuntime, `${name}: quoted output did not round-trip`);
  }
});

// P3R3-F19 (Low): qpdf version parsing rejects malformed trailing prefixes
test("P3R3-F19: doctor and install.sh reject qpdf version prefixes like 1.2garbage", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorDeps(tmp, env);

  const malformedReport = await runDoctor({
    ...deps,
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 1.2garbage\n", stderr: "" };
      return { status: 0, stdout: "UF_PY_OK 3.12.0\n", stderr: "" };
    },
  });
  assert.equal(malformedReport.checks.find((c) => c.id === "deps.qpdf").status, "error");

  for (const stdout of ["qpdf version 11.9.0\n", "qpdf version 11.9.0 (something)\n"]) {
    const report = await runDoctor({
      ...deps,
      spawn: (cmd) => {
        if (cmd === "qpdf") return { status: 0, stdout, stderr: "" };
        return { status: 0, stdout: "UF_PY_OK 3.12.0\n", stderr: "" };
      },
    });
    const qpdfCheck = report.checks.find((c) => c.id === "deps.qpdf");
    assert.equal(qpdfCheck.status, "ok");
    assert.equal(qpdfCheck.details.version, "11.9.0");
    assert.ok(!JSON.stringify(qpdfCheck).includes("something"));
  }

  const fakeBin = path.join(tmp, "fake-qpdf-bin");
  writeFakeExec(fakeBin, "qpdf", "#!/bin/sh\necho 'qpdf version 1.2garbage'\nexit 0\n");
  const installRes = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--bin-dir", path.join(tmp, "out")], {
    env: { ...env, PATH: `${fakeBin}:${env.PATH}` },
    encoding: "utf8",
    timeout: 20000,
  });
  assert.notEqual(installRes.status, 0);
  assert.match(installRes.stderr + installRes.stdout, /qpdf/);
});

// W2A1-F1: Node.js minimum is >= 22.1.0 (22.0.x rejected by doctor and install.sh)
test("W2A1-F1: doctor and install.sh reject Node.js 22.0.0 and accept 22.1.0+", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorDeps(tmp, env);

  const rejectReport = await runDoctor({ ...deps, nodeVersion: "22.0.0" });
  const rejectCheck = rejectReport.checks.find((c) => c.id === "deps.node");
  assert.equal(rejectCheck.status, "error");
  assert.match(rejectCheck.message, /Node\.js >= 22\.1\.0 is required/);
  assert.ok(rejectCheck.next_steps.some((step) => step.includes("22.1.0")));
  assert.equal(rejectReport.ok, false);

  for (const version of ["22.1.0", "22.22.1", "26.0.0"]) {
    const okReport = await runDoctor({ ...deps, nodeVersion: version });
    const okCheck = okReport.checks.find((c) => c.id === "deps.node");
    assert.equal(okCheck.status, "ok", version);
    assert.match(okCheck.message, />= 22\.1\.0/, version);
  }

  const realNode = process.execPath;
  const makeFakeNode = (version, name) => {
    const binDir = path.join(tmp, name);
    writeFakeExec(
      binDir,
      "node",
      `#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v${version}"; exit 0; fi\nexec "${realNode}" "$@"\n`
    );
    return binDir;
  };

  const rejectBin = makeFakeNode("22.0.0", "fake-node-reject");
  const rejectInstall = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--skip-install", "--bin-dir", path.join(tmp, "reject-out-bin")],
    {
      env: { ...env, PATH: `${rejectBin}:${env.PATH}` },
      encoding: "utf8",
      timeout: 20000,
    }
  );
  assert.notEqual(rejectInstall.status, 0);
  assert.match(rejectInstall.stderr + rejectInstall.stdout, /Node\.js >= 22\.1\.0 is required/);

  const acceptBaseEnv = makeTestEnv(path.join(tmp, "accept"));
  const acceptBin = makeFakeNode("22.1.0", "fake-node-accept");
  const acceptOutBin = path.join(tmp, "accept-out-bin");
  const acceptEnv = installEnv(tmp, acceptBaseEnv, acceptOutBin);
  const acceptInstall = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--skip-install", "--bin-dir", acceptOutBin],
    {
      env: { ...acceptEnv, PATH: `${acceptBin}:${acceptEnv.PATH}` },
      encoding: "utf8",
      timeout: 20000,
    }
  );
  assert.equal(acceptInstall.status, 0, acceptInstall.stderr);
  assert.match(acceptInstall.stdout, /\[OK\] Node\.js v22\.1\.0/);
});
}
