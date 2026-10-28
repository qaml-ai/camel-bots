// Moderation's tables, and every query on them. Warnings are numbered per server (#1, #2…); `moderator_id` is "" for
// automod's, whose `rule` says which rule caught it. Expired warnings stay (a member's history): they stop counting
// once older than the "Warnings last" setting, read at query time, so a change to it counts for old warnings too.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  "create table if not exists moderation_warnings (guild_id text not null, id integer not null, user_id text not null, moderator_id text not null default '', reason text not null, rule text not null default '', at integer not null, primary key (guild_id, id))",
  "create index if not exists moderation_warnings_user on moderation_warnings (guild_id, user_id, at)",
  "create table if not exists moderation_recent (guild_id text not null, user_id text not null, text_key text not null, count integer not null, first_at integer not null, primary key (guild_id, user_id))",
];

export type Warning = { id: number; user_id: string; moderator_id: string; reason: string; rule: string; at: number };

/** Keep a warning, numbered after the server's last: its number. */
export async function addWarning(ctx: Ctx, guild: string, warning: { user: string; moderator: string; reason: string; rule: string }, now: number): Promise<number> {
  const [row] = await ctx.sql.query<{ id: number }>(
    `insert into moderation_warnings (guild_id, id, user_id, moderator_id, reason, rule, at)
     select ?, coalesce(max(id), 0) + 1, ?, ?, ?, ?, ? from moderation_warnings where guild_id = ? returning id`,
    guild, warning.user, warning.moderator, warning.reason, warning.rule, now, guild,
  );
  return row?.id ?? 0;
}

/** How many warnings a member has from `since` on (0: all of them). */
export async function countActive(ctx: Ctx, guild: string, user: string, since: number): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>("select count(*) as n from moderation_warnings where guild_id = ? and user_id = ? and at >= ?", guild, user, since);
  return row?.n ?? 0;
}

/** A member's warnings from `since` on, newest first, `limit` at most. */
export async function listActive(ctx: Ctx, guild: string, user: string, since: number, limit = 15): Promise<Warning[]> {
  return ctx.sql.query<Warning>(
    "select id, user_id, moderator_id, reason, rule, at from moderation_warnings where guild_id = ? and user_id = ? and at >= ? order by at desc, id desc limit ?",
    guild, user, since, limit);
}

/** Remove one of a member's warnings: whether there was one with that number. */
export async function removeWarning(ctx: Ctx, guild: string, user: string, id: number): Promise<boolean> {
  return (await ctx.sql.exec("delete from moderation_warnings where guild_id = ? and user_id = ? and id = ?", guild, user, id)).changes > 0;
}

/** Remove all of a member's warnings: how many there were. */
export async function clearWarnings(ctx: Ctx, guild: string, user: string): Promise<number> {
  return (await ctx.sql.exec("delete from moderation_warnings where guild_id = ? and user_id = ?", guild, user)).changes;
}

/**
 * Note a member's message for the repeats rule (one statement, one row per member): how many times in a row they have
 * sent the same text (`key`, rules.ts textKey) since the first of them, within `windowMs`. Another text starts over.
 */
export async function noteRepeat(ctx: Ctx, guild: string, user: string, key: string, now: number, windowMs: number): Promise<number> {
  const [row] = await ctx.sql.query<{ count: number }>(
    `insert into moderation_recent (guild_id, user_id, text_key, count, first_at) values (?, ?, ?, 1, ?)
     on conflict (guild_id, user_id) do update set
       count = case when moderation_recent.text_key = excluded.text_key and moderation_recent.first_at > ? then moderation_recent.count + 1 else 1 end,
       first_at = case when moderation_recent.text_key = excluded.text_key and moderation_recent.first_at > ? then moderation_recent.first_at else excluded.first_at end,
       text_key = excluded.text_key
     returning count`,
    guild, user, key, now, now - windowMs, now - windowMs,
  );
  return row?.count ?? 1;
}
