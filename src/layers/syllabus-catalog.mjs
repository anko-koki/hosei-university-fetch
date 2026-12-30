import { publicResult, unsafeCatalogQuery } from "../core/redact.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveCacheDir, facultyCodePattern, resolveDefaultFacultyCode } from "../core/runtime-config.mjs";
import { createHash, randomUUID } from "node:crypto";
import { load } from "cheerio";
import { operationAudit } from "../core/audit.mjs";
import { tokyoDate } from "../core/dates.mjs";
import { UniversityFetchError } from "../core/schema.mjs";
import { readLimited } from "../sources/site.mjs";
import { FACULTY_BY_CODE, SYLLABUS_FACULTIES } from "./syllabus-faculties.mjs";

const TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const pending = new Map();

export { facultyCodePattern };
export function catalogIdentityConflict(entry, resolved, facultyOpts) {
  const explicitFaculty = entry?.syllabus_faculty ? syllabusFaculty(entry, facultyOpts) : null;
  const expectedFaculty = explicitFaculty ?? (entry?.syllabus_id != null ? resolveDefaultFacultyCode(facultyOpts) : null);
  return (entry?.syllabus_id != null && resolved.syllabus_id !== entry.syllabus_id) ||
    (expectedFaculty != null && resolved.syllabus_faculty !== expectedFaculty);
}

export function syllabusFaculty(entry, options) {
  const value = entry?.syllabus_faculty;
  if (value == null || (typeof value === "string" && !value.trim())) return resolveDefaultFacultyCode(options);
  if (typeof value !== "string" || !facultyCodePattern.test(value.trim())) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid syllabus faculty code.");
  }
  return value.trim();
}

export function syllabusUrl(year, entry, options) {
  const faculty = syllabusFaculty(entry, options);
  if (!entry?.syllabus_id || !faculty) return null;
  const params = new URLSearchParams({
    no_id: String(entry.syllabus_id), nendo: String(year),
    gakubueng: faculty, t_mode: "sp", radd: "",
  });
  return `https://syllabus.hosei.ac.jp/web/preview.php?${params}`;
}

function cacheChecksum(identity, expires, value) {
  return createHash("sha256").update(JSON.stringify([identity, expires, value])).digest("hex");
}

// Keep only parsed fields. The same cache and in-flight request are used by
// timetable and syllabus lookups, including on a cold concurrent read.
export async function cached(cacheDir, key, identity, retrieve, { env, runtimeConfig } = {}) {
  cacheDir = resolveCacheDir("syllabus", { cacheDir, env, runtimeConfig });
  if (typeof key !== "string" || !/^[A-Za-z0-9._-]+$/.test(key) || key.includes("..") || key === ".") {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid syllabus cache key.");
  }
  const file = path.resolve(cacheDir, key + ".json");
  if (path.dirname(file) !== path.resolve(cacheDir)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid syllabus cache path.");
  }
  if (pending.has(file)) return pending.get(file);
  const read = (async () => {
    let stored;
    try { stored = JSON.parse(await fs.readFile(file, "utf8")); } catch { /* cache miss */ }
    const now = Date.now();
    if (stored?.identity === identity && stored.expires > now && stored.value &&
        stored.checksum === cacheChecksum(identity, stored.expires, stored.value)) {
      return { ...stored.value, cache: "hit" };
    }
    let value;
    let ttl = TTL_MS;
    try {
      value = publicResult(await retrieve());
      if (value.retry) ttl = RETRY_MS;
    } catch (error) {
      value = { error: /^HTTP [0-9]{3}$/.test(error.message) ? error.message : "Syllabus retrieval failed." };
      ttl = RETRY_MS;
    }
    let temporary;
    let cache = "miss";
    try {
      await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
      temporary = `${file}.${randomUUID()}.tmp`;
      const expires = now + ttl;
      const checksum = cacheChecksum(identity, expires, value);
      await fs.writeFile(temporary, JSON.stringify({ identity, expires, value, checksum }), { flag: "wx", mode: 0o600 });
      await fs.rename(temporary, file);
    } catch {
      cache = "unavailable";
      if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
    }
    return { ...value, cache };
  })();
  pending.set(file, read);
  try { return await read; } finally { pending.delete(file); }
}

export async function fetchHtml(url) {
  operationAudit().total_requests++;
  const response = await fetch(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(10000) });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  return (await readLimited(response, 2 * 1024 * 1024)).toString("utf8");
}

export const codePattern = /^(?=.*\d)[A-Z0-9]{5}$/;

/** @param {{year?: number, term?: string}} options */
export function validatePeriod({ year, term }, date = tokyoDate()) {
  const [calendarYear, month] = date.split("-").map(Number);
  if (year === undefined) year = calendarYear - (month < 4 ? 1 : 0);
  if (!Number.isInteger(year) || year < 2000 || year > 2099 ||
      (term !== undefined && !["spring", "fall"].includes(term))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Expected an academic year (2000–2099) and spring or fall.");
  }
  return { year, term: term ?? (month >= 4 && month < 9 ? "spring" : "fall") };
}

function semester(label = "") {
  const jp = label.split("/")[0].trim();
  if (/^通年/.test(jp)) return "full_year";
  if (/^春学期/.test(jp) && !jp.includes("秋")) return "spring";
  if (/^秋学期/.test(jp) && !jp.includes("春")) return "fall";
  return null;
}

export function matchesTerm(label, term) {
  const actual = semester(label);
  return actual === "full_year" || actual === term;
}

// The mobile search page repeats the results in English. Only parse Japanese
// rows and rebuild preview URLs from validated fields on our fixed origin.
function parseCatalog(html, year) {
  const $ = load(html);
  const count = $("h2 .jp").text().normalize("NFKC").match(/\(([\d,]+)件\)/);
  if (!count || !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(count[1])) {
    return { parse_error: "Unrecognized syllabus search response.", retry: true };
  }
  const total = Number(count[1].replace(/,/g, ""));
  const links = $('li.jp > a[href^="preview.php?"]');
  if (!Number.isSafeInteger(total) || (!total && links.length) || links.length > total) {
    return { parse_error: "Inconsistent syllabus result count.", total, failed_rows: links.length, retry: true };
  }

  const rows = new Map();
  const seenKeys = new Set();
  const conflicts = new Set();
  // The catalog serves up to 100 entries. Count missing links on this page only.
  let failed_rows = Math.max(0, Math.min(total, 100) - links.length);
  links.each((_, link) => {
    const a = $(link);
    const params = new URL(a.attr("href"), "https://syllabus.hosei.ac.jp/web/").searchParams;
    if (["no_id", "gakubueng", "nendo"].some(key => params.getAll(key).length !== 1)) {
      failed_rows++;
      return;
    }
    const id = params.get("no_id");
    const faculty = params.get("gakubueng");
    const nendo = params.get("nendo");
    // A known different year is out of scope, not an unreadable candidate.
    if (/^20\d{2}$/.test(nendo ?? "") && nendo !== String(year)) return;
    if (nendo !== String(year) || !/^\d{1,10}$/.test(id ?? "") || !Number(id) ||
        !facultyCodePattern.test(faculty ?? "")) {
      failed_rows++;
      return;
    }
    const key = faculty + ":" + Number(id);
    if (conflicts.has(key)) {
      failed_rows++;
      return;
    }
    if (seenKeys.has(key)) {
      conflicts.add(key);
      if (rows.has(key)) {
        rows.delete(key);
        failed_rows++;
      }
      failed_rows++;
      return;
    }
    seenKeys.add(key);
    const fields = new Map();
    let hasFieldConflict = false;
    a.find(".subjectListSummary p").each((_, p) => {
      const rawText = $(p).text();
      const colonIdx = rawText.search(/[:：]/);
      const labelNode = $(p).find(".item.jp");
      const fallbackLabel = !labelNode.length && colonIdx > 0 ? rawText.slice(0, colonIdx).normalize("NFKC").trim() : "";
      const label = labelNode.length
        ? labelNode.text().normalize("NFKC").trim()
        : (["授業コード", "開講時期"].includes(fallbackLabel) ? fallbackLabel : "");
      if (!label) return;
      const value = colonIdx >= 0 ? rawText.slice(colonIdx + 1).trim() : "";
      const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
      const normValue = label === "授業コード"
        ? normalized.replace(/\s+/g, "").toUpperCase()
        : label === "開講時期"
          ? (semester(normalized) ?? normalized)
          : normalized;
      if (!fields.has(label)) {
        fields.set(label, { raw: value, norm: normValue });
      } else if (fields.get(label).norm !== normValue) {
        hasFieldConflict = true;
      }
    });
    const course_code = fields.get("授業コード")?.raw;
    const term = semester(fields.get("開講時期")?.raw);
    const course_name = a.find(".subjectTitle .jp").text().trim();
    if (hasFieldConflict || !codePattern.test(course_code ?? "") || !term || !course_name) {
      failed_rows++;
      return;
    }
    rows.set(key, { course_code, course_name, term, syllabus_id: Number(id), syllabus_faculty: faculty,
      instructor: a.find("h4 .jp").text().replace(/\s+/g, " ").trim() || "シラバスに記載なし" });
  });
  if (total > 0 && !rows.size) {
    return { parse_error: "No usable rows in a non-empty syllabus search.", total, failed_rows, retry: true };
  }
  const truncated = total > links.length;
  return { rows: [...rows.values()], total, truncated, failed_rows, retry: !rows.size || truncated || failed_rows > 0 };
}

/** @param {{ year: number, code?: string, query?: string, faculty?: string, cacheDir?: string }} options */
export async function catalogSearch({ year, code, query, faculty, cacheDir, env, runtimeConfig }) {
  if (!code && unsafeCatalogQuery(query)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Search titles must not contain URLs or credentials.");
  }
  const params = new URLSearchParams({ nendo: String(year), t_mode: "sp", search: "show", keyword: "key",
    ...(code ? { kodo_2: code } : { kamokumei: query, search_kamokumei: "search_partial-match" }) });
  if (faculty !== undefined) params.set("gakubu", faculty);
  const url = `https://syllabus.hosei.ac.jp/web/web_search_show.php?${params}`;
  const digest = createHash("sha256").update(url).digest("hex");
  return cached(cacheDir, "search-v3-" + digest, digest, async () => parseCatalog(await fetchHtml(url), year), { env, runtimeConfig });
}

export function catalogWarning(result) {
  if (!result.failed_rows || result.parse_error) return null;
  return { code: "SYLLABUS_PARTIAL", failed_rows: result.failed_rows, total: result.total };
}

/** @param {{query?: string, faculty?: string, year?: number, term?: string, cacheDir?: string}} options */
export async function searchSyllabus({ query, faculty, year, term, cacheDir, env, runtimeConfig } = {}) {
  if (typeof query !== "string" || !query.trim() || query.length > 100) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "query must be a non-empty class title fragment (up to 100 characters).");
  }
  if (faculty !== undefined && !SYLLABUS_FACULTIES.includes(faculty)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Use an exact faculty name from the search_syllabus faculty enum.");
  }
  const period = validatePeriod({ year, term });
  const result = await catalogSearch({ year: period.year, query: query.trim(), faculty, cacheDir, env, runtimeConfig });
  if (result.error || result.parse_error) {
    throw new UniversityFetchError("SYLLABUS_UNAVAILABLE", result.error ?? result.parse_error,
      { total: result.total, failed_rows: result.failed_rows });
  }
  const warning = catalogWarning(result);
  const candidates = result.rows.filter(row => !term || row.term === term || row.term === "full_year")
    .map(({ syllabus_faculty, ...row }) => ({
      ...row, faculty_code: syllabus_faculty,
      faculty: Object.hasOwn(FACULTY_BY_CODE, syllabus_faculty) ? FACULTY_BY_CODE[syllabus_faculty] : null,
      source_url: syllabusUrl(period.year, { ...row, syllabus_faculty }),
      detail_args: { course: row.course_code, year: period.year, faculty_code: syllabus_faculty,
        term: row.term === "full_year" ? period.term : row.term, syllabus_id: row.syllabus_id },
    }))
    .filter(row => faculty === undefined || row.faculty === faculty);
  return { ok: true, year: period.year, term: term ?? null, candidates,
    total: result.total, truncated: result.truncated, failed_rows: result.failed_rows,
    warnings: warning ? [warning] : [], cache: result.cache };
}
