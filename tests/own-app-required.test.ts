import { test } from "node:test";
import assert from "node:assert/strict";
import { assertOwnAppConnected, requiresOwnApp } from "../src/app/own-app-required.ts";
import { testDatabase } from "./storage-helpers.ts";

test("own-app requirement survives releases and disconnection, without changing legacy bots", async () => {
  const db = (await testDatabase()).pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  for (const bot of ["new", "legacy"]) {
    await db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
    await db.query("insert into app_bots (bot, owner, own_app_required) values ($1, 'owner', $2)", [bot, bot === "new"]);
  }
  assert.equal(await requiresOwnApp(db, "new"), true);
  assert.equal(await requiresOwnApp(db, "legacy"), false);
  await assertOwnAppConnected(db, "legacy");
  await assert.rejects(assertOwnAppConnected(db, "new"), { code: "own_app_required", status: 409 });
  // No released-version heuristic: old code is not permission to use shared credentials.
  await db.query("update discord_bots set manifest = '{}' where bot = 'new'");
  await assert.rejects(assertOwnAppConnected(db, "new"), { code: "own_app_required" });
});
