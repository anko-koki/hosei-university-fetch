import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SENSITIVE_PARAM_PATTERN } from "./redact-uri.mjs";
import { isRepoConfigPath } from "./path-guard.mjs";
import { UniversityFetchError } from "./schema.mjs";

export function resolveHomeDir(env = process.env) {
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  if (typeof home === "string" && home.includes("\0")) invalidRuntime();
  return typeof home === "string" && home.trim() ? home.trim() : os.homedir();
}

export function expandHomePath(p, env = process.env) {
  if (p != null && (typeof p !== "string" || p.includes("\0"))) invalidRuntime();
  if (!p) return p;
  if (p === "~") return resolveHomeDir(env);
  if (p.startsWith("~/")) return path.join(resolveHomeDir(env), p.slice(2));
  return p;
}

export const MINIMAL_SUBPROCESS_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
]);

export function buildMinimalSubprocessEnv(env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const filtered = {};
  for (const key of MINIMAL_SUBPROCESS_ENV_KEYS) {
    if (typeof sourceEnv[key] === "string") {
      filtered[key] = sourceEnv[key];
    }
  }
  return filtered;
}

export function resolveConfigDir(env = process.env) {
  const explicit = env.UNIVERSITY_FETCH_CONFIG_DIR;
  if (explicit && String(explicit).trim()) {
    return path.resolve(expandHomePath(String(explicit).trim(), env));
  }
  return path.join(resolveHomeDir(env), ".config", "university-fetch");
}

export function resolveRuntimeConfigPath(env = process.env) {
  if (
    env &&
    typeof env === "object" &&
    env.env &&
    typeof env.env === "object" &&
    Object.keys(env).length === 1
  ) {
    env = env.env;
  }
  const explicit = env.UNIVERSITY_FETCH_RUNTIME_CONFIG;
  if (explicit && String(explicit).trim()) {
    return path.resolve(expandHomePath(String(explicit).trim(), env));
  }
  return path.join(resolveConfigDir(env), "runtime.json");
}

export const FACULTY_PROVENANCE = Symbol.for("university-fetch.runtimeProvenance");
export const CONFIG_TIER = Symbol.for("university-fetch.configTier");

/**
 * Load optional non-secret runtime configuration (paths, socket, OCI Vault OCIDs, usernames).
 * Never stores or reads plaintext passwords.
 */
export function loadRuntimeConfig({ env = process.env, configPath } = {}) {
  const filePath = configPath ? path.resolve(expandHomePath(configPath, env)) : resolveRuntimeConfigPath(env);
  const user = readRuntime(filePath);
  if (configPath || env.UNIVERSITY_FETCH_RUNTIME_CONFIG?.trim()) return user;
  const template = readRuntime(fileURLToPath(new URL("../../config/runtime.json", import.meta.url)));
  if (!template.exists) return user;
  if (!user.exists) {
    Object.defineProperty(template.data, FACULTY_PROVENANCE, {
      value: { userData: {}, templateData: template.data },
      enumerable: false,
    });
    return template;
  }
  const merged = mergeRuntime(template.data, user.data, sections, { crossFile: true });
  Object.defineProperty(merged, FACULTY_PROVENANCE, {
    value: { userData: user.data, templateData: template.data },
    enumerable: false,
  });
  return { ...user, data: merged };
}

function invalidRuntime() {
  throw new UniversityFetchError("RUNTIME_CONFIG_INVALID", "Invalid or unreadable runtime configuration.");
}

function readRuntime(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return { path: file, exists: true, data: normalizeRuntime(data) };
  } catch (error) {
    if (error.code === "ENOENT") return { path: file, exists: false, data: {} };
    invalidRuntime();
  }
}

const credentialFields = {};
const credentialsSchema = { webclass: credentialFields, moodle: credentialFields };
const sections = { browser: {}, vpn: {}, credentials: credentialsSchema, auth_circuit_breaker: {}, auth: {
  credentials: credentialsSchema, circuit_breaker: {},
} };

function mergeRuntime(base, overrides, schema = sections, options = {}) {
  const inherited = { ...base };
  if (schema === credentialFields && first(overrides.secret_name, overrides.secret_ocid)) {
    delete inherited.secret_name;
    delete inherited.secret_ocid;
  }
  const fields = Object.entries(overrides).filter(([, value]) =>
    value != null && (typeof value !== "string" || value.trim()));
  const result = { ...inherited, ...Object.fromEntries(fields) };
  if (schema === sections && overrides.followup_hints !== undefined) {
    delete result.followup_hints;
    if (overrides.followup_hints !== null) result.followup_hints = overrides.followup_hints;
  }
  for (const [key, children] of Object.entries(schema)) {
    if (overrides[key]) result[key] = mergeRuntime(base[key] ?? {}, overrides[key], children, options);
  }
  if (options.crossFile && schema === sections && first(overrides.auth?.oci_vault_id) && result.auth?.credentials) {
    result.auth = { ...result.auth, credentials: { ...result.auth.credentials } };
    for (const src of Object.keys(credentialsSchema)) {
      if (result.auth.credentials[src] && !first(overrides.auth?.credentials?.[src]?.vault_id)) {
        const nextCred = { ...result.auth.credentials[src] };
        delete nextCred.vault_id;
        result.auth.credentials[src] = nextCred;
      }
    }
  }
  if (options.crossFile && schema === sections && overrides.auth?.command !== undefined && result.auth?.credentials) {
    result.auth = { ...result.auth, credentials: { ...result.auth.credentials } };
    for (const src of Object.keys(credentialsSchema)) {
      if (result.auth.credentials[src] && overrides.auth?.credentials?.[src]?.command === undefined) {
        const nextCred = { ...result.auth.credentials[src] };
        delete nextCred.command;
        result.auth.credentials[src] = nextCred;
      }
    }
  }
  return result;
}

export function normalizeRuntime(cfg) {
  validateRuntime(cfg);
  const { credential_backend, oci_python, oci_vault_id, credentials, auth_circuit_breaker,
    vpn_mode, vpn_socket_path, vpn_idle_timeout_ms, ...current } = cfg;
  const legacy = {};
  if ([credential_backend, oci_python, oci_vault_id, credentials, auth_circuit_breaker].some(v => v != null)) {
    legacy.auth = { backend: credential_backend, oci_python, oci_vault_id, credentials, circuit_breaker: auth_circuit_breaker };
  }
  if ([vpn_mode, vpn_socket_path, vpn_idle_timeout_ms].some(v => v != null)) {
    legacy.vpn = { mode: vpn_mode, socket_path: vpn_socket_path, idle_timeout_ms: vpn_idle_timeout_ms };
  }
  return mergeRuntime(mergeRuntime({}, legacy), current);
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const PYTHON_SUBPROCESS_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SYSTEMROOT",
]);

export function buildPythonSubprocessEnv(env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const filtered = {};
  for (const key of PYTHON_SUBPROCESS_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === "string") {
      filtered[key] = value;
    }
  }
  return filtered;
}

export const CREDENTIAL_BACKENDS = Object.freeze([
  "none",
  "keychain",
  "secret_service",
  "command",
  "oci_vault",
]);

export const DEFAULT_VPN_KEYCHAIN_SERVICE = "university-fetch:vpn";
export const LEGACY_VPN_KEYCHAIN_SERVICE = "local.hoppiidesk.app.vpn";

function validateCommandArray(value, { argument = false } = {}) {
  const fail = (message) => {
    if (argument) throw new UniversityFetchError("INVALID_ARGUMENT", message);
    invalidRuntime();
  };
  if (!Array.isArray(value) || value.length === 0) {
    fail("Credential command must be a non-empty array of strings.");
  }
  for (const part of value) {
    if (typeof part !== "string" || part.includes("\0")) {
      fail("Credential command elements must be strings without NUL bytes.");
    }
  }
  if (!value[0].trim()) {
    fail("Credential command executable must be non-empty.");
  }
  return value;
}

function validateCredentialBackendValue(value, { argument = false } = {}) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : null;
  if (normalized && CREDENTIAL_BACKENDS.includes(normalized)) return normalized;
  const message = `Credential backend must be one of: ${CREDENTIAL_BACKENDS.join(", ")}.`;
  if (argument) throw new UniversityFetchError("INVALID_ARGUMENT", message);
  invalidRuntime();
}

function isAllowedSecretRefPath(segments) {
  if (segments.length === 4 && segments[0] === "auth" && segments[1] === "credentials") {
    return (
      (segments[2] === "webclass" || segments[2] === "moodle") &&
      (segments[3] === "secret_name" || segments[3] === "secret_ocid")
    );
  }
  if (segments.length === 3 && segments[0] === "credentials") {
    return (
      (segments[1] === "webclass" || segments[1] === "moodle") &&
      (segments[2] === "secret_name" || segments[2] === "secret_ocid")
    );
  }
  return false;
}

function isAllowedContainerPath(segments) {
  if (segments.length === 1 && segments[0] === "auth") return true;
  if (segments.length === 1 && segments[0] === "credentials") return true;
  if (segments.length === 2 && segments[0] === "auth" && segments[1] === "credentials") return true;
  return false;
}

function isAllowedCredentialBackendPath(segments) {
  return segments.length === 1 && segments[0] === "credential_backend";
}
const EXTRA_SENSITIVE_KEY_RE =
  /(?:password|passwd|pwd|passphrase|secret|token|authorization|auth[_-]?header|api[_-]?key|apikey|access[_-]?key|private[_-]?key|cookie|session|credential|bearer)/i;
export const PASSWORD_LIKE_KEY_RE = new RegExp(
  `(?:${SENSITIVE_PARAM_PATTERN.source})|(?:${EXTRA_SENSITIVE_KEY_RE.source})`,
  "i"
);

function isSensitiveKeyName(key) {
  return SENSITIVE_PARAM_PATTERN.test(key) || EXTRA_SENSITIVE_KEY_RE.test(key);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatPathSegments(segments) {
  let out = "";
  for (const segment of segments) {
    if (segment.startsWith("[")) out += segment;
    else out += out ? `.${segment}` : segment;
  }
  return out;
}

function findPasswordLikeKeySegments(obj, segments) {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const found = findPasswordLikeKeySegments(obj[i], [...segments, `[${i}]`]);
      if (found) return found;
    }
    return null;
  }
  for (const [key, value] of Object.entries(obj)) {
    const nextSegments = [...segments, key];
    const keyPath = formatPathSegments(nextSegments);
    if (isSensitiveKeyName(key)) {
      if (isAllowedSecretRefPath(nextSegments)) {
        if (value !== null && value !== undefined && typeof value !== "string") {
          return keyPath;
        }
        continue;
      }
      if (isAllowedCredentialBackendPath(nextSegments)) {
        if (value !== null && value !== undefined && typeof value !== "string") {
          return keyPath;
        }
        continue;
      }
      if (isAllowedContainerPath(nextSegments)) {
        if (!isPlainObject(value)) {
          return keyPath;
        }
        const nested = findPasswordLikeKeySegments(value, nextSegments);
        if (nested) return nested;
        continue;
      }
      return keyPath;
    }
    const nested = findPasswordLikeKeySegments(value, nextSegments);
    if (nested) return nested;
  }
  return null;
}

export function findPasswordLikeKey(obj, prefix = "") {
  const initialSegments = typeof prefix === "string" && prefix ? prefix.split(".") : [];
  return findPasswordLikeKeySegments(obj, initialSegments);
}

export function assertNoPasswordLikeKeys(cfg) {
  const bad = findPasswordLikeKey(cfg);
  if (bad) {
    throw new UniversityFetchError(
      "RUNTIME_CONFIG_INVALID",
      `Refusing to persist sensitive key "${bad}" in runtime.json. Use OS keyring/Keychain, command, or oci_vault instead.`
    );
  }
}

const FOLLOWUP_HINTS_KEYS = new Set(["mode", "disable_default_external_checks", "items"]);
const FOLLOWUP_HINTS_ITEM_KEYS = new Set([
  "id", "kind", "priority", "channel", "commands", "title", "message", "suggested_command",
]);
const FOLLOWUP_HINTS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FOLLOWUP_HINTS_KINDS = Object.freeze(["external_check", "custom_hint"]);
const FOLLOWUP_HINTS_PRIORITIES = Object.freeze(["high", "medium", "low"]);
const FOLLOWUP_HINT_MESSAGE_FORBIDDEN_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
export const RESERVED_FETCH_SUGGESTION_IDS = Object.freeze([
  "refetch_ledger_issues",
  "fetch_unfetched_updates",
]);
export const NEXT_STEP_COMMANDS = Object.freeze(["brief", "ledger_check", "get_due_items", "get_course_updates"]);
export const DEFAULT_EXTERNAL_CHECK_COMMANDS = Object.freeze(["brief", "get_due_items", "get_course_updates"]);

function invalidFollowupHints(message) {
  throw new UniversityFetchError("RUNTIME_CONFIG_INVALID", `Invalid followup_hints configuration: ${message}`);
}

function normalizeFollowupHintCommand(value) {
  return value.trim().toLowerCase().replace(/-/g, "_");
}

export function normalizeFollowupHintsConfig(raw) {
  if (raw === undefined || raw === null) return null;
  assertNoPasswordLikeKeys({ followup_hints: raw });
  if (!isPlainObject(raw)) invalidFollowupHints("must be a plain object.");
  for (const key of Object.keys(raw)) {
    if (!FOLLOWUP_HINTS_KEYS.has(key)) invalidFollowupHints(`unknown key "${key}".`);
  }
  let mode = "append";
  if (raw.mode !== undefined) {
    if (raw.mode !== "append" && raw.mode !== "replace") {
      invalidFollowupHints('"mode" must be "append" or "replace".');
    }
    mode = raw.mode;
  }
  let disableDefaultExternalChecks = false;
  if (raw.disable_default_external_checks !== undefined) {
    if (typeof raw.disable_default_external_checks !== "boolean") {
      invalidFollowupHints('"disable_default_external_checks" must be a boolean.');
    }
    disableDefaultExternalChecks = raw.disable_default_external_checks;
  }
  const items = [];
  if (raw.items !== undefined) {
    if (!Array.isArray(raw.items)) invalidFollowupHints('"items" must be an array.');
    if (raw.items.length > 20) invalidFollowupHints('"items" must contain at most 20 entries.');
    const seenIds = new Set();
    for (let index = 0; index < raw.items.length; index++) {
      const entry = raw.items[index];
      const where = `items[${index}]`;
      if (!isPlainObject(entry)) invalidFollowupHints(`${where} must be a plain object.`);
      for (const key of Object.keys(entry)) {
        if (!FOLLOWUP_HINTS_ITEM_KEYS.has(key)) invalidFollowupHints(`${where} has unknown key "${key}".`);
      }
      let id;
      if (entry.id === undefined) {
        id = `custom_hint_${index + 1}`;
      } else {
        if (typeof entry.id !== "string" || !FOLLOWUP_HINTS_ID_RE.test(entry.id)) {
          invalidFollowupHints(`${where}.id must match /^[a-z0-9][a-z0-9_-]{0,63}$/.`);
        }
        id = entry.id;
      }
      if (RESERVED_FETCH_SUGGESTION_IDS.includes(id)) {
        invalidFollowupHints(`${where}.id is reserved for built-in fetch suggestions.`);
      }
      if (seenIds.has(id)) invalidFollowupHints(`${where}.id duplicates another hint id.`);
      seenIds.add(id);
      let kind = "custom_hint";
      if (entry.kind !== undefined) {
        if (!FOLLOWUP_HINTS_KINDS.includes(entry.kind)) {
          invalidFollowupHints(`${where}.kind must be one of: ${FOLLOWUP_HINTS_KINDS.join(", ")}.`);
        }
        kind = entry.kind;
      }
      let priority = "medium";
      if (entry.priority !== undefined) {
        if (!FOLLOWUP_HINTS_PRIORITIES.includes(entry.priority)) {
          invalidFollowupHints(`${where}.priority must be one of: ${FOLLOWUP_HINTS_PRIORITIES.join(", ")}.`);
        }
        priority = entry.priority;
      }
      let channel;
      if (entry.channel !== undefined) {
        if (typeof entry.channel !== "string") invalidFollowupHints(`${where}.channel must be a string.`);
        const trimmed = entry.channel.trim();
        if (!trimmed || trimmed.length > 64 || CONTROL_CHAR_RE.test(entry.channel)) {
          invalidFollowupHints(`${where}.channel must be 1-64 characters without control characters.`);
        }
        channel = trimmed;
      }
      let commands = ["all"];
      if (entry.commands !== undefined) {
        if (!Array.isArray(entry.commands) || entry.commands.length === 0) {
          invalidFollowupHints(`${where}.commands must be a non-empty array.`);
        }
        const normalized = [];
        for (const command of entry.commands) {
          if (typeof command !== "string") invalidFollowupHints(`${where}.commands must contain strings.`);
          const value = normalizeFollowupHintCommand(command);
          if (value !== "all" && !NEXT_STEP_COMMANDS.includes(value)) {
            invalidFollowupHints(`${where}.commands contains an unknown command.`);
          }
          if (!normalized.includes(value)) normalized.push(value);
        }
        commands = normalized;
      }
      if (typeof entry.title !== "string") invalidFollowupHints(`${where}.title is required and must be a string.`);
      const title = entry.title.trim();
      if (!title || title.length > 200 || CONTROL_CHAR_RE.test(entry.title)) {
        invalidFollowupHints(`${where}.title must be 1-200 characters without control characters.`);
      }
      if (typeof entry.message !== "string") invalidFollowupHints(`${where}.message is required and must be a string.`);
      const message = entry.message.trim();
      if (!message || message.length > 1000 ||
          FOLLOWUP_HINT_MESSAGE_FORBIDDEN_CONTROL_RE.test(entry.message)) {
        invalidFollowupHints(`${where}.message must be 1-1000 characters without disallowed control characters.`);
      }
      let suggestedCommand;
      if (entry.suggested_command !== undefined) {
        if (typeof entry.suggested_command !== "string") {
          invalidFollowupHints(`${where}.suggested_command must be a string.`);
        }
        const trimmed = entry.suggested_command.trim();
        if (!trimmed || trimmed.length > 500 || CONTROL_CHAR_RE.test(entry.suggested_command)) {
          invalidFollowupHints(`${where}.suggested_command must be 1-500 characters without control characters.`);
        }
        suggestedCommand = trimmed;
      }
      items.push({
        id, kind, priority,
        ...(channel !== undefined ? { channel } : {}),
        commands, title, message,
        ...(suggestedCommand !== undefined ? { suggested_command: suggestedCommand } : {}),
      });
    }
  }
  return { mode, disable_default_external_checks: disableDefaultExternalChecks, items };
}

export function validateRuntime(cfg, schema = sections) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) invalidRuntime();
  for (const [key, children] of Object.entries(schema)) {
    if (cfg[key] !== undefined) validateRuntime(cfg[key], children);
  }
  if (schema !== sections) return;
  if (cfg.followup_hints !== undefined) normalizeFollowupHintsConfig(cfg.followup_hints);
  for (const value of [cfg.base_dir, cfg.cache_dir, cfg.python_bin, cfg.vpn_socket_path, cfg.vpn?.socket_path,
    cfg.vpn?.cert_pin_path, cfg.vpn?.keychain_service, cfg.auth?.oci_python, cfg.oci_python]) {
    if (value != null && (typeof value !== "string" || value.includes("\0"))) invalidRuntime();
  }
  for (const value of [cfg.oci_vault_id, cfg.auth?.oci_vault_id]) {
    if (value != null && (typeof value !== "string" || CONTROL_CHAR_RE.test(value))) invalidRuntime();
  }
  if (cfg.default_faculty_code != null && (typeof cfg.default_faculty_code !== "string" ||
      (cfg.default_faculty_code.trim() && !facultyCodePattern.test(cfg.default_faculty_code.trim())))) {
    invalidRuntime();
  }
  for (const mode of [cfg.vpn_mode, cfg.vpn?.mode]) {
    if (mode != null && (typeof mode !== "string" ||
        (mode.trim() && !["external", "helper", "disabled"].includes(mode.trim().toLowerCase())))) {
      invalidRuntime();
    }
  }
  for (const timeout of [cfg.vpn_idle_timeout_ms, cfg.vpn?.idle_timeout_ms]) {
    if (timeout == null) continue;
    if (typeof timeout === "number") {
      if (!Number.isSafeInteger(timeout) || timeout < 0) invalidRuntime();
    } else if (typeof timeout === "string") {
      const trimmed = timeout.trim();
      if (trimmed && (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed)))) invalidRuntime();
    } else {
      invalidRuntime();
    }
  }
  for (const cb of [cfg.auth_circuit_breaker, cfg.auth?.circuit_breaker]) {
    if (!cb) continue;
    for (const field of ["threshold", "cooldown_seconds"]) {
      const val = cb[field];
      if (val == null) continue;
      if (typeof val === "number") {
        if (!Number.isFinite(val) || val < 1) invalidRuntime();
      } else if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed && (!Number.isFinite(Number(trimmed)) || Number(trimmed) < 1)) invalidRuntime();
      } else {
        invalidRuntime();
      }
    }
  }
  if (cfg.credential_backend != null && (typeof cfg.credential_backend !== "string" || cfg.credential_backend.trim())) {
    validateCredentialBackendValue(cfg.credential_backend);
  }
  if (cfg.auth?.backend != null && (typeof cfg.auth.backend !== "string" || cfg.auth.backend.trim())) {
    validateCredentialBackendValue(cfg.auth.backend);
  }
  if (cfg.auth?.command !== undefined) {
    validateCommandArray(cfg.auth.command);
  }
  for (const credentials of [cfg.credentials, cfg.auth?.credentials]) {
    for (const row of [credentials?.webclass, credentials?.moodle]) {
      for (const key of ["username", "secret_ocid", "secret_name", "vault_id"]) {
        if (row?.[key] != null && (typeof row[key] !== "string" || CONTROL_CHAR_RE.test(row[key]))) invalidRuntime();
      }
      if (row?.command !== undefined) {
        validateCommandArray(row.command);
      }
    }
  }
  if (cfg.browser?.transport !== undefined) browserTransport(cfg.browser.transport);
  if (cfg.browser?.port !== undefined) browserPort(cfg.browser.port);
  if (cfg.browser?.profile_dir != null && (typeof cfg.browser.profile_dir !== "string" || CONTROL_CHAR_RE.test(cfg.browser.profile_dir))) invalidRuntime();
}

export function resolveRuntimeBaseDir({ env = process.env, runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  return cfg.base_dir;
}

function browserTransport(value) {
  if (typeof value !== "string" || !["pipe", "cdp"].includes(value.trim().toLowerCase())) invalidRuntime();
  return value.trim().toLowerCase();
}

function browserPort(value, argument = false) {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 1 && value <= 65535) return value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const port = Number(trimmed);
      if (Number.isSafeInteger(port) && port >= 1 && port <= 65535) return port;
    }
  }
  if (argument) throw new UniversityFetchError("INVALID_ARGUMENT", "Browser port must be an integer from 1 to 65535.");
  invalidRuntime();
}

// Blank values are unset. In particular, preserve zero for immediate VPN disconnect.
function first(...values) {
  const value = values.find(v => v != null && String(v).trim());
  return typeof value === "string" ? value.trim() : value;
}

const YOUR_PLACEHOLDER_KEYWORDS =
  "(?:username|user|id|secret|vault|ocid|password|student|service|client|group)";
const TEMPLATE_PLACEHOLDER_PATTERNS = Object.freeze([
  /^<[^<>]+>$/,
  new RegExp(
    "^(?:" +
      "your[-_]" + YOUR_PLACEHOLDER_KEYWORDS + "(?:$|[-_.].*)" +
      "|replace[-_]with[-_].+" +
      "|replace[-_]me(?:$|[-_.].*)" +
      "|placeholder(?:$|[-_.].*)" +
      "|example[-_](?:user|secret|vault|ocid)(?:$|[-_.].*)" +
      ")$",
    "i"
  ),
  /^\.{2,}$/,
  new RegExp(
    "^ocid1\\.[a-z0-9_.-]+(?:\\.\\.|\\.)(?:" +
      "replace[-_]with[-_][a-z0-9_.-]+" +
      "|placeholder(?:$|[-_.].*)" +
      "|your[-_]" + YOUR_PLACEHOLDER_KEYWORDS + "(?:$|[-_.].*)" +
      "|<[^<>]+>" +
      "|\\.{2,}" +
      "|replace[-_]me(?:$|[-_.].*)" +
      ")$",
    "i"
  ),
]);

export function isTemplatePlaceholderValue(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return TEMPLATE_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function resolvePythonBin({ pythonBin, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  if (pythonBin != null && (typeof pythonBin !== "string" || pythonBin.includes("\0"))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Python binary path must be a string without NUL bytes.");
  }
  let value = first(pythonBin, env.UNIVERSITY_FETCH_PYTHON, cfg.python_bin, "python3");
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      trimmed.length >= 2 &&
      ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
        (trimmed.startsWith('"') && trimmed.endsWith('"')))
    ) {
      const inner = trimmed.slice(1, -1);
      if (inner.trim()) value = inner;
    }
  }
  return expandHomePath(value, env);
}

export function resolveOciPythonBin({ pythonBin: explicitPythonBin, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  if (explicitPythonBin != null && (typeof explicitPythonBin !== "string" || explicitPythonBin.includes("\0"))) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Python binary path must be a string without NUL bytes.");
  }
  const values = [
    explicitPythonBin,
    env.UNIVERSITY_FETCH_OCI_PYTHON,
    cfg.auth?.oci_python,
  ];
  rejectControlChars(values);
  const selected = first(...values);
  const pythonBin = selected !== undefined
    ? selected
    : resolvePythonBin({ pythonBin: explicitPythonBin, env, runtimeConfig: cfg });
  return expandHomePath(pythonBin, env);
}

export function resolveCredentialBackend({ backend, platform = process.platform, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  const explicitArg = first(backend);
  if (explicitArg !== undefined) {
    return validateCredentialBackendValue(explicitArg, { argument: true });
  }
  const explicitEnv = first(env.UNIVERSITY_FETCH_CREDENTIAL_BACKEND);
  if (explicitEnv !== undefined) {
    return validateCredentialBackendValue(explicitEnv, { argument: true });
  }
  const explicitCfg = first(cfg.auth?.backend);
  if (explicitCfg !== undefined) {
    return validateCredentialBackendValue(explicitCfg, { argument: false });
  }
  return platform === "darwin" ? "keychain" : "none";
}

function configuredSocket(socketPath, env, cfg) {
  return first(socketPath, env.HOPPI_VPN_SOCKET_PATH, env.UNIVERSITY_FETCH_VPN_SOCKET_PATH,
    cfg.vpn?.socket_path);
}

export function resolveVpnSocketPath({ socketPath, platform = process.platform, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  return expandHomePath(configuredSocket(socketPath, env, cfg), env) ??
    (platform === "linux" ? "/run/hoppii-vpn-helper.sock" : "/var/run/hoppii-vpn-helper.sock");
}

export function resolveVpnMode({ mode, env = process.env, runtimeConfig: cfg = loadRuntimeConfig({ env }).data,
  socketPath, platform, hasHelperClient, helperClient, existsSync = fs.existsSync } = {}) {
  cfg = normalizeRuntime(cfg);
  const value = first(mode, env.UNIVERSITY_FETCH_VPN_MODE, cfg.vpn?.mode);
  if (value !== undefined) {
    const normalized = typeof value === "string" ? value.toLowerCase() : null;
    if (["external", "helper", "disabled"].includes(normalized)) return normalized;
    throw new UniversityFetchError("INVALID_ARGUMENT", "VPN mode must be external, helper or disabled.");
  }
  if (hasHelperClient || helperClient || configuredSocket(socketPath, env, cfg)) return "helper";
  return existsSync(resolveVpnSocketPath({ platform, env, runtimeConfig: cfg })) ? "helper" : "external";
}

export function resolveVpnIdleTimeoutConfig({ idleTimeoutMs, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  return first(idleTimeoutMs, env.UNIVERSITY_FETCH_VPN_IDLE_TIMEOUT_MS, cfg.vpn?.idle_timeout_ms);
}

export function hasExplicitVpnKeychainService({ keychainService, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  return first(keychainService, env.UNIVERSITY_FETCH_VPN_KEYCHAIN_SERVICE, cfg.vpn?.keychain_service) !== undefined;
}

export function resolveVpnKeychainService({ keychainService, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  return first(keychainService, env.UNIVERSITY_FETCH_VPN_KEYCHAIN_SERVICE, cfg.vpn?.keychain_service, DEFAULT_VPN_KEYCHAIN_SERVICE);
}

export function hasExplicitVpnCertPinPath({ certPinPath, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  return first(certPinPath, env.UNIVERSITY_FETCH_VPN_CERT_PIN_PATH, cfg.vpn?.cert_pin_path) !== undefined;
}

export function resolveLegacyVpnCertPinPath({ env = process.env } = {}) {
  return path.join(resolveHomeDir(env), "Library", "Application Support", "Hoppii Desk", "vpn-config.json");
}

export function resolvePrimaryVpnCertPinPath({ env = process.env } = {}) {
  return path.join(resolveConfigDir(env), "vpn-config.json");
}

export function resolveVpnCertPinPath({ certPinPath, platform = process.platform, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data, existsSync = fs.existsSync } = {}) {
  cfg = normalizeRuntime(cfg);
  const explicit = first(certPinPath, env.UNIVERSITY_FETCH_VPN_CERT_PIN_PATH, cfg.vpn?.cert_pin_path);
  if (explicit !== undefined) return expandHomePath(explicit, env);
  const primary = resolvePrimaryVpnCertPinPath({ env });
  if (platform === "darwin" && !existsSync(primary)) {
    const legacy = resolveLegacyVpnCertPinPath({ env });
    if (existsSync(legacy)) return legacy;
  }
  return primary;
}

function parseCommandEnv(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    invalidRuntime();
  }
  return validateCommandArray(parsed, { argument: false });
}

function rejectControlChars(values) {
  for (const value of values) {
    if (typeof value === "string" && CONTROL_CHAR_RE.test(value)) {
      invalidRuntime();
    }
  }
}

export function resolveCommandAuthSourceConfig(source, { env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  const src = String(source || "").trim().toLowerCase();
  const isKnown = ["webclass", "moodle"].includes(src);
  const current = isKnown ? cfg.auth?.credentials?.[src] : undefined;
  const rawUsernameValues = isKnown
    ? [
        env[`UNIVERSITY_FETCH_${src.toUpperCase()}_USERNAME`],
        src === "webclass" ? env.UNIVERSITY_FETCH_SSO_USERNAME : null,
        current?.username,
      ]
    : [];
  rejectControlChars(rawUsernameValues);
  const rawUsername = isKnown ? (first(...rawUsernameValues) ?? null) : null;
  const username = isTemplatePlaceholderValue(rawUsername) ? null : rawUsername;
  const rawEnvCommand = isKnown
    ? first(
        env[`UNIVERSITY_FETCH_${src.toUpperCase()}_COMMAND`],
        src === "webclass" ? env.UNIVERSITY_FETCH_SSO_COMMAND : null,
        env.UNIVERSITY_FETCH_AUTH_COMMAND
      )
    : undefined;
  let command = null;
  if (rawEnvCommand !== undefined) {
    command = parseCommandEnv(rawEnvCommand);
  } else if (current?.command !== undefined) {
    command = validateCommandArray(current.command, { argument: false });
  } else if (cfg.auth?.command !== undefined) {
    command = validateCommandArray(cfg.auth.command, { argument: false });
  }
  if (command) {
    command = [expandHomePath(command[0], env), ...command.slice(1)];
  }
  const result = {
    source: src,
    username,
    command,
    configured: Boolean(username && command),
  };
  if (isTemplatePlaceholderValue(rawUsername)) result.placeholder = true;
  return result;
}

export function resolveTopLevelAuthCommand({ env = process.env, runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  const rawEnvCommand = first(env.UNIVERSITY_FETCH_AUTH_COMMAND);
  if (rawEnvCommand !== undefined) {
    return parseCommandEnv(rawEnvCommand);
  }
  if (cfg.auth?.command !== undefined) {
    return validateCommandArray(cfg.auth.command, { argument: false });
  }
  return null;
}

export function resolveOciVaultGlobalConfig({ env = process.env, runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  const vaultIdValues = [
    env.UNIVERSITY_FETCH_OCI_VAULT_ID,
    env.OCI_VAULT_ID,
    cfg.auth?.oci_vault_id,
  ];
  rejectControlChars(vaultIdValues);
  const rawOciVaultId = first(...vaultIdValues) ?? null;
  const ociVaultId = isTemplatePlaceholderValue(rawOciVaultId) ? null : rawOciVaultId;
  const pythonValues = [
    env.UNIVERSITY_FETCH_OCI_PYTHON,
    cfg.auth?.oci_python,
  ];
  rejectControlChars(pythonValues);
  const rawPython = first(...pythonValues);
  const ociPython = rawPython !== undefined ? expandHomePath(rawPython, env) : null;
  return { ociVaultId, ociPython };
}

export function resolveOciVaultSourceConfig(source, { env = process.env, pythonBin: explicitPythonBin,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  const src = String(source || "").trim().toLowerCase();
  const current = cfg.auth?.credentials?.[src];
  function field(key) {
    if (!["webclass", "moodle"].includes(src)) return null;
    const suffix = key.toUpperCase();
    const values = [
      env[`UNIVERSITY_FETCH_${src.toUpperCase()}_${suffix}`],
      src === "webclass" ? env[`UNIVERSITY_FETCH_SSO_${suffix}`] : null,
      current?.[key],
    ];
    rejectControlChars(values);
    return first(...values) ?? null;
  }
  const pythonBin = resolveOciPythonBin({
    pythonBin: explicitPythonBin,
    env,
    runtimeConfig: cfg,
  });
  const vaultIdValues = [
    env.UNIVERSITY_FETCH_OCI_VAULT_ID,
    env.OCI_VAULT_ID,
    current?.vault_id,
    cfg.auth?.oci_vault_id,
  ];
  rejectControlChars(vaultIdValues);
  const rawVaultId = first(...vaultIdValues) ?? null;
  const vaultId = isTemplatePlaceholderValue(rawVaultId) ? null : rawVaultId;
  const rawUsername = field("username");
  const username = isTemplatePlaceholderValue(rawUsername) ? null : rawUsername;
  const selector = prefix => ({
    secret_ocid: env[`UNIVERSITY_FETCH_${prefix}_SECRET_OCID`],
    secret_name: env[`UNIVERSITY_FETCH_${prefix}_SECRET_NAME`],
  });
  if (["webclass", "moodle"].includes(src)) {
    const s1 = selector(src.toUpperCase());
    rejectControlChars([s1.secret_ocid, s1.secret_name]);
    if (src === "webclass") {
      const s2 = selector("SSO");
      rejectControlChars([s2.secret_ocid, s2.secret_name]);
    }
    rejectControlChars([current?.secret_ocid, current?.secret_name]);
  }
  const tier = ["webclass", "moodle"].includes(src) && [
    selector(src.toUpperCase()), src === "webclass" && selector("SSO"), current,
  ].find(row => first(row?.secret_ocid, row?.secret_name));
  const rawSecretOcid = first(tier?.secret_ocid) ?? null;
  const rawSecretName = first(tier?.secret_name) ?? null;
  const secretOcid = isTemplatePlaceholderValue(rawSecretOcid) ? null : rawSecretOcid;
  const secretName = isTemplatePlaceholderValue(rawSecretName) ? null : rawSecretName;
  const secretReady = Boolean(secretOcid || (vaultId && secretName));
  const placeholder = isTemplatePlaceholderValue(rawUsername) ||
    (!secretReady && [rawSecretOcid, rawVaultId, rawSecretName].some(isTemplatePlaceholderValue));
  const result = { source: src, pythonBin, username, secretOcid, vaultId, secretName,
    configured: Boolean(username && secretReady) };
  if (placeholder) result.placeholder = true;
  return result;
}

export const DEFAULT_AUTH_CB_THRESHOLD = 3;
export const DEFAULT_AUTH_CB_COOLDOWN_SECONDS = 900;

export function resolveAuthCircuitBreakerConfig({ threshold, cooldownSeconds, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  const cb = cfg.auth?.circuit_breaker;
  function positive(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
  }
  return {
    threshold: positive(first(threshold, env.UNIVERSITY_FETCH_AUTH_CB_THRESHOLD, cb?.threshold), DEFAULT_AUTH_CB_THRESHOLD),
    cooldownSeconds: positive(first(cooldownSeconds, env.UNIVERSITY_FETCH_AUTH_CB_COOLDOWN_SECONDS,
      cb?.cooldown_seconds), DEFAULT_AUTH_CB_COOLDOWN_SECONDS),
  };
}

export function resolveCacheDir(subdir, { cacheDir, env = process.env, runtimeConfig } = {}) {
  if (cacheDir != null && typeof cacheDir !== "string") invalidRuntime();
  let resolved;
  if (typeof cacheDir === "string" && cacheDir.trim()) {
    resolved = path.resolve(expandHomePath(cacheDir.trim(), env));
  } else {
    const cfg = normalizeRuntime(runtimeConfig ?? loadRuntimeConfig({ env }).data);
    const xdg = first(env.XDG_CACHE_HOME);
    const base = first(env.UNIVERSITY_FETCH_CACHE_DIR, xdg && path.join(expandHomePath(xdg, env), "university-fetch"),
      cfg.cache_dir, path.join(resolveHomeDir(env), ".cache", "university-fetch"));
    resolved = path.join(path.resolve(expandHomePath(base, env)), subdir || "");
  }
  if (isRepoConfigPath(resolved)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to use a cache directory inside repository config/."
    );
  }
  return resolved;
}

export const facultyCodePattern = /^[A-Za-z0-9_-]{1,32}$/;
export function resolveDefaultFacultyCode({ facultyCode, timetableConfig, env = process.env,
  runtimeConfig } = {}) {
  const rawCfg = runtimeConfig ?? loadRuntimeConfig({ env }).data;
  const provenance = rawCfg?.[FACULTY_PROVENANCE];
  const cfg = normalizeRuntime(rawCfg);
  const userRuntimeCode = provenance ? provenance.userData?.default_faculty_code : cfg.default_faculty_code;
  const templateRuntimeCode = provenance ? provenance.templateData?.default_faculty_code : undefined;
  const isRepoTimetable = timetableConfig?.[CONFIG_TIER] === "repo";
  const userTimetableCode = !isRepoTimetable ? timetableConfig?.default_faculty_code : undefined;
  const repoTimetableCode = isRepoTimetable ? timetableConfig?.default_faculty_code : undefined;
  const code = first(
    facultyCode,
    env.UNIVERSITY_FETCH_DEFAULT_FACULTY_CODE,
    userRuntimeCode,
    userTimetableCode,
    templateRuntimeCode,
    repoTimetableCode
  );
  if (code === undefined) return null;
  if (typeof code !== "string" || !facultyCodePattern.test(code)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid default faculty code.");
  }
  return code;
}

export function resolveBrowserConfig({ transport, port, env = process.env,
  runtimeConfig: cfg = loadRuntimeConfig({ env }).data } = {}) {
  cfg = normalizeRuntime(cfg);
  return {
    transport: browserTransport(transport ?? first(env.UNIVERSITY_FETCH_BROWSER_TRANSPORT) ?? cfg.browser?.transport ?? "cdp"),
    port: browserPort(port ?? first(env.UNIVERSITY_FETCH_BROWSER_PORT) ?? cfg.browser?.port ?? 19222, port !== undefined),
  };
}

export function resolveBrowserProfileDir({ profileDir, env = process.env, runtimeConfig } = {}) {
  if (profileDir !== undefined && profileDir !== null) {
    if (typeof profileDir !== "string" || !profileDir.trim() || CONTROL_CHAR_RE.test(profileDir)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        "Browser profile directory must be a non-empty string."
      );
    }
    return path.resolve(expandHomePath(profileDir.trim(), env));
  }
  const explicitEnv = first(env.UNIVERSITY_FETCH_PROFILE_DIR);
  if (explicitEnv !== undefined) {
    if (typeof explicitEnv !== "string" || CONTROL_CHAR_RE.test(explicitEnv)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        "UNIVERSITY_FETCH_PROFILE_DIR must be a valid string path."
      );
    }
    return path.resolve(expandHomePath(explicitEnv, env));
  }
  const cfg = normalizeRuntime(runtimeConfig ?? loadRuntimeConfig({ env }).data);
  const configured = first(cfg.browser?.profile_dir);
  if (configured !== undefined) {
    return path.resolve(expandHomePath(String(configured), env));
  }
  return path.join(resolveConfigDir(env), "browser-profile");
}
