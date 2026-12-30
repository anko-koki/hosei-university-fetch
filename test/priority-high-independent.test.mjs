import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  getCourseUpdates,
  listItems,
  listHoppiiItems,
  fetchItems as fetchItemsPublic,
  UniversityFetchError,
} from "../src/index.mjs";
import { fetchItems as fetchItemsCore } from "../src/layers/fetch.mjs";
import { courseSnapshotPath } from "../src/core/course-snapshots.mjs";
import { buildStableItemId } from "../src/core/id.mjs";
import {
  dispatchMcpParityCommand,
  extractToolArgsFromFlags,
  computeMcpCliExitCode,
  parseArgsFileText,
} from "../src/cli/mcp-parity.mjs";
import { createMcpHandler, executeValidatedMcpTool } from "../src/mcp/server.mjs";
import { DedicatedBrowser } from "../src/browser/context.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "university-fetch.mjs");
const ID1 = "wc:C0101:0123456789ab";
const ID2 = "wc:C0101:abcdef012345";
const ID3 = "site:S0001:0123456789ab";

function makeTmp(t, prefix = "uf-c-ind-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function treeSnapshot(root) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full);
      if (entry.isDirectory()) {
        out[rel] = { type: "dir" };
        walk(full);
      } else if (entry.isFile()) {
        const stat = fs.statSync(full);
        out[rel] = { type: "file", sha256: sha256(full), mtimeMs: stat.mtimeMs, size: stat.size };
      } else {
        out[rel] = { type: "other" };
      }
    }
  };
  walk(root);
  return out;
}

function isolatedCliEnv(tmp) {
  const configDir = path.join(tmp, "config");
  fs.mkdirSync(configDir, { recursive: true });
  return {
    ...process.env,
    HOME: tmp,
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(tmp, "cache"),
    UNIVERSITY_FETCH_MANIFEST_PATH: path.join(tmp, "manifest.json"),
    UNIVERSITY_FETCH_VPN_MODE: "disabled",
  };
}

function runCli(args, { env = process.env, input, timeout = 8000 } = {}) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env,
    input,
    timeout,
  });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // Keep null so callers can expose stdout/stderr on assertion failure.
  }
  return { ...result, json, elapsedMs: Date.now() - started };
}

function assertCliInvalid(t, env, args, label) {
  const result = runCli(args, { env, timeout: 8000 });
  assert.equal(result.error, undefined, `${label}: CLI timed out or failed to spawn (${result.error?.message})`);
  assert.equal(result.signal, null, `${label}: CLI received signal ${result.signal}`);
  assert.equal(result.status, 1, `${label}: expected exit 1, got ${result.status}; stdout=${result.stdout} stderr=${result.stderr}`);
  assert.ok(result.json, `${label}: expected JSON stdout, got ${result.stdout}`);
  assert.equal(result.json.ok, false, `${label}: expected ok=false`);
  assert.equal(result.json.error?.code, "INVALID_ARGUMENT", `${label}: unexpected error ${JSON.stringify(result.json.error)}`);
  return result;
}

// ---------------------------------------------------------------------------
// get-course-updates
// ---------------------------------------------------------------------------

const SITE_C0101 = Object.freeze({
  source: "site",
  course_code: "C0101",
  course_name: "模擬コースC0101",
  course_url: "https://materials.example.test/c0101/",
});
const SITE_C0101_OTHER = Object.freeze({
  source: "site",
  course_code: "C0102",
  course_name: "模擬コースC0102",
  course_url: "https://materials.example.test/c0102/",
});

function updateItem(item_id, title, url = "https://materials.example.test/c0101/file.pdf", kind_hint = "file") {
  return { item_id, title, url, kind_hint };
}

function siteReaders(list, courses = [SITE_C0101]) {
  return {
    site: {
      roster: async () => ({ courses, warnings: [] }),
      list,
    },
  };
}

function seedUpdateSnapshot(snapshotDir, entry, items, { revision = 1, checked_at = "2026-12-01T00:00:00.000Z" } = {}) {
  const file = courseSnapshotPath(snapshotDir, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        version: 1,
        revision,
        source: entry.source,
        course_code: entry.course_code,
        course_name: entry.course_name,
        checked_at,
        items,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  return file;
}

test("get-course-updates: no_commit reports baseline_missing/partial failure without writing snapshots", async (t) => {
  {
    const dir = makeTmp(t);
    const snapshotDir = path.join(dir, "snapshots");
    const manifestPath = path.join(dir, "manifest.json");
    const result = await getCourseUpdates(
      { source: "site", snapshotDir, manifestPath, no_commit: true },
      {
        readers: siteReaders(async () => ({
          items: [updateItem("item-a", "教材A")],
          warnings: [],
        })),
        now: () => new Date("2026-12-02T00:00:00.000Z"),
        mappings: [],
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.partial, false);
    assert.equal(result.committed, false);
    assert.equal("total_candidates" in result, false);
    assert.deepEqual(result.coverage.map((row) => [row.status, row.previous_checked_at, row.items]), [
      ["baseline_missing", null, 1],
    ]);
    assert.deepEqual(result.candidates, []);
    const snapshotFile = courseSnapshotPath(snapshotDir, SITE_C0101);
    assert.equal(fs.existsSync(snapshotFile), false);
    assert.equal(fs.existsSync(snapshotDir), false);
  }

  {
    const dir = makeTmp(t);
    const snapshotDir = path.join(dir, "snapshots");
    const manifestPath = path.join(dir, "manifest.json");
    const listing = siteReaders(
      async (entry) => {
        if (entry.course_code === SITE_C0101.course_code) {
          return { items: [updateItem("item-a", "教材A")], warnings: [] };
        }
        throw Object.assign(new Error("synthetic failure"), { code: "HTTP_ERROR" });
      },
      [SITE_C0101, SITE_C0101_OTHER]
    );
    const result = await getCourseUpdates(
      { source: "site", snapshotDir, manifestPath, no_commit: true },
      {
        readers: listing,
        now: () => new Date("2026-12-02T00:00:00.000Z"),
        mappings: [],
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.committed, false);
    assert.deepEqual(
      result.coverage.map((row) => row.status).sort(),
      ["baseline_missing", "failed"]
    );
    assert.equal(result.candidates.length, 0);
    assert.equal(fs.existsSync(courseSnapshotPath(snapshotDir, SITE_C0101)), false);
    assert.equal(fs.existsSync(courseSnapshotPath(snapshotDir, SITE_C0101_OTHER)), false);
    assert.equal(fs.existsSync(snapshotDir), false);
  }
});

test("get-course-updates: no_commit leaves an existing snapshot byte-for-byte and revision unchanged", async (t) => {
  const dir = makeTmp(t);
  const snapshotDir = path.join(dir, "snapshots");
  const manifestPath = path.join(dir, "manifest.json");
  const firstSeen = "2026-12-01T00:00:00.000Z";
  const file = seedUpdateSnapshot(
    snapshotDir,
    SITE_C0101,
    {
      "item-keep": { title: "旧題", available: true, first_seen_at: firstSeen },
      "item-remove": { title: "削除", available: true, first_seen_at: firstSeen },
    },
    { revision: 7, checked_at: firstSeen }
  );
  const bytesBefore = fs.readFileSync(file, "utf8");
  const past = new Date("2026-12-01T01:02:03.000Z");
  fs.utimesSync(file, past, past);
  const mtimeBefore = fs.statSync(file).mtimeMs;
  const dirEntriesBefore = fs.readdirSync(snapshotDir).sort();

  const result = await getCourseUpdates(
    {
      source: "site",
      snapshotDir,
      manifestPath,
      no_commit: true,
      pythonBin: path.join(dir, "must-not-run-python"),
    },
    {
      readers: siteReaders(async () => ({
        items: [
          updateItem("item-keep", "新題"),
          updateItem("item-add", "追加"),
        ],
        warnings: [],
      })),
      now: () => new Date("2026-12-03T00:00:00.000Z"),
      mappings: [],
    }
  );

  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(result.committed, false);
  assert.equal(result.coverage[0].status, "compared");
  assert.equal(result.coverage[0].previous_checked_at, firstSeen);
  assert.deepEqual(result.candidates.map((c) => c.kind).sort(), ["added", "removed", "renamed"]);
  assert.equal(fs.readFileSync(file, "utf8"), bytesBefore);
  assert.equal(fs.statSync(file).mtimeMs, mtimeBefore);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).revision, 7);
  assert.deepEqual(fs.readdirSync(snapshotDir).sort(), dirEntriesBefore);
});

test("get-course-updates: unfetched_only excludes fetched and ledger-warning null; full snapshot is still saved", async (t) => {
  const firstSeen = "2026-12-01T00:00:00.000Z";
  {
    const dir = makeTmp(t);
    const snapshotDir = path.join(dir, "snapshots");
    const manifestPath = path.join(dir, "manifest.json");
    const file = seedUpdateSnapshot(
      snapshotDir,
      SITE_C0101,
      {
        "item-fetched-rename": { title: "旧1", available: true, first_seen_at: firstSeen },
        "item-unfetched-rename": { title: "旧2", available: true, first_seen_at: firstSeen },
        "item-fetched-remove": { title: "削除", available: true, first_seen_at: firstSeen },
      },
      { revision: 1, checked_at: firstSeen }
    );
    writeJson(manifestPath, {
      version: 1,
      entries: {
        "item-fetched-rename": { item_id: "item-fetched-rename", artifacts: [] },
        "item-fetched-remove": { item_id: "item-fetched-remove", artifacts: [] },
      },
    });

    const result = await getCourseUpdates(
      { source: "site", snapshotDir, manifestPath, unfetched_only: true },
      {
        readers: siteReaders(async () => ({
          items: [
            updateItem("item-fetched-rename", "新1"),
            updateItem("item-unfetched-rename", "新2"),
            updateItem("item-new-unfetched", "追加"),
          ],
          warnings: [],
        })),
        now: () => new Date("2026-12-03T00:00:00.000Z"),
        mappings: [],
      }
    );

    assert.equal(result.ok, true);
    assert.equal(result.partial, false);
    assert.equal(result.total_candidates, 4);
    assert.equal("committed" in result, false);
    assert.deepEqual(
      result.candidates.map((c) => [c.item_id, c.kind, c.already_fetched]).sort(),
      [
        ["item-new-unfetched", "added", false],
        ["item-unfetched-rename", "renamed", false],
      ]
    );
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.revision, 2);
    assert.equal(saved.checked_at, "2026-12-03T00:00:00.000Z");
    assert.deepEqual(Object.keys(saved.items).sort(), [
      "item-fetched-rename",
      "item-new-unfetched",
      "item-unfetched-rename",
    ]);
    assert.equal(saved.items["item-fetched-rename"].title, "新1");
    assert.equal(saved.items["item-new-unfetched"].title, "追加");
  }

  {
    const dir = makeTmp(t);
    const snapshotDir = path.join(dir, "snapshots");
    const manifestPath = path.join(dir, "manifest.json");
    const file = seedUpdateSnapshot(
      snapshotDir,
      SITE_C0101,
      { "item-warn": { title: "旧題", available: true, first_seen_at: firstSeen } },
      { revision: 3, checked_at: firstSeen }
    );
    fs.writeFileSync(manifestPath, "{not-valid-json", "utf8");
    const bytesBefore = fs.readFileSync(file, "utf8");

    const result = await getCourseUpdates(
      { source: "site", snapshotDir, manifestPath, no_commit: true, unfetched_only: true },
      {
        readers: siteReaders(async () => ({
          items: [updateItem("item-warn", "新題")],
          warnings: [],
        })),
        now: () => new Date("2026-12-03T00:00:00.000Z"),
        mappings: [],
      }
    );

    assert.equal(result.ok, true);
    assert.equal(result.partial, false);
    assert.equal(result.committed, false);
    assert.equal(result.total_candidates, 1);
    assert.ok(result.warnings.some((w) => w.code === "LEDGER_READ_ERROR"));
    assert.deepEqual(result.candidates, []);
    assert.equal(fs.readFileSync(file, "utf8"), bytesBefore);
  }
});

test("get-course-updates: kinds accepts uppercase/trim/duplicates and unspecified output keys are absent", async (t) => {
  const firstSeen = "2026-12-01T00:00:00.000Z";
  {
    const dir = makeTmp(t);
    const snapshotDir = path.join(dir, "snapshots");
    const manifestPath = path.join(dir, "manifest.json");
    seedUpdateSnapshot(
      snapshotDir,
      SITE_C0101,
      {
        "item-rename": { title: "旧", available: true, first_seen_at: firstSeen },
        "item-avail": { title: "公開", available: false, first_seen_at: firstSeen },
        "item-unavail": { title: "非公開", available: true, first_seen_at: firstSeen },
        "item-remove": { title: "削除", available: true, first_seen_at: firstSeen },
      },
      { revision: 1, checked_at: firstSeen }
    );
    const result = await getCourseUpdates(
      {
        source: "site",
        snapshotDir,
        manifestPath,
        no_commit: true,
        kinds: [" ADDED ", "added", "Renamed", " became_unavailable "],
      },
      {
        readers: siteReaders(async () => ({
          items: [
            updateItem("item-added", "追加"),
            updateItem("item-rename", "新"),
            updateItem("item-avail", "公開", "https://materials.example.test/c0101/open.pdf"),
            updateItem("item-unavail", "非公開", ""),
          ],
          warnings: [],
        })),
        now: () => new Date("2026-12-03T00:00:00.000Z"),
        mappings: [],
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.partial, false);
    assert.equal(result.committed, false);
    assert.equal(result.total_candidates, 5);
    assert.deepEqual(result.candidates.map((c) => c.kind).sort(), ["added", "became_unavailable", "renamed"]);
  }

  {
    const dir = makeTmp(t);
    const snapshotDir = path.join(dir, "snapshots");
    const manifestPath = path.join(dir, "manifest.json");
    const result = await getCourseUpdates(
      { source: "site", snapshotDir, manifestPath },
      {
        readers: siteReaders(async () => ({
          items: [updateItem("item-a", "教材A")],
          warnings: [],
        })),
        now: () => new Date("2026-12-03T00:00:00.000Z"),
        mappings: [],
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.coverage[0].status, "baseline_created");
    assert.equal("committed" in result, false);
    assert.equal("total_candidates" in result, false);
    assert.equal(fs.existsSync(courseSnapshotPath(snapshotDir, SITE_C0101)), true);
  }
});

test("get-course-updates: CLI kinds flags normalize valid values and reject empty/unknown before handler", async (t) => {
  const dir = makeTmp(t);
  const snapshotDir = path.join(dir, "snapshots");
  const manifestPath = path.join(dir, "manifest.json");
  const firstSeen = "2026-12-01T00:00:00.000Z";
  seedUpdateSnapshot(
    snapshotDir,
    SITE_C0101,
    {
      "item-rename": { title: "旧", available: true, first_seen_at: firstSeen },
      "item-remove": { title: "削除", available: true, first_seen_at: firstSeen },
    },
    { revision: 1, checked_at: firstSeen }
  );
  let handlerCalls = 0;
  let captured = null;
  const result = await dispatchMcpParityCommand({
    command: "get-course-updates",
    flags: {
      source: "site",
      course: "C0101",
      "no-commit": true,
      "unfetched-only": true,
      kinds: " ADDED , added , Renamed ",
    },
    manifestPath,
    handlers: {
      getCourseUpdates: async (args) => {
        handlerCalls++;
        captured = args;
        return getCourseUpdates({ ...args, snapshotDir }, {
          readers: siteReaders(async () => ({
            items: [
              updateItem("item-rename", "新"),
              updateItem("item-added", "追加"),
            ],
            warnings: [],
          })),
          now: () => new Date("2026-12-03T00:00:00.000Z"),
          mappings: [],
        });
      },
    },
  });
  assert.equal(handlerCalls, 1);
  assert.deepEqual(captured.kinds, ["ADDED", "added", "Renamed"]);
  assert.equal(captured.no_commit, true);
  assert.equal(captured.unfetched_only, true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.candidates.map((c) => c.kind).sort(), ["added", "renamed"]);

  for (const malformed of ["added,,removed", "added,", "bogus"]) {
    let called = 0;
    await assert.rejects(
      dispatchMcpParityCommand({
        command: "get-course-updates",
        flags: { source: "site", course: "C0101", kinds: malformed, "no-commit": true },
        manifestPath,
        handlers: {
          getCourseUpdates: async () => {
            called++;
            return { ok: true };
          },
        },
      }),
      (err) => err?.code === "INVALID_ARGUMENT"
    );
    assert.equal(called, 0, `handler must not run for kinds=${malformed}`);
  }

  const env = isolatedCliEnv(makeTmp(t));
  for (const malformed of ["added,,removed", "added,", "bogus"]) {
    assertCliInvalid(
      t,
      env,
      [
        "get-course-updates",
        "--source",
        "site",
        "--course",
        "C0101",
        "--no-commit",
        "--kinds",
        malformed,
      ],
      `get-course-updates --kinds ${malformed}`
    );
  }
});

// ---------------------------------------------------------------------------
// list-items
// ---------------------------------------------------------------------------

const SITE_BASE_URL = "https://materials.example.test/s0001/";

function siteIndexHtml(rows) {
  const body = rows
    .map(
      ({ number, date, theme, href }) =>
        `<tr><td>${number} (${date})</td><td>${theme}</td><td></td><td><a href="${href}">${href}</a></td></tr>`
    )
    .join("");
  return `<!doctype html><html><body><table><tr><th>回</th><th>テーマ</th><th>内容</th><th>スライド</th></tr>${body}</table></body></html>`;
}

function siteFileUrl(href) {
  return new URL(href, SITE_BASE_URL).href;
}

function siteItemId(href) {
  return buildStableItemId({
    source: "site",
    courseCode: "S0001",
    normalizedUrl: siteFileUrl(href),
  });
}

function writeCourseSitesConfig(tmp, { includeMap = false } = {}) {
  const courseSitesPath = path.join(tmp, "course-sites.json");
  writeJson(courseSitesPath, {
    version: 1,
    courses: [
      {
        course_code: "S0001",
        course_name: "模擬コースS0001",
        course_url: SITE_BASE_URL,
        parser: "logic-schedule",
      },
    ],
  });
  if (!includeMap) return { courseSitesPath };
  const destRoot = path.join(tmp, "materials");
  fs.mkdirSync(destRoot, { recursive: true });
  const courseMapPath = path.join(tmp, "course-map.json");
  writeJson(courseMapPath, {
    version: 1,
    base_dir: destRoot,
    courses: [
      {
        canonical_code: "S0001",
        keys: ["site:S0001"],
        names: ["模擬コースS0001"],
        folder: "course-S0001",
      },
    ],
  });
  return { courseSitesPath, courseMapPath, destRoot };
}

test("list-items: composite filters, normalized title/section queries, total_items, and zero-match result", async (t) => {
  const tmp = makeTmp(t);
  const manifestPath = path.join(tmp, "manifest.json");
  const { courseSitesPath } = writeCourseSitesConfig(tmp);
  const alphaId = siteItemId("alpha.tex");
  const rows = [
    { number: 1, date: "2026/12/01", theme: "ＡＢＣ資料", href: "alpha.tex" },
    { number: 2, date: "2026/12/08", theme: "Ｉｎｔｒｏ資料", href: "beta.tex" },
    { number: 3, date: "2026/12/15", theme: "応用 signal", href: "gamma.tex" },
    { number: 4, date: "2026/12/22", theme: "別件", href: "delta.tex" },
  ];
  const html = siteIndexHtml(rows);
  writeJson(manifestPath, {
    version: 1,
    entries: { [alphaId]: { item_id: alphaId, artifacts: [] } },
  });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    requests++;
    assert.equal(String(url), SITE_BASE_URL);
    return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  });

  const baseOptions = { source: "site", course: "S0001", manifestPath, courseSitesPath };
  const unfiltered = await listItems(baseOptions);
  assert.equal(unfiltered.ok, true);
  assert.equal(unfiltered.partial, false);
  assert.equal(unfiltered.items.length, 4);
  assert.equal("total_items" in unfiltered, false);
  assert.equal(unfiltered.items[0].item_id, alphaId);
  assert.equal(unfiltered.items[0].already_fetched, true);
  assert.equal(unfiltered.items[1].already_fetched, false);

  const widthCase = await listItems({
    ...baseOptions,
    unfetched_only: true,
    kinds: [" FILE ", "file"],
    query: "第２回　ｉｎｔｒｏ",
  });
  assert.equal(widthCase.ok, true);
  assert.equal(widthCase.partial, false);
  assert.equal(widthCase.total_items, 4);
  assert.deepEqual(widthCase.items.map((item) => item.section), ["第2回"]);

  const titleWidthCase = await listItems({
    ...baseOptions,
    unfetched_only: true,
    kinds: ["file"],
    query: "ｓｉｇｎａｌ",
  });
  assert.deepEqual(titleWidthCase.items.map((item) => item.section), ["第3回"]);

  const sectionQuery = await listItems({ ...baseOptions, query: "第４回" });
  assert.deepEqual(sectionQuery.items.map((item) => item.section), ["第4回"]);

  const zero = await listItems({
    ...baseOptions,
    unfetched_only: true,
    kinds: ["file"],
    query: "no-such-material",
  });
  assert.equal(zero.ok, true);
  assert.equal(zero.partial, false);
  assert.equal(zero.total_items, 4);
  assert.deepEqual(zero.items, []);
  assert.equal(requests, 5);
});

test("list-items: invalid query/kinds are rejected before fetch/handler and via CLI", async (t) => {
  const tmp = makeTmp(t);
  const manifestPath = path.join(tmp, "manifest.json");
  const { courseSitesPath } = writeCourseSitesConfig(tmp);
  let fetches = 0;
  t.mock.method(globalThis, "fetch", () => {
    fetches++;
    throw new Error("fetch must not run for invalid list-items arguments");
  });

  const invalidCases = [
    { query: "　" },
    { query: "" },
    { query: "   " },
    { kinds: [] },
    { kinds: ["bogus"] },
    { kinds: ["file", ""] },
    { unfetched_only: "maybe" },
  ];
  for (const invalid of invalidCases) {
    await assert.rejects(
      listItems({
        source: "site",
        course: "S0001",
        manifestPath,
        courseSitesPath,
        ...invalid,
      }),
      (err) => err?.code === "INVALID_ARGUMENT",
      `listItems should reject ${JSON.stringify(invalid)}`
    );
    let handlerCalls = 0;
    const cliFlags = Object.fromEntries(
      Object.entries({ source: "site", course: "S0001", ...invalid }).map(([key, value]) => [
        key.replaceAll("_", "-"),
        value,
      ])
    );
    await assert.rejects(
      dispatchMcpParityCommand({
        command: "list-items",
        flags: cliFlags,
        manifestPath,
        handlers: {
          listItems: async () => {
            handlerCalls++;
            return { ok: true };
          },
        },
      }),
      (err) => err?.code === "INVALID_ARGUMENT",
      `CLI dispatch should reject ${JSON.stringify(invalid)}`
    );
    assert.equal(handlerCalls, 0, `handler must not run for ${JSON.stringify(invalid)}`);
  }
  assert.equal(fetches, 0);

  const env = isolatedCliEnv(makeTmp(t));
  assertCliInvalid(
    t,
    env,
    ["list-items", "--source", "site", "--course", "S0001", "--query", "　"],
    "list-items full-width-space query"
  );
  assertCliInvalid(
    t,
    env,
    ["list-items", "--source", "site", "--course", "S0001", "--kinds", "file,,"],
    "list-items empty kind element"
  );
  assertCliInvalid(
    t,
    env,
    ["list-items", "--source", "site", "--course", "S0001", "--kinds", "bogus"],
    "list-items unknown kind"
  );
});

// ---------------------------------------------------------------------------
// list-hoppii-items
// ---------------------------------------------------------------------------

const HOPPII_ACCOUNT = Object.freeze({
  username: "tester_dummy",
  backend: "keychain",
  configured: true,
});
const HOPPII_NOW_MS = Date.UTC(2026, 11, 20, 3, 0, 0);

function hoppiiMessage(nativeId, overrides = {}) {
  const native = String(nativeId);
  const item_id = `hoppii:msg:${native}`;
  return {
    item_id,
    source: "messages",
    native_id: native,
    folder: "inbox",
    title: `メッセージ件名${native}`,
    sender: `差出人${native}`,
    sender_affiliation: `所属${native}`,
    sent_date: "2026-12-01T12:00:00+09:00",
    opened_date: null,
    is_read: false,
    category_code: "0",
    category: `カテゴリ${native}`,
    urgent: false,
    deadline: null,
    has_attachment: false,
    portal_url: "https://portal.example.test/portal/u002/message.php",
    detail_args: { item_id },
    _detail_params: { user_idx: "1", msg_idx: native, msg_get_all: "0" },
    ...overrides,
  };
}

function hoppiiBulletin(nativeId, overrides = {}) {
  const native = String(nativeId);
  const item_id = `hoppii:bulletin:${native}`;
  return {
    item_id,
    source: "bulletin",
    native_id: native,
    scope: "active",
    title: `掲示件名${native}`,
    category: `掲示カテゴリ${native}`,
    sender: `掲示差出人${native}`,
    start_at: "2026-12-01T12:00:00+09:00",
    end_at: null,
    is_read: false,
    priority: null,
    has_attachment: false,
    body_preview: `本文プレビュー${native}`,
    body_truncated: false,
    portal_url: "https://portal.example.test/portal/u008/noticeTop.php",
    detail_args: { item_id },
    _detail_params: { notice_idx: native },
    ...overrides,
  };
}

function hoppiiMessagesResult(items, overrides = {}) {
  return {
    source: "messages",
    folder: "inbox",
    range: "all",
    items,
    count: items.length,
    unread_count: items.filter((item) => item.is_read === false).length,
    unknown_read_count: items.filter((item) => item.is_read === null).length,
    pages_fetched: 1,
    total_pages: 1,
    truncated: false,
    stopped_early: false,
    warnings: [],
    ...overrides,
  };
}

function hoppiiBulletinResult(items, overrides = {}) {
  return {
    source: "bulletin",
    scope: "active",
    items,
    count: items.length,
    unread_count: items.filter((item) => item.is_read === false).length,
    unknown_read_count: items.filter((item) => item.is_read === null).length,
    pages_fetched: 1,
    total_pages: 1,
    truncated: false,
    warnings: [],
    ...overrides,
  };
}

function createHoppiiHarness(t, { messages = [], bulletin = [], nowMs = HOPPII_NOW_MS } = {}) {
  const dir = makeTmp(t);
  const cacheDir = path.join(dir, "hoppii-cache");
  const counters = { messages: 0, bulletin: 0, browser: 0 };
  const second = {
    launchBrowser: async () => {
      counters.browser++;
      return { close: async () => {} };
    },
    fetchMessages: async () => {
      counters.messages++;
      return hoppiiMessagesResult(messages);
    },
    fetchBulletin: async () => {
      counters.bulletin++;
      return hoppiiBulletinResult(bulletin);
    },
    now: () => nowMs,
    accountIdentity: HOPPII_ACCOUNT,
  };
  const first = {
    profileDir: path.join(dir, "profile"),
    cacheDir,
    env: { ...process.env, HOME: dir },
  };
  return {
    dir,
    cacheDir,
    counters,
    run: (args = {}) => listHoppiiItems({ source: "all", ...first, ...args }, second),
  };
}

test("list-hoppii-items: unread_only filters false-only and query matches all five fields", async (t) => {
  const messages = [
    hoppiiMessage("1001", {
      title: "お知らせ ＡＬＰＨＡ",
      is_read: true,
      sender: "差出人title",
      sender_affiliation: "所属title",
      category: "カテゴリtitle",
    }),
    hoppiiMessage("1002", {
      title: "件名sender",
      sender: "CHARLIE送信者",
      sender_affiliation: "所属sender",
      category: "カテゴリsender",
      is_read: true,
    }),
    hoppiiMessage("1003", {
      title: "件名affil",
      sender: "差出人affil",
      sender_affiliation: "ＤＥＬＴＡ所属",
      category: "カテゴリaffil",
      is_read: true,
    }),
    hoppiiMessage("1004", {
      title: "件名category",
      sender: "差出人category",
      sender_affiliation: "所属category",
      category: "ECHOカテゴリ",
      is_read: true,
    }),
    hoppiiMessage("1005", { title: "既読", is_read: true }),
    hoppiiMessage("1006", { title: "未読", is_read: false }),
    hoppiiMessage("1007", { title: "既読不明", is_read: null }),
  ];
  const bulletin = [
    hoppiiBulletin("2001", {
      title: "掲示件名body",
      sender: "掲示差出人body",
      category: "掲示カテゴリbody",
      body_preview: "ＦＯＸＴＲＯＴ本文",
      is_read: true,
    }),
    hoppiiBulletin("2002", { title: "掲示既読", is_read: true }),
    hoppiiBulletin("2003", { title: "掲示未読", is_read: false }),
    hoppiiBulletin("2004", { title: "掲示既読不明", is_read: null }),
  ];
  const harness = createHoppiiHarness(t, { messages, bulletin });

  const expectations = [
    ["alpha", "hoppii:msg:1001"],
    ["charlie", "hoppii:msg:1002"],
    ["ｄｅｌｔａ", "hoppii:msg:1003"],
    ["echo", "hoppii:msg:1004"],
    ["foxtrot", "hoppii:bulletin:2001"],
  ];
  for (const [query, expectedId] of expectations) {
    const result = await harness.run({ query });
    assert.equal(result.ok, true);
    assert.deepEqual(result.items.map((item) => item.item_id), [expectedId], `query=${query}`);
    assert.equal(result.total_count, 1);
    assert.equal(result.truncated, false);
  }

  const unread = await harness.run({ unread_only: true });
  assert.equal(unread.ok, true);
  assert.deepEqual(unread.items.map((item) => item.item_id), ["hoppii:msg:1006", "hoppii:bulletin:2003"]);
  assert.ok(unread.items.every((item) => item.is_read === false));
  assert.equal(unread.items.some((item) => item.is_read === true || item.is_read === null), false);
  assert.equal(harness.counters.messages, 1);
  assert.equal(harness.counters.bulletin, 1);
});

test("list-hoppii-items: since boundary is JST midnight, excludes missing/invalid dates, rejects bad since", async (t) => {
  const messages = [
    hoppiiMessage("1101", { title: "exact-msg", sent_date: "2026-12-10T00:00:00+09:00" }),
    hoppiiMessage("1102", { title: "before-msg", sent_date: "2026-12-09T23:59:59+09:00" }),
    hoppiiMessage("1103", { title: "missing-msg", sent_date: null }),
    hoppiiMessage("1104", { title: "invalid-msg", sent_date: "2026-02-30T00:00:00+09:00" }),
  ];
  const bulletin = [
    hoppiiBulletin("2101", { title: "exact-bulletin", start_at: "2026-12-10T00:00:00+09:00" }),
    hoppiiBulletin("2102", { title: "before-bulletin", start_at: "2026-12-09 23:59:59" }),
    hoppiiBulletin("2103", { title: "missing-bulletin", start_at: null }),
    hoppiiBulletin("2104", { title: "invalid-bulletin", start_at: "not-a-date" }),
  ];
  const harness = createHoppiiHarness(t, { messages, bulletin });

  const dateOnly = await harness.run({ since: "2026-12-10" });
  assert.deepEqual(dateOnly.items.map((item) => item.item_id), [
    "hoppii:msg:1101",
    "hoppii:bulletin:2101",
  ]);
  assert.equal(dateOnly.total_count, 2);
  assert.equal(dateOnly.truncated, false);

  const explicitJstMidnight = await harness.run({ since: "2026-12-10T00:00:00+09:00" });
  assert.deepEqual(explicitJstMidnight.items.map((item) => item.item_id), [
    "hoppii:msg:1101",
    "hoppii:bulletin:2101",
  ]);

  const invalidSince = ["", "2026-02-30", "2026-12-10T00:00:00", "2026/12/10", "2026-12-10T25:00:00+09:00", 123];
  for (const since of invalidSince) {
    let launches = 0;
    let fetches = 0;
    const dir = makeTmp(t);
    await assert.rejects(
      () =>
        listHoppiiItems(
          {
            source: "all",
            cacheDir: path.join(dir, "cache"),
            profileDir: path.join(dir, "profile"),
            env: { ...process.env, HOME: dir },
            since,
          },
          {
            launchBrowser: async () => {
              launches++;
              return { close: async () => {} };
            },
            fetchMessages: async () => {
              fetches++;
              return hoppiiMessagesResult([]);
            },
            fetchBulletin: async () => {
              fetches++;
              return hoppiiBulletinResult([]);
            },
            accountIdentity: HOPPII_ACCOUNT,
          }
        ),
      (err) => err?.code === "INVALID_ARGUMENT",
      `since=${JSON.stringify(since)} should be rejected`
    );
    assert.equal(launches, 0);
    assert.equal(fetches, 0);
  }

  const env = isolatedCliEnv(makeTmp(t));
  assertCliInvalid(
    t,
    env,
    ["list-hoppii-items", "--since", "2026-02-30"],
    "list-hoppii-items invalid since"
  );
});

test("list-hoppii-items: limit returns first N in messages-then-bulletin order with intact coverage and exit 0", async (t) => {
  const messages = [
    hoppiiMessage("1201", { title: "M1", is_read: false }),
    hoppiiMessage("1202", { title: "M2", is_read: true }),
    hoppiiMessage("1203", { title: "M3", is_read: false }),
  ];
  const bulletin = [
    hoppiiBulletin("2201", { title: "B1", is_read: false }),
    hoppiiBulletin("2202", { title: "B2", is_read: true }),
    hoppiiBulletin("2203", { title: "B3", is_read: null }),
  ];
  const harness = createHoppiiHarness(t, { messages, bulletin });

  const full = await harness.run({});
  assert.deepEqual(full.items.map((item) => item.item_id), [
    "hoppii:msg:1201",
    "hoppii:msg:1202",
    "hoppii:msg:1203",
    "hoppii:bulletin:2201",
    "hoppii:bulletin:2202",
    "hoppii:bulletin:2203",
  ]);
  const fullCoverage = full.coverage.map(({ cache, ...rest }) => rest);

  const limited = await harness.run({ limit: 4 });
  assert.equal(limited.ok, true);
  assert.deepEqual(limited.items.map((item) => item.item_id), [
    "hoppii:msg:1201",
    "hoppii:msg:1202",
    "hoppii:msg:1203",
    "hoppii:bulletin:2201",
  ]);
  assert.equal(limited.total_count, 6);
  assert.equal(limited.truncated, true);
  assert.equal(limited.counts.total, 4);
  assert.equal(limited.counts.messages, 3);
  assert.equal(limited.counts.bulletin, 1);
  assert.equal(limited.counts.unread_messages, 2);
  assert.equal(limited.counts.unread_bulletin, 1);
  assert.equal(limited.coverage.length, 2);
  assert.deepEqual(limited.coverage.map((row) => row.status), ["ok", "ok"]);
  assert.deepEqual(limited.coverage.map(({ cache, ...rest }) => rest), fullCoverage);
  assert.equal(limited.coverage[0].count, 3);
  assert.equal(limited.coverage[1].count, 3);
  assert.equal(limited.coverage[0].truncated, false);
  assert.equal(limited.coverage[1].truncated, false);
  assert.equal(computeMcpCliExitCode("list-hoppii-items", limited), 0);
  assert.equal(computeMcpCliExitCode("list_hoppii_items", limited), 0);

  const minimum = await harness.run({ limit: 1 });
  assert.deepEqual(minimum.items.map((item) => item.item_id), ["hoppii:msg:1201"]);
  assert.equal(minimum.total_count, 6);
  assert.equal(minimum.truncated, true);
  assert.equal(minimum.counts.total, 1);
  const maximum = await harness.run({ limit: 500 });
  assert.equal(maximum.items.length, 6);
  assert.equal(maximum.total_count, 6);
  assert.equal(maximum.truncated, false);
  assert.equal(computeMcpCliExitCode("list-hoppii-items", maximum), 0);

  for (const badLimit of [0, 501, 1.5, -1]) {
    let launches = 0;
    let fetches = 0;
    const dir = makeTmp(t);
    await assert.rejects(
      () =>
        listHoppiiItems(
          {
            source: "all",
            cacheDir: path.join(dir, "cache"),
            profileDir: path.join(dir, "profile"),
            env: { ...process.env, HOME: dir },
            limit: badLimit,
          },
          {
            launchBrowser: async () => {
              launches++;
              return { close: async () => {} };
            },
            fetchMessages: async () => {
              fetches++;
              return hoppiiMessagesResult([]);
            },
            fetchBulletin: async () => {
              fetches++;
              return hoppiiBulletinResult([]);
            },
            accountIdentity: HOPPII_ACCOUNT,
          }
        ),
      (err) => err?.code === "INVALID_ARGUMENT",
      `limit=${badLimit} should be rejected`
    );
    assert.equal(launches, 0);
    assert.equal(fetches, 0);
  }

  const env = isolatedCliEnv(makeTmp(t));
  for (const badLimit of ["0", "501", "1.5"]) {
    assertCliInvalid(
      t,
      env,
      ["list-hoppii-items", "--limit", badLimit],
      `list-hoppii-items --limit ${badLimit}`
    );
  }
});

test("list-hoppii-items: filtered run does not pollute the cached full list", async (t) => {
  const messages = [
    hoppiiMessage("1301", { title: "案内A", is_read: false }),
    hoppiiMessage("1302", { title: "案内B", is_read: true }),
    hoppiiMessage("1303", { title: "その他", is_read: false }),
  ];
  const bulletin = [
    hoppiiBulletin("2301", { title: "案内C", is_read: false }),
    hoppiiBulletin("2302", { title: "掲示その他", is_read: true }),
  ];
  const harness = createHoppiiHarness(t, { messages, bulletin });

  const filtered = await harness.run({ unread_only: true, query: "案内", limit: 1 });
  assert.deepEqual(filtered.items.map((item) => item.item_id), ["hoppii:msg:1301"]);
  assert.equal(filtered.total_count, 2);
  assert.equal(filtered.truncated, true);
  assert.equal(harness.counters.messages, 1);
  assert.equal(harness.counters.bulletin, 1);

  const cacheFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith(".")) {
        try {
          const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
          if (parsed?.kind === "list" && parsed?.value?.items) cacheFiles.push(parsed);
        } catch {
          // Ignore non-cache JSON files.
        }
      }
    }
  };
  walk(harness.cacheDir);
  assert.equal(cacheFiles.length, 2);
  const cachedIds = cacheFiles.flatMap((entry) => entry.value.items.map((item) => item.item_id)).sort();
  assert.deepEqual(cachedIds, [
    "hoppii:msg:1301",
    "hoppii:msg:1302",
    "hoppii:msg:1303",
    "hoppii:bulletin:2301",
    "hoppii:bulletin:2302",
  ].sort());

  const all = await harness.run({});
  assert.deepEqual(all.items.map((item) => item.item_id), [
    "hoppii:msg:1301",
    "hoppii:msg:1302",
    "hoppii:msg:1303",
    "hoppii:bulletin:2301",
    "hoppii:bulletin:2302",
  ]);
  assert.equal(harness.counters.messages, 1);
  assert.equal(harness.counters.bulletin, 1);
});

// ---------------------------------------------------------------------------
// fetch-items
// ---------------------------------------------------------------------------

test("fetch-items: item_ids dedupe/exclusivity in MCP, CLI dispatch, and public core", async () => {
  const mcpCalls = [];
  const mcpHandler = createMcpHandler({
    defaultActor: "tester",
    handlers: {
      fetchItems: async (options) => {
        mcpCalls.push(options);
        return { ok: true, summary: {}, results: [] };
      },
    },
  });
  const callMcp = async (args) => {
    const response = await mcpHandler.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "fetch_items", arguments: args },
    });
    return {
      isError: response.result.isError,
      payload: JSON.parse(response.result.content[0].text),
    };
  };

  const deduped = await callMcp({ item_ids: [ID2, ID1, ID2, ID1], dry_run: true });
  assert.equal(deduped.isError, false);
  assert.deepEqual(mcpCalls.at(-1).itemIds, [ID2, ID1]);
  assert.equal(mcpCalls.at(-1).dryRun, true);

  for (const args of [
    { resolved_items: [{ item_id: ID1 }], item_ids: [ID1] },
    {},
  ]) {
    const rejected = await callMcp(args);
    assert.equal(rejected.isError, true);
    assert.equal(rejected.payload.error.code, "INVALID_ARGUMENT");
    assert.match(rejected.payload.error.message, /resolved_items/);
  }

  const cliCalls = [];
  const handlers = {
    fetchItems: async (options) => {
      cliCalls.push(options);
      return { ok: true, summary: {}, results: [] };
    },
  };
  await dispatchMcpParityCommand({
    command: "fetch-items",
    flags: { items: `${ID1},${ID2},${ID1}`, "dry-run": "true" },
    handlers,
    defaultActor: "tester",
  });
  assert.deepEqual(cliCalls.at(-1).itemIds, [ID1, ID2]);
  assert.equal(cliCalls.at(-1).dryRun, true);
  await dispatchMcpParityCommand({
    command: "fetch-items",
    flags: { "item-ids": `${ID2},${ID1},${ID2}`, "dry-run": "false" },
    handlers,
    defaultActor: "tester",
  });
  assert.deepEqual(cliCalls.at(-1).itemIds, [ID2, ID1]);
  assert.equal(cliCalls.at(-1).dryRun, false);

  const parsedArgs = parseArgsFileText(
    JSON.stringify({ item_ids: [ID2, ID1, ID2], dry_run: true }),
    "fetch_items"
  );
  await dispatchMcpParityCommand({
    command: "fetch-items",
    args: parsedArgs,
    handlers,
    defaultActor: "tester",
  });
  assert.deepEqual(cliCalls.at(-1).itemIds, [ID2, ID1]);
  assert.equal(cliCalls.at(-1).dryRun, true);

  await assert.rejects(
    dispatchMcpParityCommand({
      command: "fetch-items",
      args: { resolved_items: [{ item_id: ID1 }] },
      flags: { items: ID1 },
      handlers,
    }),
    (err) => err?.code === "INVALID_ARGUMENT" && /resolved_items/.test(err.message)
  );
  for (const bad of [
    { items: `${ID1},` },
    { "item-ids": `,${ID1}` },
    { items: ID1, "item-ids": ID2 },
  ]) {
    const callsBefore = cliCalls.length;
    await assert.rejects(
      dispatchMcpParityCommand({ command: "fetch-items", flags: bad, handlers }),
      (err) => err?.code === "INVALID_ARGUMENT",
      `flags=${JSON.stringify(bad)}`
    );
    assert.equal(cliCalls.length, callsBefore);
  }

  await assert.rejects(
    fetchItemsPublic({ resolved_items: [{ item_id: ID1 }], item_ids: [ID1] }),
    (err) => err?.code === "INVALID_ARGUMENT" && /resolved_items/.test(err.message)
  );
  await assert.rejects(
    fetchItemsPublic({}),
    (err) => err?.code === "INVALID_ARGUMENT" && /resolved_items/.test(err.message)
  );
  await assert.rejects(
    fetchItemsPublic({ item_ids: [ID1], dry_run: "yes" }),
    (err) => err?.code === "INVALID_ARGUMENT"
  );
});

test("fetch-items: CLI conflict combinations and empty CSV items return INVALID_ARGUMENT", (t) => {
  const tmp = makeTmp(t);
  const env = isolatedCliEnv(tmp);
  const resolvedArgs = path.join(tmp, "resolved-args.json");
  writeJson(resolvedArgs, { resolved_items: [{ item_id: ID1 }] });
  const itemIdsArgs = path.join(tmp, "item-ids-args.json");
  writeJson(itemIdsArgs, { item_ids: [ID1] });

  const cases = [
    ["--items and --item-ids", ["fetch-items", "--items", ID1, "--item-ids", ID2]],
    ["--input and --items", ["fetch-items", "--input", resolvedArgs, "--items", ID1]],
    ["--input and --item-ids", ["fetch-items", "--input", resolvedArgs, "--item-ids", ID1]],
    [
      "--args-file(resolved_items) and --items",
      ["fetch-items", "--args-file", resolvedArgs, "--items", ID1],
    ],
    [
      "--args-file(item_ids) and --input",
      ["fetch-items", "--args-file", itemIdsArgs, "--input", resolvedArgs],
    ],
    ["empty CSV element", ["fetch-items", "--items", `${ID1},`]],
    ["empty item-ids element", ["fetch-items", "--item-ids", `${ID1},,${ID2}`]],
    ["neither resolved_items nor item_ids", ["fetch-items"]],
  ];
  for (const [label, args] of cases) {
    const result = assertCliInvalid(t, env, args, label);
    if (label.includes("--args-file(resolved_items)") || label.includes("neither resolved_items")) {
      assert.match(result.json.error.message, /resolved_items/);
    }
  }
});

function makeFetchFixture(t, { manifest = true } = {}) {
  const tmp = makeTmp(t);
  const paths = writeCourseSitesConfig(tmp, { includeMap: true });
  const { courseMapPath, courseSitesPath, destRoot } = paths;
  const manifestPath = path.join(tmp, "manifest.json");
  if (manifest) {
    writeJson(manifestPath, { version: 1, base_dir: destRoot, entries: {} });
    const fixed = new Date("2026-12-01T00:00:00.000Z");
    fs.utimesSync(manifestPath, fixed, fixed);
  }
  const markerPath = path.join(tmp, "python-called.txt");
  const pythonSpy = path.join(tmp, "python-spy.sh");
  fs.writeFileSync(
    pythonSpy,
    `#!/bin/sh\nprintf 'called' > '${markerPath}'\nexit 99\n`,
    { mode: 0o755 }
  );
  return {
    tmp,
    courseMapPath,
    courseSitesPath,
    destRoot,
    manifestPath,
    markerPath,
    pythonSpy,
  };
}

function resolvedFetchItem(itemId, resolvedType, overrides = {}) {
  return {
    item_id: itemId,
    source: "site",
    course_code: "S0001",
    course_name: "模擬コースS0001",
    section: "",
    title: `教材${itemId.slice(-4)}`,
    url: "https://materials.example.test/s0001/lec01.tex",
    resolved_type: resolvedType,
    artifacts: [],
    requires_human: false,
    notes: "",
    ...overrides,
  };
}

test("fetch-items: dry_run plans downloads/metadata/missing_inline with zero side effects", async (t) => {
  const fixture = makeFetchFixture(t);
  const items = [
    resolvedFetchItem("site:S0001:0123456789ab", "single_file", {
      artifacts: [
        {
          name: "lec01.tex",
          url: "https://materials.example.test/s0001/lec01.tex",
          mime_hint: "text/plain",
          kind: "file",
        },
      ],
    }),
    resolvedFetchItem("site:S0001:111111111111", "external_url", {
      url: "",
      metadata: { external_url: "https://example.org/resource" },
    }),
    resolvedFetchItem("site:S0001:222222222222", "video", {
      url: "https://video.example.test/play/1",
      metadata: { video_urls: ["https://video.example.test/play/1"] },
    }),
    resolvedFetchItem("site:S0001:333333333333", "assignment_info", {
      url: "https://materials.example.test/s0001/info.md",
      artifacts: [
        {
          name: "info.md",
          url: "https://materials.example.test/s0001/info.md",
          mime_hint: "text/markdown",
          kind: "info",
        },
      ],
    }),
  ];
  const beforeTree = treeSnapshot(fixture.tmp);
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", () => {
    fetchCalls++;
    throw new Error("HTTP must not run in dry_run");
  });
  let downloadCalls = 0;
  const result = await fetchItemsCore({
    resolved_items: items,
    manifestPath: fixture.manifestPath,
    courseMapPath: fixture.courseMapPath,
    destRoot: fixture.destRoot,
    dry_run: true,
    pythonBin: fixture.pythonSpy,
    downloader: () => {
      downloadCalls++;
      throw new Error("downloader must not run in dry_run");
    },
  });

  assert.equal(result.dry_run, true);
  assert.equal(result.summary.would_fetch, 3);
  assert.equal(result.summary.success, 0);
  assert.equal(result.summary.skipped_duplicate, 0);
  assert.equal(result.summary.failed, 1);
  const byId = Object.fromEntries(result.results.map((row) => [row.item_id, row]));
  assert.equal(byId["site:S0001:0123456789ab"].status, "would_fetch");
  assert.equal(byId["site:S0001:0123456789ab"].planned_artifacts.length, 1);
  assert.match(byId["site:S0001:0123456789ab"].planned_artifacts[0].planned_path, /course-S0001/);
  assert.equal(byId["site:S0001:111111111111"].status, "would_fetch");
  assert.deepEqual(byId["site:S0001:111111111111"].planned_artifacts, []);
  assert.equal(byId["site:S0001:222222222222"].status, "would_fetch");
  assert.deepEqual(byId["site:S0001:222222222222"].planned_artifacts, []);
  assert.equal(byId["site:S0001:333333333333"].status, "failed");
  assert.equal(byId["site:S0001:333333333333"].reason, "MISSING_INLINE_CONTENT");

  assert.equal(fetchCalls, 0);
  assert.equal(downloadCalls, 0);
  assert.equal(fs.existsSync(fixture.markerPath), false);
  assert.equal(fs.existsSync(path.join(fixture.destRoot, "course-S0001")), false);
  assert.deepEqual(treeSnapshot(fixture.tmp), beforeTree);
});

test("fetch-items: dry_run preserves pending journal, warns, and rejects base-dir mismatch", async (t) => {
  const fixture = makeFetchFixture(t, { manifest: true });
  const pendingDir = fixture.manifestPath + ".pending";
  fs.mkdirSync(pendingDir, { recursive: true });
  const txPath = path.join(pendingDir, "transaction.json");
  const tx = {
    root: fixture.destRoot,
    dest: path.join(fixture.destRoot, "course-S0001"),
    updated_at: "2026-12-01T00:00:00.000Z",
    entries: {},
    files: [],
  };
  writeJson(txPath, tx);
  const beforeTree = treeSnapshot(fixture.tmp);
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", () => {
    fetchCalls++;
    throw new Error("HTTP must not run in dry_run");
  });
  let downloadCalls = 0;
  const item = resolvedFetchItem("site:S0001:0123456789ab", "single_file", {
    artifacts: [
      {
        name: "lec01.tex",
        url: "https://materials.example.test/s0001/lec01.tex",
        mime_hint: "text/plain",
        kind: "file",
      },
    ],
  });
  const result = await fetchItemsCore({
    resolved_items: [item],
    manifestPath: fixture.manifestPath,
    courseMapPath: fixture.courseMapPath,
    destRoot: fixture.destRoot,
    dry_run: true,
    pythonBin: fixture.pythonSpy,
    downloader: () => {
      downloadCalls++;
      throw new Error("downloader must not run in dry_run");
    },
  });
  assert.equal(result.dry_run, true);
  assert.equal(result.results[0].status, "would_fetch");
  assert.ok(result.warnings.some((w) => w.code === "PENDING_JOURNAL_PRESENT_DRY_RUN"));
  assert.equal(fetchCalls, 0);
  assert.equal(downloadCalls, 0);
  assert.equal(fs.existsSync(fixture.markerPath), false);
  assert.equal(fs.existsSync(path.join(fixture.destRoot, "course-S0001")), false);
  assert.deepEqual(treeSnapshot(fixture.tmp), beforeTree);
  assert.equal(fs.readFileSync(txPath, "utf8"), JSON.stringify(tx, null, 2) + "\n");

  const otherBase = path.join(fixture.tmp, "other-base");
  fs.mkdirSync(otherBase, { recursive: true });
  const mismatched = { ...tx, root: otherBase, dest: path.join(otherBase, "course-S0001") };
  writeJson(txPath, mismatched);
  const beforeMismatch = treeSnapshot(fixture.tmp);
  await assert.rejects(
    () =>
      fetchItemsCore({
        resolved_items: [item],
        manifestPath: fixture.manifestPath,
        courseMapPath: fixture.courseMapPath,
        destRoot: fixture.destRoot,
        dry_run: true,
        pythonBin: fixture.pythonSpy,
        downloader: () => {
          downloadCalls++;
          throw new Error("downloader must not run in dry_run");
        },
      }),
    (err) => err?.code === "BASE_DIR_MISMATCH"
  );
  assert.equal(fetchCalls, 0);
  assert.equal(downloadCalls, 0);
  assert.equal(fs.existsSync(fixture.markerPath), false);
  assert.deepEqual(treeSnapshot(fixture.tmp), beforeMismatch);
});

test("fetch-items: dry_run false/omitted omit dry_run and summary.would_fetch", async (t) => {
  const fixture = makeFetchFixture(t, { manifest: false });
  const external1 = resolvedFetchItem("site:S0001:111111111111", "external_url", {
    title: "外部リンク1",
    url: "",
    metadata: { external_url: "https://example.org/resource-1" },
  });
  const external2 = resolvedFetchItem("site:S0001:222222222222", "external_url", {
    title: "外部リンク2",
    url: "",
    metadata: { external_url: "https://example.org/resource-2" },
  });

  const falseResult = await fetchItemsCore({
    resolved_items: [external1],
    manifestPath: fixture.manifestPath,
    courseMapPath: fixture.courseMapPath,
    destRoot: fixture.destRoot,
    dry_run: false,
  });
  assert.equal(falseResult.ok, true);
  assert.equal(falseResult.summary.success, 1);
  assert.equal("dry_run" in falseResult, false);
  assert.equal("would_fetch" in falseResult.summary, false);
  assert.equal(falseResult.results[0].status, "success");

  const omittedResult = await fetchItemsCore({
    resolved_items: [external2],
    manifestPath: fixture.manifestPath,
    courseMapPath: fixture.courseMapPath,
    destRoot: fixture.destRoot,
  });
  assert.equal(omittedResult.ok, true);
  assert.equal(omittedResult.summary.success, 1);
  assert.equal("dry_run" in omittedResult, false);
  assert.equal("would_fetch" in omittedResult.summary, false);
  assert.equal(omittedResult.results[0].status, "success");

  const manifest = JSON.parse(fs.readFileSync(fixture.manifestPath, "utf8"));
  assert.deepEqual(Object.keys(manifest.entries).sort(), [external1.item_id, external2.item_id].sort());
});

test("fetch-items: public item_ids dry run re-resolves via site but never downloads artifacts", async (t) => {
  const tmp = makeTmp(t);
  const { courseMapPath, courseSitesPath, destRoot } = writeCourseSitesConfig(tmp, { includeMap: true });
  const manifestPath = path.join(tmp, "manifest.json");
  const alphaId = siteItemId("alpha.tex");
  const betaId = siteItemId("beta.tex");
  const html = siteIndexHtml([
    { number: 1, date: "2026/12/01", theme: "Alpha", href: "alpha.tex" },
    { number: 2, date: "2026/12/08", theme: "Beta", href: "beta.tex" },
  ]);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const textUrl = String(url);
    requests.push(textUrl);
    if (textUrl === SITE_BASE_URL) {
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response("\\documentclass{article}\n", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  });
  const beforeTree = treeSnapshot(tmp);

  const result = await fetchItemsPublic({
    item_ids: [betaId, alphaId, betaId],
    dry_run: true,
    manifestPath,
    courseMapPath,
    courseSitesPath,
    destRoot,
  });
  assert.equal(result.dry_run, true);
  assert.equal(result.summary.would_fetch, 2);
  assert.deepEqual(result.results.map((row) => row.item_id), [betaId, alphaId]);
  assert.deepEqual(result.results.map((row) => row.status), ["would_fetch", "would_fetch"]);
  assert.ok(result.results.every((row) => row.planned_artifacts.length === 1));
  assert.deepEqual(requests, [SITE_BASE_URL]);
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(fs.existsSync(path.join(destRoot, "course-S0001")), false);
  assert.deepEqual(treeSnapshot(tmp), beforeTree);
});

// ---------------------------------------------------------------------------
// CLI schema / BOOLEAN_FLAGS / CLI-MCP parity
// ---------------------------------------------------------------------------

test("CLI schema: all four commands expose new flags, schemas, and side-effect notes", (t) => {
  const env = isolatedCliEnv(makeTmp(t));
  const schema = (command) => {
    const result = runCli(["schema", command], { env });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, `schema ${command} failed: ${result.stdout} ${result.stderr}`);
    assert.ok(result.json?.ok, `schema ${command} did not return ok JSON`);
    return result.json.command;
  };

  const gcu = schema("get-course-updates");
  assert.equal(gcu.mcp_tool, "get_course_updates");
  assert.equal(gcu.read_only, false);
  assert.match(gcu.side_effects, /no_commit: true/);
  assert.match(gcu.side_effects, /snapshot/i);
  for (const flag of ["no-commit", "unfetched-only", "kinds", "args-file"]) {
    assert.ok(gcu.cli_flags.includes(flag), `get-course-updates cli_flags missing ${flag}`);
  }
  assert.deepEqual(gcu.property_to_flags.no_commit, ["no-commit"]);
  assert.deepEqual(gcu.property_to_flags.unfetched_only, ["unfetched-only"]);
  assert.deepEqual(gcu.property_to_flags.kinds, ["kinds"]);
  assert.equal(gcu.input_schema.properties.no_commit.type, "boolean");
  assert.equal(gcu.input_schema.properties.no_commit.default, false);
  assert.equal(gcu.input_schema.properties.unfetched_only.type, "boolean");
  assert.equal(gcu.input_schema.properties.kinds.type, "array");
  assert.equal(gcu.input_schema.properties.kinds.minItems, 1);
  assert.deepEqual(gcu.input_schema.properties.kinds.items.enum, [
    "added",
    "renamed",
    "became_available",
    "became_unavailable",
    "removed",
  ]);
  assert.deepEqual(gcu.args_file_schema, gcu.input_schema);

  const li = schema("list-items");
  assert.equal(li.mcp_tool, "list_items");
  assert.equal(li.read_only, true);
  assert.equal(li.side_effects, null);
  for (const flag of ["unfetched-only", "kinds", "query", "args-file"]) {
    assert.ok(li.cli_flags.includes(flag), `list-items cli_flags missing ${flag}`);
  }
  assert.equal(li.input_schema.properties.unfetched_only.type, "boolean");
  assert.equal(li.input_schema.properties.unfetched_only.default, false);
  assert.equal(li.input_schema.properties.kinds.type, "array");
  assert.equal(li.input_schema.properties.kinds.minItems, 1);
  assert.ok(li.input_schema.properties.kinds.items.enum.includes("file"));
  assert.equal(li.input_schema.properties.query.type, "string");
  assert.deepEqual(li.input_schema.required, ["source", "course"]);
  assert.deepEqual(li.args_file_schema, li.input_schema);

  const lhi = schema("list-hoppii-items");
  assert.equal(lhi.mcp_tool, "list_hoppii_items");
  assert.equal(lhi.read_only, true);
  assert.equal(lhi.side_effects, null);
  for (const flag of ["unread-only", "query", "limit", "since", "args-file"]) {
    assert.ok(lhi.cli_flags.includes(flag), `list-hoppii-items cli_flags missing ${flag}`);
  }
  assert.equal(lhi.input_schema.properties.unread_only.type, "boolean");
  assert.equal(lhi.input_schema.properties.unread_only.default, false);
  assert.equal(lhi.input_schema.properties.query.type, "string");
  assert.equal(lhi.input_schema.properties.limit.type, "integer");
  assert.equal(lhi.input_schema.properties.limit.minimum, 1);
  assert.equal(lhi.input_schema.properties.limit.maximum, 500);
  assert.equal(lhi.input_schema.properties.since.type, "string");
  assert.match(lhi.description, /unread_only/);
  assert.match(lhi.description, /without marking items read/i);
  assert.deepEqual(lhi.args_file_schema, lhi.input_schema);

  const fi = schema("fetch-items");
  assert.equal(fi.mcp_tool, "fetch_items");
  assert.equal(fi.read_only, false);
  assert.match(fi.side_effects, /dry_run: true/);
  assert.match(fi.side_effects, /no downloads/i);
  assert.match(fi.side_effects, /ledger commits/i);
  for (const flag of ["input", "items", "item-ids", "dry-run", "args-file"]) {
    assert.ok(fi.cli_flags.includes(flag), `fetch-items cli_flags missing ${flag}`);
  }
  assert.deepEqual(fi.property_to_flags.resolved_items, ["input"]);
  assert.deepEqual(fi.property_to_flags.item_ids, ["items", "item-ids"]);
  assert.deepEqual(fi.property_to_flags.dry_run, ["dry-run"]);
  assert.equal(fi.input_schema.properties.dry_run.type, "boolean");
  assert.equal(fi.input_schema.properties.dry_run.default, false);
  assert.equal(fi.input_schema.properties.item_ids.type, "array");
  assert.equal(fi.input_schema.properties.item_ids.minItems, 1);
  assert.match(fi.input_schema.properties.item_ids.items.pattern, /wc\|md\|site/);
  assert.equal(Array.isArray(fi.input_schema.oneOf), true);
  assert.equal(fi.input_schema.oneOf.length, 2);
  assert.deepEqual(fi.args_file_schema, fi.input_schema);
});

test("CLI boolean flags: invalid trailing literals are rejected instead of enabling flags", (t) => {
  const env = isolatedCliEnv(makeTmp(t));
  const cases = [
    [
      "get-course-updates --no-commit flase",
      ["get-course-updates", "--source", "site", "--course", "C0101", "--no-commit", "flase"],
    ],
    [
      "get-course-updates --unfetched-only flase",
      ["get-course-updates", "--source", "site", "--course", "C0101", "--unfetched-only", "flase"],
    ],
    [
      "list-items --unfetched-only flase",
      ["list-items", "--source", "site", "--course", "S0001", "--unfetched-only", "flase"],
    ],
    [
      "list-hoppii-items --unread-only flase",
      ["list-hoppii-items", "--unread-only", "flase"],
    ],
    [
      "fetch-items --dry-run flase",
      ["fetch-items", "--items", ID1, "--dry-run", "flase"],
    ],
    [
      "fetch-items --dry-run=flase",
      ["fetch-items", "--items", ID1, "--dry-run=flase"],
    ],
  ];
  for (const [label, args] of cases) {
    const result = assertCliInvalid(t, env, args, label);
    assert.equal(result.json.error.code, "INVALID_ARGUMENT");
  }

  assert.deepEqual(extractToolArgsFromFlags("fetch_items", { "dry-run": "false" }), { dry_run: false });
  assert.deepEqual(extractToolArgsFromFlags("fetch_items", { "dry-run": "true" }), { dry_run: true });
  assert.deepEqual(
    extractToolArgsFromFlags("get_course_updates", { "no-commit": "false", "unfetched-only": "0" }),
    { no_commit: false, unfetched_only: false }
  );
  assert.deepEqual(
    extractToolArgsFromFlags("list_hoppii_items", { "unread-only": "true" }),
    { unread_only: true }
  );
});

test("CLI/MCP parity: four commands map equivalent inputs and reject invalid inputs consistently", async () => {
  const manifestPath = path.join(os.tmpdir(), "uf-c-ind-parity-manifest.json");
  const destRoot = path.join(os.tmpdir(), "uf-c-ind-parity-dest");
  const contextOverrides = { manifestPath, destRoot, headed: false };

  async function exercise(command, tool, mcpArgs, cliFlags) {
    const mcpCalls = [];
    const cliCalls = [];
    const mcpResult = await executeValidatedMcpTool(tool, mcpArgs, {
      handlers: {
        [tool === "fetch_items" ? "fetchItems" : tool === "get_course_updates" ? "getCourseUpdates" : tool === "list_items" ? "listItems" : "listHoppiiItems"]: async (args) => {
          mcpCalls.push(args);
          return { ok: true, probe: command };
        },
      },
      contextOverrides,
      defaultActor: "cli",
      enforceHeadedFalse: false,
    });
    const cliResult = await dispatchMcpParityCommand({
      command,
      flags: cliFlags,
      handlers: {
        fetchItems: async (args) => {
          cliCalls.push(args);
          return { ok: true, probe: command };
        },
        getCourseUpdates: async (args) => {
          cliCalls.push(args);
          return { ok: true, probe: command };
        },
        listItems: async (args) => {
          cliCalls.push(args);
          return { ok: true, probe: command };
        },
        listHoppiiItems: async (args) => {
          cliCalls.push(args);
          return { ok: true, probe: command };
        },
      },
      manifestPath,
      destRoot,
      defaultActor: "cli",
    });
    assert.equal(mcpCalls.length, 1);
    assert.equal(cliCalls.length, 1);
    assert.deepEqual(cliCalls[0], mcpCalls[0], `${command}: CLI and MCP handler args differ`);
    assert.deepEqual(cliResult, mcpResult, `${command}: CLI and MCP results differ`);
  }

  await exercise(
    "get-course-updates",
    "get_course_updates",
    {
      source: "site",
      course: "C0101",
      no_commit: true,
      unfetched_only: true,
      kinds: ["added", "removed"],
    },
    {
      source: "site",
      course: "C0101",
      "no-commit": "true",
      "unfetched-only": true,
      kinds: "added,removed",
    }
  );
  await exercise(
    "list-items",
    "list_items",
    {
      source: "site",
      course: "S0001",
      unfetched_only: true,
      kinds: ["file"],
      query: "ＡＢＣ",
    },
    {
      source: "site",
      course: "S0001",
      "unfetched-only": true,
      kinds: "file",
      query: "ＡＢＣ",
    }
  );
  await exercise(
    "list-hoppii-items",
    "list_hoppii_items",
    {
      source: "all",
      unread_only: true,
      query: "案内",
      limit: 5,
      since: "2026-12-10",
    },
    {
      source: "all",
      "unread-only": true,
      query: "案内",
      limit: "5",
      since: "2026-12-10",
    }
  );
  await exercise(
    "fetch-items",
    "fetch_items",
    {
      item_ids: [ID2, ID1, ID2],
      dry_run: true,
      actor: "tester",
    },
    {
      items: `${ID2},${ID1},${ID2}`,
      "dry-run": "true",
      actor: "tester",
    }
  );

  const invalidParity = [
    [
      "get-course-updates",
      "get_course_updates",
      { source: "site", kinds: ["bogus"] },
      { source: "site", kinds: "bogus" },
    ],
    [
      "list-items",
      "list_items",
      { source: "site", course: "S0001", query: "　" },
      { source: "site", course: "S0001", query: "　" },
    ],
    [
      "list-hoppii-items",
      "list_hoppii_items",
      { limit: 501 },
      { limit: "501" },
    ],
    [
      "fetch-items",
      "fetch_items",
      { resolved_items: [{ item_id: ID1 }], item_ids: [ID1] },
      { "items": ID1, "input": "ignored" },
    ],
  ];
  for (const [command, tool, mcpArgs, cliFlags] of invalidParity) {
    let calls = 0;
    await assert.rejects(
      executeValidatedMcpTool(tool, mcpArgs, {
        handlers: {
          getCourseUpdates: async () => ({ ok: true }),
          listItems: async () => ({ ok: true }),
          listHoppiiItems: async () => ({ ok: true }),
          fetchItems: async () => {
            calls++;
            return { ok: true };
          },
        },
      }),
      (err) => err?.code === "INVALID_ARGUMENT",
      `MCP ${command} should reject invalid args`
    );
    if (command !== "fetch-items") {
      await assert.rejects(
        dispatchMcpParityCommand({
          command,
          flags: cliFlags,
          handlers: {
            getCourseUpdates: async () => ({ ok: true }),
            listItems: async () => ({ ok: true }),
            listHoppiiItems: async () => {
              calls++;
              return { ok: true };
            },
          },
        }),
        (err) => err?.code === "INVALID_ARGUMENT",
        `CLI ${command} should reject invalid args`
      );
    }
    assert.equal(calls, 0);
  }
});

// ---------------------------------------------------------------------------
// Independent retest for 7a13b57 boundaries (A2-F1, A2-F3, A2-F4)
// ---------------------------------------------------------------------------

const MOODLE_ORIGIN = "https://cms.cis.k.hosei.ac.jp";
const MOODLE_COURSE_CODE = "777";
const MOODLE_CM_ID = "42";
const MOODLE_RESOURCE_URL = `${MOODLE_ORIGIN}/mod/resource/view.php?id=${MOODLE_CM_ID}`;

function fakeMoodleResponse(url, { status = 200, headers = {}, html = "", json } = {}) {
  return {
    url: () => url,
    status: () => status,
    headers: () => headers,
    text: async () => html,
    json: async () => json,
    dispose: async () => {},
  };
}

function createSyntheticMoodleBrowser({ headResource, getResource } = {}) {
  const calls = { get: [], head: [], post: [] };
  const state = JSON.stringify({
    section: [{ title: "第1回", cmlist: [Number(MOODLE_CM_ID)] }],
    cm: [
      {
        id: Number(MOODLE_CM_ID),
        anchor: `module-${MOODLE_CM_ID}`,
        module: "resource",
        name: "配布ハンドアウト",
        url: MOODLE_RESOURCE_URL,
        uservisible: true,
      },
    ],
  });
  const request = {
    get: async (url, options) => {
      calls.get.push({ url, options });
      if (url === `${MOODLE_ORIGIN}/course/view.php?id=${MOODLE_COURSE_CODE}`) {
        return fakeMoodleResponse(url, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          html: `<div class="page-header-headings"><h1>模擬演習${MOODLE_COURSE_CODE}</h1></div><script>{"sesskey":"sess-${MOODLE_COURSE_CODE}"}</script>`,
        });
      }
      if (getResource) return getResource(url, options);
      throw new Error(`Unexpected Moodle GET: ${url}`);
    },
    head: async (url, options) => {
      calls.head.push({ url, options });
      if (headResource) return headResource(url, options);
      throw new Error(`Unexpected Moodle HEAD: ${url}`);
    },
    post: async (url, options) => {
      calls.post.push({ url, options });
      return fakeMoodleResponse(url, { status: 200, json: [{ data: state }] });
    },
  };
  const page = {
    config: {},
    evaluate: async () => ({ files: [], videos: [] }),
  };
  const browser = {
    request,
    guard: {
      audit: {},
      allowMaterialEntry() {},
      clearSafeStartPost() {},
    },
    withPage: async (fn) => fn(page, {}),
    close: async () => {},
  };
  return { browser, calls };
}

async function runSyntheticMoodleDryFetch(t, browserBundle) {
  const tmp = makeTmp(t, "uf-c-ind-moodle-");
  const destRoot = path.join(tmp, "materials");
  fs.mkdirSync(destRoot, { recursive: true });
  const manifestPath = path.join(tmp, "manifest.json");
  const courseMapPath = path.join(tmp, "course-map.json");
  writeJson(courseMapPath, {
    version: 1,
    base_dir: destRoot,
    courses: [
      {
        canonical_code: `moodle:${MOODLE_COURSE_CODE}`,
        keys: [`moodle:${MOODLE_COURSE_CODE}`],
        names: [`模擬演習${MOODLE_COURSE_CODE}`],
        folder: `course-${MOODLE_COURSE_CODE}`,
      },
    ],
  });
  const options = {
    source: "moodle",
    course: MOODLE_COURSE_CODE,
    manifestPath,
    courseMapPath,
    destRoot,
    env: process.env,
    vpnFallback: (run) => run(),
  };
  const listed = await listItems(options);
  assert.equal(listed.ok, true);
  assert.equal(listed.items.length, 1);
  const itemId = listed.items[0].item_id;
  browserBundle.calls.get.length = 0;
  browserBundle.calls.head.length = 0;
  browserBundle.calls.post.length = 0;
  const result = await fetchItemsPublic({
    ...options,
    item_ids: [itemId],
    dry_run: true,
  });
  return { tmp, destRoot, manifestPath, itemId, result, calls: browserBundle.calls };
}

test("A2-F1: dry_run on Moodle resource performs 1 HEAD, 0 GET, and plans would_fetch for 200 PDF and 405 HEAD", async (t) => {
  let activeBrowser = null;
  t.mock.method(DedicatedBrowser, "launch", async () => activeBrowser);
  const run = async (bundle) => {
    activeBrowser = bundle.browser;
    return runSyntheticMoodleDryFetch(t, bundle);
  };

  const pdfBundle = createSyntheticMoodleBrowser({
    headResource: (url, options) => {
      assert.equal(options.maxRedirects, 0);
      return fakeMoodleResponse(url, {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="handout-777.pdf"',
          "content-length": "2048",
        },
      });
    },
    getResource: () => {
      throw new Error("GET must not run for a direct PDF during dry_run");
    },
  });
  const pdf = await run(pdfBundle);
  assert.equal(pdf.calls.head.length, 1);
  assert.equal(pdf.calls.head[0].url, MOODLE_RESOURCE_URL);
  assert.equal(pdf.calls.get.length, 0);
  assert.equal(pdf.result.dry_run, true);
  assert.equal(pdf.result.summary.would_fetch, 1);
  assert.equal(pdf.result.results.length, 1);
  assert.equal(pdf.result.results[0].status, "would_fetch");
  assert.equal(pdf.result.results[0].resolved_type, "single_file");
  assert.equal(pdf.result.results[0].planned_artifacts.length, 1);
  const pdfArtifact = pdf.result.results[0].planned_artifacts[0];
  assert.equal(pdfArtifact.name, "handout-777.pdf");
  assert.equal(pdfArtifact.sanitized_name, "handout-777.pdf");
  assert.equal(
    pdfArtifact.planned_path,
    path.join(pdf.destRoot, `course-${MOODLE_COURSE_CODE}`, "第1回", "handout-777.pdf")
  );
  assert.equal(pdfArtifact.mime_hint, "application/pdf");
  assert.equal(pdfArtifact.size, 2048);
  assert.equal(fs.existsSync(pdf.manifestPath), false);
  assert.equal(fs.existsSync(path.join(pdf.destRoot, `course-${MOODLE_COURSE_CODE}`)), false);

  const head405Bundle = createSyntheticMoodleBrowser({
    headResource: (url, options) => {
      assert.equal(options.maxRedirects, 0);
      return fakeMoodleResponse(url, { status: 405 });
    },
    getResource: () => {
      throw new Error("GET must not run when HEAD is unsupported during dry_run");
    },
  });
  const head405 = await run(head405Bundle);
  assert.equal(head405.calls.head.length, 1);
  assert.equal(head405.calls.head[0].url, MOODLE_RESOURCE_URL);
  assert.equal(head405.calls.get.length, 0);
  assert.equal(head405.result.dry_run, true);
  assert.equal(head405.result.summary.would_fetch, 1);
  assert.equal(head405.result.results.length, 1);
  assert.equal(head405.result.results[0].status, "would_fetch");
  assert.equal(head405.result.results[0].resolved_type, "single_file");
  assert.match(head405.result.results[0].notes, /HEAD 非対応/);
  const skippedArtifact = head405.result.results[0].planned_artifacts[0];
  assert.equal(skippedArtifact.name, "配布ハンドアウト");
  assert.equal(
    skippedArtifact.planned_path,
    path.join(head405.destRoot, `course-${MOODLE_COURSE_CODE}`, "第1回", "配布ハンドアウト")
  );
  assert.equal(skippedArtifact.mime_hint, "application/octet-stream");
  assert.equal(skippedArtifact.size, null);
  assert.equal(fs.existsSync(head405.manifestPath), false);
  assert.equal(fs.existsSync(path.join(head405.destRoot, `course-${MOODLE_COURSE_CODE}`)), false);
});

test("A2-F3: list-items unfetched_only with corrupt manifest returns empty items and LEDGER_READ_ERROR", async (t) => {
  const tmp = makeTmp(t, "uf-c-ind-a2f3-");
  const manifestPath = path.join(tmp, "manifest.json");
  const { courseSitesPath } = writeCourseSitesConfig(tmp);
  const rows = [
    { number: 1, date: "2026/12/01", theme: "Alpha 資料", href: "a1.pdf" },
    { number: 2, date: "2026/12/08", theme: "Beta 資料", href: "a2.pdf" },
    { number: 3, date: "2026/12/15", theme: "Gamma 資料", href: "a3.pdf" },
  ];
  const html = siteIndexHtml(rows);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    requests++;
    assert.equal(String(url), SITE_BASE_URL);
    return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  });
  fs.writeFileSync(manifestPath, '{"version":1,"entries":{"truncated":', "utf8");
  const base = { source: "site", course: "S0001", manifestPath, courseSitesPath };

  const unfetched = await listItems({ ...base, unfetched_only: true });
  assert.equal(unfetched.ok, true);
  assert.equal(unfetched.partial, false);
  assert.equal(unfetched.total_items, 3);
  assert.deepEqual(unfetched.items, []);
  assert.ok(unfetched.warnings.some((w) => w.code === "LEDGER_READ_ERROR"));

  const combined = await listItems({
    ...base,
    unfetched_only: true,
    kinds: ["file"],
    query: "Alpha",
  });
  assert.equal(combined.total_items, 3);
  assert.deepEqual(combined.items, []);
  assert.ok(combined.warnings.some((w) => w.code === "LEDGER_READ_ERROR"));

  const all = await listItems(base);
  assert.equal(all.ok, true);
  assert.equal(all.items.length, 3);
  assert.equal("total_items" in all, false);

  let cliHandlerArgs = null;
  const cliResult = await dispatchMcpParityCommand({
    command: "list-items",
    flags: { source: "site", course: "S0001", "unfetched-only": true },
    manifestPath,
    handlers: {
      listItems: (args) => {
        cliHandlerArgs = args;
        return listItems({ ...args, courseSitesPath });
      },
    },
  });
  assert.equal(cliHandlerArgs.unfetched_only, true);
  assert.equal(cliResult.ok, true);
  assert.equal(cliResult.total_items, 3);
  assert.deepEqual(cliResult.items, []);
  assert.ok(cliResult.warnings.some((w) => w.code === "LEDGER_READ_ERROR"));
  assert.equal(requests, 4);
});

test("A2-F4: resolve-items keeps legacy --items CSV and alias compatibility while fetch-items stays strict", async (t) => {
  assert.deepEqual(
    extractToolArgsFromFlags("resolve_items", { items: ` ${ID1} , , ${ID2} ,` }),
    { item_ids: [ID1, ID2] }
  );
  assert.deepEqual(
    extractToolArgsFromFlags("resolve_items", { "item-ids": `${ID2},,${ID3}` }),
    { item_ids: [ID2, ID3] }
  );
  assert.deepEqual(
    extractToolArgsFromFlags("resolve_items", { items: ID1, "item-ids": ID1 }),
    { item_ids: [ID1] }
  );
  assert.throws(
    () => extractToolArgsFromFlags("resolve_items", { items: ID1, "item-ids": ID2 }),
    (err) => err?.code === "INVALID_ARGUMENT" && /Conflicting values/.test(err.message)
  );

  const captured = [];
  const handlers = {
    resolveItems: async (options) => {
      captured.push(options);
      return { ok: true, source: options.source, course: options.course, resolved: [], warnings: [] };
    },
  };
  await dispatchMcpParityCommand({
    command: "resolve-items",
    flags: { source: "site", course: "C0101", items: `${ID1},,${ID2},`, all: "false" },
    handlers,
  });
  assert.deepEqual(captured.at(-1).itemIds, [ID1, ID2]);
  assert.equal(captured.at(-1).source, "site");
  assert.equal(captured.at(-1).course, "C0101");
  assert.equal(captured.at(-1).all, false);

  await dispatchMcpParityCommand({
    command: "resolve_items",
    args: { source: "site", course: "C0101", item_ids: [ID3] },
    flags: { items: `${ID2},,${ID1},` },
    handlers,
  });
  assert.deepEqual(captured.at(-1).itemIds, [ID2, ID1]);

  assert.throws(
    () => extractToolArgsFromFlags("fetch_items", { items: `${ID1},` }),
    (err) => err?.code === "INVALID_ARGUMENT" && /item IDs/.test(err.message)
  );
  assert.throws(
    () => extractToolArgsFromFlags("fetch_items", { items: ID1, "item-ids": ID1 }),
    (err) => err?.code === "INVALID_ARGUMENT" && /cannot be combined/.test(err.message)
  );

  const tmp = makeTmp(t, "uf-c-ind-a2f4-");
  const env = {
    ...isolatedCliEnv(tmp),
    UNIVERSITY_FETCH_COURSE_SITES_PATH: path.join(tmp, "empty-sites.json"),
  };
  writeJson(env.UNIVERSITY_FETCH_COURSE_SITES_PATH, { courses: [] });
  const csvCli = runCli(
    ["resolve-items", "--source", "site", "--course", "C0101", "--items", `${ID1},,${ID2},`],
    { env }
  );
  assert.equal(csvCli.status, 1);
  assert.equal(csvCli.json?.error?.code, "UNMAPPED_COURSE");
  const sameAliasCli = runCli(
    ["resolve-items", "--source", "site", "--course", "C0101", "--items", ID1, "--item-ids", ID1],
    { env }
  );
  assert.equal(sameAliasCli.status, 1);
  assert.equal(sameAliasCli.json?.error?.code, "UNMAPPED_COURSE");
  const conflictCli = runCli(
    ["resolve-items", "--source", "site", "--course", "C0101", "--items", ID1, "--item-ids", ID2],
    { env }
  );
  assert.equal(conflictCli.status, 1);
  assert.equal(conflictCli.json?.error?.code, "INVALID_ARGUMENT");
  assert.match(conflictCli.json.error.message, /Conflicting values/);
});

// ---------------------------------------------------------------------------
// Independent retest for R2-F1 / R2-F2 (3cd9ac0)
// ---------------------------------------------------------------------------

const R2_MOODLE_COURSE = "803";
const R2_MOODLE_COURSE_NAME = "模擬演習803";
const R2_MOODLE_SECTION = "第1回";

function createR2MoodleWorkspace(t, prefix) {
  const tmp = makeTmp(t, prefix);
  const destRoot = path.join(tmp, "materials");
  fs.mkdirSync(destRoot, { recursive: true });
  const manifestPath = path.join(tmp, "manifest.json");
  const courseMapPath = path.join(tmp, "course-map.json");
  writeJson(courseMapPath, {
    version: 1,
    base_dir: destRoot,
    courses: [
      {
        canonical_code: `moodle:${R2_MOODLE_COURSE}`,
        keys: [`moodle:${R2_MOODLE_COURSE}`],
        names: [R2_MOODLE_COURSE_NAME],
        folder: `course-${R2_MOODLE_COURSE}`,
      },
    ],
  });
  const env = { ...process.env, UNIVERSITY_FETCH_VPN_MODE: "external" };
  return {
    tmp,
    destRoot,
    manifestPath,
    courseMapPath,
    baseOptions: {
      source: "moodle",
      course: R2_MOODLE_COURSE,
      manifestPath,
      courseMapPath,
      destRoot,
      env,
      vpnMode: "external",
      vpnFallback: (run) => run(),
    },
  };
}

function createR2MoodleModuleBrowser({ cmId, moduleName, title, url, onHead, onGet }) {
  const calls = { get: [], head: [], post: [], evaluate: 0 };
  const courseUrl = `${MOODLE_ORIGIN}/course/view.php?id=${R2_MOODLE_COURSE}`;
  const state = JSON.stringify({
    section: [{ title: R2_MOODLE_SECTION, cmlist: [cmId] }],
    cm: [
      {
        id: cmId,
        anchor: `module-${cmId}`,
        module: moduleName,
        name: title,
        url,
        uservisible: true,
      },
    ],
  });
  const request = {
    get: async (reqUrl, options) => {
      calls.get.push({ url: reqUrl, options });
      if (reqUrl === courseUrl) {
        return fakeMoodleResponse(reqUrl, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          html: `<div class="page-header-headings"><h1>${R2_MOODLE_COURSE_NAME}</h1></div><script>{"sesskey":"r2-sess-${R2_MOODLE_COURSE}"}</script>`,
        });
      }
      if (onGet) return onGet(reqUrl, options);
      throw new Error(`Unexpected R2 Moodle GET: ${reqUrl}`);
    },
    head: async (reqUrl, options) => {
      calls.head.push({ url: reqUrl, options });
      if (onHead) return onHead(reqUrl, options);
      throw new Error(`Unexpected R2 Moodle HEAD: ${reqUrl}`);
    },
    post: async (reqUrl, options) => {
      calls.post.push({ url: reqUrl, options });
      return fakeMoodleResponse(reqUrl, { status: 200, json: [{ data: state }] });
    },
  };
  const page = {
    config: {},
    evaluate: async () => {
      calls.evaluate++;
      return { files: [], videos: [] };
    },
  };
  const browser = {
    request,
    guard: {
      audit: {},
      allowMaterialEntry() {},
      clearSafeStartPost() {},
    },
    withPage: async (fn) => fn(page, {}),
    close: async () => {},
  };
  return { browser, calls };
}

test("R2-F1 independent: /mod/url/ HEAD 405 falls back to redirect-free GET and resolves external_url in dry_run", async (t) => {
  let activeBrowser = null;
  t.mock.method(DedicatedBrowser, "launch", async () => activeBrowser);
  const ws = createR2MoodleWorkspace(t, "uf-c-r2f1-");
  const url = `${MOODLE_ORIGIN}/mod/url/view.php?id=71`;
  const externalUrl = "https://example.org/readings/autumn-2026?from=moodle";
  const bundle = createR2MoodleModuleBrowser({
    cmId: 71,
    moduleName: "url",
    title: "外部参考リンク",
    url,
    onHead: (reqUrl, options) => {
      assert.equal(reqUrl, url);
      assert.equal(options.maxRedirects, 0);
      return fakeMoodleResponse(reqUrl, { status: 405 });
    },
    onGet: (reqUrl, options) => {
      assert.equal(reqUrl, url);
      assert.equal(options.maxRedirects, 0);
      return fakeMoodleResponse(reqUrl, {
        status: 302,
        headers: { location: externalUrl },
      });
    },
  });

  activeBrowser = bundle.browser;
  const listed = await listItems(ws.baseOptions);
  assert.equal(listed.ok, true);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].kind_hint, "url");
  assert.equal(listed.items[0].url, url);

  bundle.calls.get.length = 0;
  bundle.calls.head.length = 0;
  bundle.calls.post.length = 0;
  bundle.calls.evaluate = 0;
  const beforeTree = treeSnapshot(ws.tmp);

  const result = await fetchItemsPublic({
    ...ws.baseOptions,
    item_ids: [listed.items[0].item_id],
    dry_run: true,
  });

  assert.equal(bundle.calls.head.length, 1);
  assert.equal(bundle.calls.head[0].url, url);
  assert.equal(bundle.calls.head[0].options?.maxRedirects, 0);
  assert.equal(bundle.calls.get.length, 1);
  assert.equal(bundle.calls.get[0].url, url);
  assert.equal(bundle.calls.get[0].options?.maxRedirects, 0);
  assert.equal(bundle.calls.post.length, 0);
  assert.equal(bundle.calls.evaluate, 0);

  assert.equal(result.dry_run, true);
  assert.equal(result.summary.would_fetch, 1);
  assert.equal(result.summary.skipped_duplicate, 0);
  assert.equal(result.summary.success, 0);
  assert.equal(result.summary.failed, 0);
  assert.equal(result.results.length, 1);
  const row = result.results[0];
  assert.equal(row.item_id, listed.items[0].item_id);
  assert.equal(row.status, "would_fetch");
  assert.equal(row.resolved_type, "external_url");
  assert.equal(row.metadata.external_url, externalUrl);
  assert.deepEqual(row.planned_artifacts, []);
  assert.equal("dry_run_probe_skipped" in row, false);

  assert.equal(fs.existsSync(ws.manifestPath), false);
  assert.equal(fs.existsSync(path.join(ws.destRoot, `course-${R2_MOODLE_COURSE}`)), false);
  assert.deepEqual(treeSnapshot(ws.tmp), beforeTree);
});

test("R2-F2 independent: HEAD 405 dry_run returns skipped_duplicate + DRY_RUN_PROBE_SKIPPED only when the fetched file exists", async (t) => {
  let activeBrowser = null;
  t.mock.method(DedicatedBrowser, "launch", async () => activeBrowser);
  const ws = createR2MoodleWorkspace(t, "uf-c-r2f2-");
  const cmId = 72;
  const url = `${MOODLE_ORIGIN}/mod/resource/view.php?id=${cmId}`;
  const title = "配布メモ";
  const content = Buffer.from("第1回 配布メモ\n", "utf8");
  const bundle = createR2MoodleModuleBrowser({
    cmId,
    moduleName: "resource",
    title,
    url,
    onHead: (reqUrl, options) => {
      assert.equal(reqUrl, url);
      assert.equal(options.maxRedirects, 0);
      return fakeMoodleResponse(reqUrl, { status: 405 });
    },
    onGet: (reqUrl) => {
      throw new Error(`GET must not run for HEAD-405 resource during dry_run: ${reqUrl}`);
    },
  });

  activeBrowser = bundle.browser;
  const listed = await listItems(ws.baseOptions);
  assert.equal(listed.ok, true);
  assert.equal(listed.items.length, 1);
  const itemId = listed.items[0].item_id;

  const seeded = await fetchItemsCore({
    resolved_items: [
      {
        item_id: itemId,
        source: "moodle",
        course_code: R2_MOODLE_COURSE,
        course_name: R2_MOODLE_COURSE_NAME,
        section: R2_MOODLE_SECTION,
        title,
        url,
        resolved_type: "single_file",
        artifacts: [
          {
            name: title,
            url: `${MOODLE_ORIGIN}/pluginfile.php/1/mod_resource/content/1/memo`,
            mime_hint: "text/plain",
            size: content.length,
            kind: "file",
          },
        ],
        requires_human: false,
        notes: "",
      },
    ],
    manifestPath: ws.manifestPath,
    courseMapPath: ws.courseMapPath,
    destRoot: ws.destRoot,
    env: ws.baseOptions.env,
    vpnMode: "external",
    vpnFallback: (run) => run(),
    downloader: async (downloadUrl) => ({
      buffer: content,
      contentType: "text/plain",
      finalUrl: downloadUrl,
    }),
  });
  assert.equal(seeded.ok, true);
  assert.equal(seeded.summary.success, 1);
  assert.equal(seeded.results[0].status, "success");
  const existingArtifact = seeded.results[0].artifacts[0];
  assert.equal(existingArtifact.name, title);
  assert.equal(fs.existsSync(existingArtifact.path), true);
  assert.equal(fs.readFileSync(existingArtifact.path, "utf8"), content.toString("utf8"));
  assert.equal(
    path.dirname(existingArtifact.path),
    path.join(ws.destRoot, `course-${R2_MOODLE_COURSE}`, R2_MOODLE_SECTION)
  );

  const manifestBefore = fs.readFileSync(ws.manifestPath, "utf8");
  const fileMtimeBefore = fs.statSync(existingArtifact.path).mtimeMs;
  const treeBefore = treeSnapshot(ws.tmp);
  bundle.calls.get.length = 0;
  bundle.calls.head.length = 0;
  bundle.calls.post.length = 0;
  bundle.calls.evaluate = 0;

  const result = await fetchItemsPublic({
    ...ws.baseOptions,
    item_ids: [itemId],
    dry_run: true,
  });

  assert.equal(result.dry_run, true);
  assert.equal(result.summary.would_fetch, 0);
  assert.equal(result.summary.skipped_duplicate, 1);
  assert.equal(result.summary.success, 0);
  assert.equal(result.summary.failed, 0);
  assert.equal(result.results.length, 1);
  const row = result.results[0];
  assert.equal(row.item_id, itemId);
  assert.equal(row.status, "skipped_duplicate");
  assert.equal(row.dry_run_probe_skipped, "head_unsupported");
  assert.equal(row.artifacts.length, 1);
  assert.equal(row.artifacts[0].path, existingArtifact.path);
  assert.equal("planned_artifacts" in row, false);
  const probeWarning = result.warnings.find((w) => w.code === "DRY_RUN_PROBE_SKIPPED");
  assert.ok(probeWarning);
  assert.equal(probeWarning.item_id, itemId);
  assert.match(probeWarning.message, /HEAD/);
  assert.equal(result.warnings.some((w) => w.code === "LEDGER_FILE_MISSING_REFETCH"), false);
  assert.equal(bundle.calls.head.length, 1);
  assert.equal(bundle.calls.head[0].url, url);
  assert.equal(bundle.calls.head[0].options?.maxRedirects, 0);
  assert.equal(bundle.calls.get.length, 0);
  assert.equal(bundle.calls.post.length, 0);
  assert.equal(bundle.calls.evaluate, 0);
  assert.equal(fs.readFileSync(ws.manifestPath, "utf8"), manifestBefore);
  assert.equal(sha256(existingArtifact.path), crypto.createHash("sha256").update(content).digest("hex"));
  assert.equal(fs.statSync(existingArtifact.path).mtimeMs, fileMtimeBefore);
  assert.deepEqual(treeSnapshot(ws.tmp), treeBefore);

  // Boundary: if the recorded local file is actually gone, HEAD 405 must not be treated as up to date.
  fs.unlinkSync(existingArtifact.path);
  const manifestBeforeMissing = fs.readFileSync(ws.manifestPath, "utf8");
  const treeBeforeMissing = treeSnapshot(ws.tmp);
  bundle.calls.get.length = 0;
  bundle.calls.head.length = 0;
  bundle.calls.post.length = 0;
  bundle.calls.evaluate = 0;

  const missingResult = await fetchItemsPublic({
    ...ws.baseOptions,
    item_ids: [itemId],
    dry_run: true,
  });

  assert.equal(missingResult.dry_run, true);
  assert.equal(missingResult.summary.would_fetch, 1);
  assert.equal(missingResult.summary.skipped_duplicate, 0);
  assert.equal(missingResult.results.length, 1);
  const missingRow = missingResult.results[0];
  assert.equal(missingRow.item_id, itemId);
  assert.equal(missingRow.status, "would_fetch");
  assert.equal(missingRow.dry_run_probe_skipped, "head_unsupported");
  assert.equal(missingRow.planned_artifacts.length, 1);
  assert.equal(missingRow.planned_artifacts[0].name, title);
  assert.equal(missingRow.planned_artifacts[0].dry_run_unprobed, true);
  assert.equal(missingResult.warnings.some((w) => w.code === "DRY_RUN_PROBE_SKIPPED"), false);
  const refetchWarning = missingResult.warnings.find((w) => w.code === "LEDGER_FILE_MISSING_REFETCH");
  assert.ok(refetchWarning);
  assert.equal(refetchWarning.item_id, itemId);
  assert.equal(bundle.calls.head.length, 1);
  assert.equal(bundle.calls.head[0].url, url);
  assert.equal(bundle.calls.get.length, 0);
  assert.equal(bundle.calls.post.length, 0);
  assert.equal(bundle.calls.evaluate, 0);
  assert.equal(fs.readFileSync(ws.manifestPath, "utf8"), manifestBeforeMissing);
  assert.deepEqual(treeSnapshot(ws.tmp), treeBeforeMissing);
});
