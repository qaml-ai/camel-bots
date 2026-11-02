/**
 * camelRun's end-user credits (camelRun's docs/guides/end-user-credits.md), on for everyone. camelRun keeps each
 * person's daily allowance per bucket, holds credit before every model call, and refuses work (402 END_USER_CREDIT) or
 * stops a run (code end_user_credit) at the line: the bots' daily budgets and camel-builder's are camelRun's, and
 * camel-bots keeps no budget of its own (bot_ai_spend and builder_preview_spend are only the dashboard's records).
 *
 * A person is the end user: the subject of their agents and calls. Each bot's AI (ctx.ai, its agents, transcription,
 * images) spends from its own bucket, `bot:<id>`; camel-builder's turns, its workers, its drawings and its previews' AI
 * from `builder`. The allowances are the free amounts a UTC day: `builder` BUILDER_DAILY_USD (50 in code), every
 * `bot:*` AI_DAILY_USD (1 in code), both 1 in production's app_env since paid credits launched (50 and 5 before); the
 * separate `decide:*` allowance is DECIDE_DAILY_USD ($0.25 by default), then decisions use the normal bot wallet; the
 * triage agent's its own cap, and nothing for any other bucket, so work sent with the wrong bucket is refused rather
 * than free.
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
import { transaction, type Sql } from "../db.ts";
import { creatorActiveSql, dailyAllowanceSql } from "./creator-sql.ts";
import { createHash } from "node:crypto";
import type pg from "pg";
import { AgentError, Agents, endUserCredit, type EndUser, type EndUserEntryInput, type EndUserLedgerEntry, type EndUsers } from "@camelai/run";
import { CamelRun, type CamelRunConfig } from "./camelrun.ts";
import { TRIAGE_BUCKET } from "../ops/triage-agent.ts";
import { HEAL_BUCKET, HEAL_LIMITS } from "../ops/heal-verdict.ts";
import { CREDIT_MARKUP_BPS } from "./credit-skus.ts";

export const BUILDER_BUCKET = "builder";
export const botBucket = (bot: string) => `bot:${bot}`;
/** Bot ids allow 128 letters, digits, _ and -; camelRun buckets allow 100 characters. The colon prevents aliasing a bot id. */
export const decideBucket = (bot: string) => bot.length <= 93 ? `decide:${bot}` : `decide:sha256:${createHash("sha256").update(bot).digest("hex")}`;

// The highest limit camelRun takes ($1,000,000 charged), in effect none; each bucket needs its own or `*`'s 0 applies.
const NO_PAID_LIMIT = 1_000_000_000_000;

export const microUsd = (usd: number) => Math.round(usd * 1e6);
const usdOf = (micro: number) => Math.round(micro) / 1e6;

/** Who pays for a call, as camelRun takes it: the end user (`subject`) and their bucket. */
export interface Credit { subject: string; bucket: string }

/** A bot's end user: its owner, or (a bot nobody owns) the bot itself, as its agents' subject says (src/app/agents.ts). */
export const botSubject = (bot: string, owner: string | null | undefined) => owner ?? `bot:${bot}`;

/** Whether camelRun refused work for its end user's credit: a 402 END_USER_CREDIT (a run, a call, a prompt). */
export const creditRefused = (error: unknown) => endUserCredit(error) !== undefined;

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

export interface CreditsOptions {
  db: pg.Pool;
  camelRun: CamelRunConfig;
  /** Each person's camel-builder allowance per UTC day (BUILDER_DAILY_USD). */
  builderDailyUsd: number;
  /** Each bot's AI allowance per UTC day (AI_DAILY_USD), but for owners the team gave their own (users.ai_daily_usd). */
  botDailyUsd: number;
  /** Each bot's ctx.decide allowance per UTC day (DECIDE_DAILY_USD), independent of owner overrides. Default $0.25. */
  decideDailyUsd?: number;
  /** The triage agent's (TRIAGE_DAILY_USD). */
  triageDailyUsd: number;
  /** Paid credits are on (CREDIT_SKUS set): configure sends their markup and limits too. */
  paid?: boolean;
  /** Leave creator overrides alone outside the rollout, including at startup. */
  creatorCovered?: (owner: string) => boolean;
}

/** A ledger entry posted: the first time, or its key's first entry again (`replayed`). */
export interface Posted { entry: EndUserLedgerEntry; replayed: boolean }

export class EndUserCredits {
  readonly options: CreditsOptions;
  readonly camelRun: CamelRun;
  readonly endUsers: EndUsers;
  constructor(options: CreditsOptions) {
    this.options = options;
    this.camelRun = new CamelRun(options.camelRun);
    this.endUsers = new Agents(options.camelRun).endUsers;
  }

  /** The tenant's allowances, by bucket: today's free amounts, and none for any other bucket. */
  allowances(): Record<string, number> {
    const { builderDailyUsd, botDailyUsd, decideDailyUsd = 0.25, triageDailyUsd } = this.options;
    return { [BUILDER_BUCKET]: microUsd(builderDailyUsd), "bot:*": microUsd(botDailyUsd), "decide:*": microUsd(decideDailyUsd), [TRIAGE_BUCKET]: microUsd(triageDailyUsd), [HEAL_BUCKET]: microUsd(HEAL_LIMITS.dailyUsd), "*": 0 };
  }

  /**
   * Paid credits' settings (docs/paid-credits.md): paid spend at cost +75%, with no daily limit, only for camel-builder
   * and bots (every other bucket 0). Send dailyLimit null to clear the old 500-credit limit when nodes start.
   */
  paidSettings() {
    return { markupBps: CREDIT_MARKUP_BPS, dailyLimit: null, bucketLimits: { "*": 0, [BUILDER_BUCKET]: NO_PAID_LIMIT, "bot:*": NO_PAID_LIMIT, "decide:*": 0 } };
  }

  /**
   * Metering on with the allowances (PUT /v1/end-user-settings), then each person the team gave their own bots' budget
   * (users.ai_daily_usd), plus creators whose allowances are on, their effective allowances. With `paid`, paid credits' markup, daily limit and bucket limits
   * too; without, those and the low balance are left as they are. Every node does it as it starts: the same settings
   * again change nothing. A tenant whose metering an operator turned off (off, and set before: the rollback) is left
   * off, its allowances still brought up to date, and says so (`paused`).
   */
  async configure(paid = this.options.paid === true): Promise<{ paused: boolean }> {
    const settings = await this.endUsers.settings();
    const paused = !settings.enabled && settings.updatedAt !== null;
    await this.endUsers.configure({ ...(paused ? {} : { enabled: true }), allowances: this.allowances(), ...(paid ? this.paidSettings() : {}) });
    const { rows } = await this.options.db.query("select id, exists(select 1 from creators c where c.user_id=users.id) as creator from users where ai_daily_usd is not null or exists(select 1 from creators c where c.user_id=users.id and c.limits_on) order by id");
    for (const row of rows) {
      if (row.creator && this.options.creatorCovered?.(row.id) === false) continue;
      await this.applyAllowances(row.id);
    }
    if (paused) console.error(JSON.stringify({ type: "end_user_credits_paused", reason: "the tenant's metering is off (PUT /v1/end-user-settings): no daily budgets hold" }));
    console.log(JSON.stringify({ type: "end_user_credits_configured", allowances: this.allowances(), own: rows.length, paused, ...(paid ? { paid: this.paidSettings() } : {}) }));
    return { paused };
  }

  /** Commit the retry mark first: camelRun may apply an update whose answer is lost. */
  async applyAllowances(owner: string, now = new Date(), change?: (sql: Sql) => Promise<void>): Promise<void> {
    await this.options.db.query("update creators set limits_dirty=true where user_id=$1", [owner]);
    await transaction(this.options.db, async sql => {
      await sql.query("select id from users where id=$1 for no key update", [owner]);
      await sql.query("select user_id from creators where user_id=$1 for update", [owner]);
      await change?.(sql);
      const { builderDailyUsd, botDailyUsd } = this.options;
      const { rows: [row] } = await sql.query(`select
        ${dailyAllowanceSql("u", "$2", "builder", "$4")} as builder,
        ${dailyAllowanceSql("u", "$3", "bot", "$4")} as bot,
        ${creatorActiveSql("u.id", "$4")} as active from users u where u.id=$1`, [owner, builderDailyUsd, botDailyUsd, now]);
      if (!row) return;
      await this.endUsers.update(owner, { allowances: {
        [BUILDER_BUCKET]: Number(row.builder) !== builderDailyUsd ? microUsd(Number(row.builder)) : null,
        "bot:*": Number(row.bot) !== botDailyUsd ? microUsd(Number(row.bot)) : null,
      } });
      await sql.query("update creators set limits_on=$2, limits_dirty=false where user_id=$1", [owner, row.active]);
    });
  }

  /** A person's credit now, with today's spend of each of `buckets`. */
  today(owner: string, buckets: string[], signal?: AbortSignal): Promise<EndUser> {
    return this.camelRun.endUser(owner, buckets, signal ?? AbortSignal.timeout(15_000));
  }

  /** A page of a person's ledger, newest first. */
  ledger(owner: string, options: { limit?: number; before?: number } = {}) {
    return this.endUsers.ledger(owner, options);
  }

  /** A person as they stand: balance, what calls in flight hold of it, today's spend (the SDK's, which retries). */
  get(owner: string, buckets: string[] = []): Promise<EndUser> {
    return this.endUsers.get(owner, { buckets });
  }

  /** A person's UTC days, newest first, a page at a time (`next` as `to`): what each bucket spent, free and paid, and what entries moved. */
  days(owner: string, options: { from?: string; to?: string; limit?: number } = {}) {
    return this.endUsers.days(owner, options);
  }

  /** Add credit (a purchase), once per key: the same key again posts nothing and answers its first entry. */
  grant(owner: string, input: EndUserEntryInput): Promise<Posted> {
    return this.endUsers.grant(owner, input);
  }

  /** Move a balance by a signed amount, once per key. camelRun checks no balance: a negative one can take it below zero. */
  adjust(owner: string, input: EndUserEntryInput): Promise<Posted> {
    return this.endUsers.adjust(owner, input);
  }

  /**
   * Take credit back, once per key: at most the balance calls in flight don't hold. Short of that camelRun takes nothing
   * (409 INSUFFICIENT_BALANCE) and this answers what it may take now (`refundable`). The SDK keeps no `refundable` from
   * that answer, so it is read again: the balance less what is held. A refund is silent for camelRun's low-balance
   * webhooks (camel-bots has none).
   */
  async refund(owner: string, input: EndUserEntryInput): Promise<Posted | { refundable: number }> {
    try {
      return await this.endUsers.refund(owner, input);
    } catch (error) {
      if (!(error instanceof AgentError) || error.status !== 409 || error.code !== "INSUFFICIENT_BALANCE") throw error;
      const given = (error as { refundable?: unknown }).refundable;
      if (typeof given === "number") return { refundable: Math.max(0, given) };
      const user = await this.endUsers.get(owner);
      return { refundable: Math.max(0, user.balance - user.held) };
    }
  }
}

/**
 * What a bucket spent today, in USD at cost: its allowance's spend, and the balance's taken back to cost. camelRun
 * keeps `allowanceSpent` raw but `paidSpent` charged, at cost plus the paid credits' markup (CREDIT_MARKUP_BPS, which
 * paidSettings sends): added as it comes, a day with paid spend would read 75% too high on what it cost us.
 */
export function bucketSpent(user: EndUser, bucket: string): number {
  const day = user.today.buckets.find(entry => entry.bucket === bucket);
  return day ? usdOf(day.allowanceSpent + rawOfCharged(day.paidSpent)) : 0;
}

/** Charged micro-USD (paid spend, at cost plus CREDIT_MARKUP_BPS) as what it cost. */
const rawOfCharged = (charged: number) => charged * 10_000 / (10_000 + CREDIT_MARKUP_BPS);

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
  const { rows } = await db.query("select owner from app_bots where bot = $1", [bot]);
  return { subject: botSubject(bot, rows[0]?.owner), bucket: botBucket(bot) };
}

/** One of the tenant's agents as GET /v1/agents lists it (the fields read here). */
export interface ListedAgent { id: string; key: string | null; name?: string | null; parentAgentId?: string }

/**
 * The bucket camel-bots gives an agent it made, from its key and name (scripts/credits-backfill-buckets.ts): camel-builder
 * (`camel-builder-…`) and its workers (`bot-worker-…`) "builder"; a bot's agent (`cb-<bot>-<32 hex>`) its bot's, but a
 * preview's (named `<bot>/preview/…`) "builder"; the triage agent (`camel-triage…`) and self-healing's workers
 * (`bot-heal-…`) their own. Null for anything else,
 * and for a sub-agent, which spends from its parent's run's bucket. Every environment's (they share the tenant): the
 * bucket is the same in each.
 */
export function bucketOfAgent(agent: ListedAgent): { kind: "builder" | "worker" | "bot" | "preview" | "triage" | "heal"; bucket: string } | null {
  const { key, name } = agent;
  if (!key || agent.parentAgentId) return null;
  if (key.startsWith("camel-builder-")) return { kind: "builder", bucket: BUILDER_BUCKET };
  if (key.startsWith("bot-worker-")) return { kind: "worker", bucket: BUILDER_BUCKET };
  if (key === "camel-triage" || key.startsWith("camel-triage-")) return { kind: "triage", bucket: TRIAGE_BUCKET };
  if (key.startsWith("bot-heal-")) return { kind: "heal", bucket: HEAL_BUCKET };
  const bot = /^cb-(.+)-[0-9a-f]{32}$/.exec(key)?.[1];
  if (!bot) return null;
  // Previews' agents are named `<bot>/preview/<agent>/<key>`, bots' own `<bot>/<agent>/<key>` (src/app/agents.ts).
  if (name?.startsWith(`${bot}/preview/`)) return { kind: "preview", bucket: BUILDER_BUCKET };
  return { kind: "bot", bucket: botBucket(bot) };
}
