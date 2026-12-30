import "./fixtures/config-fixtures.mjs";
import { fixtureMapPath, fixtureSitesPath } from "./fixtures/config-fixtures.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { courseSnapshotPath } from "../src/core/course-snapshots.mjs";
import { parseSinceMs, parseStrictTimestampMs } from "../src/core/dates.mjs";
import { getCourseUpdates, listItems, fetchItems } from "../src/index.mjs";
import { DedicatedBrowser } from "../src/browser/context.mjs";
import { fetchItems as fetchCore } from "../src/layers/fetch.mjs";
import { resolveMoodleItem, resolveWebClassFileDownArtifacts } from "../src/layers/resolve.mjs";
import { listHoppiiItems } from "../src/layers/hoppii.mjs";
import { MCP_TOOLS, executeValidatedMcpTool } from "../src/mcp/server.mjs";
import {
  CLI_COMMAND_FLAGS,
  computeMcpCliExitCode,
  dispatchMcpParityCommand,
  extractToolArgsFromFlags,
} from "../src/cli/mcp-parity.mjs";

const CLI_PATH = fileURLToPath(new URL("../bin/university-fetch.mjs", import.meta.url));

function mkTmp(t, prefix = "uf-priority-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function siteListing(...items) {
  return { items, warnings: [] };
}

function siteItem(item_id, title, url = "https://example.test/file.pdf", kind_hint = "file") {
  return { item_id, title, url, kind_hint };
}

test("dates exports shared strict timestamp and since validation", () => {
  assert.equal(
    parseStrictTimestampMs("2026-12-01"),
    Date.parse("2026-12-01T00:00:00+09:00")
  );
  assert.equal(
    parseStrictTimestampMs("2026-12-01T01:02:03+09:00"),
    Date.parse("2026-12-01T01:02:03+09:00")
  );
  assert.ok(Number.isNaN(parseStrictTimestampMs("2026-02-30")));
  assert.ok(Number.isNaN(parseStrictTimestampMs("2026-12-01T00:00:00")));
  assert.equal(parseSinceMs(undefined), undefined);
  assert.throws(
    () => parseSinceMs("2026-12-01 00:00"),
    (err) => err.code === "INVALID_ARGUMENT" && /since/.test(err.message)
  );
});

test("REQ-001 get-course-updates no_commit is read-only and reports baseline_missing", async t => {
  const dir = mkTmp(t);
  const site = {
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    course_url: "https://courses.example.test/sample/",
  };
  let listed = siteListing(siteItem("keep", "教材"));
  const readers = {
    site: { roster: () => ({ courses: [site], warnings: [] }), list: () => listed },
  };
  const options = {
    source: "site",
    snapshotDir: path.join(dir, "snapshots"),
    manifestPath: path.join(dir, "manifest.json"),
    courseMapPath: fixtureMapPath,
  };
  const run = (at, args = {}) =>
    getCourseUpdates({ ...options, ...args }, { readers, now: () => new Date(at) });
  const file = courseSnapshotPath(options.snapshotDir, site);

  const missing = await run("2026-12-01T00:00:00.000Z", { no_commit: true });
  assert.equal(missing.committed, false);
  assert.equal(missing.ok, true);
  assert.equal(missing.partial, false);
  assert.deepEqual(missing.candidates, []);
  assert.equal(missing.total_candidates, undefined);
  assert.deepEqual(missing.coverage[0], {
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    status: "baseline_missing",
    items: 1,
    checked_at: "2026-12-01T00:00:00.000Z",
    previous_checked_at: null,
  });
  assert.equal(fs.existsSync(file), false);

  const baseline = await run("2026-12-02T00:00:00.000Z");
  assert.equal("committed" in baseline, false);
  assert.equal(baseline.coverage[0].status, "baseline_created");
  const snapshotText = fs.readFileSync(file, "utf8");

  listed = siteListing(siteItem("keep", "教材"), siteItem("added", "追加"));
  const compared = await run("2026-12-03T00:00:00.000Z", { no_commit: true });
  assert.equal(compared.committed, false);
  assert.equal(compared.coverage[0].status, "compared");
  assert.equal(compared.coverage[0].previous_checked_at, "2026-12-02T00:00:00.000Z");
  assert.deepEqual(compared.candidates.map((candidate) => candidate.kind), ["added"]);
  assert.equal(fs.readFileSync(file, "utf8"), snapshotText);
});

test("REQ-001 baseline_missing counts as updated and filters report total_candidates", async t => {
  const dir = mkTmp(t);
  const site = {
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    course_url: "https://courses.example.test/sample/",
  };
  const other = { ...site, course_code: "J0420", course_url: "https://courses.example.test/other/" };
  let listed = siteListing(
    siteItem("rename", "旧題"),
    siteItem("remove", "削除"),
    siteItem("keep", "教材"),
    siteItem("lock", "非公開", "")
  );
  const freshSite = { ...site, course_code: "C1024", course_url: "https://courses.example.test/fresh/" };
  const readers = {
    site: {
      roster: () => ({ courses: [site, freshSite, other], warnings: [] }),
      list: entry => {
        if (entry.course_code === other.course_code) {
          throw Object.assign(new Error("timeout"), { code: "HTTP_ERROR" });
        }
        if (entry.course_code === freshSite.course_code) {
          return siteListing(siteItem("fresh-only", "新規科目"));
        }
        return listed;
      },
    },
  };
  const options = {
    source: "site",
    snapshotDir: path.join(dir, "snapshots"),
    manifestPath: path.join(dir, "manifest.json"),
    courseMapPath: fixtureMapPath,
  };
  const run = (at, args = {}) =>
    getCourseUpdates({ ...options, ...args }, { readers, now: () => new Date(at) });
  const file = courseSnapshotPath(options.snapshotDir, site);

  await run("2026-12-01T00:00:00.000Z", { course: site.course_code });
  fs.writeFileSync(
    options.manifestPath,
    JSON.stringify({
      version: 1,
      entries: {
        rename: { artifacts: [] },
        remove: { artifacts: [] },
        add: { artifacts: [] },
      },
    })
  );
  listed = siteListing(
    siteItem("rename", "新題"),
    siteItem("add", "追加"),
    siteItem("fresh", "未取得"),
    siteItem("keep", "教材"),
    siteItem("lock", "非公開", "")
  );

  const unfetched = await run("2026-12-02T00:00:00.000Z", {
    no_commit: true,
    unfetched_only: true,
    course: site.course_code,
  });
  assert.equal(unfetched.total_candidates, 4);
  assert.deepEqual(unfetched.candidates.map((candidate) => candidate.item_id), ["fresh"]);
  assert.equal(unfetched.candidates[0].already_fetched, false);

  const kinds = await run("2026-12-02T00:00:00.000Z", {
    no_commit: true,
    kinds: ["RENAMED", " removed "],
    course: site.course_code,
  });
  assert.equal(kinds.total_candidates, 4);
  assert.deepEqual(kinds.candidates.map((candidate) => candidate.kind).sort(), ["removed", "renamed"]);

  // baseline_missing + failed => ok true, partial true.
  const mixed = await run("2026-12-02T00:00:00.000Z", { no_commit: true });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.partial, true);
  assert.deepEqual(
    mixed.coverage.map((row) => row.status).sort(),
    ["baseline_missing", "compared", "failed"]
  );

  // Normal update still persists every item before output filtering.
  const updated = await run("2026-12-03T00:00:00.000Z", {
    unfetched_only: true,
    course: site.course_code,
  });
  assert.equal(updated.total_candidates, 4);
  assert.deepEqual(updated.candidates.map((candidate) => candidate.item_id), ["fresh"]);
  const snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(
    Object.keys(snapshot.items).sort(),
    ["add", "fresh", "keep", "lock", "rename"]
  );
  assert.deepEqual(
    (await run("2026-12-04T00:00:00.000Z", { course: site.course_code })).candidates,
    []
  );

  // Corrupt ledger produces null already_fetched and unfetched_only keeps the warning.
  fs.writeFileSync(options.manifestPath, "{broken");
  const warned = await run("2026-12-05T00:00:00.000Z", {
    no_commit: true,
    unfetched_only: true,
    course: site.course_code,
  });
  assert.ok(warned.warnings.some((warning) => warning.code === "LEDGER_READ_ERROR"));
  assert.deepEqual(warned.candidates, []);
});

test("REQ-001 validates new options before listing or snapshot work", async t => {
  const dir = mkTmp(t);
  let listCalled = false;
  const site = {
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    course_url: "https://courses.example.test/sample/",
  };
  const readers = {
    site: { roster: () => ({ courses: [site], warnings: [] }), list: () => { listCalled = true; } },
  };
  const base = {
    source: "site",
    snapshotDir: path.join(dir, "snapshots"),
    manifestPath: path.join(dir, "manifest.json"),
    courseMapPath: fixtureMapPath,
  };
  for (const bad of [
    { no_commit: "yes" },
    { unfetched_only: 1 },
    { kinds: [] },
    { kinds: ["added", ""] },
    { kinds: ["bogus"] },
    { kinds: "added" },
    { kinds: [1] },
  ]) {
    await assert.rejects(
      getCourseUpdates({ ...base, ...bad }, { readers }),
      (err) => err.code === "INVALID_ARGUMENT"
    );
  }
  assert.equal(listCalled, false);
});

const SITE_PAGE = `
<table>
  <tr><th>回 / No.</th><th>テーマ</th><th>内容</th><th>スライド</th></tr>
  <tr><td>010 (2026/12/02)</td><td>順序回路の基礎</td><td></td>
      <td><a href="10-flip-flop.tex#slides">tex</a></td></tr>
</table>
<a href="SpringCPU.pdf">春休みの自由練習</a>
`;
const SITE_URL = "https://courses.example.test/sample-course/";

function mockSiteFetch(t, onRequest = () => {}) {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    onRequest(url, options);
    assert.equal(options.method, "GET");
    if (url === SITE_URL) return new Response(SITE_PAGE);
    throw new Error(`unexpected URL ${url}`);
  });
}

test("REQ-002 list-items filters items while preserving ok/coverage semantics", async t => {
  const dir = mkTmp(t);
  const manifestPath = path.join(dir, "manifest.json");
  mockSiteFetch(t);
  const options = {
    source: "site",
    course: "C1023",
    manifestPath,
    courseMapPath: fixtureMapPath,
    courseSitesPath: fixtureSitesPath,
  };
  const baseline = await listItems(options);
  assert.equal(baseline.items.length, 2);
  assert.equal(baseline.total_items, undefined);
  assert.ok(baseline.items[0].title.includes("順序回路"));

  const none = await listItems({ ...options, query: "存在しない語" });
  assert.equal(none.ok, true);
  assert.equal(none.partial, false);
  assert.deepEqual(none.items, []);
  assert.equal(none.total_items, 2);

  const byQuery = await listItems({ ...options, query: "第10回" });
  assert.equal(byQuery.total_items, 2);
  assert.equal(byQuery.items.length, 1);
  assert.equal(byQuery.items[0].item_id, baseline.items[0].item_id);

  const byKind = await listItems({ ...options, kinds: ["FILE", "quiz"] });
  assert.equal(byKind.items.length, 2);
  const noKind = await listItems({ ...options, kinds: ["quiz"] });
  assert.equal(noKind.ok, true);
  assert.deepEqual(noKind.items, []);
  assert.equal(noKind.total_items, 2);

  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      version: 1,
      entries: { [baseline.items[0].item_id]: { status: "fetched", artifacts: [] } },
    })
  );
  const unfetched = await listItems({ ...options, unfetched_only: true });
  assert.equal(unfetched.total_items, 2);
  assert.deepEqual(unfetched.items.map((item) => item.item_id), [baseline.items[1].item_id]);

  const combined = await listItems({
    ...options,
    unfetched_only: true,
    kinds: ["file"],
    query: "SpringCPU",
  });
  assert.equal(combined.total_items, 2);
  assert.equal(combined.items.length, 1);
});

test("A2-F3 list-items unfetched_only fails closed when manifest is unreadable", async t => {
  const dir = mkTmp(t);
  const manifestPath = path.join(dir, "manifest.json");
  mockSiteFetch(t);
  const options = {
    source: "site",
    course: "C1023",
    manifestPath,
    courseMapPath: fixtureMapPath,
    courseSitesPath: fixtureSitesPath,
  };
  fs.writeFileSync(manifestPath, "{broken");
  const unfetched = await listItems({ ...options, unfetched_only: true });
  assert.equal(unfetched.total_items, 2);
  assert.deepEqual(unfetched.items, []);
  assert.ok(unfetched.warnings.some((warning) => warning.code === "LEDGER_READ_ERROR"));
  const all = await listItems(options);
  assert.equal(all.items.length, 2);
  assert.equal(all.total_items, undefined);
});

test("REQ-002 list-items validates options before network access", async t => {
  const dir = mkTmp(t);
  let requests = 0;
  t.mock.method(globalThis, "fetch", () => {
    requests++;
    throw new Error("network disabled");
  });
  const options = {
    source: "site",
    course: "C1023",
    manifestPath: path.join(dir, "manifest.json"),
    courseMapPath: fixtureMapPath,
    courseSitesPath: fixtureSitesPath,
  };
  for (const bad of [
    { unfetched_only: "yes" },
    { kinds: [] },
    { kinds: ["file", ""] },
    { kinds: ["bogus"] },
    { query: "　" },
    { query: "   " },
    { query: 123 },
  ]) {
    await assert.rejects(
      listItems({ ...options, ...bad }),
      (err) => err.code === "INVALID_ARGUMENT"
    );
  }
  assert.equal(requests, 0);
});

function hoppiiListValue(source, items, extra = {}) {
  const unread = items.filter((item) => item.is_read === false).length;
  const unknown = items.filter((item) => item.is_read === null).length;
  return {
    source,
    ...(source === "messages"
      ? { folder: "inbox", range: "all" }
      : { scope: "active" }),
    items,
    count: items.length,
    unread_count: unread,
    unknown_read_count: unknown,
    pages_fetched: 1,
    total_pages: 1,
    truncated: false,
    warnings: [],
    ...extra,
  };
}

function hoppiiFixtures() {
  const msg = (id, title, fields = {}) => ({
    item_id: `hoppii:msg:${id}`,
    native_id: id,
    source: "messages",
    folder: "inbox",
    title,
    sender: "事務局",
    sender_affiliation: "部署A",
    category: "一般",
    body_preview: "本文",
    sent_date: "2026-12-24",
    is_read: false,
    _detail_params: { msg_idx: id, user_idx: "1", msg_get_all: "0" },
    ...fields,
  });
  const notice = (id, title, fields = {}) => ({
    item_id: `hoppii:bulletin:${id}`,
    native_id: id,
    source: "bulletin",
    scope: "active",
    title,
    sender_affiliation: "学務",
    category: "掲示",
    body_preview: "掲示本文",
    start_at: "2026-12-25T09:00:00+09:00",
    is_read: false,
    _detail_params: { notice_idx: id },
    ...fields,
  });
  const messages = [
    msg("500001", "事務連絡 Alpha", { sent_date: "2026-12-24", is_read: false }),
    msg("500002", "既読メッセージ Beta", {
      sender: "教務",
      sender_affiliation: "部署B",
      category: "重要",
      body_preview: "別の本文",
      sent_date: "2026-12-20",
      is_read: true,
    }),
    msg("500003", "古い未読 Gamma", { sent_date: "2026-11-01", is_read: false }),
    msg("500004", "状態不明 Delta", {
      sender: "不明",
      sender_affiliation: "部署C",
      body_preview: "不明本文",
      sent_date: null,
      is_read: null,
    }),
  ];
  const bulletin = [
    notice("600001", "掲示 Alpha", { body_preview: "掲示事務本文", start_at: "2026-12-25T09:00:00+09:00", is_read: false }),
    notice("600002", "掲示 Beta", { sender_affiliation: "教務", body_preview: "掲示本文", start_at: "2026-12-10 08:30", is_read: true }),
  ];
  return { messages, bulletin };
}

function hoppiiDeps({ failFetch = false, onFetch = () => {} } = {}) {
  const fixtures = hoppiiFixtures();
  return {
    launchBrowser: async () => ({
      close: async () => {},
      hoppiiSessionId: async () => "session-1",
    }),
    now: () => Date.parse("2026-12-30T00:00:00.000Z"),
    accountIdentity: { backend: "oci_vault", username: "synthetic-user" },
    fetchMessages: async () => {
      onFetch("messages");
      if (failFetch) assert.fail("fetchMessages must not be called");
      return hoppiiListValue("messages", fixtures.messages);
    },
    fetchBulletin: async () => {
      onFetch("bulletin");
      if (failFetch) assert.fail("fetchBulletin must not be called");
      return hoppiiListValue("bulletin", fixtures.bulletin);
    },
  };
}

test("REQ-003 list-hoppii-items filters, limits, and keeps coverage/cache unfiltered", async t => {
  const cacheDir = mkTmp(t, "uf-priority-hoppii-");
  fs.chmodSync(cacheDir, 0o700);
  const base = { source: "all", profileDir: "/tmp/uf-priority-profile", cacheDir };
  const deps = hoppiiDeps();

  const full = await listHoppiiItems(base, deps);
  assert.equal(full.items.length, 6);
  assert.equal(full.total_count, undefined);
  assert.equal(full.truncated, undefined);
  assert.deepEqual(full.coverage.map((row) => row.count), [4, 2]);

  const unread = await listHoppiiItems({ ...base, unread_only: true }, deps);
  assert.deepEqual(
    unread.items.map((item) => item.item_id),
    ["hoppii:msg:500001", "hoppii:msg:500003", "hoppii:bulletin:600001"]
  );
  assert.equal(unread.total_count, 3);
  assert.equal(unread.truncated, false);
  assert.equal(unread.counts.total, 3);
  assert.equal(unread.counts.messages, 2);
  assert.equal(unread.counts.bulletin, 1);
  assert.equal(unread.counts.unread_messages, 2);
  assert.equal(unread.counts.unknown_read_messages, 0);
  assert.deepEqual(unread.coverage.map((row) => row.count), [4, 2]);
  assert.equal(computeMcpCliExitCode("list_hoppii_items", unread), 0);

  const query = await listHoppiiItems({ ...base, query: "事務" }, deps);
  assert.deepEqual(
    query.items.map((item) => item.item_id),
    ["hoppii:msg:500001", "hoppii:msg:500003", "hoppii:bulletin:600001"]
  );
  assert.equal(query.total_count, 3);

  const sinceDate = await listHoppiiItems({ ...base, since: "2026-12-20" }, deps);
  assert.deepEqual(
    sinceDate.items.map((item) => item.item_id),
    ["hoppii:msg:500001", "hoppii:msg:500002", "hoppii:bulletin:600001"]
  );
  assert.equal(sinceDate.total_count, 3);

  const sinceIso = await listHoppiiItems(
    { ...base, since: "2026-12-24T00:00:00+09:00" },
    deps
  );
  assert.deepEqual(
    sinceIso.items.map((item) => item.item_id),
    ["hoppii:msg:500001", "hoppii:bulletin:600001"]
  );

  const limited = await listHoppiiItems({ ...base, unread_only: true, limit: 2 }, deps);
  assert.equal(limited.items.length, 2);
  assert.equal(limited.total_count, 3);
  assert.equal(limited.truncated, true);
  assert.equal(limited.counts.total, 2);
  assert.equal(computeMcpCliExitCode("list-hoppii-items", limited), 0);

  const noMore = await listHoppiiItems(base, deps);
  assert.equal(noMore.items.length, 6);
  assert.equal(computeMcpCliExitCode("list-hoppii_items", noMore), 0);
});

test("REQ-003 list-hoppii-items validates new options before checkScope/fetch/cache", async t => {
  const cacheDir = mkTmp(t, "uf-priority-hoppii-invalid-");
  fs.chmodSync(cacheDir, 0o700);
  let fetched = 0;
  let launched = 0;
  const deps = {
    ...hoppiiDeps({ onFetch: () => { fetched++; } }),
    launchBrowser: async () => {
      launched++;
      throw new Error("browser must not be launched");
    },
  };
  for (const bad of [
    { unread_only: "yes" },
    { query: "　" },
    { query: "   " },
    { query: 42 },
    { limit: 0 },
    { limit: 501 },
    { limit: 1.5 },
    { limit: "3" },
    { since: "2026-02-30" },
    { since: "2026-12-01 00:00" },
    { since: 123 },
  ]) {
    await assert.rejects(
      listHoppiiItems(
        { source: "all", profileDir: "/tmp/uf-priority-profile", cacheDir, ...bad },
        deps
      ),
      (err) => err.code === "INVALID_ARGUMENT"
    );
  }
  assert.equal(fetched, 0);
  assert.equal(launched, 0);
});

const DRY_ITEM_ID = "site:C1023:0123456789ab";

function dryResolvedItem(overrides = {}) {
  return {
    item_id: DRY_ITEM_ID,
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "サンプル資料",
    resolved_type: "single_file",
    artifacts: [
      {
        name: "notes.pdf",
        url: "https://courses.example.test/sample-course/notes.pdf",
        mime_hint: "application/pdf",
        size: 1234,
      },
    ],
    requires_human: true,
    notes: "確認メモ",
    ...overrides,
  };
}

test("REQ-004 fetch-items dry_run plans without writes, downloads, or ledger commits", async t => {
  const dir = mkTmp(t);
  const destRoot = path.join(dir, "materials");
  fs.mkdirSync(destRoot, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");
  let downloaderCalled = 0;
  const downloader = async () => {
    downloaderCalled++;
    throw new Error("downloader must not be called");
  };
  const options = {
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    env: process.env,
    downloader,
  };

  const result = await fetchCore({
    ...options,
    resolvedItems: [dryResolvedItem()],
    dry_run: true,
  });
  assert.equal(result.dry_run, true);
  assert.deepEqual(result.summary, {
    would_fetch: 1,
    success: 0,
    skipped_duplicate: 0,
    failed: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  const row = result.results[0];
  assert.equal(row.status, "would_fetch");
  assert.equal(row.requires_human, true);
  assert.equal(row.notes, "確認メモ");
  const expectedDest = path.join(destRoot, "模擬講義入門");
  assert.equal(row.dest_dir, expectedDest);
  assert.deepEqual(row.planned_artifacts, [
    {
      name: "notes.pdf",
      sanitized_name: "notes.pdf",
      planned_path: path.join(expectedDest, "notes.pdf"),
      mime_hint: "application/pdf",
      size: 1234,
      optional_bundle: false,
    },
  ]);
  assert.equal(downloaderCalled, 0);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.deepEqual(fs.readdirSync(destRoot), []);

  const metadata = await fetchCore({
    ...options,
    resolvedItems: [
      dryResolvedItem({
        item_id: "site:C1023:abcdef123456",
        resolved_type: "external_url",
        artifacts: [],
        requires_human: false,
        notes: "リンクのみ",
        metadata: { external_url: "https://example.test/resource", label: "sample" },
      }),
    ],
    dry_run: true,
  });
  assert.equal(metadata.results[0].status, "would_fetch");
  assert.deepEqual(metadata.results[0].planned_artifacts, []);
  assert.deepEqual(metadata.results[0].metadata, {
    external_url: "https://example.test/resource",
    label: "sample",
  });
  assert.equal(metadata.results[0].requires_human, false);
  assert.equal(metadata.results[0].notes, "リンクのみ");

  const missingInline = await fetchCore({
    ...options,
    resolvedItems: [
      dryResolvedItem({
        item_id: "wc:C1011:0123456789ab",
        source: "webclass",
        course_code: "C1011",
        course_name: "模擬数学１",
        resolved_type: "assignment_info",
        artifacts: [{ name: "info.md", kind: "info", mime_hint: "text/markdown" }],
      }),
    ],
    dry_run: true,
  });
  assert.equal(missingInline.dry_run, true);
  assert.equal(missingInline.results[0].status, "failed");
  assert.equal(missingInline.results[0].reason, "MISSING_INLINE_CONTENT");
  assert.equal(missingInline.summary.would_fetch, 0);
  assert.equal(missingInline.summary.failed, 1);
  assert.equal(missingInline.ok, false);

  const edge = await fetchCore({
    ...options,
    resolvedItems: [
      dryResolvedItem({
        item_id: "site:C1023:111111111111",
        resolved_type: "unavailable",
        artifacts: [],
      }),
      dryResolvedItem({
        item_id: "site:Z9999:222222222222",
        course_code: "Z9999",
        course_name: "未マップ科目",
      }),
    ],
    dry_run: true,
  });
  assert.deepEqual(edge.results.map((item) => item.reason), ["ITEM_UNAVAILABLE", "UNMAPPED_COURSE"]);

  const nonDry = await fetchCore({
    ...options,
    resolvedItems: [dryResolvedItem({ resolved_type: "unavailable", artifacts: [] })],
  });
  assert.equal("dry_run" in nonDry, false);
  assert.equal("would_fetch" in nonDry.summary, false);
});

test("REQ-004 dry_run skips pending journal replay and reports a warning", async t => {
  const dir = mkTmp(t);
  const destRoot = path.join(dir, "materials");
  fs.mkdirSync(destRoot, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");
  const pendingDir = manifestPath + ".pending";
  fs.mkdirSync(pendingDir);
  const transaction = {
    root: path.resolve(destRoot),
    updated_at: "2026-12-30T00:00:00.000Z",
    entries: {},
    files: [],
  };
  fs.writeFileSync(
    path.join(pendingDir, "transaction.json"),
    JSON.stringify(transaction)
  );
  const result = await fetchCore({
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    env: process.env,
    resolvedItems: [dryResolvedItem()],
    dry_run: true,
  });
  assert.equal(result.dry_run, true);
  assert.equal(
    result.warnings.some((warning) => warning.code === "PENDING_JOURNAL_PRESENT_DRY_RUN"),
    true
  );
  const warning = result.warnings.find((item) => item.code === "PENDING_JOURNAL_PRESENT_DRY_RUN");
  assert.equal(
    warning.message,
    "An uncommitted pending journal exists on disk; duplicate detection may change after recovery. Dry run did not replay or modify it."
  );
  assert.equal(fs.existsSync(manifestPath), false);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(pendingDir, "transaction.json"), "utf8")),
    transaction
  );
});

test("REQ-004 fetch-items item_ids dedupes first-wins, resolves live, and enforces matrix", async t => {
  const dir = mkTmp(t);
  const destRoot = path.join(dir, "materials");
  fs.mkdirSync(destRoot, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");
  mockSiteFetch(t);
  const options = {
    source: "site",
    course: "C1023",
    manifestPath,
    courseMapPath: fixtureMapPath,
    courseSitesPath: fixtureSitesPath,
  };
  const listed = await listItems(options);
  const first = listed.items[0].item_id;
  const second = listed.items[1].item_id;
  const fetched = await fetchItems({
    item_ids: [first, first, second],
    dry_run: true,
    manifestPath,
    courseMapPath: fixtureMapPath,
    courseSitesPath: fixtureSitesPath,
    destRoot,
    env: process.env,
  });
  assert.equal(fetched.dry_run, true);
  assert.deepEqual(
    fetched.results.map((item) => item.item_id),
    [first, second]
  );
  assert.equal(fetched.summary.would_fetch, 2);
  assert.deepEqual(fs.readdirSync(destRoot), []);

  let networkCalls = 0;
  t.mock.method(globalThis, "fetch", () => {
    networkCalls++;
    throw new Error("network disabled");
  });
  for (const [args, pattern] of [
    [{}, /resolved_items/],
    [{ resolved_items: [dryResolvedItem()], item_ids: [DRY_ITEM_ID] }, /resolved_items/],
    [{ item_ids: [] }, /item_ids/],
    [{ item_ids: [DRY_ITEM_ID, "site:C1023:xyz"] }, /item_ids/],
    [{ item_ids: "site:C1023:0123456789ab" }, /item_ids/],
    [{ item_ids: [DRY_ITEM_ID], dry_run: "yes" }, /dry_run/],
    [{ resolved_items: [], item_ids: undefined }, /resolved_items/],
  ]) {
    await assert.rejects(
      fetchItems({
        ...args,
        manifestPath,
        courseMapPath: fixtureMapPath,
        destRoot,
        env: process.env,
      }),
      (err) => err.code === "INVALID_ARGUMENT" && pattern.test(err.message)
    );
  }
  assert.equal(networkCalls, 0);
});

test("REQ-004 MCP fetch_items matrix and undefined omission across four tools", async () => {
  const fetchTool = MCP_TOOLS.find((tool) => tool.name === "fetch_items");
  assert.equal("required" in fetchTool.inputSchema, false);
  assert.equal(fetchTool.inputSchema.properties.item_ids.minItems, 1);
  assert.equal(fetchTool.inputSchema.properties.dry_run.type, "boolean");

  const updatesTool = MCP_TOOLS.find((tool) => tool.name === "get_course_updates");
  assert.equal(updatesTool.inputSchema.properties.no_commit.default, false);
  assert.equal(updatesTool.inputSchema.properties.kinds.minItems, 1);
  const itemsTool = MCP_TOOLS.find((tool) => tool.name === "list_items");
  assert.equal(itemsTool.inputSchema.properties.unfetched_only.default, false);
  assert.equal(itemsTool.inputSchema.properties.kinds.minItems, 1);
  const hoppiiTool = MCP_TOOLS.find((tool) => tool.name === "list_hoppii_items");
  assert.equal(hoppiiTool.inputSchema.properties.unread_only.default, false);
  assert.equal(hoppiiTool.inputSchema.properties.limit.maximum, 500);

  for (const [args, pattern] of [
    [{}, /resolved_items/],
    [{ resolved_items: [{ item_id: DRY_ITEM_ID }], item_ids: [DRY_ITEM_ID] }, /resolved_items/],
    [{ item_ids: [] }, /item_ids/],
    [{ item_ids: ["site:C1023:bad"] }, /item_ids/],
    [{ item_ids: [DRY_ITEM_ID], dry_run: "yes" }, /dry_run/],
  ]) {
    await assert.rejects(
      executeValidatedMcpTool("fetch_items", args, {
        handlers: { fetchItems: async () => assert.fail("handler must not run") },
      }),
      (err) => err.code === "INVALID_ARGUMENT" && pattern.test(err.message)
    );
  }

  const calls = [];
  const handlers = {
    fetchItems: async (opts) => { calls.push(["fetch_items", opts]); return { ok: true }; },
    listItems: async (opts) => { calls.push(["list_items", opts]); return { ok: true }; },
    getCourseUpdates: async (opts) => { calls.push(["get_course_updates", opts]); return { ok: true }; },
    listHoppiiItems: async (opts) => { calls.push(["list_hoppii_items", opts]); return { ok: true }; },
  };
  await executeValidatedMcpTool(
    "fetch_items",
    { item_ids: [DRY_ITEM_ID, DRY_ITEM_ID], dry_run: true },
    { handlers }
  );
  assert.deepEqual(calls.at(-1)[1].itemIds, [DRY_ITEM_ID]);
  assert.equal(calls.at(-1)[1].dryRun, true);
  assert.equal("resolvedItems" in calls.at(-1)[1], false);

  await executeValidatedMcpTool(
    "fetch_items",
    { resolved_items: [{ item_id: DRY_ITEM_ID }], item_ids: undefined, dry_run: undefined },
    { handlers }
  );
  assert.equal("itemIds" in calls.at(-1)[1], false);
  assert.equal("dryRun" in calls.at(-1)[1], false);

  await executeValidatedMcpTool(
    "list_items",
    { source: "site", course: "C1023", unfetched_only: undefined, kinds: undefined, query: undefined },
    { handlers }
  );
  for (const key of ["unfetched_only", "kinds", "query"]) {
    assert.equal(key in calls.at(-1)[1], false, key);
  }

  await executeValidatedMcpTool(
    "get_course_updates",
    { source: "site", no_commit: undefined, unfetched_only: undefined, kinds: undefined },
    { handlers }
  );
  for (const key of ["no_commit", "unfetched_only", "kinds"]) {
    assert.equal(key in calls.at(-1)[1], false, key);
  }

  await executeValidatedMcpTool(
    "list_hoppii_items",
    { unread_only: undefined, query: undefined, limit: undefined, since: undefined },
    { handlers }
  );
  for (const key of ["unread_only", "query", "limit", "since"]) {
    assert.equal(key in calls.at(-1)[1], false, key);
  }
});

test("REQ-004/005 CLI CSV validation, flag registration, and args-file exclusivity", async () => {
  for (const [command, flags] of Object.entries({
    "list-items": ["unfetched-only", "kinds", "query"],
    "get-course-updates": ["no-commit", "unfetched-only", "kinds"],
    "list-hoppii-items": ["unread-only", "query", "limit", "since"],
    "fetch-items": ["items", "item-ids", "dry-run"],
  })) {
    for (const flag of flags) {
      assert.ok(CLI_COMMAND_FLAGS[command].includes(flag), `${command} missing ${flag}`);
    }
  }
  assert.deepEqual(
    extractToolArgsFromFlags("list_items", {
      kinds: "file, quiz",
      query: "第1回",
      "unfetched-only": true,
    }),
    { unfetched_only: true, kinds: ["file", "quiz"], query: "第1回" }
  );
  assert.deepEqual(
    extractToolArgsFromFlags("fetch_items", {
      items: `${DRY_ITEM_ID}, site:C1023:abcdef123456`,
      "dry-run": true,
    }),
    { dry_run: true, item_ids: [DRY_ITEM_ID, "site:C1023:abcdef123456"] }
  );
  for (const [tool, flags, pattern] of [
    ["list_items", { kinds: "file,,quiz" }, /kinds/],
    ["list_items", { kinds: "file," }, /kinds/],
    ["list_items", { kinds: ",file" }, /kinds/],
    ["list_items", { kinds: "" }, /kinds/],
    ["fetch_items", { items: `${DRY_ITEM_ID},` }, /item IDs/],
    ["fetch_items", { items: `,${DRY_ITEM_ID}` }, /item IDs/],
    ["fetch_items", { "item-ids": `${DRY_ITEM_ID},,site:C1023:abcdef123456` }, /item IDs/],
    ["fetch_items", { items: DRY_ITEM_ID, "item-ids": DRY_ITEM_ID }, /cannot be combined/],
  ]) {
    assert.throws(
      () => extractToolArgsFromFlags(tool, flags),
      (err) => err.code === "INVALID_ARGUMENT" && pattern.test(err.message),
      JSON.stringify(flags)
    );
  }

  const calls = [];
  const handlers = {
    fetchItems: async (opts) => {
      calls.push(opts);
      return { ok: true };
    },
  };
  await dispatchMcpParityCommand({
    command: "fetch-items",
    args: { item_ids: [DRY_ITEM_ID], dry_run: true },
    flags: { items: "site:C1023:abcdef123456" },
    handlers,
  });
  assert.deepEqual(calls.at(-1).itemIds, ["site:C1023:abcdef123456"]);
  assert.equal(calls.at(-1).dryRun, true);

  for (const [args, flags, pattern] of [
    [{ resolved_items: [dryResolvedItem()] }, { items: DRY_ITEM_ID }, /resolved_items/],
    [{ resolved_items: [dryResolvedItem()] }, { "item-ids": DRY_ITEM_ID }, /resolved_items/],
    [{}, { items: DRY_ITEM_ID, "item-ids": DRY_ITEM_ID }, /cannot be combined/],
  ]) {
    await assert.rejects(
      dispatchMcpParityCommand({ command: "fetch_items", args, flags, handlers }),
      (err) => err.code === "INVALID_ARGUMENT" && pattern.test(err.message)
    );
  }

  const runCli = (cliArgs, input) =>
    spawnSync(process.execPath, [CLI_PATH, ...cliArgs], {
      encoding: "utf8",
      input,
      env: process.env,
    });
  let res = runCli(["list-hoppii-items", "--unread-only=false", "--source", "bogus"]);
  assert.equal(res.status, 1);
  assert.match(JSON.parse(res.stdout).error.message, /Invalid source: bogus/);
  res = runCli(["get-course-updates", "--no-commit=false", "--source", "bogus"]);
  assert.equal(res.status, 1);
  assert.match(JSON.parse(res.stdout).error.message, /Source must be/);
  res = runCli(["list-items", "--source", "site", "--course", "C1023", "--kinds", "file,,quiz"]);
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  res = runCli(["fetch-items", "--items", DRY_ITEM_ID, "--item-ids", DRY_ITEM_ID]);
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  res = runCli(["fetch-items", "--items", "site:C1023:bad"]);
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  res = runCli(["fetch-items", "--input", "-", "--items", DRY_ITEM_ID], "[]");
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  res = runCli(
    ["fetch-items", "--args-file", "-", "--items", DRY_ITEM_ID],
    JSON.stringify({ resolved_items: [dryResolvedItem()] })
  );
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error.code, "INVALID_ARGUMENT");
  assert.match(JSON.parse(res.stdout).error.message, /resolved_items/);
});

test("A2-F4 strict item_ids CSV and dual-flag rejection stay limited to fetch-items", () => {
  const id2 = "site:C1023:abcdef123456";
  assert.throws(
    () => extractToolArgsFromFlags("fetch_items", { items: `${DRY_ITEM_ID},` }),
    (err) => err.code === "INVALID_ARGUMENT" && /item IDs/.test(err.message)
  );
  assert.throws(
    () => extractToolArgsFromFlags("fetch_items", { items: DRY_ITEM_ID, "item-ids": DRY_ITEM_ID }),
    (err) => err.code === "INVALID_ARGUMENT" && /cannot be combined/.test(err.message)
  );
  assert.deepEqual(
    extractToolArgsFromFlags("resolve_items", { items: `${DRY_ITEM_ID},,${id2},` }),
    { item_ids: [DRY_ITEM_ID, id2] }
  );
  assert.deepEqual(
    extractToolArgsFromFlags("resolve_items", { items: DRY_ITEM_ID, "item-ids": DRY_ITEM_ID }),
    { item_ids: [DRY_ITEM_ID] }
  );
  assert.throws(
    () => extractToolArgsFromFlags("resolve_items", { items: DRY_ITEM_ID, "item-ids": id2 }),
    (err) => err.code === "INVALID_ARGUMENT" && /Conflicting values/.test(err.message)
  );
});

const MOODLE_DRY_ORIGIN = "https://cms.cis.k.hosei.ac.jp";
const MOODLE_DRY_RESOURCE_URL = `${MOODLE_DRY_ORIGIN}/mod/resource/view.php?id=10`;

function moodleDryResponse(url, { status = 200, headers = {}, html = "", json } = {}) {
  return {
    url: () => url,
    ok: () => status >= 200 && status < 300,
    status: () => status,
    headers: () => headers,
    text: async () => html,
    json: async () => json,
    dispose: async () => {},
  };
}

function moodleDryBrowser({
  headResource,
  getResource,
  pageEvaluate,
  moduleName = "resource",
  itemTitle = "講義資料PDF",
  itemUrl = MOODLE_DRY_RESOURCE_URL,
} = {}) {
  const calls = { get: [], head: [], post: [] };
  const state = JSON.stringify({
    section: [{ title: "Section A", cmlist: [10] }],
    cm: [{
      id: 10,
      anchor: "module-10",
      module: moduleName,
      name: itemTitle,
      url: itemUrl,
      uservisible: true,
    }],
  });
  const request = {
    get: async (url, options) => {
      calls.get.push({ url, options });
      if (url === `${MOODLE_DRY_ORIGIN}/course/view.php?id=501`) {
        return moodleDryResponse(url, {
          html: '<h1>模擬実習3</h1><script>{"sesskey":"sess-501"}</script>',
        });
      }
      if (getResource) return getResource(url, options);
      throw new Error(`Unexpected Moodle GET ${url}`);
    },
    head: async (url, options) => {
      calls.head.push({ url, options });
      if (headResource) return headResource(url, options);
      throw new Error(`Unexpected Moodle HEAD ${url}`);
    },
    post: async (url) => {
      calls.post.push({ url });
      return moodleDryResponse(url, { json: [{ data: state }] });
    },
  };
  const page = {
    config: {},
    evaluate: pageEvaluate || (async () => ({ files: [], videos: [] })),
  };
  const guard = {
    audit: { total_requests: 0, blocked_requests: [], allowed_safe_starts: [], mutating_requests_attempted: 0 },
    allowMaterialEntry() {},
    clearSafeStartPost() {},
  };
  const browser = {
    request,
    guard,
    withPage: async (fn) => fn(page, {}),
    close: async () => {},
  };
  return { browser, calls };
}

async function runMoodleDryRunFetch(t, browserBundle, { prepare } = {}) {
  const dir = mkTmp(t);
  const destRoot = path.join(dir, "materials");
  fs.mkdirSync(destRoot, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");
  const options = {
    source: "moodle",
    course: "501",
    manifestPath,
    courseMapPath: fixtureMapPath,
    destRoot,
    env: process.env,
    vpnFallback: (run) => run(),
  };
  const listed = await listItems(options);
  assert.equal(listed.items.length, 1);
  const itemId = listed.items[0].item_id;
  if (prepare) await prepare({ destRoot, manifestPath, itemId, listed });
  browserBundle.calls.get.length = 0;
  browserBundle.calls.head.length = 0;
  browserBundle.calls.post.length = 0;
  const result = await fetchItems({ ...options, item_ids: [itemId], dry_run: true });
  return { destRoot, manifestPath, itemId, result, calls: browserBundle.calls };
}

test("A2-F1 dry_run Moodle resource probing avoids GET for direct files and HEAD-unsupported servers", async t => {
  let activeBrowser = null;
  t.mock.method(DedicatedBrowser, "launch", async () => activeBrowser);
  const run = async (bundle) => {
    activeBrowser = bundle.browser;
    return runMoodleDryRunFetch(t, bundle);
  };

  const pdf = moodleDryBrowser({
    headResource: (url) => moodleDryResponse(url, {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="slides.pdf"',
        "content-length": "4321",
      },
    }),
    getResource: (url) => moodleDryResponse(url, {
      headers: { "content-type": "application/pdf" },
      html: "PDF",
    }),
  });
  const pdfRun = await run(pdf);
  assert.equal(pdfRun.calls.head.length, 1);
  assert.equal(pdfRun.calls.head[0].options.maxRedirects, 0);
  assert.equal(pdfRun.calls.get.length, 0);
  assert.equal(pdfRun.result.dry_run, true);
  assert.equal(pdfRun.result.summary.would_fetch, 1);
  assert.equal(pdfRun.result.results[0].status, "would_fetch");
  assert.equal(pdfRun.result.results[0].resolved_type, "single_file");
  assert.deepEqual(pdfRun.result.results[0].planned_artifacts, [{
    name: "slides.pdf",
    sanitized_name: "slides.pdf",
    planned_path: path.join(pdfRun.destRoot, "模擬実習3", "slides.pdf"),
    mime_hint: "application/pdf",
    size: 4321,
    optional_bundle: false,
    kind: "file",
  }]);

  const head405 = moodleDryBrowser({
    headResource: (url) => moodleDryResponse(url, { status: 405 }),
    getResource: (url) => moodleDryResponse(url, {
      headers: { "content-type": "application/pdf" },
      html: "PDF",
    }),
  });
  const run405 = await run(head405);
  assert.equal(run405.calls.head.length, 1);
  assert.equal(run405.calls.get.length, 0);
  assert.equal(run405.result.summary.would_fetch, 1);
  assert.equal(run405.result.results[0].status, "would_fetch");
  assert.equal(run405.result.results[0].resolved_type, "single_file");
  assert.match(run405.result.results[0].notes, /HEAD 非対応/);
  assert.equal(run405.result.results[0].dry_run_probe_skipped, "head_unsupported");
  assert.deepEqual(run405.result.results[0].planned_artifacts, [{
    name: "講義資料PDF",
    sanitized_name: "講義資料PDF",
    planned_path: path.join(run405.destRoot, "模擬実習3", "講義資料PDF"),
    mime_hint: "application/octet-stream",
    size: null,
    optional_bundle: false,
    kind: "file",
    dry_run_unprobed: true,
  }]);

  let directHeadCalls = 0;
  let directGetCalls = 0;
  const direct = await resolveMoodleItem({
    item: {
      item_id: "md:501:0123456789ab",
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3",
      title: "講義資料PDF",
      kind_hint: "file",
      type: "resource",
      url: MOODLE_DRY_RESOURCE_URL,
    },
    page: { evaluate: async () => ({}) },
    requestContext: {
      head: async (url, options) => {
        assert.equal(options.maxRedirects, 0);
        directHeadCalls++;
        return moodleDryResponse(url, { status: 405 });
      },
      get: async () => {
        directGetCalls++;
        throw new Error("GET must not be called");
      },
    },
    dryRun: true,
  });
  assert.equal(directHeadCalls, 1);
  assert.equal(directGetCalls, 0);
  assert.equal(direct.resolved_type, "single_file");
  assert.equal(direct.requires_human, false);
  assert.equal(direct.metadata.dry_run_probe_skipped, "head_unsupported");
  assert.match(direct.notes, /HEAD 非対応/);
  assert.equal(direct.artifacts[0].dry_run_unprobed, true);
  assert.equal(direct.artifacts[0].kind, "file");
  assert.equal(direct.artifacts[0].mime_hint, "application/octet-stream");
  assert.equal(direct.artifacts[0].size, null);

  const wrapperHtml = `<html><body><div id="region-main"><a href="${MOODLE_DRY_ORIGIN}/pluginfile.php/1/mod_resource/content/1/slides.pdf">slides.pdf</a></div></body></html>`;
  const wrapper = moodleDryBrowser({
    headResource: (url) => moodleDryResponse(url, {
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
    getResource: (url) => moodleDryResponse(url, {
      headers: { "content-type": "text/html; charset=utf-8" },
      html: wrapperHtml,
    }),
    pageEvaluate: async () => ({
      files: [{
        url: `${MOODLE_DRY_ORIGIN}/pluginfile.php/1/mod_resource/content/1/slides.pdf`,
        text: "slides.pdf",
      }],
      videos: [],
    }),
  });
  const wrapperRun = await run(wrapper);
  assert.equal(wrapperRun.calls.head.length, 1);
  assert.equal(wrapperRun.calls.get.length, 1);
  assert.equal(wrapperRun.calls.get[0].url, MOODLE_DRY_RESOURCE_URL);
  assert.equal(wrapperRun.calls.get[0].options.maxRedirects, 0);
  assert.equal(wrapperRun.result.summary.would_fetch, 1);
  assert.equal(wrapperRun.result.results[0].resolved_type, "single_file");
  assert.equal(wrapperRun.result.results[0].planned_artifacts[0].name, "slides.pdf");
  assert.equal(wrapperRun.result.results[0].planned_artifacts[0].mime_hint, "application/pdf");
});

test("R2-F1 dry_run /mod/url/ HEAD 405 falls back to GET maxRedirects 0 and resolves external_url", async t => {
  let activeBrowser = null;
  t.mock.method(DedicatedBrowser, "launch", async () => activeBrowser);
  const url = `${MOODLE_DRY_ORIGIN}/mod/url/view.php?id=10`;
  const bundle = moodleDryBrowser({
    moduleName: "url",
    itemTitle: "外部参考資料",
    itemUrl: url,
    headResource: (reqUrl, options) => {
      assert.equal(reqUrl, url);
      assert.equal(options.maxRedirects, 0);
      return moodleDryResponse(reqUrl, { status: 405 });
    },
    getResource: (reqUrl, options) => {
      if (reqUrl !== url) throw new Error(`Unexpected GET ${reqUrl}`);
      assert.equal(options.maxRedirects, 0);
      return moodleDryResponse(reqUrl, {
        status: 302,
        headers: { location: "https://example.com/materials/intro" },
      });
    },
  });
  activeBrowser = bundle.browser;
  const run = await runMoodleDryRunFetch(t, bundle);
  assert.equal(run.calls.head.length, 1);
  const urlGets = run.calls.get.filter((call) => call.url === url);
  assert.equal(urlGets.length, 1);
  assert.equal(urlGets[0].options.maxRedirects, 0);
  assert.equal(run.result.dry_run, true);
  assert.equal(run.result.summary.would_fetch, 1);
  assert.equal(run.result.summary.failed, 0);
  assert.equal(run.result.results[0].status, "would_fetch");
  assert.equal(run.result.results[0].resolved_type, "external_url");
  assert.equal(run.result.results[0].metadata.external_url, "https://example.com/materials/intro");
  assert.deepEqual(run.result.results[0].planned_artifacts, []);
});

test("R2-F2 dry_run HEAD 405 keeps dry_run_unprobed and treats verified existing files as skipped_duplicate", async t => {
  let activeBrowser = null;
  t.mock.method(DedicatedBrowser, "launch", async () => activeBrowser);
  const makeBundle = () => moodleDryBrowser({
    headResource: (reqUrl, options) => {
      assert.equal(reqUrl, MOODLE_DRY_RESOURCE_URL);
      assert.equal(options.maxRedirects, 0);
      return moodleDryResponse(reqUrl, { status: 405 });
    },
    getResource: (reqUrl) => {
      throw new Error(`GET must not run for HEAD-unsupported resource during dry_run: ${reqUrl}`);
    },
  });

  const unfetchedBundle = makeBundle();
  activeBrowser = unfetchedBundle.browser;
  const unfetched = await runMoodleDryRunFetch(t, unfetchedBundle);
  assert.equal(unfetched.result.summary.would_fetch, 1);
  const unfetchedResult = unfetched.result.results[0];
  assert.equal(unfetchedResult.status, "would_fetch");
  assert.equal(unfetchedResult.dry_run_probe_skipped, "head_unsupported");
  assert.equal(unfetchedResult.planned_artifacts[0].dry_run_unprobed, true);
  assert.equal(unfetchedResult.planned_artifacts[0].kind, "file");
  assert.equal(unfetchedBundle.calls.get.filter((call) => call.url === MOODLE_DRY_RESOURCE_URL).length, 0);

  const content = Buffer.from("%PDF-1.4 prefetched fixture\n");
  const writeExistingManifest = async ({ destRoot, manifestPath, itemId, createFile }) => {
    const destDir = path.join(destRoot, "模擬実習3");
    const filePath = path.join(destDir, "slides.pdf");
    if (createFile) {
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(filePath, content);
    }
    fs.writeFileSync(manifestPath, JSON.stringify({
      version: 1,
      base_dir: destRoot,
      entries: {
        [itemId]: {
          item_id: itemId,
          source: "moodle",
          course_code: "501",
          course_name: "模擬実習3",
          title: "講義資料PDF",
          resolved_type: "single_file",
          artifacts: [{
            name: "slides.pdf",
            requested_name: "slides.pdf",
            url: `${MOODLE_DRY_ORIGIN}/pluginfile.php/1/mod_resource/content/1/slides.pdf`,
            path: filePath,
            sha256: crypto.createHash("sha256").update(content).digest("hex"),
            size: content.length,
            mime: "application/pdf",
          }],
          fetched_at: "2026-12-29T00:00:00.000Z",
          actor: "test",
        },
      },
    }, null, 2));
  };

  const prefetchedBundle = makeBundle();
  activeBrowser = prefetchedBundle.browser;
  const prefetched = await runMoodleDryRunFetch(t, prefetchedBundle, {
    prepare: (ctx) => writeExistingManifest({ ...ctx, createFile: true }),
  });
  assert.equal(prefetched.result.dry_run, true);
  assert.equal(prefetched.result.summary.skipped_duplicate, 1);
  assert.equal(prefetched.result.summary.would_fetch, 0);
  assert.equal(prefetched.result.results[0].status, "skipped_duplicate");
  assert.equal(
    prefetched.result.results[0].artifacts[0].path,
    path.join(prefetched.destRoot, "模擬実習3", "slides.pdf")
  );
  assert.equal(prefetched.result.warnings.some((w) => w.code === "LEDGER_FILE_MISSING_REFETCH"), false);
  const probeWarning = prefetched.result.warnings.find((w) => w.code === "DRY_RUN_PROBE_SKIPPED");
  assert.ok(probeWarning);
  assert.equal(probeWarning.item_id, prefetched.itemId);
  assert.equal(
    probeWarning.message,
    "Server did not support HEAD during dry_run; remote filename changes could not be verified, treating existing local files as up to date."
  );
  assert.equal(prefetchedBundle.calls.head.length, 1);
  assert.equal(prefetchedBundle.calls.get.filter((call) => call.url === MOODLE_DRY_RESOURCE_URL).length, 0);

  const missingBundle = makeBundle();
  activeBrowser = missingBundle.browser;
  const missing = await runMoodleDryRunFetch(t, missingBundle, {
    prepare: (ctx) => writeExistingManifest({ ...ctx, createFile: false }),
  });
  assert.equal(missing.result.summary.would_fetch, 1);
  assert.equal(missing.result.summary.skipped_duplicate, 0);
  assert.equal(missing.result.results[0].status, "would_fetch");
  assert.ok(missing.result.warnings.some((w) => w.code === "LEDGER_FILE_MISSING_REFETCH"));
  assert.equal(missing.result.warnings.some((w) => w.code === "DRY_RUN_PROBE_SKIPPED"), false);
});

test("R2-F3 dry_run /mod/resource/ second HEAD 405 on same-origin non-pluginfile avoids GET", async t => {
  let activeBrowser = null;
  t.mock.method(DedicatedBrowser, "launch", async () => activeBrowser);
  const redirectTarget = `${MOODLE_DRY_ORIGIN}/mod/resource/view.php?id=10&section=1`;
  const bundle = moodleDryBrowser({
    headResource: (reqUrl, options) => {
      assert.equal(options.maxRedirects, 0);
      if (reqUrl === MOODLE_DRY_RESOURCE_URL) {
        return moodleDryResponse(reqUrl, { status: 302, headers: { location: redirectTarget } });
      }
      if (reqUrl === redirectTarget) return moodleDryResponse(reqUrl, { status: 405 });
      throw new Error(`Unexpected HEAD ${reqUrl}`);
    },
    getResource: (reqUrl) => {
      throw new Error(`GET must not run during dry_run resource resolution: ${reqUrl}`);
    },
  });
  activeBrowser = bundle.browser;
  const run = await runMoodleDryRunFetch(t, bundle);
  assert.equal(run.calls.head.length, 2);
  assert.deepEqual(run.calls.head.map((call) => call.url), [MOODLE_DRY_RESOURCE_URL, redirectTarget]);
  assert.ok(run.calls.head.every((call) => call.options.maxRedirects === 0));
  assert.equal(
    run.calls.get.filter((call) => call.url === MOODLE_DRY_RESOURCE_URL || call.url === redirectTarget).length,
    0
  );
  assert.equal(run.result.summary.would_fetch, 1);
  assert.equal(run.result.results[0].status, "would_fetch");
  assert.equal(run.result.results[0].resolved_type, "single_file");
  assert.equal(run.result.results[0].dry_run_probe_skipped, "head_unsupported");
  assert.equal(run.result.results[0].planned_artifacts[0].name, "講義資料PDF");
  assert.equal(run.result.results[0].planned_artifacts[0].kind, "file");
  assert.equal(run.result.results[0].planned_artifacts[0].dry_run_unprobed, true);
});

test("R2 regression HEAD 3xx pluginfile redirect avoids GET and login redirect requires session", async t => {
  let activeBrowser = null;
  t.mock.method(DedicatedBrowser, "launch", async () => activeBrowser);
  const pluginfileUrl = `${MOODLE_DRY_ORIGIN}/pluginfile.php/1/mod_resource/content/1/slides.pdf`;
  const makePluginBundle = (secondStatus) => moodleDryBrowser({
    headResource: (reqUrl, options) => {
      assert.equal(options.maxRedirects, 0);
      if (reqUrl === MOODLE_DRY_RESOURCE_URL) {
        return moodleDryResponse(reqUrl, { status: 302, headers: { location: pluginfileUrl } });
      }
      if (reqUrl === pluginfileUrl) {
        if (secondStatus === 200) {
          return moodleDryResponse(reqUrl, {
            status: 200,
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="slides.pdf"',
              "content-length": "1234",
            },
          });
        }
        return moodleDryResponse(reqUrl, { status: 405 });
      }
      throw new Error(`Unexpected HEAD ${reqUrl}`);
    },
    getResource: (reqUrl) => {
      throw new Error(`GET must not run for pluginfile redirect during dry_run: ${reqUrl}`);
    },
  });

  for (const secondStatus of [200, 405]) {
    const bundle = makePluginBundle(secondStatus);
    activeBrowser = bundle.browser;
    const run = await runMoodleDryRunFetch(t, bundle);
    assert.equal(run.calls.head.length, 2);
    assert.deepEqual(run.calls.head.map((call) => call.url), [MOODLE_DRY_RESOURCE_URL, pluginfileUrl]);
    assert.equal(
      run.calls.get.filter((call) => call.url === MOODLE_DRY_RESOURCE_URL || call.url === pluginfileUrl).length,
      0
    );
    assert.equal(run.result.summary.would_fetch, 1);
    const result = run.result.results[0];
    assert.equal(result.status, "would_fetch");
    assert.equal(result.resolved_type, "single_file");
    assert.equal(result.planned_artifacts[0].name, "slides.pdf");
    assert.equal(result.planned_artifacts[0].mime_hint, "application/pdf");
    assert.equal("dry_run_unprobed" in result.planned_artifacts[0], false);
    assert.equal("dry_run_probe_skipped" in result, false);
  }

  const loginBundle = moodleDryBrowser({
    headResource: (reqUrl, options) => {
      assert.equal(options.maxRedirects, 0);
      if (reqUrl === MOODLE_DRY_RESOURCE_URL) {
        return moodleDryResponse(reqUrl, {
          status: 302,
          headers: { location: `${MOODLE_DRY_ORIGIN}/login/index.php` },
        });
      }
      throw new Error(`Unexpected HEAD ${reqUrl}`);
    },
    getResource: (reqUrl) => {
      throw new Error(`GET must not run when redirected to login: ${reqUrl}`);
    },
  });
  activeBrowser = loginBundle.browser;
  await assert.rejects(
    runMoodleDryRunFetch(t, loginBundle),
    (err) => err?.name === "SessionRequiredError" && err?.code === "SESSION_REQUIRED"
  );
});

test("A3-F1 dry_run /mod/url/ non-HTML HEAD response skips body GET via public fetchItems", async t => {
  let activeBrowser = null;
  t.mock.method(DedicatedBrowser, "launch", async () => activeBrowser);
  const url = `${MOODLE_DRY_ORIGIN}/mod/url/view.php?id=10`;
  const cases = [
    {
      name: "HEAD 200 application/pdf",
      headers: {
        "content-type": "application/pdf",
        "content-length": "2048",
      },
    },
    {
      name: "HEAD 200 text/html with Content-Disposition",
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-disposition": 'attachment; filename="handout.pdf"',
      },
    },
  ];

  for (const c of cases) {
    const bundle = moodleDryBrowser({
      moduleName: "url",
      itemTitle: "外部参考資料",
      itemUrl: url,
      headResource: (reqUrl, options) => {
        assert.equal(reqUrl, url, c.name);
        assert.equal(options.maxRedirects, 0, c.name);
        return moodleDryResponse(reqUrl, { status: 200, headers: c.headers });
      },
      getResource: (reqUrl) => {
        throw new Error(`GET must not run for ${c.name}: ${reqUrl}`);
      },
    });
    activeBrowser = bundle.browser;
    const run = await runMoodleDryRunFetch(t, bundle);
    assert.equal(bundle.calls.head.length, 1, c.name);
    assert.equal(bundle.calls.head[0].url, url, c.name);
    assert.equal(bundle.calls.get.length, 0, c.name);
    assert.equal(run.result.safety_audit.blocked_requests.length, 0, c.name);
    assert.equal(bundle.browser.guard.audit.blocked_requests.length, 0, c.name);
    assert.equal(run.result.dry_run, true, c.name);
    assert.equal(run.result.results[0].resolved_type, "unavailable", c.name);
    assert.equal(run.result.results[0].status, "failed", c.name);
    assert.equal(run.result.results[0].reason, "ITEM_UNAVAILABLE", c.name);
    assert.match(run.result.results[0].message, /dry-run時は本文GETを省略/, c.name);
    assert.equal(fs.existsSync(run.manifestPath), false, c.name);
    assert.deepEqual(fs.readdirSync(run.destRoot), [], c.name);
  }

  const direct = await resolveMoodleItem({
    item: {
      item_id: "md:501:0123456789ab",
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3",
      title: "外部参考資料",
      kind_hint: "url",
      type: "url",
      url,
    },
    page: { evaluate: async () => { throw new Error("page must not be evaluated"); } },
    requestContext: {
      head: async (reqUrl, options) => {
        assert.equal(reqUrl, url);
        assert.equal(options.maxRedirects, 0);
        return moodleDryResponse(reqUrl, {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-length": "2048",
          },
        });
      },
      get: async () => {
        throw new Error("GET must not be called for non-HTML /mod/url/ in dry_run");
      },
    },
    dryRun: true,
  });
  assert.equal(direct.resolved_type, "unavailable");
  assert.equal(direct.requires_human, true);
  assert.deepEqual(direct.artifacts, []);
  assert.equal(direct.metadata.checked_url, url);
  assert.equal(direct.metadata.content_type, "application/pdf");
  assert.equal(direct.metadata.dry_run_non_html_skipped, true);
});

function webclassDryResponse(url, { status = 200, headers = {}, html = "" } = {}) {
  return {
    url: () => url,
    ok: () => status >= 200 && status < 300,
    status: () => status,
    headers: () => headers,
    text: async () => html,
    dispose: async () => {},
  };
}

test("A3-F2 WebClass file_down dryRun gates GET on HTML intermediate HEAD evidence", async () => {
  const base = "https://lms2025.hosei.ac.jp/webclass";
  const fileDownUrl = `${base}/file_down.php?file_name=handout.pdf`;
  const downloadUrl = `${base}/download.php/12345/handout.pdf`;
  const intermediateHtml = `<html><body><a href="/webclass/download.php/12345/handout.pdf">Download</a></body></html>`;

  // 1. HTML intermediate page: HEAD 200 text/html then GET(maxRedirects: 0) 200 text/html.
  {
    const calls = { head: [], get: [] };
    const requestContext = {
      head: async (url, options) => {
        calls.head.push({ url, options });
        return webclassDryResponse(url, {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      },
      get: async (url, options) => {
        calls.get.push({ url, options });
        return webclassDryResponse(url, {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
          html: intermediateHtml,
        });
      },
    };
    const artifacts = await resolveWebClassFileDownArtifacts(
      [{ href: fileDownUrl }],
      [],
      { requestContext, title: "配布資料", dryRun: true }
    );
    assert.equal(calls.head.length, 1);
    assert.deepEqual(calls.head[0].options, { maxRedirects: 0, timeout: 15000 });
    assert.equal(calls.get.length, 1);
    assert.deepEqual(calls.get[0].options, { maxRedirects: 0, timeout: 15000 });
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].url, downloadUrl);
  }

  // 2. Direct file responses: no GET, original file_down.php URL is retained.
  for (const headers of [
    { "content-type": "application/pdf" },
    {
      "content-type": "text/html; charset=utf-8",
      "content-disposition": 'attachment; filename="handout.pdf"',
    },
  ]) {
    const calls = { head: [], get: [] };
    const requestContext = {
      head: async (url, options) => {
        calls.head.push({ url, options });
        return webclassDryResponse(url, { status: 200, headers });
      },
      get: async (url) => {
        calls.get.push({ url });
        throw new Error(`GET must not run for direct file response: ${url}`);
      },
    };
    const artifacts = await resolveWebClassFileDownArtifacts(
      [{ href: fileDownUrl }],
      [],
      { requestContext, title: "配布資料", dryRun: true }
    );
    assert.equal(calls.head.length, 1);
    assert.equal(calls.get.length, 0);
    assert.equal(artifacts[0].url, fileDownUrl);
  }

  // 3. Redirect response: no GET.
  {
    const calls = { head: [], get: [] };
    const requestContext = {
      head: async (url, options) => {
        calls.head.push({ url, options });
        return webclassDryResponse(url, {
          status: 302,
          headers: { location: downloadUrl },
        });
      },
      get: async (url) => {
        calls.get.push({ url });
        throw new Error(`GET must not run for redirect response: ${url}`);
      },
    };
    const artifacts = await resolveWebClassFileDownArtifacts(
      [{ href: fileDownUrl }],
      [],
      { requestContext, title: "配布資料", dryRun: true }
    );
    assert.equal(calls.head.length, 1);
    assert.equal(calls.get.length, 0);
    assert.equal(artifacts[0].url, fileDownUrl);
  }

  // 4a. HEAD unsupported (405): no GET.
  {
    const calls = { head: [], get: [] };
    const requestContext = {
      head: async (url, options) => {
        calls.head.push({ url, options });
        return webclassDryResponse(url, { status: 405 });
      },
      get: async (url) => {
        calls.get.push({ url });
        throw new Error(`GET must not run when HEAD is unsupported: ${url}`);
      },
    };
    const artifacts = await resolveWebClassFileDownArtifacts(
      [{ href: fileDownUrl }],
      [],
      { requestContext, title: "配布資料", dryRun: true }
    );
    assert.equal(calls.head.length, 1);
    assert.equal(calls.get.length, 0);
    assert.equal(artifacts[0].url, fileDownUrl);
  }

  // 4b. Context without head method: no GET.
  {
    const calls = { get: [] };
    const requestContext = {
      get: async (url) => {
        calls.get.push({ url });
        throw new Error(`GET must not run without head support: ${url}`);
      },
    };
    const artifacts = await resolveWebClassFileDownArtifacts(
      [{ href: fileDownUrl }],
      [],
      { requestContext, title: "配布資料", dryRun: true }
    );
    assert.equal(calls.get.length, 0);
    assert.equal(artifacts[0].url, fileDownUrl);
  }

  // 5. Control: dryRun false keeps the legacy GET-based HTML unwrapping.
  {
    const calls = { get: [] };
    const requestContext = {
      get: async (url, options) => {
        calls.get.push({ url, options });
        return webclassDryResponse(url, {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
          html: intermediateHtml,
        });
      },
    };
    const artifacts = await resolveWebClassFileDownArtifacts(
      [{ href: fileDownUrl }],
      [],
      { requestContext, title: "配布資料" }
    );
    assert.equal(calls.get.length, 1);
    assert.equal(calls.get[0].url, fileDownUrl);
    assert.deepEqual(calls.get[0].options, { timeout: 15000 });
    assert.equal(artifacts[0].url, downloadUrl);
  }
});
