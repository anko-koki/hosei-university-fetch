import { load } from "cheerio";
import {
  DEFAULT_URLS,
  SessionRequiredError,
  CourseNotFoundError,
  buildItem,
  UniversityFetchError,
} from "../core/schema.mjs";
import { loadCourseFolderConfig, matchesCourseCode } from "../core/config.mjs";
import {
  normalizeUrl,
  extractWebClassCourseCode,
  buildStableItemId,
} from "../core/id.mjs";
import { isAlreadyFetched } from "../core/ledger.mjs";
import { redactText } from "../core/redact.mjs";
import { formatSessionRequiredGuidance, loadCredentials } from "../core/keychain.mjs";
import { resolveCredentialBackend } from "../core/runtime-config.mjs";
import {
  assertAuthAllowed,
  beginAuthAttempt,
} from "../core/auth-breaker.mjs";

/**
 * Clean WebClass course display name:
 *  - Remove leading "»" marker
 *  - Remove trailing alert suffixes like "締切が近い課題があります。"
 */
export function cleanWebClassCourseName(rawText) {
  return String(rawText || "")
    .replace(/^[\s»›>]+/, "")
    .replace(/\s*締切が近い課題があります。?/g, "")
    .replace(/\s*新着があります。?/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function legacyWebClassKindHint(categoryText = "", url = "") {
  const cat = String(categoryText || "").trim();
  const lowerUrl = String(url || "").toLowerCase();

  if (/レポート|課題/.test(cat)) return "assignment";
  if (/テスト|試験|小テスト|アンケート|クイズ/.test(cat)) return "quiz";
  if (/掲示板|フォーラム|ディスカッション|会議室/.test(cat)) return "forum";
  if (/リンク|URL/i.test(cat)) return "url";
  if (/資料|ファイル|配布/.test(cat)) return "file";
  if (/教材|コンテンツ|講義|動画/.test(cat)) return "content";

  if (lowerUrl.includes("qstn")) return "quiz";
  if (lowerUrl.includes("rpt")) return "assignment";
  if (lowerUrl.includes("bbs")) return "forum";
  if (lowerUrl.includes("do_contents")) return "content";
  return "unknown";
}

/** Map the WebClass category and URL to normalized `kind_hint`. */
export function mapWebClassKindHint(categoryText = "", url = "", title = "") {
  if (/提出/.test(categoryText)) return "assignment";
  // The timeline labels both chapter tests and practice materials 自習 and exposes no subtype.
  if (categoryText.trim() === "自習" &&
      /^(?:第\s*\d+\s*回\s*)?章末テスト(?:\s*\d+)?$/.test(title.normalize("NFKC").trim())) return "quiz";
  return legacyWebClassKindHint(categoryText, url);
}

function readResponseStatus(resp) {
  if (!resp) return null;
  if (typeof resp.status === "function") return resp.status();
  if (typeof resp.status === "number") return resp.status;
  return null;
}

/**
 * Enter WebClass, reusing an existing live lms2025 session if available,
 * and falling back to Hoppii portal SSO (never direct login to lms2025).
 * Returns the landed WebClass page info or throws SessionRequiredError.
 */
export async function enterWebClassViaHoppii(page) {
  // Fast path: check if dedicated Chromium already has a valid WebClass session cookie
  const navResp = await page.navigate(`${DEFAULT_URLS.webclassOrigin}/webclass/`, {
    waitMs: 0,
    waitForLoad: false,
  });
  const navStatus = readResponseStatus(navResp);
  if (navStatus !== null && navStatus !== 200) {
    throw new UniversityFetchError(
      "HTTP_ERROR",
      `WebClass home page returned HTTP ${navStatus}.`,
      { status: navStatus }
    );
  }
  await page.waitForCondition(
    () =>
      location.pathname.includes("/login.php") ||
      location.hostname.includes("idp.hosei.ac.jp") ||
      document.querySelectorAll('a[href*="course.php"]').length > 0 ||
      (document.body?.innerText || "").includes("このページからはログインできません"),
    { timeoutMs: 4000, intervalMs: 100 }
  );

  const directState = await page.evaluate(() => ({
    url: location.href,
    title: document.title || "",
    isLoginPage:
      location.pathname.includes("/login.php") ||
      location.hostname.includes("idp.hosei.ac.jp") ||
      (document.body?.innerText || "").includes("このページからはログインできません"),
    courseLinkCount: document.querySelectorAll('a[href*="course.php"]').length,
  }));

  if (
    !directState.isLoginPage &&
    directState.url.startsWith(DEFAULT_URLS.webclassOrigin) &&
    directState.courseLinkCount > 0
  ) {
    return { ...directState, reused_session: true };
  }

  return page.withWebClassLogin(() => signInViaHoppii(page));
}

/**
 * Sign into Hoppii portal (reusing existing Hoppii session or authenticating via OpenAM SSO).
 * Must be called inside `page.withWebClassLogin(...)`.
 */
export async function signInHoppiiPortal(page) {
  // Fallback: enter via Hoppii portal SSO
  await page.navigate(DEFAULT_URLS.hoppiiPortal, { waitMs: 0 });
  await page.waitForCondition(
    () =>
      location.hostname.includes("idp.hosei.ac.jp") ||
      !!document.querySelector('a[href*="Parm.php"]') ||
      !!document.querySelector('a[href*="login.php"]'),
    { timeoutMs: 5000, intervalMs: 100 }
  );

  const hoppiiState = await page.evaluate(() => {
    const url = location.href;
    const title = document.title || "";
    const isIdp =
      location.hostname.includes("idp.hosei.ac.jp") ||
      /openam|shibboleth|サインイン|ログイン/i.test(title);
    const hasPassword = !!document.querySelector('input[type="password"]');

    const links = Array.from(document.querySelectorAll("a"));
    let ssoHref = null;
    for (const a of links) {
      const href = a.href || "";
      const onclick = a.getAttribute("onclick") || "";
      if (href.includes("/portal/sso/Parm.php")) {
        ssoHref = href;
        break;
      }
      const m = onclick.match(/(['"])(\/portal\/sso\/Parm\.php[^'"]*)\1/);
      if (m) {
        ssoHref = new URL(m[2], location.origin).toString();
        break;
      }
    }

    const loginTrigger = links.find((a) =>
      /ログイン|login/i.test((a.innerText || "") + " " + (a.href || ""))
    );

    return {
      url,
      title,
      isIdp,
      hasPassword,
      ssoHref,
      hasLoginTrigger: !!loginTrigger,
    };
  });

  let reusedSession = true;
  if (hoppiiState.isIdp || hoppiiState.hasPassword || !hoppiiState.ssoHref) {
    reusedSession = false;
    if (resolveCredentialBackend(page.config) === "none") {
      throw new SessionRequiredError(
        "webclass",
        formatSessionRequiredGuidance("webclass", page.config),
        {
          landed_url: hoppiiState.url,
          landed_title: hoppiiState.title,
        }
      );
    }
    assertAuthAllowed("webclass", page.config);
    const creds = loadCredentials("webclass", page.config);
    if (creds) {
      await page.navigate(`${DEFAULT_URLS.hoppiiPortal}login/login.php?next=`, { waitMs: 0 });
      await page.waitForCondition(
        () =>
          (!!document.querySelector("#idToken1") && !!document.querySelector("#idToken2")) ||
          !!document.querySelector('a[href*="Parm.php"]'),
        { timeoutMs: 6000, intervalMs: 100 }
      );
      const idpCheck = await page.evaluate(() => ({
        url: location.href,
        hasForm: !!document.querySelector("#idToken1") && !!document.querySelector("#idToken2"),
        hasParm: !!document.querySelector('a[href*="Parm.php"]'),
      }));
      const finishAttempt = idpCheck.hasForm ? beginAuthAttempt("webclass", page.config) : null;
      let failureReason = "login_outcome_unknown";
      try {
        if (idpCheck.hasForm) {
          await page.submitLoginForm({
            userSelector: "#idToken1",
            passSelector: "#idToken2",
            submitSelector: "#idToken3_0, input[type='submit']",
            username: creds.username,
            password: creds.password,
          });
          await page.waitForCondition(
            () =>
              (location.hostname === "hoppii2025.hosei.ac.jp" &&
                !!document.querySelector('a[href*="Parm.php"]')) ||
              (location.origin === "https://idp.hosei.ac.jp" &&
                location.pathname === "/openam/saml2/consent/"),
            { timeoutMs: 12000, intervalMs: 200 }
          );
        }

        const inspectAfterLogin = () =>
          page.evaluate(() => {
            const a = document.querySelector('a[href*="Parm.php"]');
            const body = document.body?.innerText || "";
            const consentRequired =
              location.origin === "https://idp.hosei.ac.jp" &&
              location.pathname === "/openam/saml2/consent/";
            const mfaDetected =
              location.hostname.includes("idp.hosei.ac.jp") &&
              /多要素|authenticator|ワンタイム|確認コード|パスキー/i.test(body);
            return {
              url: location.href,
              title: document.title || "",
              ssoHref: a ? a.href : null,
              mfaDetected,
              consentRequired,
            };
          });

        let afterLogin = await inspectAfterLogin();

        if (afterLogin.consentRequired && typeof page.acceptOpenAmConsent === "function") {
          const clicked = await page.acceptOpenAmConsent();
          if (clicked) {
            await page.waitForCondition(
              () =>
                location.hostname === "hoppii2025.hosei.ac.jp" &&
                !!document.querySelector('a[href*="Parm.php"]'),
              { timeoutMs: 15000, intervalMs: 200 }
            );
          }
          afterLogin = await inspectAfterLogin();
        }

        if (afterLogin.consentRequired) {
          failureReason = "consent_required";
          throw new SessionRequiredError(
            "webclass",
            "Hoppii の属性提供同意画面の自動通過に失敗しました。`university-fetch login --source webclass` で確認してください。",
            { consent_required: true, landed_url: afterLogin.url, landed_title: afterLogin.title },
          );
        }
        if (afterLogin.ssoHref) {
          failureReason = null;
          hoppiiState.ssoHref = afterLogin.ssoHref;
          hoppiiState.url = afterLogin.url;
          hoppiiState.title = afterLogin.title;
        } else {
          failureReason = afterLogin.mfaDetected ? "mfa_required" : "login_failed";
          throw new SessionRequiredError(
            "webclass",
            afterLogin.mfaDetected
              ? "要手動ログイン（MFA検出）: Hoppii 統合認証で多要素認証が要求されました。`university-fetch login --source webclass` で専用ブラウザから手動ログインしてください。"
              : "要再ログイン: 認証情報で Hoppii 自動ログインに失敗しました。資格情報を確認してください。",
            {
              landed_url: afterLogin.url,
              landed_title: afterLogin.title,
              mfa_required: afterLogin.mfaDetected,
            }
          );
        }
      } finally {
        finishAttempt?.(failureReason);
      }
    } else {
      throw new SessionRequiredError(
        "webclass",
        formatSessionRequiredGuidance("webclass", page.config),
        {
          landed_url: hoppiiState.url,
          landed_title: hoppiiState.title,
        }
      );
    }
  }

  return {
    url: hoppiiState.url,
    title: hoppiiState.title,
    ssoHref: hoppiiState.ssoHref,
    reused_session: reusedSession,
  };
}

/**
 * Establish or reuse an authenticated Hoppii portal session (without entering WebClass).
 */
export async function enterHoppiiPortal(page) {
  return page.withWebClassLogin(() => signInHoppiiPortal(page));
}

async function signInViaHoppii(page) {
  const hoppiiState = await signInHoppiiPortal(page);

  // Follow Hoppii -> WebClass SSO link (read-only navigation)
  const ssoResp = await page.navigate(hoppiiState.ssoHref, { waitMs: 0 });
  const ssoStatus = readResponseStatus(ssoResp);
  if (ssoStatus !== null && ssoStatus !== 200) {
    throw new UniversityFetchError(
      "HTTP_ERROR",
      `WebClass SSO navigation returned HTTP ${ssoStatus}.`,
      { status: ssoStatus }
    );
  }

  await page.waitForCondition(
    () =>
      location.hostname === "lms2025.hosei.ac.jp" &&
      (location.pathname.includes("/webclass/login.php") ||
        document.querySelectorAll('a[href*="course.php"]').length > 0),
    { timeoutMs: 12000, intervalMs: 150 }
  );

  const wcState = await page.evaluate(() => ({
    url: location.href,
    title: document.title || "",
    isLoginPage:
      location.pathname.includes("/login.php") ||
      location.hostname.includes("idp.hosei.ac.jp") ||
      (document.body?.innerText || "").includes("このページからはログインできません"),
    courseLinkCount: document.querySelectorAll('a[href*="course.php"]').length,
  }));

  if (wcState.isLoginPage || !wcState.url.startsWith(DEFAULT_URLS.webclassOrigin)) {
    throw new SessionRequiredError(
      "webclass",
      "要再ログイン: Hoppii 経由の WebClass セッションが切れています。`university-fetch login --source webclass` で再ログインしてください。",
      {
        landed_url: wcState.url,
        landed_title: wcState.title,
      }
    );
  }

  return { ...wcState, reused_session: false };
}

const WEEKDAY_HEADER_MAP = new Map([
  ["日", 0], ["月", 1], ["火", 2], ["水", 3], ["木", 4], ["金", 5], ["土", 6],
  ["sun", 0], ["mon", 1], ["tue", 2], ["wed", 3], ["thu", 4], ["fri", 5], ["sat", 6],
]);

export function parseWeekdayHeader(label) {
  const text = String(label || "").normalize("NFKC").trim();
  const jp = text.match(/^([日月火水木金土])(?:曜(?:日)?)?$/);
  if (jp) return WEEKDAY_HEADER_MAP.get(jp[1]);
  const en = text.toLowerCase().match(/^(sun|mon|tue|wed|thu|fri|sat)(?:day|sday|nesday|rsday|urday)?\.?$/);
  if (en) return WEEKDAY_HEADER_MAP.get(en[1]);
  return null;
}

export function parsePeriodLabel(label) {
  const text = String(label || "").normalize("NFKC").trim();
  const match = text.match(/^(\d{1,2})\s*(?:限|時限|st|nd|rd|th)?$/i);
  if (!match) return null;
  const period = Number(match[1]);
  return period >= 1 && period <= 12 ? period : null;
}

export function normalizeScheduleSlots(slots) {
  if (!Array.isArray(slots)) return [];
  const unique = new Map();
  for (const slot of slots) {
    const weekday = Number(slot?.weekday);
    const period = Number(slot?.period);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6 ||
        !Number.isInteger(period) || period < 1 || period > 12) continue;
    unique.set(`${weekday}:${period}`, { weekday, period });
  }
  return [...unique.values()].sort((a, b) => a.weekday - b.weekday || a.period - b.period);
}

export function parseScheduleSlotsFromName(courseName) {
  const normalized = String(courseName || "").normalize("NFKC");
  const slots = [];
  for (const paren of normalized.matchAll(/\((20\d{2}[^)]*)\)/g)) {
    for (const match of paren[1].matchAll(/([日月火水木金土])\s*(\d{1,2})(?:\s*([-~〜～,・])\s*(\d{1,2}))?/g)) {
      const weekday = WEEKDAY_HEADER_MAP.get(match[1]);
      const start = Number(match[2]);
      if (weekday === undefined) continue;
      slots.push({ weekday, period: start });
      if (match[4]) {
        const end = Number(match[4]);
        if (/[-~〜～]/.test(match[3]) && end > start && end <= 12) {
          for (let p = start + 1; p <= end; p++) slots.push({ weekday, period: p });
        } else {
          slots.push({ weekday, period: end });
        }
      }
    }
  }
  return normalizeScheduleSlots(slots);
}

export function formatWebClassCourseName(rawName) {
  return cleanWebClassCourseName(rawName)
    .replace(/\s*[(\uff08]\s*20\d{2}\s*[-_/ ]\s*[^)\uff09]*[)\uff09]/g, "")
    .replace(/-_[A-Z]\d{4}_.*$/i, "")
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeWebClassTimetableLinks(rawLinks) {
  const byUrl = new Map();
  const warnings = [];
  const anyTableFound = rawLinks.some((link) => link?.tableFound === true);

  for (const link of rawLinks) {
    const cleanUrl = normalizeUrl(link.href);
    const courseCode = extractWebClassCourseCode(cleanUrl);
    const courseName = cleanWebClassCourseName(link.text);

    if (!cleanUrl) {
      warnings.push({
        code: "WEBCLASS_COURSE_URL_EMPTY",
        message: `Skipped WebClass course link with empty URL: "${link.text}"`,
      });
      continue;
    }

    const parsedSlots = [];
    for (const rawSlot of link.cellSlots || []) {
      const weekday = rawSlot.weekday !== undefined ? rawSlot.weekday : parseWeekdayHeader(rawSlot.colHeader);
      const period = rawSlot.period !== undefined ? rawSlot.period : parsePeriodLabel(rawSlot.rowLabel);
      if (weekday !== null && period !== null) parsedSlots.push({ weekday, period });
    }

    let entry = byUrl.get(cleanUrl);
    if (!entry) {
      entry = {
        source: "webclass",
        course_code: courseCode || "",
        course_name: courseName || courseCode || cleanUrl,
        course_url: cleanUrl,
        _live_href: link.href,
        ...(anyTableFound || parsedSlots.length ? { schedule_slots: [] } : {}),
      };
      byUrl.set(cleanUrl, entry);
      if (!courseCode) {
        warnings.push({
          code: "WEBCLASS_COURSE_CODE_MISSING",
          message: `Could not extract course code from URL: ${cleanUrl}`,
        });
      }
    } else if (!entry.course_name && courseName) {
      entry.course_name = courseName;
    }

    if (parsedSlots.length) {
      entry.schedule_slots = normalizeScheduleSlots([...(entry.schedule_slots || []), ...parsedSlots]);
    }
  }

  return { courses: Array.from(byUrl.values()), warnings };
}

/**
 * Extract course list and timetable grid slots from the currently loaded WebClass home page.
 */
export async function extractCoursesFromTimetable(page) {
  const rawLinks = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a[href*="course.php"]'));
    const weekdayPattern = /^([日月火水木金土](?:曜(?:日)?)?|(?:sun|mon|tue|wed|thu|fri|sat)(?:day|sday|nesday|rsday|urday)?\.?)$/i;
    const periodPattern = /^\d{1,2}\s*(?:限|時限|st|nd|rd|th)?$/i;
    const scheduleTable =
      document.querySelector("table#schedule-table, table.schedule-table") ||
      Array.from(document.querySelectorAll("table")).find((table) => {
        const firstRow = table.querySelector("tr");
        if (!firstRow) return false;
        const headers = Array.from(firstRow.children).map((c) => (c.innerText || "").normalize("NFKC").trim());
        return headers.some((h) => weekdayPattern.test(h));
      }) ||
      null;

    const cellMap = new Map();
    let hasValidGridSlot = false;
    if (scheduleTable) {
      const rows = Array.from(scheduleTable.querySelectorAll("tr"));
      const grid = [];
      const colHeaders = new Map();
      for (let r = 0; r < rows.length; r++) {
        grid[r] = grid[r] || [];
        let c = 0;
        const cells = Array.from(rows[r].children).filter((el) => el.tagName === "TH" || el.tagName === "TD");
        for (const cell of cells) {
          while (grid[r][c]) c++;
          const rowSpan = Math.max(1, cell.rowSpan || 1);
          const colSpan = Math.max(1, cell.colSpan || 1);
          for (let dr = 0; dr < rowSpan; dr++) {
            grid[r + dr] = grid[r + dr] || [];
            for (let dc = 0; dc < colSpan; dc++) {
              grid[r + dr][c + dc] = cell;
            }
          }
          if (r === 0) {
            const headerText = (cell.innerText || "").normalize("NFKC").replace(/\s+/g, " ").trim();
            for (let dc = 0; dc < colSpan; dc++) colHeaders.set(c + dc, headerText);
          }
          c += colSpan;
        }
      }
      for (let r = 1; r < grid.length; r++) {
        const rowHeaderCell = rows[r]?.querySelector(".schedule-table-class_order") || grid[r]?.[0];
        const rowLabel = (rowHeaderCell?.innerText || "").normalize("NFKC").replace(/\s+/g, " ").trim();
        if (!rowLabel) continue;
        const validPeriod = periodPattern.test(rowLabel);
        for (let c = 1; c < (grid[r]?.length || 0); c++) {
          const cell = grid[r][c];
          if (!cell || cell === rowHeaderCell) continue;
          const colHeader = colHeaders.get(c) || "";
          if (!colHeader) continue;
          if (validPeriod && weekdayPattern.test(colHeader)) hasValidGridSlot = true;
          const list = cellMap.get(cell) || [];
          list.push({ colHeader, rowLabel });
          cellMap.set(cell, list);
        }
      }
    }

    const tableFound = !!scheduleTable && hasValidGridSlot;
    return anchors.map((a) => {
      const cell = a.closest("td, th");
      const cellSlots = cell && cellMap.has(cell) ? cellMap.get(cell) : null;
      return {
        text: (a.innerText || "").trim(),
        href: a.href,
        inTable: !!a.closest("table"),
        tableFound,
        cellSlots,
      };
    });
  });

  if (!rawLinks.length) {
    throw new UniversityFetchError("WEBCLASS_ROSTER_UNRECOGNIZED", "No WebClass course links found. Enrollment could not be verified.");
  }
  return normalizeWebClassTimetableLinks(rawLinks);
}

export async function listWebClassCourses(cdp) {
  return cdp.withPage(async (page) => {
    await enterWebClassViaHoppii(page);
    const { courses, warnings } = await extractCoursesFromTimetable(page);
    return {
      courses: courses.map(({ _live_href, ...pub }) => pub),
      warnings,
    };
  });
}

function matchCourse(courses, query, { courseMapPath, env, runtimeConfig } = {}) {
  const q = String(query || "").trim();
  if (!q) return null;
  const qLower = q.toLowerCase();
  const qNormUrl = normalizeUrl(q);

  // 1. Exact course_code match
  const byCode = courses.find((c) => c.course_code.toLowerCase() === qLower);
  if (byCode) return byCode;

  // 2. Normalized URL match
  const byUrl = courses.find((c) => c.course_url === qNormUrl);
  if (byUrl) return byUrl;

  const mappings = loadCourseFolderConfig(courseMapPath, { env, runtimeConfig }).courses;
  const byMappedCode = courses.find(c => matchesCourseCode("webclass", c.course_code, q, mappings));
  if (byMappedCode) return byMappedCode;

  // 3. Exact course_name match
  const byExactName = courses.find((c) => c.course_name.toLowerCase() === qLower);
  if (byExactName) return byExactName;

  // 4. Substring match on course_name or course_url
  const byPartial = courses.find(
    (c) =>
      c.course_name.toLowerCase().includes(qLower) ||
      c.course_url.toLowerCase().includes(qLower)
  );
  return byPartial || null;
}

/**
 * Parse WebClass course timeline DOM (read-only; never opens right-side "詳細").
 */
export function normalizeWebClassRawItems(rawEntries, { courseCode, courseName, ledger }) {
  const items = [];
  const warnings = [];
  const seenKeyCounts = new Map();

  for (const entry of rawEntries) {
    if (entry.parseError) {
      warnings.push({
        code: "WEBCLASS_ITEM_PARSE_ERROR",
        message: entry.parseError,
        section: entry.section || "",
        raw_text: entry.rawText || "",
      });
      continue;
    }

    const title = String(entry.title || "").replace(/\s+/g, " ").trim();
    const cleanUrl = normalizeUrl(entry.href || "");
    const section = String(entry.section || "").replace(/\s+/g, " ").trim();
    const availability = String(entry.availability || "").replace(/\s+/g, " ").trim();
    // Keep stored IDs compatible with the old link picker and category mapping.
    const idUrl = entry.legacyHistory ? normalizeUrl(entry.legacyHistory.href) : cleanUrl;
    const idTitle = entry.legacyHistory?.title || title;
    const kindHint = mapWebClassKindHint(entry.category, cleanUrl, title);
    const idKindHint = legacyWebClassKindHint(entry.category, idUrl);

    if (!title) {
      warnings.push({
        code: "WEBCLASS_ITEM_MISSING_TITLE",
        message: "Encountered WebClass timeline item without a title.",
        section,
        url: cleanUrl,
        raw_text: entry.rawText || "",
      });
      continue;
    }

    if (!cleanUrl) {
      warnings.push({
        code: "WEBCLASS_ITEM_MISSING_URL",
        message: `WebClass item "${title}" has no clickable URL (may be outside availability window or notice-only).`,
        section,
        title,
      });
    }

    const itemId = buildStableItemId({
      source: "webclass",
      courseCode,
      normalizedUrl: idUrl,
      title: idTitle,
      section,
      kindHint: idKindHint,
      seenKeyCounts,
    });

    items.push(
      buildItem({
        item_id: itemId,
        source: "webclass",
        course_code: courseCode,
        course_name: courseName,
        section,
        title,
        kind_hint: kindHint,
        type_label: String(entry.category || "").replace(/\s+/g, " ").trim(),
        url: cleanUrl,
        availability,
        already_fetched: isAlreadyFetched(ledger, itemId),
      })
    );
  }

  return { items, warnings };
}

export async function listWebClassItemsWithPage(page, courseQuery, ledger, { fromRoster, courseMapPath, env, runtimeConfig } = {}) {
  let warnings = [];
  let matched = fromRoster;
  if (!matched) {
    await enterWebClassViaHoppii(page);
    const roster = await extractCoursesFromTimetable(page);
    warnings = roster.warnings;
    matched = matchCourse(roster.courses, courseQuery, { courseMapPath, env, runtimeConfig });
    if (!matched) {
      throw new CourseNotFoundError("webclass", courseQuery, {
        available_courses: roster.courses.map(({ course_code, course_name }) => ({ course_code, course_name })),
      });
    }
  }

  // Navigate to course page using the live session href (includes fresh acs_)
  // Avoid networkidle/load stall; wait specifically for the timeline DOM to appear.
  const navResponse = await page.navigate(matched._live_href, {
    waitMs: 0,
    waitForLoad: false,
    waitForNetworkIdle: false,
  });
  const navStatus = typeof navResponse?.status === "function"
    ? navResponse.status()
    : typeof navResponse?.status === "number"
      ? navResponse.status
      : null;
  if (navStatus !== null && navStatus !== 200) {
    throw new UniversityFetchError(
      "HTTP_ERROR",
      `WebClass course page returned HTTP ${navStatus}.`,
      { status: navStatus, expected_course: matched.course_code }
    );
  }

  await page.waitForCondition(
    () =>
      location.hostname === "lms2025.hosei.ac.jp" &&
      (location.pathname.includes("/login.php") ||
        document.querySelectorAll(".cl-contentsList_listGroupItem, .list-group-item").length > 0 ||
        (!location.pathname.endsWith("/login") &&
          document.readyState === "complete" &&
          !!document.querySelector(".course-name, #CourseName, h1, #ContentsList, .cl-contentsList_folder"))),
    { timeoutMs: 12000, intervalMs: 100 }
  );

  const pageCheck = await page.evaluate(() => ({
    url: location.href,
    title: document.title || "",
    isLoginPage:
      location.pathname.includes("/login.php") ||
      (document.body?.innerText || "").includes("このページからはログインできません"),
  }));

  if (pageCheck.isLoginPage) {
    throw new SessionRequiredError(
      "webclass",
      formatSessionRequiredGuidance("webclass", page.config),
      { landed_url: pageCheck.url }
    );
  }

  const normalizeCourseIdentity = (rawUrl) => {
    const u = new URL(rawUrl);
    const pathname = u.pathname.replace(/\/login\/?$/i, "").replace(/\/+$/, "");
    const courseParams = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (/^(?:acs_|rnd|language|mbl|group_id|phpsessid|sid)$/i.test(k)) continue;
      courseParams.push([k.toLowerCase(), v]);
    }
    courseParams.sort(([ka, va], [kb, vb]) => ka.localeCompare(kb) || va.localeCompare(vb));
    return {
      origin: u.origin,
      pathname,
      courseParams: JSON.stringify(courseParams),
    };
  };

  let expectedIdentity;
  let landedIdentity;
  try {
    expectedIdentity = normalizeCourseIdentity(matched._live_href);
    landedIdentity = normalizeCourseIdentity(pageCheck.url);
  } catch {
    throw new UniversityFetchError(
      "WEBCLASS_COURSE_MISMATCH",
      "WebClass navigated to an invalid course URL.",
      {
        expected_course: matched.course_code,
        expected_url: matched.course_url,
        landed_url: redactText(String(pageCheck.url || "")),
      }
    );
  }

  if (
    expectedIdentity.origin !== landedIdentity.origin ||
    expectedIdentity.pathname !== landedIdentity.pathname ||
    expectedIdentity.courseParams !== landedIdentity.courseParams
  ) {
    throw new UniversityFetchError(
      "WEBCLASS_COURSE_MISMATCH",
      `WebClass navigated to a different course page than expected for ${matched.course_code}.`,
      {
        expected_course: matched.course_code,
        expected_url: matched.course_url,
        landed_url: redactText(String(pageCheck.url || "")),
      }
    );
  }

  // Extract timeline items strictly read-only (never click "詳細" or any content link)
  const extracted = await page.evaluate(() => {
    const results = [];
    const pageWarnings = [];

    const cleanText = (text) => (text || "").replace(/\s+/g, " ").trim();
    const textOf = (el) => cleanText(el?.innerText || el?.textContent);

    const itemSelector = ".cl-contentsList_listGroupItem, .list-group-item";
    const folderSelector = "section.panel, .cl-contentsList_folder, .panel.panel-default";

    const isHistoryLink = (anchor) =>
      /\/history(?:[/?#]|$)/.test(anchor.href) || /^利用回数\s*\d+$/.test(textOf(anchor));

    const extractItemEl = (el, sectionTitle) => {
      try {
        const headingAnchor =
          el.querySelector(".cm-contentsList_contentName a") ||
          el.querySelector("h4 a");
        const fallbackLinks = headingAnchor ? [] : Array.from(el.querySelectorAll("a")).filter((anchor) => {
          const href = anchor.href || "";
          if (!href || href.startsWith("javascript:")) return false;
          return textOf(anchor) !== "詳細" && !anchor.classList.contains("cl-contentsList_detailBtn");
        });
        const titleAnchor = headingAnchor || fallbackLinks.find((anchor) =>
          !isHistoryLink(anchor) &&
          !anchor.closest(".cl-contentsList_contentDetail, .cm-contentsList_contentDetailListItem")
        );
        const titleEl = headingAnchor ||
          el.querySelector(".cm-contentsList_contentName") ||
          el.querySelector("h4") ||
          titleAnchor;

        const categoryEl =
          el.querySelector(".cl-contentsList_categoryLabel") ||
          el.querySelector(".label");

        const detailParts = [];
        for (const d of el.querySelectorAll(
          ".cm-contentsList_contentDetailListItem, .cl-contentsList_contentDetail, .cm-contentsList_contentDetailListItemData"
        )) {
          const t = textOf(d);
          if (t && !detailParts.includes(t)) detailParts.push(t);
        }

        const category = textOf(categoryEl);
        const titleText = (element) => {
          const text = textOf(element);
          return category && text.startsWith(category) ? text.slice(category.length).trim() : text;
        };
        const legacyAnchor = fallbackLinks[0];

        results.push({
          section: sectionTitle,
          title: titleText(titleEl) || cleanText(el.getAttribute("data-contents-name")),
          href: titleAnchor ? titleAnchor.href : "",
          ...(legacyAnchor && isHistoryLink(legacyAnchor) ? {
            legacyHistory: { href: legacyAnchor.href, title: titleText(legacyAnchor) },
          } : {}),
          category,
          availability: detailParts.join(" / "),
          rawText: textOf(el).slice(0, 200),
        });
      } catch (err) {
        results.push({
          section: sectionTitle,
          parseError: `Failed to parse WebClass item element: ${err.message}`,
          rawText: textOf(el).slice(0, 200),
        });
      }
    };

    const allItems = Array.from(document.querySelectorAll(itemSelector));
    for (const itemEl of allItems) {
      const sec = itemEl.closest(folderSelector);
      let sectionTitle = "";
      if (sec) {
        const headings = Array.from(
          sec.querySelectorAll(".panel-heading, .panel-title, h2, h3, .cl-contentsList_folderTitle")
        ).filter((h) => h.closest(folderSelector) === sec && !itemEl.contains(h));
        sectionTitle = textOf(headings[0]);
      }
      extractItemEl(itemEl, sectionTitle);
    }

    return {
      results,
      pageWarnings,
      courseHeading: textOf(document.querySelector(".course-name, #CourseName, h1")),
    };
  });

  if (!extracted.results.length && !extracted.pageWarnings.some(w => w.code === "WEBCLASS_NO_TIMELINE_ITEMS")) {
    extracted.pageWarnings.push({
      code: "WEBCLASS_NO_TIMELINE_ITEMS",
      message: "No timeline items found on WebClass course page. DOM structure may differ.",
    });
  }
  const { items, warnings: itemWarnings } = normalizeWebClassRawItems(extracted.results, {
    courseCode: matched.course_code,
    courseName: matched.course_name,
    ledger,
  });

  // Preserve live hrefs (with fresh acs_ tokens) keyed by stable item_id for Layer 2 resolve
  const liveHrefs = new Map();
  let rawIdx = 0;
  for (const raw of extracted.results) {
    if (raw.parseError) continue;
    const title = String(raw.title || "").replace(/\s+/g, " ").trim();
    if (!title) continue;
    const item = items[rawIdx++];
    if (item && raw.href) {
      liveHrefs.set(item.item_id, raw.href);
    }
  }

  return {
    source: "webclass",
    course: {
      course_code: matched.course_code,
      course_name: matched.course_name,
      course_url: matched.course_url,
    },
    items,
    liveHrefs,
    warnings: [...warnings, ...extracted.pageWarnings, ...itemWarnings],
  };
}

export async function listWebClassItems(cdp, courseQuery, ledger, { courseMapPath, env, runtimeConfig } = {}) {
  return cdp.withPage(async (page) => {
    const res = await listWebClassItemsWithPage(page, courseQuery, ledger, { courseMapPath, env, runtimeConfig });
    const { liveHrefs, ...pub } = res;
    return pub;
  });
}

/** Read the WebClass timeline notice feed for a course obtained from the current roster. */
export function parseWebClassNoticePage(json, courseUrl) {
  if (json?.status !== "OK" || !Array.isArray(json.records) ||
      !Number.isSafeInteger(json.totalPages) || json.totalPages < 0 ||
      !Number.isSafeInteger(json.requestPage) || json.requestPage < 1 ||
      (json.totalPages === 0 && json.records.length > 0)) {
    throw new UniversityFetchError("WEBCLASS_NOTICES_UNAVAILABLE", "Unexpected WebClass notice feed structure.");
  }
  return json.records.flatMap(record => {
    const raw = record?.message_info?.text || record?.message;
    if (typeof raw !== "string" || !raw.trim()) return [];
    const $ = load(raw.replace(/<br\s*\/?\s*>/gi, "\n"));
    $("script, style").remove();
    const text = $("body").text().trim();
    const id = typeof record.id === "string" ? record.id : null;
    const published_at = Number.isSafeInteger(record.datetime) && record.datetime > 0 && record.datetime <= 4_102_444_800 ?
      new Date(record.datetime * 1000).toISOString() : null;
    return text ? [{ id, text, url: courseUrl, published_at }] : [];
  });
}

export async function fetchWebClassNotices(request, courseUrl) {
  const url = new URL(courseUrl);
  url.pathname = url.pathname.replace(/(?:\/+login\/*|\/+)$/, "") + "/api/timeline/messages";
  url.search = "";
  url.hash = "";
  const notices = [];
  let incomplete = false;
  let expectedPages;
  for (let page = 1; page <= 10; page++) {
    if (page > 1) url.searchParams.set("page", String(page));
    try {
      const response = await request.get(url.href, { maxRedirects: 0, timeout: 10000 });
      try {
        if (response.status() !== 200) throw new UniversityFetchError("WEBCLASS_NOTICES_UNAVAILABLE", `WebClass notices returned HTTP ${response.status()}.`);
        const json = await response.json();
        const parsed = parseWebClassNoticePage(json, courseUrl);
        if (json.requestPage !== page || (page > 1 && page > json.totalPages)) {
          return { notices, complete: false, pages_read: page - 1, reason: "unexpected_page" };
        }
        expectedPages ??= json.totalPages;
        incomplete ||= parsed.length !== json.records.length || json.totalPages !== expectedPages ||
          (json.totalPages > 0 && !json.records.length);
        notices.push(...parsed);
        if (page >= json.totalPages) return {
          notices, complete: !incomplete, pages_read: page, ...(incomplete ? { reason: "incomplete_feed" } : {}),
        };
      } finally {
        await response.dispose();
      }
    } catch (error) {
      return { notices, complete: false, pages_read: page - 1, reason: error.code ?? "SOURCE_ERROR", message: error.message };
    }
  }
  return { notices, complete: false, pages_read: 10, reason: "page_limit" };
}
