import path from "node:path";
import { loadCourseFolderConfig, matchesCourseCode } from "../core/config.mjs";
import { loadLedger } from "../core/ledger.mjs";
import { SOURCES, UniversityFetchError } from "../core/schema.mjs";
import { normalizeSearchText } from "../core/text.mjs";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidLedgerError(ledgerPath, reason) {
  return new UniversityFetchError("LEDGER_READ_ERROR", `Malformed manifest at ${ledgerPath}: ${reason}`, {
    path: ledgerPath,
  });
}

export function searchMaterials({ query, source = "all", course, env, runtimeConfig } = {}, { manifestPath, courseMapPath } = {}) {
  if (typeof query !== "string" || !normalizeSearchText(query)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "query" must be a non-blank string.');
  }
  if (source !== "all" && !SOURCES.includes(source)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "source" must be all, webclass, moodle, or site.');
  }
  if (course !== undefined && (typeof course !== "string" || !normalizeSearchText(course))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "course" must be a non-blank string.');
  }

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
  return { ok: true, count: results.length, results };
}
