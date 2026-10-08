/**
 * Clearing out what one camel-builder per user replaced (scripts/drop-bot-builders.ts): the per-bot builder agents,
 * each with its old conversation and its own /workspace volume, and their definition. Bots' draft volumes (which
 * camel-builder mounts), saved code, versions, data and apps stay, and so do the per-user agents and their definition.
 *
 * Environments share a camelRun tenant, so what is whose is told by keys and by where a definition's tools are:
 * - this environment's per-bot agents: `builder-<bot>` for each bot in this database;
 * - orphans (only when asked): `builder-b<16 hex>` agents whose bot is in no row here: deleted bots', or another
 *   environment's (all of them from before one agent per user), each listed with the host its definition's tools are at;
 * - this environment's per-bot definition: "camel-bots builder", its tools at this environment's host, deleted once
 *   no agent is made from it;
 * - other environments (only the hosts named, never this one's or production's): their per-user agents
 *   (`camel-builder-<8 hex of sha256(host)>-<user>`) and every agent made from their builder definitions (those whose
 *   tools are at that host), then those definitions. Per-user agents of this environment or production never go.
 */

import type { AgentRuntime } from "@camelai/run";
import type { Db } from "../db.ts";
import { PRODUCTION_URL, legacyAgentKey, userAgentKey } from "./builder.ts";

/** The per-bot builder definition's name, and camel-builder's: definitions by other names are never touched. */
const LEGACY_NAME = "camel-bots builder";
const BUILDER_NAME = "camel-builder";
const LEGACY_KEY = /^builder-(b[0-9a-f]{16})$/;
const HOST = /^[a-z0-9.-]+(:\d{1,5})?$/;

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
  /** Also per-bot agents whose bot is not in this database. */
  orphans?: boolean;
  /** Other environments' hosts (a dev tunnel's, `abc.trycloudflare.com`) whose builder agents and definitions go. */
  otherHosts?: string[];
}

export interface LegacyCleanup {
  dryRun: boolean;
  /** This environment's per-bot agents. */
  agents: Array<{ bot: string; key: string; id: string }>;
  /** With `orphans`: per-bot agents whose bot is not in this database, and the host their definition's tools are at. */
  orphans: Array<{ key: string; id: string; host: string | null }>;
  /** With `otherHosts`: those environments' agents. */
  others: Array<{ host: string; key: string | null; id: string }>;
  /** Definitions deleted (or that would be). */
  definitions: Array<{ id: string; name: string; host: string }>;
  /** Definitions left because agents are still made from them. */
  kept: Array<{ id: string; name: string; host: string; agents: number }>;
  /** Other hosts builder definitions in the tenant have their tools at (not production's): name one in `otherHosts`. */
  hosts: string[];
  /** Deletions camelRun refused. */
  failed: Array<{ id: string; error: string }>;
}

const hostOf = (value: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? new URL(value).host : value.trim().toLowerCase();

/** The host a definition's tools are at, when they all are at one. */
function definitionHost(definition: { mcpServers?: Record<string, unknown>[] }): string | null {
  const hosts = (definition.mcpServers ?? []).map(server => { try { return new URL(String(server.url)).host; } catch { return ""; } });
  return hosts.length && hosts[0] && hosts.every(host => host === hosts[0]) ? hosts[0] : null;
}

export async function dropLegacyAgents(deps: LegacyCleanupDeps, options: LegacyCleanupOptions = {}): Promise<LegacyCleanup> {
  const dryRun = options.dryRun ?? false;
  const ours = new Set([deps.publicUrl, ...(deps.publicAliases ?? [])].map(url => new URL(url).host));
  const production = new URL(PRODUCTION_URL).host;
  const otherHosts = [...new Set((options.otherHosts ?? []).map(hostOf))];
  for (const host of otherHosts) {
    if (!HOST.test(host)) throw new Error(`Not a host: ${JSON.stringify(host)}`);
    if (ours.has(host) || host === production) throw new Error(`${host} is this environment's or production's: it is never cleared as another environment`);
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

  const [{ rows }, agents, definitions] = await Promise.all([
    deps.db.query<{ bot: string }>("select bot from app_bots order by bot"),
    deps.runtime.listAgents(),
    deps.runtime.definitions(),
  ]);
  const bots = new Set(rows.map(row => row.bot));
  const byKey = new Map(agents.flatMap(agent => agent.key ? [[agent.key, agent] as const] : []));
  // The builder definitions (per-bot and per-user, any environment's), where their tools are, and what each made.
  const builders = definitions.filter(definition => definition.name === LEGACY_NAME || definition.name === BUILDER_NAME)
    .map(definition => ({ id: definition.id, name: definition.name, host: definitionHost(definition) }));
  const madeBy = new Map<string, (typeof builders)[number]>();
  for (const definition of builders) for (const id of await madeFrom(definition.id)) madeBy.set(id, definition);
  // Whose a per-user agent is: this environment's and production's (whose keys have no host part) never go.
  const userPrefix = (publicUrl: string) => userAgentKey(publicUrl, "0").slice(0, -1);
  const isUserKey = (key: string | null, prefix: string) => !!key?.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length));
  const isProtected = (key: string | null) => isUserKey(key, userPrefix(deps.publicUrl)) || isUserKey(key, userPrefix(PRODUCTION_URL));
  const report: LegacyCleanup = { dryRun, agents: [], orphans: [], others: [], definitions: [], kept: [], hosts: [], failed: [] };

  for (const bot of bots) {
    const agent = byKey.get(legacyAgentKey(bot));
    if (agent) report.agents.push({ bot, key: agent.key!, id: agent.id });
  }
  if (options.orphans) {
    for (const agent of agents) {
      const bot = LEGACY_KEY.exec(agent.key ?? "")?.[1];
      if (bot && !bots.has(bot)) report.orphans.push({ key: agent.key!, id: agent.id, host: madeBy.get(agent.id)?.host ?? null });
    }
  }
  const listed = new Set([...report.agents, ...report.orphans].map(agent => agent.id));
  // The named environments: their per-user agents, and whatever their builder definitions made (but this database's
  // bots' per-bot agents, which are listed above).
  for (const host of otherHosts) {
    const prefix = userPrefix(`https://${host}`);
    for (const agent of agents) {
      const theirs = isUserKey(agent.key, prefix) || madeBy.get(agent.id)?.host === host;
      const ourBot = bots.has(LEGACY_KEY.exec(agent.key ?? "")?.[1] ?? "");
      if (!theirs || ourBot || isProtected(agent.key) || listed.has(agent.id)) continue;
      report.others.push({ host, key: agent.key, id: agent.id });
      listed.add(agent.id);
    }
  }
  report.hosts = [...new Set(builders.flatMap(definition => definition.host && !ours.has(definition.host) && definition.host !== production ? [definition.host] : []))].sort();
  // This environment's per-bot definition, and the named environments' builder definitions.
  const candidates = builders.flatMap(definition => definition.host && ((definition.name === LEGACY_NAME && ours.has(definition.host)) || otherHosts.includes(definition.host))
    ? [{ ...definition, host: definition.host }] : []);

  const gone = new Set<string>();
  for (const id of listed) {
    gone.add(id);
    if (dryRun) continue;
    // An operator's call: an agent's own token cannot delete it. Its own workspace goes with it; mounted volumes stay.
    await call("DELETE", `/v1/agents/${encodeURIComponent(id)}`).catch(error => {
      gone.delete(id);
      report.failed.push({ id, error: (error as Error).message });
    });
  }
  for (const definition of candidates) {
    const left = (await madeFrom(definition.id)).filter(id => !gone.has(id));
    if (left.length) {
      report.kept.push({ ...definition, agents: left.length });
      continue;
    }
    report.definitions.push(definition);
    if (dryRun) continue;
    await deps.runtime.deleteDefinition(definition.id).catch((error: { status?: number; message?: string }) => {
      if (error.status !== 404) report.failed.push({ id: definition.id, error: error.message ?? String(error) });
    });
  }
  return report;
}
