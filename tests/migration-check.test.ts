import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import type { Drafts } from "../src/api/drafts.ts";
import { Versions } from "../src/app/versions.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { builds } from "../src/runtime/build.ts";
import type { BotManifest } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

// Saving, releasing and rolling back refuse a version that drops or changes database steps the live version's
// databases already ran (Bots.stepsProblem, src/app/migration-steps.ts), with real bundles and Postgres.
const pool = new LocalWorkerdExec();
after(async () => { pool.close(); await builds.close(); });

const db = (await testDatabase()).pool();
await db.query("insert into users (id, name) values ('owner', 'Owner')");
const versions = new Versions(db);
const STEPS = ["trades", "offers", "items", "wallets", "prices", "history", "users", "guilds", "settings", "logs", "alerts", "stats"]
  .map(table => `create table if not exists ${table} (id integer primary key, data text)`);
const MORE = "create table if not exists more (id integer primary key)";
const KEEP = "Keep them first in manifest.migrations, the same text and order, and add new ones after them.";

/** A small real bot with this manifest. */
const source = (manifest: Partial<BotManifest>) => ({ "bot.ts": `export const manifest = ${JSON.stringify(manifest)};\nexport default { async message() {} };\n` });

/** Each bot's saved code (drafts.saved), and the node's releases. */
const saved = new Map<string, Record<string, string>>();
const releases: Array<[string, number]> = [];
const bots = new Bots({ db, pool, versions,
  drafts: {
    saved: async (bot: string) => ({ files: saved.get(bot) ?? {}, snapshot: `saved-${bot}` }),
    withReleaseSnapshot: async (...args: Parameters<Drafts["withReleaseSnapshot"]>) => args[3](async version => `pinned-${version}`),
    restore: async () => 1,
  },
  release: async (bot: string, version: number) => { releases.push([bot, version]); await versions.release(bot, version); },
} as unknown as BotsDeps);

let count = 0;
async function newBot(): Promise<string> {
  const bot = `mig${++count}`;
  await db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, 'owner')", [bot]);
  return bot;
}
const scripts = new Map<string, Awaited<ReturnType<typeof bots.bundle>>>();
/** The bot's next version, built from real code (a rollback loads its script), and live when `live`. */
async function version(bot: string, manifest: Partial<BotManifest>, live = false): Promise<number> {
  const key = JSON.stringify(manifest);
  if (!scripts.has(key)) scripts.set(key, await bots.bundle("", source(manifest)));
  const built = scripts.get(key)!;
  assert.ok(built.ok, JSON.stringify(built));
  const made = await versions.create(bot, built.script, built.manifest, { snapshot: `snap-${bot}`, handlers: built.handlers });
  if (live) await setLive(bot, made.version);
  return made.version;
}
const setLive = (bot: string, version: number) => db.query(`insert into bot_releases (bot, version) values ($1, $2)
  on conflict (bot) do update set version = excluded.version`, [bot, version]);
const versionCount = async (bot: string) => (await db.query("select count(*)::int as n from bot_versions where bot = $1", [bot])).rows[0].n as number;
const liveVersion = async (bot: string) => (await db.query("select version from bot_releases where bot = $1", [bot])).rows[0]?.version as number | undefined;
const released = (bot: string) => releases.filter(([id]) => id === bot).map(([, version]) => version);

/** A live v5 whose servers ran the 12 steps, as trade-core's did. */
async function tradeCore(): Promise<string> {
  const bot = await newBot();
  for (let i = 1; i <= 4; i++) await version(bot, i === 3 ? { storage: "server" } : { storage: "server", migrations: STEPS });
  await version(bot, { storage: "server", migrations: STEPS }, true);
  return bot;
}
const TRADE_CORE = `This version drops database steps your servers already ran (12 from v5). ${KEEP} Version 5 has them.`;
/** What checkDraft says of a draft with this manifest, for the bot. */
const problems = async (bot: string, manifest: Partial<BotManifest>) =>
  (await bots.checkDraft({ files: source(manifest), problems: [], ignored: [] }, bot)).problems.map(problem => problem.message);
/** `n` events of the bot's version, ok or failing with `error`, in server `guild` (null: a DM or a manifest schedule). */
const events = (bot: string, version: number, n: number, ok: boolean, error: string | null = null, guild: string | null = "g1") => db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node, guild)
  select $1, $2, 'message', $3, $4, 5, 'node', $6 from generate_series(1, $5)`, [bot, version, ok, error, n, guild]);

test("saving and checking refuse code that drops the live version's steps, and keep the saved code; previews still bundle", { timeout: 120_000 }, async () => {
  const bot = await tradeCore();
  const dropped = source({ storage: "server" });
  // A preview's database never ran the live steps: bundling (what previews run) isn't refused.
  assert.equal((await bots.bundle(bot, dropped)).ok, true);
  const checked = await bots.checkDraft({ files: dropped, problems: [], ignored: [] }, bot);
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.problems, [{ file: "bot.ts", message: TRADE_CORE }]);
  // Without a bot, checkDraft has no live version to compare with.
  assert.equal((await bots.checkDraft({ files: dropped, problems: [], ignored: [] })).ok, true);

  // Adding a step after them saves; dropping them after that doesn't, and the saved code stays.
  assert.equal((await bots.saveDraft(bot, source({ storage: "server", migrations: [...STEPS, MORE] }), { id: "good", seq: 1 })).saved, true);
  await assert.rejects(bots.saveDraft(bot, dropped, { id: "bad", seq: 2 }), { status: 400, message: TRADE_CORE });
  const changed = source({ storage: "server", migrations: STEPS.map((step, i) => i === 2 ? `${step} ` : step) });
  await assert.rejects(bots.saveDraft(bot, changed, { id: "bad", seq: 3 }), { status: 400, message: /^This version changes database steps your servers already ran \(step 3 of 12 from v5\)/ });
  assert.equal((await db.query("select saved_snapshot from app_bots where bot = $1", [bot])).rows[0].saved_snapshot, "good");
});

test("releasing saved code that drops them is refused before a version is made", { timeout: 120_000 }, async () => {
  const bot = await tradeCore();
  saved.set(bot, source({ storage: "server", migrations: STEPS.slice(0, 10) }));
  const error = await bots.release(bot, undefined, "owner").then(() => null, failed => failed);
  assert.equal(error?.status, 422);
  assert.equal(error?.code, "draft_invalid");
  assert.deepEqual(error.problems, [{ file: "bot.ts", message: `This version drops database steps your servers already ran (2 of 12 from v5). ${KEEP} Version 5 has them.` }]);
  assert.equal(await versionCount(bot), 5);
  assert.deepEqual(released(bot), []);

  // With the steps kept (and one added), it releases.
  saved.set(bot, source({ storage: "server", migrations: [...STEPS, MORE] }));
  assert.equal((await bots.release(bot, undefined, "owner")).version, 6);
  assert.deepEqual(released(bot), [6]);
});

test("releasing an existing older version without them is refused by publish", { timeout: 120_000 }, async () => {
  const bot = await tradeCore();
  await assert.rejects(bots.release(bot, 3, "owner"), { status: 422, code: "database_steps_dropped", message: TRADE_CORE });
  assert.deepEqual(released(bot), []);
  assert.equal(await liveVersion(bot), 5);
  // One that has them releases again.
  await bots.release(bot, 4, "owner");
  assert.deepEqual(released(bot), [4]);
});

test("rolling back to a version without them is refused before its copy is made; one with them goes past the check", { timeout: 120_000 }, async () => {
  const bot = await tradeCore();
  await assert.rejects(bots.rollback(bot, 3, "owner"), {
    status: 422, code: "database_steps_dropped",
    message: `Version 3 drops database steps your servers already ran (12 from v5). ${KEEP} Version 5 has them.`,
  });
  assert.equal(await versionCount(bot), 5);
  assert.deepEqual(released(bot), []);

  const copy = await bots.rollback(bot, 4, "owner");
  assert.equal(copy.version, 6);
  assert.deepEqual(released(bot), [6]);
  assert.deepEqual((await versions.get(bot, 6))?.manifest, { storage: "server", migrations: STEPS });
});

test("a bot without database steps is unaffected", { timeout: 120_000 }, async () => {
  const bot = await newBot();
  await version(bot, { storage: "server" });
  await version(bot, { storage: "server", commands: [{ name: "hello", description: "Say hello" }] }, true);
  assert.deepEqual(await problems(bot, { storage: "server" }), []);
  assert.equal((await bots.saveDraft(bot, source({ storage: "server" }), { id: "plain", seq: 1 })).saved, true);
  assert.equal((await bots.rollback(bot, 1, "owner")).version, 3);
  assert.deepEqual(released(bot), [3]);
});

test("only the live version counts: older steps never block a bot", { timeout: 120_000 }, async () => {
  // Live without steps, an older version with some: any list saves, and rolling back to the older one goes.
  const bot = await newBot();
  await version(bot, { storage: "server", migrations: ["create table if not exists old_a (id integer)"] });
  await version(bot, { storage: "server" }, true);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: ["create table if not exists new_b (id integer)"] }), []);
  assert.equal((await bots.rollback(bot, 1, "owner")).version, 3);

  // Live history that already conflicts: what is live now is what must be kept.
  const other = await newBot();
  await version(other, { storage: "server", migrations: ["create table if not exists x (id integer)", "create table if not exists y (id integer)"] });
  await version(other, { storage: "server", migrations: ["create table if not exists x (id integer)", "create table if not exists z (id integer)"] }, true);
  assert.deepEqual(await problems(other, { storage: "server", migrations: ["create table if not exists x (id integer)", "create table if not exists z (id integer)", MORE] }), []);
  const refused = await problems(other, { storage: "server", migrations: ["create table if not exists x (id integer)", "create table if not exists y (id integer)"] });
  assert.equal(refused.length, 1);
  assert.match(refused[0]!, /^This version changes database steps your servers already ran \(step 2 of 2 from v2\)/);
});

test("a bot moving to server storage keeps its one database's steps first in sharedMigrations", { timeout: 120_000 }, async () => {
  const bot = await newBot();
  const ran = ["create table if not exists notes (id integer primary key)"];
  await version(bot, { migrations: ran }, true);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: ran }),
    ["This version drops database steps your bot already ran (1 from v1). Keep them first in manifest.sharedMigrations, the same text and order, and add new ones after them. Version 1 has them."]);
  assert.deepEqual(await problems(bot, { storage: "server", sharedMigrations: ran, migrations: [MORE] }), []);
  // Staying on one database without the key: its events check nothing, so it isn't refused; an explicit [] is.
  assert.deepEqual(await problems(bot, {}), []);
  assert.match((await problems(bot, { migrations: [] }))[0]!, /^This version drops database steps your bot already ran \(1 from v1\)/);
});

// The waiver: when the live version's recent events all failed on its steps, they aren't what the databases hold, so
// the fix (a changed step, dropping it, going back) is not refused.
const NOTES = "create table if not exists notes (id integer primary key)";
const BAD = "create tabel if not exists tags (id integer primary key)";
const FIXED = "create table if not exists tags (id integer primary key)";
const SQLITE = 'Database migration failed (g1): Storage migration failed: SQLITE_ERROR: near "tabel": syntax error';
/** v1 ran NOTES; the live v2 adds a step SQLite refuses. */
async function badStep(): Promise<string> {
  const bot = await newBot();
  await version(bot, { storage: "server", migrations: [NOTES] });
  await version(bot, { storage: "server", migrations: [NOTES, BAD] }, true);
  return bot;
}
const CHANGES_BAD = `This version changes database steps your servers already ran (step 2 of 2 from v2). ${KEEP} Version 2 has them.`;

test("a live step whose events all fail can be changed, dropped or rolled back", { timeout: 120_000 }, async () => {
  const bot = await badStep();
  await events(bot, 1, 3, true); // the version before went fine: only the live version's events count
  await events(bot, 2, 4, false, SQLITE);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, FIXED] }), []);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES] }), []);
  assert.equal((await bots.saveDraft(bot, source({ storage: "server", migrations: [NOTES, FIXED] }), { id: "fixed", seq: 1 })).saved, true);
  assert.equal((await bots.rollback(bot, 1, "owner")).version, 3);
  assert.deepEqual(released(bot), [3]);
});

test("while the waiver is on, the steps the newest version that ran shares with the live one stay", { timeout: 120_000 }, async () => {
  const bot = await badStep();
  await events(bot, 1, 3, true);
  await events(bot, 2, 4, false, SQLITE);
  // v1 ran NOTES, so dropping or changing it is still refused, cited from v1.
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [] }),
    [`This version drops database steps your servers already ran (1 from v1). ${KEEP} Version 1 has them.`]);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [MORE] }),
    [`This version changes database steps your servers already ran (step 1 of 1 from v1). ${KEEP} Version 1 has them.`]);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, FIXED] }), []);
  // No version that ran: nothing is kept.
  const none = await badStep();
  await events(none, 2, 4, false, SQLITE);
  assert.deepEqual(await problems(none, { storage: "server", migrations: [] }), []);
});

test("the waiver doesn't apply once one of the live version's events got past its steps", { timeout: 120_000 }, async () => {
  const succeeded = await badStep();
  await events(succeeded, 2, 4, false, SQLITE);
  await events(succeeded, 2, 1, true);
  assert.deepEqual(await problems(succeeded, { storage: "server", migrations: [NOTES, FIXED] }), [CHANGES_BAD]);
  await assert.rejects(bots.rollback(succeeded, 1, "owner"), { status: 422, code: "database_steps_dropped" });

  // Failing on something else is getting past them too.
  const other = await badStep();
  await events(other, 2, 4, false, SQLITE);
  await events(other, 2, 1, false, "TypeError: cannot read properties of undefined");
  assert.deepEqual(await problems(other, { storage: "server", migrations: [NOTES, FIXED] }), [CHANGES_BAD]);
  assert.deepEqual(released(succeeded), []);
  assert.deepEqual(released(other), []);
});

test("without failed events of the live version, the check still refuses", { timeout: 120_000 }, async () => {
  const bot = await badStep();
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, FIXED] }), [CHANGES_BAD]);
  // An older version's failures don't count.
  await events(bot, 1, 3, false, SQLITE);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, FIXED] }), [CHANGES_BAD]);
  await assert.rejects(bots.rollback(bot, 1, "owner"), { status: 422, code: "database_steps_dropped" });
  await assert.rejects(bots.saveDraft(bot, source({ storage: "server", migrations: [NOTES] }), { id: "dropped", seq: 1 }), { status: 400 });
});

test("only the bot's newest 500 events count", { timeout: 120_000 }, async () => {
  const bot = await badStep();
  await events(bot, 2, 1, true);
  await events(bot, 2, 500, false, SQLITE);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, FIXED] }), []);
});

test("a live version that changed a step in place, whose events all fail on it, can be rolled back", { timeout: 120_000 }, async () => {
  const bot = await newBot();
  await version(bot, { storage: "server", migrations: [NOTES] });
  await version(bot, { storage: "server", migrations: [NOTES.replace("primary key", "primary key, title text")] }, true);
  await assert.rejects(bots.rollback(bot, 1, "owner"), { status: 422, code: "database_steps_dropped", message: /^Version 1 changes .* \(step 1 of 1 from v2\)/ });
  await events(bot, 2, 3, false, "Database migration failed (bot): Storage migration failed: Migration 1 changed after it was applied");
  assert.equal((await bots.rollback(bot, 1, "owner")).version, 3);
  assert.deepEqual(released(bot), [3]);
});

// Per database: each event runs its server's database's steps, then the bot-wide one's (src/app/event-stores.ts), and
// one without a server runs only the bot-wide one's. So the waiver is decided for each list on its own.
const CHANGED = "Database migration failed (g1): Storage migration failed: Migration 1 changed after it was applied";
const SHARED_KEEP = "Keep them first in manifest.sharedMigrations, the same text and order, and add new ones after them.";
/** cake's step 1: v2 moved v1's text into a constant with other indents, so it is a different step. */
const BIRTHDAYS = "create table if not exists birthdays (\n      user_id text primary key,\n      day integer not null\n    )";
const BIRTHDAYS_V2 = "create table if not exists birthdays (\n  user_id text primary key,\n  day integer not null\n)";

test("cake: a server step edited in place, its server events all failing, its bot-wide events ok: v1's text and a rollback pass", { timeout: 120_000 }, async () => {
  const bot = await newBot();
  await version(bot, { storage: "server", migrations: [BIRTHDAYS] }, true);
  await events(bot, 1, 4, true);
  await version(bot, { storage: "server", migrations: [BIRTHDAYS_V2] }, true);
  await events(bot, 2, 50, false, CHANGED);
  await events(bot, 2, 100, true, null, null); // the manifest schedule, on the bot-wide database, whose list is empty
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [BIRTHDAYS] }), []);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [BIRTHDAYS, MORE] }), []);
  // Every server ran v1's step: v2's text, another one, or none would still fail there.
  const changed = `This version changes database steps your servers already ran (step 1 of 1 from v1). ${KEEP} Version 1 has them.`;
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [BIRTHDAYS_V2] }), [changed]);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [MORE] }), [changed]);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [] }),
    [`This version drops database steps your servers already ran (1 from v1). ${KEEP} Version 1 has them.`]);
  await assert.rejects(bots.saveDraft(bot, source({ storage: "server", migrations: [BIRTHDAYS_V2] }), { id: "cake-v2", seq: 1 }), { status: 400 });
  assert.equal((await bots.saveDraft(bot, source({ storage: "server", migrations: [BIRTHDAYS] }), { id: "cake-fix", seq: 1 })).saved, true);
  assert.equal((await bots.rollback(bot, 1, "owner")).version, 3);
  assert.deepEqual(released(bot), [3]);
});

test("ok events without a server keep the bot-wide list and never the server list, which v1's servers ran", { timeout: 120_000 }, async () => {
  const bot = await newBot();
  await version(bot, { storage: "server", migrations: [NOTES, BIRTHDAYS], sharedMigrations: [NOTES] }, true);
  await events(bot, 1, 4, true);
  await version(bot, { storage: "server", migrations: [NOTES, BIRTHDAYS_V2], sharedMigrations: [NOTES, FIXED] }, true);
  await events(bot, 2, 50, false, CHANGED.replace("Migration 1", "Migration 2"));
  await events(bot, 2, 100, true, null, null);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, BIRTHDAYS], sharedMigrations: [NOTES, FIXED] }), []);
  // The bot-wide database ran v2's 2 steps, so dropping one is refused, cited from v2; servers ran v1's NOTES.
  const dropsShared = `This version drops shared database steps your bot already ran (1 of 2 from v2). ${SHARED_KEEP} Version 2 has them.`;
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, BIRTHDAYS], sharedMigrations: [NOTES] }), [dropsShared]);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [MORE], sharedMigrations: [NOTES] }),
    [`This version changes database steps your servers already ran (step 1 of 2 from v1). ${KEEP} Version 1 has them. ${dropsShared}`]);
  assert.deepEqual(await problems(bot, { storage: "server", sharedMigrations: [NOTES, FIXED] }),
    [`This version drops database steps your servers already ran (2 from v1). ${KEEP} Version 1 has them.`]);

  // Failing on the bot-wide steps waives only that list. An event with a server ran its server's steps first, so the
  // server list stays; with no event with a server, nothing says the servers' steps failed, so it stays too.
  for (const guild of ["g1", null]) {
    const shared = await newBot();
    await version(shared, { storage: "server", migrations: [NOTES], sharedMigrations: [NOTES] }, true);
    await events(shared, 1, 4, true);
    await version(shared, { storage: "server", migrations: [NOTES, MORE], sharedMigrations: [NOTES, BAD] }, true);
    await events(shared, 2, 3, false, 'Database migration failed (shared): Storage migration failed: SQLITE_ERROR: near "tabel": syntax error', guild);
    assert.deepEqual(await problems(shared, { storage: "server", migrations: [NOTES, MORE], sharedMigrations: [NOTES, FIXED] }), [], `${guild}`);
    assert.deepEqual(await problems(shared, { storage: "server", migrations: [NOTES], sharedMigrations: [NOTES, FIXED] }),
      [`This version drops database steps your servers already ran (1 of 2 from v2). ${KEEP} Version 2 has them.`], `${guild}`);
    assert.deepEqual(await problems(shared, { storage: "server", migrations: [NOTES, MORE], sharedMigrations: [FIXED] }),
      [`This version changes shared database steps your bot already ran (step 1 of 1 from v1). ${SHARED_KEEP} Version 1 has them.`], `${guild}`);
  }
});

test("one database: the waiver is as before, whether its events have a server or not", { timeout: 120_000 }, async () => {
  const bot = await newBot();
  await version(bot, { migrations: [NOTES] }, true);
  await events(bot, 1, 3, true);
  await version(bot, { migrations: [NOTES, BAD] }, true);
  const SQLITE_ONE = 'Database migration failed (shared): Storage migration failed: SQLITE_ERROR: near "tabel": syntax error';
  await events(bot, 2, 3, false, SQLITE_ONE);
  await events(bot, 2, 3, false, SQLITE_ONE, null);
  const ONE_KEEP = "Keep them first in manifest.migrations, the same text and order, and add new ones after them.";
  assert.deepEqual(await problems(bot, { migrations: [NOTES, FIXED] }), []);
  assert.deepEqual(await problems(bot, { migrations: [MORE] }),
    [`This version changes database steps your bot already ran (step 1 of 1 from v1). ${ONE_KEEP} Version 1 has them.`]);
  // One ok event, with no server, ran them: the live version's steps are kept.
  await events(bot, 2, 1, true, null, null);
  assert.deepEqual(await problems(bot, { migrations: [NOTES, FIXED] }),
    [`This version changes database steps your bot already ran (step 2 of 2 from v2). ${ONE_KEEP} Version 2 has them.`]);
});

/** drdoombot's lists: v2 added a column to step 1 of v1's 2 server steps, and 2 shared steps after v1's 2. */
const SETTINGS = "create table if not exists settings (guild text primary key, channel text)";
const SETTINGS_V2 = "create table if not exists settings (guild text primary key, channel text, target TEXT)";
const PROMOS = "create table if not exists promos (id integer primary key, code text)";
const ALTER = "alter table settings add column target TEXT";
const SHARED = ["a", "b", "c", "d"].map(table => `create table if not exists shared_${table} (id integer primary key)`);
async function drdoombot(): Promise<string> {
  const bot = await newBot();
  await version(bot, { storage: "server", migrations: [SETTINGS, PROMOS], sharedMigrations: SHARED.slice(0, 2) }, true);
  await events(bot, 1, 2, true);
  await version(bot, { storage: "server", migrations: [SETTINGS_V2, PROMOS], sharedMigrations: SHARED }, true);
  await events(bot, 2, 7, false, CHANGED);
  return bot;
}
const DRDOOM_FIX = { storage: "server" as const, migrations: [SETTINGS, PROMOS, ALTER], sharedMigrations: SHARED };

test("drdoombot: only server events, all failing on an edited step: v1's steps plus an alter pass, shared steps cited from v1", { timeout: 120_000 }, async () => {
  const bot = await drdoombot();
  assert.deepEqual(await problems(bot, DRDOOM_FIX), []);
  // The server failure comes first, so no database ran v2's shared steps 3 and 4: only v1's 2 are kept.
  assert.deepEqual(await problems(bot, { ...DRDOOM_FIX, sharedMigrations: SHARED.slice(0, 2) }), []);
  assert.deepEqual(await problems(bot, { ...DRDOOM_FIX, sharedMigrations: SHARED.slice(0, 1) }),
    [`This version drops shared database steps your bot already ran (1 of 2 from v1). ${SHARED_KEEP} Version 1 has them.`]);
  // Its server ran v1's step 1: keeping v2's edit, as v2 itself does, still fails there.
  const changed = `This version changes database steps your servers already ran (step 1 of 2 from v1). ${KEEP} Version 1 has them.`;
  assert.deepEqual(await problems(bot, { ...DRDOOM_FIX, migrations: [SETTINGS_V2, PROMOS, ALTER] }), [changed]);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [SETTINGS_V2, PROMOS], sharedMigrations: SHARED }), [changed]);
  assert.deepEqual(await problems(bot, { ...DRDOOM_FIX, migrations: [SETTINGS, MORE] }),
    [`This version changes database steps your servers already ran (step 2 of 2 from v1). ${KEEP} Version 1 has them.`]);
});

test("drdoombot: an ok event without a server keeps v2's shared steps, and its fix still passes", { timeout: 120_000 }, async () => {
  const bot = await drdoombot();
  await events(bot, 2, 1, true, null, null); // a DM /help: it ran the bot-wide database's 4 steps
  assert.deepEqual(await problems(bot, DRDOOM_FIX), []);
  assert.deepEqual(await problems(bot, { ...DRDOOM_FIX, sharedMigrations: SHARED.slice(0, 2) }),
    [`This version drops shared database steps your bot already ran (2 of 4 from v2). ${SHARED_KEEP} Version 2 has them.`]);
  assert.equal((await bots.saveDraft(bot, source(DRDOOM_FIX), { id: "drdoom-fix", seq: 1 })).saved, true);
  assert.deepEqual(released(bot), []);
});

test("a live version that dropped a step its databases ran, whose events all fail, must put it back", { timeout: 120_000 }, async () => {
  const bot = await newBot();
  await version(bot, { storage: "server", migrations: [NOTES, MORE] }, true);
  await events(bot, 1, 3, true);
  await version(bot, { storage: "server", migrations: [NOTES] }, true);
  await events(bot, 2, 4, false, "Database migration failed (g1): Storage migration failed: Migrations are append-only: an applied migration was removed");
  const drops = `This version drops database steps your servers already ran (1 of 2 from v1). ${KEEP} Version 1 has them.`;
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES] }), [drops]);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, FIXED] }),
    [`This version changes database steps your servers already ran (step 2 of 2 from v1). ${KEEP} Version 1 has them.`]);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, MORE] }), []);
  assert.deepEqual(await problems(bot, { storage: "server", migrations: [NOTES, MORE, FIXED] }), []);
  assert.equal((await bots.rollback(bot, 1, "owner")).version, 3);
  assert.deepEqual(released(bot), [3]);
});
