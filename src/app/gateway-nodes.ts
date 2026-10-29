/**
 * Which node holds which Discord connections (app_nodes.gateway), for requests that must go out on one or read what
 * only it has: voice joins (voice.ts) and members' presences (presence.ts). Each gateway node records its shared-app
 * shards and whether it holds own apps' connections at start and when its leases change; a request goes to the live
 * nodes that may hold the connection, each answering `notHere` when it doesn't.
 */

import type pg from "pg";
import type { Snowflake } from "../types.ts";
import { shardOf } from "../discord/index.ts";

/** What app_nodes.gateway says. */
export interface GatewayHeld { shards: number[]; total: number; apps: boolean }

/** Record this node's connections: the shared app's shards here, and whether it holds own apps'. */
export async function registerGateway(db: Pick<pg.Pool, "query">, node: string, shards: Array<{ id: number; total: number }>, apps: boolean): Promise<void> {
  const gateway: GatewayHeld | null = shards.length || apps ? { shards: shards.map(shard => shard.id), total: shards[0]?.total ?? 0, apps } : null;
  await db.query("update app_nodes set gateway = $2 where node = $1", [node, gateway && JSON.stringify(gateway)]);
}

/** The other live nodes that may hold the connection for `app` (the shared app: its shard for `guild`), newest first. */
export async function gatewayNodes(db: Pick<pg.Pool, "query">, node: string, sharedAppId: Snowflake, app: Snowflake, guild: Snowflake): Promise<Array<{ node: string; url: string }>> {
  const { rows } = await db.query<{ node: string; url: string; gateway: GatewayHeld }>(`
    select a.node, a.url, a.gateway from app_nodes a join nodes n using (node)
    where n.expires_at > now() and a.gateway is not null and a.node <> $1 order by a.updated_at desc`, [node]);
  const shared = app === sharedAppId;
  return rows.filter(row => shared ? row.gateway.total > 0 && row.gateway.shards.includes(shardOf(guild, row.gateway.total)) : row.gateway.apps)
    .map(({ node, url }) => ({ node, url }));
}
