import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildPythonSubprocessEnv, resolvePythonBin } from "./runtime-config.mjs";
import { assertNoChildProcessDebug } from "./keychain.mjs";

const LOGIN_OR_ERROR_HTML_PATTERNS = [
  /idp\.hosei\.ac\.jp/i,
  /このページからはログインできません/,
  /法政ポータル（Hoppii）のログイン画面/,
  /<input[^>]+type=["']?password["']?/i,
  /<title>[^<]*(ログイン|サインイン|Sign in|Log in|OpenAM|Shibboleth)[^<]*<\/title>/i,
  /<title>[^<]*(403 Forbidden|404 Not Found|500 Internal Server Error|Access Denied)[^<]*<\/title>/i,
  /セッション(が切れ|タイムアウト|は無効)/,
  /session\s+(expired|timed out|invalid)/i,
  /login\/index\.php/i,
];

function startsWithBytes(buf, bytes) {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (buf[i] !== bytes[i]) return false;
  }
  return true;
}

/**
 * Detect actual MIME type from magic bytes (and container extension for ZIP/OLE/JSON).
 */
export function detectMagicMime(buffer, filename = "") {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return "application/octet-stream";
  }

  const ext = path.extname(String(filename || "")).toLowerCase();

  // %PDF-
  if (startsWithBytes(buffer, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return "application/pdf";
  }

  // ZIP / OOXML (PK\x03\x04 or PK\x05\x06)
  if (
    startsWithBytes(buffer, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWithBytes(buffer, [0x50, 0x4b, 0x05, 0x06])
  ) {
    if (ext === ".docx") {
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    }
    if (ext === ".pptx") {
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    }
    if (ext === ".xlsx") {
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }
    return "application/zip";
  }

  // OLE2 Compound Document (.doc/.ppt/.xls)
  if (startsWithBytes(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    if (ext === ".ppt") return "application/vnd.ms-powerpoint";
    if (ext === ".xls") return "application/vnd.ms-excel";
    return "application/msword";
  }

  // PNG
  if (startsWithBytes(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }

  // JPEG
  if (startsWithBytes(buffer, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }

  // GIF
  if (
    startsWithBytes(buffer, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWithBytes(buffer, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return "image/gif";
  }

  // GZIP
  if (startsWithBytes(buffer, [0x1f, 0x8b])) {
    return "application/gzip";
  }

  // MP4 / M4A / ISO BMFF (ftyp at offset 4)
  if (
    buffer.length >= 12 &&
    buffer[4] === 0x66 &&
    buffer[5] === 0x74 &&
    buffer[6] === 0x79 &&
    buffer[7] === 0x70
  ) {
    if (ext === ".m4a") return "audio/mp4";
    return "video/mp4";
  }

  // WAV (RIFF....WAVE)
  if (
    buffer.length >= 12 &&
    startsWithBytes(buffer, [0x52, 0x49, 0x46, 0x46]) &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x41 &&
    buffer[10] === 0x56 &&
    buffer[11] === 0x45
  ) {
    return "audio/wav";
  }

  // WebM / Matroska (EBML header)
  if (startsWithBytes(buffer, [0x1a, 0x45, 0xdf, 0xa3])) {
    return "video/webm";
  }

  // MP3 (ID3 tag or MPEG frame sync)
  if (
    startsWithBytes(buffer, [0x49, 0x44, 0x33]) ||
    (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
  ) {
    return "audio/mpeg";
  }

  // Inspect leading text for HTML / JSON / plain text
  const headText = buffer.subarray(0, Math.min(buffer.length, 4096)).toString("utf8");
  const trimmed = headText.replace(/^\uFEFF/, "").trimStart();

  if (
    /^<!doctype\s+html\b/i.test(trimmed) ||
    /^<html\b/i.test(trimmed) ||
    /<(head|body|title)\b[^>]*>/i.test(trimmed.slice(0, 1024))
  ) {
    return "text/html";
  }

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(buffer.toString("utf8"));
      return ext === ".ipynb" ? "application/x-ipynb+json" : "application/json";
    } catch {
      // Fall through to text check
    }
  }

  // Check if buffer is predominantly printable UTF-8 text (no NUL bytes)
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  let hasNull = false;
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0x00) {
      hasNull = true;
      break;
    }
  }
  if (!hasNull) {
    if (ext === ".md") return "text/markdown";
    if (ext === ".csv") return "text/csv";
    if (ext === ".py") return "text/x-python";
    if (ext === ".html" || ext === ".htm") return "text/html";
    return "text/plain";
  }

  return "application/octet-stream";
}

const EXPECTED_BINARY_MIME_BY_EXT = Object.freeze({
  ".pdf": ["application/pdf"],
  ".zip": ["application/zip"],
  ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ".pptx": ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ".xlsx": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ".doc": ["application/msword"],
  ".ppt": ["application/vnd.ms-powerpoint"],
  ".xls": ["application/vnd.ms-excel"],
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".gif": ["image/gif"],
  ".mp4": ["video/mp4"],
  ".m4a": ["audio/mp4"],
  ".mp3": ["audio/mpeg"],
  ".wav": ["audio/wav"],
  ".webm": ["video/webm"],
  ".gz": ["application/gzip"],
});

const OOXML_REQUIRED_ENTRIES = Object.freeze({
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [
    "[Content_Types].xml",
    "word/document.xml",
  ],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": [
    "[Content_Types].xml",
    "ppt/presentation.xml",
  ],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [
    "[Content_Types].xml",
    "xl/workbook.xml",
  ],
});

const ZIP_CONTAINER_MIMES = new Set([
  "application/zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

export function inspectZipBuffer(buffer, { expectedMime = "", pythonBin, env, runtimeConfig } = {}) {
  const invalid = (reason, { infraError = false, code = "CORRUPT_ZIP" } = {}) => ({
    valid: false,
    reason,
    infraError,
    code,
  });
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    return invalid("Truncated or invalid ZIP envelope");
  }
  const hasZipMagic =
    startsWithBytes(buffer, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWithBytes(buffer, [0x50, 0x4b, 0x05, 0x06]);
  if (!hasZipMagic) return invalid("Missing ZIP magic header");
  // End of Central Directory (PK\x05\x06) must exist near the tail (max comment 65535 + 22 bytes)
  const tailStart = Math.max(0, buffer.length - 65557);
  if (buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) < tailStart) {
    return invalid("Missing ZIP end-of-central-directory record");
  }
  const requiredEntries = OOXML_REQUIRED_ENTRIES[expectedMime] || [];
  assertNoChildProcessDebug(env);
  const resolvedPythonBin = resolvePythonBin({ pythonBin, env, runtimeConfig });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "uf-zipchk-"));
  try {
    const file = path.join(temp, "archive.zip");
    fs.writeFileSync(file, buffer, { mode: 0o600 });
    const pyScript = [
      "import json, sys, zipfile, zlib",
      "required = json.loads(sys.argv[2])",
      "try:",
      "    with zipfile.ZipFile(sys.argv[1], 'r') as zf:",
      "        bad = zf.testzip()",
      "        if bad is not None:",
      "            sys.stderr.write('UF_ZIP_INVALID: corrupt_member')",
      "            sys.exit(2)",
      "        if required:",
      "            names = set(zf.namelist())",
      "            missing = [entry for entry in required if entry not in names]",
      "            if missing:",
      "                sys.stderr.write('UF_ZIP_INVALID: missing_ooxml_entries')",
      "                sys.exit(2)",
      "except (zipfile.BadZipFile, zlib.error, RuntimeError):",
      "    sys.stderr.write('UF_ZIP_INVALID: bad_zip')",
      "    sys.exit(2)",
      "except OSError:",
      "    sys.stderr.write('UF_ZIP_OSERROR: io_error')",
      "    sys.exit(3)",
      "sys.stdout.write('UF_ZIP_OK')",
    ].join("\n");
    const result = spawnSync(resolvedPythonBin, ["-c", pyScript, file, JSON.stringify(requiredEntries)], {
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      env: buildPythonSubprocessEnv(env),
    });
    if (result.error) {
      const code = ["ENOENT", "EACCES", "EPERM"].includes(result.error.code)
        ? "PYTHON_UNAVAILABLE"
        : "VERIFICATION_FAILED";
      return invalid("Python interpreter is unavailable for ZIP integrity verification.", {
        infraError: true,
        code,
      });
    }
    if (result.signal) {
      return invalid("ZIP integrity verification was interrupted or timed out.", {
        infraError: true,
        code: "VERIFICATION_FAILED",
      });
    }
    if (result.status !== 0) {
      const stderrText = String(result.stderr || "");
      if (result.status === 2 && stderrText.startsWith("UF_ZIP_INVALID:")) {
        return invalid("ZIP/OOXML archive failed structural integrity verification.");
      }
      if (result.status === 3 && stderrText.startsWith("UF_ZIP_OSERROR:")) {
        return invalid("ZIP integrity verification encountered a filesystem error.", {
          infraError: true,
          code: "VERIFICATION_FAILED",
        });
      }
      return invalid("ZIP integrity verification failed due to an interpreter or runtime error.", {
        infraError: true,
        code: "VERIFICATION_FAILED",
      });
    }
    if (String(result.stdout || "").trim() !== "UF_ZIP_OK") {
      return invalid("ZIP integrity verification did not confirm completion.", {
        infraError: true,
        code: "VERIFICATION_FAILED",
      });
    }
    return { valid: true, reason: null, infraError: false, code: null };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export function inspectPdfBuffer(buffer, { env } = {}) {
  const invalid = (reason) => ({ valid: false, reason, pages: null });
  if (!Buffer.isBuffer(buffer) || !buffer.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
      !/%%EOF\s*$/.test(buffer.subarray(-4096).toString("latin1"))) return invalid("Invalid PDF envelope");
  assertNoChildProcessDebug(env);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "uf-pdf-"));
  try {
    const file = path.join(temp, "document.pdf");
    fs.writeFileSync(file, buffer, { mode: 0o600 });
    const result = spawnSync("qpdf", ["--suppress-recovery", "--show-pages", file], {
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      env: buildPythonSubprocessEnv(env),
    });
    if (result.error?.code === "ENOENT") throw new Error("PDF verification requires qpdf");
    // --show-pages enumerates leaves reachable from the live page tree, including compressed objects.
    const pages = result.stdout?.match(/^page \d+: \d+ \d+ R$/gm)?.length || 0;
    if (result.status !== 0 || pages === 0) return invalid("Unreadable or unsupported PDF page tree");
    return { valid: true, reason: null, pages };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

const BROWSER_ERROR_HTML_PATTERNS = [
  /chrome-error:\/\/chromewebdata/i,
  /<body\b[^>]*\bclass=["'][^"']*\bneterror\b/i,
  /<div\b[^>]*\bid=["']main-frame-error["']/i,
  /<div\b[^>]*\bclass=["'][^"']*\berror-code\b[^>]*>\s*ERR_[A-Z0-9_]+/i,
  /chrome:\/\/theme\/IDR_ERROR_NETWORK/i,
];

const CHROMIUM_ERROR_TEMPLATE_HEAD = /Copyright\s+201[47]\s+The\s+Chromium\s+Authors/i;
const CHROMIUM_ERROR_TEMPLATE_MARKERS = /(?:--error-code-color|\.neterror\b|#main-frame-error\b|\bERR_[A-Z0-9_]+\b)/;

export function isBrowserErrorHtml(buffer) {
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ""), "utf8");
  const text = raw.subarray(0, Math.min(raw.length, 262144)).toString("utf8");
  for (const pat of BROWSER_ERROR_HTML_PATTERNS) {
    if (pat.test(text)) {
      return true;
    }
  }
  if (CHROMIUM_ERROR_TEMPLATE_HEAD.test(text) && CHROMIUM_ERROR_TEMPLATE_MARKERS.test(text)) {
    return true;
  }
  return false;
}

export function isLoginOrErrorHtml(buffer) {
  const text = buffer.subarray(0, Math.min(buffer.length, 16384)).toString("utf8");
  for (const pat of LOGIN_OR_ERROR_HTML_PATTERNS) {
    if (pat.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Verify a downloaded buffer by size, SHA-256, magic-byte MIME, HTML error/login detection,
 * and PDF structural integrity.
 */
export function verifyDownloadedBuffer(
  buffer,
  { filename = "", mimeHint = "", allowHtml = false, pythonBin, env, runtimeConfig } = {}
) {
  if (!Buffer.isBuffer(buffer)) {
    return {
      ok: false,
      code: "INVALID_BUFFER",
      message: "Downloaded payload is not a Buffer.",
      size: 0,
      sha256: "",
      mime: "",
    };
  }

  const size = buffer.length;
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");

  if (size === 0) {
    return {
      ok: false,
      code: "EMPTY_FILE",
      message: `Downloaded file "${filename}" is 0 bytes.`,
      size: 0,
      sha256,
      mime: "",
    };
  }

  const detectedMime = detectMagicMime(buffer, filename);
  const ext = path.extname(String(filename || "")).toLowerCase();
  const normalizedHint = String(mimeHint || "").split(";")[0].trim().toLowerCase();

  // Detect browser error page or LMS login/error HTML contamination
  if (detectedMime === "text/html") {
    if (isBrowserErrorHtml(buffer)) {
      return {
        ok: false,
        code: "BROWSER_ERROR_PAGE",
        message: `Downloaded "${filename}" appears to be a Chromium/browser error page (e.g. ERR_BLOCKED_BY_CLIENT) instead of the target content.`,
        size,
        sha256,
        mime: detectedMime,
      };
    }
    const loginLike = isLoginOrErrorHtml(buffer);
    if (loginLike) {
      return {
        ok: false,
        code: "SESSION_EXPIRED_HTML",
        message: `Downloaded "${filename}" appears to be an LMS login or error HTML page instead of the target file.`,
        size,
        sha256,
        mime: detectedMime,
      };
    }
    if (!allowHtml) {
      return {
        ok: false,
        code: "HTML_ERROR_PAGE",
        message: `Unexpected HTML content received for "${filename}" (expected ${normalizedHint || ext || "non-HTML file"}).`,
        size,
        sha256,
        mime: detectedMime,
      };
    }
  }

  // Enforce strict MIME match for known binary extensions
  if (Object.hasOwn(EXPECTED_BINARY_MIME_BY_EXT, ext)) {
    const allowedMimes = EXPECTED_BINARY_MIME_BY_EXT[ext];
    if (!allowedMimes.includes(detectedMime)) {
      return {
        ok: false,
        code: "MIME_MISMATCH",
        message: `Expected ${allowedMimes.join("/")} for "${filename}" but detected ${detectedMime}.`,
        size,
        sha256,
        mime: detectedMime,
      };
    }
  }

  // Enforce PDF magic bytes & structure when PDF is expected or detected
  const expectsPdf = normalizedHint === "application/pdf" || ext === ".pdf";
  if (expectsPdf && detectedMime !== "application/pdf") {
    return {
      ok: false,
      code: "MIME_MISMATCH",
      message: `Expected PDF for "${filename}" but detected ${detectedMime}.`,
      size,
      sha256,
      mime: detectedMime,
    };
  }

  let pdfInfo = null;
  if (detectedMime === "application/pdf") {
    pdfInfo = inspectPdfBuffer(buffer, { env });
    if (!pdfInfo.valid) {
      return {
        ok: false,
        code: "CORRUPT_PDF",
        message: `PDF "${filename}" failed integrity check: ${pdfInfo.reason}`,
        size,
        sha256,
        mime: detectedMime,
      };
    }
  }

  // Enforce ZIP / OOXML magic bytes and structural integrity
  const expectsZipContainer = ZIP_CONTAINER_MIMES.has(normalizedHint) || ext === ".zip" || ext === ".docx" || ext === ".pptx" || ext === ".xlsx";
  if (expectsZipContainer && !ZIP_CONTAINER_MIMES.has(detectedMime)) {
    return {
      ok: false,
      code: "MIME_MISMATCH",
      message: `Expected ${normalizedHint || ext} for "${filename}" but detected ${detectedMime}.`,
      size,
      sha256,
      mime: detectedMime,
    };
  }

  if (ZIP_CONTAINER_MIMES.has(detectedMime)) {
    const expectedOoxmlMime = Object.hasOwn(OOXML_REQUIRED_ENTRIES, detectedMime)
      ? detectedMime
      : Object.hasOwn(OOXML_REQUIRED_ENTRIES, normalizedHint)
        ? normalizedHint
        : "";
    const zipInfo = inspectZipBuffer(buffer, { expectedMime: expectedOoxmlMime, pythonBin, env, runtimeConfig });
    if (!zipInfo.valid) {
      return {
        ok: false,
        code: zipInfo.infraError ? zipInfo.code || "VERIFICATION_FAILED" : "CORRUPT_ZIP",
        message: zipInfo.infraError
          ? zipInfo.reason
          : `ZIP/OOXML "${filename}" failed integrity check: ${zipInfo.reason}`,
        size,
        sha256,
        mime: detectedMime,
      };
    }
  }

  return {
    ok: true,
    code: null,
    message: null,
    size,
    sha256,
    mime: detectedMime,
    ...(pdfInfo ? { pdf_pages: pdfInfo.pages } : {}),
  };
}
