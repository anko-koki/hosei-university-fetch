import { UniversityFetchError } from "../core/schema.mjs";
import { CIS_ORIGIN, CMS_ORIGIN, NEWS_FACULTIES, NEWS_SITES } from "./faculty-news-faculties.mjs";
import { newsPage } from "./faculty-news-http.mjs";
import { directAttachment, parseNewsDetail, parseNewsList } from "./faculty-news-html.mjs";

const cmsSources = ["info", "important", "zaigakusei"];
// Canonical source priority for representative title/date/detail_args when merged across sources.
const SOURCE_PRIORITY = { info: 1, zaigakusei: 2, important: 3, cis: 3 };
export const NEWS_LIST_SOURCES = Object.freeze([...cmsSources, "both"]);
export const NEWS_DETAIL_SOURCES = Object.freeze([...cmsSources, "cis"]);
export const NEWS_AUDIENCES = Object.freeze(["all", "students"]);
export const NEWS_ID = /^faculty-news:[a-f0-9]{64}$/;

function invalid() {
  throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid faculty news arguments. Use the listed faculty and source values or the original detail_args.");
}

function validate(args, detail) {
  const keys = ["faculty", "source", "year", "refresh", "cacheDir", "env", "runtimeConfig", ...(detail ? ["item_id"] : ["audience", "max_items"])];
  if (!args || Object.keys(args).some(k => !keys.includes(k)) || !NEWS_FACULTIES.includes(args.faculty)) invalid();
  const { faculty, source, year, refresh = false, audience = "all", max_items = 20, item_id } = args;
  const cis = NEWS_SITES[faculty] === "cis";
  if (typeof refresh !== "boolean" || !NEWS_AUDIENCES.includes(audience) ||
      !Number.isInteger(max_items) || max_items < 1 || max_items > 500) invalid();
  if (detail && (typeof item_id !== "string" || !NEWS_ID.test(item_id))) invalid();
  if (cis) {
    if (source !== (detail ? "cis" : undefined)) invalid();
    if ((detail || year !== undefined) && (!Number.isInteger(year) || year < 2000 || year > 2099)) invalid();
  } else {
    if (year !== undefined) invalid();
    if (detail ? !cmsSources.includes(source) : source !== undefined && !NEWS_LIST_SOURCES.includes(source)) invalid();
  }
}

function listPage(args, source) {
  const { faculty, year } = args;
  const url = source === "cis" ? new URL(year ? `/news/${year}/` : "/news/", CIS_ORIGIN) :
    new URL(`/${NEWS_SITES[faculty]}/${source === "zaigakusei" ? "zaigakusei/info" : source}/`, CMS_ORIGIN);
  return newsPage(url, (html, base) => parseNewsList(html, base, faculty, source), args);
}

function unavailable(details) {
  throw new UniversityFetchError("FACULTY_NEWS_UNAVAILABLE", "Could not retrieve or verify faculty news.", details);
}

function listWarnings(page, source) {
  if (page.error) {
    const warnings = [{ code: "FACULTY_NEWS_SOURCE_FAILED", source, reason: page.error }];
    if (page.conflict_ids?.length) {
      warnings.push({ code: "FACULTY_NEWS_ID_CONFLICT", source, item_ids: page.conflict_ids });
    }
    return warnings;
  }
  const warnings = [];
  if (page.failed_rows) warnings.push({ code: "FACULTY_NEWS_PARTIAL", source, failed_rows: page.failed_rows });
  if (page.conflict_ids?.length) {
    warnings.push({ code: "FACULTY_NEWS_ID_CONFLICT", source, item_ids: page.conflict_ids });
  }
  return warnings;
}

export async function listFacultyNews(args = {}) {
  validate(args, false);
  const { faculty, source = "both", audience = "all", max_items = 20 } = args;
  const cis = NEWS_SITES[faculty] === "cis";
  const sources = cis ? ["cis"] : source === "both" ? ["info", "important"] : [source];
  if (audience === "students" && sources.includes("info")) sources.push("zaigakusei");

  const cache = {};
  const fetched_at = {};
  const warnings = [];
  const items = new Map();
  let completed = 0;
  let year;
  for (const name of sources) {
    const page = await listPage(args, name);
    cache[name] = page.cache;
    fetched_at[name] = page.fetched_at;
    warnings.push(...listWarnings(page, name));
    if (page.error) continue;
    completed++;
    if (cis) year = page.year;
    for (const row of page.items) {
      const item = items.get(row.item_id);
      if (!item) items.set(row.item_id, { ...row, sources: [name] });
      else {
        item.sources.push(name);
        const promoteRepresentative =
          (!item.students && row.students) ||
          (item.students === row.students &&
            (SOURCE_PRIORITY[name] ?? 0) > (SOURCE_PRIORITY[item.detail_args.source] ?? 0));
        if (promoteRepresentative) {
          item.title = row.title;
          item.date = row.date;
          item.url = row.url;
          item.kind = row.kind;
          item.detail_args = row.detail_args;
        }
        item.students ||= row.students;
        item.tags = [...new Set([...item.tags, ...row.tags])];
      }
    }
  }
  const matches = [...items.values()].filter(item => audience === "all" || item.students);
  if (!completed || (!matches.length && warnings.length)) unavailable({ warnings, cache });
  matches.sort((a, b) => b.date.localeCompare(a.date));
  const selected = matches.slice(0, max_items);
  return {
    ok: true, faculty, audience, ...(cis ? { year } : {}), count: selected.length, total: matches.length,
    truncated: selected.length < matches.length, partial: warnings.length > 0, items: selected, warnings, cache, fetched_at,
  };
}

export async function getFacultyNewsItem(args = {}) {
  validate(args, true);
  const { faculty, source, item_id } = args;
  const page = await listPage(args, source);
  const warnings = listWarnings(page, source);
  const cache = { list: page.cache };
  const item = page.items?.find(row => row.item_id === item_id);
  if (page.conflict_ids?.includes(item_id)) {
    unavailable({ reason: "conflicting_item_id", warnings, cache });
  }
  if (!item) {
    if (warnings.length) unavailable({ warnings, cache });
    throw new UniversityFetchError("ITEM_NOT_FOUND", "Item not found in this faculty news list.", { cache });
  }
  if (item.kind === "link") {
    throw new UniversityFetchError("UNSUPPORTED_NEWS_LINK", "Only public faculty article pages and attachment metadata are supported.", { cache, warnings });
  }
  const detail = item.kind === "attachment"
    ? { ...directAttachment(item), cache: "not_requested", fetched_at: page.fetched_at }
    : await newsPage(new URL(item.url), parseNewsDetail, args);
  cache.detail = detail.cache;
  if (detail.error) unavailable({ reason: detail.error, cache, warnings });
  if (detail.skipped_links) warnings.push({ code: "FACULTY_NEWS_LINKS_SKIPPED", count: detail.skipped_links });
  return {
    ok: true, faculty, ...item, sources: [source], text: detail.text, links: detail.links, attachments: detail.attachments,
    partial: warnings.length > 0, warnings, fetched_at: detail.fetched_at, cache,
  };
}
