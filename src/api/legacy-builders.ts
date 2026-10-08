/**
 * Clearing out what one camel-builder per user replaced (scripts/drop-bot-builders.ts): the per-bot builder agents,
 * each with its old conversation and its own /workspace volume, and their definition. Bots' draft volumes (which
 * camel-builder mounts), saved code, versions, data and apps stay, and so do the per-user agents and their definition.
 *
 * Environments share a camelRun tenant, so what is whose is told by keys: an agent's own, and a definition's, which
 * camelRun turns into its id (`def_` and sha256 of `<tenant>:<key>`, camelai-run src/definitions.ts). A definition's
 * "host" is only where its tools are now: before definition keys were per environment, environments shared
 * `camel-bots-builder`, and a dev node could point it at its tunnel.
 * - This environment's per-bot agents: `builder-<bot>` for each bot in this database.
 * - This environment's per-bot definition: its key's (`legacyDefinitionKey`), or a "camel-bots builder" one whose tools
 *   are at its host (or an alias) or that made one of its agents; deleted once no agent is made from it.
 * - Orphans (only when asked, and only from production): `builder-b<16 hex>` agents whose bot is in no row here:
 *   deleted bots', or another environment's (all of them from before one agent per user).
 * - Other environments (only the hosts named, never this one's or production's): their per-user agents
 *   (`camel-builder-<8 hex of sha256(host)>-<user>`) and every agent made from their builder definitions (their keys',
 *   `definitionKey` and `legacyDefinitionKey` of the host), then those definitions. Refused while any of those agents
 *   is running or connected, unless forced: a tunnel's agents are its developer's current chats.
 * Per-user agents of this environment or production never go.
 */

import { createHash } from "node:crypto";
import type { AgentRuntime, AgentSummary } from "@camelai/run";
import type { Db } from "../db.ts";
import { PRODUCTION_URL, definitionKey, legacyAgentKey, legacyDefinitionKey, userAgentKey } from "./builder.ts";

/** The per-bot builder definition's name, and camel-builder's: definitions by other names are never touched. */
const LEGACY_NAME = "camel-bots builder";
const BUILDER_NAME = "camel-builder";
const LEGACY_KEY = /^builder-(b[0-9a-f]{16})$/;
const HOST = /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/;

export interface LegacyCleanupDeps {
  db: Db;
  runtime: AgentRuntime;
  /** For the operator's calls the SDK has no method for (deleting an agent, a definition's agents). */
  camelRun: { url: string; apiKey: string; fetch?: typeof globalThis.fetch };
  /** This environment's public URL and aliases: what is this environment's. */
  publicUrl: string;
  publicAliases?: string[];
}

export interface LegacyCleanupOptions {
  /** Report what would go, and delete nothing. */
  dryRun?: boolean;
  /** Also per-bot agents whose bot is not in this database. Only from production. */
  orphans?: boolean;
  /** Other environments' hosts (a dead dev tunnel's, `abc.trycloudflare.com`) whose builder agents and definitions go. */
  otherHosts?: string[];
  /** Clear `otherHosts` even when some of their agents are running or connected. */
  force?: boolean;
  /** Each item as it is decided, deleted or fails: a run that stops later has said what it did. */
  onItem?: (item: LegacyItem) => void;
}

/** What happened to an item: in a dry run, `would delete`; definitions agents are still made from are `kept`. */
export type ItemStatus = "deleted" | "would delete" | "failed" | "kept";
export interface AgentItem {
  kind: "agent" | "orphan" | "other";
  id: string;
  key: string | null;
  /** This database's bot it was for (kind agent). */
  bot?: string;
  /** Its definition's tools host now (orphans), or the host named (others). */
  host?: string | null;
  running: boolean;
  connected: boolean;
  status: ItemStatus;
  error?: string;
}
export interface DefinitionItem { kind: "definition"; id: string; name: string; host: string | null; agents: number; status: ItemStatus; error?: string }
/** A builder definition in the tenant, as found: listed by every run. */
export interface BuilderItem { kind: "builder"; id: string; name: string; host: string | null; agents: number; ours: boolean; candidate: boolean }
export type LegacyItem = AgentItem | DefinitionItem | BuilderItem;

export interface LegacyCleanup {
  dryRun: boolean;
  builders: BuilderItem[];
  agents: AgentItem[];
  orphans: AgentItem[];
  others: AgentItem[];
  /** This environment's per-bot definitions and the named hosts' builder definitions: deleted, or kept and why. */
  definitions: DefinitionItem[];
  /** Other hosts builder definitions in the tenant have their tools at (not production's, not this environment's). */
  hosts: string[];
  failed: Array<{ id: string; error: string }>;
}

/** A host as typed (`abc.example`, `https://abc.example/`, `ABC.example.:443`), normalized; null when it isn't one. */
export function normalizeHost(value: string): string | null {
  const raw = value.trim();
  if (!/^[a-z0-9]/i.test(raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ""))) return null;
  let host: string;
  try { host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).host; } catch { return null; }
  host = host.replace(/:443$/, "").replace(/\.$/, "").replace(/\.:/, ":");
  return HOST.test(host) ? host : null;
}

/** Production's: its host, and any other camelai.com name (its aliases). */
const isProductionHost = (host: string) => host === "camelai.com" || host.endsWith(".camelai.com");

/** The host a definition's tools are at, when they all are at one. */
function definitionHost(definition: { mcpServers?: Record<string, unknown>[] }): string | null {
  const hosts = (definition.mcpServers ?? []).map(server => { try { return normalizeHost(new URL(String(server.url)).host) ?? ""; } catch { return ""; } });
  return hosts.length && hosts[0] && hosts.every(host => host === hosts[0]) ? hosts[0] : null;
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function dropLegacyAgents(deps: LegacyCleanupDeps, options: LegacyCleanupOptions = {}): Promise<LegacyCleanup> {
  const dryRun = options.dryRun ?? false;
  const emit = (item: LegacyItem) => options.onItem?.(item);
  const ours = new Set([deps.publicUrl, ...(deps.publicAliases ?? [])].map(url => normalizeHost(new URL(url).host)!));
  const production = new URL(deps.publicUrl).origin === PRODUCTION_URL;
  if (options.orphans && !production) {
    throw new Error("Orphans are cleared only from production: from anywhere else they would include production's own per-bot agents");
  }
  const otherHosts: string[] = [];
  for (const value of options.otherHosts ?? []) {
    const host = normalizeHost(value);
    if (!host) throw new Error(`Not a host: ${JSON.stringify(value)}`);
    if (ours.has(host) || isProductionHost(host)) throw new Error(`${host} is this environment's or production's: it is never cleared as another environment`);
    if (!otherHosts.includes(host)) otherHosts.push(host);
  }
  const call = async (method: string, path: string) => {
    const response = await (deps.camelRun.fetch ?? fetch)(new URL(path, deps.camelRun.url), { method, headers: { authorization: `Bearer ${deps.camelRun.apiKey}` } });
    if (!response.ok && response.status !== 404) throw new Error(`camelRun answered ${method} ${path} with ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response;
  };
  /** The live agents made from a definition. */
  const madeFrom = async (definition: string): Promise<string[]> => {
    const response = await call("GET", `/v1/definitions/${encodeURIComponent(definition)}/agents`);
    return response.status === 404 ? [] : ((await response.json()) as Array<{ id: string }>).map(agent => agent.id);
  };

  const [{ rows }, agents, definitions, { tenant }] = await Promise.all([
    deps.db.query<{ bot: string }>("select bot from app_bots order by bot"),
    deps.runtime.listAgents(),
    deps.runtime.definitions(),
    deps.runtime.me(),
  ]);
  /** The ids of an environment's builder definitions, from their keys, as camelRun makes them. */
  const keyed = (publicUrl: string) => [legacyDefinitionKey(publicUrl), definitionKey(publicUrl)]
    .map(key => `def_${createHash("sha256").update(`${tenant}:${key}`).digest("hex").slice(0, 20)}`);
  const bots = new Set(rows.map(row => row.bot));
  const byKey = new Map(agents.flatMap(agent => agent.key ? [[agent.key, agent] as const] : []));
  // The builder definitions (per-bot and per-user, any environment's), where their tools are now, and what each made.
  const builders = definitions.filter(definition => definition.name === LEGACY_NAME || definition.name === BUILDER_NAME)
    .map(definition => ({ id: definition.id, name: definition.name, host: definitionHost(definition) }));
  const made = new Map<string, string[]>();
  const madeBy = new Map<string, (typeof builders)[number]>();
  for (const definition of builders) {
    made.set(definition.id, await madeFrom(definition.id));
    for (const id of made.get(definition.id)!) madeBy.set(id, definition);
  }
  // Whose a per-user agent is: this environment's and production's (whose keys have no host part) never go.
  const userPrefix = (publicUrl: string) => userAgentKey(publicUrl, "0").slice(0, -1);
  const isUserKey = (key: string | null, prefix: string) => !!key?.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length));
  const isProtected = (key: string | null) => isUserKey(key, userPrefix(deps.publicUrl)) || isUserKey(key, userPrefix(PRODUCTION_URL));
  const item = (kind: AgentItem["kind"], agent: AgentSummary, extra: Partial<AgentItem>): AgentItem =>
    ({ kind, id: agent.id, key: agent.key, ...extra, running: !!agent.running, connected: !!agent.connected, status: dryRun ? "would delete" : "deleted" });
  const report: LegacyCleanup = { dryRun, builders: [], agents: [], orphans: [], others: [], definitions: [], hosts: [], failed: [] };

  for (const bot of bots) {
    const agent = byKey.get(legacyAgentKey(bot));
    if (agent) report.agents.push(item("agent", agent, { bot }));
  }
  // This environment's definitions: by its keys, at its host, or the maker of one of its agents (per-bot, or per-user).
  const ownKeyed = new Set(keyed(deps.publicUrl));
  const isOurs = (definition: (typeof builders)[number]) => ownKeyed.has(definition.id) || (!!definition.host && ours.has(definition.host)) ||
    (made.get(definition.id) ?? []).some(id => report.agents.some(agent => agent.id === id) || isUserKey(agents.find(agent => agent.id === id)?.key ?? null, userPrefix(deps.publicUrl)));
  const ourDefinitions = new Set(builders.filter(isOurs).map(definition => definition.id));
  if (options.orphans) {
    for (const agent of agents) {
      const bot = LEGACY_KEY.exec(agent.key ?? "")?.[1];
      if (bot && !bots.has(bot)) report.orphans.push(item("orphan", agent, { host: madeBy.get(agent.id)?.host ?? null }));
    }
  }
  const listed = new Set([...report.agents, ...report.orphans].map(agent => agent.id));
  // The named environments: their per-user agents, and whatever their builder definitions made (but this database's
  // bots' per-bot agents, which are listed above).
  const theirDefinitions = new Map(otherHosts.map(host => [host, new Set(keyed(`https://${host}`).filter(id => !ourDefinitions.has(id)))]));
  for (const host of otherHosts) {
    const prefix = userPrefix(`https://${host}`);
    for (const agent of agents) {
      const maker = madeBy.get(agent.id);
      const theirs = isUserKey(agent.key, prefix) || (!!maker && theirDefinitions.get(host)!.has(maker.id));
      const ourBot = bots.has(LEGACY_KEY.exec(agent.key ?? "")?.[1] ?? "");
      if (!theirs || ourBot || isProtected(agent.key) || listed.has(agent.id)) continue;
      report.others.push(item("other", agent, { host }));
      listed.add(agent.id);
    }
  }
  // A dry run lists them, with whether each is running or connected; a run refuses to delete what's alive.
  const live = report.others.filter(agent => agent.running || agent.connected);
  if (live.length && !options.force && !dryRun) {
    throw new Error(`${live.length} of the named hosts' agents are running or connected (${live.slice(0, 5).map(agent => agent.key ?? agent.id).join(", ")}): `
      + "they are someone's current chats. Clear a host only once its developer confirms the tunnel is gone (--force to clear it anyway).");
  }
  const offered = (definition: (typeof builders)[number]) => !!definition.host && !ourDefinitions.has(definition.id) && !ours.has(definition.host) && !isProductionHost(definition.host);
  report.hosts = [...new Set(builders.filter(offered).map(definition => definition.host!))].sort();
  // This environment's per-bot definitions, and the named environments' builder definitions.
  const candidates = builders.filter(definition => (definition.name === LEGACY_NAME && ourDefinitions.has(definition.id)) ||
    otherHosts.some(host => theirDefinitions.get(host)!.has(definition.id)));
  for (const definition of builders) {
    const listing: BuilderItem = {
      kind: "builder", ...definition, agents: made.get(definition.id)?.length ?? 0, ours: ourDefinitions.has(definition.id), candidate: candidates.includes(definition),
    };
    report.builders.push(listing);
    emit(listing);
  }
  for (const agent of [...report.agents, ...report.orphans, ...report.others]) {
    if (!dryRun) {
      // An operator's call: an agent's own token cannot delete it. Its own workspace goes with it; mounted volumes stay.
      await call("DELETE", `/v1/agents/${encodeURIComponent(agent.id)}`).catch(error => {
        Object.assign(agent, { status: "failed", error: messageOf(error) });
        report.failed.push({ id: agent.id, error: messageOf(error) });
      });
    }
    emit(agent);
  }
  const gone = new Set([...report.agents, ...report.orphans, ...report.others].filter(agent => agent.status !== "failed").map(agent => agent.id));
  for (const definition of candidates) {
    const entry: DefinitionItem = { kind: "definition", ...definition, agents: 0, status: dryRun ? "would delete" : "deleted" };
    try {
      entry.agents = (await madeFrom(definition.id)).filter(id => !gone.has(id)).length;
      if (entry.agents) entry.status = "kept";
      else if (!dryRun) {
        await deps.runtime.deleteDefinition(definition.id).catch((error: { status?: number }) => { if (error.status !== 404) throw error; });
      }
    } catch (error) {
      Object.assign(entry, { status: "failed", error: messageOf(error) });
      report.failed.push({ id: definition.id, error: messageOf(error) });
    }
    report.definitions.push(entry);
    emit(entry);
  }
  return report;
}
