import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";

import {
  DedicatedBrowser,
  openManualLoginBrowser,
  stopDedicatedBrowser,
} from "../src/browser/context.mjs";
import {
  MOODLE_HOST,
  VPN_OWNER,
  acquireMoodleVpnForManualLogin,
  closeMoodleVpnSession,
} from "../src/core/vpn.mjs";

const TEST_BROWSER_OPTIONS = Object.freeze({
  useMockKeychain: true,
  headlessLaunch: true,
  timeoutMs: 10_000,
});

const REAL_CONNECT_OVER_CDP = chromium.connectOverCDP.bind(chromium);

async function getFreePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function cdpAlive(port) {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    return resp.ok;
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

function killProcessTree(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid < 2) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
    } catch {
      // fall back to signaling the process directly
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // already exited
  }
}

function makeCleanEnv(configDir, extra = {}) {
  const env = { ...process.env };
  for (const key of [
    "DEBUG",
    "NODE_DEBUG",
    "UNIVERSITY_FETCH_BROWSER_TRANSPORT",
    "UNIVERSITY_FETCH_RUNTIME_CONFIG",
    "HOPPI_VPN_SOCKET_PATH",
    "UNIVERSITY_FETCH_VPN_SOCKET_PATH",
    "UNIVERSITY_FETCH_VPN_MODE",
  ]) {
    delete env[key];
  }
  env.UNIVERSITY_FETCH_CONFIG_DIR = configDir;
  return { ...env, ...extra };
}

function readMarker(profileDir, name) {
  try {
    return fs.readFileSync(path.join(profileDir, name), "utf8");
  } catch {
    return null;
  }
}

function readVpnMarker(profileDir) {
  const raw = readMarker(profileDir, ".manual-login-vpn.json");
  return raw === null ? null : JSON.parse(raw);
}

async function cleanupDedicatedProfile(profileDir, { port, env } = {}) {
  const pidMarker = path.join(profileDir, ".university-fetch-browser.pid");
  let pid = null;
  try {
    const parsed = Number(fs.readFileSync(pidMarker, "utf8").trim());
    if (Number.isSafeInteger(parsed) && parsed > 1) pid = parsed;
  } catch {
    // no marker
  }
  if (port !== undefined) {
    await stopDedicatedBrowser({
      profileDir,
      port,
      env,
      runtimeConfig: {},
      releaseManualLoginVpn: false,
    }).catch(() => {});
  }
  if (pid !== null && isProcessAlive(pid)) {
    killProcessTree(pid, "SIGTERM");
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (isProcessAlive(pid)) killProcessTree(pid, "SIGKILL");
  }
}

function makeOwnedVpnFallback({ token, closeImpl }) {
  const releaseToken = token ?? `uf-p15r3-secret-${crypto.randomBytes(12).toString("hex")}`;
  const state = {
    releaseToken,
    acquireCalls: 0,
    closeCalls: 0,
    closeArgs: [],
    socketPath: `/tmp/uf-p15r3-nonexistent-${process.pid}-${crypto.randomBytes(4).toString("hex")}.sock`,
  };
  const fallback = async () => "not-used";
  fallback.preflight = async () => ({
    mode: "helper",
    via: "direct",
    owned: false,
    retained: false,
  });
  fallback.retireIfDisabled = async () => {};
  fallback.acquireForManualLogin = async () => {
    state.acquireCalls++;
    return { mode: "helper", via: "helper", owned: true, retained: true };
  };
  fallback.getManualLoginVpnSession = () => ({
    owner: VPN_OWNER,
    releaseToken: state.releaseToken,
    socketPath: state.socketPath,
    sessionId: "sess-P15R3-F2",
  });
  fallback.close = async (options) => {
    state.closeCalls++;
    state.closeArgs.push(options);
    if (closeImpl) return await closeImpl({ options, state });
    return { stopped: true };
  };
  return { fallback, state };
}

function makeOwnedFalseVpnFallback() {
  const fallback = async () => "not-used";
  fallback.preflight = async () => ({
    mode: "helper",
    via: "direct",
    owned: false,
    retained: false,
  });
  fallback.retireIfDisabled = async () => {};
  fallback.acquireForManualLogin = async () => ({
    mode: "helper",
    via: "direct",
    owned: false,
    retained: false,
  });
  fallback.getManualLoginVpnSession = () => null;
  fallback.close = async () => ({ stopped: false, reason: "no_owned_session" });
  return fallback;
}

function createStatefulVpnHelper(socketPath, flagFile, { onStopOwned } = {}) {
  const state = {
    session: null,
    startRequests: [],
    stopRequests: [],
    sockets: new Set(),
  };
  const writeFlag = () => {
    if (state.session) fs.writeFileSync(flagFile, state.session.owner, { mode: 0o600 });
    else fs.rmSync(flagFile, { force: true });
  };
  writeFlag();
  const send = (socket, payload) => {
    if (socket.destroyed) return;
    try {
      socket.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // connection closed
    }
  };
  const respondStop = ({ socket, msg, startedToken }) => {
    const session = state.session;
    if (!session) {
      send(socket, { type: "stopped", ok: true, wasRunning: false, state: "disconnected" });
      return;
    }
    const sameStart = startedToken !== null && startedToken === session.release_token;
    const token = msg.release_token;
    const tokenMatches =
      typeof token === "string" &&
      token.length > 0 &&
      token.length === session.release_token.length &&
      crypto.timingSafeEqual(Buffer.from(token), Buffer.from(session.release_token));
    const ownerMatches = msg.owner === session.owner;
    if (!(sameStart || (tokenMatches && ownerMatches))) {
      send(socket, {
        type: "error",
        code: "NOT_OWNER",
        message: "Use the connection that started this session.",
      });
      return;
    }
    state.session = null;
    writeFlag();
    send(socket, { type: "stopped", ok: true, wasRunning: true, state: "disconnected" });
  };
  const server = net.createServer((socket) => {
    state.sockets.add(socket);
    let buffer = "";
    let startedToken = null;
    socket.on("error", () => {});
    socket.on("close", () => state.sockets.delete(socket));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.type === "status") {
          send(socket, {
            type: "status",
            version: "1.2.2",
            capabilities: ["stop_owned", "attach", "vault_credentials"],
            state: state.session ? "connected" : "disconnected",
            running: Boolean(state.session),
            cleanupFailed: false,
            host: "sslvpn.hosei.ac.jp",
            port: 443,
            pid: state.session ? 4242 : null,
            owner: state.session?.owner ?? null,
            clients: state.session ? [state.session.owner] : [],
            startedAt: state.session?.started_at ?? null,
            moodleReachable: state.session ? true : null,
            moodleCheckedAt: null,
            lastError: null,
            recentLogs: [],
            circuitBreaker: { open: false },
          });
        } else if (msg?.type === "start") {
          state.startRequests.push({ owner: msg.owner, mode: msg.mode });
          if (state.session) {
            send(socket, {
              type: "error",
              code: "SESSION_ACTIVE",
              message: "Another VPN session is active.",
              owner: state.session.owner,
            });
            continue;
          }
          const token = crypto.randomBytes(24).toString("base64url");
          state.session = {
            owner: typeof msg.owner === "string" && msg.owner ? msg.owner : VPN_OWNER,
            release_token: token,
            started_at: new Date().toISOString(),
          };
          startedToken = token;
          writeFlag();
          send(socket, { type: "started", release_token: token });
          send(socket, { type: "log", line: "INFO:   Tunnel is up and running." });
        } else if (msg?.type === "attach") {
          send(socket, { type: "attached", client: "lease:mock" });
        } else if (msg?.type === "stop_owned" || msg?.type === "stop") {
          const sameStartConnection =
            startedToken !== null && startedToken === state.session?.release_token;
          const request = {
            owner: msg.owner,
            release_token: msg.release_token,
            same_start_connection: sameStartConnection,
          };
          state.stopRequests.push(request);
          if (onStopOwned) {
            onStopOwned({
              socket,
              msg,
              state,
              startedToken,
              request,
              respondStop: () => respondStop({ socket, msg, startedToken }),
            });
          } else {
            respondStop({ socket, msg, startedToken });
          }
        } else {
          send(socket, {
            type: "error",
            code: "UNKNOWN_COMMAND",
            message: "Unknown command.",
          });
        }
      }
    });
  });
  return {
    state,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
    },
    setSession(owner, releaseToken) {
      state.session = {
        owner,
        release_token: releaseToken,
        started_at: new Date().toISOString(),
      };
      writeFlag();
    },
    async close() {
      for (const socket of state.sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(socketPath, { force: true });
    },
  };
}

function createMockVpnSocketHelper(socketPath) {
  const state = {
    stopRequests: [],
    sockets: new Set(),
    onStop: null,
  };
  const server = net.createServer((socket) => {
    state.sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => state.sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.type === "stop_owned") {
          state.stopRequests.push(msg);
          if (state.onStop) {
            state.onStop({ socket, msg, state });
          } else {
            socket.write(
              `${JSON.stringify({ type: "stopped", ok: true, wasRunning: true, state: "disconnected" })}\n`
            );
          }
        } else if (msg?.type === "status") {
          socket.write(
            `${JSON.stringify({
              type: "status",
              version: "1.2.2",
              capabilities: ["stop_owned"],
              running: true,
              activeSession: true,
              owner: VPN_OWNER,
            })}\n`
          );
        } else {
          socket.write(
            `${JSON.stringify({ type: "error", code: "UNKNOWN_COMMAND", message: "Unknown command." })}\n`
          );
        }
      }
    });
  });
  return {
    state,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
    },
    async close() {
      for (const socket of state.sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(socketPath, { force: true });
    },
  };
}

test(
  "P15R3-F1: DedicatedBrowser.launch transitions a live browser recorded on the previous port and preserves cookies",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f1-port-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const portA = await getFreePort();
    let portB = await getFreePort();
    while (portB === portA) portB = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port: portA, env });
        await cleanupDedicatedProfile(profileDir, { port: portB, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operationA = await DedicatedBrowser.launch({
      profileDir,
      port: portA,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    const cookieValue = "session-cookie-p15r3-f1";
    try {
      await operationA._context.addCookies([
        { url: `https://${MOODLE_HOST}`, name: "UF_P15R3_PORT_SESSION", value: cookieValue },
      ]);
    } finally {
      await operationA.close();
    }
    const pidA = Number(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
    );
    assert.equal(await cdpAlive(portA), true);
    assert.equal(
      Number(fs.readFileSync(path.join(profileDir, ".university-fetch-browser.port"), "utf8").trim()),
      portA
    );

    const operationB = await DedicatedBrowser.launch({
      profileDir,
      port: portB,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    try {
      assert.equal(operationB.port, portB);
      assert.equal(await cdpAlive(portB), true, "replacement browser must listen on the configured port");
      assert.equal(await cdpAlive(portA), false, "recorded old-port browser must be stopped during handoff");
      assert.equal(isProcessAlive(pidA), false);
      const pidB = Number(
        fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
      );
      assert.notEqual(pidB, pidA);
      assert.equal(
        Number(fs.readFileSync(path.join(profileDir, ".university-fetch-browser.port"), "utf8").trim()),
        portB
      );
      const cookies = await operationB._context.cookies();
      const migrated = cookies.find((cookie) => cookie.name === "UF_P15R3_PORT_SESSION");
      assert.ok(migrated, "session cookie must survive the port transition");
      assert.equal(migrated.value, cookieValue);
    } finally {
      await operationB.close();
    }

    const stopped = await stopDedicatedBrowser({
      profileDir,
      port: portB,
      env,
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(await cdpAlive(portB), false);
    for (const marker of [
      ".university-fetch-browser.pid",
      ".university-fetch-browser.mode",
      ".university-fetch-browser.port",
      ".university-fetch-browser.identity",
    ]) {
      assert.equal(fs.existsSync(path.join(profileDir, marker)), false, `${marker} must be removed`);
    }
  }
);

test(
  "P15R3-F1: failed launch on a new configured port preserves the previously recorded browser and markers",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f1-fail-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const portA = await getFreePort();
    let portB = await getFreePort();
    while (portB === portA) portB = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port: portA, env });
        await cleanupDedicatedProfile(profileDir, { port: portB, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operationA = await DedicatedBrowser.launch({
      profileDir,
      port: portA,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    await operationA.close();
    const pidA = Number(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
    );
    const markers = [
      ".university-fetch-browser.pid",
      ".university-fetch-browser.mode",
      ".university-fetch-browser.port",
      ".university-fetch-browser.identity",
    ];
    const before = Object.fromEntries(
      markers.map((name) => [name, readMarker(profileDir, name)])
    );
    assert.notEqual(before[".university-fetch-browser.pid"], null);
    assert.equal(before[".university-fetch-browser.port"], String(portA));

    // Occupy the new port with a non-CDP listener so the launch fails before
    // touching the verified browser recorded on port A.
    const blockerSockets = new Set();
    const blocker = net.createServer((socket) => {
      blockerSockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => blockerSockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(portB, "127.0.0.1", resolve);
    });
    const closeBlocker = async () => {
      for (const socket of blockerSockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => {
        try {
          blocker.close(() => resolve());
        } catch {
          resolve();
        }
      });
    };
    t.after(closeBlocker);

    await assert.rejects(
      () =>
        DedicatedBrowser.launch({
          profileDir,
          port: portB,
          env,
          runtimeConfig: {},
          ...TEST_BROWSER_OPTIONS,
        }),
      (err) => err.code === "BROWSER_CONNECTION_ERROR" && err.details?.reason === "port_in_use"
    );

    assert.equal(await cdpAlive(portA), true, "existing browser on recorded port must remain running");
    assert.equal(isProcessAlive(pidA), true);
    for (const name of markers) {
      assert.equal(readMarker(profileDir, name), before[name], `${name} must be preserved`);
    }

    await closeBlocker();
    const stopped = await stopDedicatedBrowser({
      profileDir,
      port: portB,
      env,
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true, "browser-stop must still stop the recorded browser");
    assert.equal(await cdpAlive(portA), false);
    assert.equal(isProcessAlive(pidA), false);
    for (const name of markers) {
      assert.equal(readMarker(profileDir, name), null, `${name} must be removed after stop`);
    }
  }
);

test(
  "P15R3-F1: missing-executable launch failure preserves the recorded browser and browser-stop still stops it",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f1-exe-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const portA = await getFreePort();
    let portB = await getFreePort();
    while (portB === portA) portB = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port: portA, env });
        await cleanupDedicatedProfile(profileDir, { port: portB, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operationA = await DedicatedBrowser.launch({
      profileDir,
      port: portA,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    await operationA.close();
    const pidA = Number(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
    );
    const markers = [
      ".university-fetch-browser.pid",
      ".university-fetch-browser.mode",
      ".university-fetch-browser.port",
      ".university-fetch-browser.identity",
    ];
    const before = Object.fromEntries(
      markers.map((name) => [name, readMarker(profileDir, name)])
    );

    const executablePathMock = t.mock.method(
      chromium,
      "executablePath",
      () => path.join(root, "missing-chromium")
    );
    await assert.rejects(
      () =>
        DedicatedBrowser.launch({
          profileDir,
          port: portB,
          env,
          runtimeConfig: {},
          ...TEST_BROWSER_OPTIONS,
        }),
      (err) =>
        err.code === "BROWSER_CONNECTION_ERROR" &&
        err.details?.reason === "chromium_not_installed" &&
        /npx playwright install chromium/.test(String(err.details?.remediation || ""))
    );

    assert.equal(await cdpAlive(portA), true);
    assert.equal(isProcessAlive(pidA), true);
    for (const name of markers) {
      assert.equal(readMarker(profileDir, name), before[name], `${name} must be preserved`);
    }

    // stopDedicatedBrowser verifies the recorded process executable positively;
    // restore the real Playwright executable path before calling browser-stop.
    executablePathMock.mock.restore();

    const stopped = await stopDedicatedBrowser({
      profileDir,
      port: portB,
      env,
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(await cdpAlive(portA), false);
    assert.equal(isProcessAlive(pidA), false);
    for (const name of markers) {
      assert.equal(readMarker(profileDir, name), null, `${name} must be removed after stop`);
    }
  }
);

test(
  "P15R3-F2: failed manual login retains the VPN marker and reports a sanitized cleanup warning on retryable release",
  { timeout: 60_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f2-retry-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const { fallback, state } = makeOwnedVpnFallback({
      closeImpl: async () => ({ stopped: false, reason: "other_clients_active" }),
    });
    t.mock.method(chromium, "executablePath", () => path.join(root, "missing-chromium"));

    let caught = null;
    try {
      await openManualLoginBrowser({
        source: "moodle",
        profileDir,
        port,
        env,
        runtimeConfig: { vpn: { mode: "helper" } },
        vpnMode: "helper",
        vpnFallback: fallback,
        ...TEST_BROWSER_OPTIONS,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "browser launch must fail");
    assert.equal(caught.code, "BROWSER_LAUNCH_ERROR");
    assert.equal(state.acquireCalls, 1);
    assert.equal(state.closeCalls, 1, "VPN release must be attempted before marker cleanup");
    assert.equal(state.closeArgs[0]?.includeManualLogin, true);

    const marker = readVpnMarker(profileDir);
    assert.ok(marker, "release marker must be retained for retryable cleanup");
    assert.equal(marker.version, 1);
    assert.equal(marker.owner, VPN_OWNER);
    assert.equal(marker.release_token, state.releaseToken);
    assert.equal(marker.session_id, "sess-P15R3-F2");
    assert.equal(typeof marker.marker_id, "string");
    assert.ok(marker.marker_id.length >= 16);
    assert.equal(Number.isNaN(Date.parse(marker.created_at)), false);

    const warnings = caught.details?.warnings ?? caught.warnings ?? [];
    const pending = warnings.find((warning) => warning.code === "VPN_CLEANUP_PENDING");
    assert.ok(pending, "retryable cleanup must surface a warning");
    assert.equal(pending.reason, "other_clients_active");
    assert.equal(pending.retryable, true);
    assert.equal(caught.details?.vpn_cleanup_pending, true);
    const payload = JSON.stringify(caught.toJSON());
    assert.equal(payload.includes(state.releaseToken), false, "release token must never leak");
    assert.equal(payload.includes("release_token"), false);
    assert.equal(fs.existsSync(path.join(profileDir, ".manual-login-vpn.lock")), false);
  }
);

test(
  "P15R3-F2: failed manual login removes the VPN marker only after a terminal release response",
  { timeout: 60_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f2-term-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(chromium, "executablePath", () => path.join(root, "missing-chromium"));

    for (const [label, closeImpl] of [
      ["stopped", async () => ({ stopped: true })],
      ["released", async () => ({ stopped: false, reason: "released" })],
      ["already_released", async () => ({ stopped: false, reason: "already_released" })],
    ]) {
      const dir = path.join(root, `profile-${label}`);
      const { fallback } = makeOwnedVpnFallback({ closeImpl });
      let caught = null;
      try {
        await openManualLoginBrowser({
          source: "moodle",
          profileDir: dir,
          port,
          env,
          runtimeConfig: { vpn: { mode: "helper" } },
          vpnMode: "helper",
          vpnFallback: fallback,
          ...TEST_BROWSER_OPTIONS,
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, `${label}: launch must fail`);
      assert.equal(
        fs.existsSync(path.join(dir, ".manual-login-vpn.json")),
        false,
        `${label}: marker must be removed after terminal release`
      );
      const warnings = caught.details?.warnings ?? [];
      assert.equal(
        warnings.some((warning) => warning.code === "VPN_CLEANUP_PENDING"),
        false,
        `${label}: terminal release must not leave a pending warning`
      );
    }
  }
);

test(
  "P15R3-F2: helper transport timeout keeps the VPN marker and never leaks the release token in warnings",
  { timeout: 60_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f2-timeout-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(chromium, "executablePath", () => path.join(root, "missing-chromium"));

    const { fallback, state } = makeOwnedVpnFallback({
      closeImpl: async ({ state: vpnState }) => {
        const err = new Error(`helper timeout while releasing ${vpnState.releaseToken}`);
        err.code = "ETIMEDOUT";
        throw err;
      },
    });

    let caught = null;
    try {
      await openManualLoginBrowser({
        source: "moodle",
        profileDir,
        port,
        env,
        runtimeConfig: { vpn: { mode: "helper" } },
        vpnMode: "helper",
        vpnFallback: fallback,
        ...TEST_BROWSER_OPTIONS,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.code, "BROWSER_LAUNCH_ERROR");
    const marker = readVpnMarker(profileDir);
    assert.ok(marker, "marker must be retained when release transport fails");
    assert.equal(marker.release_token, state.releaseToken);
    const warnings = caught.details?.warnings ?? caught.warnings ?? [];
    const pending = warnings.find((warning) => warning.code === "VPN_CLEANUP_PENDING");
    assert.ok(pending);
    assert.equal(pending.reason, "etimedout");
    assert.equal(pending.retryable, true);
    const payload = JSON.stringify(caught.toJSON());
    assert.equal(payload.includes(state.releaseToken), false);
    assert.equal(payload.includes("helper timeout while releasing"), false);
  }
);

test(
  "P15R3-F3: delayed browser-stop VPN release does not remove a newer login's marker",
  { timeout: 60_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f3-race-")));
    const profileDir = path.join(root, "profile");
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    const socketPath = path.join(root, "helper.sock");
    const helper = createMockVpnSocketHelper(socketPath);
    await helper.listen();
    t.after(async () => {
      await helper.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    });

    const oldToken = `old-release-token-${crypto.randomBytes(10).toString("hex")}`;
    const newToken = `new-release-token-${crypto.randomBytes(10).toString("hex")}`;
    const markerPath = path.join(profileDir, ".manual-login-vpn.json");
    const oldMarker = {
      version: 1,
      owner: VPN_OWNER,
      release_token: oldToken,
      socket_path: socketPath,
      marker_id: "old-marker-id",
      session_id: "old-session-id",
      created_at: "2026-01-01T00:00:00.000Z",
    };
    fs.writeFileSync(markerPath, `${JSON.stringify(oldMarker)}\n`, { mode: 0o600 });

    const stopReceived = Promise.withResolvers();
    let respond = null;
    helper.state.onStop = ({ socket, state }) => {
      respond = () => {
        try {
          state.sockets.add(socket);
          socket.write(
            `${JSON.stringify({ type: "stopped", ok: true, wasRunning: true, state: "disconnected" })}\n`
          );
        } catch {
          // ignore
        }
      };
      stopReceived.resolve();
    };

    const stopPromise = stopDedicatedBrowser({
      profileDir,
      port,
      env,
      runtimeConfig: {},
    });
    await stopReceived.promise;
    assert.equal(helper.state.stopRequests.length, 1);
    assert.equal(helper.state.stopRequests[0].release_token, oldToken);

    const newMarker = {
      version: 1,
      owner: VPN_OWNER,
      release_token: newToken,
      socket_path: socketPath,
      marker_id: "new-marker-id",
      session_id: "new-session-id",
      created_at: "2026-01-01T00:01:00.000Z",
    };
    fs.writeFileSync(markerPath, `${JSON.stringify(newMarker)}\n`, { mode: 0o600 });
    respond();
    const stopped = await stopPromise;
    assert.equal(stopped.ok, true);

    const after = readVpnMarker(profileDir);
    assert.ok(after, "newer login marker must remain intact after delayed release completes");
    assert.equal(after.release_token, newToken);
    assert.equal(after.marker_id, "new-marker-id");
    assert.equal(after.session_id, "new-session-id");
  }
);

test(
  "P15R3-F3: VPN marker lock refuses symlinks/non-regular files and leaves markers untouched",
  { timeout: 30_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f3-lock-")));
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    for (const kind of ["symlink", "directory"]) {
      const profileDir = path.join(root, `profile-${kind}`);
      fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      const sentinel = path.join(root, `sentinel-${kind}`);
      fs.writeFileSync(sentinel, "sentinel-lock-content\n", { mode: 0o644 });
      const lockPath = path.join(profileDir, ".manual-login-vpn.lock");
      if (kind === "symlink") fs.symlinkSync(sentinel, lockPath);
      else fs.mkdirSync(lockPath, { mode: 0o700 });
      const markerPath = path.join(profileDir, ".manual-login-vpn.json");
      const token = `lock-safety-${kind}`;
      const markerRaw = `${JSON.stringify({
        version: 1,
        owner: VPN_OWNER,
        release_token: token,
        socket_path: path.join(root, "unused.sock"),
        marker_id: `marker-${kind}`,
        created_at: "2026-01-01T00:00:00.000Z",
      })}\n`;
      fs.writeFileSync(markerPath, markerRaw, { mode: 0o600 });

      await assert.rejects(
        () =>
          stopDedicatedBrowser({
            profileDir,
            port,
            env,
            runtimeConfig: {},
          }),
        (err) => err.code === "INVALID_ARGUMENT" && /symlink|non-regular/i.test(err.message)
      );
      assert.equal(fs.readFileSync(markerPath, "utf8"), markerRaw);
      assert.equal(fs.existsSync(sentinel), true);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "sentinel-lock-content\n");
    }
  }
);

test(
  "P15R3-F5: cookie capture failure preserves the running headless browser and retains VPN release capability",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f5-login-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operation = await DedicatedBrowser.launch({
      profileDir,
      port,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    const cookieValue = "session-cookie-p15r3-f5";
    try {
      await operation._context.addCookies([
        { url: `https://${MOODLE_HOST}`, name: "UF_P15R3_F5_SESSION", value: cookieValue },
      ]);
    } finally {
      await operation.close();
    }
    const pidBefore = readMarker(profileDir, ".university-fetch-browser.pid");
    const modeBefore = readMarker(profileDir, ".university-fetch-browser.mode");
    assert.equal(modeBefore.trim(), "headless");
    assert.equal(await cdpAlive(port), true);

    t.mock.method(chromium, "connectOverCDP", async () => {
      const err = new Error("capture connect timeout");
      err.name = "TimeoutError";
      throw err;
    });
    const { fallback, state } = makeOwnedVpnFallback({
      closeImpl: async () => ({ stopped: false, reason: "other_clients_active" }),
    });

    let caught = null;
    try {
      await openManualLoginBrowser({
        source: "moodle",
        profileDir,
        port,
        env,
        runtimeConfig: { vpn: { mode: "helper" } },
        vpnMode: "helper",
        vpnFallback: fallback,
        ...TEST_BROWSER_OPTIONS,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "cookie capture failure must be reported");
    assert.equal(caught.code, "BROWSER_CONNECTION_ERROR");
    assert.equal(caught.details?.reason, "cookie_capture_failed");
    assert.equal(caught.details?.capture_reason, "timeout");
    assert.equal(caught.details?.retryable, true);
    assert.equal(caught.details?.existing_browser_preserved, true);
    assert.equal(await cdpAlive(port), true, "existing browser must remain running");
    assert.equal(readMarker(profileDir, ".university-fetch-browser.pid"), pidBefore);
    assert.equal(readMarker(profileDir, ".university-fetch-browser.mode"), modeBefore);

    const marker = readVpnMarker(profileDir);
    assert.ok(marker, "retryable VPN cleanup marker must be retained");
    assert.equal(marker.release_token, state.releaseToken);
    const warnings = caught.details?.warnings ?? [];
    assert.ok(warnings.some((warning) => warning.code === "VPN_CLEANUP_PENDING"));
    assert.equal(JSON.stringify(caught.toJSON()).includes(state.releaseToken), false);

    const browser = await REAL_CONNECT_OVER_CDP(`http://127.0.0.1:${port}`, { timeout: 10_000 });
    try {
      const cookies = await browser.contexts()[0].cookies();
      const preserved = cookies.find((cookie) => cookie.name === "UF_P15R3_F5_SESSION");
      assert.ok(preserved, "existing session cookie must remain intact");
      assert.equal(preserved.value, cookieValue);
    } finally {
      await browser.close().catch(() => {});
    }
  }
);

test(
  "P15R3-F5: DedicatedBrowser mode-transition capture failure leaves the existing browser and markers untouched",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f5-mode-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operation = await DedicatedBrowser.launch({
      profileDir,
      port,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    await operation.close();
    const pidBefore = readMarker(profileDir, ".university-fetch-browser.pid");
    const modeBefore = readMarker(profileDir, ".university-fetch-browser.mode");
    const portBefore = readMarker(profileDir, ".university-fetch-browser.port");
    assert.equal(modeBefore.trim(), "headless");

    t.mock.method(chromium, "connectOverCDP", async () => {
      throw new Error("cookie export failed");
    });

    let caught = null;
    try {
      await DedicatedBrowser.launch({
        profileDir,
        port,
        headed: true,
        env,
        runtimeConfig: {},
        ...TEST_BROWSER_OPTIONS,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.code, "BROWSER_CONNECTION_ERROR");
    assert.equal(caught.details?.reason, "cookie_capture_failed");
    assert.equal(caught.details?.retryable, true);
    assert.equal(caught.details?.existing_browser_preserved, true);
    assert.equal(await cdpAlive(port), true);
    assert.equal(readMarker(profileDir, ".university-fetch-browser.pid"), pidBefore);
    assert.equal(readMarker(profileDir, ".university-fetch-browser.mode"), modeBefore);
    assert.equal(readMarker(profileDir, ".university-fetch-browser.port"), portBefore);
  }
);

test(
  "P15R3-F6: timed-out reuse navigation preserves the target tab, reports failed URLs and warns without about:blank",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f6-reuse-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const initial = await openManualLoginBrowser({
      source: "webclass",
      profileDir,
      port,
      env,
      runtimeConfig: { vpn: { mode: "helper" } },
      vpnMode: "helper",
      vpnFallback: makeOwnedFalseVpnFallback(),
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(initial.ok, true);
    assert.equal(readMarker(profileDir, ".university-fetch-browser.mode").trim(), "headed");

    const portalUrl = "https://hoppii2025.hosei.ac.jp/portal/";
    const moodleUrl = "https://cms.cis.k.hosei.ac.jp/my/courses.php";
    const gotoAttempts = [];
    let navigationMode = "fail-all";
    const makeFakePage = (targetUrl, shouldFail) => {
      const page = {
        currentUrl: targetUrl,
        url() {
          return this.currentUrl;
        },
        async goto(url, options) {
          gotoAttempts.push({ url, options, page });
          this.currentUrl = url;
          if (shouldFail || navigationMode === "fail-all") {
            const err = new Error("page.goto: Timeout 5000ms exceeded.");
            err.name = "TimeoutError";
            throw err;
          }
          return { ok: () => true };
        },
      };
      return page;
    };
    const fakeContext = {
      async newPage() {
        const index = gotoAttempts.length;
        if (navigationMode === "partial") {
          return makeFakePage(index % 2 === 0 ? portalUrl : moodleUrl, index % 2 !== 0);
        }
        return makeFakePage(portalUrl, true);
      },
    };
    const fakeBrowser = {
      contexts() {
        return [fakeContext];
      },
      async close() {},
    };
    t.mock.method(chromium, "connectOverCDP", async () => fakeBrowser);

    const failed = await openManualLoginBrowser({
      source: "webclass",
      profileDir,
      port,
      env,
      runtimeConfig: { vpn: { mode: "helper" } },
      vpnMode: "helper",
      vpnFallback: makeOwnedFalseVpnFallback(),
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(failed.reused, true);
    assert.deepEqual(failed.attempted_urls, [portalUrl]);
    assert.deepEqual(failed.opened_urls, []);
    assert.deepEqual(failed.failed_urls, [portalUrl]);
    assert.deepEqual(failed.urls, []);
    assert.equal(failed.navigation_ok, false);
    assert.equal(failed.navigation_failed, true);
    assert.equal(failed.navigation_status, "failed");
    assert.equal(failed.warnings?.length, 1);
    assert.equal(failed.warnings[0].code, "LOGIN_NAVIGATION_FAILED");
    assert.equal(failed.warnings[0].url, portalUrl);
    assert.equal(failed.warnings[0].reason, "timeout");
    assert.equal(failed.warnings[0].retryable, true);
    assert.match(failed.warnings[0].message, /再読み込み|refresh|login/i);
    assert.equal(gotoAttempts.length, 1);
    assert.equal(gotoAttempts[0].url, portalUrl);
    assert.equal(gotoAttempts.some((attempt) => attempt.url === "about:blank"), false);
    assert.equal(gotoAttempts[0].page.url(), portalUrl, "target tab must not be redirected to about:blank");

    navigationMode = "partial";
    gotoAttempts.length = 0;
    const partial = await openManualLoginBrowser({
      source: "all",
      profileDir,
      port,
      env,
      runtimeConfig: { vpn: { mode: "helper" } },
      vpnMode: "helper",
      vpnFallback: makeOwnedFalseVpnFallback(),
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(partial.reused, true);
    assert.deepEqual(partial.attempted_urls, [portalUrl, moodleUrl]);
    assert.deepEqual(partial.opened_urls, [portalUrl]);
    assert.deepEqual(partial.failed_urls, [moodleUrl]);
    assert.deepEqual(partial.urls, [portalUrl]);
    assert.equal(partial.navigation_ok, false);
    assert.equal(partial.navigation_failed, true);
    assert.equal(partial.navigation_status, "partial");
    assert.equal(partial.warnings?.length, 1);
    assert.equal(partial.warnings[0].url, moodleUrl);
    assert.deepEqual(
      gotoAttempts.map((attempt) => attempt.url),
      [portalUrl, moodleUrl]
    );
    assert.equal(gotoAttempts.some((attempt) => attempt.url === "about:blank"), false);
  }
);

test(
  "P15R3-F6: restore-cookies navigation failure reports failed URLs and warnings while preserving the spawned browser",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f6-restore-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operation = await DedicatedBrowser.launch({
      profileDir,
      port,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    try {
      await operation._context.addCookies([
        { url: `https://${MOODLE_HOST}`, name: "UF_P15R3_F6_SESSION", value: "restore-cookie" },
      ]);
    } finally {
      await operation.close();
    }

    const portalUrl = "https://hoppii2025.hosei.ac.jp/portal/";
    const restoreAttempts = [];
    let restoredCookies = null;
    const fakePage = {
      currentUrl: portalUrl,
      url() {
        return this.currentUrl;
      },
      async goto(url, options) {
        restoreAttempts.push({ url, options, page: this });
        this.currentUrl = url;
        const err = new Error("page.goto: Timeout 5000ms exceeded.");
        err.name = "TimeoutError";
        throw err;
      },
    };
    const fakeRestoreContext = {
      pages() {
        return [fakePage];
      },
      async addCookies(cookies) {
        restoredCookies = cookies;
      },
    };
    const fakeRestoreBrowser = {
      contexts() {
        return [fakeRestoreContext];
      },
      async close() {},
    };
    let connectCalls = 0;
    t.mock.method(chromium, "connectOverCDP", async (...args) => {
      connectCalls++;
      if (connectCalls === 1) return await REAL_CONNECT_OVER_CDP(...args);
      return fakeRestoreBrowser;
    });

    const result = await openManualLoginBrowser({
      source: "webclass",
      profileDir,
      port,
      env,
      runtimeConfig: { vpn: { mode: "helper" } },
      vpnMode: "helper",
      vpnFallback: makeOwnedFalseVpnFallback(),
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(result.ok, true);
    assert.equal(result.reused, false);
    assert.equal(connectCalls, 2, "capture then restore must both run");
    assert.ok(Array.isArray(restoredCookies));
    assert.ok(restoredCookies.some((cookie) => cookie.name === "UF_P15R3_F6_SESSION"));
    assert.deepEqual(result.attempted_urls, [portalUrl]);
    assert.deepEqual(result.opened_urls, []);
    assert.deepEqual(result.failed_urls, [portalUrl]);
    assert.deepEqual(result.urls, []);
    assert.equal(result.navigation_ok, false);
    assert.equal(result.navigation_failed, true);
    assert.equal(result.navigation_status, "failed");
    assert.equal(result.warnings?.length, 1);
    assert.equal(result.warnings[0].code, "LOGIN_NAVIGATION_FAILED");
    assert.equal(result.warnings[0].url, portalUrl);
    assert.equal(restoreAttempts.length, 1);
    assert.equal(restoreAttempts[0].url, portalUrl);
    assert.equal(restoreAttempts.some((attempt) => attempt.url === "about:blank"), false);
    assert.equal(await cdpAlive(port), true, "navigation failure must not kill the login browser");
  }
);

test(
  "P15R3-F5/F6: successful empty cookie capture still transitions the headless browser cleanly",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3-f5-empty-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operation = await DedicatedBrowser.launch({
      profileDir,
      port,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    await operation.close();
    const pidBefore = readMarker(profileDir, ".university-fetch-browser.pid");

    const portalUrl = "https://hoppii2025.hosei.ac.jp/portal/";
    const navigationPage = {
      currentUrl: "about:blank",
      url() {
        return this.currentUrl;
      },
      async goto(url) {
        this.currentUrl = url;
        return { ok: () => true };
      },
    };
    let connectCalls = 0;
    t.mock.method(chromium, "connectOverCDP", async () => {
      connectCalls++;
      if (connectCalls === 1) {
        return {
          contexts() {
            return [{ async cookies() { return []; } }];
          },
          async close() {},
        };
      }
      return {
        contexts() {
          return [{
            pages() {
              return [navigationPage];
            },
            async newPage() {
              return {
                currentUrl: "about:blank",
                url() {
                  return this.currentUrl;
                },
                async goto(url) {
                  this.currentUrl = url;
                  return { ok: () => true };
                },
              };
            },
          }];
        },
        async close() {},
      };
    });

    const result = await openManualLoginBrowser({
      source: "webclass",
      profileDir,
      port,
      env,
      runtimeConfig: { vpn: { mode: "helper" } },
      vpnMode: "helper",
      vpnFallback: makeOwnedFalseVpnFallback(),
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(result.ok, true);
    assert.equal(result.reused, false);
    assert.equal(result.navigation_ok, true);
    assert.equal(result.navigation_status, "ok");
    assert.deepEqual(result.opened_urls, result.attempted_urls);
    assert.deepEqual(result.failed_urls, []);
    assert.equal(result.warnings, undefined);
    const pidAfter = readMarker(profileDir, ".university-fetch-browser.pid");
    assert.notEqual(pidAfter, pidBefore, "headless browser must be restarted as a login window");
    assert.equal(readMarker(profileDir, ".university-fetch-browser.mode").trim(), "headed");
    assert.equal(await cdpAlive(port), true);
  }
);

test(
  "P15R3V-F1: fetch-restricted port transition rejects before stopping the live browser and preserves markers",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3v-f1-badport-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    let portA = await getFreePort();
    while (portA === 6000) portA = await getFreePort();
    const badPort = 6000;
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port: portA, env });
        await cleanupDedicatedProfile(profileDir, { port: badPort, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operationA = await DedicatedBrowser.launch({
      profileDir,
      port: portA,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    try {
      await operationA._context.addCookies([
        { url: `https://${MOODLE_HOST}`, name: "UF_P15R3V_F1_SESSION", value: "preserve-me" },
      ]);
    } finally {
      await operationA.close();
    }
    const pidA = Number(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
    );
    const markers = [
      ".university-fetch-browser.pid",
      ".university-fetch-browser.mode",
      ".university-fetch-browser.port",
      ".university-fetch-browser.identity",
    ];
    const before = Object.fromEntries(
      markers.map((name) => [name, readMarker(profileDir, name)])
    );
    assert.equal(await cdpAlive(portA), true);
    assert.equal(isProcessAlive(pidA), true);

    let caught = null;
    try {
      await DedicatedBrowser.launch({
        profileDir,
        port: badPort,
        env,
        runtimeConfig: {},
        ...TEST_BROWSER_OPTIONS,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "fetch-restricted port transition must fail");
    assert.equal(caught.code, "BROWSER_CONNECTION_ERROR");
    assert.equal(caught.details?.port, badPort);
    assert.equal(caught.details?.reason, "port_incompatible");
    assert.equal(caught.details?.cause, "bad_port");
    assert.equal(caught.details?.existing_browser_preserved, true);

    assert.equal(await cdpAlive(portA), true, "existing browser on the recorded port must remain running");
    assert.equal(isProcessAlive(pidA), true);
    for (const name of markers) {
      assert.equal(readMarker(profileDir, name), before[name], `${name} must be preserved`);
    }

    const stopped = await stopDedicatedBrowser({
      profileDir,
      port: badPort,
      env,
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true, "browser-stop must still stop the recorded browser on its old port");
    assert.equal(await cdpAlive(portA), false);
    assert.equal(isProcessAlive(pidA), false);
    for (const name of markers) {
      assert.equal(readMarker(profileDir, name), null, `${name} must be removed after stop`);
    }
  }
);

test(
  "P15R3V-F2: lost in-memory controller no_owned_session falls back to persisted-token release",
  { timeout: 60_000 },
  async (t) => {
    const baseRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3v-f2-lost-controller-"))
    );
    t.after(() => fs.rmSync(baseRoot, { recursive: true, force: true }));
    t.mock.method(chromium, "executablePath", () => path.join(baseRoot, "missing-chromium"));

    for (const scenario of [
      { name: "terminal", nonTerminal: false },
      { name: "nonterminal", nonTerminal: true },
    ]) {
      const root = path.join(baseRoot, scenario.name);
      const profileDir = path.join(root, "profile");
      const configDir = path.join(root, "config");
      fs.mkdirSync(configDir, { recursive: true });
      const env = makeCleanEnv(configDir);
      const port = await getFreePort();
      const socketPath = path.join(root, "helper.sock");
      const helper = createMockVpnSocketHelper(socketPath);
      if (scenario.nonTerminal) {
        helper.state.onStop = ({ socket }) => {
          try {
            socket.write(
              `${JSON.stringify({
                type: "error",
                code: "OTHER_CLIENTS_ACTIVE",
                message: "other clients are using the tunnel",
              })}\n`
            );
          } catch {
            // ignore closed socket
          }
        };
      }
      await helper.listen();
      try {
        const { fallback, state } = makeOwnedVpnFallback({
          closeImpl: async () => ({ stopped: false, reason: "no_owned_session" }),
        });
        state.socketPath = socketPath;

        let caught = null;
        try {
          await openManualLoginBrowser({
            source: "moodle",
            profileDir,
            port,
            env,
            runtimeConfig: { vpn: { mode: "helper" } },
            vpnMode: "helper",
            vpnFallback: fallback,
            ...TEST_BROWSER_OPTIONS,
          });
        } catch (err) {
          caught = err;
        }
        assert.ok(caught, `${scenario.name}: launch must fail`);
        assert.equal(caught.code, "BROWSER_LAUNCH_ERROR");
        assert.equal(state.acquireCalls, 1);
        assert.equal(state.closeCalls, 1);
        assert.equal(
          helper.state.stopRequests.length,
          1,
          `${scenario.name}: no_owned_session must fall through to persisted-token release`
        );
        assert.equal(helper.state.stopRequests[0].owner, VPN_OWNER);
        assert.equal(helper.state.stopRequests[0].release_token, state.releaseToken);

        const marker = readVpnMarker(profileDir);
        const warnings = caught.details?.warnings ?? caught.warnings ?? [];
        const pending = warnings.find((warning) => warning.code === "VPN_CLEANUP_PENDING");
        if (scenario.nonTerminal) {
          assert.ok(marker, "non-terminal persisted release must retain the marker");
          assert.equal(marker.release_token, state.releaseToken);
          assert.ok(pending, "non-terminal persisted release must surface a pending warning");
          assert.equal(pending.reason, "other_clients_active");
          assert.equal(pending.retryable, true);
          assert.equal(caught.details?.vpn_cleanup_pending, true);
        } else {
          assert.equal(marker, null, "terminal persisted release must remove the marker");
          assert.equal(pending, undefined);
        }
        const payload = JSON.stringify(caught.toJSON());
        assert.equal(payload.includes(state.releaseToken), false, "release token must never leak");
        assert.equal(payload.includes("release_token"), false);
        assert.equal(fs.existsSync(path.join(profileDir, ".manual-login-vpn.lock")), false);
      } finally {
        await helper.close().catch(() => {});
      }
    }
  }
);

test(
  "P15R3V-F3: browser-stop captures the persisted VPN marker before a delayed in-memory release",
  { timeout: 60_000 },
  async (t) => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3v-f3-inmemory-race-"))
    );
    const profileDir = path.join(root, "profile");
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const socketPath = path.join(root, "helper.sock");
    const flagFile = path.join(root, "tunnel-up.flag");
    const port = await getFreePort();
    const env = makeCleanEnv(configDir, {
      UNIVERSITY_FETCH_VPN_SOCKET_PATH: socketPath,
      UNIVERSITY_FETCH_VPN_MODE: "helper",
    });
    const runtimeConfig = { vpn: { mode: "helper" } };

    const stopReceived = Promise.withResolvers();
    let releasePendingInMemoryStop = null;
    const helper = createStatefulVpnHelper(socketPath, flagFile, {
      onStopOwned: ({ socket, request, respondStop }) => {
        if (request.same_start_connection && releasePendingInMemoryStop === null) {
          releasePendingInMemoryStop = () => {
            try {
              socket.write(
                `${JSON.stringify({
                  type: "stopped",
                  ok: true,
                  wasRunning: true,
                  state: "disconnected",
                })}\n`
              );
            } catch {
              // ignore closed socket
            }
          };
          stopReceived.resolve();
          return;
        }
        respondStop();
      },
    });
    await helper.listen();
    t.after(async () => {
      await closeMoodleVpnSession({ includeManualLogin: true }).catch(() => {});
      await helper.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    });

    const acquired = await acquireMoodleVpnForManualLogin({
      mode: "helper",
      env,
      runtimeConfig,
      probe: async () => Boolean(helper.state.session),
    });
    assert.equal(acquired.owned, true);
    assert.equal(helper.state.startRequests.length, 1);
    const oldToken = helper.state.session.release_token;
    assert.equal(helper.state.session.owner, VPN_OWNER);

    const markerPath = path.join(profileDir, ".manual-login-vpn.json");
    const oldMarker = {
      version: 1,
      owner: VPN_OWNER,
      release_token: oldToken,
      socket_path: socketPath,
      marker_id: "old-marker-id",
      session_id: "old-session-id",
      created_at: "2026-01-01T00:00:00.000Z",
    };
    fs.writeFileSync(markerPath, `${JSON.stringify(oldMarker)}\n`, { mode: 0o600 });

    const stopPromise = stopDedicatedBrowser({
      profileDir,
      port,
      env,
      runtimeConfig,
    });
    await stopReceived.promise;
    assert.equal(helper.state.stopRequests.length, 1);
    assert.equal(helper.state.stopRequests[0].same_start_connection, true);

    const newToken = `new-release-token-${crypto.randomBytes(12).toString("hex")}`;
    helper.setSession(VPN_OWNER, newToken);
    const newMarker = {
      ...oldMarker,
      release_token: newToken,
      marker_id: "new-marker-id",
      session_id: "new-session-id",
      created_at: "2026-01-01T00:01:00.000Z",
    };
    fs.writeFileSync(markerPath, `${JSON.stringify(newMarker)}\n`, { mode: 0o600 });

    releasePendingInMemoryStop();
    const stopped = await stopPromise;
    assert.equal(stopped.ok, true);
    assert.equal(helper.state.stopRequests.length, 2);
    assert.equal(
      helper.state.stopRequests[1].release_token,
      oldToken,
      "persisted release must use the marker captured before the in-memory release"
    );
    assert.notEqual(helper.state.stopRequests[1].release_token, newToken);
    assert.ok(helper.state.session, "newer VPN session must remain active");
    assert.equal(helper.state.session.release_token, newToken);
    const after = readVpnMarker(profileDir);
    assert.ok(after, "newer login marker must remain intact");
    assert.equal(after.release_token, newToken);
    assert.equal(after.marker_id, "new-marker-id");
    assert.equal(after.session_id, "new-session-id");
  }
);

test(
  "P15R3V-F5: fresh login verifies navigation and reports a Chromium error page as failed",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3v-f5-fresh-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const portalUrl = "https://hoppii2025.hosei.ac.jp/portal/";
    const errorPage = {
      currentUrl: "about:blank",
      url() {
        return this.currentUrl;
      },
      async goto() {
        this.currentUrl = "chrome-error://chromewebdata/";
        return { ok: () => false };
      },
    };
    t.mock.method(chromium, "connectOverCDP", async () => ({
      contexts() {
        return [{
          pages() {
            return [errorPage];
          },
          async newPage() {
            return errorPage;
          },
        }];
      },
      async close() {},
    }));

    const result = await openManualLoginBrowser({
      source: "webclass",
      profileDir,
      port,
      env,
      runtimeConfig: { vpn: { mode: "helper" } },
      vpnMode: "helper",
      vpnFallback: makeOwnedFalseVpnFallback(),
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(result.ok, true);
    assert.equal(result.reused, false);
    assert.deepEqual(result.attempted_urls, [portalUrl]);
    assert.deepEqual(result.opened_urls, []);
    assert.deepEqual(result.failed_urls, [portalUrl]);
    assert.deepEqual(result.urls, []);
    assert.equal(result.navigation_ok, false);
    assert.equal(result.navigation_failed, true);
    assert.equal(result.navigation_status, "failed");
    assert.equal(result.warnings?.length, 1);
    assert.equal(result.warnings[0].code, "LOGIN_NAVIGATION_FAILED");
    assert.equal(result.warnings[0].url, portalUrl);
    assert.equal(result.warnings[0].reason, "error_page");
    assert.equal(result.warnings[0].retryable, true);
    assert.match(result.warnings[0].message, /login|再読み込み/i);
    assert.equal(await cdpAlive(port), true, "navigation failure must keep the login browser running");
    assert.equal(readMarker(profileDir, ".university-fetch-browser.mode").trim(), "headed");
  }
);

test(
  "P15R3V-F5: empty-cookie transition verifies navigation and surfaces failed URLs",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3v-f5-empty-fail-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedProfile(profileDir, { port, env });
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operation = await DedicatedBrowser.launch({
      profileDir,
      port,
      env,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    await operation.close();
    const pidBefore = readMarker(profileDir, ".university-fetch-browser.pid");

    const portalUrl = "https://hoppii2025.hosei.ac.jp/portal/";
    const errorPage = {
      currentUrl: "about:blank",
      url() {
        return this.currentUrl;
      },
      async goto() {
        this.currentUrl = "chrome-error://chromewebdata/";
        return { ok: () => false };
      },
    };
    let connectCalls = 0;
    t.mock.method(chromium, "connectOverCDP", async () => {
      connectCalls++;
      if (connectCalls === 1) {
        return {
          contexts() {
            return [{ async cookies() { return []; } }];
          },
          async close() {},
        };
      }
      return {
        contexts() {
          return [{
            pages() {
              return [errorPage];
            },
            async newPage() {
              return errorPage;
            },
          }];
        },
        async close() {},
      };
    });

    const result = await openManualLoginBrowser({
      source: "webclass",
      profileDir,
      port,
      env,
      runtimeConfig: { vpn: { mode: "helper" } },
      vpnMode: "helper",
      vpnFallback: makeOwnedFalseVpnFallback(),
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(result.ok, true);
    assert.equal(result.reused, false);
    assert.deepEqual(result.attempted_urls, [portalUrl]);
    assert.deepEqual(result.opened_urls, []);
    assert.deepEqual(result.failed_urls, [portalUrl]);
    assert.deepEqual(result.urls, []);
    assert.equal(result.navigation_ok, false);
    assert.equal(result.navigation_failed, true);
    assert.equal(result.navigation_status, "failed");
    assert.equal(result.warnings?.length, 1);
    assert.equal(result.warnings[0].code, "LOGIN_NAVIGATION_FAILED");
    assert.equal(result.warnings[0].reason, "error_page");
    const pidAfter = readMarker(profileDir, ".university-fetch-browser.pid");
    assert.notEqual(pidAfter, pidBefore, "headless browser must be restarted as a login window");
    assert.equal(readMarker(profileDir, ".university-fetch-browser.mode").trim(), "headed");
    assert.equal(await cdpAlive(port), true);
  }
);

test(
  "P15R3V-F6: marker lock timeout in browser-stop surfaces a sanitized retryable cleanup warning",
  { timeout: 30_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r3v-f6-lock-")));
    const profileDir = path.join(root, "profile");
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const env = makeCleanEnv(configDir);
    const port = await getFreePort();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const token = `uf-p15r3v-f6-secret-token-${crypto.randomBytes(10).toString("hex")}`;
    const markerPath = path.join(profileDir, ".manual-login-vpn.json");
    const markerRaw = `${JSON.stringify({
      version: 1,
      owner: VPN_OWNER,
      release_token: token,
      socket_path: path.join(root, "helper.sock"),
      marker_id: "f6-marker-id",
      session_id: "f6-session-id",
      created_at: "2026-01-01T00:00:00.000Z",
    })}\n`;
    fs.writeFileSync(markerPath, markerRaw, { mode: 0o600 });
    const lockPath = path.join(profileDir, ".manual-login-vpn.lock");
    fs.writeFileSync(lockPath, "fresh-other-process-lock\n", { mode: 0o600 });

    const stopped = await stopDedicatedBrowser({
      profileDir,
      port,
      env,
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, false);
    assert.equal(Array.isArray(stopped.warnings), true);
    assert.equal(stopped.warnings.length, 1);
    const warning = stopped.warnings[0];
    assert.equal(warning.code, "VPN_CLEANUP_PENDING");
    assert.equal(warning.reason, "marker_lock_timeout");
    assert.equal(warning.retryable, true);
    assert.match(warning.message, /browser-stop/);
    const warningPayload = JSON.stringify(warning);
    assert.equal(warningPayload.includes(token), false, "release token must never leak");
    assert.equal(warningPayload.includes("release_token"), false);
    assert.equal(warningPayload.includes(profileDir), false, "sensitive profile path must not leak");
    assert.equal(fs.readFileSync(markerPath, "utf8"), markerRaw, "marker must remain intact");
    assert.equal(fs.existsSync(lockPath), true, "foreign fresh lock must remain untouched");
  }
);
