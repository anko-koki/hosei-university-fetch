// Zero-dependency credential URI redaction, percent-encoding inspection, and
// display-path sanitization. Intentionally avoids npm imports (such as cheerio)
// so scripts/install.sh can load it before `npm install` has completed.

export const SENSITIVE_PARAM_NAME =
  /(?:acs_|sesskey|(?:(?:access|refresh|id|auth|csrf(?:middleware)?|x-amz-security)[_-]?)?token|phpsessid|jsessionid|moodlesession|sid|opkey|tikey|samlrequest|samlresponse|relaystate|password|passwd|pwd|secret|authorization|api[_-]?key|access[_-]?key|session[_-]?id|(?:set-)?cookie|loginmode|ticket|auth|sig|signature|x-(?:amz|goog)-(?:credential|signature)|awsaccesskeyid|googleaccessid|client[_-]?secret)/i;
export const SENSITIVE_PARAM_PATTERN = new RegExp("^" + SENSITIVE_PARAM_NAME.source + "$", "i");

export function stripInvisible(text) {
  return text.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "");
}

function decodePercentOnce(text) {
  return text
    .replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      }
    })
    .normalize("NFKC");
}

export function decodedForInspection(value) {
  let text = stripInvisible(value.normalize("NFKC"));
  // Bound work on untrusted HTML links, failing closed on any remaining escapes.
  for (let depth = 0; /%[0-9a-f]{2}/i.test(text); depth++) {
    if (depth >= 32) return null;
    text = stripInvisible(decodePercentOnce(text));
  }
  return text;
}

export function decodedInspectionLevels(value, { maxDecodeSteps = 3 } = {}) {
  if (typeof value !== "string") return [];
  const levels = [];
  let text = stripInvisible(value.normalize("NFKC"));
  levels.push(text);
  for (let step = 0; step < maxDecodeSteps; step++) {
    if (!/%[0-9a-f]{2}/i.test(text)) break;
    text = stripInvisible(decodePercentOnce(text));
    levels.push(text);
  }
  return levels;
}

function isSchemeChar(ch) {
  return (
    (ch >= 65 && ch <= 90) || // A-Z
    (ch >= 97 && ch <= 122) || // a-z
    (ch >= 48 && ch <= 57) || // 0-9
    ch === 43 || // +
    ch === 46 || // .
    ch === 45 // -
  );
}

function isSchemeStartChar(ch) {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

function isUriDelimiter(ch) {
  return (
    ch <= 32 || // whitespace & control chars
    ch === 34 || // "
    ch === 60 || // <
    ch === 62 || // >
    ch === 96 || // `
    ch === 160 || // NBSP
    ch === 0x3000 // fullwidth space
  );
}

function isAuthorityEndChar(ch) {
  return isUriDelimiter(ch) || ch === 47 || ch === 63 || ch === 35; // /, ?, #
}

function isValidHostStartChar(ch) {
  return !isAuthorityEndChar(ch) && ch !== 64; // not delimiter, /, ?, #, or @
}

function hasSchemeBefore(text, colonIdx, chunkStart) {
  let start = colonIdx;
  while (start > chunkStart && isSchemeChar(text.charCodeAt(start - 1))) {
    start--;
  }
  return start < colonIdx && isSchemeStartChar(text.charCodeAt(start));
}

/**
 * Strict O(n) delimiter-based scanner for credential-bearing URIs:
 * - normal "scheme://userinfo@host"
 * - path.resolve-normalized single-slash "scheme:/userinfo@host"
 * - scheme-relative "//userinfo@host"
 * Preserves RFC 3986 userinfo punctuation (including apostrophes).
 */
function findCredentialUriRanges(text, { stopAtFirst = false, allowEmbeddedSchemeRelative = false } = {}) {
  if (typeof text !== "string" || !text.includes("@")) return [];
  const len = text.length;
  const ranges = [];
  let i = 0;

  while (i < len) {
    while (i < len && isUriDelimiter(text.charCodeAt(i))) i++;
    if (i >= len) break;
    const chunkStart = i;
    let chunkEnd = i;
    let hasAt = false;
    while (chunkEnd < len && !isUriDelimiter(text.charCodeAt(chunkEnd))) {
      if (text.charCodeAt(chunkEnd) === 64) hasAt = true;
      chunkEnd++;
    }
    if (!hasAt) {
      i = chunkEnd;
      continue;
    }

    let pos = chunkStart;
    while (pos < chunkEnd) {
      const ch = text.charCodeAt(pos);
      let prefixEnd = -1;
      let isSchemeRelative = false;

      if (ch === 47 && pos + 1 < chunkEnd && text.charCodeAt(pos + 1) === 47) {
        if (pos > chunkStart && text.charCodeAt(pos - 1) === 58 && hasSchemeBefore(text, pos - 1, chunkStart)) {
          prefixEnd = pos + 2;
        } else {
          prefixEnd = pos + 2;
          isSchemeRelative = true;
        }
      } else if (ch === 58 && pos + 1 < chunkEnd && text.charCodeAt(pos + 1) === 47) {
        if (hasSchemeBefore(text, pos, chunkStart)) {
          prefixEnd =
            pos + 2 < chunkEnd && text.charCodeAt(pos + 2) === 47 ? pos + 3 : pos + 2;
        }
      }

      if (prefixEnd === -1) {
        pos++;
        continue;
      }

      let q = prefixEnd;
      let lastAt = -1;
      while (q < chunkEnd && !isAuthorityEndChar(text.charCodeAt(q))) {
        if (text.charCodeAt(q) === 64) lastAt = q;
        q++;
      }

      if (
        lastAt > prefixEnd &&
        lastAt + 1 < q &&
        isValidHostStartChar(text.charCodeAt(lastAt + 1))
      ) {
        const prevCh = pos > chunkStart ? text.charCodeAt(pos - 1) : -1;
        const prevIsAlnum =
          (prevCh >= 48 && prevCh <= 57) ||
          (prevCh >= 65 && prevCh <= 90) ||
          (prevCh >= 97 && prevCh <= 122);
        if (!isSchemeRelative || allowEmbeddedSchemeRelative || !prevIsAlnum) {
          ranges.push([prefixEnd, lastAt + 1]);
          if (stopAtFirst) return ranges;
        }
      }

      pos = q > prefixEnd ? q : pos + 1;
    }

    i = chunkEnd;
  }

  return ranges;
}

export function hasCredentialUri(text) {
  return findCredentialUriRanges(text, { stopAtFirst: true }).length > 0;
}

const COLLAPSED_CREDENTIAL_SEGMENT_RE =
  /(?:^|[\\/])[^\\/\s:@]+:[^\\/\s@]+@[^\\/\s@?#]+/;

/**
 * Detect a credential-bearing authority whose leading `//` was collapsed to `/`
 * by path.resolve() (for example `//demo:pass@host/path` -> `/demo:pass@host/path`).
 */
export function hasCollapsedCredentialPath(text) {
  return typeof text === "string" && text.includes("@") && COLLAPSED_CREDENTIAL_SEGMENT_RE.test(text);
}

export function hasCredentialUriAtAnyDecodeLevel(value, { maxDecodeSteps = 3 } = {}) {
  const levels = decodedInspectionLevels(value, { maxDecodeSteps });
  for (let i = 0; i < levels.length; i++) {
    if (
      findCredentialUriRanges(levels[i], {
        stopAtFirst: true,
        allowEmbeddedSchemeRelative: i > 0,
      }).length > 0
    ) {
      return true;
    }
  }
  return false;
}

export function hasEncodedCredentialUri(value, { maxDecodeSteps = 3 } = {}) {
  if (typeof value !== "string" || !/%[0-9a-f]{2}/i.test(value)) return false;
  const levels = decodedInspectionLevels(value, { maxDecodeSteps });
  for (let i = 1; i < levels.length; i++) {
    if (
      findCredentialUriRanges(levels[i], {
        stopAtFirst: true,
        allowEmbeddedSchemeRelative: true,
      }).length > 0
    ) {
      return true;
    }
  }
  return false;
}

const INSPECTION_TOKEN_RE = /[^\s"<>]+/g;

function redactCredentialTokens(text) {
  const hasPercent = /%[0-9a-f]{2}/i.test(text);
  if (!text.includes("@") && !hasPercent) return text;
  if (!hasPercent && !hasCollapsedCredentialPath(text)) return text;
  return text.replace(INSPECTION_TOKEN_RE, (token) => {
    if (hasPercent && token.includes("%") && hasEncodedCredentialUri(token)) return "[REDACTED]";
    if (token.includes("@") && !hasCredentialUri(token) && hasCollapsedCredentialPath(token)) {
      return "[REDACTED]";
    }
    return token;
  });
}

export function redactCredentialUris(text) {
  if (typeof text !== "string") return text;
  const maybeEncoded = /%[0-9a-f]{2}/i.test(text);
  if (!text.includes("@") && !maybeEncoded) return text;
  let output = text;
  if (output.includes("@")) {
    const ranges = findCredentialUriRanges(output);
    if (ranges.length > 0) {
      let out = "";
      let cursor = 0;
      for (const [start, end] of ranges) {
        out += output.slice(cursor, start);
        cursor = end;
      }
      output = out + output.slice(cursor);
    }
  }
  if (output.includes("@") || maybeEncoded) {
    output = redactCredentialTokens(output);
  }
  return output;
}

export function redactCredentialUrisDeep(value) {
  if (typeof value === "string") return redactCredentialUris(value);
  if (Array.isArray(value)) return value.map(redactCredentialUrisDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, redactCredentialUrisDeep(field)])
    );
  }
  return value;
}

/**
 * Sanitize a path for display, inspecting both the raw user-supplied value
 * (before path.resolve collapses `//`) and the resolved value (including
 * percent-encoded credential forms).
 */
export function sanitizeDisplayPath(rawPath, resolvedPath = rawPath) {
  const raw = typeof rawPath === "string" ? rawPath : "";
  const resolved = typeof resolvedPath === "string" ? resolvedPath : raw;
  if (!raw && !resolved) return "";
  for (const candidate of [raw, resolved]) {
    if (candidate && hasEncodedCredentialUri(candidate)) return "[REDACTED]";
  }
  if (hasCredentialUri(raw)) return redactCredentialUris(raw);
  if (hasCredentialUri(resolved)) return redactCredentialUris(resolved);
  if (hasCollapsedCredentialPath(raw) || hasCollapsedCredentialPath(resolved)) return "[REDACTED]";
  return redactCredentialUris(resolved || raw);
}
