// The ops plane's clock where no process lives between requests (the Cloudflare Workers deploy, cloudflare-worker/):
// the watcher's round, self-healing, the servers' refresh and the triage agent's daily spend reset, each run once per
// tick from a queue job the 1-minute cron enqueues (`ops_tick` every OPS_TICK_EVERY_MIN minutes, `ops_servers_refresh`
// once an hour), bounded in time, and under a lease so two ticks never run the same check at once. The Node process
// (src/app/node.ts) keeps its timers; it never calls this.
//
// The lease is the one the watcher always had: `bot_owners` rows under a `nodes` heartbeat (src/storage/ownership.ts,
// the `ops:watcher` actor). A tick registers an Ownership of its own, named after the invocation (one name per tick, so
// a second tick's registration never replaces the first's heartbeat), takes the actor through it, and leaves the
// cluster when it is done: a tick that dies holds the actor until its TTL (OPS_TICK_LEASE_MS) passes, and the ticks in
// between skip. The TTL covers the whole budget, so a tick still running when the next one starts is never doubled.
//
// Besides, the tick keeps one stable row for the deploy in `app_nodes` and `nodes` (`heartbeatNode`), with a
// `node_started` event each time the release changes: what the ops `health` tool shows as nodes and last_deploy, and
// what DiscordApps' made-with gate reads (MADE_WITH_GATE_SQL: a live node must say its line).
import type { Db } from "../db.ts";
import type { Ownership } from "../storage/ownership.ts";
import { MADE_WITH_LINE } from "../shared/made-with.ts";
import { opsEvent } from "./events.ts";
import type { ServersRefreshed } from "./servers.ts";
import { refreshServersDue } from "./watcher.ts";

/** The watcher's cadence (OpsWatcher's default interval): the cron enqueues a tick on these minutes. */
export const OPS_TICK_EVERY_MIN = 5;
/** The most one tick may take, checks and background work together; past it, the background work is told to stop. */
export const OPS_TICK_BUDGET_MS = 4 * 60_000;
/** How long a tick's lease outlives a tick that never finished: longer than the budget, shorter than two intervals. */
export const OPS_TICK_LEASE_MS = 6 * 60_000;
/** The deploy's heartbeat row (`nodes`): live while ticks keep coming, two intervals and some. */
export const OPS_NODE_TTL_MS = 12 * 60_000;
/** The servers' refresh job's minute of the hour (its 6-hour cadence is refreshServersDue's). */
export const OPS_SERVERS_REFRESH_MINUTE = 7;
/** How long a servers' refresh may read Discord before it is stopped (what it read so far is kept). */
export const OPS_SERVERS_BUDGET_MS = 12 * 60_000;
export const OPS_SERVERS_LEASE_MS = 14 * 60_000;
/** The servers' refresh's actor in `bot_owners`: its own, so a refresh of minutes never holds up the checks. */
export const SERVERS_ACTOR = "ops:servers";

export const opsTickDue = (now: Date): boolean => now.getUTCMinutes() % OPS_TICK_EVERY_MIN === 0;
export const opsServersRefreshDue = (now: Date): boolean => now.getUTCMinutes() === OPS_SERVERS_REFRESH_MINUTE;

/** What a tick needs of OpsWatcher (src/ops/watcher.ts). */
export interface OpsTickWatcher {
  /** One round, if the lease can be taken; undefined when another holds it. */
  run(): Promise<unknown>;
  /** Stop the background work at its next request. */
  stop(): void;
  /** Once the background work is done. */
  settled(): Promise<void>;
}

export interface NodeHeartbeat {
  /** The deploy's one node name in `app_nodes`/`nodes` and ops events (`cf-worker`). */
  node: string;
  url: string;
  /** This invocation's session, recorded with the heartbeat. */
  session: string;
  /** The release running: a `node_started` event is recorded once per change of it. */
  release: { sha: string | null; version?: string | null };
  /** What the node says of the shared gateway in node_started (`durable-objects` on Workers). */
  gateway: string;
  ttlMs?: number;
}

export interface OpsTickOptions {
  db: Db;
  /** This tick's own registration: the watcher takes its actor through it; closed when the tick is done. */
  ownership: Pick<Ownership, "close">;
  watcher: OpsTickWatcher;
  /** The triage agent's tools, whose spend limit is set again each UTC day (Triage.resetSpend). */
  triage?: { resetSpend(): Promise<boolean> };
  heartbeat?: NodeHeartbeat;
  /** `nodes` rows of ticks that died (named like this, expired a day ago) are removed. */
  pruneNodesLike?: string;
  budgetMs?: number;
  /** Grace period after `watcher.stop()` for background work to settle before timing out. */
  settleGraceMs?: number;
  now?: Date;
  /** Keep timed-out watcher work and its lease alive in the invocation's scope until they settle. */
  background?: (work: Promise<unknown>, label?: string) => void;
}

export interface OpsTickResult {
  /** `ran`: this tick's round; `skipped`: another holds the lease; `timed_out`: the budget passed before the round ended. */
  watcher: "ran" | "skipped" | "timed_out" | "failed";
  round?: unknown;
  /** Whether the background work (spend reads, rollups, healing) finished within the budget. */
  settled: boolean;
  heartbeat?: { started: boolean };
  triageSpendReset?: boolean;
  ms: number;
  errors: string[];
}

/** `value` within `ms`, or `{ done: false }` once it passed (the promise keeps going; callers stop what they can). */
export async function within<T>(promise: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  if (ms <= 0) return { done: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ done: false }>(resolve => { timer = setTimeout(() => resolve({ done: false }), ms); });
  try {
    return await Promise.race([promise.then(value => ({ done: true as const, value })), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The deploy's heartbeat: its `app_nodes` row (the health tool lists nodes seen in the last hour from it), its `nodes`
 * row live for `ttlMs` (OPS_NODE_TTL_MS), and a `node_started` event when the release differs from the last one this
 * node recorded (health's last_deploy groups these by sha). Whether one was recorded.
 */
export async function heartbeatNode(db: Db, heartbeat: NodeHeartbeat): Promise<{ started: boolean }> {
  const { node, url, session, release, gateway } = heartbeat;
  await db.query(
    "insert into app_nodes (node, url) values ($1, $2) on conflict (node) do update set url = excluded.url, updated_at = now()",
    [node, url]);
  await db.query(`
    insert into nodes (node, session, expires_at) values ($1, $2, now() + $3 * interval '1 millisecond')
    on conflict (node) do update set session = excluded.session, expires_at = excluded.expires_at`,
  [node, session, heartbeat.ttlMs ?? OPS_NODE_TTL_MS]);
  const { rows: [last] } = await db.query(
    "select detail->>'sha' as sha from ops_events where kind = 'node_started' and node = $1 order by id desc limit 1", [node]);
  if (last && (last.sha ?? null) === (release.sha ?? null)) return { started: false };
  await opsEvent(db, "node_started", null, { sha: release.sha, version: release.version ?? null, gateway, appGateways: true, madeWith: MADE_WITH_LINE }, node);
  return { started: true };
}

/**
 * One tick: the heartbeat, the watcher's round (the checks, their emails and the digest; spend reads, rollups and a
 * self-healing round in the background), then the background work until the budget is spent, then the triage agent's
 * spend reset. Never throws; what failed is in `errors`. The ownership is closed last, so the lease is free for the next
 * tick as soon as this one is done.
 */
export async function runOpsTick(options: OpsTickOptions): Promise<OpsTickResult> {
  const { db, ownership, watcher, triage, heartbeat } = options;
  const started = Date.now();
  const budget = options.budgetMs ?? OPS_TICK_BUDGET_MS;
  const settleGraceMs = options.settleGraceMs ?? 15_000;
  const left = () => budget - (Date.now() - started);
  const result: OpsTickResult = { watcher: "failed", settled: false, ms: 0, errors: [] };
  const pending: Promise<unknown>[] = [];
  const failed = (step: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    result.errors.push(`${step}: ${message}`);
    console.error(JSON.stringify({ type: "ops_tick_failed", step, error: message.slice(0, 200) }));
  };
  try {
    if (heartbeat) {
      try { result.heartbeat = await heartbeatNode(db, heartbeat); }
      catch (error) { failed("heartbeat", error); }
    }
    try {
      // OpsWatcher.run never throws: a failed round is logged there and answers undefined, as a skipped one does.
      const runPromise = watcher.run();
      const round = await within(runPromise, left());
      if (!round.done) {
        result.watcher = "timed_out";
        pending.push(runPromise.catch(error => failed("watcher:late", error)));
      }
      else if (round.value === undefined) result.watcher = "skipped";
      else { result.watcher = "ran"; result.round = round.value; }
    } catch (error) { failed("watcher", error); }
    // The background work gets what is left of the budget, then is told to stop (`settled` waits for it to notice).
    const settle = async () => {
      await within(watcher.settled(), Math.max(0, left()));
      watcher.stop();
      const settledPromise = watcher.settled();
      const done = (await within(settledPromise, settleGraceMs)).done;
      if (!done) pending.push(settledPromise.catch(error => failed("settle:late", error)));
      return done;
    };
    try { result.settled = result.watcher === "skipped" ? true : await settle(); }
    catch (error) { failed("settle", error); watcher.stop(); }
    if (triage) {
      try {
        const resetPromise = triage.resetSpend();
        const reset = await within(resetPromise, Math.max(5_000, Math.min(15_000, left())));
        if (reset.done) result.triageSpendReset = reset.value;
        else {
          result.errors.push("triage_spend_reset: timed out");
          pending.push(resetPromise.catch(error => failed("triage_spend_reset:late", error)));
        }
      } catch (error) { failed("triage_spend_reset", error); }
    }
    if (options.pruneNodesLike) {
      await db.query("delete from nodes where node like $1 and expires_at < now() - interval '1 day'", [options.pruneNodesLike])
        .catch(error => failed("prune_nodes", error));
    }
  } finally {
    const closeOwnership = () => ownership.close().catch(error => failed("lease_close", error));
    if (pending.length && options.background) {
      // A budget timeout does not cancel in-flight watcher SQL: keep the lease and pool alive in the caller's scope until settled.
      const cleanup = Promise.allSettled(pending)
        .then(() => watcher.settled().catch(error => failed("settle:late", error)))
        .finally(closeOwnership);
      options.background(cleanup, "ops_tick:late");
    } else {
      await closeOwnership();
    }
    result.ms = Date.now() - started;
    console.log(JSON.stringify({ type: "metric", name: "ops_tick", watcher: result.watcher, settled: result.settled, ms: result.ms, errors: result.errors.length, ...(result.heartbeat?.started ? { started: true } : {}) }));
  }
  return result;
}

export interface OpsServersRefreshOptions {
  db: Db;
  /** This job's own registration: the `ops:servers` actor is taken through it; closed when done. */
  ownership: Pick<Ownership, "acquire" | "close">;
  /** Every app's servers (src/ops/servers.ts `refreshServers`), stopped between requests when the signal fires. */
  servers: (signal: AbortSignal) => Promise<ServersRefreshed>;
  budgetMs?: number;
  now?: Date;
}

export interface OpsServersRefreshResult {
  /** `ran`: a refresh was due and ran (`stopped` says whether the budget cut it); `not_due`; `skipped`: another holds the lease. */
  refresh: "ran" | "not_due" | "skipped" | "failed";
  stopped?: boolean;
  ms: number;
  error?: string;
}

/**
 * The servers' refresh, when SERVERS_REFRESH_MS has passed since the last complete one (refreshServersDue keeps that in
 * ops_state), under the `ops:servers` actor, for at most `budgetMs`: past it the refresh stops between two requests,
 * keeps what it read, and the next due job starts over. Never throws.
 */
export async function runOpsServersRefresh(options: OpsServersRefreshOptions): Promise<OpsServersRefreshResult> {
  const { db, ownership, servers } = options;
  const started = Date.now();
  const result: OpsServersRefreshResult = { refresh: "failed", ms: 0 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.budgetMs ?? OPS_SERVERS_BUDGET_MS);
  try {
    const taken = await ownership.acquire(SERVERS_ACTOR);
    if (!("claim" in taken)) result.refresh = "skipped";
    else {
      const ran = await refreshServersDue(db, servers, controller.signal, options.now ?? new Date());
      result.refresh = ran ? "ran" : "not_due";
      if (ran) result.stopped = controller.signal.aborted;
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ type: "ops_servers_refresh_failed", step: "job", error: result.error.slice(0, 200) }));
  } finally {
    clearTimeout(timer);
    await ownership.close().catch(error => console.error(JSON.stringify({ type: "ops_servers_refresh_failed", step: "lease_close", error: (error as Error).message })));
    result.ms = Date.now() - started;
    console.log(JSON.stringify({ type: "metric", name: "ops_servers_refresh", ...result }));
  }
  return result;
}
