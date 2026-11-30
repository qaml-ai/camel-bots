import { dailyAllowanceSql, hasPurchasesSchema, monthlyAllowanceSql, monthlyCoveredSql } from "./creator-sql.ts";
import { TEAM_DAILY_USD, type EndUserCredits } from "./credits.ts";
import type { Db } from "../db.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import { clip } from "../ops/events.ts";

export const FREE_TIER_ROUND_MS = 5 * 60_000;
export const FREE_TIER_WRITES = 200;
/** How many people due a preview counts at most (src/app/money-tick.ts's dry tick). */
export const FREE_TIER_PREVIEW_COUNT = 100_000;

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

  /** The last round's counts (what its log line says), for the Workers tick's summary. */
  lastRound?: { selected: number; applied: number; failed: number; backedOff: boolean };

  /** Whose allowances differ from what we last wrote (or were never written), oldest write first: the people a round sets again. */
  private readonly dailyDueSql = `with desired as (
        select u.id,
          round((case when u.id = any($5::text[]) then greatest(${dailyAllowanceSql("u", "$1", "builder", "$3")}, ${TEAM_DAILY_USD}) else ${dailyAllowanceSql("u", "$1", "builder", "$3")} end) * 1000000)::bigint as builder,
          round((case when u.id = any($5::text[]) then greatest(${dailyAllowanceSql("u", "$2", "bot", "$3")}, ${TEAM_DAILY_USD}) else ${dailyAllowanceSql("u", "$2", "bot", "$3")} end) * 1000000)::bigint as bot,
          a.builder as old_builder, a.bot as old_bot, a.dirty, a.applied_at, a.pool_version,
          exists(select 1 from creators c where c.user_id=u.id) as creator
        from users u left join credit_allowances a on a.user_id=u.id
      ) select id, creator, pool_version from desired where pool_version is distinct from 1 or dirty or builder is distinct from old_builder or bot is distinct from old_bot
        order by applied_at nulls first, id limit $4`;

  private async dueQuery(db: Db, now: Date) {
    const { builderDailyUsd, botDailyUsd } = this.credits.options;
    const team = [...this.credits.team];
    const mode = this.credits.monthlyFreeTier;
    const params = (limit: number) => [builderDailyUsd, botDailyUsd, now, limit, team, ...(mode === "off" ? [] : [mode])];
    if (mode === "off") return { text: this.dailyDueSql, params };

    const monthly = monthlyAllowanceSql("u", "$3", await hasPurchasesSchema(db));
    const covered = monthlyCoveredSql("u.id", "$6", "$5");
    const daily = (bucket: "builder" | "bot") => dailyAllowanceSql("u", bucket === "builder" ? "$1" : "$2", bucket, "$3");
    const desired = (bucket: "builder" | "bot") => `round(greatest(coalesce(u.monthly, ${daily(bucket)}),
      case when u.id = any($5::text[]) then ${TEAM_DAILY_USD} end) * 1000000)::bigint`;
    const text = `with budgets as materialized (
      select u.id, u.created_at, u.ai_daily_usd, case when ${covered} then ${monthly} end as monthly from users u
    ), desired as (
      select u.id, ${desired("builder")} as builder, ${desired("bot")} as bot,
        a.builder as old_builder, a.bot as old_bot, a.dirty, a.applied_at, a.pool_version,
        case when u.monthly is null then 1 else 2 end as want_pool_version,
        exists(select 1 from creators c where c.user_id=u.id) as creator
      from budgets u left join credit_allowances a on a.user_id=u.id
    ) select id, creator, pool_version, want_pool_version from desired
      where pool_version is distinct from want_pool_version or dirty or builder is distinct from old_builder or bot is distinct from old_bot
      order by applied_at nulls first, id limit $4`;
    return { text, params };
  }

  /** The old ordinary override is cleared once by everyone, creators outside the current rollout aside. */
  private skips(row: { id: string; creator: boolean; pool_version: number | null; want_pool_version?: number }): boolean {
    return row.pool_version === (row.want_pool_version ?? 1) && row.creator && this.credits.options.creatorCovered?.(row.id) === false && !this.credits.team.has(row.id);
  }

  /**
   * What a round would do now, reading through `db` (plain reads only) and writing nothing: the people due (all of
   * them, and the round's FREE_TIER_WRITES of them), those it would set, and those it skips.
   */
  async preview(db: Db, now = this.now()): Promise<{ due: number; selected: number; wouldApply: number; skipped: number }> {
    const { text, params } = await this.dueQuery(db, now);
    const { rows } = await db.query(text, params(FREE_TIER_WRITES));
    const { rows: [{ n }] } = await db.query<{ n: number }>(`select count(*)::int as n from (${text}) due`, params(FREE_TIER_PREVIEW_COUNT));
    const skipped = rows.filter(row => this.skips(row)).length;
    return { due: n, selected: rows.length, wouldApply: rows.length - skipped, skipped };
  }

  async round(): Promise<void> {
    const now = this.now(), { db } = this.credits.options;
    const counts = { selected: 0, applied: 0, failed: 0, backedOff: now.getTime() < this.retryAt };
    this.lastRound = counts;
    try {
      if (this.stopping || counts.backedOff) return;
      const { text, params } = await this.dueQuery(db, now);
      const { rows } = await db.query(text, params(FREE_TIER_WRITES));
      counts.selected = rows.length;
      for (const row of rows) {
        if (this.stopping) break;
        if (this.ownership && (!this.lease || !this.ownership.holds(this.lease))) break;
        if (this.skips(row)) continue;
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
