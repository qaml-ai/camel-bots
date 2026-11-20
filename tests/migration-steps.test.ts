import { test } from "node:test";
import { stepsFor } from "../src/app/migration-steps.ts";
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { migrationStepsProblem, restoreEdit, restorePlan, restoredManifest, sharedSteps, stepsOf, type StepsRestore } from "../src/app/migration-steps.ts";

// A version's database steps must start with the live version's, the same text in the same order
// (src/app/migration-steps.ts): the words save, release and rollback refuse with, and the team repair's rule.
const TABLES = ["trades", "offers", "items", "wallets", "prices", "history", "users", "guilds", "settings", "logs", "alerts", "stats"];
const STEPS = TABLES.map(table => `create table if not exists ${table} (id integer primary key, data text)`);
const live = (manifest: Parameters<typeof stepsOf>[0], version = 5) => ({ version, manifest });
const KEEP = "Keep them first in manifest.migrations, the same text and order, and add new ones after them. Version 5 has them.";

test("stepsOf: server storage runs migrations per server and sharedMigrations bot-wide; one database runs migrations", () => {
  assert.deepEqual(stepsOf({ storage: "server", migrations: ["a"], sharedMigrations: ["s"] }), { server: ["a"], base: ["s"] });
  // With server storage an absent list is none, and checked.
  assert.deepEqual(stepsOf({ storage: "server" }), { server: [], base: [] });
  assert.deepEqual(stepsOf({ migrations: ["a"], sharedMigrations: ["ignored"] }), { server: null, base: ["a"] });
  // One database without `migrations` runs and checks nothing (EventStores.migrate); an explicit [] is checked.
  assert.deepEqual(stepsOf({ storage: "bot" }), { server: null, base: null });
  assert.deepEqual(stepsOf({}), { server: null, base: null });
  assert.deepEqual(stepsOf({ migrations: [] }), { server: null, base: [] });
});

test("a version without the live version's steps is refused, in words camel-builder can act on (trade-core)", () => {
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server" }),
    `This version drops database steps your servers already ran (12 from v5). ${KEEP}`);
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server", migrations: [] }),
    `This version drops database steps your servers already ran (12 from v5). ${KEEP}`);
});

test("a partial drop says how many of them went", () => {
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server", migrations: STEPS.slice(0, 10) }),
    `This version drops database steps your servers already ran (2 of 12 from v5). ${KEEP}`);
});

test("a changed step names the first one changed, and a whitespace-only change is a change", () => {
  const changed = STEPS.map((step, i) => i === 2 ? step.replace("items", "things") : step);
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server", migrations: changed }),
    `This version changes database steps your servers already ran (step 3 of 12 from v5). ${KEEP}`);
  const spaced = STEPS.map((step, i) => i === 2 ? `${step} ` : step);
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server", migrations: spaced }),
    `This version changes database steps your servers already ran (step 3 of 12 from v5). ${KEEP}`);
  // Changed and longer is still a change; changed and shorter names the change, not the drop.
  assert.match(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server", migrations: [...changed, "create table more (id integer)"] })!, /changes .* \(step 3 of 12 from v5\)/);
  assert.match(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server", migrations: changed.slice(0, 5) })!, /changes .* \(step 3 of 12 from v5\)/);
  // Reordered.
  assert.match(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server", migrations: [STEPS[1]!, STEPS[0]!, ...STEPS.slice(2)] })!, /\(step 1 of 12 from v5\)/);
});

test("adding steps after the live ones, or keeping them as they are, is fine", () => {
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server", migrations: [...STEPS, "create table more (id integer)"] }), null);
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: STEPS }), { storage: "server", migrations: [...STEPS] }), null);
  assert.equal(migrationStepsProblem(live({ migrations: STEPS }), { migrations: [...STEPS, "create table more (id integer)"] }), null);
});

test("nothing live, or a live version without steps, never refuses", () => {
  assert.equal(migrationStepsProblem(null, { storage: "server" }), null);
  assert.equal(migrationStepsProblem(live({ storage: "server" }), { storage: "server", migrations: ["create table anything (id integer)"] }), null);
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: [], sharedMigrations: [] }), { storage: "server" }), null);
  assert.equal(migrationStepsProblem(live({}), {}), null);
});

test("one database: removing the migrations key isn't refused (its events check nothing), an explicit [] is", () => {
  const ran = STEPS.slice(0, 2);
  assert.equal(migrationStepsProblem(live({ migrations: ran }), {}), null);
  assert.equal(migrationStepsProblem(live({ storage: "bot", migrations: ran }), { storage: "bot" }), null);
  assert.equal(migrationStepsProblem(live({ storage: "bot", migrations: ran }), { storage: "bot", migrations: [] }),
    `This version drops database steps your bot already ran (2 from v5). ${KEEP}`);
  assert.equal(migrationStepsProblem(live({ migrations: ran }), { migrations: ran.slice(0, 1) }),
    `This version drops database steps your bot already ran (1 of 2 from v5). ${KEEP}`);
});

test("sharedMigrations are checked with server storage, and the subject is what is published", () => {
  const shared = ["create table config (key text primary key)", "create table bans (id text primary key)"];
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: STEPS, sharedMigrations: shared }), { storage: "server", migrations: STEPS, sharedMigrations: shared.slice(0, 1) }),
    "This version drops shared database steps your bot already ran (1 of 2 from v5). Keep them first in manifest.sharedMigrations, the same text and order, and add new ones after them. Version 5 has them.");
  assert.equal(migrationStepsProblem(live({ storage: "server", migrations: STEPS, sharedMigrations: shared }), { storage: "server", migrations: STEPS, sharedMigrations: [...shared, "x"] }), null);
  // Both lists wrong: both said, server first.
  const both = migrationStepsProblem(live({ storage: "server", migrations: STEPS, sharedMigrations: shared }), { storage: "server" }, "Version 3")!;
  assert.equal(both, `Version 3 drops database steps your servers already ran (12 from v5). ${KEEP} `
    + "Version 3 drops shared database steps your bot already ran (2 from v5). Keep them first in manifest.sharedMigrations, the same text and order, and add new ones after them. Version 5 has them.");
});

test("a bot moving from one database to server storage keeps its old migrations first in sharedMigrations", () => {
  const old = live({ migrations: STEPS.slice(0, 2) });
  // Keeping them as `migrations` runs them on each server's new database, not the old one: refused, naming the right field.
  assert.equal(migrationStepsProblem(old, { storage: "server", migrations: STEPS.slice(0, 2) }),
    "This version drops database steps your bot already ran (2 from v5). Keep them first in manifest.sharedMigrations, the same text and order, and add new ones after them. Version 5 has them.");
  assert.equal(migrationStepsProblem(old, { storage: "server", sharedMigrations: STEPS.slice(0, 2), migrations: ["create table per_server (id integer)"] }), null);
  // Without server storage the one database's words are used.
  assert.equal(migrationStepsProblem(old, { migrations: STEPS.slice(0, 1) }),
    `This version drops database steps your bot already ran (1 of 2 from v5). ${KEEP}`);
});

test("restorePlan picks the longest list the live list starts, from the newest version with it", () => {
  const versions = [
    { version: 1, manifest: { storage: "server" as const, migrations: STEPS.slice(0, 3) } },
    { version: 2, manifest: { storage: "server" as const, migrations: STEPS.slice(0, 10) } },
    { version: 4, manifest: { storage: "server" as const, migrations: STEPS } },
    { version: 5, manifest: { storage: "server" as const, migrations: STEPS } },
    { version: 6, manifest: { storage: "server" as const } },
    { version: 7, manifest: { storage: "server" as const } },
  ];
  const plan = restorePlan(live({ storage: "server" }, 7), versions);
  assert.deepEqual(plan, { status: "restore", live: 7, restores: [{ role: "server", field: "migrations", live: 0, steps: STEPS, from: 5 }] });

  // The live list keeps some: the rest go after them.
  const partial = restorePlan(live({ storage: "server", migrations: STEPS.slice(0, 3) }, 7), versions);
  assert.deepEqual(partial, { status: "restore", live: 7, restores: [{ role: "server", field: "migrations", live: 3, steps: STEPS, from: 5 }] });
});

test("restorePlan refuses when two longer lists differ after the live one", () => {
  const plan = restorePlan(live({ storage: "server" }, 7), [
    { version: 5, manifest: { storage: "server", migrations: ["a", "b", "c"] } },
    { version: 6, manifest: { storage: "server", migrations: ["a", "b", "d"] } },
    { version: 7, manifest: { storage: "server" } },
  ]);
  assert.deepEqual(plan, { status: "conflict", live: 7,
    reason: "v6 and v5 have different migrations after the live version's 0 (step 3 differs). A person decides which steps the databases ran." });
  // A shorter list that isn't the start of the longest conflicts too.
  const shorter = restorePlan(live({ storage: "server" }, 7), [
    { version: 4, manifest: { storage: "server", migrations: ["a", "x"] } },
    { version: 5, manifest: { storage: "server", migrations: ["a", "b", "c"] } },
  ]);
  assert.equal(shorter.status, "conflict");
  assert.match((shorter as { reason: string }).reason, /^v5 and v4 .* \(step 2 differs\)/);
});

test("restorePlan leaves out lists that conflict with the live one, and says nothing when none is longer", () => {
  const plan = restorePlan(live({ storage: "server", migrations: ["a", "b"] }, 7), [
    { version: 3, manifest: { storage: "server", migrations: ["a", "c", "d", "e"] } },
    { version: 4, manifest: { storage: "server", migrations: ["a", "b", "e"] } },
    { version: 7, manifest: { storage: "server", migrations: ["a", "b"] } },
  ]);
  assert.deepEqual(plan, { status: "restore", live: 7, restores: [{ role: "server", field: "migrations", live: 2, steps: ["a", "b", "e"], from: 4 }] });

  assert.deepEqual(restorePlan(live({ storage: "server", migrations: ["a", "b"] }, 7), [
    { version: 3, manifest: { storage: "server", migrations: ["a", "c", "d"] } },
    { version: 4, manifest: { storage: "server", migrations: ["a"] } },
    { version: 7, manifest: { storage: "server", migrations: ["a", "b"] } },
  ]), { status: "nothing", live: 7, reason: "No other version has more database steps that start with v7's." });
});

test("restorePlan restores shared steps into sharedMigrations, and a one-database bot's into migrations (when it has the key)", () => {
  const shared = restorePlan(live({ storage: "server", migrations: ["a"] }, 3), [
    { version: 2, manifest: { storage: "server", migrations: ["a"], sharedMigrations: ["s1", "s2"] } },
  ]);
  assert.deepEqual(shared, { status: "restore", live: 3, restores: [{ role: "base", field: "sharedMigrations", live: 0, steps: ["s1", "s2"], from: 2 }] });
  const one = restorePlan(live({ migrations: [] }, 3), [{ version: 2, manifest: { migrations: ["a", "b"] } }]);
  assert.deepEqual(one, { status: "restore", live: 3, restores: [{ role: "base", field: "migrations", live: 0, steps: ["a", "b"], from: 2 }] });
  // A live one-database version without the key checks nothing, so nothing fails: nothing to put back.
  for (const manifest of [{}, { storage: "bot" as const }]) {
    assert.deepEqual(restorePlan(live(manifest, 3), [{ version: 2, manifest: { migrations: ["a", "b"] } }]),
      { status: "nothing", live: 3, reason: "No other version has more database steps that start with v3's." });
  }
});

const restores: StepsRestore[] = [
  { role: "server", field: "migrations", live: 0, steps: ["create table a (id integer)", "create table b (id integer)"], from: 5 },
  { role: "base", field: "sharedMigrations", live: 0, steps: ["create table s (id integer)"], from: 5 },
];

test("sharedSteps keeps each database's steps up to where the two versions differ, with the first one's storage", () => {
  assert.deepEqual(sharedSteps({ storage: "server", migrations: ["a", "bad"], sharedMigrations: ["s"] }, { storage: "server", migrations: ["a"] }),
    { storage: "server", migrations: ["a"], sharedMigrations: [] });
  assert.deepEqual(sharedSteps({ storage: "server", migrations: ["a2"] }, { storage: "server", migrations: ["a"] }), { storage: "server", migrations: [], sharedMigrations: [] });
  // An older one-database version's steps are the bot-wide database's.
  assert.deepEqual(sharedSteps({ storage: "server", sharedMigrations: ["a", "b"] }, { migrations: ["a"] }), { storage: "server", migrations: [], sharedMigrations: ["a"] });
  assert.deepEqual(sharedSteps({}, { migrations: ["a"] }), {});
});

test("restoredManifest is the live manifest with only the steps put back", () => {
  const manifest = { storage: "server" as const, commands: [{ name: "hello", description: "Say hello" }], migrations: [] as string[] };
  const restored = restoredManifest(manifest, restores);
  assert.deepEqual(restored, { ...manifest, migrations: restores[0]!.steps, sharedMigrations: restores[1]!.steps });
  assert.deepEqual(manifest.migrations, [], "the live manifest is not changed");
  assert.notEqual(restored.migrations, restores[0]!.steps, "a copy of the steps");
});

test("restoreEdit appends one block per restored field, keeps the source above it, and puts the steps first", async () => {
  const source = 'export const manifest: { storage: "server"; migrations?: string[] } = { storage: "server", migrations: ["create table a (id integer)", "create table c (id integer)"] };\nexport default { async message() {} };\n\n\n';
  const edited = restoreEdit(source, restores, "2026-11-18");
  assert.ok(edited.startsWith(`${source.trimEnd()}\n\n// The camelBots team, 2026-11-18: `), edited);
  assert.equal(edited.match(/^\{$/gm)?.length, 2);
  assert.equal(edited.match(/Object\.assign\(manifest, \{ migrations: /g)?.length, 1);
  assert.equal(edited.match(/Object\.assign\(manifest, \{ sharedMigrations: /g)?.length, 1);
  assert.ok(edited.endsWith("}\n"));

  // Run: the steps that ran come first, then the code's own ones that aren't among them (one added after the live version).
  const js = stripTypeScriptTypes(edited);
  const { manifest } = await import(`data:text/javascript,${encodeURIComponent(js)}`) as { manifest: Record<string, unknown> };
  assert.deepEqual(manifest, {
    storage: "server",
    migrations: ["create table a (id integer)", "create table b (id integer)", "create table c (id integer)"],
    sharedMigrations: ["create table s (id integer)"],
  });
});

test("stepsFor keeps one database's list, with the storage, and leaves out the other's", () => {
  const both = { storage: "server" as const, migrations: ["a"], sharedMigrations: ["s"] };
  assert.deepEqual(stepsFor(both, "server"), { storage: "server", migrations: ["a"] });
  assert.deepEqual(stepsFor(both, "base"), { storage: "server", sharedMigrations: ["s"] });
  assert.deepEqual(stepsOf(stepsFor(both, "server")), { server: ["a"], base: [] });
  assert.deepEqual(stepsOf(stepsFor(both, "base")), { server: [], base: ["s"] });
  // One database is the bot-wide one: it runs `migrations`, and no server database has steps.
  assert.deepEqual(stepsFor({ migrations: ["a"], sharedMigrations: ["ignored"] }, "base"), { migrations: ["a"] });
  assert.deepEqual(stepsFor({ storage: "bot", migrations: ["a"] }, "server"), { storage: "bot" });
  assert.deepEqual(stepsFor({ storage: "server" }, "server"), { storage: "server" });
  // Another version's list in its place, with this one's storage.
  assert.deepEqual(stepsFor(both, "server", ["b"]), { storage: "server", migrations: ["b"] });
  assert.deepEqual(stepsFor(both, "base", []), { storage: "server", sharedMigrations: [] });
  assert.deepEqual(stepsFor({ storage: "bot" }, "server", ["b"]), { storage: "bot" });
});
