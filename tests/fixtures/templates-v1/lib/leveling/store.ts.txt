// Leveling's tables, and every query on them. Members are keyed by server and user; `name` is their name when they last
// earned XP (so the leaderboard needs no mentions, which would ping everyone on it).
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  "create table if not exists leveling_members (guild_id text not null, user_id text not null, name text not null default '', xp integer not null default 0, level integer not null default 0, last_at integer not null default 0, primary key (guild_id, user_id))",
  "create index if not exists leveling_members_xp on leveling_members (guild_id, xp desc)",
  "create table if not exists leveling_rewards (guild_id text not null, level integer not null, role_id text not null, primary key (guild_id, level))",
];

export type Member = { user_id: string; name: string; xp: number; level: number };
export type Reward = { level: number; role_id: string };

/**
 * Add XP unless they earned some within `cooldownMs`: one statement, which is the whole cost of most messages. Their
 * XP and stored level after it, or null while on cooldown.
 */
export async function addXp(ctx: Ctx, guild: string, user: string, name: string, xp: number, now: number, cooldownMs: number): Promise<{ xp: number; level: number } | null> {
  const [row] = await ctx.sql.query<{ xp: number; level: number }>(
    `insert into leveling_members (guild_id, user_id, name, xp, level, last_at) values (?, ?, ?, ?, 0, ?)
     on conflict (guild_id, user_id) do update set xp = leveling_members.xp + excluded.xp, name = excluded.name, last_at = excluded.last_at
     where leveling_members.last_at <= ? returning xp, level`,
    guild, user, name, xp, now, now - cooldownMs,
  );
  return row ?? null;
}

/** Whether they earned XP within `cooldownMs` (read before fetching their roles, which costs a Discord call). */
export async function onCooldown(ctx: Ctx, guild: string, user: string, now: number, cooldownMs: number): Promise<boolean> {
  const [row] = await ctx.sql.query<{ last_at: number }>("select last_at from leveling_members where guild_id = ? and user_id = ?", guild, user);
  return row !== undefined && row.last_at > now - cooldownMs;
}

export async function getMember(ctx: Ctx, guild: string, user: string): Promise<Member | null> {
  const [row] = await ctx.sql.query<Member>("select user_id, name, xp, level from leveling_members where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

/** Set someone's XP and level (an admin's change); their name too when known. */
export async function setXp(ctx: Ctx, guild: string, user: string, name: string | null, xp: number, level: number): Promise<void> {
  await ctx.sql.exec(
    `insert into leveling_members (guild_id, user_id, name, xp, level) values (?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set xp = excluded.xp, level = excluded.level, name = coalesce(nullif(?, ''), leveling_members.name)`,
    guild, user, name ?? "", xp, level, name ?? "",
  );
}

export async function setLevel(ctx: Ctx, guild: string, user: string, level: number): Promise<void> {
  await ctx.sql.exec("update leveling_members set level = ? where guild_id = ? and user_id = ?", level, guild, user);
}

/** 1 for the most XP in the server. */
export async function rankOf(ctx: Ctx, guild: string, xp: number): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>("select count(*) + 1 as n from leveling_members where guild_id = ? and xp > ?", guild, xp);
  return row?.n ?? 1;
}

/** A page of the leaderboard (most XP first; past the last page, the last), the page it is, and how many have XP. */
export async function leaderboard(ctx: Ctx, guild: string, page: number, size: number): Promise<{ rows: Member[]; page: number; total: number }> {
  const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from leveling_members where guild_id = ? and xp > 0", guild);
  const total = count?.n ?? 0;
  const at = Math.max(0, Math.min(page, Math.ceil(total / size) - 1));
  const rows = await ctx.sql.query<Member>(
    "select user_id, name, xp, level from leveling_members where guild_id = ? and xp > 0 order by xp desc, user_id limit ? offset ?", guild, size, at * size);
  return { rows, page: at, total };
}

/** Members at `level` or above (for role changes across the server), 5,000 at most. */
export async function membersFrom(ctx: Ctx, guild: string, level: number): Promise<Array<{ user_id: string; level: number }>> {
  return ctx.sql.query<{ user_id: string; level: number }>("select user_id, level from leveling_members where guild_id = ? and level >= ? order by user_id limit 5000", guild, level);
}

export async function resetMember(ctx: Ctx, guild: string, user: string): Promise<void> {
  await ctx.sql.exec("delete from leveling_members where guild_id = ? and user_id = ?", guild, user);
}

export async function resetServer(ctx: Ctx, guild: string): Promise<number> {
  return (await ctx.sql.exec("delete from leveling_members where guild_id = ?", guild)).changes;
}

export async function listRewards(ctx: Ctx, guild: string): Promise<Reward[]> {
  return ctx.sql.query<Reward>("select level, role_id from leveling_rewards where guild_id = ? order by level", guild);
}

export async function setReward(ctx: Ctx, guild: string, level: number, role: string | null): Promise<void> {
  if (role === null) await ctx.sql.exec("delete from leveling_rewards where guild_id = ? and level = ?", guild, level);
  else await ctx.sql.exec("insert into leveling_rewards (guild_id, level, role_id) values (?, ?, ?) on conflict (guild_id, level) do update set role_id = excluded.role_id", guild, level, role);
}
