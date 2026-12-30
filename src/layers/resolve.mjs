import { load } from "cheerio";
import { normalizeUrl } from "../core/id.mjs";
import { redactText, staticMaterialHtml } from "../core/redact.mjs";
import { listSiteItems, resolveSiteItem } from "../sources/site.mjs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DedicatedBrowser } from "../browser/context.mjs";
import {
  SOURCES,
  DEFAULT_URLS,
  UniversityFetchError,
  SafetyViolationError,
  SessionRequiredError,
  buildResolvedItem,
  hasIncompleteListing,
} from "../core/schema.mjs";
import { loadLedger } from "../core/ledger.mjs";
import { formatSessionRequiredGuidance } from "../core/keychain.mjs";
import {
  assertSafeResolveUrl,
  assertSafeDownloadUrl,
  classifyStartIntermediatePage,
} from "../core/safety.mjs";
import { mapWithConcurrency } from "../core/concurrency.mjs";
import { isBrowserErrorHtml, isLoginOrErrorHtml } from "../core/verify.mjs";
import { prepareSources, withMoodleVpnFallback } from "../core/vpn.mjs";
import { buildDateSectionMap } from "../core/session.mjs";
import { listWebClassItemsWithPage } from "../sources/webclass.mjs";
import {
  listMoodleItemsWithPage,
  getRecentMoodleCourseSnapshot,
  mapMoodleModnameToKind,
} from "../sources/moodle.mjs";

const VIDEO_IFRAME_PATTERNS = [
  /youtube\.com|youtu\.be/i,
  /vimeo\.com/i,
  /panopto/i,
  /microsoftstream|web\.microsoftstream|sharepoint\.com.*stream/i,
  /kaltura|brightcove|jstream|eq\.stream/i,
];

const MIME_BY_EXT = {
  ".pdf": "application/pdf",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".zip": "application/zip",
  ".ipynb": "application/x-ipynb+json",
  ".py": "text/x-python",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".htm": "text/html",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

/**
 * Minimal UTF-8 byte-accurate PHP serialize() parser for WebClass TxtbkSession[persistentValues].
 */
export function parsePhpSerialized(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ""), "utf8");
  let offset = 0;

  function readUntil(byteVal) {
    const idx = buf.indexOf(byteVal, offset);
    if (idx === -1) throw new Error("Unexpected EOF in PHP serialized payload");
    const slice = buf.subarray(offset, idx).toString("utf8");
    offset = idx + 1;
    return slice;
  }

  function parseValue() {
    if (offset >= buf.length) throw new Error("Unexpected EOF");
    const type = String.fromCharCode(buf[offset++]);
    if (type === "N") {
      if (buf[offset++] !== 0x3b) throw new Error("Expected ';' after N");
      return null;
    }
    if (buf[offset++] !== 0x3a) throw new Error(`Expected ':' after type ${type}`);

    if (type === "i") {
      return Number(readUntil(0x3b));
    }
    if (type === "d") {
      return Number(readUntil(0x3b));
    }
    if (type === "b") {
      return readUntil(0x3b) === "1";
    }
    if (type === "s") {
      const byteLen = Number(readUntil(0x3a));
      if (buf[offset++] !== 0x22) throw new Error('Expected opening quote for string');
      const val = buf.subarray(offset, offset + byteLen).toString("utf8");
      offset += byteLen;
      if (buf[offset++] !== 0x22) throw new Error('Expected closing quote for string');
      if (buf[offset++] !== 0x3b) throw new Error("Expected ';' after string");
      return val;
    }
    if (type === "a") {
      const count = Number(readUntil(0x3a));
      if (buf[offset++] !== 0x7b) throw new Error("Expected '{' for array");
      const obj = {};
      for (let i = 0; i < count; i++) {
        const k = parseValue();
        const v = parseValue();
        obj[k] = v;
      }
      if (buf[offset++] !== 0x7d) throw new Error("Expected '}' after array");
      return obj;
    }
    throw new Error(`Unsupported PHP serialized type: ${type}`);
  }

  return parseValue();
}

export function guessMimeFromName(name = "") {
  const ext = path.extname(String(name || "").split("?")[0]).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function truncateUtf8Bytes(text, maxBytes) {
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

export function sanitizeFilename(raw, fallback = "artifact", maxBytes = 150) {
  const cleaned = redactText(String(raw || ""))
    .replace(/[\r\n\t]/g, " ")
    .replace(/[\/\\:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  const base = !cleaned || /^\.+$/.test(cleaned) ? fallback : cleaned;
  if (Buffer.byteLength(base, "utf8") <= maxBytes) return base;
  const rawExt = path.extname(base);
  const ext = rawExt && rawExt.length < base.length && /^\.[A-Za-z0-9_-]{1,12}$/.test(rawExt) ? rawExt : "";
  const stem = ext ? base.slice(0, -ext.length) : base;
  const stemBudget = Math.max(1, maxBytes - Buffer.byteLength(ext, "utf8"));
  const truncatedStem = truncateUtf8Bytes(stem, stemBudget).trim();
  if (!truncatedStem || /^\.+$/.test(truncatedStem)) {
    const safeFallback = truncateUtf8Bytes(fallback, stemBudget).trim() || "artifact";
    return `${safeFallback}${ext}`;
  }
  return `${truncatedStem}${ext}`;
}

export function parseContentDispositionFilename(headerValue = "") {
  if (!headerValue) return "";
  const starMatch = headerValue.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  if (starMatch) {
    try {
      return decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ""));
    } catch {
      return starMatch[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  const plainMatch = headerValue.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i);
  if (plainMatch) {
    const raw = (plainMatch[1] || plainMatch[2] || "").trim();
    // Fix UTF-8 bytes misinterpreted as ISO-8859-1 (common in Moodle Content-Disposition headers)
    if (/[\u0080-\u00ff]/.test(raw) && !/[^\u0000-\u00ff]/.test(raw)) {
      const decoded = Buffer.from(raw, "latin1").toString("utf8");
      if (!decoded.includes("\ufffd")) {
        return decoded;
      }
    }
    return raw;
  }
  return "";
}

function filenameFromUrl(rawUrl, fallback = "file") {
  try {
    const u = new URL(rawUrl);
    const explicit = u.searchParams.get("file_name") || u.searchParams.get("filename");
    if (explicit) return sanitizeFilename(explicit, fallback);
    const base = decodeURIComponent(path.basename(u.pathname || ""));
    if (base && !base.endsWith(".php")) return sanitizeFilename(base, fallback);
  } catch {
    // ignore
  }
  return sanitizeFilename(fallback, "file");
}

function isZipArtifact(name = "", mimeHint = "") {
  const ext = path.extname(String(name || "")).toLowerCase();
  const mime = String(mimeHint || "").split(";")[0].trim().toLowerCase();
  return ext === ".zip" || mime === "application/zip" || mime === "application/x-zip-compressed";
}

function formatInfoMarkdown({ heading, courseName, section, url, availability, dates = [], statusRows = [], intro = "", extraLines = [] }) {
  const lines = [`# ${heading}`, ""];
  if (courseName) lines.push(`- 科目: ${courseName}`);
  if (section) lines.push(`- セクション: ${section}`);
  if (url) lines.push(`- URL: ${url}`);
  if (availability) lines.push(`- 表示情報: ${availability}`);
  for (const d of dates) {
    if (d) lines.push(`- ${d}`);
  }
  if (statusRows.length > 0) {
    lines.push("", "## ステータス");
    for (const row of statusRows) {
      if (row.length >= 2 && row[0]) {
        lines.push(`- **${row[0]}**: ${row[1].replace(/\s+/g, " ").trim()}`);
      }
    }
  }
  if (intro) {
    lines.push("", "## 説明", "", intro.trim());
  }
  if (extraLines.length > 0) {
    lines.push("", ...extraLines);
  }
  lines.push("");
  return lines.join("\n");
}

const MOODLE_REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const MOODLE_HEAD_UNSUPPORTED_STATUSES = [405, 501];

function moodleRedirectTarget(location, url, config) {
  const next = new URL(location, url);
  assertMoodleHtmlNotLogin("", next.href, config);
  if (!["http:", "https:"].includes(next.protocol) || next.username || next.password) {
    throw new SafetyViolationError("Invalid Moodle redirect destination.");
  }
}

async function probeMoodleUrl(requestContext, url, config, { dryRun = false, allowHeadUnsupportedSkip = false } = {}) {
  assertSafeResolveUrl(url);
  if (dryRun === true && typeof requestContext.head === "function") {
    const headResp = await requestContext.head(url, { maxRedirects: 0 });
    try {
      const status = headResp.status();
      const headers = headResp.headers();
      const contentType = headers["content-type"] || "";
      const contentDisposition = headers["content-disposition"] || "";
      const contentLength = headers["content-length"] ? Number(headers["content-length"]) : null;
      const location = headers.location || "";
      const finalUrl = typeof headResp.url === "function" ? headResp.url() : url;

      if (MOODLE_HEAD_UNSUPPORTED_STATUSES.includes(status)) {
        if (allowHeadUnsupportedSkip) {
          return {
            status,
            finalUrl,
            location: "",
            contentType: "",
            contentDisposition: "",
            contentLength: null,
            html: null,
            dryRunProbeSkipped: "head_unsupported",
          };
        }
        // Fall through to the safe redirect-free GET probe for endpoints whose
        // body may be an HTML wrapper or an external redirect (e.g. /mod/url/).
      } else if (MOODLE_REDIRECT_STATUSES.includes(status) && location) {
        moodleRedirectTarget(location, url, config);
        return {
          status,
          finalUrl,
          location,
          contentType,
          contentDisposition,
          contentLength,
          html: null,
        };
      } else if (status !== 200) {
        throw new UniversityFetchError("HTTP_ERROR", `Moodle returned HTTP ${status}`, { status });
      } else {
        const mime = String(contentType).split(";")[0].trim().toLowerCase();
        const isHtmlWrapper = mime === "text/html" && !contentDisposition;
        if (!isHtmlWrapper) {
          // Direct file response (or unknown non-HTML): never GET the material body during dry-run.
          return {
            status: 200,
            finalUrl,
            location: "",
            contentType,
            contentDisposition,
            contentLength,
            html: null,
            dryRunNonHtml: true,
          };
        }
        // HEAD returned an HTML wrapper page; read it with the existing GET path below.
      }
    } finally {
      await headResp.dispose?.();
    }
  }
  const resp = await requestContext.get(url, { maxRedirects: 0 });
  try {
    const status = resp.status();
    const headers = resp.headers();
    const contentType = headers["content-type"] || "";
    const location = headers.location || "";
    if (status !== 200 && !(MOODLE_REDIRECT_STATUSES.includes(status) && location)) {
      throw new UniversityFetchError("HTTP_ERROR", `Moodle returned HTTP ${status}`, { status });
    }
    if (location && status !== 200) {
      moodleRedirectTarget(location, url, config);
    }
    return {
      status, finalUrl: resp.url(), location, contentType,
      contentDisposition: headers["content-disposition"] || "",
      contentLength: headers["content-length"] ? Number(headers["content-length"]) : null,
      html: status === 200 && contentType.toLowerCase().includes("text/html") ? await resp.text() : null,
    };
  } finally {
    await resp.dispose();
  }
}

function buildMoodleHeadUnsupportedDryRunItem(baseFields, url, title) {
  const skipped = buildResolvedItem({
    ...baseFields,
    resolved_type: "single_file",
    artifacts: [
      {
        name: sanitizeFilename(title || "resource"),
        url,
        mime_hint: "application/octet-stream",
        size: null,
        kind: "file",
        dry_run_unprobed: true,
      },
    ],
    requires_human: false,
    notes: "ドライラン時はサーバーが HEAD 非対応のため教材本体の GET 取得をスキップしました（本番取得時に解決・検証されます）",
    metadata: { dry_run_probe_skipped: "head_unsupported" },
  });
  // buildResolvedItem intentionally normalizes known artifact fields; retain the dry-run marker.
  if (skipped.artifacts[0]) skipped.artifacts[0].dry_run_unprobed = true;
  return skipped;
}

function assertMoodleHtmlNotLogin(html, finalUrl, config) {
  const target = new URL(finalUrl);
  if ((target.origin === DEFAULT_URLS.moodleOrigin && target.pathname.startsWith("/login/")) ||
      target.hostname === "idp.hosei.ac.jp") {
    throw new SessionRequiredError("moodle", formatSessionRequiredGuidance("moodle", config), {
      landed_url: finalUrl,
    });
  }
  if (/<input[^>]+type=["']?password["']?/i.test(html) && !html.includes("/login/logout.php")) {
    throw new SessionRequiredError("moodle", formatSessionRequiredGuidance("moodle", config), {
      landed_url: finalUrl,
    });
  }
}

function readResponseStatus(resp) {
  if (!resp) return null;
  if (typeof resp.status === "function") return resp.status();
  if (typeof resp.status === "number") return resp.status;
  return null;
}

function collectWebClassContentsIds(rawUrl) {
  if (!rawUrl) return [];
  let u;
  try {
    u = rawUrl instanceof URL ? rawUrl : new URL(rawUrl, DEFAULT_URLS.webclassOrigin);
  } catch {
    return [];
  }
  return [
    ...u.searchParams.getAll("set_contents_id"),
    ...u.searchParams.getAll("contents_id"),
  ];
}

function assertConsistentWebClassIds(expectedIds, actualIds, errorCode, message, { requireActualWhenExpected = true } = {}) {
  if (expectedIds.some((id) => !id || !id.trim())) {
    throw new UniversityFetchError(errorCode, message);
  }
  const uniqueExpected = new Set(expectedIds);
  if (uniqueExpected.size > 1) {
    throw new UniversityFetchError(errorCode, message);
  }
  if (actualIds.some((id) => !id || !id.trim())) {
    throw new UniversityFetchError(errorCode, message);
  }
  const uniqueActual = new Set(actualIds);
  if (uniqueActual.size > 1) {
    throw new UniversityFetchError(errorCode, message);
  }
  if (uniqueExpected.size === 1) {
    const [expected] = uniqueExpected;
    if (uniqueActual.size === 0) {
      if (requireActualWhenExpected) throw new UniversityFetchError(errorCode, message);
      return;
    }
    const [actual] = uniqueActual;
    if (actual !== expected) {
      throw new UniversityFetchError(errorCode, message);
    }
  }
}

function assertSameExplicitParams(expectedUrl, actualUrl, paramNames, errorCode, message) {
  for (const name of paramNames) {
    if (!expectedUrl.searchParams.has(name)) continue;
    const expectedValues = expectedUrl.searchParams.getAll(name);
    const actualValues = actualUrl.searchParams.getAll(name);
    if (
      actualValues.length !== expectedValues.length ||
      expectedValues.some((v, i) => actualValues[i] !== v)
    ) {
      throw new UniversityFetchError(errorCode, message, { param: name });
    }
  }
}

function hasSubstantiveHtmlContent(innerHtml) {
  if (typeof innerHtml !== "string" || !innerHtml.trim()) return false;
  const $ = load(innerHtml);
  $("script, style, noscript, template").remove();
  if ($("body").text().replace(/\s+/g, " ").trim().length > 0) return true;
  return $("img[src], img[data-src], video, audio, source[src], iframe[src], object[data], embed[src], svg, canvas, a[href*='pluginfile.php']").length > 0;
}

/**
 * Fetch a read-only Moodle HTML page directly via authenticated Chromium request context
 * (avoids full browser rendering & background UI POSTs) and verify session is still valid.
 */
async function fetchMoodleHtmlPage(requestContext, url, kindHint = "unknown", config) {
  assertSafeResolveUrl(url, { kindHint });
  const resp = await requestContext.get(url, { timeout: 20000 });
  try {
    const finalUrl = resp.url();
    assertMoodleHtmlNotLogin("", finalUrl, config);
    if (resp.status() !== 200) throw new UniversityFetchError("HTTP_ERROR", `Moodle returned HTTP ${resp.status()}`);
    const expected = new URL(url);
    const actual = new URL(finalUrl);
    if (actual.origin !== DEFAULT_URLS.moodleOrigin || actual.pathname !== expected.pathname ||
        actual.searchParams.get("id") !== expected.searchParams.get("id")) {
      throw new UniversityFetchError("MOODLE_ACTIVITY_MISMATCH", "Moodle returned a different activity.");
    }
    assertSameExplicitParams(
      expected,
      actual,
      ["chapterid", "page", "section"],
      "MOODLE_ACTIVITY_MISMATCH",
      "Moodle redirected to a different chapter or page."
    );
    const html = await resp.text();
    assertMoodleHtmlNotLogin(html, finalUrl, config);
    return { html, finalUrl };
  } finally {
    await resp.dispose();
  }
}

/**
 * Parse an HTML string with DOMParser inside the live Playwright page and run an extractor function.
 */
async function evaluateOnHtml(page, html, baseUrl, extractorFn) {
  return page.evaluate(
    ([rawHtml, base, fnSrc]) => {
      const parser = new DOMParser();
      const doc = parser.parseFromString(rawHtml, "text/html");
      const resolveUrl = (href) => {
        if (!href) return "";
        try {
          return new URL(href, base).toString();
        } catch {
          return href;
        }
      };
      // eslint-disable-next-line no-new-func
      const fn = new Function(`return (${fnSrc})`)();
      return fn(doc, resolveUrl, base);
    },
    [html, baseUrl, extractorFn.toString()]
  );
}

/**
 * Resolve a single Moodle item strictly read-only.
 */
export async function resolveMoodleItem({ item, page, requestContext, config = page?.config, dryRun = false }) {
  const baseFields = {
    item_id: item.item_id,
    source: "moodle",
    course_code: item.course_code,
    course_name: item.course_name,
    section: item.section,
    title: item.title,
    url: item.url,
  };

  if (item.kind_hint === "label") {
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "html_content",
      artifacts: [],
      requires_human: false,
      notes: "Moodleラベル（見出しのみ・取得対象なし）",
    });
  }

  if (!item.url) {
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "unavailable",
      artifacts: [],
      requires_human: true,
      notes: "リンクURLが存在しないため取得不可（公開条件による制限の可能性）",
    });
  }

  const u = new URL(item.url);
  const pathname = u.pathname;
  const modMatch = pathname.match(/^\/mod\/([a-z0-9_]+)\/view\.php$/i);
  if (modMatch) {
    const urlModule = modMatch[1].toLowerCase();
    const urlKind = mapMoodleModnameToKind(urlModule);
    const itemType = String(item.type || "").trim().toLowerCase();
    if (itemType && mapMoodleModnameToKind(itemType) !== "unknown" && itemType !== urlModule) {
      throw new UniversityFetchError(
        "MOODLE_ACTIVITY_MISMATCH",
        `Moodle activity type (${itemType}) does not match URL module (${urlModule}).`,
        { expected_module: itemType, url_module: urlModule }
      );
    }
    if (item.kind_hint && item.kind_hint !== "unknown" && urlKind !== "unknown" && item.kind_hint !== urlKind) {
      throw new UniversityFetchError(
        "MOODLE_ACTIVITY_MISMATCH",
        `Moodle activity kind (${item.kind_hint}) does not match URL module (${urlModule}).`,
        { expected_kind: item.kind_hint, url_module: urlModule }
      );
    }
  }

  // 1. Moodle URL (external link)
  if (pathname.includes("/mod/url/")) {
    const probe = await probeMoodleUrl(requestContext, item.url, config, { dryRun });
    if (probe.status >= 300 && probe.status < 400 && probe.location) {
      const target = new URL(probe.location, item.url).toString();
      return buildResolvedItem({
        ...baseFields,
        resolved_type: "external_url",
        artifacts: [],
        requires_human: false,
        notes: "外部リンク。URLのみ記録し自動取得は対象外",
        metadata: { external_url: target },
      });
    }
    if (dryRun && probe.dryRunNonHtml) {
      return buildResolvedItem({
        ...baseFields,
        resolved_type: "unavailable",
        artifacts: [],
        requires_human: true,
        notes: "MoodleのURLアクティビティから非HTML応答を検出したため、dry-run時は本文GETを省略しました",
        metadata: {
          checked_url: probe.finalUrl || item.url,
          ...(probe.contentType ? { content_type: probe.contentType } : {}),
          dry_run_non_html_skipped: true,
        },
      });
    }

    let html = probe.html;
    let finalUrl = probe.finalUrl || item.url;
    if (html !== null) {
      assertMoodleHtmlNotLogin(html, finalUrl, config);
    } else {
      const fetched = await fetchMoodleHtmlPage(requestContext, item.url, "url", config);
      html = fetched.html;
      finalUrl = fetched.finalUrl;
    }
    const info = await evaluateOnHtml(page, html, finalUrl, (doc, resolveUrl, base) => {
      const origin = new URL(base).origin;
      const a =
        doc.querySelector(".urlworkaround a[href]") ||
        Array.from(doc.querySelectorAll("#region-main a[href]")).find((el) => {
          const abs = resolveUrl(el.getAttribute("href"));
          return abs && !abs.startsWith(origin);
        });
      const intro = (doc.querySelector(".activity-description, #intro")?.textContent || "").trim();
      return { externalUrl: a ? resolveUrl(a.getAttribute("href")) : "", intro };
    });

    const isSameMoodleUrlActivity = (candidate) => {
      try {
        const cu = new URL(candidate);
        const iu = new URL(item.url);
        const fu = new URL(finalUrl);
        return (
          (cu.origin === iu.origin && cu.pathname === iu.pathname && cu.searchParams.get("id") === iu.searchParams.get("id")) ||
          (cu.origin === fu.origin && cu.pathname === fu.pathname && cu.searchParams.get("id") === fu.searchParams.get("id"))
        );
      } catch {
        return candidate === item.url || candidate === finalUrl;
      }
    };

    if (!info.externalUrl || isSameMoodleUrlActivity(info.externalUrl)) {
      return buildResolvedItem({
        ...baseFields,
        resolved_type: "unavailable",
        artifacts: [],
        requires_human: true,
        notes: "MoodleのURLアクティビティから外部リンク先を抽出できませんでした",
        metadata: { checked_url: finalUrl },
      });
    }

    return buildResolvedItem({
      ...baseFields,
      resolved_type: "external_url",
      artifacts: [],
      requires_human: false,
      notes: "外部リンク。URLのみ記録し自動取得は対象外",
      metadata: {
        external_url: info.externalUrl,
        ...(info.intro ? { description: info.intro } : {}),
      },
    });
  }

  // 2. Moodle Resource (direct file, embedded PDF, zip, or video)
  if (pathname.includes("/mod/resource/")) {
    const probe = await probeMoodleUrl(requestContext, item.url, config, {
      dryRun,
      allowHeadUnsupportedSkip: true,
    });
    if (probe.dryRunProbeSkipped === "head_unsupported") {
      return buildMoodleHeadUnsupportedDryRunItem(baseFields, item.url, item.title);
    }
    let targetUrl = item.url;
    let headers = probe;

    if (probe.status >= 300 && probe.status < 400 && probe.location) {
      targetUrl = new URL(probe.location, item.url).toString();
      if (new URL(targetUrl).origin === DEFAULT_URLS.moodleOrigin) {
        assertSafeDownloadUrl(targetUrl);
        const headResp = await requestContext.head(targetUrl, { maxRedirects: 0 });
        try {
          const h = headResp.headers();
          const status = headResp.status();
          if (
            dryRun === true &&
            MOODLE_HEAD_UNSUPPORTED_STATUSES.includes(status) &&
            !targetUrl.includes("/pluginfile.php/")
          ) {
            return buildMoodleHeadUnsupportedDryRunItem(baseFields, targetUrl, item.title);
          }
          // Some file servers support GET only. The download still verifies the bytes.
          if (status !== 200 && ![405, 501].includes(status)) {
            if (h.location) assertMoodleHtmlNotLogin("", new URL(h.location, targetUrl).href, config);
            throw new UniversityFetchError("HTTP_ERROR", `Moodle file returned HTTP ${status}`, { status });
          }
          if (status === 200) headers = {
            status, contentType: h["content-type"] || "",
            contentDisposition: h["content-disposition"] || "",
            contentLength: h["content-length"] ? Number(h["content-length"]) : null,
          };
        } finally {
          await headResp.dispose();
        }
      } else {
        return buildResolvedItem({
          ...baseFields,
          resolved_type: "external_url",
          artifacts: [],
          requires_human: false,
          notes: "外部ドメインへのリダイレクト。URLのみ記録し自動取得は対象外",
          metadata: { external_url: targetUrl },
        });
      }
    }

    const ct = String(headers.contentType || "").split(";")[0].trim().toLowerCase();
    const dryRunNoGetFile =
      dryRun === true && probe.status === 200 && probe.html === null && !probe.dryRunProbeSkipped;
    const isDirectFile =
      targetUrl.includes("/pluginfile.php/") ||
      Boolean(headers.contentDisposition) ||
      (ct && ct !== "text/html") ||
      dryRunNoGetFile;

    if (isDirectFile) {
      const cdName = parseContentDispositionFilename(headers.contentDisposition);
      const name = sanitizeFilename(cdName || filenameFromUrl(targetUrl, item.title));
      const mimeHint = ct || guessMimeFromName(name);
      const isZip = isZipArtifact(name, mimeHint);

      return buildResolvedItem({
        ...baseFields,
        resolved_type: isZip ? "zip" : "single_file",
        artifacts: [
          {
            name,
            url: targetUrl,
            mime_hint: mimeHint,
            size: headers.contentLength,
            kind: "file",
            ...(isZip ? { extract: true } : {}),
          },
        ],
        requires_human: false,
        notes: isZip ? "ZIPアーカイブ（取得後に展開予定）" : "直接ファイル",
      });
    }

    // Fallback: HTML wrapper page (embedded PDF / object / video)
    let html = probe.html;
    let finalUrl = probe.finalUrl || item.url;
    if (html !== null) {
      assertMoodleHtmlNotLogin(html, finalUrl, config);
    } else {
      const fetched = await fetchMoodleHtmlPage(requestContext, item.url, "file", config);
      html = fetched.html;
      finalUrl = fetched.finalUrl;
    }
    const embedded = await evaluateOnHtml(page, html, finalUrl, (doc, resolveUrl) => {
      const files = Array.from(
        doc.querySelectorAll(
          '#region-main a[href*="pluginfile.php"], #region-main iframe[src*="pluginfile.php"], #region-main object[data*="pluginfile.php"], #region-main embed[src*="pluginfile.php"]'
        )
      ).map((el) => ({
        url: resolveUrl(el.getAttribute("href") || el.getAttribute("src") || el.getAttribute("data") || ""),
        text: (el.textContent || "").trim(),
      }));
      const videos = Array.from(
        doc.querySelectorAll("#region-main video, #region-main video source, #region-main iframe")
      ).map((el) => ({
        tag: el.tagName,
        src: resolveUrl(el.getAttribute("src") || ""),
      }));
      return { files, videos };
    });

    const uniqueFiles = [];
    const seen = new Set();
    for (const f of embedded.files) {
      if (!f.url || seen.has(f.url)) continue;
      seen.add(f.url);
      const name = filenameFromUrl(f.url, f.text || item.title);
      const mimeHint = guessMimeFromName(name);
      uniqueFiles.push({
        name,
        url: f.url,
        mime_hint: mimeHint,
        size: null,
        kind: "file",
        ...(isZipArtifact(name, mimeHint) ? { extract: true } : {}),
      });
    }

    if (uniqueFiles.length > 0) {
      const firstIsZip = uniqueFiles.length === 1 && isZipArtifact(uniqueFiles[0].name, uniqueFiles[0].mime_hint);
      return buildResolvedItem({
        ...baseFields,
        resolved_type: firstIsZip ? "zip" : uniqueFiles.length === 1 ? "single_file" : "multi_file",
        artifacts: uniqueFiles,
        requires_human: false,
        notes: "内蔵ビューア/ラッパーページから実ファイルURLを抽出",
      });
    }

    const videoUrls = embedded.videos
      .map((v) => v.src)
      .filter((s) => s && (s.endsWith(".mp4") || VIDEO_IFRAME_PATTERNS.some((p) => p.test(s))));
    if (videoUrls.length > 0) {
      const downloadable = videoUrls.some((v) => /\.(mp4|webm|m4v)(\?|$)/i.test(v));
      return buildResolvedItem({
        ...baseFields,
        resolved_type: "video",
        artifacts: [],
        requires_human: false,
        notes: `動画コンテンツ。URLとメタ情報のみ記録（直接ダウンロード可否: ${downloadable ? "可" : "不可"}）`,
        metadata: { video_urls: videoUrls, downloadable },
      });
    }

    return buildResolvedItem({
      ...baseFields,
      resolved_type: "unavailable",
      artifacts: [],
      requires_human: true,
      notes: "Moodleリソースページからファイル・埋め込み・動画を検出できませんでした",
      metadata: { checked_url: finalUrl },
    });
  }

  // 3. Moodle Folder
  if (pathname.includes("/mod/folder/")) {
    const { html, finalUrl } = await fetchMoodleHtmlPage(requestContext, item.url, "folder", config);
    const folderData = await evaluateOnHtml(page, html, finalUrl, (doc, resolveUrl) => {
      const links = Array.from(
        doc.querySelectorAll('#region-main a[href*="pluginfile.php"]')
      ).map((a) => ({
        text: (a.textContent || "").trim(),
        href: resolveUrl(a.getAttribute("href")),
      }));
      const zipForm = doc.querySelector('form[action*="download_folder.php"]');
      let zipBundleUrl = "";
      if (zipForm) {
        const params = new URLSearchParams();
        for (const inp of zipForm.querySelectorAll("input[name]")) {
          params.set(inp.getAttribute("name"), inp.getAttribute("value") || "");
        }
        zipBundleUrl = `${resolveUrl(zipForm.getAttribute("action"))}?${params.toString()}`;
      }
      const intro = (doc.querySelector(".activity-description, #intro")?.textContent || "").trim();
      return { links, zipBundleUrl, intro };
    });

    const artifacts = [];
    const seen = new Set();
    for (const l of folderData.links) {
      if (!l.href || seen.has(l.href)) continue;
      seen.add(l.href);
      const name = sanitizeFilename(l.text || filenameFromUrl(l.href));
      const mimeHint = guessMimeFromName(name);
      artifacts.push({
        name,
        url: l.href,
        mime_hint: mimeHint,
        size: null,
        kind: "file",
        ...(isZipArtifact(name, mimeHint) ? { extract: true } : {}),
      });
    }

    if (folderData.zipBundleUrl) {
      artifacts.push({
        name: `${sanitizeFilename(item.title, "folder")}.zip`,
        url: folderData.zipBundleUrl,
        mime_hint: "application/zip",
        size: null,
        kind: "zip_bundle",
        optional_bundle: true,
      });
    }

    return buildResolvedItem({
      ...baseFields,
      resolved_type: "multi_file",
      artifacts,
      requires_human: false,
      notes: folderData.zipBundleUrl
        ? `Moodleフォルダ（個別ファイル ${artifacts.length - 1} 件＋一括ZIP併記）`
        : `Moodleフォルダ（個別ファイル ${artifacts.length} 件）`,
      ...(folderData.intro ? { metadata: { description: folderData.intro } } : {}),
    });
  }

  // 4. Moodle Quiz (STRICTLY READ-ONLY INFO ONLY — NEVER START ATTEMPT)
  if (pathname.includes("/mod/quiz/")) {
    const { html, finalUrl } = await fetchMoodleHtmlPage(requestContext, item.url, "quiz", config);
    const quizData = await evaluateOnHtml(page, html, finalUrl, (doc, resolveUrl) => {
      const main = doc.querySelector("#region-main");
      const mainHtml = main ? main.innerHTML : "";
      const dates = Array.from(
        doc.querySelectorAll('[data-region="activity-dates"] div, .activity-dates div')
      )
        .map((d) => (d.textContent || "").replace(/\s+/g, " ").trim())
        .filter(Boolean);
      const intro = (doc.querySelector(".activity-description, #intro")?.textContent || "").trim();
      const quizInfo = Array.from(doc.querySelectorAll(".quizinfo p, .box.quizinfo"))
        .map((p) => (p.textContent || "").replace(/\s+/g, " ").trim())
        .filter(Boolean);
      const attachments = Array.from(
        doc.querySelectorAll(
          '#intro a[href*="pluginfile.php"], .activity-description a[href*="pluginfile.php"]'
        )
      ).map((a) => ({
        text: (a.textContent || "").trim(),
        href: resolveUrl(a.getAttribute("href")),
      }));
      return { hasMain: Boolean(main), mainHtml, dates, intro, quizInfo, attachments };
    });

    if (
      quizData.hasMain === false ||
      (!quizData.dates.length &&
        !quizData.intro &&
        !quizData.quizInfo.length &&
        !quizData.attachments.length &&
        !hasSubstantiveHtmlContent(quizData.mainHtml))
    ) {
      throw new UniversityFetchError(
        "MOODLE_CONTENT_EMPTY",
        "Moodle quiz page did not contain extractable activity content."
      );
    }

    const infoMd = formatInfoMarkdown({
      heading: item.title,
      courseName: item.course_name,
      section: item.section,
      url: item.url,
      availability: item.availability,
      dates: quizData.dates,
      intro: quizData.intro,
      extraLines:
        quizData.quizInfo.length > 0
          ? ["## 小テスト条件", "", ...quizData.quizInfo.map((q) => `- ${q}`)]
          : [],
    });

    const artifacts = [
      {
        name: `${sanitizeFilename(item.title, "quiz")}_quiz_info.md`,
        url: item.url,
        mime_hint: "text/markdown",
        size: Buffer.byteLength(infoMd, "utf8"),
        kind: "info",
        inline_content: infoMd,
      },
    ];
    for (const att of quizData.attachments) {
      const name = sanitizeFilename(att.text || filenameFromUrl(att.href));
      artifacts.push({
        name,
        url: att.href,
        mime_hint: guessMimeFromName(name),
        size: null,
        kind: "attachment",
      });
    }

    return buildResolvedItem({
      ...baseFields,
      resolved_type: "quiz_info",
      artifacts,
      requires_human: true,
      notes: "小テスト情報ページ（名称・期限・説明・添付）のみ取得。開始・受験は対象外",
      metadata: {
        dates: quizData.dates,
        quiz_info: quizData.quizInfo,
      },
    });
  }

  // 5. Moodle Assignment (STRICTLY READ-ONLY INFO + PROMPT ATTACHMENTS ONLY — NEVER SUBMIT)
  if (pathname.includes("/mod/assign/")) {
    const { html, finalUrl } = await fetchMoodleHtmlPage(requestContext, item.url, "assignment", config);
    const assignData = await evaluateOnHtml(page, html, finalUrl, (doc, resolveUrl) => {
      const main = doc.querySelector("#region-main");
      const mainHtml = main ? main.innerHTML : "";
      const dates = Array.from(
        doc.querySelectorAll('[data-region="activity-dates"] div, .activity-dates div')
      )
        .map((d) => (d.textContent || "").replace(/\s+/g, " ").trim())
        .filter(Boolean);
      const intro = (doc.querySelector(".activity-description, #intro")?.textContent || "").trim();
      const statusRows = Array.from(doc.querySelectorAll(".submissionstatustable tr")).map(
        (tr) =>
          Array.from(tr.querySelectorAll("th, td")).map((c) =>
            (c.textContent || "").replace(/\s+/g, " ").trim()
          )
      );
      const attachments = Array.from(
        doc.querySelectorAll(
          '.introattachments a[href*="pluginfile.php"], #intro a[href*="pluginfile.php"], .activity-description a[href*="pluginfile.php"]'
        )
      )
        .map((a) => ({
          text: (a.textContent || "").trim(),
          href: resolveUrl(a.getAttribute("href")),
        }))
        .filter((a) => a.href && !a.href.includes("assignsubmission_file"));
      return { hasMain: Boolean(main), mainHtml, dates, intro, statusRows, attachments };
    });

    if (
      assignData.hasMain === false ||
      (!assignData.dates.length &&
        !assignData.intro &&
        !assignData.statusRows.length &&
        !assignData.attachments.length &&
        !hasSubstantiveHtmlContent(assignData.mainHtml))
    ) {
      throw new UniversityFetchError(
        "MOODLE_CONTENT_EMPTY",
        "Moodle assignment page did not contain extractable activity content."
      );
    }

    const infoMd = formatInfoMarkdown({
      heading: item.title,
      courseName: item.course_name,
      section: item.section,
      url: item.url,
      availability: item.availability,
      dates: assignData.dates,
      statusRows: assignData.statusRows,
      intro: assignData.intro,
    });

    const artifacts = [
      {
        name: `${sanitizeFilename(item.title, "assignment")}_assignment_info.md`,
        url: item.url,
        mime_hint: "text/markdown",
        size: Buffer.byteLength(infoMd, "utf8"),
        kind: "info",
        inline_content: infoMd,
      },
    ];

    const seenAtt = new Set();
    for (const att of assignData.attachments) {
      if (!att.href || seenAtt.has(att.href)) continue;
      seenAtt.add(att.href);
      const name = sanitizeFilename(att.text || filenameFromUrl(att.href));
      const mimeHint = guessMimeFromName(name);
      artifacts.push({
        name,
        url: att.href,
        mime_hint: mimeHint,
        size: null,
        kind: "attachment",
        ...(isZipArtifact(name, mimeHint) ? { extract: true } : {}),
      });
    }

    return buildResolvedItem({
      ...baseFields,
      resolved_type: "assignment_info",
      artifacts,
      requires_human: true,
      notes: "課題の説明文と添付ファイルのみ取得。提出は対象外",
      metadata: {
        dates: assignData.dates,
        submission_status: assignData.statusRows.find(([label]) => /^(?:提出ステータス|提出状況|Submission status)$/i.test(label))?.[1],
        prompt_attachment_count: artifacts.length - 1,
      },
    });
  }

  // 6. Moodle Forum (READ-ONLY)
  if (pathname.includes("/mod/forum/")) {
    const { html, finalUrl } = await fetchMoodleHtmlPage(requestContext, item.url, "forum", config);
    const forumData = await evaluateOnHtml(page, html, finalUrl, (doc, resolveUrl) => {
      const intro = (doc.querySelector(".activity-description, #intro")?.textContent || "").trim();
      const discussions = Array.from(
        doc.querySelectorAll("table.discussion-list tbody tr, .discussion")
      )
        .map((row) => {
          const link = row.querySelector("a.w-100, th a, .topic a");
          const author = (row.querySelector(".author-info, .author")?.textContent || "").trim();
          const date = (row.querySelector("time")?.textContent || "").trim();
          return link
            ? {
                title: (link.textContent || "").replace(/\s+/g, " ").trim(),
                url: resolveUrl(link.getAttribute("href")),
                author,
                date,
              }
            : null;
        })
        .filter(Boolean);
      return { intro, discussions };
    });

    const extraLines =
      forumData.discussions.length > 0
        ? [
            "## 投稿一覧",
            "",
            ...forumData.discussions.map(
              (d) => `- ${d.title}${d.author ? ` (${d.author})` : ""}${d.date ? ` [${d.date}]` : ""} - ${d.url}`
            ),
          ]
        : ["## 投稿一覧", "", "(投稿なし)"];

    const infoMd = formatInfoMarkdown({
      heading: item.title,
      courseName: item.course_name,
      section: item.section,
      url: item.url,
      availability: item.availability,
      intro: forumData.intro,
      extraLines,
    });

    return buildResolvedItem({
      ...baseFields,
      resolved_type: "forum_info",
      artifacts: [
        {
          name: `${sanitizeFilename(item.title, "forum")}_forum_info.md`,
          url: item.url,
          mime_hint: "text/markdown",
          size: Buffer.byteLength(infoMd, "utf8"),
          kind: "info",
          inline_content: infoMd,
        },
      ],
      requires_human: false,
      notes: "フォーラムの投稿一覧テキストのみ取得（書き込み禁止）",
      metadata: {
        discussion_count: forumData.discussions.length,
        discussion_subjects: forumData.discussions.map(({ title, url }) => ({ title, url })),
      },
    });
  }

  // 7. Moodle Page / Book (HTML content with optional multi-page traversal)
  if (pathname.includes("/mod/page/") || pathname.includes("/mod/book/")) {
    const artifacts = [];
    const visited = new Set();
    let currentUrl = item.url;
    let pageNum = 1;
    const maxPages = 50;

    while (currentUrl && !visited.has(normalizeUrl(currentUrl)) && pageNum <= maxPages) {
      visited.add(normalizeUrl(currentUrl));
      const { html, finalUrl } = await fetchMoodleHtmlPage(requestContext, currentUrl, "content", config);
      visited.add(normalizeUrl(finalUrl));
      const pageData = await evaluateOnHtml(page, html, finalUrl, (doc, resolveUrl) => {
        const main =
          doc.querySelector("#region-main .book_content") ||
          doc.querySelector("#region-main .generalbox") ||
          doc.querySelector("#region-main");
        const innerHtml = main ? main.innerHTML : "";
        const heading = (doc.querySelector("#region-main h2, #region-main h3, h1")?.textContent || "").trim();
        const attachments = Array.from(
          doc.querySelectorAll('#region-main a[href*="pluginfile.php"]')
        ).map((a) => ({
          text: (a.textContent || "").trim(),
          href: resolveUrl(a.getAttribute("href")),
        }));
        const nextLink = doc.querySelector(
          '.booknext a[href*="chapterid="], a.booknext[href], .navbottom a[title*="次"], .navbottom a[title*="Next"]'
        );
        return {
          hasMain: Boolean(main),
          html: innerHtml,
          heading,
          attachments,
          nextUrl: nextLink ? resolveUrl(nextLink.getAttribute("href")) : "",
        };
      });

      if (pageData.hasMain === false || !hasSubstantiveHtmlContent(staticMaterialHtml(pageData.html))) {
        throw new UniversityFetchError(
          "MOODLE_CONTENT_EMPTY",
          "Moodle page did not contain extractable material content."
        );
      }

      const fullHtml = `<!doctype html>\n<html lang="ja"><head><meta charset="utf-8"><title>${item.title} - Page ${pageNum}</title></head><body>${pageData.html}</body></html>\n`;
      const suffix = pathname.includes("/mod/book/") ? `_p${String(pageNum).padStart(2, "0")}` : "";
      artifacts.push({
        name: `${sanitizeFilename(item.title, "page")}${suffix}.html`,
        url: currentUrl,
        mime_hint: "text/html",
        size: Buffer.byteLength(fullHtml, "utf8"),
        kind: "html_page",
        inline_content: staticMaterialHtml(fullHtml),
      });

      for (const att of pageData.attachments) {
        if (!artifacts.some((x) => x.url === att.href)) {
          const name = sanitizeFilename(att.text || filenameFromUrl(att.href));
          artifacts.push({
            name,
            url: att.href,
            mime_hint: guessMimeFromName(name),
            size: null,
            kind: "attachment",
          });
        }
      }

      currentUrl = pageData.nextUrl;
      if (currentUrl) {
        const next = new URL(currentUrl);
        if (visited.has(normalizeUrl(currentUrl)) || pageNum === maxPages || next.origin !== u.origin ||
            next.pathname !== pathname || next.searchParams.get("id") !== u.searchParams.get("id")) {
          throw new UniversityFetchError("MOODLE_BOOK_INCOMPLETE", "Cannot verify the remaining book chapters.", { pages_read: pageNum });
        }
      }
      pageNum++;
    }

    return buildResolvedItem({
      ...baseFields,
      resolved_type: "html_content",
      artifacts,
      requires_human: false,
      notes: `HTML教材（${pageNum - 1}ページ巡回）`,
      metadata: { page_count: pageNum - 1 },
    });
  }

  // 8. Generic read-only fallback (e.g. feedback info)
  return buildResolvedItem({
    ...baseFields,
    resolved_type: "external_url",
    artifacts: [],
    requires_human: true,
    notes: `未対応または対話型アクティビティ（${pathname}）。自動取得対象外`,
    metadata: { original_url: item.url },
  });
}

/**
 * Unwrap WebClass `file_down.php` intermediate HTML ("ファイルのダウンロード")
 * to its real `/webclass/download.php/...` binary URL (read-only GET).
 */
function isDryRunHtmlIntermediateResponse(resp) {
  if (!resp || typeof resp.ok !== "function" || !resp.ok()) return false;
  const status = readResponseStatus(resp);
  if (status !== null && status !== 200) return false;
  const headers = typeof resp.headers === "function" ? resp.headers() : {};
  const mime = String(headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  const disposition = headers["content-disposition"] || "";
  return mime === "text/html" && !disposition;
}

async function unwrapWebClassFileDownUrl(requestContext, fileDownUrl, { dryRun = false } = {}) {
  if (!requestContext || !fileDownUrl || !fileDownUrl.includes("/webclass/file_down.php")) {
    return fileDownUrl;
  }
  if (dryRun === true) {
    if (typeof requestContext.head !== "function") {
      return fileDownUrl;
    }
    let headResp;
    try {
      headResp = await requestContext.head(fileDownUrl, { maxRedirects: 0, timeout: 15000 });
      if (!isDryRunHtmlIntermediateResponse(headResp)) return fileDownUrl;
    } catch {
      return fileDownUrl;
    } finally {
      await headResp?.dispose?.();
    }
  }
  let resp;
  try {
    resp = await requestContext.get(
      fileDownUrl,
      dryRun === true ? { maxRedirects: 0, timeout: 15000 } : { timeout: 15000 }
    );
    if (dryRun === true) {
      if (!isDryRunHtmlIntermediateResponse(resp)) return fileDownUrl;
    } else {
      if (!resp.ok()) return fileDownUrl;
      const ct = (resp.headers()["content-type"] || "").toLowerCase();
      if (!ct.includes("text/html")) return fileDownUrl;
    }
    const html = await resp.text();
    const m = html.match(/href\s*=\s*['"]([^'"]*\/webclass\/download\.php\/[^'"]+)['"]/i);
    if (m) {
      const raw = m[1].replace(/&amp;/g, "&");
      return new URL(raw, DEFAULT_URLS.webclassOrigin).toString();
    }
  } catch {
    // Fallback to original URL
  } finally {
    await resp?.dispose?.();
  }
  return fileDownUrl;
}

export async function resolveWebClassFileDownArtifacts(
  fileDownLinks,
  directDataFiles,
  { requestContext, title, dryRun = false }
) {
  const linkMeta = fileDownLinks.map((link) => {
    const name = filenameFromUrl(link.href, title);
    return { link, name, extension: path.extname(name).toLowerCase() };
  });
  const linkExtCounts = new Map();
  for (const { extension } of linkMeta) {
    if (extension) linkExtCounts.set(extension, (linkExtCounts.get(extension) || 0) + 1);
  }
  const directExtCounts = new Map();
  for (const directUrl of directDataFiles) {
    let ext = "";
    try {
      ext = path.extname(new URL(directUrl).pathname).toLowerCase();
    } catch {
      ext = "";
    }
    if (ext) directExtCounts.set(ext, (directExtCounts.get(ext) || 0) + 1);
  }

  const canPair = fileDownLinks.length === directDataFiles.length;
  const artifacts = [];
  for (const [index, { link, name, extension }] of linkMeta.entries()) {
    const mimeHint = guessMimeFromName(name);
    const directUrl = canPair ? directDataFiles[index] : "";
    let directExtension = "";
    try {
      directExtension = directUrl ? path.extname(new URL(directUrl).pathname).toLowerCase() : "";
    } catch {
      directExtension = "";
    }
    // The viewer's loadit.php can point to an HTML preview of a Word attachment.
    // Only position-pair direct URLs when both lists agree and the extension is unambiguous;
    // when multiple files share an extension, resolve each file_down link directly to prevent swaps.
    const unambiguous = extension &&
      directExtension === extension &&
      linkExtCounts.get(extension) === 1 &&
      directExtCounts.get(extension) === 1;
    const url = unambiguous
      ? directUrl
      : await unwrapWebClassFileDownUrl(requestContext, link.href, { dryRun });
    artifacts.push({
      name,
      url,
      mime_hint: mimeHint,
      size: null,
      kind: "file",
      ...(isZipArtifact(name, mimeHint) ? { extract: true } : {}),
    });
  }
  return artifacts;
}

/**
 * Extract sub-page external links and text from a WebClass txtbk_show_text.php HTML fragment.
 */
function parseWebClassSubpageHtml(html = "") {
  const externalUrls = [];
  const fileDownUrls = [];
  const hrefRegex = /href\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = hrefRegex.exec(html)) !== null) {
    const rawHref = m[1].replace(/&amp;/g, "&");
    if (rawHref.includes("loadit.php") && rawHref.includes("action=redirect")) {
      try {
        const u = new URL(rawHref, DEFAULT_URLS.webclassOrigin);
        const target = u.searchParams.get("file");
        if (target && !externalUrls.includes(target)) {
          externalUrls.push(target);
        }
      } catch {
        // ignore
      }
    } else if (rawHref.includes("file_down.php")) {
      try {
        const abs = new URL(rawHref, DEFAULT_URLS.webclassOrigin).toString();
        if (!fileDownUrls.includes(abs)) fileDownUrls.push(abs);
      } catch {
        // ignore
      }
    } else if (
      /^https?:\/\//i.test(rawHref) &&
      !rawHref.startsWith(DEFAULT_URLS.webclassOrigin) &&
      !rawHref.startsWith(DEFAULT_URLS.hoppiiPortal)
    ) {
      if (!externalUrls.includes(rawHref)) externalUrls.push(rawHref);
    }
  }
  const plainText = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { externalUrls, fileDownUrls, plainText };
}

export async function readWebClassSubpage(requestContext, url, { expectedIds = [], config } = {}) {
  const expected = new URL(url);
  const parentIds = Array.isArray(expectedIds) ? expectedIds : [];
  const requestIds = collectWebClassContentsIds(expected);
  assertConsistentWebClassIds(
    parentIds,
    requestIds,
    "WEBCLASS_SUBPAGE_UNAVAILABLE",
    "WebClass textbook subpage request ID does not match the parent material ID.",
    { requireActualWhenExpected: false }
  );
  const response = await requestContext.get(url, { timeout: 15000 });
  try {
    const target = new URL(response.url());
    if (target.hostname === "idp.hosei.ac.jp" || target.pathname === "/webclass/login.php") {
      throw new SessionRequiredError("webclass", formatSessionRequiredGuidance("webclass", config));
    }
    if (response.status() !== 200 || target.origin !== DEFAULT_URLS.webclassOrigin ||
        target.pathname !== expected.pathname) {
      throw new UniversityFetchError("WEBCLASS_SUBPAGE_UNAVAILABLE", "Could not verify the textbook page.", { status: response.status() });
    }
    assertSameExplicitParams(
      expected,
      target,
      ["set_contents_id", "contents_id", "page", "group_id", "file", "contents_url"],
      "WEBCLASS_SUBPAGE_UNAVAILABLE",
      "WebClass redirected to a different textbook page."
    );
    const targetIds = collectWebClassContentsIds(target);
    assertConsistentWebClassIds(
      requestIds,
      targetIds,
      "WEBCLASS_SUBPAGE_UNAVAILABLE",
      "WebClass redirected to a different textbook material ID."
    );
    const canonicalIds = parentIds.length > 0 ? parentIds : requestIds;
    assertConsistentWebClassIds(
      canonicalIds,
      targetIds,
      "WEBCLASS_SUBPAGE_UNAVAILABLE",
      "WebClass redirected to a different textbook material ID.",
      { requireActualWhenExpected: false }
    );
    const html = await response.text();
    const parsed = parseWebClassSubpageHtml(html);
    for (const fdUrl of parsed.fileDownUrls) {
      assertConsistentWebClassIds(
        canonicalIds,
        collectWebClassContentsIds(fdUrl),
        "WEBCLASS_SUBPAGE_UNAVAILABLE",
        "WebClass subpage attachment material ID does not match the parent material ID.",
        { requireActualWhenExpected: false }
      );
    }
    if ((!parsed.plainText && !parsed.externalUrls.length && !parsed.fileDownUrls.length) ||
        isLoginOrErrorHtml(Buffer.from(html))) {
      throw new UniversityFetchError("WEBCLASS_SUBPAGE_UNAVAILABLE", "No verified textbook content was found.");
    }
    return parsed;
  } finally {
    await response.dispose();
  }
}

// Serialized by Playwright for both the top document and the contents frame.
function inspectWebClassStartPage() {
  return {
    url: location.href,
    title: document.title || "",
    text: (document.body?.innerText || "").replace(/\s+/g, " ").trim(),
    isLogin:
      location.pathname.includes("/login.php") ||
      location.hostname.includes("idp.hosei.ac.jp") ||
      (document.body?.innerText || "").includes("このページからはログインできません"),
    startButton: (() => {
      const btn = document.querySelector(
        'form input[type="submit"][name="next"], form button[type="submit"][name="next"]'
      );
      if (!btn) return null;
      const form = btn.closest("form");
      return {
        value: btn.value || (btn.innerText || "").trim(),
        action: btn.hasAttribute("formaction") ? btn.formAction : form?.action,
        body: form ? new URLSearchParams(new FormData(form, btn)).toString() : "",
        method: btn.hasAttribute("formmethod") ? btn.formMethod : form?.method || "get",
      };
    })(),
  };
}

/**
 * Resolve a single WebClass item strictly read-only.
 */
export async function resolveWebClassItem({ item, liveUrl, page, pwPage, guard, requestContext, config = page?.config, dryRun = false }) {
  const baseFields = {
    item_id: item.item_id,
    source: "webclass",
    course_code: item.course_code,
    course_name: item.course_name,
    section: item.section,
    title: item.title,
    url: item.url,
  };

  // STRICT SAFETY: Never open WebClass quiz or assignment do_contents.php (could start timer/attempt)
  if (item.kind_hint === "quiz") {
    const infoMd = formatInfoMarkdown({
      heading: item.title,
      courseName: item.course_name,
      section: item.section,
      url: item.url,
      availability: item.availability,
      extraLines: ["※ WebClass小テストは開始・受験防止のため教材画面を開かず一覧情報のみ記録しています。"],
    });
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "quiz_info",
      artifacts: [
        {
          name: `${sanitizeFilename(item.title, "quiz")}_quiz_info.md`,
          url: item.url,
          mime_hint: "text/markdown",
          size: Buffer.byteLength(infoMd, "utf8"),
          kind: "info",
          inline_content: infoMd,
        },
      ],
      requires_human: true,
      notes: "WebClass小テスト情報のみ取得。開始・受験は対象外",
    });
  }

  if (item.kind_hint === "assignment") {
    const infoMd = formatInfoMarkdown({
      heading: item.title,
      courseName: item.course_name,
      section: item.section,
      url: item.url,
      availability: item.availability,
      extraLines: ["※ WebClass課題は提出防止のため一覧情報のみ記録しています。提出は対象外です。"],
    });
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "assignment_info",
      artifacts: [
        {
          name: `${sanitizeFilename(item.title, "assignment")}_assignment_info.md`,
          url: item.url,
          mime_hint: "text/markdown",
          size: Buffer.byteLength(infoMd, "utf8"),
          kind: "info",
          inline_content: infoMd,
        },
      ],
      requires_human: true,
      notes: "WebClass課題情報のみ取得。提出は対象外",
    });
  }

  const targetUrl = liveUrl || item.url;
  if (!targetUrl) {
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "unavailable",
      artifacts: [],
      requires_human: true,
      notes: "クリック先URLが存在しないため取得不可",
    });
  }

  // External link check before navigating
  try {
    const parsed = new URL(targetUrl);
    if (parsed.hostname !== "lms2025.hosei.ac.jp") {
      return buildResolvedItem({
        ...baseFields,
        resolved_type: "external_url",
        artifacts: [],
        requires_human: false,
        notes: "外部リンク。URLのみ記録し自動取得は対象外",
        metadata: { external_url: targetUrl },
      });
    }
  } catch {
    // handled by assertSafeResolveUrl
  }

  const waitForWebClassContentReady = async () => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const frames = page.frames();
      for (const f of frames) {
        const fUrl = f.url();
        if (
          fUrl.includes("/login.php") ||
          fUrl.includes("idp.hosei.ac.jp") ||
          fUrl.includes("/webclass/loadit.php") ||
          fUrl.includes("/webclass/data/course/") ||
          fUrl.includes("/webclass/show_info.php")
        ) {
          return true;
        }
        const ready = await f
          .evaluate(() => {
            if (
              document.querySelector('input[name="TxtbkSession[persistentValues]"]') ||
              document.querySelector('form input[type="submit"][name="next"]') ||
              document.querySelector('a[href*="file_down.php"]') ||
              document.querySelector('iframe[src*="loadit.php"]') ||
              document.querySelector('frame[name="contentsInfo"]') ||
              document.querySelector('a[href*="/webclass/data/course/"]')
            ) {
              return true;
            }
            return (document.documentElement?.innerHTML || "").includes("mbl=1");
          })
          .catch(() => false);
        if (ready) return true;
      }
      await page.waitForTimeout(80);
    }
    return false;
  };

  const targetPathname = new URL(targetUrl).pathname;
  const expectedMaterialIds = [
    ...collectWebClassContentsIds(item.url),
    ...collectWebClassContentsIds(targetUrl),
  ];
  assertConsistentWebClassIds(
    expectedMaterialIds,
    [],
    "WEBCLASS_CONTENTS_MISMATCH",
    "Conflicting WebClass material IDs between item URL and live URL.",
    { requireActualWhenExpected: false }
  );
  if (targetPathname === "/webclass/do_contents.php") {
    if (!/^(資料|教材|ファイル|講義|配布|コンテンツ)$/.test(item.type_label)) throw new SafetyViolationError("Unverified WebClass material type");
    guard.allowMaterialEntry(targetUrl);
  } else if (
    targetPathname === "/webclass/show_info.php" ||
    targetPathname.startsWith("/webclass/mbl.php/textbooks/")
  ) {
    guard.allowMaterialEntry(targetUrl);
  }
  const initialNavResp = await page.navigateForResolve(targetUrl, {
    kindHint: item.kind_hint,
    waitMs: 0,
    waitForLoad: false,
    waitForNetworkIdle: false,
  });
  const initialStatus = readResponseStatus(initialNavResp);
  if (initialStatus !== null && initialStatus !== 200) {
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "unavailable",
      artifacts: [],
      requires_human: true,
      notes: `WebClass教材ページが HTTP ${initialStatus} を返したため取得できませんでした`,
      metadata: { http_status: initialStatus },
    });
  }
  await waitForWebClassContentReady();

  const followWebClassMobileRedirectIfPresent = async () => {
    const mobileUrl = await page.evaluate(() => {
      const html = document.documentElement?.innerHTML || "";
      const m = html.match(
        /location\.href\s*=\s*['"](\/webclass\/(?:show_info\.php|mbl\.php\/textbooks\/)[^'"]+)['"]/i
      );
      return m ? new URL(m[1].replace(/&amp;/g, "&"), location.origin).toString() : "";
    });
    if (mobileUrl) {
      const mobileResp = await page.navigateForResolve(mobileUrl, {
        kindHint: item.kind_hint,
        waitMs: 0,
        waitForLoad: false,
        waitForNetworkIdle: false,
      });
      const mobileStatus = readResponseStatus(mobileResp);
      if (mobileStatus !== null && mobileStatus !== 200) {
        return mobileStatus;
      }
      await waitForWebClassContentReady();
    }
    return 200;
  };

  // If WebClass rendered desktop frameset (`show_frame.php`) that embeds a mobile `mbl=1` redirect
  // (used when viewport < 767px), follow the `mbl=1` URL so both `show_info.php` and
  // `mbl.php/textbooks/` (`TxtbkSession[persistentValues]`) resolve identically regardless of window width.
  const mobileStatus = await followWebClassMobileRedirectIfPresent();
  if (mobileStatus !== 200) {
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "unavailable",
      artifacts: [],
      requires_human: true,
      notes: `WebClass教材ページが HTTP ${mobileStatus} を返したため取得できませんでした`,
      metadata: { http_status: mobileStatus },
    });
  }

  // Check for session expiration and intermediate "開始" page across main frame & child frames
  let activeStartFrame = pwPage.mainFrame();
  let landedCheck = await page.evaluate(inspectWebClassStartPage);

  // Fallback: if show_info.php is inside a child <frame name="contentsInfo">, inspect that frame
  if (!landedCheck.startButton && !landedCheck.url.includes("/webclass/show_info.php")) {
    for (const f of page.frames()) {
      if (f === pwPage.mainFrame()) continue;
      if (f.url().includes("/webclass/show_info.php")) {
        const frameCheck = await f.evaluate(inspectWebClassStartPage).catch(() => null);
        if (frameCheck) {
          activeStartFrame = f;
          landedCheck = frameCheck;
          break;
        }
      }
    }
  }

  if (landedCheck.isLogin) {
    throw new SessionRequiredError(
      "webclass",
      formatSessionRequiredGuidance("webclass", config),
      { landed_url: landedCheck.url }
    );
  }

  // Handle intermediate "開始" page (e.g. WebClass show_info.php) with strict safety classification
  let passedStartIntermediate = false;
  if (
    landedCheck.url.includes("/webclass/show_info.php") ||
    (landedCheck.startButton && /開始|閲覧/.test(landedCheck.startButton.value))
  ) {
    const decision = classifyStartIntermediatePage({
      typeLabel: item.type_label || "",
      kindHint: item.kind_hint || "unknown",
      pageTitle: landedCheck.title,
      pageText: landedCheck.text,
      formAction: landedCheck.startButton?.action || "",
      formMethod: landedCheck.startButton?.method || "get",
      pageUrl: landedCheck.url,
    });

    if (!decision.safeToStart) {
      const infoMd = formatInfoMarkdown({
        heading: item.title,
        courseName: item.course_name,
        section: item.section,
        url: item.url,
        availability: item.availability,
        intro: landedCheck.text,
        extraLines: [
          `※ 中間ページ「開始」の安全判定により押下を見送りました: ${decision.reason}`,
        ],
      });
      return buildResolvedItem({
        ...baseFields,
        resolved_type:
          /テスト|試験|アンケート|クイズ/.test(landedCheck.title + " " + (item.type_label || ""))
            ? "quiz_info"
            : /レポート|課題/.test(landedCheck.title + " " + (item.type_label || ""))
              ? "assignment_info"
              : "html_content",
        artifacts: [
          {
            name: `${sanitizeFilename(item.title, "info")}_info.md`,
            url: landedCheck.url,
            mime_hint: "text/markdown",
            size: Buffer.byteLength(infoMd, "utf8"),
            kind: "info",
            inline_content: infoMd,
          },
        ],
        requires_human: true,
        notes: `中間ページ「開始」を押下せず情報のみ記録（${decision.reason}）`,
        metadata: { intermediate_page_url: landedCheck.url, start_decision: decision },
      });
    }

    // Verified safe learning-content viewing start: allow ONLY this single POST to show_info.php
    guard.allowOnceSafeStartPost((url, body) =>
      url === landedCheck.startButton.action && body === landedCheck.startButton.body
    );
    try {
      const [postNavResp] = await Promise.all([
        pwPage.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => null),
        activeStartFrame.click('form input[type="submit"][name="next"], form button[type="submit"][name="next"]'),
      ]);
      const postNavStatus = readResponseStatus(postNavResp);
      if (postNavStatus !== null && postNavStatus !== 200) {
        return buildResolvedItem({
          ...baseFields,
          resolved_type: "unavailable",
          artifacts: [],
          requires_human: true,
          notes: `WebClass開始後の教材ページが HTTP ${postNavStatus} を返したため取得できませんでした`,
          metadata: { http_status: postNavStatus },
        });
      }
      await pwPage.waitForLoadState("domcontentloaded", { timeout: 12000 }).catch(() => {});
      await waitForWebClassContentReady();
      const postMobileStatus = await followWebClassMobileRedirectIfPresent();
      if (postMobileStatus !== 200) {
        return buildResolvedItem({
          ...baseFields,
          resolved_type: "unavailable",
          artifacts: [],
          requires_human: true,
          notes: `WebClass教材ページが HTTP ${postMobileStatus} を返したため取得できませんでした`,
          metadata: { http_status: postMobileStatus },
        });
      }
      passedStartIntermediate = true;
    } finally {
      guard.clearSafeStartPost();
    }
  }

  // Bail out immediately if navigation landed on a Chromium error page (e.g. ERR_BLOCKED_BY_CLIENT)
  const landedMainUrl = page.url();
  if (landedMainUrl.startsWith("chrome-error://")) {
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "unavailable",
      artifacts: [],
      requires_human: true,
      notes: "ブラウザがエラーページを返したため教材を取得できませんでした（ERR_BLOCKED_BY_CLIENT 等）",
      metadata: { error_frame_url: landedMainUrl },
    });
  }
  assertConsistentWebClassIds(
    expectedMaterialIds,
    collectWebClassContentsIds(landedMainUrl),
    "WEBCLASS_CONTENTS_MISMATCH",
    "WebClass landed on a different material ID than requested.",
    { requireActualWhenExpected: false }
  );

  // Check for WebClass multi-page textbook session manifest (`TxtbkSession[persistentValues]`)
  const textbookState = await page.evaluate(() => ({
    url: location.href,
    persistentValues:
      document.querySelector('input[name="TxtbkSession[persistentValues]"]')?.value || "",
  }));

  let txtbkCanonicalIds = [];
  if (textbookState.persistentValues) {
    let parsedSession = null;
    try {
      const rawBuf = Buffer.from(textbookState.persistentValues, "base64");
      parsedSession = parsePhpSerialized(rawBuf);
    } catch {
      parsedSession = null;
    }
    if (!parsedSession || typeof parsedSession !== "object" || Array.isArray(parsedSession)) {
      throw new UniversityFetchError(
        "WEBCLASS_SESSION_PARSE_ERROR",
        "Failed to parse WebClass TxtbkSession[persistentValues]."
      );
    }

    const sessionIds = [];
    if (parsedSession.contents_id !== undefined && parsedSession.contents_id !== null && String(parsedSession.contents_id) !== "") {
      sessionIds.push(String(parsedSession.contents_id));
    }
    if (parsedSession.set_contents_id !== undefined && parsedSession.set_contents_id !== null && String(parsedSession.set_contents_id) !== "") {
      sessionIds.push(String(parsedSession.set_contents_id));
    }
    assertConsistentWebClassIds(
      expectedMaterialIds,
      collectWebClassContentsIds(textbookState.url),
      "WEBCLASS_CONTENTS_MISMATCH",
      "WebClass textbook page material ID does not match the requested material.",
      { requireActualWhenExpected: false }
    );
    const anchorIds = [
      ...expectedMaterialIds,
      ...collectWebClassContentsIds(landedMainUrl),
      ...collectWebClassContentsIds(textbookState.url),
    ];
    assertConsistentWebClassIds(
      anchorIds,
      sessionIds,
      "WEBCLASS_CONTENTS_MISMATCH",
      "WebClass TxtbkSession material ID does not match the requested material.",
      { requireActualWhenExpected: false }
    );

    const contentMap = parsedSession?.content;
    const pageKeys = contentMap && typeof contentMap === "object"
      ? Object.keys(contentMap)
          .map((k) => Number(k))
          .filter((n) => Number.isFinite(n))
          .sort((a, b) => a - b)
      : [];

    const canonicalIds = anchorIds.length > 0 ? anchorIds : sessionIds;
    txtbkCanonicalIds = canonicalIds;
    for (const pageNum of pageKeys) {
      const entry = contentMap[String(pageNum)] || contentMap[pageNum];
      if (!entry || typeof entry !== "object") continue;
      const entryUrlIds = collectWebClassContentsIds(String(entry.url || ""));
      assertConsistentWebClassIds(
        canonicalIds,
        entryUrlIds,
        "WEBCLASS_CONTENTS_MISMATCH",
        "WebClass TxtbkSession subpage material ID does not match the requested material.",
        { requireActualWhenExpected: false }
      );
    }

    if (pageKeys.length > 1) {
      const contentsId = String(parsedSession.contents_id || "");
      let currentAcs = "";
      try {
        currentAcs = new URL(textbookState.url).searchParams.get("acs_") || "";
      } catch {
        currentAcs = "";
      }

      const artifacts = [];
      const subcontents = [];
      const subVideos = [];
      const subExternalUrls = [];
      const usedNames = new Set();

      const uniqueName = (candidate) => {
        const clean = sanitizeFilename(candidate, "artifact");
        if (!usedNames.has(clean)) {
          usedNames.add(clean);
          return clean;
        }
        const ext = path.extname(clean);
        const stem = ext ? clean.slice(0, -ext.length) : clean;
        let idx = 2;
        while (usedNames.has(`${stem}_${idx}${ext}`)) idx++;
        const finalName = `${stem}_${idx}${ext}`;
        usedNames.add(finalName);
        return finalName;
      };

      for (const pageNum of pageKeys) {
        const entry = contentMap[String(pageNum)] || contentMap[pageNum];
        if (!entry || typeof entry !== "object") continue;

        const subTitle = String(entry.H2 || `page_${pageNum}`).trim();
        const relFile = String(entry.FILE || "").trim();
        const entryUrlStr = String(entry.url || "").trim();
        let contentsUrl = "";
        let groupId = "";
        try {
          const eu = new URL(entryUrlStr, DEFAULT_URLS.webclassOrigin);
          contentsUrl = eu.searchParams.get("contents_url") || "";
          const gm = contentsUrl.match(/\/course\/\d+\/([^/]+)\//);
          if (gm) groupId = gm[1];
        } catch {
          // ignore
        }

        const pagePrefix = String(pageNum).padStart(2, "0");

        // Sub-case A: explicit ATTACH (e.g. Word .docx or PDF attachment)
        if (entry.ATTACH && entry.ATTACH.contents && entry.ATTACH.file_name) {
          const rawAttachName = String(entry.ATTACH.file_name).trim();
          const attachExt = path.extname(rawAttachName).toLowerCase();
          const fileExt = relFile ? path.extname(relFile).toLowerCase() : "";
          const artifactName = uniqueName(rawAttachName);
          const mimeHint = guessMimeFromName(artifactName);

          let dlUrl = "";
          if (relFile && contentsUrl && fileExt && fileExt === attachExt) {
            dlUrl = new URL(`${contentsUrl}${relFile}`, DEFAULT_URLS.webclassOrigin).toString();
          } else {
            const params = new URLSearchParams({
              target_type: "attach",
              file: String(entry.ATTACH.contents),
              contents_id: contentsId,
              group_id: groupId,
              file_name: rawAttachName,
            });
            if (currentAcs) params.set("acs_", currentAcs);
            const fileDownUrl = `${DEFAULT_URLS.webclassOrigin}/webclass/file_down.php?${params.toString()}`;
            dlUrl = await unwrapWebClassFileDownUrl(requestContext, fileDownUrl, { dryRun });
          }

          artifacts.push({
            name: artifactName,
            url: dlUrl,
            mime_hint: mimeHint,
            size: null,
            kind: "file",
            ...(isZipArtifact(artifactName, mimeHint) ? { extract: true } : {}),
          });
          subcontents.push({
            page: pageNum,
            title: subTitle,
            kind: "attachment",
            artifact_name: artifactName,
          });
          continue;
        }

        // Sub-case B: direct FILE without ATTACH (e.g. .pdf, .m4a, .mp4, .m3u8)
        if (relFile && contentsUrl) {
          const absFileUrl = new URL(`${contentsUrl}${relFile}`, DEFAULT_URLS.webclassOrigin).toString();
          if (/\.m3u8(\?|$)/i.test(relFile)) {
            subVideos.push({
              page: pageNum,
              title: subTitle,
              url: absFileUrl,
              downloadable: false,
              format: "hls_m3u8",
            });
            subcontents.push({
              page: pageNum,
              title: subTitle,
              kind: "video_stream",
              url: absFileUrl,
              downloadable: false,
            });
            continue;
          }

          const ext = path.extname(relFile) || "";
          const artifactName = uniqueName(`${pagePrefix}_${subTitle}${ext}`);
          const mimeHint = guessMimeFromName(artifactName);
          artifacts.push({
            name: artifactName,
            url: absFileUrl,
            mime_hint: mimeHint,
            size: null,
            kind: "file",
            ...(isZipArtifact(artifactName, mimeHint) ? { extract: true } : {}),
          });
          subcontents.push({
            page: pageNum,
            title: subTitle,
            kind: "file",
            artifact_name: artifactName,
          });
          continue;
        }

        // Sub-case C: text/link sub-page (FILE is empty; fetch read-only txtbk_show_text.php)
        if (entryUrlStr && requestContext) {
          const absSubUrl = new URL(entryUrlStr, DEFAULT_URLS.webclassOrigin).toString();
          const parsedSub = await readWebClassSubpage(requestContext, absSubUrl, { expectedIds: canonicalIds, config });
          for (const extUrl of parsedSub.externalUrls) {
            if (!subExternalUrls.includes(extUrl)) subExternalUrls.push(extUrl);
          }
          for (const fdUrl of parsedSub.fileDownUrls) {
            const name = uniqueName(filenameFromUrl(fdUrl, `${pagePrefix}_${subTitle}`));
            const mimeHint = guessMimeFromName(name);
            artifacts.push({
              name,
              url: fdUrl,
              mime_hint: mimeHint,
              size: null,
              kind: "attachment",
            });
          }

          const infoMd = formatInfoMarkdown({
            heading: `${item.title} — ${subTitle}`,
            courseName: item.course_name,
            section: item.section,
            url: absSubUrl,
            intro: parsedSub.plainText,
            extraLines:
              parsedSub.externalUrls.length > 0
                ? ["## 外部リンク", "", ...parsedSub.externalUrls.map((u) => `- ${u}`)]
                : [],
          });
          const mdName = uniqueName(`${pagePrefix}_${subTitle}.md`);
          artifacts.push({
            name: mdName,
            url: absSubUrl,
            mime_hint: "text/markdown",
            size: Buffer.byteLength(infoMd, "utf8"),
            kind: "info",
            inline_content: infoMd,
          });
          subcontents.push({
            page: pageNum,
            title: subTitle,
            kind: parsedSub.externalUrls.length > 0 ? "external_link_page" : "text_page",
            artifact_name: mdName,
            ...(parsedSub.externalUrls.length > 0 ? { external_urls: parsedSub.externalUrls } : {}),
          });
        }
      }

      if (subcontents.length !== pageKeys.length) {
        throw new UniversityFetchError("WEBCLASS_SUBPAGE_UNAVAILABLE", "Not all textbook parts could be resolved.");
      }
      const notesParts = [
        passedStartIntermediate
          ? `中間ページ「開始」（学習コンテンツ閲覧）を通過し、全${pageKeys.length}パートのサブコンテンツを解決`
          : `複数パート教材（全${pageKeys.length}パート）のサブコンテンツを解決`,
      ];
      if (subVideos.length > 0) {
        notesParts.push(`動画ストリーム ${subVideos.length} 件（直接ダウンロード不可）`);
      }
      if (subExternalUrls.length > 0) {
        notesParts.push(`外部リンク ${subExternalUrls.length} 件記録`);
      }

      return buildResolvedItem({
        ...baseFields,
        resolved_type: artifacts.length > 1 ? "multi_file" : artifacts.length === 1 ? "single_file" : "video",
        artifacts,
        requires_human: false,
        notes: notesParts.join(" / "),
        metadata: {
          passed_start_intermediate: passedStartIntermediate,
          subcontent_count: pageKeys.length,
          subcontents,
          ...(subVideos.length > 0 ? { videos: subVideos } : {}),
          ...(subExternalUrls.length > 0 ? { external_urls: subExternalUrls } : {}),
        },
      });
    }
  }

  // Inspect main document and all nested frames (AttachedQuestion, providePDF, pdfViewer, etc.)
  const frameAnchorIds = [
    ...expectedMaterialIds,
    ...collectWebClassContentsIds(landedMainUrl),
    ...txtbkCanonicalIds,
  ];
  const fileDownLinks = [];
  const directDataFiles = [];
  const videoUrls = [];
  const externalUrls = [];
  let hasNextPage = false;

  for (const frame of page.frames()) {
    const fUrl = frame.url();
    if (!fUrl || fUrl === "about:blank") continue;

    assertConsistentWebClassIds(
      frameAnchorIds,
      collectWebClassContentsIds(fUrl),
      "WEBCLASS_CONTENTS_MISMATCH",
      "WebClass child frame material ID does not match the requested material.",
      { requireActualWhenExpected: false }
    );

    // Extract direct file path from loadit.php?file=/webclass/data/...
    try {
      const fu = new URL(fUrl);
      if (fu.pathname.includes("loadit.php") && fu.searchParams.get("file")) {
        const relFile = fu.searchParams.get("file");
        const absFile = new URL(relFile, DEFAULT_URLS.webclassOrigin).toString();
        if (!directDataFiles.includes(absFile)) {
          directDataFiles.push(absFile);
        }
      }
    } catch {
      // ignore
    }

    const frameInfo = await frame
      .evaluate(() => {
        const anchors = Array.from(document.querySelectorAll("a[href]")).map((a) => ({
          text: (a.innerText || "").trim(),
          href: a.href,
        }));
        const videos = Array.from(document.querySelectorAll("video, video source, iframe"))
          .map((el) => el.src || el.getAttribute("src") || "")
          .filter(Boolean);
        const iframeSrcs = Array.from(document.querySelectorAll("iframe[src], frame[src]"))
          .map((el) => el.src || el.getAttribute("src") || "")
          .filter(Boolean);
        const nextBtn = anchors.some((a) =>
          /TextbookClient\.nextPage|次へ|next/i.test(a.href + " " + a.text)
        );
        return { anchors, videos, iframeSrcs, nextBtn };
      })
      .catch(() => null);

    if (!frameInfo) continue;
    if (frameInfo.nextBtn) hasNextPage = true;

    for (const src of frameInfo.iframeSrcs || []) {
      assertConsistentWebClassIds(
        frameAnchorIds,
        collectWebClassContentsIds(src),
        "WEBCLASS_CONTENTS_MISMATCH",
        "WebClass embedded frame material ID does not match the requested material.",
        { requireActualWhenExpected: false }
      );
      try {
        const iu = new URL(src, DEFAULT_URLS.webclassOrigin);
        if (iu.pathname.includes("loadit.php") && iu.searchParams.get("file")) {
          const relFile = iu.searchParams.get("file");
          const absFile = new URL(relFile, DEFAULT_URLS.webclassOrigin).toString();
          if (!directDataFiles.includes(absFile)) {
            directDataFiles.push(absFile);
          }
        }
      } catch {
        // ignore
      }
    }

    for (const a of frameInfo.anchors) {
      if (
        a.href.includes("/webclass/file_down.php") ||
        a.href.includes("/webclass/download.php") ||
        a.href.includes("/webclass/loadit.php")
      ) {
        assertConsistentWebClassIds(
          frameAnchorIds,
          collectWebClassContentsIds(a.href),
          "WEBCLASS_CONTENTS_MISMATCH",
          "WebClass attachment link material ID does not match the requested material.",
          { requireActualWhenExpected: false }
        );
      }
      if (a.href.includes("/webclass/file_down.php")) {
        if (!fileDownLinks.some((x) => x.href === a.href)) {
          fileDownLinks.push(a);
        }
      } else if (a.href.includes("/webclass/data/course/")) {
        if (!directDataFiles.includes(a.href)) {
          directDataFiles.push(a.href);
        }
      } else if (
        a.href.startsWith("http") &&
        !a.href.startsWith(DEFAULT_URLS.webclassOrigin) &&
        !a.href.startsWith(DEFAULT_URLS.hoppiiPortal)
      ) {
        if (!externalUrls.includes(a.href)) {
          externalUrls.push(a.href);
        }
      }
    }

    for (const v of frameInfo.videos) {
      if (
        /\.(mp4|webm|m4v)(\?|$)/i.test(v) ||
        VIDEO_IFRAME_PATTERNS.some((p) => p.test(v))
      ) {
        if (!videoUrls.includes(v)) videoUrls.push(v);
      }
    }
  }

  if (hasNextPage) {
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "unavailable",
      artifacts: [],
      requires_human: true,
      notes: "複数ページ教材の次ページ導線を検出しましたが、TxtbkSessionで全ページを展開できなかったため不完全として取得を見送りました",
      metadata: {
        incomplete_multipage: true,
        reason_code: "WEBCLASS_TEXTBOOK_INCOMPLETE",
        ...(fileDownLinks.length > 0 || directDataFiles.length > 0
          ? { first_page_attachment_count: fileDownLinks.length + directDataFiles.length }
          : {}),
        ...(videoUrls.length > 0 ? { first_page_video_urls: videoUrls } : {}),
        ...(externalUrls.length > 0 ? { first_page_external_urls: externalUrls } : {}),
      },
    });
  }

  const artifacts = await resolveWebClassFileDownArtifacts(fileDownLinks, directDataFiles, {
    requestContext,
    title: item.title,
    dryRun,
  });
  for (const artifact of artifacts) {
    assertConsistentWebClassIds(
      frameAnchorIds,
      collectWebClassContentsIds(artifact.url),
      "WEBCLASS_CONTENTS_MISMATCH",
      "WebClass resolved artifact material ID does not match the requested material.",
      { requireActualWhenExpected: false }
    );
  }
  if (fileDownLinks.length === 0) {
    for (const dataUrl of directDataFiles) {
      const ext = path.extname(new URL(dataUrl).pathname) || ".pdf";
      const cleanName = sanitizeFilename(
        item.title.endsWith(ext) ? item.title : `${item.title}${ext}`
      );
      const mimeHint = guessMimeFromName(cleanName);
      artifacts.push({
        name: cleanName,
        url: dataUrl,
        mime_hint: mimeHint,
        size: null,
        kind: "file",
        ...(isZipArtifact(cleanName, mimeHint) ? { extract: true } : {}),
      });
    }
  }

  if (artifacts.length > 0) {
    const isSingleZip =
      artifacts.length === 1 && isZipArtifact(artifacts[0].name, artifacts[0].mime_hint);
    return buildResolvedItem({
      ...baseFields,
      resolved_type: isSingleZip
        ? "zip"
        : artifacts.length === 1
          ? "single_file"
          : "multi_file",
      artifacts,
      requires_human: false,
      notes:
        directDataFiles.length > 0
          ? "WebClass内蔵ビューアから実ファイルURLを抽出"
          : "WebClass添付ファイルURLを抽出",
    });
  }

  if (videoUrls.length > 0) {
    const downloadable = videoUrls.some((v) => /\.(mp4|webm|m4v)(\?|$)/i.test(v));
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "video",
      artifacts: [],
      requires_human: false,
      notes: `動画コンテンツ。URLとメタ情報のみ記録（直接ダウンロード可否: ${downloadable ? "可" : "不可"}）`,
      metadata: { video_urls: videoUrls, downloadable },
    });
  }

  if (externalUrls.length > 0 && !hasNextPage) {
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "external_url",
      artifacts: [],
      requires_human: false,
      notes: "外部リンク。URLのみ記録し自動取得は対象外",
      metadata: { external_url: externalUrls[0], all_external_urls: externalUrls },
    });
  }

  // Fallback: WebClass HTML textbook content (capture main content frame HTML)
  const contentFrame =
    page.frames().find((f) => f.name() === "AttachedQuestion" || f.url().includes("txtbk_")) ||
    page.frames()[0];
  const contentFrameUrl = contentFrame ? contentFrame.url() : "";
  const htmlBody = contentFrame
    ? await contentFrame.evaluate(() => document.documentElement?.outerHTML || "").catch(() => "")
    : "";

  if (htmlBody) {
    const htmlBuf = Buffer.from(htmlBody, "utf8");
    if (contentFrameUrl.startsWith("chrome-error://") || isBrowserErrorHtml(htmlBuf)) {
      return buildResolvedItem({
        ...baseFields,
        resolved_type: "unavailable",
        artifacts: [],
        requires_human: true,
        notes: "ブラウザがエラーページを返したため教材を取得できませんでした（ERR_BLOCKED_BY_CLIENT 等）",
        metadata: { error_frame_url: contentFrameUrl },
      });
    }
    if (isLoginOrErrorHtml(htmlBuf)) {
      throw new SessionRequiredError(
        "webclass",
        formatSessionRequiredGuidance("webclass", config),
        { landed_url: contentFrameUrl || targetUrl }
      );
    }
    if (!hasSubstantiveHtmlContent(htmlBody)) {
      return buildResolvedItem({
        ...baseFields,
        resolved_type: "unavailable",
        artifacts: [],
        requires_human: true,
        notes: "WebClass教材ページに実質的な本文コンテンツが見つかりませんでした",
        metadata: { content_frame_url: contentFrameUrl },
      });
    }
    return buildResolvedItem({
      ...baseFields,
      resolved_type: "html_content",
      artifacts: [
        {
          name: `${sanitizeFilename(item.title, "content")}.html`,
          url: targetUrl,
          mime_hint: "text/html",
          size: Buffer.byteLength(htmlBody, "utf8"),
          kind: "html_page",
          inline_content: staticMaterialHtml(htmlBody),
        },
      ],
      requires_human: false,
      notes: "WebClass HTML教材",
    });
  }

  return buildResolvedItem({
    ...baseFields,
    resolved_type: "unavailable",
    artifacts: [],
    requires_human: true,
    notes: "解決可能な成果物を検出できませんでした",
  });
}

function selectItems(listed, all, normalizedIds, warnings) {
  const itemById = new Map(listed.items.map((it) => [it.item_id, it]));
  const targetItems = [];

  if (all) {
    targetItems.push(...listed.items);
  } else {
    for (const id of normalizedIds) {
      const found = itemById.get(id);
      if (!found) {
        warnings.push({
          code: "ITEM_NOT_FOUND",
          item_id: id,
          message: `Item ID "${id}" was not found in course "${listed.course.course_name}".`,
        });
      } else {
        targetItems.push(found);
      }
    }
  }

  return targetItems;
}

function resolutionStatus(resolved, expected, warnings) {
  const ok = resolved.length > 0;
  return { ok, partial: ok && (resolved.length < expected || hasIncompleteListing(warnings)) };
}

/**
 * Layer 2: Resolve selected item_ids into concrete artifact manifests (strictly read-only).
 */
export async function resolveItems({
  source,
  course,
  courseMapPath,
  courseSitesPath,
  itemIds = [],
  all = false,
  concurrency = 4,
  manifestPath,
  profileDir,
  port,
  headed = false,
  env, runtimeConfig, vpnMode, probe, vpnFallback = withMoodleVpnFallback, pythonBin,
  dryRun = false,
} = {}) {
  const tStart = performance.now();
  if (!SOURCES.includes(source)) {
    throw new UniversityFetchError("INVALID_ARGUMENT", `Invalid source: ${source}`, {
      allowed: [...SOURCES],
    });
  }
  await prepareSources(source, SOURCES, { env, runtimeConfig, mode: vpnMode, probe }, vpnFallback);
  if (!course || !String(course).trim()) {
    throw new UniversityFetchError("INVALID_ARGUMENT", "Missing required parameter: course");
  }

  const normalizedIds = Array.isArray(itemIds)
    ? itemIds.map((x) => String(x).trim()).filter(Boolean)
    : typeof itemIds === "string"
      ? itemIds
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      : [];

  if (!all && normalizedIds.length === 0) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      "Specify at least one item_id via itemIds (or pass all: true)."
    );
  }

  const ledger = loadLedger(manifestPath, { env });
  if (source === "site") {
    const tCourse0 = performance.now();
    const listed = await listSiteItems(course, ledger, { courseMapPath, courseSitesPath, env, runtimeConfig });
    const courseLoadMs = Math.round(performance.now() - tCourse0);
    const warnings = ledger.warning ? [ledger.warning, ...listed.warnings] : [...listed.warnings];
    const tResolve0 = performance.now();
    const items = [];
    const resolved = selectItems(listed, all, normalizedIds, warnings).map((item) => {
      const tItem0 = performance.now();
      const result = resolveSiteItem(item);
      items.push({ item_id: item.item_id, ms: Math.round(performance.now() - tItem0) });
      return result;
    });
    return {
      ...resolutionStatus(resolved, all ? listed.items.length : normalizedIds.length, warnings),
      source: listed.source,
      course: listed.course,
      resolved,
      safety_audit: listed.safety_audit,
      timings_ms: {
        browser_connect_ms: 0,
        course_load_ms: courseLoadMs,
        resolve_ms: Math.round(performance.now() - tResolve0),
        total_ms: Math.round(performance.now() - tStart),
        items,
      },
      warnings,
    };
  }

  const tBrowser0 = performance.now();
  if (source === "moodle") await vpnFallback.preflight?.({ env, runtimeConfig, mode: vpnMode, probe });
  const browser = await DedicatedBrowser.launch({ profileDir, port, headed, env, runtimeConfig, pythonBin });
  const browserConnectMs = Math.round(performance.now() - tBrowser0);

  try {
    const runWithPage = () =>
      browser.withPage(async (page, pwPage) => {
      // Enumerate course items once so we have fresh session + metadata + live URLs.
      // For Moodle with explicit item_ids, reuse a very recent in-memory list_items snapshot
      // when all requested item_ids are present (each item's live endpoint is still fetched below).
      const tCourse0 = performance.now();
      let listed = null;
      if (source === "moodle" && !all && normalizedIds.length > 0) {
        const snap = getRecentMoodleCourseSnapshot(course, { courseMapPath, env, runtimeConfig, ledger, requestContext: browser.request });
        if (snap) {
          const snapIds = new Set(snap.items.map((it) => it.item_id));
          if (normalizedIds.every((id) => snapIds.has(id))) {
            listed = snap;
          }
        }
      }
      if (!listed) {
        listed =
          source === "webclass"
            ? await listWebClassItemsWithPage(page, course, ledger, { courseMapPath, env, runtimeConfig })
            : await listMoodleItemsWithPage(page, course, ledger, {
                courseMapPath, env, runtimeConfig, requestContext: browser.request,
              });
      }
      const courseLoadMs = Math.round(performance.now() - tCourse0);

      const warnings = [...listed.warnings];
      if (ledger.warning) {
        warnings.unshift(ledger.warning);
      }

      const targetItems = selectItems(listed, all, normalizedIds, warnings);

      // Install network-level read-only route guard before opening any individual items
      const guard = browser.guard;
      const tResolve0 = performance.now();
      const resolved = [];
      const itemTimings = [];

      try {
        if (source === "moodle") {
          // Moodle read-only endpoints are stateless per cmid; resolve in parallel (bounded concurrency <= 6)
          const perItemResults = await mapWithConcurrency(
            targetItems,
            concurrency,
            async (item) => {
              const ti0 = performance.now();
              try {
                const res = await resolveMoodleItem({
                  item,
                  page,
                  requestContext: browser.request,
                  dryRun,
                });
                return { ok: true, res, ms: Math.round(performance.now() - ti0), item };
              } catch (err) {
                if (err instanceof SessionRequiredError) throw err;
                return { ok: false, err, ms: Math.round(performance.now() - ti0), item };
              }
            }
          );
          for (const r of perItemResults) {
            itemTimings.push({ item_id: r.item.item_id, ms: r.ms });
            if (r.ok) {
              resolved.push(r.res);
            } else {
              warnings.push({
                code: r.err.code || "RESOLVE_ITEM_ERROR",
                item_id: r.item.item_id,
                title: r.item.title,
                message: r.err.message || String(r.err),
              });
            }
          }
        } else {
          // WebClass uses server-side PHP $_SESSION state for do_contents.php; resolve sequentially
          const dateSectionMap = buildDateSectionMap(listed.items);
          for (const item of targetItems) {
            guard.allowMaterialEntry(null);
            const ti0 = performance.now();
            try {
              const res = await resolveWebClassItem({
                item,
                liveUrl: listed.liveHrefs?.get(item.item_id) || item.url,
                page,
                pwPage,
                guard,
                requestContext: browser.request,
                dryRun,
              });
              const secNorm = String(res.section || "").normalize("NFKC").trim();
              if (dateSectionMap.has(secNorm)) {
                res.metadata = {
                  ...(res.metadata || {}),
                  section_session_number: dateSectionMap.get(secNorm),
                };
              }
              itemTimings.push({ item_id: item.item_id, ms: Math.round(performance.now() - ti0) });
              resolved.push(res);
            } catch (err) {
              if (err instanceof SessionRequiredError) {
                throw err;
              }
              itemTimings.push({ item_id: item.item_id, ms: Math.round(performance.now() - ti0) });
              warnings.push({
                code: err.code || "RESOLVE_ITEM_ERROR",
                item_id: item.item_id,
                title: item.title,
                message: err.message || String(err),
              });
            }
          }
        }
      } finally {
        guard.clearSafeStartPost();
        guard.allowMaterialEntry(null);
      }

      const resolveMs = Math.round(performance.now() - tResolve0);

      return {
        ...resolutionStatus(resolved, all ? listed.items.length : normalizedIds.length, warnings),
        source: listed.source,
        course: listed.course,
        resolved,
        safety_audit: guard.audit,
        timings_ms: {
          browser_connect_ms: browserConnectMs,
          course_load_ms: courseLoadMs,
          resolve_ms: resolveMs,
          total_ms: Math.round(performance.now() - tStart),
          items: itemTimings,
        },
        warnings,
      };
    });

    return source === "moodle" ? await vpnFallback(runWithPage, { env, runtimeConfig, mode: vpnMode, probe }) : await runWithPage();
  } finally {
    await browser.close();
  }
}
