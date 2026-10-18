// Voice in ops (src/ops/queries.ts `voice`, the ops tool `voice`, the watcher's voice_latency and voice_errors): calls
// ended and answers said aloud, as voice.ts records them (voice_sessions_ended, voice_turns).
import { test } from "node:test";
import assert from "node:assert/strict";
import { voice } from "../src/ops/queries.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { classOf, detect, type Finding } from "../src/ops/watcher.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const find = async (check: string): Promise<Finding[]> => (await detect(db)).filter(finding => finding.check === check);

/** An answer `ms` after the person stopped (null: its audio never started), asked `ago` seconds ago. */
const answer = (id: string, bot: string, ms: number | null, ago = 60) => db.query(`
  insert into voice_turns (id, bot, session, speech_end_at, asked_at, first_audio_at)
  values ($1, $2, 'vs_1', now() - make_interval(secs => $3 + 1), now() - make_interval(secs => $3), case when $4::int is null then null else now() - make_interval(secs => $3 + 1) + make_interval(secs => $4::int / 1000.0) end)`,
[id, bot, ago, ms]);
const ended = (session: string, bot: string, reason: string, minutes = 10) => db.query(`
  insert into voice_sessions_ended (session, bot, guild, reason, started_at, ended_at, utterances, speech_seconds, cost_usd)
  values ($1, $2, '100000000000000001', $3, now() - make_interval(mins => $4), now(), 12, 90, 0.02)`, [session, bot, reason, minutes]);

test("per bot: calls, failures, minutes, answers and their latency; the ops tool answers the same", async () => {
  await db.query("insert into discord_bots (bot, name) values ('vb1', 'mochi'), ('vb2', 'quizzy') on conflict do nothing").catch(() => {});
  await ended("vs_a", "vb1", "requested");
  await ended("vs_b", "vb1", "error");
  await ended("vs_c", "vb2", "empty", 20);
  for (const [i, ms] of [2_000, 3_000, 4_000, 9_000].entries()) await answer(`sp_${i}`, "vb1", ms);
  await answer("turn:t1", "vb2", null, 120);
  const result = await voice(db, 3_600);
  const mochi = result.bots.find(row => row.bot === "vb1")!;
  assert.deepEqual([mochi.calls, mochi.failed, mochi.minutes, mochi.speech_minutes, mochi.answers, mochi.unplayed], [2, 1, 20, 3, 4, 0]);
  assert.deepEqual(mochi.reasons, { requested: 1, error: 1 });
  assert.ok(mochi.latency_p50_ms! >= 3_000 && mochi.latency_p50_ms! <= 4_000, String(mochi.latency_p50_ms));
  assert.ok(mochi.latency_p95_ms! >= 8_000, String(mochi.latency_p95_ms));
  assert.equal(result.bots.find(row => row.bot === "vb2")!.unplayed, 1);
  assert.deepEqual([result.total.calls, result.total.failed, result.total.answers], [3, 1, 5]);
  const tool = opsTools(db, []).find(entry => entry.name === "voice")!;
  const answered = await tool.run({ hours: 1 }) as { rows: unknown[]; total: { calls: number } };
  assert.equal(answered.rows.length, 2);
  assert.equal(answered.total.calls, 3);
  await db.query("delete from voice_turns; delete from voice_sessions_ended");
});

test("the watcher: spoken answers slow across bots, or never starting, and calls failing, are platform faults", async () => {
  // Too few to judge.
  for (let i = 0; i < 5; i++) await answer(`a${i}`, "vb1", 12_000);
  assert.equal((await find("voice_latency")).length, 0);
  // Ten answers on two bots, p95 past 8 s.
  for (let i = 0; i < 5; i++) await answer(`b${i}`, "vb2", i < 3 ? 2_500 : 12_000);
  const [slow] = await find("voice_latency");
  assert.deepEqual([slow?.severity, slow && classOf(slow)], ["warn", "platform_fault"]);
  assert.match(slow!.summary, /^Voice: bots answer slowly: \d+ ms at p95 \(p50 \d+ ms\) from the person stopping to the first audio, 10 answers on 2 bots in 60 min$/);
  // Most never started: critical.
  await db.query("delete from voice_turns");
  for (let i = 0; i < 10; i++) await answer(`c${i}`, i % 2 ? "vb1" : "vb2", i < 6 ? null : 2_000, 120);
  const [silent] = await find("voice_latency");
  assert.equal(silent?.severity, "critical");
  assert.equal(silent!.summary, "Voice: 6 of 10 spoken answers in 60 min never started playing, on 2 bots");
  await db.query("delete from voice_turns");
  assert.equal((await find("voice_latency")).length, 0);

  await ended("vs_d", "vb1", "error");
  await ended("vs_e", "vb1", "requested");
  await ended("vs_f", "vb2", "credentials");
  assert.equal((await find("voice_errors")).length, 0, "two failures");
  await ended("vs_g", "vb2", "error");
  const [failing] = await find("voice_errors");
  assert.deepEqual([failing?.severity, failing && classOf(failing)], ["critical", "platform_fault"]);
  assert.equal(failing!.summary, "Voice: 3 of 4 calls in 60 min ended by a failure (1 lost Discord's credentials), on 2 bots");
});
