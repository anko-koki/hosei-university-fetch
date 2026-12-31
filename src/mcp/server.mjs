import { publicResult, redactText } from "../core/redact.mjs";
import { parseSinceMs } from "../core/dates.mjs";
import { normalizeSearchText } from "../core/text.mjs";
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
  ledgerCheck,
  getBrief,
  BRIEF_SECTIONS,
  listHoppiiItems,
  getHoppiiItem,
  UniversityFetchError,
  KIND_HINTS,
  RESOLVED_TYPES,
} from "../index.mjs";

const COURSE_UPDATE_KINDS = Object.freeze([
  "added",
  "renamed",
  "became_available",
  "became_unavailable",
  "removed",
]);
const ITEM_ID_REF_PATTERN = /^(wc|md|site):[^:/?#\s]+:[a-f0-9]{12}$/;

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
    "Search titles and filenames across previously fetched materials in the local manifest (metadata-only ledger search; no LMS, network, or file content access). Returns one result per matching file with its absolute local file path, plus total_count and truncated. Supports limit (1-500), case-insensitive extensions (JSON array; the CLI --ext/--extensions flags accept comma-separated values and normalize an optional leading dot), since (strict YYYY-MM-DD treated as Asia/Tokyo midnight, or strict ISO-8601 timestamp with timezone), and check_exists (stat each returned file to add exists and missing_count without failing on missing/unreadable paths).",
    {
      query: { type: "string", minLength: 1, description: "Partial title or filename. Ignores width, whitespace, and case." },
      source: dueProperties.source,
      course: { type: "string", minLength: 1, description: "Exact course code or name after normalization." },
      limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of results to return (1-500). total_count and truncated are always reported." },
      extensions: {
        type: "array",
        items: { type: "string", minLength: 1 },
        minItems: 1,
        description: "Only match files with these extensions (array of strings; trimmed, optional leading dot, case-insensitive; e.g. [\"pdf\", \"tex\"]). CLI --ext/--extensions accepts comma-separated values.",
      },
      since: { type: "string", minLength: 1, description: "Only include files fetched at or after this time: strict YYYY-MM-DD (start of day in Asia/Tokyo) or strict ISO-8601 timestamp with timezone (Z or ±HH:MM)." },
      check_exists: { type: "boolean", default: false, description: "When true, stat each returned local file and add exists per result plus missing_count. Missing, directory, broken-symlink, or unreadable paths report exists=false without failing the search." },
    }, ["query"], false),
  {
    name: "get_course_updates",
    description: "List course items and return change candidates against the previous successful listing. Updates the local baseline on success; no_commit: true compares against the existing snapshot without writing or updating snapshots. Does not resolve or download materials.",
    inputSchema: {
      type: "object",
      properties: {
        source: dueProperties.source,
        course: { type: "string", minLength: 1, description: "Exact course code or name after normalization. Omit to scan all courses." },
        no_commit: { type: "boolean", default: false, description: "Compare with the existing snapshot read-only without calling commit or creating/updating snapshot files." },
        unfetched_only: { type: "boolean", default: false, description: "Return only candidates whose already_fetched is false." },
        kinds: {
          type: "array",
          items: { type: "string", minLength: 1, enum: COURSE_UPDATE_KINDS },
          minItems: 1,
          description: "Only return candidates whose kind is in this list (added, renamed, became_available, became_unavailable, removed).",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  readOnlyTool("list_hoppii_items",
    "Enumerate Hoppii portal messages and/or Web bulletin board notices without opening details or changing unread state. Bulletin items include body previews. Supports optional unread_only, query, limit (1-500), and since filters without marking items read. Use each item's detail_args with get_hoppii_item.",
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
      unread_only: {
        type: "boolean",
        default: false,
        description: "Only return items with is_read === false (excludes read and unknown read state).",
      },
      query: {
        type: "string",
        minLength: 1,
        description: "Case/width-insensitive partial match over title, sender, sender_affiliation, category, or body_preview.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 500,
        description: "Limit returned items to the first N after filtering (1-500); total_count and truncated describe the pre-limit matches.",
      },
      since: {
        type: "string",
        minLength: 1,
        description: "Only return items dated at or after this strict YYYY-MM-DD (Asia/Tokyo midnight) or ISO-8601 timestamp with timezone (messages: sent_date, bulletin: start_at).",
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
      "Enumerate all items in a single WebClass, CIS Moodle, or public site course with stable item_ids and already_fetched status (read-only, headless). Supports optional unfetched_only, kinds, and query filters.",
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
        unfetched_only: {
          type: "boolean",
          default: false,
          description: "Return only items with already_fetched === false.",
        },
        kinds: {
          type: "array",
          items: { type: "string", minLength: 1, enum: KIND_HINTS },
          minItems: 1,
          description: "Return only items whose kind_hint is in this list.",
        },
        query: {
          type: "string",
          minLength: 1,
          description: "Case/width-insensitive partial match over item title or section.",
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
      "Download verified artifacts from resolve_items output or item_ids (live re-resolved) into course-mapped folders and record them idempotently in manifest.json. Provide exactly one of resolved_items or item_ids. dry_run: true does not download material files, create course folders or temporary staging directories, or update manifest.json/.pending (live LMS re-resolution uses the dedicated browser session just like resolve_items). Unmapped courses fail with UNMAPPED_COURSE; already-fetched items return skipped_duplicate.",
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
        item_ids: {
          type: "array",
          items: {
            type: "string",
            minLength: 1,
            pattern: "^(wc|md|site):[^:/?#\\s]+:[a-f0-9]{12}$",
          },
          minItems: 1,
          description: "Item IDs to fetch (live re-resolved by the server). Duplicates are removed keeping the first occurrence. Exclusive with resolved_items.",
        },
        dry_run: {
          type: "boolean",
          default: false,
          description: "Plan the fetch and report would_fetch results without downloading material files, creating course folders or temporary staging directories, replaying pending journals, or updating manifest.json/.pending (live LMS re-resolution uses the dedicated browser session just like resolve_items).",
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
      oneOf: [{ required: ["resolved_items"] }, { required: ["item_ids"] }],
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
  readOnlyTool("ledger_check",
    "Check the local fetch ledger manifest offline (no login, no network, read-only). Verifies recorded files by existence, size, and optional SHA-256 hash; returns summary, issues, refetch_item_ids, warnings, and next_steps. missing_only limits returned issues to missing files.",
    {
      source: dueProperties.source,
      course: { type: "string", minLength: 1, description: "Course code or name filter." },
      verify_hash: { type: "boolean", default: false, description: "Verify recorded SHA-256 hashes of existing files." },
      missing_only: { type: "boolean", default: false, description: "Only report missing files." },
    },
    [],
    false),
  readOnlyTool("brief",
    "Compose a read-only daily summary across timetable, deadlines, unread Hoppii items, and faculty news. Never marks Hoppii items read and never downloads materials.",
    {
      date: { ...dateInput, description: "Target date in Asia/Tokyo. Defaults to today." },
      days: { type: "integer", minimum: 0, maximum: 366, default: 7, description: "Deadline window from date (days ahead, inclusive)." },
      include: { type: "array", items: { type: "string", enum: BRIEF_SECTIONS }, minItems: 1, description: "Only include these brief sections." },
      exclude: { type: "array", items: { type: "string", enum: BRIEF_SECTIONS }, minItems: 1, description: "Exclude these brief sections." },
      unread_only: { type: "boolean", default: true, description: "Only include unread Hoppii items." },
      include_body: { type: "boolean", default: true, description: "Include deadline body sweep in the due section." },
      source: dueProperties.source,
      faculty: { type: "string", enum: NEWS_FACULTIES, description: "Explicit faculty news site (defaults to configured faculty)." },
      news_max_items: { type: "integer", minimum: 1, maximum: 100, default: 10, description: "Maximum faculty news items." },
      hoppii_limit: { type: "integer", minimum: 1, maximum: 100, default: 20, description: "Maximum total Hoppii items returned across selected sources (1-100, default 20)" },
      refresh: { type: "boolean", default: false, description: "Bypass cached pages for Hoppii and faculty news." },
    }),
]);

const ALLOWED_TOOL_NAMES = new Set(MCP_TOOLS.map((t) => t.name));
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
  ledger_check: "ledgerCheck",
  brief: "getBrief",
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
  ledgerCheck,
  getBrief,
});

const HOPPII_TOOLS = new Set(["list_hoppii_items", "get_hoppii_item", "brief"]);
const OPERATIONAL_CONTEXT_KEYS = new Set(["manifestPath", "destRoot", "profileDir", "port", "headed"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
  return args;
}

export function parseMcpConcurrency(value) {
  if (value === undefined) return 4;
  if (!Number.isInteger(value) || value < 1 || value > 6) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Parameter "concurrency" must be an integer between 1 and 6.'
    );
  }
  return value;
}

function validateBooleanArgument(value, name) {
  if (value !== undefined && typeof value !== "boolean") {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Parameter "${name}" must be a boolean.`);
  }
  return value;
}

function normalizeKindsArgument(kinds, allowed, name = "kinds") {
  if (kinds === undefined) return undefined;
  if (!Array.isArray(kinds) || kinds.length === 0) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `Parameter "${name}" must be a non-empty array of allowed kinds: ${allowed.join(", ")}.`
    );
  }
  const normalized = new Set();
  for (const raw of kinds) {
    if (typeof raw !== "string") {
      throw new UniversityFetchError("INVALID_ARGUMENT", `Parameter "${name}" must contain string values.`);
    }
    const value = raw.trim().toLowerCase();
    if (!allowed.includes(value)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        `Unknown kind "${raw}" in parameter "${name}". Allowed kinds: ${allowed.join(", ")}.`
      );
    }
    normalized.add(value);
  }
  return normalized;
}

function validateQueryArgument(query) {
  if (query === undefined) return;
  if (typeof query !== "string" || !normalizeSearchText(query)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "query" must be a non-blank string.');
  }
}

function validateListLimitArgument(limit) {
  if (limit === undefined) return;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new UniversityFetchError("INVALID_ARGUMENT", 'Parameter "limit" must be an integer between 1 and 500.');
  }
}

function normalizeItemIdsArgument(itemIds) {
  if (!Array.isArray(itemIds) || itemIds.length === 0) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      'Parameter "item_ids" must be a non-empty array of item IDs.'
    );
  }
  const seen = new Set();
  const normalized = [];
  for (const raw of itemIds) {
    if (typeof raw !== "string" || !ITEM_ID_REF_PATTERN.test(raw)) {
      throw new UniversityFetchError(
        "INVALID_ARGUMENT",
        'Parameter "item_ids" must contain item IDs matching "^(wc|md|site):[^:/?#\\s]+:[a-f0-9]{12}$".'
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      normalized.push(raw);
    }
  }
  return normalized;
}

export function formatToolErrorPayload(err) {
  if (err instanceof UniversityFetchError) {
    try {
      return stripPendingPath(err.toJSON());
    } catch {
      // Fall through to the generic error shape.
    }
  }
  const rawMessage =
    err?.message !== undefined && err?.message !== null ? String(err.message) : String(err);
  return {
    code: "INTERNAL_ERROR",
    message: redactText(rawMessage),
  };
}

export function isAllFailedResult(toolName, result) {
  if (toolName === "get_syllabus_info") {
    return (
      Array.isArray(result?.courses) &&
      result.courses.length > 0 &&
      result.courses.every((course) => course?.error)
    );
  }
  return result?.ok === false;
}

function resolveToolHandler(toolName, handlers = {}) {
  const handlerName = TOOL_HANDLER_NAMES[toolName];
  if (handlers && typeof handlers === "object") {
    if (typeof handlers[handlerName] === "function") return handlers[handlerName];
    if (typeof handlers[toolName] === "function") return handlers[toolName];
  }
  return DEFAULT_HANDLERS[handlerName];
}

function pickContextKeys(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function baseContextOverrides(contextOverrides) {
  const out = {};
  if (!isPlainObject(contextOverrides)) return out;
  for (const [key, value] of Object.entries(contextOverrides)) {
    if (!OPERATIONAL_CONTEXT_KEYS.has(key) && value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Single validated dispatch for all 21 MCP tools. Shared by the MCP server
 * and the CLI parity dispatcher so argument validation, defaults, handler
 * invocation, Hoppii sanitization, and returned-result normalization stay
 * identical.
 */
export async function executeValidatedMcpTool(
  toolName,
  rawArgs,
  {
    handlers = {},
    contextOverrides = {},
    defaultActor = process.env.UNIVERSITY_FETCH_ACTOR || "mcp",
    enforceHeadedFalse = false,
    skipShapeValidation = false,
  } = {}
) {
  const args = validateMcpToolArgs(toolName, rawArgs);
  const context = isPlainObject(contextOverrides) ? contextOverrides : {};
  const baseContext = baseContextOverrides(context);
  const pick = (keys) => pickContextKeys(context, keys);
  const coreBrowserTool =
    toolName === "list_courses" ||
    toolName === "list_items" ||
    toolName === "resolve_items" ||
    toolName === "fetch_items";
  const headed = enforceHeadedFalse
    ? coreBrowserTool || context.headed !== undefined
      ? false
      : undefined
    : context.headed;
  const headedContext = headed !== undefined ? { headed } : {};
  const impl = resolveToolHandler(toolName, handlers);
  if (typeof impl !== "function") {
    throw new UniversityFetchError("INTERNAL_ERROR", `No handler available for "${toolName}".`);
  }

  let result;
  switch (toolName) {
    case "auth_status": {
      const status = await impl({ ...baseContext });
      const sanitizedStatus = publicResult(status);
      const resolveBackend =
        typeof handlers?.resolveCredentialBackend === "function"
          ? handlers.resolveCredentialBackend
          : resolveCredentialBackend;
      const backend = publicResult(
        status?.webclass?.backend ?? status?.moodle?.backend ?? resolveBackend({ ...baseContext })
      );
      // `publicResult` intentionally redacts keys named `auth`; sanitize the status
      // object itself first so the structured auth-status payload is preserved safely.
      result = { ok: true, backend, auth: sanitizedStatus, keychain: sanitizedStatus };
      break;
    }
    case "list_courses": {
      result = await impl({
        ...baseContext,
        ...pick(["profileDir", "port"]),
        source: args.source === undefined ? "all" : args.source,
        ...headedContext,
      });
      break;
    }
    case "list_items": {
      validateBooleanArgument(args.unfetched_only, "unfetched_only");
      normalizeKindsArgument(args.kinds, KIND_HINTS);
      validateQueryArgument(args.query);
      const listOptions = {
        ...baseContext,
        ...pick(["manifestPath", "profileDir", "port"]),
        source: args.source,
        course: args.course,
      };
      if (args.unfetched_only !== undefined) listOptions.unfetched_only = args.unfetched_only;
      if (args.kinds !== undefined) listOptions.kinds = args.kinds;
      if (args.query !== undefined) listOptions.query = args.query;
      result = await impl({ ...listOptions, ...headedContext });
      break;
    }
    case "resolve_items": {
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
      const concurrency = parseMcpConcurrency(args.concurrency);
      result = await impl({
        ...baseContext,
        ...pick(["manifestPath", "profileDir", "port"]),
        source: args.source,
        course: args.course,
        itemIds: args.item_ids ?? [],
        all: Boolean(args.all),
        concurrency,
        ...headedContext,
      });
      break;
    }
    case "fetch_items": {
      const resolvedItems = args.resolved_items;
      const hasResolved = resolvedItems !== undefined;
      const hasItemIds = args.item_ids !== undefined;
      if (hasResolved && hasItemIds) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          'Specify exactly one of "resolved_items" or "item_ids", not both.'
        );
      }
      if (!hasResolved && !hasItemIds) {
        throw new UniversityFetchError(
          "INVALID_ARGUMENT",
          'Provide exactly one of "resolved_items" or "item_ids".'
        );
      }
      if (hasResolved && !skipShapeValidation) {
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
      const normalizedItemIds = hasItemIds ? normalizeItemIdsArgument(args.item_ids) : undefined;
      validateBooleanArgument(args.dry_run, "dry_run");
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
      const concurrency = parseMcpConcurrency(args.concurrency);
      const fetchOptions = {
        ...baseContext,
        ...pick(["manifestPath", "destRoot", "profileDir", "port"]),
        ...(hasResolved ? { resolvedItems } : {}),
        ...(hasItemIds ? { itemIds: normalizedItemIds } : {}),
        ...(args.dry_run !== undefined ? { dryRun: args.dry_run } : {}),
        actor: args.actor ? args.actor.trim() : defaultActor,
        includeBundles: Boolean(args.include_bundles),
        force: Boolean(args.force),
        concurrency,
        ...headedContext,
      };
      result = await impl(fetchOptions);
      break;
    }
    case "get_due_items": {
      if (args.include_body !== undefined && typeof args.include_body !== "boolean") {
        throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid include_body flag.");
      }
      result = await impl({
        ...baseContext,
        ...pick(["manifestPath", "profileDir", "port"]),
        ...args,
        include_body: args.include_body === undefined ? true : args.include_body,
        ...headedContext,
      });
      break;
    }
    case "sweep_due_text": {
      result = await impl({
        ...baseContext,
        ...pick(["manifestPath", "profileDir", "port"]),
        ...args,
        ...headedContext,
      });
      break;
    }
    case "get_timetable": {
      result = await impl({
        ...baseContext,
        ...pick(["profileDir", "port"]),
        ...args,
        ...headedContext,
      });
      break;
    }
    case "get_syllabus_info": {
      result = await impl({
        ...baseContext,
        ...pick(["profileDir", "port"]),
        ...args,
        ...headedContext,
      });
      break;
    }
    case "search_syllabus":
    case "search_opac":
    case "get_opac_item":
    case "list_faculty_news":
    case "get_faculty_news_item": {
      result = await impl({
        ...args,
        ...pickContextKeys(context, ["cacheDir", "env", "runtimeConfig"]),
      });
      break;
    }
    case "diff_tasks": {
      result = await impl({
        ...baseContext,
        ...pick(["manifestPath", "profileDir", "port"]),
        ...args,
        ...headedContext,
      });
      break;
    }
    case "search_materials": {
      if (context.manifestPath !== undefined || context.courseMapPath !== undefined) {
        result = await impl(
          { ...args },
          { manifestPath: context.manifestPath, courseMapPath: context.courseMapPath }
        );
      } else {
        result = await impl({ ...args });
      }
      break;
    }
    case "get_course_updates": {
      validateBooleanArgument(args.no_commit, "no_commit");
      validateBooleanArgument(args.unfetched_only, "unfetched_only");
      normalizeKindsArgument(args.kinds, COURSE_UPDATE_KINDS);
      const updateArgs = {};
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined) updateArgs[key] = value;
      }
      result = await impl({
        ...baseContext,
        ...pick(["manifestPath", "profileDir", "port"]),
        ...updateArgs,
        ...headedContext,
      });
      break;
    }
    case "ledger_check": {
      validateBooleanArgument(args.verify_hash, "verify_hash");
      validateBooleanArgument(args.missing_only, "missing_only");
      const ledgerArgs = {};
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined) ledgerArgs[key] = value;
      }
      result = await impl({
        ...pick(["manifestPath", "courseMapPath", "env", "runtimeConfig"]),
        ...ledgerArgs,
      });
      break;
    }
    case "brief": {
      const briefArgs = {};
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined) briefArgs[key] = value;
      }
      result = await impl({
        ...baseContext,
        ...pick(["manifestPath", "profileDir", "port"]),
        ...briefArgs,
        ...headedContext,
      });
      break;
    }
    case "list_hoppii_items": {
      validateBooleanArgument(args.unread_only, "unread_only");
      validateQueryArgument(args.query);
      validateListLimitArgument(args.limit);
      if (args.since !== undefined) parseSinceMs(args.since);
      const hoppiiArgs = {};
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined) hoppiiArgs[key] = value;
      }
      if (hoppiiArgs.source === undefined) hoppiiArgs.source = "all";
      if (hoppiiArgs.refresh === undefined) hoppiiArgs.refresh = false;
      result = await impl({
        ...baseContext,
        ...pick(["profileDir", "port"]),
        ...hoppiiArgs,
        ...headedContext,
      });
      break;
    }
    case "get_hoppii_item": {
      const hoppiiArgs = { ...args };
      if (hoppiiArgs.refresh === undefined) hoppiiArgs.refresh = false;
      result = await impl({
        ...baseContext,
        ...pick(["profileDir", "port"]),
        ...hoppiiArgs,
        ...headedContext,
      });
      break;
    }
    default:
      throw new UniversityFetchError("INTERNAL_ERROR", `Unhandled MCP tool "${toolName}".`);
  }

  const safeResult = HOPPII_TOOLS.has(toolName) ? sanitizeHoppiiValue(result) : result;
  return stripPendingPath(safeResult);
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
  async function callTool(name, rawArgs) {
    const hoppii = HOPPII_TOOLS.has(name);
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
      const payload = await executeValidatedMcpTool(name, args, {
        handlers,
        contextOverrides: {},
        defaultActor,
        enforceHeadedFalse: true,
      });
      if (name === "auth_status") {
        // `publicResult` intentionally redacts keys named `auth`; the status
        // object itself was sanitized above so this shape is preserved safely.
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          isError: false,
        };
      }
      return makeToolResult(payload, { isError: isAllFailedResult(name, payload) });
    } catch (err) {
      if (err?.jsonRpcCode) {
        throw err;
      }
      const formattedError = hoppii
        ? sanitizeHoppiiValue(formatToolErrorPayload(err))
        : formatToolErrorPayload(err);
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
