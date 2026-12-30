import "./fixtures/config-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  VpnUnavailableError,
  SessionRequiredError,
  VPN_GATEWAY,
  VPN_PORT,
  VPN_OWNER,
  DEFAULT_VPN_IDLE_TIMEOUT_MS,
  GATEWAY_VPN_IDLE_TIMEOUT_MS,
  MAX_VPN_IDLE_TIMEOUT_MS,
  resolveVpnIdleTimeoutMs,
  sanitizeLogLine,
  createVpnHelperClient,
  createMoodleVpnFallback,
  withMoodleVpnFallback, closeMoodleVpnSession, listCourses,
} from "../src/index.mjs";
import { createMcpHandler } from "../src/mcp/server.mjs";

const SAMPLE_CERT = "a".repeat(64);
const SAMPLE_CREDS = { username: "sample-user", password: "super-secret-password-123" };
const yieldWait = () => new Promise((r) => setTimeout(r, 5));

const PROBE_PEER = "192.0.2.10";
const DIRECT_ROUTE = async (_program, args) => {
  if (args.includes("route")) return JSON.stringify([{ dev: "eth0" }]);
  return JSON.stringify([{ ifname: "eth0", link_type: "ether" }]);
};

/**
 * Start a lightweight Unix-socket mock server speaking the exact NDJSON protocol
 * of /usr/local/lib/hoppii-vpn-helper/helper.cjs.
 */
async function startMockHelperServer(behavior = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-vpn-sock-"));
  const socketPath = path.join(tmpDir, "helper.sock");

  const state = {
    version: "1.2.1",
    daemonState: behavior.initialState || "disconnected",
    running: Boolean(behavior.initialRunning),
    owner: behavior.initialOwner || null,
    clients: behavior.initialClients || null,
    startedAt: behavior.initialRunning ? new Date().toISOString() : null,
    lastError: null,
    startCalls: [],
    stopCalls: 0,
    attachCalls: 0,
    cleanupFailed: false,
    statusCalls: 0,
  };

  let activeSocket = null;
  const openSockets = new Set();

  const server = net.createServer((socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    let buffer = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed);

        if (msg.type === "status") {
          state.statusCalls++;
          socket.write(
            `${JSON.stringify({
              type: "status",
              version: state.version,
              ...(behavior.legacy ? {} : { capabilities: ["stop_owned", "attach"] }),
              state: state.daemonState,
              running: state.running,
              owner: state.owner,
              cleanupFailed: state.cleanupFailed,
              ...(state.clients ? { clients: state.clients } : {}),
              startedAt: state.startedAt,
              moodleReachable: behavior.moodleReachable ?? null,
              lastError: state.lastError,
              recentLogs: [],
            })}\n`
          );
        } else if (msg.type === "attach" && state.running) {
          state.attachCalls++;
          socket.write(`${JSON.stringify({ type: "attached", client: "lease:test" })}\n`);
        } else if (msg.type === "start") {
          state.startCalls.push({
            host: msg.host,
            port: msg.port,
            username: msg.username,
            trustedCert: msg.trustedCert,
            mode: msg.mode,
            owner: msg.owner,
          });
          if (state.running) {
            socket.write(
              `${JSON.stringify({
                type: "error",
                code: "SESSION_ACTIVE",
                message: "別のVPNセッションが実行中です。",
              })}\n`
            );
            continue;
          }
          if (typeof behavior.onStart === "function") {
            activeSocket = socket;
            behavior.onStart({ msg, socket, state });
          } else {
            activeSocket = socket;
            state.running = true;
            state.daemonState = "connected";
            state.owner = msg.owner || "client";
            state.startedAt = new Date().toISOString();
            socket.write(`${JSON.stringify({ type: "started" })}\n`);
            socket.write(
              `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
            );
          }
        } else if (msg.type === "stop_owned" && activeSocket === socket && msg.owner === state.owner &&
                   !(state.clients || []).some(client => client !== state.owner)) {
          state.stopCalls++;
          if (behavior.onStop) {
            behavior.onStop(socket);
            continue;
          }
          const wasRunning = state.running;
          state.running = false;
          state.daemonState = "disconnected";
          state.owner = null;
          state.startedAt = null;
          socket.write(`${JSON.stringify({ type: "stopped", ok: true, wasRunning, state: "disconnected" })}\n`);
          socket.end(`${JSON.stringify({ type: "exit", code: 0 })}\n`);
          activeSocket = null;
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    socketPath,
    state,
    close: async () => {
      for (const s of openSockets) {
        try {
          s.destroy();
        } catch {}
      }
      await new Promise((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("normal path: when Moodle is reachable without an active VPN session, use the direct route", async () => {
  const mock = await startMockHelperServer();
  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    let credsRead = 0;
    let certResolved = 0;
    let opCalls = 0;

    const vpn = createMoodleVpnFallback({
      helperClient: client,
      probe: async () => PROBE_PEER,
      platform: "linux",
      routeCommand: DIRECT_ROUTE,
      readCredentials: async () => {
        credsRead++;
        return SAMPLE_CREDS;
      },
      resolveCert: async () => {
        certResolved++;
        return SAMPLE_CERT;
      },
      wait: yieldWait,
    });

    const result = await vpn.withMoodleFallback(async () => {
      opCalls++;
      return { ok: true, courses: ["c1"] };
    });

    assert.deepEqual(result, { ok: true, courses: ["c1"] });
    assert.equal(opCalls, 1);
    assert.equal(mock.state.statusCalls, 2);
    assert.equal(mock.state.startCalls.length, 0);
    assert.equal(mock.state.stopCalls, 0);
    assert.equal(credsRead, 0);
    assert.equal(certResolved, 0);
  } finally {
    await mock.close();
  }
});

test("unreachable path: status -> start (split, owner=university-fetch) -> retry once -> retain and stop after idle timeout", async () => {
  let moodleReachable = false;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      state.startedAt = new Date().toISOString();
      moodleReachable = true;
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
      );
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    let opCalls = 0;
    let wasRunningDuringOp = false;

    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "darwin",
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
      idleTimeoutMs: 50,
    });

    const result = await vpn.withMoodleFallback(async () => {
      opCalls++;
      wasRunningDuringOp = mock.state.running;
      return { ok: true, count: 42 };
    });

    assert.deepEqual(result, { ok: true, count: 42 });
    assert.equal(opCalls, 1);
    assert.equal(wasRunningDuringOp, true);
    assert.equal(mock.state.startCalls.length, 1);
    assert.deepEqual(mock.state.startCalls[0], {
      host: VPN_GATEWAY,
      port: VPN_PORT,
      username: SAMPLE_CREDS.username,
      trustedCert: SAMPLE_CERT,
      mode: "split",
      owner: VPN_OWNER,
    });
    // Session is retained immediately after completion with idle timer active
    assert.equal(mock.state.stopCalls, 0);
    assert.equal(mock.state.running, true);
    assert.equal(vpn.getState().hasOwnedSession, true);
    assert.equal(vpn.getState().timerActive, true);

    // Wait past idle timeout -> uf closes its own session
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(mock.state.stopCalls, 1);
    assert.equal(mock.state.running, false);
    assert.equal(vpn.getState().hasOwnedSession, false);
  } finally {
    await mock.close();
  }
});

test("existing session owned by another client is reused and NEVER stopped", async () => {
  let probeCount = 0;
  const mock = await startMockHelperServer({
    initialRunning: true,
    initialState: "connected",
    initialOwner: "menubar",
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    let opCalls = 0;

    const vpn = createMoodleVpnFallback({
      helperClient: client,
      // First probe (pre-check) fails; subsequent probes (after checking existing session) succeed.
      probe: async () => {
        probeCount++;
        return probeCount >= 2;
      },
      readCredentials: async () => {
        throw new Error("Should not read credentials when reusing existing session");
      },
      resolveCert: async () => {
        throw new Error("Should not resolve cert when reusing existing session");
      },
      wait: yieldWait,
    });

    const result = await vpn.withMoodleFallback(async () => {
      opCalls++;
      return { reused: true };
    });

    assert.deepEqual(result, { reused: true });
    assert.equal(opCalls, 1);
    assert.equal(mock.state.startCalls.length, 0);
    assert.equal(mock.state.stopCalls, 0);
    assert.equal(mock.state.running, true);
    assert.equal(mock.state.owner, "menubar");
  } finally {
    await mock.close();
  }
});

test("An absent helper allows Moodle access only over a verified direct route", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-vpn-absent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const client = createVpnHelperClient({ socketPath: path.join(dir, "helper.sock") });
  const helperClient = {
    getStatus: () => client.getStatus(),
    attach: () => assert.fail("Direct access must not request a lease"),
    launch: () => assert.fail("Direct access must not start a tunnel"),
  };

  for (const [platform, directRouteCommand, pppRouteCommand] of [
    ["linux", DIRECT_ROUTE, async (_program, args) => {
      if (args.includes("route")) return JSON.stringify([{ dev: "ppp1234567890" }]);
      return JSON.stringify([{ ifname: "ppp1234567890", link_type: "ppp" }]);
    }],
    ["darwin", async () => "interface: en0\n", async () => "interface: ppp0\n"],
  ]) {
    const createVpn = routeCommand => createMoodleVpnFallback({
      helperClient, platform, routeCommand,
      probe: async () => PROBE_PEER,
      readCredentials: async () => assert.fail("Direct access must not read VPN credentials"),
    });
    assert.equal(await createVpn(directRouteCommand).withMoodleFallback(async () => "direct"), "direct");
    await assert.rejects(createVpn(pppRouteCommand).withMoodleFallback(() => assert.fail("Still routed through PPP")),
      error => error.details?.reason === "direct_route_unverified");
    await assert.rejects(createVpn(async () => { throw new Error("route lookup unavailable"); })
      .withMoodleFallback(() => assert.fail("Route is unknown")),
      error => error.details?.reason === "direct_route_unverified");
  }
});

test("Contradictory helper status cannot authorize a direct Moodle operation", async () => {
  const mock = await startMockHelperServer({ initialState: "connected", initialRunning: false });
  try {
    const vpn = createMoodleVpnFallback({
      helperClient: createVpnHelperClient({ socketPath: mock.socketPath }),
      probe: async () => PROBE_PEER,
      platform: "linux",
      routeCommand: () => assert.fail("Invalid status must not authorize a route lookup"),
    });
    await assert.rejects(vpn.withMoodleFallback(() => assert.fail("Session state is contradictory")),
      error => error.details?.reason === "helper_unavailable");
    assert.equal(mock.state.statusCalls, 2);
  } finally {
    await mock.close();
  }
});

test("A successful Moodle probe does not hide an unresponsive helper", async () => {
  let statusCalls = 0;
  const vpn = createMoodleVpnFallback({
    helperClient: {
      getStatus: async () => {
        statusCalls++;
        return { running: false, activeSession: false, lastError: "ETIMEDOUT" };
      },
    },
    probe: async () => true,
  });
  await assert.rejects(vpn.withMoodleFallback(() => assert.fail("Session state is unknown")),
    error => error.details?.reason === "helper_unavailable");
  assert.equal(statusCalls, 2);
});

test("helper absent fails immediately with VPN_UNAVAILABLE without retrying", async () => {
  const missingSock = path.join(os.tmpdir(), `uf-missing-${Date.now()}-${Math.random()}.sock`);
  const client = createVpnHelperClient({ socketPath: missingSock });
  let opCalls = 0;

  const vpn = createMoodleVpnFallback({
    helperClient: client,
    probe: async () => false,
    readCredentials: async () => SAMPLE_CREDS,
    resolveCert: async () => SAMPLE_CERT,
    wait: async () => {},
  });

  await assert.rejects(
    () =>
      vpn.withMoodleFallback(async () => {
        opCalls++;
        return { ok: true };
      }),
    (err) =>
      err instanceof VpnUnavailableError &&
      err.code === "VPN_UNAVAILABLE" &&
      err.details.reason === "helper_unavailable"
  );
  assert.equal(opCalls, 0);
});

test("auth failure fails once with VPN_UNAVAILABLE (auth_failed), no retry, and redacts password", async () => {
  const mock = await startMockHelperServer({
    onStart: ({ socket }) => {
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({
          type: "log",
          line: `ERROR:  Could not authenticate to gateway (password=${SAMPLE_CREDS.password})`,
        })}\n`
      );
      socket.write(`${JSON.stringify({ type: "exit", code: 1 })}\n`);
      socket.end();
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    let opCalls = 0;

    const vpn = createMoodleVpnFallback({
      helperClient: client,
      probe: async () => false,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
    });

    await assert.rejects(
      () =>
        vpn.withMoodleFallback(async () => {
          opCalls++;
          return { ok: true };
        }),
      (err) => {
        assert.ok(err instanceof VpnUnavailableError);
        assert.equal(err.code, "VPN_UNAVAILABLE");
        assert.equal(err.details.reason, "auth_failed");
        const serialized = JSON.stringify(err.toJSON());
        assert.ok(!serialized.includes(SAMPLE_CREDS.password));
        return true;
      }
    );

    assert.equal(opCalls, 0);
    // Must not retry or fall back to full tunnel on auth-failed
    assert.equal(mock.state.startCalls.length, 1);
  } finally {
    await mock.close();
  }
});

test("missing Keychain credentials fails once with VPN_UNAVAILABLE (credentials_missing)", async () => {
  const mock = await startMockHelperServer();
  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      probe: async () => false,
      readCredentials: async () => null,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
    });

    await assert.rejects(
      () => vpn.withMoodleFallback(async () => ({ ok: true })),
      (err) =>
        err instanceof VpnUnavailableError &&
        err.code === "VPN_UNAVAILABLE" &&
        err.details.reason === "credentials_missing"
    );
    assert.equal(mock.state.startCalls.length, 0);
  } finally {
    await mock.close();
  }
});

test("split-tunnel unreachable falls back once to full-tunnel, succeeds, and stops own session after idle timeout", async () => {
  let moodleReachable = false;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      state.startedAt = new Date().toISOString();
      // Only full mode makes Moodle reachable
      moodleReachable = msg.mode === "full";
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
      );
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "darwin",
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: async () => new Promise((r) => setTimeout(r, 10)),
      connectTimeoutMs: 60,
      probeIntervalMs: 10,
      idleTimeoutMs: 40,
    });

    const result = await vpn.withMoodleFallback(async () => ({ ok: true, via: "full" }));
    assert.deepEqual(result, { ok: true, via: "full" });
    assert.deepEqual(
      mock.state.startCalls.map((c) => c.mode),
      ["split", "full"]
    );
    assert.equal(mock.state.running, true);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(mock.state.running, false);
  } finally {
    await mock.close();
  }
});

test("retry failure stops own session and reports VPN_UNAVAILABLE without infinite retry", async () => {
  let moodleReachable = false;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      moodleReachable = true;
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
      );
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    let opCalls = 0;

    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "darwin",
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
    });

    await assert.rejects(
      () =>
        vpn.withMoodleFallback(async () => {
          opCalls++;
          throw new Error("page.goto: net::ERR_CONNECTION_TIMED_OUT");
        }),
      (err) =>
        err instanceof VpnUnavailableError &&
        err.code === "VPN_UNAVAILABLE" &&
        err.details.reason === "retry_failed"
    );

    assert.equal(opCalls, 1);
    assert.equal(mock.state.stopCalls, 1);
    assert.equal(mock.state.running, false);
  } finally {
    await mock.close();
  }
});

test("domain errors like SessionRequiredError pass through while retaining own session until idle timeout", async () => {
  let moodleReachable = false;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      moodleReachable = true;
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
      );
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "darwin",
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
      idleTimeoutMs: 40,
    });

    await assert.rejects(
      () =>
        vpn.withMoodleFallback(async () => {
          throw new SessionRequiredError("moodle", "Need login");
        }),
      (err) => err instanceof SessionRequiredError && err.code === "SESSION_REQUIRED"
    );

    assert.equal(mock.state.stopCalls, 0);
    assert.equal(mock.state.running, true);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(mock.state.stopCalls, 1);
    assert.equal(mock.state.running, false);
  } finally {
    await mock.close();
  }
});

test("MCP server cleanly returns VPN_UNAVAILABLE domain error payload", async () => {
  const { handleMessage } = createMcpHandler({
    handlers: {
      listItems: async () => {
        throw new VpnUnavailableError("Helper not running", { reason: "helper_unavailable" });
      },
    },
  });

  const resp = await handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "list_items",
      arguments: { source: "moodle", course: "501" },
    },
  });

  assert.equal(resp.result.isError, true);
  const payload = JSON.parse(resp.result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "VPN_UNAVAILABLE");
  assert.equal(payload.error.reason, "helper_unavailable");
});

test("sanitizeLogLine strips secrets and password= values", () => {
  const out = sanitizeLogLine("INFO: password=my-pass secret123\nnext", ["secret123"]);
  assert.equal(out, "INFO: password=[REDACTED] [REDACTED] next");
});

test("stopOwnedSession never stops a session if helper reports another owner on idle timeout", async () => {
  let moodleReachable = false;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      moodleReachable = true;
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
      );
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "darwin",
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
      idleTimeoutMs: 40,
    });

    const result = await vpn.withMoodleFallback(async () => {
      // Simulate another client owning the active session by the time idle timer fires
      mock.state.owner = "hoppi-desk";
      return { ok: true };
    });

    assert.deepEqual(result, { ok: true });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(mock.state.stopCalls, 0);
    assert.equal(mock.state.running, true);
    assert.equal(mock.state.owner, "hoppi-desk");
  } finally {
    await mock.close();
  }
});

test("falls back once to VPN if initial probe succeeded but browser operation timed out and Moodle became unreachable", async () => {
  let probeCall = 0;
  let vpnConnected = false;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      vpnConnected = true;
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
      );
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    let opCalls = 0;

    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "linux",
      routeCommand: DIRECT_ROUTE,
      // 1st probe: true; 2nd probe (after timeout): false; after VPN start: true
      probe: async () => {
        probeCall++;
        if (probeCall === 1) return PROBE_PEER;
        return vpnConnected;
      },
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
      idleTimeoutMs: 40,
    });

    const result = await vpn.withMoodleFallback(async () => {
      opCalls++;
      if (opCalls === 1) {
        throw new Error('page.goto: Timeout 25000ms exceeded.');
      }
      return { ok: true, recovered: true };
    });

    assert.deepEqual(result, { ok: true, recovered: true });
    assert.equal(opCalls, 2);
    assert.equal(mock.state.startCalls.length, 1);
    assert.equal(mock.state.stopCalls, 0);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(mock.state.stopCalls, 1);
    assert.equal(mock.state.running, false);
  } finally {
    await mock.close();
  }
});

test("resolveVpnIdleTimeoutMs defaults to 3m, clamps >=5m below gateway timeout, and supports <=0", () => {
  assert.equal(DEFAULT_VPN_IDLE_TIMEOUT_MS, 180000);
  assert.ok(MAX_VPN_IDLE_TIMEOUT_MS < GATEWAY_VPN_IDLE_TIMEOUT_MS);
  assert.equal(resolveVpnIdleTimeoutMs(undefined), DEFAULT_VPN_IDLE_TIMEOUT_MS);
  assert.equal(resolveVpnIdleTimeoutMs(""), DEFAULT_VPN_IDLE_TIMEOUT_MS);
  assert.equal(resolveVpnIdleTimeoutMs("not-a-number"), DEFAULT_VPN_IDLE_TIMEOUT_MS);
  assert.equal(resolveVpnIdleTimeoutMs(60000), 60000);
  assert.equal(resolveVpnIdleTimeoutMs("120000"), 120000);
  // >= 5 minutes must be clamped strictly below gateway's 5-minute idle disconnect
  assert.equal(resolveVpnIdleTimeoutMs(300000), MAX_VPN_IDLE_TIMEOUT_MS);
  assert.equal(resolveVpnIdleTimeoutMs(600000), MAX_VPN_IDLE_TIMEOUT_MS);
  assert.equal(resolveVpnIdleTimeoutMs(0), 0);
  assert.equal(resolveVpnIdleTimeoutMs(-100), 0);
});

test("consecutive Moodle calls reuse held session without reconnecting and refresh lastUsedAt/idle timer", async () => {
  let moodleReachable = false;
  let fakeNow = 1000;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      state.startedAt = new Date().toISOString();
      moodleReachable = true;
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
      );
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "darwin",
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      now: () => fakeNow,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
      idleTimeoutMs: 80,
    });

    // Call 1 opens the session
    await vpn.withMoodleFallback(async () => "call1");
    assert.equal(mock.state.startCalls.length, 1);
    assert.equal(mock.state.stopCalls, 0);
    const t1 = vpn.getState().lastUsedAt;

    // Wait 45ms (< 80ms) and make Call 2 -> must reuse & reset timer
    await new Promise((r) => setTimeout(r, 45));
    fakeNow = 2000;
    await vpn.withMoodleFallback(async () => "call2");
    assert.equal(mock.state.startCalls.length, 1);
    assert.equal(mock.state.stopCalls, 0);
    const t2 = vpn.getState().lastUsedAt;
    assert.ok(t2 > t1);

    // Wait another 45ms (90ms since Call 1, 45ms since Call 2) -> must STILL be open!
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(mock.state.running, true);
    assert.equal(mock.state.stopCalls, 0);

    // Call 3 still reuses the same session
    fakeNow = 3000;
    await vpn.withMoodleFallback(async () => "call3");
    assert.equal(mock.state.startCalls.length, 1);
    assert.equal(vpn.getState().lastUsedAt, 3000);

    // Wait > 80ms after Call 3 -> timer fires and stops our session
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(mock.state.stopCalls, 1);
    assert.equal(mock.state.running, false);
    assert.equal(vpn.getState().hasOwnedSession, false);
  } finally {
    await mock.close();
  }
});

test("concurrent Moodle calls share a single VPN start and do not double-start", async () => {
  let moodleReachable = false;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      setTimeout(() => {
        state.running = true;
        state.daemonState = "connected";
        state.owner = msg.owner;
        state.startedAt = new Date().toISOString();
        moodleReachable = true;
        socket.write(`${JSON.stringify({ type: "started" })}\n`);
        socket.write(
          `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
        );
      }, 25);
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "darwin",
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
      idleTimeoutMs: 50,
    });

    const [r1, r2, r3] = await Promise.all([
      vpn.withMoodleFallback(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return "a";
      }),
      vpn.withMoodleFallback(async () => {
        await new Promise((r) => setTimeout(r, 40));
        return "b";
      }),
      vpn.withMoodleFallback(async () => "c"),
    ]);

    assert.deepEqual([r1, r2, r3], ["a", "b", "c"]);
    assert.equal(mock.state.startCalls.length, 1);
    assert.equal(mock.state.stopCalls, 0);
    assert.equal(vpn.getState().inFlightCount, 0);

    await new Promise((r) => setTimeout(r, 100));
    assert.equal(mock.state.stopCalls, 1);
    assert.equal(mock.state.running, false);
  } finally {
    await mock.close();
  }
});

test("idleTimeoutMs=0 disconnects own session immediately and close() stops own session on demand", async () => {
  let moodleReachable = false;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      moodleReachable = true;
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
      );
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });

    // Mode 1: idleTimeoutMs=0 -> immediate disconnect
    const vpnImmediate = createMoodleVpnFallback({
      helperClient: client,
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
      idleTimeoutMs: 0,
    });

    await vpnImmediate.withMoodleFallback(async () => "ok");
    assert.equal(mock.state.stopCalls, 1);
    assert.equal(mock.state.running, false);

    // Mode 2: explicit close() (CLI one-shot exit cleanup)
    moodleReachable = false;
    const vpnRetain = createMoodleVpnFallback({
      helperClient: client,
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
      idleTimeoutMs: 60000,
    });

    await vpnRetain.withMoodleFallback(async () => "ok");
    assert.equal(mock.state.running, true);
    assert.deepEqual(await vpnRetain.close(), { stopped: true });
    assert.equal(mock.state.stopCalls, 2);
    assert.equal(mock.state.running, false);
  } finally {
    await mock.close();
  }
});

test("close reports explicit stop errors, timeouts, and missing acknowledgements", async t => {
  for (const [reason, onStop] of [
    ["stop_failed", socket => socket.end('{"type":"error","code":"STOP_FAILED"}\n')],
    ["session_in_use", socket => socket.write('{"type":"error","code":"SESSION_IN_USE"}\n')],
    ["stop_timeout", () => {}],
    ["stop_unconfirmed", socket => socket.end('{"type":"exit","code":0}\n')],
  ]) {
    await t.test(reason, async () => {
      const mock = await startMockHelperServer({ onStop });
      try {
        const vpn = createMoodleVpnFallback({
          helperClient: createVpnHelperClient({ socketPath: mock.socketPath }),
          probe: async () => mock.state.running,
          readCredentials: async () => SAMPLE_CREDS,
          resolveCert: async () => SAMPLE_CERT,
          wait: yieldWait,
          stopTimeoutMs: 50,
        });
        await vpn.withMoodleFallback(async () => "started");
        assert.deepEqual(await vpn.close(), { stopped: false, reason });
        assert.equal(mock.state.stopCalls, 1);
      } finally {
        await mock.close();
      }
    });
  }
});

test("a retained VPN session rechecks helper state while its starting socket is still open", async () => {
  const mock = await startMockHelperServer();
  try {
    let probeCalls = 0;
    const vpn = createMoodleVpnFallback({
      helperClient: createVpnHelperClient({ socketPath: mock.socketPath }),
      probe: async () => {
        probeCalls++;
        return mock.state.running;
      },
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      now: () => 1000,
    });
    await vpn.withMoodleFallback(async () => "first");
    const probesAfterStart = probeCalls;
    for (const [state, cleanupFailed, reason] of [
      ["stopping", false, "session_stopping"],
      ["disconnecting", false, "session_stopping"],
      ["connected", true, "session_cleanup_failed"],
    ]) {
      mock.state.daemonState = state;
      mock.state.cleanupFailed = cleanupFailed;
      const statusesBefore = mock.state.statusCalls;
      assert.equal(vpn.getState().hasOwnedSession, true);
      await assert.rejects(vpn.withMoodleFallback(() => assert.fail("VPN is being torn down")),
        error => error.details?.reason === reason);
      assert.equal(mock.state.statusCalls, statusesBefore + 1);
    }
    assert.equal(probeCalls, probesAfterStart);
    assert.equal(mock.state.startCalls.length, 1);
  } finally {
    await mock.close();
  }
});

test("idle timer defers stop and refreshes lastUsedAt if helper status reports another client reusing session", async () => {
  let moodleReachable = false;
  let fakeNow = 1000;
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      state.clients = [msg.owner, "hoppi-desk"];
      moodleReachable = true;
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(
        `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
      );
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      platform: "darwin",
      probe: async () => moodleReachable,
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      wait: yieldWait,
      now: () => fakeNow,
      connectTimeoutMs: 2000,
      probeIntervalMs: 10,
      idleTimeoutMs: 50,
    });

    await vpn.withMoodleFallback(async () => "ok");
    assert.equal(vpn.getState().lastUsedAt, 1000);

    // First idle timeout fires while hoppi-desk is still listed -> must defer & refresh lastUsedAt
    fakeNow = 2000;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mock.state.stopCalls, 0);
    assert.equal(mock.state.running, true);
    assert.ok(vpn.getState().lastUsedAt >= 2000);

    // Now hoppi-desk finishes -> next idle timeout stops our session
    mock.state.clients = [VPN_OWNER];
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(mock.state.stopCalls, 1);
    assert.equal(mock.state.running, false);
  } finally {
    await mock.close();
  }
});

test("startAndWait does not fire a premature probe before tunnel-up and wakes immediately on tunnel-up", async () => {
  let moodleReachable = false;
  let probeCalls = 0;
  let tunnelUpSent = false;
  let probesBeforeTunnelUp = 0;

  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connecting";
      state.owner = msg.owner;
      socket.write(`${JSON.stringify({ type: "started" })}\n`);
      socket.write(`${JSON.stringify({ type: "log", line: "INFO:   Connected to gateway." })}\n`);
      setTimeout(() => {
        state.daemonState = "connected";
        moodleReachable = true;
        tunnelUpSent = true;
        socket.write(
          `${JSON.stringify({ type: "log", line: "INFO:   Tunnel is up and running." })}\n`
        );
      }, 40);
    },
  });

  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    const vpn = createMoodleVpnFallback({
      helperClient: client,
      probe: async () => {
        probeCalls++;
        if (probeCalls > 1 && !tunnelUpSent) {
          probesBeforeTunnelUp++;
        }
        return moodleReachable;
      },
      readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT,
      connectTimeoutMs: 2000,
      probeIntervalMs: 500,
      idleTimeoutMs: 0,
    });

    const t0 = Date.now();
    const res = await vpn.withMoodleFallback(async () => "ok");
    const elapsed = Date.now() - t0;

    assert.equal(res, "ok");
    assert.equal(probesBeforeTunnelUp, 0);
    // Should wake immediately on tunnel-up (~40ms), not wait for 500ms probeIntervalMs
    assert.ok(elapsed < 350, `Expected fast wakeup on tunnel-up, got ${elapsed}ms`);
  } finally {
    await mock.close();
  }
});

test("macOS reuses a legacy helper's connected session without attach", async t => {
  for (const initiallyReachable of [true, false]) {
    await t.test(initiallyReachable ? "initial probe succeeds" : "fallback verifies shared session", async () => {
      const mock = await startMockHelperServer({
        legacy: true, initialState: "connected", initialRunning: true, initialOwner: "hoppi-desk",
      });
      try {
        let probes = 0;
        const vpn = createMoodleVpnFallback({
          helperClient: createVpnHelperClient({ socketPath: mock.socketPath }),
          platform: "darwin",
          probe: async () => initiallyReachable || ++probes > 1,
        });
        assert.equal(await vpn.withMoodleFallback(async () => "reused"), "reused");
        assert.equal(mock.state.attachCalls, 0);
        assert.equal(mock.state.startCalls.length, 0);
        assert.equal(mock.state.stopCalls, 0);
      } finally {
        await mock.close();
      }
    });
  }
});

test("legacy helper and unverified ownership never receive a stop command", async () => {
  const mock = await startMockHelperServer({ legacy: true });
  try {
    const vpn = createMoodleVpnFallback({
      helperClient: createVpnHelperClient({ socketPath: mock.socketPath }),
      probe: async () => mock.state.running, readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT, idleTimeoutMs: 0, wait: yieldWait,
    });
    await vpn.withMoodleFallback(async () => "ok");
    assert.equal(mock.state.stopCalls, 0);
    assert.equal(mock.state.running, true);
  } finally { await mock.close(); }
});

test("operation arriving during idle ownership check waits for stop to settle", async () => {
  const mock = await startMockHelperServer();
  try {
    const client = createVpnHelperClient({ socketPath: mock.socketPath });
    const status = client.getStatus;
    const checking = Promise.withResolvers();
    const release = Promise.withResolvers();
    let holdIdleCheck = false;
    client.getStatus = async (...args) => {
      if (holdIdleCheck && mock.state.running) { checking.resolve(); await release.promise; }
      return status(...args);
    };
    const vpn = createMoodleVpnFallback({
      helperClient: client, probe: async () => mock.state.running, readCredentials: async () => SAMPLE_CREDS,
      resolveCert: async () => SAMPLE_CERT, idleTimeoutMs: 20, wait: yieldWait,
    });
    await vpn.withMoodleFallback(async () => "first");
    holdIdleCheck = true;
    await checking.promise;
    let calls = 0;
    const next = vpn.withMoodleFallback(async () => ++calls);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(calls, 0);
    release.resolve();
    assert.equal(await next, 1);
    await vpn.close();
  } finally { await mock.close(); }
});

test("live VPN policy changes retire a held helper only after active operations finish", async t => {
  const mock = await startMockHelperServer({
    onStart: ({ msg, socket, state }) => {
      state.running = true;
      state.daemonState = "connected";
      state.owner = msg.owner;
      socket.write(JSON.stringify({ type: "started" }) + "\n");
    },
  });
  t.after(() => mock.close());
  const env = { UNIVERSITY_FETCH_VPN_MODE: "helper" };
  const vpn = createMoodleVpnFallback({
    env, runtimeConfig: {}, socketPath: mock.socketPath, probe: async () => mock.state.running,
    readCredentials: async () => SAMPLE_CREDS, resolveCert: async () => SAMPLE_CERT,
    wait: yieldWait, idleTimeoutMs: 50, connectTimeoutMs: 2000, probeIntervalMs: 10,
  });
  for (const mode of ["external", "disabled"]) {
    env.UNIVERSITY_FETCH_VPN_MODE = "helper";
    await vpn.withMoodleFallback(async () => true);
    assert.equal(vpn.getState().timerActive, true);
    env.UNIVERSITY_FETCH_VPN_MODE = mode;
    if (mode === "external") {
      await vpn.withMoodleFallback(async () => {
        assert.equal(vpn.getState().timerActive, false);
        assert.equal(vpn.getState().inFlightCount, 1);
        await new Promise(resolve => setTimeout(resolve, 90));
        assert.equal(mock.state.stopCalls, 0);
        env.UNIVERSITY_FETCH_VPN_MODE = "disabled";
        await assert.rejects(vpn.withMoodleFallback(assert.fail), { code: "VPN_UNAVAILABLE" });
        assert.equal(mock.state.stopCalls, 0);
      });
    } else {
      await assert.rejects(vpn.withMoodleFallback(assert.fail), { code: "VPN_UNAVAILABLE" });
    }
    assert.equal(vpn.getState().hasOwnedSession, false);
    assert.equal(mock.state.stopCalls, mode === "external" ? 1 : 2);
  }
});

async function callerVpn(t) {
  const mock = await startMockHelperServer();
  t.after(async () => {
    await closeMoodleVpnSession();
    await mock.close();
  });
  const env = { UNIVERSITY_FETCH_VPN_MODE: "helper" };
  const runtimeConfig = { vpn: { socket_path: mock.socketPath, idle_timeout_ms: 60000 } };
  return { state: mock.state, options: {
    env, runtimeConfig, probe: async () => mock.state.running,
    readCredentials: async () => SAMPLE_CREDS, resolveCert: async () => SAMPLE_CERT,
    wait: yieldWait, connectTimeoutMs: 2000, probeIntervalMs: 10,
  } };
}

test("caller-specific wrappers share one start and retain the tunnel across overlapping calls", async t => {
  const { state, options } = await callerVpn(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const run = op => withMoodleVpnFallback(op, { ...options, env: { ...options.env },
    runtimeConfig: structuredClone(options.runtimeConfig), probe: async () => state.running });
  const slow = run(async () => { entered.resolve(); await release.promise; });
  try {
    await Promise.all([run(async () => 1), run(async () => 2), entered.promise]);
    assert.equal(state.startCalls.length, 1);
    assert.equal(state.stopCalls, 0);
    assert.equal(state.running, true);
  } finally {
    release.resolve();
    await slow;
  }
  await closeMoodleVpnSession();
  assert.equal(state.stopCalls, 1);
});

test("disabled public Moodle and mixed requests retire retained sessions before browser work", async t => {
  const { DedicatedBrowser } = await import("../src/browser/context.mjs");
  const { state, options } = await callerVpn(t);
  const controller = createMoodleVpnFallback(options);
  t.mock.method(DedicatedBrowser, "launch", async () => {
    assert.equal(controller.getState().hasOwnedSession, false);
    return { guard: { audit: {} }, close: async () => {}, withPage: async () => ({ courses: [], warnings: [] }) };
  });
  for (const source of ["moodle", "all"]) {
    options.env.UNIVERSITY_FETCH_VPN_MODE = "helper";
    await controller.withMoodleFallback(async () => true);
    assert.equal(controller.getState().timerActive, true);
    options.env.UNIVERSITY_FETCH_VPN_MODE = "disabled";
    const request = listCourses({ ...options, source, vpnFallback: controller.withMoodleFallback });
    if (source === "moodle") await assert.rejects(request, { code: "VPN_UNAVAILABLE" });
    else await request;
    assert.equal(controller.getState().hasOwnedSession, false);
    assert.equal(controller.getState().timerActive, false);
    assert.equal(state.stopCalls, source === "moodle" ? 1 : 2);
  }
});

test("a pending external call permits first helper initialization and defers retirement", async t => {
  const { state, options } = await callerVpn(t);
  const { env } = options;
  env.UNIVERSITY_FETCH_VPN_MODE = "external";
  const controller = createMoodleVpnFallback({ ...options, probe: async () =>
    env.UNIVERSITY_FETCH_VPN_MODE === "external" || state.running });
  await controller.withMoodleFallback(async () => {
    env.UNIVERSITY_FETCH_VPN_MODE = "helper";
    await controller.withMoodleFallback(async () => assert.equal(controller.getState().inFlightCount, 2));
    assert.equal(state.startCalls.length, 1);
    env.UNIVERSITY_FETCH_VPN_MODE = "disabled";
    await assert.rejects(listCourses({ source: "moodle", env, runtimeConfig: options.runtimeConfig,
      vpnFallback: controller.withMoodleFallback }), { code: "VPN_UNAVAILABLE" });
    assert.equal(state.stopCalls, 0);
  });
  assert.equal(state.stopCalls, 1);
});
