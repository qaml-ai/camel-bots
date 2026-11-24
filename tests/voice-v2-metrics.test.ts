import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { CamelRun } from "../src/app/camelrun.ts";
import { verifyWebhook } from "../src/app/voice.ts";
import { callEndedLine, VoiceService } from "../src/app/voice-v2/service.ts";

test("the call-ended line carries ids and numbers only, with cost per minute and the first-audio median", () => {
  const call = { session: "vc_fixture", bot: "bot_1", guild: "100000000000000001", options: { rejoined: true } };
  const line = callEndedLine(call, "openai", {
    reason: "channel_empty", startedAt: 1_000_000, endedAt: 1_000_000 + 4 * 60_000, turns: 6, asks: 2, audioSeconds: 41.5, costUsd: 0.12,
    text: "never copied", metadata: { secret: "never copied" },
  }, [900, 1200, 700]);
  assert.deepEqual(line, {
    call: "vc_fixture", provider: "openai", bot: "bot_1", guild: "100000000000000001", reason: "channel_empty", minutes: 4,
    turns: 6, asks: 2, audioSeconds: 41.5, costUsd: 0.12, costPerMinute: 0.03, firstAudioP50Ms: 900, responses: 3, rejoined: true,
  });
  assert.ok(!JSON.stringify(line).includes("never copied"));
  // Nothing measured, nothing to divide by: nulls, never NaN or Infinity.
  assert.deepEqual(callEndedLine({ ...call, options: {} }, "elevenlabs", { reason: "max_duration" }, []), {
    call: "vc_fixture", provider: "elevenlabs", bot: "bot_1", guild: "100000000000000001", reason: "max_duration", minutes: null,
    turns: null, asks: null, audioSeconds: null, costUsd: null, costPerMinute: null, firstAudioP50Ms: null, responses: 0, rejoined: false,
  });
});

test("CamelRun routes native v2 agt_ voice calls to /v2/voice/calls and verifies v2 webhook signatures", async () => {
  const seen: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const client = new CamelRun({
    url: "https://legacy.test",
    apiKey: "v1-key",
    v2: { tenantId: "t_v2", apiKey: "v2-key" },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({
        url,
        method: init?.method ?? "GET",
        auth: new Headers(init?.headers).get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.endsWith("/voice/calls")) return Response.json({ id: "vc_1234567890abcdef12345678", connect: { sdpAnswer: "v=0" } }, { status: 201 });
      if (url.endsWith("/transcript")) return Response.json({ seq: 1 }, { status: 202 });
      return Response.json({ ok: true });
    }) as typeof fetch,
  });

  const created = await client.createVoiceCall({
    agent: "agt_abc12345",
    provider: "openai",
    sdp: "v=0\r\n",
    interruptResponse: false,
    subject: "discord:1",
  });
  assert.equal(created.id, "vc_1234567890abcdef12345678");
  await client.updateVoiceCall(created.id, { speakers: { u1: "Ana" } });
  await client.voiceTranscript(created.id, { speaker: "u1", text: "hi" });
  await client.endVoiceCall(created.id, "requested");

  assert.deepEqual(seen.map(s => `${s.method} ${s.url} (${s.auth})`), [
    "POST https://run.camelai.com/v2/voice/calls (Bearer v2-key)",
    "PATCH https://run.camelai.com/v2/voice/calls/vc_1234567890abcdef12345678 (Bearer v2-key)",
    "POST https://run.camelai.com/v2/voice/calls/vc_1234567890abcdef12345678/transcript (Bearer v2-key)",
    "POST https://run.camelai.com/v2/voice/calls/vc_1234567890abcdef12345678/end (Bearer v2-key)",
  ]);

  const secret = "whsec_test_v2_secret";
  const body = JSON.stringify({ id: "evt_1", type: "voice.session.ended", data: { session: "vc_1" } });
  const now = 1_700_000_000_000;
  const ts = Math.floor(now / 1000);
  const sig = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
  assert.equal(verifyWebhook(body, new Headers({ "x-camelrun-signature": `t=${ts},v1=${sig}` }), secret, now), true);
  assert.equal(verifyWebhook(body, new Headers({ "x-camelrun-signature": `t=${ts},v1=${"0".repeat(64)}` }), secret, now), false);
  assert.equal(verifyWebhook(body, new Headers({ "x-camelrun-signature": `t=${ts - 600},v1=${sig}` }), secret, now), false);
});

test("VoiceService.handle and webhook degrade gracefully on attribution, metrics, and note during teardown", async () => {
  const accepted: unknown[] = [];
  const fakeDb = {
    query: async (sql: string) => {
      if (sql.includes("from voice_calls where session")) {
        return {
          rows: [{
            session: "vc_ending_1", bot: "bot_1", app: "500000000000000001", guild: "100000000000000001",
            channel: "200000000000000002", node: "gone-node", speak: true, state: "live",
            options: { voice: { provider: "elevenlabs", id: "v1" } }, created_at: new Date(),
          }],
        };
      }
      // Dead/gone node lookup returns empty rows.
      return { rows: [] };
    },
  } as any;
  const service = new VoiceService({
    db: fakeDb, node: "node-a", internalSecret: "sec",
    directory: { bot: async () => ({ name: "Mochi" }) } as any,
    camelRun: {} as any, objects: {} as any, outbound: {} as any,
    restOf: async () => ({ get: async () => null, post: async () => ({}) }) as any,
    accept: async (_key, events) => { accepted.push(...events); return true; },
    released: async () => ({ handlers: ["speech"], manifest: { listen: true, speak: true } }),
  });

  // 1. handle() returns null (never throws) for attribution, metrics, and note when call is not held.
  for (const command of [
    { op: "attribution" as const, text: "hello", seq: 1 },
    { op: "metrics" as const },
    { op: "note" as const, text: "late reply" },
  ]) {
    assert.equal(await service.handle({ app: "500000000000000001", guild: "100000000000000001", session: "vc_gone", command }), null);
  }

  // 2. handle() also returns null for attribution, metrics, and note when held.ending is true.
  (service as any).calls.set("500000000000000001:100000000000000001", {
    call: { session: "vc_ending_1", app: "500000000000000001", guild: "100000000000000001", options: {} },
    ending: true,
    worker: { send: async () => { throw new Error("should not reach worker while ending"); } },
  });
  for (const command of [
    { op: "attribution" as const, text: "hello", seq: 1 },
    { op: "metrics" as const },
    { op: "note" as const, text: "late reply" },
  ]) {
    assert.equal(await service.handle({ app: "500000000000000001", guild: "100000000000000001", session: "vc_ending_1", command }), null);
  }
  await assert.rejects(
    service.handle({ app: "500000000000000001", guild: "100000000000000001", session: "vc_ending_1", command: { op: "stop" } }),
    /The voice call is ending/,
  );

  // 3. webhook() swallows transient note/attribution errors when the holding node is gone (never 500s).
  assert.equal(await service.webhook({
    id: "evt_late_reply", type: "voice.agent.replied",
    data: { session: "vc_ending_1", provider: "elevenlabs", metadata: { botId: "bot_1" }, late: true, reply: "sorry I was late" },
  }), true);

  const openaiDb = {
    query: async (sql: string) => {
      if (sql.includes("from voice_calls where session")) {
        return {
          rows: [{
            session: "vc_ending_2", bot: "bot_1", app: "500000000000000001", guild: "100000000000000001",
            channel: "200000000000000002", node: "gone-node", speak: true, state: "live",
            options: {}, created_at: new Date(),
          }],
        };
      }
      return { rows: [] };
    },
  } as any;
  const openaiService = new VoiceService({
    db: openaiDb, node: "node-a", internalSecret: "sec",
    directory: { bot: async () => ({ name: "Mochi" }) } as any,
    camelRun: {} as any, objects: {} as any, outbound: {} as any,
    restOf: async () => ({ get: async () => null, post: async () => ({}) }) as any,
    accept: async (_key, events) => { accepted.push(...events); return true; },
    released: async () => ({ handlers: ["speech"], manifest: { listen: true, speak: true } }),
  });
  assert.equal(await openaiService.webhook({
    id: "evt_late_utt", type: "voice.utterance",
    data: { session: "vc_ending_2", provider: "openai", metadata: { botId: "bot_1" }, text: "hello there", seq: 1, seconds: 0.4 },
  }), true);
  assert.equal(accepted.length, 1);
});
