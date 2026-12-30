import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

import {
  LEGACY_VPN_KEYCHAIN_SERVICE,
  DEFAULT_VPN_KEYCHAIN_SERVICE,
  buildPythonSubprocessEnv,
  createMoodleVpnFallback,
  loadRuntimeConfig,
  resolveCommandAuthSourceConfig,
  resolveOciVaultSourceConfig,
  readVpnCredentials,
  saveLedger,
  loadLedger,
  recordFetchedItem,
  inspectZipBuffer,
} from "../src/index.mjs";
import {
  buildSecretServiceEnv,
  deleteCredentials,
  getAuthStatus,
  loadCredentials,
  loadCredentialsFromCommand,
  loadCredentialsFromOciVault,
  saveCredentials,
} from "../src/core/keychain.mjs";
import { commitCourseSnapshot } from "../src/core/course-snapshots.mjs";
import { extractZipSafely } from "../src/layers/fetch.mjs";
import { fetchItems as fetchItemsViaLookup } from "../src/layers/lookup.mjs";
import { getCourseUpdates } from "../src/layers/course-updates.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import { checkMoodleLoggedIn } from "../src/sources/moodle.mjs";
import { enterHoppiiPortal } from "../src/sources/webclass.mjs";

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

test("P2R1-F11: pythonBin propagates through getCourseUpdates and lookup.fetchItems while MCP still rejects it", async (t) => {
  const dir = makeTmpDir(t);
  const marker = path.join(dir, "py-calls.jsonl");
  const fakePy = makeFakePythonRecorder(t, dir, marker);
  const snapshotDir = path.join(dir, "snapshots");

  // getCourseUpdates forwards pythonBin to commitCourseSnapshot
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
  assert.equal(updates.ok, false);
  assert.ok(fs.existsSync(marker), "fake pythonBin should have been invoked by getCourseUpdates");
  assert.match(fs.readFileSync(marker, "utf8"), /commit-course-snapshot\.py/);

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

  // Confirm lookup.fetchItems forwards pythonBin to fetchLive -> saveLedger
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
  fs.writeFileSync(marker, "");
  await assert.rejects(
    () =>
      fetchItemsViaLookup({
        resolvedItems: [{ item_id: siteListed.items[0].item_id }],
        manifestPath,
        courseMapPath: fixtureMapPath,
        destRoot: coursesDir,
        runtimeConfig: {},
        pythonBin: fakePy,
      }),
    { code: "LEDGER_COMMIT_ERROR" }
  );
  assert.match(fs.readFileSync(marker, "utf8"), /commit-ledger\.py/);
});

test("P2R1-F12: Python subprocesses honor caller env.PATH and strip unrelated env vars", async (t) => {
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

  // saveLedger
  const ledger = loadLedger(path.join(dir, "manifest.json"), { env: callerEnv });
  recordFetchedItem(ledger, { item_id: "wc:C1:abc123def456", artifacts: [] });
  assert.throws(() => saveLedger(ledger, {}, { env: callerEnv }), { code: "LEDGER_COMMIT_ERROR" });

  // commitCourseSnapshot
  await assert.rejects(
    () => commitCourseSnapshot(path.join(dir, "snap.json"), { version: 1, revision: 1, checked_at: "2026-01-01T00:00:00Z", items: {} }, { env: callerEnv }),
    { code: "SNAPSHOT_WRITE_ERROR" }
  );

  // inspectZipBuffer
  const { zipPath, buffer } = makeMinimalZipBuffer(t, dir);
  assert.equal(inspectZipBuffer(buffer, { env: callerEnv }).valid, false);

  // extractZipSafely
  assert.throws(() => extractZipSafely(zipPath, path.join(dir, "out"), { env: callerEnv }));

  const lines = fs.readFileSync(marker, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 4);
  for (const entry of lines) {
    assert.ok(!entry.envKeys.includes("UNRELATED_SECRET"));
  }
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
