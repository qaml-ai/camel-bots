import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { BotHost } from "../types.ts";
import { HostError } from "../discord/index.ts";

export type AiRequest = Parameters<BotHost["ai"]>[0];

export interface AiOptions {
  /** camelRun's origin. */
  url: string;
  apiKey: string;
  db: pg.Pool;
  /** Each bot's camelRun spend per UTC day. */
  dailyUsd: number;
  /** How long a run may take before it is aborted (within an event's wall time). */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

/**
 * `ctx.ai`: a stateless camelRun run (POST /v1/runs), billed to the node's key, under a per-bot daily spend cap held in
 * Postgres. Each run's budget is what is left of the day's, so a bot overshoots its cap by at most one run's rounding.
 *
 * Talks HTTP the way @camelai/run's `agents.runs.run` does: that SDK is not published with stateless runs yet (0.15.0
 * has none). Swap this for `client.run()` once it is.
 */
export class CamelRunAi {
  private readonly options: AiOptions;
  private readonly fetch: typeof globalThis.fetch;
  constructor(options: AiOptions) {
    this.options = options;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  private async request(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    const response = await this.fetch(new URL(path, this.options.url), {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${this.options.apiKey}`, "content-type": "application/json", ...init.headers },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout((this.options.timeoutMs ?? 25_000) + 10_000),
    });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch {}
    if (!response.ok) throw new Error(`camelRun ${init.method ?? "GET"} ${path}: ${response.status} ${json?.error?.message ?? json?.error ?? text.slice(0, 200)}`);
    return json;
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
      run = await this.request("/v1/runs", {
        method: "POST",
        headers: { "idempotency-key": randomUUID() },
        body: {
          input, codeMode: false, spendLimit: { usd: Math.round(left * 1e6) / 1e6 }, wait: timeoutS,
          ...(request.system ? { systemPrompt: request.system } : {}),
          ...(request.model ? { model: request.model } : {}),
          ...(request.json ? { output: { schema: { type: "object", additionalProperties: true } } } : {}),
        },
      });
    } catch (error) {
      console.error(JSON.stringify({ type: "ai_failed", bot, error: (error as Error).message }));
      throw new HostError("The AI request failed; try again");
    }
    if (run?.status === "running") {
      await this.request(`/v1/runs/${encodeURIComponent(run.id)}/abort`, { method: "POST", body: {} }).catch(() => {});
      throw new HostError(`The AI took longer than ${timeoutS} s`);
    }
    const cost = Number(run?.usage?.costUsd ?? 0) + Number(run?.usage?.subagentCostUsd ?? 0);
    if (cost > 0) {
      await this.options.db.query(`
        insert into bot_ai_spend (bot, day, usd) values ($1, (now() at time zone 'utc')::date, $2)
        on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd`, [bot, cost]);
    }
    if (run?.error) throw new HostError(run.error.code === "spend_limit" ? "This bot has used today's AI budget" : `The AI run failed: ${run.error.message ?? run.error.code}`);
    return { text: typeof run?.text === "string" ? run.text : "", ...(request.json ? { json: run?.output } : {}) };
  }
}
