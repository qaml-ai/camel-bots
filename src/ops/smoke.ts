/**
 * The post-deploy smoke (docs/operations/README.md, "Deploys"): once per release, the first node of it to start runs one
 * real agent turn of a team bot (SMOKE_BOT) and one ctx.ai call for it, on camelRun, exactly as the bot's own would run
 * (its owner as end user, the bot's credit bucket). Its result is at `GET /healthz/smoke?release=<tag>` (the ECS
 * deploy script waited for it until AWS was retired in December 2026); the watcher's `smoke` check alerts.
 *
 * Written for 2026-10-15, when every bot agent turn failed after a settings change while /healthz stayed green: camelRun
 * accepted the prompts and failed the runs (qaml-ai/run#167).
 *
 * A SMOKE_BOT that can't be smoked (deleted, unpublished, or with no agents: pippy was deleted on 2026-10-28 and every
 * deploy failed though the code was fine) is `skipped`, not `failed`: the deploy goes on, says so loudly, and the
 * watcher's `smoke_skipped` finding stays open until SMOKE_BOT names a bot that can be.
 */
import type { Db } from "../db.ts";
import type { BotAgents } from "../app/agents.ts";
import type { Ai } from "../app/ai.ts";
import { clip, opsEvent } from "./events.ts";

export interface SmokeResult {
  state: "running" | "ok" | "failed" | "skipped";
  release: string;
  node: string;
  at: string;
  agent?: { ok: boolean; error?: string; code?: string; ms: number; costUsd: number };
  ai?: { ok: boolean; error?: string; ms: number };
  /** Skipped: why SMOKE_BOT can't be smoked (BotAgents.smokeUnusable). */
  reason?: string;
}

const key = (release: string) => `smoke:${release}`;

/**
 * Run the smoke for `release` unless another node claimed it already (ops_state `smoke:<release>`, claimed once). A
 * claim left running by a node that died is taken over after 10 minutes. Never throws: what failed is the result.
 */
export async function runSmoke(options: { db: Db; agents: Pick<BotAgents, "smoke" | "smokeUnusable">; ai: Ai; bot: string; release: string; node: string }): Promise<SmokeResult | null> {
  const { db, agents, ai, bot, release, node } = options;
  const running: SmokeResult = { state: "running", release, node, at: new Date().toISOString() };
  const { rowCount } = await db.query(`
    insert into ops_state (key, value, updated_at) values ($1, $2, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()
      where ops_state.value::jsonb->>'state' = 'running' and ops_state.updated_at < now() - interval '10 minutes'`, [key(release), JSON.stringify(running)]);
  if (!rowCount) return null;
  const reason = await agents.smokeUnusable(bot);
  if (reason) {
    const skipped: SmokeResult = { state: "skipped", release, node, at: new Date().toISOString(), reason };
    await db.query("update ops_state set value = $2, updated_at = now() where key = $1", [key(release), JSON.stringify(skipped)]);
    await opsEvent(db, "smoke_skipped", bot, { release, reason }, node);
    console.error(JSON.stringify({ type: "smoke_skipped", bot, release, reason }));
    return skipped;
  }
  let agent: SmokeResult["agent"];
  try { agent = await agents.smoke(bot); }
  catch (error) { agent = { ok: false, error: clip(error), ms: 0, costUsd: 0 }; }
  const started = Date.now();
  let aiResult: SmokeResult["ai"];
  try {
    const answer = await ai.run(bot, { prompt: "This is an automated health check. Reply with the single word OK." });
    aiResult = answer.text.trim() ? { ok: true, ms: Date.now() - started } : { ok: false, error: "no reply", ms: Date.now() - started };
  } catch (error) {
    aiResult = { ok: false, error: clip(error), ms: Date.now() - started };
  }
  const result: SmokeResult = { state: agent.ok && aiResult.ok ? "ok" : "failed", release, node, at: new Date().toISOString(), agent, ai: aiResult };
  await db.query("update ops_state set value = $2, updated_at = now() where key = $1", [key(release), JSON.stringify(result)]);
  await opsEvent(db, result.state === "ok" ? "smoke_ok" : "smoke_failed", bot, { release, agent, ai: aiResult }, node);
  console[result.state === "ok" ? "log" : "error"](JSON.stringify({ type: `smoke_${result.state}`, bot, release, agent, ai: aiResult }));
  return result;
}

/**
 * The smoke's state for `release` (none: not run yet), for /healthz/smoke: no error text, which the logs have; a skip's
 * reason (a setting's problem, not camelRun's words).
 */
export async function smokeState(db: Db, release: string): Promise<{ state: SmokeResult["state"] | "none"; at?: string; reason?: string }> {
  const { rows: [row] } = await db.query("select value from ops_state where key = $1", [key(release)]);
  if (!row) return { state: "none" };
  const value = JSON.parse(row.value) as SmokeResult;
  return { state: value.state, at: value.at, ...(value.state === "skipped" && value.reason ? { reason: value.reason } : {}) };
}
