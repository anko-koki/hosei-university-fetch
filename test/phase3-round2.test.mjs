import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  REPO_CONFIG_DIR,
  REPO_ROOT_DIR,
  canonicalizePathForCheck,
  isRepoConfigPath,
  maskCommandArray,
  withFileLockSync,
} from "../src/cli/common.mjs";
import {
  loadEditableUserRuntime,
  runConfigSet,
  runConfigShow,
} from "../src/cli/config-cmd.mjs";
import { runCoursesAdd, runCoursesInit } from "../src/cli/courses-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import {
  assertPendingJournalBaseDirMatches,
  validateCourseMapCourses,
} from "../src/core/config.mjs";
import { getAuthStatus } from "../src/core/keychain.mjs";
import {
  assertNoPasswordLikeKeys,
  resolveBrowserProfileDir,
} from "../src/core/runtime-config.mjs";
import { readWebClassRoster } from "../src/layers/syllabus.mjs";
import { resolveHoppiiCacheScope } from "../src/sources/hoppii.mjs";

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

// P3R2-F14 (Medium): Installer warns on failing Python even if it prints UF_PY_OK 3.x
test("P3R2-F14: install.sh warns (and continues) on non-zero Python exit even when stdout matches UF_PY_OK", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const fakeBin = path.join(tmp, "bin");
  const badPy = writeFakeExec(fakeBin, "fake-py", "#!/bin/sh\necho 'UF_PY_OK 3.12.1'\nexit 1\n");

  const res = spawnSync("bash", [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", path.join(tmp, "out")], {
    env: { ...env, UNIVERSITY_FETCH_PYTHON: badPy },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[WARN\][^\n]*Python 3\.8\+ failed version verification/);
  assert.match(res.stdout, /read-only CLI/i);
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
