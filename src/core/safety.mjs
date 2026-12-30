import { createAudit, operationAudit } from "./audit.mjs";
export { createAudit };
import { SafetyViolationError } from "./schema.mjs";

const ALLOWED_HOSTS = new Set([
  "hoppii2025.hosei.ac.jp",
  "lms2025.hosei.ac.jp",
  "cms.cis.k.hosei.ac.jp",
]);

/**
 * Patterns that ALWAYS represent state-mutating LMS operations (submissions, quiz attempts,
 * attendance registration, forum posting, feedback completion, enrollments, deletions).
 * Blocked in ALL layers (Layer 1, Layer 2, Layer 3) and at the Playwright network route level.
 */
export const ALWAYS_FORBIDDEN_URL_PATTERNS = [
  /\/mod\/quiz\/(startattempt|attempt|processattempt|summary)\.php/i,
  /\/mod\/assign\/.*action=(editsubmission|submit|savesubmission|removesubmission|confirm)/i,
  /\/mod\/attendance\/(attendance|take)\.php/i,
  /\/mod\/forum\/post\.php/i,
  /\/mod\/choice\/view\.php.*[?&]action=/i,
  /\/mod\/feedback\/complete\.php/i,
  /\/enrol\//i,
  /\/webclass\/qstn_/i,
  /\/webclass\/rpt_/i,
  /\/portal\/u008\/(?:changeNoticeDetailStatus|sendNotice)\.php/i,
  /\/portal\/u002\/message(?:NewFolder|DelFolder)\.php/i,
  /\/portal\/u009\/scheduleFormDialog\.php/i,
  /\/portal\/logout\.php/i,
  /[?&](action|mode)=(submit|delete|edit|post|enroll|unenroll|start|attempt)/i,
];

/**
 * Additional patterns blocked during Layer 1 enumeration (never open individual contents while listing).
 */
const ENUMERATION_EXTRA_FORBIDDEN_PATTERNS = [
  /\/webclass\/do_contents\.php/i,
  /\/webclass\/txtbk_show_chapter\.php/i,
];

export function isAlwaysForbiddenUrl(rawUrl) {
  return ALWAYS_FORBIDDEN_URL_PATTERNS.some((pattern) => pattern.test(String(rawUrl || "")));
}

function assertAllowedLmsHttpsUrl(rawUrl, allowIdp = false) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SafetyViolationError(`Invalid navigation URL: ${rawUrl}`, { url: rawUrl });
  }

  if (parsed.protocol !== "https:") {
    throw new SafetyViolationError(`Non-HTTPS navigation blocked: ${rawUrl}`, { url: rawUrl });
  }

  if (!ALLOWED_HOSTS.has(parsed.hostname) && !(allowIdp && parsed.hostname === "idp.hosei.ac.jp")) {
    throw new SafetyViolationError(
      `Navigation outside allowed LMS hosts blocked: ${parsed.hostname}`,
      {
        url: rawUrl,
        host: parsed.hostname,
      }
    );
  }

  return parsed;
}

/**
 * Assert that a URL is safe for read-only navigation during Layer 1 enumeration.
 */
export function assertReadOnlyNavigationUrl(rawUrl) {
  assertAllowedLmsHttpsUrl(rawUrl);

  for (const pattern of [...ALWAYS_FORBIDDEN_URL_PATTERNS, ...ENUMERATION_EXTRA_FORBIDDEN_PATTERNS]) {
    if (pattern.test(rawUrl)) {
      throw new SafetyViolationError(
        `Read-only policy blocked potentially mutating URL: ${rawUrl}`,
        { url: rawUrl, pattern: String(pattern) }
      );
    }
  }
}

/**
 * Assert that a URL is safe for Layer 2 (resolve_items) read-only inspection.
 * Allows WebClass `do_contents.php` / `txtbk_show_chapter.php` ONLY for non-quiz, non-assignment items.
 * Quiz start/attempt and assignment submission URLs are ALWAYS blocked.
 */
export function assertSafeResolveUrl(rawUrl, { kindHint = "unknown" } = {}) {
  assertAllowedLmsHttpsUrl(rawUrl);

  for (const pattern of ALWAYS_FORBIDDEN_URL_PATTERNS) {
    if (pattern.test(rawUrl)) {
      throw new SafetyViolationError(
        `Read-only policy blocked state-mutating URL during resolve: ${rawUrl}`,
        { url: rawUrl, pattern: String(pattern) }
      );
    }
  }

  // Never open WebClass do_contents.php for quiz or assignment items (could start an attempt/timer)
  if (
    (kindHint === "quiz" || kindHint === "assignment") &&
    /\/webclass\/do_contents\.php/i.test(rawUrl)
  ) {
    throw new SafetyViolationError(
      `Blocked opening WebClass do_contents.php for ${kindHint} item to prevent unintended attempt/state change: ${rawUrl}`,
      { url: rawUrl, kind_hint: kindHint }
    );
  }
}

/**
 * Assert that a URL is safe for Layer 3 (fetch_items) artifact download.
 */
export function assertSafeDownloadUrl(rawUrl) {
  const url = assertAllowedLmsHttpsUrl(rawUrl);
  const allowedFile = url.hostname === "cms.cis.k.hosei.ac.jp"
    ? /^\/(?:pluginfile\.php\/|mod\/(?:folder\/download_folder|resource\/view)\.php$)/.test(url.pathname)
    : url.hostname === "lms2025.hosei.ac.jp" &&
      /^\/webclass\/(?:data\/|file_down\.php$|download\.php\/)/.test(url.pathname);
  if (!allowedFile || !readEndpoint(url) || isAlwaysForbiddenUrl(decodeURIComponent(url.href)) ||
      url.username || url.password || url.port || /%(?:25|2f|5c)/i.test(url.pathname)) {
    throw new SafetyViolationError("Unapproved artifact endpoint");
  }
}

const SAFE_LEARNING_TYPE_LABELS = /^(資料|教材|講義|ファイル|配布|コンテンツ)$/;
const FORBIDDEN_START_TYPE_LABELS = /テスト|試験|小テスト|アンケート|クイズ|レポート|課題|出席|掲示板|フォーラム/i;
const FORBIDDEN_START_PAGE_TEXT =
  /制限時間|受験|解答|回答|提出|小テスト|テストを開始|試験|アンケート|レポート|得点|採点|残り時間|回数制限|回答期限|提出期限|評点|確認テスト/i;

/**
 * Determine whether an intermediate "開始" (start) page (such as WebClass show_info.php)
 * is unambiguously a safe read-only learning material viewing start.
 * NEVER allows clicking "開始" on quizzes, exams, surveys, reports, or ambiguous pages.
 */
export function classifyStartIntermediatePage({
  typeLabel = "",
  kindHint = "unknown",
  pageTitle = "",
  pageText = "",
  formAction = "",
  formMethod = "post",
  pageUrl = "",
} = {}) {
  const label = String(typeLabel || "").trim();
  const title = String(pageTitle || "").trim();
  const text = String(pageText || "").trim();
  const action = String(formAction || "").trim();
  const url = String(pageUrl || "").trim();

  if (kindHint === "quiz" || kindHint === "assignment" || kindHint === "forum") {
    return {
      safeToStart: false,
      reason: `BLOCKED_KIND_HINT: kind_hint="${kindHint}" is not a read-only learning material.`,
    };
  }

  if (label && FORBIDDEN_START_TYPE_LABELS.test(label)) {
    return {
      safeToStart: false,
      reason: `BLOCKED_TYPE_LABEL: type_label="${label}" indicates an assessment/submission/survey.`,
    };
  }

  if (title && FORBIDDEN_START_TYPE_LABELS.test(title)) {
    return {
      safeToStart: false,
      reason: `BLOCKED_PAGE_TITLE: page title="${title}" indicates an assessment/submission/survey.`,
    };
  }

  if (
    isAlwaysForbiddenUrl(action) ||
    isAlwaysForbiddenUrl(url) ||
    /\/webclass\/(qstn_|rpt_|enq_)/i.test(action + " " + url)
  ) {
    return {
      safeToStart: false,
      reason: `BLOCKED_FORM_ACTION: action="${action}" matches a forbidden state-changing endpoint.`,
    };
  }

  const textMatch = text.match(FORBIDDEN_START_PAGE_TEXT);
  if (textMatch) {
    return {
      safeToStart: false,
      reason: `BLOCKED_PAGE_TEXT: detected "${textMatch[0]}" on intermediate start page.`,
    };
  }

  const labelOk = label
    ? SAFE_LEARNING_TYPE_LABELS.test(label)
    : kindHint === "file" || kindHint === "content";
  const titleOk = SAFE_LEARNING_TYPE_LABELS.test(title);
  const actionOk = formMethod === "post" && isMaterialStartEndpoint(URL.parse(action));

  if (labelOk && titleOk && actionOk) {
    return {
      safeToStart: true,
      reason: `SAFE_LEARNING_CONTENT_START: verified type_label="${label || kindHint}", title="${title}", show_info.php viewing start.`,
    };
  }

  return {
    safeToStart: false,
    reason: `AMBIGUOUS_START_PAGE: could not unambiguously confirm read-only viewing start (type_label="${label}", title="${title}", action="${action}").`,
  };
}

/** Install before opening a page, so frames, popups and background requests share policy. */
export async function installReadOnlyRouteGuard(context, { hoppiiConsentHistory } = {}) {
  const audit = operationAudit();
  let oneShotPostMatcher = null;
  let materialEntry = null;
  let safeStartContentsId = null;
  let loginPost = null;
  let webClassLoginFrame = null;
  let consentCheck = null;
  let displayedConsent = null;
  let consentAgree = null;
  const handler = async (route) => {
    const req = route.request();
    try {
      const loginOrigin = requestLoginOrigin(req, webClassLoginFrame);
      const approvedLoginPost = req.method() === "POST" && isArmedLoginRequest(req, loginPost);
      const consentFrame = webClassLoginFrame;
      const isConsentPage = Boolean(
        consentFrame && loginOrigin === IDP && req.method() === "POST" &&
        !req.isNavigationRequest() && new URL(consentFrame.url()).pathname === "/openam/saml2/consent/"
      );
      const attributesRecord = isConsentPage ? consentRecord(req, "getAttributes") : null;
      if (attributesRecord) {
        const documentUrl = consentFrame.url();
        if (displayedConsent?.documentUrl !== documentUrl) {
          displayedConsent = { documentUrl, records: new Set(), readyRecord: null };
        }
        displayedConsent.records.add(attributesRecord);
        if (displayedConsent.records.size > 1) consentAgree = null;
      }
      const observedConsent = displayedConsent;
      const consent = hoppiiConsentHistory && isConsentPage
        ? readConsentRequest(req, hoppiiConsentHistory) : null;
      const approvedConsentReuse = consent?.reusesHistory && consentCheck?.verified &&
        consent.record === consentCheck.record;
      const approvedConsentAgree = Boolean(
        consentAgree && consentFrame === consentAgree.frame && isConsentPage &&
        consentFrame.url() === consentAgree.documentUrl &&
        consentRecord(req, "agree") === consentAgree.record
      );
      if (consent) consentCheck = consent.checksHistory ? consent : null;
      const matchedSafeStart = req.method() === "POST" && Boolean(oneShotPostMatcher?.(req.url(), req.postData()));
      const activeSafeStartContentsId = req.method() === "GET" && req.isNavigationRequest() ? safeStartContentsId : null;
      authorizeRequest(audit, req.url(), req.method(), req.postData(), {
        staticResource: !req.isNavigationRequest(), safeStart: oneShotPostMatcher, materialEntry,
        safeStartContentsId: activeSafeStartContentsId,
        approvedLoginPost, loginOrigin,
        approvedConsentReuse: Boolean(approvedConsentReuse || approvedConsentAgree),
      });
      if (matchedSafeStart) {
        oneShotPostMatcher = null;
        safeStartContentsId = extractMaterialContentsId(materialEntry);
      }
      if (activeSafeStartContentsId && new URL(req.url()).pathname === "/webclass/do_contents.php") {
        safeStartContentsId = null;
      }
      if (approvedLoginPost) loginPost = null;
      if (approvedConsentAgree) {
        consentAgree = null;
        displayedConsent = null;
      }
      // Browser routing does not intercept every native redirect. Consume a single
      // response and issue navigation redirects as new, independently guarded GETs.
      const response = await route.fetch({ maxRedirects: 0 });
      try {
        if (attributesRecord && response.status() === 200 && observedConsent === displayedConsent) {
          observedConsent.readyRecord = attributesRecord;
        }
        // OpenAM continues with an empty agree request after it validates saved
        // history and confirms that no attributes require a new decision.
        if (consent?.checksHistory && response.status() === 200) {
          const attributes = await response.json().catch(() => null);
          if (Array.isArray(attributes) && attributes.length === 0 && consent === consentCheck) {
            consentCheck.verified = true;
          }
        }
        const location = response.headers().location;
        if (location && response.status() >= 300 && response.status() < 400) {
          if (!req.isNavigationRequest() || (req.method() === "POST" && ![301, 302, 303].includes(response.status()))) throw new Error("Unexpected redirect");
          const next = new URL(location, req.url());
          if (next.protocol !== "https:") throw new Error("Unsafe redirect");
          const html = next.href.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<","&lt;");
          await route.fulfill({ status: 200, contentType: "text/html", body: `<meta http-equiv="refresh" content="0;url=${html}">` });
        } else {
          await route.fulfill({ response });
        }
      } finally { await response.dispose(); }
    } catch { await route.abort("blockedbyclient").catch(() => {}); }
  };

  await context.route("**/*", handler);
  return {
    audit,
    setWebClassLoginFrame(frame) {
      webClassLoginFrame = frame;
      consentCheck = null;
      displayedConsent = null;
      consentAgree = null;
    },
    canApproveConsent(frame) {
      return Boolean(frame && frame === webClassLoginFrame &&
        displayedConsent?.documentUrl === frame.url() &&
        displayedConsent.records.size === 1 && displayedConsent.readyRecord);
    },
    allowOnceConsentAgree(frame) {
      consentAgree = this.canApproveConsent(frame) ? {
        frame, documentUrl: displayedConsent.documentUrl, record: displayedConsent.readyRecord,
      } : null;
      return Boolean(consentAgree);
    },
    allowLoginPost(frame, address) {
      loginPost = frame ? { frame, documentUrl: frame.url(), address } : null;
    },
    allowMaterialEntry(url) {
      materialEntry = url;
      safeStartContentsId = null;
    },
    allowOnceSafeStartPost(matcher) {
      oneShotPostMatcher = matcher;
      safeStartContentsId = null;
    },
    clearSafeStartPost() {
      oneShotPostMatcher = null;
      safeStartContentsId = null;
    },
    async remove() {
      oneShotPostMatcher = null;
      safeStartContentsId = null;
      await context.unroute("**/*", handler).catch(() => {});
    },
  };
}

const IDP = "https://idp.hosei.ac.jp";
const PORTAL = "https://hoppii2025.hosei.ac.jp";
const WEBCLASS = "https://lms2025.hosei.ac.jp";

function isMaterialStartEndpoint(url) {
  return url?.origin === WEBCLASS && !url.username && !url.password &&
    onlyParams(url, ["set_contents_id", "contents_id", "group_id", "acs_", "mbl", "page", "language", "rnd"]) &&
    (url.pathname === "/webclass/show_info.php" || url.pathname.startsWith("/webclass/mbl.php/textbooks/"));
}

function extractMaterialContentsId(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== WEBCLASS || parsed.username || parsed.password) return null;
  const setIds = parsed.searchParams.getAll("set_contents_id");
  const cIds = parsed.searchParams.getAll("contents_id");
  if (setIds.length > 1 || cIds.length > 1) return null;
  const ids = [...setIds, ...cIds];
  if (ids.length === 0) return null;
  if (ids.some((id) => !id || !id.trim() || id !== ids[0])) return null;
  return ids[0];
}

function isMaterialStartForm(url, body, materialEntry) {
  if (!isMaterialStartEndpoint(url) || typeof body !== "string") return false;
  const params = new URLSearchParams(body);
  const allowed = ["next", "acs_", "contents_id", "set_contents_id", "group_id", "mbl", "page"];
  if (!params.has("next") || !onlyParams(params, allowed)) return false;
  const expected = extractMaterialContentsId(materialEntry);
  if (!expected) return false;
  const ids = [
    ...url.searchParams.getAll("set_contents_id"),
    ...url.searchParams.getAll("contents_id"),
    ...params.getAll("set_contents_id"),
    ...params.getAll("contents_id"),
  ];
  if (ids.length === 0) return false;
  return ids.every(id => id && id === expected);
}
const CONSENT_RECORD = /^\/openam\/json\/saml2\/consent\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SAFE_START_DO_CONTENTS_PARAMS = [
  "set_contents_id",
  "reset_status",
  "acs_",
  "language",
  "rnd",
  "content_mode",
  "mbl",
  "start_from_show_info",
];

function consentRecord(request, action) {
  const url = new URL(request.url());
  return url.origin === IDP && CONSENT_RECORD.test(url.pathname) &&
    onlyParams(url, ["_action"]) && url.searchParams.get("_action") === action ? url.pathname : null;
}

function readConsentRequest(request, savedHistory) {
  const url = new URL(request.url());
  if (url.origin !== IDP || !CONSENT_RECORD.test(url.pathname) || !onlyParams(url, ["_action"])) return null;
  const action = url.searchParams.get("_action");
  let body;
  try { body = JSON.parse(request.postData()); } catch { return { record: url.pathname }; }
  const matchesHistory = body?.history === savedHistory;
  return {
    record: url.pathname,
    checksHistory: action === "getAttributes" && matchesHistory && Object.keys(body).length === 1,
    reusesHistory: action === "agree" && matchesHistory && Object.keys(body).length === 2 &&
      Array.isArray(body.attributes) && body.attributes.length === 0,
  };
}

function auditAddress(url) {
  if (!url) return "(invalid)";
  const path = url.pathname
    .replace(/^(\/openam\/json\/users\/).+$/, "$1[REDACTED]")
    .replace(/^(\/openam\/json\/saml2\/consent\/).+$/, "$1[REDACTED]");
  return url.origin + path;
}

function isArmedLoginRequest(request, loginPost) {
  if (!loginPost || request.url() !== loginPost.address || !request.isNavigationRequest()) return false;
  try {
    const frame = request.frame();
    return frame === loginPost.frame && frame.url() === loginPost.documentUrl;
  } catch { return false; }
}

function requestLoginOrigin(request, loginFrame) {
  if (!loginFrame) return null;
  try {
    const frame = request.frame();
    if (frame !== loginFrame) return null;
    const page = new URL(frame.url());
    return [IDP, PORTAL, WEBCLASS].includes(page.origin) ? page.origin : null;
  } catch { return null; }
}

function isWebClassAuthenticationPost(url, body, loginOrigin) {
  if (!loginOrigin) return false;
  if (loginOrigin === PORTAL &&
      ((url.origin === PORTAL && url.pathname === "/portal/u027/link_001.php") ||
       (url.origin === WEBCLASS && url.pathname === "/webclass/singlesignon.php"))) return true;
  if (loginOrigin !== IDP) return false;
  if (url.origin === IDP && url.pathname === "/openam/json/authenticate") return true;
  if (url.origin === IDP && url.pathname === "/openam/json/users") {
    return onlyParams(url, ["_action", "realm"]) &&
      ["idFromSession", "validateGoto"].includes(url.searchParams.get("_action"));
  }
  if (url.origin === IDP && CONSENT_RECORD.test(url.pathname)) {
    return onlyParams(url, ["_action"]) && url.searchParams.get("_action") === "getAttributes";
  }
  if ([PORTAL, WEBCLASS].includes(url.origin) && url.pathname === "/Shibboleth.sso/SAML2/POST" && !url.search) {
    const form = new URLSearchParams(body ?? "");
    return Boolean(form.get("SAMLResponse")) && [...form.keys()].every(key =>
      ["SAMLResponse", "RelayState"].includes(key) && form.getAll(key).length === 1);
  }
  return false;
}

const courseState = "core_courseformat_get_state";
const enrolled = "core_course_get_enrolled_courses_by_timeline_classification";
function readOnlyAjax(url, method, body) {
  if (method !== "POST" || url.origin !== "https://cms.cis.k.hosei.ac.jp" || url.pathname !== "/lib/ajax/service.php") return false;
  try {
    const calls = typeof body === "string" ? JSON.parse(body) : body;
    if (!Array.isArray(calls) || calls.length !== 1) return false;
    const [{ methodname, args }] = calls;
    if (!onlyParams(url, ["sesskey","info"]) || methodname !== url.searchParams.get("info")) return false;
    if (methodname === courseState) return Object.keys(args).length === 1 && Number.isSafeInteger(args.courseid);
    return methodname === enrolled && args.classification === "all" && args.offset === 0 && args.limit === 0 && args.sort === "fullname" &&
      args.customfieldname === "" && args.customfieldvalue === "" &&
      Object.keys(args).every(key => ["offset","limit","classification","sort","customfieldname","customfieldvalue"].includes(key));
  } catch { return false; }
}

export function isLoginEndpoint(url) {
  return (url.origin === "https://cms.cis.k.hosei.ac.jp" && url.pathname === "/login/index.php") ||
    (url.origin === "https://idp.hosei.ac.jp" && /^\/openam\/(?:UI\/Login|json\/authenticate)$/.test(url.pathname));
}

function onlyParams(url, allowed) {
  const params = url instanceof URLSearchParams ? url : url.searchParams;
  return [...params.keys()].every(key => allowed.includes(key) && params.getAll(key).length === 1);
}

function readEndpoint(url, materialEntry, loginOrigin, safeStartContentsId) {
  const p = decodeURIComponent(url.pathname);
  if (isLoginEndpoint(url)) return true;
  if (url.origin === "https://idp.hosei.ac.jp") {
    if (loginOrigin === IDP && ["/openam/SSORedirect/metaAlias/usr/idp1", "/openam/saml2/consent/", "/openam/json/usr/saml2/metadata/uiinfo"].includes(p)) return true;
    if (loginOrigin === IDP && /^\/openam\/json\/users\/[a-z0-9]+$/i.test(p)) return onlyParams(url, ["_fields", "realm"]);
    return ["/idp/profile/SAML2/Redirect/SSO", "/openam/XUI/", "/openam/json/serverinfo/*"].includes(p) ||
      /^\/openam\/XUI\/(?:locales|partials|templates)\/[\w./-]+\.(?:html|json)$/.test(p);
  }
  if (url.pathname === "/webclass/do_contents.php") {
    if (url.origin !== WEBCLASS) return false;
    if (onlyParams(url, ["set_contents_id", "reset_status", "acs_"]) && url.href === materialEntry) return true;
    return Boolean(
      safeStartContentsId &&
      url.searchParams.get("set_contents_id") === safeStartContentsId &&
      url.searchParams.get("start_from_show_info") === "true" &&
      onlyParams(url, SAFE_START_DO_CONTENTS_PARAMS)
    );
  }
  if (url.searchParams.has("action") || url.searchParams.has("mode")) return false;
  if (url.hostname === "cms.cis.k.hosei.ac.jp") {
    const readParams = {
      "/course/view.php": ["id", "section", "sectionid"],
      "/course/section.php": ["id"],
      "/my/courses.php": [],
      "/my/index.php": [],
    };
    if (/^\/mod\/(?:resource|folder|url|page|book|forum|quiz|assign|label)\/view\.php$/.test(p)) {
      return onlyParams(url, ["id", "chapterid", "redirect", "forceview", "section"]);
    }
    if (Object.hasOwn(readParams, p)) return onlyParams(url, readParams[p]);
    if (p.startsWith("/pluginfile.php/")) return onlyParams(url, ["forcedownload", "embed", "preview"]);
    if (p === "/mod/folder/download_folder.php") return onlyParams(url, ["id", "sesskey"]);
    return /^\/(?:theme\/(?:styles|image|javascript)|lib\/(?:javascript|requirejs))\.php(?:\/|$)/.test(p);
  }
  if (url.hostname === "lms2025.hosei.ac.jp") {
    if (p.startsWith("/webclass/data/")) return !/\.(?:php|cgi)(?:\/|$)/i.test(p) && !url.search;
    return /^\/webclass\/(?:$|(?:index|login|show_frame|show_info|txtbk_frame|txtbk_menu|txtbk_show_chapter|txtbk_show_text|file_down|loadit)\.php$|course\.php\/[\w-]+(?:\/(?:login)?)?$|download\.php\/|mbl\.php\/textbooks\/)/.test(p);
  }
  if (url.origin === PORTAL && loginOrigin && ["/portal/login.php", "/portal/u001/index.php"].includes(p)) return true;
  return url.origin === PORTAL && /^\/portal\/(?:$|(?:login\/login|(?:[^/]+\/)*Parm)\.php$)/.test(p);
}

const HOPPII_LIST_ENDPOINTS = Object.freeze({
  "/portal/u002/getMessagePaging.php": {
    method: "getMessagePaging",
    keys: new Set([
      "method", "type", "ku_id", "user_idx", "user_folder_id", "filter_string",
      "category_cd", "msg_open_div", "msg_field", "page", "sendsect", "sendname",
      "thread_mode", "page_disp", "tree_prev_type", "schedule_date", "schedule_date_period",
    ]),
  },
  "/portal/u002/getRecieveMessageList.php": {
    method: "getRecieveMessageList",
    keys: new Set([
      "method", "ku_id", "user_idx", "folder_id", "filter_string",
      "category_cd", "msg_open_div", "msg_field", "page", "sendsect", "sendname",
      "thread_mode", "page_disp", "tree_prev_type", "schedule_date", "schedule_date_period",
    ]),
  },
  "/portal/u002/getSendMessageList.php": {
    method: "getSendMessageList",
    keys: new Set([
      "method", "ku_id", "user_idx", "folder_id", "filter_string",
      "category_cd", "msg_open_div", "msg_field", "page", "sendsect", "sendname",
      "thread_mode", "page_disp", "tree_prev_type", "schedule_date", "schedule_date_period",
    ]),
  },
  "/portal/u008/getNoticeList.php": {
    method: "getNoticeList",
    keys: new Set([
      "method", "type", "cate", "gadget", "list", "history",
      "keyword", "year", "page", "showstudent", "save", "m",
    ]),
  },
  "/portal/u008/getNoticePaging.php": {
    method: "getNoticePaging",
    keys: new Set([
      "method", "filter_string", "type", "cate", "history",
      "keyword", "year", "page", "showstudent",
    ]),
  },
});

const HOPPII_DETAIL_ENDPOINTS = Object.freeze({
  "/portal/u002/getRecieveMessage.php": {
    method: "getRecieveMessage",
    keys: new Set(["method", "user_idx", "msg_idx", "msg_get_all"]),
    numericRequired: ["user_idx", "msg_idx"],
  },
  "/portal/u002/getSendMessage.php": {
    method: "getSendMessage",
    keys: new Set(["method", "user_idx", "msg_idx", "msg_get_all"]),
    numericRequired: ["user_idx", "msg_idx"],
  },
  "/portal/u008/getNoticeDetailBody.php": {
    method: "getNoticeDetail",
    keys: new Set(["method", "notice_idx", "history"]),
    numericRequired: ["notice_idx"],
  },
});

function isHoppiiReadOnlyAjax(url, method, body, scope) {
  if (method !== "POST" || url.origin !== PORTAL || url.search || typeof body !== "string") return false;
  const table = scope === "list" ? HOPPII_LIST_ENDPOINTS : scope === "detail" ? HOPPII_DETAIL_ENDPOINTS : null;
  if (!table || !Object.hasOwn(table, url.pathname)) return false;
  const spec = table[url.pathname];
  const form = new URLSearchParams(body);
  const keys = [...form.keys()];
  if (!keys.length || !keys.every(key => spec.keys.has(key) && form.getAll(key).length === 1)) return false;
  if (form.get("method") !== spec.method) return false;
  if (scope === "list") {
    const exact = (names) => keys.length === names.length && names.every(key => form.has(key));
    const empty = (...names) => names.every(key => form.get(key) === "");
    const pageOk = /^[1-9]\d{0,3}$/.test(form.get("page"));
    if (url.pathname.startsWith("/portal/u002/")) {
      const paging = spec.method === "getMessagePaging";
      const type = paging ? form.get("type") : spec.method === "getSendMessageList" ? "1" : "0";
      const folder = form.get(paging ? "user_folder_id" : "folder_id");
      return keys.length === spec.keys.size && pageOk &&
        (type === "0" ? ["0", "2"].includes(folder) : type === "1" && ["1", "2", "98"].includes(folder)) &&
        empty("ku_id", "user_idx", "filter_string", "category_cd", "msg_open_div", "sendsect", "sendname", "thread_mode") &&
        /^[1-9]\d{0,2}$/.test(form.get("page_disp")) &&
        ["0", "1", "2"].includes(form.get("tree_prev_type")) &&
        form.get("msg_field") === "1" && /^\d{4}-\d{2}-\d{2}$/.test(form.get("schedule_date")) &&
        form.get("schedule_date_period") === "month";
    }
    if (form.get("type") !== "99" || !empty("cate")) return false;
    const base = ["method", "type", "cate", "gadget", "list"];
    const paging = spec.method === "getNoticePaging";
    if (!paging && form.get("gadget") !== "0") return false;
    if (!paging && form.get("list") === "1") return exact(base);
    if (!pageOk || !empty("keyword") || form.get("history") !== "1" || !/^(?:20\d{2})?$/.test(form.get("year"))) return false;
    if (paging) return keys.length === spec.keys.size && empty("filter_string") && form.get("showstudent") === "0";
    const history = [...base, "history", "keyword", "year", "page"];
    if (form.get("list") === "2") return exact([...history, "showstudent"]) && form.get("showstudent") === "0";
    return form.get("list") === "3" && exact([...history, "save", "m"]) &&
      form.get("save") === "1" && form.get("m") === "save";
  }
  if (form.has("history") && !["0", "1"].includes(form.get("history"))) return false;
  if (form.has("msg_get_all") && !["0", "1", ""].includes(form.get("msg_get_all"))) return false;
  return spec.numericRequired.every(key => /^\d{1,20}$/.test(form.get(key) || ""));
}

export function authorizeRequest(audit, raw, method, body, { safeStart, materialEntry, safeStartContentsId, approvedLoginPost, loginOrigin, approvedConsentReuse, artifactOnly, webClassTimeline = false, hoppiiRead = null, staticResource = false } = {}) {
  audit.total_requests++;
  let url;
  try {
    url = assertAllowedLmsHttpsUrl(raw, true);
    if (!isAlwaysForbiddenUrl(decodeURIComponent(url.href)) &&
        !url.username && !url.password && !url.port && !/%(?:25|2f|5c)/i.test(url.pathname)) {
      if (artifactOnly) assertSafeDownloadUrl(raw);
      const staticLoader = staticResource && url.origin === WEBCLASS &&
        ["/webclass/css/loader.php", "/webclass/js/loader.php"].includes(url.pathname) &&
        !url.searchParams.has("action") && !url.searchParams.has("mode");
      // Only the explicit notice reader can request this authenticated GET.
      if (webClassTimeline && method === "GET" && url.origin === WEBCLASS &&
          onlyParams(url, ["page"]) && (!url.search || /^[1-9]\d?$/.test(url.searchParams.get("page"))) &&
          /^\/webclass\/course\.php\/\d{2}_[A-Z]\d{4}_[\w-]+\/api\/timeline\/messages$/.test(url.pathname)) return;
      if (hoppiiRead && isHoppiiReadOnlyAjax(url, method, body, hoppiiRead)) return;
      if (["GET","HEAD"].includes(method) && (readEndpoint(url, materialEntry, loginOrigin, safeStartContentsId) || staticLoader ||
          (staticResource && !/\.php(?:\/|$)/i.test(url.pathname) && /\.(?:css|js|png|jpeg|jpg|gif|ico|svg|woff2?|ttf)$/i.test(url.pathname)))) return;
      if (method === "POST" && (isWebClassAuthenticationPost(url, body, loginOrigin) ||
          (approvedConsentReuse && loginOrigin === IDP && url.origin === IDP && CONSENT_RECORD.test(url.pathname) &&
            onlyParams(url, ["_action"]) && url.searchParams.get("_action") === "agree") ||
          (isLoginEndpoint(url) && approvedLoginPost))) {
        (audit.authentication_requests ??= []).push({ method, url: auditAddress(url) });
        return;
      }
      if (readOnlyAjax(url, method, body)) return;
      if (method === "POST" && safeStart?.(url.href, body) && isMaterialStartForm(url, body, materialEntry)) {
        audit.allowed_safe_starts.push({ method, url: url.origin + url.pathname });
        return;
      }
    }
  } catch { /* Malformed and unsupported addresses fail closed. */ }
  audit.mutating_requests_attempted++;
  audit.blocked_requests.push({ method, url: auditAddress(url), reason: "UNAPPROVED_REQUEST" });
  throw new SafetyViolationError("Unapproved LMS request", { method });
}

export function auditedRequest(context, audit, scope = {}) {
  const send = async (method, raw, options = {}) => {
    let target = raw;
    for (let hop = 0; hop < 10; hop++) {
      authorizeRequest(audit, target, method, options.data, scope);
      const response = await context[method.toLowerCase()](target, { ...options, maxRedirects: 0 });
      if (options.maxRedirects === 0) return response;
      const location = response.headers().location;
      if (!location || response.status() < 300 || response.status() >= 400) return response;
      await response.dispose();
      if (method === "POST") throw new SafetyViolationError("RPC redirect refused");
      target = new URL(location, target).href;
    }
    throw new SafetyViolationError("Too many LMS redirects");
  };
  return Object.fromEntries(["get","head","post"].map(method => [method, (url, opts) => send(method.toUpperCase(), url, opts)]));
}
