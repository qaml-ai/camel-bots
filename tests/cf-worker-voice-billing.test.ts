import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { BotDirectory } from "../src/discord/index.ts";
import type { CamelRun, VoiceCallSession } from "../src/app/camelrun.ts";
import { botBucket, type EndUserCredits } from "../src/app/credits.ts";
import { createWorkerVoice } from "../cloudflare-worker/src/worker-voice.ts";
import type { WorkerEnv } from "../cloudflare-worker/src/worker-node.ts";
import { testDatabase } from "./storage-helpers.ts";

// Voice billing on the Cloudflare Worker (cloudflare-worker/src/worker-voice.ts). From 2026-11-26 to this fix it debited
// every `usage.recorded` turn and then the whole total again at `voice.session.ended`: each call was charged twice.

const SECRET = "whsec_voice_billing_fixture";
const app = "500000000000000001";
const guild = "100000000000000001";
const channel = "200000000000000002";
const bot = "mochi";
const owner = "owner-1";

type Debit = { owner: string; bucket: string; usd: number; key: string; metadata: Record<string, unknown> };

/** The ledger's part that matters here: one debit per idempotency key, and a refusal once the owner is out. */
function fakeCredits(options: { refuseAfterUsd?: number } = {}) {
  const debits: Debit[] = [];
  const credits = {
    async debit(owner: string, bucket: string, usd: number, key = String(Math.random()), metadata: Record<string, unknown> = {}) {
      if (!(usd > 0) || debits.some(entry => entry.key === key)) return;
      debits.push({ owner, bucket, usd, key, metadata });
    },
    async refusal(owner: string, bucket: string) {
      const spent = debits.reduce((sum, entry) => sum + entry.usd, 0);
      return options.refuseAfterUsd !== undefined && spent >= options.refuseAfterUsd
        ? { endUser: owner, bucket, reason: "balance", message: `This end user is out of credit: their balance is $0.00` }
        : null;
    },
    async remaining() { return { enabled: false, allowed: true, rawUsd: 0 }; },
  };
  const total = () => Math.round(debits.reduce((sum, entry) => sum + entry.usd, 0) * 1_000_000) / 1_000_000;
  return { credits: credits as unknown as EndUserCredits, debits, total };
}

async function world(options: { refuseAfterUsd?: number; ended?: Partial<VoiceCallSession> } = {}) {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
  const { credits, debits, total } = fakeCredits(options);
  const ended: Array<{ session: string; reason: string }> = [];
  const camelRun = {
    async endVoiceCall(session: string, reason: string) {
      ended.push({ session, reason });
      return options.ended ? { id: session, ...options.ended } : null;
    },
  } as unknown as CamelRun;
  const rpcs: Array<{ session?: string; command?: { op?: string } }> = [];
  // What the gateway was told: a leave is a VOICE_STATE_UPDATE with no channel.
  const gateway: Array<{ d?: { guild_id?: string; channel_id?: string | null } }> = [];
  const sharedGateway = {
    idFromName: (name: string) => name,
    get: () => ({
      async fetch(_input: unknown, init?: RequestInit) {
        gateway.push(JSON.parse(String(init?.body ?? "null")));
        return new Response("{}");
      },
    }),
  };
  // Hyperdrive failing: transactions (settling, counting a turn) can't get a connection; single queries still run.
  const broken = { on: false };
  const faulty = {
    query: (text: string, values?: unknown[]) => db.query(text, values),
    connect: () => broken.on ? Promise.reject(new Error("Hyperdrive: connection lost")) : db.connect(),
  } as unknown as typeof db;
  const voice = createWorkerVoice({
    voiceService: {
      async fetch(_input, init) {
        rpcs.push(JSON.parse(String(init?.body ?? "null")));
        return new Response(JSON.stringify({ result: { left: true } }), { headers: { "content-type": "application/json" } });
      },
    },
    env: { CAMELRUN_WEBHOOK_SECRET: SECRET, INTERNAL_SECRET: "internal", SHARED_GATEWAY: sharedGateway } as unknown as WorkerEnv,
    db: faulty,
    directory: {} as BotDirectory,
    restOf: async () => { throw new Error("No Discord in this test"); },
    camelRun,
    publicUrl: "https://bots.example.test",
    sharedAppId: app,
    credits,
  });
  let sequence = 0;
  const post = (type: string, data: Record<string, unknown>, id = `evt_${++sequence}`) => {
    const body = JSON.stringify({ id, type, created: Math.floor(Date.now() / 1000), data });
    const ts = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex");
    return voice.handleWebhook(new Request("https://bots.example.test/webhooks/camelrun", {
      method: "POST", body, headers: { "content-type": "application/json", "x-camelrun-signature": `t=${ts},v1=${signature}` },
    }));
  };
  const webhook = async (type: string, data: Record<string, unknown>, id = `evt_${++sequence}`) => {
    assert.equal((await post(type, data, id)).status, 204);
    return id;
  };
  const turn = (session: string, usd: number, id?: string) => webhook("usage.recorded", {
    session, provider: "openai", metadata: { botId: bot, app, guild }, context: { bot }, cost: { usd },
  }, id);
  const ending = (session: string, usd: number, reason = "requested") => ({
    session, provider: "openai", reason, metadata: { botId: bot, app, guild }, costUsd: usd, cost: { usd },
    startedAt: Date.now() - 60_000, endedAt: Date.now(), turns: 3, audioSeconds: 12,
  });
  const end = (session: string, usd: number, reason = "requested") => webhook("voice.session.ended", ending(session, usd, reason));
  const liveCall = (session: string, who = bot) => db.query(`insert into voice_calls (app, guild, bot, channel, state, session, node, speak, realtime, options, v2)
    values ($1, $2, $3, $4, 'live', $5, 'cf-worker', true, true, '{"voice":"alloy"}', true)`, [app, guild, who, channel, session]);
  const botSpend = async () => {
    const { rows: [row] } = await db.query<{ usd: string }>(
      "select usd from bot_ai_spend where bot = $1 and day = (now() at time zone 'utc')::date", [bot]);
    return row ? Number(row.usd) : null;
  };
  return { db, voice, debits, total, ended, rpcs, gateway, broken, post, turn, end, ending, liveCall, botSpend };
}

test("a Worker voice call is charged its total once: turns as they come, then only the rest", async () => {
  const w = await world();
  await w.turn("vc_once", 0.1);
  await w.turn("vc_once", 0.2);
  await w.turn("vc_once", 0.3);
  assert.equal(w.total(), 0.6, "each turn is debited while the call is live");
  await w.end("vc_once", 0.6);
  assert.equal(w.total(), 0.6, "the end must not charge the turns a second time");
  await w.end("vc_once", 0.6);
  assert.equal(w.total(), 0.6, "a retried end webhook charges nothing");
  assert.ok(w.debits.every(entry => entry.owner === owner && entry.bucket === botBucket(bot)), "the bot's owner pays, from the bot's pool");
  assert.ok(w.debits.every(entry => entry.metadata.call === "voice_realtime"), "people's ledger shows it as voice");
  assert.equal(await w.botSpend(), 0.6, "bot_ai_spend has the call, once");
  const { rows: [ended] } = await w.db.query<{ cost_usd: string; reason: string; guild: string }>(
    "select cost_usd, reason, guild from voice_sessions_ended where session = 'vc_once'");
  assert.deepEqual({ ...ended, cost_usd: Number(ended?.cost_usd) }, { cost_usd: 0.6, reason: "requested", guild });
});

test("a Worker voice call's end charges what its turns missed, and a turn after the end charges nothing", async () => {
  const w = await world();
  await w.turn("vc_rest", 0.1);
  await w.end("vc_rest", 0.25);
  assert.equal(w.total(), 0.25);
  await w.turn("vc_rest", 0.05);
  assert.equal(w.total(), 0.25, "the total already holds a turn reported after it");
});

test("a Worker voice call ends with `budget` once its owner has no credit left", async () => {
  const w = await world({ refuseAfterUsd: 0.15 });
  await w.turn("vc_budget", 0.1);
  assert.deepEqual(w.ended, [], "credit left: the call goes on");
  await w.turn("vc_budget", 0.1);
  assert.deepEqual(w.ended, [{ session: "vc_budget", reason: "budget" }]);
});

test("leaving a Worker voice call settles camelRun's answer, and the end webhook after it charges nothing more", async () => {
  const w = await world({ ended: { costUsd: 0.4, reason: "requested", turns: 2, audioSeconds: 9 } });
  await w.liveCall("vc_leave");
  await w.turn("vc_leave", 0.3);
  assert.deepEqual(await w.voice.leave(bot, guild), { left: true });
  assert.deepEqual(w.ended, [{ session: "vc_leave", reason: "requested" }]);
  assert.equal(w.total(), 0.4, "leave charges the rest of camelRun's total");
  await w.end("vc_leave", 0.4);
  assert.equal(w.total(), 0.4, "the webhook finds it settled");
  assert.equal(await w.botSpend(), 0.4);
});

test("a Worker voice call whose end can't be settled still leaves, and the webhook fails so camelRun retries", async () => {
  const w = await world();
  await w.liveCall("vc_fail");
  await w.turn("vc_fail", 0.1);
  w.broken.on = true;
  await assert.rejects(w.post("voice.session.ended", w.ending("vc_fail", 0.3)), /Hyperdrive/);
  assert.ok(w.rpcs.some(rpc => rpc.session === "vc_fail" && rpc.command?.op === "leave"), "the container leaves the call");
  assert.ok(w.gateway.some(command => command.d?.guild_id === guild && command.d.channel_id === null), "the bot leaves the channel");
  const { rows } = await w.db.query("select 1 from voice_calls where app = $1 and guild = $2", [app, guild]);
  assert.equal(rows.length, 0, "the row is gone, so the bot can join that server again");
  w.broken.on = false;
  await w.end("vc_fail", 0.3);
  assert.equal(w.total(), 0.3, "camelRun's retry settles the rest, once");
});

test("a late lost callback for an earlier call doesn't bill the call that took the server since", async () => {
  const w = await world({ ended: { costUsd: 0.4, reason: "error" } });
  await w.db.query("insert into users (id, name) values ('owner-2', 'Other owner')");
  await w.db.query("insert into app_bots (bot, owner) values ('other', 'owner-2')");
  await w.liveCall("vc_new", "other");
  assert.deepEqual(await w.voice.handleCallback({ type: "lost", session: "vc_old", app, guild, payload: { reason: "error" } }), { ok: true });
  assert.deepEqual(w.ended, [{ session: "vc_old", reason: "error" }], "the earlier call still ends on camelRun");
  assert.equal(w.total(), 0, "nobody is billed for it here: its own webhook settles it with its bot");
  const { rows } = await w.db.query("select 1 from voice_session_spend where session = 'vc_old'");
  assert.equal(rows.length, 0);
});

test("a late lost callback for an earlier call leaves the newer call's row and connection alone; its own lost ends it", async () => {
  const w = await world();
  await w.db.query("insert into users (id, name) values ('owner-2', 'Other owner')");
  await w.db.query("insert into app_bots (bot, owner) values ('other', 'owner-2')");
  await w.liveCall("vc_new", "other");
  const calls = async () => (await w.db.query("select session from voice_calls where app = $1 and guild = $2", [app, guild])).rows;
  const holds = async () => (await w.db.query("select bot, reason from voice_idle_holds where guild = $1", [guild])).rows;
  const leaves = () => w.gateway.filter(command => command.d?.guild_id === guild && command.d.channel_id === null).length;

  await w.voice.handleCallback({ type: "lost", session: "vc_old", app, guild, payload: { reason: "idle" } });
  assert.deepEqual(w.ended, [{ session: "vc_old", reason: "idle" }], "the earlier call still ends on camelRun");
  assert.deepEqual(await calls(), [{ session: "vc_new" }], "the newer call's row stays");
  assert.equal(leaves(), 0, "the bot stays in the newer call's channel");
  assert.deepEqual(await holds(), [], "no idle hold on the newer call's bot");

  await w.voice.handleCallback({ type: "lost", session: "vc_new", app, guild, payload: { reason: "idle" } });
  assert.deepEqual(await calls(), [], "the call's own lost callback ends it");
  assert.equal(leaves(), 1);
  assert.deepEqual(await holds(), [{ bot: "other", reason: "idle" }]);
});
