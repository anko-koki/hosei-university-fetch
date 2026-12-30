import fs from "node:fs";
import path from "node:path";
import {
  assertUniqueCourseMap,
  resolveCourseMapOverridePath,
  validateCourseMapCourses,
} from "../core/config.mjs";
import {
  CREDENTIAL_BACKENDS,
  assertNoPasswordLikeKeys,
  expandHomePath,
  resolveVpnMode,
  validateRuntime,
} from "../core/runtime-config.mjs";
import { FACULTY_BY_CODE } from "../layers/syllabus-faculties.mjs";
import { UniversityFetchError } from "../core/schema.mjs";
import { resolveManifestPath } from "../core/ledger.mjs";
import { sanitizeDisplayPath } from "../core/redact.mjs";
import {
  DEFAULT_BASE_DIR_SUGGESTION,
  assertConfigDestinationNotReserved,
  assertPersistentBaseDirMatchesLedger,
  assertSafeDirectoryCreationTarget,
  assertSafeString,
  buildMcpConfigSnippet,
  canonicalizePathForCheck,
  createPromptAdapter,
  getDestinationIdentityKey,
  hashFileBytes,
  isInteractiveTty,
  isRepoConfigPath,
  normalizeDirectoryForCompare,
  normalizePersistedPath,
  readJsonIfExists,
  resolveConfigDestinationPathSet,
  resolvePersistentBaseDir,
  withFileLockSync,
  writeJsonFilesAtomicPrivate,
} from "./common.mjs";
import { loadEditableUserRuntime } from "./config-cmd.mjs";
import { runDoctor } from "./doctor.mjs";

const COMMON_FACULTY_CODES = [
  "AA", "AB", "AC", "AE", "AF", "AG", "AH", "AJ", "AK", "AM", "AN", "AP", "AQ", "AR", "AS",
];

function matchFacultyInput(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (Object.hasOwn(FACULTY_BY_CODE, value)) return value;
  const upper = value.toUpperCase();
  if (Object.hasOwn(FACULTY_BY_CODE, upper)) return upper;
  for (const [code, name] of Object.entries(FACULTY_BY_CODE)) {
    if (name === value) return code;
  }
  return undefined;
}

function validateEnum(raw, allowed, label) {
  const value = assertSafeString(String(raw), label).toLowerCase();
  if (!allowed.includes(value)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Invalid value for ${label}. Allowed: ${allowed.join(", ")}.`
    );
  }
  return value;
}

function resolveExistingPersistedBaseDir(env, runtimeData, courseMapPath) {
  return resolvePersistentBaseDir({ env, runtimeConfig: runtimeData, courseMapPath });
}

const DEFAULT_EXTERNAL_MOUNT_ROOTS = Object.freeze([
  Object.freeze({ root: "/Volumes", mountDepth: 1 }),
  Object.freeze({ root: "/mnt", mountDepth: 1 }),
  Object.freeze({ root: "/media", mountDepth: 2 }),
  Object.freeze({ root: "/run/media", mountDepth: 2 }),
]);

function defaultMountDepthForRoot(rootPath) {
  const resolved = path.resolve(rootPath);
  if (path.basename(resolved) === "media") return 2;
  return 1;
}

function normalizeExternalMountRoots(options = {}) {
  const raw =
    options.externalRoots ??
    options.externalStorageRoots ??
    options.externalMountRoots;
  if (raw === undefined || raw === null) return DEFAULT_EXTERNAL_MOUNT_ROOTS;
  const entries = Array.isArray(raw) ? raw : [raw];
  const normalized = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      normalized.push({
        root: trimmed,
        mountDepth: defaultMountDepthForRoot(trimmed),
      });
      continue;
    }
    if (entry && typeof entry === "object") {
      const rootCandidate =
        typeof entry.path === "string"
          ? entry.path
          : typeof entry.root === "string"
            ? entry.root
            : "";
      const trimmed = rootCandidate.trim();
      if (!trimmed) continue;
      const depthCandidate = Number.isInteger(entry.mountDepth)
        ? entry.mountDepth
        : Number.isInteger(entry.depth)
          ? entry.depth
          : defaultMountDepthForRoot(trimmed);
      if (depthCandidate < 1) continue;
      normalized.push({ root: trimmed, mountDepth: depthCandidate });
    }
  }
  return normalized;
}

function relativePathUnderRoot(candidatePath, rootPath) {
  const rel = path.relative(rootPath, candidatePath);
  if (rel === "") return "";
  if (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel)) {
    return rel;
  }
  if (process.platform === "darwin" || process.platform === "win32") {
    const lowerRoot = rootPath.toLowerCase();
    const lowerCandidate = candidatePath.toLowerCase();
    if (lowerCandidate === lowerRoot) return "";
    const prefix = lowerRoot.endsWith(path.sep) ? lowerRoot : lowerRoot + path.sep;
    if (lowerCandidate.startsWith(prefix)) {
      return candidatePath.slice(prefix.length);
    }
  }
  return null;
}

function matchExternalMountPoint(
  targetPath,
  rootPath,
  mountDepth,
  { requireFullDepth = false } = {}
) {
  const rel = relativePathUnderRoot(targetPath, rootPath);
  if (rel === null || rel === "") return null;
  const segments = rel.split(path.sep).filter(Boolean);
  if (segments.length === 0) return null;
  if (requireFullDepth && segments.length < mountDepth) return null;
  return {
    mountPoint: path.join(
      rootPath,
      ...segments.slice(0, Math.min(mountDepth, segments.length))
    ),
    relative: rel,
  };
}

function inspectExternalMountPoint(mountPoint, isMountedFn) {
  let mountStat;
  try {
    mountStat = fs.statSync(mountPoint);
  } catch {
    return { exists: false, isDirectory: false, mounted: false };
  }
  if (!mountStat.isDirectory()) {
    return { exists: true, isDirectory: false, mounted: false };
  }
  let mounted = false;
  if (typeof isMountedFn === "function") {
    try {
      mounted = Boolean(isMountedFn(mountPoint));
    } catch {
      mounted = false;
    }
  } else {
    try {
      const parentStat = fs.statSync(path.dirname(mountPoint));
      mounted = mountStat.dev !== parentStat.dev;
    } catch {
      mounted = false;
    }
  }
  return { exists: true, isDirectory: true, mounted };
}

const EXTERNAL_PATH_SEGMENT_SPLIT_RE = process.platform === "win32" ? /[\\/]+/ : /\/+/;
const MAX_EXTERNAL_SYMLINK_DEPTH = 40;

function collectSymlinkExpansionPaths(targetPath) {
  const rawInput = String(targetPath ?? "");
  const candidates = [];
  const traversedPaths = [];
  const addCandidate = (candidate) => {
    const resolved = path.resolve(candidate);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  const addTraversedPath = (candidate) => {
    if (typeof candidate !== "string" || !candidate) return;
    const resolved = path.resolve(candidate);
    if (!traversedPaths.includes(resolved)) traversedPaths.push(resolved);
  };
  addCandidate(rawInput);
  const root = path.isAbsolute(rawInput) ? (path.parse(rawInput).root || path.sep) : null;
  let current;
  let pending;
  if (root !== null) {
    current = root;
    pending = rawInput
      .slice(root.length)
      .split(EXTERNAL_PATH_SEGMENT_SPLIT_RE)
      .filter((seg) => seg && seg !== ".");
  } else {
    const cwd = process.cwd();
    const cwdRoot = path.parse(cwd).root || path.sep;
    current = cwdRoot;
    const cwdSegments = cwd
      .slice(cwdRoot.length)
      .split(EXTERNAL_PATH_SEGMENT_SPLIT_RE)
      .filter((seg) => seg && seg !== ".");
    const relativeSegments = rawInput
      .split(EXTERNAL_PATH_SEGMENT_SPLIT_RE)
      .filter((seg) => seg && seg !== ".");
    pending = [...cwdSegments, ...relativeSegments];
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
      addTraversedPath(missingStack.length > 0 ? path.join(current, ...missingStack) : current);
      continue;
    }
    if (missingStack.length > 0) {
      missingStack.push(seg);
      addTraversedPath(path.join(current, ...missingStack));
      continue;
    }
    const next = path.join(current, seg);
    // Record raw-component prefixes before later `..` segments or symlink expansion collapse
    // them, so intermediate external mount points (e.g. B in `../B/sub/../../C`) are checked.
    addTraversedPath(next);
    let st;
    try {
      st = fs.lstatSync(next);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        missingStack.push(seg);
        continue;
      }
      return { candidates, traversedPaths };
    }
    if (!st.isSymbolicLink()) {
      current = next;
      continue;
    }
    symlinksFollowed += 1;
    if (symlinksFollowed > MAX_EXTERNAL_SYMLINK_DEPTH) {
      return { candidates, traversedPaths };
    }
    let linkTarget;
    try {
      linkTarget = fs.readlinkSync(next);
    } catch {
      return { candidates, traversedPaths };
    }
    if (typeof linkTarget !== "string" || !linkTarget) {
      return { candidates, traversedPaths };
    }
    if (path.isAbsolute(linkTarget)) {
      const linkRoot = path.parse(linkTarget).root || path.sep;
      current = linkRoot;
      const linkSegments = linkTarget
        .slice(linkRoot.length)
        .split(EXTERNAL_PATH_SEGMENT_SPLIT_RE)
        .filter((s) => s && s !== ".");
      pending = [...linkSegments, ...pending];
    } else {
      const linkSegments = linkTarget
        .split(EXTERNAL_PATH_SEGMENT_SPLIT_RE)
        .filter((s) => s && s !== ".");
      pending = [...linkSegments, ...pending];
    }
    // Keep recording the resolved expansion target for existing canonical/lexical checks;
    // intermediate raw traversal prefixes are captured via traversedPaths above.
    addCandidate(path.resolve(current, ...pending));
  }
  return { candidates, traversedPaths };
}

function assertBaseDirExternalStorageSafety(resolvedBaseDir, options = {}) {
  const roots = normalizeExternalMountRoots(options);
  if (roots.length === 0) return;
  const lexical = path.resolve(resolvedBaseDir);
  // Canonicalize existing ancestor symlinks BEFORE checking external storage roots so
  // aliases like ~/link-to-mnt/sub cannot bypass the external-storage mount guard.
  const canonical = canonicalizePathForCheck(lexical);
  if (typeof canonical !== "string") {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Refusing to use or create base_dir through an unresolvable symbolic link path: ${lexical}.`,
      { base_dir: lexical }
    );
  }
  const isMountedFn =
    typeof options.isMountedFn === "function"
      ? options.isMountedFn
      : typeof options.isMounted === "function"
        ? options.isMounted
        : undefined;
  // Validate every distinct external mount point reachable from both the lexical path
  // and the canonical path (including intermediate symlink targets). A lexical match
  // must never short-circuit validation of the actual canonical destination mount.
  const resolutionCandidates = [];
  const addResolutionCandidate = (candidate) => {
    if (typeof candidate !== "string" || !candidate) return;
    const resolved = path.resolve(candidate);
    if (!resolutionCandidates.includes(resolved)) resolutionCandidates.push(resolved);
  };
  const traversalCandidates = [];
  const addTraversalCandidate = (candidate) => {
    if (typeof candidate !== "string" || !candidate) return;
    const resolved = path.resolve(candidate);
    if (!traversalCandidates.includes(resolved)) traversalCandidates.push(resolved);
  };
  const lexicalTraversal = collectSymlinkExpansionPaths(lexical);
  for (const candidate of lexicalTraversal.candidates) {
    addResolutionCandidate(candidate);
  }
  for (const candidate of lexicalTraversal.traversedPaths) {
    addTraversalCandidate(candidate);
  }
  addResolutionCandidate(lexical);
  addResolutionCandidate(canonical);

  for (const { root, mountDepth } of roots) {
    const lexicalRoot = path.resolve(root);
    const canonicalRootResult = canonicalizePathForCheck(lexicalRoot);
    const canonicalRoot =
      typeof canonicalRootResult === "string" ? canonicalRootResult : lexicalRoot;
    const candidateRoots = [];
    const addCandidateRoot = (candidate) => {
      const resolved = path.resolve(candidate);
      if (!candidateRoots.includes(resolved)) candidateRoots.push(resolved);
    };
    for (const candidateRoot of collectSymlinkExpansionPaths(lexicalRoot).candidates) {
      addCandidateRoot(candidateRoot);
    }
    addCandidateRoot(lexicalRoot);
    addCandidateRoot(canonicalRoot);
    const matchedMountPoints = [];
    const seenMountPointKeys = new Set();
    const collectMatchedMountPoints = (candidateList, matchOptions) => {
      for (const candidate of candidateList) {
        for (const candidateRoot of candidateRoots) {
          const matched = matchExternalMountPoint(
            candidate,
            candidateRoot,
            mountDepth,
            matchOptions
          );
          if (!matched) continue;
          const mountPoint = path.resolve(matched.mountPoint);
          const mountPointCanonical = canonicalizePathForCheck(mountPoint);
          const mountPointKey =
            typeof mountPointCanonical === "string" ? mountPointCanonical : mountPoint;
          if (seenMountPointKeys.has(mountPointKey)) continue;
          seenMountPointKeys.add(mountPointKey);
          matchedMountPoints.push({ ...matched, mountPoint });
        }
      }
    };
    collectMatchedMountPoints(resolutionCandidates);
    collectMatchedMountPoints(traversalCandidates, { requireFullDepth: true });
    for (const matched of matchedMountPoints) {
      const mountState = inspectExternalMountPoint(matched.mountPoint, isMountedFn);
      if (!mountState.exists || !mountState.isDirectory) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `Refusing to create base_dir under unmounted external storage path: ${lexical}. Ensure the drive is mounted and the mount directory exists.`,
          { base_dir: lexical, mount_point: matched.mountPoint }
        );
      }
      if (!mountState.mounted) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `Refusing to create base_dir under unmounted external storage path: ${lexical} (mount point ${matched.mountPoint} is not mounted). Ensure the drive is mounted before initializing.`,
          { base_dir: lexical, mount_point: matched.mountPoint }
        );
      }
    }
  }
}

function assertBaseDirNotExistingNonDirectory(resolvedBaseDir, { label = "base_dir" } = {}) {
  const targetPath = path.resolve(resolvedBaseDir);
  let linkStat;
  try {
    linkStat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    if (err?.code === "ENOTDIR") {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Destination ${label} is not a directory: ${targetPath} (a parent path component is not a directory).`
      );
    }
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Cannot access destination ${label}: ${targetPath} (${err?.code || err?.message || "unknown error"}).`
    );
  }
  if (linkStat.isSymbolicLink()) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Refusing to use a symbolic link (symlink) as ${label}: ${targetPath}. Destination must be a real directory, not a directory symlink.`
    );
  }
  if (!linkStat.isDirectory()) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Destination ${label} exists but is not a directory: ${targetPath}.`
    );
  }
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch (err) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Cannot access destination ${label}: ${targetPath} (${err?.code || err?.message || "unknown error"}).`
    );
  }
  if (!stat.isDirectory()) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Destination ${label} exists but is not a directory: ${targetPath}.`
    );
  }
}

function assertBaseDirTargetUsable(resolvedBaseDir, externalGuardOptions = {}) {
  assertBaseDirExternalStorageSafety(resolvedBaseDir, externalGuardOptions);
  assertBaseDirNotExistingNonDirectory(resolvedBaseDir, { label: "base_dir" });
}

function assertSafeBaseDirCreationTarget({
  rawBaseDir,
  resolvedBaseDir,
  env,
  ...externalGuardOptions
}) {
  if (isRepoConfigPath(resolvedBaseDir)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to use a base_dir inside repository config/."
    );
  }
  assertSafeDirectoryCreationTarget(expandHomePath(rawBaseDir, env), "base_dir");
  assertSafeDirectoryCreationTarget(resolvedBaseDir, "base_dir");

  // Never auto-create a placeholder directory under an unmounted external storage root
  // (e.g. /Volumes/<drive> on macOS or /mnt/<drive> on Linux), which would shadow a future mount.
  assertBaseDirExternalStorageSafety(resolvedBaseDir, externalGuardOptions);

  // Refuse creating through a dangling or existing symlink target.
  try {
    const targetStat = fs.lstatSync(path.resolve(resolvedBaseDir));
    if (targetStat.isSymbolicLink()) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        "Refusing to create base_dir through a symbolic link."
      );
    }
  } catch (err) {
    if (err?.code === "ENOENT") return;
    if (err?.code === "ENOTDIR") {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Destination base_dir is not a directory: ${path.resolve(resolvedBaseDir)}.`
      );
    }
    throw err;
  }
}

function buildOnboardingNextSteps() {
  return [
    "1. Run `university-fetch login --pretty` in a CLI terminal FIRST to establish your dedicated browser session.",
    "2. Run `university-fetch doctor --pretty` to confirm dependencies, auth, and reachability.",
    "3. Run `university-fetch courses init --pretty` (or `courses add --code <code> --folder <name>`) to map your courses.",
    "4. Configure and start the MCP server (`university-fetch-mcp`) with `UNIVERSITY_FETCH_BROWSER_TRANSPORT=pipe`.",
  ];
}

export async function runInit({
  env = process.env,
  platform = process.platform,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  isTTY,
  promptFn,
  yes = false,
  createBaseDir = false,
  facultyCode,
  baseDir,
  courseMapPath,
  backend,
  vpnMode,
  doctorFn = runDoctor,
  probeMoodle = async () => false,
  externalRoots,
  externalStorageRoots,
  externalMountRoots,
  isMountedFn,
  isMounted,
} = {}) {
  const externalGuardOptions = {
    externalRoots: externalRoots ?? externalStorageRoots ?? externalMountRoots,
    isMountedFn: isMountedFn ?? (typeof isMounted === "function" ? isMounted : undefined),
  };
  const interactive = isInteractiveTty({ stdin, stdout, isTTY });

  if (!interactive && !yes) {
    return {
      ok: false,
      interactive_required: true,
      error: {
        code: "TTY_REQUIRED",
        message: "Interactive `university-fetch init` requires a TTY. Run it in an interactive terminal or pass --yes for non-interactive setup.",
      },
      required_options: [
        "--yes",
        "--base-dir <dir> (optional, default: ~/Documents/university-materials)",
        "--create-base-dir (optional, create --base-dir when missing, including with --yes)",
        "--faculty-code <code> (optional, e.g. AK, AN, AP)",
        `--backend <${CREDENTIAL_BACKENDS.join("|")}> (optional)`,
        "--vpn-mode <external|helper|disabled> (optional, default: external)",
      ],
      next_steps: [
        "Run `university-fetch init` in an interactive terminal, OR run `university-fetch init --yes --base-dir <dir> [--create-base-dir] [--faculty-code <code>] [--backend <backend>] [--vpn-mode <mode>]`.",
        "Alternatively configure individual keys with `university-fetch config set <key> <value>`.",
        "Then run `university-fetch login --pretty` in CLI before starting the MCP server, and verify with `university-fetch doctor --pretty`.",
      ],
    };
  }

  const destinationPaths = resolveConfigDestinationPathSet({ env, courseMapPath });
  const courseMapOverridePath = resolveCourseMapOverridePath({ courseMapPath, env });
  const explicitCourseMapOverride = Boolean(courseMapOverridePath);
  const userRuntimePath = destinationPaths.active_runtime_path;
  const userCourseMapPath = destinationPaths.active_course_map_path;
  const userManifestPath = destinationPaths.manifest_path;
  const runtimeIdentities = new Set(
    destinationPaths.runtime_paths.map((candidate) => getDestinationIdentityKey(candidate))
  );
  const courseMapIdentities = new Set(
    destinationPaths.course_map_paths.map((candidate) => getDestinationIdentityKey(candidate))
  );
  const manifestIdentity = getDestinationIdentityKey(userManifestPath);
  if ([...runtimeIdentities].some((identity) => courseMapIdentities.has(identity))) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to initialize runtime configuration and course folder mapping to the same destination path."
    );
  }
  if (runtimeIdentities.has(manifestIdentity) || courseMapIdentities.has(manifestIdentity)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to initialize runtime configuration or course folder mapping to the manifest.json destination path."
    );
  }
  assertConfigDestinationNotReserved(userRuntimePath, "runtime configuration", { env });
  assertConfigDestinationNotReserved(userCourseMapPath, "course folder mapping", { env });

  for (const target of [
    { label: "runtime configuration", path: userRuntimePath },
    { label: "course folder mapping", path: userCourseMapPath },
  ]) {
    if (isRepoConfigPath(target.path)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        "Refusing to write initialization config inside repository config/."
      );
    }
    try {
      const targetStat = fs.lstatSync(target.path);
      if (targetStat.isSymbolicLink()) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `Refusing to overwrite a symlink ${target.label} path.`
        );
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  const initialRuntimeHash = hashFileBytes(userRuntimePath);
  const initialMapHash = hashFileBytes(userCourseMapPath);
  const initialMapRead = readJsonIfExists(userCourseMapPath);
  const initialMapBaseDir =
    initialMapRead.exists && initialMapRead.valid && typeof initialMapRead.data.base_dir === "string"
      ? initialMapRead.data.base_dir
      : undefined;
  const initialRuntime = loadEditableUserRuntime(userRuntimePath, { strict: false });

  // Never persist transient env.UNIVERSITY_FETCH_BASE_DIR into runtime.json/course-folders.json.
  const existingPersistedBaseDir = resolveExistingPersistedBaseDir(env, initialRuntime, courseMapPath);
  const defaultBackend =
    initialRuntime.auth?.backend || (platform === "darwin" ? "keychain" : "none");
  const defaultVpnMode = resolveVpnMode({
    env: {},
    platform,
    runtimeConfig: initialRuntime,
  });
  const defaultBaseDir = existingPersistedBaseDir || DEFAULT_BASE_DIR_SUGGESTION;
  const defaultFaculty = initialRuntime.default_faculty_code || null;
  const displayBaseDir = (rawValue, resolvedValue) => {
    try {
      return sanitizeDisplayPath(
        rawValue,
        resolvedValue ?? path.resolve(expandHomePath(rawValue, env))
      );
    } catch {
      return sanitizeDisplayPath(rawValue);
    }
  };

  let chosenFaculty = facultyCode !== undefined ? matchFacultyInput(facultyCode) : defaultFaculty;
  if (facultyCode !== undefined && chosenFaculty === undefined) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Unknown faculty code "${facultyCode}".`
    );
  }
  let chosenBaseDir = baseDir !== undefined
    ? normalizePersistedPath(assertSafeString(baseDir, "base_dir"))
    : defaultBaseDir;
  let chosenBackend = backend !== undefined
    ? validateEnum(backend, CREDENTIAL_BACKENDS, "auth.backend")
    : defaultBackend;
  let chosenVpnMode = vpnMode !== undefined
    ? validateEnum(vpnMode, ["external", "helper", "disabled"], "vpn.mode")
    : defaultVpnMode;

  let dependencySummary = null;
  let baseDirCreated = false;
  let rawBaseDirForCreation = baseDir !== undefined ? baseDir : chosenBaseDir;

  if (interactive && !yes) {
    const prompt = createPromptAdapter({ stdin, stderr, promptFn });
    try {
      // 1. Dependency summary
      stderr.write?.("\n=== university-fetch interactive setup ===\n");
      const doctorReport = await doctorFn({ env, platform, probeMoodle, courseMapPath });
      dependencySummary = doctorReport.summary;
      const depChecks = (doctorReport.checks || []).filter((c) => c.category === "dependencies");
      if (depChecks.length > 0) {
        stderr.write?.("\nDependency checks:\n");
        for (const c of depChecks) {
          stderr.write?.(`  [${c.status.toUpperCase()}] ${c.id}: ${c.message}\n`);
        }
      }

      // 2. Faculty selection
      if (facultyCode === undefined) {
        stderr.write?.("\nCommon faculty codes:\n");
        for (const code of COMMON_FACULTY_CODES) {
          if (FACULTY_BY_CODE[code]) {
            stderr.write?.(`  ${code}: ${FACULTY_BY_CODE[code]}\n`);
          }
        }
        const facultyHint = defaultFaculty ? ` [${defaultFaculty}]` : " [skip]";
        while (true) {
          const raw = (await prompt.ask(`Default faculty code or name${facultyHint}: `)).trim();
          if (!raw) {
            chosenFaculty = defaultFaculty;
            break;
          }
          if (raw.toLowerCase() === "skip" || raw.toLowerCase() === "none") {
            chosenFaculty = null;
            break;
          }
          const matched = matchFacultyInput(raw);
          if (matched !== undefined) {
            chosenFaculty = matched;
            break;
          }
          stderr.write?.("  Unknown faculty code/name. Enter a valid code (e.g. AK), exact name, or press Enter to skip.\n");
        }
      }

      // 3. Destination base_dir
      let rawChosenBaseDir = chosenBaseDir;
      if (baseDir === undefined) {
        while (true) {
          const raw = (await prompt.ask(`Destination base_dir [${displayBaseDir(defaultBaseDir)}]: `)).trim();
          const candidate = raw || defaultBaseDir;
          try {
            const safeCandidate = assertSafeString(candidate, "base_dir");
            rawChosenBaseDir = safeCandidate;
            chosenBaseDir = raw
              ? normalizePersistedPath(safeCandidate)
              : safeCandidate;
            break;
          } catch (err) {
            stderr.write?.(`  ${sanitizeDisplayPath(err.message)}\n`);
          }
        }
      } else {
        rawChosenBaseDir = assertSafeString(baseDir, "base_dir");
      }
      rawBaseDirForCreation = rawChosenBaseDir;
      const expandedBase = path.resolve(expandHomePath(chosenBaseDir, env));
      if (isRepoConfigPath(expandedBase)) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Refusing to use a base_dir inside repository config/."
        );
      }
      assertBaseDirTargetUsable(expandedBase, externalGuardOptions);
      if (!fs.existsSync(expandedBase) && !createBaseDir) {
        const createAns = (await prompt.ask(`Directory "${displayBaseDir(rawChosenBaseDir, expandedBase)}" does not exist. Create it now? [y/N]: `)).trim().toLowerCase();
        if (createAns === "y" || createAns === "yes") {
          assertSafeBaseDirCreationTarget({
            rawBaseDir: rawChosenBaseDir,
            resolvedBaseDir: expandedBase,
            env,
            ...externalGuardOptions,
          });
          fs.mkdirSync(expandedBase, { recursive: true });
          baseDirCreated = true;
        }
      }

      // 4. Auth backend
      if (backend === undefined) {
        while (true) {
          const raw = (await prompt.ask(`Auth backend (${CREDENTIAL_BACKENDS.join("|")}) [${defaultBackend}]: `)).trim();
          const candidate = raw || defaultBackend;
          try {
            chosenBackend = validateEnum(candidate, CREDENTIAL_BACKENDS, "auth.backend");
            break;
          } catch (err) {
            stderr.write?.(`  ${err.message}\n`);
          }
        }
      }

      // 5. VPN mode
      if (vpnMode === undefined) {
        while (true) {
          const raw = (await prompt.ask(`VPN mode (external|helper|disabled) [${defaultVpnMode}]: `)).trim();
          const candidate = raw || defaultVpnMode;
          try {
            chosenVpnMode = validateEnum(candidate, ["external", "helper", "disabled"], "vpn.mode");
            break;
          } catch (err) {
            stderr.write?.(`  ${err.message}\n`);
          }
        }
      }
    } finally {
      prompt.close();
    }
  }

  // Always validate any proposed persistent base_dir against BOTH manifest.json and .pending journal,
  // including pending-only journals when manifest.json does not exist yet.
  const resolvedChosenBase = path.resolve(expandHomePath(chosenBaseDir, env));
  if (isRepoConfigPath(resolvedChosenBase)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to use a base_dir inside repository config/."
    );
  }
  assertBaseDirTargetUsable(resolvedChosenBase, externalGuardOptions);
  assertPersistentBaseDirMatchesLedger(resolvedChosenBase, { env });

  if (createBaseDir && !baseDirCreated && !fs.existsSync(resolvedChosenBase)) {
    assertSafeBaseDirCreationTarget({
      rawBaseDir: rawBaseDirForCreation,
      resolvedBaseDir: resolvedChosenBase,
      env,
      ...externalGuardOptions,
    });
    fs.mkdirSync(resolvedChosenBase, { recursive: true });
    baseDirCreated = true;
  }

  const baseDirChanged =
    !existingPersistedBaseDir ||
    normalizeDirectoryForCompare(chosenBaseDir, env) !== normalizeDirectoryForCompare(existingPersistedBaseDir, env);
  const facultyChanged = facultyCode !== undefined || chosenFaculty !== defaultFaculty;
  const backendChanged = backend !== undefined || chosenBackend !== defaultBackend;
  const vpnModeChanged = vpnMode !== undefined || chosenVpnMode !== defaultVpnMode;
  const shouldWriteBaseDir = baseDir !== undefined || !initialRuntime.base_dir || chosenBaseDir !== defaultBaseDir;

  // Validate BOTH runtime.json and course-folders.json and check for concurrent conflicts
  // under locks BEFORE committing either file, preventing partial runtime.json updates.
  const commitInit = () => {
    const currentHash = hashFileBytes(userRuntimePath);
    const latestRuntime = loadEditableUserRuntime(userRuntimePath, { strict: false });
    const changedConcurrently = currentHash.hash !== initialRuntimeHash.hash;

    const assertNoFieldConflict = (label, latestVal, initialVal, chosenVal) => {
      if (changedConcurrently && latestVal !== initialVal && latestVal !== chosenVal) {
        throw new UniversityFetchError(
          "CONFIG_CONFLICT",
          `Configuration field "${label}" was modified concurrently while init was running.`
        );
      }
    };

    // Always detect concurrent runtime base_dir edits, even when accepting defaults.
    assertNoFieldConflict("base_dir", latestRuntime.base_dir, initialRuntime.base_dir, chosenBaseDir);
    if (shouldWriteBaseDir || baseDirChanged || !latestRuntime.base_dir) {
      latestRuntime.base_dir = chosenBaseDir;
    }

    if (facultyChanged) {
      assertNoFieldConflict(
        "default_faculty_code",
        latestRuntime.default_faculty_code ?? null,
        initialRuntime.default_faculty_code ?? null,
        chosenFaculty ?? null
      );
      if (chosenFaculty) {
        latestRuntime.default_faculty_code = chosenFaculty;
      } else {
        delete latestRuntime.default_faculty_code;
      }
    }

    if (backendChanged || !latestRuntime.auth?.backend) {
      assertNoFieldConflict(
        "auth.backend",
        latestRuntime.auth?.backend,
        initialRuntime.auth?.backend,
        chosenBackend
      );
      latestRuntime.auth = { ...(latestRuntime.auth || {}), backend: chosenBackend };
    }

    if (vpnModeChanged || !latestRuntime.vpn?.mode) {
      assertNoFieldConflict(
        "vpn.mode",
        latestRuntime.vpn?.mode,
        initialRuntime.vpn?.mode,
        chosenVpnMode
      );
      latestRuntime.vpn = { ...(latestRuntime.vpn || {}), mode: chosenVpnMode };
    }

    assertNoPasswordLikeKeys(latestRuntime);
    validateRuntime(latestRuntime);

    const currentMapHash = hashFileBytes(userCourseMapPath);
    const existingMap = readJsonIfExists(userCourseMapPath);
    const mapChangedConcurrently = currentMapHash.hash !== initialMapHash.hash;
    if (existingMap.exists && !existingMap.valid) {
      throw new UniversityFetchError(
        "COURSE_MAP_INVALID",
        `Existing course folder mapping at ${userCourseMapPath} is invalid or unreadable.`
      );
    }
    let updatedMapToWrite = null;
    if (existingMap.exists && existingMap.valid) {
      if (
        Object.hasOwn(existingMap.data, "base_dir") &&
        existingMap.data.base_dir !== undefined &&
        (typeof existingMap.data.base_dir !== "string" || !existingMap.data.base_dir.trim())
      ) {
        throw new UniversityFetchError(
          "COURSE_MAP_INVALID",
          `Invalid "base_dir" field in ${userCourseMapPath}: expected a non-empty string.`
        );
      }
      if (
        Object.hasOwn(existingMap.data, "courses") &&
        existingMap.data.courses !== undefined
      ) {
        validateCourseMapCourses(existingMap.data.courses, { strict: true });
        assertUniqueCourseMap(existingMap.data.courses);
      }
      const currentMapBase = existingMap.data.base_dir;
      if (
        mapChangedConcurrently &&
        currentMapBase !== initialMapBaseDir &&
        currentMapBase !== chosenBaseDir
      ) {
        throw new UniversityFetchError(
          "CONFIG_CONFLICT",
          "course-folders.json base_dir was modified concurrently while init was running."
        );
      }
      updatedMapToWrite = { ...existingMap.data, base_dir: chosenBaseDir };
    } else if (!existingMap.exists && explicitCourseMapOverride) {
      updatedMapToWrite = {
        version: 1,
        base_dir: chosenBaseDir,
        courses: [],
      };
    }

    // Recompute and validate the final effective persistent base_dir under lock.
    let finalEffectiveBaseDir;
    if (updatedMapToWrite !== null) {
      finalEffectiveBaseDir = updatedMapToWrite.base_dir;
    } else if (typeof latestRuntime.base_dir === "string" && latestRuntime.base_dir.trim()) {
      finalEffectiveBaseDir = latestRuntime.base_dir;
    } else {
      finalEffectiveBaseDir = resolvePersistentBaseDir({ env, runtimeConfig: latestRuntime, courseMapPath });
    }
    if (finalEffectiveBaseDir) {
      const resolvedFinalBase = path.resolve(expandHomePath(finalEffectiveBaseDir, env));
      if (isRepoConfigPath(resolvedFinalBase)) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Refusing to use a base_dir inside repository config/."
        );
      }
      assertBaseDirTargetUsable(resolvedFinalBase, externalGuardOptions);
      assertPersistentBaseDirMatchesLedger(resolvedFinalBase, { env });
    }

    const writes = [{ filePath: userRuntimePath, data: latestRuntime }];
    if (updatedMapToWrite !== null) {
      writes.push({ filePath: userCourseMapPath, data: updatedMapToWrite });
    }
    writeJsonFilesAtomicPrivate(writes, { env });
    const committedBackend =
      typeof latestRuntime.auth?.backend === "string" && latestRuntime.auth.backend
        ? latestRuntime.auth.backend
        : chosenBackend;
    const committedVpnMode =
      typeof latestRuntime.vpn?.mode === "string" && latestRuntime.vpn.mode
        ? latestRuntime.vpn.mode
        : chosenVpnMode;
    const committedBaseDir =
      finalEffectiveBaseDir ?? latestRuntime.base_dir ?? chosenBaseDir;
    return {
      savedFaculty: latestRuntime.default_faculty_code ?? null,
      courseMapUpdated: updatedMapToWrite !== null,
      committedBackend,
      committedVpnMode,
      committedBaseDir,
    };
  };

  const initLockPaths = [...new Set([userRuntimePath, userCourseMapPath])].sort();
  const runWithInitLocks = (index) =>
    index >= initLockPaths.length
      ? commitInit()
      : withFileLockSync(initLockPaths[index], () => runWithInitLocks(index + 1));
  const {
    savedFaculty,
    courseMapUpdated,
    committedBackend,
    committedVpnMode,
    committedBaseDir,
  } = runWithInitLocks(0);

  const mcpConfig = buildMcpConfigSnippet({ env, courseMapPath });
  const nextSteps = buildOnboardingNextSteps();

  return {
    ok: true,
    mode: interactive && !yes ? "interactive" : "non_interactive",
    config_path: sanitizeDisplayPath(env.UNIVERSITY_FETCH_RUNTIME_CONFIG, userRuntimePath),
    course_map_path: sanitizeDisplayPath(
      explicitCourseMapOverride
        ? courseMapPath?.trim() || env.UNIVERSITY_FETCH_COURSE_MAP?.trim()
        : undefined,
      userCourseMapPath
    ),
    course_map_updated: courseMapUpdated,
    base_dir_created: baseDirCreated,
    ...(dependencySummary ? { dependency_summary: dependencySummary } : {}),
    runtime: {
      base_dir: displayBaseDir(committedBaseDir),
      default_faculty_code: savedFaculty,
      auth_backend: committedBackend,
      vpn_mode: committedVpnMode,
    },
    mcp_config: mcpConfig,
    next_steps: nextSteps,
  };
}
