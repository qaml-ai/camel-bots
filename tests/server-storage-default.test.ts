import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Bots, TEMPLATE, TEMPLATE_HASH, LEGACY_TEMPLATE_HASH, type BotsDeps } from "../src/api/bots.ts";
import { Versions } from "../src/app/versions.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { builds } from "../src/runtime/build.ts";
import { isStarter } from "../src/templates/draft.ts";
import { testDatabase } from "./storage-helpers.ts";

const pool = new LocalWorkerdExec();
after(async () => { pool.close(); await builds.close(); });
const old = TEMPLATE.replace('  storage: "server",\n', "");

test("both starter generations remain recognizable", () => {
  assert.notEqual(TEMPLATE_HASH, LEGACY_TEMPLATE_HASH);
  assert.equal(isStarter({ "bot.ts": TEMPLATE }, TEMPLATE), true);
  assert.equal(isStarter({ "bot.ts": old }, TEMPLATE), true);
  assert.equal(isStarter({ "bot.ts": old + "\n// customized" }, TEMPLATE), false);
});

test("server storage survives saves and published history while legacy bots remain editable", { timeout: 120_000 }, async () => {
  const db = (await testDatabase()).pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  for (const bot of ["new", "legacy", "released"]) {
    await db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
    await db.query("insert into app_bots (bot, owner, server_storage_required) values ($1, 'owner', $2)", [bot, bot === "new"]);
  }
  const versions = new Versions(db);
  const bots = new Bots({ db, pool, versions } as unknown as BotsDeps);
  const files = { "bot.ts": old };
  assert.equal((await bots.bundle("legacy", files)).ok, true);
  assert.equal((await bots.bundle("new", { "bot.ts": TEMPLATE })).ok, true);
  const refused = await bots.bundle("new", files);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.problems[0]!.message, /Keep each server/);
  await assert.rejects(bots.saveDraft("new", files, { id: "bad", seq: 1 }), /Keep each server/);
  assert.equal((await db.query("select saved_snapshot from app_bots where bot = 'new'")).rows[0].saved_snapshot, null);

  // Adopting the mode is sticky even before a first release.
  await bots.saveDraft("legacy", { "bot.ts": TEMPLATE }, { id: "good", seq: 1 });
  await assert.rejects(bots.saveDraft("legacy", files, { id: "bad", seq: 2 }), /Keep each server/);
  assert.equal((await db.query("select saved_snapshot from app_bots where bot = 'legacy'")).rows[0].saved_snapshot, "good");

  // Existing releases protect bots created before the new persistent marker existed.
  await versions.create("released", "", { storage: "server" });
  assert.equal((await bots.bundle("released", files)).ok, false);
});
