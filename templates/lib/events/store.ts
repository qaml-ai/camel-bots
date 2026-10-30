// Events' tables, and every query on them. Every key starts with guild_id; ids are TEXT; times are epoch ms. Event
// numbers count up across the bot and are never reused.
import type { Ctx, SqlValue } from "camel-bots";
import type { Repeat } from "../core/index.ts";

export const MIGRATIONS = [
  `create table if not exists events_events (guild_id text not null, id integer primary key autoincrement, channel_id text not null, message_id text, home_channel_id text not null, host_id text not null, host_name text not null default '',
    title text not null, details text not null default '', place text not null default '', starts_at integer not null, ends_at integer not null, zone text not null,
    spots integer, remind text not null, rule text, series_id integer not null, series_at integer, series_zone text, series_len integer, next_step text, next_at integer, state text not null, card_gone integer not null default 0,
    ping_role integer not null default 0, next_id integer, created_at integer not null, updated_at integer not null, unique (guild_id, id))`,
  "create index if not exists events_events_due on events_events (state, next_at)",
  "create table if not exists events_rsvps (guild_id text not null, event_id integer not null, user_id text not null, name text not null, status text not null, at integer not null, went integer not null default 0, primary key (guild_id, event_id, user_id))",
  "create index if not exists events_rsvps_status on events_rsvps (guild_id, event_id, status, at)",
  "create table if not exists events_drafts (guild_id text not null, user_id text not null, kind text not null, id integer not null, data text not null, expires_at integer not null, primary key (guild_id, user_id, kind))",
  "create table if not exists events_checks (guild_id text not null, channel_id text not null, result text not null, at integer not null, primary key (guild_id, channel_id))",
];

/**
 * An event: `scheduled`, `live` (started), `ended`, `cancelled`, or `paused` (a weekly series' next card Discord
 * refused). `next_step` and `next_at` are its timer's (r1, r2, start, end); `next_id` is next week's card.
 */
export interface EventRow {
  guild_id: string; id: number; channel_id: string; message_id: string | null; home_channel_id: string; host_id: string; host_name: string; title: string; details: string; place: string;
  starts_at: number; ends_at: number; zone: string; spots: number | null; remind: string; rule: string | null; series_id: number; series_at: number | null; series_zone: string | null; series_len: number | null; next_step: string | null;
  next_at: number | null; state: "scheduled" | "live" | "ended" | "cancelled" | "paused"; card_gone: number; ping_role: number; next_id: number | null; created_at: number; updated_at: number;
}
export type Rsvp = { user_id: string; name: string; status: "going" | "maybe" | "no" | "waiting"; at: number; went: number };

/** A weekly rule as stored (JSON), or null. */
export const ruleOf = (row: { rule: string | null }): Repeat | null => (row.rule ? (JSON.parse(row.rule) as Repeat) : null);

export async function getEvent(ctx: Ctx, guild: string, id: number): Promise<EventRow | null> {
  const [row] = await ctx.sql.query<EventRow>("select * from events_events where guild_id = ? and id = ?", guild, id);
  if (row && !row.host_name) {
    row.host_name = (await ctx.discord.fetchMember(guild, row.host_id))?.name || "the host";
    await patchEvent(ctx, guild, id, { host_name: row.host_name });
  }
  return row ?? null;
}

// Column names in these statements are written in this file's code (checked here), never typed; values are `?` parameters.
const columns = (values: object) => {
  const keys = Object.keys(values);
  if (!keys.every(key => /^[a-z_]+$/.test(key))) throw new Error(`events: not a column name in ${keys.join(", ")}`);
  return keys;
};

/** Insert an event with a number that is never reused. */
export async function insertEvent(ctx: Ctx, guild: string, values: Record<string, SqlValue>): Promise<number> {
  const keys = columns(values);
  const statement = `insert into events_events (guild_id, ${keys.join(", ")}) values (?, ${keys.map(() => "?").join(", ")}) returning id`;
  const [row] = await ctx.sql.query<{ id: number }>(statement, guild, ...Object.values(values));
  return row!.id;
}

export async function patchEvent(ctx: Ctx, guild: string, id: number, values: Record<string, SqlValue>): Promise<void> {
  const statement = `update events_events set ${columns(values).map(key => `${key} = ?`).join(", ")} where guild_id = ? and id = ?`;
  await ctx.sql.exec(statement, ...Object.values(values), guild, id);
}

export async function deleteEvent(ctx: Ctx, guild: string, id: number): Promise<void> {
  await ctx.sql.exec("delete from events_events where guild_id = ? and id = ?", guild, id);
  await ctx.sql.exec("delete from events_rsvps where guild_id = ? and event_id = ?", guild, id);
}

// Drafts: plan's form (kind "event") or a weekly event's move waiting on Only this one or Every week ("move").

export async function saveDraft(ctx: Ctx, guild: string, user: string, kind: string, data: object): Promise<number> {
  const [row] = await ctx.sql.query<{ id: number }>(
    `insert into events_drafts (guild_id, user_id, kind, id, data, expires_at) values (?, ?, ?, ?, ?, ?)
     on conflict (guild_id, user_id, kind) do update set id = excluded.id, data = excluded.data, expires_at = excluded.expires_at returning id`,
    guild, user, kind, Date.now(), JSON.stringify(data), Date.now() + 86_400_000,
  );
  return row!.id;
}

/** The draft a button names: its data, "newer" when a newer one replaced it, or "expired". */
export async function getDraft<T>(ctx: Ctx, guild: string, user: string, kind: string, id: number): Promise<T | "newer" | "expired"> {
  const [row] = await ctx.sql.query<{ id: number; data: string; expires_at: number }>("select id, data, expires_at from events_drafts where guild_id = ? and user_id = ? and kind = ?", guild, user, kind);
  if (!row || row.expires_at < Date.now()) return "expired";
  return row.id === id ? (JSON.parse(row.data) as T) : row.id > id ? "newer" : "expired";
}

/** Keep a draft's new data, or drop it (null). */
export async function updateDraft(ctx: Ctx, guild: string, user: string, kind: string, data: object | null): Promise<void> {
  if (data) await ctx.sql.exec("update events_drafts set data = ? where guild_id = ? and user_id = ? and kind = ?", JSON.stringify(data), guild, user, kind);
  else await ctx.sql.exec("delete from events_drafts where guild_id = ? and user_id = ? and kind = ?", guild, user, kind);
}

// Sign-ups

export async function rsvps(ctx: Ctx, guild: string, event: number): Promise<Rsvp[]> {
  return ctx.sql.query<Rsvp>("select user_id, name, status, at, went from events_rsvps where guild_id = ? and event_id = ? order by at, user_id limit 5000", guild, event);
}

export async function setRsvp(ctx: Ctx, guild: string, event: number, user: string, name: string, status: Rsvp["status"]): Promise<void> {
  // A press that keeps their status keeps their place (the waiting list goes by `at`).
  await ctx.sql.exec(
    `insert into events_rsvps (guild_id, event_id, user_id, name, status, at, went) values (?, ?, ?, ?, ?, ?, ?) on conflict (guild_id, event_id, user_id) do update set
     name = excluded.name, at = case when events_rsvps.status = excluded.status then events_rsvps.at else excluded.at end, status = excluded.status, went = max(events_rsvps.went, excluded.went)`,
    guild, event, user, name, status, Date.now(), status === "going" ? 1 : 0,
  );
}
