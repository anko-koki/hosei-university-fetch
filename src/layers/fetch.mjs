import { normalizeUrl } from "../core/id.mjs";
import { operationAudit } from "../core/audit.mjs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { redactText } from "../core/redact.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { DedicatedBrowser } from "../browser/context.mjs";
import {
  UniversityFetchError,
  SessionRequiredError,
  UnmappedCourseError,
} from "../core/schema.mjs";
import {
  resolveManifestPath,
  loadLedger,
  isAlreadyFetched,
  areRecordedArtifactsPresent,
  recordFetchedItem,
  saveLedger,
} from "../core/ledger.mjs";
import {
  assertBaseDirAvailable,
  assertLedgerBaseDirMatches,
  assertPendingJournalBaseDirMatches,
  loadCourseFolderConfig,
  resolveCourseFolder,
} from "../core/config.mjs";
import { resolveSessionSubfolder } from "../core/session.mjs";
import { isRepoConfigPath } from "../core/path-guard.mjs";
import { buildPythonSubprocessEnv, expandHomePath, resolvePythonBin } from "../core/runtime-config.mjs";
import { assertNoChildProcessDebug, formatSessionRequiredGuidance } from "../core/keychain.mjs";
import { verifyDownloadedBuffer, detectMagicMime } from "../core/verify.mjs";
import { mapWithConcurrency } from "../core/concurrency.mjs";
import { MOODLE_HOST, prepareSources, withMoodleVpnFallback } from "../core/vpn.mjs";
import { sanitizeFilename } from "./resolve.mjs";
import { downloadSiteArtifact } from "../sources/site.mjs";

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return {
    sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    size: buf.length,
    mime: detectMagicMime(buf, path.basename(filePath)),
  };
}

function sameArtifact(record, art) {
  const name = sanitizeFilename(art.name);
  return (record.requested_name || record.name || "").normalize("NFC") === name.normalize("NFC") ||
    (!record.requested_name && art.url && record.url && normalizeUrl(art.url) === normalizeUrl(record.url));
}

function sameDir(dirA, dirB) {
  const a = path.resolve(dirA);
  const b = path.resolve(dirB);
  try {
    const stA = fs.statSync(a);
    const stB = fs.statSync(b);
    return stA.dev === stB.dev && stA.ino === stB.ino;
  } catch {
    return process.platform === "darwin"
      ? a.normalize("NFC") === b.normalize("NFC")
      : a === b;
  }
}

function coversArtifacts(entry, artifacts, destDir) {
  if (!areRecordedArtifactsPresent(entry)) return false;
  const remaining = entry.artifacts.filter(e => sameDir(path.dirname(e.path), destDir));
  return artifacts.every(art => {
    const index = remaining.findIndex(record => {
      if (!sameArtifact(record, art)) return false;
      // Identically named Moodle attachments may live in different pluginfile paths.
      const current = URL.parse(art.url);
      const prior = URL.parse(record.url);
      return !current?.pathname.startsWith("/pluginfile.php/") || !prior ||
        (current.origin === prior.origin && current.pathname === prior.pathname);
    });
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

function collectFilesRecursively(dir, rootDir = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursively(full, rootDir));
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, full);
      const info = sha256File(full);
      out.push({
        name: rel,
        path: full,
        sha256: info.sha256,
        size: info.size,
        mime: info.mime,
      });
    }
  }
  return out;
}

/**
 * Safely extract a ZIP archive after validating all member paths against Zip Slip.
 */
export function extractZipSafely(zipPath, targetDir, options = {}) {
  const parent = path.dirname(zipPath);
  if (path.dirname(targetDir) !== parent || targetDir === parent || [".", ".."].includes(path.basename(targetDir))) {
    throw new UniversityFetchError("ZIP_EXTRACT_ERROR", "Invalid archive destination");
  }
  assertNoChildProcessDebug(options.env);
  const pythonBin = resolvePythonBin(options);
  const stage = fs.mkdtempSync(path.join(parent, ".unpack-"));
  try {
    let extractOut;
    try {
      extractOut = execFileSync(pythonBin, [fileURLToPath(new URL("../../scripts/extract-zip.py", import.meta.url)), zipPath, stage],
        { encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "ignore"], env: buildPythonSubprocessEnv(options.env) });
    } catch (err) {
      const reason =
        err?.code === "ENOENT" || err?.code === "EACCES" || err?.code === "EPERM"
          ? "python_unavailable"
          : err?.code === "ETIMEDOUT"
            ? "timeout"
            : err?.signal || err?.killed
              ? "interrupted"
              : "extract_failed";
      throw new UniversityFetchError("ZIP_EXTRACT_ERROR", "Failed to extract ZIP archive.", { reason });
    }
    if (String(extractOut || "").trim() !== "UF_EXTRACT_OK") {
      throw new UniversityFetchError("ZIP_EXTRACT_ERROR", "Failed to extract ZIP archive.", { reason: "unconfirmed_extract" });
    }
    // Never merge into (or replace) an existing directory.
    const dest = fs.existsSync(targetDir) ? fs.mkdtempSync(targetDir + "-") : targetDir;
    fs.renameSync(stage, dest);
    return collectFilesRecursively(dest);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

async function downloadWithBrowserRequest(requestContext, url, { source, config } = {}) {
  const resp = await requestContext.get(url, { timeout: 30000 });
  try {
    const status = resp.status();
    const finalUrl = resp.url();
    const headers = resp.headers();

    if (
      finalUrl.includes("idp.hosei.ac.jp") ||
      finalUrl.includes("/login/index.php") ||
      finalUrl.includes("/webclass/login.php")
    ) {
      const sessionSource =
        source === "moodle" || source === "webclass"
          ? source
          : finalUrl.includes("/login/index.php")
            ? "moodle"
            : "webclass";
      throw new SessionRequiredError(
        sessionSource,
        formatSessionRequiredGuidance(sessionSource, config),
        { landed_url: finalUrl }
      );
    }

    if (status !== 200) {
      throw new UniversityFetchError(
        "HTTP_ERROR",
        `Download failed with HTTP ${status} for ${url}`,
        { status, url, final_url: finalUrl }
      );
    }

    let buffer = await resp.body();
    let contentType = headers["content-type"] || "";

    // Follow WebClass file_down.php HTML wrapper ("ファイルのダウンロード") to /webclass/download.php/...
    if (
      finalUrl.includes("/webclass/file_down.php") &&
      contentType.toLowerCase().includes("text/html")
    ) {
      const html = buffer.toString("utf8");
      const m = html.match(/href\s*=\s*['"]([^'"]*\/webclass\/download\.php\/[^'"]+)['"]/i);
      if (m) {
        const realUrl = new URL(m[1].replace(/&amp;/g, "&"), finalUrl).toString();
        const realResp = await requestContext.get(realUrl, { timeout: 30000 });
        try {
          if (realResp.status() !== 200) throw new UniversityFetchError("HTTP_ERROR", `WebClass download returned HTTP ${realResp.status()}`);
          buffer = await realResp.body();
          contentType = realResp.headers()["content-type"] || "";
          return { buffer, contentType, finalUrl: realResp.url() };
        } finally { await realResp.dispose(); }
      }
      throw new UniversityFetchError("WEBCLASS_DOWNLOAD_UNAVAILABLE", "Missing WebClass download link.");
    }

    return {
      buffer,
      contentType,
      finalUrl,
    };
  } finally { await resp.dispose(); }
}

/**
 * Layer 3: Fetch resolved items to course-mapped folders, verify bytes/SHA-256,
 * extract ZIPs if flagged, and record idempotently in manifest.json.
 */
export async function fetchItems({
  resolvedItems = [],
  resolved_items,
  manifestPath,
  courseMapPath,
  courseSitesPath,
  destRoot,
  actor,
  includeBundles = false,
  force = false,
  concurrency = 4,
  profileDir,
  port,
  headed = false,
  downloader = null,
  dry_run, dryRun,
  env, runtimeConfig, vpnMode, probe, vpnFallback = withMoodleVpnFallback, pythonBin,
} = {}) {
  const dryRunFlag = dryRun !== undefined ? dryRun : dry_run;
  if (dryRunFlag !== undefined && typeof dryRunFlag !== "boolean") {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "dry_run" must be a boolean.');
  }
  const isDryRun = dryRunFlag === true;
  const tStart = performance.now();
  const resolvedInput = resolved_items !== undefined ? resolved_items : resolvedItems;
  const itemsList = Array.isArray(resolvedInput)
    ? resolvedInput
    : Array.isArray(resolvedInput?.resolved)
      ? resolvedInput.resolved
      : null;

  if (!itemsList || itemsList.length === 0) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Provide a non-empty "resolved_items" (resolvedItems) array or resolve_items output object.'
    );
  }

  const config = { env, runtimeConfig, mode: vpnMode, probe, pythonBin };
  manifestPath = manifestPath ? path.resolve(expandHomePath(manifestPath, env)) : resolveManifestPath(env);
  if (isRepoConfigPath(manifestPath)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to use a manifest inside repository config/."
    );
  }
  if (itemsList.some(item => item?.source === "moodle")) {
    await prepareSources("moodle", [], config, vpnFallback);
  }
  actor ??= (env ?? process.env).UNIVERSITY_FETCH_ACTOR || "cli";
  const courseConfig = loadCourseFolderConfig(courseMapPath, config);
  const requestedBaseDir = destRoot ?? courseConfig.baseDir;
  const resolvedRequestedBaseDir = path.resolve(expandHomePath(requestedBaseDir, env));
  if (isRepoConfigPath(resolvedRequestedBaseDir)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to fetch into a base directory inside repository config/."
    );
  }
  const effectiveBaseDir = assertBaseDirAvailable(requestedBaseDir, env);
  let ledger = loadLedger(manifestPath, { env });
  if (ledger.warning) throw new UniversityFetchError("LEDGER_READ_ERROR", "Manifest could not be safely read");
  assertLedgerBaseDirMatches(ledger, effectiveBaseDir, { configPath: courseConfig.path });

  const pendingExists = fs.existsSync(ledger.path + ".pending");
  if (pendingExists) {
    assertPendingJournalBaseDirMatches(ledger.path, effectiveBaseDir, { configPath: courseConfig.path });
    if (!isDryRun) {
      saveLedger(ledger, { root: effectiveBaseDir }, config);
      ledger = loadLedger(ledger.path, { env });
      if (ledger.warning) throw new UniversityFetchError("LEDGER_READ_ERROR", "Manifest could not be safely read");
      assertLedgerBaseDirMatches(ledger, effectiveBaseDir, { configPath: courseConfig.path });
    }
  }
  const warnings = ledger.warning ? [ledger.warning] : [];
  if (isDryRun && pendingExists) {
    warnings.push({
      code: "PENDING_JOURNAL_PRESENT_DRY_RUN",
      message:
        "An uncommitted pending journal exists on disk; duplicate detection may change after recovery. Dry run did not replay or modify it.",
    });
  }
  const stage = isDryRun ? null : fs.mkdtempSync(path.join(os.tmpdir(), "uf-fetch-"));
  const audit = operationAudit();
  let browser = null;
  let browserConnectMs = 0;
  let downloadMs = 0;
  let verifyMs = 0;
  let ledgerMs = 0;
  let browserLaunchPromise = null;

  const ensureDownloader = async () => {
    if (downloader) return downloader;
    if (!browser) {
      if (!browserLaunchPromise) {
        const tb0 = performance.now();
        browserLaunchPromise = DedicatedBrowser.launch({ profileDir, port, headed, env, runtimeConfig, pythonBin }).then((b) => {
          browser = b;
          browserConnectMs += Math.round(performance.now() - tb0);
          return b;
        });
      }
      await browserLaunchPromise;
    }
    return (url, meta) => downloadWithBrowserRequest(browser.downloadRequest, url, { source: meta?.source, config });
  };

  const results = [];
  let commitAborted = false;
  const hasCommittedResults = () =>
    results.some((r) => r && (r.status === "success" || r.status === "skipped_duplicate"));
  const buildResponse = ({ ok, partial } = {}) => {
    const summary = {
      ...(isDryRun ? { would_fetch: results.filter((r) => r?.status === "would_fetch").length } : {}),
      success: results.filter((r) => r?.status === "success").length,
      skipped_duplicate: results.filter((r) => r?.status === "skipped_duplicate").length,
      failed: results.filter((r) => r?.status === "failed").length,
    };
    return {
      ok: ok ?? summary.failed !== results.length,
      partial: partial ?? (summary.failed > 0 && summary.failed < results.length),
      ...(isDryRun ? { dry_run: true } : {}),
      safety_audit: audit,
      manifest_path: ledger.path,
      summary,
      results,
      timings_ms: {
        browser_connect_ms: browserConnectMs,
        download_ms: downloadMs,
        verify_ms: verifyMs,
        ledger_ms: ledgerMs,
        total_ms: Math.round(performance.now() - tStart),
      },
      warnings,
    };
  };
  const abortAfterCommitError = (idx, error) => {
    const failedItem = itemsList[idx];
    const pendingExists = Boolean(error.details?.pending_exists || error.details?.pending_path);
    const uncertaintyNote = pendingExists
      ? " Publication state may be uncertain while a pending journal remains on disk."
      : "";
    results[idx] = {
      item_id: failedItem.item_id || "",
      title: failedItem.title || "",
      resolved_type: failedItem.resolved_type || "",
      status: "failed",
      reason: error.code,
      message: `${error.message}${uncertaintyNote}`,
      ...(pendingExists ? { pending_exists: true } : {}),
    };
    warnings.push({
      code: error.code,
      item_id: failedItem.item_id || "",
      message: `${error.message}${uncertaintyNote}`,
      ...(pendingExists ? { pending_exists: true } : {}),
    });
    for (let j = 0; j < itemsList.length; j++) {
      if (results[j]) continue;
      const nextItem = itemsList[j];
      results[j] = {
        item_id: nextItem.item_id || "",
        title: nextItem.title || "",
        resolved_type: nextItem.resolved_type || "",
        status: "failed",
        reason: "SKIPPED_AFTER_COMMIT_ERROR",
        message: `Skipped after ledger commit error (${error.code}) on item "${failedItem.item_id || ""}".${uncertaintyNote}`,
      };
    }
    commitAborted = true;
  };
  const commit = (idx, publication) => {
    const start = performance.now();
    try {
      saveLedger(ledger, { root: effectiveBaseDir, ...publication }, config);
      return true;
    } catch (error) {
      const { item_id, title, resolved_type } = itemsList[idx];
      const rollback = () => {
        const previous = ledger.previous.get(item_id);
        if (previous) ledger.entries[item_id] = previous;
        else delete ledger.entries[item_id];
        ledger.previous.delete(item_id);
        ledger.pending.delete(item_id);
      };
      if (error.code === "BASE_DIR_MISMATCH" || error.code === "LEDGER_COMMIT_ERROR") {
        rollback();
        if (!hasCommittedResults()) throw error;
        abortAfterCommitError(idx, error);
        return false;
      }
      if (error.code !== "LEDGER_CONFLICT") throw error;
      rollback();
      results[idx] = { item_id, title, resolved_type, status: "failed", reason: error.code, message: error.message };
      return false;
    } finally {
      ledgerMs += Math.round(performance.now() - start);
    }
  };

  try {
    // Pre-screen items (mapping & idempotency) and collect items needing downloads
    const workQueue = [];
    for (let idx = 0; idx < itemsList.length; idx++) {
      const item = itemsList[idx];
      const itemId = item.item_id;
      if (!itemId) {
        results[idx] = {
          item_id: "",
          status: "failed",
          reason: "INVALID_ITEM",
          message: "Resolved item is missing item_id.",
        };
        continue;
      }

      const allArtifacts = Array.isArray(item.artifacts) ? item.artifacts : [];
      const downloadableArtifacts = allArtifacts.filter(
        (a) => includeBundles || !a.optional_bundle
      );
      const metadataOnly =
        downloadableArtifacts.length === 0 &&
        (item.resolved_type === "external_url" || item.resolved_type === "video");
      const videoUrls = Array.isArray(item.metadata?.video_urls) ? item.metadata.video_urls : [];
      const isLmsInternalUrl = (raw) => {
        try {
          const parsed = new URL(raw);
          return parsed.origin === "https://cms.cis.k.hosei.ac.jp" ||
            parsed.origin === "https://lms2025.hosei.ac.jp";
        } catch {
          return false;
        }
      };
      const hasLink = item.resolved_type === "external_url"
        ? (() => {
            const extUrl = typeof item.metadata?.external_url === "string"
              ? item.metadata.external_url.trim()
              : "";
            if (!extUrl) return false;
            try {
              const parsed = new URL(extUrl);
              if (!["http:", "https:"].includes(parsed.protocol)) return false;
            } catch {
              return false;
            }
            return !isLmsInternalUrl(extUrl);
          })()
        : [item.url, item.metadata?.external_url, ...videoUrls]
            .some((url) => typeof url === "string" && url.trim());
      if (item.resolved_type === "unavailable" || (metadataOnly && !hasLink)) {
        results[idx] = {
          item_id: itemId,
          title: item.title || "",
          resolved_type: "unavailable",
          status: "failed",
          reason: "ITEM_UNAVAILABLE",
          message: item.notes || "Item has no accessible URL.",
        };
        continue;
      }

      let folderInfo;
      try {
        folderInfo = resolveCourseFolder(
          {
            source: item.source,
            course_code: item.course_code,
            course_name: item.course_name,
          },
          { config: courseConfig, destRoot, env, runtimeConfig }
        );
      } catch (err) {
        if (err instanceof UnmappedCourseError) {
          results[idx] = {
            item_id: itemId,
            title: item.title || "",
            status: "failed",
            reason: "UNMAPPED_COURSE",
            message: err.message,
          };
          continue;
        }
        throw err;
      }

      const sessionInfo = resolveSessionSubfolder(item);
      const effectiveDestDir = sessionInfo.subfolder
        ? path.join(folderInfo.dest_dir, sessionInfo.subfolder)
        : folderInfo.dest_dir;
      folderInfo = {
        ...folderInfo,
        course_dest_dir: folderInfo.dest_dir,
        dest_dir: effectiveDestDir,
        session_subfolder: sessionInfo.subfolder,
        session_number: sessionInfo.session_number,
      };

      if (!force && (metadataOnly || downloadableArtifacts.length) && isAlreadyFetched(ledger, itemId)) {
        const existing = ledger.entries[itemId];
        const dryRunUnprobed = isDryRun &&
          downloadableArtifacts.some((art) => art.dry_run_unprobed === true);
        const existingArtifactsInDest = Array.isArray(existing.artifacts) &&
          existing.artifacts.length > 0 &&
          existing.artifacts.every((art) =>
            typeof art?.path === "string" && sameDir(path.dirname(art.path), effectiveDestDir));
        if (dryRunUnprobed && areRecordedArtifactsPresent(existing) && existingArtifactsInDest) {
          warnings.push({
            code: "DRY_RUN_PROBE_SKIPPED",
            item_id: itemId,
            message: "Server did not support HEAD during dry_run; remote filename changes could not be verified, treating existing local files as up to date.",
          });
          results[idx] = {
            item_id: itemId,
            title: item.title || existing.title || "",
            resolved_type: item.resolved_type || existing.resolved_type || "",
            status: "skipped_duplicate",
            dest_dir: folderInfo.dest_dir,
            artifacts: existing.artifacts || [],
            fetched_at: existing.fetched_at,
            ...(item.metadata?.dry_run_probe_skipped
              ? { dry_run_probe_skipped: item.metadata.dry_run_probe_skipped }
              : {}),
          };
          continue;
        }
        if (coversArtifacts(existing, downloadableArtifacts, effectiveDestDir)) {
          results[idx] = {
            item_id: itemId,
            title: item.title || existing.title || "",
            resolved_type: item.resolved_type || existing.resolved_type || "",
            status: "skipped_duplicate",
            dest_dir: folderInfo.dest_dir,
            artifacts: existing.artifacts || [],
            fetched_at: existing.fetched_at,
          };
          continue;
        }
        warnings.push({
          code: "LEDGER_FILE_MISSING_REFETCH",
          item_id: itemId,
          message: `Recorded files for "${itemId}" no longer cover the resolved artifacts. Re-fetching.`,
        });
      }

      if (metadataOnly && isDryRun) {
        results[idx] = {
          item_id: itemId,
          title: item.title || "",
          resolved_type: item.resolved_type,
          status: "would_fetch",
          dest_dir: folderInfo.dest_dir,
          planned_artifacts: [],
          requires_human: Boolean(item.requires_human),
          notes: item.notes || "Metadata recorded; no file download performed.",
          ...(item.metadata ? { metadata: item.metadata } : {}),
        };
        continue;
      }

      if (metadataOnly) {
        const recorded = recordFetchedItem(ledger, {
          item_id: itemId,
          source: item.source,
          course_code: item.course_code,
          course_name: item.course_name,
          title: item.title,
          resolved_type: item.resolved_type,
          artifacts: [],
          actor,
        });
        if (!commit(idx)) {
          if (commitAborted) return buildResponse({ ok: true, partial: true });
          continue;
        }
        results[idx] = {
          item_id: itemId,
          title: item.title || "",
          resolved_type: item.resolved_type,
          status: "success",
          dest_dir: folderInfo.dest_dir,
          artifacts: [],
          fetched_at: recorded.fetched_at,
          notes: item.notes || "Metadata recorded; no file download performed.",
          ...(item.metadata ? { metadata: item.metadata } : {}),
        };
        continue;
      }

      if (downloadableArtifacts.length === 0) {
        results[idx] = {
          item_id: itemId,
          title: item.title || "",
          resolved_type: item.resolved_type || "",
          status: "failed",
          reason: "NO_ARTIFACTS",
          message: item.notes || "Resolved item has no downloadable artifacts.",
        };
        continue;
      }

      if (isDryRun) {
        const webClassAssessmentInfo = item.source === "webclass" &&
          (item.resolved_type === "assignment_info" || item.resolved_type === "quiz_info");
        let missingInline = null;
        for (const art of downloadableArtifacts) {
          const requiresInline = art.kind === "info" || webClassAssessmentInfo;
          const mode = typeof art.inline_content === "string" ? "inline" :
            requiresInline ? "missing_inline" : "url";
          if (mode === "missing_inline") {
            missingInline = art;
            break;
          }
        }
        if (missingInline) {
          results[idx] = {
            item_id: itemId,
            title: item.title || "",
            resolved_type: item.resolved_type || "",
            status: "failed",
            reason: "MISSING_INLINE_CONTENT",
            message: `Artifact "${missingInline.name}" requires string inline_content. Re-run resolve_items and pass its full artifact unchanged.`,
            artifact: missingInline.name,
          };
          continue;
        }
        results[idx] = {
          item_id: itemId,
          title: item.title || "",
          resolved_type: item.resolved_type || "",
          status: "would_fetch",
          dest_dir: folderInfo.dest_dir,
          planned_artifacts: downloadableArtifacts.map((art) => {
            const sanitized = sanitizeFilename(art.name);
            return {
              name: art.name,
              sanitized_name: sanitized,
              planned_path: path.join(folderInfo.dest_dir, sanitized),
              mime_hint: art.mime_hint || "",
              size: typeof art.size === "number" && Number.isFinite(art.size) ? art.size : null,
              optional_bundle: Boolean(art.optional_bundle),
              ...(art.kind ? { kind: art.kind } : {}),
              ...(art.extract ? { extract: true } : {}),
              ...(art.dry_run_unprobed ? { dry_run_unprobed: true } : {}),
            };
          }),
          requires_human: Boolean(item.requires_human),
          notes: item.notes || "",
          ...(item.metadata?.dry_run_probe_skipped
            ? { dry_run_probe_skipped: item.metadata.dry_run_probe_skipped }
            : {}),
        };
        continue;
      }

      workQueue.push({ idx, item, itemId, folderInfo, downloadableArtifacts });
    }

    if (isDryRun) return buildResponse();

    // Classify each artifact before any network or VPN setup.
    const flatTasks = [];
    for (const work of workQueue) {
      // WebClass assessment info consists only of generated Markdown, even if `kind` was dropped.
      const webClassAssessmentInfo = work.item.source === "webclass" &&
        (work.item.resolved_type === "assignment_info" || work.item.resolved_type === "quiz_info");
      for (const art of work.downloadableArtifacts) {
        const requiresInline = art.kind === "info" || webClassAssessmentInfo;
        const mode = typeof art.inline_content === "string" ? "inline" :
          requiresInline ? "missing_inline" : "url";
        flatTasks.push({ work, art, mode });
      }
    }

    const tDlAll0 = performance.now();
    const hasDownloads = flatTasks.some(({ mode }) => mode === "url");
    const runDownloads = () =>
      mapWithConcurrency(flatTasks, concurrency, async ({ work, art, mode }) => {
        if (mode === "missing_inline") {
          return {
            ok: false,
            reason: "MISSING_INLINE_CONTENT",
            message: `Artifact "${art.name}" requires string inline_content. Re-run resolve_items and pass its full artifact unchanged.`,
            artifact: art.name,
          };
        }
        try {
          const artExt = path.extname(String(art.name || "")).toLowerCase();
          const artMimeHint = String(art.mime_hint || "").split(";")[0].trim().toLowerCase();
          const isExplicitHtml =
            artMimeHint === "text/html" || artExt === ".html" || artExt === ".htm";
          const isLegacyHtmlBody =
            !art.kind &&
            work.item.resolved_type === "html_content" &&
            (isExplicitHtml || mode === "inline");
          const allowHtml =
            art.kind === "html_page" || isExplicitHtml || isLegacyHtmlBody;

          const stagedPath = path.join(stage, crypto.randomUUID());
          let buffer;
          let mimeHint = art.mime_hint || "";

          if (mode === "inline") {
            buffer = Buffer.from(redactText(art.inline_content), "utf8");
          } else {
            const getFile = async () => (await ensureDownloader())(art.url, { source: work.item.source });
            const fetched = work.item.source === "site"
              ? await downloadSiteArtifact(work.item.course_code, art, downloader, audit, stagedPath, { courseMapPath, courseSitesPath, env, runtimeConfig })
              : work.item.source === "moodle" && !downloader ? await vpnFallback(getFile, config) : await getFile();
            buffer = fetched.buffer;
            if (!mimeHint && fetched.contentType) {
              mimeHint = fetched.contentType;
            }
          }

          const tv0 = performance.now();
          const check = verifyDownloadedBuffer(buffer, {
            filename: art.name,
            mimeHint,
            allowHtml,
            pythonBin,
            env,
            runtimeConfig,
          });
          verifyMs += Math.round(performance.now() - tv0);

          if (!check.ok) {
            if (check.code === "SESSION_EXPIRED_HTML") {
              const sessionSource =
                work.item.source === "moodle" || work.item.source === "webclass"
                  ? work.item.source
                  : null;
              throw new SessionRequiredError(
                work.item.source || "unknown",
                sessionSource
                  ? formatSessionRequiredGuidance(sessionSource, config)
                  : check.message,
                { item_id: work.itemId, artifact: art.name }
              );
            }
            return {
              ok: false,
              reason: check.code,
              message: check.message,
              artifact: art.name,
            };
          }

          if (!fs.existsSync(stagedPath)) fs.writeFileSync(stagedPath, buffer, { mode: 0o600 });
          return { ok: true, art, stagedPath, check };
        } catch (err) {
          if (err instanceof SessionRequiredError) throw err;
          return {
            ok: false,
            reason: err.code || "DOWNLOAD_ERROR",
            message: err.message || String(err),
            artifact: art.name,
          };
        }
      });

    let taskOutcomes;
    let sessionError = null;
    try {
      taskOutcomes = await runDownloads();
    } catch (err) {
      if (!(err instanceof SessionRequiredError)) throw err;
      sessionError = err;
    }
    if (hasDownloads) {
      downloadMs = Math.max(0, Math.round(performance.now() - tDlAll0) - browserConnectMs - verifyMs);
    }

    if (sessionError) {
      if (!hasCommittedResults()) throw sessionError;
      warnings.push({
        code: sessionError.code || "SESSION_REQUIRED",
        source: sessionError.details?.source || null,
        message: sessionError.message,
      });
      for (const work of workQueue) {
        results[work.idx] = {
          item_id: work.itemId,
          title: work.item.title || "",
          resolved_type: work.item.resolved_type || "",
          status: "failed",
          reason: sessionError.code || "SESSION_REQUIRED",
          message: sessionError.message,
        };
      }
      return buildResponse({ ok: true, partial: true });
    }

    // Group outcomes by work item and persist atomically per item
    let cursor = 0;
    for (const work of workQueue) {
      const count = work.downloadableArtifacts.length;
      const slice = taskOutcomes.slice(cursor, cursor + count);
      cursor += count;

      const failed = slice.find((o) => !o.ok);
      if (failed) {
        results[work.idx] = {
          item_id: work.itemId,
          title: work.item.title || "",
          resolved_type: work.item.resolved_type || "",
          status: "failed",
          reason: failed.reason,
          message: failed.message,
          artifact: failed.artifact,
        };
        continue;
      }

      const savedArtifacts = [];
      try {
        for (const { art, stagedPath, check } of slice) {
          const requestedName = sanitizeFilename(art.name);
          const matchingBytes = (ledger.entries[work.itemId]?.artifacts || []).filter(record => record.sha256 === check.sha256);
          // Legacy manifests can retain a locally renamed file or an expired transport URL.
          const prior = matchingBytes.find(record => sameArtifact(record, art)) ||
            (matchingBytes.length === 1 && slice.length === 1 ? matchingBytes[0] : null);
          const name = prior ? sanitizeFilename(path.basename(prior.path)) : requestedName;
          const artifactRecord = {
            requested_name: requestedName,
            name,
            url: art.url || "",
            path: "",
            sha256: check.sha256,
            size: check.size,
            mime: check.mime,
            ...(typeof check.pdf_pages === "number" ? { pdf_pages: check.pdf_pages } : {}),
          };

          if (
            (work.item.resolved_type === "zip" || art.extract) &&
            check.mime === "application/zip"
          ) {
            const stem = path.basename(name, path.extname(name));
            if (!stem || /^\.+$/.test(stem)) throw new Error("Invalid archive stem");
            artifactRecord.extracted_files = extractZipSafely(stagedPath, stagedPath + "-members", config);
          }

          savedArtifacts.push(artifactRecord);
        }
      } catch (err) {
        results[work.idx] = {
          item_id: work.itemId,
          title: work.item.title || "",
          resolved_type: work.item.resolved_type || "",
          status: "failed",
          reason: err.code || "WRITE_ERROR",
          message: err.message || String(err),
        };
        continue;
      }

      recordFetchedItem(ledger, {
        item_id: work.itemId,
        source: work.item.source,
        course_code: work.item.course_code,
        course_name: work.item.course_name,
        title: work.item.title,
        resolved_type: work.item.resolved_type,
        artifacts: savedArtifacts,
        actor,
      });
      if (!commit(work.idx, { inputs: { [work.itemId]: slice.map(o => o.stagedPath) }, dest: work.folderInfo.dest_dir })) {
        if (commitAborted) return buildResponse({ ok: true, partial: true });
        continue;
      }
      const recorded = ledger.entries[work.itemId];

      results[work.idx] = {
        item_id: work.itemId,
        title: work.item.title || "",
        resolved_type: work.item.resolved_type,
        status: "success",
        dest_dir: work.folderInfo.dest_dir,
        artifacts: recorded.artifacts,
        fetched_at: recorded.fetched_at,
      };
    }

    return buildResponse();
  } finally {
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
    if (browser) {
      try {
        await browser.close();
      } catch (closeErr) {
        warnings.push({
          code: "BROWSER_CLOSE_ERROR",
          message: closeErr?.message || String(closeErr),
        });
      }
    }
  }
}
