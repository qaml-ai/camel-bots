// Keeping only what's needed. Keep answers for (90 days) after a decision: answers, AI notes, votes, notes and the
// thread go, and the review card is cut down to its header and decision. A year after: the row (outcome, who decided,
// the reason they were told). Cancelled and expired drafts' rows after 30 days (their answers went at once). Daily,
// stale panels are re-rendered (a code change can't edit them by itself).
import type { Ctx } from "camel-bots";
import type { Job, Sweep } from "../core/index.ts";
import { DAY, ENDED_DAYS, RECORD_DAYS } from "./config.ts";
import { refreshPanels } from "./panel.ts";
import { refreshCard } from "./send.ts";
import type { AppsCore } from "./settings.ts";
import { deleteWritten, getApp, saveApp } from "./store.ts";

export async function sweep(run: Sweep, ctx: Ctx, core: AppsCore): Promise<void> {
  const now = run.at;
  await ctx.sql.exec("delete from applications_apps where status in ('accepted', 'denied', 'withdrawn') and decided_at < ?", now - RECORD_DAYS * DAY);
  await ctx.sql.exec("delete from applications_apps where status in ('cancelled', 'expired') and decided_at < ?", now - ENDED_DAYS * DAY);
  // Keep answers for is at least 7 days: servers with nothing that old have nothing to delete.
  const due = await ctx.sql.query<{ guild_id: string }>(
    "select distinct guild_id from applications_apps where status in ('accepted', 'denied') and answers_deleted_at is null and decided_at < ?", now - 7 * DAY);
  for (const { guild_id: guild } of due) {
    if (core.timeLeft() < 3_000 || core.callsLeft() < 100) return;
    const keep = (await core.settings(guild)).keepAnswers;
    const old = await ctx.sql.query<{ number: number }>(
      "select number from applications_apps where guild_id = ? and status in ('accepted', 'denied') and answers_deleted_at is null and decided_at < ? limit 200", guild, now - keep);
    for (const { number } of old) {
      if (core.timeLeft() < 3_000 || core.callsLeft() < 50) return;
      const app = (await getApp(ctx, guild, number))!;
      await deleteWritten(ctx, guild, number);
      await saveApp(ctx, app, { ai: null, answers_deleted_at: now });
      if (app.thread_id) await core.queue.add(guild, "drop-thread", [{ thread: app.thread_id }], "delete");
      if (app.review_message_id) await core.queue.add(guild, "card", [{ number }], "send");
    }
  }
  if (!run.daily) return;
  for (const { guild_id: guild } of await ctx.sql.query<{ guild_id: string }>("select distinct guild_id from applications_panels")) {
    if (core.timeLeft() < 3_000) return;
    await refreshPanels(ctx, core, guild);
  }
}

/** A queued card edit (`card`): the card as its row says now. */
export async function cardJob(job: Job, ctx: Ctx, core: AppsCore): Promise<void> {
  const app = await getApp(ctx, job.guild, (job.data as { number: number }).number);
  if (app) await refreshCard(ctx, core, app);
}
