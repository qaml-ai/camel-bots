// The hourly sweep (core's `sweep` hook, every server at once): it makes and updates CODE_POSTS, sets again the timer
// of anything more than 10 minutes past its time (a lost alarm, a run that threw), and once a day deletes what §7
// keeps no longer. About 5 queries, and it stops early when the run is short of time.
import type { Ctx } from "camel-bots";
import { COLORS, card, channelMention, parseWhen, userMention, type Sweep } from "../core/index.ts";
import { CODE_POSTS, DEFAULT_TIME, TEXT } from "./config.ts";
import type { AnnounceCore } from "./settings.ts";
import { insertRow, patch, type PostRow } from "./store.ts";
import { checkChannel, passes } from "./channels.ts";
import { sendAlert, setPostTimer } from "./deliver.ts";
import { button, row, say } from "./views.ts";

const LATE_MS = 10 * 60_000;
const DAY = 86_400_000;

export async function sweep(run: Sweep, ctx: Ctx, core: AnnounceCore): Promise<void> {
  await codePosts(ctx, core);
  await repair(ctx, core);
  if (run.daily) await cleanup(ctx);
}

/** CODE_POSTS as rows, by key: a new one's channel is checked first (paused, and staff told, where the bot can't post). */
async function codePosts(ctx: Ctx, core: AnnounceCore): Promise<void> {
  for (const code of CODE_POSTS) {
    if (core.timeLeft() < 5_000) return;
    const zone = await core.timezone(code.guild);
    const read = parseWhen(code.when, Date.now(), zone, { ampm: "am", time: DEFAULT_TIME });
    if ("error" in read) {
      core.log(`CODE_POSTS ${code.key}: "${code.when}" isn't a time I can read (${read.error})`);
      continue;
    }
    const body = code.texts?.length ? code.texts.join("\n---\n") : code.text ?? "";
    const rule = read.repeat ? JSON.stringify(read.repeat) : null;
    const [found] = await ctx.sql.query<PostRow>("select * from announce_posts where guild_id = ? and code_key = ?", code.guild, code.key);
    if (found) {
      // One staff deleted stays deleted; one changed in code takes its new words, channel and time.
      if (found.state === "deleted") continue;
      const moved = found.rule !== rule || found.channel_id !== code.channel;
      await patch(ctx, "announce_posts", code.guild, found.id, { body, title: code.title ?? "", picture: code.picture ?? "", channel_id: code.channel, rule, ...(moved ? { next_at: read.at, zone: read.zone } : {}) });
      if (moved && found.state === "scheduled") await setPostTimer(core, code.guild, found.id, read.at);
      continue;
    }
    const check = await checkChannel(ctx, code.guild, code.channel, true);
    const stamp = Date.now();
    const owner = (await ctx.discord.getServer(code.guild).catch(() => null))?.owner ?? "";
    const id = await insertRow(ctx, "announce_posts", code.guild, {
      channel_id: code.channel, home_channel_id: code.channel, author_id: owner, title: code.title ?? "", body, picture: code.picture ?? "", rule, zone: read.zone,
      next_at: read.at, ping_list: 0, state: passes(check) ? "scheduled" : "paused", reason: passes(check) ? "" : check, code_key: code.key, created_at: stamp, updated_at: stamp,
    });
    if (passes(check)) await setPostTimer(core, code.guild, id, read.at);
    else {
      const text = say(TEXT.alertPaused, { author: userMention(owner), id, name: code.title || code.key, channel: channelMention(code.channel), reason: TEXT.reasons[check] ?? TEXT.reasons.other! });
      await sendAlert(ctx, core, code.guild, [], code.channel, card({ text, color: COLORS.bad, rows: [row(button(`announce:a:${id}:resume`, TEXT.resume, "primary"))] }));
    }
  }
}

/** Anything more than 10 minutes past its time gets its timer set again (the same kind and key, so never a second one). */
async function repair(ctx: Ctx, core: AnnounceCore): Promise<void> {
  const before = Date.now() - LATE_MS;
  const late = [
    ...(await ctx.sql.query<{ guild_id: string; id: number; at: number }>("select guild_id, id, next_at as at from announce_posts where state = 'scheduled' and next_at < ? limit 200", before)).map(row => ({ ...row, kind: "post" })),
    ...(await ctx.sql.query<{ guild_id: string; id: number; at: number }>("select guild_id, id, due_at as at from announce_reminders where state = 'pending' and due_at < ? limit 200", before)).map(row => ({ ...row, kind: "remind" })),
  ];
  for (const row of late) {
    if (core.timeLeft() < 3_000) return;
    await core.timers.set({ guild: row.guild_id, kind: row.kind, key: String(row.id), when: 1_000, data: { at: row.at } });
  }
}

/** What §7 keeps no longer: sent one-offs after 30 days, reminders (and their words) a week after they go off. */
async function cleanup(ctx: Ctx): Promise<void> {
  const now = Date.now();
  await ctx.sql.exec("delete from announce_posts where rule is null and state in ('sent', 'missed', 'failed') and updated_at < ?", now - 30 * DAY);
  await ctx.sql.exec("delete from announce_drafts where expires_at < ?", now);
  await ctx.sql.exec("delete from announce_reminders where state in ('fired', 'done', 'undelivered') and coalesce(done_at, due_at) < ?", now - 7 * DAY);
  await ctx.sql.exec("delete from announce_checks where at < ?", now - DAY);
}
