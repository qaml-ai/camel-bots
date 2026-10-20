// Messages reach a bot only when its released code has a message handler (src/discord/messages.ts, src/app/dispatcher.ts):
// a bot of slash commands costs nothing for the chat in its channels (no inbox row, no database, no sandbox, no Activity
// row), DMs and replies route as before, and a version made before handlers were kept gets its first message as it always
// did, which works them out for the next. What became of each DM is counted (src/discord/dm-counts.ts). One node over
// real Postgres, v8-exec and SQLite; the shared gateway's handler and the inbox as the node wires them, fed by hand.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { Inbox } from "../src/app/inbox.ts";
import { gatewayHandler, type RawMessage } from "../src/discord/index.ts";
import { bundleBot, V8Exec, v8ExecBinary, type CodeExecutor } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { AgentEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const APP_USER = "999000000000000001";
const GUILD = "100000000000000001";
const SHARED = "200000000000000001";
const DICE_ONLY = "200000000000000002";
const LEGACY = "200000000000000003";
const THREAD = "200000000000000004";
const USER = { id: "300000000000000001", username: "ana", global_name: "Ana" };

/** Slash commands only (and how an agent turn ended): no message handler. */
const DICE = `
  export const manifest = { commands: [{ name: "roll", description: "Roll a die" }] };
  export default {
    async command(event, ctx) { await ctx.reply("4"); },
    async agent(event, ctx) { ctx.log("turn ended", event.text); },
  };`;
const CHATTER = `
  export const manifest = {};
  export default { async message(event, ctx) { ctx.log("heard", event.message.content); } };`;

test("a bot without a message handler gets no messages; DMs, replies and agent turns are as before; an older version's first message works its handlers out", { skip, timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 1 });
  let opened = 0;
  const counted: CodeExecutor = { open: () => { opened++; return v8.open(); } };
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await rest.stop();
  });
  node = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: counted,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
  });
  const { db, directory, dispatcher, versions } = node;
  // The shared gateway's handler and the inbox, as the node wires them, under the node's live heartbeat session: rows
  // under a session no heartbeat names are a dead node's, which the node's own inbox sweep takes and runs again, racing
  // these (the "legacy ran nothing" flake).
  const { rows: [{ session }] } = await db.query<{ session: string }>("select session from nodes where node = $1", [node.node]);
  const inbox = new Inbox({ db, node: node.node, session: () => session, dispatch: event => dispatcher.dispatch(event) });
  // camel-builder's DMs, as the node hands them to it (src/app/builder-dm.ts).
  const toBuilder: string[] = [];
  const handle = gatewayHandler({
    directory, dispatch: () => { throw new Error("the inbox takes them"); }, inbox: (key, events) => inbox.submit(`shared:${key}`, events), dms: node.dms,
    builder: raw => { toBuilder.push(raw.content); },
  });
  await handle("READY", { user: { id: APP_USER } });

  const dice = await bundleBot({ "bot.ts": DICE }, "bot.ts", { pool: v8 });
  const chatter = await bundleBot({ "bot.ts": CHATTER }, "bot.ts", { pool: v8 });
  assert.deepEqual([dice.handlers, chatter.handlers], [["command", "agent"], ["message"]]);
  const release = async (bot: string, bundled: typeof dice, channels: string[], handlers = true) => {
    await directory.upsertBot({ id: bot, name: bot });
    await directory.bind(bot, GUILD, channels);
    await node!.release(bot, (await versions.create(bot, bundled.script, bundled.manifest, handlers ? { handlers: bundled.handlers } : {})).version);
  };
  await release("dice", dice, [SHARED, DICE_ONLY]);
  await release("chatter", chatter, [SHARED]);
  // Released before handlers were kept: the same code as dice's, its handlers not known.
  await release("legacy", dice, [LEGACY], false);

  const message = (channel: string, content: string, extra: Partial<RawMessage> = {}): RawMessage =>
    ({ id: snowflake(), channel_id: channel, guild_id: GUILD, author: USER, content, ...extra });
  const send = async (raw: RawMessage) => { await handle("MESSAGE_CREATE", raw); return raw.id; };
  const inboxed = async (id: string) => (await db.query("select events, done_at from event_inbox where key = $1", [`shared:MESSAGE_CREATE:${id}`])).rows[0];
  const ran = async (bot: string) => (await db.query("select kind, ok from bot_events where bot = $1 order by id", [bot])).rows.map(row => `${row.kind}${row.ok ? "" : " failed"}`);
  const owned = async (bot: string) => (await db.query("select 1 from bot_owners where bot = $1", [bot])).rows.length > 0;

  // A channel both are in: only chatter's event is written, and only it runs.
  const both = await send(message(SHARED, "hello all"));
  assert.deepEqual((await inboxed(both)).events, [{ bot: "chatter", kind: "message" }], "done: who it went to, not what it said");
  assert.deepEqual([await ran("chatter"), await ran("dice")], [["message"], []]);
  // dice's own channel, its name, a reply to it (as to an agent's streamed answer, in a thread): nothing is written or run.
  const before = opened;
  const sent = snowflake();
  await directory.recordSent("dice", THREAD, sent);
  for (const raw of [message(DICE_ONLY, "anyone there?"), message(DICE_ONLY, "dice, roll"), message(THREAD, "and again?", { message_reference: { message_id: sent } })]) {
    assert.equal(await inboxed(await send(raw)), undefined);
  }
  assert.equal(opened, before, "no sandbox");
  assert.deepEqual([await ran("dice"), await owned("dice")], [[], false], "no Activity row, no database");
  // A reply to chatter's message still reaches chatter, wherever it is.
  const chatted = snowflake();
  await directory.recordSent("chatter", THREAD, chatted);
  await send(message(THREAD, "thanks!", { message_reference: { message_id: chatted } }));
  assert.deepEqual(await ran("chatter"), ["message", "message"]);

  // DMs route as before (the bot the person last used): to dice, written but skipped before its database or code.
  const dm = (content: string) => message("400000000000000001", content, { guild_id: undefined });
  await directory.setDmBot(USER.id, "dice");
  const beforeDm = opened;
  const toDice = await send(dm("hi dice"));
  const row = await inboxed(toDice);
  assert.deepEqual([row.events.map((event: { bot: string }) => event.bot), row.done_at !== null], [["dice"], true]);
  assert.deepEqual([opened, await ran("dice"), await owned("dice")], [beforeDm, [], false]);
  await directory.setDmBot(USER.id, "chatter");
  await send(dm("hi chatter"));
  assert.deepEqual(await ran("chatter"), ["message", "message", "message"]);
  // A reply to chatter's DM message is chatter's, wherever the DM target points; a reply to camel-builder's is
  // camel-builder's, and so is a DM from someone with no DM target.
  const chatterSaid = snowflake(), builderSaid = snowflake();
  await directory.recordSent("chatter", "400000000000000001", chatterSaid);
  await directory.recordSent("@builder", "400000000000000001", builderSaid);
  await directory.setDmBot(USER.id, "dice");
  const replied = message("400000000000000001", "you too", { guild_id: undefined, message_reference: { message_id: chatterSaid } });
  await send(replied);
  await send(message("400000000000000001", "yes", { guild_id: undefined, message_reference: { message_id: builderSaid } }));
  await send(message("400000000000000002", "make me a bot", { guild_id: undefined, author: { id: "300000000000000002", username: "bo", global_name: "Bo" } }));
  assert.deepEqual(toBuilder, ["yes", "make me a bot"]);
  // The same message again (another gateway session's copy) is not taken, nor counted again.
  await send(replied);
  assert.deepEqual(await ran("chatter"), ["message", "message", "message", "message"]);
  // Counted by kind: where each went, and what became of those to bots: dice's skipped (no message handler), chatter's
  // heard (it ran and posted nothing). Nothing in a server is.
  await node.dms.settled();
  const counts = Object.fromEntries((await db.query("select kind, count::int as n from dm_counts")).rows.map(row => [row.kind, row.n]));
  assert.deepEqual(counts, { to_bot_target: 2, to_bot_reply: 1, to_builder: 2, skipped: 1, heard: 2 });
  // How an agent turn ended still reaches dice's agent handler.
  const turn: AgentEvent = {
    kind: "agent", bot: "dice", at: Date.now(), guild: GUILD, channel: SHARED, user: { id: USER.id, name: "Ana" },
    agent: { name: "helper", key: SHARED }, turn: "t1", phase: "done", text: "Rolled", messages: [], data: {},
  };
  assert.equal((await dispatcher.dispatch(turn)).ran, true);
  assert.deepEqual(await ran("dice"), ["agent"]);

  // legacy's first message runs as it always did, and its handlers are worked out beside it (one more sandbox run,
  // not waited for: tracked for drain)...
  const handlersOf = async (bot: string) =>
    (await db.query("select v.handlers from bot_versions v join bot_releases r using (bot, version) where v.bot = $1", [bot])).rows[0].handlers;
  assert.equal(await handlersOf("legacy"), null);
  const first = opened;
  const heard = await send(message(LEGACY, "hello"));
  assert.deepEqual((await inboxed(heard)).events.map((event: { bot: string }) => event.bot), ["legacy"]);
  assert.deepEqual(await ran("legacy"), ["message"]);
  await Promise.all([...dispatcher.running]);
  assert.deepEqual([await handlersOf("legacy"), opened], [["command", "agent"], first + 2]);
  // ...so its next is routed by them: nothing written or run.
  assert.equal(await inboxed(await send(message(LEGACY, "hello again"))), undefined);
  assert.deepEqual([await ran("legacy"), opened], [["message"], first + 2]);
  // The ones known from the start are as released.
  assert.deepEqual([await handlersOf("dice"), await handlersOf("chatter")], [["command", "agent"], ["message"]]);

  // chatter's v2 has slash commands only, and the directory is left as v1 had it (an older node's release, or one that
  // failed after its pointer moved): routing follows the version that runs, whatever the directory holds.
  const chatterV1 = (await db.query("select manifest from discord_bots where bot = 'chatter'")).rows[0].manifest;
  await node.release("chatter", (await versions.create("chatter", dice.script, dice.manifest, { handlers: dice.handlers })).version);
  await db.query("update discord_bots set manifest = $1 where bot = 'chatter'", [JSON.stringify(chatterV1)]);
  const chatted3 = await ran("chatter");
  assert.equal(await inboxed(await send(message(SHARED, "still there?"))), undefined);
  // Back on v1 by its pointer alone, the directory untouched: it hears its channel again.
  await db.query("update bot_releases set version = 1 where bot = 'chatter'");
  const back = await send(message(SHARED, "welcome back"));
  assert.deepEqual((await inboxed(back)).events.map((event: { bot: string }) => event.bot), ["chatter"]);
  assert.deepEqual(await ran("chatter"), [...chatted3, "message"]);

  // Released since the dispatcher routed it (its first read saw v1): the owner reads it again, and runs nothing.
  await db.query("update bot_releases set version = 2 where bot = 'chatter'");
  const released = versions.released.bind(versions);
  let stale = true;
  versions.released = async bot => bot === "chatter" && stale ? (stale = false, versions.get("chatter", 1)) : released(bot);
  const late = await dispatcher.dispatch({
    kind: "message", bot: "chatter", guild: GUILD, channel: SHARED, user: { id: USER.id, name: "Ana" }, at: Date.now(),
    message: { id: snowflake(), content: "late", mentionsBot: false },
  });
  versions.released = released;
  assert.deepEqual([late, stale], [{ ran: false, reason: "the bot has no message handler", skipped: true }, false]);
  assert.deepEqual(await ran("chatter"), [...chatted3, "message"], "no Activity row");
});
