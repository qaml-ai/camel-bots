// Voice calls (VOICE=on; src/app/voice.ts) end to end: two nodes over real Postgres and v8-exec, Discord faked at its
// HTTP and gateway boundary and camelRun at its voice API and webhooks. A bot's /join runs on the node without the
// gateway, which sends it to the gateway node: OP 4 goes out on the shard, Discord's answers go to camelRun with a
// realtime brain, camel posts the notice; later answers are forwarded, an utterance becomes a speech event (a
// transcript), and every way a call ends leaves.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { CamelRunError } from "../src/app/camelrun.ts";
import { EARLY_FAILURE_MS, realtimeFailure, verifyWebhook, voiceRefused } from "../src/app/voice.ts";
import { personAsked } from "../src/app/voice-options.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { realtimeVoiceRefusal } from "./camelrun.ts";
import { FakeGateway, FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { creditResumed } from "../src/app/credits.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const VOICE = "200000000000000005";
const LOUNGE = "200000000000000006";
/** A voice channel whose overwrites deny @everyone Connect, and one that holds two people. */
const LOCKED = "200000000000000007";
const SMALL = "200000000000000008";
const USER = { id: "300000000000000001", username: "ana", global_name: "Ana" };
const OTHER_BOT = "300000000000000099";
const APP_USER = "999000000000000001";
const SECRET = `whsec_${Buffer.from("a test webhook secret").toString("base64")}`;

const SOURCE = `
export const manifest = {
  listen: true,
  commands: [
    { name: "join", description: "Listen", options: [{ name: "channel", type: "channel", description: "The voice channel", required: true }] },
    { name: "leave", description: "Stop listening" },
  ],
};
export default {
  async command(event, ctx) {
    if (event.name === "leave") return ctx.reply((await ctx.voice.leave()).left ? "left" : "not in voice");
    try { await ctx.voice.join(String(event.options.channel)); await ctx.reply("listening"); }
    catch (error) { await ctx.reply("no: " + error.message); }
  },
  async speech(event, ctx) { await ctx.reply(event.user.name + " said: " + event.text); },
};`;

/** camelRun's voice sessions: each create, update and end recorded; `refuse` answers the next create with it. */
async function fakeCamelRun() {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let next = 1;
  // `listenUnknown`: a camelRun from before its listen brain, which refuses the name (400).
  const state = { refuse: null as null | { status: number; code: string; error?: string }, listenUnknown: false, recordings: new Map<string, string>(), outputUnknown: false };
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const json = /json/.test(String(req.headers["content-type"] ?? ""));
    const body = json && raw.length ? JSON.parse(raw.toString()) : raw.length ? { bytes: raw.length } : null;
    calls.push({ method: req.method!, path: req.url!, body });
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "POST" && req.url === "/v1/voice/sessions") {
      if (state.refuse) { const refused = state.refuse; state.refuse = null; return send(refused.status, { error: refused.error ?? "refused", code: refused.code }); }
      if (state.listenUnknown && body.brain === "listen") return send(400, { error: "brain: Invalid enum value", code: "INVALID_REQUEST" });
      const refused = realtimeVoiceRefusal(body);
      if (refused) return send(400, refused);
      // As camelRun: how the bot should be in the channel (unmuted: a realtime brain speaks).
      return send(201, { id: `vs_${next++}`, state: "connecting", notice: { required: true, channelId: body.discord.channelId, text: body.notice }, join: { self_mute: !(body.speak || body.brain === "realtime"), self_deaf: false } });
    }
    // Recordings (qaml-ai/run#503): one at a time a session; a stop answers it ready with one file.
    const recordingView = (id: string, session: string, ready: boolean, extra: object = {}) => ({
      id, session, state: ready ? "ready" : "recording", tracks: "mixed", maxMinutes: 60, startedAt: Date.now() - 12_000, endedAt: ready ? Date.now() : null,
      endReason: ready ? "stopped" : null, seconds: ready ? 12 : null, files: ready ? [{ name: "recording.ogg", contentType: "audio/ogg", bytes: 4, seconds: 12 }] : [],
      expiresAt: ready ? Date.now() + 30 * 86_400_000 : null, metadata: {}, ...extra,
    });
    const recordingPath = req.url!.match(/^\/v1\/voice\/sessions\/([^/]+)\/recording$/);
    if (recordingPath && req.method === "POST") {
      if (state.recordings.has(recordingPath[1])) return send(409, { error: "recording already", code: "VOICE_RECORDING_EXISTS" });
      const id = `vr_${String(next++).padStart(24, "0")}`;
      state.recordings.set(recordingPath[1], id);
      return send(201, recordingView(id, recordingPath[1], false));
    }
    if (recordingPath && req.method === "DELETE") {
      const id = state.recordings.get(recordingPath[1]);
      if (!id) return send(409, { error: "not recording", code: "VOICE_NOT_RECORDING" });
      state.recordings.delete(recordingPath[1]);
      return send(200, recordingView(id, recordingPath[1], true));
    }
    if (req.method === "GET" && /^\/v1\/voice\/recordings\/[^/]+\/files\//.test(req.url!)) { res.writeHead(200, { "content-type": "audio/ogg", "content-length": "4" }); return res.end("OggS"); }
    if (req.method === "GET" && req.url!.startsWith("/v1/voice/recordings/")) return send(200, recordingView(req.url!.split("/").pop()!, "vs_x", true));
    if (req.method === "DELETE" && req.url!.startsWith("/v1/voice/recordings/")) return send(200, { id: req.url!.split("/").pop(), deleted: true });
    // What the bot's code says and plays (#440, #548, #441); `audioUnknown`: a camelRun from before them.
    const output = /^\/v1\/voice\/sessions\/[^/]+\/(say|prompt|audio)(\?.*)?$/.exec(req.url!)?.[1];
    if (output && state.outputUnknown) return send(404, { error: "Not found" });
    if (output === "say" || output === "prompt") return send(202, { id: `say_${calls.length}`, queued: 1 });
    if (output === "audio" && req.method === "POST") {
      if (body?.url?.endsWith(".flac")) return send(415, { error: "That isn't an audio file camelRun plays: MP3, Ogg Opus or WAV", code: "AUDIO_UNSUPPORTED" });
      return send(202, { track: { id: `au_${calls.length}`, title: new URL(req.url!, "http://x").searchParams.get("title") ?? body?.title ?? null, source: body ? "url" : "upload", addedAt: 1 }, position: 0 });
    }
    if (output === "audio") return send(200, { playing: { id: "au_9", title: "Theme", source: "url", addedAt: 1, positionMs: 1500, paused: body?.action === "pause" }, queue: [], volume: body?.volume ?? 0.5, paused: body?.action === "pause" });
    // A realtime session refuses POST …/speak (409 VOICE_REALTIME): camel-bots never sends one.
    if (req.method === "POST" && req.url!.endsWith("/speak")) return send(409, { error: "realtime", code: "VOICE_REALTIME" });
    if (req.method === "DELETE" && req.url!.endsWith("/speak")) return send(200, { stopped: true });
    if (req.method === "PATCH" && req.url!.startsWith("/v1/voice/sessions/")) return send(200, { id: req.url!.split("/").pop(), state: "reconnecting" });
    if (req.method === "DELETE" && req.url!.startsWith("/v1/voice/sessions/")) {
      return send(200, { id: req.url!.split("/").pop(), state: "ended", leave: { op: 4, d: { guild_id: GUILD, channel_id: null, self_mute: true, self_deaf: false } } });
    }
    send(404, { error: "not found" });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { calls, state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

/** Resolve once `check` holds (Postgres rows written after a dispatch). */
/**
 * The last voice state update (OP 4) the bot's connection sent, once it is `expected`: it reaches the fake gateway a
 * moment after the command that sent it returns. Asserted as it is at the deadline otherwise.
 */
async function lastVoiceOp(w: { voiceOps(): unknown[] }, expected: unknown): Promise<void> {
  await eventually(async () => isDeepStrictEqual(w.voiceOps().at(-1), expected)).catch(() => {});
  assert.deepEqual(w.voiceOps().at(-1), expected);
}

async function eventually(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** A webhook request as camelRun signs it (Standard Webhooks). */
function signed(event: object, secret = SECRET) {
  const body = JSON.stringify(event);
  const id = (event as { id: string }).id, timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64");
  return { method: "POST", headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` }, body };
}

async function world(options: { voice: boolean }) {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  // Voice assertions need a stable connection, not the fake's 50 ms heartbeat stress test.
  // Missed-ack recovery is covered in app-gateway-recovery.test.ts.
  gateway.heartbeatInterval = 30_000;
  const camelRun = await fakeCamelRun();
  // The voice channel the person (USER) is in, as Discord's voice states say (GET /guilds/{guild}/voice-states/{user}).
  const person = { channel: null as string | null };
  rest.handler = req => {
    if (req.method === "GET" && req.path === `/guilds/${GUILD}/voice-states/${USER.id}`) {
      return person.channel ? { body: { guild_id: GUILD, channel_id: person.channel, user_id: USER.id, session_id: "x" } } : { status: 404, body: { message: "Unknown Voice State", code: 10065 } };
    }
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    if (req.method === "GET" && req.path === "/users/@me") return { body: { id: APP_USER, username: "camel", bot: true } };
    if (req.method === "GET" && (req.path === `/channels/${VOICE}` || req.path === `/channels/${LOUNGE}`)) return { body: { id: req.path.split("/").pop(), type: 2, guild_id: GUILD, name: "Voice" } };
    if (req.method === "GET" && req.path === `/channels/${CHANNEL}`) return { body: { id: CHANNEL, type: 0, guild_id: GUILD, name: "general" } };
    if (req.method === "GET" && req.path === `/channels/${LOCKED}`) return { body: { id: LOCKED, type: 2, guild_id: GUILD, name: "Staff", permission_overwrites: [{ id: GUILD, type: 0, allow: "0", deny: String(1n << 20n) }] } };
    if (req.method === "GET" && req.path === `/channels/${SMALL}`) return { body: { id: SMALL, type: 2, guild_id: GUILD, name: "Duo", user_limit: 2 } };
    // @everyone has View Channel, Send Messages, Connect and Speak; the app's member no roles of its own.
    if (req.method === "GET" && req.path === `/guilds/${GUILD}/roles`) return { body: [{ id: GUILD, permissions: String((1n << 10n) | (1n << 11n) | (1n << 20n) | (1n << 21n)) }] };
    if (req.method === "GET" && req.path === `/guilds/${GUILD}/members/${APP_USER}`) return { body: { user: { id: APP_USER, username: "camel", bot: true }, roles: [] } };
    if (req.method === "GET" && req.path === `/guilds/${GUILD}/members/${USER.id}`) return { body: { user: USER, nick: null, roles: [] } };
    return undefined;
  };
  const keys = ed25519();
  const { pool } = await testDatabase();
  const objects = new MemoryObjectStore();
  const v8 = new V8Exec({ prespawn: 2 });
  const nodes: BotsNode[] = [];
  after(async () => {
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), gateway.stop(), camelRun.close()]);
  });
  const start = async (name: string, withGateway: boolean) => {
    const node = await createNode({
      node: name, database: pool(), dir: tempDir(), objects, port: 0, internalSecret: "test-secret", pool: v8,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: withGateway ? { totalShards: 1 } : false },
      camelRun: { url: camelRun.url, apiKey: "camelrun-key", dailyUsd: 1, configureCredits: false },
      ...(options.voice ? { voice: { webhookSecret: SECRET, joinTimeoutMs: 3_000 } } : {}),
    });
    nodes.push(node);
    return node;
  };
  const a = await start("node-a", true);
  const b = await start("node-b", false);
  // The newest connection with a session: after a fresh IDENTIFY, the old session is gone with its connection.
  const shard = () => gateway.connections.findLast(c => gateway.sessionOf(c) !== undefined && c.closeCode === undefined);
  await gateway.until(() => shard() !== undefined, 15_000);
  // Request a heartbeat after READY instead of waiting for the random first scheduled beat.
  shard()!.send({ op: 1 });
  await gateway.until(() => shard()?.received.some(p => p.op === 1 && p.d !== null) === true, 15_000);

  const release = async (bot: string, source = SOURCE) => {
    const { script, manifest } = await bundleBot({ "bot.ts": source }, "bot.ts", { pool: v8 });
    await a.directory.upsertBot({ id: bot, name: bot, description: "Listens" });
    await a.directory.bind(bot, GUILD, [CHANNEL]);
    await a.release(bot, (await a.versions.create(bot, script, manifest)).version);
  };
  const post = async (node: BotsNode, interaction: object) => {
    const body = JSON.stringify(interaction);
    const response = await fetch(`${node.url}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body });
    assert.equal(response.status, 200);
  };
  /** A /<bot> <sub> command on node B, and its reply once it replaced "thinking…". */
  const command = async (bot: string, sub: string, options: object[] = []) => {
    const interaction = {
      id: snowflake(), application_id: APP, type: 2, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER },
      data: { id: "600000000000000001", name: bot, type: 1, options: [{ type: 1, name: sub, options }] },
    };
    await post(b, interaction);
    // A join first says it is joining (DiscordBotHost.progress); the reply replaces that.
    const edits = () => rest.find("PATCH", `/webhooks/${APP}/${interaction.token}/messages/@original`).filter(edit => !/^Joining <#\d+>…$/.test(edit.body.content));
    await until(() => edits().length === 1, 20_000);
    return edits()[0].body.content as string;
  };
  /** The voice state updates (OP 4) the shard sent. */
  const voiceOps = () => gateway.connections.flatMap(c => c.received.filter(p => p.op === 4).map(p => p.d));
  const session = () => gateway.sessionOf(shard()!)!;
  /** Discord's two answers to a join, as the gateway sends them. */
  const answer = (channel: string, voiceSession: string, token: string) => {
    gateway.dispatchTo(session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: channel, user_id: APP_USER, session_id: voiceSession, member: { user: { id: APP_USER, username: "camel", bot: true } } });
    gateway.dispatchTo(session(), "VOICE_SERVER_UPDATE", { guild_id: GUILD, token, endpoint: "c-ams12-1a2b.discord.media:443" });
  };
  /** Join `channel` with `bot`: Discord answers the OP 4 once the shard sent it. A refused join replies without one. */
  const join = async (bot: string, channel = VOICE, voiceSession = "vsess-1", { me = false } = {}) => {
    const sent = voiceOps().length;
    let replied = false;
    const reply = command(bot, "join", me ? [] : [{ name: "channel", type: 7, value: channel }]).finally(() => { replied = true; });
    await until(() => replied || voiceOps().length > sent, 20_000).then(() => { if (voiceOps().length > sent) answer(channel, voiceSession, `vtoken-${voiceSession}`); }, () => {});
    return reply;
  };
  const webhook = (node: BotsNode, event: object, secret?: string) => fetch(`${node.url}/webhooks/camelrun`, signed(event, secret));
  const calls = async () => (await a.db.query("select bot, guild, channel, state, session, voice_session, ignore from voice_calls order by bot")).rows;
  return { rest, gateway, camelRun, a, b, v8, release, eventually, command, join, answer, voiceOps, session, webhook, calls, person };
}

test("a bot joins voice with a realtime brain, gets transcripts, follows Discord's changes, and leaves every way a call ends", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  const { rest, gateway, camelRun, a, b } = w;
  await w.release("listener");
  await w.release("other");
  // Another bot (a TTS bot) is in voice already: camelRun is told to ignore it.
  gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: VOICE, user_id: OTHER_BOT, session_id: "x", member: { user: { id: OTHER_BOT, username: "tts", bot: true } } });

  // /join on node B: the join goes to node A's shard, Discord's answers to camelRun, and camel posts the notice.
  assert.equal(await w.join("listener"), "listening");
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: VOICE, self_mute: true, self_deaf: false });
  // The command ran on node B, which holds no gateway: its join went to node A (/internal/voice).
  // (Its row is recorded just after the reply goes out.)
  const ranOn = async () => (await a.db.query("select node from bot_events where bot = 'listener' and kind = 'command' order by id")).rows.map(row => row.node);
  await eventually(async () => (await ranOn()).length === 1);
  assert.deepEqual(await ranOn(), ["node-b"]);
  const created = camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions");
  assert.equal(created.length, 1);
  assert.deepEqual(created[0]!.body.discord, { guildId: GUILD, channelId: VOICE, userId: APP_USER, sessionId: "vsess-1", endpoint: "c-ams12-1a2b.discord.media:443", token: "vtoken-vsess-1" });
  assert.equal(created[0]!.body.subject, "bot:listener");
  assert.equal(created[0]!.body.bucket, "bot:listener", "the bot's own end-user credit bucket");
  assert.deepEqual(created[0]!.body.metadata, { botId: "listener", app: APP, guild: GUILD });
  assert.deepEqual(created[0]!.body.ignoreUserIds, [OTHER_BOT]);
  // A bot that only listens: a muted session that only transcribes (brain "listen"), no model, no voice.
  assert.equal(created[0]!.body.brain, "listen");
  for (const key of ["speak", "realtime", "speakers", "voice", "deliver", "addressing", "speech"]) assert.equal(created[0]!.body[key], undefined, key);
  const notice = rest.find("POST", `/channels/${VOICE}/messages`);
  assert.equal(notice.length, 1);
  assert.match(notice[0]!.body.content, /^\*\*listener\*\* is listening and transcribing speech in this channel\. Audio is not stored; only the text goes to the bot\.$/);
  assert.deepEqual(notice[0]!.body.allowed_mentions, { parse: [] });
  assert.deepEqual(await w.calls(), [{ bot: "listener", guild: GUILD, channel: VOICE, state: "live", session: "vs_1", voice_session: "vsess-1", ignore: [OTHER_BOT] }]);

  // While it waited for Discord, the command said it was joining (then the reply replaced that).
  const progress = rest.find("PATCH", new RegExp(`^/webhooks/${APP}/[^/]+/messages/@original$`)).filter(edit => edit.body.content === `Joining <#${VOICE}>…`);
  assert.equal(progress.length, 1);
  assert.deepEqual(progress[0]!.body.allowed_mentions, { parse: [] });

  // Another camel bot on the shared app can't join in that server while it is there: who, how to free it, and the way out.
  const refused = await w.join("other");
  assert.equal(refused, "no: listener is in voice in this server already, and on camel's shared app one bot at a time can be. Free it with /listener leave (or wait for it to leave), or give other its own Discord app, which has no such limit");
  assert.equal(camelRun.calls.filter(call => call.method === "POST").length, 1);

  // A credentials request delivered to node B reaches node A's owning gateway, and Discord's fresh answers go to camelRun.
  const credentialError = { id: "evt_credentials", type: "voice.session.error", data: { session: "vs_1", code: "credentials_needed" } };
  const beforeRefresh = w.voiceOps().length;
  assert.equal((await w.webhook(b, credentialError)).status, 204);
  await until(() => w.voiceOps().length > beforeRefresh, 10_000);
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: VOICE, self_mute: true, self_deaf: false });
  w.answer(VOICE, "vsess-refreshed", "fresh-test-token");
  await until(() => camelRun.calls.some(call => call.method === "PATCH" && call.body.discord?.token === "fresh-test-token"), 10_000);
  const afterRefresh = w.voiceOps().length;
  assert.equal((await w.webhook(b, { ...credentialError, data: { session: "stale", code: "credentials_needed" } })).status, 204);
  assert.equal((await w.webhook(b, { ...credentialError, data: { session: "vs_1", code: "media_crashed" } })).status, 204);
  assert.equal(w.voiceOps().length, afterRefresh);

  // Discord moves the call to another voice server, and someone drags the bot to another channel: both forwarded.
  gateway.dispatchTo(w.session(), "VOICE_SERVER_UPDATE", { guild_id: GUILD, token: "vtoken-2", endpoint: "c-fra1-9z.discord.media:443" });
  await until(() => camelRun.calls.some(call => call.method === "PATCH" && call.body.discord?.token === "vtoken-2"), 10_000);
  assert.deepEqual(camelRun.calls.find(call => call.method === "PATCH" && call.body.discord?.token === "vtoken-2")!.body, { discord: { endpoint: "c-fra1-9z.discord.media:443", token: "vtoken-2" } });
  gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: LOUNGE, user_id: APP_USER, session_id: "vsess-1", member: { user: { id: APP_USER, username: "camel", bot: true } } });
  await until(() => camelRun.calls.some(call => call.method === "PATCH" && call.body.discord?.channelId === LOUNGE), 10_000);
  assert.equal(camelRun.calls.filter(call => call.method === "PATCH").at(-1)!.path, "/v1/voice/sessions/vs_1");
  await eventually(async () => (await w.calls())[0]?.channel === LOUNGE);

  // An utterance, to node B: a speech event (the transcript; the model answered it), whose reply goes in the voice
  // channel's own chat, written. Once per event id.
  const utterance = {
    id: "evt_1", type: "voice.utterance", created: Math.floor(Date.now() / 1000),
    data: { session: "vs_1", provider: "discord", guildId: GUILD, channelId: LOUNGE, botUserId: APP_USER, speakerId: USER.id, seq: 1, text: "hello there", language: "en", seconds: 1.2, startedAt: Date.now() - 1200, endedAt: Date.now(), ended: "silence", costUsd: 0.0001, brain: "listen", subject: "bot:listener", metadata: { botId: "listener", app: APP, guild: GUILD } },
  };
  assert.equal((await w.webhook(b, utterance)).status, 204);
  assert.equal((await w.webhook(a, utterance)).status, 204);
  await until(() => rest.find("POST", `/channels/${LOUNGE}/messages`).length === 1, 20_000);
  assert.equal(rest.find("POST", `/channels/${LOUNGE}/messages`)[0]!.body.content, "Ana said: hello there");
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(rest.find("POST", `/channels/${LOUNGE}/messages`).length, 1, "a redelivered event runs once");
  const speech = (await a.db.query("select kind, ok, user_id, channel from bot_events where bot = 'listener' and kind = 'speech'")).rows;
  assert.deepEqual(speech, [{ kind: "speech", ok: true, user_id: USER.id, channel: LOUNGE }]);
  assert.equal(camelRun.calls.filter(call => call.path.endsWith("/speak")).length, 0, "nothing is said but by the model");
  assert.equal(Number((await a.db.query("select usd from bot_ai_spend where bot = 'listener'")).rows[0].usd), 0.0001);
  // Unsigned, or signed with another secret: refused.
  assert.equal((await w.webhook(b, { ...utterance, id: "evt_2" }, `whsec_${Buffer.from("wrong").toString("base64")}`)).status, 400);
  assert.equal((await fetch(`${b.url}/webhooks/camelrun`, { method: "POST", body: JSON.stringify(utterance) })).status, 400);

  // /leave: camelRun's session ends and the shard sends the leave.
  assert.equal(await w.command("listener", "leave"), "left");
  assert.ok(camelRun.calls.some(call => call.method === "DELETE" && call.path === "/v1/voice/sessions/vs_1"));
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: null, self_mute: true, self_deaf: false });
  assert.deepEqual(await w.calls(), []);
  assert.equal(await w.command("listener", "leave"), "not in voice");

  // camelRun ends it (nobody else in the channel): the shard leaves, and the bot's logs say why.
  assert.equal(await w.join("listener", VOICE, "vsess-2"), "listening");
  const leaves = () => w.voiceOps().filter(d => d.channel_id === null).length;
  const before = leaves();
  const ended = { id: "evt_3", type: "voice.session.ended", created: 1, data: { session: "vs_2", provider: "discord", guildId: GUILD, channelId: VOICE, botUserId: APP_USER, subject: "bot:listener", metadata: { botId: "listener" }, reason: "empty", startedAt: 1, endedAt: 2, utterances: 0, speechSeconds: 0, costUsd: 0 } };
  assert.equal((await w.webhook(b, ended)).status, 204);
  await until(() => leaves() === before + 1, 10_000);
  assert.deepEqual(await w.calls(), []);
  const logs = async () => (await a.db.query("select level, message from bot_logs where bot = 'listener' and event_id = 0 order by id")).rows;
  assert.deepEqual(await logs(), [{ level: "info", message: `camel: stopped listening in voice channel ${VOICE}: nobody else was in the channel; its code joins it again once a person comes in or asks` }]);
  // And the voice channel's chat says why it went, as camel's line.
  await until(() => rest.find("POST", `/channels/${VOICE}/messages`).some(post => /left the voice channel/.test(post.body.content)), 10_000);
  const note = rest.find("POST", `/channels/${VOICE}/messages`).filter(post => /left the voice channel/.test(post.body.content));
  assert.deepEqual(note.map(post => [post.body.content, post.body.allowed_mentions]), [["**listener** left the voice channel: nobody else was here for a minute.", { parse: [] }]]);

  // Someone disconnects the bot: its own voice state without a channel ends the session.
  assert.equal(await w.join("listener", VOICE, "vsess-3"), "listening");
  gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: null, user_id: APP_USER, session_id: "vsess-3", member: { user: { id: APP_USER, username: "camel", bot: true } } });
  await until(() => camelRun.calls.some(call => call.method === "DELETE" && call.path === "/v1/voice/sessions/vs_3"), 10_000);
  await eventually(async () => (await logs()).length === 2);
  assert.deepEqual((await logs()).at(-1), { level: "info", message: `camel: stopped listening in voice channel ${VOICE}: the bot was disconnected from the channel` });
  // Someone disconnected it: they know why, so no line in the chat.
  assert.equal(rest.find("POST", `/channels/${VOICE}/messages`).filter(post => /left the voice channel/.test(post.body.content)).length, 1);
  assert.deepEqual(await w.calls(), []);

  // camelRun refuses (a session for this app and server already): the bot hears why, and the shard leaves.
  camelRun.state.refuse = { status: 409, code: "VOICE_SESSION_EXISTS" };
  assert.match(await w.join("listener", VOICE, "vsess-4"), /^no: Another voice session is open/);
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: null, self_mute: true, self_deaf: false });
  assert.deepEqual(await w.calls(), []);

  // camelRun refuses it for credit (the bot's free day used, and no credits): the bot hears why. From then, its joins are
  // refused at once in the same words, without joining Discord or asking camelRun, until its owner's credit changes.
  camelRun.state.refuse = { status: 402, code: "END_USER_CREDIT", error: "This end user is out of credit: the free $1.00 for \"bot:listener\" today is used up, and their balance is $0.00" };
  const creditUsed = "no: This bot's owner has used today's AI budget for their bots and has no credits left. Listening comes back at midnight UTC, or as soon as they buy credits.";
  assert.equal(await w.join("listener", VOICE, "vsess-5"), creditUsed);
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: null, self_mute: true, self_deaf: false });
  const [creates, ops] = [camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").length, w.voiceOps().length];
  assert.equal(await w.join("listener", VOICE, "vsess-6"), creditUsed);
  assert.deepEqual([camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").length, w.voiceOps().length], [creates, ops]);
  await creditResumed(a.db, "bot:listener");

  // Its app lacks Connect there: said at once with the link that grants it (every camel bot's permissions there), and no OP 4.
  const opsBefore = w.voiceOps().length;
  const locked = await w.command("listener", "join", [{ name: "channel", type: 7, value: LOCKED }]);
  assert.match(locked, /^no: camel's app lacks Connect in voice channel Staff, so it can't join\. Someone who manages the server can grant it: https:\/\/discord\.com\/oauth2\/authorize\?/);
  const grant = new URL(locked.split(": ").at(-1)!);
  assert.equal(grant.searchParams.get("guild_id"), GUILD);
  assert.ok(BigInt(grant.searchParams.get("permissions")!) & (1n << 20n), "it asks for Connect");
  assert.ok(!(BigInt(grant.searchParams.get("permissions")!) & (1n << 21n)), "not Speak: it only listens");
  assert.equal(w.voiceOps().length, opsBefore);

  // Discord never answers: the join gives up, and the shard leaves. A channel with room for few may be full.
  const sent = w.voiceOps().length;
  assert.equal(await w.command("listener", "join", [{ name: "channel", type: 7, value: VOICE }]), "no: Discord didn't let the bot into voice channel Voice within 3 seconds. Try again in a minute");
  assert.equal(await w.command("listener", "join", [{ name: "channel", type: 7, value: SMALL }]), "no: Discord didn't let the bot into voice channel Duo within 3 seconds. It may be full (it holds 2). Try again in a minute");
  // The command's reply can arrive before the gateway receives its leave. Wait for both joins and both leaves.
  await eventually(async () => w.voiceOps().length >= sent + 4);
  assert.deepEqual(w.voiceOps().slice(sent).map(d => d.channel_id), [VOICE, null, SMALL, null]);

  // A fresh IDENTIFY drops the app from voice on Discord's side: the call joins again, and the new session is forwarded.
  assert.equal(await w.join("listener", VOICE, "vsess-5"), "listening");
  const live = w.voiceOps().length;
  const connections = gateway.connections.length;
  w.gateway.connections.at(-1)!.send({ op: 9, d: false });
  await gateway.until(() => gateway.connections.length > connections && w.voiceOps().length > live, 20_000);
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: VOICE, self_mute: true, self_deaf: false });
  w.answer(VOICE, "vsess-6", "vtoken-6");
  await until(() => camelRun.calls.some(call => call.method === "PATCH" && call.body.discord?.sessionId === "vsess-6"), 10_000);
  await until(() => camelRun.calls.some(call => call.method === "PATCH" && call.body.discord?.token === "vtoken-6"), 10_000);

  // A camelRun before its listen brain refuses the name: asked again without it, its default session only transcribes.
  assert.equal(await w.command("listener", "leave"), "left");
  camelRun.state.listenUnknown = true;
  assert.equal(await w.join("listener", VOICE, "vsess-7"), "listening");
  const tries = camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").slice(-2).map(call => [call.body.brain ?? null, call.body.speak ?? null]);
  assert.deepEqual(tries, [["listen", null], [null, null]]);
  camelRun.state.listenUnknown = false;
});

/** A voice character: it talks through its realtime brain; its speech handler keeps what was said, and /hush cuts it off. */
const TALKER = `
export const manifest = {
  listen: true,
  speak: true,
  autoJoin: false,
  commands: [
    { name: "join", description: "Listen", options: [{ name: "channel", type: "channel", description: "The voice channel", required: true }] },
    { name: "leave", description: "Stop listening" },
    { name: "hush", description: "Stop talking" },
  ],
};
export default {
  async command(event, ctx) {
    try {
      if (event.name === "leave") return ctx.reply((await ctx.voice.leave()).left ? "left" : "not in voice");
      if (event.name === "hush") return ctx.reply((await ctx.voice.stop()).stopped ? "hushed" : "silent");
      await ctx.voice.join(String(event.options.channel));
      await ctx.reply("listening");
    } catch (error) { await ctx.reply("no: " + error.message); }
  },
  async speech(event, ctx) {
    await ctx.reply("**You said** " + event.text + (event.addressed ? " (to me)" : ""));
  },
};`;

/** A bot that says, speaks up and plays audio in its calls (#440, #548, #441). */
const DJ = `
export const manifest = {
  listen: true,
  speak: true,
  playAudio: true,
  autoJoin: false,
  commands: [
    { name: "join", description: "Join", options: [{ name: "channel", type: "channel", description: "The voice channel", required: true }] },
    { name: "announce", description: "Say it", options: [{ name: "text", type: "string", description: "What to say", required: true }] },
    { name: "hello", description: "Speak up" },
    { name: "play", description: "Play", options: [{ name: "url", type: "string", description: "An audio URL", required: true }] },
    { name: "chime", description: "A chime" },
    { name: "pause", description: "Pause" },
  ],
};
export default {
  async command(event, ctx) {
    try {
      if (event.name === "announce") return ctx.reply("queued " + (await ctx.voice.say(String(event.options.text), { interrupt: true })).queued);
      if (event.name === "hello") return ctx.reply("queued " + (await ctx.voice.prompt("Greet everyone")).queued);
      if (event.name === "play") return ctx.reply("track " + (await ctx.voice.play(String(event.options.url), { title: "Theme", volume: 0.4 })).position);
      if (event.name === "chime") return ctx.reply("track " + (await ctx.voice.play({ name: "chime.wav", data: new Uint8Array(64) }, { title: "Chime" })).position);
      if (event.name === "pause") { const state = await ctx.voice.audio.pause(); return ctx.reply("paused " + state.paused + " at " + state.playing.positionMs); }
      await ctx.voice.join(String(event.options.channel));
      await ctx.reply("listening");
    } catch (error) { await ctx.reply("no: " + error.message); }
  },
};`;

test("a bot's code says words, speaks up and plays audio in its call; refusals and failures are said to it (#440, #548, #441)", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  const { camelRun, a, b } = w;
  await w.release("dj", DJ);
  assert.equal(await w.join("dj"), "listening");
  const session = (await a.db.query("select session from voice_calls where bot = 'dj'")).rows[0].session as string;
  const to = (path: string) => camelRun.calls.filter(call => call.path.startsWith(`/v1/voice/sessions/${session}/${path}`));
  assert.equal(await w.command("dj", "announce", [{ name: "text", type: 3, value: "Raid in five" }]), "queued 1");
  assert.deepEqual(to("say").map(call => [call.method, call.body]), [["POST", { text: "Raid in five", interrupt: true }]]);
  assert.equal(await w.command("dj", "hello"), "queued 1");
  assert.deepEqual(to("prompt").map(call => call.body), [{ instructions: "Greet everyone" }]);
  assert.equal(await w.command("dj", "play", [{ name: "url", type: 3, value: "https://cdn.example.com/theme.mp3" }]), "track 0");
  assert.deepEqual(to("audio")[0]!.body, { url: "https://cdn.example.com/theme.mp3", title: "Theme", volume: 0.4 });
  // A file the bot has goes as its bytes.
  assert.equal(await w.command("dj", "chime"), "track 0");
  assert.equal(to("audio")[1]!.path, `/v1/voice/sessions/${session}/audio?title=Chime`);
  assert.deepEqual(to("audio")[1]!.body, { bytes: 64 });
  assert.equal(await w.command("dj", "pause"), "paused true at 1500");
  assert.deepEqual(to("audio").at(-1)!.body, { action: "pause" });
  // camelRun's refusal in its own words.
  assert.equal(await w.command("dj", "play", [{ name: "url", type: 3, value: "https://cdn.example.com/song.flac" }]), "no: That isn't an audio file camelRun plays: MP3, Ogg Opus or WAV");
  assert.equal(await w.command("dj", "play", [{ name: "url", type: 3, value: "http://cdn.example.com/song.mp3" }]), "no: source must be an https URL (not http://) of an audio file or stream");
  // A track that couldn't be played: the bot's logs say so.
  const failed = { id: "evt_audio_1", type: "voice.audio.ended", created: 1, data: { session, trackId: "au_3", title: "Theme", source: "url", reason: "error", seconds: 0, error: "Could not fetch https://cdn.example.com/theme.mp3 (HTTP 404)", metadata: { botId: "dj" } } };
  assert.equal((await w.webhook(b, failed)).status, 204);
  const logs = (await a.db.query("select level, message from bot_logs where bot = 'dj' and event_id = 0 order by id")).rows;
  assert.deepEqual(logs.at(-1), { level: "warn", message: `camel: couldn't play "Theme" in voice: Could not fetch https://cdn.example.com/theme.mp3 (HTTP 404)` });
  // A camelRun from before say and play: the bot hears they aren't available.
  camelRun.state.outputUnknown = true;
  assert.equal(await w.command("dj", "hello"), "no: Saying and playing in voice aren't available yet, or the call just ended");
  camelRun.state.outputUnknown = false;
  // Without playAudio, play is refused (say isn't); a bot that only listens can't say.
  await w.release("dj", DJ.replace("  playAudio: true,\n", ""));
  assert.match(await w.command("dj", "play", [{ name: "url", type: 3, value: "https://cdn.example.com/theme.mp3" }]), /^no: ctx\.voice\.play needs `playAudio: true` in the manifest/);
  await w.release("dj", DJ.replace("  playAudio: true,\n", "").replace("  speak: true,\n", "").replace("export default {", "export default {\n  async speech() {},"));
  assert.match(await w.command("dj", "announce", [{ name: "text", type: 3, value: "hi" }]), /^no: ctx\.voice\.say, prompt and play need `speak: true`/);
});

test("a preview describes what a bot would say and play in voice, as live checks it", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  const source = `export const manifest = { listen: true, speak: true, playAudio: true };
export default {
  async speech(event, ctx) {
    await ctx.voice.say("You said " + event.text, { interrupt: true });
    await ctx.voice.prompt("Cheer them on");
    await ctx.voice.play("https://cdn.example.com/theme.mp3", { title: "Theme", volume: 0.3 });
    const state = await ctx.voice.audio.skip();
    await ctx.reply("queue " + state.queue.length + ", playing " + (state.playing === null));
  },
};`;
  const preview = async (code: string) => {
    const { script, manifest } = await bundleBot({ "bot.ts": code }, "bot.ts", { pool: w.v8 });
    const event = { kind: "speech" as const, bot: "dj", guild: GUILD, channel: "100000000000000003", user: { id: USER.id, name: "Ana" }, at: Date.now(), text: "go team", seconds: 1, language: "en", addressed: true };
    return w.a.dispatcher.preview({ bot: "dj", store: "dj--preview-0", script, manifest, event });
  };
  const previewed = await preview(source);
  assert.ok(previewed.outcome.ok, JSON.stringify(previewed.outcome));
  assert.deepEqual(previewed.actions.map(action => action.type === "discord" ? action.note : `${action.type}: ${"message" in action ? action.message.content : ""}`), [
    "Says in voice now, cutting off what it is saying: \"You said go team\"; live, in its voice, once its turn comes (a preview changes nothing in Discord)",
    "Asks its voice model to speak up: \"Cheer them on\"; live, it says that in its own words (a preview changes nothing in Discord)",
    "Queues audio in voice: \"Theme\" at volume 0.3; live, it plays after what plays, and nothing plays in a preview (a preview changes nothing in Discord)",
    "Audio in voice: skip (a preview changes nothing in Discord)",
    "reply: queue 0, playing true",
  ]);
  assert.equal(w.camelRun.calls.filter(call => /\/(say|prompt|audio)/.test(call.path)).length, 0, "nothing reaches camelRun");
  // As live: play needs playAudio.
  const refused = await preview(source.replace(" playAudio: true", ""));
  assert.match(JSON.stringify(refused.outcome), /needs `playAudio: true`/);
});

/** "Join me": /join without a channel joins the caller's voice channel; its option offers only voice channels. */
const JOIN_ME = `
export const manifest = {
  listen: true,
  commands: [
    { name: "join", description: "Join your voice channel", options: [{ name: "channel", type: "channel", channelTypes: ["voice"], description: "A voice channel" }] },
    { name: "where", description: "Where am I" },
  ],
};
export default {
  async command(event, ctx) {
    if (event.name === "where") return ctx.reply("you're in " + (await ctx.voice.channelOf(event.user.id)));
    try { const { channel } = await ctx.voice.join(event.options.channel ? String(event.options.channel) : undefined); await ctx.reply("joined " + channel); }
    catch (error) { await ctx.reply("no: " + error.message); }
  },
  async speech() {},
};`;

test("a call's realtime brain: the owner's voice, who speaks by name, transcripts written never spoken, stop, and its cost on the bot's day", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  const { rest, gateway, camelRun, a, b } = w;
  await w.release("mochi", TALKER);
  // Its owner picked George (Settings → Voice): its session asks for George's OpenAI realtime voice, ballad, which the
  // model has (fable, the voice George once fell back to, it refuses: the call fell back to Rachel's alloy).
  await a.db.query("insert into users (id, name) values ('owner', 'Owner') on conflict do nothing");
  await a.db.query("insert into app_bots (bot, owner, voice) values ('mochi', 'owner', 'george') on conflict (bot) do update set voice = 'george'");
  // Ana is in the voice channel already (her voice state, with her member, as the gateway gave it).
  gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: VOICE, user_id: USER.id, session_id: "s-ana", member: { user: USER, nick: "Ana [mod]" } });
  assert.equal(await w.join("mochi"), "listening");
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: VOICE, self_mute: false, self_deaf: false });
  const created = camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions");
  assert.equal(created.length, 1);
  const body = created[0]!.body;
  assert.equal(body.brain, "realtime");
  assert.deepEqual([body.voice, body.realtime.provider, body.realtime.voice], ["ballad", "openai", "ballad"]);
  assert.match(body.realtime.instructions, /^You are mochi, a Discord bot: Listens\./);
  assert.equal(body.deliver, undefined, "no agent declared: the model only talks");
  assert.deepEqual(body.speakers, { [USER.id]: "Ana mod" });
  assert.deepEqual((await a.db.query("select realtime, speak from voice_calls where bot = 'mochi'")).rows, [{ realtime: true, speak: true }]);
  // Someone else comes into the channel: camelRun hears their name.
  const BO = { id: "300000000000000002", username: "bo", global_name: "Bo" };
  gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: VOICE, user_id: BO.id, session_id: "s-bo", member: { user: BO } });
  await until(() => camelRun.calls.some(call => call.method === "PATCH" && call.body.speakers), 10_000);
  assert.deepEqual(camelRun.calls.find(call => call.method === "PATCH" && call.body.speakers)!.body, { speakers: { [USER.id]: "Ana mod", [BO.id]: "Bo" } });

  // What was said reaches the webhook, answered by the model already: the speech handler gets the transcript, its reply
  // is written in the voice chat and never spoken, and what it cost is the bot's, once.
  const utterance = (id: string, text: string, addressed: boolean) => ({
    id, type: "voice.utterance", created: Math.floor(Date.now() / 1000),
    data: { session: "vs_1", provider: "discord", guildId: GUILD, channelId: VOICE, botUserId: APP_USER, speakerId: USER.id, seq: 1, text, language: null, seconds: 1.5, startedAt: Date.now() - 1500, endedAt: Date.now(), ended: "silence", costUsd: 0.0002, addressed, brain: "realtime", subject: "bot:mochi", metadata: { botId: "mochi", app: APP, guild: GUILD } },
  });
  assert.equal((await w.webhook(b, utterance("evt_rt_1", "mochi tell me a joke", true))).status, 204);
  assert.equal((await w.webhook(a, utterance("evt_rt_1", "mochi tell me a joke", true))).status, 204);
  assert.equal((await w.webhook(b, utterance("evt_rt_2", "anyway", false))).status, 204);
  await until(() => rest.find("POST", `/channels/${VOICE}/messages`).filter(post => /You said/.test(post.body.content)).length === 2, 20_000);
  assert.deepEqual(rest.find("POST", `/channels/${VOICE}/messages`).filter(post => /You said/.test(post.body.content)).map(post => post.body.content).sort(), ["**You said** anyway", "**You said** mochi tell me a joke (to me)"]);
  assert.equal(camelRun.calls.filter(call => call.path.endsWith("/speak") && call.method === "POST").length, 0, "nothing said but by the model");
  assert.ok(Math.abs(Number((await a.db.query("select usd from bot_ai_spend where bot = 'mochi'")).rows[0].usd) - 0.0004) < 1e-9, "counted once each");

  // What the model said is recorded once per event on its day, for the dashboard: camelRun's end-user credit keeps the
  // budget (and ends the session, `budget`, once it is used).
  const ended = (id: string, costUsd: number) => ({ id, type: "voice.speech.ended", created: 1, data: { session: "vs_1", speechId: "sp_2", reason: "done", seconds: 3, costUsd, brain: "realtime", metadata: { botId: "mochi" } } });
  const spent = async () => Number((await a.db.query("select coalesce(sum(usd), 0) as usd from bot_ai_spend where bot = 'mochi'")).rows[0].usd);
  const before = await spent();
  assert.equal((await w.webhook(b, ended("evt_4", 0.25))).status, 204);
  assert.equal((await w.webhook(a, ended("evt_4", 0.25))).status, 204);
  assert.ok(Math.abs(await spent() - before - 0.25) < 1e-9);

  // /hush cuts off what the model is saying.
  assert.equal(await w.command("mochi", "hush"), "hushed");
  assert.ok(camelRun.calls.some(call => call.method === "DELETE" && call.path === "/v1/voice/sessions/vs_1/speak"));
  assert.equal(await w.command("mochi", "leave"), "left");

  // The call ends: the rest of its total (the model listening, staying silent, the answer cut off: camelRun reports
  // those in no event of their own) goes on the bot's day, once, whichever node has it. A speech that ended before the
  // end but reached us after it adds nothing: the total had it.
  const end = { id: "evt_end", type: "voice.session.ended", created: 1, data: { session: "vs_1", guildId: GUILD, reason: "requested", startedAt: Date.now() - 60_000, endedAt: Date.now(), utterances: 2, speechSeconds: 3, costUsd: 1.25, metadata: { botId: "mochi" } } };
  assert.equal((await w.webhook(b, end)).status, 204);
  assert.ok(Math.abs(await spent() - 1.25) < 1e-9, "the call's whole cost");
  assert.equal((await w.webhook(a, end)).status, 204);
  assert.equal((await w.webhook(b, ended("evt_5", 0.05))).status, 204);
  assert.ok(Math.abs(await spent() - 1.25) < 1e-9, "once");
  assert.deepEqual((await a.db.query("select bot, counted_usd::float, total_usd::float from voice_session_spend")).rows, [{ bot: "mochi", counted_usd: 0.2504, total_usd: 1.25 }]);

  // camelRun can't start a realtime brain (no provider key): the bot hears voice isn't available, and the shard leaves.
  camelRun.state.refuse = { status: 400, code: "REALTIME_UNAVAILABLE" };
  assert.equal(await w.join("mochi", VOICE, "vsess-2"), "no: Voice isn't available right now");
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: null, self_mute: true, self_deaf: false });

  // In a preview nothing is spoken: the speech handler runs on the transcript and writes.
  const { script, manifest } = await bundleBot({ "bot.ts": TALKER }, "bot.ts", { pool: w.v8 });
  const event = { kind: "speech" as const, bot: "mochi", guild: GUILD, channel: "100000000000000003", user: { id: USER.id, name: "Ana" }, at: Date.now(), text: "mochi hi", seconds: 1, language: "en", addressed: true };
  const previewed = await a.dispatcher.preview({ bot: "mochi", store: "mochi--preview-0", script, manifest, event });
  assert.ok(previewed.outcome.ok, JSON.stringify(previewed.outcome));
  assert.deepEqual(previewed.actions.map(action => action.type === "discord" ? action.note : `${action.type}: ${"message" in action ? action.message.content : ""}`), ["reply: **You said** mochi hi (to me)"]);
});

test("auto-join: a bot that talks joins the voice channel a person enters, stays put, and holds off after /leave; one that only listens doesn't", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  const { gateway, camelRun } = w;
  await w.release("listener");
  // One made before auto-join (no autoJoin, though it talks) doesn't: "mochi" asks for it.
  await w.release("oldtalker", TALKER.replace("autoJoin: false,", ""));
  await w.release("mochi", TALKER.replace("autoJoin: false,", "autoJoin: true,"));
  const BO = { id: "300000000000000002", username: "bo", global_name: "Bo" };
  const enter = (user: typeof USER, channel: string | null) =>
    gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: channel, user_id: user.id, session_id: `s-${user.id}`, member: { user } });
  const sessions = () => camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions");

  // Ana comes into Voice: mochi joins her by itself, unmuted and realtime; listener (it only listens) and oldtalker don't.
  const ops = w.voiceOps().length;
  enter(USER, VOICE);
  await until(() => w.voiceOps().length > ops, 20_000);
  assert.deepEqual(w.voiceOps().at(-1), { guild_id: GUILD, channel_id: VOICE, self_mute: false, self_deaf: false });
  w.answer(VOICE, "vsess-auto", "vtoken-auto");
  await w.eventually(async () => (await w.calls()).some(call => call.bot === "mochi" && call.state === "live"), 20_000);
  assert.equal(sessions().at(-1)!.body.brain, "realtime");
  // Bo comes into Lounge: it stays where it is talking.
  const live = w.voiceOps().length;
  enter(BO, LOUNGE);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(w.voiceOps().length, live);
  assert.equal(sessions().length, 1);

  // /leave: it leaves and doesn't come straight back when someone comes in again.
  assert.equal(await w.command("mochi", "leave"), "left");
  enter(USER, null);
  enter(USER, VOICE);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.deepEqual(await w.calls(), []);
  assert.equal(sessions().length, 1);
  assert.equal((await w.a.db.query("select reason from voice_auto_join_holds where bot = 'mochi'")).rows[0].reason, "left");
  // Once the hold is over, it joins again.
  await w.a.db.query("update voice_auto_join_holds set until = now() - interval '1 second'");
  const before = w.voiceOps().length;
  enter(USER, null);
  enter(USER, LOUNGE);
  await until(() => w.voiceOps().length > before, 20_000);
  assert.equal(w.voiceOps().at(-1)!.channel_id, LOUNGE);
});

test("a call nobody used: a schedule can't join that channel again until a person comes in or asks; other channels and asked joins can", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  const { a, b, camelRun } = w;
  // A keep-alive: a schedule that joins Voice (Lounge with "lounge"), as idle bots held camel's voice sessions with.
  await w.release("keeper", SOURCE.replace("export default {", `export default {
  async schedule(event, ctx) { await ctx.voice.join(event.name === "lounge" ? "${LOUNGE}" : "${VOICE}"); },`)
    .replace("listen: true,", `listen: true, schedules: [{ name: "stay", every: "0 0 1 1 *" }, { name: "lounge", every: "0 0 1 1 *" }],`));
  const sessions = () => camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").length;
  /** The schedule `name` runs on node B (Discord answers its join, if it sends one): its event's outcome. */
  const scheduled = async (name: string, voiceSession: string) => {
    const sent = w.voiceOps().length, at = Date.now();
    let done = false;
    const ran = b.dispatcher.dispatch({ kind: "schedule", bot: "keeper", name, guild: null, channel: null, user: null, at, scheduledAt: at, firedAt: at }).finally(() => { done = true; });
    await until(() => done || w.voiceOps().length > sent, 20_000);
    if (w.voiceOps().length > sent) w.answer(w.voiceOps().at(-1)!.channel_id, voiceSession, `vtoken-${voiceSession}`);
    await ran;
    return (await a.db.query("select ok, error from bot_events where bot = 'keeper' and kind = 'schedule' order by id desc limit 1")).rows[0];
  };
  const end = async (session: string, reason: string) => {
    const left = (await w.calls()).length;
    const data = { session, provider: "discord", guildId: GUILD, channelId: VOICE, metadata: { botId: "keeper" }, reason, startedAt: 1, endedAt: 2, utterances: 0, speechSeconds: 0, costUsd: 0 };
    assert.equal((await w.webhook(b, { id: `evt_${session}`, type: "voice.session.ended", created: 1, data })).status, 204);
    await w.eventually(async () => (await w.calls()).length < left);
  };
  const holds = async () => (await a.db.query("select bot, guild, channel, reason from voice_idle_holds")).rows;

  // No call before: the schedule joins.
  assert.deepEqual(await scheduled("stay", "vsess-1"), { ok: true, error: null });
  assert.equal((await w.calls())[0]?.state, "live");

  // Nobody spoke for 30 minutes: camelRun ends it, the bot's logs say why and when it can come back.
  await end("vs_1", "idle");
  assert.deepEqual(await holds(), [{ bot: "keeper", guild: GUILD, channel: VOICE, reason: "idle" }]);
  const logs = (await a.db.query("select message from bot_logs where bot = 'keeper' and event_id = 0 order by id")).rows.map(row => row.message);
  assert.deepEqual(logs, [`camel: stopped listening in voice channel ${VOICE}: nobody spoke for a while; its code joins it again once a person comes in or asks`]);

  // The schedule's next join is refused, saying why, before anything reaches Discord or camelRun.
  const ops = w.voiceOps().length;
  const refused = await scheduled("stay", "vsess-x");
  assert.equal(refused.ok, false);
  assert.match(refused.error, /camel ended the bot's last call in that voice channel because nobody spoke for a while, so its code doesn't join it again until a person comes into the channel or asks/);
  assert.equal(w.voiceOps().length, ops);
  assert.equal(sessions(), 1);

  // Another channel isn't held.
  assert.deepEqual(await scheduled("lounge", "vsess-2"), { ok: true, error: null });
  assert.equal((await w.calls())[0]?.channel, LOUNGE);
  assert.deepEqual(await holds(), [], "a join that went through clears the server's hold");
  await end("vs_2", "empty");
  assert.deepEqual(await holds(), [{ bot: "keeper", guild: GUILD, channel: LOUNGE, reason: "empty" }]);

  // A person asks (/join): it joins, held or not, and the hold goes.
  assert.equal(await w.join("keeper", LOUNGE, "vsess-3"), "listening");
  assert.deepEqual(await holds(), []);
  await end("vs_3", "empty");
  assert.equal((await scheduled("lounge", "vsess-y")).ok, false);

  // A person comes into another channel: still held. Into Lounge: the schedule joins again.
  const enter = (channel: string | null) => w.gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: channel, user_id: USER.id, session_id: "s-ana", member: { user: USER } });
  enter(VOICE);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal((await holds()).length, 1);
  enter(LOUNGE);
  await w.eventually(async () => (await holds()).length === 0);
  assert.deepEqual(await scheduled("lounge", "vsess-4"), { ok: true, error: null });
  assert.equal(sessions(), 4);
});

const RECORDER = `
export const manifest = {
  listen: true,
  recordVoice: true,
  commands: [
    { name: "join", description: "Listen", options: [{ name: "channel", type: "channel", description: "The voice channel", required: true }] },
    { name: "record", description: "Record" },
    { name: "stop", description: "Stop recording" },
    { name: "forget", description: "Delete a recording", options: [{ name: "id", type: "string", description: "Its id", required: true }] },
  ],
};
export default {
  async command(event, ctx) {
    try {
      if (event.name === "join") { await ctx.voice.join(String(event.options.channel)); return ctx.reply("listening"); }
      if (event.name === "record") { const started = await ctx.voice.record.start(); return ctx.reply("recording " + started.id + " for " + started.maxMinutes); }
      if (event.name === "forget") return ctx.reply("deleted " + (await ctx.voice.record.delete(String(event.options.id))).deleted);
      const rec = await ctx.voice.record.stop();
      await ctx.discord.send("${CHANNEL}", { content: "the call", files: rec.files });
      return ctx.reply("stopped " + rec.endedBy + " " + rec.seconds + "s " + rec.files.map(file => file.name + ":" + (file.handle ? "attached" : file.error)).join(","));
    } catch (error) { return ctx.reply("no: " + error.message); }
  },
  async recording(event, ctx) { await ctx.reply({ content: "ended " + event.recording.endedBy, files: event.recording.files }); },
};`;

test("recording: camel says so before it starts, tells people who join, and when it stops; stop answers the files, and one that ends by itself comes to the recording handler", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  await w.release("taper", RECORDER);
  assert.equal(await w.join("taper"), "listening");
  const said = () => w.rest.find("POST", `/channels/${VOICE}/messages`).map(request => String(request.body?.content ?? ""));

  // Its join notice says audio is kept only when camel says it is recording.
  assert.match(w.camelRun.calls.find(call => call.method === "POST" && call.path === "/v1/voice/sessions")!.body.notice, /Audio is not stored unless camel says here that it is recording\.$/);

  // No notice, no recording: camelRun is never asked.
  const handler = w.rest.handler;
  w.rest.handler = req => req.method === "POST" && req.path === `/channels/${VOICE}/messages` && /is recording/.test(String(req.body?.content)) ? { status: 403, body: { message: "Missing Permissions", code: 50013 } } : handler(req);
  assert.match(await w.command("taper", "record"), /^no: camel couldn't post the notice that the bot is recording in the voice channel's chat \(it needs Send Messages there\), so it didn't record$/);
  assert.ok(!w.camelRun.calls.some(call => call.path.endsWith("/recording")));
  w.rest.handler = handler;

  // Started: camel's notice in the voice channel's chat first, then camelRun records.
  const reply = await w.command("taper", "record");
  assert.match(reply, /^recording vr_\d+ for 60$/);
  assert.ok(said().some(text => /^\*\*taper\*\* is recording this voice channel now: everyone's voice here is saved as audio \(for up to 60 minutes\)/.test(text)), said().join("\n"));
  const started = w.camelRun.calls.find(call => call.method === "POST" && call.path.endsWith("/recording"))!;
  assert.deepEqual(started.body, { tracks: "mixed", maxMinutes: 60, maxBytes: 24 * 1024 * 1024, retentionHours: 720, metadata: { botId: "taper", guild: GUILD } });
  assert.match(await w.command("taper", "record"), /^no: The bot is recording that call already/);

  // Someone comes in while it records: they are told (once a minute a channel).
  const before = said().length;
  w.gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: VOICE, user_id: USER.id, session_id: "u1", member: { user: USER, roles: [] } });
  await w.eventually(async () => said().length > before);
  assert.match(said().at(-1)!, /is recording this voice channel: everyone's voice here is saved as audio/);

  // Stopped: the files are this event's, attached where the code sends them.
  assert.equal(await w.command("taper", "stop"), "stopped stopped 12s recording.ogg:attached");
  const sent = w.rest.find("POST", `/channels/${CHANNEL}/messages`).find(request => request.files?.length);
  assert.deepEqual(sent?.files?.map(file => [file.name, file.data.toString()]), [["recording.ogg", "OggS"]]);
  assert.match(said().at(-1)!, /^\*\*taper\*\* stopped recording this voice channel\.$/);
  assert.match(await w.command("taper", "stop"), /^no: The bot isn't recording there/);

  // One that reached its limit: camelRun's webhook, to the recording handler, which posts it in the voice chat.
  const second = (await w.command("taper", "record")).split(" ")[1]!;
  const session = [...w.camelRun.state.recordings.keys()][0]!;
  w.camelRun.state.recordings.delete(session);
  const ended = { id: second, session, state: "ready", tracks: "mixed", maxMinutes: 60, startedAt: Date.now() - 3_600_000, endedAt: Date.now(), endReason: "max_duration", seconds: 3600,
    files: [{ name: "recording.ogg", contentType: "audio/ogg", bytes: 4, seconds: 3600 }], expiresAt: Date.now() + 30 * 86_400_000, metadata: { botId: "taper", guild: GUILD } };
  for (let i = 0; i < 2; i++) {
    const response = await w.webhook(w.a, { id: "evt_rec_1", type: "voice.recording.ended", created: Math.floor(Date.now() / 1000), data: { session, recording: ended, metadata: {} } });
    assert.equal(response.status, 204);
  }
  await w.eventually(async () => w.rest.find("POST", `/channels/${VOICE}/messages`).some(request => request.files?.length));
  const posted = w.rest.find("POST", `/channels/${VOICE}/messages`).filter(request => request.files?.length);
  assert.equal(posted.length, 1, "once, however often the webhook comes");
  assert.equal(posted[0]!.body.content, "ended maxMinutes");
  assert.ok(said().some(text => text === "**taper** stopped recording this voice channel (it reached 60 minutes, its longest)."));

  // The bot's own recordings only; deleting one deletes it at camelRun.
  assert.equal(await w.command("taper", "forget", [{ name: "id", type: 3, value: "vr_000000000000000000000999" }]), "deleted false");
  assert.ok(!w.camelRun.calls.some(call => call.method === "DELETE" && call.path.endsWith("vr_000000000000000000000999")), "another's is never asked for");
  assert.equal(await w.command("taper", "forget", [{ name: "id", type: 3, value: second }]), "deleted true");
  assert.ok(w.camelRun.calls.some(call => call.method === "DELETE" && call.path === `/v1/voice/recordings/${second}`));
});

test("personAsked: a person's command, press, message, reaction, move or speech asks; a schedule, a bot's message or move, an agent's turn doesn't", () => {
  const base = { bot: "b", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "Ana" }, at: 1 };
  const asked = (event: object) => personAsked(event as never);
  assert.equal(asked({ ...base, kind: "command", name: "join" }), true);
  assert.equal(asked({ ...base, kind: "interaction" }), true);
  assert.equal(asked({ ...base, kind: "reaction" }), true);
  assert.equal(asked({ ...base, kind: "speech" }), true);
  assert.equal(asked({ ...base, kind: "message", message: { id: "1", content: "join" } }), true);
  assert.equal(asked({ ...base, kind: "message", message: { id: "1", content: "join", fromBot: { depth: 1 } } }), false);
  assert.equal(asked({ ...base, kind: "voice", action: "join", member: { bot: false } }), true);
  assert.equal(asked({ ...base, kind: "voice", action: "join", member: { bot: true } }), false);
  assert.equal(asked({ ...base, kind: "schedule", name: "stay", user: null }), false);
  assert.equal(asked({ ...base, kind: "agent" }), false);
  assert.equal(asked({ ...base, kind: "member" }), false);
});

test("join me: /join without a channel joins the caller's voice channel, and says so when they aren't in one", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  await w.release("joiner", JOIN_ME);
  // The command's channel option lists only voice channels in Discord's picker.
  const registered = w.rest.find("PUT", `/applications/${APP}/guilds/${GUILD}/commands`).concat(w.rest.find("POST", `/applications/${APP}/guilds/${GUILD}/commands`), w.rest.find("PATCH", `/applications/${APP}/guilds/${GUILD}/commands`));
  const options = JSON.stringify(registered.map(request => request.body));
  assert.match(options, /"channel_types":\[2\]/);

  assert.equal(await w.command("joiner", "where"), "you're in null");
  assert.equal(await w.command("joiner", "join"), "no: you're not in a voice channel in this server: join one first, or pick one");
  assert.deepEqual(w.voiceOps(), []);
  w.person.channel = LOUNGE;
  assert.equal(await w.command("joiner", "where"), `you're in ${LOUNGE}`);
  assert.equal(await w.join("joiner", LOUNGE, "vsess-1", { me: true }), `joined ${LOUNGE}`);
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: LOUNGE, self_mute: true, self_deaf: false });
  assert.deepEqual((await w.calls()).map(call => [call.bot, call.channel, call.state]), [["joiner", LOUNGE, "live"]]);
});

test("a release: speak turned on joins again realtime, the same manifest changes nothing, a talking call from before realtime joins again realtime, and one that stops listening leaves", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  const { rest, camelRun } = w;
  await w.release("mochi");
  assert.equal(await w.join("mochi"), "listening");
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: VOICE, self_mute: true, self_deaf: false });

  // The same manifest again: nothing changes.
  const sessions = () => camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").length;
  await w.release("mochi");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(sessions(), 1);

  // Version 3 speaks: its listening session ends, and it joins again unmuted, realtime, with a notice saying so.
  const ops = w.voiceOps().length;
  await w.release("mochi", TALKER);
  await until(() => w.voiceOps().slice(ops).some(d => d.channel_id === VOICE && d.self_mute === false), 20_000);
  w.answer(VOICE, "vsess-2", "vtoken-2");
  await w.eventually(async () => (await w.calls()).some(call => call.session === "vs_2" && call.state === "live"), 20_000);
  assert.ok(camelRun.calls.some(call => call.method === "DELETE" && call.path === "/v1/voice/sessions/vs_1"));
  assert.equal(camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").at(-1)!.body.brain, "realtime");
  // The notice is posted once the call is live, not before: wait for it as for the call (under load it comes later).
  await w.eventually(async () => /^\*\*mochi\*\* is listening, transcribing speech and may speak/.test(rest.find("POST", `/channels/${VOICE}/messages`).at(-1)?.body.content ?? ""), 20_000);
  assert.deepEqual((await w.a.db.query("select speak, realtime from voice_calls where bot = 'mochi'")).rows, [{ speak: true, realtime: true }]);
  const logs = async () => (await w.a.db.query("select message from bot_logs where bot = 'mochi' and event_id = 0 order by id")).rows.map(row => row.message);
  await w.eventually(async () => (await logs()).includes(`camel: joined voice channel ${VOICE} again to talk: its new version speaks`));

  // A talking call from before realtime voice that someone talks in: it joins again, realtime, at its first utterance (once).
  await w.a.db.query("update voice_calls set realtime = false where bot = 'mochi'");
  const legacy = (await w.calls())[0]!.session as string;
  const said = (id: string) => ({ id, type: "voice.utterance", created: 1, data: { session: legacy, provider: "discord", guildId: GUILD, channelId: VOICE, botUserId: APP_USER, speakerId: USER.id, seq: 1, text: "hello?", language: "en", seconds: 1, startedAt: 1, endedAt: 2, ended: "silence", costUsd: 0, subject: "bot:mochi", metadata: { botId: "mochi" } } });
  const before = sessions();
  const beforeRejoinOps = w.voiceOps().length;
  assert.equal((await w.webhook(w.b, said("evt_legacy_1"))).status, 204);
  assert.equal((await w.webhook(w.b, said("evt_legacy_2"))).status, 204);
  // The previous join has the same OP 4 body. Wait for a new one before answering with fresh credentials.
  await until(() => w.voiceOps().slice(beforeRejoinOps).some(op => op.channel_id === VOICE && op.self_mute === false), 20_000);
  w.answer(VOICE, "vsess-3", "vtoken-3");
  await w.eventually(async () => (await w.calls()).some(call => call.session === "vs_3" && call.state === "live"), 20_000);
  assert.equal(sessions(), before + 1, "joined again once");
  assert.ok(camelRun.calls.some(call => call.method === "DELETE" && call.path === `/v1/voice/sessions/${legacy}`));
  assert.equal(camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").at(-1)!.body.brain, "realtime");

  // A version that doesn't listen: it leaves.
  await w.release("mochi", "export default { async message() {} };");
  await w.eventually(async () => (await w.calls()).length === 0, 20_000);
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: null, self_mute: true, self_deaf: false });
  await w.eventually(async () => (await logs()).includes(`camel: left voice channel ${VOICE}: its new version doesn't listen`));
});

/** A voice character with a wake word, its own voice and style; `only` limits whose speech reaches its code. */
const CHARACTER = `
export const manifest = {
  listen: true, speak: true, wakeWords: ["mochi"],
  commands: [
    { name: "join", description: "Listen", options: [{ name: "channel", type: "channel", description: "The voice channel", required: true }] },
    { name: "only", description: "Hear only a role", options: [{ name: "channel", type: "channel", description: "The voice channel", required: true }] },
    { name: "where", description: "Calls" },
    { name: "leave", description: "Stop listening" },
  ],
};
export default {
  async command(event, ctx) {
    try {
      if (event.name === "leave") return ctx.reply((await ctx.voice.leave()).left ? "left" : "not in voice");
      if (event.name === "where") return ctx.reply(JSON.stringify((await ctx.voice.list()).map(call => [call.guild, call.channel, call.speaks])));
      const options = event.name === "only" ? { only: ["700000000000000001"], style: "Whisper." }
        : { voice: "coral", style: "Warm and brief.", bargeIn: false, pauseMs: 1200, language: "es", vocabulary: ["Canberra"], ignore: ["300000000000000077"] };
      await ctx.voice.join(String(event.options.channel), options);
      await ctx.reply("listening");
    } catch (error) { await ctx.reply("no: " + error.message); }
  },
  async speech(event, ctx) { await ctx.reply("heard " + event.text + (event.addressed ? " (addressed)" : "")); },
};`;

test("voice options: a session made as the bot asked (its style in the persona, its wake words address it), and only whom it listens to reach its code", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  const { rest, camelRun, a, b } = w;
  await w.release("talky", CHARACTER);

  // The session is made as join asked: its voice, barge-in off, a longer pause, the language, and the words to expect
  // (the bot's name and wake words too); the member it ignores is never heard. Its style is how the persona speaks, and
  // its wake words are the names that address it in a group.
  assert.equal(await w.join("talky"), "listening");
  const created = camelRun.calls.find(call => call.method === "POST" && call.path === "/v1/voice/sessions")!;
  assert.equal(created.body.voice, "coral");
  assert.equal(created.body.bargeIn, false);
  assert.equal(created.body.silenceMs, 1200);
  assert.equal(created.body.language, "es");
  assert.equal(created.body.prompt, "talky, mochi, Canberra");
  assert.deepEqual(created.body.ignoreUserIds, ["300000000000000077"]);
  assert.equal(created.body.realtime.instructions, "You are talky, a Discord bot: Listens.\n\nHow you speak: Warm and brief.");
  assert.deepEqual(created.body.addressing, { names: ["talky", "mochi"] });
  assert.equal(await w.command("talky", "where"), JSON.stringify([[GUILD, VOICE, true]]));

  const utterance = (id: string, text: string, addressed: boolean, speakerId = USER.id) => ({
    id, type: "voice.utterance", created: 1,
    data: { session: "vs_1", provider: "discord", guildId: GUILD, channelId: VOICE, botUserId: APP_USER, speakerId, seq: 1, text, language: "es", seconds: 1, startedAt: 1_000, endedAt: 2_000, ended: "silence", costUsd: 0.001, addressed, brain: "realtime", subject: "bot:talky", metadata: { botId: "talky" } },
  });
  const speech = async () => (await a.db.query("select count(*)::int as n from bot_events where bot = 'talky' and kind = 'speech'")).rows[0].n;
  const spent = async () => Number((await a.db.query("select coalesce(sum(usd), 0) as usd from bot_ai_spend where bot = 'talky'")).rows[0].usd);

  // Every line reaches its code, addressed as the call judged it; its transcription is its cost, once each.
  assert.equal((await w.webhook(b, utterance("evt_1", "hola a todos", false))).status, 204);
  assert.equal((await w.webhook(a, utterance("evt_1", "hola a todos", false))).status, 204);
  assert.equal((await w.webhook(b, utterance("evt_2", "Mochi, ¿qué hora es?", true))).status, 204);
  await until(() => rest.find("POST", `/channels/${VOICE}/messages`).filter(post => /^heard/.test(post.body.content)).length === 2, 20_000);
  assert.deepEqual(rest.find("POST", `/channels/${VOICE}/messages`).filter(post => /^heard/.test(post.body.content)).map(post => post.body.content).sort(), ["heard Mochi, ¿qué hora es? (addressed)", "heard hola a todos"]);
  assert.ok(Math.abs(await spent() - 0.002) < 1e-9);

  // Joined again with `only`: speech from members outside it doesn't reach its code (still its cost, once).
  assert.equal(await w.command("talky", "only", [{ name: "channel", type: 7, value: VOICE }]), "listening");
  assert.deepEqual((await a.db.query("select options from voice_calls where bot = 'talky'")).rows[0].options, { only: ["700000000000000001"], style: "Whisper.", voiceName: "coral" });
  assert.equal((await w.webhook(b, utterance("evt_5", "mochi, hola", true))).status, 204);
  assert.equal((await w.webhook(a, utterance("evt_5", "mochi, hola", true))).status, 204);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(await speech(), 2);
  assert.ok(Math.abs(await spent() - 0.003) < 1e-9);
  assert.equal(camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").length, 1, "no new session");

  // For ops: a call camelRun ended is recorded with why, even after a leave.
  assert.equal(await w.command("talky", "leave"), "left");
  const end = { id: "evt_e1", type: "voice.session.ended", created: 1, data: { session: "vs_1", guildId: GUILD, reason: "requested", startedAt: Date.now() - 60_000, endedAt: Date.now(), utterances: 5, speechSeconds: 12, costUsd: 0.004, metadata: { botId: "talky" } } };
  assert.equal((await w.webhook(b, end)).status, 204);
  assert.deepEqual((await a.db.query("select bot, reason, utterances from voice_sessions_ended")).rows, [{ bot: "talky", reason: "requested", utterances: 5 }]);
  // And the rest of its total on the bot's day, once: its three utterances were $0.003 of $0.004.
  assert.ok(Math.abs(await spent() - 0.004) < 1e-9);
  assert.equal((await w.webhook(a, end)).status, 204);
  assert.ok(Math.abs(await spent() - 0.004) < 1e-9);
});

test("previews do voice as live: only voice channels join, stop needs a call, and a channel option picks Lounge", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  const source = `
export const manifest = { listen: true, speak: true };
export default {
  async schedule(event, ctx) {
    for (const step of event.data.steps) {
      try {
        if (step.join !== undefined) ctx.log("joined " + (await ctx.voice.join(step.join ?? undefined, step.character ? { voice: { provider: "elevenlabs", id: "cat-library-id", name: "Cartoon Cat" } } : undefined)).channel);
        if (step.stop) ctx.log("stopped " + (await ctx.voice.stop()).stopped);
        if (step.leave) ctx.log("left " + (await ctx.voice.leave()).left);
      } catch (error) { ctx.log("no: " + error.message); }
    }
  },
  async speech(event, ctx) { await ctx.reply("heard " + event.text); },
};`;
  const { script, manifest } = await bundleBot({ "bot.ts": source }, "bot.ts", { pool: w.v8 });
  await w.a.directory.upsertBot({ id: "vp", name: "vp", description: "Voice preview" });
  const run = async (steps: Array<Record<string, string | boolean | null>>) => {
    const event = { kind: "schedule" as const, bot: "vp", name: "go", guild: null, channel: null, user: null, at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now(), data: { steps } };
    const previewed = await w.a.dispatcher.preview({ bot: "vp", store: "vp--preview-0", script, manifest, event });
    assert.ok(previewed.outcome.ok, JSON.stringify(previewed.outcome));
    return { logs: previewed.outcome.logs.map(line => line.message), notes: previewed.actions.map(action => action.type === "discord" ? action.note : action.type) };
  };
  const { PREVIEW_CHANNELS, PREVIEW_VOICE } = await import("../src/api/bots.ts");
  const character = await run([{ join: PREVIEW_VOICE.games, character: true }]);
  assert.ok(character.notes.some(note => note?.includes("voice elevenlabs/Cartoon Cat")), JSON.stringify(character.notes));
  // Stop before any join: refused as live.
  assert.deepEqual((await run([{ stop: true }])).logs, ["no: The bot isn't in a voice channel there: ctx.voice.join first"]);
  // A text channel isn't joined; Games is; leave leaves.
  const games = await run([{ join: PREVIEW_CHANNELS.general }, { join: PREVIEW_VOICE.games }, { stop: true }, { leave: true }, { leave: true }, { stop: true }]);
  assert.deepEqual(games.logs, [
    `no: channel ${PREVIEW_CHANNELS.general} (#general) isn't a voice channel: ctx.voice.join takes a voice channel's id (the test server's are Lounge and Games)`,
    `joined ${PREVIEW_VOICE.games}`, "stopped true", "left true", "left false", "no: The bot isn't in a voice channel there: ctx.voice.join first",
  ]);
  assert.deepEqual(games.notes, [
    "Joined voice channel Games to talk; live, a realtime voice model talks with the people there as the bot, asking its first agent for anything beyond talk, and camel posts in its chat that it is listening. Nothing is heard in a typed preview: start a live voice test to talk with it (a preview changes nothing in Discord)",
    "Stopped talking in voice (a preview changes nothing in Discord)",
    "Left voice (a preview changes nothing in Discord)",
  ]);
  // "Join me" joins Lounge, where the test server's people are; an unknown id isn't a voice channel there.
  assert.deepEqual((await run([{ join: null }, { join: "123456789012345678" }])).logs, [
    `joined ${PREVIEW_VOICE.lounge}`, `no: channel 123456789012345678 isn't a voice channel in the test server: its voice channels are Lounge (${PREVIEW_VOICE.lounge}) and Games (${PREVIEW_VOICE.games})`,
  ]);
  // A speech event is a transcript: its handler writes, nothing is spoken.
  const speech = { kind: "speech" as const, bot: "vp", guild: GUILD, channel: PREVIEW_VOICE.lounge, user: { id: USER.id, name: "Ana" }, at: Date.now(), text: "there", seconds: 1, language: "en", addressed: true };
  const heard = await w.a.dispatcher.preview({ bot: "vp", store: "vp--preview-0", script, manifest, event: speech });
  assert.ok(heard.outcome.ok, JSON.stringify(heard.outcome));
  assert.deepEqual(heard.actions.map(action => action.type), ["reply"]);
});

test("previews record as live but keep nothing: record needs recordVoice and a call, and stop answers a second of silence", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  const source = (record: boolean) => `
export const manifest = { listen: true, speak: true${record ? ", recordVoice: true" : ""} };
export default {
  async schedule(event, ctx) {
    try {
      if (event.data.join) await ctx.voice.join();
      const started = await ctx.voice.record.start({ maxMinutes: 10 });
      const rec = await ctx.voice.record.stop();
      ctx.log("recorded " + started.maxMinutes + " " + rec.files.map(file => file.name + " " + file.size + " " + (file.handle ? "attached" : "no")).join(","));
      await ctx.discord.send("${CHANNEL}", { files: rec.files });
    } catch (error) { ctx.log("no: " + error.message); }
  },
};`;
  await w.a.directory.upsertBot({ id: "vr", name: "vr", description: "Records" });
  const run = async (record: boolean, join: boolean) => {
    const { script, manifest } = await bundleBot({ "bot.ts": source(record) }, "bot.ts", { pool: w.v8 });
    const event = { kind: "schedule" as const, bot: "vr", name: "go", guild: null, channel: null, user: null, at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now(), data: { join } };
    const previewed = await w.a.dispatcher.preview({ bot: "vr", store: "vr--preview-0", script, manifest, event });
    return { logs: previewed.outcome.logs.map(line => line.message), notes: previewed.actions.map(action => action.type === "discord" ? action.note : action.type) };
  };
  assert.deepEqual((await run(false, true)).logs, ["no: ctx.voice.record needs `recordVoice: true` in the manifest (with `listen: true`)"]);
  assert.deepEqual((await run(true, false)).logs, ["no: The bot isn't in a voice channel there: ctx.voice.join first"]);
  const recorded = await run(true, true);
  assert.deepEqual(recorded.logs, ["recorded 10 recording.ogg 332 attached"]);
  assert.ok(recorded.notes.some(note => /^Started recording voice channel Lounge \(one file, up to 10 minutes\); live, camel first posts in its chat that the bot is recording/.test(String(note))), JSON.stringify(recorded.notes));
  assert.equal(w.camelRun.calls.filter(call => call.path.includes("recording")).length, 0, "nothing reaches camelRun");
});

test("a preview command's channel option takes the test server's voice channels by name, and only the kinds its channelTypes offer", async () => {
  const { previewMentions, PREVIEW_CHANNELS, PREVIEW_VOICE } = await import("../src/api/bots.ts");
  const owner = { id: USER.id, name: "Ana" };
  const join = (channelTypes?: Array<"voice" | "text">) => ({ name: "join", description: "d", options: [{ name: "channel", description: "d", type: "channel" as const, ...(channelTypes ? { channelTypes } : {}) }] });
  assert.deepEqual(previewMentions(join(["voice"]), { channel: "lounge" }, owner), { options: { channel: PREVIEW_VOICE.lounge }, resolved: { channels: { [PREVIEW_VOICE.lounge]: { id: PREVIEW_VOICE.lounge, name: "lounge" } } } });
  assert.equal(previewMentions(join(), { channel: "#games" }, owner).options.channel, PREVIEW_VOICE.games);
  assert.equal(previewMentions(join(), { channel: "general" }, owner).options.channel, PREVIEW_CHANNELS.general);
  assert.throws(() => previewMentions(join(["voice"]), { channel: "general" }, owner), /"general" isn't one of the test server's \(lounge or games\)/);
  assert.throws(() => previewMentions(join(["text"]), { channel: "lounge" }, owner), /"lounge" isn't one of the test server's \(try or general\)/);
});

test("with VOICE off, ctx.voice isn't available and nothing reaches Discord or the webhook route", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: false });
  await w.release("listener");
  assert.equal(await w.command("listener", "join", [{ name: "channel", type: 7, value: VOICE }]), "no: Voice calls are turned off on this camel-bots server (VOICE isn't on), so ctx.voice can't join, listen or talk here");
  assert.deepEqual(w.voiceOps(), []);
  assert.equal(w.camelRun.calls.length, 0);
  assert.equal((await w.webhook(w.b, { id: "evt_1", type: "voice.utterance", data: {} })).status, 404);
});

test("camelRun's webhook signatures: Standard Webhooks, within 5 minutes, either secret during a rotation", () => {
  const body = JSON.stringify({ id: "evt_1" });
  const now = 1_790_000_000_000;
  const sign = (secret: string, at = now) => `v1,${createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`evt_1.${at / 1000}.${body}`).digest("base64")}`;
  const headers = (signature: string, at = now) => new Headers({ "webhook-id": "evt_1", "webhook-timestamp": String(at / 1000), "webhook-signature": signature });
  const old = `whsec_${Buffer.from("old").toString("base64")}`;
  assert.ok(verifyWebhook(body, headers(sign(SECRET)), SECRET, now));
  assert.ok(verifyWebhook(body, headers(`${sign(old)} ${sign(SECRET)}`), SECRET, now));
  assert.ok(!verifyWebhook(body, headers(sign(old)), SECRET, now));
  assert.ok(!verifyWebhook(`${body} `, headers(sign(SECRET)), SECRET, now));
  assert.ok(!verifyWebhook(body, headers(sign(SECRET, now - 600_000), now - 600_000), SECRET, now));
  assert.ok(!verifyWebhook(body, new Headers(), SECRET, now));
});


test("released voice characters reach Discord realtime sessions for every provider", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  // An OpenAI character named by an OpenAI name the realtime model doesn't have (nova) is the voice it maps to (marin).
  for (const [provider, id, sent = id] of [["openai", "marin"], ["openai", "nova", "marin"], ["gemini", "Kore"], ["grok", "ara"], ["elevenlabs", "21m00Tcm4TlvDq8ikWAM"]]) {
    await w.release("character", TALKER.replace("autoJoin: false,", `autoJoin: false, voiceCharacter: ${JSON.stringify({ provider, id, ...(provider === "elevenlabs" ? { publicOwnerId: "library-owner" } : {}) })},`));
    assert.equal(await w.join("character"), "listening");
    const body = w.camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").at(-1)!.body;
    assert.equal(body.realtime.provider, provider);
    assert.equal(body.realtime.voice, sent);
    assert.equal(w.camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions" && call.body.realtime?.voice === "alloy").length, 0, "no fallback");
    assert.equal(body.realtime.publicOwnerId, provider === "elevenlabs" ? "library-owner" : undefined);
    assert.equal(body.voice, undefined, "native IDs belong only in realtime.voice: top-level voice only accepts lowercase legacy names");
    assert.equal(await w.command("character", "leave"), "left");
  }
});

test("unavailable realtime voices rejoin once with a default, including duplicate webhooks across nodes", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  await w.release("mochi", TALKER.replace("autoJoin: false,", 'autoJoin: false, voiceCharacter: { provider: "elevenlabs", id: "retired", name: "Domi", publicOwnerId: "owner" },'));
  assert.equal(await w.join("mochi"), "listening");
  const sessions = () => w.camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions");
  assert.equal(sessions()[0].body.realtime.publicOwnerId, "owner");
  const before = w.voiceOps().length;
  const failure = { session: "vs_1", reason: "error", detail: "realtime_failed", error: "ElevenLabs Agents find shared voice: unavailable to this account" };
  const retry = w.webhook(w.b, { id: "bad_voice", type: "voice.session.ended", data: failure });
  await until(() => w.voiceOps().slice(before).some(op => op.channel_id === VOICE), 20_000);
  w.answer(VOICE, "vsess-fallback", "fallback-token");
  assert.equal((await retry).status, 204);
  assert.equal(sessions().length, 2);
  assert.deepEqual([sessions()[1].body.realtime.provider, sessions()[1].body.realtime.voice], ["openai", "alloy"]);
  assert.equal(sessions()[1].body.realtime.publicOwnerId, undefined);
  await w.webhook(w.a, { id: "duplicate_voice", type: "voice.session.ended", data: failure });
  assert.equal(sessions().length, 2);
  const notices = w.rest.requests.filter(r => r.method === "POST" && r.path === `/channels/${VOICE}/messages` && String(r.body?.content).includes("ask the builder to pick another"));
  assert.equal(notices.length, 1);
  assert.match(notices[0].body.content, /Domi/);
  await w.webhook(w.b, { id: "fallback_failed", type: "voice.session.ended", data: { session: "vs_2", reason: "error", detail: "realtime_failed" } });
  assert.equal(sessions().length, 2, "the default failure never loops");
  assert.deepEqual(await w.calls(), []);
});


test("a voice rejected at session creation uses a default once, while a listening call never falls back", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  await w.release("mochi", TALKER);
  await w.a.db.query("insert into users (id, name) values ('owner', 'Owner') on conflict do nothing");
  await w.a.db.query("insert into app_bots (bot, owner, voice) values ('mochi', 'owner', 'george') on conflict (bot) do update set voice = 'george'");
  w.camelRun.state.refuse = { status: 400, code: "REALTIME_FAILED", error: "voice is unavailable to this account" };
  assert.equal(await w.join("mochi"), "listening");
  const sessions = () => w.camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions");
  assert.equal(sessions().length, 2);
  assert.deepEqual([sessions()[0].body.realtime.voice, sessions()[1].body.realtime.provider, sessions()[1].body.realtime.voice], ["ballad", "openai", "alloy"]);
  assert.match(w.rest.requests.filter(r => r.method === "POST" && r.path === `/channels/${VOICE}/messages`).map(r => String(r.body?.content)).join("\n"), /my voice 'George' isn't available/);
  await w.webhook(w.a, { id: "default_bad", type: "voice.session.ended", data: { session: "vs_1", detail: "realtime_failed" } });
  assert.equal(sessions().length, 2);
  await w.release("listener");
  assert.equal(await w.join("listener"), "listening");
  await w.webhook(w.b, { id: "listen_bad", type: "voice.session.ended", data: { session: "vs_2", detail: "realtime_failed" } });
  assert.equal(sessions().length, 3);
  assert.deepEqual(await w.calls(), []);
});

test("a call whose OpenAI voice's connection fails joins again once in that voice; refusals that aren't about the voice never change it (#535)", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  await w.release("mochi", TALKER);
  await w.a.db.query("insert into users (id, name) values ('owner', 'Owner') on conflict do nothing");
  await w.a.db.query("insert into app_bots (bot, owner, voice) values ('mochi', 'owner', 'george') on conflict (bot) do update set voice = 'george'");
  const sessions = () => w.camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions");
  const posted = () => w.rest.requests.filter(r => r.method === "POST" && r.path === `/channels/${VOICE}/messages`).map(r => String(r.body?.content));
  const logs = async () => (await w.a.db.query("select message from bot_logs where bot = 'mochi' and event_id = 0 order by id")).rows.map(row => row.message as string);

  // The account's live sessions are all in use (camelRun's 429, whose words say "voice"): the join fails saying so, and
  // no other voice is tried.
  w.camelRun.state.refuse = { status: 429, code: "VOICE_SESSION_LIMIT", error: "This account has 10 live voice sessions, its limit: end one first" };
  assert.equal(await w.join("mochi"), "no: camel's voice calls are all in use right now (it holds a few at once across all bots); try again in a few minutes");
  assert.equal(sessions().length, 1);

  // A minute into a call people talk in, its provider's connection fails (camelRun's realtime_failed): it joins again in
  // George's voice (ballad), not the default, and its logs say why.
  assert.equal(await w.join("mochi", VOICE, "vsess-2"), "listening");
  const ended = (id: string, session: string) => ({
    id, type: "voice.session.ended",
    data: { session, reason: "error", detail: "realtime_failed", error: "network (24 chars)", startedAt: Date.now() - 60_000, endedAt: Date.now(), utterances: 4, metadata: { botId: "mochi" } },
  });
  const before = w.voiceOps().length;
  const dropped = w.webhook(w.b, ended("dropped", "vs_1"));
  await until(() => w.voiceOps().slice(before).some(op => op.channel_id === VOICE), 20_000);
  w.answer(VOICE, "vsess-3", "vtoken-3");
  assert.equal((await dropped).status, 204);
  assert.equal(sessions().length, 3);
  assert.deepEqual([sessions()[2].body.realtime.provider, sessions()[2].body.realtime.voice], ["openai", "ballad"]);
  assert.deepEqual((await w.calls()).map(call => [call.session, call.state]), [["vs_2", "live"]]);
  assert.ok((await logs()).includes(`camel: joining voice channel ${VOICE} again: the voice connection failed`));
  assert.ok(!posted().some(text => /isn't available/.test(text)), "nobody is told its voice is unavailable");
  assert.ok(!(await logs()).some(text => /voice_fallback/.test(text)));

  // It fails again: once a call, so the bot leaves, saying why.
  assert.equal((await w.webhook(w.a, ended("dropped_again", "vs_2"))).status, 204);
  assert.equal(sessions().length, 3, "once a call");
  assert.deepEqual(await w.calls(), []);
  assert.ok(posted().includes("**mochi** left the voice channel: its voice connection failed."));
});

test("voiceRefused: only camelRun's refusals of a call's voice or its provider, not those whose words say \"voice\"", () => {
  const refusal = (status: number, error: string, code?: string) => new CamelRunError(status, error, code);
  const openai = "openai";
  for (const error of [
    refusal(400, "realtime.voice must be one of openai's: alloy, ash, ballad"),
    refusal(400, "voice must be a voice's name, such as alloy, coral or verse"),
    refusal(400, "realtime.publicOwnerId must be an ElevenLabs public owner ID"),
    refusal(400, "ElevenLabs Agents find shared voice: voice has no public owner"),
    refusal(404, "Voice was not found or is no longer available", "VOICE_NOT_FOUND"),
    refusal(400, "realtime.voice: Expected string, received number"),
  ]) assert.ok(voiceRefused(error, openai), error.message);
  for (const error of [
    refusal(409, "This bot already has a voice session in this server (vs_1): update it (PATCH) or end it (DELETE) first", "VOICE_SESSION_EXISTS"),
    refusal(429, "This account has 10 live voice sessions, its limit: end one first", "VOICE_SESSION_LIMIT"),
    refusal(404, "Voice sessions are not enabled on this runtime"),
    refusal(503, "This runtime has no AGENT_SECRETS_KEY, so it cannot hold voice credentials"),
    refusal(400, "discord.endpoint is not a Discord voice server"),
    refusal(400, "Voice sessions on openai need a key for openai: add one under Models & keys (PUT /v1/providers/openai/key)", "REALTIME_UNAVAILABLE"),
    refusal(402, "This voice bot has used its credit", "END_USER_CREDIT"),
    refusal(502, "camelRun answered 502"),
    new DOMException("The operation was aborted due to timeout", "TimeoutError"),
  ]) assert.ok(!voiceRefused(error, openai), error.message);
  // Another provider's refusal: the default voice is OpenAI's, which may work.
  assert.ok(voiceRefused(refusal(400, "Voice sessions on grok need a key for xai", "REALTIME_UNAVAILABLE"), "grok"));
  assert.ok(voiceRefused(refusal(400, "realtime.provider must be one of this runtime's: openai"), "gemini"));
  assert.ok(!voiceRefused(refusal(400, "realtime.provider must be one of this runtime's: openai"), openai));
});

test("realtimeFailure: a voice on another provider that failed before its call got going is the voice; any other realtime_failed is a dropped connection", () => {
  const now = Date.now();
  const early = { detail: "realtime_failed", startedAt: now - 5_000, endedAt: now, utterances: 0 };
  assert.equal(realtimeFailure(early, "elevenlabs"), "voice");
  assert.equal(realtimeFailure({ detail: "realtime_failed" }, "grok"), "voice", "no times or counts: it never got going");
  // camelRun sends startedAt null until Discord's side of the call is up, which a voice failing at once often beats.
  assert.equal(realtimeFailure({ ...early, startedAt: null }, "elevenlabs"), "voice");
  assert.equal(realtimeFailure(early, "openai"), "dropped", "OpenAI's voices are checked as the call starts");
  assert.equal(realtimeFailure(early, undefined), "dropped");
  assert.equal(realtimeFailure({ ...early, utterances: 3 }, "elevenlabs"), "dropped", "people were heard: it had got going");
  assert.equal(realtimeFailure({ ...early, startedAt: now - EARLY_FAILURE_MS }, "elevenlabs"), "dropped");
  for (const detail of ["media_crashed", "realtime_credit_failed", "realtime_unavailable", undefined]) assert.equal(realtimeFailure({ ...early, detail }, "elevenlabs"), null, String(detail));
});


test("public auto-join ignores a server without listening consent", { skip, timeout: 60_000 }, async () => {
  const w = await world({ voice: true });
  await w.release("mochi", TALKER.replace("autoJoin: false,", "autoJoin: true,"));
  await w.a.db.query("insert into users (id, name) values ('owner', 'Owner') on conflict do nothing");
  await w.a.db.query("insert into app_bots (bot, owner) values ('mochi', 'owner')");
  await w.a.db.query("insert into bot_public_servers (bot, guild, capabilities) values ('mochi', $1, '{voice}')", [GUILD]);
  const enter = (channel: string | null) => w.gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", {
    guild_id: GUILD, channel_id: channel, user_id: USER.id, session_id: "s-public", member: { user: USER },
  });
  const before = w.voiceOps().length;
  enter(VOICE);
  enter(null); enter(LOUNGE);
  // A following gateway event is a barrier: the earlier voice events have been handled.
  w.gateway.dispatchTo(w.session(), "GUILD_CREATE", { id: GUILD, name: "Consent checked", channels: [] });
  await w.eventually(async () => (await w.a.db.query("select name from discord_guilds where guild = $1", [GUILD])).rows[0]?.name === "Consent checked");
  assert.equal(w.voiceOps().length, before);
  assert.deepEqual((await w.a.db.query("select * from voice_auto_join_holds where bot = 'mochi'")).rows, [], "no refused join is attempted at all");
});

test("round 3: team blocks stop automatic voice and removal ends the live session", { skip, timeout: 60_000 }, async () => {
  const w = await world({ voice: true });
  await w.release("mochi", TALKER.replace("autoJoin: false,", "autoJoin: true,"));
  await w.a.db.query("insert into users (id, name) values ('owner', 'Owner') on conflict do nothing");
  await w.a.db.query("insert into app_bots (bot, owner) values ('mochi', 'owner')");
  await w.a.db.query("insert into bot_public_servers (bot, guild, capabilities, permissions) values ('mochi', $1, '{listen,speak,voice}', $2)", [GUILD, String((1n << 20n) | (1n << 21n))]);
  await w.a.db.query("insert into bot_public_links (bot, code, made_by, blocked_at) values ('mochi', 'testcode', 'team', now())");
  const enter = (channel: string | null) => w.gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: channel, user_id: USER.id, session_id: "s-blocked", member: { user: USER } });
  const before = w.voiceOps().length;
  enter(VOICE);
  w.gateway.dispatchTo(w.session(), "GUILD_CREATE", { id: GUILD, name: "Block checked", channels: [] });
  await w.eventually(async () => (await w.a.db.query("select name from discord_guilds where guild = $1", [GUILD])).rows[0]?.name === "Block checked");
  assert.equal(w.voiceOps().length, before);
  assert.equal((await w.a.db.query("select 1 from voice_auto_join_holds where bot = 'mochi'")).rowCount, 0);
  await w.a.db.query("update bot_public_links set blocked_at = null");
  // The normal join works after unblocking; removing through PublicLinks uses the real cross-node leave path.
  await w.join("mochi");
  const session = (await w.calls())[0].session;
  const { PublicLinks } = await import("../src/api/public-links.ts");
  const { VoiceCalls } = await import("../src/app/voice.ts");
  const voice = new VoiceCalls({ db: w.b.db, directory: w.b.directory, node: "node-b", sharedAppId: APP,
    internalSecret: "test-secret", webhookSecret: SECRET, accept: async () => true, camelRun: { url: w.camelRun.url, apiKey: "camelrun-key" }, restOf: async () => { throw new Error("leave does not read Discord"); } });
  const links = new PublicLinks({ db: w.b.db, bots: { syncServer: async () => {} } as never, voice, publicUrl: "https://bots.example" });
  await links.remove("mochi", GUILD, "owner");
  assert.deepEqual(await w.calls(), []);
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: null, self_mute: true, self_deaf: false });
  assert.ok(w.camelRun.calls.some(call => call.method === "DELETE" && call.path === `/v1/voice/sessions/${session}`));
});

test("round 4: manager removals and guild removal end live voice sessions", { skip, timeout: 90_000 }, async t => {
  for (const mode of ["unbindBot", "Bots.unbind", "guildRemoved"]) await t.test(mode, async () => {
    const w = await world({ voice: true }); await w.release("mochi"); await w.join("mochi");
    const session = (await w.calls())[0].session;
    const admin = { directory: w.b.directory, registrar: { syncGuild: async () => null } };
    if (mode === "unbindBot") {
      const { unbindBot } = await import("../src/discord/admin.ts");
      await unbindBot(admin as never, "mochi", GUILD);
    } else if (mode === "Bots.unbind") {
      const { Bots } = await import("../src/api/bots.ts");
      await new Bots({ db: w.b.db, admin } as never).unbind("mochi", GUILD, CHANNEL);
    } else await w.b.directory.guildRemoved(GUILD, true);
    assert.deepEqual(await w.calls(), []);
    assert.ok(w.camelRun.calls.some(call => call.method === "DELETE" && call.path === `/v1/voice/sessions/${session}`));
  });
});

test("final fixes: removing a bot or leaving its app ends the live voice session", { skip, timeout: 90_000 }, async t => {
  for (const mode of ["removeBot", "leaveApp"] as const) await t.test(mode, async () => {
    const w = await world({ voice: true }); await w.release("mochi"); await w.join("mochi");
    const session = (await w.calls())[0].session;
    assert.deepEqual(await w.b.directory[mode]("mochi"), [GUILD]);
    assert.deepEqual(await w.calls(), []);
    assert.ok(w.camelRun.calls.some(call => call.method === "DELETE" && call.path === `/v1/voice/sessions/${session}`));
    await lastVoiceOp(w, { guild_id: GUILD, channel_id: null, self_mute: true, self_deaf: false });
  });
});

test("round 4: joining an existing voice call records the requested agent", { skip, timeout: 60_000 }, async () => {
  const w = await world({ voice: true }); await w.release("mochi"); await w.join("mochi");
  const response = await fetch(`${w.a.url}/internal/voice`, { method: "POST", headers: { "content-type": "application/json", "x-camel-internal": "test-secret" },
    body: JSON.stringify({ op: "join", bot: "mochi", app: APP, guild: GUILD, channel: LOUNGE, name: "mochi", subject: "owner", realtime: { agent: "voice-agent" } }) });
  assert.equal(response.status, 200); assert.equal((await response.json()).ok, true);
  assert.equal((await w.a.db.query("select agent_id from voice_calls")).rows[0].agent_id, "voice-agent");
});
