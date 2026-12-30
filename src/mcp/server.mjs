import { publicResult, redactText } from "../core/redact.mjs";
import { sanitizeHoppiiValue } from "../sources/hoppii.mjs";
import readline from "node:readline";
import { NEWS_FACULTIES } from "../layers/faculty-news-faculties.mjs";
import { NEWS_AUDIENCES, NEWS_LIST_SOURCES, NEWS_DETAIL_SOURCES, NEWS_ID } from "../layers/faculty-news.mjs";
import { SYLLABUS_FACULTIES } from "../layers/syllabus-faculties.mjs";
import {
  MAX_PAGE as OPAC_MAX_PAGE,
  OPAC_IDENTIFIER_PATTERNS,
  OPAC_LIBRARIES,
  OPAC_MATERIAL_TYPES,
  OPAC_PER_PAGE_OPTIONS,
  OPAC_RECORD_TYPES,
  OPAC_SORT_OPTIONS,
} from "../layers/opac.mjs";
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
  RESOLVED_TYPES,
} from "../index.mjs";

export const MCP_SERVER_INFO = Object.freeze({
  name: "university-fetch",
  version: "0.1.0",
});

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const dateInput = { type: "string", format: "date" };
const dueProperties = {
  source: { enum: ["all", "webclass", "moodle", "site"], default: "all" },
  course: { type: "string", minLength: 1, description: "Course code, name, or URL." },
  from: dateInput,
  to: dateInput,
  year: { type: "integer", minimum: 2000, maximum: 2099, description: "Academic year. Unverified courses appear in coverage without being scanned." },
  term: { enum: ["spring", "fall"], description: "Academic term. Unverified courses appear in coverage without being scanned." },
  days: { type: "integer", minimum: 0, maximum: 366, description: "Today through N days ahead in JST, inclusive. Do not combine with from/to." },
};
const readOnlyTool = (name, description, properties, required = [], openWorldHint = true) => ({
  name, description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint },
});
const syllabusPeriod = {
  year: { type: "integer", minimum: 2000, maximum: 2099, description: "Academic year starting in April (JST)." },
  term: { enum: ["spring", "fall"], description: "Semester, including full-year courses." },
};
const newsProperties = {
  faculty: { type: "string", enum: NEWS_FACULTIES },
  year: { type: "integer", minimum: 2000, maximum: 2099, description: "CIS academic year only. Defaults to the current archive when listing." },
  refresh: { type: "boolean", default: false, description: "Bypass cached pages." },
};
const crossReadTools = [
  readOnlyTool("get_due_items",
    "Aggregate official deadlines across LMS and configured public sites, including WebClass availability ends for linked assignments, tests and surveys. Other dates may be verification candidates.",
    { ...dueProperties, include_body: { type: "boolean", default: true } }),
  readOnlyTool("sweep_due_text",
    "Return verification candidates from the deadline body sweep with source excerpts, excluding availability windows and including unresolved relative dates.",
    dueProperties),
  readOnlyTool("get_timetable",
    "Return classes for a JST date with dynamic WebClass timetable slots (with config supplement/fallback), syllabus classrooms, official calendar and configured changes.",
    { date: { ...dateInput, description: "Defaults to today in Asia/Tokyo." } }),
  readOnlyTool("get_syllabus_info",
    "Read official syllabus details by code (including non-enrolled courses), mapped key or exact enrolled name. Omit course or use all for WebClass enrollments. Defaults to the current JST academic year and semester. Read the full syllabus_text for exam rules and exceptions. Partial success retains data with ok=false. Check per-course errors.",
    {
      course: { type: "string", minLength: 1 },
      ...syllabusPeriod,
      faculty_code: { type: "string", pattern: "^[A-Za-z0-9_-]{1,32}$", description: "Use the faculty_code and syllabus_id from search_syllabus together." },
      syllabus_id: { type: "integer", minimum: 1, description: "Use with the exact course code, year and semester from search_syllabus." },
    }),
  readOnlyTool("search_syllabus",
    "Search official class titles by substring, including non-enrolled courses. Defaults to all faculties, current academic year, both semesters. Use each candidate's detail_args with get_syllabus_info.",
    {
      query: { type: "string", minLength: 1, maxLength: 100 },
      faculty: { type: "string", enum: SYLLABUS_FACULTIES, description: "Exact faculty or program name from the official search form. Use candidate.faculty, not faculty_code." },
      ...syllabusPeriod,
    }, ["query"]),
  readOnlyTool("search_opac",
    "Search Hosei University Library OPAC (public catalog, read-only, no login required). Provide 1 to 3 text fields (combined with AND) and optional library, material_type, year, sort, and pagination parameters. Use each item's detail_args with get_opac_item for full bibliographic details, per-library holdings, and live loan status.",
    {
      query: { type: "string", minLength: 1, maxLength: 200, description: "Keyword across all bibliographic fields." },
      title: { type: "string", minLength: 1, maxLength: 200, description: "Title substring." },
      author: { type: "string", minLength: 1, maxLength: 200, description: "Author name substring." },
      publisher: { type: "string", minLength: 1, maxLength: 200, description: "Publisher name substring." },
      isbn: { type: "string", minLength: 4, maxLength: 25, pattern: OPAC_IDENTIFIER_PATTERNS.isbn.source, description: "ISBN-10 or ISBN-13 (978/979) with a valid check digit, or a 4–9 / 11–12 digit prefix. ASCII digits, optional separating hyphens, X allowed as ISBN-10 check digit." },
      issn: { type: "string", minLength: 8, maxLength: 9, pattern: OPAC_IDENTIFIER_PATTERNS.issn.source, description: "ISSN with a valid check digit (7 ASCII digits followed by a digit or X, optional hyphen after digit 4, e.g. 0447-8053)." },
      subject: { type: "string", minLength: 1, maxLength: 200, description: "Subject heading substring." },
      call_number: { type: "string", minLength: 1, maxLength: 100, description: "Call number prefix or exact call number." },
      ncid: { type: "string", minLength: 4, maxLength: 32, pattern: OPAC_IDENTIFIER_PATTERNS.ncid.source, description: "NACSIS-ID (e.g. BD2092666X)." },
      library: { type: "string", enum: OPAC_LIBRARIES, description: "Exact library/campus filter from the official OPAC search form." },
      material_type: { type: "string", enum: Object.keys(OPAC_MATERIAL_TYPES), description: "Material category filter (book, japanese_book, foreign_book, serial, japanese_serial, foreign_serial, ebook, ejournal)." },
      year_from: { type: "integer", minimum: 1000, maximum: 2099, description: "Publication year lower bound (inclusive)." },
      year_to: { type: "integer", minimum: 1000, maximum: 2099, description: "Publication year upper bound (inclusive)." },
      sort: { type: "string", enum: Object.keys(OPAC_SORT_OPTIONS), default: "relevance", description: "Result sort order." },
      page: { type: "integer", minimum: 1, maximum: OPAC_MAX_PAGE, default: 1, description: "1-based result page number." },
      per_page: { type: "integer", enum: OPAC_PER_PAGE_OPTIONS, default: 20, description: "Results per page (20, 50, or 100)." },
    }),
  readOnlyTool("get_opac_item",
    "Read full bibliographic details, per-library holdings (30-minute cache, refreshed after 5 minutes for physical loan status), and live loan/reservation status (5-minute cache) for a single Hosei University Library OPAC record (read-only, no login required; never places reservations or renewals).",
    {
      bibid: { type: "string", pattern: "^[A-Za-z0-9]{1,32}$", description: "OPAC bibliographic ID from search_opac (e.g. 1400567270, EB01734890, 2100003906)." },
      record_type: { type: "string", enum: OPAC_RECORD_TYPES, description: "Record type from search_opac detail_args (book or serial). Omit to resolve automatically." },
      include_loan_status: { type: "boolean", default: true, description: "Fetch live per-copy loan/reservation status for physical holdings (5-minute cache)." },
    }, ["bibid"]),
  readOnlyTool("list_faculty_news",
    "List public faculty announcements, newest first. For CIS omit source. For other faculties omit year. Use detail_args with get_faculty_news_item. External links are metadata only.",
    {
      ...newsProperties,
      audience: { type: "string", enum: NEWS_AUDIENCES, default: "all", description: "students selects CIS internal announcements or CMS student tags, important, and zaigakusei lists. Because zaigakusei is added when info is included, audience=students can return more total items than audience=all." },
      source: { type: "string", enum: NEWS_LIST_SOURCES, description: "CMS only. Defaults to both (info and important). With audience=students, info or both also fetches zaigakusei, which may increase total count above audience=all." },
      max_items: { type: "integer", minimum: 1, maximum: 500, default: 20 },
    }, ["faculty"]),
  readOnlyTool("get_faculty_news_item",
    "Pass the exact detail_args from list_faculty_news for a public article or direct attachment. Returns text, links and attachment metadata without downloading files.",
    {
      ...newsProperties,
      source: { type: "string", enum: NEWS_DETAIL_SOURCES },
      item_id: { type: "string", pattern: NEWS_ID.source },
    }, ["faculty", "source", "item_id"]),
  readOnlyTool("diff_tasks",
    "Compare live LMS activities and configured site items with a current, complete task snapshot supplied by the caller. Returns discrepancies for review. Does not contact Notion.",
    {
      ...dueProperties,
      notion_tasks: {
        type: "array", maxItems: 5000,
        items: {
          type: "object", additionalProperties: false,
          required: ["url", "title", "category", "status"],
          properties: {
            url: { type: "string", format: "uri", description: "HTTPS Notion task page URL ending in a 32-digit hexadecimal page ID or UUID." },
            title: { type: "string", minLength: 1 },
            category: { enum: ["大学課題", "試験・小テスト"] },
            status: { enum: ["未着手", "進行中", "完了", "提出済み", "差し戻し", "取り下げ"] },
            course_code: { type: ["string", "null"] },
            course_name: { type: ["string", "null"] },
            lms_url: { type: ["string", "null"], description: "Task-specific LMS activity or configured site material URL, where recorded." },
            formal_due_at: { type: ["string", "null"], description: "Official due date or timestamp with timezone. Omit planning deadlines." },
          },
        },
      },
    }, ["notion_tasks"]),
  readOnlyTool("search_materials",
    "Search titles and filenames across previously fetched materials in the local manifest. Returns one result per matching file with its absolute local file path. No LMS or network access.",
    {
      query: { type: "string", minLength: 1, description: "Partial title or filename. Ignores width, whitespace, and case." },
      source: dueProperties.source,
      course: { type: "string", minLength: 1, description: "Exact course code or name after normalization." },
    }, ["query"], false),
  {
    name: "get_course_updates",
    description: "List course items and return change candidates against the previous successful listing. Updates the local baseline on success. Does not resolve or download materials.",
    inputSchema: {
      type: "object",
      properties: {
        source: dueProperties.source,
        course: { type: "string", minLength: 1, description: "Exact course code or name after normalization. Omit to scan all courses." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  readOnlyTool("list_hoppii_items",
    "Enumerate Hoppii portal messages and/or Web bulletin board notices without opening details or changing unread state. Bulletin items include body previews. Use each item's detail_args with get_hoppii_item.",
    {
      source: {
        type: "string",
        enum: ["all", "messages", "bulletin"],
        default: "all",
        description: "Target Hoppii source: messages, bulletin, or all.",
      },
      message_folder: {
        type: "string",
        enum: ["inbox", "sent", "trash_inbox", "trash_sent", "draft"],
        default: "inbox",
        description: "Hoppii message folder when source includes messages.",
      },
      message_range: {
        type: "string",
        enum: ["3months", "6months", "all"],
        default: "all",
        description: "Hoppii message date range filter when source includes messages.",
      },
      bulletin_scope: {
        type: "string",
        enum: ["active", "history", "saved"],
        default: "active",
        description: "Web bulletin scope: active (all current notices), history (paginated archive by academic year), or saved.",
      },
      year: {
        type: "integer",
        minimum: 2000,
        maximum: 2099,
        description: "Academic year for bulletin_scope=history or saved. Defaults to current JST academic year.",
      },
      max_pages: {
        type: "integer",
        minimum: 1,
        maximum: 20,
        description: "Maximum pages to fetch for paginated listings (messages or bulletin history/saved).",
      },
      refresh: {
        type: "boolean",
        default: false,
        description: "Bypass the local 5-minute 0600 cache and fetch fresh data from Hoppii.",
      },
    }),
  {
    name: "get_hoppii_item",
    description:
      "Retrieve full body, links, and attachment metadata for a single Hoppii message or Web bulletin notice by item_id. Opening an unread item marks it as read on the Hoppii server; the response honestly reports read_state_changed and read_state_source. Never replies, moves, deletes, saves, or registers schedules.",
    inputSchema: {
      type: "object",
      properties: {
        item_id: {
          type: "string",
          pattern: "^hoppii:(msg|bulletin):[0-9]{1,20}$",
          description: "Stable Hoppii item_id from list_hoppii_items (e.g. hoppii:msg:12345678 or hoppii:bulletin:12345).",
        },
        source: {
          type: "string",
          enum: ["messages", "bulletin"],
          description: "Optional source check matching item_id.",
        },
        message_folder: {
          type: "string",
          enum: ["inbox", "sent", "trash_inbox", "trash_sent", "draft"],
          default: "inbox",
          description: "Message folder for hoppii:msg:* lookups.",
        },
        message_range: {
          type: "string",
          enum: ["3months", "6months", "all"],
          default: "all",
          description: "Message date range hint for hoppii:msg:* lookups.",
        },
        bulletin_scope: {
          type: "string",
          enum: ["active", "history", "saved"],
          default: "active",
          description: "Bulletin scope hint for hoppii:bulletin:* lookups.",
        },
        max_pages: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum pages to scan when looking up a message outside cached lists.",
        },
        refresh: {
          type: "boolean",
          default: false,
          description: "Bypass the local 24-hour 0600 detail cache.",
        },
      },
      required: ["item_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];
const crossReadHandlers = {
  get_due_items: ["getDueItems", getDueItems],
  sweep_due_text: ["sweepDueText", sweepDueText],
  get_timetable: ["getTimetable", getTimetable],
  get_syllabus_info: ["getSyllabusInfo", getSyllabusInfo],
  search_syllabus: ["searchSyllabus", searchSyllabus],
  search_opac: ["searchOpac", searchOpac],
  get_opac_item: ["getOpacItem", getOpacItem],
  list_faculty_news: ["listFacultyNews", listFacultyNews],
  get_faculty_news_item: ["getFacultyNewsItem", getFacultyNewsItem],
  diff_tasks: ["diffTasks", diffTasks],
  search_materials: ["searchMaterials", searchMaterials],
  get_course_updates: ["getCourseUpdates", getCourseUpdates],
  list_hoppii_items: ["listHoppiiItems", listHoppiiItems],
  get_hoppii_item: ["getHoppiiItem", getHoppiiItem],
};

export const MCP_TOOLS = Object.freeze([
  {
    name: "auth_status",
    description:
      "Check credential backend and configuration status for WebClass and CIS Moodle (read-only; never returns passwords or opens login windows).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "list_courses",
    description:
      "Enumerate enrolled LMS courses or configured public course sites (read-only, headless). Returns SESSION_REQUIRED if authentication is needed.",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          enum: ["webclass", "moodle", "site", "all"],
          default: "all",
          description: "Target source: webclass, moodle, site, or all (both LMS sources).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "list_items",
    description:
      "Enumerate all items in a single WebClass, CIS Moodle, or public site course with stable item_ids and already_fetched status (read-only, headless).",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          enum: ["webclass", "moodle", "site"],
          description: "Target source: webclass, moodle, or site.",
        },
        course: {
          type: "string",
          minLength: 1,
          description: "Course code (e.g. C0101), course name, or course URL.",
        },
      },
      required: ["source", "course"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "resolve_items",
    description:
      "Resolve selected item_ids in a course into concrete downloadable artifact manifests (strictly read-only with safety_audit). Never starts quizzes or submits assignments.",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          enum: ["webclass", "moodle", "site"],
          description: "Target source: webclass, moodle, or site.",
        },
        course: {
          type: "string",
          minLength: 1,
          description: "Course code (e.g. C0101), course name, or course URL.",
        },
        item_ids: {
          type: "array",
          items: { type: "string", minLength: 1 },
          description: "List of item_ids to resolve. Required unless all is true.",
        },
        all: {
          type: "boolean",
          default: false,
          description: "Resolve all items in the course.",
        },
        concurrency: {
          type: "integer",
          minimum: 1,
          maximum: 6,
          default: 4,
          description: "Bounded parallel resolution concurrency for Moodle (1-6).",
        },
      },
      required: ["source", "course"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "fetch_items",
    description:
      "Download verified artifacts from resolve_items output into course-mapped folders and record them idempotently in manifest.json. Unmapped courses fail with UNMAPPED_COURSE; already-fetched items return skipped_duplicate.",
    inputSchema: {
      type: "object",
      properties: {
        resolved_items: {
          oneOf: [
            {
              type: "array",
              items: {
                type: "object",
                required: ["item_id"],
                properties: {
                  item_id: { type: "string", pattern: "^(wc|md|site):[^:]+:[a-f0-9]{12}$" },
                  resolved_type: { enum: RESOLVED_TYPES },
                },
              },
              minItems: 1,
            },
            {
              type: "object",
              required: ["resolved"],
              properties: {
                ok: { type: "boolean" },
                partial: { type: "boolean" },
                resolved: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["item_id"],
                    properties: {
                      item_id: { type: "string", pattern: "^(wc|md|site):[^:]+:[a-f0-9]{12}$" },
                      resolved_type: { enum: RESOLVED_TYPES },
                    },
                  },
                },
                warnings: {
                  type: "array",
                  items: { type: "object" },
                },
              },
              additionalProperties: true,
            },
          ],
          description: "Pass item_id references or resolve_items output. Artifacts are resolved again by the server.",
        },
        actor: {
          type: "string",
          default: "mcp",
          description: "Actor name recorded in manifest.json (e.g. muse, codex, mcp).",
        },
        include_bundles: {
          type: "boolean",
          default: false,
          description: "Also download optional folder ZIP bundles alongside individual files.",
        },
        force: {
          type: "boolean",
          default: false,
          description: "Re-fetch even if item_id is already recorded in manifest.json.",
        },
        concurrency: {
          type: "integer",
          minimum: 1,
          maximum: 6,
          default: 4,
          description: "Bounded parallel download concurrency (1-6).",
        },
      },
      required: ["resolved_items"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  ...crossReadTools,
]);

const ALLOWED_TOOL_NAMES = new Set(MCP_TOOLS.map((t) => t.name));

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(args, allowedKeys, toolName) {
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      if (toolName === "list_faculty_news" || toolName === "get_faculty_news_item") {
        throw new UniversityFetchError("INVALID_ARGUMENT", "Unknown faculty news parameter.");
      }
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Unknown parameter "${key}" for tool "${toolName}".`,
        { tool: toolName, parameter: key }
      );
    }
  }
}

function parseConcurrency(value) {
  if (value === undefined) return 4;
  if (!Number.isInteger(value) || value < 1 || value > 6) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Parameter \"concurrency\" must be an integer between 1 and 6."
    );
  }
  return value;
}

function stripPendingPath(value) {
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

function formatErrorPayload(err) {
  if (err instanceof UniversityFetchError) {
    return stripPendingPath(err.toJSON());
  }
  return {
    code: err?.code || "INTERNAL_ERROR",
    message: err?.message || String(err),
  };
}

function makeToolResult(payload, { isError = payload.ok === false } = {}) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(publicResult(stripPendingPath(payload))),
      },
    ],
    isError,
  };
}

function makeJsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function makeJsonRpcError(id, code, message, data) {
  const error = { code, message: redactText(message) };
  if (data !== undefined) {
    error.data = data;
  }
  return { jsonrpc: "2.0", id, error };
}

/**
 * Create a pure MCP JSON-RPC request handler for university-fetch.
 * Only exposes non-interactive read/fetch tools; never exposes login or mutating LMS actions.
 */
export function createMcpHandler({
  handlers = {},
  defaultActor = process.env.UNIVERSITY_FETCH_ACTOR || "mcp",
} = {}) {
  const impl = {
    getAuthStatus: handlers.getAuthStatus || getAuthStatus,
    listCourses: handlers.listCourses || listCourses,
    listItems: handlers.listItems || listItems,
    resolveItems: handlers.resolveItems || resolveItems,
    fetchItems: handlers.fetchItems || fetchItems,
  };

  async function callTool(name, rawArgs) {
    const hoppii = name === "list_hoppii_items" || name === "get_hoppii_item";
    if (!ALLOWED_TOOL_NAMES.has(name)) {
      throw Object.assign(new Error(`Unknown or disallowed tool: ${name}`), {
        jsonRpcCode: -32602,
      });
    }

    const args = rawArgs === undefined ? {} : rawArgs;
    if (!isPlainObject(args)) {
      return makeToolResult(
        {
          ok: false,
          error: {
            code: "INVALID_ARGUMENT",
            message: "Tool arguments must be a JSON object.",
          },
        },
        { isError: true }
      );
    }

    try {
      if (Object.hasOwn(crossReadHandlers, name)) {
        const tool = crossReadTools.find(tool => tool.name === name);
        assertAllowedKeys(args, new Set(Object.keys(tool.inputSchema.properties)), name);
        const [handlerName, implementation] = crossReadHandlers[name];
        const payload = await (handlers[handlerName] ?? implementation)(args);
        const allFailed = name === "get_syllabus_info"
          ? payload.courses?.length > 0 && payload.courses.every(course => course.error)
          : payload.ok === false;
        return makeToolResult(hoppii ? sanitizeHoppiiValue(payload) : payload, { isError: allFailed });
      }
      if (name === "auth_status") {
        assertAllowedKeys(args, new Set(), name);
        const status = await impl.getAuthStatus();
        const sanitizedStatus = publicResult(status);
        const backend = publicResult(
          status?.webclass?.backend ?? status?.moodle?.backend ?? resolveCredentialBackend()
        );
        // `publicResult` intentionally redacts keys named `auth`; sanitize the status
        // object itself first so the structured auth-status payload is preserved safely.
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                backend,
                auth: sanitizedStatus,
                keychain: sanitizedStatus,
              }),
            },
          ],
          isError: false,
        };
      }

      if (name === "list_courses") {
        assertAllowedKeys(args, new Set(["source"]), name);
        const source = args.source ?? "all";
        const result = await impl.listCourses({
          source,
          headed: false,
        });
        return makeToolResult(result);
      }

      if (name === "list_items") {
        assertAllowedKeys(args, new Set(["source", "course"]), name);
        const result = await impl.listItems({
          source: args.source,
          course: args.course,
          headed: false,
        });
        return makeToolResult(result);
      }

      if (name === "resolve_items") {
        assertAllowedKeys(
          args,
          new Set(["source", "course", "item_ids", "all", "concurrency"]),
          name
        );
        if (args.item_ids !== undefined && !Array.isArray(args.item_ids)) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            'Parameter "item_ids" must be an array of strings.'
          );
        }
        if (args.all !== undefined && typeof args.all !== "boolean") {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            'Parameter "all" must be a boolean.'
          );
        }
        const concurrency = parseConcurrency(args.concurrency);
        const result = await impl.resolveItems({
          source: args.source,
          course: args.course,
          itemIds: args.item_ids ?? [],
          all: Boolean(args.all),
          concurrency,
          headed: false,
        });
        return makeToolResult(result);
      }

      if (name === "fetch_items") {
        assertAllowedKeys(
          args,
          new Set(["resolved_items", "actor", "include_bundles", "force", "concurrency"]),
          name
        );
        const ri = args.resolved_items;
        const isArrayInput = Array.isArray(ri) && ri.length > 0;
        const isEnvelopeInput = isPlainObject(ri) && Array.isArray(ri.resolved) && (ri.ok === false || ri.resolved.length > 0);
        if (!isArrayInput && !isEnvelopeInput) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            'Parameter "resolved_items" must be a non-empty array of resolved item objects or a resolve_items output object.'
          );
        }
        if (args.actor !== undefined && (typeof args.actor !== "string" || !args.actor.trim())) {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            'Parameter "actor" must be a non-empty string.'
          );
        }
        if (args.include_bundles !== undefined && typeof args.include_bundles !== "boolean") {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            'Parameter "include_bundles" must be a boolean.'
          );
        }
        if (args.force !== undefined && typeof args.force !== "boolean") {
          throw new UniversityFetchError(
            "INVALID_ARGUMENT",
            'Parameter "force" must be a boolean.'
          );
        }
        const concurrency = parseConcurrency(args.concurrency);
        const result = await impl.fetchItems({
          resolvedItems: args.resolved_items,
          actor: args.actor ? args.actor.trim() : defaultActor,
          includeBundles: Boolean(args.include_bundles),
          force: Boolean(args.force),
          concurrency,
          headed: false,
        });
        return makeToolResult(result);
      }

      throw Object.assign(new Error(`Unknown tool: ${name}`), { jsonRpcCode: -32602 });
    } catch (err) {
      if (err?.jsonRpcCode) {
        throw err;
      }
      const formattedError = hoppii ? sanitizeHoppiiValue(formatErrorPayload(err)) : formatErrorPayload(err);
      return makeToolResult(
        {
          ok: false,
          error: formattedError,
          warnings: Array.isArray(formattedError?.warnings) ? formattedError.warnings : [],
        },
        { isError: true }
      );
    }
  }

  /**
   * Handle a single parsed JSON-RPC 2.0 message.
   * Returns a JSON-RPC response object, or null for notifications.
   */
  async function handleMessage(message) {
    if (!isPlainObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return makeJsonRpcError(
        isPlainObject(message) && "id" in message ? message.id : null,
        -32600,
        "Invalid Request"
      );
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, "id") && message.id !== undefined;
    const { id, method, params } = message;

    // Notifications (no id) must not receive a response
    if (!hasId) {
      return null;
    }

    if (method === "initialize") {
      const requestedVersion =
        isPlainObject(params) && typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0];

      return makeJsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: {
            listChanged: false,
          },
        },
        serverInfo: MCP_SERVER_INFO,
        instructions:
          "Read-only LMS access for course enumeration, resolution, verified file fetching, deadline and timetable summaries, task comparison, and Hoppii portal messages/bulletin retrieval. Course updates advance a local listing baseline, and get_hoppii_item marks unread Hoppii items as read on the server while reporting read_state_changed. Interactive login and state-mutating LMS/portal operations (submissions, quiz attempts, attendance, forum posts, replies, moves, deletions, saves, schedule registrations) are intentionally excluded.",
      });
    }

    if (method === "ping") {
      return makeJsonRpcResult(id, {});
    }

    if (method === "tools/list") {
      return makeJsonRpcResult(id, {
        tools: MCP_TOOLS,
      });
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
        return makeJsonRpcError(id, -32602, "Invalid params: tools/call requires a tool name.");
      }
      try {
        const result = await callTool(params.name, params.arguments);
        return makeJsonRpcResult(id, result);
      } catch (err) {
        return makeJsonRpcError(
          id,
          err?.jsonRpcCode || -32603,
          err?.message || "Internal error"
        );
      }
    }

    return makeJsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  return {
    handleMessage,
    tools: MCP_TOOLS,
  };
}

/**
 * Run the MCP server over newline-delimited JSON-RPC stdio.
 * Writes ONLY JSON-RPC frames to output (stdout); logs errors to errorOutput (stderr).
 */
export function startStdioMcpServer({
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  handlers = {},
  defaultActor = process.env.UNIVERSITY_FETCH_ACTOR || "mcp",
} = {}) {
  const { handleMessage } = createMcpHandler({ handlers, defaultActor });

  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
    terminal: false,
  });

  // Serialize writes and handle requests sequentially so shared browser/ledger state stays ordered
  let queue = Promise.resolve();

  function writeJson(obj) {
    output.write(JSON.stringify(obj) + "\n");
  }

  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    queue = queue
      .then(async () => {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          writeJson(makeJsonRpcError(null, -32700, "Parse error"));
          return;
        }

        const response = await handleMessage(parsed);
        if (response !== null) {
          writeJson(response);
        }
      })
      .catch((err) => {
        errorOutput.write(`[university-fetch-mcp] Unhandled error: ${redactText(String(err?.stack || err))}\n`);
      });
  });

  return {
    close() {
      rl.close();
    },
    whenIdle() {
      return queue;
    },
  };
}
