import { configDir, fixtureMapPath } from "./fixtures/config-fixtures.mjs";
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
import { cached, syllabusUrl } from "../src/layers/syllabus-catalog.mjs";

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
