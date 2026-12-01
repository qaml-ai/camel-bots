import { lockPublicBot, publicStorageProblem } from "../discord/public-consent.ts";
import type pg from "pg";
import { transaction } from "../db.ts";
import { ApiError } from "../api/http.ts";
import { isGeneratedPage } from "../api/pages.ts";
import type { ObjectStore } from "../storage/object-store.ts";
import type { BotManifest, BotVersion, HandlerName } from "../types.ts";
import {
  deleteVersionBlobKey,
  encodeVersionBlob,
  getVersionBlobStore,
  loadVersionBlob,
  loadVersionPages,
  putVersionBlob,
  versionBlobKey,
} from "./version-blobs.ts";

export const DEFAULT_VERSION_CACHE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_VERSION_CACHE_ENTRIES = 1_024;

export interface VersionsOptions {
  maxBytes?: number;
  maxEntries?: number;
  objects?: ObjectStore;
  /** When true (with `objects` configured), omit inline `script`, `source_map`, and `pages` in Postgres. */
  s3Only?: boolean;
  /**
   * Optional plain-data LRU cache of immutable frozen `BotVersion` bundles shared across requests in a
   * Cloudflare Worker isolate (holds zero Promises or I/O handles).
   */
  bundleCache?: VersionBundleCache;
  /**
   * Optional short-TTL (15s) plain-data cache of `releasedMetadata(bot)` shared across requests in a Worker isolate.
   * Invalidated immediately on local `release()` / `fillHandlers()`.
   */
  releasedMetaCache?: Map<string, { value: VersionMetadata | null; expiresAt: number }>;
  /** TTL for `releasedMetaCache` entries (default: 15,000 ms). */
  releasedMetaTtlMs?: number;
}

const DEFAULT_RELEASED_META_TTL_MS = 15_000;
const RELEASED_META_MAX_ENTRIES = 2_048;

/**
 * Plain-data byte- and entry-bounded LRU cache for immutable frozen `BotVersion` bundles.
 * Safe to share across Cloudflare Worker requests inside a single isolate (holds no Promises or I/O handles).
 */
export class VersionBundleCache {
  readonly #entries = new Map<string, { value: BotVersion; bytes: number }>();
  #bytes = 0;
  readonly maxBytes: number;
  readonly maxEntries: number;

  constructor(maxBytes = DEFAULT_VERSION_CACHE_BYTES, maxEntries = DEFAULT_VERSION_CACHE_ENTRIES) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.#entries.size;
  }

  get byteSize(): number {
    return this.#bytes;
  }

  get(key: string): BotVersion | undefined {
    const cached = this.#entries.get(key);
    if (!cached) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, cached);
    return cached.value;
  }

  set(value: BotVersion, alreadyFrozen = false): void {
    const key = `${value.bot}/${value.version}`;
    const cachedValue = alreadyFrozen ? value : structuredClone(value);
    if (!alreadyFrozen) freeze(cachedValue);
    // The source map counts twice: its text, and the runs it is parsed to once an error is mapped, which live as long
    // as this object (src/runtime/source-map.ts: 12 bytes a run, about what a run takes as UTF-16 text).
    const bytes = 2 * (
      cachedValue.script.length
      + 2 * (cachedValue.sourceMap?.length ?? 0)
      + JSON.stringify(cachedValue.manifest).length
      + (cachedValue.pages ? JSON.stringify(cachedValue.pages).length : 0)
    );
    const existing = this.#entries.get(key);
    if (existing) {
      this.#entries.delete(key);
      this.#bytes -= existing.bytes;
    }
    if (bytes <= this.maxBytes && this.maxEntries > 0) {
      while (this.#entries.size && (this.#bytes + bytes > this.maxBytes || this.#entries.size >= this.maxEntries)) {
        const [oldest, entry] = this.#entries.entries().next().value!;
        this.#entries.delete(oldest);
        this.#bytes -= entry.bytes;
      }
      this.#entries.set(key, { value: cachedValue, bytes });
      this.#bytes += bytes;
    }
  }

  delete(key: string): void {
    const existing = this.#entries.get(key);
    if (!existing) return;
    this.#entries.delete(key);
    this.#bytes -= existing.bytes;
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }
}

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
  readonly objects?: ObjectStore;
  private readonly s3Only: boolean;
  // Immutable bundles are shared to bound heap use during raids; the release pointer is always read fresh unless a short-TTL isolate cache is provided.
  private readonly bundles: VersionBundleCache;
  private readonly releasedMetaCache?: Map<string, { value: VersionMetadata | null; expiresAt: number }>;
  private readonly releasedMetaTtlMs: number;
  // Strictly per-instance (never shared across requests in Workers, avoiding cross-request I/O promise sharing).
  private readonly loading = new Map<string, Promise<BotVersion | null>>();
  constructor(db: pg.Pool, maxBytesOrOptions: number | VersionsOptions = {}) {
    this.db = db;
    if (typeof maxBytesOrOptions === "number") {
      this.bundles = new VersionBundleCache(maxBytesOrOptions, DEFAULT_VERSION_CACHE_ENTRIES);
      this.releasedMetaCache = undefined;
      this.releasedMetaTtlMs = DEFAULT_RELEASED_META_TTL_MS;
      this.objects = undefined;
      this.s3Only = false;
    } else {
      this.bundles = maxBytesOrOptions.bundleCache ?? new VersionBundleCache(
        maxBytesOrOptions.maxBytes ?? DEFAULT_VERSION_CACHE_BYTES,
        maxBytesOrOptions.maxEntries ?? DEFAULT_VERSION_CACHE_ENTRIES,
      );
      this.releasedMetaCache = maxBytesOrOptions.releasedMetaCache;
      this.releasedMetaTtlMs = maxBytesOrOptions.releasedMetaTtlMs ?? DEFAULT_RELEASED_META_TTL_MS;
      this.objects = maxBytesOrOptions.objects;
      this.s3Only = Boolean(maxBytesOrOptions.s3Only && maxBytesOrOptions.objects);
    }
  }

  private blobStore(): ObjectStore | undefined {
    return this.objects ?? getVersionBlobStore(this.db);
  }

  private cacheBundle(value: BotVersion, alreadyFrozen = false): void {
    this.bundles.set(value, alreadyFrozen);
  }

  /** Routing reads fresh unless a short-TTL isolate cache is configured; immutable bundles are always LRU-cached. */
  async releasedMetadata(bot: string): Promise<VersionMetadata | null> {
    if (this.releasedMetaCache) {
      const now = Date.now();
      const hit = this.releasedMetaCache.get(bot);
      if (hit && hit.expiresAt > now) {
        this.releasedMetaCache.delete(bot);
        this.releasedMetaCache.set(bot, hit);
        return hit.value;
      }
      if (hit) this.releasedMetaCache.delete(bot);
    }
    const { rows } = await this.db.query(`select v.version, v.handlers, v.manifest ->> 'storage' as storage,
      (v.manifest ? 'migrations' or v.manifest ? 'sharedMigrations') as has_migrations,
      exists (select 1 from bot_public_servers s where s.bot = r.bot) as has_other_servers,
      exists (select 1 from bot_public_links l where l.bot = r.bot and l."on" and l.blocked_at is null) as public_link_on,
      exists (select 1 from bot_public_links l where l.bot = r.bot and l.blocked_at is not null) as public_blocked from bot_releases r
      join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1`, [bot]);
    const result: VersionMetadata | null = rows[0] ? {
      version: rows[0].version,
      ...(rows[0].handlers ? { handlers: rows[0].handlers } : {}),
      ...(rows[0].storage === "bot" || rows[0].storage === "server" ? { storage: rows[0].storage } : {}),
      ...(rows[0].public_blocked ? { publicBlocked: true as const } : {}),
      ...(rows[0].has_other_servers ? { hasOtherServers: true as const } : {}),
      ...(rows[0].public_link_on ? { publicLinkOn: true as const } : {}),
      ...(rows[0].has_migrations ? { hasMigrations: true as const } : {}),
    } : null;
    if (this.releasedMetaCache) {
      if (this.releasedMetaCache.has(bot)) this.releasedMetaCache.delete(bot);
      else if (this.releasedMetaCache.size >= RELEASED_META_MAX_ENTRIES) {
        const oldest = this.releasedMetaCache.keys().next().value;
        if (oldest !== undefined) this.releasedMetaCache.delete(oldest);
      }
      this.releasedMetaCache.set(bot, { value: result, expiresAt: Date.now() + this.releasedMetaTtlMs });
    }
    return result;
  }

  /** One load per bundle at a time; LRU bounds retained UTF-16 payload and entry overhead. */
  shared(bot: string, version: number): Promise<BotVersion | null> {
    const key = `${bot}/${version}`;
    const cached = this.bundles.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = this.loading.get(key);
    if (pending) return pending;
    const load = this.get(bot, version).then(value => {
      if (!value) return null;
      freeze(value);
      this.cacheBundle(value, true);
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
    // Source preparation (and S3 blob upload) happens with no checked-out connection, and retries with the
    // actual number if another publisher wins. The source callback must reuse its snapshot on retries.
    let encodedBlob: { version: number; key: string; bytes: Uint8Array; sourceMap?: string; pages?: BotVersion["pages"] } | undefined;
    const cleanupIfUnreferenced = async (version: number, key: string) => {
      if (!this.objects) return;
      try {
        const { rowCount } = await this.db.query(
          "select 1 from bot_versions where bot = $1 and version = $2 and blob_key = $3",
          [bot, version, key],
        );
        if (!rowCount) await deleteVersionBlobKey(this.objects, key);
      } catch {
        // Best-effort cleanup only; never mask the publish result or error.
      }
    };
    for (let attempt = 0; attempt < 5; attempt++) {
      const version = (await this.db.query("select coalesce(max(version), 0) + 1 as next from bot_versions where bot = $1", [bot])).rows[0].next as number;
      const from = typeof source === "function" ? await source(version) : source;
      let blobKey: string | null = null;
      if (this.objects) {
        const targetKey = versionBlobKey(bot, version);
        const samePayload = encodedBlob !== undefined
          && encodedBlob.sourceMap === from.sourceMap
          && encodedBlob.pages === from.pages;
        const bytes = samePayload
          ? encodedBlob!.bytes
          : encodeVersionBlob({ script, sourceMap: from.sourceMap, pages: from.pages });
        if (!encodedBlob || encodedBlob.key !== targetKey || !samePayload) {
          const previous = encodedBlob && encodedBlob.key !== targetKey
            ? { version: encodedBlob.version, key: encodedBlob.key }
            : undefined;
          await putVersionBlob(this.objects, bot, version, { script, sourceMap: from.sourceMap, pages: from.pages }, bytes);
          encodedBlob = { version, key: targetKey, bytes, sourceMap: from.sourceMap, pages: from.pages };
          if (previous) void cleanupIfUnreferenced(previous.version, previous.key);
        }
        blobKey = targetKey;
      }
      const writeInline = !this.s3Only || !blobKey;
      try {
        const made = await transaction(this.db, async sql => {
          await sql.query("select pg_advisory_xact_lock(hashtext('bot-versions:' || coalesce(current_schema(), '')), hashtext($1))", [bot]);
          const next = (await sql.query("select coalesce(max(version), 0) + 1 as next from bot_versions where bot = $1", [bot])).rows[0].next as number;
          if (next !== version) return null;
          const { rows } = await sql.query(`
            insert into bot_versions (bot, version, script, manifest, source_hash, snapshot, commit_sha, released_by, rolled_back_from, handlers, parent_version, label, pages, source_map, blob_key)
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, (select version from bot_releases where bot = $1), $11, $12, $13, $14)
            returning extract(epoch from created_at) * 1000 as created_at`,
            [
              bot,
              version,
              writeInline ? script : null,
              JSON.stringify(manifest),
              from.sourceHash ?? null,
              from.snapshot ?? null,
              from.commitSha ?? null,
              from.releasedBy ?? null,
              from.rolledBackFrom ?? null,
              from.handlers ?? null,
              from.label ?? null,
              writeInline && from.pages ? JSON.stringify(from.pages) : null,
              writeInline ? (from.sourceMap ?? null) : null,
              blobKey,
            ]);
          if (from.pages?.some(page => !isGeneratedPage(page))) {
            await sql.query("update app_bots set page_made_at = coalesce(page_made_at, now()) where bot = $1", [bot]);
          }
          return { bot, version, script, ...(from.sourceMap ? { sourceMap: from.sourceMap } : {}), manifest, ...(from.pages ? { pages: from.pages } : {}), ...(from.handlers ? { handlers: from.handlers } : {}), createdAt: Math.round(Number(rows[0].created_at)) };
        });
        if (made) {
          this.cacheBundle(made);
          return made;
        }
      } catch (error) {
        const conflict = error as { code?: string; constraint?: string };
        if (conflict.code !== "23505" || conflict.constraint !== "bot_versions_pkey") {
          if (encodedBlob) void cleanupIfUnreferenced(encodedBlob.version, encodedBlob.key);
          throw error;
        }
      }
    }
    if (encodedBlob) void cleanupIfUnreferenced(encodedBlob.version, encodedBlob.key);
    throw new ApiError(409, "version_conflict", "The bot's version changed during all five publish attempts. Try publishing again.");
  }

  /**
   * Take back a version that was made for a publish a plan limit refused (src/api/bots.ts), its label with it, so the
   * same publish works once there is room. Never one that is or was live: true when it was taken back. Its number is
   * the next version's again, which never ran either.
   */
  async discard(bot: string, version: number): Promise<boolean> {
    const discarded = await transaction(this.db, async sql => {
      await sql.query("select pg_advisory_xact_lock(hashtext('bot-versions:' || coalesce(current_schema(), '')), hashtext($1))", [bot]);
      const { rows } = await sql.query<{ blob_key: string | null }>(`delete from bot_versions v where v.bot = $1 and v.version = $2
          and not exists (select 1 from bot_releases r where r.bot = $1 and r.version = $2)
          and not exists (select 1 from bot_versions w where w.bot = $1 and w.parent_version = $2)
          and not exists (select 1 from manager_briefs t where t.bot = $1 and t.released_version = $2)
        returning v.blob_key`, [bot, version]);
      return rows[0] ?? null;
    });
    if (!discarded) return false;
    this.bundles.delete(`${bot}/${version}`);
    if (discarded.blob_key && this.objects) await deleteVersionBlobKey(this.objects, discarded.blob_key).catch(() => {});
    return true;
  }

  /**
   * Keep the handlers of a version made before they were kept, once worked out (src/app/dispatcher.ts), never over ones
   * it has: whether they were kept.
   */
  async fillHandlers(bot: string, version: number, handlers: HandlerName[]): Promise<boolean> {
    const { rowCount } = await this.db.query("update bot_versions set handlers = $3 where bot = $1 and version = $2 and handlers is null", [bot, version, handlers]);
    if (rowCount) this.releasedMetaCache?.delete(bot);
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
      this.releasedMetaCache?.delete(bot);
      return (await this.get(bot, version, client))!;
    }
    const { rowCount } = await client.query(`
      insert into bot_releases (bot, version) select bot, version from bot_versions where bot = $1 and version = $2
      on conflict (bot) do update set version = excluded.version, released_at = now()`, [bot, version]);
    if (!rowCount) throw new Error(`Bot ${bot} has no version ${version}`);
    // A shared bot's briefs (src/api/bot-managers.ts): this release names those whose saved code it first takes in.
    await client.query(RECORD_RELEASED, [bot, version]);
    this.releasedMetaCache?.delete(bot);
    return (await this.get(bot, version, client))!;
  }

  /** A version as the runtime runs it: its script with its source map, which stays on the server (BotVersion.sourceMap). */
  async get(bot: string, version: number, client: pg.Pool | pg.PoolClient = this.db): Promise<BotVersion | null> {
    const { rows } = await client.query(`
      select version, blob_key, script, source_map, manifest, pages, handlers, extract(epoch from created_at) * 1000 as created_at from bot_versions where bot = $1 and version = $2`, [bot, version]);
    const row = rows[0];
    if (!row) return null;
    const blob = await loadVersionBlob(this.blobStore(), row);
    return { bot, version: row.version, script: blob.script, ...(blob.sourceMap ? { sourceMap: blob.sourceMap } : {}), manifest: row.manifest, ...(blob.pages ? { pages: blob.pages } : {}), ...(row.handlers ? { handlers: row.handlers } : {}), createdAt: Math.round(Number(row.created_at)) };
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
    const { rows } = await this.db.query(`select v.version, v.manifest, v.pages, v.blob_key from bot_releases r
      join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1`, [bot]);
    const row = rows[0];
    if (!row) return null;
    const pages = await loadVersionPages(this.blobStore(), row);
    return { version: row.version, manifest: row.manifest, ...(pages ? { pages } : {}) };
  }

  /** Clear the in-memory bundle LRU cache (used by tests exercising cold-cache loading). */
  clearCache(): void {
    this.bundles.clear();
  }
}

function freeze(value: object): void {
  for (const child of Object.values(value)) if (child && typeof child === "object") freeze(child);
  Object.freeze(value);
}
