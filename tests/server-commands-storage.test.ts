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
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import type { BotModal } from "../src/types.ts";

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
  await db.query("update bot_server_command_changes set at = now() - interval '61 minutes' where bot_id = $1 and guild_id = $2", [BOT, GUILD]);
  await store.replace(BOT, GUILD, USER, "forms", {});
});

test("an enqueue failure rolls back the set and rate, leaving no change-log line", async () => {
  const { db } = await fixture();
  const store = new ServerCommands(db, async () => { throw new Error("queue unavailable"); });
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [command]), /queue unavailable/);
  assert.equal(await store.get(BOT, GUILD), null);
  assert.equal((await db.query("select 1 from bot_server_command_changes")).rowCount, 0);
  assert.equal((await db.query("select 1 from bot_changes where kind = 'server_commands'")).rowCount, 0);
});

test("new-name attempts are charged across retries and nodes, scoped to app/server/UTC day", async () => {
  const { db, pool, own, store } = await fixture();
  await own();
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  assert.equal((await db.query("select 1 from server_command_name_attempts")).rowCount, 0); // Saves preflight; writes charge.
  const secondNode = pool();
  await chargeServerCommandNames(db, BOT, APP, GUILD, Array.from({ length: 48 }, (_, i) => `n${i}`));
  const results = await Promise.allSettled([db, secondNode, db].map(sql => chargeServerCommandNames(sql, BOT, APP, GUILD, ["retry"])));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 2);
  const failure = results.find(result => result.status === "rejected") as PromiseRejectedResult;
  assert.equal(failure.reason.message, "This app can try at most 50 new command names in this server per day. Keep the current names or try again tomorrow (UTC).");
  await chargeServerCommandNames(db, BOT, APP, GUILD, []);
  await store.replace(BOT, GUILD, USER, "commands", [command]);
  await store.replace(BOT, GUILD, USER, "commands", [{ ...command, description: "Changed words" }]);
  await assert.rejects(store.replace(BOT, GUILD, USER, "commands", [{ ...command, name: "new" }]), { message: failure.reason.message });
  await chargeServerCommandNames(db, BOT, APP, G2, ["retry"]);
  await chargeServerCommandNames(db, BOT, "other-app", GUILD, ["retry"]);
  await db.query("update server_command_name_attempts set day = day - 1 where app_id = $1 and guild_id = $2", [APP, GUILD]);
  await chargeServerCommandNames(db, BOT, APP, GUILD, ["retry"]);
  assert.equal((await db.query("select names from server_command_name_attempts where app_id = $1 and guild_id = $2", [APP, GUILD])).rows[0].names, 1);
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

test("the app/server advisory lock serializes two nodes and releases even when work throws", async () => {
  const { db, pool } = await fixture();
  const other = pool();
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const order: string[] = [];
  const first = withServerCommandLock(db, APP, GUILD, async sql => {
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
  assert.equal((await db.query("select 1 from bot_server_command_changes")).rowCount, 0);
  await new PreviewServer(db).drop(BOT, 1);
  assert.equal((await previews.read(BOT, 1, GUILD)).revision, 0);
});
