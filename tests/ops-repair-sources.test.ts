// Audited partial-patch operator repair: POST /ops/repair/sources (src/app/source-repair.ts, src/ops/api.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { BotManifest } from "../src/types.ts";
import { botHistory, recordChange } from "../src/api/bot-changes.ts";
import { MAX_SOURCE_PATCH_BYTES, MAX_SOURCE_PATCH_FILES, SourceRepair, validateSourcePatch, type SourceRepairDeps } from "../src/app/source-repair.ts";
import { opsHandler } from "../src/ops/api.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const { pool } = await testDatabase();
const db = pool();

const OWNER = "300000000000000081";
const BOT = "b0000000000000s1";
const UNRELEASED = "b0000000000000s2";
const TWIN_A = "b0000000000000s3";
const TWIN_B = "b0000000000000s4";

await db.query("insert into users (id, name) values ($1, 'Patch Owner')", [OWNER]);
for (const [bot, name] of [[BOT, "renderbot"], [UNRELEASED, "draftonly"], [TWIN_A, "dup"], [TWIN_B, "dup"]]) {
  await db.query("insert into discord_bots (bot, name) values ($1, $2)", [bot, name]);
  await db.query("insert into app_bots (bot, owner, saved_snapshot, saved_hash, saved_seq) values ($1, $2, $3, $4, 1)", [bot, OWNER, "commit_v3", "hash_v3"]);
}

const LIVE_MANIFEST: BotManifest = {
  commands: [{ name: "card", description: "Draw a card" }],
  storage: "server",
  migrations: ["create table if not exists cards (id integer primary key)"],
};

await db.query(
  `insert into bot_versions (bot, version, script, manifest, source_hash, commit_sha, snapshot)
   values ($1, 3, 'export default {}', $2::jsonb, 'hash_v3', 'commit_v3', 'commit_v3')`,
  [BOT, JSON.stringify(LIVE_MANIFEST)],
);
await db.query("insert into bot_releases (bot, version) values ($1, 3)", [BOT]);

const LARGE_DATA = "x".repeat(150_000);
const LIVE_FILES: Record<string, string> = {
  "bot.ts": "import { render } from './lib/render.ts'; export default { render };",
  "lib/render.ts": "// old software png encoder\nexport function render() { return 'old'; }",
  "lib/big-data.ts": `export const DATA = "${LARGE_DATA}";`,
  "lib/obsolete.ts": "export const unused = 1;",
};

const token = "ops-test-token-for-source-repair";

function makeHarness(overrides: {
  versionFiles?: Record<string, string> | null;
  savedFiles?: Record<string, string>;
  savedSnapshot?: string | null;
  savedCommit?: string | null;
  hasV2?: boolean;
  headCommit?: () => Promise<string | null>;
  unsaved?: boolean;
  checkResult?: { ok: boolean; manifest?: BotManifest; problems: Array<{ message: string }> };
  publishWarning?: string;
  onBeforeRestore?: () => Promise<void>;
} = {}) {
  let nextVersion = 4;
  let currentHead = overrides.savedCommit ?? "commit_v3";
  const checkedCalls: Array<{ bot: string; files: Record<string, string> }> = [];
  const releaseCalls: Array<{ bot: string; files: Record<string, string>; options: any }> = [];
  const restoreCalls: Array<{ bot: string; version: number; cleanResult: boolean }> = [];

  const deps: SourceRepairDeps = {
    db,
    bots: {
      async checkDraft(draft, bot) {
        checkedCalls.push({ bot, files: draft.files });
        return overrides.checkResult ?? { ok: true, manifest: structuredClone(LIVE_MANIFEST), problems: [] };
      },
      async releaseSources(bot, files, options) {
        releaseCalls.push({ bot, files, options });
        const manifest = overrides.checkResult?.manifest ?? structuredClone(LIVE_MANIFEST);
        options.checkManifest(manifest);
        const version = nextVersion++;
        const commit = `commit_v${version}`;
        await db.query(
          `insert into bot_versions (bot, version, script, manifest, source_hash, commit_sha, snapshot)
           values ($1, $2, 'export default {}', $3::jsonb, $4, $5, $5)
           on conflict (bot, version) do update set manifest = excluded.manifest, commit_sha = excluded.commit_sha`,
          [bot, version, JSON.stringify(manifest), `hash_v${version}`, commit],
        );
        await db.query("update bot_releases set version = $2 where bot = $1", [bot, version]);
        await recordChange(db, bot, null, options.change.kind, { version, ...options.change.detail });
        currentHead = commit;
        return { version, ...(overrides.publishWarning ? { publishWarning: overrides.publishWarning } : {}) };
      },
      async restoreReleased(bot, version, clean) {
        if (overrides.onBeforeRestore) await overrides.onBeforeRestore();
        const cleanResult = clean ? await clean() : true;
        restoreCalls.push({ bot, version, cleanResult });
        if (!cleanResult) return false;
        await db.query("update app_bots set saved_snapshot = $2, saved_hash = $3 where bot = $1", [bot, `commit_v${version}`, `hash_v${version}`]);
        return true;
      },
    },
    drafts: {
      hasV2: overrides.hasV2 ?? true,
      async version(_bot, _version) {
        return overrides.versionFiles === undefined ? { ...LIVE_FILES } : overrides.versionFiles;
      },
      async saved(_bot) {
        return {
          files: overrides.savedFiles ?? { ...LIVE_FILES },
          snapshot: overrides.savedSnapshot === undefined ? "commit_v3" : overrides.savedSnapshot,
          commit: overrides.savedCommit === undefined ? "commit_v3" : overrides.savedCommit,
        };
      },
      async headCommit() {
        return overrides.headCommit ? overrides.headCommit() : currentHead;
      },
      async unsaved() {
        return overrides.unsaved ?? false;
      },
    },
  };

  const sourceRepair = new SourceRepair(deps);
  const handle = opsHandler({ db, token: token, operator: tokenOperator(token), sourceRepair, node: "source-repair-test" });
  const call = (body: unknown, method = "POST", path = "repair/sources", handler = handle) =>
    handler(new Request(`https://bots.example/ops/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })).then(async response => ({ status: response!.status, body: await response!.json() }));

  return { sourceRepair, handle, call, checkedCalls, releaseCalls, restoreCalls };
}

async function resetBotToV3() {
  await db.query("update bot_releases set version = 3 where bot = $1", [BOT]);
  await db.query("delete from bot_versions where bot = $1 and version > 3", [BOT]);
  await db.query("update app_bots set saved_snapshot = 'commit_v3', saved_hash = 'hash_v3', saved_seq = 1 where bot = $1", [BOT]);
}

test("validateSourcePatch enforces relative paths, file count, size cap, and value types", () => {
  assert.equal(typeof validateSourcePatch(null), "string");
  assert.equal(typeof validateSourcePatch([]), "string");
  assert.equal(typeof validateSourcePatch({}), "string");
  assert.equal(typeof validateSourcePatch({ "../bot.ts": "x" }), "string");
  assert.equal(typeof validateSourcePatch({ "/bot.ts": "x" }), "string");
  assert.equal(typeof validateSourcePatch({ "lib\\a.ts": "x" }), "string");
  assert.equal(typeof validateSourcePatch({ "lib/a.exe": "x" }), "string");
  assert.equal(typeof validateSourcePatch({ "bot.ts": 123 }), "string");

  const tooMany = Object.fromEntries(Array.from({ length: MAX_SOURCE_PATCH_FILES + 1 }, (_, i) => [`lib/f${i}.ts`, "export const x = 1;"]));
  assert.equal(typeof validateSourcePatch(tooMany), "string");

  const tooBig = { "lib/huge.ts": "a".repeat(MAX_SOURCE_PATCH_BYTES + 1) };
  assert.equal(typeof validateSourcePatch(tooBig), "string");

  const valid = validateSourcePatch({ "lib/render.ts": "export const ok = true;", "lib/obsolete.ts": null });
  assert.deepEqual(valid, { "lib/render.ts": "export const ok = true;", "lib/obsolete.ts": null });
});

test("POST /ops/repair/sources validates inputs, auth, service availability, and live version conflicts", async () => {
  await resetBotToV3();
  const { call } = makeHarness();

  // 503 when sourceRepair is not wired
  const noService = await call({ bot: BOT, expectedVersion: 3, patch: { "lib/render.ts": "x" }, reason: "test" }, "POST", "repair/sources", opsHandler({ db, token: token, operator: tokenOperator(token) }));
  assert.equal(noService.status, 503);

  // 405 on GET
  assert.equal((await call(undefined, "GET")).status, 405);

  // 400 on bad payloads
  for (const bad of [
    {},
    { bot: BOT, expectedVersion: 0, patch: { "lib/render.ts": "x" }, reason: "ok" },
    { bot: BOT, expectedVersion: 3.5, patch: { "lib/render.ts": "x" }, reason: "ok" },
    { bot: BOT, expectedVersion: 3, patch: {}, reason: "ok" },
    { bot: BOT, expectedVersion: 3, patch: { "../evil.ts": "x" }, reason: "ok" },
    { bot: BOT, expectedVersion: 3, patch: { "lib/render.ts": "x" }, reason: "   " },
    { bot: BOT, expectedVersion: 3, patch: { "lib/render.ts": "x" }, reason: "r".repeat(1001) },
    { bot: BOT, expectedVersion: 3, patch: { "lib/render.ts": "x" }, reason: "ok", dryRun: "yes" },
    { bot: BOT, expectedVersion: 3, patch: { "lib/render.ts": "x" }, reason: "ok", syncDraft: "no" },
  ]) {
    assert.equal((await call(bad)).status, 400, JSON.stringify(bad));
  }

  // 404 unknown bot, 409 ambiguous name
  assert.equal((await call({ bot: "nonexistent", expectedVersion: 3, patch: { "lib/render.ts": "x" }, reason: "ok" })).status, 404);
  assert.equal((await call({ bot: "dup", expectedVersion: 3, patch: { "lib/render.ts": "x" }, reason: "ok" })).status, 409);

  // 409 not_live
  const notLive = await call({ bot: UNRELEASED, expectedVersion: 1, patch: { "lib/render.ts": "x" }, reason: "ok" });
  assert.equal(notLive.status, 409);
  assert.equal(notLive.body.code, "not_live");

  // 409 version_mismatch includes current live
  const mismatch = await call({ bot: BOT, expectedVersion: 2, patch: { "lib/render.ts": "x" }, reason: "ok" });
  assert.equal(mismatch.status, 409);
  assert.deepEqual([mismatch.body.ok, mismatch.body.code, mismatch.body.live], [false, "version_mismatch", 3]);

  // 409 source_unavailable when CamelFS version cannot be read
  const unavail = makeHarness({ versionFiles: null });
  const unavailRes = await unavail.call({ bot: BOT, expectedVersion: 3, patch: { "lib/render.ts": "x" }, reason: "ok" });
  assert.equal(unavailRes.status, 409);
  assert.equal(unavailRes.body.code, "source_unavailable");
});

test("POST /ops/repair/sources dryRun validates merged sources without mutating anything or recording ops_events", async () => {
  await resetBotToV3();
  const eventsBefore = Number((await db.query("select count(*) as n from ops_events where kind = 'sources_repaired'")).rows[0].n);
  const { call, checkedCalls, releaseCalls, restoreCalls } = makeHarness();

  const res = await call({
    bot: "@renderbot",
    expectedVersion: 3,
    patch: { "lib/render.ts": "export function render() { return 'svg'; }", "lib/obsolete.ts": null },
    reason: "migrate pure-js png to renderSvg",
    dryRun: true,
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    ok: true,
    status: "applicable",
    dryRun: true,
    bot: BOT,
    live: 3,
    patched: ["lib/obsolete.ts", "lib/render.ts"],
  });
  assert.equal(checkedCalls.length, 1);
  // Full live file > 128 KiB is preserved intact in merged sources; deleted file is absent.
  assert.equal(checkedCalls[0]!.files["lib/big-data.ts"], LIVE_FILES["lib/big-data.ts"]);
  assert.equal(checkedCalls[0]!.files["lib/render.ts"], "export function render() { return 'svg'; }");
  assert.equal("lib/obsolete.ts" in checkedCalls[0]!.files, false);
  assert.equal(releaseCalls.length, 0);
  assert.equal(restoreCalls.length, 0);
  const eventsAfter = Number((await db.query("select count(*) as n from ops_events where kind = 'sources_repaired'")).rows[0].n);
  assert.equal(eventsAfter, eventsBefore);
});

test("POST /ops/repair/sources refuses check failures, bot.ts deletion, and manifest drift", async () => {
  await resetBotToV3();

  // Removing bot.ts is refused
  const removeEntry = makeHarness();
  const entryRes = await removeEntry.call({
    bot: BOT,
    expectedVersion: 3,
    patch: { "bot.ts": null },
    reason: "bad patch",
    dryRun: false,
  });
  assert.equal(entryRes.status, 422);
  assert.equal(entryRes.body.ok, false);
  assert.equal(entryRes.body.status, "refused");
  assert.equal(removeEntry.releaseCalls.length, 0);

  // checkDraft failure is refused with problems
  const failingCheck = makeHarness({
    checkResult: { ok: false, problems: [{ message: "TS2304: Cannot find name 'foo'" }] },
  });
  const checkRes = await failingCheck.call({
    bot: BOT,
    expectedVersion: 3,
    patch: { "lib/render.ts": "export const x = foo;" },
    reason: "broken patch",
    dryRun: false,
  });
  assert.equal(checkRes.status, 422);
  assert.deepEqual(checkRes.body, {
    ok: false,
    status: "refused",
    bot: BOT,
    live: 3,
    reason: "The patched code failed checks: nothing was released.",
    problems: ["TS2304: Cannot find name 'foo'"],
  });
  assert.equal(failingCheck.releaseCalls.length, 0);

  // Manifest invariance refusal (e.g. commands or migrations changed)
  const manifestDrift = makeHarness({
    checkResult: {
      ok: true,
      manifest: {
        ...LIVE_MANIFEST,
        commands: [{ name: "card", description: "Draw a card" }, { name: "extra", description: "New" }],
        migrations: [...LIVE_MANIFEST.migrations!, "alter table cards add column rarity text"],
      },
      problems: [],
    },
  });
  const driftRes = await manifestDrift.call({
    bot: BOT,
    expectedVersion: 3,
    patch: { "lib/render.ts": "export const x = 2;" },
    reason: "should refuse manifest change",
    dryRun: false,
  });
  assert.equal(driftRes.status, 422);
  assert.equal(driftRes.body.ok, false);
  assert.equal(driftRes.body.status, "refused");
  assert.deepEqual(driftRes.body.differs, ["commands", "migrations"]);
  assert.equal(manifestDrift.releaseCalls.length, 0);
});

test("POST /ops/repair/sources applies patch, syncs clean draft, audits ops_events + bot_changes, and keeps owner history private", async () => {
  await resetBotToV3();
  const { call, releaseCalls, restoreCalls } = makeHarness();

  const res = await call({
    bot: BOT,
    expectedVersion: 3,
    patch: { "lib/render.ts": "export function render() { return 'svg'; }", "lib/obsolete.ts": null },
    reason: "migrate pure-js png to renderSvg",
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    ok: true,
    status: "repaired",
    bot: BOT,
    from: 3,
    version: 4,
    patched: ["lib/obsolete.ts", "lib/render.ts"],
    draftSynced: true,
  });

  assert.equal(releaseCalls.length, 1);
  assert.equal(releaseCalls[0]!.files["lib/big-data.ts"], LIVE_FILES["lib/big-data.ts"]);
  assert.equal("lib/obsolete.ts" in releaseCalls[0]!.files, false);
  assert.deepEqual(releaseCalls[0]!.options.removed, ["lib/obsolete.ts"]);
  assert.deepEqual(releaseCalls[0]!.options.change, {
    kind: "sources_repaired",
    detail: { byTeam: true, by: "operator", files: ["lib/obsolete.ts", "lib/render.ts"], reason: "migrate pure-js png to renderSvg" },
  });

  assert.equal(restoreCalls.length, 1);
  assert.deepEqual(restoreCalls[0], { bot: BOT, version: 4, cleanResult: true });

  const event = (await db.query("select subject, detail, node from ops_events where kind = 'sources_repaired' order by id desc limit 1")).rows[0];
  assert.deepEqual([event.subject, event.node, event.detail], [
    BOT,
    "source-repair-test",
    {
      by: "operator",
      via: "ops-api",
      reason: "migrate pure-js png to renderSvg",
      from: 3,
      version: 4,
      files: ["lib/obsolete.ts", "lib/render.ts"],
      draftSynced: true,
    },
  ]);

  // Owner's bot history shows version + byTeam, never the internal reason or operator name.
  const history = await botHistory(db, OWNER, { bot: BOT, owner: OWNER, role: "owner" });
  const item = history.items.find(entry => entry.kind === "sources_repaired");
  assert.ok(item);
  assert.deepEqual(item!.detail, { version: 4, byTeam: true });
});

test("POST /ops/repair/sources leaves dirty draft untouched and respects syncDraft: false and concurrent edits", async () => {
  await resetBotToV3();

  // Dirty saved draft: owner has unsaved edits in lib/render.ts
  const dirty = makeHarness({
    savedFiles: { ...LIVE_FILES, "lib/render.ts": "// owner WIP edits" },
  });
  const dirtyRes = await dirty.call({
    bot: BOT,
    expectedVersion: 3,
    patch: { "lib/render.ts": "export function render() { return 'svg'; }" },
    reason: "patch live without clobbering dirty draft",
  });
  assert.equal(dirtyRes.status, 200);
  assert.equal(dirtyRes.body.draftSynced, false);
  assert.equal(dirty.restoreCalls.length, 0);

  // syncDraft: false skips syncing even when draft is clean
  await resetBotToV3();
  const noSync = makeHarness();
  const noSyncRes = await noSync.call({
    bot: BOT,
    expectedVersion: 3,
    patch: { "lib/render.ts": "export function render() { return 'svg'; }" },
    reason: "explicitly skip draft sync",
    syncDraft: false,
  });
  assert.equal(noSyncRes.status, 200);
  assert.equal(noSyncRes.body.draftSynced, false);
  assert.equal(noSync.restoreCalls.length, 0);

  // Concurrent edit during releaseSources: stillClean returns false and draft is NOT overwritten
  await resetBotToV3();
  const concurrent = makeHarness({
    onBeforeRestore: async () => {
      await db.query("update app_bots set saved_hash = 'owner_concurrent_edit' where bot = $1", [BOT]);
    },
  });
  const concRes = await concurrent.call({
    bot: BOT,
    expectedVersion: 3,
    patch: { "lib/render.ts": "export function render() { return 'svg'; }" },
    reason: "race guard test",
  });
  assert.equal(concRes.status, 200);
  assert.equal(concRes.body.draftSynced, false);
  assert.equal(concurrent.restoreCalls.length, 1);
  assert.equal(concurrent.restoreCalls[0]!.cleanResult, false);
  const savedHash = (await db.query("select saved_hash from app_bots where bot = $1", [BOT])).rows[0].saved_hash;
  assert.equal(savedHash, "owner_concurrent_edit");
});
