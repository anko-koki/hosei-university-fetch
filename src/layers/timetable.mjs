import { resolveCacheDir } from "../core/runtime-config.mjs";
import { taskCourseCode } from "../core/config.mjs";
import { requireDate, tokyoDate } from "../core/dates.mjs";
import { UniversityFetchError } from "../core/schema.mjs";
import { formatWebClassCourseName } from "../sources/webclass.mjs";
import { catalogSearch, catalogWarning, catalogIdentityConflict, syllabusFaculty, validatePeriod } from "./syllabus-catalog.mjs";
import {
  loadOptionalCourseMappings,
  readSyllabus,
  readTimetableConfig,
  readWebClassRoster,
  rosterWarnings,
  supplementConfiguredCourses,
  syllabusUrl,
} from "./syllabus.mjs";

export { parseSyllabus, readTimetableConfig, resolveTimetablePath, REPO_TIMETABLE_PATH } from "./syllabus.mjs";

function buildDynamicSkeleton(rosterEntries, { configured, mappings, samePeriod }) {
  const skeleton = [];
  const seenCodes = new Set();
  const seenSlotKeys = new Set();

  for (const entry of rosterEntries) {
    const code = samePeriod ? taskCourseCode("webclass", entry.course_code, mappings) : entry.course_code;
    seenCodes.add(code);
    const configEntries = configured.filter(c => c.course_code === code);
    const primaryConfig = configEntries[0];
    const courseName = formatWebClassCourseName(entry.course_name) || primaryConfig?.course_name || code;
    const sharedMeta = {
      ...(primaryConfig?.syllabus_id ? { syllabus_id: primaryConfig.syllabus_id } : {}),
      ...(primaryConfig?.syllabus_faculty ? { syllabus_faculty: primaryConfig.syllabus_faculty } : {}),
    };

    if (entry.slots.length > 0) {
      for (const slot of entry.slots) {
        const slotKey = `${code}:${slot.weekday}:${slot.period}`;
        if (seenSlotKeys.has(slotKey)) continue;
        seenSlotKeys.add(slotKey);
        const matchingConfig = configEntries.find(c =>
          (c.weekday === undefined && c.period === undefined) ||
          (c.weekday === slot.weekday && c.period === slot.period)
        );
        skeleton.push({
          course_code: code,
          course_name: courseName,
          weekday: slot.weekday,
          period: slot.period,
          ...sharedMeta,
          ...(matchingConfig?.faculty_room ? { faculty_room: matchingConfig.faculty_room } : {}),
        });
      }
    } else {
      const intensiveKey = `${code}:intensive`;
      if (seenSlotKeys.has(intensiveKey)) continue;
      seenSlotKeys.add(intensiveKey);
      skeleton.push({
        course_code: code,
        course_name: courseName,
        intensive: true,
        ...sharedMeta,
        ...(primaryConfig?.faculty_room ? { faculty_room: primaryConfig.faculty_room } : {}),
      });
    }
  }

  for (const supplement of supplementConfiguredCourses(configured, mappings, seenCodes)) {
    skeleton.push(supplement);
  }

  return skeleton;
}

async function resolveTimetableSyllabus(entry, { year, term, cacheDir, ...facultyOpts }) {
  const faculty = syllabusFaculty(entry, facultyOpts);
  const search = await catalogSearch({ year, code: entry.course_code, cacheDir });
  const matches = (search.rows ?? []).filter(row =>
    row.course_code === entry.course_code && (row.term === term || row.term === "full_year")
  );
  const warning = catalogWarning(search);
  const ambiguous = matches.length > 1 || Boolean(search.truncated) ||
    (!warning && matches.length === 1 && catalogIdentityConflict(entry, matches[0], facultyOpts));
  const error = search.error ?? search.parse_error ??
    (warning && !ambiguous ? "Incomplete catalog results. Cannot verify a unique class." : null);
  let resolved = null;
  if (search.error && entry.syllabus_id && faculty) {
    resolved = { ...entry, syllabus_faculty: faculty };
  } else if (!error && !ambiguous && matches.length === 1) {
    resolved = matches[0];
  } else {
    return { url: null, syllabus: { dates: [], ...(error ? { error } : {}) }, ambiguous, warning };
  }

  const url = syllabusUrl(year, resolved);
  const syllabus = await readSyllabus(url, resolved, year, cacheDir, term);
  const fallbackWarning = search.error
    ? {
        code: "SYLLABUS_CATALOG_UNAVAILABLE",
        fallback: "timetable",
        message: "Official syllabus catalog was unavailable; using configured timetable syllabus ID.",
      }
    : null;
  return { url, syllabus, ambiguous: false, warning: fallbackWarning };
}

export async function getTimetable({ date = tokyoDate(), cacheDir, courseMapPath, timetablePath, facultyCode, listCourses, env, runtimeConfig, profileDir, port, headed, pythonBin } = {}) {
  cacheDir = resolveCacheDir("syllabus", { cacheDir, env, runtimeConfig });
  requireDate(date, "date");
  const { year, term } = validatePeriod({}, date);
  const config = await readTimetableConfig({ timetablePath, env });
  const samePeriod = config.year === year && config.term === term;
  const configured = samePeriod ? (config.classes ?? []) : [];
  const loadedMappings = (samePeriod || courseMapPath)
    ? loadOptionalCourseMappings(courseMapPath, { env, runtimeConfig })
    : [];
  const mappings = samePeriod ? loadedMappings : [];
  const overrides = config.overrides ?? [];
  const weekday = new Date(date).getUTCDay();

  /** @type {Array<{code: string, message?: string, course_code?: string, fallback?: string, failed_rows?: number, total?: number}>} */
  const warnings = [];
  let inTerm = true;
  let noClasses = false;
  let makeup = false;
  let makeupSlots = [];
  let status = "unconfirmed";
  let calendarUrl = null;

  if (samePeriod && config.calendar) {
    const { calendar } = config;
    calendarUrl = calendar.url ?? null;
    const periods = calendar.periods ?? [];
    inTerm = !periods.length || periods.some(([from, to]) => date >= from && date <= to);
    noClasses = (calendar.no_classes ?? []).includes(date);
    makeup = (calendar.makeup_days ?? []).includes(date);
    makeupSlots = makeup ? (calendar.makeup_classes ?? []).filter(slot => slot.date === date) : [];
    status = !inTerm ? "outside_regular_term" : noClasses ? "no_classes" :
      makeup ? (makeupSlots.length ? "makeup_scheduled" : "makeup_unconfirmed") :
        (calendar.classes_on_holidays ?? []).includes(date) ? "classes_on_holiday" : "regular";
  } else {
    warnings.push({
      code: "CALENDAR_UNCONFIGURED",
      message: `No academic calendar is configured for ${year} ${term}; showing weekly timetable slots with unconfirmed term status.`,
    });
  }

  const roster = await readWebClassRoster({ year, term, cacheDir, listCourses, env, runtimeConfig, profileDir, port, headed, pythonBin });
  warnings.push(...rosterWarnings(roster));
  const hasUsableSchedule = Boolean(
    !roster.error &&
    roster.entries?.length &&
    (roster.timetable_parsed || roster.slots_source === "name")
  );

  let scheduleSource;
  let skeleton;
  if (hasUsableSchedule) {
    scheduleSource = "webclass";
    skeleton = buildDynamicSkeleton(roster.entries, { configured, mappings, samePeriod });
  } else {
    const warningCode = roster.error ? "WEBCLASS_UNAVAILABLE" :
      roster.warning ?? (roster.entries?.length ? "WEBCLASS_TIMETABLE_UNPARSED" : "WEBCLASS_UNAVAILABLE");
    if (!configured.length) {
      throw new UniversityFetchError(
        warningCode,
        "Could not load WebClass timetable and no matching config/timetable.json fallback exists for this period.",
        { warnings: rosterWarnings(roster) }
      );
    }
    scheduleSource = "timetable_fallback";
    skeleton = configured;
    warnings.push({
      code: warningCode,
      fallback: "timetable",
      message: warningCode === "WEBCLASS_TIMETABLE_UNPARSED"
        ? "WebClass の時間割表から曜日・時限を取得できなかったため config/timetable.json にフォールバックしました。"
        : "WebClass の登録授業を取得できなかったため config/timetable.json にフォールバックしました。",
    });
  }

  const relevant = skeleton.filter(entry => entry.intensive ||
    (inTerm && !noClasses && (entry.weekday === weekday ||
      makeupSlots.some(slot => slot.course_code === entry.course_code))));

  const findOverride = (courseCode, period) => overrides.findLast(o =>
    o.course_code === courseCode &&
    o.weekday === weekday &&
    o.period === period &&
    date >= o.from &&
    (o.to ? date <= o.to : samePeriod)
  );

  const checked = await Promise.all(relevant.map(async entry => {
    const { url, syllabus, ambiguous, warning } = await resolveTimetableSyllabus(entry, { year, term, cacheDir, timetableConfig: config, facultyCode, env, runtimeConfig });
    const override = findOverride(entry.course_code, entry.period);
    const delegated = !syllabus.room && /時間割等で確認/.test(syllabus.classroom ?? "");
    const facultyRoom = (delegated || !url) ? entry.faculty_room : null;
    const room = override?.room ?? syllabus.room ?? facultyRoom ?? null;
    return {
      course_code: entry.course_code, course_name: entry.course_name, period: entry.period ?? null,
      room, room_source: override ? "override" : syllabus.room ? "syllabus" : facultyRoom ? "faculty_timetable" : "unconfirmed",
      syllabus_url: url, syllabus_classroom: syllabus.classroom ?? null, syllabus_cache: syllabus.cache ?? null,
      syllabus_error: syllabus.error ?? null,
      ...(facultyRoom && samePeriod && config.faculty_timetable_url ? { faculty_timetable_url: config.faculty_timetable_url } : {}),
      ...(override ? { room_override: override } : {}),
      ...(entry.intensive ? { scheduled_dates: syllabus.dates } : {}),
      class_status: entry.intensive ? "syllabus_date" : makeup ? "verify_makeup" : "scheduled",
      ...(makeup && !entry.intensive ? { usual_weekday: entry.weekday } : {}),
      ...(warning ? { _catalog_warning: warning } : {}),
      ...(ambiguous ? { _syllabus_ambiguous: true } : {}),
    };
  }));

  const publicEntry = ({ _syllabus_ambiguous, _catalog_warning, ...entry }) => entry;
  const classes = checked.filter(entry => entry.scheduled_dates ? entry.scheduled_dates.includes(date) :
    entry.class_status !== "verify_makeup");
  const sortedClasses = entries => entries.sort((a, b) => (a.period ?? Infinity) - (b.period ?? Infinity));
  const confirmedMakeups = makeup && inTerm && !noClasses ? makeupSlots.flatMap(slot => {
    const info = checked.find(entry => entry.course_code === slot.course_code && !entry.scheduled_dates);
    if (!info) return [];
    const override = findOverride(slot.course_code, slot.period);
    return [{
      ...publicEntry(info), period: slot.period, room: override?.room ?? slot.room ?? null,
      room_source: override ? "override" : slot.room ? "makeup_config" : "unconfirmed",
      room_override: override ?? null, class_status: "makeup_confirmed",
    }];
  }) : [];
  const confirmedCourses = new Set(confirmedMakeups.map(entry => entry.course_code));

  for (const entry of checked) {
    if (entry._catalog_warning) warnings.push({ course_code: entry.course_code, ...entry._catalog_warning });
    if (entry.syllabus_error) {
      warnings.push({
        course_code: entry.course_code, code: "SYLLABUS_UNAVAILABLE", message: entry.syllabus_error,
      });
    } else if (entry._syllabus_ambiguous) {
      warnings.push({
        course_code: entry.course_code, code: "SYLLABUS_AMBIGUOUS",
        message: "The catalog did not uniquely confirm the configured course identity.",
      });
    }
  }

  return {
    ok: true, date, timezone: "Asia/Tokyo", weekday,
    schedule_source: scheduleSource,
    schedule_cache: roster.cache ?? null,
    calendar: { status, url: calendarUrl, individual_cancellations: "unconfirmed" },
    classes: sortedClasses([...classes.filter(entry => !confirmedCourses.has(entry.course_code)).map(publicEntry), ...confirmedMakeups]),
    unconfirmed_regular_slots: sortedClasses(checked.filter(entry => entry.class_status === "verify_makeup" &&
      entry.usual_weekday === weekday && !confirmedCourses.has(entry.course_code)).map(publicEntry)),
    intensive_unconfirmed: checked.filter(entry => entry.scheduled_dates?.length === 0).map(publicEntry),
    warnings,
  };
}