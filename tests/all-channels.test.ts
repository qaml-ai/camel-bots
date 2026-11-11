// A bot in every channel of a server (ALL_CHANNELS, src/discord/directory.ts): the directories keep it, routing on
// the shared app and on an own app hears every channel and thread there (ones made later too) and nothing elsewhere,
// the host lets it use them, and `/camel add` / `/camel remove` ask for Manage Server to choose or undo it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { ALL_CHANNELS, MemoryBotDirectory, type BotDirectory } from "../src/discord/directory.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { routeAppMessage, routeMessage } from "../src/discord/messages.ts";
import { routeAppMember, routeAppReaction, routeMessageChange, routeReaction } from "../src/discord/guild-events.ts";
import { InteractionType, OptionType, type RawInteraction, type RawMessage } from "../src/discord/api.ts";
import { DiscordBotHost, HostError, SendLimiter, createLimiter } from "../src/discord/host.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { CAMEL, createCamelHandler } from "../src/discord/camel/index.ts";
import { addCommand, removeCommand, type ChannelBots } from "../src/discord/camel/channels.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
after(() => pg?.close());

const APP_USER = "999000000000000001";
const OWN_APP = "600000000000000001";
const OWN_USER = "600000000000000009";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const GENERAL = "200000000000000001";
const GAMES = "200000000000000002";
/** A channel made after the bot was added, and a thread in it. */
const LATER = "200000000000000050";
const LATER_THREAD = "200000000000000051";

const message = (channel: string, content = "hello all", extra: Partial<RawMessage> = {}): RawMessage =>
  ({ id: snowflake(), channel_id: channel, guild_id: GUILD, author: { id: "300000000000000001", username: "ana", global_name: "Ana" }, content, ...extra });
const heard = (events: Array<{ bot: string; message: { mentionsBot: boolean; forOtherBot?: true } }>) =>
  events.map((e) => `${e.bot}${e.message.mentionsBot ? "*" : ""}${e.message.forOtherBot ? "~" : ""}`).sort();

const implementations: Array<[string, () => BotDirectory, string | false]> = [
  ["memory", () => new MemoryBotDirectory(), false],
  ["postgres", () => new PgBotDirectory(pg!.db), pg ? false : "TEST_DATABASE_URL is not set"],
];

let n = 0;
for (const [label, make, skip] of implementations) {
  test(`${label}: every channel replaces a bot's channels in that server, and picking channels again turns it off`, { skip }, async () => {
    const d = make();
    const k = ++n;
    const [bot, guild, other] = [`mod${k}${label[0]}`, `1000000000009${String(k).padStart(4, "0")}${label === "memory" ? 1 : 2}`, `1100000000009${String(k).padStart(4, "0")}${label === "memory" ? 1 : 2}`];
    await d.upsertBot({ id: bot, name: `mod${k}${label[0]}` });
    await d.bind(bot, guild, [GENERAL]);
    await d.bind(bot, other, [GAMES]);
    await d.bind(bot, guild, ALL_CHANNELS);
    assert.deepEqual(await d.binding(bot, guild), { channels: [], all: true });
    assert.deepEqual(await d.binding(bot, other), { channels: [GAMES], all: false });
    assert.equal(await d.binding(bot, "100000000000099999"), null);
    assert.deepEqual(await d.channels(bot, guild), []);
    assert.deepEqual(await d.allChannelGuilds(bot), [guild]);
    assert.deepEqual((await d.guildBots(guild)).map((b) => [b.bot.id, b.channels, b.all]), [[bot, [], true]]);
    assert.equal((await d.guildBots(other))[0]!.all, undefined);
    // Named channels only: a server's every channel is asked by its guild.
    assert.equal(await d.isBoundChannel(bot, GENERAL), false);
    assert.equal(await d.isBoundChannel(bot, GAMES), true);
    assert.deepEqual((await d.botGuilds(bot)).sort(), [guild, other].sort());
    await d.bind(bot, guild, [GAMES]);
    assert.deepEqual(await d.binding(bot, guild), { channels: [GAMES], all: false });
    assert.deepEqual(await d.allChannelGuilds(bot), []);
    await d.bind(bot, guild, ALL_CHANNELS);
    await d.unbind(bot, guild);
    assert.equal(await d.binding(bot, guild), null);
  });
}

test("postgres: a bot in every channel keeps no hidden channels for the watcher (it chose none of them)", { skip: pg ? false : "TEST_DATABASE_URL is not set" }, async () => {
  const d = new PgBotDirectory(pg!.db);
  const guild = "100000000000077001";
  await d.upsertBot({ id: "hider1", name: "hider" });
  await d.upsertBot({ id: "chooser1", name: "chooser" });
  await d.bind("hider1", guild, ALL_CHANNELS);
  await d.bind("chooser1", guild, [GAMES]);
  await d.channelVisibility(null, { guild, hidden: [GENERAL, GAMES], visible: [], complete: true });
  const { rows } = await pg!.db.query("select channel from discord_hidden_channels where guild = $1 order by channel", [guild]);
  assert.deepEqual(rows.map((row) => row.channel), [GAMES]);
});

async function shared() {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "mod1", name: "mod", prefix: "m!" });
  await d.upsertBot({ id: "dice1", name: "dice", prefix: "d!" });
  await d.bind("mod1", GUILD, ALL_CHANNELS);
  await d.bind("dice1", GUILD, [GAMES]);
  return d;
}

test("shared app: a bot in every channel hears each one, a channel made later and its threads, with no parent lookup; nothing in another server", async () => {
  const d = await shared();
  const fake = await new FakeRest().start();
  try {
    fake.handler = (r) => (r.path === `/channels/${LATER_THREAD}` ? { body: { id: LATER_THREAD, type: 11, parent_id: LATER } } : { body: { id: r.path.split("/")[2], type: 0, parent_id: null } });
    const threads = new ThreadMap({ rest: new DiscordRest({ token: "t", baseUrl: fake.url }) });
    assert.deepEqual(heard(await routeMessage(d, APP_USER, message(GENERAL), threads)), ["mod1"]);
    assert.deepEqual(heard(await routeMessage(d, APP_USER, message(GAMES), threads)), ["dice1", "mod1"]);
    assert.deepEqual(heard(await routeMessage(d, APP_USER, message(LATER), threads)), ["mod1"]);
    // A thread: the bot bound to GAMES looks the parent up (it isn't GAMES); the one in every channel didn't need it.
    assert.deepEqual(heard(await routeMessage(d, APP_USER, message(LATER_THREAD), threads)), ["mod1"]);
    assert.deepEqual(fake.requests.map((r) => r.path).filter((p) => p === `/channels/${LATER_THREAD}`).length, 1);
    // Another server: not its.
    assert.deepEqual(await routeMessage(d, APP_USER, message(GENERAL, "hi", { guild_id: OTHER_GUILD }), threads), []);
    // Addressed to the other bot: it hears it as another bot's; a bare mention in GENERAL is its own (the only bot there).
    assert.deepEqual(heard(await routeMessage(d, APP_USER, message(GAMES, "d!roll"), threads)), ["dice1*", "mod1~"]);
    assert.deepEqual(heard(await routeMessage(d, APP_USER, message(GENERAL, `<@${APP_USER}> help`, { mentions: [{ id: APP_USER, username: "camel" }] }), threads)), ["mod1*"]);
  } finally {
    await fake.stop();
  }
  // Without the parent lookup at all: no ThreadMap, still every channel.
  assert.deepEqual(heard(await routeMessage(d, APP_USER, message(LATER_THREAD))), ["mod1"]);
  // Back to some channels: elsewhere is quiet again.
  await d.bind("mod1", GUILD, [GENERAL]);
  assert.deepEqual(await routeMessage(d, APP_USER, message(LATER)), []);
});

test("shared app: reactions and edits in every channel reach a bot that asks for them", async () => {
  const d = await shared();
  await d.setManifest("mod1", { reactions: true, edits: true });
  const reaction = { user_id: "300000000000000001", channel_id: LATER, message_id: snowflake(), guild_id: GUILD, emoji: { id: null, name: "👍" } };
  assert.deepEqual((await routeReaction(d, APP_USER, "add", reaction)).map((e) => e.bot), ["mod1"]);
  assert.deepEqual(await routeReaction(d, APP_USER, "add", { ...reaction, guild_id: OTHER_GUILD }), []);
  const edit = { id: snowflake(), channel_id: LATER, guild_id: GUILD, content: "edited", author: { id: "300000000000000001", username: "ana" }, edited_timestamp: new Date().toISOString() };
  assert.deepEqual((await routeMessageChange(d, APP_USER, "MESSAGE_UPDATE", edit)).map((e) => e.bot), ["mod1"]);
});

test("own app: its bot in every channel hears each one (Discord sends only the channels it can view), and nothing in another server", async () => {
  const d = new MemoryBotDirectory();
  await d.createBot({ id: "pebble1", name: "pebble", app: OWN_APP });
  await d.bind("pebble1", GUILD, ALL_CHANNELS);
  await d.setManifest("pebble1", { reactions: true, members: true });
  const bot = (await d.bot("pebble1"))!;
  for (const channel of [GENERAL, LATER, LATER_THREAD]) assert.deepEqual(heard(await routeAppMessage(d, bot, OWN_USER, message(channel))), ["pebble1"], channel);
  assert.deepEqual(await routeAppMessage(d, bot, OWN_USER, message(GENERAL, "hi", { guild_id: OTHER_GUILD })), []);
  const reaction = { user_id: "300000000000000001", channel_id: LATER, message_id: snowflake(), guild_id: GUILD, emoji: { id: null, name: "👍" } };
  assert.equal((await routeAppReaction(d, bot, OWN_USER, "add", reaction)).length, 1);
  // In the server: its member events too (as with any channel there).
  assert.equal((await routeAppMember(d, bot, OWN_USER, "join", { guild_id: GUILD, user: { id: "300000000000000002", username: "bo" } })).length, 1);
  assert.equal((await routeAppMember(d, bot, OWN_USER, "join", { guild_id: OTHER_GUILD, user: { id: "300000000000000002", username: "bo" } })).length, 0);
});

test("host: a bot in every channel posts in any channel or thread of that server, and in no other server's", async () => {
  const fake = await new FakeRest().start();
  try {
    const channels = new Map([
      [GENERAL, { id: GENERAL, type: 0, guild_id: GUILD, name: "general" }],
      [LATER, { id: LATER, type: 0, guild_id: GUILD, name: "later" }],
      [LATER_THREAD, { id: LATER_THREAD, type: 11, guild_id: GUILD, parent_id: LATER, name: "a thread" }],
      ["200000000000000099", { id: "200000000000000099", type: 0, guild_id: OTHER_GUILD, name: "theirs" }],
    ]);
    fake.handler = (req) => {
      const m = /^\/channels\/(\d+)(\/messages)?$/.exec(req.path.split("?")[0]!);
      if (m && req.method === "GET" && !m[2]) return channels.has(m[1]!) ? { body: channels.get(m[1]!) } : { status: 404, body: { code: 10003, message: "Unknown Channel" } };
      if (m && req.method === "POST" && m[2]) return { body: { id: fake.nextId(), channel_id: m[1] } };
      return undefined;
    };
    const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
    const directory = new MemoryBotDirectory();
    await directory.upsertBot({ id: "mod1", name: "mod" });
    await directory.bind("mod1", GUILD, ALL_CHANNELS);
    const host = new DiscordBotHost({
      rest, applicationId: "500000000000000001", directory, limiter: new SendLimiter({ limit: 1000 }), maxActionsPerEvent: 100, capabilities: { channels: true },
      createLimiter: createLimiter(), threads: new ThreadMap({ rest }),
      event: { kind: "schedule", bot: "mod1", guild: null, channel: null, user: null, at: Date.now(), schedule: { name: "daily" } } as never,
    });
    await host.send(GENERAL, "morning");
    await host.send(LATER_THREAD, "in the thread");
    await host.editThread(LATER_THREAD, { archived: true });
    await assert.rejects(host.send("200000000000000099", "hi"), (e: unknown) => e instanceof HostError && /only use the channels it is added to/.test(e.message));
    // A channel hidden from the app, or a lookup Discord didn't answer, is said as that, never as "isn't added".
    const HIDDEN = "200000000000000098", BUSY = "200000000000000097";
    const handler = fake.handler;
    fake.handler = (req) => req.path === `/channels/${HIDDEN}` ? { status: 403, body: { code: 50001, message: "Missing Access" } }
      : req.path === `/channels/${BUSY}` ? { status: 502, body: { message: "Bad Gateway" } } : handler(req);
    await assert.rejects(host.send(HIDDEN, "hi"), (e: unknown) => e instanceof HostError && /hidden from the bot's app: its role needs View Channel there/.test(e.message));
    await assert.rejects(host.send(BUSY, "hi"), (e: unknown) => !(e instanceof HostError) && /502/.test((e as Error).message));
    assert.equal(fake.find("POST", `/channels/${GENERAL}/messages`).length, 1);
    assert.equal(fake.find("POST", `/channels/${LATER_THREAD}/messages`).length, 1);
    assert.equal(fake.find("POST", "/channels/200000000000000099/messages").length, 0);
  } finally {
    await fake.stop();
  }
});

/** A fake camel bots for `/camel`: ana's mod, in every channel of GUILD once added so. */
function channelBots() {
  const calls: string[] = [];
  let all = false;
  const bots: ChannelBots = {
    owned: async () => [{ id: "mod1", name: "mod", app: null }],
    async add(user, bot, guild, channel) { calls.push(`add ${bot} ${guild} ${channel}`); if (channel === ALL_CHANNELS) all = true; },
    inChannel: async () => (all ? [{ id: "mod1", name: "mod", app: null, all: true as const }] : []),
    async remove(bot, guild, channel) { calls.push(`remove ${bot} ${guild} ${channel}`); all = false; return []; },
    permissions: async () => 0n, serverPermissions: async () => 0n,
    appInstallUrl: () => "https://discord.com/oauth2/authorize", sharedAppId: "500000000000000001", publicUrl: "https://bots.test",
  };
  return { bots, calls };
}

const MANAGE_CHANNELS = String(1n << 4n);
const MANAGE_GUILD = String(1n << 5n);

function interaction(sub: string, options: Array<{ name: string; type: number; value: string | boolean }>, permissions: string): RawInteraction {
  return {
    id: snowflake(), application_id: "500000000000000001", type: InteractionType.APPLICATION_COMMAND, token: `tok-${snowflake()}`,
    guild_id: GUILD, member: { user: { id: "300000000000000001", username: "ana", global_name: "Ana" }, permissions }, channel_id: GENERAL,
    data: { name: CAMEL, type: 1, options: [{ name: sub, type: OptionType.SUB_COMMAND, options }] },
  } as RawInteraction;
}

test("/camel add all_channels: Manage Server only, says what it reads; /camel remove of it takes it out of the server, for Manage Server only", async () => {
  const { bots, calls } = channelBots();
  const fake = await new FakeRest().start();
  try {
    const handle = createCamelHandler({ subcommands: [addCommand(bots), removeCommand(bots)], rest: new DiscordRest({ token: "t", baseUrl: fake.url }) });
    const run = async (sub: string, permissions: string, all = true) => {
      const options = [{ name: "bot", type: OptionType.STRING, value: "mod1" }, ...(all && sub === "add" ? [{ name: "all_channels", type: OptionType.BOOLEAN, value: true }] : [])];
      const response = await handle(interaction(sub, options, permissions));
      return ((await response!.json()) as { data: { content: string } }).data.content;
    };
    assert.equal(await run("add", MANAGE_CHANNELS), "You need Manage Server to add a bot to every channel.");
    assert.deepEqual(calls, []);
    assert.match(await run("add", MANAGE_GUILD), /^mod hears every channel in this server now, new ones too: it reads every message it can see, and its AI uses its owner’s shared free AI, then their credits/);
    assert.deepEqual(calls, [`add mod1 ${GUILD} all`]);
    // Manage Channels can't undo it here (it can't leave one channel alone).
    assert.match(await run("remove", MANAGE_CHANNELS), /hears every channel in this server, so it can't leave this one alone/);
    assert.equal(calls.length, 1);
    assert.match(await run("remove", MANAGE_GUILD), /heard every channel in this server; it's out of the server now\. camelBot stays/);
    assert.deepEqual(calls.at(-1), `remove mod1 ${GUILD} all`);
    // Without the option, as before: this channel.
    await run("add", MANAGE_CHANNELS, false);
    assert.deepEqual(calls.at(-1), `add mod1 ${GUILD} ${GENERAL}`);
  } finally {
    await fake.stop();
  }
});
