// Feature-based test suite: phase1to4-integrated-r3.test.mjs + phase1to4-integrated-r4.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildMcpConfigSnippet, resolvePersistentBaseDir } from "../src/cli/common.mjs";
import { runConfigSet, runConfigShow, runConfigUnset } from "../src/cli/config-cmd.mjs";
import { runCoursesAdd, runCoursesInit } from "../src/cli/courses-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import { assertPendingJournalBaseDirMatches, loadCourseFolderConfig, validatePendingJournalStructure } from "../src/core/config.mjs";
import { commitLedgerTransaction } from "../src/core/ledger-commit.mjs";
import { loadRuntimeConfig } from "../src/core/runtime-config.mjs";
import { REPO_CONFIG_DIR } from "../src/core/path-guard.mjs";

/* === former phase1to4-integrated-r3.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

function makeTmpDir(t, prefix = "uf-p14r3-") {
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

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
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

function makeDoctorDeps(root, env) {
  const fakeChrome = writeFakeExec(path.join(root, "bin"), "chrome", "#!/bin/sh\nexit 0\n");
  const profileDir = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile");
  const manifestPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const defaultRuntimeBase = path.join(root, "default-runtime-materials");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(defaultRuntimeBase, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: defaultRuntimeBase,
    default_faculty_code: "AK",
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json"), {
    version: 1,
    base_dir: path.join(root, "default-user-materials"),
    courses: [],
  });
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
    manifestPath,
    profileDir,
  };
}

// P14R3-F1: pending journal artifact metadata referencing repository config/ is rejected in Node validators and the ledger commit.
test("P14R3-F1: pending journal artifact paths in repository config/ are rejected everywhere", (t) => {
  const root = makeTmpDir(t);
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const protectedRepoPath = path.join(REPO_CONFIG_DIR, `.p14r3-synthetic-${suffix}.json`);
  const outsideArtifact = path.join(root, "outside", "bundle.zip");
  const scenarios = [
    {
      name: "empty-files-ordinary-artifact",
      makeEntries: () => ({
        "synthetic-item-1": {
          item_id: "synthetic-item-1",
          artifacts: [
            {
              name: "synthetic.pdf",
              path: protectedRepoPath,
              sha256: createHash("sha256").update("synthetic-artifact-1").digest("hex"),
              size: 19,
            },
          ],
        },
      }),
    },
    {
      name: "extracted-member",
      makeEntries: () => ({
        "synthetic-item-2": {
          item_id: "synthetic-item-2",
          artifacts: [
            {
              name: "bundle.zip",
              path: outsideArtifact,
              sha256: createHash("sha256").update("synthetic-artifact-2").digest("hex"),
              size: 20,
              extracted_files: [
                {
                  name: "member.txt",
                  path: protectedRepoPath,
                  sha256: createHash("sha256").update("synthetic-member-2").digest("hex"),
                  size: 18,
                },
              ],
            },
          ],
        },
      }),
    },
    {
      name: "unavailable-entry",
      makeEntries: () => ({
        "synthetic-item-3": {
          item_id: "synthetic-item-3",
          status: "unavailable",
          artifacts: [
            {
              name: "synthetic.pdf",
              path: protectedRepoPath,
              sha256: createHash("sha256").update("synthetic-artifact-3").digest("hex"),
              size: 19,
            },
          ],
        },
      }),
    },
  ];

  for (const scenario of scenarios) {
    const caseRoot = path.join(root, scenario.name);
    fs.mkdirSync(caseRoot, { recursive: true });
    const manifestPath = path.join(caseRoot, "manifest.json");
    const pendingDir = `${manifestPath}.pending`;
    fs.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
    writeJson(path.join(pendingDir, "transaction.json"), {
      root: caseRoot,
      updated_at: "2026-12-29T00:00:00Z",
      entries: scenario.makeEntries(),
      files: [],
    });
    const originalManifest = `${JSON.stringify({ version: 1, entries: {} }, null, 2)}\n`;
    fs.writeFileSync(manifestPath, originalManifest, { mode: 0o600 });

    for (const nodeCheck of [
      () => validatePendingJournalStructure(manifestPath),
      () => assertPendingJournalBaseDirMatches(manifestPath, caseRoot),
    ]) {
      assert.throws(
        nodeCheck,
        (err) =>
          err.code === "INVALID_ARGUMENT" &&
          /CONFIG_PATH_PROTECTED|repository config/i.test(err.message),
        `${scenario.name} must be rejected by Node pending journal validation`
      );
    }
    assert.equal(fs.readFileSync(manifestPath, "utf8"), originalManifest);

    assert.throws(
      () =>
        commitLedgerTransaction(manifestPath, {
          root: caseRoot,
          entries: {},
          previous: {},
          updated_at: "2026-12-29T00:00:00Z",
        }, { env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: caseRoot } }),
      (err) =>
        err.code === "INVALID_ARGUMENT" &&
        /CONFIG_PATH_PROTECTED|repository config/i.test(err.message),
      `${scenario.name} must be rejected by the Node ledger commit`
    );
    assert.equal(fs.existsSync(`${manifestPath}.lock`), false);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), originalManifest);
    assert.equal(fs.existsSync(path.join(pendingDir, "transaction.json")), true);
  }
  assert.equal(fs.existsSync(protectedRepoPath), false);
});

// P14R3-F2: courses add writes to the active UNIVERSITY_FETCH_COURSE_MAP file.
test("P14R3-F2: courses add writes UNIVERSITY_FETCH_COURSE_MAP active map instead of default user map", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const activeMap = path.join(root, "external", "active-course-map.json");
  const defaultUserMap = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const baseDir = path.join(root, "materials");
  fs.mkdirSync(baseDir, { recursive: true });
  const defaultSentinel = `${JSON.stringify({
    version: 1,
    base_dir: path.join(root, "default-materials"),
    courses: [{ folder: "Synthetic Default Folder", keys: ["webclass:Z9001"] }],
  }, null, 2)}\n`;
  fs.writeFileSync(defaultUserMap, defaultSentinel, { mode: 0o600 });
  const overrideEnv = { ...env, UNIVERSITY_FETCH_COURSE_MAP: activeMap };

  const added = await runCoursesAdd({
    env: overrideEnv,
    isTTY: false,
    code: "C9301",
    folder: "Synthetic F2 Folder",
    baseDir,
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.path, activeMap);
  assert.equal(added.action, "added");
  assert.equal(fs.existsSync(activeMap), true);
  assert.equal(fs.readFileSync(defaultUserMap, "utf8"), defaultSentinel);
  const activeData = JSON.parse(fs.readFileSync(activeMap, "utf8"));
  assert.equal(activeData.base_dir, baseDir);
  assert.equal(activeData.courses.length, 1);
  assert.equal(activeData.courses[0].folder, "Synthetic F2 Folder");
  const production = loadCourseFolderConfig(undefined, { env: overrideEnv });
  assert.equal(production.path, activeMap);
  assert.equal(production.baseDir, baseDir);
  assert.equal(production.courses.length, 1);
});

// P14R3-F2: init --yes writes/reports the active UNIVERSITY_FETCH_COURSE_MAP map consistently.
test("P14R3-F2: init --yes writes and reports the active UNIVERSITY_FETCH_COURSE_MAP map", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const activeMap = path.join(root, "external", "init-active-map.json");
  const defaultUserMap = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const newBase = path.join(root, "init-materials");
  const defaultSentinel = `${JSON.stringify({
    version: 1,
    base_dir: path.join(root, "default-materials"),
    courses: [{ folder: "Synthetic Default Folder", keys: ["webclass:Z9002"] }],
  }, null, 2)}\n`;
  fs.writeFileSync(defaultUserMap, defaultSentinel, { mode: 0o600 });
  writeJson(activeMap, {
    version: 1,
    base_dir: path.join(root, "old-external-materials"),
    courses: [{ canonical_code: "C9302", folder: "Synthetic Active Folder", keys: ["webclass:C9302"] }],
  });
  const overrideEnv = { ...env, UNIVERSITY_FETCH_COURSE_MAP: activeMap };
  const doctorFn = async () => ({
    summary: { ok: 0, warn: 0, error: 0, skipped: 0 },
    checks: [],
  });

  const res = await runInit({
    env: overrideEnv,
    platform: "linux",
    isTTY: false,
    yes: true,
    baseDir: newBase,
    backend: "none",
    vpnMode: "disabled",
    doctorFn,
    probeMoodle: async () => false,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.course_map_updated, true);
  assert.equal(res.course_map_path, activeMap);
  assert.equal(res.runtime.base_dir, newBase);
  assert.equal(fs.readFileSync(defaultUserMap, "utf8"), defaultSentinel);
  const activeData = JSON.parse(fs.readFileSync(activeMap, "utf8"));
  assert.equal(activeData.base_dir, newBase);
  assert.equal(activeData.courses.length, 1);
  assert.equal(activeData.courses[0].folder, "Synthetic Active Folder");
  const production = loadCourseFolderConfig(undefined, { env: overrideEnv });
  assert.equal(production.path, activeMap);
  assert.equal(production.baseDir, newBase);
  assert.equal(production.courses.length, 1);
  const runtime = loadRuntimeConfig({ env: overrideEnv });
  assert.equal(runtime.exists, true);
  assert.equal(runtime.data.base_dir, newBase);

  // When the explicit override map is absent, init creates it as the active standalone map.
  const absentRoot = path.join(root, "absent-case");
  const absentEnv = makeEnv(absentRoot);
  const absentMap = path.join(absentRoot, "external", "new-active-map.json");
  const absentBase = path.join(absentRoot, "materials");
  const absentRes = await runInit({
    env: { ...absentEnv, UNIVERSITY_FETCH_COURSE_MAP: absentMap },
    platform: "linux",
    isTTY: false,
    yes: true,
    baseDir: absentBase,
    backend: "none",
    vpnMode: "disabled",
    doctorFn,
    probeMoodle: async () => false,
  });
  assert.equal(absentRes.ok, true, JSON.stringify(absentRes));
  assert.equal(fs.existsSync(absentMap), true);
  assert.equal(
    fs.existsSync(path.join(absentEnv.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );
  const absentLoaded = loadCourseFolderConfig(undefined, {
    env: { ...absentEnv, UNIVERSITY_FETCH_COURSE_MAP: absentMap },
  });
  assert.equal(absentLoaded.path, absentMap);
  assert.equal(absentLoaded.baseDir, absentBase);
  assert.equal(absentLoaded.courses.length, 0);
});

// P14R3-F3: config show, doctor, and install.sh agree with production override selection.
test("P14R3-F3: config show, doctor, and install.sh honor active UNIVERSITY_FETCH_COURSE_MAP", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const externalBase = path.join(root, "external-materials");
  const externalMap = path.join(root, "external-active-map.json");
  fs.mkdirSync(externalBase, { recursive: true });
  writeJson(externalMap, {
    version: 1,
    base_dir: externalBase,
    courses: [
      {
        canonical_code: "C9303",
        folder: "Synthetic F3 Folder",
        keys: ["webclass:C9303"],
      },
    ],
  });
  const overrideEnv = {
    ...env,
    UNIVERSITY_FETCH_COURSE_MAP: `  ${externalMap}  `,
  };
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json"), {
    version: 1,
    base_dir: path.join(root, "default-user-materials"),
    courses: [],
  });
  const production = loadCourseFolderConfig(undefined, { env: overrideEnv });
  assert.equal(production.path, externalMap);
  assert.equal(production.baseDir, externalBase);

  const shown = runConfigShow({ env: overrideEnv, platform: "linux" });
  assert.equal(shown.ok, true);
  assert.equal(shown.effective.base_dir, externalBase);
  assert.equal(shown.effective.base_dir_source, "env_course_map");
  assert.equal(shown.paths.course_map.active, externalMap);

  const deps = makeDoctorDeps(root, overrideEnv);
  const report = await runDoctor({ ...deps, vpnMode: "disabled" });
  const mapCheck = report.checks.find((check) => check.id === "config.course_map");
  assert.equal(mapCheck.status, "ok");
  assert.equal(mapCheck.details.path, externalMap);
  assert.equal(mapCheck.details.base_dir, externalBase);
  assert.equal(mapCheck.details.source, "env_course_map");
  const baseCheck = report.checks.find((check) => check.id === "storage.base_dir");
  assert.equal(baseCheck.status, "ok");
  assert.equal(baseCheck.details.path, externalBase);
  assert.equal(baseCheck.details.source, "env_course_map");

  fs.rmSync(externalBase, { recursive: true, force: true });
  const missingBaseReport = await runDoctor({ ...deps, vpnMode: "disabled" });
  const missingBaseCheck = missingBaseReport.checks.find((check) => check.id === "storage.base_dir");
  assert.equal(missingBaseCheck.status, "warn");
  assert.ok(
    missingBaseCheck.next_steps.some(
      (step) => step.includes(externalMap) && /UNIVERSITY_FETCH_COURSE_MAP/.test(step)
    ),
    missingBaseCheck.next_steps
  );

  const installResult = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--skip-install", "--bin-dir", path.join(root, "install-bin")],
    {
      env: { ...overrideEnv, PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsersPath() },
      encoding: "utf8",
      timeout: 30000,
    }
  );
  assert.equal(
    installResult.status,
    0,
    `install.sh failed:\nstdout:\n${installResult.stdout}\nstderr:\n${installResult.stderr}`
  );
  assert.match(installResult.stdout, /Course mapping valid:/);
  assert.ok(
    installResult.stdout.includes(externalMap),
    `install.sh should report active external map:\n${installResult.stdout}`
  );
  assert.match(installResult.stdout, /\(1 courses\)/);
});

// P14R3-F4: active runtime/config overrides colliding on one file are rejected cleanly.
test("P14R3-F4: active runtime and course-map override collisions are rejected before writes", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const collisionFile = path.join(root, "synthetic-shared-config.json");
  const sentinel = `${JSON.stringify({
    version: 2,
    sentinel: "SYNTHETIC_F4_SENTINEL",
    auth: { backend: "none" },
  }, null, 2)}\n`;
  fs.writeFileSync(collisionFile, sentinel, { mode: 0o600 });
  const collisionEnv = {
    ...env,
    UNIVERSITY_FETCH_RUNTIME_CONFIG: collisionFile,
    UNIVERSITY_FETCH_COURSE_MAP: collisionFile,
  };

  for (const operation of [
    () => runConfigSet({ key: "vpn.mode", value: "disabled", env: collisionEnv }),
    () => runConfigUnset({ key: "vpn.mode", env: collisionEnv }),
  ]) {
    assert.throws(
      operation,
      (err) => err.code === "INVALID_ARGUMENT" && /same destination|course-folders/i.test(err.message)
    );
    assert.equal(fs.readFileSync(collisionFile, "utf8"), sentinel);
  }

  await assert.rejects(
    () =>
      runCoursesAdd({
        code: "C9304",
        folder: "Synthetic F4 Folder",
        env: collisionEnv,
        isTTY: false,
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /same destination|runtime\.json/i.test(err.message)
  );
  assert.equal(fs.readFileSync(collisionFile, "utf8"), sentinel);

  await assert.rejects(
    () =>
      runCoursesInit({
        source: "webclass",
        env: collisionEnv,
        isTTY: true,
        stderr: { write: () => {} },
        promptFn: async () => "",
        listCoursesFn: async () => ({
          ok: true,
          courses: [
            {
              source: "webclass",
              course_code: "C9305",
              course_name: "Synthetic F4 Course",
            },
          ],
        }),
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /same destination|runtime\.json/i.test(err.message)
  );
  assert.equal(fs.readFileSync(collisionFile, "utf8"), sentinel);

  await assert.rejects(
    () =>
      runInit({
        env: collisionEnv,
        platform: "linux",
        isTTY: false,
        yes: true,
        baseDir: path.join(root, "materials"),
        doctorFn: async () => ({
          summary: { ok: 0, warn: 0, error: 0, skipped: 0 },
          checks: [],
        }),
        probeMoodle: async () => false,
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /same destination|manifest\.json/i.test(err.message)
  );
  assert.equal(fs.readFileSync(collisionFile, "utf8"), sentinel);
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );
});

// P14R3-F5: MCP snippet always preserves explicit course-map override semantics.
test("P14R3-F5: MCP snippet preserves explicit UNIVERSITY_FETCH_COURSE_MAP at the default user filename", (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const defaultUserMap = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  assert.equal(fs.existsSync(defaultUserMap), false);
  const overrideEnv = { ...env, UNIVERSITY_FETCH_COURSE_MAP: defaultUserMap };

  const snippet = buildMcpConfigSnippet({ env: overrideEnv });
  const snippetEnv = snippet.mcpServers["university-fetch"].env;
  assert.equal(snippetEnv.UNIVERSITY_FETCH_COURSE_MAP, defaultUserMap);
  assert.throws(
    () => loadCourseFolderConfig(undefined, { env: snippetEnv }),
    (err) => err.code === "COURSE_MAP_NOT_FOUND"
  );
  assert.throws(
    () => loadCourseFolderConfig(undefined, { env: overrideEnv }),
    (err) => err.code === "COURSE_MAP_NOT_FOUND"
  );

  const defaultSnippet = buildMcpConfigSnippet({ env });
  assert.equal(
    Object.hasOwn(defaultSnippet.mcpServers["university-fetch"].env, "UNIVERSITY_FETCH_COURSE_MAP"),
    false
  );

  const explicitSnippet = buildMcpConfigSnippet({ env, courseMapPath: defaultUserMap });
  const explicitEnv = explicitSnippet.mcpServers["university-fetch"].env;
  assert.equal(explicitEnv.UNIVERSITY_FETCH_COURSE_MAP, defaultUserMap);
  assert.throws(
    () => loadCourseFolderConfig(undefined, { env: explicitEnv }),
    (err) => err.code === "COURSE_MAP_NOT_FOUND"
  );
});

// P14R3-F6 is covered in hoppi-vpn-helper/linux/tests/test_helper.py.
}

/* === former phase1to4-integrated-r4.test.mjs === */
{
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTmpDir(t, prefix = "uf-p14r4-") {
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

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function writeFakeExec(dir, name, content) {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeDoctorDeps(root, env) {
  const fakeChrome = writeFakeExec(
    path.join(root, "bin"),
    "chrome",
    "#!/bin/sh\nexit 0\n"
  );
  const profileDir = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile");
  const manifestPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const defaultRuntimeBase = path.join(root, "default-runtime-materials");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(defaultRuntimeBase, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: defaultRuntimeBase,
    default_faculty_code: "AK",
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json"), {
    version: 1,
    base_dir: path.join(root, "default-user-materials"),
    courses: [],
  });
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
    manifestPath,
    profileDir,
  };
}

// P14R4-F1: config show and doctor honor standalone course-map overrides over env/runtime base_dir.
test("P14R4-F1: override course map base_dir takes precedence and never falls back to runtime.json", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const overrideBase = path.join(root, "override-materials");
  const envBase = path.join(root, "env-materials");
  const overrideMap = path.join(root, "external-override-map.json");
  fs.mkdirSync(overrideBase, { recursive: true });
  fs.mkdirSync(envBase, { recursive: true });
  writeJson(overrideMap, {
    version: 1,
    base_dir: overrideBase,
    courses: [],
  });
  const overrideEnv = {
    ...env,
    UNIVERSITY_FETCH_COURSE_MAP: overrideMap,
    UNIVERSITY_FETCH_BASE_DIR: envBase,
  };
  const production = loadCourseFolderConfig(undefined, { env: overrideEnv });
  assert.equal(production.path, overrideMap);
  assert.equal(production.baseDir, overrideBase);

  const shown = runConfigShow({ env: overrideEnv, platform: "linux" });
  assert.equal(shown.ok, true);
  assert.equal(shown.effective.base_dir, overrideBase);
  assert.equal(shown.effective.base_dir_source, "env_course_map");
  assert.equal(shown.paths.course_map.active, overrideMap);

  const deps = makeDoctorDeps(root, overrideEnv);
  const report = await runDoctor({ ...deps, vpnMode: "disabled" });
  const mapCheck = report.checks.find((check) => check.id === "config.course_map");
  assert.equal(mapCheck.status, "ok");
  assert.equal(mapCheck.details.path, overrideMap);
  assert.equal(mapCheck.details.base_dir, overrideBase);
  assert.equal(mapCheck.details.source, "env_course_map");
  const baseCheck = report.checks.find((check) => check.id === "storage.base_dir");
  assert.equal(baseCheck.status, "ok");
  assert.equal(baseCheck.details.path, overrideBase);
  assert.equal(baseCheck.details.source, "env_course_map");

  fs.rmSync(overrideBase, { recursive: true, force: true });
  const missingBaseReport = await runDoctor({ ...deps, vpnMode: "disabled" });
  const missingBaseCheck = missingBaseReport.checks.find(
    (check) => check.id === "storage.base_dir"
  );
  assert.equal(missingBaseCheck.status, "warn");
  assert.equal(missingBaseCheck.details.source, "env_course_map");
  const remediation = missingBaseCheck.next_steps.join("\n");
  assert.ok(
    missingBaseCheck.next_steps.some(
      (step) => step.includes(overrideMap) && step.includes("UNIVERSITY_FETCH_COURSE_MAP")
    ),
    missingBaseCheck.next_steps
  );
  assert.ok(!remediation.includes("UNIVERSITY_FETCH_BASE_DIR"), remediation);
});

test("P14R4-F1: missing or base_dir-less override maps do not attribute runtime.json base_dir", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);

  // Missing UNIVERSITY_FETCH_COURSE_MAP override while runtime.json has base_dir.
  const missingMap = path.join(root, "missing-override-map.json");
  const missingEnv = { ...env, UNIVERSITY_FETCH_COURSE_MAP: missingMap };
  const missingShown = runConfigShow({ env: missingEnv, platform: "linux" });
  assert.equal(missingShown.ok, true);
  assert.equal(missingShown.effective.base_dir, null);
  assert.equal(missingShown.effective.base_dir_source, "env_course_map");
  assert.equal(missingShown.paths.course_map.active, missingMap);

  const missingDeps = makeDoctorDeps(root, missingEnv);
  const missingReport = await runDoctor({ ...missingDeps, vpnMode: "disabled" });
  const missingBaseCheck = missingReport.checks.find(
    (check) => check.id === "storage.base_dir"
  );
  assert.equal(missingBaseCheck.status, "warn");
  assert.equal(missingBaseCheck.details.source, "env_course_map");
  assert.notEqual(missingBaseCheck.details.path, path.join(root, "default-runtime-materials"));
  assert.ok(
    missingBaseCheck.next_steps.some(
      (step) => step.includes(missingMap) && step.includes("UNIVERSITY_FETCH_COURSE_MAP")
    ),
    missingBaseCheck.next_steps
  );

  // Override map exists but omits base_dir.
  const noBaseMap = path.join(root, "no-base-override-map.json");
  writeJson(noBaseMap, { version: 1, courses: [] });
  const noBaseEnv = { ...env, UNIVERSITY_FETCH_COURSE_MAP: noBaseMap };
  const noBaseShown = runConfigShow({ env: noBaseEnv, platform: "linux" });
  assert.equal(noBaseShown.ok, true);
  assert.equal(noBaseShown.effective.base_dir, null);
  assert.equal(noBaseShown.effective.base_dir_source, "env_course_map");

  const noBaseDeps = makeDoctorDeps(root, noBaseEnv);
  const noBaseReport = await runDoctor({ ...noBaseDeps, vpnMode: "disabled" });
  const noBaseMapCheck = noBaseReport.checks.find(
    (check) => check.id === "config.course_map"
  );
  assert.equal(noBaseMapCheck.status, "error");
  const noBaseBaseCheck = noBaseReport.checks.find(
    (check) => check.id === "storage.base_dir"
  );
  assert.equal(noBaseBaseCheck.status, "warn");
  assert.equal(noBaseBaseCheck.details.source, "env_course_map");
  assert.ok(
    noBaseBaseCheck.next_steps.some(
      (step) => step.includes(noBaseMap) && step.includes("UNIVERSITY_FETCH_COURSE_MAP")
    ),
    noBaseBaseCheck.next_steps
  );

  // Explicit --course-map override behaves standalone in doctor as well.
  const explicitDeps = makeDoctorDeps(root, env);
  const explicitReport = await runDoctor({
    ...explicitDeps,
    courseMapPath: noBaseMap,
    vpnMode: "disabled",
  });
  const explicitMapCheck = explicitReport.checks.find(
    (check) => check.id === "config.course_map"
  );
  assert.equal(explicitMapCheck.status, "error");
  assert.equal(explicitMapCheck.details.source, "explicit_course_map");
  const explicitBaseCheck = explicitReport.checks.find(
    (check) => check.id === "storage.base_dir"
  );
  assert.equal(explicitBaseCheck.status, "warn");
  assert.equal(explicitBaseCheck.details.source, "explicit_course_map");
  assert.notEqual(
    explicitBaseCheck.details.path,
    path.join(root, "default-runtime-materials")
  );
  assert.ok(
    explicitBaseCheck.next_steps.some((step) => step.includes(noBaseMap)),
    explicitBaseCheck.next_steps
  );
});

// P14R4-F2: init forwards explicit courseMapPath everywhere and resolves ~/ overrides.
test("P14R4-F2: init forwards explicit courseMapPath to base_dir discovery, doctor, and MCP config", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const explicitBase = path.join(root, "explicit-init-materials");
  const explicitMap = path.join(root, "explicit-init-map.json");
  fs.mkdirSync(explicitBase, { recursive: true });
  writeJson(explicitMap, {
    version: 1,
    base_dir: explicitBase,
    courses: [
      {
        canonical_code: "C9402",
        folder: "Synthetic F2 Course",
        keys: ["webclass:C9402", "moodle:9402"],
      },
    ],
  });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    default_faculty_code: "AK",
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });

  let doctorArgs = null;
  const res = await runInit({
    env,
    platform: "linux",
    isTTY: true,
    courseMapPath: explicitMap,
    stderr: { write: () => {} },
    promptFn: async () => "",
    doctorFn: async (args) => {
      doctorArgs = args;
      return {
        summary: { ok: 1, warn: 0, error: 0, skipped: 0 },
        checks: [],
      };
    },
    probeMoodle: async () => false,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, "interactive");
  assert.equal(doctorArgs?.courseMapPath, explicitMap);
  assert.equal(doctorArgs?.env, env);
  assert.equal(res.runtime.base_dir, explicitBase);
  assert.equal(
    res.mcp_config.mcpServers["university-fetch"].env.UNIVERSITY_FETCH_COURSE_MAP,
    explicitMap
  );
  const savedRuntime = JSON.parse(
    fs.readFileSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), "utf8")
  );
  assert.equal(savedRuntime.base_dir, explicitBase);
  const savedMap = JSON.parse(fs.readFileSync(explicitMap, "utf8"));
  assert.equal(savedMap.base_dir, explicitBase);
  assert.equal(savedMap.courses.length, 1);
  assert.equal(savedMap.courses[0].folder, "Synthetic F2 Course");
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );
});

test("P14R4-F2: init resolves tilde-prefixed explicit courseMapPath and preserves its base_dir", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const tildeMapPath = path.join(env.HOME, "explicit-init-map.json");
  const tildeBase = path.join(root, "tilde-init-materials");
  fs.mkdirSync(tildeBase, { recursive: true });
  writeJson(tildeMapPath, {
    version: 1,
    base_dir: tildeBase,
    courses: [],
  });

  assert.equal(
    resolvePersistentBaseDir({
      env,
      runtimeConfig: {},
      courseMapPath: "~/explicit-init-map.json",
    }),
    tildeBase
  );

  const res = await runInit({
    env,
    platform: "linux",
    isTTY: false,
    yes: true,
    courseMapPath: "~/explicit-init-map.json",
    facultyCode: "AK",
    backend: "none",
    vpnMode: "disabled",
    doctorFn: async () => ({
      summary: { ok: 0, warn: 0, error: 0, skipped: 0 },
      checks: [],
    }),
    probeMoodle: async () => false,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.runtime.base_dir, tildeBase);
  assert.equal(
    res.mcp_config.mcpServers["university-fetch"].env.UNIVERSITY_FETCH_COURSE_MAP,
    tildeMapPath
  );
  const savedRuntime = JSON.parse(
    fs.readFileSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), "utf8")
  );
  assert.equal(savedRuntime.base_dir, tildeBase);
  const savedMap = JSON.parse(fs.readFileSync(tildeMapPath, "utf8"));
  assert.equal(savedMap.base_dir, tildeBase);
});

// P14R4-F3: pending journal transaction root/dest inside repository config/ are rejected in Node and doctor.
test("P14R4-F3: pending journal root or dest inside repository config/ is rejected everywhere", async (t) => {
  const root = makeTmpDir(t);
  const env = makeEnv(root);
  const validBase = path.join(root, "materials");
  fs.mkdirSync(validBase, { recursive: true });
  const protectedRepoSub = path.join(REPO_CONFIG_DIR, "synthetic-p14r4-sub");

  const assertConfigProtected = (fn, label) => {
    assert.throws(
      fn,
      (err) =>
        err.code === "INVALID_ARGUMENT" &&
        /CONFIG_PATH_PROTECTED|repository config/i.test(err.message),
      label
    );
  };

  // 1. Top-level transaction dest inside repository config/.
  const destCaseRoot = path.join(root, "dest-case");
  const destManifestPath = path.join(destCaseRoot, "manifest.json");
  const destPendingDir = `${destManifestPath}.pending`;
  fs.mkdirSync(destPendingDir, { recursive: true, mode: 0o700 });
  writeJson(path.join(destPendingDir, "transaction.json"), {
    root: validBase,
    dest: protectedRepoSub,
    updated_at: "2026-12-29T00:00:00Z",
    entries: {},
    files: [],
  });

  assertConfigProtected(
    () => validatePendingJournalStructure(destManifestPath),
    "validatePendingJournalStructure must reject tx.dest in repository config/"
  );
  assertConfigProtected(
    () => assertPendingJournalBaseDirMatches(destManifestPath, validBase),
    "assertPendingJournalBaseDirMatches must reject tx.dest in repository config/"
  );

  const destDeps = makeDoctorDeps(path.join(root, "dest-doctor"), env);
  const destReport = await runDoctor({
    ...destDeps,
    manifestPath: destManifestPath,
    vpnMode: "disabled",
  });
  const destManifestCheck = destReport.checks.find(
    (check) => check.id === "storage.manifest"
  );
  assert.equal(destManifestCheck.status, "error");
  assert.match(
    destManifestCheck.message,
    /CONFIG_PATH_PROTECTED|repository config/i
  );

  // 2. Transaction root inside repository config/, with doctor lacking any resolved base_dir.
  const rootCaseRoot = path.join(root, "root-case");
  const rootManifestPath = path.join(rootCaseRoot, "manifest.json");
  const rootPendingDir = `${rootManifestPath}.pending`;
  fs.mkdirSync(rootPendingDir, { recursive: true, mode: 0o700 });
  writeJson(path.join(rootPendingDir, "transaction.json"), {
    root: protectedRepoSub,
    dest: validBase,
    updated_at: "2026-12-29T00:00:00Z",
    entries: {},
    files: [],
  });

  assertConfigProtected(
    () => validatePendingJournalStructure(rootManifestPath),
    "validatePendingJournalStructure must reject tx.root in repository config/"
  );
  assertConfigProtected(
    () => assertPendingJournalBaseDirMatches(rootManifestPath, validBase),
    "assertPendingJournalBaseDirMatches must reject tx.root in repository config/"
  );

  const rootDeps = makeDoctorDeps(path.join(root, "root-doctor"), env);
  const unresolvedEnv = {
    ...rootDeps.env,
    UNIVERSITY_FETCH_COURSE_MAP: path.join(root, "missing-r4-map.json"),
  };
  const rootReport = await runDoctor({
    ...rootDeps,
    env: unresolvedEnv,
    manifestPath: rootManifestPath,
    vpnMode: "disabled",
  });
  assert.equal(
    rootReport.checks.find((check) => check.id === "storage.base_dir").status,
    "warn"
  );
  const rootManifestCheck = rootReport.checks.find(
    (check) => check.id === "storage.manifest"
  );
  assert.equal(rootManifestCheck.status, "error");
  assert.match(
    rootManifestCheck.message,
    /CONFIG_PATH_PROTECTED|repository config/i
  );
  assert.equal(
    fs.existsSync(path.join(rootPendingDir, "transaction.json")),
    true
  );
});
}
