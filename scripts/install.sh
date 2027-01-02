#!/usr/bin/env bash
set -euo pipefail

# Idempotent cross-platform setup script for university-fetch (macOS / Linux):
# 1. Verify runtime dependencies (Node.js >= 22.1, npm, qpdf, optional Python 3.8+ check for oci_vault, npm packages, Chromium unless --skip-browser)
# 2. Place global `university-fetch` and `university-fetch-mcp` launcher symlinks into a PATH directory
# 3. Verify ~/.config/university-fetch config, ledger, and browser profile paths (without overwriting)
# 4. Check backend-aware auth status via `university-fetch auth-status` (never stores plaintext passwords)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CLI_ENTRY="${PROJECT_ROOT}/bin/university-fetch.mjs"
MCP_ENTRY="${PROJECT_ROOT}/bin/university-fetch-mcp.mjs"
CONFIG_DIR="${UNIVERSITY_FETCH_CONFIG_DIR:-${HOME}/.config/university-fetch}"
BIN_DIR="${UNIVERSITY_FETCH_BIN_DIR:-}"
PYTHON_BIN="python3"
OS_NAME="$(uname -s 2>/dev/null || echo "unknown")"
SKIP_INSTALL=0
SKIP_BROWSER=0

usage() {
  cat <<'EOF'
Usage: scripts/install.sh [options]

Options:
  --bin-dir <dir>   Directory to place the `university-fetch` symlink
                    (macOS default: /opt/homebrew/bin or /usr/local/bin if writable and in PATH, else ~/.local/bin;
                     Linux default: ~/.local/bin)
  --skip-install    Skip `npm install` / `playwright install` (check only)
  --skip-browser    Skip Playwright Chromium installation/verification
                    (auth-free commands such as search-opac, search-syllabus,
                    list-faculty-news, search-materials, and site work without
                    Chromium; run `npx playwright install chromium` later for
                    LMS browser commands such as login, WebClass, Moodle, Hoppii)
  -h, --help        Show this help
EOF
}

qpdf_hint() {
  case "${OS_NAME}" in
    Darwin)
      echo "brew install qpdf"
      ;;
    Linux)
      echo "sudo apt install qpdf  (or: sudo dnf install qpdf / sudo pacman -S qpdf)"
      ;;
    *)
      echo "Install qpdf using your OS package manager and ensure it is in PATH."
      ;;
  esac
}

python_hint() {
  case "${OS_NAME}" in
    Darwin)
      echo "brew install python3"
      ;;
    Linux)
      echo "sudo apt install python3  (or: sudo dnf install python3 / sudo pacman -S python)"
      ;;
    *)
      echo "Install Python 3.8+ using your OS package manager or set UNIVERSITY_FETCH_PYTHON."
      ;;
  esac
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bin-dir)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --bin-dir requires a directory path" >&2
        exit 1
      fi
      BIN_DIR="$2"
      shift 2
      ;;
    --skip-install)
      SKIP_INSTALL=1
      shift
      ;;
    --skip-browser)
      SKIP_BROWSER=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option. Run with --help for usage." >&2
      exit 1
      ;;
  esac
done

log_ok() { printf '[OK] %s\n' "$*"; }
log_info() { printf '[INFO] %s\n' "$*"; }
log_warn() { printf '[WARN] %s\n' "$*"; }
log_err() { printf '[ERROR] %s\n' "$*" >&2; }

sanitize_display() {
  local raw="$1"
  if [[ "${raw}" != *"@"* && "${raw}" != *"%"* && "${raw}" != *"?"* && "${raw}" != *"="* ]]; then
    printf '%s' "${raw}"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    local sanitized
    if sanitized="$(node --input-type=module -e '
      import path from "node:path";
      import { pathToFileURL } from "node:url";
      const helperPath = process.argv[1];
      const raw = process.argv[2] ?? "";
      const { sanitizeDisplayPath } = await import(pathToFileURL(helperPath).href);
      const { redactText } = await import(pathToFileURL(path.join(path.dirname(helperPath), "redact.mjs")).href);
      let display = redactText(sanitizeDisplayPath(raw));
      display = display.replace(/([?&](?:key|token|password|passwd|secret|auth)=)[^&#\s]*/gi, "$1[REDACTED]");
      process.stdout.write(display);
    ' "${PROJECT_ROOT}/src/core/redact-uri.mjs" "${raw}" 2>/dev/null)"; then
      printf '%s' "${sanitized}"
      return 0
    fi
  fi
  printf '%s' "[path redacted]"
}

echo "=== university-fetch setup ==="
log_info "Project root: $(sanitize_display "${PROJECT_ROOT}")"
log_info "Detected OS: ${OS_NAME}"

# ---------------------------------------------------------------------------
# 1. Dependency checks
# ---------------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  log_err "node is not installed or not in PATH (Node.js >= 22.1.0 required)."
  exit 1
fi

NODE_VERSION="$(node -v)"
if [[ ! "${NODE_VERSION}" =~ ^v?([0-9]+)\.([0-9]+) ]]; then
  log_err "Node.js >= 22.1.0 is required (could not parse version '${NODE_VERSION}')."
  exit 1
fi
NODE_MAJOR="${BASH_REMATCH[1]}"
NODE_MINOR="${BASH_REMATCH[2]}"
if [[ "${NODE_MAJOR}" -lt 22 ]] || { [[ "${NODE_MAJOR}" -eq 22 ]] && [[ "${NODE_MINOR}" -lt 1 ]]; }; then
  log_err "Node.js >= 22.1.0 is required, found ${NODE_VERSION}."
  exit 1
fi
log_ok "Node.js ${NODE_VERSION} ($(sanitize_display "$(command -v node)"))"

# Python is optional for standard CLI/MCP commands; only probe it when the
# effective credential backend is oci_vault.
PYTHON_OCI_VAULT_REQUIRED="$(
  node --input-type=module -e '
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const root = process.argv[1];
    const rcMod = await import(pathToFileURL(path.join(root, "src/core/runtime-config.mjs")).href);
    let runtimeConfig = {};
    try {
      runtimeConfig = rcMod.loadRuntimeConfig({ env: process.env }).data || {};
    } catch {
      runtimeConfig = {};
    }
    let backend = null;
    try {
      backend = rcMod.resolveCredentialBackend({ env: process.env, runtimeConfig });
    } catch {
      backend =
        process.env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND ??
        runtimeConfig?.auth?.backend ??
        runtimeConfig?.credential_backend;
    }
    process.stdout.write(
      typeof backend === "string" && backend.trim().toLowerCase() === "oci_vault" ? "1" : "0"
    );
  ' "${PROJECT_ROOT}" 2>/dev/null || printf '0'
)"

if ! command -v qpdf >/dev/null 2>&1; then
  log_err "PDF verification requires qpdf ($(qpdf_hint))."
  exit 1
fi
if ! QPDF_OUT="$(qpdf --version 2>/dev/null)"; then
  log_err "PDF verification requires qpdf ($(qpdf_hint))."
  exit 1
fi
if [[ ! "${QPDF_OUT}" =~ (^|$'\n')qpdf\ version\ ([0-9]+(\.[0-9]+)+)([[:space:]]|$) ]]; then
  log_err "PDF verification requires a valid qpdf binary (unexpected --version output; $(qpdf_hint))."
  exit 1
fi
QPDF_VERSION="${BASH_REMATCH[2]}"
log_ok "qpdf ${QPDF_VERSION} ($(sanitize_display "$(command -v qpdf)"))"

if [[ "${PYTHON_OCI_VAULT_REQUIRED}" != "1" ]]; then
  log_info "Python 3.8+ is optional and only required for the oci_vault auth backend; skipping Python probe (all standard CLI/MCP commands including fetch-items and get-course-updates work without Python)."
else
  # Resolve the OCI Vault Python interpreter with the same precedence and ~/ expansion as
  # the CLI and doctor (UNIVERSITY_FETCH_OCI_PYTHON -> runtime.json auth.oci_python ->
  # python_bin / UNIVERSITY_FETCH_PYTHON -> python3).
  PYTHON_BIN="$(node --input-type=module -e '
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const root = process.argv[1];
    const rcMod = await import(pathToFileURL(path.join(root, "src/core/runtime-config.mjs")).href);
    let runtimeConfig = {};
    try {
      runtimeConfig = rcMod.loadRuntimeConfig({ env: process.env }).data || {};
    } catch {
      runtimeConfig = {};
    }
    try {
      process.stdout.write(rcMod.resolveOciPythonBin({ env: process.env, runtimeConfig }));
    } catch {
      process.stdout.write("");
    }
  ' "${PROJECT_ROOT}")"

  if [[ -z "${PYTHON_BIN}" ]]; then
    log_warn "Python 3.8+ is required for the configured oci_vault auth backend, but the configured OCI Python interpreter is invalid. Standard CLI/MCP commands (including fetch-items and get-course-updates) work without Python (install with: $(python_hint), or set UNIVERSITY_FETCH_OCI_PYTHON / UNIVERSITY_FETCH_PYTHON)."
  elif ! command -v "${PYTHON_BIN}" >/dev/null 2>&1; then
    log_warn "Python 3.8+ is required for the configured oci_vault auth backend. Python was not found at $(sanitize_display "${PYTHON_BIN}"). Standard CLI/MCP commands (including fetch-items and get-course-updates) work without Python (install with: $(python_hint), or set UNIVERSITY_FETCH_OCI_PYTHON / UNIVERSITY_FETCH_PYTHON)."
  else
    PYTHON_PROBE="$(
      node --input-type=module -e '
        import path from "node:path";
        import { pathToFileURL } from "node:url";
        import { spawnSync } from "node:child_process";
        const root = process.argv[1];
        const pythonBin = process.argv[2];
        const { buildMinimalSubprocessEnv } = await import(
          pathToFileURL(path.join(root, "src/core/runtime-config.mjs")).href
        );
        const probe = "import sys; ok = sys.version_info[0] == 3 and sys.version_info[1] >= 8; print(f\"UF_PY_OK {sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}\" if ok else f\"UF_PY_OLD {sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}\")";
        const res = spawnSync(pythonBin, ["-c", probe], {
          encoding: "utf8",
          timeout: 5000,
          env: buildMinimalSubprocessEnv(process.env),
          stdio: ["ignore", "pipe", "ignore"],
        });
        const out = String(res.stdout || "").trim();
        const match = out.match(/^UF_PY_(OK|OLD) (3\.(\d+)\.\d+)$/);
        if (res.status === 0 && !res.error && match && match[1] === "OK") {
          process.stdout.write("UF_PY_OK " + match[2]);
        } else if (res.status === 0 && !res.error && match && match[1] === "OLD") {
          process.stdout.write("UF_PY_OLD " + match[2]);
        } else {
          process.stdout.write("UF_PY_ERROR");
        }
      ' "${PROJECT_ROOT}" "${PYTHON_BIN}" 2>/dev/null || printf 'UF_PY_ERROR'
    )"
    if [[ ! "${PYTHON_PROBE}" =~ ^UF_PY_OK\ 3\.([89]|[1-9][0-9]+)\.[0-9]+$ ]]; then
      log_warn "Python 3.8+ version verification failed at $(sanitize_display "${PYTHON_BIN}") (required for the configured oci_vault auth backend). Standard CLI/MCP commands (including fetch-items and get-course-updates) work without Python (install with: $(python_hint), or set UNIVERSITY_FETCH_OCI_PYTHON / UNIVERSITY_FETCH_PYTHON)."
    else
      PYTHON_VERSION="Python ${PYTHON_PROBE#UF_PY_OK }"
      log_ok "${PYTHON_VERSION} ($(sanitize_display "$(command -v "${PYTHON_BIN}")"))"
    fi
  fi
fi

if ! command -v npm >/dev/null 2>&1; then
  log_err "npm is not installed or not in PATH."
  exit 1
fi
log_ok "npm $(npm -v)"

# Dedicated browser ownership verification on Linux/macOS requires lsof and ps.
if [[ "${OS_NAME}" != MINGW* && "${OS_NAME}" != CYGWIN* && "${OS_NAME}" != MSYS* ]]; then
  MISSING_BROWSER_TOOLS=""
  if ! command -v lsof >/dev/null 2>&1; then
    MISSING_BROWSER_TOOLS="lsof"
  fi
  if ! command -v ps >/dev/null 2>&1; then
    MISSING_BROWSER_TOOLS="${MISSING_BROWSER_TOOLS:+${MISSING_BROWSER_TOOLS}, }ps"
  fi
  if [[ -n "${MISSING_BROWSER_TOOLS}" ]]; then
    case "${OS_NAME}" in
      Darwin)
        log_warn "Missing browser ownership verification tool(s): ${MISSING_BROWSER_TOOLS}. Ensure /usr/sbin/lsof and /bin/ps are available in PATH (reinstall Xcode Command Line Tools or run: brew install lsof)."
        ;;
      Linux)
        log_warn "Missing browser ownership verification tool(s): ${MISSING_BROWSER_TOOLS} (dedicated browser ownership checks require them). Install with: sudo apt-get install -y lsof procps"
        ;;
      *)
        log_warn "Missing browser ownership verification tool(s): ${MISSING_BROWSER_TOOLS}. Install lsof and procps (ps) using your OS package manager and ensure they are in PATH."
        ;;
    esac
  else
    log_ok "Browser ownership verification tools available (lsof, ps)"
  fi
fi

if [[ ! -f "${CLI_ENTRY}" ]]; then
  log_err "CLI entry not found: $(sanitize_display "${CLI_ENTRY}")"
  exit 1
fi

if [[ ! -f "${MCP_ENTRY}" ]]; then
  log_err "MCP entry not found: $(sanitize_display "${MCP_ENTRY}")"
  exit 1
fi

if [[ "${SKIP_BROWSER}" -eq 1 ]]; then
  if [[ ! -d "${PROJECT_ROOT}/node_modules/cheerio" ]]; then
    if [[ "${SKIP_INSTALL}" -eq 1 ]]; then
      log_err "Required browser-free npm package 'cheerio' is missing in $(sanitize_display "${PROJECT_ROOT}/node_modules") (--skip-install specified)."
      exit 1
    fi
    log_info "Installing npm dependencies..."
    (cd "${PROJECT_ROOT}" && npm install)
  fi
  log_ok "Required browser-free npm package installed (cheerio)"
  log_warn "Playwright Chromium installation skipped (--skip-browser). Auth-free commands (search-opac, search-syllabus, list-faculty-news, search-materials, site) work without Chromium; LMS browser commands (login, WebClass, Moodle, Hoppii) require running 'npx playwright install chromium' (or re-running ./scripts/install.sh without --skip-browser)."
else
  if [[ ! -d "${PROJECT_ROOT}/node_modules/playwright" || ! -d "${PROJECT_ROOT}/node_modules/cheerio" ]]; then
    if [[ "${SKIP_INSTALL}" -eq 1 ]]; then
      log_err "Required npm packages are missing in $(sanitize_display "${PROJECT_ROOT}/node_modules") (--skip-install specified)."
      exit 1
    fi
    log_info "Installing npm dependencies..."
    (cd "${PROJECT_ROOT}" && npm install)
  fi
  log_ok "Required npm packages installed"

  CHROMIUM_EXEC="$(
    cd "${PROJECT_ROOT}" && node -e '
      import("playwright").then(({ chromium }) => {
        process.stdout.write(chromium.executablePath() || "");
      }).catch(() => process.exit(1));
    ' 2>/dev/null || true
  )"

  if [[ -z "${CHROMIUM_EXEC}" || ! -f "${CHROMIUM_EXEC}" || ! -x "${CHROMIUM_EXEC}" ]]; then
    if [[ "${SKIP_INSTALL}" -eq 1 ]]; then
      log_err "Playwright Chromium binary not found (--skip-install specified; run: npx playwright install chromium, or re-run ./scripts/install.sh without --skip-install)."
      exit 1
    fi
    log_info "Installing Playwright Chromium browser..."
    (cd "${PROJECT_ROOT}" && npx playwright install chromium)
    CHROMIUM_EXEC="$(
      cd "${PROJECT_ROOT}" && node -e '
        import("playwright").then(({ chromium }) => {
          process.stdout.write(chromium.executablePath() || "");
        }).catch(() => process.exit(1));
      ' 2>/dev/null || true
    )"
    if [[ -z "${CHROMIUM_EXEC}" || ! -f "${CHROMIUM_EXEC}" || ! -x "${CHROMIUM_EXEC}" ]]; then
      log_err "Playwright Chromium installation did not produce an executable browser binary (run: npx playwright install chromium, or re-run ./scripts/install.sh without --skip-browser)."
      exit 1
    fi
  fi
  log_ok "Playwright Chromium ready ($(sanitize_display "${CHROMIUM_EXEC}"))"

  if [[ "${OS_NAME}" == "Linux" ]]; then
    log_info "Linux/WSL2 note: on minimal systems, install Chromium OS library dependencies with 'npx playwright install-deps chromium' (prefix with sudo if needed), and ensure a GUI/WSLg display is available for headed 'university-fetch login'."
  fi
fi

# ---------------------------------------------------------------------------
# 2. Global launcher placement (symlinks, keeping source in project root)
# ---------------------------------------------------------------------------
# Validate raw (uncollapsed) user-supplied BIN_DIR and CONFIG_DIR prefixes before path.resolve().
RAW_BIN_DIR="${BIN_DIR}"
RAW_CONFIG_DIR="${UNIVERSITY_FETCH_CONFIG_DIR:-}"
node --input-type=module -e '
  import path from "node:path";
  import { pathToFileURL } from "node:url";
  const root = process.argv[1];
  const rawBinDir = process.argv[2] || "";
  const rawConfigDir = process.argv[3] || "";
  const rcMod = await import(pathToFileURL(path.join(root, "src/core/runtime-config.mjs")).href);
  const pgMod = await import(pathToFileURL(path.join(root, "src/core/path-guard.mjs")).href);
  for (const [label, raw] of [["BIN_DIR", rawBinDir], ["CONFIG_DIR", rawConfigDir]]) {
    if (!raw || !raw.trim()) continue;
    const expanded = rcMod.expandHomePath(raw.trim(), process.env);
    if (pgMod.hasRepoConfigCreationPrefix(expanded)) {
      process.stderr.write(`[ERROR] Refusing to use ${label} inside repository config/.\n`);
      process.exit(1);
    }
  }
' "${PROJECT_ROOT}" "${RAW_BIN_DIR}" "${RAW_CONFIG_DIR}" || exit 1

# Resolve CLI-consistent paths from the caller's working directory (handles ~/... and runtime overrides).
{
  IFS= read -r -d '' CONFIG_DIR
  IFS= read -r -d '' USER_COURSE_MAP
  IFS= read -r -d '' COURSE_MAP_OVERRIDE
  IFS= read -r -d '' MANIFEST_PATH
  IFS= read -r -d '' PROFILE_DIR
  IFS= read -r -d '' RUNTIME_CONFIG_PATH
  IFS= read -r -d '' RESOLVED_BIN_DIR
} < <(node --input-type=module -e '
  import path from "node:path";
  import { pathToFileURL } from "node:url";
  const root = process.argv[1];
  const rcMod = await import(pathToFileURL(path.join(root, "src/core/runtime-config.mjs")).href);
  const ledgerMod = await import(pathToFileURL(path.join(root, "src/core/ledger.mjs")).href);
  const configMod = await import(pathToFileURL(path.join(root, "src/core/config.mjs")).href);
  const configDir = rcMod.resolveConfigDir(process.env);
  const runtimeConfigPath = rcMod.resolveRuntimeConfigPath(process.env);
  let runtimeConfig = {};
  try {
    runtimeConfig = rcMod.loadRuntimeConfig({ env: process.env }).data || {};
  } catch {
    runtimeConfig = {};
  }
  const userCourseMap = path.join(configDir, "course-folders.json");
  const courseMapOverride = configMod.resolveCourseMapOverridePath({ env: process.env }) || "";
  const manifestPath = ledgerMod.resolveManifestPath(process.env);
  let profileDir;
  try {
    profileDir = rcMod.resolveBrowserProfileDir({ env: process.env, runtimeConfig });
  } catch {
    profileDir = path.join(configDir, "browser-profile");
  }
  const rawBinDir = process.argv[2] || "";
  const binDir = rawBinDir ? path.resolve(rcMod.expandHomePath(rawBinDir, process.env)) : "";
  for (const v of [configDir, userCourseMap, courseMapOverride, manifestPath, profileDir, runtimeConfigPath, binDir]) {
    process.stdout.write(String(v) + "\0");
  }
' "${PROJECT_ROOT}" "${BIN_DIR}")
if [[ -n "${RESOLVED_BIN_DIR}" ]]; then
  BIN_DIR="${RESOLVED_BIN_DIR}"
fi
if [[ -z "${CONFIG_DIR}" || -z "${USER_COURSE_MAP}" || -z "${MANIFEST_PATH}" || -z "${PROFILE_DIR}" || -z "${RUNTIME_CONFIG_PATH}" ]]; then
  log_err "Failed to resolve configuration paths."
  exit 1
fi

if [[ -z "${BIN_DIR}" ]]; then
  if [[ "${OS_NAME}" == "Darwin" ]]; then
    if [[ -d "/opt/homebrew/bin" && -w "/opt/homebrew/bin" && ":${PATH}:" == *":/opt/homebrew/bin:"* ]]; then
      BIN_DIR="/opt/homebrew/bin"
    elif [[ -d "/usr/local/bin" && -w "/usr/local/bin" && ":${PATH}:" == *":/usr/local/bin:"* ]]; then
      BIN_DIR="/usr/local/bin"
    else
      BIN_DIR="${HOME}/.local/bin"
    fi
  else
    BIN_DIR="${HOME}/.local/bin"
  fi
fi

assert_outside_repo_config() {
  local label="$1"
  local target="$2"
  if ! node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { hasRepoConfigCreationPrefix } = await import(pathToFileURL(process.argv[1]).href);
    process.exit(hasRepoConfigCreationPrefix(process.argv[2]) ? 1 : 0);
  ' "${PROJECT_ROOT}/src/core/path-guard.mjs" "${target}"; then
    log_err "Refusing to use ${label} inside repository config/: $(sanitize_display "${target}")"
    exit 1
  fi
}

assert_outside_repo_config "BIN_DIR" "${BIN_DIR}"
assert_outside_repo_config "CONFIG_DIR" "${CONFIG_DIR}"

mkdir -p "${BIN_DIR}"
assert_outside_repo_config "BIN_DIR" "${BIN_DIR}"

install_launcher() {
  local name="$1"
  local entry="$2"
  local launcher_path="${BIN_DIR}/${name}"
  local display_launcher
  display_launcher="$(sanitize_display "${launcher_path}")"
  local display_entry
  display_entry="$(sanitize_display "${entry}")"

  if [[ ! -x "${entry}" ]]; then
    chmod +x "${entry}"
  fi

  if [[ -e "${launcher_path}" && ! -L "${launcher_path}" ]]; then
    log_err "Refusing to overwrite non-symlink file at ${display_launcher}"
    exit 1
  fi

  local current_target=""
  if [[ -L "${launcher_path}" ]]; then
    current_target="$(readlink "${launcher_path}")"
  fi

  if [[ "${current_target}" == "${entry}" ]]; then
    log_ok "Launcher symlink already up to date: ${display_launcher} -> ${display_entry}"
  else
    ln -sfn "${entry}" "${launcher_path}"
    log_ok "Installed launcher symlink: ${display_launcher} -> ${display_entry}"
  fi

  local resolved_cmd=""
  resolved_cmd="$(command -v "${name}" || true)"
  if [[ -z "${resolved_cmd}" ]]; then
    log_warn "'${name}' is not currently in PATH. Add '$(sanitize_display "${BIN_DIR}")' to PATH."
  elif [[ "${resolved_cmd}" != "${launcher_path}" ]]; then
    log_warn "'${name}' resolves to $(sanitize_display "${resolved_cmd}") instead of ${display_launcher} (check PATH precedence)."
  else
    log_ok "Global command resolved via PATH: $(sanitize_display "${resolved_cmd}")"
  fi
}

LAUNCHER_PATH="${BIN_DIR}/university-fetch"
install_launcher "university-fetch" "${CLI_ENTRY}"
install_launcher "university-fetch-mcp" "${MCP_ENTRY}"

# ---------------------------------------------------------------------------
# 3. Verify ~/.config/university-fetch config, ledger, and profile paths
# ---------------------------------------------------------------------------
DISPLAY_CONFIG_DIR="$(sanitize_display "${CONFIG_DIR}")"
if [[ ! -d "${CONFIG_DIR}" ]]; then
  assert_outside_repo_config "CONFIG_DIR" "${CONFIG_DIR}"
  mkdir -p "${CONFIG_DIR}"
  assert_outside_repo_config "CONFIG_DIR" "${CONFIG_DIR}"
  chmod 700 "${CONFIG_DIR}"
  log_ok "Created config directory: ${DISPLAY_CONFIG_DIR} (mode 700)"
else
  assert_outside_repo_config "CONFIG_DIR" "${CONFIG_DIR}"
  TIGHTENED="$(node -e '
    const fs = require("node:fs");
    const dir = process.argv[1];
    try {
      const st = fs.lstatSync(dir);
      if (st.isDirectory() && !st.isSymbolicLink() &&
          typeof process.getuid === "function" && st.uid === process.getuid() &&
          (st.mode & 0o077) !== 0) {
        fs.chmodSync(dir, 0o700);
        process.stdout.write("tightened");
      }
    } catch {
      process.stdout.write("skipped");
    }
  ' "${CONFIG_DIR}")"
  if [[ "${TIGHTENED}" == "tightened" ]]; then
    log_ok "Config directory exists (permissions tightened to mode 700): ${DISPLAY_CONFIG_DIR}"
  else
    log_ok "Config directory exists: ${DISPLAY_CONFIG_DIR}"
  fi
fi

REPO_COURSE_MAP="${PROJECT_ROOT}/config/course-folders.json"
ACTIVE_COURSE_MAP=""
if [[ -n "${COURSE_MAP_OVERRIDE}" ]]; then
  if [[ -f "${COURSE_MAP_OVERRIDE}" ]]; then
    ACTIVE_COURSE_MAP="${COURSE_MAP_OVERRIDE}"
  fi
elif [[ -f "${USER_COURSE_MAP}" ]]; then
  ACTIVE_COURSE_MAP="${USER_COURSE_MAP}"
elif [[ -f "${REPO_COURSE_MAP}" ]]; then
  ACTIVE_COURSE_MAP="${REPO_COURSE_MAP}"
fi

if [[ -n "${ACTIVE_COURSE_MAP}" ]]; then
  COURSE_COUNT="$(node -e '
    const fs = require("node:fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        process.stderr.write("ERROR: Invalid course mapping structure.\n");
        process.exit(1);
      }
      const n = Array.isArray(data.courses) ? data.courses.length : 0;
      process.stdout.write(String(n));
    } catch {
      process.stderr.write("ERROR: Failed to parse course-folders.json.\n");
      process.exit(1);
    }
  ' "${ACTIVE_COURSE_MAP}")" || exit 1
  log_ok "Course mapping valid: $(sanitize_display "${ACTIVE_COURSE_MAP}") (${COURSE_COUNT} courses)"
elif [[ -n "${COURSE_MAP_OVERRIDE}" ]]; then
  log_warn "No course-folders.json found yet at the active UNIVERSITY_FETCH_COURSE_MAP path ($(sanitize_display "${COURSE_MAP_OVERRIDE}"))."
  log_info "Run 'university-fetch init', then 'university-fetch login' (for authenticated LMS operations) and 'university-fetch courses init' (or 'courses add'), or unset UNIVERSITY_FETCH_COURSE_MAP."
else
  log_warn "No course-folders.json found yet ($(sanitize_display "${USER_COURSE_MAP}"))."
  log_info "Run 'university-fetch init', then 'university-fetch login' (for authenticated LMS operations) and 'university-fetch courses init' (or 'courses add')."
fi

DISPLAY_MANIFEST_PATH="$(sanitize_display "${MANIFEST_PATH}")"
if [[ -f "${MANIFEST_PATH}" ]]; then
  ENTRY_COUNT="$(node -e '
    const fs = require("node:fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        process.stderr.write("ERROR: Invalid manifest structure.\n");
        process.exit(1);
      }
      const n = data.entries && typeof data.entries === "object"
        ? Object.keys(data.entries).length
        : 0;
      process.stdout.write(String(n));
    } catch {
      process.stderr.write("ERROR: Failed to parse manifest.json.\n");
      process.exit(1);
    }
  ' "${MANIFEST_PATH}")" || exit 1
  log_ok "Ledger exists and is valid JSON: ${DISPLAY_MANIFEST_PATH} (${ENTRY_COUNT} entries)"
else
  log_info "Ledger not created yet (${DISPLAY_MANIFEST_PATH}); it will be initialized automatically on first fetch-items."
fi

DISPLAY_PROFILE_DIR="$(sanitize_display "${PROFILE_DIR}")"
if [[ -d "${PROFILE_DIR}" ]]; then
  log_ok "Dedicated browser profile exists: ${DISPLAY_PROFILE_DIR}"
else
  log_info "Dedicated browser profile not created yet (${DISPLAY_PROFILE_DIR}); run 'university-fetch login' before authenticated LMS operations (not needed for unauthenticated/local MCP tools)."
fi

# ---------------------------------------------------------------------------
# 4. Cross-platform backend-aware auth status check (no plaintext passwords)
# ---------------------------------------------------------------------------
DISPLAY_RUNTIME_CONFIG="$(sanitize_display "${RUNTIME_CONFIG_PATH}")"
# Escape single quotes using variable expansions instead of inline escaped
# quotes inside ${var//pat/rep}: Bash 3.2 (macOS /bin/bash) mishandles
# backslash-escaped quotes in pattern-substitution replacements.
_UF_SINGLE_QUOTE="'"
_UF_SINGLE_QUOTE_ESC="'\\''"
RUNTIME_CONFIG_QUOTED="'${DISPLAY_RUNTIME_CONFIG//$_UF_SINGLE_QUOTE/$_UF_SINGLE_QUOTE_ESC}'"

if AUTH_JSON="$("${LAUNCHER_PATH}" auth-status 2>/dev/null)"; then
  AUTH_REPORT="$(node -e '
    let data;
    try {
      data = JSON.parse(process.argv[1]);
    } catch {
      process.stderr.write("ERROR: Failed to parse auth-status output.\n");
      process.exit(1);
    }
    const auth = data.auth || data.keychain || {};
    const backend = data.backend || auth.webclass?.backend || auth.moodle?.backend || "none";
    const parts = [];
    const missing = [];
    let unavailable = false;
    for (const src of ["webclass", "moodle"]) {
      const entry = auth[src] || {};
      if (entry.available === false) {
        unavailable = true;
        parts.push(`${src}=unavailable(${entry.reason || "error"})`);
        missing.push(src);
      } else if (entry.configured) {
        parts.push(`${src}=configured (${entry.username || "unknown"})`);
      } else if (backend === "none") {
        parts.push(`${src}=manual-login`);
      } else {
        parts.push(`${src}=not-configured`);
        missing.push(src);
      }
    }
    console.log(`backend=${backend}: ${parts.join(", ")}`);
    if (backend === "none") process.exit(0);
    if (unavailable) process.exit(3);
    if (missing.length > 0) process.exit(2);
  ' "${AUTH_JSON}")" && AUTH_RC=0 || AUTH_RC=$?

  AUTH_BACKEND="$(node -e '
    let data;
    try {
      data = JSON.parse(process.argv[1]);
    } catch {
      process.stdout.write("none");
      process.exit(0);
    }
    const auth = data.auth || data.keychain || {};
    process.stdout.write(String(data.backend || auth.webclass?.backend || auth.moodle?.backend || "none"));
  ' "${AUTH_JSON}")"

  if [[ "${AUTH_RC}" -eq 0 ]]; then
    log_ok "Auth status (${AUTH_REPORT})"
    if [[ "${AUTH_BACKEND}" == "none" ]]; then
      log_info "Manual browser login mode active; run 'university-fetch login' before authenticated LMS operations."
    fi
  elif [[ "${AUTH_RC}" -eq 3 ]]; then
    log_warn "Auth status (${AUTH_REPORT})"
    log_info "Backend '${AUTH_BACKEND}' is unavailable here (e.g. headless Linux/WSL2 without D-Bus Secret Service)."
    log_info "Use manual login ('university-fetch config set auth.backend none') or configure 'command' / 'oci_vault'."
  else
    log_warn "Auth status (${AUTH_REPORT})"
    case "${AUTH_BACKEND}" in
      keychain|secret_service)
        log_info "To register credentials in ${AUTH_BACKEND} (never stored in plaintext):"
        log_info "  ( trap 'unset PASS' EXIT; IFS= read -rs PASS || exit \$?; printf '%s' \"\$PASS\" | university-fetch auth-set --source <webclass|moodle> --username <id> )"
        ;;
      command)
        log_info "Configure auth.credentials.<source>.username and auth.command in ${RUNTIME_CONFIG_QUOTED}."
        ;;
      oci_vault)
        log_info "Configure auth.oci_vault_id and auth.credentials.<source>.{username,secret_name|secret_ocid} in ${RUNTIME_CONFIG_QUOTED}."
        ;;
    esac
  fi
else
  log_warn "Auth status check failed (runtime configuration may be invalid or unreadable)."
  log_info "Run 'university-fetch doctor' to inspect configuration and environment diagnostics."
fi

echo ""
echo "=== Next steps ==="
echo "  1. First-time setup: university-fetch init --pretty (interactive; non-interactive uses --yes with flags such as --base-dir and --create-base-dir)"
echo "  2. Verify environment: university-fetch doctor --pretty"
echo "  3. Authenticated LMS operations (WebClass / Hoppii / CIS Moodle): sign in via CLI first: university-fetch login --pretty"
echo "     Keep the dedicated CDP browser running until MCP pipe handoff (automatic cookie migration + stop of the owned CDP browser) or explicit: university-fetch browser-stop"
echo "  4. Map courses (if not yet mapped): university-fetch courses init --pretty (or courses add)"
echo "  5. Start MCP server with recommended transport: UNIVERSITY_FETCH_BROWSER_TRANSPORT=pipe university-fetch-mcp"
echo "     Unauthenticated/local MCP tools (search_materials / search_opac / search_syllabus / list_faculty_news) work without login."
echo "=== setup complete ==="
