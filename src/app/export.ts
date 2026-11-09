import type pg from "pg";
import { zip } from "../api/zip.ts";

/** What exportBotData reads through: Dispatcher has them. */
export interface ExportSource {
  serverDatabases(bot: string): Promise<string[]>;
  exportDatabase(bot: string): Promise<ArrayBuffer>;
  exportServerDatabase(bot: string, guild: string): Promise<ArrayBuffer | null>;
}

/**
 * A bot's live data to download. One database: the SQLite file, as ever. Per-server storage (its release has
 * `storage: "server"`, or servers have databases from when it had): a zip of `shared.sqlite` and each server's
 * `servers/<guild>.sqlite`, each a consistent copy, read one after another (no moment covers them all, as no
 * transaction does).
 */
export async function exportBotData(source: ExportSource, db: { query: pg.Pool["query"] }, bot: string): Promise<{ data: ArrayBuffer; zip: boolean }> {
  const servers = await source.serverDatabases(bot);
  if (!servers.length) {
    const { rows } = await db.query("select v.manifest ->> 'storage' as storage from bot_releases r join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1", [bot]);
    if (rows[0]?.storage !== "server") return { data: await source.exportDatabase(bot), zip: false };
  }
  const files = [{ path: "shared.sqlite", content: new Uint8Array(await source.exportDatabase(bot)) }];
  for (const guild of servers) {
    const data = await source.exportServerDatabase(bot, guild);
    if (data) files.push({ path: `servers/${guild}.sqlite`, content: new Uint8Array(data) });
  }
  // The archive holds the time of the export.
  const archive = zip(files, new Date());
  return { data: archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength) as ArrayBuffer, zip: true };
}
