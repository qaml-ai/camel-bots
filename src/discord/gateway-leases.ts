/**
 * Gateway connections spread over gateway nodes (DISCORD_SHARDS=leased; migrations/092_gateway_leases.sql). A unit is
 * one connection: `shared:<shard>/<total>` for a shard of the camel app, `app:<application id>` for an own app's. Each
 * runs on the node whose session holds its row in `gateway_leases`, live while that session's heartbeat (`nodes`,
 * src/storage/ownership.ts) is.
 *
 * Every node taking leases is a member (`gateway_members`), and each unit has one preferred member: the highest
 * rendezvous hash of the unit and the member's name. So a node joining takes only its share (about 1/n of the units)
 * from the others, and one leaving gives only its own away. Each `plan`, a node:
 *
 * - takes a free unit (no lease, or a dead session's) that prefers it, or any free unit no one has taken for
 *   `orphanMs` (its preferred member isn't taking it);
 * - keeps a unit it holds, unless a live member is preferred: then it gives it (`give`: at most `maxMoves` a plan, so a
 *   join moves units a few at a time), which its caller hands off resumably and `release`s, in that order, so the
 *   preferred member's next plan takes it and RESUMEs the saved session: Discord replays what was sent in between;
 * - lets go of a unit it holds that its caller no longer has (an app gone, a shard count changed).
 *
 * A unit this node runs that isn't in `hold` or `give` is lost (another session took it: this node's heartbeat lapsed),
 * and its caller closes it without saving a session. A drain `leave`s first, so the others stop preferring it, hands
 * every connection off, then `releaseAll`; a plan after the leave holds what the node still holds and takes nothing. A
 * crashed node's units are taken once its heartbeat expires (30 s), and those identify afresh: what was sent meanwhile
 * on them is lost, as it was with one gateway node.
 */

import { createHash } from "node:crypto";
import type { Db } from "../db.ts";

export interface LeasePlan {
  /** The units to run here now: held, and newly taken. */
  hold: Set<string>;
  /** Units held here that a live member is preferred for: hand off, then `release`. */
  give: Set<string>;
}

export interface GatewayLeaseOptions {
  db: Db;
  node: string;
  /** This node's heartbeat session (Ownership.sessionId): leases are live while it is. */
  session: () => string;
  /** How long a free unit waits for its preferred member before any member takes it (15 s). */
  orphanMs?: number;
  /** The most units one plan gives away (25). */
  maxMoves?: number;
}

/** The member a unit prefers: the highest hash of the unit and the member's name. */
export function preferred(unit: string, members: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestScore = -1n;
  for (const member of members) {
    const score = createHash("sha256").update(unit).update("\0").update(member).digest().readBigUInt64BE(0);
    if (score > bestScore || (score === bestScore && member < best!)) {
      best = member;
      bestScore = score;
    }
  }
  return best;
}

/** The camel app's shards' units: `shared:<shard>/<total>`. */
export const SHARED_UNIT = "shared:";

const LIVE = "exists (select 1 from nodes n where n.node = l.node and n.session = l.session and n.expires_at > now())";

export class GatewayLeases {
  readonly #options: GatewayLeaseOptions;
  /** When this node first saw each unit free, for `orphanMs`. */
  readonly #freeSince = new Map<string, number>();
  #left = false;

  constructor(options: GatewayLeaseOptions) {
    this.#options = options;
  }

  get left(): boolean {
    return this.#left;
  }

  /** The live members by name (this node among them, unless it left). */
  async members(): Promise<Set<string>> {
    const { rows } = await this.#options.db.query<{ node: string }>(
      "select m.node from gateway_members m join nodes n on n.node = m.node and n.session = m.session where n.expires_at > now()");
    const members = new Set(rows.map((row) => row.node));
    if (!this.#left) members.add(this.#options.node);
    else members.delete(this.#options.node);
    return members;
  }

  /** Which of `units` (all under `prefix`) to run here; see the top of this file. */
  async plan(prefix: string, units: string[]): Promise<LeasePlan> {
    const { db, node } = this.#options;
    const hold = new Set<string>();
    const give = new Set<string>();
    const session = this.#options.session();
    if (this.#left) {
      // Left (a drain): it runs what it holds until the drain hands each unit off, and takes and gives nothing. Leaving
      // them out of `hold` would say they were lost, which its caller closes for good with nothing saved: until
      // 2026-11-11 a reconcile that planned just after the leave did that to every own app of the draining node.
      const { rows } = await db.query<{ unit: string }>(
        `select l.unit from gateway_leases l where starts_with(l.unit, $1) and l.session = $2 and ${LIVE}`, [prefix, session]);
      const wanted = new Set(units);
      for (const { unit } of rows) if (wanted.has(unit)) hold.add(unit);
      return { hold, give };
    }
    // Under the session it has now: a node that fenced rejoins under its new one.
    await db.query(`insert into gateway_members (node, session) values ($1, $2)
      on conflict (node) do update set session = excluded.session`, [node, session]);
    const members = await this.members();
    const { rows } = await db.query<{ unit: string; session: string; live: boolean }>(
      `select l.unit, l.session, ${LIVE} as live from gateway_leases l where starts_with(l.unit, $1)`, [prefix]);
    const leases = new Map(rows.map((row) => [row.unit, row]));
    const wanted = new Set(units);
    const take: string[] = [];
    const now = Date.now();
    let moves = 0;
    for (const unit of wanted) {
      const lease = leases.get(unit);
      const mine = lease?.live && lease.session === session;
      if (lease?.live && !mine) {
        this.#freeSince.delete(unit);
        continue;
      }
      const wants = preferred(unit, members);
      if (mine) {
        if (wants !== node && wants !== undefined && moves < (this.#options.maxMoves ?? 25)) {
          moves++;
          give.add(unit);
        } else hold.add(unit);
        continue;
      }
      const since = this.#freeSince.get(unit) ?? now;
      this.#freeSince.set(unit, since);
      if (wants === node || now - since >= (this.#options.orphanMs ?? 15_000)) take.push(unit);
    }
    for (const unit of this.#freeSince.keys()) if (!wanted.has(unit)) this.#freeSince.delete(unit);
    if (take.length) {
      const { rows: taken } = await db.query<{ unit: string }>(
        `insert into gateway_leases as l (unit, node, session)
         select unit, $2, $3 from unnest($1::text[]) as unit
         where exists (select 1 from nodes where node = $2 and session = $3 and expires_at > now())
         on conflict (unit) do update set node = excluded.node, session = excluded.session, epoch = l.epoch + 1, taken_at = now()
         where l.session = excluded.session or not ${LIVE}
         returning unit`, [take, node, session]);
      for (const { unit } of taken) {
        hold.add(unit);
        this.#freeSince.delete(unit);
      }
    }
    // Held here but no longer wanted by the caller: free for whoever wants it.
    const stale = rows.filter((row) => row.session === session && !wanted.has(row.unit)).map((row) => row.unit);
    if (stale.length) await this.release(stale);
    // Recovery between the watcher's five-minute checks still breaks a missing-gateway spell.
    if (prefix === SHARED_UNIT && (hold.size || give.size)) {
      await db.query("delete from ops_state where key = 'gateway_missing_since'");
    }
    return { hold, give };
  }

  /** Let units go (after handing them off), so their preferred member takes them at its next plan. */
  async release(units: string[]): Promise<void> {
    if (!units.length) return;
    await this.#options.db.query("delete from gateway_leases where unit = any($1::text[]) and session = $2", [units, this.#options.session()]);
  }

  /** Stop being a member: the others stop preferring this node. Its leases stay until `releaseAll`. */
  async leave(): Promise<void> {
    this.#left = true;
    await this.#options.db.query("delete from gateway_members where node = $1", [this.#options.node]);
  }

  /** Let every unit of this node's go (a drain, once each is handed off). */
  async releaseAll(): Promise<void> {
    await this.#options.db.query("delete from gateway_leases where node = $1", [this.#options.node]);
  }
}
