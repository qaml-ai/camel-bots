import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { ObjectStore } from "../storage/index.ts";

/**
 * Files in previews (docs/discord-ui.md, "Test channel"): attachments people send the bot in its test channel, and the
 * files the bot (or its agent) attaches to its messages there. Their bytes are in the object store, their names and
 * types in `preview_files`; each is served at `<publicUrl>/preview-files/<id>`, an unguessable URL that the bot's
 * handlers (as an attachment's `url`), camelRun (a voice message to transcribe) and the panel read without signing in,
 * as Discord's CDN links are read. Only images, audio, video and plain text show in a browser; the rest download.
 */

/** One file at most (Discord's without a boost), a message's files, and how long they are kept. */
export const PREVIEW_FILE_LIMITS = Object.freeze({ bytes: 20 * 1024 * 1024, files: 10, keepDays: 7 });

export interface PreviewFile {
  id: string;
  name: string;
  contentType: string;
  size: number;
  url: string;
  /** A voice message's length. */
  voice?: { seconds: number };
}

/** What a browser may show on our origin; anything else is served as a download, as bytes. */
const SHOWN = /^(image\/(png|jpeg|gif|webp)|audio\/[\w.+-]+|video\/(mp4|webm|quicktime)|text\/plain)$/;
const ID = /^pf_[0-9a-f]{32}$/;

export class PreviewFiles {
  private readonly db: pg.Pool;
  private readonly objects: ObjectStore;
  private readonly publicUrl: string;
  constructor(options: { db: pg.Pool; objects: ObjectStore; publicUrl: string }) {
    this.db = options.db;
    this.objects = options.objects;
    this.publicUrl = options.publicUrl;
  }

  private key(bot: string, id: string) { return `preview-files/${bot}/${id}`; }
  url(id: string) { return new URL(`/preview-files/${id}`, this.publicUrl).toString(); }

  async put(bot: string, generation: number, file: { name: string; contentType?: string; data: Uint8Array; voiceSeconds?: number }): Promise<PreviewFile> {
    if (file.data.byteLength > PREVIEW_FILE_LIMITS.bytes) throw new Error(`A file is ${PREVIEW_FILE_LIMITS.bytes / 1024 / 1024} MB at most`);
    const id = `pf_${randomBytes(16).toString("hex")}`;
    const name = file.name.replace(/[\\/\u0000-\u001f]+/g, "_").slice(0, 100) || "file";
    const contentType = (file.contentType ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase().slice(0, 100) || "application/octet-stream";
    await this.objects.put(this.key(bot, id), file.data);
    await this.db.query(
      "insert into preview_files (id, bot, generation, name, content_type, size, voice_seconds) values ($1, $2, $3, $4, $5, $6, $7)",
      [id, bot, generation, name, contentType, file.data.byteLength, file.voiceSeconds ?? null]);
    return { id, name, contentType, size: file.data.byteLength, url: this.url(id), ...(file.voiceSeconds !== undefined ? { voice: { seconds: file.voiceSeconds } } : {}) };
  }

  /** Files of a bot's test data generation, by id (others left out). */
  async find(bot: string, generation: number, ids: string[]): Promise<PreviewFile[]> {
    const { rows } = await this.db.query("select id, name, content_type, size, voice_seconds from preview_files where bot = $1 and generation = $2 and id = any($3)", [bot, generation, ids]);
    const found = new Map(rows.map(row => [row.id, row]));
    return ids.flatMap(id => {
      const row = found.get(id);
      return row ? [{ id, name: row.name, contentType: row.content_type, size: row.size, url: this.url(id), ...(row.voice_seconds !== null ? { voice: { seconds: Number(row.voice_seconds) } } : {}) }] : [];
    });
  }

  /** A file by its id, with its bytes and the bot it is in; null when it's gone (or never was). */
  async read(id: string): Promise<{ bot: string; name: string; contentType: string; data: Uint8Array } | null> {
    if (!ID.test(id)) return null;
    const { rows: [row] } = await this.db.query("select bot, name, content_type from preview_files where id = $1", [id]);
    const data = row && await this.objects.get(this.key(row.bot, id));
    return row && data ? { bot: row.bot as string, name: row.name as string, contentType: row.content_type as string, data: new Uint8Array(data) } : null;
  }

  /** GET /preview-files/<id>: the file, as a browser may take it from our origin. */
  async serve(id: string): Promise<Response> {
    if (!ID.test(id)) return new Response("not found", { status: 404 });
    const { rows: [row] } = await this.db.query("select bot, name, content_type from preview_files where id = $1", [id]);
    const data = row && await this.objects.get(this.key(row.bot, id));
    if (!row || !data) return new Response("not found", { status: 404 });
    const shown = SHOWN.test(row.content_type);
    return new Response(data, {
      headers: {
        "content-type": shown ? row.content_type : "application/octet-stream",
        "content-disposition": `${shown ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
        "cross-origin-resource-policy": "cross-origin",
      },
    });
  }

  /** A reset's (its generation's), a deleted bot's (all), or those past their week. */
  async drop(bot: string, generation?: number) {
    const { rows } = await this.db.query("delete from preview_files where bot = $1 and ($2::int is null or generation = $2) returning id", [bot, generation ?? null]);
    await Promise.all(rows.map(row => this.objects.delete(this.key(bot, row.id)).catch(() => undefined)));
  }

  async sweep(limit = 200) {
    const { rows } = await this.db.query(`
      delete from preview_files where id in (select id from preview_files where created_at < now() - $1 * interval '1 day' limit $2) returning id, bot`,
      [PREVIEW_FILE_LIMITS.keepDays, limit]);
    await Promise.all(rows.map(row => this.objects.delete(this.key(row.bot, row.id)).catch(() => undefined)));
    return rows.length;
  }
}
