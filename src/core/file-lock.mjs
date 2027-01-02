import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRepoConfigPath } from "./path-guard.mjs";
import { UniversityFetchError } from "./schema.mjs";

const MAX_LOCK_FILE_BYTES = 4096;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function configProtectedError() {
  return new UniversityFetchError(
    "INVALID_ARGUMENT",
    "CONFIG_PATH_PROTECTED: Refusing to use a file or lock inside repository config/."
  );
}

function lockPathError(kind, lockPath) {
  if (isRepoConfigPath(lockPath)) return configProtectedError();
  if (kind === "symlink") {
    return new UniversityFetchError("INVALID_ARGUMENT", "Refusing symlink lock file path.");
  }
  if (kind === "nonregular") {
    return new UniversityFetchError("INVALID_ARGUMENT", "Refusing non-regular lock file path.");
  }
  return new UniversityFetchError("INVALID_ARGUMENT", "Refusing unsafe lock file path.");
}

function normalizeTarget(targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Lock target path must be a non-empty string.");
  }
  const resolved = path.resolve(targetPath);
  return { resolved, lockPath: `${resolved}.lock` };
}

function assertAllowedTarget(resolved, lockPath) {
  if (isRepoConfigPath(resolved) || isRepoConfigPath(lockPath)) throw configProtectedError();
}

function assertExistingLockPathSafe(lockPath) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return;
    throw lockPathError("unsafe", lockPath);
  }
  if (stat.isSymbolicLink()) throw lockPathError("symlink", lockPath);
  if (!stat.isFile()) throw lockPathError("nonregular", lockPath);
}

function openNoFollowReadOnly(filePath) {
  const flags =
    fs.constants.O_RDONLY |
    fs.constants.O_NOFOLLOW |
    (fs.constants.O_NONBLOCK ?? 0);
  return fs.openSync(filePath, flags);
}

function readBounded(fd) {
  const buffer = Buffer.allocUnsafe(MAX_LOCK_FILE_BYTES + 1);
  let total = 0;
  while (total < buffer.length) {
    const count = fs.readSync(fd, buffer, total, buffer.length - total, null);
    if (count <= 0) break;
    total += count;
  }
  return buffer.subarray(0, total);
}

function readLockSnapshot(lockPath) {
  let lst;
  try {
    lst = fs.lstatSync(lockPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw lockPathError("unsafe", lockPath);
  }
  if (lst.isSymbolicLink()) throw lockPathError("symlink", lockPath);
  if (!lst.isFile()) throw lockPathError("nonregular", lockPath);

  let fd;
  try {
    fd = openNoFollowReadOnly(lockPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    if (err?.code === "ELOOP") throw lockPathError("symlink", lockPath);
    if (err?.code === "EISDIR") throw lockPathError("nonregular", lockPath);
    throw lockPathError("unsafe", lockPath);
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) throw lockPathError("nonregular", lockPath);
    if (fst.dev !== lst.dev || fst.ino !== lst.ino) return { changed: true };
    const content = readBounded(fd);
    return {
      changed: false,
      dev: fst.dev,
      ino: fst.ino,
      size: fst.size,
      mtimeMs: fst.mtimeMs,
      content,
      truncated: fst.size > MAX_LOCK_FILE_BYTES,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors on inspection descriptors.
    }
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    // EPERM (and any other inconclusive error) means the process may still exist.
    // Never reclaim a lock based on an uncertain liveness check (F-G0-03).
    return true;
  }
}

function parseLockOwner(content, truncated) {
  if (truncated) return null;
  let parsed;
  try {
    parsed = JSON.parse(content.toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const { pid, nonce, created_at } = parsed;
  if (typeof nonce !== "string" || !nonce) return null;
  if (typeof created_at !== "number" || !Number.isFinite(created_at)) return null;
  return {
    validPid: Number.isInteger(pid) && pid > 0,
    pid,
    nonce,
    created_at,
  };
}

const MAX_RECLAIM_GENERATIONS = 16;

function shortHash(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function reclaimTargetKey(snapshot) {
  if (snapshot.size === 0 && snapshot.content.length === 0) {
    return shortHash(`empty:${snapshot.dev}:${snapshot.ino}`);
  }
  const owner = parseLockOwner(snapshot.content, snapshot.truncated);
  if (owner) {
    return shortHash(`valid:${snapshot.dev}:${snapshot.ino}:${owner.nonce}`);
  }
  const contentHash = crypto.createHash("sha256").update(snapshot.content).digest("hex");
  return shortHash(`corrupt:${snapshot.dev}:${snapshot.ino}:${contentHash}`);
}

function isSnapshotReclaimable(snapshot, staleMs) {
  if (snapshot.size === 0 && snapshot.content.length === 0) return true;
  const owner = parseLockOwner(snapshot.content, snapshot.truncated);
  if (owner) {
    return owner.validPid
      ? !isPidAlive(owner.pid)
      : Date.now() - owner.created_at > staleMs;
  }
  return Date.now() - snapshot.mtimeMs > staleMs;
}

function unlinkLockIfTargetStillMatches(lockPath, targetKey, staleMs) {
  let fresh;
  try {
    fresh = readLockSnapshot(lockPath);
  } catch {
    return { action: "wait", targetRemovedOrChanged: false };
  }
  if (!fresh) return { action: "retry", targetRemovedOrChanged: true };
  if (fresh.changed) return { action: "wait", targetRemovedOrChanged: false };
  if (reclaimTargetKey(fresh) !== targetKey) {
    return { action: "wait", targetRemovedOrChanged: true };
  }
  if (!isSnapshotReclaimable(fresh, staleMs)) {
    return { action: "wait", targetRemovedOrChanged: false };
  }
  try {
    fs.unlinkSync(lockPath);
    return { action: "retry", targetRemovedOrChanged: true };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { action: "retry", targetRemovedOrChanged: true };
    }
    return { action: "wait", targetRemovedOrChanged: false };
  }
}

function cleanupDeadClaim(claimPath) {
  let snapshot;
  try {
    snapshot = readLockSnapshot(claimPath);
  } catch {
    return;
  }
  if (!snapshot || snapshot.changed || snapshot.truncated) return;
  const owner = parseLockOwner(snapshot.content, false);
  if (!owner || !owner.validPid || isPidAlive(owner.pid)) return;
  let lst;
  try {
    lst = fs.lstatSync(claimPath);
  } catch {
    return;
  }
  if (!lst.isFile() || lst.isSymbolicLink()) return;
  if (lst.dev !== snapshot.dev || lst.ino !== snapshot.ino) return;
  try {
    fs.unlinkSync(claimPath);
  } catch {
    // Ignore cleanup failure.
  }
}

function reclaimStaleLock(lockPath, snapshot, staleMs) {
  const targetKey = reclaimTargetKey(snapshot);
  const claimNonce = crypto.randomBytes(16).toString("hex");
  for (let gen = 0; gen < MAX_RECLAIM_GENERATIONS; gen += 1) {
    const claimPath = `${lockPath}.reclaim.${targetKey}.${gen}`;
    if (isRepoConfigPath(claimPath)) throw configProtectedError();
    const payload = JSON.stringify({
      pid: process.pid,
      nonce: claimNonce,
      target_key: targetKey,
      created_at: Date.now(),
    });
    const tmpPath = path.join(
      path.dirname(claimPath),
      `.${path.basename(claimPath)}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.locktmp`
    );
    if (attemptAcquire(claimPath, tmpPath, payload)) {
      let targetRemovedOrChanged = false;
      try {
        const result = unlinkLockIfTargetStillMatches(lockPath, targetKey, staleMs);
        targetRemovedOrChanged = result.targetRemovedOrChanged;
        return result.action;
      } finally {
        releaseLock(claimPath, claimNonce);
        if (targetRemovedOrChanged) {
          for (let previousGen = gen - 1; previousGen >= 0; previousGen -= 1) {
            cleanupDeadClaim(`${lockPath}.reclaim.${targetKey}.${previousGen}`);
          }
        }
      }
    }

    let claimSnapshot;
    try {
      claimSnapshot = readLockSnapshot(claimPath);
    } catch (err) {
      if (err instanceof UniversityFetchError) throw err;
      return "wait";
    }
    if (!claimSnapshot || claimSnapshot.changed) return "retry";
    const claimOwner = parseLockOwner(claimSnapshot.content, claimSnapshot.truncated);
    if (!claimOwner || !claimOwner.validPid) return "wait";
    if (isPidAlive(claimOwner.pid)) return "wait";
    continue;
  }
  return "wait";
}

function handleContention(lockPath, staleMs) {
  let snapshot;
  try {
    snapshot = readLockSnapshot(lockPath);
  } catch (err) {
    if (err instanceof UniversityFetchError) throw err;
    return "wait";
  }
  if (!snapshot) return "retry";
  if (snapshot.changed) return "retry";

  // Backward compatibility: the previous Python helper left an empty .lock file locked via fcntl.flock.
  if (snapshot.size === 0 && snapshot.content.length === 0) {
    return reclaimStaleLock(lockPath, snapshot, staleMs);
  }

  const now = Date.now();
  const owner = parseLockOwner(snapshot.content, snapshot.truncated);
  if (owner) {
    const stale = owner.validPid
      ? !isPidAlive(owner.pid)
      : now - owner.created_at > staleMs;
    if (!stale) return "wait";
    return reclaimStaleLock(lockPath, snapshot, staleMs);
  }

  if (now - snapshot.mtimeMs > staleMs) {
    return reclaimStaleLock(lockPath, snapshot, staleMs);
  }
  return "wait";
}

function attemptAcquire(lockPath, tmpPath, payload) {
  let fd;
  let opened = false;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    opened = true;
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(tmpPath, lockPath);
    return true;
  } catch (err) {
    if (opened && err?.code === "EEXIST") return false;
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        // Ignore cleanup errors; the next attempt uses a fresh nonce.
      }
    }
  }
}

function lockTimeoutError() {
  return new UniversityFetchError(
    "CONFIG_LOCKED",
    "Timed out waiting for the file lock.",
    { reason: "lock_timeout" }
  );
}

function nextWaitMs(deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return 0;
  const jitter = 8 + Math.floor(Math.random() * 22);
  return Math.min(jitter, remaining);
}

function sleepSyncMs(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function prepareLockState(lockPath, timeoutMs) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertExistingLockPathSafe(lockPath);
  const nonce = crypto.randomBytes(16).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, nonce, created_at: Date.now() });
  const tmpPath = path.join(
    dir,
    `.${path.basename(lockPath)}.${process.pid}.${nonce}.locktmp`
  );
  const safeTimeout = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 15000;
  return { nonce, payload, tmpPath, deadline: Date.now() + safeTimeout };
}

function acquireSync(lockPath, { timeoutMs, staleMs }) {
  const state = prepareLockState(lockPath, timeoutMs);
  while (true) {
    if (attemptAcquire(lockPath, state.tmpPath, state.payload)) return state.nonce;
    const action = handleContention(lockPath, staleMs);
    if (action === "retry") {
      if (Date.now() >= state.deadline) throw lockTimeoutError();
      continue;
    }
    const wait = nextWaitMs(state.deadline);
    if (wait <= 0) throw lockTimeoutError();
    sleepSyncMs(wait);
  }
}

async function acquireAsync(lockPath, { timeoutMs, staleMs }) {
  const state = prepareLockState(lockPath, timeoutMs);
  while (true) {
    if (attemptAcquire(lockPath, state.tmpPath, state.payload)) return state.nonce;
    const action = handleContention(lockPath, staleMs);
    if (action === "retry") {
      if (Date.now() >= state.deadline) throw lockTimeoutError();
      await new Promise((resolve) => setTimeout(resolve, 1));
      continue;
    }
    const wait = nextWaitMs(state.deadline);
    if (wait <= 0) throw lockTimeoutError();
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

function releaseLock(lockPath, myNonce) {
  let snapshot;
  try {
    snapshot = readLockSnapshot(lockPath);
  } catch {
    return;
  }
  if (!snapshot || snapshot.changed || snapshot.truncated) return;
  const owner = parseLockOwner(snapshot.content, false);
  if (!owner || owner.nonce !== myNonce) return;

  let lst;
  try {
    lst = fs.lstatSync(lockPath);
  } catch {
    return;
  }
  if (!lst.isFile() || lst.isSymbolicLink()) return;
  if (lst.dev !== snapshot.dev || lst.ino !== snapshot.ino) return;
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore release failures; the stale lock timeout handles leftovers.
  }
}

export function withFileLockSync(targetPath, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
  if (typeof fn !== "function") {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Lock callback must be a function.");
  }
  const { resolved, lockPath } = normalizeTarget(targetPath);
  assertAllowedTarget(resolved, lockPath);
  const nonce = acquireSync(lockPath, { timeoutMs, staleMs });
  try {
    return fn();
  } finally {
    releaseLock(lockPath, nonce);
  }
}

export async function withFileLock(targetPath, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
  if (typeof fn !== "function") {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Lock callback must be a function.");
  }
  const { resolved, lockPath } = normalizeTarget(targetPath);
  assertAllowedTarget(resolved, lockPath);
  const nonce = await acquireAsync(lockPath, { timeoutMs, staleMs });
  try {
    return await fn();
  } finally {
    releaseLock(lockPath, nonce);
  }
}
