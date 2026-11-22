import { dailyAllowanceSql } from "./creator-sql.ts";
import { TEAM_DAILY_USD, type EndUserCredits } from "./credits.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import { clip } from "../ops/events.ts";

export const FREE_TIER_ROUND_MS = 5 * 60_000;
export const FREE_TIER_WRITES = 200;

/** Compare against our last successful write, never a camelRun read per person. Own lease: creators keep theirs. */
export class FreeTierAllowances {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private lease?: Claim;
  private retryAt = 0;
  private stopping = false;
  readonly credits: EndUserCredits;
  readonly ownership?: Ownership;
  readonly now: () => Date;
  constructor(credits: EndUserCredits, ownership?: Ownership, now = () => new Date()) {
    this.credits = credits; this.ownership = ownership; this.now = now;
  }

  async round(): Promise<void> {
    const now = this.now(), { db, builderDailyUsd, botDailyUsd } = this.credits.options;
    const counts = { selected: 0, applied: 0, failed: 0, backedOff: now.getTime() < this.retryAt };
    try {
      if (this.stopping || counts.backedOff) return;
      const teamIds = [...this.credits.team];
      const { rows } = await db.query(`with desired as (
        select u.id,
          round((case when u.id = any($5::text[]) then greatest(${dailyAllowanceSql("u", "$1", "builder", "$3")}, ${TEAM_DAILY_USD}) else ${dailyAllowanceSql("u", "$1", "builder", "$3")} end) * 1000000)::bigint as builder,
          round((case when u.id = any($5::text[]) then greatest(${dailyAllowanceSql("u", "$2", "bot", "$3")}, ${TEAM_DAILY_USD}) else ${dailyAllowanceSql("u", "$2", "bot", "$3")} end) * 1000000)::bigint as bot,
          a.builder as old_builder, a.bot as old_bot, a.dirty, a.applied_at, a.pool_version,
          exists(select 1 from creators c where c.user_id=u.id) as creator
        from users u left join credit_allowances a on a.user_id=u.id
      ) select id, creator, pool_version from desired where pool_version is distinct from 1 or dirty or builder is distinct from old_builder or bot is distinct from old_bot
        order by applied_at nulls first, id limit $4`, [builderDailyUsd, botDailyUsd, now, FREE_TIER_WRITES, teamIds]);
      counts.selected = rows.length;
      for (const row of rows) {
        if (this.stopping) break;
        if (this.ownership && (!this.lease || !this.ownership.holds(this.lease))) break;
        // Everyone must clear the old ordinary override once, including creators outside the current rollout.
        if (row.pool_version === 1 && row.creator && this.credits.options.creatorCovered?.(row.id) === false && !this.credits.team.has(row.id)) continue;
        try { await this.credits.applyAllowances(row.id, now); counts.applied++; }
        catch (error) {
          counts.failed++;
          const { status, retryAfterMs } = error as { status?: number; retryAfterMs?: number };
          console.error(JSON.stringify({ type: "credit_allowances_failed", owner: row.id, status: status ?? null, error: clip(error) }));
          if (status === undefined || status === 429 || status >= 500 && status < 600) {
            this.retryAt = now.getTime() + Math.max(FREE_TIER_ROUND_MS, retryAfterMs ?? 0);
            counts.backedOff = true;
            break;
          }
        }
      }
    } finally {
      console.log(JSON.stringify({ type: "credit_allowances_round", ...counts }));
    }
  }

  start(): void {
    this.stopping = false;
    void this.run();
    this.timer ??= setInterval(() => { void this.run(); }, FREE_TIER_ROUND_MS);
    this.timer.unref();
  }
  stop(): void { this.stopping = true; clearInterval(this.timer); this.timer = undefined; }
  async settled(): Promise<void> { await this.running; }
  run(): Promise<void> {
    return this.running ??= (async () => {
      if (this.stopping) return;
      if (this.ownership && (!this.lease || !this.ownership.holds(this.lease))) {
        const taken = await this.ownership.acquire("credits:free-tier");
        if (!("claim" in taken)) return;
        this.lease = taken.claim;
      }
      await this.round();
    })().catch(error => console.error(JSON.stringify({ type: "credit_allowances_round_failed", error: clip(error) })))
      .finally(() => { this.running = undefined; });
  }
}
