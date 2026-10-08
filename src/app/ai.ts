import type pg from "pg";
import { Agents } from "@camelai/run";
import type { BotHost } from "../types.ts";
import { HostError } from "../discord/index.ts";

export type AiRequest = Parameters<BotHost["ai"]>[0];

/** `ctx.ai` for a bot: what the dispatcher calls. */
export interface Ai {
  run(bot: string, request: AiRequest): Promise<{ text: string; json?: unknown }>;
}

export interface AiOptions {
  /** camelRun's origin. */
  url: string;
  apiKey: string;
  db: pg.Pool;
  /** Each bot's camelRun spend per UTC day. */
  dailyUsd: number;
  /** How long a run may take (within an event's wall time): camelRun ends it then. */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

/** JSON mode: any object. */
const ANY_OBJECT = { type: "object", additionalProperties: true } as const;
/** What a bot is told when camelRun's own spending limit (the tenant's monthly cap), not its daily budget, stops a run. */
const SERVICE_LIMIT = "AI is unavailable right now: the AI service's spending limit has been reached";

/**
 * `ctx.ai`: a stateless camelRun run (`agents.run`: no agent, nothing carried over, no js_exec), billed to the node's
 * key, under a per-bot daily spend cap held in Postgres. Each run's budget is what is left of the day's, so a bot
 * overshoots its cap by at most one run's rounding.
 */
export class CamelRunAi implements Ai {
  private readonly options: AiOptions;
  private readonly agents: Agents;
  constructor(options: AiOptions) {
    this.options = options;
    this.agents = new Agents({ apiKey: options.apiKey, url: options.url, ...(options.fetch ? { fetch: options.fetch } : {}) });
  }

  private async spent(bot: string): Promise<number> {
    const { rows } = await this.options.db.query("select usd from bot_ai_spend where bot = $1 and day = (now() at time zone 'utc')::date", [bot]);
    return Number(rows[0]?.usd ?? 0);
  }

  async run(bot: string, request: AiRequest): Promise<{ text: string; json?: unknown }> {
    const left = this.options.dailyUsd - await this.spent(bot);
    if (left <= 0) throw new HostError(`This bot has used today's AI budget ($${this.options.dailyUsd}); it resets at midnight UTC`);
    // A conversation becomes one input: a stateless run takes one, and its model reads the turns in order.
    const input = request.prompt ?? (request.messages ?? []).map(message => `${message.role === "user" ? "User" : "Assistant"}: ${message.content}`).join("\n\n");
    const timeoutS = Math.max(1, Math.floor((this.options.timeoutMs ?? 25_000) / 1000));
    let run;
    try {
      run = await this.agents.run({
        input, codeMode: false, spendLimit: { usd: Math.round(left * 1e6) / 1e6 }, runLimits: { maxSeconds: timeoutS },
        ...(request.system ? { instructions: request.system } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.json ? { output: ANY_OBJECT } : {}),
        throwOnError: false,
        // camelRun ends the run at maxSeconds; this only bounds the wait for its answer.
        signal: AbortSignal.timeout((timeoutS + 10) * 1000),
      });
    } catch (error) {
      console.error(JSON.stringify({ type: "ai_failed", bot, error: (error as Error).message }));
      // 402: camelRun refuses new runs once the tenant is at its monthly cap.
      if ((error as { status?: number }).status === 402) throw new HostError(SERVICE_LIMIT);
      throw new HostError("The AI request failed; try again");
    }
    const cost = Number(run.usage?.costUsd ?? 0) + Number(run.usage?.subagentCostUsd ?? 0);
    if (cost > 0) {
      await this.options.db.query(`
        insert into bot_ai_spend (bot, day, usd) values ($1, (now() at time zone 'utc')::date, $2)
        on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd`, [bot, cost]);
    }
    if (run.error?.code === "spend_limit") {
      // camelRun says the same for either limit. The run's own (the bot's daily budget left) stops it once it has spent
      // that; stopped short of it, the tenant's monthly cap stopped it.
      const daily = cost >= left * 0.99;
      console.error(JSON.stringify({ type: "ai_spend_limit", bot, limit: daily ? "daily" : "service", cost, left }));
      throw new HostError(daily ? `This bot has used today's AI budget ($${this.options.dailyUsd}); it resets at midnight UTC` : SERVICE_LIMIT);
    }
    if (run.error) throw new HostError(`The AI run failed: ${run.error.message || run.error.code}`);
    return { text: run.text ?? "", ...(request.json ? { json: run.output } : {}) };
  }
}
