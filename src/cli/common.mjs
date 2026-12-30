import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import {
  expandHomePath,
  loadRuntimeConfig,
  resolveBrowserProfileDir,
  resolveCacheDir,
  resolveConfigDir,
  resolveHomeDir,
  resolveRuntimeConfigPath,
} from "../core/runtime-config.mjs";
import {
  REPO_COURSE_MAP_PATH,
  assertLedgerBaseDirMatches,
  assertPendingJournalBaseDirMatches,
  loadCourseFolderConfig,
  resolveCourseMapOverridePath,
} from "../core/config.mjs";
import { loadLedger, resolveManifestPath } from "../core/ledger.mjs";
import {
  REPO_CONFIG_DIR,
  REPO_ROOT_DIR,
  UNRESOLVABLE_SYMLINK_ERROR,
  assertSafeDirectoryCreationTarget,
  canonicalizePathForCheck,
  hasRepoConfigCreationPrefix,
  isPathInsideDir,
  isRepoConfigPath,
} from "../core/path-guard.mjs";
import { sanitizeDisplayPath } from "../core/redact-uri.mjs";
import { REPO_TIMETABLE_PATH } from "../layers/syllabus.mjs";
import { REPO_COURSE_SITES_PATH } from "../sources/site.mjs";
import { UniversityFetchError } from "../core/schema.mjs";

export {
  REPO_CONFIG_DIR,
  REPO_ROOT_DIR,
  assertSafeDirectoryCreationTarget,
  canonicalizePathForCheck,
  hasRepoConfigCreationPrefix,
  isPathInsideDir,
  isRepoConfigPath,
};

export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const DEFAULT_BASE_DIR_SUGGESTION = "~/Documents/university-materials";

const MINIMAL_SUBPROCESS_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
]);

export function hasControlChars(value) {
  return typeof value === "string" && CONTROL_CHAR_RE.test(value);
}

export function assertSafeString(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== "string") {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${label} must be a string.`);
  }
  if (hasControlChars(value)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${label} must not contain control characters or NUL bytes.`);
  }
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${label} must be a non-empty string.`);
  }
  return trimmed;
}

export function buildMinimalSubprocessEnv(env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const filtered = {};
  for (const key of MINIMAL_SUBPROCESS_ENV_KEYS) {
    if (typeof sourceEnv[key] === "string") {
      filtered[key] = sourceEnv[key];
    }
  }
  return filtered;
}

const LOCK_OWNER_FILE = "owner.json";
const LOCK_MAGIC = "university-fetch-cli-lock-v1";
const SAFE_EXEC_BASENAME_RE = /^[A-Za-z0-9._+-]+$/;
const URI_SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function normalizePhysicalPathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  if (process.platform === "darwin") return resolved.normalize("NFC").toLowerCase();
  if (process.platform === "win32") return resolved.toLowerCase();
  return resolved;
}

export function getDestinationIdentityKey(filePath, { fsImpl = fs } = {}) {
  const resolved = path.resolve(String(filePath ?? ""));
  const canonical = canonicalizePathForCheck(resolved, fsImpl);
  const canonicalResolved = canonical === UNRESOLVABLE_SYMLINK_ERROR ? resolved : canonical;
  if (typeof fsImpl?.statSync === "function") {
    try {
      const st = fsImpl.statSync(canonicalResolved);
      if (st && Number.isFinite(st.dev) && Number.isFinite(st.ino)) {
        return `ino:${st.dev}:${st.ino}`;
      }
    } catch {
      // Destination does not exist yet; fall back to its canonical path identity.
    }
  }
  return `path:${normalizePhysicalPathForCompare(canonicalResolved)}`;
}

export function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function hashFileBytes(filePath) {
  try {
    const bytes = fs.readFileSync(filePath);
    return {
      exists: true,
      hash: crypto.createHash("sha256").update(bytes).digest("hex"),
    };
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, hash: null };
    return { exists: true, hash: null };
  }
}

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait if SharedArrayBuffer is unavailable.
    }
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === "EPERM") return true;
    return false;
  }
}

function readLockOwnerInfo(lockDir) {
  const ownerPath = path.join(lockDir, LOCK_OWNER_FILE);
  let st;
  try {
    st = fs.lstatSync(ownerPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { valid: false, reason: "missing_owner", missing: true };
    }
    return { valid: false, reason: "unreadable_owner" };
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    return { valid: false, reason: "invalid_owner_type" };
  }
  let raw;
  try {
    raw = fs.readFileSync(ownerPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { valid: false, reason: "missing_owner", missing: true };
    }
    return { valid: false, reason: "unreadable_owner" };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { valid: false, reason: "invalid_owner_json", mtimeMs: st.mtimeMs, raw };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.magic !== LOCK_MAGIC ||
    typeof parsed.token !== "string" ||
    !parsed.token ||
    !Number.isInteger(parsed.pid) ||
    parsed.pid <= 0 ||
    typeof parsed.created_at !== "number" ||
    !Number.isFinite(parsed.created_at)
  ) {
    return { valid: false, reason: "invalid_owner_schema" };
  }
  return { valid: true, owner: parsed };
}

function tryRemoveOwnedLockDir(lockDir, { expectedToken = null } = {}) {
  let lockStat;
  try {
    lockStat = fs.lstatSync(lockDir);
  } catch {
    return false;
  }
  if (!lockStat.isDirectory() || lockStat.isSymbolicLink()) {
    return false;
  }
  const ownerInfo = readLockOwnerInfo(lockDir);
  if (!ownerInfo.valid) return false;
  if (expectedToken !== null && ownerInfo.owner.token !== expectedToken) {
    return false;
  }
  let entries;
  try {
    entries = fs.readdirSync(lockDir);
  } catch {
    return false;
  }
  if (entries.length !== 1 || entries[0] !== LOCK_OWNER_FILE) {
    return false;
  }
  try {
    fs.unlinkSync(path.join(lockDir, LOCK_OWNER_FILE));
  } catch {
    return false;
  }
  try {
    fs.rmdirSync(lockDir);
    return true;
  } catch {
    return false;
  }
}

function tryRecoverStaleLockDir(lockDir, { expectedToken, staleMs }) {
  const recoverDir = `${lockDir}.recover`;
  let createdRecoverDir = false;
  try {
    try {
      fs.mkdirSync(recoverDir, { mode: 0o700 });
      createdRecoverDir = true;
    } catch (err) {
      if (err?.code === "EEXIST") return false;
      return false;
    }
    // Re-read the owner and stale condition while holding the recovery lock so a
    // newly acquired live lock can never be removed based on a stale observation.
    const ownerInfo = readLockOwnerInfo(lockDir);
    if (!ownerInfo.valid) return false;
    if (ownerInfo.owner.token !== expectedToken) return false;
    const stillStale =
      Date.now() - ownerInfo.owner.created_at > staleMs &&
      !isProcessAlive(ownerInfo.owner.pid);
    if (!stillStale) return false;
    return tryRemoveOwnedLockDir(lockDir, { expectedToken });
  } finally {
    if (createdRecoverDir) {
      try {
        fs.rmdirSync(recoverDir);
      } catch {
        // Ignore cleanup failures; the lock acquisition timeout handles leftovers.
      }
    }
  }
}

export function withFileLockSync(filePath, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  const resolved = path.resolve(filePath);
  if (isRepoConfigPath(resolved)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to modify repository config/ files."
    );
  }
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockDir = `${resolved}.lock`;
  const ownerPath = path.join(lockDir, LOCK_OWNER_FILE);
  const myToken = crypto.randomUUID();
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;

      let existingStat;
      try {
        existingStat = fs.lstatSync(lockDir);
      } catch {
        sleepSyncMs(15);
        continue;
      }
      if (!existingStat.isDirectory() || existingStat.isSymbolicLink()) {
        throw new UniversityFetchError(
          "CONFIG_LOCKED",
          `Foreign lock entry exists for ${path.basename(resolved)}; refusing to remove it.`
        );
      }

      let entries;
      try {
        entries = fs.readdirSync(lockDir);
      } catch (err) {
        if (err?.code === "ENOENT") {
          // Lock directory disappeared concurrently (normal release); retry acquisition.
          sleepSyncMs(15);
          continue;
        }
        throw new UniversityFetchError(
          "CONFIG_LOCKED",
          `Lock directory for ${path.basename(resolved)} is unreadable; refusing to remove it.`
        );
      }
      if (entries.length > 0 && !(entries.length === 1 && entries[0] === LOCK_OWNER_FILE)) {
        throw new UniversityFetchError(
          "CONFIG_LOCKED",
          `Foreign lock directory with unexpected contents exists for ${path.basename(resolved)}; refusing to remove it.`
        );
      }

      const ownerInfo = readLockOwnerInfo(lockDir);
      if (!ownerInfo.valid) {
        if (entries.length === 1 && entries[0] === LOCK_OWNER_FILE && ownerInfo.missing) {
          // owner.json disappeared between enumeration and inspection (concurrent release).
          sleepSyncMs(15);
          continue;
        }
        if (
          entries.length === 1 &&
          entries[0] === LOCK_OWNER_FILE &&
          ownerInfo.reason === "invalid_owner_json" &&
          Number.isFinite(ownerInfo.mtimeMs) &&
          Date.now() - ownerInfo.mtimeMs < 2000 &&
          (ownerInfo.raw === "" || ownerInfo.raw.trimStart().startsWith("{"))
        ) {
          // Concurrent acquirer created owner.json via openSync("wx") and is still writing it.
          sleepSyncMs(15);
          continue;
        }
        if (entries.length === 0 && Date.now() - existingStat.mtimeMs < 2000) {
          // Brief grace window for a concurrent acquirer between mkdirSync and owner.json write.
          sleepSyncMs(15);
          continue;
        }
        throw new UniversityFetchError(
          "CONFIG_LOCKED",
          `Foreign or unowned lock directory exists for ${path.basename(resolved)}; refusing to remove it.`
        );
      }

      const isStale =
        Date.now() - ownerInfo.owner.created_at > staleMs &&
        !isProcessAlive(ownerInfo.owner.pid);
      if (
        isStale &&
        tryRecoverStaleLockDir(lockDir, {
          expectedToken: ownerInfo.owner.token,
          staleMs,
        })
      ) {
        continue;
      }
      sleepSyncMs(15);
      continue;
    }

    let fd;
    const ownerTempPath = path.join(lockDir, `owner.${myToken}.tmp`);
    let tempCreated = false;
    try {
      // Fail closed if a foreign owner.json somehow appeared in our fresh lock directory.
      try {
        const preflightFd = fs.openSync(ownerPath, "r");
        try { fs.closeSync(preflightFd); } catch { /* ignore */ }
        throw new UniversityFetchError(
          "CONFIG_LOCKED",
          `Foreign owner.json exists for ${path.basename(resolved)}; refusing to remove it.`
        );
      } catch (preflightErr) {
        if (preflightErr?.code !== "ENOENT") throw preflightErr;
      }
      const payload = JSON.stringify({
        magic: LOCK_MAGIC,
        token: myToken,
        pid: process.pid,
        created_at: Date.now(),
      }) + "\n";
      // Write the complete owner file to a unique private temp file first so a
      // failed/partial write can never leave an unrecoverable 0-byte owner.json.
      fd = fs.openSync(ownerTempPath, "wx", 0o600);
      tempCreated = true;
      fs.writeFileSync(fd, payload, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      // linkSync fails with EEXIST instead of overwriting a replacement/foreign owner.json.
      fs.linkSync(ownerTempPath, ownerPath);
      acquired = true;
      try {
        fs.unlinkSync(ownerTempPath);
        tempCreated = false;
      } catch (unlinkErr) {
        try { fs.unlinkSync(ownerPath); } catch { /* ignore */ }
        acquired = false;
        throw unlinkErr;
      }
      break;
    } catch (err) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (tempCreated) {
        try { fs.unlinkSync(ownerTempPath); } catch { /* ignore */ }
      }
      // Only remove the lock directory if owner.json was not published and no
      // replacement/foreign entry occupies it (rmdirSync fails on non-empty dirs).
      try { fs.rmdirSync(lockDir); } catch { /* ignore */ }
      throw err;
    }
  }

  if (!acquired) {
    throw new UniversityFetchError(
      "CONFIG_LOCKED",
      `Could not acquire lock for ${path.basename(resolved)}; another process may be updating it.`
    );
  }

  try {
    return fn();
  } finally {
    tryRemoveOwnedLockDir(lockDir, { expectedToken: myToken });
  }
}

function tightenConfigDirPermissions(dirPath, env = process.env) {
  if (process.platform === "win32") return;
  const configDir = path.resolve(resolveConfigDir(env));
  if (path.resolve(dirPath) !== configDir) return;
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return;
    if ((st.mode & 0o077) !== 0) {
      fs.chmodSync(dirPath, 0o700);
    }
  } catch {
    // Ignore permission errors on unsupported filesystems.
  }
}

export function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false, valid: false, data: null, errorCode: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return { exists: true, valid: false, data: null, errorCode: "UNREADABLE" };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { exists: true, valid: false, data: null, errorCode: "INVALID_JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { exists: true, valid: false, data: null, errorCode: "INVALID_TYPE" };
  }
  return { exists: true, valid: true, data: parsed, errorCode: null };
}

function assertJsonWriteTarget(resolved) {
  if (isRepoConfigPath(resolved)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to modify repository config/ files."
    );
  }
  try {
    const existingStat = fs.lstatSync(resolved);
    if (existingStat.isSymbolicLink()) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        "Refusing to overwrite a symlink configuration path."
      );
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

function stageJsonAtomicWrite(filePath, data, { env = process.env } = {}) {
  const resolved = path.resolve(filePath);
  assertJsonWriteTarget(resolved);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  tightenConfigDirPermissions(dir, env);
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  const payload = JSON.stringify(data, null, 2) + "\n";
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  return { resolved, tmpPath };
}

function cleanupStagedJsonWrite(staged) {
  try { fs.unlinkSync(staged.tmpPath); } catch { /* ignore */ }
}

function commitStagedJsonWrite(staged) {
  fs.renameSync(staged.tmpPath, staged.resolved);
  try {
    fs.chmodSync(staged.resolved, 0o600);
  } catch {
    // Ignore chmod errors on filesystems that do not support POSIX mode bits.
  }
}

export function writeJsonAtomicPrivate(filePath, data, { env = process.env } = {}) {
  const staged = stageJsonAtomicWrite(filePath, data, { env });
  try {
    commitStagedJsonWrite(staged);
  } catch (err) {
    cleanupStagedJsonWrite(staged);
    throw err;
  }
  return staged.resolved;
}

export function writeJsonFilesAtomicPrivate(files, { env = process.env } = {}) {
  if (!Array.isArray(files) || files.length === 0) return [];
  const targets = files.map(({ filePath, data }) => ({
    resolved: path.resolve(filePath),
    data,
  }));
  // Validate every target before staging or writing any file.
  const seenDestinations = new Map();
  for (const target of targets) {
    assertJsonWriteTarget(target.resolved);
    const identity = getDestinationIdentityKey(target.resolved);
    if (seenDestinations.has(identity)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        "Refusing to write multiple configuration files to the same destination path."
      );
    }
    seenDestinations.set(identity, target.resolved);
  }

  const stagedList = [];
  try {
    for (const target of targets) {
      stagedList.push(stageJsonAtomicWrite(target.resolved, target.data, { env }));
    }
  } catch (err) {
    for (const staged of stagedList) cleanupStagedJsonWrite(staged);
    throw err;
  }

  const backups = [];
  for (const target of targets) {
    try {
      const st = fs.lstatSync(target.resolved);
      if (st.isFile() && !st.isSymbolicLink()) {
        backups.push({
          exists: true,
          bytes: fs.readFileSync(target.resolved),
          mode: st.mode & 0o777,
        });
      } else {
        backups.push({ exists: false });
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        for (const staged of stagedList) cleanupStagedJsonWrite(staged);
        throw err;
      }
      backups.push({ exists: false });
    }
  }

  const committedIndices = [];
  try {
    for (let i = 0; i < stagedList.length; i++) {
      commitStagedJsonWrite(stagedList[i]);
      committedIndices.push(i);
    }
  } catch (err) {
    for (let i = committedIndices.length; i < stagedList.length; i++) {
      cleanupStagedJsonWrite(stagedList[i]);
    }
    let rollbackFailed = false;
    for (let j = committedIndices.length - 1; j >= 0; j--) {
      const idx = committedIndices[j];
      const target = stagedList[idx].resolved;
      const backup = backups[idx];
      try {
        if (!backup?.exists) {
          try {
            fs.unlinkSync(target);
          } catch (unlinkErr) {
            if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
          }
        } else {
          const tmpPath = path.join(
            path.dirname(target),
            `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.rollback.tmp`
          );
          let fd;
          try {
            fd = fs.openSync(tmpPath, "wx", backup.mode ?? 0o600);
            fs.writeFileSync(fd, backup.bytes);
            fs.fsyncSync(fd);
            fs.closeSync(fd);
            fd = undefined;
            fs.renameSync(tmpPath, target);
            try { fs.chmodSync(target, backup.mode ?? 0o600); } catch { /* ignore */ }
          } catch (rollbackErr) {
            if (fd !== undefined) {
              try { fs.closeSync(fd); } catch { /* ignore */ }
            }
            try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
            throw rollbackErr;
          }
        }
      } catch {
        rollbackFailed = true;
      }
    }
    if (rollbackFailed) {
      throw new UniversityFetchError(
        "CONFIG_WRITE_ERROR",
        `Failed to commit configuration files and automatic rollback did not fully succeed: ${err?.message || "write failed"}`,
        {
          reason: "write_failed",
          rollback_attempted: true,
          rollback_succeeded: false,
          cause_code: err?.code || null,
        }
      );
    }
    throw new UniversityFetchError(
      "CONFIG_WRITE_ERROR",
      `Failed to commit configuration files; rolled back partial changes: ${err?.message || "write failed"}`,
      {
        reason: "write_failed",
        rollback_attempted: true,
        rollback_succeeded: true,
        cause_code: err?.code || null,
      }
    );
  }
  return stagedList.map((staged) => staged.resolved);
}

export function resolvePersistentBaseDir({ env = process.env, runtimeConfig, courseMapPath } = {}) {
  const envWithoutBaseDir = { ...env };
  delete envWithoutBaseDir.UNIVERSITY_FETCH_BASE_DIR;
  let runtimeData = runtimeConfig;
  if (runtimeData === undefined) {
    try {
      runtimeData = loadRuntimeConfig({ env: envWithoutBaseDir }).data;
    } catch {
      runtimeData = {};
    }
  }
  const overridePath = resolveCourseMapOverridePath({ courseMapPath, env });
  if (overridePath) {
    const mapRead = readJsonIfExists(overridePath);
    if (
      mapRead.exists &&
      mapRead.valid &&
      typeof mapRead.data.base_dir === "string" &&
      mapRead.data.base_dir.trim()
    ) {
      return mapRead.data.base_dir.trim();
    }
  } else {
    try {
      const cfg = loadCourseFolderConfig(undefined, {
        env: envWithoutBaseDir,
        runtimeConfig: runtimeData,
      });
      if (cfg?.baseDir) return cfg.baseDir;
    } catch {
      // No resolvable course map yet; fall through to runtime base_dir.
    }
  }
  if (typeof runtimeData?.base_dir === "string" && runtimeData.base_dir.trim()) {
    return runtimeData.base_dir.trim();
  }
  return null;
}

export function assertPersistentBaseDirMatchesLedger(
  baseDir,
  { env = process.env, manifestPath } = {}
) {
  if (!baseDir || typeof baseDir !== "string" || !baseDir.trim()) return;
  const resolvedManifest = manifestPath
    ? path.resolve(expandHomePath(manifestPath, env))
    : resolveManifestPath(env);
  const resolvedBase = path.resolve(expandHomePath(baseDir.trim(), env));
  const ledger = loadLedger(resolvedManifest, { env });
  if (ledger.warning) {
    throw new UniversityFetchError(
      "LEDGER_READ_ERROR",
      `Existing manifest at ${resolvedManifest} is unreadable or corrupt. Fix or restore it before proceeding.`
    );
  }
  assertPendingJournalBaseDirMatches(resolvedManifest, resolvedBase);
  if (
    ledger.exists &&
    (Object.keys(ledger.entries || {}).length > 0 || ledger.base_dir)
  ) {
    assertLedgerBaseDirMatches(ledger, resolvedBase);
  }
}

export function maskCommandArray(cmd) {
  if (!Array.isArray(cmd) || cmd.length === 0) return null;
  const raw = typeof cmd[0] === "string" ? cmd[0].trim() : "";
  const hasDisallowed =
    !raw ||
    raw.startsWith("-") ||
    URI_SCHEME_PREFIX_RE.test(raw) ||
    raw.includes("://") ||
    raw.includes("?") ||
    raw.includes("=") ||
    /[\s'"`\x00-\x1f\x7f]/.test(raw);
  const base = hasDisallowed ? "" : path.basename(raw);
  const isSafeExecutable =
    Boolean(base) &&
    base !== "." &&
    base !== ".." &&
    SAFE_EXEC_BASENAME_RE.test(base);
  const executable = isSafeExecutable ? base : "[redacted]";
  if (cmd.length === 1) return [executable];
  return [executable, `<${cmd.length - 1} arg(s) redacted>`];
}

export function qpdfInstallHint(platform = process.platform) {
  if (platform === "darwin") return "brew install qpdf";
  if (platform === "linux") return "sudo apt install qpdf (or dnf install qpdf / pacman -S qpdf)";
  return "Install qpdf and ensure it is available on PATH.";
}

export function pythonInstallHint(platform = process.platform) {
  if (platform === "darwin") return "brew install python3";
  if (platform === "linux") return "sudo apt install python3 (or dnf install python3 / pacman -S python)";
  return "Install Python 3 and ensure python3 is available on PATH (or set UNIVERSITY_FETCH_PYTHON).";
}

export function isInteractiveTty({
  stdin = process.stdin,
  stdout = process.stdout,
  isTTY,
} = {}) {
  if (typeof isTTY === "boolean") return isTTY;
  return Boolean(stdin?.isTTY && stdout?.isTTY);
}

export function createPromptAdapter({
  stdin = process.stdin,
  stderr = process.stderr,
  promptFn,
} = {}) {
  if (typeof promptFn === "function") {
    return {
      ask: async (question) => {
        const answer = await promptFn(question);
        return answer == null ? "" : String(answer);
      },
      close: () => {},
    };
  }
  const rl = readline.createInterface({
    input: stdin,
    output: stderr,
    terminal: true,
  });
  return {
    ask: async (question) => rl.question(question),
    close: () => rl.close(),
  };
}

export function sanitizeAllPathsForDisplay(paths) {
  const walk = (value) => {
    if (typeof value === "string") return sanitizeDisplayPath(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, field]) => [key, walk(field)])
      );
    }
    return value;
  };
  return walk(paths);
}

export function isReservedManifestConfigPath(candidatePath, { env = process.env } = {}) {
  if (!candidatePath || typeof candidatePath !== "string") return false;
  const manifestPath = path.resolve(resolveManifestPath(env));
  const reservedDirs = [`${manifestPath}.pending`, `${manifestPath}.lock`];
  let candidateResolved;
  try {
    candidateResolved = path.resolve(expandHomePath(candidatePath, env));
  } catch {
    return true;
  }
  for (const reserved of reservedDirs) {
    if (isPathInsideDir(candidateResolved, reserved)) return true;
  }
  const candidateCanonical = canonicalizePathForCheck(candidateResolved);
  if (candidateCanonical === UNRESOLVABLE_SYMLINK_ERROR) return true;
  for (const reserved of reservedDirs) {
    const reservedCanonical = canonicalizePathForCheck(reserved);
    if (reservedCanonical === UNRESOLVABLE_SYMLINK_ERROR) return true;
    if (isPathInsideDir(candidateCanonical, reservedCanonical)) return true;
  }
  return false;
}

export function assertConfigDestinationNotReserved(candidatePath, label = "configuration", { env = process.env } = {}) {
  if (isReservedManifestConfigPath(candidatePath, { env })) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Refusing to write ${label} to a path reserved for the manifest recovery journal or lock.`
    );
  }
}

export function resolveAllPaths({
  env = process.env,
  runtimeConfig,
  profileDir,
  manifestPath,
  courseMapPath,
  timetablePath,
  courseSitesPath,
  cacheDir,
} = {}) {
  const configDir = resolveConfigDir(env);
  const explicitRuntime = env.UNIVERSITY_FETCH_RUNTIME_CONFIG?.trim();
  const userRuntime = resolveRuntimeConfigPath(env);
  const repoRuntime = path.resolve(REPO_CONFIG_DIR, "runtime.json");
  const userRuntimeExists = fs.existsSync(userRuntime);
  const repoRuntimeExists = fs.existsSync(repoRuntime);

  const userCourseMap = path.join(configDir, "course-folders.json");
  const repoCourseMap = path.resolve(REPO_COURSE_MAP_PATH);
  const explicitCourseMap = resolveCourseMapOverridePath({ courseMapPath, env });
  const userCourseMapExists = fs.existsSync(userCourseMap);
  const repoCourseMapExists = fs.existsSync(repoCourseMap);

  const userTimetable = path.join(configDir, "timetable.json");
  const repoTimetable = path.resolve(REPO_TIMETABLE_PATH);
  const explicitTimetable = timetablePath?.trim()
    ? path.resolve(expandHomePath(timetablePath.trim(), env))
    : env.UNIVERSITY_FETCH_TIMETABLE_PATH?.trim()
      ? path.resolve(expandHomePath(env.UNIVERSITY_FETCH_TIMETABLE_PATH.trim(), env))
      : null;

  const userCourseSites = path.join(configDir, "course-sites.json");
  const repoCourseSites = path.resolve(REPO_COURSE_SITES_PATH);
  const explicitCourseSites = courseSitesPath?.trim()
    ? path.resolve(expandHomePath(courseSitesPath.trim(), env))
    : env.UNIVERSITY_FETCH_COURSE_SITES_PATH?.trim()
      ? path.resolve(expandHomePath(env.UNIVERSITY_FETCH_COURSE_SITES_PATH.trim(), env))
      : null;

  const resolvedManifest = manifestPath
    ? path.resolve(expandHomePath(manifestPath, env))
    : resolveManifestPath(env);

  let resolvedCache;
  try {
    resolvedCache = resolveCacheDir("", {
      cacheDir,
      env,
      runtimeConfig,
    });
  } catch {
    const rawCacheBase =
      cacheDir?.trim() ||
      env.UNIVERSITY_FETCH_CACHE_DIR?.trim() ||
      (env.XDG_CACHE_HOME?.trim()
        ? path.join(expandHomePath(env.XDG_CACHE_HOME.trim(), env), "university-fetch")
        : null) ||
      (typeof runtimeConfig?.cache_dir === "string" && runtimeConfig.cache_dir.trim()
        ? runtimeConfig.cache_dir.trim()
        : null) ||
      path.join(expandHomePath("~", env), ".cache", "university-fetch");
    resolvedCache = path.resolve(expandHomePath(String(rawCacheBase), env));
  }

  let resolvedProfile;
  let browserProfileError = null;
  try {
    resolvedProfile = resolveBrowserProfileDir({
      profileDir,
      env,
      runtimeConfig,
    });
  } catch (err) {
    browserProfileError = {
      code: err?.code || "INVALID_ARGUMENT",
      message: err?.message || "Invalid browser profile directory override.",
    };
    const rawProfileDir =
      profileDir ??
      env.UNIVERSITY_FETCH_PROFILE_DIR ??
      runtimeConfig?.browser?.profile_dir ??
      path.join(configDir, "browser-profile");
    try {
      resolvedProfile = path.resolve(expandHomePath(String(rawProfileDir), env));
    } catch {
      resolvedProfile = path.join(configDir, "browser-profile");
    }
  }

  return {
    config_dir: configDir,
    runtime_config: {
      user: userRuntime,
      repo: repoRuntime,
      active: explicitRuntime
        ? userRuntime
        : userRuntimeExists
          ? userRuntime
          : repoRuntimeExists
            ? repoRuntime
            : null,
      ...(Boolean(!explicitRuntime && userRuntimeExists && repoRuntimeExists) ? { merged: true } : {}),
    },
    course_map: {
      user: userCourseMap,
      repo: repoCourseMap,
      active: explicitCourseMap
        ? explicitCourseMap
        : userCourseMapExists
          ? userCourseMap
          : repoCourseMapExists
            ? repoCourseMap
            : null,
      ...(Boolean(!explicitCourseMap && userCourseMapExists && repoCourseMapExists) ? { merged: true } : {}),
    },
    timetable: {
      user: userTimetable,
      repo: repoTimetable,
      active: explicitTimetable
        ? explicitTimetable
        : fs.existsSync(userTimetable)
          ? userTimetable
          : fs.existsSync(repoTimetable)
            ? repoTimetable
            : null,
    },
    course_sites: {
      user: userCourseSites,
      repo: repoCourseSites,
      active: explicitCourseSites
        ? explicitCourseSites
        : fs.existsSync(userCourseSites)
          ? userCourseSites
          : fs.existsSync(repoCourseSites)
            ? repoCourseSites
            : null,
    },
    manifest: resolvedManifest,
    cache_dir: resolvedCache,
    browser_profile: resolvedProfile,
    ...(browserProfileError ? { browser_profile_error: browserProfileError } : {}),
  };
}

export function resolveConfigDestinationPathSet({ env = process.env, courseMapPath } = {}) {
  const configDir = resolveConfigDir(env);
  const defaultRuntimePath = path.resolve(path.join(configDir, "runtime.json"));
  const activeRuntimePath = path.resolve(resolveRuntimeConfigPath(env));
  const defaultCourseMapPath = path.resolve(path.join(configDir, "course-folders.json"));
  const overrideCourseMapPath = resolveCourseMapOverridePath({ courseMapPath, env });
  const manifestPath = path.resolve(resolveManifestPath(env));
  return {
    config_dir: configDir,
    runtime_paths: [...new Set([activeRuntimePath, defaultRuntimePath])],
    course_map_paths: [
      ...new Set([
        defaultCourseMapPath,
        ...(overrideCourseMapPath ? [overrideCourseMapPath] : []),
      ]),
    ],
    active_runtime_path: activeRuntimePath,
    default_runtime_path: defaultRuntimePath,
    active_course_map_path: overrideCourseMapPath ?? defaultCourseMapPath,
    default_course_map_path: defaultCourseMapPath,
    override_course_map_path: overrideCourseMapPath,
    manifest_path: manifestPath,
  };
}

export function normalizePersistedPath(rawValue) {
  const trimmed = String(rawValue ?? "").trim();
  if (!trimmed) return trimmed;
  if (trimmed === "~" || trimmed.startsWith("~/")) return trimmed;
  if (path.isAbsolute(trimmed)) return trimmed;
  return path.resolve(trimmed);
}

export function buildMcpConfigSnippet({
  command = "university-fetch-mcp",
  env = process.env,
  courseMapPath,
} = {}) {
  const snippetEnv = {
    UNIVERSITY_FETCH_BROWSER_TRANSPORT: "pipe",
  };
  const sourceEnv = env && typeof env === "object" ? env : {};
  const defaultConfigDir = path.resolve(
    resolveHomeDir(sourceEnv),
    ".config",
    "university-fetch"
  );
  const effectiveSnippetConfigDir = path.resolve(resolveConfigDir(sourceEnv));
  const rawConfigDir = typeof sourceEnv.UNIVERSITY_FETCH_CONFIG_DIR === "string"
    ? sourceEnv.UNIVERSITY_FETCH_CONFIG_DIR.trim()
    : "";
  if (rawConfigDir && effectiveSnippetConfigDir !== defaultConfigDir) {
    snippetEnv.UNIVERSITY_FETCH_CONFIG_DIR = sanitizeDisplayPath(rawConfigDir, effectiveSnippetConfigDir);
  }
  const defaultRuntimePath = path.join(effectiveSnippetConfigDir, "runtime.json");
  const rawRuntimeConfig = typeof sourceEnv.UNIVERSITY_FETCH_RUNTIME_CONFIG === "string"
    ? sourceEnv.UNIVERSITY_FETCH_RUNTIME_CONFIG.trim()
    : "";
  if (rawRuntimeConfig) {
    const resolvedRuntime = path.resolve(expandHomePath(rawRuntimeConfig, sourceEnv));
    if (resolvedRuntime !== defaultRuntimePath) {
      snippetEnv.UNIVERSITY_FETCH_RUNTIME_CONFIG = sanitizeDisplayPath(rawRuntimeConfig, resolvedRuntime);
    }
  }
  const explicitCourseMapPath = resolveCourseMapOverridePath({
    courseMapPath,
    env: sourceEnv,
  });
  if (explicitCourseMapPath) {
    const trimmedCourseMapPath =
      typeof courseMapPath === "string" && courseMapPath.trim()
        ? courseMapPath.trim()
        : typeof sourceEnv.UNIVERSITY_FETCH_COURSE_MAP === "string"
          ? sourceEnv.UNIVERSITY_FETCH_COURSE_MAP.trim()
          : "";
    snippetEnv.UNIVERSITY_FETCH_COURSE_MAP = sanitizeDisplayPath(
      trimmedCourseMapPath,
      explicitCourseMapPath
    );
  }
  return {
    mcpServers: {
      "university-fetch": {
        command,
        env: snippetEnv,
      },
    },
  };
}

export function normalizeDirectoryForCompare(dirPath, env = process.env) {
  return path.resolve(expandHomePath(dirPath, env));
}
