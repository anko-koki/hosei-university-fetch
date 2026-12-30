import { UniversityFetchError } from "./schema.mjs";

const dayMs = 86_400_000;
const tokyo = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
});
const months = "January February March April May June July August September October November December".split(" ");

// Preserve date-only evidence and reject rollover dates such as February 30.
export function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value;
}

export function requireDate(value, name) {
  if (!isDate(value)) throw new UniversityFetchError("INVALID_ARGUMENT", `"${name}" must be a valid YYYY-MM-DD date.`);
  return value;
}

export function tokyoDate(value = new Date()) {
  return tokyo.format(value);
}

const sinceDatePattern = /^\d{4}-\d{2}-\d{2}$/;
const sinceIsoPattern =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

export function parseStrictTimestampMs(raw) {
  if (typeof raw !== "string") return Number.NaN;
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  if (sinceDatePattern.test(trimmed)) {
    if (!isDate(trimmed)) return Number.NaN;
    const ms = Date.parse(`${trimmed}T00:00:00+09:00`);
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  const match = sinceIsoPattern.exec(trimmed);
  if (!match) return Number.NaN;
  const [, datePart, hourText, minuteText, secondText = "00", , zone] = match;
  if (!isDate(datePart)) return Number.NaN;
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (hour > 23 || minute > 59 || second > 59) return Number.NaN;
  if (zone !== "Z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) {
      return Number.NaN;
    }
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function invalidSinceError() {
  return new UniversityFetchError(
    "INVALID_ARGUMENT",
    'Parameter "since" must be a valid YYYY-MM-DD date or ISO-8601 timestamp with timezone.'
  );
}

export function parseSinceMs(since) {
  if (since === undefined) return undefined;
  if (typeof since !== "string") throw invalidSinceError();
  const ms = parseStrictTimestampMs(since);
  if (!Number.isFinite(ms)) throw invalidSinceError();
  return ms;
}

export function addDays(date, count) {
  return new Date(Date.parse(date) + count * dayMs).toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  return (Date.parse(to) - Date.parse(from)) / dayMs;
}

function dateParts(year, month, day, hour, minute, second = "00", zone = "+09:00") {
  const pad = (x) => String(x).padStart(2, "0");
  const date = `${year}-${pad(month)}-${pad(day)}`;
  if (!isDate(date)) return null;
  if (hour === undefined) return date;
  if (+hour > 23 || +minute > 59 || +second > 59) return null;
  const offset = zone.length === 5 ? zone.slice(0, 3) + ":" + zone.slice(3) : zone.toUpperCase();
  return canonicalDue(`${date}T${pad(hour)}:${pad(minute)}:${pad(second)}${offset}`);
}

// A following year in a compact range (09:00-2026/12/09) belongs to the next date.
const clock = /(?<hour>\d{1,2})(?::(?<minute>\d{2})(?::(?<second>\d{2})(?:\.\d+)?)?|時\s*(?:(?<jpHalf>半)|(?<jpMinute>\d{1,2})分)?)(?:\s*(?<zone>Z\b|(?!-20\d{2}[-/.年]\s*\d)[+-]\d{2}:?\d{2}(?!\d)))?/.source;
const meridianPattern = /(?:[Aa]\.[Mm]\.?|[Pp]\.[Mm]\.?|[Aa][Mm]|[Pp][Mm])/.source;
const weekdayParen = /[ \t]*\([ \t]*(?:[月火水木金土日](?:曜日?)?(?:[・,／/][ \t]*(?:祝|祝日|振替休日|休))?|(?:Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)(?:day)?\.?)[ \t]*\)/.source;
const parenTimeAfterDate = /^[ \t]*\([^)]*(?:\d{1,2}\s*:\s*\d{2}|\d{1,2}\s*時|午前|午後|正午|\b(?:am|pm|a\.m\.?|p\.m\.?)\b)[^)]*\)/i;
const trailingMeridianAfterTime = new RegExp(`^(?:[ \\t]*[,;/\\-]?[ \\t]*)${meridianPattern}(?![A-Za-z])`);
const trailingHalfOrMinute = /^[ \t]*(?:半|\d{1,2}[ \t]*分)/;
const trailingBareDigitsAfterJi = /^[ \t]*\d{1,2}(?![\d/.年月日時限回ページ問枚])/;
const incompleteTimeAfterDate = /^[ T,]*(?:(?:午前|午後)\s*)?\d{1,2}:\d(?!\d)/;
const numericDate = new RegExp(/(?<![\d/])(?:(?<year>20\d{2})[-/.年]\s*)?(?<month>\d{1,2})(?:月\s*(?<jpDay>\d{1,2})日|[-/.](?<day>\d{1,2})(?![\d/]))/.source +
  `(?:${weekdayParen})?` +
  `(?:[ T,]*(?:(?<meridian>午前|午後)\\s*)?${clock}(?:\\s*(?<postMeridian>${meridianPattern})(?![A-Za-z]))?)?`, "gi");
const englishDate = new RegExp(/(?<!\d)(?<day>\d{1,2})\s+(?<month>[A-Za-z]+)\s+(?<year>20\d{2})/.source +
  `(?:,?\\s+${clock}(?:\\s*(?<meridian>${meridianPattern})(?![A-Za-z]))?)?`, "gi");

function normalizeMeridian(raw) {
  if (!raw) return null;
  if (raw === "午前") return { kind: "jp", half: "AM" };
  if (raw === "午後") return { kind: "jp", half: "PM" };
  const upper = raw.replace(/\./g, "").toUpperCase();
  return { kind: "en", half: upper };
}

export function dateMentions(value, inferYear = () => undefined) {
  const text = String(value || "").normalize("NFKC");
  const matches = [...text.matchAll(numericDate), ...text.matchAll(englishDate)]
    .sort((a, b) => a.index - b.index);
  return matches.flatMap((match) => {
    const parts = match.groups;
    const afterMatch = text.slice(match.index + match[0].length);
    // Reject date-only matches whose immediately following parenthetical carries a time (e.g. "2026/4/15 (23:59)")
    // or an incomplete clock such as "2026/4/15 3:5".
    if (parts.hour === undefined && (parenTimeAfterDate.test(afterMatch) || incompleteTimeAfterDate.test(afterMatch))) return [];
    const month = /^\d+$/.test(parts.month) ? Number(parts.month) :
      months.findIndex((name) => name.toLowerCase().startsWith(parts.month.toLowerCase()) && parts.month.length >= 3) + 1;
    const day = Number(parts.jpDay ?? parts.day);
    if (!month || month > 12 || !day || day > 31) return [];
    const year = parts.year ?? inferYear(month, day);
    let hour = parts.hour;
    const pre = normalizeMeridian(parts.meridian);
    const post = normalizeMeridian(parts.postMeridian);
    if (pre && post && pre.half !== post.half) return [];
    const active = pre || post;
    if (active) {
      const minHour = pre?.kind === "jp" && !post ? 0 : 1;
      if (+hour < minHour || +hour > 12) return [];
      hour = +hour % 12 + (active.half === "PM" ? 12 : 0);
    }
    // Reject duplicate/contradictory trailing AM/PM (e.g. "11:59 PM AM", "11:59 PM PM"),
    // trailing "半"/minutes, or bare digits after "時" without "分" (e.g. "3時05").
    if (parts.hour !== undefined) {
      if (trailingMeridianAfterTime.test(afterMatch)) return [];
      if (trailingHalfOrMinute.test(afterMatch)) return [];
      if (parts.minute === undefined && parts.jpMinute === undefined && !parts.jpHalf &&
          /時\s*$/.test(match[0]) && trailingBareDigitsAfterJi.test(afterMatch)) return [];
    }
    // In local prose HH:mm-HH:mm is a same-day range. An ISO T or seconds
    // disambiguates a directly attached negative offset; spaced offsets also remain valid.
    const compactRange = /^-\d{2}:\d{2}$/.test(parts.zone ?? "") && !parts.second &&
      /\d-\d{2}:\d{2}$/.test(match[0]) && !/\dT\d/i.test(match[0]);
    const raw = compactRange ? match[0].slice(0, -parts.zone.length) : match[0];
    const minute = parts.jpHalf ? "30" : (parts.minute ?? parts.jpMinute ?? "00");
    const due_at = year ? dateParts(year, month, day, hour, minute, parts.second,
      compactRange ? undefined : parts.zone) : null;
    if (year && !due_at) return [];
    return [{ due_at, raw: raw.trim(), index: match.index, explicit_year: Boolean(parts.year) }];
  });
}

export function canonicalDue(value) {
  if (isDate(value)) return value;
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !isDate(value.slice(0, 10))) return null;
  const timestamp = Date.parse(value.replace(" ", "T"));
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp + 9 * 3_600_000).toISOString().slice(0, 19) + "+09:00";
}

// Collect evidence before a display-name normalization can drop a period or code.
export function courseIdentityEvidence(course) {
  const name = [course.course_name, course._shortname].join(" ").normalize("NFKC");
  const years = new Set([...name.matchAll(/(?<![a-z0-9])(20\d{2})(?!\d)/gi)].map(m => Number(m[1])));
  const codes = new Set([...name.matchAll(/(?<![a-z0-9])([a-z]\d{4})(?![a-z0-9])/gi)].map(m => m[1].toUpperCase()));
  if (course.academic_year != null) years.add(course.academic_year);
  if (course.course_code) codes.add(course.course_code);
  const fromUrl = /\/course\.php\/(\d{2})_([A-Z]\d{4})(?:_|\/|$)/i.exec(course.course_url);
  if (fromUrl) {
    years.add(2000 + Number(fromUrl[1]));
    codes.add(fromUrl[2].toUpperCase());
  }
  const spring = /春学期|春期|前期|20\d{2}\s*[-_/ ]?\s*春|\bspring\s+(?:term|semester)\b/i.test(name);
  const fall = /秋学期|秋期|後期|20\d{2}\s*[-_/ ]?\s*秋|\b(?:fall|autumn)\s+(?:term|semester)\b/i.test(name);
  const fullYear = /通年|\bfull[ -]year\b/i.test(name);
  const terms = new Set();
  if (spring) terms.add("spring");
  if (fall) terms.add("fall");
  if (fullYear) terms.add("full_year");
  if (course.academic_term != null) terms.add(course.academic_term);
  return { years, terms, codes };
}

export function courseAcademicPeriod(course) {
  const { years, terms } = courseIdentityEvidence(course);
  return {
    academic_year: years.size === 1 ? [...years][0] : null,
    academic_term: terms.size === 1 ? [...terms][0] : null,
  };
}
