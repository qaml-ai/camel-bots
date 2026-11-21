// Who a bot's messages ping (src/discord/host.ts `#pings`): users, explicit pingRoles, or the manifest's roles
// (`mentionRoles`) and @everyone and @here (`mentionEveryone`), the latter at most MANAGE_LIMITS.everyonePingsPerHour
// messages per channel, the rest sent without that ping and said in the bot's logs. Discord faked at its HTTP boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, CommandEvent, InteractionEvent, MessageEvent } from "../src/types.ts";
import { Permissions } from "../src/discord/api.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, SendLimiter, pingLimiter, type DiscordHostOptions } from "../src/discord/host.ts";
import { BOT_PERMISSIONS, botPermissions, permissionNames } from "../src/discord/install.ts";
import { MANAGE_LIMITS } from "../src/discord/manage.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const BOUND = "200000000000000001";
const OTHER = "200000000000000002";
const ANA = "300000000000000001";
const STAFF = "400000000000000001";

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
beforeEach(() => { fake.requests.length = 0; });

const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "news1", name: "news" });
await directory.recordChoice("news1", ANA, Date.now());
await directory.bind("news1", GUILD, [BOUND, OTHER]);

const messageEvent = (fields: Partial<MessageEvent> = {}): MessageEvent => ({
  kind: "message", bot: "news1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "!announce", mentionsBot: true }, ...fields,
});
const host = (capabilities: NonNullable<DiscordHostOptions["capabilities"]>, options: { pings?: SendLimiter; logs?: string[]; event?: BotEvent } = {}) =>
  new DiscordBotHost({
    rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event: options.event ?? messageEvent(), maxActionsPerEvent: 100,
    capabilities, pingLimiter: options.pings ?? pingLimiter(), ...(options.logs ? { log: (message: string) => options.logs!.push(message) } : {}),
  });
const sent = () => fake.requests.filter((r) => r.method === "POST" && /\/messages$/.test(r.path)).map((r) => r.body.allowed_mentions.parse);
const ANNOUNCE = `@everyone the server is moving, <@&${STAFF}> read this`;

test("without an opt-in a bot pings users only: @everyone, @here and roles show as text", async () => {
  const h = host({});
  await h.send(BOUND, ANNOUNCE);
  await h.send(BOUND, { layout: [{ type: "text", content: "@here look" }] });
  await h.reply(messageEvent(), ANNOUNCE);
  assert.deepEqual(sent(), [["users"], ["users"], ["users"]]);
});

test("mentionRoles pings the roles a message names; mentionEveryone pings @everyone and @here, in sends, replies and layouts", async () => {
  await host({ mentionRoles: true }).send(BOUND, ANNOUNCE);
  const everyone = host({ mentionEveryone: true });
  await everyone.send(BOUND, "@here standup in 5");
  await everyone.reply(messageEvent(), ANNOUNCE);
  await everyone.send(OTHER, { layout: [{ type: "text", content: "@everyone patch notes" }] });
  await host({ mentionEveryone: true, mentionRoles: true }).send(BOUND, ANNOUNCE);
  assert.deepEqual(sent(), [["users", "roles"], ["users", "everyone"], ["users", "everyone"], ["users", "everyone"], ["users", "roles", "everyone"]]);
});

test("past its pings per channel an hour, a message goes without the @everyone ping, said in the logs; other channels and plain messages are unaffected", async () => {
  const pings = pingLimiter(), logs: string[] = [];
  const h = host({ mentionEveryone: true }, { pings, logs });
  for (let n = 0; n < 10; n++) await h.send(BOUND, "no ping here");
  for (let n = 0; n < MANAGE_LIMITS.everyonePingsPerHour; n++) await h.send(BOUND, `@everyone update ${n}`);
  await h.send(BOUND, "@everyone one too many");
  await host({ mentionEveryone: true }, { pings }).send(OTHER, "@everyone elsewhere");
  const parses = sent();
  assert.equal(parses.filter((parse) => parse.includes("everyone")).length, MANAGE_LIMITS.everyonePingsPerHour + 1);
  assert.deepEqual(parses.at(-2), ["users"], "the one past the limit is sent, without the ping");
  assert.deepEqual(parses.at(-1), ["users", "everyone"], "another channel has its own count");
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, new RegExp(`channel ${BOUND} went without its @everyone/@here ping: a bot pings everyone in ${MANAGE_LIMITS.everyonePingsPerHour} messages per channel an hour`));
});

test("mentionEveryone asks its servers for Mention Everyone; mentionRoles asks nothing", () => {
  assert.equal(botPermissions({ mentionEveryone: true }), BOT_PERMISSIONS | Permissions.MENTION_EVERYONE);
  assert.deepEqual(permissionNames(botPermissions({ mentionEveryone: true })), ["Mention Everyone"]);
  assert.equal(botPermissions({ mentionRoles: true } as Parameters<typeof botPermissions>[0]), BOT_PERMISSIONS);
});

test("pingRoles works without a manifest flag for sends, replies and layouts; mentionRoles keeps all-role parsing", async () => {
  for (const capabilities of [{}, { mentionRoles: true }]) {
    fake.requests.length = 0;
    const event = messageEvent(), h = host(capabilities, { event });
    const message = { content: `${ANNOUNCE} <@&400000000000000002>`, pingRoles: [STAFF, STAFF] };
    await h.send(BOUND, message);
    await h.reply(event, message);
    await h.send(BOUND, { layout: [{ type: "text", content: message.content }], pingRoles: [STAFF] });
    await h.send(BOUND, { content: ANNOUNCE, pingRoles: [] });
    const mentions = fake.find("POST", /\/messages$/).map(r => r.body.allowed_mentions);
    const expected = capabilities.mentionRoles
      ? { parse: ["users", "roles"], replied_user: true }
      : { parse: ["users"], replied_user: true, roles: [STAFF] };
    assert.deepEqual(mentions.slice(0, 3), [expected, expected, expected]);
    assert.deepEqual(mentions[3], capabilities.mentionRoles ? expected : { ...expected, roles: [] });
  }
  await assert.rejects(host({ mentionRoles: true }).send(BOUND, { content: "x", pingRoles: ["invalid"] }), /invalid message: pingRoles must contain Discord role ids/);
});

test("app sends and replies never pass the server's @everyone role id", async () => {
  const logs: string[] = [], event = messageEvent(), h = host({}, { event, logs });
  const message = { content: `<@&${GUILD}> <@&${STAFF}>`, pingRoles: [GUILD, STAFF] };
  await h.send(BOUND, message);
  await h.reply(event, message);
  await h.send(BOUND, { content: `<@&${GUILD}>`, pingRoles: [GUILD] });
  const command: CommandEvent = { ...event, kind: "command", name: "alert", options: {}, interaction: { id: snowflake(), token: "tok" } };
  await host({}, { event: command, logs }).reply(command, message);
  assert.deepEqual(fake.requests.filter(r => r.body?.allowed_mentions).map(r => r.body.allowed_mentions.roles), [[STAFF], [STAFF], undefined, [STAFF]]);
  assert.equal(fake.find("GET", `/guilds/${GUILD}/roles`).length, 0, "app sends rely on Discord's mentionability check");
  assert.equal(logs.length, 4);
  assert.ok(logs.every(line => line.includes(`${GUILD}: not mentionable (@everyone)`)));
});

test("command replies, follow-ups, component replies and edits carry pingRoles", async () => {
  const base = { bot: "news1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now() };
  const command: CommandEvent = { ...base, kind: "command", name: "alert", options: {}, interaction: { id: snowflake(), token: "tok" } };
  const component: InteractionEvent = { ...base, kind: "interaction", customId: "alert", message: { id: snowflake() }, interaction: { id: snowflake(), token: "tok" } };
  const modal: InteractionEvent = { ...base, kind: "interaction", customId: "form", interaction: { id: snowflake(), token: "tok" } };
  for (const capabilities of [{}, { mentionRoles: true, mentionEveryone: true }]) {
    fake.requests.length = 0;
    const message = { content: `<@&${STAFF}>`, pingRoles: [STAFF] };
    const h = host(capabilities, { event: command });
    await h.reply(command, message); // Replaces the deferred original.
    await h.reply(command, message); // Follow-up.
    await h.send(BOUND, { ...message, ephemeral: true }); // Private follow-up through reply.
    const click = host(capabilities, { event: component });
    await click.reply(component, message);
    await click.edit(BOUND, component.message!.id, message);
    await host(capabilities, { event: modal }).reply(modal, message);
    const requests = fake.requests.filter(r => r.body?.allowed_mentions);
    assert.equal(requests.length, 6);
    for (const request of requests) assert.deepEqual(request.body.allowed_mentions, capabilities.mentionRoles
      ? { parse: ["users", "roles"], replied_user: true }
      : { parse: ["users"], replied_user: true, roles: [STAFF] });
  }
});

test("edits keep pingRoles valid without spending everyone pings; existing edits stay users-only", async () => {
  for (const capabilities of [{ mentionEveryone: true }, { mentionEveryone: true, mentionRoles: true }]) {
    fake.requests.length = 0;
    const h = host(capabilities);
    const { id } = await h.send(BOUND, "draft");
    await h.edit(BOUND, id, { content: ANNOUNCE, pingRoles: [STAFF] });
    await h.edit(BOUND, id, ANNOUNCE);
    const edits = fake.find("PATCH", `/channels/${BOUND}/messages/${id}`);
    assert.deepEqual(edits[0]!.body.allowed_mentions, capabilities.mentionRoles
      ? { parse: ["users", "roles"], replied_user: true }
      : { parse: ["users"], replied_user: true, roles: [STAFF] });
    assert.deepEqual(edits[1]!.body.allowed_mentions, { parse: ["users"], replied_user: true });
    for (let n = 0; n <= MANAGE_LIMITS.everyonePingsPerHour; n++) await h.send(BOUND, { content: ANNOUNCE, pingRoles: [STAFF] });
    const posts = fake.find("POST", /\/messages$/).slice(1);
    assert.equal(posts.filter(r => r.body.allowed_mentions.parse.includes("everyone")).length, MANAGE_LIMITS.everyonePingsPerHour);
    for (const post of posts) assert.deepEqual(post.body.allowed_mentions.roles, capabilities.mentionRoles ? undefined : [STAFF]);
  }
});

test("DM sends, replies, edits, direct DMs and ephemeral-to-DM replies ignore pingRoles", async () => {
  const event = messageEvent({ guild: null });
  const capabilities = { mentionRoles: true, mentionEveryone: true, messages: true };
  const h = host(capabilities, { event });
  const message = { content: ANNOUNCE, pingRoles: [STAFF] };
  const { id } = await h.send(BOUND, message);
  await h.reply(event, message);
  await h.edit(BOUND, id, message);
  const serverEvent = messageEvent();
  const server = host(capabilities, { event: serverEvent });
  await server.dm(ANA, message);
  await server.reply(serverEvent, { ...message, ephemeral: true });
  const command: CommandEvent = { ...event, kind: "command", name: "alert", options: {}, interaction: { id: snowflake(), token: "tok" } };
  await host(capabilities, { event: command }).reply(command, message);
  const requests = fake.requests.filter(r => r.body?.allowed_mentions);
  assert.equal(requests.length, 6);
  for (const request of requests) assert.deepEqual(request.body.allowed_mentions, { parse: ["users"], replied_user: true });
});
