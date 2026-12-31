import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ledgerCheck,
  getBrief,
  getCourseUpdates,
  getDueItems,
  loadRuntimeConfig,
} from "../src/index.mjs";
import { redactText } from "../src/core/redact.mjs";
import { getBrief as getBriefLayer, BRIEF_SECTIONS } from "../src/layers/brief.mjs";
import { ledgerCheck as ledgerCheckLayer } from "../src/layers/ledger-check.mjs";
import { NEWS_FACULTIES } from "../src/layers/faculty-news-faculties.mjs";
import {
  MCP_CLI_TOOL_MAP,
  CLI_TO_MCP_TOOL_MAP,
  KNOWN_MCP_COMMANDS,
  CLI_COMMAND_FLAGS,
  CLI_ONLY_COMMANDS,
  listCliSchemaCommands,
  describeCliSchemaCommand,
  resolveMcpCommand,
  parseArgsFileText,
  extractToolArgsFromFlags,
  dispatchMcpParityCommand,
  computeMcpCliExitCode,
  validateMcpToolArgs,
} from "../src/cli/mcp-parity.mjs";
import { MCP_TOOLS, createMcpHandler, executeValidatedMcpTool } from "../src/mcp/server.mjs";
import { DedicatedBrowser } from "../src/browser/context.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const NEW_MODULE_PATHS = [
  path.join(REPO_ROOT, "src", "core", "next-steps.mjs"),
  path.join(REPO_ROOT, "src", "layers", "ledger-check.mjs"),
  path.join(REPO_ROOT, "src", "layers", "brief.mjs"),
];

// ---------------------------------------------------------------------------
// Shared helpers (synthetic data only; never touch the primary checkout)
// ---------------------------------------------------------------------------

function makeTmp(t, prefix = "uf-c-next-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function stripJsComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function artifactRecord(filePath, content, extra = {}) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  return {
    name: path.basename(filePath),
    path: filePath,
    size: buffer.length,
    sha256: sha256Buffer(buffer),
    ...extra,
  };
}

function writeArtifactFile(root, relativePath, content) {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

function snapshotTree(root) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        out[rel] = { type: "symlink", target: fs.readlinkSync(full), mtimeMs: stat.mtimeMs };
      } else if (stat.isDirectory()) {
        out[rel] = { type: "dir", mtimeMs: stat.mtimeMs };
        walk(full);
      } else if (stat.isFile()) {
        out[rel] = {
          type: "file",
          size: stat.size,
          sha256: sha256File(full),
          mtimeMs: stat.mtimeMs,
        };
      } else {
        out[rel] = { type: "other", mtimeMs: stat.mtimeMs };
      }
    }
  };
  walk(root);
  return out;
}

function cleanBaseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("UNIVERSITY_FETCH_") ||
      ["HOPPI_VPN_SOCKET_PATH", "OCI_VAULT_ID", "XDG_CACHE_HOME"].includes(key)
    ) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

function makeTestEnv(home, extra = {}) {
  const configDir = path.join(home, "config");
  const cacheDir = path.join(home, "cache");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  const runtimePath = path.join(configDir, "runtime.json");
  if (!fs.existsSync(runtimePath)) writeJson(runtimePath, { version: 2 });
  return cleanBaseEnv({
    HOME: home,
    XDG_CACHE_HOME: path.join(home, "xdg-cache"),
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: cacheDir,
    UNIVERSITY_FETCH_MANIFEST_PATH: path.join(home, "manifest.json"),
    UNIVERSITY_FETCH_RUNTIME_CONFIG: runtimePath,
    UNIVERSITY_FETCH_VPN_MODE: "disabled",
    ...extra,
  });
}

const RELEVANT_ENV_KEY = (key) =>
  key.startsWith("UNIVERSITY_FETCH_") ||
  ["HOPPI_VPN_SOCKET_PATH", "OCI_VAULT_ID", "XDG_CACHE_HOME"].includes(key);

async function runWithEnv(env, fn) {
  const saved = new Map();
  const keys = new Set([
    ...Object.keys(process.env).filter(RELEVANT_ENV_KEY),
    ...Object.keys(env).filter(RELEVANT_ENV_KEY),
  ]);
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of keys) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function runCli(args, { env, input, nodeArgs = [] } = {}) {
  const result = spawnSync(process.execPath, [...nodeArgs, CLI_BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env,
    input,
    timeout: 15000,
  });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // Keep null for diagnostic assertions in callers.
  }
  return { ...result, json };
}

function writeNoNetworkPreload(dir) {
  const preload = path.join(dir, "no-network-preload.mjs");
  fs.writeFileSync(
    preload,
    'globalThis.fetch = (...args) => { throw new Error("network disabled for independent test"); };\n',
    "utf8"
  );
  return preload;
}

function writeSyntheticSitePreload(dir) {
  const preload = path.join(dir, "synthetic-site-preload.mjs");
  fs.writeFileSync(
    preload,
    `const html = ${JSON.stringify(SITE_DUE_HTML)};
globalThis.fetch = async (url) => {
  const parsed = new URL(String(url));
  if (parsed.href === "https://materials.example.test/s999/") {
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }
  throw new Error("unexpected network request in independent test: " + parsed.href);
};
`,
    "utf8"
  );
  return preload;
}

function assertCliInvalid(env, args, label, nodeArgs = []) {
  const result = runCli(args, { env, nodeArgs });
  assert.equal(result.error, undefined, `${label}: spawn error ${result.error?.message}`);
  assert.equal(result.status, 1, `${label}: expected exit 1; stdout=${result.stdout} stderr=${result.stderr}`);
  assert.ok(result.json, `${label}: expected JSON stdout, got ${result.stdout}`);
  assert.equal(result.json.ok, false, `${label}: expected ok=false`);
  assert.equal(result.json.error?.code, "INVALID_ARGUMENT", `${label}: ${JSON.stringify(result.json.error)}`);
  return result;
}

// ---------------------------------------------------------------------------
// next_steps contract helpers
// ---------------------------------------------------------------------------

function assertNextStepShape(step, label = "next_step") {
  assert.ok(step && typeof step === "object" && !Array.isArray(step), `${label}: must be an object`);
  assert.equal(typeof step.id, "string", `${label}: id`);
  assert.ok(step.id.length > 0, `${label}: id must be non-empty`);
  assert.ok(
    ["fetch_suggestion", "external_check", "custom_hint"].includes(step.kind),
    `${label}: invalid kind ${step.kind}`
  );
  assert.ok(["high", "medium", "low"].includes(step.priority), `${label}: invalid priority ${step.priority}`);
  assert.equal(typeof step.title, "string", `${label}: title`);
  assert.equal(typeof step.message, "string", `${label}: message`);
  assert.ok(["builtin", "runtime_config"].includes(step.source), `${label}: invalid source ${step.source}`);
  if (step.channel !== undefined) assert.equal(typeof step.channel, "string", `${label}: channel`);
  if (step.suggested_command !== undefined) {
    assert.equal(typeof step.suggested_command, "string", `${label}: suggested_command`);
  }
  if (step.suggested_mcp_tool !== undefined) {
    assert.equal(typeof step.suggested_mcp_tool, "string", `${label}: suggested_mcp_tool`);
  }
  if (step.suggested_args !== undefined) {
    assert.ok(
      step.suggested_args && typeof step.suggested_args === "object" && !Array.isArray(step.suggested_args),
      `${label}: suggested_args must be an object`
    );
  }
  if (step.item_ids !== undefined) {
    assert.ok(Array.isArray(step.item_ids), `${label}: item_ids must be an array`);
    for (const id of step.item_ids) assert.equal(typeof id, "string", `${label}: item_ids element`);
  }
}

function assertAllNextSteps(steps, label = "next_steps") {
  assert.ok(Array.isArray(steps), `${label}: must be an array`);
  for (const [index, step] of steps.entries()) assertNextStepShape(step, `${label}[${index}]`);
}

function gmailExternalChecks(steps) {
  return steps.filter(
    (step) => step.kind === "external_check" && /gmail/i.test(JSON.stringify(step))
  );
}

function assertDefaultGmailExternalCheck(steps, label = "next_steps") {
  assertAllNextSteps(steps, label);
  const matches = gmailExternalChecks(steps);
  assert.ok(matches.length >= 1, `${label}: expected default Gmail external_check`);
  assert.equal(matches[0].source, "builtin", `${label}: default Gmail hint must be builtin`);
}

function stepSerialized(step) {
  return JSON.stringify(step);
}

function hasDryRunProposal(step) {
  const args = step.suggested_args && typeof step.suggested_args === "object" ? step.suggested_args : {};
  return (
    args.dry_run === true ||
    args.dryRun === true ||
    /--dry-run\b/.test(step.suggested_command || "") ||
    boolFlagMentioned(stepSerialized(step), "dry_run")
  );
}

function hasForceProposal(step) {
  const args = step.suggested_args && typeof step.suggested_args === "object" ? step.suggested_args : {};
  return (
    args.force === true ||
    /--force\b/.test(step.suggested_command || "") ||
    boolFlagMentioned(stepSerialized(step), "force")
  );
}

function boolFlagMentioned(serialized, snakeKey) {
  return (
    serialized.includes(`"${snakeKey}":true`) ||
    serialized.includes(`"${snakeKey}": true`) ||
    serialized.includes(`--${snakeKey.replaceAll("_", "-")}`)
  );
}

// ---------------------------------------------------------------------------
// Ledger-check fixtures and tests
// ---------------------------------------------------------------------------

const LEDGER_IDS = Object.freeze({
  ok: "wc:C101:111111111111",
  missing: "wc:C101:222222222222",
  dir: "wc:C101:333333333333",
  symlink: "wc:C101:444444444444",
  size: "wc:C101:555555555555",
  hash: "md:501:666666666666",
  siteOk: "site:C303:777777777777",
  unavailable: "site:C303:888888888888",
  metadata: "site:C303:999999999999",
});

function makeLedgerFixture(t) {
  const dir = makeTmp(t, "uf-c-ind-ledger-");
  const filesDir = path.join(dir, "files");
  fs.mkdirSync(filesDir, { recursive: true });

  const alphaContent = Buffer.from("alpha-content", "utf8");
  const alphaPath = writeArtifactFile(filesDir, "alpha.pdf", alphaContent);
  const zipContent = Buffer.from("synthetic-zip-bytes", "utf8");
  const zipPath = writeArtifactFile(filesDir, "bundle.zip", zipContent);
  const memberContent = Buffer.from("member-content", "utf8");
  const memberPath = writeArtifactFile(filesDir, "bundle/member.txt", memberContent);
  const siteContent = Buffer.from("site-content", "utf8");
  const sitePath = writeArtifactFile(filesDir, "site.pdf", siteContent);
  const hashContent = Buffer.from("hash-content", "utf8");
  const hashPath = writeArtifactFile(filesDir, "hash.pdf", hashContent);
  const sizeContent = Buffer.from("size-content", "utf8");
  const sizePath = writeArtifactFile(filesDir, "size.pdf", sizeContent);
  const unavailablePath = writeArtifactFile(filesDir, "unavailable.pdf", "unavailable-content");
  const metadataDir = path.join(filesDir, "some-dir");
  fs.mkdirSync(metadataDir, { recursive: true });
  const symlinkPath = path.join(filesDir, "link.pdf");
  fs.symlinkSync(alphaPath, symlinkPath);

  const entries = {
    [LEDGER_IDS.ok]: {
      item_id: LEDGER_IDS.ok,
      source: "webclass",
      course_code: "C101",
      course_name: "模擬科目C101",
      title: "正常資料",
      artifacts: [
        artifactRecord(alphaPath, alphaContent),
        artifactRecord(zipPath, zipContent, {
          extracted_files: [artifactRecord(memberPath, memberContent, { name: "bundle/member.txt" })],
        }),
      ],
    },
    [LEDGER_IDS.missing]: {
      item_id: LEDGER_IDS.missing,
      source: "webclass",
      course_code: "C101",
      course_name: "模擬科目C101",
      title: "欠損資料",
      artifacts: [
        { name: "missing-a.pdf", path: path.join(filesDir, "missing-a.pdf"), size: 3, sha256: "a".repeat(64) },
        { name: "missing-b.pdf", path: path.join(filesDir, "missing-b.pdf"), size: 3, sha256: "b".repeat(64) },
      ],
    },
    [LEDGER_IDS.dir]: {
      item_id: LEDGER_IDS.dir,
      source: "webclass",
      course_code: "C101",
      course_name: "模擬科目C101",
      title: "ディレクトリ資料",
      artifacts: [{ name: "some-dir", path: metadataDir, size: 0, sha256: "c".repeat(64) }],
    },
    [LEDGER_IDS.symlink]: {
      item_id: LEDGER_IDS.symlink,
      source: "webclass",
      course_code: "C101",
      course_name: "模擬科目C101",
      title: "シンボリックリンク資料",
      artifacts: [artifactRecord(symlinkPath, alphaContent)],
    },
    [LEDGER_IDS.size]: {
      item_id: LEDGER_IDS.size,
      source: "webclass",
      course_code: "C101",
      course_name: "模擬科目C101",
      title: "サイズ不一致資料",
      artifacts: [
        {
          ...artifactRecord(sizePath, sizeContent),
          size: sizeContent.length + 7,
        },
      ],
    },
    [LEDGER_IDS.hash]: {
      item_id: LEDGER_IDS.hash,
      source: "moodle",
      course_code: "501",
      course_name: "模擬 Moodle 501",
      title: "ハッシュ不一致資料",
      artifacts: [
        {
          ...artifactRecord(hashPath, hashContent),
          sha256: sha256Buffer(Buffer.from("different-content", "utf8")),
        },
      ],
    },
    [LEDGER_IDS.siteOk]: {
      item_id: LEDGER_IDS.siteOk,
      source: "site",
      course_code: "C303",
      course_name: "模擬サイトC303",
      title: "サイト正常資料",
      artifacts: [artifactRecord(sitePath, siteContent)],
    },
    [LEDGER_IDS.unavailable]: {
      item_id: LEDGER_IDS.unavailable,
      source: "site",
      course_code: "C303",
      course_name: "模擬サイトC303",
      title: "取得不可資料",
      status: "unavailable",
      artifacts: [artifactRecord(unavailablePath, "unavailable-content")],
    },
    [LEDGER_IDS.metadata]: {
      item_id: LEDGER_IDS.metadata,
      source: "site",
      course_code: "C303",
      course_name: "模擬サイトC303",
      title: "メタデータのみ",
      artifacts: [],
    },
  };

  const manifestPath = path.join(dir, "manifest.json");
  writeJson(manifestPath, { version: 1, base_dir: filesDir, entries });
  return { dir, filesDir, entries, manifestPath, paths: { alphaPath, memberPath, sitePath, hashPath, sizePath, symlinkPath } };
}

async function callLedgerCheck(manifestPath, args = {}, envExtra = {}) {
  const env = cleanBaseEnv({
    UNIVERSITY_FETCH_MANIFEST_PATH: manifestPath,
    UNIVERSITY_FETCH_VPN_MODE: "disabled",
    ...envExtra,
  });
  return runWithEnv(env, () => ledgerCheck({ ...args }, { manifestPath, env }));
}

function assertLedgerSummaryShape(summary) {
  for (const key of [
    "checked",
    "ok",
    "missing",
    "size_mismatch",
    "hash_mismatch",
    "unreadable",
    "invalid_record",
    "entries_checked",
    "skipped_unavailable",
    "skipped_metadata_only",
  ]) {
    assert.equal(typeof summary[key], "number", `summary.${key} must be numeric`);
    assert.ok(Number.isInteger(summary[key]) && summary[key] >= 0, `summary.${key} must be a non-negative integer`);
  }
}

test("ledger-check direct: existence/size/hash/extracted_files checks are offline and read-only", async (t) => {
  const fixture = makeLedgerFixture(t);
  const beforeTree = snapshotTree(fixture.dir);
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetchCalls++;
    throw new Error("ledger-check must stay offline");
  });

  const noHash = await callLedgerCheck(fixture.manifestPath, { source: "all", verify_hash: false });
  assertLedgerSummaryShape(noHash.summary);
  assert.equal(noHash.manifest_exists, true);
  assert.equal(noHash.ok, true, "ledger-check reports operation success; summary.ok counts intact files");
  assert.equal(noHash.summary.checked, 10);
  assert.equal(noHash.summary.ok, 5);
  assert.equal(noHash.summary.missing, 4);
  assert.equal(noHash.summary.size_mismatch, 1);
  assert.equal(noHash.summary.hash_mismatch, 0);
  assert.equal(noHash.summary.unreadable, 0);
  assert.equal(noHash.summary.invalid_record, 0);
  assert.equal(noHash.summary.skipped_unavailable, 1);
  assert.equal(noHash.summary.skipped_metadata_only, 1);
  assert.equal(noHash.issues.length, 5);
  assert.deepEqual(
    new Set(noHash.issues.filter((issue) => issue.status === "missing").map((issue) => issue.item_id)),
    new Set([LEDGER_IDS.missing, LEDGER_IDS.dir, LEDGER_IDS.symlink])
  );
  assert.ok(noHash.issues.some((issue) => issue.status === "missing" && issue.item_id === LEDGER_IDS.missing));
  assert.ok(noHash.issues.some((issue) => issue.status === "size_mismatch" && issue.item_id === LEDGER_IDS.size));
  assert.equal(new Set(noHash.refetch_item_ids).size, noHash.refetch_item_ids.length, "refetch_item_ids must be deduplicated");
  assert.deepEqual(
    new Set(noHash.refetch_item_ids),
    new Set([LEDGER_IDS.missing, LEDGER_IDS.dir, LEDGER_IDS.symlink, LEDGER_IDS.size])
  );
  assert.equal(noHash.refetch_item_ids.includes(LEDGER_IDS.hash), false);
  assert.equal(noHash.refetch_item_ids.filter((id) => id === LEDGER_IDS.missing).length, 1);

  const fetchStep = noHash.next_steps.find((step) => step.kind === "fetch_suggestion");
  assert.ok(fetchStep, "expected fetch_suggestion when missing/size issues exist");
  assertAllNextSteps(noHash.next_steps);
  assert.equal(hasForceProposal(fetchStep), true, "ledger refetch suggestion must include --force");
  assert.equal(hasDryRunProposal(fetchStep), true, "ledger refetch suggestion must include --dry-run");
  assert.equal(
    noHash.next_steps.some(
      (step) => step.kind === "external_check" && /gmail/i.test(JSON.stringify(step))
    ),
    false,
    "ledger-check must not add default Gmail external_check"
  );

  const withHash = await callLedgerCheck(fixture.manifestPath, { source: "all", verify_hash: true });
  assert.equal(withHash.summary.checked, 10);
  assert.equal(withHash.summary.ok, 4);
  assert.equal(withHash.summary.missing, 4);
  assert.equal(withHash.summary.size_mismatch, 1);
  assert.equal(withHash.summary.hash_mismatch, 1);
  assert.equal(withHash.issues.length, 6);
  assert.ok(withHash.issues.some((issue) => issue.status === "hash_mismatch" && issue.item_id === LEDGER_IDS.hash));
  assert.ok(withHash.refetch_item_ids.includes(LEDGER_IDS.hash));

  const clean = await callLedgerCheck(fixture.manifestPath, { source: "site", course: "C303" });
  assertLedgerSummaryShape(clean.summary);
  assert.equal(clean.ok, true);
  assert.equal(clean.manifest_exists, true);
  assert.equal(clean.summary.checked, 1);
  assert.equal(clean.summary.ok, 1);
  assert.equal(clean.summary.missing, 0);
  assert.equal(clean.summary.skipped_unavailable, 1);
  assert.equal(clean.summary.skipped_metadata_only, 1);
  assert.deepEqual(clean.issues, []);
  assert.deepEqual(clean.refetch_item_ids, []);
  assert.equal(clean.next_steps.some((step) => step.kind === "fetch_suggestion"), false);

  const moodleNoHash = await callLedgerCheck(fixture.manifestPath, { source: "moodle" });
  assert.equal(moodleNoHash.summary.checked, 1);
  assert.equal(moodleNoHash.summary.ok, 1);
  assert.equal(moodleNoHash.summary.hash_mismatch, 0);
  assert.equal(moodleNoHash.ok, true);

  const moodleHash = await callLedgerCheck(fixture.manifestPath, { source: "moodle", verify_hash: true });
  assert.equal(moodleHash.summary.checked, 1);
  assert.equal(moodleHash.summary.ok, 0);
  assert.equal(moodleHash.summary.hash_mismatch, 1);
  assert.equal(moodleHash.ok, true);
  assert.ok(moodleHash.issues.some((issue) => issue.status === "hash_mismatch" && issue.item_id === LEDGER_IDS.hash));
  const moodleFetchStep = moodleHash.next_steps.find((step) => step.kind === "fetch_suggestion");
  assert.ok(moodleFetchStep);
  assert.equal(stepSerialized(moodleFetchStep).includes(LEDGER_IDS.hash), true);

  assert.equal(fetchCalls, 0, "ledger-check must not call fetch");
  assert.deepEqual(snapshotTree(fixture.dir), beforeTree, "ledger-check must not write or mutate files");
});

test("ledger-check missing_only keeps overall summary but filters issues and refetch_item_ids to missing", async (t) => {
  const fixture = makeLedgerFixture(t);
  const full = await callLedgerCheck(fixture.manifestPath, { source: "all", verify_hash: true });
  const missingOnly = await callLedgerCheck(fixture.manifestPath, {
    source: "all",
    verify_hash: true,
    missing_only: true,
  });

  assert.deepEqual(missingOnly.summary, full.summary, "missing_only must preserve the overall summary");
  assert.ok(missingOnly.issues.length > 0);
  assert.ok(missingOnly.issues.every((issue) => issue.status === "missing"));
  assert.equal(missingOnly.issues.length, 4);
  assert.deepEqual(
    new Set(missingOnly.refetch_item_ids),
    new Set([LEDGER_IDS.missing, LEDGER_IDS.dir, LEDGER_IDS.symlink])
  );
  assert.equal(missingOnly.refetch_item_ids.includes(LEDGER_IDS.size), false);
  assert.equal(missingOnly.refetch_item_ids.includes(LEDGER_IDS.hash), false);
  assert.ok(missingOnly.next_steps.some((step) => step.kind === "fetch_suggestion"));
});

test("ledger-check classifies missing ledger, corrupt JSON, invalid records, and skipped entries", async (t) => {
  const dir = makeTmp(t, "uf-c-ind-ledger-edge-");
  const missingPath = path.join(dir, "does-not-exist.json");
  const missing = await callLedgerCheck(missingPath, {});
  assert.equal(missing.ok, true);
  assert.equal(missing.manifest_exists, false);
  assert.ok(
    Array.isArray(missing.warnings) &&
      missing.warnings.some((warning) => warning.code === "LEDGER_NOT_FOUND"),
    "missing ledger must include LEDGER_NOT_FOUND warning"
  );
  assert.deepEqual(missing.issues, []);
  assert.deepEqual(missing.refetch_item_ids, []);

  const corruptPath = path.join(dir, "corrupt.json");
  fs.writeFileSync(corruptPath, '{"version":1,"entries":{"truncated":', "utf8");
  await assert.rejects(
    callLedgerCheck(corruptPath, {}),
    (error) => error?.code === "LEDGER_READ_ERROR",
    "malformed JSON must surface LEDGER_READ_ERROR"
  );

  const filesDir = path.join(dir, "files");
  const goodPath = writeArtifactFile(filesDir, "good.pdf", "good-content");
  const goodContent = fs.readFileSync(goodPath);
  const mixedPath = path.join(dir, "mixed.json");
  writeJson(mixedPath, {
    version: 1,
    base_dir: filesDir,
    entries: {
      [LEDGER_IDS.siteOk]: {
        item_id: LEDGER_IDS.siteOk,
        source: "site",
        course_code: "C303",
        artifacts: [artifactRecord(goodPath, goodContent)],
      },
      "site:C303:aaaaaaaaaaaa": {
        item_id: "site:C303:aaaaaaaaaaaa",
        source: "site",
        course_code: "C303",
        title: "壊れたレコード",
        artifacts: [{ name: "broken.pdf", path: 123, size: 1, sha256: "0".repeat(64) }],
      },
      [LEDGER_IDS.unavailable]: {
        item_id: LEDGER_IDS.unavailable,
        source: "site",
        course_code: "C303",
        status: "unavailable",
        artifacts: [{ path: path.join(filesDir, "not-required.pdf"), size: 1, sha256: "0".repeat(64) }],
      },
      [LEDGER_IDS.metadata]: {
        item_id: LEDGER_IDS.metadata,
        source: "site",
        course_code: "C303",
        artifacts: [],
      },
    },
  });
  const mixed = await callLedgerCheck(mixedPath, { verify_hash: true });
  assertLedgerSummaryShape(mixed.summary);
  assert.equal(mixed.summary.checked, 2);
  assert.equal(mixed.summary.ok, 1);
  assert.equal(mixed.summary.invalid_record, 1, "invalid artifact path must increment invalid_record");
  assert.equal(mixed.summary.skipped_unavailable, 1);
  assert.equal(mixed.summary.skipped_metadata_only, 1);
  assert.ok(mixed.issues.some((issue) => issue.status === "invalid_record"));
});

test("ledger-check marks unreadable files as unreadable when reading is required", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("root bypasses chmod 000, cannot simulate EACCES");
    return;
  }
  const dir = makeTmp(t, "uf-c-ind-ledger-eacces-");
  const filePath = writeArtifactFile(path.join(dir, "files"), "secret.pdf", "needs-reading");
  const content = fs.readFileSync(filePath);
  const manifestPath = path.join(dir, "manifest.json");
  const itemId = "site:C404:111111111111";
  writeJson(manifestPath, {
    version: 1,
    base_dir: path.join(dir, "files"),
    entries: {
      [itemId]: {
        item_id: itemId,
        source: "site",
        course_code: "C404",
        artifacts: [artifactRecord(filePath, content)],
      },
    },
  });
  fs.chmodSync(filePath, 0o000);
  t.after(() => {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best-effort cleanup.
    }
  });
  const result = await callLedgerCheck(manifestPath, { verify_hash: true });
  assertLedgerSummaryShape(result.summary);
  assert.equal(result.summary.unreadable, 1);
  assert.ok(result.issues.some((issue) => issue.status === "unreadable" && issue.item_id === itemId));
  assert.ok(result.refetch_item_ids.includes(itemId));
  assert.ok(result.next_steps.some((step) => step.kind === "fetch_suggestion"));
});

test("ledger-check sorts issues deterministically independent of manifest key order", async (t) => {
  const fixture = makeLedgerFixture(t);
  const first = await callLedgerCheck(fixture.manifestPath, { verify_hash: true });
  const reversedEntries = Object.fromEntries(Object.entries(fixture.entries).reverse());
  const reversedPath = path.join(fixture.dir, "manifest-reversed.json");
  writeJson(reversedPath, { version: 1, base_dir: fixture.filesDir, entries: reversedEntries });
  const second = await callLedgerCheck(reversedPath, { verify_hash: true });
  assert.deepEqual(second.issues, first.issues, "issues must be deterministically sorted");
  assert.deepEqual(second.refetch_item_ids, first.refetch_item_ids, "refetch_item_ids order must be deterministic");
});

test("ledger-check rejects invalid arguments early without touching the manifest", async (t) => {
  const fixture = makeLedgerFixture(t);
  const before = snapshotTree(fixture.dir);
  const invalidCases = [
    { source: "bogus" },
    { source: null },
    { course: "" },
    { course: "　" },
    { course: 123 },
    { verify_hash: "true" },
    { verify_hash: 1 },
    { missing_only: "false" },
    { missing_only: null },
  ];
  for (const args of invalidCases) {
    await assert.rejects(
      callLedgerCheck(fixture.manifestPath, args),
      (error) => error?.code === "INVALID_ARGUMENT",
      `expected INVALID_ARGUMENT for ${JSON.stringify(args)}`
    );
  }
  assert.deepEqual(snapshotTree(fixture.dir), before);
  assert.throws(
    () => validateMcpToolArgs("ledger_check", { manifestPath: fixture.manifestPath }),
    (error) => error?.code === "INVALID_ARGUMENT"
  );
});

test("ledger-check CLI runs offline with exit 0 for clean/missing-ledger and exit 1 for issues", (t) => {
  const fixture = makeLedgerFixture(t);
  const env = makeTestEnv(fixture.dir);
  const preload = writeNoNetworkPreload(fixture.dir);

  const cleanPath = path.join(fixture.dir, "clean.json");
  const cleanContent = Buffer.from("clean-bytes", "utf8");
  const cleanFile = path.join(fixture.filesDir, "clean.pdf");
  fs.writeFileSync(cleanFile, cleanContent);
  writeJson(cleanPath, {
    version: 1,
    base_dir: fixture.filesDir,
    entries: {
      "site:C505:111111111111": {
        item_id: "site:C505:111111111111",
        source: "site",
        course_code: "C505",
        artifacts: [artifactRecord(cleanFile, cleanContent)],
      },
    },
  });

  const cleanRes = runCli(
    ["ledger-check", "--manifest", cleanPath, "--source", "all"],
    { env, nodeArgs: ["--import", preload] }
  );
  assert.equal(cleanRes.error, undefined);
  assert.equal(cleanRes.status, 0, `stdout=${cleanRes.stdout} stderr=${cleanRes.stderr}`);
  assert.ok(cleanRes.json?.ok, "clean ledger CLI must return ok=true");
  assert.equal(cleanRes.json.manifest_exists, true);
  assert.equal(cleanRes.json.summary.checked, 1);
  assert.equal(cleanRes.json.summary.missing, 0);

  const argsFile = path.join(fixture.dir, "ledger-args.json");
  writeJson(argsFile, { verify_hash: true });
  const argsFileRes = runCli(
    ["ledger-check", "--manifest", cleanPath, "--args-file", argsFile],
    { env, nodeArgs: ["--import", preload] }
  );
  assert.equal(argsFileRes.status, 0, argsFileRes.stderr);
  assert.equal(argsFileRes.json?.ok, true);
  assert.equal(argsFileRes.json.summary.checked, 1);

  const issueRes = runCli(
    ["ledger-check", "--manifest", fixture.manifestPath, "--verify-hash"],
    { env, nodeArgs: ["--import", preload] }
  );
  assert.equal(issueRes.error, undefined);
  assert.equal(issueRes.status, 0, `stdout=${issueRes.stdout} stderr=${issueRes.stderr}`);
  assert.equal(issueRes.json?.ok, true);
  assert.ok(issueRes.json.issues.some((issue) => issue.status === "hash_mismatch"));
  assert.ok(issueRes.json.summary.hash_mismatch >= 1);

  const missingOnlyArgs = path.join(fixture.dir, "ledger-missing-only.json");
  writeJson(missingOnlyArgs, { verify_hash: true, missing_only: true });
  const missingOnlyRes = runCli(
    ["ledger-check", "--manifest", fixture.manifestPath, "--args-file", missingOnlyArgs],
    { env, nodeArgs: ["--import", preload] }
  );
  assert.equal(missingOnlyRes.status, 0);
  assert.equal(missingOnlyRes.json?.ok, true);
  assert.ok(missingOnlyRes.json.issues.every((issue) => issue.status === "missing"));
  assert.equal(missingOnlyRes.json.summary.hash_mismatch, 1);

  const corruptPath = path.join(fixture.dir, "corrupt.json");
  fs.writeFileSync(corruptPath, '{"version":1,"entries":{"truncated":', "utf8");
  const corruptRes = runCli(
    ["ledger-check", "--manifest", corruptPath],
    { env, nodeArgs: ["--import", preload] }
  );
  assert.equal(corruptRes.status, 1, `expected corrupt-ledger exit 1; stdout=${corruptRes.stdout}`);
  assert.equal(corruptRes.json?.ok, false);
  assert.equal(corruptRes.json.error?.code, "LEDGER_READ_ERROR");

  const absentRes = runCli(
    ["ledger-check", "--manifest", path.join(fixture.dir, "absent.json")],
    { env, nodeArgs: ["--import", preload] }
  );
  assert.equal(absentRes.status, 0, absentRes.stderr);
  assert.equal(absentRes.json?.ok, true);
  assert.equal(absentRes.json.manifest_exists, false);
  assert.ok(absentRes.json.warnings.some((warning) => warning.code === "LEDGER_NOT_FOUND"));

  assertCliInvalid(env, ["ledger-check", "--source", "bogus"], "ledger invalid source", ["--import", preload]);
  assertCliInvalid(env, ["ledger-check", "--bogus-flag"], "ledger unknown flag", ["--import", preload]);
});

test("ledger-check CLI/MCP parity shares handler args and validation", async (t) => {
  const calls = [];
  const payload = {
    ok: true,
    manifest_exists: true,
    summary: {
      checked: 1,
      ok: 1,
      missing: 0,
      size_mismatch: 0,
      hash_mismatch: 0,
      unreadable: 0,
      invalid_record: 0,
      entries_checked: 1,
      skipped_unavailable: 0,
      skipped_metadata_only: 0,
    },
    issues: [],
    refetch_item_ids: [],
    next_steps: [],
    warnings: [],
  };
  const handlers = {
    ledgerCheck: async (args) => {
      calls.push(args);
      return payload;
    },
  };
  const mcpArgs = { source: "all", verify_hash: true, missing_only: false };
  const mcpResult = await executeValidatedMcpTool("ledger_check", mcpArgs, {
    handlers,
    defaultActor: "parity-test",
  });
  const cliResult = await dispatchMcpParityCommand({
    command: "ledger-check",
    args: { source: "site", verify_hash: false },
    flags: { source: "all", "verify-hash": "true", "missing-only": "false" },
    handlers,
    defaultActor: "parity-test",
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0], "CLI flags + args-file overrides must match MCP args");
  assert.deepEqual(cliResult, mcpResult);
  assert.equal(computeMcpCliExitCode("ledger_check", cliResult), 0);

  let rejectedCalls = 0;
  const rejectingHandlers = {
    ledgerCheck: async () => {
      rejectedCalls++;
      return payload;
    },
  };
  await assert.rejects(
    executeValidatedMcpTool("ledger_check", { verify_hash: "yes" }, { handlers: rejectingHandlers }),
    (error) => error?.code === "INVALID_ARGUMENT"
  );
  await assert.rejects(
    dispatchMcpParityCommand({
      command: "ledger_check",
      args: { verify_hash: "yes" },
      handlers: rejectingHandlers,
    }),
    (error) => error?.code === "INVALID_ARGUMENT"
  );
  assert.equal(rejectedCalls, 0, "invalid ledger_check args must fail before handler invocation");

  const { handleMessage } = createMcpHandler({ handlers });
  const response = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "ledger_check", arguments: mcpArgs },
  });
  assert.equal(response.result.isError, false);
  assert.deepEqual(JSON.parse(response.result.content[0].text), payload);
});

// ---------------------------------------------------------------------------
// Brief fixtures and tests
// ---------------------------------------------------------------------------

const SYNTHETIC_CIS_ARCHIVE = `<div class="entries entries--archive">
  <article class="row l_news l_cis l_general" data-item-url="/info/students/guidance/" data-uuid="synthetic-brief-1" data-secret="0">
    <a href="/info/students/guidance/"><span class="l_news_category">学部</span>
    <time datetime="2026-09-01T10:00:00+09:00"></time><time datetime="2026-10-10"></time>
    <h1 class="l_news_title">模擬お知らせ 1</h1></a>
  </article>
</div>`;

function mockCisNewsNetwork(t, { calls = [], fail = false } = {}) {
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const parsed = new URL(String(url));
    calls.push({ url: parsed.href, method: options.method || "GET" });
    if (fail) throw Object.assign(new Error("synthetic network failure"), { code: "NETWORK_ERROR" });
    if (parsed.origin === "https://cis.hosei.ac.jp") {
      if (parsed.pathname === "/news" || parsed.pathname === "/news/") {
        return new Response(null, { status: 302, headers: { location: "/news/2026" } });
      }
      if (/^\/news\/\d{4}$/.test(parsed.pathname)) {
        return new Response(null, { status: 302, headers: { location: `${parsed.pathname}/` } });
      }
      if (/^\/news\/\d{4}\/$/.test(parsed.pathname)) {
        return new Response(SYNTHETIC_CIS_ARCHIVE, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response(null, { status: 302, headers: { location: "/news/2026/" } });
    }
    throw Object.assign(new Error(`unexpected network request: ${parsed.href}`), { code: "UNEXPECTED_NETWORK" });
  });
}

async function callBrief(args, env, options = {}) {
  return runWithEnv(env, () => getBrief(args, { env, ...options }));
}

async function callBriefWithDeps(args, env, deps = {}) {
  return runWithEnv(env, () => getBriefLayer({ ...args, env }, deps));
}

function makeBriefEnv(t, prefix) {
  const dir = makeTmp(t, prefix);
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });
  return { dir, env };
}

function assertBriefEnvelope(result, label = "brief") {
  assert.equal(typeof result.ok, "boolean", `${label}.ok`);
  assert.equal(typeof result.partial, "boolean", `${label}.partial`);
  assert.equal(typeof result.date, "string", `${label}.date`);
  assert.equal(result.timezone, "Asia/Tokyo", `${label}.timezone`);
  assert.ok(Array.isArray(result.included_sections), `${label}.included_sections`);
  assert.ok(result.summary && typeof result.summary === "object", `${label}.summary`);
  assert.ok(result.sections && typeof result.sections === "object", `${label}.sections`);
  assert.ok(Array.isArray(result.errors), `${label}.errors`);
  assert.ok(Array.isArray(result.warnings), `${label}.warnings`);
  assertAllNextSteps(result.next_steps, `${label}.next_steps`);
}

test("brief public exports and BRIEF_SECTIONS expose faculty_news for independent usage", () => {
  assert.equal(typeof getBrief, "function");
  assert.equal(typeof getBriefLayer, "function");
  assert.ok(Array.isArray(BRIEF_SECTIONS));
  assert.ok(BRIEF_SECTIONS.length >= 2);
  assert.ok(BRIEF_SECTIONS.includes("faculty_news"));
  assert.equal(new Set(BRIEF_SECTIONS).size, BRIEF_SECTIONS.length);
});

test("brief faculty_news not configured: faculty-only target is ok=false; usable default/multi-include are non-partial/partial", async (t) => {
  const dir = makeTmp(t, "uf-c-ind-brief-skip-");
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });

  const others = BRIEF_SECTIONS.filter((section) => section !== "faculty_news");
  const explicitFacultyOnly = await callBrief(
    { date: "2026-12-31", include: ["faculty_news"], source: "site" },
    env
  );
  assertBriefEnvelope(explicitFacultyOnly);
  assert.equal(explicitFacultyOnly.ok, false);
  assert.equal(explicitFacultyOnly.partial, false);
  assert.deepEqual(explicitFacultyOnly.included_sections, ["faculty_news"]);
  assert.equal(explicitFacultyOnly.sections.faculty_news.status, "skipped");
  assert.equal(explicitFacultyOnly.sections.faculty_news.reason, "faculty_not_configured");
  assert.ok(explicitFacultyOnly.warnings.some((warning) => warning.code === "FACULTY_NOT_CONFIGURED"));
  assert.ok(explicitFacultyOnly.errors.length === 0);
  assertDefaultGmailExternalCheck(explicitFacultyOnly.next_steps);

  const excludeFacultyOnly = await callBrief(
    { date: "2026-12-31", exclude: others, source: "site" },
    env
  );
  assertBriefEnvelope(excludeFacultyOnly);
  assert.equal(excludeFacultyOnly.ok, false);
  assert.equal(excludeFacultyOnly.partial, false);
  assert.deepEqual(excludeFacultyOnly.included_sections, ["faculty_news"]);
  assert.equal(excludeFacultyOnly.sections.faculty_news.status, "skipped");
  assert.ok(excludeFacultyOnly.warnings.some((warning) => warning.code === "FACULTY_NOT_CONFIGURED"));
  assertDefaultGmailExternalCheck(excludeFacultyOnly.next_steps);

  const okTimetable = async (args) => ({ date: args.date, warnings: [], classes: [] });
  const okDue = async () => ({
    ok: true,
    from: "2026-12-31",
    to: "2027-01-07",
    by_deadline: {},
    candidates: [],
    coverage: [],
    warnings: [],
  });
  const okHoppii = async () => ({
    ok: true,
    counts: {},
    items: [],
    coverage: [],
    warnings: [],
  });
  const defaultFour = await callBriefWithDeps(
    { date: "2026-12-31", source: "site" },
    env,
    { getTimetable: okTimetable, getDueItems: okDue, listHoppiiItems: okHoppii }
  );
  assertBriefEnvelope(defaultFour, "brief-default-four");
  assert.equal(defaultFour.ok, true);
  assert.equal(defaultFour.partial, false);
  assert.deepEqual(defaultFour.included_sections, [...BRIEF_SECTIONS]);
  assert.equal(defaultFour.sections.timetable.status, "ok");
  assert.equal(defaultFour.sections.due.status, "ok");
  assert.equal(defaultFour.sections.hoppii.status, "ok");
  assert.equal(defaultFour.sections.faculty_news.status, "skipped");
  assert.ok(defaultFour.warnings.some((warning) => warning.code === "FACULTY_NOT_CONFIGURED"));
  assertDefaultGmailExternalCheck(defaultFour.next_steps, "brief-default-four");

  const explicitMultiInclude = await callBriefWithDeps(
    { date: "2026-12-31", include: ["timetable", "faculty_news"], source: "site" },
    env,
    { getTimetable: okTimetable }
  );
  assertBriefEnvelope(explicitMultiInclude, "brief-multi-include");
  assert.equal(explicitMultiInclude.ok, true);
  assert.equal(explicitMultiInclude.partial, true);
  assert.deepEqual(explicitMultiInclude.included_sections, ["timetable", "faculty_news"]);
  assert.equal(explicitMultiInclude.sections.timetable.status, "ok");
  assert.equal(explicitMultiInclude.sections.faculty_news.status, "skipped");
  assert.ok(explicitMultiInclude.warnings.some((warning) => warning.code === "FACULTY_NOT_CONFIGURED"));
  assertDefaultGmailExternalCheck(explicitMultiInclude.next_steps, "brief-multi-include");

  const { handleMessage } = createMcpHandler({
    handlers: {
      brief: async (args) => getBrief({ ...args, env }),
    },
  });
  const mcpOnly = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "brief",
      arguments: { date: "2026-12-31", include: ["faculty_news"], source: "site" },
    },
  });
  assert.equal(mcpOnly.result.isError, true);
  const mcpOnlyPayload = JSON.parse(mcpOnly.result.content[0].text);
  assert.equal(mcpOnlyPayload.ok, false);
  assert.equal(mcpOnlyPayload.partial, false);
  assert.equal(mcpOnlyPayload.sections.faculty_news.status, "skipped");
});

test("brief validates date/days/include/exclude/source/faculty/limits and booleans early", async (t) => {
  const dir = makeTmp(t, "uf-c-ind-brief-invalid-");
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });
  const base = { date: "2026-12-31", source: "site" };
  const validSections = BRIEF_SECTIONS.slice();
  const otherSection = validSections.find((section) => section !== "faculty_news") || validSections[0];
  const invalidCases = [
    { date: "2026-02-30" },
    { date: "2026/12/31" },
    { date: "2026-12-31T00:00:00+09:00" },
    { days: -1 },
    { days: 367 },
    { days: 1.5 },
    { days: "7" },
    { include: [] },
    { include: "faculty_news" },
    { include: ["unknown_section"] },
    { include: ["faculty_news", ""] },
    { include: ["faculty_news", 1] },
    { exclude: [] },
    { exclude: "faculty_news" },
    { exclude: ["unknown_section"] },
    { include: validSections, exclude: [otherSection] },
    { exclude: validSections },
    { unread_only: "true" },
    { include_body: "false" },
    { refresh: 1 },
    { source: "bogus" },
    { faculty: "存在しない学部" },
    { faculty: "" },
    { news_max_items: 0 },
    { news_max_items: 101 },
    { news_max_items: 1.5 },
    { news_max_items: "10" },
    { hoppii_limit: 0 },
    { hoppii_limit: 101 },
    { hoppii_limit: "20" },
  ];
  for (const bad of invalidCases) {
    await assert.rejects(
      callBrief({ ...base, ...bad }, env),
      (error) => error?.code === "INVALID_ARGUMENT",
      `expected INVALID_ARGUMENT for ${JSON.stringify(bad)}`
    );
  }
});

test("brief CLI rejects empty CSV elements, include/exclude conflicts, and --include-body + --no-body", (t) => {
  const dir = makeTmp(t, "uf-c-ind-brief-cli-invalid-");
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });
  const preload = writeNoNetworkPreload(dir);
  const nodeArgs = ["--import", preload];
  const otherSection = BRIEF_SECTIONS.find((section) => section !== "faculty_news");

  for (const [label, args] of [
    ["include trailing comma", ["brief", "--include", "faculty_news,"]],
    ["include leading comma", ["brief", "--include", ",faculty_news"]],
    ["include double comma", ["brief", "--include", "faculty_news,,other"]],
    ["exclude trailing comma", ["brief", "--exclude", "faculty_news,"]],
    ["exclude leading comma", ["brief", "--exclude", ",faculty_news"]],
    ["include empty", ["brief", "--include", ""]],
    ["exclude all sections", ["brief", "--exclude", BRIEF_SECTIONS.join(",")]],
    ...(otherSection
      ? [["include and exclude together", ["brief", "--include", "faculty_news", "--exclude", otherSection]]]
      : []),
    ["include-body and no-body", ["brief", "--include-body", "--no-body"]],
    ["invalid date", ["brief", "--date", "2026-02-30"]],
    ["invalid days", ["brief", "--days", "367"]],
    ["invalid news max", ["brief", "--news-max-items", "101"]],
    ["invalid hoppii limit", ["brief", "--hoppii-limit", "0"]],
  ]) {
    assertCliInvalid(env, args, label, nodeArgs);
  }

  assert.throws(
    () => extractToolArgsFromFlags("brief", { include: "faculty_news," }),
    (error) => error?.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => extractToolArgsFromFlags("brief", { exclude: ",faculty_news" }),
    (error) => error?.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => extractToolArgsFromFlags("brief", { "include-body": true, "no-body": true }),
    (error) => error?.code === "INVALID_ARGUMENT"
  );
  const validCsv = extractToolArgsFromFlags("brief", {
    include: "faculty_news",
    "unread-only": "false",
    "no-body": true,
    days: "14",
    refresh: "true",
  });
  assert.deepEqual(validCsv, {
    include: ["faculty_news"],
    unread_only: false,
    include_body: false,
    days: 14,
    refresh: true,
  });
  assert.deepEqual(parseArgsFileText('{"include":["faculty_news"]}', "brief"), {
    include: ["faculty_news"],
  });
});

test("brief CLI faculty-only unconfigured target returns exit 1 for include/exclude and --args-file", (t) => {
  const dir = makeTmp(t, "uf-c-ind-brief-cli-");
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });
  const preload = writeNoNetworkPreload(dir);
  const nodeArgs = ["--import", preload];
  const othersCsv = BRIEF_SECTIONS.filter((section) => section !== "faculty_news").join(",");

  const res = runCli(
    ["brief", "--date", "2026-12-31", "--include", "faculty_news", "--source", "site"],
    { env, nodeArgs }
  );
  assert.equal(res.error, undefined);
  assert.equal(res.status, 1, `expected faculty-only exit 1; stdout=${res.stdout} stderr=${res.stderr}`);
  assert.ok(res.json, `expected JSON stdout, got ${res.stdout}`);
  assertBriefEnvelope(res.json, "brief-cli");
  assert.equal(res.json.ok, false);
  assert.equal(res.json.partial, false);
  assert.equal(res.json.date, "2026-12-31");
  assert.equal(res.json.sections.faculty_news.status, "skipped");
  assert.ok(res.json.warnings.some((warning) => warning.code === "FACULTY_NOT_CONFIGURED"));
  assertDefaultGmailExternalCheck(res.json.next_steps);

  const excludeRes = runCli(
    ["brief", "--date", "2026-12-31", "--exclude", othersCsv, "--source", "site"],
    { env, nodeArgs }
  );
  assert.equal(excludeRes.status, 1, excludeRes.stderr);
  assert.equal(excludeRes.json?.ok, false);
  assert.equal(excludeRes.json?.partial, false);
  assert.deepEqual(excludeRes.json?.included_sections, ["faculty_news"]);

  const argsFile = path.join(dir, "brief-args.json");
  writeJson(argsFile, {
    date: "2026-12-31",
    include: ["faculty_news"],
    source: "site",
  });
  const argsFileRes = runCli(["brief", "--args-file", argsFile], { env, nodeArgs });
  assert.equal(argsFileRes.status, 1, argsFileRes.stderr);
  assert.equal(argsFileRes.json?.ok, false);
  assert.equal(argsFileRes.json?.partial, false);
  assert.equal(argsFileRes.json?.sections.faculty_news.status, "skipped");
});

test("brief CLI multi-include with a usable section plus unconfigured faculty_news returns partial exit 2", (t) => {
  const dir = makeTmp(t, "uf-c-ind-brief-cli-partial-");
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });
  const preload = writeSyntheticSitePreload(dir);
  const nodeArgs = ["--import", preload];
  const courseSitesPath = path.join(dir, "course-sites.json");
  const courseMapPath = path.join(dir, "course-folders.json");
  const manifestPath = path.join(dir, "manifest.json");
  writeJson(courseSitesPath, {
    courses: [
      {
        course_code: "S999",
        course_name: "模擬サイト",
        course_url: "https://materials.example.test/s999/",
        parser: "logic-schedule",
      },
    ],
  });
  writeJson(courseMapPath, {
    version: 1,
    base_dir: path.join(dir, "materials"),
    courses: [
      {
        folder: "模擬サイト",
        keys: ["site:S999"],
        names: ["模擬サイト"],
        canonical_code: "S999",
      },
    ],
  });

  const res = runCli(
    [
      "brief",
      "--date", "2026-12-31",
      "--include", "faculty_news,due",
      "--source", "site",
      "--course-sites", courseSitesPath,
      "--course-map", courseMapPath,
      "--manifest", manifestPath,
    ],
    { env, nodeArgs }
  );
  assert.equal(res.error, undefined);
  assert.equal(res.status, 2, `expected partial exit 2; stdout=${res.stdout} stderr=${res.stderr}`);
  assert.ok(res.json, `expected JSON stdout, got ${res.stdout}`);
  assertBriefEnvelope(res.json, "brief-cli-partial");
  assert.equal(res.json.ok, true);
  assert.equal(res.json.partial, true);
  assert.equal(res.json.date, "2026-12-31");
  assert.deepEqual(res.json.included_sections, ["due", "faculty_news"]);
  assert.equal(res.json.sections.due.status, "ok");
  assert.equal(res.json.sections.faculty_news.status, "skipped");
  assert.ok(res.json.warnings.some((warning) => warning.code === "FACULTY_NOT_CONFIGURED"));
  assertDefaultGmailExternalCheck(res.json.next_steps, "brief-cli-partial");

  const argsFile = path.join(dir, "brief-partial-args.json");
  writeJson(argsFile, {
    date: "2026-12-31",
    include: ["faculty_news", "due"],
    source: "site",
  });
  const argsFileRes = runCli(
    [
      "brief",
      "--args-file", argsFile,
      "--course-sites", courseSitesPath,
      "--course-map", courseMapPath,
      "--manifest", manifestPath,
    ],
    { env, nodeArgs }
  );
  assert.equal(argsFileRes.status, 2, argsFileRes.stderr || argsFileRes.stdout);
  assert.equal(argsFileRes.json?.ok, true);
  assert.equal(argsFileRes.json?.partial, true);
  assert.equal(argsFileRes.json?.sections.due.status, "ok");
  assert.equal(argsFileRes.json?.sections.faculty_news.status, "skipped");
});

test("brief faculty_news succeeds with synthetic CIS fetch and resolves default_faculty_code AK", async (t) => {
  const calls = [];
  mockCisNewsNetwork(t, { calls });
  const dir = makeTmp(t, "uf-c-ind-brief-news-");
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });

  const explicit = await callBrief(
    {
      date: "2026-12-31",
      include: ["faculty_news"],
      faculty: "情報科学部",
      source: "site",
    },
    env
  );
  assertBriefEnvelope(explicit, "brief-explicit");
  assert.equal(explicit.ok, true);
  assert.equal(explicit.partial, false);
  assert.equal(explicit.sections.faculty_news.status, "ok");
  assert.deepEqual(explicit.included_sections, ["faculty_news"]);
  assert.equal(explicit.errors.length, 0);
  assertDefaultGmailExternalCheck(explicit.next_steps);
  assert.ok(calls.some((call) => call.url.startsWith("https://cis.hosei.ac.jp/news/")));

  const dir2 = makeTmp(t, "uf-c-ind-brief-news-ak-");
  const env2 = makeTestEnv(dir2);
  writeJson(env2.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2, default_faculty_code: "AK" });
  calls.length = 0;
  const resolved = await callBrief(
    { date: "2026-12-31", include: ["faculty_news"], source: "site" },
    env2
  );
  assertBriefEnvelope(resolved, "brief-ak");
  assert.equal(resolved.ok, true);
  assert.equal(resolved.partial, false);
  assert.equal(resolved.sections.faculty_news.status, "ok");
  assert.ok(
    calls.some((call) => call.url.startsWith("https://cis.hosei.ac.jp/news/")),
    "default_faculty_code AK must resolve to 情報科学部 (cis.hosei.ac.jp)"
  );
});

test("brief tolerates partial section failure with ok=true, partial=true, and failed section details", async (t) => {
  const failingSection = BRIEF_SECTIONS.find((section) => /hoppii/i.test(section));
  assert.ok(failingSection, "BRIEF_SECTIONS must expose a Hoppii-related section for partial failure coverage");
  assert.notEqual(failingSection, "faculty_news");

  const dir = makeTmp(t, "uf-c-ind-brief-partial-");
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });
  const partialNetwork = [];
  mockCisNewsNetwork(t, { calls: partialNetwork });
  t.mock.method(DedicatedBrowser, "launch", async () => {
    throw Object.assign(new Error("synthetic browser session unavailable"), { code: "SESSION_REQUIRED" });
  });

  const partial = await callBrief(
    {
      date: "2026-12-31",
      include: ["faculty_news", failingSection],
      faculty: "情報科学部",
      source: "all",
    },
    env
  );
  assertBriefEnvelope(partial, "brief-partial");
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
  assert.equal(partial.sections.faculty_news.status, "ok");
  assert.equal(partial.sections[failingSection].status, "failed");
  assert.ok(partial.errors.length >= 1, "partial failure must populate errors");
  assert.ok(partial.warnings.length >= 1, "partial failure must populate warnings");
  assertDefaultGmailExternalCheck(partial.next_steps);
});

test("brief does not throw and sets ok=false/partial=false when all targeted sections fail", async (t) => {
  const dir = makeTmp(t, "uf-c-ind-brief-allfail-");
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });
  mockCisNewsNetwork(t, { fail: true });

  const failed = await callBrief(
    {
      date: "2026-12-31",
      include: ["faculty_news"],
      faculty: "情報科学部",
      source: "site",
    },
    env
  );
  assertBriefEnvelope(failed, "brief-allfail");
  assert.equal(failed.ok, false);
  assert.equal(failed.partial, false);
  assert.equal(failed.sections.faculty_news.status, "failed");
  assert.ok(failed.errors.length >= 1);
});

test("brief CLI/MCP parity shares handler args and maps partial/failure exit codes and isError", async (t) => {
  const dir = makeTmp(t, "uf-c-ind-brief-parity-");
  const env = makeTestEnv(dir);
  writeJson(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, { version: 2 });
  const calls = [];
  const okPayload = {
    ok: true,
    partial: false,
    date: "2026-12-31",
    timezone: "Asia/Tokyo",
    included_sections: ["faculty_news"],
    summary: {},
    sections: {},
    errors: [],
    warnings: [],
    next_steps: [],
  };
  const handlers = {
    brief: async (args) => {
      calls.push(args);
      return okPayload;
    },
  };
  const mcpArgs = {
    date: "2026-12-31",
    include: ["faculty_news"],
    days: 7,
    unread_only: true,
    include_body: false,
    source: "site",
    faculty: "情報科学部",
    news_max_items: 5,
    hoppii_limit: 10,
    refresh: false,
  };
  const mcpResult = await executeValidatedMcpTool("brief", mcpArgs, {
    handlers,
    contextOverrides: { headed: false },
    defaultActor: "parity-test",
  });
  const cliResult = await dispatchMcpParityCommand({
    command: "brief",
    args: { ...mcpArgs, unread_only: false, include_body: true, days: 3 },
    flags: {
      "unread-only": "true",
      "no-body": true,
      days: "7",
      include: "faculty_news",
    },
    handlers,
    defaultActor: "parity-test",
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0], "brief CLI args-file + flag overrides must match MCP args");
  assert.deepEqual(cliResult, mcpResult);
  assert.equal(computeMcpCliExitCode("brief", cliResult), 0);

  let rejectedCalls = 0;
  const rejectingHandlers = {
    brief: async () => {
      rejectedCalls++;
      return okPayload;
    },
  };
  await assert.rejects(
    executeValidatedMcpTool("brief", { bogus: true }, { handlers: rejectingHandlers }),
    (error) => error?.code === "INVALID_ARGUMENT"
  );
  await assert.rejects(
    dispatchMcpParityCommand({
      command: "brief",
      flags: { "include-body": true, "no-body": true },
      handlers: rejectingHandlers,
    }),
    (error) => error?.code === "INVALID_ARGUMENT"
  );
  assert.equal(rejectedCalls, 0, "invalid brief args must fail before handler invocation");

  const payloadCases = [
    {
      label: "ok",
      payload: okPayload,
      exitCode: 0,
      isError: false,
    },
    {
      label: "partial",
      payload: {
        ...okPayload,
        partial: true,
        sections: { faculty_news: { status: "failed" } },
        errors: [{ code: "SESSION_REQUIRED", message: "synthetic session required" }],
        warnings: [{ code: "SESSION_REQUIRED", message: "synthetic session required" }],
      },
      exitCode: 2,
      isError: false,
    },
    {
      label: "all-failed",
      payload: {
        ...okPayload,
        ok: false,
        partial: false,
        sections: { faculty_news: { status: "failed" } },
        errors: [{ code: "FACULTY_NEWS_UNAVAILABLE", message: "synthetic failure" }],
        warnings: [{ code: "FACULTY_NEWS_UNAVAILABLE", message: "synthetic failure" }],
      },
      exitCode: 1,
      isError: true,
    },
  ];
  for (const { label, payload, exitCode, isError } of payloadCases) {
    const result = await dispatchMcpParityCommand({
      command: "brief",
      args: { date: "2026-12-31", include: ["faculty_news"], source: "site" },
      handlers: { brief: async () => payload },
    });
    assert.equal(computeMcpCliExitCode("brief", result), exitCode, `${label}: CLI exit code`);
    const { handleMessage } = createMcpHandler({ handlers: { brief: async () => payload } });
    const response = await handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "brief", arguments: { date: "2026-12-31", include: ["faculty_news"], source: "site" } },
    });
    assert.equal(response.result.isError, isError, `${label}: MCP isError`);
    assert.deepEqual(JSON.parse(response.result.content[0].text), payload, `${label}: MCP payload`);
  }
});

test("brief MCP sanitizes Hoppii-like secret values in returned content", async () => {
  const secretA = "SYNTHETIC_HOPPII_PASSWORD_CANARY";
  const secretB = "SYNTHETIC_HOPPII_TOKEN_CANARY";
  const payload = {
    ok: true,
    partial: true,
    date: "2026-12-31",
    timezone: "Asia/Tokyo",
    included_sections: ["hoppii"],
    summary: {},
    sections: {
      hoppii: {
        status: "ok",
        items: [
          {
            title: `お知らせ password=${secretA}`,
            url: `https://example.test/notice?token=${secretB}`,
          },
        ],
      },
    },
    errors: [],
    warnings: [],
    next_steps: [],
  };
  const { handleMessage } = createMcpHandler({ handlers: { brief: async () => payload } });
  const response = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "brief", arguments: {} },
  });
  assert.equal(response.result.isError, false);
  const text = response.result.content[0].text;
  const sanitizedByMcpBoundary = !text.includes(secretA) && !text.includes(secretB);
  if (!sanitizedByMcpBoundary) {
    const briefSource = stripJsComments(
      fs.readFileSync(path.join(REPO_ROOT, "src", "layers", "brief.mjs"), "utf8")
    );
    assert.match(
      briefSource,
      /sanitizeHoppiiValue\s*\(/,
      "Hoppii values in brief output must be sanitized either at MCP boundary or in brief layer"
    );
  }
});

test("A2-F2 brief timetable_fallback marks timetable partial and maps to CLI exit 2", async (t) => {
  const { env } = makeBriefEnv(t, "uf-c-ind-a2f2-");
  for (const warningCode of ["SESSION_REQUIRED", "BROWSER_CONNECTION_ERROR"]) {
    const result = await callBriefWithDeps(
      { date: "2026-12-31", include: ["timetable"], source: "site" },
      env,
      {
        getTimetable: async () => ({
          date: "2026-12-31",
          schedule_source: "timetable_fallback",
          warnings: [{ code: warningCode, message: "synthetic timetable fallback warning" }],
          classes: [],
        }),
      }
    );
    assertBriefEnvelope(result, `a2f2-${warningCode}`);
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.sections.timetable.status, "partial");
    assert.equal(result.sections.timetable.schedule_source, "timetable_fallback");
    assert.ok(result.sections.timetable.warnings.some((warning) => warning.code === warningCode));
    assert.equal(computeMcpCliExitCode("brief", result), 2);
  }
});

test("A2-F3 brief date 2027-01-01 days 0 passes Tokyo-midnight now and reports due_today", async (t) => {
  const { env } = makeBriefEnv(t, "uf-c-ind-a2f3-");
  let captured = null;
  const dueItem = {
    item_id: "site:C999:111111111111",
    title: "年始課題",
    due_at: "2027-01-01T10:00:00+09:00",
    source: "site",
    course_code: "C999",
  };
  const getDueItemsStub = async (args = {}, options = {}) => {
    captured = { args, options };
    const passedNow = options?.now ?? args?.now;
    let tokyoDateOfNow = null;
    if (passedNow !== undefined) {
      const ms = passedNow instanceof Date ? passedNow.getTime() : Date.parse(String(passedNow));
      if (Number.isFinite(ms)) {
        tokyoDateOfNow = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Tokyo",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date(ms));
      }
    }
    return {
      ok: true,
      from: args.from,
      to: args.to,
      by_deadline: {
        overdue: [],
        today: tokyoDateOfNow === "2027-01-01" ? [dueItem] : [],
        tomorrow: [],
        within_7_days: [],
        later: [],
      },
      candidates: [],
      coverage: [{ source: "site", status: "ok", listed: true, complete: true }],
      warnings: [],
    };
  };
  const result = await callBriefWithDeps(
    { date: "2027-01-01", days: 0, include: ["due"], source: "site" },
    env,
    {
      now: () => new Date("2026-12-31T03:00:00.000Z"),
      getDueItems: getDueItemsStub,
    }
  );
  assertBriefEnvelope(result, "a2f3");
  assert.ok(captured, "getDueItems must be invoked");
  assert.equal(captured.args.from, "2027-01-01");
  assert.equal(captured.args.to, "2027-01-01");
  const passedNow = captured.options?.now ?? captured.args?.now;
  assert.notEqual(passedNow, undefined, "brief must pass date-bound now to getDueItems");
  const passedMs = passedNow instanceof Date ? passedNow.getTime() : Date.parse(String(passedNow));
  assert.equal(passedMs, Date.parse("2027-01-01T00:00:00+09:00"));
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(result.sections.due.status, "ok");
  assert.equal(result.summary.due_today, 1);
  assert.equal(result.sections.due.counts.today, 1);
  assert.equal(result.sections.due.by_deadline.today[0].item_id, dueItem.item_id);
});

test("A2-F4 brief derives Hoppii unread bulletin counts from coverage even when counts are zero", async (t) => {
  const { env } = makeBriefEnv(t, "uf-c-ind-a2f4-");
  for (const unreadOnly of [true, false]) {
    let capturedArgs = null;
    const result = await callBriefWithDeps(
      {
        date: "2026-12-31",
        include: ["hoppii"],
        source: "site",
        hoppii_limit: 20,
        unread_only: unreadOnly,
      },
      env,
      {
        listHoppiiItems: async (args = {}) => {
          capturedArgs = args;
          return {
            ok: true,
            counts: { unread_messages: 0, unread_bulletin: 0 },
            items: [],
            coverage: [{ source: "bulletin", status: "ok", unread_count: 5 }],
            warnings: [],
          };
        },
      }
    );
    assertBriefEnvelope(result, `a2f4-${unreadOnly}`);
    assert.equal(capturedArgs?.limit, 20);
    assert.equal(capturedArgs?.unread_only, unreadOnly);
    assert.equal(result.ok, true);
    assert.equal(result.partial, false);
    assert.equal(result.sections.hoppii.status, "ok");
    assert.equal(result.summary.hoppii_unread_bulletin, 5);
  }
});

test("A2-F5 brief preserves sanitized source warnings/coverage on NO_COURSES_READ failure", async (t) => {
  const { env } = makeBriefEnv(t, "uf-c-ind-a2f5-");
  const messageCanary = "SYNTHETIC_NO_COURSES_MESSAGE_CANARY";
  const warningCanary = "SYNTHETIC_NO_COURSES_WARNING_CANARY";
  const failure = new Error(`No matching course could be read password=${messageCanary}`);
  failure.code = "NO_COURSES_READ";
  failure.details = {
    warnings: [
      {
        source: "webclass",
        code: "WEBCLASS_UNAVAILABLE",
        message: `synthetic source warning password=${warningCanary}`,
      },
    ],
    coverage: [
      {
        source: "webclass",
        status: "failed",
        listed: false,
        complete: false,
        course_code: "C999",
      },
    ],
  };
  const result = await callBriefWithDeps(
    { date: "2026-12-31", include: ["due"], source: "webclass" },
    env,
    {
      getDueItems: async () => {
        throw failure;
      },
    }
  );
  assertBriefEnvelope(result, "a2f5");
  assert.equal(result.ok, false);
  assert.equal(result.partial, false);
  assert.equal(result.sections.due.status, "failed");
  const failedDue = result.sections.due;
  const warnings =
    failedDue.warnings ??
    failedDue.error?.warnings ??
    failedDue.error?.details?.warnings;
  const coverage =
    failedDue.coverage ??
    failedDue.error?.coverage ??
    failedDue.error?.details?.coverage;
  assert.ok(Array.isArray(warnings) && warnings.length >= 1, "failed due section must keep source warnings");
  assert.ok(Array.isArray(coverage) && coverage.length >= 1, "failed due section must keep source coverage");
  assert.ok(
    warnings.some((warning) => warning.source === "webclass" && warning.code === "WEBCLASS_UNAVAILABLE"),
    "source warning identity must be preserved"
  );
  assert.equal(coverage[0].source, "webclass");
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(messageCanary), false, "failure message must be sanitized");
  assert.equal(serialized.includes(warningCanary), false, "source warning message must be sanitized");
});

test("A2-F6 brief due status becomes partial for WebClass course URL/code warnings", async (t) => {
  const { env } = makeBriefEnv(t, "uf-c-ind-a2f6-");
  for (const warningCode of ["WEBCLASS_COURSE_URL_EMPTY", "WEBCLASS_COURSE_CODE_MISSING"]) {
    const result = await callBriefWithDeps(
      { date: "2026-12-31", include: ["due"], source: "webclass" },
      env,
      {
        getDueItems: async () => ({
          ok: true,
          from: "2026-12-31",
          to: "2027-01-07",
          by_deadline: {},
          candidates: [],
          coverage: [{ source: "webclass", status: "ok", listed: true, complete: true }],
          warnings: [{ source: "webclass", code: warningCode, message: "synthetic warning" }],
        }),
      }
    );
    assertBriefEnvelope(result, `a2f6-${warningCode}`);
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.sections.due.status, "partial");
    assert.ok(result.sections.due.warnings.some((warning) => warning.code === warningCode));
    assert.equal(computeMcpCliExitCode("brief", result), 2);
  }
});

// ---------------------------------------------------------------------------
// get-course-updates / get-due-items next_steps + runtime followup_hints
// ---------------------------------------------------------------------------

const SITE_C101 = Object.freeze({
  source: "site",
  course_code: "C101",
  course_name: "模擬コースC101",
  course_url: "https://materials.example.test/c101/",
});

const UPDATE_IDS = Object.freeze({
  keep: "site:C101:111111111111",
  rename: "site:C101:222222222222",
  remove: "site:C101:333333333333",
  unavail: "site:C101:444444444444",
  added: "site:C101:555555555555",
});

function updateItem(item_id, title, url = "https://materials.example.test/c101/file.pdf", kind_hint = "file") {
  return { item_id, title, url, kind_hint };
}

function siteReaders(list) {
  return {
    site: {
      roster: async () => ({ courses: [SITE_C101], warnings: [] }),
      list,
    },
  };
}

async function createCourseUpdateRun(
  t,
  {
    runtimeConfig,
    env,
    prefetchedIds = [],
    extraBaselineItems = [],
    extraCurrentItems = [],
  } = {}
) {
  const actualEnv = env || makeTestEnv(makeTmp(t, "uf-c-ind-updates-env-"));
  const home = path.dirname(actualEnv.UNIVERSITY_FETCH_CONFIG_DIR);
  const fixtureDir = path.join(home, "course-update-fixture");
  fs.mkdirSync(fixtureDir, { recursive: true });
  const snapshotDir = path.join(fixtureDir, "snapshots");
  const manifestPath = path.join(fixtureDir, "manifest.json");

  const baselineItems = [
    updateItem(UPDATE_IDS.keep, "維持資料", "https://materials.example.test/c101/keep.pdf"),
    updateItem(UPDATE_IDS.rename, "旧題資料", "https://materials.example.test/c101/rename.pdf"),
    updateItem(UPDATE_IDS.remove, "削除資料", "https://materials.example.test/c101/remove.pdf"),
    updateItem(UPDATE_IDS.unavail, "非公開予定資料", "https://materials.example.test/c101/unavail.pdf"),
    ...extraBaselineItems,
  ];
  const baseArgs = {
    source: "site",
    snapshotDir,
    manifestPath,
    env: actualEnv,
    ...(runtimeConfig ? { runtimeConfig } : {}),
  };
  const baseline = await getCourseUpdates(baseArgs, {
    readers: siteReaders(async () => ({ items: baselineItems, warnings: [] })),
    now: () => new Date("2026-12-01T00:00:00.000Z"),
    mappings: [],
  });
  assert.equal(baseline.ok, true, "baseline getCourseUpdates must succeed");

  if (prefetchedIds.length > 0) {
    const entries = Object.fromEntries(
      prefetchedIds.map((itemId) => [
        itemId,
        {
          item_id: itemId,
          source: "site",
          course_code: "C101",
          course_name: "模擬コースC101",
          title: "先行取得済み",
          artifacts: [],
        },
      ])
    );
    writeJson(manifestPath, { version: 1, entries });
  }

  const currentItems = [
    updateItem(UPDATE_IDS.keep, "維持資料", "https://materials.example.test/c101/keep.pdf"),
    updateItem(UPDATE_IDS.rename, "新題資料", "https://materials.example.test/c101/rename.pdf"),
    updateItem(UPDATE_IDS.added, "追加資料", "https://materials.example.test/c101/added.pdf"),
    updateItem(UPDATE_IDS.unavail, "非公開予定資料", ""),
    ...extraCurrentItems,
  ];
  const result = await getCourseUpdates(baseArgs, {
    readers: siteReaders(async () => ({ items: currentItems, warnings: [] })),
    now: () => new Date("2026-12-02T00:00:00.000Z"),
    mappings: [],
  });
  return { result, env: actualEnv, manifestPath, snapshotDir };
}

const SITE_DUE_HTML = `<p>提出期限は2026年12月7日。</p>
<table>
  <tr><th>回</th><th>テーマ</th><th>内容</th><th>スライド</th></tr>
  <tr><td>2 (2026/12/04)</td><td>模擬回</td><td>次回までに提出。</td><td><a href="./2.pdf">PDF</a></td></tr>
</table>`;

async function runDueSite(t, { runtimeConfig, env } = {}) {
  const actualEnv = env || makeTestEnv(makeTmp(t, "uf-c-ind-due-env-"));
  const home = path.dirname(actualEnv.UNIVERSITY_FETCH_CONFIG_DIR);
  const fixtureDir = path.join(home, "due-fixture");
  fs.mkdirSync(fixtureDir, { recursive: true });
  const courseSitesPath = path.join(fixtureDir, "course-sites.json");
  const courseMapPath = path.join(fixtureDir, "course-folders.json");
  const manifestPath = path.join(fixtureDir, "manifest.json");
  const baseDir = path.join(fixtureDir, "materials");
  writeJson(courseSitesPath, {
    courses: [
      {
        course_code: "S999",
        course_name: "模擬サイト",
        course_url: "https://materials.example.test/s999/",
        parser: "logic-schedule",
      },
    ],
  });
  writeJson(courseMapPath, {
    version: 1,
    base_dir: baseDir,
    courses: [
      {
        folder: "模擬サイト",
        keys: ["site:S999"],
        names: ["模擬サイト"],
        canonical_code: "S999",
      },
    ],
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    const parsed = new URL(String(url));
    if (parsed.href === "https://materials.example.test/s999/") {
      return new Response(SITE_DUE_HTML, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    throw new Error(`unexpected fetch in due test: ${parsed.href}`);
  });
  const result = await getDueItems({
    source: "site",
    course: "S999",
    from: "2026-12-07",
    to: "2026-12-07",
    courseSitesPath,
    courseMapPath,
    manifestPath,
    env: actualEnv,
    ...(runtimeConfig ? { runtimeConfig } : {}),
  });
  return { result, env: actualEnv };
}

function assertExistingDueFields(result) {
  assert.equal(result.ok, true);
  assert.equal(result.timezone, "Asia/Tokyo");
  assert.equal(typeof result.today, "string");
  assert.ok("from" in result && "to" in result);
  assert.ok(result.by_deadline && typeof result.by_deadline === "object");
  assert.ok(result.by_course && typeof result.by_course === "object");
  assert.ok(Array.isArray(result.candidates));
  assert.ok(Array.isArray(result.coverage));
  assert.ok(Array.isArray(result.warnings));
}

function runtimeHint(overrides = {}) {
  return {
    id: "custom_hint",
    kind: "custom_hint",
    priority: "medium",
    title: "確認ヒント",
    message: "合成ヒントのメッセージ",
    ...overrides,
  };
}

function buildFollowupRuntime(shape, { mode = "append", disable = false, hints = [], commands } = {}) {
  const followup = {
    mode,
    disable_default_external_checks: disable,
  };
  if (shape.scope === "top" && commands) followup.commands = commands;
  followup[shape.key] = hints.map((hint) => {
    const copy = { ...hint };
    if (shape.scope === "item") {
      if (commands && copy.commands === undefined) copy.commands = commands;
    } else {
      delete copy.commands;
    }
    return copy;
  });
  return { version: 2, followup_hints: followup };
}

// The contract names followup_hints fields but does not prescribe the array key
// (`items`/`hints`/...) or whether `commands` is top-level/per-hint. Probe only
// through the public runtime loader so the independent test stays schema-neutral.
function findFollowupShape(runtimePath, env) {
  const probeCommands = ["get-course-updates", "get_course_updates"];
  const probeHint = runtimeHint({
    id: "shape_probe",
    priority: "low",
    title: "probe",
    message: "probe",
    commands: probeCommands,
  });
  let lastError = null;
  for (const scope of ["item", "top"]) {
    for (const key of ["items", "hints", "entries", "definitions", "rules"]) {
      const shape = { key, scope };
      const cfg = buildFollowupRuntime(shape, {
        hints: [probeHint],
        commands: scope === "top" ? probeCommands : undefined,
      });
      writeJson(runtimePath, cfg);
      try {
        loadRuntimeConfig({ configPath: runtimePath, env });
        return shape;
      } catch (error) {
        lastError = error;
      }
    }
  }
  assert.fail(`could not find an accepted followup_hints shape: ${lastError?.code || lastError?.message}`);
}

function prepareRuntimeShape(t, prefix) {
  const dir = makeTmp(t, prefix);
  const env = makeTestEnv(dir);
  const runtimePath = env.UNIVERSITY_FETCH_RUNTIME_CONFIG;
  const shape = findFollowupShape(runtimePath, env);
  return { dir, env, runtimePath, shape };
}

function writeRuntimeConfig(runtimePath, env, cfg) {
  writeJson(runtimePath, cfg);
  return loadRuntimeConfig({ configPath: runtimePath, env });
}

test("get-course-updates next_steps: eligible unfetched candidates only, dry-run fetch suggestion, Gmail default", async (t) => {
  const { result, env } = await createCourseUpdateRun(t, {
    prefetchedIds: [UPDATE_IDS.added],
  });
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.ok(Array.isArray(result.coverage));
  assert.ok(Array.isArray(result.candidates));
  assert.ok(Array.isArray(result.warnings));
  assert.ok(result.timings_ms && typeof result.timings_ms === "object");

  assertAllNextSteps(result.next_steps, "get-course-updates.next_steps");
  const fetchStep = result.next_steps.find((step) => step.kind === "fetch_suggestion");
  assert.ok(fetchStep, "expected fetch_suggestion for an eligible unfetched candidate");
  assert.equal(hasDryRunProposal(fetchStep), true, "get-course-updates fetch suggestion must be dry_run");
  assert.equal(stepSerialized(fetchStep).includes(UPDATE_IDS.rename), true);
  assert.equal(stepSerialized(fetchStep).includes(UPDATE_IDS.added), false, "already fetched candidate must be excluded");
  assert.equal(stepSerialized(fetchStep).includes(UPDATE_IDS.remove), false, "removed candidate must be excluded");
  assert.equal(stepSerialized(fetchStep).includes(UPDATE_IDS.unavail), false, "became_unavailable candidate must be excluded");
  assertDefaultGmailExternalCheck(result.next_steps, "get-course-updates.next_steps");

  const secondEnv = makeTestEnv(makeTmp(t, "uf-c-ind-updates-prefetched-"));
  const second = await createCourseUpdateRun(t, {
    env: secondEnv,
    prefetchedIds: [UPDATE_IDS.rename, UPDATE_IDS.added],
  });
  assert.equal(second.result.ok, true);
  assertAllNextSteps(second.result.next_steps, "get-course-updates-prefetched.next_steps");
  assert.equal(
    second.result.next_steps.some((step) => step.kind === "fetch_suggestion"),
    false,
    "removed/became_unavailable/fetched candidates must not produce a fetch_suggestion"
  );
  assertDefaultGmailExternalCheck(second.result.next_steps, "get-course-updates-prefetched.next_steps");
});

test("A2-F7 get-course-updates excludes unavailable and Moodle-label candidates from fetch_suggestion", async (t) => {
  const unavailableId = "site:C101:666666666666";
  const labelId = "site:C101:777777777777";
  const fetchableId = "site:C101:888888888888";
  const { result } = await createCourseUpdateRun(t, {
    extraCurrentItems: [
      updateItem(unavailableId, "非公開新着", "", "file"),
      updateItem(labelId, "見出しラベル", "https://materials.example.test/c101/label", "label"),
      updateItem(fetchableId, "取得可能新着", "https://materials.example.test/c101/new.pdf", "file"),
    ],
  });
  assert.equal(result.ok, true);
  assertAllNextSteps(result.next_steps, "a2f7.next_steps");

  const candidatesById = new Map(result.candidates.map((candidate) => [candidate.item_id, candidate]));
  assert.equal(candidatesById.get(unavailableId)?.kind, "added");
  assert.equal(candidatesById.get(unavailableId)?.available, false);
  assert.equal(candidatesById.get(unavailableId)?.already_fetched, false);
  assert.equal(candidatesById.get(labelId)?.kind, "added");
  assert.equal(candidatesById.get(labelId)?.available, null);
  assert.equal(candidatesById.get(labelId)?.already_fetched, false);
  assert.equal(candidatesById.get(fetchableId)?.kind, "added");
  assert.equal(candidatesById.get(fetchableId)?.available, true);
  assert.equal(candidatesById.get(fetchableId)?.already_fetched, false);

  const fetchStep = result.next_steps.find((step) => step.kind === "fetch_suggestion");
  assert.ok(fetchStep, "expected fetch_suggestion for available unfetched new candidate");
  const fetchIds = fetchStep.item_ids ?? fetchStep.suggested_args?.item_ids ?? [];
  assert.ok(fetchIds.includes(fetchableId), "available candidate must be included");
  assert.equal(fetchIds.includes(unavailableId), false, "available=false candidate must be excluded");
  assert.equal(fetchIds.includes(labelId), false, "available=null label candidate must be excluded");
  const serialized = stepSerialized(fetchStep);
  assert.equal(serialized.includes(fetchableId), true);
  assert.equal(serialized.includes(unavailableId), false);
  assert.equal(serialized.includes(labelId), false);
});

test("get-due-items preserves existing fields and adds default Gmail external_check next_steps", async (t) => {
  const { result, env } = await runDueSite(t);
  assertExistingDueFields(result);
  assertAllNextSteps(result.next_steps, "get-due-items.next_steps");
  assertDefaultGmailExternalCheck(result.next_steps, "get-due-items.next_steps");
  assert.equal(
    result.next_steps.some((step) => step.kind === "fetch_suggestion"),
    false,
    "get-due-items has no fetch suggestion"
  );
});

test("runtime followup_hints rejects secret keys, control chars, too many hints, and unknown keys", (t) => {
  const { env, runtimePath, shape } = prepareRuntimeShape(t, "uf-c-ind-hints-invalid-");
  const assertInvalid = (cfg, label) => {
    writeJson(runtimePath, cfg);
    assert.throws(
      () => loadRuntimeConfig({ configPath: runtimePath, env }),
      (error) => error?.code === "RUNTIME_CONFIG_INVALID",
      `${label}: expected RUNTIME_CONFIG_INVALID`
    );
  };

  assertInvalid(
    buildFollowupRuntime(shape, {
      hints: [runtimeHint({ id: "secret_hint", api_key: "SYNTHETIC_SECRET_VALUE" })],
    }),
    "secret-like key name in hint"
  );
  assertInvalid(
    buildFollowupRuntime(shape, {
      hints: [
        runtimeHint({
          id: "secret_args",
          suggested_args: { access_token: "SYNTHETIC_SECRET_VALUE" },
        }),
      ],
    }),
    "secret-like key name in suggested_args"
  );
  const secretTop = buildFollowupRuntime(shape, { hints: [runtimeHint({ id: "secret_top" })] });
  secretTop.followup_hints.password = "SYNTHETIC_SECRET_VALUE";
  assertInvalid(secretTop, "secret-like key name in followup_hints");

  for (const [label, badHint] of [
    ["control char in title", runtimeHint({ id: "ctrl_title", title: "bad\u0001title" })],
    ["ESC control char in message", runtimeHint({ id: "ctrl_message_esc", message: "bad\u001bmessage" })],
    ["BEL control char in message", runtimeHint({ id: "ctrl_message_bel", message: "bad\u0007message" })],
    ["control char in command", runtimeHint({ id: "ctrl_command", suggested_command: "cmd\u0007arg" })],
    ["unknown hint key", runtimeHint({ id: "unknown_hint_key", unexpected: true })],
    ["invalid kind", runtimeHint({ id: "bad_kind", kind: "not_a_kind" })],
    ["invalid priority", runtimeHint({ id: "bad_priority", priority: "urgent" })],
    ["fetch_suggestion kind", runtimeHint({ id: "fetch_kind", kind: "fetch_suggestion" })],
    ["reserved refetch id", runtimeHint({ id: "refetch_ledger_issues" })],
    ["reserved fetch updates id", runtimeHint({ id: "fetch_unfetched_updates" })],
  ]) {
    assertInvalid(buildFollowupRuntime(shape, { hints: [badHint] }), label);
  }

  const multilineMessage = "1行目\r\n2行目\t詳細";
  const multilineConfig = writeRuntimeConfig(
    runtimePath,
    env,
    buildFollowupRuntime(shape, {
      hints: [
        runtimeHint({
          id: "multiline_hint",
          title: "複数行メッセージ許容",
          message: multilineMessage,
        }),
      ],
    })
  );
  assert.equal(
    multilineConfig.data.followup_hints.items[0].message,
    multilineMessage,
    "newline/tab characters in message must be accepted"
  );

  const unknownTop = buildFollowupRuntime(shape, { hints: [runtimeHint({ id: "unknown_top" })] });
  unknownTop.followup_hints.unknown_option = true;
  assertInvalid(unknownTop, "unknown followup_hints key");
  assertInvalid(
    buildFollowupRuntime(shape, { mode: "merge", hints: [runtimeHint({ id: "bad_mode" })] }),
    "invalid mode"
  );
  assertInvalid(
    buildFollowupRuntime(shape, { disable: "true", hints: [runtimeHint({ id: "bad_disable" })] }),
    "invalid disable_default_external_checks"
  );
  const invalidList = buildFollowupRuntime(shape, { hints: [] });
  invalidList.followup_hints[shape.key] = { not: "an-array" };
  assertInvalid(invalidList, "hints list must be an array");

  const twentyOneHints = Array.from({ length: 21 }, (_, index) =>
    runtimeHint({ id: `hint_${index}`, title: `ヒント${index}`, message: `メッセージ${index}` })
  );
  assertInvalid(buildFollowupRuntime(shape, { hints: twentyOneHints }), "21 hints exceeds limit");

  const maxHints = twentyOneHints.slice(0, 20);
  const accepted = writeRuntimeConfig(runtimePath, env, buildFollowupRuntime(shape, { hints: maxHints }));
  assert.equal(accepted.data.followup_hints !== undefined, true, "20 hints must be accepted at the boundary");
  assert.equal(accepted.data.followup_hints.items.length, 20);
});

test("runtime followup_hints append overrides same id, appends new hints, and applies redactText", async (t) => {
  const { env, runtimePath, shape } = prepareRuntimeShape(t, "uf-c-ind-hints-append-");
  const canary = "SYNTHETIC_REDACT_CANARY_APPEND";
  const rawMessage = `確認してください password=${canary}`;
  const cfg = buildFollowupRuntime(shape, {
    mode: "append",
    disable: false,
    hints: [
      runtimeHint({
        id: "check_university_email",
        kind: "external_check",
        priority: "high",
        title: "差し替え外部確認",
        message: "差し替えメッセージ",
      }),
      runtimeHint({
        id: "extra_hint",
        priority: "low",
        title: "追加ヒント",
        message: rawMessage,
        channel: "portal",
        suggested_command: "university-fetch get-due-items",
      }),
    ],
  });
  const runtimeConfig = writeRuntimeConfig(runtimePath, env, cfg);
  const { result } = await createCourseUpdateRun(t, { env, runtimeConfig: runtimeConfig.data });
  assertAllNextSteps(result.next_steps, "append.next_steps");

  const runtimeSteps = result.next_steps.filter((step) => step.source === "runtime_config");
  const sameIdSteps = result.next_steps.filter((step) => step.id === "check_university_email");
  assert.equal(sameIdSteps.length, 1, "same id must be overridden in place, not duplicated");
  assert.equal(sameIdSteps[0].title, "差し替え外部確認");
  assert.equal(sameIdSteps[0].message, "差し替えメッセージ");
  assert.equal(sameIdSteps[0].source, "runtime_config");

  const extra = runtimeSteps.find((step) => step.id === "extra_hint");
  assert.ok(extra, "new runtime hint must be appended");
  assert.equal(extra.kind, "custom_hint");
  assert.equal(extra.priority, "low");
  assert.equal(extra.source, "runtime_config");
  assert.equal(extra.channel, "portal");
  assert.equal(extra.suggested_command, "university-fetch get-due-items");
  assert.equal(extra.message, redactText(rawMessage), "runtime hint message must pass through redactText");
  assert.equal(JSON.stringify(result).includes(canary), false, "redacted secret must not leak");
  assert.ok(result.next_steps.some((step) => step.kind === "fetch_suggestion"));
});

test("runtime followup_hints replace keeps fetch_suggestion while removing default external_check", async (t) => {
  const { env, runtimePath, shape } = prepareRuntimeShape(t, "uf-c-ind-hints-replace-");
  const cfg = buildFollowupRuntime(shape, {
    mode: "replace",
    hints: [
      runtimeHint({
        id: "replace_external",
        kind: "custom_hint",
        priority: "high",
        title: "独自の外部確認",
        message: "ポータルを確認してください",
        channel: "portal",
      }),
    ],
  });
  const runtimeConfig = writeRuntimeConfig(runtimePath, env, cfg);
  const { result } = await createCourseUpdateRun(t, { env, runtimeConfig: runtimeConfig.data });
  assertAllNextSteps(result.next_steps, "replace.next_steps");
  assert.equal(
    gmailExternalChecks(result.next_steps).length,
    0,
    "replace mode must remove default Gmail external_check"
  );
  const custom = result.next_steps.find((step) => step.id === "replace_external");
  assert.ok(custom, "runtime hint must be present in replace mode");
  assert.equal(custom.source, "runtime_config");
  assert.ok(
    result.next_steps.some((step) => step.kind === "fetch_suggestion"),
    "replace mode must preserve fetch_suggestion"
  );
});

test("runtime followup_hints disable_default_external_checks removes default external check", async (t) => {
  const { env, runtimePath, shape } = prepareRuntimeShape(t, "uf-c-ind-hints-disable-");
  const cfg = buildFollowupRuntime(shape, {
    mode: "append",
    disable: true,
    hints: [runtimeHint({ id: "disabled_defaults_custom", title: "独自確認", message: "独自確認のみ" })],
  });
  const runtimeConfig = writeRuntimeConfig(runtimePath, env, cfg);
  const { result } = await runDueSite(t, { env, runtimeConfig: runtimeConfig.data });
  assertExistingDueFields(result);
  assertAllNextSteps(result.next_steps, "disable.next_steps");
  assert.equal(
    gmailExternalChecks(result.next_steps).length,
    0,
    "disable_default_external_checks must remove default Gmail external_check"
  );
  assert.equal(
    result.next_steps.some((step) => step.kind === "external_check" && step.source === "builtin"),
    false
  );
  assert.ok(result.next_steps.some((step) => step.id === "disabled_defaults_custom"));
});

test("runtime followup_hints commands filter applies custom hints only to matching commands", async (t) => {
  const { env, runtimePath, shape } = prepareRuntimeShape(t, "uf-c-ind-hints-commands-");
  const commands = ["get-course-updates", "get_course_updates"];
  const cfg = buildFollowupRuntime(shape, {
    mode: "append",
    hints: [runtimeHint({ id: "updates_only_hint", title: "更新時のみ", message: "更新時のみ表示" })],
    commands: shape.scope === "top" ? commands : undefined,
  });
  if (shape.scope === "item") {
    cfg.followup_hints[shape.key][0].commands = commands;
  }
  const runtimeConfig = writeRuntimeConfig(runtimePath, env, cfg);

  const updatesRun = await createCourseUpdateRun(t, { env, runtimeConfig: runtimeConfig.data });
  assert.ok(
    updatesRun.result.next_steps.some((step) => step.id === "updates_only_hint"),
    "hint must appear for get-course-updates"
  );

  const dueRun = await runDueSite(t, { env, runtimeConfig: runtimeConfig.data });
  assert.equal(
    dueRun.result.next_steps.some((step) => step.id === "updates_only_hint"),
    false,
    "hint filtered to get-course-updates must not appear for get-due-items"
  );
  assertDefaultGmailExternalCheck(dueRun.result.next_steps, "commands-filter.due.next_steps");
});

test("config show sanitizes followup_hints and omits the key when unset", (t) => {
  const { env, runtimePath, shape } = prepareRuntimeShape(t, "uf-c-ind-config-show-");
  const preload = writeNoNetworkPreload(path.dirname(env.UNIVERSITY_FETCH_CONFIG_DIR));
  const nodeArgs = ["--import", preload];

  writeJson(runtimePath, { version: 2 });
  const unsetRes = runCli(["config", "show", "--pretty"], { env, nodeArgs });
  assert.equal(unsetRes.status, 0, unsetRes.stderr || unsetRes.stdout);
  assert.equal(unsetRes.stdout.includes("followup_hints"), false, "unset followup_hints key must not be printed");
  assert.equal(JSON.parse(unsetRes.stdout).ok, true);

  const canary = "SYNTHETIC_CONFIG_SHOW_CANARY";
  const cfg = buildFollowupRuntime(shape, {
    mode: "append",
    hints: [
      runtimeHint({
        id: "config_show_hint",
        title: `確認 password=${canary}`,
        message: `合成メッセージ token=${canary}`,
      }),
    ],
  });
  writeRuntimeConfig(runtimePath, env, cfg);
  const setRes = runCli(["config", "show", "--pretty"], { env, nodeArgs });
  assert.equal(setRes.status, 0, setRes.stderr || setRes.stdout);
  assert.equal(setRes.stdout.includes(canary), false, "config show must not leak raw followup hint secrets");
  const shown = JSON.parse(setRes.stdout);
  assert.equal(shown.ok, true);
  assert.equal(JSON.stringify(shown).includes("followup_hints"), true, "configured followup_hints should be shown sanitized");
});

// ---------------------------------------------------------------------------
// MCP / schema / static security
// ---------------------------------------------------------------------------

test("MCP exposes exactly 21 tools and schema registry uses one source for ledger_check/brief", (t) => {
  const names = MCP_TOOLS.map((tool) => tool.name);
  assert.equal(MCP_TOOLS.length, 21);
  assert.equal(new Set(names).size, 21);
  for (const toolName of ["ledger_check", "brief"]) {
    assert.ok(names.includes(toolName), `missing MCP tool ${toolName}`);
  }
  assert.equal(names.includes("login"), false);

  for (const [toolName, commandName] of [["ledger_check", "ledger-check"], ["brief", "brief"]]) {
    const tool = MCP_TOOLS.find((candidate) => candidate.name === toolName);
    assert.ok(tool, `missing tool ${toolName}`);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, true, `${toolName} must be read-only`);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(MCP_CLI_TOOL_MAP[toolName], commandName);
    assert.equal(CLI_TO_MCP_TOOL_MAP[commandName], toolName);
    assert.ok(KNOWN_MCP_COMMANDS.has(commandName));
    assert.ok(KNOWN_MCP_COMMANDS.has(toolName));
    assert.equal(resolveMcpCommand(commandName).tool, toolName);
    assert.equal(resolveMcpCommand(toolName).canonicalCommand, commandName);
    const detail = describeCliSchemaCommand(commandName);
    assert.equal(detail.mcp_tool, toolName);
    assert.equal(detail.args_file_schema, tool.inputSchema);
    assert.equal(detail.input_schema, tool.inputSchema);
    assert.equal(detail.property_to_flags !== undefined, true);
  }

  const ledgerTool = MCP_TOOLS.find((tool) => tool.name === "ledger_check");
  const ledgerProps = ledgerTool.inputSchema.properties;
  assert.deepEqual(new Set(ledgerProps.source.enum), new Set(["all", "webclass", "moodle", "site"]));
  assert.equal(ledgerProps.source.default, "all");
  assert.equal(ledgerProps.course.type, "string");
  assert.equal(ledgerProps.verify_hash.type, "boolean");
  assert.equal(ledgerProps.verify_hash.default, false);
  assert.equal(ledgerProps.missing_only.type, "boolean");
  assert.equal(ledgerProps.missing_only.default, false);

  const briefTool = MCP_TOOLS.find((tool) => tool.name === "brief");
  const briefProps = briefTool.inputSchema.properties;
  assert.equal(briefProps.date.type, "string");
  assert.equal(briefProps.days.type, "integer");
  assert.equal(briefProps.days.minimum, 0);
  assert.equal(briefProps.days.maximum, 366);
  assert.equal(briefProps.days.default, 7);
  assert.equal(briefProps.include.type, "array");
  assert.equal(briefProps.include.minItems, 1);
  assert.deepEqual(new Set(briefProps.include.items.enum), new Set(BRIEF_SECTIONS));
  assert.equal(briefProps.exclude.type, "array");
  assert.equal(briefProps.exclude.minItems, 1);
  assert.deepEqual(new Set(briefProps.exclude.items.enum), new Set(BRIEF_SECTIONS));
  assert.equal(briefProps.unread_only.type, "boolean");
  assert.equal(briefProps.unread_only.default, true);
  assert.equal(briefProps.include_body.type, "boolean");
  assert.equal(briefProps.include_body.default, true);
  assert.deepEqual(new Set(briefProps.source.enum), new Set(["all", "webclass", "moodle", "site"]));
  assert.equal(briefProps.source.default, "all");
  assert.deepEqual(new Set(briefProps.faculty.enum), new Set(NEWS_FACULTIES));
  assert.equal(briefProps.news_max_items.type, "integer");
  assert.equal(briefProps.news_max_items.minimum, 1);
  assert.equal(briefProps.news_max_items.maximum, 100);
  assert.equal(briefProps.news_max_items.default, 10);
  assert.equal(briefProps.hoppii_limit.type, "integer");
  assert.equal(briefProps.hoppii_limit.minimum, 1);
  assert.equal(briefProps.hoppii_limit.maximum, 100);
  assert.equal(briefProps.hoppii_limit.default, 20);
  assert.equal(briefProps.refresh.type, "boolean");
  assert.equal(briefProps.refresh.default, false);

  for (const flag of ["source", "course", "verify-hash", "missing-only", "manifest", "args-file"]) {
    assert.ok(CLI_COMMAND_FLAGS["ledger-check"]?.includes(flag), `ledger-check flag ${flag}`);
  }
  for (const flag of [
    "date",
    "days",
    "include",
    "exclude",
    "unread-only",
    "include-body",
    "no-body",
    "source",
    "faculty",
    "news-max-items",
    "hoppii-limit",
    "refresh",
    "args-file",
  ]) {
    assert.ok(CLI_COMMAND_FLAGS["brief"]?.includes(flag), `brief flag ${flag}`);
  }

  const summaries = listCliSchemaCommands();
  const summaryNames = new Set(summaries.map((entry) => entry.command));
  assert.ok(summaryNames.has("ledger-check"));
  assert.ok(summaryNames.has("brief"));
  assert.equal(summaries.length, CLI_ONLY_COMMANDS.size + 21);
});

test("CLI schema outputs ledger-check/brief details from single source offline", (t) => {
  const dir = makeTmp(t, "uf-c-ind-schema-");
  const env = makeTestEnv(dir);
  const preload = writeNoNetworkPreload(dir);
  const nodeArgs = ["--import", preload];

  const summaryRes = runCli(["schema"], { env, nodeArgs });
  assert.equal(summaryRes.status, 0, summaryRes.stderr || summaryRes.stdout);
  assert.ok(summaryRes.json);
  assert.equal(summaryRes.json.ok, true);
  assert.equal(summaryRes.json.mcp_tool_count, 21);
  assert.equal(summaryRes.json.cli_only_count, CLI_ONLY_COMMANDS.size);
  assert.equal(summaryRes.json.count, 21 + CLI_ONLY_COMMANDS.size);
  const summaryCommands = new Set(summaryRes.json.commands.map((entry) => entry.command));
  assert.ok(summaryCommands.has("ledger-check"));
  assert.ok(summaryCommands.has("brief"));

  const ledgerKebab = runCli(["schema", "ledger-check"], { env, nodeArgs });
  const ledgerSnake = runCli(["schema", "ledger_check"], { env, nodeArgs });
  assert.equal(ledgerKebab.status, 0, ledgerKebab.stderr || ledgerKebab.stdout);
  assert.equal(ledgerSnake.status, 0, ledgerSnake.stderr || ledgerSnake.stdout);
  assert.deepEqual(ledgerSnake.json, ledgerKebab.json);
  assert.equal(ledgerKebab.json.command.command, "ledger-check");
  assert.equal(ledgerKebab.json.command.mcp_tool, "ledger_check");
  assert.deepEqual(
    ledgerKebab.json.command.input_schema,
    MCP_TOOLS.find((tool) => tool.name === "ledger_check").inputSchema
  );

  const briefRes = runCli(["schema", "brief"], { env, nodeArgs });
  assert.equal(briefRes.status, 0, briefRes.stderr || briefRes.stdout);
  assert.equal(briefRes.json.command.command, "brief");
  assert.equal(briefRes.json.command.mcp_tool, "brief");
  assert.deepEqual(
    briefRes.json.command.input_schema,
    MCP_TOOLS.find((tool) => tool.name === "brief").inputSchema
  );
});

test("static security: new modules avoid getHoppiiItem/download calls and personal identifiers", () => {
  for (const modulePath of NEW_MODULE_PATHS) {
    assert.equal(fs.existsSync(modulePath), true, `expected new module ${modulePath}`);
  }
  const briefSource = stripJsComments(fs.readFileSync(path.join(REPO_ROOT, "src", "layers", "brief.mjs"), "utf8"));
  const ledgerSource = stripJsComments(
    fs.readFileSync(path.join(REPO_ROOT, "src", "layers", "ledger-check.mjs"), "utf8")
  );
  const nextStepsSource = stripJsComments(
    fs.readFileSync(path.join(REPO_ROOT, "src", "core", "next-steps.mjs"), "utf8")
  );

  assert.doesNotMatch(briefSource, /\bgetHoppiiItem\b/, "brief must never import or call getHoppiiItem");
  assert.doesNotMatch(nextStepsSource, /\bgetHoppiiItem\b/, "next-steps must not call getHoppiiItem");
  assert.doesNotMatch(ledgerSource, /\bgetHoppiiItem\b/);

  for (const [label, source] of [
    ["brief", briefSource],
    ["ledger-check", ledgerSource],
    ["next-steps", nextStepsSource],
  ]) {
    assert.doesNotMatch(source, /\bfetchItems\s*\(/, `${label} must not trigger fetchItems downloads`);
    assert.doesNotMatch(source, /\bDedicatedBrowser\b/, `${label} must not launch a browser/download session`);
  }
  assert.doesNotMatch(ledgerSource, /\bfetch\s*\(/, "ledger-check must be fully offline");
  assert.doesNotMatch(
    ledgerSource,
    /\b(?:writeFileSync|appendFileSync|mkdirSync|renameSync|rmSync|unlinkSync|createWriteStream)\b/,
    "ledger-check must not write files"
  );

  const scannedFiles = [
    ...NEW_MODULE_PATHS,
    fileURLToPath(import.meta.url),
  ];
  const syntheticHomeUsers = new Set([
    "alice",
    "demo",
    "macuser",
    "synthetic",
    "tester",
    "user",
    "example",
    "sample",
    "<USER>",
  ]);
  const homePathPatterns = [
    /\/(?:home|Users)\/([^/\s"'`<>|?*\\]+)/g,
    /C:\\Users\\([^/\s"'`<>|?*\\]+)/gi,
  ];
  for (const filePath of scannedFiles) {
    const text = fs.readFileSync(filePath, "utf8");
    for (const pattern of homePathPatterns) {
      for (const match of text.matchAll(pattern)) {
        const extractedUser = match[1];
        assert.ok(
          syntheticHomeUsers.has(extractedUser.toLowerCase()),
          `${path.basename(filePath)} contains non-synthetic home user "${extractedUser}"`
        );
      }
    }
    assert.doesNotMatch(
      text,
      /[A-Za-z0-9._%+-]+@(?:gmail|icloud|outlook|yahoo)\./i,
      `${path.basename(filePath)} must not contain a real-looking personal email`
    );
    assert.doesNotMatch(
      text,
      /https?:\/\/[^\s"'<>@]+:[^\s"'<>@]+@/i,
      `${path.basename(filePath)} must not contain an unregistered credential URL literal`
    );
    assert.doesNotMatch(
      text,
      /Authorization:\s*Bearer/i,
      `${path.basename(filePath)} must not contain an unregistered Authorization Bearer literal`
    );
  }
});
