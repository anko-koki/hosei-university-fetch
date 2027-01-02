import crypto from "node:crypto";
import { normalizeUrl } from "./id.mjs";
import { commitLedgerTransaction } from "./ledger-commit.mjs";
import { redactText } from "./redact.mjs";
import { UniversityFetchError } from "./schema.mjs";
import { expandHomePath, resolveConfigDir } from "./runtime-config.mjs";
import { assertNoChildProcessDebug } from "./keychain.mjs";
import { isRepoConfigPath } from "./path-guard.mjs";
import fs from "node:fs";
import path from "node:path";

export { commitLedgerTransaction } from "./ledger-commit.mjs";

export function resolveManifestPath(env = process.env) {
  return env.UNIVERSITY_FETCH_MANIFEST_PATH
    ? path.resolve(expandHomePath(env.UNIVERSITY_FETCH_MANIFEST_PATH, env))
    : path.join(resolveConfigDir(env), "manifest.json");
}
export const DEFAULT_MANIFEST_PATH = resolveManifestPath();

/**
 * Read the local fetch ledger (manifest.json) if present.
 * Schema:
 * {
 *   "version": 1,
 *   "entries": {
 *     "<item_id>": {
 *       "item_id": "...",
 *       "artifacts": [{ "name": "...", "path": "...", "sha256": "...", "size": 123 }],
 *       "fetched_at": "2026-11-28T00:00:00Z",
 *       "actor": "antigravity | codex | muse"
 *     }
 *   }
 * }
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateLedgerEntries(entries) {
  for (const [itemId, entry] of Object.entries(entries)) {
    if (!isPlainObject(entry)) {
      throw new Error(`Invalid manifest entry for "${itemId}": expected object`);
    }
    if (entry.artifacts === undefined || entry.artifacts === null) {
      continue;
    }
    if (!Array.isArray(entry.artifacts)) {
      throw new Error(`Invalid manifest entry for "${itemId}": artifacts must be an array or null`);
    }
    for (const art of entry.artifacts) {
      if (!isPlainObject(art)) {
        throw new Error(`Invalid manifest entry for "${itemId}": artifact must be an object`);
      }
      if (art.extracted_files === undefined || art.extracted_files === null) {
        continue;
      }
      if (!Array.isArray(art.extracted_files)) {
        throw new Error(`Invalid manifest entry for "${itemId}": extracted_files must be an array or null`);
      }
      for (const member of art.extracted_files) {
        if (!isPlainObject(member)) {
          throw new Error(`Invalid manifest entry for "${itemId}": extracted_files item must be an object`);
        }
      }
    }
  }
}

export function loadLedger(manifestPath, { env } = {}) {
  manifestPath = manifestPath === undefined
    ? resolveManifestPath(env)
    : manifestPath
      ? path.resolve(expandHomePath(manifestPath, env))
      : manifestPath;
  if (!manifestPath) {
    return {
      path: manifestPath,
      exists: false,
      version: 1,
      entries: {},
      warning: null,
    };
  }

  let raw;
  try {
    raw = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        path: manifestPath,
        exists: false,
        version: 1,
        entries: {},
        warning: null,
      };
    }
    return {
      path: manifestPath,
      exists: true,
      version: 1,
      entries: {},
      warning: {
        code: "LEDGER_READ_ERROR",
        message: `Failed to read manifest at ${manifestPath}: ${err?.message || "filesystem access error"}`,
      },
    };
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || !isPlainObject(parsed.entries)) {
      throw new Error("Unsupported manifest format");
    }
    validateLedgerEntries(parsed.entries);
    const entries = parsed.entries;
    return {
      path: manifestPath,
      exists: true,
      version: parsed?.version ?? 1,
      base_dir: typeof parsed.base_dir === "string" && parsed.base_dir.trim() ? parsed.base_dir : null,
      entries,
      warning: null,
    };
  } catch (err) {
    return {
      path: manifestPath,
      exists: true,
      version: 1,
      entries: {},
      warning: {
        code: "LEDGER_READ_ERROR",
        message: `Failed to parse manifest at ${manifestPath}: ${err.message}`,
      },
    };
  }
}

export function isAlreadyFetched(ledger, itemId) {
  if (!ledger || !ledger.entries || !itemId) return false;
  return Object.hasOwn(ledger.entries, itemId) && ledger.entries[itemId]?.status !== "unavailable";
}

/**
 * Check if all recorded file paths for an existing ledger entry still exist on disk.
 */
export function areRecordedArtifactsPresent(entry) {
  if (!entry || !Array.isArray(entry.artifacts)) return false;
  for (const art of entry.artifacts) {
    for (const file of [art, ...(art.extracted_files || [])]) {
      if (!file?.path) return false;
      let stat;
      try {
        stat = fs.lstatSync(file.path);
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
        throw new UniversityFetchError(
          "ARTIFACT_READ_ERROR",
          `Failed to stat recorded artifact ${file.path} (possibly offline cloud placeholder or unreadable): ${err.message}`,
          { path: file.path, cause_code: err?.code || null }
        );
      }
      if (!stat.isFile() || stat.size !== file.size) return false;
      let buffer;
      try {
        buffer = fs.readFileSync(file.path);
      } catch (err) {
        if (err?.code === "ENOENT") return false;
        throw new UniversityFetchError(
          "ARTIFACT_READ_ERROR",
          `Failed to read recorded artifact ${file.path} (possibly offline cloud placeholder or unreadable): ${err.message}`,
          { path: file.path, cause_code: err?.code || null }
        );
      }
      if (crypto.createHash("sha256").update(buffer).digest("hex") !== file.sha256) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Record a fetched item into the in-memory ledger object.
 */
export function recordFetchedItem(
  ledger,
  {
    item_id,
    source = "",
    course_code = "",
    course_name = "",
    title = "",
    resolved_type = "",
    artifacts = [],
    actor = "cli",
    fetched_at = new Date().toISOString(),
  }
) {
  if (!ledger.entries || typeof ledger.entries !== "object") {
    ledger.entries = {};
  }
  const entry = {
    item_id: String(item_id),
    source: String(source),
    course_code: String(course_code),
    course_name: redactText(String(course_name)),
    title: redactText(String(title)),
    resolved_type: String(resolved_type),
    artifacts: artifacts.map((a) => ({
      name: a.name,
      requested_name: a.requested_name || a.name,
      url: redactText(normalizeUrl(a.url)),
      path: a.path || "",
      sha256: a.sha256 || "",
      size: typeof a.size === "number" ? a.size : 0,
      mime: a.mime || "",
      ...(typeof a.pdf_pages === "number" ? { pdf_pages: a.pdf_pages } : {}),
      ...(Array.isArray(a.extracted_files) ? { extracted_files: a.extracted_files } : {}),
    })),
    fetched_at,
    actor: redactText(String(actor || "cli")),
  };
  const previous = ledger.previous ??= new Map();
  if (!previous.has(entry.item_id)) previous.set(entry.item_id, ledger.entries[entry.item_id] ?? null);
  ledger.entries[entry.item_id] = entry;
  (ledger.pending ??= new Map()).set(entry.item_id, entry);
  return entry;
}

/**
 * Persist the ledger atomically to disk.
 */
export function saveLedger(ledger, publication = {}, options = {}) {
  assertNoChildProcessDebug(options.env);
  const targetPath = ledger.path || resolveManifestPath(options.env);
  const resolvedTarget = path.resolve(targetPath);
  const lockPath = `${resolvedTarget}.lock`;
  if (isRepoConfigPath(resolvedTarget) || isRepoConfigPath(lockPath)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "CONFIG_PATH_PROTECTED: Refusing to modify repository config/ manifest files or lock files."
    );
  }
  if (ledger.warning) throw new Error("Cannot update unreadable manifest");
  const entries = structuredClone(Object.fromEntries(ledger.pending || []));
  const delta = {
    entries,
    previous: structuredClone(Object.fromEntries(ledger.previous ?? [])),
    updated_at: new Date().toISOString(),
    ...publication,
  };
  const parsedCommitted = commitLedgerTransaction(resolvedTarget, delta, options);
  try {
    if (!isPlainObject(parsedCommitted)) {
      throw new Error("Malformed committed entries");
    }
    validateLedgerEntries(parsedCommitted);
    for (const [itemId, submitted] of Object.entries(entries)) {
      if (!Object.hasOwn(parsedCommitted, itemId)) {
        throw new Error("Missing committed entry");
      }
      const committedEntry = parsedCommitted[itemId];
      if (
        submitted?.status !== "unavailable" &&
        Array.isArray(submitted?.artifacts) &&
        !Array.isArray(committedEntry?.artifacts)
      ) {
        throw new Error("Missing committed artifacts array");
      }
      if (Array.isArray(submitted?.artifacts) && committedEntry.artifacts.length !== submitted.artifacts.length) {
        throw new Error("Committed artifact count mismatch");
      }
    }
  } catch {
    const hasPending = fs.existsSync(`${resolvedTarget}.pending`);
    throw new UniversityFetchError(
      "LEDGER_COMMIT_ERROR",
      `Failed to commit ledger due to malformed commit output.${hasPending ? " Pending journal remains on disk." : ""}`,
      {
        reason: "malformed_commit_output",
        pending_exists: hasPending,
      }
    );
  }
  const committedEntries = structuredClone(parsedCommitted);
  Object.assign(ledger.entries, committedEntries);
  ledger.pending?.clear();
  ledger.previous?.clear();
  ledger.exists = true;
  return targetPath;
}
