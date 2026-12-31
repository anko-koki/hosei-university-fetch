import { performance } from "node:perf_hooks";
import { addDays, requireDate, tokyoDate } from "../core/dates.mjs";
import { buildNextSteps } from "../core/next-steps.mjs";
import { publicResult, redactText } from "../core/redact.mjs";
import { loadRuntimeConfig, resolveDefaultFacultyCode } from "../core/runtime-config.mjs";
import { SOURCES, UniversityFetchError } from "../core/schema.mjs";
import { vpnWarning } from "../core/vpn.mjs";
import { sanitizeHoppiiValue, sanitizeWarningMessage } from "../sources/hoppii.mjs";
import { getDueItems } from "./due.mjs";
import { listFacultyNews } from "./faculty-news.mjs";
import { NEWS_FACULTIES } from "./faculty-news-faculties.mjs";
import { listHoppiiItems } from "./hoppii.mjs";
import { FACULTY_BY_CODE } from "./syllabus-faculties.mjs";
import { getTimetable, readTimetableConfig } from "./timetable.mjs";

export const BRIEF_SECTIONS = Object.freeze(["timetable", "due", "hoppii", "faculty_news"]);

const ALLOWED_SOURCES = Object.freeze(["all", ...SOURCES]);
const TIMETABLE_PARTIAL_CODES = new Set([
  "WEBCLASS_UNAVAILABLE",
  "WEBCLASS_TIMETABLE_UNPARSED",
  "SYLLABUS_UNAVAILABLE",
  "WEBCLASS_ROSTER_PARTIAL",
  "SYLLABUS_CATALOG_UNAVAILABLE",
  "SYLLABUS_AMBIGUOUS",
  "SESSION_REQUIRED",
  "AUTH_CIRCUIT_OPEN",
  "BROWSER_CONNECTION_ERROR",
  "SAFETY_VIOLATION",
  "SYLLABUS_PARTIAL",
]);
const DUE_PARTIAL_CODES = new Set([
  "MOODLE_AJAX_COURSE_LIST_FALLBACK",
  "WEBCLASS_NOTICES_PARTIAL",
  "LEDGER_READ_ERROR",
  "WEBCLASS_COURSE_URL_EMPTY",
  "WEBCLASS_COURSE_CODE_MISSING",
  "LEDGER_BODY_READ_ERROR",
]);
const FAILURE_DETAIL_ARRAY_KEYS = Object.freeze(["warnings", "coverage", "errors"]);
const FACULTY_NOT_CONFIGURED_WARNING = Object.freeze({
  section: "faculty_news",
  code: "FACULTY_NOT_CONFIGURED",
  message:
    "No default faculty mapped to a supported faculty news site; pass --faculty or configure default_faculty_code.",
});

function invalidArgument(message, details) {
  return new UniversityFetchError("INVALID_ARGUMENT", message, details);
}

function normalizeSectionList(value, name) {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalidArgument(`Parameter "${name}" must be a non-empty array of brief sections.`, {
      allowed: [...BRIEF_SECTIONS],
    });
  }
  const normalized = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw invalidArgument(`Parameter "${name}" must contain section names as strings.`, {
        allowed: [...BRIEF_SECTIONS],
      });
    }
    const section = item.trim().toLowerCase();
    if (!BRIEF_SECTIONS.includes(section)) {
      throw invalidArgument(`Unknown brief section in "${name}": ${JSON.stringify(item)}`, {
        allowed: [...BRIEF_SECTIONS],
      });
    }
    if (!normalized.includes(section)) normalized.push(section);
  }
  return normalized;
}

function readAlias(args, snakeName, camelName) {
  const hasSnake = args[snakeName] !== undefined;
  const hasCamel = args[camelName] !== undefined;
  if (hasSnake && hasCamel && args[snakeName] !== args[camelName]) {
    throw invalidArgument(`Parameters "${snakeName}" and "${camelName}" must agree.`);
  }
  return hasSnake ? args[snakeName] : args[camelName];
}

function readBoolean(args, snakeName, camelName, fallback) {
  const value = camelName === snakeName ? args[snakeName] : readAlias(args, snakeName, camelName);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw invalidArgument(`Parameter "${snakeName}" must be a boolean.`);
  }
  return value;
}

function readInteger(value, name, { fallback, min, max }) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw invalidArgument(`Parameter "${name}" must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function readAliasedInteger(args, snakeName, camelName, options) {
  const value = readAlias(args, snakeName, camelName);
  return readInteger(value, snakeName, options);
}

function readSource(value) {
  if (value === undefined) return "all";
  if (typeof value !== "string" || !ALLOWED_SOURCES.includes(value)) {
    throw invalidArgument(`Invalid source: ${String(value)}`, { allowed: [...ALLOWED_SOURCES] });
  }
  return value;
}

function readFaculty(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !NEWS_FACULTIES.includes(value)) {
    throw invalidArgument("Parameter \"faculty\" must be a supported faculty news site.", {
      allowed: [...NEWS_FACULTIES],
    });
  }
  return value;
}

function sectionFailure(name, err) {
  const details = err?.details && typeof err.details === "object" ? err.details : {};
  const error = {
    code: err?.code || "SOURCE_ERROR",
    message:
      name === "hoppii"
        ? sanitizeWarningMessage(err)
        : redactText(String(err?.message || err)),
    ...vpnWarning(err),
  };
  const extra = {};
  for (const key of FAILURE_DETAIL_ARRAY_KEYS) {
    const value = details[key];
    if (!Array.isArray(value) || value.length === 0) continue;
    const sanitized = name === "hoppii" ? sanitizeHoppiiValue(value) : publicResult(value);
    error[key] = sanitized;
    extra[key] = sanitized;
  }
  return { error, extra };
}

async function resolveFacultyNewsFaculty({
  explicitFaculty,
  facultyCode,
  readTimetableConfigFn,
  timetablePath,
  env,
  runtimeConfig,
}) {
  if (explicitFaculty) return explicitFaculty;
  try {
    let timetableConfig;
    try {
      timetableConfig = await readTimetableConfigFn({ timetablePath, env });
    } catch {
      timetableConfig = undefined;
    }
    const code = resolveDefaultFacultyCode({ facultyCode, timetableConfig, env, runtimeConfig });
    const faculty = code ? FACULTY_BY_CODE[code] : undefined;
    return faculty && NEWS_FACULTIES.includes(faculty) ? faculty : null;
  } catch {
    return null;
  }
}

export async function getBrief(args = {}, deps = {}) {
  const startedAt = performance.now();
  const {
    getTimetable: getTimetableFn = getTimetable,
    getDueItems: getDueItemsFn = getDueItems,
    listHoppiiItems: listHoppiiItemsFn = listHoppiiItems,
    listFacultyNews: listFacultyNewsFn = listFacultyNews,
    readTimetableConfig: readTimetableConfigFn = readTimetableConfig,
    now = () => new Date(),
  } = deps;

  const currentNow = now();
  const currentToday = tokyoDate(currentNow);
  const targetDate = args.date === undefined
    ? currentToday
    : requireDate(args.date, "date");
  const dueReferenceNow =
    args.date === undefined || targetDate === currentToday
      ? currentNow
      : new Date(`${targetDate}T00:00:00+09:00`);
  const days = readInteger(args.days, "days", { fallback: 7, min: 0, max: 366 });
  const include = args.include === undefined ? null : normalizeSectionList(args.include, "include");
  const exclude = args.exclude === undefined ? null : normalizeSectionList(args.exclude, "exclude");
  if (include && exclude) {
    throw invalidArgument('Parameters "include" and "exclude" cannot be used together.');
  }
  let includedSections;
  if (include) {
    includedSections = BRIEF_SECTIONS.filter((section) => include.includes(section));
  } else if (exclude) {
    includedSections = BRIEF_SECTIONS.filter((section) => !exclude.includes(section));
    if (includedSections.length === 0) {
      throw invalidArgument('Parameter "exclude" must leave at least one brief section.');
    }
  } else {
    includedSections = [...BRIEF_SECTIONS];
  }

  const unreadOnly = readBoolean(args, "unread_only", "unreadOnly", true);
  const includeBody = readBoolean(args, "include_body", "includeBody", true);
  const source = readSource(args.source);
  const faculty = readFaculty(args.faculty);
  const newsMaxItems = readAliasedInteger(args, "news_max_items", "newsMaxItems", {
    fallback: 10,
    min: 1,
    max: 100,
  });
  const hoppiiLimit = readAliasedInteger(args, "hoppii_limit", "hoppiiLimit", {
    fallback: 20,
    min: 1,
    max: 100,
  });
  const refresh = readBoolean(args, "refresh", "refresh", false);

  const {
    cacheDir,
    courseMapPath,
    timetablePath,
    manifestPath,
    courseSitesPath,
    profileDir,
    port,
    headed,
    pythonBin,
    env,
    runtimeConfig: runtimeConfigInput,
    vpnMode,
    probe,
    vpnFallback,
    listCourses,
  } = args;
  const runtimeConfig = runtimeConfigInput ?? loadRuntimeConfig({ env }).data;

  const sections = {};
  const errors = [];
  const warnings = [];
  const sectionTimings = {};

  for (const name of BRIEF_SECTIONS) {
    if (!includedSections.includes(name)) {
      sections[name] = { status: "skipped", reason: "excluded" };
      continue;
    }

    const sectionStartedAt = performance.now();
    try {
      if (name === "timetable") {
        const res = (await getTimetableFn({
          date: targetDate,
          cacheDir,
          courseMapPath,
          timetablePath,
          facultyCode: args.facultyCode,
          listCourses,
          env,
          runtimeConfig,
          profileDir,
          port,
          headed,
          pythonBin,
        })) ?? {};
        const resWarnings = Array.isArray(res.warnings) ? res.warnings : [];
        const timetablePartial =
          res.schedule_source === "timetable_fallback" ||
          resWarnings.some((warning) => TIMETABLE_PARTIAL_CODES.has(warning?.code));
        sections.timetable = {
          status: timetablePartial ? "partial" : "ok",
          date: res.date,
          schedule_source: res.schedule_source,
          calendar: res.calendar,
          classes: res.classes ?? [],
          unconfirmed_regular_slots: res.unconfirmed_regular_slots ?? [],
          intensive_unconfirmed: res.intensive_unconfirmed ?? [],
          warnings: resWarnings,
        };
      } else if (name === "due") {
        const from = targetDate;
        const to = addDays(targetDate, days);
        const res = (await getDueItemsFn({
          source,
          from,
          to,
          include_body: includeBody,
          manifestPath,
          courseMapPath,
          courseSitesPath,
          profileDir,
          port,
          headed,
          env,
          runtimeConfig,
          vpnMode,
          probe,
          vpnFallback,
          pythonBin,
        }, { now: dueReferenceNow })) ?? {};
        const byDeadline = res.by_deadline ?? {};
        const counts = {
          overdue: byDeadline.overdue?.length ?? 0,
          today: byDeadline.today?.length ?? 0,
          tomorrow: byDeadline.tomorrow?.length ?? 0,
          within_7_days: byDeadline.within_7_days?.length ?? 0,
          later: byDeadline.later?.length ?? 0,
          candidates: (res.candidates ?? []).length,
        };
        const resCoverage = res.coverage ?? [];
        const resWarnings = Array.isArray(res.warnings) ? res.warnings : [];
        const duePartial =
          resCoverage.some((entry) => entry?.listed === false || entry?.complete === false) ||
          resWarnings.some((warning) => DUE_PARTIAL_CODES.has(warning?.code));
        sections.due = {
          status: duePartial ? "partial" : "ok",
          from: res.from ?? from,
          to: res.to ?? to,
          counts,
          by_deadline: res.by_deadline ?? {
            overdue: [],
            today: [],
            tomorrow: [],
            within_7_days: [],
            later: [],
          },
          candidates: res.candidates ?? [],
          coverage: resCoverage,
          warnings: resWarnings,
        };
      } else if (name === "hoppii") {
        const raw = (await listHoppiiItemsFn({
          source: "all",
          unread_only: unreadOnly,
          limit: hoppiiLimit,
          refresh,
          profileDir,
          port,
          headed,
          cacheDir,
          env,
          runtimeConfig,
          pythonBin,
        })) ?? {};
        const res = sanitizeHoppiiValue(raw);
        const resWarnings = (Array.isArray(res.warnings) ? res.warnings : []).map((warning) => {
          const safe = sanitizeHoppiiValue(warning);
          return warning && typeof warning === "object" && typeof warning.message === "string"
            ? { ...safe, message: sanitizeWarningMessage(warning.message) }
            : safe;
        });
        const resCoverage = Array.isArray(res.coverage) ? sanitizeHoppiiValue(res.coverage) : [];
        const resCounts = sanitizeHoppiiValue(res.counts ?? {});
        const coverageUnread = (sourceName) => {
          const entry = resCoverage.find(
            (row) => row?.source === sourceName && typeof row?.unread_count === "number"
          );
          return entry ? entry.unread_count : undefined;
        };
        const hoppiiUnreadMessages =
          coverageUnread("messages") ?? resCounts?.unread_messages ?? 0;
        const hoppiiUnreadBulletin =
          coverageUnread("bulletin") ?? resCounts?.unread_bulletin ?? 0;
        sections.hoppii = {
          status: resCoverage.some((entry) => entry?.status === "failed" || entry?.status === "partial")
            ? "partial"
            : "ok",
          unread_only: unreadOnly,
          counts: resCounts,
          unread_totals: {
            messages: hoppiiUnreadMessages,
            bulletin: hoppiiUnreadBulletin,
          },
          ...(res.total_count !== undefined
            ? { total_count: sanitizeHoppiiValue(res.total_count) }
            : {}),
          ...(res.truncated !== undefined
            ? { truncated: sanitizeHoppiiValue(res.truncated) }
            : {}),
          items: sanitizeHoppiiValue(Array.isArray(res.items) ? res.items : []),
          coverage: resCoverage,
          warnings: resWarnings,
        };
      } else if (name === "faculty_news") {
        const resolvedFaculty = await resolveFacultyNewsFaculty({
          explicitFaculty: faculty,
          facultyCode: args.facultyCode,
          readTimetableConfigFn,
          timetablePath,
          env,
          runtimeConfig,
        });
        if (!resolvedFaculty) {
          sections.faculty_news = {
            status: "skipped",
            reason: "faculty_not_configured",
            faculty: null,
            items: [],
            warnings: [],
          };
          warnings.push({ ...FACULTY_NOT_CONFIGURED_WARNING });
        } else {
          const res = (await listFacultyNewsFn({
            faculty: resolvedFaculty,
            audience: "all",
            max_items: newsMaxItems,
            refresh,
            cacheDir,
            env,
            runtimeConfig,
          })) ?? {};
          sections.faculty_news = {
            status: res.partial ? "partial" : "ok",
            faculty: res.faculty,
            audience: res.audience,
            count: res.count,
            total: res.total,
            truncated: res.truncated,
            items: res.items ?? [],
            warnings: res.warnings ?? [],
          };
        }
      }
    } catch (err) {
      const { error, extra } = sectionFailure(name, err);
      sections[name] = { status: "failed", error, ...extra };
      errors.push({ section: name, ...error });
      warnings.push({ section: name, ...error });
    } finally {
      sectionTimings[name] = Math.round(performance.now() - sectionStartedAt);
    }
  }

  const sectionValues = Object.values(sections);
  const sectionsOk = sectionValues.filter((section) => section.status === "ok").length;
  const sectionsPartial = sectionValues.filter((section) => section.status === "partial").length;
  const sectionsFailed = sectionValues.filter((section) => section.status === "failed").length;
  const sectionsSkipped = sectionValues.filter((section) => section.status === "skipped").length;

  const hasUsable = includedSections.some((section) =>
    sections[section].status === "ok" || sections[section].status === "partial"
  );
  const facultyNewsNotConfigured =
    includedSections.includes("faculty_news") &&
    sections.faculty_news?.status === "skipped" &&
    sections.faculty_news?.reason === "faculty_not_configured";
  const explicitFacultyMissing =
    (include !== null || exclude !== null) && facultyNewsNotConfigured;
  const allIncludedFailed =
    includedSections.length > 0 &&
    includedSections.every((section) =>
      sections[section].status === "failed" ||
      (explicitFacultyMissing && section === "faculty_news")
    );
  const ok =
    hasUsable ||
    (!allIncludedFailed && includedSections.every((section) => sections[section].status === "skipped"));
  const partial =
    ok &&
    (includedSections.some((section) =>
      sections[section].status === "failed" || sections[section].status === "partial"
    ) || explicitFacultyMissing);

  const summary = {
    classes_today: sections.timetable?.classes?.length ?? 0,
    due_overdue: sections.due?.counts?.overdue ?? 0,
    due_today: sections.due?.counts?.today ?? 0,
    due_tomorrow: sections.due?.counts?.tomorrow ?? 0,
    due_within_7_days: sections.due?.counts?.within_7_days ?? 0,
    due_candidates: sections.due?.counts?.candidates ?? 0,
    hoppii_unread_messages: sections.hoppii?.unread_totals?.messages ?? 0,
    hoppii_unread_bulletin: sections.hoppii?.unread_totals?.bulletin ?? 0,
    faculty_news_count: sections.faculty_news?.items?.length ?? 0,
    sections_ok: sectionsOk,
    sections_partial: sectionsPartial,
    sections_failed: sectionsFailed,
    sections_skipped: sectionsSkipped,
  };

  const nextSteps = buildNextSteps({
    command: "brief",
    runtimeConfig,
    env: env ?? process.env,
  });

  const result = {
    ok,
    partial,
    date: targetDate,
    timezone: "Asia/Tokyo",
    included_sections: includedSections,
    summary,
    sections,
    errors,
    warnings,
    next_steps: nextSteps,
    timings_ms: {
      total_ms: Math.round(performance.now() - startedAt),
      sections: sectionTimings,
    },
  };

  return publicResult(sanitizeHoppiiValue(result));
}
