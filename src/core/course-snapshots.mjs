import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeUrl } from "./id.mjs";
import { resolveManifestPath } from "./ledger.mjs";
import { isRepoConfigPath } from "./path-guard.mjs";
import { buildPythonSubprocessEnv, resolvePythonBin } from "./runtime-config.mjs";
import { assertNoChildProcessDebug } from "./keychain.mjs";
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
const writer = fileURLToPath(new URL("../../scripts/commit-course-snapshot.py", import.meta.url));

export function courseSnapshotPath(dir, course) {
  const safeDir = assertSnapshotPathAllowed(dir, "directory");
  const key = createHash("sha256").update(JSON.stringify([
    course.source, course.course_code, normalizeUrl(course.course_url),
  ])).digest("hex");
  return assertSnapshotPathAllowed(path.resolve(safeDir, `${course.source}-${key}.json`), "file");
}

export async function readCourseSnapshot(file) {
  assertSnapshotPathAllowed(file, "file");
  try {
    const snapshot = JSON.parse(await readFile(file, "utf8"));
    if (snapshot?.version !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
        !snapshot.items || typeof snapshot.items !== "object" || Array.isArray(snapshot.items) ||
        typeof snapshot.checked_at !== "string" ||
        !Object.values(snapshot.items).every(item => typeof item?.title === "string" &&
          typeof item.first_seen_at === "string" && [true, false, null].includes(item.available))) {
      throw new Error("Unsupported snapshot format");
    }
    return snapshot;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new UniversityFetchError("SNAPSHOT_READ_ERROR", `Could not read course snapshot: ${error.message}`);
  }
}

export function commitCourseSnapshot(file, snapshot, options = {}) {
  try {
    assertNoChildProcessDebug(options.env);
    assertSnapshotPathAllowed(file, "file");
  } catch (err) {
    return Promise.reject(err);
  }
  const pythonBin = resolvePythonBin(options);
  return new Promise((resolve, reject) => {
    const child = execFile(
      pythonBin,
      [writer, file],
      { env: buildPythonSubprocessEnv(options.env) },
      (error, stdout) => {
        try {
          const status = typeof stdout === "string" ? stdout.trim() : "";
          if (!error && ["committed", "conflict"].includes(status)) {
            resolve(status === "committed");
            return;
          }
          const reason = !error
            ? "malformed_helper_output"
            : error?.code === "ENOENT" || error?.code === "EACCES" || error?.code === "EPERM"
              ? "python_unavailable"
              : error?.code === "ETIMEDOUT"
                ? "timeout"
                : error?.signal || error?.killed
                  ? "interrupted"
                  : "helper_failed";
          reject(new UniversityFetchError("SNAPSHOT_WRITE_ERROR", "Could not commit course snapshot.", { reason }));
        } catch {
          reject(new UniversityFetchError("SNAPSHOT_WRITE_ERROR", "Could not commit course snapshot.", { reason: "malformed_helper_output" }));
        }
      }
    );
    child.stdin.on("error", () => {}); // execFile reports a child that exits before reading.
    child.stdin.end(JSON.stringify(snapshot));
  });
}
