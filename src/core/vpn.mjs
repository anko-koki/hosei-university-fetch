import { AsyncLocalStorage } from "node:async_hooks";
import { recordConnection } from "./audit.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { UniversityFetchError, VpnUnavailableError } from "./schema.mjs";
import { assertNoChildProcessDebug } from "./keychain.mjs";
import {
  DEFAULT_VPN_KEYCHAIN_SERVICE,
  LEGACY_VPN_KEYCHAIN_SERVICE,
  hasExplicitVpnCertPinPath,
  hasExplicitVpnKeychainService,
  resolveConfigDir,
  resolveLegacyVpnCertPinPath,
  resolvePrimaryVpnCertPinPath,
  resolveVpnSocketPath,
  resolveVpnMode,
  resolveVpnIdleTimeoutConfig,
  resolveVpnKeychainService,
  resolveVpnCertPinPath,
} from "./runtime-config.mjs";

export { DEFAULT_VPN_KEYCHAIN_SERVICE, LEGACY_VPN_KEYCHAIN_SERVICE };

export const MOODLE_HOST = "cms.cis.k.hosei.ac.jp";
export const MOODLE_PORT = 443;
export const VPN_GATEWAY = "sslvpn.hosei.ac.jp";
export const VPN_PORT = 443;
export const VPN_OWNER = "university-fetch";
export const DEFAULT_VPN_SOCKET_PATH = resolveVpnSocketPath({ runtimeConfig: {} });
export const VPN_KEYCHAIN_SERVICE = DEFAULT_VPN_KEYCHAIN_SERVICE;
export const DEFAULT_VPN_IDLE_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes
export const GATEWAY_VPN_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes (gateway idle disconnect)
export const MAX_VPN_IDLE_TIMEOUT_MS = 4 * 60 * 1000 + 30 * 1000; // 4m30s (strictly < 5m gateway disconnect)
export const VPN_IDLE_TIMEOUT_ENV = "UNIVERSITY_FETCH_VPN_IDLE_TIMEOUT_MS";
export const DEFAULT_CERT_PIN_PATH = path.join(resolveConfigDir(), "vpn-config.json");

/**
 * Resolve the idle timeout (ms) for retained university-fetch VPN sessions.
 *
 * - Default: 3 minutes (DEFAULT_VPN_IDLE_TIMEOUT_MS = 180000ms).
 * - Configurable via UNIVERSITY_FETCH_VPN_IDLE_TIMEOUT_MS or the `idleTimeoutMs` option.
 * - Clamped to <= 4m30s (MAX_VPN_IDLE_TIMEOUT_MS = 270000ms) so it always stays
 *   shorter than the university VPN gateway's 5-minute idle disconnect.
 * - Values <= 0 disable retention (immediate disconnect after each operation).
 */
export function resolveVpnIdleTimeoutMs(value = resolveVpnIdleTimeoutConfig()) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_VPN_IDLE_TIMEOUT_MS;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_VPN_IDLE_TIMEOUT_MS;
  }
  if (parsed <= 0) {
    return 0;
  }
  if (parsed > MAX_VPN_IDLE_TIMEOUT_MS) {
    return MAX_VPN_IDLE_TIMEOUT_MS;
  }
  return Math.floor(parsed);
}

export const CAMPUS_HINT =
  "学内ネットワークからは大学VPNを利用できない仕様のため、学内接続中かどうかも確認してください。";

const SECURITY_BIN = "/usr/bin/security";

const SECURITY_ENV_KEYS = Object.freeze([
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
]);

const ALLOWED_HELPER_ERROR_MESSAGES = Object.freeze({
  CIRCUIT_OPEN:
    "VPN認証失敗が連続したためサーキットブレーカーが作動中です。しばらく待ってから再試行してください。",
  CREDENTIAL_NOT_CONFIGURED:
    "VPNヘルパーの資格情報（OCI Vault シークレット）が未設定です。",
  CREDENTIAL_FETCH_FAILED:
    "VPNヘルパーでの資格情報取得に失敗しました。",
  CREDENTIAL_INVALID:
    "VPNヘルパーの資格情報形式が不正です。",
  BINARY_MISSING:
    "ヘルパー環境で openfortivpn が見つかりませんでした。前提環境を確認してください。",
  INVALID_REQUEST:
    "VPNヘルパーが接続リクエストを拒否しました。",
  SESSION_ACTIVE:
    "別のVPNセッションがすでに稼働中です。",
  HELPER_UNAVAILABLE:
    "共有VPNヘルパーを利用できません。VPNヘルパーの導入・更新は https://github.com/anko-koki/hoppi-vpn-helper を参照してください。",
});

const SAFE_HELPER_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

function buildSecurityEnv(env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const filtered = {};
  for (const key of SECURITY_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === "string") {
      filtered[key] = value;
    }
  }
  return filtered;
}

export function sanitizeLogLine(line, secrets = []) {
  let clean = String(line || "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  for (const secret of secrets) {
    if (secret && secret.length >= 3) {
      clean = clean.split(secret).join("[REDACTED]");
    }
  }
  return clean.replace(/(password\s*=\s*)(\S+)/gi, "$1[REDACTED]");
}

export function classifyLogLine(line) {
  if (/Tunnel is up and running/i.test(line)) return "tunnel-up";
  if (/User canceled|cancelled|\(-128\)/i.test(line)) return "elevation-cancelled";
  if (/Could not authenticate|Login failed|Invalid username|permission denied/i.test(line)) {
    return "auth-failed";
  }
  if (/Gateway certificate validation failed|trusted-cert/i.test(line)) return "cert-mismatch";
  if (
    /Could not connect|Connection refused|Network is unreachable|No route to host|Timed out|Could not resolve/i.test(
      line
    )
  ) {
    return "network-error";
  }
  if (/ERROR:/i.test(line)) return "error";
  return "info";
}

export function isLikelyNetworkError(err) {
  if (!err) return false;
  if (err instanceof UniversityFetchError) return false;
  const code = String(err.code || "");
  if (
    /^(ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|ERR_SOCKET_TIMEOUT)$/i.test(
      code
    )
  ) {
    return true;
  }
  const msg = String(err.message || "");
  return /ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_TUNNEL_CONNECTION_FAILED|ERR_ADDRESS_UNREACHABLE|Timeout \d+ms exceeded|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH/i.test(
    msg
  );
}

/**
 * Fast, read-only TLS reachability probe to CIS Moodle.
 */
export async function probeMoodleHost(options) {
  return Boolean(await probeMoodleConnection(options));
}

function probeMoodleConnection({
  host = MOODLE_HOST,
  port = MOODLE_PORT,
  timeoutMs = 2500,
} = {}) {
  return new Promise((resolve) => {
    let done = false;
    let timer;
    recordConnection("moodle_tls");
    const socket = tls.connect({
      host,
      port,
      servername: host,
      rejectUnauthorized: true,
    });
    const finish = (address = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(address);
    };
    timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    socket.setTimeout(timeoutMs, () => finish());
    socket.once("secureConnect", () => finish(socket.remoteAddress));
    socket.once("error", () => finish());
  });
}

const ALLOWED_SESSION_OWNERS = new Set(["university-fetch", "hoppii-desk", "unknown"]);

function sanitizeSessionOwner(owner) {
  if (typeof owner !== "string") return null;
  const trimmed = owner.trim();
  if (!trimmed) return null;
  return ALLOWED_SESSION_OWNERS.has(trimmed) ? trimmed : "other_client";
}

const ROUTE_ENV_KEYS = Object.freeze(["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE"]);

function buildRouteEnv(env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const filtered = {};
  for (const key of ROUTE_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === "string") {
      filtered[key] = value;
    }
  }
  return filtered;
}

const execRoute = promisify(execFile);

async function runRouteCommand(command, args, env = process.env) {
  assertNoChildProcessDebug(env);
  const { stdout } = await execRoute(command, args, {
    encoding: "utf8",
    timeout: 1500,
    env: buildRouteEnv(env),
  });
  return stdout;
}

async function isDirectMoodleRoute(address, platform, run, env = process.env) {
  const family = net.isIP(address);
  if (!family) return false;
  try {
    if (platform === "linux") {
      const [route] = JSON.parse(await run("/usr/sbin/ip", ["-j", `-${family}`, "route", "get", address], env));
      if (!route?.dev || route.type === "local") return false;
      const [link] = JSON.parse(await run("/usr/sbin/ip", ["-j", "-d", "link", "show", "dev", route.dev], env));
      // A managed VPN route uses a PPP link. Only accept Ethernet-like access
      // interfaces, including the usual bridged or VLAN campus connections.
      const kind = link?.linkinfo?.info_kind;
      return link?.ifname === route.dev && link?.link_type === "ether" &&
        (!kind || ["bridge", "bond", "vlan", "veth"].includes(kind));
    }
    if (platform === "darwin") {
      const route = await run("/sbin/route", ["-n", "get", family === 4 ? "-inet" : "-inet6", address], env);
      // macOS uses en* for its wired and Wi-Fi network interfaces.
      return /^\s*interface:\s+en\d+\s*$/m.test(route);
    }
  } catch (err) {
    if (err?.code === "INSECURE_DEBUG_ENV") throw err;
    // Missing or unreadable routing information cannot establish a direct path.
  }
  return false;
}

/**
 * Fetch the live SHA-256 certificate fingerprint from the university VPN gateway.
 */
export function fetchGatewayCertFingerprint({
  host = VPN_GATEWAY,
  port = VPN_PORT,
  timeoutMs = 5000,
} = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer;
    recordConnection("vpn_gateway_tls");
    const socket = tls.connect({
      host,
      port,
      servername: host,
      rejectUnauthorized: true,
    });
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    timer = setTimeout(
      () =>
        finish(
          new Error(`VPNゲートウェイ（${host}:${port}）への接続がタイムアウトしました。${CAMPUS_HINT}`)
        ),
      timeoutMs
    );
    timer.unref?.();
    socket.setTimeout(timeoutMs, () =>
      finish(
        new Error(`VPNゲートウェイ（${host}:${port}）への接続がタイムアウトしました。${CAMPUS_HINT}`)
      )
    );
    socket.once("secureConnect", () => {
      try {
        const cert = socket.getPeerCertificate(false);
        if (!cert || !cert.raw) {
          finish(new Error("VPNゲートウェイの証明書を取得できませんでした。"));
          return;
        }
        const sha256 = crypto.createHash("sha256").update(cert.raw).digest("hex");
        finish(null, sha256);
      } catch (err) {
        finish(err);
      }
    });
    socket.once("error", (err) => {
      finish(
        new Error(
          `VPNゲートウェイ（${host}:${port}）に接続できません（${err.code || err.message}）。${CAMPUS_HINT}`
        )
      );
    });
  });
}

/**
 * Read pinned trustedCert (public SHA-256 fingerprint only) state from a config file.
 * Strictly read-only; never writes to Hoppii Desk or user config files.
 */
function readPinnedCertState(configPath) {
  if (!configPath) return { status: "missing", cert: null };
  let raw;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing", cert: null };
    return { status: "invalid", cert: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "invalid", cert: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", cert: null };
  }
  if (!Object.hasOwn(parsed, "trustedCert") || parsed.trustedCert === undefined) {
    return { status: "absent", cert: null };
  }
  if (typeof parsed.trustedCert !== "string") {
    return { status: "invalid", cert: null };
  }
  const cert = parsed.trustedCert.trim();
  if (!/^[0-9a-f]{64}$/i.test(cert)) {
    return { status: "invalid", cert: null };
  }
  return { status: "valid", cert: cert.toLowerCase() };
}

/**
 * Read pinned trustedCert (public SHA-256 fingerprint only) from Hoppii Desk config if present.
 * Strictly read-only; never writes to Hoppii Desk files.
 */
export function readPinnedCert(configPath = resolveVpnCertPinPath()) {
  const state = readPinnedCertState(configPath);
  return state.status === "valid" ? state.cert : null;
}

function makeCertPinInvalidError() {
  return new VpnUnavailableError(
    "VPNゲートウェイ証明書のピン設定が不正または読み取れません。証明書ピン設定を確認してください。",
    { reason: "cert_pin_invalid" }
  );
}

/**
 * Resolve and verify the gateway trusted-cert SHA-256 fingerprint.
 */
export async function resolveTrustedCert({
  configPath,
  platform = process.platform,
  env = process.env,
  runtimeConfig,
  fetchCert = () => fetchGatewayCertFingerprint(),
} = {}) {
  const explicitConfigured =
    configPath !== undefined || hasExplicitVpnCertPinPath({ env, runtimeConfig });
  let pinned = null;
  if (explicitConfigured) {
    const resolvedPath =
      configPath !== undefined
        ? configPath
        : resolveVpnCertPinPath({ platform, env, runtimeConfig });
    const state = readPinnedCertState(resolvedPath);
    if (state.status === "invalid") {
      throw makeCertPinInvalidError();
    }
    pinned = state.cert;
  } else {
    const primaryState = readPinnedCertState(resolvePrimaryVpnCertPinPath({ env }));
    if (primaryState.status === "invalid") {
      throw makeCertPinInvalidError();
    }
    if (primaryState.status === "valid") {
      pinned = primaryState.cert;
    } else if (platform === "darwin") {
      const legacyState = readPinnedCertState(resolveLegacyVpnCertPinPath({ env }));
      if (legacyState.status === "invalid") {
        throw makeCertPinInvalidError();
      }
      if (legacyState.status === "valid") {
        pinned = legacyState.cert;
      }
    }
  }

  let live = null;
  try {
    const raw = await fetchCert();
    if (typeof raw === "string" && /^[0-9a-f]{64}$/i.test(raw.trim())) {
      live = raw.trim().toLowerCase();
    }
  } catch {
    // Use fixed sanitized message below; never forward raw errors or local paths.
  }

  if (pinned && live) {
    if (pinned !== live) {
      throw new VpnUnavailableError(
        "VPNゲートウェイの証明書がピン留めされた値と一致しません。ネットワークの安全性を確認し、大学の証明書更新であれば証明書ピン設定を確認してください。",
        { reason: "cert_mismatch" }
      );
    }
    return pinned;
  }
  if (live) return live;
  if (pinned) return pinned;

  throw new VpnUnavailableError(
    `VPNゲートウェイ（${VPN_GATEWAY}:${VPN_PORT}）の証明書を確認できませんでした。${CAMPUS_HINT}`,
    { reason: "gateway_unreachable" }
  );
}

function runSecurity(args, { exec = spawn, bin = SECURITY_BIN, timeoutMs = 15000, env = process.env } = {}) {
  assertNoChildProcessDebug(env);
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child;
    try {
      child = exec(bin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: buildSecurityEnv(env),
      });
    } catch {
      settled = true;
      reject(new Error("macOS キーチェーンへのアクセスに失敗しました。"));
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {}
      reject(new Error("macOS キーチェーンへのアクセスがタイムアウトしました。"));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(result);
    };

    child.on("error", () => finish(new Error("macOS キーチェーンへのアクセスに失敗しました。")));
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 65536) {
        try {
          child.kill("SIGTERM");
        } catch {}
        finish(new Error("キーチェーン応答が長すぎます。"));
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 65536) stderr = stderr.slice(-16384);
    });
    child.on("close", (code) => finish(null, { code, stdout, stderr }));
  });
}

function parseAccountFromSecurityOutput(output) {
  const match = String(output || "").match(/"acct"<blob>="([^"]+)"/);
  if (match) return match[1];
  const hexMatch = String(output || "").match(/"acct"<blob>=0x([0-9A-Fa-f]+)/);
  if (hexMatch) return Buffer.from(hexMatch[1], "hex").toString("utf8");
  return "";
}

/**
 * Read VPN credentials from the macOS Keychain.
 * When no explicit service is configured, checks DEFAULT_VPN_KEYCHAIN_SERVICE first
 * and falls back to LEGACY_VPN_KEYCHAIN_SERVICE on darwin for backward compatibility.
 * Never stores, logs, or passes passwords in command-line arguments.
 */
async function readSingleKeychainVpnCredentials(service, { exec = spawn, bin = SECURITY_BIN, env = process.env } = {}) {
  const meta = await runSecurity(["find-generic-password", "-s", service], { exec, bin, env });
  if (meta.code !== 0) {
    if (meta.code === 44 || /could not be found/i.test(meta.stderr)) return null;
    throw new VpnUnavailableError(
      "macOS キーチェーンからVPN資格情報を読み出せませんでした。キーチェーンのアクセス許可を確認してください。",
      { reason: "keychain_read_failed" }
    );
  }
  const username = parseAccountFromSecurityOutput(meta.stdout);
  if (!username || !username.trim()) return null;
  if (/[\x00-\x1f\x7f]/.test(username)) {
    throw new VpnUnavailableError(
      "macOS キーチェーンに不正な形式のVPNアカウント名が含まれています。",
      { reason: "keychain_invalid_account" }
    );
  }

  const secret = await runSecurity(
    ["find-generic-password", "-s", service, "-a", username, "-w"],
    { exec, bin, env }
  );
  if (secret.code !== 0) {
    if (secret.code === 44 || /could not be found/i.test(secret.stderr)) return null;
    throw new VpnUnavailableError(
      "macOS キーチェーンからVPNパスワードを読み出せませんでした。キーチェーンのアクセス許可を確認してください。",
      { reason: "keychain_read_failed" }
    );
  }
  const password = secret.stdout.replace(/\r?\n$/, "");
  if (!password) return null;
  return { username, password };
}

export async function readVpnCredentials({
  service,
  fallbackServices,
  platform = process.platform,
  exec = spawn,
  bin = SECURITY_BIN,
  env = process.env,
} = {}) {
  if (platform !== "darwin") {
    return null;
  }
  assertNoChildProcessDebug(env);
  const useImplicitFallback = service === undefined && !hasExplicitVpnKeychainService({ env });
  const primaryService = service ?? resolveVpnKeychainService({ env });
  const candidates = [primaryService];
  const extras = fallbackServices ?? (useImplicitFallback ? [LEGACY_VPN_KEYCHAIN_SERVICE] : []);
  for (const extra of extras) {
    if (extra && !candidates.includes(extra)) candidates.push(extra);
  }
  for (const candidate of candidates) {
    const creds = await readSingleKeychainVpnCredentials(candidate, { exec, bin, env });
    if (creds) {
      Object.defineProperty(creds, "service", {
        value: candidate,
        enumerable: false,
      });
      Object.defineProperty(creds, "credentialSource", {
        value: "keychain",
        enumerable: false,
      });
      return creds;
    }
  }
  return null;
}

function sendSingleHelperCommand(socketPath, payload, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = "";
    recordConnection("vpn_helper_socket");
    const socket = net.createConnection(socketPath);
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {}
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(new Error("ヘルパー応答がタイムアウトしました。")),
      timeoutMs
    );
    timer.unref?.();

    socket.once("error", (err) => finish(err));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const idx = buffer.indexOf("\n");
      if (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        try {
          finish(null, JSON.parse(line));
        } catch (err) {
          finish(err);
        }
      }
    });
    socket.on("close", () => {
      if (!settled) finish(new Error("ヘルパー接続が閉じられました。"));
    });
  });
}

/**
 * Pure NDJSON Unix-socket client for the shared Hoppi VPN LaunchDaemon helper.
 * Never spawns openfortivpn or elevates privileges.
 */
export function createVpnHelperClient({ socketPath = resolveVpnSocketPath() } = {}) {
  async function getStatus({ timeoutMs = 1500 } = {}) {
    try {
      const res = await sendSingleHelperCommand(socketPath, { type: "status" }, { timeoutMs });
      if (res?.type !== "status" || typeof res.running !== "boolean") {
        throw new Error("ヘルパーのステータス応答が不正です。");
      }
      const state = res.state ?? (res.running ? "connected" : "disconnected");
      if (state !== "stopping" && !(res.running
        ? ["connecting", "connected", "disconnecting"].includes(state)
        : ["disconnected", "error"].includes(state))) {
        throw new Error("ヘルパーの接続状態に矛盾があります。");
      }
      const clients = Array.isArray(res?.clients)
        ? res.clients
        : Array.isArray(res?.activeClients)
          ? res.activeClients
          : Array.isArray(res?.consumers)
            ? res.consumers
            : null;
      const capabilities = Array.isArray(res?.capabilities) ? res.capabilities : [];
      return {
        running: true,
        version: res?.version || null,
        capabilities,
        supportsOwnedStop: capabilities.includes("stop_owned") === true,
        supportsAttach: capabilities.includes("attach") === true,
        supportsVaultCredentials: capabilities.includes("vault_credentials") === true,
        circuitBreaker: res?.circuitBreaker || null,
        state,
        cleanupFailed: res.cleanupFailed === true,
        activeSession: Boolean(res?.running),
        owner: res?.owner || null,
        clients,
        startedAt: res?.startedAt || null,
        moodleReachable: res?.moodleReachable ?? null,
        lastError: res?.lastError || null,
        recentLogs: Array.isArray(res?.recentLogs) ? res.recentLogs : [],
        socketPath,
      };
    } catch (err) {
      return {
        running: false,
        version: null,
        capabilities: [],
        supportsOwnedStop: false,
        supportsAttach: false,
        supportsVaultCredentials: false,
        circuitBreaker: null,
        state: "disconnected",
        activeSession: false,
        owner: null,
        clients: null,
        startedAt: null,
        moodleReachable: null,
        lastError: err?.code || err?.message || "HELPER_UNAVAILABLE",
        recentLogs: [],
        socketPath,
      };
    }
  }

  function launch({
    params,
    onLog = () => {},
    onStarted = () => {},
    onError = () => {},
    onExit = () => {},
    stopTimeoutMs = 20000,
  }) {
    recordConnection("vpn_helper_socket");
    const socket = net.createConnection(socketPath);
    let closed = false;
    let buffer = "";
    let exitCode = null;
    let lastError = "";
    let lastErrorCode = null;
    let pendingStop = null;
    let releaseToken = null;

    const finishStop = (result) => {
      if (!pendingStop) return;
      const { resolve, timer } = pendingStop;
      pendingStop = null;
      clearTimeout(timer);
      resolve(result);
    };

    const finishExit = (code, stderr = "", errorCode = null) => {
      if (closed) return;
      closed = true;
      exitCode = code;
      finishStop({ stopped: false, reason: "stop_unconfirmed" });
      try {
        socket.destroy();
      } catch {}
      onExit({ code, stderr, errorCode });
    };

    socket.on("connect", () => {
      const startPayload = {
        type: "start",
        mode: params.mode || "split",
        owner: params.owner || VPN_OWNER,
      };
      if (params.host !== undefined && params.host !== null && params.host !== "") {
        startPayload.host = params.host;
      }
      if (params.port !== undefined && params.port !== null && params.port !== "") {
        startPayload.port = params.port;
      }
      if (params.trustedCert) {
        startPayload.trustedCert = params.trustedCert;
      }
      if (params.username !== undefined && params.username !== null && params.username !== "") {
        startPayload.username = params.username;
      }
      if (params.password !== undefined && params.password !== null && params.password !== "") {
        startPayload.password = params.password;
      }
      socket.write(`${JSON.stringify(startPayload)}\n`);
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!msg || typeof msg !== "object") continue;
        if (msg.type === "stopped" && pendingStop) {
          const stopped = msg.ok === true;
          finishStop(stopped ? { stopped: true } : { stopped: false, reason: "stop_failed" });
          finishExit(stopped ? 0 : 1);
        } else if (msg.type === "log" && msg.line) {
          onLog(msg.line);
        } else if (msg.type === "started") {
          if (typeof msg.release_token === "string" && msg.release_token) {
            releaseToken = msg.release_token;
          }
          onStarted();
        } else if (msg.type === "error") {
          if (pendingStop) {
            const inUse = msg.code === "SESSION_IN_USE";
            const otherClients = msg.code === "OTHER_CLIENTS_ACTIVE";
            finishStop({
              stopped: false,
              reason: inUse
                ? "session_in_use"
                : otherClients
                  ? "other_clients_active"
                  : "stop_failed",
            });
            if (inUse || otherClients) continue;
          }
          lastError = msg.message || "ヘルパーエラー";
          lastErrorCode = msg.code || "HELPER_ERROR";
          onError({ code: lastErrorCode, message: lastError });
          onLog(`ERROR:  ${lastError}`);
          finishExit(1, lastError, lastErrorCode);
        } else if (msg.type === "exit") {
          exitCode = typeof msg.code === "number" ? msg.code : 0;
          // A terminal event describes the process. Only a stop acknowledgement
          // settles a pending stop as successful.
          if (!pendingStop) finishExit(exitCode, lastError, lastErrorCode);
        }
      }
    });

    socket.on("error", (err) => {
      lastError = err.message;
      lastErrorCode = err.code || "SOCKET_ERROR";
      finishExit(1, err.message, lastErrorCode);
    });

    socket.on("close", () => {
      if (!closed) {
        finishExit(exitCode ?? 1, lastError, lastErrorCode);
      }
    });

    return {
      isAlive: () => !closed,
      getReleaseToken: () => releaseToken,
      detach: () => {
        if (closed) return;
        closed = true;
        finishStop({ stopped: false, reason: "stop_unconfirmed" });
        try {
          socket.destroy();
        } catch {}
      },
      stop() {
        if (pendingStop) return pendingStop.promise;
        if (closed || socket.destroyed || !socket.writable) {
          return Promise.resolve({ stopped: false, reason: "stop_unconfirmed" });
        }

        const { promise, resolve } = Promise.withResolvers();
        const timer = setTimeout(() => {
          finishStop({ stopped: false, reason: "stop_timeout" });
          finishExit(1);
        }, stopTimeoutMs);
        timer.unref?.();
        pendingStop = { promise, resolve, timer };
        try {
          socket.write(`${JSON.stringify({ type: "stop_owned", owner: params.owner })}\n`);
        } catch {
          finishExit(1);
        }
        return promise;
      },
    };
  }

  function attach({ timeoutMs = 1500 } = {}) {
    return new Promise((resolve) => {
      let settled = false;
      let released = false;
      let buffer = "";
      recordConnection("vpn_helper_socket");
      const socket = net.createConnection(socketPath);

      const release = () => {
        if (released) return;
        released = true;
        try {
          socket.destroy();
        } catch {}
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!result.attached) {
          release();
        } else {
          socket.unref?.();
        }
        resolve(result);
      };

      const timer = setTimeout(() => {
        finish({ attached: false, client: null, release: () => {} });
      }, timeoutMs);
      timer.unref?.();

      socket.once("error", () => {
        finish({ attached: false, client: null, release: () => {} });
      });
      socket.on("connect", () => {
        socket.write(`${JSON.stringify({ type: "attach" })}\n`);
      });
      socket.on("data", (chunk) => {
        if (settled) return;
        buffer += chunk.toString("utf8");
        const idx = buffer.indexOf("\n");
        if (idx >= 0) {
          const line = buffer.slice(0, idx).trim();
          try {
            const msg = JSON.parse(line);
            if (msg?.type === "attached") {
              finish({
                attached: true,
                client: msg.client || null,
                release,
              });
              return;
            }
          } catch {}
          finish({ attached: false, client: null, release: () => {} });
        }
      });
      socket.on("close", () => {
        if (!settled) {
          finish({ attached: false, client: null, release: () => {} });
        }
      });
    });
  }

  return {
    socketPath,
    getStatus,
    launch,
    attach,
  };
}

function defaultWait(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export function isMoodleEnabled(options) {
  return resolveVpnMode({ ...options, mode: options?.mode ?? options?.vpnMode }) !== "disabled";
}

export function moodleUnavailable(mode) {
  const disabled = mode === "disabled";
  const remediation = disabled
    ? "Enable Moodle by setting vpn.mode to external or helper."
    : "Connect to the campus LAN or the official Hosei VPN client, then retry.";
  return new VpnUnavailableError(`Moodle (${MOODLE_HOST}) is ${disabled ? "disabled" : "unreachable"}. ${remediation}`, {
    reason: disabled ? "moodle_disabled" : "vpn_required", vpn_mode: mode, moodle_host: MOODLE_HOST, remediation,
  });
}

export function enabledSources(source, sources, options) {
  if (source !== "all" && source !== "moodle") return [source];
  if (isMoodleEnabled(options)) return source === "all" ? sources : [source];
  if (source === "moodle") throw moodleUnavailable("disabled");
  return sources.filter(value => value !== "moodle");
}

// Notify the controller before filtering Moodle or rejecting an explicit request.
export async function prepareSources(source, sources, options, fallback = withMoodleVpnFallback) {
  if ((source === "all" || source === "moodle") && !isMoodleEnabled(options)) {
    if (source === "moodle") await fallback.preflight?.(options);
    else await fallback.retireIfDisabled?.(options);
    if (source === "moodle") throw moodleUnavailable("disabled");
    return sources.filter(value => value !== "moodle");
  }
  return source === "all" ? sources : [source];
}

// Controllers that currently retain a university-fetch-owned VPN session opened
// for manual browser login (`university-fetch login`). Used only for explicit
// release via releaseManualLoginVpnSession() / browser-stop.
const manualLoginControllers = new Set();

/**
 * Create a Moodle-only controller. External and disabled modes never contact the helper.
 *
 * Session retention & idle-timer design:
 * 1. Probe cms.cis.k.hosei.ac.jp first.
 *    - If this controller already holds an owned session (`owner: 'university-fetch'`),
 *      refresh `lastUsedAt`, cancel the idle timer while in flight, run `operation()`,
 *      and reschedule the idle timer when all in-flight operations finish.
 *    - A successful TLS probe confirms reachability through the current route.
 *      Check helper status for an active shared session before running `operation()`.
 * 2. If unreachable (or if a held session becomes unreachable), serialize connection
 *    establishment via a single-flight `connectPromise` so concurrent calls never
 *    double-start the VPN:
 *    - Helper absent/stopped -> throw VpnUnavailableError (no direct openfortivpn).
 *    - Existing active session -> acquire an attach lease and retry `operation()` ONCE; NEVER stop it.
 *    - No active session -> start via helper (mode: 'split', owner: 'university-fetch'),
 *      wait for tunnel + Moodle reachability (with 1x split->full fallback if split tunnel
 *      comes up but Moodle stays unreachable), retain the owned session in this process,
 *      and schedule an idle timer (default 3 min, configurable via
 *      `UNIVERSITY_FETCH_VPN_IDLE_TIMEOUT_MS`, clamped to <= 4m30s < 5m gateway disconnect).
 * 3. When the idle timer fires, re-query helper `status` before calling `stop`:
 *    - Only stop if `status.activeSession && status.owner === owner`.
 *    - If another client replaced the session (`status.owner !== owner`), detach and do nothing.
 *    - If helper `status` reports other active clients/consumers reusing the session,
 *      defer disconnect, refresh `lastUsedAt`, and reschedule the idle timer.
 *      (Note: helper v1.2.2 `status` only reports a single `owner` field and does not
 *      track passive secondary clients.)
 * 4. Existing safety valves remain unchanged:
 *    - Helper 30-minute automatic disconnect.
 *    - VPN gateway 5-minute idle disconnect.
 *    - If the resident MCP server restarts or crashes and the in-process idle timer
 *      disappears, these two safety valves bound the session lifetime.
 * 5. One-shot CLI execution (`bin/university-fetch.mjs`) explicitly calls
 *    `closeMoodleVpnSession()` before `process.exit()`, falling back to immediate
 *    disconnect of its own session so CLI invocations never leave orphan sessions.
 */
export function createMoodleVpnFallback(options = {}) {
  const defaultResolveCert = (certOpts = {}) => {
    const effective = { platform, ...certOpts };
    const explicit = hasExplicitVpnCertPinPath(effective);
    return resolveTrustedCert({
      ...(explicit ? { configPath: resolveVpnCertPinPath(effective) } : {}),
      platform,
      env: effective.env,
      runtimeConfig: effective.runtimeConfig,
    });
  };
  const hasCustomReadCredentials = typeof options.readCredentials === "function";
  const {
    probe = probeMoodleConnection,
    readCredentials = () => readVpnCredentials({
      platform,
      env: options.env ?? process.env,
      service: resolveVpnKeychainService(options),
      fallbackServices: platform === "darwin" && !hasExplicitVpnKeychainService(options)
        ? [LEGACY_VPN_KEYCHAIN_SERVICE]
        : [],
    }),
    resolveCert = () => defaultResolveCert(options),
    wait = defaultWait,
    now = () => Date.now(),
    platform = process.platform,
    routeCommand = runRouteCommand,
    owner = VPN_OWNER,
    connectTimeoutMs = 30000,
    probeIntervalMs = 500,
    stopTimeoutMs = 20000,
    mode = options.vpnMode,
  } = options;
  let helperClient = options.helperClient;
  const activeStore = () => (options.pooled ? callContext.getStore() : null);
  const usesKeychainProvider = () => {
    const store = activeStore();
    if (store?.readCredentials) return false;
    if (hasCustomReadCredentials) return false;
    return platform === "darwin";
  };
  const activeIdleTimeout = () => activeStore()?.idleTimeoutMs ??
    resolveVpnIdleTimeoutMs(resolveVpnIdleTimeoutConfig(options) ?? DEFAULT_VPN_IDLE_TIMEOUT_MS);
  const activeProbe = (callOptions) => callOptions?.probe ?? activeStore()?.probe ?? probe;
  const activeReadCredentials = () => {
    const store = activeStore();
    if (store?.readCredentials) return store.readCredentials();
    if (store) {
      const storeOpts = store.rawOptions ?? options;
      return readVpnCredentials({
        platform,
        env: storeOpts.env ?? process.env,
        service: resolveVpnKeychainService(storeOpts),
        fallbackServices: platform === "darwin" && !hasExplicitVpnKeychainService(storeOpts)
          ? [LEGACY_VPN_KEYCHAIN_SERVICE]
          : [],
      });
    }
    return readCredentials();
  };
  const activeResolveCert = () => {
    const store = activeStore();
    if (store?.resolveCert) return store.resolveCert();
    if (store) return defaultResolveCert(store.rawOptions ?? options);
    return resolveCert();
  };
  const activeRouteCommand = () => activeStore()?.routeCommand ?? routeCommand;
  let resolvedIdleTimeoutMs = activeIdleTimeout();
  let sessionIdleTimeoutMs = null;
  let retireSession = false;

  // Process-local state for the session opened by this controller (`owner === 'university-fetch'`).
  // Sessions opened by other clients (e.g. Hoppi Desk / menubar) are NEVER stored here.
  let ownedSession = null; // { handle, mode, startedAt, lastUsedAt, lastVerifiedAt, retainedForManualLogin }
  let controllerRef = null;
  let externalInFlightCount = 0;
  let helperInFlightCount = 0;
  const activeCount = () => externalInFlightCount + helperInFlightCount;
  let idleTimer = null;
  let connectPromise = null;
  let stopPromise = null;
  let closing = false;
  let closePromise = null;
  let drainWaiters = [];
  const RECENT_VERIFY_TTL_MS = 5000;

  function notifyDrainIfIdle() {
    if (activeCount() === 0 && !connectPromise && drainWaiters.length > 0) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  function waitForDrain() {
    if (activeCount() === 0 && !connectPromise) return Promise.resolve();
    return new Promise((resolve) => {
      drainWaiters.push(resolve);
    });
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function registerManualLoginController() {
    if (controllerRef) manualLoginControllers.add(controllerRef);
  }

  function unregisterManualLoginController() {
    if (controllerRef) manualLoginControllers.delete(controllerRef);
  }

  function clearOwnedSession() {
    if (ownedSession?.retainedForManualLogin) unregisterManualLoginController();
    ownedSession = null;
  }

  // Internal hand-off for persisting a release capability in the profile dir.
  // The token must never be surfaced in CLI output, logs, or error details.
  function getManualLoginVpnSessionInfo() {
    const session = ownedSession;
    if (!session || session.retainedForManualLogin !== true) return null;
    if (typeof session.releaseToken !== "string" || !session.releaseToken) return null;
    return {
      owner,
      releaseToken: session.releaseToken,
      socketPath: helperClient?.socketPath ?? resolveVpnSocketPath(options),
      sessionId: session.sessionId ?? null,
    };
  }

  function detachRetainedManualLoginSession() {
    const session = ownedSession;
    unregisterManualLoginController();
    clearIdleTimer();
    clearOwnedSession();
    if (helperInFlightCount === 0) sessionIdleTimeoutMs = null;
    if (!session) return { stopped: false, reason: "no_owned_session" };
    session.handle.detach?.();
    return { stopped: false, reason: "retained_for_manual_login" };
  }

  function hasOtherClientInStatus(status) {
    if (!status || !Array.isArray(status.clients)) return false;
    return status.clients.some((entry) => {
      if (typeof entry === "string") {
        const trimmed = entry.trim();
        return Boolean(trimmed) && trimmed !== owner;
      }
      if (entry && typeof entry === "object") {
        const name = String(entry.owner || entry.name || entry.id || "").trim();
        return Boolean(name) && name !== owner;
      }
      return false;
    });
  }

  function scheduleIdleTimer() {
    clearIdleTimer();
    const effectiveIdle = sessionIdleTimeoutMs ?? resolvedIdleTimeoutMs;
    if (closing || retireSession || !ownedSession || ownedSession.retainedForManualLogin || activeCount() > 0 || effectiveIdle <= 0) {
      return;
    }
    const targetHandle = ownedSession.handle;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (closing || retireSession || activeCount() > 0 || !ownedSession || ownedSession.handle !== targetHandle) {
        return;
      }
      void stopHeldSession("idle_timeout");
    }, effectiveIdle);
    idleTimer.unref?.();
  }

  async function waitForExistingSession(initialStatus, opProbe = activeProbe()) {
    if (await opProbe()) {
      return { ok: true, owner: initialStatus.owner || "other" };
    }
    if (initialStatus.state === "connecting") {
      const deadline = Date.now() + connectTimeoutMs;
      while (Date.now() < deadline) {
        await wait(probeIntervalMs);
        if (await opProbe()) {
          return { ok: true, owner: initialStatus.owner || "other" };
        }
        const latest = await helperClient.getStatus();
        if (!latest.running || !latest.activeSession) {
          return { ok: false, ended: true, lastError: latest.lastError || null };
        }
      }
    }
    return {
      ok: false,
      ended: false,
      owner: initialStatus.owner || "other",
      lastError: initialStatus.lastError || null,
    };
  }

  async function stopOwnedSession(handle) {
    // Ownership is determined strictly by the helper session's owner field,
    // never by a one-shot OS network state check.
    let status = null;
    try {
      status = await helperClient.getStatus();
    } catch {
      status = null;
    }

    if (!status?.running || !handle?.isAlive()) {
      handle?.detach?.();
      return { stopped: false, reason: "ownership_unverified" };
    }
    if (!status.activeSession || status.owner !== owner || !status.supportsOwnedStop) {
      handle.detach?.();
      return { stopped: false, reason: "no_owned_stop" };
    }
    const unavailable = helperNotReadyReason(status);
    if (unavailable) return { stopped: false, reason: unavailable };
    if (hasOtherClientInStatus(status)) {
      return { stopped: false, reason: "reused_by_other", clients: status.clients };
    }

    try {
      return await handle.stop();
    } catch {
      return { stopped: false, reason: "stop_failed" };
    }
  }

  async function stopHeldSession(reason = "manual") {
    if (stopPromise) {
      return stopPromise;
    }
    const session = ownedSession;
    if (!session) {
      clearIdleTimer();
      return { stopped: false, reason: "no_owned_session" };
    }

    clearIdleTimer();
    const isIdleTrigger = reason === "idle_timeout";
    if (!isIdleTrigger) {
      clearOwnedSession();
    }

    stopPromise = (async () => {
      const result = await stopOwnedSession(session.handle);
      if (!isIdleTrigger && !result.stopped) session.handle.detach?.();
      if (isIdleTrigger) {
        if (["reused_by_other", "session_in_use"].includes(result.reason)) {
          if (closing || retireSession) {
            if (ownedSession && ownedSession.handle === session.handle) {
              clearOwnedSession();
              if (helperInFlightCount === 0) sessionIdleTimeoutMs = null;
            }
            session.handle.detach?.();
            clearIdleTimer();
          } else if (ownedSession && ownedSession.handle === session.handle) {
            // Another client is actively reusing our session; defer disconnect and refresh idle timer.
            ownedSession.lastUsedAt = now();
            if (activeCount() === 0) {
              scheduleIdleTimer();
            }
          }
        } else if (ownedSession && ownedSession.handle === session.handle) {
          clearOwnedSession();
          if (helperInFlightCount === 0) sessionIdleTimeoutMs = null;
        }
      }
      return result;
    })().finally(() => {
      if (!ownedSession && helperInFlightCount === 0) {
        sessionIdleTimeoutMs = null;
      }
      stopPromise = null;
    });

    return stopPromise;
  }

  async function startAndWait({ creds = null, trustedCert, mode, opProbe = activeProbe() }) {
    const secrets = creds?.password ? [creds.password] : [];
    let tunnelUpSeen = false;
    let failureCategory = null;
    let helperErrorCode = null;
    let helperErrorMessage = null;
    let exited = false;
    let exitCode = null;
    let startedAt = null;
    const recentLogs = [];
    let handle = null;

    let wakeLoop = null;
    const notifyLoop = () => {
      if (wakeLoop) {
        const fn = wakeLoop;
        wakeLoop = null;
        fn();
      }
    };

    const launchParams = {
      mode,
      owner,
    };
    // The Linux helper manages the gateway host/port in administrator-owned
    // configuration; only send explicit gateway fields for the macOS helper.
    if (platform !== "linux") {
      launchParams.host = VPN_GATEWAY;
      launchParams.port = VPN_PORT;
    }
    if (trustedCert) launchParams.trustedCert = trustedCert;
    if (creds?.username) launchParams.username = creds.username;
    if (creds?.password) launchParams.password = creds.password;

    handle = helperClient.launch({
      params: launchParams,
      stopTimeoutMs,
      onStarted: () => {
        if (startedAt === null) startedAt = Date.now();
      },
      onError: ({ code, message }) => {
        helperErrorCode = code;
        helperErrorMessage = sanitizeLogLine(message, secrets);
        notifyLoop();
      },
      onLog: (rawLine) => {
        if (startedAt === null) startedAt = Date.now();
        const line = sanitizeLogLine(rawLine, secrets);
        if (line) {
          recentLogs.push(line);
          if (recentLogs.length > 5) recentLogs.shift();
        }
        const kind = classifyLogLine(line);
        if (kind === "tunnel-up") {
          tunnelUpSeen = true;
          notifyLoop();
        } else if (
          kind === "auth-failed" ||
          kind === "cert-mismatch" ||
          kind === "network-error" ||
          kind === "elevation-cancelled"
        ) {
          failureCategory = kind;
          notifyLoop();
        }
      },
      onExit: ({ code, stderr, errorCode }) => {
        exited = true;
        exitCode = code;
        if (errorCode && !helperErrorCode) {
          helperErrorCode = errorCode;
        }
        if (stderr && !helperErrorMessage) {
          helperErrorMessage = sanitizeLogLine(stderr, secrets);
        }
        if (handle && ownedSession && ownedSession.handle === handle) {
          clearOwnedSession();
          if (helperInFlightCount === 0) sessionIdleTimeoutMs = null;
          clearIdleTimer();
        }
        notifyLoop();
      },
    });

    const launchStart = Date.now();
    // Avoid firing a premature 2.5s-timeout probe before "Tunnel is up and running" arrives.
    // Only fall back to blind probing if no tunnel-up log has appeared after a grace window.
    const blindProbeDelayMs = Math.min(Math.floor(connectTimeoutMs / 2), 4000);
    try {
      while (true) {
        const ts = Date.now();
        const baseTime = startedAt ?? launchStart;
        if (ts >= baseTime + connectTimeoutMs) break;
        if (exited || !handle.isAlive()) break;

        if (tunnelUpSeen) {
          if ((await opProbe()) && handle.isAlive()) {
            return { ok: true, mode, handle };
          }
        } else if (startedAt !== null && ts - startedAt >= blindProbeDelayMs) {
          if ((await opProbe()) && handle.isAlive()) {
            return { ok: true, mode, handle };
          }
        }
        if (exited || !handle.isAlive()) break;
        await Promise.race([
          wait(probeIntervalMs),
          new Promise((resolve) => {
            wakeLoop = resolve;
          }),
        ]);
        wakeLoop = null;
      }
    } catch (err) {
      if (helperErrorCode !== "SESSION_ACTIVE") {
        await stopOwnedSession(handle).catch(() => {});
        handle.detach?.();
        handle.destroy?.();
      }
      throw err;
    }

    // Did not become reachable; stop our own session if we started one.
    if (helperErrorCode !== "SESSION_ACTIVE") {
      await stopOwnedSession(handle);
    }
    return {
      ok: false,
      mode,
      tunnelUpSeen,
      failureCategory,
      helperErrorCode,
      helperErrorMessage,
      exitCode,
      recentLogs,
    };
  }

  function buildConnectFailureError(
    outcome,
    { useVaultCredentials = false, credentialService = null, credentialSource = null } = {}
  ) {
    const {
      tunnelUpSeen,
      failureCategory,
      helperErrorCode,
      exitCode,
    } = outcome;
    const rawHelperCode =
      typeof helperErrorCode === "string" && SAFE_HELPER_ERROR_CODE_RE.test(helperErrorCode)
        ? helperErrorCode
        : null;
    const isAllowedHelperCode =
      Boolean(rawHelperCode && Object.hasOwn(ALLOWED_HELPER_ERROR_MESSAGES, rawHelperCode));
    const safeHelperCode = isAllowedHelperCode ? rawHelperCode : null;
    const mappedHelperMessage = isAllowedHelperCode
      ? ALLOWED_HELPER_ERROR_MESSAGES[safeHelperCode]
      : null;

    let reason = "connect_failed";
    let message;
    if (rawHelperCode === "CIRCUIT_OPEN") {
      reason = "circuit_open";
      message = ALLOWED_HELPER_ERROR_MESSAGES.CIRCUIT_OPEN;
    } else if (rawHelperCode === "CREDENTIAL_NOT_CONFIGURED") {
      reason = "credential_not_configured";
      message = ALLOWED_HELPER_ERROR_MESSAGES.CREDENTIAL_NOT_CONFIGURED;
    } else if (rawHelperCode && rawHelperCode.startsWith("CREDENTIAL_")) {
      reason = "credential_error";
      message = mappedHelperMessage || ALLOWED_HELPER_ERROR_MESSAGES.CREDENTIAL_FETCH_FAILED;
    } else if (rawHelperCode === "BINARY_MISSING") {
      reason = "binary_missing";
      message = ALLOWED_HELPER_ERROR_MESSAGES.BINARY_MISSING;
    } else if (rawHelperCode === "INVALID_REQUEST") {
      reason = "invalid_request";
      message = ALLOWED_HELPER_ERROR_MESSAGES.INVALID_REQUEST;
    } else if (failureCategory === "auth-failed") {
      reason = "auth_failed";
      if (useVaultCredentials || credentialSource === "oci_vault") {
        message =
          "大学VPNの認証に失敗しました。VPNヘルパー / OCI Vault の資格情報を確認してください。";
      } else if (credentialSource === "keychain") {
        const activeService =
          credentialService || resolveVpnKeychainService(activeStore()?.rawOptions ?? options);
        message =
          `大学VPNの認証に失敗しました。VPN資格情報（Keychain: ${activeService}）を確認してください。`;
      } else {
        message =
          "大学VPNの認証に失敗しました。設定済みのVPN資格情報を確認してください。";
      }
    } else if (failureCategory === "cert-mismatch") {
      reason = "cert_mismatch";
      message = "VPNゲートウェイ証明書の検証に失敗しました。";
    } else if (tunnelUpSeen) {
      reason = "tunnel_unreachable";
      message = `VPNトンネルは確立しましたが、CIS Moodle（${MOODLE_HOST}）に到達できませんでした。${CAMPUS_HINT}`;
    } else if (exitCode !== null && exitCode !== 0) {
      reason = "connect_failed";
      message = `大学VPNへの接続に失敗しました（終了コード ${exitCode}）。${CAMPUS_HINT}`;
    } else {
      reason = "connect_timeout";
      message = `大学VPNへの接続がタイムアウトしました。${CAMPUS_HINT}`;
    }

    return new VpnUnavailableError(message, {
      reason,
      ...(safeHelperCode ? { helper_error_code: safeHelperCode } : {}),
      moodle_host: MOODLE_HOST,
    });
  }

  /**
   * Ensure a usable VPN session exists (single-flight to prevent concurrent double-start).
   */
  async function ensureVpnSession({
    opProbe = activeProbe(),
    opReadCredentials = activeReadCredentials,
    opResolveCert = activeResolveCert,
  } = {}) {
    if (connectPromise) {
      return connectPromise;
    }

    connectPromise = (async () => {
      if (stopPromise) {
        await stopPromise;
      }

      // Already holding a live owned session that reaches Moodle.
      if (ownedSession && ownedSession.handle.isAlive() && (await opProbe())) {
        const ts = now();
        ownedSession.lastUsedAt = ts;
        ownedSession.lastVerifiedAt = ts;
        return { owned: true, verified: true };
      }

      // Query shared helper status.
      const status = await helperClient.getStatus();
      if (!status.running) {
        throw new VpnUnavailableError(
          `CIS Moodle（${MOODLE_HOST}）に到達できず、共有VPNヘルパーも利用できません。VPNヘルパー（https://github.com/anko-koki/hoppi-vpn-helper）を導入・更新してサービスを起動・確認してください。`,
          {
            reason: "helper_unavailable",
            moodle_host: MOODLE_HOST,
          }
        );
      }

      assertHelperReady(status);
      // Reuse existing active session (e.g. opened by menubar or Hoppi Desk); NEVER stop it.
      if (status.activeSession) {
        const reused = await waitForExistingSession(status, opProbe);
        if (!reused.ok) {
          const safeOwner = sanitizeSessionOwner(status.owner);
          throw new VpnUnavailableError(
            `既存のVPNセッション（owner: ${safeOwner || "unknown"}）が稼働中ですが、CIS Moodle（${MOODLE_HOST}）に到達できませんでした。${CAMPUS_HINT}`,
            {
              reason: "existing_session_unreachable",
              session_owner: safeOwner,
              moodle_host: MOODLE_HOST,
            }
          );
        }
        return { owned: false, verified: true, status };
      }

      // No active session -> if helper supports vault_credentials, skip client-side Keychain read
      // and let the helper retrieve credentials from OCI Vault without sending any password.
      const useVaultCredentials = Boolean(status.supportsVaultCredentials);
      let creds = null;
      if (!useVaultCredentials) {
        creds = await opReadCredentials();
        if (!creds || !creds.username || !creds.password) {
          const isKeychain = usesKeychainProvider() && opReadCredentials === activeReadCredentials;
          if (isKeychain) {
            const activeService = resolveVpnKeychainService(activeStore()?.rawOptions ?? options);
            throw new VpnUnavailableError(
              `CIS Moodle（${MOODLE_HOST}）に到達できませんが、VPN資格情報（Keychain: ${activeService}）が未登録です。Keychain または VPN ヘルパーの資格情報設定を確認してください。`,
              {
                reason: "credentials_missing",
                keychain_service: activeService,
                moodle_host: MOODLE_HOST,
              }
            );
          }
          throw new VpnUnavailableError(
            `CIS Moodle（${MOODLE_HOST}）に到達できませんが、VPN資格情報が未設定です。VPN資格情報または VPN ヘルパーの資格情報設定を確認してください。`,
            {
              reason: "credentials_missing",
              moodle_host: MOODLE_HOST,
            }
          );
        }
      }

      const trustedCert = useVaultCredentials ? null : await opResolveCert();

      let outcome = await startAndWait({ creds, trustedCert, mode: "split", opProbe });

      // Handle race where another client started a session between status and start.
      if (!outcome.ok && outcome.helperErrorCode === "SESSION_ACTIVE") {
        const latest = await helperClient.getStatus();
        if (latest.running && latest.activeSession) {
          const reused = await waitForExistingSession(latest, opProbe);
          if (!reused.ok) {
            const safeOwner = sanitizeSessionOwner(latest.owner);
            throw new VpnUnavailableError(
              `他クライアントのVPNセッション（owner: ${safeOwner || "unknown"}）が稼働中ですが、CIS Moodle（${MOODLE_HOST}）に到達できませんでした。${CAMPUS_HINT}`,
              {
                reason: "existing_session_unreachable",
                session_owner: safeOwner,
                moodle_host: MOODLE_HOST,
              }
            );
          }
          return { owned: false, verified: true, status: latest };
        }
        throw buildConnectFailureError(outcome, {
          useVaultCredentials,
          credentialService: creds?.service ?? null,
          credentialSource: creds?.credentialSource ?? null,
        });
      }

      // If split-tunnel came up cleanly but Moodle remained unreachable (e.g. split DNS blocked),
      // fall back ONCE to full-tunnel on macOS only. On Linux (split-tunnel-only helper), report
      // failure directly without attempting full mode.
      const allowFullFallback = platform !== "linux" && !useVaultCredentials;
      if (allowFullFallback && !outcome.ok && outcome.tunnelUpSeen && !outcome.failureCategory) {
        outcome = await startAndWait({ creds, trustedCert, mode: "full", opProbe });
      }

      if (!outcome.ok) {
        throw buildConnectFailureError(outcome, {
          useVaultCredentials,
          credentialService: creds?.service ?? null,
          credentialSource: creds?.credentialSource ?? null,
        });
      }

      let assigned = false;
      try {
        const ts = now();
        ownedSession = {
          handle: outcome.handle,
          mode: outcome.mode,
          releaseToken: outcome.handle.getReleaseToken?.() ?? null,
          sessionId: crypto.randomBytes(16).toString("hex"),
          startedAt: ts,
          lastUsedAt: ts,
          lastVerifiedAt: ts,
          retainedForManualLogin: false,
        };
        assigned = true;
        return { owned: true, verified: true };
      } finally {
        if (!assigned && outcome.handle) {
          await stopOwnedSession(outcome.handle).catch(() => {});
          outcome.handle.detach?.();
          outcome.handle.destroy?.();
        }
      }
    })().finally(() => {
      connectPromise = null;
      notifyDrainIfIdle();
    });

    return connectPromise;
  }

  async function acquireAttachLease(status) {
    if (platform === "darwin" && status?.running && status.activeSession && !status.supportsAttach) {
      // Older Mac helpers do not negotiate leases. Recheck their status after
      // the reachability probe and retain the old read-only reuse behavior.
      const latest = await helperClient.getStatus();
      assertHelperReady(latest);
      if (latest.running && latest.activeSession && latest.state === "connected" && !latest.supportsAttach) {
        return null;
      }
      status = latest;
    }

    let lease;
    if (status?.supportsAttach && typeof helperClient.attach === "function") {
      try {
        lease = await helperClient.attach();
      } catch {
        // Recheck the session before reporting the failure.
      }
      if (lease?.attached && typeof lease.release === "function") return lease;
      lease?.release?.();
    }

    const latest = await helperClient.getStatus();
    const reason = !latest.running ? "helper_unavailable" :
      !latest.activeSession ? "existing_session_ended" :
      !latest.supportsAttach ? "attach_unsupported" : "attach_failed";
    throw new VpnUnavailableError(
      `既存のVPNセッションを利用するためのリースを取得できませんでした（${reason}）。`,
      { reason, session_owner: sanitizeSessionOwner(latest.owner), moodle_host: MOODLE_HOST }
    );
  }

  function helperNotReadyReason(status) {
    if (status?.cleanupFailed) return "session_cleanup_failed";
    if (["stopping", "disconnecting"].includes(status?.state)) return "session_stopping";
    return null;
  }

  function assertHelperReady(status) {
    const reason = helperNotReadyReason(status);
    if (reason) {
      throw new VpnUnavailableError(
        "共有VPNヘルパーの停止処理中、または終了処理に失敗した状態です。",
        { reason, moodle_host: MOODLE_HOST }
      );
    }
  }

  async function verifyOwnedSession(session) {
    const status = await helperClient.getStatus();
    assertHelperReady(status);
    if (!session?.handle.isAlive() || session !== ownedSession || !status.running ||
        !status.activeSession || status.state !== "connected" || status.owner !== owner) {
      throw new VpnUnavailableError(
        "保持中のVPNセッションの稼働状態を確認できませんでした。",
        { reason: "ownership_unverified", moodle_host: MOODLE_HOST }
      );
    }
  }

  async function leaseForReachableMoodle(address, opRouteCommand = activeRouteCommand()) {
    // The TLS probe reports its peer, not the interface that carried the traffic.
    // When no active helper session is reported, verify the kernel route to that
    // peer before using it. The socket can disappear before the PPP route does.
    const helperAbsent = status => !status.running &&
      ["ENOENT", "ECONNREFUSED"].includes(status.lastError);
    let status = await helperClient.getStatus();
    if (!status.running && !helperAbsent(status)) {
      status = await helperClient.getStatus();
    }
    assertHelperReady(status);
    if (status.activeSession) return acquireAttachLease(status);
    if (!status.running && !helperAbsent(status)) {
      throw new VpnUnavailableError(
        "CIS Moodle に到達しましたが、共有VPNヘルパーの状態を確認できませんでした。",
        { reason: "helper_unavailable", moodle_host: MOODLE_HOST }
      );
    }
    const opEnv = activeStore()?.rawOptions?.env ?? options.env ?? process.env;
    if (await isDirectMoodleRoute(address, platform, opRouteCommand, opEnv)) {
      // The network lookup yielded. Recheck for a session opened during it.
      const latest = await helperClient.getStatus();
      assertHelperReady(latest);
      if (latest.activeSession) return acquireAttachLease(latest);
      if (latest.running || helperAbsent(latest)) return null;
    }

    throw new VpnUnavailableError(
      "CIS Moodle に到達しましたが、VPN を介さない経路を確認できませんでした。",
      { reason: "direct_route_unverified", moodle_host: MOODLE_HOST }
    );
  }

  const currentMode = (callOptions) => {
    const explicit = callOptions?.mode ?? callOptions?.vpnMode;
    if (options.pooled) {
      if (explicit !== undefined) {
        return resolveVpnMode({ ...callOptions, mode: explicit, hasHelperClient: Boolean(options.helperClient) });
      }
      return callContext.getStore()?.mode ?? "disabled";
    }
    const merged = {
      ...options,
      ...(callOptions?.env !== undefined ? { env: callOptions.env } : {}),
      ...(callOptions?.runtimeConfig !== undefined ? { runtimeConfig: callOptions.runtimeConfig } : {}),
      ...(explicit !== undefined ? { mode: explicit } : { mode }),
      hasHelperClient: Boolean(options.helperClient),
    };
    return resolveVpnMode(merged);
  };
  async function reachable(opProbe = activeProbe()) {
    try { return Boolean(await opProbe()); } catch { return false; }
  }

  async function retireIfDisabled(config) {
    if (currentMode(config) !== "disabled") return;
    retireSession = true;
    clearIdleTimer();
    if (!activeCount() && !connectPromise && (ownedSession || stopPromise)) {
      const res = await stopHeldSession("mode_change");
      if (["reused_by_other", "session_in_use"].includes(res?.reason) && ownedSession) {
        ownedSession.handle.detach?.();
        clearOwnedSession();
        if (helperInFlightCount === 0) sessionIdleTimeoutMs = null;
        clearIdleTimer();
      }
    }
  }

  async function preflight(config) {
    const vpnMode = currentMode(config);
    if (vpnMode === "disabled" || (vpnMode === "external" && !(await reachable(activeProbe(config))))) {
      retireSession = true;
      clearIdleTimer();
      if (!activeCount() && !connectPromise && ownedSession) await stopHeldSession("mode_change");
      throw moodleUnavailable(vpnMode);
    }
  }

  async function withMoodleFallback(operation, callOptions) {
    const vpnMode = currentMode(callOptions);
    const opProbe = activeProbe(callOptions);
    const opReadCredentials = activeReadCredentials;
    const opResolveCert = activeResolveCert;
    const opRouteCommand = activeRouteCommand();
    const opIdleTimeoutMs = activeIdleTimeout();
    if (vpnMode === "disabled") {
      retireSession = true;
      clearIdleTimer();
      if (!activeCount() && !connectPromise && ownedSession) await stopHeldSession("mode_change");
      throw moodleUnavailable(vpnMode);
    }
    if (vpnMode === "external") {
      retireSession = true;
      clearIdleTimer();
      if (stopPromise) await stopPromise;
      clearIdleTimer();
      externalInFlightCount++;
      try {
        if (!(await reachable(opProbe))) throw moodleUnavailable(vpnMode);
        try {
          return await operation();
        } catch (error) {
          if (isLikelyNetworkError(error) && !(await reachable(opProbe))) throw moodleUnavailable(vpnMode);
          throw error;
        }
      } finally {
        externalInFlightCount--;
        if (activeCount() === 0) {
          if (closing) {
            clearIdleTimer();
            notifyDrainIfIdle();
          } else if (ownedSession) {
            if (retireSession || (sessionIdleTimeoutMs ?? resolvedIdleTimeoutMs) <= 0) {
              await stopHeldSession(retireSession ? "mode_change" : "immediate");
            } else scheduleIdleTimer();
          }
        }
      }
    }
    if (stopPromise) await stopPromise;
    retireSession = false;
    if (!options.helperClient) {
      const socketPath = resolveVpnSocketPath(options);
      if (helperClient?.socketPath !== socketPath) helperClient = createVpnHelperClient({ socketPath });
    }
    helperInFlightCount++;
    if (sessionIdleTimeoutMs === null) {
      sessionIdleTimeoutMs = opIdleTimeoutMs;
    } else {
      sessionIdleTimeoutMs = Math.max(sessionIdleTimeoutMs, opIdleTimeoutMs);
    }
    resolvedIdleTimeoutMs = sessionIdleTimeoutMs;
    try {
      clearIdleTimer();
      return await runHelperOperation(operation, { opProbe, opReadCredentials, opResolveCert, opRouteCommand });
    } finally {
      helperInFlightCount--;
      if (ownedSession) ownedSession.lastUsedAt = now();
      if (!activeCount()) {
        if (closing) {
          clearIdleTimer();
          if (ownedSession && !ownedSession.handle.isAlive()) {
            clearOwnedSession();
            sessionIdleTimeoutMs = null;
          }
          notifyDrainIfIdle();
        } else if (ownedSession) {
          if (ownedSession.retainedForManualLogin && !retireSession) {
            clearIdleTimer();
          } else if (retireSession || (sessionIdleTimeoutMs ?? resolvedIdleTimeoutMs) <= 0) {
            await stopHeldSession(retireSession ? "mode_change" : "immediate");
          } else if (!ownedSession.handle.isAlive()) {
            clearOwnedSession();
            sessionIdleTimeoutMs = null;
            clearIdleTimer();
          } else {
            scheduleIdleTimer();
          }
        } else {
          sessionIdleTimeoutMs = null;
        }
      }
    }
  }

  async function runHelperOperation(operation, { opProbe = activeProbe(), opReadCredentials = activeReadCredentials,
    opResolveCert = activeResolveCert, opRouteCommand = activeRouteCommand() } = {}) {
    // 1. Fast path when we already hold an owned VPN session:
    //    cancel idle timer during execution, refresh lastUsedAt, and reuse without reconnecting.
    const held = ownedSession;
    if (held?.handle.isAlive()) {
      const ts = now();
      held.lastUsedAt = ts;
      const recentlyVerified =
        typeof held.lastVerifiedAt === "number" &&
        ts - held.lastVerifiedAt >= 0 &&
        ts - held.lastVerifiedAt < RECENT_VERIFY_TTL_MS;
      const isReachable = recentlyVerified ? true : await opProbe();
      if (isReachable) {
        await verifyOwnedSession(held);
        if (!recentlyVerified) held.lastVerifiedAt = now();
        try {
          const opRes = await operation();
          held.lastVerifiedAt = now();
          return opRes;
        } catch (err) {
          if (err instanceof UniversityFetchError || !isLikelyNetworkError(err)) {
            throw err;
          }
          if (await opProbe()) {
            throw err;
          }
          // Held session stopped reaching Moodle mid-operation; reconnect once below.
        }
      }
      if (activeCount() === 1) await stopHeldSession("stale");
    } else if (!connectPromise) {
      // 2. Reachability can come from either campus access or an existing tunnel.
      const address = await opProbe();
      if (address) {
        const lease = await leaseForReachableMoodle(address, opRouteCommand);
        try {
          return await operation();
        } catch (err) {
          if (lease || err instanceof UniversityFetchError || !isLikelyNetworkError(err) || await opProbe()) {
            throw err;
          }
          // The direct route stopped reaching Moodle. Try the VPN fallback once.
        } finally {
          lease?.release();
        }
      }
    }

    // 3. Unreachable (or joining an in-flight connection) -> ensure VPN session (single-flight).
    const ensured = await ensureVpnSession({ opProbe, opReadCredentials, opResolveCert });

    const session = ensured.owned ? ownedSession : null;
    if (session) session.lastUsedAt = now();

    const attachLease = ensured.owned ? null : await acquireAttachLease(ensured.status);

    let shouldStopBroken = false;
    try {
      // Skip redundant immediate probe when ensureVpnSession() just verified reachability.
      if (!ensured?.verified && !(await opProbe())) {
        shouldStopBroken = true;
        throw new VpnUnavailableError(
          `VPN接続後も CIS Moodle（${MOODLE_HOST}）に到達できませんでした。${CAMPUS_HINT}`,
          {
            reason: "moodle_unreachable_after_vpn",
            moodle_host: MOODLE_HOST,
          }
        );
      }

      // 4. Retry main Moodle operation ONCE.
      if (ensured.owned) await verifyOwnedSession(session);
      try {
        const opRes = await operation();
        if (session) session.lastVerifiedAt = now();
        return opRes;
      } catch (err) {
        if (err instanceof UniversityFetchError) {
          throw err;
        }
        if (isLikelyNetworkError(err) || !(await opProbe())) {
          shouldStopBroken = true;
          throw new VpnUnavailableError(
            `VPN接続後の再試行中に CIS Moodle（${MOODLE_HOST}）への通信が失敗しました（無操作時の自動切断やネットワーク断の可能性があります）。`,
            {
              reason: "retry_failed",
              moodle_host: MOODLE_HOST,
            }
          );
        }
        throw err;
      }
    } finally {
      attachLease?.release?.();
      if (session && shouldStopBroken) retireSession = true;
    }
  }

  /**
   * Acquire a VPN session specifically for opening the visible manual-login
   * browser. In helper mode an owned tunnel acquired (or already held) here is
   * retained across the normal CLI close() so the browser can reach Moodle
   * while the user signs in; explicit close({ includeManualLogin: true })
   * releases only our own ("university-fetch") session.
   */
  async function acquireForManualLogin(callOptions) {
    const vpnMode = currentMode(callOptions);
    const opProbe = activeProbe(callOptions);
    if (vpnMode === "disabled") {
      retireSession = true;
      clearIdleTimer();
      if (!activeCount() && !connectPromise && ownedSession) {
        await stopHeldSession("mode_change");
      }
      throw moodleUnavailable(vpnMode);
    }
    if (vpnMode === "external") {
      retireSession = true;
      clearIdleTimer();
      if (!activeCount() && !connectPromise && ownedSession) {
        await stopHeldSession("mode_change");
      }
      if (!(await reachable(opProbe))) throw moodleUnavailable(vpnMode);
      return { mode: "external", via: "direct", owned: false, retained: false };
    }

    const opReadCredentials = activeReadCredentials;
    const opResolveCert = activeResolveCert;
    const opIdleTimeoutMs = activeIdleTimeout();

    // Already holding a live owned session: verify and retain it for manual login.
    const held = ownedSession;
    if (held?.handle.isAlive() && (await reachable(opProbe))) {
      await verifyOwnedSession(held);
      const ts = now();
      held.lastUsedAt = ts;
      held.lastVerifiedAt = ts;
      held.retainedForManualLogin = true;
      clearIdleTimer();
      registerManualLoginController();
      return { mode: "helper", via: "helper", owned: true, retained: true };
    }

    // Moodle is already directly reachable (campus LAN, OS VPN, or an
    // existing helper/menubar tunnel). Nothing to acquire or retain here.
    if (await reachable(opProbe)) {
      return { mode: "helper", via: "direct", owned: false, retained: false };
    }

    if (stopPromise) await stopPromise;
    retireSession = false;
    if (!options.helperClient) {
      const socketPath = resolveVpnSocketPath(options);
      if (helperClient?.socketPath !== socketPath) helperClient = createVpnHelperClient({ socketPath });
    }
    helperInFlightCount++;
    if (sessionIdleTimeoutMs === null) {
      sessionIdleTimeoutMs = opIdleTimeoutMs;
    } else {
      sessionIdleTimeoutMs = Math.max(sessionIdleTimeoutMs, opIdleTimeoutMs);
    }
    resolvedIdleTimeoutMs = sessionIdleTimeoutMs;
    try {
      clearIdleTimer();
      if (held?.handle.isAlive() && activeCount() === 1) {
        await stopHeldSession("stale");
      }
      const ensured = await ensureVpnSession({ opProbe, opReadCredentials, opResolveCert });
      if (ensured.owned) {
        const session = ownedSession;
        if (!session) {
          throw new VpnUnavailableError(
            "VPNセッションの所有状態を確認できませんでした。",
            { reason: "ownership_unverified", moodle_host: MOODLE_HOST }
          );
        }
        const ts = now();
        session.lastUsedAt = ts;
        session.lastVerifiedAt = ts;
        session.retainedForManualLogin = true;
        clearIdleTimer();
        registerManualLoginController();
        return { mode: "helper", via: "helper", owned: true, retained: true };
      }
      return { mode: "helper", via: "helper", owned: false, retained: false };
    } finally {
      helperInFlightCount--;
      if (ownedSession) ownedSession.lastUsedAt = now();
      if (!activeCount()) {
        if (closing) {
          clearIdleTimer();
          if (ownedSession && !ownedSession.handle.isAlive()) {
            clearOwnedSession();
            sessionIdleTimeoutMs = null;
          }
          notifyDrainIfIdle();
        } else if (ownedSession) {
          if (ownedSession.retainedForManualLogin) {
            clearIdleTimer();
          } else if (retireSession || (sessionIdleTimeoutMs ?? resolvedIdleTimeoutMs) <= 0) {
            await stopHeldSession(retireSession ? "mode_change" : "immediate");
          } else if (!ownedSession.handle.isAlive()) {
            clearOwnedSession();
            sessionIdleTimeoutMs = null;
            clearIdleTimer();
          } else {
            scheduleIdleTimer();
          }
        } else {
          sessionIdleTimeoutMs = null;
        }
      }
    }
  }

  function releaseManualLoginSession() {
    return close({ includeManualLogin: true });
  }

  async function close(closeOptions = {}) {
    const includeManualLogin = closeOptions?.includeManualLogin === true;
    if (closePromise) {
      const res = await closePromise;
      if (!includeManualLogin) return res;
    }
    clearIdleTimer();
    retireSession = true;
    closing = true;
    const retainManualLogin = !includeManualLogin && ownedSession?.retainedForManualLogin === true;
    if (activeCount() === 0 && !connectPromise && !stopPromise) {
      try {
        if (retainManualLogin && ownedSession?.retainedForManualLogin) {
          return detachRetainedManualLoginSession();
        }
        return await stopHeldSession("close");
      } finally {
        closing = false;
      }
    }
    closePromise = (async () => {
      try {
        while (activeCount() > 0 || connectPromise) {
          if (connectPromise) {
            await connectPromise.catch(() => {});
          }
          if (activeCount() > 0 || connectPromise) {
            await waitForDrain();
          }
        }
        if (stopPromise) {
          const res = await stopPromise;
          clearIdleTimer();
          if (["reused_by_other", "session_in_use"].includes(res?.reason)) {
            if (ownedSession) {
              ownedSession.handle.detach?.();
              clearOwnedSession();
              if (helperInFlightCount === 0) sessionIdleTimeoutMs = null;
            }
            return res;
          }
          if (!ownedSession) return res;
        }
        if (!includeManualLogin && ownedSession?.retainedForManualLogin) {
          return detachRetainedManualLoginSession();
        }
        return await stopHeldSession("close");
      } finally {
        closing = false;
        closePromise = null;
      }
    })();
    return closePromise;
  }

  withMoodleFallback.preflight = preflight;
  withMoodleFallback.retireIfDisabled = retireIfDisabled;
  withMoodleFallback.acquireForManualLogin = acquireForManualLogin;
  withMoodleFallback.close = close;
  withMoodleFallback.releaseManualLoginSession = releaseManualLoginSession;
  withMoodleFallback.getManualLoginVpnSession = getManualLoginVpnSessionInfo;
  const controller = {
    preflight, withMoodleFallback,
    close,
    acquireForManualLogin,
    releaseManualLoginSession,
    getManualLoginVpnSession: getManualLoginVpnSessionInfo,
    getState: () => ({
      hasOwnedSession: Boolean(ownedSession),
      retainedForManualLogin: ownedSession?.retainedForManualLogin === true,
      mode: ownedSession?.mode || null,
      startedAt: ownedSession?.startedAt || null,
      lastUsedAt: ownedSession?.lastUsedAt || null,
      inFlightCount: activeCount(),
      idleTimeoutMs: sessionIdleTimeoutMs ?? resolvedIdleTimeoutMs,
      timerActive: idleTimer !== null,
    }),
    probe: async () => Boolean(await activeProbe()()),
    get helperClient() { return helperClient ??= createVpnHelperClient({ socketPath: resolveVpnSocketPath(options) }); },
  };
  controllerRef = controller;
  controllerBusy.set(controller, () => Boolean(connectPromise || stopPromise || closing));
  return controller;
}

// Probe, mode, callbacks, and retention belong to the call. Only helper endpoint identity determines the pool key.
const callContext = new AsyncLocalStorage();
const controllers = new Map();
const controllerBusy = new WeakMap();
const clientIds = new WeakMap();
let nextClientId = 0;

function controllerFor(options = {}) {
  const { helperClient, platform = process.platform, owner = VPN_OWNER } = options;
  if (helperClient && !clientIds.has(helperClient)) clientIds.set(helperClient, ++nextClientId);
  const socketPath = helperClient?.socketPath ?? resolveVpnSocketPath(options);
  const key = JSON.stringify([socketPath, platform, owner, clientIds.get(helperClient) ?? null]);
  if (!controllers.has(key)) {
    const controller = createMoodleVpnFallback({
      socketPath, helperClient, platform, owner, pooled: true, env: {}, runtimeConfig: {},
      probe: probeMoodleConnection,
    });
    controllers.set(key, { controller, owner, platform });
  }
  return controllers.get(key).controller;
}

function callSettings(options = {}) {
  const mode = resolveVpnMode({ ...options, mode: options.mode ?? options.vpnMode,
    hasHelperClient: Boolean(options.helperClient) });
  const idleTimeoutMs = resolveVpnIdleTimeoutMs(resolveVpnIdleTimeoutConfig(options) ?? DEFAULT_VPN_IDLE_TIMEOUT_MS);
  return {
    mode,
    probe: options.probe,
    readCredentials: options.readCredentials,
    resolveCert: options.resolveCert,
    routeCommand: options.routeCommand,
    idleTimeoutMs,
    rawOptions: options,
  };
}

async function retireDisabledControllers(options = {}) {
  if (isMoodleEnabled({ ...options, mode: options.mode ?? options.vpnMode })) return;
  const targetOwner = options.owner ?? VPN_OWNER;
  const targetPlatform = options.platform ?? process.platform;
  const matching = [];
  for (const entry of controllers.values()) {
    if (entry.owner === targetOwner && entry.platform === targetPlatform) {
      matching.push(entry.controller.withMoodleFallback.retireIfDisabled(options));
    }
  }
  await Promise.all(matching);
}

export async function withMoodleVpnFallback(operation, options = {}) {
  const settings = callSettings(options);
  if (settings.mode === "disabled") {
    await retireDisabledControllers(options);
    throw moodleUnavailable("disabled");
  }
  const controller = controllerFor(options);
  return callContext.run(settings, () => controller.withMoodleFallback(operation));
}

export async function preflightMoodleAccess(options = {}) {
  const settings = callSettings(options);
  if (settings.mode === "disabled") {
    await retireDisabledControllers(options);
    throw moodleUnavailable("disabled");
  }
  const controller = controllerFor(options);
  return callContext.run(settings, () => controller.preflight());
}

export async function acquireMoodleVpnForManualLogin(options = {}) {
  const settings = callSettings(options);
  if (settings.mode === "disabled") {
    await retireDisabledControllers(options);
    throw moodleUnavailable("disabled");
  }
  const controller = controllerFor(options);
  return callContext.run(settings, () => controller.acquireForManualLogin());
}
export function getManualLoginVpnSession(options = {}) {
  return controllerFor(options).getManualLoginVpnSession?.() ?? null;
}
withMoodleVpnFallback.preflight = preflightMoodleAccess;
withMoodleVpnFallback.retireIfDisabled = retireDisabledControllers;
withMoodleVpnFallback.acquireForManualLogin = acquireMoodleVpnForManualLogin;
withMoodleVpnFallback.getManualLoginVpnSession = getManualLoginVpnSession;
withMoodleVpnFallback.releaseManualLoginSession = releaseManualLoginVpnSession;
withMoodleVpnFallback.releaseManualLogin = releaseManualLoginVpnSession;
withMoodleVpnFallback.close = closeMoodleVpnSession;

export function vpnWarning(error) {
  if (error?.code !== "VPN_UNAVAILABLE") return {};
  const { reason, vpn_mode, moodle_host, remediation } = error.details ?? {};
  return { reason, vpn_mode, moodle_host, remediation };
}

export async function closeMoodleVpnSession(closeOptions = {}) {
  const entries = [...controllers.entries()];
  const results = await Promise.all(entries.map(async ([key, entry]) => {
    const result = await entry.controller.close(closeOptions);
    const state = entry.controller.getState();
    if (controllers.get(key) === entry &&
        !state.hasOwnedSession &&
        state.inFlightCount === 0 &&
        !controllerBusy.get(entry.controller)?.()) {
      controllers.delete(key);
    }
    return result;
  }));
  return results.find(result => result.reason !== "no_owned_session") ?? { stopped: false, reason: "no_owned_session" };
}

/**
 * Explicitly release any university-fetch-owned VPN session that was retained
 * for manual browser login. Other clients' sessions are never stopped, and an
 * absent/unconfigured helper is treated as a harmless no-op (browser-stop must
 * still succeed).
 */
export async function releaseManualLoginVpnSession(callOptions = {}) {
  const targets = [...manualLoginControllers];
  const results = [];
  for (const controller of targets) {
    let state = null;
    try {
      state = controller.getState();
    } catch {
      state = null;
    }
    if (!state?.hasOwnedSession || state.retainedForManualLogin !== true) {
      manualLoginControllers.delete(controller);
      continue;
    }
    try {
      const result = await controller.releaseManualLoginSession(callOptions);
      results.push(result);
    } catch (err) {
      results.push({ stopped: false, reason: err?.code || "release_failed" });
    }
    let after = null;
    try {
      after = controller.getState();
    } catch {
      after = null;
    }
    if (!after?.hasOwnedSession) manualLoginControllers.delete(controller);
  }
  return results.find(result => result?.stopped) ?? results[0] ?? { stopped: false, reason: "no_owned_session" };
}

/**
 * Release a manual-login VPN session persisted in another process using the
 * profile-scoped release token. Never falls back to owner-only stopping, and
 * never includes the release token in results or errors.
 */
export async function releasePersistedManualLoginVpnSession({
  owner,
  releaseToken,
  socketPath,
  env,
  runtimeConfig,
  timeoutMs = 3000,
} = {}) {
  if (
    typeof owner !== "string" || !owner.trim() ||
    typeof releaseToken !== "string" || !releaseToken ||
    typeof socketPath !== "string" || !socketPath.trim()
  ) {
    return { stopped: false, reason: "invalid_marker" };
  }
  let res;
  try {
    res = await sendSingleHelperCommand(
      socketPath,
      { type: "stop_owned", owner, release_token: releaseToken },
      { timeoutMs }
    );
  } catch (err) {
    const code = typeof err?.code === "string" ? err.code : null;
    return {
      stopped: false,
      reason: ["ENOENT", "ECONNREFUSED"].includes(code) ? "helper_unavailable" : "helper_unreachable",
      ...(code ? { code } : {}),
    };
  }
  if (res?.type === "stopped" && res.ok === true) {
    return res.wasRunning === true
      ? { stopped: true, reason: "stopped" }
      : { stopped: false, reason: "already_disconnected" };
  }
  if (res?.type === "error") {
    if (res.code === "NOT_OWNER") return { stopped: false, reason: "not_owner" };
    if (res.code === "SESSION_IN_USE") return { stopped: false, reason: "session_in_use" };
    if (res.code === "OTHER_CLIENTS_ACTIVE") return { stopped: false, reason: "other_clients_active" };
    if (res.code === "FORBIDDEN") return { stopped: false, reason: "forbidden" };
    return { stopped: false, reason: "stop_failed" };
  }
  return { stopped: false, reason: "unexpected_response" };
}

export function getMoodleVpnState() {
  return controllerFor().getState();
}
