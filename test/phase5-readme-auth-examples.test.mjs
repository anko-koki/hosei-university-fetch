import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runDoctor } from "../src/cli/doctor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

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
const INSTALL_PATH = path.join(REPO_ROOT, "scripts", "install.sh");
const VPN_HELPER_README_PATH = path.join(REPO_ROOT, "vpn-helper-linux", "README.md");

const STUB_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.UF_STUB_DIR;
const callsFile = path.join(dir, "calls");
let count = 0;
try {
  count = Number(fs.readFileSync(callsFile, "utf8")) || 0;
} catch {}
fs.writeFileSync(path.join(dir, "args-" + count + ".json"), JSON.stringify(process.argv.slice(2)));
let input = Buffer.alloc(0);
try {
  input = fs.readFileSync(0);
} catch {}
fs.writeFileSync(path.join(dir, "stdin-" + count + ".bin"), input);
fs.writeFileSync(callsFile, String(count + 1));
process.exit(Number(process.env.UF_STUB_EXIT || "0"));
`;

function shellAvailable(shell) {
  const result = spawnSync(shell, ["-c", "exit 0"], { encoding: "utf8" });
  return !result.error && result.status === 0;
}

const AVAILABLE_SHELLS = ["bash", "zsh"].filter(shellAvailable);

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

function extractReadmeAuthSetBlock(markdown, source) {
  const blocks = extractFencedCodeBlocks(markdown, "bash");
  const matches = blocks.filter((block) =>
    block.code.includes(`university-fetch auth-set --source ${source} --username`)
  );
  assert.equal(
    matches.length,
    1,
    `Expected exactly one bash block with auth-set --source ${source} in README`
  );
  return matches[0];
}

function extractInstallAuthSetTemplate() {
  const lines = fs.readFileSync(INSTALL_PATH, "utf8").split(/\r?\n/);
  const matches = lines.filter((line) =>
    line.includes(
      "university-fetch auth-set --source <webclass|moodle> --username <id>"
    )
  );
  assert.equal(
    matches.length,
    1,
    "Expected exactly one auth-set example line in scripts/install.sh"
  );
  const match = matches[0].match(/^\s*log_info\s+"(.*)"\s*$/);
  assert.ok(match, "scripts/install.sh auth-set example must be printed via log_info");
  return match[1]
    .replace(/\\"/g, () => '"')
    .replace(/\\\$/g, () => "$")
    .trim();
}

function instantiateInstallSnippet(template, source) {
  return template
    .replace("<webclass|moodle>", source)
    .replace("<id>", "your-student-id");
}

async function extractDoctorAuthSetTemplate() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p5r4-doctor-"));
  try {
    const home = path.join(workDir, "home");
    const configDir = path.join(home, ".config", "university-fetch");
    const env = {
      HOME: home,
      PATH: process.env.PATH || "/usr/bin:/bin",
      UNIVERSITY_FETCH_CONFIG_DIR: configDir,
      UNIVERSITY_FETCH_CACHE_DIR: path.join(home, ".cache", "university-fetch"),
    };
    const fakeChrome = path.join(workDir, "bin", "chrome");
    fs.mkdirSync(path.dirname(fakeChrome), { recursive: true });
    fs.writeFileSync(fakeChrome, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.chmodSync(fakeChrome, 0o755);
    const baseDir = path.join(workDir, "materials");
    const profileDir = path.join(configDir, "browser-profile");
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "runtime.json"),
      JSON.stringify({
        version: 2,
        base_dir: baseDir,
        auth: { backend: "keychain" },
        vpn: { mode: "disabled" },
      })
    );
    const courseMapPath = path.join(configDir, "course-folders.json");
    const manifestPath = path.join(configDir, "manifest.json");
    fs.writeFileSync(
      courseMapPath,
      JSON.stringify({
        version: 1,
        base_dir: baseDir,
        courses: [{ canonical_code: "C0101", folder: "Sample", keys: ["webclass:C0101"] }],
      })
    );
    fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, base_dir: baseDir, entries: {} }));

    const report = await runDoctor({
      env,
      platform: process.platform,
      nodeVersion: "22.12.0",
      chromiumPath: fakeChrome,
      spawn: (cmd) => {
        if (cmd === "qpdf") return { status: 0, stdout: "qpdf version 11.9.0\n", stderr: "" };
        if (cmd === "python3") return { status: 0, stdout: "UF_PY_OK 3.12.3\n", stderr: "" };
        return { status: 1, stdout: "", stderr: "" };
      },
      probeMoodle: async () => true,
      getAuthStatusFn: () => ({
        webclass: { configured: false, username: null, backend: "keychain" },
        moodle: { configured: false, username: null, backend: "keychain" },
      }),
      courseMapPath,
      manifestPath,
      profileDir,
    });

    const authCheck = report.checks.find((check) => check.id === "auth.credentials");
    assert.ok(authCheck, "doctor must emit an auth.credentials check");
    assert.equal(authCheck.status, "warn", JSON.stringify(authCheck));
    const step = authCheck.next_steps.find((entry) => entry.includes("university-fetch auth-set"));
    assert.ok(
      step,
      `doctor auth.credentials next_steps must include auth-set guidance: ${JSON.stringify(authCheck.next_steps)}`
    );
    const match = step.match(/`([^`]+)`/);
    assert.ok(match, `doctor auth.credentials next_steps must include a backtick command: ${step}`);
    return match[1];
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function assertSafeAuthSetSnippet(code, source) {
  assert.match(
    code,
    /trap 'unset PASS' EXIT/,
    "auth-set example must unset PASS via an EXIT trap"
  );
  assert.match(
    code,
    /IFS= read -rs PASS \|\| exit \$\?/,
    "auth-set example must use IFS= read -rs PASS with explicit failure handling"
  );
  assert.match(
    code,
    new RegExp(
      `printf '%s' "\\$PASS" \\| university-fetch auth-set --source ${source} --username "?(?:\\$STUDENT_ID|your-student-id)"?`
    ),
    "auth-set example must pipe the password via stdin without command-line arguments"
  );
  assert.ok(
    code.includes("(") && code.includes(")"),
    "auth-set example must run in a scoped subshell"
  );
  assert.ok(
    code.indexOf("trap 'unset PASS' EXIT") < code.indexOf("IFS= read -rs PASS"),
    "EXIT trap must be installed before reading the password"
  );
  assert.ok(
    code.indexOf("IFS= read -rs PASS") < code.indexOf("university-fetch auth-set"),
    "password must be read before invoking auth-set"
  );
}

const readmeText = fs.readFileSync(README_PATH, "utf8");
const readmeMoodle = extractReadmeAuthSetBlock(readmeText, "moodle");
const readmeWebclass = extractReadmeAuthSetBlock(readmeText, "webclass");
const installTemplate = extractInstallAuthSetTemplate();
const doctorAuthSetTemplate = await extractDoctorAuthSetTemplate();

const DOCTOR_SNIPPET_VARIANTS = [
  {
    label: "doctor next_steps moodle example",
    source: "moodle",
    usesStudentIdVar: false,
    code: instantiateInstallSnippet(doctorAuthSetTemplate, "moodle"),
  },
  {
    label: "doctor next_steps webclass example",
    source: "webclass",
    usesStudentIdVar: false,
    code: instantiateInstallSnippet(doctorAuthSetTemplate, "webclass"),
  },
];

const SNIPPET_VARIANTS = [
  {
    label: "README moodle example",
    source: "moodle",
    usesStudentIdVar: true,
    code: readmeMoodle.code,
  },
  {
    label: "README webclass example",
    source: "webclass",
    usesStudentIdVar: true,
    code: readmeWebclass.code,
  },
  {
    label: "install.sh moodle example",
    source: "moodle",
    usesStudentIdVar: false,
    code: instantiateInstallSnippet(installTemplate, "moodle"),
  },
  {
    label: "install.sh webclass example",
    source: "webclass",
    usesStudentIdVar: false,
    code: instantiateInstallSnippet(installTemplate, "webclass"),
  },
  ...DOCTOR_SNIPPET_VARIANTS,
];

function buildHarnessScript(snippet, setErrexit) {
  const lines = [];
  if (setErrexit) lines.push("set -e");
  lines.push(
    "unset() {",
    '  if [ "${1-}" = "PASS" ]; then',
    '    builtin unset "$@"',
    '    if [ "${PASS+x}" = "x" ]; then',
    "      printf 'TRAP_UNSET_FAILED\\n'",
    "    else",
    "      printf 'TRAP_UNSET_OK\\n'",
    "    fi",
    "    return 0",
    "  fi",
    '  builtin unset "$@"',
    "}",
    'trap \'printf "PARENT_STATUS=%s\\n" "$?"; if [ "${PASS+x}" = "x" ]; then printf "PARENT_PASS_SET\\n"; else printf "PARENT_PASS_UNSET\\n"; fi\' EXIT',
    snippet
  );
  return lines.join("\n");
}

function runAuthSnippet({ shell, snippet, setErrexit, stdin, stubExit }) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p5r3-auth-"));
  try {
    const binDir = path.join(workDir, "bin");
    fs.mkdirSync(binDir);
    const stubPath = path.join(binDir, "university-fetch");
    fs.writeFileSync(stubPath, STUB_SOURCE, { mode: 0o755 });
    fs.chmodSync(stubPath, 0o755);

    const env = {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
      UF_STUB_DIR: workDir,
      UF_STUB_EXIT: String(stubExit),
    };

    const result = spawnSync(shell, ["-c", buildHarnessScript(snippet, setErrexit)], {
      input: stdin,
      encoding: "utf8",
      env,
    });

    let calls = 0;
    try {
      calls = Number(fs.readFileSync(path.join(workDir, "calls"), "utf8")) || 0;
    } catch {}
    let args = null;
    let received = null;
    if (calls > 0) {
      args = JSON.parse(fs.readFileSync(path.join(workDir, "args-0.json"), "utf8"));
      received = fs.readFileSync(path.join(workDir, "stdin-0.bin"));
    }
    return {
      error: result.error,
      status: result.status,
      signal: result.signal,
      stdout: result.stdout || "",
      stderr: result.stderr || "",
      calls,
      args,
      received,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function describeRun(context, result) {
  return JSON.stringify(
    {
      context,
      status: result.status,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
      calls: result.calls,
      args: result.args,
    },
    null,
    2
  );
}

test("P5R3-F6 / P5R4-F10: README, install.sh, and doctor auth-set examples have the required safe structure", () => {
  for (const variant of SNIPPET_VARIANTS) {
    assertSafeAuthSetSnippet(variant.code, variant.source);
  }
});

test("P5R4-F10: doctor next_steps auth-set commands pass bash -n and avoid legacy read -s form", () => {
  assert.ok(
    !doctorAuthSetTemplate.includes("read -s PASS &&"),
    `doctor auth-set guidance must not use legacy read -s form: ${doctorAuthSetTemplate}`
  );
  assert.ok(
    !doctorAuthSetTemplate.includes("&& unset PASS"),
    `doctor auth-set guidance must unset PASS via EXIT trap: ${doctorAuthSetTemplate}`
  );
  for (const variant of DOCTOR_SNIPPET_VARIANTS) {
    assertSafeAuthSetSnippet(variant.code, variant.source);
    const result = spawnSync("bash", ["-n"], { input: variant.code, encoding: "utf8" });
    assert.equal(
      result.status,
      0,
      `bash -n failed for ${variant.label}: ${result.stderr}`
    );
  }
});

test("P5R3-F6: all bash code blocks in README pass bash -n", () => {
  const blocks = extractFencedCodeBlocks(readmeText, "bash");
  assert.ok(blocks.length > 0, "README must contain bash code blocks");
  for (const block of blocks) {
    const result = spawnSync("bash", ["-n"], { input: block.code, encoding: "utf8" });
    assert.equal(
      result.status,
      0,
      `bash -n failed for README bash block starting at line ${block.startLine}: ${result.stderr}`
    );
  }
});

test("P5R5-F10: README pipes resolve-items into fetch-items --input - without predictable /tmp JSON files", () => {
  const blocks = extractFencedCodeBlocks(readmeText, "bash");
  const fetchBlocks = blocks.filter((block) =>
    block.code.includes("university-fetch fetch-items")
  );
  assert.ok(fetchBlocks.length > 0, "README must contain a fetch-items example");
  for (const block of fetchBlocks) {
    assert.match(
      block.code,
      /^university-fetch resolve-items\b[^\n]*\\\n\s*\|\s*university-fetch fetch-items --input -(?=\s|$)/m,
      `README fetch-items example must pipe resolve-items into fetch-items --input - (block at line ${block.startLine})`
    );
    assert.doesNotMatch(
      block.code,
      /fetch-items\b[^\n]*--input\s+(?!-)\S+/,
      `README fetch-items example must read stdin instead of a file path (block at line ${block.startLine})`
    );
  }
  assert.doesNotMatch(
    readmeText,
    /\/tmp\/[^\s`'"]*\.json\b/,
    "README must not write resolved course metadata to a predictable /tmp/*.json path"
  );
});

test("P5R3-F6: scripts/install.sh passes bash -n", () => {
  const result = spawnSync("bash", ["-n", INSTALL_PATH], { encoding: "utf8" });
  assert.equal(result.status, 0, `bash -n failed for scripts/install.sh: ${result.stderr}`);
});

test("P5R3-F7: README test section documents platform scope and prerequisites", () => {
  const start = readmeText.indexOf("## テスト");
  const end = readmeText.indexOf("## ライセンス", start);
  assert.ok(start >= 0 && end > start, "README must contain the test section");
  const section = readmeText.slice(start, end);
  assert.match(section, /npm test/);
  assert.match(section, /macOS \/ Linux 共通の Node\.js テストスイート/);
  assert.match(section, /Playwright Chromium の導入環境で実行/);
  assert.match(section, /python3 -m unittest discover -s vpn-helper-linux\/tests -v/);
  assert.match(section, /Linux 向け VPN ヘルパー（systemd \/ AF_UNIX）のテストスイート/);
  assert.match(section, /Linux 上で全件実行/);
  assert.match(section, /macOS などの非 Linux 環境では Linux 固有テストが自動スキップされます/);
});

test("P5R6-F3: README documents Python 3.11+ for vpn-helper-linux and its test suite", () => {
  const setupStart = readmeText.indexOf("### 1. 前提ソフトウェア");
  const setupEnd = readmeText.indexOf("### 2. インストール", setupStart);
  assert.ok(
    setupStart >= 0 && setupEnd > setupStart,
    "README must contain the prerequisites section"
  );
  const prerequisites = readmeText.slice(setupStart, setupEnd);
  assert.match(
    prerequisites,
    /Python 3\.8\+/,
    "README prerequisites must keep Python 3.8+ for the core CLI"
  );
  assert.ok(
    prerequisites
      .split(/\r?\n/)
      .some(
        (line) =>
          /Python 3\.11\+/.test(line) &&
          /vpn-helper-linux/.test(line) &&
          /テスト|tests/.test(line)
      ),
    "README prerequisites must state that Python 3.11+ is required for vpn-helper-linux and its tests"
  );

  const testStart = readmeText.indexOf("## テスト");
  const testEnd = readmeText.indexOf("## ライセンス", testStart);
  assert.ok(testStart >= 0 && testEnd > testStart, "README must contain the test section");
  const testSection = readmeText.slice(testStart, testEnd);
  assert.ok(
    testSection
      .split(/\r?\n/)
      .some(
        (line) =>
          /Python 3\.11\+/.test(line) && /vpn-helper-linux\/tests/.test(line)
      ),
    "README test section must state that the vpn-helper-linux test suite requires Python 3.11+"
  );
});

test("W2A1-F1: README requires Node.js >= 22.1 (22.1.0+) because of URL.parse", () => {
  const setupStart = readmeText.indexOf("### 1. 前提ソフトウェア");
  const setupEnd = readmeText.indexOf("### 2. インストール", setupStart);
  assert.ok(
    setupStart >= 0 && setupEnd > setupStart,
    "README must contain the prerequisites section"
  );
  const prerequisites = readmeText.slice(setupStart, setupEnd);
  assert.match(prerequisites, /Node\.js >= 22\.1/);
  assert.match(prerequisites, /22\.1\.0/);
  assert.match(prerequisites, /URL\.parse/);
  assert.doesNotMatch(
    readmeText,
    /Node\.js >= 22(?![.0-9])/,
    "README must not retain the stale Node.js >= 22 minimum"
  );
  assert.match(
    readmeText,
    /セットアップスクリプトは Node\.js >= 22\.1/,
    "setup script description must use the Node.js >= 22.1 minimum"
  );
});

test("W2A1-F2: README documents Linux/WSL2 Chromium deps and headed login GUI requirements", () => {
  const installDepsIndex = readmeText.indexOf("npx playwright install-deps chromium");
  assert.ok(
    installDepsIndex >= 0,
    "README must document `npx playwright install-deps chromium` for Linux/WSL2"
  );
  const context = readmeText.slice(
    Math.max(0, installDepsIndex - 500),
    installDepsIndex + 800
  );
  assert.match(context, /Debian\/Ubuntu/);
  assert.match(context, /WSL2/);
  assert.match(context, /headed/);
  assert.match(context, /GUI/);
  assert.match(context, /WSLg/);
  assert.match(context, /X11/);
  assert.match(context, /Wayland/);
  assert.match(readmeText, /university-fetch login/);
  assert.match(readmeText, /DISPLAY/);
  assert.match(readmeText, /WAYLAND_DISPLAY/);
});

test("W2A1-F3: README recommends external VPN and scopes helper/oci_vault to OCI environments", () => {
  const start = readmeText.indexOf("## VPN ヘルパーと CIS Moodle 接続");
  const end = readmeText.indexOf("## 3層資料取得コマンド（CLI）", start);
  assert.ok(start >= 0 && end > start, "README must contain the VPN helper section");
  const section = readmeText.slice(start, end);
  assert.match(
    section,
    /external[^\n]{0,120}推奨|推奨[^\n]{0,120}external/,
    "README must recommend vpn.mode external for ordinary local setups"
  );
  assert.match(section, /vpn-helper-linux/);
  assert.match(section, /`oci_vault`/);
  assert.match(section, /Instance Principal/);
  assert.match(section, /OCI Python SDK/);
  assert.match(section, /systemd/);
  assert.match(section, /特権/);
  assert.match(section, /通常のローカル PC/);
  assert.match(section, /macOS/);
  assert.match(section, /同梱されていません/);
  assert.match(section, /別途インストール/);
  assert.match(section, /Keychain/);
  assert.equal(
    new RegExp(["oracle", "mcp", "service", "account"].join("[\\s_-]+"), "i").test(readmeText),
    false,
    "README must not contain internal service account wording"
  );
});

test("W2A1-F4: README switches auth backend before auth-set examples and documents prerequisites", () => {
  const keychainCommand = "university-fetch config set auth.backend keychain";
  const secretServiceCommand = "university-fetch config set auth.backend secret_service";
  const firstAuthSetIndex = readmeText.indexOf("university-fetch auth-set");
  assert.ok(firstAuthSetIndex >= 0, "README must contain auth-set examples");
  const keychainIndex = readmeText.indexOf(keychainCommand);
  const secretServiceIndex = readmeText.indexOf(secretServiceCommand);
  assert.ok(keychainIndex >= 0, "README must show the macOS keychain backend switch command");
  assert.ok(
    secretServiceIndex >= 0,
    "README must show the Linux secret_service backend switch command"
  );
  assert.ok(
    keychainIndex < firstAuthSetIndex && secretServiceIndex < firstAuthSetIndex,
    "auth backend switch commands must appear before the auth-set examples"
  );
  const bashBlocks = extractFencedCodeBlocks(readmeText, "bash");
  const switchBlock = bashBlocks.find(
    (block) =>
      block.code.includes(keychainCommand) && block.code.includes(secretServiceCommand)
  );
  assert.ok(switchBlock, "auth backend switch commands must appear in a bash block");
  assert.ok(
    switchBlock.startLine < extractReadmeAuthSetBlock(readmeText, "moodle").startLine,
    "auth backend switch block must precede the moodle auth-set block"
  );
  assert.match(readmeText, /Swift/);
  assert.match(readmeText, /libsecret-tools/);
  assert.match(
    readmeText,
    /`none`[^\n]{0,160}`?auth-set`? は不要/,
    "README must note that users staying on none skip auth-set"
  );
});

test("W2A1-F5: README scopes login to authenticated LMS ops and explains CDP/pipe lifecycle", () => {
  assert.match(readmeText, /認証が必要な LMS 操作（WebClass \/ Hoppii \/ CIS Moodle）/);
  assert.match(readmeText, /認証不要/);
  for (const tool of ["search_materials", "search_opac", "search_syllabus", "list_faculty_news"]) {
    assert.ok(
      readmeText.includes(tool),
      `README must identify unauthenticated/local MCP tool ${tool}`
    );
  }
  assert.match(readmeText, /browser-stop/);
  assert.match(readmeText, /専用 CDP ブラウザ/);
  assert.match(readmeText, /所有プロセス(?:（MCP サーバー）)?の終了時に閉じ/);
  assert.match(readmeText, /MCP サーバー専用/);
  assert.doesNotMatch(
    readmeText,
    /初回ログインを CLI（`university-fetch login --pretty`）で完了させてから起動してください。\n/,
    "MCP section must not state an unconditional login prerequisite"
  );
});

test("W2A1-F6: README documents diff-tasks input JSON contract with a valid synthetic example", () => {
  const start = readmeText.indexOf("## 締切・時間割・タスク差分");
  const end = readmeText.indexOf("## 取得済み資料の検索", start);
  assert.ok(start >= 0 && end > start, "README must contain the tasks section");
  const section = readmeText.slice(start, end);
  assert.match(section, /5,000/);
  assert.match(section, /完全なスナップショット/);
  for (const field of [
    "url",
    "title",
    "category",
    "status",
    "course_code",
    "course_name",
    "lms_url",
    "formal_due_at",
  ]) {
    assert.ok(
      section.includes(`\`${field}\``),
      `README diff-tasks contract must document field ${field}`
    );
  }
  for (const category of ["大学課題", "試験・小テスト"]) {
    assert.ok(section.includes(category), `README must document category ${category}`);
  }
  for (const status of ["未着手", "進行中", "完了", "提出済み", "差し戻し", "取り下げ"]) {
    assert.ok(section.includes(status), `README must document status ${status}`);
  }
  assert.match(section, /app\.notion\.com/);
  assert.match(section, /notion\.so/);
  assert.match(section, /www\.notion\.so/);
  assert.match(section, /32 桁/);
  assert.match(section, /UUID/);

  const jsonBlocks = extractFencedCodeBlocks(section, "json");
  const tasks = jsonBlocks.map((block) => JSON.parse(block.code)).find(Array.isArray);
  assert.ok(
    Array.isArray(tasks) && tasks.length > 0 && tasks.length <= 5000,
    "README must contain a valid diff-tasks JSON array example"
  );
  const allowedKeys = new Set([
    "url",
    "title",
    "category",
    "status",
    "course_code",
    "course_name",
    "lms_url",
    "formal_due_at",
  ]);
  const categories = new Set(["大学課題", "試験・小テスト"]);
  const statuses = new Set(["未着手", "進行中", "完了", "提出済み", "差し戻し", "取り下げ"]);
  const notionPageId = /(?:^|-)([0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
  const seenUrls = new Set();
  for (const task of tasks) {
    assert.ok(task && typeof task === "object" && !Array.isArray(task));
    for (const key of Object.keys(task)) {
      assert.ok(allowedKeys.has(key), `unexpected diff-tasks example property: ${key}`);
    }
    assert.equal(typeof task.title, "string");
    assert.ok(task.title.trim());
    assert.ok(categories.has(task.category));
    assert.ok(statuses.has(task.status));
    const url = new URL(task.url);
    assert.equal(url.protocol, "https:");
    assert.ok(["app.notion.com", "notion.so", "www.notion.so"].includes(url.hostname));
    assert.equal(url.username, "");
    assert.equal(url.password, "");
    assert.equal(url.port, "");
    assert.match(url.pathname.split("/").at(-1), notionPageId);
    assert.equal(seenUrls.has(task.url), false);
    seenUrls.add(task.url);
    for (const key of ["course_code", "course_name", "lms_url", "formal_due_at"]) {
      if (task[key] != null) assert.equal(typeof task[key], "string");
    }
  }
});

test("W2A1-F7: README documents course-sites.json schema example and shipped template stays empty", () => {
  assert.match(readmeText, /course-sites\.json/);
  assert.match(readmeText, /logic-schedule/);
  for (const field of ["course_code", "course_name", "course_url", "parser"]) {
    assert.ok(
      readmeText.includes(`\`${field}\``),
      `README course-sites guidance must document field ${field}`
    );
  }
  assert.match(readmeText, /末尾 `\/` 必須/);

  const jsonBlocks = extractFencedCodeBlocks(readmeText, "json");
  const example = jsonBlocks
    .map((block) => JSON.parse(block.code))
    .find((value) => value && Array.isArray(value.courses) && value.courses.length > 0);
  assert.ok(example, "README must contain a synthetic course-sites.json example");
  const codes = new Set();
  const urls = new Set();
  for (const entry of example.courses) {
    for (const key of ["course_code", "course_name", "course_url"]) {
      assert.equal(typeof entry[key], "string");
      assert.ok(entry[key].trim());
    }
    assert.match(entry.course_code, /^[A-Za-z0-9._-]+$/);
    assert.equal(codes.has(entry.course_code.toLowerCase()), false);
    codes.add(entry.course_code.toLowerCase());
    assert.equal(entry.parser, "logic-schedule");
    const url = new URL(entry.course_url);
    assert.equal(url.protocol, "https:");
    assert.equal(url.username, "");
    assert.equal(url.password, "");
    assert.equal(url.search, "");
    assert.equal(url.hash, "");
    assert.equal(url.pathname.endsWith("/"), true);
    const canonical = `${url.origin.toLowerCase()}${url.pathname.replace(/\/+$/, "")}`;
    assert.equal(urls.has(canonical), false);
    urls.add(canonical);
  }

  const templatePath = path.join(REPO_ROOT, "config", "course-sites.json");
  const template = JSON.parse(fs.readFileSync(templatePath, "utf8"));
  assert.deepEqual(template, { courses: [] });
});

test("W2A3-F1: README scopes systemd/privileged networking to vpn-helper-linux and keeps standalone oci_vault minimal", () => {
  const start = readmeText.indexOf("## VPN ヘルパーと CIS Moodle 接続");
  const end = readmeText.indexOf("## 3層資料取得コマンド（CLI）", start);
  assert.ok(start >= 0 && end > start, "README must contain the VPN helper section");
  const section = readmeText.slice(start, end);
  const lines = section.split(/\r?\n/);

  const helperBullet = lines.find(
    (line) => line.includes("`vpn-helper-linux/`") && line.includes("systemd")
  );
  assert.ok(helperBullet, "README must state that vpn-helper-linux requires systemd");
  assert.match(helperBullet, /特権ネットワーク操作/);
  assert.match(helperBullet, /Instance Principal/);
  assert.match(helperBullet, /OCI Python SDK/);
  assert.doesNotMatch(
    helperBullet,
    /oci_vault/,
    "README must not combine vpn-helper-linux systemd/privileged requirements with oci_vault"
  );

  const ociVaultBullet = lines.find(
    (line) => line.includes("`oci_vault`") && line.includes("バックエンド")
  );
  assert.ok(ociVaultBullet, "README must describe standalone oci_vault backend requirements");
  assert.match(ociVaultBullet, /Instance Principal/);
  assert.match(ociVaultBullet, /OCI Python SDK/);
  assert.match(
    ociVaultBullet,
    /systemd や特権ネットワーク操作は必要ありません/,
    "README must state that standalone oci_vault does not require systemd or privileged networking"
  );
  assert.doesNotMatch(
    ociVaultBullet,
    /前提として/,
    "README must not impose helper systemd/privileged networking prerequisites on oci_vault"
  );
});

test("W2A3-F2: README and install.sh document CDP browser lifecycle and scope login guidance", () => {
  const handoffLines = readmeText
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.includes("pipe") &&
        line.includes("引き継") &&
        /セッション Cookie を自動(?:的に)?移行/.test(line) &&
        /自動停止/.test(line) &&
        line.includes("browser-stop")
    );
  assert.ok(
    handoffLines.length >= 1,
    "README must explain that the dedicated CDP browser stays running until MCP pipe handoff (automatic cookie migration and owned CDP browser stop) or explicit browser-stop"
  );

  const installText = fs.readFileSync(INSTALL_PATH, "utf8");
  const nextStart = installText.indexOf('echo "=== Next steps ==="');
  const nextEnd = installText.indexOf('echo "=== setup complete ==="', nextStart);
  assert.ok(nextStart >= 0 && nextEnd > nextStart, "install.sh must print a Next steps section");
  const nextSteps = installText.slice(nextStart, nextEnd);
  assert.match(nextSteps, /First-time setup: university-fetch init --pretty/);
  assert.match(nextSteps, /--yes/);
  assert.match(nextSteps, /--create-base-dir/);
  assert.match(nextSteps, /Verify environment: university-fetch doctor --pretty/);
  assert.match(nextSteps, /Authenticated LMS operations \(WebClass \/ Hoppii \/ CIS Moodle\)/);
  assert.match(nextSteps, /university-fetch login --pretty/);
  assert.doesNotMatch(
    nextSteps,
    /Sign in via CLI FIRST before starting MCP/,
    "install.sh must not present login as an unconditional MCP prerequisite"
  );
  assert.match(nextSteps, /pipe handoff/);
  assert.match(nextSteps, /browser-stop/);
  assert.match(nextSteps, /work without login/);

  const printedLoginLines = installText
    .split(/\r?\n/)
    .filter(
      (line) =>
        /(?:log_info|echo)/.test(line) &&
        (/university-fetch login --pretty/.test(line) ||
          /(?:run|then) 'university-fetch login'/.test(line))
    );
  assert.ok(printedLoginLines.length > 0, "install.sh must print login guidance");
  for (const line of printedLoginLines) {
    assert.match(
      line,
      /authenticated LMS operations/i,
      `printed login guidance must be scoped to authenticated LMS operations: ${line}`
    );
  }

  if (fs.existsSync("/bin/bash")) {
    const result = spawnSync("/bin/bash", ["-n", INSTALL_PATH], { encoding: "utf8" });
    assert.equal(
      result.status,
      0,
      `/bin/bash -n failed for scripts/install.sh (Bash 3.2 compatibility): ${result.stderr}`
    );
  }
});

test("W2A3-F3: diff-tasks README example uses null/absent lms_url instead of an unrecognized synthetic URL", () => {
  const start = readmeText.indexOf("## 締切・時間割・タスク差分");
  const end = readmeText.indexOf("## 取得済み資料の検索", start);
  assert.ok(start >= 0 && end > start, "README must contain the tasks section");
  const section = readmeText.slice(start, end);
  const jsonBlocks = extractFencedCodeBlocks(section, "json");
  const tasks = jsonBlocks.map((block) => JSON.parse(block.code)).find(Array.isArray);
  assert.ok(Array.isArray(tasks) && tasks.length > 0, "README must contain a diff-tasks JSON array example");
  for (const task of tasks) {
    assert.ok(
      task.lms_url == null,
      `synthetic diff-tasks example must leave lms_url null/omitted, got ${JSON.stringify(task.lms_url)}`
    );
  }
  assert.doesNotMatch(section, /lms\.example/i);
});

test("W2A3-F4: vpn-helper README scopes VPN_HELPER_SOCKET_GROUP non-root access and keeps admin stop root-only", () => {
  const helperReadme = fs.readFileSync(VPN_HELPER_README_PATH, "utf8");
  const lines = helperReadme.split(/\r?\n/);
  const groupLines = lines.filter((line) => line.includes("VPN_HELPER_SOCKET_GROUP"));
  assert.ok(groupLines.length > 0, "vpn-helper README must document VPN_HELPER_SOCKET_GROUP");
  assert.ok(
    groupLines.some(
      (line) =>
        /非 root|root 以外/.test(line) &&
        /status/.test(line) &&
        /start/.test(line) &&
        /stop_owned/.test(line)
    ),
    "vpn-helper README must document non-root status/start/stop_owned access via VPN_HELPER_SOCKET_GROUP"
  );
  assert.ok(
    lines.some(
      (line) =>
        /stop/.test(line) &&
        /root/.test(line) &&
        /必要|要求|のみ|限る/.test(line) &&
        /強制|管理/
    ),
    "vpn-helper README must document that administrative forced stop still requires root"
  );
  assert.doesNotMatch(
    helperReadme,
    /root 以外で `status`／`stop` を実行したい場合/,
    "vpn-helper README must not claim non-root stop access via the socket group"
  );
});

test("P5R3-F6: bash is available on the test host", () => {
  assert.ok(AVAILABLE_SHELLS.includes("bash"), "bash must be available on PATH");
});

const PASSWORD = "  ab\\cd  ";
const STUDENT_ID = "your-student-id";

for (const shell of AVAILABLE_SHELLS) {
  for (const setErrexit of [false, true]) {
    for (const variant of SNIPPET_VARIANTS) {
      const modeLabel = setErrexit ? "with set -e" : "without set -e";
      test(`P5R3-F6: ${variant.label} under ${shell} ${modeLabel}`, () => {
        const base = {
          shell,
          snippet: variant.code,
          setErrexit,
        };
        const expectedArgs = [
          "auth-set",
          "--source",
          variant.source,
          "--username",
          STUDENT_ID,
        ];

        // 1. Leading/trailing spaces and backslashes are preserved exactly.
        {
          const context = `${variant.label} / ${shell} / ${modeLabel} / spaces+backslash`;
          const result = runAuthSnippet({
            ...base,
            stdin: `${PASSWORD}\n`,
            stubExit: 0,
          });
          assert.equal(result.error, undefined, describeRun(context, result));
          assert.equal(result.status, 0, describeRun(context, result));
          assert.equal(result.calls, 1, describeRun(context, result));
          assert.deepEqual(result.args, expectedArgs, describeRun(context, result));
          assert.deepEqual(
            result.received,
            Buffer.from(PASSWORD, "utf8"),
            describeRun(context, result)
          );
          assert.match(result.stdout, /TRAP_UNSET_OK/, describeRun(context, result));
          assert.match(result.stdout, /PARENT_STATUS=0/, describeRun(context, result));
          assert.match(result.stdout, /PARENT_PASS_UNSET/, describeRun(context, result));
          assert.doesNotMatch(result.stdout, /PARENT_PASS_SET/, describeRun(context, result));
          assert.doesNotMatch(result.stdout, /TRAP_UNSET_FAILED/, describeRun(context, result));
        }

        // 2. Partial input without a trailing newline fails before invoking auth-set.
        {
          const context = `${variant.label} / ${shell} / ${modeLabel} / partial input`;
          const result = runAuthSnippet({
            ...base,
            stdin: "partial",
            stubExit: 0,
          });
          assert.equal(result.error, undefined, describeRun(context, result));
          assert.notEqual(result.status, 0, describeRun(context, result));
          assert.equal(result.calls, 0, describeRun(context, result));
          assert.match(result.stdout, /TRAP_UNSET_OK/, describeRun(context, result));
          assert.match(result.stdout, /PARENT_PASS_UNSET/, describeRun(context, result));
          assert.doesNotMatch(result.stdout, /PARENT_PASS_SET/, describeRun(context, result));
          assert.match(result.stdout, /PARENT_STATUS=[1-9]\d*/, describeRun(context, result));
        }

        // 3. A failing auth-set exits non-zero and still unsets PASS everywhere.
        {
          const context = `${variant.label} / ${shell} / ${modeLabel} / failing stub`;
          const result = runAuthSnippet({
            ...base,
            stdin: `${PASSWORD}\n`,
            stubExit: 1,
          });
          assert.equal(result.error, undefined, describeRun(context, result));
          assert.notEqual(result.status, 0, describeRun(context, result));
          assert.equal(result.calls, 1, describeRun(context, result));
          assert.deepEqual(result.args, expectedArgs, describeRun(context, result));
          assert.deepEqual(
            result.received,
            Buffer.from(PASSWORD, "utf8"),
            describeRun(context, result)
          );
          assert.match(result.stdout, /TRAP_UNSET_OK/, describeRun(context, result));
          assert.match(result.stdout, /PARENT_PASS_UNSET/, describeRun(context, result));
          assert.doesNotMatch(result.stdout, /PARENT_PASS_SET/, describeRun(context, result));
          assert.match(result.stdout, /PARENT_STATUS=1/, describeRun(context, result));
        }

        // 4. A passing auth-set exits 0 with exact arguments and password.
        {
          const context = `${variant.label} / ${shell} / ${modeLabel} / passing stub`;
          const result = runAuthSnippet({
            ...base,
            stdin: `${PASSWORD}\n`,
            stubExit: 0,
          });
          assert.equal(result.error, undefined, describeRun(context, result));
          assert.equal(result.status, 0, describeRun(context, result));
          assert.equal(result.calls, 1, describeRun(context, result));
          assert.deepEqual(result.args, expectedArgs, describeRun(context, result));
          assert.deepEqual(
            result.received,
            Buffer.from(PASSWORD, "utf8"),
            describeRun(context, result)
          );
          assert.match(result.stdout, /TRAP_UNSET_OK/, describeRun(context, result));
          assert.match(result.stdout, /PARENT_PASS_UNSET/, describeRun(context, result));
          assert.doesNotMatch(result.stdout, /PARENT_PASS_SET/, describeRun(context, result));
          assert.match(result.stdout, /PARENT_STATUS=0/, describeRun(context, result));
        }
      });
    }
  }
}
