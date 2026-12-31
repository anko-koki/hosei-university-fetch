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
const IS_SOURCE_REPO = fs.existsSync(path.join(REPO_ROOT, "README.public.md"));
const INSTALL_PATH = path.join(REPO_ROOT, "scripts", "install.sh");

const CLI_MCP_PARITY = [
  ["auth_status", "auth-status"],
  ["list_courses", "list-courses"],
  ["list_items", "list-items"],
  ["resolve_items", "resolve-items"],
  ["fetch_items", "fetch-items"],
  ["get_due_items", "get-due-items"],
  ["sweep_due_text", "sweep-due-text"],
  ["get_timetable", "get-timetable"],
  ["get_syllabus_info", "get-syllabus-info"],
  ["search_syllabus", "search-syllabus"],
  ["search_opac", "search-opac"],
  ["get_opac_item", "get-opac-item"],
  ["list_faculty_news", "list-faculty-news"],
  ["get_faculty_news_item", "get-faculty-news-item"],
  ["diff_tasks", "diff-tasks"],
  ["search_materials", "search-materials"],
  ["get_course_updates", "get-course-updates"],
  ["list_hoppii_items", "list-hoppii-items"],
  ["get_hoppii_item", "get-hoppii-item"],
  ["ledger_check", "ledger-check"],
  ["brief", "brief"],
];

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

function collectReadmeVariants() {
  const variants = [];
  for (const name of ["README.public.md", "README.md"]) {
    const filePath = path.join(REPO_ROOT, name);
    if (fs.existsSync(filePath)) {
      variants.push({ label: name, path: filePath, text: fs.readFileSync(filePath, "utf8") });
    }
  }
  assert.ok(variants.length > 0, "Expected README.public.md (source repo) or README.md (snapshot)");
  return variants;
}

test("README architecture: documents 21 tools / 7 domains, local per-user execution, and read-only exceptions", () => {
  for (const { label, text } of collectReadmeVariants()) {
    assert.match(text, /全 21 ツール・7 系統/, `${label} must state all 21 tools / 7 domains`);
    for (const domain of [
      "認証・環境状態",
      "LMS 科目・資料取得",
      "締切・タスク差分",
      "時間割・シラバス",
      "図書館 OPAC",
      "学部お知らせ",
      "Hoppii ポータル",
    ]) {
      assert.ok(text.includes(domain), `${label} must document the 7-domain category "${domain}"`);
    }
    for (const [tool] of CLI_MCP_PARITY) {
      assert.ok(text.includes(`\`${tool}\``), `${label} must document MCP tool ${tool}`);
    }
    assert.match(
      text,
      /各利用者が自分の(?:法政大学)?アカウント/,
      `${label} must document per-user local account execution`
    );
    assert.match(text, /ローカル端末/, `${label} must document local-machine execution`);
    assert.match(
      text,
      /共有サーバーや代理収集サービス/,
      `${label} must state that shared-server / proxy-collection operation is out of scope`
    );
    assert.match(text, /読み取り専用/);
    assert.match(text, /例外 3 点/, `${label} must document the 3 explicit exceptions`);
    for (const exception of ["fetch_items", "get_course_updates", "get_hoppii_item"]) {
      assert.ok(text.includes(exception), `${label} must document exception ${exception}`);
    }
    assert.match(text, /既読化/);
  }
});

test("README CLI self-discovery: documents university-fetch schema and schema <command>", () => {
  for (const { label, text } of collectReadmeVariants()) {
    assert.match(text, /university-fetch schema\b/, `${label} must document university-fetch schema`);
    assert.ok(
      text.includes("university-fetch schema <command>"),
      `${label} must document university-fetch schema <command>`
    );
    assert.ok(
      text.includes("university-fetch schema search-materials --pretty"),
      `${label} must include a schema search-materials example`
    );
    assert.ok(
      text.includes("university-fetch schema search_materials --pretty"),
      `${label} must include a schema snake_case alias example`
    );
    for (const command of [
      "init",
      "doctor",
      "config",
      "courses",
      "login",
      "browser-stop",
      "auth-set",
      "auth-clear",
    ]) {
      assert.ok(
        text.includes(`\`${command}\``),
        `${label} must list CLI-only command ${command} in schema documentation`
      );
    }
    assert.match(text, /機械可読 JSON/, `${label} must describe schema output as machine-readable JSON`);
    assert.match(
      text,
      /MCP サーバーを起動せず/,
      `${label} must highlight MCP-less self-discovery for Codex / CLI agents`
    );
    assert.match(text, /Codex/, `${label} must mention Codex`);
  }
});

test("README search-materials: documents limit/ext/since/check-exists options, --ext normalization, and metadata-only scope", () => {
  for (const { label, text } of collectReadmeVariants()) {
    for (const required of [
      "--limit <1..500>",
      "--ext <ext1,ext2,...>",
      "--extensions",
      "--since <YYYY-MM-DD",
      "--check-exists",
      "--ext pdf,pptx",
      "--ext .PDF",
      "total_count",
      "truncated",
      "missing_count",
      "exists: true/false",
      "`limit`",
      "`extensions`",
      "`since`",
      "`check_exists`",
    ]) {
      assert.ok(text.includes(required), `${label} must document search-materials token ${required}`);
    }
    assert.ok(text.includes("先頭の `.`"), `${label} must document leading-dot normalization for --ext`);
    assert.match(text, /大文字小文字を無視/, `${label} must document case-insensitive --ext`);
    assert.match(text, /manifest\.json/, `${label} must reference the local fetch ledger manifest.json`);
    assert.match(text, /ローカル取得台帳/, `${label} must describe the local fetch ledger`);
    assert.match(text, /メタデータ/, `${label} must state search-materials searches metadata`);
    assert.match(
      text,
      /PDF や文書内の本文（フルテキスト）は検索しません/,
      `${label} must explicitly state that PDF/document full text is not searched`
    );
  }
});

test("README Gmail note: documents external AI-client Gmail extension / connector pairing", () => {
  for (const { label, text } of collectReadmeVariants()) {
    assert.match(text, /Gmail/, `${label} must include the Gmail integration note`);
    assert.match(text, /意図的に[^\n]*組み込んでいません/, `${label} must state Gmail is intentionally not built in`);
    assert.match(text, /Gmail 拡張 \/ コネクタ/, `${label} must point to the AI client's Gmail extension / connector`);
    assert.match(text, /AI クライアント側/, `${label} must scope Gmail pairing to the AI client side`);
  }
});

test("README freshness: no stale tool counts / MCP-only claims and every bash block passes /bin/bash -n (Bash 3.2)", () => {
  const stalePatterns = [
    ["stale MCP-only claim", /MCP ツール専用|CLI コマンドなし|CLI 未提供|CLI サブコマンドはありません|CLI サブコマンドなし/],
    ["stale MCP-required claim", /MCP サーバーが必須|MCP が必須|MCP のみで(?:利用|動作)|MCP ツールのみ/],
    ["stale historical MCP-only wording", /従来は MCP ツールのみ/],
    ["stale unconditional login wording", /初回ログインは必ず CLI/],
    ["stale tool count", /(?:17|18|19|20|22)\s*(?:個|件)の MCP ツール|MCP 全 (?:17|18|19|20|22) /],
    ["stale domain count", /(?:6|8)\s*系統/],
    ["stale bundled VPN helper path", /vpn-helper-linux/],
    ["stale Node.js >= 22 minimum", /Node\.js >= 22(?![.0-9])/],
    ["stale Swift binary requirement", /\/usr\/bin\/swift/],
  ];
  for (const { label, path: readmePath, text } of collectReadmeVariants()) {
    for (const [reason, pattern] of stalePatterns) {
      assert.doesNotMatch(text, pattern, `${label} contains ${reason}: ${pattern}`);
    }
    const blocks = extractFencedCodeBlocks(text, "bash");
    assert.ok(blocks.length > 0, `${label} must contain bash code blocks`);
    const shells = ["bash"];
    if (fs.existsSync("/bin/bash")) shells.push("/bin/bash");
    for (const shell of shells) {
      for (const block of blocks) {
        const result = spawnSync(shell, ["-n"], { input: block.code, encoding: "utf8" });
        assert.equal(
          result.status,
          0,
          `${shell} -n failed for ${label} bash block starting at line ${block.startLine} (${readmePath}): ${result.stderr}`
        );
      }
    }
  }
});

test("P5R5-F10: README pipes resolve-items into fetch-items --input - without predictable /tmp JSON files, while allowing --items examples", () => {
  const blocks = extractFencedCodeBlocks(readmeText, "bash");
  const fetchBlocks = blocks.filter((block) =>
    block.code.includes("university-fetch fetch-items")
  );
  assert.ok(fetchBlocks.length > 0, "README must contain a fetch-items example");
  for (const block of fetchBlocks) {
    const usesInput = /university-fetch fetch-items\b[^\n]*--input\b/.test(block.code);
    const usesItemIds = /university-fetch fetch-items\b[^\n]*--(?:items|item-ids)\b/.test(block.code);
    if (usesInput) {
      assert.match(
        block.code,
        /^university-fetch resolve-items\b[^\n]*\\\n\s*\|\s*university-fetch fetch-items --input -(?=\s|$)/m,
        `README fetch-items --input example must pipe resolve-items into fetch-items --input - (block at line ${block.startLine})`
      );
      assert.doesNotMatch(
        block.code,
        /fetch-items\b[^\n]*--input\s+(?!-)\S+/,
        `README fetch-items example must read stdin instead of a file path (block at line ${block.startLine})`
      );
    } else {
      assert.ok(
        usesItemIds,
        `README fetch-items example must use --items/--item-ids or the --input - pipe contract (block at line ${block.startLine})`
      );
    }
  }
  assert.doesNotMatch(
    readmeText,
    /\/tmp\/[^\s`'"]*\.json\b/,
    "README must not write resolved course metadata to a predictable /tmp/*.json path"
  );
});

test("CLI-MCP parity: public README documents all 21 MCP tools with canonical CLI commands and no stale MCP-only claims", () => {
  assert.equal(CLI_MCP_PARITY.length, 21);
  const lines = readmeText.split(/\r?\n/);
  for (const [tool, command] of CLI_MCP_PARITY) {
    const row = lines.find(
      (line) =>
        line.trim().startsWith("|") &&
        line.includes(`\`${tool}\``) &&
        line.includes(`\`${command}\``)
    );
    assert.ok(
      row,
      `README must map MCP tool ${tool} to CLI command ${command} in the 21-tool parity table`
    );
    assert.ok(
      readmeText.includes(`university-fetch ${command}`),
      `README must include a CLI usage example for ${command}`
    );
  }
  assert.match(readmeText, /MCP 全 21 ツール ↔ CLI コマンド完全対応表/);
  assert.match(readmeText, /snake_case/);
  assert.match(readmeText, /ログイン/);
  assert.match(readmeText, /読み取り専用/);
  assert.match(readmeText, /例外/);
  assert.doesNotMatch(
    readmeText,
    /MCP ツール専用|CLI コマンドなし|CLI 未提供|CLI サブコマンドはありません|CLI サブコマンドなし/
  );
  assert.doesNotMatch(readmeText, /AGENT_USAGE\.md|DESIGN\.md|oracle-free|MIGRATE_ORACLE/);
});

test("README documents ledger-check, brief, next_steps, and followup_hints", () => {
  for (const { label, text } of collectReadmeVariants()) {
    for (const token of [
      "ledger_check", "ledger-check", "brief", "next_steps", "followup_hints",
      "--verify-hash", "--missing-only", "--include <csv>", "--exclude <csv>",
      "--news-max-items", "--hoppii-limit",
    ]) {
      assert.ok(text.includes(token), `${label} must document ${token}`);
    }
    assert.match(text, /完全オフライン/);
    assert.match(text, /既読化ゼロ/);
  }
});

test("CLI-MCP parity: public README documents CLI search sections, --args-file, detail_args piping, and MCP-less Codex usage", () => {
  for (const command of [
    "search-syllabus",
    "get-syllabus-info",
    "search-opac",
    "get-opac-item",
    "list-faculty-news",
    "get-faculty-news-item",
    "search-materials",
  ]) {
    assert.ok(
      readmeText.includes(`university-fetch ${command}`),
      `README must include CLI examples for ${command}`
    );
  }
  assert.match(readmeText, /## シラバス検索・詳細（CLI）/);
  assert.match(readmeText, /## 図書館 OPAC 検索・詳細（CLI）/);
  assert.match(readmeText, /## 学部お知らせ（CLI）/);
  assert.match(readmeText, /## 取得済み資料の検索/);
  assert.match(readmeText, /## MCP サーバー不要での利用（Codex などの CLI エージェント向け）/);
  assert.match(readmeText, /university-fetch-mcp/);
  assert.match(readmeText, /Codex/);
  assert.match(readmeText, /--args-file <path\|->/);
  assert.match(readmeText, /--args-file -/);
  assert.match(readmeText, /標準入力/);
  assert.match(readmeText, /上書き/);
  assert.match(readmeText, /detail_args/);
  assert.match(readmeText, /jq/);
  assert.match(readmeText, /"ok": false/);
  assert.match(readmeText, /"error"/);
  assert.match(readmeText, /終了コード/);
  assert.match(readmeText, /--pretty/);
  assert.match(readmeText, /機械可読 JSON/);
});

test("CLI-MCP parity: every bash code block in public README (including exported README.md) passes bash -n", () => {
  const blocks = extractFencedCodeBlocks(readmeText, "bash");
  assert.ok(blocks.length >= 10, "README must contain the CLI / agent bash examples");
  for (const block of blocks) {
    const result = spawnSync("bash", ["-n"], { input: block.code, encoding: "utf8" });
    assert.equal(
      result.status,
      0,
      `bash -n failed for README bash block starting at line ${block.startLine}: ${result.stderr}`
    );
  }
});

test("CLI-MCP parity: private README.md and AGENT_USAGE.md document 21-tool parity, agent conventions, and safety boundaries", (t) => {
  if (!IS_SOURCE_REPO) {
    t.skip("private README.md / AGENT_USAGE.md are not exported to the public snapshot");
    return;
  }
  const privateReadme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const agentUsage = fs.readFileSync(path.join(REPO_ROOT, "AGENT_USAGE.md"), "utf8");
  for (const [tool, command] of CLI_MCP_PARITY) {
    assert.ok(agentUsage.includes(`\`${tool}\``), `AGENT_USAGE.md must list MCP tool ${tool}`);
    assert.ok(
      agentUsage.includes(`\`${command}\``),
      `AGENT_USAGE.md must list CLI command ${command}`
    );
    assert.ok(privateReadme.includes(`\`${tool}\``), `README.md must list MCP tool ${tool}`);
    assert.ok(privateReadme.includes(`\`${command}\``), `README.md must list CLI command ${command}`);
  }
  for (const [label, text] of [
    ["README.md", privateReadme],
    ["AGENT_USAGE.md", agentUsage],
  ]) {
    assert.match(text, /--args-file/, `${label} must document --args-file`);
    assert.match(text, /detail_args/, `${label} must document detail_args piping`);
    assert.match(text, /Codex/, `${label} must document Codex/non-MCP CLI usage`);
    assert.match(text, /jq/, `${label} must show jq detail_args piping`);
    assert.match(text, /構造化 JSON/, `${label} must document structured JSON output/errors`);
    assert.match(text, /終了コード/, `${label} must document exit codes`);
  }
  assert.match(agentUsage, /get-hoppii-item/);
  assert.match(agentUsage, /既読化/);
  assert.match(agentUsage, /get-course-updates/);
  assert.match(agentUsage, /course-snapshots/);
  assert.match(agentUsage, /ローカル基準/);
  // Existing private Oracle / migration operational notes must remain intact.
  assert.match(privateReadme, /既存環境からの移行（Oracle \/ macOS）/);
  assert.match(privateReadme, /MIGRATE_ORACLE/);
  assert.match(privateReadme, /config\/oracle-free/);
});

test("W1B: README documents optional Python scope and optional Playwright Chromium (--skip-browser)", () => {
  assert.match(
    readmeText,
    /Python 3\.8\+[\s\S]{0,500}fetch-items[\s\S]{0,120}get-course-updates[\s\S]{0,120}oci_vault/,
    "README must scope Python 3.8+ to fetch-items / get-course-updates / oci_vault"
  );
  assert.match(readmeText, /読み取り専用[^\n]*Python[^\n]*(?:不要|なし|動作)/);
  assert.match(readmeText, /--skip-browser/);
  assert.match(readmeText, /npx playwright install chromium/);
  for (const command of ["search-opac", "search-syllabus", "list-faculty-news", "search-materials", "site"]) {
    assert.ok(
      readmeText.includes(command),
      `README must list auth-free command ${command} in optional Chromium scope`
    );
  }
  assert.match(readmeText, /LMS[^\n]*Playwright Chromium|Playwright Chromium[^\n]*LMS/);
  if (IS_SOURCE_REPO) {
    const privateReadme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    assert.match(privateReadme, /--skip-browser/);
    assert.match(privateReadme, /fetch-items/);
    assert.match(privateReadme, /get-course-updates/);
    assert.match(privateReadme, /oci_vault/);
    assert.match(privateReadme, /npx playwright install chromium/);
  }
});

test("P5R3-F6: scripts/install.sh passes bash -n", () => {
  const result = spawnSync("bash", ["-n", INSTALL_PATH], { encoding: "utf8" });
  assert.equal(result.status, 0, `bash -n failed for scripts/install.sh: ${result.stderr}`);
});

test("P5R3-F7: README test section documents platform scope and external helper tests", () => {
  const start = readmeText.indexOf("## テスト");
  const end = readmeText.indexOf("## ライセンス", start);
  assert.ok(start >= 0 && end > start, "README must contain the test section");
  const section = readmeText.slice(start, end);
  assert.match(section, /npm test/);
  assert.match(section, /macOS \/ Linux 共通の Node\.js テストスイート/);
  assert.match(section, /Playwright Chromium の導入環境で実行/);
  assert.match(section, /https:\/\/github\.com\/anko-koki\/hoppi-vpn-helper/);
  assert.doesNotMatch(section, /vpn-helper-linux/);
  assert.doesNotMatch(section, /python3 -m unittest discover/);
});

test("P5R6-F3: README keeps Python 3.11+ scoped to the external Linux VPN helper", () => {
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
  assert.doesNotMatch(
    prerequisites,
    /Python 3\.11\+/,
    "university-fetch prerequisites must not require Python 3.11+ for the external VPN helper"
  );
  assert.doesNotMatch(prerequisites, /vpn-helper-linux/);

  const vpnStart = readmeText.indexOf("## VPN ヘルパーと CIS Moodle 接続");
  const vpnEnd = readmeText.indexOf("## 3層資料取得コマンド（CLI）", vpnStart);
  assert.ok(vpnStart >= 0 && vpnEnd > vpnStart, "README must contain the VPN helper section");
  const vpnSection = readmeText.slice(vpnStart, vpnEnd);
  assert.ok(
    vpnSection
      .split(/\r?\n/)
      .some((line) => /Python 3\.11\+/.test(line) && /linux/i.test(line)),
    "README VPN helper section must state that the external Linux helper requires Python 3.11+"
  );
  assert.doesNotMatch(
    readmeText.slice(0, vpnStart),
    /Python 3\.11\+/,
    "Python 3.11+ must not be documented before the VPN helper section"
  );
  assert.doesNotMatch(
    readmeText.slice(vpnEnd),
    /Python 3\.11\+/,
    "Python 3.11+ must not be documented after the VPN helper section"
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

test("W2A1-F3: README recommends external VPN and points helper docs to the independent repository", () => {
  const start = readmeText.indexOf("## VPN ヘルパーと CIS Moodle 接続");
  const end = readmeText.indexOf("## 3層資料取得コマンド（CLI）", start);
  assert.ok(start >= 0 && end > start, "README must contain the VPN helper section");
  const section = readmeText.slice(start, end);
  assert.match(
    section,
    /external[^\n]{0,120}推奨|推奨[^\n]{0,120}external/,
    "README must recommend vpn.mode external for ordinary local setups"
  );
  for (const url of [
    "https://github.com/anko-koki/hoppi-vpn-helper",
    "https://github.com/anko-koki/hoppi-vpn-helper/tree/main/macos",
    "https://github.com/anko-koki/hoppi-vpn-helper/tree/main/linux",
    "https://github.com/anko-koki/hoppi-vpn-helper/releases",
  ]) {
    assert.ok(section.includes(url), `README VPN helper section must link ${url}`);
  }
  assert.equal(
    section.includes("vpn-helper-linux"),
    false,
    "README must not reference the removed bundled vpn-helper-linux directory"
  );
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
  assert.match(section, /university-fetch:vpn/);
  assert.match(section, /local\.hoppiidesk\.app\.vpn/);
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
  assert.match(readmeText, /\/usr\/bin\/security/);
  assert.doesNotMatch(readmeText, /\/usr\/bin\/swift/);
  assert.match(readmeText, /Swift[^\n]*(?:不要|必要ありません)|(?:不要|必要ありません)[^\n]*Swift/);
  assert.match(readmeText, /Xcode Command Line Tools/);
  assert.match(readmeText, /vpn-credentials\.cjs set/);
  assert.match(readmeText, /Hoppi VPN\.app/);
  assert.match(readmeText, /Always Allow/);
  assert.match(readmeText, /常に許可/);
  assert.match(readmeText, /Chromium Safe Storage/);
  assert.match(readmeText, /`cdp`/);
  assert.match(readmeText, /browser-stop/);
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

test("W2A3-F1: README scopes systemd/privileged networking to the external Linux helper and keeps standalone oci_vault minimal", () => {
  const start = readmeText.indexOf("## VPN ヘルパーと CIS Moodle 接続");
  const end = readmeText.indexOf("## 3層資料取得コマンド（CLI）", start);
  assert.ok(start >= 0 && end > start, "README must contain the VPN helper section");
  const section = readmeText.slice(start, end);
  const lines = section.split(/\r?\n/);

  const helperBullet = lines.find(
    (line) => line.includes("`linux/`") && line.includes("systemd")
  );
  assert.ok(helperBullet, "README must state that the external Linux helper requires systemd");
  assert.match(helperBullet, /特権ネットワーク操作/);
  assert.match(helperBullet, /Instance Principal/);
  assert.match(helperBullet, /OCI Python SDK/);
  assert.match(helperBullet, /Python 3\.11\+/);
  assert.doesNotMatch(
    helperBullet,
    /oci_vault/,
    "README must not combine external Linux helper systemd/privileged requirements with oci_vault"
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
