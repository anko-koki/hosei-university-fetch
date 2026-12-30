import fs from "node:fs";
import path from "node:path";
import { loadCourseFolderConfig, matchesCourseCode } from "../core/config.mjs";
import { isDate } from "../core/dates.mjs";
import { loadLedger } from "../core/ledger.mjs";
import { SOURCES, UniversityFetchError } from "../core/schema.mjs";
import { normalizeSearchText } from "../core/text.mjs";

const MAX_LIMIT = 500;
const MAX_EXTENSION_LENGTH = 32;
const EXTENSION_PATTERN = /^[a-z0-9][a-z0-9_+-]*(?:\.[a-z0-9][a-z0-9_+-]*)*$/;
const SINCE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SINCE_ISO_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidLedgerError(ledgerPath, reason) {
  return new UniversityFetchError("LEDGER_READ_ERROR", `Malformed manifest at ${ledgerPath}: ${reason}`, {
    path: ledgerPath,
  });
}

function validateLimit(limit) {
  if (limit === undefined) return undefined;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_LIMIT
  ) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Parameter "limit" must be an integer between 1 and ${MAX_LIMIT}.`
    );
  }
  return limit;
}

function normalizeExtension(raw) {
  if (typeof raw !== "string") {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Parameter "extensions" must contain extension strings.'
    );
  }
  const trimmed = raw.trim().toLowerCase();
  const withoutDot = trimmed.startsWith(".") ? trimmed.slice(1) : trimmed;
  if (
    withoutDot.length === 0 ||
    withoutDot.length > MAX_EXTENSION_LENGTH ||
    !EXTENSION_PATTERN.test(withoutDot)
  ) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Invalid file extension "${raw}" in parameter "extensions".`
    );
  }
  return withoutDot;
}

function validateExtensions(extensions) {
  if (extensions === undefined) return undefined;
  if (!Array.isArray(extensions) || extensions.length === 0) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Parameter "extensions" must be a non-empty array of extension strings.'
    );
  }
  return new Set(extensions.map(normalizeExtension));
}

function invalidSinceError() {
  return new UniversityFetchError(
    "INVALID_ARGUMENT",
    'Parameter "since" must be a valid YYYY-MM-DD date or ISO-8601 timestamp with timezone.'
  );
}

function parseStrictTimestampMs(raw) {
  if (typeof raw !== "string") return Number.NaN;
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  if (SINCE_DATE_PATTERN.test(trimmed)) {
    if (!isDate(trimmed)) return Number.NaN;
    const ms = Date.parse(`${trimmed}T00:00:00+09:00`);
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  const match = SINCE_ISO_PATTERN.exec(trimmed);
  if (!match) return Number.NaN;
  const [, datePart, hourText, minuteText, secondText = "00", , zone] = match;
  if (!isDate(datePart)) return Number.NaN;
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (hour > 23 || minute > 59 || second > 59) return Number.NaN;
  if (zone !== "Z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) {
      return Number.NaN;
    }
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function parseSinceMs(since) {
  if (since === undefined) return undefined;
  if (typeof since !== "string") throw invalidSinceError();
  const ms = parseStrictTimestampMs(since);
  if (!Number.isFinite(ms)) throw invalidSinceError();
  return ms;
}

function validateCheckExists(checkExists) {
  if (checkExists === undefined) return false;
  if (typeof checkExists !== "boolean") {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "check_exists" must be a boolean.');
  }
  return checkExists;
}

function isExistingRegularFile(filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function searchMaterials(
  {
    query,
    source = "all",
    course,
    limit,
    extensions,
    since,
    check_exists = false,
    env,
    runtimeConfig,
  } = {},
  { manifestPath, courseMapPath } = {}
) {
  if (typeof query !== "string" || !normalizeSearchText(query)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "query" must be a non-blank string.');
  }
  if (source !== "all" && !SOURCES.includes(source)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "source" must be all, webclass, moodle, or site.');
  }
  if (course !== undefined && (typeof course !== "string" || !normalizeSearchText(course))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "course" must be a non-blank string.');
  }
  const normalizedLimit = validateLimit(limit);
  const normalizedExtensions = validateExtensions(extensions);
  const sinceMs = parseSinceMs(since);
  const shouldCheckExists = validateCheckExists(check_exists);

  const ledger = loadLedger(manifestPath, { env });
  if (ledger.warning || !ledger.exists) {
    throw new UniversityFetchError(
      "LEDGER_READ_ERROR",
      ledger.warning?.message ?? `Manifest not found: ${ledger.path}`,
      { path: ledger.path },
    );
  }

  const queryKey = normalizeSearchText(query);
  const courseKey = normalizeSearchText(course);
  const mappings = courseKey ? loadCourseFolderConfig(courseMapPath, { env, runtimeConfig }).courses : [];
  const results = [];
  for (const [itemId, entry] of Object.entries(ledger.entries)) {
    if (!isPlainObject(entry)) {
      throw invalidLedgerError(ledger.path, `entry "${itemId}" must be an object`);
    }
    if (entry.status === "unavailable") continue;
    if (entry.artifacts !== undefined && !Array.isArray(entry.artifacts)) {
      throw invalidLedgerError(ledger.path, `entry "${itemId}" artifacts must be an array`);
    }
    if (source !== "all" && entry.source !== source) continue;
    if (courseKey && ![entry.course_code, entry.course_name].some(value => normalizeSearchText(value) === courseKey) &&
        !matchesCourseCode(entry.source, entry.course_code, course, mappings)) continue;
    if (sinceMs !== undefined) {
      const fetchedAt = parseStrictTimestampMs(entry.fetched_at);
      if (!Number.isFinite(fetchedAt) || fetchedAt < sinceMs) continue;
    }

    const titleMatches = normalizeSearchText(entry.title).includes(queryKey);
    const item = {
      item_id: entry.item_id ?? itemId,
      source: entry.source ?? null,
      course_code: entry.course_code ?? null,
      course_name: entry.course_name ?? null,
      title: entry.title ?? null,
      fetched_at: entry.fetched_at ?? null,
      actor: entry.actor ?? null,
    };
    for (const artifact of entry.artifacts ?? []) {
      if (!isPlainObject(artifact)) {
        throw invalidLedgerError(ledger.path, `entry "${itemId}" contains a non-object artifact`);
      }
      if (artifact.extracted_files !== undefined && !Array.isArray(artifact.extracted_files)) {
        throw invalidLedgerError(ledger.path, `entry "${itemId}" extracted_files must be an array`);
      }
      for (const file of [artifact, ...(artifact.extracted_files ?? [])]) {
        if (!isPlainObject(file)) {
          throw invalidLedgerError(ledger.path, `entry "${itemId}" contains a non-object extracted file`);
        }
        if (typeof file.path !== "string" || !path.isAbsolute(file.path)) continue;
        const file_name = path.basename(file.path);
        if (normalizedExtensions) {
          const lowerName = file_name.toLowerCase();
          let extensionMatches = false;
          for (const extension of normalizedExtensions) {
            if (
              lowerName.endsWith(`.${extension}`) &&
              lowerName.length > extension.length + 1
            ) {
              extensionMatches = true;
              break;
            }
          }
          if (!extensionMatches) continue;
        }
        const names = [file_name, file.name, file.requested_name];
        if (!titleMatches && !names.some(name => normalizeSearchText(name).includes(queryKey))) continue;
        results.push({ ...item, file_name, path: file.path });
      }
    }
  }
  results.sort((a, b) =>
    String(a.source ?? "").localeCompare(String(b.source ?? "")) ||
    String(a.course_code ?? "").localeCompare(String(b.course_code ?? "")) ||
    String(a.item_id ?? "").localeCompare(String(b.item_id ?? "")) ||
    a.path.localeCompare(b.path)
  );
  const totalCount = results.length;
  const returned = normalizedLimit !== undefined ? results.slice(0, normalizedLimit) : results;
  let missingCount;
  if (shouldCheckExists) {
    for (const item of returned) {
      item.exists = isExistingRegularFile(item.path);
    }
    missingCount = returned.filter((item) => !item.exists).length;
  }
  return {
    ok: true,
    count: returned.length,
    total_count: totalCount,
    truncated: returned.length < totalCount,
    ...(shouldCheckExists ? { missing_count: missingCount } : {}),
    results: returned,
  };
}
