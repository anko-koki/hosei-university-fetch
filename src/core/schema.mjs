import { publicResult } from "./redact.mjs";
export const LMS_SOURCES = Object.freeze(["webclass", "moodle"]);
export const SOURCES = Object.freeze([...LMS_SOURCES, "site"]);

const incompleteListing = new Set([
  "WEBCLASS_ITEM_PARSE_ERROR", "WEBCLASS_ITEM_MISSING_TITLE", "WEBCLASS_NO_TIMELINE_ITEMS",
  "MOODLE_ITEM_PARSE_ERROR", "MOODLE_ACTIVITY_MISSING_MODNAME", "MOODLE_ACTIVITY_MISSING_TITLE",
  "MOODLE_COURSE_STATE_INCOMPLETE", "MOODLE_SECTION_INCOMPLETE",
  "MOODLE_SECTION_SUMMARY_NO_LINK", "MOODLE_SECTION_ACTIVITY_COUNT_MISMATCH", "MOODLE_NO_ACTIVITIES_FOUND",
]);

export function hasIncompleteListing(warnings) {
  return warnings.some(warning => incompleteListing.has(warning.code));
}

export const KIND_HINTS = Object.freeze([
  "file",
  "content",
  "quiz",
  "assignment",
  "forum",
  "url",
  "folder",
  "label",
  "unknown",
]);

export const RESOLVED_TYPES = Object.freeze([
  "single_file",
  "multi_file",
  "html_content",
  "external_url",
  "unavailable",
  "quiz_info",
  "assignment_info",
  "forum_info",
  "video",
  "zip",
]);

export const DEFAULT_URLS = Object.freeze({
  hoppiiPortal: "https://hoppii2025.hosei.ac.jp/portal/",
  webclassOrigin: "https://lms2025.hosei.ac.jp",
  moodleOrigin: "https://cms.cis.k.hosei.ac.jp",
});

export class UniversityFetchError extends Error {
  constructor(code, message, details = {}) {
    super(publicResult(message));
    this.name = "UniversityFetchError";
    this.code = code;
    this.details = publicResult(details);
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...this.details,
    };
  }
}

export class SessionRequiredError extends UniversityFetchError {
  constructor(source, message, details = {}) {
    super("SESSION_REQUIRED", message, { source, ...details });
    this.name = "SessionRequiredError";
  }
}

export class BrowserConnectionError extends UniversityFetchError {
  constructor(message, details = {}) {
    super("BROWSER_CONNECTION_ERROR", message, details);
    this.name = "BrowserConnectionError";
  }
}

export class CourseNotFoundError extends UniversityFetchError {
  constructor(source, query, details = {}) {
    super("COURSE_NOT_FOUND", `Course not found in ${source}: ${query}`, {
      source,
      query,
      ...details,
    });
    this.name = "CourseNotFoundError";
  }
}

export class SafetyViolationError extends UniversityFetchError {
  constructor(message, details = {}) {
    super("SAFETY_VIOLATION", message, details);
    this.name = "SafetyViolationError";
  }
}

export class NotImplementedError extends UniversityFetchError {
  constructor(layer, message) {
    super("NOT_IMPLEMENTED", message, { layer });
    this.name = "NotImplementedError";
  }
}

export class UnmappedCourseError extends UniversityFetchError {
  constructor(message, details = {}) {
    super("UNMAPPED_COURSE", message, details);
    this.name = "UnmappedCourseError";
  }
}

export class VpnUnavailableError extends UniversityFetchError {
  constructor(message, details = {}) {
    super("VPN_UNAVAILABLE", message, details);
    this.name = "VpnUnavailableError";
  }
}

export class AuthCircuitOpenError extends UniversityFetchError {
  constructor(source, message, details = {}) {
    super("AUTH_CIRCUIT_OPEN", message, { source, ...details });
    this.name = "AuthCircuitOpenError";
  }
}

/**
 * Normalize and validate a resolved item manifest (Layer 2).
 */
export function buildResolvedItem({
  item_id,
  source = "",
  course_code = "",
  course_name = "",
  section = "",
  title = "",
  url = "",
  resolved_type,
  artifacts = [],
  requires_human = false,
  notes = "",
  metadata = {},
}) {
  if (!RESOLVED_TYPES.includes(resolved_type)) throw new UniversityFetchError("INVALID_ARGUMENT", "Unknown resolved item type");
  const normalizedArtifacts = (Array.isArray(artifacts) ? artifacts : []).map((a) => ({
    name: String(a.name || "").trim(),
    url: String(a.url || "").trim(),
    mime_hint: String(a.mime_hint || "").trim(),
    size: typeof a.size === "number" && Number.isFinite(a.size) ? a.size : null,
    ...(a.kind ? { kind: String(a.kind) } : {}),
    ...(a.extract ? { extract: true } : {}),
    ...(a.optional_bundle ? { optional_bundle: true } : {}),
    ...(typeof a.inline_content === "string" ? { inline_content: a.inline_content } : {}),
  }));

  return {
    item_id: String(item_id),
    source: String(source),
    course_code: String(course_code),
    course_name: String(course_name),
    section: String(section || "").trim(),
    title: String(title || "").trim(),
    url: String(url || "").trim(),
    resolved_type,
    artifacts: normalizedArtifacts,
    requires_human: Boolean(requires_human),
    notes: String(notes || "").trim(),
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

/**
 * Normalize and validate an enumerated item.
 */
export function buildItem({
  item_id,
  source,
  course_code,
  course_name,
  section = "",
  title = "",
  kind_hint = "unknown",
  type_label,
  type,
  url = "",
  availability = "",
  already_fetched = false,
  fetch_status,
}) {
  const safeKind = KIND_HINTS.includes(kind_hint) ? kind_hint : "unknown";
  const item = {
    item_id: String(item_id),
    source: String(source),
    course_code: String(course_code),
    course_name: String(course_name),
    section: String(section || "").trim(),
    title: String(title || "").trim(),
    kind_hint: safeKind,
  };
  if (type_label !== undefined || source === "webclass") {
    item.type_label = String(type_label || "").trim();
  }
  if (type !== undefined || source === "moodle") {
    item.type = String(type || "").trim();
  }
  item.url = String(url || "").trim();
  item.availability = String(availability || "").trim();
  item.already_fetched = Boolean(already_fetched);
  if (fetch_status) item.fetch_status = fetch_status;
  return item;
}
