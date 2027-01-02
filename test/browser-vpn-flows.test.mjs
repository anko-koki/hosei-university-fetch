// Feature-based test suite: phase1to5-integrated-r1-login-vpn.test.mjs + phase1to5-integrated-r2-browser-vpn.test.mjs
// Reorganized from history-round files; test logic preserved verbatim.

import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import test from "node:test";
import { chromium } from "playwright";
import { DedicatedBrowser, openManualLoginBrowser, stopDedicatedBrowser } from "../src/browser/context.mjs";
import { VpnUnavailableError } from "../src/core/schema.mjs";
import { MOODLE_HOST, VPN_OWNER, createMoodleVpnFallback } from "../src/core/vpn.mjs";
import crypto from "node:crypto";

/* === former phase1to5-integrated-r1-login-vpn.test.mjs === */
{
const SAMPLE_CREDS = { username: "sample-user", password: "super-secret-password-123" };
const SAMPLE_CERT = "c".repeat(64);
const yieldWait = () => new Promise((resolve) => setTimeout(resolve, 5));
const TEST_BROWSER_OPTIONS = Object.freeze({
  useMockKeychain: process.platform === "darwin",
  timeoutMs: 10_000,
});

function makeFakeHelper({ initial = {}, onStart, onStop } = {}) {
  const state = {
    running: true,
    activeSession: false,
    daemonState: "disconnected",
    owner: null,
    lastError: null,
    statusCalls: 0,
    startCalls: [],
    stopCalls: 0,
    attachCalls: 0,
    detachCalls: 0,
    ...initial,
  };
  let activeHandle = null;
  const client = {
    socketPath: `/tmp/uf-p15r1-fake-${Math.random().toString(36).slice(2)}.sock`,
    async getStatus() {
      state.statusCalls++;
      return {
        running: state.running,
        version: "1.2.2",
        capabilities: ["stop_owned", "attach"],
        supportsOwnedStop: true,
        supportsAttach: true,
        supportsVaultCredentials: false,
        state: state.daemonState,
        cleanupFailed: false,
        activeSession: state.activeSession,
        owner: state.owner,
        clients: null,
        socketPath: client.socketPath,
        lastError: state.lastError,
      };
    },
    launch({ params, onStarted = () => {}, onLog = () => {}, onExit = () => {} }) {
      state.startCalls.push({ ...params });
      let alive = true;
      const handle = {
        isAlive: () => alive,
        detach: () => {
          state.detachCalls++;
          alive = false;
        },
        async stop() {
          state.stopCalls++;
          if (onStop) {
            return onStop({
              state,
              handle,
              exit: (code = 0) => {
                alive = false;
                onExit({ code });
              },
            });
          }
          state.activeSession = false;
          state.daemonState = "disconnected";
          state.owner = null;
          alive = false;
          onExit({ code: 0 });
          return { stopped: true };
        },
      };
      activeHandle = handle;
      queueMicrotask(() => {
        if (onStart) {
          onStart({ params, state, onStarted, onLog, onExit, handle });
          return;
        }
        state.activeSession = true;
        state.daemonState = "connected";
        state.owner = params.owner;
        onStarted();
        onLog("INFO:   Tunnel is up and running.");
      });
      return handle;
    },
    async attach() {
      state.attachCalls++;
      return { attached: false, client: null, release: () => {} };
    },
  };
  return { client, state, getActiveHandle: () => activeHandle };
}

function makeController(helper, { mode = "helper", probe } = {}) {
  return createMoodleVpnFallback({
    helperClient: helper.client,
    platform: "linux",
    mode,
    env: {},
    runtimeConfig: {},
    probe: probe ?? (async () => helper.state.activeSession),
    readCredentials: async () => SAMPLE_CREDS,
    resolveCert: async () => SAMPLE_CERT,
    wait: yieldWait,
    connectTimeoutMs: 1500,
    probeIntervalMs: 5,
    idleTimeoutMs: 50,
    stopTimeoutMs: 200,
  });
}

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

async function cleanupDedicatedBrowser(profileDir, port) {
  const pidMarker = path.join(profileDir, ".university-fetch-browser.pid");
  let pid = null;
  try {
    const parsed = Number(fs.readFileSync(pidMarker, "utf8").trim());
    if (Number.isSafeInteger(parsed) && parsed > 1) pid = parsed;
  } catch {
    // No dedicated browser pid marker was written.
  }
  await stopDedicatedBrowser({ profileDir, port, runtimeConfig: {} }).catch(() => {});
  if (pid !== null && isProcessAlive(pid)) {
    const kill = (signal) => {
      if (process.platform !== "win32") {
        try {
          process.kill(-pid, signal);
        } catch {}
      }
      try {
        process.kill(pid, signal);
      } catch {}
    };
    kill("SIGTERM");
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (isProcessAlive(pid)) kill("SIGKILL");
  }
  for (const marker of [
    pidMarker,
    path.join(profileDir, ".university-fetch-browser.mode"),
    path.join(profileDir, ".university-fetch-browser.identity"),
  ]) {
    fs.rmSync(marker, { force: true });
  }
  fs.rmSync(profileDir, { recursive: true, force: true });
}

async function launchRunningDedicatedBrowser(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const port = await getFreePort();
  const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
  delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
  t.after(async () => {
    try {
      await cleanupDedicatedBrowser(dir, port);
    } finally {
      if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
      else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
    }
  });
  const operation = await DedicatedBrowser.launch({
    profileDir: dir,
    port,
    runtimeConfig: {},
    ...TEST_BROWSER_OPTIONS,
  });
  await operation.close();
  assert.equal(await cdpAlive(port), true, "dedicated CDP daemon must stay alive after close()");
  return { dir, port };
}

test(
  "P15R1-F1: helper manual login starts owned VPN, survives normal close, and releases only on explicit close",
  async (t) => {
    const helper = makeFakeHelper();
    const controller = makeController(helper);
    t.after(() => controller.close({ includeManualLogin: true }).catch(() => {}));

    const acquired = await controller.acquireForManualLogin();
    assert.deepEqual(acquired, { mode: "helper", via: "helper", owned: true, retained: true });
    assert.equal(helper.state.startCalls.length, 1);
    assert.equal(helper.state.startCalls[0].owner, VPN_OWNER);
    assert.equal(helper.state.startCalls[0].mode, "split");
    assert.equal(helper.getActiveHandle().isAlive(), true);
    assert.equal(controller.getState().hasOwnedSession, true);
    assert.equal(controller.getState().retainedForManualLogin, true);
    assert.equal(controller.getState().timerActive, false);

    // The idle timer must not tear down a manual-login tunnel.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(helper.state.stopCalls, 0);
    assert.equal(helper.state.activeSession, true);

    // Normal CLI exit calls close(): detach cleanly without stopping the tunnel.
    const closed = await controller.close();
    assert.equal(closed.stopped, false);
    assert.equal(helper.state.stopCalls, 0);
    assert.equal(helper.state.activeSession, true);
    assert.equal(helper.state.detachCalls, 1);
    assert.equal(controller.getState().hasOwnedSession, false);
    assert.equal(controller.getState().retainedForManualLogin, false);

    // Explicit includeManualLogin close stops the university-fetch-owned tunnel.
    const helper2 = makeFakeHelper();
    const controller2 = makeController(helper2);
    t.after(() => controller2.close({ includeManualLogin: true }).catch(() => {}));
    const acquired2 = await controller2.acquireForManualLogin();
    assert.equal(acquired2.owned, true);
    const released = await controller2.close({ includeManualLogin: true });
    assert.deepEqual(released, { stopped: true });
    assert.equal(helper2.state.stopCalls, 1);
    assert.equal(helper2.state.activeSession, false);
    assert.equal(controller2.getState().hasOwnedSession, false);
  }
);

test(
  "P15R1-F1: manual-login acquisition handles external, disabled, direct and absent-helper modes",
  async () => {
    // Helper mode with Moodle already reachable must not query or start the helper.
    const directClient = {
      socketPath: "/tmp/uf-p15r1-direct-unused.sock",
      getStatus: () => assert.fail("direct reachability must not query helper status"),
      launch: () => assert.fail("direct reachability must not start a tunnel"),
      attach: () => assert.fail("direct reachability must not attach"),
    };
    const direct = createMoodleVpnFallback({
      helperClient: directClient,
      platform: "linux",
      mode: "helper",
      probe: async () => true,
    });
    assert.deepEqual(await direct.acquireForManualLogin(), {
      mode: "helper",
      via: "direct",
      owned: false,
      retained: false,
    });

    // External mode: reachable is direct, unreachable fails without touching the helper.
    let externalProbes = 0;
    const externalOk = createMoodleVpnFallback({
      mode: "external",
      probe: async () => {
        externalProbes++;
        return true;
      },
      helperClient: { getStatus: () => assert.fail("external mode must not contact the helper") },
    });
    assert.deepEqual(await externalOk.acquireForManualLogin(), {
      mode: "external",
      via: "direct",
      owned: false,
      retained: false,
    });
    assert.equal(externalProbes, 1);

    const externalBad = createMoodleVpnFallback({
      mode: "external",
      probe: async () => false,
      helperClient: { getStatus: () => assert.fail("external mode must not contact the helper") },
    });
    await assert.rejects(
      () => externalBad.acquireForManualLogin(),
      (error) =>
        error.code === "VPN_UNAVAILABLE" &&
        error.details?.reason === "vpn_required" &&
        error.details?.vpn_mode === "external"
    );

    // Disabled mode fails fast and never contacts the helper.
    const disabled = createMoodleVpnFallback({
      mode: "disabled",
      helperClient: { getStatus: () => assert.fail("disabled mode must not contact the helper") },
    });
    await assert.rejects(
      () => disabled.acquireForManualLogin(),
      (error) =>
        error.code === "VPN_UNAVAILABLE" &&
        error.details?.reason === "moodle_disabled" &&
        error.details?.vpn_mode === "disabled"
    );

    // Helper absent fails with VPN_UNAVAILABLE and never starts anything.
    const helper = makeFakeHelper();
    helper.state.running = false;
    const controller = makeController(helper);
    await assert.rejects(
      () => controller.acquireForManualLogin(),
      (error) =>
        error.code === "VPN_UNAVAILABLE" && error.details?.reason === "helper_unavailable"
    );
    assert.equal(helper.state.startCalls.length, 0);
  }
);

test("P15R1-F1: explicit manual-login release never stops another client's VPN session", async (t) => {
  const helper = makeFakeHelper();
  const controller = makeController(helper);
  t.after(() => controller.close({ includeManualLogin: true }).catch(() => {}));

  await controller.acquireForManualLogin();
  assert.equal(helper.state.owner, VPN_OWNER);
  // Simulate another client taking over the helper session before explicit release.
  helper.state.owner = "hoppii-desk";
  helper.state.activeSession = true;
  const released = await controller.close({ includeManualLogin: true });
  assert.equal(released.stopped, false);
  assert.equal(helper.state.stopCalls, 0);
  assert.equal(helper.state.activeSession, true);
  assert.equal(helper.state.owner, "hoppii-desk");
});

test(
  "P15R1-F1: failed Chromium launch after helper VPN acquisition releases the owned manual-login tunnel",
  async (t) => {
    const helper = makeFakeHelper();
    const controller = makeController(helper);
    t.after(() => controller.close({ includeManualLogin: true }).catch(() => {}));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r1-launch-fail-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const port = await getFreePort();
    t.mock.method(chromium, "executablePath", () => path.join(dir, "missing-chromium"));

    await assert.rejects(
      () =>
        openManualLoginBrowser({
          source: "moodle",
          profileDir: path.join(dir, "profile"),
          port,
          env: {},
          runtimeConfig: {},
          vpnMode: "helper",
          probe: async () => helper.state.activeSession,
          vpnFallback: controller.withMoodleFallback,
        }),
      (error) => error.code === "BROWSER_LAUNCH_ERROR"
    );
    assert.equal(helper.state.startCalls.length, 1);
    assert.equal(helper.state.startCalls[0].owner, VPN_OWNER);
    assert.equal(helper.state.stopCalls, 1);
    assert.equal(helper.state.activeSession, false);
    assert.equal(controller.getState().hasOwnedSession, false);
  }
);

test(
  "P15R1-F1: stopDedicatedBrowser safely releases a university-fetch-owned manual-login VPN session",
  async (t) => {
    const helper = makeFakeHelper();
    const controller = makeController(helper);
    t.after(() => controller.close({ includeManualLogin: true }).catch(() => {}));
    await controller.acquireForManualLogin();
    assert.equal(helper.state.activeSession, true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r1-browser-stop-"));
    const port = await getFreePort();
    t.after(() => cleanupDedicatedBrowser(dir, port));

    const stopped = await stopDedicatedBrowser({
      profileDir: dir,
      port,
      env: {},
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(helper.state.stopCalls, 1);
    assert.equal(helper.state.activeSession, false);
    assert.equal(controller.getState().hasOwnedSession, false);
  }
);

test("P15R1-F1: browser-stop tolerates an absent or unconfigured VPN helper", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r1-browser-stop-safe-"));
  const port = await getFreePort();
  try {
    const stopped = await stopDedicatedBrowser({
      profileDir: dir,
      port,
      env: { UNIVERSITY_FETCH_VPN_SOCKET_PATH: path.join(dir, "missing-helper.sock") },
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "P15R1-F8: invalid login source rejects before any VPN or browser side effects",
  { timeout: 60_000 },
  async (t) => {
    const { dir, port } = await launchRunningDedicatedBrowser(t, "uf-p15r1-f8-");
    const pidMarker = path.join(dir, ".university-fetch-browser.pid");
    const pidBefore = fs.readFileSync(pidMarker, "utf8");
    const calls = [];
    const vpnFallback = (...args) => {
      calls.push(["fallback", args]);
      throw new Error("invalid source must not run the VPN fallback");
    };
    vpnFallback.preflight = (...args) => {
      calls.push(["preflight", args]);
      throw new Error("invalid source must not run VPN preflight");
    };
    vpnFallback.acquireForManualLogin = (...args) => {
      calls.push(["acquireForManualLogin", args]);
      throw new Error("invalid source must not acquire a VPN");
    };
    vpnFallback.retireIfDisabled = (...args) => {
      calls.push(["retireIfDisabled", args]);
      return Promise.resolve();
    };
    vpnFallback.close = (...args) => {
      calls.push(["close", args]);
      throw new Error("invalid source must not close a VPN");
    };

    for (const source of ["hoppii", "site", "typo", "", "   ", 42, null]) {
      await assert.rejects(
        () =>
          openManualLoginBrowser({
            source,
            profileDir: dir,
            port,
            env: {},
            runtimeConfig: {},
            vpnFallback,
          }),
        (error) =>
          error.code === "INVALID_ARGUMENT" &&
          error.message === "Invalid login source. Specify --source webclass, moodle, or all."
      );
    }
    assert.equal(calls.length, 0);
    assert.equal(await cdpAlive(port), true, "running dedicated browser must remain untouched");
    assert.equal(fs.readFileSync(pidMarker, "utf8"), pidBefore);
    assert.equal(isProcessAlive(Number(pidBefore)), true);
  }
);

test(
  "P15R1-F1: Moodle manual-login acquisition failure fails fast and leaves a running browser untouched",
  { timeout: 60_000 },
  async (t) => {
    const { dir, port } = await launchRunningDedicatedBrowser(t, "uf-p15r1-f1-preserve-");
    const pidMarker = path.join(dir, ".university-fetch-browser.pid");
    const pidBefore = fs.readFileSync(pidMarker, "utf8");
    let acquireCalls = 0;
    let closeCalls = 0;
    let retireCalls = 0;
    const failure = new VpnUnavailableError("共有VPNヘルパーを利用できません。", {
      reason: "helper_unavailable",
      moodle_host: MOODLE_HOST,
    });
    const vpnFallback = async () => assert.fail("manual login must not run a Moodle operation");
    vpnFallback.retireIfDisabled = async () => {
      retireCalls++;
    };
    vpnFallback.acquireForManualLogin = async () => {
      acquireCalls++;
      throw failure;
    };
    vpnFallback.close = async () => {
      closeCalls++;
    };

    await assert.rejects(
      () =>
        openManualLoginBrowser({
          source: "moodle",
          profileDir: dir,
          port,
          env: {},
          runtimeConfig: { vpn: { mode: "helper" } },
          vpnFallback,
        }),
      (error) => error === failure
    );
    assert.equal(acquireCalls, 1);
    assert.equal(closeCalls, 0);
    assert.equal(retireCalls, 0);
    assert.equal(await cdpAlive(port), true, "running dedicated browser must remain untouched");
    assert.equal(fs.readFileSync(pidMarker, "utf8"), pidBefore);
    assert.equal(isProcessAlive(Number(pidBefore)), true);
  }
);

test(
  "P15R1-F2: session-only and persistent cookies survive across two independent CLI CDP processes",
  { timeout: 90_000 },
  async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r1-cdp-")));
    const port = await getFreePort();
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupDedicatedBrowser(dir, port);
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
      }
    });

    // 1. Launch the dedicated CDP browser (login-style), set both cookie kinds, then close only the client handle.
    const fixture = await DedicatedBrowser.launch({
      profileDir: dir,
      port,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    const sessionValue = "session-only-cookie-P15R1-F2";
    const persistentValue = "persistent-cookie-P15R1-F2";
    const persistentExpires = Math.floor(Date.now() / 1000) + 3600;
    try {
      await fixture._context.addCookies([
        {
          url: `https://${MOODLE_HOST}`,
          name: "UF_P15R1_SESSION",
          value: sessionValue,
        },
        {
          url: `https://${MOODLE_HOST}`,
          name: "UF_P15R1_PERSISTENT",
          value: persistentValue,
          expires: persistentExpires,
        },
      ]);
    } finally {
      await fixture.close();
    }
    assert.equal(await cdpAlive(port), true, "CDP daemon must stay alive after login-style close");

    // 2. Two independent child Node processes connect via default CDP transport and exit cleanly.
    const contextModuleUrl = new URL("../src/browser/context.mjs", import.meta.url).href;
    const childScript = `
      import { DedicatedBrowser } from ${JSON.stringify(contextModuleUrl)};
      const operation = await DedicatedBrowser.launch({
        profileDir: ${JSON.stringify(dir)},
        port: ${port},
        runtimeConfig: {},
        useMockKeychain: process.platform === "darwin",
        timeoutMs: 10000,
      });
      let cookies = [];
      try {
        cookies = (await operation._context.cookies()).filter(
          (cookie) => cookie.name === "UF_P15R1_SESSION" || cookie.name === "UF_P15R1_PERSISTENT"
        );
      } finally {
        await operation.close();
      }
      console.log(JSON.stringify({ pid: process.pid, cookies }));
    `;
    const childEnv = { ...process.env };
    delete childEnv.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete childEnv.DEBUG;
    delete childEnv.NODE_DEBUG;
    for (let i = 0; i < 2; i++) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
        encoding: "utf8",
        env: childEnv,
        timeout: 30_000,
      });
      assert.equal(
        child.status,
        0,
        `child process ${i + 1} failed: ${child.stderr || child.error?.message || ""}`
      );
      const output = child.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .pop();
      const parsed = JSON.parse(output);
      const session = parsed.cookies.find((cookie) => cookie.name === "UF_P15R1_SESSION");
      const persistent = parsed.cookies.find(
        (cookie) => cookie.name === "UF_P15R1_PERSISTENT"
      );
      assert.ok(session, `child process ${i + 1} must see the session-only cookie`);
      assert.ok(persistent, `child process ${i + 1} must see the persistent cookie`);
      assert.equal(session.value, sessionValue);
      assert.equal(persistent.value, persistentValue);
      assert.equal(session.expires, -1, "session-only cookie must remain a session cookie");
      assert.ok(
        persistent.expires > Math.floor(Date.now() / 1000),
        "persistent cookie must keep its future expiry"
      );
    }
    assert.equal(
      await cdpAlive(port),
      true,
      "CDP daemon must remain alive after both independent child processes exit"
    );
  }
);
}

/* === former phase1to5-integrated-r2-browser-vpn.test.mjs === */
{
const HEADLESS_LINUX =
  process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

const TEST_BROWSER_OPTIONS = Object.freeze({
  useMockKeychain: process.platform === "darwin",
  headlessLaunch: HEADLESS_LINUX,
  timeoutMs: 10_000,
});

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

async function cleanupProfile(profileDir, port) {
  let pid = null;
  try {
    const parsed = Number(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
    );
    if (Number.isSafeInteger(parsed) && parsed > 1) pid = parsed;
  } catch {
    // no marker
  }
  try {
    await stopDedicatedBrowser({
      profileDir,
      port,
      env: { UNIVERSITY_FETCH_CONFIG_DIR: path.join(path.dirname(profileDir), "cleanup-config") },
      runtimeConfig: {},
      releaseManualLoginVpn: false,
    });
  } catch {
    // cleanup continues below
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

function runNodeScript(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error("child process timed out"));
    }, 45_000);
    timer.unref?.();
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`child process failed (${code}): ${stderr || stdout}`));
        return;
      }
      const output = stdout.trim().split("\n").filter(Boolean).pop();
      try {
        resolve({ raw: stdout, parsed: JSON.parse(output) });
      } catch (err) {
        reject(err);
      }
    });
  });
}

function createMockVpnHelper(socketPath, flagFile, { initialOwner = null, initialReleaseToken = null } = {}) {
  const state = {
    session: null,
    startRequests: [],
    stopRequests: [],
    statusRequests: 0,
    sockets: new Set(),
  };
  if (initialOwner !== null) {
    state.session = {
      owner: initialOwner,
      release_token: initialReleaseToken ?? crypto.randomBytes(24).toString("base64url"),
      started_at: new Date().toISOString(),
    };
  }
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

  const server = net.createServer((socket) => {
    state.sockets.add(socket);
    let buffer = "";
    let startedToken = null;
    socket.on("error", () => {});
    socket.on("close", () => {
      state.sockets.delete(socket);
    });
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
          state.statusRequests++;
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
            lastDisconnectReason: null,
            lastSessionEndedAt: null,
            lastSessionDurationSec: null,
            recentLogs: [],
            circuitBreaker: { open: false },
          });
        } else if (msg?.type === "start") {
          state.startRequests.push({
            owner: msg.owner,
            mode: msg.mode,
          });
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
            owner: typeof msg.owner === "string" && msg.owner ? msg.owner : "client",
            release_token: token,
            started_at: new Date().toISOString(),
          };
          startedToken = token;
          writeFlag();
          send(socket, { type: "started", release_token: token });
          send(socket, { type: "log", line: "INFO:   Tunnel is up and running." });
        } else if (msg?.type === "attach") {
          if (!state.session) {
            send(socket, { type: "error", code: "SESSION_NOT_CONNECTED", message: "No connected session." });
          } else {
            send(socket, { type: "attached", client: "lease:mock" });
          }
        } else if (msg?.type === "stop_owned" || msg?.type === "stop") {
          state.stopRequests.push({
            owner: msg.owner,
            release_token: msg.release_token,
            same_start_connection: startedToken !== null && startedToken === state.session?.release_token,
          });
          const session = state.session;
          if (!session) {
            send(socket, {
              type: "stopped",
              ok: true,
              wasRunning: false,
              state: "disconnected",
            });
            continue;
          }
          const sameConnectionAllowed =
            startedToken !== null && startedToken === session.release_token;
          const token = msg.release_token;
          const tokenMatches =
            typeof token === "string" &&
            token.length > 0 &&
            token.length === session.release_token.length &&
            crypto.timingSafeEqual(Buffer.from(token), Buffer.from(session.release_token));
          const ownerMatches = msg.owner === session.owner;
          if (!(sameConnectionAllowed || (tokenMatches && ownerMatches))) {
            send(socket, {
              type: "error",
              code: "NOT_OWNER",
              message: "Use the connection that started this session.",
            });
            continue;
          }
          state.session = null;
          writeFlag();
          send(socket, {
            type: "stopped",
            ok: true,
            wasRunning: true,
            state: "disconnected",
          });
        } else {
          send(socket, { type: "error", code: "UNKNOWN_COMMAND", message: "Unknown command type." });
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

test(
  "P15R2-F1: two-process browser-stop releases retained manual-login VPN via persisted release token",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r2-f1-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const socketPath = path.join(root, "helper.sock");
    const flagFile = path.join(root, "tunnel-up.flag");
    const port = await getFreePort();
    const helper = createMockVpnHelper(socketPath, flagFile);
    await helper.listen();
    t.after(async () => {
      await cleanupProfile(profileDir, port);
      await helper.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    });

    const childEnv = makeCleanEnv(configDir, {
      UNIVERSITY_FETCH_VPN_SOCKET_PATH: socketPath,
      UNIVERSITY_FETCH_VPN_MODE: "helper",
    });
    const contextUrl = new URL("../src/browser/context.mjs", import.meta.url).href;
    const vpnUrl = new URL("../src/core/vpn.mjs", import.meta.url).href;
    const params = { profileDir, port, flagFile };
    const envWithParams = { ...childEnv, UF_TEST_PARAMS: JSON.stringify(params) };

    // Process 1 acquires an owned VPN session and opens the headed login browser,
    // then exits via the normal CLI close path (retaining the tunnel).
    const child1Script = `
      import fs from "node:fs";
      import { openManualLoginBrowser } from ${JSON.stringify(contextUrl)};
      import { closeMoodleVpnSession } from ${JSON.stringify(vpnUrl)};
      const params = JSON.parse(process.env.UF_TEST_PARAMS);
      let result;
      try {
        result = await openManualLoginBrowser({
          source: "moodle",
          profileDir: params.profileDir,
          port: params.port,
          env: process.env,
          runtimeConfig: {},
          vpnMode: "helper",
          probe: async () => fs.existsSync(params.flagFile),
          useMockKeychain: process.platform === "darwin",
          headlessLaunch:
            process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
        });
      } finally {
        await closeMoodleVpnSession();
      }
      process.stdout.write(JSON.stringify(result));
    `;
    const first = await runNodeScript(child1Script, envWithParams);
    assert.equal(first.parsed.ok, true);
    assert.equal(first.parsed.reused, false);
    assert.equal(helper.state.startRequests.length, 1);
    assert.equal(helper.state.startRequests[0].owner, VPN_OWNER);
    assert.ok(helper.state.session, "helper tunnel must stay active after process 1 exits");
    assert.equal(helper.state.stopRequests.length, 0);

    const token = helper.state.session.release_token;
    assert.equal(first.raw.includes(token), false, "release token must never appear in CLI output");
    assert.equal(first.raw.includes("release_token"), false);

    const markerPath = path.join(profileDir, ".manual-login-vpn.json");
    assert.equal(fs.existsSync(markerPath), true, "manual-login VPN marker must be persisted");
    assert.equal(fs.statSync(markerPath).mode & 0o777, 0o600, "marker must be private (0600)");
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    assert.equal(marker.version, 1);
    assert.equal(marker.owner, VPN_OWNER);
    assert.equal(marker.release_token, token);
    assert.equal(marker.socket_path, socketPath);
    assert.equal(typeof marker.created_at, "string");
    assert.equal(Number.isNaN(Date.parse(marker.created_at)), false);
    assert.equal(await cdpAlive(port), true, "browser must remain alive after process 1 exits");

    // Process 2 runs browser-stop in a separate process with an empty controller registry.
    const child2Script = `
      import { stopDedicatedBrowser } from ${JSON.stringify(contextUrl)};
      const params = JSON.parse(process.env.UF_TEST_PARAMS);
      const result = await stopDedicatedBrowser({
        profileDir: params.profileDir,
        port: params.port,
        env: process.env,
        runtimeConfig: {},
      });
      process.stdout.write(JSON.stringify(result));
    `;
    const second = await runNodeScript(child2Script, envWithParams);
    assert.equal(second.parsed.ok, true);
    assert.equal(second.parsed.stopped, true);
    assert.equal(second.raw.includes(token), false, "release token must never appear in stop output");
    assert.equal(second.raw.includes("release_token"), false);
    assert.equal(helper.state.session, null, "helper session must be stopped by process 2");
    assert.equal(helper.state.stopRequests.length, 1);
    assert.equal(helper.state.stopRequests[0].owner, VPN_OWNER);
    assert.equal(helper.state.stopRequests[0].release_token, token);
    assert.equal(fs.existsSync(flagFile), false);
    assert.equal(fs.existsSync(markerPath), false, "marker must be removed after successful stop");
    assert.equal(await cdpAlive(port), false, "browser must be stopped");
    assert.equal(
      fs.existsSync(path.join(profileDir, ".university-fetch-browser.pid")),
      false
    );
  }
);

test(
  "P15R2-F1: browser-stop never stops another client's tunnel when the persisted token mismatches",
  { timeout: 60_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r2-f1-neg-")));
    const profileDir = path.join(root, "profile");
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const socketPath = path.join(root, "helper.sock");
    const flagFile = path.join(root, "tunnel-up.flag");
    const port = await getFreePort();
    const currentToken = crypto.randomBytes(24).toString("base64url");
    const staleToken = crypto.randomBytes(24).toString("base64url");
    const helper = createMockVpnHelper(socketPath, flagFile, {
      initialOwner: VPN_OWNER,
      initialReleaseToken: currentToken,
    });
    await helper.listen();
    t.after(async () => {
      await helper.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    });

    const markerPath = path.join(profileDir, ".manual-login-vpn.json");
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        version: 1,
        owner: VPN_OWNER,
        release_token: staleToken,
        socket_path: socketPath,
        created_at: new Date().toISOString(),
      }),
      { mode: 0o600 }
    );

    const childEnv = makeCleanEnv(configDir, {
      UNIVERSITY_FETCH_VPN_SOCKET_PATH: socketPath,
      UNIVERSITY_FETCH_VPN_MODE: "helper",
      UF_TEST_PARAMS: JSON.stringify({ profileDir, port }),
    });
    const contextUrl = new URL("../src/browser/context.mjs", import.meta.url).href;
    const childScript = `
      import { stopDedicatedBrowser } from ${JSON.stringify(contextUrl)};
      const params = JSON.parse(process.env.UF_TEST_PARAMS);
      const result = await stopDedicatedBrowser({
        profileDir: params.profileDir,
        port: params.port,
        env: process.env,
        runtimeConfig: {},
      });
      process.stdout.write(JSON.stringify(result));
    `;
    const result = await runNodeScript(childScript, childEnv);
    assert.equal(result.parsed.ok, true);
    assert.equal(helper.state.stopRequests.length, 1);
    assert.equal(helper.state.stopRequests[0].owner, VPN_OWNER);
    assert.equal(helper.state.stopRequests[0].release_token, staleToken);
    assert.ok(helper.state.session, "other client's tunnel must remain active");
    assert.equal(helper.state.session.release_token, currentToken);
    assert.equal(helper.state.session.owner, VPN_OWNER);
    assert.equal(fs.existsSync(flagFile), true);
    assert.equal(fs.existsSync(markerPath), false, "not-owned marker is cleaned up");
  }
);

test(
  "P15R2-F2: repeated manual login preserves session-only and persistent LMS cookies",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r2-f2-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const port = await getFreePort();
    const env = makeCleanEnv(configDir);
    t.after(async () => {
      await cleanupProfile(profileDir, port);
      fs.rmSync(root, { recursive: true, force: true });
    });

    const vpnFallback = async () => "not-used";
    vpnFallback.acquireForManualLogin = async () => ({
      mode: "helper",
      via: "direct",
      owned: false,
      retained: false,
    });

    const first = await openManualLoginBrowser({
      source: "webclass",
      profileDir,
      port,
      env,
      runtimeConfig: {},
      vpnFallback,
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(first.ok, true);
    assert.equal(first.reused, false);
    assert.equal(await cdpAlive(port), true);

    const sessionValue = "session-only-cookie-P15R2-F2";
    const persistentValue = "persistent-cookie-P15R2-F2";
    const persistentExpires = Math.floor(Date.now() / 1000) + 3600;
    let browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 });
    try {
      const context = browser.contexts()[0];
      await context.addCookies([
        {
          url: `https://${MOODLE_HOST}`,
          name: "UF_P15R2_SESSION",
          value: sessionValue,
        },
        {
          url: `https://${MOODLE_HOST}`,
          name: "UF_P15R2_PERSISTENT",
          value: persistentValue,
          expires: persistentExpires,
        },
      ]);
    } finally {
      await browser.close().catch(() => {});
    }
    const modeMarker = path.join(profileDir, ".university-fetch-browser.mode");
    const pidMarker = path.join(profileDir, ".university-fetch-browser.pid");
    assert.equal(fs.readFileSync(modeMarker, "utf8").trim(), "headed");
    const pidBefore = fs.readFileSync(pidMarker, "utf8").trim();

    const second = await openManualLoginBrowser({
      source: "moodle",
      profileDir,
      port,
      env,
      runtimeConfig: {},
      vpnFallback,
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(second.ok, true);
    assert.equal(second.reused, true);
    assert.equal(second.port, port);
    assert.equal(second.profile_dir, profileDir);
    assert.equal(fs.readFileSync(pidMarker, "utf8").trim(), pidBefore);
    assert.equal(fs.readFileSync(modeMarker, "utf8").trim(), "headed");
    assert.equal(await cdpAlive(port), true, "headed browser must stay alive across repeated login");

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 });
    try {
      const cookies = (await browser.contexts()[0].cookies()).filter(
        (cookie) =>
          cookie.name === "UF_P15R2_SESSION" || cookie.name === "UF_P15R2_PERSISTENT"
      );
      const session = cookies.find((cookie) => cookie.name === "UF_P15R2_SESSION");
      const persistent = cookies.find((cookie) => cookie.name === "UF_P15R2_PERSISTENT");
      assert.ok(session, "session-only cookie must survive repeated manual login");
      assert.ok(persistent, "persistent cookie must survive repeated manual login");
      assert.equal(session.value, sessionValue);
      assert.equal(session.expires, -1);
      assert.equal(persistent.value, persistentValue);
      assert.ok(persistent.expires > Math.floor(Date.now() / 1000));
    } finally {
      await browser.close().catch(() => {});
    }
  }
);

test(
  "P15R2-F2: manual login transitions a headless daemon to headed while preserving session cookies",
  { timeout: 90_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r2-f2-headless-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const port = await getFreePort();
    const env = makeCleanEnv(configDir);
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    t.after(async () => {
      try {
        await cleanupProfile(profileDir, port);
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operation = await DedicatedBrowser.launch({
      profileDir,
      port,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    const sessionValue = "session-only-cookie-P15R2-F2-headless";
    const persistentValue = "persistent-cookie-P15R2-F2-headless";
    const persistentExpires = Math.floor(Date.now() / 1000) + 3600;
    try {
      await operation._context.addCookies([
        {
          url: `https://${MOODLE_HOST}`,
          name: "UF_P15R2_HEADLESS_SESSION",
          value: sessionValue,
        },
        {
          url: `https://${MOODLE_HOST}`,
          name: "UF_P15R2_HEADLESS_PERSISTENT",
          value: persistentValue,
          expires: persistentExpires,
        },
      ]);
    } finally {
      await operation.close();
    }
    assert.equal(await cdpAlive(port), true);
    assert.equal(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.mode"), "utf8").trim(),
      "headless"
    );

    const vpnFallback = async () => "not-used";
    vpnFallback.acquireForManualLogin = async () => ({
      mode: "helper",
      via: "direct",
      owned: false,
      retained: false,
    });
    const result = await openManualLoginBrowser({
      source: "webclass",
      profileDir,
      port,
      env,
      runtimeConfig: {},
      vpnFallback,
      ...TEST_BROWSER_OPTIONS,
    });
    assert.equal(result.ok, true);
    assert.equal(result.reused, false);
    assert.equal(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.mode"), "utf8").trim(),
      "headed"
    );
    assert.equal(await cdpAlive(port), true);

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 });
    try {
      const cookies = (await browser.contexts()[0].cookies()).filter(
        (cookie) =>
          cookie.name === "UF_P15R2_HEADLESS_SESSION" ||
          cookie.name === "UF_P15R2_HEADLESS_PERSISTENT"
      );
      const session = cookies.find((cookie) => cookie.name === "UF_P15R2_HEADLESS_SESSION");
      const persistent = cookies.find(
        (cookie) => cookie.name === "UF_P15R2_HEADLESS_PERSISTENT"
      );
      assert.ok(session, "session-only cookie must survive headless->headed transition");
      assert.ok(persistent, "persistent cookie must survive headless->headed transition");
      assert.equal(session.value, sessionValue);
      assert.equal(session.expires, -1);
      assert.equal(persistent.value, persistentValue);
    } finally {
      await browser.close().catch(() => {});
    }
  }
);

test(
  "P15R2-F3: stopDedicatedBrowser stops an owned browser recorded on the previous configured port",
  { timeout: 60_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r2-f3-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const portA = await getFreePort();
    let portB = await getFreePort();
    while (portB === portA) portB = await getFreePort();
    const env = makeCleanEnv(configDir);
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    let pid = null;
    t.after(async () => {
      try {
        await cleanupProfile(profileDir, portB);
      } finally {
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operation = await DedicatedBrowser.launch({
      profileDir,
      port: portA,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    await operation.close();
    pid = Number(
      fs.readFileSync(path.join(profileDir, ".university-fetch-browser.pid"), "utf8").trim()
    );
    assert.equal(await cdpAlive(portA), true);
    assert.equal(
      Number(fs.readFileSync(path.join(profileDir, ".university-fetch-browser.port"), "utf8").trim()),
      portA
    );

    const stopped = await stopDedicatedBrowser({
      profileDir,
      port: portB,
      env,
      runtimeConfig: {},
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(await cdpAlive(portA), false, "browser on the recorded port must be stopped");
    assert.equal(isProcessAlive(pid), false);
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
  "P15R2-F3: stopDedicatedBrowser preserves markers and reports guidance when recorded PID is alive but unverified",
  { timeout: 60_000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "uf-p15r2-f3-guard-")));
    const profileDir = path.join(root, "profile");
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir, { recursive: true });
    const portA = await getFreePort();
    let portB = await getFreePort();
    while (portB === portA) portB = await getFreePort();
    const env = makeCleanEnv(configDir);
    const previousTransport = process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
    let realPid = null;
    t.after(async () => {
      try {
        const pidMarker = path.join(profileDir, ".university-fetch-browser.pid");
        if (realPid !== null && fs.existsSync(pidMarker)) {
          fs.writeFileSync(pidMarker, String(realPid));
        }
        await cleanupProfile(profileDir, portA);
      } finally {
        if (realPid !== null && isProcessAlive(realPid)) killProcessTree(realPid, "SIGKILL");
        if (previousTransport === undefined) delete process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT;
        else process.env.UNIVERSITY_FETCH_BROWSER_TRANSPORT = previousTransport;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    const operation = await DedicatedBrowser.launch({
      profileDir,
      port: portA,
      runtimeConfig: {},
      ...TEST_BROWSER_OPTIONS,
    });
    await operation.close();
    const pidMarker = path.join(profileDir, ".university-fetch-browser.pid");
    const modeMarker = path.join(profileDir, ".university-fetch-browser.mode");
    const portMarker = path.join(profileDir, ".university-fetch-browser.port");
    const identityMarker = path.join(profileDir, ".university-fetch-browser.identity");
    realPid = Number(fs.readFileSync(pidMarker, "utf8").trim());
    assert.equal(await cdpAlive(portA), true);

    // Make the recorded PID point at an alive process that is not the browser owner.
    fs.writeFileSync(pidMarker, String(process.pid));
    const before = {
      pid: fs.readFileSync(pidMarker, "utf8"),
      mode: fs.readFileSync(modeMarker, "utf8"),
      port: fs.readFileSync(portMarker, "utf8"),
      identity: fs.existsSync(identityMarker) ? fs.readFileSync(identityMarker, "utf8") : null,
    };

    let error = null;
    try {
      await stopDedicatedBrowser({
        profileDir,
        port: portB,
        env,
        runtimeConfig: {},
      });
    } catch (err) {
      error = err;
    }
    assert.ok(error, "must throw a structured error for an alive unverified PID");
    assert.equal(error.code, "BROWSER_CONNECTION_ERROR");
    assert.equal(error.details?.reason, "ownership_unverified");
    assert.equal(error.details?.port, portA);
    assert.ok(
      String(error.message).includes(`browser-stop --browser-port ${portA}`),
      `error must name the recorded port: ${error.message}`
    );
    assert.equal(fs.readFileSync(pidMarker, "utf8"), before.pid);
    assert.equal(fs.readFileSync(modeMarker, "utf8"), before.mode);
    assert.equal(fs.readFileSync(portMarker, "utf8"), before.port);
    if (before.identity !== null) {
      assert.equal(fs.readFileSync(identityMarker, "utf8"), before.identity);
    }
    assert.equal(await cdpAlive(portA), true, "unverified browser must remain untouched");
  }
);
}
