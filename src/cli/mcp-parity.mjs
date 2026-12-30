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
  item_ids: Object.freeze(["items", "item-ids"]),
  message_folder: Object.freeze(["message-folder", "folder"]),
  message_range: Object.freeze(["message-range", "range"]),
  bulletin_scope: Object.freeze(["bulletin-scope", "scope"]),
  item_id: Object.freeze(["item-id", "item_id"]),
  include_body: Object.freeze(["include-body", "no-body"]),
  include_loan_status: Object.freeze(["include-loan-status", "no-loan-status"]),
});

export function mcpPropertyFlagNames(property) {
  if (Object.hasOwn(CLI_FLAG_ALIASES, property)) {
    return [...CLI_FLAG_ALIASES[property]];
  }
  return [String(property).replaceAll("_", "-")];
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
  return { present: true, value: values[0] };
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
    // These two are supplied through --input / --args-file, not scalar flags.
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
