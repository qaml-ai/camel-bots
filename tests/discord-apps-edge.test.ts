// The Discord edge for bring-your-own apps: their bots' top-level global commands, moving a bot between the shared app
// and its own, and the per-app interactions endpoint (verified with each app's key, routed to its one bot).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { CommandEvent, InteractionEvent } from "../src/types.ts";
import {
  APP_NOT_READY, CommandRegistrar, DiscordApps, DiscordRest, LocalTokenVault, MemoryBotDirectory, NOT_AVAILABLE, NOT_OURS, PgBotDirectory,
  DiscordTimeoutError, MoveIncomplete, RateLimitedError, appCommands, bindBot, createAppInteractionHandler, moveBot, releaseBot, removeBot, syncAppCommands, type BotProfile,
} from "../src/discord/index.ts";
import { FakeApps, FakeRest, ed25519, signRequest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const SHARED = "500000000000000001";
const ANA = "300000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: ANA, username: "ana", global_name: "Ana" };

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
const rest = await new FakeRest().start();
const fakes = new FakeApps();
/** The shared app's guild commands, by guild. */
const shared = new Map<string, any[]>();
rest.handler = async req => {
  const guild = /^\/applications\/\d+\/guilds\/(\d+)\/commands(?:\/(\d+))?$/.exec(req.path);
  if (guild && req.headers.authorization === "Bot shared-token") {
    const list = shared.get(guild[1]) ?? [];
    shared.set(guild[1], list);
    if (req.method === "GET") return { body: list };
    if (req.method === "POST") { const command = { ...req.body, id: rest.nextId() }; list.push(command); return { body: command }; }
    if (req.method === "DELETE") { list.splice(list.findIndex(c => c.id === guild[2]), 1); return { status: 204 }; }
    if (req.method === "PATCH") { Object.assign(list.find(c => c.id === guild[2]), req.body); return { body: {} }; }
  }
  return fakes.handle(req);
};
after(async () => { await rest.stop(); await pg?.close(); });
beforeEach(async () => {
  rest.requests.length = 0;
  shared.clear();
  if (!pg) return;
  await pg.db.query("delete from discord_bots");
  await pg.db.query("delete from discord_apps");
  await pg.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
});

const manifest = {
  commands: [
    { name: "roll", description: "Roll a die", options: [{ name: "note", description: "A note", type: "string" as const }, { name: "sides", description: "Sides", type: "integer" as const, required: true }] },
    { name: "feedback", description: "Tell us", modal: { title: "Feedback", fields: [{ id: "text", label: "What's up?" }] } },
  ],
};

test("a bring-your-own app's commands are the manifest's, top-level, for servers only", () => {
  const defs = appCommands({ id: "mochi", name: "mochi" }, manifest);
  assert.deepEqual(defs.map(def => [def.name, def.contexts, def.integration_types, def.options.map(option => option.name)]), [
    ["roll", [0], [0], ["sides", "note"]],
    ["feedback", [0], [0], []],
  ]);
  assert.throws(() => appCommands({ id: "mochi", name: "mochi" }, { commands: [{ name: "Bad Name", description: "x" }] }), /lowercase/);
});

test("syncing an app's commands overwrites them only when they differ", async () => {
  const app = fakes.add();
  const appRest = new DiscordRest({ token: app.token, baseUrl: rest.url });
  const profile: BotProfile = { id: "mochi", name: "mochi", app: app.id };
  assert.deepEqual(await syncAppCommands(appRest, app.id, profile, manifest), { changed: true });
  assert.deepEqual(app.commands.map(c => c.name), ["roll", "feedback"]);
  const ids = app.commands.map(c => c.id);
  assert.deepEqual(await syncAppCommands(appRest, app.id, profile, manifest), { changed: false });
  assert.equal(rest.find("PUT", `/applications/${app.id}/commands`).length, 1);
  await syncAppCommands(appRest, app.id, profile, { commands: [manifest.commands[0]!, { name: "hello", description: "Hi" }] });
  assert.deepEqual(app.commands.map(c => c.name), ["roll", "hello"]);
  assert.equal(app.commands[0].id, ids[0], "a command that stays keeps its id");
  await syncAppCommands(appRest, app.id, profile, null);
  assert.deepEqual(app.commands, []);
});

test("moving a bot to its own app and back moves its commands, and releases go where it is", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const sharedRest = new DiscordRest({ token: "shared-token", baseUrl: rest.url });
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: SHARED, apiBase: rest.url });
  const admin = { directory, registrar: new CommandRegistrar({ rest: sharedRest, applicationId: SHARED, directory }), apps };
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);

  await directory.upsertBot({ id: "mochi", name: "mochi", description: "A cat" });
  await directory.bind("mochi", GUILD, [CHANNEL]);
  await releaseBot(admin, "mochi", manifest);
  assert.deepEqual(shared.get(GUILD)!.map(c => [c.name, c.options.map((o: any) => o.name)]), [["mochi", ["roll", "feedback"]]]);

  await moveBot(admin, "mochi", app.id);
  assert.deepEqual(shared.get(GUILD), [], "its command left the shared app's guild");
  assert.deepEqual(app.commands.map(c => c.name), ["roll", "feedback"]);
  assert.equal((await directory.bot("mochi"))!.app, app.id);

  const before = rest.requests.length;
  await releaseBot(admin, "mochi", { commands: [{ name: "hello", description: "Hi" }] });
  await bindBot(admin, "mochi", GUILD, [CHANNEL, "200000000000000002"]);
  assert.deepEqual(app.commands.map(c => c.name), ["hello"]);
  assert.equal(rest.requests.slice(before).filter(r => r.headers.authorization === "Bot shared-token").length, 0, "the shared app is not asked anything");

  // Another bot can't take the same app.
  await directory.upsertBot({ id: "rex", name: "rex" });
  await assert.rejects(moveBot(admin, "rex", app.id), /already serves another bot/);

  await moveBot(admin, "mochi", null);
  assert.deepEqual(app.commands, [], "its commands left its app");
  assert.deepEqual(shared.get(GUILD)!.map(c => c.name), ["mochi"]);

  // A bot deleted under its own app takes its commands with it; the app stays, serving nothing.
  await moveBot(admin, "mochi", app.id);
  await removeBot(admin, "mochi");
  assert.deepEqual(app.commands, []);
  assert.equal((await apps.find(app.id))!.bot, null);

  // An app whose token stopped working can't take a bot.
  await directory.upsertBot({ id: "kit", name: "kit" });
  await pg!.db.query("update discord_apps set status = 'needs_token'");
  await assert.rejects(moveBot(admin, "kit", app.id), /needs a new bot token/);
  assert.equal((await directory.bot("kit"))!.app, undefined);
});

test("a move whose app sync fails stands, its servers drop it all the same, and moving it there again repairs it", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const sharedRest = new DiscordRest({ token: "shared-token", baseUrl: rest.url });
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: SHARED, apiBase: rest.url });
  const admin = { directory, registrar: new CommandRegistrar({ rest: sharedRest, applicationId: SHARED, directory }), apps };
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.bind("mochi", GUILD, [CHANNEL]);
  await releaseBot(admin, "mochi", manifest);

  const working = rest.handler;
  rest.handler = req => req.path === `/applications/${app.id}/commands` ? { status: 400, body: { message: "Nope", code: 0 } } : working(req);
  try { await assert.rejects(moveBot(admin, "mochi", app.id), /400/); }
  finally { rest.handler = working; }
  assert.equal((await directory.bot("mochi"))!.app, app.id, "the move stands");
  assert.deepEqual(shared.get(GUILD), [], "its command left the shared app's guild all the same");
  assert.equal(app.commands.length, 0);
  // Moving it where it is syncs its commands there again, sending only what differs.
  await moveBot(admin, "mochi", app.id);
  assert.deepEqual(app.commands.map(c => c.name), ["roll", "feedback"]);
  const puts = rest.find("PUT", `/applications/${app.id}/commands`).length;
  await moveBot(admin, "mochi", app.id);
  assert.equal(rest.find("PUT", `/applications/${app.id}/commands`).length, puts);
});

test("servers without the shared app stop no move; an old app that keeps its commands leaves the move standing", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const sharedRest = new DiscordRest({ token: "shared-token", baseUrl: rest.url });
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: SHARED, apiBase: rest.url });
  const admin = { directory, registrar: new CommandRegistrar({ rest: sharedRest, applicationId: SHARED, directory }), apps };
  const [first, second] = [fakes.add({ owner: ANA }), fakes.add({ owner: ANA })];
  for (const app of [first, second]) await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await moveBot(admin, "mochi", first.id);
  await releaseBot(admin, "mochi", manifest);
  // A server where only its own app is: the shared app gets Missing Access for its commands there.
  const lonely = "100000000000000009";
  await directory.bind("mochi", lonely, [CHANNEL]);
  const working = rest.handler;
  const missing = (req: { path: string }) => req.path.startsWith(`/applications/${SHARED}/guilds/${lonely}/`) ? { status: 403, body: { message: "Missing Access", code: 50001 } } : undefined;
  rest.handler = async req => missing(req) ?? working(req);
  try {
    const moved = await moveBot(admin, "mochi", second.id);
    assert.deepEqual(moved.map(result => [result.guild, !!result.skipped]), [[lonely, true]]);
    assert.deepEqual([first.commands.length, second.commands.map(c => c.name)], [0, ["roll", "feedback"]]);
    // Moved there again (a retry): a resync, which the server doesn't stop either.
    await moveBot(admin, "mochi", second.id);
    // Back to the shared app, which isn't in that server, and onto an app again.
    await moveBot(admin, "mochi", null);
    assert.equal(second.commands.length, 0);
    await moveBot(admin, "mochi", first.id);
    assert.deepEqual(first.commands.map(c => c.name), ["roll", "feedback"]);

    // The old app's commands can't be removed: every other step still happens, and the move stands.
    rest.handler = async req => missing(req) ?? (req.path === `/applications/${first.id}/commands` ? { status: 400, body: { message: "Nope", code: 0 } } : working(req));
    await assert.rejects(moveBot(admin, "mochi", second.id), (error: unknown) => error instanceof MoveIncomplete && error.step === "old app" && /Nope/.test(error.message));
    assert.equal((await directory.bot("mochi"))!.app, second.id);
    assert.deepEqual(second.commands.map(c => c.name), ["roll", "feedback"]);
  } finally {
    rest.handler = working;
  }
});

test("a guild gone is skipped; any other failure syncing the shared app's guilds still lets the move's other steps run", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  // Short timeouts, for a guild that never answers.
  const sharedRest = new DiscordRest({ token: "shared-token", baseUrl: rest.url, timeoutMs: 300, deadlineMs: 2_000, maxRetries: 0 });
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: SHARED, apiBase: rest.url });
  const admin = { directory, registrar: new CommandRegistrar({ rest: sharedRest, applicationId: SHARED, directory }), apps };
  const [first, second] = [fakes.add({ owner: ANA }), fakes.add({ owner: ANA })];
  for (const app of [first, second]) await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await releaseBot(admin, "mochi", manifest);
  const [gone, denied, silent] = ["100000000000000011", "100000000000000012", "100000000000000013"];
  const working = rest.handler;
  rest.handler = async req => {
    const guild = new RegExp(`^/applications/${SHARED}/guilds/(\\d+)/`).exec(req.path)?.[1];
    if (guild === gone) return { status: 404, body: { message: "Unknown Guild", code: 10004 } };
    if (guild === denied) return { status: 403, body: { message: "Missing Permissions", code: 50013 } };
    if (guild === silent) return { hang: true };
    return working(req);
  };
  try {
    // A guild that no longer exists: skipped, like one the shared app isn't in.
    await directory.bind("mochi", gone, [CHANNEL]);
    const moved = await moveBot(admin, "mochi", first.id);
    assert.deepEqual(moved.map(result => [result.guild, !!result.skipped]), [[gone, true]]);
    assert.deepEqual(first.commands.map(c => c.name), ["roll", "feedback"]);
    // Another 403 (not Missing Access) is a failure, but the move stands and its apps are synced all the same.
    await directory.bind("mochi", denied, [CHANNEL]);
    await assert.rejects(moveBot(admin, "mochi", second.id), (error: unknown) => error instanceof MoveIncomplete && error.step === "servers" && /50013/.test(error.message));
    assert.equal((await directory.bot("mochi"))!.app, second.id);
    assert.deepEqual([first.commands.length, second.commands.map(c => c.name)], [0, ["roll", "feedback"]]);
    // So is a failure that isn't Discord's answer at all (a guild that never answers).
    await directory.unbind("mochi", denied);
    await directory.bind("mochi", silent, [CHANNEL]);
    await assert.rejects(moveBot(admin, "mochi", first.id), (error: unknown) => error instanceof MoveIncomplete && error.step === "servers" && error.cause instanceof DiscordTimeoutError);
    assert.deepEqual([(await directory.bot("mochi"))!.app, first.commands.length, second.commands.length], [first.id, 2, 0]);
  } finally {
    rest.handler = working;
  }
});

test("one guild failing to sync keeps no other behind; the first failure is thrown after", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const admin = { directory, registrar: new CommandRegistrar({ rest: new DiscordRest({ token: "shared-token", baseUrl: rest.url, maxRetries: 0 }), applicationId: SHARED, directory }) };
  // Synced first (guilds go in id order), and refused.
  const failing = "100000000000000000";
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.bind("mochi", failing, [CHANNEL]);
  await directory.bind("mochi", GUILD, [CHANNEL]);
  const working = rest.handler;
  rest.handler = async req => req.path.startsWith(`/applications/${SHARED}/guilds/${failing}/`) ? { status: 403, body: { message: "Missing Permissions", code: 50013 } } : working(req);
  try {
    await assert.rejects(releaseBot(admin, "mochi", manifest), /50013/);
    assert.deepEqual(shared.get(GUILD)!.map(c => c.name), ["mochi"], "the guild after it is synced all the same");
  } finally {
    rest.handler = working;
  }
});

test("Discord not answering, or limiting all of the bot's requests, stops a bot's sync there; one server's limit doesn't", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  // A client of its own each time: one remembers a limit it was told.
  const admin = () => ({ directory, registrar: new CommandRegistrar({ rest: new DiscordRest({ token: "shared-token", baseUrl: rest.url, timeoutMs: 300, deadlineMs: 2_000, maxRetries: 0 }), applicationId: SHARED, directory }) });
  // Synced in id order: the first one is in trouble.
  const [first, second, third] = ["100000000000000020", "100000000000000021", "100000000000000022"];
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  for (const guild of [first, second, third]) await directory.bind("mochi", guild, [CHANNEL]);
  const working = rest.handler;
  const limited = (global: boolean) => ({ status: 429, headers: { "retry-after": "60", ...(global ? { "x-ratelimit-global": "true" } : {}) }, body: { message: "You are being rate limited.", retry_after: 60, global } });
  const cases = [
    // The guilds after it aren't tried: each would wait as long, or be refused the same.
    { trouble: { hang: true }, thrown: (error: unknown) => error instanceof DiscordTimeoutError, stopped: "timeout" },
    { trouble: limited(true), thrown: (error: unknown) => error instanceof RateLimitedError && error.global, stopped: "global rate limit" },
    // Commands are limited per server (a day's creates, say): the others go on, and the limit is thrown after.
    { trouble: limited(false), thrown: (error: unknown) => error instanceof RateLimitedError && !error.global, stopped: null },
  ];
  for (const { trouble, thrown, stopped } of cases) {
    rest.handler = async req => req.path.startsWith(`/applications/${SHARED}/guilds/${first}/`) ? trouble : working(req);
    rest.requests.length = 0;
    const lines: string[] = [];
    const error = console.error;
    console.error = (line: string) => void lines.push(line);
    const started = Date.now();
    try { await assert.rejects(releaseBot(admin(), "mochi", manifest), thrown); }
    finally {
      console.error = error;
      rest.handler = working;
    }
    assert.ok(Date.now() - started < 1_000, String(stopped));
    const later = rest.requests.filter(request => request.path.includes(second) || request.path.includes(third));
    if (stopped) {
      assert.deepEqual(later, [], stopped);
      assert.deepEqual(lines.map(line => JSON.parse(line)), [{ type: "register_bot_stopped", bot: "mochi", after: first, reason: stopped, notAttempted: [second, third] }]);
    } else {
      assert.ok(later.length > 0);
      assert.deepEqual([second, third].map(guild => shared.get(guild)?.map(c => c.name)), [["mochi"], ["mochi"]]);
      assert.deepEqual(lines, []);
    }
  }
  // Discord back: every guild is synced.
  await releaseBot(admin(), "mochi", manifest);
  assert.deepEqual([first, second, third].map(guild => shared.get(guild)?.map(c => c.name)), [["mochi"], ["mochi"], ["mochi"]]);
});

test("an app's interactions are verified with its own key and go to its one bot", async () => {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setManifest("mochi", { commands: [...manifest.commands, { name: "secret", description: "Shh", ephemeral: true }, { name: "purge", description: "Mods", requires: ["manageMessages"] }] });
  const app = { id: "700000000000000101", keys: ed25519() };
  await directory.setApp("mochi", app.id);
  let ready = true;
  const dispatched: Array<CommandEvent | InteractionEvent> = [];
  const handle = createAppInteractionHandler({
    directory, rest: new DiscordRest({ token: "shared-token", baseUrl: rest.url }), dispatch: event => { dispatched.push(event); }, onError: () => {},
    app: async id => id === app.id ? { publicKey: app.keys.publicKeyHex, ready, bot: await directory.appBot(id) } : null,
  });
  const post = async (interaction: object, keys = app.keys, id = app.id) => {
    const body = JSON.stringify(interaction);
    const response = await handle(new Request(`http://node/interactions/${id}`, { method: "POST", body, headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) } }), id);
    return { status: response.status, body: response.headers.get("content-type")?.includes("json") ? await response.json() : await response.text() };
  };
  const base = () => ({ id: snowflake(), application_id: app.id, token: `tok-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER } });

  assert.deepEqual(await post({ ...base(), type: 1 }), { status: 200, body: { type: 1 } });
  assert.equal((await post({ ...base(), type: 1 }, ed25519())).status, 401, "another key's signature");
  assert.equal((await post({ ...base(), type: 1 }, app.keys, "700000000000000999")).status, 404, "an app we don't know");

  // A top-level command, with its options.
  const roll = { ...base(), type: 2, data: { id: "1", name: "roll", type: 1, options: [{ name: "sides", type: 4, value: 20 }] } };
  assert.deepEqual(await post(roll), { status: 200, body: { type: 5 } });
  assert.deepEqual(dispatched.map(e => [e.kind, e.bot, (e as CommandEvent).name, (e as CommandEvent).options]), [["command", "mochi", "roll", { sides: 20 }]]);
  assert.deepEqual((await post({ ...base(), type: 2, data: { id: "1", name: "secret", type: 1 } })).body, { type: 5, data: { flags: 64 } });
  assert.equal((await post({ ...base(), type: 2, data: { id: "1", name: "gone", type: 1 } })).body.data.content, NOT_AVAILABLE);
  // A command's requires holds whatever Discord's own check let through (a server's Integrations settings, a stale registration).
  assert.equal((await post({ ...base(), type: 2, member: { user: USER, permissions: "0" }, data: { id: "1", name: "purge", type: 1 } })).body.data.content, "You need Manage Messages to use this command.");
  // A user option's id is resolved to their name.
  await post({ ...base(), type: 2, data: { id: "1", name: "roll", type: 1, options: [{ name: "sides", type: 4, value: 6 }], resolved: { users: { [ANA]: USER } } } });
  assert.deepEqual((dispatched.pop() as CommandEvent).resolved, { users: { [ANA]: { id: ANA, name: "Ana" } } });
  // Its modal command opens the form; the form's submit is the bot's.
  const opened = await post({ ...base(), type: 2, data: { id: "1", name: "feedback", type: 1 } });
  assert.equal(opened.body.type, 9);
  assert.equal(opened.body.data.custom_id, "m:mochi:feedback");
  await post({ ...base(), type: 5, data: { custom_id: "m:mochi:feedback", components: [{ type: 18, component: { type: 4, custom_id: "text", value: "Great" } }] } });
  assert.deepEqual((dispatched.at(-1) as InteractionEvent).fields, { text: "Great" });
  // Its buttons; another bot's custom ids never route through this app.
  await post({ ...base(), type: 3, message: { id: snowflake() }, data: { custom_id: "b:mochi:add-one", component_type: 2 } });
  assert.equal((dispatched.at(-1) as InteractionEvent).customId, "add-one");
  assert.equal((await post({ ...base(), type: 3, message: { id: snowflake() }, data: { custom_id: "b:rex:add-one", component_type: 2 } })).body.data.content, NOT_OURS);
  assert.equal(dispatched.length, 4);

  // An app that needs its owner still answers PING, and tells users plainly.
  ready = false;
  assert.deepEqual((await post({ ...base(), type: 1 })).body, { type: 1 });
  assert.equal((await post(roll)).body.data.content, APP_NOT_READY);
  assert.equal(dispatched.length, 4);
});
