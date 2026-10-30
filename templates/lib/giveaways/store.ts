// Giveaways' tables, and every query on them. Everything is keyed by server first; Discord ids are text. Counters
// (entries, tickets) live on the giveaway's row and change only when an entry was really added or removed, so nothing
// counts thousands of entries. Migrations are append-only: add an `alter table` at the end, never edit one.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  "create table if not exists giveaways_giveaways (guild_id text not null, number integer not null, channel_id text not null, message_id text not null, host_id text not null, host_name text not null, prize text not null, about text not null, winners integer not null, role_id text, level integer not null, ping_role text, status text not null, starts_at integer not null, ends_at integer not null, ended_at integer, ended_by text not null default '', late_ms integer not null default 0, entries integer not null default 0, tickets integer not null default 0, shown_entries integer not null default 0, shown_at integer not null, seed text not null, round integer not null default 0, step text not null default '', tries integer not null default 0, redraws integer not null default 0, round_by text not null default '', busy_since integer not null default 0, primary key (guild_id, number))",
  "create index if not exists giveaways_running on giveaways_giveaways (guild_id, status, ends_at)",
  "create table if not exists giveaways_entries (guild_id text not null, number integer not null, user_id text not null, name text not null, tickets integer not null, entered_at integer not null, primary key (guild_id, number, user_id))",
  "create table if not exists giveaways_winners (guild_id text not null, number integer not null, user_id text not null, name text not null, round integer not null, status text not null, reason text not null, replaces text, out_round integer, joined_at integer, drawn_at integer not null, claim_by integer, claimed_at integer, primary key (guild_id, number, user_id))",
];

/**
 * A giveaway. `status`: running, ended or cancelled. `round`: the latest draw (1 is the end, then one more for each
 * redraw). `step`: what the unfinished round has left ('' when nothing): draw, post, commit, announce, log.
 * `busy_since`: when the unfinished round first had to wait for Discord (0: it isn't waiting).
 */
export interface Giveaway {
  guild_id: string; number: number; channel_id: string; message_id: string; host_id: string; host_name: string;
  prize: string; about: string; winners: number; role_id: string | null; level: number; ping_role: string | null;
  status: "running" | "ended" | "cancelled"; starts_at: number; ends_at: number; ended_at: number | null; ended_by: string;
  late_ms: number; entries: number; tickets: number; shown_entries: number; shown_at: number;
  seed: string; round: number; step: Step; tries: number; redraws: number; round_by: string; busy_since: number;
}
export type Step = "" | "draw" | "post" | "commit" | "announce" | "log";
/** Which giveaway: its server and number. */
export type Ref = Pick<Giveaway, "guild_id" | "number">;
/** The columns updateGiveaway changes. */
type Changes = Partial<Pick<Giveaway, "status" | "ends_at" | "ended_at" | "ended_by" | "late_ms" | "shown_entries" | "shown_at" | "round" | "step" | "tries" | "redraws" | "round_by" | "busy_since">>;

/**
 * Everyone drawn: `won`, `claimed`, `replaced` (by staff's reroll), `expired` (didn't claim in time) or `skipped`
 * (`reason` says why: left, role, blocked, level, new). `out_round`: the round that replaced them; `replaces`: whom
 * they replaced. A won winner's `reason` "unchecked" means their roles couldn't be read, so they were kept.
 */
export interface Winner {
  user_id: string; name: string; round: number; status: "won" | "claimed" | "replaced" | "expired" | "skipped";
  reason: string; replaces: string | null; out_round: number | null; joined_at: number | null; drawn_at: number;
  claim_by: number | null; claimed_at: number | null;
}

export async function getGiveaway(ctx: Ctx, guild: string, number: number): Promise<Giveaway | null> {
  const [row] = await ctx.sql.query<Giveaway>("select * from giveaways_giveaways where guild_id = ? and number = ?", guild, number);
  return row ?? null;
}

/** A giveaway and someone's entries in it (`mine`, 0 when they aren't in), in one query: a Join's whole read. */
export async function getWithEntry(ctx: Ctx, guild: string, number: number, user: string): Promise<(Giveaway & { mine: number }) | null> {
  const [row] = await ctx.sql.query<Giveaway & { mine: number }>("select g.*, coalesce(e.tickets, 0) as mine from giveaways_giveaways g left join giveaways_entries e on e.guild_id = g.guild_id and e.number = g.number and e.user_id = ? where g.guild_id = ? and g.number = ?", user, guild, number);
  return row ?? null;
}

/** The newest giveaway with that status, or null. */
export async function newest(ctx: Ctx, guild: string, status: Giveaway["status"]): Promise<number | null> {
  const [row] = await ctx.sql.query<{ number: number }>("select number from giveaways_giveaways where guild_id = ? and status = ? order by number desc limit 1", guild, status);
  return row?.number ?? null;
}

/** The number a new giveaway gets, and how many run now. */
export async function numbers(ctx: Ctx, guild: string): Promise<{ next: number; running: number }> {
  const [row] = await ctx.sql.query<{ next: number; running: number }>("select coalesce(max(number), 0) + 1 as next, count(case when status = 'running' then 1 end) as running from giveaways_giveaways where guild_id = ?", guild);
  return row!;
}

export async function insertGiveaway(ctx: Ctx, g: Giveaway): Promise<void> {
  await ctx.sql.exec("insert into giveaways_giveaways (guild_id, number, channel_id, message_id, host_id, host_name, prize, about, winners, role_id, level, ping_role, status, starts_at, ends_at, shown_at, seed) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)",
    g.guild_id, g.number, g.channel_id, g.message_id, g.host_id, g.host_name, g.prize, g.about, g.winners, g.role_id, g.level, g.ping_role, g.starts_at, g.ends_at, g.shown_at, g.seed);
}

/** Change some of a giveaway's columns (one statement: those left out keep their values). */
export async function updateGiveaway(ctx: Ctx, g: Ref, c: Changes): Promise<void> {
  await ctx.sql.exec("update giveaways_giveaways set status = coalesce(?, status), ends_at = coalesce(?, ends_at), ended_at = coalesce(?, ended_at), ended_by = coalesce(?, ended_by), late_ms = coalesce(?, late_ms), shown_entries = coalesce(?, shown_entries), shown_at = coalesce(?, shown_at), round = coalesce(?, round), step = coalesce(?, step), tries = coalesce(?, tries), redraws = coalesce(?, redraws), round_by = coalesce(?, round_by), busy_since = coalesce(?, busy_since) where guild_id = ? and number = ?",
    c.status ?? null, c.ends_at ?? null, c.ended_at ?? null, c.ended_by ?? null, c.late_ms ?? null, c.shown_entries ?? null, c.shown_at ?? null, c.round ?? null, c.step ?? null, c.tries ?? null, c.redraws ?? null, c.round_by ?? null, c.busy_since ?? null, g.guild_id, g.number);
}

/** Enter someone: false when they were in already (nothing written). */
export async function addEntry(ctx: Ctx, g: Ref, user: string, name: string, tickets: number, at: number): Promise<boolean> {
  return (await ctx.sql.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, ?, ?, ?, ?, ?) on conflict do nothing", g.guild_id, g.number, user, name, tickets, at)).changes > 0;
}

/** Take someone's entry out: the tickets it had, or 0 when they weren't in. */
export async function removeEntry(ctx: Ctx, g: Ref, user: string): Promise<number> {
  const [row] = await ctx.sql.query<{ tickets: number }>("delete from giveaways_entries where guild_id = ? and number = ? and user_id = ? returning tickets", g.guild_id, g.number, user);
  return row?.tickets ?? 0;
}

/** Move the counters by an entry added (+) or taken out (-): the counts after it, and what the post shows. */
export async function moveCounts(ctx: Ctx, g: Ref, people: number, tickets: number): Promise<Pick<Giveaway, "entries" | "tickets" | "shown_entries" | "shown_at">> {
  const [row] = await ctx.sql.query<Pick<Giveaway, "entries" | "tickets" | "shown_entries" | "shown_at">>("update giveaways_giveaways set entries = entries + ?, tickets = tickets + ? where guild_id = ? and number = ? returning entries, tickets, shown_entries, shown_at", people, tickets, g.guild_id, g.number);
  return row!;
}

/**
 * The draw's pool is the entries from before the end time of people never drawn in this giveaway (any round, any
 * outcome). With x from 0 to its tickets less 1: its tickets in all, and the entry whose running sum of tickets (in
 * user id order) passes x. Two short queries a pick, at any size.
 */
export async function poolTickets(ctx: Ctx, g: Giveaway): Promise<number> {
  const [row] = await ctx.sql.query<{ total: number | null }>("select sum(tickets) as total from giveaways_entries e where guild_id = ? and number = ? and entered_at <= ? and not exists (select 1 from giveaways_winners w where w.guild_id = e.guild_id and w.number = e.number and w.user_id = e.user_id)", g.guild_id, g.number, g.ends_at);
  return row?.total ?? 0;
}

export async function pickEntry(ctx: Ctx, g: Giveaway, x: number): Promise<{ user_id: string; name: string } | null> {
  const [row] = await ctx.sql.query<{ user_id: string; name: string }>("select user_id, name from (select user_id, name, sum(tickets) over (order by user_id) as upto from giveaways_entries e where guild_id = ? and number = ? and entered_at <= ? and not exists (select 1 from giveaways_winners w where w.guild_id = e.guild_id and w.number = e.number and w.user_id = e.user_id)) where upto > ? order by upto limit 1", g.guild_id, g.number, g.ends_at, x);
  return row ?? null;
}

/** Everyone drawn in a giveaway, in the order they were drawn. */
export async function winnersOf(ctx: Ctx, g: Ref): Promise<Winner[]> {
  return ctx.sql.query<Winner>("select * from giveaways_winners where guild_id = ? and number = ? order by round, drawn_at, user_id", g.guild_id, g.number);
}

/**
 * Save someone drawn. `drawn_at` is the time, but never earlier than the one drawn before (1 ms later at least), so
 * `winnersOf`'s order is the exact order of the draw: the skip cap counts skips in a row by it.
 */
export async function saveDrawn(ctx: Ctx, g: Giveaway, person: { user_id: string; name: string }, o: { status: string; reason: string; joined_at: number | null }, replaces: string | null): Promise<void> {
  await ctx.sql.exec("insert into giveaways_winners (guild_id, number, user_id, name, round, status, reason, replaces, joined_at, drawn_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, max(?, (select coalesce(max(drawn_at), 0) + 1 from giveaways_winners where guild_id = ? and number = ?)))",
    g.guild_id, g.number, person.user_id, person.name, g.round, o.status, o.reason, replaces, o.joined_at, Date.now(), g.guild_id, g.number);
}

/** Take winners out for round `round`: a reroll's `replaced`, an unclaimed prize's `expired`. */
export async function replaceWinner(ctx: Ctx, g: Ref, user: string, status: "replaced" | "expired", round: number): Promise<void> {
  await ctx.sql.exec("update giveaways_winners set status = ?, out_round = ? where guild_id = ? and number = ? and user_id = ?", status, round, g.guild_id, g.number, user);
}

/** Give the round's new winners their time to claim. */
export async function setClaimBy(ctx: Ctx, g: Ref, round: number, by: number): Promise<void> {
  await ctx.sql.exec("update giveaways_winners set claim_by = ? where guild_id = ? and number = ? and round = ? and status = 'won'", by, g.guild_id, g.number, round);
}

/** A claim: false when they weren't a winner who could claim any more (nothing written). */
export async function markClaimed(ctx: Ctx, g: Ref, user: string, at: number): Promise<boolean> {
  return (await ctx.sql.exec("update giveaways_winners set status = 'claimed', claimed_at = ? where guild_id = ? and number = ? and user_id = ? and status = 'won' and coalesce(claim_by, ?) >= ?", at, g.guild_id, g.number, user, at, at)).changes > 0;
}

/** The entries file's rows, the first `limit`, oldest first. */
export async function entryRows(ctx: Ctx, g: Ref, limit: number): Promise<Array<{ user_id: string; name: string; tickets: number; entered_at: number }>> {
  return ctx.sql.query("select user_id, name, tickets, entered_at from giveaways_entries where guild_id = ? and number = ? order by entered_at, user_id limit ?", g.guild_id, g.number, limit);
}

/** A cancelled giveaway's entries and draws go at once. */
export async function dropEntriesAndDraws(ctx: Ctx, g: Ref): Promise<void> {
  await ctx.sql.exec("delete from giveaways_entries where guild_id = ? and number = ?", g.guild_id, g.number);
  await ctx.sql.exec("delete from giveaways_winners where guild_id = ? and number = ?", g.guild_id, g.number);
}

/** The purge timer: this giveaway's entries, 30 days after its end. */
export async function purgeEntries(ctx: Ctx, g: Ref): Promise<void> {
  await ctx.sql.exec("delete from giveaways_entries where guild_id = ? and number = ?", g.guild_id, g.number);
}

/**
 * The daily sweep, across servers: entries of giveaways that ended before `entriesBefore` (a lost purge repaired), and
 * draws and giveaways that ended before `recordsBefore`, each server's newest giveaway kept (with its draws) so numbers
 * never start over.
 */
export async function sweepOld(ctx: Ctx, entriesBefore: number, recordsBefore: number): Promise<void> {
  await ctx.sql.exec("delete from giveaways_entries where exists (select 1 from giveaways_giveaways g where g.guild_id = giveaways_entries.guild_id and g.number = giveaways_entries.number and g.status <> 'running' and g.ends_at < ?)", entriesBefore);
  await ctx.sql.exec("delete from giveaways_winners where exists (select 1 from giveaways_giveaways g where g.guild_id = giveaways_winners.guild_id and g.number = giveaways_winners.number and g.status <> 'running' and g.ends_at < ? and g.number < (select max(number) from giveaways_giveaways m where m.guild_id = g.guild_id))", recordsBefore);
  await ctx.sql.exec("delete from giveaways_giveaways where status <> 'running' and ends_at < ? and number < (select max(number) from giveaways_giveaways m where m.guild_id = giveaways_giveaways.guild_id)", recordsBefore);
}

/**
 * A reroll that found nobody: the winners it was to replace get back what they had (won, or claimed). Their `out_round`
 * stays: it only says which round tried to replace them, and nothing reads it once that round is done.
 */
export async function restoreWinners(ctx: Ctx, g: Ref, round: number): Promise<void> {
  await ctx.sql.exec("update giveaways_winners set status = case when claimed_at is null then 'won' else 'claimed' end where guild_id = ? and number = ? and out_round = ? and status = 'replaced'", g.guild_id, g.number, round);
}

/** Running giveaways, soonest end first, and ones that ended since `since`, newest first, with their winners' names. */
export async function listGiveaways(ctx: Ctx, guild: string, since: number, running: number, ended: number): Promise<{ running: Giveaway[]; ended: Giveaway[]; names: Array<{ number: number; name: string }> }> {
  return {
    running: await ctx.sql.query<Giveaway>("select * from giveaways_giveaways where guild_id = ? and status = 'running' order by ends_at limit ?", guild, running),
    ended: await ctx.sql.query<Giveaway>("select * from giveaways_giveaways where guild_id = ? and status = 'ended' and ended_at >= ? order by ended_at desc limit ?", guild, since, ended),
    names: await ctx.sql.query("select w.number, w.name from giveaways_winners w join giveaways_giveaways g on g.guild_id = w.guild_id and g.number = w.number where w.guild_id = ? and g.ended_at >= ? and w.status in ('won', 'claimed') order by w.round, w.drawn_at", guild, since),
  };
}
