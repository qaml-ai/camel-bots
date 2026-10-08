import type pg from "pg";
import type { BotManifest, BotVersion } from "../types.ts";

/** Bots' immutable versions and which one each runs, in Postgres. A rollback is a release of an earlier version. */
export class Versions {
  private readonly db: pg.Pool;
  constructor(db: pg.Pool) { this.db = db; }

  /** Store a new version (the next number for the bot), with the hash of the sources it was bundled from when known. */
  async create(bot: string, script: string, manifest: BotManifest, sourceHash?: string): Promise<BotVersion> {
    const { rows } = await this.db.query(`
      insert into bot_versions (bot, version, script, manifest, source_hash)
      values ($1, (select coalesce(max(version), 0) + 1 from bot_versions where bot = $1), $2, $3, $4)
      returning version, extract(epoch from created_at) * 1000 as created_at`, [bot, script, JSON.stringify(manifest), sourceHash ?? null]);
    return { bot, version: rows[0].version, script, manifest, createdAt: Math.round(Number(rows[0].created_at)) };
  }

  /** Point the bot at `version`, in `client`'s transaction when given (the release syncs schedules in the same one). */
  async release(bot: string, version: number, client: pg.Pool | pg.PoolClient = this.db): Promise<BotVersion> {
    const { rowCount } = await client.query(`
      insert into bot_releases (bot, version) select bot, version from bot_versions where bot = $1 and version = $2
      on conflict (bot) do update set version = excluded.version, released_at = now()`, [bot, version]);
    if (!rowCount) throw new Error(`Bot ${bot} has no version ${version}`);
    return (await this.get(bot, version, client))!;
  }

  async get(bot: string, version: number, client: pg.Pool | pg.PoolClient = this.db): Promise<BotVersion | null> {
    const { rows } = await client.query(`
      select version, script, manifest, extract(epoch from created_at) * 1000 as created_at from bot_versions where bot = $1 and version = $2`, [bot, version]);
    return rows[0] ? { bot, version: rows[0].version, script: rows[0].script, manifest: rows[0].manifest, createdAt: Math.round(Number(rows[0].created_at)) } : null;
  }

  /** The version the bot runs, or null when it has none released. */
  async released(bot: string): Promise<BotVersion | null> {
    const { rows } = await this.db.query("select version from bot_releases where bot = $1", [bot]);
    return rows[0] ? this.get(bot, rows[0].version) : null;
  }
}
