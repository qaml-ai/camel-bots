import { z } from "zod";
import type { Db } from "../db.ts";
import { ApiError } from "../api/http.ts";
import { scrub } from "./events.ts";
import * as Q from "./queries.ts";

/**
 * The team's exceptions to the plan database capacity caps (docs/operations/plan-capacity.md), kept in
 * bot_capacity_overrides and read by the dispatcher's botQuotaScope within 60 seconds. `bot` '*' is every bot: its
 * `observe` turns enforcement off everywhere without a deploy.
 */
export const botCapacityInput = z.object({
  action: z.enum(["set", "clear", "list"]).describe("set: give a bot (or every bot, '*') an exception; clear: remove it; list: the exceptions in force"),
  bot: z.string().trim().min(1).max(100).optional().describe("The bot's id or name, or * for every bot. Required for set and clear"),
  capacity: z.enum(["plus", "pro", "observe"]).optional().describe("For set. plus or pro: this bot gets that plan's caps when they are higher than its owner's. observe: its caps are observed and its owner told, but never enforced. With bot *, only observe: the rollback switch"),
  days: z.number().int().min(1).max(365).optional().describe("For set: how many days it lasts (forever if left out)"),
  reason: z.string().trim().min(1).max(1000).optional().describe("Why, and who asked: recorded with your signed-in identity. Required for set and clear"),
}).strict()
  .refine(args => args.action === "list" || (args.bot !== undefined && args.reason !== undefined), { path: ["bot"], message: "set and clear need bot and reason" })
  .refine(args => args.action !== "set" || args.capacity !== undefined, { path: ["capacity"], message: "set needs capacity" })
  .refine(args => !(args.action === "set" && args.bot === "*" && args.capacity !== "observe"), { path: ["capacity"], message: "every bot (*) can only be set to observe" });

export type BotCapacityArgs = z.infer<typeof botCapacityInput>;

export async function botCapacityCommand(db: Db, args: BotCapacityArgs, by: string, node: string | null = null): Promise<Record<string, unknown>> {
  if (args.action === "list") return { overrides: await listOverrides(db) };
  // Audited first, as bans are: no audit, no change.
  const { rows: [audit] } = await db.query<{ id: number }>("insert into ops_events(kind,subject,detail,node) values('ops_bot_capacity',$1,$2,$3) returning id",
    [args.bot, { by, via: "mcp", action: args.action, capacity: args.capacity ?? null, days: args.days ?? null, reason: scrub(args.reason!, 1000) }, node]);
  const outcome = (detail: Record<string, unknown>) => db.query("update ops_events set detail = detail || $2::jsonb where id = $1", [audit!.id, JSON.stringify(detail)]);
  try {
    let bot = "*";
    if (args.bot !== "*") {
      const found = await Q.banTarget(db, "bot", args.bot!);
      if ("error" in found) throw new ApiError(found.status, found.status === 404 ? "not_found" : "ambiguous", found.error);
      bot = found.id;
    }
    if (args.action === "clear") {
      const { rowCount } = await db.query("delete from bot_capacity_overrides where bot = $1", [bot]);
      await outcome({ outcome: "ok", resolved: bot, changed: Boolean(rowCount) }).catch(() => {});
      return { bot, cleared: Boolean(rowCount), takes_effect: "within 60 seconds" };
    }
    const { rows: [row] } = await db.query<{ expires_at: Date | null }>(`
      insert into bot_capacity_overrides (bot, capacity, reason, set_by, set_at, expires_at)
      values ($1, $2, $3, $4, now(), case when $5::int is null then null else now() + make_interval(days => $5::int) end)
      on conflict (bot) do update set capacity = excluded.capacity, reason = excluded.reason, set_by = excluded.set_by,
        set_at = excluded.set_at, expires_at = excluded.expires_at
      returning expires_at`, [bot, args.capacity, scrub(args.reason!, 1000), by, args.days ?? null]);
    await outcome({ outcome: "ok", resolved: bot }).catch(() => {});
    return { bot, capacity: args.capacity, expires_at: row?.expires_at ? new Date(row.expires_at).toISOString() : null, takes_effect: "within 60 seconds" };
  } catch (error) {
    await outcome({ outcome: "failed", error: scrub(error, 200) }).catch(() => {});
    throw error;
  }
}

async function listOverrides(db: Db) {
  const { rows } = await db.query<{ bot: string; bot_name: string | null; capacity: string; reason: string; set_by: string; set_at: Date; expires_at: Date | null }>(`
    select o.bot, d.name as bot_name, o.capacity, o.reason, o.set_by, o.set_at, o.expires_at
    from bot_capacity_overrides o left join discord_bots d on d.bot = o.bot
    where o.expires_at is null or o.expires_at > now()
    order by (o.bot = '*') desc, o.set_at desc limit 500`);
  return rows.map(row => ({ ...row, set_at: new Date(row.set_at).toISOString(), expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null }));
}
