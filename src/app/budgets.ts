import type pg from "pg";
import { transaction } from "../db.ts";
import { opsEvent } from "../ops/events.ts";

/**
 * Bots' daily AI budgets (docs/agents.md, "Limits and billing"): what `ctx.ai`, `ctx.transcribe`, `ctx.images` and
 * agent turns spend per UTC day, held in Postgres (bot_ai_spend), never in camelRun: each run and turn is given what
 * is left as its own spendLimit, so a budget raised mid-day lets the bot go on at its next call. Each bot has the
 * default budget until its owner sets its own, up to `maxUsd`; and an owner's bots together stop at `ownerMaxUsd`.
 */
export interface BudgetLimits {
  /** A bot's budget until its owner sets one (AI_DAILY_USD). */
  defaultUsd: number;
  /** The most an owner may set a bot's budget to (BOT_AI_BUDGET_MAX_USD). */
  maxUsd: number;
  /** The most an owner's bots spend in a day together, whatever their budgets (OWNER_AI_DAILY_MAX_USD). */
  ownerMaxUsd: number;
}

export const BUDGET_LIMITS: Readonly<BudgetLimits> = Object.freeze({ defaultUsd: 1, maxUsd: 5, ownerMaxUsd: 20 });

/** What a bot is told once its day's budget is used, and once its owner's bots together have used theirs. */
export const dailyLimit = (usd: number) => `This bot has used today's AI budget ($${usd}); it resets at midnight UTC`;
export const ownerLimit = (usd: number) => `This bot's owner has used today's AI budget for all their bots ($${usd}); it resets at midnight UTC`;

/** A bot's budget today (UTC). */
export interface BotBudget {
  bot: string;
  /** Its owner's id: null for a bot no one owns (no owner ceiling then). */
  owner: string | null;
  /** Its daily budget, and whether that is the default (its owner never set one). */
  limitUsd: number;
  isDefault: boolean;
  /** What it spent today. */
  usedUsd: number;
  /** What it may spend before today ends: the least of what its budget and its owner's ceiling leave. */
  leftUsd: number;
  /** The owner's bots together today, against the ceiling. */
  ownerUsedUsd: number;
  ownerMaxUsd: number;
  defaultUsd: number;
  maxUsd: number;
  /** Whether the ceiling, not the bot's own budget, is what stops it first. */
  ownerLimited: boolean;
  /** When a call was first refused or stopped today for its budget (or the ceiling), if one was. */
  limitedAt: Date | null;
  /** The next midnight UTC. */
  resetsAt: Date;
  /** What a call refused for the budget says. */
  stop: string;
}

const cents = (usd: number) => Math.round(usd * 100) / 100;
const micros = (usd: number) => Math.round(usd * 1e6) / 1e6;
const TODAY = "(now() at time zone 'utc')::date";

export function nextMidnightUtc(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

export class BotBudgets {
  readonly limits: BudgetLimits;
  private readonly db: pg.Pool;
  constructor(db: pg.Pool, limits: Partial<BudgetLimits> = {}) {
    this.db = db;
    const defaultUsd = limits.defaultUsd ?? BUDGET_LIMITS.defaultUsd;
    // The cap is never below the default: a bot can always be set back to it.
    this.limits = { defaultUsd, maxUsd: Math.max(defaultUsd, limits.maxUsd ?? BUDGET_LIMITS.maxUsd), ownerMaxUsd: limits.ownerMaxUsd ?? BUDGET_LIMITS.ownerMaxUsd };
  }

  /** The bot's budget, what it and its owner's bots spent today, and what is left. */
  async get(bot: string, sql: pg.Pool | pg.PoolClient = this.db): Promise<BotBudget> {
    const { rows: [row] } = await sql.query(`
      select b.owner, b.ai_daily_usd, coalesce(s.usd, 0) as usd, s.limited_at,
        (select coalesce(sum(o.usd), 0) from bot_ai_spend o join app_bots ob on ob.bot = o.bot where ob.owner = b.owner and o.day = ${TODAY}) as owner_usd
      from (select $1::text as bot) q
        left join app_bots b on b.bot = q.bot
        left join bot_ai_spend s on s.bot = q.bot and s.day = ${TODAY}`, [bot]);
    const { defaultUsd, maxUsd, ownerMaxUsd } = this.limits;
    const owner = (row.owner as string | null) ?? null;
    const isDefault = row.ai_daily_usd === null;
    const limitUsd = isDefault ? defaultUsd : Number(row.ai_daily_usd);
    const usedUsd = Number(row.usd), ownerUsedUsd = owner ? Number(row.owner_usd) : 0;
    const botLeft = limitUsd - usedUsd;
    const ownerLeft = owner ? ownerMaxUsd - ownerUsedUsd : Infinity;
    const ownerLimited = ownerLeft < botLeft;
    return {
      bot, owner, limitUsd, isDefault, usedUsd: micros(usedUsd), leftUsd: micros(Math.min(botLeft, ownerLeft)),
      ownerUsedUsd: micros(ownerUsedUsd), ownerMaxUsd, defaultUsd, maxUsd, ownerLimited,
      limitedAt: row.limited_at ?? null, resetsAt: nextMidnightUtc(), stop: ownerLimited ? ownerLimit(ownerMaxUsd) : dailyLimit(limitUsd),
    };
  }

  /** What is left of the bot's day, in USD. */
  async left(bot: string): Promise<number> {
    return (await this.get(bot)).leftUsd;
  }

  /**
   * A call was refused or stopped for the budget: kept (the first today) for the bot's page, and the first today
   * recorded for the watcher (ops_events bot_budget: its budget, and whether its owner's ceiling stopped it).
   */
  async hit(bot: string): Promise<void> {
    const { rows: [row] } = await this.db.query(`
      insert into bot_ai_spend (bot, day, usd, limited_at) values ($1, ${TODAY}, 0, now())
      on conflict (bot, day) do update set limited_at = coalesce(bot_ai_spend.limited_at, excluded.limited_at)
      returning limited_at = now() as first`, [bot]);
    if (!row.first) return;
    const budget = await this.get(bot);
    console.log(JSON.stringify({ type: "bot_budget_hit", bot, owner: budget.owner, dailyUsd: budget.limitUsd, ceiling: budget.ownerLimited }));
    await opsEvent(this.db, "bot_budget", bot, { owner: budget.owner, dailyUsd: budget.limitUsd, ceiling: budget.ownerLimited, ownerMaxUsd: budget.ownerMaxUsd });
  }

  /**
   * Set the bot's daily budget (the caller checks it is the owner's): to cents, at most `maxUsd` (`clamped` when it
   * asked for more). Recorded with who, from where and what it was. The bot's next call has the new budget.
   */
  async set(bot: string, actor: string, usd: number, via: "web" | "builder"): Promise<{ budget: BotBudget; previousUsd: number; clamped: boolean }> {
    if (!Number.isFinite(usd) || usd < 0) throw new RangeError("A budget is 0 or more dollars");
    const wanted = cents(usd);
    const dailyUsd = Math.min(wanted, this.limits.maxUsd);
    return transaction(this.db, async sql => {
      const { rows: [row] } = await sql.query("select owner, ai_daily_usd from app_bots where bot = $1 for update", [bot]);
      if (!row) throw new RangeError(`No bot ${bot}`);
      const previousUsd = row.ai_daily_usd === null ? this.limits.defaultUsd : Number(row.ai_daily_usd);
      await sql.query("update app_bots set ai_daily_usd = $2 where bot = $1", [bot, dailyUsd]);
      await sql.query("insert into bot_ai_budget_changes (bot, owner, actor, via, previous_usd, daily_usd) values ($1, $2, $3, $4, $5, $6)",
        [bot, row.owner, actor, via, previousUsd, dailyUsd]);
      console.log(JSON.stringify({ type: "bot_budget_set", bot, actor, via, previousUsd, dailyUsd }));
      return { budget: await this.get(bot, sql), previousUsd, clamped: wanted > dailyUsd };
    });
  }
}
