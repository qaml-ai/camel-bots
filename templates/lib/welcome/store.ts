// Welcome's tables, and every query on them. Every key starts with guild_id; Discord ids are text. Joins have columns
// (the batch, quick leaves and held roles query them); a server's own state, its menus and its cards are JSON rows,
// read and written whole (each event runs alone, so nothing changes one in between). Nothing holds anyone's messages:
// a join keeps a name and picture link for a week, for the batch and the join log.
import type { Ctx } from "camel-bots";
import type { MenuMode } from "./config.ts";

export const MIGRATIONS = [
  // state: waiting | welcomed | hidden (name left out) | quiet (back within a week, or waits for rules or verification)
  // | left. roles: '' nothing owed | later (the delay's timer) | raid (held until it ends). agree_held: the agreeing role is
  // held until a raid ends. named: staff said their name is fine.
  "create table if not exists welcome_joins (guild_id text not null, user_id text not null, joined_at integer not null, name text not null, avatar text, state text not null, roles text not null default '', card_id text, welcomed_at integer, left_at integer, named integer not null default 0, agree_held integer not null default 0, primary key (guild_id, user_id))",
  "create index if not exists welcome_joins_state on welcome_joins (guild_id, state, joined_at)",
  "create index if not exists welcome_joins_card on welcome_joins (guild_id, card_id)",
  "create table if not exists welcome_state (guild_id text primary key not null, data text not null)",
  "create table if not exists welcome_cards (guild_id text not null, message_id text not null, posted_at integer not null, data text not null, primary key (guild_id, message_id))",
  "create table if not exists welcome_menus (guild_id text not null, menu_id integer not null, data text not null, primary key (guild_id, menu_id))",
  "create table if not exists welcome_log (guild_id text not null, at integer not null, user_id text not null, kind text not null, line text not null, primary key (guild_id, at, user_id, kind))",
  "create table if not exists welcome_clicks (guild_id text not null, user_id text not null, since integer not null, last_at integer not null, n integer not null, primary key (guild_id, user_id))",
];

/** A JSON row over its defaults (a field added later reads as its default). */
function parse<T extends object>(text: string | null | undefined, empty: T): T {
  try { return text ? { ...empty, ...JSON.parse(text) } : { ...empty }; } catch { return { ...empty }; }
}

// ---- Joins ----

export interface Join {
  user_id: string; joined_at: number; name: string; avatar: string | null; state: string; roles: string;
  card_id: string | null; welcomed_at: number | null; left_at: number | null; named: number;
}
export type Person = { id: string; name: string; avatar: string | null };

export async function getJoin(ctx: Ctx, guild: string, user: string): Promise<Join | null> {
  const [row] = await ctx.sql.query<Join>("select user_id, joined_at, name, avatar, state, roles, card_id, welcomed_at, left_at, named from welcome_joins where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

/** A join as it arrives: a new row, or the old one again (its last welcome kept, so a rejoin isn't welcomed twice). */
export async function saveJoin(ctx: Ctx, guild: string, person: Person, at: number, state: string): Promise<void> {
  await ctx.sql.exec(
    `insert into welcome_joins (guild_id, user_id, joined_at, name, avatar, state) values (?, ?, ?, ?, ?, ?) on conflict (guild_id, user_id)
     do update set joined_at = excluded.joined_at, name = excluded.name, avatar = excluded.avatar, state = excluded.state, roles = '', left_at = null, named = 0`,
    guild, person.id, at, person.name, person.avatar, state,
  );
}

/** Into the batch (a row made if the join was never seen). `named`: staff asked, so the name isn't checked. */
export async function setWaiting(ctx: Ctx, guild: string, person: Person, joinedAt: number, named: boolean): Promise<void> {
  await ctx.sql.exec(
    `insert into welcome_joins (guild_id, user_id, joined_at, name, avatar, state, named) values (?, ?, ?, ?, ?, 'waiting', ?) on conflict (guild_id, user_id)
     do update set state = 'waiting', name = excluded.name, avatar = coalesce(excluded.avatar, welcome_joins.avatar), named = excluded.named`,
    guild, person.id, joinedAt, person.name, person.avatar, named ? 1 : 0,
  );
}

export async function setRoles(ctx: Ctx, guild: string, user: string, roles: "" | "later" | "raid"): Promise<void> {
  await ctx.sql.exec("update welcome_joins set roles = ? where guild_id = ? and user_id = ?", roles, guild, user);
}

/** The first `limit` people waiting for a card, in the order they came. */
export async function waitingPeople(ctx: Ctx, guild: string, limit: number): Promise<Join[]> {
  return ctx.sql.query<Join>("select user_id, joined_at, name, avatar, state, roles, card_id, welcomed_at, left_at, named from welcome_joins where guild_id = ? and state = 'waiting' order by joined_at, user_id limit ?", guild, limit);
}

/** Everyone waiting is welcomed at `at`; `hidden` of them had their names left out. */
export async function markWelcomed(ctx: Ctx, guild: string, at: number, hidden: readonly string[]): Promise<void> {
  await ctx.sql.exec("update welcome_joins set state = 'welcomed', welcomed_at = ? where guild_id = ? and state = 'waiting'", at, guild);
  for (const user of hidden) await ctx.sql.exec("update welcome_joins set state = 'hidden' where guild_id = ? and user_id = ?", guild, user);
}

/** The card everyone welcomed at `at` is on; null puts them back in the batch (Discord said wait). */
export async function setCardOf(ctx: Ctx, guild: string, at: number, card: string | null): Promise<void> {
  if (card) await ctx.sql.exec("update welcome_joins set card_id = ? where guild_id = ? and welcomed_at = ?", card, guild, at);
  else await ctx.sql.exec("update welcome_joins set state = 'waiting', welcomed_at = null where guild_id = ? and welcomed_at = ?", guild, at);
}

/** Someone left: when, their picture forgotten, and nothing owed (held roles dropped, out of a batch). */
export async function markLeft(ctx: Ctx, guild: string, user: string, at: number): Promise<void> {
  await ctx.sql.exec("update welcome_joins set left_at = ?, avatar = null, roles = '', agree_held = 0, state = case when state = 'waiting' then 'left' else state end where guild_id = ? and user_id = ?", at, guild, user);
}

/** Someone agreed to the rules in a raid: the agreeing role is held for them until it ends (a row made if they have none). */
export async function holdAgreeRole(ctx: Ctx, guild: string, person: Person, joinedAt: number): Promise<void> {
  await ctx.sql.exec(
    `insert into welcome_joins (guild_id, user_id, joined_at, name, avatar, state, agree_held) values (?, ?, ?, ?, null, 'quiet', 1) on conflict (guild_id, user_id)
     do update set agree_held = 1`,
    guild, person.id, joinedAt, person.name,
  );
}

/** Who a card still welcomes (not left), in the order they came. */
export async function cardPeople(ctx: Ctx, guild: string, card: string): Promise<Join[]> {
  return ctx.sql.query<Join>("select user_id, joined_at, name, avatar, state, roles, card_id, welcomed_at, left_at, named from welcome_joins where guild_id = ? and card_id = ? and left_at is null order by joined_at, user_id", guild, card);
}

/** Roles held for a raid, of people still here: no longer held. `join`: who is owed the join roles, `agree`: the agreeing role. */
export async function takeHeldRoles(ctx: Ctx, guild: string): Promise<{ join: string[]; agree: string[] }> {
  const rows = await ctx.sql.query<{ user_id: string; roles: string; agree_held: number }>(
    "select user_id, roles, agree_held from welcome_joins where guild_id = ? and (roles = 'raid' or agree_held = 1) and left_at is null", guild);
  await ctx.sql.exec("update welcome_joins set roles = case when roles = 'raid' then '' else roles end, agree_held = 0 where guild_id = ? and (roles = 'raid' or agree_held = 1)", guild);
  return { join: rows.filter(row => row.roles === "raid").map(row => row.user_id), agree: rows.filter(row => row.agree_held === 1).map(row => row.user_id) };
}

// ---- A server's state ----

export interface State {
  /** The member number the last card showed (the steady count). */
  count: number;
  lastCard: number;
  batchDue: number | null;
  /** Until when every card is a wave card. */
  waveUntil: number;
  /** Since when camel has said wait to the name check (0: it hasn't), so a card doesn't wait on it for ever. */
  namesBusySince: number;
  lastWave: { at: number; n: number } | null;
  lastLog: number;
  logDue: number | null;
  start: { channel: string; message: string; ok: boolean; gone?: boolean } | null;
  /** The highest role menu id ever made, so a deleted menu's id (still in a posted message's buttons) is never reused. */
  menuSeq: number;
  /** Whether joins reach the bot ("" not known yet): yes after a join in the last day, else as Discord last answered. */
  joins: "" | "yes" | "no";
  joinsCheckedAt: number;
  /** When a join last reached the bot (written at most once an hour). */
  lastJoinAt: number;
  /** Why the last welcome post was refused, and the join role last refused (setup's checklist). */
  postProblem: string | null;
  roleProblem: string | null;
  rules: string[];
  /** Guide channels' names and notes, by channel. */
  notes: Record<string, { name: string; note: string }>;
}
const EMPTY: State = {
  count: 0, lastCard: 0, batchDue: null, waveUntil: 0, namesBusySince: 0, lastWave: null, lastLog: 0, logDue: null, start: null, menuSeq: 0, joins: "", joinsCheckedAt: 0, lastJoinAt: 0,
  postProblem: null, roleProblem: null, rules: [], notes: {},
};

/** The server's state, and how many wait for a card. */
export async function getState(ctx: Ctx, guild: string): Promise<State & { waiting: number }> {
  const [row] = await ctx.sql.query<{ data: string | null; waiting: number }>(
    "select (select data from welcome_state where guild_id = ?) as data, (select count(*) from welcome_joins where guild_id = ? and state = 'waiting') as waiting", guild, guild);
  return { ...parse(row?.data, EMPTY), waiting: row?.waiting ?? 0 };
}

/** Change some of the server's state (read, changed, written whole): the state after. */
export async function setState(ctx: Ctx, guild: string, change: Partial<State>): Promise<State> {
  return writeState(ctx, guild, await getState(ctx, guild), change);
}

/** Write the server's state as this event read it (`state`), with `change`: the state after. */
export async function writeState(ctx: Ctx, guild: string, state: State & { waiting?: number }, change: Partial<State> = {}): Promise<State> {
  const { waiting: _, ...next } = { ...state, ...change };
  await ctx.sql.exec("insert into welcome_state (guild_id, data) values (?, ?) on conflict (guild_id) do update set data = excluded.data", guild, JSON.stringify(next));
  return next;
}

/**
 * Servers whose batch or join log is overdue (its timer was lost), for the hourly sweep. Only the two times are read: a
 * server's state holds its rules and notes, and every server's together would pass the 1 MB a query may give back.
 */
export async function overdueStates(ctx: Ctx, before: number): Promise<Array<{ guild: string; batch: boolean; log: boolean }>> {
  const rows = await ctx.sql.query<{ guild_id: string; batch: number | null; log: number | null }>(
    `select guild_id, json_extract(data, '$.batchDue') as batch, json_extract(data, '$.logDue') as log from welcome_state
     where json_extract(data, '$.batchDue') < ? or json_extract(data, '$.logDue') < ? limit 200`, before, before);
  return rows.map(row => ({ guild: row.guild_id, batch: (row.batch ?? Infinity) < before, log: (row.log ?? Infinity) < before }));
}

// ---- Cards (single and group, kept 30 days for Say hi and quick leaves) ----

export interface Card {
  channel: string; kind: "single" | "group"; users: string[]; count: number;
  /** The foot line without its greeters, and the message as posted (Say hi changes only its foot). */
  foot: string; layout: string;
  edited: number; hiDue: number | null;
  /** Who said hi: [user, name], first first. */
  hi: Array<[string, string]>;
}

export async function getCard(ctx: Ctx, guild: string, message: string): Promise<Card | null> {
  const [row] = await ctx.sql.query<{ data: string }>("select data from welcome_cards where guild_id = ? and message_id = ?", guild, message);
  return row ? parse<Card>(row.data, { channel: "", kind: "single", users: [], count: 0, foot: "", layout: "", edited: 0, hiDue: null, hi: [] }) : null;
}

/** Save a card (null: forget it). */
export async function saveCard(ctx: Ctx, guild: string, message: string, card: Card | null): Promise<void> {
  if (!card) await ctx.sql.exec("delete from welcome_cards where guild_id = ? and message_id = ?", guild, message);
  else await ctx.sql.exec("insert into welcome_cards (guild_id, message_id, posted_at, data) values (?, ?, ?, ?) on conflict (guild_id, message_id) do update set data = excluded.data", guild, message, Date.now(), JSON.stringify(card));
}

// ---- Role menus ----

export type MenuRole = { id: string; name: string; emoji?: string; note?: string };
export interface Menu {
  id: number; title: string; text: string; mode: MenuMode; max: number; look: "buttons" | "open";
  /** Only for members with this role (and its name, for posts, where a mention could ping it). */
  only: string | null; onlyName: string;
  roles: MenuRole[];
  /** Where it is posted; `stale`: its message couldn't be edited (deleted). */
  channel: string | null; message: string | null; stale: boolean;
}

export async function listMenus(ctx: Ctx, guild: string): Promise<Menu[]> {
  const rows = await ctx.sql.query<{ menu_id: number; data: string }>("select menu_id, data from welcome_menus where guild_id = ? order by menu_id", guild);
  const empty: Menu = { id: 0, title: "", text: "", mode: "any", max: 0, look: "buttons", only: null, onlyName: "", roles: [], channel: null, message: null, stale: false };
  return rows.map(row => ({ ...parse(row.data, empty), id: row.menu_id }));
}

export async function getMenu(ctx: Ctx, guild: string, id: number): Promise<Menu | null> {
  return (await listMenus(ctx, guild)).find(menu => menu.id === id) ?? null;
}

/** Save a menu (null: delete it). */
export async function saveMenu(ctx: Ctx, guild: string, id: number, menu: Menu | null): Promise<void> {
  if (!menu) await ctx.sql.exec("delete from welcome_menus where guild_id = ? and menu_id = ?", guild, id);
  else await ctx.sql.exec("insert into welcome_menus (guild_id, menu_id, data) values (?, ?, ?) on conflict (guild_id, menu_id) do update set data = excluded.data", guild, id, JSON.stringify(menu));
}

/**
 * A role menu press: true when they may go (one per `gapMs`, `perMinute` a minute), in one statement. A press too soon
 * after the last changes nothing, so it isn't counted.
 */
export async function pressAllowed(ctx: Ctx, guild: string, user: string, now: number, gapMs: number, perMinute: number): Promise<boolean> {
  const [row] = await ctx.sql.query<{ n: number }>(
    `insert into welcome_clicks (guild_id, user_id, since, last_at, n) values (?, ?, ?, ?, 1) on conflict (guild_id, user_id) do update set
       n = case when welcome_clicks.since > ? then welcome_clicks.n + 1 else 1 end, since = case when welcome_clicks.since > ? then welcome_clicks.since else excluded.since end,
       last_at = excluded.last_at where welcome_clicks.last_at <= ? returning n`,
    guild, user, now, now, now - 60_000, now - 60_000, now - gapMs,
  );
  return row !== undefined && row.n <= perMinute;
}

// ---- The join log ----

export type LogLine = { at: number; user_id: string; kind: string; line: string };

export async function addLogLine(ctx: Ctx, guild: string, line: LogLine): Promise<void> {
  await ctx.sql.exec("insert into welcome_log (guild_id, at, user_id, kind, line) values (?, ?, ?, ?, ?) on conflict do nothing", guild, line.at, line.user_id, line.kind, line.line);
}

/** The most lines one post reads (the rest wait for the next). */
export const LOG_READ = 2_000;

/** The lines waiting, oldest first, up to LOG_READ. They stay until a post has gone out (dropLogLines). */
export async function waitingLogLines(ctx: Ctx, guild: string): Promise<LogLine[]> {
  return ctx.sql.query<LogLine>("select at, user_id, kind, line from welcome_log where guild_id = ? order by at, user_id, kind limit ?", guild, LOG_READ);
}

/** The lines up to and including `last` (what waitingLogLines gave), now posted. Lines that came since stay. */
export async function dropLogLines(ctx: Ctx, guild: string, last: LogLine): Promise<void> {
  await ctx.sql.exec("delete from welcome_log where guild_id = ? and (at, user_id, kind) <= (?, ?, ?)", guild, last.at, last.user_id, last.kind);
}

/** Old rows, across servers: joins a week after their last join or leave, cards after 30 days, stale lines and presses. */
export async function sweepOld(ctx: Ctx, now: number, rejoinMs: number): Promise<void> {
  await ctx.sql.exec("delete from welcome_joins where state <> 'waiting' and roles <> 'raid' and agree_held = 0 and max(joined_at, coalesce(left_at, 0)) < ?", now - rejoinMs);
  await ctx.sql.exec("delete from welcome_cards where posted_at < ?", now - 30 * 86_400_000);
  await ctx.sql.exec("delete from welcome_log where at < ?", now - 86_400_000);
  await ctx.sql.exec("delete from welcome_clicks where last_at < ?", now - 86_400_000);
}
