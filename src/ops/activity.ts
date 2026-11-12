import { deleteEventRollups, rollUpEventDays } from "./event-rollup.ts";
import { randomBytes } from "node:crypto";
import { agentNotice } from "@camelai/run";
import { transaction, type Db, type Sql } from "../db.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { clip, opsEvent } from "./events.ts";
import { BOT_DAYS_SQL, TEAM_SQL } from "./queries.ts";

/**
 * camel-builder's use and people's active days, kept for good for the team's dashboard (builder_daily and user_days,
 * migrations/060_builder_activity.sql): ops_events keeps a builder_send 14 days, builder_sends a day. Counts and UTC
 * days only, never what anyone wrote. Recording never throws and never holds up the request, as opsEvent: callers
 * don't wait for it.
 */

/** Where a message to camel-builder came from: the web chat, a Discord DM, or the ChatGPT app (/mcp). */
export type BuilderSource = "web" | "dm" | "mcp";

const TODAY = "(now() at time zone 'utc')::date";

/** A message camel-builder took (Builder.admit): one more for the owner's day and source, and the day an active one. */
export function recordBuilderMessage(db: Db, owner: string, source: BuilderSource): Promise<void> {
  return quietly("builder_daily", owner, () => db.query(`
    with counted as (
      insert into builder_daily (owner, day, source, messages) values ($1, ${TODAY}, $2, 1)
      on conflict (owner, day, source) do update set messages = builder_daily.messages + 1
    )
    insert into user_days (owner, day) values ($1, ${TODAY}) on conflict do nothing`, [owner, source]));
}

/**
 * A signed-in request (as users.last_seen_at is written): `day` (YYYY-MM-DD, the UTC day that write gave last_seen_at,
 * so a request just before midnight is never put on the next day) is one of the user's active days.
 */
export function recordActiveDay(db: Db, owner: string, day: string): Promise<void> {
  return quietly("user_days", owner, () => db.query("insert into user_days (owner, day) values ($1, $2::date) on conflict do nothing", [owner, day]));
}

function quietly(table: string, owner: string, write: () => Promise<unknown>): Promise<void> {
  const failed = (error: unknown) => console.error(JSON.stringify({ type: "activity_record_failed", table, owner, error: (error as Error).message }));
  try {
    return write().then(() => undefined, failed);
  } catch (error) {
    failed(error);
    return Promise.resolve();
  }
}

/** ops_state's key for the backfill: its progress and claim while it goes on, `done` (with its counts) once over. */
export const BACKFILL_KEY = "builder_history_backfill";
/** A claim not renewed for this long is a node that died mid-run: the next to try goes on from its progress. */
const BACKFILL_STALE_MS = 3600_000;
/** At most this many pages of one person's history (with 200 a page, 200,000 messages): past it, `truncated`. */
const MAX_PAGES = 1_000;
/** The claim is renewed every this many pages, as well as after each person. */
const RENEW_PAGES = 10;
/** Tries per person before they are given up on for good; the gap before the next try doubles from `retryMs`. */
const MAX_ATTEMPTS = 5;
/** The longest a Retry-After is honored before the next person. */
const MAX_BACKOFF_MS = 10 * 60_000;

export interface BackfillOptions {
  /** Between one person and the next (1 s): camelRun sees a trickle, not a burst. */
  delayMs?: number;
  /** Between one page of a history and the next (150 ms). */
  pageDelayMs?: number;
  /** Messages a history page asks for (200). */
  pageSize?: number;
  /** Before a failed person's second try (5 minutes), doubling with each try after. */
  retryMs?: number;
  /** Stops it (a draining node), mid-person too: its progress is kept and its claim let go, for the next lease holder. */
  signal?: AbortSignal;
  /** Who claims it, in the claim and the event. */
  node?: string | null;
}

/**
 * What it counted: people read, their days and messages kept (the spend pass's: model responses and reports priced, and
 * `usd`, what they cost), pages read, and histories cut at MAX_PAGES.
 */
export interface BackfillCounts { users: number; days: number; messages: number; usd?: number; pages: number; truncated: number }

/** A pass's value in ops_state (BACKFILL_KEY's, say): ids and counts only. */
interface BackfillState {
  /** The claim of the node running it now, and when that node started. */
  claim?: string;
  node?: string | null;
  started?: string;
  /** The first pass, over everyone in owner order: through whom it got, and whether it went through all. */
  cursor?: string;
  passed?: boolean;
  counts: BackfillCounts;
  /** People whose history failed to read, to try again: how often it failed, and not before when. */
  retry: Record<string, { attempts: number; at: string }>;
  /** People given up on after MAX_ATTEMPTS. */
  gaveUp: string[];
  done?: string;
}

/**
 * ran: over now, here; done: over before; pending: this pass is over (or nobody is due yet) and some are to try again
 * later; busy: another node runs it; stopped: by `signal`, its progress kept.
 */
export type BackfillResult =
  | { state: "ran"; counts: BackfillCounts; gaveUp: string[] }
  | { state: "pending"; retry: number }
  | { state: "done" | "busy" | "stopped" };

/** Another node took the claim over: this one stops. */
class ClaimLost extends Error {}

const parse = (value: string): BackfillState => {
  const parsed = JSON.parse(value) as Partial<BackfillState>;
  return { ...parsed, counts: { users: 0, days: 0, messages: 0, pages: 0, truncated: 0, ...parsed.counts }, retry: parsed.retry ?? {}, gaveUp: parsed.gaveUp ?? [] };
};

/** `ms`, or less when `signal` aborts first. */
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  if (ms <= 0 || signal?.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", done, { once: true });
});

/** Whether a history message is the person's own: a user message they sent, not a worker's notice nor another sender's. */
function ownMessage(message: any, owner: string): message is { timestamp: number } {
  return message?.role === "user" && typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
    && !agentNotice(message) && (typeof message.from?.id !== "string" || message.from.id === owner);
}

/**
 * Take a backfill's claim (its `key` in ops_state), in one transaction so two nodes never both do: unless it is over, another
 * node's claim is fresh, or its first pass is over and nobody is due to try again yet.
 */
async function claim(db: Db, key: string, node: string | null): Promise<{ token: string; state: BackfillState } | BackfillResult> {
  return transaction(db, async sql => {
    await sql.query("insert into ops_state (key, value) values ($1, $2) on conflict (key) do nothing", [key, JSON.stringify(parse("{}"))]);
    const { rows: [row] } = await sql.query(
      "select value, updated_at > now() - $2 * interval '1 millisecond' as fresh from ops_state where key = $1 for update", [key, BACKFILL_STALE_MS]);
    const state = parse(row.value);
    if (state.done) return { state: "done" };
    if (state.claim && row.fresh) return { state: "busy" };
    const now = Date.now();
    if (state.passed && !Object.values(state.retry).some(entry => Date.parse(entry.at) <= now)) return { state: "pending", retry: Object.keys(state.retry).length };
    const token = randomBytes(9).toString("hex");
    const claimed: BackfillState = { ...state, claim: token, node, started: new Date().toISOString() };
    await sql.query("update ops_state set value = $2, updated_at = now() where key = $1", [key, JSON.stringify(claimed)]);
    return { token, state: claimed };
  });
}

/**
 * A once-ever pass over every person's camel-builder history in camelRun (backfillBuilderHistory's way of going, below):
 * what it counts in each message, and how a person's days are written. Counts and amounts only: never what anyone wrote.
 */
export interface HistoryPass {
  /** ops_state's key: its progress and claim while it goes on, `done` (with its counts) once over. */
  key: string;
  /** Its ops event, and its log lines' type (`<name>_done`, `<name>_stopped`, `<name>_user_failed`). */
  name: "builder_backfill" | "builder_spend_backfill";
  /** What one history message adds to its UTC day (YYYY-MM-DD), or null for none. */
  count(message: any, owner: string): { day: string; amount: number } | null;
  /** One person's days from `agent`'s history (each day's items counted and their amounts summed), written: the days and items kept, and how much. */
  write(db: Db, owner: string, agent: string, perDay: Map<string, { n: number; amount: number }>): Promise<{ days: number; messages: number; usd?: number }>;
}

/** builder_daily's pass: the person's own messages, one each; days before their first counted one, as 'history'. */
const MESSAGES_PASS: HistoryPass = {
  key: BACKFILL_KEY,
  name: "builder_backfill",
  count: (message, owner) => (ownMessage(message, owner) ? { day: new Date(message.timestamp).toISOString().slice(0, 10), amount: 1 } : null),
  async write(db, owner, _agent, perDay) {
    const { rows: [first] } = await db.query("select to_char(min(day), 'YYYY-MM-DD') as day from builder_daily where owner = $1 and source <> 'history'", [owner]);
    const kept = [...perDay].filter(([day]) => !first.day || day < first.day).map(([day, { n }]) => [day, n] as const);
    if (kept.length) {
      await db.query(`
        with counted as (
          insert into builder_daily (owner, day, source, messages)
          select $1, day, 'history', n from unnest($2::date[], $3::int[]) as kept (day, n)
          on conflict (owner, day, source) do update set messages = excluded.messages
        )
        insert into user_days (owner, day) select $1, day from unnest($2::date[]) as kept (day) on conflict do nothing`,
        [owner, kept.map(([day]) => day), kept.map(([, n]) => n)]);
    }
    return { days: kept.length, messages: kept.reduce((sum, [, n]) => sum + n, 0) };
  },
};

/**
 * Once ever: builder_daily for the days before it was counted as messages came (source 'history'), rebuilt from each
 * person's camel-builder history in camelRun. The node holding the watcher's lease runs it (src/ops/watcher.ts), claimed
 * in ops_state (BACKFILL_KEY), renewed every RENEW_PAGES pages and after each person; a node whose renewal finds the
 * claim another's stops. One person at a time (builder_agents, in owner order), `delayMs` apart: their history paged
 * back to its start, `pageDelayMs` between pages, their own messages counted by the UTC day of their timestamp (only
 * what is older than the page before it: a page answered twice is never counted twice), and each day before their
 * first counted one kept (and in user_days). Read first, then that first day, so a message counted meanwhile makes its
 * day theirs. Each day's count is set, not added to: run again, it writes the same rows.
 *
 * A person whose read fails is tried again on later rounds (MAX_ATTEMPTS in all, the gap doubling from `retryMs`), then
 * given up on (their id kept); a 429 or 503 waits its Retry-After before the next person. It is `done` once nobody is
 * left to try. Stopped (a drain), it keeps where it got and lets its claim go. The text is never kept nor logged: only
 * counts and ids. Limits: an agent made again (forgetAgent) has only its own history; and on the day counting began, a
 * person who wrote after it has only those messages counted that day.
 */
export function backfillBuilderHistory(db: Db, camelRun: Pick<CamelRun, "history">, options: BackfillOptions = {}): Promise<BackfillResult> {
  return runHistoryPass(db, camelRun, MESSAGES_PASS, options);
}

/** A history pass (HistoryPass), run as backfillBuilderHistory says: claimed, a person at a time, resumable, once ever. */
export async function runHistoryPass(db: Db, camelRun: Pick<CamelRun, "history">, pass: HistoryPass, options: BackfillOptions = {}): Promise<BackfillResult> {
  const node = options.node ?? null;
  const { signal } = options;
  const claimed = await claim(db, pass.key, node);
  if (!("token" in claimed)) return claimed;
  const { token, state } = claimed;
  /** Keep the progress, while the claim is still ours (false: another node took it); `release` lets the claim go. */
  const save = async (release = false) => {
    const { rowCount } = await db.query("update ops_state set value = $3, updated_at = now() where key = $1 and value::jsonb->>'claim' = $2",
      [pass.key, token, JSON.stringify(release ? { ...state, claim: undefined } : state)]);
    return Boolean(rowCount);
  };
  const stopped = async (): Promise<BackfillResult> => {
    await save(true);
    console.log(JSON.stringify({ type: `${pass.name}_stopped`, ...state.counts, retry: Object.keys(state.retry).length }));
    return { state: "stopped" };
  };
  try {
    let people: Array<{ owner: string; agent: string }>;
    if (!state.passed) {
      people = (await db.query("select owner, agent from builder_agents where owner > $1 order by owner", [state.cursor ?? ""])).rows;
    } else {
      const due = Object.entries(state.retry).filter(([, entry]) => Date.parse(entry.at) <= Date.now()).map(([owner]) => owner);
      people = (await db.query("select owner, agent from builder_agents where owner = any($1) order by owner", [due])).rows;
      // Gone since (their account deleted): nothing to try again.
      for (const owner of due) if (!people.some(person => person.owner === owner)) delete state.retry[owner];
    }
    let backoff = 0;
    for (const [index, { owner, agent }] of people.entries()) {
      if (index) await pause(Math.max(backoff, options.delayMs ?? 1_000), signal);
      backoff = 0;
      if (signal?.aborted) return await stopped();
      try {
        const one = await backfillOne(db, camelRun, pass, owner, agent, { pageSize: options.pageSize ?? 200, pageDelayMs: options.pageDelayMs ?? 150, signal, renew: () => save() });
        state.counts.users++;
        state.counts.days += one.days;
        state.counts.messages += one.messages;
        if (one.usd !== undefined) state.counts.usd = Math.round(((state.counts.usd ?? 0) + one.usd) * 1e6) / 1e6;
        state.counts.pages += one.pages;
        if (one.truncated) state.counts.truncated++;
        delete state.retry[owner];
      } catch (error) {
        if (error instanceof ClaimLost) return { state: "busy" };
        // A drain, mid-person: not their failure.
        if (signal?.aborted) return await stopped();
        const status = (error as { status?: number }).status;
        if (status === 429 || status === 503) backoff = Math.min((error as { retryAfterMs?: number }).retryAfterMs ?? 30_000, MAX_BACKOFF_MS);
        const attempts = (state.retry[owner]?.attempts ?? 0) + 1;
        delete state.retry[owner];
        if (attempts >= MAX_ATTEMPTS) state.gaveUp.push(owner);
        else state.retry[owner] = { attempts, at: new Date(Date.now() + (options.retryMs ?? 5 * 60_000) * 2 ** (attempts - 1)).toISOString() };
        console.error(JSON.stringify({ type: `${pass.name}_user_failed`, owner, attempts, gaveUp: attempts >= MAX_ATTEMPTS, error: clip(error, 200) }));
      }
      if (!state.passed) state.cursor = owner;
      if (!(await save())) return { state: "busy" };
    }
    state.passed = true;
    delete state.cursor;
    if (Object.keys(state.retry).length) {
      if (!(await save(true))) return { state: "busy" };
      return { state: "pending", retry: Object.keys(state.retry).length };
    }
  } catch (error) {
    await save(true).catch(() => undefined);
    throw error;
  }
  const { rowCount } = await db.query("update ops_state set value = $3, updated_at = now() where key = $1 and value::jsonb->>'claim' = $2",
    [pass.key, token, JSON.stringify({ done: new Date().toISOString(), node, counts: state.counts, gaveUp: state.gaveUp })]);
  if (!rowCount) return { state: "busy" };
  await opsEvent(db, pass.name, null, { ...state.counts, gaveUp: state.gaveUp.length }, node);
  console.log(JSON.stringify({ type: `${pass.name}_done`, ...state.counts, gaveUp: state.gaveUp.length }));
  return { state: "ran", counts: state.counts, gaveUp: state.gaveUp };
}

/** One person's history, read and counted (`pass.count`), and their days written (`pass.write`): see backfillBuilderHistory. */
async function backfillOne(db: Db, camelRun: Pick<CamelRun, "history">, pass: HistoryPass, owner: string, agent: string,
  options: { pageSize: number; pageDelayMs: number; signal?: AbortSignal | undefined; renew: () => Promise<boolean> }) {
  const perDay = new Map<string, { n: number; amount: number }>();
  let before: number | undefined;
  let pages = 0;
  let truncated = false;
  for (;;) {
    if (pages >= MAX_PAGES) { truncated = true; break; }
    if (pages) await pause(options.pageDelayMs, options.signal);
    options.signal?.throwIfAborted();
    const page = await camelRun.history(agent, options.pageSize, AbortSignal.any([AbortSignal.timeout(30_000), ...(options.signal ? [options.signal] : [])]), before);
    pages++;
    const entries = page?.entries ?? [];
    for (const { index, message } of entries) {
      // Only what is older than the page before it: a page answered twice is never counted twice.
      if (before !== undefined && !(typeof index === "number" && index < before)) continue;
      const counted = pass.count(message, owner);
      if (!counted) continue;
      const day = perDay.get(counted.day) ?? { n: 0, amount: 0 };
      perDay.set(counted.day, { n: day.n + 1, amount: day.amount + counted.amount });
    }
    if (pages % RENEW_PAGES === 0 && !(await options.renew())) throw new ClaimLost();
    // `next` is the older page's `before`, null at the start; one that doesn't go back is the end too.
    const next = page?.next;
    if (typeof next !== "number" || !entries.length || (before !== undefined && next >= before)) break;
    before = next;
  }
  return { ...await pass.write(db, owner, agent, perDay), pages, truncated };
}

// --- Bots' days in use and lives, kept anonymized once a bot is deleted (bot_days, bot_lifetimes: migrations/105) ---

/** ops_state's key for rollUpBots: `at`, the time every bot event before which (less ROLLUP_MARGIN_MS) is in bot_days. */
export const BOT_ROLLUP_KEY = "bot_days_rollup";
/**
 * How far back each rollup reads again: an event's `at` is when its insert began (Dispatcher.record, one statement of
 * milliseconds), so one committed just after a rollup read past its time is read by the next.
 */
const ROLLUP_MARGIN_MS = 5 * 60_000;
/** UTC days of bot_events read at most in one rollup (the first ones after this release read back to the first event). */
const ROLLUP_MAX_DAYS = 31;

/**
 * The lock every write to bot_days and bot_lifetimes takes first, in its own transaction (the rollup's, keepDeletedBot's
 * and anonymizeDeletedBots'), so no two overlap: a statement that read a bot before it was deleted can't write its id
 * again after the bot's rows were anonymized, since its read begins after the lock is taken.
 */
const lockBotDays = (sql: Sql) => sql.query("select pg_advisory_xact_lock(hashtext('camel-bots-bot-days:' || coalesce(current_schema(), '')))");

/**
 * bot_lifetimes from app_bots: every bot not kept yet, and the first-live time (its first version) of each kept one
 * that wasn't live. bot_versions is read by its primary key, and only for bots not live yet.
 */
const KEEP_LIFETIMES = `
  insert into bot_lifetimes (bot, owner, created_at, first_live_at)
  select b.bot, b.owner, b.created_at, (select min(v.created_at) from bot_versions v where v.bot = b.bot)
  from app_bots b left join bot_lifetimes l using (bot)
  where l.bot is null or l.first_live_at is null
  on conflict (bot) do update set first_live_at = excluded.first_live_at
    where bot_lifetimes.first_live_at is null and excluded.first_live_at is not null`;

/**
 * What one rollUpBots did: bots kept or first live (`kept`), deleted bots anonymized, deleted bots whose rows were
 * removed (the team's, and any never kept in bot_lifetimes), bot_days rows added, UTC days of events read, and through
 * when.
 */
export interface BotRollup { kept: number; anonymized: number; removed: number; added: number; days: number; through: string | null; caughtUp: boolean; eventDays: number; eventMaxDayMs: number }

/**
 * Keep bot_lifetimes and bot_days up to date, from app_bots, bot_versions and bot_events: each watcher round, on the
 * node holding its lease (src/ops/watcher.ts), in the background. First new bots and first-live times (KEEP_LIFETIMES),
 * and a kept bot whose app_bots row is gone without Bots.remove (a bot whose making failed) marked deleted. Then every
 * deleted bot's rows anonymized, or removed for the team's (`team`, OPS_MCP_USERS, and pw_ accounts: TEAM_SQL):
 * anonymizeDeletedBots. Then bot_events from where the last rollup got (BOT_ROLLUP_KEY, less ROLLUP_MARGIN_MS) to now,
 * a UTC day at a time through bot_events_at (BOT_DAYS_SQL), each day's progress kept as it goes: the first rollup after
 * this release reads back to the first event (the backfill, `maxDays` days a call, resumed by the next), and each one
 * after it the last few minutes. Every write is insert-or-nothing, under lockBotDays, so a rollup run twice, or on two
 * nodes at once in a lease handover, writes the same rows. A bot deleted between rollups keeps its days: Bots.remove
 * keeps them first (keepDeletedBot), and the next rollup anonymizes them. `signal` stops it between days, its progress
 * kept. The same background round maintains the dashboard event aggregates (rollUpEventDays); its separate
 * coverage rows make that backfill resumable without resetting bot_days history. Every window in the round (the days
 * read, the deleted bots' last days, and rollUpEventDays's) is worked out from one moment, `now`: the database's clock
 * as the round starts, unless given (tests give a fixed one).
 */
export async function rollUpBots(db: Db, options: { team?: string[]; maxDays?: number; signal?: AbortSignal; now?: Date } = {}): Promise<BotRollup> {
  const { rows: [clock] } = await db.query<{ now: Date; state: string | null; first: Date | null }>(
    "select now() as now, (select value from ops_state where key = $1) as state, (select min(at) from bot_events) as first", [BOT_ROLLUP_KEY]);
  const now = options.now ?? clock.now;
  const kept = await transaction(db, async sql => {
    await lockBotDays(sql);
    const { rowCount } = await sql.query(KEEP_LIFETIMES);
    await sql.query("update bot_lifetimes l set deleted_at = now() where l.deleted_at is null and not exists (select 1 from app_bots b where b.bot = l.bot)");
    return rowCount ?? 0;
  });
  const { anonymized, removed } = await anonymizeDeletedBots(db, options.team ?? [], now);
  const saved = clock.state ? Date.parse((JSON.parse(clock.state) as { at?: string }).at ?? "") : NaN;
  let from = Number.isFinite(saved) ? new Date(saved - ROLLUP_MARGIN_MS) : clock.first ?? now;
  let added = 0, days = 0, through: string | null = Number.isFinite(saved) ? new Date(saved).toISOString() : null;
  while (from < now && days < (options.maxDays ?? ROLLUP_MAX_DAYS) && !options.signal?.aborted) {
    const midnight = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + 1);
    const to = new Date(Math.min(midnight, now.getTime()));
    added += await transaction(db, async sql => {
      await lockBotDays(sql);
      const { rowCount } = await sql.query(`insert into bot_days (bot, owner, day) ${BOT_DAYS_SQL("e.at >= $1 and e.at < $2")} on conflict do nothing`, [from, to]);
      return rowCount ?? 0;
    });
    days++;
    through = to.toISOString();
    await db.query("insert into ops_state (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value, updated_at = now()",
      [BOT_ROLLUP_KEY, JSON.stringify({ at: through })]);
    from = to;
  }
  const events = await rollUpEventDays(db, { maxDays: options.maxDays, signal: options.signal, now });
  return { kept, anonymized, removed, added, days, through, caughtUp: from >= now, eventDays: events.refreshed, eventMaxDayMs: events.maxDayMs };
}

/**
 * A deleted bot's kept rows anonymized, as the privacy policy has it (deleting a bot deletes its data): every
 * bot_lifetimes row marked deleted that still holds an owner, once its app_bots row is gone (Bots.remove is over: its
 * events went before it, so nothing can read the bot again), one bot a transaction. The team's (TEAM_SQL with `team`)
 * are deleted, bot_days and all. An outside bot's get a random id (`gone_` and 16 random hex, from crypto: nothing
 * made from the bot's), in bot_days too, no owner, and its times cut to their UTC day, so neither its id, its owner
 * nor a time leads back to it; the days it was used and the day it went live stay, for retention. A bot's id is random
 * too (`b` and 16 hex, Bots.create) and never made again, so no later bot takes the old one's place. First, the days of
 * a bot gone with no bot_lifetimes row at all go (one made after a round kept lives and deleted before the next by a
 * node from before this release, which has no keepDeletedBot): only its last days can be such, so two days are read.
 */
async function anonymizeDeletedBots(db: Db, team: string[], now: Date): Promise<{ anonymized: number; removed: number }> {
  const orphans = await transaction(db, async sql => {
    await lockBotDays(sql);
    const { rows } = await sql.query<{ bot: string }>(`
      delete from bot_days d where d.day >= ($1::timestamptz at time zone 'utc')::date - 2 and d.owner is not null
        and not exists (select 1 from app_bots b where b.bot = d.bot) and not exists (select 1 from bot_lifetimes l where l.bot = d.bot)
      returning d.bot`, [now]);
    return new Set(rows.map(row => row.bot)).size;
  });
  const deleted = "l.deleted_at is not null and l.owner is not null and not exists (select 1 from app_bots b where b.bot = l.bot)";
  const { rows } = await db.query<{ bot: string }>(`select l.bot from bot_lifetimes l where ${deleted}`);
  let anonymized = 0, removed = orphans;
  for (const { bot } of rows) {
    await transaction(db, async sql => {
      await lockBotDays(sql);
      const { rows: [kept] } = await sql.query<{ team: boolean }>(`select ${TEAM_SQL("l.owner")} as team from bot_lifetimes l where l.bot = $2 and ${deleted} for update`, [team, bot]);
      if (!kept) return;
      // A node from before the event-rollup release may have deleted the raw history without its aggregates.
      // Keep genuine orphan events (no app_bots row) in the event figures, as the raw queries do.
      if (!(await sql.query("select 1 from bot_events where bot = $1 limit 1", [bot])).rowCount) await deleteEventRollups(sql, bot);
      if (kept.team) {
        await sql.query("delete from bot_days where bot = $1", [bot]);
        await sql.query("delete from bot_lifetimes where bot = $1", [bot]);
        removed++;
        return;
      }
      const id = `gone_${randomBytes(8).toString("hex")}`;
      await sql.query("update bot_days set bot = $2, owner = null where bot = $1", [bot, id]);
      await sql.query(`
        update bot_lifetimes set bot = $2, owner = null, created_at = date_trunc('day', created_at, 'UTC'),
          first_live_at = date_trunc('day', first_live_at, 'UTC'), deleted_at = date_trunc('day', deleted_at, 'UTC')
        where bot = $1`, [bot, id]);
      anonymized++;
    });
  }
  return { anonymized, removed };
}

/**
 * Before a bot is deleted (Bots.remove, before its events and versions go): every day it was in use (from its own
 * events, by bot_events_bot: the days no rollup has read yet too), and its life marked deleted, with its owner, made and
 * first-live times when no rollup kept it yet. They keep its id and owner until the next rollup anonymizes them (one
 * watcher round, about 5 minutes; the team's are removed then). One transaction: should it fail, the delete fails, and
 * deleting it again keeps them again.
 */
export async function keepDeletedBot(db: Db, bot: string): Promise<void> {
  await transaction(db, async sql => {
    await lockBotDays(sql);
    await sql.query(`
      insert into bot_lifetimes (bot, owner, created_at, first_live_at, deleted_at)
      select b.bot, b.owner, b.created_at, (select min(v.created_at) from bot_versions v where v.bot = b.bot), now() from app_bots b where b.bot = $1
      on conflict (bot) do update set first_live_at = coalesce(bot_lifetimes.first_live_at, excluded.first_live_at), deleted_at = excluded.deleted_at`, [bot]);
    await sql.query(`insert into bot_days (bot, owner, day) ${BOT_DAYS_SQL("e.bot = $1")} on conflict do nothing`, [bot]);
  });
}
