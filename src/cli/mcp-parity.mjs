/**
 * Single source of truth for 1:1 CLI <-> MCP tool parity.
 *
 * Imports MCP_TOOLS from the MCP server and the shared core functions from
 * ../index.mjs so the CLI never duplicates business logic.
 */
import fs from "node:fs";
import {
  MCP_TOOLS,
  executeValidatedMcpTool,
  formatToolErrorPayload,
  isAllFailedResult,
  stripPendingPath,
  validateMcpToolArgs,
} from "../mcp/server.mjs";
import { UniversityFetchError } from "../index.mjs";

export { stripPendingPath, validateMcpToolArgs };
export const formatCliErrorPayload = formatToolErrorPayload;

export const MCP_CLI_TOOL_MAP = Object.freeze({
  auth_status: "auth-status",
  list_courses: "list-courses",
  list_items: "list-items",
  resolve_items: "resolve-items",
  fetch_items: "fetch-items",
  get_due_items: "get-due-items",
  sweep_due_text: "sweep-due-text",
  get_timetable: "get-timetable",
  get_syllabus_info: "get-syllabus-info",
  search_syllabus: "search-syllabus",
  search_opac: "search-opac",
  get_opac_item: "get-opac-item",
  list_faculty_news: "list-faculty-news",
  get_faculty_news_item: "get-faculty-news-item",
  diff_tasks: "diff-tasks",
  search_materials: "search-materials",
  get_course_updates: "get-course-updates",
  list_hoppii_items: "list-hoppii-items",
  get_hoppii_item: "get-hoppii-item",
  ledger_check: "ledger-check",
  brief: "brief",
});

export const CLI_TO_MCP_TOOL_MAP = Object.freeze(
  Object.fromEntries(
    Object.entries(MCP_CLI_TOOL_MAP).map(([tool, command]) => [command, tool])
  )
);

export const KNOWN_MCP_COMMANDS = Object.freeze(
  new Set(
    Object.entries(MCP_CLI_TOOL_MAP).flatMap(([tool, command]) => [command, tool])
  )
);

const MCP_COMMAND_CATEGORIES = Object.freeze({
  auth_status: "auth",
  list_courses: "courses",
  list_items: "courses",
  resolve_items: "materials",
  fetch_items: "materials",
  get_due_items: "deadlines",
  sweep_due_text: "deadlines",
  get_timetable: "timetable",
  get_syllabus_info: "syllabus",
  search_syllabus: "syllabus",
  search_opac: "library",
  get_opac_item: "library",
  list_faculty_news: "news",
  get_faculty_news_item: "news",
  diff_tasks: "tasks",
  search_materials: "materials",
  get_course_updates: "courses",
  ledger_check: "materials",
  brief: "summary",
  list_hoppii_items: "hoppii",
  get_hoppii_item: "hoppii",
});

const MCP_COMMAND_SIDE_EFFECTS = Object.freeze({
  fetch_items: "Writes downloaded materials to local course folders and updates manifest.json. dry_run: true performs no downloads, no course-folder or temporary-stage creation, and no manifest.json/.pending updates or ledger commits (live LMS re-resolution uses the dedicated browser session just like resolve_items).",
  get_course_updates: "Updates the local course listing baseline after a successful listing. no_commit: true compares against the existing snapshot without writing or updating snapshots.",
  get_hoppii_item: "Opening an unread Hoppii item marks it as read on the Hoppii server.",
});

const freezeFlagSchemas = (flagSchemas = {}) =>
  Object.freeze(
    Object.fromEntries(
      Object.entries(flagSchemas).map(([flag, schema]) => [
        flag,
        Object.freeze({
          ...schema,
          ...(Array.isArray(schema.enum) ? { enum: Object.freeze([...schema.enum]) } : {}),
        }),
      ])
    )
  );

const freezePositional = (positional) =>
  Object.freeze({
    ...positional,
    ...(Array.isArray(positional.item_names)
      ? { item_names: Object.freeze([...positional.item_names]) }
      : {}),
  });

const cliOnlySpec = ({
  command,
  category,
  description,
  read_only,
  side_effects,
  subcommands = [],
  positional,
  required_flags = [],
  flag_schemas = {},
  subcommand_schemas = {},
  stdin_note,
}) =>
  Object.freeze({
    command,
    aliases: Object.freeze([]),
    category,
    description,
    read_only,
    side_effects,
    subcommands: Object.freeze([...subcommands]),
    ...(positional ? { positional: freezePositional(positional) } : {}),
    ...(required_flags.length > 0
      ? { required_flags: Object.freeze([...required_flags]) }
      : {}),
    ...(Object.keys(flag_schemas).length > 0
      ? { flag_schemas: freezeFlagSchemas(flag_schemas) }
      : {}),
    ...(Object.keys(subcommand_schemas).length > 0
      ? {
          subcommand_schemas: Object.freeze(
            Object.fromEntries(
              Object.entries(subcommand_schemas).map(([name, subSpec]) => [
                name,
                Object.freeze({
                  ...subSpec,
                  ...(subSpec.flags
                    ? { flags: Object.freeze([...subSpec.flags]) }
                    : {}),
                  ...(subSpec.required_flags
                    ? { required_flags: Object.freeze([...subSpec.required_flags]) }
                    : {}),
                  ...(subSpec.positional
                    ? { positional: freezePositional(subSpec.positional) }
                    : {}),
                }),
              ])
            )
          ),
        }
      : {}),
    ...(stdin_note ? { stdin_note } : {}),
  });

const LMS_CREDENTIAL_SOURCE_SCHEMA = Object.freeze({
  type: "string",
  enum: ["webclass", "moodle"],
  description: "Target LMS source.",
});

const LMS_CLEAR_SOURCE_SCHEMA = Object.freeze({
  type: "string",
  enum: ["webclass", "moodle", "all"],
  description: "Target LMS source, or all to clear both.",
});

const LMS_ANY_SOURCE_SCHEMA = Object.freeze({
  type: "string",
  enum: ["webclass", "moodle", "all"],
  description: "Target LMS source, or all.",
});

const CREDENTIAL_BACKEND_WRITE_SCHEMA = Object.freeze({
  type: "string",
  enum: ["keychain", "secret_service"],
  description: "Credential backend that supports writing.",
});

const USERNAME_SCHEMA = Object.freeze({
  type: "string",
  minLength: 1,
  pattern:
    "^[ \\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]*[^ \\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\x00-\\x1f\\x7f-][^\\x00-\\x1f\\x7f]*$",
  description: "LMS username/student ID (non-empty, no leading '-', no control characters).",
});

const VPN_MODE_SCHEMA = Object.freeze({
  type: "string",
  enum: ["external", "helper", "disabled"],
  description: "VPN connection mode.",
});

export const CLI_ONLY_COMMAND_SPECS = Object.freeze({
  schema: cliOnlySpec({
    command: "schema",
    category: "meta",
    description:
      "Inspect the CLI command and argument schema as JSON (offline; no network, browser, or Keychain access).",
    read_only: true,
    side_effects: null,
    positional: {
      min: 0,
      max: 1,
      description: "Optional command name (kebab-case or snake_case) to describe.",
    },
  }),
  help: cliOnlySpec({
    command: "help",
    category: "meta",
    description: "Show CLI usage and onboarding guidance.",
    read_only: true,
    side_effects: null,
  }),
  init: cliOnlySpec({
    command: "init",
    category: "setup",
    description:
      "Interactive or flag-driven onboarding setup for runtime config and MCP client configuration snippets.",
    read_only: false,
    side_effects:
      "Writes runtime.json, creates or updates course-folders.json (including base_dir), and may create configured base directories.",
  }),
  doctor: cliOnlySpec({
    command: "doctor",
    category: "setup",
    description:
      "Run environment, dependency, configuration, authentication, and Moodle reachability checks.",
    read_only: true,
    side_effects: null,
  }),
  config: cliOnlySpec({
    command: "config",
    category: "config",
    description:
      "Show config paths, effective configuration, or set/unset runtime configuration keys.",
    read_only: false,
    side_effects:
      "Writes runtime configuration for `config set` and `config unset`; path and show are read-only.",
    subcommands: ["path", "show", "set", "unset"],
    positional: {
      min: 1,
      max: 3,
      description: "<path|show> | set <key> <value> | unset <key>",
    },
    subcommand_schemas: {
      path: {
        description: "Print the resolved runtime configuration path.",
        flags: [],
        positional: { min: 0, max: 0, description: "No positional arguments." },
      },
      show: {
        description: "Show effective runtime configuration with secrets sanitized.",
        flags: [],
        positional: { min: 0, max: 0, description: "No positional arguments." },
      },
      set: {
        description: "Set a runtime configuration key.",
        flags: [],
        required_flags: [],
        positional: {
          min: 2,
          max: 2,
          item_names: ["key", "value"],
          description: "Requires positional <key> and <value>.",
        },
      },
      unset: {
        description: "Unset a runtime configuration key.",
        flags: [],
        positional: {
          min: 1,
          max: 1,
          item_names: ["key"],
          description: "Requires positional <key>.",
        },
      },
    },
  }),
  courses: cliOnlySpec({
    command: "courses",
    category: "courses",
    description:
      "Initialize course mappings from enrolled LMS courses or add a manual course mapping.",
    read_only: false,
    side_effects:
      "Writes course mapping configuration (`courses add`) and may update mappings or caches (`courses init`).",
    subcommands: ["init", "add"],
    positional: {
      min: 1,
      max: 1,
      description: "<init|add>",
    },
    flag_schemas: {
      source: {
        type: "string",
        enum: ["webclass", "moodle", "all"],
        description: "Target LMS source for courses init (default: all).",
      },
      "vpn-mode": VPN_MODE_SCHEMA,
    },
    subcommand_schemas: {
      init: {
        description: "Discover enrolled LMS courses and write course mappings.",
        flags: [
          "source",
          "base-dir",
          "course-map",
          "profile-dir",
          "browser-port",
          "headed",
          "vpn-mode",
        ],
        positional: { min: 0, max: 0, description: "No positional arguments." },
      },
      add: {
        description: "Add a manual course mapping.",
        flags: [
          "code",
          "folder",
          "moodle-id",
          "webclass-code",
          "alias",
          "base-dir",
          "course-map",
        ],
        required_flags: ["code", "folder"],
        positional: { min: 0, max: 0, description: "No positional arguments." },
      },
    },
  }),
  login: cliOnlySpec({
    command: "login",
    category: "auth",
    description:
      "Open a headed browser for manual WebClass/Moodle login and keep the dedicated session browser.",
    read_only: false,
    side_effects: "Opens a browser session and may retain a VPN session for manual login.",
    flag_schemas: {
      source: LMS_ANY_SOURCE_SCHEMA,
      "vpn-mode": VPN_MODE_SCHEMA,
    },
  }),
  "browser-stop": cliOnlySpec({
    command: "browser-stop",
    category: "browser",
    description: "Stop the dedicated Chromium browser daemon.",
    read_only: false,
    side_effects: "Stops the dedicated browser daemon process.",
  }),
  "auth-set": cliOnlySpec({
    command: "auth-set",
    category: "auth",
    description: "Store LMS credentials from stdin in a supported credential backend.",
    read_only: false,
    side_effects: "Stores LMS credentials in the configured credential backend.",
    required_flags: ["source", "username"],
    flag_schemas: {
      source: LMS_CREDENTIAL_SOURCE_SCHEMA,
      username: USERNAME_SCHEMA,
      backend: CREDENTIAL_BACKEND_WRITE_SCHEMA,
    },
    stdin_note:
      "The password is read from piped stdin, never from a CLI flag or interactive TTY prompt.",
  }),
  "auth-clear": cliOnlySpec({
    command: "auth-clear",
    category: "auth",
    description: "Delete stored LMS credentials from a supported credential backend.",
    read_only: false,
    side_effects: "Deletes stored LMS credentials from the configured credential backend.",
    required_flags: ["source"],
    flag_schemas: {
      source: LMS_CLEAR_SOURCE_SCHEMA,
      backend: CREDENTIAL_BACKEND_WRITE_SCHEMA,
    },
  }),
});

export const CLI_ONLY_COMMANDS = Object.freeze(
  new Set(Object.keys(CLI_ONLY_COMMAND_SPECS))
);

const RAW_CLI_COMMAND_FLAGS = {
  schema: [],
  help: [],
  init: ["faculty-code", "base-dir", "backend", "vpn-mode", "yes", "create-base-dir"],
  doctor: ["profile-dir", "browser-port", "vpn-mode", "backend", "course-map", "manifest", "timetable"],
  config: [],
  courses: [
    "profile-dir", "browser-port", "source", "base-dir", "course-map", "headed",
    "vpn-mode", "code", "folder", "moodle-id", "webclass-code", "alias",
  ],
  login: ["profile-dir", "browser-port", "source", "vpn-mode"],
  "browser-stop": ["profile-dir", "browser-port"],
  "auth-status": ["backend", "args-file"],
  "auth-set": ["source", "username", "backend"],
  "auth-clear": ["source", "backend"],
  "list-courses": [
    "profile-dir", "browser-port", "headed", "vpn-mode", "course-sites", "source", "args-file",
  ],
  "list-items": [
    "profile-dir", "browser-port", "headed", "vpn-mode", "course-sites", "course-map",
    "manifest", "source", "course", "unfetched-only", "kinds", "query", "args-file",
  ],
  "resolve-items": [
    "profile-dir", "browser-port", "headed", "vpn-mode", "course-sites", "course-map",
    "manifest", "source", "course", "items", "item-ids", "all", "concurrency", "args-file",
  ],
  "fetch-items": [
    "profile-dir", "browser-port", "headed", "vpn-mode", "course-sites", "course-map",
    "manifest", "input", "items", "item-ids", "dry-run", "dest-root", "actor",
    "include-bundles", "force", "concurrency", "args-file",
  ],
  "get-course-updates": [
    "profile-dir", "browser-port", "headed", "vpn-mode", "course-sites", "course-map",
    "manifest", "source", "course", "no-commit", "unfetched-only", "kinds", "args-file",
  ],
  "get-due-items": [
    "profile-dir", "browser-port", "headed", "vpn-mode", "course-sites", "course-map",
    "manifest", "source", "course", "from", "to", "days", "year", "term", "no-body",
    "include-body", "args-file",
  ],
  "sweep-due-text": [
    "profile-dir", "browser-port", "headed", "vpn-mode", "course-sites", "course-map",
    "manifest", "source", "course", "from", "to", "days", "year", "term", "args-file",
  ],
  "diff-tasks": [
    "profile-dir", "browser-port", "headed", "vpn-mode", "course-sites", "course-map",
    "manifest", "source", "course", "from", "to", "days", "year", "term", "input",
    "args-file",
  ],
  "get-timetable": [
    "profile-dir", "browser-port", "headed", "date", "course-map", "timetable",
    "faculty-code", "cache-dir", "args-file",
  ],
  "get-syllabus-info": [
    "profile-dir", "browser-port", "headed", "course", "year", "term", "faculty-code",
    "syllabus-id", "course-map", "cache-dir", "vpn-mode", "args-file",
  ],
  "search-syllabus": ["query", "faculty", "year", "term", "cache-dir", "args-file"],
  "search-opac": [
    "query", "title", "author", "publisher", "isbn", "issn", "subject", "call-number",
    "ncid", "library", "material-type", "year-from", "year-to", "sort", "page", "per-page",
    "cache-dir", "args-file",
  ],
  "get-opac-item": [
    "bibid", "record-type", "include-loan-status", "no-loan-status", "cache-dir", "args-file",
  ],
  "list-faculty-news": [
    "faculty", "year", "audience", "source", "max-items", "refresh", "cache-dir", "args-file",
  ],
  "get-faculty-news-item": [
    "faculty", "source", "item-id", "item_id", "year", "refresh", "cache-dir", "args-file",
  ],
  "search-materials": [
    "query", "source", "course", "limit", "ext", "extensions", "since", "check-exists",
    "manifest", "course-map", "args-file",
  ],
  "ledger-check": [
    "source", "course", "verify-hash", "missing-only", "manifest", "course-map", "args-file",
  ],
  "brief": [
    "profile-dir", "browser-port", "headed", "vpn-mode", "course-sites", "course-map",
    "manifest", "timetable", "faculty-code", "cache-dir", "date", "days", "include", "exclude",
    "unread-only", "include-body", "no-body", "source", "faculty", "news-max-items",
    "hoppii-limit", "refresh", "args-file",
  ],
  "list-hoppii-items": [
    "profile-dir", "browser-port", "headed", "source", "folder", "range", "scope",
    "message-folder", "message-range", "bulletin-scope", "max-pages", "refresh",
    "cache-dir", "year", "unread-only", "query", "limit", "since", "args-file",
  ],
  "get-hoppii-item": [
    "profile-dir", "browser-port", "headed", "source", "folder", "range", "scope",
    "message-folder", "message-range", "bulletin-scope", "max-pages", "refresh",
    "cache-dir", "item-id", "item_id", "args-file",
  ],
};

export const CLI_COMMAND_FLAGS = Object.freeze(
  Object.fromEntries(
    Object.entries(RAW_CLI_COMMAND_FLAGS).map(([command, flags]) => [
      command,
      Object.freeze([...flags]),
    ])
  )
);

const CLI_ONLY_BOOLEAN_FLAGS = new Set([
  "pretty",
  "help",
  "yes",
  "create-base-dir",
  "headed",
  "refresh",
]);

const TOOL_BY_NAME = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

export function resolveMcpCommand(command) {
  if (typeof command !== "string" || !command) return null;
  if (Object.hasOwn(CLI_TO_MCP_TOOL_MAP, command)) {
    return {
      tool: CLI_TO_MCP_TOOL_MAP[command],
      command,
      canonicalCommand: command,
      alias: "kebab-case",
    };
  }
  if (Object.hasOwn(MCP_CLI_TOOL_MAP, command)) {
    return {
      tool: command,
      command,
      canonicalCommand: MCP_CLI_TOOL_MAP[command],
      alias: "snake_case",
    };
  }
  return null;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse JSON text for --args-file and validate it as a plain object whose keys
 * are all declared properties of the target MCP tool schema.
 */
export function parseArgsFileText(rawText, toolName, { source = "--args-file" } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawText));
  } catch {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Failed to parse JSON input from ${source}.`
    );
  }
  if (!isPlainObject(parsed)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Arguments file must contain a JSON object."
    );
  }
  validateMcpToolArgs(toolName, parsed);
  return parsed;
}

/**
 * Read and validate --args-file <path|-> (stdin when path is "-").
 */
export function readArgsFile(argsFilePath, toolName, { readFileSync = fs.readFileSync } = {}) {
  if (typeof argsFilePath !== "string" || !argsFilePath.trim()) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Flag "--args-file" requires a non-empty string value.'
    );
  }
  let raw;
  try {
    raw = readFileSync(argsFilePath === "-" ? 0 : argsFilePath, "utf8");
  } catch {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Could not read --args-file input."
    );
  }
  return parseArgsFileText(raw, toolName, { source: "--args-file" });
}

export function readStringFlag(flags, flagName) {
  if (flags[flagName] === undefined) return undefined;
  if (typeof flags[flagName] !== "string" || !flags[flagName].trim()) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Flag "--${flagName}" requires a non-empty string value.`
    );
  }
  return flags[flagName];
}

export function parseBooleanFlag(value, flagName) {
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

function invalidIntegerError(flagName, { min, max } = {}) {
  const range =
    min !== undefined && max !== undefined
      ? ` between ${min} and ${max}`
      : min !== undefined
        ? ` greater than or equal to ${min}`
        : max !== undefined
          ? ` less than or equal to ${max}`
          : "";
  return new UniversityFetchError(
    "INVALID_ARGUMENT",
    `Flag "--${flagName}" must be an integer${range}.`
  );
}

/**
 * Strict integer parsing: rejects floats, NaN, empty strings, bare boolean
 * flags, non-integer numbers, and out-of-range values.
 */
export function parseIntegerFlag(value, flagName, options = {}) {
  if (value === undefined) return undefined;
  let parsed;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw invalidIntegerError(flagName, options);
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) throw invalidIntegerError(flagName, options);
    parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) throw invalidIntegerError(flagName, options);
  } else {
    throw invalidIntegerError(flagName, options);
  }
  const { min, max } = options;
  if ((min !== undefined && parsed < min) || (max !== undefined && parsed > max)) {
    throw invalidIntegerError(flagName, options);
  }
  return parsed;
}

export function parseConcurrencyFlag(value, flagName = "concurrency") {
  if (value === undefined) return 4;
  let parsed;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) parsed = null;
    else parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : null;
    if (parsed !== null && !Number.isSafeInteger(parsed)) parsed = null;
  } else {
    parsed = null;
  }
  if (parsed === null || parsed < 1 || parsed > 6) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Parameter "concurrency" must be an integer between 1 and 6.`
    );
  }
  return parsed;
}

const CLI_FLAG_ALIASES = Object.freeze({
  resolved_items: Object.freeze(["input"]),
  notion_tasks: Object.freeze(["input"]),
  item_ids: Object.freeze(["items", "item-ids"]),
  message_folder: Object.freeze(["message-folder", "folder"]),
  message_range: Object.freeze(["message-range", "range"]),
  bulletin_scope: Object.freeze(["bulletin-scope", "scope"]),
  item_id: Object.freeze(["item-id", "item_id"]),
  include_body: Object.freeze(["include-body", "no-body"]),
  include_loan_status: Object.freeze(["include-loan-status", "no-loan-status"]),
  extensions: Object.freeze(["ext", "extensions"]),
});

export function mcpPropertyFlagNames(property) {
  if (Object.hasOwn(CLI_FLAG_ALIASES, property)) {
    return [...CLI_FLAG_ALIASES[property]];
  }
  return [String(property).replaceAll("_", "-")];
}

function cliFlagsForCommand(command) {
  const seen = new Set();
  const flags = [];
  for (const flag of [...(CLI_COMMAND_FLAGS[command] ?? []), "pretty", "help"]) {
    if (!seen.has(flag)) {
      seen.add(flag);
      flags.push(flag);
    }
  }
  return flags;
}

function cliOnlyFlagSchema(flag, spec) {
  const explicit = spec.flag_schemas?.[flag];
  if (explicit) {
    return {
      ...explicit,
      ...(Array.isArray(explicit.enum) ? { enum: [...explicit.enum] } : {}),
    };
  }
  return CLI_ONLY_BOOLEAN_FLAGS.has(flag)
    ? { type: "boolean" }
    : { type: "string" };
}

function buildCliSubcommandSchema(name, subSpec, spec) {
  const allowedFlags = [...(subSpec.flags ?? [])];
  const requiredFlags = [...(subSpec.required_flags ?? [])];
  const positionalMeta = subSpec.positional;
  const minItems = positionalMeta?.min ?? 0;
  const maxItems = positionalMeta?.max ?? 0;
  const positional = {
    type: "array",
    items: { type: "string" },
    minItems,
    maxItems,
    ...(positionalMeta?.item_names
      ? { item_names: [...positionalMeta.item_names] }
      : {}),
    description: positionalMeta?.description ?? "No positional arguments.",
  };
  const flagProperties = {};
  for (const flag of allowedFlags) {
    flagProperties[flag] = cliOnlyFlagSchema(flag, spec);
  }
  const required = [];
  if (minItems > 0) required.push("positional");
  if (requiredFlags.length > 0) required.push("flags");
  return {
    type: "object",
    description: subSpec.description ?? `Subcommand: ${name}.`,
    allowed_flags: allowedFlags,
    required_flags: requiredFlags,
    properties: {
      positional,
      flags: {
        type: "object",
        description:
          "Accepted command-specific flags keyed by bare flag name (global --pretty/--help also apply).",
        properties: flagProperties,
        ...(requiredFlags.length > 0 ? { required: requiredFlags } : {}),
        additionalProperties: false,
      },
    },
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function buildCliOnlyInputSchema(spec, cliFlags) {
  const flagProperties = {};
  for (const flag of cliFlags) {
    flagProperties[flag] = cliOnlyFlagSchema(flag, spec);
  }
  const properties = {};
  if (spec.subcommands.length > 0) {
    properties.subcommand = {
      type: "string",
      enum: [...spec.subcommands],
      description: `Subcommand: ${spec.subcommands.join(", ")}.`,
    };
  }
  if (spec.positional) {
    properties.positional = {
      type: "array",
      items: { type: "string" },
      minItems: spec.positional.min,
      maxItems: spec.positional.max,
      ...(spec.positional.item_names
        ? { item_names: [...spec.positional.item_names] }
        : {}),
      description: spec.positional.description,
    };
  }
  const requiredFlags = [...(spec.required_flags ?? [])];
  properties.flags = {
    type: "object",
    description: "Accepted CLI flags keyed by bare flag name (pass each as --<name>).",
    properties: flagProperties,
    ...(requiredFlags.length > 0 ? { required: requiredFlags } : {}),
    additionalProperties: false,
  };
  const required = [];
  if (spec.subcommands.length > 0) required.push("subcommand");
  if (requiredFlags.length > 0) required.push("flags");
  const subcommandSchemas = spec.subcommand_schemas
    ? Object.fromEntries(
        Object.entries(spec.subcommand_schemas).map(([name, subSpec]) => [
          name,
          buildCliSubcommandSchema(name, subSpec, spec),
        ])
      )
    : undefined;
  return {
    type: "object",
    description: spec.stdin_note
      ? `${spec.description} ${spec.stdin_note}`
      : spec.description,
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
    ...(spec.stdin_note ? { stdin: spec.stdin_note } : {}),
    ...(subcommandSchemas ? { subcommand_schemas: subcommandSchemas } : {}),
  };
}

function cliOnlySummary(command) {
  const spec = CLI_ONLY_COMMAND_SPECS[command];
  return {
    command: spec.command,
    aliases: [...spec.aliases],
    mcp_tool: null,
    category: spec.category,
    description: spec.description,
    read_only: spec.read_only,
    side_effects: spec.side_effects,
    supports_args_file: false,
    subcommands: [...spec.subcommands],
  };
}

function mcpSummary(command) {
  const toolName = CLI_TO_MCP_TOOL_MAP[command];
  const tool = TOOL_BY_NAME.get(toolName);
  const readOnly = Boolean(tool.annotations?.readOnlyHint);
  return {
    command,
    aliases: [toolName],
    mcp_tool: toolName,
    category: MCP_COMMAND_CATEGORIES[toolName] ?? "general",
    description: tool.description,
    read_only: readOnly,
    side_effects: readOnly
      ? null
      : MCP_COMMAND_SIDE_EFFECTS[toolName] ?? "May write local state or change remote read state.",
    supports_args_file: true,
    subcommands: [],
  };
}

const CLI_DEFAULTS_BY_TOOL = Object.freeze({
  fetch_items: Object.freeze({
    actor: "cli",
    env: "UNIVERSITY_FETCH_ACTOR",
  }),
});

function mcpDetail(command) {
  const summary = mcpSummary(command);
  const tool = TOOL_BY_NAME.get(summary.mcp_tool);
  const propertyToFlags = {};
  for (const property of Object.keys(tool.inputSchema?.properties ?? {})) {
    propertyToFlags[property] = mcpPropertyFlagNames(property);
  }
  const cliDefaults = CLI_DEFAULTS_BY_TOOL[summary.mcp_tool];
  return {
    command: summary.command,
    aliases: summary.aliases,
    mcp_tool: summary.mcp_tool,
    category: summary.category,
    description: summary.description,
    read_only: summary.read_only,
    side_effects: summary.side_effects,
    supports_args_file: true,
    args_file_schema: tool.inputSchema,
    ...(cliDefaults ? { cli_defaults: { ...cliDefaults } } : {}),
    cli_flags: cliFlagsForCommand(command),
    property_to_flags: propertyToFlags,
    input_schema: tool.inputSchema,
    subcommands: summary.subcommands,
  };
}

function cliOnlyDetail(command) {
  const spec = CLI_ONLY_COMMAND_SPECS[command];
  const summary = cliOnlySummary(command);
  const cliFlags = cliFlagsForCommand(command);
  const inputSchema = buildCliOnlyInputSchema(spec, cliFlags);
  return {
    command: summary.command,
    aliases: summary.aliases,
    mcp_tool: null,
    category: summary.category,
    description: summary.description,
    read_only: summary.read_only,
    side_effects: summary.side_effects,
    supports_args_file: false,
    args_file_schema: null,
    cli_flags: cliFlags,
    property_to_flags: {},
    input_schema: inputSchema,
    ...(inputSchema.subcommand_schemas
      ? { subcommand_schemas: inputSchema.subcommand_schemas }
      : {}),
    subcommands: summary.subcommands,
  };
}

/**
 * Summary metadata for every CLI command: all 21 MCP-equivalent commands plus
 * every CLI-only command, sorted by canonical command name.
 */
export function listCliSchemaCommands() {
  const commands = [
    ...[...CLI_ONLY_COMMANDS].map(cliOnlySummary),
    ...Object.values(MCP_CLI_TOOL_MAP).map(mcpSummary),
  ];
  commands.sort((a, b) => a.command.localeCompare(b.command));
  return commands;
}

/**
 * Full argument schema for a canonical command name or snake_case MCP alias.
 */
export function describeCliSchemaCommand(commandName) {
  if (typeof commandName === "string" && Object.hasOwn(CLI_ONLY_COMMAND_SPECS, commandName)) {
    return cliOnlyDetail(commandName);
  }
  const resolved = resolveMcpCommand(commandName);
  if (resolved) return mcpDetail(resolved.canonicalCommand);
  throw new UniversityFetchError("UNKNOWN_COMMAND", `Unknown command: ${commandName}`);
}

function flagValueForProperty(flags, property) {
  const names = mcpPropertyFlagNames(property);
  const present = names.filter(
    (name) => Object.hasOwn(flags, name) && flags[name] !== undefined
  );
  if (present.length === 0) return { present: false, value: undefined };
  if (property === "include_body" || property === "include_loan_status") {
    return { present: true, presentNames: present };
  }
  const values = present.map((name) => readStringFlag(flags, name));
  if (values.some((value) => value !== values[0])) {
    const errorProperty = property === "item_ids" ? "item_ids" : property;
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Conflicting values for aliases of "${errorProperty}" (${present.map((n) => `--${n}`).join(", ")}).`
    );
  }
  return { present: true, value: values[0], presentNames: present };
}

/**
 * Map explicit CLI flags (schema property names, kebab-case aliases, and
 * legacy short aliases) into an MCP-shaped argument object. Only flags that
 * correspond to declared properties of the tool schema are returned so
 * context flags (--manifest, --profile-dir, etc.) stay CLI-only.
 */
export function extractToolArgsFromFlags(toolName, flags = {}) {
  const tool = TOOL_BY_NAME.get(toolName);
  if (!tool) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Unknown MCP tool "${toolName}".`, {
      tool: toolName,
    });
  }
  if (!isPlainObject(flags)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "CLI flags must be an object.");
  }
  const out = {};
  for (const [property, schema] of Object.entries(tool.inputSchema?.properties ?? {})) {
    // resolved_items / notion_tasks are supplied through --input (mapped to
    // the `input` alias) or --args-file, not as scalar flags. Reading the
    // --input file and detecting --input/--args-file conflicts stays in bin.
    if (property === "resolved_items" || property === "notion_tasks") continue;
    if (property === "include_body") {
      const hasInclude = Object.hasOwn(flags, "include-body") && flags["include-body"] !== undefined;
      const hasNo = Object.hasOwn(flags, "no-body") && flags["no-body"] !== undefined;
      if (hasInclude && hasNo) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Flags --include-body and --no-body cannot be combined."
        );
      }
      if (hasInclude) out.include_body = parseBooleanFlag(flags["include-body"], "include-body");
      else if (hasNo) out.include_body = !parseBooleanFlag(flags["no-body"], "no-body");
      continue;
    }
    if (property === "include_loan_status") {
      const hasInclude =
        Object.hasOwn(flags, "include-loan-status") && flags["include-loan-status"] !== undefined;
      const hasNo =
        Object.hasOwn(flags, "no-loan-status") && flags["no-loan-status"] !== undefined;
      if (hasInclude && hasNo) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          "Flags --include-loan-status and --no-loan-status cannot be combined."
        );
      }
      if (hasInclude) {
        out.include_loan_status = parseBooleanFlag(flags["include-loan-status"], "include-loan-status");
      } else if (hasNo) {
        out.include_loan_status = !parseBooleanFlag(flags["no-loan-status"], "no-loan-status");
      }
      continue;
    }
    if (property === "extensions") {
      const found = flagValueForProperty(flags, property);
      if (!found.present) continue;
      const tokens = found.value.split(",").map((token) => token.trim());
      if (tokens.some((token) => token.length === 0)) {
        const flagLabel = found.presentNames?.[0] ?? "ext";
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `Flag "--${flagLabel}" must be a comma-separated list of non-empty extensions.`
        );
      }
      out.extensions = tokens;
      continue;
    }
    const strictItemIdsCsv = property === "item_ids" && toolName === "fetch_items";
    const strictBriefSectionsCsv =
      toolName === "brief" && (property === "include" || property === "exclude");
    if (property === "kinds" || strictItemIdsCsv || strictBriefSectionsCsv) {
      if (strictItemIdsCsv) {
        const aliases = mcpPropertyFlagNames(property);
        const presentAliases = aliases.filter(
          (name) => Object.hasOwn(flags, name) && flags[name] !== undefined
        );
        if (presentAliases.length > 1) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            "Flags --items and --item-ids cannot be combined."
          );
        }
      }
      const found = flagValueForProperty(flags, property);
      if (!found.present) continue;
      const tokens = found.value.split(",").map((token) => token.trim());
      if (tokens.some((token) => token.length === 0)) {
        const flagLabel = found.presentNames?.[0] ?? property.replaceAll("_", "-");
        const label =
          property === "kinds"
            ? "kinds"
            : strictBriefSectionsCsv
              ? "brief sections"
              : "item IDs";
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          `Flag "--${flagLabel}" must be a comma-separated list of non-empty ${label}.`
        );
      }
      out[property] = tokens;
      continue;
    }
    const type = schema?.type;
    const flagName = mcpPropertyFlagNames(property)[0];
    if (type === "boolean") {
      const presentName = presentFlagName(flags, property);
      if (!presentName) continue;
      out[property] = parseBooleanFlag(flags[presentName], presentName);
      continue;
    }
    const found = flagValueForProperty(flags, property);
    if (!found.present) continue;
    if (type === "integer") {
      if (property === "concurrency") {
        out[property] = parseConcurrencyFlag(found.value, "concurrency");
      } else {
        const parsed = parseIntegerFlag(found.value, flagName, {
          min: schema?.minimum,
          max: schema?.maximum,
        });
        if (Array.isArray(schema?.enum) && !schema.enum.includes(parsed)) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            `Flag "--${flagName}" must be one of: ${schema.enum.join(", ")}.`
          );
        }
        out[property] = parsed;
      }
      continue;
    }
    if (type === "array") {
      const raw = found.value;
      out[property] = raw
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      continue;
    }
    out[property] = found.value;
  }
  return out;
}

function presentFlagName(flags, property) {
  const names = mcpPropertyFlagNames(property);
  return names.find((name) => Object.hasOwn(flags, name) && flags[name] !== undefined) ?? null;
}

/**
 * Dispatch a CLI command through the same shared core functions used by the
 * MCP server. Accepts either pre-shaped `args` (e.g. from --args-file) and/or
 * raw CLI `flags`, with explicit flags overriding args-file fields.
 *
 * `handlers` allows in-process parity tests to inject mock core functions.
 */
export async function dispatchMcpParityCommand({
  command,
  args = {},
  flags,
  overrides = {},
  manifestPath,
  destRoot,
  profileDir,
  port,
  headed = false,
  defaultActor = process.env.UNIVERSITY_FETCH_ACTOR || "cli",
  handlers = {},
  skipShapeValidation = false,
} = {}) {
  const resolved = resolveMcpCommand(command);
  if (!resolved) {
    throw new UniversityFetchError("UNKNOWN_COMMAND", `Unknown command: ${command}`);
  }
  const { tool } = resolved;
  validateMcpToolArgs(tool, args);

  let merged = { ...args };
  if (flags !== undefined) {
    const flagArgs = extractToolArgsFromFlags(tool, flags);
    merged = { ...merged, ...flagArgs };
  }
  validateMcpToolArgs(tool, merged);

  const contextOverrides = { ...(isPlainObject(overrides) ? overrides : {}) };
  if (manifestPath !== undefined) contextOverrides.manifestPath = manifestPath;
  if (destRoot !== undefined) contextOverrides.destRoot = destRoot;
  if (profileDir !== undefined) contextOverrides.profileDir = profileDir;
  if (port !== undefined) contextOverrides.port = port;
  if (headed !== undefined) contextOverrides.headed = headed;

  return executeValidatedMcpTool(tool, merged, {
    handlers,
    contextOverrides,
    defaultActor,
    enforceHeadedFalse: false,
    skipShapeValidation,
  });
}

/**
 * Compute CLI exit code with get_syllabus_info partial/failure parity and
 * list_hoppii_items coverage parity preserved.
 */
export function computeMcpCliExitCode(commandOrTool, result) {
  const resolved = resolveMcpCommand(commandOrTool);
  const tool = resolved ? resolved.tool : commandOrTool;
  if (tool === "get_syllabus_info") {
    if (isAllFailedResult(tool, result)) return 1;
    if (result?.ok === false || result?.partial) return 2;
    return 0;
  }
  if (tool === "brief") {
    if (result?.ok === false) return 1;
    if (result?.partial === true) return 2;
    return 0;
  }
  let exitCode = result?.ok === false ? 1 : result?.partial ? 2 : 0;
  if (tool === "list_hoppii_items" && Array.isArray(result?.coverage)) {
    const hasFailed = result.coverage.some((row) => row.status === "failed");
    const hasPartial = result.coverage.some((row) => row.status === "partial");
    const hasUsable = result.coverage.some((row) => ["ok", "partial"].includes(row.status));
    if (hasFailed) {
      exitCode = hasUsable ? 2 : 1;
    } else if (hasPartial) {
      exitCode = 2;
    }
  }
  return exitCode;
}
