// The character's tables, and the queries most of the module shares. `guild_id` is "" for DMs. A conversation is a
// channel or thread (`c:<channel>`) or one person's DMs (`d:<user>`): the same key names its agent. Events run one at a
// time per bot, so a handler reads a conversation's row, changes it in memory and saves it (`saveConvo`) safely.
// (In an upsert's `do update`, a bare column is the row's value before, and `excluded.x` the new one.)
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  // told: what the agent was told, and when ({"place":[hash,at],"<user>":[rev,at]}); lines: the last 6 messages
  // [id, name, text, at]; busy_turn: a turn running; limits_told: which limit lines went out here today.
  `create table if not exists character_convos (guild_id text not null, key text not null, channel_id text not null,
started_at integer not null, turns integer not null default 0, told text not null default '{}',
busy_turn text, busy_at integer, lines text not null default '[]', seen_id text,
last_reply text, last_reply_at integer, last_reply_to text, last_human_at integer, last_addressed_at integer, last_react_at integer,
chime_at integer, chime_gap integer, chime_answered integer not null default 1, starter_at integer, starter_answered integer not null default 1,
quiet_until integer, hush_until integer, limits_told text not null default '{}', has_agent integer not null default 0, used_at integer not null,
persona integer, primary key (guild_id, key))`,
  // What waits for its conversation's turn to end: `heard` is turn.ts's Heard (a message, or a bot line from say()).
  "create table if not exists character_pending (guild_id text not null, key text not null, id integer not null, heard text not null, at integer not null, primary key (guild_id, key, id))",
  // A person per place: days talked, memory off, notes_rev (their notes changed), today's counts, and crisis_at (when
  // the helpline line last went to them: set only once it was sent).
  `create table if not exists character_people (guild_id text not null, user_id text not null,
first_at integer not null, last_at integer not null, days integer not null default 1, last_day text not null,
memory_off integer not null default 0, notes_rev integer not null default 0, hour_at integer not null default 0,
hour_count integer not null default 0, day_count integer not null default 0, pictures integer not null default 0,
crisis_at integer, primary key (guild_id, user_id))`,
  "create index if not exists character_people_last on character_people (guild_id, last_at)",
  "create table if not exists character_notes (guild_id text not null, user_id text not null, id integer not null, text text not null, at integer not null, primary key (guild_id, user_id, id))",
  "create index if not exists character_notes_user on character_notes (user_id, at)",
  // A server's day ('' for all DMs together): replies, pictures and join-ins today; the starter; Memory turned off.
  `create table if not exists character_servers (guild_id text not null primary key, day text not null, replies integer not null default 0,
pictures integer not null default 0, chimes integer not null default 0, starter_next integer, memory_off_at integer)`,
  // Who spoke in a turn: the tools keep notes only about them.
  "create table if not exists character_turns (guild_id text not null, turn text not null, key text not null, speakers text not null, at integer not null, primary key (guild_id, turn))",
  // crisis_owed: the helpline line was told to wait in a DM, where no timer can post it: their next message gets it.
  "alter table character_people add column crisis_owed integer not null default 0",
];

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** "2026-10-29": the UTC day, which Replies a day and the per-person day count follow. */
export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
/** The next midnight UTC: when the day's counts and the AI budget start over. */
export const nextMidnight = (at: number) => Date.parse(utcDay(at)) + DAY;

export function jsonOf<T>(text: string | null, empty: T): T {
  try { return text ? (JSON.parse(text) as T) : empty; } catch { return empty; }
}

/** A conversation's row. Times are epoch ms; JSON columns are text. */
export interface Convo {
  guild_id: string; key: string; channel_id: string; started_at: number; turns: number; told: string;
  busy_turn: string | null; busy_at: number | null; lines: string; seen_id: string | null;
  last_reply: string | null; last_reply_at: number | null; last_reply_to: string | null;
  last_human_at: number | null; last_addressed_at: number | null; last_react_at: number | null;
  chime_at: number | null; chime_gap: number | null; chime_answered: number; starter_at: number | null; starter_answered: number;
  quiet_until: number | null; hush_until: number | null; limits_told: string; has_agent: number; used_at: number;
  /** A hash of the instructions its agent has: a persona changed since starts the conversation over. */
  persona: number | null;
}

/** A conversation's key (its agent's too): a channel or thread everyone shares, or one person's DMs. */
export const convoKey = (guild: string | null, channel: string, user: string) => (guild ? `c:${channel}` : `d:${user}`);

/** One of a channel's last messages: [message id, name, text (200 characters), at]. */
export type Line = [string, string, string, number];
export const linesOf = (convo: Convo) => jsonOf<Line[]>(convo.lines, []);

/**
 * A person's message in a conversation: its line kept (the last 6), the time noted, and the row returned: the cheap
 * path's one query. `addressed`: it talked to the character (which also answers its join-in of the last 10 minutes).
 */
export async function noteMessage(ctx: Ctx, guild: string, key: string, channel: string, line: Line, addressed: boolean): Promise<Convo> {
  const at = line[3], json = JSON.stringify(line);
  const [row] = await ctx.sql.query<Convo>(
    `insert into character_convos (guild_id, key, channel_id, started_at, used_at, lines, last_human_at, last_addressed_at) values (?, ?, ?, ?, ?, json_array(json(?)), ?, ?)
on conflict (guild_id, key) do update set lines = json_insert(case when json_array_length(lines) >= 6 then json_remove(lines, '$[0]') else lines end, '$[#]', json(?)),
last_human_at = excluded.last_human_at, last_addressed_at = coalesce(excluded.last_addressed_at, last_addressed_at), starter_answered = 1,
chime_answered = case when excluded.last_addressed_at is not null and chime_at > ? then 1 else chime_answered end returning *`,
    guild, key, channel, at, at, json, at, addressed ? at : null, json, at - 10 * MINUTE,
  );
  return row!;
}

export async function findConvo(ctx: Ctx, guild: string, key: string): Promise<Convo | null> {
  return (await ctx.sql.query<Convo>("select * from character_convos where guild_id = ? and key = ?", guild, key))[0] ?? null;
}

/** A conversation's row, made when it has none (a command in a channel nobody talked in yet). */
export async function loadConvo(ctx: Ctx, guild: string, key: string, channel: string): Promise<Convo> {
  await ctx.sql.exec("insert into character_convos (guild_id, key, channel_id, started_at, used_at) values (?, ?, ?, ?, ?) on conflict do nothing", guild, key, channel, Date.now(), Date.now());
  return (await findConvo(ctx, guild, key))!;
}

/** Save what a handler changed in a conversation's row (its state; not the lines and times noteMessage keeps). */
export async function saveConvo(ctx: Ctx, c: Convo): Promise<void> {
  await ctx.sql.exec(
    `update character_convos set started_at = ?, turns = ?, told = ?, busy_turn = ?, busy_at = ?, seen_id = ?, last_reply = ?, last_reply_at = ?,
last_reply_to = ?, last_addressed_at = ?, last_react_at = ?, chime_at = ?, chime_gap = ?, chime_answered = ?, starter_at = ?, starter_answered = ?,
quiet_until = ?, hush_until = ?, limits_told = ?, has_agent = ?, used_at = ?, persona = ? where guild_id = ? and key = ?`,
    c.started_at, c.turns, c.told, c.busy_turn, c.busy_at, c.seen_id, c.last_reply, c.last_reply_at, c.last_reply_to, c.last_addressed_at,
    c.last_react_at, c.chime_at, c.chime_gap, c.chime_answered, c.starter_at, c.starter_answered, c.quiet_until, c.hush_until, c.limits_told,
    c.has_agent, c.used_at, c.persona, c.guild_id, c.key,
  );
}

/** A person, per place: when they first and last talked with it, days talked, memory off, and today's counts. */
export interface Person {
  guild_id: string; user_id: string; first_at: number; last_at: number; days: number; last_day: string;
  memory_off: number; notes_rev: number; hour_at: number; hour_count: number; day_count: number; pictures: number;
  /** When the helpline line last went to them (null: never). */
  crisis_at: number | null;
  /** 1: the line was told to wait in their DM, and they get it with their next message. */
  crisis_owed: number;
}

/** One more message for it from a person: their hour's and day's counts (and days talked), returned. */
export async function countPerson(ctx: Ctx, guild: string, user: string, now: number): Promise<Person> {
  const [row] = await ctx.sql.query<Person>(
    `insert into character_people (guild_id, user_id, first_at, last_at, last_day, hour_at, hour_count, day_count) values (?, ?, ?, ?, ?, ?, 1, 1)
on conflict (guild_id, user_id) do update set days = days + (last_day <> excluded.last_day),
day_count = case when last_day = excluded.last_day then day_count + 1 else 1 end, pictures = case when last_day = excluded.last_day then pictures else 0 end,
hour_count = case when hour_at > ? then hour_count + 1 else 1 end, hour_at = case when hour_at > ? then hour_at else excluded.hour_at end,
last_day = excluded.last_day, last_at = excluded.last_at returning *`,
    guild, user, now, now, utcDay(now), now, now - HOUR, now - HOUR,
  );
  return row!;
}

/** The helpline line went to these people at `now` (and is owed to them no more). */
export async function markCrisis(ctx: Ctx, guild: string, users: readonly string[], now: number): Promise<void> {
  if (!users.length) return;
  // One statement for everyone (`where true`: SQLite reads "select … on conflict" without a where as part of the select).
  await ctx.sql.exec(
    "insert into character_people (guild_id, user_id, first_at, last_at, last_day, crisis_at) select ?, value, ?, ?, ?, ? from json_each(?) where true on conflict (guild_id, user_id) do update set crisis_at = excluded.crisis_at, crisis_owed = 0",
    guild, now, now, utcDay(now), now, JSON.stringify(users),
  );
}

/** The helpline line was told to wait in these people's DMs: they are owed it (their next message gets it). */
export async function oweCrisis(ctx: Ctx, users: readonly string[], now: number): Promise<void> {
  await ctx.sql.exec(
    "insert into character_people (guild_id, user_id, first_at, last_at, last_day, crisis_owed) select '', value, ?, ?, ?, 1 from json_each(?) where true on conflict (guild_id, user_id) do update set crisis_owed = 1",
    now, now, utcDay(now), JSON.stringify(users),
  );
}

export async function peopleRows(ctx: Ctx, guild: string, users: readonly string[]): Promise<Person[]> {
  if (!users.length) return [];
  return ctx.sql.query<Person>("select * from character_people where guild_id = ? and user_id in (select value from json_each(?))", guild, JSON.stringify(users));
}

export interface Server { guild_id: string; day: string; replies: number; pictures: number; chimes: number; starter_next: number | null; memory_off_at: number | null }

/** Count replies (and join-ins) today in a server, the day starting over at midnight UTC: the row after. */
export async function countServer(ctx: Ctx, guild: string, now: number, replies: number, chimes: number): Promise<Server> {
  const [row] = await ctx.sql.query<Server>(
    `insert into character_servers (guild_id, day, replies, chimes) values (?, ?, ?, ?) on conflict (guild_id) do update set
replies = case when day = excluded.day then replies else 0 end + excluded.replies, chimes = case when day = excluded.day then chimes else 0 end + excluded.chimes,
pictures = case when day = excluded.day then pictures else 0 end, day = excluded.day returning *`,
    guild, utcDay(now), replies, chimes,
  );
  return row!;
}

/** A reply counted for a message that wasn't answered (a person's own limit stopped it): given back to the server. */
export async function giveReply(ctx: Ctx, guild: string, now: number): Promise<void> {
  await ctx.sql.exec("update character_servers set replies = max(0, replies - 1) where guild_id = ? and day = ?", guild, utcDay(now));
}

/** One picture more today for a person and their server, unless either has had its share: whether it fit. */
export async function takePicture(ctx: Ctx, guild: string, user: string, now: number, caps: { person: number; server: number }): Promise<boolean> {
  const day = utcDay(now);
  const person = await ctx.sql.exec("update character_people set pictures = pictures + 1 where guild_id = ? and user_id = ? and last_day = ? and pictures < ?", guild, user, day, caps.person);
  if (!person.changes) return false;
  if ((await ctx.sql.exec("update character_servers set pictures = pictures + 1 where guild_id = ? and day = ? and pictures < ?", guild, day, caps.server)).changes) return true;
  // The server had its share: the person keeps theirs.
  await ctx.sql.exec("update character_people set pictures = pictures - 1 where guild_id = ? and user_id = ?", guild, user);
  return false;
}

/** A picture counted for a turn that never started: given back to the person and the server (it counts when sent). */
export async function givePicture(ctx: Ctx, guild: string, user: string, now: number): Promise<void> {
  await ctx.sql.exec("update character_people set pictures = max(0, pictures - 1) where guild_id = ? and user_id = ?", guild, user);
  await ctx.sql.exec("update character_servers set pictures = max(0, pictures - 1) where guild_id = ? and day = ?", guild, utcDay(now));
}

export async function setStarterNext(ctx: Ctx, guild: string, at: number | null): Promise<void> {
  await ctx.sql.exec("insert into character_servers (guild_id, day, starter_next) values (?, '', ?) on conflict (guild_id) do update set starter_next = excluded.starter_next", guild, at);
}

/** Something waiting for its conversation's turn to end: `heard` as JSON, and when it came. */
export interface Pending { id: number; heard: string; at: number }

export async function addPending(ctx: Ctx, guild: string, key: string, heard: { at: number }): Promise<void> {
  await ctx.sql.exec(
    "insert into character_pending (guild_id, key, id, heard, at) select ?, ?, coalesce(max(id), 0) + 1, ?, ? from character_pending where guild_id = ? and key = ?",
    guild, key, JSON.stringify(heard), heard.at, guild, key,
  );
}

/**
 * The most waiting messages a turn reads: the newest 150, and no more than PENDING_BYTES of them. A call's result may not
 * pass 1 MiB, so a raid of long messages read whole would fail every later turn here, a crisis one too. A turn that sends
 * them also drops the older rows (`dropPending` up to the newest read), and `heardOf` keeps each message to 2,000
 * characters. The count alone is not enough: the result carries each row's JSON as a JSON string again, where a quote or
 * a backslash costs 4 bytes and a control character 7, so 150 rows of 2,000 quotes pass 1 MiB.
 */
const PENDING_READ = 150;
/** 700,000 bytes is 70% of the 1 MiB result, with room for each row's id and time and the brackets. */
const PENDING_BYTES = 700_000;

/**
 * A conversation's waiting messages, oldest first: the newest that fit PENDING_READ rows and PENDING_BYTES. `bytes` is what
 * a row costs in the result: its UTF-8 bytes, and one more for each quote and backslash (the JSON string escapes them
 * again); `total` adds them up from the newest row back.
 */
export async function listPending(ctx: Ctx, guild: string, key: string): Promise<Pending[]> {
  return ctx.sql.query<Pending>(
    `select id, heard, at from (
select id, heard, at, sum(bytes) over (order by id desc) as total from (
select id, heard, at, length(cast(heard as blob)) + (length(heard) - length(replace(heard, '"', ''))) + (length(heard) - length(replace(heard, char(92), ''))) as bytes
from character_pending where guild_id = ? and key = ? order by id desc limit ?)
) where total <= ? order by id`,
    guild, key, PENDING_READ, PENDING_BYTES,
  );
}

/** Whether anything waits in a conversation. */
export async function hasPending(ctx: Ctx, guild: string, key: string): Promise<boolean> {
  return (await ctx.sql.query("select 1 from character_pending where guild_id = ? and key = ? limit 1", guild, key)).length > 0;
}

/** Delete a conversation's waiting messages, up to `upTo` (those just sent), or all. */
export async function dropPending(ctx: Ctx, guild: string, key: string, upTo = Number.MAX_SAFE_INTEGER): Promise<void> {
  await ctx.sql.exec("delete from character_pending where guild_id = ? and key = ? and id <= ?", guild, key, upTo);
}

/** The channel conversation whose messages waited longest for room (the bot's turns were busy), but `except`. */
export async function oldestWaiting(ctx: Ctx, except: string, staleBefore: number): Promise<{ guild_id: string; key: string } | null> {
  const [row] = await ctx.sql.query<{ guild_id: string; key: string }>(
    `select p.guild_id, p.key from character_pending p join character_convos c using (guild_id, key)
where p.guild_id <> '' and p.key <> ? and (c.busy_turn is null or c.busy_at < ?) group by p.guild_id, p.key order by min(p.at) limit 1`,
    except, staleBefore,
  );
  return row ?? null;
}

/** Who spoke in a turn (for the tools: notes only about them), and who that was. */
export async function recordTurn(ctx: Ctx, guild: string, turn: string, key: string, speakers: ReadonlyArray<{ id: string; name: string }>): Promise<void> {
  await ctx.sql.exec("insert into character_turns (guild_id, turn, key, speakers, at) values (?, ?, ?, ?, ?) on conflict do nothing", guild, turn, key, JSON.stringify(speakers), Date.now());
}

/** A turn's end, handled once: false when its agent event came before (camel delivers at least once). */
export async function claimTurn(ctx: Ctx, guild: string, turn: string): Promise<boolean> {
  return (await ctx.sql.query("delete from character_turns where guild_id = ? and turn = ? returning turn", guild, turn)).length > 0;
}

export async function turnSpeakers(ctx: Ctx, guild: string, turn: string): Promise<Array<{ id: string; name: string }> | null> {
  const [row] = await ctx.sql.query<{ speakers: string }>("select speakers from character_turns where guild_id = ? and turn = ?", guild, turn);
  return row ? jsonOf(row.speakers, []) : null;
}

/** The hourly tidy-up, and the daily one (README.md, "What it keeps"), across every server. */
export async function sweepTables(ctx: Ctx, now: number, daily: boolean): Promise<void> {
  const run = (sql: string, ...ago: number[]) => ctx.sql.exec(sql, ...ago.map(ms => now - ms));
  // Channels' last lines last 15 minutes; waiting messages an hour.
  await run("update character_convos set lines = '[]' where lines <> '[]' and last_human_at < ?", 15 * MINUTE);
  await run("delete from character_pending where at < ?", HOUR);
  if (!daily) return;
  await run("update character_convos set last_reply = null, last_reply_to = null where last_reply_at < ?", DAY);
  await run("delete from character_turns where at < ?", DAY);
  // camelRun deletes an agent unused for 30 days; a conversation unused for 60 goes.
  await run("update character_convos set has_agent = 0 where has_agent = 1 and used_at < ?", 30 * DAY);
  await run("delete from character_convos where used_at < ? and coalesce(last_human_at, 0) < ?", 60 * DAY, 60 * DAY);
  // A server that turned Memory off 30 days ago loses its notes; someone not seen in a place for a year, theirs there.
  await run("delete from character_notes where guild_id in (select guild_id from character_servers where memory_off_at < ?)", 30 * DAY);
  await run("delete from character_notes where exists (select 1 from character_people p where p.guild_id = character_notes.guild_id and p.user_id = character_notes.user_id and p.last_at < ?)", 365 * DAY);
  // A note another module saved for someone who never talked here (voice's, through the bus) has no row to say when they
  // were last seen: it goes a year after it was saved.
  await run("delete from character_notes where at < ? and not exists (select 1 from character_people p where p.guild_id = character_notes.guild_id and p.user_id = character_notes.user_id)", 365 * DAY);
  await run("delete from character_people where last_at < ?", 365 * DAY);
}
