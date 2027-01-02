// Feature-based test suite: phase2-round1.test.mjs + phase2-round2.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { LEGACY_VPN_KEYCHAIN_SERVICE, DEFAULT_VPN_KEYCHAIN_SERVICE, buildPythonSubprocessEnv, createMoodleVpnFallback, loadRuntimeConfig, resolveCommandAuthSourceConfig, resolveOciVaultSourceConfig, readVpnCredentials, saveLedger, loadLedger, recordFetchedItem, inspectZipBuffer } from "../src/index.mjs";
import { buildSecretServiceEnv, deleteCredentials, getAuthStatus, loadCredentials, loadCredentialsFromCommand, loadCredentialsFromOciVault, saveCredentials, formatSessionRequiredGuidance } from "../src/core/keychain.mjs";
import { commitCourseSnapshot } from "../src/core/course-snapshots.mjs";
import { extractZipSafely, fetchItems } from "../src/layers/fetch.mjs";
import { fetchItems as fetchItemsViaLookup } from "../src/layers/lookup.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { checkMoodleLoggedIn } from "../src/sources/moodle.mjs";
import { enterHoppiiPortal } from "../src/sources/webclass.mjs";
import { resolveCommandAuthSourceConfig as resolveCommandAuthSourceConfig$2, resolveLegacyVpnCertPinPath, resolveOciVaultSourceConfig as resolveOciVaultSourceConfig$2, resolvePrimaryVpnCertPinPath } from "../src/core/runtime-config.mjs";
import { createMoodleVpnFallback as createMoodleVpnFallback$2, readVpnCredentials as readVpnCredentials$2, resolveTrustedCert } from "../src/core/vpn.mjs";
import { loadLedger as loadLedger$2, recordFetchedItem as recordFetchedItem$2, saveLedger as saveLedger$2 } from "../src/core/ledger.mjs";
import { inspectZipBuffer as inspectZipBuffer$2, verifyDownloadedBuffer } from "../src/core/verify.mjs";
import { readWebClassSubpage, resolveMoodleItem, resolveWebClassItem } from "../src/layers/resolve.mjs";
import { buildResolvedItem } from "../src/core/schema.mjs";

/* === former phase2-round1.test.mjs === */
{
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");

function makeTmpDir(t, prefix = "uf-p2r1-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, { env = {}, input } = {}) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: { ...process.env, ...env },
    input,
    encoding: "utf8",
  });
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    json: res.stdout?.trim() ? JSON.parse(res.stdout) : null,
  };
}

function makeFakePythonRecorder(t, dir, markerFile) {
  const pyPath = path.join(dir, "python3");
  const script = [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    `fs.appendFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ argv: process.argv.slice(2), envKeys: Object.keys(process.env).sort() }) + "\\n");`,
    'process.exit(17);',
  ].join("\n");
  fs.writeFileSync(pyPath, script, { mode: 0o755 });
  return pyPath;
}

function makeMinimalZipBuffer(t, dir) {
  const zipPath = path.join(dir, "sample.zip");
  execFileSync("python3", [
    "-c",
    "import sys, zipfile; zf = zipfile.ZipFile(sys.argv[1], 'w'); zf.writestr('hello.txt', 'ok'); zf.close()",
    zipPath,
  ]);
  return { zipPath, buffer: fs.readFileSync(zipPath) };
}

test("P2R1-F1: secret-tool search discards stdout and parses metadata strictly from stderr", () => {
  const spawn = (_bin, args) => {
    if (args[0] === "search") {
      return {
        status: 0,
        // Real secret-tool writes secrets to stdout and metadata to stderr.
        stdout: "real-secret-line\nattribute.username = LEAKED_MARKER\n",
        stderr:
          "[/org/freedesktop/secrets/collection/login/42]\nlabel = university-fetch (webclass)\nattribute.service = university-fetch:webclass\nattribute.application = university-fetch\nattribute.username = real_user\n",
      };
    }
    if (args[0] === "lookup") {
      assert.deepEqual(args, [
        "lookup",
        "--",
        "service",
        "university-fetch:webclass",
        "application",
        "university-fetch",
        "username",
        "real_user",
      ]);
      return {
        status: 0,
        stdout: "real-secret-line",
        stderr: "",
      };
    }
    throw new Error(`unexpected args: ${args.join(" ")}`);
  };

  const creds = loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn });
  assert.deepEqual(creds, { username: "real_user", password: "real-secret-line" });

  const status = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn });
  assert.equal(status.webclass.username, "real_user");
  assert.doesNotMatch(JSON.stringify(status), /LEAKED_MARKER|real-secret-line/);

  // Stdout-only metadata must NOT be trusted as a stored username.
  const stdoutOnlySpawn = () => ({
    status: 0,
    stdout: "line1\nattribute.username = LEAKED_MARKER\n",
    stderr: "",
  });
  assert.equal(
    loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: stdoutOnlySpawn }),
    null
  );
  assert.deepEqual(
    getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: stdoutOnlySpawn }).webclass,
    { configured: false, username: null, backend: "secret_service", available: true }
  );
});

test("P2R1-F2: saveCredentials validates inputs, uses --, stores before clearing obsolete entries, and CLI rejects bare/empty --username", (t) => {
  const dir = makeTmpDir(t);
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: dir, HOME: dir };

  // Validation rejects bad source, option-like username, control chars, and multiline/NUL password before spawning
  let spawned = false;
  const failSpawn = () => {
    spawned = true;
    throw new Error("should not spawn");
  };
  assert.throws(() => saveCredentials("site", "user", "pw", { backend: "secret_service", spawn: failSpawn }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => saveCredentials("webclass", "--help", "pw", { backend: "secret_service", spawn: failSpawn }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => saveCredentials("webclass", "  -u", "pw", { backend: "secret_service", spawn: failSpawn }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => saveCredentials("webclass", "bad\nuser", "pw", { backend: "secret_service", spawn: failSpawn }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => saveCredentials("webclass", "user", "bad\0pw", { backend: "secret_service", spawn: failSpawn }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => saveCredentials("webclass", "user", "line1\nline2", { backend: "secret_service", spawn: failSpawn }), { code: "INVALID_ARGUMENT" });
  assert.equal(spawned, false);

  // If store fails, clear MUST NOT be called (existing credential preserved)
  const failingOps = [];
  const storeFailsSpawn = (_bin, args) => {
    failingOps.push(args);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n",
      };
    }
    if (args[0] === "store") {
      return { status: 1, stdout: "", stderr: "write failed" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () => saveCredentials("moodle", "new_user", "new_pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: storeFailsSpawn }),
    { code: "CREDENTIAL_STORE_FAILED" }
  );
  assert.deepEqual(failingOps.map((a) => a[0]), ["search", "store"]);

  // On success, stores FIRST with --, then clears ONLY obsolete usernames with --
  const ops = [];
  const okSpawn = (_bin, args, opts) => {
    ops.push({ args, opts });
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr:
          "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n" +
          "[/org/freedesktop/secrets/collection/login/2]\nattribute.username = new_user\n",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  saveCredentials("moodle", "new_user", "new_pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: okSpawn });
  assert.deepEqual(ops.map((o) => o.args[0]), ["search", "store", "clear"]);
  assert.deepEqual(ops[0].args, ["search", "--all", "--", "service", "university-fetch:moodle", "application", "university-fetch"]);
  assert.deepEqual(ops[1].args, [
    "store",
    "--label=university-fetch (moodle)",
    "--",
    "service",
    "university-fetch:moodle",
    "application",
    "university-fetch",
    "source",
    "moodle",
    "username",
    "new_user",
  ]);
  assert.equal(ops[1].opts.input, "new_pw");
  assert.deepEqual(ops[2].args, [
    "clear",
    "--",
    "service",
    "university-fetch:moodle",
    "application",
    "university-fetch",
    "username",
    "old_user",
  ]);

  // Clear failure after store propagates cleanly
  const clearFailsSpawn = (_bin, args) => {
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n",
      };
    }
    if (args[0] === "clear") return { status: 2, stdout: "", stderr: "unexpected clear failure" };
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () => saveCredentials("moodle", "new_user", "new_pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: clearFailsSpawn }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );

  // CLI rejects bare --username and empty --username=
  for (const args of [
    ["auth-set", "--source", "webclass", "--username", "--backend", "secret_service"],
    ["auth-set", "--source", "webclass", "--username=", "--backend", "secret_service"],
    ["auth-set", "--source", "webclass", "--username", "-bad", "--backend", "secret_service"],
  ]) {
    const res = runCli(args, { env, input: "dummy-pw\n" });
    assert.equal(res.status, 1);
    assert.equal(res.json.error.code, "INVALID_ARGUMENT");
  }
});

test("P2R1-F3: auth-clear requires explicit non-empty --source", (t) => {
  const dir = makeTmpDir(t);
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: dir, HOME: dir };

  for (const args of [
    ["auth-clear", "--backend", "keychain"],
    ["auth-clear", "--source=", "--backend", "keychain"],
    ["auth-clear", "--source", "--backend", "keychain"],
    ["auth-clear", "--source", "   ", "--backend", "keychain"],
  ]) {
    const res = runCli(args, { env });
    assert.equal(res.status, 1);
    assert.equal(res.json.error.code, "INVALID_ARGUMENT");
  }
});

test("P2R1-F4: multiple distinct secret-service usernames report ambiguous instead of mixing entries", () => {
  const multiSpawn = (_bin, args) => {
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr:
          "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = alice\n" +
          "[/org/freedesktop/secrets/collection/login/2]\nattribute.username = bob\n",
      };
    }
    throw new Error("lookup must not run when ambiguous");
  };

  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: multiSpawn }),
    (err) => err.code === "CREDENTIAL_AMBIGUOUS" && !JSON.stringify(err.toJSON()).includes("alice") && !JSON.stringify(err.toJSON()).includes("bob")
  );
  assert.deepEqual(
    getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: multiSpawn }).webclass,
    { configured: false, username: null, backend: "secret_service", available: true, ambiguous: true }
  );
});

test("P2R1-F5: D-Bus and permission errors are classified as CREDENTIAL_BACKEND_UNAVAILABLE, not absence", () => {
  for (const stderr of [
    "Could not connect: No such file or directory",
    "Permission denied",
    "org.freedesktop.DBus.Error.AccessDenied: NotAuthorized",
    "random daemon error",
  ]) {
    const searchErrSpawn = () => ({ status: 1, stdout: "", stderr });
    assert.throws(
      () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: searchErrSpawn }),
      { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
    );
    assert.deepEqual(
      getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: searchErrSpawn }).webclass,
      { configured: false, username: null, backend: "secret_service", available: false, reason: "service_unavailable" }
    );
    assert.throws(
      () => deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: searchErrSpawn }),
      { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
    );
  }

  // Non-zero search even with empty stderr is an error, not absence
  const silentSearchFail = () => ({ status: 2, stdout: "", stderr: "" });
  assert.throws(
    () => loadCredentials("moodle", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: silentSearchFail }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );

  // lookup exit 1 with empty stderr IS verified absence; non-empty stderr is backend error
  const lookupMissing = (_bin, args) =>
    args[0] === "search"
      ? { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" }
      : { status: 1, stdout: "", stderr: "" };
  assert.equal(loadCredentials("moodle", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: lookupMissing }), null);

  const lookupErr = (_bin, args) =>
    args[0] === "search"
      ? { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" }
      : { status: 1, stdout: "", stderr: "Could not connect: No such file or directory" };
  assert.throws(
    () => loadCredentials("moodle", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: lookupErr }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );
});

test("P2R1-F6: secret-tool subprocesses apply bounded timeout/maxBuffer and classify timeouts", () => {
  const seenOpts = [];
  const timeoutSpawn = (_bin, _args, opts) => {
    seenOpts.push(opts);
    return {
      status: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      error: Object.assign(new Error("timed out secret-leak"), { code: "ETIMEDOUT", killed: true }),
    };
  };

  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: timeoutSpawn, timeoutMs: 1234 }),
    (err) =>
      err.code === "CREDENTIAL_BACKEND_UNAVAILABLE" &&
      err.details.reason === "timeout" &&
      !JSON.stringify(err.toJSON()).includes("secret-leak")
  );
  assert.equal(seenOpts[0].timeout, 1234);
  assert.equal(seenOpts[0].maxBuffer, 256 * 1024);

  const status = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: timeoutSpawn });
  assert.deepEqual(status.webclass, {
    configured: false,
    username: null,
    backend: "secret_service",
    available: false,
    reason: "timeout",
  });
});

test("P2R1-F7: buildSecretServiceEnv forwards only allowlisted vars across all secret_service operations", () => {
  const noisyEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/alice",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    XDG_RUNTIME_DIR: "/run/user/1000",
    LANG: "en_US.UTF-8",
    SECRET_TOKEN: "must-not-forward",
    AWS_SECRET_ACCESS_KEY: "must-not-forward",
  };
  const filtered = buildSecretServiceEnv(noisyEnv);
  assert.deepEqual(filtered, {
    PATH: "/usr/bin:/bin",
    HOME: "/home/alice",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    XDG_RUNTIME_DIR: "/run/user/1000",
    LANG: "en_US.UTF-8",
  });

  const envs = [];
  const spawn = (_bin, args, opts) => {
    envs.push(opts.env);
    if (args[0] === "search") {
      return { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" };
    }
    if (args[0] === "lookup") return { status: 0, stdout: "pw", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };

  loadCredentials("webclass", { backend: "secret_service", env: noisyEnv, runtimeConfig: {}, spawn });
  saveCredentials("webclass", "u1", "pw", { backend: "secret_service", env: noisyEnv, runtimeConfig: {}, spawn });
  deleteCredentials("webclass", { backend: "secret_service", env: noisyEnv, runtimeConfig: {}, spawn });
  getAuthStatus({ backend: "secret_service", env: noisyEnv, runtimeConfig: {}, spawn });

  assert.ok(envs.length >= 6);
  for (const e of envs) {
    assert.deepEqual(e, filtered);
  }
});

test("P2R1-F8: cross-file user auth.command overrides template per-source command while preserving same-file overrides", (t) => {
  const dir = makeTmpDir(t);
  const templatePath = path.join(dir, "config", "runtime.json");
  fs.mkdirSync(path.dirname(templatePath), { recursive: true });
  const srcRoot = path.join(dir, "src", "core");
  fs.mkdirSync(srcRoot, { recursive: true });

  // Copy real runtime-config.mjs, schema.mjs, redact.mjs & path-guard.mjs into temp workspace to exercise real cross-file template merge
  fs.copyFileSync(path.join(REPO_ROOT, "src/core/runtime-config.mjs"), path.join(srcRoot, "runtime-config.mjs"));
  fs.copyFileSync(path.join(REPO_ROOT, "src/core/schema.mjs"), path.join(srcRoot, "schema.mjs"));
  fs.copyFileSync(path.join(REPO_ROOT, "src/core/redact.mjs"), path.join(srcRoot, "redact.mjs"));
  fs.copyFileSync(path.join(REPO_ROOT, "src/core/redact-uri.mjs"), path.join(srcRoot, "redact-uri.mjs"));
  fs.copyFileSync(path.join(REPO_ROOT, "src/core/path-guard.mjs"), path.join(srcRoot, "path-guard.mjs"));
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(dir, "node_modules"));
  fs.writeFileSync(
    templatePath,
    JSON.stringify({
      auth: {
        backend: "command",
        credentials: {
          webclass: { username: "tpl-wc", command: ["tpl-cmd", "wc"] },
          moodle: { username: "tpl-md", command: ["tpl-cmd", "md"] },
        },
      },
    })
  );

  const userConfigDir = path.join(dir, "user-cfg");
  fs.mkdirSync(userConfigDir, { recursive: true });
  fs.writeFileSync(
    path.join(userConfigDir, "runtime.json"),
    JSON.stringify({
      auth: {
        command: ["user-global-cmd"],
        credentials: {
          moodle: { command: ["user-moodle-cmd"] },
        },
      },
    })
  );

  const modUrl = new URL(`file://${path.join(srcRoot, "runtime-config.mjs")}`).href;
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { loadRuntimeConfig, resolveCommandAuthSourceConfig } from ${JSON.stringify(modUrl)};
       const env = { UNIVERSITY_FETCH_CONFIG_DIR: ${JSON.stringify(userConfigDir)} };
       const cfg = loadRuntimeConfig({ env }).data;
       console.log(JSON.stringify({
         wc: resolveCommandAuthSourceConfig("webclass", { env, runtimeConfig: cfg }),
         md: resolveCommandAuthSourceConfig("moodle", { env, runtimeConfig: cfg }),
       }));`,
    ],
    { encoding: "utf8" }
  );
  const parsed = JSON.parse(out);
  assert.deepEqual(parsed.wc.command, ["user-global-cmd"]);
  assert.deepEqual(parsed.md.command, ["user-moodle-cmd"]);
});

test("P2R1-F9: NODE_DEBUG enabling child_process blocks credential subprocesses across backends", () => {
  const runtimeCmd = {
    auth: { backend: "command", command: ["op", "read", "x"], credentials: { webclass: { username: "u1" } } },
  };
  const runtimeOci = {
    auth: { backend: "oci_vault", credentials: { moodle: { username: "u1", secret_ocid: "ocid1.secret.example" } } },
  };
  for (const debugVal of ["child_process", "*", "fs,child_proc*"]) {
    const env = { NODE_DEBUG: debugVal, HOME: "/home/alice", PATH: "/usr/bin" };
    const fail = () => {
      throw new Error("subprocess must never run when NODE_DEBUG enables child_process");
    };
    assert.throws(
      () => loadCredentials("webclass", { backend: "secret_service", env, runtimeConfig: {}, spawn: fail }),
      { code: "INSECURE_DEBUG_ENV" }
    );
    assert.throws(
      () => saveCredentials("webclass", "u1", "pw", { backend: "secret_service", env, runtimeConfig: {}, spawn: fail }),
      { code: "INSECURE_DEBUG_ENV" }
    );
    assert.throws(
      () => deleteCredentials("webclass", { backend: "secret_service", env, runtimeConfig: {}, spawn: fail }),
      { code: "INSECURE_DEBUG_ENV" }
    );
    assert.throws(
      () => getAuthStatus({ backend: "secret_service", env, runtimeConfig: {}, spawn: fail }),
      { code: "INSECURE_DEBUG_ENV" }
    );
    assert.throws(
      () => loadCredentials("webclass", { backend: "keychain", env, runtimeConfig: {}, exec: fail }),
      { code: "INSECURE_DEBUG_ENV" }
    );
    assert.throws(
      () => loadCredentialsFromCommand("webclass", { env, runtimeConfig: runtimeCmd, exec: fail }),
      { code: "INSECURE_DEBUG_ENV" }
    );
    assert.throws(
      () => loadCredentialsFromOciVault("moodle", { env, runtimeConfig: runtimeOci, exec: fail }),
      { code: "INSECURE_DEBUG_ENV" }
    );
  }
});

test("P2R1-F10: OCI helper stderr is mapped strictly via allowlisted codes to fixed messages", () => {
  const runtimeConfig = {
    auth: { backend: "oci_vault", credentials: { moodle: { username: "u1", secret_ocid: "ocid1.secret.example" } } },
  };
  assert.throws(
    () =>
      loadCredentialsFromOciVault("moodle", {
        env: {},
        runtimeConfig,
        exec: () => {
          const e = new Error("fail");
          e.stderr = JSON.stringify({ code: "MY_STATUS", message: "MARKER" });
          throw e;
        },
      }),
    (err) =>
      err.code === "CREDENTIAL_FETCH_FAILED" &&
      !JSON.stringify(err.toJSON()).includes("MY_STATUS") &&
      !JSON.stringify(err.toJSON()).includes("MARKER")
  );
  assert.throws(
    () =>
      loadCredentialsFromOciVault("moodle", {
        env: {},
        runtimeConfig,
        exec: () => {
          const e = new Error("fail");
          e.stderr = JSON.stringify({ code: "CREDENTIAL_NOT_CONFIGURED", message: "SENSITIVE_MARKER" });
          throw e;
        },
      }),
    (err) =>
      err.code === "CREDENTIAL_NOT_CONFIGURED" &&
      !JSON.stringify(err.toJSON()).includes("SENSITIVE_MARKER")
  );
});

test("P2R1-F11: pythonBin is accepted for compatibility but Node snapshot/ledger commits do not invoke it while MCP still rejects it", async (t) => {
  const dir = makeTmpDir(t);
  const marker = path.join(dir, "py-calls.jsonl");
  const fakePy = makeFakePythonRecorder(t, dir, marker);
  const snapshotDir = path.join(dir, "snapshots");

  // getCourseUpdates commits the snapshot in pure Node and never invokes pythonBin.
  const updates = await getCourseUpdates(
    {
      source: "webclass",
      manifestPath: path.join(dir, "manifest.json"),
      snapshotDir,
      courseMapPath: path.join(dir, "missing-map.json"),
      env: { UNIVERSITY_FETCH_CONFIG_DIR: dir, PATH: process.env.PATH || "/usr/bin:/bin" },
      runtimeConfig: {},
      pythonBin: fakePy,
    },
    {
      mappings: {},
      readers: {
        webclass: {
          roster: async () => ({
            courses: [{ course_code: "C100", course_name: "Sample Course", course_url: "https://lms2025.hosei.ac.jp/webclass/course.php/C100/" }],
            warnings: [],
          }),
          list: async () => ({
            items: [{ item_id: "wc:C100:abc123def456", title: "Week 1", url: "https://lms2025.hosei.ac.jp/item/1", kind_hint: "file" }],
            warnings: [],
          }),
        },
      },
    }
  );
  assert.equal(updates.ok, true, JSON.stringify(updates));
  assert.equal(updates.coverage[0].status, "baseline_created");
  assert.equal(fs.existsSync(marker), false, "pythonBin must not be invoked by getCourseUpdates");
  const snapshotFiles = fs.readdirSync(snapshotDir).filter((name) => name.endsWith(".json"));
  assert.equal(snapshotFiles.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(snapshotDir, snapshotFiles[0]), "utf8")).revision, 1);

  // lookup.fetchItems accepts pythonBin and MCP still rejects pythonBin across tools
  const coursesDir = path.join(dir, "courses");
  fs.mkdirSync(coursesDir, { recursive: true });
  const mcp = createMcpHandler();
  const res = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "fetch_items", arguments: { resolved_items: [{ item_id: "wc:C100:abc123def456" }], pythonBin: fakePy } },
  });
  assert.equal(res.result.isError, true);

  // lookup.fetchItems forwards pythonBin only for legacy compatibility; the pure Node ledger commit ignores it.
  const courseUrl = "https://courses.example.test/sample-course/";
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === courseUrl) {
      return new Response(
        '<table><tr><th>回 / No.</th><th>テーマ</th><th>内容</th><th>スライド</th></tr>' +
        '<tr><td>010 (2026/12/02)</td><td>Topic</td><td></td><td><a href="10-notes.tex">tex</a></td></tr></table>'
      );
    }
    return new Response("\\documentclass{article}\n", { headers: { "Content-Type": "text/plain" } });
  });
  const { listSiteItems } = await import("../src/sources/site.mjs");
  const siteListed = await listSiteItems("C1023", loadLedger(path.join(dir, "empty.json")), { courseMapPath: fixtureMapPath });
  assert.ok(siteListed.items.length >= 1);
  const manifestPath = path.join(dir, "lookup-manifest.json");
  const fetched = await fetchItemsViaLookup({
    resolvedItems: [{ item_id: siteListed.items[0].item_id }],
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot: coursesDir,
    runtimeConfig: {},
    pythonBin: fakePy,
  });
  assert.equal(fetched.ok, true, JSON.stringify(fetched));
  assert.equal(fetched.summary.success, 1);
  assert.equal(fs.existsSync(marker), false, "pythonBin must not be invoked by lookup.fetchItems");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.entries[siteListed.items[0].item_id].artifacts.length, 1);
  assert.equal(fs.existsSync(manifest.entries[siteListed.items[0].item_id].artifacts[0].path), true);
});

test("P2R1-F12: Node helpers ignore pythonBin; OCI Vault keeps pythonBin propagation and strips unrelated env vars", async (t) => {
  const dir = makeTmpDir(t);
  const binDir = path.join(dir, "fake-bin");
  fs.mkdirSync(binDir);
  const marker = path.join(dir, "env-calls.jsonl");
  makeFakePythonRecorder(t, binDir, marker);
  const callerEnv = {
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    HOME: dir,
    UNRELATED_SECRET: "must-not-leak",
  };

  assert.deepEqual(buildPythonSubprocessEnv(callerEnv), {
    PATH: callerEnv.PATH,
    HOME: dir,
  });

  const missingPy = path.join(binDir, "missing-python");

  // saveLedger: pure Node, pythonBin ignored, caller env vars not leaked.
  const manifestPath = path.join(dir, "manifest.json");
  const ledger = loadLedger(manifestPath, { env: callerEnv });
  recordFetchedItem(ledger, { item_id: "wc:C1:abc123def456", artifacts: [] });
  assert.doesNotThrow(() => saveLedger(ledger, {}, { env: callerEnv, pythonBin: missingPy }));
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf8")).entries["wc:C1:abc123def456"].item_id, "wc:C1:abc123def456");

  // commitCourseSnapshot: pure Node, pythonBin ignored.
  const snapshotPath = path.join(dir, "snap.json");
  assert.equal(
    await commitCourseSnapshot(
      snapshotPath,
      { version: 1, revision: 1, checked_at: "2026-01-01T00:00:00Z", items: {} },
      { env: callerEnv, pythonBin: missingPy }
    ),
    true
  );
  assert.equal(JSON.parse(fs.readFileSync(snapshotPath, "utf8")).revision, 1);

  // inspectZipBuffer: pure Node returns the structural result without Python.
  const { zipPath, buffer } = makeMinimalZipBuffer(t, dir);
  const zipCheck = inspectZipBuffer(buffer, { env: callerEnv, pythonBin: missingPy });
  assert.equal(zipCheck.valid, true);
  assert.equal(zipCheck.code, null);

  // extractZipSafely: pure Node extracts without Python.
  const extractedDir = path.join(dir, "out");
  const extractedFiles = extractZipSafely(zipPath, extractedDir, { env: callerEnv, pythonBin: missingPy });
  assert.equal(extractedFiles.length, 1);
  assert.equal(fs.readFileSync(path.join(extractedDir, "hello.txt"), "utf8"), "ok");

  // No Python subprocess was spawned by any of the pure Node helpers.
  assert.equal(fs.existsSync(marker), false);

  // OCI Vault still receives the explicit pythonBin and only PATH/HOME.
  let seen = null;
  const credentials = loadCredentialsFromOciVault("moodle", {
    env: callerEnv,
    runtimeConfig: {
      auth: { backend: "oci_vault", credentials: { moodle: { username: "u1", secret_ocid: "ocid1.secret.example" } } },
    },
    pythonBin: "/custom/oci-python",
    exec: (bin, args, options) => {
      seen = { bin, args, env: options.env };
      return "oci-secret-value";
    },
  });
  assert.deepEqual(credentials, { username: "u1", password: "oci-secret-value" });
  assert.equal(seen.bin, "/custom/oci-python");
  assert.deepEqual(seen.env, { PATH: callerEnv.PATH, HOME: dir });
  assert.equal(Object.hasOwn(seen.env, "UNRELATED_SECRET"), false);
});

test("P2R1-F13: auth-set rejects unsupported backends before reading stdin", (t) => {
  const dir = makeTmpDir(t);
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: dir, HOME: dir };

  // Feed a FIFO with no writer; if auth-set tried to read fd 0 before rejecting the backend, it would hang.
  for (const backend of ["none", "command", "oci_vault"]) {
    const res = spawnSync(process.execPath, [CLI_PATH, "auth-set", "--source", "webclass", "--username", "u1", "--backend", backend], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(res.signal, null, `auth-set --backend ${backend} must not block waiting on stdin`);
    assert.equal(res.status, 1);
    const json = JSON.parse(res.stdout);
    assert.equal(json.error.code, "UNSUPPORTED_OPERATION");
    assert.equal(json.error.backend, backend);
  }
});

test("P2R1-F14: none backend skips auth circuit breaker and surfaces manual-login guidance", async (t) => {
  const dir = makeTmpDir(t);
  // Write a corrupted circuit-breaker file that would throw AUTH_CIRCUIT_OPEN if checked.
  fs.writeFileSync(path.join(dir, "auth-circuit-breaker.json"), "{not-valid-json");
  const config = { backend: "none", env: { UNIVERSITY_FETCH_CONFIG_DIR: dir }, runtimeConfig: {} };

  await assert.rejects(
    () =>
      checkMoodleLoggedIn({
        config,
        evaluate: async () => ({
          url: "https://cms.cis.k.hosei.ac.jp/login/index.php",
          title: "Login",
          hasPassword: true,
          hasLogout: false,
          isLoginPath: true,
        }),
      }),
    (err) => err.code === "SESSION_REQUIRED" && /login --source moodle/.test(err.message)
  );

  await assert.rejects(
    () =>
      enterHoppiiPortal({
        config,
        withWebClassLogin: (fn) => fn(),
        navigate: async () => {},
        waitForCondition: async () => true,
        evaluate: async () => ({
          url: "https://hoppii2025.hosei.ac.jp/portal/",
          title: "Hoppii",
          ssoHref: null,
          isIdp: true,
          hasPassword: true,
        }),
      }),
    (err) => err.code === "SESSION_REQUIRED" && /login --source webclass/.test(err.message)
  );
});

test("P2R1-F15: control characters are rejected in credential config, env vars, and loaded passwords", () => {
  assert.throws(
    () =>
      resolveCommandAuthSourceConfig("webclass", {
        env: { UNIVERSITY_FETCH_WEBCLASS_USERNAME: "user\nname" },
        runtimeConfig: {},
      }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
  assert.throws(
    () =>
      resolveOciVaultSourceConfig("moodle", {
        env: { UNIVERSITY_FETCH_MOODLE_SECRET_OCID: "ocid1\rsecret" },
        runtimeConfig: {},
      }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
  assert.throws(
    () =>
      resolveOciVaultSourceConfig("webclass", {
        env: { UNIVERSITY_FETCH_OCI_VAULT_ID: "vault\x7fid" },
        runtimeConfig: {},
      }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
  assert.throws(
    () =>
      resolveCommandAuthSourceConfig("webclass", {
        env: {},
        runtimeConfig: { auth: { credentials: { webclass: { username: "bad\u0007user" } } } },
      }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );

  // Command backend preserves first line of multiline pass output, but rejects NUL
  const cmdCfg = {
    auth: { backend: "command", command: ["pass", "show", "x"], credentials: { webclass: { username: "u1" } } },
  };
  assert.deepEqual(
    loadCredentialsFromCommand("webclass", { env: {}, runtimeConfig: cmdCfg, exec: () => "line1\nuser: u1\n" }),
    { username: "u1", password: "line1" }
  );
  assert.throws(
    () => loadCredentialsFromCommand("webclass", { env: {}, runtimeConfig: cmdCfg, exec: () => "bad\0pw\n" }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );

  // OCI Vault rejects multiline / NUL secret values
  const ociCfg = {
    auth: { backend: "oci_vault", credentials: { moodle: { username: "u1", secret_ocid: "ocid1.secret.example" } } },
  };
  assert.throws(
    () => loadCredentialsFromOciVault("moodle", { env: {}, runtimeConfig: ociCfg, exec: () => "line1\nline2\n" }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
  assert.throws(
    () => loadCredentialsFromOciVault("moodle", { env: {}, runtimeConfig: ociCfg, exec: () => "bad\0pw" }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
});

test("P2R1-F16: VPN auth-failed message identifies OCI Vault helper or actual Keychain service used", async () => {
  const makeHelper = (supportsVault) => ({
    socketPath: "/tmp/mock-vpn.sock",
    getStatus: async () => ({
      running: true,
      activeSession: false,
      supportsOwnedStop: true,
      supportsAttach: true,
      supportsVaultCredentials: supportsVault,
    }),
    launch: ({ onLog, onExit }) => {
      queueMicrotask(() => {
        onLog("ERROR:  Could not authenticate to gateway.");
        onExit({ code: 1, stderr: "" });
      });
      return {
        isAlive: () => false,
        detach: () => {},
        stop: async () => ({ stopped: true }),
      };
    },
  });

  // Case 1: vault_credentials helper -> mentions helper / OCI Vault, NOT Keychain
  const vaultFallback = createMoodleVpnFallback({
    helperClient: makeHelper(true),
    probe: async () => false,
    wait: async () => {},
    platform: "linux",
  });
  await assert.rejects(
    () => vaultFallback.withMoodleFallback(async () => "ok"),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "auth_failed" &&
      /OCI Vault/.test(err.message) &&
      !/Keychain/i.test(err.message)
  );

  // Case 2: legacy macOS Keychain fallback -> reports actual legacy service name
  const legacySpawn = (_bin, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const service = args[args.indexOf("-s") + 1];
    queueMicrotask(() => {
      if (service === LEGACY_VPN_KEYCHAIN_SERVICE) {
        if (args.includes("-w")) child.stdout.emit("data", "secret-pw\n");
        else child.stdout.emit("data", '"acct"<blob>="legacy-user"\n');
        child.emit("close", 0);
      } else {
        child.stderr.emit("data", "The specified item could not be found in the keychain.");
        child.emit("close", 44);
      }
    });
    return child;
  };
  const creds = await readVpnCredentials({ platform: "darwin", exec: legacySpawn });
  assert.equal(creds.service, LEGACY_VPN_KEYCHAIN_SERVICE);
  assert.notEqual(creds.service, DEFAULT_VPN_KEYCHAIN_SERVICE);

  const kcFallback = createMoodleVpnFallback({
    helperClient: makeHelper(false),
    readCredentials: async () => creds,
    resolveCert: async () => "a".repeat(64),
    probe: async () => false,
    wait: async () => {},
    platform: "darwin",
  });
  await assert.rejects(
    () => kcFallback.withMoodleFallback(async () => "ok"),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "auth_failed" &&
      err.message.includes(LEGACY_VPN_KEYCHAIN_SERVICE)
  );
});
}

/* === former phase2-round2.test.mjs === */
{
  const resolveCommandAuthSourceConfig = resolveCommandAuthSourceConfig$2;
  const resolveOciVaultSourceConfig = resolveOciVaultSourceConfig$2;
  const createMoodleVpnFallback = createMoodleVpnFallback$2;
  const readVpnCredentials = readVpnCredentials$2;
  const loadLedger = loadLedger$2;
  const recordFetchedItem = recordFetchedItem$2;
  const saveLedger = saveLedger$2;
  const inspectZipBuffer = inspectZipBuffer$2;

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p2r2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMinimalZipBuffer(t, dir) {
  const zipPath = path.join(dir, "sample.zip");
  execFileSync(
    "python3",
    [
      "-c",
      "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n    z.writestr('hello.txt', 'hello world')\n",
      zipPath,
    ],
    { stdio: "ignore" }
  );
  return { zipPath, buffer: fs.readFileSync(zipPath) };
}

function makeFakeSecuritySpawn(entryByService = {}) {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const service = args[args.indexOf("-s") + 1];
    const entry = entryByService[service];
    queueMicrotask(() => {
      if (!entry) {
        child.stderr.emit("data", "The specified item could not be found in the keychain.");
        child.emit("close", 44);
        return;
      }
      if (args.includes("-w")) {
        child.stdout.emit("data", `${entry.password}\n`);
      } else {
        child.stdout.emit("data", `"acct"<blob>="${entry.username}"\n`);
      }
      child.emit("close", 0);
    });
    return child;
  };
  return { spawnFn, calls };
}

function makeFakeHelper({ onStart, statusRunning = true, supportsVault = false } = {}) {
  return {
    socketPath: "/tmp/uf-PRIVATE-HELPER-1234.sock",
    getStatus: async () =>
      statusRunning
        ? {
            running: true,
            activeSession: false,
            state: "disconnected",
            capabilities: supportsVault ? ["stop_owned", "attach", "vault_credentials"] : ["stop_owned", "attach"],
            supportsOwnedStop: true,
            supportsAttach: true,
            supportsVaultCredentials: supportsVault,
          }
        : { running: false, activeSession: false, state: "disconnected" },
    launch: ({ onError, onLog, onExit }) => {
      queueMicrotask(() => {
        onStart?.({ onError, onLog, onExit });
      });
      return {
        isAlive: () => false,
        detach: () => {},
        stop: async () => ({ stopped: true }),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// P2R2-F1 (High): Oversized Secret Service passwords must not destroy existing entries
// ---------------------------------------------------------------------------
test("P2R2-F1: rejects >=8192-byte secret_service passwords and non-empty store stderr before clearing", () => {
  const calls = [];
  const spawn = (_bin, args) => {
    calls.push(args);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };

  const oversized = "a".repeat(8192);
  assert.throws(
    () => saveCredentials("webclass", "new_user", oversized, { backend: "secret_service", env: {}, runtimeConfig: {}, spawn }),
    (err) => err.code === "INVALID_ARGUMENT" && !err.message.includes(oversized)
  );
  assert.equal(calls.length, 0, "must not invoke secret-tool for oversized passwords");

  // Multi-byte UTF-8 boundary (>= 8192 bytes even though length < 8192 chars)
  const multibyteOver = "あ".repeat(2731); // 8193 UTF-8 bytes
  assert.throws(
    () => saveCredentials("webclass", "new_user", multibyteOver, { backend: "secret_service", env: {}, runtimeConfig: {}, spawn }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.equal(calls.length, 0);

  // Exactly 8191 UTF-8 bytes is allowed
  const ok8191 = "a".repeat(8191);
  const res = saveCredentials("webclass", "new_user", ok8191, { backend: "secret_service", env: {}, runtimeConfig: {}, spawn });
  assert.equal(res.stored, true);
  assert.deepEqual(calls.map((c) => c[0]), ["search", "store", "clear"]);

  // Status 0 with non-empty stderr on store must fail and NEVER clear old entries
  const warnCalls = [];
  const storeWarnSpawn = (_bin, args) => {
    warnCalls.push(args);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n",
      };
    }
    if (args[0] === "store") {
      return { status: 0, stdout: "", stderr: "secret-tool: password is too long" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () => saveCredentials("webclass", "new_user", "short-pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: storeWarnSpawn }),
    { code: "CREDENTIAL_STORE_FAILED" }
  );
  assert.deepEqual(warnCalls.map((c) => c[0]), ["search", "store"]);

  // Status 0 with permission denied stderr on store classifies as CREDENTIAL_BACKEND_UNAVAILABLE
  const storePermCalls = [];
  const storePermSpawn = (_bin, args) => {
    storePermCalls.push(args);
    if (args[0] === "search") {
      return { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = old_user\n" };
    }
    if (args[0] === "store") {
      return { status: 0, stdout: "", stderr: "secret-tool: Permission denied" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () => saveCredentials("webclass", "new_user", "short-pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: storePermSpawn }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );
  assert.deepEqual(storePermCalls.map((c) => c[0]), ["search", "store"]);
});

// ---------------------------------------------------------------------------
// P2R2-F2 (Medium): auth-clear --source all handles absent entries cleanly
// ---------------------------------------------------------------------------
test("P2R2-F2: deleteCredentials and auth-clear --source all handle missing first source cleanly", (t) => {
  const dir = makeTmpDir(t);
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const logFile = path.join(dir, "calls.log");
  const fakeSecretTool = path.join(binDir, "secret-tool");
  fs.writeFileSync(
    fakeSecretTool,
    `#!/usr/bin/env bash
echo "$@" >> "${logFile}"
if [[ "$1" == "search" ]]; then
  if [[ "$*" == *"university-fetch:moodle"* ]]; then
    echo "[/org/freedesktop/secrets/collection/login/2]" >&2
    echo "attribute.username = moodle_user" >&2
  fi
  exit 0
fi
if [[ "$1" == "clear" ]]; then
  if [[ "$*" == *"university-fetch:moodle"* ]]; then
    exit 0
  fi
  exit 1
fi
exit 1
`,
    { mode: 0o755 }
  );

  const cli = spawnSync(
    process.execPath,
    [CLI_PATH, "auth-clear", "--source", "all", "--backend", "secret_service"],
    {
      encoding: "utf8",
      env: { ...process.env, HOME: dir, UNIVERSITY_FETCH_CONFIG_DIR: dir, PATH: `${binDir}:${process.env.PATH}` },
    }
  );
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.results, [
    { source: "webclass", deleted: false, backend: "secret_service" },
    { source: "moodle", deleted: true, backend: "secret_service" },
  ]);
  const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(calls.filter((l) => l.startsWith("clear") && l.includes("webclass")).length, 0);
  assert.equal(calls.filter((l) => l.startsWith("clear") && l.includes("moodle")).length, 1);

  // Race: search saw entry, clear exited 1 with empty stderr, re-search confirms 0 entries -> deleted: false
  let searches = 0;
  const raceClearedSpawn = (_bin, args) => {
    if (args[0] === "search") {
      searches++;
      return searches === 1
        ? { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" }
        : { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
  assert.deepEqual(
    deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: raceClearedSpawn }),
    { source: "webclass", deleted: false, backend: "secret_service" }
  );

  // Clear exited 1 with empty stderr, re-search STILL finds entry -> CREDENTIAL_BACKEND_UNAVAILABLE
  const stillPresentSpawn = (_bin, args) => {
    if (args[0] === "search") {
      return { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
  assert.throws(
    () => deleteCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: stillPresentSpawn }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F3 (Medium): EACCES/EPERM and status-0 diagnostic lines fail closed
// ---------------------------------------------------------------------------
test("P2R2-F3: EACCES/EPERM and status-0 diagnostic lines are classified as unavailable", () => {
  for (const errCode of ["EACCES", "EPERM"]) {
    const permSpawn = () => ({
      status: null,
      stdout: "",
      stderr: "",
      error: Object.assign(new Error(`spawn secret-tool ${errCode}`), { code: errCode }),
    });
    assert.throws(
      () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: permSpawn }),
      (err) => err.code === "CREDENTIAL_BACKEND_UNAVAILABLE" && err.details.reason === "permission_denied"
    );
    const st = getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: permSpawn }).webclass;
    assert.deepEqual(st, {
      configured: false,
      username: null,
      backend: "secret_service",
      available: false,
      reason: "permission_denied",
    });
  }

  // Status 0 with diagnostic stderr line -> unavailable, not absence
  const diagOnlySpawn = () => ({ status: 0, stdout: "", stderr: "secret-tool: Permission denied\n" });
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: diagOnlySpawn }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );
  assert.equal(
    getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: diagOnlySpawn }).webclass.available,
    false
  );

  // Status 0 with both a diagnostic line AND valid metadata -> still unavailable!
  const mixedCalls = [];
  const mixedSpawn = (_bin, args) => {
    mixedCalls.push(args[0]);
    return {
      status: 0,
      stdout: "",
      stderr:
        "secret-tool: locked collection skipped\n" +
        "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n",
    };
  };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }),
    { code: "CREDENTIAL_BACKEND_UNAVAILABLE" }
  );
  assert.deepEqual(mixedCalls, ["search"]);
  assert.deepEqual(
    getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: mixedSpawn }).webclass,
    { configured: false, username: null, backend: "secret_service", available: false, reason: "service_unavailable" }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F4 (Medium): VPN Keychain subprocess enforces NODE_DEBUG guard and minimal env
// ---------------------------------------------------------------------------
test("P2R2-F4: readVpnCredentials checks NODE_DEBUG guard, passes allowlisted env, and propagates INSECURE_DEBUG_ENV", async () => {
  const mock = makeFakeSecuritySpawn({
    "university-fetch:vpn": { username: "vpnuser", password: "vpnpassword" },
  });
  const noisyEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/fake/home",
    TMPDIR: "/tmp",
    LANG: "en_US.UTF-8",
    UNIVERSITY_FETCH_AUTH_COMMAND: '["/secret/cmd"]',
    SECRET_TOKEN: "top-secret",
  };
  const creds = await readVpnCredentials({ platform: "darwin", exec: mock.spawnFn, env: noisyEnv });
  assert.equal(creds.username, "vpnuser");
  assert.equal(creds.credentialSource, "keychain");
  assert.deepEqual(mock.calls[0].opts.env, {
    PATH: "/usr/bin:/bin",
    HOME: "/fake/home",
    TMPDIR: "/tmp",
    LANG: "en_US.UTF-8",
  });

  // NODE_DEBUG=child_process throws INSECURE_DEBUG_ENV before spawning
  const debugMock = makeFakeSecuritySpawn({
    "university-fetch:vpn": { username: "vpnuser", password: "vpnpassword" },
  });
  await assert.rejects(
    () =>
      readVpnCredentials({
        platform: "darwin",
        exec: debugMock.spawnFn,
        env: { ...noisyEnv, NODE_DEBUG: "child_process" },
      }),
    { code: "INSECURE_DEBUG_ENV" }
  );
  assert.equal(debugMock.calls.length, 0);

  // Propagates through createMoodleVpnFallback without being rewritten to VPN_UNAVAILABLE
  const fallback = createMoodleVpnFallback({
    platform: "darwin",
    env: { ...noisyEnv, NODE_DEBUG: "child_process" },
    helperClient: makeFakeHelper(),
    probe: async () => false,
    wait: async () => {},
  });
  await assert.rejects(
    () => fallback.withMoodleFallback(async () => "ok"),
    { code: "INSECURE_DEBUG_ENV" }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F5 (Medium): Exact raw username preservation and invalid metadata write guard
// ---------------------------------------------------------------------------
test("P2R2-F5: preserves whitespace in Secret Service username comparison and blocks store over invalid metadata", () => {
  const trailingSpaceSpawn = (_bin, args) => {
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr:
          "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = a\n" +
          "[/org/freedesktop/secrets/collection/login/2]\nattribute.username = a \n",
      };
    }
    throw new Error("should not call lookup or store");
  };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: trailingSpaceSpawn }),
    { code: "CREDENTIAL_AMBIGUOUS" }
  );
  assert.equal(
    getAuthStatus({ backend: "secret_service", env: {}, runtimeConfig: {}, spawn: trailingSpaceSpawn }).webclass.ambiguous,
    true
  );

  const ctrlCalls = [];
  const ctrlMetadataSpawn = (_bin, args) => {
    ctrlCalls.push(args[0]);
    if (args[0] === "search") {
      return {
        status: 0,
        stdout: "",
        stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = bad\x07user\n",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.throws(
    () => saveCredentials("webclass", "good_user", "good_pw", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: ctrlMetadataSpawn }),
    (err) => err.code === "CREDENTIAL_STORE_FAILED" && /auth-clear/.test(err.message)
  );
  assert.deepEqual(ctrlCalls, ["search"]);
});

// ---------------------------------------------------------------------------
// P2R2-F6 (Medium): Invalid primary VPN pin fails closed; empty {} falls back to legacy on macOS
// ---------------------------------------------------------------------------
test("P2R2-F6: invalid primary pin fails closed and {} primary consults valid legacy Hoppii Desk pin on darwin", async (t) => {
  const dir = makeTmpDir(t);
  const env = { HOME: dir, UNIVERSITY_FETCH_CONFIG_DIR: path.join(dir, ".config", "university-fetch") };
  const primaryPath = resolvePrimaryVpnCertPinPath({ env });
  const legacyPath = resolveLegacyVpnCertPinPath({ env });
  fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  fs.writeFileSync(legacyPath, JSON.stringify({ trustedCert: "a".repeat(64) }));

  // Primary has {} -> falls back to legacy pin on macOS and rejects mismatched live fingerprint b*64
  fs.writeFileSync(primaryPath, "{}");
  await assert.rejects(
    () => resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "b".repeat(64) }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "cert_mismatch"
  );
  const matched = await resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "a".repeat(64) });
  assert.equal(matched, "a".repeat(64));

  // Primary has malformed JSON -> fails closed with cert_pin_invalid (never accepts b*64)
  fs.writeFileSync(primaryPath, "{malformed");
  await assert.rejects(
    () => resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "b".repeat(64) }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "cert_pin_invalid" && !err.message.includes(primaryPath)
  );

  // Primary has malformed trustedCert value -> fails closed with cert_pin_invalid
  fs.writeFileSync(primaryPath, JSON.stringify({ trustedCert: "not-a-sha256" }));
  await assert.rejects(
    () => resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "b".repeat(64) }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "cert_pin_invalid"
  );

  // Primary is missing, legacy is malformed -> fails closed with cert_pin_invalid
  fs.rmSync(primaryPath);
  fs.writeFileSync(legacyPath, "{bad");
  await assert.rejects(
    () => resolveTrustedCert({ platform: "darwin", env, runtimeConfig: {}, fetchCert: async () => "b".repeat(64) }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.reason === "cert_pin_invalid" && !err.message.includes(legacyPath)
  );
});

// ---------------------------------------------------------------------------
// P2R2-F7 (Medium): VPN errors never disclose local paths or raw helper diagnostics via MCP
// ---------------------------------------------------------------------------
test("P2R2-F7: VPN errors sanitize helper diagnostics, socket paths, pin paths, and omit recent_logs", async (t) => {
  const dir = makeTmpDir(t);
  const pinFile = path.join(dir, "PRIVATE-PIN-DIR", "vpn-config.json");
  fs.mkdirSync(path.dirname(pinFile), { recursive: true });
  fs.writeFileSync(pinFile, JSON.stringify({ trustedCert: "a".repeat(64) }));

  // 1. cert_mismatch omits pin path
  await assert.rejects(
    () => resolveTrustedCert({ configPath: pinFile, fetchCert: async () => "b".repeat(64) }),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "cert_mismatch" &&
      !JSON.stringify(err.toJSON()).includes("PRIVATE-PIN-DIR") &&
      !JSON.stringify(err.toJSON()).includes(pinFile)
  );

  // 2. helper_unavailable omits socket_path
  const downFallback = createMoodleVpnFallback({
    helperClient: makeFakeHelper({ statusRunning: false }),
    probe: async () => false,
    wait: async () => {},
  });
  await assert.rejects(
    () => downFallback.withMoodleFallback(async () => "ok"),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "helper_unavailable" &&
      !("socket_path" in err.details) &&
      !JSON.stringify(err.toJSON()).includes("PRIVATE-HELPER")
  );

  // 3. Helper CREDENTIAL_FETCH_FAILED diagnostic and raw log do NOT leak via MCP error payload
  const leakFallback = createMoodleVpnFallback({
    helperClient: makeFakeHelper({
      supportsVault: true,
      onStart: ({ onLog, onError, onExit }) => {
        onLog("diagnostic /home/demo/PRIVATE-HELPER: MARKER-87");
        onError({ code: "CREDENTIAL_FETCH_FAILED", message: "diagnostic /home/demo/PRIVATE-HELPER: MARKER-87" });
        onExit({ code: 1, stderr: "MARKER-87", errorCode: "CREDENTIAL_FETCH_FAILED" });
      },
    }),
    probe: async () => false,
    wait: async () => {},
    platform: "linux",
  });
  const mcp = createMcpHandler({
    handlers: {
      listCourses: async () => leakFallback.withMoodleFallback(async () => ({ ok: true })),
    },
  });
  const mcpRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "list_courses", arguments: { source: "moodle" } },
  });
  const serialized = JSON.stringify(mcpRes);
  assert.doesNotMatch(serialized, /PRIVATE-HELPER|MARKER-87|recent_logs|socket_path/);
});

// ---------------------------------------------------------------------------
// P2R2-F8 (Medium) & P2R2-F12 (Low): Pure Node helpers ignore pythonBin and sanitize errors
// ---------------------------------------------------------------------------
test("P2R2-F8 & P2R2-F12: Node helpers ignore pythonBin and sanitize ledger, snapshot, and ZIP errors without leaking paths", async (t) => {
  const dir = makeTmpDir(t);
  const { zipPath, buffer: validZip } = makeMinimalZipBuffer(t, dir);
  const missingPy = "/nonexistent/uf-secret-python-path";
  const manifestPath = path.join(dir, "PRIVATE-LEDGER", "manifest.json");
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });

  // saveLedger with nonexistent interpreter succeeds (pure Node; pythonBin ignored).
  const ledger = loadLedger(manifestPath);
  recordFetchedItem(ledger, { item_id: "md:1:abc123def456", artifacts: [] });
  assert.doesNotThrow(() => saveLedger(ledger, {}, { pythonBin: missingPy }));
  assert.equal(
    JSON.parse(fs.readFileSync(manifestPath, "utf8")).entries["md:1:abc123def456"].item_id,
    "md:1:abc123def456"
  );

  // saveLedger with /bin/ls also ignores the interpreter and writes cleanly.
  const lsManifestPath = path.join(dir, "ls-manifest.json");
  const lsLedger = loadLedger(lsManifestPath);
  recordFetchedItem(lsLedger, { item_id: "md:1:abc123def457", artifacts: [] });
  assert.doesNotThrow(() => saveLedger(lsLedger, {}, { pythonBin: "/bin/ls" }));
  assert.equal(fs.existsSync(lsManifestPath), true);

  // Error sanitization: missing base_dir reason hides interpreter, manifest, and base paths.
  const missingRoot = path.join(dir, "PRIVATE-LEDGER", "unmounted-base");
  const staged = path.join(dir, "staged.txt");
  fs.writeFileSync(staged, "payload");
  const failingLedger = loadLedger(path.join(dir, "failing-manifest.json"));
  recordFetchedItem(failingLedger, {
    item_id: "md:1:abc123def458",
    artifacts: [{ name: "a.txt", url: "", path: "", sha256: "a".repeat(64), size: 7, mime: "text/plain" }],
  });
  assert.throws(
    () =>
      saveLedger(
        failingLedger,
        {
          root: missingRoot,
          dest: path.join(missingRoot, "Course"),
          inputs: { "md:1:abc123def458": [staged] },
        },
        { pythonBin: missingPy }
      ),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "LEDGER_COMMIT_ERROR" &&
        err.details?.stderr === "Destination base_dir does not exist" &&
        err.details?.pending_exists === false &&
        !("pending_path" in (err.details || {})) &&
        !json.includes(missingPy) &&
        !json.includes("PRIVATE-LEDGER") &&
        !json.includes(missingRoot)
      );
    }
  );

  // commitCourseSnapshot with nonexistent interpreter succeeds.
  const snapDir = path.join(dir, "PRIVATE-SNAP");
  const snapPath = path.join(snapDir, "snap.json");
  const snapshot = { version: 1, revision: 1, checked_at: "2026-01-01T00:00:00Z", items: {} };
  assert.equal(await commitCourseSnapshot(snapPath, snapshot, { pythonBin: missingPy }), true);
  assert.equal(JSON.parse(fs.readFileSync(snapPath, "utf8")).revision, 1);

  // Snapshot error sanitization on a corrupt existing file hides paths and stubs.
  const corruptSnapPath = path.join(snapDir, "corrupt.json");
  fs.writeFileSync(corruptSnapPath, "{broken");
  await assert.rejects(
    () => commitCourseSnapshot(corruptSnapPath, snapshot, { pythonBin: "/bin/ls" }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "SNAPSHOT_WRITE_ERROR" &&
        err.details?.reason === "corrupt_snapshot" &&
        !json.includes("PRIVATE-SNAP") &&
        !json.includes("/bin/ls")
      );
    }
  );

  // verifyDownloadedBuffer is pure Node: valid ZIPs succeed with missing/broken pythonBin.
  const missingCheck = verifyDownloadedBuffer(validZip, { filename: "ok.zip", pythonBin: missingPy });
  assert.equal(missingCheck.ok, true);
  assert.equal(missingCheck.code, null);
  const lsCheck = verifyDownloadedBuffer(validZip, { filename: "ok.zip", pythonBin: "/bin/ls" });
  assert.equal(lsCheck.ok, true);

  // Corrupt ZIP -> CORRUPT_ZIP with sanitized message (no interpreter/stub/script leakage).
  const corruptZip = Buffer.from(validZip);
  corruptZip[42] ^= 0xff; // flip a payload byte inside 'hello.txt' to break CRC32
  const corruptCheck = verifyDownloadedBuffer(corruptZip, { filename: "bad.zip", pythonBin: "/bin/ls" });
  assert.equal(corruptCheck.ok, false);
  assert.equal(corruptCheck.code, "CORRUPT_ZIP");
  assert.doesNotMatch(corruptCheck.message, /\/bin\/ls|zipfile|import json|UF_ZIP_INVALID/);

  // extractZipSafely ignores pythonBin and extracts valid archives without Python.
  const falseStub = path.join(dir, "false");
  fs.writeFileSync(falseStub, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const extractedDir = path.join(dir, "extracted-ok");
  const extracted = extractZipSafely(zipPath, extractedDir, { pythonBin: falseStub });
  assert.equal(extracted.length, 1);
  assert.equal(fs.readFileSync(path.join(extractedDir, "hello.txt"), "utf8"), "hello world");

  // Corrupt archive extraction exposes zero paths, script names, or executables.
  const corruptZipPath = path.join(dir, "corrupt.zip");
  fs.writeFileSync(corruptZipPath, Buffer.from("not-a-zip"));
  assert.throws(
    () => extractZipSafely(corruptZipPath, path.join(dir, "extracted-bad"), { pythonBin: falseStub }),
    (err) => {
      const json = JSON.stringify(err.toJSON());
      return (
        err.code === "ZIP_EXTRACT_ERROR" &&
        !json.includes(falseStub) &&
        !json.includes("zip.mjs") &&
        !json.includes("scripts/") &&
        !json.includes(corruptZipPath)
      );
    }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F9 (Low): Control characters rejected in passwords and raw env usernames
// ---------------------------------------------------------------------------
test("P2R2-F9: rejects control characters in passwords across all backends and raw env strings", () => {
  // saveCredentials
  assert.throws(
    () => saveCredentials("webclass", "u1", "pw\ttab", { backend: "secret_service", env: {}, runtimeConfig: {} }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.throws(
    () => saveCredentials("webclass", "u1", "pw\x7fdel", { backend: "keychain", env: {}, runtimeConfig: {} }),
    { code: "INVALID_ARGUMENT" }
  );

  // command backend (after first line extraction!)
  assert.throws(
    () =>
      loadCredentialsFromCommand("webclass", {
        env: {},
        runtimeConfig: { auth: { backend: "command", command: ["/bin/echo"], credentials: { webclass: { username: "u1" } } } },
        exec: () => "pw\ttab\nignored-second-line\n",
      }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );
  assert.deepEqual(
    loadCredentialsFromCommand("webclass", {
      env: {},
      runtimeConfig: { auth: { backend: "command", command: ["/bin/echo"], credentials: { webclass: { username: "u1" } } } },
      exec: () => "clean-pw\nignored-metadata\n",
    }),
    { username: "u1", password: "clean-pw" }
  );

  // oci_vault backend
  assert.throws(
    () =>
      loadCredentialsFromOciVault("webclass", {
        env: {},
        runtimeConfig: { auth: { backend: "oci_vault", credentials: { webclass: { username: "u1", secret_ocid: "ocid1.test" } } } },
        exec: () => "pw\ttab",
      }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );

  // secret_service backend
  const ctrlLookupSpawn = (_bin, args) =>
    args[0] === "search"
      ? { status: 0, stdout: "", stderr: "[/org/freedesktop/secrets/collection/login/1]\nattribute.username = u1\n" }
      : { status: 0, stdout: "pw\ttab", stderr: "" };
  assert.throws(
    () => loadCredentials("webclass", { backend: "secret_service", env: {}, runtimeConfig: {}, spawn: ctrlLookupSpawn }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );

  // keychain backend
  assert.throws(
    () =>
      loadCredentials("webclass", {
        backend: "keychain",
        platform: "darwin",
        env: {},
        runtimeConfig: {},
        spawn: (_bin, args) =>
          args.includes("-g")
            ? {
                status: 0,
                stdout: "",
                stderr: `password: 0x${Buffer.from("pw\ttab", "utf8").toString("hex")}\n`,
              }
            : { status: 0, stdout: '"acct"<blob>="u1"\n', stderr: "" },
      }),
    { code: "CREDENTIAL_FETCH_FAILED" }
  );

  // raw env usernames ending in \r must fail rather than be trimmed silently
  assert.throws(
    () =>
      resolveCommandAuthSourceConfig("webclass", {
        env: { UNIVERSITY_FETCH_WEBCLASS_USERNAME: "u1\r", UNIVERSITY_FETCH_AUTH_COMMAND: '["/bin/true"]' },
        runtimeConfig: {},
      }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
  assert.throws(
    () =>
      resolveOciVaultSourceConfig("moodle", {
        env: { UNIVERSITY_FETCH_MOODLE_USERNAME: "u1\r", UNIVERSITY_FETCH_MOODLE_SECRET_OCID: "ocid1.x" },
        runtimeConfig: {},
      }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
});

// ---------------------------------------------------------------------------
// P2R2-F10 (Low): Consistent formatSessionRequiredGuidance on mid-operation session expiry
// ---------------------------------------------------------------------------
test("P2R2-F10: mid-operation session expiry branches use formatSessionRequiredGuidance", async (t) => {
  const dir = makeTmpDir(t);
  const noneConfig = { env: {}, runtimeConfig: { auth: { backend: "none" } } };
  const expectedWebClass = formatSessionRequiredGuidance("webclass", noneConfig);
  const expectedMoodle = formatSessionRequiredGuidance("moodle", noneConfig);

  // 1. readWebClassSubpage textbook redirect
  await assert.rejects(
    () =>
      readWebClassSubpage(
        { get: async () => ({ url: () => "https://idp.hosei.ac.jp/login", status: () => 200, text: async () => "" , dispose: async () => {} }) },
        "https://lms2025.hosei.ac.jp/webclass/txtbk_show_text.php?set_contents_id=AAA",
        { config: noneConfig }
      ),
    (err) => err.code === "SESSION_REQUIRED" && err.message === expectedWebClass
  );

  // 2. resolveMoodleItem redirect to login
  await assert.rejects(
    () =>
      resolveMoodleItem({
        item: {
          item_id: "md:1:abc123def456",
          source: "moodle",
          course_code: "1",
          course_name: "Test",
          title: "Doc",
          url: "https://cms.cis.k.hosei.ac.jp/mod/page/view.php?id=1",
        },
        page: { config: noneConfig },
        requestContext: {
          get: async () => ({
            url: () => "https://cms.cis.k.hosei.ac.jp/login/index.php",
            status: () => 200,
            headers: () => ({ "content-type": "text/html" }),
            text: async () => "<html></html>",
            dispose: async () => {},
          }),
        },
      }),
    (err) => err.code === "SESSION_REQUIRED" && err.message === expectedMoodle
  );

  // 3. resolveWebClassItem HTML frame login page
  await assert.rejects(
    () =>
      resolveWebClassItem({
        item: {
          item_id: "wc:1:abc123def456",
          source: "webclass",
          course_code: "1",
          course_name: "Test",
          title: "Page",
          type_label: "教材",
          url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
        },
        liveUrl: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
        page: {
          config: noneConfig,
          navigateForResolve: async () => ({ status: () => 200 }),
          waitForLoadState: async () => {},
          waitForTimeout: async () => {},
          goto: async () => {},
          url: () => "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
          frames: () => [
            {
              name: () => "AttachedQuestion",
              url: () => "https://lms2025.hosei.ac.jp/webclass/txtbk_frame.php",
              evaluate: async (fn) => {
                const src = String(fn);
                if (src.includes("outerHTML")) {
                  return "<html><head><title>ログイン</title></head><body><input type='password'></body></html>";
                }
                return { anchors: [], videos: [], iframeSrcs: [], nextBtn: false };
              },
            },
          ],
          evaluate: async (fn) => {
            const src = String(fn);
            if (src.includes("show_info") && src.includes("location.href")) return "";
            if (src.includes("TxtbkSession")) {
              return {
                url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
                persistentValues: "",
              };
            }
            if (src.includes("startButton")) {
              return {
                isLogin: false,
                url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=AAA",
                title: "",
                text: "",
                startButton: null,
              };
            }
            return {
              directDataFiles: [],
              fileLinks: [],
              fileDownLinks: [],
              videoUrls: [],
              externalUrls: [],
              hasNextPage: false,
            };
          },
        },
        pwPage: { waitForTimeout: async () => {}, frames: () => [], mainFrame: () => ({}) },
        guard: { allowMaterialEntry: () => {} },
        requestContext: { get: async () => ({ url: () => "", status: () => 200, text: async () => "", dispose: async () => {} }) },
      }),
    (err) => err.code === "SESSION_REQUIRED" && err.message === expectedWebClass
  );

  // 4. fetchItems downloaded login HTML
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(baseDir, { recursive: true });
  const courseMapPath = path.join(dir, "course-map.json");
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      base_dir: baseDir,
      courses: [{ webclass_code: "C1", course_name: "Test", folder: "Test" }],
    })
  );
  const item = buildResolvedItem({
    item_id: "wc:C1:loginhtml0001",
    source: "webclass",
    course_code: "C1",
    course_name: "Test",
    title: "Slide",
    resolved_type: "single_file",
    artifacts: [{ name: "slide.pdf", url: "https://hoppii.hosei.ac.jp/webclass/download.php/slide.pdf", mime_hint: "application/pdf" }],
  });
  await assert.rejects(
    () =>
      fetchItems({
        resolvedItems: [item],
        manifestPath: path.join(dir, "manifest.json"),
        courseMapPath,
        destRoot: baseDir,
        env: {},
        runtimeConfig: { auth: { backend: "none" } },
        downloader: async () => ({
          buffer: Buffer.from("<html><head><title>Sign in</title></head><body><input type='password'></body></html>"),
          contentType: "text/html",
        }),
      }),
    (err) => err.code === "SESSION_REQUIRED" && err.message === expectedWebClass
  );
});

// ---------------------------------------------------------------------------
// P2R2-F11 (Low): Generic custom VPN readCredentials must not be labeled as Keychain
// ---------------------------------------------------------------------------
test("P2R2-F11: generic custom readCredentials omits Keychain guidance on auth_failed", async () => {
  const customFallback = createMoodleVpnFallback({
    helperClient: makeFakeHelper({
      onStart: ({ onLog, onExit }) => {
        onLog("ERROR:  Could not authenticate");
        onExit({ code: 1 });
      },
    }),
    readCredentials: async () => ({ username: "custom-user", password: "custom-password" }),
    resolveCert: async () => "a".repeat(64),
    probe: async () => false,
    wait: async () => {},
    platform: "darwin",
  });
  await assert.rejects(
    () => customFallback.withMoodleFallback(async () => "ok"),
    (err) =>
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "auth_failed" &&
      !/Keychain/i.test(err.message)
  );
});
}
