import { decodedForInspection as decodeDeep } from "../core/redact.mjs";
import { load } from "cheerio";
import { isDate } from "../core/dates.mjs";
import { sanitizeOnlineUrl, sanitizeOpacText } from "./opac.mjs";
import { CIS_ORIGIN } from "./faculty-news-faculties.mjs";
import { digest, isNewsArticle } from "./faculty-news-http.mjs";

const compact = text => text.replace(/\s+/g, " ").trim();
// Align key coverage with src/core/redact.mjs, src/layers/opac.mjs, and src/sources/hoppii.mjs,
// preserving camelCase / unseparated forms (accessToken, refreshToken, csrfToken, clientSecret, etc.).
const SENSITIVE_KEY_PATTERN =
  /(?:acs_|sesskey|(?:(?:[a-z0-9_-]+[_-])|(?:access|refresh|id|auth|csrf(?:middleware)?|client|api|app|user|session|oauth|bearer|security|x-amz-security|x-amz|x-goog))?(?:token|secret|password|passwd|signature|credential)|(?:api|access)[_-]?key|session[_-]?id|phpsessid|jsessionid|auth(?:orization)?|pwd|sid|sig|opkey|tikey|samlrequest|samlresponse|relaystate|awsaccesskeyid|googleaccessid|cookie|loginmode|ticket)/i;
const SENSITIVE_PARAM_EXACT = new RegExp("^" + SENSITIVE_KEY_PATTERN.source + "$", "i");
const SECRET_ASSIGNMENT_PATTERN = new RegExp(
  "(?<![a-z0-9_-])" + SENSITIVE_KEY_PATTERN.source + "[\"']?\\s*(?:=|%3d|:|：)",
  "i"
);
const SECRET_LABEL_END_PATTERN = new RegExp(
  "(?<![a-z0-9_-])" + SENSITIVE_KEY_PATTERN.source + "[\"']?\\s*(?:=|%3d|:|：)\\s*$",
  "i"
);
const SECRET_KEY_ONLY_END_PATTERN = new RegExp(
  "(?<![a-z0-9_-])" + SENSITIVE_KEY_PATTERN.source + "[\"']?\\s*$",
  "i"
);
const LEADING_ASSIGNMENT_PATTERN = /^\s*(?:=|%3d|:|：)/i;
const ONLY_ASSIGNMENT_PATTERN = /^\s*(?:=|%3d|:|：)\s*$/i;
// Positive allowlist based on Hosei CMS official student-facing tag conventions.
const POSITIVE_STUDENT_TAG =
  /^(?:(?:保護者|保証人|教職員|大学院生|学部生|留学生)[・、/&])?(?:在学生|在学者)(?:[・、/&](?:保護者|保証人|教職員|大学院生|学部生|留学生))*(?:の方へ|へ|向け)?$/;
const isStudentTag = tag => POSITIVE_STUDENT_TAG.test(compact(tag).normalize("NFKC").replace(/\s+/g, ""));
const ANCHOR_MARKER_RE = /\uE000(\d+)\uE001|\uE002(\d+)\uE003/g;

function clean(text) {
  const decoded = decodeDeep(text);
  if (decoded === null || SECRET_ASSIGNMENT_PATTERN.test(decoded)) return "[REDACTED]";
  return sanitizeOpacText(text);
}

const label = node => clean(compact(node.text()));
const invalid = () => ({ error: "parse_failed" });

function publicLink(raw, base) {
  if (!raw?.trim() || raw.trim().startsWith("#")) return null;
  const url = URL.parse(raw, base);
  if (!url || url.port || url.searchParams.has("auth") || clean(url.href) !== url.href) return null;
  const pathname = decodeDeep(url.pathname);
  const parameters = decodeDeep(url.search + url.hash);
  if (pathname === null || parameters === null) return null;
  for (const segment of pathname.split(/[/?#;&,]/)) {
    const eqIndex = segment.search(/[:=]/);
    if (eqIndex > 0 && SENSITIVE_PARAM_EXACT.test(segment.slice(0, eqIndex).trim())) return null;
  }
  for (const key of new URLSearchParams(parameters.replace(/^[?#]/, "").replace(/[?#;]/g, "&")).keys()) {
    if (SENSITIVE_PARAM_EXACT.test(key.trim())) return null;
  }
  return sanitizeOnlineUrl(url.href).url;
}

function attachment(url, text) {
  const filename = new URL(url).pathname.split("/").pop();
  const extension = filename.match(/\.(pdf|docx?|xlsx?|pptx?|csv|zip|rtf|od[ts]|jpe?g|png)$/i)?.[1];
  return extension ? { url, text, filename, extension: extension.toLowerCase() } : null;
}

function cmsRow($, row, base, source) {
  const link = row.children("a.link");
  if (!row.is("li.item") || link.length !== 1) return null;
  const title = label(link.find("p.text"));
  const url = publicLink(link.attr("href"), base);
  const tags = link.find("ul.list-cmn-tag > li").toArray().map(el => label($(el))).filter(Boolean);
  const datePattern = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/;
  const match = tags.find(tag => datePattern.test(tag))?.match(datePattern);
  if (!match || !url || !title) return null;
  const date = [match[1], match[2].padStart(2, "0"), match[3].padStart(2, "0")].join("-");
  const students = source !== "info" || tags.some(isStudentTag);
  return { title, url, date, tags: tags.filter(tag => !datePattern.test(tag)), students };
}

function cisRow(row, base) {
  const uuid = row.attr("data-uuid");
  const title = label(row.find(".l_news_title"));
  const date = row.find("time[datetime]").first().attr("datetime")?.split("T")[0];
  const url = publicLink(row.attr("data-item-url"), base);
  const href = row.find("a[href]").first().attr("href");
  const category = label(row.find(".l_news_category"));
  const groups = ["l_cis", "l_gs", "l_common"].filter(name => row.hasClass(name));
  const audiences = ["l_internal", "l_general"].filter(name => row.hasClass(name));
  if (!row.is("article.row.l_news") || !/^[\w-]{1,64}$/.test(uuid ?? "") || !title || !url ||
      (href && publicLink(href, base) !== url) || !category || groups.length !== 1 || audiences.length !== 1 ||
      ![undefined, "0"].includes(row.attr("data-secret"))) return null;
  return {
    title, url, date, uuid, tags: [category], organization: groups[0], visibility: audiences[0],
    students: audiences[0] === "l_internal",
  };
}

function cisRowIdentity(row, base) {
  const uuid = row.attr("data-uuid");
  if (!/^[\w-]{1,64}$/.test(uuid ?? "")) return null;
  const itemUrl = publicLink(row.attr("data-item-url"), base);
  const href = row.find("a[href]").first().attr("href");
  const hrefUrl = href ? publicLink(href, base) : null;
  const urls = [...new Set([itemUrl, hrefUrl].filter(Boolean).map(u => u.replace(/\/$/, "")))];
  return { uuid, urls };
}

export function parseNewsList(html, base, faculty, source) {
  const $ = load(html);
  const cis = base.origin === CIS_ORIGIN;
  if ($('input[type="password"], form.post-password-form').length) return invalid();
  const year = cis ? Number(base.pathname.split("/")[2]) : undefined;
  if (cis && !year) return invalid();
  const container = $(cis ? ".entries--archive" : "ul.list-cmn-news");
  if (!container.length) return invalid();
  const rows = container.children();
  if (!rows.length) {
    if (compact(container.text())) return invalid();
    return { items: [], failed_rows: 0, year };
  }
  const itemsById = new Map();
  const seenUrlById = new Map();
  const conflicted = new Set();
  let failed_rows = 0;
  for (const el of rows) {
    const $el = $(el);
    let preItemId = null;
    if (cis) {
      const ident = cisRowIdentity($el, base);
      if (ident) {
        preItemId = "faculty-news:" + digest(faculty + ":" + ident.uuid);
        if (conflicted.has(preItemId)) {
          failed_rows++;
          continue;
        }
        let rowConflicted = ident.urls.length > 1;
        if (!rowConflicted && ident.urls.length === 1) {
          const candidateUrl = ident.urls[0];
          const priorUrl = seenUrlById.get(preItemId);
          if (priorUrl && priorUrl !== candidateUrl) {
            rowConflicted = true;
          } else {
            seenUrlById.set(preItemId, candidateUrl);
          }
        }
        if (rowConflicted) {
          if (itemsById.has(preItemId)) {
            itemsById.delete(preItemId);
            failed_rows++;
          }
          conflicted.add(preItemId);
          failed_rows++;
          continue;
        }
      }
    }
    const row = cis ? cisRow($el, base) : cmsRow($, $el, base, source);
    if (!row || !isDate(row.date) || row.title === "[REDACTED]") {
      failed_rows++;
      continue;
    }
    const identity = row.uuid ?? row.url.replace(/\/$/, "");
    const item_id = preItemId ?? ("faculty-news:" + digest(faculty + ":" + identity));
    if (conflicted.has(item_id)) {
      failed_rows++;
      continue;
    }
    const existing = itemsById.get(item_id);
    if (existing) {
      if (existing.url.replace(/\/$/, "") !== row.url.replace(/\/$/, "")) {
        itemsById.delete(item_id);
        conflicted.add(item_id);
        failed_rows += 2;
        continue;
      }
      existing.students ||= row.students;
      existing.tags = [...new Set([...existing.tags, ...row.tags])];
      if (cis && row.visibility === "l_internal") existing.visibility = "l_internal";
      continue;
    }
    const kind = attachment(row.url, row.title) ? "attachment" : isNewsArticle(new URL(row.url)) ? "article" : "link";
    const detail_args = { faculty, source, item_id, ...(cis ? { year } : {}) };
    const item = { ...row, item_id, kind, detail_args };
    itemsById.set(item_id, item);
  }
  const items = [...itemsById.values()];
  const conflict_ids = [...conflicted];
  if (!items.length && !conflict_ids.length) return invalid();
  if (!items.length) return { error: "parse_failed", failed_rows, conflict_ids, year };
  return { items, failed_rows, ...(conflict_ids.length ? { conflict_ids } : {}), year };
}

export function parseNewsDetail(html, base) {
  const $ = load(html);
  const cis = base.origin === CIS_ORIGIN;
  if ($('input[type="password"], form.post-password-form').length) return invalid();
  const body = cis ? $("article .entry__content, article .entry-content") : $(".contents > section.sec-cmn");
  if (!body.length || (!cis && !$(".ttl-hero-detail").length)) return invalid();
  body.find("script,style,template,noscript,nav,form,iframe,footer,[hidden]").remove();
  const links = [];
  const attachments = [];
  const seen = new Map();
  const linkEntries = [];
  const anchorAlts = [];
  let skipped_links = 0;
  for (const el of body.find("a[href]")) {
    const anchor = $(el);
    const raw = anchor.attr("href");
    if (/^\s*(?:#|mailto:|tel:)/i.test(raw)) continue;
    const url = publicLink(raw, base);
    if (!url) {
      skipped_links++;
      continue;
    }
    const rawAlt = compact(anchor.find("img").attr("alt") || "");
    const hadText = Boolean(compact(anchor.text()));
    let entry = seen.get(url);
    if (!entry) {
      const text = label(anchor) || clean(rawAlt);
      const file = attachment(url, text);
      entry = file ?? { url, text };
      seen.set(url, entry);
      if (file) attachments.push(entry);
      else links.push(entry);
    }
    const idx = linkEntries.length;
    linkEntries.push(entry);
    // Keep image alt text out of the DOM to avoid HTML parsing or merging with adjacent secret labels.
    anchorAlts.push(!hadText ? rawAlt : "");
    anchor.prepend(`\uE000${idx}\uE001`);
    anchor.append(`\uE002${idx}\uE003`);
  }
  body.find("br").replaceWith("\n");
  body.find("p,div,li,tr,section,h1,h2,h3,h4,h5,h6").after("\n");
  body.find("td,th").after(" ");

  // Track the full line span of every anchor (including indented / multiline / image-only anchors).
  const activeAnchors = new Set();
  const anchorSawText = new Set();
  const lineItems = [];
  for (const rawLine of body.text().split(/\n/)) {
    const lineAnchors = new Set(activeAnchors);
    const closedImageOnly = [];
    for (const match of rawLine.matchAll(ANCHOR_MARKER_RE)) {
      if (match[1] !== undefined) {
        const id = Number(match[1]);
        activeAnchors.add(id);
        lineAnchors.add(id);
      } else if (match[2] !== undefined) {
        const id = Number(match[2]);
        activeAnchors.delete(id);
        if (!anchorSawText.has(id) && anchorAlts[id]) closedImageOnly.push(id);
      }
    }
    const plain = compact(rawLine.replace(ANCHOR_MARKER_RE, ""));
    if (plain) {
      for (const id of lineAnchors) anchorSawText.add(id);
      lineItems.push({ plain, anchors: lineAnchors, isVirtual: false });
    } else {
      for (const id of closedImageOnly) {
        lineItems.push({ plain: anchorAlts[id], anchors: new Set([id]), isVirtual: true });
      }
    }
  }

  const redactedFlags = new Array(lineItems.length).fill(false);
  const decodedLines = lineItems.map(item => decodeDeep(item.plain));
  for (let i = 0; i < lineItems.length; i++) {
    const decoded = decodedLines[i];
    if (decoded === null) {
      redactedFlags[i] = true;
      continue;
    }
    if (SECRET_LABEL_END_PATTERN.test(decoded)) {
      redactedFlags[i] = true;
      if (i + 1 < lineItems.length) {
        redactedFlags[i + 1] = true;
        i++;
      }
      continue;
    }
    if (SECRET_KEY_ONLY_END_PATTERN.test(decoded) && i + 1 < lineItems.length) {
      const nextDecoded = decodedLines[i + 1];
      if (nextDecoded === null || LEADING_ASSIGNMENT_PATTERN.test(nextDecoded)) {
        redactedFlags[i] = true;
        redactedFlags[i + 1] = true;
        if (nextDecoded !== null && ONLY_ASSIGNMENT_PATTERN.test(nextDecoded) && i + 2 < lineItems.length) {
          redactedFlags[i + 2] = true;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
    }
    if (clean(lineItems[i].plain) !== lineItems[i].plain) {
      redactedFlags[i] = true;
    }
  }

  // Propagate redaction across all lines belonging to any anchor touched by a redacted line.
  const redactedAnchorIds = new Set();
  for (let i = 0; i < lineItems.length; i++) {
    if (!redactedFlags[i]) continue;
    for (const id of lineItems[i].anchors) redactedAnchorIds.add(id);
  }
  for (let i = 0; i < lineItems.length; i++) {
    for (const id of lineItems[i].anchors) {
      if (redactedAnchorIds.has(id)) {
        redactedFlags[i] = true;
        break;
      }
    }
  }
  for (const id of redactedAnchorIds) {
    const entry = linkEntries[id];
    if (entry) entry.text = "[REDACTED]";
  }

  const lines = [];
  for (let i = 0; i < lineItems.length; i++) {
    if (lineItems[i].isVirtual) continue;
    lines.push(redactedFlags[i] ? "[REDACTED]" : clean(lineItems[i].plain));
  }
  const text = lines.join("\n");
  if (!text && !attachments.length && !links.length) return invalid();
  return { text, links, attachments, skipped_links };
}

export function directAttachment(item) {
  return { text: null, links: [], attachments: [attachment(item.url, item.title)] };
}
