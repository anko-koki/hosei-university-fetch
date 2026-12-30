import { configDir, fixtureSitesPath } from "./fixtures/config-fixtures.mjs";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import * as api from "../src/index.mjs";
import { DedicatedBrowser } from "../src/browser/context.mjs";
import { prepareSources } from "../src/core/vpn.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";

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
