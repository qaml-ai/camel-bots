// A voice call's cost on the books once, and its row for ops, on the Workers deploy (cloudflare-worker/src/worker-voice.ts
// through src/app/voice-v2/spend.ts, the settlement it shares with the Node process): camelRun's `usage.recorded` and
// `voice.session.ended` webhooks charge the owner's credit by idempotency key (a turn's event, the call's total), so a
// call with N turns and an end charges exactly the call's cost; they write voice_session_spend, bot_ai_spend and
// voice_sessions_ended (what `/ops/voice` and the watcher's voice_errors read); a turn that empties the owner's credit
// ends the call (`budget`); a failed charge is logged and in ops_events (`voice_settlement_failed`, listed by
// `/ops/voice`) instead of lost; and a camelRun end that fails is logged (`voice_v2_end_failed`) and keeps the
// voice_calls row, so the still-billing session is not forgotten.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createWorkerVoice } from "../cloudflare-worker/src/worker-voice.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { botCredit, EndUserCredits } from "../src/app/credits.ts";
import { voice } from "../src/ops/queries.ts";
import { voiceDoubleCharges } from "../src/ops/voice-refund-c1.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const bot = "mochi";
const guild = "100000000000000001";
const app = "500000000000000001";
const secret = "voice settlement fixture";
await db.query("insert into discord_bots (bot, name) values ($1, 'Mochi'), ('broke', 'Broke')", [bot]);
await db.query("insert into users (id, name) values ('owner', 'Owner'), ('pauper', 'Pauper')");
await db.query("insert into app_bots (bot, owner) values ($1, 'owner'), ('broke', 'pauper')", [bot]);

// The real ledger: each owner's bots share $10 of free AI a day, nothing paid.
const credits = new EndUserCredits({ db, camelRun: { url: "https://camelrun.test", apiKey: "k" }, builderDailyUsd: 10, botDailyUsd: 10, triageDailyUsd: 10 });
await credits.configure();
/** The ledger refuses every charge while set: Hyperdrive dropping the connection, as production saw it. */
let debitFails: Error | null = null;
const flaky = new Proxy(credits, {
  get(target, key, receiver) {
    if (key === "debit") return async (...args: Parameters<EndUserCredits["debit"]>) => { if (debitFails) throw debitFails; return target.debit(...args); };
    const value = Reflect.get(target, key, receiver);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
/** camelRun as the Worker sees it: the calls it ends (session, reason), failing while `endFails` is set. */
const ended: Array<{ session: string; reason: string }> = [];
let endFails = false;
const camelRun = new CamelRun({
  url: "https://camelrun.test", apiKey: "k",
  fetch: async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const end = /\/v2\/voice\/calls\/([^/]+)\/end$/.exec(new URL(url).pathname);
    if (end) {
      if (endFails) return new Response("camelRun is down", { status: 503 });
      ended.push({ session: decodeURIComponent(end[1]!), reason: (JSON.parse(String(init?.body ?? "{}")) as { reason: string }).reason });
    }
    return Response.json({});
  },
});
/** The shared gateway's voice-state commands: a leave is one with no channel. */
const gateway: Array<{ d?: { guild_id?: string; channel_id?: string | null } }> = [];
const sharedGateway = {
  idFromName: (name: string) => name,
  get: () => ({ fetch: async (_input: unknown, init?: RequestInit) => { gateway.push(JSON.parse(String(init?.body ?? "null"))); return new Response("{}"); } }),
};
const controller = createWorkerVoice({
  voiceService: { fetch: async () => Response.json({}) } as never,
  env: { CAMELRUN_WEBHOOK_SECRET: secret, INTERNAL_SECRET: "internal", GATEWAY_CONTROL: sharedGateway } as never,
  db,
  directory: {} as never,
  restOf: async () => ({}) as never,
  camelRun,
  publicUrl: "https://bots.camelai.com",
  sharedAppId: app,
  credits: flaky,
  nodeName: "cf-worker-test",
});

/** camelRun's webhook, signed as it signs them (`t=<unix>,v1=<hmac>` over `<t>.<body>`); the Worker answers 204. */
async function webhook(event: { id: string; type: string; data: Record<string, unknown> }): Promise<number> {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  const response = await controller.handleWebhook(new Request("https://bots.camelai.com/webhooks/camelrun", {
    method: "POST", headers: { "content-type": "application/json", "x-camelrun-signature": `t=${t},v1=${sig}` }, body,
  }));
  return response.status;
}
const turn = (session: string, id: string, usd: number, botId = bot) =>
  ({ id, type: "usage.recorded", data: { session, provider: "openai", metadata: { botId }, cost: { usd } } });
const end = (session: string, id: string, fields: Record<string, unknown>, metadata: Record<string, unknown> = { botId: bot, guild }) =>
  ({ id, type: "voice.session.ended", data: { session, provider: "openai", metadata, reason: "requested", startedAt: Date.now() - 30_000, endedAt: Date.now(), turns: 1, audioSeconds: 3, ...fields } });
/** The owner's usage entries for a session: its turns (`voice_turn:<event>`) and its end (`voice:<session>:<total>`), oldest first. */
const ledger = async (session: string, turnIds: string[] = []) => (await db.query<{ key: string; usd: number }>(
  "select idempotency_key as key, raw::float / 1e6 as usd from end_user_ledger where kind = 'usage' and (idempotency_key like $1 or idempotency_key = any($2)) order by id",
  [`voice:${session}:%`, turnIds.map(id => `voice_turn:${id}`)])).rows;
const charged = async (session: string, turnIds: string[] = []) => Math.round((await ledger(session, turnIds)).reduce((sum, row) => sum + row.usd, 0) * 1e6) / 1e6;
/** The call's books, rounded as the ledger is (micro-dollars): counted_usd adds in JavaScript (0.1 + 0.32 is 0.42000000000000004). */
const spend = async (session: string) => (await db.query<{ counted_usd: number; total_usd: number | null }>(
  "select round(counted_usd, 6)::float as counted_usd, round(total_usd, 6)::float as total_usd from voice_session_spend where session = $1", [session])).rows[0];
const record = async (session: string) => (await db.query(
  "select reason, utterances, speech_seconds::float as speech_seconds, cost_usd::float as cost_usd, started_at, ended_at from voice_sessions_ended where session = $1", [session])).rows;
const botDay = async (botId: string) => (await db.query<{ usd: number }>("select round(usd, 6)::float as usd from bot_ai_spend where bot = $1", [botId])).rows[0]?.usd ?? 0;
/** console.error's JSON lines while `work` runs. */
async function errorLines(work: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const lines: string[] = [];
  const consoleError = console.error;
  console.error = (line: string) => { lines.push(String(line)); };
  try { await work(); } finally { console.error = consoleError; }
  return lines.map(line => JSON.parse(line) as Record<string, unknown>);
}

test("a call with three turns and an end charges exactly the call's cost, and is recorded once, however often camelRun delivers each event", async () => {
  const session = "vc_settle_once";
  const turns = ["evt_turn_1", "evt_turn_2", "evt_turn_3"];
  const startedAt = Date.now() - 90_000;
  for (const [i, usd] of [0.1, 0.05, 0.07].entries()) assert.equal(await webhook(turn(session, turns[i]!, usd)), 204);
  assert.deepEqual((await ledger(session, turns)).map(row => [row.key, row.usd]), [["voice_turn:evt_turn_1", 0.1], ["voice_turn:evt_turn_2", 0.05], ["voice_turn:evt_turn_3", 0.07]]);
  assert.deepEqual(await spend(session), { counted_usd: 0.22, total_usd: null });
  assert.equal(await botDay(bot), 0.22);

  // The end charges only the rest after the turns (0.42 - 0.22), under a key the total fixes: the call cost 0.42 once.
  const ending = end(session, "evt_end_1", { costUsd: 0.42, startedAt, endedAt: startedAt + 60_000, turns: 3, audioSeconds: 20.5 });
  assert.equal(await webhook(ending), 204);
  assert.deepEqual((await ledger(session)).map(row => [row.key, row.usd]), [[`voice:${session}:420000`, 0.2]]);
  assert.equal(await charged(session, turns), 0.42);
  assert.deepEqual(await spend(session), { counted_usd: 0.42, total_usd: 0.42 });
  assert.equal(await botDay(bot), 0.42);
  assert.deepEqual(await record(session), [{ reason: "requested", utterances: 3, speech_seconds: 20.5, cost_usd: 0.42, started_at: new Date(startedAt), ended_at: new Date(startedAt + 60_000) }]);

  // Delivered again (camelRun retries a webhook its receiver answered late), and a turn arriving after the total:
  // nothing more is charged or written.
  assert.equal(await webhook({ ...ending, id: "evt_end_1_retry" }), 204);
  assert.equal(await webhook(turn(session, "evt_turn_2", 0.05)), 204);
  assert.equal(await webhook(turn(session, "evt_turn_4_late", 0.5)), 204);
  assert.equal(await charged(session, [...turns, "evt_turn_4_late"]), 0.42);
  assert.deepEqual(await spend(session), { counted_usd: 0.42, total_usd: 0.42 });
  assert.equal((await record(session)).length, 1);
  assert.equal(await botDay(bot), 0.42);

  // A late `error` from the media side never overwrites the concrete reason; a smaller total changes nothing.
  assert.equal(await webhook({ ...ending, id: "evt_end_1_late", data: { ...ending.data, reason: "error", costUsd: 0.3 } }), 204);
  assert.deepEqual((await record(session)).map(row => [row.reason, row.cost_usd]), [["requested", 0.42]]);
  assert.equal(await charged(session, turns), 0.42);

  // `/ops/voice` sees the call: this is what was 0 on the Workers deploy.
  const ops = await voice(db, 3_600);
  const mochi = ops.bots.find(row => row.bot === bot)!;
  assert.deepEqual([mochi.calls, mochi.failed, mochi.minutes, mochi.cost_usd, mochi.reasons], [1, 0, 1, 0.42, { requested: 1 }]);
  assert.equal(ops.total.settlement_failures, 0);
  assert.deepEqual(ended, [], "a call within its credit is not ended");
});

test("a turn delivered twice is charged once (the ledger's key), and an end with no cost charges nothing", async () => {
  const session = "vc_settle_dup_turn";
  assert.equal(await webhook(turn(session, "evt_dup", 0.03)), 204);
  assert.equal(await webhook(turn(session, "evt_dup", 0.03)), 204);
  assert.deepEqual((await ledger(session, ["evt_dup"])).map(row => row.usd), [0.03]);
  assert.equal(await webhook(end(session, "evt_end_free", { costUsd: 0 })), 204);
  assert.equal(await charged(session, ["evt_dup"]), 0.03);
  assert.deepEqual((await record(session)).map(row => row.cost_usd), [0]);
});

test("a turn that uses up the owner's credit ends the call with camelRun as `budget`", async () => {
  const session = "vc_settle_budget";
  // Pauper's bots share $10 of free AI a day and nothing paid: a $10.50 turn leaves nothing.
  assert.equal(await webhook(turn(session, "evt_big_turn", 10.5, "broke")), 204);
  const stops = ended.splice(0);
  assert.deepEqual(stops, [{ session, reason: "budget" }]);
  assert.deepEqual((await ledger(session, ["evt_big_turn"])).map(row => row.usd), [10.5]);
  assert.equal(await webhook(turn(session, "evt_big_turn_2", 0.01, "broke")), 204);
  assert.deepEqual(ended.splice(0), [{ session, reason: "budget" }], "every turn past the credit asks camelRun to end the call");
});

test("a charge the ledger refuses is logged, in ops_events and in /ops/voice, with the amount and key to put it right; the record is still written and the webhook still answers", async () => {
  const session = "vc_settle_debit_fails";
  debitFails = new Error("Connection terminated due to connection timeout");
  const errors = await errorLines(async () => {
    try { assert.equal(await webhook(end(session, "evt_end_2", { reason: "idle", costUsd: 0.05 })), 204, "the teardown is never held up by the charge"); }
    finally { debitFails = null; }
  });
  assert.deepEqual(await ledger(session), [], "nothing reached the ledger");
  assert.deepEqual(await spend(session), { counted_usd: 0.05, total_usd: 0.05 });
  assert.deepEqual((await record(session)).map(row => [row.reason, row.cost_usd]), [["idle", 0.05]]);

  assert.deepEqual(errors.find(line => line.type === "local_credit_debit_failed"), { type: "local_credit_debit_failed", bot, call: "voice_realtime", session, usd: 0.05, key: `voice:${session}:50000`, error: "Connection terminated due to connection timeout" });
  const { rows: events } = await db.query<{ subject: string; detail: Record<string, unknown>; node: string }>(
    "select subject, detail, node from ops_events where kind = 'voice_settlement_failed'");
  assert.deepEqual(events, [{ subject: bot, node: "cf-worker-test", detail: { step: "debit", session, usd: 0.05, key: `voice:${session}:50000`, error: "Connection terminated due to connection timeout" } }]);

  const ops = await voice(db, 3_600);
  assert.equal(ops.total.settlement_failures, 1);
  assert.deepEqual(ops.settlement_failures.map(row => [row.bot, row.step, row.session, row.error]), [[bot, "debit", session, "Connection terminated due to connection timeout"]]);

  // The books already count the call: a redelivery does not charge it (the ops event is the operator's cue).
  assert.equal(await webhook(end(session, "evt_end_2_retry", { reason: "idle", costUsd: 0.05 })), 204);
  assert.deepEqual(await ledger(session), []);
  assert.equal((await record(session)).length, 1);
});

test("an end without a guild in the call or the webhook settles the money but has no row to write", async () => {
  const session = "vc_settle_no_guild";
  assert.equal(await webhook(end(session, "evt_end_3", { costUsd: 0.01 }, { botId: bot })), 204);
  assert.deepEqual((await ledger(session)).map(row => [row.key, row.usd]), [[`voice:${session}:10000`, 0.01]]);
  assert.equal((await record(session)).length, 0);
});

test("a lost call whose camelRun end fails is logged (voice_v2_end_failed) and keeps its voice_calls row until an end succeeds", async () => {
  const session = "vc_lost_end_fails";
  await db.query(
    "insert into voice_calls (app, guild, bot, channel, state, session, node, v2) values ($1, $2, $3, '200000000000000002', 'live', $4, 'cf-worker-test', true)",
    [app, guild, bot, session]);
  endFails = true;
  const errors = await errorLines(async () => {
    try { assert.deepEqual(await controller.handleCallback({ type: "lost", session, app, guild, payload: { reason: "error" } }), { ok: true }); }
    finally { endFails = false; }
  });
  const failed = errors.find(line => line.type === "voice_v2_end_failed");
  assert.deepEqual([failed?.bot, failed?.guild, failed?.session, failed?.reason], [bot, guild, session, "error"]);
  assert.equal((await db.query("select 1 from voice_calls where session = $1", [session])).rows.length, 1, "the row stays: camelRun still has the session");

  assert.deepEqual(await controller.handleCallback({ type: "lost", session, app, guild, payload: { reason: "error" } }), { ok: true });
  assert.deepEqual(ended, [{ session, reason: "error" }]);
  assert.equal((await db.query("select 1 from voice_calls where session = $1", [session])).rows.length, 0);
});

test("a late lost callback for an earlier call leaves the newer call in that server alone; the newer call's own lost ends it", async () => {
  // Its own server, so the rows of the tests above don't meet it.
  const server = "100000000000000002";
  const newer = "vc_lost_newer";
  await db.query(
    "insert into voice_calls (app, guild, bot, channel, state, session, node, v2) values ($1, $2, $3, '200000000000000003', 'live', $4, 'cf-worker-test', true)",
    [app, server, bot, newer]);
  ended.splice(0);
  const rows = async () => (await db.query("select session from voice_calls where app = $1 and guild = $2", [app, server])).rows;
  const holds = async () => (await db.query("select bot, reason from voice_idle_holds where guild = $1", [server])).rows;
  const leaves = () => gateway.filter(command => command.d?.guild_id === server && command.d.channel_id === null).length;

  assert.deepEqual(await controller.handleCallback({ type: "lost", session: "vc_lost_earlier", app, guild: server, payload: { reason: "idle" } }), { ok: true });
  assert.deepEqual(ended.splice(0), [{ session: "vc_lost_earlier", reason: "idle" }], "the earlier call's own session ends with camelRun");
  assert.deepEqual(await rows(), [{ session: newer }], "the newer call's row stays");
  assert.equal(leaves(), 0, "the bot stays in the newer call's channel");
  assert.deepEqual(await holds(), [], "no idle hold on the newer call's bot");

  assert.deepEqual(await controller.handleCallback({ type: "lost", session: newer, app, guild: server, payload: { reason: "idle" } }), { ok: true });
  assert.deepEqual(ended.splice(0), [{ session: newer, reason: "idle" }]);
  assert.deepEqual(await rows(), [], "the call's own lost callback ends it");
  assert.equal(leaves(), 1);
  assert.deepEqual(await holds(), [{ bot, reason: "idle" }]);
});

test("a turn delivered twice before a call's end counts once on the books too, so the end charges exactly the rest", async () => {
  const session = "vc_settle_dup_turn_then_end";
  assert.equal(await webhook(turn(session, "evt_dup_2", 0.03)), 204);
  assert.equal(await webhook(turn(session, "evt_dup_2", 0.03)), 204);
  assert.deepEqual(await spend(session), { counted_usd: 0.03, total_usd: null }, "the second delivery is not counted");
  const before = await botDay(bot);
  assert.equal(await webhook(end(session, "evt_end_dup", { costUsd: 0.1 })), 204);
  assert.deepEqual((await ledger(session, ["evt_dup_2"])).map(row => [row.key, row.usd]), [["voice_turn:evt_dup_2", 0.03], [`voice:${session}:100000`, 0.07]]);
  assert.equal(await charged(session, ["evt_dup_2"]), 0.1);
  assert.deepEqual(await spend(session), { counted_usd: 0.1, total_usd: 0.1 });
  assert.equal(Math.round((await botDay(bot) - before) * 1e6) / 1e6, 0.07);
  assert.deepEqual((await db.query("select count(*)::int as n from voice_turn_events where session = $1", [session])).rows[0].n, 1);
});

test("a call that spanned the deploy (turns charged by the old Worker, settled by the new code) charges its total once more and is found by the refund's reconciliation", async () => {
  const session = "vc_settle_spans_deploy";
  // The old Worker: every turn charged under voice:<session>:<event id>, nothing on voice_session_spend.
  const credit = await botCredit(db, bot);
  await credits.debit(credit.subject, credit.bucket, 0.1, `voice:${session}:evt_old_1`, { call: "voice_v2", bot, session });
  await credits.debit(credit.subject, credit.bucket, 0.15, `voice:${session}:evt_old_2`, { call: "voice_v2", bot, session });
  // The fix settles its end: counted is 0, so the whole total is charged (the last double charge for such a call).
  assert.equal(await webhook(end(session, "evt_end_span", { costUsd: 0.25 })), 204);
  assert.deepEqual((await ledger(session)).map(row => [row.key, row.usd]), [
    [`voice:${session}:evt_old_1`, 0.1], [`voice:${session}:evt_old_2`, 0.15], [`voice:${session}:250000`, 0.25],
  ]);
  assert.deepEqual(await spend(session), { counted_usd: 0.25, total_usd: 0.25 });

  // The refund sees exactly this call, with both copies, and none of the calls the fixed code settled on its own.
  const owners = await voiceDoubleCharges(db, "2000-01-01 00:00+00");
  assert.deepEqual(owners.map(owner => [owner.owner, owner.sessions.map(s => s.session)]), [[credit.subject, [session]]]);
  const [found] = owners[0]!.sessions;
  assert.deepEqual([found!.turnDebits, found!.costTurns, found!.costEnd, found!.paidTurns, found!.paidEnd, found!.allowanceTurns, found!.allowanceEnd, found!.refund],
    [2, 250_000, 250_000, 0, 0, 250_000, 250_000, 0], "within the free allowance: nothing paid, nothing to grant");
  assert.deepEqual([owners[0]!.over, owners[0]!.allowance, owners[0]!.refund, owners[0]!.refunded], [250_000, 250_000, 0, null]);
});

test("the refund's reconciliation gives back the paid part of whichever copy took more, once per owner", async () => {
  // Pauper's $10 a day is gone (the budget test): every charge now draws paid credits, and there are none, so the ledger
  // writes it off; grant $1 so the end's copy is the one that takes paid credit.
  const credit = await botCredit(db, "broke");
  await credits.grant(credit.subject, { amount: 1_000_000, key: "fixture:pauper-dollar", reference: "test" });
  const session = "vc_refund_paid_end";
  // The old Worker's turn copy, when the free pool still had room for it (fake the day's ledger: an allowance-covered turn).
  await db.query(
    `insert into end_user_ledger (tenant, end_user, kind, amount, raw, allowance, written_off, bucket, idempotency_key, reference, description, metadata, balance_after, created_at)
     values ('camel-bots', $1, 'usage', 0, 300000, 300000, 0, $2, $3, null, null, '{}', 1000000, $4)`,
    [credit.subject, credit.bucket, `voice:${session}:evt_old_a`, Date.now() - 1000]);
  // The old Worker's end copy, drawing paid credit (the real ledger: $0.30 of the granted dollar).
  await credits.debit(credit.subject, credit.bucket, 0.3, `voice_end:${session}`, { call: "voice_v2_end", bot: "broke", session });
  const [owner] = (await voiceDoubleCharges(db, "2000-01-01 00:00+00")).filter(o => o.owner === credit.subject);
  const [found] = owner!.sessions;
  assert.deepEqual([found!.paidTurns, found!.paidEnd, found!.refund], [0, 300_000, 300_000], "the end's copy took the paid credit: that is the refund");
  assert.deepEqual([owner!.refund, owner!.refunded], [300_000, null]);

  await credits.grant(credit.subject, { amount: owner!.refund, key: `voice-c1-refund:${credit.subject}`, reference: "Refund fixture" });
  const [after] = (await voiceDoubleCharges(db, "2000-01-01 00:00+00")).filter(o => o.owner === credit.subject);
  assert.equal(after!.refunded, 300_000, "a posted refund shows, so a second run grants nothing");
});
