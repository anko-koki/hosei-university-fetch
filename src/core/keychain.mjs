import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { debuglog } from "node:util";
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
const KEYCHAIN_ENV_KEYS = Object.freeze(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]);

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

function classifyKeychainError(err) {
  if (!err) return { unavailable: false, reason: "not_found" };
  const code = err.code;
  if (code === "ENOENT") return { unavailable: true, reason: "binary_not_found" };
  if (code === "EACCES" || code === "EPERM") return { unavailable: true, reason: "permission_denied" };
  if (code === "ETIMEDOUT" || err.killed || err.signal) return { unavailable: true, reason: "timeout" };
  const stderr = String(err.stderr || "");
  if (
    err.status === 44 ||
    stderr.includes("The specified item could not be found in the keychain")
  ) {
    return { unavailable: false, reason: "not_found" };
  }
  if (typeof err.status === "number" && err.status !== 0) {
    return { unavailable: true, reason: "execution_failed" };
  }
  if (String(err.message || "").includes("The specified item could not be found in the keychain")) {
    return { unavailable: false, reason: "not_found" };
  }
  return { unavailable: true, reason: "execution_failed" };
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
    exec = execFileSync,
    spawn = spawnSync,
    timeoutMs = DEFAULT_SECRET_SERVICE_TIMEOUT_MS,
  } = {}
) {
  assertValidSource(source);
  const cleanUsername = normalizeAndValidateUsername(username, { rejectLeadingDash: true });
  assertValidPassword(password);

  const backend = resolveCredentialBackend({ backend: explicitBackend, platform, env, runtimeConfig });
  assertBackendSupportsWrite(source, backend);

  const service = serviceName(source);
  if (backend === "secret_service") {
    if (Buffer.byteLength(password, "utf8") > SECRET_SERVICE_MAX_PASSWORD_BYTES) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Password exceeds the maximum length supported by Linux Secret Service (${SECRET_SERVICE_MAX_PASSWORD_BYTES} UTF-8 bytes).`,
        { source, backend: "secret_service" }
      );
    }
    const existing = searchSecretServiceEntries(source, { env, spawn, timeoutMs });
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
      { source, env, spawn, timeoutMs, input: password, op: "store" }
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
        { source, env, spawn, timeoutMs, op: "clear" }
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
  try {
    exec("/usr/bin/swift", [fileURLToPath(new URL("../../scripts/store-keychain.swift", import.meta.url))], {
      input: JSON.stringify({ service, username: cleanUsername, password }),
      shell: false,
      env: buildKeychainSubprocessEnv(env),
      timeout: DEFAULT_KEYCHAIN_TIMEOUT_MS,
      killSignal: SUBPROCESS_KILL_SIGNAL,
      stdio: ["pipe", "ignore", "ignore"],
    });
  } catch {
    throw new Error("Failed to update Keychain credential.");
  }
  return { source, username: cleanUsername, stored: true, backend: "keychain" };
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
    exec = execFileSync,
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
    timeout: DEFAULT_KEYCHAIN_TIMEOUT_MS,
    killSignal: SUBPROCESS_KILL_SIGNAL,
    stdio: ["ignore", "pipe", "pipe"],
  };
  const service = serviceName(source);
  let username;
  let password;
  try {
    const meta = exec(securityBin, ["find-generic-password", "-s", service], kcOpts);
    const acctMatch = meta.match(/"acct"<blob>="([^"]*)"/);
    username = acctMatch ? acctMatch[1] : "";
    if (!username) return null;

    password = exec(
      securityBin,
      ["find-generic-password", "-s", service, "-a", username, "-w"],
      kcOpts
    ).replace(/\r?\n$/, "");

    if (!password) return null;
  } catch {
    return null;
  }
  if (CONTROL_CHAR_RE.test(username)) {
    throw new UniversityFetchError(
      "CREDENTIAL_FETCH_FAILED",
      `macOS Keychain returned an invalid username format for ${source}.`,
      { source, backend: "keychain" }
    );
  }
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
    exec = execFileSync,
    spawn = spawnSync,
    timeoutMs = DEFAULT_SECRET_SERVICE_TIMEOUT_MS,
  } = {}
) {
  assertValidSource(source);
  const backend = resolveCredentialBackend({ backend: explicitBackend, platform, env, runtimeConfig });
  assertBackendSupportsWrite(source, backend);

  const service = serviceName(source);
  if (backend === "secret_service") {
    const existing = searchSecretServiceEntries(source, { env, spawn, timeoutMs });
    if (!existing.invalid && !existing.ambiguous && !existing.hasEntries && existing.usernames.length === 0) {
      return { source, deleted: false, backend: "secret_service" };
    }
    const clearRes = runSecretTool(
      ["clear", "--", "service", service, "application", APPLICATION_NAME],
      { source, env, spawn, timeoutMs, op: "clear" }
    );
    if (clearRes.status === 1 && !clearRes.stderr.trim()) {
      const remaining = searchSecretServiceEntries(source, { env, spawn, timeoutMs });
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
  try {
    exec(keychainSecurityBin(platform), ["delete-generic-password", "-s", service], {
      shell: false,
      env: buildKeychainSubprocessEnv(env),
      timeout: DEFAULT_KEYCHAIN_TIMEOUT_MS,
      killSignal: SUBPROCESS_KILL_SIGNAL,
      stdio: "ignore",
    });
    return { source, deleted: true, backend: "keychain" };
  } catch {
    return { source, deleted: false, backend: "keychain" };
  }
}

export function getAuthStatus({
  backend: explicitBackend,
  platform = process.platform,
  env = process.env,
  runtimeConfig,
  exec = execFileSync,
  spawn = spawnSync,
  timeoutMs = DEFAULT_SECRET_SERVICE_TIMEOUT_MS,
} = {}) {
  const cfg = runtimeConfig ?? loadRuntimeConfig({ env }).data;
  const backend = resolveCredentialBackend({ backend: explicitBackend, platform, env, runtimeConfig: cfg });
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
        const parsed = searchSecretServiceEntries(src, { env, spawn, timeoutMs });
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
        timeout: DEFAULT_KEYCHAIN_TIMEOUT_MS,
        killSignal: SUBPROCESS_KILL_SIGNAL,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const acctMatch = meta.match(/"acct"<blob>="([^"]*)"/);
      const username = acctMatch?.[1] && !CONTROL_CHAR_RE.test(acctMatch[1]) ? acctMatch[1] : null;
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
