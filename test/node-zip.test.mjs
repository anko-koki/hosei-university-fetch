import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { inspectZipArchiveBuffer, extractZipArchiveSafely } from "../src/core/zip.mjs";
import { inspectZipBuffer, verifyDownloadedBuffer } from "../src/core/verify.mjs";
import { extractZipSafely } from "../src/layers/fetch.mjs";

function makeTempDir(t, prefix = "uf-node-zip-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function crc32Reference(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeDataDescriptor({
  signature = true,
  width = 4,
  crc,
  compressedSize,
  uncompressedSize,
}) {
  const sizeBytes = width === 8 ? 8 : 4;
  const record = Buffer.alloc((signature ? 4 : 0) + 4 + sizeBytes * 2);
  let offset = 0;
  if (signature) {
    record.writeUInt32LE(0x08074b50, offset);
    offset += 4;
  }
  record.writeUInt32LE(crc >>> 0, offset);
  offset += 4;
  if (sizeBytes === 8) {
    record.writeBigUInt64LE(BigInt(compressedSize), offset);
    offset += 8;
    record.writeBigUInt64LE(BigInt(uncompressedSize), offset);
  } else {
    record.writeUInt32LE(compressedSize >>> 0, offset);
    offset += 4;
    record.writeUInt32LE(uncompressedSize >>> 0, offset);
  }
  return record;
}

function makeZip64Extra(uncompressedSize, compressedSize) {
  const extra = Buffer.alloc(20);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(16, 2);
  extra.writeBigUInt64LE(BigInt(uncompressedSize), 4);
  extra.writeBigUInt64LE(BigInt(compressedSize), 12);
  return extra;
}

function findPayloadWithCrc32(targetCrc, prefix = Buffer.from("signature collision payload: ", "utf8")) {
  const target = targetCrc >>> 0;
  const base = crc32Reference(Buffer.concat([prefix, Buffer.alloc(4)]));
  const basis = new Array(32).fill(null);
  for (let bit = 0; bit < 32; bit++) {
    const suffix = Buffer.alloc(4);
    suffix[bit >> 3] = 1 << (bit & 7);
    let out = (crc32Reference(Buffer.concat([prefix, suffix])) ^ base) >>> 0;
    let comb = (1 << bit) >>> 0;
    for (let pivot = 31; pivot >= 0; pivot--) {
      if (((out >>> pivot) & 1) === 0) continue;
      if (!basis[pivot]) {
        basis[pivot] = { out, comb };
        out = 0;
        break;
      }
      out = (out ^ basis[pivot].out) >>> 0;
      comb = (comb ^ basis[pivot].comb) >>> 0;
    }
    assert.equal(out, 0, "CRC-32 suffix basis must be full rank");
  }
  let remaining = (target ^ base) >>> 0;
  let combination = 0;
  for (let pivot = 31; pivot >= 0; pivot--) {
    if (((remaining >>> pivot) & 1) === 0) continue;
    const row = basis[pivot];
    assert.ok(row, "CRC-32 target must be representable");
    remaining = (remaining ^ row.out) >>> 0;
    combination = (combination ^ row.comb) >>> 0;
  }
  assert.equal(remaining, 0);
  const suffix = Buffer.alloc(4);
  for (let bit = 0; bit < 32; bit++) {
    if (((combination >>> bit) & 1) !== 0) suffix[bit >> 3] |= 1 << (bit & 7);
  }
  const payload = Buffer.concat([prefix, suffix]);
  assert.equal(crc32Reference(payload), target);
  return payload;
}

function makeZip(entries, options = {}) {
  const chunks = [];
  let offset = 0;
  const push = (chunk) => {
    chunks.push(chunk);
    offset += chunk.length;
  };
  const cdRecords = [];

  for (const spec of entries) {
    const data = Buffer.isBuffer(spec.data)
      ? spec.data
      : Buffer.from(String(spec.data ?? ""), "utf8");
    const method = spec.method ?? 8;
    const compressed = method === 8 ? zlib.deflateRawSync(data) : data;
    const flags = ((spec.flags ?? 0) | (spec.utf8 === false ? 0 : 0x800) | (spec.dataDescriptor ? 0x08 : 0)) & 0xffff;
    const nameBytes = spec.nameBytes ?? Buffer.from(String(spec.name ?? ""), "utf8");
    const crc = crc32Reference(data);
    const actualCompressedSize = compressed.length;
    const actualUncompressedSize = data.length;

    const localCrc = spec.localCrc ?? (spec.dataDescriptor ? 0 : crc);
    const localCompressedSize = spec.localCompressedSize ?? (spec.dataDescriptor ? 0 : actualCompressedSize);
    const localUncompressedSize = spec.localUncompressedSize ?? (spec.dataDescriptor ? 0 : actualUncompressedSize);
    const cdCrc = spec.cdCrc ?? crc;
    const cdCompressedSize = spec.cdCompressedSize ?? actualCompressedSize;
    const cdUncompressedSize = spec.cdUncompressedSize ?? actualUncompressedSize;
    const localExtra = spec.localExtra ?? (
      spec.lfhZip64Sizes ? makeZip64Extra(localUncompressedSize, localCompressedSize) : Buffer.alloc(0)
    );
    const cdExtra = spec.cdExtra ?? (
      spec.cdZip64Sizes ? makeZip64Extra(cdUncompressedSize, cdCompressedSize) : Buffer.alloc(0)
    );

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(spec.versionNeeded ?? 20, 4);
    localHeader.writeUInt16LE(spec.localFlags ?? flags, 6);
    localHeader.writeUInt16LE(spec.localMethod ?? method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(localCrc >>> 0, 14);
    localHeader.writeUInt32LE((spec.lfhZip64Sizes ? 0xffffffff : localCompressedSize) >>> 0, 18);
    localHeader.writeUInt32LE((spec.lfhZip64Sizes ? 0xffffffff : localUncompressedSize) >>> 0, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(localExtra.length, 28);
    const localOffset = offset;
    push(localHeader);
    push(nameBytes);
    push(localExtra);
    push(compressed);
    if (spec.dataDescriptor) {
      const descriptor = spec.dataDescriptorRecord !== undefined
        ? spec.dataDescriptorRecord
        : makeDataDescriptor({
            signature: spec.dataDescriptorSignature !== false,
            width: spec.dataDescriptorWidth ?? 4,
            crc: cdCrc,
            compressedSize: cdCompressedSize,
            uncompressedSize: cdUncompressedSize,
          });
      if (descriptor.length > 0) push(descriptor);
    }

    const isDirectory = spec.directory === true || String(spec.name ?? "").endsWith("/");
    const externalAttr = spec.externalAttr ?? (
      isDirectory
        ? (((0o040755 << 16) | 0x10) >>> 0)
        : ((0o100644 << 16) >>> 0)
    );
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(spec.cdFlags ?? flags, 8);
    central.writeUInt16LE(spec.cdMethod ?? method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(cdCrc >>> 0, 16);
    central.writeUInt32LE((spec.cdZip64Sizes ? 0xffffffff : cdCompressedSize) >>> 0, 20);
    central.writeUInt32LE((spec.cdZip64Sizes ? 0xffffffff : cdUncompressedSize) >>> 0, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(cdExtra.length, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(externalAttr >>> 0, 38);
    central.writeUInt32LE(spec.localOffsetOverride ?? localOffset, 42);
    cdRecords.push(Buffer.concat([central, nameBytes, cdExtra]));
  }

  const cdOffset = offset;
  const cdBuffer = Buffer.concat(cdRecords);
  push(cdBuffer);

  let zip64EocdOffset = null;
  if (options.zip64) {
    zip64EocdOffset = offset;
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeUInt32LE(0, 16);
    record.writeUInt32LE(0, 20);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(cdBuffer.length), 40);
    record.writeBigUInt64LE(BigInt(cdOffset), 48);
    push(record);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeUInt32LE(0, 4);
    locator.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
    locator.writeUInt32LE(1, 16);
    push(locator);
  }

  const comment = options.comment ?? Buffer.alloc(0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.eocdDiskNumber ?? 0, 4);
  eocd.writeUInt16LE(options.eocdDiskWithCd ?? 0, 6);
  eocd.writeUInt16LE(options.eocdEntriesOnDisk ?? (options.zip64 ? 0xffff : entries.length), 8);
  eocd.writeUInt16LE(options.eocdTotalEntries ?? (options.zip64 ? 0xffff : entries.length), 10);
  eocd.writeUInt32LE(options.eocdCdSize ?? (options.zip64 ? 0xffffffff : cdBuffer.length), 12);
  eocd.writeUInt32LE(options.eocdCdOffset ?? (options.zip64 ? 0xffffffff : cdOffset), 16);
  eocd.writeUInt16LE(comment.length, 20);
  push(eocd);
  push(comment);
  return Buffer.concat(chunks);
}

function writeZipFile(dir, buffer, name = "archive.zip") {
  const zipPath = path.join(dir, name);
  fs.writeFileSync(zipPath, buffer);
  return zipPath;
}

test("Stored and Deflate ZIP archives pass inspection and extract safely", (t) => {
  const dir = makeTempDir(t);
  const deflatedData = Buffer.from("deflated payload ".repeat(200), "utf8");
  const zip = makeZip([
    { name: "docs/readme.txt", data: "stored hello", method: 0 },
    { name: "docs/nested/", data: "", method: 0, directory: true },
    { name: "docs/nested/data.bin", data: deflatedData, method: 8 },
  ]);

  const inspected = inspectZipArchiveBuffer(zip);
  assert.equal(inspected.valid, true);
  assert.equal(inspected.reason, null);
  assert.equal(inspected.code, null);
  assert.deepEqual(
    inspected.entries.map((entry) => entry.name),
    ["docs/readme.txt", "docs/nested/", "docs/nested/data.bin"]
  );

  const zipPath = writeZipFile(dir, zip);
  const targetDir = path.join(dir, "out");
  extractZipArchiveSafely(zipPath, targetDir);
  assert.equal(fs.readFileSync(path.join(targetDir, "docs/readme.txt"), "utf8"), "stored hello");
  assert.equal(fs.statSync(path.join(targetDir, "docs/nested")).isDirectory(), true);
  assert.deepEqual(fs.readFileSync(path.join(targetDir, "docs/nested/data.bin")), deflatedData);
});

test("OOXML archives validate required entries and reject missing ones", () => {
  const docx = makeZip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "word/document.xml", data: "<w:document/>" },
  ]);
  const pptx = makeZip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "ppt/presentation.xml", data: "<p:presentation/>" },
  ]);
  const xlsx = makeZip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "xl/workbook.xml", data: "<workbook/>" },
  ]);
  const missingDocx = makeZip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "xl/workbook.xml", data: "<workbook/>" },
  ]);

  assert.equal(verifyDownloadedBuffer(docx, { filename: "notes.docx" }).ok, true);
  assert.equal(verifyDownloadedBuffer(pptx, { filename: "slides.pptx" }).ok, true);
  assert.equal(verifyDownloadedBuffer(xlsx, { filename: "sheet.xlsx" }).ok, true);
  assert.equal(
    inspectZipBuffer(docx, {
      expectedMime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }).valid,
    true
  );

  const missingVerify = verifyDownloadedBuffer(missingDocx, { filename: "notes.docx" });
  assert.equal(missingVerify.ok, false);
  assert.equal(missingVerify.code, "CORRUPT_ZIP");

  const missingInspect = inspectZipArchiveBuffer(missingDocx, {
    requiredEntries: ["[Content_Types].xml", "word/document.xml"],
  });
  assert.equal(missingInspect.valid, false);
  assert.equal(missingInspect.infraError, false);
  assert.equal(missingInspect.code, "CORRUPT_ZIP");
  assert.match(missingInspect.reason, /Missing required archive entries/);
});

test("Data Descriptor ZIP entries use Central Directory sizes and CRC-32", (t) => {
  const dir = makeTempDir(t);
  const data = Buffer.from("streamed data descriptor payload ".repeat(40), "utf8");
  const zip = makeZip([
    { name: "streamed.txt", data, method: 8, dataDescriptor: true },
  ]);
  assert.equal(zip.readUInt16LE(6) & 0x08, 0x08);
  assert.equal(zip.readUInt32LE(14), 0);
  assert.equal(zip.readUInt32LE(18), 0);
  assert.equal(zip.readUInt32LE(22), 0);

  const inspected = inspectZipArchiveBuffer(zip);
  assert.equal(inspected.valid, true);
  assert.equal(inspected.entries[0].uncompressedSize, data.length);
  assert.equal(inspected.entries[0].crc32, crc32Reference(data));
  assert.equal(verifyDownloadedBuffer(zip, { filename: "streamed.zip" }).ok, true);

  const zipPath = writeZipFile(dir, zip);
  const targetDir = path.join(dir, "out");
  extractZipArchiveSafely(zipPath, targetDir);
  assert.deepEqual(fs.readFileSync(path.join(targetDir, "streamed.txt")), data);
});

test("Data Descriptor body is strictly validated for signature, size format, presence, and values", (t) => {
  const dir = makeTempDir(t);
  const payload = Buffer.from("data descriptor body payload ".repeat(30), "utf8");
  const compressedSize = zlib.deflateRawSync(payload).length;
  const crc = crc32Reference(payload);

  const signedZip = makeZip([
    { name: "signed.txt", data: payload, method: 8, dataDescriptor: true },
    { name: "after-signed.txt", data: "next entry", method: 0 },
  ]);
  assert.equal(inspectZipArchiveBuffer(signedZip).valid, true);
  assert.equal(verifyDownloadedBuffer(signedZip, { filename: "signed.zip" }).ok, true);
  const signedPath = writeZipFile(dir, signedZip, "signed-descriptor.zip");
  const signedOut = path.join(dir, "signed-out");
  extractZipArchiveSafely(signedPath, signedOut);
  assert.deepEqual(fs.readFileSync(path.join(signedOut, "signed.txt")), payload);
  assert.equal(fs.readFileSync(path.join(signedOut, "after-signed.txt"), "utf8"), "next entry");

  const unsignedZip = makeZip([
    { name: "unsigned.txt", data: payload, method: 8, dataDescriptor: true, dataDescriptorSignature: false },
  ]);
  assert.equal(inspectZipArchiveBuffer(unsignedZip).valid, true);
  const unsignedPath = writeZipFile(dir, unsignedZip, "unsigned-descriptor.zip");
  const unsignedOut = path.join(dir, "unsigned-out");
  extractZipArchiveSafely(unsignedPath, unsignedOut);
  assert.deepEqual(fs.readFileSync(path.join(unsignedOut, "unsigned.txt")), payload);

  // A normal (non-ZIP64) entry must not accept a 20-byte / 8-byte-size descriptor.
  const wideZip = makeZip([
    { name: "wide.txt", data: payload, method: 8, dataDescriptor: true, dataDescriptorWidth: 8 },
  ]);
  const wideInspect = inspectZipArchiveBuffer(wideZip);
  assert.equal(wideInspect.valid, false);
  assert.equal(wideInspect.code, "CORRUPT_ZIP");
  assert.match(wideInspect.reason, /data descriptor/i);
  const widePath = writeZipFile(dir, wideZip, "wide-descriptor.zip");
  assert.throws(
    () =>
      extractZipSafely(widePath, path.join(dir, "wide-out"), {
        pythonBin: "/nonexistent/python",
      }),
    (err) =>
      err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "invalid_data_descriptor"
  );
  assert.equal(fs.existsSync(path.join(dir, "wide-out")), false);

  const missingZip = makeZip([
    {
      name: "missing.txt",
      data: payload,
      method: 8,
      dataDescriptor: true,
      dataDescriptorRecord: Buffer.alloc(0),
    },
  ]);
  const missingInspect = inspectZipArchiveBuffer(missingZip);
  assert.equal(missingInspect.valid, false);
  assert.equal(missingInspect.infraError, false);
  assert.equal(missingInspect.code, "CORRUPT_ZIP");
  assert.match(missingInspect.reason, /data descriptor/i);

  const truncatedZip = makeZip([
    {
      name: "truncated.txt",
      data: payload,
      method: 8,
      dataDescriptor: true,
      dataDescriptorRecord: makeDataDescriptor({
        signature: true,
        width: 4,
        crc,
        compressedSize,
        uncompressedSize: payload.length,
      }).subarray(0, 8),
    },
  ]);
  assert.equal(inspectZipArchiveBuffer(truncatedZip).valid, false);

  const badCases = [
    [
      "crc-mismatch",
      makeDataDescriptor({
        signature: true,
        width: 4,
        crc: crc ^ 0xffffffff,
        compressedSize,
        uncompressedSize: payload.length,
      }),
    ],
    [
      "compressed-size-mismatch",
      makeDataDescriptor({
        signature: true,
        width: 4,
        crc,
        compressedSize: compressedSize + 1,
        uncompressedSize: payload.length,
      }),
    ],
    [
      "uncompressed-size-mismatch",
      makeDataDescriptor({
        signature: false,
        width: 4,
        crc,
        compressedSize,
        uncompressedSize: payload.length + 1,
      }),
    ],
  ];
  for (const [label, descriptorRecord] of badCases) {
    const badZip = makeZip([
      {
        name: `${label}.txt`,
        data: payload,
        method: 8,
        dataDescriptor: true,
        dataDescriptorRecord: descriptorRecord,
      },
    ]);
    const inspected = inspectZipArchiveBuffer(badZip);
    assert.equal(inspected.valid, false, label);
    assert.equal(inspected.code, "CORRUPT_ZIP", label);
    assert.match(inspected.reason, /data descriptor/i, label);
    const badPath = writeZipFile(dir, badZip, `${label}.zip`);
    assert.throws(
      () =>
        extractZipSafely(badPath, path.join(dir, `${label}-out`), {
          pythonBin: "/nonexistent/python",
        }),
      (err) =>
        err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "invalid_data_descriptor",
      label
    );
  }
  for (const [label, zip] of [
    ["missing", missingZip],
    ["truncated", truncatedZip],
  ]) {
    const zipPath = writeZipFile(dir, zip, `${label}-descriptor.zip`);
    assert.throws(
      () =>
        extractZipSafely(zipPath, path.join(dir, `${label}-extract`), {
          pythonBin: "/nonexistent/python",
        }),
      (err) =>
        err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "invalid_data_descriptor",
      label
    );
  }
});

test("Unsigned Data Descriptor whose CRC-32 equals 0x08074b50 is accepted", (t) => {
  const dir = makeTempDir(t);
  const payload = findPayloadWithCrc32(0x08074b50);
  assert.equal(crc32Reference(payload), 0x08074b50);
  const zip = makeZip([
    {
      name: "crc-signature-collision.bin",
      data: payload,
      method: 0,
      dataDescriptor: true,
      dataDescriptorSignature: false,
    },
  ]);
  const inspected = inspectZipArchiveBuffer(zip);
  assert.equal(inspected.valid, true);
  assert.equal(inspected.reason, null);
  assert.equal(verifyDownloadedBuffer(zip, { filename: "collision.zip" }).ok, true);

  const zipPath = writeZipFile(dir, zip, "collision.zip");
  const targetDir = path.join(dir, "collision-out");
  extractZipArchiveSafely(zipPath, targetDir);
  assert.deepEqual(
    fs.readFileSync(path.join(targetDir, "crc-signature-collision.bin")),
    payload
  );
});

test("Empty non-ZIP64 stored entries reject 64-bit-width Data Descriptors and accept 32-bit ones", (t) => {
  const dir = makeTempDir(t);

  const validCases = [
    [
      "empty-signed",
      { name: "empty-signed.txt", data: "", method: 0, dataDescriptor: true, dataDescriptorSignature: true },
    ],
    [
      "empty-unsigned",
      { name: "empty-unsigned.txt", data: "", method: 0, dataDescriptor: true, dataDescriptorSignature: false },
    ],
  ];
  for (const [label, spec] of validCases) {
    const zip = makeZip([spec]);
    const inspected = inspectZipArchiveBuffer(zip);
    assert.equal(inspected.valid, true, `${label}: ${JSON.stringify(inspected)}`);
    const zipPath = writeZipFile(dir, zip, `${label}.zip`);
    const targetDir = path.join(dir, `${label}-out`);
    extractZipArchiveSafely(zipPath, targetDir);
    const outPath = path.join(targetDir, spec.name);
    assert.equal(fs.existsSync(outPath), true, label);
    assert.equal(fs.statSync(outPath).size, 0, label);
  }

  const invalidCases = [
    [
      "empty-wide-signed",
      { name: "empty-wide-signed.txt", data: "", method: 0, dataDescriptor: true, dataDescriptorSignature: true, dataDescriptorWidth: 8 },
    ],
    [
      "empty-wide-unsigned",
      { name: "empty-wide-unsigned.txt", data: "", method: 0, dataDescriptor: true, dataDescriptorSignature: false, dataDescriptorWidth: 8 },
    ],
  ];
  for (const [label, spec] of invalidCases) {
    const zip = makeZip([spec]);
    const inspected = inspectZipArchiveBuffer(zip);
    assert.equal(inspected.valid, false, `${label}: ${JSON.stringify(inspected)}`);
    assert.equal(inspected.code, "CORRUPT_ZIP", label);
    assert.match(inspected.reason, /data descriptor/i, label);
    const zipPath = writeZipFile(dir, zip, `${label}.zip`);
    const targetDir = path.join(dir, `${label}-out`);
    assert.throws(
      () => extractZipArchiveSafely(zipPath, targetDir),
      (err) => err.reason === "invalid_data_descriptor",
      label
    );
    assert.throws(
      () =>
        extractZipSafely(zipPath, targetDir, {
          pythonBin: "/nonexistent/python",
        }),
      (err) =>
        err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "invalid_data_descriptor",
      label
    );
    assert.equal(fs.existsSync(targetDir), false, label);
  }
});

test("ZIP64 extra fields on CD/LFH require 64-bit Data Descriptor widths and reject corruption", (t) => {
  const dir = makeTempDir(t);
  const payload = Buffer.from("zip64 data descriptor payload ".repeat(25), "utf8");
  const compressedSize = zlib.deflateRawSync(payload).length;
  const crc = crc32Reference(payload);

  const validCases = [
    [
      "zip64-cd-lfh-signed",
      {
        name: "both-signed.txt",
        data: payload,
        method: 8,
        dataDescriptor: true,
        cdZip64Sizes: true,
        lfhZip64Sizes: true,
        dataDescriptorWidth: 8,
      },
      "both-signed.txt",
    ],
    [
      "zip64-cd-unsigned",
      {
        name: "cd-unsigned.txt",
        data: payload,
        method: 8,
        dataDescriptor: true,
        cdZip64Sizes: true,
        dataDescriptorSignature: false,
        dataDescriptorWidth: 8,
      },
      "cd-unsigned.txt",
    ],
    [
      "zip64-lfh-signed",
      {
        name: "lfh-signed.txt",
        data: payload,
        method: 8,
        dataDescriptor: true,
        lfhZip64Sizes: true,
        dataDescriptorWidth: 8,
      },
      "lfh-signed.txt",
    ],
  ];
  for (const [label, spec, fileName] of validCases) {
    const zip = makeZip([spec]);
    const inspected = inspectZipArchiveBuffer(zip);
    assert.equal(inspected.valid, true, `${label}: ${JSON.stringify(inspected)}`);
    const zipPath = writeZipFile(dir, zip, `${label}.zip`);
    const targetDir = path.join(dir, `${label}-out`);
    extractZipArchiveSafely(zipPath, targetDir);
    assert.deepEqual(fs.readFileSync(path.join(targetDir, fileName)), payload, label);
  }

  const corruptCases = [
    [
      "zip64-32bit-width",
      {
        name: "wrong-width.txt",
        data: payload,
        method: 8,
        dataDescriptor: true,
        cdZip64Sizes: true,
        lfhZip64Sizes: true,
        dataDescriptorWidth: 4,
      },
    ],
    [
      "zip64-32bit-width-unsigned",
      {
        name: "wrong-width-unsigned.txt",
        data: payload,
        method: 8,
        dataDescriptor: true,
        cdZip64Sizes: true,
        dataDescriptorSignature: false,
        dataDescriptorWidth: 4,
      },
    ],
    [
      "zip64-size-tampered",
      {
        name: "tampered-size.txt",
        data: payload,
        method: 8,
        dataDescriptor: true,
        cdZip64Sizes: true,
        lfhZip64Sizes: true,
        dataDescriptorRecord: makeDataDescriptor({
          signature: true,
          width: 8,
          crc,
          compressedSize: compressedSize + 1,
          uncompressedSize: payload.length,
        }),
      },
    ],
    [
      "zip64-crc-tampered",
      {
        name: "tampered-crc.txt",
        data: payload,
        method: 8,
        dataDescriptor: true,
        cdZip64Sizes: true,
        dataDescriptorRecord: makeDataDescriptor({
          signature: true,
          width: 8,
          crc: crc ^ 0xffffffff,
          compressedSize,
          uncompressedSize: payload.length,
        }),
      },
    ],
    [
      "zip64-truncated",
      {
        name: "truncated.txt",
        data: payload,
        method: 8,
        dataDescriptor: true,
        lfhZip64Sizes: true,
        dataDescriptorRecord: makeDataDescriptor({
          signature: true,
          width: 8,
          crc,
          compressedSize,
          uncompressedSize: payload.length,
        }).subarray(0, 16),
      },
    ],
    [
      "zip64-missing",
      {
        name: "missing.txt",
        data: payload,
        method: 8,
        dataDescriptor: true,
        cdZip64Sizes: true,
        lfhZip64Sizes: true,
        dataDescriptorRecord: Buffer.alloc(0),
      },
    ],
  ];
  for (const [label, spec] of corruptCases) {
    const zip = makeZip([spec]);
    const inspected = inspectZipArchiveBuffer(zip);
    assert.equal(inspected.valid, false, `${label}: ${JSON.stringify(inspected)}`);
    assert.equal(inspected.code, "CORRUPT_ZIP", label);
    assert.match(inspected.reason, /data descriptor/i, label);
    const zipPath = writeZipFile(dir, zip, `${label}.zip`);
    assert.throws(
      () =>
        extractZipSafely(zipPath, path.join(dir, `${label}-out`), {
          pythonBin: "/nonexistent/python",
        }),
      (err) =>
        err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "invalid_data_descriptor",
      label
    );
  }
});

test("Local header metadata mismatch without Data Descriptor flag is rejected", () => {
  const mismatchCrc = makeZip([
    { name: "a.txt", data: "hello", method: 0, localCrc: 0x12345678 },
  ]);
  assert.equal(inspectZipArchiveBuffer(mismatchCrc).valid, false);
  assert.equal(verifyDownloadedBuffer(mismatchCrc, { filename: "bad.zip" }).code, "CORRUPT_ZIP");

  const mismatchSize = makeZip([
    { name: "b.txt", data: "hello", method: 0, localCompressedSize: 4, localUncompressedSize: 4 },
  ]);
  assert.equal(inspectZipArchiveBuffer(mismatchSize).valid, false);
});

test("Corrupt CRC-32, truncated archives, encryption, and unsupported methods are rejected", (t) => {
  const dir = makeTempDir(t);
  const stored = makeZip([{ name: "hello.txt", data: "hello world", method: 0 }]);
  const corrupt = Buffer.from(stored);
  corrupt[30 + "hello.txt".length] ^= 0x01; // flip stored payload byte
  assert.equal(inspectZipArchiveBuffer(corrupt).valid, false);
  assert.match(inspectZipArchiveBuffer(corrupt).reason, /CRC-32/);
  const corruptVerify = verifyDownloadedBuffer(corrupt, { filename: "bad.zip" });
  assert.equal(corruptVerify.ok, false);
  assert.equal(corruptVerify.code, "CORRUPT_ZIP");

  const corruptZipPath = writeZipFile(dir, corrupt, "corrupt.zip");
  const corruptTarget = path.join(dir, "corrupt-out");
  assert.throws(
    () => extractZipSafely(corruptZipPath, corruptTarget, { pythonBin: "/nonexistent/python" }),
    (err) => err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "corrupt_member"
  );
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith(".unpack-")), false);

  for (const truncated of [
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    stored.subarray(0, stored.length - 10),
    stored.subarray(0, stored.length - 22),
  ]) {
    const inspected = inspectZipArchiveBuffer(truncated);
    assert.equal(inspected.valid, false);
    assert.equal(inspected.infraError, false);
    assert.equal(inspected.code, "CORRUPT_ZIP");
    assert.equal(verifyDownloadedBuffer(truncated, { filename: "truncated.zip" }).code, "CORRUPT_ZIP");
  }
  assert.equal(inspectZipArchiveBuffer(Buffer.alloc(0)).valid, false);
  assert.equal(verifyDownloadedBuffer(Buffer.alloc(0), { filename: "truncated.zip" }).ok, false);

  for (const flag of [0x01, 0x40]) {
    const encrypted = makeZip([{ name: "secret.txt", data: "x", method: 0, flags: flag }]);
    const inspected = inspectZipArchiveBuffer(encrypted);
    assert.equal(inspected.valid, false);
    assert.match(inspected.reason, /Encrypted/);
    const encryptedPath = writeZipFile(dir, encrypted, `encrypted-${flag}.zip`);
    assert.throws(
      () => extractZipArchiveSafely(encryptedPath, path.join(dir, `enc-${flag}`)),
      (err) => err.reason === "encrypted_archive"
    );
  }

  const bzip2 = makeZip([{ name: "data.bin", data: "data", method: 12 }]);
  const unsupported = inspectZipArchiveBuffer(bzip2);
  assert.equal(unsupported.valid, false);
  assert.match(unsupported.reason, /compression method/);
  const bzipPath = writeZipFile(dir, bzip2, "bzip2.zip");
  assert.throws(
    () => extractZipArchiveSafely(bzipPath, path.join(dir, "bzip-out")),
    (err) => err.reason === "unsupported_compression"
  );
});

test("Zip Slip, absolute paths, backslashes, NUL, and drive letters are rejected", (t) => {
  const dir = makeTempDir(t);
  const unsafeNames = [
    "../escape.txt",
    "dir/../../escape.txt",
    "/absolute.txt",
    "C:/drive.txt",
    "C:drive.txt",
    "windows\\path.txt",
    "nul\0byte.txt",
    "",
    "./",
  ];
  for (let i = 0; i < unsafeNames.length; i++) {
    const zip = makeZip([{ name: unsafeNames[i], data: "payload", method: 0 }]);
    const zipPath = writeZipFile(dir, zip, `unsafe-${i}.zip`);
    const targetDir = path.join(dir, `target-${i}`);
    assert.throws(
      () =>
        extractZipSafely(zipPath, targetDir, {
          pythonBin: "/nonexistent/python",
        }),
      (err) => err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "unsafe_member_path",
      `expected rejection for ${JSON.stringify(unsafeNames[i])}`
    );
    assert.equal(fs.existsSync(path.join(dir, "escape.txt")), false);
    assert.equal(fs.existsSync(targetDir), false);
  }
});

test("Root-level ..notes.txt is allowed while ../ traversal remains rejected", (t) => {
  const dir = makeTempDir(t);
  const zip = makeZip([{ name: "..notes.txt", data: "legit dot-prefixed name", method: 8 }]);
  const inspected = inspectZipArchiveBuffer(zip);
  assert.equal(inspected.valid, true);
  assert.equal(inspected.reason, null);

  const zipPath = writeZipFile(dir, zip, "dotdot-name.zip");
  const targetDir = path.join(dir, "dotdot-out");
  extractZipArchiveSafely(zipPath, targetDir);
  assert.equal(
    fs.readFileSync(path.join(targetDir, "..notes.txt"), "utf8"),
    "legit dot-prefixed name"
  );

  const fetchTarget = path.join(dir, "dotdot-fetch");
  const extracted = extractZipSafely(zipPath, fetchTarget, { pythonBin: "/nonexistent/python" });
  assert.deepEqual(extracted.map((file) => file.name), ["..notes.txt"]);
  assert.equal(
    fs.readFileSync(path.join(fetchTarget, "..notes.txt"), "utf8"),
    "legit dot-prefixed name"
  );

  const escapeZip = makeZip([{ name: "../escape.txt", data: "no escape", method: 0 }]);
  const escapePath = writeZipFile(dir, escapeZip, "dotdot-escape.zip");
  assert.throws(
    () =>
      extractZipSafely(escapePath, path.join(dir, "escape-out"), {
        pythonBin: "/nonexistent/python",
      }),
    (err) => err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "unsafe_member_path"
  );
  assert.equal(fs.existsSync(path.join(dir, "escape.txt")), false);
});

test("Symlink and non-regular member modes are rejected", (t) => {
  const dir = makeTempDir(t);
  const symlinkZip = makeZip([
    {
      name: "link.txt",
      data: "/etc/passwd",
      method: 0,
      externalAttr: (0o120777 << 16) >>> 0,
    },
  ]);
  const symlinkPath = writeZipFile(dir, symlinkZip, "symlink.zip");
  assert.throws(
    () => extractZipArchiveSafely(symlinkPath, path.join(dir, "symlink-out")),
    (err) => err.reason === "unsafe_member_mode"
  );
  assert.throws(
    () => extractZipSafely(symlinkPath, path.join(dir, "symlink-out-fetch")),
    (err) => err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "unsafe_member_mode"
  );

  const fifoZip = makeZip([
    {
      name: "pipe",
      data: "",
      method: 0,
      externalAttr: (0o010644 << 16) >>> 0,
    },
  ]);
  const fifoPath = writeZipFile(dir, fifoZip, "fifo.zip");
  assert.throws(
    () => extractZipArchiveSafely(fifoPath, path.join(dir, "fifo-out")),
    (err) => err.reason === "unsafe_member_mode"
  );
});

test("Duplicate members and normalized file/directory conflicts are rejected", (t) => {
  const dir = makeTempDir(t);
  const cases = [
    makeZip([
      { name: "dup.txt", data: "one", method: 0 },
      { name: "dup.txt", data: "two", method: 0 },
    ]),
    makeZip([
      { name: "a/./b.txt", data: "one", method: 0 },
      { name: "a/b.txt", data: "two", method: 0 },
    ]),
    makeZip([
      { name: "a", data: "file", method: 0 },
      { name: "a/b.txt", data: "child", method: 0 },
    ]),
    makeZip([
      { name: "a/b.txt", data: "child", method: 0 },
      { name: "a", data: "file", method: 0 },
    ]),
    makeZip([
      { name: "a/", data: "", method: 0, directory: true },
      { name: "a", data: "file", method: 0 },
    ]),
  ];
  for (let i = 0; i < cases.length; i++) {
    const zipPath = writeZipFile(dir, cases[i], `duplicate-${i}.zip`);
    const target = path.join(dir, `duplicate-out-${i}`);
    assert.throws(
      () => extractZipArchiveSafely(zipPath, target),
      (err) => ["duplicate_member", "member_path_conflict"].includes(err.reason),
      `case ${i}`
    );
    assert.equal(fs.existsSync(target), false);
  }
});

test("Zip Bomb defenses enforce declared size, entry count, and total uncompressed size", (t) => {
  const dir = makeTempDir(t);
  const expanded = Buffer.alloc(200000, 0x41);
  const bombZip = makeZip([
    {
      name: "bomb.bin",
      data: expanded,
      method: 8,
      localUncompressedSize: 16,
      cdUncompressedSize: 16,
    },
  ]);
  const bombInspect = inspectZipArchiveBuffer(bombZip);
  assert.equal(bombInspect.valid, false);
  assert.match(bombInspect.reason, /expands beyond declared or allowed size/);
  const bombPath = writeZipFile(dir, bombZip, "bomb.zip");
  assert.throws(
    () => extractZipSafely(bombPath, path.join(dir, "bomb-out"), { pythonBin: "/nonexistent/python" }),
    (err) => err.code === "ZIP_EXTRACT_ERROR" && err.details?.reason === "zip_bomb"
  );

  const manyEntries = makeZip([
    { name: "one.txt", data: "1", method: 0 },
    { name: "two.txt", data: "2", method: 0 },
    { name: "three.txt", data: "3", method: 0 },
  ]);
  assert.equal(inspectZipArchiveBuffer(manyEntries, { maxEntries: 2 }).valid, false);
  const manyPath = writeZipFile(dir, manyEntries, "many.zip");
  assert.throws(
    () => extractZipArchiveSafely(manyPath, path.join(dir, "many-out"), { maxEntries: 2 }),
    (err) => err.reason === "archive_exceeds_limits"
  );

  const large = makeZip([
    { name: "first.txt", data: "1234567890", method: 0 },
    { name: "second.txt", data: "1234567890", method: 0 },
  ]);
  assert.equal(inspectZipArchiveBuffer(large, { maxTotalUncompressedBytes: 15 }).valid, false);
  assert.equal(inspectZipArchiveBuffer(large, { maxTotalUncompressedBytes: 20 }).valid, true);
  const largePath = writeZipFile(dir, large, "large.zip");
  assert.throws(
    () => extractZipArchiveSafely(largePath, path.join(dir, "large-out"), { maxTotalUncompressedBytes: 15 }),
    (err) => err.reason === "archive_exceeds_limits"
  );
});

test("Multi-disk and malformed ZIP64 structures are rejected; valid ZIP64 is accepted", (t) => {
  const dir = makeTempDir(t);
  const multiDisk = makeZip([{ name: "a.txt", data: "x", method: 0 }], { eocdDiskNumber: 1 });
  assert.equal(inspectZipArchiveBuffer(multiDisk).valid, false);
  assert.equal(verifyDownloadedBuffer(multiDisk, { filename: "multi.zip" }).code, "CORRUPT_ZIP");

  const missingZip64 = makeZip([{ name: "a.txt", data: "x", method: 0 }], {
    eocdEntriesOnDisk: 0xffff,
    eocdTotalEntries: 0xffff,
  });
  assert.equal(inspectZipArchiveBuffer(missingZip64).valid, false);
  assert.match(inspectZipArchiveBuffer(missingZip64).reason, /ZIP64/);

  const validZip64 = makeZip([{ name: "z64.txt", data: "zip64 payload", method: 8 }], { zip64: true });
  assert.equal(inspectZipArchiveBuffer(validZip64).valid, true);
  const zip64Path = writeZipFile(dir, validZip64, "zip64.zip");
  const target = path.join(dir, "zip64-out");
  extractZipArchiveSafely(zip64Path, target);
  assert.equal(fs.readFileSync(path.join(target, "z64.txt"), "utf8"), "zip64 payload");

  const corruptLocator = Buffer.from(validZip64);
  const eocdOffset = corruptLocator.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  corruptLocator.writeUInt32LE(1, eocdOffset - 20 + 4);
  assert.equal(inspectZipArchiveBuffer(corruptLocator).valid, false);
  assert.match(inspectZipArchiveBuffer(corruptLocator).reason, /Multi-disk/);
});

test("verifyDownloadedBuffer and extractZipSafely succeed with a nonexistent pythonBin", (t) => {
  const dir = makeTempDir(t);
  const zip = makeZip([
    { name: "hello.txt", data: "from pure node", method: 8 },
    { name: "nested/info.txt", data: "nested", method: 0 },
  ]);
  const missingPython = "/nonexistent/uf-secret-python-path";

  const verify = verifyDownloadedBuffer(zip, {
    filename: "sample.zip",
    pythonBin: missingPython,
    env: {},
    runtimeConfig: {},
  });
  assert.equal(verify.ok, true);
  assert.equal(verify.code, null);
  assert.ok(!JSON.stringify(verify).includes(missingPython));
  assert.equal(inspectZipBuffer(zip, { pythonBin: missingPython, env: {}, runtimeConfig: {} }).valid, true);
  assert.equal(inspectZipBuffer(zip, { pythonBin: "bad\0py" }).valid, true);

  const corrupt = Buffer.from(zip);
  corrupt[30 + "hello.txt".length] ^= 0x01;
  const corruptVerify = verifyDownloadedBuffer(corrupt, {
    filename: "bad.zip",
    pythonBin: missingPython,
  });
  assert.equal(corruptVerify.ok, false);
  assert.equal(corruptVerify.code, "CORRUPT_ZIP");

  const zipPath = writeZipFile(dir, zip);
  const targetDir = path.join(dir, "members");
  const extracted = extractZipSafely(zipPath, targetDir, {
    pythonBin: missingPython,
    env: {},
    runtimeConfig: {},
  });
  assert.deepEqual(
    extracted.map((file) => file.name).sort(),
    ["hello.txt", "nested/info.txt"]
  );
  assert.equal(fs.readFileSync(path.join(targetDir, "hello.txt"), "utf8"), "from pure node");
  assert.equal(fs.readFileSync(path.join(targetDir, "nested/info.txt"), "utf8"), "nested");
});

test("extractZipSafely preserves non-merge behavior for an existing destination directory", (t) => {
  const dir = makeTempDir(t);
  const zip = makeZip([{ name: "new.txt", data: "new content", method: 0 }]);
  const zipPath = writeZipFile(dir, zip);
  const targetDir = path.join(dir, "existing");
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, "keep.txt"), "keep me");

  const extracted = extractZipSafely(zipPath, targetDir, { pythonBin: "/nonexistent/python" });
  assert.equal(extracted.length, 1);
  assert.ok(extracted[0].path.startsWith(targetDir + "-"));
  assert.equal(fs.readFileSync(path.join(targetDir, "keep.txt"), "utf8"), "keep me");
  assert.equal(fs.existsSync(path.join(targetDir, "new.txt")), false);
  assert.equal(fs.readFileSync(extracted[0].path, "utf8"), "new content");
});

test("CRC-32 fallback matches IEEE 802.3 and validates archives when zlib.crc32 is unavailable", () => {
  const knownCrc = 0xcbf43926; // CRC-32("123456789")
  assert.equal(crc32Reference(Buffer.from("123456789")), knownCrc);
  const goodZip = makeZip([{ name: "check.txt", data: "123456789", method: 0 }]);
  const badZip = makeZip([
    {
      name: "check.txt",
      data: "123456789",
      method: 0,
      localCrc: knownCrc ^ 0xffffffff,
      cdCrc: knownCrc ^ 0xffffffff,
    },
  ]);

  const originalCrc32 = zlib.crc32;
  try {
    zlib.crc32 = undefined;
    assert.equal(typeof zlib.crc32, "undefined");
    const good = inspectZipArchiveBuffer(goodZip);
    assert.equal(good.valid, true);
    const bad = inspectZipArchiveBuffer(badZip);
    assert.equal(bad.valid, false);
    assert.match(bad.reason, /CRC-32/);
  } finally {
    zlib.crc32 = originalCrc32;
  }
});
