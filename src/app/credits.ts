/**
 * Local end-user credits meter each person's builder and bot AI in Postgres. Allowances use USD after any GPT discount.
 * In daily mode, builder gets 60 credits (100 on the first two UTC days) and all bot:<id> buckets share 45.
 * In monthly mode, builder and bots share a single UTC calendar month's allowance. The free tier, creator amounts,
 * and welcome grant are documented in src/shared/free-tier.ts. Active Plus and Pro accounts spend their balance.
 * Decisions, triage, and healing have separate daily allowances in both modes.
 *
 * Paid credits (docs/paid-credits.md), with CREDIT_SKUS set (`paid`): a person's balance is credits they bought in
 * Discord (src/app/purchases.ts grants them), spent once a free amount is used up, charged at cost +75%
 * (CREDIT_MARKUP_BPS), as soon as they are bought, until they run out. Only camel-builder and bots may spend them:
 * every other bucket's paid limit is 0. Without CREDIT_SKUS nobody has a balance, and the settings are sent as before.
 *
 * Each agent's bucket is set as it is made (and on its update), never only per message: camelRun starts runs of its own
 * (a queued run, a sub-agent's or worker's result, an answered card), which spend from the agent's bucket.
 * scripts/credits-backfill-buckets.ts sets it on agents made before (applied to all of them on 2026-10-16). An agent
 * none was set for spends from `default`, which has no allowance: refused, as every bucket not named.
 *
 * The rollback is camelRun's: its tenant's metering turned off (PUT /v1/end-user-settings {"enabled": false},
 * docs/operations/staged-rollouts.md), which nodes then leave off as they start (configure). camel-bots has no
 * budgets of its own to fall back on: while it is off only each turn's own limit and the tenant's monthly cap hold.
 */
import { hasTransferSchema } from "./transfer-schema.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { FREE_TIER } from "../shared/free-tier.ts";
import { TIER_LIMITS, parseRolloutMode, type PlanTier, type TierRolloutMode } from "../shared/tiers.ts";
import { activeOwnerTier, activePaidPlanSql, creatorActiveSql, dailyAllowanceSql, hasPurchasesSchema, monthlyAllowanceSql } from "./creator-sql.ts";
import { createHash } from "node:crypto";
import type pg from "pg";
import { endUserCredit, type EndUser, type EndUserEntryInput, type EndUserLedgerEntry, type EndUsers } from "@camelai/run";
import type { CamelRunConfig, EndUserUsage } from "./camelrun.ts";
import { FOUNDER_IDS, isFounder } from "./founders.ts";
import { LOCAL_CREDIT_TENANT, MONTHLY_POOL_KEY, isUserAiBucket, LocalCreditError, LocalEndUserCredits, FOUNDERS_AI_USD, FOUNDERS_RUN_USD, creditError } from "./local-end-user-credits.ts";
import { TRIAGE_BUCKET } from "../ops/triage-agent.ts";
import { HEAL_BUCKET, HEAL_LIMITS } from "../ops/heal-verdict.ts";
import { opsEvent } from "../ops/events.ts";
import { CREDIT_MARKUP_BPS, microOfCredits } from "./credit-skus.ts";

export { LocalCreditError, LocalEndUserCredits, FOUNDERS_AI_USD, creditError };
export { FOUNDERS_AI_MICROS, FOUNDERS_RUN_USD } from "./local-end-user-credits.ts";

export const BUILDER_BUCKET = "builder";
export const botBucket = (bot: string) => `bot:${bot}`;
/** Bot ids allow 128 letters, digits, _ and -; camelRun buckets allow 100 characters. The colon prevents aliasing a bot id. */
export const decideBucket = (bot: string) => bot.length <= 93 ? `decide:${bot}` : `decide:sha256:${createHash("sha256").update(bot).digest("hex")}`;

/**
 * Earliest `startedAt` (epoch ms) for settling historical CamelRun v2 runs into local end-user credits:
 * 2026-11-22T04:00:00Z is right after CamelRun v2's cache-billing fix (`ef6bf30a`). Older Nov 20-21 runs
 * ran without prompt-cache discounting and must never be retroactively billed when a user returns to chat.
 */
export const V2_RUN_BILLING_CUTOFF_MS = Date.parse("2026-11-22T04:00:00Z");

/** Zombie `running` v2 runs still nonterminal past this age are settled for accrued spend and abandoned with an ops event. */
export const V2_RUN_MAX_RUNNING_MS = 7 * 24 * 3600_000;

/** Persistently unreadable (`unknown`) v2 runs older than this are quarantined/dropped with an ops event. */
export const V2_RUN_MAX_UNKNOWN_MS = 7 * 24 * 3600_000;

/** Azure GPT end-user credit multiplier when GPT_CREDIT_MULTIPLIER is unset: 1, people pay the run's cost (0.7 is 30% off). */
export const DEFAULT_GPT_COST_MULTIPLIER = 1;
/**
 * The calls charged at GPT_CREDIT_MULTIPLIER: GPT text runs (ctx.ai, ctx.decide, agent turns, camel-builder's picture
 * descriptions). Pictures made, transcription and speech are charged at cost.
 */
export const GPT_CREDIT_CALLS: ReadonlySet<string> = new Set(["response", "decision", "describe_picture"]);

/**
 * What AI that cost `rawUsd` takes from a person, in USD before the paid markup: the one place the multiplier applies.
 * Whatever shows credits for AI (creditsOfCostUsd) converts this, so shown credits are what is charged.
 */
export function chargedCostUsd(rawUsd: number, call: unknown, multiplier: number): number {
  return typeof call === "string" && GPT_CREDIT_CALLS.has(call) ? rawUsd * multiplier : rawUsd;
}

/** Hard single-run raw USD cap when scaling up `spendLimitUsd` for subsidized Azure GPT runs. */
const MAX_SUBSIDIZED_RUN_RAW_USD = 5;

export function parseGptCostMultiplier(value: string | undefined, fallback = DEFAULT_GPT_COST_MULTIPLIER): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    throw new Error(`GPT_CREDIT_MULTIPLIER must be in (0, 1], got ${JSON.stringify(value)}`);
  }
  return parsed;
}

// The highest limit camelRun takes ($1,000,000 charged), in effect none; each bucket needs its own or `*`'s 0 applies.
const NO_PAID_LIMIT = 1_000_000_000_000;

export const microUsd = (usd: number) => Math.round(usd * 1e6);
const usdOf = (micro: number) => Math.round(micro) / 1e6;

/** Who pays for a call, as camelRun takes it: the end user (`subject`) and their bucket. */
export interface Credit { subject: string; bucket: string }

/** A bot's end user: its owner, or (a bot nobody owns) the bot itself, as its agents' subject says (src/app/agents.ts). */
export const botSubject = (bot: string, owner: string | null | undefined) => owner ?? `bot:${bot}`;

/** Whether camelRun (or local credits) refused work for its end user's credit: a 402 END_USER_CREDIT (a run, a call, a prompt). */
export const creditRefused = (error: unknown) =>
  (error instanceof LocalCreditError && error.status === 402 && error.code === "END_USER_CREDIT") ||
  endUserCredit(error) !== undefined;

/** Whether a run ended for its end user's credit, as read by the SDK. */
export const creditStopped = (result: unknown) => endUserCredit(result) !== undefined;

/**
 * Whether a run was refused or stopped for the day's budget in particular (not a turn's, an agent's or the tenant's own
 * limit): by camelRun's code or limit, else (a limit not named) by its words at the queue.
 */
export function dayRefused(error: unknown): boolean {
  if (creditStopped(error)) return true;
  if (typeof error === "string") return /^This end user\b/.test(error);
  if (!error || typeof error !== "object") return false;
  const stop = error as { code?: unknown; limit?: unknown; error?: unknown };
  if (stop.code === "end_user_credit" || stop.limit === "end_user") return true;
  return stop.limit === undefined && dayRefused(stop.error);
}

/**
 * Why camelRun refused a queued run as it came to start it. Newer camelRun writes code/limit/reason in outcome.result,
 * just as for a stop mid-run; older deployments write only words in outcome.error. Keep those words as a fallback.
 * `budget` for its end user's credit (402 END_USER_CREDIT's words) or the agent's own
 * spend limit, `service` for the tenant's monthly cap, else null (a failure). A budget's refusal is the bot's day used
 * up, not a fault: never "Something went wrong", never the platform's agent_turns alarm.
 */
export function refusedAtStart(error: unknown): "budget" | "service" | null {
  if (creditStopped(error)) return "budget";
  if (error && typeof error === "object") {
    const stop = error as { code?: string; limit?: string; error?: unknown; message?: unknown };
    if (stop.code === "spend_limit") {
      if (stop.limit === "agent" || stop.limit === "run" || stop.limit === "end_user") return "budget";
      if (stop.limit === "tenant" || stop.limit === "credit") return "service";
    }
    return refusedAtStart(stop.error ?? stop.message);
  }
  if (typeof error !== "string") return null;
  if (/^This end user\b/.test(error) || /^This agent has reached its spend limit\b/.test(error)) return "budget";
  if (/^This tenant has reached its monthly spend limit\b/.test(error)) return "service";
  return null;
}

export const welcomeGrantKey = (owner: string) => `welcome:${owner}`;
export function parseCutoffMs(value?: Date | number | string | null): number | null {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  const ms = typeof value === "string" ? Date.parse(value) : Number(value);
  if (!Number.isFinite(ms)) throw new Error("MONTHLY_FREE_TIER_CUTOFF must be a valid date");
  return ms;
}

type WelcomeResult = { granted: boolean; replayed?: boolean; reason?: "not_covered" | "bot_subject" | "no_user" | "paid" | "legacy" };

export interface CreditsOptions {
  monthlyFreeTier?: TierRolloutMode;
  monthlyFreeTierCutoff?: Date | number | string | null;
  resolvePlanTier?: (owner: string, now?: Date) => Promise<PlanTier>;
  db: pg.Pool;
  camelRun: CamelRunConfig;
  /** Each person's camel-builder allowance per UTC day (src/shared/free-tier.ts). */
  builderDailyUsd: number;
  /** Each person's shared bots' AI allowance per UTC day (src/shared/free-tier.ts), but for owners the team gave their own (users.ai_daily_usd). */
  botDailyUsd: number;
  /** Each bot's ctx.decide allowance per UTC day (DECIDE_DAILY_USD), independent of owner overrides. Default $0.25. */
  decideDailyUsd?: number;
  /** The triage agent's (TRIAGE_DAILY_USD). */
  triageDailyUsd: number;
  /** Paid credits are on (CREDIT_SKUS set): configure sends their markup and limits too. */
  paid?: boolean;
  /** Leave creator overrides alone outside the rollout after migrating their shared-pool shape once. */
  creatorCovered?: (owner: string) => boolean;
  /** Multiplier in (0, 1] applied to end-user credit billing for Azure GPT text/agent runs (default: 1). */
  gptCostMultiplier?: number;
  /** The team (OPS_MCP_USERS): whom MONTHLY_FREE_TIER's `team` mode covers. Who has no AI limit is src/app/founders.ts alone. */
  team?: readonly string[];
}

/** An entry of ours, with `description`: our words for it in the person's credit history (camelRun takes it; the SDK passes it on, untyped in 0.22.1). */
export type EntryInput = EndUserEntryInput & { description?: string };

/** A ledger entry posted: the first time, or its key's first entry again (`replayed`). */
export interface Posted { entry: EndUserLedgerEntry; replayed: boolean }

interface V2Runtime { baseUrl: string; apiKey: string; fetcher: typeof fetch }
interface TrackedV2Run { run_id: string; agent_id: string; end_user: string; bucket: string }
type V2RunRead =
  | { state: "missing" }
  | { state: "terminal" | "running"; costUsd: number; startedAt?: number }
  | { state: "unknown"; detail: { status: number } | { error: string } };

export class EndUserCredits {
  readonly options: CreditsOptions;
  readonly team: ReadonlySet<string>;
  readonly endUsers: EndUsers;
  readonly local: LocalEndUserCredits;
  readonly gptCostMultiplier: number;
  readonly monthlyFreeTier: TierRolloutMode;
  readonly monthlyFreeTierCutoffMs: number | null;
  readonly #welcomeChecked = new Map<string, "granted" | "paid" | "legacy">();
  private v2Runtime?: V2Runtime;
  constructor(options: CreditsOptions) {
    this.options = options;
    const mult = options.gptCostMultiplier ?? DEFAULT_GPT_COST_MULTIPLIER;
    if (!Number.isFinite(mult) || mult <= 0 || mult > 1) {
      throw new Error(`gptCostMultiplier must be in (0, 1], got ${String(mult)}`);
    }
    this.gptCostMultiplier = mult;
    this.team = new Set(options.team ?? []);
    const env = typeof process === "undefined" ? undefined : process.env;
    this.monthlyFreeTier = options.monthlyFreeTier ?? parseRolloutMode(env?.MONTHLY_FREE_TIER, "off");
    this.monthlyFreeTierCutoffMs = parseCutoffMs(options.monthlyFreeTierCutoff === undefined ? env?.MONTHLY_FREE_TIER_CUTOFF : options.monthlyFreeTierCutoff);
    const local = new LocalEndUserCredits(options.db, LOCAL_CREDIT_TENANT, this.team, {
      monthlyFreeTier: this.monthlyFreeTier, resolvePlanTier: options.resolvePlanTier,
    });
    this.local = local;
    this.endUsers = {
      settings: () => local.settings() as any,
      list: (opts: { limit?: number; after?: string; belowLowBalance?: boolean } = {}) => local.list(opts) as any,
      get: (owner: string, opts: { buckets?: string[] } = {}) => local.get(owner, opts.buckets ?? []) as any,
      ledger: (owner: string, opts: { limit?: number; before?: number; kind?: string[] } = {}) =>
        local.ledger(owner, { limit: opts.limit, before: opts.before, ...(opts.kind ? { kinds: opts.kind as any } : {}) }) as any,
      days: (owner: string, opts: { from?: string; to?: string; limit?: number } = {}) => local.days(owner, opts) as any,
      grant: (owner: string, input: EntryInput) => local.post(owner, { kind: "grant", ...input }) as any,
      adjust: (owner: string, input: EndUserEntryInput) => local.post(owner, { kind: "adjustment", ...input }) as any,
      refund: (owner: string, input: EntryInput) => local.post(owner, { kind: "refund", ...input }) as any,
    } as unknown as EndUsers;
  }

  isMonthlyCovered(owner: string): boolean {
    return this.local.monthlyCovered(owner);
  }

  private rememberWelcome(owner: string, decision: "granted" | "paid" | "legacy") {
    this.#welcomeChecked.set(owner, decision);
    if (this.#welcomeChecked.size > 10_000) this.#welcomeChecked.delete(this.#welcomeChecked.keys().next().value!);
  }

  async ensureWelcomeGrant(owner: string, now = Date.now()): Promise<WelcomeResult> {
    if (!this.isMonthlyCovered(owner)) return { granted: false, reason: "not_covered" };
    if (owner.startsWith("bot:")) return { granted: false, reason: "bot_subject" };
    const cached = this.#welcomeChecked.get(owner);
    if (cached === "granted") return { granted: false, replayed: true };
    if (cached) return { granted: false, reason: cached };

    const { db, resolvePlanTier } = this.options;
    const key = welcomeGrantKey(owner);
    if ((await db.query("select 1 from end_user_ledger where tenant = $1 and idempotency_key = $2", [this.local.tenant, `entry:${key}`])).rowCount) {
      this.rememberWelcome(owner, "granted");
      return { granted: false, replayed: true };
    }
    const { rows: [user] } = await db.query<{ created_at: Date }>("select created_at from users where id = $1", [owner]);
    if (!user) return { granted: false, reason: "no_user" };
    const at = new Date(now);
    const tier = resolvePlanTier ? await resolvePlanTier(owner, at) : await activeOwnerTier(db, owner, at);
    if (tier !== "free") {
      this.rememberWelcome(owner, "paid");
      return { granted: false, reason: "paid" };
    }
    const { welcomeCredits: credits, welcomeDays: days } = TIER_LIMITS.free;
    const duration = days * 86_400_000;
    if (new Date(user.created_at).getTime() < (this.monthlyFreeTierCutoffMs ?? now - duration)) {
      this.rememberWelcome(owner, "legacy");
      return { granted: false, reason: "legacy" };
    }
    const posted = await this.local.post(owner, {
      kind: "grant", amount: microOfCredits(credits), key, expiresAt: now + duration,
      reference: "Welcome credits", description: `${credits} free welcome credits`, metadata: { kind: "welcome", credits, days }, now,
    });
    if (!posted.replayed) await creditResumed(db, owner);
    this.rememberWelcome(owner, "granted");
    return { granted: !posted.replayed, replayed: posted.replayed };
  }

  /** The tenant's allowances, by bucket: today's free amounts, and none for any other bucket. */
  allowances(): Record<string, number> {
    const { builderDailyUsd, decideDailyUsd = 0.25, triageDailyUsd } = this.options;
    return { [BUILDER_BUCKET]: microUsd(builderDailyUsd), "decide:*": microUsd(decideDailyUsd), [TRIAGE_BUCKET]: microUsd(triageDailyUsd), [HEAL_BUCKET]: microUsd(HEAL_LIMITS.dailyUsd), "*": 0 };
  }

  /** One daily free AI pool per owner, restricted to bots: never match builder or decisions. */
  sharedAllowances(): Record<string, number> {
    return { "bot:*": microUsd(this.options.botDailyUsd) };
  }

  /**
   * Paid credits' settings (docs/paid-credits.md): paid spend at cost +75%, with no daily limit, only for camel-builder
   * and bots (every other bucket 0). Send dailyLimit null to clear the old 500-credit limit when nodes start.
   */
  paidSettings() {
    return { markupBps: CREDIT_MARKUP_BPS, dailyLimit: null, bucketLimits: { "*": 0, [BUILDER_BUCKET]: NO_PAID_LIMIT, "bot:*": NO_PAID_LIMIT, "decide:*": 0 } };
  }

  /**
   * Metering on with the allowances (PUT /v1/end-user-settings or local Postgres), then each person the team gave their own bots' budget
   * (users.ai_daily_usd), plus creators whose allowances are on, their effective allowances. With `paid`, paid credits' markup, daily limit and bucket limits
   * too; without, those and the low balance are left as they are. Every node does it as it starts: the same settings
   * again change nothing. A tenant whose metering an operator turned off (off, and set before: the rollback) is left
   * off, its allowances still brought up to date, and says so (`paused`).
   */
  async configure(paid = this.options.paid === true): Promise<{ paused: boolean }> {
    this.#welcomeChecked.clear();
    const settings = await this.local.settings();
    const paused = !settings.enabled && settings.updatedAt !== null;
    const body = { ...(paused ? {} : { enabled: true }), allowances: this.allowances(), sharedAllowances: this.sharedAllowances(), ...(paid ? this.paidSettings() : {}) };
    await this.local.setSettings(body);
    const paidOwners = this.monthlyFreeTier !== "off" && await hasPurchasesSchema(this.options.db)
      ? ` or ${activePaidPlanSql("users.id")}` : "";
    const { rows } = await this.options.db.query(
      `select id, (select pool_version from credit_allowances a where a.user_id=users.id) as pool_version, exists(select 1 from creators c where c.user_id=users.id) as creator from users where ai_daily_usd is not null or id = any($1::text[]) or exists(select 1 from creators c where c.user_id=users.id and c.limits_on)${paidOwners} order by id`,
      [FOUNDER_IDS],
    );
    const applied = new Set<string>();
    const failures: Array<{ id: string; error: unknown }> = [];
    for (const row of rows) {
      if (row.pool_version === (this.isMonthlyCovered(row.id) ? 2 : 1) && row.creator && this.options.creatorCovered?.(row.id) === false && !isFounder(row.id)) continue;
      applied.add(row.id);
      try {
        await this.applyAllowances(row.id);
      } catch (error) {
        failures.push({ id: row.id, error });
        console.error(JSON.stringify({ type: "end_user_credits_configure_user_failed", owner: row.id, error: error instanceof Error ? error.message : String(error) }));
      }
    }
    for (const id of FOUNDER_IDS) {
      if (applied.has(id)) continue;
      try {
        await this.applyAllowances(id);
      } catch (error) {
        failures.push({ id, error });
        console.error(JSON.stringify({ type: "end_user_credits_configure_user_failed", owner: id, error: error instanceof Error ? error.message : String(error) }));
      }
    }
    // The tenant's allowances may have changed: bots marked out of credit try again.
    await creditResumed(this.options.db, "*");
    if (paused) console.error(JSON.stringify({ type: "end_user_credits_paused", reason: "the tenant's metering is off: no daily budgets hold" }));
    console.log(JSON.stringify({ type: "end_user_credits_configured", local: true, allowances: this.allowances(), sharedAllowances: this.sharedAllowances(), own: rows.length, founders: FOUNDER_IDS.length, failed: failures.length, paused, ...(paid ? { paid: this.paidSettings() } : {}) }));
    if (failures.length) {
      throw new AggregateError(
        failures.map(f => f.error),
        `Failed to apply credit allowances for ${failures.length} user(s): ${failures.map(f => f.id).slice(0, 10).join(", ")}`,
      );
    }
    return { paused };
  }

  /** Commit the retry mark first: camelRun may apply an update whose answer is lost. */
  async applyAllowances(owner: string, now = new Date(), change?: (sql: Sql) => Promise<void>): Promise<void> {
    await this.options.db.query("update creators set limits_dirty=true where user_id=$1", [owner]);
    await this.options.db.query(`insert into credit_allowances(user_id) select id from users where id=$1
      on conflict (user_id) do update set dirty=true`, [owner]);
    try {
      await transaction(this.options.db, async sql => {
        // Serialize allowance writers without holding up sessions and other ordinary account updates.
        await sql.query("select pg_advisory_xact_lock(hashtextextended('credit-allowances:' || $1, 0))", [owner]);
        await sql.query("select id from users where id=$1 for key share", [owner]);
        await sql.query("select user_id from creators where user_id=$1 for update", [owner]);
        await change?.(sql);
        const founder = isFounder(owner);
        const { builderDailyUsd, botDailyUsd } = this.options;
        const monthly = this.isMonthlyCovered(owner);
        const { rows: [row] } = monthly
          ? await sql.query(`select ${monthlyAllowanceSql("u", "$2", await hasPurchasesSchema(this.options.db, sql))} as monthly,
              ${creatorActiveSql("u.id", "$2")} as active from users u where u.id=$1`, [owner, now])
          : await sql.query(`select
              ${dailyAllowanceSql("u", "$2", "builder", "$4")} as builder,
              ${dailyAllowanceSql("u", "$3", "bot", "$4")} as bot,
              ${creatorActiveSql("u.id", "$4")} as active from users u where u.id=$1`, [owner, builderDailyUsd, botDailyUsd, now]);
        if (!row && !founder) return;
        const allowanceUsd = (usd: number) => founder ? FOUNDERS_AI_USD : usd;
        const allowances: Record<string, number | null> = {
          [BUILDER_BUCKET]: null, "bot:*": null,
          ...(founder ? { "decide:*": microUsd(FOUNDERS_AI_USD) } : {}),
        };
        const sharedAllowances: Record<string, number | null> = { "bot:*": null };
        let builder: number, bot: number;
        if (monthly) {
          let usd = Number(row?.monthly ?? FREE_TIER.monthlyUsd);
          if (!founder && this.options.resolvePlanTier && await this.options.resolvePlanTier(owner, now) !== "free") usd = 0;
          builder = bot = microUsd(allowanceUsd(usd));
          sharedAllowances[MONTHLY_POOL_KEY] = builder !== microUsd(FREE_TIER.monthlyUsd) ? builder : null;
        } else {
          const builderUsd = allowanceUsd(Number(row?.builder ?? builderDailyUsd));
          const botUsd = allowanceUsd(Number(row?.bot ?? botDailyUsd));
          builder = microUsd(builderUsd);
          bot = microUsd(botUsd);
          allowances[BUILDER_BUCKET] = builderUsd !== builderDailyUsd ? builder : null;
          sharedAllowances["bot:*"] = botUsd !== botDailyUsd ? bot : null;
          if (this.monthlyFreeTier !== "off") sharedAllowances[MONTHLY_POOL_KEY] = null;
        }
        await this.local.update(owner, { allowances, sharedAllowances }, sql, monthly ? now.getTime() : undefined);
        if (row) {
          await sql.query(`update credit_allowances set builder=$2, bot=$3, applied_at=$4, dirty=false, pool_version=$5 where user_id=$1`,
            [owner, builder, bot, now, monthly ? 2 : 1]);
          await sql.query("update creators set limits_on=$2, limits_dirty=false where user_id=$1", [owner, row.active]);
        }
      });
    } catch (error) {
      // Another writer may have cleared our earlier mark while we waited for the allowance lock. Keep an ambiguous
      // failure retryable even then; a later successful writer can safely clear this mark again.
      await this.options.db.query("update credit_allowances set dirty=true where user_id=$1", [owner]).catch(() => {});
      await this.options.db.query("update creators set limits_dirty=true where user_id=$1", [owner]).catch(() => {});
      throw error;
    }
    await creditResumed(this.options.db, owner);
  }

  /** Sign-up returns while the allowance and eligible welcome lot are written. First use retries a missed grant. */
  accountCreated(owner: string): void {
    if (this.isMonthlyCovered(owner)) {
      void this.trackPending(this.ensureWelcomeGrant(owner).catch(error => console.error(JSON.stringify({
        type: "welcome_grant_signup_failed", owner, status: (error as { status?: number }).status ?? null,
      }))));
    }
    void this.trackPending(this.applyAllowances(owner).catch(error => console.error(JSON.stringify({
      type: "credit_allowances_signup_failed", owner, status: (error as { status?: number }).status ?? null,
    }))));
  }

  /** A person's credit now, with today's spend of each of `buckets`. */
  today(owner: string, buckets: string[], _signal?: AbortSignal, now = Date.now()): Promise<EndUser> {
    return this.local.get(owner, buckets, now) as unknown as Promise<EndUser>;
  }

  /** A page of a person's ledger, newest first. */
  ledger(owner: string, options: { limit?: number; before?: number } = {}) {
    return this.endUsers.ledger(owner, options);
  }

  /** A person as they stand: balance, today's spend, lots. */
  get(owner: string, buckets: string[] = [], now = Date.now()): Promise<EndUser> {
    return this.local.get(owner, buckets, now) as unknown as Promise<EndUser>;
  }

  /** A person's UTC days, newest first, a page at a time (`next` as `to`): what each bucket spent, free and paid, and what entries moved. */
  days(owner: string, options: { from?: string; to?: string; limit?: number } = {}) {
    return this.endUsers.days(owner, options);
  }

  /** A person's metered usage grouped by hour or day, bucket, call, and agent. */
  usage(owner: string, query: { from: number; to: number; step: "hour" | "day"; bucket?: string }): Promise<EndUserUsage> {
    return this.local.usage(owner, query);
  }

  /** Check whether an end user has room left in `bucket`. */
  async refusal(owner: string, bucket: string, now = Date.now()) {
    return this.local.refusal(owner, bucket, now);
  }

  useV2Runtime(baseUrl: string, apiKey: string, fetcher: typeof fetch = this.options.camelRun.fetch ?? fetch): void {
    this.v2Runtime = { baseUrl, apiKey, fetcher };
  }

  /** chargedCostUsd at this deployment's multiplier. */
  chargedUsd(rawUsd: number, call: unknown): number {
    return chargedCostUsd(rawUsd, call, this.gptCostMultiplier);
  }

  /** Scale raw Azure GPT USD into discounted end-user credit raw USD. */
  scaleGptCost(usd: number): number {
    return this.chargedUsd(usd, "response");
  }

  /**
   * Convert remaining discounted end-user raw USD into the undiscounted `spendLimitUsd` passed to CamelRun v2
   * for Azure GPT runs, with a per-run safety ceiling so a subsidized free run cannot loop unboundedly.
   */
  gptSpendLimitUsd(remainingRawUsd: number): number {
    if (!Number.isFinite(remainingRawUsd) || remainingRawUsd <= 0 || this.gptCostMultiplier >= 1) {
      return remainingRawUsd;
    }
    return Math.min(remainingRawUsd / this.gptCostMultiplier, Math.max(remainingRawUsd, MAX_SUBSIDIZED_RUN_RAW_USD));
  }

  /**
   * Remaining raw USD for a v2 run's `spendLimitUsd`. Leave out what this person's unsettled v2 runs in the same
   * bucket have already spent, since a builder turn can start a brief before the turn itself settles. A founder's
   * (src/app/founders.ts) is at most FOUNDERS_RUN_USD while metering is on: one run's stop, not a budget.
   */
  async remaining(owner: string, bucket: string, now = Date.now()): Promise<{ enabled: boolean; allowed: boolean; rawUsd: number; refusal?: import("./local-end-user-credits.ts").CreditRefusal }> {
    const left = await this.#remaining(owner, bucket, now);
    return left.enabled && left.allowed && isFounder(owner) ? { ...left, rawUsd: Math.min(left.rawUsd, FOUNDERS_RUN_USD) } : left;
  }

  async #remaining(owner: string, bucket: string, now: number): Promise<{ enabled: boolean; allowed: boolean; rawUsd: number; refusal?: import("./local-end-user-credits.ts").CreditRefusal }> {
    if (this.isMonthlyCovered(owner) && isUserAiBucket(bucket) && await this.local.enabled()) await this.ensureWelcomeGrant(owner, now);
    const runtime = this.v2Runtime;
    // Only camel-builder's runs are tracked (builder-v2 turns, manager briefs): bots' turns skip the lookup.
    if (!runtime || bucket !== BUILDER_BUCKET) return this.local.remaining(owner, bucket, now);
    // The runs before the balance: a run another settler charges in between is then found ended (and its settle here a
    // no-op), so the balance is read again below; never left out of both.
    const { rows } = await this.options.db.query<TrackedV2Run>(
      "select run_id, agent_id, end_user, bucket from end_user_v2_runs where end_user = $1 and bucket = $2 order by created_at desc limit 20",
      [owner, bucket],
    );
    let left = await this.local.remaining(owner, bucket, now);
    if (!left.enabled || !left.allowed || !rows.length) return left;

    let unsettledUsd = 0;
    let settled = false;
    await Promise.all(rows.map(async row => {
      const run = await this.readV2Run(runtime, row, 1_500);
      if (run.state === "missing") {
        // The sweep clears it later if this fails: nothing to hold either way.
        await this.options.db.query("delete from end_user_v2_runs where run_id = $1", [row.run_id]).catch(() => {});
      } else if (run.state === "terminal") {
        // A settle that fails here must not fail the person's message: hold its cost instead, and the sweep settles it.
        try {
          await this.settleV2Run(row.run_id, owner, bucket, run.costUsd, row.agent_id, run.startedAt);
          settled = true;
        } catch (error) {
          unsettledUsd += this.scaleGptCost(run.costUsd);
          console.error(JSON.stringify({ type: "local_credit_v2_live_settle_failed", owner, run: row.run_id, error: (error as Error).message }));
        }
      } else if (run.state === "unknown") {
        console.error(JSON.stringify({ type: "local_credit_v2_live_read_failed", owner, run: row.run_id, ...run.detail }));
      } else {
        unsettledUsd += this.scaleGptCost(run.costUsd);
      }
    }));
    if (settled) {
      left = await this.local.remaining(owner, bucket, now);
      if (!left.allowed) return left;
    }
    const rawUsd = left.rawUsd - unsettledUsd;
    if (rawUsd > 0) return { ...left, rawUsd };
    return { enabled: true, allowed: false, rawUsd: 0, refusal: { endUser: owner, bucket, reason: "balance", message: "This end user's credit is held by runs still in progress" } };
  }

  /** Debit completed usage against local credits. */
  async debit(owner: string, bucket: string, usd: number, key?: string, metadata: Record<string, unknown> = {}, now = Date.now()): Promise<void> {
    if (!(usd > 0)) return;
    const billedUsd = this.chargedUsd(usd, metadata.call);
    const meta = billedUsd !== usd
      ? { ...metadata, rawCostUsd: usd, gptMultiplier: this.gptCostMultiplier }
      : metadata;
    await this.local.debit(owner, bucket, billedUsd, key, meta, now);
  }

  readonly #pending = new Set<Promise<unknown>>();

  private trackPending<T>(promise: Promise<T>): Promise<T> {
    this.#pending.add(promise);
    void promise.then(
      () => { this.#pending.delete(promise); },
      () => { this.#pending.delete(promise); },
    );
    return promise;
  }

  /** Wait for background allowance and v2 tracking/settlement DB calls before closing the pool. */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.allSettled([...this.#pending]);
    }
  }

  /** Track a v2 run whose cost must be debited once terminal (survives browser disconnect / node restart). */
  trackV2Run(runId: string, agentId: string, owner: string, bucket: string): Promise<void> {
    if (!runId || !owner) return Promise.resolve();
    return this.trackPending(
      this.options.db.query(
        "insert into end_user_v2_runs (run_id, agent_id, end_user, bucket) values ($1, $2, $3, $4) on conflict (run_id) do nothing",
        [runId, agentId, owner, bucket],
      ).then(() => undefined),
    );
  }

  /** Debit a terminal v2 run idempotently by `v2run:<runId>` and clear it from `end_user_v2_runs`. */
  settleV2Run(runId: string, owner: string, bucket: string, costUsd: number, agentId: string, startedAt?: number): Promise<void> {
    if (!runId || !owner) return Promise.resolve();
    return this.trackPending((async () => {
      const predatesCutoff = startedAt !== undefined && Number.isFinite(startedAt) && startedAt > 0 && startedAt < V2_RUN_BILLING_CUTOFF_MS;
      if (costUsd > 0 && !predatesCutoff) {
        await this.debit(owner, bucket, costUsd, `v2run:${runId}`, { call: "response", agent: agentId });
      }
      await this.options.db.query("delete from end_user_v2_runs where run_id = $1", [runId]);
    })());
  }

  private async readV2Run(runtime: V2Runtime, row: TrackedV2Run, timeoutMs: number): Promise<V2RunRead> {
    try {
      const res = await runtime.fetcher(
        `${runtime.baseUrl}/agents/${encodeURIComponent(row.agent_id)}/runs/${encodeURIComponent(row.run_id)}`,
        { method: "GET", headers: { authorization: `Bearer ${runtime.apiKey}` }, signal: AbortSignal.timeout(timeoutMs) },
      );
      if (res.status === 404) return { state: "missing" };
      if (!res.ok) return { state: "unknown", detail: { status: res.status } };
      const run = await res.json() as { status?: string; startedAt?: number; usage?: { costUsd?: number } };
      const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
      const costUsd = Number(run.usage?.costUsd ?? 0);
      if (!Number.isFinite(costUsd) || costUsd < 0) return { state: "unknown", detail: { error: `bad costUsd ${String(run.usage?.costUsd)}` } };
      const startedAt = typeof run.startedAt === "number" && Number.isFinite(run.startedAt) ? run.startedAt : undefined;
      return { state: terminal ? "terminal" : "running", costUsd, ...(startedAt !== undefined ? { startedAt } : {}) };
    } catch (error) {
      return { state: "unknown", detail: { error: error instanceof Error ? error.message : String(error) } };
    }
  }

  /** Poll tracked v2 runs and settle any that have finished. */
  async sweepV2Runs(
    v2BaseUrl: string,
    v2ApiKey: string,
    fetcher: typeof fetch = this.options.camelRun.fetch ?? fetch,
    limit = 30,
    now = Date.now(),
  ): Promise<number> {
    const { rows } = await this.options.db.query<TrackedV2Run & { created_at: Date }>(
      "select run_id, agent_id, end_user, bucket, created_at from end_user_v2_runs order by last_checked_at asc nulls first, created_at asc limit $1",
      [limit],
    );
    let settled = 0;
    const checkedAt = new Date(now);
    const runtime = { baseUrl: v2BaseUrl, apiKey: v2ApiKey, fetcher };
    for (const row of rows) {
      try {
        const run = await this.readV2Run(runtime, row, 10_000);
        const ageMs = now - new Date(row.created_at).getTime();
        if (run.state === "missing") {
          await this.options.db.query("delete from end_user_v2_runs where run_id = $1", [row.run_id]);
          settled++;
        } else if (run.state === "terminal") {
          await this.settleV2Run(row.run_id, row.end_user, row.bucket, run.costUsd, row.agent_id, run.startedAt);
          settled++;
        } else if (run.state === "running") {
          if (ageMs > V2_RUN_MAX_RUNNING_MS) {
            // Zombie run still nonterminal past 7 days: settle accrued spend so it cannot hold credit or linger forever.
            await this.settleV2Run(row.run_id, row.end_user, row.bucket, run.costUsd, row.agent_id, run.startedAt);
            settled++;
            await opsEvent(this.options.db, "v2_run_abandoned", row.end_user, {
              runId: row.run_id, agentId: row.agent_id, bucket: row.bucket, ageMs, state: "running", costUsd: run.costUsd,
            }).catch(() => {});
            console.error(JSON.stringify({ type: "local_credit_v2_run_stale_settled", owner: row.end_user, run: row.run_id, agent: row.agent_id, ageMs, costUsd: run.costUsd }));
          } else {
            // Keep polling active runs until terminal/missing (never settle prematurely under final `v2run:<id>` key)
            // while advancing `last_checked_at` so long-running jobs cannot wedge newer runs behind them.
            await this.options.db.query("update end_user_v2_runs set last_checked_at = $2 where run_id = $1", [row.run_id, checkedAt]);
          }
        } else if (run.state === "unknown" && ageMs > V2_RUN_MAX_UNKNOWN_MS) {
          // Quarantine/drop persistently unreadable runs past 7 days so they cannot linger forever.
          await this.options.db.query("delete from end_user_v2_runs where run_id = $1", [row.run_id]);
          await opsEvent(this.options.db, "v2_run_abandoned", row.end_user, {
            runId: row.run_id, agentId: row.agent_id, bucket: row.bucket, ageMs, ...run.detail,
          });
          console.error(JSON.stringify({ type: "local_credit_v2_run_abandoned", owner: row.end_user, run: row.run_id, agent: row.agent_id, ageMs, ...run.detail }));
        } else {
          await this.options.db.query("update end_user_v2_runs set last_checked_at = $2 where run_id = $1", [row.run_id, checkedAt]);
        }
      } catch {
        // Rotate past failing rows so one broken settle cannot starve newer runs; retry on a later sweep tick.
        await this.options.db.query("update end_user_v2_runs set last_checked_at = $2 where run_id = $1", [row.run_id, checkedAt]).catch(() => {});
      }
    }
    return settled;
  }

  /**
   * What sweepV2Runs would do now, with the same reads (the tracked rows through `db`, each run from camelRun) and no
   * write: the runs it would settle and what they would debit (`settleUsd`: their cost as `debit` bills it, the GPT
   * multiplier applied; `cutoffFree`: terminal runs from before V2_RUN_BILLING_CUTOFF_MS, cleared at no charge), the
   * missing and stale ones it would clear, those still running, and the reads that failed.
   */
  async previewV2Runs(db: Db, v2BaseUrl: string, v2ApiKey: string, fetcher: typeof fetch, limit = 30, now = Date.now()) {
    const { rows: [{ tracked }] } = await db.query<{ tracked: number }>("select count(*)::int as tracked from end_user_v2_runs");
    const { rows } = await db.query<TrackedV2Run & { created_at: Date }>(
      "select run_id, agent_id, end_user, bucket, created_at from end_user_v2_runs order by last_checked_at asc nulls first, created_at asc limit $1",
      [limit],
    );
    const counts = { tracked, read: rows.length, wouldSettle: 0, settleUsd: 0, rawUsd: 0, cutoffFree: 0, missing: 0, stale: 0, running: 0, unknown: 0 };
    const runtime = { baseUrl: v2BaseUrl, apiKey: v2ApiKey, fetcher };
    for (const row of rows) {
      const run = await this.readV2Run(runtime, row, 5_000);
      if (run.state === "missing") counts.missing++;
      else if (run.state === "unknown") counts.unknown++;
      else if (run.state === "running") {
        if (now - new Date(row.created_at).getTime() > V2_RUN_MAX_RUNNING_MS) {
          counts.stale++;
          const predatesCutoff = run.startedAt !== undefined && Number.isFinite(run.startedAt) && run.startedAt > 0 && run.startedAt < V2_RUN_BILLING_CUTOFF_MS;
          if (!predatesCutoff && run.costUsd > 0) { counts.rawUsd += run.costUsd; counts.settleUsd += this.scaleGptCost(run.costUsd); }
        } else counts.running++;
      } else {
        counts.wouldSettle++;
        const predatesCutoff = run.startedAt !== undefined && Number.isFinite(run.startedAt) && run.startedAt > 0 && run.startedAt < V2_RUN_BILLING_CUTOFF_MS;
        if (predatesCutoff) counts.cutoffFree++;
        else if (run.costUsd > 0) { counts.rawUsd += run.costUsd; counts.settleUsd += this.scaleGptCost(run.costUsd); }
      }
    }
    counts.settleUsd = Math.round(counts.settleUsd * 1e6) / 1e6;
    counts.rawUsd = Math.round(counts.rawUsd * 1e6) / 1e6;
    return counts;
  }

  /** Expire due lots in local credits. */
  async expireDue(limit = 100, now = Date.now()): Promise<number> {
    return this.local.expireDue(limit, now);
  }

  /** What expireDue would do now, reading through `db` and writing nothing (LocalEndUserCredits.previewExpireDue). */
  previewExpireDue(db: Db, limit = 100, now = Date.now()) {
    return this.local.previewExpireDue(db, limit, now);
  }

  /**
   * Add credit (a purchase), once per key: the same key again posts nothing and answers its first entry. With
   * `expiresAt` (epoch ms), a lot that expires then (a Plus month): spent after the day's free AI and before credit that never expires, and what is
   * left of it then leaves the balance (an `expiry` entry).
   */
  async grant(owner: string, input: EntryInput & { expiresAt?: number; now?: number }, sqlOrNow?: Sql | number): Promise<Posted> {
    const sql = typeof sqlOrNow === "number" ? undefined : sqlOrNow;
    const now = typeof sqlOrNow === "number" ? sqlOrNow : input.now;
    const posted = await this.local.post(owner, { kind: "grant", ...input, ...(now !== undefined ? { now } : {}) }, sql) as unknown as Posted;
    if (this.isMonthlyCovered(owner) && (input.key.startsWith("discord-plan:") || input.key.startsWith("stripe-plan:")
        || input.metadata?.product === "plan" || input.metadata?.product === "pro")) {
      this.#welcomeChecked.delete(owner);
      if (!sql) await this.applyAllowances(owner, new Date(now ?? Date.now())).catch(() => {});
    }
    await creditResumed(sql ?? this.options.db, owner);
    return posted;
  }

  /**
   * Take credits for something camelBots sells other than AI (a month without "Made with camelAI"), once per key: a
   * `spend`, at most the available balance. Short of that it takes nothing and answers what it
   * may take now (`refundable`, as a refund's).
   */
  async spend(owner: string, input: EntryInput): Promise<Posted | { refundable: number }> {
    try {
      return await this.local.post(owner, { kind: "spend", ...input }) as unknown as Posted;
    } catch (error) {
      if (error instanceof LocalCreditError && error.status === 409 && error.code === "INSUFFICIENT_BALANCE") {
        return { refundable: Math.max(0, error.available ?? error.refundable ?? 0) };
      }
      throw error;
    }
  }

  /** Mark part of a person's credit that never expires as a lot that expires (a Plus month granted before lots): no balance moves; once per key. */
  markLot(owner: string, input: { key: string; amount: number; expiresAt: number }) {
    return this.local.markLot(owner, input);
  }

  /** Move a balance by a signed amount, once per key. Checks no balance: a negative one can take it below zero. */
  async adjust(owner: string, input: EndUserEntryInput, sql?: Sql): Promise<Posted> {
    const posted = await this.local.post(owner, { kind: "adjustment", ...input }, sql) as unknown as Posted;
    if (input.amount > 0) await creditResumed(sql ?? this.options.db, owner);
    return posted;
  }

  /**
   * Take credit back, once per key: at most the available balance. Short of that takes nothing
   * (409 INSUFFICIENT_BALANCE) and this answers what it may take now (`refundable`).
   */
  async refund(owner: string, input: EntryInput & { lot?: string }, sql?: Sql): Promise<Posted | { refundable: number }> {
    try {
      return await this.local.post(owner, { kind: "refund", ...input }, sql) as unknown as Posted;
    } catch (error) {
      if (error instanceof LocalCreditError && error.status === 409 && error.code === "INSUFFICIENT_BALANCE") {
        return { refundable: Math.max(0, error.available ?? error.refundable ?? 0) };
      }
      throw error;
    }
  }
}

/**
 * Allowance and paid spend in the same USD units, after any GPT discount and before the paid markup. The allowance's
 * spend is kept before the markup but the balance's at cost +75% (CREDIT_MARKUP_BPS): added as they come, a day with
 * paid spend would read 75% too high.
 */
export const spentUsdOf = (freeRaw: number, paidCharged: number) =>
  usdOf(freeRaw + paidCharged * 10_000 / (10_000 + CREDIT_MARKUP_BPS));

/** What a bucket spent today, in those units. */
export function bucketSpent(user: EndUser, bucket: string): number {
  const day = user.today.buckets.find(entry => entry.bucket === bucket);
  return day ? spentUsdOf(day.allowanceSpent, day.paidSpent) : 0;
}

/** A bucket's allowance today, in USD. */
export function bucketAllowance(user: EndUser, bucket: string): number | null {
  const day = user.today.buckets.find(entry => entry.bucket === bucket);
  return day ? usdOf(day.allowance) : null;
}

/** Whether a person has nothing left for `bucket` now: no allowance left today, and nothing paid spend may take. */
export function exhausted(user: EndUser, bucket: string): boolean {
  const day = user.today.buckets.find(entry => entry.bucket === bucket);
  return !!day && day.allowanceLeft <= 0 && user.available <= 0;
}

/** Whether a person's free allowance for `bucket` is nearly gone (under `underUsd`, not yet none), with no paid credit behind it. */
export function freeRunningLow(user: EndUser, bucket: string, underUsd: number): boolean {
  const day = user.today.buckets.find(entry => entry.bucket === bucket);
  return !!day && day.allowanceLeft > 0 && day.allowanceLeft < microUsd(underUsd) && user.balance <= 0;
}

/** A bot's end user and bucket (its owner's, as app_bots has it). */
export async function botCredit(db: pg.Pool, bot: string): Promise<Credit> {
  return (await botCreditNow(db, bot)).credit;
}

/**
 * A bot's credit as a call starts: its end user and bucket, and whether it is out (bot_credit_out): camelRun refused it
 * for credit today and its owner's credit hasn't changed since. `since` is when the call began, for `noteCreditRefusal`.
 */
export async function botCreditNow(db: pg.Pool, bot: string, now = Date.now()): Promise<{ credit: Credit; out: boolean; since: number }> {
  const { rows: [row] } = await db.query(`
    select (select owner from app_bots where bot = $1) as owner,
      exists(select 1 from bot_credit_out where bot = $1 and day = $2::date) as out`, [bot, utcDay(now)]);
  return { credit: { subject: botSubject(bot, row?.owner), bucket: botBucket(bot) }, out: row?.out === true, since: now };
}

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/** How long before a call began a change of its owner's credit may still be unseen by camelRun's answer: the node's and the database's clocks drift. */
const RESUME_SKEW_MS = 1_000;

/**
 * After camelRun refused a bot's call for credit (a 402 END_USER_CREDIT, or a run it stopped), mark the bot out for the
 * UTC day the call began: until then, or until its owner's credit changes (`creditResumed`), its AI calls are refused
 * here with the same words rather than each asking camelRun again (one bot retrying a refused image made thousands of
 * refusals). Only when nothing at all is left of the bot's own bucket: "too little credit left" for one call may still
 * leave room for a smaller one, and a balance above zero (camelRun's words say it: "their balance is $1.20") was only
 * held by calls in flight, which give back what they don't spend. Never when the owner's credit changed after the call
 * began.
 */
export async function noteCreditRefusal(db: pg.Pool, bot: string, since: number, error: unknown): Promise<void> {
  const refused = (error instanceof LocalCreditError && error.status === 402 && error.code === "END_USER_CREDIT"
    ? { bucket: error.bucket, endUser: error.endUser, reason: error.reason, message: error.message }
    : endUserCredit(error)) as { bucket?: string; endUser?: string; reason?: string; message?: string } | undefined;
  if (!refused || (refused.bucket !== undefined && refused.bucket !== botBucket(bot))) return;
  if ((refused.reason ?? "balance") === "balance") {
    if (!/is out of credit/.test(refused.message ?? "")) return;
    const balance = /their balance is (-?)\$([\d,]+(?:\.\d+)?)/.exec(refused.message ?? "");
    if (!balance || (balance[1] !== "-" && Number(balance[2]!.replace(/,/g, "")) > 0)) return;
  }
  try {
    const { rowCount } = await db.query(`
      with payer as (select coalesce((select owner from app_bots where bot = $1 for share), 'bot:' || $1) as subject)
      insert into bot_credit_out (bot, subject, day) select $1, payer.subject, $3::date from payer
      where ($2::text is null or payer.subject = $2)
        ${await hasTransferSchema(db) ? "and not exists (select 1 from bot_transfers t where t.bot = $1 and t.outcome = 'accepted' and t.ended_at >= $4)" : ""}
        and not exists (select 1 from credit_resumed r where r.subject in ('*', payer.subject) and r.at >= $4)
      on conflict (bot) do update set subject = excluded.subject, day = excluded.day, at = now()`,
    [bot, refused.endUser ?? null, utcDay(since), new Date(since - RESUME_SKEW_MS)]);
    if (rowCount) console.log(JSON.stringify({ type: "bot_credit_out", bot, day: utcDay(since) }));
  } catch (failure) {
    console.error(JSON.stringify({ type: "bot_credit_out_failed", bot, error: (failure as Error).message }));
  }
}

/**
 * A person's credit changed (`subject`; `*`: everyone's, as the tenant's allowances may have): their bots marked out
 * may spend again, and a refusal of a call begun before now marks none.
 */
export async function creditResumed(db: pg.Pool | Sql, subject: string): Promise<void> {
  await db.query("insert into credit_resumed (subject, at) values ($1, now()) on conflict (subject) do update set at = now()", [subject]);
  if (subject === "*") await db.query("delete from bot_credit_out");
  else await db.query("delete from bot_credit_out where subject = $1", [subject]);
}
