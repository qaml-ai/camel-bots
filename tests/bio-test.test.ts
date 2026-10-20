// The About me line test (src/discord/bio-test.ts): the split, what Camel's app's servers get (ServerProfiles, with
// Postgres and Discord faked at its HTTP boundary), turning it on and off, and its readout (src/ops/bio-test.ts, as the
// ops `bio_test` tool answers it).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BIO_TEST, BIO_TEST_LINE, DiscordRest, MADE_WITH_LINE, PgBotDirectory, ServerProfiles, bioArm, bioTestFromEnv, cleanText, forgetCreateRunServers, madeWithLineFor,
  recordBioTest, recordCreateRun,
} from "../src/discord/index.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { FakeRest } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

/** Servers in each half of the split (pinned below): T in the test, C in control. */
const [T1, T2, T3] = ["100000000000000101", "100000000000000102", "100000000000000107"];
const [C1, C2, C3, C4] = ["100000000000000103", "100000000000000104", "100000000000000105", "100000000000000106"];
const ANA = "300000000000000001";
const TEAM = "300000000000000900";
/** The usual line, as every server showed it before the test: its exact bytes. */
const CONTROL = "Made with camelAI · bots.camelai.com";

test("the split: 1 in 5 servers by a salted hash of the server's id, the same on every call; the line each half gets", () => {
  assert.deepEqual({ ...BIO_TEST }, { salt: "bio-camel-create-1", oneIn: 5 });
  // Pinned: a change to the salt or the hash moves servers between halves mid-test.
  for (const guild of [T1, T2, T3]) assert.equal(bioArm(guild), "camel-create", guild);
  for (const guild of [C1, C2, C3, C4, "810000000000000001"]) assert.equal(bioArm(guild), "control", guild);
  // Stable: the same answer every time, and about 1 in 5 over many ids.
  const ids = Array.from({ length: 20_000 }, (_, index) => String(1_000_000_000_000_000_000n + BigInt(index) * 7919n));
  const first = ids.map(bioArm);
  assert.deepEqual(ids.map(bioArm), first);
  const share = first.filter(arm => arm === "camel-create").length / ids.length;
  assert.ok(share > 0.18 && share < 0.22, `${share}`);
  // On, test servers get the test's line and the rest the usual one; off, every server the usual one.
  assert.equal(BIO_TEST_LINE, "Made with camelAI. Try /camel create");
  assert.equal(MADE_WITH_LINE, CONTROL);
  for (const guild of [T1, T2, T3]) {
    assert.equal(madeWithLineFor(guild, true), BIO_TEST_LINE);
    assert.equal(madeWithLineFor(guild, false), CONTROL);
  }
  for (const guild of ids.slice(0, 500)) assert.equal(madeWithLineFor(guild, true), bioArm(guild) === "camel-create" ? BIO_TEST_LINE : CONTROL);
  // A bio typed with the test's line has it taken off, as with the usual one.
  assert.equal(cleanText(`I keep score.\n\n${BIO_TEST_LINE}`, "bio"), "I keep score.");
});

test("BIO_TEST: off, false or 0 turn it off and on, true, 1, empty or unset leave it on, in any case and with spaces; anything else stops the node", () => {
  for (const value of ["off", "OFF", " Off ", "false", "False", "0", " 0"]) assert.equal(bioTestFromEnv(value), false, JSON.stringify(value));
  for (const value of [undefined, "", "  ", "on", "ON", " on ", "true", "TRUE", "1"]) assert.equal(bioTestFromEnv(value), true, JSON.stringify(value));
  for (const value of ["of", "no", "yes", "2", "disabled"]) assert.throws(() => bioTestFromEnv(value), /BIO_TEST is on or off/, value);
});

test("the test's start and stop: kept once, a start with it off stops it, and the stop is for good", { timeout: 60_000 }, async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const row = async () => (await db.query("select started_at, stopped_at from bio_tests where salt = $1", [BIO_TEST.salt])).rows[0];
  // Off before it ever started: nothing.
  assert.equal(await recordBioTest(db, false), false);
  assert.equal(await row(), undefined);
  assert.equal(await recordBioTest(db, true), true);
  const { started_at } = await row();
  assert.equal((await row()).stopped_at, null);
  assert.equal(await recordBioTest(db, true), true);
  assert.deepEqual(await row(), { started_at, stopped_at: null });
  assert.equal(await recordBioTest(db, false), false);
  const { stopped_at } = await row();
  assert.ok(stopped_at instanceof Date);
  assert.equal(await recordBioTest(db, false), false);
  assert.deepEqual(await row(), { started_at, stopped_at });
  // A node with it on after the stop (an old task restarting in the rollout that turned it off): the stop stands, and
  // it's off there too. Testing again takes a new salt.
  assert.equal(await recordBioTest(db, true), false);
  assert.deepEqual(await row(), { started_at, stopped_at });
  const profiles = new ServerProfiles({ db, rest: new DiscordRest({ token: "bot-token", baseUrl: "http://127.0.0.1:9" }), bioTest: true });
  assert.equal(profiles.lineFor(T1), BIO_TEST_LINE, "BIO_TEST until it has looked");
  assert.equal(await profiles.settleBioTest(), false);
  assert.equal(profiles.lineFor(T1), CONTROL);
  assert.deepEqual(await row(), { started_at, stopped_at });
});

test("Camel's app's servers: test servers get the test's line once, control servers keep theirs byte for byte, a restart sends nothing, and off sends the usual line back", { timeout: 60_000 }, async () => {
  const discord = await new FakeRest().start();
  const { pool } = await testDatabase();
  const db = pool();
  const rest = new DiscordRest({ token: "bot-token", baseUrl: discord.url });
  const directory = new PgBotDirectory(db);
  discord.handler = req => req.method === "PATCH" && /^\/guilds\/\d+\/members\/@me$/.test(req.path) ? { body: { user: { id: "999" } } } : undefined;
  const patches = (guild: string) => discord.find("PATCH", `/guilds/${guild}/members/@me`).map(req => req.body);
  const dueNow = () => db.query("update guild_bot_profiles set due_at = now() where due_at is not null");
  const runAll = async (profiles: ServerProfiles) => { await dueNow(); while (await profiles.runDue()) await dueNow(); };
  try {
    await db.query("insert into users (id, name) values ($1, 'Ana')", [ANA]);
    const bot = async (id: string, name: string, guild: string, channel: string) => {
      await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, ANA]);
      await directory.createBot({ id, name });
      await directory.guildInstalled(guild, `Server ${guild.slice(-3)}`);
      await directory.bind(id, guild, [channel]);
      return id;
    };
    const pebble = await bot("b0000000000000001", "pebble", T1, "200000000000000001");
    const mochi = await bot("b0000000000000002", "mochi", T2, "200000000000000002");
    const kit = await bot("b0000000000000003", "kit", C1, "200000000000000003");
    const owl = await bot("b0000000000000004", "owl", C2, "200000000000000004");
    // A test server where no bot has a look: camelBot's own About me, which the test can't change.
    await bot("b0000000000000005", "rex", T3, "200000000000000005");

    // As the release before the test applied them: every server with the usual line.
    const before = new ServerProfiles({ db, rest });
    await before.save(pebble, ANA, { displayName: "Pebble", bio: "I keep score." });
    await before.save(mochi, ANA, { displayName: "Mochi" });
    await before.save(kit, ANA, { displayName: "Kit", bio: "Purrs." });
    await before.save(owl, ANA, { displayName: "Owl", bio: "Hoots." });
    await runAll(before);
    assert.deepEqual(patches(T1), [{ nick: "Pebble", bio: `I keep score.\n\n${CONTROL}` }]);
    assert.deepEqual(patches(T3), []);
    // owl's server refused its name (it shows everything but the name): it stays so, its bio ending with its line.
    await db.query("update guild_bot_profiles set applied = jsonb_set(applied, '{nick}', 'null'), nick_refused = true where guild = $1", [C2]);
    const sent = Object.fromEntries([T1, T2, T3, C1, C2].map(guild => [guild, patches(guild).length]));
    const since = (guild: string) => patches(guild).slice(sent[guild]);

    // The test on: each server has its own line.
    const on = new ServerProfiles({ db, rest, bioTest: true });
    assert.deepEqual([on.lineFor(T1), on.lineFor(T2), on.lineFor(T3), on.lineFor(C1), on.lineFor(C2)], [BIO_TEST_LINE, BIO_TEST_LINE, BIO_TEST_LINE, CONTROL, CONTROL]);
    // Control servers want exactly what they had, byte for byte.
    for (const guild of [C1, C2]) assert.deepEqual(await on.desired(guild), await before.desired(guild));
    assert.ok(Buffer.from((await on.desired(C1)).member.bio!).equals(Buffer.from(`Purrs.\n\n${CONTROL}`, "utf8")));
    // The first start queues the two test servers with a look, due later (the backfill's pace); nothing else.
    assert.equal(await on.backfill({ delayMs: 60_000 }), 2);
    const due = (await db.query("select guild from guild_bot_profiles where due_at is not null order by guild")).rows.map(entry => entry.guild);
    assert.deepEqual(due, [T1, T2]);
    assert.equal(await on.runDue(), 0, "not before then");
    await runAll(on);
    assert.deepEqual(since(T1), [{ bio: `I keep score.\n\n${BIO_TEST_LINE}` }]);
    assert.deepEqual(since(T2), [{ bio: BIO_TEST_LINE }]);
    for (const guild of [T3, C1, C2]) assert.deepEqual(since(guild), [], guild);
    assert.deepEqual((await on.servers(pebble, ANA)).map(server => server.state), ["applied"]);
    // Read back, the bio as written.
    assert.equal((await on.get(pebble))!.bio, "I keep score.");

    // Restarts send nothing: every server ends with its own line (the one that refused a name included).
    assert.equal(await on.backfill(), 0);
    assert.equal(await on.backfill({ delayMs: 0 }), 0);
    // A test server refusing the name later isn't queued at each start either.
    await db.query("update guild_bot_profiles set applied = jsonb_set(applied, '{nick}', 'null'), nick_refused = true where guild = $1", [T2]);
    assert.equal(await on.backfill({ delayMs: 0 }), 0);
    await runAll(on);
    for (const guild of [T1, T2, T3, C1, C2]) assert.equal(since(guild).length, guild === T1 || guild === T2 ? 1 : 0, guild);

    // Changes go out with each server's own line: the test's, or the usual one, byte for byte.
    await on.save(pebble, ANA, { bio: "Scores." });
    await on.save(kit, ANA, { bio: "Purrs!" });
    await runAll(on);
    assert.deepEqual(since(T1).at(-1), { bio: `Scores.\n\n${BIO_TEST_LINE}` });
    assert.deepEqual(since(C1), [{ bio: `Purrs!\n\n${CONTROL}` }]);
    assert.ok(Buffer.from(since(C1)[0]!.bio).equals(Buffer.from("Purrs!\n\nMade with camelAI · bots.camelai.com", "utf8")));

    // Off (BIO_TEST=off): the next start sends the test servers the usual line back, once; then nothing.
    const off = new ServerProfiles({ db, rest });
    const back = Object.fromEntries([T1, T2, C1].map(guild => [guild, patches(guild).length]));
    assert.equal(await off.backfill({ delayMs: 0 }), 2);
    await runAll(off);
    assert.equal(patches(T1).slice(back[T1]).at(-1)!.bio, `Scores.\n\n${CONTROL}`);
    assert.equal(patches(T2).slice(back[T2]).at(-1)!.bio, CONTROL);
    assert.deepEqual(patches(C1).slice(back[C1]), []);
    assert.equal(await off.backfill({ delayMs: 0 }), 0);
  } finally {
    await discord.stop();
  }
});

test("a /camel create run is kept with its server and what its About me showed then", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const directory = new PgBotDirectory(db);
  await db.query("insert into users (id, name) values ($1, 'Ana')", [ANA]);
  for (const guild of [T1, C1, T3, C2]) await directory.guildInstalled(guild, `Server ${guild.slice(-3)}`);
  await directory.guildRemoved(C2);
  await db.query("insert into guild_bot_profiles (guild, applied) values ($1, $2), ($3, $4), ($5, null)",
    [T1, JSON.stringify({ nick: "Pebble", bio: `I keep score.\n\n${BIO_TEST_LINE}` }), C1, JSON.stringify({ nick: "Kit", bio: CONTROL }), T3]);
  for (const guild of [T1, C1, T3, C2, "100000000000000199", null]) await recordCreateRun(db, { user: ANA, guild, newAccount: guild === T1 });
  const runs = (await db.query("select user_id, guild, app_installed, shown, new_account from camel_create_runs order by id")).rows;
  assert.deepEqual(runs, [
    { user_id: ANA, guild: T1, app_installed: true, shown: "camel-create", new_account: true },
    { user_id: ANA, guild: C1, app_installed: true, shown: "control", new_account: false },
    // No look there (camelBot's own About me).
    { user_id: ANA, guild: T3, app_installed: true, shown: null, new_account: false },
    // From someone's own apps (a user install): a server Camel's app left, and one it was never in.
    { user_id: ANA, guild: C2, app_installed: false, shown: null, new_account: false },
    { user_id: ANA, guild: "100000000000000199", app_installed: false, shown: null, new_account: false },
    // A DM.
    { user_id: ANA, guild: null, app_installed: null, shown: null, new_account: false },
  ]);
  // After 90 days a run loses its server, as a bot event its member; the rest stays.
  await db.query("update camel_create_runs set at = now() - interval '91 days' where guild = $1", [T1]);
  assert.equal(await forgetCreateRunServers(db), 1);
  assert.equal(await forgetCreateRunServers(db), 0);
  assert.deepEqual((await db.query("select guild, app_installed, shown from camel_create_runs where new_account")).rows, [{ guild: null, app_installed: true, shown: "camel-create" }]);
  // Their account deleted: the runs stay, without who.
  await db.query("delete from users where id = $1", [ANA]);
  assert.deepEqual((await db.query("select distinct user_id from camel_create_runs")).rows, [{ user_id: null }]);
});

test("the readout: per arm and per week of the test, servers and members, /camel create's runs and accounts, web sign-ups once signup_servers exists, bots live within 7 days, and the figure only for weeks web sign-ups cover", { timeout: 60_000 }, async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const directory = new PgBotDirectory(db);
  const tool = opsTools(db, [TEAM]).find(entry => entry.name === "bio_test")!;
  const read = async () => await tool.run(tool.input.parse({})) as { summary: Record<string, any>; rows: Array<Record<string, any>> };
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000);

  // Before it started: no weeks.
  let readout = await read();
  assert.equal(readout.summary.state, "not started");
  assert.deepEqual(readout.rows, []);

  // Servers: two test servers and four control ones with a look (C4 joined in week 2), one without a look.
  await db.query("insert into users (id, name) values ($1, 'Ana')", [ANA]);
  const members: Record<string, number> = { [T1]: 120, [T2]: 30, [C1]: 50, [C2]: 10, [C3]: 5, [C4]: 7, [T3]: 900 };
  for (const [index, guild] of [T1, T2, C1, C2, C3, C4, T3].entries()) {
    const bot = `b00000000000000${String(index + 10)}`;
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, ANA]);
    await directory.createBot({ id: bot, name: `look${index}` });
    await directory.guildInstalled(guild, `Server ${index}`);
    await directory.bind(bot, guild, ["200000000000000001"]);
    if (guild !== T3) await db.query("insert into bot_profiles (bot, display_name, set_by) values ($1, 'Look', $2)", [bot, ANA]);
    await db.query("update discord_guilds set member_count = $2, joined_at = $3 where guild = $1", [guild, members[guild], guild === C4 ? ago(1) : ago(60)]);
  }
  // T1 shows the test's line already, T2 not yet (its re-send is on its way).
  await db.query("insert into guild_bot_profiles (guild, applied) values ($1, $2) on conflict (guild) do update set applied = excluded.applied", [T1, JSON.stringify({ bio: BIO_TEST_LINE })]);
  // A server camel left: not counted.
  await directory.guildInstalled("100000000000000108", "Gone");
  await directory.guildRemoved("100000000000000108");

  // Started 9 days ago: week 1 is over, week 2 has 2 days.
  await db.query("insert into bio_tests (salt, started_at) values ($1, $2)", [BIO_TEST.salt, ago(9)]);
  const person = async (id: string, joined: Date, ref: string | null = null) =>
    db.query("insert into users (id, name, created_at, signup_ref) values ($1, $1, $2, $3)", [id, joined, ref]);
  const run = (user: string, guild: string | null, shown: string | null, at: Date, newAccount: boolean, installed = guild !== null) =>
    db.query("insert into camel_create_runs (user_id, guild, app_installed, shown, new_account, at) values ($1, $2, $3, $4, $5, $6)", [user, guild, guild === null ? null : installed, shown, newAccount, at]);
  /** A bot of `owner`'s, published at `published` and in a server since `bound` (a binding, or only a bot_bound event). */
  let bots = 0;
  const live = async (owner: string, published: Date, bound: Date, how: "binding" | "event" = "binding") => {
    const bot = `b0000000000000${String(++bots).padStart(3, "0")}`;
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
    await directory.createBot({ id: bot, name: `bot${bots}` });
    await db.query("insert into bot_versions (bot, version, script, manifest, created_at) values ($1, 1, '', '{}', $2)", [bot, published]);
    if (how === "binding") {
      await directory.bind(bot, "100000000000000199", ["200000000000000009"]);
      await db.query("update discord_bindings set created_at = $2 where bot = $1", [bot, bound]);
    } else {
      await db.query("insert into ops_events (kind, subject, detail, at) values ('bot_bound', $1, $2, $3)", [bot, JSON.stringify({ owner, guild: "100000000000000199" }), bound]);
    }
  };

  // Week 1. In test servers: u1 (new, twice; a bot live 2 days on), u2 (new, nothing live), u3 (an older account).
  await person("u1", ago(8.5), "camel-create");
  await run("u1", T1, "camel-create", ago(8.5), true);
  await run("u1", T1, "camel-create", ago(8), false);
  await live("u1", ago(7), ago(6.5));
  await person("u2", ago(7), "camel-create");
  await run("u2", T2, "control", ago(7), true);
  await person("u3", ago(40));
  await run("u3", T2, "camel-create", ago(5), false);
  // In control: u4 (new; live 7.5 days on: too late).
  await person("u4", ago(8), "camel-create");
  await run("u4", C1, "control", ago(8), true);
  await live("u4", ago(1), ago(0.5));
  // Outside (no look there): u5, new, 4 days ago, nothing live yet. In a DM: u6. The team's: not counted.
  await person("u5", ago(4), "camel-create");
  await run("u5", T3, null, ago(4), true);
  await person("u6", ago(3), "camel-create");
  await run("u6", null, null, ago(3), true);
  await person(TEAM, ago(5), "camel-create");
  await run(TEAM, T1, "camel-create", ago(5), true);
  // From u8's own apps in a server Camel's app isn't in (a user install): no About me of ours there, so in no arm.
  await person("u8", ago(6), "camel-create");
  await run("u8", "100000000000000199", null, ago(6), true, false);
  // Week 2, in control: u7, new a day ago, nothing live yet. Before the test: not counted.
  await person("u7", ago(1), "camel-create");
  await run("u7", C1, "control", ago(1), true);
  await person("u0", ago(12), "camel-create");
  await run("u0", T1, "control", ago(12), true);

  readout = await read();
  assert.deepEqual({ ...readout.summary, started_at: undefined }, {
    salt: BIO_TEST.salt, one_in: 5, test_line: BIO_TEST_LINE, control_line: CONTROL, state: "on", started_at: undefined, stopped_at: null,
    servers: { "camel-create": 2, control: 4, outside: 1 }, showing_test_line: 1, web_signups_tracked: false, web_signups_since: null, dm_runs: 1, user_app_runs: 1,
  });
  const pick = ({ week, complete, comparable, arm, servers, members, create_runs, create_people, create_accounts, web_signups, new_builders, live_7d, waiting_7d, live_per_100_servers }: Record<string, any>) =>
    ({ week, complete, comparable, arm, servers, members, create_runs, create_people, create_accounts, web_signups, new_builders, live_7d, waiting_7d, live_per_100_servers });
  const zero = { create_runs: 0, create_people: 0, create_accounts: 0, web_signups: null, new_builders: 0, live_7d: 0, waiting_7d: 0 };
  // Without web sign-ups' servers, no week is comparable: /camel create's accounts alone favour the test, so no figure.
  assert.deepEqual(readout.rows.map(pick), [
    { week: 1, complete: true, comparable: false, arm: "camel-create", servers: 2, members: 150, create_runs: 4, create_people: 3, create_accounts: 2, web_signups: null, new_builders: 2, live_7d: 1, waiting_7d: 0, live_per_100_servers: null },
    { week: 1, complete: true, comparable: false, arm: "control", servers: 3, members: 65, create_runs: 1, create_people: 1, create_accounts: 1, web_signups: null, new_builders: 1, live_7d: 0, waiting_7d: 0, live_per_100_servers: null },
    { week: 1, complete: true, comparable: false, arm: "outside", servers: 1, members: 900, create_runs: 1, create_people: 1, create_accounts: 1, web_signups: null, new_builders: 1, live_7d: 0, waiting_7d: 1, live_per_100_servers: null },
    { week: 2, complete: false, comparable: false, arm: "camel-create", servers: 2, members: 150, ...zero, live_per_100_servers: null },
    { week: 2, complete: false, comparable: false, arm: "control", servers: 4, members: 72, ...zero, create_runs: 1, create_people: 1, create_accounts: 1, new_builders: 1, waiting_7d: 1, live_per_100_servers: null },
    { week: 2, complete: false, comparable: false, arm: "outside", servers: 1, members: 900, ...zero, live_per_100_servers: null },
  ]);
  const [week1] = readout.rows;
  assert.equal(Date.parse(week1!.to) - Date.parse(week1!.from), 7 * 86_400_000);
  assert.equal(week1!.from, readout.summary.started_at);

  // Once part 2's signup_servers exists, web sign-ups who share a server with an arm count there too (in each arm they
  // share), not /camel create's own accounts.
  await db.query("create table signup_servers (user_id text not null references users (id) on delete cascade, guild_id text not null, created_at timestamptz not null default now(), primary key (user_id, guild_id))");
  await person("w1", ago(5));
  await db.query("insert into signup_servers (user_id, guild_id, created_at) values ('w1', $1, $4), ('w1', $2, $4), ('u1', $1, $4), ($3, $1, $4)", [T1, C1, TEAM, ago(5)]);
  await live("w1", ago(4.5), ago(4), "event");
  // Kept since 5 days ago, inside week 1: week 1 still isn't comparable (its first days have no web sign-ups); week 2 is.
  readout = await read();
  assert.equal(readout.summary.web_signups_tracked, true);
  assert.ok(Math.abs(Date.parse(readout.summary.web_signups_since) - ago(5).getTime()) < 60_000, readout.summary.web_signups_since);
  assert.deepEqual(readout.rows.map(row => [row.week, row.arm, row.comparable, row.live_per_100_servers]), [
    [1, "camel-create", false, null], [1, "control", false, null], [1, "outside", false, null],
    [2, "camel-create", true, 0], [2, "control", true, 0], [2, "outside", true, 0],
  ]);
  // Kept from before the test (an older account's servers): every week is comparable.
  await db.query("insert into signup_servers (user_id, guild_id, created_at) values ('u3', $1, $2)", [C2, ago(10)]);
  readout = await read();
  assert.deepEqual(readout.rows.slice(0, 2).map(pick), [
    { week: 1, complete: true, comparable: true, arm: "camel-create", servers: 2, members: 150, create_runs: 4, create_people: 3, create_accounts: 2, web_signups: 1, new_builders: 3, live_7d: 2, waiting_7d: 0, live_per_100_servers: 100 },
    { week: 1, complete: true, comparable: true, arm: "control", servers: 3, members: 65, create_runs: 1, create_people: 1, create_accounts: 1, web_signups: 1, new_builders: 2, live_7d: 1, waiting_7d: 0, live_per_100_servers: 33.33 },
  ]);

  // Off: its weeks end at the stop.
  await db.query("update bio_tests set stopped_at = $2 where salt = $1", [BIO_TEST.salt, ago(3)]);
  readout = await read();
  assert.equal(readout.summary.state, "off");
  assert.deepEqual([...new Set(readout.rows.map(row => row.week))], [1]);
});
