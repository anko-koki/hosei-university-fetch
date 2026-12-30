import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

const PLAYWRIGHT_STUB_PACKAGE_JSON = JSON.stringify({
  name: "playwright",
  version: "1.65.1",
  type: "module",
  main: "index.js",
});
const PLAYWRIGHT_STUB_SOURCE =
  'export const chromium = { executablePath: () => process.env.UF_FAKE_CHROMIUM || "" };\n';
const CHEERIO_STUB_PACKAGE_JSON = JSON.stringify({
  name: "cheerio",
  version: "1.2.0",
  main: "index.js",
});
const CHEERIO_STUB_SOURCE = [
  "exports.load = function load() {",
  "  const api = () => api;",
  "  api.remove = () => api;",
  "  api.each = () => api;",
  "  api.removeAttr = () => api;",
  "  api.html = () => '';",
  "  return api;",
  "};",
  "",
].join("\n");

// The exported public snapshot intentionally excludes node_modules. When this test runs
// directly against a fresh snapshot (or a bare checkout), provide minimal runtime stubs
// for top-level imports only, and remove them again on process exit.
function ensureTestRuntimeDependencies() {
  const nodeModulesDir = path.join(REPO_ROOT, "node_modules");
  const nodeModulesExisted = fs.existsSync(nodeModulesDir);
  const createdDirs = [];
  const ensurePackage = (name, packageJson, source) => {
    const pkgDir = path.join(nodeModulesDir, name);
    if (fs.existsSync(pkgDir)) return;
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), packageJson);
    fs.writeFileSync(path.join(pkgDir, "index.js"), source);
    createdDirs.push(pkgDir);
  };
  ensurePackage("playwright", PLAYWRIGHT_STUB_PACKAGE_JSON, PLAYWRIGHT_STUB_SOURCE);
  ensurePackage("cheerio", CHEERIO_STUB_PACKAGE_JSON, CHEERIO_STUB_SOURCE);
  if (createdDirs.length > 0) {
    process.on("exit", () => {
      for (const dir of createdDirs.reverse()) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
      if (!nodeModulesExisted) {
        try {
          fs.rmdirSync(nodeModulesDir);
        } catch {
          // Ignore if not empty (e.g. another dependency was installed concurrently).
        }
      }
    });
  }
}

ensureTestRuntimeDependencies();
const { runDoctor } = await import("../src/cli/doctor.mjs");
const { runInit } = await import("../src/cli/init.mjs");

function resolveReadmePath() {
  const publicReadme = path.join(REPO_ROOT, "README.public.md");
  if (fs.existsSync(publicReadme)) return publicReadme;
  const snapshotReadme = path.join(REPO_ROOT, "README.md");
  assert.equal(
    fs.existsSync(snapshotReadme),
    true,
    "Expected README.public.md (source repo) or README.md (exported public snapshot)"
  );
  return snapshotReadme;
}

const README_PATH = resolveReadmePath();

function makeTempDir(prefix = "uf-p15r1-") {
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

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function writeFakeExec(dir, name, content = "#!/bin/sh\nexit 0\n") {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function runCli(args, { env, input } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: { ...env },
    input,
    encoding: "utf8",
    timeout: 20000,
  });
}

function passingSpawn(cmd) {
  if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
  if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" };
  return { status: 1, stdout: "", stderr: "" };
}

function makeDoctorFixture(tmpRoot, env, { baseDir, profileDir, manifestPath, courseMapPath } = {}) {
  const fakeChrome = writeFakeExec(path.join(tmpRoot, "bin"), "chrome");
  const resolvedBase = baseDir || path.join(tmpRoot, "materials");
  const resolvedProfile = profileDir || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile");
  const resolvedManifest = manifestPath || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "manifest.json");
  const resolvedMap = courseMapPath || path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");

  fs.mkdirSync(resolvedBase, { recursive: true });
  fs.mkdirSync(resolvedProfile, { recursive: true });
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  writeJson(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json"), {
    version: 2,
    base_dir: resolvedBase,
    default_faculty_code: "AK",
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  writeJson(resolvedMap, {
    version: 1,
    base_dir: resolvedBase,
    courses: [{ canonical_code: "C0101", folder: "Sample", keys: ["webclass:C0101"] }],
  });
  writeJson(resolvedManifest, { version: 1, base_dir: resolvedBase, entries: {} });

  return {
    env,
    platform: "linux",
    nodeVersion: "22.14.0",
    chromiumPath: fakeChrome,
    spawn: passingSpawn,
    probeMoodle: async () => true,
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend: "none" },
      moodle: { configured: false, username: null, backend: "none" },
    }),
    courseMapPath: resolvedMap,
    manifestPath: resolvedManifest,
    profileDir: resolvedProfile,
  };
}

function extractFencedCodeBlocks(markdown, language) {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  let current = null;
  let startLine = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (current === null) {
      const match = line.match(/^```([A-Za-z0-9_-]*)\s*$/);
      if (match && match[1] === language) {
        current = [];
        startLine = i + 1;
      }
    } else if (/^```\s*$/.test(line)) {
      blocks.push({ code: current.join("\n"), startLine });
      current = null;
    } else {
      current.push(line);
    }
  }
  return blocks;
}

function findExecutable(name) {
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep searching.
    }
  }
  return null;
}

function createInstallTestProject(tmpRoot) {
  const projectRoot = path.join(tmpRoot, "project");
  for (const rel of ["scripts", "bin", "src", "config", "package.json"]) {
    fs.cpSync(path.join(REPO_ROOT, rel), path.join(projectRoot, rel), { recursive: true });
  }
  const playwrightDir = path.join(projectRoot, "node_modules", "playwright");
  fs.mkdirSync(playwrightDir, { recursive: true });
  fs.writeFileSync(path.join(playwrightDir, "package.json"), PLAYWRIGHT_STUB_PACKAGE_JSON);
  fs.writeFileSync(path.join(playwrightDir, "index.js"), PLAYWRIGHT_STUB_SOURCE);
  const cheerioDir = path.join(projectRoot, "node_modules", "cheerio");
  fs.mkdirSync(cheerioDir, { recursive: true });
  fs.writeFileSync(path.join(cheerioDir, "package.json"), CHEERIO_STUB_PACKAGE_JSON);
  fs.writeFileSync(path.join(cheerioDir, "index.js"), CHEERIO_STUB_SOURCE);
  return projectRoot;
}

function runInstallScriptWithMinimalPath(tmpRoot, projectRoot, { includeBrowserTools }) {
  const toolDir = path.join(tmpRoot, "tools");
  fs.mkdirSync(toolDir, { recursive: true });
  const hostTools = ["uname", "dirname", "readlink", "chmod", "mkdir", "ln", "cat"];
  fs.symlinkSync(process.execPath, path.join(toolDir, "node"));
  const bashPath = findExecutable("bash") || "/bin/bash";
  for (const name of hostTools) {
    const target = findExecutable(name);
    assert.ok(target, `host tool "${name}" must be available for install.sh test`);
    fs.symlinkSync(target, path.join(toolDir, name));
  }
  const fakeChrome = writeFakeExec(toolDir, "fake-chrome", "#!/bin/sh\nexit 0\n");
  writeFakeExec(toolDir, "qpdf", "#!/bin/sh\necho 'qpdf version 11.9.0'\n");
  writeFakeExec(toolDir, "python3", "#!/bin/sh\necho 'UF_PY_OK 3.8.0'\n");
  writeFakeExec(toolDir, "npm", "#!/bin/sh\necho '10.9.0'\n");
  if (includeBrowserTools) {
    writeFakeExec(toolDir, "lsof", "#!/bin/sh\necho 'lsof stub'\n");
    writeFakeExec(toolDir, "ps", "#!/bin/sh\necho 'ps stub'\n");
  }

  const home = path.join(tmpRoot, "home");
  const configDir = path.join(home, ".config", "university-fetch");
  writeJson(path.join(configDir, "runtime.json"), {
    version: 2,
    auth: { backend: "none" },
    vpn: { mode: "disabled" },
  });
  const binDir = path.join(tmpRoot, "bin-out");
  const env = {
    HOME: home,
    PATH: toolDir,
    UF_FAKE_CHROMIUM: fakeChrome,
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(home, ".cache", "university-fetch"),
    LANG: "en_US.UTF-8",
  };
  return spawnSync(
    bashPath,
    [path.join(projectRoot, "scripts", "install.sh"), "--skip-install", "--bin-dir", binDir],
    {
      env,
      cwd: tmpRoot,
      encoding: "utf8",
      timeout: 30000,
    }
  );
}

// P15R1-F3 (Medium): lsof / ps dependency checks in doctor and install.sh + README prerequisites
test("P15R1-F3: doctor checks lsof/ps on POSIX and emits actionable Linux install guidance", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorFixture(tmp, env);

  // Both tools missing on Linux -> warn with actionable apt-get guidance while ok stays true.
  const missingReport = await runDoctor({
    ...deps,
    platform: "linux",
    commandExists: () => false,
  });
  for (const binary of ["lsof", "ps"]) {
    const check = missingReport.checks.find((c) => c.id === `dep.${binary}`);
    assert.ok(check, `doctor must report dep.${binary}`);
    assert.equal(check.category, "dependencies");
    assert.equal(check.status, "warn");
    assert.match(check.message, new RegExp(`\\b${binary}\\b`));
    assert.ok(
      check.next_steps.some((step) => step.includes("sudo apt-get install -y lsof procps")),
      `expected Linux install hint in dep.${binary} next_steps: ${JSON.stringify(check.next_steps)}`
    );
  }
  assert.equal(missingReport.ok, true);
  assert.equal(missingReport.status, "warn");

  // Default spawn-based probe treats ENOENT as missing and a runnable binary as available.
  const enoent = Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" });
  const defaultProbeReport = await runDoctor({
    ...deps,
    platform: "linux",
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
      if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" };
      if (cmd === "lsof") return { status: null, stdout: "", stderr: "", error: enoent };
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(defaultProbeReport.checks.find((c) => c.id === "dep.lsof").status, "warn");
  assert.equal(defaultProbeReport.checks.find((c) => c.id === "dep.ps").status, "ok");

  // macOS hint references the system paths; win32 skips these POSIX-only checks.
  const darwinReport = await runDoctor({
    ...deps,
    platform: "darwin",
    commandExists: () => false,
  });
  const darwinCheck = darwinReport.checks.find((c) => c.id === "dep.lsof");
  assert.equal(darwinCheck.status, "warn");
  assert.match(darwinCheck.next_steps[0], /\/usr\/sbin\/lsof/);
  assert.match(darwinCheck.next_steps[0], /\/bin\/ps/);

  const winReport = await runDoctor({
    ...deps,
    platform: "win32",
    commandExists: () => false,
  });
  assert.equal(
    winReport.checks.some((c) => c.id === "dep.lsof" || c.id === "dep.ps"),
    false
  );
});

test("P15R1-F3: scripts/install.sh warns when lsof or ps is absent from PATH", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const syntax = spawnSync("bash", ["-n", INSTALL_SCRIPT], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const projectRoot = createInstallTestProject(tmp);

  const missingResult = runInstallScriptWithMinimalPath(
    path.join(tmp, "missing"),
    projectRoot,
    { includeBrowserTools: false }
  );
  assert.equal(
    missingResult.status,
    0,
    `install.sh failed without lsof/ps: ${missingResult.stderr}\n${missingResult.stdout}`
  );
  assert.match(missingResult.stdout, /\[WARN\][^\n]*Missing browser ownership verification tool\(s\):[^\n]*lsof[^\n]*ps/);
  assert.match(missingResult.stdout, /browser ownership/i);
  if (process.platform === "linux") {
    assert.ok(
      missingResult.stdout.includes("sudo apt-get install -y lsof procps"),
      `expected Linux lsof/procps install hint in install.sh output:\n${missingResult.stdout}`
    );
  }

  const presentResult = runInstallScriptWithMinimalPath(
    path.join(tmp, "present"),
    projectRoot,
    { includeBrowserTools: true }
  );
  assert.equal(
    presentResult.status,
    0,
    `install.sh failed with lsof/ps present: ${presentResult.stderr}\n${presentResult.stdout}`
  );
  assert.ok(
    presentResult.stdout.includes("[OK] Browser ownership verification tools available (lsof, ps)"),
    `expected OK tool line when lsof/ps are present:\n${presentResult.stdout}`
  );
  assert.ok(!presentResult.stdout.includes("Missing browser ownership verification tool"));
});

// P15R1-F5 (Medium): init --create-base-dir for non-interactive / fresh onboarding
test("P15R1-F5: init --yes --create-base-dir creates a missing base_dir with safety guards", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Fresh empty HOME + --yes --create-base-dir creates base_dir.
  const fresh1 = path.join(tmp, "fresh-create");
  const env1 = makeTestEnv(fresh1);
  const dest1 = path.join(fresh1, "home", "Documents", "University");
  const createRes = await runInit({
    env: env1,
    platform: "linux",
    isTTY: false,
    yes: true,
    createBaseDir: true,
    facultyCode: "AK",
    baseDir: dest1,
    backend: "none",
    vpnMode: "external",
  });
  assert.equal(createRes.ok, true);
  assert.equal(createRes.base_dir_created, true);
  assert.equal(fs.existsSync(dest1), true);
  assert.equal(createRes.runtime.base_dir, dest1);
  const savedRuntime = JSON.parse(fs.readFileSync(createRes.config_path, "utf8"));
  assert.equal(savedRuntime.base_dir, dest1);

  // 2. Without --create-base-dir, non-interactive init preserves existing behavior.
  const fresh2 = path.join(tmp, "fresh-no-create");
  const env2 = makeTestEnv(fresh2);
  const dest2 = path.join(fresh2, "home", "Documents", "University");
  const noCreateRes = await runInit({
    env: env2,
    platform: "linux",
    isTTY: false,
    yes: true,
    facultyCode: "AK",
    baseDir: dest2,
    backend: "none",
    vpnMode: "external",
  });
  assert.equal(noCreateRes.ok, true);
  assert.equal(noCreateRes.base_dir_created, false);
  assert.equal(fs.existsSync(dest2), false);

  // 3. CLI flag parsing: --create-base-dir creates, --create-base-dir=false does not.
  const fresh3 = path.join(tmp, "cli-create");
  const env3 = makeTestEnv(fresh3);
  const dest3 = path.join(fresh3, "home", "Documents", "University");
  const cliCreate = runCli(
    [
      "init",
      "--yes",
      "--base-dir",
      dest3,
      "--create-base-dir",
      "--faculty-code",
      "AK",
      "--backend",
      "none",
      "--vpn-mode",
      "external",
    ],
    { env: env3 }
  );
  assert.equal(cliCreate.status, 0, cliCreate.stderr || cliCreate.stdout);
  const cliCreateJson = JSON.parse(cliCreate.stdout);
  assert.equal(cliCreateJson.ok, true);
  assert.equal(cliCreateJson.base_dir_created, true);
  assert.equal(fs.existsSync(dest3), true);

  const fresh4 = path.join(tmp, "cli-no-create");
  const env4 = makeTestEnv(fresh4);
  const dest4 = path.join(fresh4, "home", "Documents", "University");
  const cliNoCreate = runCli(
    [
      "init",
      "--yes",
      "--base-dir",
      dest4,
      "--create-base-dir=false",
      "--faculty-code",
      "AK",
      "--backend",
      "none",
      "--vpn-mode",
      "external",
    ],
    { env: env4 }
  );
  assert.equal(cliNoCreate.status, 0, cliNoCreate.stderr || cliNoCreate.stdout);
  const cliNoCreateJson = JSON.parse(cliNoCreate.stdout);
  assert.equal(cliNoCreateJson.base_dir_created, false);
  assert.equal(fs.existsSync(dest4), false);

  // 4. Safety guards: repository config/, symlinks, and unmounted external mount roots are refused.
  const guardEnv = makeTestEnv(path.join(tmp, "guards"));
  const repoConfigDest = path.join(REPO_ROOT, "config", "p15r1-should-not-exist");
  await assert.rejects(
    () =>
      runInit({
        env: guardEnv,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: repoConfigDest,
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(repoConfigDest), false);

  const repoLink = path.join(tmp, "repo-config-link");
  fs.symlinkSync(path.join(REPO_ROOT, "config"), repoLink, "dir");
  await assert.rejects(
    () =>
      runInit({
        env: guardEnv,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: path.join(repoLink, "p15r1-should-not-exist"),
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "config", "p15r1-should-not-exist")), false);

  const danglingTarget = path.join(tmp, "dangling-target");
  const danglingLink = path.join(tmp, "dangling-base-link");
  fs.symlinkSync(danglingTarget, danglingLink, "dir");
  await assert.rejects(
    () =>
      runInit({
        env: guardEnv,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: danglingLink,
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT"
  );
  assert.equal(fs.existsSync(danglingTarget), false);

  const uniqueSuffix = `p15r1-unmounted-${process.pid}-${Date.now()}`;
  for (const externalPath of [
    path.join("/Volumes", uniqueSuffix, "materials"),
    path.join("/mnt", uniqueSuffix, "materials"),
  ]) {
    await assert.rejects(
      () =>
        runInit({
          env: guardEnv,
          platform: "linux",
          isTTY: false,
          yes: true,
          createBaseDir: true,
          baseDir: externalPath,
          backend: "none",
          vpnMode: "disabled",
        }),
      (err) => err.code === "INVALID_ARGUMENT",
      `expected ${externalPath} to be refused`
    );
    assert.equal(fs.existsSync(externalPath), false);
  }
});

// P15R1-F7 (Low): doctor accepts --timetable and uses explicit override over malformed default
test("P15R1-F7: doctor --timetable overrides a malformed default timetable", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeTestEnv(tmp);
  const deps = makeDoctorFixture(tmp, env);

  const malformedTimetablePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "timetable.json");
  fs.writeFileSync(malformedTimetablePath, "{ malformed timetable json");

  const validTimetablePath = path.join(tmp, "valid-timetable.json");
  writeJson(validTimetablePath, { classes: [], overrides: [] });

  // Without override, doctor reports config.timetable error and suggests --timetable.
  const brokenReport = await runDoctor({ ...deps, platform: "linux", commandExists: () => true });
  const brokenCheck = brokenReport.checks.find((c) => c.id === "config.timetable");
  assert.ok(brokenCheck, "expected config.timetable error for malformed default timetable");
  assert.equal(brokenCheck.status, "error");
  assert.match(brokenCheck.next_steps.join("\n"), /--timetable/);

  // With explicit timetablePath, doctor loads the valid file and clears the error.
  const fixedReport = await runDoctor({
    ...deps,
    platform: "linux",
    commandExists: () => true,
    timetablePath: validTimetablePath,
  });
  assert.equal(
    fixedReport.checks.some((c) => c.id === "config.timetable"),
    false,
    JSON.stringify(fixedReport.checks.find((c) => c.id === "config.timetable"))
  );
  assert.equal(fixedReport.ok, true);

  // CLI: --timetable is accepted on doctor (no INVALID_ARGUMENT) and clears config.timetable.
  const cliBroken = runCli(
    ["doctor", "--vpn-mode", "disabled", "--backend", "none", "--pretty"],
    { env }
  );
  const cliBrokenJson = JSON.parse(cliBroken.stdout);
  assert.ok(
    Array.isArray(cliBrokenJson.checks) &&
      cliBrokenJson.checks.some((c) => c.id === "config.timetable" && c.status === "error"),
    cliBroken.stdout
  );

  const cliFixed = runCli(
    [
      "doctor",
      "--vpn-mode",
      "disabled",
      "--backend",
      "none",
      "--timetable",
      validTimetablePath,
      "--pretty",
    ],
    { env }
  );
  const cliFixedJson = JSON.parse(cliFixed.stdout);
  assert.equal(cliFixedJson.error, undefined, cliFixed.stdout);
  assert.ok(Array.isArray(cliFixedJson.checks), cliFixed.stdout);
  assert.equal(
    cliFixedJson.checks.some((c) => c.id === "config.timetable"),
    false,
    JSON.stringify(cliFixedJson.checks.find((c) => c.id === "config.timetable"))
  );

  // Help documents both new flags.
  const helpRes = runCli(["--help"], { env });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--timetable <path>/);
  assert.match(helpRes.stdout, /--create-base-dir/);
});

// P15R1-F2 (README) / F3 (README) / F6 (Low): onboarding README correctness and bash syntax
test("P15R1-F2/F3/F6: README documents pipe-for-MCP-only, lsof/procps, --create-base-dir, and S0001 keys", () => {
  const readmeText = fs.readFileSync(README_PATH, "utf8");

  // F2: CLI config examples must NOT switch browser.transport to pipe globally.
  assert.doesNotMatch(
    readmeText,
    /config\s+set\s+browser\.transport\s+pipe/,
    "README must not recommend `config set browser.transport pipe` for CLI workflows"
  );
  assert.ok(readmeText.includes("cdp"), "README must document keeping the default cdp transport for CLI");
  assert.match(
    readmeText,
    /CLI[\s\S]{0,240}cdp|cdp[\s\S]{0,240}CLI/,
    "README must explain CLI workflows keep the default cdp transport"
  );
  assert.match(
    readmeText,
    /セッションのみの Cookie|セッション Cookie/,
    "README must explain that pipe transport drops session-only cookies across CLI commands"
  );
  const jsonBlocks = extractFencedCodeBlocks(readmeText, "json");
  const mcpBlock = jsonBlocks.find((block) => block.code.includes("mcpServers"));
  assert.ok(mcpBlock, "README must include an MCP client config JSON snippet");
  const mcpConfig = JSON.parse(mcpBlock.code);
  assert.equal(
    mcpConfig.mcpServers["university-fetch"].env.UNIVERSITY_FETCH_BROWSER_TRANSPORT,
    "pipe"
  );

  // F3: Linux prerequisites and install commands include lsof and procps.
  const prereqStart = readmeText.indexOf("### 1. 前提ソフトウェア");
  const prereqEnd = readmeText.indexOf("### 2. インストール", prereqStart);
  assert.ok(prereqStart >= 0 && prereqEnd > prereqStart, "README must contain prerequisites section");
  const prerequisites = readmeText.slice(prereqStart, prereqEnd);
  assert.match(prerequisites, /\blsof\b/);
  assert.match(prerequisites, /\bprocps\b/);
  assert.match(prerequisites, /\bps\b/);
  assert.match(prerequisites, /sudo apt-get install -y[^\n]*\bqpdf\b[^\n]*\bpython3\b[^\n]*\blsof\b[^\n]*\bprocps\b/);
  assert.match(prerequisites, /brew install[^\n]*\blsof\b/);

  // F5: non-interactive init example includes --create-base-dir.
  const initYesLines = readmeText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("university-fetch init --yes"));
  assert.ok(initYesLines.length >= 1, "README must include a non-interactive init --yes example");
  for (const line of initYesLines) {
    assert.ok(line.includes("--create-base-dir"), `non-interactive init example must include --create-base-dir: ${line}`);
  }

  // F6: first courses add example maps both webclass:S0001 and moodle:9001.
  const s0001Lines = readmeText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("university-fetch courses add --code S0001"));
  assert.ok(s0001Lines.length >= 1, "README must include a S0001 courses add example");
  assert.ok(s0001Lines[0].includes("--webclass-code S0001"), s0001Lines[0]);
  assert.ok(s0001Lines[0].includes("--moodle-id 9001"), s0001Lines[0]);

  // All README bash blocks must pass bash -n.
  const bashBlocks = extractFencedCodeBlocks(readmeText, "bash");
  assert.ok(bashBlocks.length > 0, "README must contain bash code blocks");
  for (const block of bashBlocks) {
    const result = spawnSync("bash", ["-n"], { input: block.code, encoding: "utf8" });
    assert.equal(
      result.status,
      0,
      `bash -n failed for README bash block starting at line ${block.startLine}: ${result.stderr}`
    );
  }
});
