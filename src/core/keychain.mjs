import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { TextDecoder, debuglog } from "node:util";
import {
  loadRuntimeConfig,
  resolveCommandAuthSourceConfig,
  resolveCredentialBackend,
  resolveOciVaultSourceConfig,
} from "./runtime-config.mjs";
import { LMS_SOURCES, UniversityFetchError } from "./schema.mjs";

const SERVICE_PREFIX = "university-fetch";
const APPLICATION_NAME = "university-fetch";
const DEFAULT_SECRET_SERVICE_TIMEOUT_MS = 10000;
const SUBPROCESS_KILL_SIGNAL = process.platform === "win32" ? "SIGTERM" : "SIGKILL";
const DEFAULT_KEYCHAIN_TIMEOUT_MS = 10000;
export const KEYCHAIN_MAX_PASSWORD_BYTES = 1536;
export const KEYCHAIN_MAX_INTERACTIVE_LINE_BYTES = 4095;
const KEYCHAIN_MAX_STALE_CLEANUP_ITERATIONS = 16;
const KEYCHAIN_MAX_DELETE_ENTRIES = 50;
const KEYCHAIN_ENV_KEYS = Object.freeze(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]);
const SECURITY_INTERACTIVE_SAFE_ARG_RE = /^[A-Za-z0-9._@:+][A-Za-z0-9._@:+/-]*$/;

function keychainSecurityBin(platform = process.platform) {
  return platform === "darwin" ? "/usr/bin/security" : "security";
}

function buildKeychainSubprocessEnv(env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const filtered = {};
  for (const key of KEYCHAIN_ENV_KEYS) {
    if (typeof sourceEnv[key] === "string") {
      filtered[key] = sourceEnv[key];
    }
  }
  return filtered;
}

export function classifyKeychainError(err, { status, signal, stderr } = {}) {
  if (!err && status === undefined && signal === undefined && stderr === undefined) {
    return { unavailable: false, reason: "not_found" };
  }
  const code = err?.code;
  const errStatus = typeof status === "number" ? status : err?.status;
  const errSignal = signal ?? err?.signal;
  const errStderr = String(stderr ?? err?.stderr ?? "");
  const hasStderr = errStderr.length > 0;
  const messageFallback = hasStderr ? "" : String(err?.message || "");

  // 1. Process-level errors take precedence over anything echoed in argv.
  if (code === "ENOENT") return { unavailable: true, reason: "binary_not_found" };
  if (code === "EACCES" || code === "EPERM") {
    return { unavailable: true, reason: "permission_denied" };
  }
  if (code === "ETIMEDOUT" || err?.killed === true || Boolean(errSignal)) {
    return { unavailable: true, reason: "timeout" };
  }

  // 2. Explicit numeric exit statuses take precedence over diagnostic text.
  if (errStatus === 44) return { unavailable: false, reason: "not_found" };
  if (errStatus === 36) return { unavailable: true, reason: "keychain_locked" };
  if (errStatus === 51 || errStatus === 128) {
    return { unavailable: true, reason: "permission_denied" };
  }

  // 3. Diagnostic text is checked against stderr only. Only fall back to
  // err.message when stderr is completely absent, and never match bare numeric
  // codes there because Node echoes argv (including user-supplied usernames).
  const diagnostic = hasStderr ? errStderr : messageFallback;
  if (
    /The specified item could not be found in the keychain/i.test(diagnostic) ||
    (hasStderr && /-25300/.test(diagnostic))
  ) {
    return { unavailable: false, reason: "not_found" };
  }
  if (
    /User interaction is not allowed|errSecInteractionNotAllowed|keychain.*locked/i.test(
      diagnostic
    ) ||
    (hasStderr && /-25308/.test(diagnostic))
  ) {
    return { unavailable: true, reason: "keychain_locked" };
  }
  if (
    /User canceled|errSecUserCanceled|errSecAuthFailed|permission denied|access.*denied|not authorized/i.test(
      diagnostic
    ) ||
    (hasStderr && /-128|-25293/.test(diagnostic))
  ) {
    return { unavailable: true, reason: "permission_denied" };
  }
  return { unavailable: true, reason: "execution_failed" };
}

/**
 * Parse the account attribute from `security find-generic-password` output.
 * Handles both quoted printable ASCII and hex-encoded UTF-8 blobs.
 */
export function parseKeychainAccountOutput(output) {
  const text = typeof output === "string" ? output : String(output ?? "");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const prefix = '"acct"<blob>=';
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length);
    if (rest.startsWith("0x")) {
      const hex = rest.slice(2).split(/\s/, 1)[0];
      if (!hex || hex.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(hex, "hex"));
      } catch {
        return null;
      }
    }
    if (rest.length >= 2 && rest.startsWith('"') && rest.endsWith('"')) {
      return rest.slice(1, -1);
    }
    return null;
  }
  return null;
}

/**
 * Parse the password line from `security find-generic-password -g` stderr.
 *
 * Printable ASCII secrets are printed as `password: "..."` (embedded quotes
 * are preserved literally). UTF-8, backslash, and control-character secrets
 * are printed as `password: 0x<hex>` with an optional trailing quoted preview.
 */
export function parseKeychainPasswordOutput(stderr) {
  const text = typeof stderr === "string" ? stderr : String(stderr ?? "");
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("password:")) continue;
    const hexMatch = line.match(/^password:\s+0x([0-9A-Fa-f]+)(?:\s+"(?:.*)")?$/);
    if (hexMatch) {
      const hex = hexMatch[1];
      if (hex.length % 2 !== 0) return null;
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          Buffer.from(hex, "hex")
        );
      } catch {
        return null;
      }
    }
    const quotedMatch = line.match(/^password:\s+"(.*)"$/);
    if (quotedMatch) {
      return quotedMatch[1];
    }
    return null;
  }
  return null;
}

/**
 * Tokenize an argument for `/usr/bin/security -i`.
 *
 * macOS `security -i` performs shell-like tokenization that supports double
 * quotes and backslash escapes (verified with a disposable service probe).
 * Printable tokens matching a conservative safe set are emitted bare; all
 * other values are wrapped in double quotes with `\` and `"` escaped, which
 * preserves spaces, quotes, backslashes, `$`, `#`, `;`, `=`, and UTF-8
 * characters. Control characters are rejected because interactive commands
 * are line-delimited.
 */
export function formatSecurityInteractiveArg(value) {
  if (typeof value !== "string") {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Keychain argument must be a string.");
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Keychain argument must not contain control characters."
    );
  }
  if (SECURITY_INTERACTIVE_SAFE_ARG_RE.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Build a single `/usr/bin/security -i` command that stores a generic password.
 * The password is UTF-8 hex encoded with `-X` so it is never present as
 * plaintext in argv and cannot break the interactive line parser.
 */
export function buildSecurityAddCommand({ service, username, password } = {}) {
  if (typeof service !== "string" || !service) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Keychain service must be a non-empty string.");
  }
  if (typeof username !== "string" || !username) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Username must be a non-empty string.");
  }
  if (typeof password !== "string" || !password) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Password must be a non-empty string.");
  }
  if (Buffer.byteLength(password, "utf8") > KEYCHAIN_MAX_PASSWORD_BYTES) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Password exceeds the maximum length supported by macOS Keychain storage (${KEYCHAIN_MAX_PASSWORD_BYTES} UTF-8 bytes).`
    );
  }
  const hexPassword = Buffer.from(password, "utf8").toString("hex");
  const accountArg = formatSecurityInteractiveArg(username);
  const command = `add-generic-password -U -s ${formatSecurityInteractiveArg(service)} -a ${accountArg} -X ${hexPassword}\n`;
  if (Buffer.byteLength(command, "utf8") > KEYCHAIN_MAX_INTERACTIVE_LINE_BYTES) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Keychain interactive command exceeds the maximum line length supported by macOS security -i (${KEYCHAIN_MAX_INTERACTIVE_LINE_BYTES} UTF-8 bytes). Use a shorter username.`
    );
  }
  return command;
}

function keychainGuidance(source, reason) {
  switch (reason) {
    case "keychain_locked":
      return `Unlock the login Keychain (for example: \`security unlock-keychain\`) and retry, or run \`university-fetch login --source ${source}\` to sign in manually.`;
    case "permission_denied":
      return `Allow /usr/bin/security to access the Keychain item when prompted, or re-register credentials with \`university-fetch auth-clear --source ${source}\` and \`university-fetch auth-set --source ${source} --username <id>\`, or run \`university-fetch login --source ${source}\`.`;
    case "timeout":
      return `Unlock the login Keychain (for example: \`security unlock-keychain\`) and retry, or run \`university-fetch login --source ${source}\` to sign in manually.`;
    case "binary_not_found":
      return `Verify that /usr/bin/security exists on this macOS system, or run \`university-fetch login --source ${source}\` to sign in manually.`;
    default:
      return `Run \`university-fetch auth-clear --source ${source}\` and re-register with \`university-fetch auth-set --source ${source} --username <id>\`, or run \`university-fetch login --source ${source}\`.`;
  }
}

function isKeychainUnavailableReason(reason) {
  return (
    reason === "keychain_locked" ||
    reason === "permission_denied" ||
    reason === "timeout" ||
    reason === "binary_not_found"
  );
}

function makeKeychainLoadError(source, reason) {
  const unavailable = isKeychainUnavailableReason(reason);
  const label = unavailable
    ? `macOS Keychain is unavailable for ${source}`
    : `Failed to read credentials for ${source} from macOS Keychain`;
  return new UniversityFetchError(
    unavailable ? "CREDENTIAL_BACKEND_UNAVAILABLE" : "CREDENTIAL_FETCH_FAILED",
    `${label}. ${keychainGuidance(source, reason)}`,
    { source, backend: "keychain", reason }
  );
}

function makeKeychainSaveError(source, reason) {
  const unavailable = isKeychainUnavailableReason(reason);
  const label = unavailable
    ? `macOS Keychain is unavailable for ${source}`
    : `Failed to store credentials for ${source} in macOS Keychain`;
  return new UniversityFetchError(
    unavailable ? "CREDENTIAL_BACKEND_UNAVAILABLE" : "CREDENTIAL_STORE_FAILED",
    `${label}. ${keychainGuidance(source, reason)}`,
    { source, backend: "keychain", reason }
  );
}

function makeKeychainDeleteError(source, reason) {
  const unavailable = isKeychainUnavailableReason(reason);
  const label = unavailable
    ? `macOS Keychain is unavailable for ${source}`
    : `Failed to delete credentials for ${source} from macOS Keychain`;
  return new UniversityFetchError(
    unavailable ? "CREDENTIAL_BACKEND_UNAVAILABLE" : "CREDENTIAL_STORE_FAILED",
    `${label}. ${keychainGuidance(source, reason)}`,
    { source, backend: "keychain", reason }
  );
}

function makeKeychainObsoleteDeleteError(source, reason) {
  const unavailable = isKeychainUnavailableReason(reason);
  const label = unavailable
    ? `Saved the new ${source} credential in macOS Keychain, but could not remove the obsolete entry because macOS Keychain is unavailable`
    : `Saved the new ${source} credential in macOS Keychain, but failed to remove the obsolete entry`;
  return new UniversityFetchError(
    unavailable ? "CREDENTIAL_BACKEND_UNAVAILABLE" : "CREDENTIAL_STORE_FAILED",
    `${label}. Run \`university-fetch auth-clear --source ${source}\` before saving again.`,
    { source, backend: "keychain", reason }
  );
}

function makeKeychainInvalidExistingMetadataError(source) {
  return new UniversityFetchError(
    "CREDENTIAL_STORE_FAILED",
    `Existing ${source} credential metadata in macOS Keychain is invalid or unusable. Run \`university-fetch auth-clear --source ${source}\` before saving again.`,
    { source, backend: "keychain", reason: "invalid_existing_metadata" }
  );
}

function makeKeychainDuplicateCleanupError(source, reason) {
  const detail =
    reason === "cleanup_limit_exceeded"
      ? "the number of duplicate entries exceeded the safe automatic cleanup limit"
      : "an account entry could not be removed or kept reappearing";
  return new UniversityFetchError(
    "CREDENTIAL_STORE_FAILED",
    `Saved the new ${source} credential in macOS Keychain, but multiple or conflicting Keychain entries remain for this service because ${detail}. Run \`university-fetch auth-clear --source ${source}\` to remove the duplicate entries before saving again.`,
    { source, backend: "keychain", reason }
  );
}

function makeKeychainPostSaveVerificationError(source, reason) {
  if (isKeychainUnavailableReason(reason)) {
    return new UniversityFetchError(
      "CREDENTIAL_BACKEND_UNAVAILABLE",
      `Saved the new ${source} credential in macOS Keychain, but could not verify the active entry because macOS Keychain is unavailable. ${keychainGuidance(source, reason)}`,
      { source, backend: "keychain", reason }
    );
  }
  return new UniversityFetchError(
    "CREDENTIAL_STORE_FAILED",
    `Saved the new ${source} credential in macOS Keychain, but could not verify the active entry. Run \`university-fetch auth-set --source ${source} --username <id>\` again.`,
    { source, backend: "keychain", reason }
  );
}

function keychainInteractiveSpawnFailed(res) {
  if (!res) return true;
  return Boolean(
    res.error ||
      res.signal ||
      res.status !== 0 ||
      String(res.stderr || "").trim().length > 0
  );
}

function keychainCommandFailed(res) {
  if (!res) return true;
  return Boolean(res.error || res.signal || res.status !== 0);
}

function keychainResultInfo(res) {
  return classifyKeychainError(res?.error, {
    status: typeof res?.status === "number" ? res.status : undefined,
    signal: res?.signal ?? undefined,
    stderr: String(res?.stderr ?? ""),
  });
}
const SECRET_SERVICE_MAX_BUFFER = 256 * 1024;
const SECRET_SERVICE_MAX_PASSWORD_BYTES = 8191;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const OCI_VAULT_SCRIPT_PATH = fileURLToPath(
  new URL("../../scripts/oci-vault-secret.py", import.meta.url)
);

const SECRET_SERVICE_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_CURRENT_DESKTOP",
  "GNOME_KEYRING_CONTROL",
  "LANG",
  "LC_ALL",
]);

const ALLOWED_OCI_ERROR_MESSAGES = Object.freeze({
  INVALID_REQUEST: "OCI Vault credential request was rejected as invalid.",
  CREDENTIAL_NOT_CONFIGURED: "credential-not-configured: OCI Vault secret is not configured or not found.",
  CREDENTIAL_FETCH_FAILED: "OCI Vault credential retrieval failed.",
});

const SECRET_SERVICE_UNAVAILABLE_RE =
  /cannot autolaunch d-bus|org\.freedesktop\.secrets|gdbus\.error|no such interface|dbus-launch|dbus_session_bus_address|couldn't connect to accessibility bus|could not connect|no such file or directory|permission denied|notauthorized|not authorized|timed out|no secret service|serviceunknown|session bus|d-bus|keyring.*(?:locked|unavailable|cannot)/i;

function serviceName(source) {
  return `${SERVICE_PREFIX}:${source}`;
}

function nodeDebugEnablesChildProcess(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  const tokens = value.split(/[\s,]+/).filter(Boolean);
  for (const token of tokens) {
    const escaped = token
      .toLowerCase()
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*");
    if (new RegExp(`^${escaped}$`).test("child_process")) return true;
  }
  return false;
}

const PLAYWRIGHT_DEBUG_PROBES = Object.freeze([
  "pw:api",
  "pw:browser",
  "pw:channel",
  "pw:protocol",
  "pw:server",
  "pw:install",
  "pw:adb",
  "pw:android",
  "pw:mcp:server",
  "pw:tools:error",
]);

function debugPatternToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*?");
  return new RegExp(`^${escaped}$`, "i");
}

function debugEnablesPlaywright(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  const names = [];
  const skips = [];
  for (const raw of value.split(/[\s,]+/)) {
    if (!raw) continue;
    if (raw.startsWith("-")) {
      const pat = raw.slice(1);
      if (pat) skips.push({ raw: pat, re: debugPatternToRegex(pat) });
    } else {
      names.push({ raw, re: debugPatternToRegex(raw) });
    }
  }
  if (names.length === 0) return false;

  const isSkipped = (ns) => skips.some((s) => s.re.test(ns));
  const hasAllPwSubSkip = skips.some((s) => {
    const lower = s.raw.toLowerCase();
    return lower === "*" || lower === "pw:*";
  });
  const hasAllPwSkip = skips.some((s) => s.raw.toLowerCase() === "*");

  for (const n of names) {
    const lower = n.raw.toLowerCase();
    if (lower === "pw") {
      if (!hasAllPwSkip && !skips.some((s) => s.re.test("pw"))) return true;
      continue;
    }
    if (lower.startsWith("pw:")) {
      if (hasAllPwSubSkip) continue;
      if (!lower.includes("*")) {
        if (!isSkipped(lower)) return true;
        continue;
      }
      const sample = lower.replace(/\*/g, "x");
      if (!isSkipped(sample)) return true;
      if (PLAYWRIGHT_DEBUG_PROBES.some((ns) => n.re.test(ns) && !isSkipped(ns))) return true;
      continue;
    }
    if (lower.includes("*") && !hasAllPwSubSkip) {
      if (PLAYWRIGHT_DEBUG_PROBES.some((ns) => n.re.test(ns) && !isSkipped(ns))) return true;
      if (n.re.test("pw:z_probe") && !isSkipped("pw:z_probe")) return true;
    }
  }
  return false;
}

export function assertNoUnsafePlaywrightDebug(env = process.env) {
  if (debugEnablesPlaywright(env?.DEBUG) || debugEnablesPlaywright(process.env.DEBUG)) {
    throw new UniversityFetchError(
      "INSECURE_DEBUG_ENV",
      "Browser and login operations are disabled while DEBUG enables Playwright logging. Unset DEBUG and retry."
    );
  }
}

export function assertNoChildProcessDebug(env = process.env) {
  if (
    debuglog("child_process").enabled ||
    nodeDebugEnablesChildProcess(env?.NODE_DEBUG) ||
    nodeDebugEnablesChildProcess(process.env.NODE_DEBUG)
  ) {
    throw new UniversityFetchError(
      "INSECURE_DEBUG_ENV",
      "Credential operations are disabled while NODE_DEBUG enables child_process logging. Unset NODE_DEBUG and retry."
    );
  }
}

export function buildSecretServiceEnv(env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const filtered = {};
  for (const key of SECRET_SERVICE_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === "string") {
      filtered[key] = value;
    }
  }
  return filtered;
}

function assertValidSource(source) {
  if (!LMS_SOURCES.includes(source)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Source must be one of: ${LMS_SOURCES.join(", ")}.`,
      { source: typeof source === "string" ? source : null }
    );
  }
}

function normalizeAndValidateUsername(username, { rejectLeadingDash = false } = {}) {
  if (typeof username !== "string") {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Username must be a non-empty string.");
  }
  if (CONTROL_CHAR_RE.test(username)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Username must not contain control characters.");
  }
  const trimmed = username.trim();
  if (!trimmed) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Username must be a non-empty string.");
  }
  if (rejectLeadingDash && trimmed.startsWith("-")) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Username must not start with '-'.");
  }
  return trimmed;
}

function assertValidPassword(password, { code = "INVALID_ARGUMENT", message } = {}) {
  if (typeof password !== "string" || !password) {
    throw new UniversityFetchError(code, message || "Password must be a non-empty string.");
  }
  if (CONTROL_CHAR_RE.test(password)) {
    throw new UniversityFetchError(code, message || "Password must not contain control characters.");
  }
}

function parseOciHelperError(stderr) {
  const text = String(stderr || "").trim();
  if (!text) {
    return {
      code: "CREDENTIAL_FETCH_FAILED",
      message: ALLOWED_OCI_ERROR_MESSAGES.CREDENTIAL_FETCH_FAILED,
    };
  }
  try {
    const parsed = JSON.parse(text.split(/\r?\n/).pop());
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.code === "string" &&
      Object.hasOwn(ALLOWED_OCI_ERROR_MESSAGES, parsed.code)
    ) {
      return {
        code: parsed.code,
        message: ALLOWED_OCI_ERROR_MESSAGES[parsed.code],
      };
    }
  } catch {
    // Ignore non-JSON stderr; never echo raw stderr verbatim
  }
  return {
    code: "CREDENTIAL_FETCH_FAILED",
    message: ALLOWED_OCI_ERROR_MESSAGES.CREDENTIAL_FETCH_FAILED,
  };
}

function classifySecretServiceError(err, { signal, status, stderr = "", op } = {}) {
  if (err?.code === "ENOENT") {
    return "binary_not_found";
  }
  if (err?.code === "EACCES" || err?.code === "EPERM") {
    return "permission_denied";
  }
  if (err?.code === "ETIMEDOUT" || err?.killed === true || Boolean(signal)) {
    return "timeout";
  }
  const combined = `${String(stderr || err?.stderr || "")}\n${String(err?.message || "")}`;
  if (SECRET_SERVICE_UNAVAILABLE_RE.test(combined)) {
    return "service_unavailable";
  }
  if (typeof status === "number" && status !== 0) {
    if (op === "store") {
      return null;
    }
    if (op === "lookup" && status === 1 && !String(stderr || err?.stderr || "").trim()) {
      return null;
    }
    return "service_unavailable";
  }
  if (err && (err.code !== undefined || err instanceof Error)) {
    return "execution_failed";
  }
  return null;
}

function makeSecretServiceUnavailableError(source, reason) {
  const detail =
    reason === "binary_not_found"
      ? "secret-tool binary was not found (install libsecret-tools)"
      : reason === "permission_denied"
        ? "permission denied while accessing secret-tool or the Linux Secret Service"
        : reason === "timeout"
          ? "secret-tool timed out waiting for the Linux Secret Service daemon"
          : reason === "execution_failed"
            ? "failed to execute secret-tool"
            : "D-Bus Secret Service daemon is unavailable (common on WSL2 or headless Linux)";
  return new UniversityFetchError(
    "CREDENTIAL_BACKEND_UNAVAILABLE",
    `Linux Secret Service is unavailable for ${source}: ${detail}. Use auth.backend "none" with \`university-fetch login --source ${source}\` or switch auth.backend to "command".`,
    { source, backend: "secret_service", reason }
  );
}

function makeNoneBackendError(source) {
  const remediation = `Run \`university-fetch login --source ${source}\` to sign in manually in the dedicated browser, or set auth.backend to "keychain", "secret_service", or "command" for automatic re-login.`;
  return new UniversityFetchError(
    "UNSUPPORTED_OPERATION",
    `認証バックエンドが "none"（専用ブラウザ手動ログインのみ）に設定されているため、${source} の認証情報は保存・削除できません。${remediation}`,
    { source, backend: "none", remediation }
  );
}

export function assertBackendSupportsWrite(source, backend) {
  if (backend === "none") {
    throw makeNoneBackendError(source);
  }
  if (backend === "command" || backend === "oci_vault") {
    const label = backend === "oci_vault" ? "OCI Vault" : "the configured external password manager command";
    throw new UniversityFetchError(
      "UNSUPPORTED_OPERATION",
      `Credentials are managed externally by ${label} (auth.backend: "${backend}") and cannot be stored or deleted via local CLI.`,
      { source, backend }
    );
  }
}

const SECRET_TOOL_METADATA_LINE_RE =
  /^(?:\[\/[^\]]+\]|(?:label|secret|created|modified|schema)[ \t]*=.*)$/;
const SECRET_TOOL_ATTRIBUTE_LINE_RE = /^attribute\.([A-Za-z0-9_.-]+)[ \t]*=[ \t]?([^\n]*)$/;

function parseSecretToolUsernames(stderr) {
  const text = String(stderr || "");
  const usernames = new Set();
  const diagnostics = [];
  let invalid = false;
  let hasEntries = false;
  let itemBlockCount = 0;
  let serviceCount = 0;
  let applicationCount = 0;
  let usernameCount = 0;
  const lines = text.split("\n");
  for (const line of lines) {
    if (/^[ \t]*$/.test(line)) continue;
    const attrMatch = line.match(SECRET_TOOL_ATTRIBUTE_LINE_RE);
    if (attrMatch) {
      hasEntries = true;
      if (attrMatch[1] === "username") {
        usernameCount++;
        const raw = attrMatch[2];
        if (!raw || CONTROL_CHAR_RE.test(raw) || raw !== raw.trim()) {
          invalid = true;
        }
        if (raw) {
          usernames.add(raw);
        }
      } else if (attrMatch[1] === "service") {
        serviceCount++;
      } else if (attrMatch[1] === "application") {
        applicationCount++;
      }
      continue;
    }
    if (SECRET_TOOL_METADATA_LINE_RE.test(line)) {
      hasEntries = true;
      if (line.startsWith("[/")) {
        itemBlockCount++;
      }
      continue;
    }
    diagnostics.push(line);
  }
  const entryCount = Math.max(itemBlockCount, serviceCount, applicationCount);
  const ambiguous = usernameCount > 1 || entryCount > 1;
  if (hasEntries && (usernames.size === 0 || entryCount > usernameCount)) {
    invalid = true;
  }
  return {
    usernames: Array.from(usernames),
    invalid,
    ambiguous,
    hasEntries,
    entryCount,
    usernameCount,
    diagnostics,
  };
}

function searchSecretServiceEntries(
  source,
  { env = process.env, spawn = spawnSync, timeoutMs = DEFAULT_SECRET_SERVICE_TIMEOUT_MS } = {}
) {
  const service = serviceName(source);
  const searchRes = runSecretTool(
    ["search", "--all", "--", "service", service, "application", APPLICATION_NAME],
    { source, env, spawn, timeoutMs, op: "search" }
  );
  // secret-tool writes item metadata to stderr and secret contents to stdout.
  // Always discard search stdout so secret contents are never parsed as metadata.
  const parsed = parseSecretToolUsernames(searchRes.stderr);
  if (searchRes.status !== 0 || parsed.diagnostics.length > 0) {
    const unavailable =
      classifySecretServiceError(null, {
        status: searchRes.status,
        stderr: parsed.diagnostics.length > 0 ? parsed.diagnostics.join("\n") : searchRes.stderr,
        op: "search",
      }) || "service_unavailable";
    throw makeSecretServiceUnavailableError(source, unavailable);
  }
  return parsed;
}

function runSecretTool(
  args,
  {
    source,
    env = process.env,
    spawn = spawnSync,
    timeoutMs = DEFAULT_SECRET_SERVICE_TIMEOUT_MS,
    input,
    op,
  } = {}
) {
  assertNoChildProcessDebug(env);
  const hasInput = input !== undefined;
  const res = spawn("secret-tool", args, {
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: SUBPROCESS_KILL_SIGNAL,
    maxBuffer: SECRET_SERVICE_MAX_BUFFER,
    stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
    env: buildSecretServiceEnv(env),
    ...(hasInput ? { input } : {}),
  });
  if (res?.error || res?.signal) {
    const errLike = res?.error || { signal: res?.signal, stderr: res?.stderr };
    const unavailable = classifySecretServiceError(errLike, {
      signal: res?.signal,
      status: res?.status,
      stderr: res?.stderr,
      op,
    });
    throw makeSecretServiceUnavailableError(source, unavailable || "execution_failed");
  }
  return {
    status: typeof res?.status === "number" ? res.status : (res?.status ?? 0),
    stdout: typeof res?.stdout === "string" ? res.stdout : String(res?.stdout || ""),
    stderr: typeof res?.stderr === "string" ? res.stderr : String(res?.stderr || ""),
  };
}

/**
 * Format backend-aware guidance when no active browser session exists.
 */
export function formatSessionRequiredGuidance(source, config = {}) {
  const label = source === "moodle" ? "CIS Moodle" : "Hoppii";
  const cfg = config?.runtimeConfig ?? loadRuntimeConfig({ env: config?.env }).data;
  const backend = resolveCredentialBackend({ ...config, runtimeConfig: cfg });
  if (backend === "none") {
    return `要再ログイン: 専用ブラウザに ${label} セッションがありません。\`university-fetch login --source ${source}\` で専用ブラウザから手動ログインしてください（ブラウザは開いたままにする）。`;
  }
  if (backend === "keychain" || backend === "secret_service") {
    return `要再ログイン: 専用ブラウザに ${label} セッションがありません。\`university-fetch login --source ${source}\` でログインする（ブラウザは開いたままにする）か、\`university-fetch auth-set --source ${source} --username <id>\` で認証情報を登録してください。`;
  }
  return `要再ログイン: 専用ブラウザに ${label} セッションがありません。\`university-fetch login --source ${source}\` でログインする（ブラウザは開いたままにする）か、設定済みの認証バックエンド（${backend}）を確認してください。`;
}

/**
 * Fetch a single credential from OCI Vault via Instance Principal.
 * Never reads plaintext files, never logs or exposes secrets in errors.
 */
export function loadCredentialsFromOciVault(
  source,
  { env = process.env, runtimeConfig, pythonBin, exec = execFileSync, timeoutMs = 15000 } = {}
) {
  const cfg = resolveOciVaultSourceConfig(source, { env, runtimeConfig, pythonBin });
  if (cfg.placeholder) {
    throw new UniversityFetchError(
      "CREDENTIAL_NOT_CONFIGURED",
      "credential-not-configured: OCI Vault configuration still contains template placeholder values. Replace <YOUR_...>, YOUR_..., and REPLACE_ME placeholders in ~/.config/university-fetch/runtime.json or environment variables.",
      { source, backend: "oci_vault", reason: "template_placeholder" }
    );
  }
  if (!cfg.configured) {
    return null;
  }

  normalizeAndValidateUsername(cfg.username);
  assertNoChildProcessDebug(env);

  const payload = JSON.stringify({
    ...(cfg.secretOcid ? { secret_ocid: cfg.secretOcid } : {}),
    ...(cfg.vaultId ? { vault_id: cfg.vaultId } : {}),
    ...(cfg.secretName ? { secret_name: cfg.secretName } : {}),
  });

  let rawPassword;
  try {
    rawPassword = exec(cfg.pythonBin, [OCI_VAULT_SCRIPT_PATH], {
      input: payload,
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: SUBPROCESS_KILL_SIGNAL,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: env.HOME || "",
      },
    });
  } catch (err) {
    const parsed = parseOciHelperError(err?.stderr);
    throw new UniversityFetchError(parsed.code, parsed.message, {
      source,
      backend: "oci_vault",
    });
  }

  const password = String(rawPassword || "");
  if (!password) {
    throw new UniversityFetchError(
      "CREDENTIAL_NOT_CONFIGURED",
      "credential-not-configured: OCI Vault returned an empty secret.",
      { source, backend: "oci_vault" }
    );
  }
  assertValidPassword(password, {
    code: "CREDENTIAL_FETCH_FAILED",
    message: `OCI Vault returned an invalid secret format for ${source}.`,
  });

  return { username: cfg.username, password };
}

/**
 * Fetch a single credential via an external password-manager command (no shell).
 * Never exposes command arguments, stdout, stderr, or passwords in errors.
 */
export function loadCredentialsFromCommand(
  source,
  { env = process.env, runtimeConfig, exec = execFileSync, timeoutMs = 15000 } = {}
) {
  const cfg = resolveCommandAuthSourceConfig(source, { env, runtimeConfig });
  if (!cfg.configured) {
    return null;
  }

  normalizeAndValidateUsername(cfg.username);
  assertNoChildProcessDebug(env);

  let rawOutput;
  try {
    rawOutput = exec(cfg.command[0], cfg.command.slice(1), {
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: SUBPROCESS_KILL_SIGNAL,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: {
        PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: env.HOME || "",
        UNIVERSITY_FETCH_AUTH_SOURCE: source,
        UNIVERSITY_FETCH_AUTH_USERNAME: cfg.username,
      },
    });
  } catch (err) {
    const reason =
      err?.code === "ENOENT"
        ? "command_not_found"
        : err?.code === "ETIMEDOUT" || err?.killed === true || Boolean(err?.signal)
          ? "timeout"
          : "command_failed";
    throw new UniversityFetchError(
      "CREDENTIAL_FETCH_FAILED",
      `External credential command failed for ${source}.`,
      { source, backend: "command", reason }
    );
  }

  const password = String(rawOutput || "").split(/\r?\n/)[0];
  if (!password) {
    throw new UniversityFetchError(
      "CREDENTIAL_NOT_CONFIGURED",
      `credential-not-configured: external credential command returned an empty secret for ${source}.`,
      { source, backend: "command" }
    );
  }
  assertValidPassword(password, {
    code: "CREDENTIAL_FETCH_FAILED",
    message: `External credential command returned an invalid secret format for ${source}.`,
  });

  return { username: cfg.username, password };
}

function loadCredentialsFromSecretService(
  source,
  { env = process.env, spawn = spawnSync, timeoutMs = DEFAULT_SECRET_SERVICE_TIMEOUT_MS } = {}
) {
  const service = serviceName(source);
  const parsed = searchSecretServiceEntries(source, { env, spawn, timeoutMs });
  if (parsed.usernames.length > 1 || parsed.usernameCount > 1) {
    throw new UniversityFetchError(
      "CREDENTIAL_AMBIGUOUS",
      `Multiple ${source} credential entries were found in Linux Secret Service. Clear duplicates and re-run \`university-fetch auth-set --source ${source} --username <id>\`.`,
      { source, backend: "secret_service", count: Math.max(parsed.usernames.length, parsed.usernameCount) }
    );
  }
  if (parsed.invalid) {
    throw new UniversityFetchError(
      "CREDENTIAL_FETCH_FAILED",
      `Linux Secret Service returned invalid metadata for ${source}.`,
      { source, backend: "secret_service", ...(parsed.ambiguous ? { ambiguous: true } : {}) }
    );
  }
  if (parsed.ambiguous) {
    throw new UniversityFetchError(
      "CREDENTIAL_AMBIGUOUS",
      `Multiple ${source} credential entries were found in Linux Secret Service. Clear duplicates and re-run \`university-fetch auth-set --source ${source} --username <id>\`.`,
      { source, backend: "secret_service", count: parsed.entryCount }
    );
  }
  if (parsed.usernames.length === 0) return null;

  const username = parsed.usernames[0];
  const lookupRes = runSecretTool(
    ["lookup", "--", "service", service, "application", APPLICATION_NAME, "username", username],
    { source, env, spawn, timeoutMs, op: "lookup" }
  );
  if (lookupRes.status === 1 && !lookupRes.stderr.trim()) {
    return null;
  }
  if (lookupRes.status !== 0) {
    const unavailable =
      classifySecretServiceError(null, { status: lookupRes.status, stderr: lookupRes.stderr, op: "lookup" }) ||
      "service_unavailable";
    throw makeSecretServiceUnavailableError(source, unavailable);
  }

  const password = String(lookupRes.stdout || "");
  if (!password) return null;
  assertValidPassword(password, {
    code: "CREDENTIAL_FETCH_FAILED",
    message: `Linux Secret Service returned an invalid secret format for ${source}.`,
  });
  return { username, password };
}

/**
 * Store credentials in macOS Keychain or Linux Secret Service (never writes plaintext files).
 */
export function saveCredentials(
  source,
  username,
  password,
  {
    backend: explicitBackend,
    platform = process.platform,
    env = process.env,
    runtimeConfig,
    spawn = spawnSync,
    timeoutMs,
  } = {}
) {
  assertValidSource(source);
  const cleanUsername = normalizeAndValidateUsername(username, { rejectLeadingDash: true });
  assertValidPassword(password);

  const backend = resolveCredentialBackend({ backend: explicitBackend, platform, env, runtimeConfig });
  assertBackendSupportsWrite(source, backend);

  const service = serviceName(source);
  if (backend === "secret_service") {
    const secretServiceTimeoutMs = timeoutMs ?? DEFAULT_SECRET_SERVICE_TIMEOUT_MS;
    if (Buffer.byteLength(password, "utf8") > SECRET_SERVICE_MAX_PASSWORD_BYTES) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Password exceeds the maximum length supported by Linux Secret Service (${SECRET_SERVICE_MAX_PASSWORD_BYTES} UTF-8 bytes).`,
        { source, backend: "secret_service" }
      );
    }
    const existing = searchSecretServiceEntries(source, {
      env,
      spawn,
      timeoutMs: secretServiceTimeoutMs,
    });
    if (existing.invalid) {
      throw new UniversityFetchError(
        "CREDENTIAL_STORE_FAILED",
        `Existing ${source} credential metadata in Linux Secret Service is invalid or unusable. Run \`university-fetch auth-clear --source ${source}\` before saving again.`,
        { source, backend: "secret_service", reason: "invalid_existing_metadata" }
      );
    }
    if (existing.ambiguous && existing.usernames.length <= 1) {
      throw new UniversityFetchError(
        "CREDENTIAL_AMBIGUOUS",
        `Multiple ${source} credential entries were found in Linux Secret Service. Run \`university-fetch auth-clear --source ${source}\` before saving again.`,
        { source, backend: "secret_service", count: Math.max(existing.entryCount, existing.usernameCount) }
      );
    }

    const storeRes = runSecretTool(
      [
        "store",
        `--label=university-fetch (${source})`,
        "--",
        "service",
        service,
        "application",
        APPLICATION_NAME,
        "source",
        source,
        "username",
        cleanUsername,
      ],
      {
        source,
        env,
        spawn,
        timeoutMs: secretServiceTimeoutMs,
        input: password,
        op: "store",
      }
    );
    if (storeRes.status !== 0 || String(storeRes.stderr || "").length !== 0) {
      const unavailable = classifySecretServiceError(null, {
        status: storeRes.status,
        stderr: storeRes.stderr,
        op: "store",
      });
      if (unavailable) {
        throw makeSecretServiceUnavailableError(source, unavailable);
      }
      throw new UniversityFetchError(
        "CREDENTIAL_STORE_FAILED",
        `Failed to store ${source} credentials in Linux Secret Service.`,
        { source, backend: "secret_service" }
      );
    }

    // Clear obsolete entries ONLY after storing the new credential succeeded.
    for (const oldUsername of existing.usernames) {
      if (oldUsername === cleanUsername || oldUsername.includes("\0")) continue;
      const clearRes = runSecretTool(
        ["clear", "--", "service", service, "application", APPLICATION_NAME, "username", oldUsername],
        { source, env, spawn, timeoutMs: secretServiceTimeoutMs, op: "clear" }
      );
      if (clearRes.status !== 0) {
        const unavailable = classifySecretServiceError(null, {
          status: clearRes.status,
          stderr: clearRes.stderr,
          op: "clear",
        });
        if (unavailable) {
          throw makeSecretServiceUnavailableError(source, unavailable);
        }
        throw new UniversityFetchError(
          "CREDENTIAL_STORE_FAILED",
          `Failed to clear obsolete ${source} credentials from Linux Secret Service.`,
          { source, backend: "secret_service" }
        );
      }
    }

    return { source, username: cleanUsername, stored: true, backend: "secret_service" };
  }

  assertNoChildProcessDebug(env);
  if (Buffer.byteLength(password, "utf8") > KEYCHAIN_MAX_PASSWORD_BYTES) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Password exceeds the maximum length supported by macOS Keychain storage (${KEYCHAIN_MAX_PASSWORD_BYTES} UTF-8 bytes).`,
      { source, backend: "keychain" }
    );
  }
  // Build and validate the complete `security -i` line BEFORE spawning any
  // subprocess so overlong usernames/passwords fail with INVALID_ARGUMENT.
  const command = buildSecurityAddCommand({
    service,
    username: cleanUsername,
    password,
  });

  const securityBin = keychainSecurityBin(platform);
  const kcEnv = buildKeychainSubprocessEnv(env);
  const kcBaseOpts = {
    encoding: "utf8",
    shell: false,
    env: kcEnv,
    timeout: timeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS,
    killSignal: SUBPROCESS_KILL_SIGNAL,
  };
  const lookupOpts = { ...kcBaseOpts, stdio: ["ignore", "pipe", "pipe"] };
  const saveOpts = { ...kcBaseOpts, stdio: ["pipe", "pipe", "pipe"] };
  const deleteOpts = { ...kcBaseOpts, stdio: ["ignore", "pipe", "pipe"] };

  // Step 1: discover any existing account for this service before mutating.
  let lookupRes;
  try {
    lookupRes = spawn(securityBin, ["find-generic-password", "-s", service], lookupOpts);
  } catch (err) {
    throw makeKeychainSaveError(source, classifyKeychainError(err).reason);
  }
  let existingUsername = null;
  if (keychainCommandFailed(lookupRes)) {
    const info = keychainResultInfo(lookupRes);
    if (info.reason !== "not_found") {
      throw makeKeychainSaveError(source, info.reason);
    }
  } else {
    existingUsername = parseKeychainAccountOutput(lookupRes?.stdout);
    if (
      !existingUsername ||
      CONTROL_CHAR_RE.test(existingUsername) ||
      existingUsername.startsWith("-")
    ) {
      throw makeKeychainInvalidExistingMetadataError(source);
    }
  }

  // Step 2: store the new/updated credential via `/usr/bin/security -i`.
  // Password is sent as UTF-8 hex via stdin; argv is strictly ["-i"].
  let saveRes;
  try {
    saveRes = spawn(securityBin, ["-i"], { ...saveOpts, input: command });
  } catch (err) {
    throw makeKeychainSaveError(source, classifyKeychainError(err).reason);
  }
  if (keychainInteractiveSpawnFailed(saveRes)) {
    // `/usr/bin/security -i` may exit 0 even when a subcommand failed, so any
    // non-empty stderr is treated as failure too. Never expose raw stderr.
    throw makeKeychainSaveError(source, keychainResultInfo(saveRes).reason);
  }

  // Step 3: only after the new item is safely stored, remove obsolete or
  // duplicate account entries and verify cleanUsername is the effective entry.
  const deletedAccounts = new Set();
  let pendingStale =
    existingUsername && existingUsername !== cleanUsername ? existingUsername : null;
  for (
    let iteration = 0;
    iteration < KEYCHAIN_MAX_STALE_CLEANUP_ITERATIONS;
    iteration += 1
  ) {
    if (pendingStale !== null) {
      if (
        pendingStale === cleanUsername ||
        deletedAccounts.has(pendingStale) ||
        CONTROL_CHAR_RE.test(pendingStale) ||
        pendingStale.startsWith("-")
      ) {
        throw makeKeychainDuplicateCleanupError(source, "duplicate_entries");
      }
      let deleteRes;
      try {
        deleteRes = spawn(
          securityBin,
          ["delete-generic-password", "-s", service, "-a", pendingStale],
          deleteOpts
        );
      } catch (err) {
        const info = classifyKeychainError(err);
        if (info.reason !== "not_found") {
          throw makeKeychainObsoleteDeleteError(source, info.reason);
        }
        deleteRes = null;
      }
      if (deleteRes !== null && keychainCommandFailed(deleteRes)) {
        const info = keychainResultInfo(deleteRes);
        if (info.reason !== "not_found") {
          throw makeKeychainObsoleteDeleteError(source, info.reason);
        }
      }
      deletedAccounts.add(pendingStale);
      pendingStale = null;
    }

    let verifyRes;
    try {
      verifyRes = spawn(securityBin, ["find-generic-password", "-s", service], lookupOpts);
    } catch (err) {
      const info = classifyKeychainError(err);
      throw makeKeychainPostSaveVerificationError(
        source,
        info.reason === "not_found" ? "verification_failed" : info.reason
      );
    }
    if (keychainCommandFailed(verifyRes)) {
      const info = keychainResultInfo(verifyRes);
      throw makeKeychainPostSaveVerificationError(
        source,
        info.reason === "not_found" ? "verification_failed" : info.reason
      );
    }
    const verifiedUsername = parseKeychainAccountOutput(verifyRes?.stdout);
    if (
      !verifiedUsername ||
      CONTROL_CHAR_RE.test(verifiedUsername) ||
      verifiedUsername.startsWith("-")
    ) {
      throw makeKeychainInvalidExistingMetadataError(source);
    }
    if (verifiedUsername === cleanUsername) {
      return { source, username: cleanUsername, stored: true, backend: "keychain" };
    }
    if (deletedAccounts.has(verifiedUsername)) {
      throw makeKeychainDuplicateCleanupError(source, "duplicate_entries");
    }
    pendingStale = verifiedUsername;
  }
  throw makeKeychainDuplicateCleanupError(source, "cleanup_limit_exceeded");
}

/**
 * Load credentials using the resolved backend.
 * Returns null if not configured/stored or when backend is "none".
 */
export function loadCredentials(source, options = {}) {
  const {
    backend: explicitBackend,
    platform = process.platform,
    env = process.env,
    runtimeConfig,
    spawn = spawnSync,
    timeoutMs,
  } = options;
  const cfg = runtimeConfig ?? loadRuntimeConfig({ env }).data;
  const backend = resolveCredentialBackend({ backend: explicitBackend, platform, env, runtimeConfig: cfg });
  if (backend === "none") {
    return null;
  }
  if (backend === "oci_vault") {
    return loadCredentialsFromOciVault(source, { ...options, env, runtimeConfig: cfg });
  }
  if (backend === "command") {
    return loadCredentialsFromCommand(source, { ...options, env, runtimeConfig: cfg });
  }
  if (backend === "secret_service") {
    return loadCredentialsFromSecretService(source, { ...options, env });
  }

  assertNoChildProcessDebug(env);
  const securityBin = keychainSecurityBin(platform);
  const kcEnv = buildKeychainSubprocessEnv(env);
  const kcOpts = {
    encoding: "utf8",
    shell: false,
    env: kcEnv,
    timeout: timeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS,
    killSignal: SUBPROCESS_KILL_SIGNAL,
    stdio: ["ignore", "pipe", "pipe"],
  };
  const service = serviceName(source);
  let metaRes;
  try {
    metaRes = spawn(securityBin, ["find-generic-password", "-s", service], kcOpts);
  } catch (err) {
    const info = classifyKeychainError(err);
    if (info.reason === "not_found") return null;
    throw makeKeychainLoadError(source, info.reason);
  }
  if (keychainCommandFailed(metaRes)) {
    const info = keychainResultInfo(metaRes);
    if (info.reason === "not_found") return null;
    throw makeKeychainLoadError(source, info.reason);
  }
  const username = parseKeychainAccountOutput(metaRes?.stdout) || "";
  if (!username) return null;
  if (CONTROL_CHAR_RE.test(username)) {
    throw new UniversityFetchError(
      "CREDENTIAL_FETCH_FAILED",
      `macOS Keychain returned an invalid username format for ${source}.`,
      { source, backend: "keychain" }
    );
  }

  let secretRes;
  try {
    secretRes = spawn(
      securityBin,
      ["find-generic-password", "-s", service, "-a", username, "-g"],
      kcOpts
    );
  } catch (err) {
    const info = classifyKeychainError(err);
    if (info.reason === "not_found") return null;
    throw makeKeychainLoadError(source, info.reason);
  }
  if (keychainCommandFailed(secretRes)) {
    const info = keychainResultInfo(secretRes);
    if (info.reason === "not_found") return null;
    throw makeKeychainLoadError(source, info.reason);
  }
  const password = parseKeychainPasswordOutput(secretRes?.stderr);
  if (password === null) {
    throw new UniversityFetchError(
      "CREDENTIAL_FETCH_FAILED",
      `macOS Keychain returned an invalid secret format for ${source}.`,
      { source, backend: "keychain" }
    );
  }
  if (!password) return null;
  assertValidPassword(password, {
    code: "CREDENTIAL_FETCH_FAILED",
    message: `macOS Keychain returned an invalid secret format for ${source}.`,
  });
  return { username, password };
}

export function deleteCredentials(
  source,
  {
    backend: explicitBackend,
    platform = process.platform,
    env = process.env,
    runtimeConfig,
    spawn = spawnSync,
    timeoutMs,
  } = {}
) {
  assertValidSource(source);
  const backend = resolveCredentialBackend({ backend: explicitBackend, platform, env, runtimeConfig });
  assertBackendSupportsWrite(source, backend);

  const service = serviceName(source);
  if (backend === "secret_service") {
    const secretServiceTimeoutMs = timeoutMs ?? DEFAULT_SECRET_SERVICE_TIMEOUT_MS;
    const existing = searchSecretServiceEntries(source, {
      env,
      spawn,
      timeoutMs: secretServiceTimeoutMs,
    });
    if (!existing.invalid && !existing.ambiguous && !existing.hasEntries && existing.usernames.length === 0) {
      return { source, deleted: false, backend: "secret_service" };
    }
    const clearRes = runSecretTool(
      ["clear", "--", "service", service, "application", APPLICATION_NAME],
      { source, env, spawn, timeoutMs: secretServiceTimeoutMs, op: "clear" }
    );
    if (clearRes.status === 1 && !clearRes.stderr.trim()) {
      const remaining = searchSecretServiceEntries(source, {
        env,
        spawn,
        timeoutMs: secretServiceTimeoutMs,
      });
      if (!remaining.invalid && !remaining.ambiguous && !remaining.hasEntries && remaining.usernames.length === 0) {
        return { source, deleted: false, backend: "secret_service" };
      }
      throw makeSecretServiceUnavailableError(source, "service_unavailable");
    }
    if (clearRes.status !== 0) {
      const unavailable =
        classifySecretServiceError(null, { status: clearRes.status, stderr: clearRes.stderr, op: "clear" }) ||
        "service_unavailable";
      throw makeSecretServiceUnavailableError(source, unavailable);
    }
    return { source, deleted: true, backend: "secret_service" };
  }

  assertNoChildProcessDebug(env);
  const securityBin = keychainSecurityBin(platform);
  const kcOpts = {
    encoding: "utf8",
    shell: false,
    env: buildKeychainSubprocessEnv(env),
    timeout: timeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS,
    killSignal: SUBPROCESS_KILL_SIGNAL,
    stdio: ["ignore", "pipe", "pipe"],
  };
  let deletedCount = 0;
  for (let attempt = 0; attempt < KEYCHAIN_MAX_DELETE_ENTRIES; attempt += 1) {
    let res;
    try {
      res = spawn(securityBin, ["delete-generic-password", "-s", service], kcOpts);
    } catch (err) {
      const info = classifyKeychainError(err);
      if (info.reason === "not_found") {
        return { source, deleted: deletedCount > 0, backend: "keychain" };
      }
      throw makeKeychainDeleteError(source, info.reason);
    }
    if (keychainCommandFailed(res)) {
      const info = keychainResultInfo(res);
      if (info.reason === "not_found") {
        return { source, deleted: deletedCount > 0, backend: "keychain" };
      }
      throw makeKeychainDeleteError(source, info.reason);
    }
    deletedCount += 1;
  }
  let checkRes;
  try {
    checkRes = spawn(securityBin, ["find-generic-password", "-s", service], kcOpts);
  } catch (err) {
    const info = classifyKeychainError(err);
    if (info.reason === "not_found") {
      return { source, deleted: deletedCount > 0, backend: "keychain" };
    }
    throw makeKeychainDeleteError(source, info.reason);
  }
  if (keychainCommandFailed(checkRes)) {
    const info = keychainResultInfo(checkRes);
    if (info.reason === "not_found") {
      return { source, deleted: deletedCount > 0, backend: "keychain" };
    }
    throw makeKeychainDeleteError(source, info.reason);
  }
  throw new UniversityFetchError(
    "CREDENTIAL_STORE_FAILED",
    `Failed to delete credentials for ${source} from macOS Keychain: more than ${KEYCHAIN_MAX_DELETE_ENTRIES} entries remained. Run \`university-fetch auth-clear --source ${source}\` again.`,
    { source, backend: "keychain", reason: "delete_limit_exceeded" }
  );
}

export function getAuthStatus({
  backend: explicitBackend,
  platform = process.platform,
  env = process.env,
  runtimeConfig,
  exec = execFileSync,
  spawn = spawnSync,
  timeoutMs,
} = {}) {
  const cfg = runtimeConfig ?? loadRuntimeConfig({ env }).data;
  const backend = resolveCredentialBackend({ backend: explicitBackend, platform, env, runtimeConfig: cfg });
  const secretServiceTimeoutMs = timeoutMs ?? DEFAULT_SECRET_SERVICE_TIMEOUT_MS;
  const keychainTimeoutMs = timeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS;
  const result = {};

  if (backend === "none") {
    for (const src of LMS_SOURCES) {
      result[src] = {
        configured: false,
        username: null,
        backend: "none",
        mode: "manual_browser_login",
      };
    }
    return result;
  }

  if (backend === "oci_vault") {
    for (const src of LMS_SOURCES) {
      const srcCfg = resolveOciVaultSourceConfig(src, { env, runtimeConfig: cfg });
      result[src] = {
        configured: srcCfg.configured,
        username: srcCfg.username,
        backend: "oci_vault",
        secret_configured: Boolean(srcCfg.secretOcid || (srcCfg.vaultId && srcCfg.secretName)),
        ...(srcCfg.placeholder ? { placeholder: true, reason: "template_placeholder" } : {}),
      };
    }
    return result;
  }

  if (backend === "command") {
    for (const src of LMS_SOURCES) {
      const srcCfg = resolveCommandAuthSourceConfig(src, { env, runtimeConfig: cfg });
      result[src] = {
        configured: srcCfg.configured,
        username: srcCfg.username,
        backend: "command",
        command_configured: Boolean(srcCfg.command),
        ...(srcCfg.placeholder ? { placeholder: true, reason: "template_placeholder" } : {}),
      };
    }
    return result;
  }

  if (backend === "secret_service") {
    for (const src of LMS_SOURCES) {
      try {
        const parsed = searchSecretServiceEntries(src, {
          env,
          spawn,
          timeoutMs: secretServiceTimeoutMs,
        });
        if (parsed.usernames.length > 1 || parsed.usernameCount > 1) {
          result[src] = {
            configured: false,
            username: null,
            backend: "secret_service",
            available: true,
            ambiguous: true,
            ...(parsed.invalid ? { invalid: true } : {}),
          };
        } else if (parsed.invalid) {
          result[src] = {
            configured: false,
            username: null,
            backend: "secret_service",
            available: true,
            invalid: true,
            ...(parsed.ambiguous ? { ambiguous: true } : {}),
          };
        } else if (parsed.ambiguous) {
          result[src] = {
            configured: false,
            username: null,
            backend: "secret_service",
            available: true,
            ambiguous: true,
          };
        } else {
          const username = parsed.usernames[0] || null;
          result[src] = {
            configured: Boolean(username),
            username,
            backend: "secret_service",
            available: true,
          };
        }
      } catch (err) {
        if (err?.code === "INSECURE_DEBUG_ENV") throw err;
        if (err?.code === "CREDENTIAL_BACKEND_UNAVAILABLE") {
          result[src] = {
            configured: false,
            username: null,
            backend: "secret_service",
            available: false,
            reason: err.details?.reason || "service_unavailable",
          };
        } else {
          result[src] = {
            configured: false,
            username: null,
            backend: "secret_service",
            available: false,
            reason: "execution_failed",
          };
        }
      }
    }
    return result;
  }

  assertNoChildProcessDebug(env);
  const securityBin = keychainSecurityBin(platform);
  const kcEnv = buildKeychainSubprocessEnv(env);
  for (const src of LMS_SOURCES) {
    const service = serviceName(src);
    try {
      const meta = exec(securityBin, ["find-generic-password", "-s", service], {
        encoding: "utf8",
        shell: false,
        env: kcEnv,
        timeout: keychainTimeoutMs,
        killSignal: SUBPROCESS_KILL_SIGNAL,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const parsedUsername = parseKeychainAccountOutput(meta);
      const username =
        parsedUsername && !CONTROL_CHAR_RE.test(parsedUsername) ? parsedUsername : null;
      result[src] = {
        configured: Boolean(username),
        username,
        backend: "keychain",
      };
    } catch (err) {
      const info = classifyKeychainError(err);
      if (info.unavailable) {
        result[src] = {
          configured: false,
          username: null,
          backend: "keychain",
          available: false,
          reason: info.reason,
        };
      } else {
        result[src] = {
          configured: false,
          username: null,
          backend: "keychain",
          available: true,
        };
      }
    }
  }
  return result;
}
