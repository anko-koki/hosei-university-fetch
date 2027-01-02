// Feature-based test suite: phase1to4-integrated-r1.test.mjs + phase1to4-integrated-r2.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAuthCircuitBreaker } from "../src/core/auth-breaker.mjs";
import { buildMcpConfigSnippet, resolveAllPaths } from "../src/cli/common.mjs";
import { runConfigShow } from "../src/cli/config-cmd.mjs";
import { runCoursesInit } from "../src/cli/courses-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import { commitCourseSnapshot, courseSnapshotPath, readCourseSnapshot, resolveSnapshotDir } from "../src/core/course-snapshots.mjs";
import { getAuthStatus, loadCredentials } from "../src/core/keychain.mjs";
import { REPO_CONFIG_DIR } from "../src/core/path-guard.mjs";
import { resolveOciVaultSourceConfig, resolveRuntimeConfigPath } from "../src/core/runtime-config.mjs";
import { createMoodleVpnFallback } from "../src/core/vpn.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import { createHash, randomBytes } from "node:crypto";
import { spawnDedicatedChromium } from "../src/browser/context.mjs";
import { assertPendingJournalBaseDirMatches, loadCourseFolderConfig, validatePendingJournalStructure } from "../src/core/config.mjs";
import { commitLedgerTransaction } from "../src/core/ledger-commit.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";

/* === former phase1to4-integrated-r1.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function makeTmpDir(t, prefix = "uf-p14r1-") {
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

function writeFakeExec(dir, name, content) {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeDoctorEnv(root, env) {
  const fakeChrome = writeFakeExec(path.join(root, "bin"), "chrome", "#!/bin/sh\nexit 0\n");
  const baseDir = path.join(root, "materials");
  const profileDir = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile");
  const manifestPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const courseMapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"),
    JSON.stringify({
      version: 2,
      base_dir: baseDir,
      default_faculty_code: "AK",
      auth: { backend: "none" },
      vpn: { mode: "helper" },
    })
  );
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      courses: [{ canonical_code: "C9001", folder: "Synthetic", keys: ["webclass:C9001"] }],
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
  };
}

// P14R1-F3: course snapshots cannot target repository config/.
test("P14R1-F3: course snapshots reject repository config paths before writes", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const suffix = `${process.pid}-${Date.now()}`;
  const repoManifest = path.join(REPO_CONFIG_DIR, `p14r1-manifest-${suffix}.json`);
  const repoSnapshotDir = path.join(REPO_CONFIG_DIR, `p14r1-snapshots-${suffix}`);
  const repoSnapshotFile = path.join(REPO_CONFIG_DIR, `p14r1-snapshot-${suffix}.json`);
  const beforeEntries = fs.readdirSync(REPO_CONFIG_DIR).sort();

  assert.throws(
    () => resolveSnapshotDir({ ...env, UNIVERSITY_FETCH_MANIFEST_PATH: repoManifest }),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  const course = {
    source: "site",
    course_code: "C9001",
    course_url: "https://example.invalid/course/",
  };
  assert.throws(
    () => courseSnapshotPath(repoSnapshotDir, course),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  await assert.rejects(
    () => readCourseSnapshot(repoSnapshotFile),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  await assert.rejects(
    () =>
      commitCourseSnapshot(
        repoSnapshotFile,
        { version: 1, revision: 1, checked_at: "2026-12-29T00:00:00Z", items: {} },
        { env, pythonBin: "/nonexistent/uf-python" }
      ),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  await assert.rejects(
    () =>
      getCourseUpdates(
        {
          source: "site",
          snapshotDir: repoSnapshotDir,
          manifestPath: path.join(root, "manifest.json"),
          courseMapPath: path.join(root, "course-map.json"),
          env,
          runtimeConfig: {},
          mappings: {},
        },
        { readers: {} }
      ),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );

  // The pure Node snapshot commit refuses repository config paths before any lock/temp/directory write.
  await assert.rejects(
    () =>
      commitCourseSnapshot(
        repoSnapshotFile,
        { version: 1, revision: 1, checked_at: "2026-12-29T00:00:00Z", items: {} },
        { env, pythonBin: "/nonexistent/uf-python" }
      ),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  assert.equal(fs.existsSync(repoSnapshotFile), false);
  assert.equal(fs.existsSync(`${repoSnapshotFile}.lock`), false);
  assert.equal(fs.existsSync(repoSnapshotDir), false);
  assert.equal(fs.existsSync(repoManifest), false);
  assert.deepEqual(fs.readdirSync(REPO_CONFIG_DIR).sort(), beforeEntries);
});

// P14R1-F4: auth circuit breaker rejects repository config state and lock paths.
test("P14R1-F4: auth circuit breaker refuses state and lock paths inside repository config", (t) => {
  const root = makeTmpDir(t);
  const syntheticRepoConfigSubdir = path.join(REPO_CONFIG_DIR, `p14r1-cb-${process.pid}-${Date.now()}`);
  const env = { ...process.env, UNIVERSITY_FETCH_CONFIG_DIR: syntheticRepoConfigSubdir };
  const breaker = createAuthCircuitBreaker({ env });
  for (const call of [
    () => breaker.recordFailure("webclass"),
    () => breaker.getStatus("webclass"),
    () => breaker.assertAllowed("moodle"),
  ]) {
    assert.throws(
      call,
      (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
    );
  }
  assert.equal(fs.existsSync(syntheticRepoConfigSubdir), false);

  const explicitTarget = path.join(REPO_CONFIG_DIR, `p14r1-explicit-cb-${process.pid}-${Date.now()}.json`);
  const explicitBreaker = createAuthCircuitBreaker({
    statePath: explicitTarget,
    env: makeEnv(root),
  });
  assert.throws(
    () => explicitBreaker.recordFailure("moodle"),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  assert.equal(fs.existsSync(explicitTarget), false);
  assert.equal(fs.existsSync(`${explicitTarget}.lock`), false);
});

// P14R1-F8: explicit pythonBin wins over OCI runtime/env configuration.
test("P14R1-F8: explicit pythonBin overrides OCI env and runtime interpreter settings", (t) => {
  const root = makeTmpDir(t);
  const env = {
    ...makeEnv(root),
    UNIVERSITY_FETCH_OCI_PYTHON: "/env/python",
  };
  const runtimeConfig = {
    auth: {
      backend: "oci_vault",
      oci_python: "/runtime/python",
      oci_vault_id: "ocid1.vault.oc1.example.test",
      credentials: {
        webclass: {
          username: "sample-user",
          secret_ocid: "ocid1.vaultsecret.oc1.example.test",
        },
      },
    },
  };
  const cfg = resolveOciVaultSourceConfig("webclass", {
    env,
    runtimeConfig,
    pythonBin: "/explicit/python",
  });
  assert.equal(cfg.pythonBin, "/explicit/python");
  assert.equal(cfg.configured, true);
  assert.equal(
    resolveOciVaultSourceConfig("webclass", { env, runtimeConfig }).pythonBin,
    "/env/python"
  );
  let captured = null;
  const creds = loadCredentials("webclass", {
    backend: "oci_vault",
    env,
    runtimeConfig,
    pythonBin: "/explicit/python",
    exec: (bin, args, opts) => {
      captured = { bin, args, env: opts.env };
      return "synthetic-password-value";
    },
  });
  assert.equal(captured?.bin, "/explicit/python");
  assert.equal(creds?.username, "sample-user");
});

// P14R1-F9: config show does not resurrect file credentials masked by placeholders.
test("P14R1-F9: config show omits file credentials overridden by placeholders while preserving user_overrides", (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  fs.writeFileSync(
    runtimePath,
    JSON.stringify({
      version: 2,
      base_dir: path.join(root, "materials"),
      auth: {
        backend: "oci_vault",
        credentials: {
          webclass: {
            username: "file-user",
            secret_ocid: "ocid1.vaultsecret.oc1.example.file",
          },
        },
      },
    })
  );
  const showEnv = {
    ...env,
    UNIVERSITY_FETCH_WEBCLASS_USERNAME: "<YOUR_WEBCLASS_USERNAME>",
    UNIVERSITY_FETCH_WEBCLASS_SECRET_OCID: "<YOUR_WEBCLASS_SECRET_OCID>",
  };
  const shown = runConfigShow({ env: showEnv, platform: "linux" });
  assert.equal(shown.ok, true);
  assert.equal(shown.effective.auth.credentials?.webclass, undefined);
  const effectiveText = JSON.stringify(shown.effective);
  assert.ok(!effectiveText.includes("file-user"));
  assert.ok(!effectiveText.includes("ocid1.vaultsecret.oc1.example.file"));
  assert.equal(shown.user_overrides.auth.credentials.webclass.username, "file-user");
  assert.equal(
    shown.user_overrides.auth.credentials.webclass.secret_ocid,
    "ocid1.vaultsecret.oc1.example.file"
  );
  const status = getAuthStatus({ env: showEnv, platform: "linux" });
  assert.equal(status.webclass.configured, false);
});

// P14R1-F10: generated MCP snippet carries custom config locations.
test("P14R1-F10: init MCP snippet preserves custom config locations and sanitizes credential URIs", async (t) => {
  const root = makeTmpDir(t);
  const doctorFn = async () => ({
    summary: { ok: 1, warn: 0, error: 0, skipped: 0 },
    checks: [],
  });
  const defaultHome = path.join(root, "default-home");
  fs.mkdirSync(defaultHome, { recursive: true });
  const defaultEnv = {
    HOME: defaultHome,
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CACHE_DIR: path.join(defaultHome, ".cache", "university-fetch"),
  };
  const defaultRes = await runInit({
    env: defaultEnv,
    platform: "linux",
    isTTY: false,
    yes: true,
    facultyCode: "AK",
    baseDir: path.join(root, "default-docs"),
    backend: "none",
    vpnMode: "disabled",
    doctorFn,
    probeMoodle: async () => false,
  });
  assert.equal(defaultRes.ok, true, JSON.stringify(defaultRes));
  assert.deepEqual(defaultRes.mcp_config.mcpServers["university-fetch"].env, {
    UNIVERSITY_FETCH_BROWSER_TRANSPORT: "pipe",
  });

  const customConfigDir = path.join(root, "custom-config");
  const customRuntime = path.join(root, "custom-runtime.json");
  const customCourseMap = path.join(root, "custom-course-map.json");
  const customEnv = {
    HOME: path.join(root, "custom-home"),
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: customConfigDir,
    UNIVERSITY_FETCH_RUNTIME_CONFIG: customRuntime,
    UNIVERSITY_FETCH_COURSE_MAP: customCourseMap,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(root, "custom-cache"),
  };
  fs.mkdirSync(customEnv.HOME, { recursive: true });
  const customRes = await runInit({
    env: customEnv,
    platform: "linux",
    isTTY: false,
    yes: true,
    facultyCode: "AK",
    baseDir: path.join(root, "custom-docs"),
    backend: "none",
    vpnMode: "disabled",
    doctorFn,
    probeMoodle: async () => false,
  });
  assert.equal(customRes.ok, true, JSON.stringify(customRes));
  const snippetEnv = customRes.mcp_config.mcpServers["university-fetch"].env;
  assert.equal(snippetEnv.UNIVERSITY_FETCH_BROWSER_TRANSPORT, "pipe");
  assert.equal(snippetEnv.UNIVERSITY_FETCH_CONFIG_DIR, customConfigDir);
  assert.equal(snippetEnv.UNIVERSITY_FETCH_RUNTIME_CONFIG, customRuntime);
  assert.equal(snippetEnv.UNIVERSITY_FETCH_COURSE_MAP, customCourseMap);

  const secretRuntime = path.join(
    root,
    "https://synthetic:CANARY_F10_CREDENTIAL@example.invalid",
    "runtime.json"
  );
  const sanitized = buildMcpConfigSnippet({
    env: { HOME: customEnv.HOME, UNIVERSITY_FETCH_RUNTIME_CONFIG: secretRuntime },
  });
  assert.ok(!JSON.stringify(sanitized).includes("CANARY_F10_CREDENTIAL"));
});

// P14R1-F11: installer error paths do not disclose raw args/output or query secrets.
test("P14R1-F11: install.sh sanitizes unknown options, Python probe output, and query parameters", (t) => {
  const root = makeTmpDir(t);
  const baseEnv = makeEnv(root);

  const unknown = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--unknown-option=CANARY_UNKNOWN_FLAG_SECRET"],
    { env: { ...baseEnv }, encoding: "utf8", timeout: 15000 }
  );
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown option\. Run with --help for usage\./);
  assert.ok(!unknown.stderr.includes("CANARY_UNKNOWN_FLAG_SECRET"));
  assert.ok(!unknown.stdout.includes("CANARY_UNKNOWN_FLAG_SECRET"));

  const fakePy = writeFakeExec(
    path.join(root, "fake-bin"),
    "bad-py",
    "#!/bin/sh\necho 'UF_PY_OK 3.12.3 CANARY_PY_PROBE_SECRET'\nexit 0\n"
  );
  const binDir1 = path.join(root, "bin-1");
  const pyResult = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", binDir1],
    {
      env: {
        ...baseEnv,
        UNIVERSITY_FETCH_PYTHON: fakePy,
        UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault",
      },
      encoding: "utf8",
      timeout: 30000,
    }
  );
  assert.equal(pyResult.status, 0, pyResult.stderr);
  assert.match(pyResult.stdout, /^\[WARN\] Python 3\.8\+/m);
  assert.ok(!pyResult.stdout.includes("[OK] Python"));
  assert.equal(pyResult.stderr.trim(), "", "Python notice must not be duplicated on stderr");
  assert.ok(!pyResult.stdout.includes("CANARY_PY_PROBE_SECRET"));
  assert.ok(!pyResult.stderr.includes("CANARY_PY_PROBE_SECRET"));

  const queryPython = path.join(
    root,
    "missing-python?token=CANARY_QUERY_TOKEN_SECRET&password=CANARY_QUERY_PASSWORD_SECRET&key=CANARY_QUERY_KEY_SECRET&auth=CANARY_QUERY_AUTH_SECRET"
  );
  const binDir2 = path.join(root, "bin-2");
  const queryResult = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--skip-install", "--skip-browser", "--bin-dir", binDir2],
    {
      env: {
        ...baseEnv,
        UNIVERSITY_FETCH_PYTHON: queryPython,
        UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault",
      },
      encoding: "utf8",
      timeout: 30000,
    }
  );
  assert.equal(queryResult.status, 0, queryResult.stderr);
  assert.match(queryResult.stdout, /^\[WARN\] Python 3\.8\+/m);
  assert.ok(!queryResult.stdout.includes("[OK] Python"));
  assert.equal(queryResult.stderr.trim(), "", "Python notice must not be duplicated on stderr");
  for (const canary of [
    "CANARY_QUERY_TOKEN_SECRET",
    "CANARY_QUERY_PASSWORD_SECRET",
    "CANARY_QUERY_KEY_SECRET",
    "CANARY_QUERY_AUTH_SECRET",
  ]) {
    assert.ok(!queryResult.stdout.includes(canary), `install.sh stdout leaked ${canary}`);
    assert.ok(!queryResult.stderr.includes(canary), `install.sh stderr leaked ${canary}`);
  }
});

// P14R1-F12: interactive course discovery prompts redact credential URIs.
test("P14R1-F12: courses init prompts redact credential-bearing discovered course names", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const baseDir = path.join(root, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = path.join(root, "course-map.json");
  const prompts = [];
  const res = await runCoursesInit({
    source: "webclass",
    env,
    platform: "linux",
    isTTY: true,
    courseMapPath,
    baseDir,
    stderr: { write: () => {} },
    promptFn: async (question) => {
      prompts.push(question);
      return prompts.length === 1 ? "y" : "";
    },
    listCoursesFn: async () => ({
      courses: [
        {
          source: "webclass",
          course_code: "C9001",
          course_name: "https://synthetic:CANARY_F12_COURSE@example.invalid/course",
        },
      ],
      warnings: [],
    }),
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(prompts.length >= 2);
  for (const prompt of prompts) {
    assert.ok(!prompt.includes("CANARY_F12_COURSE"), `prompt leaked credential: ${prompt}`);
  }
  assert.ok(!JSON.stringify(res).includes("CANARY_F12_COURSE"));
  const saved = JSON.parse(fs.readFileSync(courseMapPath, "utf8"));
  assert.ok(saved.courses.length >= 1);
  for (const course of saved.courses) {
    assert.ok(!String(course.folder || "").includes("CANARY_F12_COURSE"));
  }
});

// P14R1-F13: doctor reports an open VPN helper circuit breaker as unhealthy.
test("P14R1-F13: doctor does not report an open circuit breaker as healthy", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const deps = makeDoctorEnv(root, env);
  const openBreaker = {
    open: true,
    storageError: false,
    consecutiveFailures: 3,
    threshold: 3,
    cooldownSeconds: 900,
    openUntil: "2026-12-29T00:15:00Z",
    remainingSeconds: 900,
  };
  const unreachableReport = await runDoctor({
    ...deps,
    vpnMode: "helper",
    probeMoodle: async () => false,
    checkHelper: async () => ({
      running: true,
      state: "disconnected",
      supportsOwnedStop: false,
      circuitBreaker: openBreaker,
    }),
  });
  const helperCheck = unreachableReport.checks.find((check) => check.id === "vpn.helper");
  assert.ok(helperCheck);
  assert.notEqual(helperCheck.status, "ok");
  assert.equal(helperCheck.status, "error");
  assert.equal(helperCheck.details?.circuit_breaker_open, true);
  assert.ok(helperCheck.next_steps.length > 0);
  assert.ok(helperCheck.next_steps.some((step) => /cooldown|credential|helper/i.test(step)));

  const reachableReport = await runDoctor({
    ...deps,
    vpnMode: "helper",
    probeMoodle: async () => true,
    checkHelper: async () => ({
      running: true,
      state: "disconnected",
      supportsOwnedStop: false,
      circuitBreaker: openBreaker,
    }),
  });
  const reachableHelperCheck = reachableReport.checks.find((check) => check.id === "vpn.helper");
  assert.equal(reachableHelperCheck.status, "warn");
  assert.ok(reachableHelperCheck.next_steps.length > 0);
});

// P14R1-F14: Linux start requests omit administrator-managed gateway fields.
test("P14R1-F14: Linux VPN helper start request omits gateway host and port", async (t) => {
  let active = false;
  let launched = false;
  let launchParams = null;
  const handle = {
    isAlive: () => active,
    detach: () => {
      active = false;
    },
    destroy: () => {},
    async stop() {
      active = false;
      return { stopped: true };
    },
  };
  const helperClient = {
    async getStatus() {
      const status = active
        ? {
            running: true,
            state: "connected",
            activeSession: true,
            owner: "university-fetch",
            clients: null,
          }
        : {
            running: true,
            state: "disconnected",
            activeSession: false,
            owner: null,
            clients: null,
          };
      return {
        version: "test",
        capabilities: ["stop_owned", "attach", "circuit_breaker", "vault_credentials"],
        supportsOwnedStop: true,
        supportsAttach: true,
        supportsVaultCredentials: true,
        cleanupFailed: false,
        lastError: null,
        ...status,
      };
    },
    launch({ params, onStarted, onLog }) {
      launchParams = params;
      active = true;
      launched = true;
      queueMicrotask(() => {
        onStarted();
        onLog("Tunnel is up and running.");
      });
      return handle;
    },
    async attach() {
      throw new Error("attach should not be requested for an owned session");
    },
  };
  const vpn = createMoodleVpnFallback({
    helperClient,
    platform: "linux",
    vpnMode: "helper",
    probe: async () => launched,
    wait: async (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    connectTimeoutMs: 1000,
    probeIntervalMs: 5,
    idleTimeoutMs: 0,
  });
  try {
    const result = await vpn.withMoodleFallback(async () => "synthetic-ok");
    assert.equal(result, "synthetic-ok");
    assert.ok(launchParams, "Linux helper should have been launched");
    assert.equal(Object.hasOwn(launchParams, "host"), false);
    assert.equal(Object.hasOwn(launchParams, "port"), false);
  } finally {
    await vpn.close?.();
  }
});
}

/* === former phase1to4-integrated-r2.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function makeTmpDir(t, prefix = "uf-p14r2-") {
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

function writeFakeExec(dir, name, content) {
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

function makeDoctorEnv(root, env) {
  const fakeChrome = writeFakeExec(path.join(root, "bin"), "chrome", "#!/bin/sh\nexit 0\n");
  const baseDir = path.join(root, "materials");
  const profileDir = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile");
  const manifestPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const courseMapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"),
    JSON.stringify({
      version: 2,
      base_dir: baseDir,
      default_faculty_code: "AK",
      auth: { backend: "none" },
      vpn: { mode: "helper" },
    })
  );
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      courses: [{ canonical_code: "C9202", folder: "Synthetic", keys: ["webclass:C9202"] }],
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
  };
}

// P14R2-F2: browser marker files must refuse repository symlinks and remain atomic/private.
test("P14R2-F2: browser launch refuses symlinked pid/mode markers pointing into repository config", async (t) => {
  const root = makeTmpDir(t);
  const sentinelPath = path.join(
    REPO_CONFIG_DIR,
    `.p14r2-browser-sentinel-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`
  );
  const sentinelContent = "SYNTHETIC_BROWSER_SENTINEL_CONTENT\n";
  fs.writeFileSync(sentinelPath, sentinelContent, { mode: 0o644 });
  fs.chmodSync(sentinelPath, 0o644);
  t.after(() => {
    try {
      fs.rmSync(sentinelPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
  });
  const originalMode = fs.statSync(sentinelPath).mode & 0o777;

  for (const markerName of [".university-fetch-browser.mode", ".university-fetch-browser.pid"]) {
    const profileDir = path.join(root, markerName.replace(/^\./, ""));
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const markerPath = path.join(profileDir, markerName);
    fs.symlinkSync(sentinelPath, markerPath);
    await assert.rejects(
      () => spawnDedicatedChromium({ profileDir, port: 19999, env: {} }),
      (err) => err.code === "INVALID_ARGUMENT" && /symlink|repository config/i.test(err.message)
    );
    assert.equal(fs.readFileSync(sentinelPath, "utf8"), sentinelContent);
    assert.equal(fs.statSync(sentinelPath).mode & 0o777, originalMode);
    assert.equal(fs.lstatSync(markerPath).isSymbolicLink(), true);
    assert.equal(fs.readdirSync(profileDir).filter((name) => name.includes(".tmp")).length, 0);
  }

  await assert.rejects(
    () => spawnDedicatedChromium({ profileDir: REPO_CONFIG_DIR, port: 19999, env: {} }),
    (err) => err.code === "INVALID_ARGUMENT" && /repository config/i.test(err.message)
  );
  assert.equal(fs.readFileSync(sentinelPath, "utf8"), sentinelContent);
  assert.equal(fs.statSync(sentinelPath).mode & 0o777, originalMode);
});

// P14R2-F4: dangling .lock symlinks into repository config must be rejected by the Node helpers.
test("P14R2-F4: snapshot and ledger lock symlinks cannot create files inside repository config", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const snapshotLockTarget = path.join(REPO_CONFIG_DIR, `.p14r2-snapshot-lock-target-${suffix}`);
  const manifestLockTarget = path.join(REPO_CONFIG_DIR, `.p14r2-manifest-lock-target-${suffix}`);
  t.after(() => {
    for (const target of [snapshotLockTarget, manifestLockTarget]) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  });

  const externalSnapshot = path.join(root, "external-snapshot.json");
  const snapshotLockLink = `${externalSnapshot}.lock`;
  fs.symlinkSync(snapshotLockTarget, snapshotLockLink);
  await assert.rejects(
    () =>
      commitCourseSnapshot(
        externalSnapshot,
        { version: 1, revision: 1, checked_at: "2026-12-29T00:00:00Z", items: {} },
        { env, pythonBin: "python3" }
      ),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  assert.equal(fs.existsSync(snapshotLockTarget), false);
  assert.equal(fs.lstatSync(snapshotLockLink).isSymbolicLink(), true);
  assert.equal(fs.existsSync(externalSnapshot), false);

  const externalManifest = path.join(root, "external-manifest.json");
  const manifestLockLink = `${externalManifest}.lock`;
  fs.symlinkSync(manifestLockTarget, manifestLockLink);
  const ledger = loadLedger(externalManifest, { env });
  recordFetchedItem(ledger, {
    item_id: "synthetic-p14r2-f4",
    source: "webclass",
    title: "Synthetic",
    artifacts: [],
  });
  assert.throws(
    () => saveLedger(ledger, {}, { env }),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  assert.throws(
    () =>
      commitLedgerTransaction(externalManifest, {
        entries: {},
        previous: {},
        updated_at: "2026-12-29T00:00:00Z",
      }, { env }),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  assert.equal(fs.existsSync(manifestLockTarget), false);
  assert.equal(fs.lstatSync(manifestLockLink).isSymbolicLink(), true);
  assert.equal(fs.existsSync(externalManifest), false);
});

// P14R2-F5: pending ledger replay must reject destinations inside repository config.
test("P14R2-F5: pending journal validation and the Node ledger commit refuse repository config destinations", (t) => {
  const root = makeTmpDir(t);
  const repoRoot = fs.realpathSync(REPO_ROOT);
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const repoDest = path.join(REPO_CONFIG_DIR, `.p14r2-pending-target-${suffix}.txt`);
  const manifestPath = path.join(root, "manifest.json");
  const pendingDir = `${manifestPath}.pending`;
  t.after(() => {
    try {
      fs.rmSync(repoDest, { force: true });
    } catch {
      // ignore cleanup failure
    }
  });
  fs.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
  const stagedContent = "SYNTHETIC_PENDING_STAGED_PAYLOAD";
  fs.writeFileSync(path.join(pendingDir, "0"), stagedContent, { mode: 0o600 });
  const stagedSha = createHash("sha256").update(stagedContent).digest("hex");
  fs.writeFileSync(
    path.join(pendingDir, "transaction.json"),
    JSON.stringify({
      root: repoRoot,
      updated_at: "2026-12-29T00:00:00Z",
      entries: {},
      files: [{ src: "0", dest: repoDest, sha256: stagedSha }],
    })
  );

  assert.throws(
    () => validatePendingJournalStructure(manifestPath),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  assert.throws(
    () => assertPendingJournalBaseDirMatches(manifestPath, repoRoot),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );

  assert.throws(
    () =>
      commitLedgerTransaction(manifestPath, {
        entries: {},
        previous: {},
        updated_at: "2026-12-29T00:00:00Z",
        root: repoRoot,
      }, { env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: root } }),
    (err) => err.code === "INVALID_ARGUMENT" && /CONFIG_PATH_PROTECTED|repository config/i.test(err.message)
  );
  assert.equal(fs.existsSync(repoDest), false);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(fs.existsSync(`${manifestPath}.lock`), false);
  assert.equal(fs.readFileSync(path.join(pendingDir, "0"), "utf8"), stagedContent);
  assert.equal(fs.existsSync(path.join(pendingDir, "transaction.json")), true);
});

// P14R2-F6: generated MCP course-map environment override is consumed by production config loading.
test("P14R2-F6: MCP snippet UNIVERSITY_FETCH_COURSE_MAP loads the exact external course map", (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const externalMap = path.join(root, "external-course-map.json");
  const mapData = {
    version: 1,
    base_dir: path.join(root, "materials"),
    courses: [{ canonical_code: "C9204", folder: "Synthetic F6", keys: ["webclass:C9204"] }],
  };
  fs.writeFileSync(externalMap, JSON.stringify(mapData));
  const snippet = buildMcpConfigSnippet({
    env: { ...env, UNIVERSITY_FETCH_COURSE_MAP: externalMap },
  });
  assert.equal(
    snippet.mcpServers["university-fetch"].env.UNIVERSITY_FETCH_COURSE_MAP,
    externalMap
  );
  const loaded = loadCourseFolderConfig(undefined, {
    env: snippet.mcpServers["university-fetch"].env,
  });
  assert.equal(loaded.path, externalMap);
  assert.equal(loaded.baseDir, mapData.base_dir);
  assert.equal(loaded.courses.length, 1);
  assert.equal(loaded.courses[0].folder, "Synthetic F6");

  const trimmed = loadCourseFolderConfig(undefined, {
    env: { ...env, UNIVERSITY_FETCH_COURSE_MAP: `  ${externalMap}  ` },
  });
  assert.equal(trimmed.path, externalMap);
  const explicitMap = path.join(root, "explicit-course-map.json");
  fs.writeFileSync(
    explicitMap,
    JSON.stringify({ ...mapData, courses: [{ canonical_code: "C9205", folder: "Synthetic Explicit", keys: ["webclass:C9205"] }] })
  );
  const explicitLoaded = loadCourseFolderConfig(explicitMap, {
    env: { ...env, UNIVERSITY_FETCH_COURSE_MAP: externalMap },
  });
  assert.equal(explicitLoaded.path, explicitMap);
  assert.equal(explicitLoaded.courses[0].folder, "Synthetic Explicit");

  assert.throws(
    () =>
      loadCourseFolderConfig(undefined, {
        env: { ...env, UNIVERSITY_FETCH_COURSE_MAP: `${externalMap}\ninvalid` },
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  const paths = resolveAllPaths({
    env: { ...env, UNIVERSITY_FETCH_COURSE_MAP: externalMap },
    runtimeConfig: {},
  });
  assert.equal(paths.course_map.active, externalMap);
  assert.equal(paths.course_map.merged, undefined);
});

// P14R2-F7: MCP snippet preserves explicit home-based runtime path when config dir changes.
test("P14R2-F7: MCP snippet keeps explicit home-based runtime config with a custom config dir", (t) => {
  const root = makeTmpDir(t);
  const home = path.join(root, "home");
  const customConfigDir = path.join(root, "custom-config");
  const homeRuntime = path.join(home, ".config", "university-fetch", "runtime.json");
  const homeCourseMap = path.join(home, ".config", "university-fetch", "course-folders.json");
  fs.mkdirSync(home, { recursive: true });
  const env = {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: customConfigDir,
    UNIVERSITY_FETCH_RUNTIME_CONFIG: homeRuntime,
    UNIVERSITY_FETCH_COURSE_MAP: homeCourseMap,
  };
  const snippet = buildMcpConfigSnippet({ env });
  const snippetEnv = snippet.mcpServers["university-fetch"].env;
  assert.equal(snippetEnv.UNIVERSITY_FETCH_CONFIG_DIR, customConfigDir);
  assert.equal(snippetEnv.UNIVERSITY_FETCH_RUNTIME_CONFIG, homeRuntime);
  assert.equal(snippetEnv.UNIVERSITY_FETCH_COURSE_MAP, homeCourseMap);
  assert.equal(resolveRuntimeConfigPath({ env: snippetEnv }), homeRuntime);
  assert.equal(resolveRuntimeConfigPath(snippetEnv), homeRuntime);
});

// P14R2-F8: lower-priority placeholders must not hide valid effective env credentials.
test("P14R2-F8: config show preserves valid env credentials over runtime placeholders while masking placeholders per field", (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const baseDir = path.join(root, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(
    runtimePath,
    JSON.stringify({
      version: 2,
      base_dir: baseDir,
      auth: {
        backend: "oci_vault",
        oci_vault_id: "<YOUR_OCI_VAULT_ID>",
        credentials: {
          webclass: {
            username: "<YOUR_WEBCLASS_USERNAME>",
            secret_ocid: "<YOUR_WEBCLASS_SECRET_OCID>",
          },
          moodle: {
            username: "<YOUR_MOODLE_USERNAME>",
            secret_ocid: "<YOUR_MOODLE_SECRET_OCID>",
          },
        },
      },
    })
  );
  const envOverrides = {
    ...env,
    UNIVERSITY_FETCH_WEBCLASS_USERNAME: "synthetic-env-webclass-user",
    UNIVERSITY_FETCH_WEBCLASS_SECRET_OCID: "ocid1.vaultsecret.oc1.example.envwebclass",
    UNIVERSITY_FETCH_MOODLE_USERNAME: "synthetic-env-moodle-user",
    UNIVERSITY_FETCH_MOODLE_SECRET_OCID: "ocid1.vaultsecret.oc1.example.envmoodle",
    UNIVERSITY_FETCH_OCI_VAULT_ID: "ocid1.vault.oc1.example.envvault",
  };
  const status = getAuthStatus({ env: envOverrides, platform: "linux" });
  assert.equal(status.webclass.configured, true);
  assert.equal(status.webclass.username, "synthetic-env-webclass-user");
  assert.equal(status.moodle.configured, true);
  assert.equal(status.moodle.username, "synthetic-env-moodle-user");

  const shown = runConfigShow({ env: envOverrides, platform: "linux" });
  assert.equal(shown.ok, true);
  const effectiveText = JSON.stringify(shown.effective);
  assert.ok(!effectiveText.includes("<YOUR_"));
  assert.equal(shown.effective.auth.credentials.webclass.username, "synthetic-env-webclass-user");
  assert.equal(
    shown.effective.auth.credentials.webclass.secret_ocid,
    "ocid1.vaultsecret.oc1.example.envwebclass"
  );
  assert.equal(shown.effective.auth.credentials.webclass.vault_id, "ocid1.vault.oc1.example.envvault");
  assert.equal(shown.effective.auth.credentials.moodle.username, "synthetic-env-moodle-user");
  assert.equal(
    shown.effective.auth.credentials.moodle.secret_ocid,
    "ocid1.vaultsecret.oc1.example.envmoodle"
  );
  assert.equal(
    shown.user_overrides.auth.credentials.webclass.username,
    "<YOUR_WEBCLASS_USERNAME>"
  );
  assert.equal(
    shown.user_overrides.auth.credentials.webclass.secret_ocid,
    "<YOUR_WEBCLASS_SECRET_OCID>"
  );

  // Valid env username remains visible even when the lower-priority secret field is a placeholder.
  const partial = runConfigShow({
    env: {
      ...env,
      UNIVERSITY_FETCH_WEBCLASS_USERNAME: "synthetic-env-webclass-only",
    },
    platform: "linux",
  });
  assert.equal(
    partial.effective.auth.credentials.webclass.username,
    "synthetic-env-webclass-only"
  );
  assert.equal(partial.effective.auth.credentials.webclass.secret_ocid, undefined);
});

// P14R2-F9: installer protected-path errors never echo query-parameter secrets.
test("P14R2-F9: install.sh protected-path rejection hides query-parameter secrets", (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const secretMarker = "SYNTHETIC_F9_QUERY_SECRET_MARKER";
  const blockedBinDir = path.join(
    REPO_CONFIG_DIR,
    `p14r2-bin-${process.pid}-${Date.now()}?token=${secretMarker}`
  );
  const playwrightBrowsers = playwrightBrowsersPath();
  const result = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--skip-install", "--bin-dir", blockedBinDir],
    {
      env: { ...env, PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsers },
      encoding: "utf8",
      timeout: 30000,
    }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to use BIN_DIR inside repository config/);
  assert.ok(!result.stderr.includes(secretMarker), "stderr leaked query secret");
  assert.ok(!result.stdout.includes(secretMarker), "stdout leaked query secret");
  assert.equal(fs.existsSync(blockedBinDir), false);
});

// P14R2-F10: interactive discovery persists only redacted course names.
test("P14R2-F10: courses init never persists credential-bearing discovered names for new or updated rows", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const baseDir = path.join(root, "materials");
  fs.mkdirSync(baseDir, { recursive: true });

  const newMapPath = path.join(root, "new-course-map.json");
  let newPrompts = 0;
  const newRun = await runCoursesInit({
    source: "webclass",
    env,
    platform: "linux",
    isTTY: true,
    courseMapPath: newMapPath,
    baseDir,
    stderr: { write: () => {} },
    promptFn: async () => {
      newPrompts += 1;
      return newPrompts === 1 ? "y" : "";
    },
    listCoursesFn: async () => ({
      courses: [
        {
          source: "webclass",
          course_code: "C9206",
          course_name: "https://synthetic:CANARY_F10_NEW_SECRET@example.invalid/course",
        },
      ],
      warnings: [],
    }),
  });
  assert.equal(newRun.ok, true, JSON.stringify(newRun));
  const newSavedText = fs.readFileSync(newMapPath, "utf8");
  assert.ok(!newSavedText.includes("CANARY_F10_NEW_SECRET"));
  const newSaved = JSON.parse(newSavedText);
  assert.equal(newSaved.courses.length, 1);
  assert.equal(Array.isArray(newSaved.courses[0].names), true);
  assert.ok(newSaved.courses[0].names.some((name) => name.includes("https://example.invalid/course")));

  const updateMapPath = path.join(root, "update-course-map.json");
  fs.writeFileSync(
    updateMapPath,
    JSON.stringify({
      version: 1,
      base_dir: baseDir,
      courses: [
        {
          canonical_code: "C9207",
          folder: "Existing Synthetic Folder",
          keys: ["webclass:C9207"],
          names: ["Existing Safe Course Name"],
        },
      ],
    })
  );
  let updatePrompts = 0;
  const updateRun = await runCoursesInit({
    source: "webclass",
    env,
    platform: "linux",
    isTTY: true,
    courseMapPath: updateMapPath,
    baseDir,
    stderr: { write: () => {} },
    promptFn: async () => {
      updatePrompts += 1;
      return updatePrompts === 1 ? "y" : "";
    },
    listCoursesFn: async () => ({
      courses: [
        {
          source: "webclass",
          course_code: "C9207",
          course_name: "https://synthetic:CANARY_F10_UPDATE_SECRET@example.invalid/course",
        },
      ],
      warnings: [],
    }),
  });
  assert.equal(updateRun.ok, true, JSON.stringify(updateRun));
  assert.equal(updateRun.updated, 1);
  const updateSavedText = fs.readFileSync(updateMapPath, "utf8");
  assert.ok(!updateSavedText.includes("CANARY_F10_UPDATE_SECRET"));
  const updateSaved = JSON.parse(updateSavedText);
  assert.equal(updateSaved.courses.length, 1);
  assert.equal(updateSaved.courses[0].folder, "Existing Synthetic Folder");
  assert.ok(updateSaved.courses[0].names.includes("Existing Safe Course Name"));
  assert.ok(updateSaved.courses[0].names.some((name) => name.includes("https://example.invalid/course")));
});

// P14R2-F12: repo-config snapshot default must not crash imports of unrelated CLI commands.
test("P14R2-F12: doctor --pretty works when config dir points at repository config", (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const result = spawnSync(process.execPath, [CLI_PATH, "doctor", "--pretty"], {
    env: {
      ...env,
      UNIVERSITY_FETCH_CONFIG_DIR: REPO_CONFIG_DIR,
      UNIVERSITY_FETCH_CACHE_DIR: path.join(root, "cache"),
    },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.ok(result.stdout.trim().startsWith("{"), `expected JSON report stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch (err) {
    assert.fail(`doctor --pretty did not emit valid JSON: ${err.message}\n${result.stdout}\n${result.stderr}`);
  }
  assert.equal(typeof report, "object");
  assert.ok(Array.isArray(report.checks));
  assert.ok(report.checks.length > 0);
  assert.ok(!/ERR_MODULE_NOT_FOUND|CONFIG_PATH_PROTECTED/.test(result.stderr));
});

// P14R2-F13: doctor includes breaker cooldown and credential remediation for error-state auth failures.
test("P14R2-F13: doctor reports open breaker remediation alongside VPN helper error state", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const deps = makeDoctorEnv(root, env);
  const openBreaker = {
    open: true,
    storageError: false,
    consecutiveFailures: 3,
    threshold: 3,
    cooldownSeconds: 900,
    openUntil: "2026-12-29T00:15:00Z",
    remainingSeconds: 900,
  };
  const report = await runDoctor({
    ...deps,
    vpnMode: "helper",
    probeMoodle: async () => false,
    checkHelper: async () => ({
      running: true,
      state: "error",
      cleanupFailed: false,
      supportsOwnedStop: false,
      circuitBreaker: openBreaker,
    }),
  });
  const helperCheck = report.checks.find((check) => check.id === "vpn.helper");
  assert.ok(helperCheck);
  assert.equal(helperCheck.status, "error");
  assert.equal(helperCheck.details?.circuit_breaker_open, true);
  assert.equal(helperCheck.details?.remaining_seconds, 900);
  assert.equal(helperCheck.details?.open_until, "2026-12-29T00:15:00Z");
  assert.ok(helperCheck.next_steps.some((step) => /cooldown/i.test(step)), helperCheck.next_steps);
  assert.ok(helperCheck.next_steps.some((step) => /credential/i.test(step)), helperCheck.next_steps);
  assert.ok(report.next_steps.some((step) => /cooldown/i.test(step)));
  assert.ok(report.next_steps.some((step) => /credential/i.test(step)));

  const cleanupReport = await runDoctor({
    ...deps,
    vpnMode: "helper",
    probeMoodle: async () => false,
    checkHelper: async () => ({
      running: true,
      state: "error",
      cleanupFailed: true,
      supportsOwnedStop: false,
      circuitBreaker: openBreaker,
    }),
  });
  const cleanupCheck = cleanupReport.checks.find((check) => check.id === "vpn.helper");
  assert.equal(cleanupCheck.status, "error");
  assert.match(cleanupCheck.message, /cleanup/i);
  assert.equal(cleanupCheck.details?.cleanup_failed, true);
});
}
