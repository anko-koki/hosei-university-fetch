import fs from "node:fs/promises";
import path from "node:path";
import { resolveCacheDir } from "../core/runtime-config.mjs";
import { createHash, randomUUID } from "node:crypto";
import { operationAudit } from "../core/audit.mjs";
import { readLimited } from "../sources/site.mjs";
import { CMS_ORIGIN, CIS_ORIGIN } from "./faculty-news-faculties.mjs";

const CACHE_VERSION = "faculty-news-v3:";
const pending = new Map();
const writeLocks = new Map();
const latestCommittedSeq = new Map();
let nextRequestSeq = 0;
const ttl = value => value.error || value.failed_rows || value.items?.length === 0 || value.skipped_links
  ? 5 * 60_000 : 30 * 60_000;

export const digest = text => createHash("sha256").update(text).digest("hex");

function canonicalCacheUrl(url) {
  const pathname = url.pathname.endsWith("/") ? url.pathname : url.pathname + "/";
  return new URL(url.origin + pathname);
}

function cacheKeyInfo(cacheDir, url) {
  const canonical = canonicalCacheUrl(url);
  const identity = digest(CACHE_VERSION + canonical.href);
  const file = path.join(cacheDir, identity + ".json");
  return { canonical, identity, file };
}

function plainUrl(url) {
  return url && !url.username && !url.password && url.href === url.origin + url.pathname;
}

export function isNewsArticle(url) {
  if (!plainUrl(url)) return false;
  if (url.origin === CMS_ORIGIN) {
    return /^\/[a-z]+\/(?:zaigakusei\/)?(?:info|important|pickup)\/article-[\w-]+\/?$/.test(url.pathname);
  }
  if (url.origin !== CIS_ORIGIN) return false;
  return /^\/news\/20\d{2}\/\d{2}\/\d{2}\/\d+\/?$/.test(url.pathname) ||
    /^\/(?:info\/students|faculty|gs|depts)\/(?:[\w-]+\/)*[\w-]+\/?$/.test(url.pathname);
}

function isNewsList(url) {
  if (!plainUrl(url)) return false;
  if (url.origin === CMS_ORIGIN) return /^\/[a-z]+\/(?:zaigakusei\/)?(?:info|important)\/?$/.test(url.pathname);
  return url.origin === CIS_ORIGIN && /^\/news\/(?:20\d{2}\/?)?$/.test(url.pathname);
}

function allowedRedirect(next, previous) {
  if (!plainUrl(next) || next.origin !== previous.origin) return false;
  if (previous.origin === CIS_ORIGIN && previous.pathname === "/news/") return isNewsList(next);
  return next.pathname.replace(/\/$/, "") === previous.pathname.replace(/\/$/, "");
}

async function fetchStep(initial, parse, maxRedirects) {
  let url = initial;
  const audit = operationAudit();
  const signal = AbortSignal.timeout(12_000);
  const initialCanonical = canonicalCacheUrl(initial).href;
  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    if (!isNewsList(url) && !isNewsArticle(url)) {
      audit.blocked_requests.push({ method: "GET", reason: "faculty_news_url" });
      return { data: { error: "blocked" }, finalUrl: null };
    }
    audit.total_requests++;
    const response = await fetch(url.href, {
      method: "GET", redirect: "manual", credentials: "omit", signal, headers: { Accept: "text/html" },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      const next = location && URL.parse(location, url);
      // Once the archive chose a year, only slash normalization is allowed.
      if (!allowedRedirect(next, url)) {
        url = null;
        continue;
      }
      if (canonicalCacheUrl(next).href !== initialCanonical) {
        return { delegateTo: next, remainingRedirects: maxRedirects - redirects - 1 };
      }
      url = next;
      continue;
    }
    if (response.status !== 200 || !/^text\/html(?:;|$)/i.test(response.headers.get("content-type") || "") ||
        /attachment/i.test(response.headers.get("content-disposition") || "")) {
      await response.body?.cancel();
      return { data: { error: response.status === 404 ? "not_found" : "response" }, finalUrl: url };
    }
    const html = (await readLimited(response, 4 * 1024 * 1024)).toString("utf8");
    return { data: parse(html, url), finalUrl: url };
  }
  return { data: { error: "redirect_limit" }, finalUrl: null };
}

async function readCacheEntry(cacheDir, url) {
  const { identity, file } = cacheKeyInfo(cacheDir, url);
  try {
    const { key, value, checksum } = JSON.parse(await fs.readFile(file, "utf8"));
    const age = Date.now() - Date.parse(value.fetched_at);
    if (key === identity && age >= 0 && age < ttl(value) &&
        checksum === digest(identity + JSON.stringify(value))) {
      return value;
    }
  } catch { /* missing or corrupt cache */ }
  return null;
}

async function writeCacheFile(cacheDir, targetUrl, value, requestSeq) {
  const { identity, file } = cacheKeyInfo(cacheDir, targetUrl);
  const previous = writeLocks.get(file) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    if (requestSeq < (latestCommittedSeq.get(file) ?? 0)) {
      return true;
    }
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
      const checksum = digest(identity + JSON.stringify(value));
      await fs.writeFile(temporary, JSON.stringify({ key: identity, value, checksum }), { flag: "wx", mode: 0o600 });
      await fs.rename(temporary, file);
      latestCommittedSeq.set(file, requestSeq);
      return true;
    } catch {
      await fs.rm(temporary, { force: true }).catch(() => {});
      return false;
    }
  });
  const tracked = current.finally(() => {
    if (writeLocks.get(file) === tracked) writeLocks.delete(file);
  });
  writeLocks.set(file, tracked);
  return await tracked;
}

// Only persist parsed, sanitized data. Never persist exceptions, Location headers or raw HTML.
export async function newsPage(url, parse, { cacheDir, env, runtimeConfig, refresh = false }, maxRedirects = 3) {
  cacheDir = resolveCacheDir("faculty-news", { cacheDir, env, runtimeConfig });
  const { file } = cacheKeyInfo(cacheDir, url);
  const existing = pending.get(file);
  if (existing && (!refresh || existing.refresh)) return existing.promise;
  const requestSeq = ++nextRequestSeq;
  const entry = { refresh, promise: null };
  entry.promise = (async () => {
    if (!refresh) {
      const cached = await readCacheEntry(cacheDir, url);
      if (cached) {
        if (typeof cached.alias_to === "string") {
          const aliasTarget = URL.parse(cached.alias_to);
          if (aliasTarget && isNewsList(aliasTarget)) {
            const targetKey = cacheKeyInfo(cacheDir, aliasTarget).file;
            if (pending.has(targetKey)) return pending.get(targetKey).promise;
            const targetCached = await readCacheEntry(cacheDir, aliasTarget);
            if (targetCached && !targetCached.alias_to) {
              return { ...targetCached, cache: "hit" };
            }
          }
        } else {
          return { ...cached, cache: "hit" };
        }
      }
    }
    const outcome = await fetchStep(url, parse, maxRedirects)
      .catch(() => ({ data: { error: "fetch_failed" }, finalUrl: null }));
    if (outcome.delegateTo) {
      if (outcome.remainingRedirects < 0) {
        const value = { error: "redirect_limit", fetched_at: new Date(Date.now()).toISOString() };
        const wrote = await writeCacheFile(cacheDir, url, value, requestSeq);
        return { ...value, cache: wrote ? "miss" : "unavailable" };
      }
      const delegated = await newsPage(outcome.delegateTo, parse, { cacheDir, refresh }, outcome.remainingRedirects);
      const aliasTarget = canonicalCacheUrl(outcome.delegateTo);
      if (delegated.error !== "blocked" && isNewsList(aliasTarget)) {
        await writeCacheFile(cacheDir, url, { alias_to: aliasTarget.href, fetched_at: delegated.fetched_at }, requestSeq);
      }
      return delegated;
    }
    const value = { ...outcome.data, fetched_at: new Date(Date.now()).toISOString() };
    const wrotePrimary = await writeCacheFile(cacheDir, url, value, requestSeq);
    return { ...value, cache: wrotePrimary ? "miss" : "unavailable" };
  })();
  pending.set(file, entry);
  try {
    return await entry.promise;
  } finally {
    if (pending.get(file) === entry) pending.delete(file);
  }
}
