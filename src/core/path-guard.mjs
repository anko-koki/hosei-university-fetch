import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_CONFIG_DIR = path.resolve(
  fileURLToPath(new URL("../../config", import.meta.url))
);
export const REPO_ROOT_DIR = path.resolve(
  fileURLToPath(new URL("../..", import.meta.url))
);

export function isPathInsideDir(candidatePath, dirPath) {
  const rel = path.relative(path.resolve(dirPath), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

const MAX_SYMLINK_DEPTH = 40;
const PATH_SEGMENT_SPLIT_RE = process.platform === "win32" ? /[\\/]+/ : /\/+/;
export const UNRESOLVABLE_SYMLINK_ERROR = Symbol("UNRESOLVABLE_SYMLINK_ERROR");

export function canonicalizePathForCheck(targetPath, fsImpl = fs) {
  const rawInput = String(targetPath ?? "");
  const root = path.isAbsolute(rawInput) ? (path.parse(rawInput).root || path.sep) : null;
  let current;
  let pending;

  if (root !== null) {
    current = root;
    pending = rawInput.slice(root.length).split(PATH_SEGMENT_SPLIT_RE).filter((seg) => seg && seg !== ".");
  } else {
    const cwd = process.cwd();
    const cwdRoot = path.parse(cwd).root || path.sep;
    current = cwdRoot;
    const cwdSegs = cwd.slice(cwdRoot.length).split(PATH_SEGMENT_SPLIT_RE).filter((seg) => seg && seg !== ".");
    const relSegs = rawInput.split(PATH_SEGMENT_SPLIT_RE).filter((seg) => seg && seg !== ".");
    pending = [...cwdSegs, ...relSegs];
  }

  let symlinksFollowed = 0;
  const missingStack = [];

  while (pending.length > 0) {
    const seg = pending.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (missingStack.length > 0) {
        missingStack.pop();
      } else {
        current = path.dirname(current);
      }
      continue;
    }
    if (missingStack.length > 0) {
      missingStack.push(seg);
      continue;
    }

    const next = path.join(current, seg);
    let st;
    try {
      st = fsImpl.lstatSync(next);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        missingStack.push(seg);
        continue;
      }
      return UNRESOLVABLE_SYMLINK_ERROR;
    }

    if (st.isSymbolicLink()) {
      symlinksFollowed += 1;
      if (symlinksFollowed > MAX_SYMLINK_DEPTH) {
        return UNRESOLVABLE_SYMLINK_ERROR;
      }
      let linkTarget;
      try {
        linkTarget = fsImpl.readlinkSync(next);
      } catch {
        return UNRESOLVABLE_SYMLINK_ERROR;
      }
      if (typeof linkTarget !== "string" || !linkTarget) {
        return UNRESOLVABLE_SYMLINK_ERROR;
      }
      if (path.isAbsolute(linkTarget)) {
        const linkRoot = path.parse(linkTarget).root || path.sep;
        current = linkRoot;
        const linkSegs = linkTarget.slice(linkRoot.length).split(PATH_SEGMENT_SPLIT_RE).filter((s) => s && s !== ".");
        pending = [...linkSegs, ...pending];
      } else {
        const linkSegs = linkTarget.split(PATH_SEGMENT_SPLIT_RE).filter((s) => s && s !== ".");
        pending = [...linkSegs, ...pending];
      }
      continue;
    }

    current = next;
  }

  for (const seg of missingStack) {
    current = path.join(current, seg);
  }
  return path.resolve(current);
}

function normalizePathForIdentityCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  if (process.platform === "darwin") return resolved.normalize("NFC").toLowerCase();
  if (process.platform === "win32") return resolved.toLowerCase();
  return resolved;
}

function isInsideDirWithCaseFallback(candidatePath, dirPath) {
  if (isPathInsideDir(candidatePath, dirPath)) return true;
  if (process.platform === "darwin" || process.platform === "win32") {
    return isPathInsideDir(
      normalizePathForIdentityCompare(candidatePath),
      normalizePathForIdentityCompare(dirPath)
    );
  }
  return false;
}

function tryStatSync(fsImpl, targetPath) {
  if (typeof fsImpl?.statSync !== "function") return null;
  try {
    return fsImpl.statSync(targetPath);
  } catch {
    return null;
  }
}

function existingAncestorMatchesRepoIdentity(targetPath, repoStat, fsImpl) {
  if (!repoStat || typeof fsImpl?.statSync !== "function") return false;
  let current = path.resolve(targetPath);
  while (true) {
    const st = tryStatSync(fsImpl, current);
    if (st && st.dev === repoStat.dev && st.ino === repoStat.ino) return true;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

export function isRepoConfigPath(filePath, { fsImpl = fs, repoConfigDir = REPO_CONFIG_DIR } = {}) {
  if (!filePath || typeof filePath !== "string") return false;
  const resolvedTarget = path.resolve(filePath);
  const resolvedRepo = path.resolve(repoConfigDir);
  if (isInsideDirWithCaseFallback(resolvedTarget, resolvedRepo)) return true;

  const canonicalTarget = canonicalizePathForCheck(filePath, fsImpl);
  if (canonicalTarget === UNRESOLVABLE_SYMLINK_ERROR) return true;
  if (isInsideDirWithCaseFallback(canonicalTarget, resolvedRepo)) return true;

  const canonicalRepo = canonicalizePathForCheck(resolvedRepo, fsImpl);
  if (canonicalRepo === UNRESOLVABLE_SYMLINK_ERROR) return true;
  if (isInsideDirWithCaseFallback(resolvedTarget, canonicalRepo)) return true;
  if (isInsideDirWithCaseFallback(canonicalTarget, canonicalRepo)) return true;

  const repoStat = tryStatSync(fsImpl, canonicalRepo);
  if (
    repoStat &&
    (existingAncestorMatchesRepoIdentity(canonicalTarget, repoStat, fsImpl) ||
      existingAncestorMatchesRepoIdentity(resolvedTarget, repoStat, fsImpl))
  ) {
    return true;
  }
  return false;
}

/**
 * Inspect every intermediate directory prefix that `mkdir -p` / `mkdirSync(..., { recursive: true })`
 * would traverse or create BEFORE collapsing `..` over missing segments.
 * Returns true if the target or any missing intermediate prefix falls inside repository config/
 * (or fails closed when a symlink cannot be resolved).
 */
export function hasRepoConfigCreationPrefix(
  targetPath,
  { fsImpl = fs, repoConfigDir = REPO_CONFIG_DIR } = {}
) {
  if (!targetPath || typeof targetPath !== "string") return false;
  if (isRepoConfigPath(targetPath, { fsImpl, repoConfigDir })) return true;

  const rawInput = String(targetPath);
  const root = path.isAbsolute(rawInput) ? (path.parse(rawInput).root || path.sep) : null;
  let current;
  let pending;

  if (root !== null) {
    current = root;
    pending = rawInput.slice(root.length).split(PATH_SEGMENT_SPLIT_RE).filter((seg) => seg && seg !== ".");
  } else {
    const cwd = process.cwd();
    const cwdRoot = path.parse(cwd).root || path.sep;
    current = cwdRoot;
    const cwdSegs = cwd.slice(cwdRoot.length).split(PATH_SEGMENT_SPLIT_RE).filter((seg) => seg && seg !== ".");
    const relSegs = rawInput.split(PATH_SEGMENT_SPLIT_RE).filter((seg) => seg && seg !== ".");
    pending = [...cwdSegs, ...relSegs];
  }

  let symlinksFollowed = 0;
  const missingStack = [];

  while (pending.length > 0) {
    const seg = pending.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (missingStack.length > 0) {
        // Before collapsing, ensure the directory that would be created prior to `..` was checked.
        missingStack.pop();
      } else {
        current = path.dirname(current);
      }
      continue;
    }
    if (missingStack.length > 0) {
      missingStack.push(seg);
      const prefixCandidate = path.join(current, ...missingStack);
      if (isRepoConfigPath(prefixCandidate, { fsImpl, repoConfigDir })) {
        return true;
      }
      continue;
    }

    const next = path.join(current, seg);
    let st;
    try {
      st = fsImpl.lstatSync(next);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        missingStack.push(seg);
        if (isRepoConfigPath(next, { fsImpl, repoConfigDir })) {
          return true;
        }
        continue;
      }
      return true;
    }

    if (st.isSymbolicLink()) {
      symlinksFollowed += 1;
      if (symlinksFollowed > MAX_SYMLINK_DEPTH) {
        return true;
      }
      let linkTarget;
      try {
        linkTarget = fsImpl.readlinkSync(next);
      } catch {
        return true;
      }
      if (typeof linkTarget !== "string" || !linkTarget) {
        return true;
      }
      if (path.isAbsolute(linkTarget)) {
        const linkRoot = path.parse(linkTarget).root || path.sep;
        current = linkRoot;
        const linkSegs = linkTarget.slice(linkRoot.length).split(PATH_SEGMENT_SPLIT_RE).filter((s) => s && s !== ".");
        pending = [...linkSegs, ...pending];
      } else {
        const linkSegs = linkTarget.split(PATH_SEGMENT_SPLIT_RE).filter((s) => s && s !== ".");
        pending = [...linkSegs, ...pending];
      }
      continue;
    }

    current = next;
  }

  return false;
}

export function assertSafeDirectoryCreationTarget(
  targetPath,
  label = "directory",
  options = {}
) {
  if (hasRepoConfigCreationPrefix(targetPath, options)) {
    const err = new Error(
      `Refusing to create ${label} or intermediate directories inside repository config/.`
    );
    err.code = "INVALID_ARGUMENT";
    throw err;
  }
}
