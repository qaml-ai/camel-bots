// The hourly sweep (core's `sweep` hook, every server at once): it makes and updates CODE_POSTS, sets again the timer
// of anything more than 10 minutes past its time (a lost alarm, a run that threw), and once a day deletes what §7
// keeps no longer. About 5 queries, and it stops early when the run is short of time.
import type { Ctx } from "camel-bots";
import { channelMention, isBusy, parseWhen, userMention, type Sweep } from "../core/index.ts";
import { CODE_POSTS, DEFAULT_TIME, TEXT } from "./config.ts";
import type { AnnounceCore } from "./settings.ts";
import { deleteRow, getRow, insertRow, patch, type PostRow } from "./store.ts";
import { checkChannel, passes } from "./channels.ts";
import { LOST_TIMER, mendPost, postAlert, setPostTimer } from "./deliver.ts";
import { pictureOK } from "./composer.ts";
import { button, row, say } from "./views.ts";

const LATE_MS = 10 * 60_000;
const DAY = 86_400_000;

type Progress = Sweep & { stage?: number; after?: number };
export async function sweep(run: Progress, ctx: Ctx, core: AnnounceCore): Promise<void> {
  const again = async (stage: number, after: number) => {
    await core.timers.set({ guild: "", kind: "sweep", key: "next", when: 1_000, data: { ...run, stage, after } });
  };
  if (!run.stage && !(await codePosts(ctx, core, run.after ?? 0, after => again(0, after)))) return;
  for (let stage = Math.max(1, run.stage ?? 1); stage <= 2; stage++) {
    const table = stage === 1 ? "announce_posts" : "announce_reminders";
    const where = stage === 1 ? LOST_TIMER : "state = 'pending' and due_at < ?";
    const before = Date.now() - LATE_MS;
    let after = run.stage === stage ? run.after ?? 0 : 0;
    const statement = `select rowid as cursor, * from ${table} where rowid > ? and ${where} order by rowid limit 100`;
    const rows = await ctx.sql.query<PostRow & { cursor: number; due_at: number }>(statement, after, before, ...(stage === 1 ? [before] : []));
    for (const row of rows) {
      if (core.callsLeft() < 50 || core.timeLeft() < 3_000) return again(stage, after);
      if (stage === 1) await mendPost(core, row);
      else await core.timers.set({ guild: row.guild_id, kind: "remind", key: String(row.id), when: 1_000, data: { at: row.due_at } });
      after = row.cursor;
    }
    if (rows.length === 100) return again(stage, after);
  }
  if (run.daily) await cleanup(ctx);
}

/** CODE_POSTS as rows, by key: a new one's channel is checked first (paused, and staff told, where the bot can't post). */
async function codePosts(ctx: Ctx, core: AnnounceCore, after: number, again: (after: number) => Promise<void>): Promise<boolean> {
  for (let index = after; index < CODE_POSTS.length; index++) {
    if (core.callsLeft() < 70 || core.timeLeft() < 5_000) { await again(index); return false; }
    const code = CODE_POSTS[index]!;
    if (!pictureOK(code.picture ?? "")) { core.log(`CODE_POSTS ${code.key}: ${TEXT.badPicture}`); continue; }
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
      const sameRule = (value: string | null) => value ? JSON.stringify(JSON.parse(value), (key, part) => key === "anchor" ? undefined : part) : null;
      const moved = sameRule(found.rule) !== sameRule(rule) || found.code_when !== code.when || found.code_zone !== zone;
      const changed = moved || found.body !== body || found.title !== (code.title ?? "") || found.picture !== (code.picture ?? "") || found.channel_id !== code.channel;
      if (!changed) continue;
      await patch(ctx, "announce_posts", code.guild, found.id, {
        body, title: code.title ?? "", picture: code.picture ?? "", channel_id: code.channel,
        ...(moved ? { rule, next_at: read.at, zone: read.zone, code_when: code.when, code_zone: zone, retry_at: null, retry_for: null, fails: 0 } : {}),
      });
      if (moved && found.state === "scheduled") await setPostTimer(core, code.guild, found.id, read.at);
      continue;
    }
    const check = await checkChannel(ctx, core, code.guild, code.channel, true);
    if (check === "busy") continue;
    const stamp = Date.now();
    const owner = (await ctx.discord.getServer(code.guild).catch(error => { if (isBusy(error)) throw error; return null; }))?.owner ?? "";
    const id = await insertRow(ctx, "announce_posts", code.guild, {
      channel_id: code.channel, home_channel_id: code.channel, author_id: owner, title: code.title ?? "", body, picture: code.picture ?? "", rule, zone: read.zone,
      next_at: read.at, ping_list: 0, state: passes(check) ? "scheduled" : "paused", reason: passes(check) ? "" : check, code_key: code.key, code_when: code.when, code_zone: zone, created_at: stamp, updated_at: stamp,
    });
    if (passes(check)) await setPostTimer(core, code.guild, id, read.at);
    else {
      const text = say(TEXT.alertPaused, { author: userMention(owner), id, name: code.title || code.key, channel: channelMention(code.channel), reason: TEXT.reasons[check] ?? TEXT.reasons.other! });
      await postAlert(ctx, core, (await getRow<PostRow>(ctx, "announce_posts", code.guild, id))!, text, [row(button(`announce:a:${id}:resume`, TEXT.resume, "primary"))]);
    }
  }
  const kept = new Set(CODE_POSTS.map(code => `${code.guild}:${code.key}`));
  const rows = await ctx.sql.query<Pick<PostRow, "id" | "guild_id" | "code_key">>("select id, guild_id, code_key from announce_posts where code_key is not null");
  for (const post of rows) {
    if (kept.has(`${post.guild_id}:${post.code_key}`)) continue;
    if (core.callsLeft() < 70 || core.timeLeft() < 3_000) { await again(CODE_POSTS.length); return false; }
    await deleteRow(ctx, "announce_posts", post.guild_id, post.id);
    await core.timers.cancel({ guild: post.guild_id, kind: "post", key: String(post.id) });
    await core.problem(post.guild_id, `post-${post.id}`, null);
  }
  return true;
}

/** What §7 keeps no longer: sent one-offs after 30 days, reminders (and their words) a week after they go off. */
async function cleanup(ctx: Ctx): Promise<void> {
  const now = Date.now();
  await ctx.sql.exec("delete from announce_posts where rule is null and state in ('sent', 'missed', 'failed') and coalesce(last_at, updated_at) < ?", now - 30 * DAY);
  await ctx.sql.exec("delete from announce_drafts where expires_at < ?", now);
  await ctx.sql.exec("delete from announce_reminders where state in ('fired', 'done', 'undelivered') and coalesce(done_at, due_at) < ?", now - 7 * DAY);
  await ctx.sql.exec("delete from announce_checks where at < ?", now - DAY);
}
