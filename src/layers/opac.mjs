import fs from "node:fs/promises";
import path from "node:path";
import { resolveCacheDir } from "../core/runtime-config.mjs";
import { createHash, randomUUID } from "node:crypto";
import { load } from "cheerio";
import { operationAudit } from "../core/audit.mjs";
import { mapWithConcurrency } from "../core/concurrency.mjs";
import {
  redactText, stripInvisible, decodedForInspection, hasBearerCredential, containsCredentials,
  SENSITIVE_PARAM_NAME, SENSITIVE_PARAM_PATTERN, unsafeCatalogQuery as unsafeOpacQuery,
} from "../core/redact.mjs";
import { SafetyViolationError, UniversityFetchError } from "../core/schema.mjs";
import { readLimited } from "../sources/site.mjs";

export const OPAC_ORIGIN = "https://opac.lib.hosei.ac.jp";
export const OPAC_SEARCH_URL = `${OPAC_ORIGIN}/opac/opac_search/`;
export const OPAC_DETAILS_URL = `${OPAC_ORIGIN}/opac/opac_details/`;
export const OPAC_BLSTAT_URL = `${OPAC_ORIGIN}/opac/opac_blstat/`;

export const OPAC_LIBRARIES = Object.freeze([
  "全図書館",
  "市ヶ谷図書館",
  "市ヶ谷田町閲覧室",
  "多摩図書館",
  "小金井図書館",
  "学部資料室",
  "法科大学院",
  "研究所",
  "その他",
]);

export const OPAC_MATERIAL_TYPES = Object.freeze({
  book: Object.freeze({ code: "1", label: "図書" }),
  japanese_book: Object.freeze({ code: "2", label: "和図書" }),
  foreign_book: Object.freeze({ code: "3", label: "洋図書" }),
  serial: Object.freeze({ code: "5", label: "雑誌" }),
  japanese_serial: Object.freeze({ code: "6", label: "和雑誌" }),
  foreign_serial: Object.freeze({ code: "7", label: "洋雑誌" }),
  ebook: Object.freeze({ code: "10", label: "電子ブック" }),
  ejournal: Object.freeze({ code: "9", label: "電子ジャーナル" }),
});

export const OPAC_SORT_OPTIONS = Object.freeze({
  relevance: Object.freeze({ code: "0", label: "関連度" }),
  title_asc: Object.freeze({ code: "1", label: "書名(昇順)" }),
  title_desc: Object.freeze({ code: "2", label: "書名(降順)" }),
  author_asc: Object.freeze({ code: "3", label: "著者名(昇順)" }),
  author_desc: Object.freeze({ code: "4", label: "著者名(降順)" }),
  year_asc: Object.freeze({ code: "5", label: "出版年(昇順)" }),
  year_desc: Object.freeze({ code: "6", label: "出版年(降順)" }),
});

export const OPAC_PER_PAGE_OPTIONS = Object.freeze([20, 50, 100]);
export const OPAC_RECORD_TYPES = Object.freeze(["book", "serial"]);

export const OPAC_CACHE_TTLS = Object.freeze({
  search_ms: 30 * 60 * 1000,
  search_retry_ms: 5 * 60 * 1000,
  amode_ms: 24 * 60 * 60 * 1000,
  amode_retry_ms: 5 * 60 * 1000,
  detail_ms: 30 * 60 * 1000,
  detail_retry_ms: 5 * 60 * 1000,
  loan_status_ms: 5 * 60 * 1000,
  loan_status_retry_ms: 60 * 1000,
});

export const MAX_PAGE = 50;
export const MAX_LOAN_STATUS_LOOKUPS = 30;
const MAX_GLOBAL_OPAC_CONCURRENCY = 2;
const LOAN_STATUS_CONCURRENCY = 2;
const MAX_CONSECUTIVE_BLSTAT_FAILURES = 3;
const DEFAULT_OPERATION_TIMEOUT_MS = 30000;
const DEFAULT_MIN_DELAY_MS = 150;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_RETRY_AFTER_MS = 10 * 60 * 1000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60 * 1000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_BLSTAT_BYTES = 64 * 1024;
const MAX_BLSTAT_TEXT_LENGTH = 200;
const OPAC_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BIBID_PATTERN = /^[A-Za-z0-9]{1,32}$/;
const BLIPKEY_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

const TEXT_FIELD_SPECS = Object.freeze([
  ["query", "all"],
  ["title", "titlekey_ja"],
  ["author", "alkey"],
  ["publisher", "pubkey"],
  ["isbn", "isbn"],
  ["issn", "issn"],
  ["subject", "shkey"],
  ["call_number", "callno"],
  ["ncid", "ncid"],
]);

const ALLOWED_SEARCH_SINGLE_PARAMS = Object.freeze([
  "lang",
  "amode",
  "cmode",
  "smode",
  "kywd1_exp",
  "con1_exp",
  "op2_exp",
  "kywd2_exp",
  "con2_exp",
  "op3_exp",
  "kywd3_exp",
  "con3_exp",
  "year1_exp",
  "year2_exp",
  "sort_exp",
  "disp_exp",
  "start",
]);
const ALLOWED_SEARCH_ARRAY_PARAMS = Object.freeze(["file_exp[]", "dpmc_exp[]"]);
const ALLOWED_DETAIL_PARAMS = Object.freeze(["lang", "amode", "bibid"]);
const ALLOWED_BLSTAT_PARAMS = Object.freeze([
  "lang",
  "phasecd",
  "hldstat",
  "lkcd",
  "blipkey",
  "prlndflg",
  "blcd",
  "odrno",
  "bbcd",
  "contcd",
  "addmsg",
]);

const FORBIDDEN_OPAC_PATH_PATTERNS = [
  /^\/opac\/odr(?:_stat)?(?:\/|$)/i,
  /^\/opac\/ill(?:\/|$)/i,
  /^\/opac\/bok_req(?:\/|$)/i,
  /^\/opac\/rsv(?:\/|$)/i,
  /^\/opac\/us_info(?:\/|$)/i,
  /^\/opac\/myopac(?:\/|$)/i,
  /^\/opac\/opac_mailsend/i,
  /^\/opac\/opac_search_localhold/i,
];

const OPAC_TEXT_SECRET_PATTERN = new RegExp(
  "(?:(?:^|[\\s:?&;#/,(\\[{\"'、。|])" + SENSITIVE_PARAM_NAME.source +
  "[\"']?\\s*(?:=|%3d|[\"']\\s*:\\s*[\"'])|\\bauthorization\\s*:\\s*\\S+)",
  "i"
);
const PARSED_ISBN_PATTERN = /^(?:\d{9}[\dX]|\d{13})$/;
const PARSED_ISSN_PATTERN = /^\d{7}[\dX]$/;
const PARSED_DATATYPE_PATTERN = /^\d{1,8}$/;

const RESERVATION_SUFFIX = /\s*予約\s*(?:\(\s*\d{1,6}\s*[人件]?\s*\)|:\s*\d{1,6}\s*[人件]?)$/;
const STATUS_DATE = /20\d{2}[./-]\d{1,2}[./-]\d{1,2}/;
const DEADLINE_LABEL = /(?:返却期限|取置期限|取り置き期限)/;
const LABELED_DATE = new RegExp(
  "(?:" + DEADLINE_LABEL.source + "\\s*:?\\s*" + STATUS_DATE.source +
  "|" + STATUS_DATE.source + "\\s*" + DEADLINE_LABEL.source + ")"
);
const DEADLINE_SUFFIX = new RegExp(
  "^\\s*(?:\\[\\s*" + LABELED_DATE.source + "(?:\\s+" + LABELED_DATE.source +
  ")?\\s*\\]|" + LABELED_DATE.source + ")"
);

const LOCATION_LIBRARY_PREFIXES = [
  ["市:", "市ヶ谷図書館"],
  ["市：", "市ヶ谷図書館"],
  ["田:", "市ヶ谷田町閲覧室"],
  ["田：", "市ヶ谷田町閲覧室"],
  ["多:", "多摩図書館"],
  ["多：", "多摩図書館"],
  ["小:", "小金井図書館"],
  ["小：", "小金井図書館"],
  ["法:", "法科大学院"],
  ["法：", "法科大学院"],
  ["資:", "学部資料室"],
  ["資：", "学部資料室"],
  ["研:", "研究所"],
  ["研：", "研究所"],
  ["図:", "電子リソース"],
  ["図：", "電子リソース"],
];

const pending = new Map();
let lastRequestStartMs = -Infinity;
let activeGlobalRequests = 0;
/** @type {Set<() => void>} */
const globalSlotWaiters = new Set();
let globalBackoffUntilMs = 0;

/**
 * Reset module-level rate-limit / throttle runtime state (for isolated unit tests).
 */
export function resetOpacRuntimeState() {
  lastRequestStartMs = -Infinity;
  activeGlobalRequests = 0;
  wakeOpacWaiters();
  globalBackoffUntilMs = 0;
}

function collapseSpaces(value) {
  return String(value ?? "").replace(/[\u00a0\u3000\s]+/g, " ").trim();
}

function cleanOptionalText(value) {
  const text = collapseSpaces(value);
  if (!text || text === "－" || text === "-") return null;
  return text;
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

export { unsafeOpacQuery };

export function sanitizeOpacText(text) {
  if (typeof text !== "string") return text;
  const decoded = decodedForInspection(text);
  if (decoded === null) return "[REDACTED]";
  const visible = stripInvisible(decoded);
  if (
    OPAC_TEXT_SECRET_PATTERN.test(visible) ||
    hasBearerCredential(visible) ||
    /[^@:\s]+:[^@\s]+@[^@\s]+/.test(visible)
  ) {
    return "[REDACTED]";
  }
  return redactText(text);
}

function sanitizeOptionalText(value) {
  return typeof value === "string" ? sanitizeOpacText(value) : value;
}

function sanitizeTransportError(error) {
  const msg = String(error?.message ?? "");
  if (error?.name === "TimeoutError" || error?.name === "AbortError" || /timed?\s*out/i.test(msg)) {
    return "OPAC request timed out.";
  }
  if (/response exceeded|exceeds? .*limit|too large|size limit/i.test(msg)) {
    return "OPAC response exceeded size limit.";
  }
  return "OPAC request failed.";
}

function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Math.max(1000, Math.min(MAX_RETRY_AFTER_MS, seconds * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - nowMs;
    if (delta > 0) return Math.max(1000, Math.min(MAX_RETRY_AFTER_MS, delta));
  }
  return null;
}

function onlySingleParams(url, allowed) {
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) return false;
  }
  return true;
}

function onlySearchParams(url) {
  return onlySingleParams(url, [...ALLOWED_SEARCH_SINGLE_PARAMS, ...ALLOWED_SEARCH_ARRAY_PARAMS]);
}

function auditOpacAddress(parsed) {
  if (!parsed) return "(invalid)";
  return `${parsed.origin}${parsed.pathname}`;
}

export function opacPermalinkUrl(bibid) {
  return `${OPAC_ORIGIN}/opac/opac_link/bibid/${encodeURIComponent(bibid)}/`;
}

export function opacDetailUrl(bibid, amode = "11") {
  const params = new URLSearchParams({ lang: "0", amode: String(amode), bibid: String(bibid) });
  return `${OPAC_DETAILS_URL}?${params}`;
}

/**
 * Enforce strict read-only URL, parameter, and method boundaries for Hosei University Library OPAC.
 * Counts all attempted requests (including blocked ones) and never logs userinfo or query strings.
 */
export function assertAllowedOpacUrl(rawUrl, { method = "GET", countAttempt = true } = {}) {
  const audit = operationAudit();
  if (countAttempt) audit.total_requests++;

  let parsed = null;
  try {
    parsed = new URL(rawUrl);
  } catch {
    parsed = null;
  }

  const reject = (message, details = {}) => {
    audit.mutating_requests_attempted++;
    audit.blocked_requests.push({
      method,
      url: auditOpacAddress(parsed),
      reason: "UNAPPROVED_OPAC_REQUEST",
    });
    throw new SafetyViolationError(message, { method, ...details });
  };

  if (method !== "GET") {
    reject(`Non-GET OPAC request blocked: ${method}`);
  }

  if (!parsed) {
    reject("Invalid OPAC URL.");
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "opac.lib.hosei.ac.jp" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    /%(?:25|2f|5c)/i.test(parsed.pathname)
  ) {
    reject(`Request outside allowed OPAC origin blocked: ${auditOpacAddress(parsed)}`, {
      host: parsed.hostname,
    });
  }

  if (parsed.searchParams.has("loginMode")) {
    reject("OPAC login endpoint blocked under read-only policy.");
  }

  for (const pattern of FORBIDDEN_OPAC_PATH_PATTERNS) {
    if (pattern.test(parsed.pathname)) {
      reject(`Forbidden OPAC service/mutating endpoint blocked: ${parsed.pathname}`, {
        path: parsed.pathname,
      });
    }
  }

  const pathname = parsed.pathname;
  if (pathname === "/opac/opac_search/") {
    if (
      !onlySearchParams(parsed) ||
      parsed.searchParams.get("cmode") !== "0" ||
      parsed.searchParams.get("amode") !== "2"
    ) {
      reject("OPAC search request must target local catalog read-only search with approved parameters.");
    }
    return parsed;
  }

  if (pathname === "/opac/opac_details/") {
    const amode = parsed.searchParams.get("amode");
    const bibid = parsed.searchParams.get("bibid");
    if (
      !onlySingleParams(parsed, ALLOWED_DETAIL_PARAMS) ||
      !["11", "12"].includes(amode ?? "") ||
      !BIBID_PATTERN.test(bibid ?? "")
    ) {
      reject("OPAC detail request requires validated amode (11 or 12), bibid, and approved parameters.");
    }
    return parsed;
  }

  if (pathname === "/opac/opac_blstat/") {
    const blipkey = parsed.searchParams.get("blipkey");
    if (!onlySingleParams(parsed, ALLOWED_BLSTAT_PARAMS) || !BLIPKEY_PATTERN.test(blipkey ?? "")) {
      reject("OPAC holding status request requires validated blipkey and approved parameters.");
    }
    return parsed;
  }

  const linkMatch = pathname.match(/^\/opac\/opac_link\/bibid\/([A-Za-z0-9]{1,32})\/$/);
  if (linkMatch && !parsed.search) {
    return parsed;
  }

  reject(`Unapproved OPAC endpoint blocked: ${pathname}`, { path: pathname });
}

function operationDeadline(timeoutMs) {
  return Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_OPERATION_TIMEOUT_MS);
}

class OpacHttpError extends Error {
  status;
  retryAt;

  /**
   * @param {string} message
   * @param {{status?: number, retryAt?: number | null}} [options]
   */
  constructor(message, { status, retryAt } = {}) {
    super(message);
    this.status = status;
    this.retryAt = retryAt;
  }
}

// A caller's deadline and a local backoff are never failures of the requested record.
class LocalStop extends Error {
  reason;

  constructor(reason) {
    super(reason === "rate_limited" ? "OPAC rate limited." : "OPAC request timed out.");
    this.reason = reason;
  }
}

function checkRequestBudget(deadlineMs) {
  const now = Date.now();
  if (now >= deadlineMs) throw new LocalStop("operation_timeout");
  if (now < globalBackoffUntilMs) throw new LocalStop("rate_limited");
  return deadlineMs - now;
}

function wakeOpacWaiters() {
  for (const wake of globalSlotWaiters) wake();
}

/** @returns {Promise<void>} */
function waitForOpacChange(ms) {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      globalSlotWaiters.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, Math.ceil(ms));
    globalSlotWaiters.add(wake);
  });
}

/**
 * @template T
 * @param {Promise<T>} task
 * @param {number} ms
 * @param {Error} error
 * @param {AbortController} [controller]
 */
async function withinTimeout(task, ms, error, controller) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(error);
          controller?.abort();
        }, Math.max(0, Math.ceil(ms)));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Race a request against both the per-request ceiling and the dynamic shared caller deadline.
 * When an earlier caller times out while another waiter remains active, the timer reschedules
 * instead of aborting the shared network request prematurely.
 *
 * @template T
 * @param {Promise<T>} task
 * @param {() => number} getDeadlineMs
 * @param {number} maxRequestMs
 * @param {AbortController} [controller]
 */
async function withinDynamicDeadline(task, getDeadlineMs, maxRequestMs, controller) {
  const requestDeadline = Date.now() + maxRequestMs;
  let timer;
  let settled = false;
  let rejectTimeout;
  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
    const schedule = () => {
      if (settled) return;
      const now = Date.now();
      const activeDeadline = getDeadlineMs();
      if (now >= activeDeadline) {
        settled = true;
        controller?.abort();
        reject(new LocalStop("operation_timeout"));
        return;
      }
      if (now >= requestDeadline) {
        settled = true;
        controller?.abort();
        reject(new OpacHttpError("OPAC request timed out."));
        return;
      }
      const nextMs = Math.min(activeDeadline - now, requestDeadline - now);
      timer = setTimeout(schedule, Math.max(1, Math.ceil(nextMs)));
    };
    schedule();
  });
  const unsub = getDeadlineMs.onEmpty?.(() => {
    if (!settled && Date.now() >= getDeadlineMs()) {
      settled = true;
      clearTimeout(timer);
      controller?.abort();
      rejectTimeout(new LocalStop("operation_timeout"));
    }
  });
  try {
    return await Promise.race([task, timeoutPromise]);
  } finally {
    settled = true;
    clearTimeout(timer);
    unsub?.();
  }
}

async function fetchOpacText(url, {
  referer, maxBytes = MAX_HTML_BYTES, minDelayMs, deadlineMs, permalink = false,
}) {
  const resolveDeadline = typeof deadlineMs === "function" ? deadlineMs : () => deadlineMs;
  const delay = Number.isFinite(minDelayMs) ? Math.max(0, minDelayMs) : DEFAULT_MIN_DELAY_MS;
  // Acquire capacity and start time atomically. Every wake (including a new
  // backoff) rechecks both constraints, with no await between admission and GET.
  for (;;) {
    const remaining = checkRequestBudget(resolveDeadline());
    const wait = lastRequestStartMs + delay - performance.now();
    if (activeGlobalRequests < MAX_GLOBAL_OPAC_CONCURRENCY && wait <= 0) break;
    await waitForOpacChange(wait > 0 ? Math.min(wait, remaining) : remaining);
  }

  activeGlobalRequests++;
  try {
    const controller = new AbortController();
    checkRequestBudget(resolveDeadline());
    assertAllowedOpacUrl(url);
    lastRequestStartMs = performance.now();
    const request = async () => {
      let response;
      try {
        response = await fetch(url, {
          method: "GET",
          headers: {
            "User-Agent": OPAC_USER_AGENT,
            "Accept-Language": "ja,en;q=0.8",
            ...(referer ? { Referer: referer } : {}),
          },
          redirect: permalink ? "manual" : "error",
          signal: controller.signal,
        });
      } catch (error) {
        throw new OpacHttpError(sanitizeTransportError(error));
      }
      if (permalink || response.status !== 200) {
        const status = response.status;
        const retryMs = parseRetryAfterMs(response.headers.get("retry-after")) ??
          (status === 429 ? DEFAULT_RATE_LIMIT_BACKOFF_MS : null);
        const retryAt = retryMs && (status === 429 || status === 503) ? Date.now() + retryMs : null;
        if (retryAt) {
          globalBackoffUntilMs = Math.max(globalBackoffUntilMs, retryAt);
          wakeOpacWaiters();
        }
        response.body?.cancel().catch(() => {});
        if (permalink && status >= 300 && status < 400) return response.headers.get("location");
        if (!Number.isInteger(status) || status < 300 || status > 599) {
          throw new OpacHttpError("Unexpected OPAC response.");
        }
        throw new OpacHttpError("OPAC HTTP " + status, { status, retryAt });
      }
      try {
        return (await readLimited(response, maxBytes)).toString("utf8");
      } catch (error) {
        throw new OpacHttpError(sanitizeTransportError(error));
      }
    };
    const result = await withinDynamicDeadline(request(), resolveDeadline, REQUEST_TIMEOUT_MS, controller);
    if (Date.now() >= resolveDeadline()) throw new LocalStop("operation_timeout");
    return result;
  } finally {
    activeGlobalRequests--;
    wakeOpacWaiters();
  }
}

function localFailure(error) {
  return { error: error.message, aborted: error.reason, cache: "skipped" };
}

async function cachedOpac({
  cacheDir, key, identity, ttlMs, retryMs, validate, retrieve, deadlineMs,
}) {
  cacheDir = resolveCacheDir("opac", { cacheDir });
  const file = path.join(cacheDir, key + ".json");
  const expiresAt = (v) => v.retry_at_ms ?? (Date.parse(v.fetched_at) + (v.error || v.retry ? retryMs : ttlMs));

  const notifyWaitersEmpty = (entry) => {
    if (entry.waiters.size === 0) {
      for (const listener of entry.emptyListeners) listener();
      wakeOpacWaiters();
    }
  };

  const awaitSharedEntry = async (entry) => {
    const waiter = { deadlineMs };
    entry.waiters.add(waiter);
    try {
      const shared = await withinTimeout(
        entry.promise,
        deadlineMs - Date.now(),
        new LocalStop("operation_timeout")
      );
      if (Date.now() >= deadlineMs) {
        return { retryable: false, result: localFailure(new LocalStop("operation_timeout")) };
      }
      const { cache, ...value } = shared;
      if (shared.aborted === "rate_limited") return { retryable: false, result: shared };
      if (shared.aborted === "operation_timeout") return { retryable: true, result: null };
      if (validate(value)) return { retryable: false, result: shared };
      // A coalesced metadata-only hit may be too stale for a live loan lookup; retry via loop so
      // all waiting live-loan callers coalesce onto ONE fresh detail request.
      return { retryable: true, result: null };
    } catch (error) {
      if (error instanceof LocalStop) return { retryable: false, result: localFailure(error) };
      throw error;
    } finally {
      entry.waiters.delete(waiter);
      notifyWaitersEmpty(entry);
    }
  };

  for (let attempt = 0; attempt < 8; attempt++) {
    if (Date.now() >= deadlineMs) return localFailure(new LocalStop("operation_timeout"));
    const existing = pending.get(file);
    if (existing) {
      const outcome = await awaitSharedEntry(existing);
      if (!outcome.retryable) return outcome.result;
      continue;
    }

    const entry = { waiters: new Set(), emptyListeners: new Set(), promise: null };
    const getSharedDeadline = () => {
      let max = 0;
      for (const w of entry.waiters) {
        if (w.deadlineMs > max) max = w.deadlineMs;
      }
      return max;
    };
    getSharedDeadline.onEmpty = (cb) => {
      entry.emptyListeners.add(cb);
      return () => entry.emptyListeners.delete(cb);
    };
    const ownerWaiter = { deadlineMs };
    entry.waiters.add(ownerWaiter);

    const rawPromise = (async () => {
      let stored;
      try {
        stored = JSON.parse(await fs.readFile(file, "utf8"));
      } catch {
        /* cache miss */
      }
      const now = Date.now();
      if (now >= getSharedDeadline()) return localFailure(new LocalStop("operation_timeout"));
      if (
        stored &&
        typeof stored === "object" &&
        !Array.isArray(stored) &&
        stored.identity === identity &&
        typeof stored.expires === "number" &&
        Number.isFinite(stored.expires) &&
        stored.expires > now &&
        stored.value &&
        typeof stored.value === "object" &&
        !Array.isArray(stored.value) &&
        validate(stored.value) &&
        stored.expires === expiresAt(stored.value)
      ) {
        return { ...stored.value, cache: "hit" };
      }

      let value;
      try {
        value = await retrieve(getSharedDeadline);
        if (Date.now() >= getSharedDeadline()) throw new LocalStop("operation_timeout");
        if (!validate(value)) throw new OpacHttpError("Invalid OPAC response structure.");
      } catch (error) {
        if (error instanceof SafetyViolationError) throw error;
        if (error instanceof LocalStop) return localFailure(error);
        const http = error instanceof OpacHttpError;
        const status = http ? error.status : null;
        const retryAt = http ? error.retryAt : null;
        value = {
          error: status ? "OPAC HTTP " + status : sanitizeTransportError(error),
          ...(status ? { status } : {}),
          ...(retryAt ? { rate_limited: true, retry_at_ms: retryAt } : {}),
          fetched_at: new Date(Date.now()).toISOString(),
        };
      }

      const expires = expiresAt(value);
      let temporary;
      let cache = "miss";
      try {
        await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
        temporary = `${file}.${randomUUID()}.tmp`;
        await fs.writeFile(
          temporary,
          JSON.stringify({ identity, expires, value }),
          { flag: "wx", mode: 0o600 }
        );
        await fs.rename(temporary, file);
      } catch {
        cache = "unavailable";
        if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
      }
      return { ...value, cache };
    })();

    // Delete from `pending` inside rawPromise.finally BEFORE awaiting callers resume so that
    // callers looping back after a stale metadata hit coalesce onto a single fresh entry.
    entry.promise = rawPromise.finally(() => {
      if (pending.get(file) === entry) pending.delete(file);
    });
    entry.promise.catch(() => {});
    pending.set(file, entry);

    try {
      const shared = await withinTimeout(
        entry.promise,
        deadlineMs - Date.now(),
        new LocalStop("operation_timeout")
      );
      if (Date.now() >= deadlineMs) return localFailure(new LocalStop("operation_timeout"));
      return shared;
    } catch (error) {
      if (error instanceof LocalStop) return localFailure(error);
      throw error;
    } finally {
      entry.waiters.delete(ownerWaiter);
      notifyWaitersEmpty(entry);
    }
  }
  return localFailure(new LocalStop("operation_timeout"));
}

// Disk entries are untrusted. Each variant has a closed set of keys, including
// nested objects that are copied to public output or used to construct requests.
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonempty = (v) => typeof v === "string" && v.trim().length > 0;
const safeNonempty = (v) => nonempty(v) && sanitizeOpacText(v) === v;
const optional = (test) => (v) => v === undefined || test(v);
const nullableText = (v) => v === null || nonempty(v);
const safeNullableText = (v) => v === null || safeNonempty(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const isBoolean = (v) => typeof v === "boolean";
const listOf = (test) => (v) => Array.isArray(v) && v.every(test);
const amodeCode = (v) => v === "11" || v === "12";
const timestamp = (v) => typeof v === "string" && Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString() === v && Date.parse(v) <= Date.now();

/** @param {object} value @param {Record<string, (x: any) => boolean>} fields */
function matchesShape(value, fields) {
  return isObject(value) && Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
    Object.entries(fields).every(([key, test]) => test(value[key]));
}

function validError(v) {
  if (!matchesShape(v, {
    fetched_at: timestamp, error: nonempty, status: optional(count),
    rate_limited: optional(isBoolean), retry_at_ms: optional(count),
  })) return false;
  if (v.status === undefined) {
    return v.rate_limited === undefined && v.retry_at_ms === undefined &&
      ["OPAC request failed.", "OPAC request timed out.", "OPAC response exceeded size limit."].includes(v.error);
  }
  if (v.status < 300 || v.status > 599 || v.error !== "OPAC HTTP " + v.status) return false;
  if (v.status === 429 || v.retry_at_ms !== undefined || v.rate_limited !== undefined) {
    return [429, 503].includes(v.status) && v.rate_limited === true && v.retry_at_ms > Date.now() &&
      v.retry_at_ms <= Date.parse(v.fetched_at) + MAX_RETRY_AFTER_MS;
  }
  return true;
}

function validNotFound(v) {
  return matchesShape(v, { fetched_at: timestamp, not_found: (x) => x === true, retry: (x) => x === true });
}

const validParsedIsbn = (x) => typeof x === "string" && PARSED_ISBN_PATTERN.test(x);
const validParsedIssn = (x) => typeof x === "string" && PARSED_ISSN_PATTERN.test(x);
const validParsedDatatype = (x) => typeof x === "string" && PARSED_DATATYPE_PATTERN.test(x);
const validParsedNcid = (x) =>
  typeof x === "string" && OPAC_IDENTIFIER_PATTERNS.ncid.test(x) && !unsafeOpacQuery(x);

const biblioShape = {
  bibid: (x) => nonempty(x) && BIBID_PATTERN.test(x) && !unsafeOpacQuery(x),
  amode: amodeCode, record_type: (x) => OPAC_RECORD_TYPES.includes(x),
  title: safeNonempty, title_statement: safeNonempty, author: safeNullableText, material_type: safeNullableText,
  edition: safeNullableText, publication_place: safeNullableText, publisher: safeNullableText,
  publication_year: (x) => x === null || count(x), publication_date: safeNullableText,
  publication_raw: safeNullableText, series: safeNullableText,
  ncid: (x) => x === null || validParsedNcid(x),
};

function validSearchItem(item) {
  return matchesShape(item, {
    ...biblioShape,
    item_id: (x) => x === "opac:" + item.bibid,
    datatype: (x) => x === null || validParsedDatatype(x),
    rank: (x) => count(x) && x > 0,
    isbn: (x) => x === null || validParsedIsbn(x),
    volume_info: optional(safeNonempty),
    source_url: (x) => x === opacPermalinkUrl(item.bibid),
    detail_args: (args) => matchesShape(args, {
      bibid: (x) => x === item.bibid, record_type: (x) => x === item.record_type,
    }),
  }) && item.record_type === (item.amode === "12" ? "serial" : "book");
}

function isValidSearchCacheValue(v, page, perPage) {
  if (Object.hasOwn(v, "error")) return validError(v);
  if (Object.hasOwn(v, "parse_error")) {
    return matchesShape(v, {
      fetched_at: timestamp, total_count: count, failed_rows: count, retry: (x) => x === true,
      parse_error: (x) => [
        "Missing local OPAC search tab.", "OPAC zero count contradicts result rows.",
        "OPAC result row count exceeds expected page size.",
        "No usable rows in a non-empty OPAC search.",
      ].includes(x),
    });
  }
  const start = (page - 1) * perPage + 1;
  if (!matchesShape(v, {
    fetched_at: timestamp, retry: isBoolean, total_count: count, failed_rows: count,
    page: (x) => x === page, per_page: (x) => x === perPage, start: (x) => x === start,
    items: listOf(validSearchItem), returned_count: count, has_next_page: isBoolean,
    next_page: (x) => x === (v.has_next_page ? page + 1 : null),
    warnings: listOf((w) => matchesShape(w, {
      code: (x) => ["PAGE_OUT_OF_RANGE", "PARTIAL_PARSE_FAILURE"].includes(x),
      message: (x) => safeNonempty(x) && !unsafeOpacQuery(x),
      total_count: optional(count), failed_rows: optional(count),
    })),
  })) return false;
  const outOfRange = v.total_count > 0 && start > v.total_count;
  const expectedRows = v.total_count > 0 && !outOfRange ? Math.min(perPage, v.total_count - start + 1) : 0;
  const partial = v.failed_rows > 0;
  const ranksValid =
    v.items.every((item) => item.rank >= start && item.rank <= start + expectedRows - 1) &&
    new Set(v.items.map((item) => item.rank)).size === v.items.length;
  return v.returned_count === v.items.length && v.items.length <= expectedRows &&
    v.items.length + v.failed_rows === expectedRows &&
    new Set(v.items.map((item) => item.bibid)).size === v.items.length &&
    ranksValid &&
    (v.items.length === 0) === (outOfRange || v.total_count === 0) &&
    v.has_next_page === (start + perPage <= v.total_count && page < MAX_PAGE) &&
    v.retry === (partial || outOfRange || v.total_count === 0) &&
    v.warnings.length === Number(partial || outOfRange) &&
    (!outOfRange || (
      v.warnings[0].code === "PAGE_OUT_OF_RANGE" &&
      v.warnings[0].failed_rows === undefined &&
      v.warnings[0].total_count === undefined
    )) &&
    (!partial || (
      v.warnings[0].code === "PARTIAL_PARSE_FAILURE" &&
      v.warnings[0].failed_rows === v.failed_rows &&
      v.warnings[0].total_count === v.total_count
    ));
}

function isValidAmodeCacheValue(v) {
  return validError(v) || validNotFound(v) || matchesShape(v, { fetched_at: timestamp, amode: amodeCode });
}

function validDispStatParams(p) {
  const code = (v) => typeof v === "string" && /^\d{1,32}$/.test(v);
  const optionalCode = (v) => v === "" || code(v);
  return matchesShape(p, {
    endpoint: (x) => x === "/opac/opac_blstat/",
    phasecd: code, hldstat: code, lkcd: code, prlndflg: (x) => ["0", "1", ""].includes(x), blcd: code,
    odrno: optionalCode, bbcd: code, contcd: optionalCode, lang: (x) => x === "0",
    blipkey: (x) => nonempty(x) && BLIPKEY_PATTERN.test(x), addmsg: (x) => x === "返却期限",
  });
}

const locationShape = {
  location: safeNonempty, library: nonempty, call_number: safeNullableText, comments: safeNullableText,
};

function validHolding(h) {
  if (!matchesShape(h, {
    ...locationShape,
    holding_id: safeNonempty, volume: safeNullableText, year_date: optional(safeNonempty),
    barcode: safeNullableText, restriction: safeNullableText,
    online_url: (x) => x === null || (nonempty(x) && sanitizeOnlineUrl(x).url === x),
    is_online: isBoolean, status_script_present: isBoolean, status_script_unparsed: isBoolean,
    static_status_raw: safeNullableText, disp_stat_params: (x) => x === null || validDispStatParams(x),
  })) return false;
  const p = h.disp_stat_params;
  return h.library === classifyLibrary(h.location) &&
    h.is_online === Boolean(h.online_url || h.library === "電子リソース" || p?.lkcd === "5") &&
    (!p || (h.status_script_present && p.blipkey === h.holding_id)) &&
    h.status_script_unparsed === (!p && (h.status_script_present || (!h.is_online && !h.static_status_raw)));
}

function isValidDetailCacheValue(v, bibid, amode, includeLoanStatus) {
  if (validError(v) || validNotFound(v)) return true;
  if (v.bibid !== bibid || v.amode !== amode || v.record_type !== (amode === "12" ? "serial" : "book")) return false;
  if (!matchesShape(v, {
    ...biblioShape,
    fetched_at: timestamp, retry: isBoolean, title_reading: safeNullableText,
    authors: listOf(safeNonempty), isbn: listOf(validParsedIsbn), issn: listOf(validParsedIssn),
    language: safeNullableText, physical_description: safeNullableText, volume_info: safeNullableText,
    frequency: optional(safeNonempty), gmd: optional(safeNonempty), history_notes: optional(listOf(safeNonempty)),
    alternative_titles: listOf(safeNonempty), classifications: listOf(safeNonempty),
    subjects: listOf(safeNonempty), notes: listOf(safeNonempty),
    metadata: (x) => isObject(x) && Object.entries(x).every(([k, entry]) =>
      safeNonempty(k) && (safeNonempty(entry) || listOf(safeNonempty)(entry))
    ),
    holdings: listOf(validHolding),
    serial_holdings: listOf((h) => matchesShape(h, {
      ...locationShape, recent_location: safeNullableText, volumes: safeNullableText, years: safeNullableText,
    }) && h.library === classifyLibrary(h.location)),
    failed_holding_rows: count, unsafe_online_urls_omitted: count,
  })) return false;
  for (const [label, entry] of Object.entries(v.metadata)) {
    if (label.normalize("NFKC").replace(/\s+/g, "") === "書誌ID") {
      const ids = Array.isArray(entry) ? entry : [entry];
      if (ids.length === 0 || ids.some((id) => id !== bibid)) return false;
    }
  }
  // The detail page supplies mutable blstat parameters as well as static status.
  // Its 30-minute lifetime is only sufficient for metadata-only requests.
  return v.retry === (v.failed_holding_rows > 0) &&
    (!includeLoanStatus || !v.holdings.some((h) => !h.is_online) ||
      Date.now() - Date.parse(v.fetched_at) < OPAC_CACHE_TTLS.loan_status_ms);
}

function isValidBlstatCacheValue(v) {
  return validError(v) || matchesShape(v, {
    fetched_at: timestamp, status_html: (x) => validateBlstatHtml(x).valid,
  });
}

export function classifyLibrary(location) {
  const text = collapseSpaces(location);
  if (!text) return "その他";
  if (/電子ジャーナル|電子ブック|オンライン/i.test(text)) return "電子リソース";
  for (const [prefix, library] of LOCATION_LIBRARY_PREFIXES) {
    if (text.startsWith(prefix)) return library;
  }
  if (/市ヶ谷田町|田町/.test(text)) return "市ヶ谷田町閲覧室";
  if (/市ヶ谷/.test(text)) return "市ヶ谷図書館";
  if (/多摩/.test(text)) return "多摩図書館";
  if (/小金井/.test(text)) return "小金井図書館";
  if (/法科大学院|法科院/.test(text)) return "法科大学院";
  if (/資料室/.test(text)) return "学部資料室";
  if (/研究所/.test(text)) return "研究所";
  return "その他";
}

export function parseTitleStatement(raw) {
  const title_statement = collapseSpaces(raw);
  if (!title_statement) {
    return { title: "", author: null, title_statement: "" };
  }
  const slashIdx = title_statement.indexOf(" / ");
  if (slashIdx === -1) {
    return { title: title_statement, author: null, title_statement };
  }
  const title = title_statement.slice(0, slashIdx).trim();
  const author = title_statement.slice(slashIdx + 3).trim() || null;
  return { title: title || title_statement, author, title_statement };
}

function extractPublicationYear(text) {
  if (!text) return null;
  const match = String(text).normalize("NFKC").match(/(?:^|[^0-9])(1[0-9]{3}|20[0-9]{2})(?=$|[^0-9])/);
  return match ? Number(match[1]) : null;
}

export function parsePublicationString(raw, { isSerial = false } = {}) {
  const publication_raw = collapseSpaces(raw);
  if (!publication_raw) {
    return {
      edition: null,
      volume_info: null,
      publication_place: null,
      publisher: null,
      publication_date: null,
      publication_year: null,
      series: null,
      publication_raw: "",
    };
  }

  let edition = null;
  let volume_info = null;
  let series = null;
  const areas = publication_raw.split(/\s*\.\s+-\s+/).map((part) => part.trim()).filter(Boolean);

  if (areas.length > 1) {
    const last = areas[areas.length - 1];
    if (last.startsWith("(") && last.endsWith(")")) {
      series = last.slice(1, -1).trim() || null;
      areas.pop();
    }
  }

  const pubIdx = areas.findIndex((area) => area.includes(":"));
  let pubArea = "";
  if (pubIdx !== -1) {
    const leadingAreas = areas.slice(0, pubIdx);
    for (const lead of leadingAreas) {
      if (isSerial || /^(?:Vol\.|No\.|第?\d+[巻号]|[\d.-]+\s*\(\d{4})/i.test(lead)) {
        volume_info = volume_info ? `${volume_info} ; ${lead}` : lead;
      } else if (!edition) {
        edition = lead;
      } else if (!volume_info) {
        volume_info = lead;
      }
    }
    pubArea = areas[pubIdx];
  } else if (areas.length === 1) {
    pubArea = areas[0];
  } else if (areas.length > 1) {
    const lead = areas[0];
    if (isSerial || /^(?:Vol\.|No\.|第?\d+[巻号]|[\d.-]+\s*\(\d{4})/i.test(lead)) {
      volume_info = lead;
    } else {
      edition = lead;
    }
    pubArea = areas[areas.length - 1];
  }

  let publication_place = null;
  let publisher = null;
  let publication_date = null;

  const colonIdx = pubArea.indexOf(":");
  let rest = pubArea;
  if (colonIdx !== -1) {
    publication_place = pubArea.slice(0, colonIdx).trim() || null;
    rest = pubArea.slice(colonIdx + 1).trim();
  }

  const commaIdx = rest.lastIndexOf(",");
  if (commaIdx !== -1) {
    const candidatePublisher = rest.slice(0, commaIdx).trim();
    const candidateDate = rest.slice(commaIdx + 1).trim();
    if (extractPublicationYear(candidateDate) !== null || /\d{4}|n\.d\.|刊年不明/i.test(candidateDate)) {
      publisher = candidatePublisher || null;
      publication_date = candidateDate || null;
    } else {
      publisher = rest.trim() || null;
    }
  } else {
    publisher = rest.trim() || null;
  }

  return {
    edition,
    volume_info,
    publication_place,
    publisher,
    publication_date,
    publication_year: extractPublicationYear(publication_date),
    series,
    publication_raw,
  };
}

function validateTextInput(field, value, maxLength = 200) {
  if (typeof value !== "string") {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${field} must be a string.`);
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${field} contains disallowed control characters.`);
  }
  if (value.length > maxLength) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${field} must be at most ${maxLength} characters.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${field} must be a non-empty string.`);
  }
  if (unsafeOpacQuery(trimmed)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${field} must not contain URLs or credentials.`);
  }
  return trimmed;
}

// Shared with the MCP input schema. Hyphens may separate digits, never pad an ID.
export const OPAC_IDENTIFIER_PATTERNS = Object.freeze({
  isbn: /^(?:\d(?:-?\d){3,11}|\d(?:-?\d){8}-?[Xx]|9-?7-?[89](?:-?\d){10})$/,
  issn: /^\d{4}-?\d{3}[\dXx]$/,
  ncid: /^[A-Za-z0-9]{4,32}$/,
});

function normalizeIdentifier(field, raw) {
  if (typeof raw !== "string" || !OPAC_IDENTIFIER_PATTERNS[field].test(raw)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid OPAC " + field.toUpperCase() + " format.");
  }
  const compact = raw.replace(/-/g, "").toUpperCase();
  if (unsafeOpacQuery(raw) || unsafeOpacQuery(compact)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${field} must not contain URLs or credentials.`);
  }
  if (field === "ncid" || (field === "isbn" && ![10, 13].includes(compact.length))) return compact;

  const isbn13 = compact.length === 13;
  const sum = [...compact].reduce((total, char, i) => {
    const weight = isbn13 ? (i % 2 ? 3 : 1) : compact.length - i;
    return total + weight * (char === "X" ? 10 : Number(char));
  }, 0);
  if (sum % (isbn13 ? 10 : 11) !== 0) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid " + field.toUpperCase() + " check digit.");
  }
  return compact;
}

/**
 * Validate search arguments and build the deterministic read-only OPAC search URL.
 */
export function buildOpacSearchUrl(args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "OPAC search arguments must be an object.");
  }

  const clauses = [];
  for (const [field, con] of TEXT_FIELD_SPECS) {
    const raw = args[field];
    if (raw === undefined) continue;
    let value;
    if (Object.hasOwn(OPAC_IDENTIFIER_PATTERNS, field)) {
      value = normalizeIdentifier(field, raw);
    } else if (field === "call_number") {
      value = validateTextInput("call_number", raw, 100);
    } else {
      value = validateTextInput(field, raw, 200);
    }
    clauses.push({ field, con, value });
  }

  if (clauses.length === 0) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Provide at least one search field (query, title, author, publisher, isbn, issn, subject, call_number, or ncid)."
    );
  }
  if (clauses.length > 3) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "At most 3 text search fields can be combined in a single OPAC search."
    );
  }

  const { library, material_type, year_from, year_to, sort = "relevance", page = 1, per_page = 20 } = args;

  if (library !== undefined && (typeof library !== "string" || !OPAC_LIBRARIES.includes(library))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "library must match an official OPAC library filter.");
  }
  if (
    material_type !== undefined &&
    (typeof material_type !== "string" || !Object.hasOwn(OPAC_MATERIAL_TYPES, material_type))
  ) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "material_type must be a supported OPAC material type.");
  }
  if (year_from !== undefined && (!Number.isInteger(year_from) || year_from < 1000 || year_from > 2099)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "year_from must be an integer between 1000 and 2099.");
  }
  if (year_to !== undefined && (!Number.isInteger(year_to) || year_to < 1000 || year_to > 2099)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "year_to must be an integer between 1000 and 2099.");
  }
  if (year_from !== undefined && year_to !== undefined && year_from > year_to) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "year_from must be less than or equal to year_to.");
  }
  if (typeof sort !== "string" || !Object.hasOwn(OPAC_SORT_OPTIONS, sort)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "sort must be a supported OPAC sort key.");
  }
  if (!Number.isInteger(per_page) || !OPAC_PER_PAGE_OPTIONS.includes(per_page)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "per_page must be 20, 50, or 100.");
  }
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `page must be an integer between 1 and ${MAX_PAGE}.`);
  }

  const start = (page - 1) * per_page + 1;
  const params = new URLSearchParams({
    lang: "0",
    amode: "2",
    cmode: "0",
    smode: "1",
  });

  // OPAC's con1_exp supports "all", whereas con2_exp and con3_exp do not.
  // TEXT_FIELD_SPECS lists "query" ("all") first so it always occupies slot 1.
  clauses.forEach((clause, idx) => {
    const slot = idx + 1;
    if (slot > 1) params.set(`op${slot}_exp`, "AND");
    params.set(`kywd${slot}_exp`, clause.value);
    params.set(`con${slot}_exp`, clause.con);
  });

  if (material_type !== undefined) {
    params.append("file_exp[]", OPAC_MATERIAL_TYPES[material_type].code);
  }
  if (library !== undefined) {
    params.append("dpmc_exp[]", library);
  }
  if (year_from !== undefined) params.set("year1_exp", String(year_from));
  if (year_to !== undefined) params.set("year2_exp", String(year_to));

  params.set("sort_exp", OPAC_SORT_OPTIONS[sort].code);
  params.set("disp_exp", String(per_page));
  if (start > 1) params.set("start", String(start));

  return {
    url: `${OPAC_SEARCH_URL}?${params}`,
    page,
    per_page,
    start,
  };
}

function extractEmbeddedIsbns(html) {
  const isbnByBibid = new Map();
  const match = html.match(/img_out_link_list_all\(\s*'[^']*'\s*,\s*'(\[[\s\S]*?\])'\s*,/);
  if (!match) return isbnByBibid;
  try {
    const batches = JSON.parse(match[1]);
    for (const batch of batches) {
      if (!Array.isArray(batch)) continue;
      for (const entry of batch) {
        if (entry?.bibid && typeof entry.isbn === "string") {
          const cleaned = entry.isbn.trim().normalize("NFKC").replace(/-/g, "").toUpperCase();
          if (PARSED_ISBN_PATTERN.test(cleaned)) {
            isbnByBibid.set(String(entry.bibid), cleaned);
          }
        }
      }
    }
  } catch {
    /* optional cover metadata */
  }
  return isbnByBibid;
}

export function parseOpacSearchHtml(html, { page = 1, per_page = 20 } = {}) {
  const $ = load(html);
  const start = (page - 1) * per_page + 1;
  const $scope = $("#list_tabs_0");
  if ($scope.length !== 1) {
    return { parse_error: "Missing local OPAC search tab.", total_count: 0, failed_rows: 0, retry: true };
  }
  const listRows = $scope.find("ul.result-list > li");
  const sortText = collapseSpaces($scope.find(".sort-section").first().text()).normalize("NFKC");
  const countMatch = sortText.match(/該当件数\s*[:：]\s*([\d,]+)\s*件/);
  if (!countMatch) {
    const scopeHtml = $scope.html() || "";
    if (!scopeHtml.includes("search_none_msg_0") || !scopeHtml.includes("該当する資料が学内に見つかりません")) {
      throw new OpacHttpError("Unrecognized OPAC search response.");
    }
  }
  const total_count = countMatch ? Number(countMatch[1].replace(/,/g, "")) : 0;
  if (total_count === 0 && listRows.length > 0) {
    return {
      parse_error: "OPAC zero count contradicts result rows.",
      total_count,
      failed_rows: listRows.length,
      retry: true,
    };
  }
  if (total_count > 0 && start > total_count) {
    return {
      total_count,
      page,
      per_page,
      start,
      returned_count: 0,
      has_next_page: false,
      next_page: null,
      items: [],
      failed_rows: 0,
      warnings: [
        {
          code: "PAGE_OUT_OF_RANGE",
          message: `Requested page ${page} (start=${start}) exceeds total_count=${total_count}.`,
        },
      ],
    };
  }

  const isbnByBibid = extractEmbeddedIsbns(html);
  const items = [];
  const seenBibids = new Set();
  const seenRanks = new Set();
  const expectedRows = total_count > 0 ? Math.min(per_page, total_count - start + 1) : 0;
  if (total_count > 0 && listRows.length > expectedRows) {
    return {
      parse_error: "OPAC result row count exceeds expected page size.",
      total_count,
      failed_rows: listRows.length,
      retry: true,
    };
  }
  let failed_rows = Math.max(0, expectedRows - listRows.length);

  listRows.each((rowIndex, li) => {
    const $li = $(li);
    const titleLink = $li.find(".result-book-title a").first();
    const observedBibids = [];
    let rowInvalid = false;
    $li.find('input[name="list_bibid"]').each((_, input) => {
      observedBibids.push($(input).attr("value") ?? "");
    });
    let rawAmode = null;
    // Policy: every identity link (`.result-book-title a`, `.result-book-cover a`), every
    // parent-series link (`.result-book-publisher a`), and any other anchor carrying `bibid`
    // must resolve to same-origin `/opac/opac_details/` with no userinfo and a single valid
    // `bibid` parameter (duplicate even-identical `bibid` params and missing `href` are rejected).
    $li.find("a").each((_, anchor) => {
      const $anchor = $(anchor);
      const isIdentityContainer = $anchor.closest(".result-book-title, .result-book-cover").length > 0;
      const isPublisherContainer = !isIdentityContainer && $anchor.closest(".result-book-publisher").length > 0;
      const rawHref = $anchor.attr("href");
      if (typeof rawHref !== "string" || !rawHref.trim()) {
        if (isIdentityContainer || isPublisherContainer) rowInvalid = true;
        return;
      }
      let parsed;
      try {
        parsed = new URL(rawHref, OPAC_ORIGIN);
      } catch {
        rowInvalid = true;
        return;
      }
      const linkBibids = parsed.searchParams.getAll("bibid");
      const isSameOriginDetail =
        parsed.origin === OPAC_ORIGIN &&
        !parsed.username &&
        !parsed.password &&
        parsed.pathname === "/opac/opac_details/";

      if (isPublisherContainer) {
        if (isSameOriginDetail && linkBibids.length === 1 && BIBID_PATTERN.test(linkBibids[0])) {
          return; // Legitimate parent-series record link.
        }
        rowInvalid = true;
        return;
      }

      if (isIdentityContainer) {
        if (!isSameOriginDetail || linkBibids.length !== 1 || !BIBID_PATTERN.test(linkBibids[0])) {
          rowInvalid = true;
          return;
        }
        observedBibids.push(linkBibids[0]);
        if (anchor === titleLink[0]) {
          const amodes = parsed.searchParams.getAll("amode");
          if (amodes.length > 1) {
            rowInvalid = true;
            return;
          }
          rawAmode = amodes[0] ?? null;
        }
        return;
      }

      if (linkBibids.length > 0) {
        if (!isSameOriginDetail || linkBibids.length !== 1 || !BIBID_PATTERN.test(linkBibids[0])) {
          rowInvalid = true;
          return;
        }
        observedBibids.push(linkBibids[0]);
      }
    });
    const bookTypes = $li.find(".book-type");
    bookTypes.each((_, el) => {
      for (const match of $(el).text().matchAll(/<([^>]*)>/g)) observedBibids.push(match[1]);
    });
    const bookTypeRaw = collapseSpaces(bookTypes.first().text());
    const bibid = observedBibids[0] ?? "";

    const titleRaw = collapseSpaces(titleLink.text() || $li.find(".result-book-title").first().text());
    const safeTitleRaw = titleRaw ? sanitizeOpacText(titleRaw) : "";
    const { title, author, title_statement } =
      safeTitleRaw === "[REDACTED]"
        ? { title: "[REDACTED]", author: null, title_statement: "[REDACTED]" }
        : parseTitleStatement(safeTitleRaw);

    if (
      rowInvalid ||
      observedBibids.some((id) => id !== bibid) ||
      !BIBID_PATTERN.test(bibid) ||
      unsafeOpacQuery(bibid) ||
      !title_statement ||
      seenBibids.has(bibid)
    ) {
      failed_rows++;
      return;
    }
    seenBibids.add(bibid);

    const rawDatatype = String($li.find('input[name="list_datatype"]').val() || "").trim();
    const datatype = validParsedDatatype(rawDatatype) ? rawDatatype : null;
    const amode =
      rawAmode === "12" || rawAmode === "11"
        ? rawAmode
        : datatype === "20" || datatype === "29"
          ? "12"
          : "11";
    const record_type = amode === "12" ? "serial" : "book";

    const rankMatch = collapseSpaces($li.find(".result-num").first().text()).match(/^(\d+)/);
    const parsedRank = rankMatch ? Number(rankMatch[1]) : NaN;
    let rank = null;
    if (
      Number.isSafeInteger(parsedRank) &&
      parsedRank >= start &&
      parsedRank <= start + expectedRows - 1 &&
      !seenRanks.has(parsedRank)
    ) {
      rank = parsedRank;
    } else if (!seenRanks.has(start + rowIndex) && start + rowIndex <= start + expectedRows - 1) {
      rank = start + rowIndex;
    } else {
      for (let candidate = start; candidate <= start + expectedRows - 1; candidate++) {
        if (!seenRanks.has(candidate)) {
          rank = candidate;
          break;
        }
      }
    }
    if (rank === null) {
      failed_rows++;
      return;
    }
    seenRanks.add(rank);

    const pubRawText = collapseSpaces($li.find(".result-book-publisher").first().text());
    const safePubRawText = pubRawText ? sanitizeOpacText(pubRawText) : "";
    const pub =
      safePubRawText === "[REDACTED]"
        ? {
            edition: null,
            volume_info: null,
            publication_place: null,
            publisher: null,
            publication_date: null,
            publication_year: null,
            series: null,
            publication_raw: "[REDACTED]",
          }
        : parsePublicationString(safePubRawText, { isSerial: record_type === "serial" });
    const ncidMatch = bookTypeRaw.match(/\[([A-Za-z0-9]+)\]/);
    const ncid = ncidMatch && validParsedNcid(ncidMatch[1]) ? ncidMatch[1] : null;
    const material_type =
      sanitizeOptionalText(
        collapseSpaces(
          bookTypeRaw
            .replace(/<[^>]+>/g, "")
            .replace(/\[[^\]]+\]/g, "")
        ) || null
      );

    items.push({
      item_id: `opac:${bibid}`,
      bibid,
      record_type,
      datatype,
      amode,
      material_type,
      rank,
      title: sanitizeOpacText(title),
      title_statement: sanitizeOpacText(title_statement),
      author: sanitizeOptionalText(author),
      edition: sanitizeOptionalText(pub.edition),
      ...(pub.volume_info ? { volume_info: sanitizeOpacText(pub.volume_info) } : {}),
      publication_place: sanitizeOptionalText(pub.publication_place),
      publisher: sanitizeOptionalText(pub.publisher),
      publication_year: pub.publication_year,
      publication_date: sanitizeOptionalText(pub.publication_date),
      series: sanitizeOptionalText(pub.series),
      publication_raw: sanitizeOptionalText(pub.publication_raw || null),
      isbn: isbnByBibid.get(bibid) ?? null,
      ncid,
      source_url: opacPermalinkUrl(bibid),
      detail_args: { bibid, record_type },
    });
  });

  if (total_count > 0 && items.length === 0) {
    return {
      parse_error: "No usable rows in a non-empty OPAC search.",
      total_count,
      failed_rows,
      retry: true,
    };
  }

  const warnings = [];
  if (failed_rows > 0) {
    warnings.push({
      code: "PARTIAL_PARSE_FAILURE",
      failed_rows,
      total_count,
      message: `${failed_rows} search result row(s) could not be parsed cleanly or were missing.`,
    });
  }

  const has_next_page = total_count > 0 && start + per_page - 1 < total_count && page < MAX_PAGE;
  return {
    total_count,
    page,
    per_page,
    start,
    returned_count: items.length,
    has_next_page,
    next_page: has_next_page ? page + 1 : null,
    items,
    failed_rows,
    warnings,
  };
}

export function parseDispStatCall(scriptText) {
  const source = String(scriptText ?? "");
  const callMatch = source.match(/^\s*dispStatName\s*\(\s*('[^']*'(?:\s*,\s*'[^']*'){11,12})\s*\)\s*;?\s*$/);
  if (!callMatch) return null;
  const args = Array.from(callMatch[1].matchAll(/'([^']*)'/g), (match) => match[1]);
  const [
    endpoint,
    phasecd,
    hldstat,
    lkcd,
    blipkey,
    prlndflg,
    blcd,
    odrno,
    bbcd,
    contcd,
    lang,
    addmsg,
  ] = args;
  const params = {
    endpoint,
    phasecd,
    hldstat,
    lkcd,
    blipkey,
    prlndflg,
    blcd,
    odrno,
    bbcd,
    contcd,
    lang: lang || "0",
    addmsg: safeDecodeURIComponent(addmsg || "%E8%BF%94%E5%8D%B4%E6%9C%9F%E9%99%90"),
  };
  return validDispStatParams(params) ? params : null;
}

function buildBlstatUrl(params) {
  const qs = new URLSearchParams({
    lang: params.lang,
    phasecd: params.phasecd,
    hldstat: params.hldstat,
    lkcd: params.lkcd,
    blipkey: params.blipkey,
    prlndflg: params.prlndflg,
    blcd: params.blcd,
    odrno: params.odrno,
    bbcd: params.bbcd,
    contcd: params.contcd,
    addmsg: params.addmsg,
  });
  return `${OPAC_BLSTAT_URL}?${qs}`;
}

/**
 * Validate a live `/opac/opac_blstat/` HTTP 200 payload before treating it as authoritative.
 * Rejects 0-byte responses, ASCII-whitespace-only blanks, full HTML documents, and error/login pages.
 */
export function validateBlstatHtml(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    return { valid: false, reason: "Empty OPAC holding status response." };
  }
  if (/[<>]/.test(raw.replace(/<br\s*\/?>/gi, ""))) {
    return { valid: false, reason: "Unexpected markup in OPAC holding status response." };
  }
  // Hosei OPAC explicitly returns a full-width space ("\u3000") for an available on-shelf copy.
  if (/^[ \t\r\n]*\u3000[ \t\r\n]*$/.test(raw)) {
    return { valid: true, isAvailableBlank: true, lines: [], availability: "available" };
  }
  if (/^[ \t\r\n]*$/.test(raw)) {
    return { valid: false, reason: "Blank ASCII-only OPAC holding status response." };
  }

  const lines = raw
    .replace(/<br\s*\/?>/gi, "\n")
    .split("\n")
    .map((line) => collapseSpaces(line))
    .filter(Boolean);

  if (lines.length === 0) {
    return { valid: false, reason: "OPAC holding status response contained no readable text." };
  }

  const joined = lines.join(" ").normalize("NFKC");
  const availability = joined.length <= MAX_BLSTAT_TEXT_LENGTH && parseStatusText(joined);
  if (!availability) {
    return { valid: false, reason: "Unrecognized or error OPAC holding status response." };
  }
  return { valid: true, isAvailableBlank: false, lines, availability };
}

// Recognize the entire response. A valid first line cannot vouch for an unknown second line.
function parseStatusText(text) {
  const status = text.replace(RESERVATION_SUFFIX, "");
  if (/^(?:配架中|貸出可|利用可)$/.test(status)) return "available";
  if (/^(?:禁帯出|館内利用|貸出不可|貸出禁止)$/.test(status)) return "in_library_only";
  if (/^(?:製本中|修理中|整理中|点検中|調査中|所在不明|紛失)$/.test(status)) return "other";

  const main = status.match(/^(貸出中|取置中|予約棚|回送中|移動中|予約中)/);
  if (!main) return null;
  let tail = status.slice(main[0].length);
  if (main[0] !== "貸出中") {
    tail = tail.replace(/^\s*\((?:市ヶ谷(?:田町)?|多摩|小金井|法科大学院|学部資料室|研究所)(?:図書館|閲覧室)?\)/, "");
  }
  while (tail) {
    const date = tail.match(DEADLINE_SUFFIX);
    if (!date) return null;
    tail = tail.slice(date[0].length);
  }
  return main[0] === "貸出中" ? "checked_out" : "on_hold";
}

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function extractDueDate(text) {
  const normalized = String(text ?? "").normalize("NFKC");
  // Match each label together with its own date in either OPAC order.
  const deadline = [...normalized.matchAll(new RegExp(LABELED_DATE.source, "g"))]
    .find(([pair]) => pair.includes("返却期限"));
  const match = deadline?.[0].match(/(20\d{2})[./-](\d{1,2})[./-](\d{1,2})/);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (!isValidCalendarDate(y, m, d)) return null;
  return `${String(y)}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function extractReservationCount(text) {
  const match = String(text ?? "")
    .normalize("NFKC")
    .match(/予約\s*(?:[:：]|[\(（])?\s*(\d+)\s*(?:人|件)?\s*[\)）]?/);
  return match ? Number(match[1]) : 0;
}

export function classifyLoanStatus({
  statusRaw = null,
  restriction = null,
  isOnline = false,
  statusFetched = false,
} = {}) {
  const normalizedRestriction = restriction ? String(restriction).normalize("NFKC") : "";

  if (isOnline) {
    const cleaned =
      statusRaw === null || statusRaw === undefined
        ? null
        : collapseSpaces(String(statusRaw).replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " "));
    return {
      availability: "online",
      status_text: cleaned && cleaned !== "－" && cleaned !== "-" ? cleaned : "オンライン",
      status_raw: cleaned ?? "－",
      due_date: null,
      reservation_count: null,
    };
  }

  if (!statusFetched) {
    return {
      availability: "unknown",
      status_text: "未確認",
      status_raw: null,
      due_date: null,
      reservation_count: null,
    };
  }

  const check = validateBlstatHtml(statusRaw);
  if (!check.valid) {
    return {
      availability: "unknown",
      status_text: "状態取得エラー",
      status_raw: null,
      due_date: null,
      reservation_count: null,
      status_error: check.reason,
    };
  }

  const cleanedRaw = check.lines.join(" ");
  let { availability } = check;
  let status_text = cleanedRaw || "貸出可能（配架中）";
  if (availability === "available" && /禁帯出|館内利用|貸出不可|貸出禁止/.test(normalizedRestriction)) {
    availability = "in_library_only";
    status_text = cleanedRaw ? restriction + "（OPAC表示: " + cleanedRaw + "）" : restriction;
  }
  return {
    availability,
    status_text,
    status_raw: cleanedRaw,
    due_date: availability === "checked_out" ? extractDueDate(cleanedRaw) : null,
    reservation_count: extractReservationCount(cleanedRaw),
  };
}

export function sanitizeOnlineUrl(rawHref) {
  if (typeof rawHref !== "string" || !rawHref.trim()) return { url: null, unsafe: false };
  let parsed;
  try {
    parsed = new URL(rawHref.trim());
  } catch {
    return { url: null, unsafe: true };
  }

  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return { url: null, unsafe: true };
  }

  const host = parsed.hostname.replace(/\.+$/, "");
  if (!host) return { url: null, unsafe: true };
  const pathname = decodedForInspection(parsed.pathname);
  const parameters = decodedForInspection(parsed.search + parsed.hash);
  if (
    /(?:^|\.)(?:opac\.lib|idp)\.hosei\.ac\.jp$/i.test(host) ||
    pathname === null || parameters === null ||
    /\/\/(?:[\w-]+\.)*idp\.hosei\.ac\.jp\.?(?:[/:?#]|$)/i.test(pathname + parameters) ||
    containsCredentials(pathname) || containsCredentials(parameters)
  ) {
    return { url: null, unsafe: true };
  }

  const normalizedPath = path.posix.normalize(pathname.replace(/\\/g, "/"));
  if (FORBIDDEN_OPAC_PATH_PATTERNS.some((pattern) => pattern.test(normalizedPath))) {
    return { url: null, unsafe: true };
  }
  for (const segment of normalizedPath.split(/[/?#;&,]/)) {
    const eqIndex = segment.search(/[:=]/);
    if (eqIndex > 0 && SENSITIVE_PARAM_PATTERN.test(segment.slice(0, eqIndex).trim())) {
      return { url: null, unsafe: true };
    }
  }
  for (const key of new URLSearchParams(parameters.replace(/^[?#]/, "").replace(/[?#;]/g, "&")).keys()) {
    if (SENSITIVE_PARAM_PATTERN.test(key)) return { url: null, unsafe: true };
  }

  parsed.hostname = host;
  if (redactText(parsed.href) !== parsed.href) {
    return { url: null, unsafe: true };
  }
  return { url: parsed.href, unsafe: false };
}

function extractCellLines($, $td) {
  const cloned = $td.clone();
  cloned.find("script, style, img").remove();
  cloned.find("br").replaceWith("\n");
  return cloned
    .text()
    .split("\n")
    .map((line) => collapseSpaces(line))
    .filter(Boolean);
}

function extractIdentifiers(lines, pattern = PARSED_ISBN_PATTERN) {
  const values = [];
  for (const line of lines) {
    for (const token of line.normalize("NFKC").split(/[;；,\s]+/)) {
      const cleaned = token.replace(/^(?:ISBN|ISSN|XISBN)[:：]/i, "").replace(/-/g, "").toUpperCase();
      if (pattern.test(cleaned) && !values.includes(cleaned)) {
        values.push(cleaned);
      }
    }
  }
  return values;
}

export function parseOpacDetailHtml(html, { bibid, amode = "11" } = {}) {
  const $ = load(html);
  const heading = $("h2.book-title").first();
  if (!heading.length) {
    const bodyText = collapseSpaces($("body").text());
    if (/書誌が削除されています|該当する資料がありません|データが存在しません/.test(bodyText)) {
      return { not_found: true };
    }
    throw new OpacHttpError("Unrecognized OPAC detail response.");
  }

  const kanaSpans = heading
    .find(".book-title-kana")
    .toArray()
    .map((el) => collapseSpaces($(el).text()))
    .filter(Boolean);

  let material_type = null;
  let title_reading = null;
  for (const spanText of kanaSpans) {
    const categoryMatch = spanText.match(/^[＜<](.+)[＞>]$/);
    if (categoryMatch && !material_type) {
      material_type = categoryMatch[1].trim();
    } else if (!title_reading) {
      title_reading = spanText;
    }
  }

  const trdNode = heading.find(".book-title-trd").first();
  const rawTitleSource = collapseSpaces(
    trdNode.length
      ? trdNode.text()
      : heading.clone().find(".book-title-kana, #PTBL, .ptbl_list").remove().end().text()
  );
  const safeTitleSource = rawTitleSource ? sanitizeOpacText(rawTitleSource) : "";
  const { title, author, title_statement } =
    safeTitleSource === "[REDACTED]"
      ? { title: "[REDACTED]", author: null, title_statement: "[REDACTED]" }
      : parseTitleStatement(safeTitleSource);

  if (!title) {
    throw new OpacHttpError("OPAC detail title missing.");
  }

  const ptblRaw = collapseSpaces(heading.find("#PTBL, .ptbl_list").first().text());
  const seriesFromHeading =
    ptblRaw.startsWith("(") && ptblRaw.endsWith(")") ? ptblRaw.slice(1, -1).trim() || null : ptblRaw || null;

  const metadata = {};
  let publication_raw = "";
  let edition = null;
  let language = null;
  let physical_description = null;
  let volume_info = null;
  let frequency = null;
  let ncid = null;
  let gmd = null;
  const reportedBibids = [];
  const isbn = [];
  const issn = [];
  const authors = [];
  const alternative_titles = [];
  const classifications = [];
  const subjects = [];
  const notes = [];
  const history_notes = [];

  $("table.book-detail-table tr").each((_, tr) => {
    const $th = $(tr).children("th").first();
    const $td = $(tr).children("td").first();
    if (!$th.length || !$td.length) return;
    const thClass = collapseSpaces($th.attr("class")).toUpperCase();
    const label = $th.text().replace(/[\u00a0\u3000\s]+/g, "").trim();
    const lines = extractCellLines($, $td);
    if (label && lines.length) {
      const safeLabel = sanitizeOpacText(label);
      const safeLines = lines.map(sanitizeOpacText);
      metadata[safeLabel] = safeLines.length === 1 ? safeLines[0] : safeLines;
    }

    if (thClass === "PUBLICATION" || label === "出版情報") {
      publication_raw = lines.join(" ");
    } else if (thClass === "EDITION" || label === "版") {
      edition = lines.join(" ") || null;
    } else if (thClass === "BBISBN" || label === "ISBN") {
      for (const code of extractIdentifiers(lines, PARSED_ISBN_PATTERN)) {
        if (!isbn.includes(code)) isbn.push(code);
      }
    } else if (thClass === "BBISSN" || label === "ISSN") {
      for (const code of extractIdentifiers(lines, PARSED_ISSN_PATTERN)) {
        if (!issn.includes(code)) issn.push(code);
      }
    } else if (thClass === "NCID" || label === "NCID") {
      const rawNcid = lines[0]?.trim() ?? null;
      ncid = validParsedNcid(rawNcid) ? rawNcid : null;
    } else if (thClass === "LANGUAGE" || label === "本文言語") {
      language = lines.join(" ") || null;
    } else if (thClass === "PHYS" || label === "大きさ") {
      physical_description = lines.join(" ") || null;
    } else if (thClass === "BBVOLG" || thClass === "BBVOL" || label === "巻冊次" || label === "巻次年月次") {
      volume_info = lines.join("\n") || null;
    } else if (thClass === "BBFREQ" || label === "刊行頻度") {
      frequency = lines.join(" ") || null;
    } else if (thClass === "BBGMD" || label === "資料種別") {
      gmd = lines.join(" ") || null;
    } else if (thClass === "AHDNG" || label === "著者標目") {
      authors.push(...lines);
    } else if (thClass === "BBVT" || label === "別書名") {
      alternative_titles.push(...lines);
    } else if (thClass === "BBCLS" || label === "分類") {
      classifications.push(...lines);
    } else if (thClass === "BBSUBJECT" || label === "件名") {
      subjects.push(...lines);
    } else if (thClass === "BBNOTE" || label === "一般注記") {
      notes.push(...lines);
    } else if (thClass === "BBBHK" || label === "変遷注記") {
      history_notes.push(...lines);
    } else if (thClass === "BBBIBID" || label === "書誌ID") {
      for (const idLine of lines) {
        if (idLine) reportedBibids.push(idLine);
      }
    }
  });

  // Require an explicit, unambiguous bibid on the detail page matching the requested bibid.
  const uniqueReportedBibids = [...new Set(reportedBibids)];
  if (uniqueReportedBibids.length === 0 || !BIBID_PATTERN.test(uniqueReportedBibids[0])) {
    return { bibid_missing: true, expected_bibid: bibid ?? null };
  }
  if (uniqueReportedBibids.length > 1 || (bibid && uniqueReportedBibids[0] !== bibid)) {
    return {
      bibid_mismatch: true,
      expected_bibid: bibid ?? null,
      reported_bibid: uniqueReportedBibids.join(","),
    };
  }
  const reportedBibid = uniqueReportedBibids[0];

  if (isbn.length === 0 && volume_info && sanitizeOpacText(volume_info) !== "[REDACTED]") {
    for (const match of volume_info.normalize("NFKC").matchAll(/\bISBN\s*[:：]\s*([0-9Xx-]{8,17})/gi)) {
      const code = match[1].replace(/-/g, "").toUpperCase();
      if (PARSED_ISBN_PATTERN.test(code) && !isbn.includes(code)) isbn.push(code);
    }
  }

  const resolvedAmode = String(amode) === "12" ? "12" : "11";
  const record_type = resolvedAmode === "12" ? "serial" : "book";
  const safePublicationRaw = publication_raw ? sanitizeOpacText(publication_raw) : "";
  const pub =
    safePublicationRaw === "[REDACTED]"
      ? {
          edition: null,
          volume_info: null,
          publication_place: null,
          publisher: null,
          publication_date: null,
          publication_year: null,
          series: null,
          publication_raw: "[REDACTED]",
        }
      : parsePublicationString(safePublicationRaw, { isSerial: record_type === "serial" });
  const holdings = [];
  const serial_holdings = [];
  let failed_holding_rows = 0;
  let unsafe_online_urls_omitted = 0;

  const isHeaderRow = ($tr) => {
    const ths = $tr.children("th");
    const tds = $tr.children("td");
    if (ths.length > 0 && tds.length === 0) return true;
    if (ths.length > 0 && tds.length > 0 && !$tr.children("td.LOCATION").length &&
        /^(?:所蔵館|配置場所|配架場所|請求記号|資料ID|バーコード|状態|巻号|年次|所蔵巻|所蔵年次|備考|コメント|location|call\s*no|barcode|status|condition|volume|year|comment)/i.test(
          collapseSpaces(ths.first().text()).normalize("NFKC")
        )) {
      return true;
    }
    if (tds.length >= 2) {
      const texts = tds.toArray().map((td) => collapseSpaces($(td).text()).normalize("NFKC")).filter(Boolean);
      const headerLabelRe = /^(?:所蔵館|配置場所|配架場所|請求記号|資料ID|資料番号|図書ID|書誌ID|蔵書番号|登録番号|バーコード|状態|貸出状況|利用条件|利用注記|貸出区分|種別|区分|資料種別|所蔵|巻号|巻次|年次|所蔵巻|所蔵年次|最新配架場所|備考|コメント|オンライン|url|location|call\s*no\.?|barcode|status|condition|restriction|volumes?|years?|comments?|online|holdings?)$/i;
      const hasLocationLabel = texts.some((t) => /^(?:配置場所|配架場所|所蔵館|location)$/i.test(t));
      const hasDetailLabel = texts.some((t) => /^(?:請求記号|資料番号|バーコード|状態|貸出状況|巻号|所蔵巻|call\s*no\.?|barcode|status|condition|volumes?)$/i.test(t));
      if (hasLocationLabel && hasDetailLabel && texts.every((t) => headerLabelRe.test(t))) return true;
    }
    return false;
  };

  const getClassTokens = ($el) =>
    new Set(collapseSpaces($el.attr("class")).toUpperCase().split(/\s+/).filter(Boolean));

  $("table.library-info-table2, table.volumes-list-table").each((_, table) => {
    const $table = $(table);
    const headerRow = $table.find("tr").filter((__, tr) => $(tr).children("th").length > 0).first();
    const headerClasses = new Set(
      headerRow.find("th").toArray().flatMap((th) => [...getClassTokens($(th))])
    );
    const isSerialSummary =
      $table.hasClass("library-info-table2") &&
      headerClasses.has("VOLUMES") &&
      headerClasses.has("YEAR") &&
      !headerClasses.has("BARCODE") &&
      !headerClasses.has("CONDITION");

    $table.find("tr").each((__, tr) => {
      const $tr = $(tr);
      // Skip header rows and responsive accordion summary rows (single td linking to #collapse-*).
      if (isHeaderRow($tr)) return;
      const tds = $tr.children("td");
      if (tds.length === 0) return;
      if (tds.length === 1 && tds.first().find('a[href^="#collapse"]').length > 0) return;

      const $locationTd = $tr.children("td.LOCATION").first();
      const rawLocation = collapseSpaces($locationTd.text());
      if (!$locationTd.length || !rawLocation) {
        failed_holding_rows++;
        return;
      }
      const location = sanitizeOpacText(rawLocation);
      const library = classifyLibrary(location);

      const rowClasses = new Set(tds.toArray().flatMap((td) => [...getClassTokens($(td))]));
      const isAggregatedSerial =
        isSerialSummary ||
        (headerClasses.size === 0 &&
          $table.hasClass("library-info-table2") &&
          resolvedAmode === "12" &&
          rowClasses.has("VOLUMES") &&
          rowClasses.has("YEAR") &&
          !rowClasses.has("BARCODE") &&
          !rowClasses.has("CONDITION"));

      if (isAggregatedSerial) {
        serial_holdings.push({
          library,
          location,
          recent_location: sanitizeOptionalText(cleanOptionalText($tr.children("td.ZLOPTCD02").first().text())),
          volumes: sanitizeOptionalText(cleanOptionalText($tr.children("td.VOLUMES").first().text())),
          years: sanitizeOptionalText(cleanOptionalText($tr.children("td.YEAR").first().text())),
          call_number: sanitizeOptionalText(cleanOptionalText($tr.children("td.CALLNO").first().text())),
          comments: sanitizeOptionalText(cleanOptionalText($tr.children("td.COMMENT, td.COMMENTS").first().text())),
        });
        return;
      }

      const rawOnlineHref = $tr.children("td.ONLINE").find("a[href]").first().attr("href") || "";
      const sanitizedLink = sanitizeOnlineUrl(rawOnlineHref);
      if (sanitizedLink.unsafe) {
        unsafe_online_urls_omitted++;
      }
      const online_url = sanitizedLink.url;

      const volume = sanitizeOptionalText(cleanOptionalText($tr.children("td.VOLUME, td.VOLUMES").first().text()));
      const year_date = sanitizeOptionalText(cleanOptionalText($tr.children("td.YEARDATE").first().text()));
      const call_number = sanitizeOptionalText(cleanOptionalText($tr.children("td.CALLNO").first().text()));
      const barcode = sanitizeOptionalText(cleanOptionalText($tr.children("td.BARCODE").first().text()));
      const restriction = sanitizeOptionalText(cleanOptionalText($tr.children("td.RESTRICTION").first().text()));
      const comments = sanitizeOptionalText(cleanOptionalText($tr.children("td.COMMENTS, td.COMMENT").first().text()));

      const $condTd = $tr.children("td.CONDITION").first();
      const scripts = $condTd.find("script");
      const dispStatParams = scripts.length === 1 ? parseDispStatCall(scripts.text()) : null;
      const staticCondition = sanitizeOpacText(collapseSpaces($condTd.clone().find("script").remove().end().text()));
      const isOnline = Boolean(
        online_url ||
          library === "電子リソース" ||
          /電子ジャーナル|電子ブック|オンライン/i.test(location) ||
          dispStatParams?.lkcd === "5"
      );
      const status_script_unparsed = !dispStatParams && (scripts.length > 0 || (!isOnline && !staticCondition));
      const holding_id = dispStatParams?.blipkey || barcode || `${library}:${holdings.length + 1}`;

      holdings.push({
        holding_id,
        library,
        location,
        volume,
        ...(year_date ? { year_date } : {}),
        call_number,
        barcode,
        restriction,
        comments,
        online_url,
        is_online: isOnline,
        status_script_present: scripts.length > 0,
        status_script_unparsed,
        static_status_raw: staticCondition || null,
        disp_stat_params: dispStatParams,
      });
    });
  });

  const safeAuthors = authors.map(sanitizeOpacText);
  return {
    bibid: reportedBibid,
    record_type,
    amode: resolvedAmode,
    material_type: sanitizeOptionalText(material_type),
    title: sanitizeOpacText(title),
    title_reading: sanitizeOptionalText(title_reading),
    title_statement: sanitizeOpacText(title_statement),
    author: sanitizeOptionalText(author) || (safeAuthors.length ? safeAuthors.join(" ; ") : null),
    authors: safeAuthors,
    edition: sanitizeOptionalText(edition || pub.edition),
    publication_place: sanitizeOptionalText(pub.publication_place),
    publisher: sanitizeOptionalText(pub.publisher),
    publication_year: pub.publication_year,
    publication_date: sanitizeOptionalText(pub.publication_date),
    publication_raw: sanitizeOptionalText(pub.publication_raw || null),
    series: sanitizeOptionalText(seriesFromHeading || pub.series),
    isbn,
    issn,
    ncid,
    language: sanitizeOptionalText(language),
    physical_description: sanitizeOptionalText(physical_description),
    volume_info: sanitizeOptionalText(volume_info || pub.volume_info),
    ...(frequency ? { frequency: sanitizeOpacText(frequency) } : {}),
    ...(gmd ? { gmd: sanitizeOpacText(gmd) } : {}),
    alternative_titles: alternative_titles.map(sanitizeOpacText),
    classifications: classifications.map(sanitizeOpacText),
    subjects: subjects.map(sanitizeOpacText),
    notes: notes.map(sanitizeOpacText),
    ...(history_notes.length ? { history_notes: history_notes.map(sanitizeOpacText) } : {}),
    metadata,
    holdings,
    serial_holdings,
    failed_holding_rows,
    unsafe_online_urls_omitted,
  };
}

function summarizeHoldingsByLibrary(holdings) {
  const byLib = new Map();
  for (const h of holdings) {
    let bucket = byLib.get(h.library);
    if (!bucket) {
      bucket = {
        library: h.library,
        total: 0,
        available: 0,
        checked_out: 0,
        on_hold: 0,
        in_library_only: 0,
        online: 0,
        other: 0,
        unknown: 0,
      };
      byLib.set(h.library, bucket);
    }
    bucket.total++;
    if (Object.hasOwn(bucket, h.availability)) {
      bucket[h.availability]++;
    } else {
      bucket.other++;
    }
  }
  return [...byLib.values()];
}

async function resolveOpacAmode(bibid, { cacheDir, minDelayMs, deadlineMs }) {
  const url = opacPermalinkUrl(bibid);
  return cachedOpac({
    cacheDir,
    deadlineMs,
    key: `amode-v2-${bibid}`,
    identity: sha256(url),
    ttlMs: OPAC_CACHE_TTLS.amode_ms,
    retryMs: OPAC_CACHE_TTLS.amode_retry_ms,
    validate: isValidAmodeCacheValue,
    retrieve: async (sharedDeadlineMs) => {
      const location = await fetchOpacText(url, { minDelayMs, deadlineMs: sharedDeadlineMs, permalink: true });
      if (!location) throw new OpacHttpError("Missing OPAC redirect target.");
      const target = new URL(location, OPAC_ORIGIN);
      const params = target.searchParams;
      // Some OPAC permalinks advertise HTTP. Only extract the record type,
      // never follow the redirect. The actual detail request always uses HTTPS.
      if (
        !["https:", "http:"].includes(target.protocol) ||
        target.hostname !== "opac.lib.hosei.ac.jp" ||
        target.username || target.password || target.port || target.hash ||
        (params.has("lang") && params.get("lang") !== "0")
      ) {
        throw new OpacHttpError("Unexpected OPAC redirect target.");
      }
      const amode = params.get("amode");
      const fetched_at = new Date(Date.now()).toISOString();
      if (
        target.pathname === "/opac/opac_details/" &&
        onlySingleParams(target, ALLOWED_DETAIL_PARAMS) &&
        params.get("bibid") === bibid && (amode === "11" || amode === "12")
      ) {
        return { amode, fetched_at };
      }
      // The observed zero-result redirect omits cmode. When present it must be local.
      if (
        target.pathname === "/opac/opac_search/" &&
        onlySingleParams(target, ["lang", "amode", "smode", "cmode", "con1_exp", "kywd1_exp"]) &&
        amode === "2" && params.get("smode") === "1" &&
        (!params.has("cmode") || params.get("cmode") === "0") &&
        params.get("con1_exp") === "bibid" && params.get("kywd1_exp") === bibid
      ) {
        return { not_found: true, retry: true, fetched_at };
      }
      throw new OpacHttpError("Unexpected OPAC permalink redirect.");
    },
  });
}

/**
 * Public read-only search against Hosei University Library OPAC.
 */
export async function searchOpac(args = {}) {
  const { minDelayMs = DEFAULT_MIN_DELAY_MS } = args ?? {};
  const cacheDir = resolveCacheDir("opac", args ?? {});
  const { url, page, per_page } = buildOpacSearchUrl(args);
  const deadlineMs = operationDeadline(args.operationTimeoutMs);
  const identity = sha256(url);
  const key = `search-v2-${identity}`;

  const cached = await cachedOpac({
    cacheDir,
    deadlineMs,
    key,
    identity,
    ttlMs: OPAC_CACHE_TTLS.search_ms,
    retryMs: OPAC_CACHE_TTLS.search_retry_ms,
    validate: (v) => isValidSearchCacheValue(v, page, per_page),
    retrieve: async (sharedDeadlineMs) => {
      const html = await fetchOpacText(url, { minDelayMs, deadlineMs: sharedDeadlineMs });
      const parsed = parseOpacSearchHtml(html, { page, per_page });
      if (parsed.parse_error) {
        return { ...parsed, fetched_at: new Date(Date.now()).toISOString(), retry: true };
      }
      const outOfRange = parsed.warnings.some((w) => w.code === "PAGE_OUT_OF_RANGE");
      return {
        ...parsed,
        fetched_at: new Date(Date.now()).toISOString(),
        retry: parsed.total_count === 0 || parsed.failed_rows > 0 || outOfRange,
      };
    },
  });

  if (cached.error || cached.parse_error) {
    throw new UniversityFetchError(
      "OPAC_UNAVAILABLE",
      cached.error ?? cached.parse_error,
      cached.parse_error ? { total_count: cached.total_count, failed_rows: cached.failed_rows } : {}
    );
  }

  const { retry: _retry, ...result } = cached;
  return {
    ok: true,
    source: "opac",
    ...result,
    // Never persist or repeat the server's untrusted search echo.
    query_summary: [...new URL(url).searchParams].filter(([key]) => /^kywd[123]_exp$/.test(key))
      .map(([, value]) => value).join(" AND "),
  };
}

/**
 * Public read-only bibliographic details and per-library holding / live loan status lookup.
 */
export async function getOpacItem(args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "OPAC item arguments must be an object.");
  }

  const cacheDir = resolveCacheDir("opac", args);
  const {
    bibid,
    record_type,
    include_loan_status = true,
    minDelayMs = DEFAULT_MIN_DELAY_MS,
    maxLoanStatusLookups = MAX_LOAN_STATUS_LOOKUPS,
    operationTimeoutMs = DEFAULT_OPERATION_TIMEOUT_MS,
  } = args;

  if (
    typeof bibid !== "string" ||
    CONTROL_CHAR_PATTERN.test(bibid) ||
    !BIBID_PATTERN.test(bibid) ||
    unsafeOpacQuery(bibid)
  ) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "bibid must be a 1 to 32 character alphanumeric OPAC bibliographic ID without whitespace."
    );
  }

  if (record_type !== undefined && (typeof record_type !== "string" || !OPAC_RECORD_TYPES.includes(record_type))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'record_type must be "book" or "serial".');
  }
  if (typeof include_loan_status !== "boolean") {
    throw new UniversityFetchError("INVALID_ARGUMENT", "include_loan_status must be a boolean.");
  }

  const deadlineMs = operationDeadline(operationTimeoutMs);

  let amode;
  if (record_type === "book") {
    amode = "11";
  } else if (record_type === "serial") {
    amode = "12";
  } else {
    const resolved = await resolveOpacAmode(bibid, { cacheDir, minDelayMs, deadlineMs });
    if (resolved.not_found) {
      throw new UniversityFetchError("ITEM_NOT_FOUND", `OPAC record not found: ${bibid}`, { bibid });
    }
    if (resolved.error || !resolved.amode) {
      throw new UniversityFetchError("OPAC_UNAVAILABLE", resolved.error || "Failed to resolve OPAC record type.");
    }
    amode = resolved.amode;
  }

  const detailUrl = opacDetailUrl(bibid, amode);
  const detailIdentity = sha256(detailUrl);
  const bibCache = await cachedOpac({
    cacheDir,
    deadlineMs,
    key: `bib-v2-${amode}-${bibid}`,
    identity: detailIdentity,
    ttlMs: OPAC_CACHE_TTLS.detail_ms,
    retryMs: OPAC_CACHE_TTLS.detail_retry_ms,
    validate: (v) => isValidDetailCacheValue(v, bibid, amode, include_loan_status),
    retrieve: async (sharedDeadlineMs) => {
      const html = await fetchOpacText(detailUrl, {
        referer: OPAC_SEARCH_URL,
        minDelayMs,
        deadlineMs: sharedDeadlineMs,
      });
      const parsed = parseOpacDetailHtml(html, { bibid, amode });
      if (parsed.not_found) {
        return { not_found: true, retry: true, fetched_at: new Date(Date.now()).toISOString() };
      }
      if (parsed.bibid_missing) {
        throw new OpacHttpError("OPAC detail response missing bibliographic ID.");
      }
      if (parsed.bibid_mismatch) {
        throw new OpacHttpError("OPAC detail bibid mismatch.");
      }
      return {
        ...parsed,
        fetched_at: new Date(Date.now()).toISOString(),
        retry: parsed.failed_holding_rows > 0,
      };
    },
  });

  if (bibCache.not_found) {
    throw new UniversityFetchError("ITEM_NOT_FOUND", `OPAC record not found: ${bibid}`, { bibid });
  }
  if (bibCache.error) {
    throw new UniversityFetchError("OPAC_UNAVAILABLE", bibCache.error);
  }

  const warnings = [];
  const failedHoldingRows = Number(bibCache.failed_holding_rows) || 0;
  if (failedHoldingRows > 0) {
    warnings.push({
      code: "HOLDING_PARSE_PARTIAL_FAILURE",
      failed_rows: failedHoldingRows,
      message: `${failedHoldingRows} holding row(s) could not be parsed cleanly.`,
    });
  }
  if ((Number(bibCache.unsafe_online_urls_omitted) || 0) > 0) {
    warnings.push({
      code: "UNSAFE_ONLINE_URL_OMITTED",
      omitted_count: bibCache.unsafe_online_urls_omitted,
      message: `${bibCache.unsafe_online_urls_omitted} non-HTTPS or unsafe holding link(s) were omitted.`,
    });
  }

  const rawHoldings = Array.isArray(bibCache.holdings) ? bibCache.holdings : [];
  const physicalTargets = [];
  const unparsedStatusHoldingIds = [];

  if (include_loan_status) {
    for (let i = 0; i < rawHoldings.length; i++) {
      const h = rawHoldings[i];
      if (h.status_script_unparsed) unparsedStatusHoldingIds.push(h.holding_id);
      if (!h.is_online && h.disp_stat_params) {
        physicalTargets.push({ index: i, holding: h });
      }
    }
  }

  if (unparsedStatusHoldingIds.length > 0) {
    warnings.push({
      code: "HOLDING_STATUS_UNPARSED",
      count: unparsedStatusHoldingIds.length,
      holding_ids: unparsedStatusHoldingIds,
      message: `Live loan status script could not be parsed for ${unparsedStatusHoldingIds.length} holding(s).`,
    });
  }

  const lookupCap = Number.isInteger(maxLoanStatusLookups)
    ? Math.max(0, Math.min(MAX_LOAN_STATUS_LOOKUPS, maxLoanStatusLookups))
    : MAX_LOAN_STATUS_LOOKUPS;
  const boundedTargets = physicalTargets.slice(0, lookupCap);
  const truncatedCount = Math.max(0, physicalTargets.length - boundedTargets.length);

  const statusByIndex = new Map();
  const statusCacheStates = new Set();
  let latestSuccessStatusFetchedAt = null;
  let blstatAttempted = 0;
  let blstatSucceeded = 0;
  const failedHoldingIds = [];
  const abortedHoldingIds = [];
  let abortReason = null;
  let consecutiveFailures = 0;

  if (boundedTargets.length > 0) {
    await mapWithConcurrency(boundedTargets, LOAN_STATUS_CONCURRENCY, async ({ index, holding }) => {
      const abortLookup = (reason) => {
        abortReason = reason;
        abortedHoldingIds.push(holding.holding_id);
        statusByIndex.set(index, {
          availability: "unknown",
          status_text: "状態照会中断",
          status_raw: null,
          due_date: null,
          reservation_count: null,
          status_source: "aborted",
          status_fetched_at: null,
        });
      };
      if (abortReason) return abortLookup(abortReason);
      if (Date.now() >= deadlineMs) return abortLookup("operation_timeout");

      const blUrl = buildBlstatUrl(holding.disp_stat_params);
      const blIdentity = sha256(blUrl);
      const blCache = await cachedOpac({
        cacheDir,
        deadlineMs,
        key: `blstat-v2-${holding.disp_stat_params.blipkey}-${blIdentity.slice(0, 12)}`,
        identity: blIdentity,
        ttlMs: OPAC_CACHE_TTLS.loan_status_ms,
        retryMs: OPAC_CACHE_TTLS.loan_status_retry_ms,
        validate: isValidBlstatCacheValue,
        retrieve: async (sharedDeadlineMs) => {
          const text = await fetchOpacText(blUrl, {
            referer: detailUrl,
            maxBytes: MAX_BLSTAT_BYTES,
            minDelayMs,
            deadlineMs: sharedDeadlineMs,
          });
          const check = validateBlstatHtml(text);
          if (!check.valid) {
            throw new OpacHttpError(check.reason);
          }
          return { status_html: text, fetched_at: new Date(Date.now()).toISOString() };
        },
      });

      if (blCache.aborted) return abortLookup(blCache.aborted);
      blstatAttempted++;
      statusCacheStates.add(blCache.cache);

      if (blCache.error) {
        failedHoldingIds.push(holding.holding_id);
        consecutiveFailures++;
        if (blCache.rate_limited || blCache.status === 429) {
          abortReason = "rate_limited";
        } else if (consecutiveFailures >= MAX_CONSECUTIVE_BLSTAT_FAILURES) {
          abortReason = "consecutive_failures";
        }
        statusByIndex.set(index, {
          availability: "unknown",
          status_text: "状態取得エラー",
          status_raw: null,
          due_date: null,
          reservation_count: null,
          status_error: blCache.error,
          status_source: "error",
          status_fetched_at: null,
        });
        return;
      }

      const classified = classifyLoanStatus({
        statusRaw: blCache.status_html,
        restriction: holding.restriction,
        isOnline: false,
        statusFetched: true,
      });

      if (classified.status_error) {
        failedHoldingIds.push(holding.holding_id);
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_CONSECUTIVE_BLSTAT_FAILURES) {
          abortReason = "consecutive_failures";
        }
        statusByIndex.set(index, {
          ...classified,
          status_source: "error",
          status_fetched_at: null,
        });
        return;
      }

      consecutiveFailures = 0;
      blstatSucceeded++;
      if (blCache.fetched_at && (!latestSuccessStatusFetchedAt || blCache.fetched_at > latestSuccessStatusFetchedAt)) {
        latestSuccessStatusFetchedAt = blCache.fetched_at;
      }
      statusByIndex.set(index, {
        ...classified,
        status_source: "live_blstat",
        status_fetched_at: blCache.fetched_at ?? null,
      });
    });
  }

  if (truncatedCount > 0) {
    warnings.push({
      code: "LOAN_STATUS_TRUNCATED",
      attempted: blstatAttempted,
      succeeded: blstatSucceeded,
      failed: failedHoldingIds.length,
      skipped: truncatedCount,
      total_physical: physicalTargets.length,
      message: `Capped live loan status lookups at ${lookupCap} of ${physicalTargets.length} physical copies (${blstatSucceeded} succeeded, ${failedHoldingIds.length} failed, ${truncatedCount} skipped).`,
    });
  }

  if (failedHoldingIds.length > 0) {
    warnings.push({
      code: "LOAN_STATUS_PARTIAL_FAILURE",
      failed_count: failedHoldingIds.length,
      holding_ids: failedHoldingIds,
      message: `Failed to fetch valid live loan status for ${failedHoldingIds.length} holding(s).`,
    });
  }

  if (abortedHoldingIds.length > 0 && abortReason) {
    warnings.push({
      code: "LOAN_STATUS_ABORTED",
      reason: abortReason,
      aborted_count: abortedHoldingIds.length,
      holding_ids: abortedHoldingIds,
      message: `Aborted remaining ${abortedHoldingIds.length} loan status lookup(s) due to ${abortReason}.`,
    });
  }

  const holdings = rawHoldings.map((h, index) => {
    const {
      is_online,
      status_script_present: _scriptPresent,
      status_script_unparsed,
      static_status_raw,
      disp_stat_params: _dispStatParams,
      ...publicHolding
    } = h;

    let status;
    if (is_online) {
      status = {
        ...classifyLoanStatus({
          statusRaw: static_status_raw,
          restriction: h.restriction,
          isOnline: true,
          statusFetched: true,
        }),
        status_source: "online_resource",
        status_fetched_at: bibCache.fetched_at ?? null,
      };
    } else if (!include_loan_status) {
      status = {
        availability: "unknown",
        status_text: "未照会（include_loan_status=false）",
        status_raw: null,
        due_date: null,
        reservation_count: null,
        status_source: "skipped",
        status_fetched_at: null,
      };
    } else if (statusByIndex.has(index)) {
      status = statusByIndex.get(index);
    } else if (h.disp_stat_params) {
      status = {
        availability: "unknown",
        status_text: "照会上限超過により未確認",
        status_raw: null,
        due_date: null,
        reservation_count: null,
        status_source: "truncated",
        status_fetched_at: null,
      };
    } else if (static_status_raw && !status_script_unparsed) {
      const classified = classifyLoanStatus({
        statusRaw: static_status_raw,
        restriction: h.restriction,
        isOnline: false,
        statusFetched: true,
      });
      status = {
        ...classified,
        status_source: classified.status_error ? "error" : "static_detail",
        status_fetched_at: classified.status_error ? null : (bibCache.fetched_at ?? null),
      };
    } else {
      status = {
        availability: "unknown",
        status_text: status_script_unparsed ? "貸出状態スクリプト解析不可" : "未確認",
        status_raw: null,
        due_date: null,
        reservation_count: null,
        status_source: "unavailable",
        status_fetched_at: null,
      };
    }

    return {
      ...publicHolding,
      ...status,
    };
  });

  const loanStatusCacheSummary =
    blstatAttempted === 0
      ? "skipped"
      : statusCacheStates.size === 1
        ? [...statusCacheStates][0]
        : "partial";

  const {
    holdings: _rawHoldings,
    cache: biblioCacheState,
    fetched_at,
    retry: _retry,
    not_found: _notFound,
    failed_holding_rows: _failedHoldingRows,
    unsafe_online_urls_omitted: _unsafeOnlineUrlsOmitted,
    ...biblioFields
  } = bibCache;

  return {
    ok: true,
    source: "opac",
    item_id: `opac:${biblioFields.bibid}`,
    ...biblioFields,
    source_url: opacPermalinkUrl(biblioFields.bibid),
    detail_url: detailUrl,
    holdings_count: holdings.length,
    holdings,
    holdings_by_library: summarizeHoldingsByLibrary(holdings),
    serial_holdings_count: Array.isArray(biblioFields.serial_holdings) ? biblioFields.serial_holdings.length : 0,
    failed_holding_rows: failedHoldingRows,
    warnings,
    fetched_at,
    holdings_fetched_at: fetched_at,
    loan_status_fetched_at: latestSuccessStatusFetchedAt,
    cache: {
      biblio: biblioCacheState,
      loan_status: loanStatusCacheSummary,
    },
  };
}
