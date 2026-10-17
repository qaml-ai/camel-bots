/**
 * The post-deploy smoke (docs/operations/README.md, "Deploys"): once per release, the first node of it to start runs one
 * real agent turn of a team bot (SMOKE_BOT) and one ctx.ai call for it, on camelRun, exactly as the bot's own would run
 * (its owner as end user, the bot's credit bucket). infra/ecs-deploy.sh waits for the result
 * (`GET /healthz/smoke?release=<tag>`) and fails the deploy when it failed; the watcher's `smoke` check alerts.
 *
 * Written for 2026-10-15, when every bot agent turn failed after a settings change while /healthz stayed green: camelRun
 * accepted the prompts and failed the runs (qaml-ai/run#167).
 *
 * The watcher also runs it every PERIODIC_SMOKE_MS between deploys (a release named `periodic-<time>`), so camelRun or a
 * provider failing bots' turns later is seen within the hour, not when people say so.
 */
import type { Db } from "../db.ts";
import type { BotAgents } from "../app/agents.ts";
import type { Ai } from "../app/ai.ts";
import { clip, opsEvent } from "./events.ts";
import { recordSmoke } from "./metrics.ts";

/** The periodic smoke's releases start with this; one runs every PERIODIC_SMOKE_MS. */
export const PERIODIC_SMOKE = "periodic-";
export const PERIODIC_SMOKE_MS = 30 * 60_000;

/** The periodic smoke's release for the window `now` is in: `periodic-2026-10-17T18:30`. */
export const periodicRelease = (now = new Date()) =>
  `${PERIODIC_SMOKE}${new Date(Math.floor(now.getTime() / PERIODIC_SMOKE_MS) * PERIODIC_SMOKE_MS).toISOString().slice(0, 16)}`;

export interface SmokeResult {
  state: "running" | "ok" | "failed";
  release: string;
  node: string;
  at: string;
  agent?: { ok: boolean; error?: string; code?: string; ms: number; costUsd: number };
  ai?: { ok: boolean; error?: string; ms: number };
}

const key = (release: string) => `smoke:${release}`;

/**
 * Run the smoke for `release` unless another node claimed it already (ops_state `smoke:<release>`, claimed once). A
 * claim left running by a node that died is taken over after 10 minutes. Never throws: what failed is the result.
 */
export async function runSmoke(options: { db: Db; agents: BotAgents; ai: Ai; bot: string; release: string; node: string }): Promise<SmokeResult | null> {
  const { db, agents, ai, bot, release, node } = options;
  const running: SmokeResult = { state: "running", release, node, at: new Date().toISOString() };
  const { rowCount } = await db.query(`
    insert into ops_state (key, value, updated_at) values ($1, $2, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()
      where ops_state.value::jsonb->>'state' = 'running' and ops_state.updated_at < now() - interval '10 minutes'`, [key(release), JSON.stringify(running)]);
  if (!rowCount) return null;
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
  recordSmoke(release.startsWith(PERIODIC_SMOKE) ? "periodic" : "deploy", result.state === "ok");
  console[result.state === "ok" ? "log" : "error"](JSON.stringify({ type: `smoke_${result.state}`, bot, release, agent, ai: aiResult }));
  return result;
}

/** The smoke's state for `release` (none: not run yet), for /healthz/smoke: no error text, which the logs have. */
export async function smokeState(db: Db, release: string): Promise<{ state: SmokeResult["state"] | "none"; at?: string }> {
  const { rows: [row] } = await db.query("select value from ops_state where key = $1", [key(release)]);
  if (!row) return { state: "none" };
  const value = JSON.parse(row.value) as SmokeResult;
  return { state: value.state, at: value.at };
}
