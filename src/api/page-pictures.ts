import { createHash, randomBytes } from "node:crypto";
import { configGuild, configGuilds } from "../app/bot-config.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { PICTURE_LIMITS, PICTURE_WORDS, PictureError, checkPictureInput, type RedrawnPicture } from "../runtime/picture.ts";
import type { ObjectStore } from "../storage/object-store.ts";
import type { Ownership, Claim } from "../storage/ownership.ts";
import { recordChange } from "./bot-changes.ts";
import { ApiError, notFound } from "./http.ts";

export const PICTURE_ID = /^pic_[a-z2-7]{26}$/;
export const PICTURE_QUOTAS = Object.freeze({ count: 50, bytes: 100 * 1024 * 1024, hour: 30, day: 200 });
export const PICTURE_RETENTION_MS = 30 * 24 * 3600_000;
export const PICTURE_URL_SECONDS = 600;
export type PictureScope = { bot: string; guild: string; preview: boolean };
export type PictureRow = { id: string; bot_id: string; guild_id: string; preview: boolean; uploader: string;
  bytes: number; width: number; height: number; format: "jpg" | "png"; sha256: string; created_at: Date;
  removed_at: Date | null; removed_by: string | null; removed_reason: string | null; detached_at: Date | null };
export type PictureCheck = (bytes: Uint8Array) => Promise<"ok" | "refused" | "unavailable">;

/** Scanning is not connected yet. There is deliberately no permissive production implementation. */
export async function checkPicture(_bytes: Uint8Array): ReturnType<PictureCheck> { return "unavailable"; }

/** A broken, unavailable or slow check must never authorize storage. */
export async function scanPicture(bytes: Uint8Array, check: PictureCheck = checkPicture, timeoutMs = 5_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: Awaited<ReturnType<PictureCheck>>;
  try {
    result = await Promise.race([Promise.resolve().then(() => check(bytes)),
      new Promise<"unavailable">(resolve => { timer = setTimeout(() => resolve("unavailable"), timeoutMs); })]);
  } catch { result = "unavailable"; }
  finally { clearTimeout(timer); }
  if (result === "refused") throw new ApiError(400, "picture_refused", PICTURE_WORDS.refused);
  if (result !== "ok") throw new ApiError(503, "picture_check_unavailable", PICTURE_WORDS.scan);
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

export function pictureFailure(error: unknown, bot: string | null, user: string | null): never {
  if (!(error instanceof PictureError)) throw error;
  const value = { input: PICTURE_LIMITS.inputBytes, pixels: PICTURE_LIMITS.pixels, output: PICTURE_LIMITS.outputBytes,
    busy: PICTURE_LIMITS.queue, worker: PICTURE_LIMITS.wallMs }[error.code as "input" | "pixels" | "output" | "busy" | "worker"];
  if (value !== undefined) limitHit(`picture_${error.code}`, bot, user, value);
  throw new ApiError(error.code === "busy" || error.code === "worker" ? 503 : error.code === "input" ? 413 : 400,
    `picture_${error.code}`, error.message);
}

type PictureOptions = {
  db: Db; objects: ObjectStore; host: string;
  sign: (key: string, contentType: string, expiresIn: number) => Promise<string>;
  redraw: (bytes: Uint8Array) => Promise<RedrawnPicture>;
  check?: PictureCheck;
  /** Tests exercise the same timeout path without waiting five seconds. */
  scanTimeoutMs?: number;
};

export class PagePictures {
  readonly host: string;
  private readonly options: PictureOptions;
  constructor(options: PictureOptions) { this.options = options; this.host = options.host; }

  private async blocked(sql: Pick<Sql, "query">, user: string, sha256?: string) {
    if ((await sql.query("select 1 from picture_blocks where user_id = $1 or sha256 = $2", [user, sha256 ?? null])).rowCount) {
      throw new ApiError(400, "picture_refused", PICTURE_WORDS.refused);
    }
  }

  private async quota(sql: Pick<Sql, "query">, scope: PictureScope, user: string, bytes: number) {
    const { rows: [counts] } = await sql.query<{ count: number; bytes: number; hour: number; day: number; name: string }>(`
      select (select count(*)::int from page_pictures where bot_id = $1 and preview = $3
        and ($3 or guild_id = $2) and removed_at is null) as count,
        (select coalesce(sum(bytes), 0)::bigint from page_pictures where bot_id = $1 and preview = $3
        and ($3 or guild_id = $2) and removed_at is null) as bytes,
        (select count(*)::int from page_pictures where uploader = $4 and created_at > now() - interval '1 hour') as hour,
        (select count(*)::int from page_pictures where uploader = $4 and created_at > now() - interval '1 day') as day,
        coalesce((select name from discord_bots where bot = $1), $1) as name`, [scope.bot, scope.guild, scope.preview, user]);
    if (counts.count >= PICTURE_QUOTAS.count || Number(counts.bytes) + bytes > PICTURE_QUOTAS.bytes) {
      const count = counts.count >= PICTURE_QUOTAS.count;
      limitHit(scope.preview ? "pictures_preview" : count ? "pictures_server_count" : "pictures_server_bytes", scope.bot, user,
        count ? PICTURE_QUOTAS.count : PICTURE_QUOTAS.bytes);
      throw new ApiError(429, "pictures_server_limit", `This server has 50 pictures for ${counts.name}. Remove one first.`);
    }
    for (const period of ["hour", "day"] as const) {
      if (counts[period] < PICTURE_QUOTAS[period]) continue;
      limitHit(`pictures_person_${period}`, null, user, PICTURE_QUOTAS[period]);
      throw new ApiError(429, `pictures_${period}_limit`, "You've uploaded a lot of pictures. Try again in an hour.", undefined, 3600);
    }
  }

  /** The route authorizes before buffering, and again after decoding/scanning through `authorize`. */
  async upload(scope: PictureScope, user: string, input: Uint8Array, authorize: () => Promise<void>): Promise<{ id: string; width: number; height: number; url: string }> {
    const { db, objects } = this.options;
    try { checkPictureInput(input); } catch (error) { pictureFailure(error, scope.bot, user); }
    await this.blocked(db, user);
    await this.quota(db, scope, user, 0);
    let picture: RedrawnPicture;
    try { picture = await this.options.redraw(input); } catch (error) { pictureFailure(error, scope.bot, user); }
    const sha256 = createHash("sha256").update(picture.bytes).digest("hex");
    await this.blocked(db, user, sha256);
    await scanPicture(picture.bytes, this.options.check, this.options.scanTimeoutMs);
    await authorize();
    const id = newPictureId();
    const row = { id, bot_id: scope.bot, guild_id: scope.guild, preview: scope.preview, format: picture.format };
    const key = pictureKey(row);
    // Sign before storing: a broken signing configuration must not leave an upload the caller cannot use.
    const url = await this.options.sign(key, picture.format === "png" ? "image/png" : "image/jpeg", PICTURE_URL_SECONDS);
    let put = false;
    try {
      await transaction(db, async sql => {
        // All nodes take these in the same order. Removed rows still count against the person's rolling budgets.
        await sql.query("select pg_advisory_xact_lock(hashtext($1))", [`pictures:user:${user}`]);
        await sql.query("select pg_advisory_xact_lock(hashtext($1))", [`pictures:scope:${scope.bot}:${scope.preview ? "preview" : scope.guild}`]);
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
        // A concurrent takedown/block waits for accepted writes to finish; after it commits every upload sees it.
        await sql.query("lock table picture_blocks in share mode");
        await this.blocked(sql, user, sha256);
        await this.quota(sql, scope, user, picture.bytes.byteLength);
        put = true;
        await objects.put(key, picture.bytes);
        await sql.query(`insert into page_pictures (id, bot_id, guild_id, preview, uploader, bytes, width, height, format, sha256)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, scope.bot, scope.guild, scope.preview, user,
          picture.bytes.byteLength, picture.width, picture.height, picture.format, sha256]);
        if (!scope.preview) await sql.query("select page_pictures_presence($1, $2)", [scope.bot, scope.guild]);
      });
    } catch (error) {
      // A lost COMMIT acknowledgement is ambiguous: never destroy an object whose row did commit.
      if (put && !(await db.query("select 1 from page_pictures where id = $1", [id])).rowCount) await objects.delete(key);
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
    // Previews have one quota across copied test servers, while listings reveal only the selected server's pictures.
    const used = scope.preview ? Number((await this.options.db.query(`select count(*) from page_pictures
      where bot_id = $1 and preview and removed_at is null`, [scope.bot])).rows[0].count) : pictures.length;
    return { pictures, used, max: PICTURE_QUOTAS.count };
  }

  private sign(row: PictureRow) {
    return this.options.sign(pictureKey(row), row.format === "png" ? "image/png" : "image/jpeg", PICTURE_URL_SECONDS);
  }

  /**
   * Sign only ids in this scope; missing/removed ids are omitted. The caller must authorize an owner, editor or
   * server manager before calling this. Page access alone (which may admit members) is not enough.
   */
  async signIds(scope: PictureScope, ids: Iterable<unknown>): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const id of new Set(ids)) {
      const row = await findPicture(this.options.db, scope, id);
      if (row) result[row.id] = await this.sign(row);
    }
    return result;
  }

  /** Scoped lookup for the later Discord attachment hook. Always check the row, even when bytes are cached. */
  async read(scope: PictureScope, id: unknown): Promise<{ row: PictureRow; bytes: Uint8Array } | null> {
    const row = await findPicture(this.options.db, scope, id);
    if (!row) return null;
    const bytes = await this.options.objects.get(pictureKey(row));
    return bytes ? { row, bytes } : null;
  }

  /** The scoped manager removal. Takedown callers can use removeById after their own operator authorization. */
  async remove(scope: PictureScope, id: unknown, user: string): Promise<void> {
    const row = await findPicture(this.options.db, scope, id);
    if (!row) throw notFound("No such picture");
    await this.removeById(row.id, user);
  }

  async removeById(id: string, user: string, reason: string | null = null, block = false): Promise<void> {
    const { db, objects } = this.options;
    const row = await transaction(db, async sql => {
      const { rows: [row] } = await sql.query<PictureRow>("select * from page_pictures where id = $1 for update", [id]);
      if (!row) throw notFound("No such picture");
      // Delete first. A failed delete leaves the row available for retry; no successful removal keeps an object.
      await objects.delete(pictureKey(row));
      await sql.query(`update page_pictures set removed_at = coalesce(removed_at, now()), removed_by = $2,
        removed_reason = $3 where id = $1`, [id, user, reason]);
      if (block) await sql.query(`insert into picture_blocks (sha256, reason, "by") values ($1,$2,$3)
        on conflict (sha256) do nothing`, [row.sha256, reason ?? "Removed by the team", user]);
      return row;
    });
    if (!row.removed_at) await recordChange(db, row.bot_id, user, "picture_removed", { id, guild: row.guild_id, preview: row.preview });
  }

  /** Daily cleanup keeps a row on failed object deletion, so the next round can retry. */
  async cleanup(now = new Date(), holds: () => boolean = () => true): Promise<number> {
    const { db, objects } = this.options;
    const cutoff = new Date(now.getTime() - PICTURE_RETENTION_MS);
    const { rows } = await db.query<{ id: string }>(`select id from page_pictures
      where (preview and created_at <= $1) or (not preview and detached_at <= $1) order by id`, [cutoff]);
    let deleted = 0;
    for (const { id } of rows) {
      if (!holds()) break;
      deleted += await transaction(db, async sql => {
        const { rows: [row] } = await sql.query<PictureRow>(`select * from page_pictures where id = $1
          and ((preview and created_at <= $2) or (not preview and detached_at <= $2)) for update`, [id, cutoff]);
        if (!row || !holds()) return 0;
        // A rejoin that committed after the candidate read keeps its pictures.
        if (!row.preview && (await sql.query("select 1 from app_bots where bot = $1", [row.bot_id])).rowCount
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
