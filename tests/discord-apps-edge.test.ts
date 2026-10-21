// The Discord edge for bring-your-own apps: their bots' top-level global commands, moving a bot between the shared app
// and its own, and the per-app interactions endpoint (verified with each app's key, routed to its one bot).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { avatarUrl } from "../src/discord/api.ts";
import { randomBytes } from "node:crypto";
import type { CommandEvent, InteractionEvent } from "../src/types.ts";
import {
  APP_NOT_READY, CommandRegistrar, DiscordApps, DiscordRest, LocalTokenVault, MemoryBotDirectory, NOT_AVAILABLE, NOT_OURS, PgBotDirectory,
  DiscordApiError, DiscordTimeoutError, MoveIncomplete, RateLimitedError, appCommands, botPermissions, installLinkUpdate, BOT_PERMISSIONS, MODERATION_PERMISSIONS, registrationDetail, bindBot, createAppInteractionHandler, moveBot, releaseBot, removeBot, syncAppCommands, type BotProfile,
} from "../src/discord/index.ts";
import { manifestProblems } from "../src/discord/commands.ts";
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
  // `dms`: in DMs with the bot too (#292); a group only when all of its commands are.
  const dms = appCommands({ id: "mochi", name: "mochi" }, { commands: [
    { name: "ping", description: "Pong", dms: true },
    { name: "add", description: "Add", group: "notes", dms: true }, { name: "list", description: "List", group: "notes", dms: true },
    { name: "kick", description: "Kick", group: "mod", dms: true }, { name: "ban", description: "Ban", group: "mod" },
  ] });
  assert.deepEqual(dms.map(def => [def.name, def.contexts]), [["ping", [0, 1]], ["notes", [0, 1]], ["mod", [0]]]);
  assert.deepEqual(manifestProblems({ commands: [{ name: "purge", description: "x", dms: true, requires: ["manageMessages"] }] }), ["commands[0] (purge): a command with requires can't be used in DMs (dms)"]);
  assert.deepEqual(manifestProblems({ commands: [{ name: "ping", description: "x", dms: "yes" as never }] }), ["commands[0] (ping): dms must be a boolean"]);
});

test("syncing an app's commands overwrites them only when they differ", async () => {
  const app = fakes.add();
  const appRest = new DiscordRest({ token: app.token, baseUrl: rest.url });
  const profile: BotProfile = { id: "mochi", name: "mochi", app: app.id };
  assert.deepEqual(await syncAppCommands(appRest, app.id, profile, manifest), { changed: true, entryPoint: null, drift: { missing: ["roll", "feedback"], extra: [], changed: [] } });
  assert.deepEqual(app.commands.map(c => c.name), ["roll", "feedback"]);
  const ids = app.commands.map(c => c.id);
  assert.deepEqual(await syncAppCommands(appRest, app.id, profile, manifest), { changed: false, entryPoint: null });
  assert.equal(rest.find("PUT", `/applications/${app.id}/commands`).length, 1);
  // A release's new command, and one it dropped: what the overwrite put right is said, by name.
  const release = await syncAppCommands(appRest, app.id, profile, { commands: [{ ...manifest.commands[0]!, description: "Roll again" }, { name: "hello", description: "Hi" }] });
  assert.deepEqual(release.drift, { missing: ["hello"], extra: ["feedback"], changed: ["roll"] });
  assert.deepEqual(app.commands.map(c => c.name), ["roll", "hello"]);
  assert.equal(app.commands[0].id, ids[0], "a command that stays keeps its id");
  await syncAppCommands(appRest, app.id, profile, null);
  assert.deepEqual(app.commands, []);
});

test("commands Discord keeps in another shape than sent are overwritten once, not at every check, until either side changes", async () => {
  const app = fakes.add();
  const appRest = new DiscordRest({ token: app.token, baseUrl: rest.url });
  const profile: BotProfile = { id: "mochi", name: "mochi", app: app.id };
  const settled = new Map();
  // As Discord might: it keeps an attachment option's file group as the extensions in it.
  const handler = rest.handler;
  rest.handler = async req => {
    const answer = await handler(req);
    if (req.method === "PUT" && req.path === `/applications/${app.id}/commands`) {
      for (const option of app.commands.flatMap(c => c.options ?? [])) if (option.file_types) option.file_types = [".png", ".jpg"];
      return { body: app.commands };
    }
    return answer;
  };
  const logged: string[] = [];
  const log = console.log;
  console.log = (line: string) => { logged.push(line); };
  try {
    const photo = { commands: [{ name: "photo", description: "Post a photo", options: [{ name: "file", description: "The photo", type: "attachment" as const, fileTypes: ["image"] }] }] };
    assert.equal((await syncAppCommands(appRest, app.id, profile, photo, settled)).changed, true);
    assert.deepEqual(await syncAppCommands(appRest, app.id, profile, photo, settled), { changed: false, entryPoint: null });
    assert.deepEqual(await syncAppCommands(appRest, app.id, profile, photo, settled), { changed: false, entryPoint: null });
    assert.equal(rest.find("PUT", `/applications/${app.id}/commands`).length, 1);
    const reshaped = logged.map(line => JSON.parse(line)).filter(entry => entry.type === "app_commands_reshaped");
    assert.equal(reshaped.length, 1);
    assert.match(reshaped[0].sent, /"image"/);
    assert.match(reshaped[0].kept, /\.png/);
    // The bot wanting something else is sent at once.
    await syncAppCommands(appRest, app.id, profile, { commands: [...photo.commands, { name: "hello", description: "Hi" }] }, settled);
    assert.equal(rest.find("PUT", `/applications/${app.id}/commands`).length, 2);
    // So is someone else changing them on Discord.
    app.commands = app.commands.filter(c => c.name !== "hello");
    await syncAppCommands(appRest, app.id, profile, { commands: [...photo.commands, { name: "hello", description: "Hi" }] }, settled);
    assert.equal(rest.find("PUT", `/applications/${app.id}/commands`).length, 3);
  } finally {
    console.log = log;
    rest.handler = handler;
  }
});

test("Discord dropping invisible characters and answering file types in any order isn't a change", async () => {
  const app = fakes.add();
  const appRest = new DiscordRest({ token: app.token, baseUrl: rest.url });
  const profile: BotProfile = { id: "mochi", name: "mochi", app: app.id };
  // As Discord does: "🖍️" kept as "🖍", "🐈‍⬛" as "🐈⬛", and an attachment's file types in another order at every answer.
  const handler = rest.handler;
  let turn = 0;
  rest.handler = async req => {
    const answer = await handler(req);
    if (req.path !== `/applications/${app.id}/commands`) return answer;
    for (const command of app.commands) {
      command.description = command.description.replace(/[\uFE0F\u200D]/g, "");
      for (const option of command.options ?? []) {
        for (const choice of option.choices ?? []) choice.name = choice.name.replaceAll("\uFE0F", "");
        if (option.file_types) option.file_types = [...option.file_types.slice(++turn % option.file_types.length), ...option.file_types.slice(0, turn % option.file_types.length)];
      }
    }
    return { body: app.commands };
  };
  try {
    const manifest = { commands: [
      { name: "draw", description: "🖍️ Draw a 🐈‍⬛", options: [{ name: "style", description: "Look", type: "string" as const, choices: [{ name: "🖥️ Screen", value: "screen" }] }] },
      { name: "load", description: "Load a schematic", options: [{ name: "file", description: "The file", type: "attachment" as const, fileTypes: [".lite", ".litematic", ".schematic"] }] },
    ] };
    assert.equal((await syncAppCommands(appRest, app.id, profile, manifest, new Map())).changed, true);
    for (let check = 0; check < 3; check++) assert.deepEqual(await syncAppCommands(appRest, app.id, profile, manifest, new Map()), { changed: false, entryPoint: null });
    assert.equal(rest.find("PUT", `/applications/${app.id}/commands`).length, 1);
  } finally {
    rest.handler = handler;
  }
});

/**
 * Discord's documented rules for a bulk overwrite of global chat-input commands (Application Commands: "Registering a
 * Command", the limits and the name regex), as a dry run: every problem it would refuse the whole overwrite for.
 */
function discordRefuses(defs: Array<Record<string, any>>): string[] {
  const problems: string[] = [];
  const NAME = /^[-_\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$/u;
  const named = (at: string, def: { name?: unknown; description?: unknown }) => {
    if (typeof def.name !== "string" || !NAME.test(def.name) || def.name !== def.name.toLowerCase()) problems.push(`${at}: name`);
    if (typeof def.description !== "string" || [...def.description].length < 1 || [...def.description].length > 100) problems.push(`${at}: description`);
  };
  const total = (def: any): number => def.name.length + def.description.length
    + (def.options ?? []).reduce((n: number, o: any) => n + total(o), 0) + (def.choices ?? []).reduce((n: number, c: any) => n + c.name.length + String(c.value).length, 0);
  if (defs.length > 100) problems.push("more than 100 global chat-input commands");
  if (new Set(defs.map(d => d.name)).size !== defs.length) problems.push("two commands share a name");
  for (const def of defs) {
    const at = `/${def.name}`;
    named(at, def);
    if (def.type !== 1) problems.push(`${at}: type`);
    if (!def.contexts.every((c: number) => [0, 1, 2].includes(c)) || !def.integration_types.every((t: number) => [0, 1].includes(t))) problems.push(`${at}: contexts`);
    if ("default_member_permissions" in def && def.default_member_permissions !== null && !/^\d+$/.test(def.default_member_permissions)) problems.push(`${at}: permissions`);
    if (total(def) > 8000) problems.push(`${at}: over 8000 characters`);
    const options = def.options ?? [];
    if (options.length > 25) problems.push(`${at}: more than 25 options`);
    if (new Set(options.map((o: any) => o.name)).size !== options.length) problems.push(`${at}: two options share a name`);
    if (options.findIndex((o: any) => !o.required) < options.findLastIndex((o: any) => o.required)) problems.push(`${at}: a required option after an optional one`);
    for (const option of options) {
      named(`${at} ${option.name}`, option);
      if (![3, 4, 5, 6, 7, 8, 9, 10, 11].includes(option.type)) problems.push(`${at} ${option.name}: type`);
      if (option.choices) {
        if (![3, 4, 10].includes(option.type) || option.choices.length > 25) problems.push(`${at} ${option.name}: choices`);
        for (const choice of option.choices) {
          if ([...choice.name].length < 1 || [...choice.name].length > 100) problems.push(`${at} ${option.name}: a choice's name`);
          const ok = option.type === 3 ? typeof choice.value === "string" && choice.value.length >= 1 && choice.value.length <= 100
            : option.type === 4 ? Number.isSafeInteger(choice.value) : typeof choice.value === "number";
          if (!ok) problems.push(`${at} ${option.name}: a choice's value`);
        }
      }
    }
  }
  return problems;
}

test("dry run: a moderation bot's 25 commands (moxy-core's shape) are a bulk overwrite Discord takes; moderation changes nothing in it", () => {
  const user = (name = "user") => ({ name, description: "Who", type: "user" as const, required: true });
  const reason = { name: "reason", description: "Why (shown in the audit log)", type: "string" as const };
  const names = ["boosts", "close", "mute", "voteadd", "ban", "kick", "voteremove", "ticketpanel", "votes", "setmembers", "mediapost", "basefind", "review", "rules",
    "legit", "legitvotes", "welcometest", "eula", "update", "announce", "giveaway", "gcreate", "giveawayremove", "gremove", "embed"];
  const options: Record<string, any[]> = {
    ban: [user(), reason, { name: "days", description: "Delete their messages from the last N days", type: "integer", choices: [0, 1, 7].map(n => ({ name: `${n} days`, value: n })) }],
    kick: [reason, user()],
    mute: [user(), { name: "minutes", description: "For how long", type: "integer", required: true }, reason],
    voteadd: [user("member"), { name: "votes", description: "How many", type: "integer" }],
    voteremove: [user("member"), { name: "votes", description: "How many", type: "integer" }],
    giveaway: [{ name: "prize", description: "x".repeat(100), type: "string", required: true }, { name: "channel", description: "Where", type: "channel" }, { name: "winners", description: "How many", type: "number" }],
  };
  const commands = names.map(name => ({ name, description: `${name}: ${"🎉".repeat(20)}`.slice(0, 100), ...(options[name] ? { options: options[name] } : {}) }));
  const defs = appCommands({ id: "moxy", name: "moxy-core" }, { commands, moderation: true } as any);
  assert.equal(defs.length, 25);
  assert.deepEqual(discordRefuses(defs as any), []);
  assert.deepEqual(defs, appCommands({ id: "moxy", name: "moxy-core" }, { commands }), "moderation isn't part of what is registered");
  assert.ok(defs.every(def => def.default_member_permissions === null), "everyone sees them; the server's Integrations settings can hide them");
  const ban = defs.find(def => def.name === "ban")!;
  assert.deepEqual(discordRefuses([{ ...ban, name: "softban", options: [{ ...ban.options[1]! }, { ...ban.options[0]! }] }]), ["/softban: a required option after an optional one"], "the dry run does refuse");
});

test("Discord refusing a release's commands (one bad command fails the whole overwrite) leaves the old ones, and the bot page says so until a release goes through", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: SHARED, apiBase: rest.url });
  const admin = { directory, registrar: new CommandRegistrar({ rest: new DiscordRest({ token: "shared-token", baseUrl: rest.url }), applicationId: SHARED, directory }), apps };
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  await releaseBot(admin, "mochi", manifest);
  assert.deepEqual(app.commands.map(c => c.name), ["roll", "feedback"]);

  const working = rest.handler;
  // Discord refuses the overwrite as a whole for one command it won't take, and keeps what it had.
  rest.handler = async req => req.method === "PUT" && req.path === `/applications/${app.id}/commands` && req.body.some((c: any) => c.name === "ban")
    ? { status: 400, body: { code: 50035, message: "Invalid Form Body", errors: { 2: { description: { _errors: [{ code: "BASE_TYPE_BAD_LENGTH", message: "Must be between 1 and 100 in length." }] } } } } }
    : working(req);
  try {
    await assert.rejects(releaseBot(admin, "mochi", { commands: [...manifest.commands, { name: "ban", description: "Ban someone" }], moderation: true } as any), /50035/);
  } finally {
    rest.handler = working;
  }
  assert.deepEqual(app.commands.map(c => c.name), ["roll", "feedback"], "the old commands stay");
  assert.deepEqual((await apps.find(app.id))!.commandsProblem, {
    kind: "registration",
    detail: "Discord didn't take mochi's slash commands (Discord refused them: Must be between 1 and 100 in length.), so Discord still shows the ones it had before, and new ones are missing. camel tries again every 5 minutes; publishing the bot again tries now.",
  });
  // An endpoint problem isn't the release's to clear.
  await releaseBot(admin, "mochi", { commands: [...manifest.commands, { name: "ban", description: "Ban someone" }] });
  assert.deepEqual(app.commands.map(c => c.name), ["roll", "feedback", "ban"]);
  assert.equal((await apps.find(app.id))!.commandsProblem, null, "cleared once a release goes through");
  await apps.setCommandsProblem(app.id, (await apps.find(app.id))!.generation, { kind: "endpoint", detail: "elsewhere" });
  await releaseBot(admin, "mochi", manifest);
  assert.equal((await apps.find(app.id))!.commandsProblem?.kind, "endpoint");
});

/** The Activity entry point Discord makes for an app when Activities are switched on, as its GET of commands shows it. */
const entryPoint = (app: { id: string }) => ({
  id: "1400000000000000001", application_id: app.id, version: "1400000000000000002", type: 4, name: "launch", description: "",
  handler: 2, integration_types: [0, 1], contexts: [0, 1, 2], dm_permission: true, nsfw: false, default_member_permissions: null,
});

test("an app's Activity entry point is kept, as Discord gave it, in every overwrite; it is never compared or removed", async () => {
  const app = fakes.add();
  const appRest = new DiscordRest({ token: app.token, baseUrl: rest.url });
  const profile: BotProfile = { id: "mochi", name: "mochi", app: app.id };
  const entry = entryPoint(app);
  app.commands = [structuredClone(entry)];
  assert.deepEqual((({ changed, entryPoint }) => ({ changed, entryPoint }))(await syncAppCommands(appRest, app.id, profile, manifest)), { changed: true, entryPoint: "launch" });
  const [put] = rest.find("PUT", `/applications/${app.id}/commands`);
  assert.deepEqual(put!.body.map((c: any) => c.name), ["roll", "feedback", "launch"]);
  assert.deepEqual(put!.body[2], entry, "the entry point goes back unchanged");
  assert.deepEqual(app.commands.find(c => c.type === 4), entry);
  // Only the bot's commands are compared: nothing to send while they match.
  assert.deepEqual(await syncAppCommands(appRest, app.id, profile, manifest), { changed: false, entryPoint: "launch" });
  assert.equal(rest.find("PUT", `/applications/${app.id}/commands`).length, 1);
  // The bot's commands gone (a move back to the camel app, a delete): the entry point stays.
  await syncAppCommands(appRest, app.id, profile, null);
  assert.deepEqual(app.commands, [entry]);
});

test("a release under an app with an Activity entry point goes through and keeps it; the bot page names it", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: SHARED, apiBase: rest.url });
  const admin = { directory, registrar: new CommandRegistrar({ rest: new DiscordRest({ token: "shared-token", baseUrl: rest.url }), applicationId: SHARED, directory }), apps };
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  app.commands = [entryPoint(app)];
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  await releaseBot(admin, "mochi", manifest);
  assert.deepEqual(app.commands.map(c => [c.name, c.type ?? 1]), [["roll", 1], ["feedback", 1], ["launch", 4]]);
  const found = (await apps.find(app.id))!;
  assert.deepEqual([found.entryPoint, found.commandsProblem], ["launch", null]);
  // What the edge verifies with while the database stalls.
  assert.ok((await apps.publicKeys()).some(([id, key]) => id === app.id && key === found.publicKey));
  // Without one (switched off in the portal), as before.
  app.commands = app.commands.filter(c => c.type !== 4);
  await releaseBot(admin, "mochi", { commands: [{ name: "hello", description: "Hi" }] });
  assert.deepEqual(app.commands.map(c => c.name), ["hello"]);
  assert.equal((await apps.find(app.id))!.entryPoint, null);
  // Removing the app (its bot moved away first) clears the bot's commands and keeps an entry point.
  app.commands.push(entryPoint(app));
  await moveBot(admin, "mochi", null);
  assert.deepEqual(app.commands.map(c => c.name), ["launch"]);
  await apps.remove(ANA, app.id);
  assert.deepEqual(app.commands.map(c => c.name), ["launch"]);
});

test("Discord's 50240 (an overwrite without the entry point) is said plainly", () => {
  const refused = new DiscordApiError("PUT", "PUT /applications/:id/commands", 400, { code: 50240, message: "You cannot remove this app's Entry Point command in a bulk update operation." });
  assert.equal(registrationDetail("protect-bot", refused),
    "Discord didn't take protect-bot's slash commands (Discord wants the app's Discord Activity entry point command kept in every update, and this one left it out), so Discord still shows the ones it had before, and new ones are missing. camel tries again every 5 minutes; publishing the bot again tries now.");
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

test("an app's own install link: both scopes and the bot's permissions on its guild install, added to what it has; a Custom URL stays", () => {
  const fresh = {
    integration_types_config: {
      "0": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } },
      "1": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } },
    },
  };
  assert.deepEqual(installLinkUpdate(fresh, BOT_PERMISSIONS), {
    kind: "update",
    body: {
      integration_types_config: {
        "0": { oauth2_install_params: { scopes: ["applications.commands", "bot"], permissions: String(BOT_PERMISSIONS) } },
        "1": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } },
      },
    },
  });
  const set = { integration_types_config: { "0": { oauth2_install_params: { scopes: ["bot", "applications.commands"], permissions: String(BOT_PERMISSIONS) } } } };
  assert.deepEqual(installLinkUpdate(set, BOT_PERMISSIONS), { kind: "current" });
  // A bot that now needs more gets it added; scopes and permissions the owner added stay, and nothing is taken away.
  const owners = { integration_types_config: { "0": { oauth2_install_params: { scopes: ["bot", "applications.commands", "guilds"], permissions: String(BOT_PERMISSIONS | 8n) } } } };
  assert.deepEqual(installLinkUpdate(owners, BOT_PERMISSIONS), { kind: "current" });
  const more = installLinkUpdate(owners, BOT_PERMISSIONS | MODERATION_PERMISSIONS);
  assert.equal(more.kind, "update");
  assert.deepEqual((more as any).body.integration_types_config["0"].oauth2_install_params,
    { scopes: ["bot", "applications.commands", "guilds"], permissions: String(BOT_PERMISSIONS | MODERATION_PERMISSIONS | 8n) });
  // No guild install yet (user install only), or no settings at all: the guild install is added; the user install stays.
  assert.deepEqual(installLinkUpdate({ integration_types_config: { "1": {} } }, BOT_PERMISSIONS), {
    kind: "update", body: { integration_types_config: { "1": {}, "0": { oauth2_install_params: { scopes: ["bot", "applications.commands"], permissions: String(BOT_PERMISSIONS) } } } },
  });
  assert.equal(installLinkUpdate({}, BOT_PERMISSIONS).kind, "update");
  assert.deepEqual(installLinkUpdate({ custom_install_url: "https://example.com/invite", ...fresh }, BOT_PERMISSIONS), { kind: "custom" });
});

test("a bot under its own app: its app's install link adds it with its permissions as it moves and releases; a refusal or a Custom URL stops nothing", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const sharedRest = new DiscordRest({ token: "shared-token", baseUrl: rest.url });
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: SHARED, apiBase: rest.url });
  const admin = { directory, registrar: new CommandRegistrar({ rest: sharedRest, applicationId: SHARED, directory }), apps };
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  const userInstall = structuredClone(app.installConfig["1"]);
  const guildInstall = () => app.installConfig["0"].oauth2_install_params;
  const installPatches = () => rest.find("PATCH", "/applications/@me").filter(req => req.body.integration_types_config !== undefined).length;

  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await releaseBot(admin, "mochi", manifest);
  await moveBot(admin, "mochi", app.id);
  assert.deepEqual(guildInstall(), { scopes: ["applications.commands", "bot"], permissions: String(botPermissions(null)) });
  assert.deepEqual(app.installConfig["1"], userInstall, "its user install stays");
  // The same again sends nothing.
  const patches = installPatches();
  await releaseBot(admin, "mochi", manifest);
  assert.equal(installPatches(), patches);

  // A release that moderates asks for more.
  const moderating = { ...manifest, moderation: true };
  await releaseBot(admin, "mochi", moderating);
  assert.equal(guildInstall().permissions, String(botPermissions(moderating)));
  assert.equal(BigInt(guildInstall().permissions) & MODERATION_PERMISSIONS, MODERATION_PERMISSIONS);

  // Discord refusing the install settings fails no release; its commands still go.
  const working = rest.handler;
  rest.handler = req => req.method === "PATCH" && req.path === "/applications/@me" && req.body.integration_types_config ? { status: 400, body: { message: "Nope", code: 50035 } } : working(req);
  try {
    app.installConfig = { "0": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } } };
    await releaseBot(admin, "mochi", { commands: [{ name: "hello", description: "Hi" }] });
    assert.deepEqual(app.commands.map(c => c.name), ["hello"]);
  } finally { rest.handler = working; }

  // A Custom URL is the owner's: left as it is.
  app.customInstallUrl = "https://example.com/add-mochi";
  const before = installPatches();
  await releaseBot(admin, "mochi", manifest);
  assert.equal(installPatches(), before);
  assert.deepEqual(guildInstall(), { scopes: ["applications.commands"], permissions: "0" });
  app.customInstallUrl = null;

  // Leaving the app (or being deleted) leaves its install link alone.
  await releaseBot(admin, "mochi", manifest);
  const left = installPatches();
  await moveBot(admin, "mochi", null);
  assert.equal(installPatches(), left);
});

test("a release with a userInstall command turns the app's user install on before its commands go, which then reach people's accounts", { skip }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const sharedRest = new DiscordRest({ token: "shared-token", baseUrl: rest.url });
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: SHARED, apiBase: rest.url });
  const admin = { directory, registrar: new CommandRegistrar({ rest: sharedRest, applicationId: SHARED, directory }), apps };
  const app = fakes.add({ owner: ANA });
  // Guild install only, as an app whose owner switched its user install off.
  app.installConfig = { "0": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } } };
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await moveBot(admin, "mochi", app.id);
  await releaseBot(admin, "mochi", manifest);
  assert.equal(app.installConfig["1"], undefined, "no user install without a userInstall command");
  rest.requests.length = 0;
  await releaseBot(admin, "mochi", { commands: [...manifest.commands, { name: "card", description: "Your card", userInstall: true }] });
  assert.deepEqual(app.installConfig["1"], { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } });
  assert.deepEqual(app.commands.find(c => c.name === "card")?.integration_types, [0, 1]);
  assert.deepEqual(app.commands.find(c => c.name === "roll")?.integration_types, [0]);
  const order = rest.requests.filter(req => (req.method === "PATCH" && req.path === "/applications/@me") || (req.method === "PUT" && /\/commands$/.test(req.path))).map(req => req.method);
  assert.deepEqual(order, ["PATCH", "PUT"], "the user install first, then the commands");
  // A later release without one leaves the user install as it is (never taken away).
  await releaseBot(admin, "mochi", manifest);
  assert.deepEqual(app.installConfig["1"], { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } });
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
  await directory.setManifest("mochi", {
    commands: [...manifest.commands, { name: "secret", description: "Shh", ephemeral: true }, { name: "purge", description: "Mods", requires: ["manageMessages"] }, { name: "ping", description: "Pong", dms: true }],
    modals: { join: { title: "Join", fields: [{ id: "name", label: "Name" }] } },
  });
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
  // In a DM with its bot (#292): a command with dms runs, with no server; one without isn't available there.
  const dm = () => ({ id: snowflake(), application_id: app.id, token: `tok-${snowflake()}`, channel_id: "200000000000000777", user: USER });
  assert.deepEqual(await post({ ...dm(), type: 2, data: { id: "1", name: "ping", type: 1 } }), { status: 200, body: { type: 5 } });
  const inDm = dispatched.pop() as CommandEvent;
  assert.deepEqual([inDm.name, inDm.guild, inDm.channel, inDm.user.id], ["ping", null, "200000000000000777", ANA]);
  assert.equal((await post({ ...dm(), type: 2, data: { id: "1", name: "roll", type: 1, options: [{ name: "sides", type: 4, value: 20 }] } })).body.data.content, NOT_AVAILABLE);
  // A command's requires holds whatever Discord's own check let through (a server's Integrations settings, a stale registration).
  assert.equal((await post({ ...base(), type: 2, member: { user: USER, permissions: "0" }, data: { id: "1", name: "purge", type: 1 } })).body.data.content, "You need Manage Messages to use this command.");
  // A user option's id is resolved to their name.
  await post({ ...base(), type: 2, data: { id: "1", name: "roll", type: 1, options: [{ name: "sides", type: 4, value: 6 }], resolved: { users: { [ANA]: USER } } } });
  assert.deepEqual((dispatched.pop() as CommandEvent).resolved, { users: { [ANA]: { id: ANA, name: "Ana", avatar: avatarUrl(USER) } } });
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
  // A button that opens one of its forms; another bot's form never.
  const form = await post({ ...base(), type: 3, message: { id: snowflake() }, data: { custom_id: "f:mochi:join:x", component_type: 2 } });
  assert.deepEqual([form.body.type, form.body.data.custom_id, form.body.data.title], [9, "f:mochi:join:x", "Join"]);
  assert.equal((await post({ ...base(), type: 3, message: { id: snowflake() }, data: { custom_id: "f:rex:join:x", component_type: 2 } })).body.data.content, NOT_OURS);
  await post({ ...base(), type: 5, message: { id: snowflake() }, data: { custom_id: "f:mochi:join:x", components: [{ type: 18, component: { type: 4, custom_id: "name", value: "Ana" } }] } });
  assert.deepEqual([(dispatched.at(-1) as InteractionEvent).customId, (dispatched.at(-1) as InteractionEvent).modal, (dispatched.at(-1) as InteractionEvent).fields], ["x", "join", { name: "Ana" }]);
  dispatched.pop();
  assert.equal(dispatched.length, 4);

  // An app that needs its owner still answers PING, and tells users plainly.
  ready = false;
  assert.deepEqual((await post({ ...base(), type: 1 })).body, { type: 1 });
  assert.equal((await post(roll)).body.data.content, APP_NOT_READY);
  assert.equal(dispatched.length, 4);
});
