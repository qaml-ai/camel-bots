// Postgres tests: run on the remote pool, never as a local pure test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./storage-helpers.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { appGuildRemoved } from "../src/discord/guilds.ts";
import { ServerCommands, chargeServerCommandNames, withServerCommandLock } from "../src/discord/server-commands.ts";
import { PreviewServerCommands } from "../src/app/preview-server-commands.ts";
import { PreviewServer } from "../src/app/preview-server.ts";
import { changesVia } from "../src/api/bot-changes.ts";
import type { BotsDeps } from "../src/api/bots.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import type { BotModal } from "../src/types.ts";
import type { DiscordRest, RequestOptions } from "../src/discord/rest.ts";
import type { DiscordApps } from "../src/discord/apps.ts";
import { CommandRegistrar } from "../src/discord/commands.ts";
import { releaseBot } from "../src/discord/admin.ts";

const BOT = "b0000000000000001", OTHER = "b0000000000000002";
const GUILD = "100000000000000001", G2 = "100000000000000002", USER = "200000000000000001", APP = "300000000000000001";
const command = { name: "rules", description: "Read the rules" };
const form: BotModal = { title: "Ticket", fields: [{ id: "question", label: "What happened?" }] };

async function fixture() {
  const { pool } = await testDatabase();
  const db = pool();
  const directory = new PgBotDirectory(db);
  await directory.guildInstalled(GUILD, "Cafe");
  await directory.guildInstalled(G2, "Other server");
  await db.query("insert into users (id, name) values ($1, 'Ana')", [USER]);
  for (const [bot, name] of [[BOT, "mochi"], [OTHER, "pebble"]]) {
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, USER]);
    await directory.createBot({ id: bot!, name: name! });
    await directory.bind(bot!, GUILD, []);
    await directory.bind(bot!, G2, []);
  }
  const queued: Array<{ bot: string; guild: string; revision: number }> = [];
  const store = new ServerCommands(db, async (_sql, bot, guild, revision) => { queued.push({ bot, guild, revision }); });
  const own = async () => {
    await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'Own', 'test', 'test', 'disabled')", [APP, USER]);
    await directory.setApp(BOT, APP);
  };
  return { db, pool, directory, store, queued, own };
}

test("replacements retain the other set, increment revisions, queue once and log names and the caller", async () => {
  const { db, store, queued } = await fixture();
  await store.replace(BOT, GUILD, USER, "commands", []);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.equal(queued.length, 0);
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [{ ...command, form: "ticket" }]), /Call setServerForms first/);
  const first = await changesVia("web", () => store.replace(BOT, GUILD, USER, "forms", { ticket: form }));
  const second = await changesVia("web", () => store.replace(BOT, GUILD, USER, "commands", [{ ...command, form: "ticket" }]));
  assert.ok(second.revision > first.revision);
  assert.deepEqual(second.forms, { ticket: form });
  assert.equal(second.updated_by, USER);
  assert.equal(second.synced_at, null);
  assert.equal(second.sync_error, null);
  await store.synced(BOT, GUILD, first.revision, "old omission");
  await store.failed(BOT, GUILD, first.revision, "old failure");
  assert.equal((await store.get(BOT, GUILD))!.synced_at, null);
  assert.equal((await store.get(BOT, GUILD))!.sync_error, null);
  const same = await store.replace(BOT, GUILD, USER, "forms", { ticket: { fields: form.fields, title: form.title } });
  assert.equal(same.revision, second.revision);
  assert.deepEqual(queued.map(job => job.revision), [first.revision, second.revision]);
  const { rows } = await db.query("select person, via, kind, detail from bot_changes where bot = $1 order by id", [BOT]);
  assert.deepEqual(rows, [
    { person: USER, via: "web", kind: "server_forms", detail: { guild: GUILD, names: ["ticket"] } },
    { person: USER, via: "web", kind: "server_commands", detail: { guild: GUILD, names: ["rules"] } },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /What happened|Read the rules/);
  assert.deepEqual(await store.read(BOT, G2), { commands: [], forms: {} });
  assert.deepEqual(await store.read(OTHER, GUILD), { commands: [], forms: {} });
  await store.read(BOT, GUILD);
  await store.replace(BOT, GUILD, USER, "commands", []);
  assert.deepEqual((await store.read(BOT, GUILD)).commands, []);
  await store.delete(BOT, GUILD);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.deepEqual(await store.read(BOT, GUILD), { commands: [], forms: {} });
});

test("removing a referenced form names the first stored command and changes nothing until that command is changed", async () => {
  const { db, directory, store, queued } = await fixture();
  // Removing a server override must not silently switch a stored command to the manifest's form.
  await directory.setManifest(BOT, { modals: { ticket: form, manifest: form } });
  await store.replace(BOT, GUILD, USER, "forms", { ticket: form, unused: form });
  const commands = [{ ...command, form: "ticket" }, { name: "apply", description: "Apply", form: "ticket" },
    { name: "fixed", description: "Manifest form", form: "manifest" }];
  const before = await store.replace(BOT, GUILD, USER, "commands", commands);
  await store.read(BOT, GUILD); // Refusals leave the cached set intact too.
  for (const forms of [{}, { renamed: form }]) {
    await assert.rejects(store.replace(BOT, GUILD, USER, "forms", forms),
      { name: "HostError", message: "/rules opens this form. Change /rules first." });
  }
  assert.deepEqual(await store.get(BOT, GUILD), before);
  assert.deepEqual(await store.read(BOT, GUILD), { commands, forms: before.forms });
  assert.equal(queued.length, 2);
  assert.equal((await db.query("select 1 from bot_server_command_changes")).rowCount, 2);
  assert.equal((await db.query("select 1 from bot_changes where kind in ('server_commands', 'server_forms')")).rowCount, 2);
  await store.replace(BOT, GUILD, USER, "forms", { ticket: { ...form, title: "Updated" } }); // Editing and removing unused forms work.
  await store.replace(BOT, GUILD, USER, "commands", [command, ...commands.slice(1)]);
  await assert.rejects(store.replace(BOT, GUILD, USER, "forms", {}),
    { name: "HostError", message: "/apply opens this form. Change /apply first." });
  await store.replace(BOT, GUILD, USER, "commands", [command, commands[2]!]);
  assert.deepEqual((await store.replace(BOT, GUILD, USER, "forms", {})).forms, {});
});

test("concurrent saves preserve both sets, share twenty changes, and an unchanged set stays free at the limit", async () => {
  const { db, store } = await fixture();
  await Promise.all([
    store.replace(BOT, GUILD, USER, "commands", [command]),
    store.replace(BOT, GUILD, USER, "forms", { ticket: form }),
  ]);
  assert.deepEqual(await store.read(BOT, GUILD), { commands: [command], forms: { ticket: form } });
  const results = await Promise.allSettled(Array.from({ length: 19 }, (_, i) => store.replace(BOT, GUILD, USER, "commands", [{ ...command, description: `Rules ${i}` }])));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 18);
  const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult;
  assert.equal(rejected.reason.name, "HostError");
  assert.match(rejected.reason.message, /^Commands changed 20 times this hour\. Try again in \d+ minutes\.$/);
  const before = (await store.get(BOT, GUILD))!;
  await store.replace(BOT, GUILD, USER, "commands", before.commands);
  await store.replace(BOT, GUILD, USER, "forms", before.forms);
  assert.equal((await store.get(BOT, GUILD))!.revision, before.revision);
  assert.equal((await db.query("select count(*)::int as n from bot_server_command_changes where bot_id = $1 and guild_id = $2", [BOT, GUILD])).rows[0].n, 20);
  assert.ok(takeLimitHits().some(hit => hit.limit === "server_commands" && hit.bot === BOT));
  await store.replace(BOT, G2, USER, "commands", [command]);
  await store.replace(OTHER, GUILD, USER, "commands", [command]);
  await db.query("update bot_server_command_changes set at = now() - interval '61 minutes' where bot_id = $1 and guild_id = $2", [BOT, GUILD]);
  await store.replace(BOT, GUILD, USER, "forms", {});
});

test("an enqueue failure rolls back the set and rate, leaving no change-log line", async () => {
  const { db } = await fixture();
  const store = new ServerCommands(db, async () => { throw new Error("queue unavailable"); });
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [command]), /queue unavailable/);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.equal((await db.query("select 1 from bot_server_command_changes where guild_id not like 'preview:%'")).rowCount, 0);
  assert.equal((await db.query("select 1 from bot_changes where kind = 'server_commands'")).rowCount, 0);
});

test("new-name attempts charge once per desired set across retries and nodes, scoped to app/server/UTC day", async () => {
  const { db, pool, own, store } = await fixture();
  await own();
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  assert.equal((await db.query("select 1 from server_command_name_attempts")).rowCount, 0); // Saves preflight; writes charge.
  const secondNode = pool();
  await chargeServerCommandNames(db, BOT, APP, GUILD, Array.from({ length: 48 }, (_, i) => `n${i}`), "initial");
  await Promise.all([db, secondNode, db].map(sql => chargeServerCommandNames(sql, BOT, APP, GUILD, ["retry"], "same-revision")));
  assert.equal((await db.query("select names from server_command_name_attempts where app_id = $1 and guild_id = $2", [APP, GUILD])).rows[0].names, 49);
  const results = await Promise.allSettled([db, secondNode].map((sql, i) => chargeServerCommandNames(sql, BOT, APP, GUILD, ["retry"], `changed-${i}`)));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const failure = results.find(result => result.status === "rejected") as PromiseRejectedResult;
  assert.equal(failure.reason.name, "HostError");
  assert.equal(failure.reason.message, "This app can try at most 50 new command names in this server per day. Keep the current names or try again tomorrow (UTC).");
  assert.ok(takeLimitHits().some(hit => hit.limit === "server_commands" && hit.bot === BOT && hit.value === 50));
  await chargeServerCommandNames(secondNode, BOT, APP, GUILD, ["retry"], "same-revision"); // Retries are free even at 50.
  await chargeServerCommandNames(db, BOT, APP, GUILD, [], "empty");
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await store.replace(BOT, GUILD, USER, "commands", [{ ...command, description: "Changed words" }]);
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [{ ...command, name: "new" }]), { message: failure.reason.message });
  await chargeServerCommandNames(db, BOT, APP, G2, ["retry"], "same-revision");
  await chargeServerCommandNames(db, BOT, "other-app", GUILD, ["retry"], "same-revision");
  await db.query("update server_command_name_attempts set day = day - 1 where app_id = $1 and guild_id = $2", [APP, GUILD]);
  await chargeServerCommandNames(db, BOT, APP, GUILD, ["retry"], "same-revision");
  assert.equal((await db.query("select names from server_command_name_attempts where app_id = $1 and guild_id = $2", [APP, GUILD])).rows[0].names, 1);
});

/** Discord's command store, without networking: payloads and stable ids can be checked through real admin paths. */
function discordCommands() {
  const scopes = new Map<string, any[]>();
  const writes: Array<{ method: string; path: string; body?: any }> = [];
  let id = 0;
  const rest = {
    get: async (path: string) => structuredClone(scopes.get(path) ?? []),
    put: async (path: string, { body }: any) => {
      writes.push({ method: "PUT", path, body });
      const before = scopes.get(path) ?? [];
      const kept = body.map((command: any) => ({ ...command, id: before.find(old => old.name === command.name)?.id ?? String(++id) }));
      scopes.set(path, kept); return structuredClone(kept);
    },
    post: async (path: string, { body }: any) => {
      writes.push({ method: "POST", path, body });
      const command = { ...body, id: String(++id) };
      scopes.set(path, [...scopes.get(path) ?? [], command]); return structuredClone(command);
    },
    patch: async (path: string, { body }: any) => {
      writes.push({ method: "PATCH", path, body });
      const scope = path.slice(0, path.lastIndexOf("/")), id = path.slice(path.lastIndexOf("/") + 1);
      const command = { ...body, id };
      scopes.set(scope, (scopes.get(scope) ?? []).map(old => old.id === id ? command : old)); return structuredClone(command);
    },
    delete: async (path: string) => {
      writes.push({ method: "DELETE", path });
      const scope = path.slice(0, path.lastIndexOf("/")), id = path.slice(path.lastIndexOf("/") + 1);
      scopes.set(scope, (scopes.get(scope) ?? []).filter(old => old.id !== id));
    },
  } as unknown as DiscordRest;
  const apps = { client: async () => ({ rest, generation: 1 }), syncInstallLink: async () => {}, setEntryPoint: async () => {}, setRegistrationProblem: async () => {} } as unknown as DiscordApps;
  return { rest, apps, writes, scopes };
}

/** Lifecycle calls enqueue; only the worker performs the server writes. */
async function drain(db: import("../src/db.ts").Db, directory: PgBotDirectory, rest: DiscordRest, registrar: CommandRegistrar) {
  const { ServerCommandWorker, syncOwnGuildCommands } = await import("../src/discord/server-command-sync.ts");
  await db.query("update server_command_syncs set due_at = now() where due_at is not null");
  const worker = new ServerCommandWorker(db, (app, guild) => app ? syncOwnGuildCommands(rest, app, guild, directory) : registrar.syncPageCommands(guild));
  while (await worker.runDue()) { /* each batch is bounded */ }
}

test("releases and rollbacks fit the manifest first in every server, record omissions, and retain page sets", async () => {
  const { db, directory, store, own } = await fixture();
  const { rest, apps, scopes } = discordCommands();
  const admin = { directory, apps, registrar: new CommandRegistrar({ directory, applicationId: "shared", rest }) };
  const pages = Array.from({ length: 10 }, (_, i) => ({ name: `p${i}`, description: "Page" }));
  const page = await store.replace(BOT, GUILD, USER, "commands", pages);
  const full = { commands: Array.from({ length: 25 }, (_, i) => ({ name: `m${i}`, description: "Manifest" })) };
  const rollback = { commands: [{ name: "p0", description: "Now owned by the manifest" }] };
  for (const ownApp of [false, true]) {
    if (ownApp) await own();
    await releaseBot(admin, BOT, full);
    await drain(db, directory, rest, admin.registrar);
    const row = (await store.get(BOT, GUILD))!;
    assert.equal(row.revision, page.revision);
    assert.deepEqual(row.commands, pages);
    assert.equal(row.sync_error, pages.map(command => `/${command.name} didn't fit`).join("; "));
    assert.ok(row.synced_at);
    if (ownApp) {
      assert.deepEqual(scopes.get(`/applications/${APP}/commands`)?.map(command => command.name), full.commands.map(command => command.name));
      assert.deepEqual(scopes.get(`/applications/${APP}/guilds/${GUILD}/commands`) ?? [], []);
    } else for (const guild of [GUILD, G2]) {
      assert.deepEqual(scopes.get(`/applications/shared/guilds/${guild}/commands`)?.find(command => command.name === "mochi").options.map((command: any) => command.name), full.commands.map(command => command.name));
    }
    await releaseBot(admin, BOT, rollback);
    await drain(db, directory, rest, admin.registrar);
    assert.equal((await store.get(BOT, GUILD))!.sync_error, "/p0 didn't fit");
    if (ownApp) assert.deepEqual(scopes.get(`/applications/${APP}/guilds/${GUILD}/commands`)?.map(command => command.name), pages.slice(1).map(command => command.name));
    else assert.equal(scopes.get(`/applications/shared/guilds/${GUILD}/commands`)![0].options[0].description, "Now owned by the manifest");
  }
  assert.equal((await db.query("select 1 from bot_server_command_changes")).rowCount, 1, "releases do not spend page-save limits");
});

test("deleting a bot clears its guild commands and rejoining cannot restore rows or bypass the hourly budget", async () => {
  const { db, directory, own } = await fixture();
  await own();
  const store = new ServerCommands(db);
  await directory.setManifest(BOT, {});
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  const { rest, apps, scopes } = discordCommands();
  const admin = { directory, apps, registrar: new CommandRegistrar({ directory, applicationId: "shared", rest }) };
  await releaseBot(admin, BOT, {});
  await drain(db, directory, rest, admin.registrar);
  const { unbindBot, bindBot, removeBot } = await import("../src/discord/admin.ts");
  await db.query("insert into bot_server_command_changes (bot_id, guild_id) select $1, $2 from generate_series(1, 19)", [BOT, GUILD]);
  await unbindBot(admin, BOT, GUILD);
  await bindBot(admin, BOT, GUILD, []);
  assert.equal(await store.get(BOT, GUILD), null);
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [command]), { name: "HostError", message: /^Commands changed 20 times this hour/ });
  await db.query("delete from bot_server_command_changes where bot_id = $1", [BOT]);
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await releaseBot(admin, BOT, {});
  await drain(db, directory, rest, admin.registrar);
  await store.read(BOT, GUILD);
  await removeBot(admin, BOT);
  await drain(db, directory, rest, admin.registrar);
  assert.deepEqual(scopes.get(`/applications/${APP}/guilds/${GUILD}/commands`), []);
  assert.deepEqual(await store.read(BOT, GUILD), { commands: [], forms: {} });
  assert.equal((await db.query("select 1 from bot_server_commands where bot_id = $1", [BOT])).rowCount, 0);
});

test("temporary guild outages retain sets; a real leave drops only that app's rows and queues its cleanup", async () => {
  const { db, store, directory, own } = await fixture();
  await own();
  await store.replace(BOT, GUILD, USER, "forms", { ticket: form });
  await store.replace(OTHER, GUILD, USER, "commands", [command]);
  await directory.guildRemoved(GUILD, false);
  assert.ok(await store.get(BOT, GUILD)); assert.ok(await store.get(OTHER, GUILD));
  await directory.guildInstalled(GUILD, "Cafe");
  await store.read(OTHER, GUILD);
  await db.query("delete from server_command_syncs");
  await directory.guildRemoved(GUILD, true);
  assert.deepEqual(await store.read(OTHER, GUILD), { commands: [], forms: {} });
  assert.deepEqual((await store.get(BOT, GUILD))!.forms, { ticket: form });
  assert.deepEqual((await db.query("select app_id from server_command_syncs")).rows, [{ app_id: "" }]);
  await appGuildRemoved(db, APP, GUILD);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.deepEqual((await db.query("select app_id from server_command_syncs order by app_id")).rows, [{ app_id: "" }, { app_id: APP }]);
});

test("removing public servers clears their page rows and cache without touching another bot", async () => {
  const { PublicLinks } = await import("../src/api/public-links.ts");
  const { db, store } = await fixture();
  for (const guild of [GUILD, G2]) {
    await db.query("insert into bot_public_servers (bot, guild, added_by) values ($1, $2, $3)", [BOT, guild, USER]);
    await store.replace(BOT, guild, USER, "forms", { ticket: form });
    await store.read(BOT, guild);
  }
  await store.replace(OTHER, GUILD, USER, "forms", { ticket: form });
  const synced: string[] = [];
  const links = new PublicLinks({ db, publicUrl: "https://example.invalid", bots: {
    syncServer: async (_bot: string, guild: string) => { synced.push(guild); },
  } as unknown as import("../src/api/bots.ts").Bots });
  await db.query("delete from server_command_syncs");
  await links.remove(BOT, GUILD, USER);
  assert.deepEqual(await store.read(BOT, GUILD), { commands: [], forms: {} });
  assert.ok(await store.get(BOT, G2));
  await links.turnOff(BOT, USER, true);
  assert.deepEqual(await store.read(BOT, G2), { commands: [], forms: {} });
  assert.deepEqual((await store.get(OTHER, GUILD))!.forms, { ticket: form });
  assert.deepEqual(synced, [], "page cleanup is queued, not fanned out inline");
  assert.deepEqual((await db.query("select guild_id from server_command_syncs order by guild_id")).rows, [{ guild_id: GUILD }, { guild_id: G2 }]);
});

test("renames retain page subcommands and token resync repairs every own-app server", async () => {
  const { Bots } = await import("../src/api/bots.ts");
  const { saveBotProfile } = await import("../src/discord/admin.ts");
  const { db, directory, store, own } = await fixture();
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await store.replace(BOT, G2, USER, "commands", [{ name: "ip", description: "Address" }]);
  const { rest, apps, scopes, writes } = discordCommands();
  const admin = { directory, apps, registrar: new CommandRegistrar({ directory, applicationId: "shared", rest }) };
  await releaseBot(admin, BOT, {});
  await drain(db, directory, rest, admin.registrar);
  await saveBotProfile(admin, { id: BOT, name: "renamed" });
  await drain(db, directory, rest, admin.registrar);
  for (const [guild, name] of [[GUILD, "rules"], [G2, "ip"]]) {
    const commands = scopes.get(`/applications/shared/guilds/${guild}/commands`)!;
    assert.deepEqual(commands.map(command => command.name), ["renamed"]);
    assert.deepEqual(commands[0].options.map((command: any) => command.name), [name]);
  }
  await own();
  const bots = new Bots({ db, admin, rest } as BotsDeps);
  await bots.resyncCommands(BOT);
  await drain(db, directory, rest, admin.registrar);
  for (const guild of [GUILD, G2]) scopes.set(`/applications/${APP}/guilds/${guild}/commands`, []);
  writes.length = 0;
  await bots.resyncCommands(BOT);
  assert.equal(writes.filter(write => write.path.includes("/guilds/")).length, 0);
  await drain(db, directory, rest, admin.registrar);
  // The worker runs a claimed batch of servers at once (Promise.all), so the two servers' PUTs may land in either order.
  assert.deepEqual(writes.filter(write => write.path.includes("/guilds/")).map(write => [write.path, write.body.map((command: any) => command.name)]).sort(), [
    [`/applications/${APP}/guilds/${GUILD}/commands`, ["rules"]],
    [`/applications/${APP}/guilds/${G2}/commands`, ["ip"]],
  ]);
});

test("unbind, leave, deletion and rejoin discard rows and local cache; new revisions never reuse open forms", async () => {
  const { db, directory, store, own } = await fixture();
  const first = await store.replace(BOT, GUILD, USER, "forms", { ticket: form });
  await store.read(BOT, GUILD);
  await directory.unbind(BOT, GUILD);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.deepEqual(await store.read(BOT, GUILD), { commands: [], forms: {} });
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [command]), { message: "This bot is no longer in this server. Add it again before changing its commands or forms." });
  await directory.bind(BOT, GUILD, []);
  const rejoined = await store.replace(BOT, GUILD, USER, "forms", { ticket: form });
  assert.ok(rejoined.revision > first.revision);
  await store.read(BOT, GUILD);
  await directory.guildRemoved(GUILD, true);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.deepEqual(await store.read(BOT, GUILD), { commands: [], forms: {} });
  await own();
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await store.read(BOT, GUILD);
  await appGuildRemoved(db, APP, GUILD);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.deepEqual(await store.read(BOT, GUILD), { commands: [], forms: {} });
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [command]), /no longer in this server/);
  await db.query("update app_guilds set installed = true where app = $1 and guild = $2", [APP, GUILD]);
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await store.read(BOT, GUILD);
  await directory.leaveApp(BOT);
  assert.deepEqual(await store.read(BOT, GUILD), { commands: [], forms: {} });
  await directory.bind(BOT, GUILD, []);
  await directory.guildInstalled(GUILD, "Cafe");
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await store.read(BOT, GUILD);
  await directory.removeBot(BOT);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.deepEqual(await store.read(BOT, GUILD), { commands: [], forms: {} });
  await db.query("delete from app_bots where bot = $1", [BOT]);
  assert.equal((await db.query("select 1 from bot_server_command_changes where bot_id = $1", [BOT])).rowCount, 0);
});

test("save racing unbind cannot leave settings for an absent binding", async () => {
  const { directory, store } = await fixture();
  const results = await Promise.allSettled([
    store.replace(BOT, GUILD, USER, "commands", [command]),
    directory.unbind(BOT, GUILD),
  ]);
  assert.equal(results[1]!.status, "fulfilled");
  assert.equal(await store.get(BOT, GUILD), null);
});

test("gateway leave racing a page save removes its row even when the binding is retained", async () => {
  const { db, directory, store, own } = await fixture();
  await store.replace(BOT, GUILD, USER, "forms", { ticket: form });
  const shared = await Promise.allSettled([
    store.replace(BOT, GUILD, USER, "commands", [command]),
    directory.guildRemoved(GUILD, true),
  ]);
  assert.equal(shared[1]!.status, "fulfilled");
  assert.equal(await store.get(BOT, GUILD), null);
  assert.ok(await directory.binding(BOT, GUILD));
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [command]), /no longer in this server/);
  await own();
  const ownApp = await Promise.allSettled([
    store.replace(BOT, GUILD, USER, "forms", { ticket: form }),
    appGuildRemoved(db, APP, GUILD),
  ]);
  assert.equal(ownApp[1]!.status, "fulfilled");
  assert.equal(await store.get(BOT, GUILD), null);
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [command]), /no longer in this server/);
});

test("the app/server lease lock serializes two nodes, takes over stale leases, avoids advisory locks, and releases on error", async () => {
  const { db, pool } = await fixture();
  const other = pool();
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const order: string[] = [];
  const first = withServerCommandLock(db, APP, GUILD, async sql => {
    // Verify this world's connections hold zero advisory locks while work() executes. Only its own (application_name
    // is the schema, tests/storage-helpers.ts): other test files on the same Postgres take transaction-level ones.
    const { rows: [adv] } = await sql.query<{ n: number }>(`select count(*)::int as n from pg_locks l join pg_stat_activity a on a.pid = l.pid
      where l.locktype = 'advisory' and a.application_name = current_setting('application_name')`);
    assert.equal(adv.n, 0, "must hold zero Postgres advisory locks");
    // No transaction is held over the writer: a second query sees changes committed here immediately.
    await sql.query("update discord_bots set description = 'locked' where bot = $1", [BOT]);
    order.push("first"); entered(); await held; order.push("first done");
  });
  await started;
  const second = withServerCommandLock(other, APP, GUILD, async sql => {
    assert.equal((await sql.query("select description from discord_bots where bot = $1", [BOT])).rows[0].description, "locked");
    order.push("second");
  });
  await withServerCommandLock(other, APP, G2, async () => { order.push("other server"); });
  assert.deepEqual(order, ["first", "other server"]);
  release(); await Promise.all([first, second]);
  assert.deepEqual(order, ["first", "other server", "first done", "second"]);
  await assert.rejects(withServerCommandLock(db, APP, GUILD, async () => { throw new Error("Discord refused"); }), /Discord refused/);
  await withServerCommandLock(other, APP, GUILD, async () => {});

  // Stale-lease takeover: an expired lease row from a crashed node is atomically replaced and cleaned up.
  const key = JSON.stringify(["server_commands", APP, GUILD]);
  await db.query("insert into server_command_locks (lock_key, owner, expires_at) values ($1, 'crashed-node', now() - interval '5 seconds')", [key]);
  let tookOver = false;
  await withServerCommandLock(other, APP, GUILD, async sql => {
    const { rows: [row] } = await sql.query<{ owner: string }>("select owner from server_command_locks where lock_key = $1", [key]);
    assert.ok(row && row.owner !== "crashed-node", "lease owner updated to active holder");
    tookOver = true;
  });
  assert.equal(tookOver, true);
  const { rows: remaining } = await db.query("select 1 from server_command_locks where lock_key = $1", [key]);
  assert.equal(remaining.length, 0, "lease row deleted after release");
});

test("preview sets persist across runs only in their generation and server, then reset away", async () => {
  const { db, store } = await fixture();
  const previews = new PreviewServerCommands(db);
  const write = previews.writer(BOT, 1, {});
  await write(GUILD, "forms", { ticket: form });
  await write(GUILD, "commands", [{ ...command, form: "ticket" }]);
  const kept = await new PreviewServerCommands(db).read(BOT, 1, GUILD);
  assert.deepEqual(kept.forms, { ticket: form });
  assert.deepEqual(kept.commands, [{ ...command, form: "ticket" }]);
  assert.equal((await previews.writer(BOT, 1, {})(GUILD, "commands", kept.commands)).changed, false);
  assert.equal((await previews.read(BOT, 1, GUILD)).revision, kept.revision);
  for (const [bot, generation, guild] of [[BOT, 2, GUILD], [BOT, 1, G2], [OTHER, 1, GUILD]] as const) {
    assert.deepEqual(await previews.read(bot, generation, guild), { commands: [], forms: {}, revision: 0 });
  }
  assert.equal(await store.get(BOT, GUILD), null);
  assert.equal((await db.query("select 1 from bot_server_command_changes where guild_id not like 'preview:%'")).rowCount, 0, "previews charge only their own preview: keys");
  await new PreviewServer(db).drop(BOT, 1);
  assert.equal((await previews.read(BOT, 1, GUILD)).revision, 0);
});

test("the durable queue coalesces a server, debounces two seconds, and leaves unchanged saves free", async () => {
  const { db } = await fixture();
  const store = new ServerCommands(db);
  await db.query("delete from server_command_syncs");
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await store.replace(OTHER, GUILD, USER, "forms", { ticket: form });
  const { rows: [job] } = await db.query("select *, extract(epoch from (due_at - now())) as wait from server_command_syncs");
  assert.ok(Number(job.wait) > 1 && Number(job.wait) <= 2);
  assert.equal((await db.query("select 1 from server_command_syncs")).rowCount, 1);
  await store.replace(BOT, GUILD, USER, "commands", [{ description: command.description, name: command.name }]);
  const { rows: [same] } = await db.query("select * from server_command_syncs");
  assert.equal(same.revision, job.revision); assert.deepEqual(same.due_at, job.due_at);
});

for (const fails of [false, true]) test(`a page save overtaking a worker keeps its new revision due after old ${fails ? "failure" : "success"}`, { timeout: 15_000 }, async t => {
  const { ServerCommandWorker } = await import("../src/discord/server-command-sync.ts");
  const { db, pool } = await fixture();
  const store = new ServerCommands(db);
  await db.query("delete from server_command_syncs");
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await db.query("update server_command_syncs set due_at = now()");
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const worker = new ServerCommandWorker(pool(), async () => { enter(); await held; if (fails) throw new Error("old attempt failed"); });
  const running = worker.runDue();
  await started;
  await store.replace(BOT, GUILD, USER, "forms", { ticket: form });
  const fresh = (await db.query("select * from server_command_syncs")).rows[0];
  release(); await running;
  const kept = (await db.query("select * from server_command_syncs")).rows[0];
  assert.equal(kept.revision, fresh.revision); assert.deepEqual(kept.due_at, fresh.due_at);
  assert.equal(kept.error, null); assert.equal(kept.attempts, 0);
  assert.equal((await store.get(BOT, GUILD))?.sync_error, null);
  let calls = 0;
  await db.query("update server_command_syncs set due_at = now()");
  await new ServerCommandWorker(db, async () => { calls++; }).runDue();
  assert.equal(calls, 1); assert.equal((await db.query("select due_at from server_command_syncs")).rows[0].due_at, null);
});

test("queue workers skip locked rows, honor leases and back off a failed attempt", { timeout: 15_000 }, async () => {
  const { ServerCommandWorker } = await import("../src/discord/server-command-sync.ts");
  const { db, pool } = await fixture();
  await db.query("delete from server_command_syncs");
  await new ServerCommands(db).replace(BOT, GUILD, USER, "commands", [command]);
  await db.query("update server_command_syncs set due_at = now()");
  const sql = await db.connect();
  await sql.query("begin"); await sql.query("select 1 from server_command_syncs for update");
  try { assert.equal(await new ServerCommandWorker(pool(), async () => assert.fail("locked row")).runDue(), 0); }
  finally { await sql.query("rollback"); sql.release(); }
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const running = new ServerCommandWorker(db, async () => { enter(); await held; throw new Error("late failure"); }).runDue();
  await started;
  assert.equal(await new ServerCommandWorker(pool(), async () => assert.fail("leased row")).runDue(), 0);
  // A process died, its lease elapsed, and another worker finished the same revision. The first cannot undo it.
  await db.query("update server_command_syncs set due_at = now()");
  assert.equal(await new ServerCommandWorker(pool(), async () => {}).runDue(), 1);
  release(); await running;
  assert.equal((await db.query("select error from server_command_syncs")).rows[0].error, null);
  await db.query("update server_command_syncs set due_at = now(), attempts = 0");
  await new ServerCommandWorker(db, async () => { throw new TypeError("network failed"); }).runDue();
  const job = (await db.query("select *, extract(epoch from (due_at - now())) as wait from server_command_syncs")).rows[0];
  assert.equal(job.attempts, 1); assert.ok(Number(job.wait) > 28 && Number(job.wait) <= 30);
});

test("a release enqueues while two workers serialize Discord writes and read the new state after locking", { timeout: 15_000 }, async () => {
  const { CommandRegistrar, botCommand } = await import("../src/discord/commands.ts");
  const { releaseBot } = await import("../src/discord/admin.ts");
  const { db, pool, directory } = await fixture();
  const store = new ServerCommands(db);
  await directory.setManifest(BOT, { commands: [{ name: "fixed", description: "Before" }] });
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  let current: any = { ...botCommand((await directory.bot(BOT))!, (await directory.manifest(BOT))!), id: "existing" };
  let firstEnter!: () => void, secondEnter!: () => void, firstRelease!: () => void, secondRelease!: () => void;
  const firstStarted = new Promise<void>(resolve => { firstEnter = resolve; });
  const secondStarted = new Promise<void>(resolve => { secondEnter = resolve; });
  const firstHeld = new Promise<void>(resolve => { firstRelease = resolve; });
  const secondHeld = new Promise<void>(resolve => { secondRelease = resolve; });
  let writes = 0;
  const rest = { get: async () => [current], patch: async (_path: string, { body }: any) => {
    const n = ++writes;
    if (n === 1) { firstEnter(); await firstHeld; }
    if (n === 2) { secondEnter(); await secondHeld; }
    current = { ...body, id: "existing" }; return current;
  } } as unknown as import("../src/discord/rest.ts").DiscordRest;
  const registrar = new CommandRegistrar({ directory, applicationId: APP, rest });
  const first = registrar.syncPageCommands(GUILD);
  await firstStarted;
  const newest = await store.replace(BOT, GUILD, USER, "commands", [{ ...command, description: "New page" }]);
  // Limit the release to the server under test; its other server is unrelated to the race.
  await directory.unbind(BOT, G2);
  const otherDirectory = new PgBotDirectory(pool());
  const secondRegistrar = new CommandRegistrar({ directory: otherDirectory, applicationId: APP, rest });
  await releaseBot({ directory: otherDirectory, registrar: secondRegistrar }, BOT, { commands: [{ name: "fixed", description: "After" }] });
  const second = secondRegistrar.syncPageCommands(GUILD);
  firstRelease(); await first; await secondStarted;
  assert.equal((await store.get(BOT, GUILD))?.revision, newest.revision);
  assert.equal((await store.get(BOT, GUILD))?.synced_at, null, "old writer must not mark the new page revision synced");
  secondRelease(); await second;
  assert.equal(writes, 2);
  assert.deepEqual(current.options.map((c: any) => [c.name, c.description]), [["fixed", "After"], ["rules", "New page"]]);
  assert.ok((await store.get(BOT, GUILD))?.synced_at);
});

test("own-app release finishes during a blocked page sync, and two workers use the same guild lock", { timeout: 15_000 }, async t => {
  const { syncOwnGuildCommands } = await import("../src/discord/server-command-sync.ts");
  const { db, pool, directory, store, own } = await fixture();
  await own(); await directory.unbind(BOT, G2); await directory.setManifest(BOT, {});
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  const { rest, apps, scopes } = discordCommands();
  const path = `/applications/${APP}/guilds/${GUILD}/commands`;
  const put = rest.put.bind(rest);
  let enter!: () => void, release!: () => void, active = 0, writes = 0;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  t.mock.method(rest, "put", async <T = unknown>(at: string, options?: RequestOptions): Promise<T> => {
    if (at !== path) return put<T>(at, options);
    assert.equal(++active, 1, "only one Discord guild writer can enter");
    try {
      if (++writes === 1) { enter(); await held; }
      return await put<T>(at, options);
    } finally { active--; }
  });
  const first = syncOwnGuildCommands(rest, APP, GUILD, directory);
  await started;
  const newest = await store.replace(BOT, GUILD, USER, "commands", [{ ...command, description: "Newest" }]);
  const otherPool = pool();
  let secondContended = 0;
  const spiedOtherPool = new Proxy(otherPool, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return async (sql: string, params?: unknown[]) => {
          const result = await target.query(sql as never, params as never);
          if (typeof sql === "string" && sql.includes("insert into server_command_locks") && result.rows.length === 0) {
            secondContended++;
          }
          return result;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const other = new PgBotDirectory(spiedOtherPool);
  await releaseBot({ directory: other, apps, registrar: new CommandRegistrar({ directory: other, applicationId: "shared", rest }) },
    BOT, { commands: [{ name: "fixed", description: "Released" }] });
  const second = syncOwnGuildCommands(rest, APP, GUILD, other);
  void second.catch(() => {});
  try {
    // Observe the actual waiter contending on the active lease row, so the assertion cannot pass merely because the second writer hadn't started.
    const key = JSON.stringify(["server_commands", APP, GUILD]);
    const deadline = Date.now() + 5000;
    while (secondContended === 0) {
      assert.ok(Date.now() < deadline, "the second worker must wait on the first worker's app/server lock");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const { rows: [lease] } = await db.query<{ lock_key: string }>("select lock_key from server_command_locks where lock_key = $1 and expires_at > now()", [key]);
    assert.ok(lease, "active lease row must exist in server_command_locks");
    assert.equal(writes, 1);
  } finally {
    release();
    await Promise.allSettled([first, second]);
  }
  await first; await second;
  assert.equal(writes, 2);
  assert.equal(scopes.get(path)![0].description, "Newest");
  assert.deepEqual(scopes.get(`/applications/${APP}/commands`)?.map(command => command.name), ["fixed"]);
  assert.equal((await store.get(BOT, GUILD))!.revision, newest.revision);
  assert.ok((await store.get(BOT, GUILD))!.synced_at);
});

test("moves register and clear own guild commands, and unbind/rejoin never resurrects a saved set", async () => {
  const { CommandRegistrar } = await import("../src/discord/commands.ts");
  const { moveBot, unbindBot, bindBot } = await import("../src/discord/admin.ts");
  const { db, directory, own } = await fixture();
  await own(); await directory.setApp(BOT, null);
  await directory.setManifest(BOT, { commands: [{ name: "fixed", description: "Fixed" }] });
  const store = new ServerCommands(db);
  const first = await store.replace(BOT, GUILD, USER, "commands", [command]);
  const scopes = new Map<string, any[]>();
  const rest = {
    get: async (path: string) => scopes.get(path) ?? [],
    put: async (path: string, { body }: any) => { scopes.set(path, body); return body; },
  } as unknown as import("../src/discord/rest.ts").DiscordRest;
  const sharedRest = { get: async () => [], post: async (_path: string, { body }: any) => body } as unknown as import("../src/discord/rest.ts").DiscordRest;
  const apps = { client: async () => ({ rest, generation: 1 }), syncInstallLink: async () => {}, setEntryPoint: async () => {}, setRegistrationProblem: async () => {} } as unknown as import("../src/discord/apps.ts").DiscordApps;
  const admin = { directory, apps, registrar: new CommandRegistrar({ directory, applicationId: "shared", rest: sharedRest }) };
  const path = `/applications/${APP}/guilds/${GUILD}/commands`;
  await moveBot(admin, BOT, APP); await drain(db, directory, rest, admin.registrar); assert.deepEqual(scopes.get(path)?.map(c => c.name), ["rules"]);
  await moveBot(admin, BOT, null); await drain(db, directory, rest, admin.registrar); assert.deepEqual(scopes.get(path), []);
  await moveBot(admin, BOT, APP); await drain(db, directory, rest, admin.registrar); assert.deepEqual(scopes.get(path)?.map(c => c.name), ["rules"]);
  await unbindBot(admin, BOT, GUILD); await drain(db, directory, rest, admin.registrar); assert.equal(await store.get(BOT, GUILD), null); assert.deepEqual(scopes.get(path), []);
  await bindBot(admin, BOT, GUILD, []); assert.deepEqual(scopes.get(path), []); assert.equal(await store.get(BOT, GUILD), null);
  const rejoined = await store.replace(BOT, GUILD, USER, "commands", [command]);
  assert.ok(rejoined.revision > first.revision);
});

test("the daily name refusal keeps the unchanged desired set queued for the next UTC day", async () => {
  const { ServerCommandWorker } = await import("../src/discord/server-command-sync.ts");
  const { SERVER_COMMAND_DAY_REFUSAL } = await import("../src/discord/server-commands.ts");
  const { HostError } = await import("../src/discord/manage.ts");
  const { db } = await fixture();
  await db.query("delete from server_command_syncs");
  await new ServerCommands(db).replace(BOT, GUILD, USER, "commands", [command]);
  await db.query("update server_command_syncs set due_at = now()");
  await new ServerCommandWorker(db, async () => { throw new HostError(SERVER_COMMAND_DAY_REFUSAL); }).runDue();
  const job = (await db.query("select * from server_command_syncs")).rows[0];
  const tomorrow = new Date(); tomorrow.setUTCHours(24, 0, 0, 0);
  assert.equal(job.error, SERVER_COMMAND_DAY_REFUSAL);
  assert.ok(job.due_at >= tomorrow && job.due_at.getTime() < tomorrow.getTime() + 5000);
});

test("guild deferral separates parked creates from queued scopes in the enqueue statement", async () => {
  const { db, directory } = await fixture();
  const store = directory.serverCommands;
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await store.replace(BOT, G2, USER, "commands", [command]);
  await db.query("update server_command_syncs set retry_after = now() + interval '1 day', error = 'Daily create limit' where guild_id = $1", [GUILD]);
  assert.deepEqual(await store.deferGuilds(null, [GUILD, G2, "100000000000000099"]), { queued: [G2], creates_deferred: [GUILD] });
  await db.query("update server_command_syncs set retry_after = now() - interval '1 second' where guild_id = $1", [GUILD]);
  assert.deepEqual(await store.deferGuilds(null, [GUILD]), { queued: [GUILD], creates_deferred: [] });
});

test("permanent Discord refusals survive audits and queue again on a save or release", async () => {
  const { ServerCommandWorker } = await import("../src/discord/server-command-sync.ts");
  const { DiscordApiError } = await import("../src/discord/rest.ts");
  for (const ownApp of [false, true]) {
    const { db, directory, own } = await fixture();
    if (ownApp) await own();
    await db.query("delete from server_command_syncs");
    const store = new ServerCommands(db);
    await store.replace(BOT, GUILD, USER, "commands", [command]);
    const failure = new DiscordApiError("PUT", "/commands", 400, { code: 50035, message: "Invalid command" });
    let calls = 0;
    const worker = new ServerCommandWorker(db, async () => { calls++; throw failure; });
    const fail = async () => {
      await db.query("update server_command_syncs set due_at = now() where due_at is not null");
      assert.equal(await worker.runDue(), 1);
      const job = (await db.query("select * from server_command_syncs")).rows[0];
      assert.equal(job.due_at, null); assert.equal(job.retry_after, null);
      assert.match(job.error, /Invalid command/);
      assert.match((await store.get(BOT, GUILD))!.sync_error!, /Invalid command/);
      assert.equal(await worker.runDue(), 0, "there is no timer retry");
      for (let i = 0; i < 2; i++) {
        await directory.serverCommands.audit(BOT);
        await directory.serverCommands.enqueue(BOT);
        assert.deepEqual((await db.query("select * from server_command_syncs")).rows, [job], "audits leave the finished failure untouched");
        assert.equal(await worker.runDue(), 0, "the audit does not restart the failed job");
      }
    };
    await fail();
    await store.audit(BOT);
    assert.equal((await db.query("select due_at from server_command_syncs")).rows[0].due_at, null, "audits leave a refused revision done");
    assert.equal(await worker.runDue(), 0);
    await store.replace(BOT, GUILD, USER, "commands", [{ ...command, description: "Corrected" }]);
    await fail();
    const { rest, apps } = discordCommands();
    await releaseBot({ directory, apps, registrar: new CommandRegistrar({ directory, rest, applicationId: "shared" }) }, BOT, {});
    await fail();
    assert.equal(calls, 3);
  }
});

test("an audit skips only the failed current row, and a newer page revision can retry an old terminal job", async () => {
  const { ServerCommandWorker } = await import("../src/discord/server-command-sync.ts");
  const { DiscordApiError } = await import("../src/discord/rest.ts");
  const { db, directory, store, own } = await fixture();
  await own();
  await directory.serverCommands.replace(BOT, GUILD, USER, "commands", [command]);
  await db.query("update server_command_syncs set due_at = now()");
  await new ServerCommandWorker(db, async () => {
    throw new DiscordApiError("PUT", "/commands", 400, { code: 50035, message: "Invalid command" });
  }).runDue();
  const failed = (await directory.serverCommands.get(BOT, GUILD))!;
  const job = async (guild: string) => (await db.query("select * from server_command_syncs where app_id = $1 and guild_id = $2", [APP, guild])).rows[0];
  const finished = await job(GUILD);
  // This fixture's store records saves without queueing, leaving audit discovery to the real directory store.
  await store.replace(BOT, G2, USER, "commands", [command]);
  await directory.serverCommands.audit(BOT);
  assert.deepEqual(await job(GUILD), finished);
  assert.ok((await job(G2)).due_at);
  const changed = await store.replace(BOT, GUILD, USER, "commands", [{ ...command, description: "Corrected" }]);
  assert.ok(changed.revision > failed.revision);
  assert.equal(changed.sync_error, null);
  await directory.serverCommands.failed(BOT, GUILD, failed.revision, "Late old failure");
  assert.equal((await directory.serverCommands.get(BOT, GUILD))!.sync_error, null);
  await directory.serverCommands.audit(BOT);
  assert.ok((await job(GUILD)).due_at, "a finished job from an older row must not suppress the new revision");
  assert.equal((await job(GUILD)).error, null);
});

test("failed own-app syncs charge the same desired revision only once, including on another node", async () => {
  const { syncOwnGuildCommands } = await import("../src/discord/server-command-sync.ts");
  const { DiscordApiError } = await import("../src/discord/rest.ts");
  const { db, pool, directory, store, own } = await fixture();
  await own(); await directory.setManifest(BOT, {});
  const commands = Array.from({ length: 10 }, (_, i) => ({ name: `page${i}`, description: "Page" }));
  await store.replace(BOT, GUILD, USER, "commands", commands);
  const rest = { get: async () => [], put: async () => {
    throw new DiscordApiError("PUT", "/commands", 400, { code: 50035, message: "Invalid command" });
  } } as unknown as DiscordRest;
  const secondNode = new PgBotDirectory(pool());
  for (const node of [directory, secondNode, directory, secondNode, directory, secondNode]) {
    await assert.rejects(syncOwnGuildCommands(rest, APP, GUILD, node), /Invalid command/);
  }
  assert.equal((await db.query("select names from server_command_name_attempts where app_id = $1 and guild_id = $2", [APP, GUILD])).rows[0].names, 10);
  await store.replace(BOT, GUILD, USER, "commands", commands.slice(0, 9));
  await assert.rejects(syncOwnGuildCommands(rest, APP, GUILD, directory), /Invalid command/);
  assert.equal((await db.query("select names from server_command_name_attempts where app_id = $1 and guild_id = $2", [APP, GUILD])).rows[0].names, 19);
});

test("audits repair successful syncs with warnings and leave pending jobs unchanged", async () => {
  const { ServerCommandWorker } = await import("../src/discord/server-command-sync.ts");
  for (const ownApp of [false, true]) {
    const { db, directory, own } = await fixture();
    if (ownApp) await own();
    const store = directory.serverCommands;
    const row = await store.replace(BOT, GUILD, USER, "commands", [command]);
    const job = async () => (await db.query("select * from server_command_syncs")).rows[0];
    const pending = await job();
    await store.audit(BOT); await store.enqueue(BOT);
    assert.deepEqual(await job(), pending, "neither entry point resets or postpones a pending job");
    const warning = "Some page commands no longer fit.";
    const worker = new ServerCommandWorker(db, async () => { await store.synced(BOT, GUILD, row.revision, warning); });
    await db.query("update server_command_syncs set due_at = now()");
    assert.equal(await worker.runDue(), 1);
    const completed = await job();
    assert.equal(completed.due_at, null); assert.equal(completed.error, null);
    assert.equal((await store.get(BOT, GUILD))!.sync_error, warning);
    await store.audit(BOT);
    const repair = await job();
    assert.ok(repair.due_at, "a successful warning does not suppress drift repair");
    assert.equal(repair.revision, completed.revision);
    await store.audit(BOT); await store.enqueue(BOT);
    assert.deepEqual(await job(), repair);
    await db.query("update server_command_syncs set due_at = now()");
    assert.equal(await worker.runDue(), 1);
  }
});

test("lifecycle queueing visits only page rows; joins are scoped and cleanup survives deletion", async () => {
  const { db, directory, store, own } = await fixture();
  const { saveBotProfile, moveBot, unbindBot, bindBot, removeBot } = await import("../src/discord/admin.ts");
  const { Bots } = await import("../src/api/bots.ts");
  const { rest, apps, writes } = discordCommands();
  const admin = { directory, apps, registrar: new CommandRegistrar({ directory, rest, applicationId: "shared" }) };
  const jobs = async () => (await db.query("select app_id, guild_id from server_command_syncs order by app_id, guild_id")).rows;
  const clear = async () => { await db.query("delete from server_command_syncs"); writes.length = 0; };
  await own();
  const record = { applicationId: APP, bot: BOT, name: "mochi" } as import("../src/discord/apps.ts").AppRecord;
  Object.assign(apps, { owned: async () => record, connect: async () => record, get: async () => record });
  const read = rest.get.bind(rest);
  Object.assign(rest, { get: async (path: string) => {
    if (path.startsWith(`/applications/${APP}/guilds/`)) throw new Error("page commands refused: app is not in this server");
    return read(path);
  } });
  await releaseBot(admin, BOT, {});
  await saveBotProfile(admin, { id: BOT, name: "mochi" });
  await directory.serverCommands.audit(BOT);
  await bindBot(admin, BOT, G2, []);
  assert.deepEqual(await jobs(), [], "ordinary own-app bindings never get guild-command jobs");
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  for (const action of [
    () => releaseBot(admin, BOT, { commands: [{ name: "fixed", description: "Release" }] }),
    () => releaseBot(admin, BOT, {}),
    () => saveBotProfile(admin, { id: BOT, name: "mochi" }),
    () => new Bots({ db, admin, rest } as BotsDeps).replaceAppToken(USER, APP, "fake-test-token"),
    () => directory.serverCommands.audit(BOT),
    () => bindBot(admin, BOT, GUILD, []),
  ]) {
    await clear(); await action();
    assert.deepEqual(await jobs(), [{ app_id: APP, guild_id: GUILD }]);
    assert.ok(writes.every(write => !write.path.includes("/guilds/")));
  }
  await clear();
  await directory.bindJoined(BOT, G2);
  assert.deepEqual(await jobs(), [], "a join must not requeue another server's page set");
  await directory.bindJoined(BOT, GUILD);
  assert.deepEqual(await jobs(), [{ app_id: APP, guild_id: GUILD }]);
  await clear(); await moveBot(admin, BOT, null);
  assert.deepEqual(await jobs(), [{ app_id: "", guild_id: GUILD }, { app_id: APP, guild_id: GUILD }]);
  await moveBot(admin, BOT, APP);
  await clear(); await unbindBot(admin, BOT, GUILD);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.deepEqual(await jobs(), [{ app_id: APP, guild_id: GUILD }]);
  await bindBot(admin, BOT, GUILD, []);
  await store.replace(BOT, GUILD, USER, "forms", { ticket: form });
  await clear(); await removeBot(admin, BOT);
  assert.deepEqual(await jobs(), [{ app_id: APP, guild_id: GUILD }]);
});

test("Camel page-only slash commands allow five actual creates a day, refuse the sixth save and survive rejoin", async () => {
  const { db, directory } = await fixture();
  await directory.setManifest(BOT, {});
  const store = new ServerCommands(db);
  const { rest, scopes, writes } = discordCommands();
  const registrar = new CommandRegistrar({ directory, rest, applicationId: "shared" });
  for (let i = 0; i < 5; i++) {
    await store.replace(BOT, GUILD, USER, "commands", [command]);
    await drain(db, directory, rest, registrar);
    await store.replace(BOT, GUILD, USER, "commands", []);
    await drain(db, directory, rest, registrar);
  }
  assert.equal(writes.filter(write => write.method === "POST").length, 5);
  assert.deepEqual(scopes.get(`/applications/shared/guilds/${GUILD}/commands`), []);
  takeLimitHits();
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [command]), /at most 5 times a day.*tomorrow/);
  assert.ok(takeLimitHits().some(hit => hit.limit === "server_commands" && hit.bot === BOT && hit.value === 5));
  await directory.unbind(BOT, GUILD); await directory.bind(BOT, GUILD, []);
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [command]), /at most 5 times a day/);
  // A different server and a new UTC day each have their own allowance.
  await store.replace(BOT, G2, USER, "commands", [command]);
  await db.query("update bot_server_command_creates set day = day - 1 where bot_id = $1", [BOT]);
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await drain(db, directory, rest, registrar);
  assert.equal((await db.query("select creates from bot_server_command_creates where bot_id = $1 and guild_id = $2", [BOT, GUILD])).rows[0].creates, 1);
});

test("Discord 30034 keeps its create retry while lifecycle work and page edits run now", async () => {
  const { ServerCommandWorker } = await import("../src/discord/server-command-sync.ts");
  const { DiscordApiError } = await import("../src/discord/rest.ts");
  const { db, directory } = await fixture();
  const store = new ServerCommands(db);
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await db.query("update server_command_syncs set due_at = now()");
  const failure = new DiscordApiError("POST", "/commands", 400, { code: 30034, message: "Daily creates exhausted" });
  await new ServerCommandWorker(db, async () => { throw failure; }).runDue();
  assert.match((await store.get(BOT, GUILD))!.sync_error!, /30034/);
  const first = (await db.query("select * from server_command_syncs")).rows[0];
  const tomorrow = new Date(); tomorrow.setUTCHours(24, 0, 0, 0);
  assert.ok(first.due_at >= tomorrow);
  await directory.setManifest(BOT, {}); await directory.serverCommands.audit(BOT);
  const again = (await db.query("select * from server_command_syncs")).rows[0];
  assert.equal(again.retry_after.getTime(), first.retry_after.getTime());
  assert.ok(again.due_at.getTime() < Date.now() + 3000);
  assert.match(again.error, /30034/);
  const { rest, scopes, writes } = discordCommands();
  const registrar = new CommandRegistrar({ directory, rest, applicationId: "shared" });
  await directory.setManifest(OTHER, { commands: [{ name: "fixed", description: "New" }] });
  await registrar.syncGuild(GUILD);
  assert.deepEqual(writes.map(write => [write.method, write.body.name]), [["POST", "pebble"]]);
  assert.match((await store.get(BOT, GUILD))!.sync_error!, /30034/);
  // A new page revision cannot clear the refused bot's create delay.
  await store.replace(BOT, GUILD, USER, "commands", [{ ...command, description: "Edited" }]);
  assert.match((await store.get(BOT, GUILD))!.sync_error!, /30034/);
  await drain(db, directory, rest, registrar);
  assert.equal(writes.length, 1);
  assert.equal((await db.query("select due_at from server_command_syncs")).rows[0].due_at.getTime(), first.retry_after.getTime());
  // Tomorrow the pending create is tried; other commands remain available throughout.
  await db.query("update server_command_syncs set retry_after = now() - interval '1 second', due_at = now()");
  await drain(db, directory, rest, registrar);
  assert.deepEqual(scopes.get(`/applications/shared/guilds/${GUILD}/commands`)!.map(command => command.name).sort(), ["mochi", "pebble"]);
  assert.equal((await store.get(BOT, GUILD))!.sync_error, null);
});

test("preview changes share a durable hourly allowance across generations and nodes, separate from live", async () => {
  const { db, pool, store } = await fixture();
  const previews = new PreviewServerCommands(db), otherNode = new PreviewServerCommands(pool());
  const write = previews.writer(BOT, 1, {});
  await Promise.all([
    write(GUILD, "commands", [command]),
    otherNode.writer(BOT, 1, {})(GUILD, "forms", { ticket: form }),
  ]);
  for (let i = 0; i < 18; i++) await write(GUILD, "commands", [{ ...command, description: String(i) }]);
  const kept = await previews.read(BOT, 1, GUILD);
  assert.equal((await write(GUILD, "commands", kept.commands)).changed, false);
  assert.equal((await write(GUILD, "forms", kept.forms)).changed, false);
  takeLimitHits();
  await assert.rejects(otherNode.writer(BOT, 2, {})(GUILD, "forms", { ticket: form }), /Commands changed 20 times this hour/);
  assert.ok(takeLimitHits().some(hit => hit.bot === BOT && hit.limit === "server_commands" && hit.value === 20));
  await write(G2, "commands", [command]);
  await previews.writer(OTHER, 1, {})(GUILD, "commands", [command]);
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  assert.equal((await db.query("select 1 from bot_server_command_changes where bot_id = $1 and guild_id = $2", [BOT, GUILD])).rowCount, 1);
  await db.query("update bot_server_command_changes set at = now() - interval '61 minutes' where bot_id = $1 and guild_id = $2", [BOT, `preview:${GUILD}`]);
  await otherNode.writer(BOT, 2, {})(GUILD, "forms", { ticket: form });
  assert.equal((await db.query("select 1 from bot_server_command_changes where bot_id = $1 and guild_id = $2", [BOT, `preview:${GUILD}`])).rowCount, 1);
});

test("Missing Access deletes own-app jobs, retains page errors, logs once and stays out of audits", async t => {
  const { ServerCommandWorker, syncOwnGuildCommands } = await import("../src/discord/server-command-sync.ts");
  const { DiscordApiError } = await import("../src/discord/rest.ts");
  for (const [status, code] of [[403, 50001], [404, 10004]]) {
    const { db, directory, own } = await fixture();
    await own(); await directory.setManifest(BOT, {});
    const store = new ServerCommands(db);
    await store.replace(BOT, GUILD, USER, "commands", [command]);
    const logs: string[] = [];
    const mocked = t.mock.method(console, "log", (line: string) => { logs.push(line); });
    let reads = 0;
    const rest = { get: async () => { reads++; throw new DiscordApiError("GET", "/commands", status!, { code, message: "Missing Access" }); } } as unknown as DiscordRest;
    const worker = new ServerCommandWorker(db, (app, guild) => syncOwnGuildCommands(rest, app!, guild, directory));
    await db.query("update server_command_syncs set due_at = now()");
    assert.equal(await worker.runDue(), 1);
    assert.equal((await db.query("select 1 from server_command_syncs where app_id = $1 and guild_id = $2", [APP, GUILD])).rowCount, 0);
    assert.match((await store.get(BOT, GUILD))!.sync_error!, /Missing Access/);
    for (let i = 0; i < 3; i++) {
      await store.audit(BOT); await store.enqueue(BOT); await store.enqueue(BOT, GUILD);
      assert.equal((await db.query("select 1 from server_command_syncs")).rowCount, 0);
      assert.equal(await worker.runDue(), 0);
    }
    assert.equal(reads, 1);
    assert.equal(logs.filter(line => line.includes('"type":"guild_sync_skipped"')).length, 1);
    mocked.mock.restore();
  }
});

test("the first page save racing an inline manifest write is requeued after that write finishes", { timeout: 15_000 }, async t => {
  const { botCommand } = await import("../src/discord/commands.ts");
  const { db, directory, pool } = await fixture();
  await directory.unbind(BOT, G2);
  const before = { commands: [{ name: "fixed", description: "Before" }] };
  const after = { commands: [{ name: "fixed", description: "After" }] };
  await directory.setManifest(BOT, before);
  let current: any = { ...botCommand((await directory.bot(BOT))!, before), id: "existing" };
  let enter!: () => void, release!: () => void, writes = 0;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const rest = { get: async () => [current], patch: async (_path: string, { body }: any) => {
    if (++writes === 1) { enter(); await held; }
    current = { ...body, id: "existing" }; return current;
  } } as unknown as DiscordRest;
  const registrar = new CommandRegistrar({ directory, rest, applicationId: "shared" });
  const publishing = releaseBot({ directory, registrar }, BOT, after);
  await started;
  await new ServerCommands(db).replace(BOT, GUILD, USER, "commands", [command]);
  const other = new PgBotDirectory(pool());
  const worker = new CommandRegistrar({ directory: other, rest, applicationId: "shared" });
  await drain(db, other, rest, worker);
  assert.deepEqual(current.options.map((c: any) => c.name), ["fixed", "rules"]);
  release(); await publishing;
  assert.deepEqual(current.options.map((c: any) => c.name), ["fixed"]);
  assert.ok((await db.query("select due_at from server_command_syncs where guild_id = $1", [GUILD])).rows[0].due_at);
  await drain(db, other, rest, worker);
  assert.deepEqual(current.options.map((c: any) => c.name), ["fixed", "rules"]);
});

test("an unchanged legacy page set cannot bypass the new text checks", async () => {
  const { db, store } = await fixture();
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  for (const description of ["\u200b", "bad\u0085text"]) {
    const commands = [{ ...command, description }];
    await db.query("update bot_server_commands set commands = $3 where bot_id = $1 and guild_id = $2", [BOT, GUILD, JSON.stringify(commands)]);
    await assert.rejects(store.replace(BOT, GUILD, USER, "commands", commands), /description of 1 to 100|control characters/);
  }
});
