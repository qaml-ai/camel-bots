// The Discord servers bots are in, for the team (src/ops/servers.ts, src/discord/guilds.ts; migrations/049): the shared
// gateway's GUILD_CREATE and GUILD_UPDATE kept in discord_guilds; the 6-hourly refresh of every app's servers and their
// counts, a page at a time, ones no longer listed marked gone (never from a failed or partial listing, nor over what the
// gateway wrote meanwhile), apps that aren't ready skipped and tokens never logged; and the `servers` tool's rows.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DiscordApps, DiscordRest, LocalTokenVault, PgBotDirectory, gatewayHandler } from "../src/discord/index.ts";
import { SERVERS_REFRESH_MS, dashboardServers, refreshServers } from "../src/ops/servers.ts";
import { refreshExternal } from "../src/ops/watcher.ts";
import { FakeApps, FakeRest } from "./discord/fakes.ts";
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
/** GET /guilds/{id}: the full server (404 without). */
const full = new Map<string, Record<string, unknown>>();
/** Runs while the shared app's first page is asked for: the gateway writing meanwhile. */
let meanwhile: (() => Promise<void>) | null = null;
rest.handler = async req => {
  const token = String(req.headers.authorization ?? "").replace(/^Bot /, "");
  const url = new URL(req.path, "http://discord.test");
  const guilds = listed.get(token);
  if (guilds && url.pathname === "/users/@me/guilds") {
    if (guilds.length === 0 && token !== SHARED_TOKEN) return { status: 403, body: { message: "Missing Access", code: 50001 } };
    const run = meanwhile;
    meanwhile = null;
    await run?.();
    const after = BigInt(url.searchParams.get("after") ?? "0");
    return { body: guilds.filter(guild => BigInt(guild.id as string) > after).slice(0, Number(url.searchParams.get("limit") ?? 200)) };
  }
  const one = /^\/guilds\/(\d+)$/.exec(url.pathname);
  if (guilds && one) return full.has(one[1]!) ? { body: full.get(one[1]!) } : { status: 404, body: { message: "Unknown Guild", code: 10004 } };
  return fakes.handle(req);
};

const guildId = (n: number) => `1000000000000${String(n).padStart(5, "0")}`;
const clear = async () => {
  for (const table of ["bot_events", "discord_bindings", "discord_bots", "app_bots", "app_guilds", "discord_apps", "discord_guilds", "ops_state"]) await pg!.db.query(`delete from ${table}`);
  await pg!.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
};

test("the shared gateway's GUILD_CREATE and GUILD_UPDATE keep a server's details in discord_guilds", { skip }, async () => {
  await clear();
  const directory = new PgBotDirectory(pg!.db);
  const handle = gatewayHandler({ directory, dispatch: () => {}, onError: error => { throw error; } });
  const GUILD = guildId(1);
  await handle("GUILD_CREATE", { id: GUILD, name: "Cafe", member_count: 900, preferred_locale: "es-ES", features: ["COMMUNITY"], premium_tier: 1, owner_id: ANA, joined_at: "2026-09-30T10:00:00+00:00", channels: [], members: [] });
  const row = async () => (await pg!.db.query("select * from discord_guilds where guild = $1", [GUILD])).rows[0];
  assert.deepEqual(Object.fromEntries(Object.entries(await row()).filter(([key]) => key !== "updated_at")), {
    guild: GUILD, name: "Cafe", installed: true, member_count: 900, online_count: null, locale: "es-ES", features: ["COMMUNITY"], boost_tier: 1, owner_id: ANA,
    joined_at: new Date("2026-09-30T10:00:00Z"), counted_at: null,
  });
  await handle("GUILD_UPDATE", { id: GUILD, name: "Café", preferred_locale: "en-US", features: [], premium_tier: 0, owner_id: "300000000000000002" });
  const updated = await row();
  assert.deepEqual([updated.name, updated.locale, updated.features, updated.boost_tier, updated.owner_id, updated.member_count, updated.joined_at],
    ["Café", "en-US", [], 0, "300000000000000002", 900, new Date("2026-09-30T10:00:00Z")], "what GUILD_UPDATE leaves out is kept");
  // The install flow's write (a name only) keeps the details too.
  await directory.guildInstalled(GUILD, "Café");
  assert.equal((await row()).locale, "en-US");
});

test("the refresh: every app's servers and counts, 200 a page; gone ones marked; never over the gateway, from a failed listing, nor for apps not ready", { skip, timeout: 60_000 }, async () => {
  await clear();
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const [ready, needsToken, disabled, failing] = [fakes.add({ owner: ANA }), fakes.add({ owner: ANA }), fakes.add({ owner: ANA }), fakes.add({ owner: ANA })];
  for (const app of [ready, needsToken, disabled, failing]) await apps.connect(ANA, app.token);
  await pg!.db.query("update discord_apps set status = 'needs_token' where application_id = $1", [needsToken.id]);
  await pg!.db.query("update discord_apps set status = 'disabled' where application_id = $1", [disabled.id]);

  // The shared app is in 250 servers: two pages.
  const shared = Array.from({ length: 250 }, (_, n) => ({
    id: guildId(n + 10), name: `Server ${n}`, icon: null, owner: false, permissions: "0", features: n === 0 ? ["COMMUNITY", "VERIFIED"] : [],
    approximate_member_count: 1000 - n, approximate_presence_count: 100 - Math.floor(n / 3),
  }));
  listed.set(SHARED_TOKEN, shared);
  const [first, back, known, leaving, unread] = shared.map(guild => guild.id) as [string, string, string, string, string];
  const gone = guildId(1), joining = guildId(2);
  const old = "now() - interval '1 day'";
  await pg!.db.query(`insert into discord_guilds (guild, name, installed, updated_at) values ($1, 'Gone', true, ${old}), ($2, 'Back', false, ${old}), ($3, 'Leaving', true, ${old})`, [gone, back, leaving]);
  await pg!.db.query(`insert into discord_guilds (guild, name, installed, owner_id, locale, updated_at) values ($1, 'Known', true, $2, 'ja', ${old})`, [known, ANA]);
  full.set(first, { id: first, name: "Server 0", owner_id: ANA, preferred_locale: "pt-BR", premium_tier: 3, features: ["COMMUNITY", "VERIFIED"] });
  full.set(back, { id: back, name: "Server 1", owner_id: "300000000000000002", preferred_locale: "de", premium_tier: 0, features: [] });
  // While the listing is read, the gateway says the bot left one listed server and joined one not listed yet: its word stands.
  const directory = new PgBotDirectory(pg!.db);
  meanwhile = async () => {
    await directory.guildRemoved(leaving);
    await directory.guildInstalled(joining, "Just joined");
  };

  // The ready app (serving no bot) is in two servers, and no longer in a third; the others have rows of their own.
  listed.set(ready.token, [{ id: guildId(500), name: "Own A", features: ["COMMUNITY"], approximate_member_count: 50, approximate_presence_count: 7 }, { id: guildId(501), name: "Own B" }]);
  for (const app of [ready, needsToken, disabled, failing]) {
    await pg!.db.query(`insert into app_guilds (app, guild, name, installed, updated_at) values ($1, $2, 'Before', true, ${old})`, [app.id, guildId(600)]);
  }
  listed.set(needsToken.token, [{ id: guildId(700), name: "Never asked" }]);
  listed.set(disabled.token, [{ id: guildId(701), name: "Never asked" }]);
  listed.set(failing.token, []);

  const lines: string[] = [];
  const { log, error } = console;
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  console.error = (...args: unknown[]) => { lines.push(args.join(" ")); };
  let done;
  try {
    done = await refreshServers(pg!.db, { shared: new DiscordRest({ token: SHARED_TOKEN, baseUrl: rest.url }), apps, gapMs: 0, detailsPerApp: 3 });
  } finally {
    Object.assign(console, { log, error });
  }
  assert.deepEqual(done, { apps: 2, failed: 1, skipped: 0, guilds: 252, removed: 2, detailed: 2 });

  // Two pages, each asking for counts; the second after the first page's last server.
  const pages = rest.find("GET", /^\/users\/@me\/guilds/).filter(req => req.headers.authorization === `Bot ${SHARED_TOKEN}`).map(req => Object.fromEntries(new URL(req.path, "http://d").searchParams));
  assert.deepEqual(pages, [{ limit: "200", with_counts: "true" }, { limit: "200", with_counts: "true", after: shared[199]!.id }]);
  const row = async (guild: string) => (await pg!.db.query("select * from discord_guilds where guild = $1", [guild])).rows[0];
  const firstRow = await row(first);
  assert.deepEqual([firstRow.name, firstRow.installed, firstRow.member_count, firstRow.online_count, firstRow.features, firstRow.owner_id, firstRow.locale, firstRow.boost_tier],
    ["Server 0", true, 1000, 100, ["COMMUNITY", "VERIFIED"], ANA, "pt-BR", 3]);
  assert.ok(firstRow.counted_at instanceof Date && Date.now() - firstRow.counted_at.getTime() < 60_000);
  const { rows: [{ n }] } = await pg!.db.query("select count(*)::int as n from discord_guilds where installed and counted_at is not null");
  assert.equal(n, 249, "every listed server, added where the gateway never said it, but the one it said it left");
  assert.deepEqual([(await row(back)).installed, (await row(back)).locale], [true, "de"], "listed again: installed, and its details read");
  assert.deepEqual([(await row(known)).locale, (await row(known)).member_count], ["ja", 998], "an owner known: not read again");
  assert.equal((await row(gone)).installed, false, "no longer listed");
  assert.deepEqual([(await row(leaving)).installed, (await row(leaving)).counted_at], [false, null], "the gateway's newer word stands");
  assert.equal((await row(joining)).installed, true);
  // At most 3 servers read one by one: the first ones with no owner known (one of them 404s, and is passed).
  const read = (token: string) => rest.find("GET", /^\/guilds\/\d+$/).filter(req => req.headers.authorization === `Bot ${token}`).map(req => req.path);
  assert.deepEqual(read(SHARED_TOKEN), [`/guilds/${first}`, `/guilds/${back}`, `/guilds/${unread}`]);
  assert.deepEqual(read(ready.token), [`/guilds/${guildId(500)}`, `/guilds/${guildId(501)}`], "an own app's with its own token");
  assert.equal((await row(unread)).owner_id, null);

  const own = async (app: string) => (await pg!.db.query("select guild, installed, member_count, online_count, features, name from app_guilds where app = $1 order by guild", [app])).rows;
  assert.deepEqual(await own(ready.id), [
    { guild: guildId(500), installed: true, member_count: 50, online_count: 7, features: ["COMMUNITY"], name: "Own A" },
    { guild: guildId(501), installed: true, member_count: null, online_count: null, features: null, name: "Own B" },
    { guild: guildId(600), installed: false, member_count: null, online_count: null, features: null, name: "Before" },
  ]);
  // Not ready: never asked with their tokens, their rows as they were. A failed listing marks nothing gone.
  for (const app of [needsToken, disabled, failing]) assert.deepEqual((await own(app.id)).map(entry => [entry.guild, entry.installed]), [[guildId(600), true]]);
  for (const app of [needsToken, disabled]) assert.equal(rest.requests.filter(req => req.headers.authorization === `Bot ${app.token}` && req.path.startsWith("/users/@me/guilds")).length, 0);
  // What it logged: the failure and the totals, never a token.
  assert.ok(lines.some(line => line.includes("ops_servers_refresh_failed") && line.includes(failing.id)), lines.join("\n"));
  assert.ok(lines.some(line => line.includes('"name":"ops_servers_refresh"')));
  for (const token of [SHARED_TOKEN, ready.token, needsToken.token, disabled.token, failing.token]) assert.ok(!lines.join("\n").includes(token));
  const stored = JSON.stringify([(await pg!.db.query("select * from app_guilds")).rows, (await pg!.db.query("select * from discord_guilds")).rows]);
  for (const token of [SHARED_TOKEN, ready.token]) assert.ok(!stored.includes(token));
});

test("the watcher refreshes the servers every 6 hours, and a failed refresh is tried again next round", { skip }, async () => {
  await clear();
  let runs = 0, broken = false;
  const reads = { servers: async () => { runs++; if (broken) throw new Error("Discord down"); return { apps: 1, guilds: 3 }; } };
  const at = (hours: number) => new Date(Date.UTC(2026, 9, 12, 0) + hours * 3600_000);
  await refreshExternal(pg!.db, reads, at(0));
  assert.equal(runs, 1);
  await refreshExternal(pg!.db, reads, at(5));
  assert.equal(runs, 1, "not again within 6 hours");
  assert.equal(SERVERS_REFRESH_MS, 6 * 3600_000);
  broken = true;
  await refreshExternal(pg!.db, reads, at(6));
  assert.equal(runs, 2);
  await refreshExternal(pg!.db, reads, at(6.1));
  assert.equal(runs, 3, "a failed refresh is tried again at the next round");
  broken = false;
  await refreshExternal(pg!.db, reads, at(6.2));
  await refreshExternal(pg!.db, reads, at(6.3));
  assert.equal(runs, 4);
  const { rows: [kept] } = await pg!.db.query("select value from ops_state where key = 'servers_refresh'");
  assert.deepEqual(JSON.parse(kept.value), { apps: 1, guilds: 3, at: at(6.2).toISOString() });
});

test("the servers tool: one row per app and server, biggest first, our bots there, and whether its owner made one; never the owner's id", { skip }, async () => {
  await clear();
  const db = pg!.db;
  const BEN = "300000000000000011", STRANGER = "300000000000000099", APP = "700000000000009001";
  const [big, personal, teams, gone, appOnly] = [guildId(11), guildId(12), guildId(13), guildId(14), guildId(15)];
  await db.query("insert into users (id, name) values ($1, 'Ben') on conflict do nothing", [BEN]);
  await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'Dicey', 'k', 'SEALED', 'ready')", [APP, ANA]);
  await db.query("insert into discord_bots (bot, name, app) values ('b1', 'dice', null), ('b2', 'teamtest', null), ('b3', 'dicey', $1)", [APP]);
  await db.query("insert into app_bots (bot, owner) values ('b1', $1), ('b2', $2), ('b3', $1)", [ANA, BEN]);
  await db.query("insert into discord_bindings (guild, bot) values ($1, 'b1'), ($2, 'b1'), ($3, 'b2'), ($1, 'b3')", [big, personal, teams]);
  await db.query(`insert into discord_guilds (guild, name, installed, member_count, online_count, locale, features, boost_tier, owner_id, joined_at, counted_at) values
    ($1, 'Big community', true, 12000, 900, 'en-US', '{COMMUNITY,PARTNERED}', 3, $5, '2026-09-01T00:00:00Z', now()),
    ($2, 'Ana''s place', true, 3, 1, 'pt-BR', '{}', 0, $6, null, null),
    ($3, 'Team server', true, null, null, null, null, null, null, null, null),
    ($4, 'Left', false, 50, null, null, null, null, null, null, null)`, [big, personal, teams, gone, STRANGER, ANA]);
  await db.query(`insert into app_guilds (app, guild, name, installed, member_count, owner_id) values ($1, $2, 'Big community', true, 11950, $3), ($1, $4, 'Ana''s other place', true, 8, $5), ($1, $6, 'Left too', false, 9, null)`,
    [APP, big, STRANGER, appOnly, ANA, guildId(16)]);
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, at) values
    ('b1', 1, 'command', true, 1, 'n', '400000000000000001', now() - interval '1 hour'), ('b1', 1, 'message', true, 1, 'n', '400000000000000002', now() - interval '2 days'),
    ('b1', 1, 'message', false, 1, 'n', '400000000000000001', now() - interval '3 days'), ('b1', 1, 'message', true, 1, 'n', '400000000000000003', now() - interval '10 days'),
    ('b3', 1, 'command', true, 1, 'n', '400000000000000004', now() - interval '1 hour')`);

  const rows = await dashboardServers(db, [BEN]);
  assert.deepEqual(rows.map(row => [row.name, row.app]), [
    ["Big community", "shared camel app"], ["Big community", "own app: Dicey"], ["Ana's other place", "own app: Dicey"], ["Ana's place", "shared camel app"], ["Team server", "shared camel app"],
  ], "installed ones only, biggest first, unknown sizes last");
  const [shared, own, other, mine, team] = rows as [typeof rows[0], typeof rows[0], typeof rows[0], typeof rows[0], typeof rows[0]];
  assert.deepEqual(shared, {
    guild: big, name: "Big community", app: "shared camel app", members: 12000, online: 900, locale: "en-US", community: true, verified_or_partnered: true, boost_tier: 3,
    created: new Date(Number((BigInt(big) >> 22n) + 1420070400000n)).toISOString(), joined_at: "2026-09-01T00:00:00.000Z", counted_at: shared.counted_at,
    owner_is_builder: false, bots: ["dice"], events_7d: 3, people_reached_7d: 2, team: false,
  });
  assert.ok(shared.counted_at);
  // The own app's row has its own bot (not the shared app's), and its events.
  assert.deepEqual([own.bots, own.events_7d, own.people_reached_7d, own.owner_is_builder, own.community], [["dicey"], 1, 1, false, null]);
  assert.deepEqual([other.bots, other.owner_is_builder], [["dicey"], true], "the app's bot's owner owns the server");
  assert.deepEqual([mine.owner_is_builder, mine.community, mine.verified_or_partnered, mine.locale, mine.team], [true, false, false, "pt-BR", false]);
  assert.deepEqual([team.owner_is_builder, team.members, team.community, team.bots, team.team, team.events_7d], [null, null, null, ["teamtest"], true, 0], "an owner not known yet is null");
  const text = JSON.stringify(rows);
  assert.ok(!text.includes(STRANGER) && !text.includes(ANA) && !text.includes("SEALED") && !text.includes("400000000000000001"), "no owner ids, tokens or end users");
});
