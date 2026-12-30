import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { spawnDedicatedChromium } from "../src/browser/context.mjs";
import { buildMcpConfigSnippet, resolveAllPaths } from "../src/cli/common.mjs";
import { runConfigShow } from "../src/cli/config-cmd.mjs";
import { runCoursesInit } from "../src/cli/courses-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import {
  assertPendingJournalBaseDirMatches,
  loadCourseFolderConfig,
  validatePendingJournalStructure,
} from "../src/core/config.mjs";
import { commitCourseSnapshot } from "../src/core/course-snapshots.mjs";
import { getAuthStatus } from "../src/core/keychain.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { REPO_CONFIG_DIR } from "../src/core/path-guard.mjs";
import { resolveRuntimeConfigPath } from "../src/core/runtime-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const SNAPSHOT_WRITER = path.join(REPO_ROOT, "scripts", "commit-course-snapshot.py");
const LEDGER_WRITER = path.join(REPO_ROOT, "scripts", "commit-ledger.py");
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

// P14R2-F4: dangling .lock symlinks into repository config must be rejected by Node and Python helpers.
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
  const snapshotPython = spawnSync("python3", [SNAPSHOT_WRITER, externalSnapshot], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: env.HOME },
    input: JSON.stringify({
      version: 1,
      revision: 1,
      checked_at: "2026-12-29T00:00:00Z",
      items: {},
    }),
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(snapshotPython.status, 0);
  assert.match(snapshotPython.stderr, /CONFIG_PATH_PROTECTED|symlink|lock/i);
  assert.equal(fs.existsSync(snapshotLockTarget), false);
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
  assert.equal(fs.existsSync(manifestLockTarget), false);
  const ledgerPython = spawnSync("python3", [LEDGER_WRITER, externalManifest], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: env.HOME },
    input: JSON.stringify({
      entries: {},
      previous: {},
      updated_at: "2026-12-29T00:00:00Z",
    }),
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(ledgerPython.status, 0);
  assert.match(ledgerPython.stderr, /CONFIG_PATH_PROTECTED|symlink|lock/i);
  assert.equal(fs.existsSync(manifestLockTarget), false);
  assert.equal(fs.existsSync(externalManifest), false);
});

// P14R2-F5: pending ledger replay must reject destinations inside repository config.
test("P14R2-F5: pending journal validation and commit-ledger refuse repository config destinations", (t) => {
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

  const pythonResult = spawnSync("python3", [LEDGER_WRITER, manifestPath], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: root },
    input: JSON.stringify({
      entries: {},
      previous: {},
      updated_at: "2026-12-29T00:00:00Z",
      root: repoRoot,
    }),
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(pythonResult.status, 0);
  assert.match(pythonResult.stderr, /CONFIG_PATH_PROTECTED|repository config/i);
  assert.equal(fs.existsSync(repoDest), false);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(fs.readFileSync(path.join(pendingDir, "0"), "utf8"), stagedContent);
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
