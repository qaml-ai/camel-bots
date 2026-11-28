import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { BotEvent } from "../src/types.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { VoiceCalls, type Link, type VoiceOptions } from "../src/app/voice.ts";
import { createVoiceV2 } from "../src/app/voice-v2/index.ts";
import { Opus } from "../src/app/voice-v2/media/opus.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { Shard } from "../src/discord/gateway.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { testDatabase } from "./storage-helpers.ts";
import { fakeCamelRunCalls } from "./voice-v2/fake-camelrun.ts";
import { fakeDiscordVoice } from "./voice-v2/fake-discord-voice.ts";
import { fakeElevenLabs } from "./voice-v2/fake-elevenlabs.ts";
import { sleep, speechPacket, until } from "./voice-v2/voice-fakes.ts";

const app = "500000000000000001";
const guild = "100000000000000001";
const channel = "200000000000000002";
const self = "300000000000000003";
const ana = "400000000000000004";
const bot = "mochi";
const voiceId = "cgSgspJ2msm6clMCkdW9";
const webhookKey = Buffer.from("voice v2 ElevenLabs webhook fixture");
const metadata = { botId: bot, app, guild };

test("ElevenLabs v2 plays Discord audio, reports attributed transcripts and replaces an expired call once", { timeout: 30_000 }, async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const elevenlabs = await fakeElevenLabs(t);
  const discord = await fakeDiscordVoice(t);
  const accepted: BotEvent[] = [];
  const ops: Array<{ op: number; channel: string | null }> = [];
  const creates: Array<{ id: string; body: any }> = [];
  const transcripts: Array<{ id: string; body: any }> = [];
  const ends: Array<{ id: string; body: any }> = [];
  await db.query("insert into discord_bots (bot, name) values ($1, 'Mochi')", [bot]);
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ($1, 'owner')", [bot]);
  await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [bot, guild]);

  const config = { url: "http://run.test", apiKey: "fixture", fetch: (async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/v2/voice/calls") {
      const id = `vc_fixture_${creates.length + 1}`;
      creates.push({ id, body });
      return Response.json({ id, connect: { signedUrl: `${elevenlabs.url}?token=${id}`, conversationId: id }, maxMinutes: 30 }, { status: 201 });
    }
    const [, id, action] = /^\/v2\/voice\/calls\/([^/]+)(?:\/(end|transcript))?$/.exec(path) ?? [];
    if (action === "end") ends.push({ id, body });
    if (action === "transcript") {
      transcripts.push({ id, body });
      if (transcripts.length === 1) return Response.json({ error: "Ended" }, { status: 409 });
      return Response.json({ seq: 1 }, { status: 202 });
    }
    return Response.json({ id });
  }) satisfies typeof fetch };
  const user = { id: ana, username: "ana", global_name: "Ana" };
  const rest: Link["rest"] = {
    get: async <T>(path: string) => {
      if (path === `/channels/${channel}`) return { id: channel, guild_id: guild, type: 2 } as T;
      if (path === "/users/@me") throw new Error("Permission lookup unavailable in fixture");
      return { user } as T;
    },
    post: async <T>() => ({} as T),
  };
  const opts: VoiceOptions = {
    db, node: "voice-v2-test", internalSecret: "internal", sharedAppId: app, directory: new PgBotDirectory(db),
    camelRun: config, restOf: async () => rest, webhookSecret: `whsec_${webhookKey.toString("base64")}`,
    accept: async (_key, events) => { accepted.push(...events); return true; },
    realtimeAgent: async () => ({ agent: "client_fixture", instructions: null, abilities: [] }),
    released: async () => ({ handlers: ["speech"], manifest: { listen: true, speak: true } }),
  };
  const v2 = createVoiceV2({ ...opts, camelRun: new CamelRun(config), objects: new MemoryObjectStore(),
    outbound: { fetchBytes: async () => { throw new Error("No downloads in this test"); } }, elevenlabsEnabled: true });
  t.after(() => v2.close());
  const voice = new VoiceCalls({ ...opts, v2 });
  const shard = Object.create(Shard.prototype) as Shard;
  Object.defineProperty(shard, "live", { value: true });
  shard.command = (op, data) => {
    const { channel_id } = data as { channel_id: string | null };
    ops.push({ op, channel: channel_id });
    if (channel_id) {
      const session_id = `discord-${ops.length}`;
      queueMicrotask(() => {
        voice.dispatch(app, "VOICE_STATE_UPDATE", { guild_id: guild, user_id: self, channel_id, session_id });
        voice.dispatch(app, "VOICE_SERVER_UPDATE", { guild_id: guild, endpoint: discord.endpoint, token: "fixture-token" });
      });
    }
    return true;
  };
  voice.attachShared({ gateway: () => ({ shards: [shard], shardFor: () => shard }), botUserId: async () => self, rest });
  voice.dispatch(app, "GUILD_CREATE", { id: guild, voice_states: [{ user_id: ana, channel_id: channel, member: { user } }] });

  await voice.join(bot, channel, { speak: true, options: { voice: { provider: "elevenlabs", id: voiceId }, language: "en" } });
  const [{ id, body }] = creates;
  assert.equal(body.provider, "elevenlabs");
  assert.equal(body.voice, voiceId);
  assert.equal(body.maxMinutes, 30);
  assert.equal("sdp" in body, false);
  const [{ frames }] = elevenlabs.connections;
  assert.deepEqual(frames[0], { type: "conversation_initiation_client_data",
    conversation_config_override: { tts: { voice_id: voiceId }, agent: { language: "en" } } });

  elevenlabs.send({ type: "ping", ping_event: { event_id: 42, ping_ms: 20 } });
  assert.deepEqual(await until(() => frames.find(frame => frame.type === "pong"), "pong"), { type: "pong", event_id: 42 });

  // An OP 5 alone announces the speaker before Discord sends any audio.
  const sendSpeaker = () => discord.speak(ana, 7000, Array.from({ length: 15 }, (_, i) => speechPacket(i)), 20);
  await discord.speak(ana, 7000, []);
  const note = await until(() => frames.find(frame => frame.type === "contextual_update"), "speaker note");
  assert.deepEqual(note, { type: "contextual_update", text: "[Ana]" });
  await sendSpeaker();
  const audio = frames.filter(frame => frame.user_audio_chunk).map(frame => Buffer.from(frame.user_audio_chunk, "base64"));
  const nonSilent = audio.filter(frame => frame.some(byte => byte !== 0));
  assert.ok(nonSilent.length > 0);
  assert.ok(nonSilent.every(frame => frame.length === 960 * 2 / 3));

  const transcript = (text: string) => elevenlabs.send({ type: "user_transcript", user_transcription_event: { user_transcript: text } });
  transcript("first transcript");
  await until(() => transcripts.length === 1, "first transcript");
  await sendSpeaker();
  transcript("hello");
  await until(() => transcripts.length === 2, "second transcript after 409");
  assert.equal(transcripts[1].id, id);
  const { speaker, text, startedAt, endedAt } = transcripts[1].body;
  assert.equal(speaker, ana);
  assert.equal(text, "hello");
  assert.ok(startedAt > 0 && endedAt >= startedAt);
  assert.equal(accepted.length, 0);
  const webhook = async (type: string, fields: object) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const payload = JSON.stringify({ id: type, type, created: Number(timestamp),
      data: { session: id, provider: "elevenlabs", metadata, ...fields } });
    const signature = createHmac("sha256", `whsec_${webhookKey.toString("base64")}`).update(`${timestamp}.${payload}`).digest("hex");
    const response = await voice.webhook(new Request("http://test/webhooks/camelrun", { method: "POST", body: payload,
      headers: { "x-camelrun-signature": `t=${timestamp},v1=${signature}` } }));
    assert.equal(response.status, 204);
  };
  await webhook("voice.utterance", { speakerId: speaker, text, startedAt, endedAt, seq: 1, reported: "client" });
  const [event] = accepted;
  assert.equal(event.kind, "speech");
  assert.equal(event.user?.id, ana);
  assert.equal(event.text, "hello");
  assert.equal(event.startedAt, startedAt);

  await webhook("voice.agent.replied", { late: true, reply: "Late fixture answer" });
  assert.ok(await until(() => frames.find(frame => frame.text === "[The agent's late reply] Late fixture answer"), "late reply note"));

  const pcm = Buffer.alloc(960 * 50);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(10_000 * Math.sin(i * Math.PI / 40)), i * 2);
  elevenlabs.send({ type: "audio", audio_event: { event_id: 1, audio_base_64: pcm.toString("base64") } });
  const opus = new Opus(48_000, 2, "audio");
  try {
    const packet = await until(() => discord.spoken().find(packet => packet.length > 3), "Discord Opus playback");
    assert.equal(opus.decode(packet).length, 960 * 2 * 2);
  } finally { opus.delete(); }
  elevenlabs.send({ type: "interruption", interruption_event: { event_id: 1 } });
  elevenlabs.send({ type: "audio", audio_event: { event_id: 1, audio_base_64: pcm.toString("base64") } });
  await until(() => discord.speakingStates.at(-1) === 0, "Discord playback stops");
  const played = discord.spoken().filter(packet => packet.length > 3).length;
  assert.ok(played < 50);
  await sleep(150);
  assert.equal(discord.spoken().filter(packet => packet.length > 3).length, played);

  elevenlabs.end();
  await until(async () => creates.length === 2 && (await voice.list(bot)).length === 1, "replacement call is live");
  assert.deepEqual(ends, [{ id, body: { reason: "max_duration" } }]);
  assert.deepEqual(ops, [{ op: 4, channel }, { op: 4, channel: null }, { op: 4, channel }]);
  assert.notEqual(creates[1].id, id);
  assert.deepEqual(creates[1].body, body);
  await webhook("voice.session.ended", { reason: "max_duration", costUsd: 0 });
  assert.equal((await voice.list(bot)).length, 1);
  elevenlabs.end();
  await until(async () => (await voice.list(bot)).length === 0, "replacement leaves");
  assert.equal(creates.length, 2);
  assert.deepEqual(ends[1], { id: creates[1].id, body: { reason: "max_duration" } });
  assert.deepEqual(ops.at(-1), { op: 4, channel: null });
});

test("ElevenLabs bots route to OpenAI Realtime by default when elevenlabsEnabled is false", { timeout: 30_000 }, async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const run = await fakeCamelRunCalls(t);
  const discord = await fakeDiscordVoice(t);
  const fallbackBot = "mochi_fallback";
  await db.query("insert into discord_bots (bot, name) values ($1, 'MochiFallback')", [fallbackBot]);
  await db.query("insert into users (id, name) values ('owner_fb', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ($1, 'owner_fb')", [fallbackBot]);
  await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [fallbackBot, guild]);

  const user = { id: ana, username: "ana", global_name: "Ana" };
  const rest: Link["rest"] = {
    get: async <T>(path: string) => {
      if (path === `/channels/${channel}`) return { id: channel, guild_id: guild, type: 2 } as T;
      if (path === "/users/@me") throw new Error("Permission lookup unavailable in fixture");
      return { user } as T;
    },
    post: async <T>() => ({} as T),
  };
  const opts: VoiceOptions = {
    db, node: "voice-v2-fallback-test", internalSecret: "internal", sharedAppId: app, directory: new PgBotDirectory(db),
    camelRun: run.config, restOf: async () => rest, webhookSecret: `whsec_${webhookKey.toString("base64")}`,
    accept: async () => true,
    realtimeAgent: async () => ({ agent: "client_fixture", instructions: null, abilities: [] }),
    released: async () => ({ handlers: ["speech"], manifest: { listen: true, speak: true } }),
  };
  // Default: elevenlabsEnabled omitted (false)
  const v2 = createVoiceV2({ ...opts, camelRun: new CamelRun(run.config), objects: new MemoryObjectStore(),
    outbound: { fetchBytes: async () => { throw new Error("No downloads in this test"); } } });
  t.after(() => v2.close());
  const voice = new VoiceCalls({ ...opts, v2 });
  const shard = Object.create(Shard.prototype) as Shard;
  Object.defineProperty(shard, "live", { value: true });
  shard.command = (_op, data) => {
    const { channel_id } = data as { channel_id: string | null };
    if (channel_id) {
      queueMicrotask(() => {
        voice.dispatch(app, "VOICE_STATE_UPDATE", { guild_id: guild, user_id: self, channel_id, session_id: "discord-fb-1" });
        voice.dispatch(app, "VOICE_SERVER_UPDATE", { guild_id: guild, endpoint: discord.endpoint, token: "fixture-token" });
      });
    }
    return true;
  };
  voice.attachShared({ gateway: () => ({ shards: [shard], shardFor: () => shard }), botUserId: async () => self, rest });
  voice.dispatch(app, "GUILD_CREATE", { id: guild, voice_states: [{ user_id: ana, channel_id: channel, member: { user } }] });

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => logs.push(String(args[0]));
  try {
    await voice.join(fallbackBot, channel, { speak: true, options: { voice: { provider: "elevenlabs", id: voiceId }, language: "en" } });
  } finally {
    console.log = origLog;
  }

  const createCall = run.calls.find(c => c.path === "/v2/voice/calls");
  assert.ok(createCall, "expected OpenAI createVoiceCall");
  assert.equal(createCall.body.provider, "openai");
  assert.equal(createCall.body.voice, "alloy");
  assert.equal(typeof createCall.body.sdp, "string");

  const fallbackEntry = logs.map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(entry => entry?.type === "voice_v2_provider_fallback");
  assert.deepEqual(fallbackEntry, {
    type: "voice_v2_provider_fallback",
    bot: fallbackBot,
    from: "elevenlabs",
    to: "openai",
    voice: "alloy",
  });

  // voice_calls.options must store the effective OpenAI voice string (not the elevenlabs object).
  const { rows: [callRow] } = await db.query<{ options: { voice: unknown } }>(
    "select options from voice_calls where bot = $1 and guild = $2",
    [fallbackBot, guild],
  );
  assert.equal(callRow?.options.voice, "alloy");

  // Cleanly leaves as an OpenAI call.
  await voice.leave(fallbackBot, guild);
  assert.equal((await voice.list(fallbackBot)).length, 0);

  // Also verify known OpenAI/bot voice id maps cleanly via callVoice() when routed from elevenlabs.
  const run2 = await fakeCamelRunCalls(t);
  const opts2: VoiceOptions = { ...opts, camelRun: run2.config };
  const v2b = createVoiceV2({ ...opts2, camelRun: new CamelRun(run2.config), objects: new MemoryObjectStore(),
    outbound: { fetchBytes: async () => { throw new Error("No downloads in this test"); } } });
  t.after(() => v2b.close());
  const voice2 = new VoiceCalls({ ...opts2, v2: v2b });
  const shard2 = Object.create(Shard.prototype) as Shard;
  Object.defineProperty(shard2, "live", { value: true });
  shard2.command = (_op, data) => {
    const { channel_id } = data as { channel_id: string | null };
    if (channel_id) {
      queueMicrotask(() => {
        voice2.dispatch(app, "VOICE_STATE_UPDATE", { guild_id: guild, user_id: self, channel_id, session_id: "discord-fb-2" });
        voice2.dispatch(app, "VOICE_SERVER_UPDATE", { guild_id: guild, endpoint: discord.endpoint, token: "fixture-token" });
      });
    }
    return true;
  };
  voice2.attachShared({ gateway: () => ({ shards: [shard2], shardFor: () => shard2 }), botUserId: async () => self, rest });
  voice2.dispatch(app, "GUILD_CREATE", { id: guild, voice_states: [{ user_id: ana, channel_id: channel, member: { user } }] });
  await voice2.join(fallbackBot, channel, { speak: true, options: { voice: { provider: "elevenlabs", id: "aria" } } });
  const createCall2 = run2.calls.find(c => c.path === "/v2/voice/calls");
  assert.equal(createCall2?.body.provider, "openai");
  assert.equal(createCall2?.body.voice, "coral");
  await voice2.leave(fallbackBot, guild);
});
