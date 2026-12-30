import {
  DEFAULT_URLS,
  SessionRequiredError,
  CourseNotFoundError,
  UniversityFetchError,
  buildItem,
} from "../core/schema.mjs";
import {
  normalizeUrl,
  extractMoodleCourseId,
  buildStableItemId,
} from "../core/id.mjs";
import { isAlreadyFetched } from "../core/ledger.mjs";
import { formatSessionRequiredGuidance, loadCredentials } from "../core/keychain.mjs";
import { resolveCredentialBackend } from "../core/runtime-config.mjs";
import {
  assertAuthAllowed,
  beginAuthAttempt,
} from "../core/auth-breaker.mjs";
import { codeKey, loadCourseFolderConfig, matchesCourseCode } from "../core/config.mjs";
import { mapWithConcurrency } from "../core/concurrency.mjs";
import { assertReadOnlyNavigationUrl } from "../core/safety.mjs";

const MOODLE_META_TTL_MS = 5 * 60 * 1000;
const MOODLE_SNAPSHOT_TTL_MS = 60 * 1000;
const moodleSessionErrors = new Set(["servicerequireslogin", "invalidsesskey", "requireloginerror"]);

// Only contexts opened from the same profile and Moodle session may share a cache.
let contextCaches = new WeakMap();
const profileCaches = new Map();

function moodleCache(request) {
  if (!request) return null;
  const current = contextCaches.get(request);
  if (current && !current.invalidated) return current;

  const session = request.moodleSession;
  let cache = { sesskey: null, courseList: null, names: new Map(), snapshots: new Map() };
  // Once a context observes a session change its original cookie identity is stale.
  if (session && !current) {
    const shared = profileCaches.get(session.profile);
    if (shared?.id === session.id) cache = shared.cache;
    else profileCaches.set(session.profile, { id: session.id, cache });
  }
  contextCaches.set(request, cache);
  return cache;
}

export function clearMoodleCaches(request, cache = moodleCache(request)) {
  if (!request) {
    contextCaches = new WeakMap();
    profileCaches.clear();
    return;
  }
  if (!cache) return;
  if (contextCaches.get(request) !== cache) return;
  const profile = request.moodleSession?.profile;
  if (profileCaches.get(profile)?.cache === cache) profileCaches.delete(profile);
  cache.invalidated = true;
}

function invalidSessionStatus(status) {
  return status === 401 || (status >= 300 && status < 400);
}

function rememberSesskey(request, cache, value) {
  if (!value || moodleCache(request) !== cache) return;
  if (cache.sesskey && cache.sesskey.value !== value) {
    clearMoodleCaches(request);
    cache = moodleCache(request);
  }
  cache.sesskey = { value, at: Date.now() };
}

function decodeHtmlEntities(str = "") {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/gi, "'");
}

function extractSesskeyFromHtml(html = "") {
  const m = String(html || "").match(/"sesskey"\s*:\s*"([^"]+)"/);
  return m ? m[1] : "";
}

function extractCourseHeadingFromHtml(html = "") {
  const s = String(html || "");
  const headerMatch = s.match(/class="[^"]*page-header-headings[^"]*"[\s\S]*?<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Match = headerMatch || s.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (!h1Match) return "";
  const stripped = h1Match[1]
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(stripped).replace(/\s+/g, " ").trim();
}

export function resolveMoodleCourseIdFromConfig(courseQuery, { includeNames = true, courseMapPath, env, runtimeConfig } = {}) {
  const raw = codeKey(courseQuery);
  if (!raw) return null;
  let config;
  try {
    config = loadCourseFolderConfig(courseMapPath, { env, runtimeConfig });
  } catch {
    return null;
  }
  const entries = config.courses;
  const exactMatches = [];
  const partialMatches = [];

  const qualifiedMoodleQuery = /^moodle:\d+$/.test(raw);
  for (const entry of entries) {
    const keys = Array.isArray(entry.keys) ? entry.keys : [];
    const moodleKeys = keys.map((k) => codeKey(k)).filter((k) => /^moodle:\d+$/.test(k));
    const selectedMoodleKeys = qualifiedMoodleQuery
      ? moodleKeys.filter((k) => k === raw)
      : moodleKeys;
    if (selectedMoodleKeys.length === 0) continue;
    const candidates = (includeNames ? [entry.folder, ...(Array.isArray(entry.names) ? entry.names : [])] : [])
      .map((n) => codeKey(n))
      .filter(Boolean);

    for (const moodleKey of selectedMoodleKeys) {
      const id = moodleKey.slice("moodle:".length);
      if (matchesCourseCode("moodle", id, raw, entries) || candidates.some((c) => c === raw)) {
        exactMatches.push({ id, entry });
      } else if (candidates.some((c) => c.includes(raw))) {
        partialMatches.push({ id, entry });
      }
    }
  }

  if (exactMatches.length === 1) return exactMatches[0].id;
  if (exactMatches.length === 0 && partialMatches.length === 1) return partialMatches[0].id;
  return null;
}

function resolveKnownMoodleCourseId(courseQuery, cache, { courseMapPath, env, runtimeConfig } = {}) {
  const q = String(courseQuery || "").trim();
  if (!q) return null;
  const normalizedQ = codeKey(q);
  const directId = /^\d+$/.test(normalizedQ) ? normalizedQ : extractMoodleCourseId(q);
  if (directId) return directId;

  const fromConfig = resolveMoodleCourseIdFromConfig(q, { courseMapPath, env, runtimeConfig });
  if (fromConfig) return fromConfig;

  const cachedCourseList = cache?.courseList;
  if (cachedCourseList && Date.now() - cachedCourseList.at <= MOODLE_META_TTL_MS) {
    const matched = matchMoodleCourse(
      cachedCourseList._rawCourses || cachedCourseList.courses,
      q,
      { courseMapPath, env, runtimeConfig }
    );
    if (matched) return matched.course_code;
  }
  return null;
}

/**
 * Parse Moodle's read-only `core_courseformat_get_state` JSON payload into normalized items
 * with identical item_id stability to DOM extraction.
 */
export function parseMoodleCourseState(state, { courseCode, courseName, ledger }) {
  if (!state || !Array.isArray(state.section) || !Array.isArray(state.cm)) {
    return null;
  }

  const cmMap = new Map();
  let malformed = 0;
  for (const cm of state.cm) {
    const id = String(cm?.id ?? "");
    if (!/^[1-9]\d*$/.test(id) || cmMap.has(id)) {
      malformed++;
      continue;
    }
    cmMap.set(id, cm);
  }

  const rawEntries = [];
  const seenCmIds = new Set();

  for (const sec of state.section) {
    const sectionName = String(sec?.title || "").replace(/\s+/g, " ").trim();
    if (!Array.isArray(sec?.cmlist)) {
      malformed++;
      continue;
    }
    for (const rawCmId of sec.cmlist) {
      const cmId = String(rawCmId);
      if (seenCmIds.has(cmId)) continue;
      const cm = cmMap.get(cmId);
      if (!cm) {
        malformed++;
        continue;
      }
      seenCmIds.add(cmId);
      rawEntries.push({
        id: cm.anchor || `module-${cmId}`,
        expectedCmId: cmId,
        section: sectionName,
        modname: String(cm.module || "").trim().toLowerCase(),
        title: String(cm.name || ""),
        href: cm.uservisible === false ? "" : String(cm.url || ""),
        availability: cm.hascmrestrictions ? "制限あり" : "",
        rawText: String(cm.name || "").slice(0, 200),
      });
    }
  }

  for (const [cmId, cm] of cmMap) {
    if (seenCmIds.has(cmId)) continue;
    rawEntries.push({
      id: cm.anchor || `module-${cmId}`,
      expectedCmId: cmId,
      section: "",
      modname: String(cm.module || "").trim().toLowerCase(),
      title: String(cm.name || ""),
      href: cm.uservisible === false ? "" : String(cm.url || ""),
      availability: cm.hascmrestrictions ? "制限あり" : "",
      rawText: String(cm.name || "").slice(0, 200),
    });
  }

  const result = normalizeMoodleRawItems(rawEntries, {
    courseCode,
    courseName,
    ledger,
  });
  if (malformed) result.warnings.push({
    code: "MOODLE_COURSE_STATE_INCOMPLETE", count: malformed,
    message: "Moodle course state contained missing or inconsistent activity references.",
  });
  return result;
}

function verifyListingPage(expectedUrl, actualUrl, courseId) {
  const expected = new URL(expectedUrl);
  const actual = URL.parse(actualUrl);
  const validTarget = expected.pathname === "/course/section.php"
    ? /^[1-9]\d*$/.test(expected.searchParams.get("id"))
    : extractMoodleCourseId(expectedUrl) === String(courseId);
  const matches = validTarget && expected.origin === DEFAULT_URLS.moodleOrigin &&
    actual?.origin === expected.origin && actual.pathname === expected.pathname &&
    ["id", "section", "sectionid"].every(key => expected.searchParams.get(key) === actual.searchParams.get(key) &&
      expected.searchParams.getAll(key).length <= 1 && actual.searchParams.getAll(key).length <= 1);
  if (!matches) {
    throw new UniversityFetchError("MOODLE_COURSE_MISMATCH", "Moodle returned a different course or section.");
  }
}

async function fetchMoodleCourseViewHtml(requestContext, courseId) {
  const courseUrl = `${DEFAULT_URLS.moodleOrigin}/course/view.php?id=${courseId}`;
  assertReadOnlyNavigationUrl(courseUrl);
  const cache = moodleCache(requestContext);
  const resp = await requestContext.get(courseUrl, { timeout: 20000 });
  try {
    const finalUrl = resp.url();
    if (finalUrl.includes("/login/") || finalUrl.includes("idp.hosei.ac.jp")) {
      clearMoodleCaches(requestContext, cache);
      return { ok: false, finalUrl };
    }
    verifyListingPage(courseUrl, finalUrl, courseId);
    if (resp.status() !== 200) {
      if (invalidSessionStatus(resp.status())) clearMoodleCaches(requestContext, cache);
      return { ok: false, status: resp.status(), finalUrl };
    }
    const html = await resp.text();
    if (/<input[^>]+type=["']?password["']?/i.test(html) && !html.includes("/login/logout.php")) {
      clearMoodleCaches(requestContext, cache);
      return { ok: false, finalUrl };
    }
    const sesskey = extractSesskeyFromHtml(html);
    const courseHeading = extractCourseHeadingFromHtml(html);
    rememberSesskey(requestContext, cache, sesskey);
    return { ok: true, html, sesskey, courseHeading, finalUrl };
  } finally {
    await resp.dispose?.();
  }
}

async function fetchMoodleCourseStateViaAjax(requestContext, courseId, sesskey) {
  if (!requestContext || !sesskey) {
    return { ok: false, reason: "missing_sesskey" };
  }
  const ajaxUrl = `${DEFAULT_URLS.moodleOrigin}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=core_courseformat_get_state`;
  assertReadOnlyNavigationUrl(ajaxUrl);
  const cache = moodleCache(requestContext);
  const resp = await requestContext.post(ajaxUrl, {
    data: [
      {
        index: 0,
        methodname: "core_courseformat_get_state",
        args: { courseid: Number(courseId) },
      },
    ],
    headers: { "Content-Type": "application/json" },
    timeout: 20000,
    maxRedirects: 0,
  });
  try {
    if (resp.status() !== 200) {
      if (invalidSessionStatus(resp.status())) clearMoodleCaches(requestContext, cache);
      return { ok: false, reason: `http_${resp.status()}` };
    }
    let json;
    try {
      json = await resp.json();
    } catch {
      return { ok: false, reason: "invalid_json" };
    }
    const first = Array.isArray(json) ? json[0] : null;
    if (!first || first.error) {
      const errCode = first?.exception?.errorcode || "";
      if (moodleSessionErrors.has(errCode)) clearMoodleCaches(requestContext, cache);
      return { ok: false, reason: first?.exception?.message || errCode || "ajax_error" };
    }
    if (typeof first.data !== "string") {
      return { ok: false, reason: "unexpected_data_shape" };
    }
    try {
      return { ok: true, state: JSON.parse(first.data) };
    } catch {
      return { ok: false, reason: "invalid_state_json" };
    }
  } finally {
    await resp.dispose?.();
  }
}

function recordMoodleCourseSnapshot(cache, result) {
  if (!cache || !result?.course?.course_code) return;
  const nowTs = Date.now();
  cache.names.set(String(result.course.course_code), {
    name: result.course.course_name,
    at: nowTs,
  });
  cache.snapshots.set(String(result.course.course_code), {
    course: result.course,
    items: result.items,
    warnings: result.warnings || [],
    at: nowTs,
  });
}

/**
 * Return a recent in-memory Moodle course snapshot (e.g. populated by list_items seconds earlier)
 * so resolve_items can skip re-enumerating the course when explicit item_ids are already present.
 */
export function getRecentMoodleCourseSnapshot(
  courseQuery,
  { maxAgeMs = MOODLE_SNAPSHOT_TTL_MS, ledger = null, requestContext = null, courseMapPath, env, runtimeConfig } = {}
) {
  const cache = moodleCache(requestContext);
  if (!cache) return null;
  const nowTs = Date.now();
  let courseId = resolveKnownMoodleCourseId(courseQuery, cache, { courseMapPath, env, runtimeConfig });
  if (!courseId) {
    const qLower = String(courseQuery || "").normalize("NFKC").trim().toLowerCase();
    for (const [id, snap] of cache.snapshots.entries()) {
      if (nowTs - snap.at > maxAgeMs) continue;
      const nameLower = String(snap.course?.course_name || "").normalize("NFKC").toLowerCase();
      if (nameLower === qLower || nameLower.includes(qLower)) {
        courseId = id;
        break;
      }
    }
  }
  if (!courseId) return null;
  const snap = cache.snapshots.get(String(courseId));
  if (!snap || nowTs - snap.at > maxAgeMs) return null;

  const items = ledger
    ? snap.items.map(({ fetch_status, ...item }) => ({
        ...item,
        ...getMoodleFetchState(ledger, item.item_id, item.url),
      }))
    : snap.items;

  return {
    source: "moodle",
    course: snap.course,
    items,
    warnings: [...snap.warnings],
  };
}

async function tryFastListMoodleItems(requestContext, courseQuery, ledger, { courseMapPath, env, runtimeConfig } = {}) {
  const cache = moodleCache(requestContext);
  if (!cache) return null;
  const courseId = resolveKnownMoodleCourseId(courseQuery, cache, { courseMapPath, env, runtimeConfig });
  if (!courseId) return null;

  const nowTs = Date.now();
  const cachedNameEntry = cache.names.get(String(courseId));
  const hasFreshName = cachedNameEntry && nowTs - cachedNameEntry.at <= MOODLE_META_TTL_MS;
  const cachedSesskey = cache.sesskey;
  const hasFreshSesskey = cachedSesskey?.value && nowTs - cachedSesskey.at <= MOODLE_META_TTL_MS;

  // Ultra-fast path: cached sesskey + cached course name -> 1 single read-only AJAX POST (~150-220ms)
  if (hasFreshSesskey && hasFreshName) {
    const ajaxRes = await fetchMoodleCourseStateViaAjax(
      requestContext,
      courseId,
      cachedSesskey.value
    );
    if (ajaxRes.ok) {
      const parsed = parseMoodleCourseState(ajaxRes.state, {
        courseCode: String(courseId),
        courseName: cachedNameEntry.name,
        ledger,
      });
      if (parsed && parsed.items.length > 0) {
        const result = {
          source: "moodle",
          course: {
            course_code: String(courseId),
            course_name: cachedNameEntry.name,
            course_url: `${DEFAULT_URLS.moodleOrigin}/course/view.php?id=${courseId}`,
          },
          items: parsed.items,
          warnings: parsed.warnings,
        };
        recordMoodleCourseSnapshot(cache, result);
        return result;
      }
    }
  }

  // Cold HTTP path: single GET /course/view.php?id=<id> (~350ms) to obtain sesskey + courseHeading,
  // then 1 single core_courseformat_get_state AJAX POST (~200ms) — avoids full browser rendering & 10+ section GETs.
  const viewRes = await fetchMoodleCourseViewHtml(requestContext, courseId);
  if (!viewRes.ok) return null;
  const refreshedCache = moodleCache(requestContext);

  const effectiveCourseName = viewRes.courseHeading || refreshedCache.names.get(String(courseId))?.name || `course-${courseId}`;
  if (viewRes.sesskey) {
    const ajaxRes = await fetchMoodleCourseStateViaAjax(requestContext, courseId, viewRes.sesskey);
    if (ajaxRes.ok) {
      const parsed = parseMoodleCourseState(ajaxRes.state, {
        courseCode: String(courseId),
        courseName: effectiveCourseName,
        ledger,
      });
      if (parsed && parsed.items.length > 0) {
        const result = {
          source: "moodle",
          course: {
            course_code: String(courseId),
            course_name: effectiveCourseName,
            course_url: `${DEFAULT_URLS.moodleOrigin}/course/view.php?id=${courseId}`,
          },
          items: parsed.items,
          warnings: parsed.warnings,
        };
        recordMoodleCourseSnapshot(refreshedCache, result);
        return result;
      }
    }
  }

  return null;
}

const MOODLE_MODNAME_TO_KIND = Object.freeze({
  resource: "file",
  url: "url",
  assign: "assignment",
  quiz: "quiz",
  forum: "forum",
  folder: "folder",
  page: "content",
  book: "content",
  lesson: "content",
  scorm: "content",
  label: "label",
});

export function mapMoodleModnameToKind(modname = "") {
  const key = String(modname || "").trim().toLowerCase();
  return MOODLE_MODNAME_TO_KIND[key] || "unknown";
}

export async function checkMoodleLoggedIn(page, requestContext = null) {
  const state = await page.evaluate(() => ({
    url: location.href,
    title: document.title || "",
    hasPassword: !!document.querySelector('input[type="password"]'),
    hasLogout: !!document.querySelector('a[href*="/login/logout.php"]'),
    isLoginPath: location.pathname.includes("/login/"),
  }));

  if (state.isLoginPath || state.hasPassword || !state.hasLogout) {
    if (requestContext) clearMoodleCaches(requestContext);
    if (resolveCredentialBackend(page.config) === "none") {
      throw new SessionRequiredError(
        "moodle",
        formatSessionRequiredGuidance("moodle", page.config),
        {
          landed_url: state.url,
          landed_title: state.title,
        }
      );
    }
    assertAuthAllowed("moodle", page.config);
    const creds = loadCredentials("moodle", page.config);
    if (creds) {
      if (!state.isLoginPath) {
        await page.navigate(`${DEFAULT_URLS.moodleOrigin}/login/index.php`, { waitMs: 1200 });
      }
      // The guarded redirect can expose the login URL before its form is rendered.
      const hasForm = await page.waitForCondition(
        () => location.origin === "https://cms.cis.k.hosei.ac.jp" &&
          location.pathname === "/login/index.php" &&
          !!document.querySelector("#username") && !!document.querySelector("#password") &&
          !!document.querySelector("#loginbtn"),
        { timeoutMs: 8000, intervalMs: 100 }
      );
      const finishAttempt = hasForm ? beginAuthAttempt("moodle", page.config) : null;
      let failureReason = "login_outcome_unknown";
      try {
        if (hasForm) {
          await page.submitLoginForm({
            userSelector: "#username",
            passSelector: "#password",
            submitSelector: "#loginbtn",
            username: creds.username,
            password: creds.password,
          });
        }
        const after = await page.evaluate(() => ({
          url: location.href,
          title: document.title || "",
          hasPassword: !!document.querySelector('input[type="password"]'),
          hasLogout: !!document.querySelector('a[href*="/login/logout.php"]'),
          isLoginPath: location.pathname.includes("/login/"),
        }));
        if (!after.isLoginPath && !after.hasPassword && after.hasLogout) {
          failureReason = null;
          if (requestContext) clearMoodleCaches(requestContext);
          return after;
        }
        failureReason = "login_failed";
        throw new SessionRequiredError(
          "moodle",
          "要再ログイン: 認証情報で CIS Moodle 自動ログインに失敗しました。資格情報を確認してください。",
          {
            landed_url: after.url,
            landed_title: after.title,
          }
        );
      } finally {
        finishAttempt?.(failureReason);
      }
    }

    throw new SessionRequiredError(
      "moodle",
      formatSessionRequiredGuidance("moodle", page.config),
      {
        landed_url: state.url,
        landed_title: state.title,
      }
    );
  }
  return state;
}

async function fetchMoodleRoster(request, url, payload) {
  assertReadOnlyNavigationUrl(url);
  const viewCache = moodleCache(request);
  const view = await request.get(url, { timeout: 20000 });
  let sesskey;
  try {
    if (view.url() !== url) {
      clearMoodleCaches(request, viewCache);
      return null;
    }
    if (view.status() !== 200) {
      if (invalidSessionStatus(view.status())) clearMoodleCaches(request, viewCache);
      return null;
    }
    sesskey = extractSesskeyFromHtml(await view.text());
  } finally {
    await view.dispose();
  }
  if (!sesskey) {
    clearMoodleCaches(request, viewCache);
    return null;
  }
  rememberSesskey(request, viewCache, sesskey);

  const info = payload[0].methodname;
  const ajaxUrl = `${DEFAULT_URLS.moodleOrigin}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=${info}`;
  assertReadOnlyNavigationUrl(ajaxUrl);
  const cache = moodleCache(request);
  const response = await request.post(
    ajaxUrl,
    { data: payload, headers: { "Content-Type": "application/json" }, timeout: 20000, maxRedirects: 0 },
  );
  try {
    if (response.status() !== 200) {
      if (invalidSessionStatus(response.status())) clearMoodleCaches(request, cache);
      return null;
    }
    const first = (await response.json().catch(() => null))?.[0];
    if (moodleSessionErrors.has(first?.exception?.errorcode)) clearMoodleCaches(request, cache);
    if (first?.error || !Array.isArray(first?.data?.courses) || !first.data.courses.length) return null;
    return { ok: true, courses: first.data.courses };
  } finally {
    await response.dispose();
  }
}

const rosterUrl = `${DEFAULT_URLS.moodleOrigin}/my/courses.php`;
const rosterPayload = [{
  index: 0,
  methodname: "core_course_get_enrolled_courses_by_timeline_classification",
  args: {
    offset: 0, limit: 0, classification: "all", sort: "fullname", customfieldname: "", customfieldvalue: "",
  },
}];

async function collectMoodleCourses(page, requestContext, ajaxResult = null) {
  const byId = new Map();
  const warnings = [];
  if (!ajaxResult) {
    await page.navigate(rosterUrl, { waitMs: 0 });
    await page.waitForCondition(
      () =>
        location.pathname.includes("/login/") ||
        !!document.querySelector('input[type="password"]') ||
        !!window.M?.cfg?.sesskey,
      { timeoutMs: 8000, intervalMs: 100 }
    );
    await checkMoodleLoggedIn(page, requestContext);

    // Retain browser login and DOM fallbacks when the roster RPC is unavailable.
    ajaxResult = await page.evaluate(async (calls) => {
      const sesskey = window.M?.cfg?.sesskey;
      if (!sesskey) return { ok: false, reason: "missing_sesskey", courses: [] };
      try {
        const resp = await fetch(
          `/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=${calls[0].methodname}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(calls),
          }
        );
        if (resp.status !== 200) return { ok: false, reason: `http_${resp.status}`, courses: [] };
        const json = await resp.json();
        const first = Array.isArray(json) ? json[0] : null;
        if (!first || first.error) {
          return { ok: false, reason: first?.exception?.message || "ajax_error", courses: [] };
        }
        if (!Array.isArray(first.data?.courses)) return { ok: false, reason: "missing_courses", courses: [] };
        return { ok: true, courses: first.data.courses };
      } catch (err) {
        return { ok: false, reason: err.message, courses: [] };
      }
    }, rosterPayload);
  }

  if (ajaxResult.ok && ajaxResult.courses.length > 0) {
    for (const c of ajaxResult.courses) {
      const id = String(c?.id || "").trim();
      if (!/^[1-9]\d*$/.test(id)) {
        throw new UniversityFetchError("MOODLE_ROSTER_UNRECOGNIZED", "Invalid Moodle course identifier.");
      }
      if (id === "1") continue;
      const fullName = String(c.fullname || c.shortname || `course-${id}`).replace(/\s+/g, " ").trim();
      const shortName = String(c.shortname || "").replace(/\s+/g, " ").trim();
      byId.set(id, {
        source: "moodle",
        course_code: id,
        course_name: fullName,
        course_url: `${DEFAULT_URLS.moodleOrigin}/course/view.php?id=${id}`,
        _shortname: shortName,
      });
    }
  }

  // 2. Fallback / supplement via DOM on /my/courses.php (and /my/index.php if AJAX failed)
  const domUrls = ajaxResult.ok && ajaxResult.courses.length > 0
    ? []
    : [`${DEFAULT_URLS.moodleOrigin}/my/courses.php`, `${DEFAULT_URLS.moodleOrigin}/my/index.php`];

  for (const targetUrl of domUrls) {
    await page.navigate(targetUrl, { waitMs: 1500 });
    await checkMoodleLoggedIn(page, requestContext);

    await page.waitForCondition(
      () => {
        const loading = document.querySelector(
          '[data-region="courses-view"] .bg-pulse-grey, [data-region="loading-placeholder"]:not(.hidden)'
        );
        const links = document.querySelectorAll('a[href*="course/view.php?id="]');
        return !loading && links.length > 0;
      },
      { timeoutMs: 8000, intervalMs: 300 }
    );

    const extracted = await page.evaluate(() => {
      const anchors = Array.from(document.querySelectorAll('a[href*="course/view.php?id="]'));
      return anchors.map((a) => {
        const clone = a.cloneNode(true);
        for (const sr of clone.querySelectorAll(".sr-only, .visually-hidden")) {
          sr.remove();
        }
        const text = (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim();
        return { text, href: a.href };
      });
    });

    for (const c of extracted) {
      const id = extractMoodleCourseId(c.href);
      if (!id || id === "1") continue;
      if (!byId.has(id)) {
        byId.set(id, {
          source: "moodle",
          course_code: id,
          course_name: c.text || `course-${id}`,
          course_url: `${DEFAULT_URLS.moodleOrigin}/course/view.php?id=${id}`,
        });
      }
    }
  }

  if (!byId.size && !ajaxResult.ok) {
    throw new UniversityFetchError("MOODLE_ROSTER_UNRECOGNIZED", "Could not verify the Moodle course list.");
  }
  if (domUrls.length && byId.size) {
    warnings.push({
      code: "MOODLE_AJAX_COURSE_LIST_FALLBACK",
      message: "Moodle course list relies on a DOM scan which may be paginated at 12 items.",
    });
  }
  const coursesOut = Array.from(byId.values()).map(({ _shortname, ...pub }) => pub);
  const rawCoursesOut = Array.from(byId.values());
  const nowTs = Date.now();
  const cache = moodleCache(requestContext);
  if (cache && coursesOut.length > 0) {
    cache.courseList = {
      courses: coursesOut,
      _rawCourses: rawCoursesOut,
      warnings: [...warnings],
      at: nowTs,
    };
    for (const c of coursesOut) {
      cache.names.set(String(c.course_code), { name: c.course_name, at: nowTs });
    }
  }

  return {
    courses: coursesOut,
    _rawCourses: rawCoursesOut,
    warnings,
  };
}

export async function listMoodleCourses(cdp, { includeTermHints = false, useHttp = false } = {}) {
  const request = cdp.request;
  const httpResult = useHttp && request && await fetchMoodleRoster(request, rosterUrl, rosterPayload);
  const { courses, _rawCourses, warnings } = httpResult
    ? await collectMoodleCourses(null, request, httpResult)
    : await cdp.withPage(page => collectMoodleCourses(page, request));
  return { courses: includeTermHints ? _rawCourses : courses, warnings };
}

function matchMoodleCourse(courses, query, { courseMapPath, env, runtimeConfig } = {}) {
  const q = String(query || "").trim();
  if (!q) return null;
  const qLower = codeKey(q);
  const qId = extractMoodleCourseId(q);

  if (qId) {
    const byUrlId = courses.find((c) => c.course_code === qId);
    if (byUrlId) return byUrlId;
  }

  const byCode = courses.find((c) => codeKey(c.course_code) === qLower);
  if (byCode) return byCode;

  const mappedId = resolveMoodleCourseIdFromConfig(q, { includeNames: false, courseMapPath, env, runtimeConfig });
  const byMappedCode = mappedId && courses.find((c) => c.course_code === mappedId);
  if (byMappedCode) return byMappedCode;

  const byExactName = courses.find((c) => codeKey(c.course_name) === qLower);
  if (byExactName) return byExactName;

  const byPartial = courses.find(
    (c) =>
      codeKey(c.course_name).includes(qLower) ||
      (c._shortname && codeKey(c._shortname).includes(qLower))
  );
  return byPartial || null;
}

function getMoodleFetchState(ledger, itemId, url) {
  if (url) return { already_fetched: isAlreadyFetched(ledger, itemId) };
  return {
    already_fetched: false,
    ...(ledger?.entries?.[itemId]?.status === "unavailable" ? { fetch_status: "unavailable" } : {}),
  };
}

function parseMoodleModUrl(rawUrl) {
  if (!rawUrl) return null;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const match = u.pathname.match(/^\/mod\/([a-z0-9_]+)\/view\.php$/i);
  if (!match) return null;
  const ids = u.searchParams.getAll("id");
  return {
    module: match[1].toLowerCase(),
    id: ids.length === 1 ? ids[0] : "",
    idCount: ids.length,
  };
}

function extractMoodleDomCmId(rawId) {
  const m = String(rawId || "").trim().match(/^module-([1-9]\d*)$/);
  return m ? m[1] : null;
}

export function normalizeMoodleRawItems(rawEntries, { courseCode, courseName, ledger, includeStructuredDates = false }) {
  const items = [];
  const warnings = [];
  const seenKeyCounts = new Map();

  for (const entry of rawEntries) {
    if (entry.parseError) {
      warnings.push({
        code: "MOODLE_ITEM_PARSE_ERROR",
        message: entry.parseError,
        section: entry.section || "",
        raw_text: entry.rawText || "",
      });
      continue;
    }

    const modname = String(entry.modname || "").trim().toLowerCase();
    const kindHint = mapMoodleModnameToKind(modname);
    const title = String(entry.title || "").replace(/\s+/g, " ").trim();
    const cleanUrl = normalizeUrl(entry.href || "");
    const section = String(entry.section || "").replace(/\s+/g, " ").trim();
    const availability = String(entry.availability || "").replace(/\s+/g, " ").trim();

    if (cleanUrl) {
      const modUrl = parseMoodleModUrl(cleanUrl);
      if (modUrl) {
        const expectedCmId = entry.expectedCmId ? String(entry.expectedCmId) : extractMoodleDomCmId(entry.id);
        if (modname && modUrl.module !== modname) {
          warnings.push({
            code: "MOODLE_ITEM_PARSE_ERROR",
            reason: "MOODLE_ACTIVITY_MISMATCH",
            message: `Moodle activity "${title || entry.id || "unknown"}" module (${modname}) does not match link URL module (${modUrl.module}).`,
            section,
            expected_module: modname,
            url_module: modUrl.module,
            url: cleanUrl,
          });
          continue;
        }
        if (expectedCmId && (modUrl.idCount !== 1 || !modUrl.id || modUrl.id !== expectedCmId)) {
          warnings.push({
            code: "MOODLE_ITEM_PARSE_ERROR",
            reason: "MOODLE_ACTIVITY_MISMATCH",
            message: `Moodle activity "${title || entry.id || "unknown"}" ID (${expectedCmId}) does not match link URL ID (${modUrl.id || "missing"}).`,
            section,
            expected_id: expectedCmId,
            url_id: modUrl.id,
            url: cleanUrl,
          });
          continue;
        }
      }
    }

    if (!modname) {
      warnings.push({
        code: "MOODLE_ACTIVITY_MISSING_MODNAME",
        message: `Moodle activity "${title || entry.id || "unknown"}" is missing data-modname.`,
        section,
        url: cleanUrl,
      });
    }

    if (!title && kindHint !== "label") {
      warnings.push({
        code: "MOODLE_ACTIVITY_MISSING_TITLE",
        message: `Moodle activity (${modname || "unknown"}) has no title text.`,
        section,
        url: cleanUrl,
        raw_text: entry.rawText || "",
      });
    }

    if (!cleanUrl && kindHint !== "label") {
      warnings.push({
        code: "MOODLE_ACTIVITY_MISSING_URL",
        message: `Moodle activity "${title || modname}" has no clickable URL (may be restricted by availability conditions).`,
        section,
        modname,
        availability,
      });
    }

    const effectiveTitle = title || (kindHint === "label" ? "(label)" : "(untitled)");
    const itemId = buildStableItemId({
      source: "moodle",
      courseCode,
      normalizedUrl: cleanUrl,
      title: effectiveTitle,
      section,
      kindHint: modname || kindHint,
      seenKeyCounts,
    });

    const item = buildItem({
      item_id: itemId,
      source: "moodle",
      course_code: courseCode,
      course_name: courseName,
      section,
      title: effectiveTitle,
      kind_hint: kindHint,
      type: modname || kindHint,
      url: cleanUrl,
      availability,
      ...getMoodleFetchState(ledger, itemId, cleanUrl),
    });
    if (includeStructuredDates) item.structured_dates = entry.structuredDates ?? [];
    items.push(item);
  }

  return { items, warnings };
}

function readResponseStatus(resp) {
  if (!resp) return null;
  if (typeof resp.status === "function") return resp.status();
  if (typeof resp.status === "number") return resp.status;
  return null;
}

export async function listMoodleItemsWithPage(page, courseQuery, ledger, {
  requestContext = null, useAjax = true, useCourseHtml = false, includeStructuredDates = false, waitForLoad = true, courseMapPath, env, runtimeConfig,
} = {}) {
  // Fast path: use authenticated HTTP + read-only core_courseformat_get_state AJAX
  // when requestContext is available (avoids full browser rendering and 10+ section.php GETs).
  if (requestContext && useAjax) {
    const fast = await tryFastListMoodleItems(requestContext, courseQuery, ledger, { courseMapPath, env, runtimeConfig });
    if (fast) {
      return fast;
    }
  }

  let matched = null;
  let warnings = [];

  const normalizedQuery = codeKey(courseQuery);
  const directId = /^\d+$/.test(normalizedQuery)
    ? normalizedQuery
    : extractMoodleCourseId(String(courseQuery || "").trim());

  // Fast path: when given a numeric course ID or course URL, go straight to course/view.php
  // without loading /my/courses.php first.
  if (directId) {
    matched = {
      source: "moodle",
      course_code: directId,
      course_name: `course-${directId}`,
      course_url: `${DEFAULT_URLS.moodleOrigin}/course/view.php?id=${directId}`,
    };
  } else {
    const collected = await collectMoodleCourses(page, requestContext);
    warnings = [...collected.warnings];
    matched = matchMoodleCourse(collected._rawCourses || collected.courses, courseQuery, { courseMapPath, env, runtimeConfig });

    if (!matched) {
      throw new CourseNotFoundError("moodle", courseQuery, {
        available_courses: collected.courses.map((c) => ({
          course_code: c.course_code,
          course_name: c.course_name,
        })),
      });
    }
  }

  const extractActivitiesFromDoc = (doc, baseOrigin) => {
    const results = [];
    const summarySections = [];
    const pageWarnings = [];

    const cleanText = (el) => {
      if (!el) return "";
      const clone = el.cloneNode(true);
      for (const hidden of clone.querySelectorAll(".accesshide, .sr-only, .visually-hidden")) {
        hidden.remove();
      }
      return (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim();
    };

    const resolveHref = (raw) => {
      if (!raw) return "";
      try {
        return new URL(raw, baseOrigin).toString();
      } catch {
        return raw;
      }
    };

    const courseHeading = cleanText(
      doc.querySelector(".page-header-headings h1, #page-header h1, h1")
    );

    const sectionEls = Array.from(
      doc.querySelectorAll("li.section.course-section, li.section.main, [data-for='section']")
    );
    const topSections = sectionEls.filter(
      (el) => !sectionEls.some((other) => other !== el && other.contains(el))
    );

    const extractActivity = (li, sectionName) => {
      try {
        let modname = li.getAttribute("data-modname") || "";
        if (!modname) {
          const clsMatch = (li.className || "").match(/\bmodtype_([a-z0-9_]+)\b/i);
          if (clsMatch) modname = clsMatch[1];
        }
        if (!modname) {
          const icon = li.querySelector("img.activityicon, .activityiconcontainer img");
          const iconSrc = icon?.getAttribute("src") || "";
          const srcMatch = iconSrc.match(/\/(?:mod_|mod\/)([a-z0-9_]+)/i);
          if (srcMatch) {
            modname = srcMatch[1].toLowerCase();
          } else if (icon?.getAttribute("alt")) {
            modname = icon.getAttribute("alt").trim().toLowerCase();
          }
        }

        const anchor =
          li.querySelector("a.aalink") ||
          li.querySelector(".activityname a") ||
          li.querySelector(".activityinstance a");

        let title = "";
        if (modname === "label") {
          const labelBody =
            li.querySelector(".contentwithoutlink, .activity-altcontent, .no-overflow") || li;
          title = cleanText(labelBody);
        } else {
          const instName =
            li.querySelector(".instancename") ||
            li.querySelector(".activityname") ||
            anchor;
          title = cleanText(instName);
        }

        const availParts = [];
        for (const sel of [
          ".availabilityinfo",
          "[data-region='activity-dates']",
          ".activity-dates",
          ".activity-availability",
        ]) {
          for (const el of li.querySelectorAll(sel)) {
            const t = cleanText(el);
            if (t && !availParts.includes(t)) availParts.push(t);
          }
        }

        const rawHref = anchor ? anchor.getAttribute("href") || anchor.href || "" : "";
        const structuredDates = [...new Set(Array.from(li.querySelectorAll(
          "[data-region='activity-dates'], .activity-dates, [data-region='activity-dates'] div, .activity-dates div"
        )).filter(el => !el.querySelector("div")).map(cleanText).filter(Boolean))];
        results.push({
          id: li.id || "",
          section: sectionName,
          modname,
          title,
          href: resolveHref(rawHref),
          availability: availParts.join(" / "),
          structuredDates,
          rawText: cleanText(li).slice(0, 200),
        });
      } catch (err) {
        results.push({
          id: li.id || "",
          section: sectionName,
          parseError: `Failed to parse Moodle li.activity: ${err.message}`,
          rawText: cleanText(li).slice(0, 200),
        });
      }
    };

    const seenLi = new Set();
    for (const sec of topSections) {
      const headingEl = sec.querySelector(
        ".sectionname, h3.sectionname, h2.sectionname, [data-for='section_title']"
      );
      const sectionName = cleanText(headingEl);
      const activities = Array.from(sec.querySelectorAll("li.activity"));

      if (sec.classList.contains("section-summary") && activities.length === 0) {
        const secLink = sec.querySelector(
          'a[href*="/course/section.php"], a[href*="/course/view.php"][href*="section="]'
        );
        const countMatch = (sec.innerText || sec.textContent || "").match(/活動:\s*(\d+)/);
        const rawSecHref = secLink ? secLink.getAttribute("href") || secLink.href || "" : "";
        if (rawSecHref) {
          summarySections.push({
            sectionName,
            href: resolveHref(rawSecHref),
            expectedCount: countMatch ? Number(countMatch[1]) : null,
          });
        } else {
          pageWarnings.push({
            code: "MOODLE_SECTION_SUMMARY_NO_LINK",
            message: `Section "${sectionName}" is a collapsed summary without a navigable section link.`,
          });
        }
        continue;
      }

      for (const li of activities) {
        if (seenLi.has(li)) continue;
        seenLi.add(li);
        extractActivity(li, sectionName);
      }
    }

    for (const li of doc.querySelectorAll("li.activity")) {
      if (seenLi.has(li)) continue;
      seenLi.add(li);
      extractActivity(li, "");
    }

    return { courseHeading, results, summarySections, pageWarnings };
  };

  const extractor = extractActivitiesFromDoc.toString();
  let topExtracted;
  if (useCourseHtml && requestContext) {
    // Reuse the section HTML extractor without loading course UI assets.
    const response = await fetchMoodleCourseViewHtml(requestContext, matched.course_code);
    if (response.ok && new URL(response.finalUrl).origin === DEFAULT_URLS.moodleOrigin) {
      const cache = moodleCache(requestContext);
      topExtracted = await page.evaluate(([fnSrc, origin, html]) => {
        const doc = new DOMParser().parseFromString(html, "text/html");
        if (!doc.querySelector('a[href*="/login/logout.php"]') || doc.querySelector('input[type="password"]')) return false;
        const extract = new Function(`return (${fnSrc})`)();
        const result = extract(doc, origin);
        return result.results.length || result.summarySections.length ? result : null;
      }, [extractor, DEFAULT_URLS.moodleOrigin, response.html]);
      if (topExtracted === false) clearMoodleCaches(requestContext, cache);
    }
  }
  if (!topExtracted) {
    const navResp = await page.navigate(matched.course_url, { waitMs: 0, waitForLoad });
    const navStatus = readResponseStatus(navResp);
    if (navStatus !== null && navStatus !== 200) {
      throw new UniversityFetchError(
        "HTTP_ERROR",
        `Moodle course page returned HTTP ${navStatus}.`,
        { status: navStatus, expected_course: matched.course_code }
      );
    }
    await page.waitForCondition(
      () =>
        location.pathname.includes("/login/") ||
        !!document.querySelector('input[type="password"]') ||
        document.querySelectorAll("li.section, li.activity").length > 0,
      { timeoutMs: 8000, intervalMs: 100 }
    );
    const landed = await checkMoodleLoggedIn(page, requestContext);
    verifyListingPage(matched.course_url, landed.url, matched.course_code);
    topExtracted = await page.evaluate(([fnSrc, origin]) => {
      const extract = new Function(`return (${fnSrc})`)();
      return extract(document, origin);
    }, [extractor, DEFAULT_URLS.moodleOrigin]);
  }

  const allRawResults = [...topExtracted.results];
  const allPageWarnings = [...topExtracted.pageWarnings];

  function appendSection(sec, subExtracted) {
    const subItems = subExtracted.results.map((r) => ({
      ...r,
      section: r.section || sec.sectionName,
    }));
    allRawResults.push(...subItems);
    allPageWarnings.push(...subExtracted.pageWarnings);

    if (sec.expectedCount !== null && subItems.length !== sec.expectedCount) {
      allPageWarnings.push({
        code: "MOODLE_SECTION_ACTIVITY_COUNT_MISMATCH",
        message: `Section "${sec.sectionName}" summary reported ${sec.expectedCount} activities, but extracted ${subItems.length} (note: Moodle summary count may exclude labels).`,
        section: sec.sectionName,
        expected: sec.expectedCount,
        extracted: subItems.length,
      });
    }
    if ((sec.expectedCount === null && !subItems.length) || subExtracted.summarySections?.length) {
      allPageWarnings.push({
        code: "MOODLE_SECTION_INCOMPLETE", section: sec.sectionName,
        message: "The section returned no verifiable activities or still contained collapsed sections.",
      });
    }
  }

  // Fetch collapsed section-summary subpages in parallel via authenticated HTTP + DOMParser
  // (avoids 10+ sequential full browser navigations while reusing the exact same DOM extractor).
  if (topExtracted.summarySections.length > 0) {
    if (requestContext) {
      const fetchedHtmls = await mapWithConcurrency(
        topExtracted.summarySections,
        4,
        async (sec) => {
          assertReadOnlyNavigationUrl(sec.href);
          const resp = await requestContext.get(sec.href, { timeout: 20000 });
          try {
            const finalUrl = resp.url();
            if (finalUrl.includes("/login/") || new URL(finalUrl).origin !== DEFAULT_URLS.moodleOrigin) {
              throw new SessionRequiredError(
                "moodle",
                formatSessionRequiredGuidance("moodle", page.config),
                { landed_url: finalUrl }
              );
            }
            verifyListingPage(sec.href, finalUrl, matched.course_code);
            if (resp.status() !== 200) throw new UniversityFetchError("HTTP_ERROR", `Moodle section returned HTTP ${resp.status()}.`);
            return { sec, html: await resp.text() };
          } finally {
            await resp.dispose();
          }
        }
      );

      const parsedSubs = await page.evaluate(
        ([fnSrc, origin, htmlEntries]) => {
          // eslint-disable-next-line no-new-func
          const extract = new Function(`return (${fnSrc})`)();
          const parser = new DOMParser();
          return htmlEntries.map(({ html }) => {
            const doc = parser.parseFromString(html, "text/html");
            return extract(doc, origin);
          });
        },
        [extractor, DEFAULT_URLS.moodleOrigin, fetchedHtmls]
      );

      for (let i = 0; i < fetchedHtmls.length; i++) {
        const { sec } = fetchedHtmls[i];
        const subExtracted = parsedSubs[i];
        appendSection(sec, subExtracted);
      }
    } else {
      for (const sec of topExtracted.summarySections) {
        const secResp = await page.navigate(sec.href, { waitMs: 0 });
        const secStatus = readResponseStatus(secResp);
        if (secStatus !== null && secStatus !== 200) {
          throw new UniversityFetchError(
            "HTTP_ERROR",
            `Moodle section returned HTTP ${secStatus}.`,
            { status: secStatus, expected_course: matched.course_code }
          );
        }
        const landed = await checkMoodleLoggedIn(page, requestContext);
        verifyListingPage(sec.href, landed.url, matched.course_code);
        const subExtracted = await page.evaluate(
          ([fnSrc, origin]) => {
            // eslint-disable-next-line no-new-func
            const extract = new Function(`return (${fnSrc})`)();
            return extract(document, origin);
          },
          [extractor, DEFAULT_URLS.moodleOrigin]
        );
        appendSection(sec, subExtracted);
      }
    }
  }

  if (allRawResults.length === 0) {
    allPageWarnings.push({
      code: "MOODLE_NO_ACTIVITIES_FOUND",
      message: "No li.activity elements found on Moodle course page.",
    });
  }

  const effectiveCourseName = topExtracted.courseHeading || matched.course_name;
  const { items, warnings: itemWarnings } = normalizeMoodleRawItems(allRawResults, {
    courseCode: matched.course_code,
    courseName: effectiveCourseName,
    ledger,
    includeStructuredDates,
  });

  const result = {
    source: "moodle",
    course: {
      course_code: matched.course_code,
      course_name: effectiveCourseName,
      course_url: matched.course_url,
    },
    items,
    warnings: [...warnings, ...allPageWarnings, ...itemWarnings],
  };
  recordMoodleCourseSnapshot(moodleCache(requestContext), result);
  return result;
}

export async function listMoodleItems(cdp, courseQuery, ledger, { courseMapPath, env, runtimeConfig } = {}) {
  // Fast path: avoid opening/closing a browser tab when authenticated HTTP + AJAX succeeds directly.
  const requestContext = cdp.request;
  if (requestContext) {
    const fast = await tryFastListMoodleItems(requestContext, courseQuery, ledger, { courseMapPath, env, runtimeConfig });
    if (fast) {
      return fast;
    }
  }
  return cdp.withPage(async (page) =>
    listMoodleItemsWithPage(page, courseQuery, ledger, { requestContext, useAjax: false, courseMapPath, env, runtimeConfig })
  );
}
