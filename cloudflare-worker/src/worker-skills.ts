/**
 * camel-builder's skills (src/api/skills.ts) on camelRun, kept up to date by the Worker's 1-minute cron, as
 * src/app/node.ts did once at boot. Only the cron calls it: a tick runs on the version deployed when it fires.
 *
 * camelRun hashes a skill its own way (its contentHash never equals skillContentHash), so a sync knows a skill is
 * unchanged only from the hash pair it remembers: what it sent, what camelRun answered. Cron ticks mostly land on fresh
 * isolates, so that memory, and the catalog last written, are kept in ops_state: a tick whose catalog was written
 * less than SKILLS_SYNC_RECHECK_MS ago asks camelRun nothing, and one after a deploy sends only the skills that changed.
 */
import {
  CAMEL_BOTS_SKILL_PREFIX,
  skillCatalogHash,
  syncCamelRunSkills,
  type CamelRunSkillsClient,
  type SkillPackage,
  type SkillSyncCacheEntry,
  type SyncSkillsResult,
} from "../../src/api/skills.ts";
import type { Db } from "../../src/db.ts";

// One GET every ten minutes catches a change made on camelRun by hand, and a tick of the last version, already running
// when a deploy lands, that writes its catalog after the new one did.
export const SKILLS_SYNC_RECHECK_MS = 10 * 60_000;
export const skillsSyncStateKey = (tenantId: string) => `camelrun_skills:${tenantId}`;

export interface BuilderSkillsSyncDeps {
  /** Without Postgres, the hash pairs live in this isolate. */
  db?: Db;
  /** The client for the builder tenant. */
  client: CamelRunSkillsClient;
  tenantId: string;
  catalog: readonly SkillPackage[];
  now: Date;
  signal?: AbortSignal;
  recheckMs?: number;
}

const catalogHashes = new WeakMap<readonly SkillPackage[], string>();
const isolateHashes = new Map<string, Map<string, SkillSyncCacheEntry>>();

function parseStoredState(value: string) {
  let state: unknown;
  try { state = JSON.parse(value); } catch { return undefined; }
  if (!state || typeof state !== "object" || !("catalog" in state) || typeof state.catalog !== "string"
    || !("hashes" in state) || !state.hashes || typeof state.hashes !== "object" || Array.isArray(state.hashes)) {
    return undefined;
  }
  const hashes = new Map<string, SkillSyncCacheEntry>();
  const entries: [string, unknown][] = Object.entries(state.hashes);
  for (const [slug, entry] of entries) {
    if (entry && typeof entry === "object" && "localHash" in entry && typeof entry.localHash === "string"
      && "remoteHash" in entry && typeof entry.remoteHash === "string") {
      hashes.set(slug, { localHash: entry.localHash, remoteHash: entry.remoteHash });
    }
  }
  return { catalog: state.catalog, hashes };
}

/** Returns null while the catalog is fresh, or the sync result (including any camelRun error). */
export async function syncBuilderSkills(deps: BuilderSkillsSyncDeps): Promise<SyncSkillsResult | null> {
  const { db, client, tenantId, catalog, now, signal, recheckMs = SKILLS_SYNC_RECHECK_MS } = deps;
  let catalogHash = catalogHashes.get(catalog);
  if (catalogHash === undefined) {
    catalogHash = skillCatalogHash(catalog);
    catalogHashes.set(catalog, catalogHash);
  }

  const key = skillsSyncStateKey(tenantId);
  let cache: Map<string, SkillSyncCacheEntry>;
  if (db) {
    const { rows: [row] } = await db.query<{ value: string; updated_at: Date }>(
      "select value, updated_at from ops_state where key = $1 limit 1", [key],
    );
    const stored = row && parseStoredState(row.value);
    if (row && stored?.catalog === catalogHash && now.getTime() - new Date(row.updated_at).getTime() < recheckMs) {
      return null;
    }
    cache = stored?.hashes ?? new Map();
  } else {
    cache = isolateHashes.get(tenantId) ?? new Map();
    isolateHashes.set(tenantId, cache);
  }

  const result = await syncCamelRunSkills(client, {
    prefix: CAMEL_BOTS_SKILL_PREFIX, skills: catalog, cache, signal, nonFatal: true,
  });
  if (result.ok && db) {
    const slugs = new Set(catalog.map(skill => skill.slug));
    const hashes = Object.fromEntries([...cache].filter(([slug]) => slugs.has(slug)));
    await db.query(
      `insert into ops_state (key, value, updated_at) values ($1, $2, $3)
       on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [key, JSON.stringify({ catalog: catalogHash, hashes }), now],
    );
  }
  return result;
}
