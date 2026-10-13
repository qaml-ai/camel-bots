// The Discord servers bots are in, for the team (src/ops/servers.ts, src/discord/guilds.ts; migrations/061): the shared
// gateway's GUILD_CREATE and GUILD_UPDATE kept in discord_guilds; the 6-hourly refresh of every app's servers and their
// counts, a page at a time, that never changes the shared app's `installed` (product state), marks an own app's gone
// only from a complete, non-empty listing and within a cap, never over what the gateway wrote meanwhile, reads unknown
// owners longest-unchecked first, skips apps that aren't ready, stops on a drain and never logs a token; its own timer
// on the watcher's lease; and the `servers` tool's rows, one per Discord server.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Db } from "../src/db.ts";
import { DiscordApps, DiscordRest, LocalTokenVault, PgBotDirectory, gatewayHandler } from "../src/discord/index.ts";
import { appGuildRemoved } from "../src/discord/guilds.ts";
import { SERVERS_REFRESH_MS, dashboardServers, refreshServers, type ServersRefreshOptions, type ServersRefreshed } from "../src/ops/servers.ts";
import { dashboardBots } from "../src/ops/queries.ts";
import { OpsWatcher, refreshServersDue } from "../src/ops/watcher.ts";
import type { Ownership } from "../src/storage/index.ts";
import { FakeApps, FakeRest, type FakeResponse } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
const rest = await new FakeRest().start();
const fakes = new FakeApps();
after(async () => { await rest.stop(); await pg?.close(); });

const ANA = "300000000000000001";
const SHARED_TOKEN = "shared-camel-app-token-0123456789";
/** What each bot token's servers are, as GET /users/@me/guilds lists them (by id, as Discord does). */
const listed = new Map<string, Array<Record<string, unknown>>>();
/** A token's GET /users/@me/guilds refused, or answering its first page whatever `after` says. */
const listing = new Map<string, FakeResponse | "stuck">();
/** Runs while a token's first page is asked for: the gateway writing meanwhile. */
const meanwhile = new Map<string, () => Promise<void>>();
/** GET /guilds/{id}: a token's own answer for a server, else the full server here, else 404. */
const answers = new Map<string, (guild: string) => FakeResponse | undefined>();
const full = new Map<string, Record<string, unknown>>();
rest.handler = async req => {
  const token = String(req.headers.authorization ?? "").replace(/^Bot /, "");
  const url = new URL(req.path, "http://discord.test");
  const guilds = listed.get(token);
  if (guilds && url.pathname === "/users/@me/guilds") {
    const run = meanwhile.get(token);
    meanwhile.delete(token);
    await run?.();
    const refused = listing.get(token);
    if (refused === "stuck") return { body: guilds.slice(0, 200) };
    if (refused) return refused;
    const after = BigInt(url.searchParams.get("after") ?? "0");
    return { body: guilds.filter(guild => BigInt(guild.id as string) > after).slice(0, Number(url.searchParams.get("limit") ?? 200)) };
  }
  const one = /^\/guilds\/(\d+)$/.exec(url.pathname);
  if (guilds && one) return answers.get(token)?.(one[1]!) ?? (full.has(one[1]!) ? { body: full.get(one[1]!) } : { status: 404, body: { message: "Unknown Guild", code: 10004 } });
  return fakes.handle(req);
};

const guildId = (n: number) => `1000000000000${String(n).padStart(5, "0")}`;
const servers = (from: number, n: number, fields: (i: number) => Record<string, unknown> = () => ({})) =>
  Array.from({ length: n }, (_, i) => ({ id: guildId(from + i), name: `Server ${from + i}`, icon: null, owner: false, permissions: "0", ...fields(i) }));
const shared = () => new DiscordRest({ token: SHARED_TOKEN, baseUrl: rest.url });
const old = "now() - interval '1 day'";
const clear = async () => {
  for (const table of ["bot_events", "discord_bindings", "discord_bots", "app_bots", "app_guilds", "discord_apps", "discord_guilds", "ops_state"]) await pg!.db.query(`delete from ${table}`);
  await pg!.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
  for (const map of [listed, listing, meanwhile, answers, full]) map.clear();
  rest.requests.length = 0;
};
const newApps = () => new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
/** Own apps of Ana's, connected (ready). */
const connect = async (apps: DiscordApps, n: number) => {
  const made = Array.from({ length: n }, () => fakes.add({ owner: ANA }));
  for (const app of made) await apps.connect(ANA, app.token);
  return made;
};
/** A refresh, with what it logged. */
async function refresh(options: Partial<ServersRefreshOptions> = {}): Promise<{ done: ServersRefreshed; lines: string[] }> {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  console.error = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    return { done: await refreshServers(pg!.db, { shared: shared(), gapMs: 0, ...options }), lines };
  } finally {
    Object.assign(console, { log, error });
  }
}
const sharedRow = async (guild: string) => (await pg!.db.query("select * from discord_guilds where guild = $1", [guild])).rows[0];
const ownRows = async (app: string) => (await pg!.db.query("select guild, installed, member_count, online_count, features, name from app_guilds where app = $1 order by guild", [app])).rows;
const installedOf = async (db: Db, app: string) => (await db.query("select guild from app_guilds where app = $1 and installed order by guild", [app])).rows.map(row => row.guild);

test("the shared gateway's GUILD_CREATE and GUILD_UPDATE keep a server's details in discord_guilds", { skip }, async () => {
  await clear();
  const directory = new PgBotDirectory(pg!.db);
  const handle = gatewayHandler({ directory, dispatch: () => {}, onError: error => { throw error; } });
  const GUILD = guildId(1);
  await handle("GUILD_CREATE", { id: GUILD, name: "Cafe", member_count: 900, preferred_locale: "es-ES", features: ["COMMUNITY"], premium_tier: 1, owner_id: ANA, joined_at: "2026-09-30T10:00:00+00:00", channels: [], members: [] });
  const row = await sharedRow(GUILD);
  assert.deepEqual(Object.fromEntries(Object.entries(row).filter(([key]) => key !== "updated_at")), {
    guild: GUILD, name: "Cafe", installed: true, member_count: 900, online_count: null, locale: "es-ES", features: ["COMMUNITY"], boost_tier: 1, owner_id: ANA,
    joined_at: new Date("2026-09-30T10:00:00Z"), counted_at: null, details_checked_at: null,
  });
  await handle("GUILD_UPDATE", { id: GUILD, name: "Café", preferred_locale: "en-US", features: [], premium_tier: 0, owner_id: "300000000000000002" });
  const updated = await sharedRow(GUILD);
  assert.deepEqual([updated.name, updated.locale, updated.features, updated.boost_tier, updated.owner_id, updated.member_count, updated.joined_at],
    ["Café", "en-US", [], 0, "300000000000000002", 900, new Date("2026-09-30T10:00:00Z")], "what GUILD_UPDATE leaves out is kept");
  // The install flow's write (a name only) keeps the details too; an id that isn't a snowflake writes nothing.
  await directory.guildInstalled(GUILD, "Café");
  assert.equal((await sharedRow(GUILD)).locale, "en-US");
  await handle("GUILD_CREATE", { id: "not-an-id", name: "Odd" });
  assert.equal((await pg!.db.query("select count(*)::int as n from discord_guilds")).rows[0].n, 1);
});

test("the refresh: every app's counts, 200 a page; the shared app's installs untouched; an own app's gone ones marked; apps not ready skipped", { skip, timeout: 60_000 }, async () => {
  await clear();
  const apps = newApps();
  const [ready, needsToken, disabled, failing] = await connect(apps, 4);
  await pg!.db.query("update discord_apps set status = 'needs_token' where application_id = $1", [needsToken.id]);
  await pg!.db.query("update discord_apps set status = 'disabled' where application_id = $1", [disabled.id]);

  // The shared app is in 250 servers: two pages.
  const list = servers(10, 250, i => ({ features: i === 0 ? ["COMMUNITY", "VERIFIED"] : [], approximate_member_count: 1000 - i, approximate_presence_count: 100 - Math.floor(i / 3) }));
  listed.set(SHARED_TOKEN, list);
  const [first, back, known, leaving, unread, sixth] = list.map(guild => guild.id) as [string, string, string, string, string, string];
  const gone = guildId(1), joining = guildId(2);
  await pg!.db.query(`insert into discord_guilds (guild, name, installed, updated_at) values ($1, 'Gone', true, ${old}), ($2, 'Back', false, ${old}), ($3, 'Leaving', true, ${old})`, [gone, back, leaving]);
  await pg!.db.query(`insert into discord_guilds (guild, name, installed, owner_id, locale, updated_at) values ($1, 'Known', true, $2, 'ja', ${old})`, [known, ANA]);
  const before = new Map((await pg!.db.query("select guild, updated_at from discord_guilds")).rows.map(row => [row.guild, row.updated_at.getTime()]));
  full.set(first, { id: first, name: "Server 10", owner_id: ANA, preferred_locale: "pt-BR", premium_tier: 3, features: ["COMMUNITY", "VERIFIED"] });
  full.set(sixth, { id: sixth, name: "Server 15", owner_id: "300000000000000002", preferred_locale: "de", premium_tier: 0, features: [] });
  // While the listing is read, the gateway says the bot left one listed server and joined one not listed yet.
  const directory = new PgBotDirectory(pg!.db);
  meanwhile.set(SHARED_TOKEN, async () => {
    await directory.guildRemoved(leaving);
    await directory.guildInstalled(joining, "Just joined");
  });

  // The ready app (serving no bot) is in two servers, and no longer in a third; the others have rows of their own.
  listed.set(ready.token, [{ id: guildId(500), name: "Own A", features: ["COMMUNITY"], approximate_member_count: 50, approximate_presence_count: 7 }, { id: guildId(501), name: "Own B" }]);
  for (const app of [ready, needsToken, disabled, failing]) {
    await pg!.db.query(`insert into app_guilds (app, guild, name, installed, updated_at) values ($1, $2, 'Before', true, ${old})`, [app.id, guildId(600)]);
  }
  listed.set(needsToken.token, servers(700, 1));
  listed.set(disabled.token, servers(701, 1));
  listed.set(failing.token, []);
  listing.set(failing.token, { status: 403, body: { message: "Missing Access", code: 50001 } });

  const { done, lines } = await refresh({ apps, detailsPerApp: 3 });
  assert.deepEqual(done, { apps: 2, failed: 1, skipped: 0, guilds: 252, removed: 1, detailed: 2, stopped: false });

  // Two pages, each asking for counts; the second after the first page's last server.
  const pages = rest.find("GET", /^\/users\/@me\/guilds/).filter(req => req.headers.authorization === `Bot ${SHARED_TOKEN}`).map(req => Object.fromEntries(new URL(req.path, "http://d").searchParams));
  assert.deepEqual(pages, [{ limit: "200", with_counts: "true" }, { limit: "200", with_counts: "true", after: list[199]!.id }]);
  const firstRow = await sharedRow(first);
  assert.deepEqual([firstRow.name, firstRow.installed, firstRow.member_count, firstRow.online_count, firstRow.features, firstRow.owner_id, firstRow.locale, firstRow.boost_tier],
    ["Server 10", true, 1000, 100, ["COMMUNITY", "VERIFIED"], ANA, "pt-BR", 3]);
  assert.ok(firstRow.counted_at instanceof Date && Date.now() - firstRow.counted_at.getTime() < 60_000);
  assert.equal((await pg!.db.query("select count(*)::int as n from discord_guilds where installed and counted_at is not null")).rows[0].n, 248,
    "servers the gateway never told us of added, installed; the ones it says the app isn't in left so");
  // The shared app's installs are the gateway's alone: not one changed, nor its time.
  for (const [guild, installed] of [[gone, true], [back, false], [known, true], [leaving, false], [joining, true]] as const) {
    assert.equal((await sharedRow(guild)).installed, installed, guild);
  }
  for (const guild of [gone, back, known]) assert.equal((await sharedRow(guild)).updated_at.getTime(), before.get(guild), guild);
  assert.deepEqual([(await sharedRow(back)).member_count, (await sharedRow(leaving)).counted_at], [999, null], "counts for one listed; none over the gateway's newer word");
  assert.deepEqual([(await sharedRow(known)).locale, (await sharedRow(known)).member_count], ["ja", 998], "an owner known: not read again");
  // At most 3 servers read one by one, owners unknown: a 404 is passed, and the next read.
  const reads = (token: string) => rest.find("GET", /^\/guilds\/\d+$/).filter(req => req.headers.authorization === `Bot ${token}`).map(req => req.path);
  assert.deepEqual(reads(SHARED_TOKEN), [`/guilds/${first}`, `/guilds/${unread}`, `/guilds/${sixth}`]);
  assert.deepEqual([(await sharedRow(sixth)).locale, (await sharedRow(unread)).owner_id], ["de", null]);
  assert.deepEqual(reads(ready.token), [`/guilds/${guildId(500)}`, `/guilds/${guildId(501)}`], "an own app's with its own token");

  assert.deepEqual(await ownRows(ready.id), [
    { guild: guildId(500), installed: true, member_count: 50, online_count: 7, features: ["COMMUNITY"], name: "Own A" },
    { guild: guildId(501), installed: true, member_count: null, online_count: null, features: null, name: "Own B" },
    { guild: guildId(600), installed: false, member_count: null, online_count: null, features: null, name: "Before" },
  ]);
  // Not ready: never asked with their tokens, their rows as they were. A failed listing marks nothing gone.
  for (const app of [needsToken, disabled, failing]) assert.deepEqual(await installedOf(pg!.db, app.id), [guildId(600)]);
  for (const app of [needsToken, disabled]) assert.equal(rest.requests.filter(req => req.headers.authorization === `Bot ${app.token}` && req.path.startsWith("/users/@me/guilds")).length, 0);
  // What it logged: the failure, once, and the totals; never a token.
  assert.equal(lines.filter(line => line.includes("ops_servers_refresh_failed")).length, 1);
  assert.ok(lines.some(line => line.includes("ops_servers_refresh_failed") && line.includes(failing.id)), lines.join("\n"));
  assert.ok(lines.some(line => line.includes('"name":"ops_servers_refresh"')));
  for (const token of [SHARED_TOKEN, ready.token, needsToken.token, disabled.token, failing.token]) assert.ok(!lines.join("\n").includes(token));
  const stored = JSON.stringify([(await pg!.db.query("select * from app_guilds")).rows, (await pg!.db.query("select * from discord_guilds")).rows]);
  for (const token of [SHARED_TOKEN, ready.token]) assert.ok(!stored.includes(token));

  // The next refresh reads the owners never asked for first, not the ones that just failed.
  rest.requests.length = 0;
  await refresh({ apps, detailsPerApp: 2 });
  assert.deepEqual(reads(SHARED_TOKEN), [`/guilds/${list[6]!.id}`, `/guilds/${list[7]!.id}`]);
});

test("an empty or short listing marks nothing gone for the shared app; an own app's gone ones only within the cap", { skip, timeout: 60_000 }, async () => {
  await clear();
  const apps = newApps();
  const [empty, short, fewer] = await connect(apps, 3);
  await pg!.db.query(`insert into discord_guilds (guild, name, installed, updated_at) select g, 'S', true, ${old} from unnest($1::text[]) g`, [[guildId(1), guildId(2), guildId(3)]]);
  listed.set(SHARED_TOKEN, []);
  // Each app had 10 servers. One lists none, one 2 of them (8 would go: past max(5, 20%)), one 7 (3 go).
  const ten = Array.from({ length: 10 }, (_, i) => guildId(100 + i));
  for (const app of [empty, short, fewer]) {
    await pg!.db.query(`insert into app_guilds (app, guild, name, installed, updated_at) select $1, g, 'A', true, ${old} from unnest($2::text[]) g`, [app.id, ten]);
  }
  listed.set(empty.token, []);
  listed.set(short.token, ten.slice(0, 2).map(id => ({ id, name: "A" })));
  listed.set(fewer.token, ten.slice(0, 7).map(id => ({ id, name: "A" })));
  const { done, lines } = await refresh({ apps });
  assert.equal(done.removed, 3);
  assert.equal((await pg!.db.query("select count(*)::int as n from discord_guilds where installed")).rows[0].n, 3, "the shared app lists none: all still installed");
  assert.deepEqual(await installedOf(pg!.db, empty.id), ten, "an empty listing marks nothing gone");
  assert.deepEqual(await installedOf(pg!.db, short.id), ten, "8 of 10 at once: kept");
  assert.deepEqual(await installedOf(pg!.db, fewer.id), ten.slice(0, 7));
  assert.deepEqual(lines.filter(line => line.includes("ops_servers_removal_skipped")).map(line => JSON.parse(line)), [{ type: "ops_servers_removal_skipped", app: short.id, going: 8, of: 10 }]);
  // A short listing for the shared app (1 of 3) changes no install either.
  listed.set(SHARED_TOKEN, [{ id: guildId(1), name: "S" }]);
  await refresh();
  assert.equal((await pg!.db.query("select count(*)::int as n from discord_guilds where installed")).rows[0].n, 3);
});

test("a listing past maxPages, or one that doesn't move on, is incomplete: nothing marked gone", { skip, timeout: 60_000 }, async () => {
  await clear();
  const apps = newApps();
  const [big, stuck] = await connect(apps, 2);
  for (const app of [big, stuck]) await pg!.db.query(`insert into app_guilds (app, guild, name, installed, updated_at) values ($1, $2, 'Old', true, ${old})`, [app.id, guildId(1)]);
  listed.set(SHARED_TOKEN, []);
  listed.set(big.token, servers(1000, 450));
  listed.set(stuck.token, servers(2000, 250));
  listing.set(stuck.token, "stuck");
  const { done } = await refresh({ apps, maxPages: 2, detailsPerApp: 0 });
  assert.equal(done.removed, 0);
  assert.equal(rest.find("GET", /^\/users\/@me\/guilds/).filter(req => req.headers.authorization === `Bot ${big.token}`).length, 2);
  assert.equal(rest.find("GET", /^\/users\/@me\/guilds/).filter(req => req.headers.authorization === `Bot ${stuck.token}`).length, 2, "a full page that didn't move on: stopped");
  assert.equal((await installedOf(pg!.db, big.id)).length, 401, "the 400 read are kept, the old one too");
  for (const app of [big, stuck]) assert.ok((await installedOf(pg!.db, app.id)).includes(guildId(1)));
});

test("the gateway's GUILD_DELETE during a listing stands, even for a server with no row yet", { skip }, async () => {
  await clear();
  const apps = newApps();
  const [app] = await connect(apps, 1);
  listed.set(SHARED_TOKEN, []);
  listed.set(app!.token, servers(10, 2));
  // Discord listed both before the bot was removed from the second; its GUILD_DELETE lands while the listing is read.
  meanwhile.set(app!.token, () => appGuildRemoved(pg!.db, app!.id, guildId(11)));
  await refresh({ apps, detailsPerApp: 0 });
  assert.deepEqual((await ownRows(app!.id)).map(row => [row.guild, row.installed]), [[guildId(10), true], [guildId(11), false]]);
});

test("a token refused mid-run: the app goes needs_token, one line is logged, and the next app is refreshed", { skip, timeout: 60_000 }, async () => {
  await clear();
  const apps = newApps();
  const [revoked, limited, next] = await connect(apps, 3);
  listed.set(SHARED_TOKEN, []);
  listed.set(revoked!.token, servers(10, 3));
  listed.set(limited!.token, servers(20, 3));
  listed.set(next!.token, servers(30, 1));
  // Its token reset after the listing: the first server read is a 401. The other's reads are rate limited.
  answers.set(revoked!.token, () => ({ status: 401, body: { message: "401: Unauthorized", code: 0 } }));
  answers.set(limited!.token, () => ({ status: 429, body: { message: "You are being rate limited.", retry_after: 60, global: false } }));
  const { lines } = await refresh({ apps });
  const reads = (token: string) => rest.find("GET", /^\/guilds\/\d+$/).filter(req => req.headers.authorization === `Bot ${token}`).length;
  assert.equal(reads(revoked!.token), 1, "stopped at the 401");
  assert.equal(reads(limited!.token), 1, "stopped at the 429");
  // The client marks it as it refuses the call (DiscordApps.client's onUnauthorized), without waiting on the write.
  for (const deadline = Date.now() + 3000; (await apps.find(revoked!.id))!.status !== "needs_token" && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await apps.find(revoked!.id))!.status, "needs_token");
  for (const app of [revoked!, limited!]) assert.equal(lines.filter(line => line.includes("ops_servers_refresh_failed") && line.includes(app.id)).length, 1, app.id);
  assert.deepEqual(await installedOf(pg!.db, next!.id), [guildId(30)]);
  assert.deepEqual((await installedOf(pg!.db, revoked!.id)).length, 3, "what it listed is kept");
});

test("a drain stops the refresh between requests, and the watcher keeps it on its own timer and lease", { skip, timeout: 60_000 }, async () => {
  await clear();
  const apps = newApps();
  const [one, two] = await connect(apps, 2);
  listed.set(SHARED_TOKEN, []);
  listed.set(one!.token, servers(10, 1));
  listed.set(two!.token, servers(20, 1));
  const stop = new AbortController();
  meanwhile.set(one!.token, async () => stop.abort());
  rest.requests.length = 0;
  const { done } = await refresh({ apps, signal: stop.signal });
  assert.equal(done.stopped, true);
  assert.equal(rest.requests.filter(req => req.headers.authorization === `Bot ${two!.token}`).length, 0, "nothing more asked after it");
  assert.deepEqual(await installedOf(pg!.db, one!.id), [guildId(10)], "what it read is kept");

  // refreshServersDue: once in 6 hours; a refresh stopped or failing isn't kept, so the next tick runs it again.
  let runs = 0, outcome: "ok" | "stopped" | "throws" = "ok";
  const fake = async () => {
    runs++;
    if (outcome === "throws") throw new Error("database down");
    return { apps: 1, failed: 0, skipped: 0, guilds: 3, removed: 0, detailed: 0, stopped: outcome === "stopped" };
  };
  const at = (hours: number) => new Date(Date.UTC(2026, 9, 12, 0) + hours * 3600_000);
  const signal = new AbortController().signal;
  assert.equal(await refreshServersDue(pg!.db, fake, signal, at(0)), true);
  assert.equal(await refreshServersDue(pg!.db, fake, signal, at(5)), false, "not again within 6 hours");
  assert.equal(SERVERS_REFRESH_MS, 6 * 3600_000);
  outcome = "stopped";
  await refreshServersDue(pg!.db, fake, signal, at(6));
  outcome = "throws";
  await refreshServersDue(pg!.db, fake, signal, at(6.1));
  outcome = "ok";
  await refreshServersDue(pg!.db, fake, signal, at(6.2));
  await refreshServersDue(pg!.db, fake, signal, at(6.3));
  assert.equal(runs, 4);
  const { rows: [kept] } = await pg!.db.query("select value from ops_state where key = 'servers_refresh'");
  assert.deepEqual(JSON.parse(kept.value), { apps: 1, failed: 0, skipped: 0, guilds: 3, removed: 0, detailed: 0, stopped: false, at: at(6.2).toISOString() });

  // The watcher: only with its lease; its stop stops a refresh under way, and `settled` waits for it.
  await pg!.db.query("delete from ops_state");
  let holds = false, aborted = false, started = () => {};
  const begun = new Promise<void>(resolve => { started = resolve; });
  const ownership = { acquire: async () => (holds ? { claim: {} } : { owner: "other" }), holds: () => holds } as unknown as Ownership;
  const watcher = new OpsWatcher({
    db: pg!.db, ownership,
    servers: signal => new Promise(resolve => {
      started();
      signal.addEventListener("abort", () => { aborted = true; resolve({ apps: 0, failed: 0, skipped: 0, guilds: 0, removed: 0, detailed: 0, stopped: true }); });
    }),
  });
  assert.equal(await watcher.refreshServers(), false, "no lease, no refresh");
  holds = true;
  await watcher.run();
  const running = watcher.refreshServers();
  await begun;
  watcher.stop();
  await watcher.settled();
  assert.equal(await running, true);
  assert.equal(aborted, true);
  assert.equal((await pg!.db.query("select count(*)::int as n from ops_state where key = 'servers_refresh'")).rows[0].n, 0, "a stopped refresh isn't kept");
});

test("the servers tool: one row per Discord server, its apps' rows merged, biggest first; never the owner's id", { skip }, async () => {
  await clear();
  const db = pg!.db;
  const BEN = "300000000000000011", STRANGER = "300000000000000099", DICEY = "700000000000009001", ZED = "700000000000009003", BROKEN = "700000000000009002";
  const [big, personal, teams, gone, appOnly] = [guildId(11), guildId(12), guildId(13), guildId(14), guildId(15)];
  await db.query("insert into users (id, name) values ($1, 'Ben') on conflict do nothing", [BEN]);
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values
    ($1, $4, $1, 'Dicey', 'k', 'SEALED', 'ready'), ($2, $5, $2, 'Zed', 'k', 'SEALED', 'ready'), ($3, $4, $3, 'Broken', 'k', 'SEALED', 'needs_token')`, [DICEY, ZED, BROKEN, ANA, BEN]);
  await db.query("insert into discord_bots (bot, name, app) values ('b1', 'dice', null), ('b2', 'teamtest', null), ('b3', 'dicey', $1), ('b4', 'zed', $2)", [DICEY, ZED]);
  await db.query("insert into app_bots (bot, owner) values ('b1', $1), ('b2', $2), ('b3', $1), ('b4', $2)", [ANA, BEN]);
  // dice is in five channels of the big server, and in Ana's; teamtest in five channels of one server.
  const five = Array.from({ length: 5 }, (_, i) => `20000000000000000${i}`);
  await db.query("insert into discord_bindings (guild, bot, channels) values ($1, 'b1', $4), ($2, 'b1', '{}'), ($3, 'b2', $4), ($1, 'b3', '{}')", [big, personal, teams, five]);
  // The big server holds the shared app and two own apps, each row knowing part of it.
  await db.query(`insert into discord_guilds (guild, name, installed, member_count, online_count, locale, features, boost_tier, owner_id, joined_at, counted_at, updated_at) values
    ($1, 'Big community', true, 12000, 900, 'en-US', '{COMMUNITY,PARTNERED}', 3, $5, '2026-09-01T00:00:00Z', now() - interval '2 hours', ${old}),
    ($2, 'Ana''s place', true, 3, 1, 'pt-BR', '{}', 0, $6, null, null, ${old}),
    ($3, 'Team server', true, null, null, null, null, null, null, null, null, ${old}),
    ($4, 'Left', false, 50, null, null, null, null, null, null, null, ${old})`, [big, personal, teams, gone, STRANGER, ANA]);
  await db.query(`insert into app_guilds (app, guild, name, installed, member_count, online_count, locale, owner_id, joined_at, counted_at, updated_at) values
    ($1, $3, 'Big community', true, 11990, 880, null, $5, null, now() - interval '1 hour', ${old}),
    ($2, $3, 'Big community!', true, 12345, null, 'fr', $6, '2026-10-01T00:00:00Z', null, now()),
    ($1, $4, 'Ana''s other place', true, 8, null, null, $7, null, null, ${old}),
    ($1, $8, 'Left too', false, 9, null, null, null, null, null, ${old}),
    ($9, $10, 'Broken app''s', true, 99999, null, null, null, null, null, ${old})`, [DICEY, ZED, big, appOnly, STRANGER, BEN, ANA, guildId(16), BROKEN, guildId(17)]);
  // Reader one used dice and zed: one person reached, not two. Used events only (the bots tool's), quiet ones included
  // (dice saved what reader six said without answering, though reader six, who saw nothing, isn't reached): a failure,
  // and messages dice only heard, aren't.
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, at) values
    ('b1', 1, 'command', true, 1, 'n', '400000000000000001', false, now() - interval '1 hour'), ('b1', 1, 'message', true, 1, 'n', '400000000000000002', true, now() - interval '2 days'),
    ('b1', 1, 'message', false, 1, 'n', '400000000000000001', false, now() - interval '3 days'), ('b1', 1, 'message', true, 1, 'n', '400000000000000003', true, now() - interval '10 days'),
    ('b1', 1, 'message', true, 1, 'n', '400000000000000005', false, now() - interval '2 days'),
    ('b1', 1, 'schedule', true, 1, 'n', null, true, now() - interval '1 day'), ('b3', 1, 'command', true, 1, 'n', '400000000000000004', false, now() - interval '1 hour'),
    ('b4', 1, 'command', true, 1, 'n', '400000000000000001', false, now() - interval '1 hour')`);
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, worked, at) values
    ('b1', 1, 'message', true, 1, 'n', '400000000000000006', false, true, now() - interval '2 days'),
    ('b1', 1, 'message', true, 1, 'n', '400000000000000007', false, false, now() - interval '2 days')`);
  // What happened in each server, as events say since they record it: in the big one, a command and a message dice
  // answered, two it only heard, one it failed on, and one older than a week; in Ana's, one heard. Two answered in a DM
  // (no server) count nowhere.
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, guild, at) values
    ('b1', 1, 'command', true, 1, 'n', '400000000000000005', false, $1, now() - interval '1 hour'), ('b1', 1, 'message', true, 1, 'n', '400000000000000005', true, $1, now() - interval '2 hours'),
    ('b1', 1, 'message', true, 1, 'n', '400000000000000006', false, $1, now() - interval '2 hours'), ('b3', 1, 'reaction', true, 1, 'n', '400000000000000006', false, $1, now() - interval '3 hours'),
    ('b1', 1, 'message', false, 1, 'n', '400000000000000006', true, $1, now() - interval '3 hours'), ('b1', 1, 'message', true, 1, 'n', '400000000000000006', true, $1, now() - interval '8 days'),
    ('b1', 1, 'message', true, 1, 'n', '400000000000000007', false, $2, now() - interval '1 hour'),
    ('b1', 1, 'message', true, 1, 'n', '400000000000000007', true, null, now() - interval '1 hour'), ('b1', 1, 'command', true, 1, 'n', '400000000000000007', false, null, now() - interval '1 hour')`,
  [big, personal]);

  const rows = await dashboardServers(db, [BEN]);
  assert.deepEqual(rows.map(row => [row.guild, row.apps]), [
    [big, ["shared camel app", "own app: Dicey", "own app: Zed"]], [appOnly, ["own app: Dicey"]], [personal, ["shared camel app"]], [teams, ["shared camel app"]],
  ], "one row per server, with each of its apps (ready ones only), biggest first, unknown sizes last");
  const [merged, other, mine, team] = rows as [typeof rows[0], typeof rows[0], typeof rows[0], typeof rows[0]];
  assert.deepEqual(merged, {
    guild: big, name: "Big community!", apps: ["shared camel app", "own app: Dicey", "own app: Zed"],
    members: 11990, online: 880, locale: "fr", community: true, verified_or_partnered: true, boost_tier: 3,
    created: new Date(Number((BigInt(big) >> 22n) + 1420070400000n)).toISOString(), joined_at: "2026-09-01T00:00:00.000Z", counted_at: merged.counted_at,
    owner_is_builder: true, bots: ["dice", "dicey", "zed"], events_7d: 10, people_reached_7d: 5, used_7d: 2, heard_7d: 2, team: false,
  }, "the freshest name and locale, the latest counted members, features from the row that has them, the first app's join, all bots");
  assert.ok(Date.now() - Date.parse(merged.counted_at!) < 3700_000 && Date.now() - Date.parse(merged.counted_at!) > 3500_000);
  assert.deepEqual([other.bots, other.owner_is_builder, other.events_7d], [["dicey"], true, 1], "the app's bot's owner owns the server");
  assert.deepEqual([mine.owner_is_builder, mine.community, mine.verified_or_partnered, mine.locale, mine.team, mine.events_7d], [true, false, false, "pt-BR", false, 6]);
  assert.deepEqual([mine.used_7d, mine.heard_7d, other.used_7d, other.heard_7d], [0, 1, 0, 0], "a server's own events only, never its bots' elsewhere");
  assert.deepEqual([team.owner_is_builder, team.members, team.community, team.bots, team.team, team.events_7d], [null, null, null, ["teamtest"], true, 0], "an owner not known yet is null");
  const text = JSON.stringify(rows);
  assert.ok(!text.includes(STRANGER) && !text.includes(ANA) && !text.includes(BEN) && !text.includes("SEALED") && !text.includes("400000000000000001"), "no owner ids, tokens or end users");

  // The bots tool's `servers` counts distinct servers: five channels of one server are one.
  const bots = await dashboardBots(db, [BEN]);
  assert.deepEqual(Object.fromEntries(bots.map(bot => [bot.name, bot.servers])), { dice: 2, teamtest: 1, dicey: 1, zed: 0 });
});
