import { createHash } from "node:crypto";
import type { Db } from "../db.ts";
import { isTemplatePath } from "./assemble.ts";

export interface TemplateCopy {
  path: string;
  hash: string;
  version: number;
  copied_at: Date;
}

/** SHA-256 of the exact UTF-8 content copied into a bot. */
export const fileHash = (content: string): string => createHash("sha256").update(content, "utf8").digest("hex");

/**
 * Record only verbatim template files that were written, including a write that stopped partway through: a module's
 * code (lib/<id>/…) and its dashboard page (ui/<id>.tsx), never bot.ts or NOTES.md. `writes` holds template files only
 * (a use_template plan, or the template paths an update changed), so a page here is a module's and not the bot's own.
 */
export async function recordCopies(db: Pick<Db, "query">, bot: string, writes: Readonly<Record<string, string>>, written: readonly string[], version: number): Promise<void> {
  const paths = [...new Set(written)].filter(path => isTemplatePath(path) && Object.hasOwn(writes, path));
  if (!paths.length) return;
  await db.query(`
    insert into bot_template_files (bot, path, hash, version)
    select $1, path, hash, $4 from unnest($2::text[], $3::text[]) as files(path, hash)
    on conflict (bot, path) do update set hash = excluded.hash, version = excluded.version, copied_at = now()`,
    [bot, paths, paths.map(path => fileHash(writes[path]!)), version]);
}

/** The originals a bot received, kept when its builder later edits the files. */
export async function readCopies(db: Db, bot: string): Promise<TemplateCopy[]> {
  return (await db.query<TemplateCopy>("select path, hash, version, copied_at from bot_template_files where bot = $1 order by path", [bot])).rows;
}
