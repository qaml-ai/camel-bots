import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import type { Drafts } from "../src/api/drafts.ts";
import type { Db } from "../src/db.ts";
import { MigrationRepair, type GivenSteps, type MigrationRepairDeps } from "../src/app/migration-repair.ts";
import { setEdit } from "../src/app/migration-steps.ts";
import { Versions } from "../src/app/versions.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { builds } from "../src/runtime/build.ts";
import type { BotManifest } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

// The team's repair of a bot whose live version dropped database steps its databases ran (src/app/migration-repair.ts):
// the rule's pick, a dry run, the release, its refusals, the failures it counts, and the scan of every bot. Then the lists
// an operator gives, for a step a version edited after it ran.
const pool = new LocalWorkerdExec();
after(async () => { pool.close(); await builds.close(); });

const db = (await testDatabase()).pool();
await db.query("insert into users (id, name) values ('owner', 'Owner')");
const STEPS = ["trades", "offers", "items", "wallets", "prices", "history", "users", "guilds", "settings", "logs", "alerts", "stats"]
  .map(table => `create table if not exists ${table} (id integer primary key, data text)`);
const SERVER = { storage: "server" } as const;
const by = { by: "operator", via: "test", reason: "every event fails" };
const NOW = new Date("2026-11-18T12:00:00Z");

/** trade-core's history: v5 had the 12 steps, v6 and the live v7 have none. */
const TRADE_CORE: Array<Partial<BotManifest>> = [
  { ...SERVER, migrations: STEPS.slice(0, 3) }, { ...SERVER, migrations: STEPS.slice(0, 10) }, SERVER,
  { ...SERVER, migrations: STEPS }, { ...SERVER, migrations: STEPS }, SERVER, SERVER,
];

let count = 0;
/**
 * A bot with these versions (v1 first), `live` released. Each version's parent_version is the version live when it was
 * made, as releases record it: the one before, unless `parents` says otherwise (a version whose publish failed is
 * nobody's parent).
 */
async function newBot(versions: Array<Partial<BotManifest>>, live: number | null = versions.length, on: Db = db, parents: Record<number, number | null> = {}): Promise<string> {
  const bot = `rep${(++count).toString().padStart(3, "0")}`;
  await on.query("insert into discord_bots (bot, name) values ($1, $2)", [bot, `name-${bot}`]);
  await on.query("insert into app_bots (bot, owner) values ($1, 'owner')", [bot]);
  for (const [i, manifest] of versions.entries()) {
    const version = i + 1, parent = version in parents ? parents[version] : version > 1 ? version - 1 : null;
    await on.query("insert into bot_versions (bot, version, script, manifest, snapshot, parent_version) values ($1, $2, '', $3, $4, $5)",
      [bot, version, JSON.stringify(manifest), `snap-${version}`, parent]);
  }
  if (live !== null) await on.query("insert into bot_releases (bot, version) values ($1, $2)", [bot, live]);
  return bot;
}
/** An event of the bot's that failed (or not), `days` ago. */
const event = (bot: string, ok: boolean, error: string | null, days = 0, guild: string | null = "g1", on: Db = db) => on.query(
  `insert into bot_events (bot, version, kind, ok, error, wall_ms, node, guild, at) values ($1, 1, 'message', $2, $3, 5, 'node', $4, now() - $5 * interval '1 day')`,
  [bot, ok, error, guild, days]);
const REMOVED = "Migrations are append-only: an applied migration was removed";
const rows = async (bot: string) => ({
  versions: (await db.query("select count(*)::int as n from bot_versions where bot = $1", [bot])).rows[0].n as number,
  changes: (await db.query("select count(*)::int as n from bot_changes where bot = $1", [bot])).rows[0].n as number,
});

const SOURCE = 'export const manifest = { storage: "server" };\nexport default { async message() {} };\n';
type Checked = Awaited<ReturnType<MigrationRepairDeps["bots"]["checkDraft"]>>;
/** Fake Bots: the check says `checked` for the edited files; the release makes v8. Both record their calls. */
function repairWith(checked: (files: Record<string, string>) => Checked, sources: Record<string, string> | null = { "bot.ts": SOURCE, "notes.md": "notes" }) {
  const checks: Array<Record<string, string>> = [], asked: number[] = [];
  const releases: Array<{ bot: string; files: Record<string, string>; options: Parameters<MigrationRepairDeps["bots"]["releaseSources"]>[2] }> = [];
  const repair = new MigrationRepair({ db, now: () => NOW,
    bots: {
      checkDraft: async draft => { checks.push(draft.files); return checked(draft.files); },
      releaseSources: async (bot, files, options) => { releases.push({ bot, files, options }); return { version: 8 }; },
    },
    sources: async (_bot, version) => { asked.push(version); return sources; },
  });
  return { repair, checks, releases, asked };
}
const restored = { ...SERVER, migrations: STEPS } as BotManifest;
const passes = () => ({ ok: true, manifest: restored, problems: [] });

test("the rule picks the longest list the live one starts, from the newest version with it", async () => {
  const bot = await newBot(TRADE_CORE);
  const { repair, checks, asked } = repairWith(passes);
  const view = await repair.repair(bot, { dryRun: true, ...by });
  assert.equal(view.status, "restorable");
  assert.equal(view.live, 7);
  assert.equal(view.name, `name-${bot}`);
  assert.equal(view.owner, "owner");
  assert.deepEqual(view.restores, [{ field: "migrations", live: 0, restored: 12, from: 5 }]);
  // The live version's code, with the block at the end of bot.ts; its other files as they were.
  assert.deepEqual(asked, [7]);
  assert.equal(checks.length, 1);
  assert.ok(checks[0]!["bot.ts"]!.startsWith(`${SOURCE}\n// The camelBots team, 2026-11-18: `));
  for (const step of STEPS) assert.ok(checks[0]!["bot.ts"]!.includes(JSON.stringify(step)));
  assert.equal(checks[0]!["notes.md"], "notes");
});

test("a dry run releases nothing and writes nothing", async () => {
  const bot = await newBot(TRADE_CORE);
  const before = await rows(bot);
  const { repair, releases } = repairWith(passes);
  assert.equal((await repair.repair(bot, { dryRun: true, ...by })).status, "restorable");
  assert.deepEqual(releases, []);
  assert.deepEqual(await rows(bot), before);
});

test("two longer lists that differ are a person's call: nothing is checked or released", async () => {
  const bot = await newBot([{ ...SERVER, migrations: ["a", "b", "c"] }, { ...SERVER, migrations: ["a", "b", "d"] }, SERVER]);
  const { repair, checks, releases } = repairWith(passes);
  const view = await repair.repair(bot, { dryRun: false, ...by });
  assert.equal(view.status, "conflict");
  assert.equal(view.reason, "v2 and v1 have different migrations after the live version's 0 (step 3 differs). A person decides which steps the databases ran.");
  assert.equal(view.restores, undefined);
  assert.deepEqual(checks, []);
  assert.deepEqual(releases, []);
});

test("steps come only from versions that were ever live", async () => {
  // v2's publish failed: v3 was made while v1 was live, so nothing has v2 as its parent.
  const history = [SERVER, { ...SERVER, migrations: STEPS }, SERVER];
  const neverLive = await newBot(history, 3, db, { 3: 1 });
  const { repair, checks } = repairWith(passes);
  assert.deepEqual(await repair.repair(neverLive, { dryRun: true, ...by }).then(view => [view.status, view.reason]),
    ["nothing", "No other version has more database steps that start with v3's."]);
  // A change that isn't a release naming it doesn't count either.
  await db.query(`insert into bot_changes (bot, kind, detail) values ($1, 'code_saved', '{"version": 2}')`, [neverLive]);
  assert.equal((await repair.repair(neverLive, { dryRun: true, ...by })).status, "nothing");
  assert.deepEqual(checks, []);

  // A later version made while it was live (its parent_version) makes it a source.
  await db.query("update bot_versions set parent_version = 2 where bot = $1 and version = 3", [neverLive]);
  assert.deepEqual((await repair.repair(neverLive, { dryRun: true, ...by })).restores, [{ field: "migrations", live: 0, restored: 12, from: 2 }]);

  // So does bot_changes recording it going live.
  for (const kind of ["released", "rolled_back", "migrations_restored"]) {
    const recorded = await newBot(history, 3, db, { 3: 1 });
    await db.query("insert into bot_changes (bot, kind, detail) values ($1, $2, $3)", [recorded, kind, JSON.stringify({ version: 2 })]);
    const view = await repair.repair(recorded, { dryRun: true, ...by });
    assert.deepEqual([view.status, view.restores], ["restorable", [{ field: "migrations", live: 0, restored: 12, from: 2 }]], kind);
  }
});

test("a longer list whose version's events all failed on its steps never ran, and is never put back", async () => {
  // v2 added a step SQLite refused; v3 dropped it (the check's waiver let it), and runs fine.
  const BAD = "create tabel if not exists tags (id integer primary key)";
  const bot = await newBot([{ ...SERVER, migrations: [STEPS[0]!] }, { ...SERVER, migrations: [STEPS[0]!, BAD] }, { ...SERVER, migrations: [STEPS[0]!] }]);
  // Messages in server g1: each runs that server's database's steps.
  const failedOn = (version: number, ok: boolean, error: string | null) => db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node, guild)
    values ($1, $2, 'message', $3, $4, 5, 'node', 'g1')`, [bot, version, ok, error]);
  await failedOn(2, false, 'Database migration failed (g1): Storage migration failed: SQLITE_ERROR: near "tabel": syntax error');
  await failedOn(3, true, null);
  const { repair } = repairWith(passes);
  assert.equal((await repair.repair(bot, { dryRun: true, ...by })).status, "nothing");
  // One event of v2 that got past its steps: they ran there, and v2 is a source again.
  await failedOn(2, false, "TypeError: x is undefined");
  assert.deepEqual((await repair.repair(bot, { dryRun: true, ...by })).restores, [{ field: "migrations", live: 1, restored: 2, from: 2 }]);
});

test("a version that failed only on the bot-wide database still ran its servers' steps, which run first", async () => {
  // trade-core as it was: v5 added the 12 server steps and dropped the bot-wide one, so its every event failed on the
  // bot-wide database after each server's steps had run; v6 and v7 put the bot-wide step back and dropped the 12.
  const SHARED = { ...SERVER, sharedMigrations: ["create table if not exists notes (id integer primary key)"] };
  const bot = await newBot([SHARED, SHARED, SHARED, SHARED, { ...SERVER, migrations: STEPS }, SHARED, SHARED]);
  const failedOn = (on: string, version: number, error: string) => db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node, guild)
    values ($1, $2, 'message', false, $3, 5, 'node', 'g1')`, [on, version, error]);
  await failedOn(bot, 5, `Database migration failed (shared): Storage migration failed: ${REMOVED}`);
  await failedOn(bot, 7, `Database migration failed (g1): Storage migration failed: ${REMOVED}`);
  const { repair } = repairWith(() => ({ ok: true, manifest: { ...SHARED, migrations: STEPS } as BotManifest, problems: [] }));
  const view = await repair.repair(bot, { dryRun: true, ...by });
  assert.deepEqual([view.status, view.restores], ["restorable", [{ field: "migrations", live: 0, restored: 12, from: 5 }]]);

  // The other way round: a version whose bot-wide steps only ever failed never ran them.
  const base = await newBot([SERVER, { ...SERVER, sharedMigrations: [STEPS[0]!] }, SERVER]);
  await failedOn(base, 2, "Database migration failed (shared): Storage migration failed: SQLITE_ERROR: no such table: x");
  assert.equal((await repair.repair(base, { dryRun: true, ...by })).status, "nothing");
});

test("applied, it releases the edited code as the team's, on the live version, with its manifest checked again", async () => {
  const bot = await newBot(TRADE_CORE);
  const { repair, checks, releases } = repairWith(passes);
  const view = await repair.repair(bot, { dryRun: false, ...by });
  assert.deepEqual({ status: view.status, version: view.version, restores: view.restores },
    { status: "restored", version: 8, restores: [{ field: "migrations", live: 0, restored: 12, from: 5 }] });
  assert.equal(releases.length, 1);
  const [{ bot: id, files, options }] = releases;
  assert.equal(id, bot);
  assert.deepEqual(files, checks[0], "the checked files are the released ones");
  assert.equal(options.expectedVersion, 7);
  assert.deepEqual(options.change, { kind: "migrations_restored", detail: { byTeam: true, by: "operator", from: [5], steps: 12, reason: "every event fails" } });
  // The release's own build must be the live manifest with only the steps changed.
  options.checkManifest(restored);
  assert.throws(() => options.checkManifest({ ...restored, commands: [{ name: "hello", description: "Say hello" }] }),
    { status: 409, code: "manifest_unexpected", message: /differs in commands/ });
  assert.throws(() => options.checkManifest({ ...SERVER } as BotManifest), { code: "manifest_unexpected", message: /differs in migrations/ });

  // No reason given: none recorded.
  const quiet = await newBot(TRADE_CORE);
  const second = repairWith(passes);
  await second.repair.repair(quiet, { dryRun: false, by: "operator", via: "test" });
  assert.deepEqual(second.releases[0]!.options.change.detail, { byTeam: true, by: "operator", from: [5], steps: 12 });
});

test("refused when the edited code fails the checks or builds a manifest that differs in another field", async () => {
  const bot = await newBot(TRADE_CORE);
  const failing = repairWith(() => ({ ok: false, problems: [{ message: "bot.ts(3,7): error TS2339: Property 'x' does not exist\n  more detail" }, { message: "second" }] }));
  const view = await failing.repair.repair(bot, { dryRun: false, ...by });
  assert.equal(view.status, "refused");
  assert.equal(view.reason, "The edited code fails the checks: nothing was released.");
  assert.deepEqual(view.problems, ["bot.ts(3,7): error TS2339: Property 'x' does not exist", "second"]);
  assert.deepEqual(view.restores, [{ field: "migrations", live: 0, restored: 12, from: 5 }]);
  assert.deepEqual(failing.releases, []);

  const other = repairWith(() => ({ ok: true, manifest: { ...restored, listen: true }, problems: [] }));
  const differs = await other.repair.repair(bot, { dryRun: false, ...by });
  assert.equal(differs.status, "refused");
  assert.equal(differs.reason, "The edited code's manifest is not v7's with the steps put back (it differs in listen). A person decides.");
  assert.deepEqual(other.releases, []);
  // A dry run says so too.
  assert.equal((await other.repair.repair(bot, { dryRun: true, ...by })).status, "refused");

  // Steps the edit didn't put back (a bot.ts whose exported manifest isn't the one it changed).
  const unchanged = repairWith(() => ({ ok: true, manifest: { ...SERVER } as BotManifest, problems: [] }));
  assert.match((await unchanged.repair.repair(bot, { dryRun: false, ...by })).reason!, /differs in migrations/);
  assert.deepEqual(unchanged.releases, []);

  // No source to edit.
  const unrecorded = repairWith(passes, null);
  assert.deepEqual(await unrecorded.repair.repair(bot, { dryRun: false, ...by }).then(view => [view.status, view.reason]), ["refused", "v7's source was not recorded, so it can't be edited."]);
  const noEntry = repairWith(passes, { "main.ts": SOURCE });
  assert.deepEqual(await noEntry.repair.repair(bot, { dryRun: false, ...by }).then(view => [view.status, view.reason]), ["refused", "v7 has no bot.ts."]);
  assert.deepEqual([...unrecorded.checks, ...noEntry.checks], []);
  assert.deepEqual(await rows(bot), { versions: 7, changes: 0 });
});

test("a bot never released is not_live; one with nothing longer is nothing; an unknown bot is 404", async () => {
  const never = await newBot([{ ...SERVER, migrations: STEPS }], null);
  const { repair, checks } = repairWith(passes);
  assert.deepEqual(await repair.repair(never, { dryRun: false, ...by }).then(view => [view.status, view.live, view.reason]), ["not_live", null, "The bot was never released."]);
  const fine = await newBot([{ ...SERVER, migrations: STEPS.slice(0, 2) }, { ...SERVER, migrations: STEPS }]);
  assert.deepEqual(await repair.repair(fine, { dryRun: false, ...by }).then(view => [view.status, view.reason]), ["nothing", "No other version has more database steps that start with v2's."]);
  assert.deepEqual(checks, []);
  await assert.rejects(repair.repair("nobody", { dryRun: true, ...by }), { status: 404, code: "not_found" });
});

test("failures24h counts its failed events with a migration error in the last 24 hours, and their servers", async () => {
  const bot = await newBot(TRADE_CORE), other = await newBot(TRADE_CORE);
  await event(bot, false, REMOVED, 0, "g1");
  await event(bot, false, `Error: ${REMOVED} (step 3)`, 0.5, "g2");
  await event(bot, false, REMOVED, 0.9, "g1");
  await event(bot, false, "Migration 3 changed after it was applied", 0.2, null);
  await event(bot, false, REMOVED, 1.5, "g3"); // too old
  await event(bot, true, REMOVED, 0, "g4"); // not a failure
  await event(bot, false, "TypeError: x is undefined", 0, "g5"); // another error
  await event(other, false, REMOVED, 0, "g6"); // another bot's
  const view = await repairWith(passes).repair.repair(bot, { dryRun: true, ...by });
  assert.equal(view.failures24h, 4);
  assert.deepEqual([...view.failingServers!].sort(), ["g1", "g2"]);
});

test("the real check: the edited bot.ts typechecks and builds to the live manifest with the steps put back, and releases as the team's", { timeout: 120_000 }, async () => {
  const versions = new Versions(db), released: number[] = [];
  const bots = new Bots({ db, pool, versions,
    drafts: { withReleaseSnapshot: async (...args: Parameters<Drafts["withReleaseSnapshot"]>) => args[3](async version => `pinned-${version}`) },
    release: async (bot: string, version: number) => { released.push(version); await versions.release(bot, version); },
  } as unknown as BotsDeps);
  const files = { "bot.ts": `const bot = {
  manifest: { storage: "server" as const, commands: [{ name: "trade", description: "Trade an item" }] },
  async message() {},
};

export const manifest = { ...bot.manifest };
export default { message: bot.message };
` };
  const live = await bots.bundle("", files);
  assert.ok(live.ok, JSON.stringify(live));
  const bot = await newBot([{ ...live.manifest, migrations: STEPS.slice(0, 3) }, { ...live.manifest, migrations: STEPS }, live.manifest]);
  const repair = new MigrationRepair({ db, bots, sources: async () => files, now: () => NOW });

  const dry = await repair.repair(bot, { dryRun: true, ...by });
  assert.equal(dry.status, "restorable", JSON.stringify(dry));
  const view = await repair.repair(bot, { dryRun: false, ...by });
  assert.equal(view.status, "restored", JSON.stringify(view));
  assert.equal(view.version, 4);
  assert.deepEqual(released, [4]);
  assert.deepEqual((await versions.get(bot, 4))?.manifest, { ...live.manifest, migrations: STEPS });
  const { rows: changes } = await db.query("select person, kind, detail from bot_changes where bot = $1", [bot]);
  assert.deepEqual(changes, [{ person: null, kind: "migrations_restored", detail: { version: 4, byTeam: true, by: "operator", from: [2], steps: 12, reason: "every event fails" } }]);
  // Done: nothing more to put back.
  assert.equal((await repair.repair(bot, { dryRun: true, ...by })).status, "nothing");
});

test("scan takes the bots failing on their steps in the last day: those it would repair, those in conflict, and those it can't fix", async () => {
  const scanDb = (await testDatabase()).pool();
  await scanDb.query("insert into users (id, name) values ('owner', 'Owner')");
  const restorable = await newBot(TRADE_CORE, 7, scanDb);
  const conflict = await newBot([{ ...SERVER, migrations: ["a", "b"] }, { ...SERVER, migrations: ["a", "c"] }, SERVER], 3, scanDb);
  const stuck = await newBot([{ ...SERVER, migrations: ["a", "b"] }, { ...SERVER, migrations: ["a", "b"] }], 2, scanDb);
  const plain = await newBot([SERVER, SERVER], 2, scanDb);
  const fine = await newBot([{ ...SERVER, migrations: ["a"] }, { ...SERVER, migrations: ["a", "b"] }], 2, scanDb);
  const unreleased = await newBot([{ ...SERVER, migrations: ["a", "b"] }, SERVER], null, scanDb);
  // v2 has more steps but its publish failed (live is still v1): never a source.
  const unpublished = await newBot([SERVER, { ...SERVER, migrations: STEPS }], 1, scanDb);
  // Steps to put back, but nothing failing today: not listed.
  const quiet = await newBot(TRADE_CORE, 7, scanDb), earlier = await newBot(TRADE_CORE, 7, scanDb);
  for (let i = 0; i < 3; i++) await event(restorable, false, REMOVED, 0, `g${i}`, scanDb);
  await event(conflict, false, REMOVED, 0, "g6", scanDb);
  await event(stuck, false, REMOVED, 0, "g9", scanDb);
  await event(unreleased, false, REMOVED, 0, "g5", scanDb);
  await event(earlier, false, REMOVED, 2, "g4", scanDb);
  await event(plain, false, "Migration 1 changed after it was applied", 0, null, scanDb);
  await event(fine, false, "TypeError: nope", 0, "g8", scanDb);
  await event(unpublished, false, REMOVED, 0, "g7", scanDb);

  const checked: string[] = [];
  const repair = new MigrationRepair({ db: scanDb, now: () => NOW,
    bots: { checkDraft: async () => { checked.push("check"); return passes(); }, releaseSources: async () => { throw new Error("released"); } },
    sources: async () => { checked.push("sources"); return null; } });
  const scan = await repair.scan();
  assert.equal(scan.dryRun, true);
  assert.equal(scan.scanned, 6, "the bots failing on their steps in the last day");
  assert.deepEqual(scan.bots.map(view => [view.bot, view.status, view.failures24h]), [[restorable, "restorable", 3], [conflict, "conflict", 1]]);
  assert.deepEqual(scan.bots[0]!.restores, [{ field: "migrations", live: 0, restored: 12, from: 5 }]);
  assert.deepEqual([...scan.bots[0]!.failingServers!].sort(), ["g0", "g1", "g2"]);
  assert.match(scan.bots[1]!.reason!, /^v2 and v1 have different migrations/);
  assert.deepEqual(scan.unfixed.map(view => [view.bot, view.status, view.live, view.failures24h, view.reason]), [
    [stuck, "nothing", 2, 1, "No other version has more database steps that start with v2's."],
    [plain, "nothing", 2, 1, "None of its versions has database steps."],
    [unreleased, "nothing", null, 1, "It has no live version."],
    [unpublished, "nothing", 1, 1, "No other version has more database steps that start with v1's."],
  ]);
  assert.ok(![quiet, earlier].some(bot => [...scan.bots, ...scan.unfixed].some(view => view.bot === bot)));
  assert.deepEqual(checked, [], "no code is read or built");
  assert.equal((await scanDb.query("select count(*)::int as n from bot_versions")).rows[0].n, 34);
});

/** drdoombot's history: v2 added a column to step 1 after v1's events had run it, and two bot-wide steps. */
const SETTINGS = "create table if not exists settings (guild text primary key, channel text)";
const EDITED = "create table if not exists settings (guild text primary key, channel text, target TEXT)";
const PROMOS = "create table if not exists promos (id integer primary key, code text)";
const TARGET = "alter table settings add column target TEXT";
const SHARED_STEPS = ["a", "b", "c", "d"].map(table => `create table if not exists ${table} (id integer primary key)`);
const DRDOOM: Array<Partial<BotManifest>> = [
  { ...SERVER, migrations: [SETTINGS, PROMOS], sharedMigrations: SHARED_STEPS.slice(0, 2) },
  { ...SERVER, migrations: [EDITED, PROMOS], sharedMigrations: SHARED_STEPS },
];
const GIVEN: GivenSteps = { migrations: [SETTINGS, PROMOS, TARGET] };
const SETS = [{ field: "migrations", live: 2, set: 3 }];
const given = { ...DRDOOM[1], migrations: GIVEN.migrations } as BotManifest;

test("given steps skip the rule: a dry run says each list's live and new counts, checks the edited code, and releases nothing", async () => {
  const bot = await newBot(DRDOOM);
  const { repair, checks, releases } = repairWith(() => ({ ok: true, manifest: given, problems: [] }));
  // The rule can't fix it: no version has a longer list that starts with v2's.
  assert.equal((await repair.repair(bot, { dryRun: true, ...by })).status, "nothing");
  const before = await rows(bot);
  const view = await repair.repair(bot, { dryRun: true, ...by, steps: GIVEN });
  assert.deepEqual([view.status, view.live, view.sets, view.restores], ["restorable", 2, SETS, undefined]);
  // The live version's code, with the block at the end of bot.ts: the given list, and the one it replaces.
  assert.equal(checks.length, 1);
  const edited = checks[0]!["bot.ts"]!;
  assert.ok(edited.startsWith(`${SOURCE}\n// The camelBots team, 2026-11-18: the database steps this bot's databases run, set by the team`));
  for (const step of [SETTINGS, PROMOS, TARGET, EDITED]) assert.ok(edited.includes(JSON.stringify(step)), step);
  assert.ok(!edited.includes("sharedMigrations"), "a list not given is left as it is");
  assert.equal(checks[0]!["notes.md"], "notes");
  assert.deepEqual(releases, []);
  assert.deepEqual(await rows(bot), before);
});

test("given steps, applied: released as the team's on the live version, recorded with set and each list's counts, its manifest checked again", async () => {
  const bot = await newBot(DRDOOM);
  const { repair, checks, releases } = repairWith(() => ({ ok: true, manifest: given, problems: [] }));
  const view = await repair.repair(bot, { dryRun: false, ...by, steps: GIVEN });
  assert.deepEqual({ status: view.status, version: view.version, sets: view.sets }, { status: "restored", version: 8, sets: SETS });
  assert.equal(releases.length, 1);
  const [{ files, options }] = releases;
  assert.deepEqual(files, checks[0], "the checked files are the released ones");
  assert.equal(options.expectedVersion, 2);
  assert.deepEqual(options.change, { kind: "migrations_restored", detail: { byTeam: true, by: "operator", set: true, migrations: { from: 2, to: 3 }, reason: "every event fails" } });
  // The release's own build must be the live manifest with only the given lists changed: the bot-wide one stays v2's.
  options.checkManifest(given);
  assert.throws(() => options.checkManifest({ ...given, sharedMigrations: SHARED_STEPS.slice(0, 2) }),
    { status: 409, code: "manifest_unexpected", message: "The edited code's manifest is not v2's with the given steps (it differs in sharedMigrations). A person decides." });
  assert.throws(() => options.checkManifest(DRDOOM[1] as BotManifest), { code: "manifest_unexpected", message: /differs in migrations/ });
});

test("given steps are refused when the built manifest differs in another field, are nothing when they're the live version's, and must be lists of steps", async () => {
  const bot = await newBot(DRDOOM);
  const other = repairWith(() => ({ ok: true, manifest: { ...given, listen: true }, problems: [] }));
  for (const dryRun of [true, false]) {
    const view = await other.repair.repair(bot, { dryRun, ...by, steps: GIVEN });
    assert.deepEqual([view.status, view.reason, view.sets],
      ["refused", "The edited code's manifest is not v2's with the given steps (it differs in listen). A person decides.", SETS], `dryRun ${dryRun}`);
  }
  assert.deepEqual(other.releases, []);
  const failing = repairWith(() => ({ ok: false, problems: [{ message: "This version changes database steps your servers already ran (step 1 of 2 from v2).\n  more" }] }));
  assert.deepEqual(await failing.repair.repair(bot, { dryRun: false, ...by, steps: GIVEN }).then(view => [view.status, view.problems]),
    ["refused", ["This version changes database steps your servers already ran (step 1 of 2 from v2)."]]);
  assert.deepEqual(failing.releases, []);

  // The live version's lists: nothing to change, and nothing checked.
  const same = repairWith(passes);
  assert.deepEqual(await same.repair.repair(bot, { dryRun: false, ...by, steps: { migrations: [EDITED, PROMOS], sharedMigrations: SHARED_STEPS } }).then(view => [view.status, view.reason]),
    ["nothing", "The given steps are v2's already."]);
  // Not lists of steps, or a bot-wide list for a bot with one database: refused before anything is checked.
  for (const steps of [[], {}, { other: ["x"] }, { migrations: "x" }, { migrations: [""] }, { migrations: [" \n "] }, { migrations: [5] }, { migrations: [SETTINGS], extra: [] }]) {
    await assert.rejects(same.repair.repair(bot, { dryRun: true, ...by, steps: steps as GivenSteps }), { status: 400, code: "invalid_steps" }, JSON.stringify(steps));
  }
  const single = await newBot([{ migrations: [SETTINGS] }, { migrations: [EDITED] }]);
  await assert.rejects(same.repair.repair(single, { dryRun: true, ...by, steps: { sharedMigrations: [SETTINGS] } }), { status: 400, code: "invalid_steps", message: /v2 has one database/ });
  assert.deepEqual([same.checks, same.releases], [[], []]);
  assert.deepEqual(await rows(bot), { versions: 2, changes: 0 });
});

test("the real check with given steps: refuses a list that edits a step its servers ran, and releases drdoombot's fix as the team's", { timeout: 120_000 }, async () => {
  const versions = new Versions(db), released: number[] = [];
  const bots = new Bots({ db, pool, versions,
    drafts: { withReleaseSnapshot: async (...args: Parameters<Drafts["withReleaseSnapshot"]>) => args[3](async version => `pinned-${version}`) },
    release: async (bot: string, version: number) => { released.push(version); await versions.release(bot, version); },
  } as unknown as BotsDeps);
  const code = (migrations: string[]) => ({ "bot.ts": `export const manifest = {
  storage: "server" as const,
  commands: [{ name: "promo", description: "Post a promo" }],
  migrations: ${JSON.stringify(migrations)},
  sharedMigrations: ${JSON.stringify(SHARED_STEPS)},
};

export default { async message() {} };
` });
  const ran = (bot: string, version: number, ok: boolean, error: string | null) => db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node, guild)
    values ($1, $2, 'message', $3, $4, 5, 'node', 'g1')`, [bot, version, ok, error]);

  // A live v2 whose events run fine: its servers ran its step 1, so a list that edits it is refused, dry run or not.
  const fine = code([SETTINGS, PROMOS]);
  const fineLive = await bots.bundle("", fine);
  assert.ok(fineLive.ok, JSON.stringify(fineLive));
  const healthy = await newBot([{ ...fineLive.manifest, migrations: [SETTINGS] }, fineLive.manifest]);
  await ran(healthy, 2, true, null);
  const refusing = new MigrationRepair({ db, bots, sources: async () => fine, now: () => NOW });
  for (const dryRun of [true, false]) {
    const view = await refusing.repair(healthy, { dryRun, ...by, steps: { migrations: [EDITED, PROMOS, TARGET] } });
    assert.equal(view.status, "refused", JSON.stringify(view));
    assert.match(view.problems!.join("\n"), /changes database steps your servers already ran \(step 1 of 2 from v2\)/);
  }
  assert.deepEqual(released, []);
  assert.deepEqual(await rows(healthy), { versions: 2, changes: 0 });

  // drdoombot: v1's events ran its step 1 in g1, then v2 edited it, so v2's every event there fails.
  const files = code([EDITED, PROMOS]);
  const live = await bots.bundle("", files);
  assert.ok(live.ok, JSON.stringify(live));
  const bot = await newBot([{ ...live.manifest, migrations: [SETTINGS, PROMOS], sharedMigrations: SHARED_STEPS.slice(0, 2) }, live.manifest]);
  await ran(bot, 1, true, null);
  await ran(bot, 2, false, "Database migration failed (g1): Storage migration failed: Migration 1 changed after it was applied");
  const repair = new MigrationRepair({ db, bots, sources: async () => files, now: () => NOW });
  const dry = await repair.repair(bot, { dryRun: true, ...by, steps: GIVEN });
  assert.deepEqual([dry.status, dry.sets], ["restorable", SETS], JSON.stringify(dry));
  assert.deepEqual(released, []);
  const view = await repair.repair(bot, { dryRun: false, ...by, steps: GIVEN });
  assert.equal(view.status, "restored", JSON.stringify(view));
  assert.equal(view.version, 3);
  assert.deepEqual(released, [3]);
  // Its server list is the given one; its bot-wide list stays v2's 4 steps.
  assert.deepEqual((await versions.get(bot, 3))?.manifest, { ...live.manifest, migrations: GIVEN.migrations });
  const { rows: changes } = await db.query("select person, kind, detail from bot_changes where bot = $1", [bot]);
  assert.deepEqual(changes, [{ person: null, kind: "migrations_restored", detail: { version: 3, byTeam: true, by: "operator", set: true, migrations: { from: 2, to: 3 }, reason: "every event fails" } }]);
  // Done: v3 has them.
  assert.equal((await repair.repair(bot, { dryRun: true, ...by, steps: GIVEN })).status, "nothing");

  // A step the code's own manifest adds later still runs, after the given list.
  const LATER = "create table if not exists later (id integer primary key)";
  const later = setEdit(code([EDITED, PROMOS, LATER])["bot.ts"], [{ field: "migrations", replaced: [EDITED, PROMOS], steps: GIVEN.migrations! }], "2026-11-18");
  const bundled = await bots.bundle("", { "bot.ts": later });
  assert.ok(bundled.ok, JSON.stringify(bundled));
  assert.deepEqual(bundled.manifest.migrations, [...GIVEN.migrations!, LATER]);
});

test("a version whose ok events had no server, and whose server events all failed on its steps, is never a source for its server list", async () => {
  // Events without a server ran only the bot-wide database's steps (src/app/event-stores.ts): no server ran v2's list.
  const BAD = "create tabel if not exists tags (id integer primary key)";
  const bot = await newBot([{ ...SERVER, migrations: [STEPS[0]!] }, { ...SERVER, migrations: [STEPS[0]!, BAD] }, { ...SERVER, migrations: [STEPS[0]!] }]);
  const on = (version: number, ok: boolean, error: string | null, guild: string | null) => db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node, guild)
    values ($1, $2, 'schedule', $3, $4, 5, 'node', $5)`, [bot, version, ok, error, guild]);
  await on(2, false, 'Database migration failed (g1): Storage migration failed: SQLITE_ERROR: near "tabel": syntax error', "g1");
  await on(2, true, null, null);
  await on(3, true, null, "g1");
  const { repair } = repairWith(passes);
  assert.equal((await repair.repair(bot, { dryRun: true, ...by })).status, "nothing");
  // One of v2's server events that got past its steps: they ran there, and v2 is a source again.
  await on(2, false, "TypeError: x is undefined", "g1");
  assert.deepEqual((await repair.repair(bot, { dryRun: true, ...by })).restores, [{ field: "migrations", live: 1, restored: 2, from: 2 }]);
});
