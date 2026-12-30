import { createRequire } from "node:module";
import {
  SENSITIVE_PARAM_NAME,
  SENSITIVE_PARAM_PATTERN,
  decodedForInspection,
  hasCredentialUri,
  hasCredentialUriAtAnyDecodeLevel,
  hasEncodedCredentialUri,
  redactCredentialUris,
  stripInvisible,
} from "./redact-uri.mjs";

export {
  SENSITIVE_PARAM_NAME,
  SENSITIVE_PARAM_PATTERN,
  decodedForInspection,
  hasCollapsedCredentialPath,
  hasCredentialUri,
  hasCredentialUriAtAnyDecodeLevel,
  hasEncodedCredentialUri,
  redactCredentialUris,
  redactCredentialUrisDeep,
  sanitizeDisplayPath,
  stripInvisible,
} from "./redact-uri.mjs";

let cachedCheerioLoad = null;

function getCheerioLoad() {
  if (!cachedCheerioLoad) {
    const require = createRequire(import.meta.url);
    cachedCheerioLoad = require("cheerio").load;
  }
  return cachedCheerioLoad;
}

const SENSITIVE_ASSIGNMENT = new RegExp(SENSITIVE_PARAM_NAME.source + /["']?[:=]/.source, "i");
const SAFE_BEARER_NEXT_WORD =
  /^(?:bonds?|shares?|stocks?|instruments?|certificates?|cheques?|checks?|securit(?:y|ies)|papers?|bills?|notes?|forms?|debentures?|drafts?|warrants?|of|in|and|or|to|for|with|from|on|by|at)[,.;!?)\]}」』】、。]*$/i;

export function hasBearerCredential(text) {
  const visible = stripInvisible(text);
  // Inspect every literal or whitespace-split "bearer" occurrence independently.
  for (const match of visible.matchAll(/b\s*e\s*a\s*r\s*e\s*r/gi)) {
    const matched = match[0];
    if (matched.length > 6) return true;
    const after = visible.slice(match.index + matched.length);
    if (/^(?:$|[,.;!?)\]}」』】、。]|\s*$)/.test(after)) continue;
    if (/^s(?:$|[\s,.;!?)\]}」』】、。])/i.test(after)) continue;
    const nextMatch = after.match(/^\s+([^\s]+)/);
    if (nextMatch && SAFE_BEARER_NEXT_WORD.test(nextMatch[1])) continue;
    return true;
  }
  return false;
}

export function containsCredentials(text) {
  const visible = stripInvisible(text);
  const compact = visible.replace(/\s+/g, "");
  return SENSITIVE_ASSIGNMENT.test(compact) ||
    hasBearerCredential(visible) ||
    (visible.includes("@") && /[^@:\s]+:[^@\s]+@[^@\s]+/.test(visible));
}

/** Inspect normalized text without changing the title sent to the catalog. */
export function unsafeCatalogQuery(query) {
  const text = decodedForInspection(String(query ?? ""));
  if (text === null || containsCredentials(text)) return true;
  const visible = stripInvisible(text);
  const compact = visible.replace(/\s+/g, "");
  return /\/\/|www\.|(?:https?|ftp|file|data|javascript|mailto):/i.test(compact) ||
    /(?:[a-z0-9-]+\.)+(?!js(?:\s|$))[a-z]{2,}(?:[\s/?#:]|$)/i.test(
      visible.replace(/\s*\.\s*/g, ".")
    );
}

const REDACT_PARAM_RE = new RegExp(
  "(" + SENSITIVE_PARAM_NAME.source + /(?:\s*(?:=|%3d)\s*["']?|["']?\s*:\s*["'])/.source + ")" + /[^&#\s"'<>]+/.source, "gi"
);
const COLON_SECRET_RE = /(\b(?:password|passwd|pwd|access[_-]?token|api[_-]?key|client[_-]?secret|sesskey|token)\s*[:：]\s*)[^\s"'<>]+/gi;
const COOKIE_HEADER_RE = /(\b(?:set-)?cookie[ \t]*:[ \t]*(?:\r?\n[ \t]+)?)(?:[^\r\n]|(?:\r?\n[ \t]+))+/gi;
const HEADER_RE = /(\bauthorization\s*:\s*(?:bearer\s+|basic\s+)?)(?:(["'])(?:\\.|(?!\2)[^\r\n])*(?:\2|(?=\r?\n|$))|[^\s"'<>]+)/gi;
const JSON_SECRET_RE = new RegExp(
  `(["']${SENSITIVE_PARAM_NAME.source}["']\\s*:\\s*(["']))(?:\\\\.|(?!\\2)[^\\r\\n])+(?=\\2)`,
  "gi"
);
const ESCAPED_JSON_SECRET_RE = new RegExp(
  `(\\\\["']${SENSITIVE_PARAM_NAME.source}\\\\["']\\s*:\\s*(\\\\["']))(?:\\\\\\\\\\\\["']|\\\\\\\\|(?!\\2)[^\\r\\n])+(?=\\2)`,
  "gi"
);
const QUOTED_SECRET_RE = new RegExp(
  `(\\b${SENSITIVE_PARAM_NAME.source}[ \\t]*(?:=|%3d|:|：)[ \\t]*(["']))(?:\\\\.|(?!\\2)[^\\r\\n])+(?=\\2)`,
  "gi"
);
const QUOTED_ENCODED_SECRET_RE = new RegExp(
  `(\\b${SENSITIVE_PARAM_NAME.source}[ \\t]*(?:=|%3d|:|%3a|：)[ \\t]*(%22|%27))(?:(?!\\2)[^\\r\\n])+(?=\\2)`,
  "gi"
);
const IDP_RE = /(https?:\/\/(?:[\w-]+\.)*idp\.hosei\.ac\.jp\.?(?::\d+)?(?:\/[^?#\s"'<>]*)?)[?#][^\s"'<>]*/gi;
const ENCODED_COOKIE_PREFIX_RE = /(?:^|[^\w-])(?:set-)?cookie[ \t]*:/i;
const ENCODED_AUTH_PREFIX_RE = /(?:^|[^\w-])authorization[ \t]*:[ \t]*(?:(bearer|basic)[ \t]*)?$/i;
const ENCODED_COLON_PREFIX_RE = new RegExp(`(?:^|[^\\w-])${SENSITIVE_PARAM_NAME.source}[ \\t]*[:：][ \\t]*$`, "i");
const ENCODED_QUOTED_PREFIX_RE = new RegExp(`(?:^|[^\\w-])${SENSITIVE_PARAM_NAME.source}[ \\t]*(?:=|%3d|:|：)[ \\t]*(["'])`, "i");

function hasEncodedSecret(decoded) {
  const visible = decoded.replace(/\[REDACTED\]/g, "");
  return hasCredentialUri(visible) ||
    visible.replace(IDP_RE, "$1") !== visible ||
    visible.replace(COOKIE_HEADER_RE, "$1") !== visible ||
    visible.replace(HEADER_RE, "$1") !== visible ||
    visible.replace(JSON_SECRET_RE, "$1") !== visible ||
    visible.replace(ESCAPED_JSON_SECRET_RE, "$1") !== visible ||
    visible.replace(QUOTED_SECRET_RE, "$1") !== visible ||
    visible.replace(QUOTED_ENCODED_SECRET_RE, "$1") !== visible ||
    visible.replace(COLON_SECRET_RE, "$1") !== visible ||
    visible.replace(REDACT_PARAM_RE, "$1") !== visible;
}

function redactEncodedHeaderLine(line) {
  if (!/%[0-9a-f]{2}/i.test(line)) return line;
  const tokens = [...line.matchAll(/[^\s"<>]+/g)].map((m) => ({
    raw: m[0],
    start: m.index,
    end: m.index + m[0].length,
  }));
  let out = "";
  let cursor = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.start < cursor || !/%[0-9a-f]{2}/i.test(token.raw)) continue;
    const decoded = decodedForInspection(token.raw);
    if (decoded === null || hasCredentialUriAtAnyDecodeLevel(token.raw)) {
      out += line.slice(cursor, token.start) + "[REDACTED]";
      cursor = token.end;
      continue;
    }
    if (ENCODED_COOKIE_PREFIX_RE.test(decoded)) {
      out += line.slice(cursor, token.start) + "[REDACTED]";
      cursor = line.length;
      break;
    }
    const authMatch = decoded.match(ENCODED_AUTH_PREFIX_RE);
    if (authMatch) {
      let end = token.end;
      if (!authMatch[1] && i + 1 < tokens.length) {
        end = tokens[i + 1].end;
        if (/^(?:bearer|basic)$/i.test(tokens[i + 1].raw) && i + 2 < tokens.length) {
          end = tokens[i + 2].end;
          i++;
        }
        i++;
      } else if (authMatch[1] && i + 1 < tokens.length) {
        end = tokens[i + 1].end;
        i++;
      }
      out += line.slice(cursor, token.start) + "[REDACTED]";
      cursor = end;
      continue;
    }
    if (ENCODED_COLON_PREFIX_RE.test(decoded) && i + 1 < tokens.length) {
      const rest = line.slice(token.end);
      const quoteStart = rest.match(/^[ \t]*(["'])/);
      if (quoteStart) {
        const quote = quoteStart[1];
        const closeIdx = rest.indexOf(quote, quoteStart[0].length);
        const end = closeIdx >= 0 ? token.end + closeIdx + 1 : line.length;
        out += line.slice(cursor, token.start) + "[REDACTED]";
        cursor = end;
        continue;
      }
      out += line.slice(cursor, token.start) + "[REDACTED]";
      cursor = tokens[i + 1].end;
      i++;
      continue;
    }
    const quotedMatch = decoded.match(ENCODED_QUOTED_PREFIX_RE);
    if (quotedMatch) {
      const quote = quotedMatch[1];
      const encodedQuote = encodeURIComponent(quote).toLowerCase();
      const afterOpen = decoded.slice(quotedMatch.index + quotedMatch[0].length);
      if (!afterOpen.includes(quote)) {
        const rest = line.slice(token.end);
        const closeRawIdx = rest.indexOf(quote);
        const closeEncIdx = rest.toLowerCase().indexOf(encodedQuote);
        let end = line.length;
        if (closeRawIdx >= 0 && (closeEncIdx < 0 || closeRawIdx < closeEncIdx)) {
          end = token.end + closeRawIdx + 1;
        } else if (closeEncIdx >= 0) {
          end = token.end + closeEncIdx + encodedQuote.length;
        }
        out += line.slice(cursor, token.start) + "[REDACTED]";
        cursor = end;
        continue;
      }
    }
  }
  return out + line.slice(cursor);
}

// Applied only at persistence and public output boundaries. Live URLs stay internal.
export function redactText(text) {
  const preMasked = redactCredentialUris(
    text
      .replace(ESCAPED_JSON_SECRET_RE, "$1[REDACTED]")
      .replace(JSON_SECRET_RE, "$1[REDACTED]")
      .replace(COOKIE_HEADER_RE, "$1[REDACTED]")
  )
    .replace(IDP_RE, "$1")
    .replace(HEADER_RE, "$1[REDACTED]")
    .replace(QUOTED_SECRET_RE, "$1[REDACTED]")
    .replace(QUOTED_ENCODED_SECRET_RE, "$1[REDACTED]")
    .replace(COLON_SECRET_RE, "$1[REDACTED]");
  const lineMasked = preMasked.includes("%")
    ? preMasked.split(/(\r?\n)/).map((seg, idx) => idx % 2 === 0 ? redactEncodedHeaderLine(seg) : seg).join("")
    : preMasked;
  const masked = lineMasked.replace(REDACT_PARAM_RE, "$1[REDACTED]");
  // When escapes hide a key, header, JSON secret, userinfo or nested IdP URL, redact the whole token.
  if (!masked.includes("%")) return masked;
  return masked.replace(/[^\s"<>]+/g, part => {
    if (!/%[0-9a-f]{2}/i.test(part)) return part;
    if (hasCredentialUriAtAnyDecodeLevel(part) || hasEncodedCredentialUri(part)) return "[REDACTED]";
    const decoded = decodedForInspection(part);
    if (decoded === null || hasEncodedSecret(decoded)) return "[REDACTED]";
    return part;
  });
}

export function publicResult(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(publicResult);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [
      key, SENSITIVE_PARAM_PATTERN.test(key) ? "[REDACTED]" : publicResult(field),
    ]));
  }
  return value;
}

export function staticMaterialHtml(html) {
  const $ = getCheerioLoad()(html);
  $("script, input, textarea, meta[http-equiv=refresh], iframe[srcdoc]").remove();
  $("*").each((_, el) => {
    for (const attr of Object.keys(el.attribs || {})) {
      if (/^on|sesskey|acs_|token/i.test(attr)) $(el).removeAttr(attr);
    }
  });
  return redactText($.html());
}
