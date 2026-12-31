import { performance } from "node:perf_hooks";
import { DedicatedBrowser } from "../browser/context.mjs";
import { loadCourseFolderConfig, matchesCourseCode } from "../core/config.mjs";
import { resolveSnapshotDir, assertSnapshotDirAllowed, commitCourseSnapshot, courseSnapshotPath, readCourseSnapshot } from "../core/course-snapshots.mjs";
import { isAlreadyFetched, loadLedger } from "../core/ledger.mjs";
import { buildNextSteps } from "../core/next-steps.mjs";
import { loadRuntimeConfig } from "../core/runtime-config.mjs";
import { CourseNotFoundError, hasIncompleteListing, SOURCES, UniversityFetchError } from "../core/schema.mjs";
import { normalizeSearchText } from "../core/text.mjs";
import { redactText } from "../core/redact.mjs";
import { prepareSources, vpnWarning, withMoodleVpnFallback } from "../core/vpn.mjs";
import { listMoodleCourses, listMoodleItems } from "../sources/moodle.mjs";
import { listSiteCourses, listSiteItems } from "../sources/site.mjs";
import { enterWebClassViaHoppii, extractCoursesFromTimetable, listWebClassItemsWithPage } from "../sources/webclass.mjs";

const COURSE_UPDATE_KINDS = Object.freeze([
  "added",
  "renamed",
  "became_available",
  "became_unavailable",
  "removed",
]);

function validateBooleanOption(value, name) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Parameter "${name}" must be a boolean.`);
  }
  return value;
}

function validateKinds(kinds) {
  if (kinds === undefined) return undefined;
  if (!Array.isArray(kinds) || kinds.length === 0) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Parameter "kinds" must be a non-empty array of allowed kinds: ${COURSE_UPDATE_KINDS.join(", ")}.`
    );
  }
  const normalized = new Set();
  for (const raw of kinds) {
    if (typeof raw !== "string") {
      throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "kinds" must contain string values.');
    }
    const value = raw.trim().toLowerCase();
    if (!COURSE_UPDATE_KINDS.includes(value)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Unknown kind "${raw}" in parameter "kinds". Allowed kinds: ${COURSE_UPDATE_KINDS.join(", ")}.`
      );
    }
    normalized.add(value);
  }
  return normalized;
}

function compareItems(prior, current, context, ledger) {
  if (!prior) return [];
  const candidates = [];
  const previous = prior.items;
  function add(kind, item_id, before, after) {
    candidates.push({
      ...context, kind, item_id,
      title: (after ?? before).title,
      ...(kind === "renamed" ? { previous_title: before.title } : {}),
      first_seen_at: (after ?? before).first_seen_at,
      previous_seen_at: before ? prior.checked_at : null,
      previous_available: before?.available ?? null,
      available: after?.available ?? null,
      already_fetched: ledger.warning ? null : isAlreadyFetched(ledger, item_id),
    });
  }

  for (const [id, item] of Object.entries(current.items)) {
    const old = Object.hasOwn(previous, id) ? previous[id] : null;
    if (!old) {
      add("added", id, null, item);
      continue;
    }
    if (old.title !== item.title) add("renamed", id, old, item);
    if (old.available !== null && item.available !== null && old.available !== item.available) {
      add(item.available ? "became_available" : "became_unavailable", id, old, item);
    }
  }
  for (const [id, item] of Object.entries(previous)) {
    if (!Object.hasOwn(current.items, id)) add("removed", id, item, null);
  }
  return candidates;
}

async function updateCourse({ list, entry, context, ledger, snapshotDir, warnings, now, env, runtimeConfig, pythonBin, noCommit = false }) {
  const file = courseSnapshotPath(snapshotDir, entry);
  for (let attempt = 0; attempt < 3; attempt++) {
    const prior = await readCourseSnapshot(file);
    const listed = await list(entry, ledger);
    warnings.push(...listed.warnings.map(warning => ({ ...context, ...warning })));
    if (hasIncompleteListing(listed.warnings)) {
      throw new UniversityFetchError("LISTING_INCOMPLETE", "Course listing was incomplete.");
    }

    const checked_at = now().toISOString();
    const items = Object.create(null);
    for (const { item_id, title, url, kind_hint } of listed.items) {
      if (!item_id || typeof title !== "string" || Object.hasOwn(items, item_id)) {
        throw new UniversityFetchError("LISTING_INCOMPLETE", "Course listing contained a missing or duplicate item identifier or an invalid title.");
      }
      items[item_id] = {
        title: redactText(title),
        available: kind_hint === "label" ? null : Boolean(url),
        first_seen_at: prior && Object.hasOwn(prior.items, item_id) ? prior.items[item_id].first_seen_at : checked_at,
      };
    }
    const current = { version: 1, revision: (prior?.revision ?? 0) + 1, ...context, checked_at, items };
    if (noCommit) {
      return {
        candidates: prior ? compareItems(prior, current, context, ledger) : [],
        coverage: prior
          ? {
              ...context, status: "compared",
              items: listed.items.length, checked_at, previous_checked_at: prior.checked_at,
            }
          : {
              ...context, status: "baseline_missing",
              items: listed.items.length, checked_at, previous_checked_at: null,
            },
      };
    }
    if (await commitCourseSnapshot(file, current, { env, runtimeConfig, pythonBin })) {
      return {
        candidates: compareItems(prior, current, context, ledger),
        coverage: {
          ...context, status: prior ? "compared" : "baseline_created",
          items: listed.items.length, checked_at, previous_checked_at: prior?.checked_at ?? null,
        },
      };
    }
    // Another caller committed during enumeration. A new list is needed for the new revision.
  }
  throw new UniversityFetchError("SNAPSHOT_CONFLICT", "Course snapshot kept changing during enumeration. Retry the course.");
}

function courseReaders(getBrowser, vpnFallback, { courseMapPath, courseSitesPath, env, runtimeConfig } = {}) {
  return {
    webclass: {
      roster: async () => (await getBrowser()).withPage(async page => {
        await enterWebClassViaHoppii(page);
        return extractCoursesFromTimetable(page);
      }),
      list: async (entry, ledger) => (await getBrowser()).withPage(page =>
        listWebClassItemsWithPage(page, entry.course_url, ledger, { fromRoster: entry, courseMapPath, env, runtimeConfig })),
    },
    moodle: {
      roster: async () => vpnFallback(async () => listMoodleCourses(await getBrowser(), { useHttp: true })),
      list: async (entry, ledger) => vpnFallback(async () => listMoodleItems(await getBrowser(), entry.course_code, ledger, { courseMapPath, env, runtimeConfig })),
    },
    site: {
      roster: () => listSiteCourses({ courseSitesPath, env }),
      list: (entry, ledger) => listSiteItems(entry.course_code, ledger, { courseMapPath, courseSitesPath, env, runtimeConfig }),
    },
  };
}

export async function getCourseUpdates({
  source = "all", course, manifestPath, courseMapPath, courseSitesPath, snapshotDir, env, runtimeConfig: runtimeConfigInput, vpnMode: mode, probe, vpnFallback: fallback, profileDir, port, headed = false, pythonBin,
  no_commit, noCommit: noCommitOption, unfetched_only, unfetchedOnly: unfetchedOnlyOption, kinds,
} = {}, {
  readers: suppliedReaders, now = () => new Date(), vpnFallback = fallback ?? withMoodleVpnFallback, mappings,
} = {}) {
  if (source !== "all" && !SOURCES.includes(source)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Source must be webclass, moodle, site, or all.");
  }
  if (course !== undefined && (typeof course !== "string" || !course.trim())) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Course must be a non-empty course code or name.");
  }
  const noCommit = validateBooleanOption(noCommitOption !== undefined ? noCommitOption : no_commit, "no_commit");
  const unfetchedOnly = validateBooleanOption(unfetchedOnlyOption !== undefined ? unfetchedOnlyOption : unfetched_only, "unfetched_only");
  const kindsFilter = validateKinds(kinds);
  const runtimeConfig = runtimeConfigInput ?? loadRuntimeConfig({ env }).data;

  snapshotDir = assertSnapshotDirAllowed(snapshotDir ?? resolveSnapshotDir(env));
  const config = { env, runtimeConfig, mode, probe };
  const sources = await prepareSources(source, SOURCES, config, vpnFallback);
  if (source === "moodle" && (!suppliedReaders || vpnFallback !== withMoodleVpnFallback)) {
    await vpnFallback.preflight?.(config);
  }
  const startedAt = performance.now();
  const query = normalizeSearchText(course);
  const ledger = loadLedger(manifestPath, { env });
  const courseMappings = mappings ?? loadCourseFolderConfig(courseMapPath, config).courses;
  const warnings = ledger.warning ? [ledger.warning] : [];
  const coverage = [];
  const candidates = [];
  let browserPromise;
  const readers = suppliedReaders ?? courseReaders(
    () => browserPromise ??= DedicatedBrowser.launch({ profileDir, port, headed, env, runtimeConfig, pythonBin }),
    run => vpnFallback(run, config),
    { courseMapPath, courseSitesPath, env, runtimeConfig },
  );

  function failed(context, error) {
    if (source === "moodle" && error?.code === "VPN_UNAVAILABLE") throw error;
    const info = { code: error.code || "SOURCE_ERROR", message: error.message, ...vpnWarning(error) };
    warnings.push({ ...context, ...info });
    coverage.push({ ...context, ...vpnWarning(error), status: "failed", error: info });
  }

  const INCOMPLETE_ROSTER_WARNINGS = new Set(["MOODLE_AJAX_COURSE_LIST_FALLBACK"]);

  try {
    for (const src of sources) {
      const { roster, list } = readers[src];
      let courses;
      let rosterIncomplete = false;
      try {
        const result = await roster();
        warnings.push(...result.warnings.map(warning => ({ source: src, ...warning })));
        rosterIncomplete = result.warnings.some(warning => INCOMPLETE_ROSTER_WARNINGS.has(warning.code));
        courses = result.courses.filter(entry => {
          const name = entry.course_name.normalize("NFKC");
          const shortName = name.replace(/\s*\(20\d{2}-(?:春|秋)学期[^)]*\)$|-20\d{2}$/, "");
          return !query || matchesCourseCode(src, entry.course_code, query, courseMappings) ||
            [name, shortName].some(value => normalizeSearchText(value) === query);
        });
        if (courses.length === 0) {
          if (query && source !== "all") {
            if (rosterIncomplete) {
              throw new UniversityFetchError(
                "ROSTER_INCOMPLETE",
                `Course listing for ${src} was incomplete; cannot confirm ${course} does not exist.`,
                { source: src, query: course }
              );
            }
            throw new CourseNotFoundError(src, course);
          }
          coverage.push({
            source: src,
            status: query ? (rosterIncomplete ? "incomplete_no_match" : "no_match") : "no_courses",
            ...(rosterIncomplete ? { roster_incomplete: true } : {}),
          });
        }
      } catch (error) {
        failed({ source: src }, error);
        continue;
      }
      for (const entry of courses) {
        const context = { source: src, course_code: entry.course_code, course_name: redactText(entry.course_name) };
        try {
          const result = await updateCourse({ list, entry: { ...entry, source: src }, context, ledger, snapshotDir, warnings, now, env, runtimeConfig, pythonBin, noCommit });
          candidates.push(...result.candidates);
          coverage.push(rosterIncomplete ? { ...result.coverage, roster_incomplete: true } : result.coverage);
        } catch (error) {
          failed(rosterIncomplete ? { ...context, roster_incomplete: true } : context, error);
        }
      }
    }
  } finally {
    // Browser startup failures were already reported as coverage failures.
    const browser = await browserPromise?.catch(() => null);
    try {
      await browser?.close();
    } catch (error) {
      warnings.push({ code: "BROWSER_CLOSE_ERROR", message: error.message });
    }
  }
  const failedAny = coverage.some(row => row.status === "failed");
  const incompleteRosterAny = coverage.some(row => row.roster_incomplete === true);
  const updatedAny = coverage.some(row => ["baseline_created", "compared", "baseline_missing"].includes(row.status));
  const ok = !failedAny || updatedAny;
  const hasCandidateFilter = unfetchedOnly || kindsFilter !== undefined;
  const totalCandidates = candidates.length;
  const filteredCandidates = hasCandidateFilter
    ? candidates.filter(candidate =>
        (!unfetchedOnly || candidate.already_fetched === false) &&
        (kindsFilter === undefined || kindsFilter.has(candidate.kind)))
    : candidates;
  const fetchItemIds = filteredCandidates
    .filter(candidate =>
      candidate.already_fetched === false &&
      !["removed", "became_unavailable"].includes(candidate.kind) &&
      candidate.available === true)
    .map(candidate => candidate.item_id);
  return {
    ok, partial: ok && ((failedAny && updatedAny) || incompleteRosterAny),
    ...(noCommit ? { committed: false } : {}),
    coverage,
    ...(hasCandidateFilter ? { total_candidates: totalCandidates } : {}),
    candidates: filteredCandidates, warnings,
    timings_ms: { total_ms: Math.round(performance.now() - startedAt) },
    next_steps: buildNextSteps({ command: "get_course_updates", fetchItemIds, runtimeConfig, env }),
  };
}
