import crypto from "node:crypto";
import fs from "node:fs/promises";
import { resolveCacheDir } from "../core/runtime-config.mjs";
import path from "node:path";
import { load } from "cheerio";
import { normalizeProfileDir } from "../browser/context.mjs";
import { tokyoDate } from "../core/dates.mjs";
import { getAuthStatus } from "../core/keychain.mjs";
import { redactText } from "../core/redact.mjs";
import { DEFAULT_URLS, SessionRequiredError, UniversityFetchError } from "../core/schema.mjs";
import { enterHoppiiPortal } from "./webclass.mjs";

const PORTAL_ORIGIN = new URL(DEFAULT_URLS.hoppiiPortal).origin;
const MESSAGE_BASE_URL = `${PORTAL_ORIGIN}/portal/u002/`;
const BULLETIN_BASE_URL = `${PORTAL_ORIGIN}/portal/u008/`;

export const HOPPII_SOURCES = Object.freeze(["messages", "bulletin"]);
export const HOPPII_MESSAGE_FOLDERS = Object.freeze({
  inbox: Object.freeze({
    endpoint: "getRecieveMessageList.php",
    method: "getRecieveMessageList",
    detailEndpoint: "getRecieveMessage.php",
    detailMethod: "getRecieveMessage",
    pagingType: "0",
    folderId: "0",
    label: "受信",
    tracksReadState: true,
  }),
  sent: Object.freeze({
    endpoint: "getSendMessageList.php",
    method: "getSendMessageList",
    detailEndpoint: "getSendMessage.php",
    detailMethod: "getSendMessage",
    pagingType: "1",
    folderId: "1",
    label: "送信",
    tracksReadState: false,
  }),
  trash_inbox: Object.freeze({
    endpoint: "getRecieveMessageList.php",
    method: "getRecieveMessageList",
    detailEndpoint: "getRecieveMessage.php",
    detailMethod: "getRecieveMessage",
    pagingType: "0",
    folderId: "2",
    label: "ごみ箱(受信)",
    tracksReadState: true,
  }),
  trash_sent: Object.freeze({
    endpoint: "getSendMessageList.php",
    method: "getSendMessageList",
    detailEndpoint: "getSendMessage.php",
    detailMethod: "getSendMessage",
    pagingType: "1",
    folderId: "2",
    label: "ごみ箱(送信)",
    tracksReadState: false,
  }),
  draft: Object.freeze({
    endpoint: "getSendMessageList.php",
    method: "getSendMessageList",
    detailEndpoint: "getSendMessage.php",
    detailMethod: "getSendMessage",
    pagingType: "1",
    folderId: "98",
    label: "下書き",
    tracksReadState: false,
  }),
});

export const HOPPII_MESSAGE_RANGES = Object.freeze({
  "3months": "1",
  "6months": "2",
  all: "0",
});

export const HOPPII_BULLETIN_SCOPES = Object.freeze(["active", "history", "saved"]);

const MESSAGE_CATEGORY_LABELS = Object.freeze({
  "0": "メッセージ",
  "1": "授業関連",
  "6": "時間割関連",
  "12": "授業担当教員のお知らせ",
  "15": "スケジュール",
  "17": "SNS通知",
});

// Retain the exported snapshot for compatibility. Operations resolve the path on each call.
export const DEFAULT_HOPPII_CACHE_DIR = resolveCacheDir("hoppii", { env: {}, runtimeConfig: {} });
export const resolveHoppiiCacheDir = (cacheDir, { env, runtimeConfig } = {}) => resolveCacheDir("hoppii", { cacheDir, env, runtimeConfig });
export const LIST_CACHE_TTL_MS = 5 * 60 * 1000;
export const DETAIL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MESSAGE_PAGE_SIZE = 100;
export const DEFAULT_MESSAGE_MAX_PAGES = 10;
export const DEFAULT_BULLETIN_HISTORY_MAX_PAGES = 5;
export const SAVED_BULLETIN_PAGE_SIZE = 20;
export const MAX_ALLOWED_PAGES = 20;

const SENSITIVE_QUERY_KEY_RE = /^(?:acs_|sesskey|awsaccesskeyid|googleaccessid|auth(?:orization)?|key|pwd|sid|phpsessid|ticket|session(?:[_-]?id)?|samlrequest|samlresponse|relaystate|sig|code|cookie|.*(?:token|secret|password|passwd|signature|credential|api[_-]?key|session[_-]?id))$/i;

const inFlight = new Map();
const fileLocks = new Map();

export function resolveHoppiiCacheScope({
  profileDir,
  env = process.env, runtimeConfig,
  accountIdentity,
  sessionId,
  getAccountStatus = getAuthStatus,
} = {}) {
  const resolvedProfile = normalizeProfileDir(profileDir, env, runtimeConfig);
  let identity = accountIdentity;
  if (identity === undefined) {
    if (!sessionId) return null;
    try {
      identity = getAccountStatus({ env, runtimeConfig })?.webclass;
      if (!identity?.configured) return null;
    } catch {
      return null;
    }
  }
  if (typeof identity?.username !== "string" || !identity.username.trim() ||
      identity.backend === "unknown" || identity.configured === false) return null;
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        version: 2,
        profile_dir: resolvedProfile,
        backend: identity.backend ?? "keychain",
        username: identity.username,
        session: sessionId ?? identity.sessionId ?? null,
      }),
      "utf8"
    )
    .digest("hex")
    .slice(0, 24);
}

export function buildHoppiiItemId(source, nativeId) {
  if (typeof nativeId !== "string" && typeof nativeId !== "number") {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid Hoppii native ID.");
  }
  const cleanId = String(nativeId).trim();
  if (!/^\d{1,20}$/.test(cleanId)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid Hoppii native ID.");
  }
  if (source === "messages") return `hoppii:msg:${cleanId}`;
  if (source === "bulletin") return `hoppii:bulletin:${cleanId}`;
  throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid Hoppii source.");
}

export function parseHoppiiItemId(itemId) {
  if (typeof itemId !== "string") return null;
  const match = itemId.trim().match(/^hoppii:(msg|bulletin):(\d{1,20})$/);
  if (!match) return null;
  return {
    source: match[1] === "msg" ? "messages" : "bulletin",
    native_id: match[2],
  };
}

export function toPublicHoppiiItem(item) {
  if (!item || typeof item !== "object") return item;
  const copy = { ...item };
  delete copy._detail_params;
  return sanitizeHoppiiValue(copy);
}

function cleanSpace(text) {
  return String(text ?? "").replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").trim();
}

function pickNonEmpty(...values) {
  for (const v of values) {
    if (typeof v !== "string") continue;
    const cleaned = cleanSpace(v);
    if (cleaned) return cleaned;
  }
  return null;
}

export function sanitizeWarningMessage(err, fallback = "Hoppii request failed.") {
  const raw = typeof err === "string" ? err : err?.message;
  const redacted = redactText(String(raw || fallback));
  const cleaned = sanitizeHoppiiText(redacted)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(/(authorization\s*[:=]\s*(?:bearer|basic)\s+)\S+/gi, "$1[REDACTED]")
    .replace(/((?:password|passwd|pwd|secret|api_?key|access_token|id_token|cookie)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 300) || fallback;
}

function normalizeHoppiiDate(raw) {
  const text = cleanSpace(raw);
  if (!text || text === "-") return null;
  const dt = text.match(/(\d{4})[./\-](\d{1,2})[./\-](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!dt) return null;
  const pad = (v) => String(v).padStart(2, "0");
  const date = `${dt[1]}-${pad(dt[2])}-${pad(dt[3])}`;
  const parsed = new Date(date);
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date) return null;
  if (dt[4] === undefined) return date;
  const hour = Number(dt[4]);
  const minute = Number(dt[5]);
  const second = Number(dt[6] ?? "0");
  if (hour > 23 || minute > 59 || second > 59) return null;
  return `${date}T${pad(hour)}:${pad(minute)}:${pad(second)}+09:00`;
}

function htmlElementToPlainText($, el) {
  if (!el || !el.length) return "";
  const clone = el.clone();
  clone.find("script, style").remove();
  clone.find("br").replaceWith("\n");
  clone.find("p, div, li, tr").each((_, node) => {
    $(node).append("\n");
  });
  return clone
    .text()
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function sanitizeParams(params, depth) {
  const nextParams = new URLSearchParams();
  for (const [k, v] of params) {
    if (SENSITIVE_QUERY_KEY_RE.test(k)) {
      nextParams.append(k, "[REDACTED]");
    } else {
      nextParams.append(k, sanitizeNestedParamValue(v, depth));
    }
  }
  return nextParams.toString();
}

function sanitizeHashFragment(fragment, depth) {
  const [prefix, params] = fragment.split(/\?(.*)/s);
  return (params === undefined ? "" : `${prefix}?`) + sanitizeParams(new URLSearchParams(params ?? prefix), depth);
}

function sanitizeNestedParamValue(v, depth) {
  const trimmed = v.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return depth >= 2 ? "[REDACTED]" : sanitizeHoppiiText(v, depth + 1);
  }
  const hashIdx = v.indexOf("#");
  const beforeHash = hashIdx >= 0 ? v.slice(0, hashIdx) : v;
  const hashPart = hashIdx >= 0 ? v.slice(hashIdx + 1) : null;
  const qIdx = beforeHash.indexOf("?");
  const pathPart = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
  const queryPart = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : null;
  const hasRelativeStructure =
    /^\/\/[^/\s]+/i.test(trimmed) ||
    (((queryPart !== null && queryPart.includes("=")) || (hashPart !== null && hashPart.includes("="))) &&
      !/https?:\/\//i.test(pathPart));
  if (hasRelativeStructure) {
    if (depth >= 2) return "[REDACTED]";
    const safePath = pathPart.replace(/^(\s*\/\/)[^/\s@]+@/, "$1");
    if (/^\s*\/\/idp\.hosei\.ac\.jp(?:\/|$)/i.test(safePath)) {
      return safePath;
    }
    const safeQuery = queryPart !== null ? sanitizeParams(new URLSearchParams(queryPart), depth + 1) : null;
    const safeHash = hashPart !== null
      ? (hashPart.includes("=") ? sanitizeHashFragment(hashPart, depth + 1) : redactText(hashPart))
      : null;
    return redactText(
      safePath +
      (safeQuery !== null ? `?${safeQuery}` : "") +
      (safeHash !== null ? `#${safeHash}` : "")
    );
  }
  if (/https?:\/\//i.test(v)) {
    return depth >= 2 ? "[REDACTED]" : sanitizeHoppiiText(v, depth + 1);
  }
  return redactText(v);
}

export function sanitizeLinkUrl(href, baseUrl, depth = 0) {
  const raw = String(href ?? "").trim();
  if (!raw || /^javascript:/i.test(raw) || raw === "#") return null;
  let resolved;
  try {
    resolved = new URL(raw, baseUrl);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(resolved.protocol)) return null;
  resolved.username = "";
  resolved.password = "";
  if (resolved.hostname.toLowerCase().replace(/\.$/, "") === "idp.hosei.ac.jp") {
    resolved.search = "";
    resolved.hash = "";
    return resolved.href;
  }
  if (resolved.search) resolved.search = sanitizeParams(resolved.searchParams, depth);
  if (resolved.hash.includes("=")) {
    resolved.hash = sanitizeHashFragment(resolved.hash.slice(1), depth);
  }
  return redactText(resolved.href);
}

function sanitizeHoppiiText(text, depth = 0) {
  // Adjacent text nodes (including link labels) can join two URLs without whitespace.
  return redactText(text.replace(/https?:\/\/(?:(?!https?:\/\/)[^\s<>"'「」『』、。])+/gi, (url) =>
    sanitizeLinkUrl(url, undefined, depth) ?? "[REDACTED]"
  ));
}

export function safeHoppiiError(err) {
  return new UniversityFetchError(
    sanitizeHoppiiValue(err?.code || "HOPPII_REQUEST_ERROR"),
    sanitizeWarningMessage(err),
    sanitizeHoppiiValue(err instanceof UniversityFetchError ? err.details : {})
  );
}

// Use the same boundary for parsed text, live values, cache contents and error details.
export function sanitizeHoppiiValue(value) {
  if (typeof value === "string") return sanitizeHoppiiText(value);
  if (Array.isArray(value)) return value.map(sanitizeHoppiiValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [
    key, key !== "code" && SENSITIVE_QUERY_KEY_RE.test(key) ? "[REDACTED]" : sanitizeHoppiiValue(field),
  ]));
}

function extractLinksFromElement($, el, baseUrl, { excludePattern = null } = {}) {
  if (!el || !el.length) return [];
  const seen = new Map();
  el.find("a[href]").each((_, a) => {
    const url = sanitizeLinkUrl($(a).attr("href"), baseUrl);
    if (!url) return;
    if (excludePattern && excludePattern.test(url)) return;
    const text = sanitizeHoppiiText(cleanSpace($(a).text()));
    if (!seen.has(url)) {
      seen.set(url, { text: text || url, url });
    }
  });
  return [...seen.values()];
}

// --- 0600 File Cache with Scope Isolation, Validation, Locking & Expiry Sweep ---

function hashKeyObject(keyObject) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(keyObject), "utf8")
    .digest("hex");
}

function cacheFilePath(cacheDir, prefix, scopeId, keyObject) {
  return path.join(cacheDir, `${prefix}-${scopeId}-${hashKeyObject(keyObject)}.json`);
}

function withFileMutex(lockKey, fn) {
  const prev = fileLocks.get(lockKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  fileLocks.set(lockKey, next);
  return next.finally(() => {
    if (fileLocks.get(lockKey) === next) fileLocks.delete(lockKey);
  });
}

async function clearAbandonedLock(lockDir) {
  const stat = await fs.lstat(lockDir);
  if (!stat.isDirectory() || Date.now() - stat.mtimeMs <= 30_000) return;
  const entries = await fs.readdir(lockDir);
  if (entries.length === 1) {
    const owner = entries[0].match(/^owner-(\d+)-[a-f0-9-]+$/);
    if (!owner) return;
    try {
      process.kill(Number(owner[1]), 0); // Existence check only.
      return;
    } catch (err) {
      if (err.code !== "ESRCH") return;
    }
    await fs.rmdir(path.join(lockDir, entries[0]));
  }
  // A replacement lock has its own unique owner entry and cannot be removed here.
  await fs.rmdir(lockDir);
}

async function withDirLock(file, fn, { timeoutMs = 2000 } = {}) {
  const lockDir = `${file}.lock`;
  const owner = path.join(lockDir, "owner-" + process.pid + "-" + crypto.randomUUID());
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      await fs.mkdir(lockDir, { mode: 0o700 });
      await fs.mkdir(owner, { mode: 0o700 });
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      await clearAbandonedLock(lockDir).catch(() => {});
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  if (!acquired) throw new Error("Timed out waiting for cache lock.");
  try {
    return await fn();
  } finally {
    await fs.rmdir(owner).catch(() => {});
    await fs.rmdir(lockDir).catch(() => {});
  }
}

async function ensureSecureCacheDir(cacheDir) {
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(cacheDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Cache directory must be a real directory, not a symlink.");
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error("Cache directory is not owned by the current user.");
  }
  if ((stat.mode & 0o077) !== 0) {
    await fs.chmod(cacheDir, 0o700);
    const after = await fs.lstat(cacheDir);
    if ((after.mode & 0o077) !== 0) {
      throw new Error("Cache directory permissions could not be restricted to 0700.");
    }
  }
}

function assertSecureCacheFile(stat) {
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("Cache file must be a regular file, not a symlink.");
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error("Cache file is not owned by the current user.");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error("Cache file has overly permissive mode.");
  }
}

export function validateCachedListValue(value, { source, folder, scope } = {}) {
  if (!HOPPII_SOURCES.includes(value?.source) || (source && source !== value.source)) return false;
  const messages = value.source === "messages";
  if (messages) {
    if (!Object.hasOwn(HOPPII_MESSAGE_FOLDERS, value.folder) || (folder && value.folder !== folder)) return false;
  } else if (!HOPPII_BULLETIN_SCOPES.includes(value.scope) || (scope && value.scope !== scope)) return false;
  if (!Array.isArray(value.items) || !Number.isInteger(value.pages_fetched) || value.pages_fetched < 0 ||
      typeof value.truncated !== "boolean") return false;
  if (value.warnings !== undefined && (!Array.isArray(value.warnings) ||
      value.warnings.some(w => typeof w?.code !== "string" || w.code.endsWith("_UNRECOGNIZED")))) return false;
  return value.items.every(item => {
    const id = parseHoppiiItemId(item?.item_id);
    if (!id || id.source !== value.source || id.native_id !== item.native_id || item.source !== value.source ||
        item.item_id !== item.item_id.trim() || typeof item.title !== "string" ||
        ![true, false, null].includes(item.is_read)) return false;
    const params = item._detail_params;
    if (!messages) return item.scope === value.scope && params?.notice_idx === item.native_id;
    return item.folder === value.folder && params?.msg_idx === item.native_id &&
      typeof params.user_idx === "string" && /^\d{1,20}$/.test(params.user_idx) &&
      ["0", "1"].includes(params.msg_get_all ?? "0");
  });
}

export function validateCachedDetailValue(value, { source, item_id, folder, scope } = {}) {
  const id = parseHoppiiItemId(value?.item_id);
  if (!id || id.source !== value.source || id.native_id !== value.native_id) return false;
  if (source && value.source !== source) return false;
  if (item_id && value.item_id !== item_id) return false;
  if (source === "messages" && folder && value.folder !== folder) return false;
  if (source === "bulletin" && scope && value.scope !== scope) return false;
  if (typeof value.title !== "string" || typeof value.body_text !== "string") return false;
  if (!Array.isArray(value.attachments) || !Array.isArray(value.links)) return false;
  if (!value.body_text.trim() && !value.attachments.some(a => typeof a?.name === "string" && a.name.trim())) return false;
  return [true, false, null].includes(value.is_read);
}

function validEnvelope(data, file, kind, scopeId) {
  return data?.version === 1 && data.kind === kind && data.scope_id === scopeId &&
    /^[a-f0-9]{64}$/.test(data.key_hash) && path.basename(file) === [kind, scopeId, data.key_hash].join("-") + ".json" &&
    Number.isSafeInteger(data.revision) && data.revision > 0 &&
    typeof data.fetched_at === "string" && Number.isFinite(Date.parse(data.fetched_at)) &&
    new Date(data.fetched_at).toISOString() === data.fetched_at &&
    Number.isFinite(data.expires) && data.value && typeof data.value === "object";
}

async function readJson(file) {
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    assertSecureCacheFile(await handle.stat());
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

async function replaceJson(file, data) {
  const tmp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    await fs.writeFile(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    assertSecureCacheFile(await fs.lstat(tmp));
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

function locked(file, fn) {
  return withFileMutex(file, () => withDirLock(file, fn));
}

// Bound cleanup across short-lived CLI processes as well as a long-running MCP server.
const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_BATCH = 32;
export async function sweepExpiredHoppiiCache(cacheDir, { now = Date.now() } = {}) {
  const marker = path.join(cacheDir, ".sweep");
  let inspected = 0;
  let failed = 0;
  try {
    await ensureSecureCacheDir(cacheDir);
    await locked(marker, async () => {
      const last = await readJson(marker).catch(() => null);
      if (last && last.at <= now && now - last.at < SWEEP_INTERVAL_MS) return;
      const names = (await fs.readdir(cacheDir)).filter(n => /^(?:list|detail)-[a-f0-9]+-[a-f0-9]{64}\.json$/.test(n)).sort();
      const next = names.findIndex(n => n > (last?.cursor ?? ""));
      const start = Math.max(0, next);
      const batch = names.slice(start, start + SWEEP_BATCH);
      batch.push(...names.slice(0, Math.min(start, SWEEP_BATCH - batch.length)));
      for (const name of batch) {
        const file = path.join(cacheDir, name);
        try {
          await locked(file, async () => {
            inspected++;
            const [kind, scopeId] = name.split("-");
            const data = await readJson(file).catch(err => {
              if (err instanceof SyntaxError) return null;
              throw err;
            });
            if (!validEnvelope(data, file, kind, scopeId) || data.expires <= now) {
              await fs.rm(file, { force: true });
            }
          });
        } catch (err) {
          if (err.code !== "ENOENT") failed++;
        }
      }
      await replaceJson(marker, { at: now, cursor: batch.at(-1) });
    });
  } catch {
    failed++;
  }
  return { inspected, failed };
}

export async function readHoppiiCache(cacheDir, prefix, scopeId, keyObject, { now = Date.now(), validate } = {}) {
  const file = cacheFilePath(cacheDir, prefix, scopeId, keyObject);
  const miss = { hit: false, file, value: null, fetched_at: null };
  if (!scopeId) return miss;
  try {
    await ensureSecureCacheDir(cacheDir);
    const data = await readJson(file);
    if (!validEnvelope(data, file, prefix, scopeId) || data.expires <= now ||
        (validate && !validate(data.value, data))) return miss;
    return { hit: true, file, value: sanitizeHoppiiValue(data.value), fetched_at: data.fetched_at, revision: data.revision };
  } catch {
    // Reads never unlink. A locked sweep or a successful replacement handles bad files.
    return miss;
  }
}

const ALL_LIST_PARTITIONS = [
  ...Object.keys(HOPPII_MESSAGE_FOLDERS).map((folder) => `messages-${folder}`),
  ...HOPPII_BULLETIN_SCOPES.map((scope) => `bulletin-${scope}`),
];

function listEpochPartition({ source, folder, scope } = {}) {
  if (source === "messages" && folder && Object.hasOwn(HOPPII_MESSAGE_FOLDERS, folder)) {
    return `messages-${folder}`;
  }
  if (source === "bulletin" && scope && HOPPII_BULLETIN_SCOPES.includes(scope)) {
    return `bulletin-${scope}`;
  }
  return null;
}

// A read transition fences off only list fetches for the same source/folder or bulletin scope.
// The partition lock is held only for local bookkeeping, never during a network request.
const MAX_PARTITION_READ_EVENTS = 500;

function epochFile(cacheDir, scopeId, partition) {
  return path.join(cacheDir, `.lists-${scopeId}-${partition}`);
}

function normalizePartitionState(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      invalidationEpoch: typeof raw === "string" ? raw : null,
      seq: 0,
      readEvents: [],
    };
  }
  const seq = Number.isSafeInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0;
  const readEvents = Array.isArray(raw.readEvents)
    ? raw.readEvents.filter(
        (ev) =>
          ev &&
          typeof ev === "object" &&
          Number.isSafeInteger(ev.seq) &&
          typeof ev.item_id === "string" &&
          typeof ev.expires === "number" &&
          ev.expires > now
      ).slice(-MAX_PARTITION_READ_EVENTS)
    : [];
  return {
    invalidationEpoch: typeof raw.invalidationEpoch === "string" ? raw.invalidationEpoch : null,
    seq,
    readEvents,
  };
}

async function readPartitionState(file, now = Date.now()) {
  try {
    return normalizePartitionState(await readJson(file), now);
  } catch (err) {
    if (err.code === "ENOENT") {
      return { invalidationEpoch: null, seq: 0, readEvents: [] };
    }
    throw err;
  }
}

function applyReadEventToListValue(value, { item_id, openedDate }) {
  const item = value.items.find((i) => i.item_id === item_id);
  if (!item || item.is_read === true) return false;
  item.is_read = true;
  if (value.source === "messages" && openedDate && !item.opened_date) item.opened_date = openedDate;
  value.unread_count = value.items.filter((i) => i.is_read === false).length;
  value.unknown_read_count = value.items.filter((i) => i.is_read === null).length;
  value.warnings = (value.warnings ?? []).filter(
    (w) => !w.code.endsWith("_READ_STATE_UNKNOWN") || (value.unknown_read_count > 0 && w.item_id !== item_id)
  );
  return true;
}

async function snapshot(file) {
  try {
    const data = await readJson(file);
    return {
      revision: Number.isSafeInteger(data?.revision) ? data.revision : 0,
      generation: data?.generation,
      writeGeneration: data?.write_generation ?? data?.generation,
    };
  } catch {
    return { revision: 0 };
  }
}

async function captureExpected(cacheDir, prefix, scopeId, keyObject, now = Date.now()) {
  if (!scopeId) return null;
  try {
    await ensureSecureCacheDir(cacheDir);
    const file = cacheFilePath(cacheDir, prefix, scopeId, keyObject);
    const partition = prefix === "list" ? listEpochPartition(keyObject) : null;
    const state = partition ? await readPartitionState(epochFile(cacheDir, scopeId, partition), now) : null;
    return {
      ...await snapshot(file),
      invalidationEpoch: state ? state.invalidationEpoch : undefined,
      readSeq: state ? state.seq : undefined,
    };
  } catch {
    return null;
  }
}

export async function writeHoppiiCache(
  cacheDir, prefix, scopeId, keyObject, value,
  { ttlMs, now = Date.now(), fetchedAt = new Date(now).toISOString(), expected, onMergedValue } = {}
) {
  if (!scopeId) return "skipped";
  const file = cacheFilePath(cacheDir, prefix, scopeId, keyObject);
  const partition = prefix === "list" ? listEpochPartition(keyObject) : null;
  const epoch = partition ? epochFile(cacheDir, scopeId, partition) : null;
  try {
    await ensureSecureCacheDir(cacheDir);
    const commit = () => locked(file, async () => {
      const current = await snapshot(file);
      let nextValue = sanitizeHoppiiValue(value);
      if (expected) {
        if (prefix === "list" && epoch) {
          const state = await readPartitionState(epoch, now);
          if (state.invalidationEpoch !== expected.invalidationEpoch) return "stale";
          if (current.writeGeneration !== expected.writeGeneration) return "stale";
          const pendingReads = state.readEvents.filter((ev) => ev.seq > (expected.readSeq ?? 0));
          if (pendingReads.length > 0 && Array.isArray(nextValue?.items)) {
            const matchedAny = pendingReads.some((ev) =>
              nextValue.items.some((item) => item.item_id === ev.item_id && item.is_read !== true)
            );
            if (matchedAny) {
              if (current.revision === 0) {
                // Cold list fetch overlapped with a read transition on an item it fetched unread; do not seed stale unread data.
                return "stale";
              }
              nextValue = structuredClone(nextValue);
              for (const ev of pendingReads) {
                applyReadEventToListValue(nextValue, ev);
              }
              onMergedValue?.(nextValue);
            }
          }
        } else if (current.revision !== expected.revision || current.generation !== expected.generation) {
          return "stale";
        }
      }
      const nextGeneration = crypto.randomUUID();
      await replaceJson(file, {
        version: 1, kind: prefix, scope_id: scopeId, key_hash: hashKeyObject(keyObject),
        revision: current.revision + 1, generation: nextGeneration, write_generation: nextGeneration,
        fetched_at: fetchedAt, expires: now + ttlMs, value: nextValue,
      });
      return "miss";
    });
    const result = epoch ? await locked(epoch, commit) : await commit();
    if (result !== "stale") await sweepExpiredHoppiiCache(cacheDir, { now });
    return result;
  } catch {
    return "unavailable";
  }
}

async function listFiles(cacheDir, scopeId) {
  if (!scopeId) return [];
  await ensureSecureCacheDir(cacheDir);
  const prefix = "list-" + scopeId + "-";
  return (await fs.readdir(cacheDir)).filter(n => n.startsWith(prefix) && /^[a-f0-9]{64}\.json$/.test(n.slice(prefix.length)))
    .map(n => path.join(cacheDir, n));
}

export async function findItemInCachedLists(cacheDir, scopeId, { source, folder, scope, itemId, now = Date.now() }) {
  let best = null;
  for (const file of await listFiles(cacheDir, scopeId).catch(() => [])) {
    const data = await readJson(file).catch(() => null);
    if (!validEnvelope(data, file, "list", scopeId) || data.expires <= now ||
        !validateCachedListValue(data.value, { source, folder, scope })) continue;
    const match = data.value.items.find(i => i.item_id === itemId);
    if (match && (!best || data.fetched_at > best.fetched_at)) {
      best = { item: match, fetched_at: data.fetched_at, listValue: data.value };
    }
  }
  return sanitizeHoppiiValue(best);
}

async function changeCachedLists(cacheDir, scopeId, { source, folder, scope, now = Date.now(), readEvent = null }, change) {
  let changed = 0;
  let failed = 0;
  if (!scopeId) return { changed, failed };
  const targetPartition = listEpochPartition({ source, folder, scope });
  const partitions = targetPartition
    ? [targetPartition]
    : source === "messages"
      ? Object.keys(HOPPII_MESSAGE_FOLDERS).map((f) => `messages-${f}`)
      : source === "bulletin"
        ? HOPPII_BULLETIN_SCOPES.map((s) => `bulletin-${s}`)
        : ALL_LIST_PARTITIONS;
  try {
    await ensureSecureCacheDir(cacheDir);
    const applyToPartition = async (partition) => {
      const epoch = epochFile(cacheDir, scopeId, partition);
      await locked(epoch, async () => {
        const state = await readPartitionState(epoch, now);
        if (!change) {
          state.invalidationEpoch = crypto.randomUUID();
          await replaceJson(epoch, state);
        } else if (readEvent) {
          state.seq += 1;
          state.readEvents.push({
            seq: state.seq,
            item_id: readEvent.item_id,
            openedDate: readEvent.openedDate ?? null,
            expires: now + LIST_CACHE_TTL_MS,
          });
          if (state.readEvents.length > MAX_PARTITION_READ_EVENTS) {
            state.readEvents = state.readEvents.slice(-MAX_PARTITION_READ_EVENTS);
          }
          await replaceJson(epoch, state);
        }
        for (const file of await listFiles(cacheDir, scopeId)) {
          try {
            const before = change ? null : await fs.lstat(file, { bigint: true });
            await locked(file, async () => {
              if (before) {
                const current = await fs.lstat(file, { bigint: true });
                if (before.ino !== current.ino || before.ctimeNs !== current.ctimeNs) return;
              }
              const data = await readJson(file);
              if (!validEnvelope(data, file, "list", scopeId)) {
                await fs.rm(file, { force: true });
                return;
              }
              if (listEpochPartition(data.value) !== partition) return;
              if ((source && data.value.source !== source) || (folder && data.value.folder !== folder) ||
                  (scope && data.value.scope !== scope)) return;
              if (!change || data.expires <= now || !validateCachedListValue(data.value)) {
                await fs.rm(file, { force: true });
                if (!change) changed++;
                return;
              }
              if (!change(data.value)) return;
              data.revision++;
              data.write_generation = data.write_generation ?? data.generation;
              data.generation = crypto.randomUUID();
              data.value = sanitizeHoppiiValue(data.value);
              await replaceJson(file, data);
              changed++;
            });
          } catch (err) {
            if (err.code !== "ENOENT") failed++;
          }
        }
      });
    };
    for (const partition of partitions) {
      await applyToPartition(partition);
    }
  } catch {
    failed++;
  }
  return { changed, failed };
}

export async function invalidateCachedLists(cacheDir, scopeId, options = {}) {
  const { changed, failed } = await changeCachedLists(cacheDir, scopeId, options);
  return { removed: changed, failed };
}

export async function markItemReadInCachedLists(cacheDir, scopeId, itemId, { source, folder, scope, openedDate, now } = {}) {
  if (source !== "bulletin" && (source !== "messages" || !HOPPII_MESSAGE_FOLDERS[folder]?.tracksReadState)) {
    return { updated: 0, failed: 0 };
  }
  const readEvent = { item_id: itemId, openedDate: source === "messages" ? (openedDate ?? null) : null };
  const { changed, failed } = await changeCachedLists(
    cacheDir,
    scopeId,
    { source, folder, scope, now, readEvent },
    (value) => applyReadEventToListValue(value, readEvent)
  );
  return { updated: changed, failed };
}

export async function coalescedCacheRead(
  cacheDir, prefix, scopeId, keyObject,
  { ttlMs, refresh = false, now = () => Date.now(), validate, shouldCache = () => true, lookupKey, withMeta = false, resolveScope },
  retrieve
) {
  const file = cacheFilePath(cacheDir, prefix, scopeId, keyObject);
  const flightKey = JSON.stringify([file, lookupKey]);
  const existing = scopeId && inFlight.get(flightKey);
  if (existing && (!refresh || existing.startedRefresh)) {
    const outcome = await existing.outcome;
    const currentScope = resolveScope ? resolveScope() : scopeId;
    if (!outcome.reauthenticated && outcome.finalScopeId === currentScope) {
      if (outcome.ok) return outcome.result;
      throw outcome.error;
    }
  }

  // The in-flight entry is also the lifetime of its write reservation. A later
  // refresh supersedes an earlier miss even if the miss finishes first.
  const entry = { startedRefresh: refresh };
  let writeScopeId = scopeId;
  let reauthenticated = false;
  const run = (async () => {
    if (scopeId && !refresh) {
      const cached = await readHoppiiCache(cacheDir, prefix, scopeId, keyObject, { now: now(), validate });
      if (cached.hit) {
        return { value: cached.value, cache: "hit", fetched_at: cached.fetched_at, finalScopeId: scopeId, reauthenticated: false };
      }
    }

    let writeExpected = scopeId ? await captureExpected(cacheDir, prefix, scopeId, keyObject, now()) : null;
    const onScopeChanged = async (nextScopeId) => {
      reauthenticated = true;
      const normalizedNext = nextScopeId ?? null;
      if (normalizedNext === writeScopeId) {
        // Preserve the original pre-fetch snapshot on same-scope re-auth so concurrent read transitions are not overwritten.
        return;
      }
      writeScopeId = normalizedNext;
      // Snapshot the new scope strictly before the retry network request runs.
      writeExpected = writeScopeId ? await captureExpected(cacheDir, prefix, writeScopeId, keyObject, now()) : null;
    };

    const started = now();
    const fetched_at = new Date(started).toISOString();
    const raw = await retrieve({ onScopeChanged });
    const { value, meta } = withMeta ? raw : { value: raw };
    const finalScopeId = resolveScope ? resolveScope() : writeScopeId;
    let mergedValue = sanitizeHoppiiValue(value);
    const buildResult = (cache) => ({
      value: mergedValue,
      fetched_at,
      finalScopeId,
      reauthenticated,
      cache,
      ...(withMeta ? { meta: sanitizeHoppiiValue(meta) } : {}),
    });
    // If scope changed without pre-request snapshot (onScopeChanged), skip caching rather than risking a stale write.
    if (!finalScopeId || finalScopeId !== writeScopeId || (scopeId && inFlight.get(flightKey) !== entry) ||
        !shouldCache(value) || (validate && !validate(value))) {
      return buildResult("skipped");
    }
    const cache = writeExpected ? await writeHoppiiCache(cacheDir, prefix, writeScopeId, keyObject, mergedValue, {
      ttlMs,
      now: started,
      fetchedAt: fetched_at,
      expected: writeExpected,
      onMergedValue: (v) => { mergedValue = v; },
    }) : "unavailable";
    if (cache === "stale" && prefix === "list") {
      const updated = await readHoppiiCache(cacheDir, prefix, writeScopeId, keyObject, { now: now(), validate });
      if (updated.hit) {
        return { value: updated.value, cache: "hit", fetched_at: updated.fetched_at, finalScopeId, reauthenticated };
      }
    }
    return buildResult(cache === "stale" ? "skipped" : cache);
  })();

  if (!scopeId) return run;
  entry.outcome = run.then(
    (result) => ({
      ok: true,
      result,
      finalScopeId: result.finalScopeId,
      reauthenticated: result.reauthenticated,
    }),
    (error) => ({
      ok: false,
      error,
      finalScopeId: resolveScope ? resolveScope() : writeScopeId,
      reauthenticated,
    })
  );
  inFlight.set(flightKey, entry);
  try {
    return await run;
  } finally {
    if (inFlight.get(flightKey) === entry) inFlight.delete(flightKey);
  }
}

export function looksLikeLoginPage(html) {
  const raw = String(html ?? "");
  if (!raw.trim()) return false;
  const $ = load(raw);
  // Real Hoppii content containers take precedence over prose mentioning IdP/Shibboleth.
  if (
    $("#table_list").length > 0 ||
    $("table.def_table_info").length > 0 ||
    $("#u002_contents").length > 0 ||
    $("#u008_contents").length > 0
  ) {
    return false;
  }
  if ($("input#idToken1, input#idToken2, input[type='password']").length > 0) return true;
  if ($("form[action*='Shibboleth'], form[action*='/openam/'], form[action*='/portal/login']").length > 0) {
    return true;
  }
  const refreshMeta = $("meta[http-equiv='refresh' i]").attr("content") || "";
  if (/idp\.hosei\.ac\.jp|\/portal\/login/i.test(refreshMeta)) return true;
  const title = cleanSpace($("title").text());
  if (/openam|shibboleth|統合認証|サインイン|ログイン/i.test(title) && $("a[href*='Parm.php']").length === 0) {
    return true;
  }
  return false;
}

export function parseMessagePaging(html) {
  const raw = String(html ?? "");
  const $ = load(raw);
  const hasNext = $("a img[src*='page_r.gif']").length > 0;
  const pageNumbers = new Set();
  $("a[href*='getData']").each((_, a) => {
    const href = $(a).attr("href") || "";
    const m = href.match(/getData\([^,]+,[^,]+,[^,]+,\s*(\d+)/);
    if (m) pageNumbers.add(Number(m[1]));
  });
  // Extract the active page number only between left and right pager arrow images.
  const betweenArrows = raw.match(/page_l[x]?\.gif[^>]*>([\s\S]*?)<[^>]*page_r[x]?\.gif/i);
  if (betweenArrows) {
    const stripped = load(betweenArrows[1]).text();
    for (const m of stripped.matchAll(/(?:^|\s)(\d{1,4})(?=\s|$)/g)) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 1) pageNumbers.add(n);
    }
  }
  const maxPage = pageNumbers.size ? Math.max(...pageNumbers) : (hasNext ? null : 1);
  return { hasNext, maxPage };
}

function mapMessageColumns($, headerRow) {
  const cols = {};
  headerRow.find("th").each((idx, th) => {
    const label = cleanSpace($(th).text());
    if (label === "緊急") cols.urgent = idx;
    else if (label === "締切") cols.deadline = idx;
    else if (label === "件名") cols.subject = idx;
    else if (label === "発信者所属") cols.affiliation = idx;
    else if (label === "発信者") cols.sender = idx;
    else if (label === "宛先") cols.recipient = idx;
    else if (label === "送信日") cols.sentDate = idx;
    else if (label === "開封日") cols.openDate = idx;
    else if (label === "添付") cols.attachment = idx;
  });
  return cols;
}

function parseAllOpenWinCalls(onclick) {
  const calls = [];
  for (const match of String(onclick || "").matchAll(/openWin\s*\(\s*([^)]*)\)/gi)) {
    const rawArgs = match[1].trim();
    calls.push(
      rawArgs
        ? rawArgs.split(",").map((part) => part.trim().replace(/^['"]|['"]$/g, "").trim())
        : []
    );
  }
  return calls;
}

function parseOpenWinArgs(onclick) {
  return parseAllOpenWinCalls(onclick)[0] ?? [];
}

const PARTIAL_FILTER_TERM = "(?:未読|既読|新着|重要|添付|返信)";
const PARTIAL_FILTER_TERM_RE = new RegExp(PARTIAL_FILTER_TERM);
const PARTIAL_MODIFIED_EMPTY_RE = new RegExp(
  `${PARTIAL_FILTER_TERM}[^。!！\\n]*(?:ありません|0\\s*件)`
);
const TRAILING_PARTIAL_QUALIFIER_RE = new RegExp(
  `0\\s*件\\s*\\([^)]*${PARTIAL_FILTER_TERM}[^)]*\\)`
);
const EXPLICIT_TOTAL_ZERO_RE = /(?:^|[^\dA-Za-z\u3040-\u9FFF])(?:全|合計|総計|総数|検索結果)\s*[:：]?\s*0\s*件/;
const STANDALONE_ZERO_RE = /^(?:\(\s*)?0\s*件(?:\s*\))?(?:です|。|!|！)*$/;

function isExplicitEmptyListText(text, emptyPhraseRe) {
  const normalized = cleanSpace(text).normalize("NFKC");
  if (!normalized) return false;
  if (/(?:^|[^\d])[1-9]\d*\s*件/.test(normalized)) return false;
  if (PARTIAL_MODIFIED_EMPTY_RE.test(normalized) || TRAILING_PARTIAL_QUALIFIER_RE.test(normalized)) {
    return false;
  }
  const match = normalized.match(emptyPhraseRe);
  if (match) {
    if (PARTIAL_FILTER_TERM_RE.test(match[0])) return false;
    const beforeClause = normalized.slice(0, match.index).split(/[。!！\n]/).at(-1) || "";
    if (!PARTIAL_FILTER_TERM_RE.test(beforeClause)) return true;
  }
  const totalMatch = normalized.match(EXPLICIT_TOTAL_ZERO_RE);
  if (totalMatch) {
    const beforeClause = normalized.slice(0, totalMatch.index).split(/[。!！\n]/).at(-1) || "";
    if (!PARTIAL_FILTER_TERM_RE.test(beforeClause)) return true;
  }
  return !PARTIAL_FILTER_TERM_RE.test(normalized) && STANDALONE_ZERO_RE.test(normalized);
}

export function parseMessageListHtml(html, { folder = "inbox", range = "all", maxPages } = {}) {
  const raw = String(html ?? "");
  const $ = load(raw);
  const warnings = [];
  const items = [];
  const table = $("#table_list");

  if (!table.find("tr td").length || (!cleanSpace(table.text()) && !table.find("a[onclick], input[name='move_chk[]']").length)) {
    const text = cleanSpace($.text());
    const folderSpec = HOPPII_MESSAGE_FOLDERS[folder] || HOPPII_MESSAGE_FOLDERS.inbox;
    const bodyChildren = $("body").children().toArray();
    const hiddenNames = new Set();
    let hiddenValid =
      folderSpec.endpoint === "getSendMessageList.php" &&
      !table.length &&
      !text &&
      bodyChildren.length > 0;
    if (hiddenValid) {
      for (const el of bodyChildren) {
        const name = cleanSpace(el.attribs?.name);
        const value = cleanSpace(el.attribs?.value);
        if (el.tagName !== "input" || el.attribs?.type !== "hidden" || !name || hiddenNames.has(name)) {
          hiddenValid = false;
          break;
        }
        hiddenNames.add(name);
        if (name === "is_gadget") {
          if (value !== "0" && value !== "1") {
            hiddenValid = false;
            break;
          }
        } else if (value !== "") {
          hiddenValid = false;
          break;
        }
      }
    }
    const emptySendFolder =
      hiddenValid &&
      hiddenNames.has("is_gadget") &&
      hiddenNames.has("msg_req_idx") &&
      hiddenNames.has("user_idx");
    if (emptySendFolder || isExplicitEmptyListText(text, /メッセージはありません|該当する.*ありません/)) {
      return { items: [], warnings: [] };
    }
    warnings.push({
      code: "HOPPII_MESSAGE_LIST_UNRECOGNIZED",
      source: "messages",
      message: raw.trim()
        ? "Message list response lacked rows and an explicit empty result."
        : "Message list response was empty.",
    });
    return { items: [], warnings };
  }

  const headerRow = table.find("tr").filter((_, tr) => $(tr).find("th").length > 0).first();
  const colMap = mapMessageColumns($, headerRow);
  const folderSpec = HOPPII_MESSAGE_FOLDERS[folder] || HOPPII_MESSAGE_FOLDERS.inbox;
  const rows = table.find("tr").filter((_, tr) => $(tr).find("td").length > 0);

  rows.each((rowIndex, tr) => {
    try {
      const tds = $(tr).find("td");
      if (tds.length < 4) {
        const text = cleanSpace($(tr).text());
        if (isExplicitEmptyListText(text, /メッセージはありません|該当する.*ありません/)) return;
        warnings.push({
          code: "HOPPII_MESSAGE_ROW_PARSE_ERROR",
          source: "messages",
          row_index: rowIndex,
          message: `Skipped message row with unexpected cell count (${tds.length}).`,
        });
        return;
      }

      const subjectIdx = colMap.subject ?? 4;
      const subjectCell = tds.eq(subjectIdx);
      const link = subjectCell.find("a").first();
      const onclick = cleanSpace(link.attr("onclick") || "");
      const openWinArgs = parseOpenWinArgs(onclick);

      const chkVal = cleanSpace($(tr).find("input[name='move_chk[]']").attr("value") || "");
      const chkParts = chkVal ? chkVal.split(",").map((s) => s.trim()) : [];

      const userIdx = openWinArgs[2] || chkParts[1] || "";
      const msgIdx = openWinArgs[3] || chkParts[0] || "";
      const openDiv = openWinArgs[4] ?? "";
      const categoryCode = openWinArgs[5] ?? "";
      const msgGetAll = openWinArgs[6] ?? chkParts[2] ?? "0";

      if (!/^\d{1,20}$/.test(msgIdx) || !/^\d{1,20}$/.test(userIdx) ||
          (chkParts[0] && chkParts[0] !== msgIdx) || (chkParts[1] && chkParts[1] !== userIdx)) {
        warnings.push({
          code: "HOPPII_MESSAGE_ROW_PARSE_ERROR",
          source: "messages",
          row_index: rowIndex,
          message: "Skipped message row with missing or inconsistent identifiers.",
        });
        return;
      }

      const title = cleanSpace(link.text() || subjectCell.text());
      const openImg = $(tr).find("img[id^='icn_open'], img[src*='mail_cls_icn'], img[src*='mail_opn_icn']").first();
      const openImgSrc = openImg.attr("src") || "";
      const openImgAlt = openImg.attr("alt") || "";

      const openDateCell = colMap.openDate !== undefined ? tds.eq(colMap.openDate) : (folderSpec.tracksReadState ? tds.eq(8) : null);
      const openedDate = openDateCell ? normalizeHoppiiDate(openDateCell.text()) : null;

      let isRead = null;
      if (folderSpec.tracksReadState) {
        const hasUnreadSignal =
          openDiv === "0" ||
          /mail_cls_icn/i.test(openImgSrc) ||
          /未開封/.test(openImgAlt);
        const hasReadSignal =
          openDiv === "1" ||
          /mail_opn_icn/i.test(openImgSrc) ||
          (/開封/.test(openImgAlt) && !/未開封/.test(openImgAlt)) ||
          openedDate !== null;

        if (hasUnreadSignal && !hasReadSignal) {
          isRead = false;
        } else if (hasReadSignal && !hasUnreadSignal) {
          isRead = true;
        } else {
          isRead = null;
          warnings.push({
            code: "HOPPII_MESSAGE_READ_STATE_UNKNOWN",
            source: "messages",
            item_id: buildHoppiiItemId("messages", msgIdx),
            message: hasUnreadSignal && hasReadSignal
              ? "Conflicting read/unread indicators in message row; marked is_read as null."
              : "Missing read/unread indicators in message row; marked is_read as null.",
          });
        }
      }

      const urgentCell = colMap.urgent !== undefined ? tds.eq(colMap.urgent) : tds.eq(2);
      const urgentText = cleanSpace(urgentCell.text());
      const urgent = urgentCell.find("img").length > 0 || (Boolean(urgentText) && urgentText !== "-");

      const deadlineCell = colMap.deadline !== undefined ? tds.eq(colMap.deadline) : tds.eq(3);
      const deadlineRaw = cleanSpace(deadlineCell.text());
      const deadline = deadlineRaw && deadlineRaw !== "-" ? (normalizeHoppiiDate(deadlineRaw) ?? deadlineRaw) : null;

      const affiliationCell = colMap.affiliation !== undefined ? tds.eq(colMap.affiliation) : (folderSpec.tracksReadState ? tds.eq(5) : null);
      const hasRecipientCol = colMap.recipient !== undefined;
      const senderCell = colMap.sender !== undefined ? tds.eq(colMap.sender) : (!hasRecipientCol && folderSpec.tracksReadState ? tds.eq(6) : null);
      const recipientCell = hasRecipientCol ? tds.eq(colMap.recipient) : null;
      const sentDateCell = colMap.sentDate !== undefined ? tds.eq(colMap.sentDate) : tds.eq(7);
      const attachCell = colMap.attachment !== undefined ? tds.eq(colMap.attachment) : tds.eq(9);
      const attachText = cleanSpace(attachCell.text());
      const hasAttachment = attachCell.find("img").length > 0 || (Boolean(attachText) && attachText !== "-");

      const item_id = buildHoppiiItemId("messages", msgIdx);
      const detail_args = {
        item_id,
        ...(folder !== "inbox" ? { message_folder: folder } : {}),
        ...(range !== "all" ? { message_range: range } : {}),
        ...(maxPages && maxPages > DEFAULT_MESSAGE_MAX_PAGES ? { max_pages: maxPages } : {}),
      };

      items.push({
        item_id,
        source: "messages",
        native_id: msgIdx,
        folder,
        title,
        sender_affiliation: affiliationCell ? cleanSpace(affiliationCell.text()) || null : null,
        sender: senderCell ? cleanSpace(senderCell.text()) || null : null,
        ...(recipientCell ? { recipients: cleanSpace(recipientCell.text()) || null } : {}),
        sent_date: normalizeHoppiiDate(sentDateCell.text()),
        opened_date: openedDate,
        is_read: isRead,
        category_code: categoryCode || null,
        category: Object.hasOwn(MESSAGE_CATEGORY_LABELS, categoryCode) ? MESSAGE_CATEGORY_LABELS[categoryCode] : null,
        urgent,
        deadline,
        has_attachment: hasAttachment,
        portal_url: `${MESSAGE_BASE_URL}message.php`,
        detail_args,
        _detail_params: {
          user_idx: userIdx,
          msg_idx: msgIdx,
          msg_get_all: msgGetAll || "0",
        },
      });
    } catch (err) {
      warnings.push({
        code: "HOPPII_MESSAGE_ROW_PARSE_ERROR",
        source: "messages",
        row_index: rowIndex,
        message: `Failed to parse message row: ${sanitizeWarningMessage(err)}`,
      });
    }
  });

  if (!items.length && warnings.length) {
    warnings.push({
      code: "HOPPII_MESSAGE_LIST_UNRECOGNIZED", source: "messages",
      message: "The response contained no recognizable message rows.",
    });
  }
  return sanitizeHoppiiValue({ items, warnings });
}

function verifyDetailIds(ids, nativeId, source, itemId) {
  if (!ids.length || ids.some((id) => id !== String(nativeId)) ||
      (itemId && itemId !== buildHoppiiItemId(source, nativeId))) {
    throw new UniversityFetchError(
      "HOPPII_DETAIL_MISMATCH",
      "Hoppii detail response identifiers were missing or inconsistent.",
      { source, item_id: itemId }
    );
  }
}

export function parseMessageDetailHtml(
  html,
  { item_id, native_id, folder = "inbox", expectedUserIdx = null, listItem = null } = {}
) {
  const raw = String(html ?? "");
  const $ = load(raw);
  const container = $("#u002_contents");
  const form = container.find("form[name='form_detail']").first();
  if (!container.length || !form.length) {
    throw new UniversityFetchError(
      "HOPPII_DETAIL_PARSE_ERROR",
      "Message detail response did not contain expected #u002_contents/form_detail structure.",
      { source: "messages", item_id }
    );
  }

  // Verify embedded message ID & user index match the requested item.
  const fieldValues = (selector) => $(selector).map((_, el) => cleanSpace($(el).attr("value"))).get();
  verifyDetailIds(fieldValues("[id='MSG_REQ_IDX'], [id='MES_REQ_IDX']").filter(Boolean), native_id, "messages", item_id);
  const expectedUser = expectedUserIdx ?? listItem?._detail_params?.user_idx;
  const users = fieldValues("[id='SEND_USER_IDX']");
  if (expectedUser != null && (!users.length || users.some((id) => id !== String(expectedUser)))) {
    throw new UniversityFetchError(
      "HOPPII_DETAIL_MISMATCH",
      "Message detail response user context did not match listing user context.",
      { source: "messages", item_id }
    );
  }

  const h2 = container.find("h2.def_block_h2").first();
  const titleFromDetail = pickNonEmpty(
    $("#SUBJECT").attr("value"),
    h2.children("span").first().text()
  );
  const bodyContainer = container.find(".def_block_cnt").first();
  const title = titleFromDetail || listItem?.title || "";

  const dateSpan = h2.find(".def_date").first();
  const dateText = cleanSpace(dateSpan.text());
  const sentAt = normalizeHoppiiDate(dateText) || listItem?.sent_date || null;

  const senderParts = dateSpan.find("span").first().contents()
    .filter((_, n) => n.type === "text")
    .map((_, n) => cleanSpace(n.data))
    .get()
    .filter(Boolean);
  const senderAffiliation = pickNonEmpty(
    listItem?.sender_affiliation,
    senderParts.length >= 2 ? senderParts[0] : null
  );
  const folderSpec = HOPPII_MESSAGE_FOLDERS[folder] || HOPPII_MESSAGE_FOLDERS.inbox;
  const sender = folderSpec.tracksReadState
    ? pickNonEmpty(listItem?.sender, $("#RECV_NAME").attr("value"), senderParts[senderParts.length - 1])
    : pickNonEmpty(listItem?.sender, senderParts[senderParts.length - 1]);

  const atesakiRaw = cleanSpace($("#atesaki").text());
  const recipients = pickNonEmpty(
    atesakiRaw.replace(/^\[宛先指定\]\s*/, "").trim(),
    listItem?.recipients
  );

  const infoBlock = container.find(".def_block_info").first();
  const infoText = cleanSpace(infoBlock.text());
  let priority = "normal";
  if (infoBlock.find("img[src*='msg_high_icn']").length > 0 || /重要度\s*[：:]\s*(?:高|緊急)/.test(infoText)) {
    priority = "high";
  } else if (infoBlock.find("img[src*='msg_low_icn']").length > 0 || /重要度\s*[：:]\s*低/.test(infoText)) {
    priority = "low";
  }

  // Extract ALL paragraphs/blocks inside .def_block_cnt (not only first <p>).
  const bodyFromDom = htmlElementToPlainText($, bodyContainer);
  const bodyFromHidden = String($("#MESSAGE").attr("value") ?? "").replace(/\r\n?/g, "\n").trim();
  const bodyText = bodyFromDom || bodyFromHidden;

  const workMemo = cleanSpace($("#WORK_MEMO").attr("value")) || null;
  const categoryCode = pickNonEmpty($("#CATEGORY_CD").attr("value"), listItem?.category_code);
  const category = categoryCode && Object.hasOwn(MESSAGE_CATEGORY_LABELS, categoryCode)
    ? MESSAGE_CATEGORY_LABELS[categoryCode]
    : (listItem?.category ?? null);

  // Extract attachments from download buttons/links and hidden ATTACH_FILE_NAME1..5
  const attachmentsByKey = new Map();
  let attachSeq = 1;
  container.find("input[id^='attach_file'], input[onclick*='getAttachedData'], a[href*='getAttachedData'], a[href*='download']").each((_, el) => {
    const $el = $(el);
    const onclick = $el.attr("onclick") || "";
    const hrefMatch = onclick.match(/location\.href\s*=\s*['"]([^'"]+)['"]/i);
    const rawHref = $el.attr("href") || hrefMatch?.[1] || "";
    const url = sanitizeLinkUrl(rawHref, MESSAGE_BASE_URL);
    if (!url) return;
    const idAttr = $el.attr("id") || "";
    const idxMatch = idAttr.match(/attach_file(\d+)/) || url.match(/[?&]no=(\d+)/);
    const index = idxMatch ? Number(idxMatch[1]) : attachSeq++;
    const hiddenName = cleanSpace($(`#ATTACH_FILE_NAME${index}`).attr("value"));
    const prevStrong = cleanSpace($el.prev("strong:not(.def_clip_icn)").text());
    const linkText = $el.is("a") ? cleanSpace($el.text()) : "";
    const name = hiddenName || prevStrong || linkText || `attachment-${index}`;
    attachmentsByKey.set(url, { index, name, url });
  });
  for (let i = 1; i <= 5; i++) {
    const hiddenName = cleanSpace($(`#ATTACH_FILE_NAME${i}`).attr("value"));
    if (!hiddenName) continue;
    const already = [...attachmentsByKey.values()].some((a) => a.index === i || a.name === hiddenName);
    if (!already) {
      attachmentsByKey.set(`hidden:${i}`, { index: i, name: hiddenName, url: null });
    }
  }
  const attachments = [...attachmentsByKey.values()].sort((a, b) => a.index - b.index);
  if (!bodyText && !attachments.length) {
    throw new UniversityFetchError(
      "HOPPII_DETAIL_PARSE_ERROR",
      "Message detail response contained an empty body and no attachments.",
      { source: "messages", item_id }
    );
  }
  const links = extractLinksFromElement($, bodyContainer, MESSAGE_BASE_URL, {
    excludePattern: /getAttachedData\.php/i,
  });

  return sanitizeHoppiiValue({
    item_id,
    source: "messages",
    native_id: String(native_id),
    folder,
    title,
    sender_affiliation: senderAffiliation || null,
    sender: sender || null,
    recipients,
    sent_at: sentAt,
    sent_date: listItem?.sent_date ?? (sentAt ? sentAt.slice(0, 10) : null),
    opened_date: listItem?.opened_date ?? null,
    is_read: folderSpec.tracksReadState ? true : null,
    category_code: categoryCode,
    category,
    priority,
    urgent: listItem?.urgent ?? (priority === "high"),
    deadline: listItem?.deadline ?? null,
    has_attachment: attachments.length > 0 || Boolean(listItem?.has_attachment),
    attachments,
    links,
    body_text: bodyText,
    ...(workMemo ? { work_memo: workMemo } : {}),
    portal_url: `${MESSAGE_BASE_URL}message.php`,
  });
}

export function parseNoticePaging(html) {
  const raw = String(html ?? "");
  const totalCountMatch = raw.match(/総件数\s*[:：]\s*([\d,]+)/);
  const totalPagesMatch = raw.match(/総ページ数\s*[:：]\s*([\d,]+)/);
  const parseDigits = (match) => {
    if (!match) return null;
    const digits = match[1].replaceAll(",", "");
    return /^\d+$/.test(digits) ? Number(digits) : null;
  };
  const hasNext = /<a\b[^>]*>[\s\S]*?page_r\.gif/i.test(raw) || /page_r\.gif/i.test(raw);
  return {
    totalCount: parseDigits(totalCountMatch),
    totalPages: parseDigits(totalPagesMatch) ?? (hasNext ? null : 1),
    hasNext,
  };
}

function noticeIds($, root, { card = false } = {}) {
  const ids = new Set();
  root.find("[onclick], [href], [data-notice-idx], input#NOTICE_IDX, input[name='NOTICE_IDX']").addBack().each((_, node) => {
    const el = $(node);
    if (el.attr("data-notice-idx")) ids.add(cleanSpace(el.attr("data-notice-idx")));
    if (el.is("input#NOTICE_IDX, input[name='NOTICE_IDX']") && el.attr("value")) {
      ids.add(cleanSpace(el.attr("value")));
    }
    for (const attr of ["onclick", "href"]) {
      const ref = el.attr(attr) || "";
      for (const m of ref.matchAll(/(?:openWin|changeNotice_u008)\s*\(\s*['"]?\s*(\d+)\s*['"]?\s*[,)]/gi)) {
        if (card || !/^openWin/i.test(m[0])) ids.add(m[1]);
      }
      if (card || /getAttachedData\.php|getNoticeDetailBody\.php/i.test(ref)) {
        for (const m of ref.matchAll(/[?&](?:notice_)?idx=(\d+)\b/gi)) ids.add(m[1]);
      }
    }
  });
  return [...ids];
}

function viewHistoryTokens($, root) {
  const tokens = [];
  root.find("[id], [onclick], [href]").addBack().each((_, node) => {
    const el = $(node);
    const idAttr = el.attr("id") || "";
    const idMatch = idAttr.match(/^VIEW_HISTORY_(.*)$/i);
    if (idMatch) tokens.push(idMatch[1]);
    for (const attr of ["onclick", "href"]) {
      const ref = el.attr(attr) || "";
      for (const m of ref.matchAll(/\bVIEW_HISTORY_([^\s'"(),;<>]*)/gi)) {
        tokens.push(m[1]);
      }
    }
  });
  return tokens;
}

export function parseNoticeListHtml(html, { scope = "active" } = {}) {
  const raw = String(html ?? "");
  const $ = load(raw);
  const warnings = [];
  const items = [];
  const tables = $("table.def_table_info");

  if (!tables.length || (!cleanSpace(tables.text()) && !tables.find("h3 a").length)) {
    const text = cleanSpace($.text());
    const emptySaved = scope === "saved" && !text && $("input#NOTICE_IDX").length > 0 &&
      !cleanSpace($("input#NOTICE_IDX").attr("value"));
    if (emptySaved || isExplicitEmptyListText(text, /お知らせはありません|該当する.*ありません/)) {
      return { items: [], warnings: [] };
    }
    warnings.push({
      code: "HOPPII_BULLETIN_LIST_UNRECOGNIZED",
      source: "bulletin",
      message: raw.trim()
        ? "Bulletin list response did not contain table.def_table_info entries."
        : "Bulletin list response was empty.",
    });
    return { items: [], warnings, cardCount: tables.length };
  }

  tables.each((cardIndex, tbl) => {
    try {
      const $t = $(tbl);
      const trs = $t.find("tr");
      if (trs.length < 2) {
        warnings.push({
          code: "HOPPII_BULLETIN_CARD_PARSE_ERROR",
          source: "bulletin",
          card_index: cardIndex,
          message: "Skipped bulletin card missing header or body row.",
        });
        return;
      }
      const headerTr = trs.eq(0);
      const bodyTr = trs.eq(1);
      const td0 = bodyTr.find("td").eq(0);
      const td1 = bodyTr.find("td").eq(1);
      const td2 = bodyTr.find("td.td_left").first();
      const h3 = td2.find("h3").first();
      const titleLink = h3.find("a").first();

      if (!td2.length || !h3.length || !titleLink.length) {
        warnings.push({
          code: "HOPPII_BULLETIN_CARD_PARSE_ERROR",
          source: "bulletin",
          card_index: cardIndex,
          message: "Skipped bulletin card missing td.td_left/h3/title link structure.",
        });
        return;
      }

      const titleRef = `${titleLink.attr("href") || ""} ${titleLink.attr("onclick") || ""}`;
      const titleOpenWinCalls = parseAllOpenWinCalls(titleRef);
      const primaryArgs = titleOpenWinCalls[0] ?? [];
      const noticeIdx = primaryArgs[0] ?? "";
      const hasSecondArg = primaryArgs.length >= 2;
      const viewHistorySeq = hasSecondArg ? primaryArgs[1] : null;
      if (!/^\d{1,20}$/.test(noticeIdx) || (hasSecondArg && !/^\d{1,20}$/.test(viewHistorySeq))) {
        warnings.push({
          code: "HOPPII_BULLETIN_CARD_PARSE_ERROR",
          source: "bulletin",
          card_index: cardIndex,
          message: "Skipped bulletin card without valid numeric openWin arguments in title link.",
        });
        return;
      }

      // Validate every openWin(...) call across the entire card (both 1st and 2nd args).
      let hasInvalidOpenWin = false;
      $t.find("[onclick], [href]").each((_, node) => {
        const el = $(node);
        for (const attr of ["onclick", "href"]) {
          for (const args of parseAllOpenWinCalls(el.attr(attr) || "")) {
            const arg0 = args[0] ?? "";
            const arg1 = args.length >= 2 ? args[1] : null;
            if (!/^\d{1,20}$/.test(arg0) || arg0 !== noticeIdx) {
              hasInvalidOpenWin = true;
            }
            if (arg1 !== null && (!/^\d{1,20}$/.test(arg1) || (viewHistorySeq !== null && arg1 !== viewHistorySeq))) {
              hasInvalidOpenWin = true;
            }
          }
        }
      });

      const vhTokens = viewHistoryTokens($, $t);
      const hasInvalidViewHistory = vhTokens.some(
        (token) => !/^\d{1,20}$/.test(token) || (token !== noticeIdx && (viewHistorySeq === null || token !== viewHistorySeq))
      );
      if (hasInvalidOpenWin || noticeIds($, $t, { card: true }).some((id) => id !== noticeIdx) || hasInvalidViewHistory) {
        warnings.push({
          code: "HOPPII_BULLETIN_CARD_PARSE_ERROR",
          source: "bulletin",
          card_index: cardIndex,
          message: "Skipped bulletin card with conflicting notice_idx or invalid openWin/VIEW_HISTORY marker.",
        });
        return;
      }

      const sender = cleanSpace(headerTr.find("th.th_name").text()) || null;
      const dateCells = headerTr.find("th.th_date");
      const startAt = normalizeHoppiiDate(dateCells.eq(0).text());
      const endAt = normalizeHoppiiDate(dateCells.eq(1).text());

      const trStyle = (bodyTr.attr("style") || headerTr.attr("style") || "").toLowerCase();
      let priority = "normal";
      if (td0.find("img[src*='msg_high_icn']").length > 0 || trStyle.includes("bisque")) {
        priority = "high";
      } else if (td0.find("img[src*='msg_low_icn']").length > 0 || trStyle.includes("beige")) {
        priority = "low";
      }

      const hasAttachment = td1.find("img[src*='clip_icn']").length > 0;

      const viewHistorySpan = h3.find("[id]").filter((_, el) => /^VIEW_HISTORY_\d{1,20}$/i.test($(el).attr("id") || ""));
      const unreadMarker = cleanSpace(viewHistorySpan.text());
      const isRead = unreadMarker.length === 0;

      const title = cleanSpace(titleLink.text());
      const h3DirectText = h3
        .contents()
        .filter((_, n) => n.type === "text")
        .map((_, n) => cleanSpace(n.data))
        .get()
        .filter(Boolean)
        .join(" ");
      const catMatch = h3DirectText.match(/^[（(](.+?)[）)]$/);
      const category = catMatch ? cleanSpace(catMatch[1]) : (h3DirectText || null);

      const previewP = td2.find("p.def_p").first();
      const hasReadMoreLink = previewP.find("a[onclick*='openWin']").length > 0;
      const previewClone = previewP.clone();
      previewClone.find("a[onclick*='openWin']").remove();
      const bodyPreview = htmlElementToPlainText($, previewClone);
      const floatNotice = cleanSpace(td2.find("p[style*='float:left']").text());
      const bodyTruncated = hasReadMoreLink || /続く/.test(floatNotice);

      const item_id = buildHoppiiItemId("bulletin", noticeIdx);
      const detail_args = {
        item_id,
        ...(scope !== "active" ? { bulletin_scope: scope } : {}),
      };

      items.push({
        item_id,
        source: "bulletin",
        native_id: noticeIdx,
        scope,
        title,
        category,
        sender,
        start_at: startAt,
        end_at: endAt,
        is_read: isRead,
        priority,
        has_attachment: hasAttachment,
        body_preview: bodyPreview,
        body_truncated: bodyTruncated,
        portal_url: `${BULLETIN_BASE_URL}noticeTop.php`,
        detail_args,
        _detail_params: { notice_idx: noticeIdx },
      });
    } catch (err) {
      warnings.push({
        code: "HOPPII_BULLETIN_CARD_PARSE_ERROR",
        source: "bulletin",
        card_index: cardIndex,
        message: `Failed to parse bulletin card: ${sanitizeWarningMessage(err)}`,
      });
    }
  });

  if (!items.length && warnings.length) {
    warnings.push({
      code: "HOPPII_BULLETIN_LIST_UNRECOGNIZED", source: "bulletin",
      message: "The response contained no recognizable bulletin cards.",
    });
  }
  return sanitizeHoppiiValue({ items, warnings, cardCount: tables.length });
}

export function parseNoticeDetailHtml(html, { item_id, native_id, scope = "active", listItem = null } = {}) {
  const raw = String(html ?? "");
  const $ = load(raw);
  const container = $("#u008_contents");
  const subjectEl = $("#src1_subject").first();
  const bodyEl = $("#src1_body").first();

  if (!container.length || !subjectEl.length || (!bodyEl.length && !$("#SCHEDULER_BODY").length && !$("#src1").length)) {
    throw new UniversityFetchError(
      "HOPPII_DETAIL_PARSE_ERROR",
      "Bulletin detail response did not contain expected #u008_contents/#src1_subject/#src1_body structure.",
      { source: "bulletin", item_id }
    );
  }

  const subjectClone = subjectEl.clone();
  subjectClone.find(".def_date").remove();
  const title = pickNonEmpty(subjectClone.text(), $("#SCHEDULER_SUBJECT").attr("value"), listItem?.title) || "";

  const metaText = cleanSpace(subjectEl.find(".def_date").text());
  const startMatch = metaText.match(/開始日\s*[：:]?\s*(\d{4}[./\-]\d{1,2}[./\-]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)/);
  const endMatch = metaText.match(/終了日\s*[：:]?\s*(\d{4}[./\-]\d{1,2}[./\-]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)/);
  const startAt = normalizeHoppiiDate(startMatch?.[1]) || listItem?.start_at || null;
  const endAt = normalizeHoppiiDate(endMatch?.[1]) || listItem?.end_at || null;
  const senderFromMeta = cleanSpace(
    metaText
      .replace(/開始日\s*[：:]?\s*\d{4}[./\-]\d{1,2}[./\-]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?/, "")
      .replace(/終了日\s*[：:]?\s*\d{4}[./\-]\d{1,2}[./\-]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?/, "")
  );
  const sender = pickNonEmpty(senderFromMeta, listItem?.sender);

  const infoBlock = container.find(".def_block_info").first();
  let priority = listItem?.priority || "normal";
  if (infoBlock.find("img[src*='msg_high_icn']").length > 0) priority = "high";
  else if (infoBlock.find("img[src*='msg_low_icn']").length > 0) priority = "low";

  // Extract attachments from info block buttons and body links
  const attachmentsByUrl = new Map();
  let seq = 1;
  infoBlock.find("input[id^='attach_file'], input[onclick*='getAttachedData']").each((_, el) => {
    const $el = $(el);
    const onclick = $el.attr("onclick") || "";
    const hrefMatch = onclick.match(/location\.href\s*=\s*['"]([^'"]+)['"]/i);
    const url = sanitizeLinkUrl(hrefMatch?.[1], BULLETIN_BASE_URL);
    if (!url) return;
    const noMatch = ($el.attr("id") || "").match(/attach_file(\d+)/) || url.match(/[?&]no=(\d+)/);
    const index = noMatch ? Number(noMatch[1]) : seq++;
    const name = cleanSpace($el.prev("strong:not(.def_clip_icn)").text()) || `attachment-${index}`;
    attachmentsByUrl.set(url, { index, name, url });
  });
  $("#src1_body a[href*='getAttachedData.php']").each((_, a) => {
    const url = sanitizeLinkUrl($(a).attr("href"), BULLETIN_BASE_URL);
    if (!url) return;
    const noMatch = url.match(/[?&]no=(\d+)/);
    const index = noMatch ? Number(noMatch[1]) : seq++;
    const name = cleanSpace($(a).text()) || `attachment-${index}`;
    if (!attachmentsByUrl.has(url)) {
      attachmentsByUrl.set(url, { index, name, url });
    }
  });
  const attachments = [...attachmentsByUrl.values()].sort((a, b) => a.index - b.index);

  const bodyFromDom = htmlElementToPlainText($, bodyEl);
  const bodyFromHidden = (pickNonEmpty($("#SCHEDULER_BODY").attr("value"), $("#src1").attr("value")) ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
  const bodyText = bodyFromDom || bodyFromHidden;
  if (!bodyText && attachments.length === 0) {
    throw new UniversityFetchError(
      "HOPPII_DETAIL_PARSE_ERROR",
      "Bulletin detail response contained an empty body and no attachments.",
      { source: "bulletin", item_id }
    );
  }

  verifyDetailIds(noticeIds($, container), native_id, "bulletin", item_id);
  const links = extractLinksFromElement($, bodyEl, BULLETIN_BASE_URL, {
    excludePattern: /getAttachedData\.php/i,
  });

  const hasRevision = Boolean(cleanSpace($("#src2").attr("value")));

  return sanitizeHoppiiValue({
    item_id,
    source: "bulletin",
    native_id: String(native_id),
    scope,
    title,
    category: listItem?.category ?? null,
    sender,
    start_at: startAt,
    end_at: endAt,
    is_read: true,
    priority,
    has_attachment: attachments.length > 0 || Boolean(listItem?.has_attachment),
    attachments,
    links,
    body_text: bodyText,
    has_revision: hasRevision,
    portal_url: `${BULLETIN_BASE_URL}noticeTop.php`,
  });
}

// --- Live Authenticated Hoppii Fetchers ---

function isAuthRedirectResponse(response, bodyText = "") {
  const status = response.status();
  const location = response.headers?.().location || "";
  if (status >= 300 && status < 400) {
    return /idp\.hosei\.ac\.jp|\/portal\/login/i.test(location) || !location;
  }
  if (status === 401 || status === 403) return true;
  if (status === 200 && looksLikeLoginPage(bodyText)) return true;
  return false;
}

async function postHoppiiForm(...args) {
  try {
    return await requestHoppiiForm(...args);
  } catch (err) {
    throw safeHoppiiError(err);
  }
}

async function requestHoppiiForm(
  browser,
  requestKind,
  url,
  params,
  { ensureLogin = enterHoppiiPortal, onDispatched, onReloginStart, onRelogin } = {}
) {
  const reqClient = requestKind === "detail" ? browser.hoppiiDetailRequest : browser.hoppiiListRequest;
  const body = new URLSearchParams(params).toString();
  let reloggedIn = false;
  let sessionRotated = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    let response;
    try {
      response = await reqClient.post(url, {
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
        data: body,
        maxRedirects: 0,
      });
    } catch (err) {
      if (requestKind === "detail" && err?.code !== "SAFETY_VIOLATION") {
        onDispatched?.({ reloggedIn });
      }
      throw err;
    }
    let text = "";
    try {
      if (requestKind === "detail") onDispatched?.({ reloggedIn });
      const status = response.status();
      if (status === 200) {
        text = await response.text();
      }
      if (!isAuthRedirectResponse(response, text)) {
        if (status !== 200) {
          throw new UniversityFetchError(
            "HOPPII_HTTP_ERROR",
            `Hoppii endpoint returned HTTP ${status}.`,
            { status, pathname: new URL(url).pathname }
          );
        }
        return { text, reloggedIn, sessionRotated };
      }
    } finally {
      await response.dispose();
    }

    if (attempt === 1) {
      throw new SessionRequiredError(
        "webclass",
        "要再ログイン: Hoppii セッションの確認に失敗しました。`university-fetch login --source webclass` で再ログインしてください。",
        { endpoint: new URL(url).pathname }
      );
    }

    await onReloginStart?.();
    await browser.withPage((page) => ensureLogin(page));
    reloggedIn = true;
    const reloginResult = await onRelogin?.();
    if (reloginResult?.rotated) sessionRotated = true;
  }

  throw new SessionRequiredError("webclass", "要再ログイン: Hoppii セッションを確立できませんでした。");
}

function dedupeItems(items, source, warnings) {
  const seen = new Map();
  let duplicates = 0;
  for (const item of items) {
    if (seen.has(item.item_id)) {
      duplicates++;
      const first = seen.get(item.item_id);
      if (first.is_read !== item.is_read && first.is_read !== null) {
        first.is_read = null;
        if (source === "messages") first.opened_date = null;
        const code = source === "messages" ? "HOPPII_MESSAGE_READ_STATE_UNKNOWN" : "HOPPII_BULLETIN_READ_STATE_UNKNOWN";
        if (!warnings.some((w) => w.item_id === item.item_id && w.code === code)) {
          warnings.push({ code, source, item_id: item.item_id, message: "Duplicate entries had inconsistent read states." });
        }
      }
      continue;
    }
    seen.set(item.item_id, item);
  }
  if (duplicates > 0) {
    warnings.push({
      code: "HOPPII_DUPLICATE_ITEM_SKIPPED",
      source,
      duplicate_count: duplicates,
      message: `Deduplicated ${duplicates} duplicate ${source} item(s) across pages.`,
    });
  }
  return [...seen.values()];
}

function checkCoverage(warnings, source, pages, items, totalPages, totalCount) {
  if (pages >= (totalPages ?? 0) && items.length >= (totalCount ?? 0)) return false;
  if (!warnings.some((w) => w.code === "HOPPII_PAGINATION_INCOMPLETE")) {
    warnings.push({
      code: "HOPPII_PAGINATION_INCOMPLETE", source, pages_fetched: pages,
      total_pages: totalPages, total_count: totalCount,
      message: "The listing ended before reaching the observed page or item count.",
    });
  }
  return true;
}

export async function fetchHoppiiMessages(
  browser,
  {
    folder = "inbox",
    range = "all",
    maxPages = DEFAULT_MESSAGE_MAX_PAGES,
    pageSize = DEFAULT_MESSAGE_PAGE_SIZE,
    today = tokyoDate(),
    ensureLogin = enterHoppiiPortal,
    onReloginStart,
    onRelogin,
    stopWhenItemId = null,
  } = {}
) {
  const folderSpec = HOPPII_MESSAGE_FOLDERS[folder];
  const treePrevType = HOPPII_MESSAGE_RANGES[range];
  const warnings = [];
  const rawItems = [];
  let pagesFetched = 0;
  let totalPagesObserved = null;
  let totalCount = null;
  let truncated = false;
  let stoppedEarly = false;
  let sessionRestarts = 0;

  for (let page = 1; page <= maxPages; page++) {
    const { text: pagingHtml, sessionRotated: pagingRotated } = await postHoppiiForm(
      browser,
      "list",
      `${MESSAGE_BASE_URL}getMessagePaging.php`,
      {
        method: "getMessagePaging",
        type: folderSpec.pagingType,
        ku_id: "",
        user_idx: "",
        user_folder_id: folderSpec.folderId,
        filter_string: "",
        category_cd: "",
        msg_open_div: "",
        msg_field: "1",
        page: String(page),
        sendsect: "",
        sendname: "",
        thread_mode: "",
        page_disp: String(pageSize),
        tree_prev_type: treePrevType,
        schedule_date: today,
        schedule_date_period: "month",
      },
      { ensureLogin, onReloginStart, onRelogin }
    );
    if (pagingRotated && pagesFetched > 0) {
      if (sessionRestarts >= 1) {
        throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii session rotated repeatedly during pagination. Retry the lookup.");
      }
      sessionRestarts++;
      rawItems.length = 0;
      warnings.length = 0;
      pagesFetched = 0;
      totalPagesObserved = null;
      totalCount = null;
      truncated = false;
      stoppedEarly = false;
      page = 0;
      continue;
    }
    const paging = parseMessagePaging(pagingHtml);
    const count = load(pagingHtml).text().match(/総件数\s*[:：]?\s*([\d,]+)|(?:全|合計)\s*[:：]?\s*([\d,]+)\s*件/);
    if (count) totalCount = Math.max(totalCount ?? 0, Number((count[1] ?? count[2]).replaceAll(",", "")));
    if (paging.maxPage !== null) {
      totalPagesObserved = Math.max(totalPagesObserved ?? 0, paging.maxPage);
    }

    const { text: listHtml, sessionRotated: listRotated } = await postHoppiiForm(
      browser,
      "list",
      `${MESSAGE_BASE_URL}${folderSpec.endpoint}`,
      {
        method: folderSpec.method,
        ku_id: "",
        user_idx: "",
        folder_id: folderSpec.folderId,
        filter_string: "",
        category_cd: "",
        msg_open_div: "",
        msg_field: "1",
        page: String(page),
        sendsect: "",
        sendname: "",
        thread_mode: "",
        page_disp: String(pageSize),
        tree_prev_type: treePrevType,
        schedule_date: today,
        schedule_date_period: "month",
      },
      { ensureLogin, onReloginStart, onRelogin }
    );
    if (listRotated) {
      if (sessionRestarts >= 1) {
        throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii session rotated repeatedly during pagination. Retry the lookup.");
      }
      sessionRestarts++;
      rawItems.length = 0;
      warnings.length = 0;
      pagesFetched = 0;
      totalPagesObserved = null;
      totalCount = null;
      truncated = false;
      stoppedEarly = false;
      page = 0;
      continue;
    }
    pagesFetched++;
    const parsed = parseMessageListHtml(listHtml, { folder, range, maxPages });
    rawItems.push(...parsed.items);
    warnings.push(...parsed.warnings);

    if (stopWhenItemId && parsed.items.some((item) => item.item_id === stopWhenItemId)) {
      stoppedEarly = true;
      break;
    }

    const morePagesExpected = paging.hasNext || page < (totalPagesObserved ?? 0) || rawItems.length < (totalCount ?? 0);
    if (!morePagesExpected) break;

    if (parsed.items.length === 0) {
      truncated = true;
      warnings.push({
        code: "HOPPII_PAGINATION_INCOMPLETE",
        source: "messages",
        pages_fetched: pagesFetched,
        message: `Stopped message pagination on page ${page} because the page returned 0 items while more pages were indicated.`,
      });
      break;
    }

    if (page === maxPages) {
      truncated = true;
      warnings.push({
        code: "HOPPII_PAGINATION_TRUNCATED",
        source: "messages",
        pages_fetched: pagesFetched,
        max_pages: maxPages,
        message: `Stopped message pagination after ${maxPages} page(s); additional pages exist.`,
      });
    }
  }

  const items = dedupeItems(rawItems, "messages", warnings);
  if (checkCoverage(warnings, "messages", pagesFetched, items, totalPagesObserved, totalCount)) {
    truncated = true;
  }
  const unreadCount = folderSpec.tracksReadState
    ? items.filter((item) => item.is_read === false).length
    : null;
  const unknownReadCount = folderSpec.tracksReadState
    ? items.filter((item) => item.is_read === null).length
    : 0;
  const totalPages = totalPagesObserved !== null
    ? Math.max(totalPagesObserved, pagesFetched)
    : (truncated ? null : pagesFetched);

  return {
    source: "messages",
    folder,
    range,
    items,
    count: items.length,
    ...(totalCount !== null ? { total_count: totalCount } : {}),
    unread_count: unreadCount,
    unknown_read_count: unknownReadCount,
    pages_fetched: pagesFetched,
    total_pages: totalPages,
    truncated,
    stopped_early: stoppedEarly,
    warnings,
  };
}

export async function fetchHoppiiBulletin(
  browser,
  {
    scope = "active",
    year,
    maxPages = DEFAULT_BULLETIN_HISTORY_MAX_PAGES,
    ensureLogin = enterHoppiiPortal,
    onReloginStart,
    onRelogin,
  } = {}
) {
  const warnings = [];
  const rawItems = [];
  let pagesFetched = 0;
  let totalPages = scope === "active" ? 1 : null;
  let totalCount = null;
  let truncated = false;
  let sessionRestarts = 0;

  if (scope === "active") {
    const { text: html } = await postHoppiiForm(
      browser,
      "list",
      `${BULLETIN_BASE_URL}getNoticeList.php`,
      {
        method: "getNoticeList",
        type: "99",
        cate: "",
        gadget: "0",
        list: "1",
      },
      { ensureLogin, onReloginStart, onRelogin }
    );
    pagesFetched = 1;
    const parsed = parseNoticeListHtml(html, { scope });
    rawItems.push(...parsed.items);
    warnings.push(...parsed.warnings);
  } else if (scope === "saved") {
    // getNoticePaging.php ignores save=1 and returns full history counts, so paginate getNoticeList.php directly.
    const yearStr = year !== undefined ? String(year) : "";
    for (let page = 1; page <= maxPages; page++) {
      const { text: listHtml, sessionRotated } = await postHoppiiForm(
        browser,
        "list",
        `${BULLETIN_BASE_URL}getNoticeList.php`,
        {
          method: "getNoticeList",
          type: "99",
          cate: "",
          gadget: "0",
          history: "1",
          keyword: "",
          year: yearStr,
          page: String(page),
          save: "1",
          m: "save",
          list: "3",
        },
        { ensureLogin, onReloginStart, onRelogin }
      );
      if (sessionRotated && pagesFetched > 0) {
        if (sessionRestarts >= 1) {
          throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii session rotated repeatedly during pagination. Retry the lookup.");
        }
        sessionRestarts++;
        rawItems.length = 0;
        warnings.length = 0;
        pagesFetched = 0;
        totalPages = null;
        totalCount = null;
        truncated = false;
        page = 0;
        continue;
      }
      pagesFetched++;
      const parsed = parseNoticeListHtml(listHtml, { scope });
      rawItems.push(...parsed.items);
      warnings.push(...parsed.warnings);

      if ((parsed.cardCount ?? 0) < SAVED_BULLETIN_PAGE_SIZE) {
        totalPages = pagesFetched;
        break;
      }
      if (page === maxPages) {
        truncated = true;
        warnings.push({
          code: "HOPPII_PAGINATION_TRUNCATED",
          source: "bulletin",
          scope,
          pages_fetched: pagesFetched,
          max_pages: maxPages,
          message: `Stopped bulletin saved pagination after ${maxPages} page(s); additional pages may exist.`,
        });
      }
    }
  } else {
    const yearStr = year !== undefined ? String(year) : "";
    for (let page = 1; page <= maxPages; page++) {
      const { text: pagingHtml, sessionRotated: pagingRotated } = await postHoppiiForm(
        browser,
        "list",
        `${BULLETIN_BASE_URL}getNoticePaging.php`,
        {
          method: "getNoticePaging",
          filter_string: "",
          type: "99",
          cate: "",
          history: "1",
          keyword: "",
          year: yearStr,
          page: String(page),
          showstudent: "0",
        },
        { ensureLogin, onReloginStart, onRelogin }
      );
      if (pagingRotated && pagesFetched > 0) {
        if (sessionRestarts >= 1) {
          throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii session rotated repeatedly during pagination. Retry the lookup.");
        }
        sessionRestarts++;
        rawItems.length = 0;
        warnings.length = 0;
        pagesFetched = 0;
        totalPages = null;
        totalCount = null;
        truncated = false;
        page = 0;
        continue;
      }
      const paging = parseNoticePaging(pagingHtml);
      if (paging.totalCount !== null) totalCount = Math.max(totalCount ?? 0, paging.totalCount);
      if (paging.totalPages !== null) totalPages = Math.max(totalPages ?? 0, paging.totalPages);

      const { text: listHtml, sessionRotated: listRotated } = await postHoppiiForm(
        browser,
        "list",
        `${BULLETIN_BASE_URL}getNoticeList.php`,
        {
          method: "getNoticeList",
          type: "99",
          cate: "",
          gadget: "0",
          history: "1",
          keyword: "",
          year: yearStr,
          page: String(page),
          showstudent: "0",
          list: "2",
        },
        { ensureLogin, onReloginStart, onRelogin }
      );
      if (listRotated) {
        if (sessionRestarts >= 1) {
          throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii session rotated repeatedly during pagination. Retry the lookup.");
        }
        sessionRestarts++;
        rawItems.length = 0;
        warnings.length = 0;
        pagesFetched = 0;
        totalPages = null;
        totalCount = null;
        truncated = false;
        page = 0;
        continue;
      }
      pagesFetched++;
      const parsed = parseNoticeListHtml(listHtml, { scope });
      rawItems.push(...parsed.items);
      warnings.push(...parsed.warnings);

      const morePagesExpected = paging.hasNext || page < (totalPages ?? 0) || rawItems.length < (totalCount ?? 0);
      if (!morePagesExpected) {
        if (totalPages === null) totalPages = pagesFetched;
        break;
      }

      if (parsed.items.length === 0) {
        truncated = true;
        warnings.push({
          code: "HOPPII_PAGINATION_INCOMPLETE",
          source: "bulletin",
          scope,
          pages_fetched: pagesFetched,
          total_pages: totalPages,
          message: `Stopped bulletin ${scope} pagination on page ${page} because the page returned 0 items while more pages were indicated.`,
        });
        break;
      }

      if (page === maxPages) {
        truncated = true;
        warnings.push({
          code: "HOPPII_PAGINATION_TRUNCATED",
          source: "bulletin",
          scope,
          pages_fetched: pagesFetched,
          total_pages: totalPages,
          total_count: totalCount,
          message: `Stopped bulletin ${scope} pagination after ${maxPages} page(s); additional pages exist.`,
        });
      }
    }
  }

  const items = dedupeItems(rawItems, "bulletin", warnings);
  if (checkCoverage(warnings, "bulletin", pagesFetched, items, totalPages, totalCount)) truncated = true;
  const unreadCount = items.filter((item) => item.is_read === false).length;
  const unknownReadCount = items.filter((item) => item.is_read === null).length;

  return {
    source: "bulletin",
    scope,
    ...(year !== undefined ? { year } : {}),
    items,
    count: items.length,
    ...(totalCount !== null ? { total_count: totalCount } : {}),
    unread_count: unreadCount,
    unknown_read_count: unknownReadCount,
    pages_fetched: pagesFetched,
    total_pages: totalPages !== null ? Math.max(totalPages, pagesFetched) : null,
    truncated,
    warnings,
  };
}

export async function fetchHoppiiMessageDetail(
  browser,
  {
    item_id,
    native_id,
    folder = "inbox",
    user_idx,
    msg_get_all = "0",
    listItem = null,
    ensureLogin = enterHoppiiPortal,
    onRelogin,
    onDispatched,
  }
) {
  const folderSpec = HOPPII_MESSAGE_FOLDERS[folder];
  if (!/^\d{1,20}$/.test(String(user_idx || ""))) {
    throw new UniversityFetchError(
      "ITEM_LOOKUP_INCOMPLETE",
      "Cannot fetch message detail without numeric user_idx from message listing.",
      { source: "messages", item_id }
    );
  }
  const { text: html, reloggedIn } = await postHoppiiForm(
    browser,
    "detail",
    `${MESSAGE_BASE_URL}${folderSpec.detailEndpoint}`,
    {
      method: folderSpec.detailMethod,
      user_idx: String(user_idx),
      msg_idx: String(native_id),
      msg_get_all: String(msg_get_all || "0"),
    },
    { ensureLogin, onDispatched, onRelogin }
  );
  const detail = parseMessageDetailHtml(html, {
    item_id,
    native_id,
    folder,
    expectedUserIdx: user_idx,
    listItem,
  });
  return { detail, reloggedIn };
}

export async function fetchHoppiiBulletinDetail(
  browser,
  {
    item_id,
    native_id,
    scope = "active",
    listItem = null,
    ensureLogin = enterHoppiiPortal,
    onRelogin,
    onDispatched,
  }
) {
  const { text: html, reloggedIn } = await postHoppiiForm(
    browser,
    "detail",
    `${BULLETIN_BASE_URL}getNoticeDetailBody.php`,
    {
      method: "getNoticeDetail",
      notice_idx: String(native_id),
      history: scope === "active" ? "0" : "1",
    },
    { ensureLogin, onDispatched, onRelogin }
  );
  const detail = parseNoticeDetailHtml(html, { item_id, native_id, scope, listItem });
  return { detail, reloggedIn };
}
