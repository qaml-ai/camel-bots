import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type pg from "pg";

/** This node's ownership of one bot. Writes only the owner may make are conditional on it (the epoch fences them). */
export interface Claim { bot: string; session: string; epoch: number }

/** A write under a claim that is no longer current: another node may own the bot now. */
export class LostClaim extends Error {
  constructor(bot: string) { super(`This node lost ownership of bot ${bot}`); this.name = "LostClaim"; }
}

/** The bot is served by another live node. */
export class NotOwner extends Error {
  readonly owner: string;
  constructor(bot: string, owner: string) { super(`Bot ${bot} is served by ${owner}`); this.name = "NotOwner"; this.owner = owner; }
}

export type Route = "self" | { node: string };

/**
 * Which node serves each bot (camelRun's actor ownership, small). Every node keeps one heartbeat row in `nodes`, renewed
 * every sixth of the TTL (at most every 3 s) on the database's clock; each bot it serves has a `bot_owners` row naming
 * the node's session and an epoch.
 *
 * A node takes a bot only when its row is released, already names this session, or names a session whose heartbeat
 * expired; every acquire advances the epoch, and every write an owner makes (a log append, a compaction) is conditional
 * on its session and epoch still being the row's. A node that cannot renew before a tenth of the TTL ahead of its
 * published expiry fences itself: it drops every claim (`onFence`) and rejoins under a new session. An expired heartbeat
 * is never renewed (its node may have lost bots meanwhile): that node fences instead.
 *
 * Not here (camelRun has them): probing late peers to free their bots before the TTL, draining, and pausing side effects
 * while a lease is stale. A dead node's bots are free once its heartbeat expires.
 */
export class Ownership {
  readonly node: string;
  readonly ttlMs: number;
  readonly heartbeatMs: number;
  private readonly db: pg.Pool;
  private session = randomUUID();
  private registered = false;
  private registering?: Promise<void>;
  private renewing = false;
  private deadline = 0;
  private timer?: ReturnType<typeof setInterval>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private readonly claims = new Map<string, Claim>();
  private readonly fenced = new Set<(reason: string) => void>();
  private closed = false;

  constructor(db: pg.Pool, options: { node: string; ttlMs?: number }) {
    this.db = db;
    this.node = options.node;
    this.ttlMs = options.ttlMs ?? 30_000;
    this.heartbeatMs = Math.max(10, Math.min(Math.floor(this.ttlMs / 6), 3_000));
  }

  async start() {
    await this.register();
    this.timer ??= setInterval(() => void this.renew(), this.heartbeatMs);
    this.timer.unref();
  }

  /** Called when this node fences itself: everything it served must stop. */
  onFence(listener: (reason: string) => void) { this.fenced.add(listener); }

  get sessionId() { return this.session; }

  private register() {
    if (this.registered) return Promise.resolve();
    if (this.closed) return Promise.reject(new Error("This node has left the cluster"));
    return this.registering ??= (async () => {
      const session = this.session;
      const started = performance.now();
      await this.db.query(`
        insert into nodes (node, session, expires_at) values ($1, $2, now() + $3 * interval '1 millisecond')
        on conflict (node) do update set session = excluded.session, expires_at = excluded.expires_at`, [this.node, session, this.ttlMs]);
      if (session !== this.session) return;
      this.registered = true;
      this.arm(started);
    })().finally(() => { this.registering = undefined; });
  }

  /** Extend this node's heartbeat; a failure is retried next tick, and the watchdog fences at the deadline. */
  async renew() {
    if (!this.registered || this.renewing) return;
    this.renewing = true;
    const session = this.session;
    // Measured before the write, so the local deadline never passes the published expiry.
    const started = performance.now();
    try {
      const { rowCount } = await this.db.query(
        "update nodes set expires_at = now() + $3 * interval '1 millisecond' where node = $1 and session = $2 and expires_at > now()",
        [this.node, session, this.ttlMs]);
      if (session !== this.session) return;
      if (rowCount) this.arm(started);
      else this.fence("heartbeat_replaced");
    } catch (error) {
      console.error(JSON.stringify({ type: "heartbeat_renew_failed", node: this.node, error: (error as Error).message }));
    } finally { this.renewing = false; }
  }

  private arm(started: number) {
    clearTimeout(this.watchdog);
    this.deadline = started + this.ttlMs - this.ttlMs / 10;
    this.watchdog = setTimeout(() => this.fence("heartbeat_expired"), Math.max(0, this.deadline - performance.now()));
    this.watchdog.unref();
  }

  /** Stop serving every bot, then rejoin under a new session on the next acquire. */
  fence(reason: string) {
    if (!this.registered) return;
    console.error(JSON.stringify({ type: "self_fence", node: this.node, reason }));
    clearTimeout(this.watchdog);
    this.registered = false;
    this.session = randomUUID();
    this.claims.clear();
    for (const listener of this.fenced) {
      try { listener(reason); } catch (error) { console.error(JSON.stringify({ type: "fence_listener_failed", error: (error as Error).message })); }
    }
  }

  /** Take a bot: this node's claim on it, or the live node that serves it now. */
  async acquire(bot: string): Promise<{ claim: Claim } | { owner: string }> {
    await this.register();
    const session = this.session;
    // Two statements see two clocks: a heartbeat can expire between them, leaving neither a claim nor an owner. Then retry.
    for (let attempt = 0; attempt < 3; attempt++) {
      // Only while this node's own heartbeat is live. Only the row this statement's snapshot saw is taken (the epoch
      // check): one another node took while this waited is judged by heartbeats that may predate the new owner's.
      const { rows } = await this.db.query(`
        insert into bot_owners as o (bot, node, session, epoch)
        select $1, $2, $3, 1 where exists (select 1 from nodes where node = $2 and session = $3 and expires_at > now())
        on conflict (bot) do update set node = excluded.node, session = excluded.session, epoch = o.epoch + 1
        where o.epoch = (select epoch from bot_owners where bot = $1)
          and (o.session is null or o.session = excluded.session
            or not exists (select 1 from nodes n where n.node = o.node and n.session = o.session and n.expires_at > now()))
        returning epoch`, [bot, this.node, session]);
      if (rows[0] && session === this.session) {
        const claim = { bot, session, epoch: Number(rows[0].epoch) };
        this.claims.set(bot, claim);
        return { claim };
      }
      const owner = await this.owner(bot);
      if (owner && owner !== this.node) return { owner };
    }
    throw new Error(`This node could not take ownership of bot ${bot}; retry`);
  }

  /** Whether a claim is still this node's: it has not fenced since taking it, and its fence is not overdue. */
  holds(claim: Claim) {
    return this.registered && claim.session === this.session && this.claims.get(claim.bot) === claim && performance.now() < this.deadline;
  }

  /** Give a bot up so any node can take it at once. */
  async release(claim: Claim) {
    if (this.claims.get(claim.bot) === claim) this.claims.delete(claim.bot);
    await this.db.query("update bot_owners set node = null, session = null where bot = $1 and session = $2 and epoch = $3", [claim.bot, claim.session, claim.epoch]);
  }

  /** The node serving `bot` under a live heartbeat, if any. */
  async owner(bot: string): Promise<string | undefined> {
    const { rows } = await this.db.query(`
      select o.node from bot_owners o join nodes n on n.node = o.node and n.session = o.session
      where o.bot = $1 and n.expires_at > now()`, [bot]);
    return rows[0]?.node;
  }

  /**
   * Where a bot's events go: "self" when this node holds it or nobody live does (the caller then opens it here, which
   * acquires it), else the node that serves it.
   */
  async route(bot: string): Promise<Route> {
    const claim = this.claims.get(bot);
    if (claim && this.holds(claim)) return "self";
    const owner = await this.owner(bot);
    return owner && owner !== this.node ? { node: owner } : "self";
  }

  /** Stop renewing without leaving, as a process that died would: peers take its bots once its heartbeat expires. */
  stop() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.watchdog);
  }

  /** Leave the cluster: dropping the heartbeat frees every bot this node still names. */
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.watchdog);
    const session = this.session;
    this.registered = false;
    this.session = randomUUID();
    this.claims.clear();
    await this.db.query("delete from nodes where node = $1 and session = $2", [this.node, session]);
  }
}
