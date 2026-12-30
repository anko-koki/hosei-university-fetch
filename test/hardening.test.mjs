import { fixtureMapPath } from "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import crypto from "node:crypto";
import { auditedRequest, authorizeRequest, createAudit, installReadOnlyRouteGuard } from "../src/core/safety.mjs";
import { buildResolvedItem, fetchItems, listItems, loadLedger, resolveItems, saveCredentials, verifyDownloadedBuffer } from "../src/index.mjs";
import { checkMoodleLoggedIn } from "../src/sources/moodle.mjs";
import { readLimited } from "../src/sources/site.mjs";
import { areRecordedArtifactsPresent, recordFetchedItem, saveLedger } from "../src/core/ledger.mjs";
import { publicResult } from "../src/core/redact.mjs";
import { DedicatedBrowser } from "../src/browser/context.mjs";
import { fetchItems as fetchLive } from "../src/layers/fetch.mjs";

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const destRoot = path.join(dir, "courses");
  fs.mkdirSync(destRoot, { recursive: true });
  return { dir, manifestPath: path.join(dir, "manifest.json"), destRoot, courseMapPath: fixtureMapPath };
}
const moodle = "https://cms.cis.k.hosei.ac.jp";
const site = "https://courses.example.test/sample-course/";
const table = '<table><tr><th>スライド</th></tr><tr><td>3 (date)</td><td>Logic</td><td><a href="lecture.tex">slide</a></td></tr></table>';
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

test("direct HTTP audits each hop before sending and checks actual RPC method", async () => {
  const audit = createAudit();
  const sent = [];
  const client = auditedRequest({ async get(url, options) {
    sent.push(url);
    assert.equal(options.maxRedirects, 0);
    return { status: () => 302, headers: () => ({ location: "https://example.org/notice" }), dispose: async () => {} };
  } }, audit);
  await assert.rejects(client.get(moodle + "/course/view.php?id=2"), { code: "SAFETY_VIOLATION" });
  assert.equal(sent.length, 1);
  assert.equal(audit.total_requests, 2);
  assert.equal(audit.blocked_requests.length, 1);
  const rpc = moodle + "/lib/ajax/service.php?info=core_courseformat_get_state";
  assert.throws(() => authorizeRequest(audit, rpc, "POST", [{ methodname: "unknown", args: {} }]));
  authorizeRequest(audit, rpc, "POST", [{ methodname: "core_courseformat_get_state", args: { courseid: 2 } }]);
});

test("a one-shot WebClass start cannot authorize a different material or unexpected operation", () => {
  const audit = createAudit();
  const root = "https://lms2025.hosei.ac.jp/webclass/";
  const options = { safeStart: () => true, materialEntry: root + "do_contents.php?set_contents_id=abc" };
  const action = root + "show_info.php?set_contents_id=abc";
  authorizeRequest(audit, action, "POST", "next=start", options);
  for (const [url, body] of [
    [action.replace("abc", "other"), "next=start"],
    [action, "next=start&set_contents_id=other"],
    [action, "next=start&next=submit"],
    [action + "&mode=edit", "next=start"],
    [action + "&action=update", "next=start"],
    [action + "&set_contents_id=abc", "next=start"],
    [action + "&submit=1", "next=start"],
    [root + "course.php", "next=start"],
    [moodle + "/course/view.php?id=502", "next=start"],
  ]) {
    assert.throws(() => authorizeRequest(audit, url, "POST", body, options), { code: "SAFETY_VIOLATION" });
  }
  assert.equal(audit.allowed_safe_starts.length, 1);
});

test("public fetch re-resolves stable IDs and disregards client artifact bytes", async t => {
  const options = temporary(t);
  t.mock.method(globalThis, "fetch", async url => new Response(url === site ? table : "canonical"));
  const listed = await listItems({ source: "site", course: "C1023", ...options });
  const ref = { ...listed.items[0], artifacts: [{ name: "unused.tex", inline_content: "stale" }] };
  const fetched = await fetchItems({ ...options, resolvedItems: [ref] });
  assert.equal(fs.readFileSync(fetched.results[0].artifacts[0].path, "utf8"), "canonical");
  assert.equal(fetched.safety_audit.total_requests, 2);
  await assert.rejects(fetchItems({ resolvedItems: [{ ...ref, resolved_type: "new_type" }] }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => buildResolvedItem({ resolved_type: "new_type" }), { code: "INVALID_ARGUMENT" });
});

test("Keychain failure exposes no secret or delete command", t => {
  const secret = "test-only-value";
  const hexSecret = Buffer.from(secret, "utf8").toString("hex");
  const calls = [];
  const spy = t.mock.method(childProcess, "spawnSync", (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (args[0] === "find-generic-password") {
      return {
        status: 44,
        stdout: "",
        stderr: "The specified item could not be found in the keychain.",
      };
    }
    assert.deepEqual(args, ["-i"]);
    assert.equal(bin, "/usr/bin/security");
    assert.equal(opts.shell, false);
    assert.ok(opts.timeout > 0);
    assert.ok(opts.killSignal);
    assert.ok(!args.join(" ").includes(secret));
    assert.ok(!args.join(" ").includes(hexSecret));
    assert.match(opts.input, /^add-generic-password -U -s university-fetch:moodle -a test-user -X [0-9a-f]+\n$/);
    assert.ok(opts.input.includes(`-X ${hexSecret}`));
    assert.ok(!opts.input.includes(secret));
    // Exit 0 with non-empty stderr still marks the interactive command failed.
    return {
      status: 0,
      stdout: "",
      stderr: `security: simulated failure ${secret} ${hexSecret}`,
    };
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => saveCredentials("moodle", "test-user", secret, { platform: "darwin" }),
      (err) => {
        assert.equal(err.name, "UniversityFetchError");
        assert.equal(err.code, "CREDENTIAL_STORE_FAILED");
        const serialized = JSON.stringify({ message: err.message, details: err.details, json: err.toJSON?.() });
        assert.ok(!serialized.includes(secret));
        assert.ok(!serialized.includes(hexSecret));
        assert.ok(!serialized.includes("simulated failure"));
        return true;
      }
    );
    assert.equal(calls.some((call) => call.args[0] === "delete-generic-password"), false);
    assert.equal(calls.filter((call) => call.args[0] === "-i").length, 1);
  } finally { spy.mock.restore(); syncBuiltinESMExports(); }
});

test("token-bearing URLs are scrubbed from manifest, public payloads and error details", t => {
  const { manifestPath } = temporary(t);
  const ledger = loadLedger(manifestPath);
  const url = "https://example.org/a?acs_=test-only-secret&v=3";
  recordFetchedItem(ledger, { item_id: "a", artifacts: [{ name: "a", url }] });
  saveLedger(ledger);
  assert.ok(!fs.readFileSync(manifestPath, "utf8").includes("test-only-secret"));
  assert.ok(!JSON.stringify(publicResult({ html: '<a href="' + url + '">', message: url })).includes("test-only-secret"));
});

test("parallel stale-snapshot commits merge deltas; corrupted manifest survives retries", async t => {
  const { manifestPath } = temporary(t);
  const module = new URL("../src/core/ledger.mjs", import.meta.url).href;
  const code = `import {loadLedger, recordFetchedItem, saveLedger} from ${JSON.stringify(module)};
    const l=loadLedger(process.argv[1]); recordFetchedItem(l,{item_id:process.argv[2]});
    await new Promise(r=>setTimeout(r,40)); saveLedger(l);`;
  await Promise.all(["a", "b", "c"].map(id => promisify(childProcess.execFile)(process.execPath,
    ["--input-type=module", "-e", code, manifestPath, id])));
  assert.deepEqual(Object.keys(loadLedger(manifestPath).entries).sort(), ["a", "b", "c"]);
  const stale = loadLedger(manifestPath);
  recordFetchedItem(stale, { item_id: "d" });
  fs.writeFileSync(manifestPath, "{");
  assert.throws(() => saveLedger(stale));
  assert.equal(fs.readFileSync(manifestPath, "utf8"), "{");
});

test("interrupted publication replays files and their manifest entry together", t => {
  const { dir, manifestPath } = temporary(t);
  const pending = manifestPath + ".pending";
  const dest = path.join(dir, "course", "a.txt");
  fs.mkdirSync(pending);
  fs.writeFileSync(path.join(pending, "0"), "hello");
  const art = { path: dest, size: 5, sha256: hash("hello") };
  fs.writeFileSync(path.join(pending, "transaction.json"), JSON.stringify({
    root: dir, updated_at: "test", entries: { item: { artifacts: [art] } },
    files: [{ src: "0", dest, sha256: art.sha256 }],
  }));
  saveLedger(loadLedger(manifestPath));
  assert.ok(areRecordedArtifactsPresent(loadLedger(manifestPath).entries.item));
  assert.equal(fs.existsSync(pending), false);
});

test("broken page trees fail verification even with PDF header and EOF", () => {
  assert.equal(verifyDownloadedBuffer(Buffer.from("%PDF-1.7\n/Count 35\n%%EOF"), { filename: "sample.pdf" }).code, "CORRUPT_PDF");
});

test("duplicate verification detects changed files and missing extracted members", t => {
  const { dir } = temporary(t);
  const file = path.join(dir, "a");
  fs.writeFileSync(file, "abc");
  const art = { path: file, size: 3, sha256: hash("abc") };
  assert.ok(areRecordedArtifactsPresent({ artifacts: [art] }));
  fs.writeFileSync(file, "xyz");
  assert.equal(areRecordedArtifactsPresent({ artifacts: [art] }), false);
  fs.writeFileSync(file, "abc");
  assert.equal(areRecordedArtifactsPresent({ artifacts: [{ ...art, extracted_files: [{ ...art, path: file + "missing" }] }] }), false);
});

test("site body limit applies to actual bytes and table metadata wins for earlier duplicate", async t => {
  await assert.rejects(readLimited(new Response("123456"), 5), { code: "SITE_RESPONSE_TOO_LARGE" });
  const options = temporary(t);
  t.mock.method(globalThis, "fetch", async () => new Response('<a href="lecture.tex">copy</a>' + table));
  const result = await resolveItems({ source: "site", course: "C1023", all: true, ...options });
  assert.equal(result.resolved.length, 1);
  assert.equal(result.resolved[0].section, "第3回");
});

test("Moodle transfer exceptions reach VPN retry before per-artifact error conversion", async t => {
  const options = temporary(t);
  let requests = 0;
  t.mock.method(DedicatedBrowser, "launch", async () => ({
    guard: { audit: createAudit() }, close: async () => {},
    downloadRequest: { get: async url => {
      if (++requests === 1) throw Object.assign(Error("timeout"), { code: "ETIMEDOUT" });
      return { status: () => 200, url: () => url, headers: () => ({}), body: async () => Buffer.from("file"), dispose: async () => {} };
    } },
  }));
  const result = await fetchLive({ ...options, resolvedItems: [{ source: "moodle", course_code: "501", item_id: "test",
    resolved_type: "single_file", artifacts: [{ name: "a.txt", url: moodle + "/pluginfile.php/course/a.txt" }] }],
    vpnFallback: async operation => {
      try { return await operation(); } catch (err) { assert.equal(err.code, "ETIMEDOUT"); return operation(); }
    },
  });
  assert.equal(requests, 2);
  assert.equal(result.summary.success, 1);
});

test("archive publication preserves existing folders and stages the whole item before committing", async t => {
  const options = temporary(t);
  const file = path.join(options.dir, "hello.txt");
  fs.writeFileSync(file, "hello");
  const archive = path.join(options.dir, "material.zip");
  childProcess.execFileSync("zip", ["-jq", archive, file]);
  const course = path.join(options.destRoot, "模擬講義入門");
  fs.mkdirSync(path.join(course, "material"), { recursive: true });
  fs.writeFileSync(path.join(course, "material", "existing"), "keep");
  const item = { item_id: "test", source: "site", course_code: "C1023", resolved_type: "zip",
    artifacts: [{ name: "material.zip", url: site + "material.zip", extract: true }] };
  const opts = { ...options, downloader: async () => ({ buffer: fs.readFileSync(archive) }) };
  const result = await fetchLive({ ...opts, resolvedItems: [item] });
  const extracted = result.results[0].artifacts[0].extracted_files;
  assert.deepEqual(extracted.map(e => e.name), ["hello.txt"]);
  assert.notEqual(path.dirname(extracted[0].path), path.join(course, "material"));
  assert.equal(fs.readFileSync(path.join(course, "material", "existing"), "utf8"), "keep");
  const invalid = { ...item, item_id: "bad", artifacts: [
    { ...item.artifacts[0], name: "valid.zip" }, { ...item.artifacts[0], name: "...zip" },
  ] };
  const bad = await fetchLive({ ...opts, resolvedItems: [invalid] });
  assert.equal(bad.summary.failed, 1);
  assert.equal(fs.existsSync(path.join(course, "valid.zip")), false);
});

test("a foreign CDP listener is rejected before connecting to its browser", async t => {
  const { dir } = temporary(t);
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => res.end('{"Browser":"Test"}'));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  fs.writeFileSync(path.join(dir, ".university-fetch-browser.pid"), String(process.pid));
  await assert.rejects(DedicatedBrowser.launch({ profileDir: dir, port: server.address().port }), { code: "BROWSER_CONNECTION_ERROR" });
});

test("CLI returns complete piped JSON and distinguishes complete, partial and total failure", async t => {
  const options = temporary(t);
  const html = table.replace("</td></tr></table>", '<a href="second.tex">other</a></td></tr></table>')
    .replace("Logic", "Logic".repeat(20000));
  const preload = path.join(options.dir, "site-mock.mjs");
  fs.writeFileSync(preload, `globalThis.fetch = async url => {
    if (url === ${JSON.stringify(site)}) return new Response(${JSON.stringify(html)});
    return new Response(process.env.FAIL_ALL || url.endsWith("second.tex") ? "" : "bytes");
  };`);
  const cli = new URL("../bin/university-fetch.mjs", import.meta.url).pathname;
  const run = (args, input, env = {}) => {
    const proc = childProcess.spawnSync(process.execPath, ["--import", preload, cli, ...args], {
      input, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...env },
    });
    return { code: proc.status, output: JSON.parse(proc.stdout) };
  };
  const list = run(["list-items", "--source", "site", "--course", "C1023", "--manifest", options.manifestPath]);
  assert.equal(list.code, 0);
  assert.equal(list.output.items.length, 2);
  const resolve = ["resolve-items", "--source", "site", "--course", "C1023", "--manifest", options.manifestPath, "--items"];
  assert.equal(run([...resolve, "missing"]).code, 1);
  assert.equal(run([...resolve, list.output.items[0].item_id + ",missing"]).code, 2);
  const input = JSON.stringify(list.output.items.map(({ item_id }) => ({ item_id })));
  const args = ["fetch-items", "--input", "-", "--manifest", options.manifestPath, "--course-map", fixtureMapPath, "--dest-root", options.destRoot, "--force"];
  assert.equal(run(args, input).code, 2);
  assert.equal(run(args, input, { FAIL_ALL: "yes" }).code, 1);
});

test("restores a legacy filename when the item and verified bytes match", async t => {
  const options = temporary(t);
  t.mock.method(globalThis, "fetch", async url => new Response(url === site ? table : "canonical"));
  const { items: [item] } = await listItems({ source: "site", course: "C1023", ...options });
  const legacyPath = path.join(options.destRoot, "模擬講義入門", "第3回", "saved-name.tex");
  fs.writeFileSync(options.manifestPath, JSON.stringify({
    version: 1,
    entries: { [item.item_id]: {
      artifacts: [{ name: "saved-name.tex", path: legacyPath, sha256: hash("canonical"), size: 9 }],
    } },
  }));

  const fetchOptions = { ...options, resolvedItems: [{ item_id: item.item_id }] };
  const restored = await fetchItems(fetchOptions);
  assert.equal(restored.results[0].artifacts[0].path, legacyPath);
  assert.equal(fs.readFileSync(legacyPath, "utf8"), "canonical");
  assert.equal((await fetchItems(fetchOptions)).results[0].status, "skipped_duplicate");
});

test("WebClass authentication POSTs are audited separately and scoped to the login frame", async () => {
  const idp = "https://idp.hosei.ac.jp";
  const portal = "https://hoppii2025.hosei.ac.jp";
  const webclass = "https://lms2025.hosei.ac.jp";
  let handle;
  const guard = await installReadOnlyRouteGuard({ route: async (_, handler) => { handle = handler; } });
  let loginPage = idp + "/openam/XUI/";
  const loginFrame = { url: () => loginPage };
  const anotherFrame = { url: loginFrame.url };
  const request = async (url, method, { frame = loginFrame, body, navigation = false } = {}) => {
    let sent = false;
    await handle({
      request: () => ({ url: () => url, method: () => method, frame: () => frame,
        postData: () => body, isNavigationRequest: () => navigation }),
      fetch: async () => {
        sent = true;
        return { headers: () => ({}), status: () => 200, dispose: async () => {} };
      },
      fulfill: async () => {},
      abort: async () => {},
    });
    return sent;
  };
  guard.setWebClassLoginFrame(loginFrame);
  assert.equal(await request(portal + "/portal/login.php", "GET", { navigation: true }), true);
  assert.equal(await request(idp + "/openam/json/authenticate", "POST"), true);
  assert.equal(await request(idp + "/openam/json/users?_action=validateGoto", "POST"), true);
  assert.equal(await request(idp + "/openam/json/users/example?_fields=uid", "GET"), true);
  assert.equal(await request(idp + "/openam/SSORedirect/metaAlias/usr/idp1", "GET", { navigation: true }), true);
  const consent = idp + "/openam/json/saml2/consent/12345678-1234-1234-1234-123456789abc";
  assert.equal(await request(consent + "?_action=getAttributes", "POST", { body: '{"history":false}' }), true);
  assert.equal(await request(portal + "/Shibboleth.sso/SAML2/POST", "POST", {
    body: "SAMLResponse=fixture&RelayState=fixture", navigation: true,
  }), true);
  assert.equal(await request(webclass + "/webclass/js/loader.php?v=1", "GET"), true);
  loginPage = portal + "/portal/u001/index.php";
  assert.equal(await request(portal + "/portal/u027/link_001.php", "POST"), true);
  assert.equal(await request(webclass + "/webclass/singlesignon.php", "POST", { navigation: true }), true);
  loginPage = idp + "/openam/XUI/";
  assert.equal(guard.audit.authentication_requests.length, 6);
  assert.equal(guard.audit.mutating_requests_attempted, 0);
  assert.equal(JSON.stringify(guard.audit).includes("fixture"), false);

  assert.equal(await request(webclass + "/webclass/singlesignon.php", "POST", { frame: anotherFrame }), false);
  assert.equal(await request(consent + "?_action=agree", "POST"), false);
  assert.equal(await request(consent + "?_action=reject", "POST"), false);
  assert.equal(await request(consent + "?_action=saveConsent", "POST"), false);
  assert.equal(await request(idp + "/openam/json/users?_action=delete", "POST"), false);
  assert.equal(await request(idp + "/openam/json/authenticate", "POST", { frame: anotherFrame }), false);
  assert.equal(await request(webclass + "/webclass/js/loader.php", "POST"), false);
  assert.equal(await request(webclass + "/webclass/course.php/course", "POST"), false);
  assert.equal(await request("https://example.org/openam/json/authenticate", "POST"), false);
  assert.equal(await request(webclass + "/webclass/unknown/loader.php", "GET"), false);
  guard.setWebClassLoginFrame(null);
  assert.equal(await request(idp + "/openam/json/authenticate", "POST"), false);
  assert.equal(await request(idp + "/openam/json/users/example", "GET"), false);
  assert.equal(guard.audit.blocked_requests.length, 12);
  assert.equal(JSON.stringify(guard.audit).includes("/users/example"), false);
  assert.equal(JSON.stringify(guard.audit).includes("123456789abc"), false);
});

test("WebClass resumes saved consent only when OpenAM confirms there are no new attributes", async () => {
  const idp = "https://idp.hosei.ac.jp";
  const consentPage = { url: () => idp + "/openam/saml2/consent/" };
  const endpoint = idp + "/openam/json/saml2/consent/12345678-1234-1234-1234-123456789abc";
  const history = "saved-encrypted-history";
  let handle;
  const guard = await installReadOnlyRouteGuard({
    route: async (_, handler) => { handle = handler; },
  }, { hoppiiConsentHistory: history });
  const request = async (action, body, { url = endpoint, attributes = [], frame = consentPage } = {}) => {
    let sent = false;
    await handle({
      request: () => ({
        url: () => url + "?_action=" + action, method: () => "POST", frame: () => frame,
        postData: () => JSON.stringify(body), isNavigationRequest: () => false,
      }),
      fetch: async () => {
        sent = true;
        return { headers: () => ({}), status: () => 200, json: async () => attributes, dispose: async () => {} };
      },
      fulfill: async () => {},
      abort: async () => {},
    });
    return sent;
  };

  guard.setWebClassLoginFrame(consentPage);
  const resume = { history, attributes: [] };
  assert.equal(await request("agree", resume), false);
  assert.equal(await request("getAttributes", { history }, { attributes: [{ attributeName: "changed" }] }), true);
  assert.equal(await request("agree", resume), false);
  assert.equal(await request("getAttributes", { history: "wrong-history" }), true);
  assert.equal(await request("agree", resume), false);
  assert.equal(await request("getAttributes", { history }), true);
  assert.equal(await request("agree", resume, { url: endpoint.replace(/c$/, "d") }), false);
  assert.equal(await request("getAttributes", { history }), true);
  assert.equal(await request("agree", { ...resume, type: "save" }), false);
  assert.equal(await request("getAttributes", { history }), true);
  assert.equal(await request("agree", { ...resume, attributes: ["changed"] }), false);
  assert.equal(await request("getAttributes", { history }), true);
  assert.equal(await request("agree", resume, { frame: { ...consentPage } }), false);
  assert.equal(await request("agree", resume), true);
  assert.equal(await request("agree", resume), false);
  assert.equal(JSON.stringify(guard.audit).includes(history), false);
});

test("Moodle waits for the login form after the guarded redirect exposes its URL", async t => {
  const originalBackend = process.env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND;
  process.env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND = "keychain";
  const spy = t.mock.method(childProcess, "spawnSync", (_, args) =>
    args.includes("-g")
      ? { status: 0, stdout: "", stderr: 'password: "test-password"\n' }
      : { status: 0, stdout: '"acct"<blob>="test-user"\n', stderr: "" });
  syncBuiltinESMExports();
  try {
    const loginUrl = moodle + "/login/index.php";
    const courseUrl = moodle + "/course/view.php?id=501";
    let formReady = false;
    let submitted = false;
    const page = {
      evaluate: async () => submitted
        ? { url: courseUrl, hasLogout: true, isLoginPath: false }
        : { url: loginUrl, hasPassword: false, hasLogout: false, isLoginPath: true },
      waitForCondition: async () => (formReady = true),
      submitLoginForm: async ({ submitSelector }) => {
        assert.equal(formReady, true);
        assert.equal(submitSelector, "#loginbtn");
        submitted = true;
      },
    };
    assert.equal((await checkMoodleLoggedIn(page)).url, courseUrl);
  } finally {
    if (originalBackend === undefined) delete process.env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND;
    else process.env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND = originalBackend;
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Moodle login admits one form navigation from the armed frame", async () => {
  const endpoint = moodle + "/login/index.php";
  let handle;
  const guard = await installReadOnlyRouteGuard({ route: async (_, handler) => { handle = handler; } });
  const frame = { url: () => endpoint };
  const otherFrame = { url: frame.url };
  const post = async (url, sourceFrame = frame, navigation = true) => {
    let sent = false;
    await handle({
      request: () => ({ url: () => url, method: () => "POST", frame: () => sourceFrame,
        postData: () => "fixture", isNavigationRequest: () => navigation }),
      fetch: async () => {
        sent = true;
        return { headers: () => ({}), status: () => 200, dispose: async () => {} };
      },
      fulfill: async () => {},
      abort: async () => {},
    });
    return sent;
  };
  assert.equal(await post(endpoint), false);
  guard.allowLoginPost(frame, endpoint);
  assert.equal(await post(endpoint, otherFrame), false);
  assert.equal(await post(endpoint, frame, false), false);
  assert.equal(await post(moodle + "/course/view.php?id=501"), false);
  const blocked = guard.audit.mutating_requests_attempted;
  assert.equal(await post(endpoint), true);
  assert.deepEqual(guard.audit.authentication_requests, [{ method: "POST", url: endpoint }]);
  assert.equal(guard.audit.mutating_requests_attempted, blocked);
  assert.equal(await post(endpoint), false);
});

test("WebClass safe-start POST arms a one-shot do_contents.php follow-up for the same set_contents_id", async () => {
  const webclass = "https://lms2025.hosei.ac.jp";
  let handle;
  const guard = await installReadOnlyRouteGuard({ route: async (_, handler) => { handle = handler; } });
  const send = async (url, method = "GET", { body, navigation = true } = {}) => {
    let sent = false;
    await handle({
      request: () => ({
        url: () => url,
        method: () => method,
        frame: () => ({ url: () => webclass + "/webclass/show_info.php" }),
        postData: () => body,
        isNavigationRequest: () => navigation,
      }),
      fetch: async () => {
        sent = true;
        return { headers: () => ({}), status: () => 200, dispose: async () => {} };
      },
      fulfill: async () => {},
      abort: async () => {},
    });
    return sent;
  };

  const entryUrl = webclass + "/webclass/do_contents.php?reset_status=1&set_contents_id=abc123";
  const showInfoAction = webclass + "/webclass/show_info.php?set_contents_id=abc123&mbl=1";
  const followUpUrl =
    webclass +
    "/webclass/do_contents.php?set_contents_id=abc123&language=JAPANESE&rnd=1e383&content_mode=i&mbl=1&start_from_show_info=true&acs_=deadbeef";

  guard.allowMaterialEntry(entryUrl);
  assert.equal(await send(entryUrl, "GET"), true);
  // Before safe-start POST, follow-up do_contents.php is blocked
  assert.equal(await send(followUpUrl, "GET"), false);

  // Arm safe-start POST and execute it (returns 200 HTML that navigates via JS)
  guard.allowOnceSafeStartPost((u, b) => u === showInfoAction && b === "next=%E9%96%8B%E5%A7%8B");
  assert.equal(await send(showInfoAction, "POST", { body: "next=%E9%96%8B%E5%A7%8B" }), true);

  // Different set_contents_id, missing start_from_show_info, extra param, or non-navigation are all blocked
  assert.equal(
    await send(followUpUrl.replace("abc123", "other999"), "GET"),
    false
  );
  assert.equal(
    await send(followUpUrl.replace("&start_from_show_info=true", ""), "GET"),
    false
  );
  assert.equal(
    await send(followUpUrl + "&extra=1", "GET"),
    false
  );
  assert.equal(await send(followUpUrl, "GET", { navigation: false }), false);

  // Exact same set_contents_id with start_from_show_info=true is allowed once
  assert.equal(await send(followUpUrl, "GET", { navigation: true }), true);
  // Consumed after one use
  assert.equal(await send(followUpUrl, "GET", { navigation: true }), false);
});

test("Chromium error page HTML fails verification even when allowHtml is true and is never recorded in manifest", async t => {
  const padding = "/* padding */".repeat(2000);
  const chromiumErrorHtml = [
    '<html dir="ltr" lang="ja"><head><meta charset="utf-8"><title>lms2025.hosei.ac.jp</title>',
    `<style>/* Copyright 2017 The Chromium Authors */ body { --error-code-color: #5f6368; } .neterror {} ${padding}</style>`,
    '</head><body class="neterror"><div id="main-frame-error" class="interstitial-wrapper">',
    '<div class="error-code">ERR_BLOCKED_BY_CLIENT</div></div></body></html>',
  ].join("\n");

  const htmlCheck = verifyDownloadedBuffer(Buffer.from(chromiumErrorHtml, "utf8"), {
    filename: "10_資料.html",
    mimeHint: "text/html",
    allowHtml: true,
  });
  assert.equal(htmlCheck.ok, false);
  assert.equal(htmlCheck.code, "BROWSER_ERROR_PAGE");

  const pdfCheck = verifyDownloadedBuffer(Buffer.from(chromiumErrorHtml, "utf8"), {
    filename: "10_資料.pdf",
    mimeHint: "application/pdf",
    allowHtml: false,
  });
  assert.equal(pdfCheck.ok, false);
  assert.equal(pdfCheck.code, "BROWSER_ERROR_PAGE");

  const validHtmlCheck = verifyDownloadedBuffer(
    Buffer.from("<!doctype html><html><head><title>第10回講義</title></head><body><h1>講義資料</h1></body></html>", "utf8"),
    { filename: "lecture.html", mimeHint: "text/html", allowHtml: true }
  );
  assert.equal(validHtmlCheck.ok, true);

  const options = temporary(t);
  const item = {
    item_id: "wc:C1017:errtest",
    source: "webclass",
    course_code: "C1017",
    course_name: "模擬科学",
    title: "10_資料",
    resolved_type: "html_content",
    artifacts: [
      {
        name: "10_資料.html",
        url: "https://lms2025.hosei.ac.jp/webclass/do_contents.php?set_contents_id=test",
        mime_hint: "text/html",
        kind: "html_page",
        inline_content: chromiumErrorHtml,
      },
    ],
  };
  const fetched = await fetchLive({ ...options, resolvedItems: [item] });
  assert.equal(fetched.summary.success, 0);
  assert.equal(fetched.summary.failed, 1);
  assert.equal(fetched.results[0].status, "failed");
  assert.equal(fetched.results[0].reason, "BROWSER_ERROR_PAGE");
  assert.equal(Object.hasOwn(loadLedger(options.manifestPath).entries, "wc:C1017:errtest"), false);
});

test("re-resolution carries item failures through fetch and incomplete file responses never reach the ledger", async t => {
  const options = temporary(t);
  t.mock.method(globalThis, "fetch", async url => url === site ? new Response(table) : new Response("partial", { status: 206 }));
  const listed = await listItems({ source: "site", course: "C1023", ...options });
  const invalid = { item_id: "site:C1023:000000000000" };
  await assert.rejects(fetchItems({ ...options, resolvedItems: [invalid] }),
    error => error.code === "ITEM_NOT_FOUND" && error.details.warnings[0].item_id === invalid.item_id);
  const result = await fetchItems({ ...options, resolvedItems: listed.items });
  assert.equal(result.ok, false);
  assert.equal(result.results[0].reason, "HTTP_ERROR");
  assert.equal(loadLedger(options.manifestPath).exists, false);
});

test("Moodle rejects failed resource probes and unexpected redirects, and releases responses", async () => {
  const { resolveMoodleItem } = await import("../src/layers/resolve.mjs");
  const item = { url: moodle + "/mod/resource/view.php?id=1", title: "資料" };
  for (const [status, location, expected] of [
    [404, "", "HTTP_ERROR"], [206, "", "HTTP_ERROR"], [302, "", "HTTP_ERROR"],
    [302, "https://idp.hosei.ac.jp/openam/XUI/", "SESSION_REQUIRED"],
    [302, "/mod/quiz/startattempt.php?id=1", "SAFETY_VIOLATION"],
    [302, "/pluginfile.php/3/course/lesson.txt", "HTTP_ERROR"],
    [302, "https://cms.cis.k.hosei.ac.jp.example.org/pluginfile.php/1", "external_url"],
  ]) {
    const disposed = [];
    const requestContext = {
      get: async () => ({ status: () => status, url: () => item.url,
        headers: () => ({ location, "content-type": "text/plain" }), dispose: async () => disposed.push("get") }),
      head: async () => ({ status: () => 404, headers: () => ({}), dispose: async () => disposed.push("head") }),
    };
    const resolve = () => resolveMoodleItem({ item, requestContext });
    if (expected === "external_url") assert.equal((await resolve()).resolved_type, expected);
    else await assert.rejects(resolve(), { code: expected });
    assert.deepEqual(disposed, location.startsWith("/pluginfile") ? ["get", "head"] : ["get"]);
  }
});

test("Moodle refuses a different activity or incomplete chapter traversal", async () => {
  const { resolveMoodleItem } = await import("../src/layers/resolve.mjs");
  const item = { url: moodle + "/mod/book/view.php?id=1", title: "資料" };
  for (const [target, nextUrl, code] of [
    [moodle + "/course/view.php?id=1", "", "MOODLE_ACTIVITY_MISMATCH"],
    [item.url, item.url, "MOODLE_BOOK_INCOMPLETE"],
    [item.url, moodle + "/mod/book/view.php?id=2&chapterid=4", "MOODLE_BOOK_INCOMPLETE"],
  ]) {
    const requestContext = { get: async () => ({
      url: () => target, status: () => 200, text: async () => "<main>test</main>", dispose: async () => {},
    }) };
    const page = { evaluate: async () => ({ html: "test", attachments: [], nextUrl }) };
    await assert.rejects(resolveMoodleItem({ item, requestContext, page }), { code });
  }
});

test("WebClass subpage failures cannot become successful placeholder Markdown", async () => {
  const { readWebClassSubpage } = await import("../src/layers/resolve.mjs");
  const url = "https://lms2025.hosei.ac.jp/webclass/txtbk_show_text.php";
  for (const [status, target, html, code] of [
    [503, url, "Error", "WEBCLASS_SUBPAGE_UNAVAILABLE"],
    [200, url, "<body></body>", "WEBCLASS_SUBPAGE_UNAVAILABLE"],
    [200, "https://lms2025.hosei.ac.jp/webclass/login.php", "Login", "SESSION_REQUIRED"],
    [200, url, "<p>教材</p>", null],
  ]) {
    let disposed = false;
    const request = { get: async () => ({ url: () => target, status: () => status, text: async () => html,
      dispose: async () => { disposed = true; } }) };
    if (code) await assert.rejects(readWebClassSubpage(request, url), { code });
    else assert.equal((await readWebClassSubpage(request, url)).plainText, "教材");
    assert.equal(disposed, true);
  }
});

test("credential-bearing URLs and authentication headers stay out of output and new ledger entries", t => {
  const { manifestPath } = temporary(t);
  const ledger = loadLedger(manifestPath);
  const url = "https://example.test/doc?X-Amz-Signature=TEST_ONLY&keep=yes";
  const title = "https://user:TEST_ONLY@example.test/doc?access_token=TEST_ONLY";
  const texts = [url, title, "Authorization: Bearer TEST_ONLY", "password: TEST_ONLY",
    "https://example.test/?%74oken=TEST_ONLY",
    "https://example.test/?return=" + encodeURIComponent("https://idp.hosei.ac.jp/path?other=TEST_ONLY")];
  for (const text of texts) {
    const result = publicResult(text);
    assert.doesNotMatch(result, /TEST_ONLY/);
    assert.equal(publicResult(result), result);
  }
  recordFetchedItem(ledger, { item_id: "a", title, course_name: "token=TEST_ONLY", artifacts: [{ name: "a", url }] });
  saveLedger(ledger);
  assert.doesNotMatch(fs.readFileSync(manifestPath, "utf8"), /TEST_ONLY/);
  assert.match(loadLedger(manifestPath).entries.a.artifacts[0].url, /keep=yes/);
});

test("a same-name attachment cannot reuse the same ledger record twice or cover another pluginfile path", async t => {
  const options = temporary(t);
  const art = id => ({ name: "handout.txt", url: moodle + "/pluginfile.php/" + id + "/handout.txt" });
  const fetch = (...ids) => fetchLive({
    ...options, resolvedItems: [{ item_id: "lecture", course_code: "501", source: "moodle", resolved_type: "multi_file", artifacts: ids.map(art) }],
    downloader: async url => ({ buffer: Buffer.from(url) }),
  });
  assert.equal((await fetch(1)).summary.success, 1);
  assert.equal((await fetch(1, 2)).results[0].artifacts.length, 2);
  assert.equal((await fetch(2, 1)).summary.skipped_duplicate, 1);
  assert.equal((await fetch(1, 3)).summary.success, 1);
  assert.equal((await fetch()).results[0].reason, "NO_ARTIFACTS");
});

test("a delayed fetch cannot overwrite a newer same-item commit or publish orphan bytes", async t => {
  const options = temporary(t);
  const item = { item_id: "lecture", course_code: "501", source: "moodle", resolved_type: "single_file",
    artifacts: [{ name: "lecture.txt", url: moodle + "/pluginfile.php/1/lecture.txt" }] };
  const fetch = downloader => fetchLive({ ...options, resolvedItems: [item], downloader });
  const slow = await fetch(async () => {
    const fresh = await fetch(async () => ({ buffer: Buffer.from("fresh") }));
    assert.equal(fresh.summary.success, 1);
    return { buffer: Buffer.from("old") };
  });
  assert.equal(slow.results[0].reason, "LEDGER_CONFLICT");
  const [art] = loadLedger(options.manifestPath).entries.lecture.artifacts;
  assert.equal(fs.readFileSync(art.path, "utf8"), "fresh");
  assert.deepEqual(fs.readdirSync(path.dirname(art.path)), ["lecture.txt"]);
  assert.equal(fs.existsSync(options.manifestPath + ".pending"), false);
});

test("parallel browser closes cannot both replace the same initial profile cookie", async () => {
  const cookie = value => ({ domain: "example.test", name: "session", path: "/", value });
  let saved = [cookie("original")];
  const writes = [];
  const persistentContext = {
    cookies: async () => saved,
    addCookies: async cookies => { writes.push(cookies); saved = cookies; },
  };
  function operation(value) {
    const context = { cookies: async () => [cookie(value)], close: async () => {} };
    const browser = new DedicatedBrowser(null, context, "/synthetic-profile", null);
    browser.initialCookies = saved;
    browser.persistentContext = persistentContext;
    return browser;
  }
  const fresh = operation("new");
  const late = operation("late");
  await Promise.all([fresh.close(), late.close()]);
  assert.deepEqual(writes, [[cookie("new")]]);
  assert.deepEqual(saved, [cookie("new")]);
});

test("a dot cannot route a mapped course into the base directory", async t => {
  const options = temporary(t);
  const { resolveCourseFolder } = await import("../src/core/config.mjs");
  const config = { baseDir: options.destRoot, courses: [{ keys: ["moodle:501"], folder: "." }] };
  assert.throws(() => resolveCourseFolder({ source: "moodle", course_code: "501" }, { config }),
    { code: "INVALID_COURSE_FOLDER" });
});
