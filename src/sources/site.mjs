import { fileURLToPath } from "node:url";
import { resolveConfigDir } from "../core/runtime-config.mjs";
import { operationAudit } from "../core/audit.mjs";
import fs from "node:fs";
import path from "node:path";
import { load } from "cheerio";
import { buildStableItemId } from "../core/id.mjs";
import { isDate } from "../core/dates.mjs";
import { loadCourseFolderConfig, matchesCourseCode, readOptionalConfig, selectConfigPath } from "../core/config.mjs";
import { isAlreadyFetched } from "../core/ledger.mjs";
import {
  buildItem,
  buildResolvedItem,
  SafetyViolationError,
  UniversityFetchError,
  UnmappedCourseError,
} from "../core/schema.mjs";
import { createAudit, isAlwaysForbiddenUrl } from "../core/safety.mjs";

export const REPO_COURSE_SITES_PATH = fileURLToPath(new URL("../../config/course-sites.json", import.meta.url));

export function resolveCourseSitesPath({ courseSitesPath, env = process.env,
  userPath = path.join(resolveConfigDir(env), "course-sites.json"), repoPath = REPO_COURSE_SITES_PATH } = {}) {
  return selectConfigPath(courseSitesPath, env.UNIVERSITY_FETCH_COURSE_SITES_PATH, userPath, repoPath, env);
}

function canonicalSiteUrl(raw) {
  const u = new URL(raw);
  return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
}

export function loadCourseSitesConfig(options = {}) {
  return readOptionalConfig(resolveCourseSitesPath(options), "COURSE_SITE", { courses: [] }, data => {
    const codes = new Set();
    const urls = new Set();
    return Array.isArray(data.courses) && data.courses.every(entry => {
      if (!["course_code", "course_name", "course_url"].every(key => typeof entry?.[key] === "string" && entry[key].trim())) return false;
      const code = entry.course_code.toLowerCase();
      if (!/^[A-Za-z0-9._-]+$/.test(entry.course_code) || codes.has(code)) return false;
      codes.add(code);
      if (typeof entry.parser !== "string" || !parsers.has(entry.parser) || !indexUrl(entry)) return false;
      const urlKey = canonicalSiteUrl(entry.course_url);
      if (urls.has(urlKey)) return false;
      urls.add(urlKey);
      return true;
    });
  });
}

const MIME_TYPES = new Map([
  [".pdf", "application/pdf"],
  [".tex", "text/x-tex"],
  [".zip", "application/zip"],
]);

function parseLogicSchedule(html) {
  const $ = load(html);
  const table = $("table").filter((_, el) =>
    $(el).find("th").toArray().some((th) => $(th).text().includes("スライド"))
  ).first();
  if (!table.length) return { links: [], scheduleRows: [], notices: [], warnings: [] };

  const links = $("a[href]").toArray().map((el) => {
    const anchor = $(el);
    const cells = table.has(el).length ? anchor.closest("tr").children("td") : $();
    const number = cells.first().text().trim().match(/^(\d+)\s*\(/)?.[1];
    return {
      href: anchor.attr("href"),
      title: number ? cells.eq(1).text().trim() : anchor.text().trim(),
      section: number ? `第${Number(number)}回` : "",
    };
  });
  const parseSpan = (raw) => {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) return { span: 1, invalid: false };
    if (!/^\d+$/.test(trimmed)) return { span: 1, invalid: true };
    const n = Number(trimmed);
    return Number.isInteger(n) && n > 0 ? { span: n, invalid: false } : { span: 1, invalid: true };
  };
  let headerCol = 0;
  let dueColumn = -1;
  for (const th of table.find("tr").first().children("th").toArray()) {
    const { span } = parseSpan($(th).attr("colspan"));
    const label = $(th).text().normalize("NFKC").trim();
    if (dueColumn < 0 && /^(?:提出(?:期限|期日|締め?切り?)|締め?切り?|(?:submission\s+)?deadline)$/i.test(label)) {
      dueColumn = headerCol;
    }
    headerCol += span;
  }
  const headerColCount = headerCol;
  const warnings = [];
  const pad = (v) => String(v).padStart(2, "0");
  const scheduleRows = table.find("tr").toArray().flatMap((row) => {
    const cells = $(row).children("td");
    if (!cells.length) return [];
    const firstText = cells.first().text().trim();
    const sessionPrefix = firstText.match(/^(\d+)\s*\((?=[^)]*\d)/);
    const match = firstText.match(/^(\d+)\s*\((20\d{2})\/(\d{1,2})\/(\d{1,2})\)/);
    const section = match ? `第${Number(match[1])}回` : sessionPrefix ? `第${Number(sessionPrefix[1])}回` : "";

    let col = 0;
    let dueCellInfo = null;
    let invalidSpanBeforeDue = false;
    for (const td of cells.toArray()) {
      const { span, invalid } = parseSpan($(td).attr("colspan"));
      if (invalid && dueColumn >= 0 && col <= dueColumn) invalidSpanBeforeDue = true;
      if (dueColumn >= 0 && dueColumn >= col && dueColumn < col + span) {
        dueCellInfo = { td, start: col, span };
      }
      col += span;
    }
    const totalCols = col;
    const columnMismatch =
      dueColumn >= 0 &&
      (invalidSpanBeforeDue ||
        totalCols !== headerColCount ||
        !dueCellInfo ||
        dueCellInfo.span > 1 ||
        dueCellInfo.start !== dueColumn);
    const rawDeadline = dueCellInfo ? $(dueCellInfo.td).text().trim() : "";
    // For a merged cell spanning the deadline column, only keep text with digits as an uncertain candidate.
    const deadline = columnMismatch ? (/\d/.test(rawDeadline) ? rawDeadline : "") : rawDeadline;
    if (columnMismatch) {
      warnings.push({
        code: "SITE_SCHEDULE_COLUMN_MISMATCH",
        ...(section ? { section } : {}),
        message: !dueCellInfo
          ? `Schedule row is missing deadline column ${dueColumn + 1} of ${headerColCount} (got ${totalCols} cells): ${firstText || "(no session header)"}`
          : totalCols !== headerColCount && dueCellInfo.span === 1 && dueCellInfo.start === dueColumn
            ? `Schedule row column count (${totalCols}) does not match header (${headerColCount}): ${firstText || "(no session header)"}`
            : `Schedule row merges or misaligns deadline column ${dueColumn + 1} (colspan=${dueCellInfo.span}): ${firstText || "(no session header)"}`,
      });
    }
    const uncertainFlag = columnMismatch && deadline ? { deadline_uncertain: true } : {};

    if (!match) {
      if (sessionPrefix) {
        warnings.push({
          code: deadline ? "SITE_SCHEDULE_DEADLINE_PARSE_ERROR" : "SITE_SCHEDULE_ROW_INVALID_DATE",
          section,
          message: `Could not parse schedule date for ${section}: ${firstText}`,
        });
        if (deadline) {
          return [{
            section,
            date: null,
            title: cells.eq(1).text().trim(),
            text: cells.eq(2).text().trim(),
            deadline,
            ...uncertainFlag,
          }];
        }
      } else if (deadline) {
        warnings.push({
          code: "SITE_SCHEDULE_DEADLINE_PARSE_ERROR",
          message: `Schedule row has a deadline without a recognizable session header: ${firstText || deadline}`,
        });
      }
      return [];
    }
    const date = `${match[2]}-${pad(match[3])}-${pad(match[4])}`;
    if (!isDate(date)) {
      warnings.push({
        code: deadline ? "SITE_SCHEDULE_DEADLINE_PARSE_ERROR" : "SITE_SCHEDULE_ROW_INVALID_DATE",
        section,
        message: `Invalid calendar date in schedule row for ${section}: ${date}`,
      });
      if (!deadline) return [];
      return [{
        section,
        date: null,
        title: cells.eq(1).text().trim(),
        text: cells.eq(2).text().trim(),
        deadline,
        ...uncertainFlag,
      }];
    }
    return [{
      section,
      date,
      title: cells.eq(1).text().trim(),
      text: cells.eq(2).text().trim(),
      deadline,
      ...uncertainFlag,
    }];
  });
  const notices = $("p, li").toArray().filter(el => !table.has(el).length)
    .map(el => $(el).text().trim()).filter(Boolean);
  return { links, scheduleRows, notices, warnings };
}

const parsers = new Map([["logic-schedule", parseLogicSchedule]]);


function courseDetails({ course_code, course_name, course_url }) {
  return { course_code, course_name, course_url };
}

function findSite(query, { courseMapPath, courseSitesPath, env, runtimeConfig } = {}) {
  const rawTrimmed = String(query).trim();
  const queryUrl = URL.canParse(rawTrimmed) ? canonicalSiteUrl(rawTrimmed) : null;
  const rawQuery = rawTrimmed.normalize("NFKC");
  const value = rawQuery.toLowerCase();
  const entries = loadCourseSitesConfig({ courseSitesPath, env }).courses;
  const normalize = text => text.normalize("NFKC").trim().toLowerCase();
  const site = entries.find(row => normalize(row.course_code) === value)
    ?? (queryUrl ? uniqueSite(entries.filter(row => canonicalSiteUrl(row.course_url) === queryUrl)) : undefined)
    ?? uniqueSite(entries.filter(row => normalize(row.course_name) === value))
    ?? findSiteByMappedCode(entries, value, courseMapPath, { env, runtimeConfig });
  if (!site) {
    throw new UnmappedCourseError(`Course is not mapped in course-sites.json: ${query}`, {
      source: "site",
    });
  }
  return site;
}

function uniqueSite(matches) {
  if (matches.length > 1) {
    throw new UniversityFetchError("AMBIGUOUS_COURSE", "Multiple sites match this course. Specify a course code.");
  }
  return matches[0];
}

function findSiteByMappedCode(entries, code, courseMapPath, config) {
  const mappings = loadCourseFolderConfig(courseMapPath, config).courses;
  return uniqueSite(entries.filter(site => matchesCourseCode("site", site.course_code, code, mappings)));
}

function siteFile(rawUrl, base) {
  let url;
  try {
    url = new URL(rawUrl, base);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" || url.origin !== base.origin ||
    !url.pathname.startsWith(base.pathname) || url.username || url.password ||
    url.search || /%(?:2f|5c|25)/i.test(url.pathname) || isAlwaysForbiddenUrl(url.href)
  ) return null;

  let name;
  try {
    name = decodeURIComponent(path.posix.basename(url.pathname));
  } catch {
    return null;
  }
  const mime = MIME_TYPES.get(path.extname(name).toLowerCase());
  if (!mime) return null;
  url.hash = "";
  return { url: url.href, name, mime };
}

function indexUrl(site) {
  const url = new URL(site.course_url);
  if (
    url.protocol !== "https:" || url.username || url.password || url.search ||
    url.hash || !url.pathname.endsWith("/") || isAlwaysForbiddenUrl(url.href)
  ) {
    throw new UniversityFetchError("COURSE_SITE_INVALID", `Invalid site URL for ${site.course_code}`);
  }
  return url;
}

export function siteMaterialKey(raw, { courseSitesPath, env } = {}) {
  if (!raw || !URL.canParse(raw) || new URL(raw).protocol !== "https:") return null;
  for (const site of loadCourseSitesConfig({ courseSitesPath, env }).courses) {
    const file = siteFile(raw, indexUrl(site));
    if (file) return `site:${file.url}`;
  }
  return null;
}

// No browser session, credentials, script execution, or redirects.
async function getSiteResponse(url, audit) {
  let response;
  try {
    audit.total_requests++;
    response = await fetch(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    throw new UniversityFetchError("SITE_REQUEST_FAILED", `GET ${url} failed: ${err.cause?.message || err.message}`);
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new UniversityFetchError("HTTP_ERROR", `GET ${url} returned HTTP ${response.status}`, {
      status: response.status,
    });
  }
  return response;
}

export async function readLimited(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new UniversityFetchError("SITE_RESPONSE_TOO_LARGE", "Course site response exceeded the size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function listSiteCourses({ courseSitesPath, env } = {}) {
  return {
    courses: loadCourseSitesConfig({ courseSitesPath, env }).courses.map((site) => ({ source: "site", ...courseDetails(site) })),
    warnings: [],
  };
}

export async function listSiteItems(query, ledger, { courseMapPath, courseSitesPath, env, runtimeConfig } = {}) {
  const site = findSite(query, { courseMapPath, courseSitesPath, env, runtimeConfig });
  const base = indexUrl(site);
  const parse = parsers.get(site.parser);
  if (!parse) {
    throw new UniversityFetchError("COURSE_SITE_INVALID", `Unknown site parser: ${site.parser}`);
  }
  const audit = operationAudit();
  const response = await getSiteResponse(base.href, audit);
  const items = [];
  const selected = new Map();
  const { links, scheduleRows, notices, warnings = [] } = parse((await readLimited(response, 4 * 1024 * 1024)).toString("utf8"));
  for (const link of links) {
    const file = siteFile(link.href, base);
    if (!file) continue;
    const prior = selected.get(file.url);
    if (!prior || (!prior.link.section && link.section)) selected.set(file.url, { link, file });
  }
  for (const { link, file } of selected.values()) {
    const itemId = buildStableItemId({
      source: "site",
      courseCode: site.course_code,
      normalizedUrl: file.url,
    });
    const title = link.title ? `${link.title} (${file.name})` : file.name;
    items.push(buildItem({
      course_code: site.course_code,
      course_name: site.course_name,
      item_id: itemId,
      source: "site",
      section: link.section,
      title: link.section ? `${link.section} ${title}` : title,
      kind_hint: "file",
      type: path.extname(file.name).slice(1).toLowerCase(),
      url: file.url,
      already_fetched: isAlreadyFetched(ledger, itemId),
    }));
  }
  if (items.length === 0) {
    throw new UniversityFetchError("SITE_STRUCTURE_CHANGED", `No supported materials found at ${base.href}`);
  }
  return { source: "site", course: courseDetails(site), items, scheduleRows, notices, warnings, safety_audit: audit };
}

export function resolveSiteItem(item) {
  const url = new URL(item.url);
  const name = decodeURIComponent(path.posix.basename(url.pathname));
  return buildResolvedItem({
    ...item,
    resolved_type: "single_file",
    artifacts: [{ name, url: item.url, mime_hint: MIME_TYPES.get(path.extname(name).toLowerCase()) }],
  });
}

export async function downloadSiteArtifact(courseCode, artifact, downloader, audit = createAudit(), stagedPath, { courseMapPath, courseSitesPath, env, runtimeConfig } = {}) {
  const base = indexUrl(findSite(courseCode, { courseMapPath, courseSitesPath, env, runtimeConfig }));
  const file = siteFile(artifact.url, base);
  if (!file || file.url !== artifact.url) {
    throw new SafetyViolationError("Site artifact URL is outside the configured materials scope.", {
      course_code: courseCode,
    });
  }
  if (downloader) return downloader(file.url);
  const response = await getSiteResponse(file.url, audit);
  const limit = 128 * 1024 * 1024;
  if (stagedPath) {
    const fd = fs.openSync(stagedPath, "wx", 0o600);
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > limit) throw new UniversityFetchError("SITE_RESPONSE_TOO_LARGE", "Course material exceeds size limit");
        fs.writeFileSync(fd, chunk);
      }
    } finally { fs.closeSync(fd); }
    return { buffer: fs.readFileSync(stagedPath), contentType: response.headers.get("content-type") || "" };
  }
  return {
    buffer: await readLimited(response, limit),
    contentType: response.headers.get("content-type") || "",
  };
}
