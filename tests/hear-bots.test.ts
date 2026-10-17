import { test } from "node:test";
import assert from "node:assert/strict";
import type { BotManifest, MessageEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { BotChatBreaker, HEAR_BOTS_LIMITS, botAuthor, sendDepth, type BreakerTripNote } from "../src/discord/hear-bots.ts";
import { routeAppMessage, routeMessage, type BotMessageOptions } from "../src/discord/messages.ts";
import type { RawMessage } from "../src/discord/api.ts";
import { snowflake } from "./discord/fakes.ts";

const APP_USER = "999000000000000001";
const GUILD = "100000000000000001";
const GENERAL = "200000000000000001";
const PERSON = { id: "300000000000000001", username: "ana", global_name: "Ana" };
const OTHER_APP_BOT = { id: "700000000000000001", username: "mee6", bot: true };
const PERSONA_HOOK = "800000000000000001";

const hearing = (hearBots: BotManifest["hearBots"]): BotManifest => ({ hearBots });

/** mochi and rex, both on the shared app, both bound to #general. */
async function directory(mochi: BotManifest["hearBots"] | null = true, rex: BotManifest["hearBots"] | null = true) {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "mochi1", name: "mochi", prefix: "m!" });
  await d.upsertBot({ id: "rex1", name: "rex", prefix: "r!" });
  await d.bind("mochi1", GUILD, [GENERAL]);
  await d.bind("rex1", GUILD, [GENERAL]);
  if (mochi !== null) await d.setManifest("mochi1", hearing(mochi));
  if (rex !== null) await d.setManifest("rex1", hearing(rex));
  d.camelSenders.add(PERSONA_HOOK);
  return d;
}

function message(content: string, extra: Partial<RawMessage> = {}): RawMessage {
  return { id: snowflake(), channel_id: GENERAL, guild_id: GUILD, author: PERSON, content, ...extra };
}
/** A message a camel bot posted as the shared app, recorded as `bot`'s with `depth`. */
async function camelMessage(d: MemoryBotDirectory, bot: string, content: string, depth = 1, extra: Partial<RawMessage> = {}) {
  const raw = message(content, { author: { id: APP_USER, username: "camel", bot: true }, ...extra });
  await d.recordSent(bot, raw.channel_id, raw.id, depth);
  return raw;
}

const noWait = async () => {};
const options = (extra: BotMessageOptions = {}): BotMessageOptions => ({ breaker: new BotChatBreaker({ tripped: () => {} }), wait: noWait, ...extra });
const bots = (events: MessageEvent[]) => events.map(e => e.bot).sort();

test("without hearBots nothing changes: bots' and webhooks' messages reach no bot", async () => {
  const d = await directory(null, null);
  const raw = await camelMessage(d, "mochi1", "rex, roll");
  assert.deepEqual(await routeMessage(d, APP_USER, raw, undefined, options()), []);
  assert.deepEqual(await routeMessage(d, APP_USER, message("rex, roll", { author: OTHER_APP_BOT }), undefined, options()), []);
  assert.deepEqual(await routeMessage(d, APP_USER, message("rex, roll", { webhook_id: "1", author: { id: "1", username: "hook", bot: true } }), undefined, options()), []);
  // false is off too.
  await d.setManifest("rex1", hearing(false));
  assert.deepEqual(await routeMessage(d, APP_USER, raw, undefined, options()), []);
  // People's messages are as before.
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hi"), undefined, options())), ["mochi1", "rex1"]);
});

test("a bot never hears its own messages; the other bot gets it with fromBot", async () => {
  const d = await directory();
  const raw = await camelMessage(d, "mochi1", "hello channel");
  const events = await routeMessage(d, APP_USER, raw, undefined, options());
  assert.deepEqual(bots(events), ["rex1"]);
  assert.deepEqual(events[0]!.message.fromBot, { camelBot: "mochi1", depth: 1 });
  // Addressed to itself (its own name, a reply to itself): still never its own.
  const self = await camelMessage(d, "mochi1", "mochi, again");
  assert.deepEqual(bots(await routeMessage(d, APP_USER, self, undefined, options())), ["rex1"]);
  // A persona's webhook message is its bot's: attributed, and not delivered to it.
  const persona = message("hi from pippy", { webhook_id: PERSONA_HOOK, author: { id: PERSONA_HOOK, username: "mochi", bot: true } });
  await d.recordSent("mochi1", GENERAL, persona.id);
  const heard = await routeMessage(d, APP_USER, persona, undefined, options());
  assert.deepEqual(bots(heard), ["rex1"]);
  assert.deepEqual(heard[0]!.message.fromBot, { camelBot: "mochi1", webhook: true, depth: 1 });
  assert.equal(heard[0]!.user.name, "mochi");
});

test("addressing works as for people: a bot's message naming another bot is for it; the channel's others see forOtherBot", async () => {
  const d = await directory();
  await d.upsertBot({ id: "pip1", name: "pip" });
  await d.bind("pip1", GUILD, [GENERAL]);
  await d.setManifest("pip1", hearing(true));
  const raw = await camelMessage(d, "mochi1", "rex, roll a die");
  const events = await routeMessage(d, APP_USER, raw, undefined, options());
  assert.deepEqual(events.map(e => [e.bot, e.message.mentionsBot, e.message.forOtherBot ?? false]).sort(), [["pip1", false, true], ["rex1", true, false]]);
});

test("a camel message not yet recorded is waited for; one never recorded is no one's", async () => {
  const d = await directory();
  const late = message("hi", { author: { id: APP_USER, username: "camel", bot: true } });
  let waits = 0;
  const events = await routeMessage(d, APP_USER, late, undefined, options({ wait: async () => { if (++waits === 2) await d.recordSent("rex1", GENERAL, late.id); } }));
  assert.equal(waits, 2);
  assert.deepEqual(bots(events), ["mochi1"]);
  // Never recorded: the shared app's user, or a persona's webhook, could be any bot, the hearer included.
  assert.deepEqual(await routeMessage(d, APP_USER, message("hi", { author: { id: APP_USER, username: "camel", bot: true } }), undefined, options()), []);
  assert.deepEqual(await routeMessage(d, APP_USER, message("hi", { webhook_id: PERSONA_HOOK, author: { id: PERSONA_HOOK, username: "x", bot: true } }), undefined, options()), []);
  assert.equal(HEAR_BOTS_LIMITS.attributeWaitsMs.reduce((a, b) => a + b, 0) <= 1_000, true);
});

test("other apps' bots and webhooks: hearBots true hears them, \"camel\" only camel bots; a reply carries the chain on", async () => {
  const d = await directory(true, "camel");
  const mee6 = message("level up!", { author: OTHER_APP_BOT });
  const events = await routeMessage(d, APP_USER, mee6, undefined, options());
  assert.deepEqual(bots(events), ["mochi1"]);
  assert.deepEqual(events[0]!.message.fromBot, { depth: 1 });
  const hook = message("new video", { webhook_id: "900000000000000001", author: { id: "900000000000000001", username: "YouTube", bot: true } });
  assert.deepEqual((await routeMessage(d, APP_USER, hook, undefined, options()))[0]!.message.fromBot, { webhook: true, depth: 1 });
  // rex ("camel") hears mochi.
  assert.deepEqual(bots(await routeMessage(d, APP_USER, await camelMessage(d, "mochi1", "hi"), undefined, options())), ["rex1"]);
  // Another app's bot replying to a camel message of depth 2 is at depth 3: no one hears it.
  const mine = await camelMessage(d, "rex1", "hello mee6", 2);
  assert.deepEqual(await routeMessage(d, APP_USER, message("hello rex", { author: OTHER_APP_BOT, message_reference: { message_id: mine.id } }), undefined, options()), []);
  // No bot DMs.
  assert.deepEqual(await routeMessage(d, APP_USER, message("hi", { author: OTHER_APP_BOT, guild_id: undefined }), undefined, options()), []);
});

test("two bots answering each other stop at depth 3", async () => {
  const d = await directory();
  const notes: BreakerTripNote[] = [];
  const opts = options({ breaker: new BotChatBreaker({ tripped: note => notes.push(note) }) });
  // A person starts it; each bot answers every message it gets, as a reply would be recorded by the host.
  let pending = await routeMessage(d, APP_USER, message("hi bots"), undefined, opts);
  const posted: Array<{ bot: string; depth: number }> = [];
  for (let round = 0; pending.length && round < 20; round++) {
    const next: MessageEvent[] = [];
    for (const event of pending) {
      const depth = sendDepth(event);
      posted.push({ bot: event.bot, depth });
      next.push(...await routeMessage(d, APP_USER, await camelMessage(d, event.bot, "pong", depth), undefined, opts));
    }
    pending = next;
  }
  // mochi and rex each answer the person (1), each answers the other (2), and each answers that (3), heard by no one.
  assert.deepEqual(posted.map(p => p.depth).sort(), [1, 1, 2, 2, 3, 3]);
  // Each bot that missed out is told once.
  assert.deepEqual(notes.map(note => [note.scope, note.bots]).sort(), [["depth", ["mochi1"]], ["depth", ["rex1"]]]);
  assert.match(notes[0]!.message, /3 messages down a chain of bots answering bots, and bots hear at most 2/);
});

test("an agent event of a turn a bot's message started keeps the chain", () => {
  const fromBot: MessageEvent = { kind: "message", bot: "rex1", guild: GUILD, channel: GENERAL, user: { id: APP_USER, name: "mochi" }, at: 0, message: { id: "1", content: "", mentionsBot: false, fromBot: { camelBot: "mochi1", depth: 2 } } };
  assert.equal(sendDepth(fromBot), 3);
  assert.equal(sendDepth({ ...fromBot, message: { ...fromBot.message, fromBot: undefined } }), 1);
  assert.equal(sendDepth({ kind: "agent", bot: "rex1", at: 0, guild: GUILD, channel: GENERAL, user: null, agent: { name: "a", key: "k" }, turn: "t", phase: "done", text: "", messages: [], data: {}, chain: 3 }), 3);
  assert.equal(sendDepth({ kind: "schedule", bot: "rex1", at: 0, guild: null, channel: GENERAL, user: { id: "0", name: "" }, name: "tick", scheduledAt: 0 } as never), 1);
});

test("rate: a pair past 6 a minute pauses for the cooldown, said once; then it hears again", async () => {
  let now = 1_000_000;
  const notes: BreakerTripNote[] = [];
  const breaker = new BotChatBreaker({ now: () => now, tripped: note => notes.push(note) });
  const d = await directory();
  const opts = options({ breaker });
  const heard: number[] = [];
  for (let i = 0; i < 10; i++) {
    now += 1_000;
    heard.push((await routeMessage(d, APP_USER, await camelMessage(d, "mochi1", `tick ${i}`), undefined, opts)).length);
  }
  assert.deepEqual(heard, [1, 1, 1, 1, 1, 1, 0, 0, 0, 0]);
  assert.equal(notes.length, 1);
  assert.deepEqual([notes[0]!.scope, notes[0]!.bots, notes[0]!.author], ["pair", ["rex1"], "bot:mochi1"]);
  // rex's own messages still reach mochi, and people's reach both.
  assert.deepEqual(bots(await routeMessage(d, APP_USER, await camelMessage(d, "rex1", "hi"), undefined, opts)), ["mochi1"]);
  assert.deepEqual(bots(await routeMessage(d, APP_USER, message("hi"), undefined, opts)), ["mochi1", "rex1"]);
  // After the cooldown: heard again.
  now += HEAR_BOTS_LIMITS.cooldownMs;
  assert.deepEqual(bots(await routeMessage(d, APP_USER, await camelMessage(d, "mochi1", "back"), undefined, opts)), ["rex1"]);
  assert.equal(notes.length, 1);
});

test("rate: a channel past 20 bots' messages a minute pauses for every bot there", () => {
  let now = 5_000_000;
  const notes: BreakerTripNote[] = [];
  const breaker = new BotChatBreaker({ now: () => now, tripped: note => notes.push(note) });
  // Many authors, so no pair trips first.
  const admitted: number[] = [];
  for (let i = 0; i < 25; i++) {
    now += 100;
    admitted.push(breaker.admit(GENERAL, { camelBot: `bot${i}`, webhook: false, depth: 1, key: `bot:bot${i}` }, ["a", "b"]).length);
  }
  assert.deepEqual(admitted, [...Array(20).fill(2), ...Array(5).fill(0)]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.scope, "channel");
  // Another channel is its own.
  assert.equal(breaker.admit("200000000000000099", { camelBot: "x", webhook: false, depth: 1, key: "bot:x" }, ["a"]).length, 1);
  now += HEAR_BOTS_LIMITS.cooldownMs + 1;
  assert.equal(breaker.admit(GENERAL, { camelBot: "x", webhook: false, depth: 1, key: "bot:x" }, ["a"]).length, 1);
});

test("an own app's bot: never its own messages; a shared-app camel bot's with hearBots", async () => {
  const d = await directory();
  const OWN_USER = "600000000000000009";
  await d.createBot({ id: "pebble1", name: "pebble", app: "600000000000000001" });
  await d.bind("pebble1", GUILD, [GENERAL]);
  const pebble = (await d.bot("pebble1"))!;
  const opts = options({ camelUsers: [APP_USER] });
  // Without hearBots: nothing.
  assert.deepEqual(await routeAppMessage(d, pebble, OWN_USER, await camelMessage(d, "mochi1", "hi pebble"), undefined, undefined, undefined, opts), []);
  await d.setManifest("pebble1", hearing(true));
  const events = await routeAppMessage(d, pebble, OWN_USER, await camelMessage(d, "mochi1", "pebble, hi"), undefined, undefined, undefined, opts);
  assert.deepEqual(events.map(e => [e.bot, e.message.mentionsBot, e.message.fromBot]), [["pebble1", true, { camelBot: "mochi1", depth: 1 }]]);
  // Its own message, as its app's user or an interaction's follow-up: never.
  const own = message("my own", { author: { id: OWN_USER, username: "pebble", bot: true } });
  await d.recordSent("pebble1", GENERAL, own.id);
  assert.deepEqual(await routeAppMessage(d, pebble, OWN_USER, own, undefined, undefined, undefined, opts), []);
  // The shared app's user, not recorded (yet): could be anyone's, so no one's.
  assert.deepEqual(await routeAppMessage(d, pebble, OWN_USER, message("??", { author: { id: APP_USER, username: "camel", bot: true } }), undefined, undefined, undefined, opts), []);
  // On the shared side, pebble's message reaches the shared bots that hear bots.
  const fromPebble = message("hello all", { author: { id: OWN_USER, username: "pebble", bot: true } });
  await d.recordSent("pebble1", GENERAL, fromPebble.id);
  const shared = await routeMessage(d, APP_USER, fromPebble, undefined, options());
  assert.deepEqual(shared.map(e => [e.bot, e.message.fromBot?.camelBot]).sort(), [["mochi1", "pebble1"], ["rex1", "pebble1"]]);
});

test("botAuthor: another app's bot is not waited for", async () => {
  const d = new MemoryBotDirectory();
  let waited = 0;
  const author = await botAuthor(d, message("x", { author: OTHER_APP_BOT }), async () => false, async () => { waited++; });
  assert.equal(waited, 0);
  assert.deepEqual(author, { camelBot: null, webhook: false, depth: 1, key: `user:${OTHER_APP_BOT.id}` });
});
