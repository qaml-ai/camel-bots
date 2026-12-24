import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { ClientLimit } from "../api/client-limit.ts";
import { ApiError } from "../api/http.ts";
import { workedBy } from "../api/sharing.ts";
import { limitHit } from "../ops/limit-hits.ts";
import type { ObjectStore } from "../storage/index.ts";

/**
 * Files in previews (docs/discord-ui.md, "Test channel"): attachments people send the bot in its test channel, and the
 * files the bot (or its agent) attaches to its messages there. Their bytes are in the object store, their names and
 * types in `preview_files`. Each is served at `<publicUrl>/preview-files/<id>`, to two kinds of reader only:
 * - a signed link (`?ex=<unix seconds>&hm=<signature>`, made by `url`) works for `linkSeconds`, an hour, for anyone:
 *   what the bot's handlers get as an attachment's `url`, and what camelRun fetches (a voice message to transcribe, a
 *   picture for ctx.ai). Discord's own attachment links expire too, after a day.
 * - without one (an old link, or one past its hour), the bot's owner and editors, signed in: the test channel in the
 *   web app shows files by the link it kept, with the session cookie.
 * Anyone else gets a 404, so the links don't make bots.camelai.com a file host. Only the owner and editors see a file
 * in their browser, and only images, audio, video and plain text; by a signed link alone every file downloads, and
 * no other site may embed it. Nothing runs as a page on our origin (nosniff, a sandbox CSP). A file past its week is
 * never served or signed again, swept or not. A person's bots keep `keptBytes` and `keptFiles` at most, and take
 * `perMinute` new ones a minute on a node.
 */

/**
 * One file at most (Discord's without a boost), a message's files, how long they are kept, how long a signed link
 * works, what a person's bots keep at most together (bytes and files), and how many new ones they take a minute.
 * Measured 2026-11-12: the most one person kept was 252 MB in 450 files, and the most in one minute 58 files.
 */
export const PREVIEW_FILE_LIMITS = Object.freeze({ bytes: 20 * 1024 * 1024, files: 10, keepDays: 7, linkSeconds: 3600, keptBytes: 1024 * 1024 * 1024, keptFiles: 5000, perMinute: 100 });
type PreviewFileLimits = Record<keyof typeof PREVIEW_FILE_LIMITS, number>;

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
/** A file's id in one of our links (signed or not). */
const LINKED = /\/preview-files\/(pf_[0-9a-f]{32})(?:[?#]|$)/;

/** SQL for a file within its week (`days`: keepDays' parameter), swept or not yet. */
const kept = (days: string, file = "") => `${file}created_at > now() - ${days} * interval '1 day'`;

const refused = (status: number, text: string) => new Response(text, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });

export class PreviewFiles {
  private readonly db: pg.Pool;
  private readonly objects: ObjectStore;
  private readonly publicUrl: string;
  private readonly signing: Buffer;
  private readonly limits: PreviewFileLimits;
  private readonly perMinute: ClientLimit;
  /** `secret`: SESSION_SECRET, which links are signed with a key derived from. `limits`: tests' smaller ones. */
  constructor(options: { db: pg.Pool; objects: ObjectStore; publicUrl: string; secret: string; limits?: Partial<PreviewFileLimits> }) {
    this.db = options.db;
    this.objects = options.objects;
    this.publicUrl = options.publicUrl;
    this.signing = createHash("sha256").update(`camel-bots preview files\0${options.secret}`).digest();
    this.limits = { ...PREVIEW_FILE_LIMITS, ...options.limits };
    this.perMinute = new ClientLimit(this.limits.perMinute);
  }

  private key(bot: string, id: string) { return `preview-files/${bot}/${id}`; }
  private sign(id: string, expires: number) { return createHmac("sha256", this.signing).update(`${id}.${expires}`).digest("base64url"); }

  /** A file's signed link, working for `linkSeconds` from `now`. */
  url(id: string, now = Date.now()) {
    const expires = Math.floor(now / 1000) + this.limits.linkSeconds;
    const url = new URL(`/preview-files/${id}`, this.publicUrl);
    url.search = new URLSearchParams({ ex: String(expires), hm: this.sign(id, expires) }).toString();
    return url.toString();
  }

  /** Serve our own GETs without a Worker subrequest. Bots have no browser session, so require a signed link. */
  localGet(url: URL) {
    if (url.origin !== new URL(this.publicUrl).origin || !url.pathname.startsWith("/preview-files/")) return undefined;
    return this.serve(url.pathname.slice("/preview-files/".length), url.searchParams, async () => null);
  }

  /** One of our links (an old or expired one too) signed again from now; any other URL as it is. */
  fresh(url: string, now = Date.now()) {
    let ours = false;
    try { ours = new URL(url).origin === new URL(this.publicUrl).origin; } catch { /* not a URL */ }
    const id = ours ? LINKED.exec(url)?.[1] : undefined;
    return id ? this.url(id, now) : url;
  }

  /** Whether `search` signs `id`: "ok" while it works, "expired" after, "no" when it doesn't sign it. */
  private signed(id: string, search: URLSearchParams, now: number): "ok" | "expired" | "no" {
    const ex = search.get("ex"), hm = search.get("hm");
    if (!ex || !hm || !/^\d{1,12}$/.test(ex)) return "no";
    const given = Buffer.from(hm), expected = Buffer.from(this.sign(id, Number(ex)));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "no";
    return Number(ex) * 1000 > now ? "ok" : "expired";
  }

  /**
   * Room for a new file of `bytes` among the files of `bot`'s owner's bots: refused (429) past `perMinute` new files a
   * minute on this node, or past `keptBytes` or `keptFiles` kept. Files go after a week, and a reset of a bot's test
   * data drops its own. Uploads at the same moment may each pass before any is written: by a few files at most.
   */
  private async room(bot: string, bytes: number) {
    const { rows: [row] } = await this.db.query<{ owner: string; kept: string; files: number }>(`
      select b.owner, coalesce(k.kept, 0)::bigint as kept, coalesce(k.files, 0)::int as files
      from app_bots b left join lateral (
        select sum(f.size) as kept, count(*) as files from preview_files f join app_bots o on o.bot = f.bot where o.owner = b.owner
      ) k on true
      where b.bot = $1`, [bot]);
    if (!row) throw new ApiError(404, "not_found", "No such bot");
    if (!this.perMinute.take(row.owner)) {
      limitHit("preview_files_per_minute", bot, row.owner, this.limits.perMinute);
      throw new ApiError(429, "rate_limited", "Too many files at once. Try again in a minute.", undefined, ClientLimit.retryAfter());
    }
    if (Number(row.kept) + bytes > this.limits.keptBytes || row.files + 1 > this.limits.keptFiles) {
      const bytesFull = Number(row.kept) + bytes > this.limits.keptBytes;
      limitHit(bytesFull ? "preview_files_kept_bytes" : "preview_files_kept_files", bot, row.owner, bytesFull ? this.limits.keptBytes : this.limits.keptFiles);
      const most = bytesFull ? `${sizeText(this.limits.keptBytes)} of files` : `${this.limits.keptFiles.toLocaleString("en-US")} files`;
      throw new ApiError(429, "files_full", `Test channels keep ${most} a person, and this bot's owner has that many. Files go after a week. Resetting a bot's test data clears its files now.`);
    }
  }

  async put(bot: string, generation: number, file: { name: string; contentType?: string; data: Uint8Array; voiceSeconds?: number }): Promise<PreviewFile> {
    if (file.data.byteLength > PREVIEW_FILE_LIMITS.bytes) throw new Error(`A file is ${PREVIEW_FILE_LIMITS.bytes / 1024 / 1024} MB at most`);
    await this.room(bot, file.data.byteLength);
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
    const { rows } = await this.db.query(`select id, name, content_type, size, voice_seconds from preview_files where bot = $1 and generation = $2 and id = any($3) and ${kept("$4")}`, [bot, generation, ids, this.limits.keepDays]);
    const found = new Map(rows.map(row => [row.id, row]));
    return ids.flatMap(id => {
      const row = found.get(id);
      return row ? [{ id, name: row.name, contentType: row.content_type, size: row.size, url: this.url(id), ...(row.voice_seconds !== null ? { voice: { seconds: Number(row.voice_seconds) } } : {}) }] : [];
    });
  }

  /** A file by its id, with its bytes and the bot it is in; null when it's gone (or never was). */
  async read(id: string): Promise<{ bot: string; name: string; contentType: string; data: Uint8Array } | null> {
    if (!ID.test(id)) return null;
    const { rows: [row] } = await this.db.query(`select bot, name, content_type from preview_files where id = $1 and ${kept("$2")}`, [id, this.limits.keepDays]);
    const data = row && await this.objects.get(this.key(row.bot, id));
    return row && data ? { bot: row.bot as string, name: row.name as string, contentType: row.content_type as string, data: new Uint8Array(data) } : null;
  }

  /**
   * GET /preview-files/<id>: the file for a signed link that still works, or for `viewer` (who is signed in: no
   * database read without a session cookie) when they may work on its bot. Anyone else: 404, or 403 for a link of ours
   * past its hour. A browser shows it (inline) only to the owner and editors; by the link alone it downloads.
   */
  async serve(id: string, search: URLSearchParams, viewer: () => Promise<string | null>, now = Date.now()): Promise<Response> {
    if (!ID.test(id)) return refused(404, "not found");
    const signed = this.signed(id, search, now);
    const user = await viewer();
    const gone = () => signed === "expired" ? refused(403, "This link has expired: links to test-channel files work for an hour.") : refused(404, "not found");
    if (signed !== "ok" && !user) return gone();
    const { rows: [row] } = await this.db.query(
      `select f.bot, f.name, f.content_type, ${user ? workedBy("b", "$3") : "false"} as theirs
       from preview_files f join app_bots b on b.bot = f.bot where f.id = $1 and ${kept("$2", "f.")}`,
      user ? [id, this.limits.keepDays, user] : [id, this.limits.keepDays]);
    if (!row || (signed !== "ok" && !row.theirs)) return gone();
    const data = await this.objects.get(this.key(row.bot, id));
    if (!data) return refused(404, "not found");
    const shown = SHOWN.test(row.content_type);
    return new Response(data as Uint8Array<ArrayBuffer>, {
      headers: {
        // Its type stays, for the bot and camelRun; a page's is never served.
        "content-type": shown ? row.content_type : "application/octet-stream",
        "content-disposition": `${shown && row.theirs ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
        "cache-control": "private, max-age=3600",
        "vary": "cookie",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
        "cross-origin-resource-policy": "same-site",
      },
    });
  }

  /** A reset's (its generation's), a deleted bot's (all), or those past their week. */
  async drop(bot: string, generation?: number) {
    const { rows } = await this.db.query("delete from preview_files where bot = $1 and ($2::int is null or generation = $2) returning id", [bot, generation ?? null]);
    await Promise.all(rows.map(row => this.objects.delete(this.key(bot, row.id)).catch(() => undefined)));
  }

  /** Files past their week, `limit` at a time until none are left (or `batches` of them, the rest next hour). */
  async sweep(limit = 200, batches = 50) {
    let swept = 0;
    for (let batch = 0; batch < batches; batch++) {
      const { rows } = await this.db.query(`
        delete from preview_files where id in (select id from preview_files where created_at < now() - $1 * interval '1 day' limit $2) returning id, bot`,
        [this.limits.keepDays, limit]);
      await Promise.all(rows.map(row => this.objects.delete(this.key(row.bot, row.id)).catch(() => undefined)));
      swept += rows.length;
      if (rows.length < limit) break;
    }
    return swept;
  }
}

const sizeText = (bytes: number) => bytes >= 1024 ** 3 ? `${bytes / 1024 ** 3} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
