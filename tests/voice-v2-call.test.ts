import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { RtpHeader, RtpPacket } from "werift";
import type { BotEvent } from "../src/types.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { VoiceCalls, type Link, type VoiceOptions } from "../src/app/voice.ts";
import { createVoiceV2 } from "../src/app/voice-v2/index.ts";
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
  const v2 = createVoiceV2({ ...opts, camelRun: new CamelRun(run.config), objects, outbound: { fetchBytes: async () => { throw new Error("No downloads in this test"); } } });
  const voice = new VoiceCalls({ ...opts, v2 });
  t.after(() => v2.close());
  assert.equal(await v2.handles(bot), false);
  await db.query("update app_bots set voice_v2 = true where bot = $1", [bot]);
  assert.equal(await v2.handles(bot), true);

  const webhook = async (id: string, type: string, fields: object) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ id, type, created: Number(timestamp), data: { session: "vc_fixture", provider: "openai", metadata: { botId: bot }, ...fields } });
    const signature = createHmac("sha256", secret).update(`${id}.${timestamp}.${body}`).digest("base64");
    const result = await voice.webhook(new Request("http://test/webhooks/camelrun", { method: "POST", body,
      headers: { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` } }));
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

  // Send a response over SRTP and verify that it goes out through the Discord player.
  run.send({ type: "response.created", response: { id: "response_test" } });
  await sleep(30);
  const encoder = new Opus(48_000, 1, "voip");
  const pcm = Buffer.alloc(1920);
  for (let i = 0; i < 960; i++) pcm.writeInt16LE(Math.trunc(Math.sin(i * Math.PI / 80) * 10000), i * 2);
  try {
    for (let i = 0; i < 25; i++) {
      run.outgoing.writeRtp(new RtpPacket(new RtpHeader({ payloadType: 96, ssrc: 9001, sequenceNumber: i, timestamp: i * 960 }), encoder.encode(pcm, 960)));
      await sleep(20);
    }
  } finally { encoder.delete(); }
  run.send({ type: "output_audio_buffer.stopped", response_id: "response_test" });
  run.send({ type: "response.done", response: { id: "response_test", status: "completed" } });
  await until(() => discord.spoken().length > 5, "OpenAI audio played into Discord");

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
  assert.equal(run.calls.find(call => call.path === "/v1/speech")?.body.text, "Say this now");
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
  const secondEncoder = new Opus(48_000, 1, "voip");
  try {
    run.send({ type: "response.created", response: { id: "response_two" } });
    await sleep(30);
    for (let i = 0; i < 5; i++) {
      run.outgoing.writeRtp(new RtpPacket(new RtpHeader({ payloadType: 96, ssrc: 9001, sequenceNumber: 25 + i, timestamp: (25 + i) * 960 }), secondEncoder.encode(pcm, 960)));
      await sleep(20);
    }
    run.send({ type: "output_audio_buffer.stopped", response_id: "response_two" });
    run.send({ type: "response.done", response: { id: "response_two", status: "completed" } });
    await until(() => latencyLogged.some(line => line.includes("voice_v2_first_audio_ms")), "the first-audio line");
  } finally { process.stdout.write = beforeLatency; secondEncoder.delete(); }
  const latency = latencyLogged.flatMap(chunk => chunk.split("\n")).filter(line => line.includes("voice_v2_first_audio_ms")).map(line => JSON.parse(line.slice(line.indexOf("{"))));
  assert.equal(latency.length, 1);
  assert.equal(latency[0].call, "vc_fixture");
  assert.equal(latency[0].provider, "openai");
  assert.equal(latency[0].response, "response_two");
  assert.ok(latency[0].ms >= 0 && latency[0].ms <= 60_000, `ms ${latency[0].ms}`);
  assert.ok(!latencyLogged.some(line => line.includes("Hey Mochi") || line.includes("Say this now")), "no transcript text in log lines");
  assert.deepEqual(await v2.handle({ app, guild, session: "vc_fixture", command: { op: "metrics" } }), { firstAudioMs: [latency[0].ms] });

  await db.query("update app_bots set voice_v2 = false where bot = $1", [bot]);
  assert.equal(await v2.handles(bot), false);
  assert.deepEqual(await voice.leave(bot, guild), { left: true });
  assert.deepEqual(run.calls.at(-1)?.body, { reason: "requested" });
  assert.equal(run.calls.at(-1)?.path, "/v1/voice/sessions/vc_fixture/end");
  assert.equal(ops.at(-1)?.d.channel_id, null);
  assert.equal((await db.query("select * from voice_calls where bot = $1", [bot])).rowCount, 0);
});
