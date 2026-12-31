import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadCourseFolderConfig, matchesCourseCode } from "../core/config.mjs";
import { loadLedger } from "../core/ledger.mjs";
import { buildNextSteps } from "../core/next-steps.mjs";
import { publicResult, sanitizeDisplayPath } from "../core/redact.mjs";
import { SOURCES, UniversityFetchError } from "../core/schema.mjs";
import { normalizeSearchText } from "../core/text.mjs";

const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

function validateBoolean(value, name) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Parameter "${name}" must be a boolean.`);
  }
  return value;
}

function readAlias(args, snakeName, camelName) {
  const hasSnake = args[snakeName] !== undefined;
  const hasCamel = args[camelName] !== undefined;
  if (hasSnake && hasCamel && args[snakeName] !== args[camelName]) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Parameters "${snakeName}" and "${camelName}" must agree.`
    );
  }
  return hasSnake ? args[snakeName] : args[camelName];
}

function invalidRecordedSize(file) {
  return typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0;
}

function invalidRecordedHash(file) {
  return typeof file.sha256 !== "string" || !SHA256_PATTERN.test(file.sha256);
}

async function inspectRecordedFileWithHash(file) {
  const openFlags =
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  let handle;
  try {
    handle = await fs.promises.open(file.path, openFlags);
  } catch (err) {
    if (err?.code === "ELOOP") {
      return { status: "missing", reason: "symlink_not_regular_file" };
    }
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { status: "missing", reason: "not_found" };
    }
    return { status: "unreadable", reason: "read_error", error_code: err?.code || null };
  }
  try {
    let stat;
    try {
      stat = await handle.stat();
    } catch (err) {
      return { status: "unreadable", reason: "stat_error", error_code: err?.code || null };
    }
    if (!stat.isFile()) {
      return { status: "missing", reason: "not_a_regular_file" };
    }
    if (invalidRecordedSize(file)) {
      return { status: "invalid_record", reason: "missing_or_invalid_recorded_size" };
    }
    if (stat.size !== file.size) {
      return {
        status: "size_mismatch",
        reason: "size_mismatch",
        expected_size: file.size,
        actual_size: stat.size,
      };
    }
    if (invalidRecordedHash(file)) {
      return { status: "invalid_record", reason: "missing_or_invalid_recorded_hash" };
    }
    const expectedSha256 = file.sha256.toLowerCase();
    const hash = crypto.createHash("sha256");
    let bytesRead = 0;
    try {
      const stream = handle.createReadStream({ autoClose: false });
      await new Promise((resolve, reject) => {
        stream.on("data", (chunk) => {
          bytesRead += chunk.length;
          hash.update(chunk);
        });
        stream.on("error", reject);
        stream.on("end", resolve);
      });
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { status: "missing", reason: "not_found_during_read" };
      }
      return { status: "unreadable", reason: "read_error", error_code: err?.code || null };
    }
    const actualSha256 = hash.digest("hex");
    let postStat;
    try {
      postStat = await handle.stat();
    } catch (err) {
      return { status: "unreadable", reason: "read_error", error_code: err?.code || null };
    }
    const changed =
      bytesRead !== file.size ||
      postStat.size !== stat.size ||
      postStat.ino !== stat.ino ||
      postStat.mtimeMs !== stat.mtimeMs;
    if (changed || actualSha256 !== expectedSha256) {
      return {
        status: "hash_mismatch",
        reason: "hash_mismatch",
        expected_sha256: expectedSha256,
        actual_sha256: actualSha256,
      };
    }
    return { status: "ok" };
  } finally {
    try {
      await handle.close();
    } catch {
      // Ignore close errors after the single descriptor has been inspected.
    }
  }
}

async function inspectRecordedFile(file, verifyHash) {
  if (typeof file?.path !== "string" || !path.isAbsolute(file.path)) {
    return { status: "invalid_record", reason: "invalid_path" };
  }
  if (verifyHash) return inspectRecordedFileWithHash(file);
  let stat;
  try {
    stat = fs.lstatSync(file.path);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { status: "missing", reason: "not_found" };
    }
    return { status: "unreadable", reason: "stat_error", error_code: err?.code || null };
  }
  if (stat.isSymbolicLink()) {
    return { status: "missing", reason: "symlink_not_regular_file" };
  }
  if (!stat.isFile()) {
    return { status: "missing", reason: "not_a_regular_file" };
  }
  if (invalidRecordedSize(file)) {
    return { status: "invalid_record", reason: "missing_or_invalid_recorded_size" };
  }
  if (stat.size !== file.size) {
    return {
      status: "size_mismatch",
      reason: "size_mismatch",
      expected_size: file.size,
      actual_size: stat.size,
    };
  }
  return { status: "ok" };
}

function emptySummary() {
  return {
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
  };
}

export async function ledgerCheck(args = {}, options = {}) {
  const input = args ?? {};
  const context = options ?? {};
  const { source = "all", course } = input;

  if (source !== "all" && !SOURCES.includes(source)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Parameter "source" must be all, webclass, moodle, or site.'
    );
  }
  if (course !== undefined && (typeof course !== "string" || !normalizeSearchText(course))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "course" must be a non-blank string.');
  }
  const verifyHash = validateBoolean(readAlias(input, "verify_hash", "verifyHash"), "verify_hash");
  const missingOnly = validateBoolean(readAlias(input, "missing_only", "missingOnly"), "missing_only");

  const manifestPath = context.manifestPath ?? input.manifestPath;
  const courseMapPath = context.courseMapPath ?? input.courseMapPath;
  const env = context.env ?? input.env;
  const runtimeConfig = context.runtimeConfig ?? input.runtimeConfig;
  const courseLabel = course ? course.trim() : null;

  const ledger = loadLedger(manifestPath, { env });
  if (ledger.warning) {
    throw new UniversityFetchError("LEDGER_READ_ERROR", ledger.warning.message, {
      path: sanitizeDisplayPath(ledger.path),
    });
  }

  if (!ledger.exists) {
    return publicResult({
      ok: true,
      manifest_exists: false,
      manifest_path: sanitizeDisplayPath(ledger.path),
      verify_hash: verifyHash,
      missing_only: missingOnly,
      filters: { source, course: courseLabel },
      summary: emptySummary(),
      issues: [],
      refetch_item_ids: [],
      warnings: [
        {
          code: "LEDGER_NOT_FOUND",
          message: `Manifest not found at ${sanitizeDisplayPath(ledger.path)}.`,
        },
      ],
      next_steps: buildNextSteps({
        command: "ledger_check",
        fetchItemIds: [],
        fetchReason: "refetch",
        forceFetch: true,
        runtimeConfig,
        env,
      }),
    });
  }

  const courseKey = normalizeSearchText(course);
  const mappings = courseKey
    ? loadCourseFolderConfig(courseMapPath, { env, runtimeConfig }).courses
    : [];
  const summary = emptySummary();
  const issues = [];

  for (const [itemId, entry] of Object.entries(ledger.entries)) {
    if (source !== "all" && entry.source !== source) continue;
    if (
      courseKey &&
      ![entry.course_code, entry.course_name].some(
        value => normalizeSearchText(value) === courseKey
      ) &&
      !matchesCourseCode(entry.source, entry.course_code, course, mappings)
    ) {
      continue;
    }
    if (entry.status === "unavailable") {
      summary.skipped_unavailable++;
      continue;
    }
    if (!Array.isArray(entry.artifacts) || entry.artifacts.length === 0) {
      summary.skipped_metadata_only++;
      continue;
    }
    summary.entries_checked++;

    const base = {
      item_id: entry.item_id ?? itemId,
      source: entry.source ?? null,
      course_code: entry.course_code ?? null,
      course_name: entry.course_name ?? null,
      title: entry.title ?? null,
    };

    for (const artifact of entry.artifacts) {
      const extractedFiles = artifact.extracted_files ?? [];
      const files = [
        { artifact_kind: "artifact", file: artifact },
        ...extractedFiles.map(file => ({ artifact_kind: "extracted_file", file })),
      ];
      for (const { artifact_kind, file } of files) {
        summary.checked++;
        const result = await inspectRecordedFile(file, verifyHash);
        if (result.status === "ok") {
          summary.ok++;
          continue;
        }
        summary[result.status]++;
        if (missingOnly && result.status !== "missing") continue;
        const filePath = typeof file?.path === "string" ? file.path : null;
        const fileName =
          filePath !== null
            ? path.basename(filePath)
            : typeof file?.name === "string"
              ? file.name
              : null;
        const issue = {
          item_id: base.item_id,
          source: base.source,
          course_code: base.course_code,
          course_name: base.course_name,
          title: base.title,
          file_name: fileName,
          path: filePath,
          artifact_kind,
          status: result.status,
          reason: result.reason,
        };
        for (const key of [
          "expected_size",
          "actual_size",
          "expected_sha256",
          "actual_sha256",
          "error_code",
        ]) {
          if (Object.hasOwn(result, key)) issue[key] = result[key];
        }
        issues.push(issue);
      }
    }
  }

  issues.sort(
    (a, b) =>
      String(a.source ?? "").localeCompare(String(b.source ?? "")) ||
      String(a.course_code ?? "").localeCompare(String(b.course_code ?? "")) ||
      String(a.item_id ?? "").localeCompare(String(b.item_id ?? "")) ||
      String(a.path ?? "").localeCompare(String(b.path ?? ""))
  );

  const refetchItemIds = [];
  const seenItemIds = new Set();
  for (const issue of issues) {
    if (!seenItemIds.has(issue.item_id)) {
      seenItemIds.add(issue.item_id);
      refetchItemIds.push(issue.item_id);
    }
  }

  return publicResult({
    ok: true,
    manifest_exists: true,
    manifest_path: sanitizeDisplayPath(ledger.path),
    verify_hash: verifyHash,
    missing_only: missingOnly,
    filters: { source, course: courseLabel },
    summary,
    issues,
    refetch_item_ids: refetchItemIds,
    warnings: [],
    next_steps: buildNextSteps({
      command: "ledger_check",
      fetchItemIds: refetchItemIds,
      fetchReason: "refetch",
      forceFetch: true,
      runtimeConfig,
      env,
    }),
  });
}
