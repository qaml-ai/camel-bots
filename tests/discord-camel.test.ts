// `/camel` (src/discord/camel): the command's sync, its handler (answers, deferral, autocomplete), and `/camel add` and
// `/camel remove`'s checks, against a fake camel bots and Discord faked at its HTTP boundary.
import { TierLimitError } from "../src/app/tier-gates.ts";
import { tierLimitCounts, tierLimitWords } from "../src/shared/tier-limit-words.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { InteractionType, MessageFlags, OptionType, ResponseType, type RawInteraction } from "../src/discord/api.ts";
import { CAMEL, createCamelHandler, syncCamelCommand, type CamelSubcommand } from "../src/discord/camel/index.ts";
import { addCommand, NOT_A_MANAGER, NOT_IN_SERVER, removeCommand, type ChannelBots } from "../src/discord/camel/channels.ts";
import { createCommand } from "../src/discord/camel/create.ts";
import { helpCommand } from "../src/discord/camel/help.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { nodeListener } from "../src/discord/http.ts";
import { createInteractionHandler } from "../src/discord/interactions.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { BOT_PERMISSIONS, CHANNEL_PERMISSIONS, MESSAGE_PERMISSIONS, MODERATION_PERMISSIONS, ROLE_PERMISSIONS } from "../src/discord/install.ts";
import { FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const OTHER_CHANNEL = "200000000000000002";
const THREAD = "200000000000000099";
const ANA = { id: "300000000000000001", username: "ana", global_name: "Ana" };
const BO: { id: string; username: string; global_name: string | null } = { id: "300000000000000002", username: "bo", global_name: null };
const CY = { id: "300000000000000003", username: "cy", global_name: "Cy" };
const ADMINISTRATOR = String(1n << 3n);
const MANAGE_CHANNELS = String(1n << 4n);
const MANAGE_GUILD = String(1n << 5n);
const SEND_MESSAGES = String(1n << 11n);

const fake = await new FakeRest().start();
const rest = new DiscordRest({ token: "t", baseUrl: fake.url });
after(() => fake.stop());

/** A fake camel bots: ana owns mochi (shared app) and rex (its own app); mochi is in CHANNEL. */
function fakeBots() {
  const bindings = new Map<string, Set<string>>([[CHANNEL, new Set(["mochi1"])]]);
  const calls: string[] = [];
  const owned = new Map<string, Array<{ id: string; name: string; app: { id: string; name: string } | null }>>([
    [ANA.id, [{ id: "mochi1", name: "mochi", app: null }, { id: "rex1", name: "rex", app: { id: "600000000000000001", name: "Rex" } }]],
    // A bot whose manifest has `channels`: it needs more of the shared app.
    [CY.id, [{ id: "ticket1", name: "ticket", app: null }]],
  ]);
  const names = new Map([["mochi1", "mochi"], ["rex1", "rex"], ["ticket1", "ticket"]]);
  let rexInstalled = false;
  const bots: ChannelBots = {
    owned: async user => owned.get(user) ?? [],
    async add(user, bot, guild, channel) {
      calls.push(`add ${user} ${bot} ${guild} ${channel}`);
      if (!owned.get(user)?.some(entry => entry.id === bot)) throw Object.assign(new Error("No such bot"), { status: 404, code: "not_found" });
      if (bot === "rex1" && !rexInstalled) throw Object.assign(new Error("The bot's Discord app is not in that server: add it first"), { status: 409, code: "app_not_installed" });
      if (guild === "100000000000000055") throw Object.assign(new Error("camel bots is not in that server anymore: install it again"), { status: 409, code: "app_not_installed" });
      if (channel === "200000000000000077") throw Object.assign(new Error("That channel is not a text channel of that server"), { status: 400, code: "invalid_request" });
      bindings.set(channel, new Set([...(bindings.get(channel) ?? []), bot]));
    },
    permissions: async bot => bot === "ticket1" ? BOT_PERMISSIONS | CHANNEL_PERMISSIONS | MODERATION_PERMISSIONS | ROLE_PERMISSIONS : BOT_PERMISSIONS,
    // Another camel bot in the server needs Manage Messages: a grant link keeps it.
    serverPermissions: async () => BOT_PERMISSIONS | MESSAGE_PERMISSIONS,
    inChannel: async (_guild, channel) => [...(bindings.get(channel) ?? [])].map(id => ({ id, name: names.get(id)!, app: id === "rex1" ? "Rex" : null })),
    async remove(bot, guild, channel) {
      calls.push(`remove ${bot} ${guild} ${channel}`);
      bindings.get(channel)?.delete(bot);
      // The channels it is still in (every channel here is GUILD's).
      return [...bindings].filter(([, here]) => here.has(bot)).map(([id]) => id);
    },
    appInstallUrl: (app, guild, permissions) => `https://discord.com/oauth2/authorize?client_id=${app}&guild_id=${guild}${permissions !== undefined && permissions !== BOT_PERMISSIONS ? `&permissions=${permissions}` : ""}`,
    sharedAppId: APP,
    publicUrl: "https://bots.test",
  };
  return { bots, calls, bindings, installRex: () => (rexInstalled = true) };
}

function interaction(type: number, sub: string, options: Array<{ name: string; value: string; focused?: boolean }>, at: { user?: typeof ANA | typeof BO; permissions?: string; guild?: boolean; thread?: boolean; app?: bigint } = {}): RawInteraction {
  const user = at.user ?? ANA;
  const inGuild = at.guild !== false;
  return {
    id: snowflake(), application_id: APP, type, token: `tok-${snowflake()}`,
    ...(inGuild ? { guild_id: GUILD, member: { user, permissions: at.permissions ?? MANAGE_GUILD } } : { user }),
    channel_id: at.thread ? THREAD : CHANNEL,
    ...(inGuild && at.app !== undefined ? { app_permissions: String(at.app) } : {}),
    ...(at.thread ? { channel: { id: THREAD, type: 11, parent_id: CHANNEL } } : {}),
    data: { name: CAMEL, type: 1, options: [{ name: sub, type: OptionType.SUB_COMMAND, options: options.map(o => ({ type: OptionType.STRING, ...o })) }] },
  };
}

async function answer(handler: (i: RawInteraction) => Promise<Response | null>, i: RawInteraction) {
  const response = await handler(i);
  assert.ok(response, "a /camel interaction is answered");
  return response.json() as Promise<{ type: number; data: { content?: string; flags?: number; choices?: Array<{ name: string; value: string }>; components?: any[] } }>;
}

test("/camel is created once, edited when it changes, left alone when it matches, and never touches other commands", async () => {
  const subs = [createCommand({ create: async () => "created" }), addCommand(fakeBots().bots), removeCommand(fakeBots().bots), helpCommand("https://bots.camelai.com")];
  let registered: any[] = [{ id: "1", name: "other", description: "x", type: 1 }];
  fake.handler = req => {
    if (req.path !== `/applications/${APP}/commands` && !req.path.startsWith(`/applications/${APP}/commands/`)) return undefined;
    if (req.method === "GET") return { body: registered };
    if (req.method === "POST") { registered = [...registered, { ...req.body, id: "2" }]; return { body: registered.at(-1) }; }
    if (req.method === "PATCH") { registered = registered.map(c => (c.id === "2" ? { ...c, ...req.body } : c)); return { body: registered.find(c => c.id === "2") }; }
    return { status: 405, body: {} };
  };
  assert.equal(await syncCamelCommand(rest, APP, subs), "created");
  const created = fake.find("POST", `/applications/${APP}/commands`).at(-1)!.body;
  assert.deepEqual([created.name, created.contexts, created.integration_types, created.default_member_permissions], ["camel", [0, 1, 2], [0, 1], undefined]);
  assert.deepEqual(created.options.map((o: { name: string }) => o.name), ["create", "add", "remove", "help"]);
  assert.equal(created.options[0].options[0].name, "idea");
  assert.equal(created.options[1].options[0].autocomplete, true);
  assert.equal(created.options[2].options[0].autocomplete, true);
  assert.deepEqual(created.options[3], { type: OptionType.SUB_COMMAND, name: "help", description: "Learn how to create, add and remove bots, or get help" });
  // As Discord answers it, with its defaults and ids.
  registered = registered.map(c => (c.id === "2" ? { ...c, version: "9", application_id: APP, default_member_permissions: null } : c));
  assert.equal(await syncCamelCommand(rest, APP, subs), "unchanged");
  assert.equal(await syncCamelCommand(rest, APP, subs.slice(0, 3)), "updated");
  assert.deepEqual(registered.find(c => c.id === "2").options.map((o: { name: string }) => o.name), ["create", "add", "remove"]);
  assert.equal(await syncCamelCommand(rest, APP, subs), "updated");
  assert.equal(await syncCamelCommand(rest, APP, subs), "unchanged");
  assert.equal(registered.find(c => c.id === "1").name, "other");
  assert.equal(fake.find("PUT", /commands/).length + fake.find("DELETE", /commands/).length, 0);
  fake.handler = () => undefined;
});

test("/camel help: immediate, private and deterministic for new users in servers and DMs, with no side effects", async () => {
  const { bots, calls } = fakeBots();
  // No bot reads, builder calls, or outgoing Discord requests are needed, even if those services are unavailable.
  const unavailable = () => { throw new Error("help must not call services"); };
  const noBots = new Proxy(bots, { get: unavailable });
  const noRest = new Proxy(rest, { get: unavailable });
  const handle = createCamelHandler({
    subcommands: [createCommand({ create: unavailable }), addCommand(noBots), removeCommand(noBots), helpCommand("https://bots.camelai.com")],
    rest: noRest, budgetMs: 0, onError: unavailable,
  });
  let first: unknown;
  for (const at of [{ user: BO, permissions: "0" }, { user: BO, guild: false }, { user: BO, permissions: "0", thread: true }]) {
    const reply = await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "help", [], at));
    assert.equal(reply.type, ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, "help never defers to AI or a background job");
    assert.equal(reply.data.flags, MessageFlags.EPHEMERAL);
    assert.deepEqual((reply.data as { allowed_mentions?: unknown }).allowed_mentions, { parse: [] });
    assert.ok(reply.data.content!.length <= 2000);
    for (const command of ["create", "add", "remove", "help"]) assert.ok(reply.data.content!.includes(`/camel ${command}`));
    assert.match(reply.data.content!, /https:\/\/bots\.camelai\.com/);
    assert.match(reply.data.content!, /https:\/\/discord\.gg\/7aMc7s9V3h/);
    assert.match(reply.data.content!, /Manage Server, Manage Channels or Administrator/);
    assert.match(reply.data.content!, /server channel/);
    assert.match(reply.data.content!, /DMs/);
    if (first) assert.deepEqual(reply, first);
    first = reply;
  }
  assert.deepEqual(calls, []);
  const staging = createCamelHandler({ subcommands: [helpCommand("https://bots.test")], rest: noRest });
  assert.match((await answer(staging, interaction(InteractionType.APPLICATION_COMMAND, "help", []))).data.content!, /https:\/\/bots\.test/);
});

test("/camel create still passes the user, channel and idea to the builder beside help, the server it was run in (none in DMs) and the language of their Discord app", async () => {
  const calls: unknown[][] = [];
  const handle = createCamelHandler({ subcommands: [helpCommand("https://bots.test"), createCommand({ create: async (...args) => { calls.push(args); return "Check your DMs."; } })], rest });
  const reply = await answer(handle, { ...interaction(InteractionType.APPLICATION_COMMAND, "create", [{ name: "idea", value: "A trivia bot" }], { user: BO, permissions: "0" }), locale: "es-419" });
  assert.equal(reply.data.content, "Check your DMs.");
  assert.equal(reply.data.flags, MessageFlags.EPHEMERAL);
  assert.deepEqual(calls, [[BO, CHANNEL, "A trivia bot", GUILD, "es-419"]]);
  await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "create", [], { user: BO, guild: false }));
  assert.deepEqual(calls.at(-1), [BO, CHANNEL, undefined, null, undefined]);
});

test("/camel add links the owner to plans only when an upgrade helps", async () => {
  const { bots } = fakeBots();
  bots.publicUrl = "https://bots.test/";
  for (const [tier, editor] of [["free", false], ["free", true], ["pro", false]] as const) {
    const detail = tierLimitCounts("bot", tier, tier === "pro" ? 15 : 1)!;
    if (editor) detail.editor = true;
    const message = tierLimitWords(detail)!;
    bots.add = async () => { throw new TierLimitError(detail, message); };
    const handle = createCamelHandler({ subcommands: [addCommand(bots)], rest });
    const reply = await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "add", [{ name: "bot", value: "mochi1" }]));
    assert.equal(reply.data.content, tier === "free" && !editor ? message + " See plans at https://bots.test/credits." : message);
  }
});

test("/camel add: the invoker's own bots only, in a server, with Manage Server, Manage Channels or Administrator", async () => {
  const { bots, calls, bindings, installRex } = fakeBots();
  const handle = createCamelHandler({ subcommands: [addCommand(bots), removeCommand(bots)], rest });

  // Autocomplete: the invoker's bots, filtered by what's typed; nobody else's.
  const choices = async (value: string, user: typeof ANA | typeof BO = ANA) => (await answer(handle, interaction(InteractionType.AUTOCOMPLETE, "add", [{ name: "bot", value, focused: true }], { user }))).data.choices;
  assert.deepEqual(await choices(""), [{ name: "mochi", value: "mochi1" }, { name: "rex (as Rex)", value: "rex1" }]);
  assert.deepEqual(await choices("RE"), [{ name: "rex (as Rex)", value: "rex1" }]);
  assert.deepEqual(await choices("", BO), []);
  assert.equal((await answer(handle, interaction(InteractionType.AUTOCOMPLETE, "add", [{ name: "bot", value: "", focused: true }]))).type, ResponseType.AUTOCOMPLETE_RESULT);

  const run = async (value: string, at: Parameters<typeof interaction>[3] = {}) => {
    const reply = await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "add", [{ name: "bot", value }], at));
    assert.equal(reply.type, ResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
    assert.equal(reply.data.flags, MessageFlags.EPHEMERAL);
    return reply.data;
  };
  // Not a manager here, or not in a server: nothing happens.
  assert.equal((await run("mochi1", { permissions: SEND_MESSAGES })).content, NOT_A_MANAGER);
  assert.equal((await run("mochi1", { guild: false })).content, NOT_IN_SERVER);
  // Someone else's bot, even by its id: not theirs to add.
  assert.match((await run("mochi1", { user: BO })).content!, /no camel bots yet.*https:\/\/bots\.test/);
  assert.deepEqual(calls, []);

  // Manage Channels is enough; in a thread, the bot goes in its channel.
  assert.equal((await run("mochi1", { permissions: MANAGE_CHANNELS, thread: true })).content, `mochi is in <#${CHANNEL}> now. Type / here to use its commands.`);
  assert.deepEqual(calls, [`add ${ANA.id} mochi1 ${GUILD} ${CHANNEL}`]);
  // So is Administrator, whichever other bits come with it.
  assert.match((await run("mochi1", { permissions: ADMINISTRATOR })).content!, /mochi is in/);
  // A name typed without choosing works too; an unknown one says so.
  assert.match((await run("Mochi")).content!, /mochi is in/);
  assert.match((await run("nope")).content!, /no bot called nope/);

  // A bot under its own app that isn't in the server: a link that adds it.
  const needsApp = await run("rex1");
  assert.match(needsApp.content!, /own Discord app, Rex, which isn't in this server/);
  assert.equal(needsApp.components![0].components[0].url, `https://discord.com/oauth2/authorize?client_id=600000000000000001&guild_id=${GUILD}`);
  installRex();
  assert.match((await run("rex1")).content!, /rex is in/);
  // /camel installed to the user, in a server the camel app isn't in: a link that adds it.
  const away = await answer(handle, { ...interaction(InteractionType.APPLICATION_COMMAND, "add", [{ name: "bot", value: "mochi1" }]), guild_id: "100000000000000055" });
  assert.match(away.data.content!, /camel bots isn't in this server yet/);
  assert.equal(away.data.components![0].components[0].url, `https://discord.com/oauth2/authorize?client_id=${APP}&guild_id=100000000000000055`);
  assert.ok(bindings.get(CHANNEL)!.has("rex1"));
});

test("/camel add: a bot that makes channels and moderates, where the camel app lacks their permissions, is added with a link that grants them", async () => {
  const { bots, calls } = fakeBots();
  const handle = createCamelHandler({ subcommands: [addCommand(bots), removeCommand(bots)], rest });
  const run = async (value: string, app?: bigint, user: typeof ANA | typeof CY = CY) =>
    (await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "add", [{ name: "bot", value }], { user, ...(app !== undefined ? { app } : {}) }))).data;
  const lacking = await run("ticket1", BOT_PERMISSIONS);
  assert.match(lacking.content!, /^ticket is in <#\d+> now\..*It also needs permissions camel bots doesn't have here yet \(Manage Channels, Manage Threads, Create Public Threads, Create Private Threads, Kick Members, Ban Members, Timeout Members, Manage Nicknames, Manage Roles\)/);
  assert.equal(lacking.components![0].components[0].label, "Grant permissions");
  const all = BOT_PERMISSIONS | CHANNEL_PERMISSIONS | MODERATION_PERMISSIONS | ROLE_PERMISSIONS;
  // The link asks for the other camel bots' permissions there too (Discord sets the role to what is ticked), not only
  // what this one is missing.
  assert.equal(lacking.components![0].components[0].url, `https://discord.com/oauth2/authorize?client_id=${APP}&guild_id=${GUILD}&permissions=${all | MESSAGE_PERMISSIONS}`);
  assert.deepEqual(calls, [`add ${CY.id} ticket1 ${GUILD} ${CHANNEL}`]);
  // Only what is missing is named.
  assert.match((await run("ticket1", BOT_PERMISSIONS | CHANNEL_PERMISSIONS)).content!, /doesn't have here yet \(Kick Members, Ban Members, Timeout Members, Manage Nicknames, Manage Roles\)/);
  // With them (or as an administrator), or when Discord didn't say: added, nothing more.
  assert.equal((await run("ticket1", all)).components, undefined);
  assert.equal((await run("ticket1", 1n << 3n)).components, undefined);
  assert.equal((await run("ticket1")).components, undefined);
  // A bot without `channels` never asks.
  assert.equal((await run("mochi1", BOT_PERMISSIONS, ANA)).components, undefined);
});

test("/camel remove: any camel bot in the channel, for a manager", async () => {
  const { bots, calls, bindings } = fakeBots();
  const handle = createCamelHandler({ subcommands: [addCommand(bots), removeCommand(bots)], rest });
  const remove = async (value: string) => (await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "remove", [{ name: "bot", value }], { user: BO }))).data.content;
  // Bo owns no bots but manages the channel: the channel's bots are offered, and removable.
  const listed = await answer(handle, interaction(InteractionType.AUTOCOMPLETE, "remove", [{ name: "bot", value: "", focused: true }], { user: BO }));
  assert.deepEqual(listed.data.choices, [{ name: "mochi", value: "mochi1" }]);
  assert.equal((await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "remove", [{ name: "bot", value: "mochi1" }], { user: BO, permissions: SEND_MESSAGES }))).data.content, NOT_A_MANAGER);
  // In another channel of the server too: it leaves this one only.
  bindings.set(OTHER_CHANNEL, new Set(["mochi1"]));
  assert.equal(await remove("mochi1"), `mochi left <#${CHANNEL}>. It's still in its other channels in this server.`);
  assert.deepEqual(calls, [`remove mochi1 ${GUILD} ${CHANNEL}`]);
  assert.ok(bindings.get(OTHER_CHANNEL)!.has("mochi1"));
  // Its last channel there: the member it shows as stays, camelBot on Camel's app, else its own app.
  bindings.delete(OTHER_CHANNEL);
  bindings.set(CHANNEL, new Set(["mochi1", "rex1"]));
  assert.equal(await remove("mochi1"), `mochi left <#${CHANNEL}>, its last channel in this server. camelBot stays in the server.`);
  assert.equal(await remove("rex1"), `rex left <#${CHANNEL}>, its last channel in this server. Its own Discord app, Rex, stays in the server.`);
  assert.equal((await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "remove", [{ name: "bot", value: "mochi1" }]))).data.content, "There are no camel bots in this channel.");
});

test("/camel: a slow subcommand answers through a private deferral; a failing one says so; other interactions pass", async () => {
  let release!: () => void;
  const slow: CamelSubcommand = {
    def: { type: OptionType.SUB_COMMAND, name: "slow", description: "Slow" },
    run: () => new Promise(resolve => (release = () => resolve("done at last"))),
  };
  const broken: CamelSubcommand = { def: { type: OptionType.SUB_COMMAND, name: "broken", description: "Broken" }, run: async () => { throw new Error("boom"); } };
  const errors: unknown[] = [];
  const handle = createCamelHandler({ subcommands: [slow, broken], rest, budgetMs: 50, onError: error => errors.push(error) });
  const i = interaction(InteractionType.APPLICATION_COMMAND, "slow", []);
  const deferred = await answer(handle, i);
  assert.deepEqual(deferred, { type: ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: MessageFlags.EPHEMERAL } });
  release();
  await until(() => fake.find("PATCH", `/webhooks/${APP}/${i.token}/messages/@original`).length === 1);
  const edit = fake.find("PATCH", `/webhooks/${APP}/${i.token}/messages/@original`)[0]!;
  assert.equal(edit.body.content, "done at last");
  assert.equal(edit.headers.authorization, undefined);

  assert.match((await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "broken", []))).data.content!, /Something went wrong/);
  assert.equal((errors[0] as Error).message, "boom");
  assert.match((await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "gone", []))).data.content!, /isn't available/);
  // Not /camel: the endpoint routes it to bots as before.
  assert.equal(await handle({ ...i, data: { name: "mochi", options: [] } }), null);
  assert.equal(await handle({ ...i, type: InteractionType.MESSAGE_COMPONENT, data: { name: CAMEL, custom_id: "x" } }), null);
});

test("/camel tracks a deferred answer through its edit and an autocomplete past the budget", async () => {
  let release!: () => void, rejectSearch!: (error: Error) => void;
  const slow: CamelSubcommand = {
    def: { type: OptionType.SUB_COMMAND, name: "slow", description: "Slow" },
    run: () => new Promise(resolve => (release = () => resolve("done at last"))),
    autocomplete: () => new Promise((_resolve, reject) => (rejectSearch = reject)),
  };
  const given: Promise<unknown>[] = [];
  const handle = createCamelHandler({ subcommands: [slow, helpCommand("https://bots.test")], rest, budgetMs: 50, onBackground: work => given.push(work) });
  assert.equal((await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "help", []))).type, ResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
  assert.equal(given.length, 0);

  const i = interaction(InteractionType.APPLICATION_COMMAND, "slow", []);
  assert.deepEqual(await answer(handle, i), { type: ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: MessageFlags.EPHEMERAL } });
  assert.equal(given.length, 1);
  release();
  await given.pop();
  assert.deepEqual(fake.find("PATCH", `/webhooks/${APP}/${i.token}/messages/@original`).map(edit => edit.body.content), ["done at last"]);

  const search = interaction(InteractionType.AUTOCOMPLETE, "slow", [{ name: "bot", value: "", focused: true }]);
  assert.deepEqual(await answer(handle, search), { type: ResponseType.AUTOCOMPLETE_RESULT, data: { choices: [] } });
  assert.equal(given.length, 1);
  assert.equal(await Promise.race([given[0], Promise.resolve("pending")]), "pending");
  rejectSearch(new Error("late autocomplete"));
  await given[0];
});

test("the shared app's endpoint answers /camel after verifying the signature, and still routes bot commands", async () => {
  const keys = ed25519();
  const { bots } = fakeBots();
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi1", name: "mochi" });
  await directory.bind("mochi1", GUILD, [CHANNEL]);
  const camel = createCamelHandler({ subcommands: [addCommand(bots), helpCommand("https://bots.camelai.com")], rest });
  const dispatched: unknown[] = [];
  const handler = createInteractionHandler({ publicKey: keys.publicKeyHex, applicationId: APP, directory, rest, dispatch: e => void dispatched.push(e), camel, onError: () => {} });
  const server = createServer(nodeListener(handler));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/interactions`;
  const post = async (body: unknown, sign = true) => {
    const text = JSON.stringify(body);
    return fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(sign ? signRequest(keys.privateKey, text) : {}) }, body: text });
  };
  const help = interaction(InteractionType.APPLICATION_COMMAND, "help", [], { user: BO, permissions: "0" });
  assert.equal((await post(help, false)).status, 401);
  // No bots are bound to this server: help is trusted platform handling, before bot routing.
  const helpReply = await (await post({ ...help, guild_id: "100000000000000055" })).json();
  assert.equal(helpReply.type, ResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
  assert.equal(helpReply.data.flags, MessageFlags.EPHEMERAL);
  assert.match(helpReply.data.content, /https:\/\/discord\.gg\/7aMc7s9V3h/);
  assert.deepEqual(dispatched, []);
  const autocomplete = interaction(InteractionType.AUTOCOMPLETE, "add", [{ name: "bot", value: "", focused: true }]);
  assert.equal((await post(autocomplete, false)).status, 401);
  assert.deepEqual((await (await post(autocomplete)).json()).data.choices.map((c: { value: string }) => c.value), ["mochi1", "rex1"]);
  // Another command's autocomplete still gets no choices.
  assert.deepEqual(await (await post({ ...autocomplete, data: { name: "mochi", options: [] } })).json(), { type: ResponseType.AUTOCOMPLETE_RESULT, data: { choices: [] } });
  const bot = await post({ id: snowflake(), application_id: APP, type: InteractionType.APPLICATION_COMMAND, token: "t", guild_id: GUILD, channel_id: CHANNEL, member: { user: ANA }, data: { name: "mochi", options: [{ name: "roll", type: OptionType.SUB_COMMAND }] } });
  assert.equal((await bot.json()).type, ResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
  await until(() => dispatched.length === 1);
});

test("/camel invite: private link and counts, no live bot, and a cached command outside coverage", async () => {
  const { inviteCommand } = await import("../src/discord/camel/invite.ts");
  let covered = true, eligible = true, made = 0;
  const sub = inviteCommand({ covered: () => covered, summary: async () => ({
    enabled: covered, eligible, link: eligible ? "https://bots.example/r/ABCD2345" : null,
    waiting: 2, thisMonth: 3, cap: 10, totalCredits: 1500, resetsOn: "2026-11-01", friends: [], invitedBy: null, notifyReferrals: true,
  }) }, { discordUser: async user => { assert.equal(user.id, ANA.id); made++; return { created: true }; } }, "https://bots.example");
  assert.ok(sub.def.description.length <= 100);
  const handle = createCamelHandler({ subcommands: [sub], rest });
  const invoke = () => answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "invite", []));
  const reply = await invoke();
  assert.equal(reply.data.flags, MessageFlags.EPHEMERAL);
  assert.match(reply.data.content!, /https:\/\/bots.example\/r\/ABCD2345/);
  assert.match(reply.data.content!, /You each get \d+ more when they publish their first bot\. Up to 10 friends a month\.\nEarned this month: 3 of 10$/);
  eligible = false;
  assert.equal((await invoke()).data.content, "Publish a bot first, then `/camel invite` gives you a link to invite friends.");
  covered = false;
  assert.equal((await invoke()).data.content, "Invites aren't open yet.");
  assert.equal(made, 2);
});

test("/camel add offers public bots already here, binds without a release and uses their consent link", async () => {
  const { bots, calls } = fakeBots();
  bots.alreadyHere = async (guild, user) => guild === GUILD && user !== ANA.id ? [{ id: "public1", name: "guest", app: null, public: true,
    grant: `https://bots.test/b/abcdefghij/add?guild=${GUILD}`, permissions: BOT_PERMISSIONS }] : [];
  bots.addPublic = async (user, bot, guild, channel) => { calls.push(`public ${user} ${bot} ${guild} ${channel}`); };
  bots.permissions = async () => BOT_PERMISSIONS | MODERATION_PERMISSIONS;
  const handle = createCamelHandler({ subcommands: [addCommand(bots)], rest });
  const choices = await answer(handle, interaction(InteractionType.AUTOCOMPLETE, "add", [{ name: "bot", value: "gu", focused: true }], { user: BO }));
  assert.deepEqual(choices.data.choices, [{ name: "guest (already here)", value: "public1" }]);
  const reply = await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "add", [{ name: "bot", value: "public1" }], { user: BO, app: BOT_PERMISSIONS | MODERATION_PERMISSIONS }));
  assert.deepEqual(calls, [`public ${BO.id} public1 ${GUILD} ${CHANNEL}`]);
  assert.equal(reply.data.components![0].components[0].url, `https://bots.test/b/abcdefghij/add?guild=${GUILD}`);
  await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "add", [{ name: "bot", value: "mochi1" }], { user: BO }));
  assert.equal(calls.length, 1, "another person's bot is unavailable without its row for this server");
  assert.deepEqual((await answer(handle, interaction(InteractionType.AUTOCOMPLETE, "add", [{ name: "bot", value: "", focused: true }], { user: BO, guild: false }))).data.choices, []);
});

test("round 2: /camel add uses public consent even for the bot's owner", async () => {
  const { bots, calls } = fakeBots();
  bots.alreadyHere = async () => [{ id: "mochi1", name: "mochi", app: null, public: true, permissions: BOT_PERMISSIONS }];
  bots.addPublic = async (user, bot, guild, channel) => { calls.push(`public ${user} ${bot} ${guild} ${channel}`); };
  const handle = createCamelHandler({ subcommands: [addCommand(bots)], rest });
  await answer(handle, interaction(InteractionType.APPLICATION_COMMAND, "add", [{ name: "bot", value: "mochi1" }], { user: ANA, permissions: MANAGE_CHANNELS }));
  assert.deepEqual(calls, [`public ${ANA.id} mochi1 ${GUILD} ${CHANNEL}`]);
});
