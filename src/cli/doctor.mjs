import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  assertLedgerBaseDirMatches,
  assertUniqueCourseMap,
  loadCourseFolderConfig,
  validateCourseMapCourses,
  validatePendingJournalStructure,
} from "../core/config.mjs";
import {
  assertNoChildProcessDebug,
  assertNoUnsafePlaywrightDebug,
  getAuthStatus,
} from "../core/keychain.mjs";
import { loadLedger } from "../core/ledger.mjs";
import {
  assertNoPasswordLikeKeys,
  expandHomePath,
  findPasswordLikeKey,
  loadRuntimeConfig,
  resolveBrowserConfig,
  resolveCredentialBackend,
  resolveDefaultFacultyCode,
  resolveOciPythonBin,
  resolveVpnMode,
  resolveVpnSocketPath,
} from "../core/runtime-config.mjs";
import { createVpnHelperClient, probeMoodleHost } from "../core/vpn.mjs";
import { FACULTY_BY_CODE } from "../layers/syllabus-faculties.mjs";
import { readTimetableConfigSync, resolveTimetablePath } from "../layers/syllabus.mjs";
import { redactText, sanitizeDisplayPath } from "../core/redact.mjs";
import {
  buildMinimalSubprocessEnv,
  isRepoConfigPath,
  pythonInstallHint,
  qpdfInstallHint,
  readJsonIfExists,
  resolveAllPaths,
  shellSingleQuote,
} from "./common.mjs";
import { resolveEffectiveBaseDirInfo } from "./config-cmd.mjs";

const CHECK_TIMEOUT_MS = 5000;
const KILL_SIGNAL = process.platform === "win32" ? "SIGTERM" : "SIGKILL";

function sanitizeDoctorDetails(value) {
  if (typeof value === "string") return redactText(sanitizeDisplayPath(value));
  if (Array.isArray(value)) return value.map(sanitizeDoctorDetails);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, sanitizeDoctorDetails(field)])
    );
  }
  return value;
}

function makeCheck({ id, category, status, message, details, next_steps = [] }) {
  const entry = {
    id,
    category,
    status,
    message: redactText(sanitizeDisplayPath(String(message))),
    next_steps: next_steps.map((s) => redactText(sanitizeDisplayPath(String(s)))),
  };
  if (details !== undefined && details !== null) {
    entry.details = sanitizeDoctorDetails(details);
  }
  return entry;
}

function isExecutableFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function probeCommandAvailable(spawnFn, command, env) {
  try {
    const res = spawnFn(command, ["-v"], {
      env,
      shell: false,
      encoding: "utf8",
      timeout: CHECK_TIMEOUT_MS,
      killSignal: KILL_SIGNAL,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!res) return false;
    if (res.error) return res.error.code !== "ENOENT";
    return res.status !== null && res.status !== undefined;
  } catch {
    return false;
  }
}

function browserOwnershipToolInstallHint(platform, binary) {
  if (platform === "darwin") {
    return `Ensure ${binary} is available in PATH (macOS provides /usr/sbin/lsof and /bin/ps; reinstall Xcode Command Line Tools if missing).`;
  }
  if (platform === "linux") {
    return "Install lsof and procps (ps): sudo apt-get install -y lsof procps (or: sudo dnf install lsof procps-ng / sudo pacman -S lsof procps-ng).";
  }
  return "Install lsof and procps (ps) using your OS package manager and ensure they are available on PATH.";
}

async function resolveDefaultChromiumPath() {
  try {
    const { chromium } = await import("playwright");
    return chromium.executablePath() || "";
  } catch {
    return "";
  }
}

function sanitizeAuthStatusForDoctor(statusObj) {
  const clean = {};
  for (const src of ["webclass", "moodle"]) {
    const row = statusObj?.[src];
    if (!row || typeof row !== "object") continue;
    clean[src] = {
      configured: Boolean(row.configured),
      username: typeof row.username === "string" ? redactText(row.username) : null,
      backend: typeof row.backend === "string" ? row.backend : null,
      ...(row.mode ? { mode: row.mode } : {}),
      ...(typeof row.available === "boolean" ? { available: row.available } : {}),
      ...(row.reason ? { reason: String(row.reason) } : {}),
      ...(row.ambiguous ? { ambiguous: true } : {}),
      ...(row.invalid ? { invalid: true } : {}),
      ...(typeof row.secret_configured === "boolean" ? { secret_configured: row.secret_configured } : {}),
      ...(typeof row.command_configured === "boolean" ? { command_configured: row.command_configured } : {}),
      ...(row.placeholder ? { placeholder: true } : {}),
    };
  }
  return clean;
}

export async function runDoctor({
  env = process.env,
  platform = process.platform,
  nodeVersion = process.versions.node,
  runtimeConfig: injectedRuntimeConfig,
  spawn = spawnSync,
  probeMoodle = probeMoodleHost,
  checkHelper,
  chromiumPath: injectedChromiumPath,
  courseMapPath,
  timetablePath,
  manifestPath,
  profileDir,
  port,
  vpnMode: explicitVpnMode,
  backend: explicitBackend,
  commandExists,
  getAuthStatusFn = getAuthStatus,
} = {}) {
  const checks = [];
  let skipSubprocesses = false;

  // 1. Environment / Debug safety
  const debugIssues = [];
  try {
    assertNoChildProcessDebug(env);
  } catch {
    debugIssues.push("NODE_DEBUG enables child_process logging");
  }
  try {
    assertNoUnsafePlaywrightDebug(env);
  } catch {
    debugIssues.push("DEBUG enables Playwright logging");
  }
  if (debugIssues.length > 0) {
    skipSubprocesses = true;
    checks.push(makeCheck({
      id: "env.debug_safety",
      category: "environment",
      status: "error",
      message: `Unsafe debug environment detected (${debugIssues.join("; ")}). Subprocess probes skipped to prevent leaking secrets.`,
      details: { issues: debugIssues },
      next_steps: [
        "Unset NODE_DEBUG and DEBUG in your shell environment and re-run `university-fetch doctor`.",
      ],
    }));
  } else {
    checks.push(makeCheck({
      id: "env.debug_safety",
      category: "environment",
      status: "ok",
      message: "No unsafe NODE_DEBUG or Playwright DEBUG settings detected.",
    }));
  }

  // 2. Runtime dependencies
  const nodeVersionParts = String(nodeVersion || "").split(".");
  const nodeMajor = Number(nodeVersionParts[0]);
  const nodeMinor = Number(nodeVersionParts[1]);
  const nodeVersionSatisfies =
    Number.isInteger(nodeMajor) &&
    Number.isInteger(nodeMinor) &&
    (nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 1));
  if (nodeVersionSatisfies) {
    checks.push(makeCheck({
      id: "deps.node",
      category: "dependencies",
      status: "ok",
      message: `Node.js v${nodeVersion} satisfies >= 22.1.0.`,
      details: { version: String(nodeVersion) },
    }));
  } else {
    checks.push(makeCheck({
      id: "deps.node",
      category: "dependencies",
      status: "error",
      message: `Node.js >= 22.1.0 is required (found v${nodeVersion || "unknown"}).`,
      details: { version: String(nodeVersion || "unknown") },
      next_steps: [
        "Install Node.js >= 22.1.0 (latest 22 LTS or newer) and re-run `university-fetch doctor`.",
      ],
    }));
  }

  // Chromium
  const resolvedChromiumPath =
    injectedChromiumPath !== undefined
      ? injectedChromiumPath
      : await resolveDefaultChromiumPath();
  if (resolvedChromiumPath && isExecutableFile(resolvedChromiumPath)) {
    checks.push(makeCheck({
      id: "deps.chromium",
      category: "dependencies",
      status: "ok",
      message: "Playwright Chromium executable is installed and executable.",
      details: { path: resolvedChromiumPath },
    }));
  } else {
    checks.push(makeCheck({
      id: "deps.chromium",
      category: "dependencies",
      status: "warn",
      message:
        "Playwright Chromium executable was not found or is not executable. Auth-free commands (search-opac, search-syllabus, list-faculty-news, search-materials, site) work without Chromium; authenticated LMS browser operations (login, WebClass, Moodle, Hoppii) require Playwright Chromium.",
      details: { path: resolvedChromiumPath || null },
      next_steps: [
        "Run `npx playwright install chromium` in the university-fetch project directory (or re-run `./scripts/install.sh` without `--skip-browser`).",
        "If you only use auth-free commands, you can skip Chromium with `./scripts/install.sh --skip-browser`.",
      ],
    }));
  }

  const subEnv = buildMinimalSubprocessEnv(env);

  // qpdf
  if (skipSubprocesses) {
    checks.push(makeCheck({
      id: "deps.qpdf",
      category: "dependencies",
      status: "skipped",
      message: "Skipped qpdf probe because unsafe debug environment is set.",
    }));
  } else {
    const qpdfRes = spawn("qpdf", ["--version"], {
      env: subEnv,
      shell: false,
      encoding: "utf8",
      timeout: CHECK_TIMEOUT_MS,
      killSignal: KILL_SIGNAL,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const qpdfOut = String(qpdfRes?.stdout || "");
    const qpdfMatch = qpdfOut.match(/^qpdf version ([0-9]+(?:\.[0-9]+)+)(?:\s|$)/im);
    if (qpdfRes && qpdfRes.status === 0 && !qpdfRes.error && qpdfMatch) {
      checks.push(makeCheck({
        id: "deps.qpdf",
        category: "dependencies",
        status: "ok",
        message: `qpdf is available (version ${qpdfMatch[1]}).`,
        details: { version: qpdfMatch[1] },
      }));
    } else {
      checks.push(makeCheck({
        id: "deps.qpdf",
        category: "dependencies",
        status: "error",
        message: "qpdf binary is missing, invalid, or failed to execute (required for PDF verification).",
        next_steps: [
          `Install qpdf: ${qpdfInstallHint(platform)}`,
        ],
      }));
    }
  }

  // lsof / ps (required to verify dedicated browser ownership on POSIX)
  if (platform !== "win32") {
    const existsFn =
      typeof commandExists === "function"
        ? commandExists
        : (command) => probeCommandAvailable(spawn, command, subEnv);
    for (const binary of ["lsof", "ps"]) {
      const checkId = `dep.${binary}`;
      if (skipSubprocesses) {
        checks.push(makeCheck({
          id: checkId,
          category: "dependencies",
          status: "skipped",
          message: `Skipped ${binary} probe because unsafe debug environment is set.`,
        }));
        continue;
      }
      let available = false;
      try {
        available = Boolean(await existsFn(binary));
      } catch {
        available = false;
      }
      if (available) {
        checks.push(makeCheck({
          id: checkId,
          category: "dependencies",
          status: "ok",
          message: `${binary} is available (required to verify dedicated browser ownership).`,
          details: { binary },
        }));
      } else {
        checks.push(makeCheck({
          id: checkId,
          category: "dependencies",
          status: "warn",
          message: `${binary} binary is missing from PATH (required to verify dedicated browser ownership; dedicated browser launch will fail with "Cannot verify dedicated browser ownership").`,
          details: { binary, missing: true },
          next_steps: [
            browserOwnershipToolInstallHint(platform, binary),
          ],
        }));
      }
    }
  }

  // Load runtime config safely before python3 / auth / vpn checks
  let runtimeConfig = {};
  let runtimeLoadError = null;
  let userRuntimeExists = false;
  let userRuntimeValid = false;
  const preliminaryPaths = resolveAllPaths({
    env,
    runtimeConfig: injectedRuntimeConfig ?? {},
    manifestPath,
    courseMapPath,
    timetablePath,
    profileDir,
  });

  let rawRuntimeData = null;
  if (injectedRuntimeConfig !== undefined) {
    runtimeConfig = injectedRuntimeConfig || {};
    rawRuntimeData = injectedRuntimeConfig || null;
    userRuntimeExists = true;
    userRuntimeValid = true;
  } else {
    const userRead = readJsonIfExists(preliminaryPaths.runtime_config.user);
    userRuntimeExists = userRead.exists;
    userRuntimeValid = userRead.valid;
    if (userRead.exists && userRead.valid) rawRuntimeData = userRead.data;
    try {
      const loaded = loadRuntimeConfig({ env });
      runtimeConfig = loaded.data || {};
      if (rawRuntimeData === null && loaded.exists) {
        rawRuntimeData = loaded.data || null;
      }
    } catch (err) {
      runtimeLoadError = err;
      runtimeConfig = {};
    }
  }
  let runtimeProhibitedKey = null;
  if (rawRuntimeData && typeof rawRuntimeData === "object") {
    try {
      assertNoPasswordLikeKeys(rawRuntimeData);
    } catch {
      runtimeProhibitedKey = findPasswordLikeKey(rawRuntimeData) || "sensitive credential key";
    }
  }

  // python3 (probed only when the effective auth backend is oci_vault)
  const pythonOciVaultSteps = [
    `Install Python 3.8+: ${pythonInstallHint(platform)}`,
    "Or configure a Python 3.8+ binary with `university-fetch config set python_bin <path>` (or UNIVERSITY_FETCH_PYTHON).",
    "For oci_vault, configure an OCI-specific Python with `university-fetch config set auth.oci_python <path>` (or UNIVERSITY_FETCH_OCI_PYTHON); it takes precedence over python_bin.",
  ];
  let effectiveAuthBackend = null;
  try {
    effectiveAuthBackend = resolveCredentialBackend({
      backend: explicitBackend,
      platform,
      env,
      runtimeConfig,
    });
  } catch {
    const rawBackend =
      explicitBackend ??
      env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND ??
      runtimeConfig?.auth?.backend ??
      rawRuntimeData?.auth?.backend ??
      rawRuntimeData?.credential_backend;
    effectiveAuthBackend =
      typeof rawBackend === "string" ? rawBackend.trim().toLowerCase() : null;
  }
  if (effectiveAuthBackend !== "oci_vault") {
    checks.push(makeCheck({
      id: "deps.python3",
      category: "dependencies",
      status: "ok",
      message:
        "Python 3.8+ is not required for the configured auth backend (all standard CLI/MCP commands including fetch-items and get-course-updates work without Python; Python 3.8+ is only needed for the optional oci_vault auth backend).",
      details: { skipped: true, optional_only_for: "oci_vault", backend: effectiveAuthBackend },
    }));
  } else if (skipSubprocesses) {
    checks.push(makeCheck({
      id: "deps.python3",
      category: "dependencies",
      status: "skipped",
      message: "Skipped python3 probe because unsafe debug environment is set.",
    }));
  } else {
    let pythonBin = null;
    let pythonResolveError = null;
    try {
      pythonBin = resolveOciPythonBin({ env, runtimeConfig });
    } catch (err) {
      pythonResolveError = err;
    }
    if (pythonResolveError) {
      const errorCode = pythonResolveError.code || "RUNTIME_CONFIG_INVALID";
      checks.push(makeCheck({
        id: "deps.python3",
        category: "dependencies",
        status: "warn",
        message: `Python 3.8+ is required for the oci_vault auth backend, but the configured OCI Python path is invalid (${errorCode}). Standard CLI/MCP commands (including fetch-items and get-course-updates) work without Python.`,
        details: { binary: null, available: false, required_for: "oci_vault", error_code: errorCode },
        next_steps: pythonOciVaultSteps,
      }));
    } else {
      const pyRes = spawn(
        pythonBin,
        ["-c", "import sys; print(f'UF_PY_OK {sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}')"],
        {
          env: subEnv,
          shell: false,
          encoding: "utf8",
          timeout: CHECK_TIMEOUT_MS,
          killSignal: KILL_SIGNAL,
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      const pyOut = String(pyRes?.stdout || "").trim();
      const pyMatch = pyOut.match(/^UF_PY_OK (3\.(\d+)\.\d+)$/);
      const pyMinor = pyMatch ? Number(pyMatch[2]) : -1;
      if (pyRes && pyRes.status === 0 && !pyRes.error && pyMatch && pyMinor >= 8) {
        checks.push(makeCheck({
          id: "deps.python3",
          category: "dependencies",
          status: "ok",
          message: `Python is available (Python ${pyMatch[1]}; optional, only needed for the oci_vault auth backend).`,
          details: { binary: pythonBin, version: pyMatch[1], optional_only_for: "oci_vault" },
        }));
      } else if (pyRes && pyRes.status === 0 && !pyRes.error && pyMatch) {
        checks.push(makeCheck({
          id: "deps.python3",
          category: "dependencies",
          status: "warn",
          message: `Python 3.8+ is required for the oci_vault auth backend (found Python ${pyMatch[1]} at "${pythonBin}"). Standard CLI/MCP commands (including fetch-items and get-course-updates) work without Python.`,
          details: { binary: pythonBin, available: false, required_for: "oci_vault", version: pyMatch[1] },
          next_steps: pythonOciVaultSteps,
        }));
      } else {
        checks.push(makeCheck({
          id: "deps.python3",
          category: "dependencies",
          status: "warn",
          message: `Python 3.8+ is required for the oci_vault auth backend, but it was not found or failed verification at "${pythonBin}". Standard CLI/MCP commands (including fetch-items and get-course-updates) work without Python.`,
          details: { binary: pythonBin, available: false, required_for: "oci_vault" },
          next_steps: pythonOciVaultSteps,
        }));
      }
    }
  }

  const paths = resolveAllPaths({
    env,
    runtimeConfig,
    manifestPath,
    courseMapPath,
    timetablePath,
    profileDir,
  });

  const activeOverrideFlags = ({ include = [] } = {}) => {
    const parts = [];
    const mapping = {
      courseMapPath: ["--course-map", courseMapPath],
      timetablePath: ["--timetable", timetablePath],
      profileDir: ["--profile-dir", profileDir],
      port: ["--browser-port", port !== undefined ? String(port) : undefined],
      backend: ["--backend", explicitBackend],
      vpnMode: ["--vpn-mode", explicitVpnMode],
    };
    for (const key of include) {
      const entry = mapping[key];
      if (!entry || entry[1] === undefined || entry[1] === null || String(entry[1]).trim() === "") continue;
      parts.push(` ${entry[0]} ${shellSingleQuote(entry[1])}`);
    }
    return parts.join("");
  };
  const activeRuntimeEnvPath = env.UNIVERSITY_FETCH_RUNTIME_CONFIG?.trim();

  // 3. Configuration files
  if (runtimeLoadError) {
    checks.push(makeCheck({
      id: "config.runtime",
      category: "config",
      status: "error",
      message: runtimeProhibitedKey
        ? `runtime.json is invalid or unreadable and contains prohibited plaintext credential key "${runtimeProhibitedKey}". Move credentials to the OS keyring/Keychain, command, or oci_vault instead.`
        : "runtime.json is invalid or unreadable.",
      details: {
        path: paths.runtime_config.user,
        error_code: runtimeLoadError.code || "RUNTIME_CONFIG_INVALID",
        ...(runtimeProhibitedKey ? { prohibited_key: runtimeProhibitedKey } : {}),
      },
      next_steps: [
        ...(runtimeProhibitedKey
          ? [
              `Remove "${runtimeProhibitedKey}" from ${shellSingleQuote(paths.runtime_config.user)} and migrate credentials to OS keyring/Keychain, command, or oci_vault.`,
              "Register credentials with `university-fetch auth-set` (keychain/secret_service) or configure `auth.backend` command / oci_vault.",
            ]
          : []),
        activeRuntimeEnvPath
          ? `Inspect and fix active runtime config at ${shellSingleQuote(paths.runtime_config.user)} (set via UNIVERSITY_FETCH_RUNTIME_CONFIG) or unset UNIVERSITY_FETCH_RUNTIME_CONFIG.`
          : `Inspect and fix ${shellSingleQuote(paths.runtime_config.user)} (or remove it and run \`university-fetch init\`).`,
      ],
    }));
  } else if (runtimeProhibitedKey) {
    checks.push(makeCheck({
      id: "config.runtime",
      category: "config",
      status: "error",
      message: `runtime.json contains prohibited plaintext credential key "${runtimeProhibitedKey}". Move credentials to the OS keyring/Keychain, command, or oci_vault instead.`,
      details: {
        path: paths.runtime_config.user,
        error_code: "RUNTIME_CONFIG_INVALID",
        prohibited_key: runtimeProhibitedKey,
      },
      next_steps: [
        `Remove "${runtimeProhibitedKey}" from ${shellSingleQuote(paths.runtime_config.user)} and migrate credentials to OS keyring/Keychain, command, or oci_vault.`,
        "Register credentials with `university-fetch auth-set` (keychain/secret_service) or configure `auth.backend` command / oci_vault.",
      ],
    }));
  } else if (userRuntimeExists && userRuntimeValid) {
    checks.push(makeCheck({
      id: "config.runtime",
      category: "config",
      status: "ok",
      message: "User runtime.json is present and valid.",
      details: { path: paths.runtime_config.user },
    }));
  } else if (injectedRuntimeConfig !== undefined) {
    checks.push(makeCheck({
      id: "config.runtime",
      category: "config",
      status: "ok",
      message: "Runtime configuration loaded.",
      details: { active: paths.runtime_config.active },
    }));
  } else {
    checks.push(makeCheck({
      id: "config.runtime",
      category: "config",
      status: "warn",
      message: "User runtime.json is not created yet (using built-in defaults).",
      details: { path: paths.runtime_config.user, active: paths.runtime_config.active },
      next_steps: [
        activeRuntimeEnvPath
          ? `Run \`university-fetch init\` to create the active runtime config at ${shellSingleQuote(paths.runtime_config.user)} (set via UNIVERSITY_FETCH_RUNTIME_CONFIG).`
          : "Run `university-fetch init` in an interactive terminal to create your runtime configuration.",
      ],
    }));
  }

  // course-folders.json
  const envCourseMapOverride = Boolean(env.UNIVERSITY_FETCH_COURSE_MAP?.trim());
  const activeCourseMapSource = courseMapPath
    ? "explicit_course_map"
    : envCourseMapOverride
      ? "env_course_map"
      : null;
  const activeCourseMapPath = courseMapPath || paths.course_map.active;
  const baseDirInfo = resolveEffectiveBaseDirInfo({ env, runtimeConfig, paths, courseMapPath });
  const overrideCourseMapActive =
    baseDirInfo.source === "explicit_course_map" || baseDirInfo.source === "env_course_map";
  const courseMapFlagHint = activeOverrideFlags({ include: ["courseMapPath"] });
  const coursesInitFlags = activeOverrideFlags({ include: ["courseMapPath", "profileDir", "port", "vpnMode"] });
  const loginFlags = activeOverrideFlags({ include: ["profileDir", "port", "vpnMode"] });
  let resolvedBaseDir = !overrideCourseMapActive && runtimeConfig?.base_dir
    ? expandHomePath(String(runtimeConfig.base_dir), env)
    : null;
  let courseMapCfg = null;
  try {
    courseMapCfg = loadCourseFolderConfig(courseMapPath, { env, runtimeConfig });
    resolvedBaseDir = courseMapCfg.baseDir;
    validateCourseMapCourses(courseMapCfg.courses, { strict: true });
    assertUniqueCourseMap(courseMapCfg.courses);
    checks.push(makeCheck({
      id: "config.course_map",
      category: "config",
      status: "ok",
      message: `Course folder mapping is valid (${courseMapCfg.courses.length} course(s)).`,
      details: {
        path: courseMapCfg.path,
        course_count: courseMapCfg.courses.length,
        base_dir: courseMapCfg.baseDir,
        ...(activeCourseMapSource ? { source: activeCourseMapSource } : {}),
      },
    }));
  } catch (err) {
    if (err?.code === "COURSE_MAP_NOT_FOUND") {
      checks.push(makeCheck({
        id: "config.course_map",
        category: "config",
        status: "warn",
        message: "No course-folders.json mapping found yet.",
        details: {
          user_path: paths.course_map.user,
          ...(activeCourseMapPath ? { active_path: activeCourseMapPath } : {}),
          ...(activeCourseMapSource ? { source: activeCourseMapSource } : {}),
        },
        next_steps: [
          `Run \`university-fetch login${loginFlags} --pretty\` then \`university-fetch courses init${coursesInitFlags}\` in an interactive terminal.`,
          `Or add a course non-interactively with \`university-fetch courses add --code <code> --folder <name>${courseMapFlagHint}\`.`,
          ...(envCourseMapOverride && !courseMapPath && activeCourseMapPath
            ? [
                `The active course map is ${shellSingleQuote(activeCourseMapPath)} (set via UNIVERSITY_FETCH_COURSE_MAP); create or update that file, or unset UNIVERSITY_FETCH_COURSE_MAP.`,
              ]
            : []),
        ],
      }));
    } else {
      checks.push(makeCheck({
        id: "config.course_map",
        category: "config",
        status: "error",
        message: `Course folder mapping is invalid (${err?.code || "COURSE_MAP_INVALID"}).`,
        details: {
          active_path: activeCourseMapPath || paths.course_map.active,
          ...(activeCourseMapSource ? { source: activeCourseMapSource } : {}),
        },
        next_steps: [
          courseMapPath
            ? `Fix syntax/schema errors in ${shellSingleQuote(courseMapPath)}.`
            : envCourseMapOverride && activeCourseMapPath
              ? `Fix syntax/schema errors in the active UNIVERSITY_FETCH_COURSE_MAP file ${shellSingleQuote(activeCourseMapPath)}, or unset UNIVERSITY_FETCH_COURSE_MAP.`
              : "Fix syntax/schema errors in course-folders.json or pass a valid file with --course-map.",
        ],
      }));
    }
  }

  // default_faculty_code
  let timetableConfig;
  let timetableLoadError = null;
  let timetableSelectedPath = null;
  try {
    timetableSelectedPath = resolveTimetablePath({ timetablePath, env });
    timetableConfig = readTimetableConfigSync({ timetablePath, env });
  } catch (err) {
    timetableLoadError = err;
    timetableConfig = undefined;
  }
  if (timetableLoadError) {
    checks.push(makeCheck({
      id: "config.timetable",
      category: "config",
      status: "error",
      message: `Timetable configuration is invalid or unreadable (${timetableLoadError.code || "TIMETABLE_INVALID"}).`,
      details: {
        ...(timetableSelectedPath ? { path: timetableSelectedPath } : {}),
        error_code: timetableLoadError.code || "TIMETABLE_INVALID",
      },
      next_steps: [
        timetablePath
          ? `Fix or remove the invalid timetable configuration at ${shellSingleQuote(timetableSelectedPath || timetablePath)} (passed via --timetable), or pass a valid --timetable path.`
          : timetableSelectedPath
            ? `Fix or remove the invalid timetable configuration at ${shellSingleQuote(timetableSelectedPath)}, or update/unset UNIVERSITY_FETCH_TIMETABLE_PATH.`
            : "Fix or remove the invalid timetable configuration, or update/unset UNIVERSITY_FETCH_TIMETABLE_PATH.",
        "Ensure the timetable file is valid JSON matching the timetable schema, or pass a valid --timetable path.",
      ],
    }));
  }
  try {
    const facultyCode = resolveDefaultFacultyCode({ env, runtimeConfig, timetableConfig });
    if (!facultyCode) {
      checks.push(makeCheck({
        id: "config.default_faculty_code",
        category: "config",
        status: "warn",
        message: "default_faculty_code is not configured (optional, used by timetable/syllabus lookup).",
        next_steps: [
          "Set your faculty code with `university-fetch config set default_faculty_code <CODE>` (e.g. AA, AK, AN, AP).",
        ],
      }));
    } else if (Object.hasOwn(FACULTY_BY_CODE, facultyCode)) {
      checks.push(makeCheck({
        id: "config.default_faculty_code",
        category: "config",
        status: "ok",
        message: `default_faculty_code is set to ${facultyCode} (${FACULTY_BY_CODE[facultyCode]}).`,
        details: { code: facultyCode, name: FACULTY_BY_CODE[facultyCode] },
      }));
    } else {
      checks.push(makeCheck({
        id: "config.default_faculty_code",
        category: "config",
        status: "warn",
        message: `default_faculty_code "${facultyCode}" is not in the known faculty list.`,
        details: { code: facultyCode },
        next_steps: [
          "Update it with `university-fetch config set default_faculty_code <CODE>` (e.g. AA, AK, AN, AP).",
        ],
      }));
    }
  } catch {
    checks.push(makeCheck({
      id: "config.default_faculty_code",
      category: "config",
      status: "error",
      message: "default_faculty_code value is invalid.",
      next_steps: [
        "Set a valid code with `university-fetch config set default_faculty_code <CODE>`.",
      ],
    }));
  }

  let repoConfigCourseDestination = null;
  if (resolvedBaseDir && courseMapCfg) {
    for (const row of courseMapCfg.courses || []) {
      if (!row || typeof row.folder !== "string" || !row.folder.trim()) continue;
      const candidateDest = path.resolve(resolvedBaseDir, row.folder.trim());
      if (isRepoConfigPath(candidateDest)) {
        repoConfigCourseDestination = candidateDest;
        break;
      }
    }
  }

  // 4. Destination base_dir & Ledger manifest
  const baseDirUpdateHint =
    baseDirInfo.source === "env"
      ? "Update or unset UNIVERSITY_FETCH_BASE_DIR (currently overriding runtime.json and course-folders.json)."
      : baseDirInfo.source === "env_course_map"
        ? `Update base_dir in ${shellSingleQuote(baseDirInfo.course_map_path || paths.course_map.active)} (set via UNIVERSITY_FETCH_COURSE_MAP).`
        : baseDirInfo.source === "user_course_map"
          ? `Update base_dir in ${shellSingleQuote(paths.course_map.user)} (currently overriding runtime.json).`
          : baseDirInfo.source === "explicit_course_map"
            ? `Update base_dir in ${shellSingleQuote(courseMapPath || baseDirInfo.course_map_path || paths.course_map.active)}.`
            : activeRuntimeEnvPath
              ? `Or change it with \`university-fetch config set base_dir <path>\` (updates active runtime config at ${shellSingleQuote(paths.runtime_config.user)}).`
              : "Or change it with `university-fetch config set base_dir <path>`.";
  if (!resolvedBaseDir) {
    checks.push(makeCheck({
      id: "storage.base_dir",
      category: "storage",
      status: "warn",
      message: overrideCourseMapActive
        ? "Destination base_dir could not be resolved from the active course map override."
        : "Destination base_dir is not configured yet.",
      ...(overrideCourseMapActive
        ? {
            details: {
              source: baseDirInfo.source,
              course_map_path: baseDirInfo.course_map_path || activeCourseMapPath,
              configured: false,
            },
          }
        : {}),
      next_steps: overrideCourseMapActive
        ? [baseDirUpdateHint]
        : [
            "Run `university-fetch config set base_dir <path>` (e.g. ~/Documents/university-materials).",
          ],
    }));
  } else {
    let baseDirStat = null;
    let baseDirStatError = null;
    try {
      baseDirStat = fs.statSync(resolvedBaseDir);
    } catch (err) {
      baseDirStatError = err;
    }
    if (baseDirStatError && baseDirStatError.code !== "ENOENT") {
      const accessCode = baseDirStatError.code || "EACCES";
      checks.push(makeCheck({
        id: "storage.base_dir",
        category: "storage",
        status: "error",
        message: `Destination base_dir could not be accessed (${accessCode}): ${resolvedBaseDir}`,
        details: {
          path: resolvedBaseDir,
          source: baseDirInfo.source,
          error_code: accessCode,
        },
        next_steps: [
          `Check filesystem permissions, mount state, and path components for ${shellSingleQuote(resolvedBaseDir)} (${accessCode}).`,
          baseDirUpdateHint,
        ],
      }));
    } else if (isRepoConfigPath(resolvedBaseDir) || repoConfigCourseDestination) {
      checks.push(makeCheck({
        id: "storage.base_dir",
        category: "storage",
        status: "error",
        message: repoConfigCourseDestination
          ? `Resolved course destination must not be inside repository config/: ${repoConfigCourseDestination}`
          : `Destination base_dir must not be inside repository config/: ${resolvedBaseDir}`,
        details: {
          path: repoConfigCourseDestination || resolvedBaseDir,
          ...(repoConfigCourseDestination ? { base_dir: resolvedBaseDir } : {}),
          source: baseDirInfo.source,
          error_code: "INVALID_ARGUMENT",
        },
        next_steps: [
          baseDirUpdateHint,
          "Choose a base_dir and course folder combination whose resolved destination is outside repository config/.",
        ],
      }));
    } else if (baseDirStatError) {
      checks.push(makeCheck({
        id: "storage.base_dir",
        category: "storage",
        status: "warn",
        message: `Destination base_dir does not exist: ${resolvedBaseDir}`,
        details: { path: resolvedBaseDir, source: baseDirInfo.source, exists: false, writable: false },
        next_steps: [
          `Create the directory: mkdir -p ${shellSingleQuote(resolvedBaseDir)}`,
          baseDirUpdateHint,
        ],
      }));
    } else if (!baseDirStat.isDirectory()) {
      checks.push(makeCheck({
        id: "storage.base_dir",
        category: "storage",
        status: "error",
        message: `Destination base_dir is not a directory: ${resolvedBaseDir}`,
        details: { path: resolvedBaseDir, source: baseDirInfo.source, exists: true, is_directory: false },
        next_steps: [
          baseDirUpdateHint,
        ],
      }));
    } else {
      let accessible = false;
      try {
        fs.accessSync(
          resolvedBaseDir,
          fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK
        );
        accessible = true;
      } catch {
        accessible = false;
      }
      if (accessible) {
        checks.push(makeCheck({
          id: "storage.base_dir",
          category: "storage",
          status: "ok",
          message: `Destination base_dir exists and is readable, writable, and traversable: ${resolvedBaseDir}`,
          details: {
            path: resolvedBaseDir,
            source: baseDirInfo.source,
            exists: true,
            writable: true,
            accessible: true,
          },
        }));
      } else {
        checks.push(makeCheck({
          id: "storage.base_dir",
          category: "storage",
          status: "error",
          message: `Destination base_dir is not readable, writable, or traversable: ${resolvedBaseDir}`,
          details: {
            path: resolvedBaseDir,
            source: baseDirInfo.source,
            exists: true,
            writable: false,
            accessible: false,
          },
          next_steps: [
            `Grant read, write, and traverse permissions to ${shellSingleQuote(resolvedBaseDir)}.`,
            baseDirUpdateHint,
          ],
        }));
      }
    }
  }

  // Manifest & pending journal
  const pendingPath = `${paths.manifest}.pending`;
  const manifestInRepoConfig = isRepoConfigPath(paths.manifest);
  let pendingExists = false;
  let pendingAccessError = null;
  try {
    fs.statSync(pendingPath);
    pendingExists = true;
  } catch (err) {
    if (err?.code !== "ENOENT") pendingAccessError = err;
  }
  const ledger = loadLedger(paths.manifest, { env });
  let ledgerCompatError = null;
  if (!ledger.warning && !pendingAccessError && pendingExists) {
    try {
      if (resolvedBaseDir) {
        assertLedgerBaseDirMatches(ledger, resolvedBaseDir, { configPath: courseMapCfg?.path });
      } else {
        validatePendingJournalStructure(paths.manifest);
      }
    } catch (err) {
      ledgerCompatError = err;
    }
  } else if (!ledger.warning && !pendingAccessError && resolvedBaseDir && ledger.exists) {
    try {
      assertLedgerBaseDirMatches(ledger, resolvedBaseDir, { configPath: courseMapCfg?.path });
    } catch (err) {
      ledgerCompatError = err;
    }
  }
  if (manifestInRepoConfig) {
    checks.push(makeCheck({
      id: "storage.manifest",
      category: "storage",
      status: "error",
      message: `Manifest path must not be inside repository config/: ${paths.manifest}`,
      details: {
        path: paths.manifest,
        pending_exists: pendingExists,
        error_code: "INVALID_ARGUMENT",
      },
      next_steps: [
        "Choose a manifest path outside repository config/ (default: ~/.config/university-fetch/manifest.json) or unset UNIVERSITY_FETCH_MANIFEST_PATH.",
        "Pass a separate --manifest <path> outside repository config/.",
      ],
    }));
  } else if (ledger.warning) {
    checks.push(makeCheck({
      id: "storage.manifest",
      category: "storage",
      status: "error",
      message: "manifest.json exists but could not be read or parsed cleanly.",
      details: {
        path: paths.manifest,
        pending_exists: pendingExists,
        error_code: ledger.warning.code || "LEDGER_READ_ERROR",
      },
      next_steps: [
        `Inspect or restore ${shellSingleQuote(paths.manifest)} from backup before running \`fetch-items\`.`,
      ],
    }));
  } else if (pendingAccessError) {
    checks.push(makeCheck({
      id: "storage.manifest",
      category: "storage",
      status: "error",
      message: "Pending ledger journal path could not be safely accessed.",
      details: {
        path: paths.manifest,
        exists: ledger.exists,
        entry_count: Object.keys(ledger.entries || {}).length,
        pending_exists: false,
        error_code: "LEDGER_READ_ERROR",
      },
      next_steps: [
        `Check filesystem permissions or path type for ${shellSingleQuote(pendingPath)} before running \`fetch-items\`.`,
      ],
    }));
  } else if (ledgerCompatError) {
    checks.push(makeCheck({
      id: "storage.manifest",
      category: "storage",
      status: "error",
      message: ledgerCompatError.message || "Ledger storage is incompatible with resolved base_dir.",
      details: {
        path: paths.manifest,
        exists: ledger.exists,
        entry_count: Object.keys(ledger.entries || {}).length,
        pending_exists: pendingExists,
        error_code: ledgerCompatError.code || "LEDGER_COMPAT_ERROR",
      },
      next_steps: [
        baseDirUpdateHint,
        pendingExists
          ? `Inspect the pending journal at ${shellSingleQuote(pendingPath)} before running \`fetch-items\`.`
          : `Verify ${shellSingleQuote(paths.manifest)} matches the intended storage directory before running \`fetch-items\`.`,
      ],
    }));
  } else if (pendingExists) {
    checks.push(makeCheck({
      id: "storage.manifest",
      category: "storage",
      status: "warn",
      message: "A pending ledger journal (.pending) exists from an interrupted fetch.",
      details: {
        path: paths.manifest,
        exists: ledger.exists,
        entry_count: Object.keys(ledger.entries || {}).length,
        pending_exists: true,
      },
      next_steps: [
        "Verify base_dir matches the previous fetch target, then inspect the `.pending` journal before retrying `fetch-items`.",
      ],
    }));
  } else if (ledger.exists) {
    checks.push(makeCheck({
      id: "storage.manifest",
      category: "storage",
      status: "ok",
      message: `Ledger manifest.json is readable (${Object.keys(ledger.entries || {}).length} entry/entries).`,
      details: {
        path: paths.manifest,
        exists: true,
        entry_count: Object.keys(ledger.entries || {}).length,
        pending_exists: false,
      },
    }));
  } else {
    checks.push(makeCheck({
      id: "storage.manifest",
      category: "storage",
      status: "ok",
      message: "Ledger manifest.json has not been created yet (will be initialized on first fetch).",
      details: { path: paths.manifest, exists: false, pending_exists: false },
    }));
  }

  // 5. Dedicated browser configuration & profile
  let resolvedBrowserCfg = null;
  try {
    resolvedBrowserCfg = resolveBrowserConfig({ env, runtimeConfig, port });
    checks.push(makeCheck({
      id: "browser.config",
      category: "browser",
      status: "ok",
      message: `Browser configuration is valid (transport: ${resolvedBrowserCfg.transport}, port: ${resolvedBrowserCfg.port}).`,
      details: { transport: resolvedBrowserCfg.transport, port: resolvedBrowserCfg.port },
    }));
  } catch (err) {
    checks.push(makeCheck({
      id: "browser.config",
      category: "browser",
      status: "error",
      message: "Browser transport or port configuration is invalid.",
      details: { error_code: err?.code || "RUNTIME_CONFIG_INVALID" },
      next_steps: [
        "Check UNIVERSITY_FETCH_BROWSER_TRANSPORT / UNIVERSITY_FETCH_BROWSER_PORT and `browser.transport` / `browser.port` in runtime.json.",
      ],
    }));
  }

  if (isRepoConfigPath(paths.cache_dir)) {
    checks.push(makeCheck({
      id: "storage.cache_dir",
      category: "storage",
      status: "error",
      message: `Cache directory must not be inside repository config/: ${paths.cache_dir}`,
      details: { path: paths.cache_dir, error_code: "INVALID_ARGUMENT" },
      next_steps: [
        "Set `cache_dir` (or UNIVERSITY_FETCH_CACHE_DIR / XDG_CACHE_HOME) to a directory outside repository config/.",
      ],
    }));
  }

  let profileStat = null;
  let profileStatError = null;
  if (!paths.browser_profile_error) {
    try {
      profileStat = fs.statSync(paths.browser_profile);
    } catch (err) {
      profileStatError = err;
    }
  }
  if (paths.browser_profile_error) {
    checks.push(makeCheck({
      id: "browser.profile",
      category: "browser",
      status: "error",
      message: `Browser profile directory override is invalid (${paths.browser_profile_error.code || "INVALID_ARGUMENT"}). Fix or unset the invalid override.`,
      details: {
        error_code: paths.browser_profile_error.code || "INVALID_ARGUMENT",
        error_message: paths.browser_profile_error.message,
      },
      next_steps: [
        "Fix or unset the invalid profile directory override (UNIVERSITY_FETCH_PROFILE_DIR, --profile-dir, or browser.profile_dir in runtime.json); paths must be non-empty single-line strings.",
      ],
    }));
  } else if (profileStatError && profileStatError.code !== "ENOENT") {
    const accessCode = profileStatError.code || "EACCES";
    checks.push(makeCheck({
      id: "browser.profile",
      category: "browser",
      status: "error",
      message: `Dedicated Chromium profile path could not be accessed (${accessCode}): ${paths.browser_profile}`,
      details: { path: paths.browser_profile, error_code: accessCode },
      next_steps: [
        `Check filesystem permissions, path components, and symlink loops for ${shellSingleQuote(paths.browser_profile)} (${accessCode}).`,
        "Point `browser.profile_dir` (or UNIVERSITY_FETCH_PROFILE_DIR) to a writable directory.",
      ],
    }));
  } else if (isRepoConfigPath(paths.browser_profile)) {
    checks.push(makeCheck({
      id: "browser.profile",
      category: "browser",
      status: "error",
      message: `Dedicated Chromium profile directory must not be inside repository config/: ${paths.browser_profile}`,
      details: { path: paths.browser_profile, error_code: "INVALID_ARGUMENT" },
      next_steps: [
        "Point `browser.profile_dir` (or UNIVERSITY_FETCH_PROFILE_DIR) to a writable directory outside repository config/.",
      ],
    }));
  } else if (profileStatError) {
    checks.push(makeCheck({
      id: "browser.profile",
      category: "browser",
      status: "warn",
      message: `Dedicated Chromium profile directory has not been created yet: ${paths.browser_profile}`,
      details: {
        path: paths.browser_profile,
        ...(resolvedBrowserCfg ? { port: resolvedBrowserCfg.port } : port !== undefined ? { port } : {}),
      },
      next_steps: [
        `Run \`university-fetch login${loginFlags} --pretty\` in a CLI terminal to create the profile and sign in.`,
      ],
    }));
  } else if (!profileStat.isDirectory()) {
    checks.push(makeCheck({
      id: "browser.profile",
      category: "browser",
      status: "error",
      message: `Dedicated Chromium profile path is not a directory: ${paths.browser_profile}`,
      details: { path: paths.browser_profile, is_directory: false },
      next_steps: [
        "Point `browser.profile_dir` (or UNIVERSITY_FETCH_PROFILE_DIR) to a writable directory.",
      ],
    }));
  } else {
    let profileAccessible = false;
    try {
      fs.accessSync(paths.browser_profile, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      profileAccessible = true;
    } catch {
      profileAccessible = false;
    }
    if (!profileAccessible) {
      checks.push(makeCheck({
        id: "browser.profile",
        category: "browser",
        status: "error",
        message: `Dedicated Chromium profile directory is not readable/writable/traversable: ${paths.browser_profile}`,
        details: { path: paths.browser_profile, accessible: false },
        next_steps: [
          `Fix permissions on ${shellSingleQuote(paths.browser_profile)} (e.g. chmod 700 ${shellSingleQuote(paths.browser_profile)}).`,
        ],
      }));
    } else {
      checks.push(makeCheck({
        id: "browser.profile",
        category: "browser",
        status: "ok",
        message: `Dedicated Chromium profile directory exists and is accessible: ${paths.browser_profile}`,
        details: {
          path: paths.browser_profile,
          ...(resolvedBrowserCfg ? { port: resolvedBrowserCfg.port } : port !== undefined ? { port } : {}),
        },
      }));
    }
  }

  // 6. Authentication
  let resolvedBackend = null;
  try {
    resolvedBackend = resolveCredentialBackend({ backend: explicitBackend, platform, env, runtimeConfig });
  } catch {
    checks.push(makeCheck({
      id: "auth.credentials",
      category: "auth",
      status: "error",
      message: "Configured credential backend is invalid.",
      next_steps: [
        "Set a valid backend with `university-fetch config set auth.backend <none|keychain|secret_service|command|oci_vault>`.",
      ],
    }));
  }

  if (resolvedBackend) {
    if (skipSubprocesses && resolvedBackend !== "none") {
      checks.push(makeCheck({
        id: "auth.credentials",
        category: "auth",
        status: "skipped",
        message: `Skipped credential backend probe (${resolvedBackend}) because unsafe debug environment is set.`,
        details: { backend: resolvedBackend },
      }));
    } else if (resolvedBackend === "none") {
      checks.push(makeCheck({
        id: "auth.credentials",
        category: "auth",
        status: "ok",
        message: "Authentication backend is `none` (manual browser login mode).",
        details: { backend: "none", mode: "manual_browser_login" },
      }));
    } else {
      try {
        const rawStatus = getAuthStatusFn({
          backend: resolvedBackend,
          platform,
          env,
          runtimeConfig,
        });
        const cleanStatus = sanitizeAuthStatusForDoctor(rawStatus);
        const rows = Object.values(cleanStatus);
        const hasUnavailable = rows.some((r) => r.available === false);
        const hasAmbiguousOrInvalid = rows.some((r) => r.ambiguous || r.invalid);
        const placeholderSources = Object.entries(cleanStatus)
          .filter(([, row]) => row.placeholder || row.reason === "template_placeholder")
          .map(([src]) => src);
        const hasPlaceholder = placeholderSources.length > 0;
        const allConfigured = rows.length > 0 && rows.every((r) => r.configured);
        const runtimeConfigDisplay = shellSingleQuote(paths.runtime_config.user);

        const backendFlagHint = explicitBackend ? ` --backend ${shellSingleQuote(explicitBackend)}` : "";
        if (hasAmbiguousOrInvalid) {
          checks.push(makeCheck({
            id: "auth.credentials",
            category: "auth",
            status: "error",
            message: `Authentication backend "${resolvedBackend}" reported duplicate or invalid credential entries.`,
            details: { backend: resolvedBackend, sources: cleanStatus },
            next_steps: [
              `Clear and re-register affected credentials with \`university-fetch auth-clear --source <webclass|moodle> --backend ${shellSingleQuote(resolvedBackend)}\`.`,
            ],
          }));
        } else if (hasUnavailable && resolvedBackend === "secret_service") {
          checks.push(makeCheck({
            id: "auth.credentials",
            category: "auth",
            status: "warn",
            message: "Linux Secret Service (D-Bus / libsecret) is unavailable in this environment (common on WSL2 or headless Linux).",
            details: { backend: resolvedBackend, sources: cleanStatus },
            next_steps: [
              "Start a Secret Service daemon (e.g. gnome-keyring-daemon) with an active D-Bus session.",
              "Or switch backend: `university-fetch config set auth.backend none` (manual login) or `command`.",
            ],
          }));
        } else if (hasUnavailable) {
          const reasons = [...new Set(rows.filter((r) => r.available === false && r.reason).map((r) => r.reason))];
          checks.push(makeCheck({
            id: "auth.credentials",
            category: "auth",
            status: "warn",
            message: `Credential backend "${resolvedBackend}" is unavailable${reasons.length > 0 ? ` (${reasons.join(", ")})` : ""}.`,
            details: { backend: resolvedBackend, sources: cleanStatus },
            next_steps: [
              resolvedBackend === "keychain"
                ? "Verify macOS Keychain (`/usr/bin/security`) is accessible in this environment."
                : `Verify backend "${resolvedBackend}" is installed and accessible.`,
              "Or switch backend: `university-fetch config set auth.backend none` (manual login), `command`, or `oci_vault`.",
            ],
          }));
        } else if (hasPlaceholder) {
          checks.push(makeCheck({
            id: "auth.credentials",
            category: "auth",
            status: "warn",
            message: `Backend "${resolvedBackend}" still contains template placeholder values for: ${placeholderSources.join(", ")}.`,
            details: { backend: resolvedBackend, sources: cleanStatus },
            next_steps: [
              `Replace template placeholder values (<...>, YOUR_..., REPLACE_ME) in ${runtimeConfigDisplay} or environment variables (for example UNIVERSITY_FETCH_WEBCLASS_USERNAME, UNIVERSITY_FETCH_WEBCLASS_SECRET_OCID, and UNIVERSITY_FETCH_OCI_VAULT_ID).`,
              "Re-run `university-fetch doctor --pretty` after replacing the placeholder credentials.",
            ],
          }));
        } else if (allConfigured) {
          checks.push(makeCheck({
            id: "auth.credentials",
            category: "auth",
            status: "ok",
            message: `Credentials are configured for backend "${resolvedBackend}".`,
            details: { backend: resolvedBackend, sources: cleanStatus },
          }));
        } else {
          const missing = Object.entries(cleanStatus)
            .filter(([, row]) => !row.configured)
            .map(([src]) => src);
          const steps = [];
          if (resolvedBackend === "keychain" || resolvedBackend === "secret_service") {
            steps.push(`Register missing credentials (${missing.join(", ")}) via \`( trap 'unset PASS' EXIT; IFS= read -rs PASS || exit $?; printf '%s' "$PASS" | university-fetch auth-set --source <webclass|moodle> --username <id>${backendFlagHint} )\`.`);
          } else if (resolvedBackend === "command") {
            steps.push(`Configure auth.credentials.<source>.username and auth.command / auth.credentials.<source>.command in ${runtimeConfigDisplay}.`);
          } else if (resolvedBackend === "oci_vault") {
            steps.push(`Configure auth.oci_vault_id and auth.credentials.<source>.{username,secret_name|secret_ocid} in ${runtimeConfigDisplay}.`);
          }
          checks.push(makeCheck({
            id: "auth.credentials",
            category: "auth",
            status: "warn",
            message: `Backend "${resolvedBackend}" is missing credentials for: ${missing.join(", ") || "unknown"}.`,
            details: { backend: resolvedBackend, sources: cleanStatus },
            next_steps: steps,
          }));
        }
      } catch (err) {
        checks.push(makeCheck({
          id: "auth.credentials",
          category: "auth",
          status: "error",
          message: `Failed to check credential backend "${resolvedBackend}" (${err?.code || "AUTH_STATUS_ERROR"}).`,
          details: { backend: resolvedBackend },
          next_steps: [
            "Verify your auth backend configuration with `university-fetch config show`.",
          ],
        }));
      }
    }
  }

  // 7. VPN / Moodle reachability & helper
  let resolvedVpnMode = "external";
  let vpnModeValid = true;
  try {
    resolvedVpnMode = resolveVpnMode({ mode: explicitVpnMode, platform, env, runtimeConfig });
    checks.push(makeCheck({
      id: "vpn.mode",
      category: "vpn",
      status: "ok",
      message: `VPN mode is "${resolvedVpnMode}".`,
      details: { mode: resolvedVpnMode },
    }));
  } catch {
    vpnModeValid = false;
    checks.push(makeCheck({
      id: "vpn.mode",
      category: "vpn",
      status: "error",
      message: "Configured VPN mode is invalid.",
      next_steps: [
        "Set a valid mode with `university-fetch config set vpn.mode <external|helper|disabled>`.",
      ],
    }));
  }

  let moodleDirectReachable = null;
  if (vpnModeValid) {
    if (resolvedVpnMode === "disabled") {
      checks.push(makeCheck({
        id: "vpn.moodle_reachability",
        category: "vpn",
        status: "skipped",
        message: "Moodle reachability probe skipped because vpn.mode is disabled.",
        details: { mode: "disabled" },
      }));
    } else {
      let reachable = false;
      try {
        reachable = Boolean(await probeMoodle({ timeoutMs: 2500 }));
      } catch {
        reachable = false;
      }
      moodleDirectReachable = reachable;
      if (reachable) {
        checks.push(makeCheck({
          id: "vpn.moodle_reachability",
          category: "vpn",
          status: "ok",
          message: "CIS Moodle is directly reachable.",
          details: { mode: resolvedVpnMode, reachable: true },
        }));
      } else {
        checks.push(makeCheck({
          id: "vpn.moodle_reachability",
          category: "vpn",
          status: "warn",
          message: "CIS Moodle is not directly reachable from this network.",
          details: { mode: resolvedVpnMode, reachable: false },
          next_steps: resolvedVpnMode === "helper"
            ? ["Verify the VPN helper service is running and ready to connect."]
            : [
                "Connect to the campus network or VPN before accessing CIS Moodle.",
                "If you do not use CIS Moodle here, set `university-fetch config set vpn.mode disabled`.",
              ],
        }));
      }
    }

    if (resolvedVpnMode === "helper") {
      const socketPath = resolveVpnSocketPath({ platform, env, runtimeConfig });
      const helperProbe =
        checkHelper ??
        (() => createVpnHelperClient({ socketPath }).getStatus({ timeoutMs: 1500 }));
      let helperStatus;
      try {
        helperStatus = await helperProbe({ socketPath });
      } catch {
        helperStatus = { running: false, state: "disconnected", supportsOwnedStop: false };
      }
      const helperState = String(helperStatus?.state || "unknown");
      const helperCircuitBreaker =
        helperStatus?.circuitBreaker &&
        typeof helperStatus.circuitBreaker === "object" &&
        !Array.isArray(helperStatus.circuitBreaker)
          ? helperStatus.circuitBreaker
          : null;
      const circuitOpen = helperCircuitBreaker?.open === true;
      const circuitStorageError =
        helperCircuitBreaker?.storageError === true || helperCircuitBreaker?.storage_error === true;
      const circuitRemainingSeconds = Number.isFinite(Number(helperCircuitBreaker?.remainingSeconds))
        ? Math.max(0, Math.ceil(Number(helperCircuitBreaker.remainingSeconds)))
        : null;
      const circuitOpenUntil = typeof helperCircuitBreaker?.openUntil === "string"
        ? helperCircuitBreaker.openUntil
        : null;
      const circuitStatus =
        circuitOpen && moodleDirectReachable === false
          ? "error"
          : "warn";
      const cooldownDetail = [
        circuitOpenUntil ? `open until ${circuitOpenUntil}` : null,
        circuitRemainingSeconds !== null ? `about ${circuitRemainingSeconds}s remaining` : null,
      ].filter(Boolean).join(", ");
      const breakerDetails = {
        circuit_breaker_open: circuitOpen,
        circuit_breaker_storage_error: circuitStorageError,
        consecutive_failures: helperCircuitBreaker?.consecutiveFailures ?? null,
        threshold: helperCircuitBreaker?.threshold ?? null,
        open_until: circuitOpenUntil,
        remaining_seconds: circuitRemainingSeconds,
        last_error: typeof helperStatus?.lastError === "string" ? helperStatus.lastError : null,
      };
      const breakerNextSteps = [];
      if (circuitStorageError) {
        breakerNextSteps.push(
          "Verify the VPN helper circuit breaker state path and permissions so failure state can be persisted."
        );
      }
      if (circuitOpen) {
        breakerNextSteps.push(
          `Wait for the VPN authentication circuit breaker cooldown to expire${cooldownDetail ? ` (${cooldownDetail})` : ""} before retrying.`
        );
      }
      breakerNextSteps.push(
        "Verify the configured VPN username and credentials (OCI Vault/helper configuration), then inspect the VPN helper service status and logs.",
        "Re-run `university-fetch doctor --pretty` after resolving credentials or waiting for the cooldown."
      );
      if (helperStatus?.cleanupFailed === true) {
        checks.push(makeCheck({
          id: "vpn.helper",
          category: "vpn",
          status: "error",
          message: `VPN helper reported a failed session cleanup (state: ${helperState}).`,
          details: {
            socket_path: socketPath,
            running: Boolean(helperStatus?.running),
            state: helperState,
            cleanup_failed: true,
            supports_owned_stop: Boolean(helperStatus?.supportsOwnedStop),
          },
          next_steps: [
            "Inspect and restart the VPN helper service before retrying Moodle access.",
            "Install or update the VPN helper from https://github.com/anko-koki/hoppi-vpn-helper (macOS: macos/, Linux: linux/) if needed.",
            "Or switch to `university-fetch config set vpn.mode external`.",
          ],
        }));
      } else if (helperState === "error") {
        const hasBreakerIssue = circuitOpen || circuitStorageError;
        checks.push(makeCheck({
          id: "vpn.helper",
          category: "vpn",
          status: "error",
          message: circuitOpen
            ? `VPN helper reported an error state with an open authentication circuit breaker${cooldownDetail ? ` (${cooldownDetail})` : ""}.`
            : circuitStorageError
              ? "VPN helper reported an error state with an authentication circuit breaker storage error."
              : "VPN helper reported an error state.",
          details: {
            socket_path: socketPath,
            running: Boolean(helperStatus?.running),
            state: helperState,
            cleanup_failed: false,
            supports_owned_stop: Boolean(helperStatus?.supportsOwnedStop),
            ...(hasBreakerIssue ? breakerDetails : {}),
          },
          next_steps: [
            "Inspect and restart the VPN helper service before retrying Moodle access.",
            "Install or update the VPN helper from https://github.com/anko-koki/hoppi-vpn-helper (macOS: macos/, Linux: linux/) if needed.",
            ...(hasBreakerIssue ? breakerNextSteps : []),
            "Or switch to `university-fetch config set vpn.mode external`.",
          ],
        }));
      } else if (circuitOpen || circuitStorageError) {
        checks.push(makeCheck({
          id: "vpn.helper",
          category: "vpn",
          status: circuitStatus,
          message: circuitOpen
            ? `VPN helper authentication circuit breaker is open${cooldownDetail ? ` (${cooldownDetail})` : ""}.`
            : "VPN helper reported an authentication circuit breaker storage error.",
          details: {
            socket_path: socketPath,
            running: Boolean(helperStatus?.running),
            state: helperState,
            ...breakerDetails,
            supports_owned_stop: Boolean(helperStatus?.supportsOwnedStop),
          },
          next_steps: breakerNextSteps,
        }));
      } else if (helperState === "stopping" || helperState === "disconnecting") {
        checks.push(makeCheck({
          id: "vpn.helper",
          category: "vpn",
          status: "warn",
          message: `VPN helper is currently shutting down (state: ${helperState}).`,
          details: {
            socket_path: socketPath,
            running: Boolean(helperStatus?.running),
            state: helperState,
            supports_owned_stop: Boolean(helperStatus?.supportsOwnedStop),
          },
          next_steps: [
            "Wait for the VPN helper to finish disconnecting, then re-run `university-fetch doctor`.",
          ],
        }));
      } else if (helperStatus?.running) {
        checks.push(makeCheck({
          id: "vpn.helper",
          category: "vpn",
          status: "ok",
          message: `VPN helper is running (state: ${helperState}).`,
          details: {
            socket_path: socketPath,
            running: true,
            state: helperState,
            supports_owned_stop: Boolean(helperStatus.supportsOwnedStop),
          },
        }));
      } else {
        checks.push(makeCheck({
          id: "vpn.helper",
          category: "vpn",
          status: "warn",
          message: `VPN helper socket is unavailable or not running (${socketPath}).`,
          details: {
            socket_path: socketPath,
            running: false,
            state: helperStatus?.state || "disconnected",
          },
          next_steps: [
            "Install or update the VPN helper from https://github.com/anko-koki/hoppi-vpn-helper (macOS: macos/, Linux: linux/), start the VPN helper service, or switch to `university-fetch config set vpn.mode external`.",
          ],
        }));
      }
    }
  }

  const summary = { ok: 0, warn: 0, error: 0, skipped: 0 };
  const nextStepsSet = new Set();
  for (const check of checks) {
    if (Object.hasOwn(summary, check.status)) {
      summary[check.status]++;
    }
  }
  for (const targetStatus of ["error", "warn"]) {
    for (const check of checks) {
      if (check.status !== targetStatus) continue;
      for (const step of check.next_steps || []) {
        nextStepsSet.add(step);
      }
    }
  }

  const status = summary.error > 0 ? "error" : summary.warn > 0 ? "warn" : "ok";
  return {
    ok: summary.error === 0,
    status,
    summary,
    checks,
    next_steps: [...nextStepsSet],
  };
}
