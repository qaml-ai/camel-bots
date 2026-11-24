import { lockPublicBot, publicStorageProblem } from "../discord/public-consent.ts";
import type pg from "pg";
import { transaction } from "../db.ts";
import { ApiError } from "../api/http.ts";
import { isGeneratedPage } from "../api/pages.ts";
import type { BotManifest, BotVersion, HandlerName } from "../types.ts";

/**
 * At a release: a shared bot's briefs (manager_briefs, src/api/bot-managers.ts) whose saved code this version is the
 * first to take in name it, so its activity list says which release took in whose change.
 */
const RECORD_RELEASED = `update manager_briefs t set released_version = $2
  where t.bot = $1 and t.released_version is null and t.saved_hash is not null
    and t.ended_at <= (select created_at from bot_versions where bot = $1 and version = $2)`;

/** What a version was built from, and what its code has (all optional: scripts/release.ts keeps no source). */
export interface VersionSource {
  sourceHash?: string;
  pages?: BotVersion["pages"];
  /** The pinned camelRun snapshot of its sources (src/api/drafts.ts). */
  snapshot?: string;
  /** The immutable CamelFS commit SHA of its sources (bot_versions.commit_sha). */
  commitSha?: string;
  releasedBy?: string;
  rolledBackFrom?: number;
  /**
   * Which handlers its code has, as bundling found them (`bundleBot`), or a rollback's `loadScript` found them again:
   * whether a message is routed to it. Left out, its first message works them out (src/app/dispatcher.ts).
   */
  handlers?: HandlerName[];
  /** Its label (src/shared/version-label.ts), checked by the caller; a taken one fails the insert (unique per bot). */
  label?: string;
  /**
   * Its script's source map (`bundleBot`), kept beside the script (bot_versions.source_map) so its errors name the bot's
   * files. Read here and by the runtime only: no API returns it, and bot code never gets it.
   */
  sourceMap?: string;
}

/** Routing and storage selection without loading the script or full manifest. */
export type VersionMetadata = Pick<BotVersion, "version" | "handlers"> & {
  storage?: "bot" | "server";
  hasMigrations?: true;
  hasOtherServers?: true;
  publicLinkOn?: true;
  publicBlocked?: true;
};

const othersServerReaders = new WeakMap<BotVersion, boolean>();
/**
 * Whether a version's code names `othersServer` (ctx.othersServer): only then does the dispatcher read it for an event.
 * Decided once per loaded bundle (Versions.shared keeps one object per version), from its text: code that only reads it
 * by a computed name (`ctx["others" + "Server"]`) gets false.
 */
export function readsOthersServer(version: BotVersion): boolean {
  let reads = othersServerReaders.get(version);
  if (reads === undefined) othersServerReaders.set(version, reads = /\bothersServer\b/.test(version.script));
  return reads;
}

/**
 * Bots' immutable versions (the bundle each runs), the snapshot of the sources each was built from, and which one each
 * runs, in Postgres. A rollback is a new version copied from an earlier one (src/api/bots.ts), so history only grows.
 */
export class Versions {
  private readonly db: pg.Pool;
  // Immutable bundles are shared to bound heap use during raids; the release pointer is always read fresh.
  private readonly bundles = new Map<string, { value: BotVersion; bytes: number }>();
  private readonly loading = new Map<string, Promise<BotVersion | null>>();
  private bytes = 0;
  private readonly maxBytes: number;
  constructor(db: pg.Pool, maxBytes = 64 * 1024 * 1024) { this.db = db; this.maxBytes = maxBytes; }

  /** Routing reads fresh every event, including other-server presence; only immutable bundles are cached. */
  async releasedMetadata(bot: string): Promise<VersionMetadata | null> {
    const { rows } = await this.db.query(`select v.version, v.handlers, v.manifest ->> 'storage' as storage,
      (v.manifest ? 'migrations' or v.manifest ? 'sharedMigrations') as has_migrations,
      exists (select 1 from bot_public_servers s where s.bot = r.bot) as has_other_servers,
      exists (select 1 from bot_public_links l where l.bot = r.bot and l."on" and l.blocked_at is null) as public_link_on,
      exists (select 1 from bot_public_links l where l.bot = r.bot and l.blocked_at is not null) as public_blocked from bot_releases r
      join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1`, [bot]);
    return rows[0] ? {
      version: rows[0].version,
      ...(rows[0].handlers ? { handlers: rows[0].handlers } : {}),
      ...(rows[0].storage === "bot" || rows[0].storage === "server" ? { storage: rows[0].storage } : {}),
      ...(rows[0].public_blocked ? { publicBlocked: true as const } : {}),
      ...(rows[0].has_other_servers ? { hasOtherServers: true as const } : {}),
      ...(rows[0].public_link_on ? { publicLinkOn: true as const } : {}),
      ...(rows[0].has_migrations ? { hasMigrations: true as const } : {}),
    } : null;
  }

  /** One load per bundle at a time; LRU bounds retained UTF-16 payload and entry overhead. */
  shared(bot: string, version: number): Promise<BotVersion | null> {
    const key = `${bot}/${version}`;
    const cached = this.bundles.get(key);
    if (cached) {
      this.bundles.delete(key);
      this.bundles.set(key, cached);
      return Promise.resolve(cached.value);
    }
    const pending = this.loading.get(key);
    if (pending) return pending;
    const load = this.get(bot, version).then(value => {
      if (!value) return null;
      freeze(value);
      // The source map counts twice: its text, and the runs it is parsed to once an error is mapped, which live as long
      // as this object (src/runtime/source-map.ts: 12 bytes a run, about what a run takes as UTF-16 text).
      const bytes = 2 * (value.script.length + 2 * (value.sourceMap?.length ?? 0) + JSON.stringify(value.manifest).length + (value.pages ? JSON.stringify(value.pages).length : 0));
      if (bytes <= this.maxBytes) {
        while (this.bundles.size && (this.bytes + bytes > this.maxBytes || this.bundles.size >= 256)) {
          const [oldest, entry] = this.bundles.entries().next().value!;
          this.bundles.delete(oldest);
          this.bytes -= entry.bytes;
        }
        this.bundles.set(key, { value, bytes });
        this.bytes += bytes;
      }
      return value;
    }).finally(() => this.loading.delete(key));
    this.loading.set(key, load);
    return load;
  }

  /**
   * Store a new version (the next number for the bot), with what it was built from when known: the hash of its sources,
   * their snapshot, who released it, the version a rollback copied, its handlers, and its script's source map.
   */
  async create(bot: string, script: string, manifest: BotManifest,
    source: VersionSource | ((version: number) => Promise<VersionSource>) = {}): Promise<BotVersion> {
    // Source preparation may call camelRun. Do it with no checked-out connection, and retry it with the
    // actual number if another publisher wins. The source callback must reuse its snapshot on retries.
    for (let attempt = 0; attempt < 5; attempt++) {
      const version = (await this.db.query("select coalesce(max(version), 0) + 1 as next from bot_versions where bot = $1", [bot])).rows[0].next as number;
      const from = typeof source === "function" ? await source(version) : source;
      try {
        const made = await transaction(this.db, async sql => {
          await sql.query("select pg_advisory_xact_lock(hashtext('bot-versions:' || coalesce(current_schema(), '')), hashtext($1))", [bot]);
          const next = (await sql.query("select coalesce(max(version), 0) + 1 as next from bot_versions where bot = $1", [bot])).rows[0].next as number;
          if (next !== version) return null;
          const { rows } = await sql.query(`
            insert into bot_versions (bot, version, script, manifest, source_hash, snapshot, commit_sha, released_by, rolled_back_from, handlers, parent_version, label, pages, source_map)
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, (select version from bot_releases where bot = $1), $11, $12, $13)
            returning extract(epoch from created_at) * 1000 as created_at`,
            [bot, version, script, JSON.stringify(manifest), from.sourceHash ?? null, from.snapshot ?? null, from.commitSha ?? null, from.releasedBy ?? null, from.rolledBackFrom ?? null, from.handlers ?? null, from.label ?? null, from.pages ? JSON.stringify(from.pages) : null, from.sourceMap ?? null]);
          if (from.pages?.some(page => !isGeneratedPage(page))) {
            await sql.query("update app_bots set page_made_at = coalesce(page_made_at, now()) where bot = $1", [bot]);
          }
          return { bot, version, script, ...(from.sourceMap ? { sourceMap: from.sourceMap } : {}), manifest, ...(from.pages ? { pages: from.pages } : {}), ...(from.handlers ? { handlers: from.handlers } : {}), createdAt: Math.round(Number(rows[0].created_at)) };
        });
        if (made) return made;
      } catch (error) {
        const conflict = error as { code?: string; constraint?: string };
        if (conflict.code !== "23505" || conflict.constraint !== "bot_versions_pkey") throw error;
      }
    }
    throw new ApiError(409, "version_conflict", "The bot's version changed during all five publish attempts. Try publishing again.");
  }

  /**
   * Keep the handlers of a version made before they were kept, once worked out (src/app/dispatcher.ts), never over ones
   * it has: whether they were kept.
   */
  async fillHandlers(bot: string, version: number, handlers: HandlerName[]): Promise<boolean> {
    const { rowCount } = await this.db.query("update bot_versions set handlers = $3 where bot = $1 and version = $2 and handlers is null", [bot, version, handlers]);
    return !!rowCount;
  }

  /** Give `version` a label, or take it off (null): false when the bot has no such version. A taken label fails (unique per bot). */
  async setLabel(bot: string, version: number, label: string | null): Promise<boolean> {
    const { rowCount } = await this.db.query("update bot_versions set label = $3 where bot = $1 and version = $2", [bot, version, label]);
    return !!rowCount;
  }

  /** Point the bot at `version`, in `client`'s transaction when given (the release syncs schedules in the same one). */
  async release(bot: string, version: number, client: pg.Pool | pg.PoolClient = this.db, healBase?: number): Promise<BotVersion> {
    if (client === this.db) return transaction(this.db, sql => this.release(bot, version, sql, healBase));
    await lockPublicBot(client, bot);
    const found = await this.get(bot, version, client);
    if (!found) throw new Error(`Bot ${bot} has no version ${version}`);
    const problem = await publicStorageProblem(client, bot, found.manifest);
    if (problem) throw new Error(problem);
    if (healBase !== undefined) {
      const { rowCount } = await client.query(`update bot_releases set version = $2, released_at = now()
        where bot = $1 and version = $3 and exists
          (select 1 from bot_versions where bot = $1 and version = $2 and parent_version = $3)`, [bot, version, healBase]);
      if (!rowCount) throw new Error("The heal base is no longer live");
      await client.query(RECORD_RELEASED, [bot, version]);
      return (await this.get(bot, version, client))!;
    }
    const { rowCount } = await client.query(`
      insert into bot_releases (bot, version) select bot, version from bot_versions where bot = $1 and version = $2
      on conflict (bot) do update set version = excluded.version, released_at = now()`, [bot, version]);
    if (!rowCount) throw new Error(`Bot ${bot} has no version ${version}`);
    // A shared bot's briefs (src/api/bot-managers.ts): this release names those whose saved code it first takes in.
    await client.query(RECORD_RELEASED, [bot, version]);
    return (await this.get(bot, version, client))!;
  }

  /** A version as the runtime runs it: its script with its source map, which stays on the server (BotVersion.sourceMap). */
  async get(bot: string, version: number, client: pg.Pool | pg.PoolClient = this.db): Promise<BotVersion | null> {
    const { rows } = await client.query(`
      select version, script, source_map, manifest, pages, handlers, extract(epoch from created_at) * 1000 as created_at from bot_versions where bot = $1 and version = $2`, [bot, version]);
    const row = rows[0];
    return row ? { bot, version: row.version, script: row.script, ...(row.source_map ? { sourceMap: row.source_map } : {}), manifest: row.manifest, ...(row.pages ? { pages: row.pages } : {}), ...(row.handlers ? { handlers: row.handlers } : {}), createdAt: Math.round(Number(row.created_at)) } : null;
  }

  /** The version the bot runs, or null when it has none released. */
  async released(bot: string): Promise<BotVersion | null> {
    const { rows } = await this.db.query("select version from bot_releases where bot = $1", [bot]);
    return rows[0] ? this.get(bot, rows[0].version) : null;
  }

  /**
   * The released version's number, manifest and handlers, for readers that need no code (agents' tools and turns, voice
   * calls): neither its script nor its source map is read. Null when the bot has none released.
   */
  async releasedManifest(bot: string): Promise<Pick<BotVersion, "version" | "manifest" | "handlers"> | null> {
    const { rows } = await this.db.query(`select v.version, v.manifest, v.handlers from bot_releases r
      join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1`, [bot]);
    const row = rows[0];
    return row ? { version: row.version, manifest: row.manifest, ...(row.handlers ? { handlers: row.handlers } : {}) } : null;
  }

  /** Page checks need the released trees and manifest; live dispatch loads its own shared script. */
  async releasedPage(bot: string): Promise<Pick<BotVersion, "version" | "manifest" | "pages"> | null> {
    const { rows } = await this.db.query(`select v.version, v.manifest, v.pages from bot_releases r
      join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1`, [bot]);
    const row = rows[0];
    return row ? { version: row.version, manifest: row.manifest, ...(row.pages ? { pages: row.pages } : {}) } : null;
  }
}

function freeze(value: object): void {
  for (const child of Object.values(value)) if (child && typeof child === "object") freeze(child);
  Object.freeze(value);
}
