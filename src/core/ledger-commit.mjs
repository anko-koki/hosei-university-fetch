import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withFileLockSync } from "./file-lock.mjs";
import { isRepoConfigPath } from "./path-guard.mjs";
import { UniversityFetchError } from "./schema.mjs";

const NAME_MAX_BYTES = 255;
const SAFE_PATH_MAX_CAP = 4000;
const IS_DARWIN = process.platform === "darwin";
const VOLATILE_QUERY_PARAM_KEYS = new Set(["acs_", "sesskey", "token", "sid", "phpsessid"]);

class LedgerFailure extends Error {
  constructor(safeReason, message = safeReason) {
    super(message);
    this.name = "LedgerFailure";
    this.safeReason = safeReason;
  }
}

function fail(safeReason, message = safeReason) {
  throw new LedgerFailure(safeReason, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configProtected(message) {
  return new UniversityFetchError("INVALID_ARGUMENT", `CONFIG_PATH_PROTECTED: ${message}`);
}

function assertPathOutsideRepoConfig(pathValue, label) {
  if (typeof pathValue === "string" && pathValue.trim() && isRepoConfigPath(pathValue)) {
    throw new UniversityFetchError(
      "INVALID_ARGUMENT",
      `CONFIG_PATH_PROTECTED: Refusing to use ${label} inside repository config/.`
    );
  }
}

function* iterArtifactRecords(entries) {
  if (!isPlainObject(entries)) return;
  for (const entry of Object.values(entries)) {
    if (!isPlainObject(entry)) continue;
    const artifacts = entry.artifacts;
    if (!Array.isArray(artifacts)) continue;
    for (const art of artifacts) {
      if (!isPlainObject(art)) continue;
      yield art;
      const extracted = art.extracted_files;
      if (Array.isArray(extracted)) {
        for (const member of extracted) {
          if (isPlainObject(member)) yield member;
        }
      }
    }
  }
}

function assertRecordedEntriesOutsideRepoConfig(entries, label) {
  for (const record of iterArtifactRecords(entries)) {
    for (const key of ["path", "local_path"]) {
      assertPathOutsideRepoConfig(
        record[key],
        `${label} artifact metadata (${key})`
      );
    }
  }
}

function validateLedgerEntries(entries, label = "manifest") {
  if (!isPlainObject(entries)) {
    fail("Invalid manifest entry", `Invalid ${label}: entries must be an object`);
  }
  for (const [itemId, entry] of Object.entries(entries)) {
    if (!isPlainObject(entry)) {
      fail("Invalid manifest entry", `Invalid ${label} entry for ${JSON.stringify(itemId)}: expected object`);
    }
    const artifacts = entry.artifacts;
    if (artifacts === undefined || artifacts === null) continue;
    if (!Array.isArray(artifacts)) {
      fail("Invalid manifest entry", `Invalid ${label} entry for ${JSON.stringify(itemId)}: artifacts must be a list or null`);
    }
    for (const art of artifacts) {
      if (!isPlainObject(art)) {
        fail("Invalid manifest entry", `Invalid ${label} entry for ${JSON.stringify(itemId)}: artifact must be an object`);
      }
      const extracted = art.extracted_files;
      if (extracted === undefined || extracted === null) continue;
      if (!Array.isArray(extracted)) {
        fail("Invalid manifest entry", `Invalid ${label} entry for ${JSON.stringify(itemId)}: extracted_files must be a list or null`);
      }
      for (const member of extracted) {
        if (!isPlainObject(member)) {
          fail("Invalid manifest entry", `Invalid ${label} entry for ${JSON.stringify(itemId)}: extracted_files item must be an object`);
        }
      }
    }
  }
}

function isHexDigit(ch) {
  return /^[0-9a-fA-F]$/.test(ch);
}

function unquotePlus(text) {
  const bytes = [];
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (ch === "+") {
      bytes.push(0x20);
      i += 1;
      continue;
    }
    if (
      ch === "%" &&
      i + 2 < text.length &&
      isHexDigit(text[i + 1]) &&
      isHexDigit(text[i + 2])
    ) {
      bytes.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
      i += 3;
      continue;
    }
    const codePoint = text.codePointAt(i);
    const char = String.fromCodePoint(codePoint);
    for (const byte of Buffer.from(char, "utf8")) bytes.push(byte);
    i += char.length;
  }
  return Buffer.from(bytes).toString("utf8");
}

function quotePlus(text) {
  let out = "";
  for (const byte of Buffer.from(String(text), "utf8")) {
    const ch = String.fromCharCode(byte);
    if (
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      ch === "_" || ch === "." || ch === "-" || ch === "~"
    ) {
      out += ch;
    } else if (byte === 0x20) {
      out += "+";
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

function parseQueryPairs(query) {
  const pairs = [];
  if (typeof query !== "string" || query === "") return pairs;
  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? "" : part.slice(eq + 1);
    pairs.push([unquotePlus(rawKey), unquotePlus(rawValue)]);
  }
  return pairs;
}

function encodeQueryPairs(pairs) {
  return pairs.map(([key, value]) => `${quotePlus(key)}=${quotePlus(value)}`).join("&");
}

function splitUrlParts(rawUrl) {
  let rest = rawUrl;
  let fragment = "";
  const hashIndex = rest.indexOf("#");
  if (hashIndex !== -1) {
    fragment = rest.slice(hashIndex + 1);
    rest = rest.slice(0, hashIndex);
  }
  let query = "";
  const queryIndex = rest.indexOf("?");
  if (queryIndex !== -1) {
    query = rest.slice(queryIndex + 1);
    rest = rest.slice(0, queryIndex);
  }
  let scheme = "";
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(rest);
  if (schemeMatch) {
    scheme = schemeMatch[1];
    rest = rest.slice(schemeMatch[0].length);
  }
  let hasNetloc = false;
  let netloc = "";
  if (rest.startsWith("//")) {
    hasNetloc = true;
    rest = rest.slice(2);
    const slashIndex = rest.indexOf("/");
    if (slashIndex === -1) {
      netloc = rest;
      rest = "";
    } else {
      netloc = rest.slice(0, slashIndex);
      rest = rest.slice(slashIndex);
    }
  }
  return { scheme, hasNetloc, netloc, path: rest, query, fragment };
}

function joinUrlParts(parts) {
  let url = parts.hasNetloc ? `//${parts.netloc}${parts.path}` : parts.path;
  if (parts.scheme) url = `${parts.scheme}:${url}`;
  if (parts.query) url += `?${parts.query}`;
  if (parts.fragment) url += `#${parts.fragment}`;
  return url;
}

function scrubLegacyUrls(entries) {
  validateLedgerEntries(entries, "manifest");
  for (const entry of Object.values(entries)) {
    const artifacts = entry.artifacts;
    if (artifacts === undefined || artifacts === null) continue;
    for (const art of artifacts) {
      const url = art.url;
      if (typeof url !== "string" || !url.includes("?")) continue;
      const parts = splitUrlParts(url);
      const pairs = parseQueryPairs(parts.query);
      const kept = pairs.filter(([key]) => !VOLATILE_QUERY_PARAM_KEYS.has(key.toLowerCase()));
      if (kept.length !== pairs.length) {
        parts.query = encodeQueryPairs(kept);
        art.url = joinUrlParts(parts);
      }
    }
  }
}

function writeJson(target, obj) {
  const serialized = `${JSON.stringify(obj, null, 2)}\n`;
  const dir = path.dirname(target);
  const tmpPath = path.join(
    dir,
    `.uf-manifest-${process.pid}-${crypto.randomBytes(8).toString("hex")}.tmp`
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, serialized);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, target);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        // Ignore cleanup errors.
      }
    }
  }
}

function matches(filePath, expected) {
  if (typeof expected !== "string") return false;
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
    fail(
      "Cannot read existing file",
      `Cannot stat existing file ${filePath} (possibly offline cloud placeholder or unreadable): ${err?.message}`
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  const digest = crypto.createHash("sha256");
  let fd;
  try {
    const flags =
      fs.constants.O_RDONLY |
      fs.constants.O_NOFOLLOW |
      (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const buf = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const count = fs.readSync(fd, buf, 0, buf.length, null);
      if (count <= 0) break;
      digest.update(buf.subarray(0, count));
    }
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR" || err?.code === "ELOOP") return false;
    fail(
      "Cannot read existing file",
      `Cannot read existing file ${filePath} (possibly offline cloud placeholder or unreadable): ${err?.message}`
    );
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
  return digest.digest("hex") === expected;
}

function validatePathComponent(component, label = "path component") {
  if (typeof component !== "string" || !component || component === "." || component === "..") {
    fail(`Invalid ${label}`, `Invalid ${label}`);
  }
  if (component.includes("/") || component.includes("\0")) {
    fail(`Invalid separator in ${label}`, `Invalid separator in ${label}`);
  }
  if (Buffer.byteLength(component, "utf8") > NAME_MAX_BYTES) {
    fail(`${label} exceeds ${NAME_MAX_BYTES} UTF-8 bytes`, `${label} exceeds ${NAME_MAX_BYTES} UTF-8 bytes`);
  }
}

function validateDestComponents(dest) {
  const root = path.parse(dest).root;
  const remainder = dest.slice(root.length);
  for (const part of remainder.split("/")) {
    if (!part || part === ".") continue;
    validatePathComponent(part, "destination path component");
  }
}

function pythonStemSuffix(name) {
  const lastDot = name.lastIndexOf(".");
  let leadingDots = 0;
  while (leadingDots < name.length && name[leadingDots] === ".") leadingDots += 1;
  if (lastDot <= leadingDots) return { stem: name, suffix: "" };
  return { stem: name.slice(0, lastDot), suffix: name.slice(lastDot) };
}

function validateFinalPathLength(finalPath, _root, label = "final file path") {
  const platformPathMax = process.platform === "darwin" ? 1024 : 4096;
  const limit = Math.min(SAFE_PATH_MAX_CAP, platformPathMax - 64);
  const finalText = String(finalPath);
  const finalBytes = Buffer.byteLength(finalText, "utf8");
  // Reserve space in final.parent for temporary file creation during atomic link publication.
  const tmpBytes = Buffer.byteLength(path.dirname(finalText), "utf8") + 1 + 32;
  if (
    finalBytes > limit ||
    finalBytes >= platformPathMax ||
    tmpBytes > limit ||
    tmpBytes >= platformPathMax
  ) {
    fail(
      "path length limit exceeded",
      `${label} exceeds maximum safe path length (${Math.max(finalBytes, tmpBytes)} > ${limit} UTF-8 bytes)`
    );
  }
}

function pathExistsLstat(candidate) {
  try {
    fs.lstatSync(candidate);
    return true;
  } catch {
    return false;
  }
}

function parseRelativeArchivePath(name) {
  const absolute = name.startsWith("/");
  const parts = name.split("/").filter((part) => part !== "" && part !== ".");
  const hasParent = parts.some((part) => part === "..");
  return { absolute, hasParent, parts };
}

function validateDestination(rootArg, destArg) {
  const root = path.resolve(String(rootArg));
  const dest = path.resolve(String(destArg));
  let rootStat;
  try {
    rootStat = fs.statSync(root);
  } catch (err) {
    if (err?.code === "ENOENT") {
      fail(
        "Destination base_dir does not exist",
        `Destination base_dir does not exist (check base_dir or storage mount): ${root}`
      );
    }
    if (err?.code === "ENAMETOOLONG") {
      fail("path length limit exceeded", "Destination base_dir path exceeds maximum safe path length");
    }
    throw err;
  }
  if (!rootStat.isDirectory()) {
    fail(
      "Destination base_dir is not a directory",
      `Destination base_dir is not a directory: ${root}`
    );
  }
  let current = dest;
  while (true) {
    if (current === root) return;
    let stat = null;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err?.code === "ENOENT") {
        stat = null;
      } else if (err?.code === "ENOTDIR") {
        fail(
          "Destination parent path is not a directory",
          `Destination parent path is not a directory: ${current}`
        );
      } else if (err?.code === "ENAMETOOLONG") {
        fail("path length limit exceeded", "Destination parent path exceeds maximum safe path length");
      } else {
        throw err;
      }
    }
    if (stat) {
      if (stat.isSymbolicLink()) {
        fail("Linked path beneath destination root", "Linked path beneath destination root");
      }
      if (!stat.isDirectory()) {
        fail(
          "Destination parent path is not a directory",
          `Destination parent path is not a directory: ${current}`
        );
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  fail("Path outside destination root", "Path outside destination root");
}

function normStr(value) {
  return IS_DARWIN ? value.normalize("NFC") : value;
}

function canonicalBaseDir(value) {
  let raw = path.resolve(String(value));
  try {
    raw = fs.realpathSync(raw);
  } catch {
    // Keep the resolved lexical path if the directory is missing.
  }
  return normStr(raw);
}

function normPathVariants(value) {
  const raw = path.resolve(String(value));
  const variants = new Set([normStr(raw)]);
  try {
    variants.add(normStr(fs.realpathSync(raw)));
  } catch {
    // Candidate may not exist yet.
  }
  return variants;
}

function sameExistingPath(a, b) {
  try {
    const statA = fs.statSync(a);
    const statB = fs.statSync(b);
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return null;
  }
}

function matchesBaseDir(candidate, expectedRoot, expectedVariants) {
  const same = sameExistingPath(candidate, expectedRoot);
  if (same !== null) return same;
  for (const variant of normPathVariants(candidate)) {
    if (expectedVariants.has(variant)) return true;
  }
  return false;
}

function isUnderBase(filePath, expectedRoot, baseVariants) {
  const absFile = path.resolve(String(filePath));
  let expectedStat = null;
  try {
    expectedStat = fs.statSync(path.resolve(String(expectedRoot)));
  } catch {
    expectedStat = null;
  }
  if (expectedStat) {
    const normExpected = normStr(path.resolve(String(expectedRoot)));
    let current = path.dirname(absFile);
    while (true) {
      let stat = null;
      try {
        stat = fs.statSync(current);
      } catch {
        stat = null;
      }
      if (stat) {
        if (stat.dev === expectedStat.dev && stat.ino === expectedStat.ino) return true;
        if (normStr(current) === normExpected) return false;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  const normFile = normStr(absFile);
  for (const base of baseVariants) {
    const rel = path.relative(base, normFile);
    if (
      rel !== "" &&
      rel !== "." &&
      rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel)
    ) {
      return true;
    }
  }
  return false;
}

function validatePendingBaseDir(transaction, expectedRoot) {
  const expectedVariants = normPathVariants(expectedRoot);
  const txRoot = transaction.root;
  if (typeof txRoot !== "string" || !txRoot.trim()) {
    fail(
      "Pending journal is missing root",
      "Pending journal is missing root; refusing to replay against expected base_dir."
    );
  }
  assertPathOutsideRepoConfig(txRoot, "pending journal base_dir");
  if (!matchesBaseDir(txRoot, expectedRoot, expectedVariants)) {
    fail(
      "Pending journal root does not match expected base_dir",
      `Pending journal root (${txRoot}) does not match expected base_dir (${expectedRoot}).`
    );
  }
  assertPathOutsideRepoConfig(transaction.dest, "pending journal destination directory");
  assertRecordedEntriesOutsideRepoConfig(transaction.entries ?? {}, "pending journal");
  const files = Array.isArray(transaction.files) ? transaction.files : [];
  for (const spec of files) {
    const dest = isPlainObject(spec) ? spec.dest : undefined;
    assertPathOutsideRepoConfig(dest, "pending journal file destination");
    if (
      typeof dest !== "string" ||
      !dest.trim() ||
      !path.isAbsolute(dest) ||
      !isUnderBase(dest, expectedRoot, expectedVariants)
    ) {
      fail(
        "Pending journal file destination does not match expected base_dir",
        "Pending journal file destination does not match expected base_dir."
      );
    }
  }
  const entries = transaction.entries;
  if (isPlainObject(entries)) {
    for (const entry of Object.values(entries)) {
      if (!isPlainObject(entry) || entry.status === "unavailable") continue;
      const artifacts = Array.isArray(entry.artifacts) ? entry.artifacts : [];
      for (const art of artifacts) {
        if (!isPlainObject(art)) continue;
        const records = [
          art,
          ...(Array.isArray(art.extracted_files) ? art.extracted_files : []),
        ];
        for (const record of records) {
          if (!isPlainObject(record)) continue;
          const filePath = record.path;
          if (typeof filePath !== "string" || !filePath.trim() || !path.isAbsolute(filePath)) continue;
          if (!isUnderBase(filePath, expectedRoot, expectedVariants)) {
            fail(
              "Pending journal artifact path does not match expected base_dir",
              "Pending journal artifact path does not match expected base_dir."
            );
          }
        }
      }
    }
  }
}

function validateLedgerBaseDir(doc, expectedRoot) {
  const expectedVariants = normPathVariants(expectedRoot);
  const recordedBase = doc.base_dir;
  if (typeof recordedBase === "string" && recordedBase.trim()) {
    assertPathOutsideRepoConfig(recordedBase, "manifest base_dir");
    if (!matchesBaseDir(recordedBase, expectedRoot, expectedVariants)) {
      throw new UniversityFetchError(
        "BASE_DIR_MISMATCH",
        "Resolved base_dir does not match recorded manifest artifact path."
      );
    }
  }
  assertRecordedEntriesOutsideRepoConfig(doc.entries ?? {}, "manifest");
  const entries = isPlainObject(doc.entries) ? doc.entries : {};
  for (const entry of Object.values(entries)) {
    if (!isPlainObject(entry) || entry.status === "unavailable") continue;
    const artifacts = Array.isArray(entry.artifacts) ? entry.artifacts : [];
    for (const art of artifacts) {
      if (!isPlainObject(art)) continue;
      const records = [
        art,
        ...(Array.isArray(art.extracted_files) ? art.extracted_files : []),
      ];
      for (const record of records) {
        if (!isPlainObject(record)) continue;
        const filePath = record.path;
        if (typeof filePath !== "string" || !filePath.trim() || !path.isAbsolute(filePath)) continue;
        if (!isUnderBase(filePath, expectedRoot, expectedVariants)) {
          throw new UniversityFetchError(
            "BASE_DIR_MISMATCH",
            "Resolved base_dir does not match recorded manifest artifact path."
          );
        }
      }
    }
  }
}

function prepare(stage, entries, inputs, destArg, rootArg) {
  const rawDest = String(destArg);
  validateDestComponents(rawDest);
  const dest = path.resolve(rawDest);
  const lengthRoot = rootArg !== undefined && rootArg !== null ? rootArg : dest;
  const files = [];
  const reserved = new Map();
  for (const [itemId, sources] of Object.entries(inputs)) {
    if (!Array.isArray(sources)) {
      fail(
        "Invalid commit delta: artifact and input counts do not match",
        "Invalid manifest entry"
      );
    }
    if (!isPlainObject(entries) || !Object.hasOwn(entries, itemId)) {
      fail("Invalid commit delta entry", `Missing entry for ${JSON.stringify(itemId)}`);
    }
    const entry = entries[itemId];
    if (!isPlainObject(entry) || !Array.isArray(entry.artifacts)) {
      fail("Invalid commit delta entry", `Invalid artifacts for ${JSON.stringify(itemId)}`);
    }
    const artifacts = entry.artifacts;
    if (artifacts.length !== sources.length) {
      fail(
        "Invalid commit delta: artifact and input counts do not match",
        "Invalid manifest entry"
      );
    }
    for (let index = 0; index < artifacts.length; index += 1) {
      const art = artifacts[index];
      const source = sources[index];
      if (!isPlainObject(art)) {
        fail("Invalid commit delta entry", `Invalid artifact for ${JSON.stringify(itemId)}`);
      }
      const name = art.name;
      const sha256 = art.sha256;
      if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256)) {
        fail("Invalid artifact sha256", `Invalid artifact sha256 for ${JSON.stringify(itemId)}`);
      }
      validatePathComponent(name, "artifact name");
      const basePath = path.join(dest, name);
      if (path.dirname(basePath) !== dest || name === "." || name === "..") {
        fail("Invalid artifact name", "Invalid artifact name");
      }
      const { stem, suffix: extension } = pythonStemSuffix(name);
      let candidate = null;
      for (const suffix of ["", `_${sha256.slice(0, 8)}`, `_${sha256}`]) {
        const candidateName = `${stem}${suffix}${extension}`;
        if (Buffer.byteLength(candidateName, "utf8") > NAME_MAX_BYTES) continue;
        const candidatePath = path.join(dest, candidateName);
        if (reserved.has(candidatePath)) {
          if (reserved.get(candidatePath) === sha256) {
            candidate = candidatePath;
            break;
          }
        } else if (!pathExistsLstat(candidatePath) || matches(candidatePath, sha256)) {
          candidate = candidatePath;
          break;
        }
      }
      if (candidate === null) {
        fail(
          "Artifact filename collision or exceeds maximum byte length",
          "Artifact filename collision or exceeds maximum byte length"
        );
      }
      validatePathComponent(path.basename(candidate), "final artifact name");
      validateFinalPathLength(candidate, lengthRoot, "final artifact path");
      reserved.set(candidate, sha256);
      art.name = path.basename(candidate);
      art.path = candidate;
      const members = [[source, candidate, sha256]];
      if (Array.isArray(art.extracted_files)) {
        // Never adopt a pre-existing extraction directory: it may contain unrelated files.
        const dirname = pythonStemSuffix(path.basename(candidate)).stem;
        if (!dirname || /^\.*$/.test(dirname)) {
          fail("Invalid archive stem", "Invalid archive stem");
        }
        validatePathComponent(dirname, "archive extraction directory");
        let folder = path.join(dest, dirname);
        while (pathExistsLstat(folder) || reserved.has(folder)) {
          const folderName = `${dirname}-${crypto.randomBytes(6).toString("hex")}`;
          validatePathComponent(folderName, "archive extraction directory");
          folder = path.join(dest, folderName);
        }
        validateFinalPathLength(folder, lengthRoot, "archive extraction directory");
        reserved.set(folder, null);
        for (const member of art.extracted_files) {
          if (
            !isPlainObject(member) ||
            typeof member.name !== "string" ||
            typeof member.sha256 !== "string" ||
            !/^[a-f0-9]{64}$/i.test(member.sha256)
          ) {
            fail("Invalid archive member", "Invalid archive member");
          }
          if (member.name.includes("\0")) {
            fail("Invalid archive member", "Invalid archive member");
          }
          const relative = parseRelativeArchivePath(member.name);
          if (relative.absolute || relative.hasParent) {
            fail("Invalid archive member", "Invalid archive member");
          }
          for (const part of relative.parts) {
            validatePathComponent(part, "archive member path component");
          }
          const original = member.path;
          if (typeof original !== "string" || !original) {
            fail("Invalid archive member", "Invalid archive member");
          }
          const finalMember = relative.parts.length > 0
            ? path.join(folder, ...relative.parts)
            : folder;
          validateFinalPathLength(finalMember, lengthRoot, "archive member path");
          member.path = finalMember;
          members.push([original, finalMember, member.sha256]);
        }
      }
      for (const [original, finalPath, digest] of members) {
        const localName = String(files.length);
        validatePathComponent(localName, "staged file name");
        validatePathComponent(path.basename(finalPath), "final file name");
        validateFinalPathLength(finalPath, lengthRoot, "final file path");
        const localPath = path.join(stage, localName);
        fs.copyFileSync(original, localPath);
        files.push({ src: localName, dest: finalPath, sha256: digest });
      }
    }
  }
  return files;
}

function copyFileIntoFd(sourcePath, destFd) {
  let sourceFd;
  try {
    const flags =
      fs.constants.O_RDONLY |
      fs.constants.O_NOFOLLOW |
      (fs.constants.O_NONBLOCK ?? 0);
    sourceFd = fs.openSync(sourcePath, flags);
    const st = fs.fstatSync(sourceFd);
    if (!st.isFile()) {
      fail("Pending journal staged file is not a regular file", "Pending journal staged file is not a regular file");
    }
    const buf = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const count = fs.readSync(sourceFd, buf, 0, buf.length, null);
      if (count <= 0) break;
      let written = 0;
      while (written < count) {
        const wrote = fs.writeSync(destFd, buf, written, count - written);
        if (wrote <= 0) throw new Error("Short write while publishing staged artifact");
        written += wrote;
      }
    }
  } finally {
    if (sourceFd !== undefined) {
      try {
        fs.closeSync(sourceFd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function publish(doc, transaction, target, pendingDir) {
  assertPathOutsideRepoConfig(transaction.root, "pending journal base_dir");
  assertPathOutsideRepoConfig(transaction.dest, "pending journal destination directory");
  assertRecordedEntriesOutsideRepoConfig(transaction.entries ?? {}, "pending journal");
  if (!Array.isArray(transaction.files)) {
    fail("Invalid pending journal transaction", "Invalid pending journal transaction");
  }
  for (const spec of transaction.files) {
    const dest = isPlainObject(spec) ? spec.dest : undefined;
    if (typeof dest === "string" && isRepoConfigPath(dest)) {
      throw configProtected("Refusing to publish a file inside repository config/.");
    }
  }
  if (transaction.files.length > 0) {
    if (typeof transaction.root !== "string" || !transaction.root.trim()) {
      fail("Invalid pending journal transaction", "Pending journal is missing root.");
    }
  }
  for (const spec of transaction.files) {
    if (
      !isPlainObject(spec) ||
      typeof spec.dest !== "string" ||
      !spec.dest.trim() ||
      !path.isAbsolute(spec.dest) ||
      typeof spec.src !== "string" ||
      !/^\d+$/.test(spec.src) ||
      typeof spec.sha256 !== "string"
    ) {
      fail("Invalid pending journal transaction", "Invalid pending journal transaction");
    }
    const finalPath = spec.dest;
    validateDestination(transaction.root, path.dirname(finalPath));
    if (matches(finalPath, spec.sha256)) continue;
    const parent = path.dirname(finalPath);
    fs.mkdirSync(parent, { recursive: true });
    const tmpPath = path.join(
      parent,
      `.uf-publish-${process.pid}-${crypto.randomBytes(8).toString("hex")}.tmp`
    );
    let fd;
    try {
      fd = fs.openSync(tmpPath, "wx", 0o600);
      copyFileIntoFd(path.join(pendingDir, spec.src), fd);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      try {
        fs.linkSync(tmpPath, finalPath);
      } catch (err) {
        if (err?.code !== "EEXIST" || !matches(finalPath, spec.sha256)) throw err;
      }
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch (err) {
        if (err?.code !== "ENOENT") {
          // Ignore cleanup errors.
        }
      }
    }
  }
  if (transaction.root) doc.base_dir = canonicalBaseDir(transaction.root);
  doc.entries = isPlainObject(doc.entries) ? doc.entries : {};
  Object.assign(doc.entries, isPlainObject(transaction.entries) ? transaction.entries : {});
  scrubLegacyUrls(doc.entries);
  doc.updated_at = transaction.updated_at;
  writeJson(target, doc);
}

function isValidStagedSrcName(src) {
  return typeof src === "string" && /^(0|[1-9][0-9]*)$/.test(src);
}

function validatePendingTransaction(transaction, expectedRoot, fileDir) {
  if (!isPlainObject(transaction)) {
    fail("Invalid pending journal transaction", "Invalid pending journal transaction");
  }
  if (!isPlainObject(transaction.entries)) {
    fail("Invalid pending journal transaction", "Pending journal entries must be an object.");
  }
  if (typeof transaction.updated_at !== "string" || !transaction.updated_at.trim()) {
    fail("Invalid pending journal transaction", "Pending journal is missing updated_at.");
  }
  if (!Array.isArray(transaction.files)) {
    fail("Invalid pending journal transaction", "Pending journal files must be an array.");
  }

  assertPathOutsideRepoConfig(transaction.root, "pending journal base_dir");
  assertPathOutsideRepoConfig(transaction.dest, "pending journal destination directory");
  for (const spec of transaction.files) {
    if (!isPlainObject(spec)) {
      fail("Invalid pending journal transaction", "Pending journal file record must be an object.");
    }
    assertPathOutsideRepoConfig(spec.dest, "pending journal file destination");
  }
  assertRecordedEntriesOutsideRepoConfig(transaction.entries, "pending journal");
  validateLedgerEntries(transaction.entries, "pending journal");

  if (typeof transaction.root !== "string" || !transaction.root.trim()) {
    fail("Invalid pending journal transaction", "Pending journal is missing root.");
  }

  for (const spec of transaction.files) {
    if (!isValidStagedSrcName(spec.src)) {
      fail("Invalid pending journal transaction", "Pending journal file record src is invalid.");
    }
    if (typeof spec.dest !== "string" || !spec.dest.trim() || !path.isAbsolute(spec.dest)) {
      fail("Invalid pending journal transaction", "Pending journal file record dest must be an absolute path.");
    }
    if (typeof spec.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(spec.sha256)) {
      fail("Invalid pending journal transaction", "Pending journal file record sha256 is invalid.");
    }
    const stagedPath = path.join(fileDir, spec.src);
    let stagedStat;
    try {
      stagedStat = fs.lstatSync(stagedPath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        fail("Invalid pending journal transaction", "Pending journal staged file is missing.");
      }
      throw err;
    }
    if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
      fail("Invalid pending journal transaction", "Pending journal staged file is not a regular file.");
    }
  }

  const effectiveRoot = expectedRoot !== undefined && expectedRoot !== null
    ? expectedRoot
    : transaction.root;
  validatePendingBaseDir(transaction, effectiveRoot);

  if (transaction.files.length > 0) {
    const resolvedRoot = path.resolve(transaction.root);
    for (const spec of transaction.files) {
      validateDestination(resolvedRoot, path.dirname(path.resolve(spec.dest)));
    }
  }
}

function finishPending(doc, expectedRoot, target, pendingDir) {
  const transactionPath = path.join(pendingDir, "transaction.json");
  const raw = fs.readFileSync(transactionPath, "utf8");
  let transaction;
  try {
    transaction = JSON.parse(raw);
  } catch {
    fail("Invalid pending journal transaction", "Invalid pending journal transaction");
  }
  validatePendingTransaction(transaction, expectedRoot, pendingDir);
  publish(doc, transaction, target, pendingDir);
  // A crash during cleanup must never leave a partly deleted replay journal.
  let trashDir;
  try {
    trashDir = fs.mkdtempSync(path.join(path.dirname(target), ".uf-pending-trash-"));
    fs.renameSync(pendingDir, path.join(trashDir, "done"));
  } finally {
    if (trashDir) {
      try {
        fs.rmSync(trashDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure after the journal has been moved aside.
      }
    }
  }
}

function readDoc(target) {
  let raw;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { version: 1, entries: {} };
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    fail("Invalid manifest format", "Invalid manifest format");
  }
}

function sanitizeLedgerError(err, target) {
  if (err instanceof UniversityFetchError) return err;
  let pendingExists = false;
  try {
    pendingExists = fs.existsSync(`${target}.pending`);
  } catch {
    pendingExists = false;
  }
  const pendingNotice = pendingExists ? " Pending journal remains on disk." : "";
  if (err instanceof LedgerFailure) {
    return new UniversityFetchError(
      "LEDGER_COMMIT_ERROR",
      `Failed to commit ledger: ${err.safeReason}.${pendingNotice}`,
      { stderr: err.safeReason, pending_exists: pendingExists }
    );
  }
  if (err?.code === "EACCES" || err?.code === "EPERM") {
    const reason = "Permission denied";
    return new UniversityFetchError(
      "LEDGER_COMMIT_ERROR",
      `Failed to commit ledger: ${reason}.${pendingNotice}`,
      { stderr: reason, pending_exists: pendingExists }
    );
  }
  return new UniversityFetchError(
    "LEDGER_COMMIT_ERROR",
    `Failed to commit ledger due to an unexpected filesystem error.${pendingNotice}`,
    { reason: "commit_failed", pending_exists: pendingExists }
  );
}

function runCommit(target, delta, options = {}) {
  const lockOptions = {};
  const timeoutMs = Number.isFinite(options?.timeoutMs)
    ? options.timeoutMs
    : options?.lockTimeoutMs;
  if (Number.isFinite(timeoutMs)) lockOptions.timeoutMs = timeoutMs;
  const staleMs = Number.isFinite(options?.staleMs)
    ? options.staleMs
    : options?.lockStaleMs;
  if (Number.isFinite(staleMs)) lockOptions.staleMs = staleMs;
  const pendingDir = `${target}.pending`;
  return withFileLockSync(target, () => {
    const doc = readDoc(target);
    if (!isPlainObject(doc) || doc.version !== 1 || !isPlainObject(doc.entries)) {
      fail("Unsupported manifest format", "Unsupported manifest format");
    }
    validateLedgerEntries(doc.entries, "manifest");

    if (!isPlainObject(delta)) {
      fail("Invalid commit delta", "Invalid commit delta");
    }
    if (typeof delta.updated_at !== "string" || !delta.updated_at.trim()) {
      fail("Invalid commit delta", "Invalid commit delta: updated_at is required");
    }
    if (delta.entries === undefined) delta.entries = {};
    validateLedgerEntries(delta.entries, "commit delta");
    assertRecordedEntriesOutsideRepoConfig(delta.entries, "commit delta");
    assertPathOutsideRepoConfig(delta.root, "commit delta root");
    assertPathOutsideRepoConfig(delta.dest, "commit delta destination");
    if (delta.root !== undefined && delta.root !== null && delta.root !== "" && typeof delta.root !== "string") {
      fail("Invalid commit delta root", "Invalid commit delta root");
    }
    if (delta.dest !== undefined && delta.dest !== null && delta.dest !== "" && typeof delta.dest !== "string") {
      fail("Invalid commit delta destination", "Invalid commit delta destination");
    }
    if (delta.inputs !== undefined && delta.inputs !== null && !isPlainObject(delta.inputs)) {
      fail("Invalid commit delta", "Invalid commit delta");
    }

    if (fs.existsSync(pendingDir)) {
      finishPending(doc, delta.root, target, pendingDir);
    }
    if (delta.root) {
      if (typeof delta.root !== "string") {
        fail("Invalid commit delta root", "Invalid commit delta root");
      }
      validateLedgerBaseDir(doc, delta.root);
    }

    const previous = delta.previous === undefined ? {} : delta.previous;
    if (!isPlainObject(previous)) {
      fail("Invalid commit delta", "Invalid commit delta");
    }
    delete delta.previous;
    for (const [itemId, expected] of Object.entries(previous)) {
      const actual = Object.hasOwn(doc.entries, itemId) ? doc.entries[itemId] : null;
      if (!isDeepStrictEqual(actual, expected)) {
        throw new UniversityFetchError(
          "LEDGER_CONFLICT",
          "Another fetch updated this item. Retry with the current ledger."
        );
      }
    }

    const inputs = delta.inputs;
    if (isPlainObject(inputs) && Object.keys(inputs).length > 0) {
      if (typeof delta.root !== "string" || !delta.root.trim()) {
        fail("Invalid commit delta root", "Invalid commit delta root");
      }
      if (typeof delta.dest !== "string" || !delta.dest.trim()) {
        fail("Invalid commit delta destination", "Invalid commit delta destination");
      }
      const destRoot = delta.root;
      const destination = delta.dest;
      validateDestination(destRoot, destination);
      const tempDir = fs.mkdtempSync(path.join(path.dirname(target), ".uf-ledger-commit-"));
      try {
        const stage = path.join(tempDir, "commit");
        fs.mkdirSync(stage, { mode: 0o700 });
        delta.files = prepare(stage, delta.entries, inputs, destination, destRoot);
        delete delta.inputs;
        delete delta.dest;
        for (const spec of delta.files) {
          const finalPath = spec.dest;
          assertPathOutsideRepoConfig(finalPath, "pending journal file destination");
          validateDestination(destRoot, path.dirname(finalPath));
          validateFinalPathLength(finalPath, destRoot, "final file path");
        }
        assertRecordedEntriesOutsideRepoConfig(delta.entries, "pending journal");
        assertPathOutsideRepoConfig(delta.dest, "pending journal destination directory");
        validatePendingTransaction(delta, destRoot, stage);
        writeJson(path.join(stage, "transaction.json"), delta);
        fs.renameSync(stage, pendingDir);
      } finally {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup failures.
        }
      }
      finishPending(doc, undefined, target, pendingDir);
    } else if (Object.keys(delta.entries).length > 0) {
      publish(doc, { ...delta, files: [] }, target, pendingDir);
    }
    return delta.entries;
  }, lockOptions);
}

function lockTimeoutCommitError(target) {
  let pendingExists = false;
  if (target) {
    try {
      pendingExists = fs.existsSync(`${target}.pending`);
    } catch {
      pendingExists = false;
    }
  }
  return new UniversityFetchError(
    "LEDGER_COMMIT_ERROR",
    "Failed to commit ledger: lock acquisition timed out.",
    { reason: "lock_timeout", pending_exists: pendingExists }
  );
}

export function commitLedgerTransaction(targetPath, delta, options = {}) {
  let target;
  try {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      throw new UniversityFetchError("INVALID_ARGUMENT", "Manifest path must be a non-empty string.");
    }
    target = path.resolve(targetPath);
    assertPathOutsideRepoConfig(target, "manifest");
    assertPathOutsideRepoConfig(`${target}.lock`, "lock file");
    let deltaCopy;
    try {
      deltaCopy = structuredClone(delta);
    } catch {
      fail("Invalid commit delta", "Invalid commit delta");
    }
    return runCommit(target, deltaCopy, options);
  } catch (err) {
    if (err instanceof UniversityFetchError) {
      if (err.code === "CONFIG_LOCKED" || err?.details?.reason === "lock_timeout") {
        throw lockTimeoutCommitError(target);
      }
      throw err;
    }
    throw sanitizeLedgerError(err, target ?? path.resolve(String(targetPath ?? "")));
  }
}
