import { auditedOperation } from "./core/audit.mjs";
import { performance } from "node:perf_hooks";
import {
  DedicatedBrowser,
  DEFAULT_PROFILE_DIR,
  DEFAULT_BROWSER_PORT,
  openManualLoginBrowser,
  stopDedicatedBrowser,
} from "./browser/context.mjs";
import { hasIncompleteListing, KIND_HINTS, LMS_SOURCES, SOURCES, UniversityFetchError } from "./core/schema.mjs";
import { normalizeSearchText } from "./core/text.mjs";
import { DEFAULT_MANIFEST_PATH, loadLedger } from "./core/ledger.mjs";
import {
  saveCredentials,
  deleteCredentials,
  getAuthStatus,
} from "./core/keychain.mjs";
import { listWebClassCourses, listWebClassItems } from "./sources/webclass.mjs";
import { listMoodleCourses, listMoodleItems } from "./sources/moodle.mjs";
import { listSiteCourses, listSiteItems } from "./sources/site.mjs";
import { resolveItems as resolve, fetchItems as fetchResolved } from "./layers/lookup.mjs";
import { getDueItems as due, sweepDueText as sweep } from "./layers/due.mjs";
import { getSyllabusInfo as syllabus, searchSyllabus as searchCatalog } from "./layers/syllabus.mjs";
import { getTimetable as timetable } from "./layers/timetable.mjs";
import { diffTasks as diff } from "./layers/diff-tasks.mjs";
import { getCourseUpdates as courseUpdates } from "./layers/course-updates.mjs";
import { ledgerCheck as checkLedger } from "./layers/ledger-check.mjs";
import { getBrief as briefSummary } from "./layers/brief.mjs";
import { listHoppiiItems as hoppiiList, getHoppiiItem as hoppiiDetail } from "./layers/hoppii.mjs";
import { listFacultyNews as newsList, getFacultyNewsItem as newsItem } from "./layers/faculty-news.mjs";
import { searchOpac as opacSearch, getOpacItem as opacItem } from "./layers/opac.mjs";
import { vpnWarning, prepareSources, withMoodleVpnFallback } from "./core/vpn.mjs";

export { searchMaterials } from "./layers/search-materials.mjs";

export {
  SOURCES,
  DEFAULT_MANIFEST_PATH,
  DEFAULT_PROFILE_DIR,
  DEFAULT_BROWSER_PORT,
  openManualLoginBrowser,
  stopDedicatedBrowser,
  saveCredentials,
  deleteCredentials,
  getAuthStatus,
  withMoodleVpnFallback,
};

export { REPO_TIMETABLE_PATH, resolveTimetablePath, readTimetableConfig } from "./layers/syllabus.mjs";
export { resolveSnapshotDir } from "./core/course-snapshots.mjs";
export { REPO_COURSE_SITES_PATH, resolveCourseSitesPath, loadCourseSitesConfig } from "./sources/site.mjs";
export { BRIEF_SECTIONS } from "./layers/brief.mjs";
export * from "./core/schema.mjs";
export * from "./core/id.mjs";
export * from "./core/ledger.mjs";
export * from "./core/safety.mjs";
export * from "./core/config.mjs";
export * from "./core/runtime-config.mjs";
export * from "./core/next-steps.mjs";
export * from "./core/auth-breaker.mjs";
export * from "./core/session.mjs";
export * from "./core/verify.mjs";
export * from "./core/vpn.mjs";

/**
 * Layer 1: Enumerate courses from either LMS, both LMS sources, or configured sites.
 */
async function enumerateCourses({
  source = "all",
  courseSitesPath,
  profileDir,
  port,
  headed = false,
  env, runtimeConfig, vpnMode, probe, vpnFallback = withMoodleVpnFallback, pythonBin,
} = {}) {
  if (source === "site") return { ok: true, ...listSiteCourses({ courseSitesPath, env }) };

  const targets =
    source === "all" || SOURCES.includes(source) ? await prepareSources(source, LMS_SOURCES, { env, runtimeConfig, mode: vpnMode, probe }, vpnFallback) : null;

  if (!targets) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid source: ${source}`, {
      allowed: [...SOURCES, "all"],
    });
  }

  if (source === "moodle") await vpnFallback.preflight?.({ env, runtimeConfig, mode: vpnMode, probe });
  const browser = await DedicatedBrowser.launch({ profileDir, port, headed, env, runtimeConfig, pythonBin });
  try {
    const courses = [];
    const warnings = [];
    const errors = [];

    for (const src of targets) {
      try {
        const res =
          src === "webclass"
            ? await listWebClassCourses(browser)
            : await vpnFallback(() => listMoodleCourses(browser), { env, runtimeConfig, mode: vpnMode, probe });
        courses.push(...res.courses);
        warnings.push(...res.warnings);
      } catch (err) {
        if (targets.length === 1) {
          throw err;
        }
        errors.push({
          source: src,
          code: err.code || "SOURCE_ERROR",
          message: err.message, ...vpnWarning(err),
        });
        warnings.push({
          code: err.code || "SOURCE_ERROR",
          source: src,
          message: err.message, ...vpnWarning(err),
        });
      }
    }

    if (targets.length > 1 && errors.length === targets.length) {
      throw new UniversityFetchError(
        "ALL_SOURCES_FAILED",
        errors.map((e) => `[${e.source}] ${e.message}`).join(" | "),
        { errors }
      );
    }

    return {
      ok: true,
      partial: errors.length > 0 || warnings.some(w => w.code === "MOODLE_AJAX_COURSE_LIST_FALLBACK"),
      courses,
      safety_audit: browser.guard.audit,
      warnings,
    };
  } finally {
    await browser.close();
  }
}

function validateListBooleanOption(value, name) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Parameter "${name}" must be a boolean.`);
  }
  return value;
}

function validateListKinds(kinds) {
  if (kinds === undefined) return undefined;
  if (!Array.isArray(kinds) || kinds.length === 0) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Parameter "kinds" must be a non-empty array of allowed kinds: ${KIND_HINTS.join(", ")}.`
    );
  }
  const normalized = new Set();
  for (const raw of kinds) {
    if (typeof raw !== "string") {
      throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "kinds" must contain string values.');
    }
    const value = raw.trim().toLowerCase();
    if (!KIND_HINTS.includes(value)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Unknown kind "${raw}" in parameter "kinds". Allowed kinds: ${KIND_HINTS.join(", ")}.`
      );
    }
    normalized.add(value);
  }
  return normalized;
}

function validateListQuery(query) {
  if (query === undefined) return undefined;
  if (typeof query !== "string" || !normalizeSearchText(query)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "query" must be a non-blank string.');
  }
  return normalizeSearchText(query);
}

/**
 * Layer 1: Enumerate all items in a single course.
 */
async function enumerateItems({
  source,
  course,
  manifestPath,
  courseMapPath,
  courseSitesPath,
  profileDir,
  port,
  headed = false,
  env, runtimeConfig, vpnMode, probe, vpnFallback = withMoodleVpnFallback, pythonBin,
  unfetched_only, unfetchedOnly: unfetchedOnlyOption, kinds, query,
} = {}) {
  const tStart = performance.now();
  if (!SOURCES.includes(source)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid source: ${source}`, {
      allowed: [...SOURCES],
    });
  }
  const unfetchedOnly = validateListBooleanOption(
    unfetchedOnlyOption !== undefined ? unfetchedOnlyOption : unfetched_only,
    "unfetched_only"
  );
  const kindsFilter = validateListKinds(kinds);
  const queryKey = validateListQuery(query);
  if (!course || !String(course).trim()) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Missing required parameter: course");
  }
  await prepareSources(source, LMS_SOURCES, { env, runtimeConfig, mode: vpnMode, probe }, vpnFallback);

  const ledger = loadLedger(manifestPath, { env });
  const tb0 = performance.now();
  if (source === "moodle") await vpnFallback.preflight?.({ env, runtimeConfig, mode: vpnMode, probe });
  const browser = source === "site" ? null : await DedicatedBrowser.launch({ profileDir, port, headed, env, runtimeConfig, pythonBin });
  const browserConnectMs = browser ? Math.round(performance.now() - tb0) : 0;
  try {
    const tc0 = performance.now();
    const res = source === "site"
      ? await listSiteItems(course, ledger, { courseMapPath, courseSitesPath, env, runtimeConfig })
      : source === "webclass"
        ? await listWebClassItems(browser, course, ledger, { courseMapPath, env, runtimeConfig })
        : await vpnFallback(() => listMoodleItems(browser, course, ledger, { courseMapPath, env, runtimeConfig }), { env, runtimeConfig, mode: vpnMode, probe });
    const courseLoadMs = Math.round(performance.now() - tc0);

    if (ledger.warning) {
      res.warnings.unshift(ledger.warning);
    }

    const originalItems = res.items;
    const incomplete = hasIncompleteListing(res.warnings);
    const ok = !incomplete || originalItems.length > 0;
    const partial = incomplete && originalItems.length > 0;
    const hasFilter = unfetchedOnly || kindsFilter !== undefined || queryKey !== undefined;
    const totalItems = originalItems.length;
    const unfetchedStatusUnknown = unfetchedOnly && Boolean(ledger.warning);
    const filteredItems = hasFilter
      ? (unfetchedStatusUnknown
          ? []
          : originalItems.filter((item) => {
              if (unfetchedOnly && item.already_fetched !== false) return false;
              if (kindsFilter !== undefined && !kindsFilter.has(String(item.kind_hint ?? "").trim().toLowerCase())) {
                return false;
              }
              if (queryKey !== undefined) {
                const title = normalizeSearchText(item.title);
                const section = normalizeSearchText(item.section);
                if (!title.includes(queryKey) && !section.includes(queryKey)) return false;
              }
              return true;
            }))
      : originalItems;
    return {
      ok,
      partial,
      safety_audit: browser?.guard.audit || res.safety_audit,
      source: res.source,
      course: res.course,
      ...(hasFilter ? { total_items: totalItems } : {}),
      items: filteredItems,
      timings_ms: {
        browser_connect_ms: browserConnectMs,
        course_load_ms: courseLoadMs,
        total_ms: Math.round(performance.now() - tStart),
      },
      warnings: res.warnings,
    };
  } finally {
    await browser?.close();
  }
}


export const listCourses = auditedOperation(enumerateCourses);
export const listItems = auditedOperation(enumerateItems);
export const resolveItems = auditedOperation(resolve);
export const fetchItems = auditedOperation(fetchResolved);

export const getDueItems = auditedOperation(due);
export const sweepDueText = auditedOperation(sweep);
export const getSyllabusInfo = auditedOperation(args => syllabus({ listCourses: enumerateCourses, ...args }));
export const searchSyllabus = auditedOperation(searchCatalog);
export const getTimetable = auditedOperation(args => timetable({ listCourses: enumerateCourses, ...args }));
export const diffTasks = auditedOperation(diff);
export const getCourseUpdates = auditedOperation(courseUpdates);
export const listHoppiiItems = auditedOperation(hoppiiList);
export const getHoppiiItem = auditedOperation(hoppiiDetail);
export {
  HOPPII_SOURCES,
  HOPPII_MESSAGE_FOLDERS,
  HOPPII_MESSAGE_RANGES,
  HOPPII_BULLETIN_SCOPES,
  buildHoppiiItemId,
  parseHoppiiItemId,
} from "./sources/hoppii.mjs";
export const listFacultyNews = auditedOperation(newsList);
export const getFacultyNewsItem = auditedOperation(newsItem);
export const searchOpac = auditedOperation(opacSearch);
export const getOpacItem = auditedOperation(opacItem);
export const ledgerCheck = auditedOperation(checkLedger);
export const getBrief = auditedOperation(args => briefSummary({ listCourses: enumerateCourses, ...args }));
