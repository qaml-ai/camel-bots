/**
 * camelRun's end-user credits (camelRun's docs/guides/end-user-credits.md), behind END_USER_CREDITS=on. camelRun keeps
 * each person's daily allowance per bucket, holds credit before every model call, and refuses work (402
 * END_USER_CREDIT) or stops a run (code end_user_credit) at the line. That replaces camel-bots' own bookkeeping:
 * camel-builder's daily spend limit (Builder.admit) and the bots' daily budgets (bot_ai_spend, src/app/ai.ts), which
 * are then only kept as the dashboard's records.
 *
 * A person is the end user: the subject of their agents and calls. Each bot's AI (ctx.ai, its agents, transcription,
 * images) spends from its own bucket, `bot:<id>`; camel-builder's turns, its workers, its drawings and its previews' AI
 * from `builder`. The allowances are today's free amounts: `builder` BUILDER_DAILY_USD ($50), every `bot:*`
 * AI_DAILY_USD ($1), the triage agent's its own cap, and nothing for any other bucket, so work sent with the wrong
 * bucket is refused rather than free. Nobody has a paid balance yet.
 *
 * Unset, none of this runs and the tenant's settings are left alone (other environments share the tenant). Set to
 * `off`, a node that starts turns the tenant's metering off if it was on: the rollback.
 */
import type pg from "pg";
import { CamelRun, type CamelRunConfig, type EndUser } from "./camelrun.ts";
import { TRIAGE_BUCKET } from "../ops/triage-agent.ts";

export const BUILDER_BUCKET = "builder";
export const botBucket = (bot: string) => `bot:${bot}`;

export const microUsd = (usd: number) => Math.round(usd * 1e6);
const usdOf = (micro: number) => Math.round(micro) / 1e6;

/** Who pays for a call, as camelRun takes it: the end user (`subject`) and their bucket. */
export interface Credit { subject: string; bucket: string }

/** A bot's end user: its owner, or (a bot nobody owns) the bot itself, as its agents' subject says (src/app/agents.ts). */
export const botSubject = (bot: string, owner: string | null | undefined) => owner ?? `bot:${bot}`;

/** Whether camelRun refused work for its end user's credit: a 402 END_USER_CREDIT (a run, a call, a prompt). */
export const creditRefused = (error: unknown) => {
  const { status, code } = (error ?? {}) as { status?: number; code?: string };
  return status === 402 && code === "END_USER_CREDIT";
};

/** Whether a run ended for its end user's credit (code end_user_credit; stopped spend_limit, limit end_user). */
export const creditStopped = (result: { code?: unknown } | null | undefined) => result?.code === "end_user_credit";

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
  constructor(options: CreditsOptions) {
    this.options = options;
    this.camelRun = new CamelRun(options.camelRun);
  }

  /** The tenant's allowances, by bucket: today's free amounts, and none for any other bucket. */
  allowances(): Record<string, number> {
    const { builderDailyUsd, botDailyUsd, triageDailyUsd } = this.options;
    return { [BUILDER_BUCKET]: microUsd(builderDailyUsd), "bot:*": microUsd(botDailyUsd), [TRIAGE_BUCKET]: microUsd(triageDailyUsd), "*": 0 };
  }

  /**
   * Turn metering on with the allowances (PUT /v1/end-user-settings; markup, daily limit and low balance left as they
   * are), then give each person the team gave their own bots' budget (users.ai_daily_usd) that allowance for every bot.
   * Every node does it as it starts: the same settings again change nothing.
   */
  async configure(): Promise<void> {
    await this.camelRun.configureEndUsers({ enabled: true, allowances: this.allowances() }, AbortSignal.timeout(15_000));
    const { rows } = await this.options.db.query("select id, ai_daily_usd from users where ai_daily_usd is not null order by id");
    for (const row of rows) await this.setBotAllowance(row.id, Number(row.ai_daily_usd));
    console.log(JSON.stringify({ type: "end_user_credits_configured", allowances: this.allowances(), own: rows.length }));
  }

  /** A person's own daily AI allowance for each of their bots (`scripts/ops.ts budget`); null: everyone's again. */
  async setBotAllowance(owner: string, usd: number | null): Promise<void> {
    await this.camelRun.updateEndUser(owner, { allowances: { "bot:*": usd === null ? null : microUsd(usd) } }, AbortSignal.timeout(15_000));
  }

  /** A person's credit now, with today's spend of each of `buckets`. */
  today(owner: string, buckets: string[], signal?: AbortSignal): Promise<EndUser> {
    return this.camelRun.endUser(owner, buckets, signal ?? AbortSignal.timeout(15_000));
  }

  /** A page of a person's ledger, newest first. */
  ledger(owner: string, options: { limit?: number; before?: number } = {}) {
    return this.camelRun.endUserLedger(owner, options, AbortSignal.timeout(15_000));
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

/**
 * END_USER_CREDITS=off: the tenant's metering turned off when it is on, the rollback of `on` (unset leaves it alone).
 * Allowances and people's own are kept for the next time. Never throws: a failure is logged.
 */
export async function disableEndUserCredits(camelRun: CamelRun): Promise<void> {
  try {
    const settings = await camelRun.endUserSettings(AbortSignal.timeout(15_000));
    if (!settings.enabled) return;
    await camelRun.configureEndUsers({ enabled: false }, AbortSignal.timeout(15_000));
    console.log(JSON.stringify({ type: "end_user_credits_disabled" }));
  } catch (error) {
    // A camelRun without end-user credits (a test's fake, say): nothing to turn off.
    if ((error as { status?: number }).status === 404) return;
    console.error(JSON.stringify({ type: "end_user_credits_disable_failed", status: (error as { status?: number }).status ?? null, error: (error as Error).message }));
  }
}
