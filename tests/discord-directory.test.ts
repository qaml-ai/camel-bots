import { test, after } from "node:test";
import assert from "node:assert/strict";
import { MIGRATIONS, migrate } from "../src/db.ts";
import { BindingConflict, MemoryBotDirectory, type BotDirectory } from "../src/discord/directory.ts";
import type { HandlerName } from "../src/types.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { dmRoute } from "../src/discord/messages.ts";
import { testDatabase } from "./discord/pg.ts";
import { testDatabase as storageDatabase } from "./storage-helpers.ts";

const pg = await testDatabase();
after(() => pg?.close());
const skip = pg ? false : "TEST_DATABASE_URL is not set";

const C1 = "200000000000000001";
const C2 = "200000000000000002";

let n = 0;
/** Unique ids per test, so the Postgres tests share one schema without interfering. */
const ids = () => {
  const k = `${++n}`;
  return { a: `a${k}`, b: `b${k}`, name: (s: string) => `${s}${k}`, guild: `1000000000000${k.padStart(5, "0")}`, other: `1100000000000${k.padStart(5, "0")}` };
};

let apps = 0;
/** A bring-your-own app's id: a real row for Postgres (bots reference it), any id for the in-memory directory. */
async function makeApp(label: string): Promise<string> {
  const id = `7100000000000${String(++apps).padStart(5, "0")}`;
  if (label === "postgres") {
    await pg!.db.query("insert into users (id, name) values ('300000000000000001', 'Ana') on conflict do nothing");
    await pg!.db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, '300000000000000001', $1, 'app', 'k', 't', 'ready')", [id]);
  }
  return id;
}

const implementations: Array<[string, () => BotDirectory, string | false]> = [
  ["memory", () => new MemoryBotDirectory(), false],
  ["postgres", () => new PgBotDirectory(pg!.db), skip],
];

for (const [label, make, skipped] of implementations) {
  test(`${label}: profiles, manifests and bindings round-trip`, { skip: skipped }, async () => {
    const d = make();
    const { a, name, guild } = ids();
    assert.equal(await d.bot(a), null);
    await d.upsertBot({ id: a, name: name("mochi"), prefix: "m!", description: "The cat" });
    assert.deepEqual(await d.bot(a), { id: a, name: name("mochi"), prefix: "m!", description: "The cat" });
    assert.equal(await d.manifest(a), null);
    const manifest = { commands: [{ name: "roll", description: "Roll", ephemeral: true }] };
    await d.setManifest(a, manifest);
    assert.deepEqual(await d.manifest(a), manifest);
    await d.setManifest(a, null);
    assert.equal(await d.manifest(a), null);
    await assert.rejects(d.setManifest("nobody", manifest), BindingConflict);

    await d.bind(a, guild, [C1, C1, C2]);
    assert.deepEqual(await d.guildBots(guild), [{ bot: { id: a, name: name("mochi"), prefix: "m!", description: "The cat" }, channels: [C1, C2], manifest: null }]);
    // With its released manifest: what reactions and members routing reads.
    await d.setManifest(a, { reactions: true });
    assert.deepEqual((await d.guildBots(guild))[0]!.manifest, { reactions: true });
    await d.setManifest(a, null);
    assert.deepEqual(await d.botGuilds(a), [guild]);
    assert.equal(await d.isBoundChannel(a, C2), true);
    await d.bind(a, guild, [C2]);
    assert.equal(await d.isBoundChannel(a, C1), false, "re-binding replaces the channels");
    await assert.rejects(d.bind(a, guild, ["not-a-channel"]), /channel ids/);
    await assert.rejects(d.bind("nobody", guild, []), /unknown bot/);
    await d.unbind(a, guild);
    assert.deepEqual(await d.guildBots(guild), []);
  });

  test(`${label}: a bot's handlers are the version it runs has, read with it: no copy for a stale manifest to hold`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, name, guild } = ids();
    /** Release `version` with `handlers` (null: a version made before they were kept), as a release or rollback does. */
    const release = async (bot: string, version: number, handlers: HandlerName[] | null) => {
      if (label === "memory") return (d as MemoryBotDirectory).setHandlers(bot, handlers);
      await pg!.db.query(`insert into bot_versions (bot, version, script, manifest, handlers) values ($1, $2, '', '{}', $3)
        on conflict (bot, version) do update set handlers = excluded.handlers`, [bot, version, handlers]);
      await pg!.db.query("insert into bot_releases (bot, version) values ($1, $2) on conflict (bot) do update set version = excluded.version", [bot, version]);
    };
    const handlers = async () => (await d.guildBots(guild))[0]!.handlers;
    await d.upsertBot({ id: a, name: name("mochi") });
    await d.bind(a, guild, [C1]);
    assert.equal(await handlers(), undefined, "no release: not known");
    await release(a, 1, null);
    assert.equal(await handlers(), undefined, "a version made before they were kept: not known");
    await release(a, 2, ["command"]);
    assert.deepEqual(await handlers(), ["command"]);
    // The directory's manifest left behind (an older node's release, a release that failed after its pointer moved):
    // the handlers still follow the version it runs.
    await d.setManifest(a, { commands: [{ name: "chat", description: "an older release's" }] });
    assert.deepEqual(await handlers(), ["command"]);
    await release(a, 3, ["message", "command"]);
    assert.deepEqual(await handlers(), ["message", "command"]);

    // A bring-your-own app's bot has them too, for its gateway; its profile stays only its profile.
    const app = await makeApp(label);
    await d.createBot({ id: b, name: name("pebble"), app });
    assert.equal((await d.appBot(app))!.handlers, undefined);
    await release(b, 1, ["command"]);
    assert.deepEqual((await d.appBot(app))!.handlers, ["command"]);
    assert.deepEqual(await d.bot(b), { id: b, name: name("pebble"), app });
  });

  test(`${label}: a bot chats in DMs with its manifest's dmChat, else as carried over: released, on the shared app, with a message handler, not paused`, { skip: skipped }, async () => {
    const d = make();
    const { a, name } = ids();
    const release = async (handlers: HandlerName[] | null) => {
      if (label === "memory") return (d as MemoryBotDirectory).setHandlers(a, handlers);
      await pg!.db.query("insert into bot_versions (bot, version, script, manifest, handlers) values ($1, 1, '', '{}', $2) on conflict (bot, version) do update set handlers = excluded.handlers", [a, handlers]);
      await pg!.db.query("insert into bot_releases (bot, version) values ($1, 1) on conflict (bot) do nothing", [a]);
    };
    const carried = async (on: boolean) => {
      if (label === "memory") return void (on ? (d as MemoryBotDirectory).dmChatCarried.add(a) : (d as MemoryBotDirectory).dmChatCarried.delete(a));
      await pg!.db.query("update discord_bots set dm_chat_carried = $2 where bot = $1", [a, on]);
    };
    const paused = async (on: boolean) => {
      if (label === "memory") return void (on ? (d as MemoryBotDirectory).paused.add(a) : (d as MemoryBotDirectory).paused.delete(a));
      await pg!.db.query("insert into users (id, name) values ('300000000000000001', 'Ana') on conflict do nothing");
      await pg!.db.query("insert into app_bots (bot, owner, paused) values ($1, '300000000000000001', $2) on conflict (bot) do update set paused = excluded.paused", [a, on]);
    };
    assert.equal(await d.dmChats(a), false, "no such bot");
    await d.upsertBot({ id: a, name: name("aria") });
    await d.setManifest(a, { dmChat: true });
    await release(["message"]);
    assert.equal(await d.dmChats(a), true);
    await release(null);
    assert.equal(await d.dmChats(a), true, "handlers not known: as it always did");
    await release(["command"]);
    assert.equal(await d.dmChats(a), false, "no message handler");
    await release(["message", "command"]);
    await paused(true);
    assert.equal(await d.dmChats(a), false, "paused");
    await paused(false);
    // Left out: the carry-over; set, the manifest's.
    await d.setManifest(a, {});
    assert.equal(await d.dmChats(a), false);
    await carried(true);
    assert.equal(await d.dmChats(a), true, "carried over");
    await d.setManifest(a, { dmChat: false });
    assert.equal(await d.dmChats(a), false, "its maker turned it off");
    await d.setManifest(a, { dmChat: true });
    await d.setApp(a, await makeApp(label));
    assert.equal(await d.dmChats(a), false, "its own app's DMs are its own");
    await d.setApp(a, null);
    await d.setManifest(a, null);
    assert.equal(await d.dmChats(a), false, "unpublished");
  });

  test(`${label}: names and prefixes can't collide in a guild, renames included`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, name, guild, other } = ids();
    await d.upsertBot({ id: a, name: name("mochi"), prefix: "m!" });
    await d.upsertBot({ id: b, name: name("mochi") });
    await d.bind(a, guild, []);
    await assert.rejects(d.bind(b, guild, []), /already called/);
    await d.bind(b, other, []);
    await d.upsertBot({ id: b, name: name("rex"), prefix: "M!x" });
    await assert.rejects(d.bind(b, guild, []), /overlaps/);
    await d.upsertBot({ id: b, name: name("rex"), prefix: "r!" });
    await d.bind(b, guild, []);
    await assert.rejects(d.upsertBot({ id: b, name: name("mochi") }), /already called/);
    assert.equal((await d.bot(b))!.name, name("rex"), "a refused rename changes nothing");
  });

  test(`${label}: two same-named bots binding to one guild at once: exactly one wins`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, name, guild } = ids();
    await d.upsertBot({ id: a, name: name("twin") });
    await d.upsertBot({ id: b, name: name("twin") });
    const results = await Promise.allSettled([d.bind(a, guild, []), d.bind(b, guild, [])]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal((await d.guildBots(guild)).length, 1);
  });

  test(`${label}: a rename racing a bind can't produce a collision`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, name, guild } = ids();
    await d.upsertBot({ id: a, name: name("one") });
    await d.upsertBot({ id: b, name: name("two") });
    await d.bind(a, guild, []);
    await Promise.allSettled([d.bind(b, guild, []), d.upsertBot({ id: a, name: name("two") })]);
    const names = (await d.guildBots(guild)).map((g) => g.bot.name);
    assert.equal(new Set(names).size, names.length, `names in the guild: ${names.join(", ")}`);
  });

  test(`${label}: removing a bot drops its bindings and returns its guilds`, { skip: skipped }, async () => {
    const d = make();
    const { a, name, guild, other } = ids();
    await d.upsertBot({ id: a, name: name("gone") });
    await d.bind(a, guild, [C1]);
    await d.bind(a, other, []);
    assert.deepEqual((await d.removeBot(a)).sort(), [guild, other].sort());
    assert.equal(await d.bot(a), null);
    assert.deepEqual(await d.guildBots(guild), []);
    assert.equal(await d.isBoundChannel(a, C1), false);
  });

  test(`${label}: a bot under its own app leaves the shared app's guild lists and never collides there`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, name, guild } = ids();
    const app = await makeApp(label);
    const second = await makeApp(label);
    await d.upsertBot({ id: a, name: name("mochi"), prefix: "m!" });
    await d.upsertBot({ id: b, name: name("rex") });
    await d.bind(a, guild, [C1]);
    await d.setApp(a, app);
    assert.equal((await d.bot(a))!.app, app);
    assert.equal((await d.appBot(app))!.id, a);
    assert.equal(await d.appBot(second), null);
    assert.deepEqual(await d.guildBots(guild), [], "the shared app's routing and commands don't see it");
    assert.deepEqual(await d.channels(a, guild), [C1]);
    assert.equal(await d.isBoundChannel(a, C1), true);
    // A shared bot may take its name and prefix in that guild.
    await d.upsertBot({ id: b, name: name("mochi"), prefix: "m!x" });
    await d.bind(b, guild, [C2]);
    // A profile change keeps the app; one app serves one bot.
    await d.upsertBot({ id: a, name: name("mochi"), description: "The cat" });
    assert.equal((await d.bot(a))!.app, app);
    await assert.rejects(d.setApp(b, app), /already serves another bot/);
    // Back to the shared app: refused while its name collides there, then fine.
    await assert.rejects(d.setApp(a, null), /already called/);
    assert.equal((await d.bot(a))!.app, app, "a refused move changes nothing");
    await d.upsertBot({ id: b, name: name("rex") });
    await d.setApp(a, null);
    assert.equal((await d.bot(a))!.app, undefined);
    assert.deepEqual((await d.guildBots(guild)).map((g) => g.bot.id).sort(), [a, b].sort());

    // A new bot can start under its own app (createBot), never the shared app's; one app still serves one bot, and an
    // id is created once.
    await d.createBot({ id: `${a}x`, name: name("pip"), app: second });
    assert.deepEqual(await d.bot(`${a}x`), { id: `${a}x`, name: name("pip"), app: second });
    await assert.rejects(d.createBot({ id: `${b}x`, name: name("pop"), app: second }), /already serves another bot/);
    assert.equal(await d.bot(`${b}x`), null);
    await assert.rejects(d.createBot({ id: `${a}x`, name: name("pip") }), /already exists/);
    // A profile save never moves a bot. One racing a delete (read before it, saved after) adds the bot back on the
    // shared app: its app stays free.
    await d.upsertBot({ id: b, name: name("rex"), app: second });
    assert.equal((await d.bot(b))!.app, undefined);
    const read = (await d.bot(`${a}x`))!;
    await d.removeBot(`${a}x`);
    await d.upsertBot({ ...read, description: "Saved late" });
    assert.equal((await d.bot(`${a}x`))!.app, undefined);
    assert.equal(await d.appBot(second), null);
  });

  test(`${label}: the sent-message record, who people talk to in DMs, and installs`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, guild } = ids();
    const message = `3${guild.slice(1)}`;
    await d.recordSent(a, C1, message);
    await d.recordSent(b, C1, message);
    assert.equal(await d.sentBy(C1, message), a, "the first record stands");
    assert.equal(await d.sentBy(C2, message), null);
    // In a DM, up to a time: the newest bot's message recently (never camel-builder's or camelBot's own), and when
    // camel-builder last wrote there.
    const dm = `dm-${guild}`;
    const [later, ours, theirs] = [`9${guild.slice(1)}`, `8${guild.slice(2)}1`, `8${guild.slice(2)}2`];
    await d.recordSent(b, dm, later);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await d.recordSent("@builder", dm, ours);
    await d.recordSent("@camel", dm, theirs);
    const sent = await d.dmLastSent(dm, 60_000, Date.now() + 1_000);
    assert.equal(sent.bot?.bot, b);
    assert.ok(Math.abs(sent.bot!.at - Date.now()) < 5_000 && sent.builderAt! > sent.bot!.at, JSON.stringify(sent));
    // Up to just after the bot's message: camel-builder hadn't written yet.
    assert.deepEqual(await d.dmLastSent(dm, 60_000, sent.bot!.at + 1), { bot: sent.bot, builderAt: null });
    // Past the window: no bot's message, but camel-builder's still counts.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(await d.dmLastSent(dm, 15, Date.now() + 1_000), { bot: null, builderAt: sent.builderAt });
    assert.deepEqual(await d.dmLastSent(C2, 60_000, Date.now()), { bot: null, builderAt: null });
    const user = `4${guild.slice(1)}`;
    // Nobody's row: camel-builder. A switch says who it was; switching to the same one keeps since when.
    assert.equal(await d.dmTalk(user), null);
    assert.equal(await d.switchDm(user, a), "@builder");
    const since = (await d.dmTalk(user))!.since;
    assert.equal((await d.dmTalk(user))!.talkedTo, "@builder");
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(await d.switchDm(user, a), a);
    assert.deepEqual([(await d.dmTalk(user))!.since, (await d.dmTalk(user))!.talkedTo], [since, "@builder"], "the same one: nothing changes");
    assert.equal(await d.switchDm(user, b), a);
    assert.ok((await d.dmTalk(user))!.since > since);
    // Who they talked to before is kept by each change (camel-builder's <dm> block).
    assert.equal((await d.dmTalk(user))!.talkedTo, a);
    await d.switchDm(user, "@builder");
    assert.deepEqual([(await d.dmTalk(user))!.to, (await d.dmTalk(user))!.talkedTo], ["@builder", b]);
    await d.switchDm(user, b);
    assert.equal((await d.dmTalk(user))!.typedAt, null);
    await d.dmTyped(user);
    assert.ok(Math.abs((await d.dmTalk(user))!.typedAt! - Date.now()) < 5_000);
    // Each bot's button message; a clear (or a move) with `was` only while it is that message.
    const [m1, m2, m3] = [`5${guild.slice(1)}`, `6${guild.slice(1)}`, `7${guild.slice(1)}`];
    await d.setDmButton(user, a, m1);
    await d.setDmButton(user, b, m2);
    await d.setDmButton(user, a, null, m3);
    await d.setDmButton(user, a, m3, m2);
    assert.deepEqual((await d.dmTalk(user))!.buttons, { [a]: m1, [b]: m2 });
    await d.setDmButton(user, a, null, m1);
    assert.deepEqual((await d.dmTalk(user))!.buttons, { [b]: m2 });
    // The last message from a bot that chats in DMs, other than the one they talk to (b).
    await d.dmFromBot(user, b, m2);
    assert.equal((await d.dmTalk(user))!.lastBot, null);
    await d.dmFromBot(user, a, m3);
    const { lastBot } = (await d.dmTalk(user))!;
    assert.deepEqual([lastBot?.bot, lastBot?.message], [a, m3]);
    // The last message from a bot that can't read DMs, until camelBot's note about it (once); the bot picked just once.
    await d.dmCantRead(user, b, m1);
    assert.deepEqual([(await d.dmTalk(user))!.cantRead?.bot, (await d.dmTalk(user))!.cantRead?.message], [b, m1]);
    assert.equal(await d.dmNoted(user, m2), false);
    assert.equal(await d.dmNoted(user, m1), true);
    assert.equal(await d.dmNoted(user, m1), false);
    assert.equal((await d.dmTalk(user))!.cantRead, null);
    await d.dmPicked(user, a);
    assert.equal((await d.dmTalk(user))!.picked, a);
    await d.dmPicked(user, null);
    assert.equal((await d.dmTalk(user))!.picked, null);
    // Rows are made by whatever needs one first.
    const other = `8${guild.slice(1)}`;
    await d.setDmButton(other, a, m1);
    assert.deepEqual([(await d.dmTalk(other))?.to, (await d.dmTalk(other))?.buttons], ["@builder", { [a]: m1 }]);
    await d.guildInstalled(guild, "Cafe");
    await d.guildRemoved(guild);
    if (d instanceof PgBotDirectory) assert.equal(await d.isInstalled(guild), false);
    if (d instanceof MemoryBotDirectory) assert.equal(d.installed.has(guild), false);
  });

  test(`${label}: a bare mention's bot: the last of them to speak in the channels, else the first added to the guild`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, name, guild, other } = ids();
    const here = `5${guild.slice(1)}`, parent = `6${guild.slice(1)}`, elsewhere = `7${guild.slice(1)}`;
    await d.upsertBot({ id: a, name: name("anna") });
    await d.upsertBot({ id: b, name: name("bert") });
    await d.bind(b, guild, [here]);
    await d.bind(a, guild, [here]);
    await d.bind(a, other, []);
    assert.equal(await d.mentionedBot(guild, [here], [a, b]), b, "nobody has spoken: the first added");
    assert.equal(await d.mentionedBot(other, [here], [a, b]), a, "the first added to that guild");
    await d.recordSent(a, elsewhere, `8${guild.slice(1)}`);
    assert.equal(await d.mentionedBot(guild, [here], [a, b]), b, "speaking elsewhere doesn't count");
    await d.recordSent(a, parent, `81${guild.slice(2)}`);
    assert.equal(await d.mentionedBot(guild, [here, parent], [a, b]), a, "a thread's parent counts");
    await d.recordSent(b, here, `82${guild.slice(2)}`);
    assert.equal(await d.mentionedBot(guild, [here, parent], [a, b]), b, "the last to speak");
    assert.equal(await d.mentionedBot(guild, [here, parent], [a]), a, "only the bots asked about");
  });

  test(`${label}: what bots made: a create's key once, its channel once Discord answers, and only the live ones`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, guild } = ids();
    await d.upsertBot({ id: a, name: `n${a}` });
    await d.upsertBot({ id: b, name: `n${b}` });
    const entry = { guild, parent: C1, kind: "thread" as const, name: "ticket-1" };
    assert.equal(await d.startCreate(a, "k1", entry), null, "new");
    const pending = await d.startCreate(a, "k1", { ...entry, name: "other" });
    assert.deepEqual({ ...pending, at: 0 }, { ...entry, channel: null, at: 0 }, "a retry gets the first run's row, still waiting");
    assert.ok(Math.abs(pending!.at - Date.now()) < 60_000);
    // Another bot's key of the same text is its own.
    assert.equal(await d.startCreate(b, "k1", entry), null);
    await d.finishCreate(a, "k1", "900000000000000001");
    assert.equal((await d.startCreate(a, "k1", entry))!.channel, "900000000000000001");
    assert.equal((await d.createdChannel(a, "900000000000000001"))!.kind, "thread");
    assert.equal(await d.createdChannel(b, "900000000000000001"), null, "another bot's");
    // A refused create is forgotten; a finished one is not.
    await d.abortCreate(b, "k1");
    assert.equal(await d.startCreate(b, "k1", entry), null);
    await d.abortCreate(a, "k1");
    assert.ok(await d.createdChannel(a, "900000000000000001"));
    await d.startCreate(a, "k2", { guild, parent: null, kind: "channel", name: "ticket-2" });
    await d.finishCreate(a, "k2", "900000000000000002");
    assert.deepEqual(await d.createdIn(a, guild, "channel"), ["900000000000000002"]);
    assert.deepEqual(await d.createdIn(a, guild, "thread"), ["900000000000000001"]);
    await d.forgetCreated(a, "900000000000000002");
    assert.equal(await d.createdChannel(a, "900000000000000002"), null);
    assert.deepEqual(await d.createdIn(a, guild, "channel"), []);
    // A retry of the event that deleted it still gets its id back, and makes nothing.
    assert.equal((await d.startCreate(a, "k2", entry))!.channel, "900000000000000002");
    // Roles it made are kept the same way.
    await d.startCreate(a, "k3", { guild, parent: null, kind: "role", name: "Verified" });
    await d.finishCreate(a, "k3", "900000000000000003");
    assert.equal((await d.createdChannel(a, "900000000000000003"))!.kind, "role");
    assert.deepEqual(await d.createdIn(a, guild, "role"), ["900000000000000003"]);
    // So are emojis, stickers and scheduled events.
    for (const [n, kind] of [[4, "emoji"], [5, "sticker"], [6, "event"]] as const) {
      await d.startCreate(a, `k${n}`, { guild, parent: null, kind, name: `made-${kind}` });
      await d.finishCreate(a, `k${n}`, `90000000000000000${n}`);
      assert.deepEqual(await d.createdIn(a, guild, kind), [`90000000000000000${n}`]);
    }
    // Whose channels and threads (live, never a role or the rest): a message there is its maker's to hear.
    assert.deepEqual([...await d.madeBy(["900000000000000001", "900000000000000002", "900000000000000003", "900000000000000004", "900000000000000006", "900000000000000099"])], [["900000000000000001", a]]);
    assert.deepEqual([...await d.madeBy([])], []);
  });

  test(`${label}: moderation actions: a key once, done once Discord answered, a refused one forgotten`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, guild } = ids();
    await d.upsertBot({ id: a, name: `n${a}` });
    await d.upsertBot({ id: b, name: `n${b}` });
    const action = { guild, action: "ban", target: "300000000000000001", reason: "raid" };
    assert.equal(await d.startAction(a, "k1", action), null, "new");
    assert.deepEqual(await d.startAction(a, "k1", action), { done: false }, "a retry finds the first run's, not done");
    assert.equal(await d.startAction(b, "k1", action), null, "another bot's key is its own");
    await d.finishAction(a, "k1");
    assert.deepEqual(await d.startAction(a, "k1", action), { done: true });
    // A refused action is forgotten; a done one is not.
    await d.abortAction(a, "k1");
    assert.deepEqual(await d.startAction(a, "k1", action), { done: true });
    await d.abortAction(b, "k1");
    assert.equal(await d.startAction(b, "k1", action), null);
  });

  test(`${label}: owner DM reservations are atomic, per bot and owner, and expire after 10 minutes`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, guild, other } = ids();
    const owner = "300000000000000001";
    await d.upsertBot({ id: a, name: `n${a}` });
    await d.upsertBot({ id: b, name: `n${b}` });
    const raced = await Promise.all([d.claimOwnerDm(a, guild, owner), d.claimOwnerDm(a, guild, owner)]);
    assert.equal(raced.filter(Boolean).length, 1);
    assert.equal(await d.claimOwnerDm(a, other, owner), false, "same owner in another server");
    assert.equal(await d.claimOwnerDm(b, guild, owner), true);
    assert.equal(await d.claimOwnerDm(a, guild, "300000000000000002"), true);
    if (d instanceof MemoryBotDirectory) d.actions.get(a)!.get(`owner-dm:${owner}`)!.at = Date.now() - 600_001;
    else {
      const restarted = new PgBotDirectory(pg!.db);
      assert.equal(await restarted.claimOwnerDm(a, guild, owner), false, "survives a new directory instance");
      await pg!.db.query("update discord_actions set at = now() - interval '10 minutes 1 second' where bot = $1 and key = $2", [a, `owner-dm:${owner}`]);
    }
    assert.equal(await d.claimOwnerDm(a, guild, owner), true);
  });

  test(`${label}: the moderation breaker: what a bot destroyed in the window, its trip, and a clean start once it lifts`, { skip: skipped }, async () => {
    const d = make();
    const { a, b, guild } = ids();
    await d.upsertBot({ id: a, name: `n${a}` });
    await d.upsertBot({ id: b, name: `n${b}` });
    const act = (key: string, action: string, n?: number) => d.startAction(a, key, { guild, action, target: "300000000000000001", reason: null, ...(n ? { n } : {}) });
    // Counted from before Discord answers; `n` summed; a refused one taken back; other actions and bots not counted.
    await act("k1", "ban");
    await act("k2", "kick");
    await d.finishAction(a, "k2");
    await act("k3", "purge", 40);
    await act("k4", "timeout");
    await act("k5", "ban");
    await d.abortAction(a, "k5");
    await d.startAction(b, "k1", { guild, action: "ban", target: "300000000000000001", reason: null });
    assert.equal(await d.destroyed(a, ["ban", "kick"], 600_000), 2);
    assert.equal(await d.destroyed(a, ["purge"], 600_000), 40);
    assert.equal(await d.destroyed(a, ["ban", "kick"], 0), 0, "nothing in an empty window");
    // Tripped once: a second trip while it is on changes nothing.
    assert.equal(await d.breaker(a), null);
    const trip = await d.tripBreaker(a, { kind: "members", count: 3, max: 2, guild }, 60_000);
    assert.deepEqual([trip.kind, trip.count, trip.max, trip.guild], ["members", 3, 2, guild]);
    assert.ok(Math.abs(trip.until.getTime() - Date.now() - 60_000) < 5_000);
    assert.deepEqual(await d.tripBreaker(a, { kind: "channels", count: 9, max: 5, guild }, 3_600_000), trip);
    assert.deepEqual(await d.breaker(a), trip);
    assert.equal(await d.breaker(b), null);
    assert.equal(await d.destroyed(a, ["ban", "kick"], 600_000), 2, "still counted while it is on");
    // Lifted (docs/operations/moderation-breaker.md): what came before doesn't count again, and it can trip anew.
    if (d instanceof PgBotDirectory) await pg!.db.query("update moderation_breakers set until = now() where bot = $1", [a]);
    else (d as MemoryBotDirectory).breakers.get(a)!.until = new Date();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(await d.breaker(a), null);
    assert.equal(await d.destroyed(a, ["ban", "kick"], 600_000), 0);
    await act("k6", "ban");
    assert.equal(await d.destroyed(a, ["ban", "kick"], 600_000), 1);
    const again = await d.tripBreaker(a, { kind: "channels", count: 6, max: 5, guild }, 60_000);
    assert.deepEqual([again.kind, again.count], ["channels", 6]);
    if (d instanceof PgBotDirectory) {
      const { rows } = await pg!.db.query("select trips, notified_at from moderation_breakers where bot = $1", [a]);
      assert.deepEqual(rows, [{ trips: 2, notified_at: null }]);
    }
  });
}

test("postgres: a guild holds at most 100 bots", { skip }, async () => {
  const d = new PgBotDirectory(pg!.db);
  const { name, guild } = ids();
  for (let i = 0; i < 100; i++) {
    await d.upsertBot({ id: `cap${n}_${i}`, name: name(`cap${i}x`) });
    await d.bind(`cap${n}_${i}`, guild, []);
  }
  await d.upsertBot({ id: `cap${n}_100`, name: name("cap100x") });
  await assert.rejects(d.bind(`cap${n}_100`, guild, []), /at most 100/);
});

test("postgres: old sent-message records are pruned", { skip }, async () => {
  const d = new PgBotDirectory(pg!.db);
  await d.recordSent("old", C2, "500000000000000001");
  await pg!.db.query("update discord_sent set sent_at = now() - interval '40 days' where message = '500000000000000001'");
  await d.recordSent("new", C2, "500000000000000002");
  assert.ok((await d.pruneSent(30 * 86_400_000)) >= 1);
  assert.equal(await d.sentBy(C2, "500000000000000001"), null);
  assert.equal(await d.sentBy(C2, "500000000000000002"), "new");
});

test("migrations apply once", { skip }, async () => {
  assert.deepEqual(await migrate(pg!.db, MIGRATIONS), []);
  const { rows } = await pg!.db.query("select name from schema_migrations order by name");
  assert.ok(rows.some((r) => r.name === "001_discord.sql"));
});

test("migrations/111: bots that answered in a DM in 30 days carry dmChat over; only people who DMed one of those keep talking to it, whatever old nodes write after", { skip }, async () => {
  // Every migration before 111 (file names sort below "111").
  const { pool } = await storageDatabase({ upTo: "111" });
  const db = pool();
  await db.query("insert into users (id, name) values ('300000000000000001', 'Ana')");
  await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ('710000000000000001', '300000000000000001', '710000000000000001', 'app', 'k', 't', 'ready')");
  await db.query("insert into discord_bots (bot, name, app, manifest) values ('talky', 'talky', null, '{}'), ('quiet', 'quiet', null, '{}'), ('old', 'old', null, '{}'), ('own', 'own', '710000000000000001', '{}')");
  const [ANA, BO, CY, DI, ED, FY] = ["400000000000000001", "400000000000000002", "400000000000000003", "400000000000000004", "400000000000000005", "400000000000000006"];
  const event = (bot: string, user: string, guild: string | null, acted: boolean, daysAgo: number) =>
    db.query("insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, guild, acted, at) values ($1, 1, 'message', true, 1, 'n', $2, $3, $4, now() - $5 * interval '1 day')", [bot, user, guild, acted, daysAgo]);
  await event("talky", ANA, null, true, 2);
  // In a server; a DM it posted nothing for; a DM 40 days ago: none carries over.
  await event("quiet", BO, "100000000000000001", true, 1);
  await event("quiet", BO, null, false, 1);
  await event("old", ED, null, true, 40);
  // An own app's DMs (its own): carried, though it means nothing there, and nobody keeps talking to it.
  await event("own", DI, null, true, 1);
  // Fy used talky only in a server (its command): that was their DM target, but they never DMed it.
  await event("talky", FY, "100000000000000001", true, 1);
  await db.query(`insert into discord_dm (user_id, bot, updated_at) values
    ($1, 'talky', now() - interval '3 days'), ($2, 'quiet', now()), ($3, '@builder', now()), ($4, 'own', now()), ($5, 'old', now()), ($6, 'talky', now())`,
  [ANA, BO, CY, DI, ED, FY]);
  await migrate(db);
  const carried = (await db.query("select bot from discord_bots where dm_chat_carried order by bot")).rows.map((row) => row.bot);
  assert.deepEqual(carried, ["own", "talky"]);
  const { rows } = await db.query("select talking_to, since < now() - interval '2 days' as kept_since, buttons, typed_at, last_bot from discord_dm order by user_id");
  assert.deepEqual(rows.map((row) => [row.talking_to, row.kept_since, row.buttons, row.typed_at, row.last_bot]), [
    ["talky", true, {}, null, null],
    [null, false, {}, null, null],
    [null, false, {}, null, null],
    [null, false, {}, null, null],
    [null, false, {}, null, null],
    [null, false, {}, null, null],
  ]);
  // A node still running the old code, during the deploy: using a bot in a server writes its old DM target (setDmBot's
  // SQL). Nothing reads it: Ana still talks to talky, Fy and a newcomer to camel-builder.
  const d = new PgBotDirectory(db);
  for (const [user, bot] of [[ANA, "quiet"], [FY, "talky"], ["400000000000000007", "talky"]]) {
    await db.query("insert into discord_dm (user_id, bot) values ($1, $2) on conflict (user_id) do update set bot = excluded.bot, updated_at = now()", [user, bot]);
  }
  const dm = (user: string) => ({ id: "500000000000000001", channel_id: "600000000000000001", author: { id: user, username: "x" }, content: "hi" });
  assert.deepEqual([await dmRoute(d, dm(ANA)), await dmRoute(d, dm(FY)), await dmRoute(d, dm("400000000000000007"))],
    [{ to: "talky", via: "target" }, { to: "@builder", via: "target" }, { to: "@builder", via: "target" }]);
});


for (const [label, make, skipped] of implementations) {
  test(`${label}: final fixes: omitted message origins are null, without inheriting channel history`, { skip: skipped }, async () => {
    const d = make(), { a, guild } = ids();
    await d.recordSent(a, C1, `${a}-public`, 1, guild);
    // Streams and non-host sends do not attribute a DM budget.
    await d.recordSent(a, C1, `${a}-stream`);
    assert.equal(await d.sentOrigin(a, C1, `${a}-stream`), null);
    await d.recordSent(a, C1, `${a}-owner`, 1, null);
    assert.equal(await d.sentOrigin(a, C1), null);
    assert.equal(await d.sentOrigin(a, C1, `${a}-public`), guild);
  });

  test(`${label}: final fixes: unknown reply targets use the bot's latest DM origin`, { skip: skipped }, async () => {
    const d = make(), { a, b, guild } = ids();
    await d.recordSent(a, C1, `${a}-owner`, 1, null);
    await d.recordSent(a, C1, `${a}-public`, 1, guild);
    await d.recordSent(b, C1, `${a}-stranger`, 1, null);
    assert.equal(await d.sentOrigin(a, C1, "person-replied-to-themselves"), guild);
    assert.equal(await d.sentOrigin(a, C1, `${a}-stranger`), guild, "another bot's message is not the reply target");
    assert.equal(await d.sentOrigin(a, C1, `${a}-owner`), null, "an explicit owner-budget reply must stay null");
    assert.equal(await d.sentOrigin(a, C2, "unknown"), null, "another channel cannot supply the origin");
  });
}

test("postgres: final fixes: recording a message never reads channel history", { skip }, async () => {
  const queries: string[] = [];
  const db = { query: (sql: string, args: unknown[]) => { queries.push(sql); return pg!.db.query(sql, args); } };
  const d = new PgBotDirectory(db as never), { a } = ids();
  await d.recordSent(a, C1, `${a}-message`);
  assert.equal(queries.length, 1);
  assert.doesNotMatch(queries[0]!, /\bselect\b/i);
});
