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
 * Each agent's bucket is set as it is made (and on its update), never only per message: camelRun starts runs of its own
 * (a queued run, a sub-agent's or worker's result, an answered card), which spend from the agent's bucket.
 * scripts/credits-backfill-buckets.ts sets it on agents made before. And `default`, the bucket of an agent none was set
 * for, gets a person's camel-builder day too (DEFAULT_BUCKET's allowance): an agent missed degrades (a day's worth,
 * its own pool) rather than refused outright, as camel-builder's replies were on 2026-10-16. The trade-off: such an
 * agent's work is bounded by that, not its own bucket's (a bot's $1), and a missed bucket is quieter (the ledger's
 * `default` entries show it).
 *
 * Unset, none of this runs and the tenant's settings are left alone (other environments share the tenant). Set to
 * `off`, a node that starts turns the tenant's metering off if it was on: the rollback.
 *
 * Staged (END_USER_CREDITS_OWNERS, src/app/staged.ts; docs/operations/staged-rollouts.md): `on` for those owners only.
 * camel-bots names a subject and bucket only for their bots, builders and previews (`covers`), and keeps everyone
 * else's budgets itself, as with credits off. camelRun meters by tenant, though, and every agent acts for its owner
 * (its subject), so everyone's agents are still metered: an agent no bucket was set for spends from `default`, which
 * the tenant gives STAGED_DEFAULT_USD a day while staged (camel-bots' own limits are what bound them), and each covered
 * owner a person's camel-builder day, as everyone once it is on for all. Their agents' runs see exactly what everyone's will.
 */
import type pg from "pg";
import { Agents, type EndUser, type EndUsers } from "@camelai/run";
import { CamelRun, type CamelRunConfig } from "./camelrun.ts";
import { TRIAGE_BUCKET } from "../ops/triage-agent.ts";
import { OwnerAllowlist } from "./staged.ts";

export const BUILDER_BUCKET = "builder";
/** The bucket of an agent no bucket was set for (camelRun's default). */
export const DEFAULT_BUCKET = "default";
/** While staged, everyone's allowance in DEFAULT_BUCKET a day: the agents of owners not covered spend from it. */
export const STAGED_DEFAULT_USD = 1_000;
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
  /** END_USER_CREDITS_OWNERS: whose bots, builders and previews name their credit; everyone's by default. */
  owners?: OwnerAllowlist;
  /**
   * Owners a staged rollout gave no `default` (the team's): with credits for everyone, configure gives them the
   * safety net again, so their agents' runs that name no bucket are bounded rather than refused.
   */
  formerlyCovered?: readonly string[];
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

  get owners(): OwnerAllowlist { return this.options.owners ?? OwnerAllowlist.everyone; }

  /** Whether camelRun keeps this owner's budgets: everyone's, unless staged (END_USER_CREDITS_OWNERS). */
  covers(owner: string | null | undefined): boolean { return this.owners.covers(owner); }

  /** These credits when they cover `owner`, else undefined: for code that did `credits ? … : …`. */
  for(owner: string | null | undefined): EndUserCredits | undefined { return this.covers(owner) ? this : undefined; }

  /**
   * The tenant's allowances, by bucket: today's free amounts, and none for any other bucket. `default` (an agent no
   * bucket was set for): a person's camel-builder day (defaultUsd); while staged, STAGED_DEFAULT_USD, of which covered
   * owners have that day (configure).
   */
  allowances(): Record<string, number> {
    const { builderDailyUsd, botDailyUsd, triageDailyUsd } = this.options;
    return {
      [BUILDER_BUCKET]: microUsd(builderDailyUsd), "bot:*": microUsd(botDailyUsd), [TRIAGE_BUCKET]: microUsd(triageDailyUsd),
      [DEFAULT_BUCKET]: microUsd(this.owners.all ? this.defaultUsd : STAGED_DEFAULT_USD), "*": 0,
    };
  }

  /** What an agent no bucket was set for may spend a day (DEFAULT_BUCKET): a person's camel-builder day. */
  get defaultUsd(): number { return this.options.builderDailyUsd; }

  /**
   * Turn metering on with the allowances (PUT /v1/end-user-settings; markup, daily limit and low balance left as they
   * are), then give each person the team gave their own bots' budget (users.ai_daily_usd) that allowance for every bot.
   * Every node does it as it starts: the same settings again change nothing.
   */
  async configure(): Promise<void> {
    await this.endUsers.configure({ enabled: true, allowances: this.allowances() });
    const { rows } = await this.options.db.query("select id, ai_daily_usd from users where ai_daily_usd is not null order by id");
    for (const row of rows) await this.setBotAllowance(row.id, Number(row.ai_daily_usd));
    // Staged: the covered owners' agents spend from `default` what everyone's will.
    for (const owner of this.owners.owners ?? []) {
      await this.endUsers.update(owner, { allowances: { [DEFAULT_BUCKET]: microUsd(this.defaultUsd) } });
    }
    // For everyone: the owners a staged rollout gave no `default` get the safety net back.
    if (this.owners.all) {
      for (const owner of this.options.formerlyCovered ?? []) {
        await this.endUsers.update(owner, { allowances: { [DEFAULT_BUCKET]: microUsd(this.defaultUsd) } });
      }
    }
    console.log(JSON.stringify({ type: "end_user_credits_configured", allowances: this.allowances(), own: rows.length, owners: this.owners.describe() }));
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
 * preview's (named `<bot>/preview/…`) "builder"; the triage agent (`camel-triage…`) its own. Null for anything else,
 * and for a sub-agent, which spends from its parent's run's bucket. Every environment's (they share the tenant): the
 * bucket is the same in each.
 */
export function bucketOfAgent(agent: ListedAgent): { kind: "builder" | "worker" | "bot" | "preview" | "triage"; bucket: string } | null {
  const { key, name } = agent;
  if (!key || agent.parentAgentId) return null;
  if (key.startsWith("camel-builder-")) return { kind: "builder", bucket: BUILDER_BUCKET };
  if (key.startsWith("bot-worker-")) return { kind: "worker", bucket: BUILDER_BUCKET };
  if (key === "camel-triage" || key.startsWith("camel-triage-")) return { kind: "triage", bucket: TRIAGE_BUCKET };
  const bot = /^cb-(.+)-[0-9a-f]{32}$/.exec(key)?.[1];
  if (!bot) return null;
  // Previews' agents are named `<bot>/preview/<agent>/<key>`, bots' own `<bot>/<agent>/<key>` (src/app/agents.ts).
  if (name?.startsWith(`${bot}/preview/`)) return { kind: "preview", bucket: BUILDER_BUCKET };
  return { kind: "bot", bucket: botBucket(bot) };
}

/**
 * END_USER_CREDITS=off: the tenant's metering turned off when it is on, the rollback of `on` (unset leaves it alone).
 * Allowances and people's own are kept for the next time. Never throws: a failure is logged.
 */
export async function disableEndUserCredits(endUsers: EndUsers): Promise<void> {
  try {
    const settings = await endUsers.settings();
    if (!settings.enabled) return;
    await endUsers.configure({ enabled: false });
    console.log(JSON.stringify({ type: "end_user_credits_disabled" }));
  } catch (error) {
    // A camelRun without end-user credits (a test's fake, say): nothing to turn off.
    if ((error as { status?: number }).status === 404) return;
    console.error(JSON.stringify({ type: "end_user_credits_disable_failed", status: (error as { status?: number }).status ?? null, error: (error as Error).message }));
  }
}
