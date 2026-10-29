// The character's tables, and the queries most of the module shares. `guild_id` is "" for DMs. A conversation is a
// channel or thread (`c:<channel>`) or one person's DMs (`d:<user>`): the same key names its agent. Events run one at a
// time per bot, so a handler reads a conversation's row, changes it in memory and saves it (`saveConvo`) safely.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  `create table if not exists character_convos (
    guild_id text not null, key text not null, channel_id text not null,
    started_at integer not null, turns integer not null default 0, told text not null default '{}',
    busy_turn text, busy_at integer, lines text not null default '[]', seen_id text,
    last_reply text, last_reply_at integer, last_reply_to text,
    last_human_at integer, last_addressed_at integer, last_react_at integer,
    chime_at integer, chime_gap integer, chime_answered integer not null default 1,
    starter_at integer, starter_answered integer not null default 1,
    quiet_until integer, hush_until integer, limits_told text not null default '{}',
    has_agent integer not null default 0, used_at integer not null,
    primary key (guild_id, key))`,
  "create index if not exists character_convos_agents on character_convos (has_agent, used_at)",
  `create table if not exists character_pending (
    guild_id text not null, key text not null, id integer not null,
    message_id text, user_id text not null, user_name text not null, text text not null,
    images text not null default '[]', audio text not null default '[]', flags text not null default '', at integer not null,
    primary key (guild_id, key, id))`,
  `create table if not exists character_people (
    guild_id text not null, user_id text not null,
    first_at integer not null, last_at integer not null, days integer not null default 1, last_day text not null,
    memory_off integer not null default 0, notes_rev integer not null default 0,
    hour_at integer not null default 0, hour_count integer not null default 0,
    day_count integer not null default 0, pictures integer not null default 0,
    primary key (guild_id, user_id))`,
  "create index if not exists character_people_last on character_people (guild_id, last_at)",
  `create table if not exists character_notes (
    guild_id text not null, user_id text not null, id integer not null, text text not null, at integer not null,
    primary key (guild_id, user_id, id))`,
  "create index if not exists character_notes_user on character_notes (user_id, at)",
  `create table if not exists character_servers (
    guild_id text not null primary key, day text not null,
    replies integer not null default 0, pictures integer not null default 0, chimes integer not null default 0,
    starter_next integer, memory_off_at integer)`,
  `create table if not exists character_turns (
    guild_id text not null, turn text not null, key text not null, speakers text not null, at integer not null,
    primary key (guild_id, turn))`,
];

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** "2026-10-29": the UTC day, which Replies a day and the per-person day count follow. */
export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
/** The next midnight UTC: when the day's counts and the AI allowance start over. */
export const nextMidnight = (at: number) => Date.parse(utcDay(at)) + DAY;

/** A conversation's row. Times are epoch ms; JSON columns are text. */
export interface Convo {
  guild_id: string; key: string; channel_id: string;
  started_at: number; turns: number; told: string;
  busy_turn: string | null; busy_at: number | null; lines: string; seen_id: string | null;
  last_reply: string | null; last_reply_at: number | null; last_reply_to: string | null;
  last_human_at: number | null; last_addressed_at: number | null; last_react_at: number | null;
  chime_at: number | null; chime_gap: number | null; chime_answered: number;
  starter_at: number | null; starter_answered: number;
  quiet_until: number | null; hush_until: number | null; limits_told: string;
  has_agent: number; used_at: number;
}

/** One of a channel's last messages: [message id, name, text (200 characters), at]. */
export type Line = [string, string, string, number];

export const convoKey = (guild: string | null, channel: string, user: string) => (guild ? `c:${channel}` : `d:${user}`);

/**
 * A person's message in a conversation: its line kept (the last 6), the time noted, and the row returned. This is the
 * cheap path's one query. `addressed`: it talked to the character (which also answers its last join-in, and starter).
 */
export async function noteMessage(ctx: Ctx, guild: string, key: string, channel: string, line: Line, addressed: boolean): Promise<Convo> {
  const at = line[3];
  const json = JSON.stringify(line);
  const [row] = await ctx.sql.query<Convo>(
    `insert into character_convos (guild_id, key, channel_id, started_at, used_at, lines, last_human_at, last_addressed_at)
     values (?, ?, ?, ?, ?, json_array(json(?)), ?, ?)
     on conflict (guild_id, key) do update set
       lines = json_insert(case when json_array_length(character_convos.lines) >= 6 then json_remove(character_convos.lines, '$[0]') else character_convos.lines end, '$[#]', json(?)),
       last_human_at = excluded.last_human_at,
       last_addressed_at = coalesce(excluded.last_addressed_at, character_convos.last_addressed_at),
       chime_answered = case when excluded.last_addressed_at is not null and character_convos.chime_at > excluded.last_human_at - ? then 1 else character_convos.chime_answered end,
       starter_answered = 1
     returning *`,
    guild, key, channel, at, at, json, at, addressed ? at : null, json, 10 * MINUTE,
  );
  return row!;
}

/** A conversation's row, made when it has none (a command in a channel nobody talked in yet). */
export async function loadConvo(ctx: Ctx, guild: string, key: string, channel: string): Promise<Convo> {
  const now = Date.now();
  await ctx.sql.exec("insert into character_convos (guild_id, key, channel_id, started_at, used_at) values (?, ?, ?, ?, ?) on conflict (guild_id, key) do nothing", guild, key, channel, now, now);
  return (await findConvo(ctx, guild, key))!;
}

export async function findConvo(ctx: Ctx, guild: string, key: string): Promise<Convo | null> {
  const [row] = await ctx.sql.query<Convo>("select * from character_convos where guild_id = ? and key = ?", guild, key);
  return row ?? null;
}

/** Save what a handler changed in a conversation's row (all of its state but its lines and times of people's messages). */
export async function saveConvo(ctx: Ctx, c: Convo): Promise<void> {
  await ctx.sql.exec(
    `update character_convos set started_at = ?, turns = ?, told = ?, busy_turn = ?, busy_at = ?, seen_id = ?,
       last_reply = ?, last_reply_at = ?, last_reply_to = ?, last_addressed_at = ?, last_react_at = ?,
       chime_at = ?, chime_gap = ?, chime_answered = ?, starter_at = ?, starter_answered = ?,
       quiet_until = ?, hush_until = ?, limits_told = ?, has_agent = ?, used_at = ?
     where guild_id = ? and key = ?`,
    c.started_at, c.turns, c.told, c.busy_turn, c.busy_at, c.seen_id, c.last_reply, c.last_reply_at, c.last_reply_to,
    c.last_addressed_at, c.last_react_at, c.chime_at, c.chime_gap, c.chime_answered, c.starter_at, c.starter_answered,
    c.quiet_until, c.hush_until, c.limits_told, c.has_agent, c.used_at, c.guild_id, c.key,
  );
}

export function linesOf(convo: Convo): Line[] {
  try { return JSON.parse(convo.lines) as Line[]; } catch { return []; }
}

export function jsonOf<T>(text: string | null, empty: T): T {
  if (!text) return empty;
  try { return JSON.parse(text) as T; } catch { return empty; }
}

/** A person, per place: when they first and last talked with it, days talked, memory off, and today's counts. */
export interface Person {
  guild_id: string; user_id: string; first_at: number; last_at: number; days: number; last_day: string;
  memory_off: number; notes_rev: number; hour_at: number; hour_count: number; day_count: number; pictures: number;
}

/** One more message for it from a person: their hour's and day's counts (and days talked), returned. */
export async function countPerson(ctx: Ctx, guild: string, user: string, now: number): Promise<Person> {
  const [row] = await ctx.sql.query<Person>(
    `insert into character_people (guild_id, user_id, first_at, last_at, days, last_day, hour_at, hour_count, day_count)
     values (?, ?, ?, ?, 1, ?, ?, 1, 1)
     on conflict (guild_id, user_id) do update set
       days = character_people.days + (character_people.last_day <> excluded.last_day),
       day_count = case when character_people.last_day = excluded.last_day then character_people.day_count + 1 else 1 end,
       pictures = case when character_people.last_day = excluded.last_day then character_people.pictures else 0 end,
       hour_count = case when character_people.hour_at > excluded.last_at - ? then character_people.hour_count + 1 else 1 end,
       hour_at = case when character_people.hour_at > excluded.last_at - ? then character_people.hour_at else excluded.last_at end,
       last_day = excluded.last_day, last_at = excluded.last_at
     returning *`,
    guild, user, now, now, utcDay(now), now, HOUR, HOUR,
  );
  return row!;
}

export async function peopleRows(ctx: Ctx, guild: string, users: readonly string[]): Promise<Person[]> {
  if (!users.length) return [];
  return ctx.sql.query<Person>("select * from character_people where guild_id = ? and user_id in (select value from json_each(?))", guild, JSON.stringify(users));
}

/** A server's day ('' for all DMs together): replies, pictures and join-ins today, and when the starter is due. */
export interface Server { guild_id: string; day: string; replies: number; pictures: number; chimes: number; starter_next: number | null; memory_off_at: number | null }

/** Count replies (and join-ins) today in a server, the day starting over at midnight UTC: the row after. */
export async function countServer(ctx: Ctx, guild: string, now: number, replies: number, chimes: number): Promise<Server> {
  const [row] = await ctx.sql.query<Server>(
    `insert into character_servers (guild_id, day, replies, chimes) values (?, ?, ?, ?)
     on conflict (guild_id) do update set
       replies = case when character_servers.day = excluded.day then character_servers.replies else 0 end + excluded.replies,
       chimes = case when character_servers.day = excluded.day then character_servers.chimes else 0 end + excluded.chimes,
       pictures = case when character_servers.day = excluded.day then character_servers.pictures else 0 end,
       day = excluded.day
     returning *`,
    guild, utcDay(now), replies, chimes,
  );
  return row!;
}

/** One picture more today for a person and their server, unless either has had its share: whether it fit. */
export async function takePicture(ctx: Ctx, guild: string, user: string, now: number, caps: { person: number; server: number }): Promise<boolean> {
  const day = utcDay(now);
  const person = await ctx.sql.exec("update character_people set pictures = pictures + 1 where guild_id = ? and user_id = ? and last_day = ? and pictures < ?", guild, user, day, caps.person);
  if (!person.changes) return false;
  const server = await ctx.sql.exec("update character_servers set pictures = pictures + 1 where guild_id = ? and day = ? and pictures < ?", guild, day, caps.server);
  return server.changes > 0;
}

export async function setStarterNext(ctx: Ctx, guild: string, at: number | null): Promise<void> {
  await ctx.sql.exec(
    "insert into character_servers (guild_id, day, starter_next) values (?, ?, ?) on conflict (guild_id) do update set starter_next = excluded.starter_next",
    guild, utcDay(Date.now()), at,
  );
}

/** A message waiting for its conversation's turn to end (`user_id` "" for a bot line from say()). */
export interface Pending {
  id: number; message_id: string | null; user_id: string; user_name: string; text: string;
  images: string; audio: string; flags: string; at: number;
}

export async function addPending(ctx: Ctx, guild: string, key: string, row: Omit<Pending, "id">): Promise<void> {
  await ctx.sql.exec(
    `insert into character_pending (guild_id, key, id, message_id, user_id, user_name, text, images, audio, flags, at)
     values (?, ?, (select coalesce(max(id), 0) + 1 from character_pending where guild_id = ? and key = ?), ?, ?, ?, ?, ?, ?, ?, ?)`,
    guild, key, guild, key, row.message_id, row.user_id, row.user_name, row.text, row.images, row.audio, row.flags, row.at,
  );
}

export async function listPending(ctx: Ctx, guild: string, key: string): Promise<Pending[]> {
  return ctx.sql.query<Pending>("select id, message_id, user_id, user_name, text, images, audio, flags, at from character_pending where guild_id = ? and key = ? order by id", guild, key);
}

export async function dropPending(ctx: Ctx, guild: string, key: string, upTo = Number.MAX_SAFE_INTEGER): Promise<void> {
  await ctx.sql.exec("delete from character_pending where guild_id = ? and key = ? and id <= ?", guild, key, upTo);
}

/** The channel conversation whose messages waited longest for room (the bot's turns were busy), but `except`. */
export async function oldestWaiting(ctx: Ctx, except: { guild: string; key: string }, staleBefore: number): Promise<{ guild_id: string; key: string } | null> {
  const [row] = await ctx.sql.query<{ guild_id: string; key: string }>(
    `select p.guild_id, p.key from character_pending p join character_convos c on c.guild_id = p.guild_id and c.key = p.key
     where p.guild_id <> '' and (c.busy_turn is null or c.busy_at < ?) and not (p.guild_id = ? and p.key = ?)
     group by p.guild_id, p.key order by min(p.at) limit 1`,
    staleBefore, except.guild, except.key,
  );
  return row ?? null;
}

/** Who spoke in a turn (for the tools: notes only about them). */
export async function recordTurn(ctx: Ctx, guild: string, turn: string, key: string, speakers: ReadonlyArray<{ id: string; name: string }>): Promise<void> {
  await ctx.sql.exec("insert into character_turns (guild_id, turn, key, speakers, at) values (?, ?, ?, ?, ?) on conflict (guild_id, turn) do nothing", guild, turn, key, JSON.stringify(speakers), Date.now());
}

export async function turnSpeakers(ctx: Ctx, guild: string, turn: string): Promise<Array<{ id: string; name: string }> | null> {
  const [row] = await ctx.sql.query<{ speakers: string }>("select speakers from character_turns where guild_id = ? and turn = ?", guild, turn);
  return row ? jsonOf(row.speakers, []) : null;
}

/** The daily tidy-up (README.md, "What it keeps"): every server's old rows, as the spec's retention says. */
export async function sweepTables(ctx: Ctx, now: number, daily: boolean): Promise<void> {
  // Lines last 15 minutes; waiting messages an hour.
  await ctx.sql.exec("update character_convos set lines = '[]' where lines <> '[]' and last_human_at < ?", now - 15 * MINUTE);
  await ctx.sql.exec("delete from character_pending where at < ?", now - HOUR);
  if (!daily) return;
  await ctx.sql.exec("update character_convos set last_reply = null, last_reply_to = null where last_reply_at < ?", now - DAY);
  await ctx.sql.exec("delete from character_turns where at < ?", now - DAY);
  // camelRun deletes an agent unused for 30 days; a conversation unused for 60 is gone.
  await ctx.sql.exec("update character_convos set has_agent = 0 where has_agent = 1 and used_at < ?", now - 30 * DAY);
  await ctx.sql.exec("delete from character_convos where used_at < ? and coalesce(last_human_at, 0) < ?", now - 60 * DAY, now - 60 * DAY);
  // A server that turned Memory off 30 days ago loses its notes; someone not seen in a year in a place, theirs there.
  await ctx.sql.exec("delete from character_notes where guild_id in (select guild_id from character_servers where memory_off_at < ?)", now - 30 * DAY);
  await ctx.sql.exec("delete from character_notes where exists (select 1 from character_people p where p.guild_id = character_notes.guild_id and p.user_id = character_notes.user_id and p.last_at < ?)", now - 365 * DAY);
  await ctx.sql.exec("delete from character_people where last_at < ?", now - 365 * DAY);
}
