import { createHash, randomBytes } from "node:crypto";
import { configGuild, configGuilds } from "../app/bot-config.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { PICTURE_LIMITS, PICTURE_WORDS, PictureError, checkPictureInput, type RedrawnPicture } from "../runtime/picture.ts";
import { PictureScanner, type PictureModeration } from "../runtime/picture-scan.ts";
import type { ObjectStore } from "../storage/object-store.ts";
import type { Ownership, Claim } from "../storage/ownership.ts";
import { recordChange } from "./bot-changes.ts";
import { ApiError, notFound } from "./http.ts";

export const PICTURE_ID = /^pic_[a-z2-7]{26}$/;
export const PICTURE_QUOTAS = Object.freeze({ count: 50, bytes: 100 * 1024 * 1024, hour: 30, minute: 5 });
export const PICTURE_RETENTION_MS = 30 * 24 * 3600_000;
export const PICTURE_REMOVAL_RETENTION_MS = 90 * 24 * 3600_000;
export const PICTURE_URL_SECONDS = 600;
export type PictureScope = { bot: string; guild: string; preview: boolean };
export type PictureRow = { id: string; bot_id: string; guild_id: string; preview: boolean; uploader: string;
  bytes: number; width: number; height: number; format: "jpg"; sha256: string; created_at: Date;
  moderation_id: string; moderation_model: string; moderation_sexual: string; moderation_result: PictureModeration;
  removed_at: Date | null; removed_by: string | null; removed_reason: string | null; detached_at: Date | null };

/** A broken, unavailable or slow check must never authorize storage. */
export async function scanPicture(bytes: Uint8Array, scanner = new PictureScanner(), context?: { bot: string; user: string }): Promise<PictureModeration> {
  const result = await scanner.checkPictureDetails(bytes);
  if (result.status === "unavailable" && result.timeoutMs !== undefined) {
    limitHit("picture_scan", context?.bot ?? null, context?.user ?? null, result.timeoutMs);
  }
  if (result.status === "refused") throw Object.assign(new ApiError(400, "picture_refused", PICTURE_WORDS.refused), {
    moderation_id: result.moderation.id, moderation_sexual: result.moderation.category_scores.sexual,
  });
  if (result.status === "unavailable") throw Object.assign(new ApiError(503, "picture_check_unavailable", PICTURE_WORDS.scan), {
    reason: result.timeoutMs === undefined ? "picture_check_unavailable" : "picture_scan_timeout",
    moderation_id: null, moderation_sexual: null,
  });
  return result.moderation;
}

export const pictureKey = (row: Pick<PictureRow, "bot_id" | "guild_id" | "preview" | "id" | "format">) =>
  `${row.preview ? "pv" : "p"}/${row.bot_id}/${row.guild_id}/${row.id}.${row.format}`;

/** Exactly 130 random bits encoded as 26 RFC 4648 base32 characters; no timestamps or person ids in the key. */
export function newPictureId(): string {
  const random = randomBytes(26), alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  return "pic_" + [...random].map(byte => alphabet[byte & 31]).join("");
}

/** Shared by validation, answers and posting. A caller must separately authorize its viewer or event's scope. */
export async function findPicture(db: Pick<Db, "query">, scope: PictureScope, id: unknown): Promise<PictureRow | null> {
  if (typeof id !== "string" || !PICTURE_ID.test(id)) return null;
  const { rows: [row] } = await db.query<PictureRow>(`select * from page_pictures
    where id = $1 and bot_id = $2 and guild_id = $3 and preview = $4 and removed_at is null`, [id, scope.bot, scope.guild, scope.preview]);
  return row ?? null;
}

/** A Field's nonempty value. Empty/required handling belongs to page-fields, like the other pickers. */
export async function checkPictureId(db: Pick<Db, "query">, scope: PictureScope, id: unknown, field?: string): Promise<void> {
  if (await findPicture(db, scope, id)) return;
  const error = new ApiError(400, "field_invalid", "Pick a picture again.");
  throw field ? Object.assign(error, { field }) : error;
}

/** The page has already authorized this server (the owner's test server in preview). Empty means no image. */
export async function checkPictureField(db: Pick<Db, "query"> | undefined, scope: PictureScope, id: unknown, field?: string): Promise<void> {
  if (id === undefined || id === null || id === "") return;
  if (db) return checkPictureId(db, scope, id, field);
  throw Object.assign(new ApiError(400, "field_invalid", "Pick a picture again."), field ? { field } : {});
}

export function pictureFailure(error: unknown, bot: string | null, user: string | null): never {
  if (!(error instanceof PictureError)) throw error;
  const value = { input: PICTURE_LIMITS.inputBytes, pixels: PICTURE_LIMITS.pixels, output: PICTURE_LIMITS.outputBytes,
    busy: PICTURE_LIMITS.queue, worker: PICTURE_LIMITS.wallMs }[error.code as "input" | "pixels" | "output" | "busy" | "worker"];
  if (value !== undefined) limitHit(`picture_${error.code}`, bot, user, value);
  throw new ApiError(error.code === "busy" || error.code === "worker" ? 503 : error.code === "input" ? 413 : 400,
    `picture_${error.code}`, error.message);
}

/** Every refusal, without rate suppression or the error's text (which may contain a URL). */
export function logPictureRefusal(scope: PictureScope | { bot: string; asset: string | null }, user: string | null, error: unknown): void {
  const detail = error as { reason?: string; moderation_id?: string | null; moderation_sexual?: number | null } | null;
  console.log(JSON.stringify({ type: "picture_refused", ...scope, user,
    reason: error instanceof ApiError ? detail?.reason ?? error.code : error instanceof PictureError ? `picture_${error.code}` : "picture_failed",
    ...(detail?.moderation_id !== undefined ? { moderation_id: detail.moderation_id, moderation_sexual: detail.moderation_sexual } : {}),
  }));
}

export async function takePictureAttempt(db: Db, user: string): Promise<void> {
  const limit = await transaction<"hour" | "minute" | null>(db, async sql => {
    await sql.query("select pg_advisory_xact_lock(hashtext($1))", [`pictures:user:${user}`]);
    // One cutoff for both windows, taken after any wait for the previous attempt to commit.
    const { rows: [counts] } = await sql.query<{ hour: number; minute: number }>(`select count(*)::int as hour,
      count(*) filter (where attempted_at > statement_timestamp() - interval '1 minute')::int as minute
      from page_picture_attempts where uploader = $1 and attempted_at > statement_timestamp() - interval '1 hour'`, [user]);
    if (counts.hour >= PICTURE_QUOTAS.hour) return "hour";
    if (counts.minute >= PICTURE_QUOTAS.minute) return "minute";
    await sql.query("insert into page_picture_attempts (uploader) values ($1)", [user]);
    return null;
  });
  if (limit) {
    limitHit(`pictures_person_${limit}`, null, user, PICTURE_QUOTAS[limit]);
    throw new ApiError(429, `pictures_${limit}_limit`, limit === "hour"
      ? "You've uploaded a lot of pictures. Try again in an hour."
      : "You've uploaded a lot of pictures. Try again in a minute.", undefined, limit === "hour" ? 3600 : 60);
  }
}

type PictureOptions = {
  db: Db; objects: ObjectStore; host: string;
  sign: (key: string, contentType: string, expiresIn: number) => Promise<string>;
  redraw: (bytes: Uint8Array) => Promise<RedrawnPicture>;
  camelRun?: Pick<CamelRun, "moderateImage">;
  /** Tests exercise the same timeout path without waiting five seconds. */
  scanTimeoutMs?: number;
};

export class PagePictures {
  readonly host: string;
  readonly db: Db;
  private readonly options: PictureOptions;
  private readonly scanner: PictureScanner;
  constructor(options: PictureOptions) {
    this.options = options; this.host = options.host; this.db = options.db;
    this.scanner = new PictureScanner(options.camelRun, options.scanTimeoutMs);
  }

  private async quota(sql: Pick<Sql, "query">, scope: PictureScope, user: string, bytes: number) {
    const { rows: [counts] } = await sql.query<{ count: number; bytes: number; name: string }>(`
      select (select count(*)::int from page_pictures where bot_id = $1 and preview = $3
        and guild_id = $2 and removed_at is null) as count,
        (select coalesce(sum(bytes), 0)::bigint from page_pictures where bot_id = $1 and preview = $3
        and guild_id = $2 and removed_at is null) as bytes,
        coalesce((select name from discord_bots where bot = $1), $1) as name`, [scope.bot, scope.guild, scope.preview]);
    if (counts.count >= PICTURE_QUOTAS.count || Number(counts.bytes) + bytes > PICTURE_QUOTAS.bytes) {
      const count = counts.count >= PICTURE_QUOTAS.count;
      limitHit(scope.preview ? "pictures_preview" : count ? "pictures_server_count" : "pictures_server_bytes", scope.bot, user,
        count ? PICTURE_QUOTAS.count : PICTURE_QUOTAS.bytes);
      throw new ApiError(429, "pictures_server_limit", count ? `This server has 50 pictures for ${counts.name}. Remove one first.`
        : `This server's pictures for ${counts.name} use 100 MB. Remove one first.`);
    }
  }

  /** Charge before reading/checking the body. Commit the attempt even when decoding, scanning or storage fails. */
  async upload(scope: PictureScope, user: string, input: Uint8Array | (() => Promise<Uint8Array>), authorize: () => Promise<void>): Promise<{ id: string; width: number; height: number; url: string }> {
    try {
      await takePictureAttempt(this.db, user);
      return await this.store(scope, user, typeof input === "function" ? await input() : input, authorize);
    } catch (error) {
      logPictureRefusal(scope, user, error);
      pictureFailure(error, scope.bot, user);
    }
  }

  private async store(scope: PictureScope, user: string, input: Uint8Array, authorize: () => Promise<void>) {
    const { db, objects } = this.options;
    checkPictureInput(input);
    await this.quota(db, scope, user, 0);
    const picture = await this.options.redraw(input);
    const sha256 = createHash("sha256").update(picture.bytes).digest("hex");
    const moderation = await scanPicture(picture.bytes, this.scanner, { bot: scope.bot, user });
    await authorize();
    const id = newPictureId();
    const row = { id, bot_id: scope.bot, guild_id: scope.guild, preview: scope.preview, format: picture.format };
    const key = pictureKey(row);
    // Sign before storing: a broken signing configuration must not leave an upload the caller cannot use.
    const url = await this.options.sign(key, "image/jpeg", PICTURE_URL_SECONDS);
    try {
      // Storage can take seconds. Put before taking any transaction locks; a refused insert removes it below.
      await objects.put(key, picture.bytes);
      await transaction(db, async sql => {
        // All nodes take these in the same order. The attempt was already committed before the redraw.
        await sql.query("select pg_advisory_xact_lock(hashtext($1))", [`pictures:user:${user}`]);
        await sql.query("select pg_advisory_xact_lock(hashtext($1))", [`pictures:scope:${scope.bot}:${scope.preview}:${scope.guild}`]);
        if (!(await sql.query("select 1 from app_bots where bot = $1 for key share", [scope.bot])).rowCount) throw notFound("No such bot");
        if (!scope.preview) {
          // Keep app/installation changes behind this upload, so their departure triggers see its new row.
          await sql.query("select bot from discord_bots where bot = $1 for share", [scope.bot]);
          await sql.query(`select g.guild from discord_guilds g join discord_bots d on d.bot = $1 and d.app is null
            where g.guild = $2 for share of g`, [scope.bot, scope.guild]);
          await sql.query(`select a.guild from app_guilds a join discord_bots d on d.bot = $1 and d.app = a.app
            where a.guild = $2 for share of a`, [scope.bot, scope.guild]);
          if (!(await configGuilds(sql, scope.bot, true)).some(guild => guild.id === scope.guild)) throw notFound("No such bot in that server");
        }
        await this.quota(sql, scope, user, picture.bytes.byteLength);
        await sql.query(`insert into page_pictures (id, bot_id, guild_id, preview, uploader, bytes, width, height, format, sha256,
          moderation_id, moderation_model, moderation_sexual, moderation_result)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [id, scope.bot, scope.guild, scope.preview, user,
          picture.bytes.byteLength, picture.width, picture.height, picture.format, sha256,
          moderation.id, moderation.model, moderation.category_scores.sexual, moderation]);
        if (!scope.preview) await sql.query("select page_pictures_presence($1, $2)", [scope.bot, scope.guild]);
      });
    } catch (error) {
      // A lost COMMIT acknowledgement is ambiguous: never destroy an object whose row did commit.
      if (!(await db.query("select 1 from page_pictures where id = $1", [id])).rowCount) await objects.delete(key);
      throw error;
    }
    await recordChange(db, scope.bot, user, "picture_uploaded", { id, guild: scope.guild, preview: scope.preview });
    return { id, width: picture.width, height: picture.height, url };
  }

  async list(scope: PictureScope) {
    const { rows } = await this.options.db.query<PictureRow>(`select * from page_pictures where bot_id = $1
      and guild_id = $2 and preview = $3 and removed_at is null order by created_at desc, id desc`, [scope.bot, scope.guild, scope.preview]);
    const pictures = await Promise.all(rows.map(async row => ({ id: row.id, width: row.width, height: row.height,
      bytes: row.bytes, at: row.created_at.toISOString(), url: await this.sign(row) })));
    return { pictures, used: pictures.length, max: PICTURE_QUOTAS.count };
  }

  private sign(row: PictureRow) {
    return this.options.sign(pictureKey(row), "image/jpeg", PICTURE_URL_SECONDS);
  }

  /**
   * Sign only ids in this scope; missing/removed ids are omitted. The caller must authorize the page and use only
   * its visible image positions, or authorize picture management before listing the server's pictures.
   */
  async signIds(scope: PictureScope, ids: Iterable<unknown>): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    const wanted = [...new Set(ids)].filter((id): id is string => typeof id === "string" && PICTURE_ID.test(id));
    if (!wanted.length) return result;
    const { rows } = await this.options.db.query<PictureRow>(`select * from page_pictures where id = any($1::text[])
      and bot_id = $2 and guild_id = $3 and preview = $4 and removed_at is null`, [wanted, scope.bot, scope.guild, scope.preview]);
    for (const row of rows) result[row.id] = await this.sign(row);
    return result;
  }

  async sizes(scope: PictureScope, ids: string[]) {
    const { rows } = await this.db.query<Pick<PictureRow, "id" | "bytes" | "width" | "height">>(
      `select id, bytes, width, height from page_pictures where id = any($1::text[])
       and bot_id = $2 and guild_id = $3 and preview = $4 and removed_at is null`, [ids, scope.bot, scope.guild, scope.preview]);
    return new Map(rows.map(({ id, ...size }) => [id, size]));
  }

  /** Each post checks the row and reads storage. No picture bytes are cached on the node. */
  async read(scope: PictureScope, id: unknown): Promise<{ row: PictureRow; bytes: Uint8Array } | null> {
    const row = await findPicture(this.options.db, scope, id);
    if (!row) return null;
    try {
      const bytes = await this.options.objects.get(pictureKey(row));
      return bytes ? { row, bytes } : null;
    } catch (error) {
      // S3 can hide missing keys behind AccessDenied when ListBucket is not yet applied.
      if ((error as { name?: string })?.name === "AccessDenied") return null;
      throw error;
    }
  }

  /** The scoped manager removal. Takedown callers can use removeById after their own operator authorization. */
  async remove(scope: PictureScope, id: unknown, user: string): Promise<void> {
    const row = await findPicture(this.options.db, scope, id);
    if (!row) throw notFound("No such picture");
    await this.removeById(row.id, user);
  }

  async removeById(id: string, user: string, reason: string | null = null): Promise<void> {
    const { db, objects } = this.options;
    const row = await transaction(db, async sql => {
      const { rows: [row] } = await sql.query<PictureRow>("select * from page_pictures where id = $1 for update", [id]);
      if (!row) throw notFound("No such picture");
      // Delete first. A failed delete leaves the row available for retry; no successful removal keeps an object.
      await objects.delete(pictureKey(row));
      await sql.query(`update page_pictures set removed_at = coalesce(removed_at, now()), removed_by = $2,
        removed_reason = $3 where id = $1 and removed_at is null`, [id, user, reason]);
      return row;
    });
    if (!row.removed_at) await recordChange(db, row.bot_id, user, "picture_removed", { id, guild: row.guild_id, preview: row.preview });
  }

  /** Daily cleanup keeps a row on failed object deletion, so the next round can retry. */
  async cleanup(now = new Date(), holds: () => boolean = () => true): Promise<number> {
    const { db, objects } = this.options;
    const cutoff = new Date(now.getTime() - PICTURE_RETENTION_MS);
    const removedCutoff = new Date(now.getTime() - PICTURE_REMOVAL_RETENTION_MS);
    if (!holds()) return 0;
    await db.query("delete from page_picture_attempts where attempted_at <= $1", [new Date(now.getTime() - 3600_000)]);
    const { rows } = await db.query<{ id: string }>(`select id from page_pictures
      where removed_at <= $2 or (removed_at is null and ((preview and created_at <= $1)
        or (not preview and detached_at <= $1))) order by id`, [cutoff, removedCutoff]);
    let deleted = 0;
    for (const { id } of rows) {
      if (!holds()) break;
      deleted += await transaction(db, async sql => {
        const { rows: [row] } = await sql.query<PictureRow>(`select * from page_pictures where id = $1
          and (removed_at <= $3 or (removed_at is null and ((preview and created_at <= $2)
            or (not preview and detached_at <= $2)))) for update`, [id, cutoff, removedCutoff]);
        if (!row || !holds()) return 0;
        // A rejoin that committed after the candidate read keeps its pictures.
        if (!row.removed_at && !row.preview && (await sql.query("select 1 from app_bots where bot = $1", [row.bot_id])).rowCount
          && await configGuild(sql, row.bot_id, row.guild_id)) {
          await sql.query("update page_pictures set detached_at = null where id = $1", [id]);
          return 0;
        }
        await objects.delete(pictureKey(row));
        await sql.query("delete from page_pictures where id = $1", [id]);
        return 1;
      });
    }
    return deleted;
  }
}

/** Like snapshot GC: all nodes register it, and only the lease holder collects. */
export class PictureCleanup {
  private timer?: ReturnType<typeof setInterval>;
  private claim?: Claim;
  private running?: Promise<void>;
  private stopped = false;
  private readonly pictures: PagePictures;
  private readonly ownership: Ownership;
  constructor(pictures: PagePictures, ownership: Ownership) { this.pictures = pictures; this.ownership = ownership; }
  start() {
    if (this.timer) return;
    this.stopped = false;
    // Also run after boot, so frequent deploys cannot postpone the daily collection forever.
    void this.run();
    this.timer = setInterval(() => void this.run(), 24 * 3600_000);
    this.timer.unref();
  }
  run(): Promise<void> {
    return this.running ??= this.collect().catch(error => {
      console.error(JSON.stringify({ type: "picture_cleanup_failed", error: (error as Error).message }));
    }).finally(() => { this.running = undefined; });
  }
  private async collect() {
    if (this.stopped) return;
    if (!this.claim || !this.ownership.holds(this.claim)) {
      const taken = await this.ownership.acquire("gc:pictures");
      if (!("claim" in taken)) return;
      this.claim = taken.claim;
    }
    await this.pictures.cleanup(new Date(), () => !this.stopped && !!this.claim && this.ownership.holds(this.claim));
  }
  stop() { this.stopped = true; clearInterval(this.timer); this.timer = undefined; }
}
