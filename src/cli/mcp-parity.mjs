/**
 * Single source of truth for 1:1 CLI <-> MCP tool parity.
 *
 * Imports MCP_TOOLS from the MCP server and the shared core functions from
 * ../index.mjs so the CLI never duplicates business logic.
 */
import fs from "node:fs";
import { MCP_TOOLS } from "../mcp/server.mjs";
import { publicResult } from "../core/redact.mjs";
import { sanitizeHoppiiValue } from "../sources/hoppii.mjs";
import {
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
  listFacultyNews,
  getFacultyNewsItem,
  searchOpac,
  getOpacItem,
  diffTasks,
  searchMaterials,
  getCourseUpdates,
  listHoppiiItems,
  getHoppiiItem,
  UniversityFetchError,
} from "../index.mjs";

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

const TOOL_HANDLER_NAMES = Object.freeze({
  auth_status: "getAuthStatus",
  list_courses: "listCourses",
  list_items: "listItems",
  resolve_items: "resolveItems",
  fetch_items: "fetchItems",
  get_due_items: "getDueItems",
  sweep_due_text: "sweepDueText",
  get_timetable: "getTimetable",
  get_syllabus_info: "getSyllabusInfo",
  search_syllabus: "searchSyllabus",
  search_opac: "searchOpac",
  get_opac_item: "getOpacItem",
  list_faculty_news: "listFacultyNews",
  get_faculty_news_item: "getFacultyNewsItem",
  diff_tasks: "diffTasks",
  search_materials: "searchMaterials",
  get_course_updates: "getCourseUpdates",
  list_hoppii_items: "listHoppiiItems",
  get_hoppii_item: "getHoppiiItem",
});

const DEFAULT_HANDLERS = Object.freeze({
  getAuthStatus,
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
  listHoppiiItems,
  getHoppiiItem,
});

const HOPPII_TOOLS = new Set(["list_hoppii_items", "get_hoppii_item"]);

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

function isFacultyNewsTool(toolName) {
  return toolName === "list_faculty_news" || toolName === "get_faculty_news_item";
}

/**
 * Validate that every key in `args` is a declared property of the MCP tool's
 * inputSchema. Mirrors the server's allowlist error messages.
 */
export function validateMcpToolArgs(toolName, args) {
  const tool = TOOL_BY_NAME.get(toolName);
  if (!tool) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Unknown MCP tool "${toolName}".`, {
      tool: toolName,
    });
  }
  if (!isPlainObject(args)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Tool arguments must be a JSON object.");
  }
  const allowed = new Set(Object.keys(tool.inputSchema?.properties ?? {}));
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      if (isFacultyNewsTool(toolName)) {
        throw new UniversityFetchError("INVALID_ARGUMENT", "Unknown faculty news parameter.");
      }
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Unknown parameter "${key}" for tool "${toolName}".`,
        { tool: toolName, parameter: key }
      );
    }
  }
  return args;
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

/**
 * Validate already-parsed tool arguments with the same strict integer
 * semantics as the MCP server. Unlike parseConcurrencyFlag, this rejects
 * string values supplied through --args-file JSON (e.g. "4").
 */
function validateMcpConcurrency(value) {
  if (value === undefined) return 4;
  if (!Number.isInteger(value) || value < 1 || value > 6) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Parameter "concurrency" must be an integer between 1 and 6.'
    );
  }
  return value;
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

export function stripPendingPath(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripPendingPath);
  const out = {};
  let hasPendingPath = false;
  let pendingPathVal = null;
  for (const [key, field] of Object.entries(value)) {
    if (key === "pending_path") {
      hasPendingPath = true;
      pendingPathVal = field;
      continue;
    }
    out[key] = stripPendingPath(field);
  }
  if (hasPendingPath && !Object.hasOwn(out, "pending_exists")) {
    out.pending_exists = Boolean(pendingPathVal);
  }
  return out;
}

export function formatCliErrorPayload(err) {
  if (
    err instanceof UniversityFetchError ||
    (err && typeof err.toJSON === "function" && typeof err.code === "string")
  ) {
    try {
      return stripPendingPath(err.toJSON());
    } catch {
      // Fall through to the generic error shape.
    }
  }
  return {
    code: err?.code || "INTERNAL_ERROR",
    message: err?.message || String(err),
  };
}

function resolveHandler(toolName, handlers = {}) {
  const handlerName = TOOL_HANDLER_NAMES[toolName];
  if (handlers && Object.hasOwn(handlers, handlerName) && handlers[handlerName] !== undefined) {
    return handlers[handlerName];
  }
  if (handlers && Object.hasOwn(handlers, toolName) && handlers[toolName] !== undefined) {
    return handlers[toolName];
  }
  return DEFAULT_HANDLERS[handlerName];
}

function resolveBackendResolver(handlers = {}) {
  if (
    handlers &&
    typeof handlers.resolveCredentialBackend === "function"
  ) {
    return handlers.resolveCredentialBackend;
  }
  return resolveCredentialBackend;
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
  if (!isPlainObject(args)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Tool arguments must be a JSON object.");
  }
  validateMcpToolArgs(tool, args);

  let merged = { ...args };
  if (flags !== undefined) {
    const flagArgs = extractToolArgsFromFlags(tool, flags);
    merged = { ...merged, ...flagArgs };
  }
  validateMcpToolArgs(tool, merged);

  const contextOverrides = isPlainObject(overrides) ? overrides : {};
  const impl = resolveHandler(tool, handlers);
  if (typeof impl !== "function") {
    throw new UniversityFetchError("INTERNAL_ERROR", `No handler available for "${tool}".`);
  }
  const cacheDirArgs =
    contextOverrides.cacheDir !== undefined ? { cacheDir: contextOverrides.cacheDir } : {};

  let result;
  switch (tool) {
    case "auth_status": {
      const status = await impl({ ...contextOverrides });
      const sanitizedStatus = publicResult(status);
      const resolveBackend = resolveBackendResolver(handlers);
      const backend = publicResult(
        status?.webclass?.backend ??
          status?.moodle?.backend ??
          resolveBackend(contextOverrides)
      );
      result = {
        ok: true,
        backend,
        auth: sanitizedStatus,
        keychain: sanitizedStatus,
      };
      break;
    }
    case "list_courses": {
      result = await impl({
        ...contextOverrides,
        source: merged.source ?? "all",
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "list_items": {
      result = await impl({
        ...contextOverrides,
        source: merged.source,
        course: merged.course,
        manifestPath,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "resolve_items": {
      if (merged.item_ids !== undefined && !Array.isArray(merged.item_ids)) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          'Parameter "item_ids" must be an array of strings.'
        );
      }
      if (merged.all !== undefined && typeof merged.all !== "boolean") {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          'Parameter "all" must be a boolean.'
        );
      }
      const concurrency = validateMcpConcurrency(merged.concurrency);
      result = await impl({
        ...contextOverrides,
        source: merged.source,
        course: merged.course,
        itemIds: merged.item_ids ?? [],
        all: Boolean(merged.all),
        concurrency,
        manifestPath,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "fetch_items": {
      const resolvedItems = merged.resolved_items;
      if (!skipShapeValidation) {
        const isArrayInput = Array.isArray(resolvedItems) && resolvedItems.length > 0;
        const isEnvelopeInput =
          isPlainObject(resolvedItems) &&
          Array.isArray(resolvedItems.resolved) &&
          (resolvedItems.ok === false || resolvedItems.resolved.length > 0);
        if (!isArrayInput && !isEnvelopeInput) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            'Parameter "resolved_items" must be a non-empty array of resolved item objects or a resolve_items output object.'
          );
        }
      }
      if (
        merged.actor !== undefined &&
        (typeof merged.actor !== "string" || !merged.actor.trim())
      ) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          'Parameter "actor" must be a non-empty string.'
        );
      }
      if (merged.include_bundles !== undefined && typeof merged.include_bundles !== "boolean") {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          'Parameter "include_bundles" must be a boolean.'
        );
      }
      if (merged.force !== undefined && typeof merged.force !== "boolean") {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          'Parameter "force" must be a boolean.'
        );
      }
      const concurrency = validateMcpConcurrency(merged.concurrency);
      result = await impl({
        ...contextOverrides,
        resolvedItems,
        manifestPath,
        destRoot,
        actor: merged.actor ? merged.actor.trim() : defaultActor,
        includeBundles: Boolean(merged.include_bundles),
        force: Boolean(merged.force),
        concurrency,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "get_due_items": {
      if (merged.include_body !== undefined && typeof merged.include_body !== "boolean") {
        throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid include_body flag.");
      }
      result = await impl({
        ...contextOverrides,
        source: merged.source,
        course: merged.course,
        from: merged.from,
        to: merged.to,
        year: merged.year,
        term: merged.term,
        days: merged.days,
        include_body: merged.include_body === undefined ? true : merged.include_body,
        manifestPath,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "sweep_due_text": {
      result = await impl({
        ...contextOverrides,
        source: merged.source,
        course: merged.course,
        from: merged.from,
        to: merged.to,
        year: merged.year,
        term: merged.term,
        days: merged.days,
        manifestPath,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "get_timetable": {
      result = await impl({
        ...contextOverrides,
        date: merged.date,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "get_syllabus_info": {
      result = await impl({
        ...contextOverrides,
        ...merged,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "search_syllabus": {
      result = await impl({ ...merged, ...cacheDirArgs });
      break;
    }
    case "search_opac": {
      result = await impl({ ...merged, ...cacheDirArgs });
      break;
    }
    case "get_opac_item": {
      result = await impl({ ...merged, ...cacheDirArgs });
      break;
    }
    case "list_faculty_news": {
      result = await impl({ ...merged, ...cacheDirArgs });
      break;
    }
    case "get_faculty_news_item": {
      result = await impl({ ...merged, ...cacheDirArgs });
      break;
    }
    case "diff_tasks": {
      result = await impl({
        ...contextOverrides,
        ...merged,
        manifestPath,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "search_materials": {
      result = await impl(
        { ...merged },
        { manifestPath, courseMapPath: contextOverrides.courseMapPath }
      );
      break;
    }
    case "get_course_updates": {
      result = await impl({
        ...contextOverrides,
        source: merged.source,
        course: merged.course,
        manifestPath,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "list_hoppii_items": {
      result = await impl({
        ...contextOverrides,
        source: merged.source === undefined ? "all" : merged.source,
        message_folder: merged.message_folder,
        message_range: merged.message_range,
        bulletin_scope: merged.bulletin_scope,
        year: merged.year,
        max_pages: merged.max_pages,
        refresh: merged.refresh === undefined ? false : merged.refresh,
        profileDir,
        port,
        headed,
      });
      break;
    }
    case "get_hoppii_item": {
      result = await impl({
        ...contextOverrides,
        item_id: merged.item_id,
        source: merged.source,
        message_folder: merged.message_folder,
        message_range: merged.message_range,
        bulletin_scope: merged.bulletin_scope,
        max_pages: merged.max_pages,
        refresh: merged.refresh === undefined ? false : merged.refresh,
        profileDir,
        port,
        headed,
      });
      break;
    }
    default:
      throw new UniversityFetchError("INTERNAL_ERROR", `Unhandled MCP tool "${tool}".`);
  }

  const safeResult = HOPPII_TOOLS.has(tool) ? sanitizeHoppiiValue(result) : result;
  return stripPendingPath(safeResult);
}

/**
 * Compute CLI exit code with get_syllabus_info partial/failure parity and
 * list_hoppii_items coverage parity preserved.
 */
export function computeMcpCliExitCode(commandOrTool, result) {
  const resolved = resolveMcpCommand(commandOrTool);
  const tool = resolved ? resolved.tool : commandOrTool;
  if (tool === "get_syllabus_info") {
    if (
      Array.isArray(result?.courses) &&
      result.courses.length > 0 &&
      result.courses.every((course) => course?.error)
    ) {
      return 1;
    }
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
