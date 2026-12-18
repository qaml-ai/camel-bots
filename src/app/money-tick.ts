// The money jobs' clock where no process lives between requests (the Cloudflare Workers deploy, cloudflare-worker/).
// src/app/node.ts starts each of these on a timer: credit lots' expiry and the v2 runs' settlement (src/app/credits.ts),
// the free tier's allowances (free-tier.ts), earned credits (rewards.ts), referrals (referrals.ts), creators
// (creators.ts) and the made-with renewals (made-with-off.ts). A Worker keeps no timers, so since the cutover
// (2026-11-26) none of them ran. Here they run once per tick from the `money_tick` queue job the 1-minute cron enqueues
// every MONEY_TICK_EVERY_MIN minutes, each under a lease (the actor each round always took, through an Ownership named
// after the invocation, as src/ops/tick.ts does), bounded in time, never throwing.
//
// MONEY_JOBS says what a tick does: `off` (the cron enqueues nothing), `dry` (the default: each job computes what its
// round would do now and writes nothing) or `on` (the rounds run, bounded per tick by MONEY_CAPS so the backlog since
// the cutover is worked off over hours, not in one burst). Dry is safe by construction: the jobs' previews get a `Db`
// that refuses every statement but a plain read (`readOnlyDb`: no insert/update/delete, no CTE that writes, no locking
// read, no advisory lock, no transaction), and nothing else of theirs reaches Discord or camelRun with a write. The
// one write a dry tick makes is its own summary, kept in ops_state (`money_tick_dry`; `money_tick` once on) for the
// ops `money` tool, and the lease's bookkeeping (`nodes`, `bot_owners`).
import type { Db } from "../db.ts";
import type { Ownership } from "../storage/ownership.ts";
import { within } from "../ops/tick.ts";
import type { EndUserCredits } from "./credits.ts";
import { FreeTierAllowances } from "./free-tier.ts";
import type { Rewards } from "./rewards.ts";
import type { Referrals } from "./referrals.ts";
import type { Creators } from "./creators.ts";
import type { MadeWithOff } from "./made-with-off.ts";
import { MADE_WITH_ACTOR } from "./made-with-off.ts";

export type MoneyJobsMode = "off" | "dry" | "on";

/** The cron enqueues a tick on these minutes: every five, two past (ops_tick runs on the fives). */
export const MONEY_TICK_EVERY_MIN = 5;
export const MONEY_TICK_MINUTE = 2;
/** The budget for starting jobs and reporting results; a timed-out job still has to settle before its resources close. */
export const MONEY_TICK_BUDGET_MS = 4 * 60_000;
/** How long a tick's lease outlives a tick that never finished: longer than the budget, shorter than two ticks. */
export const MONEY_TICK_LEASE_MS = 6 * 60_000;
/** Where the latest tick's summary is kept (ops_state): the dry one apart, so it survives the switch to on. */
export const MONEY_STATE_KEY = "money_tick";
export const MONEY_STATE_KEY_DRY = "money_tick_dry";
/** A reward paid this long after it was earned gets no DM (the credits still land): the backlog's notices are skipped, not sent in a burst. */
export const MONEY_STALE_NOTICE_MS = 48 * 3600_000;

/**
 * What one `on` tick does at most, per job. The Node timers' own bounds where they had one (lots, free tier,
 * made-with); the rounds that drained everything (rewards' scan, rewards' and referrals' pays) get one here. Spread over
 * ticks the backlog goes in hours: rewards' scan 200 batches of 500 events a 15-minute tick (400k events an hour).
 */
export const MONEY_CAPS = {
  /** People whose due lots expire (credits.expireDue's `limit`; the Node timer's 100 every 5 minutes). */
  expirePeople: 100,
  /** Tracked v2 runs read from camelRun (credits.sweepV2Runs's `limit`; the Node timer read 30 every 30 seconds). */
  v2Runs: 60,
  /** Rewards: bot_events scanned, in batches of 500, rewards paid (reserved first), and notices sent per query. */
  rewardScans: 40,
  rewardPays: 200,
  rewardNotices: 40,
  /** Referral claims whose due sides are paid (reserved sides, promises already, are all paid). */
  referralClaims: 200,
  /** Owners whose allowances are set again (FREE_TIER_WRITES, as on Node). */
  freeTierWrites: 200,
  /** Made-with: owners' wallets read, renewals, own apps sent (MadeWithOff's `batch`, as on Node). */
  madeWithBatch: 20,
} as const;
export type MoneyCaps = { readonly [K in keyof typeof MONEY_CAPS]: number };

/** MONEY_JOBS as set: `off`, `dry` or `on`; unset is `dry`; anything else is `off`, and said. */
export function moneyJobsMode(value: string | undefined): MoneyJobsMode {
  const mode = value?.trim() ?? "";
  if (mode === "") return "dry";
  if (mode === "off" || mode === "dry" || mode === "on") return mode;
  console.error(JSON.stringify({ type: "money_jobs_mode_unknown", value: mode.slice(0, 20) }));
  return "off";
}

const minuteOf = (now: Date) => (((now.getUTCMinutes() - MONEY_TICK_MINUTE) % 60) + 60) % 60;
export const moneyTickDue = (now: Date): boolean => minuteOf(now) % MONEY_TICK_EVERY_MIN === 0;
/** Whether a job on an `everyMin` cadence runs on this tick (its first tick of the hour is the tick's own minute). */
export const moneyJobDue = (now: Date, everyMin: number): boolean => minuteOf(now) % everyMin === 0;

/** A write asked of the dry tick's read-only Db: the preview that asked is wrong, and it is stopped before anything is sent. */
export class MoneyDryWriteError extends Error {
  constructor(what: string) { super(`money jobs are dry: ${what}`); this.name = "MoneyDryWriteError"; }
}

const LEADING_COMMENTS = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;
const CTE_WRITE = /\b(insert|update|delete|merge|truncate|alter|create|drop|grant|revoke|copy|lock|refresh|vacuum|analyze|cluster|reindex|call|do)\b/i;
const LOCKING = /\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b|\bpg_advisory|\bnextval\s*\(|\bsetval\s*\(|\bpg_try_advisory|\binto\s+(temp|temporary|unlogged\s+)?(table\s+)?[a-z_"]/i;

/** Whether `sql` has one statement: only one optional trailing semicolon, with no code after it. */
function singleStatement(sql: string): boolean {
  let i = 0;
  let ended = false;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") { depth++; i += 2; }
        else if (sql[i] === "*" && sql[i + 1] === "/") { depth--; i += 2; }
        else i++;
      }
      if (depth > 0) return false;
      continue;
    }
    if (ended) return false;
    if (ch === ";") { ended = true; i++; continue; }
    if (ch === "'") {
      const escapes = i > 0 && (sql[i - 1] === "E" || sql[i - 1] === "e")
        && (i < 2 || !/[A-Za-z0-9_$]/.test(sql[i - 2]!));
      i++;
      let closed = false;
      while (i < sql.length) {
        if (escapes && sql[i] === "\\") { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++; closed = true; break;
        }
        i++;
      }
      if (!closed) return false;
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          i++; closed = true; break;
        }
        i++;
      }
      if (!closed) return false;
      continue;
    }
    if (ch === "$") {
      const tag = /^(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/.exec(sql.slice(i))?.[1];
      if (tag) {
        i += tag.length;
        const close = sql.indexOf(tag, i);
        if (close < 0) return false;
        i = close + tag.length;
        continue;
      }
    }
    i++;
  }
  return true;
}

/** Whether `sql` is a plain read: one select (or a CTE of selects), with no locking clause, sequence or advisory lock. */
export function isReadOnlySql(sql: string): boolean {
  const body = sql.replace(LEADING_COMMENTS, "");
  const verb = /^(select|with)\b/i.exec(body)?.[1]?.toLowerCase();
  if (!verb) return false;
  if (!singleStatement(body)) return false;
  if (LOCKING.test(body)) return false;
  if (verb === "with" && CTE_WRITE.test(body)) return false;
  return true;
}

/**
 * `db` for a dry tick: `query` runs plain reads and throws MoneyDryWriteError at anything else, before it is sent;
 * `connect` (what `transaction` takes) throws, so no transaction, lock or write can start. A preview gets this and
 * nothing else of the database.
 */
export function readOnlyDb(db: Db): Db {
  const guarded = {
    query(sql: unknown, ...rest: unknown[]) {
      const text = typeof sql === "string" ? sql : (sql as { text?: string })?.text ?? "";
      if (!isReadOnlySql(text)) throw new MoneyDryWriteError(`refused ${text.replace(/\s+/g, " ").trim().slice(0, 80)}`);
      return (db.query as (...args: unknown[]) => unknown)(sql, ...rest);
    },
    connect() { throw new MoneyDryWriteError("refused a connection (a transaction or a lock)"); },
    end() { return Promise.resolve(); },
  };
  return guarded as unknown as Db;
}

/** One money job as the tick runs it: its lease's actor, its cadence, what its round would do (dry) and the round (on). */
export interface MoneyJob {
  name: string;
  /** The `bot_owners` actor the round always ran under (one node at a time). */
  actor: string;
  /** Every 5 or 15 minutes, as its Node timer. */
  everyMin: number;
  /** What the round would do now: plain reads only, through `db` (readOnlyDb) and reads elsewhere; writes nothing. */
  dry(db: Db, now: Date): Promise<object>;
  /** The round, bounded per tick (MONEY_CAPS). */
  on(now: Date): Promise<object>;
}

export interface MoneyJobResult {
  /** `ran`; `skipped`: another registration holds its actor; `not_due`: not its minute; `timed_out`: the budget passed; `failed`: it threw. */
  status: "ran" | "skipped" | "not_due" | "timed_out" | "failed";
  ms: number;
  summary?: object;
  error?: string;
}

export interface MoneyTickResult {
  mode: MoneyJobsMode;
  at: string;
  jobs: Record<string, MoneyJobResult>;
  ms: number;
  errors: string[];
}

export interface MoneyTickOptions {
  db: Db;
  /** This tick's own registration (named after the invocation): each job's actor is taken through it; closed when done. */
  ownership: Pick<Ownership, "acquire" | "close">;
  mode: MoneyJobsMode;
  jobs: MoneyJob[];
  budgetMs?: number;
  now?: Date;
  /** Keep timed-out work and its lease alive in the invocation's scope until they settle. Without a scope, await them. */
  background?: (work: Promise<unknown>, label?: string) => void;
}

/**
 * One tick: each job due on this minute, under its actor, in dry (its preview, through the read-only Db) or on (its
 * bounded round), while the budget lasts; then the summary into ops_state and one `metric` line. Never throws; what
 * failed is in `errors` and the job's `error`. A timeout cannot cancel a round that is writing credits: the caller's
 * scope drains it before closing the database, and ownership stays held until it settles. Without a scope, this
 * function waits for that cleanup itself.
 */
export async function runMoneyTick(options: MoneyTickOptions): Promise<MoneyTickResult> {
  const { db, ownership, mode, jobs } = options;
  const now = options.now ?? new Date();
  const started = Date.now();
  const budget = options.budgetMs ?? MONEY_TICK_BUDGET_MS;
  const left = () => budget - (Date.now() - started);
  const result: MoneyTickResult = { mode, at: now.toISOString(), jobs: {}, ms: 0, errors: [] };
  const pending: Promise<unknown>[] = [];
  const failed = (step: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    result.errors.push(`${step}: ${message}`);
    console.error(JSON.stringify({ type: "money_tick_failed", mode, step, error: message.slice(0, 200) }));
  };
  if (mode === "off") return result;
  const guarded = readOnlyDb(db);
  try {
    for (const job of jobs) {
      const jobStarted = Date.now();
      const entry: MoneyJobResult = { status: "failed", ms: 0 };
      result.jobs[job.name] = entry;
      try {
        if (!moneyJobDue(now, job.everyMin)) { entry.status = "not_due"; continue; }
        if (left() <= 0) { entry.status = "timed_out"; continue; }
        const taken = await ownership.acquire(job.actor);
        if (!("claim" in taken)) { entry.status = "skipped"; continue; }
        const run = mode === "dry" ? job.dry(guarded, now) : job.on(now);
        const done = await within(run, left());
        if (!done.done) {
          entry.status = "timed_out";
          // A budget is not cancellation. Keep the remaining DB work and its lease inside the request's lifetime.
          pending.push(run.catch(error => failed(`${job.name}:late`, error)));
        } else { entry.status = "ran"; entry.summary = done.value; }
      } catch (error) {
        entry.status = "failed";
        entry.error = error instanceof Error ? error.message : String(error);
        failed(job.name, error);
      } finally {
        entry.ms = Date.now() - jobStarted;
      }
    }
  } finally {
    const closeOwnership = () => ownership.close().catch(error => failed("lease_close", error));
    if (pending.length) {
      const cleanup = Promise.allSettled(pending).then(closeOwnership);
      if (options.background) options.background(cleanup, "money_tick:late");
      else await cleanup;
    } else {
      await closeOwnership();
    }
    result.ms = Date.now() - started;
    // The summary, for the ops `money` tool (moneyReport's `jobs`): the dry tick's apart from the live one.
    await db.query(
      "insert into ops_state (key, value, updated_at) values ($1, $2, now()) on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at",
      [mode === "dry" ? MONEY_STATE_KEY_DRY : MONEY_STATE_KEY, JSON.stringify(result)],
    ).catch(error => failed("summary", error));
    console.log(JSON.stringify({
      type: "metric", name: mode === "dry" ? "money_tick_dry" : "money_tick", ms: result.ms, errors: result.errors.length,
      jobs: Object.fromEntries(Object.entries(result.jobs).map(([name, job]) => [name, { status: job.status, ms: job.ms, ...(job.summary ?? {}) }])),
    }));
  }
  return result;
}

export interface MoneyJobsSources {
  credits: EndUserCredits;
  /** camelRun v2 for the tracked runs' reads (credits.sweepV2Runs's arguments). */
  v2?: { baseUrl: string; apiKey: string; fetch: typeof fetch };
  rewards: Rewards;
  referrals: Referrals;
  creators: Creators;
  /** Only while paid credits are on (CREDIT_SKUS), as node.ts makes it. */
  madeWithOff?: MadeWithOff;
  now?: () => Date;
}

/**
 * The jobs as src/app/node.ts runs them, in the order of its timers' urgency: the lots' expiry and the v2 runs'
 * settlement (5 minutes), the free tier's allowances (5), made-with renewals (5), creators (15; the Node process also
 * ended limits every minute: here every 5, in the creators job), earned credits (15) and referrals (15).
 */
export function buildMoneyJobs(sources: MoneyJobsSources, caps: MoneyCaps = MONEY_CAPS): MoneyJob[] {
  const { credits, rewards, referrals, creators, madeWithOff, v2 } = sources;
  const now = sources.now ?? (() => new Date());
  // No ownership: the tick holds `credits:free-tier` for it, so its round never checks a lease of its own.
  const freeTier = new FreeTierAllowances(credits, undefined, now);
  const jobs: MoneyJob[] = [
    {
      name: "credits_expire", actor: "credits:lots", everyMin: 5,
      dry: (db, at) => credits.previewExpireDue(db, caps.expirePeople, at.getTime()),
      on: async at => ({ people: await credits.expireDue(caps.expirePeople, at.getTime()) }),
    },
  ];
  if (v2) {
    jobs.push({
      name: "v2_runs", actor: "credits:v2-runs", everyMin: 5,
      dry: (db, at) => credits.previewV2Runs(db, v2.baseUrl, v2.apiKey, v2.fetch, caps.v2Runs, at.getTime()),
      on: async at => ({ settled: await credits.sweepV2Runs(v2.baseUrl, v2.apiKey, v2.fetch, caps.v2Runs, at.getTime()) }),
    });
  }
  jobs.push(
    {
      name: "free_tier", actor: "credits:free-tier", everyMin: 5,
      dry: (db, at) => freeTier.preview(db, at),
      on: async () => { await freeTier.round(); return freeTier.lastRound ?? {}; },
    },
  );
  if (madeWithOff) {
    jobs.push({
      name: "made_with", actor: MADE_WITH_ACTOR, everyMin: 5,
      dry: db => madeWithOff.preview(db),
      on: async () => ({ ...await madeWithOff.round() }),
    });
  }
  jobs.push(
    {
      name: "creators", actor: "credits:creators", everyMin: 5,
      dry: db => creators.preview(db),
      // The full round on the quarter hours (as the Node timer), the minute check in between.
      on: async at => { if (moneyJobDue(at, 15)) await creators.round(); else await creators.expire(); return creators.lastRound ?? {}; },
    },
    {
      name: "referrals", actor: "credits:referrals", everyMin: 15,
      dry: db => referrals.preview(db, { limit: caps.referralClaims }),
      on: async () => referrals.round({ limit: caps.referralClaims }),
    },
    {
      name: "rewards", actor: "credits:rewards", everyMin: 15,
      dry: (db, at) => rewards.preview(db, { scans: caps.rewardScans, pay: caps.rewardPays, notices: caps.rewardNotices, staleNoticesBefore: new Date(at.getTime() - MONEY_STALE_NOTICE_MS) }),
      on: async at => rewards.round({ scans: caps.rewardScans, pay: caps.rewardPays, notices: caps.rewardNotices, staleNoticesBefore: new Date(at.getTime() - MONEY_STALE_NOTICE_MS) }),
    },
  );
  return jobs;
}
