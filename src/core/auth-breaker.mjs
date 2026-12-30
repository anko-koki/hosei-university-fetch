import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { resolveAuthCircuitBreakerConfig, resolveConfigDir } from "./runtime-config.mjs";
import { isRepoConfigPath } from "./path-guard.mjs";
import { AuthCircuitOpenError, UniversityFetchError } from "./schema.mjs";

export { DEFAULT_AUTH_CB_THRESHOLD, DEFAULT_AUTH_CB_COOLDOWN_SECONDS } from "./runtime-config.mjs";
const LOCK_WAIT_MS = 5000;
const ATTEMPT_TIMEOUT_MS = 120_000;
const lockWait = new Int32Array(new SharedArrayBuffer(4));
const TRACKED_SOURCES = ["webclass", "moodle"];

function emptySourceState() {
  return {
    consecutive_failures: 0,
    open_until_ms: null,
    last_failure_at: null,
    last_failure_reason: null,
  };
}

/**
 * Create a file-backed authentication failure circuit breaker (per LMS source)
 * to protect university SSO / Moodle accounts from lockouts on repeated failures.
 */
export function createAuthCircuitBreaker({
  statePath,
  runtimeConfig,
  threshold,
  cooldownSeconds,
  now = () => Date.now(),
  env = process.env,
} = {}) {
  function resolveOptions() {
    const { threshold: resolvedThreshold, cooldownSeconds: resolvedCooldownSec } =
      resolveAuthCircuitBreakerConfig({ threshold, cooldownSeconds, env, runtimeConfig });
    const resolvedPath = path.resolve(
      statePath ||
      path.join(resolveConfigDir(env), "auth-circuit-breaker.json")
    );
    const lockPath = `${resolvedPath}.lock`;
    for (const [label, targetPath] of [["state", resolvedPath], ["lock", lockPath]]) {
      if (isRepoConfigPath(targetPath)) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `CONFIG_PATH_PROTECTED: Refusing to use the authentication circuit breaker ${label} path inside repository config/.`
        );
      }
    }
    return {
      threshold: resolvedThreshold,
      cooldownMs: resolvedCooldownSec * 1000,
      cooldownSeconds: resolvedCooldownSec,
      statePath: resolvedPath,
      lockPath,
    };
  }

  function loadState(filePath) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { version: 1, sources: {} };
      throw error;
    }
    const parsed = JSON.parse(raw);
    if (!parsed?.sources || typeof parsed.sources !== "object" || Array.isArray(parsed.sources)) {
      throw new Error("Invalid authentication circuit state");
    }
    return parsed;
  }

  function saveState(filePath, state) {
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", {
        mode: 0o600, flag: "wx", flush: true,
      });
      fs.renameSync(tmpPath, filePath);
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  }

  function storageError(source) {
    return new AuthCircuitOpenError(source,
      `${source} の認証保護状態を読み書きできないため、自動ログインを停止しました。`,
      { reason: "state_unavailable" });
  }

  function update(source, mutate) {
    const opts = resolveOptions();
    const lockPath = opts.lockPath;
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      const deadline = performance.now() + LOCK_WAIT_MS;
      for (;;) {
        try {
          fs.mkdirSync(lockPath, { mode: 0o700 });
          break;
        } catch (error) {
          if (error.code !== "EEXIST" || performance.now() >= deadline) throw error;
          Atomics.wait(lockWait, 0, 0, 10);
        }
      }
      try {
        const state = loadState(opts.statePath);
        const result = mutate(state, opts, now());
        saveState(opts.statePath, state);
        return result;
      } finally {
        fs.rmdirSync(lockPath);
      }
    } catch (error) {
      if (error instanceof AuthCircuitOpenError) throw error;
      throw storageError(source);
    }
  }

  function normalizeEntry(raw, currentNow) {
    const entry = {
      ...emptySourceState(),
      ...(raw && typeof raw === "object" ? raw : {}),
    };
    if (typeof entry.open_until_ms === "number" && currentNow >= entry.open_until_ms) {
      entry.open_until_ms = null;
      entry.consecutive_failures = 0;
    }
    if (entry.pending_attempt?.expires_at_ms <= currentNow) delete entry.pending_attempt;
    return entry;
  }

  function getSourceStatus(source, state, opts, currentNow) {
    const entry = normalizeEntry(state.sources[source], currentNow);
    const isOpen = typeof entry.open_until_ms === "number" && currentNow < entry.open_until_ms;
    const remainingSeconds = isOpen
      ? Math.max(1, Math.ceil((entry.open_until_ms - currentNow) / 1000))
      : 0;
    return {
      open: isOpen,
      consecutive_failures: entry.consecutive_failures,
      threshold: opts.threshold,
      cooldown_seconds: opts.cooldownSeconds,
      open_until: isOpen ? new Date(entry.open_until_ms).toISOString() : null,
      remaining_seconds: remainingSeconds,
      last_failure_reason: entry.last_failure_reason || null,
    };
  }

  function checkAllowed(source, state, opts, currentNow) {
    const status = getSourceStatus(source, state, opts, currentNow);
    if (status.open) {
      throw new AuthCircuitOpenError(
        source,
        `${source} の自動ログイン失敗が連続したため、アカウントロック防止のサーキットブレーカーが作動中です（残り ${status.remaining_seconds} 秒）。設定済みの認証情報（または専用ブラウザのログイン状態）を確認してから再試行してください。`,
        status
      );
    }
    const entry = normalizeEntry(state.sources[source], currentNow);
    if (entry.pending_attempt) {
      throw new AuthCircuitOpenError(source, `${source} の自動ログインは実行中です。`,
        { reason: "attempt_in_progress" });
    }
    return entry;
  }

  function assertAllowed(source) {
    const opts = resolveOptions();
    let state;
    try {
      state = loadState(opts.statePath);
    } catch {
      throw storageError(source);
    }
    checkAllowed(source, state, opts, now());
  }

  function addFailure(entry, reason, opts, currentNow) {
    entry.consecutive_failures += 1;
    entry.last_failure_at = new Date(currentNow).toISOString();
    entry.last_failure_reason = String(reason || "login_failed");
    if (entry.consecutive_failures >= opts.threshold) {
      entry.open_until_ms = currentNow + opts.cooldownMs;
    }
  }

  function recordFailure(source, reason = "login_failed") {
    return update(source, (state, opts, currentNow) => {
      const entry = normalizeEntry(state.sources[source], currentNow);
      addFailure(entry, reason, opts, currentNow);
      state.sources[source] = entry;
      return getSourceStatus(source, state, opts, currentNow);
    });
  }

  function recordSuccess(source) {
    update(source, (state, _opts, currentNow) => {
      if (!normalizeEntry(state.sources[source], currentNow).pending_attempt) {
        state.sources[source] = emptySourceState();
      }
    });
  }

  function beginAttempt(source) {
    const id = randomUUID();
    update(source, (state, opts, currentNow) => {
      const entry = checkAllowed(source, state, opts, currentNow);
      // Charge the attempt before submitting credentials. A process exit or an
      // unrecordable result leaves the original charge intact on disk.
      addFailure(entry, "login_outcome_unknown", opts, currentNow);
      entry.pending_attempt = { id, expires_at_ms: currentNow + ATTEMPT_TIMEOUT_MS };
      state.sources[source] = entry;
    });
    return (failureReason) => update(source, (state) => {
      const entry = state.sources[source];
      if (entry?.pending_attempt?.id !== id) return;
      if (failureReason) {
        delete entry.pending_attempt;
        entry.last_failure_reason = failureReason;
      } else {
        state.sources[source] = emptySourceState();
      }
    });
  }

  function getStatus(source) {
    const opts = resolveOptions();
    const currentNow = now();
    let state;
    try {
      state = loadState(opts.statePath);
    } catch {
      throw storageError(source);
    }
    if (source) {
      return getSourceStatus(source, state, opts, currentNow);
    }
    const result = {};
    for (const src of TRACKED_SOURCES) {
      result[src] = getSourceStatus(src, state, opts, currentNow);
    }
    return result;
  }

  return {
    assertAllowed,
    recordFailure,
    recordSuccess,
    beginAttempt,
    getStatus,
  };
}

const defaultAuthBreaker = createAuthCircuitBreaker();

export function assertAuthAllowed(source, config) {
  return (config ? createAuthCircuitBreaker(config) : defaultAuthBreaker).assertAllowed(source);
}

export function beginAuthAttempt(source, config) {
  return (config ? createAuthCircuitBreaker(config) : defaultAuthBreaker).beginAttempt(source);
}

export function recordAuthFailure(source, reason) {
  return defaultAuthBreaker.recordFailure(source, reason);
}

export function recordAuthSuccess(source) {
  return defaultAuthBreaker.recordSuccess(source);
}

export function getAuthCircuitStatus(source) {
  return defaultAuthBreaker.getStatus(source);
}
