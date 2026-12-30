import { performance } from "node:perf_hooks";
import { DedicatedBrowser } from "../browser/context.mjs";
import { parseSinceMs, parseStrictTimestampMs, tokyoDate } from "../core/dates.mjs";
import { getAuthStatus } from "../core/keychain.mjs";
import { UniversityFetchError } from "../core/schema.mjs";
import { normalizeSearchText } from "../core/text.mjs";
import {
  DEFAULT_BULLETIN_HISTORY_MAX_PAGES,
  resolveHoppiiCacheDir,
  DEFAULT_MESSAGE_MAX_PAGES,
  DETAIL_CACHE_TTL_MS,
  HOPPII_BULLETIN_SCOPES,
  HOPPII_MESSAGE_FOLDERS,
  HOPPII_MESSAGE_RANGES,
  HOPPII_SOURCES,
  LIST_CACHE_TTL_MS,
  MAX_ALLOWED_PAGES,
  coalescedCacheRead,
  fetchHoppiiBulletin,
  fetchHoppiiBulletinDetail,
  fetchHoppiiMessageDetail,
  fetchHoppiiMessages,
  findItemInCachedLists,
  invalidateCachedLists,
  markItemReadInCachedLists,
  parseHoppiiItemId,
  resolveHoppiiCacheScope,
  safeHoppiiError,
  sanitizeHoppiiValue,
  sanitizeWarningMessage,
  toPublicHoppiiItem,
  validateCachedDetailValue,
  validateCachedListValue,
} from "../sources/hoppii.mjs";

function currentAcademicYear(date = tokyoDate()) {
  const [calendarYear, month] = date.split("-").map(Number);
  return calendarYear - (month < 4 ? 1 : 0);
}

function validateBoolean(value, name, defaultValue = false) {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Parameter "${name}" must be a boolean.`);
  }
  return value;
}

function validateMaxPages(value, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > MAX_ALLOWED_PAGES) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Parameter "max_pages" must be an integer between 1 and ${MAX_ALLOWED_PAGES}.`
    );
  }
  return value;
}

function validateHoppiiQuery(query) {
  if (query === undefined) return undefined;
  if (typeof query !== "string" || !normalizeSearchText(query)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "query" must be a non-blank string.');
  }
  return normalizeSearchText(query);
}

function validateListLimit(value) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1 || value > 500) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Parameter "limit" must be an integer between 1 and 500.'
    );
  }
  return value;
}

function parseHoppiiItemDateMs(value) {
  if (typeof value !== "string") return Number.NaN;
  const trimmed = value.trim();
  if (!trimmed) return Number.NaN;
  const spaced = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?$/.exec(trimmed);
  if (spaced) {
    const zone = spaced[5] ?? "+09:00";
    return parseStrictTimestampMs(
      `${spaced[1]}T${spaced[2]}:${spaced[3]}:${spaced[4] ?? "00"}${zone}`
    );
  }
  return parseStrictTimestampMs(trimmed);
}

function validateYear(value, scope, nowDate) {
  if (value === undefined) {
    return scope === "active" ? undefined : currentAcademicYear(nowDate);
  }
  if (!Number.isInteger(value) || value < 2000 || value > 2099) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "year" must be an integer between 2000 and 2099.');
  }
  return value;
}

function validateMessageFolder(value) {
  if (value === undefined) return "inbox";
  if (typeof value !== "string" || !Object.hasOwn(HOPPII_MESSAGE_FOLDERS, value)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid message_folder: ${String(value)}`, {
      allowed: Object.keys(HOPPII_MESSAGE_FOLDERS),
    });
  }
  return value;
}

function validateMessageRange(value) {
  if (value === undefined) return "all";
  if (typeof value !== "string" || !Object.hasOwn(HOPPII_MESSAGE_RANGES, value)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid message_range: ${String(value)}`, {
      allowed: Object.keys(HOPPII_MESSAGE_RANGES),
    });
  }
  return value;
}

function validateBulletinScope(value) {
  if (value === undefined) return "active";
  if (typeof value !== "string" || !HOPPII_BULLETIN_SCOPES.includes(value)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid bulletin_scope: ${String(value)}`, {
      allowed: [...HOPPII_BULLETIN_SCOPES],
    });
  }
  return value;
}

function hasPartialListWarning(warnings = []) {
  return warnings.some((w) =>
    w.code.endsWith("_PARSE_ERROR") ||
    w.code.endsWith("_UNRECOGNIZED") ||
    w.code === "HOPPII_PAGINATION_INCOMPLETE" ||
    w.code.endsWith("_READ_STATE_UNKNOWN")
  );
}

function shouldCacheListResult(value) {
  return !(value?.warnings || []).some((w) => w.code.endsWith("_UNRECOGNIZED"));
}

function hoppiiSession(profileDir, launchBrowser, accountIdentity, { getAccountStatus, env, runtimeConfig } = {}) {
  let browser;
  const getBrowser = () => (browser ??= Promise.resolve().then(launchBrowser));
  const readIdentity = async () => {
    try {
      if (accountIdentity !== undefined) {
        // A trusted caller can attest the principal locally, including for offline cache hits.
        const identity = typeof accountIdentity === "function" ? await accountIdentity() : accountIdentity;
        const scope = resolveHoppiiCacheScope({ profileDir, env, runtimeConfig, accountIdentity: identity ?? null });
        return { principal: scope, sessionId: null, scope, trusted: true };
      }
      // Snapshot auth status once per check so principal and cache scope always derive from the same state.
      const auth = (getAccountStatus ?? getAuthStatus)({ env: env ?? process.env, runtimeConfig })?.webclass ?? null;
      const validAuth =
        auth &&
        auth.configured !== false &&
        typeof auth.username === "string" &&
        auth.username.trim() &&
        auth.backend !== "unknown"
          ? auth
          : null;
      const principal = validAuth
        ? resolveHoppiiCacheScope({ profileDir, env, runtimeConfig, accountIdentity: { ...validAuth, sessionId: "principal-only" } })
        : null;
      const sessionId = (await (await getBrowser()).hoppiiSessionId?.()) || null;
      const scope =
        validAuth && sessionId
          ? resolveHoppiiCacheScope({ profileDir, env, runtimeConfig, accountIdentity: { ...validAuth, sessionId } })
          : null;
      return { principal, sessionId, scope, trusted: false };
    } catch {
      return { principal: null, sessionId: null, scope: null, trusted: false };
    }
  };
  let observed = false;
  let observedPrincipal = null;
  let observedSession = null;
  let activeScope = null;
  let sessionEpoch = 0;
  const checkScope = async ({ allowSessionRotation = false } = {}) => {
    const current = await readIdentity();
    if (!observed) {
      observed = true;
      observedPrincipal = current.principal;
      observedSession = current.sessionId;
      activeScope = current.scope;
      return { scopeId: activeScope, rotated: false };
    }
    if (observedPrincipal !== current.principal) {
      throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii account or session changed during the request. Retry the lookup.");
    }
    if (current.trusted) {
      activeScope = current.scope;
      return { scopeId: activeScope, rotated: false };
    }
    const sessionChanged = observedSession !== current.sessionId;
    if (sessionChanged && !allowSessionRotation) {
      throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii account or session changed during the request. Retry the lookup.");
    }
    // If session continuity cannot be verified across relogin (e.g. sessionId remained null), treat as rotated.
    const unverifiedRelogin = allowSessionRotation && (observedSession === null || current.sessionId === null);
    const rotated = sessionChanged || unverifiedRelogin;
    if (sessionChanged) {
      observedSession = current.sessionId;
    }
    if (rotated) {
      sessionEpoch++;
    }
    activeScope = current.scope;
    return { scopeId: activeScope, rotated };
  };
  const getScope = () => activeScope;
  const getSessionEpoch = () => sessionEpoch;
  const hasVerifiedSession = () => accountIdentity !== undefined || observedSession !== null;
  const close = async () => {
    try {
      await (await browser)?.close();
    } catch {
      // Cleanup cannot replace a completed response or an error carrying dispatch metadata.
    }
  };
  return { getBrowser, checkScope, getScope, getSessionEpoch, hasVerifiedSession, close };
}

export async function listHoppiiItems(...args) {
  try {
    return await listItems(...args);
  } catch (err) {
    throw safeHoppiiError(err);
  }
}

async function listItems(
  {
    source = "all",
    message_folder,
    message_range,
    bulletin_scope,
    year,
    max_pages,
    refresh = false,
    profileDir,
    port,
    headed = false,
    cacheDir, env, runtimeConfig, pythonBin,
    unread_only, unreadOnly: unreadOnlyOption, query, limit, since,
  } = {},
  {
    launchBrowser = () => DedicatedBrowser.launch({ profileDir, port, headed, env, runtimeConfig, pythonBin }),
    fetchMessages = fetchHoppiiMessages,
    fetchBulletin = fetchHoppiiBulletin,
    now = () => Date.now(),
    listTtlMs = LIST_CACHE_TTL_MS,
    accountIdentity,
    getAccountStatus,
  } = {}
) {
  const tStart = performance.now();
  if (typeof source !== "string") {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "source" must be a string.', {
      allowed: [...HOPPII_SOURCES, "all"],
    });
  }
  const targets =
    source === "all"
      ? [...HOPPII_SOURCES]
      : HOPPII_SOURCES.includes(source)
        ? [source]
        : null;
  if (!targets) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid source: ${source}`, {
      allowed: [...HOPPII_SOURCES, "all"],
    });
  }

  const unreadOnly = validateBoolean(
    unreadOnlyOption !== undefined ? unreadOnlyOption : unread_only,
    "unread_only",
    false
  );
  const queryKey = validateHoppiiQuery(query);
  const limitCount = validateListLimit(limit);
  const sinceMs = parseSinceMs(since);
  const folder = validateMessageFolder(message_folder);
  const range = validateMessageRange(message_range);
  const scope = validateBulletinScope(bulletin_scope);
  const today = tokyoDate(new Date(now()));
  const resolvedYear = validateYear(year, scope, today);
  const refreshFlag = validateBoolean(refresh, "refresh", false);
  const messageMaxPages = validateMaxPages(max_pages, DEFAULT_MESSAGE_MAX_PAGES);
  const bulletinMaxPages = validateMaxPages(max_pages, DEFAULT_BULLETIN_HISTORY_MAX_PAGES);
  cacheDir = resolveHoppiiCacheDir(cacheDir, { env, runtimeConfig });
  const { getBrowser, checkScope, getScope, getSessionEpoch, hasVerifiedSession, close } = hoppiiSession(profileDir, launchBrowser, accountIdentity, { getAccountStatus, env, runtimeConfig });

  const items = [];
  const coverage = [];
  const warnings = [];
  const errors = [];

  try {
    let multiSourceRestarts = 0;
    for (let targetIdx = 0; targetIdx < targets.length; targetIdx++) {
      const src = targets[targetIdx];
      const epochBefore = getSessionEpoch();
      let reloginAttempted = false;
      const { scopeId } = await checkScope();
      const cacheKey =
        src === "messages"
          ? { source: "messages", folder, range, max_pages: messageMaxPages }
          : { source: "bulletin", scope, ...(scope !== "active" ? { year: resolvedYear, max_pages: bulletinMaxPages } : {}) };

      try {
        const { value, cache, fetched_at } = await coalescedCacheRead(
          cacheDir,
          "list",
          scopeId,
          cacheKey,
          {
            ttlMs: listTtlMs,
            refresh: refreshFlag,
            now,
            resolveScope: getScope,
            validate: (v) =>
              validateCachedListValue(v, {
                source: src,
                ...(src === "messages" ? { folder } : { scope }),
              }),
            shouldCache: shouldCacheListResult,
          },
          async ({ onScopeChanged } = {}) => {
            const onReloginStart = () => {
              reloginAttempted = true;
            };
            const onRelogin = async () => {
              const next = await checkScope({ allowSessionRotation: true });
              await onScopeChanged?.(next.scopeId);
              return next;
            };
            const browser = await getBrowser();
            const result = src === "messages"
              ? await fetchMessages(browser, { folder, range, maxPages: messageMaxPages, today, onReloginStart, onRelogin })
              : await fetchBulletin(browser, { scope, year: resolvedYear, maxPages: bulletinMaxPages, onReloginStart, onRelogin });
            await checkScope();
            return result;
          }
        );

        await checkScope();
        if (getSessionEpoch() !== epochBefore && coverage.length > 0) {
          if (multiSourceRestarts >= 1) {
            throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii session changed across aggregated sources. Retry the lookup.");
          }
          multiSourceRestarts++;
          items.length = 0;
          coverage.length = 0;
          warnings.length = 0;
          errors.length = 0;
          targetIdx = -1;
          continue;
        }
        const publicItems = value.items.map(toPublicHoppiiItem);
        items.push(...publicItems);
        const sourceWarnings = [...(value.warnings || [])];
        if (cache === "unavailable") {
          sourceWarnings.push({
            code: "HOPPII_CACHE_UNAVAILABLE",
            source: src,
            message: "Could not persist Hoppii list cache with 0600 permissions; returning live data.",
          });
        }
        warnings.push(...sourceWarnings);
        coverage.push({
          source: src,
          status: value.truncated || hasPartialListWarning(sourceWarnings) ? "partial" : "ok",
          ...(src === "messages"
            ? { folder: value.folder, range: value.range }
            : { scope: value.scope, ...(value.year !== undefined ? { year: value.year } : {}) }),
          count: publicItems.length,
          ...(value.total_count !== undefined ? { total_count: value.total_count } : {}),
          unread_count: value.unread_count,
          unknown_read_count: value.unknown_read_count ?? publicItems.filter((i) => i.is_read === null).length,
          pages_fetched: value.pages_fetched,
          total_pages: value.total_pages,
          truncated: Boolean(value.truncated),
          cache,
          fetched_at,
        });
      } catch (err) {
        if (targets.length === 1 || err?.code === "HOPPII_ACCOUNT_CHANGED") throw err;
        if (coverage.length > 0) {
          // Re-verify principal/session continuity even if re-authentication threw before onRelogin ran.
          await checkScope();
          if (reloginAttempted && !hasVerifiedSession()) {
            throw new UniversityFetchError(
              "HOPPII_ACCOUNT_CHANGED",
              "Hoppii re-authentication failed without a verifiable session; retry the lookup."
            );
          }
        }
        if (getSessionEpoch() !== epochBefore && coverage.length > 0) {
          if (multiSourceRestarts >= 1) {
            throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii session changed across aggregated sources. Retry the lookup.");
          }
          multiSourceRestarts++;
          items.length = 0;
          coverage.length = 0;
          warnings.length = 0;
          errors.length = 0;
          targetIdx = -1;
          continue;
        }
        const safeMessage = sanitizeWarningMessage(err);
        const info = {
          source: src,
          code: sanitizeHoppiiValue(err?.code || "SOURCE_ERROR"),
          message: safeMessage,
        };
        errors.push(info);
        warnings.push({
          code: "HOPPII_SOURCE_FAILED",
          source: info.source,
          cause_code: info.code,
          message: info.message,
        });
        coverage.push({
          source: src,
          status: "failed",
          error: { code: info.code, message: info.message },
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

    const folderTracksRead = HOPPII_MESSAGE_FOLDERS[folder].tracksReadState;
    const hasFilter = unreadOnly || queryKey !== undefined || sinceMs !== undefined || limitCount !== undefined;
    const filtered = items.filter((item) => {
      if (unreadOnly && item.is_read !== false) return false;
      if (queryKey !== undefined) {
        const fields = [
          item.title,
          item.sender,
          item.sender_affiliation,
          item.category,
          item.body_preview,
        ];
        if (!fields.some((value) => normalizeSearchText(value).includes(queryKey))) return false;
      }
      if (sinceMs !== undefined) {
        const rawDate = item.source === "bulletin" ? item.start_at : item.sent_date;
        const itemMs = parseHoppiiItemDateMs(rawDate);
        if (!Number.isFinite(itemMs) || itemMs < sinceMs) return false;
      }
      return true;
    });
    const totalCount = filtered.length;
    const returnedItems = limitCount !== undefined ? filtered.slice(0, limitCount) : filtered;
    const messageItems = returnedItems.filter((i) => i.source === "messages");
    const bulletinItems = returnedItems.filter((i) => i.source === "bulletin");

    return {
      ok: true,
      source,
      fetched_at: new Date(now()).toISOString(),
      counts: {
        total: returnedItems.length,
        messages: messageItems.length,
        bulletin: bulletinItems.length,
        unread_messages: folderTracksRead ? messageItems.filter((i) => i.is_read === false).length : 0,
        unknown_read_messages: folderTracksRead ? messageItems.filter((i) => i.is_read === null).length : 0,
        unread_bulletin: bulletinItems.filter((i) => i.is_read === false).length,
        unknown_read_bulletin: bulletinItems.filter((i) => i.is_read === null).length,
      },
      coverage,
      ...(hasFilter ? { total_count: totalCount, truncated: returnedItems.length < totalCount } : {}),
      items: returnedItems,
      timings_ms: {
        total_ms: Math.round(performance.now() - tStart),
      },
      warnings,
    };
  } finally {
    await close();
  }
}

function normalizeDetailResult(raw) {
  if (raw && typeof raw === "object" && "detail" in raw && raw.detail && typeof raw.detail === "object") {
    return { detail: raw.detail, reloggedIn: Boolean(raw.reloggedIn) };
  }
  return { detail: raw, reloggedIn: false };
}

export async function getHoppiiItem(...args) {
  try {
    return await getItem(...args);
  } catch (err) {
    throw safeHoppiiError(err);
  }
}

async function getItem(
  {
    item_id,
    source,
    message_folder,
    message_range,
    bulletin_scope,
    max_pages,
    refresh = false,
    profileDir,
    port,
    headed = false,
    cacheDir, env, runtimeConfig, pythonBin,
  } = {},
  {
    launchBrowser = () => DedicatedBrowser.launch({ profileDir, port, headed, env, runtimeConfig, pythonBin }),
    fetchMessages = fetchHoppiiMessages,
    fetchBulletin = fetchHoppiiBulletin,
    fetchMessageDetail = fetchHoppiiMessageDetail,
    fetchBulletinDetail = fetchHoppiiBulletinDetail,
    now = () => Date.now(),
    listTtlMs = LIST_CACHE_TTL_MS,
    detailTtlMs = DETAIL_CACHE_TTL_MS,
    accountIdentity,
    getAccountStatus,
  } = {}
) {
  cacheDir = resolveHoppiiCacheDir(cacheDir, { env, runtimeConfig });
  const tStart = performance.now();
  const parsedId = parseHoppiiItemId(item_id);
  if (!parsedId) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Parameter "item_id" must be a string matching "hoppii:msg:<digits>" or "hoppii:bulletin:<digits>".'
    );
  }
  if (source !== undefined && (typeof source !== "string" || source !== parsedId.source)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Parameter "source" (${String(source)}) does not match item_id prefix (${parsedId.source}).`
    );
  }

  const cleanItemId = item_id.trim();
  const targetSource = parsedId.source;
  const nativeId = parsedId.native_id;
  const folder = validateMessageFolder(message_folder);
  const range = validateMessageRange(message_range);
  const scope = validateBulletinScope(bulletin_scope);
  const lookupMaxPages = validateMaxPages(max_pages, MAX_ALLOWED_PAGES);
  const refreshFlag = validateBoolean(refresh, "refresh", false);
  const folderSpec = HOPPII_MESSAGE_FOLDERS[folder];
  const tracksReadState = targetSource === "bulletin" || folderSpec.tracksReadState;

  const detailCacheKey =
    targetSource === "messages"
      ? { source: "messages", folder, native_id: nativeId }
      : { source: "bulletin", scope, native_id: nativeId };

  const { getBrowser, checkScope, getScope, close } = hoppiiSession(profileDir, launchBrowser, accountIdentity, { getAccountStatus, env, runtimeConfig });
  const today = tokyoDate(new Date(now()));
  let reauthenticated = false;

  async function resolveListContext(warnings, { forceLive = false, onScopeChanged } = {}) {
    const activeScopeId = getScope();
    if (!refreshFlag && !forceLive) {
      const cached = await findItemInCachedLists(cacheDir, activeScopeId, {
        source: targetSource,
        ...(targetSource === "messages" ? { folder } : { scope }),
        itemId: cleanItemId,
        now: now(),
      });
      if (cached) {
        const list = cached.listValue;
        warnings.push(...(list.warnings ?? []));
        if (list.truncated && !warnings.some(w => w.code.startsWith("HOPPII_PAGINATION_"))) {
          warnings.push({
            code: "HOPPII_PAGINATION_INCOMPLETE", source: targetSource,
            message: "The cached listing used for this lookup was truncated.",
          });
        }
        return { entry: cached.item, readStateSource: "cached_list", lookupIncomplete: list.truncated || hasPartialListWarning(warnings) };
      }
    }

    const onListRelogin = async () => {
      reauthenticated = true;
      const next = await checkScope({ allowSessionRotation: true });
      await onScopeChanged?.(next.scopeId);
      return next;
    };

    if (targetSource === "messages") {
      const list = await fetchMessages(await getBrowser(), {
        folder, range, maxPages: lookupMaxPages, today, stopWhenItemId: cleanItemId, onRelogin: onListRelogin,
      });
      warnings.push(...(list.warnings ?? []));
      const entry = list.items.find(i => i.item_id === cleanItemId) || null;
      return {
        entry, readStateSource: entry ? "live_list" : "unknown",
        lookupIncomplete: list.truncated || hasPartialListWarning(warnings),
      };
    }

    if (scope === "active") {
      const activeKey = { source: "bulletin", scope: "active" };
      const listData = await coalescedCacheRead(
        cacheDir,
        "list",
        activeScopeId,
        activeKey,
        {
          ttlMs: listTtlMs,
          refresh: refreshFlag || forceLive,
          now,
          resolveScope: getScope,
          validate: (v) => validateCachedListValue(v, { source: "bulletin", scope: "active" }),
          shouldCache: shouldCacheListResult,
        },
        async ({ onScopeChanged: onListScopeChanged } = {}) => {
          const result = await fetchBulletin(await getBrowser(), {
            scope: "active",
            onRelogin: async () => {
              reauthenticated = true;
              const next = await checkScope({ allowSessionRotation: true });
              await onListScopeChanged?.(next.scopeId);
              await onScopeChanged?.(next.scopeId);
              return next;
            },
          });
          await checkScope();
          return result;
        }
      );
      if (listData.reauthenticated) reauthenticated = true;
      if (listData.cache === "unavailable") {
        warnings.push({
          code: "HOPPII_CACHE_UNAVAILABLE",
          source: "bulletin",
          message: "Could not persist Hoppii bulletin list cache with 0600 permissions.",
        });
      }
      for (const w of listData.value.warnings || []) {
        warnings.push(w);
      }
      const entry = listData.value.items.find((i) => i.item_id === cleanItemId) || null;
      return {
        entry,
        readStateSource: entry ? (listData.cache === "hit" ? "cached_list" : "live_list") : "unknown",
        lookupIncomplete: false,
      };
    }

    return { entry: null, readStateSource: "unknown", lookupIncomplete: false };
  }

  try {
    const { scopeId } = await checkScope();
    const cachedResult = await coalescedCacheRead(
      cacheDir,
      "detail",
      scopeId,
      detailCacheKey,
      {
        ttlMs: detailTtlMs,
        lookupKey: targetSource === "messages" ? { range, maxPages: lookupMaxPages } : { maxPages: lookupMaxPages },
        withMeta: true,
        refresh: refreshFlag,
        now,
        resolveScope: getScope,
        validate: (v) =>
          validateCachedDetailValue(v, {
            source: targetSource,
            item_id: cleanItemId,
            ...(targetSource === "messages" ? { folder } : { scope }),
          }),
      },
      async ({ onScopeChanged } = {}) => {
        let warnings = [];
        let listContext = await resolveListContext(warnings, { onScopeChanged });
        let detailRotationRetries = 0;
        let detailDispatched = false;
        let lastReadStateSource = listContext.readStateSource;

        try {
          while (true) {
            const { entry: listEntry, readStateSource, lookupIncomplete } = listContext;
            lastReadStateSource = readStateSource;

            if (targetSource === "messages" && !listEntry) {
              if (lookupIncomplete) {
                throw new UniversityFetchError(
                  "ITEM_LOOKUP_INCOMPLETE",
                  `Message ${cleanItemId} was not found in Hoppii folder "${folder}", and the listing was incomplete or truncated.`,
                  { source: "messages", item_id: cleanItemId, folder, range, max_pages: lookupMaxPages }
                );
              }
              throw new UniversityFetchError(
                "ITEM_NOT_FOUND",
                `Message ${cleanItemId} was not found in Hoppii folder "${folder}".`,
                { source: "messages", item_id: cleanItemId, folder }
              );
            }

            await checkScope();
            const isReadBefore = tracksReadState ? (listEntry ? listEntry.is_read : null) : null;
            const onDispatched = ({ reloggedIn } = {}) => {
              if (reloggedIn) reauthenticated = true;
              detailDispatched = true;
            };
            const onDetailRelogin = async () => {
              reauthenticated = true;
              const next = await checkScope({ allowSessionRotation: true });
              await onScopeChanged?.(next.scopeId);
              if (next.rotated) {
                // Never reuse pre-rotation list metadata / user_idx across a rotated or unverified session.
                throw new UniversityFetchError("HOPPII_SESSION_ROTATED_RETRY", "Hoppii session rotated during detail lookup.");
              }
              return next;
            };

            let rawDetail;
            try {
              const browser = await getBrowser();
              rawDetail =
                targetSource === "messages"
                  ? await fetchMessageDetail(browser, {
                      item_id: cleanItemId,
                      native_id: nativeId,
                      folder,
                      user_idx: listEntry._detail_params?.user_idx,
                      msg_get_all: listEntry._detail_params?.msg_get_all ?? "0",
                      listItem: listEntry,
                      onDispatched,
                      onRelogin: onDetailRelogin,
                    })
                  : await fetchBulletinDetail(browser, {
                      item_id: cleanItemId,
                      native_id: nativeId,
                      scope,
                      listItem: listEntry,
                      onDispatched,
                      onRelogin: onDetailRelogin,
                    });
              detailDispatched = true;
              await checkScope();
            } catch (err) {
              if (err?.code === "HOPPII_SESSION_ROTATED_RETRY") {
                if (detailRotationRetries >= 1) {
                  throw new UniversityFetchError("HOPPII_ACCOUNT_CHANGED", "Hoppii session rotated repeatedly during detail lookup. Retry the lookup.");
                }
                detailRotationRetries++;
                warnings = [];
                listContext = await resolveListContext(warnings, { forceLive: true, onScopeChanged });
                continue;
              }
              throw err;
            }

            const { detail, reloggedIn } = normalizeDetailResult(rawDetail);
            const loginChanged = reauthenticated || reloggedIn;
            const currentNow = now();

            if (tracksReadState && readStateSource === "cached_list") {
              warnings.push({
                code: "HOPPII_READ_STATE_ESTIMATED", source: targetSource, item_id: cleanItemId,
                message: "Prior read state was estimated from a cached listing and may be out of date.",
              });
            }
            let readStateChanged;
            if (!tracksReadState) {
              readStateChanged = false;
            } else if (!loginChanged && isReadBefore === false) {
              readStateChanged = true;
              if (targetSource === "messages" && !detail.opened_date) {
                detail.opened_date = tokyoDate(new Date(currentNow));
              }
              warnings.push({
                code: "HOPPII_MARKED_READ",
                source: targetSource,
                item_id: cleanItemId,
                message: readStateSource === "cached_list"
                  ? "The cached listing indicated an unread item. Opening it likely marked it as read."
                  : "Opening this unread item on Hoppii marked it as read on the server.",
              });
            } else if (isReadBefore === true && !loginChanged) {
              readStateChanged = false;
            } else {
              readStateChanged = null;
              warnings.push({
                code: "HOPPII_READ_STATE_MAY_HAVE_CHANGED",
                source: targetSource,
                item_id: cleanItemId,
                message: loginChanged
                  ? "Re-authentication occurred before fetching detail; Hoppii may have marked this item as read."
                  : "Prior unread state was unknown; Hoppii may have marked this item as read.",
              });
            }

            if (tracksReadState) {
              const activeScopeId = getScope();
              const updateRes = activeScopeId
                ? await markItemReadInCachedLists(cacheDir, activeScopeId, cleanItemId, {
                    source: targetSource,
                    ...(targetSource === "messages" ? { folder } : { scope }),
                    openedDate: targetSource === "messages" ? detail.opened_date : null,
                    now: currentNow,
                  })
                : { updated: 0, failed: 0 };
              if (updateRes.failed > 0) {
                warnings.push({
                  code: "HOPPII_LIST_CACHE_UPDATE_FAILED",
                  source: targetSource,
                  item_id: cleanItemId,
                  message: "Could not synchronize updated read state to all cached Hoppii list files.",
                });
              }
            }

            return {
              value: detail,
              meta: {
                readStateChanged,
                readStateSource: tracksReadState ? readStateSource : "not_applicable",
                warnings,
              },
            };
          }
        } catch (err) {
          if (!detailDispatched || !tracksReadState) throw err;
          const failure = safeHoppiiError(err);
          const activeScopeId = getScope();
          const invalidation = activeScopeId
            ? await invalidateCachedLists(cacheDir, activeScopeId, {
                source: targetSource,
                ...(targetSource === "messages" ? { folder } : { scope }),
                now: now(),
              })
            : { removed: 0, failed: 0 };
          Object.assign(failure.details, {
            source: targetSource, item_id: cleanItemId,
            read_state_changed: null, read_state_source: lastReadStateSource,
            read_state_may_have_changed: true,
            warning_code: "HOPPII_READ_STATE_MAY_HAVE_CHANGED",
            ...(invalidation.failed ? {
              cache_invalidation_failed: invalidation.failed,
              warnings: [{ code: "HOPPII_LIST_CACHE_INVALIDATION_FAILED", source: targetSource,
                message: "Could not invalidate all cached lists after detail dispatch." }],
            } : {}),
          });
          throw failure;
        }
      }
    );

    try {
      await checkScope();
    } catch (err) {
      if (cachedResult.meta) {
        err.details.read_state_changed = cachedResult.meta.readStateChanged;
        err.details.read_state_source = cachedResult.meta.readStateSource;
        err.details.warnings = cachedResult.meta.warnings;
      }
      throw err;
    }
    const fetchMeta = cachedResult.meta ?? {
      readStateChanged: false,
      readStateSource: tracksReadState ? "detail_cache" : "not_applicable",
      warnings: [],
    };
    const warnings = [...fetchMeta.warnings];
    if (cachedResult.cache === "unavailable") {
      warnings.push({
        code: "HOPPII_CACHE_UNAVAILABLE",
        source: targetSource,
        message: "Could not persist Hoppii detail cache with 0600 permissions; returning live data.",
      });
    }

    return {
      ok: true,
      source: targetSource,
      item_id: cleanItemId,
      detail_status: "fetched",
      read_state_changed: fetchMeta.readStateChanged,
      read_state_source: fetchMeta.readStateSource,
      cache: cachedResult.cache,
      fetched_at: cachedResult.fetched_at,
      item: toPublicHoppiiItem(cachedResult.value),
      timings_ms: { total_ms: Math.round(performance.now() - tStart) },
      warnings,
    };
  } finally {
    await close();
  }
}
