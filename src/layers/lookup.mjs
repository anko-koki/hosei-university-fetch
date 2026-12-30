import { prepareSources } from "../core/vpn.mjs";
import { SOURCES, RESOLVED_TYPES, UniversityFetchError } from "../core/schema.mjs";
import { assertBaseDirAvailable, assertLedgerBaseDirMatches, loadCourseFolderConfig } from "../core/config.mjs";
import { loadLedger } from "../core/ledger.mjs";
import { resolveItems as resolveLive } from "./resolve.mjs";
import { fetchItems as fetchLive } from "./fetch.mjs";

export { resolveLive as resolveItems };

const ITEM_ID_REF_PATTERN = /^(wc|md|site):[^:/?#\s]+:[a-f0-9]{12}$/;

// A CLI file or MCP caller can supply references, never network destinations or bytes.
export async function fetchItems({
  resolvedItems, resolved_items, item_ids, itemIds, dry_run, dryRun,
  manifestPath, profileDir, port, headed, concurrency, courseMapPath, courseSitesPath,
  destRoot, actor, includeBundles, force, env, runtimeConfig, vpnMode, probe, vpnFallback, pythonBin,
} = {}) {
  const dryRunFlag = dryRun !== undefined ? dryRun : dry_run;
  if (dryRunFlag !== undefined && typeof dryRunFlag !== "boolean") {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "dry_run" must be a boolean.');
  }
  const resolvedInput = resolvedItems !== undefined ? resolvedItems : resolved_items;
  const itemIdList = itemIds !== undefined ? itemIds : item_ids;
  const hasResolved = resolvedInput !== undefined;
  const hasItemIds = itemIdList !== undefined;
  if (hasResolved && hasItemIds) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Specify exactly one of "resolved_items" or "item_ids", not both.'
    );
  }
  if (!hasResolved && !hasItemIds) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Provide exactly one of "resolved_items" or "item_ids".'
    );
  }
  let normalizedItemIds;
  if (hasItemIds) {
    if (!Array.isArray(itemIdList) || itemIdList.length === 0) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        'Parameter "item_ids" must be a non-empty array of item IDs.'
      );
    }
    const seen = new Set();
    normalizedItemIds = [];
    for (const raw of itemIdList) {
      if (typeof raw !== "string" || !ITEM_ID_REF_PATTERN.test(raw)) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          'Parameter "item_ids" must contain item IDs matching "^(wc|md|site):[^:/?#\\s]+:[a-f0-9]{12}$".'
        );
      }
      if (!seen.has(raw)) {
        seen.add(raw);
        normalizedItemIds.push(raw);
      }
    }
  }
  const options = { env, runtimeConfig, vpnMode, probe, vpnFallback, manifestPath, profileDir, port, headed, concurrency, courseMapPath, courseSitesPath, pythonBin };
  let upstreamWarnings = [];
  let upstreamPartial = false;
  let refs;
  if (hasResolved) {
    const isEnvelope = Boolean(resolvedInput && !Array.isArray(resolvedInput) && typeof resolvedInput === "object");
    upstreamWarnings = isEnvelope && Array.isArray(resolvedInput.warnings)
      ? resolvedInput.warnings
      : [];
    upstreamPartial = isEnvelope && resolvedInput.partial === true;
    if (isEnvelope && resolvedInput.ok === false) {
      throw new UniversityFetchError(
        "UPSTREAM_RESOLVE_FAILED",
        "Upstream resolve_items output reported failure (ok: false).",
        { warnings: upstreamWarnings }
      );
    }
    refs = isEnvelope ? resolvedInput.resolved : resolvedInput;
  } else {
    refs = normalizedItemIds.map((item_id) => ({ item_id }));
  }
  if (!Array.isArray(refs) || !refs.length) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Provide item references via "resolved_items" or "item_ids".'
    );
  }
  const groups = new Map();
  for (const ref of refs) {
    const parts = /^(wc|md|site):([^:/?#\s]+):[a-f0-9]{12}$/.exec(ref?.item_id);
    const source = parts && ({ wc: "webclass", md: "moodle", site: "site" })[parts[1]];
    if (!parts || (ref.source !== undefined && ref.source !== source) ||
        (ref.course_code !== undefined && ref.course_code !== parts[2]) ||
        (ref.resolved_type !== undefined && !RESOLVED_TYPES.includes(ref.resolved_type))) {
      throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid item reference or resolved type.");
    }
    const key = parts[1] + ":" + parts[2];
    if (!groups.has(key)) groups.set(key, { source, course: parts[2], itemIds: new Set() });
    groups.get(key).itemIds.add(ref.item_id);
  }
  for (const { source } of groups.values()) await prepareSources(source, SOURCES, { env, runtimeConfig, mode: vpnMode, probe }, vpnFallback);
  const courseConfig = loadCourseFolderConfig(courseMapPath, { env, runtimeConfig });
  const effectiveBaseDir = assertBaseDirAvailable(destRoot ?? courseConfig.baseDir, env);
  const ledger = loadLedger(manifestPath, { env });
  if (ledger.warning) throw new UniversityFetchError("LEDGER_READ_ERROR", "Manifest could not be safely read");
  assertLedgerBaseDirMatches(ledger, effectiveBaseDir, { configPath: courseConfig.path });

  const items = new Map();
  const warnings = [];
  let internalPartial = false;
  const resolveDryRun = Boolean(dryRunFlag);
  for (const group of groups.values()) {
    const report = await resolveLive({ ...options, ...group, all: false, itemIds: [...group.itemIds], dryRun: resolveDryRun });
    if (report.partial === true) internalPartial = true;
    warnings.push(...(report.warnings || []));
    for (const item of report.resolved) items.set(item.item_id, item);
  }
  if (refs.some(ref => !items.has(ref.item_id))) {
    throw new UniversityFetchError("ITEM_NOT_FOUND", "A requested item could not be resolved.", { warnings: [...upstreamWarnings, ...warnings] });
  }
  const fetched = await fetchLive({ ...options, destRoot, actor, includeBundles, force,
    ...(dryRunFlag === undefined ? {} : { dry_run: dryRunFlag }),
    resolvedItems: refs.map(ref => items.get(ref.item_id)) });
  const hasUpstreamFailure = upstreamPartial || upstreamWarnings.some((w) =>
    ["ITEM_NOT_FOUND", "RESOLVE_ITEM_ERROR", "RESOLVE_FAILED", "LISTING_INCOMPLETE"].includes(w?.code)
  );
  return {
    ...fetched,
    partial: Boolean(fetched.partial || (fetched.ok !== false && (hasUpstreamFailure || internalPartial))),
    warnings: [...upstreamWarnings, ...warnings, ...fetched.warnings],
  };
}
