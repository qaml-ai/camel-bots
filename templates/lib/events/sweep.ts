// The hourly sweep (core's `sweep` hook, every server at once): an event step more than 10 minutes past its time gets
// its timer set again (a lost alarm, a run that threw), and once a day events 30 days over go, with their sign-ups.
import type { Ctx } from "camel-bots";
import type { Sweep } from "../core/index.ts";
import type { EventsCore } from "./settings.ts";

export async function sweep(run: Sweep & { after?: number }, ctx: Ctx, core: EventsCore): Promise<void> {
  const late = await ctx.sql.query<{ guild_id: string; id: number; cursor: number; next_step: string; next_at: number }>(
    "select rowid as cursor, guild_id, id, next_step, next_at from events_events where rowid > ? and next_step is not null and next_at < ? order by rowid limit 100", run.after ?? 0, Date.now() - 600_000);
  let after = run.after ?? 0;
  const again = () => core.timers.set({ guild: "", kind: "sweep", key: "next", when: 1_000, data: { ...run, after } });
  for (const event of late) {
    if (core.callsLeft() < 50 || core.timeLeft() < 3_000) return again();
    // The same kind and key, so never a second timer.
    await core.timers.set({ guild: event.guild_id, kind: "event", key: String(event.id), when: 1_000, data: { step: event.next_step, at: event.next_at } });
    after = event.cursor;
  }
  if (late.length === 100) return again();
  if (!run.daily) return;
  const now = Date.now();
  await ctx.sql.exec("delete from events_events where state in ('ended', 'cancelled') and ends_at < ?", now - 30 * 86_400_000);
  await ctx.sql.exec("delete from events_rsvps where not exists (select 1 from events_events e where e.guild_id = events_rsvps.guild_id and e.id = events_rsvps.event_id)");
  await ctx.sql.exec("delete from events_drafts where expires_at < ?", now);
  await ctx.sql.exec("delete from events_checks where at < ?", now - 86_400_000);
}
