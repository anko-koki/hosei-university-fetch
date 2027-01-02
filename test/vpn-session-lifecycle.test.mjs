// Feature-based test suite: phase1-round3.test.mjs + phase1-round4.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import { configDir, fixtureSitesPath } from "./fixtures/config-fixtures.mjs";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import * as api from "../src/index.mjs";
import { DedicatedBrowser } from "../src/browser/context.mjs";
import { prepareSources, createMoodleVpnFallback, closeMoodleVpnSession, withMoodleVpnFallback } from "../src/core/vpn.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolveVpnMode, resolveDefaultFacultyCode, resolveOciVaultSourceConfig } from "../src/core/runtime-config.mjs";
import { loadLedger, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { fetchItems as fetchResolvedItems } from "../src/layers/fetch.mjs";

/* === former phase1-round3.test.mjs === */
{
const SAMPLE_CREDS = { username: "sample-user", password: "sample-password" };
const SAMPLE_CERT = "a".repeat(64);
const yieldWait = () => new Promise((resolve) => setTimeout(resolve, 5));

function directory() {
  return fs.mkdtempSync(path.join(configDir, "r3-"));
}

function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

function makeFakeHelper({
  supportsAttach = false,
  supportsOwnedStop = true,
  initialStatus = {},
  onGetStatus,
  onStart,
  onStop,
} = {}) {
  const state = {
    running: true,
    activeSession: false,
    daemonState: "disconnected",
    owner: null,
    statusCalls: 0,
    startCalls: [],
    stopCalls: 0,
    attachCalls: 0,
    ...initialStatus,
  };
  let activeHandle = null;

  const client = {
    socketPath: `/tmp/fake-r3-${Math.random().toString(36).slice(2)}.sock`,
    async getStatus() {
      state.statusCalls++;
      if (onGetStatus) await onGetStatus(state);
      return {
        running: state.running,
        version: "1.2.2",
        capabilities: [
          ...(supportsOwnedStop ? ["stop_owned"] : []),
          ...(supportsAttach ? ["attach"] : []),
        ],
        supportsOwnedStop,
        supportsAttach,
        supportsVaultCredentials: false,
        state: state.daemonState,
        cleanupFailed: false,
        activeSession: state.activeSession,
        owner: state.owner,
        clients: null,
        socketPath: client.socketPath,
      };
    },
    launch({ params, onStarted = () => {}, onLog = () => {}, onExit = () => {} }) {
      let alive = true;
      state.startCalls.push(params);
      const handle = {
        isAlive: () => alive,
        detach: () => { alive = false; },
        async stop() {
          state.stopCalls++;
          if (onStop) return onStop({ state, handle, exit: (c = 0) => { alive = false; onExit({ code: c }); } });
          state.activeSession = false;
          state.daemonState = "disconnected";
          state.owner = null;
          alive = false;
          onExit({ code: 0 });
          return { stopped: true };
        },
      };
      activeHandle = handle;
      queueMicrotask(() => {
        if (onStart) {
          onStart({ params, state, onStarted, onLog, onExit, handle });
        } else {
          state.activeSession = true;
          state.daemonState = "connected";
          state.owner = params.owner;
          onStarted();
          onLog("Tunnel is up and running");
        }
      });
      return handle;
    },
    async attach() {
      state.attachCalls++;
      return { attached: false, client: null, release: () => {} };
    },
  };

  return { client, state, getActiveHandle: () => activeHandle };
}

// ---------------------------------------------------------------------------
// R3-F1: Blank browser transport / port env vars treated as unset
// ---------------------------------------------------------------------------
test("R3-F1: blank or whitespace browser env vars fall back to runtime/defaults while invalid values fail", () => {
  const blankEnv = { UNIVERSITY_FETCH_BROWSER_TRANSPORT: "", UNIVERSITY_FETCH_BROWSER_PORT: "" };
  const spaceEnv = { UNIVERSITY_FETCH_BROWSER_TRANSPORT: "   ", UNIVERSITY_FETCH_BROWSER_PORT: " \t " };

  for (const env of [blankEnv, spaceEnv]) {
    assert.deepEqual(api.resolveBrowserConfig({ env, runtimeConfig: {} }), { transport: "cdp", port: 19222 });
    assert.deepEqual(
      api.resolveBrowserConfig({ env, runtimeConfig: { browser: { transport: "pipe", port: 19222 } } }),
      { transport: "pipe", port: 19222 }
    );
  }

  for (const badTransport of ["invalid", "ws", true]) {
    assert.throws(
      () => api.resolveBrowserConfig({ env: { UNIVERSITY_FETCH_BROWSER_TRANSPORT: badTransport }, runtimeConfig: {} }),
      { code: "RUNTIME_CONFIG_INVALID" }
    );
    assert.throws(
      () => api.resolveBrowserConfig({ runtimeConfig: { browser: { transport: badTransport } } }),
      { code: "RUNTIME_CONFIG_INVALID" }
    );
  }
  assert.throws(() => api.resolveBrowserConfig({ transport: "" }), { code: "RUNTIME_CONFIG_INVALID" });
  assert.throws(() => api.resolveBrowserConfig({ runtimeConfig: { browser: { transport: "" } } }), { code: "RUNTIME_CONFIG_INVALID" });

  for (const badPort of [0, 65536, 1.5, "invalid"]) {
    assert.throws(
      () => api.resolveBrowserConfig({ env: { UNIVERSITY_FETCH_BROWSER_PORT: badPort }, runtimeConfig: {} }),
      { code: "RUNTIME_CONFIG_INVALID" }
    );
    assert.throws(() => api.resolveBrowserConfig({ port: badPort }), { code: "INVALID_ARGUMENT" });
    assert.throws(
      () => api.resolveBrowserConfig({ runtimeConfig: { browser: { port: badPort } } }),
      { code: "RUNTIME_CONFIG_INVALID" }
    );
  }
  assert.throws(() => api.resolveBrowserConfig({ port: "" }), { code: "INVALID_ARGUMENT" });
});

// ---------------------------------------------------------------------------
// R3-F2: Pool keyed by physical helper identity; overlapping idleTimeoutMs: 0 never kills active 30000ms caller
// ---------------------------------------------------------------------------
test("R3-F2: idleTimeoutMs=0 operation finishing while idleTimeoutMs=30000 operation is active keeps tunnel up", async (t) => {
  const { client, state } = makeFakeHelper({ supportsAttach: false });
  t.after(() => api.closeMoodleVpnSession());

  const bStarted = Promise.withResolvers();
  const releaseB = Promise.withResolvers();
  const aEntered = Promise.withResolvers();
  const releaseA = Promise.withResolvers();

  const common = {
    platform: "darwin",
    helperClient: client,
    mode: "helper",
    env: {},
    runtimeConfig: {},
    probe: async () => state.activeSession,
    readCredentials: async () => SAMPLE_CREDS,
    resolveCert: async () => SAMPLE_CERT,
    wait: yieldWait,
    connectTimeoutMs: 2000,
    probeIntervalMs: 10,
  };

  const opA = api.withMoodleVpnFallback(async () => {
    aEntered.resolve();
    await releaseA.promise;
    return "A";
  }, { ...common, idleTimeoutMs: 0 });

  await aEntered.promise;
  assert.equal(state.startCalls.length, 1);

  const opB = api.withMoodleVpnFallback(async () => {
    bStarted.resolve();
    await releaseB.promise;
    return "B";
  }, { ...common, idleTimeoutMs: 30000 });

  await bStarted.promise;
  releaseA.resolve();
  assert.equal(await opA, "A");

  // Tunnel must remain active while B is running and after B completes (30s retention).
  assert.equal(state.stopCalls, 0);
  assert.equal(state.activeSession, true);

  releaseB.resolve();
  assert.equal(await opB, "B");
  assert.equal(state.stopCalls, 0);
  assert.equal(state.activeSession, true);

  await api.closeMoodleVpnSession();
  assert.equal(state.stopCalls, 1);
  assert.equal(state.activeSession, false);

  // A solo idleTimeoutMs=0 call still disconnects immediately on completion.
  const soloRes = await api.withMoodleVpnFallback(async () => "solo", { ...common, idleTimeoutMs: 0 });
  assert.equal(soloRes, "solo");
  assert.equal(state.stopCalls, 2);
  assert.equal(state.activeSession, false);
});

// ---------------------------------------------------------------------------
// R3-F3: Disabled mode retires previously retained sessions even after timeout/socketPath change
// ---------------------------------------------------------------------------
test("R3-F3: disabled mode retires retained sessions even when idleTimeoutMs changes or socketPath is omitted", async (t) => {
  const { client, state } = makeFakeHelper({ supportsAttach: false });
  t.after(() => api.closeMoodleVpnSession());

  const runHelper = (idleTimeoutMs) => api.withMoodleVpnFallback(async () => true, {
    platform: "darwin",
    helperClient: client,
    mode: "helper",
    idleTimeoutMs,
    env: {},
    runtimeConfig: {},
    probe: async () => state.activeSession,
    readCredentials: async () => SAMPLE_CREDS,
    resolveCert: async () => SAMPLE_CERT,
    wait: yieldWait,
    connectTimeoutMs: 2000,
    probeIntervalMs: 10,
  });

  // Case 1: retain with 60s timeout -> disabled with same helper and 1s timeout
  await runHelper(60000);
  assert.equal(state.activeSession, true);
  assert.equal(state.stopCalls, 0);

  const sources1 = await prepareSources("all", ["webclass", "moodle"], {
    platform: "darwin",
    helperClient: client,
    mode: "disabled",
    idleTimeoutMs: 1000,
    env: {},
    runtimeConfig: {},
  });
  assert.deepEqual(sources1, ["webclass"]);
  assert.equal(state.stopCalls, 1);
  assert.equal(state.activeSession, false);

  // Case 2: retain again -> disabled with NO helperClient and NO socketPath
  await runHelper(60000);
  assert.equal(state.activeSession, true);

  const sources2 = await prepareSources("all", ["webclass", "moodle"], {
    platform: "darwin",
    mode: "disabled",
    env: {},
    runtimeConfig: {},
  });
  assert.deepEqual(sources2, ["webclass"]);
  assert.equal(state.stopCalls, 2);
  assert.equal(state.activeSession, false);

  // No spurious empty controller left behind expecting to close anything.
  const closeRes = await api.closeMoodleVpnSession();
  assert.deepEqual(closeRes, { stopped: false, reason: "no_owned_session" });
});

// ---------------------------------------------------------------------------
// R3-F4: Closing pool waits for pending getStatus() and active operations without leaking or interrupting
// ---------------------------------------------------------------------------
test("R3-F4: closeMoodleVpnSession waits for pending initial getStatus and never leaks the session", async (t) => {
  const statusEntered = Promise.withResolvers();
  const releaseStatus = Promise.withResolvers();
  const { client, state } = makeFakeHelper({
    supportsAttach: false,
    onGetStatus: async (s) => {
      if (s.statusCalls === 1) {
        statusEntered.resolve();
        await releaseStatus.promise;
      }
    },
  });
  t.after(() => api.closeMoodleVpnSession());

  const opPromise = api.withMoodleVpnFallback(async () => "done", {
    platform: "darwin",
    helperClient: client,
    mode: "helper",
    idleTimeoutMs: 60000,
    env: {},
    runtimeConfig: {},
    probe: async () => state.activeSession,
    readCredentials: async () => SAMPLE_CREDS,
    resolveCert: async () => SAMPLE_CERT,
    wait: yieldWait,
    connectTimeoutMs: 2000,
    probeIntervalMs: 10,
  });

  await statusEntered.promise;
  const closePromise = api.closeMoodleVpnSession();
  releaseStatus.resolve();

  const [opResult, closeResult] = await Promise.all([opPromise, closePromise]);
  assert.equal(opResult, "done");
  assert.deepEqual(closeResult, { stopped: true });
  assert.equal(state.stopCalls, 1);
  assert.equal(state.activeSession, false);
});

test("R3-F4: close() and closeMoodleVpnSession() let active operations finish before stopping tunnel", async (t) => {
  const { client, state } = makeFakeHelper({ supportsAttach: false });
  t.after(() => api.closeMoodleVpnSession());

  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const opPromise = api.withMoodleVpnFallback(async () => {
    entered.resolve();
    await release.promise;
    assert.equal(state.activeSession, true);
    assert.equal(state.stopCalls, 0);
    return "completed";
  }, {
    platform: "darwin",
    helperClient: client,
    mode: "helper",
    idleTimeoutMs: 60000,
    env: {},
    runtimeConfig: {},
    probe: async () => state.activeSession,
    readCredentials: async () => SAMPLE_CREDS,
    resolveCert: async () => SAMPLE_CERT,
    wait: yieldWait,
    connectTimeoutMs: 2000,
    probeIntervalMs: 10,
  });

  await entered.promise;
  const closePromise = api.closeMoodleVpnSession();
  await yieldWait();
  assert.equal(state.stopCalls, 0);

  release.resolve();
  const [opResult, closeResult] = await Promise.all([opPromise, closePromise]);
  assert.equal(opResult, "completed");
  assert.deepEqual(closeResult, { stopped: true });
  assert.equal(state.stopCalls, 1);
  assert.equal(state.activeSession, false);
});

// ---------------------------------------------------------------------------
// R3-F5: Caller-specific callbacks and mode/probe never leak across operations
// ---------------------------------------------------------------------------
test("R3-F5: pooled helper uses each caller's readCredentials dynamically", async (t) => {
  const { client, state } = makeFakeHelper({ supportsAttach: false });
  t.after(() => api.closeMoodleVpnSession());

  let firstCredCalled = false;
  let secondCredCalled = false;

  // First call: external mode with readCredentials returning null.
  await assert.rejects(
    api.withMoodleVpnFallback(async () => "never", {
      platform: "darwin",
      helperClient: client,
      mode: "external",
      env: {},
      runtimeConfig: {},
      probe: async () => false,
      readCredentials: async () => { firstCredCalled = true; return null; },
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
    }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.vpn_mode === "external"
  );
  assert.equal(firstCredCalled, false);

  // Second call on same helperClient: helper mode with valid readCredentials must run second callback and succeed.
  const res = await api.withMoodleVpnFallback(async () => "ok", {
    platform: "darwin",
    helperClient: client,
    mode: "helper",
    idleTimeoutMs: 0,
    env: {},
    runtimeConfig: {},
    probe: async () => state.activeSession,
    readCredentials: async () => { secondCredCalled = true; return SAMPLE_CREDS; },
    resolveCert: async () => SAMPLE_CERT,
    wait: yieldWait,
    connectTimeoutMs: 2000,
    probeIntervalMs: 10,
  });
  assert.equal(res, "ok");
  assert.equal(secondCredCalled, true);
  assert.equal(state.startCalls.length, 1);
});

test("R3-F5: injected helper controller honors caller-supplied vpnMode=external and probe", async (t) => {
  const { client, state } = makeFakeHelper({ supportsAttach: false });
  const controller = api.createMoodleVpnFallback({
    platform: "darwin",
    helperClient: client,
    mode: "helper",
    env: {},
    runtimeConfig: {},
    probe: async () => true,
    readCredentials: async () => SAMPLE_CREDS,
    resolveCert: async () => SAMPLE_CERT,
  });
  const launch = t.mock.method(DedicatedBrowser, "launch", assert.fail);
  const callerProbe = t.mock.fn(async () => false);

  await assert.rejects(
    api.listCourses({
      source: "moodle",
      vpnMode: "external",
      probe: callerProbe,
      vpnFallback: controller.withMoodleFallback,
    }),
    (err) => err.code === "VPN_UNAVAILABLE" && err.details.vpn_mode === "external"
  );
  assert.equal(callerProbe.mock.callCount(), 1);
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(state.statusCalls, 0);
});

// ---------------------------------------------------------------------------
// R3-F6: Malformed course-folders.json never discloses file snippet or local path via MCP
// ---------------------------------------------------------------------------
test("R3-F6: MCP get_due_items and list_items sanitize COURSE_MAP_INVALID errors", async (t) => {
  const dir = directory();
  const mapPath = path.join(dir, "course-folders.json");
  fs.writeFileSync(mapPath, '{"name": private-placeholder }');
  const prevConfigDir = process.env.UNIVERSITY_FETCH_CONFIG_DIR;
  process.env.UNIVERSITY_FETCH_CONFIG_DIR = dir;
  t.after(() => {
    process.env.UNIVERSITY_FETCH_CONFIG_DIR = prevConfigDir;
  });

  // Also provide course-sites.json so site lookup reaches loadCourseFolderConfig.
  writeJson(dir, "course-sites.json", JSON.parse(fs.readFileSync(fixtureSitesPath, "utf8")));
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("should not fetch when course map is malformed");
  });

  const { handleMessage } = createMcpHandler();
  for (const [name, args] of [
    ["get_due_items", { source: "site" }],
    ["list_items", { source: "site", course: "unmapped-code-for-map-lookup" }],
  ]) {
    const { result } = await handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    assert.equal(result.isError, true, name);
    const raw = JSON.stringify(result);
    assert.match(raw, /COURSE_MAP_INVALID/, name);
    assert.equal(raw.includes(mapPath), false, `${name} leaked map path`);
    assert.equal(raw.includes("private-pl"), false, `${name} leaked snippet`);
  }
});

// ---------------------------------------------------------------------------
// R3-F7: User global oci_vault_id beats template source vault_id; same-tier source vault_id still wins
// ---------------------------------------------------------------------------
test("R3-F7: user global oci_vault_id overrides template source vault_id while same-file source vault_id wins", (t) => {
  const dir = directory();
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: dir };
  const template = {
    version: 2,
    auth: {
      oci_vault_id: "template-global",
      credentials: {
        moodle: { username: "tmpl-user", secret_name: "tmpl-secret", vault_id: "template-source" },
      },
    },
  };
  const origRead = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) =>
    file === path.resolve("config/runtime.json") ? JSON.stringify(template) : origRead(file, ...args)
  );

  // Case 1: v2 user with global oci_vault_id only
  writeJson(dir, "runtime.json", { auth: { oci_vault_id: "user-global-v2" } });
  assert.equal(api.resolveOciVaultSourceConfig("moodle", { env }).vaultId, "user-global-v2");

  // Case 2: v1 user with global oci_vault_id and replaced secret_name without vault_id
  writeJson(dir, "runtime.json", {
    oci_vault_id: "user-global-v1",
    credentials: { moodle: { secret_name: "user-secret" } },
  });
  const resolvedV1 = api.resolveOciVaultSourceConfig("moodle", { env });
  assert.equal(resolvedV1.vaultId, "user-global-v1");
  assert.equal(resolvedV1.secretName, "user-secret");

  // Case 3: user with both global oci_vault_id and source vault_id -> source wins within same tier
  writeJson(dir, "runtime.json", {
    auth: {
      oci_vault_id: "user-global",
      credentials: { moodle: { vault_id: "user-source", secret_name: "user-secret" } },
    },
  });
  assert.equal(api.resolveOciVaultSourceConfig("moodle", { env }).vaultId, "user-source");

  // Case 4: direct in-memory runtimeConfig -> source wins within same object
  assert.equal(
    api.resolveOciVaultSourceConfig("moodle", {
      env: {},
      runtimeConfig: {
        auth: {
          oci_vault_id: "mem-global",
          credentials: { moodle: { vault_id: "mem-source", username: "u", secret_name: "s" } },
        },
      },
    }).vaultId,
    "mem-source"
  );
});

// ---------------------------------------------------------------------------
// R3-F8: Timetable and syllabus agree on catalog identity conflict even when syllabus_id & faculty are set
// ---------------------------------------------------------------------------
test("R3-F8: getTimetable and getSyllabusInfo both reject conflicting catalog identity with configured id and default faculty", async (t) => {
  const dir = directory();
  const timetablePath = writeJson(dir, "timetable.json", {
    year: 2026,
    term: "fall",
    default_faculty_code: "AK",
    classes: [{ course_code: "Z1234", course_name: "Sample", syllabus_id: 1234, weekday: 2, period: 1 }],
  });
  const listCourses = async () => ({
    courses: [{ course_code: "Z1234", course_name: "Sample (2026-秋学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] }],
  });
  const args = { timetablePath, cacheDir: dir, listCourses, year: 2026, term: "fall", date: "2026-12-22" };

  t.mock.method(globalThis, "fetch", async () => new Response(`
    <h2><span class="jp">（1件）</span></h2><ul><li class="jp">
    <a href="preview.php?no_id=8888&amp;nendo=2026&amp;gakubueng=AN">
    <h3 class="subjectTitle"><span class="jp">Sample</span></h3>
    <div class="subjectListSummary"><p><span class="item jp">授業コード</span>：Z1234</p>
    <p><span class="item jp">開講時期</span>：秋学期授業</p></div></a></li></ul>`));

  const syl = await api.getSyllabusInfo(args);
  assert.equal(syl.courses[0].error.code, "AMBIGUOUS_COURSE");

  const tt = await api.getTimetable(args);
  assert.equal(tt.classes[0].room, null);
  assert.equal(tt.classes[0].room_source, "unconfirmed");
  assert.equal(tt.classes[0].syllabus_url, null);
  assert.ok(tt.warnings.some((w) => w.code === "SYLLABUS_AMBIGUOUS"));
});

// ---------------------------------------------------------------------------
// R3-F9: Empty dynamic timetables and syllabus lookups work with no course-folders.json / no base_dir
// ---------------------------------------------------------------------------
test("R3-F9: getTimetable and getSyllabusInfo work with empty config and no course-folders.json", async (t) => {
  const dir = directory();
  const timetablePath = writeJson(dir, "timetable.json", {
    year: 2026,
    term: "fall",
    classes: [],
    overrides: [],
  });
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: dir };
  const listCourses = async () => ({
    courses: [{ course_code: "Z5678", course_name: "Dynamic (2026-秋学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] }],
  });

  // Ensure neither default user course-folders.json nor repo config/course-folders.json is seen.
  const origExists = fs.existsSync;
  const repoCourseMap = path.resolve("config/course-folders.json");
  t.mock.method(fs, "existsSync", (file) => path.resolve(String(file)) === repoCourseMap ? false : origExists(file));

  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("kodo_2=Z5678")) {
      return new Response(`
        <h2><span class="jp">（1件）</span></h2><ul><li class="jp">
        <a href="preview.php?no_id=5678&amp;nendo=2026&amp;gakubueng=AK">
        <h3 class="subjectTitle"><span class="jp">Dynamic</span></h3>
        <div class="subjectListSummary"><p><span class="item jp">授業コード</span>：Z5678</p>
        <p><span class="item jp">開講時期</span>：秋学期授業</p></div></a></li></ul>`);
    }
    return new Response(`<h2 class="subjectTitle"><span class="jp">Dynamic</span></h2>
      <table><tr><td><span class="jp">年度</span></td><td>2026</td></tr>
      <tr><td><span class="jp">授業コード</span></td><td>Z5678</td></tr>
      <tr><td><span class="jp">開講時期</span></td><td>秋学期授業</td></tr>
      <tr><td><span class="jp">教室名称</span></td><td>R202</td></tr></table>
      <h3 class="subjectSubTitle"><span class="jp">成績評価の方法と基準</span></h3><div class="subjectDetail">試験100%</div>`);
  });

  const args = { timetablePath, cacheDir: dir, listCourses, env, runtimeConfig: {}, year: 2026, term: "fall", date: "2026-12-22" };
  const tt = await api.getTimetable(args);
  assert.equal(tt.ok, true);
  assert.equal(tt.classes[0].course_code, "Z5678");
  assert.equal(tt.classes[0].room, "R202");

  const syl = await api.getSyllabusInfo({ ...args, course: "Z5678" });
  assert.equal(syl.ok, true);
  assert.equal(syl.courses[0].course_code, "Z5678");

  // Explicit missing courseMapPath still fails with COURSE_MAP_NOT_FOUND.
  await assert.rejects(
    api.getTimetable({ ...args, courseMapPath: path.join(dir, "missing.json") }),
    { code: "COURSE_MAP_NOT_FOUND" }
  );

  // Malformed default course-folders.json still fails with COURSE_MAP_INVALID.
  fs.writeFileSync(path.join(dir, "course-folders.json"), "{broken");
  await assert.rejects(api.getTimetable(args), { code: "COURSE_MAP_INVALID" });
  await assert.rejects(api.getSyllabusInfo({ ...args, course: "Z5678" }), { code: "COURSE_MAP_INVALID" });
});

// ---------------------------------------------------------------------------
// R3-F10: Site URL matching preserves pathname case and rejects duplicate normalized URLs
// ---------------------------------------------------------------------------
test("R3-F10: site URL matching is case-preserving on pathname and rejects duplicate canonical URLs", async (t) => {
  const dir = directory();
  const courseSitesPath = writeJson(dir, "sites.json", {
    courses: [
      { course_code: "U1", course_name: "Upper", course_url: "https://example.test/Upper/", parser: "logic-schedule" },
      { course_code: "U2", course_name: "Lower", course_url: "https://example.test/upper/", parser: "logic-schedule" },
    ],
  });

  t.mock.method(globalThis, "fetch", async (url) => {
    return new Response(`<table><tr><th>スライド</th></tr><tr><td><a href="${url}a.pdf">File</a></td></tr></table>`);
  });

  const lower = await api.listItems({
    source: "site",
    course: "https://EXAMPLE.TEST/upper/",
    courseSitesPath,
    manifestPath: path.join(dir, "manifest.json"),
  });
  assert.equal(lower.course.course_code, "U2");

  const dupPath = writeJson(dir, "dup-sites.json", {
    courses: [
      { course_code: "U1", course_name: "One", course_url: "https://EXAMPLE.test/same/", parser: "logic-schedule" },
      { course_code: "U2", course_name: "Two", course_url: "https://example.test/same/", parser: "logic-schedule" },
    ],
  });
  assert.throws(() => api.loadCourseSitesConfig({ courseSitesPath: dupPath }), { code: "COURSE_SITE_INVALID" });
});

// ---------------------------------------------------------------------------
// R3-F11: Missing CLI option values do not consume short flags like -h
// ---------------------------------------------------------------------------
test("R3-F11: CLI treats -h after value-taking options as help flag", () => {
  for (const argv of [
    ["list-courses", "--source", "site", "--course-sites", "-h"],
    ["get-timetable", "--faculty-code", "-h"],
  ]) {
    const res = spawnSync(process.execPath, ["bin/university-fetch.mjs", ...argv], { encoding: "utf8" });
    assert.equal(res.status, 0, `${argv.join(" ")}: ${res.stdout} ${res.stderr}`);
    assert.match(res.stdout, /^university-fetch - Read-only/);
  }
});

// ---------------------------------------------------------------------------
// R3-F12: Operational path validation across OCI python, ledger manifestPath, and course folder names
// ---------------------------------------------------------------------------
test("R3-F12: oci_python, loadLedger manifestPath, and resolveCourseFolder validate home expansion and NUL bytes", () => {
  const env = { HOME: "/caller" };

  // 1. auth.oci_python expands ~/ using env.HOME
  const oci = api.resolveOciVaultSourceConfig("webclass", {
    env,
    runtimeConfig: { auth: { oci_python: "~/bin/python" } },
  });
  assert.equal(oci.pythonBin, "/caller/bin/python");

  // 2. NUL in UNIVERSITY_FETCH_OCI_PYTHON throws RUNTIME_CONFIG_INVALID
  assert.throws(
    () => api.resolveOciVaultSourceConfig("webclass", {
      env: { ...env, UNIVERSITY_FETCH_OCI_PYTHON: "/bin/python\u0000bad" },
      runtimeConfig: {},
    }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );

  // 3. loadLedger expands ~/ and rejects NUL in explicit manifestPath
  assert.equal(api.loadLedger("~/manifest.json", { env }).path, "/caller/manifest.json");
  assert.throws(
    () => api.loadLedger("~/file\u0000x", { env }),
    { code: "RUNTIME_CONFIG_INVALID" }
  );

  // 4. NUL in mapped course folder name throws INVALID_COURSE_FOLDER
  const dir = directory();
  const courseMapPath = writeJson(dir, "course-folders.json", {
    version: 1,
    base_dir: dir,
    courses: [{ keys: ["moodle:999"], folder: "Bad\u0000Folder" }],
  });
  assert.throws(
    () => api.resolveCourseFolder({ source: "moodle", course_code: "999" }, { courseMapPath }),
    { code: "INVALID_COURSE_FOLDER" }
  );
});
}

/* === former phase1-round4.test.mjs === */
{
const SAMPLE_CREDS = { username: "sample-user", password: "sample-password" };
const SAMPLE_CERT = "a".repeat(64);
const yieldWait = () => new Promise((resolve) => setTimeout(resolve, 5));

function directory(prefix = "r4-") {
  return fs.mkdtempSync(path.join(configDir, prefix));
}

function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

function makeFakeHelper({
  supportsAttach = false,
  supportsOwnedStop = true,
  initialStatus = {},
  onGetStatus,
  onStart,
  onStop,
} = {}) {
  const state = {
    running: true,
    activeSession: false,
    daemonState: "disconnected",
    owner: null,
    statusCalls: 0,
    startCalls: [],
    stopCalls: 0,
    attachCalls: 0,
    ...initialStatus,
  };
  let activeHandle = null;

  const client = {
    socketPath: `/tmp/fake-r4-${Math.random().toString(36).slice(2)}.sock`,
    async getStatus() {
      state.statusCalls++;
      if (onGetStatus) await onGetStatus(state);
      return {
        running: state.running,
        version: "1.2.2",
        capabilities: [
          ...(supportsOwnedStop ? ["stop_owned"] : []),
          ...(supportsAttach ? ["attach"] : []),
        ],
        supportsOwnedStop,
        supportsAttach,
        supportsVaultCredentials: false,
        state: state.daemonState,
        cleanupFailed: false,
        activeSession: state.activeSession,
        owner: state.owner,
        clients: null,
        socketPath: client.socketPath,
      };
    },
    launch({ params, onStarted = () => {}, onLog = () => {}, onExit = () => {} }) {
      let alive = true;
      state.startCalls.push(params);
      const handle = {
        isAlive: () => alive,
        detach: () => { alive = false; },
        async stop() {
          state.stopCalls++;
          if (onStop) return onStop({ state, handle, exit: (c = 0) => { alive = false; onExit({ code: c }); } });
          state.activeSession = false;
          state.daemonState = "disconnected";
          state.owner = null;
          alive = false;
          onExit({ code: 0 });
          return { stopped: true };
        },
      };
      activeHandle = handle;
      queueMicrotask(() => {
        if (onStart) {
          onStart({ params, state, onStarted, onLog, onExit, handle });
        } else {
          state.activeSession = true;
          state.daemonState = "connected";
          state.owner = params.owner;
          onStarted();
          onLog("Tunnel is up and running");
        }
      });
      return handle;
    },
    async attach() {
      state.attachCalls++;
      return { attached: false, client: null, release: () => {} };
    },
  };

  return { client, state, getActiveHandle: () => activeHandle };
}

function makeIsolatedRepo(t, { runtimeTemplate, timetableTemplate } = {}) {
  const root = directory("r4-repo-");
  const coreDir = path.join(root, "src", "core");
  const layersDir = path.join(root, "src", "layers");
  const cfgDir = path.join(root, "config");
  const userDir = path.join(root, "user-config");
  fs.mkdirSync(coreDir, { recursive: true });
  fs.mkdirSync(layersDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });

  for (const name of ["runtime-config.mjs", "schema.mjs", "config.mjs", "redact.mjs", "redact-uri.mjs", "path-guard.mjs"]) {
    fs.copyFileSync(path.resolve("src/core", name), path.join(coreDir, name));
  }
  fs.symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"), "dir");
  if (runtimeTemplate !== undefined) {
    writeJson(cfgDir, "runtime.json", runtimeTemplate);
  }
  if (timetableTemplate !== undefined) {
    writeJson(cfgDir, "timetable.json", timetableTemplate);
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, coreDir, layersDir, cfgDir, userDir };
}

// ---------------------------------------------------------------------------
// R4-F1: Injected non-pooled controllers honor per-call env and runtimeConfig VPN policy
// ---------------------------------------------------------------------------
test("R4-F1: injected non-pooled controller honors per-call runtimeConfig and env external VPN policy before browser launch", async (t) => {
  const helper = makeFakeHelper();
  let browserLaunched = false;
  t.mock.method(DedicatedBrowser, "launch", async () => {
    browserLaunched = true;
    throw new Error("browser launch must not happen");
  });

  const controller = createMoodleVpnFallback({
    helperClient: helper.client,
    runtimeConfig: {},
    probe: async () => false,
    readCredentials: async () => SAMPLE_CREDS,
    resolveCert: async () => SAMPLE_CERT,
  });

  await assert.rejects(
    api.listCourses({
      source: "moodle",
      runtimeConfig: { vpn: { mode: "external" } },
      vpnFallback: controller.withMoodleFallback,
    }),
    (err) =>
      err?.code === "VPN_UNAVAILABLE" &&
      err?.details?.reason === "vpn_required" &&
      err?.details?.vpn_mode === "external"
  );
  assert.equal(browserLaunched, false);
  assert.equal(helper.state.statusCalls, 0);
  assert.equal(helper.state.startCalls.length, 0);

  await assert.rejects(
    api.listCourses({
      source: "moodle",
      env: { UNIVERSITY_FETCH_VPN_MODE: "external" },
      vpnFallback: controller.withMoodleFallback,
    }),
    (err) =>
      err?.code === "VPN_UNAVAILABLE" &&
      err?.details?.reason === "vpn_required" &&
      err?.details?.vpn_mode === "external"
  );
  assert.equal(browserLaunched, false);
  assert.equal(helper.state.statusCalls, 0);
  assert.equal(helper.state.startCalls.length, 0);
});

// ---------------------------------------------------------------------------
// R4-F2: Rejected post-launch probe in startAndWait stops and cleans up provisional handle
// ---------------------------------------------------------------------------
test("R4-F2: rejected post-launch probe during shutdown stops provisional helper handle and does not leave it alive", async () => {
  const helper = makeFakeHelper();
  const probeEntered = Promise.withResolvers();
  const probeReject = Promise.withResolvers();
  let probeCall = 0;

  const probe = () => {
    probeCall++;
    if (probeCall === 1) return Promise.resolve(false);
    probeEntered.resolve();
    return probeReject.promise;
  };

  const opPromise = withMoodleVpnFallback(
    async () => "unreachable",
    {
      helperClient: helper.client,
      probe,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      idleTimeoutMs: 5000,
    }
  );

  await probeEntered.promise;
  const closePromise = closeMoodleVpnSession();
  probeReject.reject(new Error("probe aborted"));

  await assert.rejects(opPromise, /probe aborted/);
  await closePromise;

  assert.equal(helper.state.startCalls.length, 1);
  assert.equal(helper.state.stopCalls, 1);
  assert.equal(helper.getActiveHandle().isAlive(), false);
});

// ---------------------------------------------------------------------------
// R4-F3: Shutdown and disabled retirement during an outstanding idle stop stop idle timer
// ---------------------------------------------------------------------------
test("R4-F3: close() and retireIfDisabled() during outstanding idle stop do not reschedule idle timer", async () => {
  for (const mode of ["close", "disabled"]) {
    const stopEntered = Promise.withResolvers();
    const stopRelease = Promise.withResolvers();
    let stopAttempts = 0;

    let up = false;
    const helper = makeFakeHelper({
      onStart: ({ params, state, onStarted, onLog }) => {
        state.activeSession = true;
        state.daemonState = "connected";
        state.owner = params.owner;
        up = true;
        onStarted();
        onLog("Tunnel is up and running");
      },
      onStop: async () => {
        stopAttempts++;
        if (stopAttempts === 1) {
          stopEntered.resolve();
          return stopRelease.promise;
        }
        throw new Error("unexpected retry stop");
      },
    });

    const controller = createMoodleVpnFallback({
      helperClient: helper.client,
      probe: async () => up,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      idleTimeoutMs: 5,
    });

    await controller.withMoodleFallback(async () => "ok");
    assert.equal(controller.getState().hasOwnedSession, true);

    const keepalive = setInterval(() => {}, 5);
    try {
      await stopEntered.promise;
    } finally {
      clearInterval(keepalive);
    }
    const actionPromise = mode === "close"
      ? controller.close()
      : controller.withMoodleFallback.retireIfDisabled({ runtimeConfig: { vpn: { mode: "disabled" } } });

    stopRelease.resolve({ stopped: false, reason: "session_in_use" });
    await actionPromise;

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(stopAttempts, 1, `mode=${mode} must not trigger follow-up stop`);
    assert.equal(controller.getState().timerActive, false, `mode=${mode} must stop idle timer`);
    assert.equal(controller.getState().hasOwnedSession, false, `mode=${mode} must detach cleanly`);
  }
});

// ---------------------------------------------------------------------------
// R4-F4: Fresh tunnel started during an outstanding stop does not inherit previous idleTimeoutMs
// ---------------------------------------------------------------------------
test("R4-F4: fresh tunnel started during outstanding stop uses its own idleTimeoutMs (0) instead of prior 30000ms", async () => {
  const firstStopEntered = Promise.withResolvers();
  const firstStopRelease = Promise.withResolvers();
  let stopCount = 0;

  let tunnelUp = false;
  const helper = makeFakeHelper({
    onStart: ({ params, state, onStarted, onLog }) => {
      state.activeSession = true;
      state.daemonState = "connected";
      state.owner = params.owner;
      tunnelUp = true;
      onStarted();
      onLog("Tunnel is up and running");
    },
    onStop: async ({ state, exit }) => {
      stopCount++;
      if (stopCount === 1) {
        firstStopEntered.resolve();
        await firstStopRelease.promise;
      }
      state.activeSession = false;
      state.daemonState = "disconnected";
      state.owner = null;
      exit(0);
      return { stopped: true };
    },
  });

  const probe = async () => tunnelUp;

  // Session 1 retained with idleTimeoutMs: 30000
  await withMoodleVpnFallback(
    async () => "first",
    {
      helperClient: helper.client,
      probe,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      idleTimeoutMs: 30000,
    }
  );
  assert.equal(helper.state.startCalls.length, 1);
  assert.equal(stopCount, 0);

  // Begin closing Session 1 (suspend stop ack)
  const closePromise = closeMoodleVpnSession();
  await firstStopEntered.promise;
  tunnelUp = false;

  // Start op 2 on same helper with idleTimeoutMs: 0 while first stop is still suspended
  const secondOpPromise = withMoodleVpnFallback(
    async () => "second",
    {
      helperClient: helper.client,
      probe,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      idleTimeoutMs: 0,
    }
  );

  await yieldWait();
  firstStopRelease.resolve();

  await closePromise;
  await secondOpPromise;

  assert.equal(helper.state.startCalls.length, 2);
  assert.equal(stopCount, 2, "second tunnel must stop immediately instead of inheriting 30s retention");
});

// ---------------------------------------------------------------------------
// R4-F5: Same-file mixed-schema normalization preserves source vault_id; cross-file still overrides
// ---------------------------------------------------------------------------
test("R4-F5: same-file mixed schema keeps source vault_id while cross-file user global oci_vault_id overrides template source vault_id", async (t) => {
  // 1. Single file with auth.oci_vault_id and legacy credentials.moodle.vault_id
  const singleDir = directory("r4-f5-single-");
  const singlePath = writeJson(singleDir, "runtime.json", {
    auth: { oci_vault_id: "global" },
    credentials: { moodle: { username: "sample", secret_name: "s", vault_id: "source" } },
  });
  assert.equal(
    resolveOciVaultSourceConfig("moodle", { env: { UNIVERSITY_FETCH_RUNTIME_CONFIG: singlePath } }).vaultId,
    "source"
  );

  // 2. Cross-file: template source vault_id vs user global oci_vault_id + secret_name
  const repo = makeIsolatedRepo(t, {
    runtimeTemplate: {
      auth: {
        credentials: {
          moodle: { username: "sample", secret_name: "old", vault_id: "template" },
        },
      },
    },
  });
  writeJson(repo.userDir, "runtime.json", {
    auth: { oci_vault_id: "caller" },
    credentials: { moodle: { secret_name: "new" } },
  });
  const mod = await import(`${pathToFileURL(path.join(repo.coreDir, "runtime-config.mjs")).href}?v=r4f5`);
  const resolved = mod.resolveOciVaultSourceConfig("moodle", {
    env: { UNIVERSITY_FETCH_CONFIG_DIR: repo.userDir },
  });
  assert.equal(resolved.vaultId, "caller");
  assert.equal(resolved.secretName, "new");
});

// ---------------------------------------------------------------------------
// R4-F6: Tilde-prefixed manifestPath replays pending journal before staging
// ---------------------------------------------------------------------------
test("R4-F6: fetchItems replays pending journal when manifestPath uses tilde prefix", async () => {
  const homeDir = directory("r4-f6-home-");
  const baseDir = path.join(homeDir, "materials");
  const courseDir = path.join(baseDir, "SampleCourse");
  fs.mkdirSync(courseDir, { recursive: true });
  const courseMapPath = writeJson(homeDir, "course-folders.json", {
    version: 1,
    base_dir: baseDir,
    courses: [{ folder: "SampleCourse", keys: ["webclass:Z1001"], names: ["Sample Course"] }],
  });

  const env = { HOME: homeDir };
  const resolvedManifest = path.join(homeDir, "manifest.json");
  const pendingDir = `${resolvedManifest}.pending`;
  const pendingFileName = "replayed.txt";
  const destFile = path.join(courseDir, pendingFileName);
  const content = Buffer.from("replayed pending payload", "utf8");
  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  fs.mkdirSync(pendingDir, { recursive: true });
  const stagedSlot = "0";
  fs.writeFileSync(path.join(pendingDir, stagedSlot), content);

  const ledger = loadLedger(resolvedManifest, { env });
  const pendingItemId = "wc:Z1001:000000000001";
  recordFetchedItem(ledger, {
    item_id: pendingItemId,
    source: "webclass",
    course_code: "Z1001",
    course_name: "Sample Course",
    title: "Pending Item",
    resolved_type: "single_file",
    artifacts: [{ name: pendingFileName, path: destFile, sha256, size: content.length, mime: "text/plain" }],
    actor: "test",
  });
  const tx = {
    version: 1,
    root: baseDir,
    updated_at: new Date().toISOString(),
    entries: { [pendingItemId]: ledger.entries[pendingItemId] },
    files: [{ src: stagedSlot, dest: destFile, sha256 }],
  };
  writeJson(pendingDir, "transaction.json", tx);
  assert.equal(fs.existsSync(pendingDir), true);

  // Trigger fetchItems with tilde-prefixed manifestPath
  const res = await fetchResolvedItems({
    manifestPath: "~/manifest.json",
    courseMapPath,
    env,
    resolvedItems: [
      {
        item_id: "wc:Z1001:000000000002",
        source: "webclass",
        course_code: "Z1001",
        course_name: "Sample Course",
        title: "Next Item",
        resolved_type: "single_file",
        artifacts: [{ name: "note.txt", kind: "info", inline_content: "hello", mime_hint: "text/plain" }],
      },
    ],
  });

  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(pendingDir), false, "pending journal must be replayed and cleared");
  assert.equal(fs.readFileSync(destFile, "utf8"), "replayed pending payload");
  const updated = loadLedger(resolvedManifest, { env });
  assert.ok(updated.entries[pendingItemId], "replayed entry must exist in manifest");
  assert.ok(updated.entries["wc:Z1001:000000000002"], "new entry must also exist in manifest");
  // Touch unused import check
  assert.equal(typeof saveLedger, "function");
});

// ---------------------------------------------------------------------------
// R4-F7: Unicode NFKC normalization before URL parsing must not pick the wrong site
// ---------------------------------------------------------------------------
test("R4-F7: listItems parses raw URL before NFKC normalization and selects the matching fullwidth-path site", async (t) => {
  const dir = directory("r4-f7-");
  const courseSitesPath = writeJson(dir, "course-sites.json", {
    courses: [
      {
        course_code: "SITE_ASCII",
        course_name: "ASCII Site",
        course_url: "https://example.test/ABC/",
        parser: "logic-schedule",
      },
      {
        course_code: "SITE_FW",
        course_name: "Fullwidth Site",
        course_url: "https://example.test/ＡＢＣ/",
        parser: "logic-schedule",
      },
    ],
  });

  const requestedUrls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requestedUrls.push(String(url));
    return new Response(
      `<table><tr><th>回</th><th>内容</th><th>スライド</th></tr>
       <tr><td>1 (2026/10/01)</td><td>Intro</td><td><a href="slides/01.pdf">PDF</a></td></tr></table>`,
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
    );
  });

  const res = await api.listItems({
    source: "site",
    course: "https://example.test/ＡＢＣ/",
    courseSitesPath,
    env: { UNIVERSITY_FETCH_CONFIG_DIR: dir },
  });

  assert.equal(res.course.course_code, "SITE_FW");
  assert.equal(requestedUrls.length, 1);
  assert.equal(requestedUrls[0], new URL("https://example.test/ＡＢＣ/").href);
});

// ---------------------------------------------------------------------------
// R4-F8: Repo runtime template default_faculty_code must not outrank user timetable default_faculty_code
// ---------------------------------------------------------------------------
test("R4-F8: user timetable default_faculty_code beats repo runtime template, while user runtime.json beats both", async (t) => {
  const repo = makeIsolatedRepo(t, {
    runtimeTemplate: { default_faculty_code: "REPO" },
  });
  const mod = await import(`${pathToFileURL(path.join(repo.coreDir, "runtime-config.mjs")).href}?v=r4f8`);
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: repo.userDir };

  // Build a user-tier timetable config with the shared CONFIG_TIER symbol
  const userTimetable = { default_faculty_code: "USER", classes: [], overrides: [] };
  Object.defineProperty(userTimetable, Symbol.for("university-fetch.configTier"), {
    value: "user",
    enumerable: false,
  });

  // No user runtime.json -> user timetable "USER" wins over repo template "REPO"
  assert.equal(mod.resolveDefaultFacultyCode({ timetableConfig: userTimetable, env }), "USER");

  // No user runtime.json and repo-tier timetable -> repo runtime template "REPO" wins over repo timetable
  const repoTimetable = { default_faculty_code: "RTB", classes: [], overrides: [] };
  Object.defineProperty(repoTimetable, Symbol.for("university-fetch.configTier"), {
    value: "repo",
    enumerable: false,
  });
  assert.equal(mod.resolveDefaultFacultyCode({ timetableConfig: repoTimetable, env }), "REPO");

  // User runtime.json sets "URT" -> beats user timetable "USER" and repo template "REPO"
  writeJson(repo.userDir, "runtime.json", { default_faculty_code: "URT" });
  assert.equal(mod.resolveDefaultFacultyCode({ timetableConfig: userTimetable, env }), "URT");

  // Also ensure direct exported function works normally
  assert.equal(resolveDefaultFacultyCode({ timetableConfig: { default_faculty_code: "MEM" }, env: {}, runtimeConfig: {} }), "MEM");
});

// ---------------------------------------------------------------------------
// R4-F9: Explicit missing courseMapPath is validated even when timetable has no matching semester
// ---------------------------------------------------------------------------
test("R4-F9: getTimetable and getSyllabusInfo throw COURSE_MAP_NOT_FOUND for explicit missing courseMapPath when !samePeriod", async () => {
  const dir = directory("r4-f9-");
  const timetablePath = writeJson(dir, "timetable.json", { classes: [], overrides: [] });
  const missingCourseMap = path.join(dir, "does-not-exist.json");
  const listCourses = async () => ({
    courses: [{ course_code: "Z9001", course_name: "Sample (2026-秋学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] }],
  });
  const args = {
    timetablePath,
    courseMapPath: missingCourseMap,
    cacheDir: dir,
    listCourses,
    year: 2026,
    term: "fall",
    date: "2026-12-22",
  };

  await assert.rejects(() => api.getTimetable(args), { code: "COURSE_MAP_NOT_FOUND" });
  await assert.rejects(() => api.getSyllabusInfo(args), { code: "COURSE_MAP_NOT_FOUND" });
});

// ---------------------------------------------------------------------------
// R4-F10: Catalog outage fallback in resolveTimetableSyllabus emits SYLLABUS_CATALOG_UNAVAILABLE warning
// ---------------------------------------------------------------------------
test("R4-F10: getTimetable emits SYLLABUS_CATALOG_UNAVAILABLE warning with fallback timetable on catalog 503 outage", async (t) => {
  const dir = directory("r4-f10-");
  const timetablePath = writeJson(dir, "timetable.json", {
    year: 2026,
    term: "fall",
    default_faculty_code: "AK",
    classes: [{ course_code: "Z4321", course_name: "Fallback Class", syllabus_id: 4321, weekday: 2, period: 1 }],
  });
  const listCourses = async () => ({
    courses: [{ course_code: "Z4321", course_name: "Fallback Class (2026-秋学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }] }],
  });

  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("web_search_show")) {
      return new Response("unavailable", { status: 503 });
    }
    return new Response(`
      <h2 class="subjectTitle"><span class="jp">Fallback Class</span></h2>
      <table>
        <tr><td><span class="jp">年度</span></td><td>2026</td></tr>
        <tr><td><span class="jp">授業コード</span></td><td>Z4321</td></tr>
        <tr><td><span class="jp">開講時期</span></td><td>秋学期授業</td></tr>
        <tr><td><span class="jp">教室名称</span></td><td>B301</td></tr>
      </table>
      <h3 class="subjectSubTitle"><span class="jp">成績評価の方法と基準</span></h3>
      <div class="subjectDetail">レポート100%</div>`);
  });

  const tt = await api.getTimetable({
    timetablePath,
    cacheDir: dir,
    listCourses,
    date: "2026-12-22",
  });

  assert.equal(tt.classes[0].room, "B301");
  assert.equal(tt.classes[0].room_source, "syllabus");
  assert.ok(
    tt.warnings.some((w) => w.code === "SYLLABUS_CATALOG_UNAVAILABLE" && w.fallback === "timetable" && w.course_code === "Z4321"),
    `expected SYLLABUS_CATALOG_UNAVAILABLE warning, got: ${JSON.stringify(tt.warnings)}`
  );
});

// ---------------------------------------------------------------------------
// R4-F11: Exported resolveVpnMode honors injected helperClient
// ---------------------------------------------------------------------------
test("R4-F11: resolveVpnMode returns helper when helperClient is injected directly", () => {
  assert.equal(
    resolveVpnMode({ env: {}, runtimeConfig: {}, helperClient: {}, existsSync: () => false }),
    "helper"
  );
  assert.equal(
    resolveVpnMode({ env: { UNIVERSITY_FETCH_VPN_MODE: "external" }, runtimeConfig: {}, helperClient: {}, existsSync: () => true }),
    "external"
  );
});
}
