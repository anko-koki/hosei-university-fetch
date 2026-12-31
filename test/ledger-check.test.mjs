import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ledgerCheck } from "../src/layers/ledger-check.mjs";

const SITE_A = "site:C1023:aaaaaaaaaaaa";
const SITE_B = "site:C1023:bbbbbbbbbbbb";
const WC_B = "wc:C1023:bbbbbbbbbbbb";
const MD_C = "md:501:cccccccccccc";
const SITE_D = "site:C9999:dddddddddddd";

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-ledger-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function material(dir, relativePath, content) {
  const filePath = path.join(dir, "materials", relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return {
    path: filePath,
    size: Buffer.byteLength(content),
    sha256: sha256(content),
  };
}

function artifactFor(info, name) {
  return {
    name: name ?? path.basename(info.path),
    path: info.path,
    size: info.size,
    sha256: info.sha256,
  };
}

function entryFor(item_id, overrides = {}) {
  return {
    item_id,
    source: "site",
    course_code: "C1023",
    course_name: "模擬講義入門",
    title: "模擬資料",
    actor: "codex",
    fetched_at: "2026-12-02T09:01:20.697Z",
    ...overrides,
  };
}

function writeManifest(dir, entries) {
  const manifestPath = path.join(dir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries }));
  return manifestPath;
}

function writeCourseMap(dir) {
  const courseMapPath = path.join(dir, "course-folders.json");
  fs.writeFileSync(
    courseMapPath,
    JSON.stringify({
      version: 1,
      base_dir: path.join(dir, "materials"),
      courses: [
        {
          folder: "模擬講義入門",
          keys: ["webclass:C1023", "site:C1023"],
          names: ["模擬講義入門"],
          canonical_code: "C1023",
        },
        {
          folder: "模擬実習3",
          keys: ["webclass:C1012", "moodle:501"],
          names: ["模擬実習3"],
          canonical_code: "C1012",
        },
      ],
    })
  );
  return courseMapPath;
}

function check(args = {}, options = {}) {
  return ledgerCheck({ runtimeConfig: {}, ...args }, { runtimeConfig: {}, ...options });
}

function fetchSuggestions(nextSteps) {
  assert.ok(Array.isArray(nextSteps), "next_steps must be an array");
  return nextSteps.filter(step => step?.kind === "fetch_suggestion");
}

test("all recorded files ok with and without hash verification", async t => {
  t.mock.method(globalThis, "fetch", () => assert.fail("ledger check must not use the network"));
  const dir = temporaryDir(t);
  const slide = material(dir, "slides.pdf", "slide-content");
  const extracted = material(dir, "archive/src/example.v", "module example; endmodule");
  const archive = material(dir, "bundle.zip", "zip-bytes");
  const note = material(dir, "notes.txt", "memo");
  const manifestPath = writeManifest(dir, {
    [SITE_A]: entryFor(SITE_A, {
      artifacts: [
        artifactFor(slide, "slides.pdf"),
        {
          ...artifactFor(archive, "bundle.zip"),
          extracted_files: [{ name: "src/example.v", ...artifactFor(extracted) }],
        },
      ],
    }),
    [WC_B]: entryFor(WC_B, {
      source: "webclass",
      artifacts: [artifactFor(note)],
    }),
  });
  const original = fs.readFileSync(manifestPath, "utf8");

  for (const verify_hash of [false, true]) {
    const result = await check({ verify_hash }, { manifestPath });
    assert.equal(result.ok, true);
    assert.equal(result.manifest_exists, true);
    assert.equal(result.manifest_path, manifestPath);
    assert.equal(result.verify_hash, verify_hash);
    assert.equal(result.missing_only, false);
    assert.deepEqual(result.filters, { source: "all", course: null });
    assert.deepEqual(result.summary, {
      entries_checked: 2,
      checked: 4,
      ok: 4,
      missing: 0,
      size_mismatch: 0,
      hash_mismatch: 0,
      unreadable: 0,
      invalid_record: 0,
      skipped_unavailable: 0,
      skipped_metadata_only: 0,
    });
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.refetch_item_ids, []);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.next_steps, []);
    assert.deepEqual(fetchSuggestions(result.next_steps), []);
  }
  assert.equal(fs.readFileSync(manifestPath, "utf8"), original);

  const camel = await check({ verifyHash: true, missingOnly: false }, { manifestPath });
  assert.equal(camel.verify_hash, true);
  assert.equal(camel.missing_only, false);
});

test("detects missing files, directory replacement, and symlink replacement", async t => {
  const dir = temporaryDir(t);
  const missingPath = path.join(dir, "materials", "missing.pdf");
  const dirPath = path.join(dir, "materials", "replaced.pdf");
  fs.mkdirSync(dirPath, { recursive: true });
  const real = material(dir, "real.pdf", "real-data");
  const linkPath = path.join(dir, "materials", "link.pdf");
  fs.symlinkSync(real.path, linkPath);
  const manifestPath = writeManifest(dir, {
    [SITE_A]: entryFor(SITE_A, {
      artifacts: [
        { name: "missing.pdf", path: missingPath, size: 3, sha256: sha256("abc") },
        { name: "replaced.pdf", path: dirPath, size: 3, sha256: sha256("abc") },
        { name: "link.pdf", path: linkPath, size: real.size, sha256: real.sha256 },
      ],
    }),
  });

  for (const verify_hash of [false, true]) {
    const result = await check({ verify_hash }, { manifestPath });
    assert.equal(result.summary.entries_checked, 1);
    assert.equal(result.summary.checked, 3);
    assert.equal(result.summary.ok, 0);
    assert.equal(result.summary.missing, 3, `verify_hash=${verify_hash}`);
    assert.equal(result.issues.length, 3);
    assert.deepEqual(
      result.issues.map(issue => [issue.file_name, issue.status, issue.reason]),
      [
        ["link.pdf", "missing", "symlink_not_regular_file"],
        ["missing.pdf", "missing", "not_found"],
        ["replaced.pdf", "missing", "not_a_regular_file"],
      ],
      `verify_hash=${verify_hash}`
    );
    assert.deepEqual(result.refetch_item_ids, [SITE_A]);
    for (const issue of result.issues) {
      assert.equal(issue.item_id, SITE_A);
      assert.equal(issue.source, "site");
      assert.equal(issue.course_code, "C1023");
      assert.equal(issue.course_name, "模擬講義入門");
      assert.equal(issue.title, "模擬資料");
      assert.equal(issue.artifact_kind, "artifact");
    }
  }
});

test("reports size mismatch with expected and actual sizes", async t => {
  const dir = temporaryDir(t);
  const file = material(dir, "report.pdf", "changed-length-content");
  const manifestPath = writeManifest(dir, {
    [SITE_A]: entryFor(SITE_A, {
      artifacts: [
        {
          name: "report.pdf",
          path: file.path,
          size: file.size + 5,
          sha256: file.sha256,
        },
      ],
    }),
  });
  const result = await check({ verify_hash: true }, { manifestPath });
  assert.equal(result.summary.checked, 1);
  assert.equal(result.summary.size_mismatch, 1);
  assert.equal(result.summary.ok, 0);
  assert.deepEqual(result.issues, [
    {
      item_id: SITE_A,
      source: "site",
      course_code: "C1023",
      course_name: "模擬講義入門",
      title: "模擬資料",
      file_name: "report.pdf",
      path: file.path,
      artifact_kind: "artifact",
      status: "size_mismatch",
      reason: "size_mismatch",
      expected_size: file.size + 5,
      actual_size: file.size,
    },
  ]);
});

test("same-size different content is ok without hash verification and hash_mismatch with it", async t => {
  const dir = temporaryDir(t);
  const actual = material(dir, "same-size.bin", "AAAA");
  const recorded = {
    name: "same-size.bin",
    path: actual.path,
    size: actual.size,
    sha256: sha256("BBBB"),
  };
  const manifestPath = writeManifest(dir, {
    [SITE_A]: entryFor(SITE_A, { artifacts: [recorded] }),
  });

  const withoutHash = await check({ verify_hash: false }, { manifestPath });
  assert.equal(withoutHash.summary.ok, 1);
  assert.equal(withoutHash.summary.hash_mismatch, 0);
  assert.deepEqual(withoutHash.issues, []);

  const withHash = await check({ verify_hash: true }, { manifestPath });
  assert.equal(withHash.summary.ok, 0);
  assert.equal(withHash.summary.hash_mismatch, 1);
  assert.deepEqual(withHash.issues, [
    {
      item_id: SITE_A,
      source: "site",
      course_code: "C1023",
      course_name: "模擬講義入門",
      title: "模擬資料",
      file_name: "same-size.bin",
      path: actual.path,
      artifact_kind: "artifact",
      status: "hash_mismatch",
      reason: "hash_mismatch",
      expected_sha256: recorded.sha256,
      actual_sha256: actual.sha256,
    },
  ]);
  assert.deepEqual(withHash.refetch_item_ids, [SITE_A]);
});

test("detects missing and hash-mismatched extracted_files", async t => {
  const dir = temporaryDir(t);
  const archive = material(dir, "bundle.zip", "zip-bytes");
  const good = material(dir, "bundle/good.txt", "good");
  const bad = material(dir, "bundle/bad.txt", "AAAA");
  const missingPath = path.join(dir, "materials", "bundle", "missing.txt");
  const manifestPath = writeManifest(dir, {
    [SITE_A]: entryFor(SITE_A, {
      artifacts: [
        {
          ...artifactFor(archive, "bundle.zip"),
          extracted_files: [
            { name: "good.txt", ...artifactFor(good) },
            { name: "bad.txt", path: bad.path, size: bad.size, sha256: sha256("BBBB") },
            { name: "missing.txt", path: missingPath, size: 4, sha256: sha256("CCCC") },
          ],
        },
      ],
    }),
  });

  const result = await check({ verify_hash: true }, { manifestPath });
  assert.equal(result.summary.entries_checked, 1);
  assert.equal(result.summary.checked, 4);
  assert.equal(result.summary.ok, 2);
  assert.equal(result.summary.missing, 1);
  assert.equal(result.summary.hash_mismatch, 1);
  assert.deepEqual(
    result.issues.map(issue => [issue.file_name, issue.artifact_kind, issue.status, issue.reason]),
    [
      ["bad.txt", "extracted_file", "hash_mismatch", "hash_mismatch"],
      ["missing.txt", "extracted_file", "missing", "not_found"],
    ]
  );
  assert.deepEqual(result.refetch_item_ids, [SITE_A]);
});

test("applies source, course, and missing_only filters while keeping summary and issues consistent", async t => {
  const dir = temporaryDir(t);
  const courseMapPath = writeCourseMap(dir);
  const siteMissingPath = path.join(dir, "materials", "site-missing.pdf");
  const webclassFile = material(dir, "webclass.pdf", "webclass");
  const moodleMissingA = path.join(dir, "materials", "moodle-missing-a.pdf");
  const moodleMissingB = path.join(dir, "materials", "moodle-missing-b.pdf");
  const otherMissingPath = path.join(dir, "materials", "other-missing.pdf");

  const manifestPath = writeManifest(dir, {
    [SITE_A]: entryFor(SITE_A, {
      source: "site",
      course_code: "C1023",
      course_name: "模擬講義入門",
      artifacts: [{ name: "site-missing.pdf", path: siteMissingPath, size: 1, sha256: sha256("a") }],
    }),
    [WC_B]: entryFor(WC_B, {
      source: "webclass",
      course_code: "C1023",
      course_name: "模擬講義入門",
      artifacts: [
        {
          name: "webclass.pdf",
          path: webclassFile.path,
          size: webclassFile.size + 1,
          sha256: webclassFile.sha256,
        },
      ],
    }),
    [MD_C]: entryFor(MD_C, {
      source: "moodle",
      course_code: "501",
      course_name: "模擬実習3",
      artifacts: [
        { name: "moodle-missing-a.pdf", path: moodleMissingA, size: 1, sha256: sha256("a") },
        { name: "moodle-missing-b.pdf", path: moodleMissingB, size: 1, sha256: sha256("a") },
      ],
    }),
    [SITE_D]: entryFor(SITE_D, {
      source: "site",
      course_code: "C9999",
      course_name: "別科目",
      artifacts: [{ name: "other-missing.pdf", path: otherMissingPath, size: 1, sha256: sha256("a") }],
    }),
    "site:C1023:111111111111": entryFor("site:C1023:111111111111", {
      source: "site",
      status: "unavailable",
      artifacts: [{ name: "ignored.pdf", path: siteMissingPath, size: 1, sha256: sha256("a") }],
    }),
    "site:C1023:222222222222": entryFor("site:C1023:222222222222", {
      source: "site",
      artifacts: [],
    }),
  });

  const siteOnly = await check({ source: "site" }, { manifestPath, courseMapPath });
  assert.equal(siteOnly.filters.source, "site");
  assert.equal(siteOnly.summary.entries_checked, 2);
  assert.equal(siteOnly.summary.checked, 2);
  assert.equal(siteOnly.summary.missing, 2);
  assert.equal(siteOnly.summary.skipped_unavailable, 1);
  assert.equal(siteOnly.summary.skipped_metadata_only, 1);
  assert.equal(siteOnly.issues.length, 2);
  assert.deepEqual(
    siteOnly.issues.map(issue => issue.item_id),
    [SITE_A, SITE_D]
  );
  assert.deepEqual(siteOnly.refetch_item_ids, [SITE_A, SITE_D]);

  const byName = await check({ course: "模擬 講義入門" }, { manifestPath, courseMapPath });
  assert.deepEqual(byName.filters, { source: "all", course: "模擬 講義入門" });
  assert.equal(byName.summary.entries_checked, 2);
  assert.equal(byName.summary.missing, 1);
  assert.equal(byName.summary.size_mismatch, 1);
  assert.deepEqual(
    byName.issues.map(issue => issue.item_id),
    [SITE_A, WC_B]
  );

  const byMappedCode = await check({ course: "C1012" }, { manifestPath, courseMapPath });
  assert.equal(byMappedCode.summary.entries_checked, 1);
  assert.equal(byMappedCode.summary.missing, 2);
  assert.deepEqual(byMappedCode.refetch_item_ids, [MD_C]);

  const missingOnly = await check({ missing_only: true }, { manifestPath, courseMapPath });
  assert.equal(missingOnly.missing_only, true);
  assert.equal(missingOnly.summary.checked, 5);
  assert.equal(missingOnly.summary.ok, 0);
  assert.equal(missingOnly.summary.missing, 4);
  assert.equal(missingOnly.summary.size_mismatch, 1);
  assert.equal(missingOnly.summary.skipped_unavailable, 1);
  assert.equal(missingOnly.summary.skipped_metadata_only, 1);
  assert.ok(missingOnly.issues.every(issue => issue.status === "missing"));
  assert.equal(missingOnly.issues.length, 4);
  assert.deepEqual(missingOnly.refetch_item_ids, [MD_C, SITE_A, SITE_D]);

  for (const result of [siteOnly, byName, byMappedCode, missingOnly]) {
    assert.equal(
      result.summary.checked,
      result.summary.ok +
        result.summary.missing +
        result.summary.size_mismatch +
        result.summary.hash_mismatch +
        result.summary.unreadable +
        result.summary.invalid_record
    );
    const issueItemIds = new Set(result.issues.map(issue => issue.item_id));
    assert.deepEqual(result.refetch_item_ids, [...new Set(result.refetch_item_ids)]);
    assert.deepEqual(new Set(result.refetch_item_ids), issueItemIds);
  }

  const allIssues = await check({}, { manifestPath, courseMapPath });
  const sorted = [...allIssues.issues].sort(
    (a, b) =>
      String(a.source ?? "").localeCompare(String(b.source ?? "")) ||
      String(a.course_code ?? "").localeCompare(String(b.course_code ?? "")) ||
      String(a.item_id ?? "").localeCompare(String(b.item_id ?? "")) ||
      String(a.path ?? "").localeCompare(String(b.path ?? ""))
  );
  assert.deepEqual(allIssues.issues, sorted);
  assert.deepEqual(allIssues.refetch_item_ids, [MD_C, SITE_A, SITE_D, WC_B]);
});

test("next_steps includes a refetch fetch_suggestion only for returned issues", async t => {
  const dir = temporaryDir(t);
  const missingPath = path.join(dir, "materials", "missing.pdf");
  const sizeFile = material(dir, "size.pdf", "size");
  const manifestPath = writeManifest(dir, {
    [SITE_A]: entryFor(SITE_A, {
      artifacts: [{ name: "missing.pdf", path: missingPath, size: 1, sha256: sha256("a") }],
    }),
    [SITE_B]: entryFor(SITE_B, {
      artifacts: [
        {
          name: "size.pdf",
          path: sizeFile.path,
          size: sizeFile.size + 1,
          sha256: sizeFile.sha256,
        },
      ],
    }),
    "site:C1023:cccccccccccc": entryFor("site:C1023:cccccccccccc", {
      artifacts: [artifactFor(sizeFile, "ok.pdf")],
    }),
  });

  const result = await check({}, { manifestPath });
  assert.deepEqual(result.refetch_item_ids, [SITE_A, SITE_B]);
  const suggestions = fetchSuggestions(result.next_steps);
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].id, "refetch_ledger_issues");
  assert.deepEqual(suggestions[0].suggested_args, {
    item_ids: [SITE_A, SITE_B],
    force: true,
    dry_run: true,
  });
  assert.match(suggestions[0].suggested_command, /--force/);
  assert.match(suggestions[0].suggested_command, /--dry-run/);

  const missingOnly = await check({ missing_only: true }, { manifestPath });
  assert.deepEqual(missingOnly.refetch_item_ids, [SITE_A]);
  const filteredSuggestions = fetchSuggestions(missingOnly.next_steps);
  assert.equal(filteredSuggestions.length, 1);
  assert.deepEqual(filteredSuggestions[0].suggested_args, {
    item_ids: [SITE_A],
    force: true,
    dry_run: true,
  });

  const healthyManifestPath = writeManifest(dir, {
    "site:C1023:cccccccccccc": entryFor("site:C1023:cccccccccccc", {
      artifacts: [artifactFor(sizeFile, "ok.pdf")],
    }),
  });
  const healthy = await check({}, { manifestPath: healthyManifestPath });
  assert.deepEqual(healthy.issues, []);
  assert.deepEqual(healthy.refetch_item_ids, []);
  assert.deepEqual(fetchSuggestions(healthy.next_steps), []);
});

test("missing manifest returns manifest_exists false and LEDGER_NOT_FOUND without exception", async t => {
  const dir = temporaryDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  const result = await check(
    { source: "site", course: " C1023 ", missing_only: true, verify_hash: true },
    { manifestPath }
  );
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(result.ok, true);
  assert.equal(result.manifest_exists, false);
  assert.equal(result.manifest_path, manifestPath);
  assert.equal(result.verify_hash, true);
  assert.equal(result.missing_only, true);
  assert.deepEqual(result.filters, { source: "site", course: "C1023" });
  assert.deepEqual(result.summary, {
    entries_checked: 0,
    checked: 0,
    ok: 0,
    missing: 0,
    size_mismatch: 0,
    hash_mismatch: 0,
    unreadable: 0,
    invalid_record: 0,
    skipped_unavailable: 0,
    skipped_metadata_only: 0,
  });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.refetch_item_ids, []);
  assert.deepEqual(result.warnings, [
    { code: "LEDGER_NOT_FOUND", message: `Manifest not found at ${manifestPath}.` },
  ]);
  assert.deepEqual(result.next_steps, []);
});

test("corrupt or malformed manifest throws LEDGER_READ_ERROR", async t => {
  const dir = temporaryDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  fs.writeFileSync(manifestPath, "{");
  await assert.rejects(
    () => ledgerCheck({ manifestPath, runtimeConfig: {} }),
    error => {
      assert.equal(error.code, "LEDGER_READ_ERROR");
      assert.equal(error.details.path, manifestPath);
      return true;
    }
  );

  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, entries: [] }));
  await assert.rejects(
    () => check({}, { manifestPath }),
    error => {
      assert.equal(error.code, "LEDGER_READ_ERROR");
      assert.equal(error.details.path, manifestPath);
      return true;
    }
  );
});

test("rejects invalid arguments before reading the ledger", async t => {
  const dir = temporaryDir(t);
  const manifestPath = path.join(dir, "manifest.json");
  fs.writeFileSync(manifestPath, "{");
  const invalidCases = [
    { source: "invalid" },
    { source: 5 },
    { course: " " },
    { course: "　" },
    { course: 123 },
    { verify_hash: "true" },
    { verifyHash: 1 },
    { missing_only: "false" },
    { missingOnly: 0 },
    { verify_hash: true, verifyHash: false },
    { verify_hash: false, verifyHash: true },
    { missing_only: true, missingOnly: false },
    { missing_only: false, missingOnly: true },
  ];
  for (const args of invalidCases) {
    await assert.rejects(
      () => ledgerCheck(args, { manifestPath }),
      error => {
        assert.equal(error.code, "INVALID_ARGUMENT", JSON.stringify(args));
        return true;
      }
    );
  }
});

test("skips unavailable and metadata-only entries and reports incomplete records", async t => {
  const dir = temporaryDir(t);
  const good = material(dir, "good.bin", "good");
  const badSize = material(dir, "bad-size.pdf", "good");
  const stringSize = material(dir, "string-size.pdf", "good");
  const badHash = material(dir, "bad-hash.pdf", "good");
  const manifestPath = writeManifest(dir, {
    "site:C1023:111111111111": entryFor("site:C1023:111111111111", {
      status: "unavailable",
      artifacts: [artifactFor(good)],
    }),
    "site:C1023:222222222222": entryFor("site:C1023:222222222222", { artifacts: [] }),
    "site:C1023:333333333333": entryFor("site:C1023:333333333333", { artifacts: null }),
    "site:C1023:444444444444": entryFor("site:C1023:444444444444", {
      artifacts: [
        { name: "relative.pdf", path: "relative/relative.pdf", size: 4, sha256: good.sha256 },
        { name: "bad-size.pdf", path: badSize.path, size: -1, sha256: badSize.sha256 },
        { name: "string-size.pdf", path: stringSize.path, size: "4", sha256: stringSize.sha256 },
        { name: "bad-hash.pdf", path: badHash.path, size: badHash.size, sha256: "not-a-hash" },
      ],
    }),
  });

  const withoutHash = await check({ verify_hash: false }, { manifestPath });
  assert.equal(withoutHash.summary.skipped_unavailable, 1);
  assert.equal(withoutHash.summary.skipped_metadata_only, 2);
  assert.equal(withoutHash.summary.entries_checked, 1);
  assert.equal(withoutHash.summary.checked, 4);
  assert.equal(withoutHash.summary.ok, 1);
  assert.equal(withoutHash.summary.invalid_record, 3);
  assert.deepEqual(
    withoutHash.issues.map(issue => [issue.file_name, issue.status, issue.reason]),
    [
      ["bad-size.pdf", "invalid_record", "missing_or_invalid_recorded_size"],
      ["string-size.pdf", "invalid_record", "missing_or_invalid_recorded_size"],
      ["relative.pdf", "invalid_record", "invalid_path"],
    ]
  );

  const withHash = await check({ verify_hash: true }, { manifestPath });
  assert.equal(withHash.summary.checked, 4);
  assert.equal(withHash.summary.ok, 0);
  assert.equal(withHash.summary.invalid_record, 4);
  const byFile = Object.fromEntries(
    withHash.issues.map(issue => [issue.file_name, [issue.status, issue.reason]])
  );
  assert.deepEqual(Object.keys(byFile).sort(), [
    "bad-hash.pdf",
    "bad-size.pdf",
    "relative.pdf",
    "string-size.pdf",
  ]);
  assert.deepEqual(byFile["relative.pdf"], ["invalid_record", "invalid_path"]);
  assert.deepEqual(byFile["bad-size.pdf"], ["invalid_record", "missing_or_invalid_recorded_size"]);
  assert.deepEqual(byFile["string-size.pdf"], ["invalid_record", "missing_or_invalid_recorded_size"]);
  assert.deepEqual(byFile["bad-hash.pdf"], ["invalid_record", "missing_or_invalid_recorded_hash"]);
  assert.deepEqual(withHash.refetch_item_ids, ["site:C1023:444444444444"]);
});

test("unreadable file during hash read is reported as unreadable", async t => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    t.skip("requires non-root POSIX permissions");
    return;
  }
  const dir = temporaryDir(t);
  const file = material(dir, "secret.bin", "secret");
  t.after(() => {
    try {
      fs.chmodSync(file.path, 0o600);
    } catch {
      // ignore cleanup errors
    }
  });
  fs.chmodSync(file.path, 0o000);
  const manifestPath = writeManifest(dir, {
    [SITE_A]: entryFor(SITE_A, { artifacts: [artifactFor(file)] }),
  });

  const result = await check({ verify_hash: true }, { manifestPath });
  assert.equal(result.summary.checked, 1);
  assert.equal(result.summary.ok, 0);
  assert.equal(result.summary.unreadable, 1);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].status, "unreadable");
  assert.equal(result.issues[0].reason, "read_error");
  assert.equal(result.issues[0].error_code, "EACCES");
});
