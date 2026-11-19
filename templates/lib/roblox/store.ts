// Roblox's tables, and every query on them. Keys start with guild_id; Discord ids are TEXT, Roblox ids INTEGER (they
// fit 53 bits). What is kept about a person is what Roblox shows publicly (id, names, ranks, the account's date), tied
// to their Discord id only while they're linked. camel's own link is camel's: roblox_people is this server's mirror.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  `create table if not exists roblox_servers (guild_id text primary key not null, setup_at integer not null default 0, setup_by text not null default '',
    preset text not null default '', group_name text not null default '', suggest text not null default '[]',
    panel_channel text not null default '', panel_message text not null default '',
    game_universe integer not null default 0, game_place integer not null default 0, game_name text not null default '', game_message text not null default '',
    game_shown text not null default '', game_peak integer not null default 0, game_peak_at integer not null default 0, game_peak_day text not null default '',
    everyone text not null default '', everyone_last text not null default '')`,
  `create table if not exists roblox_people (guild_id text not null, user_id text not null, status text not null default 'none',
    roblox_id integer not null default 0, roblox_name text not null default '', display_name text not null default '', via text not null default '',
    account_at integer not null default 0, ranks text not null default '{}', main_rank integer not null default -1,
    ranked_group integer not null default 0, ranked_to integer not null default 0, ranked_name text not null default '', ranked_at integer not null default 0,
    checked_at integer not null default 0, named_at integer not null default 0, linked_at integer not null default 0,
    flag text, allowed_by text not null default '', nick text not null default '', nick_blocked integer not null default 0,
    dname text not null default '', left_at integer not null default 0, primary key (guild_id, user_id))`,
  "create index if not exists roblox_people_account on roblox_people (guild_id, roblox_id)",
  "create index if not exists roblox_people_due on roblox_people (guild_id, status, checked_at)",
  `create table if not exists roblox_binds (guild_id text not null, id integer not null, kind text not null, group_id integer not null default 0,
    group_name text not null default '', min_rank integer not null default 0, max_rank integer not null default 0,
    role_id text not null, made integer not null default 0, by text not null default '', at integer not null default 0, primary key (guild_id, id))`,
  `create table if not exists roblox_ranks (guild_id text not null, n integer not null, roblox_id integer not null, user_id text not null default '',
    group_id integer not null, from_rank integer not null, from_name text not null, to_rank integer not null, to_name text not null,
    by text not null default '', reason text not null default '', at integer not null, primary key (guild_id, n))`,
  "create index if not exists roblox_ranks_account on roblox_ranks (guild_id, roblox_id, n)",
  `create table if not exists roblox_pending (guild_id text not null, user_id text not null, group_id integer not null, rank integer not null,
    rank_name text not null default '', role_id text not null, application integer not null, by text not null default '', at integer not null,
    primary key (guild_id, user_id))`,
  `create table if not exists roblox_cards (guild_id text not null, id integer not null, actor text not null, target_roblox integer not null,
    target_user text not null default '', reason text not null default '', made_at integer not null, primary key (guild_id, id))`,
  "create table if not exists roblox_counters (guild_id text not null, name text not null, n integer not null, primary key (guild_id, name))",
  // When they linked this account (linked_at is when they were first seen here, which a changed account keeps).
  "alter table roblox_people add column account_linked_at integer not null default 0",
];

/** A member as this server knows them. `ranks`: their rank and its name in each bound group, by group id. */
export interface Person {
  user_id: string; status: "linked" | "none" | "left"; roblox_id: number; roblox_name: string; display_name: string; via: string;
  account_at: number; ranks: string; main_rank: number; ranked_group: number; ranked_to: number; ranked_name: string; ranked_at: number;
  checked_at: number; named_at: number; linked_at: number; account_linked_at: number; flag: Flag | null; allowed_by: string; nick: string;
  nick_blocked: number; dname: string; left_at: number;
}
/** Why a linked member gets no Roblox roles (until staff press Let in anyway); "unlinked": kept by "Leave them until staff update". */
export type Flag = "young" | "group" | "banned" | "shared" | "unlinked";
export type Ranks = Record<string, [rank: number, name: string]>;

export interface Bind {
  id: number; kind: "rank" | "group" | "guest" | "linked"; group_id: number; group_name: string;
  min_rank: number; max_rank: number; role_id: string; made: number;
}

export interface Server {
  setup_at: number; setup_by: string; preset: string; group_name: string; suggest: string; panel_channel: string; panel_message: string;
  game_universe: number; game_place: number; game_name: string; game_message: string; game_shown: string; game_peak: number;
  game_peak_at: number; game_peak_day: string; everyone: string; everyone_last: string;
}

export function parseRanks(person: Pick<Person, "ranks"> | null): Ranks {
  try { return person ? JSON.parse(person.ranks) as Ranks : {}; } catch { return {}; }
}

export async function getPerson(ctx: Ctx, guild: string, user: string): Promise<Person | null> {
  const [row] = await ctx.sql.query<Person>("select * from roblox_people where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

/** A person with nothing known yet. */
export function blankPerson(user: string): Person {
  return {
    user_id: user, status: "none", roblox_id: 0, roblox_name: "", display_name: "", via: "", account_at: 0, ranks: "{}", main_rank: -1,
    ranked_group: 0, ranked_to: 0, ranked_name: "", ranked_at: 0, checked_at: 0, named_at: 0, linked_at: 0, account_linked_at: 0,
    flag: null, allowed_by: "", nick: "", nick_blocked: 0, dname: "", left_at: 0,
  };
}

/** Write a whole row (a check's result). */
export async function savePerson(ctx: Ctx, guild: string, p: Person): Promise<void> {
  await ctx.sql.exec(
    `replace into roblox_people (guild_id, user_id, status, roblox_id, roblox_name, display_name, via, account_at, ranks, main_rank, ranked_group,
       ranked_to, ranked_name, ranked_at, checked_at, named_at, linked_at, account_linked_at, flag, allowed_by, nick, nick_blocked, dname, left_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    guild, p.user_id, p.status, p.roblox_id, p.roblox_name, p.display_name, p.via, p.account_at, p.ranks, p.main_rank, p.ranked_group, p.ranked_to,
    p.ranked_name, p.ranked_at, p.checked_at, p.named_at, p.linked_at, p.account_linked_at, p.flag, p.allowed_by, p.nick, p.nick_blocked, p.dname, p.left_at,
  );
}

/**
 * A message's whole cost here: claims the author for a check when they're due (linked and older than `every`; never
 * seen; not linked and older than `unlinked`; back after leaving), in one statement. True when it claimed them.
 */
export async function claimDue(ctx: Ctx, guild: string, user: string, now: number, every: number, unlinked: number): Promise<boolean> {
  const rows = await ctx.sql.query(
    `insert into roblox_people (guild_id, user_id, checked_at) values (?, ?, ?)
     on conflict (guild_id, user_id) do update set checked_at = excluded.checked_at
     where (roblox_people.status = 'linked' and roblox_people.checked_at <= ?) or (roblox_people.status = 'none' and roblox_people.checked_at <= ?)
       or roblox_people.status = 'left'
     returning user_id`,
    guild, user, now, now - every, now - unlinked,
  );
  return rows.length > 0;
}

/** Set when the next check of someone is due, without touching the rest (Roblox busy: an hour from now). */
export async function setChecked(ctx: Ctx, guild: string, user: string, at: number): Promise<void> {
  await ctx.sql.exec("update roblox_people set checked_at = ? where guild_id = ? and user_id = ?", at, guild, user);
}

export async function markLeft(ctx: Ctx, guild: string, user: string, now: number): Promise<void> {
  await ctx.sql.exec("update roblox_people set status = 'left', left_at = ? where guild_id = ? and user_id = ? and status <> 'left'", now, guild, user);
}

/**
 * The members here linked to a Roblox account (not those who left): those a requirement doesn't hold first, then by when
 * they linked this account. A member who switched accounts keeps their first-seen `linked_at`, so it can't order them.
 */
export async function linkedTo(ctx: Ctx, guild: string, roblox: number): Promise<Array<{ user_id: string; via: string; linked_at: number; account_linked_at: number; allowed_by: string; flag: Flag | null }>> {
  return ctx.sql.query(
    `select user_id, via, linked_at, account_linked_at, allowed_by, flag from roblox_people where guild_id = ? and roblox_id = ? and status = 'linked'
     order by case when flag is null then 0 else 1 end, coalesce(nullif(account_linked_at, 0), linked_at), user_id`, guild, roblox);
}

export async function countLinked(ctx: Ctx, guild: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>("select count(*) as n from roblox_people where guild_id = ? and status = 'linked'", guild);
  return row?.n ?? 0;
}

/** Everyone linked here. */
export async function linkedUsers(ctx: Ctx, guild: string): Promise<string[]> {
  return (await ctx.sql.query<{ user_id: string }>("select user_id from roblox_people where guild_id = ? and status = 'linked'", guild)).map(row => row.user_id);
}

/** Those of `users` this server has a row for (people who left aside): one query for a page of members. */
export async function knownUsers(ctx: Ctx, guild: string, users: readonly string[]): Promise<string[]> {
  const rows = await ctx.sql.query<{ user_id: string }>(
    "select user_id from roblox_people where guild_id = ? and status <> 'left' and user_id in (select value from json_each(?))", guild, JSON.stringify(users));
  return rows.map(row => row.user_id);
}

// Servers

const NO_SERVER: Server = {
  setup_at: 0, setup_by: "", preset: "", group_name: "", suggest: "[]", panel_channel: "", panel_message: "", game_universe: 0, game_place: 0,
  game_name: "", game_message: "", game_shown: "", game_peak: 0, game_peak_at: 0, game_peak_day: "", everyone: "", everyone_last: "",
};

export async function getServer(ctx: Ctx, guild: string): Promise<Server> {
  const [row] = await ctx.sql.query<Server>("select * from roblox_servers where guild_id = ?", guild);
  return row ?? { ...NO_SERVER };
}

/** Change some of a server's fields: the row read, changed and written whole. */
export async function updateServer(ctx: Ctx, guild: string, fields: Partial<Server>): Promise<Server> {
  const s = { ...(await getServer(ctx, guild)), ...fields };
  await ctx.sql.exec(
    `replace into roblox_servers (guild_id, setup_at, setup_by, preset, group_name, suggest, panel_channel, panel_message, game_universe, game_place,
       game_name, game_message, game_shown, game_peak, game_peak_at, game_peak_day, everyone, everyone_last)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    guild, s.setup_at, s.setup_by, s.preset, s.group_name, s.suggest, s.panel_channel, s.panel_message, s.game_universe, s.game_place, s.game_name,
    s.game_message, s.game_shown, s.game_peak, s.game_peak_at, s.game_peak_day, s.everyone, s.everyone_last);
  return s;
}

/** Servers set up, for the sweep. */
export async function setUpServers(ctx: Ctx): Promise<Array<{ guild_id: string }>> {
  return ctx.sql.query("select guild_id from roblox_servers where setup_at > 0");
}

/** The servers whose Update everyone is still kept (running, or done and not yet said): the daily look finishes those. */
export async function everyoneKept(ctx: Ctx): Promise<string[]> {
  return (await ctx.sql.query<{ guild_id: string }>("select guild_id from roblox_servers where setup_at > 0 and everyone <> '' order by guild_id")).map(row => row.guild_id);
}

/** A server's next number of a kind (rank changes, cards, binds): from a counter, never max + 1. */
export async function nextNumber(ctx: Ctx, guild: string, name: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>(
    "insert into roblox_counters (guild_id, name, n) values (?, ?, 1) on conflict (guild_id, name) do update set n = n + 1 returning n", guild, name);
  return row?.n ?? 1;
}

/** Note something once (an application's warning): true the first time. */
export async function firstTime(ctx: Ctx, guild: string, name: string): Promise<boolean> {
  return (await nextNumber(ctx, guild, name)) === 1;
}

// Binds

export async function listBinds(ctx: Ctx, guild: string): Promise<Bind[]> {
  return ctx.sql.query<Bind>("select * from roblox_binds where guild_id = ? order by group_id, min_rank desc, id", guild);
}

export async function addBind(ctx: Ctx, guild: string, bind: Omit<Bind, "id">, by: string): Promise<void> {
  const id = await nextNumber(ctx, guild, "bind");
  await ctx.sql.exec(
    "insert into roblox_binds (guild_id, id, kind, group_id, group_name, min_rank, max_rank, role_id, made, by, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    guild, id, bind.kind, bind.group_id, bind.group_name, bind.min_rank, bind.max_rank, bind.role_id, bind.made, by, Date.now());
}

export async function removeBind(ctx: Ctx, guild: string, id: number): Promise<Bind | null> {
  const [row] = await ctx.sql.query<Bind>("delete from roblox_binds where guild_id = ? and id = ? returning *", guild, id);
  return row ?? null;
}

// Rank changes, rank cards and pending ranks

export interface RankRow { n: number; roblox_id: number; user_id: string; group_id: number; from_rank: number; from_name: string; to_rank: number; to_name: string; by: string; reason: string; at: number }

export async function addRankRow(ctx: Ctx, guild: string, row: Omit<RankRow, "n" | "at">): Promise<void> {
  const n = await nextNumber(ctx, guild, "rank");
  await ctx.sql.exec(
    "insert into roblox_ranks (guild_id, n, roblox_id, user_id, group_id, from_rank, from_name, to_rank, to_name, by, reason, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    guild, n, row.roblox_id, row.user_id, row.group_id, row.from_rank, row.from_name, row.to_rank, row.to_name, row.by, row.reason, Date.now());
}

export async function lastRankChange(ctx: Ctx, guild: string, roblox: number): Promise<RankRow | null> {
  const [row] = await ctx.sql.query<RankRow>(
    "select * from roblox_ranks where guild_id = ? and roblox_id = ? order by n desc limit 1", guild, roblox);
  return row ?? null;
}

/** The rank an application set, if it set one. */
export async function rankFromApplication(ctx: Ctx, guild: string, application: number): Promise<RankRow | null> {
  const [row] = await ctx.sql.query<RankRow>(
    "select * from roblox_ranks where guild_id = ? and by = ? order by n desc limit 1", guild, `applications:${application}`);
  return row ?? null;
}

export interface Card { id: number; actor: string; target_roblox: number; target_user: string; reason: string; made_at: number }

export async function saveCard(ctx: Ctx, guild: string, card: Omit<Card, "id">): Promise<number> {
  const id = await nextNumber(ctx, guild, "card");
  await ctx.sql.exec("insert into roblox_cards (guild_id, id, actor, target_roblox, target_user, reason, made_at) values (?, ?, ?, ?, ?, ?, ?)",
    guild, id, card.actor, card.target_roblox, card.target_user, card.reason, card.made_at);
  return id;
}

export async function getCard(ctx: Ctx, guild: string, id: number): Promise<Card | null> {
  const [row] = await ctx.sql.query<Card>("select * from roblox_cards where guild_id = ? and id = ?", guild, id);
  return row ?? null;
}

export interface Pending { user_id: string; group_id: number; rank: number; rank_name: string; role_id: string; application: number; by: string; at: number }

export async function getPending(ctx: Ctx, guild: string, user: string): Promise<Pending | null> {
  const [row] = await ctx.sql.query<Pending>("select * from roblox_pending where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

export async function savePending(ctx: Ctx, guild: string, p: Pending): Promise<void> {
  await ctx.sql.exec(
    "replace into roblox_pending (guild_id, user_id, group_id, rank, rank_name, role_id, application, by, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    guild, p.user_id, p.group_id, p.rank, p.rank_name, p.role_id, p.application, p.by, p.at);
}

/** Drop someone's pending rank (only if it came from `application`, when given). */
export async function deletePending(ctx: Ctx, guild: string, user: string, application = 0): Promise<void> {
  await ctx.sql.exec("delete from roblox_pending where guild_id = ? and user_id = ? and (? = 0 or application = ?)", guild, user, application, application);
}

/** Pending ranks older than `before`, across servers (the daily sweep drops them). */
export async function expiredPending(ctx: Ctx, before: number): Promise<Array<Pending & { guild_id: string }>> {
  return ctx.sql.query("delete from roblox_pending where at < ? returning *", before);
}

/** The daily tidy, by each table's "kept" rule. */
export async function tidy(ctx: Ctx, now: number, leftKept: number, ranksKept: number, cardMs: number): Promise<void> {
  await ctx.sql.exec("delete from roblox_people where (status = 'left' and left_at < ?) or (status = 'none' and roblox_id = 0 and checked_at < ?)", now - leftKept, now - leftKept);
  await ctx.sql.exec("delete from roblox_ranks where at < ?", now - ranksKept);
  await ctx.sql.exec("delete from roblox_cards where made_at < ?", now - cardMs);
}
