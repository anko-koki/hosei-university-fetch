// Feature-based test suite: phase1-config-vpn.test.mjs + phase1-regressions.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import { configDir, fixtureMapPath, fixtureSitesPath, fixtureTimetablePath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as api from "../src/index.mjs";
import { DedicatedBrowser } from "../src/browser/context.mjs";
import { newsPage } from "../src/layers/faculty-news-http.mjs";
import { resolveHoppiiCacheDir } from "../src/sources/hoppii.mjs";
import { siteMaterialKey } from "../src/sources/site.mjs";
import { cached, syllabusUrl, syllabusFaculty } from "../src/layers/syllabus-catalog.mjs";
import { spawnSync } from "node:child_process";
import { fetchItems as download } from "../src/layers/fetch.mjs";
import { readWebClassRoster } from "../src/layers/syllabus.mjs";
import { createMcpHandler, MCP_TOOLS } from "../src/mcp/server.mjs";

/* === former phase1-config-vpn.test.mjs === */
{
function directory() {
  return fs.mkdtempSync(path.join(configDir, "case-"));
}

function write(dir, name, data) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

const runtimeConfig = {
  version: 2, credential_backend: "oci_vault", oci_python: "legacy", oci_vault_id: "old",
  credentials: { webclass: { username: "legacy-user", secret_name: "legacy-name" } },
  auth_circuit_breaker: { threshold: 8, cooldown_seconds: 75 },
  auth: {
    backend: "keychain", oci_python: "python3", oci_vault_id: "current",
    credentials: { webclass: { username: "sample-user", secret_name: "" } },
    circuit_breaker: { threshold: 2, cooldown_seconds: null },
  },
  browser: { transport: "pipe", port: 19300 },
  vpn: { mode: "external", socket_path: "/new", idle_timeout_ms: 456, keychain_service: "test", cert_pin_path: "~/pin" },
  vpn_mode: "disabled", vpn_socket_path: "/old", vpn_idle_timeout_ms: 123,
};
const opts = { runtimeConfig, env: {} };

test("v2 auth and browser values override v1 per field, with explicit and environment overrides", () => {
  assert.equal(api.resolveCredentialBackend(opts), "keychain");
  const env = { UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault", UNIVERSITY_FETCH_BROWSER_PORT: "19400",
    UNIVERSITY_FETCH_SSO_USERNAME: "environment", UNIVERSITY_FETCH_OCI_VAULT_ID: "env-vault" };
  assert.equal(api.resolveCredentialBackend({ runtimeConfig, env }), "oci_vault");
  assert.equal(api.resolveCredentialBackend({ runtimeConfig, env, backend: "keychain" }), "keychain");
  const source = api.resolveOciVaultSourceConfig("webclass", opts);
  assert.deepEqual(source, { source: "webclass", username: "sample-user", secretName: "legacy-name",
    pythonBin: "python3", vaultId: "current", configured: true, secretOcid: null });
  assert.deepEqual(api.resolveOciVaultSourceConfig("webclass", { runtimeConfig, env }),
    { ...source, username: "environment", vaultId: "env-vault" });
  assert.deepEqual(api.resolveBrowserConfig(opts), { transport: "pipe", port: 19300 });
  assert.deepEqual(api.resolveBrowserConfig({ runtimeConfig, env, transport: "cdp" }), { transport: "cdp", port: 19400 });
  assert.equal(api.resolveBrowserConfig({ runtimeConfig, env, port: 19500 }).port, 19500);
  const legacy = { ...runtimeConfig, auth: { backend: " ", credentials: {} } };
  assert.equal(api.resolveCredentialBackend({ runtimeConfig: legacy, env: {}, platform: "darwin" }), "oci_vault");
  assert.equal(api.resolveOciVaultSourceConfig("webclass", { runtimeConfig: legacy, env: {} }).username, "legacy-user");
});

test("circuit breaker reads nested thresholds and legacy cooldown dynamically", () => {
  const dir = directory();
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: dir, UNIVERSITY_FETCH_RUNTIME_CONFIG: path.join(dir, "runtime.json") };
  write(dir, "runtime.json", runtimeConfig);
  const breaker = api.createAuthCircuitBreaker({ env });
  assert.equal(breaker.getStatus("webclass").threshold, 2);
  assert.equal(breaker.getStatus("webclass").cooldown_seconds, 75);
  env.UNIVERSITY_FETCH_AUTH_CB_THRESHOLD = "1";
  breaker.recordFailure("webclass");
  assert.equal(breaker.getStatus("webclass").open, true);
  assert.equal(api.resolveAuthCircuitBreakerConfig({ env, threshold: 5 }).threshold, 5);
});

test("course map follows changes to config directory and preserves base precedence", t => {
  const dir = directory();
  setEnv(t, "UNIVERSITY_FETCH_CONFIG_DIR", dir);
  setEnv(t, "UNIVERSITY_FETCH_RUNTIME_CONFIG", path.join(dir, "runtime.json"));
  const repoPath = write(dir, "repo.json", { base_dir: "/repo", courses: [] });
  const get = () => api.loadCourseFolderConfig(undefined, { repoPath }).baseDir;
  assert.equal(get(), "/repo");
  write(dir, "runtime.json", { base_dir: "/runtime" });
  assert.equal(get(), "/runtime");
  // Explicit custom userPath (or null) must not silently inherit runtime.json base_dir.
  assert.equal(api.loadCourseFolderConfig(undefined, { repoPath, userPath: null }).baseDir, "/repo");
  const file = write(dir, "course-folders.json", { base_dir: "/user" });
  assert.equal(get(), "/user");
  setEnv(t, "UNIVERSITY_FETCH_BASE_DIR", "/environment");
  assert.equal(get(), "/environment");
  assert.equal(api.loadCourseFolderConfig(file).baseDir, "/user");
});

for (const [file, option, envKey, read, resolve, code, empty] of [
  ["timetable.json", "timetablePath", "UNIVERSITY_FETCH_TIMETABLE_PATH", api.readTimetableConfig, api.resolveTimetablePath, "TIMETABLE", { classes: [], overrides: [] }],
  ["course-sites.json", "courseSitesPath", "UNIVERSITY_FETCH_COURSE_SITES_PATH", api.loadCourseSitesConfig, api.resolveCourseSitesPath, "COURSE_SITE", { courses: [] }],
]) {
  test(file + " selects a single config by precedence and reports missing or invalid overrides", async () => {
    const dir = directory();
    const env = { UNIVERSITY_FETCH_CONFIG_DIR: dir, UNIVERSITY_FETCH_RUNTIME_CONFIG: path.join(dir, "runtime.json") };
    const options = { env, repoPath: path.join(dir, "repo.json") };
    assert.deepEqual(await read(options), empty);
    for (const name of ["repo.json", file, "environment.json", "explicit.json"]) {
      const selected = write(dir, name, { ...empty, name });
      if (name === "environment.json") env[envKey] = selected;
      if (name === "explicit.json") options[option] = selected;
      assert.equal(resolve(options), selected);
      assert.equal((await read(options)).name, name);
    }
    for (const value of ["{", "[]", '{"classes":false,"courses":false}']) {
      fs.writeFileSync(options[option], value);
      await assert.rejects(async () => read(options), { code: code + "_INVALID" });
    }
    fs.unlinkSync(options[option]);
    await assert.rejects(async () => read(options), { code: code + "_NOT_FOUND" });
  });
}

test("site override controls public roster, listing, resolution, material identity and verified fetch", async t => {
  const dir = directory();
  const base = "https://materials.example.test/alternate/";
  const courseSitesPath = write(dir, "custom.json", { courses: [{ course_code: "C1023", course_name: "Alternate", course_url: base, parser: "logic-schedule" }] });
  const args = { source: "site", course: "C1023", courseMapPath: fixtureMapPath, courseSitesPath, manifestPath: path.join(dir, "manifest.json") };
  t.mock.method(globalThis, "fetch", async url => {
    if (url === base) return new Response('<table><tr><th>スライド</th></tr><tr><td><a href="a.tex">File</a></td></tr></table>');
    assert.equal(url, base + "a.tex");
    return new Response("sample");
  });
  assert.equal((await api.listCourses(args)).courses[0].course_url, base);
  const item = (await api.listItems(args)).items[0];
  assert.equal(siteMaterialKey(item.url, args), "site:" + base + "a.tex");
  assert.equal(siteMaterialKey(item.url), null);
  const result = await api.resolveItems({ ...args, all: true });
  assert.equal(result.resolved[0].item_id, item.item_id);
  const fetched = await api.fetchItems({ ...args, resolvedItems: result, destRoot: dir });
  assert.equal(fetched.summary.success, 1);
});

test("cache paths respect explicit directory, environment, XDG, runtime and live changes", async t => {
  const dir = directory();
  const cfg = { cache_dir: "~/runtime" };
  const env = {};
  const get = cacheDir => api.resolveCacheDir("syllabus", { env, runtimeConfig: cfg, cacheDir });
  assert.equal(get(), path.join(os.homedir(), "runtime", "syllabus"));
  env.XDG_CACHE_HOME = "~/xdg";
  assert.equal(get(), path.join(os.homedir(), "xdg", "university-fetch", "syllabus"));
  env.UNIVERSITY_FETCH_CACHE_DIR = dir;
  assert.equal(get(), path.join(dir, "syllabus"));
  assert.equal(get("~/custom"), path.join(os.homedir(), "custom"));
  setEnv(t, "UNIVERSITY_FETCH_CACHE_DIR", dir);
  await cached(undefined, "case", "id", async () => ({ value: 1 }));
  assert.ok(fs.existsSync(path.join(dir, "syllabus", "case.json")));
  const html = fs.readFileSync(new URL("./fixtures/opac/search-book.html", import.meta.url), "utf8");
  t.mock.method(globalThis, "fetch", async () => new Response(html));
  await api.searchOpac({ query: "sample", minDelayMs: 0 });
  await newsPage(new URL("https://cis.hosei.ac.jp/news/2026/"), () => ({ items: [] }), {});
  for (const subdir of ["opac", "faculty-news"]) assert.ok(fs.readdirSync(path.join(dir, subdir)).length);
  assert.equal(resolveHoppiiCacheDir(), path.join(dir, "hoppii"));
  process.env.UNIVERSITY_FETCH_CACHE_DIR = configDir;
  assert.equal(resolveHoppiiCacheDir(), path.join(configDir, "hoppii"));
});

test("faculty is optional, validated and selected from explicit, env, runtime or timetable values", () => {
  const args = { env: {}, runtimeConfig: {} };
  assert.equal(api.resolveDefaultFacultyCode(args), null);
  assert.equal(syllabusUrl(2026, { syllabus_id: 1 }, args), null);
  args.timetableConfig = { default_faculty_code: "TT" };
  assert.equal(api.resolveDefaultFacultyCode(args), "TT");
  args.runtimeConfig.default_faculty_code = "RT";
  assert.equal(api.resolveDefaultFacultyCode(args), "RT");
  args.env.UNIVERSITY_FETCH_DEFAULT_FACULTY_CODE = "ENV";
  assert.equal(api.resolveDefaultFacultyCode(args), "ENV");
  assert.equal(api.resolveDefaultFacultyCode({ ...args, facultyCode: "ARG" }), "ARG");
  assert.match(syllabusUrl(2026, { syllabus_id: 1, syllabus_faculty: "ROW" }, args), /gakubueng=ROW/);
  assert.match(syllabusUrl(2026, { syllabus_id: 1, syllabus_faculty: "  " }, args), /gakubueng=ENV/);
  assert.throws(() => api.resolveDefaultFacultyCode({ ...args, facultyCode: "../invalid" }), { code: "INVALID_ARGUMENT" });
});

test("VPN migration detects configured or existing sockets and honors explicit modes", () => {
  const bare = { env: {}, runtimeConfig: {}, existsSync: () => false };
  assert.equal(api.resolveVpnMode(bare), "external");
  assert.equal(api.resolveVpnMode({ ...bare, existsSync: () => true }), "helper");
  assert.equal(api.resolveVpnMode({ ...bare, socketPath: "/custom" }), "helper");
  assert.equal(api.resolveVpnMode({ ...bare, runtimeConfig: { vpn_socket_path: "/old" } }), "helper");
  assert.equal(api.resolveVpnMode({ ...bare, env: { HOPPI_VPN_SOCKET_PATH: "/env" } }), "helper");
  assert.equal(api.resolveVpnMode(opts), "external");
  const env = { UNIVERSITY_FETCH_VPN_MODE: "disabled", UNIVERSITY_FETCH_VPN_SOCKET_PATH: "/env" };
  assert.equal(api.isMoodleEnabled({ runtimeConfig, env }), false);
  assert.equal(api.resolveVpnMode({ runtimeConfig, env, mode: "helper" }), "helper");
  assert.equal(api.resolveVpnMode({ runtimeConfig, env: { UNIVERSITY_FETCH_VPN_MODE: "EXTERNAL" } }), "external");
  assert.throws(() => api.resolveVpnMode({ ...opts, mode: "auto" }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => api.resolveVpnMode({ ...opts, mode: 123 }), { code: "INVALID_ARGUMENT" });
  assert.equal(api.resolveVpnSocketPath(opts), "/new");
  assert.equal(api.resolveVpnSocketPath({ runtimeConfig, env }), "/env");
  assert.equal(api.resolveVpnSocketPath({ runtimeConfig, env, socketPath: "/arg" }), "/arg");
  assert.equal(api.resolveVpnKeychainService(opts), "test");
  assert.equal(api.resolveVpnCertPinPath(opts), path.join(os.homedir(), "pin"));
  assert.equal(api.createMoodleVpnFallback(opts).getState().idleTimeoutMs, 456);
  assert.equal(api.resolveVpnIdleTimeoutConfig({ ...opts, idleTimeoutMs: 0 }), 0);
  const legacy = { ...opts, runtimeConfig: { ...runtimeConfig, vpn: { mode: "", socket_path: null } } };
  assert.equal(api.resolveVpnMode(legacy), "disabled");
  assert.equal(api.resolveVpnSocketPath(legacy), "/old");
  assert.equal(api.resolveVpnIdleTimeoutConfig(legacy), 123);
});

function vpnError(mode, reason) {
  return error => {
    assert.equal(error.code, "VPN_UNAVAILABLE");
    assert.equal(error.details.reason, reason);
    assert.equal(error.details.vpn_mode, mode);
    assert.equal(error.details.moodle_host, api.MOODLE_HOST);
    assert.ok(error.details.remediation);
    return true;
  };
}

test("external VPN bypasses helper and route inspection, rechecks network failures only", async () => {
  const probes = [true, true, true, false, false];
  const vpn = api.createMoodleVpnFallback({ mode: "external", probe: async () => probes.shift(),
    helperClient: { getStatus: assert.fail }, routeCommand: assert.fail });
  assert.equal(await vpn.withMoodleFallback(() => 42), 42);
  await assert.rejects(vpn.withMoodleFallback(() => { throw new Error("parse"); }), /parse/);
  const required = vpnError("external", "vpn_required");
  await assert.rejects(vpn.withMoodleFallback(() => { throw new Error("ETIMEDOUT"); }), required);
  await assert.rejects(vpn.withMoodleFallback(assert.fail), required);
  assert.equal(probes.length, 0);
});

test("VPN controller reads live mode and disabled requests stop before any browser or probe", async t => {
  const env = { UNIVERSITY_FETCH_VPN_MODE: "external" };
  const probe = t.mock.fn(async () => true);
  const vpn = api.createMoodleVpnFallback({ env, runtimeConfig: {}, probe });
  await vpn.withMoodleFallback(() => true);
  env.UNIVERSITY_FETCH_VPN_MODE = "disabled";
  setEnv(t, "UNIVERSITY_FETCH_VPN_MODE", "disabled");
  const launch = t.mock.method(DedicatedBrowser, "launch", assert.fail);
  const disabled = vpnError("disabled", "moodle_disabled");
  await assert.rejects(vpn.withMoodleFallback(assert.fail), disabled);
  for (const call of [api.listCourses, api.listItems, api.resolveItems, api.openManualLoginBrowser,
    api.getDueItems, api.sweepDueText, api.diffTasks, api.getCourseUpdates]) {
    await assert.rejects(call({ source: "moodle", course: "sample", all: true, notion_tasks: [] }), disabled);
  }
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(probe.mock.callCount(), 1);
  await assert.rejects(api.resolveItems({ source: "all", course: "sample", all: true }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(api.enabledSources("all", api.LMS_SOURCES), ["webclass"]);
  const reader = { roster: async () => ({ courses: [], warnings: [] }) };
  const updates = await api.getCourseUpdates({ courseMapPath: fixtureMapPath }, { readers: { webclass: reader, site: reader } });
  assert.deepEqual(updates.coverage.map(c => c.source), ["webclass", "site"]);
});

function dynamicOptions(config) {
  const dir = directory();
  const timetablePath = write(dir, "custom.json", { year: 2026, term: "fall", ...config });
  const listCourses = async () => ({ courses: [{
    course_code: "Z1234", course_name: "Sample (2026-秋学期-火1)", schedule_slots: [{ weekday: 2, period: 1 }],
  }] });
  return { timetablePath, courseMapPath: fixtureMapPath, cacheDir: dir, listCourses, year: 2026, term: "fall", date: "2026-12-22" };
}

const entry = { course_code: "Z1234", course_name: "Sample", syllabus_id: 1234, weekday: 2, period: 1 };
for (const config of [{}, { default_faculty_code: "AK" },
  { classes: [{ ...entry, syllabus_id: undefined, syllabus_faculty: "AK" }] }, { classes: [], overrides: [], calendar: {} }, { classes: [entry], calendar: { no_classes: [] } }]) {
  test("dynamic timetable and syllabus resolve catalog faculty with " + JSON.stringify(config), async t => {
    const args = dynamicOptions(config);
    const fetch = t.mock.method(globalThis, "fetch", async url => {
      if (url.includes("kodo_2=Z1234")) return new Response(`
        <h2><span class="jp">（1件）</span></h2><ul><li class="jp">
        <a href="preview.php?no_id=1234&amp;nendo=2026&amp;gakubueng=AN">
        <h3 class="subjectTitle"><span class="jp">Sample</span></h3>
        <div class="subjectListSummary"><p><span class="item jp">授業コード</span>：Z1234</p>
        <p><span class="item jp">開講時期</span>：秋学期授業</p></div></a></li></ul>`);
      assert.match(url, /gakubueng=AN/);
      return new Response(`<h2 class="subjectTitle"><span class="jp">Sample</span></h2>
        <table>${Object.entries({ 年度: 2026, 授業コード: "Z1234", 開講時期: "秋学期授業", 教室名称: "R1" })
          .map(([k, v]) => '<tr><td><span class="jp">' + k + '</span></td><td>' + v + '</td></tr>').join("")}</table>
        <h3 class="subjectSubTitle"><span class="jp">授業計画</span></h3><div class="subjectDetail">Sample</div>`);
    });
    const schedule = await api.getTimetable(args);
    assert.equal(schedule.schedule_source, "webclass");
    if (config.classes?.[0]?.syllabus_faculty) {
      assert.ok(schedule.warnings.some(w => w.code === "SYLLABUS_AMBIGUOUS"));
      assert.equal((await api.getSyllabusInfo(args)).courses[0].error.code, "AMBIGUOUS_COURSE");
      const explicit = await api.getSyllabusInfo({ ...args, course: "Z1234", syllabus_id: 1234, faculty_code: "AN" });
      assert.equal(explicit.courses[0].faculty_code, "AN");
      return;
    }
    assert.equal(schedule.classes[0].room, "R1");
    const syllabus = await api.getSyllabusInfo(args);
    assert.equal(syllabus.courses[0].faculty_code, "AN");
    assert.equal(syllabus.courses[0].resolution, "catalog");
    assert.equal(fetch.mock.callCount(), 2);
  });
}

test("a timetable ID with unknown faculty cannot be used during a catalog outage", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const result = await api.getSyllabusInfo(dynamicOptions({ classes: [entry] }));
  assert.equal(result.courses[0].error.code, "SYLLABUS_UNAVAILABLE");
  assert.equal(result.courses[0].source_url, null);
  assert.equal(fetch.mock.callCount(), 1);
});

test("timetable rejects a unique catalog result that conflicts with a configured ID", async t => {
  const args = dynamicOptions({ classes: [entry] });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(`
    <h2><span class="jp">（1件）</span></h2><ul><li class="jp">
    <a href="preview.php?no_id=8888&amp;nendo=2026&amp;gakubueng=AN">
    <h3 class="subjectTitle"><span class="jp">Sample</span></h3>
    <div class="subjectListSummary"><p><span class="item jp">授業コード</span>：Z1234</p>
    <p><span class="item jp">開講時期</span>：秋学期授業</p></div></a></li></ul>`));
  const result = await api.getTimetable(args);
  assert.equal(result.classes[0].syllabus_url, null);
  assert.ok(result.warnings.some(w => w.code === "SYLLABUS_AMBIGUOUS"));
  assert.equal(fetch.mock.callCount(), 1);
});
}

/* === former phase1-regressions.test.mjs === */
{
const directory = () => fs.mkdtempSync(path.join(configDir, "case-"));
function write(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}
const invalid = { code: "RUNTIME_CONFIG_INVALID" };
const vpnError = mode => error => error.code === "VPN_UNAVAILABLE" && error.details.vpn_mode === mode;

test("Linux credential writes ignore a local Keychain setting when an isolated runtime is supplied", t => {
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: directory() };
  write(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json", { auth: { backend: "keychain" } });
  const exec = t.mock.fn(assert.fail);
  const args = { platform: "linux", env, runtimeConfig: {}, exec };
  assert.throws(() => api.saveCredentials("webclass", "sample", "dummy", args), { code: "UNSUPPORTED_OPERATION" });
  assert.throws(() => api.deleteCredentials("webclass", args), { code: "UNSUPPORTED_OPERATION" });
  assert.equal(exec.mock.callCount(), 0);
});

test("timetable and cache paths reject traversal and malformed identities before retrieval", async () => {
  const dir = directory();
  for (const row of [{ course_code: "../bad" }, { course_code: ["A1234"] }, { syllabus_faculty: "../../bad" },
    { syllabus_faculty: false }, ...[0, -1, 1.5, "5", 2 ** 54].map(syllabus_id => ({ syllabus_id }))]) {
    const timetablePath = write(dir, "map", { classes: [{ course_code: "A1234", ...row }] });
    await assert.rejects(api.readTimetableConfig({ timetablePath }), { code: "TIMETABLE_INVALID" });
  }
  const timetablePath = write(dir, "map", { overrides: [{ course_code: "../bad" }] });
  await assert.rejects(api.readTimetableConfig({ timetablePath }), { code: "TIMETABLE_INVALID" });
  assert.throws(() => syllabusFaculty({ syllabus_faculty: "../bad" }), { code: "INVALID_ARGUMENT" });
  for (const key of ["../bad", "foo..bar", "/tmp/out", "a\\b", "a/b", ".", ""]) {
    await assert.rejects(cached(dir, key, "id", assert.fail), { code: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(fs.readdirSync(dir), ["map"]);
});

test("explicit VPN policy outranks both client and socket injection", async t => {
  for (const mode of ["external", "disabled"]) {
    for (const options of [{ env: { UNIVERSITY_FETCH_VPN_MODE: mode }, runtimeConfig: {} }, { runtimeConfig: { vpn: { mode } } },
      { runtimeConfig: { vpn_mode: mode } }]) {
      for (const helper of [{ helperClient: { getStatus: assert.fail } }, { socketPath: "/unused.sock" }]) {
        const probe = t.mock.fn(async () => false);
        const vpn = api.createMoodleVpnFallback({ ...options, ...helper, probe });
        await assert.rejects(vpn.withMoodleFallback(assert.fail), vpnError(mode));
        assert.equal(probe.mock.callCount(), Number(mode === "external"));
      }
    }
  }
  assert.equal(api.resolveVpnMode({ env: {}, runtimeConfig: {}, hasHelperClient: true }), "helper");
});

test("explicit external Moodle preflight runs before any browser or manual login state changes", async t => {
  const launch = t.mock.method(DedicatedBrowser, "launch", assert.fail);
  const profileDir = path.join(directory(), "missing");
  const probe = t.mock.fn(async () => { throw new Error("private probe failure"); });
  const args = { source: "moodle", course: "501", all: true, profileDir, probe,
    env: { UNIVERSITY_FETCH_CONFIG_DIR: configDir }, runtimeConfig: { vpn: { mode: "external" } }, notion_tasks: [] };
  for (const run of [api.listCourses, api.listItems, api.resolveItems, api.getDueItems, api.sweepDueText,
    api.diffTasks, api.getCourseUpdates, api.openManualLoginBrowser]) {
    await assert.rejects(run(args), vpnError("external"));
  }
  assert.equal(probe.mock.callCount(), 8);
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(fs.existsSync(profileDir), false);
});

test("explicit Moodle failures propagate, mixed scans retain only public VPN fields", async t => {
  const error = api.moodleUnavailable("external");
  error.details.private = "hidden-value";
  const fail = async () => { throw error; };
  t.mock.method(DedicatedBrowser, "launch", async () => ({
    guard: { audit: {} }, close: async () => {}, withPage: async () => ({ courses: [], warnings: [] }),
  }));
  const args = { source: "moodle", vpnFallback: fail };
  for (const run of [api.getDueItems, api.getCourseUpdates]) await assert.rejects(run(args), e => e === error);
  const mixed = { ...args, source: "all", year: 2026, term: "fall" };
  const results = [await api.listCourses(mixed), await api.getCourseUpdates({ ...mixed, course: "missing" }),
    await api.getDueItems(mixed)];
  for (const result of results) {
    for (const rows of [result.warnings, result.coverage].filter(Boolean)) {
      const row = rows.find(r => r.source === "moodle");
      for (const key of ["reason", "vpn_mode", "moodle_host", "remediation"]) assert.equal(row[key], error.details[key]);
    }
    assert.doesNotMatch(JSON.stringify(result), /hidden-value/);
  }
});

test("disabled Moodle blocks every fetch path before map, ledger, destination or downloader access", async t => {
  const launch = t.mock.method(DedicatedBrowser, "launch", assert.fail);
  const downloader = t.mock.fn(assert.fail);
  const missing = path.join(directory(), "missing");
  const args = { destRoot: missing, courseMapPath: missing, manifestPath: missing, downloader,
    env: {}, runtimeConfig: { vpn: { mode: "disabled" } } };
  const refs = [{ item_id: "wc:C1011:aaaaaaaaaaaa", source: "webclass" }, { item_id: "md:501:bbbbbbbbbbbb", source: "moodle" }];
  for (const run of [api.fetchItems, download]) {
    for (const resolvedItems of [refs.slice(1), refs, { resolved: refs }]) {
      await assert.rejects(run({ ...args, resolvedItems }), vpnError("disabled"));
    }
  }
  assert.equal(launch.mock.callCount() + downloader.mock.callCount(), 0);
  assert.equal(fs.existsSync(missing), false);
});

test("MCP rejects local configuration arguments on every tool", async () => {
  const { handleMessage } = createMcpHandler();
  for (const { name } of MCP_TOOLS) {
    for (const key of ["env", "runtimeConfig", "courseMapPath", "timetablePath", "courseSitesPath", "cacheDir", "profileDir", "manifestPath"]) {
      const { result } = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { [key]: "untrusted" } } });
      assert.equal(result.isError, true, name + " " + key);
      assert.match(result.content[0].text, /INVALID_ARGUMENT/);
    }
  }
});

test("OCI selectors do not combine fields from separate priority tiers", () => {
  const runtimeConfig = { auth: { credentials: { webclass: { secret_name: "new" } } },
    credentials: { webclass: { secret_ocid: "legacy" } } };
  const get = env => {
    const { secretName, secretOcid } = api.resolveOciVaultSourceConfig("webclass", { env, runtimeConfig });
    return [secretName, secretOcid];
  };
  assert.deepEqual(get({}), ["new", null]);
  const env = { UNIVERSITY_FETCH_SSO_SECRET_OCID: "sso" };
  assert.deepEqual(get(env), [null, "sso"]);
  assert.deepEqual(get({ ...env, UNIVERSITY_FETCH_WEBCLASS_SECRET_NAME: "first" }), ["first", null]);
});

test("runtime files distinguish missing, malformed and unreadable and merge nested defaults", t => {
  const dir = directory();
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: dir };
  const configPath = path.join(dir, "runtime.json");
  assert.deepEqual(api.loadRuntimeConfig({ configPath }), { path: configPath, exists: false, data: {} });
  assert.throws(() => api.loadRuntimeConfig({ configPath: dir }), invalid);
  for (const value of ["null", "[]", "false", '{"private-token":']) {
    fs.writeFileSync(configPath, value);
    assert.throws(() => api.loadRuntimeConfig({ env }), e => e.code === invalid.code && !e.message.includes("private-token"));
  }
  const user = { browser: { port: 21111 }, auth: { credentials: { webclass: { username: "sample" } } }, vpn: { idle_timeout_ms: 0 } };
  write(dir, "runtime.json", user);
  const template = { browser: { transport: "pipe" }, auth: { credentials: { webclass: { secret_name: "name" },
    moodle: { username: "other" } }, circuit_breaker: { threshold: 4 } }, vpn: { mode: "disabled" } };
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => file === path.resolve("config/runtime.json") ? JSON.stringify(template) : read(file, ...args));
  const { data } = api.loadRuntimeConfig({ env });
  assert.deepEqual(data.browser, { transport: "pipe", port: 21111 });
  assert.deepEqual(data.auth.credentials.webclass, { username: "sample", secret_name: "name" });
  assert.equal(data.auth.credentials.moodle.username, "other");
  assert.equal(data.auth.circuit_breaker.threshold, 4);
  assert.deepEqual(data.vpn, { mode: "disabled", idle_timeout_ms: 0 });
  assert.deepEqual(api.loadRuntimeConfig({ env: { UNIVERSITY_FETCH_RUNTIME_CONFIG: configPath } }).data, user);
});

test("library configuration scopes user maps, state, browser arguments and enrollment caches", async t => {
  const cache_dir = directory();
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: directory() };
  const runtimeConfig = { cache_dir };
  const options = { env, runtimeConfig, year: 2026, term: "fall", port: 22666, headed: true };
  const listCourses = t.mock.fn(async () => ({ courses: [] }));
  for (const dir of [env.UNIVERSITY_FETCH_CONFIG_DIR, directory()]) {
    env.UNIVERSITY_FETCH_CONFIG_DIR = dir;
    write(dir, "course-folders.json", { version: 1, courses: [], base_dir: dir });
    write(dir, "course-sites.json", { courses: [] });
    assert.equal(api.loadCourseFolderConfig(undefined, options).baseDir, dir);
    assert.deepEqual((await api.listCourses({ ...options, source: "site" })).courses, []);
    assert.equal(api.loadLedger(undefined, options).path, path.join(dir, "manifest.json"));
    assert.equal(api.resolveSnapshotDir(env), path.join(dir, "course-snapshots"));
    for (const profileDir of [undefined, path.join(dir, "profile")]) {
      const args = { ...options, profileDir, listCourses };
      assert.equal((await readWebClassRoster(args)).cache, "miss");
      assert.equal((await readWebClassRoster(args)).cache, "hit");
      assert.deepEqual(listCourses.mock.calls.at(-1).arguments[0], { source: "webclass", profileDir, port: 22666, headed: true, env, runtimeConfig });
    }
  }
  assert.equal(listCourses.mock.callCount(), 4);
  assert.equal(fs.readdirSync(path.join(cache_dir, "syllabus")).length, 4);
});

test("synthetic config and cache roots are isolated", () => {
  const read = file => JSON.parse(fs.readFileSync(file));
  assert.deepEqual(read(process.env.UNIVERSITY_FETCH_RUNTIME_CONFIG), {});
  assert.equal(process.env.UNIVERSITY_FETCH_CACHE_DIR, path.join(configDir, "cache"));
  for (const key of ["HOPPI_VPN_SOCKET_PATH", "OCI_VAULT_ID", "XDG_CACHE_HOME"]) assert.equal(process.env[key], undefined);
  const keys = read(fixtureMapPath).courses.flatMap(c => c.keys);
  assert.ok(keys.every(key => /^(?:moodle:50[1-9]|(?:webclass|site):C10\d{2})$/.test(key)));
  assert.ok(read(fixtureSitesPath).courses.every(c => new URL(c.course_url).hostname.endsWith(".example.test")));
  assert.ok(read(fixtureTimetablePath).classes.every(c => /^C10\d{2}$/.test(c.course_code) &&
    (!c.syllabus_id || /^91000\d{2}$/.test(c.syllabus_id)) && (!c.faculty_room || !/^W/.test(c.faculty_room))));
});

test("runtime paths, browser transport and ports are validated operationally", () => {
  for (const runtimeConfig of [{ base_dir: 1 }, { cache_dir: [] }, { vpn: { cert_pin_path: {} } }, { vpn: { socket_path: false } },
    { vpn: { keychain_service: [] } }, { auth: { oci_python: 1 } }, { browser: { transport: "invalid" } }]) {
    assert.throws(() => api.resolveBrowserConfig({ runtimeConfig }), invalid);
  }
  for (const port of [0, 65536, 1.5, true, NaN, Infinity, "invalid"]) {
    assert.throws(() => api.resolveBrowserConfig({ port }), { code: "INVALID_ARGUMENT" });
    assert.throws(() => api.resolveBrowserConfig({ env: { UNIVERSITY_FETCH_BROWSER_PORT: port }, runtimeConfig: {} }), invalid);
    assert.throws(() => api.resolveBrowserConfig({ runtimeConfig: { browser: { port } } }), invalid);
  }
  assert.deepEqual(api.resolveBrowserConfig({ transport: " PIPE ", port: "65535" }), { transport: "pipe", port: 65535 });
});

test("site codes round-trip exactly and parsers must exist", () => {
  const dir = directory();
  const site = JSON.parse(fs.readFileSync(fixtureSitesPath)).courses[0];
  for (const courses of [[site, { ...site, course_code: site.course_code.toLowerCase() }], [{ ...site, course_code: "bad/code" }],
    [{ ...site, parser: ["logic-schedule"] }], [{ ...site, parser: "unknown" }]]) {
    const courseSitesPath = write(dir, "sites", { courses });
    assert.throws(() => api.loadCourseSitesConfig({ courseSitesPath }), { code: "COURSE_SITE_INVALID" });
  }
});

test("CLI forwards browser flags to due scans, task comparisons and timetable enrollment reads", () => {
  const dir = directory();
  const preload = path.join(dir, "mock.mjs");
  const context = new URL("../src/browser/context.mjs", import.meta.url).href;
  fs.writeFileSync(preload, `
    import { DedicatedBrowser } from ${JSON.stringify(context)};
    DedicatedBrowser.launch = async ({ port, profileDir, headed }) => {
      process.stderr.write(JSON.stringify({ port, profileDir, headed }));
      throw new Error("browser intercepted");
    };
    globalThis.fetch = async () => { throw new Error("offline"); };
  `);
  for (const command of ["get-due-items", "sweep-due-text", "diff-tasks", "get-timetable"]) {
    const profileDir = path.join(dir, command);
    const extra = command === "get-timetable" ? ["--date", "2026-12-22"] : ["--source", "webclass"];
    if (command === "diff-tasks") extra.push("--input", "-");
    const result = spawnSync(process.execPath, ["--import", preload, "bin/university-fetch.mjs", command,
      ...extra, "--browser-port", "23456", "--profile-dir", profileDir, "--headed"], { input: "[]", encoding: "utf8" });
    assert.ok(result.stderr.includes(JSON.stringify({ port: 23456, profileDir, headed: true })), command + result.stderr);
  }
});

test("invalid host port leaves imports usable and fails when resolving browser settings", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DEFAULT_BROWSER_PORT, resolveBrowserConfig } from "./src/index.mjs";
    console.log(DEFAULT_BROWSER_PORT);
    try { resolveBrowserConfig(); } catch (error) { console.log(error.code); }
  `], { env: { ...process.env, UNIVERSITY_FETCH_BROWSER_PORT: "bad" }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "19222\nRUNTIME_CONFIG_INVALID");
});

test("user aliases override nested template fields and replace secret selectors as a unit", t => {
  const dir = directory();
  const env = { UNIVERSITY_FETCH_CONFIG_DIR: dir };
  const template = { auth: { backend: "keychain", oci_python: "old", oci_vault_id: "old",
    credentials: { moodle: { secret_ocid: "template", username: "user" } },
    circuit_breaker: { threshold: 9, cooldown_seconds: 45 } },
    vpn: { mode: "helper", socket_path: "/template", idle_timeout_ms: 100 } };
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) =>
    file === path.resolve("config/runtime.json") ? JSON.stringify(template) : read(file, ...args));
  write(dir, "runtime.json", { credential_backend: "oci_vault", oci_python: "new", oci_vault_id: "vault",
    credentials: { moodle: { secret_name: "mine" } }, auth_circuit_breaker: { threshold: 2 },
    vpn_mode: "disabled", vpn_socket_path: "/local", vpn_idle_timeout_ms: 0, vpn: { mode: " " } });
  assert.equal(api.resolveCredentialBackend({ env }), "oci_vault");
  assert.deepEqual(api.resolveAuthCircuitBreakerConfig({ env }), { threshold: 2, cooldownSeconds: 45 });
  assert.deepEqual(api.loadRuntimeConfig({ env }).data.vpn, { mode: "disabled", socket_path: "/local", idle_timeout_ms: 0 });
  assert.deepEqual(api.resolveOciVaultSourceConfig("moodle", { env }), { source: "moodle", username: "user",
    pythonBin: "new", secretOcid: null, secretName: "mine", vaultId: "vault", configured: true });
  write(dir, "runtime.json", { auth: { credentials: { moodle: { secret_name: "nested" } } } });
  assert.deepEqual(api.loadRuntimeConfig({ env }).data.auth.credentials.moodle, { username: "user", secret_name: "nested" });
  template.auth.credentials.moodle = { secret_name: "old" };
  write(dir, "runtime.json", { auth: { credentials: { moodle: { secret_ocid: "selected" } } } });
  assert.deepEqual(api.loadRuntimeConfig({ env }).data.auth.credentials.moodle, { secret_ocid: "selected" });
});

test("isolated home controls state, cache, VPN and course folder paths", () => {
  const env = { HOME: " /caller " };
  assert.equal(api.resolveConfigDir(env), "/caller/.config/university-fetch");
  assert.equal(api.resolveManifestPath(env), "/caller/.config/university-fetch/manifest.json");
  assert.equal(api.resolveManifestPath({ ...env, UNIVERSITY_FETCH_MANIFEST_PATH: "~/ledger" }), "/caller/ledger");
  assert.equal(api.resolveCacheDir("sub", { env, runtimeConfig: {} }), "/caller/.cache/university-fetch/sub");
  assert.equal(api.resolveCacheDir("sub", { env, runtimeConfig: { cache_dir: "~/my-cache" } }), "/caller/my-cache/sub");
  assert.equal(api.resolveVpnSocketPath({ env, runtimeConfig: {}, socketPath: "~/socket" }), "/caller/socket");
  assert.equal(api.resolveVpnCertPinPath({ env, runtimeConfig: {} }), "/caller/.config/university-fetch/vpn-config.json");
  const dir = directory();
  const courseMapPath = write(dir, "course-folders.json", { version: 1, base_dir: "~/files",
    courses: [{ keys: ["moodle:567"], folder: "Custom" }] });
  const options = { env: { ...env, UNIVERSITY_FETCH_CONFIG_DIR: dir }, runtimeConfig: {} };
  assert.equal(api.loadCourseFolderConfig(courseMapPath, options).baseDir, "/caller/files");
  const course = { source: "moodle", course_code: "567" };
  assert.equal(api.resolveCourseFolder(course, options).dest_dir, "/caller/files/Custom");
  assert.equal(api.resolveCourseFolder(course, { ...options, destRoot: "~/alternate" }).dest_dir, "/caller/alternate/Custom");
});

test("invalid paths and credential leaves fail before use for both schema versions", () => {
  const bad = "bad\0path";
  assert.throws(() => api.expandHomePath(bad), invalid);
  assert.throws(() => api.resolveHomeDir({ HOME: bad }), invalid);
  for (const runtimeConfig of [{ base_dir: bad }, { cache_dir: bad }, { vpn_socket_path: bad },
    { vpn: { socket_path: bad } }, { vpn: { cert_pin_path: bad } }, { auth: { oci_python: bad } },
    { oci_python: bad }, { auth: { oci_vault_id: {} } }, { oci_vault_id: 1 }]) {
    assert.throws(() => api.resolveVpnMode({ runtimeConfig }), invalid);
  }
  for (const source of ["moodle", "webclass"]) {
    for (const key of ["username", "secret_ocid", "secret_name", "vault_id"]) {
      const row = { credentials: { [source]: { [key]: {} } } };
      for (const runtimeConfig of [row, { auth: row }]) {
        assert.throws(() => api.resolveOciVaultSourceConfig(source, { runtimeConfig }), invalid);
      }
    }
  }
});

test("MCP configuration errors disclose neither malformed site contents nor paths", async t => {
  const file = path.join(directory(), "course-sites.json");
  fs.writeFileSync(file, "private-roster-fragment");
  process.env.UNIVERSITY_FETCH_COURSE_SITES_PATH = file;
  t.after(() => delete process.env.UNIVERSITY_FETCH_COURSE_SITES_PATH);
  const { result } = await createMcpHandler().handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "list_courses", arguments: { source: "site" } } });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /COURSE_SITE_INVALID/);
  assert.ok(!JSON.stringify(result).includes(file));
  assert.doesNotMatch(JSON.stringify(result), /private-roster-fragment/);
});

test("site codes outrank names and ambiguous names and mappings fail before fetching", async t => {
  const dir = directory();
  const courses = ["A", "B"].map((course_code, i) => ({ course_code, course_name: i ? "Second" : "B",
    course_url: `https://courses.example.test/${course_code}/`, parser: "logic-schedule" }));
  const courseSitesPath = write(dir, "sites", { courses });
  const courseMapPath = write(dir, "map", { base_dir: dir, courses: [{ keys: ["site:A", "site:B", "webclass:W"] }] });
  const args = { source: "site", courseSitesPath, courseMapPath };
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response('<table><tr><th>スライド</th></tr><tr><td><a href="a.tex">File</a></td></tr></table>'));
  assert.equal((await api.listItems({ ...args, course: "B" })).items[0].course_code, "B");
  courses[0].course_name = "Second";
  write(dir, "sites", { courses });
  for (const course of ["second", "W"]) {
    await assert.rejects(api.listItems({ ...args, course }), { code: "AMBIGUOUS_COURSE" });
  }
  assert.equal(fetch.mock.callCount(), 1);
});

test("resolver-only VPN settings never read ambient runtime files", t => {
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (String(file).endsWith("runtime.json")) assert.fail("unexpected runtime file read");
    return read(file, ...args);
  });
  const env = { UNIVERSITY_FETCH_VPN_MODE: "disabled" };
  assert.equal(api.resolveVpnMode({ env, runtimeConfig: {} }), "disabled");
  assert.equal(api.resolveCredentialBackend({ env, runtimeConfig: {}, platform: "linux" }), "none");
  assert.equal(api.resolveCredentialBackend({ env: { ...env, UNIVERSITY_FETCH_CREDENTIAL_BACKEND: "oci_vault" }, runtimeConfig: {}, platform: "linux" }), "oci_vault");
});
}
