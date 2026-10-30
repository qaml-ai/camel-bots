// Webhook personas (src/discord/personas.ts): in a server with two or more camel bots on the shared app, a bot's
// channel messages go through a webhook of the app's under its own name and picture. A server with one camel bot is
// unchanged. The webhook is made once per channel and reused, made again when deleted, refused without Manage Webhooks
// (sent as the app, said once in the bot's logs), used for threads with thread_id, edited and deleted through itself,
// and its messages are the bot's in discord_sent, so replies to them route to it. Over Postgres, Discord faked at its
// HTTP boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent } from "../src/types.ts";
import { DiscordBotHost, SendLimiter, pingLimiter } from "../src/discord/host.ts";
import { routeMessage } from "../src/discord/messages.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { Personas, PERSONA_LIMITS } from "../src/discord/personas.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { LocalTokenVault } from "../src/discord/vault.ts";
import { crowdWarnings } from "../src/api/bots.ts";
import { TurnStream } from "../src/app/stream.ts";
import { FakeRest, snowflake, type RecordedRequest } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
after(() => pg?.close());

const APP = "500000000000000001";
const CROWDED = "100000000000000001";
const ALONE = "100000000000000002";
const GENERAL = "200000000000000001";
const LOUNGE = "200000000000000002";
const THREAD = "200000000000000003";
const SOLO = "200000000000000004";
const LOCKED = "200000000000000005";
const PING_LOCKED = "200000000000000006";
const ANA = "300000000000000001";

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 1000, maxRetries: 0 });
const vault = new LocalTokenVault(Buffer.alloc(32, 7));

/** The fake Discord's webhooks, by id, with their channel. */
const webhooks = new Map<string, { channel: string; token: string }>();
/** Channels where the app lacks Manage Webhooks. */
let locked: Set<string>;

beforeEach(() => {
  fake.requests.length = 0;
  locked = new Set([LOCKED]);
  fake.handler = (req: RecordedRequest) => {
    const path = req.path.split("?")[0]!;
    if (req.method === "GET" && path === `/guilds/${CROWDED}/roles`) return { body: [
      { id: "400000000000000001", name: "Staff", mentionable: true },
      { id: "400000000000000002", name: "Alerts", mentionable: true, managed: true },
      { id: "400000000000000003", name: "Quiet", mentionable: false },
      { id: CROWDED, name: "@everyone", mentionable: true },
    ] };
    let m = /^\/channels\/(\d+)\/webhooks$/.exec(path);
    if (m) {
      if (locked.has(m[1]!)) return { status: 403, body: { code: 50013, message: "Missing Permissions" } };
      if (req.method === "GET") return { body: [...webhooks].filter(([, hook]) => hook.channel === m![1]).map(([id, hook]) => ({ id, token: hook.token, application_id: APP })) };
      const id = fake.nextId();
      webhooks.set(id, { channel: m[1]!, token: `tok-${id}` });
      return { body: { id, token: `tok-${id}`, application_id: APP } };
    }
    m = /^\/webhooks\/(\d+)\/([^/]+)(\/messages\/\d+)?$/.exec(path);
    if (m) {
      const hook = webhooks.get(m[1]!);
      if (!hook || hook.token !== m[2]) return { status: 404, body: { code: 10015, message: "Unknown Webhook" } };
      if (req.method === "DELETE") return { status: 204 };
      return { body: { id: req.method === "PATCH" ? m[3]!.split("/")[2] : fake.nextId(), webhook_id: m[1] } };
    }
    if (req.method === "GET" && path === `/channels/${THREAD}`) return { body: { id: THREAD, type: 11, parent_id: GENERAL, guild_id: CROWDED } };
    if (req.method === "GET" && /^\/channels\/\d+$/.test(path)) return { body: { id: path.split("/")[2], type: 0, guild_id: CROWDED } };
    return undefined;
  };
});

const directory = pg ? new PgBotDirectory(pg.db) : (null as never);
const personas = pg ? new Personas({ db: pg.db, rest, applicationId: APP, vault, publicUrl: "https://bots.example", threads: new ThreadMap({ rest }) }) : (null as never);

if (pg) {
  for (const [id, name] of [["b000000000000a001", "pippy"], ["b000000000000a002", "grumble"], ["b000000000000a003", "solo"]] as const) await directory.upsertBot({ id, name });
  await directory.bind("b000000000000a001", CROWDED, [GENERAL, LOUNGE, LOCKED, PING_LOCKED]);
  await directory.bind("b000000000000a002", CROWDED, [GENERAL]);
  await directory.bind("b000000000000a003", ALONE, [SOLO]);
  await pg.db.query("insert into users (id, name) values ('u1', 'Ana')");
  await pg.db.query("insert into app_bots (bot, owner) values ($1, 'u1')", ["b000000000000a001"]);
  await pg.db.query("insert into bot_profiles (bot, display_name, avatar, avatar_type, avatar_hash, set_by) values ($1, 'Pippy the Parrot', '\\x00', 'image/png', $2, 'u1')", ["b000000000000a001", "a".repeat(32)]);
}
const PIPPY = "b000000000000a001";
const GRUMBLE = "b000000000000a002";

const messageEvent = (bot: string, guild: string, channel: string, fields: Partial<MessageEvent> = {}): MessageEvent => ({
  kind: "message", bot, guild, channel, user: { id: ANA, name: "Ana" }, at: Date.now(), message: { id: snowflake(), content: "hi", mentionsBot: true }, ...fields,
});
const host = (event: MessageEvent, logs: Array<{ message: string; level?: string }> = []) => new DiscordBotHost({
  rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event, maxActionsPerEvent: 100, threads: new ThreadMap({ rest }), personas,
  log: (message, level) => logs.push({ message, ...(level ? { level } : {}) }),
});
const executes = () => fake.requests.filter((r) => r.method === "POST" && r.path.startsWith("/webhooks/"));
const creates = () => fake.find("POST", /^\/channels\/\d+\/webhooks$/);
const sent = async (channel: string, message: string) => (await pg!.db.query("select bot, webhook, nonce from discord_sent where channel = $1 and message = $2", [channel, message])).rows[0];

test("a server with one camel bot: its messages are the app's, as before, and no webhook is made", { skip }, async () => {
  const { id } = await host(messageEvent("b000000000000a003", ALONE, SOLO)).send(SOLO, "hello");
  assert.equal(fake.find("POST", `/channels/${SOLO}/messages`).length, 1);
  assert.equal(creates().length + executes().length + fake.find("GET", /webhooks/).length, 0);
  assert.deepEqual(await sent(SOLO, id), { bot: "b000000000000a003", webhook: null, nonce: null });
  assert.equal(PERSONA_LIMITS.bots, 2);
});

test("two camel bots: a send goes through the channel's webhook under the bot's look; the webhook is made once and reused", { skip }, async () => {
  const first = await host(messageEvent(PIPPY, CROWDED, GENERAL)).send(GENERAL, "squawk");
  const second = await host(messageEvent(GRUMBLE, CROWDED, GENERAL)).send(GENERAL, { content: "hmph", components: [{ type: "row", components: [{ type: "button", style: "primary", label: "Go", customId: "go" }] }] });
  assert.equal(creates().length, 1, "one webhook for the channel, shared");
  assert.equal(fake.find("POST", `/channels/${GENERAL}/messages`).length, 0);
  const [a, b] = executes();
  assert.match(a!.path, /\?wait=true&with_components=true$/);
  assert.equal(a!.headers.authorization, undefined);
  assert.deepEqual([a!.body.username, a!.body.avatar_url, a!.body.content], ["Pippy the Parrot", `https://bots.example/bot-pictures/${PIPPY}/${"a".repeat(32)}`, "squawk"]);
  // No look: its own name, camel's picture. Buttons go through as the app's own webhook may carry them.
  assert.deepEqual([b!.body.username, b!.body.avatar_url], ["grumble", "https://bots.example/apple-touch-icon.png"]);
  assert.match(b!.body.components[0].components[0].custom_id, new RegExp(`${GRUMBLE}:go$`));
  assert.equal((await sent(GENERAL, first.id)).bot, PIPPY);
  assert.equal((await sent(GENERAL, second.id)).bot, GRUMBLE);
  // The token is sealed at rest.
  const { rows: [row] } = await pg!.db.query("select webhook, token from discord_webhooks where channel = $1", [GENERAL]);
  assert.ok(row.token.startsWith("aes:") && !row.token.includes("tok-"));
});

test("persona sends, replies and edits keep only explicit pingRoles, regardless of manifest pings", { skip }, async () => {
  const role = "400000000000000001", other = "400000000000000002";
  const event = messageEvent(PIPPY, CROWDED, GENERAL);
  const content = `<@&${role}> <@&${other}> @everyone @here`;
  for (const capabilities of [{}, { mentionRoles: true, mentionEveryone: true }]) {
    fake.requests.length = 0;
    const h = new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }),
      event, personas, capabilities, pingLimiter: pingLimiter() });
    await h.send(GENERAL, content);
    assert.equal(fake.find("GET", `/guilds/${CROWDED}/roles`).length, 0, "no role read without pingRoles");
    const { id } = await h.send(GENERAL, { content, pingRoles: [role, role] });
    await h.reply(event, { content, pingRoles: [role] });
    await h.edit(GENERAL, id, { content, pingRoles: [other] });
    await h.edit(GENERAL, id, content);
    assert.equal(fake.find("GET", `/guilds/${CROWDED}/roles`).length, 1, "one roles read for the event");
    assert.deepEqual(executes().map(r => r.body.allowed_mentions), [
      { parse: ["users"], replied_user: true },
      { parse: ["users"], replied_user: true, roles: [role] },
      { parse: ["users"], replied_user: true, roles: [role] },
    ]);
    assert.deepEqual(fake.find("PATCH", /^\/webhooks\//).map(r => r.body.allowed_mentions), [
      { parse: ["users"], replied_user: true, roles: [other] },
      { parse: ["users"], replied_user: true },
    ]);
  }
});

test("persona pings keep only mentionable roles of this server, never @everyone's id", { skip }, async () => {
  const role = "400000000000000001", managed = "400000000000000002", quiet = "400000000000000003", unknown = "400000000000000099";
  const event = messageEvent(PIPPY, CROWDED, GENERAL), logs: Array<{ message: string; level?: string }> = [];
  const h = host(event, logs);
  const message = { content: [role, managed, quiet, unknown, CROWDED].map(id => `<@&${id}>`).join(" "), pingRoles: [role, managed, quiet, unknown, CROWDED] };
  await h.send(GENERAL, message);
  await h.reply(event, message);
  await h.send(GENERAL, { content: "no allowed roles", pingRoles: [quiet, unknown, CROWDED] });
  assert.deepEqual(executes().map(r => r.body.allowed_mentions.roles), [[role, managed], [role, managed], undefined]);
  assert.equal(fake.find("GET", `/guilds/${CROWDED}/roles`).length, 1);
  assert.ok(logs.every(line => line.level === "warn"));
  for (const line of logs) {
    assert.ok(line.message.includes(`${quiet}: not mentionable`));
    assert.ok(line.message.includes(`${unknown}: not a role of this server`));
    assert.ok(line.message.includes(`${CROWDED}: not mentionable (@everyone)`));
  }
});

test("a failed role read removes every persona role ping and is cached for the event", { skip }, async () => {
  const previous = fake.handler;
  fake.handler = req => req.method === "GET" && req.path === `/guilds/${CROWDED}/roles`
    ? { status: 503, body: { message: "Unavailable" } } : previous(req);
  const event = messageEvent(PIPPY, CROWDED, GENERAL), logs: Array<{ message: string; level?: string }> = [];
  const h = host(event, logs), role = "400000000000000001";
  await h.send(GENERAL, { content: `<@&${role}>`, pingRoles: [role] });
  await h.reply(event, { content: `<@&${role}>`, pingRoles: [role] });
  assert.deepEqual(executes().map(r => r.body.allowed_mentions), [
    { parse: ["users"], replied_user: true }, { parse: ["users"], replied_user: true },
  ]);
  assert.equal(fake.find("GET", `/guilds/${CROWDED}/roles`).length, 1);
  assert.equal(logs.length, 2);
  assert.ok(logs.every(line => line.level === "warn" && line.message.includes(role) && line.message.includes("could not read")));
});

test("a refused persona send falls back to the app's mention policy", { skip }, async () => {
  const role = "400000000000000001";
  locked.add(PING_LOCKED);
  for (const capabilities of [{}, { mentionRoles: true }]) {
    const event = messageEvent(PIPPY, CROWDED, PING_LOCKED);
    const h = new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event, personas, capabilities });
    await h.send(PING_LOCKED, { content: `<@&${role}>`, pingRoles: [role] });
    assert.deepEqual(fake.find("POST", `/channels/${PING_LOCKED}/messages`).at(-1)!.body.allowed_mentions, capabilities.mentionRoles
      ? { parse: ["users", "roles"], replied_user: true }
      : { parse: ["users"], replied_user: true, roles: [role] });
  }
});

test("a reply to a persona's message routes to that bot; its reply is a linked line, not a Discord reply", { skip }, async () => {
  const { id } = await host(messageEvent(PIPPY, CROWDED, GENERAL)).send(GENERAL, "who wants a cracker?");
  const events = await routeMessage(directory, APP, {
    id: snowflake(), channel_id: GENERAL, guild_id: CROWDED, content: "me!", author: { id: ANA, username: "ana" }, message_reference: { message_id: id, channel_id: GENERAL },
  } as never);
  assert.deepEqual(events.map((e) => [e.bot, e.message.mentionsBot, e.message.forOtherBot ?? false]).sort(), [[PIPPY, true, false], [GRUMBLE, false, true]].sort());
  // Pippy answers it.
  const asked = messageEvent(PIPPY, CROWDED, GENERAL);
  fake.requests.length = 0;
  await host(asked).reply(asked, "here you go");
  const [reply] = executes();
  assert.equal(reply!.body.message_reference, undefined);
  assert.equal(reply!.body.content, `-# ↪ [replying to](https://discord.com/channels/${CROWDED}/${GENERAL}/${asked.message.id}) <@${ANA}>\nhere you go`);
  // A layout message has no text to put a line in: it goes as it is.
  const layout = messageEvent(PIPPY, CROWDED, GENERAL);
  await host(layout).reply(layout, { layout: [{ type: "text", content: "fancy" }] } as never);
  assert.equal(executes()[1]!.body.content, undefined);
});

test("a retried handler's persona message is found, not posted again (Discord enforces nonces only on the app's own)", { skip }, async () => {
  const event = messageEvent(PIPPY, CROWDED, GENERAL, { delivery: "d-1" } as never);
  const first = await host(event).send(GENERAL, "once");
  const again = await host(event).send(GENERAL, "once");
  assert.equal(again.id, first.id);
  assert.equal(executes().length, 1);
  assert.ok((await sent(GENERAL, first.id)).nonce);
});

test("edits and deletes of a persona's message go through its webhook", { skip }, async () => {
  const event = messageEvent(PIPPY, CROWDED, GENERAL);
  const { id } = await host(event).send(GENERAL, "draft");
  const hook = (await sent(GENERAL, id)).webhook;
  await host(event).edit(GENERAL, id, "final");
  await host(event).delete(GENERAL, id);
  const token = webhooks.get(hook)!.token;
  assert.equal(fake.find("PATCH", `/webhooks/${hook}/${token}/messages/${id}?with_components=true`).length, 1);
  assert.equal(fake.find("DELETE", `/webhooks/${hook}/${token}/messages/${id}`).length, 1);
  assert.equal(fake.find("PATCH", new RegExp(`^/channels/`)).length + fake.find("DELETE", new RegExp(`^/channels/`)).length, 0);
});

test("a webhook deleted in Discord is forgotten and made again; one of the app's already there is reused", { skip }, async () => {
  const one = await host(messageEvent(PIPPY, CROWDED, LOUNGE)).send(LOUNGE, "one");
  const deleted = (await sent(LOUNGE, one.id)).webhook;
  webhooks.delete(deleted);
  fake.requests.length = 0;
  const { id } = await host(messageEvent(PIPPY, CROWDED, LOUNGE)).send(LOUNGE, "two");
  assert.equal(creates().length, 1);
  assert.equal(executes().length, 2, "Unknown Webhook once (not tried again as an interaction's is), then the new one");
  assert.equal(fake.find("POST", `/channels/${LOUNGE}/messages`).length, 0);
  assert.notEqual((await sent(LOUNGE, id)).webhook, deleted);
  // Our row lost (another node's race, a restore): the app's webhook in the channel is found, not a 16th made.
  await pg!.db.query("delete from discord_webhooks where channel = $1", [LOUNGE]);
  fake.requests.length = 0;
  await host(messageEvent(PIPPY, CROWDED, LOUNGE)).send(LOUNGE, "three");
  assert.equal(creates().length, 0);
  assert.equal(executes().length, 1);
});

test("without Manage Webhooks: sent as the app, the bot's logs told once, not asked again until it may have changed", { skip }, async () => {
  const logs: Array<{ message: string; level?: string }> = [];
  const { id } = await host(messageEvent(PIPPY, CROWDED, LOCKED), logs).send(LOCKED, "one");
  await host(messageEvent(PIPPY, CROWDED, LOCKED), logs).send(LOCKED, "two");
  assert.equal(fake.find("POST", `/channels/${LOCKED}/messages`).length, 2);
  assert.equal(fake.find("GET", `/channels/${LOCKED}/webhooks`).length, 1, "the refusal is remembered");
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.level, "warn");
  assert.match(logs[0]!.message, /Pippy the Parrot's messages show under its own name, but in <#200000000000000005> they show as camel for now: camel doesn't have Manage Webhooks there\. Grant it .*https:\/\/discord\.com\/oauth2\/authorize\?client_id=500000000000000001.*guild_id=100000000000000001/);
  // Its grant link asks for every camel bot's permissions there, Manage Webhooks among them.
  assert.ok(BigInt(new URL(logs[0]!.message.match(/https:\S+/)![0]).searchParams.get("permissions")!) & (1n << 29n));
  assert.equal((await sent(LOCKED, id)).webhook, null);
  // camel's roles change there (the gateway): tried again on the next message.
  locked.delete(LOCKED);
  await directory.rolesChanged(CROWDED, null);
  await host(messageEvent(PIPPY, CROWDED, LOCKED), logs).send(LOCKED, "three");
  assert.equal(executes().length, 1);
});

test("a thread's messages go through its parent channel's webhook, with thread_id", { skip }, async () => {
  const event = messageEvent(PIPPY, CROWDED, THREAD);
  const { id } = await host(event).send(THREAD, "in a thread");
  const [execute] = executes();
  assert.match(execute!.path, new RegExp(`thread_id=${THREAD}`));
  const { rows } = await pg!.db.query("select channel, webhook from discord_webhooks where channel = any($1)", [[GENERAL, THREAD]]);
  assert.deepEqual(rows.map((row) => row.channel), [GENERAL]);
  assert.ok(execute!.path.startsWith(`/webhooks/${rows[0].webhook}/`));
  assert.equal((await sent(THREAD, id)).bot, PIPPY);
  await host(event).edit(THREAD, id, "edited");
  assert.match(fake.find("PATCH", /^\/webhooks\//)[0]!.path, new RegExp(`thread_id=${THREAD}`));
});

test("an agent's streamed answer posts and edits as the bot's persona, its reply line kept on every edit", { skip }, async () => {
  const replyTo = snowflake();
  const stream = new TurnStream({
    bot: PIPPY, rest, directory, state: { target: { kind: "reply", channel: GENERAL, replyTo }, messages: [] }, save: async () => {},
    personas: { sends: personas, guild: CROWDED, replyLine: "-# ↪ line" },
  });
  stream.show("Hel");
  await stream.finish("Hello there");
  const [post] = executes();
  assert.equal(post!.body.username, "Pippy the Parrot");
  const edits = fake.find("PATCH", /^\/webhooks\//);
  for (const edit of edits) assert.ok(edit.body.content.startsWith("-# ↪ line\n"));
  assert.equal(fake.find("POST", `/channels/${GENERAL}/messages`).length, 0);
  assert.equal(stream.messages.length, 1);
});

test("hearBots: a persona's answer to a bot's message carries the chain on, and the other bot hears it as that bot's", { skip }, async () => {
  // Pippy answers a message grumble wrote (depth 1): its answer, through the webhook, is depth 2.
  const fromGrumble = messageEvent(PIPPY, CROWDED, GENERAL, { message: { id: snowflake(), content: "hi pippy", mentionsBot: true, fromBot: { camelBot: GRUMBLE, webhook: true, depth: 1 } } });
  const { id } = await host(fromGrumble).reply(fromGrumble, "hello grumble");
  assert.deepEqual(await directory.sent(GENERAL, id!), { bot: PIPPY, depth: 2 });
  const hook = (await sent(GENERAL, id!)).webhook as string;
  assert.equal(await directory.camelSender(hook), true);
  assert.equal(await directory.camelSender("123456789012345678"), false);
  // As the app (a server with one camel bot), a person's message's answer is depth 1 (stored as null).
  const solo = messageEvent("b000000000000a003", ALONE, SOLO);
  const { id: soloId } = await host(solo).send(SOLO, "hello");
  assert.deepEqual(await directory.sent(SOLO, soloId), { bot: "b000000000000a003", depth: 1 });
  // Grumble hears pippy's webhook message once it has hearBots, attributed to pippy.
  const raw = { id: id!, channel_id: GENERAL, guild_id: CROWDED, content: "hello grumble", webhook_id: hook, author: { id: hook, username: "Pippy the Parrot", bot: true } } as never;
  assert.deepEqual(await routeMessage(directory, APP, raw), []);
  await directory.setManifest(GRUMBLE, { hearBots: "camel" });
  try {
    const events = await routeMessage(directory, APP, raw);
    assert.deepEqual(events.map((e) => [e.bot, e.message.fromBot]), [[GRUMBLE, { camelBot: PIPPY, webhook: true, depth: 2 }]]);
  } finally {
    await directory.setManifest(GRUMBLE, null);
  }
});

test("draft-lint: a chat handler in a channel shared with another camel bot is warned unless it reads forOtherBot or mentionsBot", () => {
  const chat = { "bot.ts": "export default { async message(event, ctx) { await ctx.reply('hi'); } }" };
  assert.equal(crowdWarnings(["message"], chat, []).length, 0, "alone in its channels");
  assert.equal(crowdWarnings(["command"], chat, ["grumble"]).length, 0, "no message handler");
  assert.match(crowdWarnings(["message"], chat, ["grumble"])[0]!, /shares a channel with grumble .* Start it with `if \(event\.message\.forOtherBot\) return;`, unless it should see every message \(moderation, logging\)/);
  assert.equal(crowdWarnings(["message"], { "bot.ts": "if (event.message.forOtherBot) return;" }, ["grumble"]).length, 0);
  assert.equal(crowdWarnings(["message"], { "bot.ts": "if (!event.message.mentionsBot) return;" }, ["grumble"]).length, 0);
  assert.equal(crowdWarnings(["message"], { ...chat, "NOTES.md": "forOtherBot" }, ["grumble"]).length, 1, "notes don't count");
});
