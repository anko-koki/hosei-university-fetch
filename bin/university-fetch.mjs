#!/usr/bin/env node
import { publicResult, sanitizeDisplayPath } from "../src/core/redact.mjs";
import { closePipeBrowsers } from "../src/browser/context.mjs";
import { assertBackendSupportsWrite } from "../src/core/keychain.mjs";
import { sanitizeHoppiiValue } from "../src/sources/hoppii.mjs";
import { runConfigPath, runConfigSet, runConfigShow, runConfigUnset, sanitizeConfigShowOutput } from "../src/cli/config-cmd.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { runInit } from "../src/cli/init.mjs";
import { runCoursesAdd, runCoursesInit } from "../src/cli/courses-cmd.mjs";
import fs from "node:fs";
import {
  listCourses,
  listItems,
  openManualLoginBrowser,
  stopDedicatedBrowser,
  saveCredentials,
  deleteCredentials,
  getAuthStatus,
  resolveItems,
  fetchItems,
  getDueItems,
  sweepDueText,
  getTimetable,
  diffTasks,
  getCourseUpdates,
  listHoppiiItems,
  getHoppiiItem,
  closeMoodleVpnSession,
  UniversityFetchError,
  resolveManifestPath,
  resolveBrowserConfig,
  resolveCredentialBackend,
  CREDENTIAL_BACKENDS,
  facultyCodePattern,
  DEFAULT_PROFILE_DIR,
  DEFAULT_BROWSER_PORT,
  LMS_SOURCES,
} from "../src/index.mjs";

const BOOLEAN_FLAGS = new Set([
  "pretty",
  "headed",
  "help",
  "refresh",
  "all",
  "force",
  "include-bundles",
  "no-body",
  "yes",
  "create-base-dir",
]);

const SHORT_FLAGS = new Map([
  ["-p", "pretty"],
  ["-h", "help"],
]);

const KNOWN_COMMANDS = new Set([
  "help",
  "init",
  "doctor",
  "config",
  "courses",
  "login",
  "browser-stop",
  "auth-status",
  "auth-set",
  "auth-clear",
  "list-courses",
  "list_courses",
  "list-items",
  "list_items",
  "resolve-items",
  "resolve_items",
  "fetch-items",
  "fetch_items",
  "get-due-items",
  "sweep-due-text",
  "get-timetable",
  "get-course-updates",
  "list-hoppii-items",
  "list_hoppii_items",
  "get-hoppii-item",
  "get_hoppii_item",
  "diff-tasks",
]);

function parseArgs(argv) {
  const positional = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // Treat the value argument of `config set <key> <value>` as positional unconditionally,
    // even if it equals a flag like `--yes`, `--pretty`, `-h`, or `-CANARY`.
    if (
      positional.length === 3 &&
      positional[0] === "config" &&
      positional[1] === "set"
    ) {
      positional.push(arg);
      continue;
    }
    if (SHORT_FLAGS.has(arg)) {
      const key = SHORT_FLAGS.get(arg);
      const next = argv[i + 1];
      const nextIsFlag = next === undefined || next.startsWith("--") || SHORT_FLAGS.has(next);
      const nextIsCommand = positional.length === 0 && KNOWN_COMMANDS.has(next);
      if (nextIsFlag || nextIsCommand) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        const nextIsFlag = next === undefined || next.startsWith("--") || SHORT_FLAGS.has(next);
        const nextIsCommand = BOOLEAN_FLAGS.has(key) && positional.length === 0 && KNOWN_COMMANDS.has(next);
        if (nextIsFlag || nextIsCommand) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else if (arg.startsWith("-") && arg !== "-") {
      flags[arg.slice(1)] = true;
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0] || "", positional: positional.slice(1), flags };
}

function printJson(obj, pretty = false) {
  process.stdout.write(JSON.stringify(publicResult(obj), null, pretty ? 2 : 0) + "\n");
}

function parseBooleanFlag(value, flagName) {
  if (value === undefined) return false;
  if (value === true || value === false) return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
  }
  throw new UniversityFetchError(
    "INVALID_ARGUMENT",
    `Flag "--${flagName}" must be a boolean (true/false/1/0 or bare flag).`
  );
}

const SAFE_FLAG_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SENSITIVE_FLAG_NAME_RE = /(?:pass|pwd|secret|token|key|cookie|auth|cred)/i;

function assertAllowedFlags(flags, allowed, command) {
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      if (SAFE_FLAG_NAME_RE.test(key) && !SENSITIVE_FLAG_NAME_RE.test(key)) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `Unknown flag "--${key}" for command "${command}".`
        );
      }
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Unknown or unsupported flag for command "${command}".`
      );
    }
  }
}

const browserFlags = ["profile-dir", "browser-port"];
const operationalFlags = [...browserFlags, "headed"];
const courseFlags = [...operationalFlags, "vpn-mode", "course-sites"];
const itemFlags = [...courseFlags, "course-map", "manifest"];
const queryFlags = [...itemFlags, "source", "course"];
const dueFlags = [...queryFlags, "from", "to", "days", "year", "term"];
const hoppiiFlags = [...operationalFlags, "source", "folder", "range", "scope", "max-pages", "refresh", "cache-dir"];
const commandFlags = {
  help: [],
  init: ["faculty-code", "base-dir", "backend", "vpn-mode", "yes", "create-base-dir"],
  doctor: [...browserFlags, "vpn-mode", "backend", "course-map", "manifest", "timetable"],
  config: [],
  courses: [...browserFlags, "source", "base-dir", "course-map", "headed", "vpn-mode", "code", "folder", "moodle-id", "webclass-code", "alias"],
  login: [...browserFlags, "source", "vpn-mode"],
  "browser-stop": browserFlags,
  "auth-status": ["backend"],
  "auth-set": ["source", "username", "backend"],
  "auth-clear": ["source", "backend"],
  "list-courses": [...courseFlags, "source"],
  "list-items": queryFlags,
  "resolve-items": [...queryFlags, "items", "all"],
  "fetch-items": [...itemFlags, "input", "dest-root", "actor", "include-bundles", "force"],
  "get-course-updates": queryFlags,
  "get-due-items": [...dueFlags, "no-body"],
  "sweep-due-text": dueFlags,
  "diff-tasks": [...dueFlags, "input"],
  "get-timetable": [...operationalFlags, "date", "course-map", "timetable", "faculty-code", "cache-dir"],
  "list-hoppii-items": [...hoppiiFlags, "year"],
  "get-hoppii-item": [...hoppiiFlags, "item-id", "item_id"],
};

function configurationOverrides(flags, command) {
  const name = command.replaceAll("_", "-") || "help";
  if (Object.hasOwn(commandFlags, name)) {
    assertAllowedFlags(flags, new Set(["help", "pretty", ...commandFlags[name]]), command);
  }
  const options = {};
  for (const [flag, key] of Object.entries({
    "vpn-mode": "vpnMode", "course-sites": "courseSitesPath", "course-map": "courseMapPath",
    timetable: "timetablePath", "faculty-code": "facultyCode", "cache-dir": "cacheDir",
    backend: "backend",
  })) {
    if (flags[flag] === undefined) continue;
    const value = requireStringFlag(flags, flag).trim();
    if ((flag === "vpn-mode" && !["external", "helper", "disabled"].includes(value)) ||
        (flag === "backend" && !CREDENTIAL_BACKENDS.includes(value.toLowerCase())) ||
        (flag === "faculty-code" && !facultyCodePattern.test(value))) {
      throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid value for --${flag}.`);
    }
    options[key] = flag === "backend" ? value.toLowerCase() : value;
  }
  return options;
}

function requireStringFlag(flags, flagName) {
  if (flags[flagName] === undefined) return undefined;
  if (typeof flags[flagName] !== "string" || !flags[flagName].trim()) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Flag "--${flagName}" requires a non-empty string value.`);
  }
  return flags[flagName];
}

function usageText() {
  const rawManifestPath = process.env.UNIVERSITY_FETCH_MANIFEST_PATH?.trim()
    ? process.env.UNIVERSITY_FETCH_MANIFEST_PATH
    : undefined;
  const rawProfileDir = process.env.UNIVERSITY_FETCH_PROFILE_DIR?.trim()
    ? process.env.UNIVERSITY_FETCH_PROFILE_DIR
    : undefined;
  const displayManifestPath = sanitizeDisplayPath(rawManifestPath, resolveManifestPath());
  const displayProfileDir = sanitizeDisplayPath(
    rawProfileDir ?? DEFAULT_PROFILE_DIR,
    DEFAULT_PROFILE_DIR
  );
  return [
    "university-fetch - Read-only WebClass, CIS Moodle, course site & Hoppii portal enumeration, resolution, and fetch CLI",
    "",
    "First-time onboarding:",
    "  1. university-fetch init --pretty           (interactive setup wizard; outputs MCP config snippet)",
    "  2. university-fetch doctor --pretty         (check dependencies, config, auth, and Moodle reachability)",
    "  3. university-fetch login --pretty          (sign in via CLI FIRST before starting the MCP server)",
    "  4. university-fetch courses init --pretty   (or `courses add` non-interactively)",
    "  5. Start `university-fetch-mcp` (recommended env: UNIVERSITY_FETCH_BROWSER_TRANSPORT=pipe)",
    "",
    "Usage:",
    "  university-fetch init [--faculty-code <code>] [--base-dir <dir>] [--backend <backend>] [--vpn-mode <mode>] [--yes] [--create-base-dir] [--pretty]",
    "  university-fetch doctor [--vpn-mode <mode>] [--backend <backend>] [--course-map <path>] [--timetable <path>] [--manifest <path>] [--profile-dir <dir>] [--browser-port <port>] [--pretty]",
    "  university-fetch config <path|show> [--pretty]",
    "  university-fetch config set <key> <value> [--pretty]",
    "  university-fetch config unset <key> [--pretty]",
    "  university-fetch courses init [--source webclass|moodle|all] [--base-dir <dir>] [--course-map <path>] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--vpn-mode <mode>] [--pretty]",
    "  university-fetch courses add --code <code> --folder <name> [--moodle-id <id>] [--webclass-code <code>] [--alias <name>] [--base-dir <dir>] [--course-map <path>] [--pretty]",
    "  university-fetch login [--source webclass|moodle|all] [--profile-dir <dir>] [--browser-port <port>] [--pretty]",
    "  university-fetch browser-stop [--profile-dir <dir>] [--browser-port <port>] [--pretty]",
    "  university-fetch auth-status [--backend <none|keychain|secret_service|command|oci_vault>] [--pretty]",
    "  university-fetch auth-set --source <webclass|moodle> --username <id> [--backend <keychain|secret_service>]  (reads password from stdin)",
    "  university-fetch auth-clear --source <webclass|moodle|all> [--backend <keychain|secret_service>] [--pretty]",
    "  university-fetch list-courses [--source webclass|moodle|site|all] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--pretty]",
    "  university-fetch list-items --source <webclass|moodle|site> --course <code|name|url> [--manifest <path>] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--pretty]",
    "  university-fetch resolve-items --source <webclass|moodle|site> --course <code|name|url> (--items <id1,id2,...> | --all) [--manifest <path>] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--pretty]",
    "  university-fetch fetch-items --input <resolved.json|-> [--manifest <path>] [--course-map <path>] [--dest-root <dir>] [--actor <name>] [--include-bundles] [--force] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--pretty]",
    "  university-fetch get-due-items [--source <source>] [--course <course>] [--from <date>] [--to <date>] [--days <N>] [--no-body]",
    "  university-fetch sweep-due-text [--source <source>] [--course <course>] [--from <date>] [--to <date>] [--days <N>]",
    "  university-fetch get-timetable [--date <YYYY-MM-DD>]",
    "  university-fetch get-course-updates [--source <webclass|moodle|site|all>] [--course <code|name>] [--pretty]",
    "  university-fetch list-hoppii-items [--source <all|messages|bulletin>] [--folder <inbox|sent|trash_inbox|trash_sent|draft>] [--range <all|3months|6months>] [--scope <active|history|saved>] [--year <YYYY>] [--max-pages <N>] [--refresh] [--pretty]",
    "  university-fetch get-hoppii-item --item-id <hoppii:msg:ID|hoppii:bulletin:ID> [--folder <folder>] [--range <range>] [--scope <scope>] [--max-pages <N>] [--refresh] [--pretty]  (note: marks unread Hoppii items as read on the server)",
    "  university-fetch diff-tasks --input <notion-task-array.json|-> [--source <webclass|moodle|site|all>] [--course <course>] [--from <date>] [--to <date>]",
    "",
    "Options:",
    "  --source <src>          Target source: webclass | moodle | site | all",
    "  --course <query>        Course code (e.g. C0101), course name, or course URL",
    "  --year <YYYY>           Academic year for deadline, sweep and task comparisons",
    "  --term <spring|fall>    Academic term for deadline, sweep and task comparisons",
    "  --items <id1,id2,...>   Comma-separated item_ids to resolve",
    "  --all                   Resolve all items in the course",
    "  --input <path|->        Resolved manifest JSON file path, or '-' to read from stdin",
    "  --vpn-mode <mode>       external | helper | disabled for login and course operations",
    "  --course-sites <path>   Course site allowlist for course operations",
    "  --timetable <path>      Timetable JSON for get-timetable / doctor",
    "  --faculty-code <code>   Default syllabus faculty for init / get-timetable",
    "  --base-dir <dir>        Destination directory for init / courses init / courses add",
    "  --backend <backend>     Credential backend: none | keychain | secret_service | command | oci_vault",
    "  --yes                   Allow non-interactive init using flags and safe OS defaults",
    "  --create-base-dir       Allow init (including --yes) to create a missing --base-dir",
    "  --code <code>           Course code for courses add",
    "  --folder <name>         Local folder name for courses add",
    "  --moodle-id <id>        Numeric Moodle course ID for courses add",
    "  --webclass-code <code>  WebClass course code for courses add",
    "  --alias <name>          Comma-separated alias name(s) for courses add",
    "  --cache-dir <dir>       Cache directory for get-timetable and Hoppii commands",
    "  --course-map <path>     Course-to-folder mapping JSON path",
    "  --dest-root <dir>       Override base directory for course folders (still requires course mapping)",
    "  --actor <name>          Actor recorded in manifest.json (e.g. antigravity, codex, muse, cli)",
    "  --include-bundles       Also download optional folder ZIP bundles alongside individual files",
    "  --force                 Re-fetch even if item_id is already recorded in manifest.json",
    `  --manifest <path>       Path to fetch ledger JSON (default: ${displayManifestPath})`,
    `  --profile-dir <dir>     Dedicated Chromium profile dir (default: ${displayProfileDir})`,
    `  --browser-port <port>   Dedicated Chromium local CDP port (default: ${DEFAULT_BROWSER_PORT})`,
    "  --headed                Show dedicated browser window if launching a new daemon",
    "  --pretty, -p            Pretty-print JSON output",
    "  --help, -h              Show this help",
  ].join("\n");
}

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));
  const hoppii = /^(?:get|list)[-_]hoppii[-_]items?$/.test(command);
  let pretty = false;
  let exitCode = 0;
  try {
    pretty = parseBooleanFlag(flags.pretty, "pretty");
    const help = parseBooleanFlag(flags.help, "help");
    if (!command || help || command === "help") {
      process.stdout.write(usageText() + "\n");
      return;
    }
    const overrides = configurationOverrides(flags, command);
    const validatedProfileDir = requireStringFlag(flags, "profile-dir");
    const validatedManifestPath = requireStringFlag(flags, "manifest");
    const validatedInputPath = requireStringFlag(flags, "input");
    const validatedDestRoot = requireStringFlag(flags, "dest-root");
    requireStringFlag(flags, "course-sites");
    requireStringFlag(flags, "timetable");
    requireStringFlag(flags, "cache-dir");
    requireStringFlag(flags, "course-map");
    const rawBrowserPort = requireStringFlag(flags, "browser-port");
    let port;
    if (rawBrowserPort !== undefined) {
      if (command === "doctor") {
        // Validate raw --browser-port syntax independently of runtime.json so doctor
        // still emits a full diagnostic report when runtime.json is broken.
        const trimmedPort = rawBrowserPort.trim();
        const parsedPort = /^\d+$/.test(trimmedPort) ? Number(trimmedPort) : NaN;
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
          throw new UniversityFetchError("INVALID_ARGUMENT", "Browser port must be an integer from 1 to 65535.");
        }
        port = parsedPort;
      } else {
        port = resolveBrowserConfig({ port: rawBrowserPort }).port;
      }
    }

    const headed = parseBooleanFlag(flags.headed, "headed");
    let result;
    if (command === "init") {
      if (positional.length > 0) {
        throw new UniversityFetchError("INVALID_ARGUMENT", `Unexpected positional argument "${positional[0]}" for "init".`);
      }
      result = await runInit({
        facultyCode: overrides.facultyCode,
        baseDir: requireStringFlag(flags, "base-dir"),
        backend: overrides.backend,
        vpnMode: overrides.vpnMode,
        yes: parseBooleanFlag(flags.yes, "yes"),
        createBaseDir: parseBooleanFlag(flags["create-base-dir"], "create-base-dir"),
      });
    } else if (command === "doctor") {
      if (positional.length > 0) {
        throw new UniversityFetchError("INVALID_ARGUMENT", `Unexpected positional argument "${positional[0]}" for "doctor".`);
      }
      result = await runDoctor({
        vpnMode: overrides.vpnMode,
        backend: overrides.backend,
        courseMapPath: overrides.courseMapPath,
        timetablePath: overrides.timetablePath,
        manifestPath: validatedManifestPath,
        profileDir: validatedProfileDir,
        port,
      });
    } else if (command === "config") {
      const sub = positional[0] || "";
      if (sub === "path") {
        if (positional.length > 1) {
          throw new UniversityFetchError("INVALID_ARGUMENT", `Unexpected positional argument "${positional[1]}" for "config path".`);
        }
        result = runConfigPath();
      } else if (sub === "show") {
        if (positional.length > 1) {
          throw new UniversityFetchError("INVALID_ARGUMENT", `Unexpected positional argument "${positional[1]}" for "config show".`);
        }
        result = sanitizeConfigShowOutput(runConfigShow());
        process.stdout.write(JSON.stringify(result, null, pretty ? 2 : 0) + "\n");
        return;
      } else if (sub === "set") {
        if (positional.length !== 3) {
          throw new UniversityFetchError("INVALID_ARGUMENT", "Usage: university-fetch config set <key> <value>");
        }
        result = runConfigSet({ key: positional[1], value: positional[2] });
      } else if (sub === "unset") {
        if (positional.length !== 2) {
          throw new UniversityFetchError("INVALID_ARGUMENT", "Usage: university-fetch config unset <key>");
        }
        result = runConfigUnset({ key: positional[1] });
      } else {
        throw new UniversityFetchError("INVALID_ARGUMENT", "Usage: university-fetch config <path|show|set|unset>");
      }
    } else if (command === "courses") {
      const sub = positional[0] || "";
      if (positional.length > 1) {
        throw new UniversityFetchError("INVALID_ARGUMENT", `Unexpected positional argument "${positional[1]}" for "courses ${sub}".`);
      }
      if (sub === "init") {
        assertAllowedFlags(
          flags,
          new Set(["help", "pretty", ...browserFlags, "source", "base-dir", "course-map", "headed", "vpn-mode"]),
          "courses init"
        );
        result = await runCoursesInit({
          source: requireStringFlag(flags, "source") || "all",
          baseDir: requireStringFlag(flags, "base-dir"),
          courseMapPath: overrides.courseMapPath,
          profileDir: validatedProfileDir,
          port,
          headed,
          vpnMode: overrides.vpnMode,
          listCoursesFn: listCourses,
        });
      } else if (sub === "add") {
        assertAllowedFlags(
          flags,
          new Set(["help", "pretty", "code", "folder", "moodle-id", "webclass-code", "alias", "base-dir", "course-map"]),
          "courses add"
        );
        result = await runCoursesAdd({
          code: requireStringFlag(flags, "code"),
          folder: requireStringFlag(flags, "folder"),
          moodleId: requireStringFlag(flags, "moodle-id"),
          webclassCode: requireStringFlag(flags, "webclass-code"),
          alias: requireStringFlag(flags, "alias"),
          baseDir: requireStringFlag(flags, "base-dir"),
          courseMapPath: overrides.courseMapPath,
        });
      } else {
        throw new UniversityFetchError("INVALID_ARGUMENT", "Usage: university-fetch courses <init|add>");
      }
    } else if (command === "login") {
      const loginSource =
        flags.source === undefined ? "all" : requireStringFlag(flags, "source");
      result = await openManualLoginBrowser({
        ...overrides,
        source: loginSource,
        profileDir: validatedProfileDir,
        port,
      });
    } else if (command === "browser-stop") {
      result = await stopDedicatedBrowser({
        profileDir: validatedProfileDir,
        port,
      });
    } else if (command === "get-timetable") {
      result = await getTimetable({ ...overrides, date: flags.date, profileDir: validatedProfileDir, port, headed });
    } else if (command === "get-course-updates") {
      result = await getCourseUpdates({
        ...overrides,
        source: flags.source, course: flags.course, manifestPath: validatedManifestPath,
        profileDir: validatedProfileDir, port, headed,
      });
    } else if (command === "list-hoppii-items" || command === "list_hoppii_items") {
      if (positional.length > 0) {
        throw new UniversityFetchError("INVALID_ARGUMENT", `Unexpected positional argument "${positional[0]}" for "${command}".`);
      }
      result = await listHoppiiItems({
        ...overrides,
        source: flags.source ?? "all",
        message_folder: flags.folder,
        message_range: flags.range,
        bulletin_scope: flags.scope,
        year: flags.year === undefined ? undefined : flags.year === true ? NaN : Number(flags.year),
        max_pages: flags["max-pages"] === undefined ? undefined : flags["max-pages"] === true ? NaN : Number(flags["max-pages"]),
        refresh: parseBooleanFlag(flags.refresh, "refresh"),
        profileDir: validatedProfileDir,
        port,
        headed,
      });
    } else if (command === "get-hoppii-item" || command === "get_hoppii_item") {
      if (positional.length > 0) {
        throw new UniversityFetchError("INVALID_ARGUMENT", `Unexpected positional argument "${positional[0]}" for "${command}".`);
      }
      result = await getHoppiiItem({
        ...overrides,
        item_id: flags["item-id"] ?? flags.item_id,
        source: flags.source,
        message_folder: flags.folder,
        message_range: flags.range,
        bulletin_scope: flags.scope,
        max_pages: flags["max-pages"] === undefined ? undefined : flags["max-pages"] === true ? NaN : Number(flags["max-pages"]),
        refresh: parseBooleanFlag(flags.refresh, "refresh"),
        profileDir: validatedProfileDir,
        port,
        headed,
      });
    } else if (["get-due-items", "sweep-due-text", "diff-tasks"].includes(command)) {
      const options = {
        ...overrides,
        source: flags.source, course: flags.course, from: flags.from, to: flags.to,
        year: flags.year === undefined ? undefined : flags.year === true ? NaN : Number(flags.year),
        term: flags.term,
        days: flags.days === undefined ? undefined : flags.days === true ? NaN : Number(flags.days),
        manifestPath: validatedManifestPath, profileDir: validatedProfileDir, port, headed,
      };
      if (command === "get-due-items") result = await getDueItems({ ...options, include_body: !parseBooleanFlag(flags["no-body"], "no-body") });
      if (command === "sweep-due-text") result = await sweepDueText(options);
      if (command === "diff-tasks") {
        if (!validatedInputPath) throw new UniversityFetchError("INVALID_ARGUMENT", "Provide --input.");
        let notion_tasks;
        try { notion_tasks = JSON.parse(fs.readFileSync(validatedInputPath === "-" ? 0 : validatedInputPath, "utf8")); }
        catch { throw new UniversityFetchError("INVALID_ARGUMENT", "Could not read the Notion task JSON array."); }
        result = await diffTasks({ ...options, notion_tasks });
      }
    } else if (command === "auth-status") {
      const status = getAuthStatus(overrides);
      const sanitizedStatus = publicResult(status);
      const backend = publicResult(
        status?.webclass?.backend ?? status?.moodle?.backend ?? resolveCredentialBackend(overrides)
      );
      // `publicResult` intentionally redacts keys named `auth`; sanitize the status
      // object itself first so the structured auth-status payload is preserved safely.
      result = { ok: true, backend, auth: sanitizedStatus, keychain: sanitizedStatus };
      process.stdout.write(JSON.stringify(result, null, pretty ? 2 : 0) + "\n");
      return;
    } else if (command === "auth-set") {
      if (!LMS_SOURCES.includes(flags.source)) {
        throw new UniversityFetchError("INVALID_ARGUMENT", "Specify --source webclass or moodle");
      }
      if (
        typeof flags.username !== "string" ||
        !flags.username.trim() ||
        flags.username.trim().startsWith("-") ||
        /[\x00-\x1f\x7f]/.test(flags.username)
      ) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Specify a valid --username <id> (non-empty string, no leading '-', no control characters)."
        );
      }
      const backend = resolveCredentialBackend(overrides);
      assertBackendSupportsWrite(flags.source, backend);
      if (process.stdin.isTTY) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Pass the password via piped stdin (not an interactive TTY) to prevent echoing passwords on screen."
        );
      }
      const password = fs.readFileSync(0, "utf8").replace(/\r?\n$/, "");
      if (!password) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Pass the password via stdin (e.g. printf '%s' \"$PASS\" | university-fetch auth-set --source moodle --username <id>)."
        );
      }
      result = { ok: true, ...saveCredentials(flags.source, flags.username.trim(), password, overrides) };
    } else if (command === "auth-clear") {
      if (typeof flags.source !== "string" || !flags.source.trim()) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Specify --source <webclass|moodle|all>."
        );
      }
      const src = flags.source.trim();
      const targets = src === "all" ? [...LMS_SOURCES] : LMS_SOURCES.includes(src) ? [src] : null;
      if (!targets) {
        throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid source: ${src}`);
      }
      result = { ok: true, results: targets.map((s) => deleteCredentials(s, overrides)) };
    } else if (command === "list-courses" || command === "list_courses") {
      result = await listCourses({
        ...overrides,
        source: flags.source || "all",
        profileDir: validatedProfileDir,
        port,
        headed,
      });
    } else if (command === "list-items" || command === "list_items") {
      result = await listItems({
        ...overrides,
        source: flags.source,
        course: flags.course,
        manifestPath: validatedManifestPath,
        profileDir: validatedProfileDir,
        port,
        headed,
      });
    } else if (command === "resolve-items" || command === "resolve_items") {
      result = await resolveItems({
        ...overrides,
        source: flags.source,
        course: flags.course,
        itemIds: flags.items || [],
        all: parseBooleanFlag(flags.all, "all"),
        manifestPath: validatedManifestPath,
        profileDir: validatedProfileDir,
        port,
        headed,
      });
    } else if (command === "fetch-items" || command === "fetch_items") {
      if (!validatedInputPath) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Specify --input <resolved.json|-> containing resolve-items output."
        );
      }
      const rawJson =
        validatedInputPath === "-"
          ? fs.readFileSync(0, "utf8")
          : fs.readFileSync(validatedInputPath, "utf8");
      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `Failed to parse JSON input from ${validatedInputPath}.`
        );
      }
      result = await fetchItems({
        ...overrides,
        resolvedItems: parsed,
        manifestPath: validatedManifestPath,
        destRoot: validatedDestRoot,
        actor: flags.actor || process.env.UNIVERSITY_FETCH_ACTOR || "cli",
        includeBundles: parseBooleanFlag(flags["include-bundles"], "include-bundles"),
        force: parseBooleanFlag(flags.force, "force"),
        profileDir: validatedProfileDir,
        port,
        headed,
      });
    } else {
      throw new UniversityFetchError("UNKNOWN_COMMAND", `Unknown command: ${command}`);
    }

    printJson(hoppii ? sanitizeHoppiiValue(result) : result, pretty);
    exitCode = result.ok === false ? 1 : result.partial ? 2 : 0;
    if ((command === "list-hoppii-items" || command === "list_hoppii_items") &&
        Array.isArray(result.coverage)) {
      const hasFailed = result.coverage.some(row => row.status === "failed");
      const hasPartial = result.coverage.some(row => row.status === "partial");
      const hasUsable = result.coverage.some(row => ["ok", "partial"].includes(row.status));
      if (hasFailed) {
        exitCode = hasUsable ? 2 : 1;
      } else if (hasPartial) {
        exitCode = 2;
      }
    }
  } catch (err) {
    const errorPayload =
      err instanceof UniversityFetchError
        ? err.toJSON()
        : {
            code: err.code || "INTERNAL_ERROR",
            message: err.message || String(err),
          };
    const error = hoppii ? sanitizeHoppiiValue(errorPayload) : errorPayload;
    printJson({ ok: false, error, warnings: error.warnings ?? [] }, pretty);
    exitCode = 1;
  } finally {
    // One-shot CLI processes exit immediately, so idle timers cannot fire.
    // Always close any VPN session or persistent pipe browser opened by this process before exiting.
    try {
      await closeMoodleVpnSession();
    } catch {
      // Ignore cleanup errors; helper 30m and gateway 5m safety valves remain active.
    }
    try {
      await closePipeBrowsers();
    } catch {
      // Ignore cleanup errors so they never mask the primary exit code.
    }
    process.exitCode = exitCode;
  }
}

main();
