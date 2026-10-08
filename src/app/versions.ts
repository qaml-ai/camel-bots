import type pg from "pg";
import { transaction } from "../db.ts";
import type { BotManifest, BotVersion } from "../types.ts";

/** What a version was built from (all optional: scripts/release.ts knows only its files). */
export interface VersionSource {
  sourceHash?: string;
  sources?: Record<string, string>;
  releasedBy?: string;
  rolledBackFrom?: number;
}

/**
 * Bots' immutable versions, the sources each was built from, and which one each runs, in Postgres. A rollback is a new
 * version copied from an earlier one (src/api/bots.ts), so history only grows.
 */
export class Versions {
  private readonly db: pg.Pool;
  constructor(db: pg.Pool) { this.db = db; }

  /**
   * Store a new version (the next number for the bot), with what it was built from when known: the hash of its sources,
   * the sources themselves (stored with it, in one transaction), who released it, and the version a rollback copied.
   */
  async create(bot: string, script: string, manifest: BotManifest, from: VersionSource = {}): Promise<BotVersion> {
    return transaction(this.db, async sql => {
      const { rows } = await sql.query(`
        insert into bot_versions (bot, version, script, manifest, source_hash, released_by, rolled_back_from)
        values ($1, (select coalesce(max(version), 0) + 1 from bot_versions where bot = $1), $2, $3, $4, $5, $6)
        returning version, extract(epoch from created_at) * 1000 as created_at`,
        [bot, script, JSON.stringify(manifest), from.sourceHash ?? null, from.releasedBy ?? null, from.rolledBackFrom ?? null]);
      const version: number = rows[0].version;
      if (from.sources) {
        const paths = Object.keys(from.sources);
        await sql.query("insert into bot_version_files (bot, version, path, content) select $1, $2, unnest($3::text[]), unnest($4::text[])",
          [bot, version, paths, paths.map(path => from.sources![path])]);
      }
      return { bot, version, script, manifest, createdAt: Math.round(Number(rows[0].created_at)) };
    });
  }

  /** A version's sources, by path, or null when they were not recorded (or there is no such version). */
  async sources(bot: string, version: number): Promise<Record<string, string> | null> {
    const { rows } = await this.db.query("select path, content from bot_version_files where bot = $1 and version = $2", [bot, version]);
    return rows.length ? Object.fromEntries(rows.map(row => [row.path, row.content])) : null;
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
