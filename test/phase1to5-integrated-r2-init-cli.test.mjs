import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "university-fetch.mjs");

const PLAYWRIGHT_STUB_PACKAGE_JSON = JSON.stringify({
  name: "playwright",
  version: "1.65.1",
  type: "module",
  main: "index.js",
});
const PLAYWRIGHT_STUB_SOURCE =
  'export const chromium = { executablePath: () => process.env.UF_FAKE_CHROMIUM || "" };\n';
const CHEERIO_STUB_PACKAGE_JSON = JSON.stringify({
  name: "cheerio",
  version: "1.2.0",
  main: "index.js",
});
const CHEERIO_STUB_SOURCE = [
  "exports.load = function load() {",
  "  const api = () => api;",
  "  api.remove = () => api;",
  "  api.each = () => api;",
  "  api.removeAttr = () => api;",
  "  api.html = () => '';",
  "  return api;",
  "};",
  "",
].join("\n");

// The exported public snapshot intentionally excludes node_modules. When this test runs
// directly against a fresh snapshot (or a bare checkout), provide minimal runtime stubs
// for top-level imports only, and remove them again on process exit.
function ensureTestRuntimeDependencies() {
  const nodeModulesDir = path.join(REPO_ROOT, "node_modules");
  const nodeModulesExisted = fs.existsSync(nodeModulesDir);
  const createdDirs = [];
  const ensurePackage = (name, packageJson, source) => {
    const pkgDir = path.join(nodeModulesDir, name);
    if (fs.existsSync(pkgDir)) return;
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), packageJson);
    fs.writeFileSync(path.join(pkgDir, "index.js"), source);
    createdDirs.push(pkgDir);
  };
  ensurePackage("playwright", PLAYWRIGHT_STUB_PACKAGE_JSON, PLAYWRIGHT_STUB_SOURCE);
  ensurePackage("cheerio", CHEERIO_STUB_PACKAGE_JSON, CHEERIO_STUB_SOURCE);
  if (createdDirs.length > 0) {
    process.on("exit", () => {
      for (const dir of createdDirs.reverse()) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
      if (!nodeModulesExisted) {
        try {
          fs.rmdirSync(nodeModulesDir);
        } catch {
          // Ignore if not empty (e.g. another dependency was installed concurrently).
        }
      }
    });
  }
}

ensureTestRuntimeDependencies();
const { runInit } = await import("../src/cli/init.mjs");

function makeTempDir(prefix = "uf-p15r2-init-cli-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestEnv(tmpRoot) {
  const home = path.join(tmpRoot, "home");
  const configDir = path.join(home, ".config", "university-fetch");
  const cacheDir = path.join(home, ".cache", "university-fetch");
  return {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: cacheDir,
  };
}

function runCli(args, { env, input } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: { ...env },
    input,
    encoding: "utf8",
    timeout: 20000,
  });
}

test("P15R2-F4: init rejects unmounted external mount points (including symlinked aliases) and allows mounted volumes", async (t) => {
  const tmp = makeTempDir("uf-p15r2-f4-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const externalRoot = path.join(tmp, "external-root");
  const mountPoint = path.join(externalRoot, "usb");
  fs.mkdirSync(mountPoint, { recursive: true });
  // An unmounted mount-point stub is an ordinary directory on the parent filesystem.
  assert.equal(fs.statSync(mountPoint).dev, fs.statSync(externalRoot).dev);

  // 1. Existing empty mount-point directory (unmounted) is rejected by the default dev check.
  const env1 = makeTestEnv(path.join(tmp, "unmounted"));
  const baseDir1 = path.join(mountPoint, "materials");
  await assert.rejects(
    () =>
      runInit({
        env: env1,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: baseDir1,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [externalRoot],
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /unmounted|mounted/i.test(err.message)
  );
  assert.equal(fs.existsSync(baseDir1), false);
  assert.equal(
    fs.existsSync(path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );
  assert.equal(
    fs.existsSync(path.join(env1.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );

  // 2. A symlinked parent pointing at the unmounted mount point must not bypass the guard.
  const aliasToMount = path.join(tmp, "link-to-mnt");
  fs.symlinkSync(mountPoint, aliasToMount, "dir");
  const env2 = makeTestEnv(path.join(tmp, "symlink-mount"));
  const baseDir2 = path.join(aliasToMount, "materials");
  await assert.rejects(
    () =>
      runInit({
        env: env2,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: baseDir2,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [externalRoot],
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /unmounted|mounted/i.test(err.message)
  );
  assert.equal(fs.existsSync(baseDir2), false);
  assert.equal(fs.existsSync(baseDir1), false);
  assert.equal(
    fs.existsSync(path.join(env2.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );

  // 3. A symlinked parent pointing at the external root itself is also caught.
  const aliasToRoot = path.join(tmp, "link-to-external-root");
  fs.symlinkSync(externalRoot, aliasToRoot, "dir");
  const env3 = makeTestEnv(path.join(tmp, "symlink-root"));
  const baseDir3 = path.join(aliasToRoot, "usb", "materials");
  await assert.rejects(
    () =>
      runInit({
        env: env3,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: baseDir3,
        backend: "none",
        vpnMode: "disabled",
        externalStorageRoots: [externalRoot],
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /unmounted|mounted/i.test(err.message)
  );
  assert.equal(fs.existsSync(baseDir3), false);
  assert.equal(
    fs.existsSync(path.join(env3.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );

  // 4. Missing mount-point directory under an injected external root is also rejected.
  const missingRoot = path.join(tmp, "missing-root");
  fs.mkdirSync(missingRoot, { recursive: true });
  const envMissing = makeTestEnv(path.join(tmp, "missing-mount"));
  const missingBase = path.join(missingRoot, "absent-drive", "materials");
  await assert.rejects(
    () =>
      runInit({
        env: envMissing,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: missingBase,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [missingRoot],
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /unmounted|mounted/i.test(err.message)
  );
  assert.equal(fs.existsSync(path.join(missingRoot, "absent-drive")), false);
  assert.equal(
    fs.existsSync(path.join(envMissing.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );

  // 5. A genuinely mounted external volume succeeds cleanly.
  const mountedRoot = path.join(tmp, "mounted-root");
  const mountedMount = path.join(mountedRoot, "drive");
  fs.mkdirSync(mountedMount, { recursive: true });
  const envMounted = makeTestEnv(path.join(tmp, "mounted"));
  const mountedBase = path.join(mountedMount, "materials");
  const mountChecks = [];
  const mountedResult = await runInit({
    env: envMounted,
    platform: "linux",
    isTTY: false,
    yes: true,
    createBaseDir: true,
    baseDir: mountedBase,
    backend: "none",
    vpnMode: "disabled",
    externalRoots: [{ path: mountedRoot, mountDepth: 1 }],
    isMountedFn: (mountPointPath) => {
      mountChecks.push(mountPointPath);
      return true;
    },
  });
  assert.equal(mountedResult.ok, true);
  assert.equal(mountedResult.base_dir_created, true);
  assert.equal(fs.existsSync(mountedBase), true);
  assert.equal(mountedResult.runtime.base_dir, mountedBase);
  assert.ok(mountChecks.length > 0, "isMountedFn must be consulted for external roots");
  assert.ok(
    mountChecks.every((p) => path.resolve(p) === path.resolve(mountedMount)),
    `expected mount checks on ${mountedMount}, saw ${JSON.stringify(mountChecks)}`
  );

  // 6. An already-existing base_dir on a mounted external volume also succeeds.
  const envMountedExisting = makeTestEnv(path.join(tmp, "mounted-existing"));
  const existingResult = await runInit({
    env: envMountedExisting,
    platform: "linux",
    isTTY: false,
    yes: true,
    createBaseDir: false,
    baseDir: mountedBase,
    backend: "none",
    vpnMode: "disabled",
    externalRoots: [mountedRoot],
    isMountedFn: () => true,
  });
  assert.equal(existingResult.ok, true);
  assert.equal(existingResult.base_dir_created, false);
  assert.equal(existingResult.runtime.base_dir, mountedBase);
});

test("P15R3-F4: init validates every distinct lexical, canonical, and intermediate external mount point", async (t) => {
  const tmp = makeTempDir("uf-p15r3-f4-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // A single configured external root with a mounted volume and an unmounted volume.
  const externalRoot = path.join(tmp, "Volumes");
  const mountedVol = path.join(externalRoot, "MountedVol");
  const unmountedVol = path.join(externalRoot, "UnmountedVol");
  const unmountedPlaceholder = path.join(unmountedVol, "placeholder");
  fs.mkdirSync(mountedVol, { recursive: true });
  fs.mkdirSync(unmountedPlaceholder, { recursive: true });
  const canonicalMountedVol = fs.realpathSync(mountedVol);
  const canonicalUnmountedVol = fs.realpathSync(unmountedVol);

  // Directory symlink on the mounted volume pointing at the unmounted volume's placeholder.
  const linkOnMountedVol = path.join(mountedVol, "link");
  fs.symlinkSync(unmountedPlaceholder, linkOnMountedVol, "dir");

  const env = makeTestEnv(path.join(tmp, "cli"));
  const baseDirThroughLink = path.join(linkOnMountedVol, "materials");
  const mountChecks = [];
  const isMountedFn = (mountPointPath) => {
    const resolved = fs.realpathSync(mountPointPath);
    mountChecks.push(resolved);
    if (resolved === canonicalMountedVol) return true;
    if (resolved === canonicalUnmountedVol) return false;
    throw new Error(`unexpected external mount point check: ${mountPointPath}`);
  };

  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: baseDirThroughLink,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [{ path: externalRoot, mountDepth: 1 }],
        isMountedFn,
      }),
    (err) =>
      err.code === "INVALID_ARGUMENT" &&
      /unmounted|mounted/i.test(err.message) &&
      (err.message.includes(canonicalUnmountedVol) || err.message.includes(unmountedVol))
  );

  // Both the lexical mount (mounted) and canonical destination mount (unmounted) must be checked.
  assert.ok(
    mountChecks.includes(canonicalMountedVol),
    `expected lexical mount check for ${canonicalMountedVol}, saw ${JSON.stringify(mountChecks)}`
  );
  assert.ok(
    mountChecks.includes(canonicalUnmountedVol),
    `expected canonical mount check for ${canonicalUnmountedVol}, saw ${JSON.stringify(mountChecks)}`
  );

  // Rejection must happen before any directory or configuration writes.
  assert.equal(fs.existsSync(baseDirThroughLink), false);
  assert.equal(fs.existsSync(path.join(unmountedPlaceholder, "materials")), false);
  assert.equal(fs.existsSync(path.join(mountedVol, "materials")), false);
  assert.equal(fs.existsSync(env.UNIVERSITY_FETCH_CONFIG_DIR), false);
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );

  // An intermediate symlink target on another external mount must also be validated before
  // following the chain to the unmounted destination.
  const mountedA = path.join(externalRoot, "MountedA");
  const mountedB = path.join(externalRoot, "MountedB");
  fs.mkdirSync(mountedA, { recursive: true });
  fs.mkdirSync(mountedB, { recursive: true });
  const canonicalMountedA = fs.realpathSync(mountedA);
  const canonicalMountedB = fs.realpathSync(mountedB);
  const linkB = path.join(mountedB, "link-b");
  fs.symlinkSync(unmountedPlaceholder, linkB, "dir");
  const linkA = path.join(mountedA, "link-a");
  fs.symlinkSync(linkB, linkA, "dir");

  const chainEnv = makeTestEnv(path.join(tmp, "cli-chain"));
  const chainBaseDir = path.join(linkA, "materials");
  const chainChecks = [];
  await assert.rejects(
    () =>
      runInit({
        env: chainEnv,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir: chainBaseDir,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [externalRoot],
        isMountedFn: (mountPointPath) => {
          const resolved = fs.realpathSync(mountPointPath);
          chainChecks.push(resolved);
          if (resolved === canonicalMountedA || resolved === canonicalMountedB) return true;
          if (resolved === canonicalUnmountedVol) return false;
          throw new Error(`unexpected external mount point check: ${mountPointPath}`);
        },
      }),
    (err) =>
      err.code === "INVALID_ARGUMENT" &&
      /unmounted|mounted/i.test(err.message) &&
      (err.message.includes(canonicalUnmountedVol) || err.message.includes(unmountedVol))
  );
  assert.ok(
    chainChecks.includes(canonicalMountedA),
    `expected lexical mount check for ${canonicalMountedA}, saw ${JSON.stringify(chainChecks)}`
  );
  assert.ok(
    chainChecks.includes(canonicalMountedB),
    `expected intermediate mount check for ${canonicalMountedB}, saw ${JSON.stringify(chainChecks)}`
  );
  assert.ok(
    chainChecks.includes(canonicalUnmountedVol),
    `expected canonical mount check for ${canonicalUnmountedVol}, saw ${JSON.stringify(chainChecks)}`
  );
  assert.equal(fs.existsSync(chainBaseDir), false);
  assert.equal(fs.existsSync(path.join(unmountedPlaceholder, "materials")), false);
  assert.equal(fs.existsSync(chainEnv.UNIVERSITY_FETCH_CONFIG_DIR), false);
});

test("P15R3V-F4: init rejects intermediate external mount traversed before parent traversal collapses", async (t) => {
  const tmp = makeTempDir("uf-p15r3v-f4-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const externalRoot = path.join(tmp, "Volumes");
  const mountedA = path.join(externalRoot, "A");
  const unmountedB = path.join(externalRoot, "B");
  const mountedC = path.join(externalRoot, "C");
  fs.mkdirSync(mountedA, { recursive: true });
  fs.mkdirSync(path.join(unmountedB, "sub"), { recursive: true });
  fs.mkdirSync(mountedC, { recursive: true });
  const canonicalMountedA = fs.realpathSync(mountedA);
  const canonicalUnmountedB = fs.realpathSync(unmountedB);
  const canonicalMountedC = fs.realpathSync(mountedC);

  // A/link descends into unmounted B/sub and climbs back out to mounted C via `..`.
  fs.symlinkSync("../B/sub/../../C", path.join(mountedA, "link"), "dir");

  const env = makeTestEnv(path.join(tmp, "cli"));
  const baseDir = path.join(mountedA, "link", "materials");
  const mountChecks = [];
  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: false,
        yes: true,
        createBaseDir: true,
        baseDir,
        backend: "none",
        vpnMode: "disabled",
        externalRoots: [{ path: externalRoot, mountDepth: 1 }],
        isMountedFn: (mountPointPath) => {
          const resolved = fs.realpathSync(mountPointPath);
          mountChecks.push(resolved);
          if (resolved === canonicalMountedA || resolved === canonicalMountedC) return true;
          if (resolved === canonicalUnmountedB) return false;
          throw new Error(`unexpected external mount point check: ${mountPointPath}`);
        },
      }),
    (err) =>
      err.code === "INVALID_ARGUMENT" &&
      /unmounted|mounted/i.test(err.message) &&
      (err.message.includes(canonicalUnmountedB) || err.message.includes(unmountedB))
  );

  assert.ok(
    mountChecks.includes(canonicalMountedA),
    `expected lexical mount check for ${canonicalMountedA}, saw ${JSON.stringify(mountChecks)}`
  );
  assert.ok(
    mountChecks.includes(canonicalUnmountedB),
    `expected intermediate mount check for ${canonicalUnmountedB}, saw ${JSON.stringify(mountChecks)}`
  );
  assert.ok(
    mountChecks.includes(canonicalMountedC),
    `expected destination mount check for ${canonicalMountedC}, saw ${JSON.stringify(mountChecks)}`
  );

  // Rejection must happen before any directory creation or configuration writes.
  assert.equal(fs.existsSync(path.join(mountedC, "materials")), false);
  assert.equal(fs.existsSync(path.join(externalRoot, "A", "link", "materials")), false);
  assert.equal(fs.existsSync(env.UNIVERSITY_FETCH_CONFIG_DIR), false);
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
    false
  );
  assert.equal(
    fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json")),
    false
  );
});

test("P15R2-F6: login rejects explicitly empty or bare --source before browser/VPN side effects", (t) => {
  const tmp = makeTempDir("uf-p15r2-f6-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = {
    ...makeTestEnv(path.join(tmp, "cli")),
    UNIVERSITY_FETCH_VPN_SOCKET_PATH: path.join(tmp, "vpn.sock"),
  };
  const profileDir = path.join(tmp, "profile-should-not-exist");

  const cases = [
    ["login", "--source=", "--profile-dir", profileDir, "--vpn-mode", "disabled", "--pretty"],
    ["login", "--source", "", "--profile-dir", profileDir, "--vpn-mode", "disabled", "--pretty"],
    ["login", "--source", "--profile-dir", profileDir, "--vpn-mode", "disabled", "--pretty"],
  ];
  for (const args of cases) {
    const res = runCli(args, { env });
    assert.notEqual(
      res.status,
      0,
      `expected failure for ${JSON.stringify(args)}: ${res.stdout}\n${res.stderr}`
    );
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false, res.stdout);
    assert.equal(json.error?.code, "INVALID_ARGUMENT", res.stdout);
    assert.match(String(json.error?.message || ""), /--source/i);
    assert.equal(
      fs.existsSync(profileDir),
      false,
      `profile dir must not be created for ${JSON.stringify(args)}`
    );
    assert.equal(
      fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "browser-profile")),
      false
    );
    assert.equal(fs.existsSync(env.UNIVERSITY_FETCH_VPN_SOCKET_PATH), false);
    assert.equal(
      fs.existsSync(path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json")),
      false
    );
  }
});

test("P15R2-F7: init rejects existing non-directory --base-dir and preserves existing configuration", async (t) => {
  const tmp = makeTempDir("uf-p15r2-f7-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const env = makeTestEnv(path.join(tmp, "cli"));
  const oldBase = path.join(tmp, "old-base");
  fs.mkdirSync(oldBase, { recursive: true });
  const runtimePath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "runtime.json");
  const mapPath = path.join(env.UNIVERSITY_FETCH_CONFIG_DIR, "course-folders.json");
  const initialRuntimeText =
    JSON.stringify(
      {
        version: 2,
        base_dir: oldBase,
        default_faculty_code: "AA",
        auth: { backend: "none" },
        vpn: { mode: "external" },
      },
      null,
      2
    ) + "\n";
  const initialMapText =
    JSON.stringify(
      {
        version: 1,
        base_dir: oldBase,
        courses: [{ canonical_code: "C0101", folder: "KeepMe", keys: ["webclass:C0101"] }],
      },
      null,
      2
    ) + "\n";
  fs.mkdirSync(env.UNIVERSITY_FETCH_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(runtimePath, initialRuntimeText);
  fs.writeFileSync(mapPath, initialMapText);

  const regularFile = path.join(tmp, "regular-file");
  fs.writeFileSync(regularFile, "not a directory\n");

  const assertConfigUntouched = () => {
    assert.equal(fs.readFileSync(runtimePath, "utf8"), initialRuntimeText);
    assert.equal(fs.readFileSync(mapPath, "utf8"), initialMapText);
    assert.equal(fs.lstatSync(regularFile).isFile(), true);
    assert.equal(fs.existsSync(`${runtimePath}.lock`), false);
    assert.equal(fs.existsSync(`${mapPath}.lock`), false);
  };

  // runInit non-interactive with and without --create-base-dir.
  for (const createBaseDir of [false, true]) {
    await assert.rejects(
      () =>
        runInit({
          env,
          platform: "linux",
          isTTY: false,
          yes: true,
          createBaseDir,
          baseDir: regularFile,
          facultyCode: "AK",
          backend: "none",
          vpnMode: "disabled",
        }),
      (err) => err.code === "INVALID_ARGUMENT" && /not a directory/i.test(err.message)
    );
    assertConfigUntouched();
  }

  // CLI subprocess with and without --create-base-dir.
  for (const extraArgs of [[], ["--create-base-dir"], ["--create-base-dir=false"]]) {
    const res = runCli(
      [
        "init",
        "--yes",
        "--base-dir",
        regularFile,
        "--faculty-code",
        "AK",
        "--backend",
        "none",
        "--vpn-mode",
        "disabled",
        ...extraArgs,
      ],
      { env }
    );
    assert.notEqual(res.status, 0, res.stdout || res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false, res.stdout);
    assert.equal(json.error?.code, "INVALID_ARGUMENT", res.stdout);
    assert.match(String(json.error?.message || ""), /not a directory/i);
    assertConfigUntouched();
  }

  // Interactive: selecting the regular file as base_dir fails without writing config.
  let interactivePrompts = 0;
  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: true,
        stderr: { write: () => {} },
        doctorFn: async () => ({
          summary: { ok: 1, warn: 0, error: 0, skipped: 0 },
          checks: [],
        }),
        promptFn: async () => {
          interactivePrompts += 1;
          return interactivePrompts === 1 ? "AK" : regularFile;
        },
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /not a directory/i.test(err.message)
  );
  assert.equal(interactivePrompts, 2);
  assertConfigUntouched();

  // Symlinked base_dir (even a symlink to an existing directory) is refused.
  const realDir = path.join(tmp, "real-dir");
  fs.mkdirSync(realDir, { recursive: true });
  const dirLink = path.join(tmp, "dir-link");
  fs.symlinkSync(realDir, dirLink, "dir");
  await assert.rejects(
    () =>
      runInit({
        env,
        platform: "linux",
        isTTY: false,
        yes: true,
        baseDir: dirLink,
        facultyCode: "AK",
        backend: "none",
        vpnMode: "disabled",
      }),
    (err) => err.code === "INVALID_ARGUMENT" && /symlink|symbolic link/i.test(err.message)
  );
  assertConfigUntouched();
});
