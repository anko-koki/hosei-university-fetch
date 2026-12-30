import crypto from "node:crypto";
import { DEFAULT_URLS } from "./schema.mjs";

const VOLATILE_QUERY_PARAMS = new Set([
  "acs_",
  "sesskey",
  "token",
  "sid",
  "phpsessid",
]);

/**
 * Strip volatile session/access tokens (such as WebClass `acs_`) from URLs
 * and sort remaining query parameters for deterministic normalization.
 */
export function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("javascript:")) return "";

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  const kept = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    if (VOLATILE_QUERY_PARAMS.has(key.toLowerCase())) continue;
    kept.push([key, value]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  parsed.search = "";
  for (const [key, value] of kept) {
    parsed.searchParams.append(key, value);
  }
  parsed.hash = "";
  return parsed.toString();
}

/**
 * Extract WebClass course code (e.g. `C0101`) from a course URL.
 * Example:
 *   https://lms2025.hosei.ac.jp/webclass/course.php/26_C0101_2_portal_sample/login?acs_=...
 *   -> "C0101"
 */
export function extractWebClassCourseCode(courseUrl) {
  const normalized = normalizeUrl(courseUrl);
  const match = normalized.match(/\/course\.php\/([^/?#]+)/i);
  if (!match) return "";
  const segment = match[1];
  // Typical Hosei WebClass format: 26_C0101_2_portal_xxxxxx
  const codeMatch = segment.match(/(?:^|_)([A-Z]\d{4})(?:_|$)/);
  if (codeMatch) return codeMatch[1];
  return segment;
}

/**
 * Extract Moodle numeric course id from course/view.php?id=...
 */
export function extractMoodleCourseId(courseUrl) {
  const u = URL.parse(courseUrl, DEFAULT_URLS.moodleOrigin);
  if (u?.origin !== DEFAULT_URLS.moodleOrigin || u.username || u.password ||
      u.pathname !== "/course/view.php" || u.searchParams.getAll("id").length !== 1) return "";
  const id = u.searchParams.get("id");
  return /^[1-9]\d*$/.test(id) ? id : "";
}

/**
 * Generate a deterministic stable item_id.
 * Format:
 *   wc:<course_code>:<12-hex>
 *   md:<course_code>:<12-hex>
 */
export function buildStableItemId({
  source,
  courseCode,
  normalizedUrl = "",
  title = "",
  section = "",
  kindHint = "",
  occurrenceIndex = 0,
  seenKeyCounts,
}) {
  const prefix = source === "webclass" ? "wc" : source === "moodle" ? "md" : String(source);
  const cleanCode = String(courseCode || "unknown").replace(/\s+/g, "_");
  const canonicalUrl = normalizeUrl(normalizedUrl);
  const cleanTitle = String(title || "").replace(/\s+/g, " ").trim();
  const cleanSection = String(section || "").replace(/\s+/g, " ").trim();
  const cleanKind = String(kindHint || "").trim();

  // If canonicalUrl is present, use URL + title + kind (+ occurrenceIndex only if duplicated).
  // If canonicalUrl is empty (e.g., Moodle label or non-linked WebClass notice), include section.
  const parts = canonicalUrl
    ? [prefix, cleanCode, canonicalUrl, cleanTitle, cleanKind]
    : [prefix, cleanCode, cleanSection, cleanTitle, cleanKind];

  // Count repetitions using exactly the fields that participate in the ID.
  // Linked items can recur in different sections, which the ID intentionally omits.
  if (seenKeyCounts) {
    const key = JSON.stringify(parts);
    occurrenceIndex = seenKeyCounts.get(key) ?? 0;
    seenKeyCounts.set(key, occurrenceIndex + 1);
  }
  parts.push(String(occurrenceIndex));
  const hash = crypto
    .createHash("sha256")
    .update(parts.join("\u001f"), "utf8")
    .digest("hex")
    .slice(0, 12);

  return `${prefix}:${cleanCode}:${hash}`;
}

/** Stable URL identity for activities that can be reconciled across reads. */
export function lmsActivityKey(raw) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    if (url.origin === DEFAULT_URLS.moodleOrigin && url.searchParams.getAll("id").length === 1 &&
        /^\/mod\/(assign|quiz)\/view\.php$/.test(url.pathname) &&
        /^\d+$/.test(url.searchParams.get("id"))) {
      return `moodle:${url.pathname}:${url.searchParams.get("id")}`;
    }
    const ids = [...url.searchParams.getAll("set_contents_id"), ...url.searchParams.getAll("contents_id")];
    const id = ids[0]?.toLowerCase();
    if (url.origin === DEFAULT_URLS.webclassOrigin && url.pathname === "/webclass/do_contents.php" &&
        /^[a-f0-9]{32}$/.test(id) && ids.every(value => value.toLowerCase() === id)) return `webclass:${id}`;
  } catch { /* URL is not a supported LMS activity reference. */ }
  return null;
}
