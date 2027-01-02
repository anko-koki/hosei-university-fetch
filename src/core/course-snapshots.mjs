import crypto from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "./file-lock.mjs";
import { normalizeUrl } from "./id.mjs";
import { assertNoChildProcessDebug } from "./keychain.mjs";
import { resolveManifestPath } from "./ledger.mjs";
import { isRepoConfigPath } from "./path-guard.mjs";
import { UniversityFetchError } from "./schema.mjs";

function assertSnapshotPathAllowed(targetPath, label) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Snapshot path for ${label} must be a non-empty path.`);
  }
  const resolved = path.resolve(targetPath);
  const lockPath = `${resolved}.lock`;
  if (isRepoConfigPath(resolved) || (label === "file" && isRepoConfigPath(lockPath))) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `CONFIG_PATH_PROTECTED: Refusing to use a course snapshot ${label} or lock file inside repository config/.`
    );
  }
  return resolved;
}

export function assertSnapshotDirAllowed(dir) {
  return assertSnapshotPathAllowed(dir, "directory");
}

export function resolveSnapshotDir(env = process.env) {
  const snapshotDir = path.join(path.dirname(resolveManifestPath(env)), "course-snapshots");
  return assertSnapshotPathAllowed(snapshotDir, "directory");
}
export const DEFAULT_SNAPSHOT_DIR = path.join(
  path.dirname(resolveManifestPath()),
  "course-snapshots"
);

export function courseSnapshotPath(dir, course) {
  const safeDir = assertSnapshotPathAllowed(dir, "directory");
  const key = createHashKey(course);
  return assertSnapshotPathAllowed(path.resolve(safeDir, `${course.source}-${key}.json`), "file");
}

function createHashKey(course) {
  return crypto.createHash("sha256").update(JSON.stringify([
    course.source, course.course_code, normalizeUrl(course.course_url),
  ])).digest("hex");
}

export async function readCourseSnapshot(file) {
  assertSnapshotPathAllowed(file, "file");
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    const reason =
      error?.code === "EACCES" || error?.code === "EPERM"
        ? "permission_denied"
        : "read_failed";
    throw new UniversityFetchError("SNAPSHOT_READ_ERROR", "Could not read course snapshot.", { reason });
  }
  let snapshot;
  try {
    snapshot = JSON.parse(raw);
    if (snapshot?.version !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
        !snapshot.items || typeof snapshot.items !== "object" || Array.isArray(snapshot.items) ||
        typeof snapshot.checked_at !== "string" ||
        !Object.values(snapshot.items).every(item => typeof item?.title === "string" &&
          typeof item.first_seen_at === "string" && [true, false, null].includes(item.available))) {
      throw new Error("Unsupported snapshot format");
    }
  } catch {
    throw new UniversityFetchError("SNAPSHOT_READ_ERROR", "Could not read course snapshot.", {
      reason: "invalid_snapshot",
    });
  }
  return snapshot;
}

class SnapshotCommitFailure extends Error {
  constructor(reason) {
    super(reason);
    this.name = "SnapshotCommitFailure";
    this.reason = reason;
  }
}

function readCurrentSnapshot(target) {
  let raw;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { revision: 0 };
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SnapshotCommitFailure("corrupt_snapshot");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SnapshotCommitFailure("corrupt_snapshot");
  }
  return parsed;
}

function writeSnapshotAtomically(target, snapshot) {
  let serialized;
  try {
    serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
  } catch {
    throw new SnapshotCommitFailure("serialize_failed");
  }
  const dir = path.dirname(target);
  const tmpPath = path.join(
    dir,
    `.uf-snapshot-${process.pid}-${crypto.randomBytes(8).toString("hex")}.tmp`
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, serialized);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, target);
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
        // Ignore cleanup errors after rename.
      }
    }
  }
}

function failureReason(err) {
  if (err instanceof SnapshotCommitFailure) return err.reason;
  if (err?.code === "EACCES" || err?.code === "EPERM") return "permission_denied";
  if (err?.code === "CONFIG_LOCKED" || err?.details?.reason === "lock_timeout") return "lock_timeout";
  if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return "missing_parent";
  if (err?.code === "ENOSPC") return "no_space";
  return "write_failed";
}

export async function commitCourseSnapshot(file, snapshot, options = {}) {
  assertNoChildProcessDebug(options.env);
  try {
    const target = assertSnapshotPathAllowed(file, "file");
    return await withFileLock(target, () => {
      const current = readCurrentSnapshot(target);
      if (current.revision !== snapshot.revision - 1) return false;
      writeSnapshotAtomically(target, snapshot);
      return true;
    });
  } catch (err) {
    if (err?.code === "INVALID_ARGUMENT") throw err;
    throw new UniversityFetchError(
      "SNAPSHOT_WRITE_ERROR",
      "Could not commit course snapshot.",
      { reason: failureReason(err) }
    );
  }
}
