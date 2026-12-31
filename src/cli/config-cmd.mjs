import path from "node:path";
import {
  CREDENTIAL_BACKENDS,
  PASSWORD_LIKE_KEY_RE,
  assertNoPasswordLikeKeys,
  expandHomePath,
  facultyCodePattern,
  isTemplatePlaceholderValue,
  loadRuntimeConfig,
  normalizeFollowupHintsConfig,
  normalizeRuntime,
  resolveBrowserConfig,
  resolveCommandAuthSourceConfig,
  resolveConfigDir,
  resolveCredentialBackend,
  resolveDefaultFacultyCode,
  resolveOciVaultGlobalConfig,
  resolveOciVaultSourceConfig,
  resolvePythonBin,
  resolveRuntimeConfigPath,
  resolveTopLevelAuthCommand,
  resolveVpnIdleTimeoutConfig,
  resolveVpnMode,
  resolveVpnSocketPath,
  validateRuntime,
} from "../core/runtime-config.mjs";
import {
  REPO_COURSE_MAP_PATH,
  resolveCourseMapOverridePath,
} from "../core/config.mjs";
import { resolveManifestPath } from "../core/ledger.mjs";
import { DEFAULT_VPN_IDLE_TIMEOUT_MS, resolveVpnIdleTimeoutMs } from "../core/vpn.mjs";
import { readTimetableConfigSync, resolveTimetablePath } from "../layers/syllabus.mjs";
import { FACULTY_BY_CODE } from "../layers/syllabus-faculties.mjs";
import { publicResult, redactText, sanitizeDisplayPath } from "../core/redact.mjs";
import { UniversityFetchError } from "../core/schema.mjs";
import {
  DEFAULT_BASE_DIR_SUGGESTION,
  assertConfigDestinationNotReserved,
  assertPersistentBaseDirMatchesLedger,
  assertSafeString,
  getDestinationIdentityKey,
  hasControlChars,
  isRepoConfigPath,
  maskCommandArray,
  normalizeDirectoryForCompare,
  normalizePersistedPath,
  readJsonIfExists,
  resolveAllPaths,
  resolveConfigDestinationPathSet,
  resolvePersistentBaseDir,
  sanitizeAllPathsForDisplay,
  withFileLockSync,
  writeJsonAtomicPrivate,
} from "./common.mjs";

function parsePortValue(raw) {
  if (typeof raw === "boolean" || String(raw).trim() === "") {
    throw new UniversityFetchError("INVALID_ARGUMENT", "browser.port must be an integer between 1 and 65535.");
  }
  const str = assertSafeString(String(raw), "browser.port");
  if (!/^\d+$/.test(str)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "browser.port must be an integer between 1 and 65535.");
  }
  const port = Number(str);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "browser.port must be an integer between 1 and 65535.");
  }
  return port;
}

function parseNonNegativeInt(raw, label) {
  if (typeof raw === "boolean" || String(raw).trim() === "") {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${label} must be a non-negative integer.`);
  }
  const str = assertSafeString(String(raw), label);
  if (!/^\d+$/.test(str)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${label} must be a non-negative integer.`);
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `${label} must be a non-negative integer.`);
  }
  return n;
}

function parseFacultyCode(raw) {
  const code = assertSafeString(String(raw), "default_faculty_code");
  if (!facultyCodePattern.test(code) || !Object.hasOwn(FACULTY_BY_CODE, code)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Invalid default_faculty_code. Must be a known faculty code from syllabus-faculties (e.g. AA, AK, AN, AP)."
    );
  }
  return code;
}

function parseEnum(raw, allowed, label) {
  const value = assertSafeString(String(raw), label).toLowerCase();
  if (!allowed.includes(value)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Invalid value for ${label}. Allowed values: ${allowed.join(", ")}.`
    );
  }
  return value;
}

export const CONFIG_KEY_SPECS = Object.freeze({
  base_dir: {
    path: ["base_dir"],
    parse: (raw) => assertSafeString(raw, "base_dir"),
  },
  cache_dir: {
    path: ["cache_dir"],
    parse: (raw) => assertSafeString(raw, "cache_dir"),
  },
  default_faculty_code: {
    path: ["default_faculty_code"],
    parse: (raw) => parseFacultyCode(raw),
  },
  python_bin: {
    path: ["python_bin"],
    parse: (raw) => assertSafeString(raw, "python_bin"),
  },
  "browser.transport": {
    path: ["browser", "transport"],
    parse: (raw) => parseEnum(raw, ["pipe", "cdp"], "browser.transport"),
  },
  "browser.port": {
    path: ["browser", "port"],
    parse: (raw) => parsePortValue(raw),
  },
  "browser.profile_dir": {
    path: ["browser", "profile_dir"],
    parse: (raw) => assertSafeString(raw, "browser.profile_dir"),
  },
  "vpn.mode": {
    path: ["vpn", "mode"],
    parse: (raw) => parseEnum(raw, ["external", "helper", "disabled"], "vpn.mode"),
  },
  "vpn.socket_path": {
    path: ["vpn", "socket_path"],
    parse: (raw) => assertSafeString(raw, "vpn.socket_path"),
  },
  "vpn.idle_timeout_ms": {
    path: ["vpn", "idle_timeout_ms"],
    parse: (raw) => parseNonNegativeInt(raw, "vpn.idle_timeout_ms"),
  },
  "auth.backend": {
    path: ["auth", "backend"],
    parse: (raw) => parseEnum(raw, CREDENTIAL_BACKENDS, "auth.backend"),
  },
  "auth.oci_vault_id": {
    path: ["auth", "oci_vault_id"],
    parse: (raw) => assertSafeString(raw, "auth.oci_vault_id"),
  },
  "auth.oci_python": {
    path: ["auth", "oci_python"],
    parse: (raw) => assertSafeString(raw, "auth.oci_python"),
  },
  "auth.credentials.webclass.username": {
    path: ["auth", "credentials", "webclass", "username"],
    parse: (raw) => assertSafeString(raw, "auth.credentials.webclass.username"),
  },
  "auth.credentials.moodle.username": {
    path: ["auth", "credentials", "moodle", "username"],
    parse: (raw) => assertSafeString(raw, "auth.credentials.moodle.username"),
  },
  "auth.credentials.webclass.secret_name": {
    path: ["auth", "credentials", "webclass", "secret_name"],
    parse: (raw) => assertSafeString(raw, "auth.credentials.webclass.secret_name"),
  },
  "auth.credentials.moodle.secret_name": {
    path: ["auth", "credentials", "moodle", "secret_name"],
    parse: (raw) => assertSafeString(raw, "auth.credentials.moodle.secret_name"),
  },
  "auth.credentials.webclass.secret_ocid": {
    path: ["auth", "credentials", "webclass", "secret_ocid"],
    parse: (raw) => assertSafeString(raw, "auth.credentials.webclass.secret_ocid"),
  },
  "auth.credentials.moodle.secret_ocid": {
    path: ["auth", "credentials", "moodle", "secret_ocid"],
    parse: (raw) => assertSafeString(raw, "auth.credentials.moodle.secret_ocid"),
  },
  "auth.credentials.webclass.vault_id": {
    path: ["auth", "credentials", "webclass", "vault_id"],
    parse: (raw) => assertSafeString(raw, "auth.credentials.webclass.vault_id"),
  },
  "auth.credentials.moodle.vault_id": {
    path: ["auth", "credentials", "moodle", "vault_id"],
    parse: (raw) => assertSafeString(raw, "auth.credentials.moodle.vault_id"),
  },
});

export const ALLOWED_CONFIG_KEYS = Object.freeze(Object.keys(CONFIG_KEY_SPECS));

function assertAllowedKey(key) {
  if (typeof key !== "string" || !key.trim() || hasControlChars(key)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Provide a valid config key. Allowed keys: ${ALLOWED_CONFIG_KEYS.join(", ")}.`
    );
  }
  const normalized = key.trim();
  if (Object.hasOwn(CONFIG_KEY_SPECS, normalized)) {
    return normalized;
  }
  if (PASSWORD_LIKE_KEY_RE.test(normalized)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Refusing to store sensitive key "${normalized}" in runtime.json. Use "university-fetch auth-set" (keychain/secret_service), the "command" backend, or "oci_vault" instead.`
    );
  }
  throw new UniversityFetchError(
    "INVALID_ARGUMENT",
    `Unknown config key "${normalized}". Allowed keys: ${ALLOWED_CONFIG_KEYS.join(", ")}.`
  );
}

function setNested(obj, keyPath, value) {
  let cursor = obj;
  for (let i = 0; i < keyPath.length - 1; i++) {
    const seg = keyPath[i];
    if (!cursor[seg] || typeof cursor[seg] !== "object" || Array.isArray(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg];
  }
  cursor[keyPath[keyPath.length - 1]] = value;
}

function deleteNested(obj, keyPath) {
  const parents = [];
  let cursor = obj;
  for (let i = 0; i < keyPath.length - 1; i++) {
    const seg = keyPath[i];
    if (!cursor || typeof cursor !== "object" || !Object.hasOwn(cursor, seg)) {
      return false;
    }
    parents.push([cursor, seg]);
    cursor = cursor[seg];
  }
  const leaf = keyPath[keyPath.length - 1];
  if (!cursor || typeof cursor !== "object" || !Object.hasOwn(cursor, leaf)) {
    return false;
  }
  delete cursor[leaf];
  for (let i = parents.length - 1; i >= 0; i--) {
    const [parent, seg] = parents[i];
    if (
      parent[seg] &&
      typeof parent[seg] === "object" &&
      !Array.isArray(parent[seg]) &&
      Object.keys(parent[seg]).length === 0
    ) {
      delete parent[seg];
    } else {
      break;
    }
  }
  return true;
}

function sanitizeConfigShowString(value) {
  if (typeof value !== "string") return value;
  return redactText(sanitizeDisplayPath(value));
}

export function sanitizeConfigShowOutput(value) {
  if (typeof value === "string") return sanitizeConfigShowString(value);
  if (Array.isArray(value)) return value.map(sanitizeConfigShowOutput);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, sanitizeConfigShowOutput(field)])
    );
  }
  return value;
}

function sanitizeScalarString(value) {
  return typeof value === "string" ? sanitizeConfigShowString(value) : undefined;
}

function sanitizeBrowserSection(browserObj) {
  if (!browserObj || typeof browserObj !== "object" || Array.isArray(browserObj)) return undefined;
  const out = {};
  if (typeof browserObj.transport === "string") out.transport = sanitizeConfigShowString(browserObj.transport);
  if (typeof browserObj.port === "number" || typeof browserObj.port === "string") {
    out.port = typeof browserObj.port === "number" ? browserObj.port : sanitizeConfigShowString(browserObj.port);
  }
  if (typeof browserObj.profile_dir === "string") out.profile_dir = sanitizeConfigShowString(browserObj.profile_dir);
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeVpnSection(vpnObj) {
  if (!vpnObj || typeof vpnObj !== "object" || Array.isArray(vpnObj)) return undefined;
  const out = {};
  for (const field of ["mode", "socket_path", "cert_pin_path", "keychain_service"]) {
    if (typeof vpnObj[field] === "string") out[field] = sanitizeConfigShowString(vpnObj[field]);
  }
  if (typeof vpnObj.idle_timeout_ms === "number" || typeof vpnObj.idle_timeout_ms === "string") {
    out.idle_timeout_ms = typeof vpnObj.idle_timeout_ms === "number"
      ? vpnObj.idle_timeout_ms
      : sanitizeConfigShowString(vpnObj.idle_timeout_ms);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeCircuitBreakerSection(cbObj) {
  if (!cbObj || typeof cbObj !== "object" || Array.isArray(cbObj)) return undefined;
  const out = {};
  for (const field of ["threshold", "cooldown_seconds"]) {
    if (typeof cbObj[field] === "number" || typeof cbObj[field] === "string") {
      out[field] = typeof cbObj[field] === "number" ? cbObj[field] : redactText(cbObj[field]);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeAuthSection(authObj) {
  if (!authObj || typeof authObj !== "object" || Array.isArray(authObj)) return {};
  const out = {};
  if (typeof authObj.backend === "string") out.backend = sanitizeConfigShowString(authObj.backend);
  if (typeof authObj.oci_vault_id === "string") out.oci_vault_id = sanitizeConfigShowString(authObj.oci_vault_id);
  if (typeof authObj.oci_python === "string") out.oci_python = sanitizeConfigShowString(authObj.oci_python);
  if (authObj.command !== undefined) {
    const masked = maskCommandArray(authObj.command);
    if (masked !== null) out.command = masked;
  }
  const cb = sanitizeCircuitBreakerSection(authObj.circuit_breaker);
  if (cb) out.circuit_breaker = cb;
  if (authObj.credentials && typeof authObj.credentials === "object" && !Array.isArray(authObj.credentials)) {
    const creds = {};
    for (const src of ["webclass", "moodle"]) {
      const entry = authObj.credentials[src];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const clean = {};
      for (const field of ["username", "secret_name", "secret_ocid", "vault_id"]) {
        if (typeof entry[field] === "string") clean[field] = sanitizeConfigShowString(entry[field]);
      }
      if (entry.command !== undefined) {
        const masked = maskCommandArray(entry.command);
        if (masked !== null) clean.command = masked;
      }
      if (Object.keys(clean).length > 0) creds[src] = clean;
    }
    if (Object.keys(creds).length > 0) out.credentials = creds;
  }
  return out;
}

function sanitizeFollowupHintsSection(raw) {
  if (raw === undefined || raw === null) return undefined;
  let normalized;
  try {
    normalized = normalizeFollowupHintsConfig(raw);
  } catch {
    return undefined;
  }
  if (!normalized) return undefined;
  return sanitizeConfigShowOutput(normalized);
}

function buildSanitizedRuntimeSnapshot(rawCfg) {
  if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) return {};
  const clean = {};
  if (typeof rawCfg.version === "number") clean.version = rawCfg.version;
  for (const field of ["base_dir", "cache_dir", "default_faculty_code", "python_bin"]) {
    const val = sanitizeScalarString(rawCfg[field]);
    if (val !== undefined) clean[field] = val;
  }
  const browser = sanitizeBrowserSection(rawCfg.browser);
  if (browser) clean.browser = browser;
  const vpn = sanitizeVpnSection(rawCfg.vpn);
  if (vpn) clean.vpn = vpn;
  if (rawCfg.auth !== undefined) {
    const auth = sanitizeAuthSection(rawCfg.auth);
    if (Object.keys(auth).length > 0) clean.auth = auth;
  }
  if (rawCfg.followup_hints !== undefined && rawCfg.followup_hints !== null) {
    const followupHints = sanitizeFollowupHintsSection(rawCfg.followup_hints);
    if (followupHints !== undefined) clean.followup_hints = followupHints;
  }
  return clean;
}

function sanitizeLeafValues(value) {
  if (typeof value === "string") return sanitizeConfigShowString(value);
  if (Array.isArray(value)) return value.map(sanitizeLeafValues);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, sanitizeLeafValues(v)])
    );
  }
  return value;
}

function sanitizeShowEnv(env) {
  const showEnv = { ...env };
  for (const key of [
    "UNIVERSITY_FETCH_RUNTIME_CONFIG",
    "UNIVERSITY_FETCH_CONFIG_DIR",
    "UNIVERSITY_FETCH_CACHE_DIR",
    "XDG_CACHE_HOME",
    "UNIVERSITY_FETCH_PROFILE_DIR",
    "UNIVERSITY_FETCH_PYTHON",
    "UNIVERSITY_FETCH_MANIFEST_PATH",
    "UNIVERSITY_FETCH_TIMETABLE_PATH",
    "UNIVERSITY_FETCH_COURSE_SITES_PATH",
    "UNIVERSITY_FETCH_BASE_DIR",
    "UNIVERSITY_FETCH_VPN_SOCKET_PATH",
    "HOPPI_VPN_SOCKET_PATH",
  ]) {
    if (typeof showEnv[key] === "string") {
      showEnv[key] = sanitizeConfigShowString(showEnv[key]);
    }
  }
  return showEnv;
}

function sanitizeRuntimeForShow(rawCfg) {
  if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) return {};
  const out = { ...rawCfg };
  for (const field of ["base_dir", "cache_dir", "python_bin"]) {
    if (typeof out[field] === "string") out[field] = sanitizeConfigShowString(out[field]);
  }
  if (out.browser && typeof out.browser === "object" && !Array.isArray(out.browser)) {
    out.browser = { ...out.browser };
    if (typeof out.browser.profile_dir === "string") {
      out.browser.profile_dir = sanitizeConfigShowString(out.browser.profile_dir);
    }
  }
  if (out.vpn && typeof out.vpn === "object" && !Array.isArray(out.vpn)) {
    out.vpn = { ...out.vpn };
    for (const field of ["socket_path", "cert_pin_path", "keychain_service"]) {
      if (typeof out.vpn[field] === "string") {
        out.vpn[field] = sanitizeConfigShowString(out.vpn[field]);
      }
    }
  }
  return out;
}

function hasPlaceholderCredentialOverride(src, effectiveRaw, env) {
  const upperSrc = src.toUpperCase();
  const prefixes = src === "webclass" ? [upperSrc, "SSO"] : [upperSrc];
  for (const prefix of prefixes) {
    for (const suffix of ["USERNAME", "SECRET_OCID", "SECRET_NAME", "VAULT_ID"]) {
      const raw = env[`UNIVERSITY_FETCH_${prefix}_${suffix}`];
      if (typeof raw === "string" && isTemplatePlaceholderValue(raw)) return true;
    }
  }
  const fileCred = effectiveRaw?.auth?.credentials?.[src];
  if (fileCred && typeof fileCred === "object" && !Array.isArray(fileCred)) {
    for (const field of ["username", "secret_ocid", "secret_name", "vault_id"]) {
      if (typeof fileCred[field] === "string" && isTemplatePlaceholderValue(fileCred[field])) {
        return true;
      }
    }
  }
  return false;
}

function buildEffectiveAuthForShow({ env, effectiveRaw, backend, warnings }) {
  const baseAuth = sanitizeAuthSection(effectiveRaw.auth);
  const credentials = {};
  const addWarning = (code, message) => {
    warnings.push({
      code,
      message: sanitizeConfigShowString(String(message)),
    });
  };
  for (const src of ["webclass", "moodle"]) {
    let ociCfg = null;
    let commandCfg = null;
    let ociFailed = false;
    let commandFailed = false;
    try {
      ociCfg = resolveOciVaultSourceConfig(src, { env, runtimeConfig: effectiveRaw });
    } catch (err) {
      ociFailed = true;
      addWarning(
        "AUTH_OCI_VAULT_INVALID",
        `Failed to resolve oci_vault credential settings for ${src} (check UNIVERSITY_FETCH_${src.toUpperCase()}_* / UNIVERSITY_FETCH_OCI_VAULT_ID / UNIVERSITY_FETCH_OCI_PYTHON): ${err?.message || err?.code || "invalid configuration"}`
      );
    }
    try {
      commandCfg = resolveCommandAuthSourceConfig(src, { env, runtimeConfig: effectiveRaw });
    } catch (err) {
      commandFailed = true;
      addWarning(
        "AUTH_COMMAND_INVALID",
        `Failed to resolve command credential settings for ${src} (check UNIVERSITY_FETCH_${src.toUpperCase()}_COMMAND / UNIVERSITY_FETCH_AUTH_COMMAND / auth.command): ${err?.message || err?.code || "invalid configuration"}`
      );
    }
    const clean = {};
    const username = ociCfg?.username ?? commandCfg?.username ?? null;
    if (typeof username === "string") clean.username = sanitizeConfigShowString(username);
    if (typeof ociCfg?.vaultId === "string") clean.vault_id = sanitizeConfigShowString(ociCfg.vaultId);
    if (typeof ociCfg?.secretName === "string") clean.secret_name = sanitizeConfigShowString(ociCfg.secretName);
    if (typeof ociCfg?.secretOcid === "string") clean.secret_ocid = sanitizeConfigShowString(ociCfg.secretOcid);
    if (Array.isArray(commandCfg?.command)) {
      const masked = maskCommandArray(commandCfg.command);
      if (masked !== null) clean.command = masked;
    }
    const placeholderOverride = Boolean(
      ociCfg?.placeholder ||
      commandCfg?.placeholder ||
      hasPlaceholderCredentialOverride(src, effectiveRaw, env)
    );
    if (Object.keys(clean).length > 0) {
      credentials[src] = clean;
    } else if (!placeholderOverride && baseAuth.credentials?.[src]) {
      const fallback = { ...baseAuth.credentials[src] };
      if (commandFailed) delete fallback.command;
      if (ociFailed) {
        delete fallback.vault_id;
        delete fallback.secret_name;
        delete fallback.secret_ocid;
      }
      if (Object.keys(fallback).length > 0) credentials[src] = fallback;
    }
  }
  const auth = { ...baseAuth };
  if (typeof backend === "string") auth.backend = backend;
  else delete auth.backend;
  delete auth.oci_vault_id;
  delete auth.oci_python;
  delete auth.command;
  try {
    const { ociVaultId, ociPython } = resolveOciVaultGlobalConfig({ env, runtimeConfig: effectiveRaw });
    if (ociVaultId != null) auth.oci_vault_id = sanitizeConfigShowString(String(ociVaultId));
    if (ociPython != null) auth.oci_python = sanitizeConfigShowString(String(ociPython));
  } catch (err) {
    addWarning(
      "AUTH_OCI_METADATA_INVALID",
      `Failed to resolve OCI Vault metadata (check UNIVERSITY_FETCH_OCI_VAULT_ID / OCI_VAULT_ID / UNIVERSITY_FETCH_OCI_PYTHON / auth.oci_python): ${err?.message || err?.code || "invalid configuration"}`
    );
  }
  try {
    const command = resolveTopLevelAuthCommand({ env, runtimeConfig: effectiveRaw });
    if (Array.isArray(command)) {
      const expanded = [expandHomePath(command[0], env), ...command.slice(1)];
      const masked = maskCommandArray(expanded);
      if (masked !== null) auth.command = masked;
    }
  } catch (err) {
    addWarning(
      "AUTH_COMMAND_INVALID",
      `Failed to resolve auth.command (check UNIVERSITY_FETCH_AUTH_COMMAND / auth.command): ${err?.message || err?.code || "invalid configuration"}`
    );
  }
  if (Object.keys(credentials).length > 0) {
    auth.credentials = credentials;
  } else {
    delete auth.credentials;
  }
  return sanitizeLeafValues(auth);
}

function mergeCredentialFieldsDeep(baseCred, overrideCred) {
  const baseObj = baseCred && typeof baseCred === "object" && !Array.isArray(baseCred) ? { ...baseCred } : {};
  if (!overrideCred || typeof overrideCred !== "object" || Array.isArray(overrideCred)) {
    return baseObj;
  }
  const hasOverrideRef =
    (typeof overrideCred.secret_name === "string" && overrideCred.secret_name.trim()) ||
    (typeof overrideCred.secret_ocid === "string" && overrideCred.secret_ocid.trim());
  if (hasOverrideRef) {
    delete baseObj.secret_name;
    delete baseObj.secret_ocid;
  }
  const merged = { ...baseObj };
  for (const [k, v] of Object.entries(overrideCred)) {
    if (v !== undefined && v !== null && (typeof v !== "string" || v.trim())) {
      merged[k] = v;
    }
  }
  return merged;
}

function migrateLegacyRuntimeDeep(raw) {
  try {
    const normalized = normalizeRuntime(raw);
    const cloned = JSON.parse(JSON.stringify(normalized));
    if (cloned.version === undefined) cloned.version = 2;
    return cloned;
  } catch {
    // Fall back to deep structural legacy migration so targeted repairs on an
    // otherwise invalid runtime.json still preserve nested legacy OCI credentials.
  }

  const {
    credential_backend,
    oci_python,
    oci_vault_id,
    credentials,
    auth_circuit_breaker,
    vpn_mode,
    vpn_socket_path,
    vpn_idle_timeout_ms,
    ...rest
  } = JSON.parse(JSON.stringify(raw));

  const next = rest;
  if ([credential_backend, oci_python, oci_vault_id, credentials, auth_circuit_breaker].some((v) => v !== undefined)) {
    const currentAuth =
      next.auth && typeof next.auth === "object" && !Array.isArray(next.auth)
        ? next.auth
        : {};
    const legacyAuth = {};
    if (credential_backend !== undefined) legacyAuth.backend = credential_backend;
    if (oci_python !== undefined) legacyAuth.oci_python = oci_python;
    if (oci_vault_id !== undefined) legacyAuth.oci_vault_id = oci_vault_id;
    if (credentials !== undefined) legacyAuth.credentials = credentials;
    if (auth_circuit_breaker !== undefined) legacyAuth.circuit_breaker = auth_circuit_breaker;

    const mergedAuth = { ...legacyAuth, ...currentAuth };
    const legacyCreds =
      legacyAuth.credentials && typeof legacyAuth.credentials === "object" && !Array.isArray(legacyAuth.credentials)
        ? legacyAuth.credentials
        : null;
    const currentCreds =
      currentAuth.credentials && typeof currentAuth.credentials === "object" && !Array.isArray(currentAuth.credentials)
        ? currentAuth.credentials
        : null;
    if (legacyCreds || currentCreds) {
      const mergedCreds = { ...(legacyCreds || {}), ...(currentCreds || {}) };
      for (const src of ["webclass", "moodle"]) {
        if (legacyCreds?.[src] || currentCreds?.[src]) {
          mergedCreds[src] = mergeCredentialFieldsDeep(legacyCreds?.[src], currentCreds?.[src]);
        }
      }
      mergedAuth.credentials = mergedCreds;
    }

    const legacyCb =
      legacyAuth.circuit_breaker && typeof legacyAuth.circuit_breaker === "object" && !Array.isArray(legacyAuth.circuit_breaker)
        ? legacyAuth.circuit_breaker
        : null;
    const currentCb =
      currentAuth.circuit_breaker && typeof currentAuth.circuit_breaker === "object" && !Array.isArray(currentAuth.circuit_breaker)
        ? currentAuth.circuit_breaker
        : null;
    if (legacyCb || currentCb) {
      mergedAuth.circuit_breaker = { ...(legacyCb || {}), ...(currentCb || {}) };
    }

    next.auth = mergedAuth;
  }
  if ([vpn_mode, vpn_socket_path, vpn_idle_timeout_ms].some((v) => v !== undefined)) {
    const legacyVpn = {};
    if (vpn_mode !== undefined) legacyVpn.mode = vpn_mode;
    if (vpn_socket_path !== undefined) legacyVpn.socket_path = vpn_socket_path;
    if (vpn_idle_timeout_ms !== undefined) legacyVpn.idle_timeout_ms = vpn_idle_timeout_ms;
    next.vpn = { ...legacyVpn, ...(next.vpn && typeof next.vpn === "object" && !Array.isArray(next.vpn) ? next.vpn : {}) };
  }
  if (next.version === undefined) next.version = 2;
  return next;
}

export function resolveEffectiveBaseDirInfo({ env = process.env, runtimeConfig = {}, paths, courseMapPath } = {}) {
  const resolvedPaths = paths || resolveAllPaths({ env, runtimeConfig, courseMapPath });
  const overridePath = resolveCourseMapOverridePath({ courseMapPath, env });
  if (overridePath) {
    const source =
      typeof courseMapPath === "string" && courseMapPath.trim()
        ? "explicit_course_map"
        : "env_course_map";
    const overrideMap = readJsonIfExists(overridePath);
    if (
      overrideMap.exists &&
      overrideMap.valid &&
      typeof overrideMap.data.base_dir === "string" &&
      overrideMap.data.base_dir.trim()
    ) {
      return {
        base_dir: sanitizeConfigShowString(overrideMap.data.base_dir.trim()),
        source,
        course_map_path: overridePath,
      };
    }
    return { base_dir: null, source, course_map_path: overridePath };
  }
  const envBase = env.UNIVERSITY_FETCH_BASE_DIR;
  if (typeof envBase === "string" && envBase.trim()) {
    return { base_dir: sanitizeConfigShowString(envBase.trim()), source: "env" };
  }
  const userMap = readJsonIfExists(resolvedPaths.course_map.user);
  if (userMap.exists && userMap.valid && typeof userMap.data.base_dir === "string" && userMap.data.base_dir.trim()) {
    return {
      base_dir: sanitizeConfigShowString(userMap.data.base_dir.trim()),
      source: "user_course_map",
      course_map_path: resolvedPaths.course_map.user,
    };
  }
  if (typeof runtimeConfig?.base_dir === "string" && runtimeConfig.base_dir.trim()) {
    return { base_dir: sanitizeConfigShowString(runtimeConfig.base_dir.trim()), source: "runtime_config" };
  }
  const repoMap = readJsonIfExists(REPO_COURSE_MAP_PATH);
  if (repoMap.exists && repoMap.valid && typeof repoMap.data.base_dir === "string" && repoMap.data.base_dir.trim()) {
    return {
      base_dir: sanitizeConfigShowString(repoMap.data.base_dir.trim()),
      source: "repo_course_map",
      course_map_path: REPO_COURSE_MAP_PATH,
    };
  }
  return { base_dir: null, source: "none" };
}

export function runConfigPath({ env = process.env, runtimeConfig } = {}) {
  let cfg = runtimeConfig;
  if (!cfg) {
    try {
      cfg = loadRuntimeConfig({ env }).data;
    } catch {
      cfg = {};
    }
  }
  const paths = resolveAllPaths({ env, runtimeConfig: cfg });
  return { ok: true, paths: sanitizeAllPathsForDisplay(paths) };
}

export function runConfigShow({ env = process.env, platform = process.platform } = {}) {
  const userPath = resolveRuntimeConfigPath(env);
  const loaded = loadRuntimeConfig({ env });
  const effectiveRaw = loaded.data || {};
  const userRead = readJsonIfExists(userPath);
  const userOverrides = userRead.exists && userRead.valid
    ? sanitizeLeafValues(buildSanitizedRuntimeSnapshot(migrateLegacyRuntimeDeep(userRead.data)))
    : {};
  const warnings = [];

  const paths = resolveAllPaths({ env, runtimeConfig: effectiveRaw });
  const browserCfg = resolveBrowserConfig({ env, runtimeConfig: effectiveRaw });
  let backend = null;
  try {
    backend = resolveCredentialBackend({ platform, env, runtimeConfig: effectiveRaw });
  } catch (err) {
    warnings.push({
      code: "AUTH_BACKEND_INVALID",
      message: sanitizeConfigShowString(
        `Failed to resolve auth.backend: ${err?.message || err?.code || "invalid configuration"}`
      ),
    });
  }
  const vpnMode = resolveVpnMode({ platform, env, runtimeConfig: effectiveRaw });
  const vpnSocket = resolveVpnSocketPath({ platform, env, runtimeConfig: effectiveRaw });
  const vpnIdle = resolveVpnIdleTimeoutConfig({ env, runtimeConfig: effectiveRaw });
  const effectiveVpnIdle = resolveVpnIdleTimeoutMs(vpnIdle ?? DEFAULT_VPN_IDLE_TIMEOUT_MS);
  const pythonBin = resolvePythonBin({ env, runtimeConfig: effectiveRaw });
  const baseDirInfo = resolveEffectiveBaseDirInfo({ env, runtimeConfig: effectiveRaw, paths });
  let timetableConfig;
  let timetableLoadError = null;
  let timetableSelectedPath = null;
  try {
    timetableSelectedPath = resolveTimetablePath({ env });
    timetableConfig = readTimetableConfigSync({ env });
  } catch (err) {
    timetableLoadError = err;
    timetableConfig = undefined;
  }
  if (timetableLoadError) {
    const sanitizedTimetablePath = timetableSelectedPath
      ? sanitizeConfigShowString(timetableSelectedPath)
      : null;
    warnings.push({
      code: timetableLoadError.code || "TIMETABLE_INVALID",
      message: sanitizeConfigShowString(
        `Failed to load timetable configuration${sanitizedTimetablePath ? ` at ${sanitizedTimetablePath}` : ""} (${timetableLoadError.code || "TIMETABLE_INVALID"}). Fix or remove the invalid timetable file, or update/unset UNIVERSITY_FETCH_TIMETABLE_PATH.`
      ),
    });
  }
  let facultyCode = null;
  try {
    facultyCode = resolveDefaultFacultyCode({ env, runtimeConfig: effectiveRaw, timetableConfig });
  } catch {
    facultyCode = null;
  }

  const effectiveFollowupHints = sanitizeFollowupHintsSection(effectiveRaw.followup_hints);
  const effective = {
    ...publicResult({
      base_dir: baseDirInfo.base_dir,
      base_dir_source: baseDirInfo.source,
      cache_dir: paths.cache_dir,
      default_faculty_code: facultyCode,
      python_bin: pythonBin,
      browser: {
        transport: browserCfg.transport,
        port: browserCfg.port,
        profile_dir: paths.browser_profile,
      },
      vpn: {
        mode: vpnMode,
        socket_path: vpnSocket,
        idle_timeout_ms: effectiveVpnIdle,
      },
    }),
    auth: buildEffectiveAuthForShow({ env, effectiveRaw, backend, warnings }),
    ...(effectiveFollowupHints !== undefined ? { followup_hints: effectiveFollowupHints } : {}),
  };

  const defaults = {
    base_dir: DEFAULT_BASE_DIR_SUGGESTION,
    browser_transport: "cdp",
    browser_port: 19222,
    credential_backend: platform === "darwin" ? "keychain" : "none",
    vpn_mode: "external",
    python_bin: "python3",
  };

  return sanitizeConfigShowOutput({
    ok: true,
    warnings,
    paths: sanitizeAllPathsForDisplay(paths),
    effective,
    user_overrides: userOverrides,
    defaults: publicResult(defaults),
  });
}

export function loadEditableUserRuntime(userPath, { strict = false } = {}) {
  const existing = readJsonIfExists(userPath);
  if (existing.exists && !existing.valid) {
    throw new UniversityFetchError(
      "RUNTIME_CONFIG_INVALID",
      `Existing runtime configuration at ${userPath} is invalid or unreadable.`
    );
  }
  if (!existing.exists) return { version: 2 };
  if (strict) {
    const base = normalizeRuntime(existing.data);
    const next = JSON.parse(JSON.stringify(base));
    if (next.version === undefined) next.version = 2;
    return next;
  }
  return migrateLegacyRuntimeDeep(existing.data);
}

function samePersistentBaseDirValue(a, b, env) {
  if (a === b) return true;
  if (!a || !b) return false;
  try {
    return normalizeDirectoryForCompare(a, env) === normalizeDirectoryForCompare(b, env);
  } catch {
    return false;
  }
}

function assertBaseDirConfigTransition(previousRuntime, nextRuntime, { env }) {
  const nextBaseDir = resolvePersistentBaseDir({ env, runtimeConfig: nextRuntime });
  if (!nextBaseDir) return;
  const previousBaseDir = resolvePersistentBaseDir({ env, runtimeConfig: previousRuntime });
  if (samePersistentBaseDirValue(previousBaseDir, nextBaseDir, env)) return;
  assertPersistentBaseDirMatchesLedger(nextBaseDir, { env });
}

function assertRuntimeWriteDestinationSafe(userPath, env) {
  if (isRepoConfigPath(userPath)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to modify repository config/ files. Set UNIVERSITY_FETCH_RUNTIME_CONFIG to a user path."
    );
  }
  assertConfigDestinationNotReserved(userPath, "runtime configuration", { env });
  const destinationPaths = resolveConfigDestinationPathSet({ env });
  const runtimeIdentity = getDestinationIdentityKey(userPath);
  const courseMapIdentities = new Set(
    destinationPaths.course_map_paths.map((candidate) => getDestinationIdentityKey(candidate))
  );
  const manifestIdentity = getDestinationIdentityKey(destinationPaths.manifest_path);
  if (courseMapIdentities.has(runtimeIdentity) || runtimeIdentity === manifestIdentity) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Refusing to write runtime configuration to the same destination path as course-folders.json or manifest.json."
    );
  }
}

const PERSISTED_PATH_KEYS = new Set([
  "base_dir",
  "cache_dir",
  "browser.profile_dir",
  "vpn.socket_path",
]);

const REPO_GUARDED_DESTINATION_KEYS = new Set([
  "base_dir",
  "cache_dir",
  "browser.profile_dir",
]);

export function runConfigSet({ key, value, env = process.env } = {}) {
  const normalizedKey = assertAllowedKey(key);
  if (value === undefined || value === true || value === false) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Provide a value for config key "${normalizedKey}".`
    );
  }
  const spec = CONFIG_KEY_SPECS[normalizedKey];
  let parsedValue = spec.parse(String(value));
  if (PERSISTED_PATH_KEYS.has(normalizedKey)) {
    parsedValue = normalizePersistedPath(parsedValue);
  }
  if (REPO_GUARDED_DESTINATION_KEYS.has(normalizedKey)) {
    const resolvedDest = path.resolve(expandHomePath(parsedValue, env));
    if (isRepoConfigPath(resolvedDest)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Refusing to set ${normalizedKey} inside repository config/.`
      );
    }
  }

  const userPath = path.resolve(resolveRuntimeConfigPath(env));
  assertRuntimeWriteDestinationSafe(userPath, env);

  withFileLockSync(userPath, () => {
    const next = loadEditableUserRuntime(userPath, { strict: false });
    const previousRuntime = JSON.parse(JSON.stringify(next));
    setNested(next, spec.path, parsedValue);
    if (
      spec.path[0] === "auth" &&
      spec.path[1] === "credentials" &&
      spec.path.length === 4
    ) {
      const src = spec.path[2];
      const field = spec.path[3];
      if (field === "secret_name") {
        delete next.auth?.credentials?.[src]?.secret_ocid;
      } else if (field === "secret_ocid") {
        delete next.auth?.credentials?.[src]?.secret_name;
      }
    }
    assertNoPasswordLikeKeys(next);
    validateRuntime(next);
    if (normalizedKey === "base_dir") {
      assertBaseDirConfigTransition(previousRuntime, next, { env });
    }
    writeJsonAtomicPrivate(userPath, next, { env });
  });

  return {
    ok: true,
    action: "set",
    key: normalizedKey,
    value: typeof parsedValue === "string" ? redactText(parsedValue) : parsedValue,
    path: sanitizeConfigShowString(userPath),
  };
}

export function runConfigUnset({ key, env = process.env } = {}) {
  const normalizedKey = assertAllowedKey(key);
  const spec = CONFIG_KEY_SPECS[normalizedKey];
  const userPath = path.resolve(resolveRuntimeConfigPath(env));
  assertRuntimeWriteDestinationSafe(userPath, env);

  const changed = withFileLockSync(userPath, () => {
    const existing = readJsonIfExists(userPath);
    if (!existing.exists) {
      return false;
    }
    if (!existing.valid) {
      throw new UniversityFetchError(
        "RUNTIME_CONFIG_INVALID",
        `Existing runtime configuration at ${userPath} is invalid or unreadable.`
      );
    }
    const next = migrateLegacyRuntimeDeep(existing.data);
    const previousRuntime = JSON.parse(JSON.stringify(next));
    const didChange = deleteNested(next, spec.path);
    if (didChange) {
      assertNoPasswordLikeKeys(next);
      validateRuntime(next);
      if (normalizedKey === "base_dir") {
        assertBaseDirConfigTransition(previousRuntime, next, { env });
      }
      writeJsonAtomicPrivate(userPath, next, { env });
    } else {
      assertNoPasswordLikeKeys(next);
      validateRuntime(next);
    }
    return didChange;
  });

  return {
    ok: true,
    action: "unset",
    key: normalizedKey,
    changed,
    path: sanitizeConfigShowString(userPath),
  };
}
