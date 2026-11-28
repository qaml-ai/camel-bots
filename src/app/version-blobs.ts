import { gunzipSync, gzipSync } from "node:zlib";
import type { Db } from "../db.ts";
import type { ObjectStore } from "../storage/object-store.ts";
import type { BotVersion } from "../types.ts";

/**
 * S3-backed blob storage and shared per-ObjectStore in-memory LRU cache for `bot_versions`
 * payloads (`script`, `source_map`, `pages`).
 *
 * Keys are immutable per `(bot, version)`: `bot-versions/<encoded-bot>/<version>.json.gz`.
 * In-memory caching is byte-bounded (128 MiB / 1,024 entries) with single-flight coalescing so
 * hot bots and secondary readers (healer, profiler, pages, activity, ops queries) share warm RAM
 * and never stampede S3.
 */

export const VERSION_BLOB_CACHE_MAX_BYTES = 128 * 1024 * 1024;
export const VERSION_BLOB_CACHE_MAX_ENTRIES = 1_024;

export interface VersionBlobPayload {
  script: string;
  sourceMap?: string | null;
  pages?: BotVersion["pages"] | null;
}

export interface LoadedVersionBlob {
  script: string;
  sourceMap?: string;
  pages?: BotVersion["pages"];
}

export interface VersionBlobRow {
  blob_key?: string | null;
  script?: string | null;
  source_map?: string | null;
  pages?: BotVersion["pages"] | null;
}

export interface VersionPagesRow {
  blob_key?: string | null;
  inline?: boolean | null;
  script?: string | null;
  pages?: BotVersion["pages"] | null;
}

interface BlobCacheEntry {
  value: LoadedVersionBlob;
  bytes: number;
}

class BlobLru {
  private readonly entries = new Map<string, BlobCacheEntry>();
  private readonly loading = new Map<string, Promise<LoadedVersionBlob>>();
  private bytes = 0;
  private readonly maxBytes: number;
  private readonly maxEntries: number;

  constructor(maxBytes = VERSION_BLOB_CACHE_MAX_BYTES, maxEntries = VERSION_BLOB_CACHE_MAX_ENTRIES) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
  }

  get(key: string): LoadedVersionBlob | undefined {
    const cached = this.entries.get(key);
    if (!cached) return undefined;
    this.entries.delete(key);
    this.entries.set(key, cached);
    return cached.value;
  }

  set(key: string, value: LoadedVersionBlob): void {
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.bytes -= existing.bytes;
    }
    const bytes = estimateBlobBytes(value);
    if (bytes > this.maxBytes || this.maxEntries <= 0) return;
    while (this.entries.size > 0 && (this.bytes + bytes > this.maxBytes || this.entries.size >= this.maxEntries)) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.bytes -= oldest[1].bytes;
    }
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
  }

  delete(key: string): void {
    const existing = this.entries.get(key);
    if (!existing) return;
    this.entries.delete(key);
    this.bytes -= existing.bytes;
  }

  load(key: string, loader: () => Promise<LoadedVersionBlob>): Promise<LoadedVersionBlob> {
    const cached = this.get(key);
    if (cached) return Promise.resolve(cached);
    const inflight = this.loading.get(key);
    if (inflight) return inflight;
    const promise = loader()
      .then(value => {
        this.set(key, value);
        return value;
      })
      .finally(() => {
        if (this.loading.get(key) === promise) this.loading.delete(key);
      });
    this.loading.set(key, promise);
    return promise;
  }
}

const blobCaches = new WeakMap<ObjectStore, BlobLru>();
const dbBlobStores = new WeakMap<object, ObjectStore>();

function cacheFor(objects: ObjectStore): BlobLru {
  let cache = blobCaches.get(objects);
  if (!cache) {
    cache = new BlobLru();
    blobCaches.set(objects, cache);
  }
  return cache;
}

function estimateBlobBytes(blob: LoadedVersionBlob): number {
  return 2 * (
    blob.script.length
    + (blob.sourceMap?.length ?? 0)
    + (blob.pages ? JSON.stringify(blob.pages).length : 0)
  );
}

function normalizeBlob(payload: VersionBlobPayload): LoadedVersionBlob {
  return {
    script: payload.script,
    ...(payload.sourceMap ? { sourceMap: payload.sourceMap } : {}),
    ...(payload.pages ? { pages: payload.pages } : {}),
  };
}

/** Attach an `ObjectStore` to a Postgres pool so secondary readers automatically hydrate offloaded `bot_versions`. */
export function registerVersionBlobStore(db: Db, objects: ObjectStore | null): void {
  if (objects) dbBlobStores.set(db, objects);
  else dbBlobStores.delete(db);
}

/** Return the `ObjectStore` registered for `db`, if any. */
export function getVersionBlobStore(db: object): ObjectStore | undefined {
  return dbBlobStores.get(db);
}

/** Immutable S3 key for a bot version's compressed blob payload. */
export function versionBlobKey(bot: string, version: number): string {
  return `bot-versions/${encodeURIComponent(bot)}/${version}.json.gz`;
}

/** Gzip-encode a version blob payload (`script`, optional `sourceMap`, optional `pages`). */
export function encodeVersionBlob(payload: VersionBlobPayload): Uint8Array {
  const wire: Record<string, unknown> = { script: payload.script };
  if (payload.sourceMap != null) wire.sourceMap = payload.sourceMap;
  if (payload.pages != null) wire.pages = payload.pages;
  const gz = gzipSync(Buffer.from(JSON.stringify(wire), "utf8"));
  return new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength);
}

/** Decode a gzipped version blob payload and validate its shape. */
export function decodeVersionBlob(bytes: Uint8Array): VersionBlobPayload {
  const raw = gunzipSync(bytes).toString("utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || typeof (parsed as { script?: unknown }).script !== "string") {
    throw new Error("Invalid bot_versions blob payload: missing string script");
  }
  const obj = parsed as VersionBlobPayload;
  return {
    script: obj.script,
    ...(obj.sourceMap != null ? { sourceMap: obj.sourceMap } : {}),
    ...(obj.pages != null ? { pages: obj.pages } : {}),
  };
}

/**
 * Upload a version's compressed blob to `objects` and populate the per-`ObjectStore` in-memory LRU cache immediately.
 * Returns the immutable `blobKey`.
 */
export async function putVersionBlob(
  objects: ObjectStore,
  bot: string,
  version: number,
  payload: VersionBlobPayload,
  encoded?: Uint8Array,
): Promise<string> {
  const key = versionBlobKey(bot, version);
  const bytes = encoded ?? encodeVersionBlob(payload);
  await objects.put(key, bytes);
  cacheFor(objects).set(key, normalizeBlob(payload));
  return key;
}

/**
 * Hydrate `{ script, sourceMap?, pages? }` from a `bot_versions` row.
 *
 * Fast path: when inline `row.script != null`, the row is inline-complete (including legitimate `null` `source_map`
 * or `pages`) and is returned directly without touching S3.
 * Offloaded path: when `row.script == null` and `row.blob_key` is set, fetches from `objects` through the
 * single-flight coalesced, byte-bounded per-`ObjectStore` in-memory LRU cache.
 */
export async function loadVersionBlob(
  objects: ObjectStore | undefined,
  row: VersionBlobRow,
): Promise<LoadedVersionBlob> {
  if (row.script != null) {
    return {
      script: row.script,
      ...(row.source_map ? { sourceMap: row.source_map } : {}),
      ...(row.pages ? { pages: row.pages } : {}),
    };
  }
  if (!row.blob_key) {
    throw new Error("bot_versions row has neither inline script nor blob_key");
  }
  if (!objects) {
    throw new Error(`bot_versions blob ${row.blob_key} requires an ObjectStore`);
  }
  const key = row.blob_key;
  return cacheFor(objects).load(key, async () => {
    const bytes = await objects.get(key);
    if (!bytes) throw new Error(`Missing bot_versions blob in object store: ${key}`);
    return normalizeBlob(decodeVersionBlob(bytes));
  });
}

/**
 * Hydrate `pages` for queries that avoid selecting `script` from Postgres (`select pages, blob_key, (script is not null) as inline`).
 * Inline rows return `row.pages ?? null` directly without detoasting `script` or touching S3; offloaded rows read from
 * the warm per-`ObjectStore` blob LRU cache.
 */
export async function loadVersionPages(
  objects: ObjectStore | undefined,
  row: VersionPagesRow,
): Promise<NonNullable<BotVersion["pages"]> | null> {
  if (row.pages != null) {
    return row.pages;
  }
  if (row.inline === true || row.script != null) {
    return null;
  }
  if (!row.blob_key) {
    return null;
  }
  const blob = await loadVersionBlob(objects, { blob_key: row.blob_key, script: null });
  return blob.pages ?? null;
}

/** Best-effort delete of a single blob key (e.g. cleaning up an unreferenced upload after a failed publish). */
export async function deleteVersionBlobKey(objects: ObjectStore | undefined, key: string): Promise<void> {
  if (!objects) return;
  cacheFor(objects).delete(key);
  try {
    await objects.delete(key);
  } catch (error) {
    console.error(JSON.stringify({ type: "version_blob_delete_failed", key, error: error instanceof Error ? error.message : String(error) }));
  }
}

/** Best-effort delete of every stored version blob under `bot-versions/<encoded-bot>/` on bot removal. */
export async function deleteBotVersionBlobs(objects: ObjectStore | undefined, bot: string): Promise<void> {
  if (!objects) return;
  const prefix = `bot-versions/${encodeURIComponent(bot)}/`;
  const cache = cacheFor(objects);
  try {
    for await (const item of objects.list(prefix)) {
      cache.delete(item.key);
      try {
        await objects.delete(item.key);
      } catch (error) {
        console.error(JSON.stringify({ type: "version_blob_delete_failed", bot, key: item.key, error: error instanceof Error ? error.message : String(error) }));
      }
    }
  } catch (error) {
    console.error(JSON.stringify({ type: "version_blobs_list_failed", bot, prefix, error: error instanceof Error ? error.message : String(error) }));
  }
}
