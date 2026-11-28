// A bot's data to download (src/app/export.ts) and the streamed archive it is sent in (zipStored, src/api/zip.ts): one
// database stays its file; several are a stored zip, read and sent one at a time, zip64 past 4 GiB, with a limit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { ZipTooLarge, zipStored } from "../src/api/zip.ts";
import { EXPORT_MAX_BYTES, ExportTooLarge, exportBotData, type ExportSource } from "../src/app/export.ts";

const gathered = async (parts: AsyncIterable<Uint8Array>) => { const all: Uint8Array[] = []; for await (const part of parts) all.push(part); return Buffer.concat(all); };
async function* each<T>(items: T[]) { yield* items; }

/** A zip's files by path, read as an unzipper does: from the end, through the (zip64) central directory, checksums checked. */
function unzip(archive: Buffer): { files: Record<string, Buffer>; zip64: boolean } {
  const end = archive.length - 22;
  assert.equal(archive.readUInt32LE(end), 0x06054b50);
  let count = archive.readUInt16LE(end + 10), at = archive.readUInt32LE(end + 16);
  const zip64 = at === 0xffffffff || count === 0xffff;
  if (zip64) {
    assert.equal(archive.readUInt32LE(end - 20), 0x07064b50, "the zip64 locator");
    const record = Number(archive.readBigUInt64LE(end - 12));
    assert.equal(archive.readUInt32LE(record), 0x06064b50);
    count = Number(archive.readBigUInt64LE(record + 32));
    at = Number(archive.readBigUInt64LE(record + 48));
    assert.equal(at + Number(archive.readBigUInt64LE(record + 40)), record, "the directory ends where its zip64 record starts");
  }
  const files: Record<string, Buffer> = {};
  for (let i = 0; i < count; i++) {
    assert.equal(archive.readUInt32LE(at), 0x02014b50);
    const [method, crc, size, nameLength, extraLength] = [archive.readUInt16LE(at + 10), archive.readUInt32LE(at + 16), archive.readUInt32LE(at + 24), archive.readUInt16LE(at + 28), archive.readUInt16LE(at + 30)];
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString();
    let offset = archive.readUInt32LE(at + 42);
    if (offset === 0xffffffff) {
      assert.deepEqual([archive.readUInt16LE(at + 46 + nameLength), archive.readUInt16LE(at + 48 + nameLength)], [1, 8]);
      offset = Number(archive.readBigUInt64LE(at + 50 + nameLength));
    }
    assert.equal(method, 0, "stored");
    assert.equal(archive.readUInt32LE(offset), 0x04034b50);
    const start = offset + 30 + archive.readUInt16LE(offset + 26) + archive.readUInt16LE(offset + 28);
    files[name] = archive.subarray(start, start + size);
    assert.equal(crc32(files[name]), crc, name);
    at += 46 + nameLength + extraLength;
  }
  return { files, zip64 };
}

/** The system's unzip agrees, where there is one. */
function unzipTests(archive: Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "zip-test-"));
  try {
    writeFileSync(join(dir, "a.zip"), archive);
    const ran = spawnSync("unzip", ["-t", join(dir, "a.zip")], { encoding: "utf8" });
    if (ran.error) return;
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("zipStored: files stored as they are, in pieces; zip64 once offsets pass 4 GiB; stopped at its limit", async () => {
  const files = [{ path: "shared.sqlite", content: randomBytes(3 * 1024 * 1024 + 17) }, { path: "servers/100000000000000001.sqlite", content: randomBytes(70_000) }, { path: "servers/empty.sqlite", content: new Uint8Array() }];
  const plain = await gathered(zipStored(each(files), { modified: new Date(Date.UTC(2026, 10, 9, 12)) }));
  const read = unzip(plain);
  assert.equal(read.zip64, false);
  assert.deepEqual(Object.keys(read.files), files.map(file => file.path));
  for (const file of files) assert.ok(read.files[file.path].equals(file.content), file.path);
  assert.equal(plain.length, files.reduce((sum, file) => sum + file.content.length + 30 + 46 + 2 * Buffer.byteLength(file.path), 22), "nothing is compressed");
  unzipTests(plain);
  // No piece is larger than 1 MiB: a reader is never handed a whole database at once.
  let largest = 0;
  for await (const part of zipStored(each(files))) largest = Math.max(largest, part.length);
  assert.equal(largest, 1024 * 1024);
  // The zip64 form, as past 4 GiB (here from the first byte on): a reader finds every file through it.
  const big = await gathered(zipStored(each(files), { zip64From: 1 }));
  const far = unzip(big);
  assert.equal(far.zip64, true);
  for (const file of files) assert.ok(far.files[file.path].equals(file.content), file.path);
  unzipTests(big);
  // Past the limit: it stops before the file that would pass it, having asked for no file after.
  const asked: string[] = [];
  async function* counted() { for (const file of files) { asked.push(file.path); yield file; } }
  await assert.rejects(gathered(zipStored(counted(), { maxBytes: 3 * 1024 * 1024 + 20 })), ZipTooLarge);
  assert.deepEqual(asked, files.slice(0, 2).map(file => file.path));
});

test("exportBotData: one database is its file; several are streamed one at a time; too much is refused before anything is sent", async () => {
  const data = { "": randomBytes(2 * 1024 * 1024), a: randomBytes(1024 * 1024 + 5), b: randomBytes(9) };
  const calls: string[] = [];
  const source = (servers: string[]): ExportSource => ({
    serverDatabases: async () => servers,
    exportDatabase: async () => { calls.push("shared"); return data[""].buffer.slice(data[""].byteOffset, data[""].byteOffset + data[""].length) as ArrayBuffer; },
    exportServerDatabase: async (_bot, guild) => { calls.push(guild); const copy = data[guild as "a" | "b"]; return copy ? copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.length) as ArrayBuffer : null; },
  });
  const db = (storage: string | null, snapshots = 0) => ({ query: (async (sql: string) => ({ rows: /bot_snapshots/.test(sql) ? [{ bytes: snapshots }] : storage ? [{ storage }] : [] })) as never });

  // One database, released or not: the file itself.
  for (const storage of [null, "bot"]) {
    const one = await exportBotData(source([]), db(storage), "bot");
    assert.equal(one.zip, false);
    assert.ok(one.data instanceof ArrayBuffer && Buffer.from(one.data).equals(data[""]));
  }
  // Per-server storage with no server yet: a zip of the shared database alone.
  const alone = await exportBotData(source([]), db("server"), "bot");
  assert.equal(alone.zip, true);
  assert.deepEqual(Object.keys(unzip(Buffer.from(await new Response(alone.data).arrayBuffer())).files), ["shared.sqlite"]);

  // Servers: each is read only when the one before it has been taken (one in memory at a time); a missing one is left out.
  calls.length = 0;
  const several = await exportBotData(source(["a", "gone", "b"]), db("bot"), "bot");
  assert.ok(several.zip && several.data instanceof ReadableStream);
  assert.deepEqual(calls, ["shared"], "nothing but the shared database is read before the download is");
  const reader = several.data.getReader(), parts: Uint8Array[] = [];
  let taken = 0;
  while (taken < data[""].length) { const next = await reader.read(); assert.equal(next.done, false); parts.push(next.value!); taken += next.value!.length; }
  assert.deepEqual(calls, ["shared"], "the first server isn't read while the shared database is still being taken");
  for (;;) { const next = await reader.read(); if (next.done) break; parts.push(next.value); }
  assert.deepEqual(calls, ["shared", "a", "gone", "b"]);
  const { files } = unzip(Buffer.concat(parts));
  assert.deepEqual(Object.keys(files), ["shared.sqlite", "servers/a.sqlite", "servers/b.sqlite"]);
  assert.ok(files["shared.sqlite"].equals(data[""]) && files["servers/a.sqlite"].equals(data.a) && files["servers/b.sqlite"].equals(data.b));

  // A reader that goes away stops the reading.
  calls.length = 0;
  const left = await exportBotData(source(["a", "b"]), db("server"), "bot");
  const leaving = (left.data as ReadableStream<Uint8Array>).getReader();
  await leaving.read();
  await leaving.cancel();
  assert.deepEqual(calls, ["shared"]);

  // Too much, by what the snapshots say: refused before any database is read. 36 servers of 400 MiB are well within it.
  assert.ok(EXPORT_MAX_BYTES >= 37 * 400 * 1024 * 1024);
  calls.length = 0;
  await assert.rejects(exportBotData(source(["a"]), db("server", EXPORT_MAX_BYTES + 1), "bot"), (error: Error) => error instanceof ExportTooLarge && /more than 16 GB, too much to download as one file/.test(error.message));
  assert.deepEqual(calls, []);
  assert.equal((await exportBotData(source(["a"]), db("server", EXPORT_MAX_BYTES), "bot")).zip, true);
  // Grown past it since its snapshots: the download breaks off instead of ending as if whole.
  const grown = await exportBotData(source(["a", "b"]), db("server"), "bot", { maxBytes: data[""].length + 10 });
  await assert.rejects(new Response(grown.data).arrayBuffer());

  // Logical SQL dumps (Cloudflare Workers fallback) are flagged as sql=true and use .sql inside zip archives.
  const sqlBytes = new TextEncoder().encode("-- camel-bots logical SQLite export\nBEGIN TRANSACTION;\nCOMMIT;\n");
  const sqlBuf = sqlBytes.buffer.slice(sqlBytes.byteOffset, sqlBytes.byteOffset + sqlBytes.byteLength) as ArrayBuffer;
  const sqlSource = (servers: string[]): ExportSource => ({
    serverDatabases: async () => servers,
    exportDatabase: async () => sqlBuf.slice(0),
    exportServerDatabase: async () => sqlBuf.slice(0),
  });
  const oneSql = await exportBotData(sqlSource([]), db("bot"), "bot");
  assert.equal(oneSql.zip, false);
  assert.equal(oneSql.sql, true);
  const zipSql = await exportBotData(sqlSource(["g1"]), db("server"), "bot");
  assert.equal(zipSql.zip, true);
  assert.deepEqual(Object.keys(unzip(Buffer.from(await new Response(zipSql.data).arrayBuffer())).files), ["shared.sql", "servers/g1.sql"]);
});
