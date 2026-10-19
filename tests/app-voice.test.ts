// Listening in voice (VOICE=on; src/app/voice.ts) end to end: two nodes over real Postgres and v8-exec, Discord faked at
// its HTTP and gateway boundary and camelRun at its voice API and webhooks. A bot's /join runs on the node without the
// gateway, which sends it to the gateway node: OP 4 goes out on the shard, Discord's answers go to camelRun, camel posts
// the notice; later answers are forwarded, an utterance becomes a speech event, and every way a call ends leaves.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { verifyWebhook } from "../src/app/voice.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeGateway, FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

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
  const state = { refuse: null as null | { status: number; code: string }, speakRefusals: [] as Array<{ status: number; code: string }>, muteSpeakers: false };
  const server = createServer(async (req: IncomingMessage, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    calls.push({ method: req.method!, path: req.url!, body });
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "POST" && req.url === "/v1/voice/sessions") {
      if (state.refuse) { const refused = state.refuse; state.refuse = null; return send(refused.status, { error: "refused", code: refused.code }); }
      // As camelRun: how the bot should be in the channel (unmuted when it speaks, unless told to answer otherwise).
      return send(201, { id: `vs_${next++}`, state: "connecting", notice: { required: true, channelId: body.discord.channelId, text: body.notice }, join: { self_mute: !body.speak || state.muteSpeakers, self_deaf: false } });
    }
    if (req.method === "POST" && /^\/v1\/voice\/sessions\/vs_\d+\/speak$/.test(req.url!)) {
      const refused = state.speakRefusals.shift();
      if (refused) return send(refused.status, { error: "refused", code: refused.code });
      return send(202, { speechId: `sp_${next++}`, session: req.url!.split("/")[4], state: "queued", position: 0, voice: body.voice ?? "alloy", characters: body.text.length });
    }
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
      ...(options.voice ? { voice: { webhookSecret: SECRET, joinTimeoutMs: 3_000, speakRetryMs: 50 } } : {}),
    });
    nodes.push(node);
    return node;
  };
  const a = await start("node-a", true);
  const b = await start("node-b", false);
  // The newest connection with a session: after a fresh IDENTIFY, the old session is gone with its connection.
  const shard = () => gateway.connections.findLast(c => gateway.sessionOf(c) !== undefined && c.closeCode === undefined);
  await gateway.until(() => gateway.connections.some(c => gateway.sessionOf(c) !== undefined && c.received.some(p => p.op === 1 && p.d !== null)), 15_000);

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

test("a bot joins voice, hears speech, follows Discord's changes, and leaves every way a call ends", { skip, timeout: 180_000 }, async () => {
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
  const notice = rest.find("POST", `/channels/${VOICE}/messages`);
  assert.equal(notice.length, 1);
  assert.match(notice[0]!.body.content, /^\*\*listener\*\* is listening and transcribing speech in this channel\. Audio is not stored/);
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

  // Discord moves the call to another voice server, and someone drags the bot to another channel: both forwarded.
  gateway.dispatchTo(w.session(), "VOICE_SERVER_UPDATE", { guild_id: GUILD, token: "vtoken-2", endpoint: "c-fra1-9z.discord.media:443" });
  await until(() => camelRun.calls.some(call => call.method === "PATCH" && call.body.discord?.token === "vtoken-2"), 10_000);
  assert.deepEqual(camelRun.calls.find(call => call.method === "PATCH")!.body, { discord: { endpoint: "c-fra1-9z.discord.media:443", token: "vtoken-2" } });
  gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: LOUNGE, user_id: APP_USER, session_id: "vsess-1", member: { user: { id: APP_USER, username: "camel", bot: true } } });
  await until(() => camelRun.calls.some(call => call.method === "PATCH" && call.body.discord?.channelId === LOUNGE), 10_000);
  assert.equal(camelRun.calls.filter(call => call.method === "PATCH").at(-1)!.path, "/v1/voice/sessions/vs_1");
  await eventually(async () => (await w.calls())[0]?.channel === LOUNGE);

  // An utterance, to node B: a speech event, whose reply goes in the voice channel's own chat. Once per event id.
  const utterance = {
    id: "evt_1", type: "voice.utterance", created: Math.floor(Date.now() / 1000),
    data: { session: "vs_1", provider: "discord", guildId: GUILD, channelId: LOUNGE, botUserId: APP_USER, speakerId: USER.id, seq: 1, text: "hello there", language: "en", seconds: 1.2, startedAt: Date.now() - 1200, endedAt: Date.now(), ended: "silence", costUsd: 0.0001, subject: "bot:listener", metadata: { botId: "listener", app: APP, guild: GUILD } },
  };
  assert.equal((await w.webhook(b, utterance)).status, 204);
  assert.equal((await w.webhook(a, utterance)).status, 204);
  await until(() => rest.find("POST", `/channels/${LOUNGE}/messages`).length === 1, 20_000);
  assert.equal(rest.find("POST", `/channels/${LOUNGE}/messages`)[0]!.body.content, "Ana said: hello there");
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(rest.find("POST", `/channels/${LOUNGE}/messages`).length, 1, "a redelivered event runs once");
  const speech = (await a.db.query("select kind, ok, user_id, channel from bot_events where bot = 'listener' and kind = 'speech'")).rows;
  assert.deepEqual(speech, [{ kind: "speech", ok: true, user_id: USER.id, channel: LOUNGE }]);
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
  assert.deepEqual(await logs(), [{ level: "info", message: `camel: stopped listening in voice channel ${VOICE}: nobody else was in the channel` }]);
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

  // Its app lacks Connect there: said at once with the link that grants it (every camel bot's permissions there), and no OP 4.
  const opsBefore = w.voiceOps().length;
  const locked = await w.command("listener", "join", [{ name: "channel", type: 7, value: LOCKED }]);
  assert.match(locked, /^no: camel's app lacks Connect in voice channel Staff, so it can't join\. Someone who manages the server can grant it: https:\/\/discord\.com\/oauth2\/authorize\?/);
  const grant = new URL(locked.split(": ").at(-1)!);
  assert.equal(grant.searchParams.get("guild_id"), GUILD);
  assert.ok(BigInt(grant.searchParams.get("permissions")!) & (1n << 20n), "it asks for Connect");
  assert.equal(w.voiceOps().length, opsBefore);

  // Discord never answers: the join gives up, and the shard leaves. A channel with room for few may be full.
  const sent = w.voiceOps().length;
  assert.equal(await w.command("listener", "join", [{ name: "channel", type: 7, value: VOICE }]), "no: Discord didn't let the bot into voice channel Voice within 3 seconds. Try again in a minute");
  assert.equal(await w.command("listener", "join", [{ name: "channel", type: 7, value: SMALL }]), "no: Discord didn't let the bot into voice channel Duo within 3 seconds. It may be full (it holds 2). Try again in a minute");
  await eventually(async () => w.voiceOps().length >= sent + 2).catch(() => {});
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
});

/** A voice assistant: it listens and talks, answering what starts with "mochi" aloud and in the voice chat. */
const TALKER = `
export const manifest = {
  listen: true,
  speak: true,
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
    if (!event.text.startsWith("mochi")) return;
    const asked = event.text.slice(6);
    // Cut itself off with say; otherwise reply as usual, which is spoken too.
    if (asked.includes("now")) return ctx.voice.say("stopping " + asked, { interrupt: true, voice: "verse" });
    await ctx.reply("**You said** " + asked + ", <@" + event.user.id + ">. See https://example.com/more for more.");
  },
};`;

test("a bot that talks: joins unmuted, says its answers in the call (and writes them), stops, and its cost is recorded on its day", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  const { rest, camelRun, a, b } = w;
  await w.release("mochi", TALKER);
  await w.release("listener");

  // Joined to talk: not muted, a session that speaks, and a notice that says it may speak.
  assert.equal(await w.join("mochi"), "listening");
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: VOICE, self_mute: false, self_deaf: false });
  const created = camelRun.calls.find(call => call.method === "POST" && call.path === "/v1/voice/sessions")!;
  assert.equal(created.body.speak, true);
  // Its code names no voice and its owner picked none: the default, Rachel on ElevenLabs and alloy for OpenAI's fallback.
  assert.equal(created.body.voice, "alloy");
  assert.deepEqual(created.body.speech, { voices: { elevenlabs: "21m00Tcm4TlvDq8ikWAM", openai: "alloy" } });
  assert.match(rest.find("POST", `/channels/${VOICE}/messages`)[0]!.body.content, /^\*\*mochi\*\* is listening, transcribing speech and may speak in this channel\./);

  // What is meant for it is answered aloud, in its session (now, cutting itself off, when asked), and in the voice chat.
  const utterance = (id: string, text: string) => ({
    id, type: "voice.utterance", created: 1,
    data: { session: "vs_1", provider: "discord", guildId: GUILD, channelId: VOICE, botUserId: APP_USER, speakerId: USER.id, seq: 1, text, language: "en", seconds: 1, startedAt: 1, endedAt: 2, ended: "silence", costUsd: 0, subject: "bot:mochi", metadata: { botId: "mochi" } },
  });
  const spoken = () => camelRun.calls.filter(call => call.method === "POST" && call.path.endsWith("/speak"));
  assert.equal((await w.webhook(b, utterance("evt_1", "mochi what time is it"))).status, 204);
  assert.equal((await w.webhook(b, utterance("evt_2", "hello everyone"))).status, 204);
  assert.equal((await w.webhook(b, utterance("evt_3", "mochi stop now"))).status, 204);
  // The reply is written as it is and spoken as words: no markdown or link, the mention as the person's name.
  await until(() => spoken().length === 2, 20_000);
  assert.deepEqual(spoken().map(call => [call.path, call.body]).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))), [
    // say's own voice (OpenAI's verse): Will on ElevenLabs, verse for the fallback, for this speech.
    ["/v1/voice/sessions/vs_1/speak", { text: "stopping stop now", voice: "verse", voices: { elevenlabs: "bIHbv24MWmeRgasZH58o", openai: "verse" }, interrupt: true }],
    ["/v1/voice/sessions/vs_1/speak", { text: "You said what time is it, Ana. See for more." }],
  ]);
  await until(() => rest.find("POST", `/channels/${VOICE}/messages`).length === 2, 20_000);
  assert.equal(rest.find("POST", `/channels/${VOICE}/messages`)[1]!.body.content, `**You said** what time is it, <@${USER.id}>. See https://example.com/more for more.`);

  // /hush stops it talking.
  assert.equal(await w.command("mochi", "hush"), "hushed");
  assert.ok(camelRun.calls.some(call => call.method === "DELETE" && call.path === "/v1/voice/sessions/vs_1/speak"));

  // camelRun moving the session (503) is tried once more; a full queue (429) is said to the bot.
  camelRun.state.speakRefusals.push({ status: 503, code: "VOICE_SESSION_MOVING" });
  assert.equal((await w.webhook(b, utterance("evt_6", "mochi again"))).status, 204);
  await until(() => spoken().length === 4, 20_000);
  assert.deepEqual(spoken().slice(2).map(call => call.body.text), ["You said again, Ana. See for more.", "You said again, Ana. See for more."]);
  camelRun.state.speakRefusals.push({ status: 429, code: "VOICE_SPEECH_QUEUE_FULL" });
  assert.equal((await w.webhook(b, utterance("evt_7", "mochi wait now"))).status, 204);
  await w.eventually(async () => (await a.db.query("select count(*)::int as n from bot_events where bot = 'mochi' and kind = 'speech' and error like '%20 things queued%'")).rows[0].n === 1, 20_000);

  // What it said is recorded once per event on its day, for the dashboard: camelRun's end-user credit keeps the budget
  // (and ends the session, `budget`, once it is used), so a big bill takes nobody out here.
  const ended = (id: string, costUsd: number) => ({ id, type: "voice.speech.ended", created: 1, data: { session: "vs_1", speechId: "sp_2", reason: "done", seconds: 3, costUsd, metadata: { botId: "mochi" } } });
  const spent = async () => Number((await a.db.query("select coalesce(sum(usd), 0) as usd from bot_ai_spend where bot = 'mochi'")).rows[0].usd);
  assert.equal((await w.webhook(b, ended("evt_4", 0.25))).status, 204);
  assert.equal((await w.webhook(a, ended("evt_4", 0.25))).status, 204);
  assert.equal(await spent(), 0.25);
  const leaves = w.voiceOps().filter(d => d.channel_id === null).length;
  assert.equal((await w.webhook(b, ended("evt_5", 0.8))).status, 204);
  assert.equal(await spent(), 1.05);
  assert.equal(w.voiceOps().filter(d => d.channel_id === null).length, leaves);
  assert.equal(await w.command("mochi", "leave"), "left");

  // A bot that only listens joins muted.
  assert.equal(await w.join("listener"), "listening");
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: VOICE, self_mute: true, self_deaf: false });
  assert.equal(await w.command("listener", "leave"), "left");

  // camelRun decides how the bot is in the channel: a session that won't speak has it muted again, and say says so.
  await w.release("mochi2", TALKER);
  // Its owner picked George (Settings → Voice): its session speaks as George.
  await a.db.query("insert into users (id, name) values ('owner', 'Owner') on conflict do nothing");
  await a.db.query("insert into app_bots (bot, owner, voice) values ('mochi2', 'owner', 'george')");
  camelRun.state.muteSpeakers = true;
  const before = w.voiceOps().length;
  assert.equal(await w.join("mochi2", VOICE, "vsess-9"), "listening");
  const george = camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").at(-1)!;
  assert.equal(george.body.voice, "fable");
  assert.deepEqual(george.body.speech, { voices: { elevenlabs: "JBFqnCBsd6RMkjVDRZzb", openai: "fable" } });
  await until(() => w.voiceOps().length === before + 2, 10_000);
  assert.deepEqual(w.voiceOps().slice(before).map(d => d.self_mute), [false, true]);
  assert.deepEqual((await a.db.query("select bot, speak from voice_calls")).rows, [{ bot: "mochi2", speak: false }]);
  camelRun.state.muteSpeakers = false;

  // In a preview nothing is spoken: the test channel shows the words it would say aloud.
  const { script, manifest } = await bundleBot({ "bot.ts": TALKER }, "bot.ts", { pool: w.v8 });
  const event = { kind: "speech" as const, bot: "mochi", guild: GUILD, channel: "100000000000000003", user: { id: USER.id, name: "Ana" }, at: Date.now(), text: "mochi hi", seconds: 1, language: "en", addressed: true };
  const spokenBefore = spoken().length;
  const previewed = await a.dispatcher.preview({ bot: "mochi", store: "mochi--preview-0", script, manifest, event });
  assert.ok(previewed.outcome.ok, JSON.stringify(previewed.outcome));
  assert.deepEqual(previewed.actions.map(action => action.type === "discord" ? action.note : `${action.type}: ${"message" in action ? action.message.content : ""}`), [
    `reply: **You said** hi, <@${USER.id}>. See https://example.com/more for more.`,
    "🔊 Said aloud in voice channel Lounge: “You said hi, someone. See for more.” (a preview changes nothing in Discord)",
  ]);
  assert.equal(spoken().length, spokenBefore, "a preview speaks nothing");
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

test("realtime voice (beta): its owner's switch starts the call with a realtime brain that knows who speaks; speech isn't the code's then", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  const { rest, gateway, camelRun, a, b } = w;
  await w.release("mochi", TALKER);
  await a.db.query("update app_bots set realtime_voice = true where bot = 'mochi'").then(async result => {
    if (result.rowCount) return;
    // A bot made without the web app has no app_bots row: its owner's, with the switch on.
    await a.db.query("insert into users (id, name) values ('300000000000000001', 'Ana') on conflict do nothing");
    await a.db.query("insert into app_bots (bot, owner, realtime_voice) values ('mochi', '300000000000000001', true)");
  });
  // Ana is in the voice channel already (her voice state, with her member, as the gateway gave it).
  gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: VOICE, user_id: USER.id, session_id: "s-ana", member: { user: USER, nick: "Ana [mod]" } });
  assert.equal(await w.join("mochi"), "listening");
  const created = camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions");
  assert.equal(created.length, 1);
  const body = created[0]!.body;
  assert.equal(body.brain, "realtime");
  assert.equal(body.speak, true);
  assert.match(body.realtime.instructions, /^You are mochi, a Discord bot: Listens\./);
  assert.equal(body.deliver, undefined, "no agent declared: the model only talks");
  assert.deepEqual(body.speakers, { [USER.id]: "Ana mod" });
  assert.deepEqual((await a.db.query("select realtime from voice_calls where bot = 'mochi'")).rows, [{ realtime: true }]);
  // Someone else comes into the channel: camelRun hears their name.
  const BO = { id: "300000000000000002", username: "bo", global_name: "Bo" };
  gateway.dispatchTo(w.session(), "VOICE_STATE_UPDATE", { guild_id: GUILD, channel_id: VOICE, user_id: BO.id, session_id: "s-bo", member: { user: BO } });
  await until(() => camelRun.calls.some(call => call.method === "PATCH" && call.body.speakers), 10_000);
  assert.deepEqual(camelRun.calls.find(call => call.method === "PATCH" && call.body.speakers)!.body, { speakers: { [USER.id]: "Ana mod", [BO.id]: "Bo" } });
  // What was said reaches the webhook, answered by the model already: the bot's speech handler isn't run, its cost is the bot's.
  const utterance = {
    id: "evt_rt_1", type: "voice.utterance", created: Math.floor(Date.now() / 1000),
    data: { session: "vs_1", provider: "discord", guildId: GUILD, channelId: VOICE, botUserId: APP_USER, speakerId: USER.id, seq: 1, text: "mochi tell me a joke", language: null, seconds: 1.5, startedAt: Date.now() - 1500, endedAt: Date.now(), ended: "silence", costUsd: 0.0002, addressed: true, addressedBy: "alone", brain: "realtime", subject: "bot:mochi", metadata: { botId: "mochi", app: APP, guild: GUILD } },
  };
  assert.equal((await w.webhook(b, utterance)).status, 204);
  assert.equal((await w.webhook(a, utterance)).status, 204);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal((await a.db.query("select count(*)::int as n from bot_events where bot = 'mochi' and kind = 'speech'")).rows[0].n, 0);
  assert.equal(camelRun.calls.filter(call => call.path.endsWith("/speak")).length, 0, "nothing said through the cascade");
  assert.equal(rest.find("POST", `/channels/${VOICE}/messages`).filter(post => /You said/.test(post.body.content)).length, 0);
  assert.equal(Number((await a.db.query("select usd from bot_ai_spend where bot = 'mochi'")).rows[0].usd), 0.0002, "counted once");
  // Off again: the next call is the usual one.
  assert.equal(await w.command("mochi", "leave"), "left");
  await a.db.query("update app_bots set realtime_voice = false where bot = 'mochi'");
  assert.equal(await w.join("mochi", VOICE, "vsess-2"), "listening");
  const again = camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").at(-1)!.body;
  assert.equal(again.brain, undefined);
  assert.equal(again.speakers, undefined);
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

test("a release that turns speak on or listen off: the bot in a call joins again unmuted (a new session that talks), or leaves", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  const { rest, camelRun } = w;
  await w.release("mochi");
  assert.equal(await w.join("mochi"), "listening");
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: VOICE, self_mute: true, self_deaf: false });

  // Version 2 speaks: its listening session ends, and it joins again unmuted in one that talks, with a notice saying so.
  const ops = w.voiceOps().length;
  await w.release("mochi", TALKER);
  await until(() => w.voiceOps().slice(ops).some(d => d.channel_id === VOICE && d.self_mute === false), 20_000);
  w.answer(VOICE, "vsess-2", "vtoken-2");
  await w.eventually(async () => (await w.calls()).some(call => call.session === "vs_2" && call.state === "live"), 20_000);
  assert.ok(camelRun.calls.some(call => call.method === "DELETE" && call.path === "/v1/voice/sessions/vs_1"));
  assert.equal(camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").at(-1)!.body.speak, true);
  assert.match(rest.find("POST", `/channels/${VOICE}/messages`).at(-1)!.body.content, /^\*\*mochi\*\* is listening, transcribing speech and may speak/);
  assert.deepEqual((await w.a.db.query("select speak from voice_calls where bot = 'mochi'")).rows, [{ speak: true }]);
  const logs = async () => (await w.a.db.query("select message from bot_logs where bot = 'mochi' and event_id = 0 order by id")).rows.map(row => row.message);
  await w.eventually(async () => (await logs()).includes(`camel: joined voice channel ${VOICE} again to talk: its new version speaks`));

  // The same manifest again: nothing changes.
  const sessions = camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").length;
  await w.release("mochi", TALKER);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").length, sessions);

  // Version 4 doesn't listen: it leaves.
  await w.release("mochi", "export default { async message() {} };");
  await w.eventually(async () => (await w.calls()).length === 0, 20_000);
  await lastVoiceOp(w, { guild_id: GUILD, channel_id: null, self_mute: true, self_deaf: false });
  await w.eventually(async () => (await logs()).includes(`camel: left voice channel ${VOICE}: its new version doesn't listen`));
});

/** A voice character: it answers only what is addressed to it (its wake word, or a follow-up), in its own voice and style. */
const CHARACTER = `
export const manifest = {
  listen: true, speak: true, wakeWords: ["mochi"], speechEvents: "addressed", followUpSeconds: 20,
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

test("voice options: a session made as the bot asked, only addressed speech heard, follow-ups without the wake word, only whom it listens to", { skip, timeout: 180_000 }, async () => {
  const w = await world({ voice: true });
  const { rest, camelRun, a, b } = w;
  await w.release("talky", CHARACTER);

  // The session is made as join asked: its voice, barge-in off, a longer pause, the language, and the words to expect
  // (the bot's name and wake words too); the member it ignores is never transcribed.
  assert.equal(await w.join("talky"), "listening");
  const created = camelRun.calls.find(call => call.method === "POST" && call.path === "/v1/voice/sessions")!;
  assert.equal(created.body.voice, "coral");
  // OpenAI's coral, from code written before the voice list: Aria on ElevenLabs, coral itself for the fallback.
  assert.deepEqual(created.body.speech, { voices: { elevenlabs: "9BWtsMINqrJLrRacOk9x", openai: "coral" } });
  assert.equal(created.body.bargeIn, false);
  assert.equal(created.body.silenceMs, 1200);
  assert.equal(created.body.language, "es");
  assert.equal(created.body.prompt, "talky, mochi, Canberra");
  assert.deepEqual(created.body.ignoreUserIds, ["300000000000000077"]);
  assert.equal(await w.command("talky", "where"), JSON.stringify([[GUILD, VOICE, true]]));

  const utterance = (id: string, text: string, speakerId = USER.id) => ({
    id, type: "voice.utterance", created: 1,
    data: { session: "vs_1", provider: "discord", guildId: GUILD, channelId: VOICE, botUserId: APP_USER, speakerId, seq: 1, text, language: "es", seconds: 1, startedAt: 1_000, endedAt: 2_000, ended: "silence", costUsd: 0.001, subject: "bot:talky", metadata: { botId: "talky" } },
  });
  const spoken = () => camelRun.calls.filter(call => call.method === "POST" && call.path.endsWith("/speak")).map(call => call.body);
  const speech = async () => (await a.db.query("select count(*)::int as n from bot_events where bot = 'talky' and kind = 'speech'")).rows[0].n;
  const spent = async () => Number((await a.db.query("select coalesce(sum(usd), 0) as usd from bot_ai_spend where bot = 'talky'")).rows[0].usd);

  // Chatter not meant for it never reaches its code (speechEvents: "addressed"), but its transcription is still its cost, once.
  assert.equal((await w.webhook(b, utterance("evt_1", "hola a todos"))).status, 204);
  assert.equal((await w.webhook(a, utterance("evt_1", "hola a todos"))).status, 204);
  assert.equal(await speech(), 0);
  assert.ok(Math.abs(await spent() - 0.001) < 1e-9);

  // Its wake word: heard, addressed, answered aloud in its style.
  assert.equal((await w.webhook(b, utterance("evt_2", "Mochi, ¿qué hora es?"))).status, 204);
  await until(() => spoken().length === 1, 20_000);
  assert.deepEqual(spoken()[0], { text: "heard Mochi, ¿qué hora es? (addressed)", instructions: "Warm and brief." });
  // The same person goes on without the wake word: a follow-up. Someone else without it is not addressed.
  assert.equal((await w.webhook(b, utterance("evt_3", "y en Lima?"))).status, 204);
  await until(() => spoken().length === 2, 20_000);
  assert.equal(spoken()[1]!.text, "heard y en Lima? (addressed)");
  assert.equal((await w.webhook(b, utterance("evt_4", "y yo?", "300000000000000055"))).status, 204);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(spoken().length, 2);
  assert.equal(await speech(), 2);

  // Joined again with `only`: speech from members outside it is not heard, wake word or not; its style changes at once.
  assert.equal(await w.command("talky", "only", [{ name: "channel", type: 7, value: VOICE }]), "listening");
  assert.deepEqual((await a.db.query("select options from voice_calls where bot = 'talky'")).rows[0].options, { only: ["700000000000000001"], style: "Whisper." });
  assert.equal((await w.webhook(b, utterance("evt_5", "mochi, hola"))).status, 204);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(await speech(), 2);
  assert.equal(camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/voice/sessions").length, 1, "no new session");

  // For ops: each answer said aloud is timed from when its speaker stopped (endedAt) to its first audio (camelRun's
  // voice.speech.started: the request plus latencyMs); a call camelRun ended is recorded with why, even after a leave.
  const turns = async () => (await a.db.query("select id, extract(epoch from speech_end_at) * 1000 as end_ms, first_audio_at is not null as played from voice_turns order by asked_at")).rows;
  assert.deepEqual((await turns()).map(row => [Number(row.end_ms), row.played]), [[2_000, false], [2_000, false]]);
  const speechId = (await turns())[0].id as string;
  const started = { id: "evt_s1", type: "voice.speech.started", created: Math.floor(Date.now() / 1000), data: { session: "vs_1", speechId, latencyMs: 400, metadata: { botId: "talky" } } };
  assert.equal((await w.webhook(b, started)).status, 204);
  assert.equal((await turns())[0].played, true);
  assert.equal(await w.command("talky", "leave"), "left");
  const end = { id: "evt_e1", type: "voice.session.ended", created: 1, data: { session: "vs_1", guildId: GUILD, reason: "requested", startedAt: Date.now() - 60_000, endedAt: Date.now(), utterances: 5, speechSeconds: 12, costUsd: 0.004, metadata: { botId: "talky" } } };
  assert.equal((await w.webhook(b, end)).status, 204);
  assert.deepEqual((await a.db.query("select bot, reason, utterances from voice_sessions_ended")).rows, [{ bot: "talky", reason: "requested", utterances: 5 }]);
  void rest;
});

test("previews do voice as live: only voice channels join, say needs a call and names its channel, and a channel option picks Lounge", { skip, timeout: 120_000 }, async () => {
  const w = await world({ voice: true });
  const source = `
export const manifest = { listen: true, speak: true };
export default {
  async schedule(event, ctx) {
    for (const step of event.data.steps) {
      try {
        if (step.join !== undefined) ctx.log("joined " + (await ctx.voice.join(step.join ?? undefined)).channel);
        if (step.say) await ctx.voice.say(step.say);
        if (step.leave) ctx.log("left " + (await ctx.voice.leave()).left);
      } catch (error) { ctx.log("no: " + error.message); }
    }
  },
  async speech(event, ctx) { await ctx.voice.say("hi " + event.text); },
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
  // Say before any join: refused as live.
  assert.deepEqual((await run([{ say: "hello" }])).logs, ["no: The bot isn't in a voice channel there: ctx.voice.join first"]);
  // A text channel isn't joined; Games is, and say then names it; leave leaves.
  const games = await run([{ join: PREVIEW_CHANNELS.general }, { join: PREVIEW_VOICE.games }, { say: "hello" }, { leave: true }, { leave: true }, { say: "again" }]);
  assert.deepEqual(games.logs, [
    `no: channel ${PREVIEW_CHANNELS.general} (#general) isn't a voice channel: ctx.voice.join takes a voice channel's id (the test server's are Lounge and Games)`,
    `joined ${PREVIEW_VOICE.games}`, "left true", "left false", "no: The bot isn't in a voice channel there: ctx.voice.join first",
  ]);
  assert.deepEqual(games.notes, [
    "Joined voice channel Games to listen and talk; live, camel posts in its chat that it is transcribing and may speak. Nothing is heard in a preview: try a speech event (a preview changes nothing in Discord)",
    "🔊 Said aloud in voice channel Games: “hello” (a preview changes nothing in Discord)",
    "Left voice (a preview changes nothing in Discord)",
  ]);
  // "Join me" joins Lounge, where the test server's people are; an unknown id isn't a voice channel there.
  assert.deepEqual((await run([{ join: null }, { join: "123456789012345678" }])).logs, [
    `joined ${PREVIEW_VOICE.lounge}`, `no: channel 123456789012345678 isn't a voice channel in the test server: its voice channels are Lounge (${PREVIEW_VOICE.lounge}) and Games (${PREVIEW_VOICE.games})`,
  ]);
  // A speech event is in its call already.
  const speech = { kind: "speech" as const, bot: "vp", guild: GUILD, channel: PREVIEW_VOICE.lounge, user: { id: USER.id, name: "Ana" }, at: Date.now(), text: "there", seconds: 1, language: "en", addressed: true };
  const spoke = await w.a.dispatcher.preview({ bot: "vp", store: "vp--preview-0", script, manifest, event: speech });
  assert.ok(spoke.outcome.ok, JSON.stringify(spoke.outcome));
  assert.deepEqual(spoke.actions.map(action => action.type === "discord" ? action.note : action.type), ["🔊 Said aloud in voice channel Lounge: “hi there” (a preview changes nothing in Discord)"]);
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
