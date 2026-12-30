import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { normalizeProfileDir } from "../browser/context.mjs";
import { CONFIG_TIER, resolveCacheDir, resolveConfigDir } from "../core/runtime-config.mjs";
import path from "node:path";
import { load } from "cheerio";
import { courseIdentityEvidence, dateMentions } from "../core/dates.mjs";
import { codeKey, loadCourseFolderConfig, normalizeCourseLabel, taskCourseCode, readOptionalConfig, selectConfigPath, selectConfigPathWithTier } from "../core/config.mjs";
import { UniversityFetchError } from "../core/schema.mjs";
import { normalizeScheduleSlots, parseScheduleSlotsFromName } from "../sources/webclass.mjs";
import {
  cached, catalogSearch, catalogWarning, codePattern, facultyCodePattern, fetchHtml,
  matchesTerm, catalogIdentityConflict, syllabusFaculty, syllabusUrl, validatePeriod,
} from "./syllabus-catalog.mjs";
export { searchSyllabus, syllabusUrl } from "./syllabus-catalog.mjs";

export const REPO_TIMETABLE_PATH = fileURLToPath(new URL("../../config/timetable.json", import.meta.url));

export function resolveTimetablePath({ timetablePath, env = process.env,
  userPath = path.join(resolveConfigDir(env), "timetable.json"), repoPath = REPO_TIMETABLE_PATH } = {}) {
  return selectConfigPath(timetablePath, env.UNIVERSITY_FETCH_TIMETABLE_PATH, userPath, repoPath, env);
}

function validTimetable({ classes = [], overrides = [], calendar }) {
  const record = value => value && typeof value === "object" && !Array.isArray(value);
  const records = rows => Array.isArray(rows) && rows.every(record);
  if (!records(classes) || !records(overrides)) return false;
  const validCode = row => typeof row.course_code === "string" && codePattern.test(row.course_code);
  if (!overrides.every(validCode) || !classes.every(row => validCode(row) &&
      (row.syllabus_faculty === undefined || (typeof row.syllabus_faculty === "string" && facultyCodePattern.test(row.syllabus_faculty))) &&
      (row.syllabus_id === undefined || (Number.isSafeInteger(row.syllabus_id) && row.syllabus_id > 0)))) return false;
  if (calendar == null) return true;
  return record(calendar) &&
    ["periods", "no_classes", "makeup_days", "classes_on_holidays"].every(key =>
      calendar[key] == null || Array.isArray(calendar[key])) &&
    (calendar.periods ?? []).every(period => Array.isArray(period) && period.length === 2) &&
    records(calendar.makeup_classes ?? []);
}

export function loadOptionalCourseMappings(courseMapPath, options) {
  try {
    return loadCourseFolderConfig(courseMapPath, options).courses;
  } catch (error) {
    if (!courseMapPath && error?.code === "COURSE_MAP_NOT_FOUND") return [];
    throw error;
  }
}

export function readTimetableConfigSync(options = {}) {
  const { timetablePath, env = process.env,
    userPath = path.join(resolveConfigDir(env), "timetable.json"), repoPath = REPO_TIMETABLE_PATH } = options;
  const { path: selectedPath, tier } = selectConfigPathWithTier(
    timetablePath, env.UNIVERSITY_FETCH_TIMETABLE_PATH, userPath, repoPath, env
  );
  const data = readOptionalConfig(selectedPath, "TIMETABLE", { classes: [], overrides: [] }, validTimetable);
  Object.defineProperty(data, CONFIG_TIER, { value: tier, enumerable: false });
  return data;
}

export async function readTimetableConfig(options = {}) {
  return readTimetableConfigSync(options);
}

export function parseSyllabus(html, { year, code, term = "fall" }) {
  const $ = load(html);
  const allFields = new Map();
  for (const row of $("tr").toArray()) {
    const cells = $(row).children("td");
    const label = cells.first().children(".jp").text().trim();
    if (!label) continue;
    const value = cells.eq(1).text().replace(/\s+/g, " ").trim();
    if (!allFields.has(label)) allFields.set(label, []);
    allFields.get(label).push(value);
  }
  for (const label of ["年度", "授業コード", "開講時期", "教室名称"]) {
    const distinct = new Set(allFields.get(label) ?? []);
    if (distinct.size > 1) {
      throw new Error(`Conflicting duplicate values found for syllabus field: ${label}`);
    }
  }
  const fields = new Map([...allFields.entries()].map(([label, values]) => [label, values[values.length - 1]]));
  if (fields.get("年度") !== String(year) || fields.get("授業コード") !== code ||
      !fields.has("教室名称") || !matchesTerm(fields.get("開講時期"), term)) {
    throw new Error("Expected year, course code, term or classroom field was not found.");
  }
  const classroom = fields.get("教室名称") ?? "";
  const room = /確認|別途|未定|その他|オンライン|^[-ー—–]+$/i.test(classroom) ? null : classroom || null;

  // Collect explicitly scheduled session dates only from the lecture-plan table.
  const schedule = $("table").filter((_, table) => $(table).find("th").toArray()
    .some(th => /授業計画|各回|内容|テーマ/.test($(th).text()))).toArray();
  const dates = [...new Set(schedule.flatMap(table => $(table).find("tr").toArray().flatMap(row =>
    dateMentions($(row).children("td").first().text()).filter(d => d.due_at).map(d => d.due_at.slice(0, 10))
  )))].sort();
  return { room, classroom, dates, info: parseDetails($, fields) };
}

export async function readSyllabus(url, entry, year, cacheDir, term = "fall") {
  const key = `v5-${year}-${term}-${entry.course_code}-${entry.syllabus_id}-${syllabusFaculty(entry)}`;
  const value = await cached(cacheDir, key, url, async () => {
    const parsed = parseSyllabus(await fetchHtml(url), { year, code: entry.course_code, term });
    return { ...parsed, fetched_at: new Date().toISOString(), retry: !parsed.info };
  });
  return { room: null, dates: [], ...value };
}

const NOT_STATED = "シラバスに記載なし";

// Keep complete sections in source order, including repeated headings and
// qualifications in subsequent paragraphs. Interpret exam rules at the caller.
function syllabusText($) {
  const blocks = [];
  $("tr, h3.subjectSubTitle, .subjectDetail").each((_, el) => {
    const node = $(el);
    if (node.parents(".subjectDetail").length) return;
    if (node.is("tr") && !node.children("td").first().children(".jp").length) return;
    const content = node.clone();
    content.find("br").replaceWith("\n");
    content.find("p, h4, li, tr").append("\n");
    content.find("td, th").append("\t");
    const text = content.text().trim().replace(/[ \t]*\n[ \t]*/g, "\n");
    if (text) blocks.push(text);
  });
  return blocks.join("\n\n");
}

function parseDetails($, fields) {
  const course_name = $(".subjectTitle > .jp").first().text().trim();
  const instructor = $(".subjectTitle + h3 > .jp").first().text().trim();
  const headings = $("h3.subjectSubTitle");
  // The room table alone is sufficient for get_timetable, but not a published syllabus.
  if (!course_name || !headings.length) return null;

  const syllabus_text = syllabusText($);
  $(".subjectDetail br").replaceWith("\n");
  $(".subjectDetail p, .subjectDetail h4").append("\n");
  const sections = new Map();
  const lesson_plan = [];
  headings.each((_, heading) => {
    const label = $(heading).children(".jp").text().trim();
    const detail = $(heading).next(".subjectDetail");
    if (!label || !detail.length) return;
    const text = detail.text().trim().replace(/\s*\n\s*/g, "\n");
    if (text) sections.set(label, text);
    if (label !== "授業計画") return;
    detail.find("h4").each((_, el) => {
      const title = $(el).text().trim();
      const match = title.match(/^(.+?)\[(.*?)\][：:]\s*(.*)$/s);
      lesson_plan.push({
        session: match?.[1].trim() ?? null, format: match?.[2] ?? null,
        theme: match?.[3] ?? title, description: $(el).next("p").text().trim(),
      });
    });
  });
  const grading = sections.get("成績評価の方法と基準");
  if (!grading && !lesson_plan.length) return null;
  // Preserve qualifiers and grouped marks. Never divide a combined exam percentage.
  const percentages = grading?.match(/[～〜~約]?[0-9０-９]+(?:[.．][0-9０-９]+)?\s*[%％]/g) ?? [];
  const notes = [];
  const conditions = fields.get("備考（履修条件等）");
  if (conditions) notes.push({ section: "備考（履修条件等）", text: conditions });
  for (const [section, text] of sections) {
    if (/その他の重要事項|注意事項|学生が準備すべき機器他|生成AI/i.test(section.normalize("NFKC")) ||
        /生成\s*(?:系)?AI|ChatGPT|失格|評価対象外|評価の対象外|受験資格|欠格|不正行為|欠席|剽窃/i.test(text.normalize("NFKC"))) {
      notes.push({ section, text });
    }
  }
  return {
    course_name, instructor: instructor || NOT_STATED,
    grading: { text: grading ?? NOT_STATED, percentages },
    lesson_plan, textbooks: sections.get("テキスト（教科書）") ?? NOT_STATED,
    references: sections.get("参考書") ?? NOT_STATED, notes,
    syllabus_text,
  };
}

function selectCourses(classes, course, mappings) {
  const query = normalizeCourseLabel(course);
  if (!query || query === "all") return classes;
  const codes = new Set();
  const names = new Set();
  for (const mapping of mappings) {
    const aliases = [mapping.folder, ...(mapping.names ?? [])].map(normalizeCourseLabel);
    const keys = mapping.keys ?? [];
    if (!aliases.includes(query) && !keys.some(key =>
      [key, key.split(":")[1]].some(value => normalizeCourseLabel(value) === query))) continue;

    // Prefer the mapped code, including canonical_code overrides. Moodle-only
    // courses have only a name in common with the timetable.
    const [source, code] = (keys[0] ?? "").split(":");
    const canonical = taskCourseCode(source, code, mappings);
    if (canonical && !canonical.startsWith("moodle:")) codes.add(canonical);
    else for (const alias of aliases) names.add(alias);
  }
  const matches = classes.filter(entry =>
    normalizeCourseLabel(entry.course_code) === query || codes.has(entry.course_code) ||
    normalizeCourseLabel(entry.course_name) === query || names.has(normalizeCourseLabel(entry.course_name)));
  if (matches.length > 1) throw new UniversityFetchError("AMBIGUOUS_COURSE", "Multiple matches. Use a course code.");
  return matches;
}

// Cache only the enrollment fields, never a live course URL or a login error.
export async function readWebClassRoster({ year, term, cacheDir, listCourses, env, runtimeConfig, profileDir, port, headed = false, pythonBin }) {
  cacheDir = resolveCacheDir("syllabus", { cacheDir, env, runtimeConfig });
  const scope = createHash("sha256").update(normalizeProfileDir(profileDir, env, runtimeConfig)).digest("hex");
  return cached(cacheDir, `webclass-v4-${year}-${term}-${scope}`, "webclass", async () => {
    if (typeof listCourses !== "function") {
      return { warning: "WEBCLASS_UNAVAILABLE", retry: true };
    }
    let result;
    try {
      result = await listCourses({ source: "webclass", headed, profileDir, port, env, runtimeConfig, ...(pythonBin !== undefined ? { pythonBin } : {}) });
    } catch (error) {
      const known = ["SESSION_REQUIRED", "AUTH_CIRCUIT_OPEN", "BROWSER_CONNECTION_ERROR", "SAFETY_VIOLATION"];
      return { warning: known.includes(error?.code) ? error.code : "WEBCLASS_UNAVAILABLE", retry: true };
    }
    const rawCourses = Array.isArray(result?.courses) ? result.courses : [];
    // Messages can contain live links. Keep only the roster parser's known codes.
    const codes = new Set();
    let excluded_count = 0;
    for (const warning of result?.warnings ?? []) {
      const code = warning?.code;
      if (code === "WEBCLASS_COURSE_URL_EMPTY") excluded_count++; // dropped before rawCourses
      codes.add(["WEBCLASS_COURSE_CODE_MISSING", "WEBCLASS_COURSE_URL_EMPTY"].includes(code)
        ? code : "WEBCLASS_ROSTER_WARNING");
    }
    const verified = rawCourses.filter(course => {
      const { years, terms, codes: courseCodes } = courseIdentityEvidence(course);
      if (years.size === 1 && !years.has(year)) return false;
      if (terms.size === 1 && !terms.has(term) && !terms.has("full_year")) return false;
      if (years.size !== 1 || terms.size !== 1 || courseCodes.size !== 1 || !codePattern.test(course.course_code)) {
        excluded_count++;
        codes.add("WEBCLASS_COURSE_UNVERIFIED");
        return false;
      }
      return true;
    });
    const partial = codes.size > 0;
    const coverage = { partial, excluded_count, warning_codes: [...codes] };
    const timetableParsed = verified.some(course => Array.isArray(course.schedule_slots));
    /** @type {Array<{course_code: string, course_name: string, slots: Array<{weekday: number, period: number}>}>} */
    const entries = [];
    let hasNameSlots = false;
    for (const course of verified) {
      let slots;
      if (timetableParsed) {
        slots = normalizeScheduleSlots(course.schedule_slots);
      } else {
        slots = parseScheduleSlotsFromName(course.course_name);
        if (slots.length) hasNameSlots = true;
      }
      entries.push({ course_code: course.course_code, course_name: course.course_name, slots });
    }
    if (!entries.length) return { warning: "NO_VERIFIED_ENROLLMENTS", coverage, retry: true };
    const slots_source = timetableParsed ? "table" : hasNameSlots ? "name" : "none";
    return { entries, coverage, timetable_parsed: timetableParsed, slots_source, retry: partial || slots_source === "none" };
  });
}

export function rosterWarnings(roster) {
  return roster.coverage?.partial ? [{ code: "WEBCLASS_ROSTER_PARTIAL", ...roster.coverage }] : [];
}

function mappingMatchesConfigured(mapping, entry) {
  const aliases = [mapping.folder, ...(mapping.names ?? [])].map(normalizeCourseLabel);
  const code = normalizeCourseLabel(entry.course_code);
  const name = normalizeCourseLabel(entry.course_name);
  const canonical = normalizeCourseLabel(mapping.canonical_code).replace(/^webclass:/, "");
  if (canonical && canonical === code) return true;
  if ((mapping.keys ?? []).some(key => [key, key.split(":")[1]].some(value => normalizeCourseLabel(value) === code))) {
    return true;
  }
  return aliases.includes(name);
}

export function supplementConfiguredCourses(configured, mappings, seenCodes) {
  const nonWebClassMappings = mappings.filter(
    mapping => mapping.keys?.length && mapping.keys.every(key => !codeKey(key).startsWith("webclass:"))
  );
  return configured.filter(entry => {
    if (seenCodes.has(entry.course_code)) return false;
    if (entry.supplement === true || (entry.source && entry.source !== "webclass")) return true;
    return nonWebClassMappings.some(mapping => mappingMatchesConfigured(mapping, entry));
  });
}

async function enrollments(options, configured, mappings) {
  const roster = await readWebClassRoster(options);
  if (roster.error) throw new UniversityFetchError("WEBCLASS_UNAVAILABLE", roster.error);
  if (!roster.entries) {
    if (!configured.length) {
      throw new UniversityFetchError(roster.warning, "No verified WebClass enrollments for this period.",
        { warnings: rosterWarnings(roster) });
    }
    return { classes: configured, warnings: [{ code: roster.warning, fallback: "timetable" }, ...rosterWarnings(roster)] };
  }

  const classes = new Map();
  for (const entry of roster.entries) {
    const code = taskCourseCode("webclass", entry.course_code, mappings);
    const fallback = configured.find(c => c.course_code === code);
    classes.set(code, { ...fallback, course_code: code, course_name: entry.course_name, enrollment_source: "webclass" });
  }
  // Retain Moodle-only registrations, without resurrecting
  // dropped WebClass courses from a static timetable.
  for (const entry of supplementConfiguredCourses(configured, mappings, new Set(classes.keys()))) {
    if (!classes.has(entry.course_code)) classes.set(entry.course_code, entry);
  }
  return { classes: [...classes.values()], warnings: rosterWarnings(roster) };
}

async function resolveSyllabus(entry, { year, term, cacheDir, syllabus_id, faculty_code, timetableConfig, facultyCode, env, runtimeConfig }, warnings) {
  const facultyOpts = { timetableConfig, facultyCode, env, runtimeConfig };
  const entryFaculty = syllabusFaculty(entry, facultyOpts);
  const { course_code } = entry;
  const result = await catalogSearch({ year, code: course_code, cacheDir });
  const warning = catalogWarning(result);
  if (warning) warnings.push({ ...warning, course_code });
  const matches = result.rows?.filter(row => row.course_code === course_code &&
    (row.term === term || row.term === "full_year") && (!syllabus_id || row.syllabus_id === syllabus_id) &&
    (!faculty_code || row.syllabus_faculty === faculty_code));
  const base = { course_code, course_name: entry.course_name, source_url: null,
    enrollment_source: entry.enrollment_source ?? "timetable", resolution: "catalog" };
  if (result.parse_error) {
    return { ...base, error: { code: "SYLLABUS_UNAVAILABLE", message: result.parse_error,
      total: result.total, failed_rows: result.failed_rows } };
  }
  if (matches?.length > 1 || (result.truncated && !syllabus_id)) {
    return { ...base, error: { code: "AMBIGUOUS_COURSE", failed_rows: result.failed_rows,
      message: "Use a specific search_syllabus candidate." } };
  }
  if (result.failed_rows && !syllabus_id) {
    return { ...base, error: { code: "SYLLABUS_UNAVAILABLE", failed_rows: result.failed_rows,
      message: "Incomplete catalog results. Cannot verify a unique class." } };
  }
  let resolved = matches?.[0];
  if (resolved && catalogIdentityConflict(entry, resolved, facultyOpts)) {
    if (!syllabus_id) {
      return { ...base, error: { code: "AMBIGUOUS_COURSE",
        message: "Catalog ID or faculty conflicts with the timetable. Select an exact search_syllabus candidate." } };
    }
    // An explicit catalog selection can refer to a different, non-enrolled class.
    base.enrollment_source = "code";
    base.course_name = resolved.course_name;
  }
  // Only fall back on a search outage. An authoritative empty result or
  // conflicting semester must never silently select a configured class.
  if (result.error && entry.syllabus_id && entryFaculty && !syllabus_id) {
    resolved = { ...entry, syllabus_faculty: entryFaculty };
    base.resolution = "timetable_fallback";
  }
  if (!resolved) {
    return { ...base, error: result.error ? { code: "SYLLABUS_UNAVAILABLE", message: result.error } :
      { code: "SYLLABUS_UNMAPPED", message: "No verified syllabus ID for this course code and semester." } };
  }
  const source_url = syllabusUrl(year, resolved);
  const identity = { ...base, source_url, syllabus_id: resolved.syllabus_id, faculty_code: syllabusFaculty(resolved) };
  const { info, fetched_at, cache, error } = await readSyllabus(source_url, resolved, year, cacheDir, term);
  if (!info) {
    return { ...identity, cache, error: { code: "SYLLABUS_UNAVAILABLE", message: error ?? "Syllabus details not found." } };
  }
  return { ...identity, ...info, fetched_at, cache };
}

/**
 * @param {{ course?: string, year?: number, term?: string, syllabus_id?: number, faculty_code?: string,
 *   cacheDir?: string, courseMapPath?: string, timetablePath?: string, facultyCode?: string, listCourses?: Function }} args
 */
export async function getSyllabusInfo(args = {}) {
  const { course, courseMapPath, listCourses, syllabus_id, faculty_code, env, runtimeConfig, profileDir, port, headed, pythonBin } = args;
  const cacheDir = resolveCacheDir("syllabus", args);
  const { year, term } = validatePeriod(args);
  if (course !== undefined && (typeof course !== "string" || course.normalize("NFKC").includes("://"))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Expected a course code, name or all.");
  }
  const { years, terms, codes } = courseIdentityEvidence({ course_name: course });
  const suffixes = course?.normalize("NFKC").match(/\(\d{4}-[^)]*\)/g) ?? [];
  if (years.size > 1 || (years.size && !years.has(year)) || terms.size > 1 ||
      (terms.size && !terms.has(term) && !terms.has("full_year")) || codes.size > 1 ||
      suffixes.some(label => Number(label.slice(1, 5)) !== year || courseIdentityEvidence({ course_name: label }).terms.size !== 1)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Conflicting or unverifiable course label.");
  }
  const query = normalizeCourseLabel(course);
  if ((course !== undefined && !query) || (query === "all" && codes.size)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Expected a course code, name or all.");
  }
  const code = query.replace(/^webclass:/, "").toUpperCase();
  const byCode = codePattern.test(code);
  if (syllabus_id !== undefined && (!byCode || !Number.isSafeInteger(syllabus_id) || syllabus_id < 1)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "syllabus_id requires an exact course code and a positive integer ID.");
  }
  if (faculty_code !== undefined && (!syllabus_id || typeof faculty_code !== "string" || !facultyCodePattern.test(faculty_code))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "faculty_code requires a valid catalog code and syllabus_id.");
  }
  const config = await readTimetableConfig({ timetablePath: args.timetablePath, env });
  const samePeriod = config.year === year && config.term === term;
  const configured = samePeriod ? (config.classes ?? []) : [];
  // Aliases are semester-specific. Explicit catalog selections always use the raw code.
  // Always load/validate an explicitly provided courseMapPath even when !samePeriod.
  const loadedMappings = (samePeriod || courseMapPath)
    ? loadOptionalCourseMappings(courseMapPath, { env, runtimeConfig })
    : [];
  const mappings = samePeriod ? loadedMappings : [];
  const options = { env, runtimeConfig, profileDir, port, headed, pythonBin, year, term, cacheDir, listCourses, syllabus_id, faculty_code, timetableConfig: config, facultyCode: args.facultyCode };
  let selected;
  let warnings = [];
  if (byCode) {
    const canonical = syllabus_id ? code : taskCourseCode("webclass", code, mappings);
    const mapped = configured.find(entry => entry.course_code === canonical);
    selected = [mapped ?? { course_code: canonical, course_name: null, enrollment_source: "code" }];
  } else {
    const roster = await enrollments(options, configured, mappings);
    warnings = roster.warnings;
    selected = selectCourses(roster.classes, course, mappings);
    if (!selected.length) throw new UniversityFetchError("COURSE_NOT_FOUND", "No matching enrolled course.");
  }
  for (const embedded of codes) {
    const expected = syllabus_id ? embedded : taskCourseCode("webclass", embedded, mappings);
    if (selected.length !== 1 || selected[0].course_code !== expected) {
      throw new UniversityFetchError("INVALID_ARGUMENT", "Embedded code conflicts with the selected course.");
    }
  }
  /** @type {Array<Awaited<ReturnType<typeof resolveSyllabus>>>} */
  const courses = [];
  // Avoid a burst of requests to the university on a cold full-term query.
  for (const entry of selected) courses.push(await resolveSyllabus(entry, options, warnings));
  return { ok: courses.every(entry => !entry.error), year, term, courses, warnings };
}
