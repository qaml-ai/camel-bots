// Moderation's tables, and the queries most files share (each file keeps its own small ones). Every key starts with
// guild_id; bot-wide rows use guild_id ''. Migrations are append-only: add a new one at the end.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  // The first version's tables, kept so a bot built from it upgrades cleanly (nothing reads them now).
  "create table if not exists moderation_warnings (guild_id text not null, id integer not null, user_id text not null, moderator_id text not null default '', reason text not null, rule text not null default '', at integer not null, primary key (guild_id, id))",
  "create index if not exists moderation_warnings_user on moderation_warnings (guild_id, user_id, at)",
  "create table if not exists moderation_recent (guild_id text not null, user_id text not null, text_key text not null, count integer not null, first_at integer not null, primary key (guild_id, user_id))",
  // A server's rules, gentle start, ping list and counters, as JSON by key; bot-wide ones (the AI's pause and spend,
  // the breaker counts) under guild_id ''. Read in one query per message.
  "create table if not exists moderation_server (guild_id text not null, key text not null, value text not null, primary key (guild_id, key))",
  // Every person's message, for a day ("Keep message text for"): deleted-message logs, edits, context, raids, undo.
  "create table if not exists moderation_messages (guild_id text not null, message_id text not null, channel_id text not null, user_id text not null, user_name text not null default '', at integer not null, until integer not null, text text not null, text_key text not null, reply_to text not null default '', files text not null default '', young integer not null default 0, first integer not null default 0, ai text not null default '', hit text not null default '', removed integer not null default 0, cost real not null default 0, primary key (guild_id, message_id))",
  "create index if not exists moderation_messages_user on moderation_messages (guild_id, user_id, at)",
  "create index if not exists moderation_messages_text on moderation_messages (guild_id, text_key, at)",
  "create index if not exists moderation_messages_at on moderation_messages (guild_id, at)",
  "create index if not exists moderation_messages_until on moderation_messages (until)",
  "create index if not exists moderation_messages_wait on moderation_messages (ai, at) where ai = 'wait'",
  // New accounts (and members blocked from appealing).
  "create table if not exists moderation_members (guild_id text not null, user_id text not null, first_seen integer not null, messages integer not null default 0, no_appeals integer not null default 0, primary key (guild_id, user_id))",
  // Cases: one record of something done to a member, numbered per server.
  "create table if not exists moderation_cases (guild_id text not null, case_id integer not null, user_id text not null, user_name text not null default '', user_avatar text not null default '', kind text not null, rule_id text not null default '', strikes integer not null default 0, cleared integer not null default 0, step text not null default '', by_id text not null default '', by_name text not null default '', reason text not null default '', channel_id text not null default '', message_id text not null default '', reply_to text not null default '', text text not null default '', files text not null default '', score real not null default 0, status text not null default 'open', card_id text not null default '', card_channel text not null default '', card_case integer not null default 0, summed integer not null default 0, dm_ok integer not null default -1, appeal text not null default '', timed_out_until integer not null default 0, unban_at integer not null default 0, notes text not null default '', at integer not null, handled_by text not null default '', handled_at integer not null default 0, primary key (guild_id, case_id))",
  "create index if not exists moderation_cases_user on moderation_cases (guild_id, user_id, at)",
  "create index if not exists moderation_cases_card on moderation_cases (guild_id, card_case)",
  "create table if not exists moderation_raids (guild_id text not null, raid_id integer not null, started_at integer not null, last_sign_at integer not null, ends_at integer not null, by text not null default '', signs text not null default '', counts text not null default '{}', raiders text not null default '[]', held text not null default '[]', card_id text not null default '', card_channel text not null default '', state text not null default 'on', primary key (guild_id, raid_id))",
  "create table if not exists moderation_joins (guild_id text not null, at integer not null, user_id text not null, account_at integer not null, primary key (guild_id, at, user_id))",
  "create table if not exists moderation_join_days (guild_id text not null, day text not null, joins integer not null, primary key (guild_id, day))",
  "create table if not exists moderation_logbuf (guild_id text not null, id integer not null, kind text not null, data text not null, at integer not null, primary key (guild_id, id))",
];

/** A cached message, as the checks and logs read it back. */
export interface Cached {
  message_id: string; channel_id: string; user_id: string; user_name: string; at: number; text: string; reply_to: string;
  files: string; young: number; first: number; ai: string; hit: string; removed: number;
}
const CACHED = "message_id, channel_id, user_id, user_name, at, text, reply_to, files, young, first, ai, hit, removed";

export async function cachedMessage(ctx: Ctx, guild: string, message: string): Promise<Cached | null> {
  const [row] = await ctx.sql.query<Cached>(`select ${"message_id, channel_id, user_id, user_name, at, text, reply_to, files, young, first, ai, hit, removed"} from moderation_messages where guild_id = ? and message_id = ?`, guild, message);
  return row ?? null;
}

/** Cached messages by id (a bulk delete, a batch). */
export async function cachedMessages(ctx: Ctx, guild: string, ids: readonly string[]): Promise<Cached[]> {
  return ctx.sql.query<Cached>(
    "select message_id, channel_id, user_id, user_name, at, text, reply_to, files, young, first, ai, hit, removed from moderation_messages where guild_id = ? and message_id in (select value from json_each(?)) order by at",
    guild, JSON.stringify(ids));
}

/** A member's messages since `since` (a scam's or a raider's last 10 minutes), not yet removed. */
export async function messagesOf(ctx: Ctx, guild: string, user: string, since: number): Promise<Cached[]> {
  return ctx.sql.query<Cached>(
    "select message_id, channel_id, user_id, user_name, at, text, reply_to, files, young, first, ai, hit, removed from moderation_messages where guild_id = ? and user_id = ? and at > ? and removed = 0 order by at limit 200",
    guild, user, since);
}

export async function markRemoved(ctx: Ctx, guild: string, ids: readonly string[]): Promise<void> {
  await ctx.sql.exec("update moderation_messages set removed = 1 where guild_id = ? and message_id in (select value from json_each(?))", guild, JSON.stringify(ids));
}

/** One more message from a new account here: how many it has sent here, this one included. */
export async function noteNewAccount(ctx: Ctx, guild: string, user: string, now: number): Promise<number> {
  const [row] = await ctx.sql.query<{ messages: number }>(
    `insert into moderation_members (guild_id, user_id, first_seen, messages) values (?, ?, ?, 1)
     on conflict (guild_id, user_id) do update set messages = moderation_members.messages + 1 returning messages`,
    guild, user, now);
  return row?.messages ?? 1;
}

export { CACHED };
