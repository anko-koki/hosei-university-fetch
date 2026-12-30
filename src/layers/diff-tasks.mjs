import { canonicalDue } from "../core/dates.mjs";
import { canonicalCourseMapCode, loadCourseFolderConfig, taskCourseCode } from "../core/config.mjs";
import { UniversityFetchError } from "../core/schema.mjs";
import { lmsActivityKey } from "../core/id.mjs";
import { normalizeSearchText as normalize } from "../core/text.mjs";
import { collectDue } from "./due.mjs";
import { siteMaterialKey } from "../sources/site.mjs";

const titleKey = value => normalize(value?.normalize("NFKC").trimStart().replace(/^New\s+/, "")).replace(/[\p{P}\p{Z}]/gu, "");
const courseNameKey = value => normalize(value).replace(/-20\d{2}$/, "").replace(/\(20\d{2}-.+$/, "");
const closed = new Set(["完了", "提出済み", "取り下げ"]);
const categories = new Set(["大学課題", "試験・小テスト"]);

const statuses = new Set(["未着手", "進行中", "完了", "提出済み", "差し戻し", "取り下げ"]);
const notionPageId = /(?:^|-)([0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const notionHosts = new Set(["app.notion.com", "notion.so", "www.notion.so"]);
const activityKey = (url, options) => lmsActivityKey(url) ?? siteMaterialKey(url, options);

function canonicalNotionUrl(raw) {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !notionHosts.has(url.hostname) || url.username || url.password || url.port) return null;
    const id = notionPageId.exec(url.pathname.split("/").at(-1))?.[1];
    return id ? `https://app.notion.com/p/${id.replaceAll("-", "").toLowerCase()}` : null;
  } catch {
    return null;
  }
}

function invalidField(path, reason) {
  throw new UniversityFetchError("INVALID_ARGUMENT", `${path}: ${reason}`, { path, reason });
}

function snapshotRows(rows, options) {
  if (!Array.isArray(rows) || rows.length > 5000) invalidField("notion_tasks", "Expected an array of at most 5000 current Notion task rows.");
  const seen = new Set();
  const optional = ["course_code", "course_name", "lms_url", "formal_due_at"];
  const known = new Set([...optional, "url", "title", "category", "status"]);
  return rows.map((row, index) => {
    const path = `notion_tasks[${index}]`;
    if (!row || typeof row !== "object" || Array.isArray(row)) invalidField(path, "Expected a task object.");
    const url = canonicalNotionUrl(row.url);
    if (!url) invalidField(`${path}.url`, "Expected an HTTPS Notion page URL ending in a 32-digit hexadecimal page ID or UUID.");
    if (seen.has(url)) invalidField(`${path}.url`, "Duplicate Notion task page.");
    if (typeof row.title !== "string" || !row.title.trim()) invalidField(`${path}.title`, "Expected a non-empty title.");
    if (!categories.has(row.category)) invalidField(`${path}.category`, "Expected 大学課題 or 試験・小テスト.");
    if (!statuses.has(row.status)) invalidField(`${path}.status`, "Unknown task status.");
    for (const key of optional) {
      if (row[key] != null && typeof row[key] !== "string") invalidField(`${path}.${key}`, "Expected a string or null.");
    }
    if (Object.keys(row).some(key => !known.has(key))) invalidField(path, "Unexpected property in task row.");
    const formal_due_at = canonicalDue(row.formal_due_at);
    if (row.formal_due_at && !formal_due_at) {
      invalidField(`${path}.formal_due_at`, "Expected a valid date or a timestamp with explicit timezone.");
    }
    seen.add(url);
    return {
      title: row.title, url, category: row.category, status: row.status,
      course_code: row.course_code ?? null, course_name: row.course_name ?? null,
      has_lms_url: Boolean(row.lms_url?.trim()), lms_key: activityKey(row.lms_url, options), formal_due_at,
    };
  }).sort((a, b) => a.url.localeCompare(b.url));
}

function canonicalNotionCourse(row, mappings, tasks) {
  const entries = Array.isArray(mappings) ? mappings : [];
  const code = row.course_code?.normalize("NFKC").trim();
  if (code) {
    const qualified = /^(webclass|moodle|site):(.+)$/i.exec(code);
    if (qualified) return taskCourseCode(qualified[1].toLowerCase(), qualified[2].trim(), entries);
    if (/^\d+$/.test(code)) return taskCourseCode("moodle", code, entries);
    return taskCourseCode("webclass", code, entries);
  }
  const name = courseNameKey(row.course_name);
  if (!name) return null;
  const alias = entries.filter(entry => [
    entry?.folder,
    ...(Array.isArray(entry?.names) ? entry.names : []),
  ].some(n => courseNameKey(n) === name));
  const aliases = new Set();
  for (const entry of alias) {
    for (const key of Array.isArray(entry?.keys) ? entry.keys : []) {
      if (typeof key !== "string") continue;
      const [source, code] = key.split(":");
      if (!source || !code) continue;
      aliases.add(taskCourseCode(source.toLowerCase(), code, entries));
    }
    const canonical = canonicalCourseMapCode(entry);
    if (canonical) aliases.add(canonical);
  }
  const observed = (Array.isArray(tasks) ? tasks : [])
    .filter(task => courseNameKey(task.course_name) === name)
    .map(task => task.canonical_course_code);
  const codes = new Set([...aliases, ...observed].filter(Boolean));
  return codes.size === 1 ? [...codes][0] : null;
}

function notionSummary(row) {
  const { lms_key, has_lms_url, ...summary } = row;
  return summary;
}

function groupBy(rows, keyFor) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyFor(row);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

export function compareTasks({ tasks, coverage, warnings, from, to, year, term, metrics }, rows, mappings, options) {
  const lms = tasks.map(task => ({
    ...task, canonical_course_code: taskCourseCode(task.source, task.course_code, mappings),
  }));
  const notion = rows.map(row => ({ ...row, canonical_course_code: canonicalNotionCourse(row, mappings, lms) }));
  const eligible = (date) => !date || ((!from || date.slice(0, 10) >= from) && (!to || date.slice(0, 10) <= to));
  const lmsKey = task => activityKey(task.item_url, options);
  const siteFile = task => task.source === "site" && task.kind === "file";
  const manualKey = (row, category) => {
    const title = titleKey(row.title);
    return row.canonical_course_code && title ? JSON.stringify([row.canonical_course_code, category, title]) : null;
  };
  const consumedLms = new Set();
  const consumedNotion = new Set();
  const unregistered = [];
  const matched = [];
  const changed = [];
  const possibly_cancelled = [];
  const ambiguous = [];

  function compareGroup(lmsRows, notionRows, match_by, forceAmbiguous = false) {
    for (const task of lmsRows) consumedLms.add(task);
    for (const row of notionRows) consumedNotion.add(row);
    if (!lmsRows.some(task => eligible(task.due_at)) &&
        !notionRows.some(row => row.formal_due_at && eligible(row.formal_due_at))) return;
    const [task] = lmsRows;
    const [row] = notionRows;
    if (lmsRows.length !== 1 || notionRows.length !== 1 || forceAmbiguous) {
      ambiguous.push({ lms: task, lms_activities: lmsRows, notion: notionRows.map(notionSummary), match_by, verify: true });
      return;
    }
    const entry = { lms: task, notion: notionSummary(row), match_by };
    const reasons = [];
    if (!closed.has(row.status)) {
      if (row.formal_due_at && task.due_at && row.formal_due_at !== task.due_at) reasons.push("formal_deadline_changed");
      else if (!row.formal_due_at && task.due_at) reasons.push("formal_deadline_missing");
      if (match_by === "activity_url" && titleKey(row.title) !== titleKey(task.title)) reasons.push("title_differs");
    }
    if (reasons.length) changed.push({ ...entry, reasons, verify: true });
    else matched.push(entry);
  }

  const notionByUrl = groupBy(notion, row => row.lms_key);
  for (const [key, lmsRows] of groupBy(lms, lmsKey)) {
    const notionRows = notionByUrl.get(key);
    if (notionRows) compareGroup(lmsRows, notionRows, "activity_url");
  }

  const remainingNotion = groupBy(notion.filter(row => !consumedNotion.has(row)), row => manualKey(row, row.category));
  for (const [key, tasksWithTitle] of groupBy(lms.filter(task => !consumedLms.has(task) && !siteFile(task)),
    task => manualKey(task, task.kind === "assignment" ? "大学課題" : "試験・小テスト"))) {
    const rowsWithTitle = remainingNotion.get(key) ?? [];
    // Known conflicting URLs cannot be title matches. Missing/unrecognized LMS identity is review-only.
    const compatible = (task, row) => !lmsKey(task) || !row.lms_key;
    const possibleTasks = tasksWithTitle.filter(task => rowsWithTitle.some(row => compatible(task, row)));
    const possibleRows = rowsWithTitle.filter(row => possibleTasks.some(task => compatible(task, row)));
    if (possibleTasks.length) compareGroup(possibleTasks, possibleRows, "course_and_title",
      possibleRows.some(row => row.has_lms_url || row.lms_key));
  }

  for (const task of lms) {
    if (!consumedLms.has(task) && !siteFile(task) && eligible(task.due_at)) unregistered.push({ lms: task, verify: true });
  }
  for (const row of notion) {
    if (consumedNotion.has(row) || closed.has(row.status) || !row.lms_key || !eligible(row.formal_due_at)) continue;
    const source = row.lms_key.split(":")[0];
    const courseCoverage = coverage.filter(c => c.source === source && c.canonical_course_code === row.canonical_course_code);
    if (!row.canonical_course_code || !courseCoverage.length ||
        courseCoverage.some(c => !c.activity_presence_complete) ||
        lms.some(task => task.source === source && task.canonical_course_code === row.canonical_course_code && !lmsKey(task))) continue;
    possibly_cancelled.push({ notion: notionSummary(row), reason: "activity_absent_from_visible_course", verify: true });
  }
  const counts = {
    matched: matched.length, changed: changed.length, unregistered: unregistered.length,
    possibly_cancelled: possibly_cancelled.length, ambiguous: ambiguous.length,
  };
  return { ok: true, from, to, year, term, matches: counts.matched + counts.changed, matched,
    unregistered, changed, possibly_cancelled, ambiguous, counts, coverage, warnings, metrics };
}

export async function diffTasks({ notion_tasks, ...args } = {}) {
  const rows = snapshotRows(notion_tasks, args);
  const lms = await collectDue({ ...args, include_body: false }, { taskScan: true });
  const tasks = lms.tasks.sort((a, b) => a.item_id.localeCompare(b.item_id));
  return compareTasks({ ...lms, tasks }, rows, loadCourseFolderConfig(args.courseMapPath, { env: args.env, runtimeConfig: args.runtimeConfig }).courses, args);
}
