import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { chromium } from "playwright";

import { runDoctor } from "../src/cli/doctor.mjs";
import {
  DedicatedBrowser,
  loadPlaywrightChromium,
  openManualLoginBrowser,
  resolveChromiumExecutablePath,
  stopDedicatedBrowser,
} from "../src/browser/context.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.sh");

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
const PLAYWRIGHT_STUB_PACKAGE_JSON = JSON.stringify({
  name: "playwright",
  version: "1.65.1",
  type: "module",
  main: "index.js",
});
const PLAYWRIGHT_STUB_SOURCE =
  'export const chromium = { executablePath: () => process.env.UF_FAKE_CHROMIUM || "" };\n';

function makeTempDir(prefix = "uf-w1b-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeFakeExec(dir, name, content = "#!/bin/sh\nexit 0\n") {
  const filePath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function makeBaseEnv(tmpRoot) {
  const home = path.join(tmpRoot, "home");
  const configDir = path.join(home, ".config", "university-fetch");
  return {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(home, ".cache", "university-fetch"),
  };
}

function createInstallProject(tmpRoot, { withPlaywright = true } = {}) {
  const projectRoot = path.join(tmpRoot, "project");
  for (const rel of ["scripts", "bin", "src", "config", "package.json"]) {
    fs.cpSync(path.join(REPO_ROOT, rel), path.join(projectRoot, rel), { recursive: true });
  }
  const nodeModules = path.join(projectRoot, "node_modules");
  fs.mkdirSync(nodeModules, { recursive: true });

  const realCheerio = path.join(REPO_ROOT, "node_modules", "cheerio");
  const cheerioDir = path.join(nodeModules, "cheerio");
  if (fs.existsSync(realCheerio)) {
    fs.symlinkSync(realCheerio, cheerioDir, "dir");
  } else {
    fs.mkdirSync(cheerioDir, { recursive: true });
    fs.writeFileSync(path.join(cheerioDir, "package.json"), CHEERIO_STUB_PACKAGE_JSON);
    fs.writeFileSync(path.join(cheerioDir, "index.js"), CHEERIO_STUB_SOURCE);
  }

  if (withPlaywright) {
    const playwrightDir = path.join(nodeModules, "playwright");
    fs.mkdirSync(playwrightDir, { recursive: true });
    fs.writeFileSync(path.join(playwrightDir, "package.json"), PLAYWRIGHT_STUB_PACKAGE_JSON);
    fs.writeFileSync(path.join(playwrightDir, "index.js"), PLAYWRIGHT_STUB_SOURCE);
  }
  return projectRoot;
}

function createInstallEnv(tmpRoot, { fakeChromePath, extraEnv = {} } = {}) {
  const toolDir = path.join(tmpRoot, "tools");
  fs.mkdirSync(toolDir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(toolDir, "node"));
  writeFakeExec(toolDir, "npm", "#!/bin/sh\necho '10.9.0'\n");
  writeFakeExec(toolDir, "qpdf", "#!/bin/sh\necho 'qpdf version 11.9.0'\n");
  const fakeChrome =
    fakeChromePath || writeFakeExec(toolDir, "fake-chrome", "#!/bin/sh\nexit 0\n");
  const binDir = path.join(tmpRoot, "bin-out");
  const configDir = path.join(tmpRoot, "home", ".config", "university-fetch");
  const env = {
    HOME: path.join(tmpRoot, "home"),
    PATH: `${toolDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(tmpRoot, "home", ".cache", "university-fetch"),
    UNIVERSITY_FETCH_BIN_DIR: binDir,
    UF_FAKE_CHROMIUM: fakeChrome,
    LANG: "en_US.UTF-8",
    ...extraEnv,
  };
  return { env, toolDir, binDir, fakeChrome };
}

function runInstall(projectRoot, args, env) {
  return spawnSync("/bin/bash", [path.join(projectRoot, "scripts", "install.sh"), ...args], {
    env,
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 30000,
  });
}

async function getFreePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function isCdpAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function writePlaywrightBlockHook(tmp) {
  const loaderPath = path.join(tmp, "block-playwright-loader.mjs");
  const hookPath = path.join(tmp, "block-playwright.mjs");
  fs.writeFileSync(
    loaderPath,
    [
      "export async function resolve(specifier, context, nextResolve) {",
      '  if (specifier === "playwright" || specifier.startsWith("playwright/")) {',
      "    const error = new Error(`Cannot find package 'playwright' imported from ${context.parentURL || 'unknown'}`);",
      '    error.code = "ERR_MODULE_NOT_FOUND";',
      "    throw error;",
      "  }",
      "  return nextResolve(specifier, context);",
      "}",
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    hookPath,
    [
      'import { register } from "node:module";',
      'register(new URL("./block-playwright-loader.mjs", import.meta.url));',
      "",
    ].join("\n")
  );
  return hookPath;
}

function readBrowserMarkers(profileDir) {
  const markers = [
    ".university-fetch-browser.pid",
    ".university-fetch-browser.mode",
    ".university-fetch-browser.port",
    ".university-fetch-browser.identity",
  ];
  return Object.fromEntries(
    markers.map((name) => {
      const file = path.join(profileDir, name);
      return [name, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null];
    })
  );
}

test("install.sh: missing/failing/<3.8 Python is a warning and never [OK] Python", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projectRoot = createInstallProject(tmp, { withPlaywright: true });

  const missingPy = path.join(tmp, "missing-python3");
  const failingPy = writeFakeExec(
    path.join(tmp, "failing-py"),
    "bad-py",
    "#!/bin/sh\necho INSTALL_PY_STDERR_CANARY >&2\nexit 1\n"
  );
  const oldPy = writeFakeExec(
    path.join(tmp, "old-py"),
    "python3.7",
    "#!/bin/sh\necho 'UF_PY_OLD 3.7.17'\nexit 0\n"
  );
  const emptyPy = writeFakeExec(path.join(tmp, "empty-py"), "empty-py", "#!/bin/sh\nexit 0\n");

  for (const [label, pythonPath, canary] of [
    ["missing", missingPy, null],
    ["failing", failingPy, "INSTALL_PY_STDERR_CANARY"],
    ["empty", emptyPy, null],
    ["old", oldPy, null],
  ]) {
    const caseTmp = path.join(tmp, label);
    fs.mkdirSync(caseTmp, { recursive: true });
    const { env, binDir } = createInstallEnv(caseTmp);
    const res = runInstall(projectRoot, ["--skip-install", "--bin-dir", binDir], {
      ...env,
      UNIVERSITY_FETCH_PYTHON: pythonPath,
    });
    assert.equal(res.status, 0, `${label}: ${res.stderr}\n${res.stdout}`);
    const warnLine = res.stdout.split(/\r?\n/).find((line) => /^\[WARN\] Python/.test(line));
    assert.ok(warnLine, `${label}: expected [WARN] Python line:\n${res.stdout}`);
    assert.match(warnLine, /3\.8\+/);
    assert.match(warnLine, /read-only CLI/i);
    assert.match(warnLine, /fetch-items/);
    assert.match(warnLine, /get-course-updates/);
    assert.match(warnLine, /oci_vault/);
    assert.match(warnLine, /UNIVERSITY_FETCH_PYTHON/);
    assert.ok(!res.stdout.includes("[OK] Python"), `${label}: must not report [OK] Python`);
    assert.match(res.stdout, /\[OK\] Playwright Chromium ready/);
    if (canary) {
      assert.ok(!res.stdout.includes(canary), `${label}: stdout leaked canary`);
      assert.ok(!res.stderr.includes(canary), `${label}: stderr leaked canary`);
    }
  }
});

test("install.sh --skip-browser: succeeds without Playwright Chromium or node_modules/playwright", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projectRoot = createInstallProject(tmp, { withPlaywright: false });

  const { env, binDir } = createInstallEnv(tmp);
  const res = runInstall(
    projectRoot,
    ["--skip-install", "--skip-browser", "--bin-dir", binDir],
    env
  );
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  assert.match(res.stdout, /--skip-browser/);
  assert.match(res.stdout, /npx playwright install chromium/);
  assert.match(res.stdout, /without --skip-browser/);
  for (const command of ["search-opac", "search-syllabus", "list-faculty-news", "search-materials", "site"]) {
    assert.ok(res.stdout.includes(command), `missing auth-free command ${command} in:\n${res.stdout}`);
  }
  assert.match(res.stdout, /LMS browser commands \(login, WebClass, Moodle, Hoppii\)/);
  assert.ok(!res.stdout.includes("[ERROR]"));
  assert.ok(!res.stdout.includes("[OK] Playwright Chromium"));

  // Default mode (without --skip-browser) still requires the Playwright package.
  const defaultRes = runInstall(projectRoot, ["--skip-install", "--bin-dir", binDir], env);
  assert.notEqual(defaultRes.status, 0);
  assert.match(defaultRes.stderr, /Required npm packages are missing/);

  // --skip-browser still requires the browser-free cheerio package.
  const noCheerioTmp = path.join(tmp, "no-cheerio");
  const noCheerioProject = createInstallProject(noCheerioTmp, { withPlaywright: false });
  fs.rmSync(path.join(noCheerioProject, "node_modules", "cheerio"), { recursive: true, force: true });
  const { env: noCheerioEnv, binDir: noCheerioBin } = createInstallEnv(noCheerioTmp);
  const noCheerioRes = runInstall(
    noCheerioProject,
    ["--skip-install", "--skip-browser", "--bin-dir", noCheerioBin],
    noCheerioEnv
  );
  assert.notEqual(noCheerioRes.status, 0);
  assert.match(noCheerioRes.stderr, /cheerio/);
});

test("install.sh --help documents --skip-browser and passes bash -n", () => {
  for (const shell of ["bash", "/bin/bash"]) {
    const syntax = spawnSync(shell, ["-n", INSTALL_SCRIPT], { encoding: "utf8" });
    assert.equal(syntax.status, 0, `${shell} -n failed: ${syntax.stderr}`);
  }
  const help = spawnSync("/bin/bash", [INSTALL_SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--skip-browser/);
  assert.match(help.stdout, /--skip-install/);
  assert.match(help.stdout, /npx playwright install chromium/);
  assert.match(help.stdout, /--bin-dir/);
  assert.match(help.stdout, /Linux default/);
});

test("runDoctor: missing Python and missing Chromium are warnings with actionable guidance", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = makeBaseEnv(tmp);

  const report = await runDoctor({
    env,
    platform: "linux",
    nodeVersion: "22.14.0",
    runtimeConfig: {
      base_dir: path.join(tmp, "materials"),
      auth: { backend: "none" },
      vpn: { mode: "disabled" },
    },
    chromiumPath: path.join(tmp, "missing-chromium"),
    commandExists: () => true,
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
      if (cmd === "python3") {
        return { status: 0, stdout: "", stderr: "DOCTOR_PY_STDERR_CANARY" };
      }
      return { status: 1, stdout: "", stderr: "" };
    },
    probeMoodle: async () => true,
    getAuthStatusFn: () => ({
      webclass: { configured: false, username: null, backend: "none" },
      moodle: { configured: false, username: null, backend: "none" },
    }),
  });

  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.status, "warn");
  const pyCheck = report.checks.find((c) => c.id === "deps.python3");
  assert.equal(pyCheck.status, "warn");
  assert.match(pyCheck.message, /3\.8\+/);
  assert.match(pyCheck.message, /read-only CLI/i);
  assert.match(pyCheck.message, /fetch-items/);
  assert.match(pyCheck.message, /get-course-updates/);
  assert.match(pyCheck.message, /oci_vault/);
  assert.ok(pyCheck.next_steps.some((step) => /Install Python 3\.8\+|config set python_bin/.test(step)));
  assert.ok(!JSON.stringify(report).includes("DOCTOR_PY_STDERR_CANARY"));

  const chromiumCheck = report.checks.find((c) => c.id === "deps.chromium");
  assert.equal(chromiumCheck.status, "warn");
  for (const command of ["search-opac", "search-syllabus", "list-faculty-news", "search-materials", "site"]) {
    assert.ok(chromiumCheck.message.includes(command), chromiumCheck.message);
  }
  assert.match(chromiumCheck.message, /LMS/i);
  assert.match(chromiumCheck.message, /Playwright Chromium/);
  assert.match(chromiumCheck.next_steps[0], /playwright install chromium/);
  const chromiumSteps = chromiumCheck.next_steps.join("\n");
  assert.match(chromiumSteps, /\.\/scripts\/install\.sh/);
  assert.match(chromiumSteps, /--skip-browser/);

  const oldPythonReport = await runDoctor({
    env,
    platform: "linux",
    nodeVersion: "22.14.0",
    runtimeConfig: {
      base_dir: path.join(tmp, "materials"),
      auth: { backend: "none" },
      vpn: { mode: "disabled" },
    },
    chromiumPath: path.join(tmp, "missing-chromium"),
    commandExists: () => true,
    spawn: (cmd) => {
      if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
      if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.7.17\n", stderr: "" };
      return { status: 1, stdout: "", stderr: "" };
    },
    probeMoodle: async () => true,
    getAuthStatusFn: () => ({ webclass: {}, moodle: {} }),
  });
  const oldPyCheck = oldPythonReport.checks.find((c) => c.id === "deps.python3");
  assert.equal(oldPyCheck.status, "warn");
  assert.match(oldPyCheck.message, /3\.8\+/);
  assert.match(oldPyCheck.message, /read-only CLI/i);
});

test("Playwright-absent subprocess: browser-free CLI commands never import Playwright; browser paths fail actionably", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const loaderPath = path.join(tmp, "block-playwright-loader.mjs");
  const hookPath = path.join(tmp, "block-playwright.mjs");
  fs.writeFileSync(
    loaderPath,
    [
      'import fs from "node:fs";',
      "export async function resolve(specifier, context, nextResolve) {",
      '  if (specifier === "playwright" || specifier.startsWith("playwright/")) {',
      "    if (process.env.UF_PW_IMPORT_LOG) {",
      '      fs.appendFileSync(process.env.UF_PW_IMPORT_LOG, `${specifier}\\n`);',
      "    }",
      "    const error = new Error(`Cannot find package 'playwright' imported from ${context.parentURL || 'unknown'}`);",
      '    error.code = "ERR_MODULE_NOT_FOUND";',
      "    throw error;",
      "  }",
      "  return nextResolve(specifier, context);",
      "}",
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    hookPath,
    [
      'import { register } from "node:module";',
      'register(new URL("./block-playwright-loader.mjs", import.meta.url));',
      "",
    ].join("\n")
  );

  const env = {
    ...makeBaseEnv(tmp),
    UF_PW_IMPORT_LOG: path.join(tmp, "playwright-imports.log"),
  };
  const manifestPath = path.join(tmp, "manifest.json");
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ version: 1, base_dir: path.join(tmp, "materials"), entries: {} })
  );

  const runBlockedCli = (args, input) =>
    spawnSync(process.execPath, ["--import", hookPath, CLI_PATH, ...args], {
      env,
      input,
      encoding: "utf8",
      timeout: 20000,
    });

  let res = runBlockedCli(["auth-status", "--backend", "none"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).ok, true);

  res = runBlockedCli(["config", "path"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).paths.config_dir, env.UNIVERSITY_FETCH_CONFIG_DIR);

  res = runBlockedCli([
    "search-materials",
    "--manifest",
    manifestPath,
    "--query",
    "anything",
  ]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const searchPayload = JSON.parse(res.stdout);
  assert.equal(searchPayload.ok, true);
  assert.equal(searchPayload.count, 0);

  res = runBlockedCli(["search-opac", "--args-file", "-"], "{}");
  assert.equal(res.status, 1, res.stderr || res.stdout);
  const opacPayload = JSON.parse(res.stdout);
  assert.equal(opacPayload.ok, false);
  assert.equal(opacPayload.error.code, "INVALID_ARGUMENT");
  assert.ok(!res.stderr.includes("ERR_MODULE_NOT_FOUND"));
  assert.ok(!res.stdout.includes("BROWSER_CONNECTION_ERROR"));

  assert.equal(
    fs.existsSync(env.UF_PW_IMPORT_LOG),
    false,
    "browser-free CLI commands must never import playwright"
  );

  const scriptPath = path.join(tmp, "browser-requires-playwright.mjs");
  fs.writeFileSync(
    scriptPath,
    [
      `import { DedicatedBrowser, openManualLoginBrowser } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "src", "browser", "context.mjs")).href)};`,
      "const params = JSON.parse(process.env.UF_TEST_PARAMS);",
      "const results = {};",
      "try {",
      "  await DedicatedBrowser.launch({",
      '    profileDir: `${params.root}/profile-launch`,',
      "    port: params.port,",
      "    env: {},",
      "    runtimeConfig: {},",
      "  });",
      "  results.launch = { ok: true };",
      "} catch (err) {",
      "  results.launch = {",
      "    code: err?.code,",
      "    reason: err?.details?.reason,",
      "    remediation: err?.details?.remediation,",
      "    message: err?.message,",
      "  };",
      "}",
      "try {",
      "  await openManualLoginBrowser({",
      "    source: 'webclass',",
      "    profileDir: `${params.root}/profile-login`,",
      "    port: params.port,",
      "    env: {},",
      "    runtimeConfig: { vpn: { mode: 'disabled' } },",
      "    vpnMode: 'disabled',",
      "  });",
      "  results.login = { ok: true };",
      "} catch (err) {",
      "  results.login = {",
      "    code: err?.code,",
      "    reason: err?.details?.reason,",
      "    remediation: err?.details?.remediation,",
      "    message: err?.message,",
      "  };",
      "}",
      "process.stdout.write(JSON.stringify(results));",
      "",
    ].join("\n")
  );
  const port = await getFreePort();
  const browserRes = spawnSync(process.execPath, ["--import", hookPath, scriptPath], {
    env: {
      ...env,
      UF_PW_IMPORT_LOG: path.join(tmp, "playwright-imports-browser.log"),
      UF_TEST_PARAMS: JSON.stringify({ root: tmp, port }),
    },
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(browserRes.status, 0, browserRes.stderr || browserRes.stdout);
  const browserPayload = JSON.parse(browserRes.stdout);
  for (const key of ["launch", "login"]) {
    const entry = browserPayload[key];
    assert.equal(entry.code, "BROWSER_CONNECTION_ERROR", JSON.stringify(entry));
    assert.equal(entry.reason, "playwright_not_installed", JSON.stringify(entry));
    assert.match(entry.remediation, /npx playwright install chromium/);
    assert.match(entry.message, /npx playwright install chromium/);
    assert.match(entry.message, /npm install/);
    assert.match(entry.message, /search-opac/);
    assert.ok(!entry.message.includes("ERR_MODULE_NOT_FOUND"), JSON.stringify(entry));
  }
  assert.equal(fs.existsSync(path.join(tmp, "playwright-imports-browser.log")), true);
});

test("Chromium binary missing: launch fails cleanly with BROWSER_CONNECTION_ERROR and install guidance", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { chromium } = await import("playwright");
  const missingChrome = path.join(tmp, "PRIVATE-MISSING-CHROMIUM");
  t.mock.method(chromium, "executablePath", () => missingChrome);
  const port = await getFreePort();

  for (const transport of ["cdp", "pipe"]) {
    const profileDir = path.join(tmp, `profile-${transport}`);
    await assert.rejects(
      () =>
        DedicatedBrowser.launch({
          profileDir,
          port,
          transport,
          env: {},
          runtimeConfig: {},
          useMockKeychain: true,
          timeoutMs: 5000,
        }),
      (err) => {
        const json = JSON.stringify(err.toJSON());
        return (
          err.code === "BROWSER_CONNECTION_ERROR" &&
          err.details?.reason === "chromium_not_installed" &&
          /npx playwright install chromium/.test(err.message) &&
          /--skip-browser/.test(err.message) &&
          /npx playwright install chromium/.test(String(err.details?.remediation || "")) &&
          /search-opac/.test(err.message) &&
          !json.includes("PRIVATE-MISSING-CHROMIUM")
        );
      }
    );
  }

  await assert.rejects(
    () => resolveChromiumExecutablePath({ chromium }),
    (err) => err.code === "BROWSER_CONNECTION_ERROR" && err.details?.reason === "chromium_not_installed"
  );

  assert.equal(typeof loadPlaywrightChromium, "function");
});

test("install.sh: verifies Chromium executable after npx playwright install chromium", (t) => {
  const tmp = makeTempDir("uf-w1f6-install-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projectRoot = createInstallProject(tmp, { withPlaywright: true });
  const missingChrome = path.join(tmp, "missing-chrome");
  const { env, toolDir } = createInstallEnv(tmp, { fakeChromePath: missingChrome });
  writeFakeExec(toolDir, "npx", "#!/bin/sh\nexit 0\n");

  const res = runInstall(projectRoot, [], env);
  assert.notEqual(res.status, 0, res.stdout);
  assert.match(res.stdout, /Installing Playwright Chromium browser/);
  assert.match(res.stderr, /Playwright Chromium installation did not produce an executable browser binary/);
  assert.ok(!res.stdout.includes("[OK] Playwright Chromium ready"));
});

test("R2-L2: install.sh rejects a searchable directory as the Chromium executable after install", (t) => {
  const tmp = makeTempDir("uf-r2l2-install-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projectRoot = createInstallProject(tmp, { withPlaywright: true });
  const chromeDir = path.join(tmp, "chrome-directory");
  fs.mkdirSync(chromeDir, { recursive: true });
  fs.chmodSync(chromeDir, 0o755);
  const { env, toolDir } = createInstallEnv(tmp, { fakeChromePath: chromeDir });
  writeFakeExec(toolDir, "npx", "#!/bin/sh\nexit 0\n");

  const res = runInstall(projectRoot, [], env);
  assert.notEqual(res.status, 0, res.stdout);
  assert.match(res.stdout, /Installing Playwright Chromium browser/);
  assert.match(res.stderr, /Playwright Chromium installation did not produce an executable browser binary/);
  assert.ok(!res.stdout.includes("[OK] Playwright Chromium ready"));
});

test(
  "W1-F1: live browser ownership fails closed when Chromium or Playwright is unavailable",
  { timeout: 90_000 },
  async (t) => {
    const tmp = makeTempDir("uf-w1f1-");
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const port = await getFreePort();
    const profileDir = path.join(tmp, "profile");
    const operation = await DedicatedBrowser.launch({
      profileDir,
      port,
      transport: "cdp",
      env: {},
      runtimeConfig: {},
      useMockKeychain: true,
      timeoutMs: 15000,
    });
    await operation.close();
    const pid = Number(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
    );
    assert.equal(await isCdpAlive(port), true);
    assert.equal(isProcessAlive(pid), true);
    const markersBefore = readBrowserMarkers(profileDir);

    const executableMock = t.mock.method(chromium, "executablePath", () =>
      path.join(tmp, "missing-chromium")
    );
    await assert.rejects(
      () => stopDedicatedBrowser({ profileDir, port, env: {}, runtimeConfig: {} }),
      (err) => err?.code === "BROWSER_CONNECTION_ERROR"
    );
    executableMock.mock.restore();
    assert.equal(await isCdpAlive(port), true, "live browser must not be killed");
    assert.equal(isProcessAlive(pid), true, "browser process must remain alive");
    assert.deepEqual(readBrowserMarkers(profileDir), markersBefore);

    const hookPath = writePlaywrightBlockHook(tmp);
    const scriptPath = path.join(tmp, "stop-without-playwright.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        `import { stopDedicatedBrowser } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "src", "browser", "context.mjs")).href)};`,
        "const params = JSON.parse(process.env.UF_TEST_PARAMS);",
        "const results = {};",
        "for (const [key, args] of Object.entries(params)) {",
        "  try {",
        "    const res = await stopDedicatedBrowser(args);",
        "    results[key] = { ok: res.ok, stopped: res.stopped };",
        "  } catch (err) {",
        "    results[key] = { ok: false, code: err?.code, reason: err?.details?.reason, message: err?.message };",
        "  }",
        "}",
        "process.stdout.write(JSON.stringify(results));",
        "",
      ].join("\n")
    );
    const emptyProfileDir = path.join(tmp, "empty-profile");
    const emptyPort = await getFreePort();
    const child = spawnSync(process.execPath, ["--import", hookPath, scriptPath], {
      env: {
        ...process.env,
        UF_TEST_PARAMS: JSON.stringify({
          live: { profileDir, port, env: {}, runtimeConfig: {} },
          empty: { profileDir: emptyProfileDir, port: emptyPort, env: {}, runtimeConfig: {} },
        }),
      },
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const childPayload = JSON.parse(child.stdout);
    assert.equal(childPayload.live.ok, false);
    assert.equal(childPayload.live.code, "BROWSER_CONNECTION_ERROR");
    assert.equal(childPayload.empty.ok, true);
    assert.equal(childPayload.empty.stopped, false);
    assert.equal(await isCdpAlive(port), true, "live browser must not be killed without Playwright");
    assert.equal(isProcessAlive(pid), true);
    assert.deepEqual(readBrowserMarkers(profileDir), markersBefore);

    const stopped = await stopDedicatedBrowser({
      profileDir,
      port,
      env: {},
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(await isCdpAlive(port), false);
    assert.equal(isProcessAlive(pid), false);
  }
);

test(
  "W1-F2: pipe launch fails fast with chromium_not_installed and preserves a running CDP browser",
  { timeout: 90_000 },
  async (t) => {
    const tmp = makeTempDir("uf-w1f2-");
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const port = await getFreePort();
    const profileDir = path.join(tmp, "profile");
    const operation = await DedicatedBrowser.launch({
      profileDir,
      port,
      transport: "cdp",
      env: {},
      runtimeConfig: {},
      useMockKeychain: true,
      timeoutMs: 15000,
    });
    await operation.close();
    const pid = Number(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
    );
    const markersBefore = readBrowserMarkers(profileDir);
    assert.equal(await isCdpAlive(port), true);
    assert.equal(isProcessAlive(pid), true);

    const missingExecutable = path.join(tmp, "missing-chromium");
    const nonExecutable = path.join(tmp, "non-executable-chromium");
    fs.writeFileSync(nonExecutable, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    fs.chmodSync(nonExecutable, 0o644);
    const executableDirectory = path.join(tmp, "chromium-directory");
    fs.mkdirSync(executableDirectory, { recursive: true });

    let mockedExecutable = missingExecutable;
    const executableMock = t.mock.method(chromium, "executablePath", () => mockedExecutable);
    for (const [label, candidate] of [
      ["missing", missingExecutable],
      ["non-executable", nonExecutable],
      ["directory", executableDirectory],
    ]) {
      mockedExecutable = candidate;
      await assert.rejects(
        () =>
          DedicatedBrowser.launch({
            profileDir,
            port,
            transport: "pipe",
            env: {},
            runtimeConfig: {},
            useMockKeychain: true,
            timeoutMs: 5000,
          }),
        (err) => {
          const json = JSON.stringify(err.toJSON());
          return (
            err.code === "BROWSER_CONNECTION_ERROR" &&
            err.details?.reason === "chromium_not_installed" &&
            /npx playwright install chromium/.test(err.message) &&
            /--skip-browser/.test(err.message) &&
            /npx playwright install chromium/.test(String(err.details?.remediation || "")) &&
            !json.includes(candidate)
          );
        },
        label
      );
      assert.equal(await isCdpAlive(port), true, `${label}: existing browser must stay alive`);
      assert.equal(isProcessAlive(pid), true, `${label}: browser process must stay alive`);
      assert.deepEqual(readBrowserMarkers(profileDir), markersBefore);
    }
    executableMock.mock.restore();

    const freshPort = await getFreePort();
    const freshProfileDir = path.join(tmp, "fresh-profile");
    const nonExecutableMock = t.mock.method(chromium, "executablePath", () => nonExecutable);
    await assert.rejects(
      () =>
        DedicatedBrowser.launch({
          profileDir: freshProfileDir,
          port: freshPort,
          transport: "pipe",
          env: {},
          runtimeConfig: {},
          useMockKeychain: true,
          timeoutMs: 5000,
        }),
      (err) =>
        err.code === "BROWSER_CONNECTION_ERROR" &&
        err.details?.reason === "chromium_not_installed" &&
        /npx playwright install chromium/.test(err.message) &&
        /npx playwright install chromium/.test(String(err.details?.remediation || ""))
    );
    nonExecutableMock.mock.restore();

    const stopped = await stopDedicatedBrowser({
      profileDir,
      port,
      env: {},
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(await isCdpAlive(port), false);
    assert.equal(isProcessAlive(pid), false);
  }
);

test(
  "R2-M1: live CDP launch fails closed with chromium_not_installed on same and different ports",
  { timeout: 90_000 },
  async (t) => {
    const tmp = makeTempDir("uf-r2m1-");
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const port = await getFreePort();
    let differentPort = await getFreePort();
    while (differentPort === port) differentPort = await getFreePort();
    const profileDir = path.join(tmp, "profile");
    const operation = await DedicatedBrowser.launch({
      profileDir,
      port,
      transport: "cdp",
      env: {},
      runtimeConfig: {},
      useMockKeychain: true,
      timeoutMs: 15000,
    });
    await operation.close();
    const pid = Number(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
    );
    const markersBefore = readBrowserMarkers(profileDir);
    assert.equal(await isCdpAlive(port), true);
    assert.equal(isProcessAlive(pid), true);

    const missingExecutable = path.join(tmp, "missing-chromium");
    const nonExecutable = path.join(tmp, "non-executable-chromium");
    fs.writeFileSync(nonExecutable, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    fs.chmodSync(nonExecutable, 0o644);
    const executableDirectory = path.join(tmp, "chromium-directory");
    fs.mkdirSync(executableDirectory, { recursive: true });

    let mockedExecutable = missingExecutable;
    const executableMock = t.mock.method(chromium, "executablePath", () => mockedExecutable);
    try {
      for (const [label, candidate] of [
        ["missing", missingExecutable],
        ["non-executable", nonExecutable],
        ["directory", executableDirectory],
      ]) {
        mockedExecutable = candidate;
        for (const [mode, launchPort] of [
          ["same-port", port],
          ["different-port", differentPort],
        ]) {
          await assert.rejects(
            () =>
              DedicatedBrowser.launch({
                profileDir,
                port: launchPort,
                transport: "cdp",
                env: {},
                runtimeConfig: {},
                useMockKeychain: true,
                timeoutMs: 5000,
              }),
            (err) => {
              const json = JSON.stringify(err.toJSON());
              return (
                err.code === "BROWSER_CONNECTION_ERROR" &&
                err.details?.reason === "chromium_not_installed" &&
                /npx playwright install chromium/.test(err.message) &&
                /--skip-browser/.test(err.message) &&
                /npx playwright install chromium/.test(String(err.details?.remediation || "")) &&
                !json.includes(candidate)
              );
            },
            `${label} (${mode})`
          );
          assert.equal(
            await isCdpAlive(port),
            true,
            `${label} (${mode}): existing browser must stay alive`
          );
          assert.equal(
            isProcessAlive(pid),
            true,
            `${label} (${mode}): browser process must stay alive`
          );
          assert.equal(
            await isCdpAlive(differentPort),
            false,
            `${label} (${mode}): no replacement browser should start`
          );
          assert.deepEqual(readBrowserMarkers(profileDir), markersBefore);
        }
      }
    } finally {
      executableMock.mock.restore();
      await stopDedicatedBrowser({
        profileDir,
        port,
        env: {},
        runtimeConfig: {},
        releaseManualLoginVpn: false,
      }).catch(() => {});
    }
    assert.equal(await isCdpAlive(port), false);
    assert.equal(isProcessAlive(pid), false);
  }
);

test(
  "W1-F3: openManualLoginBrowser reports missing Playwright and Chromium with actionable guidance",
  { timeout: 60_000 },
  async (t) => {
    const tmp = makeTempDir("uf-w1f3-");
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const missingExecutable = path.join(tmp, "missing-chromium");
    const nonExecutable = path.join(tmp, "non-executable-chromium");
    fs.writeFileSync(nonExecutable, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    fs.chmodSync(nonExecutable, 0o644);

    for (const [label, candidate] of [
      ["missing", missingExecutable],
      ["non-executable", nonExecutable],
    ]) {
      const executableMock = t.mock.method(chromium, "executablePath", () => candidate);
      const port = await getFreePort();
      await assert.rejects(
        () =>
          openManualLoginBrowser({
            source: "webclass",
            profileDir: path.join(tmp, `profile-${label}`),
            port,
            env: makeBaseEnv(tmp),
            runtimeConfig: { vpn: { mode: "disabled" } },
            vpnMode: "disabled",
            useMockKeychain: true,
            timeoutMs: 5000,
          }),
        (err) => {
          const json = JSON.stringify(err.toJSON());
          return (
            err.code === "BROWSER_LAUNCH_ERROR" &&
            err.details?.reason === "chromium_not_installed" &&
            /npx playwright install chromium/.test(err.message) &&
            /\.\/scripts\/install\.sh/.test(err.message) &&
            /--skip-browser/.test(err.message) &&
            /npx playwright install chromium/.test(String(err.details?.remediation || "")) &&
            /npx playwright install chromium/.test(String(err.details?.install_command || "")) &&
            !json.includes(candidate)
          );
        },
        label
      );
      executableMock.mock.restore();
    }

    const pwTmp = path.join(tmp, "no-playwright");
    fs.mkdirSync(pwTmp, { recursive: true });
    const hookPath = writePlaywrightBlockHook(pwTmp);
    const scriptPath = path.join(pwTmp, "login-without-playwright.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        `import { openManualLoginBrowser } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "src", "browser", "context.mjs")).href)};`,
        "const params = JSON.parse(process.env.UF_TEST_PARAMS);",
        "try {",
        "  await openManualLoginBrowser({",
        '    source: "webclass",',
        "    profileDir: params.profileDir,",
        "    port: params.port,",
        "    env: {},",
        "    runtimeConfig: { vpn: { mode: 'disabled' } },",
        '    vpnMode: "disabled",',
        "  });",
        "  process.stdout.write(JSON.stringify({ ok: true }));",
        "} catch (err) {",
        "  process.stdout.write(JSON.stringify({",
        "    ok: false,",
        "    code: err?.code,",
        "    reason: err?.details?.reason,",
        "    remediation: err?.details?.remediation,",
        "    message: err?.message,",
        "  }));",
        "}",
        "",
      ].join("\n")
    );
    const port = await getFreePort();
    const child = spawnSync(process.execPath, ["--import", hookPath, scriptPath], {
      env: {
        ...process.env,
        UF_TEST_PARAMS: JSON.stringify({
          profileDir: path.join(pwTmp, "profile"),
          port,
        }),
      },
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const payload = JSON.parse(child.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, "BROWSER_CONNECTION_ERROR");
    assert.equal(payload.reason, "playwright_not_installed");
    assert.match(payload.remediation, /npx playwright install chromium/);
    assert.match(payload.message, /npx playwright install chromium/);
    assert.match(payload.message, /npm install/);
    assert.match(payload.message, /\.\/scripts\/install\.sh/);
    assert.ok(!payload.message.includes("ERR_MODULE_NOT_FOUND"));
  }
);
