import fs from "node:fs";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { operationAudit } from "../core/audit.mjs";
import { DedicatedBrowser } from "../browser/context.mjs";
export { courseAcademicPeriod } from "../core/dates.mjs";
import { addDays, courseAcademicPeriod, dateMentions, daysBetween, isDate, requireDate, tokyoDate } from "../core/dates.mjs";
import { courseMapping, loadCourseFolderConfig, matchesCourseCode, taskCourseCode } from "../core/config.mjs";
import { mapWithConcurrency } from "../core/concurrency.mjs";
import { buildStableItemId, lmsActivityKey } from "../core/id.mjs";
import { loadLedger } from "../core/ledger.mjs";
import { buildNextSteps } from "../core/next-steps.mjs";
import { loadRuntimeConfig } from "../core/runtime-config.mjs";
import { LMS_SOURCES, SOURCES, UniversityFetchError } from "../core/schema.mjs";
import { isLikelyNetworkError, prepareSources, vpnWarning, withMoodleVpnFallback } from "../core/vpn.mjs";
import { listMoodleCourses, listMoodleItemsWithPage } from "../sources/moodle.mjs";
import { listSiteCourses, listSiteItems } from "../sources/site.mjs";
import { enterWebClassViaHoppii, extractCoursesFromTimetable, fetchWebClassNotices, listWebClassItemsWithPage, mapWebClassKindHint } from "../sources/webclass.mjs";
import { resolveMoodleItem } from "./resolve.mjs";

const taskKind = ({ kind_hint }) => ["assignment", "quiz"].includes(kind_hint);
const notice = /お知らせ|アナウンス|連絡事項|announcement|notice/i;
const dateCue = /締め?切り?|期限|提出|開始|公開|掲載|配信|利用可能|終了|まで|\b(?:due|deadline|opens?|closes?|available|ends?)\b/i;
const dateLabel = /(?<availability>(?:公開|掲載|配信|利用可能)(?:期間|終了日時?|期限|締め?切り?)|availability\b|available\s+until)|(?<start>(?:公開|掲載|配信)(?:開始(?:日時?)?|日)|開始(?:予定|日時?|時刻)?|\bopens?\b)|(?<submission>提出(?:の)?(?:期限|期日|締め?切り?)|提出は|締め?切り?|期限|\b(?:due(?: date)?|deadline)\b)|(?<unknown>終了(?:日時?|予定)?|公開|掲載|配信|\b(?:closes?|ends?)\b)/gi;
const relative = /次回(?:の)?(?:授業|講義)?(?:の)?(?:開始|終了)?(?:時|まで)?/g;
const webClassAvailabilityField = /^利用可能期間(?:\s|[:：]|$)/;
const availabilitySeparator = /^(?:[-–—~〜～]|から)$/;
const availabilityPeriod = /(?:公開|掲載|配信|利用可能)期間|\bavailability\b/i;
const periodContinuation = /^(?=\s*\S)\s*(?:[-–—~〜～]|から)?\s*(?:(?:開始|終了)(?:予定|日時?|時刻)?|opens?|closes?|ends?)?\s*[:：]?\s*$/i;
const availabilityEndLabel = /終了|\b(?:closes?|ends?|until)\b/i;
const submissionSuffix = /^\s*(?:まで(?:に)?\s*)?(?:提出(?!の?(?:期限|期日|締め?切り?)|日時?\s*[:：は]|\s*[:：は])|締め?切り?(?!り|日時?\s*[:：は]|\s*[:：は]))/;

function openableItemUrl(url, courseUrl) {
  if (!/^https?:\/\//i.test(url ?? "") || !URL.canParse(url)) return null;
  if (URL.canParse(courseUrl)) {
    const item = new URL(url);
    const course = new URL(courseUrl);
    // Query parameters and anchors on the course page do not make it an item.
    if (item.origin === course.origin && item.pathname.replace(/\/+$/, "") === course.pathname.replace(/\/+$/, "")) return null;
  }
  return url;
}

function submissionStatus(raw = "") {
  if (/未提出|まだ提出|未送信|下書き|no submissions?|not submitted|draft/i.test(raw)) return "not_submitted";
  if (/提出済|提出されました|submitted for grading|^submitted$/i.test(raw)) return "submitted";
  return "unknown";
}

function courseYear(item) {
  return /\b(20\d{2})\b/.exec(item.course_name)?.[1] ||
    /\/course\.php\/(\d{2})_[A-Z]\d{4}_/.exec(item.course_url)?.[1]?.replace(/^/, "20");
}

function inferCourseYear(item, anchor) {
  const year = courseYear(item);
  return (month) => {
    if (anchor) {
      const anchorYear = Number(anchor.slice(0, 4));
      const anchorMonth = Number(anchor.slice(5, 7));
      return anchorYear + (anchorMonth - month > 6 ? 1 : month - anchorMonth > 6 ? -1 : 0);
    }
    if (year && /秋学期/.test(item.course_name)) {
      return month >= 9 ? Number(year) : month === 1 ? Number(year) + 1 : undefined;
    }
  };
}

function hasValidDate(row) {
  return isDate(row?.date);
}

function sessionFor(item, sessions) {
  const own = dateMentions(item.section, inferCourseYear(item)).find(d => d.due_at)?.due_at.slice(0, 10);
  if (own) return own;
  const session = /第\s*0*(\d+)\s*回/.exec(item.section?.normalize("NFKC"));
  if (!session) return null;
  const dates = [...new Set(sessions.filter(s => hasValidDate(s) && s.section === `第${session[1]}回`).map(s => s.date))];
  return dates.length === 1 ? dates[0] : null;
}

export function sweepBody(item, documents, sessions = [], { includeAvailability = true } = {}) {
  const validSessions = sessions.filter(hasValidDate);
  const anchor = sessionFor(item, validSessions);
  const inferYear = inferCourseYear(item, anchor);
  const results = [];
  for (const { text, url, location, reference, published_at } of documents) {
    const noticeDate = published_at ? tokyoDate(new Date(published_at)) : null;
    const yearForNotice = noticeDate ? inferCourseYear(item, noticeDate) : inferYear;
    const referenceDate = anchor ?? (noticeDate && validSessions.some(session => session.date === noticeDate) ? noticeDate : null);
    let periodDatesRemaining = 0;
    const segments = text.normalize("NFKC").split(/(\r?\n|[。!?])/);
    for (let segment = 0; segment < segments.length; segment += 2) {
      const line = segments[segment];
      const excerpt = line.trim();
      if (!excerpt || /[。!?]/.test(segments[segment - 1] ?? "")) periodDatesRemaining = 0;
      if (!excerpt) continue;
      if (!dateCue.test(excerpt) && (includeAvailability || (!periodDatesRemaining && !availabilityPeriod.test(excerpt)))) continue;
      const mentions = dateMentions(excerpt, yearForNotice);
      const nextSessionDate = referenceDate
        ? validSessions.filter(s => s.date > referenceDate).map(s => s.date).sort()[0] ?? null
        : null;
      for (const match of excerpt.matchAll(relative)) {
        mentions.push({
          due_at: nextSessionDate,
          raw: match[0], index: match.index, relative: true,
        });
      }
      mentions.sort((a, b) => a.index - b.index);
      if (!includeAvailability && !mentions.length) {
        if (availabilityPeriod.test(excerpt)) periodDatesRemaining = 2;
        else if (!periodContinuation.test(excerpt)) periodDatesRemaining = 0;
      }
      let availabilityRange = false;
      for (let index = 0; index < mentions.length; index++) {
        const { due_at, raw, explicit_year, relative: isRelative, index: start } = mentions[index];
        const previous = mentions[index - 1];
        const before = excerpt.slice(previous ? previous.index + previous.raw.length : 0, start);
        const after = excerpt.slice(start + raw.length, mentions[index + 1]?.index);
        const labels = [...before.matchAll(dateLabel)];
        const nearest = labels.at(-1);
        const label = nearest && before.length - nearest.index - nearest[0].length <= 32 ? nearest.groups : null;
        const submission = label?.submission || submissionSuffix.test(after) ||
          (isRelative && /まで$/.test(raw) && /^\s*に?\s*提出/.test(after));
        if (!includeAvailability) {
          if (availabilityPeriod.test(before)) periodDatesRemaining = 2;
          else if (before.trim() && !periodContinuation.test(before)) periodDatesRemaining = 0;
          if (periodDatesRemaining && !submission && !isRelative) {
            periodDatesRemaining = availabilityEndLabel.test(before) || /^\s*(?:まで|迄)/.test(after) ?
              0 : periodDatesRemaining - 1;
            continue;
          }
          periodDatesRemaining = 0;
        }
        const separator = item.source === "webclass" || !includeAvailability ?
          /^\s*(?:[-–—~〜～]|から)/ : /^\s*(?:[-~〜～]|から)/;
        const periodStart = (item.source === "webclass" || !includeAvailability) &&
          labels.some(match => match.groups.availability && /期間|availability/i.test(match[0])) &&
          (Boolean(label?.start) || separator.test(after));
        const periodEnd = availabilityRange && !label?.submission && !label?.availability && separator.test(before);
        let candidate_kind = "unknown";
        if (!includeAvailability && submission) candidate_kind = "submission_deadline";
        else if (periodEnd && (item.source === "webclass" || !includeAvailability)) candidate_kind = "availability_end";
        else if (label?.start || /^(?:から|より)?\s*(?:開始|公開開始)/.test(after)) candidate_kind = "start";
        else if (label?.availability || /^(?:まで(?:に)?\s*)?(?:公開|掲載|配信)(?!開始)/.test(after)) {
          candidate_kind = label?.availability && separator.test(after) ? "start" : "availability_end";
        } else if (availabilityRange && /^\s*(?:[-~〜～]|から)\s*$/.test(before)) {
          candidate_kind = "availability_end";
        } else if (submission) candidate_kind = "submission_deadline";
        availabilityRange = candidate_kind !== "submission_deadline" &&
          (periodStart || Boolean(label?.availability && candidate_kind === "start"));
        if (!includeAvailability && (availabilityRange || candidate_kind === "availability_end")) continue;
        if (item.source === "webclass" && availabilityRange) continue;
        if (candidate_kind === "unknown" && !label && !/^\s*(?:まで|終了)/.test(after) && !isRelative) continue;
        results.push({
          ...item, due_at, candidate_kind, verify: true, confidence: !isRelative && explicit_year ? "medium" : "low",
          evidence: { url, location, excerpt: excerpt.slice(0, 400), expression: raw,
            ...(reference ? { reference } : {}),
            ...(published_at ? { published_at } : {}),
            ...(isRelative && referenceDate ? { session_anchor: referenceDate } : {}) },
        });
      }
    }
  }
  return results;
}

const officialFields = {
  moodle: {
    moodle_activity_dates: {
      assignment: /^(?:期限|提出期限|提出期日|due(?: date)?)$/i,
      quiz: /^(?:受験期限|解答期限|closes?|due(?: date)?)$/i,
    },
    moodle_quiz_info: { quiz: /^(?:受験期限|解答期限|closes?)$/i },
    item_listing: {
      assignment: /^(?:期限|提出期限|提出期日|due(?: date)?)$/i,
      quiz: /^(?:受験期限|解答期限|closes?)$/i,
    },
  },
  webclass: {
    item_listing: {
      assignment: /^(?:提出期限|提出締め?切り?)$/,
      quiz: /^(?:受験期限|解答期限)$/,
    },
  },
};

const unconsumedTimeFragment = /\([^)]*(?:\d{1,2}\s*:\s*\d{1,2}|\d{1,2}\s*時|午前|午後|正午|\b(?:am|pm|a\.m\.?|p\.m\.?|utc|gmt)\b)[^)]*\)|\d{1,2}\s*:\s*\d{1,2}|\d{1,2}\s*時|\b(?:am|pm|a\.m\.?|p\.m\.?|utc|gmt)\b|午前|午後|正午/i;

function hasUnconsumedTimeFragment(rawText, mention) {
  const normalized = String(rawText || "").normalize("NFKC");
  const before = normalized.slice(0, mention.index);
  const after = normalized.slice(mention.index + mention.raw.length);
  return unconsumedTimeFragment.test(before) || unconsumedTimeFragment.test(after) ||
    /^[ \t]*半/.test(after) ||
    (/時\s*$/.test(mention.raw) && /^[ \t]*\d/.test(after));
}

function deadlineFields(lines, item, inferYear, location, values, uncertain) {
  if (!taskKind(item)) return;
  const official = officialFields[item.source]?.[location]?.[item.kind_hint];
  for (const excerpt of lines) {
    const field = /^([^:：]+)[:：]\s*(.*)$/.exec(excerpt);
    if (!field) continue;
    const label = field[1].trim();
    const dates = dateMentions(field[2], inferYear);
    if (official?.test(label)) {
      if (dates.length === 1 && dates[0].due_at && dates[0].explicit_year &&
          !hasUnconsumedTimeFragment(field[2], dates[0])) {
        const { due_at } = dates[0];
        values.set(due_at, { location, excerpt });
      } else if (dates.length === 1 && hasUnconsumedTimeFragment(field[2], dates[0])) {
        uncertain.push({
          due_at: null, candidate_kind: "submission_deadline",
          evidence: { location, excerpt, expression: field[2].trim() },
        });
      } else if (dates.length > 0) {
        uncertain.push(...dates.map(({ due_at, raw }) => ({
          due_at, candidate_kind: "submission_deadline", evidence: { location, excerpt, expression: raw },
        })));
      } else if (/\d/.test(field[2])) {
        uncertain.push({
          due_at: null, candidate_kind: "submission_deadline",
          evidence: { location, excerpt, expression: field[2].trim() },
        });
      }
    } else if (/^(?:終了(?:日時?|予定)?|ends?|closes?)$/i.test(label)) {
      uncertain.push(...dates.map(({ due_at, raw }) => ({
        due_at, candidate_kind: "unknown", evidence: { location, excerpt, expression: raw },
      })));
    }
  }
}

function listingDeadlineFields(item, inferYear, values, uncertain) {
  const availability = item.availability.split(" / ");
  if (item.source === "moodle") {
    deadlineFields(item.structured_dates ?? [], item, inferYear, "item_listing", values, uncertain);
    deadlineFields(availability.filter(line => !item.structured_dates?.includes(line)),
      item, inferYear, "availability_text", values, uncertain);
  } else {
    deadlineFields(availability, item, inferYear, "item_listing", values, uncertain);
  }
}

function webClassCutoffs(availability, inferYear) {
  const cutoffs = new Map();
  for (const excerpt of availability) {
    const text = excerpt.normalize("NFKC");
    if (!webClassAvailabilityField.test(text)) continue;
    const dates = dateMentions(text, inferYear);
    if (dates.length !== 2) {
      const body = text.replace(webClassAvailabilityField, "").replace(/^[:：\s]+/, "").trim();
      if (dates.length === 1) {
        const [only] = dates;
        const after = text.slice(only.index + only.raw.length);
        const before = text.slice(0, only.index).replace(webClassAvailabilityField, "").replace(/^[:：\s]+/, "");
        const trailingRange = /^\s*(?:[-–—~〜～]|から)\s*[\s\S]*\d/.test(after);
        const leadingRange = /\d[\s\S]*(?:[-–—~〜～]|から)\s*$/.test(before);
        if (trailingRange || leadingRange) {
          const expression = trailingRange
            ? after.replace(/^\s*(?:[-–—~〜～]|から)\s*/, "").trim()
            : only.raw;
          cutoffs.set(`uncertain:${excerpt}`, {
            due_at: null,
            evidence: { location: "availability_end", excerpt, expression: expression || body },
            explicit: false,
          });
        }
      } else if (dates.length === 0 && /\d/.test(body) && /(?:^|\s)(?:[-–—~〜～]|から)(?:\s|$)|[–—~〜～]|から/.test(body)) {
        cutoffs.set(`uncertain:${excerpt}`, {
          due_at: null,
          evidence: { location: "availability_end", excerpt, expression: body },
          explicit: false,
        });
      }
      continue;
    }
    const [start, end] = dates;
    const rawBetween = text.slice(start.index + start.raw.length, end.index);
    const beforeStart = text.slice(0, start.index);
    const afterEnd = text.slice(end.index + end.raw.length);
    const separator = rawBetween.trim();
    const hasFragment =
      unconsumedTimeFragment.test(beforeStart) ||
      unconsumedTimeFragment.test(rawBetween) ||
      unconsumedTimeFragment.test(afterEnd) ||
      (/時\s*$/.test(start.raw) && /^[ \t]*(?:半|\d)/.test(rawBetween)) ||
      (/時\s*$/.test(end.raw) && /^[ \t]*(?:半|\d)/.test(afterEnd));
    if (hasFragment) {
      if (availabilitySeparator.test(separator) || /(?:[-–—~〜～]|から)/.test(rawBetween)) {
        cutoffs.set(`uncertain:${excerpt}`, {
          due_at: null,
          evidence: { location: "availability_end", excerpt, expression: `${end.raw}${afterEnd}`.trim() },
          explicit: false,
        });
      }
      continue;
    }
    if (!availabilitySeparator.test(separator) || (start.due_at && end.due_at && start.due_at > end.due_at)) continue;
    cutoffs.set(end.due_at ?? end.raw, {
      due_at: end.due_at, evidence: { location: "availability_end", excerpt, expression: end.raw },
      explicit: Boolean(end.explicit_year && end.due_at),
    });
  }
  return [...cutoffs.values()];
}

function markdownBody(markdown) {
  return markdown.split(/^## 説明\s*$/m)[1]?.split(/^## /m)[0].trim() ?? "";
}

function ledgerBodies(ledger, item, onReadError) {
  const artifacts = ledger.entries[item.item_id]?.artifacts ?? [];
  return artifacts.flatMap(artifact => {
    if (!/\.md$/i.test(artifact.name) || !artifact.sha256 ||
        !Number.isInteger(artifact.size) || artifact.size <= 0 || artifact.size > 512 * 1024) return [];
    let stat;
    try {
      stat = fs.lstatSync(artifact.path);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        onReadError?.({
          code: "LEDGER_BODY_READ_ERROR",
          item_id: item.item_id,
          path: artifact.path,
          message: `Failed to stat recorded markdown artifact ${artifact.path}: ${err.message}`,
        });
      }
      return [];
    }
    if (!stat.isFile() || stat.size !== artifact.size) return [];
    let buffer;
    try {
      buffer = fs.readFileSync(artifact.path);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        onReadError?.({
          code: "LEDGER_BODY_READ_ERROR",
          item_id: item.item_id,
          path: artifact.path,
          message: `Failed to read recorded markdown artifact ${artifact.path} (possibly offline cloud placeholder): ${err.message}`,
        });
      }
      return [];
    }
    if (createHash("sha256").update(buffer).digest("hex") !== artifact.sha256) return [];
    const text = markdownBody(buffer.toString("utf8"));
    return text ? [{ text, url: artifact.url || item.url, location: `manifest:${artifact.name}` }] : [];
  });
}

function listedSessions(items, courseUrl) {
  return items.flatMap(item => {
    if (!openableItemUrl(item.item_url || item.url, courseUrl)) return [];
    const date = sessionFor({ ...item, course_url: courseUrl }, []);
    const number = /第\s*0*(\d+)\s*回/.exec(item.section.normalize("NFKC"))?.[1];
    return date ? [{ date, section: number ? `第${number}回` : item.section }] : [];
  });
}

function itemInfo(item, course, mappings) {
  const itemUrl = item.item_url || item.url || null;
  return {
    item_id: item.item_id, source: item.source, course_code: item.course_code,
    canonical_course_code: taskCourseCode(item.source, item.course_code, mappings),
    course_name: item.course_name, course_url: course.course_url,
    section: item.section, title: item.title, url: itemUrl || course.course_url,
    item_url: itemUrl, kind: item.kind_hint,
  };
}

export function parseLmsItem(item, info, resolved, ledger, sessions, sweep, { sweepOnly = false, onWarning } = {}) {
  const webClass = item.source === "webclass";
  const itemUrl = openableItemUrl(info.item_url || item.item_url || item.url, info.course_url);
  if (webClass) {
    const classified = mapWebClassKindHint(item.type_label, "", item.title);
    if (taskKind({ kind_hint: classified })) item = { ...item, kind_hint: classified };
    info = { ...info, item_url: itemUrl, url: itemUrl || info.course_url, kind: item.kind_hint };
  }
  const inferYear = inferCourseYear(info, sessionFor(info, sessions));
  const status = submissionStatus(resolved?.metadata?.submission_status ??
    item.availability.match(/(?:提出ステータス|提出状況)\s*[:：]?\s*([^/]+)/)?.[1]);
  const base = { ...info, submission_status: status };
  const task = taskKind(item) ? { ...base, due_at: null } : null;
  if ((webClass || sweepOnly) && !itemUrl) return { task, due: null, candidates: [] };

  const urls = { url: info.url };
  const values = new Map();
  const uncertain = [];
  listingDeadlineFields(item, inferYear, values, uncertain);
  deadlineFields(resolved?.metadata?.dates ?? [], item, inferYear, "moodle_activity_dates", values, uncertain);
  deadlineFields(resolved?.metadata?.quiz_info ?? [], item, inferYear, "moodle_quiz_info", values, uncertain);
  const availability = item.availability.split(" / ");
  const cutoffs = webClass && !sweepOnly ? webClassCutoffs(availability, inferYear) : [];
  const [cutoff] = cutoffs;
  const uncertainDue = uncertain.some(candidate => candidate.candidate_kind === "submission_deadline");
  let due = values.size === 1 && !uncertainDue ?
    [...values].map(([due_at, field]) => ({
      ...base, due_at, deadline_basis: "explicit_deadline",
      evidence: { ...urls, ...field },
    }))[0] : null;
  if (webClass && task && cutoffs.length === 1 && cutoff.explicit && !values.size && !uncertainDue) {
    due = { ...base, due_at: cutoff.due_at, deadline_basis: "availability_end", evidence: { ...urls, ...cutoff.evidence } };
  }
  if (task && due) task.due_at = due.due_at;

  const candidates = uncertain.map(candidate => ({
    ...base, ...candidate, verify: true, confidence: "low", evidence: { ...urls, ...candidate.evidence },
  }));
  for (const end of cutoffs) if (end.due_at !== due?.due_at) candidates.push({
    ...base, due_at: end.due_at, candidate_kind: "availability_end", verify: true, confidence: end.explicit ? "medium" : "low",
    evidence: { ...urls, ...end.evidence },
  });
  if (!due) for (const [due_at, field] of values) candidates.push({
    ...base, due_at, candidate_kind: "submission_deadline", verify: true, confidence: "low",
    evidence: { ...urls, ...field },
  });
  const documents = [];
  if (sweep) {
    if (task || item.kind_hint === "label" || notice.test(item.title + item.type_label)) {
      const listingText = webClass ? availability.filter(line => !webClassAvailabilityField.test(line.normalize("NFKC"))).join(" / ") : item.availability;
      documents.push({ text: item.title + "\n" + listingText, ...urls, location: "item_listing" });
    }
    const markdown = resolved?.artifacts.find(a => a.kind === "info")?.inline_content;
    const body = markdownBody(markdown ?? "");
    if (body) documents.push({ text: body, ...urls, location: "description" });
    for (const subject of resolved?.metadata?.discussion_subjects ?? []) {
      documents.push({ text: subject.title, url: subject.url, location: "announcement_subject" });
    }
    if (!body) documents.push(...ledgerBodies(ledger, item, onWarning));
    candidates.push(...sweepBody(base, documents, sessions, { includeAvailability: !sweepOnly }));
  }
  return { task, due, candidates: due?.deadline_basis === "availability_end" ?
    candidates.filter(candidate => candidate.due_at !== due.due_at) : candidates };
}

function dueFromSite(listed, mappings, sweep, includeAvailability) {
  const { course } = listed;
  const validSessions = listed.scheduleRows.filter(hasValidDate);
  const rows = listed.scheduleRows.map(row => ({
    ...row, documents: [{ text: row.text, url: course.course_url, location: "schedule_row" }],
  }));
  const notices = listed.notices.map(text => ({
    title: text.split(/[\n。]/)[0].slice(0, 100), section: "",
    documents: [{ text, url: course.course_url, location: "site_notice" }],
  }));
  const confirmed = [];
  const candidates = [];
  for (const entry of [...rows, ...notices]) {
    const item = itemInfo({
      item_id: buildStableItemId({ source: "site", courseCode: course.course_code, title: entry.title, section: entry.section }),
      source: "site", ...course, title: entry.title, section: entry.section, kind_hint: "notice", url: course.course_url,
    }, course, mappings);
    const base = { ...item, submission_status: "unknown" };
    if (entry.deadline) {
      const dates = dateMentions(entry.deadline, inferCourseYear(item, entry.date));
      const evidence = { url: course.course_url, location: "schedule_deadline_column", excerpt: entry.deadline };
      if (!entry.deadline_uncertain && dates.length === 1 && dates[0].due_at && dates[0].explicit_year &&
          !hasUnconsumedTimeFragment(entry.deadline, dates[0])) {
        confirmed.push({ ...base, kind: "assignment", due_at: dates[0].due_at, deadline_basis: "explicit_deadline", evidence });
      } else if (dates.length === 1 && hasUnconsumedTimeFragment(entry.deadline, dates[0])) {
        candidates.push({ ...base, due_at: null, candidate_kind: "submission_deadline", verify: true, confidence: "low", evidence });
      } else if (dates.length > 0) {
        candidates.push(...dates.map(({ due_at }) => ({ ...base, due_at, candidate_kind: "submission_deadline", verify: true, confidence: "low", evidence })));
      } else if (/\d/.test(entry.deadline)) {
        candidates.push({ ...base, due_at: null, candidate_kind: "submission_deadline", verify: true, confidence: "low", evidence });
      }
    }
    if (sweep) candidates.push(...sweepBody(base, entry.documents, validSessions, { includeAvailability }));
  }
  return { confirmed, candidates };
}

function courseMatches(course, query, mappings) {
  const normalized = (s) => s.normalize("NFKC").toLowerCase();
  return !query || matchesCourseCode(course.source, course.course_code, query, mappings) || [course.course_url,
    course.course_name.replace(/\s*\(20\d{2}-.+$/, "").replace(/-20\d{2}$/, "")]
    .some(s => normalized(s) === query) || normalized(course.course_name).includes(query);
}

function warn(error, details = {}) {
  return { code: error.code ?? "SOURCE_ERROR", message: error.message, ...vpnWarning(error), ...details };
}

function optionsFor({ source = "all", course, from, to, days, year, term, include_body = true }, today) {
  if (source !== "all" && !SOURCES.includes(source)) throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid source.");
  if (course !== undefined && (typeof course !== "string" || !course.trim())) throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid course filter.");
  if (year !== undefined && (!Number.isInteger(year) || year < 2000 || year > 2099)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "year must be an academic year from 2000 through 2099.");
  }
  if (term !== undefined && !["spring", "fall"].includes(term)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "term must be spring or fall.");
  }
  if (typeof include_body !== "boolean") throw new UniversityFetchError("INVALID_ARGUMENT", "Invalid include_body flag.");
  if (from !== undefined) requireDate(from, "from");
  if (to !== undefined) requireDate(to, "to");
  if (days !== undefined) {
    if (from !== undefined || to !== undefined || !Number.isInteger(days) || days < 0 || days > 366) {
      throw new UniversityFetchError("INVALID_ARGUMENT", "Use days (0–366) or from/to.");
    }
    from = today;
    to = addDays(today, days);
  }
  if (from && to && from > to) throw new UniversityFetchError("INVALID_ARGUMENT", "from must be on or before to.");
  return { source, course: course?.normalize("NFKC").trim().toLowerCase(), from, to, year, term, sweep: include_body };
}

function relatedCourses(source, code, mappings) {
  const own = `${source}:${code}`.toLowerCase();
  return (courseMapping(source, code, mappings)?.keys ?? [])
    .filter(key => key.toLowerCase() !== own)
    .map(key => { const [source, course_code] = key.split(":"); return { source, course_code }; });
}

export function moodleDetailTargets(listed, sweep, taskScan, sessions = []) {
  const targets = new Map();
  for (const item of listed.items) {
    if (!item.url) continue;
    if (taskKind(item)) {
      const statusKnown = /(?:提出ステータス|提出状況)\s*[:：]/.test(item.availability);
      if (!sweep && (taskScan || item.kind_hint === "quiz" || statusKnown)) {
        const info = { ...item, course_url: listed.course.course_url };
        const values = new Map();
        const uncertain = [];
        listingDeadlineFields(item, inferCourseYear(info, sessionFor(info, sessions)), values, uncertain);
        if (values.size === 1 && !uncertain.length) continue;
      }
    } else if (!(sweep && item.kind_hint === "forum" && notice.test(item.title))) continue;
    if (!targets.has(item.url)) targets.set(item.url, item);
  }
  return [...targets.values()];
}

export function mergeCandidates(candidates) {
  const grouped = new Map();
  for (const candidate of candidates) {
    const { item_id, due_at, candidate_kind, evidence, confidence } = candidate;
    const key = JSON.stringify([item_id, due_at, candidate_kind]);
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { ...candidate, evidence_list: [evidence] });
      continue;
    }
    if (confidence === "medium" && existing.confidence === "low") {
      existing.confidence = confidence;
      existing.evidence = evidence;
    }
    const serialized = JSON.stringify(evidence);
    if (!existing.evidence_list.some(value => JSON.stringify(value) === serialized)) existing.evidence_list.push(evidence);
  }
  return [...grouped.values()];
}

export async function collectDue(args = {}, {
  taskScan = false, now = new Date(), vpnFallback = args.vpnFallback ?? withMoodleVpnFallback, sweepOnly = false,
} = {}) {
  const runtimeConfig = args.runtimeConfig ?? loadRuntimeConfig({ env: args.env }).data;
  const startedAt = performance.now();
  const audit = operationAudit();
  const timings = Object.create(null);
  async function measure(source, stage, run) {
    const stages = timings[source] ??= Object.create(null);
    const stats = stages[stage] ??= { calls: 0, duration_ms: 0, requests: 0 };
    const requests = audit.total_requests;
    const start = performance.now();
    try { return await run(); } finally {
      stats.calls++;
      stats.duration_ms += performance.now() - start;
      stats.requests += audit.total_requests - requests;
    }
  }
  const today = tokyoDate(now);
  const { source, course, from, to, year, term, sweep } = optionsFor(args, today);
  const { env, profileDir, port, headed, vpnMode: mode, probe, pythonBin } = args;
  const config = { env, runtimeConfig, mode, probe };
  const sources = await prepareSources(source, SOURCES, config, vpnFallback);
  if (source === "moodle") await vpnFallback.preflight?.(config);
  const ledger = loadLedger(args.manifestPath, { env });
  const mappings = loadCourseFolderConfig(args.courseMapPath, config).courses;
  const warnings = ledger.warning ? [ledger.warning] : [];
  const tasks = [];
  const confirmed = [];
  const candidates = [];
  const coverage = [];
  const sessionsByCourse = new Map();
  const lmsListings = [];

  function scopedCourse(entry, targetCoverage = coverage) {
    if (!courseMatches(entry, course, mappings)) return null;
    const { source, course_code } = entry;
    const period = courseAcademicPeriod(entry);
    const context = {
      source, course_code, canonical_course_code: taskCourseCode(source, course_code, mappings),
      ...period, related_courses: relatedCourses(source, course_code, mappings),
    };
    const outside = (year && period.academic_year && year !== period.academic_year) ||
      (term && period.academic_term && ![term, "full_year"].includes(period.academic_term));
    const unknown = (year && !period.academic_year) || (term && !period.academic_term);
    if (outside || unknown) {
      targetCoverage.push({ ...context, scope: outside ? "excluded" : "unknown", listed: false, complete: false,
        activity_presence_complete: false });
      return null;
    }
    return { ...context, scope: "included" };
  }

  if (sources.includes("site")) {
    for (const entry of listSiteCourses(args).courses) {
      const context = scopedCourse(entry);
      if (!context) continue;
      try {
        const listed = await measure("site", "listing", () => listSiteItems(entry.course_code, ledger, args));
        const validSiteSessions = listed.scheduleRows.filter(hasValidDate);
        const priorSessions = sessionsByCourse.get(context.canonical_course_code) ?? [];
        sessionsByCourse.set(context.canonical_course_code, [...priorSessions, ...validSiteSessions]);
        const siteWarnings = (listed.warnings ?? []).map(warning => ({ ...warning, ...context }));
        warnings.push(...siteWarnings);
        coverage.push({ ...context, listed: true, items: listed.items.length, complete: siteWarnings.length === 0 });
        const due = dueFromSite(listed, mappings, sweep, !sweepOnly);
        confirmed.push(...due.confirmed);
        candidates.push(...due.candidates);
        if (taskScan) {
          tasks.push(...due.confirmed.map(task => ({ ...task, item_url: null })));
          tasks.push(...listed.items.map(item => ({
            ...itemInfo(item, listed.course, mappings), due_at: null, submission_status: "unknown",
          })));
        }
      } catch (error) {
        warnings.push(warn(error, context));
        coverage.push({ ...context, listed: false, complete: false });
      }
    }
  }

  if (sources.some(src => LMS_SOURCES.includes(src))) {
    let browser;
    try {
      browser = await measure("browser", "startup", () => DedicatedBrowser.launch({ env, runtimeConfig, profileDir, port, headed, pythonBin }));
      for (const src of sources.filter(s => LMS_SOURCES.includes(s))) {
        const scan = async () => {
          const scanWarnings = [];
          const scanCoverage = [];
          const scanListings = [];
          const roster = await measure(src, "roster", () => src === "webclass" ?
            browser.withPage(async (page) => {
              await enterWebClassViaHoppii(page);
              return extractCoursesFromTimetable(page);
            }) : listMoodleCourses(browser, { includeTermHints: true, useHttp: true }));
          scanWarnings.push(...roster.warnings.map(w => ({ source: src, ...w })));
          for (const entry of roster.courses) {
            const context = scopedCourse(entry, scanCoverage);
            if (!context) continue;
            let listed = null;
            let resolved = [];
            try {
              ({ listed, resolved } = await browser.withPage(async (page, pwPage) => {
                const listed = await measure(src, "listing", () => src === "webclass" ?
                  listWebClassItemsWithPage(page, entry.course_url, ledger, { fromRoster: entry }) :
                  listMoodleItemsWithPage(page, entry.course_code, ledger, {
                    env, runtimeConfig, courseMapPath: args.courseMapPath, requestContext: browser.request, useAjax: false, useCourseHtml: true,
                    includeStructuredDates: true, waitForLoad: false,
                  }));
                const targets = src === "moodle" ? moodleDetailTargets(listed, sweep, taskScan) : [];
                const resolved = targets.length ? await measure(src, "detail", () =>
                  mapWithConcurrency(targets, 4, async item => {
                    try {
                      return { url: item.url, data: await resolveMoodleItem({ item, page: pwPage, requestContext: browser.request }) };
                    } catch (error) {
                      if (error?.code === "VPN_UNAVAILABLE" || isLikelyNetworkError(error)) throw error;
                      return { url: item.url, warning: warn(error, { ...context, item_id: item.item_id }) };
                    }
                  })) : [];
                return { listed, resolved };
              }));
            } catch (error) {
              if (src === "moodle" && (error?.code === "VPN_UNAVAILABLE" || isLikelyNetworkError(error))) throw error;
              scanWarnings.push(warn(error, context));
            }
            const noticeFeed = src === "webclass" && sweep ?
              await measure(src, "notices", () => fetchWebClassNotices(browser.webClassTimelineRequest, entry.course_url)) : null;
            scanListings.push({ listed, resolved, entry, context, noticeFeed });
          }
          return { scanWarnings, scanCoverage, scanListings };
        };
        try {
          const scanned = src === "moodle" ? await vpnFallback(scan, config) : await scan();
          warnings.push(...scanned.scanWarnings);
          coverage.push(...scanned.scanCoverage);
          lmsListings.push(...scanned.scanListings);
        } catch (error) {
          if (source === "moodle" && error?.code === "VPN_UNAVAILABLE") throw error;
          warnings.push(warn(error, { source: src }));
          coverage.push({ source: src, ...vpnWarning(error), listed: false, complete: false, activity_presence_complete: false });
        }
      }
    } catch (error) {
      if (source === "moodle" && error?.code === "VPN_UNAVAILABLE") throw error;
      warnings.push(warn(error));
      coverage.push(...sources.filter(s => LMS_SOURCES.includes(s)).map(src =>
        ({ source: src, listed: false, complete: false, activity_presence_complete: false })));
    } finally {
      await browser?.close();
    }
  }

  for (const { listed, context } of lmsListings) {
    if (!listed) continue;
    const canonical = context.canonical_course_code;
    const sessions = sessionsByCourse.get(canonical) ?? [];
    sessionsByCourse.set(canonical, [...sessions, ...listedSessions(listed.items, listed.course.course_url)]);
  }
  for (const { listed, resolved, context, entry, noticeFeed } of lmsListings) {
    if (noticeFeed && !noticeFeed.complete) warnings.push({
      ...context, code: "WEBCLASS_NOTICES_PARTIAL", message: noticeFeed.message ?? noticeFeed.reason,
    });
    const resolutionWarnings = resolved.flatMap(r => r.warning ? [r.warning] : []);
    warnings.push(...(listed?.warnings ?? []).map(w => ({ ...context, ...w })), ...resolutionWarnings);
    const listingComplete = Boolean(listed?.warnings.every(w => w.code === "WEBCLASS_ITEM_MISSING_URL"));
    const items = listed?.items ?? [];
    const activityPresenceComplete = listingComplete && items.length > 0 &&
      items.every(item => !taskKind(item) || lmsActivityKey(item.url)) &&
      !listed.warnings.some(w => w.code === "WEBCLASS_ITEM_MISSING_URL");
    const notices = noticeFeed?.notices ?? [];
    const resolvedByUrl = new Map(resolved.map(r => [r.url, r.data]));
    const sessions = (sessionsByCourse.get(context.canonical_course_code) ?? [])
      .filter(hasValidDate)
      .sort((a, b) => a.date.localeCompare(b.date));
    const bodyWarnings = [];
    for (const item of items) {
      const info = itemInfo(item, listed.course, mappings);
      const found = parseLmsItem(item, info, resolvedByUrl.get(item.url), ledger, sessions, sweep, {
        sweepOnly,
        onWarning: warning => bodyWarnings.push({ ...context, ...warning }),
      });
      if (found.task) tasks.push(found.task);
      if (found.due) confirmed.push(found.due);
      candidates.push(...found.candidates);
    }
    warnings.push(...bodyWarnings);
    coverage.push({
      ...context, listed: Boolean(listed), items: items.length, listing_complete: listingComplete,
      activity_presence_complete: activityPresenceComplete,
      ...((context.source === "webclass" || sweepOnly) && listed ? {
        items_excluded_no_url: items.filter(item => !openableItemUrl(item.item_url || item.url, listed.course.course_url)).length,
      } : {}),
      ...(noticeFeed ? { notices: notices.length, notice_coverage: {
        complete: noticeFeed.complete, pages_read: noticeFeed.pages_read, ...(noticeFeed.reason ? { reason: noticeFeed.reason } : {}),
      } } : {}),
      ...(bodyWarnings.length ? { unreadable_manifest_bodies: bodyWarnings.length } : {}),
      complete: listingComplete && resolutionWarnings.length === 0 && (noticeFeed?.complete ?? true) && bodyWarnings.length === 0,
    });
    for (const message of notices) {
      const details = listed?.course ?? entry;
      const item = itemInfo({
        item_id: buildStableItemId({ source: context.source, courseCode: context.course_code,
          title: message.id ?? message.text, kindHint: "notice" }),
        source: context.source, ...details, title: message.text.split(/\n/)[0].slice(0, 100),
        section: "", kind_hint: "notice", url: "",
      }, details, mappings);
      candidates.push(...sweepBody({ ...item, submission_status: "unknown" }, [{
        ...message, reference: message.id, location: "course_timeline_notice",
      }], sessions, { includeAvailability: !sweepOnly }));
    }
  }
  if (!coverage.some(c => c.listed || c.notice_coverage?.pages_read > 0 || ["excluded", "unknown"].includes(c.scope))) {
    throw new UniversityFetchError(warnings.length ? "NO_COURSES_READ" : "COURSE_NOT_FOUND", "No matching course could be read.", { warnings, coverage });
  }
  const inRange = item => !item.due_at || ((!from || item.due_at.slice(0, 10) >= from) && (!to || item.due_at.slice(0, 10) <= to));
  const stableSort = (a, b) => (a.due_at ?? "~").localeCompare(b.due_at ?? "~") ||
    a.item_id.localeCompare(b.item_id) || a.evidence.location.localeCompare(b.evidence.location) ||
    a.evidence.excerpt.localeCompare(b.evidence.excerpt);
  const ordered = items => items.filter(inRange).sort(stableSort);
  for (const stages of Object.values(timings)) {
    for (const stats of Object.values(stages)) stats.duration_ms = Math.round(stats.duration_ms);
  }
  const metrics = { duration_ms: Math.round(performance.now() - startedAt), requests: audit.total_requests, stages: timings };
  return { today, now, from: from ?? null, to: to ?? null, year: year ?? null, term: term ?? null,
    confirmed: ordered(confirmed), candidates: ordered(mergeCandidates(candidates)), tasks, coverage, warnings, metrics };
}

export async function getDueItems(args, options) {
  const input = args ?? {};
  const runtimeConfig = input.runtimeConfig ?? loadRuntimeConfig({ env: input.env }).data;
  const dueArgs = { ...input, runtimeConfig };
  const { today, now, from, to, year, term, confirmed, candidates, coverage, warnings, metrics } = await collectDue(dueArgs, options);
  const by_deadline = { overdue: [], today: [], tomorrow: [], within_7_days: [], later: [] };
  const by_course = Object.create(null);
  for (const item of confirmed) {
    const days = daysBetween(today, item.due_at.slice(0, 10));
    const past = days < 0 || (item.due_at.includes("T") && Date.parse(item.due_at) < +now);
    const bucket = past ? "overdue" : days === 0 ? "today" : days === 1 ? "tomorrow" :
      days <= 7 ? "within_7_days" : "later";
    by_deadline[bucket].push(item);
    (by_course[item.canonical_course_code] ??= []).push(item);
  }
  return {
    ok: true, timezone: "Asia/Tokyo", today, from, to, year, term, by_deadline, by_course, candidates, coverage, warnings, metrics,
    next_steps: buildNextSteps({ command: "get_due_items", runtimeConfig, env: input.env }),
  };
}

export async function sweepDueText(args) {
  const input = args ?? {};
  const runtimeConfig = input.runtimeConfig ?? loadRuntimeConfig({ env: input.env }).data;
  const { today, from, to, year, term, candidates, coverage, warnings, metrics } =
    await collectDue({ ...input, runtimeConfig, include_body: true }, { sweepOnly: true });
  return { ok: true, timezone: "Asia/Tokyo", today, from, to, year, term, candidates, coverage, warnings, metrics };
}
