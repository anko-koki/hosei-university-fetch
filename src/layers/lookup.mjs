import { prepareSources } from "../core/vpn.mjs";
import { SOURCES, RESOLVED_TYPES, UniversityFetchError } from "../core/schema.mjs";
import { assertBaseDirAvailable, assertLedgerBaseDirMatches, loadCourseFolderConfig } from "../core/config.mjs";
import { loadLedger } from "../core/ledger.mjs";
import { resolveItems as resolveLive } from "./resolve.mjs";
import { fetchItems as fetchLive } from "./fetch.mjs";

export { resolveLive as resolveItems };

// A CLI file or MCP caller can supply references, never network destinations or bytes.
export async function fetchItems({
  resolvedItems, manifestPath, profileDir, port, headed, concurrency, courseMapPath, courseSitesPath,
  destRoot, actor, includeBundles, force, env, runtimeConfig, vpnMode, probe, vpnFallback, pythonBin,
} = {}) {
  const options = { env, runtimeConfig, vpnMode, probe, vpnFallback, manifestPath, profileDir, port, headed, concurrency, courseMapPath, courseSitesPath, pythonBin };
  const isEnvelope = Boolean(resolvedItems && !Array.isArray(resolvedItems) && typeof resolvedItems === "object");
  const upstreamWarnings = isEnvelope && Array.isArray(resolvedItems.warnings)
    ? resolvedItems.warnings
    : [];
  const upstreamPartial = isEnvelope && resolvedItems.partial === true;
  if (isEnvelope && resolvedItems.ok === false) {
    throw new UniversityFetchError(
      "UPSTREAM_RESOLVE_FAILED",
      "Upstream resolve_items output reported failure (ok: false).",
      { warnings: upstreamWarnings }
    );
  }
  const refs = isEnvelope ? resolvedItems.resolved : resolvedItems;
  if (!Array.isArray(refs) || !refs.length) throw new UniversityFetchError("INVALID_ARGUMENT", "Provide item references.");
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
  for (const group of groups.values()) {
    const report = await resolveLive({ ...options, ...group, all: false, itemIds: [...group.itemIds] });
    if (report.partial === true) internalPartial = true;
    warnings.push(...(report.warnings || []));
    for (const item of report.resolved) items.set(item.item_id, item);
  }
  if (refs.some(ref => !items.has(ref.item_id))) {
    throw new UniversityFetchError("ITEM_NOT_FOUND", "A requested item could not be resolved.", { warnings: [...upstreamWarnings, ...warnings] });
  }
  const fetched = await fetchLive({ ...options, destRoot, actor, includeBundles, force,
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
