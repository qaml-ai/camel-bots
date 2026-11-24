// Keeping only what's needed. Keep answers for (90 days) after a decision: answers, AI notes, votes, notes and the
// thread go, and the review card is cut down to its header and decision. A year after: the row (outcome, who decided,
// the reason they were told), with anything still attached to it: at Keep answers for's maximum (365 days) the two fall
// due on the same day, and the row must not go first. Cancelled and expired drafts' rows after 30 days (their answers
// went at once). Daily, stale panels are re-rendered (a code change can't edit them by itself).
import type { Ctx } from "camel-bots";
import type { Sweep } from "../core/index.ts";
import { DAY, ENDED_DAYS, RECORD_DAYS } from "./config.ts";
import { refreshPanels } from "./panel.ts";
import { LEFT_LIMIT, leftPrefix, queueCard, queueCopies, resumeLeft, waitingPrefix } from "./cleanup.ts";
import type { AppsCore } from "./settings.ts";
import { deleteWritten, getApp, saveApp } from "./store.ts";

const catchUpKey = "applications:cleanup-v32:";
const COPY_BATCH = 200;
type OldCopies = { number: number; thread: string; channel: string; message: string; saved: string | null };
const cutDown = "(answers_deleted_at is not null or status = 'withdrawn')";
const oldCopy = `((${cutDown} and review_message_id != '') or
  (thread_id != '' and (answers_deleted_at is not null or status in ('withdrawn', 'cancelled', 'expired'))))`;
/** A server's old copies past its cursor, then the addresses kept for records that expired before the cursor reached them. */
const OLD_COPIES = `select number, thread_id as thread, review_channel as channel,
              case when ${cutDown} then review_message_id else '' end as message, null as saved
         from applications_apps where guild_id = ? and number > ? and ${oldCopy}
       union all
       select value ->> '$.number', value ->> '$.thread', value ->> '$.channel', value ->> '$.message', key
         from kv where key glob ?
       order by number limit ?`;
/** Records about to expire that the catch-up hasn't reached yet: their Discord addresses only. */
const KEEP_EXPIRING = `insert into kv (key, value)
    select ? || guild_id || ':' || number, json_object('guild', guild_id, 'number', number, 'thread', thread_id,
      'channel', review_channel, 'message', case when ${cutDown} then review_message_id else '' end)
    from applications_apps left join kv on kv.key = ? || guild_id
    where kv.value is not 'true' and number > coalesce(cast(kv.value as integer), 0) and ${oldCopy} and
      ((status in ('accepted', 'denied', 'withdrawn') and decided_at < ?) or (status in ('cancelled', 'expired') and decided_at < ?))
    on conflict(key) do nothing`;

/** One batch across this sweep's guilds. A continuation carries only the unused part of the batch. */
export async function catchUp(ctx: Ctx, core: AppsCore, fromGuild = "", remaining = COPY_BATCH): Promise<void> {
  await ctx.kv.get(catchUpKey); // Make the kv table on installations that haven't used it.
  const guilds = await ctx.sql.query<{ guild: string; cursor: string | null; used: number }>(
    `select guild, progress.value as cursor, coalesce(json_array_length(leftovers.value), 0) as used from (
       select guild_id as guild from (select distinct guild_id from applications_apps) g
        left join kv on kv.key = ? || g.guild_id where kv.value is not 'true'
       union select value ->> '$.guild' from kv where key glob ?
     ) left join kv progress on progress.key = ? || guild
       left join kv leftovers on leftovers.key = ? || guild
     where guild >= ? order by guild limit 51`, catchUpKey, waitingPrefix + "*", catchUpKey, leftPrefix, fromGuild);
  for (const [index, { guild, cursor, used }] of guilds.entries()) {
    if (!remaining) return;
    if (index === 50 || core.callsLeft() < 50 || core.timeLeft() < 3_000) {
      await core.timers.set({ guild, kind: "catch-up", key: "v32", when: 1_000, data: remaining, sooner: true });
      return;
    }
    const room = Math.min(remaining, LEFT_LIMIT - used);
    if (room <= 0) continue;
    const resumed = await resumeLeft(ctx, core, guild, room);
    remaining -= resumed;
    const limit = room - resumed;
    if (!limit) continue;
    const rows = await ctx.sql.query<OldCopies>(OLD_COPIES, guild, cursor === "true" ? Number.MAX_SAFE_INTEGER : Number(cursor),
      waitingPrefix + guild + ":[0-9]*", limit + 1);
    const batch = rows.slice(0, limit);
    remaining -= batch.length;
    await queueCopies(ctx, core, guild, "card", batch.filter(r => r.message)
      .map(r => ({ number: r.number, channel: r.channel, message: r.message, catchUp: true })));
    await queueCopies(ctx, core, guild, "drop-thread", batch.filter(r => r.thread)
      .map(r => ({ number: r.number, thread: r.thread, catchUp: true })));
    const saved = batch.flatMap(r => r.saved ? [r.saved] : []);
    if (saved.length) await ctx.sql.exec("delete from kv where key in (select value from json_each(?))", JSON.stringify(saved));
    if (rows.length <= limit) await ctx.kv.set(catchUpKey + guild, true);
    else if (cursor !== "true") {
      // Numbers also advance across records that expired before this batch.
      await ctx.kv.set(catchUpKey + guild, Math.max(Number(cursor), batch[batch.length - 1]!.number));
    }
  }
}

export async function sweep(run: Sweep, ctx: Ctx, core: AppsCore): Promise<void> {
  await catchUp(ctx, core);
  const now = run.at;
  const year = now - RECORD_DAYS * DAY;
  const ended = now - ENDED_DAYS * DAY;
  // Retention still expires records on time. Keep only the Discord addresses the cursor hasn't reached.
  await ctx.sql.exec(KEEP_EXPIRING, waitingPrefix, catchUpKey, year, ended);
  // The rows a year old whose answers were never deleted (Keep answers for was the maximum): their answers, votes and
  // notes go with the row, and their thread and card through the queue. The answers step below only sees rows the row
  // delete leaves, so at the maximum it would otherwise never run.
  const leftover = await ctx.sql.query<{ guild_id: string; number: number; thread_id: string; review_message_id: string; review_channel: string }>(
    "select guild_id, number, thread_id, review_message_id, review_channel from applications_apps where status in ('accepted', 'denied') and answers_deleted_at is null and decided_at < ?", year);
  const byGuild = new Map<string, typeof leftover>();
  for (const row of leftover) byGuild.set(row.guild_id, [...(byGuild.get(row.guild_id) ?? []), row]);
  for (const [guild, rows] of byGuild) {
    const threads = rows.filter(row => row.thread_id).map(row => ({ number: row.number, thread: row.thread_id }));
    const cards = rows.filter(row => row.review_message_id).map(row => ({ number: row.number, channel: row.review_channel, message: row.review_message_id }));
    if (threads.length) await core.queue.add(guild, "drop-thread", threads, "delete");
    if (cards.length) await core.queue.add(guild, "drop-card", cards, "delete");
  }
  if (leftover.length) {
    const written = ["applications_answers", "applications_votes", "applications_notes"].map(table =>
      [
        `delete from ${table} where exists (select 1 from applications_apps a where a.guild_id = ${table}.guild_id`,
        `and a.number = ${table}.number and a.status in ('accepted', 'denied') and a.answers_deleted_at is null and a.decided_at < ?)`,
      ].join(" "));
    for (const statement of written) await ctx.sql.exec(statement, year);
  }
  await ctx.sql.exec("delete from applications_apps where status in ('accepted', 'denied', 'withdrawn') and decided_at < ?", year);
  await ctx.sql.exec("delete from applications_apps where status in ('cancelled', 'expired') and decided_at < ?", ended);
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
      if (app.thread_id) await core.queue.add(guild, "drop-thread", [{ number, thread: app.thread_id }], "delete");
      if (app.review_message_id) await queueCard(ctx, core, app);
    }
  }
  if (!run.daily) return;
  for (const { guild_id: guild } of await ctx.sql.query<{ guild_id: string }>("select distinct guild_id from applications_panels")) {
    if (core.timeLeft() < 3_000) return;
    await refreshPanels(ctx, core, guild);
  }
}
