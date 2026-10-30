// Announce's tables, and every query on them. Every key starts with guild_id; ids are TEXT; times are epoch ms. Post
// numbers and reminder numbers count up across the bot and are never reused.
import type { Ctx, SqlValue } from "camel-bots";
import type { Repeat } from "../core/index.ts";

export const MIGRATIONS = [
  `create table if not exists announce_posts (guild_id text not null, id integer primary key autoincrement, channel_id text not null, home_channel_id text not null, author_id text not null,
    title text not null default '', body text not null default '', picture text not null default '', rule text, zone text not null, next_at integer,
    ping_list integer not null default 0, ping_role integer not null default 0, state text not null, reason text not null default '', fails integer not null default 0,
    retry_at integer, retry_for integer, posts integer not null default 0, variant integer not null default 0, last_at integer, last_message_id text, last_channel_id text,
    missed_at integer, alert_id text, alert_channel_id text, code_key text, code_when text, code_zone text, created_at integer not null, updated_at integer not null, updated_by text,
    unique (guild_id, id))`,
  "create index if not exists announce_posts_due on announce_posts (state, next_at)",
  "create table if not exists announce_drafts (guild_id text not null, user_id text not null, id integer not null, data text not null, expires_at integer not null, primary key (guild_id, user_id))",
  `create table if not exists announce_reminders (guild_id text not null, id integer primary key autoincrement, user_id text not null, channel_id text not null, text text not null,
    rule text, zone text not null, due_at integer not null, state text not null, message_id text, told integer not null default 1, dm integer not null default 0,
    created_at integer not null, done_at integer, unique (guild_id, id))`,
  "create index if not exists announce_reminders_user on announce_reminders (guild_id, user_id, state)",
  "create index if not exists announce_reminders_due on announce_reminders (state, due_at)",
  "create table if not exists announce_people (guild_id text not null, user_id text not null, zone text, pings integer not null default 0, updated_at integer not null, primary key (guild_id, user_id))",
  "create table if not exists announce_checks (guild_id text not null, channel_id text not null, result text not null, at integer not null, primary key (guild_id, channel_id))",
];

/** A post: `scheduled`, `paused` (a refusal, or by hand), `sent`, `missed` or `failed` (one-offs), `deleted` (a code post staff deleted). */
export interface PostRow {
  guild_id: string; id: number; channel_id: string; home_channel_id: string; author_id: string; title: string; body: string; picture: string;
  rule: string | null; zone: string; next_at: number | null; ping_list: number; ping_role: number; state: "scheduled" | "paused" | "sent" | "missed" | "failed" | "deleted";
  /** The last refusal's kind (core's PostProblem), and how many in a row. */
  reason: string; fails: number;
  /** When a retry runs, and the occurrence it is for. */
  retry_at: number | null; retry_for: number | null; posts: number; variant: number; last_at: number | null; last_message_id: string | null; last_channel_id: string | null;
  missed_at: number | null; alert_id: string | null; alert_channel_id: string | null; code_key: string | null; code_when: string | null; code_zone: string | null; created_at: number; updated_at: number; updated_by: string | null;
}
export interface ReminderRow {
  guild_id: string; id: number; user_id: string; channel_id: string; text: string; rule: string | null; zone: string; due_at: number;
  state: "pending" | "fired" | "done" | "undelivered"; message_id: string | null; told: number; dm: number; created_at: number; done_at: number | null;
}

/** A repeat rule as stored (JSON), or null. */
export const ruleOf = (row: { rule: string | null }): Repeat | null => (row.rule ? (JSON.parse(row.rule) as Repeat) : null);

// The helpers below name a table and columns in their SQL: this file's own names (Table, and column names written in
// code, checked here), never anything typed. Every value is a `?` parameter.
type Table = "announce_posts" | "announce_reminders";
const columns = (values: object) => {
  const keys = Object.keys(values);
  if (!keys.every(key => /^[a-z_]+$/.test(key))) throw new Error(`announce: not a column name in ${keys.join(", ")}`);
  return keys;
};

export async function getRow<T>(ctx: Ctx, table: Table, guild: string, id: number): Promise<T | null> {
  const statement = `select * from ${table} where guild_id = ? and id = ?`;
  const [row] = await ctx.sql.query<T & object>(statement, guild, id);
  return row ?? null;
}

/** Insert a row with a number that is never reused. */
export async function insertRow(ctx: Ctx, table: Table, guild: string, values: Record<string, SqlValue>): Promise<number> {
  const keys = columns(values);
  const statement = `insert into ${table} (guild_id, ${keys.join(", ")}) values (?, ${keys.map(() => "?").join(", ")}) returning id`;
  const [row] = await ctx.sql.query<{ id: number }>(statement, guild, ...Object.values(values));
  return row!.id;
}

/** Change some columns of a row. */
export async function patch(ctx: Ctx, table: Table, guild: string, id: number, values: Record<string, SqlValue>): Promise<void> {
  const statement = `update ${table} set ${columns(values).map(key => `${key} = ?`).join(", ")} where guild_id = ? and id = ?`;
  await ctx.sql.exec(statement, ...Object.values(values), guild, id);
}

export async function deleteRow(ctx: Ctx, table: Table, guild: string, id: number): Promise<void> {
  const statement = `delete from ${table} where guild_id = ? and id = ?`;
  await ctx.sql.exec(statement, guild, id);
}

/** How many rows a `select count(*) as n …` counts. */
export async function countRows(ctx: Ctx, count: string, ...params: SqlValue[]): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>(count, ...params);
  return row?.n ?? 0;
}

// The composer's draft: what the form said, until its preview's buttons save it. A day; a newer one replaces it.

export async function saveDraft(ctx: Ctx, guild: string, user: string, data: object): Promise<number> {
  const [row] = await ctx.sql.query<{ id: number }>(
    `insert into announce_drafts (guild_id, user_id, id, data, expires_at) values (?, ?, (select coalesce(max(id), 0) + 1 from announce_drafts where guild_id = ?), ?, ?)
     on conflict (guild_id, user_id) do update set id = excluded.id, data = excluded.data, expires_at = excluded.expires_at returning id`,
    guild, user, guild, JSON.stringify(data), Date.now() + 86_400_000,
  );
  return row!.id;
}

/** The draft a button names: its data, "newer" when a newer one replaced it, or "expired". */
export async function getDraft<T>(ctx: Ctx, guild: string, user: string, id: number): Promise<T | "newer" | "expired"> {
  const [row] = await ctx.sql.query<{ id: number; data: string; expires_at: number }>("select id, data, expires_at from announce_drafts where guild_id = ? and user_id = ?", guild, user);
  if (!row || row.expires_at < Date.now()) return "expired";
  return row.id === id ? (JSON.parse(row.data) as T) : row.id > id ? "newer" : "expired";
}

export async function updateDraft(ctx: Ctx, guild: string, user: string, data: object | null): Promise<void> {
  if (data) await ctx.sql.exec("update announce_drafts set data = ? where guild_id = ? and user_id = ?", JSON.stringify(data), guild, user);
  else await ctx.sql.exec("delete from announce_drafts where guild_id = ? and user_id = ?", guild, user);
}

// People: their own time zone (for reminders) and whether they're on the 🔔 ping list. No zone and pings off: no row.

export async function getPerson(ctx: Ctx, guild: string, user: string): Promise<{ zone: string | null; pings: number } | null> {
  const [row] = await ctx.sql.query<{ zone: string | null; pings: number }>("select zone, pings from announce_people where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

export async function setPerson(ctx: Ctx, guild: string, user: string, change: { zone?: string | null; pings?: boolean }): Promise<void> {
  const now = await getPerson(ctx, guild, user);
  const zone = change.zone !== undefined ? change.zone : now?.zone ?? null;
  const pings = change.pings ?? now?.pings === 1;
  if (!zone && !pings) await ctx.sql.exec("delete from announce_people where guild_id = ? and user_id = ?", guild, user);
  else await ctx.sql.exec(
    "insert into announce_people (guild_id, user_id, zone, pings, updated_at) values (?, ?, ?, ?, ?) on conflict (guild_id, user_id) do update set zone = excluded.zone, pings = excluded.pings, updated_at = excluded.updated_at",
    guild, user, zone, pings ? 1 : 0, Date.now(),
  );
}

/** The 🔔 ping list: everyone on it, oldest first. */
export async function pingList(ctx: Ctx, guild: string): Promise<string[]> {
  return (await ctx.sql.query<{ user_id: string }>("select user_id from announce_people where guild_id = ? and pings = 1 order by updated_at, user_id limit 5000", guild)).map(row => row.user_id);
}
