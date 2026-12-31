import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRIEF_SECTIONS, getBrief } from "../src/layers/brief.mjs";
import { UniversityFetchError } from "../src/core/schema.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIEF_SOURCE_PATH = path.resolve(HERE, "../src/layers/brief.mjs");
const FIXED_NOW = new Date("2026-12-31T01:00:00.000Z"); // 2026-12-31 10:00 JST
const FIXED_TODAY = "2026-12-31";
const BASE_ARGS = Object.freeze({
  env: { HOME: "/home/tester" },
  runtimeConfig: { default_faculty_code: "AK" },
});

function makeTimetableResult(overrides = {}) {
  return {
    ok: true,
    date: FIXED_TODAY,
    timezone: "Asia/Tokyo",
    weekday: 4,
    schedule_source: "webclass",
    calendar: {
      status: "regular",
      url: "https://example.invalid/calendar",
      individual_cancellations: "unconfirmed",
    },
    classes: [
      {
        course_code: "A1234",
        course_name: "合成科目1",
        period: 1,
        room: "合成101",
        room_source: "syllabus",
        class_status: "scheduled",
      },
      {
        course_code: "B5678",
        course_name: "合成科目2",
        period: 2,
        room: "合成102",
        room_source: "syllabus",
        class_status: "scheduled",
      },
    ],
    unconfirmed_regular_slots: [],
    intensive_unconfirmed: [],
    warnings: [],
    ...overrides,
  };
}

function makeDueResult(overrides = {}) {
  const item = (suffix) => ({
    item_id: `wc:A1234:${suffix}`,
    source: "webclass",
    course_code: "A1234",
    course_name: "合成科目1",
    title: `合成課題-${suffix}`,
    due_at: "2026-12-31T23:59:00+09:00",
  });
  return {
    ok: true,
    timezone: "Asia/Tokyo",
    today: FIXED_TODAY,
    from: FIXED_TODAY,
    to: "2027-01-07",
    year: 2026,
    term: "fall",
    by_deadline: {
      overdue: [item("overdue")],
      today: [item("today")],
      tomorrow: [item("tomorrow")],
      within_7_days: [item("within1"), item("within2")],
      later: [item("later")],
    },
    by_course: {},
    candidates: [
      { item_id: "wc:A1234:candidate1", due_at: "2026-12-30" },
      { item_id: "wc:A1234:candidate2", due_at: "2027-01-02" },
    ],
    coverage: [{ source: "webclass", course_code: "A1234", listed: true, complete: true }],
    warnings: [],
    metrics: { duration_ms: 12 },
    next_steps: [{ id: "should_not_duplicate" }],
    ...overrides,
  };
}

function makeHoppiiResult(overrides = {}) {
  return {
    ok: true,
    source: "all",
    fetched_at: "2026-12-31T01:00:00.000Z",
    counts: {
      total: 4,
      messages: 3,
      bulletin: 1,
      unread_messages: 3,
      unknown_read_messages: 0,
      unread_bulletin: 1,
      unknown_read_bulletin: 0,
    },
    coverage: [
      { source: "messages", status: "ok" },
      { source: "bulletin", status: "ok" },
    ],
    total_count: 10,
    truncated: true,
    items: [
      {
        item_id: "hoppii-msg-1",
        source: "messages",
        title: "合成メッセージ1",
        is_read: false,
        url: "https://example.invalid/messages?id=1",
      },
      { item_id: "hoppii-msg-2", source: "messages", title: "合成メッセージ2", is_read: false },
      { item_id: "hoppii-msg-3", source: "messages", title: "合成メッセージ3", is_read: false },
      { item_id: "hoppii-bulletin-1", source: "bulletin", title: "合成掲示1", is_read: false },
    ],
    warnings: [],
    ...overrides,
  };
}

function makeNewsResult(overrides = {}) {
  return {
    ok: true,
    faculty: "情報科学部",
    audience: "all",
    count: 2,
    total: 3,
    truncated: true,
    items: [
      {
        item_id: `faculty-news:${"a".repeat(64)}`,
        title: "合成ニュース1",
        date: "2026-12-30",
        url: "https://example.invalid/news/1",
      },
      {
        item_id: `faculty-news:${"b".repeat(64)}`,
        title: "合成ニュース2",
        date: "2026-12-29",
        url: "https://example.invalid/news/2",
      },
    ],
    warnings: [],
    cache: {},
    fetched_at: {},
    ...overrides,
  };
}

function makeDeps(handlers = {}) {
  const calls = { timetable: [], due: [], dueOptions: [], hoppii: [], news: [], timetableConfig: [] };
  const deps = {
    getTimetable: async (args) => {
      calls.timetable.push(args);
      return handlers.getTimetable ? handlers.getTimetable(args) : makeTimetableResult();
    },
    getDueItems: async (args, options) => {
      calls.due.push(args);
      calls.dueOptions.push(options);
      return handlers.getDueItems ? handlers.getDueItems(args, options) : makeDueResult();
    },
    listHoppiiItems: async (args) => {
      calls.hoppii.push(args);
      return handlers.listHoppiiItems ? handlers.listHoppiiItems(args) : makeHoppiiResult();
    },
    listFacultyNews: async (args) => {
      calls.news.push(args);
      return handlers.listFacultyNews ? handlers.listFacultyNews(args) : makeNewsResult();
    },
    readTimetableConfig: async (args) => {
      calls.timetableConfig.push(args);
      return handlers.readTimetableConfig
        ? handlers.readTimetableConfig(args)
        : { classes: [], overrides: [] };
    },
    now: handlers.now ?? (() => FIXED_NOW),
  };
  return { deps, calls };
}

function totalCalls(calls) {
  return Object.entries(calls)
    .filter(([key]) => key !== "dueOptions")
    .reduce((sum, [, entries]) => sum + entries.length, 0);
}

test("BRIEF_SECTIONS is frozen in canonical order", () => {
  assert.deepEqual([...BRIEF_SECTIONS], ["timetable", "due", "hoppii", "faculty_news"]);
  assert.equal(Object.isFrozen(BRIEF_SECTIONS), true);
});

test("brief.mjs is read-only for Hoppii and never fetches items", () => {
  const source = fs.readFileSync(BRIEF_SOURCE_PATH, "utf8");
  assert.doesNotMatch(source, /\bgetHoppiiItem\b/);
  assert.doesNotMatch(source, /\bfetchItems\b/);
  assert.doesNotMatch(source, /\bmarkItemRead/);
  assert.doesNotMatch(source, /\binvalidateCachedLists\b/);
  assert.match(source, /import \{ listHoppiiItems \} from "\.\/hoppii\.mjs";/);
});

test("returns all four sections with consistent summary and Gmail next-step guidance", async () => {
  const { deps, calls } = makeDeps();
  const result = await getBrief({ ...BASE_ARGS }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(result.date, FIXED_TODAY);
  assert.equal(result.timezone, "Asia/Tokyo");
  assert.deepEqual(result.included_sections, [...BRIEF_SECTIONS]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.summary, {
    classes_today: 2,
    due_overdue: 1,
    due_today: 1,
    due_tomorrow: 1,
    due_within_7_days: 2,
    due_candidates: 2,
    hoppii_unread_messages: 3,
    hoppii_unread_bulletin: 1,
    faculty_news_count: 2,
    sections_ok: 4,
    sections_partial: 0,
    sections_failed: 0,
    sections_skipped: 0,
  });

  assert.equal(result.sections.timetable.status, "ok");
  assert.equal(result.sections.timetable.date, FIXED_TODAY);
  assert.equal(result.sections.timetable.schedule_source, "webclass");
  assert.equal(result.sections.timetable.calendar.status, "regular");
  assert.equal(result.sections.timetable.classes.length, 2);
  assert.deepEqual(result.sections.timetable.unconfirmed_regular_slots, []);
  assert.deepEqual(result.sections.timetable.intensive_unconfirmed, []);

  assert.equal(result.sections.due.status, "ok");
  assert.equal(result.sections.due.from, FIXED_TODAY);
  assert.equal(result.sections.due.to, "2027-01-07");
  assert.deepEqual(result.sections.due.counts, {
    overdue: 1,
    today: 1,
    tomorrow: 1,
    within_7_days: 2,
    later: 1,
    candidates: 2,
  });
  assert.equal(result.sections.due.by_deadline.overdue.length, 1);
  assert.equal(result.sections.due.candidates.length, 2);
  assert.equal("next_steps" in result.sections.due, false);
  assert.equal("metrics" in result.sections.due, false);

  assert.equal(result.sections.hoppii.status, "ok");
  assert.equal(result.sections.hoppii.unread_only, true);
  assert.deepEqual(result.sections.hoppii.counts, makeHoppiiResult().counts);
  assert.equal(result.sections.hoppii.total_count, 10);
  assert.equal(result.sections.hoppii.truncated, true);
  assert.equal(result.sections.hoppii.items.length, 4);

  assert.equal(result.sections.faculty_news.status, "ok");
  assert.equal(result.sections.faculty_news.faculty, "情報科学部");
  assert.equal(result.sections.faculty_news.audience, "all");
  assert.equal(result.sections.faculty_news.count, 2);
  assert.equal(result.sections.faculty_news.total, 3);
  assert.equal(result.sections.faculty_news.truncated, true);
  assert.equal(result.sections.faculty_news.items.length, 2);

  assert.ok(Array.isArray(result.next_steps));
  const gmailStep = result.next_steps.find((step) => step.id === "check_university_email");
  assert.ok(gmailStep, "expected the built-in Gmail external-check next step");
  assert.equal(gmailStep.channel, "gmail");
  assert.match(gmailStep.message, /Gmail/);

  assert.equal(calls.timetable.length, 1);
  assert.equal(calls.timetable[0].date, FIXED_TODAY);
  assert.equal(calls.due.length, 1);
  assert.equal(calls.due[0].from, FIXED_TODAY);
  assert.equal(calls.due[0].to, "2027-01-07");
  assert.equal(calls.due[0].source, "all");
  assert.equal(calls.due[0].include_body, true);
  assert.equal(calls.hoppii.length, 1);
  assert.equal(calls.hoppii[0].source, "all");
  assert.equal(calls.hoppii[0].unread_only, true);
  assert.equal(calls.hoppii[0].limit, 20);
  assert.equal(calls.hoppii[0].refresh, false);
  assert.equal(calls.news.length, 1);
  assert.equal(calls.news[0].faculty, "情報科学部");
  assert.equal(calls.news[0].audience, "all");
  assert.equal(calls.news[0].max_items, 10);
  assert.equal(calls.news[0].refresh, false);

  assert.equal(typeof result.timings_ms.total_ms, "number");
  assert.deepEqual(Object.keys(result.timings_ms.sections), [...BRIEF_SECTIONS]);
  for (const ms of Object.values(result.timings_ms.sections)) {
    assert.equal(typeof ms, "number");
    assert.ok(ms >= 0);
  }
});

test("defaults date from tokyoDate(now()) when date is omitted", async () => {
  const { deps, calls } = makeDeps();
  const result = await getBrief(
    { ...BASE_ARGS, include: ["timetable"] },
    { ...deps, now: () => new Date("2026-05-05T16:30:00.000Z") } // 2026-05-06 01:30 JST
  );
  assert.equal(result.date, "2026-05-06");
  assert.equal(calls.timetable[0].date, "2026-05-06");
});

test("partial failure: due VPN_UNAVAILABLE keeps other sections and reports partial", async () => {
  const vpnError = new UniversityFetchError(
    "VPN_UNAVAILABLE",
    "Moodle is unreachable. Connect to the campus network or VPN.",
    {
      reason: "vpn_required",
      vpn_mode: "helper",
      moodle_host: "moodle.example.invalid",
      remediation: "Connect to the campus network or VPN, then retry.",
    }
  );
  const { deps } = makeDeps({
    getDueItems: () => {
      throw vpnError;
    },
  });
  const result = await getBrief({ ...BASE_ARGS }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.equal(result.sections.timetable.status, "ok");
  assert.equal(result.sections.hoppii.status, "ok");
  assert.equal(result.sections.faculty_news.status, "ok");
  assert.equal(result.sections.due.status, "failed");
  assert.equal(result.sections.due.error.code, "VPN_UNAVAILABLE");
  assert.equal(result.sections.due.error.reason, "vpn_required");
  assert.equal(result.sections.due.error.vpn_mode, "helper");
  assert.equal(result.sections.due.error.moodle_host, "moodle.example.invalid");
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].section, "due");
  assert.equal(result.errors[0].code, "VPN_UNAVAILABLE");
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].section, "due");
  assert.equal(result.warnings[0].code, "VPN_UNAVAILABLE");
  assert.equal(result.summary.sections_ok, 3);
  assert.equal(result.summary.sections_failed, 1);
  assert.equal(result.summary.sections_skipped, 0);
  assert.equal(result.summary.due_overdue, 0);
});

test("partial failure: hoppii SESSION_REQUIRED is sanitized", async () => {
  const leakedError = new Error(
    "Hoppii session required password=supersecret token=tok123 https://user:TEST_ONLY@example.test/login"
  );
  leakedError.code = "SESSION_REQUIRED";
  const { deps } = makeDeps({
    listHoppiiItems: () => {
      throw leakedError;
    },
  });
  const result = await getBrief({ ...BASE_ARGS }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.equal(result.sections.hoppii.status, "failed");
  assert.equal(result.sections.hoppii.error.code, "SESSION_REQUIRED");
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].section, "hoppii");
  assert.equal(result.errors[0].code, "SESSION_REQUIRED");
  assert.equal(result.warnings[0].section, "hoppii");
  const serialized = JSON.stringify(result);
  for (const secret of ["supersecret", "tok123", "TEST_ONLY"]) {
    assert.equal(serialized.includes(secret), false, `leaked secret: ${secret}`);
  }
  assert.equal(result.summary.sections_ok, 3);
  assert.equal(result.summary.sections_failed, 1);
  assert.equal(result.summary.hoppii_unread_messages, 0);
});

test("hoppii items, coverage, and warnings are sanitized at the section boundary", async () => {
  const { deps } = makeDeps({
    listHoppiiItems: () =>
      makeHoppiiResult({
        items: [
          {
            item_id: "hoppii-msg-1",
            source: "messages",
            title: "合成タイトル password=hidden-title",
            url: "https://example.invalid/item?token=abc123secret&view=1",
            body_preview: "合成本文 https://user:TEST_ONLY@example.test/x",
          },
        ],
        warnings: [
          {
            code: "HOPPII_CACHE_UNAVAILABLE",
            message: "cache warning password=hidden-warning https://user:TEST_ONLY@example.test/x",
          },
        ],
      }),
  });
  const result = await getBrief({ ...BASE_ARGS, include: ["hoppii"] }, deps);
  const serialized = JSON.stringify(result.sections.hoppii);
  for (const secret of ["abc123secret", "hidden-title", "hidden-warning", "TEST_ONLY"]) {
    assert.equal(serialized.includes(secret), false, `leaked secret: ${secret}`);
  }
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
});

test("all included sections failing does not throw and records every error", async () => {
  const { deps } = makeDeps({
    getTimetable: () => {
      throw new UniversityFetchError("WEBCLASS_UNAVAILABLE", "Synthetic timetable failure.");
    },
    getDueItems: () => {
      throw new UniversityFetchError("SESSION_REQUIRED", "Synthetic due failure.");
    },
    listHoppiiItems: () => {
      throw new UniversityFetchError("SOURCE_ERROR", "Synthetic hoppii failure.");
    },
    listFacultyNews: () => {
      throw new UniversityFetchError("FACULTY_NEWS_UNAVAILABLE", "Synthetic news failure.");
    },
  });
  const result = await getBrief({ ...BASE_ARGS, include: ["faculty_news"] }, deps);
  // Only faculty_news was included; it fails independently.
  assert.equal(result.ok, false);
  assert.equal(result.partial, false);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].section, "faculty_news");
  assert.equal(result.sections.faculty_news.status, "failed");

  const all = makeDeps({
    getTimetable: () => {
      throw new UniversityFetchError("WEBCLASS_UNAVAILABLE", "Synthetic timetable failure.");
    },
    getDueItems: () => {
      throw new UniversityFetchError("SESSION_REQUIRED", "Synthetic due failure.");
    },
    listHoppiiItems: () => {
      throw new UniversityFetchError("SOURCE_ERROR", "Synthetic hoppii failure.");
    },
    listFacultyNews: () => {
      throw new UniversityFetchError("FACULTY_NEWS_UNAVAILABLE", "Synthetic news failure.");
    },
  });
  const allResult = await getBrief({ ...BASE_ARGS }, all.deps);
  assert.equal(allResult.ok, false);
  assert.equal(allResult.partial, false);
  assert.deepEqual(allResult.errors.map((entry) => entry.section), [...BRIEF_SECTIONS]);
  assert.deepEqual(allResult.errors.map((entry) => entry.code), [
    "WEBCLASS_UNAVAILABLE",
    "SESSION_REQUIRED",
    "SOURCE_ERROR",
    "FACULTY_NEWS_UNAVAILABLE",
  ]);
  assert.equal(allResult.warnings.length, 4);
  for (const section of BRIEF_SECTIONS) {
    assert.equal(allResult.sections[section].status, "failed");
  }
  assert.equal(allResult.summary.sections_failed, 4);
});

test("section status becomes partial for timetable, due, hoppii, and faculty_news warnings", async () => {
  {
    const { deps } = makeDeps({
      getTimetable: () => makeTimetableResult({ warnings: [{ code: "WEBCLASS_TIMETABLE_UNPARSED" }] }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["timetable"] }, deps);
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.sections.timetable.status, "partial");
    assert.equal(result.summary.sections_partial, 1);
  }
  {
    const { deps } = makeDeps({
      getTimetable: () => makeTimetableResult({ warnings: [{ code: "SYLLABUS_UNAVAILABLE" }] }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["timetable"] }, deps);
    assert.equal(result.sections.timetable.status, "partial");
  }
  {
    const { deps } = makeDeps({
      getTimetable: () => makeTimetableResult({ warnings: [{ code: "WEBCLASS_UNAVAILABLE" }] }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["timetable"] }, deps);
    assert.equal(result.sections.timetable.status, "partial");
  }
  for (const code of ["WEBCLASS_ROSTER_PARTIAL", "SYLLABUS_CATALOG_UNAVAILABLE", "SYLLABUS_AMBIGUOUS"]) {
    const { deps } = makeDeps({
      getTimetable: () => makeTimetableResult({ warnings: [{ code }] }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["timetable"] }, deps);
    assert.equal(result.ok, true, code);
    assert.equal(result.partial, true, code);
    assert.equal(result.sections.timetable.status, "partial", code);
  }
  for (const code of ["MOODLE_AJAX_COURSE_LIST_FALLBACK", "WEBCLASS_NOTICES_PARTIAL", "LEDGER_READ_ERROR"]) {
    const { deps } = makeDeps({
      getDueItems: () => makeDueResult({ warnings: [{ code, message: "synthetic warning" }] }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["due"] }, deps);
    assert.equal(result.ok, true, code);
    assert.equal(result.partial, true, code);
    assert.equal(result.sections.due.status, "partial", code);
  }
  {
    const { deps } = makeDeps({
      getDueItems: () =>
        makeDueResult({
          coverage: [{ source: "webclass", course_code: "A1234", listed: false, complete: false }],
        }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["due"] }, deps);
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.sections.due.status, "partial");
    assert.equal(result.summary.sections_partial, 1);
  }
  {
    const { deps } = makeDeps({
      getDueItems: () =>
        makeDueResult({
          coverage: [{ source: "moodle", course_code: "B5678", listed: true, complete: false }],
        }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["due"] }, deps);
    assert.equal(result.sections.due.status, "partial");
  }
  {
    const { deps } = makeDeps({
      listHoppiiItems: () =>
        makeHoppiiResult({
          coverage: [
            { source: "messages", status: "ok" },
            { source: "bulletin", status: "partial" },
          ],
        }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["hoppii"] }, deps);
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.sections.hoppii.status, "partial");
    assert.equal(result.summary.sections_partial, 1);
  }
  {
    const { deps } = makeDeps({
      listHoppiiItems: () =>
        makeHoppiiResult({
          coverage: [
            { source: "messages", status: "ok" },
            { source: "bulletin", status: "failed" },
          ],
        }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["hoppii"] }, deps);
    assert.equal(result.sections.hoppii.status, "partial");
  }
  {
    const { deps } = makeDeps({
      listFacultyNews: () => makeNewsResult({ partial: true, warnings: [{ code: "FACULTY_NEWS_PARTIAL" }] }),
    });
    const result = await getBrief(
      { ...BASE_ARGS, include: ["faculty_news"], faculty: "情報科学部" },
      deps
    );
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.sections.faculty_news.status, "partial");
    assert.equal(result.summary.sections_partial, 1);
  }
});

test("timetable fallback and auth/browser warnings mark timetable partial", async () => {
  for (const code of [
    "SESSION_REQUIRED",
    "AUTH_CIRCUIT_OPEN",
    "BROWSER_CONNECTION_ERROR",
    "SAFETY_VIOLATION",
    "SYLLABUS_PARTIAL",
  ]) {
    const { deps } = makeDeps({
      getTimetable: () => makeTimetableResult({ warnings: [{ code }] }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["timetable"] }, deps);
    assert.equal(result.ok, true, code);
    assert.equal(result.partial, true, code);
    assert.equal(result.sections.timetable.status, "partial", code);
  }
  {
    const { deps } = makeDeps({
      getTimetable: () => makeTimetableResult({ schedule_source: "timetable_fallback", warnings: [] }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["timetable"] }, deps);
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.sections.timetable.status, "partial");
    assert.equal(result.sections.timetable.schedule_source, "timetable_fallback");
  }
});

test("due warnings for empty URLs, missing codes, and ledger body errors mark due partial", async () => {
  for (const code of ["WEBCLASS_COURSE_URL_EMPTY", "WEBCLASS_COURSE_CODE_MISSING", "LEDGER_BODY_READ_ERROR"]) {
    const { deps } = makeDeps({
      getDueItems: () => makeDueResult({ warnings: [{ code, message: "synthetic warning" }] }),
    });
    const result = await getBrief({ ...BASE_ARGS, include: ["due"] }, deps);
    assert.equal(result.ok, true, code);
    assert.equal(result.partial, true, code);
    assert.equal(result.sections.due.status, "partial", code);
  }
});

test("explicit future date aligns due reference now so target-date deadlines are due_today", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-brief-due-date-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, "config");
  fs.mkdirSync(configDir, { recursive: true });
  const runtimePath = path.join(configDir, "runtime.json");
  fs.writeFileSync(runtimePath, "{}");
  const env = {
    HOME: path.join(dir, "home"),
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(dir, "cache"),
    UNIVERSITY_FETCH_RUNTIME_CONFIG: runtimePath,
  };
  const courseSitesPath = path.join(dir, "course-sites.json");
  fs.writeFileSync(courseSitesPath, JSON.stringify({
    courses: [{
      course_code: "C1023",
      course_name: "模擬講義入門",
      course_url: "https://materials.example.test/sample-course/",
      parser: "logic-schedule",
    }],
  }));
  const courseMapPath = path.join(dir, "course-folders.json");
  fs.writeFileSync(courseMapPath, JSON.stringify({
    version: 1,
    base_dir: path.join(dir, "materials"),
    courses: [],
  }));
  t.mock.method(globalThis, "fetch", async () => new Response(
    "<table><tr><th>回</th><th>テーマ</th><th>内容</th><th>提出期限</th><th>スライド</th></tr>" +
    '<tr><td>1 (2026/12/31)</td><td>レポート</td><td>説明</td><td>2027/01/01</td><td><a href="./1.pdf">PDF</a></td></tr></table>'
  ));
  const result = await getBrief({
    include: ["due"],
    date: "2027-01-01",
    days: 0,
    source: "site",
    courseSitesPath,
    courseMapPath,
    manifestPath: path.join(dir, "manifest.json"),
    env,
  }, { now: () => FIXED_NOW });
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(result.sections.due.by_deadline.today.length, 1);
  assert.equal(result.sections.due.by_deadline.today[0].due_at, "2027-01-01");
  assert.equal(result.sections.due.by_deadline.tomorrow.length, 0);
  assert.equal(result.summary.due_today, 1);
  assert.equal(result.summary.due_tomorrow, 0);
});

test("default current-time due reference keeps same-day timed deadlines overdue", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-brief-due-now-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, "config");
  fs.mkdirSync(configDir, { recursive: true });
  const runtimePath = path.join(configDir, "runtime.json");
  fs.writeFileSync(runtimePath, "{}");
  const env = {
    HOME: path.join(dir, "home"),
    UNIVERSITY_FETCH_CONFIG_DIR: configDir,
    UNIVERSITY_FETCH_CACHE_DIR: path.join(dir, "cache"),
    UNIVERSITY_FETCH_RUNTIME_CONFIG: runtimePath,
  };
  const courseSitesPath = path.join(dir, "course-sites.json");
  fs.writeFileSync(courseSitesPath, JSON.stringify({
    courses: [{
      course_code: "C1023",
      course_name: "模擬講義入門",
      course_url: "https://materials.example.test/sample-course/",
      parser: "logic-schedule",
    }],
  }));
  const courseMapPath = path.join(dir, "course-folders.json");
  fs.writeFileSync(courseMapPath, JSON.stringify({
    version: 1,
    base_dir: path.join(dir, "materials"),
    courses: [],
  }));
  t.mock.method(globalThis, "fetch", async () => new Response(
    "<table><tr><th>回</th><th>テーマ</th><th>内容</th><th>提出期限</th><th>スライド</th></tr>" +
    '<tr><td>1 (2026/12/31)</td><td>レポート</td><td>説明</td><td>2026/12/31 09:30</td><td><a href="./1.pdf">PDF</a></td></tr></table>'
  ));
  for (const date of [undefined, "2026-12-31"]) {
    const result = await getBrief({
      include: ["due"],
      ...(date === undefined ? {} : { date }),
      days: 0,
      source: "site",
      courseSitesPath,
      courseMapPath,
      manifestPath: path.join(dir, "manifest.json"),
      env,
    }, { now: () => FIXED_NOW });
    assert.equal(result.ok, true);
    assert.equal(result.sections.due.by_deadline.overdue.length, 1, String(date));
    assert.equal(result.sections.due.by_deadline.overdue[0].due_at, "2026-12-31T09:30:00+09:00");
    assert.equal(result.summary.due_overdue, 1);
    assert.equal(result.summary.due_today, 0);
  }
});

test("hoppii unread summary prefers coverage unread_count over truncated counts", async () => {
  for (const unreadOnly of [true, false]) {
    const { deps } = makeDeps({
      listHoppiiItems: () => makeHoppiiResult({
        counts: {
          total: 20,
          messages: 20,
          bulletin: 0,
          unread_messages: 20,
          unread_bulletin: 0,
          unknown_read_messages: 0,
          unknown_read_bulletin: 0,
        },
        coverage: [
          { source: "messages", status: "ok", unread_count: 20 },
          { source: "bulletin", status: "ok", unread_count: 5 },
        ],
      }),
    });
    const result = await getBrief(
      { ...BASE_ARGS, include: ["hoppii"], hoppii_limit: 20, unread_only: unreadOnly },
      deps
    );
    assert.equal(result.ok, true);
    assert.equal(result.partial, false);
    assert.equal(result.summary.hoppii_unread_messages, 20);
    assert.equal(result.summary.hoppii_unread_bulletin, 5);
    assert.deepEqual(result.sections.hoppii.unread_totals, { messages: 20, bulletin: 5 });
    assert.equal(result.sections.hoppii.counts.unread_bulletin, 0);
    assert.equal(result.sections.hoppii.unread_only, unreadOnly);
  }
  const fallback = await getBrief({ ...BASE_ARGS, include: ["hoppii"] }, makeDeps().deps);
  assert.equal(fallback.summary.hoppii_unread_messages, 3);
  assert.equal(fallback.summary.hoppii_unread_bulletin, 1);
  assert.deepEqual(fallback.sections.hoppii.unread_totals, { messages: 3, bulletin: 1 });
});

test("failed section retains sanitized details warnings, coverage, and errors", async () => {
  const detailedError = new UniversityFetchError(
    "NO_COURSES_READ",
    "No matching course could be read.",
    {
      warnings: [
        { source: "webclass", code: "SESSION_REQUIRED", message: "WebClass login required token=hidden-detail-token" },
        { source: "moodle", code: "VPN_UNAVAILABLE", message: "Moodle VPN required" },
      ],
      coverage: [
        { source: "webclass", listed: false, complete: false, status: "failed" },
        { source: "moodle", listed: false, complete: false, status: "failed" },
      ],
      errors: [
        { source: "webclass", code: "SESSION_REQUIRED" },
        { source: "moodle", code: "VPN_UNAVAILABLE" },
      ],
    }
  );
  const { deps } = makeDeps({
    getDueItems: () => {
      throw detailedError;
    },
  });
  const result = await getBrief({ ...BASE_ARGS, include: ["due"] }, deps);
  assert.equal(result.ok, false);
  assert.equal(result.partial, false);
  assert.equal(result.sections.due.status, "failed");
  assert.equal(result.sections.due.error.code, "NO_COURSES_READ");
  assert.deepEqual(
    result.sections.due.warnings.map((warning) => [warning.source, warning.code]),
    [["webclass", "SESSION_REQUIRED"], ["moodle", "VPN_UNAVAILABLE"]]
  );
  assert.equal(result.sections.due.coverage.length, 2);
  assert.equal(result.sections.due.errors.length, 2);
  assert.equal(result.sections.due.error.warnings.length, 2);
  assert.equal(result.sections.due.error.coverage.length, 2);
  assert.equal(result.sections.due.error.errors.length, 2);
  assert.equal(result.errors[0].section, "due");
  assert.equal(result.errors[0].warnings.length, 2);
  assert.equal(result.errors[0].coverage.length, 2);
  assert.equal(result.errors[0].errors.length, 2);
  assert.equal(result.warnings[0].warnings.length, 2);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("hidden-detail-token"), false);
  assert.match(serialized, /VPN_UNAVAILABLE/);
  assert.match(serialized, /SESSION_REQUIRED/);
});

test("hoppii failed section sanitizes ALL_SOURCES_FAILED detail errors", async () => {
  const { deps } = makeDeps({
    listHoppiiItems: () => {
      throw new UniversityFetchError("ALL_SOURCES_FAILED", "Synthetic Hoppii failure.", {
        errors: [
          { source: "messages", code: "HOPPII_SOURCE_FAILED", message: "failed token=hidden-hoppii-detail" },
        ],
      });
    },
  });
  const result = await getBrief({ ...BASE_ARGS, include: ["hoppii"] }, deps);
  assert.equal(result.ok, false);
  assert.equal(result.sections.hoppii.status, "failed");
  assert.equal(result.sections.hoppii.error.code, "ALL_SOURCES_FAILED");
  assert.equal(result.sections.hoppii.errors.length, 1);
  assert.equal(result.sections.hoppii.error.errors.length, 1);
  assert.equal(result.errors[0].errors.length, 1);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("hidden-hoppii-detail"), false);
  assert.match(serialized, /HOPPII_SOURCE_FAILED/);
});

test("invalid runtime config fails before any brief section runs when runtimeConfig is omitted", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-brief-runtime-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtimePath = path.join(dir, "runtime.json");
  fs.writeFileSync(runtimePath, JSON.stringify({ followup_hints: { mode: "bad" } }));
  const { deps, calls } = makeDeps();
  await assert.rejects(
    () => getBrief({
      include: ["timetable", "due", "hoppii", "faculty_news"],
      env: {
        HOME: path.join(dir, "home"),
        UNIVERSITY_FETCH_RUNTIME_CONFIG: runtimePath,
      },
    }, deps),
    { code: "RUNTIME_CONFIG_INVALID" }
  );
  assert.equal(totalCalls(calls), 0);
});

test("brief loads runtime config once and reuses it for all sections", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uf-brief-runtime-once-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtimePath = path.join(dir, "runtime.json");
  fs.writeFileSync(runtimePath, JSON.stringify({ default_faculty_code: "AK" }));
  const { deps, calls } = makeDeps();
  const env = {
    HOME: path.join(dir, "home"),
    UNIVERSITY_FETCH_RUNTIME_CONFIG: runtimePath,
  };
  const result = await getBrief({ include: ["timetable", "due"], env }, deps);
  assert.equal(result.ok, true);
  assert.equal(calls.timetable.length, 1);
  assert.equal(calls.due.length, 1);
  assert.equal(calls.timetable[0].runtimeConfig, calls.due[0].runtimeConfig);
  assert.equal(calls.timetable[0].runtimeConfig.default_faculty_code, "AK");
});

test("include scope normalizes names, preserves canonical order, and forwards options", async () => {
  const listCourses = async () => ({ ok: true, courses: [] });
  const { deps, calls } = makeDeps();
  const result = await getBrief(
    {
      ...BASE_ARGS,
      include: [" DUE ", "Timetable", "timetable"],
      date: "2026-05-06",
      days: 14,
      include_body: false,
      source: "webclass",
      refresh: true,
      cacheDir: "/tmp/synthetic-cache",
      courseMapPath: "/tmp/synthetic-course-map.json",
      timetablePath: "/tmp/synthetic-timetable.json",
      manifestPath: "/tmp/synthetic-ledger.json",
      courseSitesPath: "/tmp/synthetic-sites.json",
      profileDir: "/tmp/synthetic-profile",
      port: 19222,
      headed: true,
      pythonBin: "python3-synthetic",
      listCourses,
      vpnMode: "disabled",
      probe: async () => false,
      vpnFallback: async () => {
        throw new Error("unused");
      },
    },
    deps
  );

  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.deepEqual(result.included_sections, ["timetable", "due"]);
  assert.equal(result.sections.hoppii.status, "skipped");
  assert.equal(result.sections.hoppii.reason, "excluded");
  assert.equal(result.sections.faculty_news.status, "skipped");
  assert.equal(result.sections.faculty_news.reason, "excluded");
  assert.equal(result.summary.sections_ok, 2);
  assert.equal(result.summary.sections_skipped, 2);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(calls.timetable.length, 1);
  assert.equal(calls.due.length, 1);
  assert.equal(calls.hoppii.length, 0);
  assert.equal(calls.news.length, 0);
  assert.equal(calls.timetableConfig.length, 0);

  assert.equal(calls.timetable[0].date, "2026-05-06");
  assert.equal(calls.timetable[0].cacheDir, "/tmp/synthetic-cache");
  assert.equal(calls.timetable[0].courseMapPath, "/tmp/synthetic-course-map.json");
  assert.equal(calls.timetable[0].timetablePath, "/tmp/synthetic-timetable.json");
  assert.equal(calls.timetable[0].listCourses, listCourses);
  assert.equal(calls.timetable[0].env, BASE_ARGS.env);
  assert.equal(calls.timetable[0].runtimeConfig, BASE_ARGS.runtimeConfig);
  assert.equal(calls.timetable[0].profileDir, "/tmp/synthetic-profile");
  assert.equal(calls.timetable[0].port, 19222);
  assert.equal(calls.timetable[0].headed, true);
  assert.equal(calls.timetable[0].pythonBin, "python3-synthetic");

  assert.equal(calls.due[0].source, "webclass");
  assert.equal(calls.due[0].from, "2026-05-06");
  assert.equal(calls.due[0].to, "2026-05-20");
  assert.equal(calls.due[0].include_body, false);
  assert.equal(calls.due[0].manifestPath, "/tmp/synthetic-ledger.json");
  assert.equal(calls.due[0].courseSitesPath, "/tmp/synthetic-sites.json");
  assert.equal(calls.due[0].profileDir, "/tmp/synthetic-profile");
  assert.equal(calls.due[0].port, 19222);
  assert.equal(calls.due[0].headed, true);
  assert.equal(calls.due[0].vpnMode, "disabled");
  assert.equal(typeof calls.due[0].probe, "function");
  assert.equal(typeof calls.due[0].vpnFallback, "function");
  assert.equal(calls.due[0].pythonBin, "python3-synthetic");
  assert.deepEqual(Object.keys(result.timings_ms.sections), ["timetable", "due"]);
});

test("exclude scope and camelCase aliases forward unread_only, include_body, limits, and refresh", async () => {
  const { deps, calls } = makeDeps();
  const result = await getBrief(
    {
      ...BASE_ARGS,
      exclude: ["timetable", "DUE"],
      unreadOnly: false,
      includeBody: false,
      newsMaxItems: 3,
      hoppiiLimit: 5,
      refresh: true,
    },
    deps
  );

  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.deepEqual(result.included_sections, ["hoppii", "faculty_news"]);
  assert.equal(result.sections.timetable.status, "skipped");
  assert.equal(result.sections.timetable.reason, "excluded");
  assert.equal(result.sections.due.status, "skipped");
  assert.equal(result.sections.due.reason, "excluded");
  assert.equal(result.summary.sections_ok, 2);
  assert.equal(result.summary.sections_skipped, 2);
  assert.equal(calls.timetable.length, 0);
  assert.equal(calls.due.length, 0);
  assert.equal(calls.hoppii.length, 1);
  assert.equal(calls.hoppii[0].source, "all");
  assert.equal(calls.hoppii[0].unread_only, false);
  assert.equal(calls.hoppii[0].limit, 5);
  assert.equal(calls.hoppii[0].refresh, true);
  assert.equal(result.sections.hoppii.unread_only, false);
  assert.equal(calls.news.length, 1);
  assert.equal(calls.news[0].faculty, "情報科学部");
  assert.equal(calls.news[0].max_items, 3);
  assert.equal(calls.news[0].refresh, true);
});

test("snake_case scope options forward include_body, source, unread_only, limits, and refresh", async () => {
  const { deps, calls } = makeDeps();
  const result = await getBrief(
    {
      ...BASE_ARGS,
      unread_only: false,
      include_body: false,
      source: "site",
      hoppii_limit: 7,
      news_max_items: 4,
      refresh: true,
    },
    deps
  );

  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(calls.due[0].include_body, false);
  assert.equal(calls.due[0].source, "site");
  assert.equal(calls.hoppii[0].unread_only, false);
  assert.equal(calls.hoppii[0].limit, 7);
  assert.equal(calls.hoppii[0].refresh, true);
  assert.equal(calls.news[0].max_items, 4);
  assert.equal(calls.news[0].refresh, true);
});

test("days=0 and explicit date keep due range on a single day", async () => {
  const { deps, calls } = makeDeps({
    getDueItems: () => makeDueResult({ from: undefined, to: undefined }),
  });
  const result = await getBrief(
    { ...BASE_ARGS, include: ["due"], date: "2026-05-06", days: 0 },
    deps
  );
  assert.equal(result.ok, true);
  assert.equal(calls.due[0].from, "2026-05-06");
  assert.equal(calls.due[0].to, "2026-05-06");
  assert.equal(
    calls.dueOptions[0].now.getTime(),
    Date.parse("2026-05-06T00:00:00+09:00")
  );
  assert.equal(result.sections.due.from, "2026-05-06");
  assert.equal(result.sections.due.to, "2026-05-06");
});

test("days=366 is accepted and advances the due range by 366 days", async () => {
  const { deps, calls } = makeDeps();
  const result = await getBrief(
    { ...BASE_ARGS, include: ["due"], date: "2026-01-01", days: 366 },
    deps
  );
  assert.equal(result.ok, true);
  assert.equal(calls.due[0].from, "2026-01-01");
  assert.equal(calls.due[0].to, "2027-01-02");
});

test("due section uses returned from/to when provided", async () => {
  const { deps } = makeDeps({
    getDueItems: () => makeDueResult({ from: "2026-01-02", to: "2026-01-09" }),
  });
  const result = await getBrief({ ...BASE_ARGS, include: ["due"], date: "2026-01-01" }, deps);
  assert.equal(result.sections.due.from, "2026-01-02");
  assert.equal(result.sections.due.to, "2026-01-09");
});

test("faculty news resolves from timetable config default_faculty_code", async () => {
  const { deps, calls } = makeDeps({
    readTimetableConfig: () => ({ default_faculty_code: "AA" }),
    listFacultyNews: () => makeNewsResult({ faculty: "法学部" }),
  });
  const result = await getBrief(
    {
      include: ["faculty_news"],
      env: { HOME: "/home/tester" },
      runtimeConfig: {},
      timetablePath: "/tmp/synthetic-timetable.json",
    },
    deps
  );
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(result.sections.faculty_news.faculty, "法学部");
  assert.equal(calls.timetableConfig.length, 1);
  assert.equal(calls.timetableConfig[0].timetablePath, "/tmp/synthetic-timetable.json");
  assert.equal(calls.timetableConfig[0].env.HOME, "/home/tester");
  assert.equal(calls.news[0].faculty, "法学部");
});

test("explicit faculty overrides runtime config and skips timetable config read", async () => {
  const { deps, calls } = makeDeps({
    listFacultyNews: () => makeNewsResult({ faculty: "文学部" }),
  });
  const result = await getBrief(
    { ...BASE_ARGS, include: ["faculty_news"], faculty: "文学部" },
    deps
  );
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(result.sections.faculty_news.faculty, "文学部");
  assert.equal(calls.timetableConfig.length, 0);
  assert.equal(calls.news[0].faculty, "文学部");
});

test("facultyCode option flows to timetable and default faculty news resolution", async () => {
  const { deps, calls } = makeDeps();
  const result = await getBrief(
    { env: { HOME: "/home/tester" }, runtimeConfig: {}, facultyCode: "AK" },
    deps
  );
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(calls.timetable[0].facultyCode, "AK");
  assert.equal(result.sections.faculty_news.faculty, "情報科学部");
  assert.equal(calls.news[0].faculty, "情報科学部");
});

test("readTimetableConfig failure is ignored when runtime config resolves faculty news", async () => {
  const { deps, calls } = makeDeps({
    readTimetableConfig: () => {
      throw new Error("synthetic config read failure");
    },
  });
  const result = await getBrief({ ...BASE_ARGS, include: ["faculty_news"] }, deps);
  assert.equal(result.ok, true);
  assert.equal(result.sections.faculty_news.status, "ok");
  assert.equal(result.sections.faculty_news.faculty, "情報科学部");
  assert.equal(calls.news[0].faculty, "情報科学部");
});

test("unsupported default faculty code safely skips faculty_news when include is omitted", async () => {
  const { deps, calls } = makeDeps({
    readTimetableConfig: () => ({ classes: [], overrides: [] }),
  });
  const result = await getBrief(
    { env: { HOME: "/home/tester" }, runtimeConfig: { default_faculty_code: "IGESS" } },
    deps
  );
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.deepEqual(result.included_sections, [...BRIEF_SECTIONS]);
  assert.deepEqual(result.sections.faculty_news, {
    status: "skipped",
    reason: "faculty_not_configured",
    faculty: null,
    items: [],
    warnings: [],
  });
  assert.equal(calls.news.length, 0);
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].section, "faculty_news");
  assert.equal(result.warnings[0].code, "FACULTY_NOT_CONFIGURED");
  assert.match(result.warnings[0].message, /default_faculty_code/);
  assert.equal(result.summary.sections_ok, 3);
  assert.equal(result.summary.sections_skipped, 1);
  assert.equal(result.summary.faculty_news_count, 0);
});

test("unsupported default faculty code makes included faculty_news partial, not failed", async () => {
  const { deps, calls } = makeDeps();
  const result = await getBrief(
    {
      env: { HOME: "/home/tester" },
      runtimeConfig: { default_faculty_code: "IGESS" },
      include: ["timetable", "faculty_news"],
    },
    deps
  );
  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.deepEqual(result.included_sections, ["timetable", "faculty_news"]);
  assert.equal(result.sections.timetable.status, "ok");
  assert.equal(result.sections.faculty_news.status, "skipped");
  assert.equal(result.sections.faculty_news.reason, "faculty_not_configured");
  assert.equal(result.sections.due.status, "skipped");
  assert.equal(result.sections.due.reason, "excluded");
  assert.equal(result.sections.hoppii.status, "skipped");
  assert.equal(result.sections.hoppii.reason, "excluded");
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].code, "FACULTY_NOT_CONFIGURED");
  assert.equal(calls.news.length, 0);
  assert.equal(result.summary.sections_ok, 1);
  assert.equal(result.summary.sections_skipped, 3);
});

test("explicit include of only faculty_news with no configured faculty returns ok=false", async () => {
  const { deps, calls } = makeDeps();
  const result = await getBrief(
    {
      env: { HOME: "/home/tester" },
      runtimeConfig: {},
      include: ["faculty_news"],
    },
    deps
  );
  assert.equal(result.ok, false);
  assert.equal(result.partial, false);
  assert.deepEqual(result.included_sections, ["faculty_news"]);
  assert.equal(result.sections.faculty_news.status, "skipped");
  assert.equal(result.sections.faculty_news.reason, "faculty_not_configured");
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].code, "FACULTY_NOT_CONFIGURED");
  assert.equal(calls.news.length, 0);
  assert.equal(result.summary.sections_ok, 0);
  assert.equal(result.summary.sections_skipped, 4);
});

test("exclude leaving only faculty_news with no configured faculty returns ok=false", async () => {
  const { deps, calls } = makeDeps();
  const result = await getBrief(
    {
      env: { HOME: "/home/tester" },
      runtimeConfig: {},
      exclude: ["timetable", "due", "hoppii"],
    },
    deps
  );
  assert.equal(result.ok, false);
  assert.equal(result.partial, false);
  assert.deepEqual(result.included_sections, ["faculty_news"]);
  assert.equal(result.sections.faculty_news.status, "skipped");
  assert.equal(result.sections.faculty_news.reason, "faculty_not_configured");
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].code, "FACULTY_NOT_CONFIGURED");
  assert.equal(calls.news.length, 0);
  assert.equal(result.summary.sections_ok, 0);
  assert.equal(result.summary.sections_skipped, 4);
});

test("browser-using sections run serially and never overlap", async () => {
  let active = 0;
  let maxActive = 0;
  const events = [];
  const browserHandler = (name, result, delayMs = 10) => async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push(`${name}:start`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    events.push(`${name}:end`);
    active -= 1;
    return result;
  };
  const { deps } = makeDeps({
    getTimetable: browserHandler("timetable", makeTimetableResult()),
    getDueItems: browserHandler("due", makeDueResult()),
    listHoppiiItems: browserHandler("hoppii", makeHoppiiResult()),
  });
  const result = await getBrief({ ...BASE_ARGS }, deps);
  assert.equal(result.ok, true);
  assert.equal(maxActive, 1);
  assert.deepEqual(events, [
    "timetable:start",
    "timetable:end",
    "due:start",
    "due:end",
    "hoppii:start",
    "hoppii:end",
  ]);
});

test("browser-using sections run serially even when earlier sections fail", async () => {
  let active = 0;
  let maxActive = 0;
  const events = [];
  const run = (name, fn, delayMs = 10) => async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push(`${name}:start`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    events.push(`${name}:end`);
    active -= 1;
    return fn();
  };
  const { deps } = makeDeps({
    getTimetable: run("timetable", () => {
      throw new UniversityFetchError("WEBCLASS_UNAVAILABLE", "Synthetic timetable failure.");
    }),
    getDueItems: run("due", () => makeDueResult()),
    listHoppiiItems: run("hoppii", () => makeHoppiiResult()),
  });
  const result = await getBrief({ ...BASE_ARGS, include: ["timetable", "due", "hoppii"] }, deps);
  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.equal(maxActive, 1);
  assert.deepEqual(events, [
    "timetable:start",
    "timetable:end",
    "due:start",
    "due:end",
    "hoppii:start",
    "hoppii:end",
  ]);
});

const invalidCases = [
  ["include and exclude together", { include: ["timetable"], exclude: ["due"] }],
  ["empty include array", { include: [] }],
  ["empty exclude array", { exclude: [] }],
  ["unknown include section", { include: ["unknown"] }],
  ["unknown exclude section", { exclude: ["unknown"] }],
  ["exclude all sections", { exclude: ["timetable", "due", "hoppii", "faculty_news"] }],
  ["include not an array", { include: "timetable" }],
  ["include with non-string element", { include: [123] }],
  ["exclude not an array", { exclude: "due" }],
  ["exclude with null element", { exclude: [null] }],
  ["invalid calendar date", { date: "2026-02-30" }],
  ["non-ISO date", { date: "2026/12/31" }],
  ["numeric date", { date: 20261231 }],
  ["null date", { date: null }],
  ["days below range", { days: -1 }],
  ["days above range", { days: 367 }],
  ["fractional days", { days: 1.5 }],
  ["string days", { days: "7" }],
  ["null days", { days: null }],
  ["string unread_only", { unread_only: "true" }],
  ["numeric unread_only", { unread_only: 1 }],
  ["string unreadOnly alias", { unreadOnly: "false" }],
  ["conflicting unread aliases", { unread_only: true, unreadOnly: false }],
  ["string include_body", { include_body: "true" }],
  ["null includeBody alias", { includeBody: null }],
  ["conflicting include_body aliases", { include_body: true, includeBody: false }],
  ["string refresh", { refresh: "false" }],
  ["null refresh", { refresh: null }],
  ["unknown source", { source: "campus" }],
  ["empty source", { source: "" }],
  ["null source", { source: null }],
  ["unsupported faculty", { faculty: "情報学部" }],
  ["faculty with surrounding whitespace", { faculty: " 文学部 " }],
  ["empty faculty", { faculty: "" }],
  ["numeric faculty", { faculty: 123 }],
  ["news_max_items zero", { news_max_items: 0 }],
  ["news_max_items above range", { news_max_items: 101 }],
  ["fractional news_max_items", { news_max_items: 1.5 }],
  ["string news_max_items", { news_max_items: "10" }],
  ["null news_max_items", { news_max_items: null }],
  ["conflicting news_max_items aliases", { news_max_items: 4, newsMaxItems: 5 }],
  ["hoppii_limit zero", { hoppii_limit: 0 }],
  ["hoppii_limit above range", { hoppii_limit: 101 }],
  ["fractional hoppii_limit", { hoppii_limit: 2.5 }],
  ["string hoppii_limit", { hoppii_limit: "20" }],
  ["null hoppii_limit", { hoppii_limit: null }],
  ["conflicting hoppii_limit aliases", { hoppii_limit: 4, hoppiiLimit: 5 }],
];

for (const [label, invalidArgs] of invalidCases) {
  test(`early validation rejects ${label}`, async () => {
    const { deps, calls } = makeDeps();
    await assert.rejects(
      () => getBrief({ ...BASE_ARGS, ...invalidArgs }, deps),
      (err) => {
        assert.equal(err instanceof UniversityFetchError, true);
        assert.equal(err.code, "INVALID_ARGUMENT");
        assert.ok(err.message.length > 0);
        return true;
      }
    );
    assert.equal(totalCalls(calls), 0, "no section function should run after validation failure");
  });
}
