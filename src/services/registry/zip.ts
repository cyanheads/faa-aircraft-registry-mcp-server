/**
 * @fileoverview Minimal, dependency-free ZIP reader for the FAA Releasable
 * Aircraft Database archive. Reads the End-Of-Central-Directory record and walks
 * the central directory up front (metadata only), then inflates a single entry
 * on demand (stored or DEFLATE) with `node:zlib`.
 *
 * Inflation is deferred deliberately: the archive holds ~500 MB of decompressed
 * text across its files, so decompressing everything eagerly makes peak memory
 * scale with the *sum* of all files. Reading one entry at a time — and dropping
 * each buffer once the caller has consumed it — makes peak scale with the
 * *largest single* file instead, which is what keeps the rebuild inside a bounded
 * memory budget as the dataset grows.
 *
 * The registry archive and operator workbook use ordinary ZIP entries without
 * encryption, ZIP64 or spanning. Workbook parts require an exact path, bounded
 * decompression, and a matching size and checksum.
 * @module services/registry/zip
 */

import { crc32, inflateRawSync } from 'node:zlib';

/** Invalid ZIP structure or contents. */
export class InvalidZip extends Error {}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_FILE_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const COMPRESSION_STORED = 0;
const COMPRESSION_DEFLATE = 8;
/** `node:zlib`'s default output chunk size — below this an entry never doubles. */
const DEFAULT_INFLATE_CHUNK = 16 * 1024;

/** A parsed central-directory record — enough to inflate the entry on demand. */
interface CentralEntry {
  compressedSize: number;
  compressionMethod: number;
  crc: number;
  dosDate: number;
  localHeaderOffset: number;
  name: string;
  uncompressedSize: number;
}

/**
 * A ZIP archive opened for on-demand reading. The central directory is parsed
 * once; each entry is inflated only when {@link ZipArchive.readEntry} is called,
 * so at most one decompressed entry is resident at a time.
 */
export interface ZipArchive {
  /** Calendar date from the central directory, without reading the entry body. */
  entryDate(baseName: string): string | undefined;
  /** Stored entry names, in central-directory order (diagnostics/tests). */
  readonly entryNames: readonly string[];
  /**
   * Inflate the entry whose base name case-insensitively equals `baseName` and
   * return its decompressed bytes, or `undefined` if no such entry exists. Each
   * call inflates fresh and holds no reference to the result, so the returned
   * buffer is freed as soon as the caller drops it.
   */
  readEntry(baseName: string): Buffer | undefined;
  /** Read a unique, exact path with a byte ceiling and CRC verification. */
  readVerifiedEntry(name: string, maxBytes: number): Buffer | undefined;
}

/** Decode a DOS date without depending on the process time zone. */
function calendarDate(dosDate: number): string | undefined {
  const year = 1980 + (dosDate >> 9);
  const month = (dosDate >> 5) & 15;
  const day = dosDate & 31;
  if (month < 1 || month > 12 || day < 1 || day > 31) return;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCDate() !== day) return;
  return date.toISOString().slice(0, 10);
}

/**
 * Locate the End-Of-Central-Directory record by scanning backwards from the end
 * of the buffer (the EOCD is within the last 64 KiB + comment). Returns the
 * central-directory offset and entry count.
 */
function findEndOfCentralDirectory(buf: Buffer): { offset: number; count: number } {
  const minEocdSize = 22;
  const maxScan = Math.min(buf.length, minEocdSize + 0xffff);
  for (let i = buf.length - minEocdSize; i >= buf.length - maxScan && i >= 0; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) {
      const count = buf.readUInt16LE(i + 10);
      const offset = buf.readUInt32LE(i + 16);
      return { offset, count };
    }
  }
  throw new InvalidZip(
    'ZIP end-of-central-directory record not found — archive is corrupt or not a ZIP.',
  );
}

/** Inflate one central-directory entry from its local header. */
function inflateEntry(buf: Buffer, entry: CentralEntry, maxOutputLength?: number): Buffer {
  // The local header's own name/extra lengths can differ from the central one,
  // so resolve them here to find where the compressed data actually starts.
  if (buf.readUInt32LE(entry.localHeaderOffset) !== LOCAL_FILE_SIGNATURE) {
    throw new InvalidZip(`ZIP local file header for "${entry.name}" has an invalid signature.`);
  }
  const localNameLength = buf.readUInt16LE(entry.localHeaderOffset + 26);
  const localExtraLength = buf.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLength + localExtraLength;
  const compressed = buf.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.compressionMethod === COMPRESSION_STORED) return Buffer.from(compressed);
  if (entry.compressionMethod === COMPRESSION_DEFLATE) {
    // Size zlib's output chunk to the known uncompressed length for large entries
    // so it inflates in a single allocation. Its default chunked growth holds the
    // old and new buffers across each doubling — transiently ~2× the final size
    // for a big entry, the single biggest RSS spike in the rebuild. Entries that
    // fit the default chunk never double, so leave them on the default path.
    const presize = entry.uncompressedSize > DEFAULT_INFLATE_CHUNK;
    return inflateRawSync(compressed, {
      ...(presize && { chunkSize: entry.uncompressedSize }),
      ...(maxOutputLength !== undefined && { maxOutputLength }),
    });
  }
  throw new InvalidZip(
    `ZIP entry "${entry.name}" uses unsupported compression method ${entry.compressionMethod}.`,
  );
}

/**
 * Parse a ZIP archive buffer's central directory and return a handle that
 * inflates entries lazily. The buffer is retained (compressed — a fraction of
 * the decompressed size) for the archive's lifetime; individual entries are
 * decompressed only when read.
 */
export function openZipArchive(buf: Buffer): ZipArchive {
  const { offset, count } = findEndOfCentralDirectory(buf);
  const directory: CentralEntry[] = [];
  let cursor = offset;

  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(cursor) !== CENTRAL_FILE_SIGNATURE) {
      throw new InvalidZip(`ZIP central-directory entry ${i} has an invalid signature.`);
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLength = buf.readUInt16LE(cursor + 28);
    const extraFieldLength = buf.readUInt16LE(cursor + 30);
    const commentLength = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.toString('utf8', cursor + 46, cursor + 46 + fileNameLength);

    directory.push({
      name,
      compressionMethod,
      crc: buf.readUInt32LE(cursor + 16),
      dosDate: buf.readUInt16LE(cursor + 14),
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor += 46 + fileNameLength + extraFieldLength + commentLength;
  }

  function findEntry(baseName: string): CentralEntry | undefined {
    const target = baseName.toLowerCase();
    return directory.find(
      (entry) => entry.name.slice(entry.name.lastIndexOf('/') + 1).toLowerCase() === target,
    );
  }
  return {
    entryNames: directory.map((e) => e.name),
    entryDate(baseName) {
      const entry = findEntry(baseName);
      return entry ? calendarDate(entry.dosDate) : undefined;
    },
    readEntry(baseName) {
      const entry = findEntry(baseName);
      return entry ? inflateEntry(buf, entry) : undefined;
    },
    readVerifiedEntry(name, maxBytes) {
      const matches = directory.filter((entry) => entry.name === name);
      const entry = matches[0];
      if (!entry) return;
      if (
        matches.length !== 1 ||
        entry.uncompressedSize > maxBytes ||
        entry.compressedSize > buf.length
      ) {
        throw new InvalidZip('Invalid workbook part.');
      }
      const data = inflateEntry(buf, entry, maxBytes);
      if (data.length !== entry.uncompressedSize || crc32(data) !== entry.crc) {
        throw new InvalidZip('Workbook part failed its integrity check.');
      }
      return data;
    },
  };
}
