// Release the approved immutable snapshot, even when a newer save arrives while its files are loading.
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { Agents } from "@camelai/run";
import { Bots, sourceHash, TEMPLATE, type BotsDeps } from "../src/api/bots.ts";
import { Drafts } from "../src/api/drafts.ts";
import { ApiError } from "../src/api/http.ts";
import { Versions } from "../src/app/versions.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { builds } from "../src/runtime/build.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built";
const pool = new V8Exec({ prespawn: 0 });
after(async () => { pool.close(); await builds.close(); });
const bot = "approved-release-bot", owner = "approved-release-owner";

async function fixture(t: TestContext) {
  const db = (await testDatabase()).pool();
  const camel = await fakeCamelRun();
  t.after(() => camel.close());
  await db.query("insert into users(id,name) values($1,'Owner')", [owner]);
  await db.query("insert into discord_bots(bot,name) values($1,'approved-release')", [bot]);
  await db.query("insert into app_bots(bot,owner) values($1,$2)", [bot, owner]);
  const drafts = new Drafts(db, new Agents({ apiKey: camel.apiKey, url: camel.url, fetch: camel.fetch }).runtime, id => `bot-${id}`);
  const versions = new Versions(db);
  const bots = new Bots({
    db, drafts, versions, pool, admin: {} as BotsDeps["admin"], dispatcher: {} as BotsDeps["dispatcher"], rest: {} as BotsDeps["rest"],
    release: async (id, version) => { await versions.release(id, version); },
  });
  const volume = await drafts.volume(bot);
  const save = async (files: Record<string, string>) => {
    const snapshot = camel.snapshot(volume.id, files);
    const seq = await drafts.restore(bot, snapshot);
    assert.equal((await bots.saveDraft(bot, files, { id: snapshot, seq })).saved, true);
    return { hash: sourceHash(files), snapshot };
  };
  return { db, bots, drafts, versions, save };
}

test("a concurrent save cannot replace the approved snapshot's released bytes", { skip, timeout: 120_000 }, async t => {
  const f = await fixture(t);
  const approvedFiles = { "bot.ts": TEMPLATE.replace("Hello,", "APPROVED_MARKER,") };
  const newerFiles = { "bot.ts": TEMPLATE.replace("Hello,", "UNAPPROVED_MARKER,") };
  const approved = await f.save(approvedFiles);
  const original = f.drafts.snapshotFiles.bind(f.drafts);
  let entered!: () => void, resume!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const continued = new Promise<void>(resolve => { resume = resolve; });
  f.drafts.snapshotFiles = async (volume, snapshot) => {
    assert.equal(snapshot, approved.snapshot);
    entered();
    await continued;
    return original(volume, snapshot);
  };
  const publishing = f.bots.release(bot, undefined, owner, undefined, undefined, approved);
  await reading;
  const newer = await f.save(newerFiles);
  resume();
  const released = await publishing;
  f.drafts.snapshotFiles = original;
  const live = await f.versions.released(bot);
  assert.equal(live?.version, released.version);
  assert.match(live!.script, /APPROVED_MARKER/);
  assert.doesNotMatch(live!.script, /UNAPPROVED_MARKER/);
  assert.deepEqual(await f.drafts.version(bot, released.version), approvedFiles);
  const row = (await f.db.query("select snapshot,source_hash from bot_versions where bot=$1 and version=$2", [bot, released.version])).rows[0];
  assert.deepEqual(row, { snapshot: approved.snapshot, source_hash: approved.hash });
  assert.deepEqual(await f.drafts.saved(bot), { files: newerFiles, snapshot: newer.snapshot });
});

test("a changed approval hash or snapshot is rejected before reading files or creating a version", { skip }, async t => {
  const f = await fixture(t);
  const approved = await f.save({ "bot.ts": TEMPLATE });
  f.drafts.snapshotFiles = async () => { assert.fail("rejected approval must not read source files"); };
  for (const stale of [{ ...approved, hash: "stale-hash" }, { ...approved, snapshot: "stale-snapshot" }]) {
    await assert.rejects(f.bots.release(bot, undefined, owner, undefined, undefined, stale),
      (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === "saved_changed");
  }
  assert.equal((await f.db.query("select count(*)::int as n from bot_versions where bot=$1", [bot])).rows[0].n, 0);
  assert.equal(await f.versions.released(bot), null);
});
