import { crc32, deflateRawSync } from "node:zlib";

/**
 * A zip archive of text files, each deflated (stored when that is no smaller): enough for a version's sources, with no
 * dependency. Every file gets the time `modified` (UTC; the format's earliest, 1980-01-01, by default), so the same
 * files make the same archive.
 */
export function zip(files: Array<{ path: string; content: string | Uint8Array }>, modified = new Date(Date.UTC(1980, 0, 1))): Buffer {
  const at = modified.getUTCFullYear() < 1980 ? new Date(Date.UTC(1980, 0, 1)) : modified;
  const time = (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1);
  const date = ((at.getUTCFullYear() - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate();
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.path, "utf8");
    const data = Buffer.from(file.content);
    const deflated = deflateRawSync(data);
    const [method, body] = deflated.length < data.length ? [8, deflated] : [0, data];
    const crc = crc32(data);
    // Version 2.0, UTF-8 names (bit 11), the method, the time and date, the sizes.
    const common = (header: Buffer, start: number) => {
      header.writeUInt16LE(20, start);
      header.writeUInt16LE(0x0800, start + 2);
      header.writeUInt16LE(method, start + 4);
      header.writeUInt16LE(time, start + 6);
      header.writeUInt16LE(date, start + 8);
      header.writeUInt32LE(crc, start + 10);
      header.writeUInt32LE(body.length, start + 14);
      header.writeUInt32LE(data.length, start + 18);
      header.writeUInt16LE(name.length, start + 22);
    };
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    common(local, 4);
    parts.push(local, name, body);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    common(entry, 6);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** A stored archive would pass `maxBytes` (zipStored). */
export class ZipTooLarge extends Error {}

const yielded = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * A zip archive of large files as a stream, for a download too big to hold in memory: each file is stored as it is (no
 * compression, so nothing is deflated on the main thread; its checksum is taken in pieces, yielding between them) and
 * written in pieces as the reader takes them. One file is in memory at a time: `files` is asked for the next only once
 * the last was written. Past 4 GiB or 65,535 files the archive is zip64 (offsets only: a file itself is under 4 GiB).
 * `maxBytes` stops it (ZipTooLarge) before a file that would take the files' bytes past it. `zip64From` is for tests.
 */
export async function* zipStored(files: AsyncIterable<{ path: string; content: Uint8Array }>, options: { modified?: Date; maxBytes?: number; zip64From?: number } = {}): AsyncGenerator<Uint8Array, void, undefined> {
  const { modified = new Date(Date.UTC(1980, 0, 1)), maxBytes = Infinity, zip64From = 0xffffffff } = options;
  const at = modified.getUTCFullYear() < 1980 ? new Date(Date.UTC(1980, 0, 1)) : modified;
  const time = (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1);
  const date = ((at.getUTCFullYear() - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate();
  const PIECE = 1024 * 1024;
  const entries: Array<{ name: Buffer; crc: number; size: number; offset: number }> = [];
  let offset = 0, held = 0;
  for await (const file of files) {
    const name = Buffer.from(file.path, "utf8"), size = file.content.byteLength;
    if (size >= 0xffffffff) throw new Error(`${file.path} is too large to archive`);
    if (held + size > maxBytes) throw new ZipTooLarge(`The archive would pass ${maxBytes} bytes`);
    held += size;
    let crc = 0;
    for (let from = 0; from < size; from += 8 * PIECE) {
      crc = crc32(file.content.subarray(from, from + 8 * PIECE), crc);
      await yielded();
    }
    // Version 2.0, UTF-8 names (bit 11), stored, the time and date, the checksum and the size twice.
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(size, 18); local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26); name.copy(local, 30);
    yield local;
    for (let from = 0; from < size; from += PIECE) yield file.content.subarray(from, from + PIECE);
    entries.push({ name, crc, size, offset });
    offset += local.length + size;
  }
  let directory = 0;
  for (const entry of entries) {
    const far = entry.offset >= zip64From;
    const record = Buffer.alloc(46 + entry.name.length + (far ? 12 : 0));
    record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(far ? 45 : 20, 4); record.writeUInt16LE(far ? 45 : 20, 6); record.writeUInt16LE(0x0800, 8); record.writeUInt16LE(0, 10);
    record.writeUInt16LE(time, 12); record.writeUInt16LE(date, 14); record.writeUInt32LE(entry.crc, 16); record.writeUInt32LE(entry.size, 20); record.writeUInt32LE(entry.size, 24);
    record.writeUInt16LE(entry.name.length, 28); record.writeUInt16LE(far ? 12 : 0, 30);
    record.writeUInt32LE(far ? 0xffffffff : entry.offset, 42); entry.name.copy(record, 46);
    // The zip64 extra field: the offset alone, the one value that didn't fit.
    if (far) { const extra = 46 + entry.name.length; record.writeUInt16LE(0x0001, extra); record.writeUInt16LE(8, extra + 2); record.writeBigUInt64LE(BigInt(entry.offset), extra + 4); }
    directory += record.length;
    yield record;
  }
  const big = offset >= zip64From || directory >= zip64From || entries.length >= 0xffff;
  if (big) {
    const end64 = Buffer.alloc(56 + 20);
    end64.writeUInt32LE(0x06064b50, 0); end64.writeBigUInt64LE(44n, 4); end64.writeUInt16LE(45, 12); end64.writeUInt16LE(45, 14);
    end64.writeBigUInt64LE(BigInt(entries.length), 24); end64.writeBigUInt64LE(BigInt(entries.length), 32);
    end64.writeBigUInt64LE(BigInt(directory), 40); end64.writeBigUInt64LE(BigInt(offset), 48);
    // Its locator: where that record is, in an archive of one part.
    end64.writeUInt32LE(0x07064b50, 56); end64.writeBigUInt64LE(BigInt(offset + directory), 64); end64.writeUInt32LE(1, 72);
    yield end64;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Math.min(entries.length, 0xffff), 8); end.writeUInt16LE(Math.min(entries.length, 0xffff), 10);
  end.writeUInt32LE(big ? 0xffffffff : directory, 12); end.writeUInt32LE(big ? 0xffffffff : offset, 16);
  yield end;
}
