// Economy's tables, and the queries that only read them or touch no balance. Every change to a balance is in
// ledger.ts. Ids of people, roles and channels are text; amounts are whole coins; a day is a number (days since 1970
// in the server's time zone). Add a column with a new migration at the end of the list, never by editing one.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  "create table if not exists economy_members (guild_id text not null, user_id text not null, name text not null default '', balance integer not null default 0, earned integer not null default 0, spent integer not null default 0, streak integer not null default 0, best_streak integer not null default 0, daily_at integer not null default 0, work_at integer not null default 0, chat_at integer not null default 0, chat_day integer not null default 0, chat_today integer not null default 0, chat_hash integer not null default 0, game_at integer not null default 0, got_day integer not null default 0, got_today integer not null default 0, frozen integer not null default 0, primary key (guild_id, user_id))",
  "create index if not exists economy_members_balance on economy_members (guild_id, balance desc)",
  "create table if not exists economy_days (guild_id text not null, user_id text not null, day integer not null, daily integer not null default 0, pay integer not null default 0, work integer not null default 0, works integer not null default 0, chat integer not null default 0, chats integer not null default 0, prizes integer not null default 0, wins integer not null default 0, wagered integer not null default 0, won integer not null default 0, games integer not null default 0, primary key (guild_id, user_id, day))",
  "create index if not exists economy_days_guild on economy_days (guild_id, day)",
  "create index if not exists economy_days_day on economy_days (day)",
  "create table if not exists economy_log (guild_id text not null, id integer not null, user_id text not null, at integer not null, kind text not null, delta integer not null default 0, other_id text, item_id integer, staff_id text, source text, note text, primary key (guild_id, id))",
  "create index if not exists economy_log_user on economy_log (guild_id, user_id, id desc)",
  "create index if not exists economy_log_at on economy_log (at)",
  "create table if not exists economy_counters (guild_id text not null, name text not null, next integer not null, primary key (guild_id, name))",
  "create table if not exists economy_items (guild_id text not null, id integer not null, name text not null, description text not null default '', price integer not null, role_id text, role_name text not null default '', duration_ms integer, stock integer, per_member integer, needs_role text, tell_staff integer not null default 0, reply text not null default '', position integer not null default 0, hidden integer not null default 0, deleted integer not null default 0, sold integer not null default 0, created_by text not null default '', created_at integer not null default 0, primary key (guild_id, id))",
  "create table if not exists economy_inventory (guild_id text not null, user_id text not null, item_id integer not null, qty integer not null default 0, bought integer not null default 0, primary key (guild_id, user_id, item_id))",
  "create table if not exists economy_roles (guild_id text not null, user_id text not null, role_id text not null, item_id integer not null, expires_at integer, primary key (guild_id, user_id, role_id))",
  "create index if not exists economy_roles_ends on economy_roles (expires_at)",
  "create table if not exists economy_requests (guild_id text not null, id integer not null, user_id text not null, item_id integer not null, channel text, message_id text, ticket integer, status text not null default 'open', done_by text, at integer not null, done_at integer, primary key (guild_id, id))",
  "create table if not exists economy_jobs (guild_id text not null, id integer not null, name text not null, role_id text, pay_min integer not null, pay_max integer not null, lines text not null default '', primary key (guild_id, id))",
  "create table if not exists economy_pay (guild_id text not null, role_id text not null, role_name text not null default '', amount integer not null, primary key (guild_id, role_id))",
  "create table if not exists economy_pending (guild_id text not null, id integer not null, user_id text not null, kind text not null, data text not null, expires_at integer not null, primary key (guild_id, id))",
];

/** A member's row (all zeros before their first coin). */
export interface Wallet {
  user_id: string; name: string; balance: number; earned: number; spent: number; streak: number; best_streak: number;
  daily_at: number; work_at: number; game_at: number; got_day: number; got_today: number; frozen: number;
}
export interface Item {
  id: number; name: string; description: string; price: number; role_id: string | null; role_name: string; duration_ms: number | null;
  stock: number | null; per_member: number | null; needs_role: string | null; tell_staff: number; reply: string;
  hidden: number; deleted: number; sold: number; created_by: string;
}
export interface Job { id: number; name: string; role_id: string | null; pay_min: number; pay_max: number; lines: string }
export interface ShopRole { role_id: string; item_id: number; expires_at: number | null; role_name: string }

export async function wallet(ctx: Ctx, guild: string, user: string): Promise<Wallet> {
  const [row] = await ctx.sql.query<Wallet>("select * from economy_members where guild_id = ? and user_id = ?", guild, user);
  return row ?? { user_id: user, name: "", balance: 0, earned: 0, spent: 0, streak: 0, best_streak: 0, daily_at: 0, work_at: 0, game_at: 0, got_day: 0, got_today: 0, frozen: 0 };
}

/** The first of `count` new ids of `name` (log lines, items, jobs, requests, confirms), from 1 in each server. */
export async function nextIds(ctx: Ctx, guild: string, name: string, count = 1): Promise<number> {
  const [row] = await ctx.sql.query<{ next: number }>(
    "insert into economy_counters (guild_id, name, next) values (?, ?, ?) on conflict (guild_id, name) do update set next = next + excluded.next returning next",
    guild, name, count);
  return row!.next - count + 1;
}

/** How long a confirm button works. */
export const PENDING_MS = 15 * 60_000;

/**
 * The AI staff saves may use in a server a day, the card's and the page's together: a shop item's real-money check
 * (ctx.decide) and a new job's lines (ctx.ai). Past it, the word list checks an item and a job gets the plain line, as
 * when the bot's AI budget is out, so a script saving again and again can't spend the owner's AI.
 */
export const AI_A_DAY = 30;

/**
 * One of today's AI uses for staff saves, counted in kv under `economy:ai:<guild>:<day>` by the UTC day of `now` (never
 * the server's: a time zone changed back and forth would otherwise start a fresh day each time); false when the day's
 * are used. The first of a day clears the days before it, never a later one. A refused event undoes the count with its
 * other writes, so whatever runs AI answers with done words, never a refusal.
 */
export async function takeAi(ctx: Ctx, guild: string, now: number): Promise<boolean> {
  const day = Math.floor(now / 86_400_000), prefix = `economy:ai:${guild}:`, key = `${prefix}${day}`;
  const used = (await ctx.kv.get<number>(key)) ?? 0;
  if (used >= AI_A_DAY) return false;
  if (!used) for (const old of await ctx.kv.list(prefix)) if (Number(old.key.slice(prefix.length)) < day) await ctx.kv.delete(old.key);
  await ctx.kv.set(key, used + 1);
  return true;
}

/** A one-use confirm (give, buy, use, undo): its id, for the button. */
export async function addPending(ctx: Ctx, guild: string, user: string, kind: string, data: object): Promise<number> {
  const id = await nextIds(ctx, guild, "pending");
  await ctx.sql.exec("insert into economy_pending (guild_id, id, user_id, kind, data, expires_at) values (?, ?, ?, ?, ?, ?)", guild, id, user, kind, JSON.stringify(data), Date.now() + PENDING_MS);
  return id;
}

/** Use a confirm: gone once taken, so a double click acts once. Null when used, too old, or someone else's. */
export async function takePending<T>(ctx: Ctx, guild: string, id: number, user: string): Promise<{ kind: string; data: T } | null> {
  const [row] = await ctx.sql.query<{ kind: string; data: string }>(
    "delete from economy_pending where guild_id = ? and id = ? and user_id = ? and expires_at > ? returning kind, data", guild, id, user, Date.now());
  return row ? { kind: row.kind, data: JSON.parse(row.data) as T } : null;
}

export async function getItem(ctx: Ctx, guild: string, id: number): Promise<Item | null> {
  const [row] = await ctx.sql.query<Item>("select * from economy_items where guild_id = ? and id = ?", guild, id);
  return row ?? null;
}

/** The shop's items in staff's order (cheapest first), hidden ones too with `all`. */
export async function listItems(ctx: Ctx, guild: string, all = false): Promise<Item[]> {
  return ctx.sql.query<Item>("select * from economy_items where guild_id = ? and deleted = 0 and (hidden = 0 or ?) order by position, price, id", guild, all ? 1 : 0);
}

/** What a member holds (`qty`) and bought (`bought`) of each item. */
export type Held = { item_id: number; qty: number; bought: number; name: string; tell_staff: number; role_id: string | null; reply: string };
export async function inventory(ctx: Ctx, guild: string, user: string): Promise<Held[]> {
  return ctx.sql.query<Held>("select v.item_id, v.qty, v.bought, i.name, i.tell_staff, i.role_id, i.reply from economy_inventory v join economy_items i on i.guild_id = v.guild_id and i.id = v.item_id where v.guild_id = ? and v.user_id = ? order by i.price desc, i.id", guild, user);
}

export async function shopRoles(ctx: Ctx, guild: string, user: string): Promise<ShopRole[]> {
  return ctx.sql.query<ShopRole>("select r.role_id, r.item_id, r.expires_at, coalesce(i.role_name, '') as role_name from economy_roles r left join economy_items i on i.guild_id = r.guild_id and i.id = r.item_id where r.guild_id = ? and r.user_id = ? order by r.role_id", guild, user);
}

export async function listJobs(ctx: Ctx, guild: string): Promise<Job[]> {
  return ctx.sql.query<Job>("select * from economy_jobs where guild_id = ? order by pay_max desc, id", guild);
}

export type Pay = { role_id: string; role_name: string; amount: number };
export async function listPay(ctx: Ctx, guild: string): Promise<Pay[]> {
  return ctx.sql.query<Pay>("select role_id, role_name, amount from economy_pay where guild_id = ? order by amount desc, role_id", guild);
}
