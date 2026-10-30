// Every leveling query. Keep departed members' XP, but leave them off the board.
import type { Ctx } from "camel-bots";
import { RESET_BATCH } from "./config.ts";

export const MIGRATIONS = [
  "create table if not exists leveling_members (guild_id text not null, user_id text not null, name text not null default '', xp integer not null default 0, level integer not null default 0, last_at integer not null default 0, left_at integer not null default 0, was_level integer not null default 0, roles_at integer not null default 0, no_xp integer not null default 0, bonus integer not null default 0, primary key (guild_id, user_id))",
  "create index if not exists leveling_members_xp on leveling_members (guild_id, xp desc, user_id) where left_at = 0",
  "create table if not exists leveling_rewards (guild_id text not null, level integer not null, role_id text not null, role_name text not null default '', primary key (guild_id, level))",
];

export type Member = { user_id: string; name: string; xp: number; level: number; left_at: number };
export type Reward = { level: number; role_id: string; role_name: string };
export type RoleFlags = { last_at: number; roles_at: number; no_xp: number; bonus: number };

/** The cooldown and XP change in one statement. A message also proves they are still here. */
export async function addXp(ctx: Ctx, guild: string, user: string, name: string, xp: number, now: number, cooldownMs: number): Promise<{ xp: number; level: number } | null> {
  const [row] = await ctx.sql.query<{ xp: number; level: number }>(
    `insert into leveling_members (guild_id, user_id, name, xp, last_at) values (?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set xp = leveling_members.xp + excluded.xp,
       name = excluded.name, last_at = excluded.last_at, left_at = 0
     where leveling_members.last_at <= ? returning xp, level`,
    guild, user, name, xp, now, now - cooldownMs,
  );
  return row ?? null;
}

export async function roleFlags(ctx: Ctx, guild: string, user: string): Promise<RoleFlags | null> {
  const [row] = await ctx.sql.query<RoleFlags>("select last_at, roles_at, no_xp, bonus from leveling_members where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

export async function saveFlags(ctx: Ctx, guild: string, user: string, now: number, noXp: boolean, bonus: boolean): Promise<void> {
  await ctx.sql.exec(
    `insert into leveling_members (guild_id, user_id, roles_at, no_xp, bonus, last_at) values (?, ?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set roles_at = excluded.roles_at, no_xp = excluded.no_xp, bonus = excluded.bonus,
       last_at = case when excluded.no_xp then excluded.last_at else leveling_members.last_at end, left_at = 0`,
    guild, user, now, noXp ? 1 : 0, bonus ? 1 : 0, noXp ? now : 0,
  );
}

export async function getMember(ctx: Ctx, guild: string, user: string): Promise<Member | null> {
  const [row] = await ctx.sql.query<Member>("select user_id, name, xp, level, left_at from leveling_members where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

export async function setXp(ctx: Ctx, guild: string, user: string, name: string | null, xp: number, level: number): Promise<void> {
  await ctx.sql.exec(
    `insert into leveling_members (guild_id, user_id, name, xp, level) values (?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set xp = excluded.xp, level = excluded.level,
       name = coalesce(nullif(?, ''), leveling_members.name)`,
    guild, user, name ?? "", xp, level, name ?? "",
  );
}

export async function setLevel(ctx: Ctx, guild: string, user: string, level: number): Promise<void> {
  await ctx.sql.exec("update leveling_members set level = ? where guild_id = ? and user_id = ?", level, guild, user);
}

export async function setLeft(ctx: Ctx, guild: string, user: string, at: number): Promise<void> {
  await ctx.sql.exec("update leveling_members set left_at = ? where guild_id = ? and user_id = ?", at, guild, user);
}

export async function rankOf(ctx: Ctx, guild: string, xp: number): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>("select count(*) + 1 as n from leveling_members where guild_id = ? and left_at = 0 and xp > ?", guild, xp);
  return row?.n ?? 1;
}

export async function leaderboard(ctx: Ctx, guild: string, page: number, size: number): Promise<{ rows: Member[]; page: number; total: number }> {
  const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from leveling_members where guild_id = ? and left_at = 0 and xp > 0", guild);
  const total = count?.n ?? 0;
  const at = Math.max(0, Math.min(page, Math.ceil(total / size) - 1));
  const rows = await ctx.sql.query<Member>(
    "select user_id, name, xp, level, left_at from leveling_members where guild_id = ? and left_at = 0 and xp > 0 order by xp desc, user_id limit ? offset ?", guild, size, at * size);
  return { rows, page: at, total };
}

export async function walkPage(ctx: Ctx, guild: string, after: string, from: number, size: number): Promise<Array<{ user_id: string; level: number }>> {
  return ctx.sql.query<{ user_id: string; level: number }>(
    "select user_id, level from leveling_members where guild_id = ? and user_id > ? and left_at = 0 and (level >= ? or was_level >= ?) order by user_id limit ?",
    guild, after, from, from, size,
  );
}

export async function countXp(ctx: Ctx, guild: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>("select count(*) as n from leveling_members where guild_id = ? and (xp > 0 or level > 0)", guild);
  return row?.n ?? 0;
}

/** Zero XP in bounded batches, keeping old levels until reward roles are removed. */
export async function zeroBatch(ctx: Ctx, guild: string): Promise<number> {
  return (await ctx.sql.exec(
    `update leveling_members set was_level = max(was_level, level), xp = 0, level = 0
     where rowid in (select rowid from leveling_members where guild_id = ? and (xp > 0 or level > 0) limit ?)`, guild, RESET_BATCH,
  )).changes;
}

/** Each batch writes at most one change per row: delete zero rows, then clear survivors' old levels. */
export async function cleanBatch(ctx: Ctx, guild: string): Promise<number> {
  const removed = (await ctx.sql.exec(
    "delete from leveling_members where rowid in (select rowid from leveling_members where guild_id = ? and xp = 0 and level = 0 limit ?)", guild, RESET_BATCH,
  )).changes;
  if (removed === RESET_BATCH) return removed;
  const cleared = (await ctx.sql.exec(
    "update leveling_members set was_level = 0 where rowid in (select rowid from leveling_members where guild_id = ? and was_level != 0 limit ?)", guild, RESET_BATCH - removed,
  )).changes;
  return removed + cleared;
}

export async function listRewards(ctx: Ctx, guild: string): Promise<Reward[]> {
  return ctx.sql.query<Reward>("select level, role_id, role_name from leveling_rewards where guild_id = ? order by level", guild);
}

export async function setReward(ctx: Ctx, guild: string, level: number, role: string | null, name = ""): Promise<void> {
  if (role === null) await ctx.sql.exec("delete from leveling_rewards where guild_id = ? and level = ?", guild, level);
  else await ctx.sql.exec("insert into leveling_rewards (guild_id, level, role_id, role_name) values (?, ?, ?, ?) on conflict (guild_id, level) do update set role_id = excluded.role_id, role_name = excluded.role_name", guild, level, role, name);
}
