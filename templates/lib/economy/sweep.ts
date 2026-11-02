// The daily sweep (core's hourly `sweep`, on its daily run), across every server: it settles what was left hanging (a
// timed shop role whose timer never fired), then deletes rows past their keep time, in batches while the run has time,
// carrying on the next day. Pruning never touches a balance: each change was recorded once, and old records just go.
import type { Ctx } from "camel-bots";
import type { Sweep } from "../core/index.ts";
import { DAY } from "./format.ts";
import { takeShopRole } from "./shop.ts";
import type { EconomyCore } from "./settings.ts";

/** How long rows are kept: day totals, log lines, and requests after they're done. */
export const KEEP = { days: 35, logMs: 180 * DAY, requestsMs: 30 * DAY } as const;
/** Rows one statement deletes (each statement's LIMIT). */
const BATCH = 2_000;

export async function sweep(run: Sweep, ctx: Ctx, core: EconomyCore): Promise<void> {
  if (!run.daily) return;
  const now = run.at;
  // A timed role an hour past its end: its timer was missed. Taken back now (or by the queue).
  const late = await ctx.sql.query<{ guild_id: string; user_id: string; role_id: string }>(
    "select guild_id, user_id, role_id from economy_roles where expires_at is not null and expires_at < ? limit 200", now - 3_600_000);
  for (const row of late) {
    // Out of time or platform calls: what is left waits for tomorrow's run (each take-back may also queue a job).
    if (core.timeLeft() < 5_000 || core.callsLeft() < 100) return;
    await ctx.sql.exec("delete from economy_roles where guild_id = ? and user_id = ? and role_id = ?", row.guild_id, row.user_id, row.role_id);
    await takeShopRole(ctx, core, row.guild_id, row.user_id, row.role_id);
  }
  // Day numbers differ by a day at most between time zones: a day kept a little longer is fine.
  const prunes: Array<[string, number]> = [
    ["delete from economy_days where rowid in (select rowid from economy_days where day < ? limit 2000)", Math.floor(now / DAY) - KEEP.days],
    ["delete from economy_log where rowid in (select rowid from economy_log where at < ? limit 2000)", now - KEEP.logMs],
    ["delete from economy_pending where rowid in (select rowid from economy_pending where expires_at < ? limit 2000)", now],
    ["delete from economy_requests where rowid in (select rowid from economy_requests where status = 'done' and done_at < ? limit 2000)", now - KEEP.requestsMs],
  ];
  for (const [statement, before] of prunes) {
    while (core.timeLeft() > 3_000 && core.callsLeft() > 100 && (await ctx.sql.exec(statement, before)).changes >= BATCH) continue;
  }
}
