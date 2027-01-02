import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UnmappedCourseError, UniversityFetchError } from "./schema.mjs";
import { isRepoConfigPath } from "./path-guard.mjs";
import { expandHomePath, resolveRuntimeBaseDir, resolveConfigDir } from "./runtime-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const REPO_COURSE_MAP_PATH = path.resolve(__dirname, "../../config/course-folders.json");
export const USER_COURSE_MAP_PATH = path.join(
  resolveConfigDir(),
  "course-folders.json"
);

export function normalizeCourseLabel(text) {
  return String(text || "")
    .normalize("NFKC")
    .replace(/\s*\(\d{4}-[^)]*\)\s*/g, " ")
    .replace(/-_[A-Z]\d{4}_.*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export const codeKey = code => String(code ?? "").normalize("NFKC").trim().toLowerCase();

const mappingKeys = mapping => (Array.isArray(mapping?.keys) ? mapping.keys : []);
const numericCourseCode = /^\d+$/;

function mappingUsesMoodleIdentity(mapping) {
  const keys = mappingKeys(mapping).map(codeKey);
  return keys.length === 0 || keys.some(key => key.startsWith("moodle:"));
}

export function canonicalCourseMapCode(mapping) {
  const canonical = codeKey(mapping?.canonical_code ?? "");
  if (!canonical) return null;
  if (canonical.startsWith("webclass:")) {
    const webclassCode = canonical.slice("webclass:".length);
    return webclassCode ? webclassCode.toUpperCase() : null;
  }
  if (canonical.startsWith("moodle:")) {
    // Preserve Moodle IDs as a qualified identity distinct from WebClass codes.
    return canonical;
  }
  // Numeric course codes are Moodle IDs unless the mapping explicitly binds only a WebClass key.
  if (numericCourseCode.test(canonical)) {
    return mappingUsesMoodleIdentity(mapping) ? `moodle:${canonical}` : canonical.toUpperCase();
  }
  return canonical.toUpperCase();
}

export function courseMapping(source, code, mappings) {
  const entries = Array.isArray(mappings) ? mappings : [];
  const sourceKey = codeKey(source);
  const normalizedCode = codeKey(code);
  const key = `${sourceKey}:${normalizedCode}`;
  const direct = entries.find(entry => Array.isArray(entry?.keys) && entry.keys.some(alias => codeKey(alias) === key));
  if (direct || !normalizedCode) return direct;
  const identity = codeKey(
    sourceKey === "moodle" ? `moodle:${normalizedCode}` : normalizedCode.toUpperCase()
  );
  return entries.find(entry => {
    const canonical = canonicalCourseMapCode(entry);
    return canonical && codeKey(canonical) === identity;
  });
}

function canonicalCourseCode(source, code, mapping) {
  const normalized = codeKey(code);
  const aliases = mappingKeys(mapping).map(codeKey);
  const canonical = canonicalCourseMapCode(mapping);
  if (canonical) return canonical;
  const webclass = aliases.find(alias => alias.startsWith("webclass:"))?.split(":")[1];
  if (webclass) return webclass.toUpperCase();
  const moodle = aliases.find(alias => alias.startsWith("moodle:"));
  return moodle ?? (codeKey(source) === "moodle" ? `moodle:${normalized}` : normalized.toUpperCase());
}

export function taskCourseCode(source, code, mappings) {
  return canonicalCourseCode(source, code, courseMapping(source, code, mappings));
}

export function matchesCourseCode(source, code, query, mappings) {
  const key = codeKey(query);
  if (!key) return false;
  if ([code, `${source}:${code}`].some(alias => codeKey(alias) === key)) return true;
  const mapping = courseMapping(source, code, mappings);
  const canonical = codeKey(canonicalCourseCode(source, code, mapping));
  if (canonical === key) return true;
  if (!mapping) return false;
  return mappingKeys(mapping).map(codeKey).some(alias => alias === key || alias === `webclass:${key}`);
}

const COURSE_MAP_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const COURSE_MAP_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function resolveCourseMapOverridePath({ courseMapPath, env = process.env } = {}) {
  const candidates = [
    [courseMapPath, "courseMapPath"],
    [env?.UNIVERSITY_FETCH_COURSE_MAP, "UNIVERSITY_FETCH_COURSE_MAP"],
  ];
  for (const [raw, label] of candidates) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "string") {
      throw new UniversityFetchError("INVALID_ARGUMENT", `${label} must be a path string.`);
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (COURSE_MAP_CONTROL_CHAR_RE.test(trimmed)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `${label} must not contain control characters or NUL bytes.`
      );
    }
    return path.resolve(expandHomePath(trimmed, env));
  }
  return null;
}

export function normalizeCourseMapKey(rawKey) {
  if (typeof rawKey !== "string") return rawKey;
  const normalized = rawKey.normalize("NFKC").trim();
  const colonIdx = normalized.indexOf(":");
  if (colonIdx <= 0) return normalized;
  const prefix = normalized.slice(0, colonIdx).trim().toLowerCase();
  const value = normalized.slice(colonIdx + 1).trim();
  if (["webclass", "moodle", "site"].includes(prefix) && value) {
    return `${prefix}:${value}`;
  }
  return normalized;
}

function normalizeFolderForConflict(folder) {
  return String(folder || "").normalize("NFKC").trim().toLowerCase();
}

export function assertUniqueCourseMap(courses) {
  if (!Array.isArray(courses)) return;
  const seenKeys = new Map();
  const seenCanonicals = new Map();
  const seenFolders = new Map();
  for (let i = 0; i < courses.length; i++) {
    const row = courses[i];
    const rowKeys = Array.isArray(row?.keys) ? row.keys : [];
    const rowLabel = row?.canonical_code || rowKeys[0] || row?.folder || `#${i}`;
    if (typeof row?.folder === "string") {
      const fKey = normalizeFolderForConflict(row.folder);
      if (seenFolders.has(fKey)) {
        throw new UniversityFetchError(
          "COURSE_MAP_CONFLICT",
          `Course mapping conflict: folder "${row.folder}" is used by multiple courses (${seenFolders.get(fKey)}, ${rowLabel}).`
        );
      }
      seenFolders.set(fKey, rowLabel);
    }
    if (typeof row?.canonical_code === "string") {
      const cKey = codeKey(row.canonical_code);
      if (cKey && seenCanonicals.has(cKey)) {
        throw new UniversityFetchError(
          "COURSE_MAP_CONFLICT",
          `Course mapping conflict: canonical_code "${row.canonical_code}" is duplicated across courses (${seenCanonicals.get(cKey)}, ${rowLabel}).`
        );
      }
      if (cKey) seenCanonicals.set(cKey, rowLabel);
    }
    if (Array.isArray(row?.keys)) {
      for (const k of row.keys) {
        const normK = codeKey(k);
        if (!normK) continue;
        if (seenKeys.has(normK)) {
          throw new UniversityFetchError(
            "COURSE_MAP_CONFLICT",
            `Course mapping conflict: key "${String(k).trim()}" is used by multiple courses (${seenKeys.get(normK)}, ${rowLabel}).`
          );
        }
        seenKeys.set(normK, rowLabel);
      }
    }
  }
}

export function isValidCourseFolderName(folder) {
  if (typeof folder !== "string") return false;
  if (COURSE_MAP_CONTROL_CHAR_RE.test(folder)) return false;
  const trimmed = folder.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (trimmed.includes("/") || trimmed.includes("\\")) return false;
  if (path.isAbsolute(trimmed)) return false;
  return true;
}

export function validateCourseMapEntry(row, { strict = false, index = null, checkFolder = true } = {}) {
  const prefix = index === null ? "Invalid course entry" : `Invalid course entry at index ${index}`;
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new UniversityFetchError("COURSE_MAP_INVALID", `${prefix}: expected an object.`);
  }
  if (checkFolder && (strict || Object.hasOwn(row, "folder"))) {
    if (!isValidCourseFolderName(row.folder)) {
      throw new UniversityFetchError(
        "COURSE_MAP_INVALID",
        `${prefix}: "folder" must be a non-empty single directory name without path separators, "..", or control characters.`
      );
    }
  }
  if (Object.hasOwn(row, "canonical_code") && row.canonical_code !== undefined) {
    if (
      typeof row.canonical_code !== "string" ||
      COURSE_MAP_CONTROL_CHAR_RE.test(row.canonical_code) ||
      !COURSE_MAP_CODE_RE.test(row.canonical_code.trim()) ||
      row.canonical_code.includes("..")
    ) {
      throw new UniversityFetchError(
        "COURSE_MAP_INVALID",
        `${prefix}: "canonical_code" must be a valid course code.`
      );
    }
  }
  if (Object.hasOwn(row, "keys") && row.keys !== undefined) {
    if (!Array.isArray(row.keys)) {
      throw new UniversityFetchError("COURSE_MAP_INVALID", `${prefix}: "keys" must be an array.`);
    }
    for (let keyIdx = 0; keyIdx < row.keys.length; keyIdx++) {
      const rawKey = row.keys[keyIdx];
      if (typeof rawKey !== "string" || !rawKey.trim() || COURSE_MAP_CONTROL_CHAR_RE.test(rawKey)) {
        throw new UniversityFetchError(
          "COURSE_MAP_INVALID",
          `${prefix}: every entry in "keys" must be a non-empty string without control characters.`
        );
      }
      const key = normalizeCourseMapKey(rawKey);
      if (!key) {
        throw new UniversityFetchError(
          "COURSE_MAP_INVALID",
          `${prefix}: every entry in "keys" must be a non-empty string without control characters.`
        );
      }
      row.keys[keyIdx] = key;
      if (strict && !/^(?:webclass|moodle|site):.+$/i.test(key)) {
        throw new UniversityFetchError(
          "COURSE_MAP_INVALID",
          `${prefix}: invalid course key "${key}". Expected <webclass|moodle|site>:<id>.`
        );
      }
      if (strict) {
        const colonIdx = key.indexOf(":");
        const src = key.slice(0, colonIdx);
        const val = key.slice(colonIdx + 1);
        const lowerSrc = src.toLowerCase();
        if (!val || val.includes("/") || val.includes("\\") || val.includes("..")) {
          throw new UniversityFetchError(
            "COURSE_MAP_INVALID",
            `${prefix}: invalid course key "${key}".`
          );
        }
        if (lowerSrc === "moodle" && !/^\d+$/.test(val)) {
          throw new UniversityFetchError(
            "COURSE_MAP_INVALID",
            `${prefix}: moodle key "${key}" must have a numeric ID.`
          );
        }
      }
    }
  }
  if (Object.hasOwn(row, "names") && row.names !== undefined) {
    if (!Array.isArray(row.names)) {
      throw new UniversityFetchError("COURSE_MAP_INVALID", `${prefix}: "names" must be an array.`);
    }
    for (const name of row.names) {
      if (typeof name !== "string" || COURSE_MAP_CONTROL_CHAR_RE.test(name)) {
        throw new UniversityFetchError(
          "COURSE_MAP_INVALID",
          `${prefix}: every entry in "names" must be a string without control characters.`
        );
      }
    }
  }
  if (strict) {
    const hasCode = typeof row.canonical_code === "string" && row.canonical_code.trim().length > 0;
    const hasKeys = Array.isArray(row.keys) && row.keys.length > 0;
    const hasNames = Array.isArray(row.names) && row.names.length > 0;
    if (!hasCode && !hasKeys && !hasNames) {
      throw new UniversityFetchError(
        "COURSE_MAP_INVALID",
        `${prefix}: must specify at least one of "canonical_code", "keys", or "names".`
      );
    }
  }
  return row;
}

export function validateCourseMapCourses(courses, { strict = false, checkFolder = true } = {}) {
  if (!Array.isArray(courses)) {
    throw new UniversityFetchError("COURSE_MAP_INVALID", "Invalid courses in course folder mapping file: expected an array.");
  }
  for (let i = 0; i < courses.length; i++) {
    validateCourseMapEntry(courses[i], { strict, index: i, checkFolder });
  }
  return courses;
}

/**
 * Load course-to-folder mapping config.
 * Precedence:
 *  1. Explicit `courseMapPath` argument (used as-is)
 *  2. `UNIVERSITY_FETCH_COURSE_MAP` environment override (used as-is)
 *  3. User `~/.config/university-fetch/course-folders.json` merged over repo `config/course-folders.json` when present
 */
export function loadCourseFolderConfig(
  courseMapPath,
  { repoPath = REPO_COURSE_MAP_PATH, userPath, env = process.env, runtimeConfig } = {}
) {
  const readJson = (filePath) => {
    if (!fs.existsSync(filePath)) {
      throw new UniversityFetchError(
        "COURSE_MAP_NOT_FOUND",
        "Course folder mapping file not found."
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      throw new UniversityFetchError(
        "COURSE_MAP_INVALID",
        "Failed to parse course folder mapping file."
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new UniversityFetchError(
        "COURSE_MAP_INVALID",
        "Course folder mapping file must be a JSON object."
      );
    }
    if (
      Object.hasOwn(parsed, "base_dir") &&
      (typeof parsed.base_dir !== "string" || !parsed.base_dir.trim())
    ) {
      throw new UniversityFetchError(
        "COURSE_MAP_INVALID",
        "Invalid base_dir in course folder mapping file: must be a non-empty string."
      );
    }
    if (Object.hasOwn(parsed, "courses")) {
      // Defer per-row folder checks to resolveCourseFolder() to preserve INVALID_COURSE_FOLDER
      // semantics for runtime lookups; doctor and courses CLI pass strict: true explicitly.
      validateCourseMapCourses(parsed.courses, { strict: false, checkFolder: false });
    }
    return parsed;
  };

  let chosenPath;
  let merged;
  const overridePath = resolveCourseMapOverridePath({ courseMapPath, env });
  if (overridePath) {
    chosenPath = overridePath;
    merged = readJson(chosenPath);
  } else {
    const resolvedRepoPath = path.resolve(expandHomePath(repoPath, env));
    const defaultUserPath = path.resolve(path.join(resolveConfigDir(env), "course-folders.json"));
    const resolvedUserPath =
      userPath === undefined ? defaultUserPath : userPath ? path.resolve(expandHomePath(userPath, env)) : null;
    const isDefaultUserPath = resolvedUserPath !== null && resolvedUserPath === defaultUserPath;
    const user = resolvedUserPath && fs.existsSync(resolvedUserPath) ? readJson(resolvedUserPath) : null;
    const userHasBaseDir = Boolean(user?.base_dir);
    // A complete user map requires no access to the repository template.
    const complete = userHasBaseDir && Array.isArray(user.courses) && user.version != null;
    const repoExists = fs.existsSync(resolvedRepoPath);
    const repo = !complete && repoExists ? readJson(resolvedRepoPath) : {};
    merged = { ...repo, ...user };
    chosenPath = user ? resolvedUserPath : resolvedRepoPath;
    // Allow base_dir override via environment variable (highest) or runtime.json (only for default userPath).
    const envBaseDir = env.UNIVERSITY_FETCH_BASE_DIR;
    const runtimeBaseDir = isDefaultUserPath ? resolveRuntimeBaseDir({ env, runtimeConfig }) : null;
    if (typeof envBaseDir === "string" && envBaseDir.trim()) {
      merged = { ...merged, base_dir: envBaseDir.trim() };
    } else if (!userHasBaseDir && typeof runtimeBaseDir === "string" && runtimeBaseDir.trim()) {
      merged = { ...merged, base_dir: runtimeBaseDir.trim() };
    }
    if (!user && !repoExists && (typeof merged.base_dir !== "string" || !merged.base_dir.trim())) {
      throw new UniversityFetchError(
        "COURSE_MAP_NOT_FOUND",
        "Course folder mapping file not found."
      );
    }
  }

  if (typeof merged.base_dir !== "string" || !merged.base_dir.trim()) {
    throw new UniversityFetchError(
      "COURSE_MAP_INVALID",
      "Missing or empty base_dir in course folder mapping file."
    );
  }

  const baseDir = path.resolve(expandHomePath(merged.base_dir, env));
  const courses = Array.isArray(merged.courses) ? merged.courses : [];
  return {
    path: chosenPath,
    version: merged.version ?? 1,
    baseDir,
    courses,
  };
}

export function assertBaseDirAvailable(baseDir, env) {
  const resolved = path.resolve(expandHomePath(baseDir, env));
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    const code = err?.code || null;
    const hint =
      code === "ENOENT"
        ? "Directory does not exist (check base_dir or whether external storage is mounted)."
        : `Cannot access directory (${code || err.message}).`;
    throw new UniversityFetchError(
      "BASE_DIR_UNAVAILABLE",
      `Destination base_dir is unavailable: ${resolved}. ${hint}`,
      { base_dir: resolved, cause_code: code }
    );
  }
  if (!stat.isDirectory()) {
    throw new UniversityFetchError(
      "BASE_DIR_UNAVAILABLE",
      `Destination base_dir is not a directory: ${resolved}`,
      { base_dir: resolved }
    );
  }
  return resolved;
}

const IS_DARWIN = process.platform === "darwin";

function normalizeFsPath(p) {
  const resolved = path.resolve(expandHomePath(p));
  return IS_DARWIN ? resolved.normalize("NFC") : resolved;
}

function tryStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function sameExistingFile(stA, stB) {
  return Boolean(stA && stB && stA.dev === stB.dev && stA.ino === stB.ino);
}

function createBaseDirMatcher(baseDir) {
  const resolvedBase = path.resolve(expandHomePath(baseDir));
  const baseStat = tryStat(resolvedBase);
  const normBase = normalizeFsPath(resolvedBase);
  let realBase = null;
  try {
    const rawRealBase = fs.realpathSync(resolvedBase);
    realBase = IS_DARWIN ? rawRealBase.normalize("NFC") : rawRealBase;
  } catch {
    realBase = null;
  }

  const matchesBase = (candidatePath) => {
    const resolvedCandidate = path.resolve(expandHomePath(candidatePath));
    const candidateStat = tryStat(resolvedCandidate);
    if (baseStat && candidateStat) {
      return sameExistingFile(baseStat, candidateStat);
    }
    const normCandidate = normalizeFsPath(resolvedCandidate);
    if (normCandidate === normBase || (realBase && normCandidate === realBase)) return true;
    try {
      const rawRealCandidate = fs.realpathSync(resolvedCandidate);
      const realCandidate = IS_DARWIN ? rawRealCandidate.normalize("NFC") : rawRealCandidate;
      if (realCandidate === normBase || (realBase && realCandidate === realBase)) return true;
    } catch {
      // ignore if candidate does not exist on disk
    }
    return false;
  };

  const isUnder = (filePath) => {
    const resolvedFile = path.resolve(filePath);
    if (baseStat) {
      let current = path.dirname(resolvedFile);
      while (true) {
        const st = tryStat(current);
        if (st) {
          if (sameExistingFile(st, baseStat)) return true;
          if (normalizeFsPath(current) === normBase) return false;
        }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
    const normFile = normalizeFsPath(resolvedFile);
    const rel = path.relative(normBase, normFile);
    if (rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) return true;
    if (realBase && realBase !== normBase) {
      const realRel = path.relative(realBase, normFile);
      if (realRel !== "" && realRel !== ".." && !realRel.startsWith(".." + path.sep) && !path.isAbsolute(realRel)) return true;
    }
    return false;
  };

  return { resolvedBase, matchesBase, isUnder };
}

function isPlainJsonObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function throwInvalidPendingTransaction(detail = "Pending journal has an invalid transaction payload.") {
  throw new UniversityFetchError("LEDGER_READ_ERROR", detail, {
    reason: "invalid_transaction",
    pending_exists: true,
  });
}

function validatePendingEntriesStructure(entries) {
  if (!isPlainJsonObject(entries)) {
    throwInvalidPendingTransaction("Pending journal entries must be an object.");
  }
  for (const entry of Object.values(entries)) {
    if (!isPlainJsonObject(entry)) {
      throwInvalidPendingTransaction("Pending journal entry must be an object.");
    }
    if (entry.artifacts === null || entry.artifacts === undefined) continue;
    if (!Array.isArray(entry.artifacts)) {
      throwInvalidPendingTransaction("Pending journal entry artifacts must be an array or null.");
    }
    for (const art of entry.artifacts) {
      if (!isPlainJsonObject(art)) {
        throwInvalidPendingTransaction("Pending journal artifact must be an object.");
      }
      if (art.extracted_files === null || art.extracted_files === undefined) continue;
      if (!Array.isArray(art.extracted_files)) {
        throwInvalidPendingTransaction("Pending journal extracted_files must be an array or null.");
      }
      for (const member of art.extracted_files) {
        if (!isPlainJsonObject(member)) {
          throwInvalidPendingTransaction("Pending journal extracted_files item must be an object.");
        }
      }
    }
  }
}

function pendingJournalStat(pendingPath) {
  try {
    return fs.statSync(pendingPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw new UniversityFetchError("LEDGER_READ_ERROR", "Pending journal could not be safely read.", {
      reason: "unreadable_transaction",
      pending_exists: true,
    });
  }
}

export function validatePendingJournalStructure(manifestPath) {
  if (!manifestPath) return null;
  const pendingPath = manifestPath + ".pending";
  if (!pendingJournalStat(pendingPath)) return null;

  const txPath = path.join(pendingPath, "transaction.json");
  let tx;
  try {
    tx = JSON.parse(fs.readFileSync(txPath, "utf8"));
  } catch (err) {
    const reason =
      err?.code === "ENOENT"
        ? "missing_transaction"
        : err instanceof SyntaxError
          ? "invalid_transaction"
          : "unreadable_transaction";
    const message =
      reason === "missing_transaction"
        ? "Pending journal transaction file is missing."
        : reason === "invalid_transaction"
          ? "Pending journal has an invalid transaction payload."
          : "Pending journal could not be safely read.";
    throw new UniversityFetchError("LEDGER_READ_ERROR", message, {
      reason,
      pending_exists: true,
    });
  }
  if (!isPlainJsonObject(tx)) {
    throwInvalidPendingTransaction();
  }
  if (typeof tx.root !== "string" || !tx.root.trim()) {
    throwInvalidPendingTransaction("Pending journal is missing root.");
  }
  if (isRepoConfigPath(tx.root)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "CONFIG_PATH_PROTECTED: Refusing to replay a pending journal base_dir inside repository config/.",
      {
        reason: "config_path_protected",
        pending_exists: true,
      }
    );
  }
  if (typeof tx.dest === "string" && tx.dest.trim() && isRepoConfigPath(tx.dest)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "CONFIG_PATH_PROTECTED: Refusing to replay a pending journal destination directory inside repository config/.",
      {
        reason: "config_path_protected",
        pending_exists: true,
      }
    );
  }
  if (typeof tx.updated_at !== "string" || !tx.updated_at.trim()) {
    throwInvalidPendingTransaction("Pending journal is missing updated_at.");
  }
  if (Object.hasOwn(tx, "entries") && tx.entries !== undefined) {
    validatePendingEntriesStructure(tx.entries);
  } else {
    throwInvalidPendingTransaction("Pending journal is missing entries.");
  }
  if (!Object.hasOwn(tx, "files") || tx.files === undefined) {
    throwInvalidPendingTransaction("Pending journal is missing files.");
  }
  if (!Array.isArray(tx.files)) {
    throwInvalidPendingTransaction("Pending journal files must be an array.");
  }
  for (const spec of tx.files) {
    if (!isPlainJsonObject(spec)) {
      throwInvalidPendingTransaction("Pending journal file record must be an object.");
    }
    // src/core/ledger-commit.mjs stages files under decimal slot names ("0", "1", ...).
    if (typeof spec.src !== "string" || !/^\d+$/.test(spec.src)) {
      throwInvalidPendingTransaction(
        "Pending journal file record src must be a staged numeric filename without path separators or control characters."
      );
    }
    if (
      typeof spec.dest !== "string" ||
      !spec.dest ||
      !path.isAbsolute(spec.dest) ||
      COURSE_MAP_CONTROL_CHAR_RE.test(spec.dest)
    ) {
      throwInvalidPendingTransaction(
        "Pending journal file record dest must be an absolute path without control characters."
      );
    }
    if (isRepoConfigPath(spec.dest)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        "CONFIG_PATH_PROTECTED: Refusing to replay a pending journal file destination inside repository config/.",
        {
          reason: "config_path_protected",
          pending_exists: true,
        }
      );
    }
    if (typeof spec.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(spec.sha256)) {
      throwInvalidPendingTransaction(
        "Pending journal file record sha256 must be a 64-character hexadecimal digest."
      );
    }
  }
  const pendingEntryPaths = [];
  for (const entry of Object.values(tx.entries)) {
    if (!entry || !Array.isArray(entry.artifacts)) continue;
    for (const art of entry.artifacts) {
      for (const file of [art, ...(Array.isArray(art?.extracted_files) ? art.extracted_files : [])]) {
        for (const key of ["path", "local_path"]) {
          if (typeof file?.[key] === "string" && file[key].trim()) {
            pendingEntryPaths.push(file[key]);
          }
        }
      }
    }
  }
  for (const entryPath of pendingEntryPaths) {
    if (isRepoConfigPath(entryPath)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        "CONFIG_PATH_PROTECTED: Refusing to replay a pending journal artifact path inside repository config/.",
        {
          reason: "config_path_protected",
          pending_exists: true,
        }
      );
    }
  }
  return tx;
}

export function assertPendingJournalBaseDirMatches(manifestPath, baseDir, { configPath: _configPath } = {}) {
  if (!manifestPath) return;
  const pendingPath = manifestPath + ".pending";
  if (!pendingJournalStat(pendingPath)) return;

  const tx = validatePendingJournalStructure(manifestPath);
  const { matchesBase, isUnder } = createBaseDirMatcher(baseDir);

  if (typeof tx.root !== "string" || !tx.root.trim()) {
    throw new UniversityFetchError(
      "BASE_DIR_MISMATCH",
      "Pending journal is missing root; refusing to replay against resolved base_dir.",
      {
        reason: "base_dir_mismatch",
        pending_exists: true,
      }
    );
  }

  if (!matchesBase(tx.root)) {
    throw new UniversityFetchError(
      "BASE_DIR_MISMATCH",
      "Pending journal root does not match resolved base_dir. Refusing to replay to prevent split storage. Check ~/.config/university-fetch/course-folders.json or --course-map.",
      {
        reason: "base_dir_mismatch",
        pending_exists: true,
      }
    );
  }

  if (Array.isArray(tx.files)) {
    for (const spec of tx.files) {
      if (typeof spec?.dest !== "string" || !spec.dest.trim() || !path.isAbsolute(spec.dest) || !isUnder(spec.dest)) {
        throw new UniversityFetchError(
          "BASE_DIR_MISMATCH",
          "Pending journal file destination does not match resolved base_dir. Refusing to replay to prevent split storage.",
          {
            reason: "base_dir_mismatch",
            pending_exists: true,
          }
        );
      }
    }
  }

  for (const entry of Object.values(tx.entries)) {
    if (!entry || entry.status === "unavailable" || !Array.isArray(entry.artifacts)) continue;
    for (const art of entry.artifacts) {
      for (const file of [art, ...(Array.isArray(art?.extracted_files) ? art.extracted_files : [])]) {
        if (typeof file?.path !== "string" || !file.path.trim() || !path.isAbsolute(file.path)) continue;
        if (!isUnder(file.path)) {
          throw new UniversityFetchError(
            "BASE_DIR_MISMATCH",
            "Pending journal artifact path does not match resolved base_dir. Refusing to replay to prevent split storage.",
            {
              reason: "base_dir_mismatch",
              pending_exists: true,
            }
          );
        }
      }
    }
  }
}

export function assertLedgerBaseDirMatches(ledger, baseDir, { configPath } = {}) {
  if (ledger?.path) {
    assertPendingJournalBaseDirMatches(ledger.path, baseDir, { configPath });
  }
  if (!ledger || !ledger.entries || typeof ledger.entries !== "object") return;
  const { resolvedBase, matchesBase, isUnder } = createBaseDirMatcher(baseDir);

  if (typeof ledger.base_dir === "string" && ledger.base_dir.trim() && !matchesBase(ledger.base_dir)) {
    throw new UniversityFetchError(
      "BASE_DIR_MISMATCH",
      `Resolved base_dir (${resolvedBase}) does not match recorded manifest base_dir (${ledger.base_dir}). Refusing to proceed to prevent split storage. Check ~/.config/university-fetch/course-folders.json or --course-map.`,
      {
        resolved_base_dir: resolvedBase,
        recorded_base_dir: ledger.base_dir,
        manifest_path: ledger.path || null,
        config_path: configPath || null,
      }
    );
  }

  for (const entry of Object.values(ledger.entries)) {
    if (!entry || entry.status === "unavailable" || !Array.isArray(entry.artifacts)) continue;
    for (const art of entry.artifacts) {
      for (const file of [art, ...(Array.isArray(art?.extracted_files) ? art.extracted_files : [])]) {
        if (typeof file?.path !== "string" || !file.path.trim() || !path.isAbsolute(file.path)) continue;
        if (!isUnder(file.path)) {
          throw new UniversityFetchError(
            "BASE_DIR_MISMATCH",
            `Resolved base_dir (${resolvedBase}) does not match recorded manifest artifact path (${file.path}). Refusing to proceed to prevent split storage. Check ~/.config/university-fetch/course-folders.json or --course-map.`,
            {
              resolved_base_dir: resolvedBase,
              recorded_path: file.path,
              manifest_path: ledger.path || null,
              config_path: configPath || null,
            }
          );
        }
      }
    }
  }
}

/**
 * Resolve the destination folder for a course.
 * NEVER auto-generates a folder for unknown courses; throws UnmappedCourseError (UNMAPPED_COURSE).
 */
export function resolveCourseFolder(
  { source = "", course_code = "", course_name = "" },
  { config, courseMapPath, destRoot, env, runtimeConfig } = {}
) {
  const cfg = config || loadCourseFolderConfig(courseMapPath, { env, runtimeConfig });
  const src = String(source || "").trim().toLowerCase();
  const code = String(course_code || "").trim();
  const name = String(course_name || "").trim();

  const compositeKey = src && code ? `${src}:${code}`.toLowerCase() : "";
  const normName = normalizeCourseLabel(name);

  let matched = null;

  // 1. Exact key match (e.g. "webclass:C0101", "moodle:8202")
  if (compositeKey) {
    matched = courseMapping(src, code, cfg.courses);
  }

  // 2. Exact course_name or normalized course_name match
  if (!matched && name) {
    matched = cfg.courses.find(
      (entry) =>
        entry.folder === name ||
        (Array.isArray(entry.names) &&
          entry.names.some(
            (n) => n === name || normalizeCourseLabel(n) === normName
          ))
    );
  }

  if (!matched || !matched.folder) {
    throw new UnmappedCourseError(
      `Course is not mapped in ${cfg.path}: source="${source}", course_code="${course_code}", course_name="${course_name}". Add an explicit mapping instead of auto-generating a folder.`,
      {
        source,
        course_code,
        course_name,
        config_path: cfg.path,
      }
    );
  }

  const root = destRoot ? path.resolve(expandHomePath(destRoot, env)) : cfg.baseDir;
  const folderName = String(matched.folder).trim();
  if (!folderName || folderName.includes("\0") || folderName.includes("/") || folderName.includes("\\") || folderName === "." || folderName === "..") {
    throw new UniversityFetchError(
      "INVALID_COURSE_FOLDER",
      `Invalid folder name in course mapping: "${folderName}"`,
      { folder: folderName, config_path: cfg.path }
    );
  }

  const destDir = path.resolve(root, folderName);
  if (isRepoConfigPath(destDir)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to use a course destination inside repository config/.",
      { folder: folderName, dest_dir: destDir, config_path: cfg.path }
    );
  }

  return {
    folder_name: folderName,
    dest_dir: destDir,
    config_path: cfg.path,
  };
}

// Timetables and site allowlists are complete replacements, never merged.
export function selectConfigPathWithTier(explicit, environment, userPath, repoPath, env) {
  if (explicit?.trim()) {
    return { path: path.resolve(expandHomePath(explicit.trim(), env)), tier: "explicit" };
  }
  if (environment?.trim()) {
    return { path: path.resolve(expandHomePath(environment.trim(), env)), tier: "env" };
  }
  if (userPath && fs.existsSync(expandHomePath(userPath, env))) {
    return { path: path.resolve(expandHomePath(userPath, env)), tier: "user" };
  }
  if (repoPath && fs.existsSync(expandHomePath(repoPath, env))) {
    return { path: path.resolve(expandHomePath(repoPath, env)), tier: "repo" };
  }
  return { path: null, tier: "default" };
}

export function selectConfigPath(explicit, environment, userPath, repoPath, env) {
  return selectConfigPathWithTier(explicit, environment, userPath, repoPath, env).path;
}

export function readOptionalConfig(file, prefix, fallback, validate) {
  if (!file) return fallback;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data) || !validate(data)) {
      throw new Error("Invalid configuration structure");
    }
    return data;
  } catch (error) {
    const code = error.code === "ENOENT" ? "NOT_FOUND" : "INVALID";
    throw new UniversityFetchError(`${prefix}_${code}`, code === "NOT_FOUND"
      ? "Configuration file not found." : `Invalid or unreadable ${prefix.toLowerCase()} configuration.`);
  }
}
