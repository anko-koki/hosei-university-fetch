import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chromium } from "playwright";

import {
  assertNoUnsafePlaywrightDebug,
  deleteCredentials,
  getAuthStatus,
  loadCredentials,
  loadCredentialsFromCommand,
  loadCredentialsFromOciVault,
  saveCredentials,
} from "../src/core/keychain.mjs";
import {
  buildChromiumLaunchEnv,
  DedicatedBrowser,
  openManualLoginBrowser,
  ReadOnlyPage,
  spawnDedicatedChromium,
} from "../src/browser/context.mjs";
import { inspectPdfBuffer, verifyDownloadedBuffer } from "../src/core/verify.mjs";
import { assertPendingJournalBaseDirMatches } from "../src/core/config.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { readVpnCredentials } from "../src/core/vpn.mjs";
import { resolveOciVaultSourceConfig } from "../src/core/runtime-config.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import { resolveItems } from "../src/layers/resolve.mjs";
import { fetchItems } from "../src/layers/fetch.mjs";
import { getDueItems } from "../src/layers/due.mjs";
import { getSyllabusInfo } from "../src/layers/syllabus.mjs";
import { getTimetable } from "../src/layers/timetable.mjs";
import { listHoppiiItems, getHoppiiItem } from "../src/layers/hoppii.mjs";
import { listCourses, listItems } from "../src/index.mjs";
import { buildResolvedItem } from "../src/core/schema.mjs";

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p2r4-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o700 });
  return filePath;
}

// ---------------------------------------------------------------------------
// P2R4-F1 (Medium): Playwright debug guard & Chromium env allowlist
// ---------------------------------------------------------------------------
test("P2R4-F1: assertNoUnsafePlaywrightDebug rejects Playwright DEBUG patterns and buildChromiumLaunchEnv uses an allowlist", async (t) => {
  const dir = makeTmpDir(t);

  // Reject unsafe DEBUG patterns
  for (const val of [
    "pw:channel",
    "pw:*",
    "*",
    "foo,pw:api",
    "pw",
    "*,-pw:channel",
    "pw:*,-pw:api",
    "p*",
    "*channel",
    "PW:CHANNEL",
    "pw:custom",
    "foo,pw:bar*,-pw:bar",
  ]) {
    assert.throws(
      () => assertNoUnsafePlaywrightDebug({ DEBUG: val }),
      { code: "INSECURE_DEBUG_ENV" },
      `expected DEBUG=${val} to be rejected`
    );
  }

  // Allow safe DEBUG patterns (including negated pw:*)
  for (const val of [
    undefined,
    "",
    "   ",
    "app:info",
    "app:info,http:debug",
    "*,-pw:*",
    "*,-pw,-pw:*",
    "pw,-pw",
    "pw:channel,-pw:*",
    "p*,-pw:*",
  ]) {
    assert.doesNotThrow(
      () => assertNoUnsafePlaywrightDebug({ DEBUG: val }),
      `expected DEBUG=${String(val)} to be allowed`
    );
  }

  // Process env DEBUG=pw:channel is rejected even when caller env omits DEBUG
  const childCheck = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { assertNoUnsafePlaywrightDebug } from ${JSON.stringify(new URL("../src/core/keychain.mjs", import.meta.url).href)};
       try { assertNoUnsafePlaywrightDebug({}); console.log("UNEXPECTED_OK"); }
       catch (err) { console.log(JSON.stringify({ code: err?.code })); }`,
    ],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir, DEBUG: "pw:channel" },
    }
  );
  assert.equal(childCheck.status, 0, childCheck.stderr);
  assert.equal(JSON.parse(childCheck.stdout.trim()).code, "INSECURE_DEBUG_ENV");

  // Guard blocks DedicatedBrowser.launch (pipe & cdp), openManualLoginBrowser, and submitLoginForm
  await assert.rejects(
    () => DedicatedBrowser.launch({ profileDir: path.join(dir, "p1"), transport: "pipe", env: { DEBUG: "pw:channel" }, runtimeConfig: {} }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  await assert.rejects(
    () => DedicatedBrowser.launch({ profileDir: path.join(dir, "p2"), transport: "cdp", env: { DEBUG: "pw:*" }, runtimeConfig: {} }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  await assert.rejects(
    () => openManualLoginBrowser({ source: "webclass", profileDir: path.join(dir, "p3"), env: { DEBUG: "pw:api" }, runtimeConfig: {} }),
    { code: "INSECURE_DEBUG_ENV" }
  );

  let fillCalled = false;
  const fakePage = {
    url: () => "https://idp.hosei.ac.jp/openam/XUI/",
    locator: () => ({ first: () => ({ evaluate: async () => "https://idp.hosei.ac.jp/openam/XUI/" }) }),
    fill: async () => { fillCalled = true; },
  };
  const roPage = new ReadOnlyPage(fakePage, { allowLoginPost() {} });
  Object.defineProperty(roPage, "config", { value: { env: { DEBUG: "pw:channel" } } });
  await assert.rejects(
    () => roPage.submitLoginForm({
      userSelector: "#idToken1",
      passSelector: "#idToken2",
      submitSelector: "#loginButton_0",
      username: "u1",
      password: "SUPER_SECRET_PASSWORD_R4",
    }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  assert.equal(fillCalled, false);

  // buildChromiumLaunchEnv uses an allowlist and drops unrelated secrets
  const filtered = buildChromiumLaunchEnv({
    PATH: "/usr/bin:/bin",
    HOME: "/home/demo",
    DISPLAY: ":0",
    WAYLAND_DISPLAY: "wayland-0",
    XDG_RUNTIME_DIR: "/run/user/1000",
    LANG: "ja_JP.UTF-8",
    HTTP_PROXY: "http://proxy.local:8080",
    PLAYWRIGHT_BROWSERS_PATH: "/opt/pw",
    OP_SERVICE_ACCOUNT_TOKEN: "ops_SECRET_MARKER",
    OCI_VAULT_ID: "ocid1.vault.SECRET_MARKER",
    AWS_SECRET_ACCESS_KEY: "aws_SECRET_MARKER",
    UNIVERSITY_FETCH_AUTH_COMMAND: '["/secret/auth"]',
    UNIVERSITY_FETCH_SSO_SECRET_OCID: "ocid1.secret.MARKER",
    DEBUG: "pw:channel",
    NODE_DEBUG: "child_process",
    CUSTOM_APP_SECRET: "should-not-pass",
  });
  assert.equal(filtered.PATH, "/usr/bin:/bin");
  assert.equal(filtered.HOME, "/home/demo");
  assert.equal(filtered.DISPLAY, ":0");
  assert.equal(filtered.WAYLAND_DISPLAY, "wayland-0");
  assert.equal(filtered.XDG_RUNTIME_DIR, "/run/user/1000");
  assert.equal(filtered.LANG, "ja_JP.UTF-8");
  assert.equal(filtered.HTTP_PROXY, "http://proxy.local:8080");
  assert.equal(filtered.PLAYWRIGHT_BROWSERS_PATH, "/opt/pw");
  for (const key of [
    "OP_SERVICE_ACCOUNT_TOKEN",
    "OCI_VAULT_ID",
    "AWS_SECRET_ACCESS_KEY",
    "UNIVERSITY_FETCH_AUTH_COMMAND",
    "UNIVERSITY_FETCH_SSO_SECRET_OCID",
    "DEBUG",
    "NODE_DEBUG",
    "CUSTOM_APP_SECRET",
  ]) {
    assert.equal(key in filtered, false, `expected ${key} to be stripped`);
  }
});

// ---------------------------------------------------------------------------
// P2R4-F2 (Medium): PDF verification enforces child_process debug guard & filters env
// ---------------------------------------------------------------------------
test("P2R4-F2: inspectPdfBuffer blocks NODE_DEBUG=child_process before mkdtemp and filters qpdf env", (t) => {
  const dir = makeTmpDir(t);
  const pdfBuf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n");
  const debugEnv = { NODE_DEBUG: "child_process", UNIVERSITY_FETCH_AUTH_COMMAND: "PRIVATE_PDF_MARKER_R4" };

  const tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("uf-pdf-"));
  assert.throws(() => inspectPdfBuffer(pdfBuf, { env: debugEnv }), { code: "INSECURE_DEBUG_ENV" });
  assert.throws(
    () => verifyDownloadedBuffer(pdfBuf, { filename: "lecture.pdf", env: debugEnv }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  const tmpAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("uf-pdf-"));
  assert.deepEqual(tmpAfter, tmpBefore);

  // Fake qpdf verifies secrets are not leaked into qpdf's env
  const binDir = path.join(dir, "bin");
  const envOut = path.join(dir, "qpdf-env.json");
  fs.mkdirSync(binDir);
  makeExecutable(
    path.join(binDir, "qpdf"),
    `#!${process.execPath}\n` +
      `const fs = require("node:fs");\n` +
      `fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify(process.env));\n` +
      `console.log("page 1: 3 0 R");\n`
  );
  const res = inspectPdfBuffer(pdfBuf, {
    env: {
      PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
      HOME: dir,
      UNIVERSITY_FETCH_AUTH_COMMAND: "SHOULD_NOT_LEAK",
      OP_SERVICE_ACCOUNT_TOKEN: "SHOULD_NOT_LEAK",
    },
  });
  assert.deepEqual(res, { valid: true, reason: null, pages: 1 });
  const seenEnv = JSON.parse(fs.readFileSync(envOut, "utf8"));
  assert.equal("UNIVERSITY_FETCH_AUTH_COMMAND" in seenEnv, false);
  assert.equal("OP_SERVICE_ACCOUNT_TOKEN" in seenEnv, false);
});

// ---------------------------------------------------------------------------
// P2R4-F3 (Medium): Pending-journal preflight errors omit local paths & raw excerpts
// ---------------------------------------------------------------------------
test("P2R4-F3: assertPendingJournalBaseDirMatches sanitizes paths and raw errors through MCP", async (t) => {
  const dir = makeTmpDir(t);
  const secretRoot = path.join(dir, "PRIVATE-R4");
  const otherRoot = path.join(dir, "OTHER-R4");
  fs.mkdirSync(secretRoot, { recursive: true });
  fs.mkdirSync(otherRoot, { recursive: true });
  const manifestPath = path.join(secretRoot, "manifest.json");
  const pendingPath = manifestPath + ".pending";
  fs.mkdirSync(pendingPath, { recursive: true });

  const assertSanitized = (fn, expectedCode, expectedReason) => {
    assert.throws(fn, (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === expectedCode &&
        err.details?.reason === expectedReason &&
        err.details?.pending_exists === true &&
        !("pending_path" in (err.details || {})) &&
        !("manifest_path" in (err.details || {})) &&
        !("resolved_base_dir" in (err.details || {})) &&
        !("pending_root" in (err.details || {})) &&
        !("recorded_path" in (err.details || {})) &&
        !json.includes("PRIVATE-R4") &&
        !json.includes("OTHER-R4") &&
        !json.includes("manifest.json") &&
        !json.includes("ENOENT") &&
        !json.includes("Unexpected token")
      );
    });
  };

  // 1. missing transaction.json
  assertSanitized(
    () => assertPendingJournalBaseDirMatches(manifestPath, secretRoot),
    "LEDGER_READ_ERROR",
    "missing_transaction"
  );

  // 2. malformed JSON
  fs.writeFileSync(path.join(pendingPath, "transaction.json"), "{ not-json");
  assertSanitized(
    () => assertPendingJournalBaseDirMatches(manifestPath, secretRoot),
    "LEDGER_READ_ERROR",
    "invalid_transaction"
  );

  // 3. unreadable transaction.json (directory instead of file -> EISDIR)
  fs.unlinkSync(path.join(pendingPath, "transaction.json"));
  fs.mkdirSync(path.join(pendingPath, "transaction.json"));
  assertSanitized(
    () => assertPendingJournalBaseDirMatches(manifestPath, secretRoot),
    "LEDGER_READ_ERROR",
    "unreadable_transaction"
  );
  fs.rmdirSync(path.join(pendingPath, "transaction.json"));

  // 4. base_dir mismatch
  fs.writeFileSync(
    path.join(pendingPath, "transaction.json"),
    JSON.stringify({
      root: otherRoot,
      updated_at: new Date().toISOString(),
      files: [{ src: "0", dest: path.join(otherRoot, "Course", "file.pdf"), sha256: "a".repeat(64) }],
      entries: {},
    })
  );
  assertSanitized(
    () => assertPendingJournalBaseDirMatches(manifestPath, secretRoot),
    "BASE_DIR_MISMATCH",
    "base_dir_mismatch"
  );

  // 5. MCP fetch_items surfaces sanitized payload with no local paths
  const mcp = createMcpHandler({
    handlers: {
      fetchItems: async () => {
        assertPendingJournalBaseDirMatches(manifestPath, secretRoot);
      },
    },
  });
  const resp = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "fetch_items",
      arguments: {
        resolved_items: [{ item_id: "md:501:111111111111" }],
      },
    },
  });
  assert.equal(resp.result.isError, true);
  const text = resp.result.content[0].text;
  const parsed = JSON.parse(text);
  assert.equal(parsed.error.code, "BASE_DIR_MISMATCH");
  assert.equal(parsed.error.reason, "base_dir_mismatch");
  assert.equal(parsed.error.pending_exists, true);
  assert.equal(text.includes("PRIVATE-R4"), false);
  assert.equal(text.includes("OTHER-R4"), false);
  assert.equal(text.includes("manifest.json"), false);
});

// ---------------------------------------------------------------------------
// P2R4-F4 (Medium): saveLedger validates helper output entries before committing
// ---------------------------------------------------------------------------
test("P2R4-F4: saveLedger rejects malformed or incomplete helper output before mutating ledger state", (t) => {
  const dir = makeTmpDir(t);
  const makeStubPy = (name, outputObj) =>
    makeExecutable(
      path.join(dir, name),
      `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(outputObj))});\n`
    );

  const itemId = "md:501:111111111111";
  const cases = [
    ["empty.js", {}],
    ["null-entry.js", { [itemId]: null }],
    ["bad-artifacts.js", { [itemId]: { artifacts: "bad" } }],
    ["missing-artifacts.js", { [itemId]: { item_id: itemId } }],
    ["wrong-count.js", { [itemId]: { item_id: itemId, artifacts: [] } }],
  ];

  for (const [name, payload] of cases) {
    const manifestPath = path.join(dir, `${name}.manifest.json`);
    const ledger = loadLedger(manifestPath);
    recordFetchedItem(ledger, {
      item_id: itemId,
      source: "moodle",
      course_code: "501",
      course_name: "Course",
      title: "Doc",
      resolved_type: "single_file",
      artifacts: [{ name: "a.pdf", path: "/tmp/a.pdf", sha256: "abc", size: 10, mime: "application/pdf" }],
    });
    const fakePy = makeStubPy(name, payload);
    assert.throws(
      () => saveLedger(ledger, {}, { pythonBin: fakePy }),
      (err) => err.code === "LEDGER_COMMIT_ERROR" && err.details?.reason === "malformed_helper_output",
      `expected ${name} to fail with malformed_helper_output`
    );
    assert.equal(ledger.exists, false, `${name} must not set ledger.exists=true`);
    assert.equal(ledger.pending.size, 1, `${name} must not clear ledger.pending`);
    assert.equal(ledger.previous.size, 1, `${name} must not clear ledger.previous`);
  }

  // Empty {} is allowed when submitted pending delta is empty (e.g. replay no-op)
  const emptyManifest = path.join(dir, "empty-delta.manifest.json");
  const emptyLedger = loadLedger(emptyManifest);
  const noopPy = makeStubPy("noop.js", {});
  assert.doesNotThrow(() => saveLedger(emptyLedger, {}, { pythonBin: noopPy }));
  assert.equal(emptyLedger.exists, true);
});

// ---------------------------------------------------------------------------
// P2R4-F5 (Medium): Secret Service mixed username-less & duplicate entries
// ---------------------------------------------------------------------------
test("P2R4-F5: Secret Service detects mixed username-less and duplicate identical entries without item headers", () => {
  // 1. Mixed: 1 with username + 1 with only service/application (no [/org/...] headers on stderr)
  const mixedOps = [];
  const mixedSpawn = (_bin, args) => {
    mixedOps.push(args[0]);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "SECRET_MUST_BE_DISCARDED\n",
        stderr:
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n" +
          "attribute.username = alice\n" +
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n",
      };
    }
    if (args[0] === "clear") return { status: 0, stdout: "", stderr: "" };
    throw new Error(`unexpected op: ${args[0]}`);
  };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
  const mixedStatus = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }).webclass;
  assert.equal(mixedStatus.configured, false);
  assert.equal(mixedStatus.invalid, true);
  assert.equal(mixedStatus.ambiguous, true);
  assert.throws(
    () => saveCredentials("webclass", "alice", "pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }),
    { code: "CREDENTIAL_STORE_FAILED" }
  );
  assert.equal(mixedOps.includes("store"), false);
  assert.deepEqual(
    deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }),
    { source: "webclass", deleted: true, backend: "secret_service" }
  );
  assert.equal(mixedOps.includes("clear"), true);

  // 2. Duplicate identical username ("alice" twice, no [/org/...] headers on stderr)
  const dupOps = [];
  const dupSpawn = (_bin, args) => {
    dupOps.push(args[0]);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "SECRET_MUST_BE_DISCARDED\n",
        stderr:
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n" +
          "attribute.username = alice\n" +
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n" +
          "attribute.username = alice\n",
      };
    }
    if (args[0] === "clear") return { status: 0, stdout: "", stderr: "" };
    throw new Error(`unexpected op: ${args[0]}`);
  };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dupSpawn }),
    { code: "CREDENTIAL_AMBIGUOUS" }
  );
  const dupStatus = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dupSpawn }).webclass;
  assert.equal(dupStatus.configured, false);
  assert.equal(dupStatus.ambiguous, true);
  assert.throws(
    () => saveCredentials("webclass", "alice", "pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dupSpawn }),
    { code: "CREDENTIAL_AMBIGUOUS" }
  );
  assert.equal(dupOps.includes("store"), false);
  assert.deepEqual(
    deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: dupSpawn }),
    { source: "webclass", deleted: true, backend: "secret_service" }
  );
  assert.equal(dupOps.includes("clear"), true);

  // 3. Single valid entry succeeds normally and discards stdout
  const validSpawn = (_bin, args) => {
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "SECRET_SEARCH_STDOUT\n",
        stderr:
          "attribute.application = university-fetch\n" +
          "attribute.service = university-fetch:webclass\n" +
          "attribute.username = alice\n",
      };
    }
    if (args[0] === "lookup") {
      return { status: 0, stdout: "real-password", stderr: "" };
    }
    throw new Error(`unexpected op: ${args[0]}`);
  };
  assert.deepEqual(
    loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: validSpawn }),
    { username: "alice", password: "real-password" }
  );
});

// ---------------------------------------------------------------------------
// P2R4-F6 (Medium): Chromium launch failures sanitize paths and avoid uncaught errors
// ---------------------------------------------------------------------------
test("P2R4-F6: Chromium launch failures are caught, sanitized, and omit executable and profile paths", async (t) => {
  const dir = makeTmpDir(t);
  const privateProfile = path.join(dir, "PRIVATE-PROFILE-R4");
  const missingExe = path.join(dir, "PRIVATE-CHROME-MISSING");
  fs.mkdirSync(privateProfile, { recursive: true });

  t.mock.method(chromium, "executablePath", () => missingExe);

  await assert.rejects(
    () => spawnDedicatedChromium({ profileDir: privateProfile, port: 19999, env: {} }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "BROWSER_LAUNCH_ERROR" &&
        err.details?.reason === "binary_not_found" &&
        !("profile_dir" in (err.details || {})) &&
        !json.includes("PRIVATE-CHROME-MISSING") &&
        !json.includes("PRIVATE-PROFILE-R4")
      );
    }
  );

  // Pipe transport failure is sanitized and omits profile_dir and raw message
  t.mock.method(chromium, "launchPersistentContext", async () => {
    const e = new Error(`launch failed for ${privateProfile} with ${missingExe}`);
    e.code = "ENOENT";
    throw e;
  });
  await assert.rejects(
    () =>
      DedicatedBrowser.launch({
        profileDir: privateProfile,
        transport: "pipe",
        env: {},
        runtimeConfig: {},
      }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "BROWSER_CONNECTION_ERROR" &&
        err.details?.reason === "binary_not_found" &&
        !("profile_dir" in (err.details || {})) &&
        !json.includes("PRIVATE-PROFILE-R4") &&
        !json.includes("PRIVATE-CHROME-MISSING")
      );
    }
  );
});

// ---------------------------------------------------------------------------
// P2R4-F7 (Medium): Credential subprocess timeouts send SIGKILL and bound runtime
// ---------------------------------------------------------------------------
test("P2R4-F7: credential subprocess timeout uses SIGKILL and bounds children ignoring SIGTERM", (t) => {
  const dir = makeTmpDir(t);
  const sleeper = makeExecutable(
    path.join(dir, "ignore-sigterm.js"),
    `#!${process.execPath}\n` +
      `process.on("SIGTERM", () => {});\n` +
      `setTimeout(() => console.log("late-secret"), 800);\n`
  );

  // Real Node child ignoring SIGTERM finishes well before 800ms sleep
  const start = Date.now();
  assert.throws(
    () =>
      loadCredentialsFromCommand("webclass", {
        env: {},
        runtimeConfig: {
          auth: {
            backend: "command",
            credentials: { webclass: { username: "u1", command: [sleeper] } },
          },
        },
        timeoutMs: 150,
      }),
    (err) => err.code === "CREDENTIAL_FETCH_FAILED" && err.details?.reason === "timeout"
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 550, `expected timeout < 550ms, got ${elapsed}ms`);

  // Verify runSecretTool and loadCredentialsFromOciVault pass killSignal: SIGKILL (non-Windows)
  const expectedSignal = process.platform === "win32" ? "SIGTERM" : "SIGKILL";
  let secretToolSignal = null;
  getAuthStatus({
    backend: "secret_service",
    env: {},
    runtimeConfig: {},
    spawn: (_bin, _args, opts) => {
      secretToolSignal = opts.killSignal;
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(secretToolSignal, expectedSignal);

  let ociSignal = null;
  loadCredentialsFromOciVault("webclass", {
    env: {},
    runtimeConfig: {
      auth: {
        backend: "oci_vault",
        credentials: { webclass: { username: "u1", secret_ocid: "ocid1.test" } },
      },
    },
    exec: (_bin, _args, opts) => {
      ociSignal = opts.killSignal;
      return "ok-pw";
    },
  });
  assert.equal(ociSignal, expectedSignal);
});

// ---------------------------------------------------------------------------
// P2R4-F8 (Low): Synchronous VPN Keychain spawn failures & control-char account validation
// ---------------------------------------------------------------------------
test("P2R4-F8: readVpnCredentials sanitizes synchronous spawn errors and rejects control-char accounts", async () => {
  const secretArg = "PRIVATE_ACCOUNT_ARG_R4";
  await assert.rejects(
    () =>
      readVpnCredentials({
        platform: "darwin",
        env: {},
        service: secretArg,
        exec: () => {
          throw new TypeError(`The argument '${secretArg}' must be a string without null bytes`);
        },
      }),
    (err) => !err.message.includes(secretArg) && !err.message.includes("null bytes")
  );

  // Hex-encoded account containing NUL byte is rejected before second security invocation
  let calls = 0;
  const nulHexSpawn = () => {
    calls++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      const hex = Buffer.from("alice\x00evil", "utf8").toString("hex");
      child.stdout.emit("data", Buffer.from(`    "acct"<blob>=0x${hex}\n`));
      child.emit("close", 0);
    });
    return child;
  };
  await assert.rejects(
    () => readVpnCredentials({ platform: "darwin", env: {}, exec: nulHexSpawn }),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details?.reason === "keychain_invalid_account" &&
      !JSON.stringify(err.toJSON()).includes("alice")
  );
  assert.equal(calls, 1);
});

// ---------------------------------------------------------------------------
// P2R4-F9 (Low): High-level operations thread pythonBin into DedicatedBrowser.launch
// ---------------------------------------------------------------------------
test("P2R4-F9: high-level operations thread pythonBin into DedicatedBrowser.launch and page.config", async (t) => {
  const dir = makeTmpDir(t);
  const overridePy = "/override/python-r4";
  const seen = [];
  const fakeBrowser = {
    guard: { audit: { total_requests: 0, blocked_requests: [] } },
    config: { env: {}, runtimeConfig: {}, pythonBin: overridePy },
    request: {},
    withPage: async () => {
      throw new Error("STOP_AFTER_LAUNCH");
    },
    hoppiiSessionId: async () => null,
    close: async () => {},
  };

  t.mock.method(DedicatedBrowser, "launch", async (opts) => {
    seen.push(opts?.pythonBin);
    return fakeBrowser;
  });

  const noopVpn = async (fn) => fn();
  noopVpn.preflight = async () => {};
  const common = {
    profileDir: path.join(dir, "profile"),
    manifestPath: path.join(dir, "manifest.json"),
    courseMapPath: path.join(dir, "map.json"),
    env: { UNIVERSITY_FETCH_CONFIG_DIR: dir },
    runtimeConfig: {},
    vpnFallback: noopVpn,
    pythonBin: overridePy,
  };
  fs.writeFileSync(common.courseMapPath, JSON.stringify({ version: 1, base_dir: dir, courses: [] }));

  await getCourseUpdates({ ...common, source: "webclass" }).catch(() => {});
  await resolveItems({ ...common, source: "webclass", course: "C100", all: true }).catch(() => {});
  await fetchItems({
    ...common,
    resolvedItems: [
      buildResolvedItem({
        item_id: "wc:C100:111111111111",
        source: "webclass",
        course_code: "C100",
        course_name: "Course",
        title: "Doc",
        resolved_type: "single_file",
        artifacts: [{ name: "a.pdf", url: "https://lms2025.hosei.ac.jp/a.pdf" }],
      }),
    ],
    destRoot: dir,
  }).catch(() => {});
  await getDueItems({ ...common, source: "webclass" }).catch(() => {});
  await listCourses({ ...common, source: "webclass" }).catch(() => {});
  await listItems({ ...common, source: "webclass", course: "C100" }).catch(() => {});
  await listHoppiiItems({ ...common, source: "messages", cacheDir: path.join(dir, "hc1") }).catch(() => {});
  await getHoppiiItem({ ...common, item_id: "hoppii:msg:1", cacheDir: path.join(dir, "hc2") }).catch(() => {});

  // Wait: fetchItems won't call launch for unmapped course, so test mapped course for fetchItems
  fs.writeFileSync(
    common.courseMapPath,
    JSON.stringify({ version: 1, base_dir: dir, courses: [{ folder: "C100", keys: ["webclass:C100"] }] })
  );
  await fetchItems({
    ...common,
    resolvedItems: [
      buildResolvedItem({
        item_id: "wc:C100:111111111111",
        source: "webclass",
        course_code: "C100",
        course_name: "Course",
        title: "Doc",
        resolved_type: "single_file",
        artifacts: [{ name: "a.pdf", url: "https://lms2025.hosei.ac.jp/a.pdf" }],
      }),
    ],
    destRoot: dir,
  }).catch(() => {});

  // Verify syllabus & timetable forward pythonBin to listCourses
  const timetablePath = path.join(dir, "timetable.json");
  fs.writeFileSync(timetablePath, JSON.stringify({ year: 2026, term: "fall", classes: [] }));
  const rosterCalls = [];
  const fakeListCourses = async (opts) => {
    rosterCalls.push(opts?.pythonBin);
    return { courses: [], warnings: [] };
  };
  await getSyllabusInfo({
    course: "all",
    year: 2026,
    term: "fall",
    cacheDir: path.join(dir, "sc1"),
    timetablePath,
    env: common.env,
    runtimeConfig: {},
    listCourses: fakeListCourses,
    pythonBin: overridePy,
  }).catch(() => {});
  await getTimetable({
    date: "2026-10-15",
    cacheDir: path.join(dir, "sc2"),
    timetablePath,
    env: common.env,
    runtimeConfig: {},
    listCourses: fakeListCourses,
    pythonBin: overridePy,
  }).catch(() => {});

  assert.ok(seen.length >= 6, `expected >= 6 browser launch calls, got ${seen.length}`);
  assert.ok(seen.every((val) => val === overridePy), `expected every launch call to receive pythonBin=${overridePy}, got ${JSON.stringify(seen)}`);
  assert.deepEqual(rosterCalls, [overridePy, overridePy]);

  // Verify OCI Vault config reads threaded pythonBin from opConfig
  const ociCfg = resolveOciVaultSourceConfig("webclass", {
    env: {},
    runtimeConfig: {
      auth: { backend: "oci_vault", credentials: { webclass: { username: "u1", secret_ocid: "ocid1.test" } } },
    },
    pythonBin: overridePy,
  });
  assert.equal(ociCfg.pythonBin, overridePy);

  // MCP still rejects pythonBin
  const mcp = createMcpHandler();
  const mcpRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "resolve_items", arguments: { source: "webclass", course: "C100", all: true, pythonBin: overridePy } },
  });
  assert.equal(mcpRes.result.isError, true);
});

// ---------------------------------------------------------------------------
// P2R4-F10 (Low): Unexpected Secret Service execution failures report available: false
// ---------------------------------------------------------------------------
test("P2R4-F10: unexpected secret-tool spawn error reports available: false with reason execution_failed", () => {
  const emfileSpawn = () => ({
    status: null,
    stdout: "",
    stderr: "",
    error: Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" }),
  });

  const status = getAuthStatus({
    backend: "secret_service",
    env: {},
    runtimeConfig: {},
    spawn: emfileSpawn,
  }).webclass;
  assert.equal(status.available, false);
  assert.equal(status.configured, false);
  assert.equal(status.reason, "execution_failed");

  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: emfileSpawn }),
    (err) => err.code === "CREDENTIAL_BACKEND_UNAVAILABLE" && err.details?.reason === "execution_failed"
  );
});
