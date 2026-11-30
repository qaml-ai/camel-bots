import { createHash, randomBytes } from "node:crypto";
import { assertBotNotBanned } from "../app/bans.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { imageInfo } from "../runtime/image-info.ts";
import { ASSET_PICTURE, PICTURE_WORDS, PictureError, pictureType, redrawnPictureInfo, type RedrawnAsset } from "../runtime/picture.ts";
import { PictureScanner } from "../runtime/picture-scan.ts";
import type { ObjectStore } from "../storage/object-store.ts";
import { recordChange } from "./bot-changes.ts";
import { ApiError, notFound } from "./http.ts";
import { logPictureRefusal, pictureFailure, scanPicture, takePictureAttempt } from "./page-pictures.ts";

export const IMAGE_ASSET_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/**
 * uploadBytes: the most a picture handed to save may be (5 MiB). storedBytes: the most its stored redraw, the bytes a
 * card reads, may be (3 MiB), so every saved image fits a render's 4 MiB of pictures (SVG_PICTURE_LIMITS.bytes) with
 * room for avatars beside it. totalBytes counts stored bytes.
 */
export const IMAGE_ASSET_LIMITS = Object.freeze({ uploadBytes: 5 * 1024 * 1024, storedBytes: ASSET_PICTURE.outputBytes,
  side: 2048, pixels: 3_000_000, count: 50, totalBytes: 100 * 1024 * 1024 });

const validName = (name: unknown): name is string => typeof name === "string" && IMAGE_ASSET_NAME.test(name);

export type ImageAsset = {
  name: string; contentType: "image/png" | "image/jpeg"; width: number; height: number; drawWidth: number; drawHeight: number;
  sizeBytes: number; createdAt: string;
};

export function newImageAssetId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  return "ast_" + [...randomBytes(26)].map(byte => alphabet[byte & 31]).join("");
}

export const imageAssetKey = (bot: string, id: string, contentType: ImageAsset["contentType"]) =>
  `image-assets/${bot}/${id}.${contentType === "image/png" ? "png" : "jpg"}`;

type ImageAssetOptions = {
  db: Db; objects: ObjectStore; redraw?: (bytes: Uint8Array) => Promise<RedrawnAsset>;
  camelRun?: Pick<CamelRun, "moderateImage">; scanTimeoutMs?: number;
};

const botName = "coalesce((select name from discord_bots where bot = $1), $1)";
const lockAssets = (sql: Sql, bot: string) => sql.query("select pg_advisory_xact_lock(hashtext('image-assets:' || $1))", [bot]);

export class BotImageAssets {
  private readonly options: ImageAssetOptions;
  private readonly scanner: PictureScanner;

  constructor(options: ImageAssetOptions) {
    this.options = options;
    this.scanner = new PictureScanner(options.camelRun, options.scanTimeoutMs, ["image/jpeg", "image/png"]);
  }

  private async quota(sql: Pick<Sql, "query">, bot: string, user: string, name: string, sizeBytes: number) {
    const { rows: [usage] } = await sql.query<{ count: number; bytes: number; name: string }>(`
      select count(*)::int as count, coalesce(sum(size_bytes), 0)::int as bytes, ${botName} as name
      from bot_image_assets where bot_id = $1 and name <> $2`, [bot, name]);
    if (usage.count >= IMAGE_ASSET_LIMITS.count) {
      limitHit("image_assets_count", bot, user, IMAGE_ASSET_LIMITS.count);
      throw new ApiError(429, "image_assets_limit", `${usage.name} has 50 saved images. Remove one first (remove_image_asset).`);
    }
    if (sizeBytes > 0 && usage.bytes + sizeBytes > IMAGE_ASSET_LIMITS.totalBytes) {
      limitHit("image_assets_bytes", bot, user, IMAGE_ASSET_LIMITS.totalBytes);
      throw new ApiError(429, "image_assets_limit", `${usage.name}'s saved images use 100 MB. Remove one first (remove_image_asset).`);
    }
  }

  /** The builder checks this before fetching the upload from its workspace. */
  requireRedraw() {
    if (!this.options.redraw) throw new ApiError(503, "image_assets_off", "Saving card pictures isn't available right now.");
    return this.options.redraw;
  }

  /** `authorize` runs again after the scan, which takes seconds: an editor removed meanwhile saves nothing. */
  async save(bot: string, user: string, name: string, bytes: Uint8Array, authorize: () => Promise<void> = async () => {}):
    Promise<ImageAsset & { replaced: boolean }> {
    try { return await this.store(bot, user, name, bytes, authorize); }
    catch (error) {
      logPictureRefusal({ bot, asset: validName(name) ? name : null }, user, error);
      throw error;
    }
  }

  private async store(bot: string, user: string, name: string, bytes: Uint8Array, authorize: () => Promise<void>) {
    const redraw = this.requireRedraw();
    const { db, objects } = this.options;
    if (!validName(name)) {
      throw new ApiError(400, "image_asset_name", "A saved image's name is lowercase letters, digits, - and _ (up to 40 characters, starting with a letter or digit), like card or badge-gold.");
    }
    const type = pictureType(bytes);
    if (type !== "image/png" && type !== "image/jpeg") throw new ApiError(400, "image_asset_type", "Save a PNG or JPEG picture. Convert this one first.");
    if (bytes.byteLength > IMAGE_ASSET_LIMITS.uploadBytes) {
      limitHit("image_asset_bytes", bot, user, IMAGE_ASSET_LIMITS.uploadBytes);
      throw new ApiError(413, "image_asset_bytes", "That picture is over 5 MB. Use a smaller one.");
    }
    const info = imageInfo(bytes);
    if (!info) throw new ApiError(400, "image_asset_corrupt", PICTURE_WORDS.corrupt);
    const overSide = Math.max(info.width, info.height) > IMAGE_ASSET_LIMITS.side;
    if (overSide || info.width * info.height > IMAGE_ASSET_LIMITS.pixels) {
      limitHit(overSide ? "image_asset_side" : "image_asset_pixels", bot, user, overSide ? IMAGE_ASSET_LIMITS.side : IMAGE_ASSET_LIMITS.pixels);
      throw new ApiError(400, "image_asset_pixels", `That picture is ${info.width} by ${info.height} pixels. A saved image is at most 2048 pixels a side and 3,000,000 pixels in all (2000 by 1500 fits): use a smaller one.`);
    }
    await this.quota(db, bot, user, name, 0);
    await assertBotNotBanned(db, bot);
    await takePictureAttempt(db, user);
    let redrawn: RedrawnAsset;
    try {
      redrawn = await redraw(bytes);
      if (!(redrawn?.bytes instanceof Uint8Array) || redrawn.bytes.byteLength > IMAGE_ASSET_LIMITS.storedBytes) throw new PictureError("worker");
      const size = redrawnPictureInfo(redrawn.bytes, redrawn.format, IMAGE_ASSET_LIMITS.side);
      if (!size || size.width !== redrawn.width || size.height !== redrawn.height || size.width * size.height > IMAGE_ASSET_LIMITS.pixels) throw new PictureError("worker");
    } catch (error) {
      if (error instanceof PictureError && error.code === "output") {
        limitHit("image_asset_output", bot, user, IMAGE_ASSET_LIMITS.storedBytes);
        throw new ApiError(400, "image_asset_output", "That picture is still over 3 MB at 1024 pixels a side. Use a simpler one.");
      }
      return pictureFailure(error, bot, user);
    }
    // Store the same picture that passes moderation and that the bot will draw.
    const moderation = await scanPicture(redrawn.bytes, this.scanner, { bot, user });
    await authorize();

    const { width, height } = redrawn, sizeBytes = redrawn.bytes.byteLength;
    // The size cards draw it at: the upload's, turned as the stored picture is (a JPEG's EXIF orientation can swap its sides).
    const turned = info.width !== info.height && (width > height) !== (info.width > info.height);
    const drawWidth = turned ? info.height : info.width, drawHeight = turned ? info.width : info.height;
    const contentType: ImageAsset["contentType"] = redrawn.format === "png" ? "image/png" : "image/jpeg";
    const id = newImageAssetId(), key = imageAssetKey(bot, id, contentType);
    const sha256 = createHash("sha256").update(redrawn.bytes).digest("hex");
    let oldKey: string | undefined;
    let createdAt: Date;
    try {
      await objects.put(key, redrawn.bytes);
      createdAt = await transaction(db, async sql => {
        await lockAssets(sql, bot);
        await assertBotNotBanned(sql, bot);
        // A delete may already have emptied this bot's objects while the scan was running.
        if (!(await sql.query("select 1 from app_bots where bot = $1 and deleting_at is null for key share", [bot])).rowCount) throw notFound("No such bot");
        await this.quota(sql, bot, user, name, sizeBytes);
        const { rows: [old] } = await sql.query<{ object_key: string }>(
          "select object_key from bot_image_assets where bot_id = $1 and name = $2 for update", [bot, name]);
        oldKey = old?.object_key;
        if (old) await sql.query("delete from bot_image_assets where bot_id = $1 and name = $2", [bot, name]);
        const { rows: [row] } = await sql.query<{ created_at: Date }>(`insert into bot_image_assets
          (id, bot_id, name, content_type, width, height, draw_width, draw_height, size_bytes, sha256, object_key, moderation_id, moderation_sexual, created_by)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning created_at`,
          [id, bot, name, contentType, width, height, drawWidth, drawHeight, sizeBytes, sha256, key, moderation.id, moderation.category_scores.sexual, user]);
        return row.created_at;
      });
    } catch (error) {
      // A lost COMMIT acknowledgement can leave the new row live.
      const { rows: [row] } = await db.query<{ created_at: Date }>("select created_at from bot_image_assets where id = $1", [id]);
      if (!row) {
        await objects.delete(key);
        throw error;
      }
      createdAt = row.created_at;
    }
    if (oldKey !== undefined) {
      try { await objects.delete(oldKey); }
      catch (error) {
        console.error(JSON.stringify({ type: "image_asset_old_object_delete_failed", bot, key: oldKey,
          error: error instanceof Error ? error.message : String(error) }));
      }
    }
    const replaced = oldKey !== undefined;
    await recordChange(db, bot, user, "image_asset_saved", { name, replaced });
    return { name, contentType, width, height, drawWidth, drawHeight, sizeBytes, createdAt: createdAt.toISOString(), replaced };
  }

  async list(bot: string): Promise<{ assets: ImageAsset[]; used: number; max: number; bytes: number; maxBytes: number }> {
    const { rows } = await this.options.db.query<Omit<ImageAsset, "createdAt"> & { created_at: Date }>(`
      select name, content_type as "contentType", width, height, draw_width as "drawWidth", draw_height as "drawHeight", size_bytes as "sizeBytes", created_at
      from bot_image_assets where bot_id = $1 order by name`, [bot]);
    const assets = rows.map(({ created_at, ...asset }) => ({ ...asset, createdAt: created_at.toISOString() }));
    return { assets, used: assets.length, max: IMAGE_ASSET_LIMITS.count,
      bytes: assets.reduce((sum, asset) => sum + asset.sizeBytes, 0), maxBytes: IMAGE_ASSET_LIMITS.totalBytes };
  }

  async names(bot: string): Promise<string[]> {
    const { rows } = await this.options.db.query<{ name: string }>("select name from bot_image_assets where bot_id = $1 order by name", [bot]);
    return rows.map(row => row.name);
  }

  async sizes(bot: string, names: string[]) {
    const { rows } = await this.options.db.query<{ name: string; bytes: number; width: number; height: number }>(
      `select name, size_bytes as bytes, width, height from bot_image_assets where bot_id = $1 and name = any($2::text[])`, [bot, names]);
    return new Map(rows.map(({ name, ...size }) => [name, size]));
  }

  async read(bot: string, name: unknown, again = true): Promise<{ bytes: Uint8Array; contentType: "image/png" | "image/jpeg"; width: number; height: number } | null> {
    if (!validName(name)) return null;
    const { rows: [row] } = await this.options.db.query<{ object_key: string; content_type: ImageAsset["contentType"]; width: number; height: number }>(
      "select object_key, content_type, width, height from bot_image_assets where bot_id = $1 and name = $2", [bot, name]);
    if (!row) return null;
    let bytes: Uint8Array | undefined;
    try { bytes = await this.options.objects.get(row.object_key); }
    catch (error) {
      if ((error as { name?: string })?.name !== "AccessDenied") throw error;
    }
    if (bytes) return { bytes, contentType: row.content_type, width: row.width, height: row.height };
    // A replacement that committed after the row was read deletes the old object: read the new row once.
    return again ? this.read(bot, name, false) : null;
  }

  async remove(bot: string, name: string, user: string, options: { reason?: string | null; team?: boolean } = {}): Promise<void> {
    const { db, objects } = this.options;
    const key = await transaction(db, async sql => {
      await lockAssets(sql, bot);
      if (!options.team) await assertBotNotBanned(sql, bot);
      const { rows: [row] } = await sql.query<{ object_key: string }>(
        "delete from bot_image_assets where bot_id = $1 and name = $2 returning object_key", [bot, validName(name) ? name : null]);
      if (!row) {
        const { rows: [found] } = await sql.query<{ name: string }>(`select ${botName} as name`, [bot]);
        throw notFound(`${found.name} has no saved image named ${name}.`);
      }
      return row.object_key;
    });
    try { await objects.delete(key); }
    catch (error) {
      console.error(JSON.stringify({ type: "image_asset_object_delete_failed", bot, key,
        error: error instanceof Error ? error.message : String(error) }));
    }
    await recordChange(db, bot, user, "image_asset_removed", { name, ...(options.reason ? { reason: options.reason } : {}), ...(options.team ? { team: true } : {}) });
  }

  async removeAll(bot: string): Promise<number> {
    const { db, objects } = this.options;
    return transaction(db, async sql => {
      await lockAssets(sql, bot);
      const { rows } = await sql.query<{ object_key: string }>("select object_key from bot_image_assets where bot_id = $1 for update", [bot]);
      // Bots.erase has removed the releases and versions, so nothing can draw these pictures.
      // Keep the keys until every delete succeeds so erase can retry. Nothing sweeps the bucket on Workers.
      for (const row of rows) await objects.delete(row.object_key);
      await sql.query("delete from bot_image_assets where bot_id = $1", [bot]);
      return rows.length;
    });
  }
}
