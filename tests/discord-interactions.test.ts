import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { avatarUrl, Permissions, type RawInteraction } from "../src/discord/api.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { CommandEvent, InteractionEvent } from "../src/types.ts";
import { COMMAND_PERMISSIONS } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DM_PREFIX, DmChat, dmButtonRow, dmsClosed, withoutButton } from "../src/discord/dm-chat.ts";
import type { DmKind } from "../src/discord/dm-counts.ts";
import { DiscordBotHost, SendLimiter } from "../src/discord/host.ts";
import { nodeListener } from "../src/discord/http.ts";
import { FORM_GONE, NOT_AVAILABLE, NOT_OURS, TOO_SLOW, createInteractionHandler, route, routeApp } from "../src/discord/interactions.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000001", username: "ana", global_name: "Ana" };

const fake = await new FakeRest().start();
const keys = ed25519();
const rest = new DiscordRest({ token: "t", baseUrl: fake.url });
const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "mochi1", name: "mochi" });
await directory.upsertBot({ id: "rex1", name: "rex" });
await directory.upsertBot({ id: "away1", name: "away" });
await directory.bind("mochi1", GUILD, [CHANNEL]);
await directory.bind("rex1", GUILD, []);
await directory.setManifest("mochi1", {
  commands: [
    { name: "roll", description: "Roll" },
    ...["secret", "quiet", "broken", "slow", "panel"].map(name => ({ name, description: name })),
    { name: "whisper", description: "Private", ephemeral: true },
    { name: "feedback", description: "Tell us", modal: { title: "Feedback", fields: [{ id: "text", label: "What's up?", style: "paragraph", max: 500 }, { id: "mood", label: "Mood", required: false, placeholder: "happy" }] } },
    { name: "secretform", description: "Private form", ephemeral: true, modal: { title: "Secret", fields: [{ id: "x", label: "X" }] } },
    { name: "give", description: "Give a role", options: [{ name: "role", description: "Role", type: "role" }, { name: "who", description: "Whom", type: "mentionable" }] },
    { name: "purge", description: "Mods only", requires: ["manageMessages"] },
    { name: "report", description: "Mods' form", requires: ["kick"], modal: { title: "Report", fields: [{ id: "x", label: "X" }] } },
    { name: "apply", description: "Apply", modal: "apply" },
    { name: "setup", description: "Set up moderation", group: "mod" },
    { name: "setup", description: "Set up verification", group: "verify" },
  ],
  modals: {
    apply: { title: "Apply", fields: [
      { type: "text", content: "Tell us about you" },
      { id: "why", label: "Why?", style: "paragraph" },
      { id: "team", label: "Team", type: "radio", options: [{ label: "Mods", value: "mods" }, { label: "Events", value: "events" }] },
      { id: "who", label: "Who vouches", type: "userSelect", required: false, min: 0, max: 2 },
      { id: "rules", label: "I read the rules", type: "checkbox" },
    ] },
  },
});

let dispatched: Array<CommandEvent | InteractionEvent> = [];
let dispatchImpl: (e: CommandEvent | InteractionEvent) => void | Promise<void> = (e) => {
  dispatched.push(e);
};
let reported: Array<Record<string, unknown>> = [];
let slowDirectoryMs = 0;
const slowDirectory = new Proxy(directory, {
  get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver);
    if (typeof value !== "function") return value;
    return async (...args: unknown[]) => {
      if (slowDirectoryMs) await new Promise((r) => setTimeout(r, slowDirectoryMs));
      return value.apply(target, args);
    };
  },
});
const handler = createInteractionHandler({
  publicKey: keys.publicKeyHex,
  applicationId: APP,
  directory: slowDirectory,
  rest,
  dispatch: (e) => dispatchImpl(e),
  routeBudgetMs: 300,
  onError: () => {},
  report: (line) => reported.push(line),
});
const server = createServer(nodeListener(handler));
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/interactions`;
after(async () => {
  server.closeAllConnections();
  server.close();
  await fake.stop();
});
beforeEach(() => {
  fake.requests.length = 0;
  fake.handler = () => undefined;
  dispatched = [];
  dispatchImpl = (e) => {
    dispatched.push(e);
  };
  slowDirectoryMs = 0;
  reported = [];
});

async function post(interaction: object, { sign = true, to = endpoint } = {}) {
  const body = JSON.stringify(interaction);
  const headers: Record<string, string> = { "content-type": "application/json", ...(sign ? signRequest(keys.privateKey, body) : {}) };
  const t0 = Date.now();
  const response = await fetch(to, { method: "POST", headers, body });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text.startsWith("{") ? text : "null") ?? text) : null, ms: Date.now() - t0 };
}

const command = (name: string, sub: string, options: object[] = [], extra: object = {}) => ({
  id: snowflake(),
  application_id: APP,
  type: 2,
  token: `token-${snowflake()}`,
  guild_id: GUILD,
  channel_id: CHANNEL,
  member: { user: USER, nick: null },
  data: { id: "600000000000000001", name, type: 1, options: [{ type: 1, name: sub, options }] },
  ...extra,
});

const component = (customId: string, extra: object = {}) => ({
  id: snowflake(),
  application_id: APP,
  type: 3,
  token: `token-${snowflake()}`,
  guild_id: GUILD,
  channel_id: CHANNEL,
  member: { user: USER },
  message: { id: snowflake() },
  data: { custom_id: customId, component_type: 2 },
  ...extra,
});

const host = (event: CommandEvent | InteractionEvent) => new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter(), event });

test("PING is answered with PONG; unsigned and badly signed requests get 401", async () => {
  assert.deepEqual((await post({ id: "1", type: 1, token: "x", application_id: APP })).body, { type: 1 });
  assert.equal((await post({ type: 1 }, { sign: false })).status, 401);
  const body = JSON.stringify({ type: 1 });
  const headers = signRequest(keys.privateKey, body);
  const r = await fetch(endpoint, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: body.replace("1", "2") });
  assert.equal(r.status, 401);
  assert.equal((await fetch(endpoint)).status, 405);
});

test("a slash command round-trip: deferred ack, CommandEvent, reply edits the original, then follows up", async () => {
  const interaction = command("mochi", "roll", [{ name: "sides", type: 4, value: 20 }, { name: "who", type: 6, value: "300000000000000009" }]);
  const ack = await post(interaction);
  assert.deepEqual(ack.body, { type: 5 });
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as CommandEvent;
  assert.deepEqual(
    { ...event, at: undefined },
    {
      kind: "command",
      bot: "mochi1",
      guild: GUILD,
      channel: CHANNEL,
      user: { id: USER.id, bot: false, name: "Ana", avatar: avatarUrl(USER) },
      at: undefined,
      interaction: { id: interaction.id, token: interaction.token, ephemeral: false },
      name: "roll",
      options: { sides: 20, who: "300000000000000009" },
    },
  );
  assert.ok(Math.abs(event.at - Date.now()) < 5000, "at comes from the snowflake");
  assert.equal(await directory.dmTalk(USER.id), null, "using a bot in a server never changes who they talk to in DMs");

  const h = host(event);
  const first = await h.reply(event, "You rolled 7");
  const second = await h.reply(event, { content: "again?", components: [{ type: "row", components: [{ type: "button", customId: "again", label: "Again" }] }] });
  const [edit, follow] = fake.requests;
  assert.equal(edit!.method, "PATCH");
  assert.equal(edit!.path, `/webhooks/${APP}/${interaction.token}/messages/@original`);
  assert.equal(edit!.headers.authorization, undefined);
  assert.equal(edit!.body.content, "You rolled 7");
  assert.equal(follow!.method, "POST");
  assert.equal(follow!.path, `/webhooks/${APP}/${interaction.token}`);
  assert.equal(follow!.body.components[0].components[0].custom_id, "b:mochi1:again");
  assert.equal(await directory.sentBy(CHANNEL, first.id!), "mochi1");
  assert.equal(await directory.sentBy(CHANNEL, second.id!), "mochi1");
  await h.finalize({ ok: true });
  assert.equal(fake.requests.length, 2, "nothing to clean up after a reply");
});

test("an attachment option comes as its file: metadata and the CDN url Discord resolved, nothing fetched", async () => {
  const file = { id: "700000000000000001", filename: "cat.png", url: "https://cdn.discordapp.com/ephemeral-attachments/1/2/cat.png?ex=1", content_type: "image/png", size: 1234, width: 10, height: 10 };
  const interaction = command("mochi", "roll", [{ name: "pic", type: 11, value: file.id }, { name: "gone", type: 11, value: "700000000000000002" }], {});
  (interaction.data as Record<string, unknown>).resolved = { attachments: { [file.id]: file } };
  await post(interaction);
  await until(() => dispatched.length === 1);
  assert.deepEqual((dispatched[0] as CommandEvent).options, {
    pic: { id: file.id, name: "cat.png", url: file.url, contentType: "image/png", size: 1234 },
  });
  assert.equal(fake.requests.length, 0);
});

test("role and mentionable options are ids, and the event's resolved names them", async () => {
  const interaction = command("mochi", "give", [{ name: "role", type: 8, value: "400000000000000001" }, { name: "who", type: 9, value: "300000000000000002" }]);
  (interaction.data as Record<string, unknown>).resolved = {
    roles: { "400000000000000001": { id: "400000000000000001", name: "Moderator", permissions: "0" } },
    users: { "300000000000000002": { id: "300000000000000002", username: "bo", global_name: "Bo" } },
  };
  await post(interaction);
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as CommandEvent;
  assert.deepEqual(event.options, { role: "400000000000000001", who: "300000000000000002" });
  assert.deepEqual(event.resolved, { roles: { "400000000000000001": { id: "400000000000000001", name: "Moderator" } }, users: { "300000000000000002": { id: "300000000000000002", name: "Bo", avatar: avatarUrl({ id: "300000000000000002" }) } } });
  await post(command("mochi", "roll"));
  await until(() => dispatched.length === 2);
  assert.equal("resolved" in dispatched[1]!, false, "none when nothing was resolved");
});

test("a command's requires: members without them are told what they lack, and the bot never runs", async () => {
  const as = (permissions: bigint) => ({ member: { user: USER, nick: null, permissions: permissions.toString() } });
  const refused = await post(command("mochi", "purge", [], as(1n << 11n)));
  assert.deepEqual(refused.body, { type: 4, data: { content: "You need Manage Messages to use this command.", flags: 64 } });
  // Its form isn't opened for them, nor is a submit of it (made up, or opened before they lost the permission) run.
  assert.equal((await post(command("mochi", "report", [], as(0n)))).body.data.content, "You need Kick Members to use this command.");
  const submit = { ...command("mochi", "report", [], as(0n)), type: 5, data: { custom_id: "m:mochi1:report", components: [{ type: 18, component: { type: 4, custom_id: "x", value: "y" } }] } };
  assert.equal((await post(submit)).body.data.content, "You need Kick Members to use this command.");
  assert.equal(dispatched.length, 0);
  assert.deepEqual((await post(command("mochi", "purge", [], as(1n << 13n)))).body, { type: 5 });
  assert.equal((await post(command("mochi", "report", [], as(1n << 3n)))).body.type, 9, "Administrator may");
  await until(() => dispatched.length === 1);
  assert.equal((dispatched[0] as CommandEvent).name, "purge");
});

test("an ephemeral first reply replaces the public 'thinking…' with an ephemeral follow-up", async () => {
  await post(command("mochi", "secret"));
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as CommandEvent;
  await host(event).reply(event, { content: "psst", ephemeral: true });
  assert.deepEqual(
    fake.requests.map((r) => `${r.method} ${r.path}`),
    [`DELETE /webhooks/${APP}/${event.interaction.token}/messages/@original`, `POST /webhooks/${APP}/${event.interaction.token}`],
  );
  assert.equal(fake.requests[1]!.body.flags, 64);
});

test("a command the bot never answers: 'thinking…' is removed, or replaced with an error when it failed", async () => {
  await post(command("mochi", "quiet"));
  await post(command("mochi", "broken"));
  await until(() => dispatched.length === 2);
  const [quiet, broken] = dispatched as CommandEvent[];
  await host(quiet!).finalize({ ok: true });
  await host(broken!).finalize({ ok: false });
  assert.deepEqual(
    fake.requests.map((r) => `${r.method} ${r.path.replace(/token-\d+/, "T")}`),
    [`DELETE /webhooks/${APP}/T/messages/@original`, `PATCH /webhooks/${APP}/T/messages/@original`],
  );
  assert.match(fake.requests[1]!.body.content, /went wrong/);
});

test("unknown commands and missing subcommands get an immediate ephemeral answer", async () => {
  const ack = await post(command("ghost", "roll"));
  assert.deepEqual(ack.body, { type: 4, data: { content: NOT_AVAILABLE, flags: 64 } });
  const away = await post(command("away", "roll"));
  assert.equal(away.body.data.content, NOT_AVAILABLE, "a bot that isn't bound to this guild");
  const noSub = await post({ ...command("mochi", "x"), data: { name: "mochi", type: 1, options: [] } });
  assert.equal(noSub.body.type, 4);
  assert.equal((await post(command("mochi", "removed"))).body.data.content, NOT_AVAILABLE);
  assert.equal(dispatched.length, 0);
});

test("a command in a group carries its group, so two groups' commands of one name are told apart", async () => {
  const interaction = { ...command("mochi", "x"), data: { id: "600000000000000001", name: "mochi", type: 1, options: [{ type: 2, name: "verify", options: [{ type: 1, name: "setup", options: [] }] }] } };
  await post(interaction);
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as CommandEvent;
  assert.deepEqual([event.name, event.group], ["setup", "verify"]);
  // Ungrouped commands have none.
  await post(command("mochi", "roll"));
  await until(() => dispatched.length === 2);
  assert.equal((dispatched[1] as CommandEvent).group, undefined);
  assert.equal(Object.hasOwn(dispatched[1]!, "group"), false);
});

test("a button round-trip: the bot's id comes back without its namespace; reply follows up; edit updates the message", async () => {
  const interaction = component("b:mochi1:inc");
  const ack = await post(interaction);
  assert.deepEqual(ack.body, { type: 6 });
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as InteractionEvent;
  assert.equal(event.kind, "interaction");
  assert.equal(event.bot, "mochi1");
  assert.equal(event.customId, "inc");
  assert.deepEqual(event.message, { id: interaction.message.id });

  const h = host(event);
  await h.reply(event, "counted");
  await h.edit(CHANNEL, interaction.message.id, { content: "Count: 2", components: [{ type: "row", components: [{ type: "button", customId: "inc", label: "+1" }] }] });
  assert.deepEqual(
    fake.requests.map((r) => `${r.method} ${r.path}`),
    [`POST /webhooks/${APP}/${interaction.token}`, `PATCH /webhooks/${APP}/${interaction.token}/messages/@original`],
  );
  assert.equal(fake.requests[1]!.body.components[0].components[0].custom_id, "b:mochi1:inc");
  await h.finalize({ ok: true });
  assert.equal(fake.requests.length, 2, "a component's silent ack needs no clean-up");
});

test("a button whose handler fails before answering: the person is told privately; one that answered first isn't (#556)", async () => {
  const failing = component("b:mochi1:broken");
  const answered = component("b:mochi1:half");
  await post(failing);
  await post(answered);
  await until(() => dispatched.length === 2);
  const [first, second] = dispatched as InteractionEvent[];
  await host(first!).finalize({ ok: false });
  const h = host(second!);
  await h.reply(second!, "working on it");
  await h.finalize({ ok: false });
  await host(first!).finalize({ ok: true });
  assert.deepEqual(
    fake.requests.map((r) => `${r.method} ${r.path}`),
    [`POST /webhooks/${APP}/${failing.token}`, `POST /webhooks/${APP}/${answered.token}`],
  );
  assert.match(fake.requests[0]!.body.content, /went wrong/);
  assert.equal(fake.requests[0]!.body.flags, 64);
  assert.equal(fake.requests[1]!.body.content, "working on it");
});

test("a button that removes its own message: delete goes through the interaction, and nothing is left to clean up", async () => {
  const interaction = component("b:mochi1:remove");
  await post(interaction);
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as InteractionEvent;
  const h = host(event);
  await h.delete(CHANNEL, interaction.message.id);
  await h.finalize({ ok: true });
  assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path}`), [`DELETE /webhooks/${APP}/${interaction.token}/messages/@original`]);
});

test("components carry Discord's named channel permissions; Administrator has all, missing or invalid bits and DMs omit them", async () => {
  for (const [type, componentType] of [[3, 2], [3, 3], [5, undefined]]) {
    for (const [raw, expected] of [
      [String(Permissions.MANAGE_GUILD), ["manageServer"]],
      [String(Permissions.ADMINISTRATOR), [...COMMAND_PERMISSIONS]],
      ["0", []], [undefined, undefined], ["invalid", undefined], ["-1", undefined], ["", undefined],
    ] as const) {
      const customId = type === 5 ? "f:mochi1:apply:pick" : "b:mochi1:pick";
      const interaction = component(customId, {
        type, member: { user: USER, permissions: raw },
        data: { custom_id: customId, ...(componentType ? { component_type: componentType } : {}), ...(componentType === 3 ? { values: ["a"] } : {}), ...(type === 5 ? { components: [] } : {}) },
      }) as RawInteraction;
      for (const result of [await route(directory, interaction), await routeApp(directory, { id: "mochi1", name: "mochi" }, interaction)]) {
        assert.ok(result.ok && "event" in result);
        assert.deepEqual((result.event as InteractionEvent).permissions, expected);
        assert.equal(Object.hasOwn(result.event, "permissions"), expected !== undefined);
      }
    }
  }
  const dm = await route(directory, component("b:mochi1:pick", { guild_id: undefined, member: undefined, user: USER }) as RawInteraction);
  assert.ok(dm.ok && "event" in dm);
  assert.equal(Object.hasOwn(dm.event, "permissions"), false);
});

test("a select and a modal carry their values and fields", async () => {
  await post({ ...component("b:mochi1:pick"), data: { custom_id: "b:mochi1:pick", component_type: 3, values: ["a", "b"] } });
  await post({
    ...component("b:mochi1:form"),
    type: 5,
    message: undefined,
    data: {
      custom_id: "b:mochi1:form",
      components: [
        { type: 1, components: [{ type: 4, custom_id: "b:mochi1:name", value: "Mochi" }] },
        { type: 18, component: { type: 4, custom_id: "age", value: "3" } },
      ],
    },
  });
  await until(() => dispatched.length === 2);
  const [select, modal] = dispatched as InteractionEvent[];
  assert.deepEqual(select!.values, ["a", "b"]);
  assert.deepEqual(modal!.fields, { name: "Mochi", age: "3" });
  assert.equal(modal!.message, undefined);
});

test("spoofing: foreign or unknown namespaces, unbound bots and mismatched senders are refused", async () => {
  const notOurs = await post(component("inc"));
  assert.deepEqual(notOurs.body, { type: 4, data: { content: NOT_OURS, flags: 64 } });
  assert.equal((await post(component("b:nobody:inc"))).body.data.content, NOT_AVAILABLE);
  assert.equal((await post(component("b:away1:inc"))).body.data.content, NOT_AVAILABLE, "the bot isn't in this guild");

  // rex's button id on a message the ledger says mochi sent: someone forged it.
  const message = snowflake();
  await directory.recordSent("mochi1", CHANNEL, message);
  assert.equal((await post(component("b:rex1:inc", { message: { id: message } }))).body.data.content, NOT_OURS);
  // The same id on rex's own message is fine.
  const own = snowflake();
  await directory.recordSent("rex1", CHANNEL, own);
  assert.deepEqual((await post(component("b:rex1:inc", { message: { id: own } }))).body, { type: 6 });

  // A bot that writes another bot's namespace into its custom id only nests it in its own.
  await until(() => dispatched.length === 1);
  dispatched = [];
  const event = { kind: "interaction", bot: "mochi1", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "Ana" }, at: Date.now(), customId: "x", interaction: { id: "1", token: "tok" } } as InteractionEvent;
  await host(event).send(CHANNEL, { components: [{ type: "row", components: [{ type: "button", customId: "b:rex1:inc", label: "Spoof" }] }] });
  const sent = fake.requests.at(-1)!.body.components[0].components[0].custom_id;
  assert.equal(sent, "b:mochi1:b:rex1:inc");
  await post(component(sent));
  await until(() => dispatched.length === 1);
  assert.equal(dispatched[0]!.bot, "mochi1");
  assert.equal((dispatched[0] as InteractionEvent).customId, "b:rex1:inc");
});

test("camelBot's own DM buttons (dm:) never reach a bot, and no bot can make one", async () => {
  // Where the node doesn't catch them first (src/app/node.ts, beside cb:), they're no bot's: refused, nothing dispatched.
  const dm = { guild_id: undefined, member: undefined, user: USER, channel_id: "400000000000000001" };
  for (const id of ["dm:b:mochi1", "dm:t:mochi1", "dm:t:rex1"]) {
    assert.deepEqual((await post(component(id, dm))).body, { type: 4, data: { content: NOT_OURS, flags: 64 } }, id);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(dispatched, []);
  // A bot that writes one gets its own namespace around it: a click on it is the bot's, never camelBot's.
  const event = { kind: "interaction", bot: "mochi1", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "Ana" }, at: Date.now(), customId: "x", interaction: { id: "1", token: "tok" } } as InteractionEvent;
  await host(event).send(CHANNEL, { components: [{ type: "row", components: [{ type: "button", customId: "dm:b:rex1", label: "Back" }] }] });
  await host(event).send(CHANNEL, { layout: [{ type: "row", components: [{ type: "button", customId: "dm:t:rex1", label: "Talk" }] }] });
  const [content, layout] = fake.requests.slice(-2).map((r) => r.body.components.at(-1).components[0].custom_id);
  assert.deepEqual([content, layout], ["b:mochi1:dm:b:rex1", "b:mochi1:dm:t:rex1"]);
  // The commands, buttons, selects and forms the tests before used in the server switched nobody's DMs.
  assert.equal(await directory.dmTalk(USER.id), null);
});

test("the ack never waits for the bot's handler", async () => {
  dispatchImpl = () => new Promise(() => {});
  const ack = await post(command("mochi", "slow"));
  assert.deepEqual(ack.body, { type: 5 });
  assert.ok(ack.ms < 1000, `acked in ${ack.ms} ms`);
});

test("slow routing: the deferral goes out within the budget and the bot still runs behind it", async () => {
  slowDirectoryMs = 700;
  const ack = await post(command("mochi", "roll"));
  assert.deepEqual(ack.body, { type: 5 });
  assert.ok(ack.ms < 650, `acked in ${ack.ms} ms, within Discord's 3 s`);
  assert.equal(dispatched.length, 0);
  await until(() => dispatched.length === 1, 5000);
  assert.equal(dispatched[0]!.bot, "mochi1");
});

test("slow routing that then fails tells the user through the interaction webhook", async () => {
  slowDirectoryMs = 700;
  const interaction = command("ghost", "roll");
  const ack = await post(interaction);
  assert.deepEqual(ack.body, { type: 5 });
  await until(() => fake.requests.length === 1, 5000);
  assert.equal(fake.requests[0]!.path, `/webhooks/${APP}/${interaction.token}/messages/@original`);
  assert.equal(fake.requests[0]!.body.content, NOT_AVAILABLE);
});

test("an ephemeral command defers privately, and every reply stays private", async () => {
  const ack = await post(command("mochi", "whisper"));
  assert.deepEqual(ack.body, { type: 5, data: { flags: 64 } });
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as CommandEvent;
  assert.equal(event.interaction.ephemeral, true);
  const h = host(event);
  await h.reply(event, "only you");
  await h.reply(event, { content: "still only you", ephemeral: false });
  assert.deepEqual(
    fake.requests.map((r) => `${r.method} ${r.path}`),
    [`PATCH /webhooks/${APP}/${event.interaction.token}/messages/@original`, `POST /webhooks/${APP}/${event.interaction.token}`],
  );
  assert.equal(fake.requests[0]!.body.flags, undefined, "an edit keeps the deferral's privacy");
  assert.equal(fake.requests[1]!.body.flags, 64);
});

test("a modal command opens its form without running the bot; the submit is the bot's event", async () => {
  const ack = await post(command("mochi", "feedback"));
  assert.deepEqual(ack.body, {
    type: 9,
    data: {
      custom_id: "m:mochi1:feedback",
      title: "Feedback",
      components: [
        { type: 18, label: "What's up?", component: { type: 4, custom_id: "text", style: 2, required: true, max_length: 500 } },
        { type: 18, label: "Mood", component: { type: 4, custom_id: "mood", style: 1, required: false, placeholder: "happy" } },
      ],
    },
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(dispatched.length, 0);

  const submit = {
    ...component("m:mochi1:feedback"),
    type: 5,
    message: undefined,
    data: { custom_id: "m:mochi1:feedback", components: [{ type: 18, component: { type: 4, custom_id: "text", value: "love it" } }, { type: 18, component: { type: 4, custom_id: "mood", value: "" } }] },
  };
  assert.deepEqual((await post(submit)).body, { type: 5 });
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as InteractionEvent;
  assert.deepEqual([event.bot, event.customId, event.fields, event.interaction.ephemeral], ["mochi1", "feedback", { text: "love it", mood: "" }, false]);
  await host(event).reply(event, "thanks!");
  assert.equal(`${fake.requests[0]!.method} ${fake.requests[0]!.path}`, `PATCH /webhooks/${APP}/${submit.token}/messages/@original`);
});

test("an ephemeral modal command's submit defers privately", async () => {
  assert.equal((await post(command("mochi", "secretform"))).body.type, 9);
  const submit = { ...component("m:mochi1:secretform"), type: 5, message: undefined, data: { custom_id: "m:mochi1:secretform", components: [] } };
  assert.deepEqual((await post(submit)).body, { type: 5, data: { flags: 64 } });
  await until(() => dispatched.length === 1);
  assert.equal((dispatched[0] as InteractionEvent).interaction.ephemeral, true);
});

test("modal submits for a bot that isn't in the guild, or ids no bot can produce, are refused", async () => {
  const modal = (customId: string) => ({ ...component(customId), type: 5, message: undefined, data: { custom_id: customId, components: [] } });
  assert.equal((await post(modal("m:away1:feedback"))).body.data.content, NOT_AVAILABLE);
  assert.equal((await post(modal("m:nobody:feedback"))).body.data.content, NOT_AVAILABLE);
  // A bot's own component ids are always `b:`-namespaced, so it can't make an `m:` id that reaches another bot.
  const event = { kind: "interaction", bot: "rex1", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "Ana" }, at: Date.now(), customId: "x", interaction: { id: "1", token: "tok" } } as InteractionEvent;
  await host(event).send(CHANNEL, { components: [{ type: "row", components: [{ type: "button", customId: "m:mochi1:feedback", label: "x" }] }] });
  assert.equal(fake.requests.at(-1)!.body.components[0].components[0].custom_id, "b:rex1:m:mochi1:feedback");
  assert.equal(dispatched.length, 0);
});

test("slow routing for a modal command: too late to open it, so the user is told to try again", async () => {
  slowDirectoryMs = 400;
  const interaction = command("mochi", "feedback");
  assert.deepEqual((await post(interaction)).body, { type: 5 });
  await until(() => fake.requests.length === 1, 5000);
  assert.equal(fake.requests[0]!.path, `/webhooks/${APP}/${interaction.token}/messages/@original`);
  assert.equal(fake.requests[0]!.body.content, TOO_SLOW);
  assert.equal(dispatched.length, 0);
});

test("slow routing for an ephemeral command: the late (public) deferral is what the event says", async () => {
  slowDirectoryMs = 400;
  assert.deepEqual((await post(command("mochi", "whisper"))).body, { type: 5 });
  await until(() => dispatched.length === 1, 5000);
  assert.equal((dispatched[0] as CommandEvent).interaction.ephemeral, false);
});

// Layout messages (Discord's Components V2) through interactions.

const V2 = 1 << 15;
const panel = (label: string) => ({
  layout: [{ type: "container" as const, accentColor: 0x5865f2, components: [
    { type: "section" as const, text: "## Tickets", accessory: { type: "button" as const, customId: "ticket:open", label } },
    { type: "row" as const, components: [{ type: "select" as const, customId: "topic", options: [{ label: "Billing", value: "billing" }, { label: "Bug", value: "bug" }] }] },
  ] }],
});

test("a command's layout reply becomes its response by editing 'thinking…' (Discord makes a layout response only so)", async () => {
  await post(command("mochi", "panel"));
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as CommandEvent;
  const h = host(event);
  await h.reply(event, panel("Open"));
  await h.reply(event, { layout: [{ type: "text", content: "and a follow-up" }] });
  const [edit, follow] = fake.requests;
  assert.equal(`${edit!.method} ${edit!.path}`, `PATCH /webhooks/${APP}/${event.interaction.token}/messages/@original`);
  assert.deepEqual([edit!.body.flags, edit!.body.content, edit!.body.embeds], [V2, null, []]);
  assert.equal(edit!.body.components[0].type, 17);
  assert.equal(edit!.body.components[0].components[0].accessory.custom_id, "b:mochi1:ticket:open");
  assert.equal(`${follow!.method} ${follow!.path}`, `POST /webhooks/${APP}/${event.interaction.token}`);
  assert.equal(follow!.body.flags, V2);
  assert.equal("content" in follow!.body, false);
});

test("a layout reply's ephemerality: an ephemeral command's stays private by its deferral; an ephemeral one to a public deferral follows up with both flags", async () => {
  await post(command("mochi", "whisper"));
  await until(() => dispatched.length === 1);
  const quiet = dispatched[0] as CommandEvent;
  await host(quiet).reply(quiet, panel("Open"));
  assert.equal(fake.requests[0]!.method, "PATCH");
  assert.equal(fake.requests[0]!.body.flags, V2, "an edit carries no ephemeral flag: the deferral set it");

  fake.requests.length = 0;
  dispatched = [];
  await post(command("mochi", "roll"));
  await until(() => dispatched.length === 1);
  const loud = dispatched[0] as CommandEvent;
  await host(loud).reply(loud, { ...panel("Open"), ephemeral: true });
  assert.deepEqual(fake.requests.map((r) => r.method), ["DELETE", "POST"]);
  assert.equal(fake.requests[1]!.body.flags, V2 | 64);
});

test("a button in a container round-trips to its bot, and edits its layout message through the interaction", async () => {
  const interaction = component("b:mochi1:ticket:open");
  await post(interaction);
  await post({ ...component("b:mochi1:topic"), data: { custom_id: "b:mochi1:topic", component_type: 3, values: ["bug"] } });
  await until(() => dispatched.length === 2);
  const [click, pick] = dispatched as InteractionEvent[];
  assert.equal(click!.customId, "ticket:open");
  assert.deepEqual([pick!.customId, pick!.values], ["topic", ["bug"]]);

  const h = host(click!);
  await h.edit(CHANNEL, interaction.message.id, panel("Opened ✓"));
  await h.reply(click!, { layout: [{ type: "text", content: "Ticket #1 opened" }], ephemeral: true });
  const [edit, follow] = fake.requests;
  assert.equal(`${edit!.method} ${edit!.path}`, `PATCH /webhooks/${APP}/${interaction.token}/messages/@original`);
  assert.deepEqual([edit!.body.flags, edit!.body.content], [V2, null]);
  assert.equal(edit!.body.components[0].components[0].accessory.label, "Opened ✓");
  assert.equal(follow!.body.flags, V2 | 64);
});

test("a button that opens a form: the edge answers with the released version's modal, and the submit is the bot's", async () => {
  const opened = await post(component("f:mochi1:apply:ticket:7"));
  assert.equal(opened.body.type, 9);
  assert.equal(opened.body.data.custom_id, "f:mochi1:apply:ticket:7", "its submit names the form and the button");
  assert.deepEqual(opened.body.data.components.map((c: { type: number; component?: { type: number } }) => c.component?.type ?? c.type), [10, 4, 21, 5, 23]);
  assert.equal(dispatched.length, 0, "the bot doesn't run to open it");
  assert.equal(fake.requests.length, 0);

  const message = snowflake();
  const submitted = await post({
    ...component("f:mochi1:apply:ticket:7"), type: 5, message: { id: message },
    data: {
      custom_id: "f:mochi1:apply:ticket:7",
      components: [
        { type: 10, id: 1 },
        { type: 18, component: { type: 4, custom_id: "why", value: "I like it" } },
        { type: 18, component: { type: 21, custom_id: "team", value: "mods" } },
        { type: 18, component: { type: 5, custom_id: "who", values: ["300000000000000002"] } },
        { type: 18, component: { type: 23, custom_id: "rules", value: true } },
      ],
      resolved: { users: { "300000000000000002": { id: "300000000000000002", username: "bo", global_name: "Bo" } } },
    },
  });
  assert.deepEqual(submitted.body, { type: 6 }, "a form from a message's button leaves the message as it is");
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as InteractionEvent;
  assert.deepEqual(
    { customId: event.customId, modal: event.modal, fields: event.fields, selected: event.selected, checked: event.checked, resolved: event.resolved, message: event.message },
    {
      customId: "ticket:7", modal: "apply", fields: { why: "I like it", team: "mods" }, selected: { who: ["300000000000000002"] }, checked: { rules: true },
      resolved: { users: { "300000000000000002": { id: "300000000000000002", name: "Bo", avatar: avatarUrl({ id: "300000000000000002" }) } } }, message: { id: message },
    },
  );
});

test("a select that opens a form: choosing opens it, the choices carried to its submit as values", async () => {
  const opened = await post(component("f:mochi1:apply:role", { data: { custom_id: "f:mochi1:apply:role", component_type: 3, values: ["mods", "art"] } }));
  assert.equal(opened.body.type, 9);
  assert.equal(opened.body.data.custom_id, "f:mochi1:apply:role\u001fmods\u001fart");
  assert.equal(dispatched.length, 0, "the bot doesn't run to open it");
  const submitted = await post({
    ...component("f:mochi1:apply:role"), type: 5,
    data: { custom_id: "f:mochi1:apply:role\u001fmods\u001fart", components: [{ type: 18, component: { type: 4, custom_id: "why", value: "I draw" } }] },
  });
  assert.deepEqual(submitted.body, { type: 6 });
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as InteractionEvent;
  assert.deepEqual({ customId: event.customId, modal: event.modal, values: event.values, fields: event.fields }, { customId: "role", modal: "apply", values: ["mods", "art"], fields: { why: "I draw" } });
  // Choices too long to carry: refused rather than lost.
  assert.equal((await post(component("f:mochi1:apply:role", { data: { custom_id: "f:mochi1:apply:role", component_type: 3, values: ["x".repeat(90)] } }))).body.data.content, FORM_GONE);
});

test("a form the released version no longer has is gone; another bot's form never routes here; a command opens a form by name", async () => {
  assert.deepEqual((await post(component("f:mochi1:retired:x"))).body, { type: 4, data: { content: FORM_GONE, flags: 64 } });
  assert.equal((await post(component("f:away1:apply:x"))).body.data.content, NOT_AVAILABLE, "a bot not in the server");
  const apply = command("mochi", "apply");
  const opened = await post(apply);
  assert.equal(opened.body.type, 9);
  assert.equal(opened.body.data.custom_id, "m:mochi1:apply");
  assert.equal(opened.body.data.title, "Apply");
  assert.equal(dispatched.length, 0);
  // No event records a form going out, so a line does: which one, and how fast.
  const forms = reported.filter((line) => line.type === "interaction_form");
  assert.equal(forms.length, 1);
  assert.deepEqual([forms[0]!.app, forms[0]!.interaction, forms[0]!.form, typeof forms[0]!.ackMs], [APP, apply.id, "m:mochi1:apply", "number"]);
  assert.equal(JSON.stringify(forms[0]).includes(apply.token), false, "never the token");
});

test("member, role and channel selects: their ids as values, and resolved names them", async () => {
  await post({
    ...component("b:mochi1:roles"),
    data: { custom_id: "b:mochi1:roles", component_type: 6, values: ["400000000000000001"], resolved: { roles: { "400000000000000001": { id: "400000000000000001", name: "Gamer" } } } },
  });
  await until(() => dispatched.length === 1);
  const event = dispatched[0] as InteractionEvent;
  assert.deepEqual([event.customId, event.values, event.resolved], ["roles", ["400000000000000001"], { roles: { "400000000000000001": { id: "400000000000000001", name: "Gamer" } } }]);
});

test("an interaction that reaches us 2 s or more after Discord made it is reported with its age; a fresh one isn't", async () => {
  // Discord drops one whose first response hasn't reached it 3 s after it was made, so its webhook never exists.
  const made = Date.now() - 2500;
  const late = command("mochi", "roll", [], { id: String(((BigInt(made) - 1420070400000n) << 22n) + 1n) });
  assert.deepEqual((await post(late)).body, { type: 5 });
  assert.equal(reported.length, 1);
  const [line] = reported;
  assert.equal(line!.type, "interaction_late");
  assert.equal(line!.app, APP);
  assert.equal(line!.interaction, late.id);
  assert.equal(line!.status, 200);
  assert.ok((line!.ageMs as number) >= 2500 && (line!.ageMs as number) < 4000, `ageMs ${line!.ageMs}`);
  assert.ok((line!.ackMs as number) < 1000);
  assert.equal(JSON.stringify(line).includes(late.token), false, "never the token");

  reported = [];
  await post(command("mochi", "roll"));
  assert.deepEqual(reported, []);
});

// A bot's Chat in DMs button (dm: true, custom id dm:c:<bot>:<id>), answered as the node answers camelBot's dm: buttons:
// by dm-chat.ts before any bot (src/app/node.ts), which then hands the click on to the bot.
const GUILD2 = "100000000000000009";
const SCENE = "200000000000000009";
const DM = "700000000000000009";
let dmCounted: DmKind[] = [];
/** A second click within this long is a double click (10 s live). */
const DOUBLE_CLICK = 300;
const waitOut = () => new Promise((resolve) => setTimeout(resolve, DOUBLE_CLICK + 20));
const chat = new DmChat({
  rest, directory, publicUrl: "https://bots.example", dispatch: (e) => dispatchImpl(e), dms: { add: (kind) => { dmCounted.push(kind); } }, doubleClickMs: DOUBLE_CLICK, onError: () => {},
});
const nodeHandler = createInteractionHandler({
  publicKey: keys.publicKeyHex, applicationId: APP, directory, rest, dispatch: (e) => dispatchImpl(e), routeBudgetMs: 300, onError: () => {},
  camel: async (interaction) => interaction.type === 3 && interaction.data?.custom_id?.startsWith(DM_PREFIX) ? chat.component(interaction) : null,
});
const nodeServer = createServer(nodeListener(nodeHandler));
await new Promise<void>((resolve) => nodeServer.listen(0, "127.0.0.1", resolve));
const nodeEndpoint = `http://127.0.0.1:${(nodeServer.address() as AddressInfo).port}/interactions`;
after(() => {
  nodeServer.closeAllConnections();
  nodeServer.close();
});

test("Chat in DMs: a click in a server opens the person's DM talking to the bot, says where privately, then is the bot's event with dmOpened", async () => {
  dmCounted = [];
  await directory.upsertBot({ id: "aria1", name: "aria" });
  await directory.bind("aria1", GUILD2, [SCENE]);
  await directory.setManifest("aria1", { dmChat: true });
  let refusing: { status: number; body: { code: number; message: string } } | null = null;
  fake.handler = (req) => {
    if (req.method === "POST" && req.path === "/users/@me/channels") return { body: { id: DM, type: 1 } };
    if (req.method === "POST" && req.path === `/channels/${DM}/messages` && refusing) return refusing;
    return undefined;
  };
  const said = snowflake();
  await directory.recordSent("aria1", SCENE, said);
  const click = (message = said) => component("dm:c:aria1:dm", { guild_id: GUILD2, channel_id: SCENE, message: { id: message } });
  const followUps = (token: string) => fake.find("POST", `/webhooks/${APP}/${token}`).map((r) => r.body);
  const boxes = () => fake.find("POST", `/channels/${DM}/messages`).map((r) => r.body.embeds?.[0]?.description);
  const check = { content: `Check your DMs: https://discord.com/channels/@me/${DM}`, flags: 64, allowed_mentions: { parse: [] } };

  // Acknowledged at once, its message left as it is (the bot's own edits of it work as for any button); then the DM is
  // opened with the switch box, they talk to aria, and "Check your DMs" says where, privately.
  const first = click();
  assert.deepEqual((await post(first, { to: nodeEndpoint })).body, { type: 6 });
  await until(() => dispatched.length === 1);
  await chat.settled();
  assert.deepEqual(fake.find("POST", "/users/@me/channels").map((r) => r.body), [{ recipient_id: USER.id }]);
  assert.deepEqual(boxes(), ["You're talking to aria now."]);
  assert.deepEqual(followUps(first.token), [check]);
  assert.equal((await directory.dmTalk(USER.id))?.to, "aria1");
  // The bot's event: its own id, where they clicked, and dmOpened, so it can greet them in the DM.
  const event = dispatched[0] as InteractionEvent;
  assert.deepEqual(
    [event.kind, event.bot, event.customId, event.guild, event.channel, event.message, event.user.id, event.dmOpened, event.interaction.token],
    ["interaction", "aria1", "dm", GUILD2, SCENE, { id: said }, USER.id, true, first.token],
  );
  assert.deepEqual(dmCounted, ["chat_button"]);
  // A double click: "Check your DMs" again, and nothing more (no second box, no second event, not counted).
  const twice = click();
  assert.deepEqual((await post(twice, { to: nodeEndpoint })).body, { type: 6 });
  await until(() => followUps(twice.token).length === 1);
  await chat.settled();
  assert.deepEqual([followUps(twice.token), boxes().length, dispatched.length, dmCounted.length], [[check], 1, 1, 1]);
  // Two clicks at once, past the double click's time: one opens, the other waits for it and says the same.
  await waitOut();
  const [a, b] = [click(), click()];
  await Promise.all([post(a, { to: nodeEndpoint }), post(b, { to: nodeEndpoint })]);
  await until(() => followUps(a.token).length === 1 && followUps(b.token).length === 1);
  await chat.settled();
  assert.deepEqual([followUps(a.token), followUps(b.token), boxes().length, dispatched.length], [[check], [check], 2, 2]);
  // Already talking to aria, later: the box again (where the link lands) and the event again.
  await waitOut();
  await post(click(), { to: nodeEndpoint });
  await until(() => dispatched.length === 3);
  await chat.settled();
  assert.deepEqual(boxes(), ["You're talking to aria now.", "You're talking to aria now.", "You're talking to aria now."]);
  assert.deepEqual(dmCounted, ["chat_button", "chat_button", "chat_button"]);

  // Their DMs closed (Discord's 50007 for the box): told how to open them as /camel create tells them; not switched,
  // and the bot gets nothing.
  await waitOut();
  await directory.switchDm(USER.id, "@builder");
  refusing = { status: 403, body: { code: 50007, message: "Cannot send messages to this user" } };
  const shut = click();
  assert.deepEqual((await post(shut, { to: nodeEndpoint })).body, { type: 6 });
  await until(() => followUps(shut.token).length === 1);
  await chat.settled();
  assert.equal(followUps(shut.token)[0].content, dmsClosed(APP));
  assert.equal(dmsClosed(APP), "I can't DM you. Allow direct messages from this server's members (Privacy Settings), or add camelBot to your apps (https://discord.com/oauth2/authorize?client_id=500000000000000001&integration_type=1&scope=applications.commands), then try again.");
  assert.deepEqual([dispatched.length, (await directory.dmTalk(USER.id))?.to, dmCounted.at(-1)], [3, "@builder", "dms_closed"]);
  // Any other refusal: "Something went wrong", not the DM help, and not counted as closed DMs.
  refusing = { status: 403, body: { code: 50001, message: "Missing Access" } };
  const failed = click();
  await post(failed, { to: nodeEndpoint });
  await until(() => followUps(failed.token).length === 1);
  await chat.settled();
  assert.equal(followUps(failed.token)[0].content, "Something went wrong. Try again in a moment.");
  assert.deepEqual([dispatched.length, (await directory.dmTalk(USER.id))?.to, dmCounted.filter((kind) => kind === "dms_closed").length], [3, "@builder", 1]);
  // Neither opened the DM, so the next click, at once, is no double click: DMs open again, it goes through.
  refusing = null;
  const again = click();
  await post(again, { to: nodeEndpoint });
  await until(() => dispatched.length === 4);
  await chat.settled();
  assert.deepEqual([followUps(again.token), (await directory.dmTalk(USER.id))?.to], [[check], "aria1"]);

  // A message the ledger no longer names (it keeps 30 days: a panel pinned long ago): the id is proof enough.
  await waitOut();
  await directory.switchDm(USER.id, "@builder");
  const old = click(snowflake());
  await post(old, { to: nodeEndpoint });
  await until(() => dispatched.length === 5);
  await chat.settled();
  assert.deepEqual([followUps(old.token), (await directory.dmTalk(USER.id))?.to], [[check], "aria1"]);

  // On aria's own DM message: switched there (the box, as it's a change), the bot's event too, nothing more to say.
  await waitOut();
  await directory.switchDm(USER.id, "@builder");
  const inDm = snowflake();
  await directory.recordSent("aria1", DM, inDm);
  const opened = fake.find("POST", "/users/@me/channels").length;
  const there = component("dm:c:aria1:dm", { guild_id: undefined, member: undefined, user: USER, channel_id: DM, message: { id: inDm } });
  assert.deepEqual((await post(there, { to: nodeEndpoint })).body, { type: 6 });
  await until(() => dispatched.length === 6);
  await chat.settled();
  assert.deepEqual(
    [(await directory.dmTalk(USER.id))?.to, boxes().at(-1), followUps(there.token), fake.find("POST", "/users/@me/channels").length],
    ["aria1", "You're talking to aria now.", [], opened],
  );
  assert.deepEqual([(dispatched[5] as InteractionEvent).guild, (dispatched[5] as InteractionEvent).dmOpened], [null, true]);
  await directory.switchDm(USER.id, "@builder");
  await waitOut();
});

test("Chat in DMs is refused privately for a bot that doesn't chat in DMs, a server it isn't in, and another bot's message; no bot gets one raw", async () => {
  const said = snowflake(), rexSaid = snowflake(), mochiSaid = snowflake();
  await directory.recordSent("aria1", SCENE, said);
  await directory.recordSent("rex1", SCENE, rexSaid);
  await directory.recordSent("mochi1", CHANNEL, mochiSaid);
  const refused: Array<[object, string]> = [
    // mochi has no dmChat.
    [component("dm:c:mochi1:dm", { message: { id: mochiSaid } }), "mochi can't chat in DMs."],
    // aria's button in a server aria isn't in, and a bot that isn't.
    [component("dm:c:aria1:dm", { message: { id: mochiSaid } }), "This button isn't available here any more."],
    [component("dm:c:nobody1:dm", { guild_id: GUILD2, channel_id: SCENE, message: { id: said } }), "This button isn't available here any more."],
    // aria's id on a message the ledger says is rex's: faked, or out of date.
    [component("dm:c:aria1:dm", { guild_id: GUILD2, channel_id: SCENE, message: { id: rexSaid } }), "This button is out of date."],
  ];
  for (const [interaction, content] of refused) {
    assert.deepEqual((await post(interaction, { to: nodeEndpoint })).body, { type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } }, content);
  }
  // Where the node doesn't catch it first, it is no bot's.
  assert.deepEqual((await post(component("dm:c:mochi1:dm"))).body, { type: 4, data: { content: NOT_OURS, flags: 64 } });
  await chat.settled();
  assert.deepEqual([dispatched, fake.find("POST", "/users/@me/channels"), (await directory.dmTalk(USER.id))?.to], [[], [], "@builder"]);
  // A bot's own Chat in DMs button is never taken for camelBot's Talk to or Back (which move from message to message).
  const row = { type: 1, components: [{ type: 2, custom_id: "dm:c:aria1:dm" }, { type: 2, custom_id: "dm:t:aria1" }] };
  assert.deepEqual(withoutButton([row]), { components: [{ type: 1, components: [{ type: 2, custom_id: "dm:c:aria1:dm" }] }], had: true });
  // A bot's dm: true button is made in its own name only.
  const event = { kind: "interaction", bot: "mochi1", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "Ana" }, at: Date.now(), customId: "x", interaction: { id: "1", token: "tok" } } as InteractionEvent;
  await host(event).send(CHANNEL, { components: [{ type: "row", components: [{ type: "button", dm: true, customId: "dm:c:aria1:x" }] }] });
  assert.equal(fake.requests.at(-1)!.body.components[0].components[0].custom_id, "dm:c:mochi1:dm:c:aria1:x");
});

test("Talk to and Back work on a bot's DM message the ledger no longer names (over 30 days old); never on one it says is another's", async () => {
  const old = snowflake(), rexSaid = snowflake();
  await directory.recordSent("rex1", DM, rexSaid);
  const dmClick = (customId: string, message: string, components: unknown[]) => chat.component({
    id: snowflake(), application_id: APP, type: 3, token: `token-${snowflake()}`, channel_id: DM, user: USER,
    message: { id: message, components }, data: { custom_id: customId, component_type: 2 },
  }).then((response) => response.json());
  const aria = { id: "aria1", name: "aria" };
  assert.deepEqual(await dmClick("dm:t:aria1", old, [dmButtonRow(aria, false)]), { type: 7, data: { components: [dmButtonRow(aria, true)] } });
  assert.equal((await directory.dmTalk(USER.id))?.to, "aria1");
  assert.deepEqual(await dmClick("dm:b:aria1", old, [dmButtonRow(aria, true)]), { type: 7, data: { components: [dmButtonRow(aria, false)] } });
  assert.equal((await directory.dmTalk(USER.id))?.to, "@builder");
  const stale = await dmClick("dm:t:aria1", rexSaid, [dmButtonRow(aria, false)]);
  assert.deepEqual([stale.type, stale.data.content], [4, "This button is out of date."]);
  await chat.settled();
  assert.equal((await directory.dmTalk(USER.id))?.to, "@builder");
});

test("an own app's command its release doesn't have is refused and logged, saying whether Discord holds it as a guild command (#378, #514)", async () => {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "own1", name: "pebble", app: "600000000000000001" });
  await d.setManifest("own1", { commands: [{ name: "ticketpanel", description: "Open the panel" }] });
  const bot = (await d.bot("own1"))!;
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => void lines.push(line);
  try {
    const command = (name: string, guildScoped: boolean) => routeApp(d, bot, {
      id: snowflake(), application_id: "600000000000000001", type: 2, token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: { user: USER, roles: [] } as never,
      data: { id: snowflake(), name, type: 1, ...(guildScoped ? { guild_id: GUILD } : {}) },
    });
    assert.equal((await command("ticketpanel", false)).ok, true);
    assert.deepEqual(await command("oldpanel", true), { ok: false, message: NOT_AVAILABLE });
  } finally {
    console.log = log;
  }
  assert.deepEqual(lines.map(line => JSON.parse(line)), [{ type: "app_command_unknown", bot: "own1", command: "oldpanel", group: null, released: true, registered: "guild" }]);
});

test("/giveaway create and /ember create: two groups' commands of one name each reach the bot as their own, on the shared app and an own app, forms too", async () => {
  const d = new MemoryBotDirectory();
  const manifest = { commands: [
    { name: "create", description: "Start a giveaway", group: "giveaway", options: [{ name: "prize", description: "Prize", type: "string" as const, required: true }] },
    { name: "create", description: "Light an ember", group: "ember", ephemeral: true },
    { name: "create", description: "Name it", group: "badge", modal: { title: "Badge", fields: [{ id: "name", label: "Name" }] } },
    { name: "create", description: "Plan it", group: "party", modal: { title: "Party", fields: [{ id: "when", label: "When" }] } },
  ] };
  await d.upsertBot({ id: "fete1", name: "fete" });
  await d.bind("fete1", GUILD, [CHANNEL]);
  await d.setManifest("fete1", manifest);
  const at = (data: object, extra: object = {}) => ({
    id: snowflake(), application_id: APP, type: 2, token: "tok", guild_id: GUILD, channel_id: CHANNEL, member: { user: USER, roles: [] }, data, ...extra,
  }) as never;
  const grouped = (group: string, options: object[] = []) => at({ id: snowflake(), name: "fete", type: 1, options: [{ type: 2, name: group, options: [{ type: 1, name: "create", options }] }] });
  const giveaway = await route(d, grouped("giveaway", [{ name: "prize", type: 3, value: "a hat" }]));
  const ember = await route(d, grouped("ember"));
  assert.ok(giveaway.ok && "event" in giveaway && ember.ok && "event" in ember);
  const [g, e] = [giveaway.event as CommandEvent, ember.event as CommandEvent];
  assert.deepEqual([g.name, g.group, g.options, g.interaction.ephemeral], ["create", "giveaway", { prize: "a hat" }, false]);
  assert.deepEqual([e.name, e.group, e.options, e.interaction.ephemeral], ["create", "ember", {}, true], "ember's create is ephemeral, giveaway's isn't");

  // Forms: each group's create opens its own, and its submit says which.
  for (const [group, field, title] of [["badge", "name", "Badge"], ["party", "when", "Party"]] as const) {
    const opened = await route(d, grouped(group));
    assert.ok(opened.ok && "modal" in opened);
    const modal = opened.modal as { data: { custom_id: string; title: string } };
    assert.deepEqual([modal.data.custom_id, modal.data.title], [`m:fete1:${group}:create`, title]);
    const submit = await route(d, at({ custom_id: modal.data.custom_id, components: [{ type: 18, component: { type: 4, custom_id: field, value: "x" } }] }, { type: 5 }));
    assert.ok(submit.ok && "event" in submit);
    const event = submit.event as InteractionEvent;
    assert.deepEqual([event.customId, event.group, event.fields], ["create", group, { [field]: "x" }]);
  }

  // An own app: /giveaway create and /ember create are its top-level groups.
  await d.upsertBot({ id: "own2", name: "party", app: "600000000000000002" });
  await d.setManifest("own2", manifest);
  const bot = (await d.bot("own2"))!;
  const own = (group: string) => routeApp(d, bot, at({ id: snowflake(), name: group, type: 1, options: [{ type: 1, name: "create", options: [] }] }, { application_id: "600000000000000002" }));
  const ownEmber = await own("ember");
  assert.ok(ownEmber.ok && "event" in ownEmber);
  assert.deepEqual([(ownEmber.event as CommandEvent).name, (ownEmber.event as CommandEvent).group, (ownEmber.event as CommandEvent).interaction.ephemeral], ["create", "ember", true]);
  const ownBadge = await own("badge");
  assert.ok(ownBadge.ok && "modal" in ownBadge);
  assert.equal((ownBadge.modal as { data: { custom_id: string } }).data.custom_id, "m:own2:badge:create");
});

test("streaming interaction body limit cancels oversized chunked bodies before Ed25519 verification and supports Request mocks", async () => {
  const limited = createInteractionHandler({
    publicKey: keys.publicKeyHex,
    applicationId: APP,
    directory,
    rest,
    dispatch: () => {},
    maxBodyBytes: 80,
    onError: () => {},
    report: () => {},
  });

  // 1. Oversized chunked stream (no content-length): cancelled immediately upon crossing maxBodyBytes, returns 413 before sig check.
  let pulled = 0;
  let cancelled = false;
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(50).fill(0x61));
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  const oversizedReq = new Request("http://node/interactions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: oversizedStream,
    duplex: "half",
  } as RequestInit);
  const oversizedRes = await limited(oversizedReq);
  assert.equal(oversizedRes.status, 413);
  assert.equal(await oversizedRes.text(), "too large");
  assert.equal(pulled, 2, "must stop reading after crossing maxBodyBytes instead of buffering unbounded chunks");
  assert.equal(cancelled, true, "must cancel the underlying stream on 413");

  // 2. Declared content-length > maxBodyBytes rejects immediately without pulling from the stream.
  let declaredPulled = 0;
  const declaredStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      declaredPulled++;
      controller.enqueue(new Uint8Array(10));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const declaredRes = await limited(new Request("http://node/interactions", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "999999" },
    body: declaredStream,
    duplex: "half",
  } as RequestInit));
  assert.equal(declaredRes.status, 413);
  assert.equal(declaredPulled, 0);

  // 3. Valid chunked stream within maxBodyBytes verifies Ed25519 signature and answers PONG.
  const ping = JSON.stringify({ id: "1", type: 1, token: "x", application_id: APP });
  const pingBytes = new TextEncoder().encode(ping);
  assert.ok(pingBytes.byteLength <= 80);
  const sig = signRequest(keys.privateKey, ping);
  const chunkedPing = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(pingBytes.subarray(0, 12));
      controller.enqueue(pingBytes.subarray(12));
      controller.close();
    },
  });
  const validRes = await limited(new Request("http://node/interactions", {
    method: "POST",
    headers: { "content-type": "application/json", ...sig },
    body: chunkedPing,
    duplex: "half",
  } as RequestInit));
  assert.equal(validRes.status, 200);
  assert.deepEqual(await validRes.json(), { type: 1 });

  // 4. Hand-rolled Request mock without `.body` (using `.text()`) stays compatible for both valid and oversized bodies.
  const mockValid = {
    method: "POST",
    headers: new Headers({ "content-type": "application/json", ...sig }),
    text: async () => ping,
  } as unknown as Request;
  const mockValidRes = await limited(mockValid);
  assert.equal(mockValidRes.status, 200);
  assert.deepEqual(await mockValidRes.json(), { type: 1 });

  const mockBig = {
    method: "POST",
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => "x".repeat(81),
  } as unknown as Request;
  assert.equal((await limited(mockBig)).status, 413);
});
