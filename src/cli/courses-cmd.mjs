import path from "node:path";
import {
  REPO_COURSE_MAP_PATH,
  assertUniqueCourseMap,
  codeKey,
  normalizeCourseMapKey,
  resolveCourseMapOverridePath,
  validateCourseMapCourses,
} from "../core/config.mjs";
import { expandHomePath } from "../core/runtime-config.mjs";
import { resolveManifestPath } from "../core/ledger.mjs";
import { containsCredentials, redactText } from "../core/redact.mjs";
import { formatSessionRequiredGuidance } from "../core/keychain.mjs";
import { UniversityFetchError } from "../core/schema.mjs";
import {
  DEFAULT_BASE_DIR_SUGGESTION,
  assertConfigDestinationNotReserved,
  assertPersistentBaseDirMatchesLedger,
  assertSafeString,
  createPromptAdapter,
  getDestinationIdentityKey,
  hasControlChars,
  hashFileBytes,
  isInteractiveTty,
  isRepoConfigPath,
  normalizeDirectoryForCompare,
  normalizePersistedPath,
  readJsonIfExists,
  resolveConfigDestinationPathSet,
  resolvePersistentBaseDir,
  withFileLockSync,
  writeJsonAtomicPrivate,
} from "./common.mjs";

const SAFE_COURSE_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const SAFE_UNQUALIFIED_CODE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ALLOWED_COURSES_INIT_SOURCES = Object.freeze(["webclass", "moodle", "all"]);
const ALLOWED_COURSE_OUTPUT_STRING_KEYS = Object.freeze([
  "canonical_code",
  "code",
  "folder",
  "name",
  "moodle_id",
  "webclass_code",
]);
const ALLOWED_COURSE_OUTPUT_ARRAY_KEYS = Object.freeze([
  "keys",
  "names",
  "aliases",
]);

export function validateCourseCode(raw, label = "code") {
  const code = assertSafeString(String(raw ?? ""), label);
  if (!SAFE_COURSE_CODE_RE.test(code) || code.includes("..")) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Invalid ${label} "${code}". Use letters, digits, ".", "_", "-", or ":" only (no slashes or "..").`
    );
  }
  return code;
}

function parseQualifiedCourseCode(raw) {
  const validCode = validateCourseCode(raw, "code");
  const colonIdx = validCode.indexOf(":");
  if (colonIdx === -1) {
    if (!SAFE_UNQUALIFIED_CODE_RE.test(validCode)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Invalid course code "${validCode}".`
      );
    }
    return { qualified: false, prefix: null, value: validCode, canonicalCode: validCode };
  }

  const prefix = validCode.slice(0, colonIdx).toLowerCase();
  const value = validCode.slice(colonIdx + 1);
  if (prefix !== "webclass" && prefix !== "moodle") {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Unsupported course code prefix "${prefix}:". Use "webclass:<code>" or "moodle:<id>".`
    );
  }
  if (!value || value.includes(":") || value.includes("..") || !SAFE_UNQUALIFIED_CODE_RE.test(value)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Invalid qualified course code "${validCode}". Expected "${prefix}:<id>".`
    );
  }
  if (prefix === "moodle" && !/^\d+$/.test(value)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Invalid moodle course code "${validCode}". Moodle ID must be digits only.`
    );
  }
  return {
    qualified: true,
    prefix,
    value,
    canonicalCode: `${prefix}:${value}`,
  };
}

export function validateFolderName(raw) {
  const folder = assertSafeString(String(raw ?? ""), "folder");
  if (
    folder.includes("/") ||
    folder.includes("\\") ||
    path.isAbsolute(folder) ||
    folder === "." ||
    folder === ".." ||
    hasControlChars(folder)
  ) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Invalid folder name "${folder}". Must be a single directory name without path separators or "..".`
    );
  }
  return folder;
}

export function sanitizeSuggestedFolderName(rawName, fallbackCode) {
  const cleaned = String(rawName || "")
    .normalize("NFKC")
    .replace(/[\/\\\x00-\x1f\x7f]+/g, "_")
    .replace(/^\.+$/, "")
    .trim();
  if (cleaned && cleaned !== "." && cleaned !== "..") return cleaned;
  return String(fallbackCode || "course").replace(/[\/\\]+/g, "_");
}

function normalizeFolderForConflict(folder) {
  return String(folder || "").normalize("NFKC").trim().toLowerCase();
}

function sanitizeCourseForOutput(course) {
  if (!course || typeof course !== "object" || Array.isArray(course)) return {};
  const clean = {};
  for (const key of ALLOWED_COURSE_OUTPUT_STRING_KEYS) {
    if (!Object.hasOwn(course, key) || course[key] === undefined) continue;
    if (typeof course[key] === "string" && !hasControlChars(course[key])) {
      clean[key] = course[key];
    }
  }
  for (const key of ALLOWED_COURSE_OUTPUT_ARRAY_KEYS) {
    if (!Object.hasOwn(course, key) || course[key] === undefined) continue;
    if (Array.isArray(course[key])) {
      clean[key] = course[key].filter((item) => typeof item === "string" && !hasControlChars(item));
    }
  }
  return clean;
}

function dedupeStringsByKey(values, keyFn) {
  const seen = new Set();
  const out = [];
  for (const v of values) {
    if (typeof v !== "string") continue;
    const k = keyFn(v);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

function canonicalizeStoredCourseKey(rawKey) {
  if (typeof rawKey !== "string") return rawKey;
  // Keep raw control characters intact so strict validation rejects them instead of
  // silently trimming/normalizing them away.
  if (hasControlChars(rawKey)) return rawKey;
  return normalizeCourseMapKey(rawKey);
}

function canonicalizeStoredCourseKeys(keys) {
  const seen = new Set();
  const out = [];
  for (const key of Array.isArray(keys) ? keys : []) {
    if (typeof key !== "string") {
      out.push(key);
      continue;
    }
    // Preserve raw keys with control characters untouched so strict validation rejects them
    // instead of letting codeKey()'s .trim() deduplicate/drop them silently.
    if (hasControlChars(key)) {
      out.push(key);
      continue;
    }
    const canonical = canonicalizeStoredCourseKey(key);
    const norm = codeKey(canonical);
    if (norm && seen.has(norm)) continue;
    if (norm) seen.add(norm);
    out.push(canonical);
  }
  return out;
}

function validateFinalCourseMap(mapData) {
  if (
    typeof mapData.base_dir !== "string" ||
    !mapData.base_dir.trim() ||
    hasControlChars(mapData.base_dir)
  ) {
    throw new UniversityFetchError(
      "COURSE_MAP_INVALID",
      'Invalid "base_dir" in course folder mapping: expected a non-empty string without control characters.'
    );
  }
  if (Array.isArray(mapData.courses)) {
    for (const row of mapData.courses) {
      if (row && typeof row === "object" && !Array.isArray(row) && Array.isArray(row.keys)) {
        row.keys = canonicalizeStoredCourseKeys(row.keys);
      }
    }
  }
  validateCourseMapCourses(mapData.courses, { strict: true });
  assertUniqueCourseMap(mapData.courses);
}

function resolveTargetCourseMapPath({ courseMapPath, env = process.env } = {}) {
  const destinationPaths = resolveConfigDestinationPathSet({ env, courseMapPath });
  const overridePath = resolveCourseMapOverridePath({ courseMapPath, env });
  const target = destinationPaths.active_course_map_path;
  if (isRepoConfigPath(target)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to modify repository config/course-folders.json. Use the default user path (~/.config/university-fetch/course-folders.json), UNIVERSITY_FETCH_COURSE_MAP, or pass a separate --course-map path."
    );
  }
  assertConfigDestinationNotReserved(target, "course folder mapping", { env });
  const targetIdentity = getDestinationIdentityKey(target);
  const runtimeIdentities = new Set(
    destinationPaths.runtime_paths.map((candidate) => getDestinationIdentityKey(candidate))
  );
  const manifestIdentity = getDestinationIdentityKey(destinationPaths.manifest_path);
  if (runtimeIdentities.has(targetIdentity) || targetIdentity === manifestIdentity) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to write course folder mapping to the same destination path as runtime.json or manifest.json."
    );
  }
  return {
    targetPath: target,
    explicitOverride: Boolean(overridePath),
  };
}

function assertBaseDirOutsideRepoConfig(baseDir, env) {
  if (!baseDir) return;
  const resolved = path.resolve(expandHomePath(baseDir, env));
  if (isRepoConfigPath(resolved)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to use a base_dir inside repository config/."
    );
  }
}

function assertCourseDestinationOutsideRepoConfig(baseDir, folder, env) {
  if (!baseDir || typeof folder !== "string" || !folder.trim()) return;
  const resolvedBase = path.resolve(expandHomePath(baseDir, env));
  const destination = path.resolve(resolvedBase, folder.trim());
  if (isRepoConfigPath(destination)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to use a course destination inside repository config/."
    );
  }
}

function assertCourseMapDestinationsOutsideRepoConfig(mapData, env) {
  if (!mapData || typeof mapData.base_dir !== "string") return;
  for (const row of Array.isArray(mapData.courses) ? mapData.courses : []) {
    if (row && typeof row === "object" && typeof row.folder === "string") {
      assertCourseDestinationOutsideRepoConfig(mapData.base_dir, row.folder, env);
    }
  }
}

function resolveDefaultCourseMapBaseDir(env = process.env, { courseMapPath } = {}) {
  try {
    const resolved = resolvePersistentBaseDir({
      env,
      ...(courseMapPath ? { courseMapPath } : {}),
    });
    if (resolved) return resolved;
  } catch {
    // Ignore invalid runtime config here and fall back to default suggestion.
  }
  return DEFAULT_BASE_DIR_SUGGESTION;
}

function sameBaseDirValue(a, b, env) {
  if (a === b) return true;
  try {
    return normalizeDirectoryForCompare(a, env) === normalizeDirectoryForCompare(b, env);
  } catch {
    return false;
  }
}

function readInheritedRepoCourses() {
  const repoRead = readJsonIfExists(path.resolve(REPO_COURSE_MAP_PATH));
  if (!repoRead.exists || !repoRead.valid || !Array.isArray(repoRead.data.courses)) {
    return null;
  }
  if (repoRead.data.courses.length === 0) return null;
  try {
    validateCourseMapCourses(repoRead.data.courses, { strict: true });
    assertUniqueCourseMap(repoRead.data.courses);
  } catch {
    return null;
  }
  return JSON.parse(JSON.stringify(repoRead.data.courses));
}

function buildCourseEntry({ code, folder, moodleId, webclassCode, aliases = [] }) {
  const parsed = parseQualifiedCourseCode(code);
  const validFolder = validateFolderName(folder);
  const keys = [];
  const names = [];

  if (parsed.qualified) {
    keys.push(`${parsed.prefix}:${parsed.value}`);
  }
  if (webclassCode !== undefined && webclassCode !== null && String(webclassCode).trim() !== "") {
    const wc = validateCourseCode(webclassCode, "webclass-code");
    if (wc.includes(";") || wc.includes(":")) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Invalid --webclass-code "${wc}". Provide the raw WebClass code without a prefix.`
      );
    }
    keys.push(`webclass:${wc}`);
  }
  if (moodleId !== undefined && moodleId !== null && String(moodleId).trim() !== "") {
    const md = assertSafeString(String(moodleId), "moodle-id");
    if (!/^\d+$/.test(md)) {
      throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid --moodle-id "${md}". Must be a numeric course ID.`);
    }
    keys.push(`moodle:${md}`);
  }
  if (keys.length === 0) {
    if (/^\d+$/.test(parsed.value)) {
      keys.push(`moodle:${parsed.value}`);
    } else {
      keys.push(`webclass:${parsed.value}`);
    }
  }

  for (const alias of aliases) {
    const trimmed = String(alias || "").trim();
    if (!trimmed) continue;
    if (hasControlChars(trimmed)) {
      throw new UniversityFetchError("INVALID_ARGUMENT", "Course alias must not contain control characters.");
    }
    if (!names.includes(trimmed)) names.push(trimmed);
  }

  const dedupedKeys = canonicalizeStoredCourseKeys(keys);
  return {
    canonical_code: parsed.canonicalCode,
    folder: validFolder,
    keys: dedupedKeys,
    ...(names.length > 0 ? { names } : {}),
  };
}

function findMatchingCourseIndices(existingCourses, entry) {
  const normalizedKeys = new Set((entry.keys || []).map(codeKey).filter(Boolean));
  const normalizedCanonical = codeKey(entry.canonical_code);
  const keyMatches = [];
  const codeMatches = [];
  for (let i = 0; i < existingCourses.length; i++) {
    const row = existingCourses[i];
    if (!row || typeof row !== "object") continue;
    if (Array.isArray(row.keys) && row.keys.some((k) => normalizedKeys.has(codeKey(k)))) {
      keyMatches.push(i);
    }
    if (normalizedCanonical && typeof row.canonical_code === "string" && codeKey(row.canonical_code) === normalizedCanonical) {
      codeMatches.push(i);
    }
  }
  return {
    keyMatches,
    codeMatches,
    allMatches: [...new Set([...keyMatches, ...codeMatches])],
  };
}

function upsertCourseEntry(
  existingCourses,
  entry,
  { preserveCanonical = false, replaceMoodleKey = null, replaceWebclassKey = null } = {}
) {
  const { allMatches } = findMatchingCourseIndices(existingCourses, entry);

  if (allMatches.length > 1) {
    const conflictingCodes = allMatches
      .map((i) => existingCourses[i]?.canonical_code || existingCourses[i]?.keys?.[0] || existingCourses[i]?.folder || `#${i}`)
      .join(", ");
    throw new UniversityFetchError(
      "COURSE_MAP_CONFLICT",
      `Course mapping conflict: entry "${entry.canonical_code || entry.keys?.[0] || entry.folder}" (keys: ${entry.keys.join(", ")}) matches multiple existing courses (${conflictingCodes}). Resolve the conflict explicitly before updating.`
    );
  }

  const targetIdx = allMatches.length === 1 ? allMatches[0] : -1;
  const normFolder = normalizeFolderForConflict(entry.folder);
  const folderConflictIdx = existingCourses.findIndex((row, i) => {
    if (i === targetIdx || !row || typeof row !== "object") return false;
    return typeof row.folder === "string" && normalizeFolderForConflict(row.folder) === normFolder;
  });
  if (folderConflictIdx >= 0) {
    const conflicting = existingCourses[folderConflictIdx];
    const otherId = conflicting.canonical_code || conflicting.keys?.[0] || `#${folderConflictIdx}`;
    throw new UniversityFetchError(
      "COURSE_MAP_CONFLICT",
      `Course mapping conflict: folder "${entry.folder}" is already used by course "${otherId}". Choose a different folder name.`
    );
  }

  let next;
  let resultCourse;
  let action;
  if (targetIdx >= 0) {
    const prev = existingCourses[targetIdx];
    let mergedKeyPool = [
      ...(Array.isArray(prev.keys) ? prev.keys : []),
      ...entry.keys,
    ];
    if (replaceMoodleKey) {
      const normalizedNew = codeKey(replaceMoodleKey);
      mergedKeyPool = mergedKeyPool.filter((key) => {
        const normalized = codeKey(key);
        if (!normalized.startsWith("moodle:")) return true;
        return normalized === normalizedNew;
      });
      if (!mergedKeyPool.some((key) => codeKey(key) === normalizedNew)) {
        mergedKeyPool.push(replaceMoodleKey);
      }
    }
    if (replaceWebclassKey) {
      const normalizedNew = codeKey(replaceWebclassKey);
      mergedKeyPool = mergedKeyPool.filter((key) => {
        const normalized = codeKey(key);
        if (!normalized.startsWith("webclass:")) return true;
        return normalized === normalizedNew;
      });
      if (!mergedKeyPool.some((key) => codeKey(key) === normalizedNew)) {
        mergedKeyPool.push(replaceWebclassKey);
      }
    }
    const mergedKeys = canonicalizeStoredCourseKeys(mergedKeyPool);
    const mergedNames = dedupeStringsByKey(
      [
        ...(Array.isArray(prev.names) ? prev.names : []),
        ...(Array.isArray(entry.names) ? entry.names : []),
      ],
      (s) => s.normalize("NFKC").trim()
    );
    let canonicalCode = preserveCanonical
      ? (prev.canonical_code ?? entry.canonical_code)
      : entry.canonical_code;
    if (
      replaceMoodleKey &&
      typeof canonicalCode === "string" &&
      codeKey(canonicalCode).startsWith("moodle:")
    ) {
      canonicalCode = replaceMoodleKey;
    }
    if (
      replaceWebclassKey &&
      typeof canonicalCode === "string" &&
      codeKey(canonicalCode).startsWith("webclass:")
    ) {
      canonicalCode = replaceWebclassKey;
    }
    resultCourse = {
      ...prev,
      folder: entry.folder,
      keys: mergedKeys,
      ...(canonicalCode !== undefined ? { canonical_code: canonicalCode } : {}),
      ...(mergedNames.length > 0 ? { names: mergedNames } : {}),
    };
    if (canonicalCode === undefined) {
      delete resultCourse.canonical_code;
    }
    next = [...existingCourses];
    next[targetIdx] = resultCourse;
    action = "updated";
  } else {
    resultCourse = entry;
    next = [...existingCourses, entry];
    action = "added";
  }

  assertUniqueCourseMap(next);
  return { action, course: resultCourse, courses: next };
}

function loadEditableCourseMap(
  targetPath,
  { seedInherited = false, inheritedCourses = null } = {}
) {
  const existing = readJsonIfExists(targetPath);
  if (existing.exists && !existing.valid) {
    throw new UniversityFetchError(
      "COURSE_MAP_INVALID",
      `Existing course folder mapping at ${targetPath} is invalid or unreadable.`
    );
  }
  const existingHasCourses = Boolean(
    existing.exists &&
      existing.valid &&
      Object.hasOwn(existing.data, "courses") &&
      existing.data.courses !== undefined
  );
  const data = existing.exists ? JSON.parse(JSON.stringify(existing.data)) : { version: 1 };
  if (
    Object.hasOwn(data, "base_dir") &&
    data.base_dir !== undefined &&
    (typeof data.base_dir !== "string" || !data.base_dir.trim() || hasControlChars(data.base_dir))
  ) {
    throw new UniversityFetchError(
      "COURSE_MAP_INVALID",
      `Invalid "base_dir" field in ${targetPath}: expected a non-empty string.`
    );
  }
  if (existingHasCourses) {
    if (Array.isArray(data.courses)) {
      for (const row of data.courses) {
        if (row && typeof row === "object" && !Array.isArray(row) && Array.isArray(row.keys)) {
          row.keys = canonicalizeStoredCourseKeys(row.keys);
        }
      }
    }
    validateCourseMapCourses(data.courses, { strict: true });
  } else if (
    seedInherited &&
    Array.isArray(inheritedCourses) &&
    inheritedCourses.length > 0
  ) {
    data.courses = JSON.parse(JSON.stringify(inheritedCourses));
  } else {
    data.courses = [];
  }
  if (data.version === undefined) data.version = 1;
  return data;
}

function parseAliases(rawAlias) {
  if (rawAlias === undefined || rawAlias === null) return [];
  if (Array.isArray(rawAlias)) return rawAlias.map(String);
  return String(rawAlias)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeInitSource(source) {
  const normalized = assertSafeString(String(source ?? "all"), "source").toLowerCase();
  if (!ALLOWED_COURSES_INIT_SOURCES.includes(normalized)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Invalid --source "${normalized}" for "courses init". Allowed values: ${ALLOWED_COURSES_INIT_SOURCES.join(", ")}.`
    );
  }
  return normalized;
}

function findExistingRowForDiscovered(existingCourses, src, rawCode) {
  const key = codeKey(`${src}:${rawCode}`);
  const byKey = existingCourses.findIndex(
    (row) => Array.isArray(row?.keys) && row.keys.some((k) => codeKey(k) === key)
  );
  if (byKey >= 0) return byKey;
  const normalizedCode = codeKey(rawCode);
  const normalizedSource = codeKey(src);
  return existingCourses.findIndex((row) => {
    if (
      typeof row?.canonical_code !== "string" ||
      codeKey(row.canonical_code) !== normalizedCode
    ) {
      return false;
    }
    if (Array.isArray(row.keys) && row.keys.length > 0) {
      const keySources = new Set(
        row.keys
          .map((k) => codeKey(k).split(":")[0])
          .filter((prefix) => ["webclass", "moodle", "site"].includes(prefix))
      );
      if (keySources.size > 0 && !keySources.has(normalizedSource)) return false;
    }
    return true;
  });
}

function sanitizeDiscoveredName(raw, fallback) {
  const cleaned = redactText(
    String(raw || fallback)
      .replace(/[\x00-\x1f\x7f]+/g, " ")
      .trim()
  );
  return cleaned || String(fallback).replace(/[\x00-\x1f\x7f]+/g, "_").trim();
}

function groupDiscoveredCourses(discovered, existingCourses) {
  const groups = [];
  const existingGroupMap = new Map();
  const seenKeys = new Set();
  let duplicateSkipped = 0;

  for (const c of discovered) {
    const src = codeKey(c?.source);
    const rawCode = String(c?.course_code || c?.code || "").replace(/[\x00-\x1f\x7f]+/g, "").trim();
    const rawName = sanitizeDiscoveredName(c?.course_name || c?.name, rawCode);
    if (!rawCode) {
      duplicateSkipped++;
      continue;
    }
    const dedupeKey = codeKey(`${src}:${rawCode}`);
    if (seenKeys.has(dedupeKey)) {
      duplicateSkipped++;
      continue;
    }
    seenKeys.add(dedupeKey);

    const existingIdx = findExistingRowForDiscovered(existingCourses, src, rawCode);
    if (existingIdx >= 0) {
      if (!existingGroupMap.has(existingIdx)) {
        const group = {
          existingIdx,
          existingRow: existingCourses[existingIdx],
          items: [],
        };
        existingGroupMap.set(existingIdx, group);
        groups.push(group);
      }
      existingGroupMap.get(existingIdx).items.push({ src, rawCode, rawName });
    } else {
      groups.push({
        existingIdx: -1,
        existingRow: null,
        items: [{ src, rawCode, rawName }],
      });
    }
  }

  const newGroups = groups.filter((group) => group.existingIdx < 0);
  const canonicalCounts = new Map();
  for (const group of newGroups) {
    const code = codeKey(group.items[0]?.rawCode);
    if (!code) continue;
    canonicalCounts.set(code, (canonicalCounts.get(code) || 0) + 1);
  }
  for (const group of newGroups) {
    const code = codeKey(group.items[0]?.rawCode);
    const clashesWithExisting = existingCourses.some((row) => {
      if (typeof row?.canonical_code === "string" && codeKey(row.canonical_code) === code) {
        return true;
      }
      if (!Array.isArray(row?.keys)) return false;
      return row.keys.some((rawKey) => {
        const normalizedKey = codeKey(rawKey);
        const colonIdx = normalizedKey.indexOf(":");
        if (colonIdx > 0 && ["webclass", "moodle", "site"].includes(normalizedKey.slice(0, colonIdx))) {
          return normalizedKey.slice(colonIdx + 1) === code;
        }
        return normalizedKey === code;
      });
    });
    group.sourceQualified = (canonicalCounts.get(code) || 0) > 1 || clashesWithExisting;
  }

  return { groups, duplicateSkipped };
}

function rowFingerprint(row) {
  return JSON.stringify({
    canonical_code: typeof row?.canonical_code === "string" ? codeKey(row.canonical_code) : null,
    folder: row?.folder ?? null,
    keys: [...(Array.isArray(row?.keys) ? row.keys : [])].map(codeKey).sort(),
    names: [...(Array.isArray(row?.names) ? row.names : [])].map((n) => String(n).normalize("NFKC").trim()).sort(),
  });
}

export async function runCoursesAdd({
  code,
  folder,
  moodleId,
  webclassCode,
  alias,
  baseDir,
  courseMapPath,
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  isTTY,
  promptFn,
} = {}) {
  const interactive = isInteractiveTty({ stdin, stdout, isTTY });
  let finalCode = code;
  let finalFolder = folder;

  if ((finalCode === undefined || finalFolder === undefined) && interactive) {
    const prompt = createPromptAdapter({ stdin, stderr, promptFn });
    try {
      if (finalCode === undefined) {
        finalCode = (await prompt.ask("Course code (e.g. C0101 or moodle:8202): ")).trim();
      }
      if (finalFolder === undefined) {
        finalFolder = (await prompt.ask("Local folder name: ")).trim();
      }
    } finally {
      prompt.close();
    }
  }

  if (finalCode === undefined || finalFolder === undefined) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Specify both --code <code> and --folder <name> (e.g. `university-fetch courses add --code C0101 --folder 科目名`)."
    );
  }

  const { targetPath, explicitOverride: explicitCourseMap } = resolveTargetCourseMapPath({
    courseMapPath,
    env,
  });
  const entry = buildCourseEntry({
    code: finalCode,
    folder: finalFolder,
    moodleId,
    webclassCode,
    aliases: parseAliases(alias),
  });
  const replaceMoodleKey =
    moodleId !== undefined && moodleId !== null && String(moodleId).trim() !== ""
      ? `moodle:${String(moodleId).trim()}`
      : null;
  const replaceWebclassKey =
    webclassCode !== undefined && webclassCode !== null && String(webclassCode).trim() !== ""
      ? `webclass:${String(webclassCode).trim()}`
      : null;
  const explicitBaseDir = baseDir !== undefined
    ? normalizePersistedPath(assertSafeString(String(baseDir), "base_dir"))
    : undefined;
  assertBaseDirOutsideRepoConfig(explicitBaseDir, env);
  const inheritedRepoCourses = explicitCourseMap ? null : readInheritedRepoCourses();
  const targetRead = readJsonIfExists(targetPath);
  const seedInherited = Boolean(
    inheritedRepoCourses &&
      (!targetRead.exists ||
        (targetRead.valid && !Object.hasOwn(targetRead.data, "courses")))
  );

  const outcome = withFileLockSync(targetPath, () => {
    const mapData = loadEditableCourseMap(targetPath, {
      seedInherited,
      inheritedCourses: inheritedRepoCourses,
    });
    const previousBaseDir =
      typeof mapData.base_dir === "string" && mapData.base_dir.trim()
        ? mapData.base_dir.trim()
        : null;
    let nextBaseDir = previousBaseDir;
    if (explicitBaseDir !== undefined) {
      nextBaseDir = explicitBaseDir;
    } else if (!nextBaseDir) {
      nextBaseDir = resolveDefaultCourseMapBaseDir(env, {
        courseMapPath: explicitCourseMap ? targetPath : undefined,
      });
    }
    mapData.base_dir = nextBaseDir;
    assertBaseDirOutsideRepoConfig(nextBaseDir, env);
    if (nextBaseDir) {
      assertCourseDestinationOutsideRepoConfig(nextBaseDir, entry.folder, env);
    }
    if (
      nextBaseDir &&
      !sameBaseDirValue(previousBaseDir, nextBaseDir, env)
    ) {
      assertPersistentBaseDirMatchesLedger(nextBaseDir, { env });
    }

    const { action, course, courses } = upsertCourseEntry(mapData.courses, entry, {
      replaceMoodleKey,
      replaceWebclassKey,
    });
    mapData.courses = courses;
    assertCourseMapDestinationsOutsideRepoConfig(mapData, env);
    validateFinalCourseMap(mapData);
    writeJsonAtomicPrivate(targetPath, mapData, { env });
    return {
      action,
      course: sanitizeCourseForOutput(course),
      total_courses: courses.length,
    };
  });

  return {
    ok: true,
    action: outcome.action,
    course: outcome.course,
    path: targetPath,
    total_courses: outcome.total_courses,
  };
}

export async function runCoursesInit({
  source = "all",
  baseDir,
  courseMapPath,
  profileDir,
  port,
  headed = false,
  vpnMode,
  env = process.env,
  platform = process.platform,
  runtimeConfig,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  isTTY,
  promptFn,
  listCoursesFn,
} = {}) {
  const normalizedSource = normalizeInitSource(source);
  const interactive = isInteractiveTty({ stdin, stdout, isTTY });

  if (!interactive) {
    return {
      ok: false,
      interactive_required: true,
      error: {
        code: "TTY_REQUIRED",
        message: "Interactive `university-fetch courses init` requires a TTY. Run it in an interactive terminal or add courses with `university-fetch courses add`.",
      },
      prerequisites: [
        "1. First sign in via CLI: `university-fetch login --pretty`",
        "2. Run `university-fetch courses init --pretty` in an interactive terminal (TTY).",
      ],
      next_steps: [
        "Run `university-fetch login --pretty` first if you have not signed in yet.",
        "Run `university-fetch courses init` in an interactive terminal (TTY) to select enrolled courses.",
        "Or add courses non-interactively: `university-fetch courses add --code <code> --folder <folder> [--moodle-id <id>] [--webclass-code <code>] [--alias <name>]`.",
      ],
    };
  }

  if (typeof listCoursesFn !== "function") {
    throw new UniversityFetchError("INTERNAL_ERROR", "listCoursesFn dependency is required.");
  }

  let listed;
  try {
    listed = await listCoursesFn({
      source: normalizedSource,
      profileDir,
      port,
      headed,
      vpnMode,
      env,
      runtimeConfig,
    });
  } catch (err) {
    if (err?.code === "SESSION_REQUIRED") {
      const guidance = formatSessionRequiredGuidance(err.details?.source || normalizedSource || "webclass", {
        env,
        platform,
        runtimeConfig,
      });
      return {
        ok: false,
        error: {
          code: "SESSION_REQUIRED",
          message: guidance,
        },
        next_steps: [
          "Run `university-fetch login --pretty` in your CLI terminal first.",
          "Then re-run `university-fetch courses init --pretty`.",
        ],
      };
    }
    throw err;
  }

  const discoveryWarnings = Array.isArray(listed?.warnings) ? listed.warnings : [];
  const hadPartialDiscovery = Boolean(
    listed?.partial || listed?.ok === false || discoveryWarnings.length > 0
  );
  const discovered = Array.isArray(listed?.courses) ? listed.courses : [];

  const { targetPath, explicitOverride: explicitCourseMap } = resolveTargetCourseMapPath({
    courseMapPath,
    env,
  });
  const initialHash = hashFileBytes(targetPath);
  const explicitBaseDir = baseDir !== undefined
    ? normalizePersistedPath(assertSafeString(String(baseDir), "base_dir"))
    : undefined;
  assertBaseDirOutsideRepoConfig(explicitBaseDir, env);
  const inheritedRepoCourses = explicitCourseMap ? null : readInheritedRepoCourses();
  const targetRead = readJsonIfExists(targetPath);
  const seedInherited = Boolean(
    inheritedRepoCourses &&
      (!targetRead.exists ||
        (targetRead.valid && !Object.hasOwn(targetRead.data, "courses")))
  );
  const initialMap = loadEditableCourseMap(targetPath, {
    seedInherited,
    inheritedCourses: inheritedRepoCourses,
  });

  const { groups, duplicateSkipped } = groupDiscoveredCourses(discovered, initialMap.courses);

  if (groups.length === 0 && hadPartialDiscovery) {
    const remediation = [];
    if (normalizedSource === "webclass" || normalizedSource === "all") {
      remediation.push("Verify your WebClass/Hoppii session with `university-fetch login --source webclass --pretty`.");
    }
    if (normalizedSource === "moodle" || normalizedSource === "all") {
      remediation.push("Verify CIS Moodle reachability/VPN and session with `university-fetch doctor --pretty` and `university-fetch login --source moodle --pretty`.");
    }
    remediation.push("Or add courses manually with `university-fetch courses add --code <code> --folder <folder>`.");
    return {
      ok: false,
      partial: true,
      error: {
        code: "COURSE_DISCOVERY_PARTIAL",
        message: `Course discovery for source "${normalizedSource}" encountered partial failures and returned zero usable courses. Existing course map was not modified.`,
      },
      warnings: discoveryWarnings,
      next_steps: remediation,
    };
  }

  const pendingChanges = [];
  let added = 0;
  let updated = 0;
  let skipped = duplicateSkipped;

  const prompt = createPromptAdapter({ stdin, stderr, promptFn });
  try {
    stderr.write?.(`\nFound ${discovered.length} course(s) from source "${normalizedSource}".\n`);
    for (const group of groups) {
      const existingRow = group.existingRow;
      const primaryItem = group.items[0];
      const labelParts = group.items.map(
        (it) => `[${redactText(it.src || "course")}] ${redactText(it.rawCode)} "${redactText(it.rawName)}"`
      );
      const includeAns = (
        await prompt.ask(`Include ${labelParts.join(" + ")}? [Y/n]: `)
      ).trim().toLowerCase();
      if (includeAns === "n" || includeAns === "no") {
        skipped += group.items.length;
        continue;
      }

      const defaultFolder = existingRow?.folder
        ? existingRow.folder
        : sanitizeSuggestedFolderName(
            redactText(primaryItem.rawName),
            redactText(primaryItem.rawCode)
          );
      let chosenFolder = defaultFolder;
      while (true) {
        const displayDefaultFolder = redactText(defaultFolder);
        const folderAns = (await prompt.ask(`  Folder name [${displayDefaultFolder}]: `)).trim();
        let candidate;
        try {
          candidate = validateFolderName(folderAns || defaultFolder);
        } catch (err) {
          stderr.write?.(`  ${err.message}\n`);
          continue;
        }
        if (existingRow?.folder && candidate !== existingRow.folder) {
          const confirm = (
            await prompt.ask(
              `  Change folder from "${redactText(existingRow.folder)}" to "${redactText(candidate)}"? [y/N]: `
            )
          ).trim().toLowerCase();
          if (confirm !== "y" && confirm !== "yes") {
            chosenFolder = existingRow.folder;
            break;
          }
        }
        chosenFolder = candidate;
        break;
      }

      const extraKeys = [];
      const extraNames = [];
      for (const it of group.items) {
        if (it.src === "moodle") extraKeys.push(`moodle:${it.rawCode}`);
        else if (it.src === "webclass") extraKeys.push(`webclass:${it.rawCode}`);
        const safeRawName = redactText(String(it.rawName ?? ""));
        if (
          safeRawName &&
          safeRawName !== chosenFolder &&
          !containsCredentials(safeRawName) &&
          !extraNames.includes(safeRawName)
        ) {
          extraNames.push(safeRawName);
        }
      }

      const hasExistingCanonical =
        typeof existingRow?.canonical_code === "string" && existingRow.canonical_code.trim().length > 0;
      const entry = {
        ...(hasExistingCanonical
          ? { canonical_code: existingRow.canonical_code }
          : !existingRow
            ? { canonical_code: primaryItem.rawCode }
            : {}),
        folder: chosenFolder,
        keys: canonicalizeStoredCourseKeys([
          ...(Array.isArray(existingRow?.keys) ? existingRow.keys : []),
          ...extraKeys,
        ]),
        ...(extraNames.length > 0 ? { names: extraNames } : {}),
      };

      // Validate the primary entry shape strictly via buildCourseEntry when adding new
      if (!existingRow) {
        const primarySource = codeKey(primaryItem.src);
        const canQualifySource = ["webclass", "moodle"].includes(primarySource);
        const qualifiedCode =
          group.sourceQualified && canQualifySource
            ? `${primarySource}:${primaryItem.rawCode}`
            : primaryItem.rawCode;
        const built = buildCourseEntry({
          code: qualifiedCode,
          folder: chosenFolder,
          moodleId: primaryItem.src === "moodle" ? primaryItem.rawCode : undefined,
          webclassCode: primaryItem.src === "webclass" ? primaryItem.rawCode : undefined,
          aliases: extraNames,
        });
        if (group.sourceQualified && canQualifySource) {
          built.canonical_code = `${primarySource}:${primaryItem.rawCode}`;
        }
        pendingChanges.push({
          entry: {
            ...built,
            keys: canonicalizeStoredCourseKeys([...built.keys, ...extraKeys]),
          },
          preserveCanonical: false,
          snapshotFingerprint: null,
          snapshotEntry: null,
        });
      } else {
        pendingChanges.push({
          entry,
          preserveCanonical: true,
          snapshotFingerprint: rowFingerprint(existingRow),
          snapshotEntry: existingRow,
        });
      }
    }
  } finally {
    prompt.close();
  }

  const finalTotal = withFileLockSync(targetPath, () => {
    const currentHash = hashFileBytes(targetPath);
    const mapData = loadEditableCourseMap(targetPath, {
      seedInherited,
      inheritedCourses: inheritedRepoCourses,
    });
    const changedConcurrently = currentHash.hash !== initialHash.hash;

    if (
      changedConcurrently &&
      mapData.base_dir !== initialMap.base_dir &&
      (explicitBaseDir === undefined || mapData.base_dir !== explicitBaseDir)
    ) {
      throw new UniversityFetchError(
        "CONFIG_CONFLICT",
        "course-folders.json base_dir was modified concurrently while courses init was running. Re-run courses init to review the latest mapping."
      );
    }

    const previousBaseDir =
      typeof mapData.base_dir === "string" && mapData.base_dir.trim()
        ? mapData.base_dir.trim()
        : null;
    let nextBaseDir = previousBaseDir;
    if (explicitBaseDir !== undefined) {
      nextBaseDir = explicitBaseDir;
    } else if (!nextBaseDir) {
      nextBaseDir = resolveDefaultCourseMapBaseDir(env, {
        courseMapPath: explicitCourseMap ? targetPath : undefined,
      });
    }
    mapData.base_dir = nextBaseDir;
    assertBaseDirOutsideRepoConfig(nextBaseDir, env);
    if (nextBaseDir) {
      for (const change of pendingChanges) {
        if (typeof change.entry?.folder === "string") {
          assertCourseDestinationOutsideRepoConfig(nextBaseDir, change.entry.folder, env);
        }
      }
    }
    if (
      nextBaseDir &&
      !sameBaseDirValue(previousBaseDir, nextBaseDir, env)
    ) {
      assertPersistentBaseDirMatchesLedger(nextBaseDir, { env });
    }

    for (const change of pendingChanges) {
      if (changedConcurrently) {
        if (change.snapshotFingerprint === null) {
          const { allMatches } = findMatchingCourseIndices(mapData.courses, change.entry);
          if (allMatches.length > 0) {
            throw new UniversityFetchError(
              "CONFIG_CONFLICT",
              `Course "${change.entry.canonical_code}" was added concurrently while courses init was running. Re-run courses init to review the latest mapping.`
            );
          }
        } else {
          const { allMatches } = findMatchingCourseIndices(mapData.courses, change.snapshotEntry);
          if (allMatches.length !== 1) {
            throw new UniversityFetchError(
              "CONFIG_CONFLICT",
              `Course "${change.snapshotEntry.canonical_code || change.entry.canonical_code}" was removed, renamed, or duplicated concurrently while courses init was running. Re-run courses init to review the latest mapping.`
            );
          }
          const latestRow = mapData.courses[allMatches[0]];
          if (rowFingerprint(latestRow) !== change.snapshotFingerprint) {
            throw new UniversityFetchError(
              "CONFIG_CONFLICT",
              `Course "${change.snapshotEntry.canonical_code || change.entry.canonical_code}" was modified concurrently while courses init was running. Re-run courses init to review the latest mapping.`
            );
          }
        }
      }
      const res = upsertCourseEntry(mapData.courses, change.entry, {
        preserveCanonical: change.preserveCanonical,
      });
      mapData.courses = res.courses;
      if (res.action === "added") added++;
      else updated++;
    }

    assertCourseMapDestinationsOutsideRepoConfig(mapData, env);
    validateFinalCourseMap(mapData);
    writeJsonAtomicPrivate(targetPath, mapData, { env });
    return mapData.courses.length;
  });

  return {
    ok: true,
    ...(hadPartialDiscovery ? { partial: true } : {}),
    path: targetPath,
    added,
    updated,
    skipped,
    total_courses: finalTotal,
    warnings: discoveryWarnings,
  };
}
