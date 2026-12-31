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
  MCP_CLI_TOOL_MAP,
  CLI_COMMAND_FLAGS,
  listCliSchemaCommands,
  describeCliSchemaCommand,
  resolveMcpCommand,
  readArgsFile,
  readStringFlag,
  parseBooleanFlag,
  dispatchMcpParityCommand,
  computeMcpCliExitCode,
  stripPendingPath,
  formatCliErrorPayload,
} from "../src/cli/mcp-parity.mjs";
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
  getSyllabusInfo,
  searchSyllabus,
  searchOpac,
  getOpacItem,
  listFacultyNews,
  getFacultyNewsItem,
  diffTasks,
  searchMaterials,
  getCourseUpdates,
  ledgerCheck,
  getBrief,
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

const CLI_HANDLERS = {
  getAuthStatus,
  resolveCredentialBackend,
  listCourses,
  listItems,
  resolveItems,
  fetchItems,
  getDueItems,
  sweepDueText,
  getTimetable,
  getSyllabusInfo,
  searchSyllabus,
  searchOpac,
  getOpacItem,
  listFacultyNews,
  getFacultyNewsItem,
  diffTasks,
  searchMaterials,
  getCourseUpdates,
  ledgerCheck,
  getBrief,
  listHoppiiItems,
  getHoppiiItem,
};

const BOOLEAN_FLAGS = new Set([
  "pretty",
  "headed",
  "help",
  "refresh",
  "all",
  "force",
  "include-bundles",
  "no-body",
  "include-body",
  "include-loan-status",
  "no-loan-status",
  "yes",
  "create-base-dir",
  "check-exists",
  "no-commit",
  "unfetched-only",
  "unread-only",
  "dry-run",
  "verify-hash",
  "missing-only",
]);

const SHORT_FLAGS = new Map([
  ["-p", "pretty"],
  ["-h", "help"],
]);

const BOOLEAN_LITERAL_RE = /^(?:true|false|1|0)$/i;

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
      if (next !== undefined && BOOLEAN_LITERAL_RE.test(next.trim())) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (BOOLEAN_FLAGS.has(key)) {
          // Known boolean flags only consume an explicit boolean literal;
          // everything else remains a positional argument (e.g. schema targets).
          if (next !== undefined && BOOLEAN_LITERAL_RE.test(next.trim())) {
            flags[key] = next;
            i++;
          } else {
            flags[key] = true;
          }
        } else {
          const nextIsFlag = next === undefined || next.startsWith("--") || SHORT_FLAGS.has(next);
          if (nextIsFlag) {
            flags[key] = true;
          } else {
            flags[key] = next;
            i++;
          }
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
  process.stdout.write(
    JSON.stringify(publicResult(stripPendingPath(obj)), null, pretty ? 2 : 0) + "\n"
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

function configurationOverrides(flags, command) {
  const name = command.replaceAll("_", "-") || "help";
  if (Object.hasOwn(CLI_COMMAND_FLAGS, name)) {
    assertAllowedFlags(flags, new Set(["help", "pretty", ...CLI_COMMAND_FLAGS[name]]), command);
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
    // On get-syllabus-info, --faculty-code is the MCP catalog faculty_code paired
    // with --syllabus-id; it must not override the configured default_faculty_code.
    if (flag === "faculty-code" && name === "get-syllabus-info") continue;
    options[key] = flag === "backend" ? value.toLowerCase() : value;
  }
  return options;
}

const requireStringFlag = readStringFlag;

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
  const aliasLines = Object.entries(MCP_CLI_TOOL_MAP).map(
    ([tool, commandName]) => `  ${commandName} / ${tool}`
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
    "All 21 MCP tools are directly callable via CLI without running an MCP server (same shared core",
    "logic; compact JSON by default, --pretty for indented JSON, structured JSON errors + non-zero",
    "exit codes). All 21 commands also accept --args-file <path|-> with a JSON object matching the",
    "MCP tool input schema ('-' reads stdin); explicit CLI flags override args-file fields:",
    "",
    "MCP-equivalent commands (kebab-case / snake_case aliases):",
    ...aliasLines,
    "",
    "Usage:",
    "  university-fetch schema [command] [--pretty]  (offline JSON schema for all MCP-equivalent and CLI-only commands)",
    "  university-fetch init [--faculty-code <code>] [--base-dir <dir>] [--backend <backend>] [--vpn-mode <mode>] [--yes] [--create-base-dir] [--pretty]",
    "  university-fetch doctor [--vpn-mode <mode>] [--backend <backend>] [--course-map <path>] [--timetable <path>] [--manifest <path>] [--profile-dir <dir>] [--browser-port <port>] [--pretty]",
    "  university-fetch config <path|show> [--pretty]",
    "  university-fetch config set <key> <value> [--pretty]",
    "  university-fetch config unset <key> [--pretty]",
    "  university-fetch courses init [--source webclass|moodle|all] [--base-dir <dir>] [--course-map <path>] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--vpn-mode <mode>] [--pretty]",
    "  university-fetch courses add --code <code> --folder <name> [--moodle-id <id>] [--webclass-code <code>] [--alias <name>] [--base-dir <dir>] [--course-map <path>] [--pretty]",
    "  university-fetch login [--source webclass|moodle|all] [--profile-dir <dir>] [--browser-port <port>] [--pretty]",
    "  university-fetch browser-stop [--profile-dir <dir>] [--browser-port <port>] [--pretty]",
    "  university-fetch auth-status [--backend <none|keychain|secret_service|command|oci_vault>] [--args-file <path|->] [--pretty]",
    "  university-fetch auth-set --source <webclass|moodle> --username <id> [--backend <keychain|secret_service>]  (reads password from stdin)",
    "  university-fetch auth-clear --source <webclass|moodle|all> [--backend <keychain|secret_service>] [--pretty]",
    "  university-fetch list-courses [--source webclass|moodle|site|all] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--args-file <path|->] [--pretty]",
    "  university-fetch list-items --source <webclass|moodle|site> --course <code|name|url> [--unfetched-only] [--kinds <csv>] [--query <text>] [--manifest <path>] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--args-file <path|->] [--pretty]",
    "  university-fetch resolve-items --source <webclass|moodle|site> --course <code|name|url> (--items <id1,id2,...> | --all) [--concurrency <1..6>] [--manifest <path>] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--args-file <path|->] [--pretty]",
    "  university-fetch fetch-items (--input <resolved.json|-> | --items <csv> | --item-ids <csv> | --args-file <path|->) [--dry-run] [--concurrency <1..6>] [--manifest <path>] [--course-map <path>] [--dest-root <dir>] [--actor <name>] [--include-bundles] [--force] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--pretty]",
    "  university-fetch get-due-items [--source <source>] [--course <course>] [--from <date>] [--to <date>] [--days <N>] [--include-body | --no-body] [--args-file <path|->] [--pretty]",
    "  university-fetch sweep-due-text [--source <source>] [--course <course>] [--from <date>] [--to <date>] [--days <N>] [--args-file <path|->] [--pretty]",
    "  university-fetch get-timetable [--date <YYYY-MM-DD>] [--args-file <path|->] [--pretty]",
    "  university-fetch get-syllabus-info [--course <code|name|all>] [--year <YYYY>] [--term <spring|fall>] [--faculty-code <code>] [--syllabus-id <id>] [--args-file <path|->] [--pretty]",
    "  university-fetch search-syllabus --query <text> [--faculty <name>] [--year <YYYY>] [--term <spring|fall>] [--cache-dir <dir>] [--args-file <path|->] [--pretty]",
    "  university-fetch search-opac (--query <text> | --title <text> | --author <text> | --publisher <text> | --isbn <isbn> | --issn <issn> | --subject <text> | --call-number <text> | --ncid <ncid>) [--library <library>] [--material-type <type>] [--year-from <YYYY>] [--year-to <YYYY>] [--sort <sort>] [--page <N>] [--per-page <20|50|100>] [--cache-dir <dir>] [--args-file <path|->] [--pretty]",
    "  university-fetch get-opac-item --bibid <id> [--record-type <book|serial>] [--include-loan-status | --no-loan-status] [--cache-dir <dir>] [--args-file <path|->] [--pretty]",
    "  university-fetch list-faculty-news --faculty <faculty> [--year <YYYY>] [--audience <all|students>] [--source <source>] [--max-items <N>] [--refresh] [--cache-dir <dir>] [--args-file <path|->] [--pretty]",
    "  university-fetch get-faculty-news-item --faculty <faculty> --source <source> (--item-id <id> | --item_id <id>) [--year <YYYY>] [--refresh] [--cache-dir <dir>] [--args-file <path|->] [--pretty]",
    "  university-fetch search-materials --query <text> [--source <webclass|moodle|site|all>] [--course <course>] [--limit <1..500>] [--ext <ext1,ext2,...>] [--extensions <ext1,ext2,...>] [--since <YYYY-MM-DD|ISO-8601>] [--check-exists] [--manifest <path>] [--course-map <path>] [--args-file <path|->] [--pretty]",
    "  university-fetch get-course-updates [--source <webclass|moodle|site|all>] [--course <code|name>] [--no-commit] [--unfetched-only] [--kinds <csv>] [--args-file <path|->] [--pretty]",
    "  university-fetch ledger-check [--source <webclass|moodle|site|all>] [--course <code|name>] [--verify-hash] [--missing-only] [--manifest <path>] [--course-map <path>] [--args-file <path|->] [--pretty]",
    "  university-fetch brief [--date <YYYY-MM-DD>] [--days <0..366>] [--include <csv>] [--exclude <csv>] [--unread-only] [--include-body | --no-body] [--source <webclass|moodle|site|all>] [--faculty <faculty>] [--news-max-items <1..100>] [--hoppii-limit <1..100>] [--refresh] [--profile-dir <dir>] [--browser-port <port>] [--headed] [--vpn-mode <mode>] [--course-sites <path>] [--course-map <path>] [--manifest <path>] [--timetable <path>] [--faculty-code <code>] [--cache-dir <dir>] [--args-file <path|->] [--pretty]",
    "  university-fetch list-hoppii-items [--source <all|messages|bulletin>] [--folder|--message-folder <inbox|sent|trash_inbox|trash_sent|draft>] [--range|--message-range <all|3months|6months>] [--scope|--bulletin-scope <active|history|saved>] [--year <YYYY>] [--max-pages <N>] [--refresh] [--unread-only] [--query <text>] [--limit <1..500>] [--since <YYYY-MM-DD|ISO-8601>] [--args-file <path|->] [--pretty]",
    "  university-fetch get-hoppii-item --item-id <hoppii:msg:ID|hoppii:bulletin:ID> [--source <messages|bulletin>] [--folder|--message-folder <folder>] [--range|--message-range <range>] [--scope|--bulletin-scope <scope>] [--max-pages <N>] [--refresh] [--args-file <path|->] [--pretty]  (note: marks unread Hoppii items as read on the server)",
    "  university-fetch diff-tasks (--input <notion-task-array.json|-> | --args-file <path|->) [--source <webclass|moodle|site|all>] [--course <course>] [--from <date>] [--to <date>] [--pretty]",
    "",
    "Options:",
    "  --args-file <path|->    JSON object matching the MCP tool input schema; '-' reads stdin (CLI flags override fields)",
    "  --source <src>          Target source: webclass | moodle | site | all",
    "  --course <query>        Course code (e.g. C0101), course name, or course URL",
    "  --year <YYYY>           Academic year for deadlines, syllabus, news, task comparisons and list-hoppii-items (not get-hoppii-item)",
    "  --term <spring|fall>    Academic term for deadlines, syllabus and task comparisons",
    "  --items <id1,id2,...>   Comma-separated item_ids to resolve or fetch (fetch-items also accepts alias --item-ids)",
    "  --all                   Resolve all items in the course",
    "  --dry-run               Plan fetch-items without downloading material files, creating course folders/temporary staging directories, replaying pending journals, or updating manifest.json/.pending (live LMS re-resolution uses the dedicated browser session like resolve_items)",
    "  --no-commit             Compare get-course-updates against the existing snapshot without writing snapshots",
    "  --unfetched-only        Only return items/candidates where already_fetched is false",
    "  --verify-hash           Verify recorded file SHA-256 hashes in ledger-check (offline; default: false)",
    "  --missing-only          Only report missing files in ledger-check",
    "  --date <YYYY-MM-DD>     Target date for brief / get-timetable (default: today in Asia/Tokyo)",
    "  --days <0..366>         Days ahead for brief deadline window (default: 7)",
    "  --include <csv>         Comma-separated brief sections to include (timetable,due,hoppii,faculty_news)",
    "  --exclude <csv>         Comma-separated brief sections to exclude",
    "  --faculty <faculty>     Faculty news site for list-faculty-news / brief",
    "  --news-max-items <1..100>  Maximum faculty news items in brief (default: 10)",
    "  --hoppii-limit <1..100> Maximum total Hoppii items returned across selected sources (1-100, default 20)",
    "  --unread-only           Only return Hoppii items where is_read is false (brief defaults to true)",
    "  --kinds <csv>           Comma-separated kind filters (list-items / get-course-updates)",
    "  --concurrency <1..6>    Bounded parallel resolve/fetch concurrency (default: 4)",
    "  --input <path|->        Resolved manifest or Notion task JSON file path, or '-' to read from stdin",
    "  --include-body          Include deadline body sweep for get-due-items / brief (default: true)",
    "  --no-body               Skip deadline body sweep for get-due-items / brief",
    "  --include-loan-status   Fetch live OPAC loan status for physical holdings (default: true)",
    "  --no-loan-status        Skip live OPAC loan status lookup",
    "  --limit <1..500>        Maximum number of results for search-materials or list-hoppii-items (total_count and truncated are reported)",
    "  --ext <ext1,ext2,...>   Filter search-materials by file extension (comma-separated; alias --extensions; case-insensitive, optional leading dot)",
    "  --since <date|iso>      Only include search-materials/list-hoppii-items at/after YYYY-MM-DD (JST midnight) or ISO-8601 timestamp with timezone",
    "  --check-exists          Stat returned search-materials files; adds exists per result and missing_count",
    "  --vpn-mode <mode>       external | helper | disabled for login and course operations",
    "  --course-sites <path>   Course site allowlist for course operations",
    "  --timetable <path>      Timetable JSON for get-timetable / doctor",
    "  --faculty-code <code>   Default syllabus faculty for init / get-timetable; on get-syllabus-info it sets the catalog faculty_code paired with --syllabus-id without overriding default_faculty_code",
    "  --base-dir <dir>        Destination directory for init / courses init / courses add",
    "  --backend <backend>     Credential backend: none | keychain | secret_service | command | oci_vault",
    "  --yes                   Allow non-interactive init using flags and safe OS defaults",
    "  --create-base-dir       Allow init (including --yes) to create a missing --base-dir",
    "  --code <code>           Course code for courses add",
    "  --folder <name>         Local folder name for courses add (or Hoppii message_folder alias)",
    "  --moodle-id <id>        Numeric Moodle course ID for courses add",
    "  --webclass-code <code>  WebClass course code for courses add",
    "  --alias <name>          Comma-separated alias name(s) for courses add",
    "  --cache-dir <dir>       Cache directory for get-timetable, syllabus, OPAC, news, and Hoppii commands",
    "  --course-map <path>     Course-to-folder mapping JSON path",
    "  --dest-root <dir>       Override base directory for course folders (still requires course mapping)",
    "  --actor <name>          Actor recorded in manifest.json (e.g. antigravity, codex, muse, cli)",
    "  --include-bundles       Also download optional folder ZIP bundles alongside individual files",
    "  --force                 Re-fetch even if item_id is already recorded in manifest.json",
    "  --refresh               Bypass cached pages for news/Hoppii/brief commands",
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
  const hoppii = /^(?:get|list)[-_]hoppii[-_]items?$/.test(command) || command === "brief";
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
    const validatedArgsFile = requireStringFlag(flags, "args-file");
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
    const resolvedMcpCommand = resolveMcpCommand(command);
    if (resolvedMcpCommand) {
      const { tool } = resolvedMcpCommand;
      if (positional.length > 0) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `Unexpected positional argument "${positional[0]}" for "${command}".`
        );
      }
      let baseArgs = {};
      let skipShapeValidation = false;
      if (tool === "fetch_items") {
        const hasInput = validatedInputPath !== undefined;
        const hasArgsFile = validatedArgsFile !== undefined;
        const hasItemsFlag = flags.items !== undefined;
        const hasItemIdsFlag = flags["item-ids"] !== undefined;
        const hasItemIdFlags = hasItemsFlag || hasItemIdsFlag;
        if (hasItemsFlag && hasItemIdsFlag) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Flags --items and --item-ids cannot be combined."
          );
        }
        if (hasInput && hasArgsFile) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Specify either --input or --args-file, not both."
          );
        }
        if (hasInput && hasItemIdFlags) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Specify either --input (resolved_items) or --items/--item-ids, not both."
          );
        }
        if (!hasInput && !hasArgsFile && !hasItemIdFlags) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Specify --input <resolved.json|->, --args-file <args.json|->, or --items <id1,id2,...> (resolved_items or item_ids)."
          );
        }
        if (hasInput) {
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
          baseArgs = { resolved_items: parsed };
          skipShapeValidation = true;
        } else if (hasArgsFile) {
          baseArgs = readArgsFile(validatedArgsFile, tool);
          if (hasItemIdFlags && baseArgs.resolved_items !== undefined) {
            throw new UniversityFetchError(
              "INVALID_ARGUMENT",
              'Cannot combine "resolved_items" from --args-file with --items/--item-ids; resolved_items and item_ids are mutually exclusive.'
            );
          }
        } else {
          baseArgs = {};
        }
      } else if (tool === "diff_tasks") {
        const hasInput = validatedInputPath !== undefined;
        const hasArgsFile = validatedArgsFile !== undefined;
        if (hasInput && hasArgsFile) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Specify either --input or --args-file, not both."
          );
        }
        if (!hasInput && !hasArgsFile) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Provide --input <notion-task-array.json|-> or --args-file <args.json|->."
          );
        }
        if (hasInput) {
          let notionTasks;
          try {
            notionTasks = JSON.parse(
              fs.readFileSync(validatedInputPath === "-" ? 0 : validatedInputPath, "utf8")
            );
          } catch {
            throw new UniversityFetchError(
              "INVALID_ARGUMENT",
              "Could not read the Notion task JSON array."
            );
          }
          baseArgs = { notion_tasks: notionTasks };
          skipShapeValidation = true;
        } else {
          baseArgs = readArgsFile(validatedArgsFile, tool);
        }
      } else {
        baseArgs = validatedArgsFile !== undefined ? readArgsFile(validatedArgsFile, tool) : {};
      }
      result = await dispatchMcpParityCommand({
        command,
        args: baseArgs,
        flags,
        overrides,
        manifestPath: validatedManifestPath,
        destRoot: validatedDestRoot,
        profileDir: validatedProfileDir,
        port,
        headed,
        defaultActor: process.env.UNIVERSITY_FETCH_ACTOR || "cli",
        handlers: CLI_HANDLERS,
        skipShapeValidation,
      });
      if (tool === "auth_status") {
        // `publicResult` intentionally redacts keys named `auth`; sanitize the
        // status object inside dispatch first so this shape is preserved safely.
        process.stdout.write(
          JSON.stringify(stripPendingPath(result), null, pretty ? 2 : 0) + "\n"
        );
        exitCode = 0;
        return;
      }
      printJson(result, pretty);
      exitCode = computeMcpCliExitCode(tool, result);
      return;
    }
    if (command === "schema") {
      if (positional.length > 1) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `Unexpected positional argument "${positional[1]}" for "schema".`
        );
      }
      if (positional.length === 0) {
        const commands = listCliSchemaCommands();
        result = {
          ok: true,
          count: commands.length,
          mcp_tool_count: commands.filter((entry) => entry.mcp_tool !== null).length,
          cli_only_count: commands.filter((entry) => entry.mcp_tool === null).length,
          commands,
        };
      } else {
        result = { ok: true, command: describeCliSchemaCommand(positional[0]) };
      }
    } else if (command === "init") {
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
    } else {
      throw new UniversityFetchError("UNKNOWN_COMMAND", `Unknown command: ${command}`);
    }

    printJson(hoppii ? sanitizeHoppiiValue(result) : result, pretty);
    exitCode = result.ok === false ? 1 : result.partial ? 2 : 0;
  } catch (err) {
    const errorPayload = formatCliErrorPayload(err);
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
