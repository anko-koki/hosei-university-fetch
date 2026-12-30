import { recordConnection } from "../core/audit.mjs";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { BrowserConnectionError, DEFAULT_URLS, SessionRequiredError, UniversityFetchError } from "../core/schema.mjs";
import { assertReadOnlyNavigationUrl, assertSafeResolveUrl, auditedRequest, installReadOnlyRouteGuard, isLoginEndpoint } from "../core/safety.mjs";
import { prepareSources, releaseManualLoginVpnSession, releasePersistedManualLoginVpnSession, vpnWarning, withMoodleVpnFallback } from "../core/vpn.mjs";
import { resolveConfigDir, resolveBrowserConfig, resolveBrowserProfileDir, resolveVpnMode } from "../core/runtime-config.mjs";
import { assertNoChildProcessDebug, assertNoUnsafePlaywrightDebug } from "../core/keychain.mjs";
import { isRepoConfigPath } from "../core/path-guard.mjs";

const CHROMIUM_LAUNCH_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_SESSION_TYPE",
  "XDG_CURRENT_DESKTOP",
  "DBUS_SESSION_BUS_ADDRESS",
  "FONTCONFIG_PATH",
  "FONTCONFIG_FILE",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "PLAYWRIGHT_BROWSERS_PATH",
  "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD",
  "CHROME_DEVEL_SANDBOX",
  "CHROME_EXECUTABLE_PATH",
  "SYSTEMROOT",
]);

const CHROMIUM_INSTALL_REMEDIATION = "npx playwright install chromium";
const AUTH_FREE_BROWSER_COMMAND_SCOPE =
  "auth-free commands (search-opac, search-syllabus, list-faculty-news, search-materials, site) work without it";

let loadedChromium = null;
let playwrightChromiumPromise = null;

function playwrightNotInstalledError(cause) {
  const details = {
    reason: "playwright_not_installed",
    remediation: `npm install && ${CHROMIUM_INSTALL_REMEDIATION}`,
    install_command: CHROMIUM_INSTALL_REMEDIATION,
  };
  if (cause && typeof cause.code === "string" && cause.code) {
    details.cause_code = cause.code;
  }
  return new BrowserConnectionError(
    `Playwright is not installed. Browser-based LMS operations (login, WebClass, Moodle, Hoppii) require Playwright Chromium; ${AUTH_FREE_BROWSER_COMMAND_SCOPE}. Run \`npm install && ${CHROMIUM_INSTALL_REMEDIATION}\` (or run \`./scripts/install.sh\`).`,
    details
  );
}

function chromiumNotInstalledError(cause) {
  const details = {
    reason: "chromium_not_installed",
    remediation: CHROMIUM_INSTALL_REMEDIATION,
    install_command: CHROMIUM_INSTALL_REMEDIATION,
  };
  if (cause && typeof cause.code === "string" && cause.code) {
    details.cause_code = cause.code;
  }
  return new BrowserConnectionError(
    `Playwright Chromium is not installed or not executable. Browser-based LMS operations (login, WebClass, Moodle, Hoppii) require Playwright Chromium; ${AUTH_FREE_BROWSER_COMMAND_SCOPE}. Run \`${CHROMIUM_INSTALL_REMEDIATION}\` (or re-run \`./scripts/install.sh\` without \`--skip-browser\`).`,
    details
  );
}

function chromiumFromPlaywrightModule(mod) {
  const chromium = mod?.chromium ?? mod?.default?.chromium;
  if (!chromium || typeof chromium.executablePath !== "function") {
    throw playwrightNotInstalledError();
  }
  return chromium;
}

export async function loadPlaywrightChromium({ importPlaywright } = {}) {
  const importer =
    typeof importPlaywright === "function"
      ? importPlaywright
      : () => import("playwright");
  if (typeof importPlaywright === "function") {
    let mod;
    try {
      mod = await importer();
    } catch (err) {
      throw playwrightNotInstalledError(err);
    }
    return chromiumFromPlaywrightModule(mod);
  }
  if (loadedChromium) return loadedChromium;
  if (!playwrightChromiumPromise) {
    playwrightChromiumPromise = (async () => {
      let mod;
      try {
        mod = await importer();
      } catch (err) {
        throw playwrightNotInstalledError(err);
      }
      const chromium = chromiumFromPlaywrightModule(mod);
      loadedChromium = chromium;
      return chromium;
    })().catch((err) => {
      playwrightChromiumPromise = null;
      throw err;
    });
  }
  return playwrightChromiumPromise;
}

function validateChromiumExecutable(chromium) {
  let exePath;
  try {
    exePath = chromium.executablePath();
  } catch (err) {
    throw chromiumNotInstalledError(err);
  }
  if (typeof exePath !== "string" || !exePath.trim()) {
    throw chromiumNotInstalledError();
  }
  try {
    const stat = fs.statSync(exePath);
    if (!stat.isFile()) {
      throw Object.assign(new Error("Chromium executable is not a regular file."), {
        code: "ENOENT",
      });
    }
    fs.accessSync(
      exePath,
      process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK
    );
  } catch (err) {
    throw chromiumNotInstalledError(err);
  }
  return exePath;
}

export async function resolveChromiumExecutablePath({ importPlaywright, chromium } = {}) {
  const pwChromium = chromium ?? await loadPlaywrightChromium({ importPlaywright });
  return validateChromiumExecutable(pwChromium);
}

async function resolveExpectedChromiumExecutable() {
  return resolveChromiumExecutablePath();
}

function manualLoginChromiumNotInstalledError(err) {
  if (
    err?.code === "BROWSER_CONNECTION_ERROR" &&
    err?.details?.reason === "chromium_not_installed"
  ) {
    // Manual login has historically reported launch setup failures as
    // BROWSER_LAUNCH_ERROR. Keep that code for backward compatibility while
    // aligning reason, remediation, and install guidance with CDP/pipe launches.
    return new UniversityFetchError("BROWSER_LAUNCH_ERROR", err.message, err.details);
  }
  return err;
}

function chromiumLaunchError(err) {
  const details = {
    reason: classifyBrowserLaunchError(err),
    remediation: CHROMIUM_INSTALL_REMEDIATION,
    install_command: CHROMIUM_INSTALL_REMEDIATION,
  };
  if (err && typeof err.code === "string" && err.code) {
    details.cause_code = err.code;
  }
  return new UniversityFetchError(
    "BROWSER_LAUNCH_ERROR",
    `Could not launch dedicated Chromium browser. Run \`${CHROMIUM_INSTALL_REMEDIATION}\` (or re-run \`./scripts/install.sh\` without \`--skip-browser\`) if Playwright Chromium is not installed or not executable.`,
    details
  );
}

function classifyBrowserLaunchError(err) {
  const code = err?.code;
  if (code === "ENOENT") return "binary_not_found";
  if (code === "EACCES" || code === "EPERM") return "permission_denied";
  if (code === "ETIMEDOUT" || /timeout/i.test(String(err?.message || ""))) return "timeout";
  return "launch_failed";
}

const DEFAULT_LAUNCH_TIMEOUT_MS = 12000;

function resolveLaunchTimeoutMs(timeoutMs) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.floor(timeoutMs)
    : DEFAULT_LAUNCH_TIMEOUT_MS;
}

// Test-only opt-in: throwaway profiles on macOS can otherwise block on an
// interactive Keychain prompt. Never enabled by default for production launches.
function appendMockKeychainArg(args, useMockKeychain) {
  if (process.platform === "darwin" && useMockKeychain === true) {
    args.push("--use-mock-keychain");
  }
  return args;
}

export function buildChromiumLaunchEnv(env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const filtered = {};
  for (const key of CHROMIUM_LAUNCH_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value !== "string") continue;
    filtered[key] = value;
  }
  return filtered;
}

export const DEFAULT_PROFILE_DIR = path.join(
  resolveConfigDir(),
  "browser-profile"
);

export const DEFAULT_BROWSER_PORT = (() => {
  try { return resolveBrowserConfig().port; } catch { return 19222; }
})();

export const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });

export function normalizeProfileDir(explicitDir, env = process.env, runtimeConfig) {
  return resolveBrowserProfileDir({ profileDir: explicitDir, env, runtimeConfig });
}

export function resolveProfileDir(explicitDir, env, runtimeConfig) {
  const dir = normalizeProfileDir(explicitDir, env, runtimeConfig);
  if (isRepoConfigPath(dir)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to use a browser profile directory inside repository config/."
    );
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function pidFilePath(profileDir) {
  return path.join(profileDir, ".university-fetch-browser.pid");
}

function modeFilePath(profileDir) {
  return path.join(profileDir, ".university-fetch-browser.mode");
}

function portFilePath(profileDir) {
  return path.join(profileDir, ".university-fetch-browser.port");
}

function manualLoginVpnMarkerPath(profileDir) {
  return path.join(profileDir, ".manual-login-vpn.json");
}

function manualLoginVpnMarkerLockPath(profileDir) {
  return path.join(profileDir, ".manual-login-vpn.lock");
}

function browserIdentityFilePath(profileDir) {
  return path.join(profileDir, ".university-fetch-browser.identity");
}

const MANUAL_LOGIN_MARKER_LOCK_TIMEOUT_MS = 5000;
const MANUAL_LOGIN_MARKER_LOCK_STALE_MS = 15000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireManualLoginVpnMarkerLock(profileDir) {
  const lockPath = manualLoginVpnMarkerLockPath(profileDir);
  const deadline = Date.now() + MANUAL_LOGIN_MARKER_LOCK_TIMEOUT_MS;
  const token = `${process.pid}:${Date.now()}:${randomBytes(12).toString("hex")}`;
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  for (;;) {
    assertSafeBrowserMarkerPath(lockPath);
    let fd = null;
    try {
      fd = fs.openSync(lockPath, flags, 0o600);
      const payload = Buffer.from(`${token}\n`, "utf8");
      let offset = 0;
      while (offset < payload.length) {
        const written = fs.writeSync(fd, payload, offset, payload.length - offset);
        if (written <= 0) throw new Error("Could not write browser marker lock.");
        offset += written;
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      return async () => {
        try {
          assertSafeBrowserMarkerPath(lockPath);
          const current = readPrivateBrowserMarker(lockPath, "manual-login VPN marker lock");
          if (current !== null && current.trim() === token) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // Lock cleanup is best effort; a stale lock expires automatically.
        }
      };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (err instanceof UniversityFetchError) throw err;
      if (err?.code === "EEXIST") {
        let stat = null;
        try {
          stat = fs.lstatSync(lockPath);
        } catch (statErr) {
          if (statErr?.code === "ENOENT") continue;
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Could not safely inspect browser marker lock."
          );
        }
        if (stat.isSymbolicLink()) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Refusing to use a browser marker lock over a symlink."
          );
        }
        if (!stat.isFile()) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Refusing to use a browser marker lock over a non-regular file."
          );
        }
        if (Date.now() - stat.mtimeMs > MANUAL_LOGIN_MARKER_LOCK_STALE_MS) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // Another process may have released or replaced the lock.
          }
          continue;
        }
        if (Date.now() >= deadline) {
          throw new UniversityFetchError(
            "BROWSER_CONNECTION_ERROR",
            "Timed out waiting for the browser profile marker lock.",
            { reason: "marker_lock_timeout", retryable: true }
          );
        }
        await delay(10);
        continue;
      }
      if (err?.code === "ELOOP") {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Refusing to use a browser marker lock over a symlink."
        );
      }
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        "Could not create the browser marker lock."
      );
    }
  }
}

async function withManualLoginVpnMarkerLock(profileDir, fn) {
  const release = await acquireManualLoginVpnMarkerLock(profileDir);
  try {
    return await fn();
  } finally {
    await release();
  }
}

function assertSafeBrowserMarkerPath(markerPath) {
  if (isRepoConfigPath(markerPath)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to write a browser marker inside repository config/."
    );
  }
  let stat;
  try {
    stat = fs.lstatSync(markerPath);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Could not safely inspect browser marker path."
    );
  }
  if (stat.isSymbolicLink()) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to write a browser marker over a symlink."
    );
  }
  if (!stat.isFile()) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to write a browser marker over a non-regular file."
    );
  }
}

function writePrivateBrowserMarker(markerPath, contents) {
  assertSafeBrowserMarkerPath(markerPath);
  const directory = path.dirname(markerPath);
  const base = path.basename(markerPath);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd = null;
  let tmpPath = null;
  try {
    for (let attempt = 0; attempt < 16; attempt++) {
      tmpPath = path.join(
        directory,
        `.${base}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`
      );
      try {
        fd = fs.openSync(tmpPath, flags, 0o600);
        break;
      } catch (err) {
        if (err?.code === "EEXIST") {
          tmpPath = null;
          continue;
        }
        throw err;
      }
    }
    if (fd === null) {
      throw new Error("Could not allocate a private browser marker temporary file.");
    }
    const payload = Buffer.from(String(contents), "utf8");
    let offset = 0;
    while (offset < payload.length) {
      const written = fs.writeSync(fd, payload, offset, payload.length - offset);
      if (written <= 0) throw new Error("Could not write browser marker.");
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    assertSafeBrowserMarkerPath(markerPath);
    fs.renameSync(tmpPath, markerPath);
    tmpPath = null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (tmpPath !== null) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
}

function readPrivateBrowserMarker(markerPath, label = "browser marker") {
  if (isRepoConfigPath(markerPath)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to read a browser marker inside repository config/."
    );
  }
  let stat;
  try {
    stat = fs.lstatSync(markerPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Could not safely inspect ${label}.`
    );
  }
  if (stat.isSymbolicLink()) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Refusing to read ${label} over a symlink.`
    );
  }
  if (!stat.isFile()) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Refusing to read ${label} over a non-regular file.`
    );
  }
  let fd = null;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(markerPath, flags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Refusing to read ${label} over a non-regular file.`
      );
    }
    return fs.readFileSync(fd, "utf8");
  } catch (err) {
    if (err instanceof UniversityFetchError) throw err;
    if (err?.code === "ENOENT") return null;
    if (err?.code === "ELOOP") {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Refusing to read ${label} over a symlink.`
      );
    }
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Could not safely read ${label}.`
    );
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function readManualLoginVpnMarker(profileDir) {
  const raw = readPrivateBrowserMarker(
    manualLoginVpnMarkerPath(profileDir),
    "manual-login VPN marker"
  );
  if (raw === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return null;
  const owner = typeof parsed.owner === "string" ? parsed.owner.trim() : "";
  const releaseToken = typeof parsed.release_token === "string" ? parsed.release_token : "";
  const socketPath = typeof parsed.socket_path === "string" ? parsed.socket_path.trim() : "";
  if (!owner || !releaseToken || !socketPath) return null;
  const markerId = typeof parsed.marker_id === "string" ? parsed.marker_id : null;
  const createdAt = typeof parsed.created_at === "string" ? parsed.created_at : null;
  const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : null;
  return { raw, owner, releaseToken, socketPath, markerId, createdAt, sessionId };
}

function manualLoginVpnMarkerMatches(captured, current) {
  if (!captured || !current) return false;
  return (
    captured.raw === current.raw &&
    captured.owner === current.owner &&
    captured.releaseToken === current.releaseToken &&
    captured.socketPath === current.socketPath &&
    captured.markerId === current.markerId &&
    captured.createdAt === current.createdAt &&
    captured.sessionId === current.sessionId
  );
}

const VPN_RELEASE_TERMINAL_REASONS = new Set([
  "stopped",
  "released",
  "not_running",
  "already_released",
  "already_disconnected",
  "stale_session",
  "not_owner",
  "no_owned_session",
  "ownership_transferred",
]);

function isTerminalVpnReleaseResult(result) {
  if (!result || typeof result !== "object") return false;
  if (result.stopped === true) return true;
  const reason = typeof result.reason === "string" ? result.reason.trim().toLowerCase() : "";
  return VPN_RELEASE_TERMINAL_REASONS.has(reason);
}

function sanitizeVpnCleanupReason(result, error, releaseToken) {
  const rawReason =
    typeof result?.reason === "string" && result.reason.trim()
      ? result.reason.trim().toLowerCase()
      : typeof error?.code === "string" && error.code.trim()
        ? error.code.trim().toLowerCase()
        : "release_failed";
  const normalized = /^[a-z][a-z0-9_]{0,63}$/.test(rawReason) ? rawReason : "release_pending";
  if (typeof releaseToken === "string" && releaseToken && normalized.includes(releaseToken)) {
    return "release_pending";
  }
  return normalized;
}

function vpnCleanupPendingWarning(result, error, releaseToken) {
  const reason = sanitizeVpnCleanupReason(result, error, releaseToken);
  return {
    code: "VPN_CLEANUP_PENDING",
    source: "moodle",
    reason,
    retryable: true,
    message:
      "手動ログイン用VPNセッションの解放が完了していません。他のクライアントが切断された後、`university-fetch browser-stop` を再実行して解放してください。",
  };
}

function markerLockPendingWarning(error, releaseToken) {
  const detailReason =
    typeof error?.details?.reason === "string" && error.details.reason.trim()
      ? error.details.reason.trim()
      : "marker_lock_timeout";
  return vpnCleanupPendingWarning({ reason: detailReason }, error, releaseToken);
}

function attachCleanupWarningToError(err, warning) {
  if (!err || typeof err !== "object" || !warning) return;
  if (err.details && typeof err.details === "object") {
    const existing = Array.isArray(err.details.warnings) ? err.details.warnings : [];
    try {
      err.details = {
        ...err.details,
        warnings: [...existing, warning],
        vpn_cleanup_pending: true,
        vpn_cleanup_reason: warning.reason,
      };
      err.warnings = [...existing, warning];
      err.vpn_cleanup_pending = true;
      err.vpn_cleanup_reason = warning.reason;
    } catch {
      // Preserve the original error even if it is frozen.
    }
    return;
  }
  try {
    const existing = Array.isArray(err.warnings) ? err.warnings : [];
    err.warnings = [...existing, warning];
    err.vpn_cleanup_pending = true;
    err.vpn_cleanup_reason = warning.reason;
  } catch {
    // Preserve the original error even if it is frozen.
  }
}

async function removeManualLoginVpnMarkerIfMatches(profileDir, capturedMarker) {
  if (!capturedMarker) return false;
  return withManualLoginVpnMarkerLock(profileDir, () => {
    const current = readManualLoginVpnMarker(profileDir);
    if (!manualLoginVpnMarkerMatches(capturedMarker, current)) return false;
    try {
      assertSafeBrowserMarkerPath(manualLoginVpnMarkerPath(profileDir));
      fs.unlinkSync(manualLoginVpnMarkerPath(profileDir));
      return true;
    } catch (err) {
      if (err?.code === "ENOENT") return false;
      throw err;
    }
  });
}

function readRecordedBrowserPid(profileDir) {
  const raw = readPrivateBrowserMarker(pidFilePath(profileDir), "browser PID marker");
  if (raw === null) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function readRecordedBrowserPort(profileDir) {
  const portRaw = readPrivateBrowserMarker(portFilePath(profileDir), "browser port marker");
  if (portRaw !== null) {
    const trimmed = portRaw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
    }
  }
  const identityRaw = readPrivateBrowserMarker(
    browserIdentityFilePath(profileDir),
    "browser identity marker"
  );
  if (identityRaw === null) return null;
  try {
    const parsed = JSON.parse(identityRaw);
    const value = Number(parsed?.port);
    if (Number.isInteger(value) && value >= 1 && value <= 65535) return value;
  } catch {
    // ignore malformed identity marker
  }
  return null;
}

function safeUnlinkBrowserMarker(markerPath) {
  if (isRepoConfigPath(markerPath)) return false;
  let stat;
  try {
    stat = fs.lstatSync(markerPath);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  try {
    fs.unlinkSync(markerPath);
    return true;
  } catch {
    return false;
  }
}

function removeDedicatedBrowserMarkers(profileDir, { expectedPid = null, expectedPort = null } = {}) {
  if (expectedPid !== null) {
    let currentPid = null;
    try {
      currentPid = readRecordedBrowserPid(profileDir);
    } catch {
      currentPid = null;
    }
    if (currentPid !== expectedPid) return false;
    if (expectedPort !== null) {
      let currentPort = null;
      try {
        currentPort = readRecordedBrowserPort(profileDir);
      } catch {
        currentPort = null;
      }
      if (currentPort !== null && currentPort !== expectedPort) return false;
    }
  }
  for (const marker of [
    pidFilePath(profileDir),
    modeFilePath(profileDir),
    portFilePath(profileDir),
    browserIdentityFilePath(profileDir),
  ]) {
    safeUnlinkBrowserMarker(marker);
  }
  return true;
}

async function isLocalTcpPortOpen(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

// WHATWG Fetch "bad ports" rejected by Node's fetch/undici as well as Chromium.
// Binding a TCP listener on these ports still succeeds, so a port availability
// check alone is not enough to prove CDP transport usability.
const FETCH_RESTRICTED_PORTS = Object.freeze(new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
]));

function assertCdpPortTransportCompatible(port, extra = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BrowserConnectionError("Browser port is invalid for CDP transport.", {
      port,
      reason: "port_incompatible",
      cause: "invalid_port",
      ...extra,
    });
  }
  if (FETCH_RESTRICTED_PORTS.has(port)) {
    throw new BrowserConnectionError(
      `Browser port ${port} is blocked by the Fetch standard and cannot be used for CDP transport.`,
      {
        port,
        reason: "port_incompatible",
        cause: "bad_port",
        retryable: true,
        ...extra,
      }
    );
  }
}

function mapBrowserPortBindError(err, port, extra = {}) {
  if (err?.code === "EADDRINUSE") {
    return new BrowserConnectionError("Browser port is already occupied", {
      port,
      reason: "port_in_use",
      retryable: true,
      ...extra,
    });
  }
  if (err?.code === "EACCES" || err?.code === "EPERM") {
    return new BrowserConnectionError("Browser port cannot be bound on loopback.", {
      port,
      reason: "port_bind_failed",
      cause: "permission_denied",
      retryable: false,
      ...extra,
    });
  }
  return new BrowserConnectionError("Browser port cannot be bound on loopback.", {
    port,
    reason: "port_unusable",
    cause: typeof err?.code === "string" ? err.code : "bind_failed",
    retryable: true,
    ...extra,
  });
}

async function assertBrowserPortBindable(port, extra = {}) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        server.close();
      } catch {
        // ignore close errors
      }
      reject(mapBrowserPortBindError(err, port, extra));
    };
    const onListening = () => {
      if (settled) return;
      settled = true;
      server.removeListener("error", fail);
      server.close((closeErr) => {
        if (closeErr) {
          reject(new BrowserConnectionError("Browser port could not be released after validation.", {
            port,
            reason: "port_unusable",
            retryable: true,
            ...extra,
          }));
        } else {
          resolve();
        }
      });
    };
    server.once("error", fail);
    server.once("listening", onListening);
    try {
      server.listen({ port, host: "127.0.0.1", exclusive: true });
    } catch (err) {
      server.removeListener("listening", onListening);
      fail(err);
    }
  });
}

async function assertBrowserPortAvailableForLaunch(port, extra = {}) {
  assertCdpPortTransportCompatible(port, extra);
  if (await isCdpAlive(port)) {
    throw new BrowserConnectionError("Browser port is already occupied", { port, ...extra });
  }
  if (await isLocalTcpPortOpen(port)) {
    throw new BrowserConnectionError("Browser port is already occupied", {
      port,
      reason: "port_in_use",
      retryable: true,
      ...extra,
    });
  }
  await assertBrowserPortBindable(port, extra);
}

async function assertChromiumExecutableAvailable() {
  const chromium = await loadPlaywrightChromium();
  let exePath;
  try {
    exePath = chromium.executablePath();
  } catch (err) {
    throw chromiumLaunchError(err);
  }
  try {
    const stat = fs.statSync(exePath);
    if (!stat.isFile()) {
      throw Object.assign(new Error("Chromium executable is not a regular file."), {
        code: "ENOENT",
      });
    }
    fs.accessSync(
      exePath,
      process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK
    );
  } catch (err) {
    throw chromiumLaunchError(err);
  }
  return exePath;
}

function signalSpawnedProcessTree(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid < 2) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
    } catch {
      // Fall back to signaling the process directly below.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited or cannot be signaled.
  }
}

async function terminateSpawnedChromium(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return;
  signalSpawnedProcessTree(pid, "SIGTERM");
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (isProcessAlive(pid)) {
    signalSpawnedProcessTree(pid, "SIGKILL");
  }
}

function readDaemonMode(profileDir, cdpVersionInfo = null) {
  try {
    if (fs.existsSync(modeFilePath(profileDir))) {
      const m = fs.readFileSync(modeFilePath(profileDir), "utf8").trim();
      if (m === "headless" || m === "headed") return m;
    }
  } catch {
    // ignore
  }
  const ua = String(cdpVersionInfo?.["User-Agent"] || "");
  return ua.includes("HeadlessChrome") ? "headless" : "headed";
}

export function buildChromiumArgs({
  profileDir,
  port,
  headed = false,
  viewport = DEFAULT_VIEWPORT,
  initialUrls = ["about:blank"],
  useMockKeychain = false,
}) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    `--window-size=${viewport.width},${viewport.height}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--lang=ja-JP",
  ];
  appendMockKeychainArg(args, useMockKeychain);
  if (!headed) {
    args.push("--headless=new");
  }
  args.push(...initialUrls);
  return args;
}

async function isCdpAlive(port) {
  try {
    recordConnection("cdp_probe");
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
      redirect: "error", signal: AbortSignal.timeout(1500),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function waitForCdpAlive(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await isCdpAlive(port);
    if (info) return info;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

export async function spawnDedicatedChromium({
  profileDir,
  port,
  headed = false,
  headlessLaunch = false,
  initialUrls = ["about:blank"],
  env = process.env,
  useMockKeychain = false,
  timeoutMs,
}) {
  const launchTimeoutMs = resolveLaunchTimeoutMs(timeoutMs);
  assertNoChildProcessDebug(env);
  assertNoUnsafePlaywrightDebug(env);
  assertCdpPortTransportCompatible(port);
  assertSafeBrowserMarkerPath(pidFilePath(profileDir));
  assertSafeBrowserMarkerPath(modeFilePath(profileDir));
  assertSafeBrowserMarkerPath(portFilePath(profileDir));
  assertSafeBrowserMarkerPath(browserIdentityFilePath(profileDir));
  const existingPid = readRecordedBrowserPid(profileDir);
  const existingPort = readRecordedBrowserPort(profileDir);
  if (
    (existingPid !== null && isProcessAlive(existingPid)) ||
    (existingPort !== null && existingPort !== port && await isCdpAlive(existingPort))
  ) {
    const guidancePort = existingPort ?? port;
    const command = `university-fetch browser-stop --browser-port ${guidancePort}`;
    throw new BrowserConnectionError(
      `Cannot launch dedicated Chromium while a recorded browser is still running on port ${guidancePort}. Run "${command}" first.`,
      {
        reason: "existing_browser_running",
        port: guidancePort,
        configured_port: port,
        recorded_pid: existingPid,
        remediation: command,
      }
    );
  }
  const chromium = await loadPlaywrightChromium();
  let exePath;
  try {
    exePath = chromium.executablePath();
  } catch (err) {
    throw chromiumLaunchError(err);
  }
  if (typeof exePath !== "string" || !exePath.trim()) {
    throw chromiumLaunchError({ code: "ENOENT" });
  }
  const args = buildChromiumArgs({
    profileDir,
    port,
    headed: headed && !headlessLaunch,
    initialUrls,
    useMockKeychain,
  });

  let child;
  try {
    child = spawn(exePath, args, {
      detached: true,
      stdio: "ignore",
      env: buildChromiumLaunchEnv(env),
    });
  } catch (err) {
    throw chromiumLaunchError(err);
  }

  await new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      child.off("error", onError);
      child.off("spawn", onSpawn);
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(chromiumLaunchError(err));
    };
    const onSpawn = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      signalSpawnedProcessTree(child.pid, "SIGTERM");
      reject(
        new UniversityFetchError(
          "BROWSER_LAUNCH_ERROR",
          "Could not launch dedicated Chromium browser.",
          { reason: "timeout", remediation: CHROMIUM_INSTALL_REMEDIATION }
        )
      );
    }, launchTimeoutMs);
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });

  child.unref();
  try {
    assertSafeBrowserMarkerPath(pidFilePath(profileDir));
    assertSafeBrowserMarkerPath(modeFilePath(profileDir));
    assertSafeBrowserMarkerPath(portFilePath(profileDir));
    assertSafeBrowserMarkerPath(browserIdentityFilePath(profileDir));
    // The old identity stamp belongs to the previous browser generation; remove
    // it only now that the replacement process has spawned.
    safeUnlinkBrowserMarker(browserIdentityFilePath(profileDir));
    writePrivateBrowserMarker(pidFilePath(profileDir), String(child.pid));
    writePrivateBrowserMarker(modeFilePath(profileDir), headed ? "headed" : "headless");
    writePrivateBrowserMarker(portFilePath(profileDir), String(port));
  } catch (err) {
    if (err?.code === "INVALID_ARGUMENT") {
      await terminateSpawnedChromium(child.pid);
      removeDedicatedBrowserMarkers(profileDir, { expectedPid: child.pid, expectedPort: port });
      throw err;
    }
    // Ignore PID/mode file write error
  }
  return child.pid;
}

function resolveBinary(candidates) {
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return candidates[candidates.length - 1];
}

function verifyBrowserOwner(dir, port, env = process.env, { expectedExecutable } = {}) {
  assertNoChildProcessDebug(env);
  try {
    const pid = Number(fs.readFileSync(pidFilePath(dir), "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 2) throw new Error();
    const lsofBin = resolveBinary(["/usr/sbin/lsof", "/usr/bin/lsof"]);
    const psBin = resolveBinary(["/bin/ps", "/usr/bin/ps"]);
    const listenersRaw = execFileSync(lsofBin, ["-nP", "-tiTCP:" + port, "-sTCP:LISTEN"], { encoding: "utf8" }).trim();
    const listeners = listenersRaw ? listenersRaw.split(/\s+/) : [];
    const birth = execFileSync(psBin, ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim();
    const stamp = path.join(dir, ".university-fetch-browser.identity");
    const command = execFileSync(psBin, ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
    let resolvedExpectedExecutable =
      typeof expectedExecutable === "string" && expectedExecutable.trim()
        ? expectedExecutable
        : null;
    if (!resolvedExpectedExecutable && loadedChromium) {
      try {
        const candidate = loadedChromium.executablePath();
        if (typeof candidate === "string" && candidate.trim()) {
          resolvedExpectedExecutable = candidate;
        }
      } catch {
        resolvedExpectedExecutable = null;
      }
    }
    // Fail closed: never reuse or terminate a process unless its executable
    // identity can be positively verified against Playwright Chromium.
    if (typeof resolvedExpectedExecutable !== "string" || !resolvedExpectedExecutable.trim()) {
      throw new Error("Chromium executable identity unavailable.");
    }
    try {
      const stat = fs.statSync(resolvedExpectedExecutable);
      if (!stat.isFile()) throw new Error("Chromium executable is not a regular file.");
      fs.accessSync(
        resolvedExpectedExecutable,
        process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK
      );
    } catch {
      throw new Error("Chromium executable identity unavailable.");
    }
    if (listeners.length === 0 || !listeners.every(id => Number(id) === pid) ||
        !command.startsWith(resolvedExpectedExecutable + " ") ||
        !(" " + command + " ").includes(" --user-data-dir=" + dir + " ") ||
        !(" " + command + " ").includes(" --remote-debugging-port=" + port + " ")) throw new Error();
    const identity = JSON.stringify({ pid, birth, port });
    if (fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") !== identity) throw new Error();
    if (!fs.existsSync(stamp)) fs.writeFileSync(stamp, identity, { mode: 0o600 });
    return pid;
  } catch (err) {
    if (err?.code === "INSECURE_DEBUG_ENV") throw err;
    throw new BrowserConnectionError("Cannot verify dedicated browser ownership", { port });
  }
}

function hasSingletonLock(profileDir) {
  try {
    fs.lstatSync(path.join(profileDir, "SingletonLock"));
    return true;
  } catch {
    return false;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitForDedicatedBrowserStopped(profileDir, port, pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cdpUp = await isCdpAlive(port);
    const pidUp = isProcessAlive(pid);
    const locked = hasSingletonLock(profileDir);
    if (!cdpUp && !pidUp && !locked) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return !isProcessAlive(pid);
}

async function terminateVerifiedDedicatedBrowser(profileDir, port, pid) {
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    if (err?.code !== "ESRCH") throw err;
  }
  if (await waitForDedicatedBrowserStopped(profileDir, port, pid, 5000)) return true;
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return !isProcessAlive(pid);
}

function unverifiedBrowserStopError(profileDir, guidancePort, recordedPid, extra = {}) {
  const command = `university-fetch browser-stop --browser-port ${guidancePort}`;
  return new BrowserConnectionError(
    `Cannot safely stop the dedicated browser for ${profileDir}: recorded PID ${recordedPid} is still running and ownership could not be verified on port ${guidancePort}. Run "${command}" to stop it explicitly.`,
    {
      reason: "ownership_unverified",
      port: guidancePort,
      recorded_pid: recordedPid,
      remediation: command,
      ...extra,
    }
  );
}

export async function stopDedicatedBrowser({
  profileDir,
  port,
  env,
  runtimeConfig,
  releaseManualLoginVpn = true,
  removeMarkers = true,
} = {}) {
  ({ port } = resolveBrowserConfig({ port, env, runtimeConfig }));
  const resolvedDir = resolveProfileDir(profileDir, env, runtimeConfig);
  const recordedPid = readRecordedBrowserPid(resolvedDir);
  const recordedPort = readRecordedBrowserPort(resolvedDir);
  let stopped = false;
  let verificationError = null;
  const warnings = [];
  let expectedExecutable = null;
  // Resolve executable identity lazily: a no-op browser-stop on a free port must
  // succeed even when Playwright is not installed.
  const resolveOwnerExecutable = async () => {
    if (expectedExecutable === null) {
      expectedExecutable = await resolveExpectedChromiumExecutable();
    }
    return expectedExecutable;
  };

  const cdpOnPort = await isCdpAlive(port);
  if (cdpOnPort) {
    try {
      const ownerExecutable = await resolveOwnerExecutable();
      const verifiedPid = verifyBrowserOwner(resolvedDir, port, env, { expectedExecutable: ownerExecutable });
      const targetPid = Number.isSafeInteger(verifiedPid) && verifiedPid > 0 ? verifiedPid : recordedPid;
      if (targetPid !== null) {
        const stoppedOk = await terminateVerifiedDedicatedBrowser(resolvedDir, port, targetPid);
        if (stoppedOk) {
          stopped = true;
        } else {
          verificationError = unverifiedBrowserStopError(resolvedDir, port, targetPid, {
            cause: "stop_timeout",
          });
        }
      }
    } catch (err) {
      if (err?.code === "INSECURE_DEBUG_ENV") throw err;
      verificationError = err;
    }
  }

  if (!stopped && recordedPort !== null && recordedPort !== port) {
    const recordedCdp = await isCdpAlive(recordedPort);
    if (recordedCdp) {
      try {
        const ownerExecutable = await resolveOwnerExecutable();
        const verifiedPid = verifyBrowserOwner(resolvedDir, recordedPort, env, { expectedExecutable: ownerExecutable });
        const targetPid = Number.isSafeInteger(verifiedPid) && verifiedPid > 0 ? verifiedPid : recordedPid;
        if (targetPid !== null) {
          const stoppedOk = await terminateVerifiedDedicatedBrowser(resolvedDir, recordedPort, targetPid);
          if (stoppedOk) {
            stopped = true;
          } else {
            verificationError = unverifiedBrowserStopError(resolvedDir, recordedPort, targetPid, {
              cause: "stop_timeout",
            });
          }
        }
      } catch (err) {
        if (err?.code === "INSECURE_DEBUG_ENV") throw err;
        verificationError = verificationError ?? err;
      }
    }
  }

  if (!stopped) {
    if (recordedPid !== null && isProcessAlive(recordedPid)) {
      const guidancePort = recordedPort ?? port;
      throw unverifiedBrowserStopError(resolvedDir, guidancePort, recordedPid, {
        configured_port: port,
        recorded_port: recordedPort,
      });
    }
    if (verificationError) {
      throw verificationError;
    }
  }

  if (removeMarkers) {
    removeDedicatedBrowserMarkers(resolvedDir);
  }

  if (releaseManualLoginVpn) {
    // Capture the persisted marker generation BEFORE either release path starts.
    // Otherwise a newer login that replaces the marker during an async in-memory
    // release could be mistaken for this stale cleanup target.
    let marker = null;
    try {
      marker = await withManualLoginVpnMarkerLock(resolvedDir, () =>
        readManualLoginVpnMarker(resolvedDir)
      );
    } catch (err) {
      if (err?.code === "INVALID_ARGUMENT") throw err;
      warnings.push(markerLockPendingWarning(err, null));
    }

    try {
      await releaseManualLoginVpnSession({ env, runtimeConfig });
    } catch {
      // browser-stop must succeed even when the helper is absent, unconfigured,
      // or the active VPN session belongs to another client.
    }

    if (marker) {
      let result = null;
      let releaseError = null;
      try {
        result = await releasePersistedManualLoginVpnSession({
          owner: marker.owner,
          releaseToken: marker.releaseToken,
          socketPath: marker.socketPath,
          env,
          runtimeConfig,
        });
      } catch (err) {
        releaseError = err;
        result = null;
      }
      if (isTerminalVpnReleaseResult(result)) {
        try {
          await removeManualLoginVpnMarkerIfMatches(resolvedDir, marker);
        } catch (err) {
          if (err?.code === "INVALID_ARGUMENT") throw err;
          warnings.push(markerLockPendingWarning(err, marker.releaseToken));
        }
      } else {
        warnings.push(vpnCleanupPendingWarning(result, releaseError, marker.releaseToken));
      }
    }
  }

  return {
    ok: true,
    stopped,
    port,
    profile_dir: resolvedDir,
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * Thin read-only wrapper around a Playwright Page for enumeration.
 * Exposes navigation (guarded by assertReadOnlyNavigationUrl), DOM evaluation,
 * and a tightly scoped `authenticateForm` helper used ONLY on login pages when
 * Keychain auto-login is configured.
 */
export class ReadOnlyPage {
  constructor(pwPage, guard) {
    this.guard = guard;
    this._page = pwPage;
  }

  async navigate(
    url,
    { waitMs = 1200, timeoutMs = 25000, waitForLoad = true, waitForNetworkIdle = false } = {}
  ) {
    assertReadOnlyNavigationUrl(url);
    const resp = await this._page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });
    if (waitForLoad) {
      await this._page
        .waitForLoadState("load", { timeout: Math.min(timeoutMs, 15000) })
        .catch(() => {});
    }
    if (waitForNetworkIdle) {
      await this._page
        .waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 8000) })
        .catch(() => {});
    }
    if (waitMs > 0) {
      await this._page.waitForTimeout(waitMs);
    }
    return resp;
  }

  /**
   * Read-only navigation for Layer 2 (resolve_items), guarded by assertSafeResolveUrl.
   * Returns the main Playwright Response (or null).
   */
  async navigateForResolve(
    url,
    {
      kindHint = "unknown",
      waitMs = 1200,
      timeoutMs = 25000,
      waitForLoad = true,
      waitForNetworkIdle = false,
    } = {}
  ) {
    assertSafeResolveUrl(url, { kindHint });
    const resp = await this._page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });
    if (waitForLoad) {
      await this._page
        .waitForLoadState("load", { timeout: Math.min(timeoutMs, 15000) })
        .catch(() => {});
    }
    if (waitForNetworkIdle) {
      await this._page
        .waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 8000) })
        .catch(() => {});
    }
    if (waitMs > 0) {
      await this._page.waitForTimeout(waitMs);
    }
    return resp;
  }

  frames() {
    return this._page.frames();
  }

  url() {
    return this._page.url();
  }

  async waitForTimeout(ms) {
    return this._page.waitForTimeout(ms);
  }

  async evaluate(fn, ...args) {
    if (args.length === 0) {
      return this._page.evaluate(fn);
    }
    if (args.length === 1) {
      return this._page.evaluate(fn, args[0]);
    }
    return this._page.evaluate(
      ([fnSrc, evalArgs]) => {
        // eslint-disable-next-line no-new-func
        const f = new Function(`return (${fnSrc})`)();
        return f(...evalArgs);
      },
      [fn.toString(), args]
    );
  }

  async waitForCondition(fn, { timeoutMs = 10000, intervalMs = 300 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this._page.evaluate(fn).catch(() => false);
      if (ok) return true;
      await this._page.waitForTimeout(intervalMs);
    }
    return false;
  }

  async withWebClassLogin(operation) {
    const mainFrame = this._page.mainFrame();
    const resetConsent = (frame) => {
      if (frame === mainFrame) this.guard.setWebClassLoginFrame(mainFrame);
    };
    this.guard.setWebClassLoginFrame(mainFrame);
    this._page.on("framenavigated", resetConsent);
    try {
      return await operation();
    } finally {
      this._page.off("framenavigated", resetConsent);
      this.guard.setWebClassLoginFrame(null);
    }
  }

  /**
   * Scoped login form helper: ONLY allowed on idp.hosei.ac.jp or cms.cis.k.hosei.ac.jp/login/.
   * Never callable on course/quiz/assignment pages.
   */
  async submitLoginForm({ userSelector, passSelector, submitSelector, username, password }) {
    assertNoUnsafePlaywrightDebug(this.config?.env);
    const currentUrl = this._page.url();
    const pageUrl = new URL(currentUrl);
    const allowedLoginHost =
      pageUrl.origin === "https://idp.hosei.ac.jp" ||
      (pageUrl.origin === DEFAULT_URLS.moodleOrigin && pageUrl.pathname === "/login/index.php");
    if (!allowedLoginHost) {
      throw new Error(`Refused to submit login form on non-login URL: ${currentUrl}`);
    }
    const submit = this._page.locator(submitSelector).first();
    const action = await submit.evaluate(btn => btn.hasAttribute("formaction") ? btn.formAction : btn.form?.action);
    const openAm = pageUrl.origin === "https://idp.hosei.ac.jp" && pageUrl.pathname === "/openam/XUI/";
    const verifiedForm = action && isLoginEndpoint(new URL(action)) && new URL(action).origin === pageUrl.origin;
    const source = pageUrl.hostname === "idp.hosei.ac.jp" ? "webclass" : "moodle";
    if (!openAm && !verifiedForm) {
      throw new SessionRequiredError(source, "ログイン送信先を確認できません。専用ブラウザでの手動ログインが必要です。");
    }
    try {
      await this._page.fill(userSelector, username);
      await this._page.fill(passSelector, password);
      if (verifiedForm) this.guard.allowLoginPost(this._page.mainFrame(), action);
      await Promise.all([
        this._page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {}),
        submit.click(),
      ]);
    } catch {
      // Playwright's call log can include the literal value passed to fill().
      throw new SessionRequiredError(source, "ログインフォームの操作に失敗しました。専用ブラウザで確認してください。");
    } finally {
      this.guard.allowLoginPost(null);
    }
    await this._page.waitForTimeout(2000);
  }

  /**
   * Scoped OpenAM SAML2 attribute consent helper:
   * ONLY allowed on https://idp.hosei.ac.jp/openam/saml2/consent/.
   * Arms a single one-shot consent agree POST and clicks the Accept button.
   */
  async acceptOpenAmConsent({ timeoutMs = 15000 } = {}) {
    const currentUrl = this._page.url();
    const pageUrl = new URL(currentUrl);
    if (pageUrl.origin !== HOPPII_CONSENT_ORIGIN || pageUrl.pathname !== "/openam/saml2/consent/") {
      throw new Error(`Refused to accept SAML consent on non-consent URL: ${currentUrl}`);
    }
    const frame = this._page.mainFrame();
    const acceptButton = this._page.locator("button:visible")
      .filter({ hasText: /^\s*(?:Accept|同意)\s*$/ })
      .or(this._page.locator('input[type="submit"]:visible:is([value="Accept"], [value="同意"])'));
    const deadline = Date.now() + Math.min(timeoutMs, 5000);
    while (this._page.url() === currentUrl) {
      const count = await acceptButton.count();
      if (count > 1) return false;
      if (count === 1 && this.guard.canApproveConsent(frame)) break;
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (this._page.url() !== currentUrl || !this.guard.allowOnceConsentAgree(frame)) return false;
    try {
      await Promise.all([
        this._page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: timeoutMs }).catch(() => {}),
        acceptButton.click({ timeout: Math.min(timeoutMs, 5000) }),
      ]);
      return true;
    } finally {
      this.guard.allowOnceConsentAgree(null);
    }
  }
}

const HOPPII_CONSENT_ORIGIN = "https://idp.hosei.ac.jp";
const HOPPII_CONSENT_KEY = "saml2attributeConsent-/usr";

async function readHoppiiConsentHistory(context) {
  const url = HOPPII_CONSENT_ORIGIN + "/";
  const page = await context.newPage();
  try {
    // OpenAM stores its encrypted consent history in localStorage. Use a local
    // synthetic document to read that single key without loading university code.
    await page.route("**/*", route => {
      if (route.request().url() === url && route.request().isNavigationRequest()) {
        return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
      }
      return route.abort();
    });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    return await page.evaluate(key => localStorage.getItem(key), HOPPII_CONSENT_KEY);
  } finally {
    await page.close();
  }
}

// The MCP process keeps a persistent profile open over Playwright's inherited
// Chromium debugging pipe. Each operation still uses a separate guarded context.
const pipeProfiles = new Map();
const cookieWrites = new Map();

async function openPipeProfile(profileDir, headed, port, env, runtimeConfig, {
  useMockKeychain = false,
  timeoutMs,
} = {}) {
  const launchTimeoutMs = resolveLaunchTimeoutMs(timeoutMs);
  let launch = pipeProfiles.get(profileDir);
  if (!launch) {
    launch = (async () => {
      const chromium = await loadPlaywrightChromium();
      let executablePath = null;
      let chromiumCheckError = null;
      let rawExecutablePath = "";
      try {
        executablePath = validateChromiumExecutable(chromium);
      } catch (err) {
        chromiumCheckError = err;
        try {
          const candidate = chromium.executablePath();
          if (typeof candidate === "string") rawExecutablePath = candidate;
        } catch {
          rawExecutablePath = "";
        }
      }
      // Detect any dedicated CDP daemon (e.g. from `login` or a prior CLI run)
      // before deciding whether this launch may migrate its cookies or stop it.
      let migratedCookies = [];
      let hasMigratedDedicated = false;
      let existingPort = null;
      if (fs.existsSync(pidFilePath(profileDir))) {
        if (await isCdpAlive(port)) {
          existingPort = port;
        } else {
          const recordedPort = readRecordedBrowserPort(profileDir);
          if (recordedPort !== null && recordedPort !== port && await isCdpAlive(recordedPort)) {
            existingPort = recordedPort;
          }
        }
      }
      if (chromiumCheckError) {
        const rawExecutablePathExists =
          typeof rawExecutablePath === "string" &&
          rawExecutablePath.length > 0 &&
          fs.existsSync(rawExecutablePath);
        // Fail fast before touching an existing CDP browser whenever the
        // Chromium executable cannot be validated. Also reject existing
        // non-executable files/directories immediately so callers receive the
        // actionable chromium_not_installed error. A missing executable path
        // with no existing browser keeps the legacy launch attempt so the
        // launch failure classification/remediation remains compatible.
        if (existingPort !== null || rawExecutablePathExists) {
          throw chromiumCheckError;
        }
      }
      // If a dedicated CDP daemon still holds this profile's SingletonLock,
      // verify ownership, preserve its Session Cookies, and hand off cleanly.
      if (existingPort !== null) {
        let owned = false;
        try {
          verifyBrowserOwner(profileDir, existingPort, env, { expectedExecutable: executablePath });
          owned = true;
        } catch (err) {
          if (err?.code === "INSECURE_DEBUG_ENV") throw err;
          // Never touch or stop an unowned browser process on `port`.
        }
        if (owned) {
          const capture = await captureDedicatedBrowserCookies(existingPort, launchTimeoutMs);
          if (!capture.ok) {
            throw cookieCaptureFailureError(existingPort, capture, {
              configured_port: port,
            });
          }
          migratedCookies = capture.cookies;
          hasMigratedDedicated = true;
          await stopDedicatedBrowser({
            profileDir,
            port: existingPort,
            env,
            runtimeConfig,
            releaseManualLoginVpn: false,
            removeMarkers: false,
          });
        }
      }

      const launchEnv = env ?? process.env;
      assertNoChildProcessDebug(launchEnv);
      assertNoUnsafePlaywrightDebug(launchEnv);
      const args = appendMockKeychainArg(["--lang=ja-JP"], useMockKeychain);
      const launchOptions = {
        channel: "chromium",
        headless: !headed,
        chromiumSandbox: true,
        viewport: DEFAULT_VIEWPORT,
        args,
        timeout: launchTimeoutMs,
        handleSIGINT: false,
        handleSIGTERM: false,
        env: buildChromiumLaunchEnv(launchEnv),
      };
      if (chromiumCheckError) {
        if (!rawExecutablePath) throw chromiumCheckError;
        launchOptions.executablePath = rawExecutablePath;
      }
      let context;
      try {
        context = await chromium.launchPersistentContext(profileDir, launchOptions);
      } catch (err) {
        if (
          chromiumCheckError &&
          /executable (?:does not|doesn't) exist/i.test(String(err?.message || ""))
        ) {
          throw chromiumNotInstalledError(err);
        }
        if (err?.code === "INSECURE_DEBUG_ENV" || err?.code === "BROWSER_LAUNCH_ERROR") {
          throw err;
        }
        throw new BrowserConnectionError(
          "Could not launch dedicated Chromium browser.",
          { reason: classifyBrowserLaunchError(err) }
        );
      }
      if (hasMigratedDedicated) {
        removeDedicatedBrowserMarkers(profileDir);
      }
      if (migratedCookies.length) {
        await context.addCookies(migratedCookies).catch(() => {});
      }
      return context;
    })();
    pipeProfiles.set(profileDir, launch);
    const forget = () => {
      if (pipeProfiles.get(profileDir) === launch) pipeProfiles.delete(profileDir);
    };
    launch.then(context => context.once("close", forget), forget);
  }
  return launch;
}

export async function closePipeBrowsers() {
  await Promise.allSettled([...pipeProfiles.values()].map(async launch => (await launch).close()));
}

/**
 * Uses the dedicated persistent profile for session cookies and isolated operation
 * contexts for guarded requests. The MCP pipe browser is owned by its Node process.
 */
export class DedicatedBrowser {
  constructor(browser, context, profileDir, port) {
    this._browser = browser;
    this._context = context;
    this.profileDir = profileDir;
    this.port = port;
  }

  static async launch({
    profileDir,
    port,
    transport,
    headed = false,
    env,
    runtimeConfig,
    pythonBin,
    useMockKeychain = false,
    timeoutMs,
  } = {}) {
    const launchTimeoutMs = resolveLaunchTimeoutMs(timeoutMs);
    assertNoUnsafePlaywrightDebug(env);
    ({ port, transport } = resolveBrowserConfig({ port, transport, env, runtimeConfig }));
    const chromium = await loadPlaywrightChromium();
    let expectedExecutable = null;
    const resolvedDir = resolveProfileDir(profileDir, env, runtimeConfig);
    const opConfig = { env, runtimeConfig, ...(pythonBin !== undefined ? { pythonBin } : {}) };
    if (transport === "pipe") {
      try {
        recordConnection("cdp_session");
        const persistent = await openPipeProfile(resolvedDir, headed, port, env, runtimeConfig, {
          useMockKeychain,
          timeoutMs: launchTimeoutMs,
        });
        return await this.createOperation(persistent.browser(), persistent, resolvedDir, null, opConfig);
      } catch (err) {
        if (
          err?.code === "INSECURE_DEBUG_ENV" ||
          err?.code === "BROWSER_LAUNCH_ERROR" ||
          err?.code === "BROWSER_CONNECTION_ERROR"
        ) {
          throw err;
        }
        throw new BrowserConnectionError(
          "Failed to open dedicated Chromium over its debugging pipe.",
          { reason: classifyBrowserLaunchError(err) }
        );
      }
    }
    const recordedBrowserPresent = fs.existsSync(pidFilePath(resolvedDir));
    assertCdpPortTransportCompatible(
      port,
      recordedBrowserPresent ? { existing_browser_preserved: true } : {}
    );
    // Resolve and validate Playwright Chromium before inspecting, verifying,
    // or migrating any live CDP browser. Missing or non-executable Chromium
    // fails closed with actionable guidance and leaves the live browser
    // untouched on both same-port and different-port launches.
    expectedExecutable = validateChromiumExecutable(chromium);
    let alive = await isCdpAlive(port);
    let migratedCookies = [];

    // If a headed daemon is running (e.g. left open after `login`) and a normal headless
    // command is invoked, preserve all Session Cookies and transition cleanly to headless.
    if (alive) {
      verifyBrowserOwner(resolvedDir, port, env, { expectedExecutable });
      const currentMode = readDaemonMode(resolvedDir, alive);
      const desiredMode = headed ? "headed" : "headless";
      if (currentMode !== desiredMode) {
        assertCdpPortTransportCompatible(port);
        expectedExecutable = await assertChromiumExecutableAvailable();
        const capture = await captureDedicatedBrowserCookies(port, launchTimeoutMs);
        if (!capture.ok) {
          throw cookieCaptureFailureError(port, capture);
        }
        migratedCookies = capture.cookies;
        await stopDedicatedBrowser({
          profileDir: resolvedDir,
          port,
          env,
          runtimeConfig,
          releaseManualLoginVpn: false,
          removeMarkers: false,
        });
        alive = null;
      }
    } else if (fs.existsSync(pidFilePath(resolvedDir))) {
      const recordedPort = readRecordedBrowserPort(resolvedDir);
      if (recordedPort !== null && recordedPort !== port) {
        const recordedCdp = await isCdpAlive(recordedPort);
        if (recordedCdp) {
          // Resolve and verify the browser recorded for this profile before
          // spawning a replacement; otherwise Chromium's profile lock makes the
          // new launch fail while the old browser is left running.
          expectedExecutable = await assertChromiumExecutableAvailable();
          verifyBrowserOwner(resolvedDir, recordedPort, env, { expectedExecutable });
          await assertBrowserPortAvailableForLaunch(port, { existing_browser_preserved: true });
          const capture = await captureDedicatedBrowserCookies(recordedPort, launchTimeoutMs);
          if (!capture.ok) {
            throw cookieCaptureFailureError(recordedPort, capture, {
              configured_port: port,
              recorded_port: recordedPort,
            });
          }
          migratedCookies = capture.cookies;
          await stopDedicatedBrowser({
            profileDir: resolvedDir,
            port,
            env,
            runtimeConfig,
            releaseManualLoginVpn: false,
            removeMarkers: false,
          });
          alive = null;
        }
      }
    }

    if (!alive) {
      const recordedPort = fs.existsSync(pidFilePath(resolvedDir))
        ? readRecordedBrowserPort(resolvedDir)
        : null;
      const recordedPid = readRecordedBrowserPid(resolvedDir);
      if (recordedPid !== null && isProcessAlive(recordedPid)) {
        throw unverifiedBrowserStopError(resolvedDir, recordedPort ?? port, recordedPid, {
          configured_port: port,
          recorded_port: recordedPort,
        });
      }
    }

    let spawnedPid = null;
    const cleanupSpawned = async () => {
      if (spawnedPid === null) return;
      const pid = spawnedPid;
      spawnedPid = null;
      await terminateSpawnedChromium(pid);
      removeDedicatedBrowserMarkers(resolvedDir, { expectedPid: pid, expectedPort: port });
    };

    if (!alive) {
      await assertBrowserPortAvailableForLaunch(port);
      expectedExecutable = await resolveChromiumExecutablePath({ chromium });
      spawnedPid = await spawnDedicatedChromium({
        profileDir: resolvedDir,
        port,
        headed,
        env,
        useMockKeychain,
        timeoutMs: launchTimeoutMs,
      });
      alive = await waitForCdpAlive(port, launchTimeoutMs);
      if (!alive) {
        await cleanupSpawned();
        throw new BrowserConnectionError(
          "Dedicated Chromium failed to start.",
          { reason: "timeout", port }
        );
      }
    }

    try {
      verifyBrowserOwner(resolvedDir, port, env, { expectedExecutable });
      recordConnection("cdp_session");
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: launchTimeoutMs });
      const persistent = browser.contexts()[0];
      if (migratedCookies.length) await persistent.addCookies(migratedCookies);
      const operation = await this.createOperation(browser, persistent, resolvedDir, port, opConfig);
      spawnedPid = null;
      return operation;
    } catch (err) {
      await cleanupSpawned();
      if (
        err?.code === "INSECURE_DEBUG_ENV" ||
        err?.code === "BROWSER_LAUNCH_ERROR" ||
        err?.code === "BROWSER_CONNECTION_ERROR"
      ) {
        throw err;
      }
      throw new BrowserConnectionError(
        "Failed to connect to dedicated Chromium.",
        { reason: classifyBrowserLaunchError(err), port }
      );
    }
  }

  static async createOperation(browser, persistent, profileDir, port, config) {
    const cookies = await persistent.cookies();
    const hoppiiConsentHistory = await readHoppiiConsentHistory(persistent);
    const origins = hoppiiConsentHistory ? [{
      origin: HOPPII_CONSENT_ORIGIN,
      localStorage: [{ name: HOPPII_CONSENT_KEY, value: hoppiiConsentHistory }],
    }] : [];
    const context = await browser.newContext({
      serviceWorkers: "block", storageState: { cookies, origins }, viewport: DEFAULT_VIEWPORT,
    });
    const dedicated = new DedicatedBrowser(browser, context, profileDir, port);
    Object.defineProperty(dedicated, "config", { value: config });
    dedicated.persistentContext = persistent;
    dedicated.initialCookies = cookies;
    dedicated.guard = await installReadOnlyRouteGuard(context, { hoppiiConsentHistory });
    await context.routeWebSocket("**/*", ws => {
      dedicated.guard.audit.total_requests++;
      dedicated.guard.audit.blocked_requests.push({ method: "WS", reason: "WEBSOCKET_DISABLED" });
      ws.close();
    });
    return dedicated;
  }

  async withPage(fn) {
    const pwPage = await this._context.newPage();
    await pwPage.setViewportSize(DEFAULT_VIEWPORT).catch(() => {});
    const roPage = new ReadOnlyPage(pwPage, this.guard);
    Object.defineProperty(roPage, "config", { value: this.config });
    try {
      return await fn(roPage, pwPage);
    } finally {
      await pwPage.close().catch(() => {});
    }
  }

  get request() {
    if (!this._request) {
      this._request = auditedRequest(this._context.request, this.guard.audit);
      const host = new URL(DEFAULT_URLS.moodleOrigin).hostname;
      const sessionCookies = (this.initialCookies ?? [])
        .filter(({ name, domain }) => name.startsWith("MoodleSession") &&
          (host === domain || (domain.startsWith(".") && host.endsWith(domain))))
        .map(({ name, domain, path, value }) => JSON.stringify([name, domain, path, value])).sort();
      if (sessionCookies.length) {
        this._request.moodleSession = {
          profile: this.profileDir,
          id: createHash("sha256").update(JSON.stringify(sessionCookies)).digest("hex"),
        };
      }
    }
    return this._request;
  }

  get webClassTimelineRequest() {
    return auditedRequest(this._context.request, this.guard.audit, { webClassTimeline: true });
  }

  get hoppiiListRequest() {
    return auditedRequest(this._context.request, this.guard.audit, { hoppiiRead: "list" });
  }

  // A configured account alone cannot distinguish a manual login in the same profile.
  // Expose only an opaque binding for the portal session of this isolated operation.
  async hoppiiSessionId() {
    const portal = DEFAULT_URLS.hoppiiPortal;
    const sessions = (await this._context.cookies(portal))
      .filter(({ name, value }) => /^PHPSESSID$/i.test(name) && value)
      .map(({ domain, path, value }) => JSON.stringify([domain, path, value])).sort();
    return sessions.length ? createHash("sha256").update(JSON.stringify(sessions)).digest("hex") : null;
  }

  get hoppiiDetailRequest() {
    return auditedRequest(this._context.request, this.guard.audit, { hoppiiRead: "detail" });
  }

  get downloadRequest() {
    return auditedRequest(this._context.request, this.guard.audit, { artifactOnly: true });
  }

  async close() {
    // Disconnect CDP only; keep the dedicated browser process alive to preserve Session Cookies.
    // Serialize the comparison and write together. Two operations may have
    // started from the same profile before either completed a login.
    const previous = cookieWrites.get(this.profileDir) ?? Promise.resolve();
    const write = previous.catch(() => {}).then(async () => {
      const cookieKey = cookie => JSON.stringify([cookie.domain, cookie.path, cookie.name, cookie.partitionKey]);
      const initial = new Map(this.initialCookies.map(c => [cookieKey(c), JSON.stringify(c)]));
      const current = new Map((await this.persistentContext.cookies()).map(c => [cookieKey(c), JSON.stringify(c)]));
      const changed = (await this._context.cookies()).filter(c => {
        const key = cookieKey(c);
        return initial.get(key) === current.get(key) && initial.get(key) !== JSON.stringify(c);
      });
      if (changed.length) await this.persistentContext.addCookies(changed);
    });
    cookieWrites.set(this.profileDir, write);
    try {
      await write;
    } finally {
      if (cookieWrites.get(this.profileDir) === write) cookieWrites.delete(this.profileDir);
      await this._context.close().catch(() => {});
      if (this.port !== null) await this._browser.close().catch(() => {});
    }
  }
}

const MANUAL_LOGIN_SOURCES = new Set(["webclass", "moodle", "all"]);

function validateManualLoginSource(source) {
  const message = "Invalid login source. Specify --source webclass, moodle, or all.";
  if (typeof source !== "string") {
    throw new UniversityFetchError("INVALID_ARGUMENT", message);
  }
  const normalized = source.trim();
  if (!MANUAL_LOGIN_SOURCES.has(normalized)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", message);
  }
  return normalized;
}

function manualLoginVpnSummary(result, fallbackMode) {
  if (result && typeof result === "object") {
    return {
      mode: typeof result.mode === "string" ? result.mode : fallbackMode ?? null,
      via: typeof result.via === "string" ? result.via : null,
      owned: result.owned === true,
      retained: result.retained === true,
    };
  }
  return { mode: fallbackMode ?? null, via: null, owned: false, retained: false };
}

function manualLoginVpnWarning(error) {
  const safeCode = "VPN_UNAVAILABLE";
  if (error instanceof UniversityFetchError) {
    return {
      code: typeof error.code === "string" && error.code ? error.code : safeCode,
      source: "moodle",
      message: typeof error.message === "string" && error.message
        ? error.message
        : "Moodle VPN is unavailable for manual login.",
      ...vpnWarning(error),
    };
  }
  return {
    code: safeCode,
    source: "moodle",
    message: "Moodle VPN is unavailable for manual login.",
  };
}

async function inspectOwnedDedicatedBrowser(profileDir, port, env = process.env) {
  if (!fs.existsSync(pidFilePath(profileDir))) return null;
  const cdpInfo = await isCdpAlive(port);
  if (!cdpInfo) return null;
  let pid;
  try {
    const expectedExecutable = await resolveExpectedChromiumExecutable();
    pid = verifyBrowserOwner(profileDir, port, env, { expectedExecutable });
  } catch (err) {
    if (err?.code === "INSECURE_DEBUG_ENV") throw err;
    return null;
  }
  return { pid, cdpInfo, mode: readDaemonMode(profileDir, cdpInfo) };
}

function classifyCookieCaptureFailure(err) {
  const name = String(err?.name || "");
  const message = String(err?.message || "");
  if (name === "TimeoutError" || /timeout/i.test(message)) return "timeout";
  return "capture_failed";
}

async function captureDedicatedBrowserCookies(port, timeoutMs) {
  const chromium = await loadPlaywrightChromium();
  let browser = null;
  try {
    recordConnection("cdp_session");
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: timeoutMs });
    const context = browser.contexts()[0];
    if (!context) return { ok: false, reason: "no_default_context" };
    const cookies = await context.cookies();
    if (!Array.isArray(cookies)) return { ok: false, reason: "invalid_cookie_payload" };
    return { ok: true, cookies };
  } catch (err) {
    return { ok: false, reason: classifyCookieCaptureFailure(err) };
  } finally {
    if (browser && typeof browser.close === "function") {
      try {
        await browser.close();
      } catch {
        // ignore disconnect errors
      }
    }
  }
}

function cookieCaptureFailureError(port, capture, extra = {}) {
  return new BrowserConnectionError(
    "Could not export the existing browser session cookies; the running browser was left untouched. Retry the command.",
    {
      reason: "cookie_capture_failed",
      capture_reason: capture?.reason ?? "capture_failed",
      retryable: true,
      port,
      existing_browser_preserved: true,
      ...extra,
    }
  );
}

const MANUAL_LOGIN_NAVIGATION_TIMEOUT_MS = 5000;

function classifyLoginNavigationFailure(err) {
  const name = String(err?.name || "");
  const message = String(err?.message || "");
  if (name === "TimeoutError" || /timeout/i.test(message)) return "timeout";
  return "navigation_failed";
}

async function cancelPendingLoginNavigation(page) {
  try {
    const context = typeof page?.context === "function" ? page.context() : null;
    if (!context || typeof context.newCDPSession !== "function") return;
    const session = await context.newCDPSession(page);
    try {
      await session.send("Page.stopLoading");
    } finally {
      try {
        await session.detach?.();
      } catch {
        // ignore detach errors
      }
    }
  } catch {
    // Best effort: keep the tab as-is if CDP load cancellation is unavailable.
  }
}

function isChromiumErrorPageUrl(value) {
  const url = String(value || "");
  return /^chrome-error:/i.test(url) || /chromewebdata/i.test(url);
}

function readPageUrl(page) {
  try {
    return typeof page?.url === "function" ? String(page.url() || "") : "";
  } catch {
    return "";
  }
}

async function navigateManualLoginPage(page, url) {
  try {
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: MANUAL_LOGIN_NAVIGATION_TIMEOUT_MS,
    });
    const landedUrl = readPageUrl(page);
    if (isChromiumErrorPageUrl(landedUrl)) {
      return { url, ok: false, reason: "error_page" };
    }
    if (landedUrl === "about:blank") {
      return { url, ok: false, reason: "navigation_failed" };
    }
    return { url, ok: true };
  } catch (err) {
    const reason = classifyLoginNavigationFailure(err);
    // Never navigate the tab to about:blank on a slow/failed login page: keep
    // the target tab open so it can finish loading or be refreshed. Only
    // cancel the wedged network request so later CDP reconnects are not
    // blocked by an indefinitely pending navigation.
    await cancelPendingLoginNavigation(page);
    if (isChromiumErrorPageUrl(readPageUrl(page))) {
      return { url, ok: false, reason: "error_page" };
    }
    return { url, ok: false, reason };
  }
}

function summarizeManualLoginNavigation(attemptedUrls, results) {
  const opened = [];
  const failed = [];
  const warnings = [];
  for (const result of results) {
    if (result.ok) {
      opened.push(result.url);
      continue;
    }
    failed.push(result.url);
    const reason = result.reason === "timeout" ? "timeout" : result.reason || "navigation_failed";
    warnings.push({
      code: "LOGIN_NAVIGATION_FAILED",
      source: "login",
      url: result.url,
      reason,
      retryable: true,
      message:
        reason === "timeout"
          ? `ログインページの読み込みがタイムアウトしました: ${result.url}. 専用ブラウザのタブを再読み込みするか、\`university-fetch login\` を再実行してください。`
          : `ログインページを開けませんでした (${reason}): ${result.url}. 専用ブラウザの状態を確認し、\`university-fetch login\` を再実行してください。`,
    });
  }
  return {
    attempted_urls: [...attemptedUrls],
    opened_urls: opened,
    failed_urls: failed,
    navigation_ok: failed.length === 0,
    navigation_failed: failed.length > 0,
    navigation_status: failed.length === 0 ? "ok" : opened.length === 0 ? "failed" : "partial",
    warnings,
  };
}

async function openUrlsInExistingBrowser(port, urls, timeoutMs) {
  const chromium = await loadPlaywrightChromium();
  recordConnection("cdp_session");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: timeoutMs });
  try {
    const context = browser.contexts()[0];
    if (!context) {
      throw new BrowserConnectionError("Dedicated Chromium has no default browser context.", { port });
    }
    const results = [];
    for (const url of urls) {
      let page = null;
      try {
        page = await context.newPage();
      } catch {
        results.push({ url, ok: false, reason: "page_open_failed" });
        continue;
      }
      results.push(await navigateManualLoginPage(page, url));
    }
    return summarizeManualLoginNavigation(urls, results);
  } finally {
    if (browser && typeof browser.close === "function") {
      try {
        await browser.close();
      } catch {
        // ignore disconnect errors
      }
    }
  }
}

async function restoreCookiesAndOpenUrls(port, cookies, urls, timeoutMs) {
  const chromium = await loadPlaywrightChromium();
  recordConnection("cdp_session");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: timeoutMs });
  try {
    const context = browser.contexts()[0];
    if (!context) {
      throw new BrowserConnectionError("Dedicated Chromium has no default browser context.", { port });
    }
    if (Array.isArray(cookies) && cookies.length > 0) {
      await context.addCookies(cookies);
    }
    const existingPages = typeof context.pages === "function" ? context.pages() : [];
    const results = [];
    for (let index = 0; index < urls.length; index++) {
      let page = existingPages[index] ?? null;
      if (!page) {
        try {
          if (typeof context.newPage !== "function") throw new Error("newPage unavailable");
          page = await context.newPage();
        } catch {
          results.push({ url: urls[index], ok: false, reason: "page_open_failed" });
          continue;
        }
      }
      results.push(await navigateManualLoginPage(page, urls[index]));
    }
    for (const extraPage of existingPages.slice(urls.length)) {
      if (typeof extraPage?.close === "function") {
        await extraPage.close().catch(() => {});
      }
    }
    return summarizeManualLoginNavigation(urls, results);
  } finally {
    if (browser && typeof browser.close === "function") {
      try {
        await browser.close();
      } catch {
        // ignore disconnect errors
      }
    }
  }
}

/**
 * Launch the dedicated Chromium browser in visible (headed) mode with the local CDP port enabled
 * so the user can manually sign in to Hoppii (WebClass) and/or CIS Moodle.
 * Leave the browser running (or minimized) so Session Cookies remain live for CLI invocations.
 */
export async function openManualLoginBrowser({
  source = "all",
  profileDir,
  port, env, runtimeConfig, vpnMode, probe, vpnFallback = withMoodleVpnFallback,
  useMockKeychain = false,
  headlessLaunch = false,
} = {}) {
  const normalizedSource = validateManualLoginSource(source);
  assertNoUnsafePlaywrightDebug(env);
  await loadPlaywrightChromium();
  const options = { mode: vpnMode, env, runtimeConfig, probe };
  let sources = await prepareSources(normalizedSource, ["webclass", "moodle"], options, vpnFallback);
  const warnings = [];
  let manualLoginVpn = null;
  let manualLoginVpnAcquired = false;
  let resolvedVpnMode = null;
  try {
    resolvedVpnMode = resolveVpnMode({ mode: vpnMode, env, runtimeConfig });
  } catch {
    resolvedVpnMode = vpnMode ?? null;
  }
  const acquireManualLoginVpn = () => {
    if (typeof vpnFallback?.acquireForManualLogin === "function") {
      return vpnFallback.acquireForManualLogin(options);
    }
    return vpnFallback?.preflight?.(options);
  };

  if (normalizedSource === "moodle") {
    const acquired = await acquireManualLoginVpn();
    manualLoginVpn = manualLoginVpnSummary(acquired, resolvedVpnMode ?? "helper");
    manualLoginVpnAcquired = manualLoginVpn.owned === true;
  } else if (
    normalizedSource === "all" &&
    sources.includes("moodle") &&
    resolvedVpnMode === "helper"
  ) {
    try {
      const acquired = await acquireManualLoginVpn();
      manualLoginVpn = manualLoginVpnSummary(acquired, "helper");
      manualLoginVpnAcquired = manualLoginVpn.owned === true;
    } catch (err) {
      warnings.push(manualLoginVpnWarning(err));
      sources = sources.filter((value) => value !== "moodle");
      manualLoginVpn = { mode: "helper", via: null, owned: false, retained: false };
    }
  }

  let manualLoginVpnMarkerWritten = false;
  let manualLoginVpnMarkerRecord = null;
  let markerProfileDir = null;
  const vpnSummary = () => manualLoginVpn ?? {
    mode: resolvedVpnMode,
    via: null,
    owned: false,
    retained: false,
  };
  try {
    ({ port } = resolveBrowserConfig({ port, env, runtimeConfig }));
    const resolvedDir = resolveProfileDir(profileDir, env, runtimeConfig);
    markerProfileDir = resolvedDir;
    assertCdpPortTransportCompatible(
      port,
      fs.existsSync(pidFilePath(resolvedDir)) ? { existing_browser_preserved: true } : {}
    );
    const urls = [];
    if (sources.includes("webclass")) {
      urls.push(DEFAULT_URLS.hoppiiPortal);
    }
    if (sources.includes("moodle")) {
      urls.push(`${DEFAULT_URLS.moodleOrigin}/my/courses.php`);
    }
    const launchTimeoutMs = resolveLaunchTimeoutMs();

    const writeManualLoginVpnMarker = async () => {
      if (!manualLoginVpnAcquired) return;
      let info = null;
      try {
        const getter = vpnFallback?.getManualLoginVpnSession;
        if (typeof getter === "function") info = getter(options);
      } catch {
        info = null;
      }
      if (
        !info ||
        typeof info.owner !== "string" || !info.owner ||
        typeof info.releaseToken !== "string" || !info.releaseToken ||
        typeof info.socketPath !== "string" || !info.socketPath
      ) {
        return;
      }
      const markerId = randomBytes(16).toString("hex");
      const createdAt = new Date().toISOString();
      const sessionId = typeof info.sessionId === "string" && info.sessionId ? info.sessionId : null;
      const payload = {
        version: 1,
        owner: info.owner,
        release_token: info.releaseToken,
        socket_path: info.socketPath,
        marker_id: markerId,
        created_at: createdAt,
        ...(sessionId ? { session_id: sessionId } : {}),
      };
      const raw = `${JSON.stringify(payload)}\n`;
      await withManualLoginVpnMarkerLock(resolvedDir, () => {
        writePrivateBrowserMarker(manualLoginVpnMarkerPath(resolvedDir), raw);
      });
      manualLoginVpnMarkerRecord = {
        raw,
        owner: info.owner,
        releaseToken: info.releaseToken,
        socketPath: info.socketPath,
        markerId,
        createdAt,
        sessionId,
      };
      manualLoginVpnMarkerWritten = true;
    };
    await writeManualLoginVpnMarker();

    try {
      await resolveChromiumExecutablePath();
    } catch (err) {
      throw manualLoginChromiumNotInstalledError(err);
    }

    const samePortOwned = await inspectOwnedDedicatedBrowser(resolvedDir, port, env);
    if (samePortOwned && samePortOwned.mode === "headed") {
      const navigation = await openUrlsInExistingBrowser(port, urls, launchTimeoutMs);
      const resultWarnings = [...warnings, ...navigation.warnings];
      return {
        ok: true,
        reused: true,
        pid: samePortOwned.pid,
        port,
        profile_dir: resolvedDir,
        attempted_urls: navigation.attempted_urls,
        opened_urls: navigation.opened_urls,
        failed_urls: navigation.failed_urls,
        urls: navigation.opened_urls,
        navigation_ok: navigation.navigation_ok,
        navigation_failed: navigation.navigation_failed,
        navigation_status: navigation.navigation_status,
        vpn: vpnSummary(),
        ...(resultWarnings.length ? { warnings: resultWarnings } : {}),
        message:
          "既存のログイン用ブラウザにタブを追加しました。Session Cookie を維持するため、ログイン後もこの専用ブラウザは閉じずにそのままにして（最小化可）CLIを実行してください。",
      };
    }

    let migratedCookies = null;
    let hadOwnedExistingBrowser = false;
    if (samePortOwned) {
      // Currently headless: capture all cookies (including session-only cookies)
      // in memory before restarting the same profile as a visible window.
      await assertChromiumExecutableAvailable();
      const capture = await captureDedicatedBrowserCookies(port, launchTimeoutMs);
      if (!capture.ok) {
        throw cookieCaptureFailureError(port, capture);
      }
      migratedCookies = capture.cookies;
      hadOwnedExistingBrowser = true;
    } else {
      const recordedPort = readRecordedBrowserPort(resolvedDir);
      if (recordedPort !== null && recordedPort !== port) {
        const recordedOwned = await inspectOwnedDedicatedBrowser(resolvedDir, recordedPort, env);
        if (recordedOwned) {
          await assertChromiumExecutableAvailable();
          await assertBrowserPortAvailableForLaunch(port, { existing_browser_preserved: true });
          const capture = await captureDedicatedBrowserCookies(recordedPort, launchTimeoutMs);
          if (!capture.ok) {
            throw cookieCaptureFailureError(recordedPort, capture, {
              configured_port: port,
              recorded_port: recordedPort,
            });
          }
          migratedCookies = capture.cookies;
          hadOwnedExistingBrowser = true;
        }
      }
    }

    // Stop any running dedicated daemon (headless, or on a previous configured port)
    // so we can open the visible window on the same profile/port. Preserve markers
    // until the replacement browser actually takes ownership.
    await stopDedicatedBrowser({
      profileDir: resolvedDir,
      port,
      env,
      runtimeConfig,
      releaseManualLoginVpn: false,
      removeMarkers: !hadOwnedExistingBrowser,
    });

    await assertBrowserPortAvailableForLaunch(port);
    const cookiesToRestore = Array.isArray(migratedCookies) ? migratedCookies : [];
    const pid = await spawnDedicatedChromium({
      profileDir: resolvedDir,
      port,
      headed: true,
      headlessLaunch,
      initialUrls: ["about:blank"],
      env,
      useMockKeychain,
    });

    const cleanupFailedSpawn = async () => {
      await terminateSpawnedChromium(pid);
      removeDedicatedBrowserMarkers(resolvedDir, { expectedPid: pid, expectedPort: port });
    };

    const alive = await waitForCdpAlive(port, 12000);
    if (!alive) {
      await cleanupFailedSpawn();
      throw new BrowserConnectionError(
        "Failed to launch dedicated Chromium login window.",
        { reason: "timeout", port }
      );
    }

    try {
      verifyBrowserOwner(resolvedDir, port, env, {
        expectedExecutable: await resolveExpectedChromiumExecutable(),
      });
    } catch (err) {
      await cleanupFailedSpawn();
      throw err;
    }

    let navigation = null;
    try {
      navigation = await restoreCookiesAndOpenUrls(port, cookiesToRestore, urls, launchTimeoutMs);
    } catch (err) {
      await cleanupFailedSpawn();
      throw err;
    }
    const navSummary = navigation;
    const resultWarnings = [...warnings, ...navSummary.warnings];

    return {
      ok: true,
      reused: false,
      pid,
      port,
      profile_dir: resolvedDir,
      attempted_urls: navSummary.attempted_urls,
      opened_urls: navSummary.opened_urls,
      failed_urls: navSummary.failed_urls,
      urls: navSummary.opened_urls,
      navigation_ok: navSummary.navigation_ok,
      navigation_failed: navSummary.navigation_failed,
      navigation_status: navSummary.navigation_status,
      vpn: vpnSummary(),
      ...(resultWarnings.length ? { warnings: resultWarnings } : {}),
      message:
        "専用ブラウザを起動しました。開いたタブで Hoppii / CIS Moodle にログインしてください。Session Cookie を維持するため、ログイン後もこの専用ブラウザは閉じずにそのままにして（最小化可）CLIを実行してください。",
    };
  } catch (err) {
    let cleanupPendingWarning = null;
    const persistedMarker =
      manualLoginVpnMarkerWritten && manualLoginVpnMarkerRecord && markerProfileDir
        ? manualLoginVpnMarkerRecord
        : null;
    let releaseError = null;
    let releaseResult = null;
    if (manualLoginVpnAcquired) {
      try {
        if (typeof vpnFallback?.close === "function") {
          releaseResult = await vpnFallback.close({ includeManualLogin: true });
        } else {
          releaseResult = await releaseManualLoginVpnSession(options);
        }
      } catch (relErr) {
        releaseError = relErr;
      }
    }
    const releaseReason = result =>
      typeof result?.reason === "string" ? result.reason.trim().toLowerCase() : "";
    let terminal = isTerminalVpnReleaseResult(releaseResult);
    if (persistedMarker && releaseReason(releaseResult) === "no_owned_session") {
      // A dropped helper connection or lost in-memory controller reports
      // no_owned_session even while the persisted VPN session may still be
      // active. Never treat that as definitive cleanup when a marker exists;
      // retry release with the persisted token instead.
      let persistedResult = null;
      let persistedError = null;
      try {
        persistedResult = await releasePersistedManualLoginVpnSession({
          owner: persistedMarker.owner,
          releaseToken: persistedMarker.releaseToken,
          socketPath: persistedMarker.socketPath,
          env,
          runtimeConfig,
        });
      } catch (persistedErr) {
        persistedError = persistedErr;
      }
      releaseResult = persistedResult;
      releaseError = persistedError;
      terminal =
        isTerminalVpnReleaseResult(persistedResult) &&
        releaseReason(persistedResult) !== "no_owned_session";
    }
    if (terminal) {
      if (persistedMarker) {
        try {
          await removeManualLoginVpnMarkerIfMatches(markerProfileDir, persistedMarker);
        } catch (removeErr) {
          // Keep the original launch error; surface that marker cleanup is pending.
          cleanupPendingWarning = markerLockPendingWarning(removeErr, persistedMarker.releaseToken);
        }
        manualLoginVpnMarkerWritten = false;
      }
    } else if (manualLoginVpnAcquired || manualLoginVpnMarkerWritten || persistedMarker) {
      // Retain the persisted marker so a later `browser-stop` can retry release
      // with the same release token.
      cleanupPendingWarning = vpnCleanupPendingWarning(
        releaseResult,
        releaseError,
        persistedMarker?.releaseToken
      );
    }
    if (cleanupPendingWarning) attachCleanupWarningToError(err, cleanupPendingWarning);
    throw err;
  }
}
