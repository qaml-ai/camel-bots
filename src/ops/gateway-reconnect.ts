import { z } from "zod";
import type { Db } from "../db.ts";
import { ApiError } from "../api/http.ts";
import { scrub } from "./events.ts";

/**
 * Asks shared gateway shard `shardId` to reconnect (`fresh`: a new session, which also brings back a shard that closed
 * fatally). The Workers control plane wires it to the shard's GatewayControlDO; without it there is no such write.
 */
export type GatewayReconnect = (shardId: number, fresh: boolean) => Promise<{ status: number; body: Record<string, unknown> }>;

export const gatewayReconnectInput = z.object({
  shard_id: z.number().int().min(0).max(1023).describe("The shared gateway shard's id (the `gateway` alert or /ops/gateways names it)"),
  fresh: z.boolean().default(true).describe("true: a new Discord session, needed after a fatal close; false: resume"),
  reason: z.string().trim().min(1).max(1000).describe("Why, and who asked: recorded with your signed-in identity"),
}).strict();

/**
 * Reconnect one shared shard as `by` (a team operator's Discord id), audited first in ops_events `ops_gateway_reconnect`
 * (who, via, shard, fresh, reason; no audit, no reconnect), then its outcome added to that row.
 */
export async function reconnectSharedShard(db: Pick<Db, "query">, reconnect: GatewayReconnect,
  input: { shardId: number; fresh: boolean; reason: string; by: string; via: "mcp" | "ops-api" }, node?: string) {
  const { rows: [audit] } = await db.query("insert into ops_events(kind,subject,detail,node) values('ops_gateway_reconnect',$1,$2,$3) returning id",
    [String(input.shardId), { by: input.by, via: input.via, shard: input.shardId, fresh: input.fresh, reason: scrub(input.reason, 1000) }, node ?? null]);
  const outcome = (detail: Record<string, unknown>) => db.query("update ops_events set detail = detail || $2::jsonb where id = $1", [audit.id, JSON.stringify(detail)]);
  try {
    const result = await reconnect(input.shardId, input.fresh);
    await outcome({ outcome: result.status < 300 ? "ok" : "refused", status: result.status }).catch(() => {});
    return result;
  } catch (error) {
    await outcome({ outcome: "failed", error: scrub(error, 200) }).catch(() => {});
    throw error;
  }
}

/** /ops/mcp's `gateway_reconnect`: allowed as `ban` is (team OAuth and OPS_MCP_CODE_USERS). */
export function gatewayReconnectTool(db: Db, reconnect: GatewayReconnect, team: string[], allowed: readonly string[], node?: string) {
  return {
    name: "gateway_reconnect" as const, title: "Reconnect a shared gateway shard",
    description: "WRITE: ask one shared gateway shard (the shared camelBots app's Discord connection) to reconnect. fresh true (the default) starts a new Discord session: the way back for a shard that closed fatally and refuses the cron's restart. Use it ONLY on an operator's explicit request naming the shard; never on your own judgment. Requires team ops OAuth; all three production ops operators have equal access. The required reason is audited with your signed-in identity. " +
      "Answers the shard's bucket name, ok, and its status after the request.",
    input: gatewayReconnectInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args: z.infer<typeof gatewayReconnectInput>, user?: string) {
      if (!user || !team.includes(user) || !allowed.includes(user)) throw new ApiError(403, "forbidden", "Gateway reconnects require OPS_MCP_CODE_USERS and team membership");
      const result = await reconnectSharedShard(db, reconnect, { shardId: args.shard_id, fresh: args.fresh, reason: args.reason, by: user, via: "mcp" }, node);
      if (result.status >= 400) throw new ApiError(result.status, "refused", String(result.body.error ?? `The shard refused (${result.status})`));
      return { shard: args.shard_id, ...result.body };
    },
  };
}
