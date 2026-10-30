// Voice's tables, and the queries more than one file uses. Keyed by server; Discord ids are text.
//
// - voice_people: who spoke lately (no words), and who is tuned out (`ignored` 1: they asked, 2: a moderator).
// - voice_calls: the server's call, one row the next call overwrites (hint_at outlives it); `since` 0 is no call.
//   `since` is camel's (a move keeps it); `started` is when this record began (a move starts a new one). Call notes are
//   by `started`, so one channel's notes never hold what was said in another. `outbox`: posts a tool left for the
//   call's chat (JSON), sent on its next speech.
// - voice_chats: text chats with an agent conversation (`voice forget` resets them), and when each was last used.
// - voice_notes (memory.ts), voice_game (scores.ts), voice_lines and voice_summaries (notes.ts, by `started`).
import type { Ctx, Message } from "camel-bots";
import { CHATS_MS, IGNORE_MAX, LINES_MS, OUTBOX_KEEP_MS, OUTBOX_MAX, OUTBOX_MS, PEOPLE_MS, QUIET_CALL_MS, SAVED_NOTES_MS } from "./config.ts";

export const MIGRATIONS = [
  "create table if not exists voice_people (guild_id text not null, user_id text not null, name text not null default '', spoke_at integer not null default 0, ignored integer not null default 0, ignored_at integer not null default 0, crisis_at integer not null default 0, primary key (guild_id, user_id))",
  "create table if not exists voice_calls (guild_id text primary key not null, channel_id text not null, since integer not null default 0, last_speech_at integer not null default 0, last_addressed_at integer not null default 0, hint_at integer not null default 0, notes_line_started integer not null default 0, outbox text not null default '', started integer not null default 0)",
  "create table if not exists voice_notes (guild_id text not null, user_id text not null, id integer not null, text text not null, at integer not null, primary key (guild_id, user_id, id))",
  "create table if not exists voice_game (guild_id text primary key not null, name text not null, channel_id text not null, started_at integer not null, scores text not null)",
  "create table if not exists voice_lines (guild_id text not null, at integer not null, user_id text not null, started integer not null, name text not null, channel_id text not null, text text not null, primary key (guild_id, at, user_id))",
  "create index if not exists voice_lines_call on voice_lines (guild_id, started)",
  "create table if not exists voice_summaries (guild_id text not null, started integer not null, channel_id text not null, ended_at integer not null, people integer not null, minutes integer not null default 0, sections text not null, posted integer not null default 0, written_at integer not null default 0, primary key (guild_id, started))",
  "create table if not exists voice_chats (guild_id text not null, channel_id text not null, at integer not null default 0, primary key (guild_id, channel_id))",
];

export interface CallRow { channel_id: string; since: number; started: number; last_speech_at: number; last_addressed_at: number; hint_at: number; notes_line_started: number; outbox: string }
type Post = { channel: string; message: Message; at: number; keep?: true };

/** Someone spoke: their name and time kept, unless they're tuned out. Whether they are, and their last crisis line. */
export async function heard(ctx: Ctx, guild: string, user: { id: string; name: string }, now: number): Promise<{ ignored: boolean; crisis_at: number }> {
  const [row] = await ctx.sql.query<{ crisis_at: number }>(
    `insert into voice_people (guild_id, user_id, name, spoke_at) values (?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set name = excluded.name, spoke_at = excluded.spoke_at where voice_people.ignored = 0
     returning crisis_at`,
    guild, user.id, user.name, now,
  );
  // No row back: they're tuned out (the update's `where` left their row as it was).
  return row ? { ignored: false, crisis_at: row.crisis_at } : { ignored: true, crisis_at: 0 };
}

/**
 * The call goes on: its row with this speech counted, in one statement. Nothing when the row is of another channel or a
 * minute quiet (the caller asks camel whether this is a new call), and `since` 0 for a row just made.
 */
export async function touchCall(ctx: Ctx, guild: string, channel: string, now: number, addressed: boolean): Promise<CallRow | null> {
  const [row] = await ctx.sql.query<CallRow>(
    `insert into voice_calls (guild_id, channel_id, last_speech_at, last_addressed_at) values (?, ?, ?, ?)
     on conflict (guild_id) do update set last_speech_at = excluded.last_speech_at, last_addressed_at = max(voice_calls.last_addressed_at, excluded.last_addressed_at)
     where voice_calls.channel_id = excluded.channel_id and voice_calls.since > 0 and voice_calls.last_speech_at >= ?
     returning *`,
    guild, channel, now, addressed ? now : 0, now - QUIET_CALL_MS,
  );
  return row ?? null;
}

export async function getCall(ctx: Ctx, guild: string): Promise<CallRow | null> {
  const [row] = await ctx.sql.query<CallRow>("select * from voice_calls where guild_id = ?", guild);
  return row ?? null;
}

/** A call starting (`since`: camel's), or one going on after a quiet spell: the row as it is now. */
export async function saveCall(ctx: Ctx, guild: string, call: Omit<CallRow, "hint_at" | "outbox">): Promise<CallRow> {
  const [row] = await ctx.sql.query<CallRow>(
    `insert into voice_calls (guild_id, channel_id, since, started, last_speech_at, last_addressed_at, notes_line_started) values (?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id) do update set channel_id = excluded.channel_id, since = excluded.since, started = excluded.started, last_speech_at = excluded.last_speech_at,
       last_addressed_at = excluded.last_addressed_at, notes_line_started = excluded.notes_line_started
     returning *`,
    guild, call.channel_id, call.since, call.started, call.last_speech_at, call.last_addressed_at, call.notes_line_started,
  );
  return row!;
}

/** It left: the next speech it hears starts a new call. The how-to line's time stays. */
export async function endCall(ctx: Ctx, guild: string): Promise<void> {
  await ctx.sql.exec("update voice_calls set since = 0, last_speech_at = 0 where guild_id = ?", guild);
}

/**
 * `voice join` brought it into `channel`: the next speech starts a new call record, without the how-to line (the
 * join's reply said how to talk to it).
 */
export async function joinedCall(ctx: Ctx, guild: string, channel: string, now: number): Promise<void> {
  await ctx.sql.exec(
    "insert into voice_calls (guild_id, channel_id, hint_at) values (?, ?, ?) on conflict (guild_id) do update set since = 0, last_speech_at = 0, hint_at = excluded.hint_at",
    guild, channel, now,
  );
}

/** At a call's start: rows past their time, one statement each. */
export async function cleanUp(ctx: Ctx, guild: string, now: number): Promise<void> {
  await ctx.sql.exec("delete from voice_people where guild_id = ? and ignored = 0 and spoke_at < ?", guild, now - PEOPLE_MS);
  await ctx.sql.exec("delete from voice_lines where guild_id = ? and at < ?", guild, now - LINES_MS);
  await ctx.sql.exec("delete from voice_summaries where guild_id = ? and ended_at < ?", guild, now - LINES_MS);
  await ctx.sql.exec("delete from voice_notes where guild_id = ? and at < ?", guild, now - SAVED_NOTES_MS);
}

/** Who spoke in this server's call lately (not those tuned out), newest first. */
export function recentSpeakers(ctx: Ctx, guild: string, after: number): Promise<Array<{ user_id: string; name: string }>> {
  return ctx.sql.query("select user_id, name from voice_people where guild_id = ? and ignored = 0 and spoke_at > ? order by spoke_at desc limit 50", guild, after);
}

/** voice_people.ignored: they asked, or a moderator tuned them out. */
export const SELF = 1, MODERATOR = 2;

/** Whether a person is tuned out of this server's calls: 0 no, SELF or MODERATOR. */
export async function ignoredOf(ctx: Ctx, guild: string, user: string): Promise<number> {
  const [row] = await ctx.sql.query<{ ignored: number }>("select ignored from voice_people where guild_id = ? and user_id = ?", guild, user);
  return row?.ignored ?? 0;
}

/** Who a call tunes out: the first IGNORE_MAX to ask (or be tuned out), so a later one waits for room. */
export async function ignoreList(ctx: Ctx, guild: string): Promise<string[]> {
  const rows = await ctx.sql.query<{ user_id: string }>("select user_id from voice_people where guild_id = ? and ignored > 0 order by ignored_at, user_id limit ?", guild, IGNORE_MAX);
  return rows.map(row => row.user_id);
}

/**
 * Keep a post for the call's next speech: OUTBOX_MAX wait at most, the oldest dropped. A `keep` post (the crisis line)
 * is dropped last and waits OUTBOX_KEEP_MS instead of OUTBOX_MS.
 */
export async function queuePost(ctx: Ctx, guild: string, channel: string, message: Message, now: number, keep = false): Promise<void> {
  const posts: Post[] = [...waitingPosts(await getCall(ctx, guild)), { channel, message, at: now, ...(keep ? { keep: true } : {}) }];
  while (posts.length > OUTBOX_MAX) posts.splice(Math.max(0, posts.findIndex(post => !post.keep)), 1);
  // A server's first call may have no row yet (nobody has spoken in it).
  await ctx.sql.exec("insert into voice_calls (guild_id, channel_id, outbox) values (?, ?, ?) on conflict (guild_id) do update set outbox = excluded.outbox", guild, channel, JSON.stringify(posts));
}

/** The posts waiting for this call's chat (none older than OUTBOX_MS, or OUTBOX_KEEP_MS for a `keep` post), taken out. */
export async function takePosts(ctx: Ctx, guild: string, call: CallRow, now: number): Promise<Message[]> {
  await ctx.sql.exec("update voice_calls set outbox = '' where guild_id = ?", guild);
  return waitingPosts(call).filter(post => post.channel === call.channel_id && post.at >= now - (post.keep ? OUTBOX_KEEP_MS : OUTBOX_MS)).map(post => post.message);
}

const waitingPosts = (call: CallRow | null): Post[] => (call?.outbox ? JSON.parse(call.outbox) as Post[] : []);

/**
 * A text chat has an agent conversation. The usual case is one update; a chat seen for the first time is added, and the
 * chats nobody has used for CHATS_MS are dropped then.
 */
export async function keepChat(ctx: Ctx, guild: string, channel: string, now: number): Promise<void> {
  if ((await ctx.sql.exec("update voice_chats set at = ? where guild_id = ? and channel_id = ?", now, guild, channel)).changes) return;
  await ctx.sql.exec("insert into voice_chats (guild_id, channel_id, at) values (?, ?, ?) on conflict do nothing", guild, channel, now);
  await ctx.sql.exec("delete from voice_chats where guild_id = ? and at < ?", guild, now - CHATS_MS);
}

/** Chats taken out and not reset after all (the run ran short of time): on the list again, for the next run. */
export async function putBackChats(ctx: Ctx, guild: string, channels: readonly string[]): Promise<void> {
  if (channels.length) await ctx.sql.exec("insert into voice_chats (guild_id, channel_id, at) select ?, value, ? from json_each(?) where true on conflict do nothing", guild, Date.now(), JSON.stringify(channels));
}

/** Up to `limit` text chats' channels, the longest unused first, taken out; how many chats are left after them. */
export async function takeChats(ctx: Ctx, guild: string, limit: number): Promise<{ channels: string[]; left: number }> {
  await ctx.sql.exec("delete from voice_chats where guild_id = ? and at < ?", guild, Date.now() - CHATS_MS);
  const rows = limit > 0 ? await ctx.sql.query<{ channel_id: string }>("select channel_id from voice_chats where guild_id = ? order by at, channel_id limit ?", guild, limit) : [];
  if (rows.length) await ctx.sql.exec("delete from voice_chats where guild_id = ? and channel_id in (select channel_id from voice_chats where guild_id = ? order by at, channel_id limit ?)", guild, guild, rows.length);
  const [rest] = await ctx.sql.query<{ n: number }>("select count(*) as n from voice_chats where guild_id = ?", guild);
  return { channels: rows.map(row => row.channel_id), left: rest?.n ?? 0 };
}
