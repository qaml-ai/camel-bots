import type pg from "pg";
import { ZipTooLarge, zipStored } from "../api/zip.ts";

/** What exportBotData reads through: Dispatcher has them. */
export interface ExportSource {
  serverDatabases(bot: string): Promise<string[]>;
  exportDatabase(bot: string): Promise<ArrayBuffer>;
  exportServerDatabase(bot: string, guild: string): Promise<ArrayBuffer | null>;
}

/**
 * The most a per-server export holds, all its databases together: 16 GiB, 40 servers each at the 400 MiB a database may
 * be (a bot in 36 servers, the most today, is 14.4 GiB at the very most). The archive is streamed with one database in
 * memory at a time, so this bounds how long a download runs, not memory.
 */
export const EXPORT_MAX_BYTES = 16 * 1024 ** 3;

/** The bot's databases are together past EXPORT_MAX_BYTES (`maxBytes`). */
export class ExportTooLarge extends Error {
  constructor(maxBytes: number) { super(`This bot's data is more than ${Math.round(maxBytes / 1024 ** 3)} GB, too much to download as one file`); }
}

/**
 * A bot's live data to download. One database: the SQLite file, as ever. Per-server storage (its release has
 * `storage: "server"`, or servers have databases from when it had): a zip of `shared.sqlite` and each server's
 * `servers/<guild>.sqlite`, each a consistent copy, read one after another (no moment covers them all, as no
 * transaction does) and streamed as it is read: stored, not compressed, one database in memory at a time.
 *
 * Too much to send (ExportTooLarge) is said before anything is: by the databases' last snapshots' sizes, which is what
 * is known without reading them. One that grew past the limit since stops the stream instead (the download fails).
 */
const LOGICAL_SQL_DUMP_PREFIX = new TextEncoder().encode("-- camel-bots logical SQLite export\n");

export function isLogicalSqlDump(buf: ArrayBuffer | Uint8Array): boolean {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength < LOGICAL_SQL_DUMP_PREFIX.byteLength) return false;
  for (let i = 0; i < LOGICAL_SQL_DUMP_PREFIX.byteLength; i++) {
    if (bytes[i] !== LOGICAL_SQL_DUMP_PREFIX[i]) return false;
  }
  return true;
}

export async function exportBotData(source: ExportSource, db: { query: pg.Pool["query"] }, bot: string, options: { maxBytes?: number } = {}): Promise<{ data: ArrayBuffer | ReadableStream<Uint8Array>; zip: boolean; sql?: boolean }> {
  const maxBytes = options.maxBytes ?? EXPORT_MAX_BYTES;
  const servers = await source.serverDatabases(bot);
  if (!servers.length) {
    const { rows } = await db.query("select v.manifest ->> 'storage' as storage from bot_releases r join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1", [bot]);
    if (rows[0]?.storage !== "server") {
      const data = await source.exportDatabase(bot);
      return { data, zip: false, sql: isLogicalSqlDump(data) };
    }
  }
  const { rows: [known] } = await db.query("select coalesce(sum(bytes), 0)::float8 as bytes from bot_snapshots where bot = any($1::text[])", [[bot, ...servers.map(guild => `${bot}--g${guild}`)]]);
  if (Number(known.bytes) > maxBytes) throw new ExportTooLarge(maxBytes);
  // The shared database is read before the answer starts, so not being able to read the bot's data at all is an error
  // as before, not a broken download.
  const shared = new Uint8Array(await source.exportDatabase(bot));
  const ext = isLogicalSqlDump(shared) ? "sql" : "sqlite";
  async function* files() {
    yield { path: `shared.${ext}`, content: shared };
    for (const guild of servers) {
      const data = await source.exportServerDatabase(bot, guild);
      if (data) yield { path: `servers/${guild}.${isLogicalSqlDump(data) ? "sql" : "sqlite"}`, content: new Uint8Array(data) };
    }
  }
  // The archive holds the time of the export.
  const archive = zipStored(files(), { modified: new Date(), maxBytes });
  return {
    zip: true,
    data: new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await archive.next();
          if (next.done) controller.close(); else controller.enqueue(next.value);
        } catch (error) {
          console.error(JSON.stringify({ type: "export_failed", bot, error: error instanceof ZipTooLarge ? "too large" : (error as Error).message }));
          controller.error(error);
        }
      },
      async cancel() { await archive.return(); },
    }, { highWaterMark: 0 }),
  };
}
