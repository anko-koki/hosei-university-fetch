import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06064b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_SIGNATURE = 0x07064b50;

const ZIP_FLAG_ENCRYPTED = 0x01;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x08;
const ZIP_FLAG_STRONG_ENCRYPTION = 0x40;
const ZIP_FLAG_UTF8 = 0x800;
const ZIP_FLAG_MASKED_HEADERS = 0x2000;

const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;

const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_FILE_TYPE_REGULAR = 0o100000;
const UNIX_FILE_TYPE_DIRECTORY = 0o040000;

const CP437_HIGH_CHARS =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

class ZipArchiveError extends Error {
  constructor(reason, message) {
    super(message || "Invalid ZIP archive");
    this.name = "ZipArchiveError";
    this.reason = reason;
    this.code = "CORRUPT_ZIP";
  }
}

function fail(reason, message) {
  throw new ZipArchiveError(reason, message);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32Fallback(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function computeCrc32(data) {
  return typeof zlib.crc32 === "function"
    ? zlib.crc32(data) >>> 0
    : computeCrc32Fallback(data);
}

function requireRange(buffer, offset, length, limit = buffer.length, message = "Truncated ZIP structure") {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset > limit ||
    length > limit - offset ||
    offset + length > buffer.length
  ) {
    fail("invalid_archive", message);
  }
}

function readU16(buffer, offset, limit = buffer.length) {
  requireRange(buffer, offset, 2, limit);
  return buffer.readUInt16LE(offset);
}

function readU32(buffer, offset, limit = buffer.length) {
  requireRange(buffer, offset, 4, limit);
  return buffer.readUInt32LE(offset);
}

function readU64FromSlice(slice, offset) {
  if (offset + 8 > slice.length) {
    fail("invalid_archive", "Truncated ZIP64 field");
  }
  const value = slice.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail("invalid_archive", "ZIP64 value exceeds supported range");
  }
  return Number(value);
}

function decodeMemberName(nameBytes, flags) {
  if ((flags & ZIP_FLAG_UTF8) !== 0) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
    } catch {
      fail("invalid_archive", "Invalid UTF-8 archive member name");
    }
  }
  let out = "";
  for (let i = 0; i < nameBytes.length; i++) {
    const byte = nameBytes[i];
    out += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH_CHARS[byte - 0x80];
  }
  return out;
}

function findZip64ExtraData(extra, required) {
  let offset = 0;
  let zip64 = null;
  while (offset < extra.length) {
    if (offset + 4 > extra.length) {
      fail("invalid_archive", "Truncated ZIP extra field");
    }
    const headerId = extra.readUInt16LE(offset);
    const dataSize = extra.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + dataSize > extra.length) {
      fail("invalid_archive", "Truncated ZIP extra field");
    }
    if (headerId === 0x0001) {
      if (zip64 !== null) {
        fail("invalid_archive", "Duplicate ZIP64 extra field");
      }
      zip64 = extra.subarray(offset, offset + dataSize);
    }
    offset += dataSize;
  }
  if (required && zip64 === null) {
    fail("invalid_archive", "Missing ZIP64 extra field");
  }
  return zip64;
}

function resolveCentralDirectoryZip64(entry, extra) {
  const needsUncompressed = entry.uncompressedSize === 0xffffffff;
  const needsCompressed = entry.compressedSize === 0xffffffff;
  const needsOffset = entry.localOffset === 0xffffffff;
  const needsDisk = entry.diskNumberStart === 0xffff;
  const needsAny = needsUncompressed || needsCompressed || needsOffset || needsDisk;
  const zip64 = findZip64ExtraData(extra, needsAny);
  if (zip64 !== null || needsAny) {
    entry.usesZip64 = true;
  }
  if (!needsAny) return;
  let p = 0;
  if (needsUncompressed) {
    if (p + 8 > zip64.length) fail("invalid_archive", "Truncated ZIP64 extra field");
    entry.uncompressedSize = readU64FromSlice(zip64, p);
    p += 8;
  }
  if (needsCompressed) {
    if (p + 8 > zip64.length) fail("invalid_archive", "Truncated ZIP64 extra field");
    entry.compressedSize = readU64FromSlice(zip64, p);
    p += 8;
  }
  if (needsOffset) {
    if (p + 8 > zip64.length) fail("invalid_archive", "Truncated ZIP64 extra field");
    entry.localOffset = readU64FromSlice(zip64, p);
    p += 8;
  }
  if (needsDisk) {
    if (p + 4 > zip64.length) fail("invalid_archive", "Truncated ZIP64 extra field");
    entry.diskNumberStart = zip64.readUInt32LE(p);
    p += 4;
  }
}

function resolveLocalHeaderZip64(localUncompressedSize, localCompressedSize, extra) {
  const needsUncompressed = localUncompressedSize === 0xffffffff;
  const needsCompressed = localCompressedSize === 0xffffffff;
  const needsAny = needsUncompressed || needsCompressed;
  const zip64 = findZip64ExtraData(extra, needsAny);
  const usesZip64 = zip64 !== null || needsAny;
  if (!needsAny) {
    return {
      uncompressedSize: localUncompressedSize,
      compressedSize: localCompressedSize,
      usesZip64,
    };
  }
  let p = 0;
  let uncompressedSize = localUncompressedSize;
  let compressedSize = localCompressedSize;
  if (needsUncompressed) {
    if (p + 8 > zip64.length) fail("invalid_archive", "Truncated ZIP64 extra field");
    uncompressedSize = readU64FromSlice(zip64, p);
    p += 8;
  }
  if (needsCompressed) {
    if (p + 8 > zip64.length) fail("invalid_archive", "Truncated ZIP64 extra field");
    compressedSize = readU64FromSlice(zip64, p);
    p += 8;
  }
  return { uncompressedSize, compressedSize, usesZip64 };
}

function parseZip64EndOfCentralDirectory(buffer, locatorOffset, eocdOffset) {
  requireRange(buffer, locatorOffset, 20, eocdOffset, "Truncated ZIP64 end-of-central-directory locator");
  const locatorDisk = readU32(buffer, locatorOffset + 4, eocdOffset);
  if (locatorDisk !== 0) {
    fail("invalid_archive", "Multi-disk ZIP archives are not supported");
  }
  requireRange(buffer, locatorOffset + 8, 8, eocdOffset, "Truncated ZIP64 end-of-central-directory locator");
  const zip64EocdOffset = readU64FromSlice(buffer.subarray(locatorOffset + 8, locatorOffset + 16), 0);
  const totalDisks = readU32(buffer, locatorOffset + 16, eocdOffset);
  if (totalDisks !== 1) {
    fail("invalid_archive", "Multi-disk ZIP archives are not supported");
  }
  if (zip64EocdOffset >= locatorOffset) {
    fail("invalid_archive", "Invalid ZIP64 end-of-central-directory offset");
  }
  requireRange(buffer, zip64EocdOffset, 56, locatorOffset, "Truncated ZIP64 end-of-central-directory record");
  if (readU32(buffer, zip64EocdOffset, locatorOffset) !== ZIP64_END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
    fail("invalid_archive", "Invalid ZIP64 end-of-central-directory signature");
  }
  const recordSize = readU64FromSlice(buffer.subarray(zip64EocdOffset + 4, zip64EocdOffset + 12), 0);
  if (recordSize < 44) {
    fail("invalid_archive", "Invalid ZIP64 end-of-central-directory size");
  }
  const recordEnd = zip64EocdOffset + 12 + recordSize;
  if (!Number.isSafeInteger(recordEnd) || recordEnd > locatorOffset) {
    fail("invalid_archive", "Truncated ZIP64 end-of-central-directory record");
  }
  const diskNumber = readU32(buffer, zip64EocdOffset + 16, locatorOffset);
  const diskWithCentralDirectory = readU32(buffer, zip64EocdOffset + 20, locatorOffset);
  if (diskNumber !== 0 || diskWithCentralDirectory !== 0) {
    fail("invalid_archive", "Multi-disk ZIP archives are not supported");
  }
  const entriesOnDisk = readU64FromSlice(buffer.subarray(zip64EocdOffset + 24, zip64EocdOffset + 32), 0);
  const totalEntries = readU64FromSlice(buffer.subarray(zip64EocdOffset + 32, zip64EocdOffset + 40), 0);
  const centralDirectorySize = readU64FromSlice(buffer.subarray(zip64EocdOffset + 40, zip64EocdOffset + 48), 0);
  const centralDirectoryOffset = readU64FromSlice(buffer.subarray(zip64EocdOffset + 48, zip64EocdOffset + 56), 0);
  return {
    zip64EocdOffset,
    entriesOnDisk,
    totalEntries,
    centralDirectorySize,
    centralDirectoryOffset,
  };
}

function locateEndOfCentralDirectory(buffer) {
  const minOffset = Math.max(0, buffer.length - 65557);
  const signatureBytes = [0x50, 0x4b, 0x05, 0x06];
  for (let offset = buffer.length - 22; offset >= minOffset; offset--) {
    if (
      buffer[offset] === signatureBytes[0] &&
      buffer[offset + 1] === signatureBytes[1] &&
      buffer[offset + 2] === signatureBytes[2] &&
      buffer[offset + 3] === signatureBytes[3]
    ) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) {
        return offset;
      }
    }
  }
  fail("invalid_archive", "Missing ZIP end-of-central-directory record");
}

function parseCentralDirectoryEntries(buffer, {
  centralDirectoryOffset,
  centralDirectorySize,
  totalEntries,
  maxEntries,
  maxTotalUncompressedBytes,
}) {
  if (totalEntries > maxEntries) {
    fail("archive_exceeds_limits", "Archive exceeds maximum entry count");
  }
  const cdEnd = centralDirectoryOffset + centralDirectorySize;
  let offset = centralDirectoryOffset;
  const entries = [];
  let totalUncompressedBytes = 0;
  for (let index = 0; index < totalEntries; index++) {
    requireRange(buffer, offset, 46, cdEnd, "Truncated ZIP central directory entry");
    if (readU32(buffer, offset, cdEnd) !== ZIP_CENTRAL_DIRECTORY_SIGNATURE) {
      fail("invalid_archive", "Invalid ZIP central directory signature");
    }
    const flags = readU16(buffer, offset + 8, cdEnd);
    const method = readU16(buffer, offset + 10, cdEnd);
    const crc32 = readU32(buffer, offset + 16, cdEnd);
    const compressedSize = readU32(buffer, offset + 20, cdEnd);
    const uncompressedSize = readU32(buffer, offset + 24, cdEnd);
    const nameLength = readU16(buffer, offset + 28, cdEnd);
    const extraLength = readU16(buffer, offset + 30, cdEnd);
    const commentLength = readU16(buffer, offset + 32, cdEnd);
    const diskNumberStart = readU16(buffer, offset + 34, cdEnd);
    const externalFileAttributes = readU32(buffer, offset + 38, cdEnd);
    const localOffset = readU32(buffer, offset + 42, cdEnd);

    requireRange(
      buffer,
      offset + 46,
      nameLength + extraLength + commentLength,
      cdEnd,
      "Truncated ZIP central directory entry"
    );
    const nameBytes = buffer.subarray(offset + 46, offset + 46 + nameLength);
    const extra = buffer.subarray(
      offset + 46 + nameLength,
      offset + 46 + nameLength + extraLength
    );
    offset += 46 + nameLength + extraLength + commentLength;

    const entry = {
      flags,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      diskNumberStart,
      externalFileAttributes,
      localOffset,
      nameBytes,
      name: "",
      dataOffset: -1,
      usesZip64: false,
      usesZip64Descriptor: false,
    };
    resolveCentralDirectoryZip64(entry, extra);

    if (entry.diskNumberStart !== 0) {
      fail("invalid_archive", "Multi-disk ZIP archives are not supported");
    }
    if (
      (entry.flags & ZIP_FLAG_ENCRYPTED) !== 0 ||
      (entry.flags & ZIP_FLAG_STRONG_ENCRYPTION) !== 0 ||
      (entry.flags & ZIP_FLAG_MASKED_HEADERS) !== 0
    ) {
      fail("encrypted_archive", "Encrypted ZIP archives are not supported");
    }
    if (entry.method !== ZIP_METHOD_STORED && entry.method !== ZIP_METHOD_DEFLATE) {
      fail("unsupported_compression", "Unsupported ZIP compression method");
    }
    if (
      entry.compressedSize > Number.MAX_SAFE_INTEGER ||
      entry.uncompressedSize > Number.MAX_SAFE_INTEGER ||
      entry.localOffset > Number.MAX_SAFE_INTEGER
    ) {
      fail("invalid_archive", "ZIP entry size exceeds supported range");
    }
    if (entry.uncompressedSize > maxTotalUncompressedBytes - totalUncompressedBytes) {
      fail("archive_exceeds_limits", "Archive exceeds maximum uncompressed size");
    }
    totalUncompressedBytes += entry.uncompressedSize;
    entry.name = decodeMemberName(entry.nameBytes, entry.flags);
    entries.push(entry);
  }
  if (offset !== cdEnd) {
    fail("invalid_archive", "ZIP central directory size mismatch");
  }
  return entries;
}

function validateLocalHeaderAndLocateData(buffer, entry, centralDirectoryOffset) {
  if (entry.localOffset > centralDirectoryOffset || centralDirectoryOffset - entry.localOffset < 30) {
    fail("invalid_archive", "Invalid ZIP local file header offset");
  }
  requireRange(buffer, entry.localOffset, 30, centralDirectoryOffset, "Truncated ZIP local file header");
  if (readU32(buffer, entry.localOffset, centralDirectoryOffset) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE) {
    fail("invalid_archive", "Invalid ZIP local file header signature");
  }
  const localFlags = readU16(buffer, entry.localOffset + 6, centralDirectoryOffset);
  const localMethod = readU16(buffer, entry.localOffset + 8, centralDirectoryOffset);
  const localCrc32 = readU32(buffer, entry.localOffset + 14, centralDirectoryOffset);
  const localCompressedSize = readU32(buffer, entry.localOffset + 18, centralDirectoryOffset);
  const localUncompressedSize = readU32(buffer, entry.localOffset + 22, centralDirectoryOffset);
  const localNameLength = readU16(buffer, entry.localOffset + 26, centralDirectoryOffset);
  const localExtraLength = readU16(buffer, entry.localOffset + 28, centralDirectoryOffset);

  if (
    (localFlags & ZIP_FLAG_ENCRYPTED) !== 0 ||
    (localFlags & ZIP_FLAG_STRONG_ENCRYPTION) !== 0 ||
    (localFlags & ZIP_FLAG_MASKED_HEADERS) !== 0
  ) {
    fail("encrypted_archive", "Encrypted ZIP archives are not supported");
  }
  if (localMethod !== entry.method) {
    fail("invalid_archive", "ZIP local and central compression methods differ");
  }
  const centralHasDataDescriptor = (entry.flags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0;
  const localHasDataDescriptor = (localFlags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0;
  if (centralHasDataDescriptor !== localHasDataDescriptor) {
    fail("invalid_archive", "ZIP local and central data descriptor flags differ");
  }
  requireRange(
    buffer,
    entry.localOffset + 30,
    localNameLength + localExtraLength,
    centralDirectoryOffset,
    "Truncated ZIP local file header"
  );
  const localNameStart = entry.localOffset + 30;
  const localNameBytes = buffer.subarray(localNameStart, localNameStart + localNameLength);
  if (!localNameBytes.equals(entry.nameBytes)) {
    fail("invalid_archive", "ZIP local and central member names differ");
  }
  const localExtra = buffer.subarray(
    localNameStart + localNameLength,
    localNameStart + localNameLength + localExtraLength
  );
  const lfh = resolveLocalHeaderZip64(
    localUncompressedSize,
    localCompressedSize,
    localExtra
  );
  const resolvedLocalSizes = lfh;
  entry.usesZip64Descriptor = entry.usesZip64 || lfh.usesZip64;

  if (centralHasDataDescriptor) {
    // With bit 3 set, local header CRC/sizes may be zero; the central directory is authoritative.
    if (localCrc32 !== 0 && localCrc32 !== entry.crc32) {
      fail("invalid_archive", "ZIP local file header CRC-32 mismatch");
    }
    if (resolvedLocalSizes.compressedSize !== 0 && resolvedLocalSizes.compressedSize !== entry.compressedSize) {
      fail("invalid_archive", "ZIP local file header compressed size mismatch");
    }
    if (
      resolvedLocalSizes.uncompressedSize !== 0 &&
      resolvedLocalSizes.uncompressedSize !== entry.uncompressedSize
    ) {
      fail("invalid_archive", "ZIP local file header uncompressed size mismatch");
    }
  } else if (
    localCrc32 !== entry.crc32 ||
    resolvedLocalSizes.compressedSize !== entry.compressedSize ||
    resolvedLocalSizes.uncompressedSize !== entry.uncompressedSize
  ) {
    fail("invalid_archive", "ZIP local and central file metadata differ");
  }

  const dataOffset = localNameStart + localNameLength + localExtraLength;
  requireRange(
    buffer,
    dataOffset,
    entry.compressedSize,
    centralDirectoryOffset,
    "Truncated ZIP member data"
  );
  entry.dataOffset = dataOffset;
}

function validateDataDescriptor(buffer, entry, boundary) {
  const dataEnd = entry.dataOffset + entry.compressedSize;
  if (dataEnd > boundary) {
    fail("invalid_data_descriptor", "Invalid or missing ZIP data descriptor (invalid_data_descriptor)");
  }
  const readDescriptorSize = (offset, width) => {
    if (offset + width > boundary) return null;
    if (width === 4) return readU32(buffer, offset, boundary);
    const value = buffer.readBigUInt64LE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  };
  const bodyMatches = (bodyOffset, sizeWidth) => {
    const needed = 4 + sizeWidth * 2;
    // The descriptor must end exactly at the next structure boundary. This
    // prevents zero-filled 64-bit descriptors from matching a narrower width.
    if (bodyOffset + needed !== boundary) return false;
    const crc = readU32(buffer, bodyOffset, boundary);
    const compressedSize = readDescriptorSize(bodyOffset + 4, sizeWidth);
    const uncompressedSize = readDescriptorSize(bodyOffset + 4 + sizeWidth, sizeWidth);
    if (compressedSize === null || uncompressedSize === null) return false;
    return (
      crc === entry.crc32 &&
      compressedSize === entry.compressedSize &&
      uncompressedSize === entry.uncompressedSize
    );
  };
  const matchesSigned = (sizeWidth) => {
    if (dataEnd + 4 > boundary) return false;
    if (readU32(buffer, dataEnd, boundary) !== 0x08074b50) return false;
    return bodyMatches(dataEnd + 4, sizeWidth);
  };
  const matchesUnsigned = (sizeWidth) => bodyMatches(dataEnd, sizeWidth);

  const usesZip64Descriptor = entry.usesZip64 || entry.usesZip64Descriptor;
  const sizeWidths = usesZip64Descriptor ? [8] : [4];
  for (const sizeWidth of sizeWidths) {
    if (matchesSigned(sizeWidth) || matchesUnsigned(sizeWidth)) {
      return;
    }
  }
  fail("invalid_data_descriptor", "Invalid or missing ZIP data descriptor (invalid_data_descriptor)");
}

function parseArchiveBuffer(buffer, {
  maxEntries = 20000,
  maxTotalUncompressedBytes = 1024 ** 3,
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    fail("invalid_archive", "Truncated or invalid ZIP envelope");
  }
  const eocdOffset = locateEndOfCentralDirectory(buffer);
  const diskNumber = readU16(buffer, eocdOffset + 4);
  const diskWithCentralDirectory = readU16(buffer, eocdOffset + 6);
  if (diskNumber !== 0 || diskWithCentralDirectory !== 0) {
    fail("invalid_archive", "Multi-disk ZIP archives are not supported");
  }
  let entriesOnDisk = readU16(buffer, eocdOffset + 8);
  let totalEntries = readU16(buffer, eocdOffset + 10);
  let centralDirectorySize = readU32(buffer, eocdOffset + 12);
  let centralDirectoryOffset = readU32(buffer, eocdOffset + 16);

  let zip64 = null;
  if (eocdOffset >= 20 && readU32(buffer, eocdOffset - 20) === ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_SIGNATURE) {
    zip64 = parseZip64EndOfCentralDirectory(buffer, eocdOffset - 20, eocdOffset);
  }
  const needsZip64 =
    entriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff;
  if (needsZip64 && !zip64) {
    fail("invalid_archive", "Missing ZIP64 end-of-central-directory record");
  }
  if (zip64) {
    const mergeField = (eocdValue, sentinel, zip64Value, label) => {
      if (eocdValue === sentinel) return zip64Value;
      if (eocdValue !== zip64Value) {
        fail("invalid_archive", `Inconsistent ZIP64 ${label}`);
      }
      return eocdValue;
    };
    entriesOnDisk = mergeField(entriesOnDisk, 0xffff, zip64.entriesOnDisk, "entry count");
    totalEntries = mergeField(totalEntries, 0xffff, zip64.totalEntries, "total entry count");
    centralDirectorySize = mergeField(
      centralDirectorySize,
      0xffffffff,
      zip64.centralDirectorySize,
      "central directory size"
    );
    centralDirectoryOffset = mergeField(
      centralDirectoryOffset,
      0xffffffff,
      zip64.centralDirectoryOffset,
      "central directory offset"
    );
  }
  if (entriesOnDisk !== totalEntries) {
    fail("invalid_archive", "Multi-disk ZIP archives are not supported");
  }
  const anchorOffset = zip64 ? zip64.zip64EocdOffset : eocdOffset;
  if (
    !Number.isSafeInteger(centralDirectoryOffset) ||
    !Number.isSafeInteger(centralDirectorySize) ||
    centralDirectoryOffset > anchorOffset ||
    centralDirectorySize > anchorOffset - centralDirectoryOffset
  ) {
    fail("invalid_archive", "Truncated ZIP central directory");
  }
  const entries = parseCentralDirectoryEntries(buffer, {
    centralDirectoryOffset,
    centralDirectorySize,
    totalEntries,
    maxEntries,
    maxTotalUncompressedBytes,
  });
  const entriesByLocalOffset = [...entries].sort((a, b) => a.localOffset - b.localOffset);
  for (let i = 0; i < entriesByLocalOffset.length; i++) {
    const entry = entriesByLocalOffset[i];
    validateLocalHeaderAndLocateData(buffer, entry, centralDirectoryOffset);
    if ((entry.flags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0) {
      const nextLocalOffset =
        i + 1 < entriesByLocalOffset.length
          ? entriesByLocalOffset[i + 1].localOffset
          : centralDirectoryOffset;
      const boundary = Math.min(nextLocalOffset, centralDirectoryOffset, buffer.length);
      validateDataDescriptor(buffer, entry, boundary);
    }
  }
  return {
    entries,
    totalUncompressedBytes: entries.reduce((sum, entry) => sum + entry.uncompressedSize, 0),
  };
}

function decodeEntryData(buffer, entry, {
  maxTotalUncompressedBytes,
  extractedBytes,
} = {}) {
  const compressedSlice = buffer.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  let data;
  if (entry.method === ZIP_METHOD_STORED) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      fail("invalid_archive", "Stored ZIP member size mismatch");
    }
    data = compressedSlice;
  } else {
    const remainingTotal = Math.max(0, maxTotalUncompressedBytes - extractedBytes);
    const maxOutputLength = Math.max(1, Math.min(remainingTotal, entry.uncompressedSize));
    try {
      data = zlib.inflateRawSync(compressedSlice, { maxOutputLength });
    } catch (err) {
      if (err?.code === "ERR_BUFFER_TOO_LARGE") {
        fail("zip_bomb", "ZIP member expands beyond declared or allowed size");
      }
      fail("corrupt_member", "Invalid deflate stream in ZIP member");
    }
    if (data.length !== entry.uncompressedSize) {
      fail("zip_bomb", "ZIP member size does not match declared size");
    }
  }
  if (data.length !== entry.uncompressedSize) {
    fail("invalid_archive", "ZIP member uncompressed size mismatch");
  }
  if (computeCrc32(data) !== entry.crc32) {
    fail("corrupt_member", "ZIP member failed CRC-32 verification");
  }
  if (typeof extractedBytes === "number" && extractedBytes + data.length > maxTotalUncompressedBytes) {
    fail("archive_exceeds_limits", "Archive exceeds maximum uncompressed size");
  }
  return data;
}

function validateAndPrepareExtractionEntries(entries) {
  const explicitPaths = new Set();
  const files = new Set();
  const directories = new Set();
  for (const entry of entries) {
    const fileType = (entry.externalFileAttributes >>> 16) & UNIX_FILE_TYPE_MASK;
    if (
      fileType !== 0 &&
      fileType !== UNIX_FILE_TYPE_REGULAR &&
      fileType !== UNIX_FILE_TYPE_DIRECTORY
    ) {
      fail("unsafe_member_mode", "Archive contains an unsafe member file type");
    }
    const name = entry.name;
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      name.includes("\0") ||
      name.includes("\\") ||
      name.startsWith("/") ||
      /^[A-Za-z]:/.test(name)
    ) {
      fail("unsafe_member_path", "Archive contains an unsafe member path");
    }
    const rawSegments = name.split("/");
    const segments = [];
    for (let i = 0; i < rawSegments.length; i++) {
      const segment = rawSegments[i];
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        fail("unsafe_member_path", "Archive contains an unsafe member path");
      }
      segments.push(segment);
    }
    if (segments.length === 0) {
      fail("unsafe_member_path", "Archive contains an unsafe member path");
    }
    const isDirectory = name.endsWith("/") || fileType === UNIX_FILE_TYPE_DIRECTORY;
    const normalizedPath = segments.join("/");
    const collisionKey = normalizedPath.normalize("NFC");
    if (explicitPaths.has(collisionKey)) {
      fail("duplicate_member", "Archive contains duplicate member paths");
    }
    if (isDirectory) {
      if (files.has(collisionKey)) {
        fail("member_path_conflict", "Archive contains conflicting file and directory members");
      }
    } else if (files.has(collisionKey) || directories.has(collisionKey)) {
      fail("member_path_conflict", "Archive contains conflicting member paths");
    }
    for (let i = 1; i < segments.length; i++) {
      const parentKey = segments.slice(0, i).join("/").normalize("NFC");
      if (files.has(parentKey)) {
        fail("member_path_conflict", "Archive contains conflicting file and directory members");
      }
      directories.add(parentKey);
    }
    explicitPaths.add(collisionKey);
    if (isDirectory) directories.add(collisionKey);
    else files.add(collisionKey);
    entry.isDirectory = isDirectory;
    entry.relativeSegments = segments;
    entry.normalizedPath = normalizedPath;
  }
}

function ensureDirectoryWithinRoot(rootReal, segments) {
  let current = rootReal;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat = null;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw new ZipArchiveError("extract_failed", "Failed to extract ZIP archive.");
      }
    }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        fail("unsafe_member_path", "Archive member path conflicts with existing filesystem entry");
      }
      continue;
    }
    try {
      fs.mkdirSync(current);
    } catch (err) {
      if (err?.code === "EEXIST") {
        stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          fail("unsafe_member_path", "Archive member path conflicts with existing filesystem entry");
        }
      } else {
        throw new ZipArchiveError("extract_failed", "Failed to extract ZIP archive.");
      }
    }
  }
  let real;
  try {
    real = fs.realpathSync(current);
  } catch {
    throw new ZipArchiveError("extract_failed", "Failed to extract ZIP archive.");
  }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    fail("unsafe_member_path", "Archive member path escapes extraction directory");
  }
}

function writeExtractedEntry(rootReal, entry, data) {
  const destination = path.resolve(rootReal, ...entry.relativeSegments);
  const relative = path.relative(rootReal, destination);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    fail("unsafe_member_path", "Archive member path escapes extraction directory");
  }
  if (entry.isDirectory) {
    ensureDirectoryWithinRoot(rootReal, entry.relativeSegments);
    return;
  }
  ensureDirectoryWithinRoot(rootReal, entry.relativeSegments.slice(0, -1));
  try {
    fs.writeFileSync(destination, data, { flag: "wx" });
  } catch (err) {
    if (err?.code === "EEXIST") {
      fail("duplicate_member", "Archive contains duplicate member paths");
    }
    throw new ZipArchiveError("extract_failed", "Failed to extract ZIP archive.");
  }
}

export function inspectZipArchiveBuffer(buffer, {
  requiredEntries = [],
  maxEntries = 20000,
  maxTotalUncompressedBytes = 1024 ** 3,
} = {}) {
  try {
    const { entries } = parseArchiveBuffer(buffer, { maxEntries, maxTotalUncompressedBytes });
    let extractedBytes = 0;
    for (const entry of entries) {
      const data = decodeEntryData(buffer, entry, {
        maxTotalUncompressedBytes,
        extractedBytes,
      });
      extractedBytes += data.length;
    }
    const names = new Set(entries.map((entry) => entry.name));
    const missing = (Array.isArray(requiredEntries) ? requiredEntries : []).filter(
      (name) => !names.has(name)
    );
    if (missing.length > 0) {
      return {
        valid: false,
        reason: `Missing required archive entries: ${missing.join(", ")}`,
        infraError: false,
        code: "CORRUPT_ZIP",
      };
    }
    return {
      valid: true,
      reason: null,
      infraError: false,
      code: null,
      entries: entries.map((entry) => ({
        name: entry.name,
        isDirectory: entry.name.endsWith("/") || ((entry.externalFileAttributes >>> 16) & UNIX_FILE_TYPE_MASK) === UNIX_FILE_TYPE_DIRECTORY,
        compressionMethod: entry.method,
        crc32: entry.crc32,
        compressedSize: entry.compressedSize,
        uncompressedSize: entry.uncompressedSize,
      })),
    };
  } catch (err) {
    if (err instanceof ZipArchiveError) {
      return {
        valid: false,
        reason: err.message,
        infraError: false,
        code: "CORRUPT_ZIP",
      };
    }
    return {
      valid: false,
      reason: "ZIP archive failed structural integrity verification",
      infraError: false,
      code: "CORRUPT_ZIP",
    };
  }
}

export function extractZipArchiveSafely(zipPath, targetDir, {
  maxEntries = 20000,
  maxTotalUncompressedBytes = 1024 ** 3,
} = {}) {
  let buffer;
  try {
    buffer = fs.readFileSync(zipPath);
  } catch {
    throw new ZipArchiveError("extract_failed", "Failed to extract ZIP archive.");
  }
  const { entries } = parseArchiveBuffer(buffer, { maxEntries, maxTotalUncompressedBytes });
  validateAndPrepareExtractionEntries(entries);

  const root = path.resolve(targetDir);
  let rootReal;
  try {
    fs.mkdirSync(root, { recursive: true });
    rootReal = fs.realpathSync(root);
  } catch {
    throw new ZipArchiveError("extract_failed", "Failed to extract ZIP archive.");
  }
  let extractedBytes = 0;
  for (const entry of entries) {
    const data = decodeEntryData(buffer, entry, {
      maxTotalUncompressedBytes,
      extractedBytes,
    });
    extractedBytes += data.length;
    writeExtractedEntry(rootReal, entry, data);
  }
  return entries.map((entry) => entry.normalizedPath);
}
