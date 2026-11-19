// Verification's tables, and every query on them. All are keyed by server first; Discord ids are text. Raid mode is
// core's (core.raid), and Roblox accounts are the roblox module's: neither is kept here.
//
// - verification_servers: per server, the gate's start (members who joined before skip the check), the panel, setup's
//   step 2, the raid alert, Give everyone's total, Hide's plan, the day the AI-budget line was logged, and the safety
//   check's member count, when it read it, and when it warned.
// - verification_members: per person who pressed Verify (or was let in): where they are, how they got in, what staff saw.
// - verification_attempts: one live step of a check per person. Its id is in the buttons' customIds; the plan and the
//   answer (the emoji's place) are only here.
// - verification_events: what happened when, for 30 days: raid counts, batch signals, misses, the week's numbers.
// - verification_links: Minecraft names (`game` stays for later games), until unlinked.
// - verification_locks: channel overwrites the bot changed (CHANNELS), each as it first was, until undone.
import type { Ctx, SqlValue } from "camel-bots";

export const MIGRATIONS = [
  "create table if not exists verification_servers (guild_id text primary key not null, started_at integer, panel_channel text, panel_message text, verify_channel text, made_channel integer not null default 0, hidden integer not null default 0, setup_by text not null default '', step2_at integer, alert_channel text, alert_message text, give_total integer not null default 0, plan text, ai_note_day text not null default '', members_seen integer, members_at integer, warned_at integer)",
  "create table if not exists verification_members (guild_id text not null, user_id text not null, status text not null default 'started', via text not null default '', at integer not null default 0, by text not null default '', name text not null default '', avatar text not null default '', account_at integer not null default 0, joined_at integer, left_at integer, break_until integer not null default 0, rules_at integer, reason text not null default '', signals text not null default '[]', answer text, deny_reason text, denials integer not null default 0, review_channel text, review_message text, primary key (guild_id, user_id))",
  "create index if not exists verification_members_status on verification_members (guild_id, status, at)",
  "create table if not exists verification_attempts (guild_id text not null, user_id text not null, id text not null, kind text not null, expected integer not null default -1, data text not null default '{}', made_at integer not null, primary key (guild_id, user_id))",
  "create unique index if not exists verification_attempts_id on verification_attempts (guild_id, id)",
  "create table if not exists verification_events (guild_id text not null, kind text not null, at integer not null, user_id text not null, young integer not null default 0, account_at integer not null default 0, primary key (guild_id, kind, at, user_id))",
  "create table if not exists verification_links (guild_id text not null, user_id text not null, game text not null, account_id text not null, account_name text not null, edition text not null default '', proven integer not null default 0, linked_at integer not null, primary key (guild_id, user_id, game))",
  "create index if not exists verification_links_account on verification_links (guild_id, game, account_id)",
  "create table if not exists verification_locks (guild_id text not null, channel_id text not null, target text not null, before text, at integer not null, primary key (guild_id, channel_id, target))",
];

export type Status = "started" | "verified" | "pending" | "denied" | "approved" | "removed";
export type EventKind = "start" | "pass" | "miss" | "join" | "staff" | "kick";

export const EMPTY_SERVER = {
  started_at: null as number | null, panel_channel: null as string | null, panel_message: null as string | null, verify_channel: null as string | null,
  made_channel: 0, hidden: 0, setup_by: "", step2_at: null as number | null, alert_channel: null as string | null, alert_message: null as string | null,
  give_total: 0, plan: null as string | null, ai_note_day: "",
  // The safety check's last member count and when it was read, and when it last warned (never again after that).
  members_seen: null as number | null, members_at: null as number | null, warned_at: null as number | null,
};
export type Server = typeof EMPTY_SERVER;

const EMPTY_MEMBER = {
  status: "started" as Status, via: "", at: 0, by: "", name: "", avatar: "", account_at: 0, joined_at: null as number | null, left_at: null as number | null,
  break_until: 0, rules_at: null as number | null, reason: "", signals: "[]", answer: null as string | null, deny_reason: null as string | null,
  denials: 0, review_channel: null as string | null, review_message: null as string | null,
};
export type Member = typeof EMPTY_MEMBER & { user_id: string };

/**
 * An insert of a whole row by its columns (`keys`, all after the key), updating every column on a conflict. The names
 * are this file's own constants, never anything typed in.
 */
function upsert(table: string, key: readonly string[], columns: readonly string[]): string {
  const all = [...key, ...columns];
  return `insert into ${table} (${all.join(", ")}) values (${all.map(() => "?").join(", ")}) on conflict (${key.join(", ")}) do update set ${columns.map(column => `${column} = excluded.${column}`).join(", ")}`;
}
const SERVER_COLUMNS = Object.keys(EMPTY_SERVER) as Array<keyof Server>;
const SAVE_SERVER = upsert("verification_servers", ["guild_id"], SERVER_COLUMNS);
const MEMBER_COLUMNS = Object.keys(EMPTY_MEMBER) as Array<keyof typeof EMPTY_MEMBER>;
const SAVE_MEMBER = upsert("verification_members", ["guild_id", "user_id"], MEMBER_COLUMNS);

export async function getServer(ctx: Ctx, guild: string): Promise<Server | null> {
  const [row] = await ctx.sql.query<Server>("select * from verification_servers where guild_id = ?", guild);
  return row ?? null;
}

/** Change some of a server's columns: its row as it is, with these, written whole (made when missing). */
export async function saveServer(ctx: Ctx, guild: string, values: Partial<Server>): Promise<Server> {
  const row: Server = { ...EMPTY_SERVER, ...(await getServer(ctx, guild)), ...values };
  await ctx.sql.exec(SAVE_SERVER, guild, ...SERVER_COLUMNS.map(column => row[column]));
  return row;
}

export async function getMember(ctx: Ctx, guild: string, user: string): Promise<Member | null> {
  const [row] = await ctx.sql.query<Member>("select * from verification_members where guild_id = ? and user_id = ?", guild, user);
  return row ?? null;
}

/** Change some of a person's columns: their row as it is, with these, written whole (made when missing). */
export async function saveMember(ctx: Ctx, guild: string, user: string, values: Partial<Omit<Member, "user_id">>): Promise<Member> {
  const row: Member = { ...EMPTY_MEMBER, ...(await getMember(ctx, guild, user)), ...values, user_id: user };
  await ctx.sql.exec(SAVE_MEMBER, guild, user, ...MEMBER_COLUMNS.map(column => row[column] as SqlValue));
  return row;
}

/** Who waits for staff, oldest first (a page of `size`), and how many. */
export async function pending(ctx: Ctx, guild: string, page = 0, size = 0): Promise<{ rows: Member[]; total: number }> {
  const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from verification_members where guild_id = ? and status = 'pending'", guild);
  const rows = size ? await ctx.sql.query<Member>("select * from verification_members where guild_id = ? and status = 'pending' order by at, user_id limit ? offset ?", guild, size, page * size) : [];
  return { rows, total: count?.n ?? 0 };
}

/**
 * Turn away everyone who was waiting at `before`, oldest first, `chunk` at a time (a query returns 10,000 rows at
 * most) and `most` in all: who they were and their review card (changed after), and how many of them still wait.
 */
export async function denyAllPending(ctx: Ctx, guild: string, by: string, reason: string, before: number, chunk: number, most: number): Promise<{ denied: Array<{ user_id: string; review_message: string | null }>; more: number }> {
  const at = Date.now(), denied: Array<{ user_id: string; review_message: string | null }> = [];
  while (denied.length < most) {
    const size = Math.min(chunk, most - denied.length);
    const rows = await ctx.sql.query<{ user_id: string; review_message: string | null }>(
      `update verification_members set status = 'denied', by = ?, deny_reason = ?, at = ?, denials = denials + 1
        where guild_id = ? and user_id in (select user_id from verification_members where guild_id = ? and status = 'pending' and at <= ? order by at, user_id limit ?)
        returning user_id, review_message`,
      by, reason, at, guild, guild, before, size,
    );
    denied.push(...rows);
    if (rows.length < size) return { denied, more: 0 };
  }
  const [left] = await ctx.sql.query<{ n: number }>("select count(*) as n from verification_members where guild_id = ? and status = 'pending' and at <= ?", guild, before);
  return { denied, more: left?.n ?? 0 };
}

export async function addEvent(ctx: Ctx, guild: string, kind: EventKind, user: string, accountAt = 0, young = false): Promise<void> {
  await ctx.sql.exec("insert into verification_events (guild_id, kind, at, user_id, young, account_at) values (?, ?, ?, ?, ?, ?) on conflict do nothing", guild, kind, Date.now(), user, young ? 1 : 0, accountAt);
}

/** People who did `kind` since `since`, and how many of them were young accounts. */
export async function countEvents(ctx: Ctx, guild: string, kind: EventKind, since: number): Promise<{ people: number; young: number }> {
  const [row] = await ctx.sql.query<{ people: number; young: number }>(
    "select count(distinct user_id) as people, count(distinct case when young = 1 then user_id end) as young from verification_events where guild_id = ? and kind = ? and at > ?",
    guild, kind, since,
  );
  return { people: row?.people ?? 0, young: row?.young ?? 0 };
}

/** People of each kind since `since`: raid mode's minute line and /settings' week. */
export async function eventCounts(ctx: Ctx, guild: string, since: number): Promise<Record<EventKind, number>> {
  const rows = await ctx.sql.query<{ kind: EventKind; n: number }>("select kind, count(distinct user_id) as n from verification_events where guild_id = ? and at > ? group by kind", guild, since);
  return Object.assign({ start: 0, pass: 0, miss: 0, join: 0, staff: 0, kick: 0 }, Object.fromEntries(rows.map(row => [row.kind, row.n])));
}

/** When the first event of `kind` since `since` happened, or null (the kick window's oldest). */
export async function firstEventAt(ctx: Ctx, guild: string, kind: EventKind, since: number): Promise<number | null> {
  const [row] = await ctx.sql.query<{ at: number | null }>("select min(at) as at from verification_events where guild_id = ? and kind = ? and at > ?", guild, kind, since);
  return row?.at ?? null;
}

/** Someone's misses in the last 10 minutes and the day, and the other accounts made within a minute of theirs that tried today. */
export async function signalsOf(ctx: Ctx, guild: string, user: string, recentMs: number): Promise<{ recent: number; today: number; batch: number }> {
  const now = Date.now();
  const accountAt = Number(BigInt(user) >> 22n) + 1_420_070_400_000;
  const [row] = await ctx.sql.query<{ recent: number | null; today: number | null; batch: number }>(
    `select sum(kind = 'miss' and user_id = ? and at > ?) as recent, sum(kind = 'miss' and user_id = ?) as today,
       count(distinct case when kind = 'start' and user_id <> ? and account_at between ? and ? then user_id end) as batch
     from verification_events where guild_id = ? and at > ?`,
    user, now - recentMs, user, user, accountAt - 60_000, accountAt + 60_000, guild, now - 86_400_000,
  );
  return { recent: row?.recent ?? 0, today: row?.today ?? 0, batch: row?.batch ?? 0 };
}

/** Staff's Reset: their misses are forgotten. */
export async function clearMisses(ctx: Ctx, guild: string, user: string): Promise<void> {
  await ctx.sql.exec("delete from verification_events where guild_id = ? and kind = 'miss' and user_id = ?", guild, user);
}

export interface Attempt { user_id: string; expected: number; data: string; made_at: number }

/** A new step for someone (their old one goes): its id, 8 letters, for the buttons' customIds. */
export async function newAttempt(ctx: Ctx, guild: string, user: string, kind: string, data: unknown, expected = -1): Promise<string> {
  const id = Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
  await ctx.sql.exec(
    `insert into verification_attempts (guild_id, user_id, id, kind, expected, data, made_at) values (?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set id = excluded.id, kind = excluded.kind, expected = excluded.expected, data = excluded.data, made_at = excluded.made_at`,
    guild, user, id, kind, expected, JSON.stringify(data), Date.now(),
  );
  return id;
}

/** Someone's step that a button names, used up as it is read: null when it isn't theirs, or is gone. */
export async function takeAttempt(ctx: Ctx, guild: string, id: string, user: string): Promise<Attempt | null> {
  const [row] = await ctx.sql.query<Attempt>("delete from verification_attempts where guild_id = ? and id = ? and user_id = ? returning user_id, expected, data, made_at", guild, id, user);
  return row ?? null;
}

/** Whose step this is, when it is still there. */
export async function attemptOwner(ctx: Ctx, guild: string, id: string): Promise<string | null> {
  const [row] = await ctx.sql.query<{ user_id: string }>("select user_id from verification_attempts where guild_id = ? and id = ?", guild, id);
  return row?.user_id ?? null;
}

export interface Link { account_id: string; account_name: string; edition: string }

export async function getLink(ctx: Ctx, guild: string, user: string): Promise<Link | null> {
  const [row] = await ctx.sql.query<Link>("select account_id, account_name, edition from verification_links where guild_id = ? and user_id = ? and game = 'minecraft'", guild, user);
  return row ?? null;
}

/** Who else has this Minecraft account linked here, or null. */
export async function linkedTo(ctx: Ctx, guild: string, account: string, user: string): Promise<string | null> {
  const [row] = await ctx.sql.query<{ user_id: string }>("select user_id from verification_links where guild_id = ? and game = 'minecraft' and account_id = ? and user_id <> ? limit 1", guild, account, user);
  return row?.user_id ?? null;
}

/** Keep someone's claimed Minecraft name (never proven). */
export async function saveLink(ctx: Ctx, guild: string, user: string, account: { id: string; name: string; edition: string }): Promise<void> {
  await ctx.sql.exec(
    `insert into verification_links (guild_id, user_id, game, account_id, account_name, edition, proven, linked_at) values (?, ?, 'minecraft', ?, ?, ?, 0, ?)
     on conflict (guild_id, user_id, game) do update set account_id = excluded.account_id, account_name = excluded.account_name, edition = excluded.edition, linked_at = excluded.linked_at`,
    guild, user, account.id, account.name, account.edition, Date.now(),
  );
}

export async function dropLink(ctx: Ctx, guild: string, user: string): Promise<void> {
  await ctx.sql.exec("delete from verification_links where guild_id = ? and user_id = ? and game = 'minecraft'", guild, user);
}

export interface Lock { channel_id: string; target: string; before: string | null }

/** Keep a channel overwrite as it was before the bot's first change to it (a later change keeps the first). */
export async function keepLock(ctx: Ctx, guild: string, channel: string, target: string, before: unknown): Promise<void> {
  await ctx.sql.exec("insert into verification_locks (guild_id, channel_id, target, before, at) values (?, ?, ?, ?, ?) on conflict do nothing", guild, channel, target, before ? JSON.stringify(before) : null, Date.now());
}

export async function listLocks(ctx: Ctx, guild: string): Promise<Lock[]> {
  return ctx.sql.query<Lock>("select channel_id, target, before from verification_locks where guild_id = ? order by at", guild);
}

export async function dropLock(ctx: Ctx, guild: string, channel: string, target: string): Promise<void> {
  await ctx.sql.exec("delete from verification_locks where guild_id = ? and channel_id = ? and target = ?", guild, channel, target);
}

/** Old rows, across every server: events and answers after 30 days, unfinished people after 90, stale steps. */
export async function tidy(ctx: Ctx): Promise<void> {
  const now = Date.now();
  await ctx.sql.exec("delete from verification_events where at < ?", now - 30 * 86_400_000);
  await ctx.sql.exec("update verification_members set answer = null where answer is not null and at < ?", now - 30 * 86_400_000);
  await ctx.sql.exec("delete from verification_members where status = 'started' and at < ?", now - 90 * 86_400_000);
  await ctx.sql.exec("delete from verification_attempts where made_at < ?", now - 86_400_000);
}
