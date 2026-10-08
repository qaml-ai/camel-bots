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
