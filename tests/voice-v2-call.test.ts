import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { RtpHeader, RtpPacket } from "werift";
import type { BotEvent } from "../src/types.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { VoiceCalls, type Link, type VoiceOptions } from "../src/app/voice.ts";
import { createVoiceV2 } from "../src/app/voice-v2/index.ts";
import { resolveVoiceEndReason, VoiceService, type Dependencies } from "../src/app/voice-v2/service.ts";
import { HostError } from "../src/discord/index.ts";
import { Opus } from "../src/app/voice-v2/media/opus.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { Shard } from "../src/discord/gateway.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { testDatabase } from "./storage-helpers.ts";
import { fakeDiscordVoice } from "./voice-v2/fake-discord-voice.ts";
import { fakeCamelRunCalls } from "./voice-v2/fake-camelrun.ts";
import { sleep, speechPacket, until } from "./voice-v2/voice-fakes.ts";

const app = "500000000000000001";
const guild = "100000000000000001";
const channel = "200000000000000002";
const self = "300000000000000003";
const ana = "400000000000000004";
const ben = "400000000000000005";
const agent = "client_fixture";
const secret = Buffer.from("voice v2 webhook fixture");
const bot = "mochi";

test("the v2 call owns Discord audio, brokered WebRTC, webhook delivery and leave", { timeout: 60_000 }, async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const run = await fakeCamelRunCalls(t);
  const discord = await fakeDiscordVoice(t);
  const objects = new MemoryObjectStore();
  const accepted: BotEvent[] = [];
  const ops: Array<{ op: number; d: any }> = [];
  const notices: string[] = [];
  await db.query("insert into discord_bots (bot, name) values ($1, 'Mochi')", [bot]);
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ($1, 'owner')", [bot]);
  await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [bot, guild]);
  const rest: Link["rest"] = {
    get: async <T>(path: string) => {
      if (path === `/channels/${channel}`) return { id: channel, guild_id: guild, type: 2 } as T;
      if (path === "/users/@me") throw new Error("Permission lookup unavailable in fixture");
      return { id: ana, user: { id: ana, username: "ana", global_name: "Ana" } } as T;
    },
    post: async <T>(_path: string, options?: { body?: unknown }) => { notices.push((options?.body as { content: string }).content); return {} as T; },
  };
  const opts: VoiceOptions = {
    db, node: "voice-v2-test", internalSecret: "internal", sharedAppId: app, directory: new PgBotDirectory(db),
    camelRun: run.config, restOf: async () => rest, webhookSecret: `whsec_${secret.toString("base64")}`,
    accept: async (_key, events) => { accepted.push(...events); return true; },
    realtimeAgent: async () => ({ agent, instructions: null, abilities: [] }),
    released: async () => ({ handlers: ["speech", "recording"], manifest: { listen: true, speak: true, wakeWords: ["Hey Mochi"] } }),
  };
  const deps: Dependencies = { ...opts, camelRun: new CamelRun(run.config), objects, outbound: { fetchBytes: async () => { throw new Error("No downloads in this test"); } } };
  const v2 = createVoiceV2(deps);
  const voice = new VoiceCalls({ ...opts, v2 });
  t.after(() => v2.close());

  const webhook = async (id: string, type: string, fields: object) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ id, type, created: Number(timestamp), data: { session: "vc_fixture", provider: "openai", metadata: { botId: bot }, ...fields } });
    const signature = createHmac("sha256", opts.webhookSecret).update(`${timestamp}.${body}`).digest("hex");
    const result = await voice.webhook(new Request("http://test/webhooks/camelrun", { method: "POST", body,
      headers: { "x-camelrun-signature": `t=${timestamp},v1=${signature}` } }));
    assert.equal(result.status, 204);
  };
  const member = (id: string, name: string) => ({ user_id: id, channel_id: channel, member: { user: { id, username: name.toLowerCase(), global_name: name } } });
  voice.dispatch(app, "GUILD_CREATE", { id: guild, voice_states: [member(ana, "Ana")] });
  const link: Link = {
    botUserId: self, rest,
    command(op, d: any) {
      ops.push({ op, d });
      if (d.channel_id) queueMicrotask(() => {
        voice.dispatch(app, "VOICE_STATE_UPDATE", { guild_id: guild, user_id: self, channel_id: channel, session_id: "fixture-session" });
        voice.dispatch(app, "VOICE_SERVER_UPDATE", { guild_id: guild, endpoint: discord.endpoint, token: "fixture-token" });
      });
      return true;
    },
  };
  const shard = Object.create(Shard.prototype) as Shard;
  Object.defineProperty(shard, "live", { value: true });
  shard.command = link.command;
  voice.attachShared({ gateway: () => ({ shards: [shard], shardFor: () => shard }), botUserId: async () => self, rest });
  // Credit can run out at the gateway after the first join check. Its refusal comes back through VoiceCalls.
  const credits = new EndUserCredits({ db, camelRun: run.config, botDailyUsd: 1, builderDailyUsd: 1, triageDailyUsd: 1,
    monthlyFreeTier: "team", team: ["owner"] });
  const refusal = { endUser: "owner", bucket: `bot:${bot}`, reason: "balance" as const, message: "Out of credit" };
  t.mock.method(credits, "remaining", async () => ({ allowed: false, enabled: true, rawUsd: 0, refusal }));
  t.mock.method(credits, "refusal", async () => refusal);
  const used = { name: "HostError", limit: "day", backAt: Date.UTC(2026, 11, 1),
    message: "This bot's owner has used this month's free AI for their bots. It comes back on December 1, or as soon as they buy credits." };
  deps.credits = credits;
  const clock = t.mock.method(Date, "now", () => Date.UTC(2026, 10, 17, 18));
  await assert.rejects(voice.join(bot, channel, { speak: true }), used);
  await db.query(`insert into voice_calls (app, guild, bot, channel, state, session, node, v2, speak)
    values ($1, $2, $3, $4, 'live', 'vc_credit', $5, true, true)`, [app, guild, bot, channel, opts.node]);
  await assert.rejects(voice.say(bot, guild, "hi"), used);
  await db.query("delete from voice_calls where session = 'vc_credit'");
  clock.mock.restore();
  delete deps.credits;
  assert.deepEqual(await voice.join(bot, channel, { speak: true, records: true, options: { language: "en" } }), { guild, channel });
  const created = run.calls[0].body;
  assert.equal(created.agent, agent);
  assert.equal(created.provider, "openai");
  assert.match(created.sdp, /opus\/48000\/2/i);
  assert.deepEqual(created.speakers, { [ana]: "Ana" });
  assert.deepEqual(created.metadata, { botId: bot, app, guild });
  assert.equal(ops[0].op, 4);
  assert.equal(ops[0].d.channel_id, channel);
  assert.equal(notices.length, 1);
  assert.equal(run.ready(), true);
  assert.equal(discord.connected(), true);
  await until(() => run.rtp.length > 0, "the peer receives Opus RTP");
  const decode = new Opus(48_000, 1, "voip");
  try { assert.equal(decode.decode(run.rtp[0].payload).byteLength, 1920); }
  finally { decode.delete(); }

  const encoder = new Opus(48_000, 1, "voip");
  t.after(() => encoder.delete());
  let sequence = 0;
  async function providerFrames(pcm: Buffer, frames: number) {
    for (let i = 0; i < frames; i++) {
      const header = new RtpHeader({ payloadType: 96, ssrc: 9001, sequenceNumber: sequence, timestamp: sequence * 960 });
      sequence++;
      run.outgoing.writeRtp(new RtpPacket(header, encoder.encode(pcm, 960)));
      await sleep(20);
    }
  }
  const silence = Buffer.alloc(1920);
  await providerFrames(silence, 55);
  assert.equal(discord.spoken().length, 0, "idle OpenAI RTP should not start Discord speech");

  // A tool response may be active without opening an audio buffer. The uploaded track still plays.
  run.send({ type: "response.created", response: { id: "tool_only" } });
  const idle = providerFrames(silence, 60);
  await voice.play(bot, guild, { bytes: readFileSync(new URL("./voice-v2/fixtures/audio/tone.wav", import.meta.url)) });
  await until(() => discord.spoken().length > 5, "the uploaded track played into Discord during a silent response");
  await until(async () => !(await voice.audio(bot, guild)).playing, "the uploaded track finished");
  await idle;
  run.send({ type: "response.done", response: { id: "tool_only", status: "completed" } });

  // The audio buffer continues after generation ends and closes when it drains.
  const beforeSpeech = discord.spoken().length;
  run.send({ type: "response.created", response: { id: "response_test" } });
  run.send({ type: "output_audio_buffer.started", response_id: "response_test" });
  await sleep(30);
  const pcm = Buffer.alloc(1920);
  for (let i = 0; i < 960; i++) pcm.writeInt16LE(Math.trunc(Math.sin(i * Math.PI / 80) * 10000), i * 2);
  await providerFrames(pcm, 12);
  run.send({ type: "response.done", response: { id: "response_test", status: "completed" } });
  await providerFrames(pcm, 25);
  run.send({ type: "output_audio_buffer.stopped", response_id: "response_test" });
  await until(() => discord.spoken().length - beforeSpeech >= 30, "OpenAI audio including the response tail played into Discord");
  await until(() => discord.speakingStates.at(-1) === 0, "Discord speech stopped after the output buffer drained");
  const afterSpeech = discord.spoken().length;
  await providerFrames(silence, 55);
  assert.equal(discord.spoken().length, afterSpeech, "idle RTP after playback should stay quiet");

  async function utterance(seq: number, text: string, speakers: string[]) {
    const item_id = `item_${seq}`;
    run.send({ type: "input_audio_buffer.speech_started", item_id });
    await sleep(30);
    await Promise.all(speakers.map(id => discord.speak(id, id === ana ? 7000 : 7001, Array.from({ length: 15 }, (_, i) => speechPacket(i)), 20)));
    run.send({ type: "input_audio_buffer.speech_stopped", item_id });
    run.send({ type: "conversation.item.input_audio_transcription.completed", item_id, transcript: text });
    await until(async () => {
      const value = await v2.handle({ app, guild, session: "vc_fixture", command: { op: "attribution", seq, text } });
      return value;
    }, "local utterance attribution");
    await webhook(`utterance_${seq}`, "voice.utterance", { seq, text, seconds: 0.3, reported: "sideband" });
    await sleep(150);
  }

  await utterance(1, "Hey Mochi, hello", [ana]);
  assert.ok(run.events.some(event => event.item?.content[0].text === "[Ana]"));
  voice.dispatch(app, "VOICE_STATE_UPDATE", { guild_id: guild, ...member(ben, "Ben") });
  await until(() => run.calls.find(call => call.method === "PATCH" && call.body.speakers[ben] === "Ben"), "speaker names patched");
  await utterance(2, "two people", [ana, ben]);
  assert.ok(run.events.some(event => event.item?.content[0].text === "[Ana and Ben, at once]"));
  await utterance(3, "nobody attributed", []);
  const speeches = accepted.filter(event => event.kind === "speech");
  assert.equal(speeches.length, 3);
  assert.equal(speeches[0].user.id, ana);
  assert.equal(speeches[0].addressed, true);
  assert.deepEqual(speeches[1].user, { id: "unknown", name: "Unknown speaker" });
  assert.equal(speeches[1].addressed, false);
  assert.deepEqual(speeches[2].user, { id: "unknown", name: "Unknown speaker" });

  const logged: string[] = [];
  const previousLog = console.log;
  console.log = (...args) => { logged.push(String(args[0])); previousLog(...args); };
  try { await webhook("reply", "voice.agent.replied", { outcome: "ok", ms: 78, late: true, reply: "fixture answer" }); }
  finally { console.log = previousLog; }
  assert.ok(logged.some(line => JSON.parse(line).type === "voice_agent_replied" && JSON.parse(line).late === true));
  await voice.say(bot, guild, "Say this now");
  assert.equal(run.calls.find(call => call.path === "/v2/speech")?.body.text, "Say this now");
  await until(() => run.events.find(event => event.item?.content[0].text === "[You said this aloud just now, as the bot's code had you say it] Say this now"), "speech note after playback");
  const recording = await voice.recordStart(bot, guild, { tracks: "speakers" });
  await discord.speak(ana, 7000, Array.from({ length: 20 }, (_, i) => speechPacket(i)), 20);
  const view = await voice.recordStop(bot, guild);
  assert.equal(view.id, recording.id);
  assert.ok(view.files.length);
  assert.deepEqual(await voice.recording(bot, view.id), view);
  const audio = await voice.recordingFile(bot, view.id, view.files[0].name, 1024 * 1024);
  assert.equal(Buffer.from(audio).subarray(0, 4).toString(), "OggS");
  assert.deepEqual(await voice.deleteRecording(bot, view.id), { deleted: true });

  // The canary's latency line: Ana's last packet (the recording above) to the first frame of the next answer that plays.
  // The worker thread's console.log reaches this process's stdout stream, not its console: hook the stream.
  const latencyLogged: string[] = [];
  const beforeLatency = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    latencyLogged.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return (beforeLatency as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    const beforeReply = discord.spoken().length;
    run.send({ type: "response.created", response: { id: "response_two" } });
    run.send({ type: "output_audio_buffer.started", response_id: "response_two" });
    await sleep(30);
    await providerFrames(pcm, 5);
    run.send({ type: "response.done", response: { id: "response_two", status: "cancelled" } });
    run.send({ type: "output_audio_buffer.cleared", response_id: "response_two" });
    await until(() => latencyLogged.some(line => line.includes("voice_v2_first_audio_ms")), "the first-audio line");
    await until(() => discord.spoken().length - beforeReply >= 5, "the next response played into Discord");
    await until(() => discord.speakingStates.at(-1) === 0, "Discord speech stopped after the output buffer cleared");
    const afterClear = discord.spoken().length;
    await providerFrames(silence, 55);
    assert.equal(discord.spoken().length, afterClear, "idle RTP after clearing should stay quiet");
  } finally { process.stdout.write = beforeLatency; }
  const latency = latencyLogged.flatMap(chunk => chunk.split("\n")).filter(line => line.includes("voice_v2_first_audio_ms")).map(line => JSON.parse(line.slice(line.indexOf("{"))));
  assert.equal(latency.length, 1);
  assert.equal(latency[0].call, "vc_fixture");
  assert.equal(latency[0].provider, "openai");
  assert.equal(latency[0].response, "response_two");
  assert.ok(latency[0].ms >= 0 && latency[0].ms <= 60_000, `ms ${latency[0].ms}`);
  assert.ok(!latencyLogged.some(line => line.includes("Hey Mochi") || line.includes("Say this now")), "no transcript text in log lines");
  assert.deepEqual(await v2.handle({ app, guild, session: "vc_fixture", command: { op: "metrics" } }), { firstAudioMs: [latency[0].ms] });

  assert.deepEqual(await voice.leave(bot, guild), { left: true });
  assert.deepEqual(run.calls.at(-1)?.body, { reason: "requested" });
  assert.equal(run.calls.at(-1)?.path, "/v2/voice/calls/vc_fixture/end");
  assert.equal(ops.at(-1)?.d.channel_id, null);
  assert.equal((await db.query("select * from voice_calls where bot = $1", [bot])).rowCount, 0);
});

test("voice v2 preserves non-error terminal reasons (budget/empty/max_duration) over channel-close error races and handles /internal/voice-v2 409 errors cleanly", async t => {
  assert.equal(resolveVoiceEndReason("error", "budget"), "budget");
  assert.equal(resolveVoiceEndReason("error", "max_duration"), "max_duration");
  assert.equal(resolveVoiceEndReason("error", "requested"), "requested");
  assert.equal(resolveVoiceEndReason("error", "idle"), "idle");
  assert.equal(resolveVoiceEndReason("error", "empty"), "empty");
  assert.equal(resolveVoiceEndReason("empty", "error"), "empty");
  assert.equal(resolveVoiceEndReason("requested", "error"), "requested");
  assert.equal(resolveVoiceEndReason("error", null), "error");

  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into discord_bots (bot, name) values ($1, 'Mochi')", [bot]);
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ($1, 'owner')", [bot]);
  await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [bot, guild]);

  const v2 = new VoiceService({
    db,
    node: "voice-v2-node-a",
    internalSecret: "internal",
    directory: new PgBotDirectory(db),
    restOf: async () => ({ get: async () => ({}) as never, post: async () => ({}) as never }),
    accept: async () => true,
    camelRun: new CamelRun({ url: "https://camelrun.test", apiKey: "k", fetch: async () => Response.json({}) }),
    objects: new MemoryObjectStore(),
    outbound: { fetchBytes: async () => { throw new Error("unused"); } },
    fetch: async () => Response.json({ error: "The node is no longer holding this voice call" }, { status: 409 }),
  });
  t.after(() => v2.close());

  // 1. Webhook settles `budget` first, then a lagging `error` settlement arrives: must keep `budget` in voice_sessions_ended.
  const budgetSession = "vc_budget_race_1";
  await v2.webhook({
    id: "evt_budget_1",
    type: "voice.session.ended",
    data: {
      session: budgetSession,
      provider: "openai",
      metadata: { botId: bot, guild },
      reason: "budget",
      costUsd: 0.42,
      startedAt: Date.now() - 60_000,
      endedAt: Date.now(),
      turns: 4,
      audioSeconds: 20,
    },
  });
  await v2.webhook({
    id: "evt_error_late_1",
    type: "voice.session.ended",
    data: {
      session: budgetSession,
      provider: "openai",
      metadata: { botId: bot, guild },
      reason: "error",
      costUsd: 0.42,
      startedAt: Date.now() - 60_000,
      endedAt: Date.now(),
      turns: 4,
      audioSeconds: 20,
    },
  });
  const { rows: [budgetRow] } = await db.query<{ reason: string }>(
    "select reason from voice_sessions_ended where session = $1",
    [budgetSession],
  );
  assert.equal(budgetRow?.reason, "budget", "must not overwrite budget with error");

  // 2. Local channel-close writes `error` first, then camelRun webhook arrives with `budget`: must upgrade to `budget`.
  const upgradeSession = "vc_budget_race_2";
  await v2.webhook({
    id: "evt_error_early_2",
    type: "voice.session.ended",
    data: {
      session: upgradeSession,
      provider: "openai",
      metadata: { botId: bot, guild },
      reason: "error",
      costUsd: 0.1,
      startedAt: Date.now() - 30_000,
      endedAt: Date.now(),
      turns: 2,
      audioSeconds: 10,
    },
  });
  await v2.webhook({
    id: "evt_budget_late_2",
    type: "voice.session.ended",
    data: {
      session: upgradeSession,
      provider: "openai",
      metadata: { botId: bot, guild },
      reason: "budget",
      costUsd: 0.15,
      startedAt: Date.now() - 30_000,
      endedAt: Date.now(),
      turns: 3,
      audioSeconds: 12,
    },
  });
  const { rows: [upgradedRow] } = await db.query<{ reason: string }>(
    "select reason from voice_sessions_ended where session = $1",
    [upgradeSession],
  );
  assert.equal(upgradedRow?.reason, "budget", "must upgrade error to budget when camelRun reports budget");

  // 3. Cross-node `/internal/voice-v2` 409 HostError response propagates cleanly as HostError.
  await db.query("insert into nodes (node, session, expires_at) values ('voice-v2-node-b', 'sess-b', now() + interval '5 minutes')");
  await db.query("insert into app_nodes (node, url) values ('voice-v2-node-b', 'http://peer.internal:8080')");
  await assert.rejects(
    v2.command(
      { app, guild, bot, channel, node: "voice-v2-node-b", state: "live", session: "vc_remote", created_at: new Date(), speak: true, options: {}, recording: null },
      { op: "say", pcm: new Uint8Array([1, 2, 3]), text: "hi" },
    ),
    (err: unknown) => err instanceof HostError && err.message === "The node is no longer holding this voice call",
  );
});
