// Every leveling query. Keep departed members' XP, but leave them off the board.
import type { Ctx } from "camel-bots";
import { RESET_BATCH } from "./config.ts";

export const MIGRATIONS = [
  "create table if not exists leveling_members (guild_id text not null, user_id text not null, name text not null default '', xp integer not null default 0, level integer not null default 0, last_at integer not null default 0, left_at integer not null default 0, was_level integer not null default 0, roles_at integer not null default 0, no_xp integer not null default 0, bonus integer not null default 0, primary key (guild_id, user_id))",
  "create index if not exists leveling_members_xp on leveling_members (guild_id, xp desc) where left_at = 0",
  "create table if not exists leveling_rewards (guild_id text not null, level integer not null, role_id text not null, role_name text not null default '', primary key (guild_id, level))",
  "create table if not exists leveling_resets (guild_id text primary key not null, started_at integer not null)",
];

export type Member = { user_id: string; name: string; xp: number; level: number; left_at: number };
export type Reward = { level: number; role_id: string; role_name: string };
export type RoleFlags = { last_at: number; roles_at: number; no_xp: number; bonus: number };

// A reset still zeroing must not erase later earnings. These expressions run inside the existing upsert, not a
// read on every message. Old XP is zeroed before earning; last_at then keeps later batches from zeroing it again.

/** The cooldown and XP change in one statement. A message also proves they are still here. */
export async function addXp(ctx: Ctx, guild: string, user: string, name: string, xp: number, now: number, cooldownMs: number): Promise<{ xp: number; level: number } | null> {
  const [row] = await ctx.sql.query<{ xp: number; level: number }>(
    `insert into leveling_members (guild_id, user_id, name, xp, level, last_at) values (?, ?, ?, ?, 0, max(?, coalesce((select started_at + 1 from leveling_resets where guild_id = ?), 0)))
     on conflict (guild_id, user_id) do update set
       xp = case when exists (select 1 from leveling_resets where guild_id = excluded.guild_id and leveling_members.last_at <= started_at) then excluded.xp else leveling_members.xp + excluded.xp end,
       level = case when exists (select 1 from leveling_resets where guild_id = excluded.guild_id and leveling_members.last_at <= started_at) then 0 else leveling_members.level end,
       was_level = case when exists (select 1 from leveling_resets where guild_id = excluded.guild_id and leveling_members.last_at <= started_at) then max(leveling_members.was_level, leveling_members.level) else leveling_members.was_level end,
       name = excluded.name, last_at = excluded.last_at, left_at = 0
     where leveling_members.last_at <= ? returning xp, level`,
    guild, user, name, xp, now, guild, now - cooldownMs,
  );
  return row ?? null;
}

export async function roleFlags(ctx: Ctx, guild: string, user: string): Promise<RoleFlags | null> {
  const [row] = await ctx.sql.query<RoleFlags>("select last_at, roles_at, no_xp, bonus from leveling_members where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

export async function saveFlags(ctx: Ctx, guild: string, user: string, now: number, noXp: boolean, bonus: boolean): Promise<void> {
  await ctx.sql.exec(
    `insert into leveling_members (guild_id, user_id, roles_at, no_xp, bonus, last_at) values (?, ?, ?, ?, ?, case when ? then max(?, coalesce((select started_at + 1 from leveling_resets where guild_id = ?), 0)) else 0 end)
     on conflict (guild_id, user_id) do update set roles_at = excluded.roles_at, no_xp = excluded.no_xp, bonus = excluded.bonus,
       xp = case when exists (select 1 from leveling_resets where guild_id = excluded.guild_id and leveling_members.last_at <= started_at) and excluded.no_xp then 0 else leveling_members.xp end,
       level = case when exists (select 1 from leveling_resets where guild_id = excluded.guild_id and leveling_members.last_at <= started_at) and excluded.no_xp then 0 else leveling_members.level end,
       was_level = case when exists (select 1 from leveling_resets where guild_id = excluded.guild_id and leveling_members.last_at <= started_at) and excluded.no_xp then max(leveling_members.was_level, leveling_members.level) else leveling_members.was_level end,
       last_at = case when excluded.no_xp then excluded.last_at else leveling_members.last_at end, left_at = 0`,
    guild, user, now, noXp ? 1 : 0, bonus ? 1 : 0, noXp ? 1 : 0, now, guild,
  );
}

export async function getMember(ctx: Ctx, guild: string, user: string): Promise<Member | null> {
  const [row] = await ctx.sql.query<Member>("select user_id, name, xp, level, left_at from leveling_members where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

export async function setXp(ctx: Ctx, guild: string, user: string, name: string | null, xp: number, level: number): Promise<void> {
  await ctx.sql.exec(
    `insert into leveling_members (guild_id, user_id, name, xp, level, last_at) values (?, ?, ?, ?, ?, coalesce((select started_at + 1 from leveling_resets where guild_id = ?), 0))
     on conflict (guild_id, user_id) do update set xp = excluded.xp, level = excluded.level,
       last_at = max(leveling_members.last_at, excluded.last_at), name = coalesce(nullif(?, ''), leveling_members.name)`,
    guild, user, name ?? "", xp, level, guild, name ?? "",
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

export async function beginReset(ctx: Ctx, guild: string): Promise<void> {
  await ctx.sql.exec("insert into leveling_resets (guild_id, started_at) values (?, ?) on conflict (guild_id) do update set started_at = excluded.started_at", guild, Date.now());
}

export async function endReset(ctx: Ctx, guild: string): Promise<void> {
  await ctx.sql.exec("delete from leveling_resets where guild_id = ?", guild);
}

export async function countPendingXp(ctx: Ctx, guild: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>(
    "select count(*) as n from leveling_members where guild_id = ? and (xp > 0 or level > 0) and last_at <= (select started_at from leveling_resets where guild_id = ?)", guild, guild,
  );
  return row?.n ?? 0;
}

/** Staff XP changes during zeroing start from zero too, before applying their new amount. */
export async function zeroPendingMember(ctx: Ctx, guild: string, user: string): Promise<void> {
  await ctx.sql.exec(
    `update leveling_members set was_level = max(was_level, level), xp = 0, level = 0
     where guild_id = ? and user_id = ? and last_at <= (select started_at from leveling_resets where guild_id = ?)`, guild, user, guild,
  );
}

/** The inline batch uses the original reset query. Later batches exclude members who have earned again. */
export async function zeroBatch(ctx: Ctx, guild: string, later = false): Promise<number> {
  if (later) return (await ctx.sql.exec(
    `update leveling_members set was_level = max(was_level, level), xp = 0, level = 0
     where rowid in (select rowid from leveling_members where guild_id = ? and (xp > 0 or level > 0)
       and last_at <= (select started_at from leveling_resets where guild_id = leveling_members.guild_id) limit ?)`, guild, RESET_BATCH,
  )).changes;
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
