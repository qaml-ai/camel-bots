// The hourly sweep, across every server: today's AI spend added up from the cache rows, then tidying. Message text
// goes after "Keep message text for" (each row knows when), the cache stays under its row cap, a removed message's
// text leaves its case after 30 days and cases after a year, and joins, raids and the log buffer go when old.
import { cleanAppeals } from "./appeal-inbox.ts";
import type { Ctx } from "camel-bots";
import type { Sweep } from "../core/index.ts";
import { CACHE_ROWS, CASE_DAYS, CASE_TEXT_DAYS, YOUNG_MS } from "./config.ts";
import { readServer } from "./server.ts";
import { tallySpend } from "./ai.ts";
import type { ModCore } from "./settings.ts";

const DAY = 86_400_000;

export async function sweep(run: Sweep, ctx: Ctx, core: ModCore): Promise<void> {
  await tallySpend(ctx, await readServer(ctx, ""));
  const now = run.at;
  if (core.storage === "server" && run.daily) await cleanAppeals(ctx, null, now);
  // Old message text, 5,000 rows a statement while the sweep has time.
  for (let i = 0; i < 20 && core.timeLeft() > 6_000; i++) {
    const { changes } = await ctx.sql.exec("delete from moderation_messages where rowid in (select rowid from moderation_messages where until < ? limit 5000)", now);
    if (changes < 5000) break;
  }
  const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from moderation_messages");
  if ((count?.n ?? 0) > CACHE_ROWS) {
    await ctx.sql.exec("delete from moderation_messages where rowid in (select rowid from moderation_messages order by until limit ?)", Math.min(20_000, count!.n - CACHE_ROWS));
  }
  await ctx.sql.exec("update moderation_cases set text = '', appeal = '', user_avatar = '' where rowid in (select rowid from moderation_cases where at < ? and (text != '' or appeal != '' or user_avatar != '') limit 5000)", now - CASE_TEXT_DAYS * DAY);
  if (run.daily) {
    await ctx.sql.exec("delete from moderation_cases where rowid in (select rowid from moderation_cases where at < ? limit 5000)", now - CASE_DAYS * DAY);
    await ctx.sql.exec("delete from moderation_join_days where day < ?", new Date(now - 8 * DAY).toISOString().slice(0, 10));
    await ctx.sql.exec("delete from moderation_raids where started_at < ?", now - 90 * DAY);
    await ctx.sql.exec("delete from moderation_members where first_seen < ? and no_appeals = 0", now - YOUNG_MS - 90 * DAY);
  }
  await ctx.sql.exec("delete from moderation_joins where at < ?", now - 3_600_000);
}
