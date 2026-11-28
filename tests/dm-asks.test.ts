// "Who's this for?" in DMs with camelBot (src/discord/dm-asks.ts): what a person types is held and asked about when
// another bot that chats in DMs just wrote, or they come back after 3 days to a bot; picks; one question at a time;
// "Not sent."; the note after a bot that can't read DMs. On Postgres (dm_held, discord_dm), through the shared gateway's
// dispatch handler and two nodes' inboxes, with Discord faked at its REST boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, MessageEvent } from "../src/types.ts";
import type { Dispatched } from "../src/app/dispatcher.ts";
import { Inbox } from "../src/app/inbox.ts";
import { NOT_SENT, WHO_FOR, DmAsks, cantReadSent, pickOf } from "../src/discord/dm-asks.ts";
import { AppDmStops, AppDmsStopped } from "../src/discord/dm-stops.ts";
import { resumeDmStop } from "./discord/dm-stops.ts";
import { DmChat, dmButtonRow } from "../src/discord/dm-chat.ts";
import type { DmKind } from "../src/discord/dm-counts.ts";
import { nameLine } from "../src/discord/dm-line.ts";
import { gatewayHandler } from "../src/discord/gateway.ts";
import { DiscordBotHost, SendLimiter } from "../src/discord/host.ts";
import { PgGatewayState } from "../src/discord/gateway-state.ts";
import { BUILDER, routeAppMessage, type BuilderVia } from "../src/discord/messages.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { DiscordApiError, DiscordRest } from "../src/discord/rest.ts";
import type { RawMessage } from "../src/discord/api.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";
import type { Db } from "../src/db.ts";

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
const fake = await new FakeRest().start();
after(async () => {
  await fake.stop();
  await pg?.close();
});
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0, dmStops: pg ? new AppDmStops(pg.db, "camel") : undefined });
const directory = pg ? new PgBotDirectory(pg.db) : null!;
const APP_USER = "999000000000000001";

/** Discord's DM channels as the fake keeps them: each message as posted, and as edited since, by id. */
const stored = new Map<string, { channel: string; body: any; posted: any }>();
/** DM channels where Discord refuses camelBot's question (a 500). */
const refusing = new Set<string>();
const closedToAsks = new Set<string>();
/** What happens elsewhere while camelBot's question is being posted in a DM channel, before Discord answers. */
const whilePosting = new Map<string, () => Promise<unknown>>();
beforeEach(() => {
  fake.handler = async (req) => {
    const path = req.path.split("?")[0]!;
    // A person's DM with the app (`person`: 300…n has 400…n).
    if (req.method === "POST" && path === "/users/@me/channels") return { body: { id: `4${String(req.body.recipient_id).slice(1)}`, type: 1 } };
    const posted = /^\/channels\/(\d+)\/messages$/.exec(path);
    if (req.method === "POST" && posted && closedToAsks.has(posted[1]!) && req.body?.content === WHO_FOR) return { status: 403, body: { code: 50007 } };
    if (req.method === "POST" && posted && refusing.has(posted[1]!) && req.body?.content === WHO_FOR) return { status: 500, body: { message: "Internal Server Error", code: 0 } };
    if (req.method === "POST" && posted && req.body?.content === WHO_FOR) await whilePosting.get(posted[1]!)?.();
    if (req.method === "POST" && posted) {
      const id = fake.nextId();
      stored.set(id, { channel: posted[1]!, body: req.body, posted: req.body });
      return { body: { id } };
    }
    const one = /^\/channels\/\d+\/messages\/(\d+)$/.exec(path);
    if (one && req.method === "GET") return stored.has(one[1]!) ? { body: { id: one[1], ...stored.get(one[1]!)!.body } } : { status: 404, body: { code: 10008, message: "Unknown Message" } };
    if (one && req.method === "PATCH") {
      const was = stored.get(one[1]!);
      if (was) was.body = { ...was.body, ...req.body };
      return { body: { id: one[1] } };
    }
    return undefined;
  };
});

const ARIA = { id: "aria1", name: "aria" };
const MOCHI = { id: "mochi1", name: "mochi" };
const REMINDY = { id: "remindy1", name: "remindy" };
/** Answers every DM inside its event's run, as production's dm-test did (`ctx.reply("echo: " + text)`). */
const ECHO = { id: "echo1", name: "dm-test" };
const ECHO_GUILD = "100000000000000077";
if (pg) {
  for (const bot of [ARIA, MOCHI, REMINDY, ECHO]) await directory.upsertBot(bot);
  await directory.setManifest(ARIA.id, { dmChat: true });
  await directory.setManifest(MOCHI.id, { dmChat: true });
  await directory.setManifest(REMINDY.id, {});
  await directory.setManifest(ECHO.id, { dmChat: true });
  await directory.bind(ECHO.id, ECHO_GUILD, ["100000000000000078"]);
}

/** A bot's handler, run through the real host (src/discord/host.ts) for an event its node's inbox runs. */
type Handler = (host: DiscordBotHost, event: BotEvent) => Promise<unknown>;
const echo: Handler = (host, event) => event.kind === "message" ? host.reply(event, `echo: ${event.message.content}`) : Promise.resolve();

let people = 0;
/** A person of their own per test (and their DM channel), so tests share the schema without meeting. */
const person = (name: string) => {
  const n = String(++people).padStart(3, "0");
  return { id: `300000000000000${n}`, name, dm: `400000000000000${n}` };
};
type Person = ReturnType<typeof person>;

/**
 * A node: its gateway's dispatch handler, inbox, DM chats and questions, over the shared database. What reached bots
 * (through its inbox) and camel-builder, and what it counted, are its own.
 */
async function node(name: string, options: { limits?: ConstructorParameters<typeof DmAsks>[0]["limits"]; db?: Pick<Db, "query">; bots?: Record<string, Handler> } = {}) {
  const counted: DmKind[] = [];
  const dms = { add: (kind: DmKind) => void counted.push(kind) };
  const events: Array<MessageEvent & { delivery?: string }> = [];
  const toBuilder: RawMessage[] = [];
  /** How each of `toBuilder` came (camel-builder's <dm> block says so). */
  const vias: BuilderVia[] = [];
  /** Keys this node's inbox fails on, as a node stopping would leave them. */
  const failing = new Set<string>();
  const refused = new Set<string>();
  const chat = new DmChat({ rest, directory, db: pg!.db, publicUrl: "https://bots.example", dms });
  const state = new PgGatewayState(pg!.db);
  /** `handler` run for `event` through a shared-app bot's host, as the event's owner runs it: its DM messages get their buttons. */
  const run = async (event: BotEvent, handler: Handler) => {
    const bot = (await directory.bot(event.bot))!;
    await handler(new DiscordBotHost({
      rest, applicationId: "500000000000000001", directory, limiter: new SendLimiter({ limit: 1000 }), event, capabilities: { messages: true },
      dmLimiter: new SendLimiter({ limit: 1000, windowMs: 60_000 }), dmLine: nameLine(bot), dms, dmChat: { chat, name: bot.name },
    }), event);
  };
  // As production's inbox: an event's bot has run, and answered, before `submit` returns (options.bots; others only recorded).
  const inbox = new Inbox({ db: pg!.db, node: name, session: () => `${name}-session`, dispatch: async (event: BotEvent) => {
    events.push(event as MessageEvent);
    const handler = options.bots?.[event.bot];
    if (handler) await run(event, handler);
    return { ran: true, node: name, outcome: {} } as Dispatched;
  } });
  const submit = async (key: string, sent: BotEvent[]) => {
    if (refused.has(key)) throw new DiscordApiError("POST", "/channels/:id/messages", 403, { code: 50007 });
    if (failing.has(key)) throw new Error("the node stopped");
    return inbox.submit(`shared:${key}`, sent);
  };
  const builder = (message: RawMessage, via: BuilderVia) => {
    toBuilder.push(message);
    vias.push(via);
  };
  const claim = (key: string) => state.claim(`shared:${key}`);
  const asks = new DmAsks({
    db: options.db ?? pg!.db, node: name, session: () => `${name}-session`, rest, directory, chat, dms, inbox: submit, builder, claim,
    limits: options.limits ?? {}, onError: () => {},
  });
  const handle = gatewayHandler({ directory, dispatch: () => {}, inbox: submit, builder, claim, dms, dmChat: chat, asks, onError: (error) => { throw error; } });
  await handle("READY", { user: { id: APP_USER } });
  /** A DM `who` types (or replies, or forwards: `extra`), through the gateway. */
  const type = async (who: Person, content: string, extra: Partial<RawMessage> = {}): Promise<RawMessage> => {
    const message = { id: snowflake(), channel_id: who.dm, author: { id: who.id, username: who.name }, content, ...extra } as RawMessage;
    await handle("MESSAGE_CREATE", message);
    return message;
  };
  /** A bot's new message in `who`'s DM, posted as a bot's host posts it (dm-chat.ts: its button, who last wrote). */
  const says = async (who: Person, bot: { id: string; name: string }, content: string) => {
    const sent = await chat.post<{ id: string }>({ user: who.id, channel: who.dm, bot, chats: await directory.dmChats(bot.id) }, { content: `-# ${bot.name}\n${content}`, allowed_mentions: { parse: [] } },
      (body) => rest.post<{ id: string }>(`/channels/${who.dm}/messages`, { body }));
    await directory.recordSent(bot.id, who.dm, sent.id);
    await chat.settled();
    return sent;
  };
  /** A click on `who`'s last question's button for `to`; an answer that edits the question edits it here, as Discord does. */
  const pick = async (who: Person, to: string, fields: Record<string, unknown> = {}) => {
    const [question] = questions(who).slice(-1);
    // Its buttons as posted (an answered question has none now), else one for `to` beside them.
    const buttons = stored.get(question!.id)!.posted.components[0].components;
    const button = buttons.find((b: any) => b.custom_id.endsWith(`:${to}`)) ?? { custom_id: buttons[0].custom_id.replace(/[^:]+$/, to) };
    const response = await (await asks.component({
      id: snowflake(), application_id: "500000000000000001", type: 3, token: "t", channel_id: who.dm, user: { id: who.id, username: who.name },
      message: { id: question!.id }, data: { custom_id: button.custom_id, component_type: 2 }, ...fields,
    })).json();
    if (response.type === 7) stored.get(question!.id)!.body = { ...question!.body, ...response.data };
    await asks.settled();
    await chat.settled();
    return response;
  };
  return { name, counted, events, toBuilder, vias, failing, refused, chat, asks, handle, type, says, pick, run };
}
type Node = Awaited<ReturnType<typeof node>>;

/** `who`'s DM as Discord has it: each message's id and body (as last edited), oldest first. */
const dmOf = (who: Person) => [...stored].filter(([, message]) => message.channel === who.dm).map(([id, message]) => ({ id, body: message.body }));
const questions = (who: Person) => dmOf(who).filter((message) => message.body.content === WHO_FOR || message.body.content?.startsWith("Sent to") || message.body.content === NOT_SENT);
const labels = (message: { body: any }) => message.body.components?.[0]?.components.map((b: any) => b.label) ?? [];
const boxes = (who: Person) => dmOf(who).filter((message) => message.body.embeds).map((message) => message.body.embeds[0].description);
const held = async (who: Person) => (await pg!.db.query("select * from dm_held where user_id = $1", [who.id])).rows[0];
const talk = async (who: Person) => (await directory.dmTalk(who.id))!;
/** Moves one of `who`'s discord_dm times back by `ms` from now (`since`: when they switched to who they talk to). */
const ago = (who: Person, column: "typed_at" | "last_bot_at" | "cant_read_at" | "since", ms: number) =>
  pg!.db.query(`update discord_dm set ${column} = now() - $2 * interval '1 millisecond' where user_id = $1`, [who.id, ms]);
const MIN = 60_000, DAY = 86_400_000;
const contents = (events: MessageEvent[]) => events.map((event) => [event.bot, event.message.content]);

test("what a pick does: the bot that just wrote gets it once, the same bot twice switches, after 3 days away the pick is who they talk to", () => {
  assert.deepEqual(pickOf("aria1", BUILDER, false, null), { kind: "once", switches: false });
  assert.deepEqual(pickOf("aria1", BUILDER, false, "aria1"), { kind: "switch", switches: true });
  assert.deepEqual(pickOf("aria1", BUILDER, false, "mochi1"), { kind: "once", switches: false });
  assert.deepEqual(pickOf("mochi1", "mochi1", false, null), { kind: "same", switches: false });
  assert.deepEqual(pickOf(BUILDER, BUILDER, false, "aria1"), { kind: "builder", switches: false });
  assert.deepEqual(pickOf(BUILDER, "mochi1", false, null), { kind: "builder", switches: false }, "camel-builder while they talk to a bot: just that once");
  assert.deepEqual(pickOf(BUILDER, "mochi1", true, null), { kind: "builder", switches: true });
  assert.deepEqual(pickOf("aria1", "mochi1", true, null), { kind: "switch", switches: true });
  assert.deepEqual(pickOf("mochi1", "mochi1", true, null), { kind: "same", switches: false });
});

test("another bot wrote: what they type is held and asked about; the bot that wrote gets it just once, and picked again at the next question they're switched to it", { skip }, async () => {
  const a = await node("asks-a");
  const ana = person("ana");
  await a.says(ana, ARIA, "Coming to the party?");
  const yes = await a.type(ana, "yes!");
  // Held: nothing went anywhere, and camelBot asks, with a button for aria and one for camel-builder.
  assert.deepEqual([a.events.length, a.toBuilder.length], [0, 0]);
  const [question] = questions(ana);
  assert.equal(question!.body.content, WHO_FOR);
  assert.deepEqual(labels(question!), ["aria", "camel-builder"]);
  assert.deepEqual(question!.body.components[0].components.map((b: any) => b.custom_id), [`dm:w:${yes.id}:aria1`, `dm:w:${yes.id}:@builder`]);
  assert.equal(await directory.sentBy(ana.dm, question!.id), "@camel", "camelBot's own: a reply to it counts as typed");
  // What they type while it asks joins it: one question.
  const cake = await a.type(ana, "and I'm bringing cake");
  assert.equal(questions(ana).length, 1);
  assert.deepEqual((await held(ana)).messages.map((m: RawMessage) => m.content), ["yes!", "and I'm bringing cake"]);

  // aria: just those messages, each its own event with its own id and time, and the question says where they went.
  assert.deepEqual(await a.pick(ana, "aria1"), { type: 7, data: { content: "Sent to aria.", components: [], allowed_mentions: { parse: [] } } });
  assert.deepEqual(contents(a.events), [["aria1", "yes!"], ["aria1", "and I'm bringing cake"]]);
  assert.deepEqual(a.events.map((e) => [e.message.id, e.guild, e.message.mentionsBot, e.delivery]), [[yes.id, null, true, `shared:held:${yes.id}`], [cake.id, null, true, `shared:held:${cake.id}`]]);
  assert.equal(questions(ana)[0]!.body.content, "Sent to aria.");
  assert.deepEqual([(await talk(ana)).to, (await talk(ana)).picked, await held(ana)], ["@builder", "aria1", undefined], "who they talk to stays");
  assert.deepEqual(boxes(ana), []);
  // Its answer carries Talk to aria.
  const answer = await a.says(ana, ARIA, "Great, see you at 8!");
  assert.deepEqual(stored.get(answer.id)!.body.components, [dmButtonRow(ARIA, false)]);

  // The next question, aria picked again: they talk to aria now, the switch box says so, and it gets the message.
  await a.type(ana, "what should I wear?");
  assert.deepEqual(labels(questions(ana).at(-1)!), ["aria", "camel-builder"]);
  await a.pick(ana, "aria1");
  assert.deepEqual([(await talk(ana)).to, (await talk(ana)).picked, boxes(ana)], ["aria1", null, ["You're talking to aria now."]]);
  assert.deepEqual(contents(a.events).at(-1), ["aria1", "what should I wear?"]);
  assert.deepEqual(stored.get(answer.id)!.body.components, [dmButtonRow(ARIA, true)], "aria's newest message says Back to camel-builder now");
  // Talking to aria: what they type goes to it, unasked.
  await a.type(ana, "thanks!");
  assert.deepEqual([contents(a.events).at(-1), questions(ana).length], [["aria1", "thanks!"], 2]);
  assert.deepEqual(a.counted.filter((kind) => kind.startsWith("picked_") || kind.startsWith("asked_") || kind === "held" || kind === "to_bot_held"),
    ["held", "asked_bot", "held", "picked_once", "to_bot_held", "to_bot_held", "held", "asked_bot", "picked_switch", "to_bot_held"]);

  // Picking camel-builder sends it there, and resets the pick before: aria at the question after is just that once.
  const bo = person("bo");
  await a.says(bo, ARIA, "Quiz time?");
  await a.type(bo, "make me a bot");
  await a.pick(bo, "aria1");
  await a.says(bo, ARIA, "Here's question 1");
  await a.type(bo, "not now, make me a bot");
  await a.pick(bo, "@builder");
  assert.deepEqual([a.toBuilder.map((m) => m.content), (await talk(bo)).to, (await talk(bo)).picked], [["not now, make me a bot"], "@builder", null]);
  assert.deepEqual(a.vias, [{ via: "pick", offered: ["aria1"], switched: false }], "camel-builder is told it was picked, over whom");
  await a.says(bo, ARIA, "Question 2");
  await a.type(bo, "ok go");
  await a.pick(bo, "aria1");
  assert.deepEqual([(await talk(bo)).to, (await talk(bo)).picked], ["@builder", "aria1"]);
  assert.equal(questions(bo).at(-2)!.body.content, "Sent to camel-builder.");
});

test("the edges: past an hour, a reply, a forward, under 3 days and a bot that stopped chatting never ask", { skip }, async () => {
  const a = await node("edges-a");
  // Just over an hour since aria wrote: to camel-builder, unasked.
  const cy = person("cy");
  await a.says(cy, ARIA, "Anyone there?");
  await ago(cy, "last_bot_at", 61 * MIN);
  await a.type(cy, "hello");
  assert.deepEqual([a.toBuilder.map((m) => m.content), questions(cy).length, a.vias], [["hello"], 0, [{ via: "typed" }]]);
  // Since they last wrote only: aria wrote before their last message.
  await a.says(cy, ARIA, "Hi again");
  await ago(cy, "last_bot_at", 2 * MIN);
  await ago(cy, "typed_at", MIN);
  await a.type(cy, "and hello again");
  assert.deepEqual([a.toBuilder.length, questions(cy).length], [2, 0]);

  // A reply to aria goes to it, unasked; its answer, after their reply, asks at what they type next.
  const di = person("di");
  const said = await a.says(di, ARIA, "Coming?");
  await a.type(di, "yes", { message_reference: { message_id: said.id, channel_id: di.dm } });
  assert.deepEqual([contents(a.events), questions(di).length], [[["aria1", "yes"]], 0]);
  await a.type(di, "make me a bot");
  assert.deepEqual([a.toBuilder.at(-1)!.content, questions(di).length], ["make me a bot", 0], "aria's message was before their reply");
  await a.says(di, ARIA, "Great!");
  await a.type(di, "how do I start?");
  assert.equal(questions(di).length, 1, "a bot they just replied to counts, by its answer");

  // A forward goes where they talk to, unasked.
  const ed = person("ed");
  await a.says(ed, ARIA, "Look at this");
  await a.type(ed, "fwd", { message_reference: { type: 1, message_id: snowflake(), channel_id: "200000000000000001" } });
  assert.deepEqual([a.toBuilder.at(-1)!.content, questions(ed).length], ["fwd", 0]);

  // Talking to mochi: under 3 days since they wrote, unasked; 3 days, asked (mochi and camel-builder).
  const fy = person("fy");
  await directory.switchDm(fy.id, MOCHI.id);
  await a.type(fy, "hi mochi");
  await ago(fy, "since", 10 * DAY);
  await ago(fy, "typed_at", 3 * DAY - 5 * MIN);
  await a.type(fy, "still there?");
  assert.deepEqual([contents(a.events).slice(-2), questions(fy).length], [[["mochi1", "hi mochi"], ["mochi1", "still there?"]], 0]);
  await ago(fy, "typed_at", 3 * DAY + MIN);
  await a.type(fy, "make me a bot");
  assert.deepEqual(labels(questions(fy)[0]!), ["mochi", "camel-builder"]);
  assert.ok(a.counted.includes("asked_away"));
  // A switch is as good as writing: days since they wrote, but they pressed Talk to (or Chat in DMs) just now.
  const ka = person("ka");
  await a.type(ka, "hi");
  await ago(ka, "typed_at", 5 * DAY);
  await directory.switchDm(ka.id, MOCHI.id);
  await a.type(ka, "hello mochi");
  assert.deepEqual([contents(a.events).at(-1), questions(ka).length], [["mochi1", "hello mochi"], 0]);
  // Never written since that was kept (PR 2a): `since` is their last server command then, so nothing is asked.
  const lu = person("lu");
  await directory.switchDm(lu.id, MOCHI.id);
  await ago(lu, "since", 20 * DAY);
  await a.type(lu, "hey");
  assert.deepEqual([contents(a.events).at(-1), questions(lu).length], [["mochi1", "hey"], 0]);
  // Talking to camel-builder, days away: nothing to ask.
  const gu = person("gu");
  await a.type(gu, "hi");
  await ago(gu, "typed_at", 5 * DAY);
  await a.type(gu, "back");
  assert.deepEqual([a.toBuilder.at(-1)!.content, questions(gu).length], ["back", 0]);

  // A bot that stopped chatting in DMs is never offered: none left, nothing asked.
  const hy = person("hy");
  await directory.upsertBot({ id: "quiet1", name: "quiet" });
  await directory.setManifest("quiet1", { dmChat: true });
  await a.says(hy, { id: "quiet1", name: "quiet" }, "psst");
  await directory.setManifest("quiet1", { dmChat: false });
  await a.type(hy, "what?");
  assert.deepEqual([a.toBuilder.at(-1)!.content, questions(hy).length], ["what?", 0]);
  // Talking to aria, the same: aria alone isn't asked about.
  const iv = person("iv");
  await directory.switchDm(iv.id, ARIA.id);
  await directory.setManifest("quiet1", { dmChat: true });
  await a.says(iv, { id: "quiet1", name: "quiet" }, "psst");
  await directory.setManifest("quiet1", { dmChat: false });
  await a.type(iv, "hi aria");
  assert.deepEqual([contents(a.events).at(-1), questions(iv).length], [["aria1", "hi aria"], 0]);
  // Days away from it: it goes to camel-builder, they're switched there, and nothing is asked.
  await directory.switchDm(hy.id, "quiet1");
  await ago(hy, "typed_at", 4 * DAY);
  await a.type(hy, "hello?");
  assert.deepEqual([a.toBuilder.at(-1)!.content, (await talk(hy)).to, questions(hy).length, a.vias.at(-1)], ["hello?", "@builder", 0, { via: "fallback", from: "quiet1" }]);
});

/** `who`'s DM messages from the echo bot, oldest first. */
const echoes = (who: Person) => dmOf(who).filter((message) => typeof message.body.content === "string" && message.body.content.startsWith(`${nameLine(ECHO)}\necho: `));

test("a bot that answers a one-off reply while its event runs: what they type next is asked about (production, 2026-10-20)", { skip }, async () => {
  const a = await node("echo-a", { bots: { [ECHO.id]: echo } });
  const fo = person("fo");
  // Try it here: they talk to dm-test, which answers each DM with Back to camel-builder.
  await a.chat.switchTo(fo.id, fo.dm, ECHO.id);
  await a.type(fo, "hello there");
  await a.type(fo, "second one");
  await a.chat.settled();
  assert.deepEqual(echoes(fo).map((m) => m.body.content.split("\n")[1]), ["echo: hello there", "echo: second one"]);
  // Back to camel-builder; then a reply to "echo: second one" goes to dm-test just that once, and its answer has Talk to.
  await a.chat.switchTo(fo.id, fo.dm, BUILDER);
  await a.type(fo, "one-off reply", { message_reference: { message_id: echoes(fo)[1]!.id, channel_id: fo.dm } });
  await a.chat.settled();
  const oneOff = echoes(fo)[2]!;
  assert.deepEqual([oneOff.body.content.split("\n")[1], oneOff.body.components, (await talk(fo)).to], ["echo: one-off reply", [dmButtonRow(ECHO, false)], "@builder"]);
  assert.deepEqual([questions(fo).length, a.toBuilder.length], [0, 0]);

  // What they type next is held, and asked about: dm-test wrote since they last wrote (their reply).
  await a.type(fo, "who gets this?");
  assert.deepEqual([a.toBuilder.map((m) => m.content), questions(fo).length], [[], 1]);
  assert.deepEqual(labels(questions(fo)[0]!), ["dm-test", "camel-builder"]);
  await a.pick(fo, "@builder");
  assert.deepEqual(a.toBuilder.map((m) => m.content), ["who gets this?"]);

  // Again: a reply "ping" to "echo: one-off reply", answered at once, and then what they type is asked about.
  await a.type(fo, "ping", { message_reference: { message_id: oneOff.id, channel_id: fo.dm } });
  await a.chat.settled();
  assert.deepEqual([contents(a.events).at(-1), echoes(fo).at(-1)!.body.content.split("\n")[1]], [["echo1", "ping"], "echo: ping"]);
  await a.type(fo, "and this one?");
  assert.deepEqual([a.toBuilder.map((m) => m.content), questions(fo).length], [["who gets this?"], 2]);
  assert.deepEqual(labels(questions(fo)[1]!), ["dm-test", "camel-builder"]);
  // Picked: dm-test gets it just that once, and answers.
  await a.pick(fo, ECHO.id);
  await a.chat.settled();
  assert.deepEqual([contents(a.events).at(-1), echoes(fo).at(-1)!.body.content.split("\n")[1], (await talk(fo)).to], [["echo1", "and this one?"], "echo: and this one?", "@builder"]);
  assert.deepEqual(a.counted.filter((kind) => kind.startsWith("picked_") || kind.startsWith("asked_") || kind === "held"), ["held", "asked_bot", "picked_builder", "held", "asked_bot", "picked_once"]);
});

test("a bot's own DM (ctx.discord.dm from a schedule) asks at what they type next; one before they last wrote doesn't", { skip }, async () => {
  const a = await node("echo-dm-a", { bots: { [ECHO.id]: echo } });
  const go = person("go");
  await a.type(go, "make me a bot");
  const remind = (): BotEvent => ({ kind: "schedule", bot: ECHO.id, name: "remind", guild: null, channel: null, user: null, at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() });
  await directory.recordChoice(ECHO.id, go.id, Date.now());
  await a.run(remind(), (host) => host.dm(go.id, "Coming tonight?"));
  await a.chat.settled();
  assert.deepEqual([(await talk(go)).lastBot?.bot, dmOf(go).at(-1)!.body.components], [ECHO.id, [dmButtonRow(ECHO, false)]]);
  await a.type(go, "yes!");
  assert.deepEqual([a.toBuilder.map((m) => m.content), labels(questions(go)[0]!)], [["make me a bot"], ["dm-test", "camel-builder"]]);
  await a.pick(go, "@builder");
  // Its DM was before what they last wrote (the held "yes!"): nothing asked.
  await a.type(go, "and make it blue");
  assert.deepEqual([a.toBuilder.map((m) => m.content), questions(go).length], [["make me a bot", "yes!", "and make it blue"], 1]);
});

test("after 3 days away with a bot that answers while its event runs: asked, and talking to it after, unasked", { skip }, async () => {
  const a = await node("echo-away-a", { bots: { [ECHO.id]: echo } });
  const hu = person("hu");
  await a.chat.switchTo(hu.id, hu.dm, ECHO.id);
  await a.type(hu, "hi");
  await ago(hu, "typed_at", 4 * DAY);
  await ago(hu, "since", 5 * DAY);
  await a.type(hu, "back again");
  assert.deepEqual(labels(questions(hu)[0]!), ["dm-test", "camel-builder"]);
  assert.ok(a.counted.includes("asked_away"));
  await a.pick(hu, ECHO.id);
  await a.chat.settled();
  assert.deepEqual([contents(a.events).at(-1), echoes(hu).at(-1)!.body.content.split("\n")[1]], [["echo1", "back again"], "echo: back again"]);
  // Talking to it, its answers ask nothing: what they type goes to it.
  await a.type(hu, "how are you?");
  await a.chat.settled();
  assert.deepEqual([contents(a.events).at(-1), questions(hu).length, (await talk(hu)).lastBot], [["echo1", "how are you?"], 1, null]);
});

test("one question at a time: what they type joins it, a bot that wrote since gets a button, and both cases ask once", { skip }, async () => {
  const a = await node("join-a");
  const iz = person("iz");
  await a.says(iz, ARIA, "Coming?");
  await a.type(iz, "who's asking?");
  assert.deepEqual(labels(questions(iz)[0]!), ["aria", "camel-builder"]);
  // mochi writes while it asks; what they type next joins the question, and mochi gets a button, before camel-builder's.
  await a.says(iz, MOCHI, "Roll for initiative!");
  await a.type(iz, "wait");
  assert.equal(questions(iz).length, 1);
  assert.deepEqual(labels(questions(iz)[0]!), ["aria", "mochi", "camel-builder"]);
  assert.deepEqual([(await held(iz)).messages.length, (await held(iz)).candidates], [2, ["aria1", "mochi1"]]);
  // mochi, who wrote last: both messages, just that once.
  await a.pick(iz, "mochi1");
  assert.deepEqual(contents(a.events), [["mochi1", "who's asking?"], ["mochi1", "wait"]]);
  assert.equal((await talk(iz)).to, "@builder");

  // Both cases at once: talking to mochi, back after 4 days, and aria wrote 10 minutes ago. One question, both counted;
  // the pick, after days away, is who they talk to now.
  const jo = person("jo");
  await directory.switchDm(jo.id, MOCHI.id);
  const mochiSaid = await a.says(jo, MOCHI, "Good night!");
  await a.type(jo, "hi");
  await ago(jo, "typed_at", 4 * DAY);
  await ago(jo, "since", 5 * DAY);
  const ariaSaid = await a.says(jo, ARIA, "Long time no see");
  await ago(jo, "last_bot_at", 10 * MIN);
  const counted = a.counted.length;
  await a.type(jo, "I'm back");
  assert.deepEqual(labels(questions(jo)[0]!), ["mochi", "aria", "camel-builder"], "the bot they talk to first");
  assert.deepEqual(a.counted.slice(counted), ["held", "asked_bot", "asked_away"]);
  await a.pick(jo, "aria1");
  assert.deepEqual([(await talk(jo)).to, boxes(jo), contents(a.events).at(-1)], ["aria1", ["You're talking to aria now."], ["aria1", "I'm back"]]);
  // The buttons: aria's newest message says Back to camel-builder now, mochi's Talk to mochi.
  assert.deepEqual([stored.get(ariaSaid.id)!.body.components, stored.get(mochiSaid.id)!.body.components], [[dmButtonRow(ARIA, true)], [dmButtonRow(MOCHI, false)]]);
});

test("after 3 days away the pick is who they talk to: camel-builder with its switch box, the bot they talked to with nothing changed", { skip }, async () => {
  const a = await node("away-a");
  const ka = person("ka");
  await directory.switchDm(ka.id, MOCHI.id);
  await a.type(ka, "bye for now");
  await ago(ka, "typed_at", 7 * DAY);
  await ago(ka, "since", 8 * DAY);
  await a.type(ka, "make me another bot");
  await a.pick(ka, "@builder");
  assert.deepEqual([(await talk(ka)).to, boxes(ka), a.toBuilder.map((m) => m.content)], ["@builder", ["You're talking to camel-builder now."], ["make me another bot"]]);
  assert.equal(questions(ka)[0]!.body.content, "Sent to camel-builder.");

  const lu = person("lu");
  await directory.switchDm(lu.id, MOCHI.id);
  await a.type(lu, "night");
  await ago(lu, "typed_at", 4 * DAY);
  await ago(lu, "since", 4 * DAY);
  await a.type(lu, "morning, mochi");
  await a.pick(lu, "mochi1");
  assert.deepEqual([(await talk(lu)).to, boxes(lu), contents(a.events).at(-1)], ["mochi1", [], ["mochi1", "morning, mochi"]]);
  assert.deepEqual(a.counted.filter((kind) => kind.startsWith("picked_")), ["picked_builder", "picked_same"]);
});

test("once across nodes: a message both sessions got is held once, a click on both nodes picks once, and a pick whose node stopped is delivered by another's sweep, each message once", { skip }, async () => {
  const a = await node("once-a"), b = await node("once-b", { limits: { redeliverMs: 0 } });
  const mo = person("mo");
  await a.says(mo, ARIA, "Coming?");
  const message = { id: snowflake(), channel_id: mo.dm, author: { id: mo.id, username: mo.name }, content: "yes" };
  await Promise.all([a.handle("MESSAGE_CREATE", message), b.handle("MESSAGE_CREATE", message)]);
  assert.deepEqual([questions(mo).length, (await held(mo)).messages.length], [1, 1]);
  // The same click on both nodes: one answers it, the other changes nothing; aria gets it once.
  const [one, two] = await Promise.all([a.pick(mo, "aria1"), b.pick(mo, "aria1")]);
  assert.deepEqual([one.type, two.type].sort(), [6, 7]);
  assert.deepEqual([...contents(a.events), ...contents(b.events)], [["aria1", "yes"]]);
  assert.deepEqual([...a.counted, ...b.counted].filter((kind) => kind.startsWith("picked_")), ["picked_once"]);

  // Node a takes the pick and stops after the first of two messages: b's sweep delivers the rest, the first not again.
  const ny = person("ny");
  await a.says(ny, ARIA, "Coming?");
  const first = await a.type(ny, "yes");
  const second = await a.type(ny, "with a friend");
  a.failing.add(`held:${second.id}`);
  await a.pick(ny, "aria1");
  assert.deepEqual(contents(a.events).at(-1), ["aria1", "yes"]);
  assert.equal((await held(ny)).picked, "aria1", "left picked");
  await b.asks.sweep();
  await b.asks.settled();
  const toAria = [...a.events, ...b.events].filter((event) => event.channel === ny.dm).map((event) => event.message.id);
  assert.deepEqual(toAria, [first.id, second.id]);
  assert.equal(await held(ny), undefined);
  await b.asks.sweep();
  assert.equal([...a.events, ...b.events].filter((event) => event.channel === ny.dm).length, 2);
});

test("a question left 23 hours says \"Not sent.\" and is dropped; a click then is out of date", { skip }, async () => {
  const a = await node("expiry-a");
  const ol = person("ol");
  await a.says(ol, ARIA, "Coming?");
  await a.type(ol, "maybe");
  await a.pick(ol, "aria1");
  await a.says(ol, ARIA, "Let me know!");
  await a.type(ol, "hmm");
  await pg!.db.query("update dm_held set created_at = now() - interval '23 hours 1 minute' where user_id = $1", [ol.id]);
  await a.asks.sweep();
  const question = questions(ol).at(-1)!;
  assert.deepEqual([question.body.content, question.body.components], [NOT_SENT, []]);
  assert.deepEqual([await held(ol), contents(a.events), a.toBuilder.length], [undefined, [["aria1", "maybe"]], 0]);
  assert.equal((await talk(ol)).picked, null, "aria at the next question is just that once again");
  assert.ok(a.counted.includes("ask_expired"));
  assert.deepEqual(await a.pick(ol, "aria1"), { type: 4, data: { content: "This question is out of date.", flags: 64, allowed_mentions: { parse: [] } } });
});

test("clicks: only by its person in their DM, never a bot that stopped chatting since", { skip }, async () => {
  const a = await node("clicks-a");
  const pa = person("pa"), qu = person("qu");
  await directory.upsertBot({ id: "fickle1", name: "fickle" });
  await directory.setManifest("fickle1", { dmChat: true });
  await a.says(pa, { id: "fickle1", name: "fickle" }, "hey");
  await a.type(pa, "hey yourself");
  assert.deepEqual(labels(questions(pa)[0]!), ["fickle", "camel-builder"]);
  // Someone else's click finds no question of theirs; in a server it isn't available.
  const [question] = questions(pa);
  const custom = question!.body.components[0].components[0].custom_id;
  const click = async (fields: Record<string, unknown>) => (await a.asks.component({ id: snowflake(), application_id: "5", type: 3, token: "t", channel_id: pa.dm, user: { id: pa.id, username: "pa" }, data: { custom_id: custom, component_type: 2 }, ...fields } as any)).json();
  assert.equal((await click({ user: { id: qu.id, username: "qu" } })).data.content, "This question is out of date.");
  assert.equal((await click({ guild_id: "100000000000000001" })).data.content, "This button isn't available here.");
  // fickle stopped chatting in DMs since: it can't be picked (the question stays), camel-builder can.
  await directory.setManifest("fickle1", { dmChat: false });
  assert.deepEqual(await a.pick(pa, "fickle1"), { type: 4, data: { content: "-# fickle can't read messages now.", flags: 64, allowed_mentions: { parse: [] } } });
  assert.equal((await held(pa)).picked, null);
  await a.pick(pa, "@builder");
  assert.deepEqual(a.toBuilder.map((m) => m.content), ["hey yourself"]);
});

test("a pick hands its delivery to the host when asked: what it held went on once that is done", { skip }, async () => {
  const a = await node("background-a");
  const ra = person("ra");
  await a.says(ra, ARIA, "Coming to the party?");
  await a.type(ra, "on my way");
  const [question] = questions(ra);
  const custom = question!.body.components[0].components.find((b: any) => b.custom_id.endsWith(":aria1")).custom_id;
  const given: Promise<unknown>[] = [];
  const response = await (await a.asks.component({
    id: snowflake(), application_id: "500000000000000001", type: 3, token: "t", channel_id: ra.dm, user: { id: ra.id, username: "ra" },
    message: { id: question!.id }, data: { custom_id: custom, component_type: 2 },
  } as any, work => given.push(work))).json();
  assert.equal(response.type, 7);
  assert.equal(given.length, 1);
  await given[0];
  assert.deepEqual(contents(a.events), [["aria1", "on my way"]]);
  assert.equal(await held(ra), undefined);
});

test("a bot that can't read DMs wrote: what someone talking to camel-builder types goes there after camelBot's note, once per that bot's message; someone talking to a bot goes on", { skip }, async () => {
  const a = await node("cant-a");
  const rr = person("rr");
  const stand = await a.says(rr, REMINDY, "Stand-up in 10 min, coming?");
  assert.equal(stored.get(stand.id)!.body.components, undefined, "no button: it can't chat");
  await a.type(rr, "yes");
  const note = dmOf(rr).find((message) => message.body.content === cantReadSent("remindy"));
  assert.ok(note, JSON.stringify(dmOf(rr)));
  assert.equal(note!.body.content, "-# remindy can't read messages, so this went to camel-builder.");
  assert.deepEqual([a.toBuilder.map((m) => m.content), questions(rr).length], [["yes"], 0]);
  // Once: what they type next goes to camel-builder without it, as typed.
  await a.type(rr, "on my way");
  assert.deepEqual(a.vias, [{ via: "cant_read", bot: REMINDY.id }, { via: "typed" }]);
  assert.equal(dmOf(rr).filter((message) => message.body.content === cantReadSent("remindy")).length, 1);
  assert.deepEqual(a.toBuilder.map((m) => m.content), ["yes", "on my way"]);
  // remindy's next message: once more.
  await a.says(rr, REMINDY, "Starting now");
  await a.type(rr, "ok");
  assert.equal(dmOf(rr).filter((message) => message.body.content === cantReadSent("remindy")).length, 2);
  // Over an hour old, none; a reply to remindy isn't sent (2a's note), and isn't this.
  await a.says(rr, REMINDY, "Lunch?");
  await ago(rr, "cant_read_at", 61 * MIN);
  await a.type(rr, "later");
  const lunch = await a.says(rr, REMINDY, "Lunch now?");
  await a.type(rr, "sure", { message_reference: { message_id: lunch.id, channel_id: rr.dm } });
  assert.equal(dmOf(rr).filter((message) => message.body.content === cantReadSent("remindy")).length, 2);
  assert.deepEqual(a.toBuilder.map((m) => m.content), ["yes", "on my way", "ok", "later"]);
  assert.deepEqual(a.counted.filter((kind) => kind === "cant_read" || kind === "reply_refused"), ["cant_read", "cant_read", "reply_refused"]);
  // Talking to aria: aria gets it, with no note.
  const ss = person("ss");
  await directory.switchDm(ss.id, ARIA.id);
  await a.says(ss, REMINDY, "Meeting moved");
  await a.type(ss, "thanks");
  assert.deepEqual([contents(a.events), a.toBuilder.at(-1)!.content, (await talk(ss)).to], [[["aria1", "thanks"]], "later", "aria1"]);
  assert.ok(!dmOf(ss).some((message) => message.body.content === cantReadSent("remindy")));
});

test("own apps are untouched: their bots are never offered, and a DM to an own app reaches its bot as before", { skip }, async () => {
  const a = await node("own-a");
  const tt = person("tt");
  await pg!.db.query("insert into users (id, name) values ('300000000000000999', 'Owner') on conflict do nothing");
  await pg!.db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ('710000000000000001', '300000000000000999', '710000000000000001', 'Pebble', 'k', 't', 'ready')");
  await directory.createBot({ id: "pebble1", name: "pebble", app: "710000000000000001" });
  await directory.setManifest("pebble1", { dmChat: true });
  assert.equal(await directory.dmChats("pebble1"), false);
  // A question pending on the shared app changes nothing for the own app's gateway.
  await a.says(tt, ARIA, "Coming?");
  await a.type(tt, "yes");
  assert.equal(questions(tt).length, 1);
  const own = { id: snowflake(), channel_id: "450000000000000001", author: { id: tt.id, username: tt.name }, content: "hi pebble" };
  const routed = await routeAppMessage(directory, { id: "pebble1", name: "pebble" }, "710000000000000001", own);
  assert.deepEqual(routed.map((event) => [event.bot, event.message.content, event.message.mentionsBot]), [["pebble1", "hi pebble", true]]);
  assert.equal((await held(tt)).messages.length, 1);
});

/** A held row as a node that stopped after saving it leaves it: no question posted, begun `ms` ago. */
const unasked = async (who: Person, texts: string[], candidates: string[], ms = 2 * MIN) => {
  const messages = texts.map((content) => ({ id: snowflake(), channel_id: who.dm, author: { id: who.id, username: who.name }, content }));
  await pg!.db.query("insert into dm_held (user_id, channel, first_message, messages, candidates, asking_at) values ($1, $2, $3, $4, $5, now() - $6 * interval '1 millisecond')",
    [who.id, who.dm, messages[0]!.id, JSON.stringify(messages), JSON.stringify(candidates), ms]);
  return messages;
};

test("a question that was never posted: the sweep or their next DM posts it, or what it holds goes to who they talk to; one Discord refuses sends it on at once", { skip }, async () => {
  const a = await node("unasked-a");
  // A node stopped between saving and posting: a minute on, the sweep posts the question, and it works.
  const uu = person("uu");
  const [lost] = await unasked(uu, ["are you there?"], ["aria1"]);
  await a.asks.sweep();
  assert.deepEqual(labels(questions(uu)[0]!), ["aria", "camel-builder"]);
  assert.equal((await held(uu)).ask, questions(uu)[0]!.id);
  await a.pick(uu, "aria1");
  assert.deepEqual(a.events.map((event) => [event.bot, event.message.id]), [["aria1", lost!.id]]);
  // Discord refuses it then too: what it holds goes to who they talk to (camel-builder), and nothing waits.
  const vv = person("vv");
  refusing.add(vv.dm);
  await unasked(vv, ["hello?"], ["aria1"]);
  await a.asks.sweep();
  assert.deepEqual([a.toBuilder.map((m) => m.content), await held(vv), questions(vv).length], [["hello?"], undefined, 0]);
  // Their next DM finds it: it joins, and the question is posted now, with both.
  const ww = person("ww");
  await unasked(ww, ["one"], ["aria1"]);
  await a.type(ww, "two");
  assert.deepEqual([questions(ww).length, labels(questions(ww)[0]!), (await held(ww)).messages.map((m: RawMessage) => m.content)], [1, ["aria", "camel-builder"], ["one", "two"]]);
  await a.pick(ww, "aria1");
  assert.deepEqual(contents(a.events).slice(-2), [["aria1", "one"], ["aria1", "two"]]);
  // One being posted right now (under a minute): what they type joins it quietly, and the poster shows it.
  const xa = person("xa");
  await unasked(xa, ["first"], ["aria1"], 0);
  await a.type(xa, "second");
  assert.deepEqual([questions(xa).length, (await held(xa)).messages.length], [0, 2]);
  // Discord refusing the question as it's asked: the DM goes to who they talk to at once.
  const xb = person("xb");
  refusing.add(xb.dm);
  await a.says(xb, ARIA, "Coming?");
  await a.type(xb, "maybe");
  assert.deepEqual([a.toBuilder.at(-1)!.content, await held(xb), questions(xb).length], ["maybe", undefined, 0]);
});

test("a DM taken but not held (a write failed) goes to who they talk to, not lost", { skip }, async () => {
  const failing = { query: (text: string, values?: unknown[]) => /insert into dm_held/.test(text) ? Promise.reject(new Error("the database is down")) : pg!.db.query(text, values) } as unknown as Pick<Db, "query">;
  const a = await node("lost-a", { db: failing });
  const yb = person("yb");
  await a.says(yb, ARIA, "Coming?");
  await a.type(yb, "yes");
  assert.deepEqual([a.toBuilder.map((m) => m.content), await held(yb), questions(yb).length], [["yes"], undefined, 0]);
  // Talking to mochi, it goes to mochi.
  const yc = person("yc");
  await directory.switchDm(yc.id, MOCHI.id);
  await a.says(yc, ARIA, "Coming?");
  await a.type(yc, "who's asking");
  assert.deepEqual(contents(a.events), [["mochi1", "who's asking"]]);
});

test("a held message deleted leaves its question (\"Not sent.\" once none is left); one edited is held as it reads now; bots get neither", { skip }, async () => {
  const a = await node("edits-a");
  const yd = person("yd");
  await a.says(yd, ARIA, "Coming?");
  const draft = await a.type(yd, "yse");
  const oops = await a.type(yd, "wrong chat");
  const last = await a.type(yd, "see you there");
  await a.handle("MESSAGE_UPDATE", { id: draft.id, channel_id: yd.dm, author: { id: yd.id, username: yd.name }, content: "yes", edited_timestamp: new Date().toISOString() });
  await a.handle("MESSAGE_DELETE", { id: oops.id, channel_id: yd.dm });
  // An edit by a bot (camelBot's own) changes nothing.
  await a.handle("MESSAGE_UPDATE", { id: last.id, channel_id: yd.dm, author: { id: APP_USER, username: "camel", bot: true }, content: "no" });
  assert.deepEqual((await held(yd)).messages.map((m: RawMessage) => m.content), ["yes", "see you there"]);
  assert.equal(a.events.length, 0);
  await a.pick(yd, "aria1");
  assert.deepEqual(a.events.map((event) => [event.message.id, event.message.content]), [[draft.id, "yes"], [last.id, "see you there"]]);

  // Every held message deleted: the question says "Not sent.", without buttons, and nothing waits.
  const ye = person("ye");
  await a.says(ye, ARIA, "Coming?");
  const only = await a.type(ye, "sorry, wrong chat");
  await a.handle("MESSAGE_DELETE_BULK", { ids: [only.id], channel_id: ye.dm });
  assert.deepEqual([questions(ye)[0]!.body.content, questions(ye)[0]!.body.components, await held(ye)], [NOT_SENT, [], undefined]);
  assert.equal(a.events.length, 2);
});

test("held messages go in the order they were sent, whatever order they were saved in", { skip }, async () => {
  const a = await node("order-a");
  const yf = person("yf");
  await a.says(yf, ARIA, "Coming?");
  const one = await a.type(yf, "one");
  const two = await a.type(yf, "two");
  await pg!.db.query("update dm_held set messages = (select jsonb_agg(m order by n desc) from jsonb_array_elements(messages) with ordinality as held(m, n)) where user_id = $1", [yf.id]);
  assert.deepEqual((await held(yf)).messages.map((m: RawMessage) => m.id), [two.id, one.id]);
  await a.pick(yf, "aria1");
  assert.deepEqual(a.events.map((event) => event.message.id), [one.id, two.id]);
});

test("a pick is delivered by the node that took it while it lives; a sweep takes it once that node is gone; any row 23 hours old says \"Not sent.\"", { skip }, async () => {
  const a = await node("slow-a"), b = await node("slow-b", { limits: { redeliverMs: 0 } });
  const yg = person("yg");
  await a.says(yg, ARIA, "Coming?");
  const message = await a.type(yg, "yes");
  // As if a click on a node still running aria's handler: its row picked by a node whose heartbeat is live.
  await pg!.db.query("insert into nodes (node, session, expires_at) values ('slow-node', 's1', now() + interval '1 minute') on conflict (node) do update set session = excluded.session, expires_at = excluded.expires_at");
  await pg!.db.query("update dm_held set picked = 'aria1', switches = false, picked_at = now() - interval '5 minutes', picked_node = 'slow-node', picked_session = 's1' where user_id = $1", [yg.id]);
  await b.asks.sweep();
  assert.deepEqual([b.events.length, (await held(yg)).picked_node], [0, "slow-node"]);
  // Its heartbeat stopped: another node delivers it.
  await pg!.db.query("update nodes set expires_at = now() - interval '1 second' where node = 'slow-node'");
  await b.asks.sweep();
  await b.asks.settled();
  assert.deepEqual([b.events.map((event) => [event.bot, event.message.id]), await held(yg)], [[["aria1", message.id]], undefined]);

  // 23 hours old: one a live node began delivering under 10 minutes ago is left to finish; one stuck longer goes too,
  // its question saying "Not sent.".
  const yh = person("yh");
  await a.says(yh, ARIA, "Coming?");
  await a.type(yh, "yes");
  await pg!.db.query("update nodes set expires_at = now() + interval '1 minute' where node = 'slow-node'");
  await pg!.db.query("update dm_held set picked = 'aria1', switches = false, picked_at = now(), picked_node = 'slow-node', picked_session = 's1', created_at = now() - interval '23 hours 1 minute' where user_id = $1", [yh.id]);
  await b.asks.sweep();
  assert.deepEqual([(await held(yh))?.picked_node, b.events.length], ["slow-node", 1], "left to finish");
  await pg!.db.query("update dm_held set picked_at = now() - interval '11 minutes' where user_id = $1", [yh.id]);
  await b.asks.sweep();
  assert.deepEqual([await held(yh), questions(yh)[0]!.body.content, b.events.length], [undefined, NOT_SENT, 1]);
});

test("the newest 4 bots that wrote get buttons, then camel-builder (the bot they talk to always keeps one, first); one that writes again is the newest", { skip }, async () => {
  const a = await node("many-a");
  const yi = person("yi");
  const bots = [1, 2, 3, 4, 5].map((n) => ({ id: `writer${n}`, name: `writer${n}` }));
  for (const bot of bots) {
    await directory.upsertBot(bot);
    await directory.setManifest(bot.id, { dmChat: true });
  }
  for (const bot of bots) {
    await a.says(yi, bot, "hi!");
    await a.type(yi, `hi ${bot.name}`);
  }
  assert.equal(questions(yi).length, 1);
  assert.deepEqual(labels(questions(yi)[0]!), ["writer2", "writer3", "writer4", "writer5", "camel-builder"]);
  await a.says(yi, bots[0]!, "me again");
  await a.type(yi, "ok writer1");
  assert.deepEqual(labels(questions(yi)[0]!), ["writer3", "writer4", "writer5", "writer1", "camel-builder"]);
  await a.pick(yi, "writer1");
  assert.equal(a.events.filter((event) => event.bot === "writer1").length, 6);

  // Talking to mochi: mochi's button stays, first, then the 3 newest others.
  const yk = person("yk");
  await directory.switchDm(yk.id, MOCHI.id);
  for (const bot of bots) {
    await a.says(yk, bot, "hey!");
    await a.type(yk, `hey ${bot.name}`);
  }
  assert.deepEqual(labels(questions(yk)[0]!), ["mochi", "writer3", "writer4", "writer5", "camel-builder"]);
  await a.says(yk, bots[0]!, "me again");
  await a.type(yk, "ok writer1");
  assert.deepEqual(labels(questions(yk)[0]!), ["mochi", "writer4", "writer5", "writer1", "camel-builder"]);
  await a.pick(yk, "mochi1");
  assert.equal(a.events.filter((event) => event.channel === yk.dm && event.bot === "mochi1").length, 6);
});

test("one message is held or sent on, never both: another session's copy after the pick goes nowhere", { skip }, async () => {
  const a = await node("dup-a"), b = await node("dup-b");
  const yj = person("yj");
  await directory.switchDm(yj.id, ARIA.id);
  await a.says(yj, MOCHI, "Roll for initiative!");
  const message = { id: snowflake(), channel_id: yj.dm, author: { id: yj.id, username: yj.name }, content: "rolling" };
  await a.handle("MESSAGE_CREATE", message);
  assert.deepEqual(labels(questions(yj)[0]!), ["aria", "mochi", "camel-builder"]);
  await a.pick(yj, "mochi1");
  // The copy another session got comes late, once nothing is held and they talk to aria: aria doesn't get it.
  await b.handle("MESSAGE_CREATE", message);
  assert.deepEqual([...contents(a.events), ...contents(b.events)], [["mochi1", "rolling"]]);
});

test("a pick stuck on a live node (its delivery and its letting go both failed) is delivered by a sweep 10 minutes on", { skip }, async () => {
  const cannotLetGo = { query: (text: string, values?: unknown[]) => /set picked_node = null/.test(text) ? Promise.reject(new Error("the database blipped")) : pg!.db.query(text, values) } as unknown as Pick<Db, "query">;
  const a = await node("stuck-a", { db: cannotLetGo }), b = await node("stuck-b", { limits: { redeliverMs: 0 } });
  await pg!.db.query("insert into nodes (node, session, expires_at) values ('stuck-a', 'stuck-a-session', now() + interval '1 hour') on conflict (node) do update set session = excluded.session, expires_at = excluded.expires_at");
  const yl = person("yl");
  await a.says(yl, ARIA, "Coming?");
  const message = await a.type(yl, "yes");
  a.failing.add(`held:${message.id}`);
  assert.equal((await a.pick(yl, "aria1")).data.content, "Sent to aria.");
  assert.deepEqual([a.events.length, (await held(yl)).picked_node], [0, "stuck-a"]);
  // Its node lives on: under 10 minutes, the sweep leaves it; past them, it delivers it.
  await b.asks.sweep();
  assert.equal(b.events.length, 0);
  await pg!.db.query("update dm_held set picked_at = now() - interval '11 minutes' where user_id = $1", [yl.id]);
  await b.asks.sweep();
  await b.asks.settled();
  assert.deepEqual([b.events.map((event) => [event.bot, event.message.id]), await held(yl)], [[["aria1", message.id]], undefined]);
});

test("a second question posted meanwhile says \"Not sent.\" at once, and never puts buttons back on an answered one", { skip }, async () => {
  const a = await node("extra-a");
  // Another node's question won while this one was posted: this one asks nothing.
  const ym = person("ym");
  await unasked(ym, ["hello?"], ["aria1"]);
  whilePosting.set(ym.dm, () => pg!.db.query("update dm_held set ask = '1100000000000000999' where user_id = $1", [ym.id]));
  await a.asks.sweep();
  const [late] = questions(ym);
  assert.deepEqual([late!.body.content, late!.body.components, (await held(ym)).ask], [NOT_SENT, [], "1100000000000000999"]);
  // Answered meanwhile (picked on the other one): the same.
  const yn = person("yn");
  await unasked(yn, ["hi?"], ["aria1"]);
  whilePosting.set(yn.dm, () => pg!.db.query("update dm_held set picked = 'aria1', switches = false, picked_at = now(), picked_node = 'extra-a', picked_session = 'extra-a-session' where user_id = $1", [yn.id]));
  await a.asks.sweep();
  // (The same sweep then delivers that pick, its node having no heartbeat here: the question that won says where.)
  assert.deepEqual([questions(yn)[0]!.body.content, questions(yn)[0]!.body.components, contents(a.events)], [NOT_SENT, [], [["aria1", "hi?"]]]);
});

test("a question Discord refuses sends each held message on by itself: one that fails stays for a later sweep, the others go", { skip }, async () => {
  const a = await node("refused-a");
  const yo = person("yo");
  await directory.switchDm(yo.id, MOCHI.id);
  const [one, two] = await unasked(yo, ["one", "two"], ["aria1", "mochi1"]);
  refusing.add(yo.dm);
  a.failing.add(`held:${one!.id}`);
  await a.asks.sweep();
  assert.deepEqual([contents(a.events), (await held(yo)).messages.map((m: RawMessage) => m.id)], [[["mochi1", "two"]], [one!.id]]);
  // The next sweep a minute on (still refused) sends it on.
  a.failing.delete(`held:${one!.id}`);
  await pg!.db.query("update dm_held set asking_at = now() - interval '2 minutes' where user_id = $1", [yo.id]);
  await a.asks.sweep();
  assert.deepEqual([contents(a.events), await held(yo)], [[["mochi1", "two"], ["mochi1", "one"]], undefined]);
  assert.equal(two!.content, "two");
});

test("a permanent refusal consumes just that held delivery, both after a pick and when the question fails", { skip }, async () => {
  const a = await node("final-refusal");
  const picked = person("picked");
  await a.says(picked, ARIA, "Ready?");
  const first = await a.type(picked, "first");
  await a.type(picked, "second");
  a.refused.add(`held:${first.id}`);
  await a.pick(picked, "aria1");
  assert.deepEqual([contents(a.events), await held(picked)], [[["aria1", "second"]], undefined]);

  const fallback = person("fallback");
  await directory.switchDm(fallback.id, MOCHI.id);
  const [failed, delayed] = await unasked(fallback, ["first", "second"], ["aria1", "mochi1"]);
  closedToAsks.add(fallback.dm);
  a.refused.add(`held:${failed!.id}`);
  a.failing.add(`held:${delayed!.id}`);
  await a.asks.sweep();
  assert.deepEqual((await held(fallback)).messages.map((m: RawMessage) => m.id), [delayed!.id]);
  a.failing.delete(`held:${delayed!.id}`);
  await pg!.db.query("update dm_held set asking_at = now() - interval '2 minutes' where user_id=$1", [fallback.id]);
  await a.asks.sweep();
  assert.deepEqual([contents(a.events).at(-1), await held(fallback)], [["mochi1", "second"], undefined]);
  assert.equal(fake.find("POST", `/channels/${fallback.dm}/messages`).filter(req => req.body?.content === WHO_FOR).length, 1);
});

test("a held pick during a stop reaches neither destination until the ordinary retry", { skip }, async () => {
  const a = await node("stopped-pick");
  const people = [person("builder-pick"), person("bot-pick")];
  for (const who of people) {
    await a.says(who, ARIA, "Ready?");
    await a.type(who, "hello");
  }
  await assert.rejects(new AppDmStops(pg!.db, "camel").stop(40004), AppDmsStopped);
  try {
    await a.pick(people[0]!, BUILDER);
    await a.pick(people[1]!, ARIA.id);
    for (const who of people) {
      assert.equal((await held(who)).picked_node, null);
      await pg!.db.query("update dm_held set picked_at = now() - interval '2 minutes' where user_id = $1", [who.id]);
    }
    await a.asks.sweep();
    assert.equal(a.toBuilder.length, 0);
    assert.equal(a.events.length, 0);
    await resumeDmStop(pg!.db);
    for (const who of people) await pg!.db.query("update dm_held set picked_at = now() - interval '2 minutes' where user_id = $1", [who.id]);
    await a.asks.sweep();
    await a.asks.sweep();
    assert.deepEqual(a.toBuilder.map(message => message.content), ["hello"]);
    assert.deepEqual(contents(a.events), [[ARIA.id, "hello"]]);
    for (const who of people) assert.equal(await held(who), undefined);
  } finally { await resumeDmStop(pg!.db); }
});

test("a refused routing question identifies the person and pauses further questions", { skip }, async () => {
  const a = await node("ask-pause");
  const who = person("ask-refused");
  await a.says(who, ARIA, "Ready?");
  const previous = fake.handler;
  const path = `/channels/${who.dm}/messages`;
  fake.handler = req => req.path === path && req.body?.content === WHO_FOR
    ? { status: 403, body: { code: 20026, message: "DMs refused" } } : previous(req);
  try {
    await a.type(who, "yes");
    const { rows: [stop] } = await pg!.db.query("select until, trigger from app_dm_stops where app = 'camel'");
    assert.deepEqual(stop, { until: new Date("9999-12-31T00:00:00Z"), trigger: { kind: "notice", notice: "dm_ask", person: who.id, code: 20026, message: "DMs refused" } });
    await a.asks.sweep();
    assert.equal(fake.find("POST", path).filter(req => req.body?.content === WHO_FOR).length, 1);
  } finally {
    fake.handler = previous;
    await resumeDmStop(pg!.db);
  }
});
