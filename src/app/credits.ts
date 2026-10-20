/**
 * camelRun's end-user credits (camelRun's docs/guides/end-user-credits.md), on for everyone. camelRun keeps each
 * person's daily allowance per bucket, holds credit before every model call, and refuses work (402 END_USER_CREDIT) or
 * stops a run (code end_user_credit) at the line: the bots' daily budgets and camel-builder's are camelRun's, and
 * camel-bots keeps no budget of its own (bot_ai_spend and builder_preview_spend are only the dashboard's records).
 *
 * A person is the end user: the subject of their agents and calls. Each bot's AI (ctx.ai, its agents, transcription,
 * images) spends from its own bucket, `bot:<id>`; camel-builder's turns, its workers, its drawings and its previews' AI
 * from `builder`. The allowances are today's free amounts: `builder` BUILDER_DAILY_USD ($50), every `bot:*`
 * AI_DAILY_USD ($5), the triage agent's its own cap, and nothing for any other bucket, so work sent with the wrong
 * bucket is refused rather than free. Nobody has a paid balance yet.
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
import type pg from "pg";
import { Agents, endUserCredit, type EndUser, type EndUsers } from "@camelai/run";
import { CamelRun, type CamelRunConfig } from "./camelrun.ts";
import { TRIAGE_BUCKET } from "../ops/triage-agent.ts";
import { HEAL_BUCKET, HEAL_LIMITS } from "../ops/heal-verdict.ts";

export const BUILDER_BUCKET = "builder";
export const botBucket = (bot: string) => `bot:${bot}`;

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
 * Why camelRun refused a queued run as it came to start it, from its record's outcome.error (camelRun gives words only,
 * no code, for a run refused there): `budget` for its end user's credit (402 END_USER_CREDIT's words) or the agent's own
 * spend limit, `service` for the tenant's monthly cap, else null (a failure). A budget's refusal is the bot's day used
 * up, not a fault: never "Something went wrong", never the platform's agent_turns alarm.
 */
export function refusedAtStart(error: unknown): "budget" | "service" | null {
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
  /** The triage agent's (TRIAGE_DAILY_USD). */
  triageDailyUsd: number;
}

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
    const { builderDailyUsd, botDailyUsd, triageDailyUsd } = this.options;
    return { [BUILDER_BUCKET]: microUsd(builderDailyUsd), "bot:*": microUsd(botDailyUsd), [TRIAGE_BUCKET]: microUsd(triageDailyUsd), [HEAL_BUCKET]: microUsd(HEAL_LIMITS.dailyUsd), "*": 0 };
  }

  /**
   * Metering on with the allowances (PUT /v1/end-user-settings; markup, daily limit and low balance left as they are),
   * then each person the team gave their own bots' budget (users.ai_daily_usd) that allowance for every bot. Every node
   * does it as it starts: the same settings again change nothing. A tenant whose metering an operator turned off (off,
   * and set before: the rollback) is left off, its allowances still brought up to date, and says so (`paused`).
   */
  async configure(): Promise<{ paused: boolean }> {
    const settings = await this.endUsers.settings();
    const paused = !settings.enabled && settings.updatedAt !== null;
    await this.endUsers.configure({ ...(paused ? {} : { enabled: true }), allowances: this.allowances() });
    const { rows } = await this.options.db.query("select id, ai_daily_usd from users where ai_daily_usd is not null order by id");
    for (const row of rows) await this.setBotAllowance(row.id, Number(row.ai_daily_usd));
    if (paused) console.error(JSON.stringify({ type: "end_user_credits_paused", reason: "the tenant's metering is off (PUT /v1/end-user-settings): no daily budgets hold" }));
    console.log(JSON.stringify({ type: "end_user_credits_configured", allowances: this.allowances(), own: rows.length, paused }));
    return { paused };
  }

  /** A person's own daily AI allowance for each of their bots (`scripts/ops.ts budget`); null: everyone's again. */
  async setBotAllowance(owner: string, usd: number | null): Promise<void> {
    await this.endUsers.update(owner, { allowances: { "bot:*": usd === null ? null : microUsd(usd) } });
  }

  /** A person's credit now, with today's spend of each of `buckets`. */
  today(owner: string, buckets: string[], signal?: AbortSignal): Promise<EndUser> {
    return this.camelRun.endUser(owner, buckets, signal ?? AbortSignal.timeout(15_000));
  }

  /** A page of a person's ledger, newest first. */
  ledger(owner: string, options: { limit?: number; before?: number } = {}) {
    return this.endUsers.ledger(owner, options);
  }
}

/** What a bucket spent today, in USD: its allowance's and the balance's (raw cost; there is no markup). */
export function bucketSpent(user: EndUser, bucket: string): number {
  const day = user.today.buckets.find(entry => entry.bucket === bucket);
  return day ? usdOf(day.allowanceSpent + day.paidSpent) : 0;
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
