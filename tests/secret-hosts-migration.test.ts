import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventSecrets } from "../src/runtime/secrets.ts";
import { testDatabase } from "./storage-helpers.ts";

test("secret body migration preserves every legacy fetch policy, including platform keys", async () => {
  const { pool } = await testDatabase({ upTo: "000" });
  const db = pool();
  await db.query("create table bot_secrets (name text primary key, hosts text[])");
  const names = ["TWITCH_CLIENT_SECRET", "KICK_CLIENT_SECRET", "GITHUB_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET", "ROBLOX_GAME_SECRET", "ROBLOX_API_KEY", "ERLC_SERVER_KEY"];
  for (const name of names) await db.query("insert into bot_secrets (name) values ($1)", [name]);
  await db.query("insert into bot_secrets values ('BOUND', '{api.example.com}')");
  await db.query(readFileSync(new URL("../migrations/202611090011_add_secret_body_policy.sql", import.meta.url), "utf8"));
  for (const name of names) {
    const { rows: [row] } = await db.query("select hosts, in_body from bot_secrets where name = $1", [name]);
    assert.equal(row.hosts, null, name);
    assert.equal(row.in_body, true, name);
    const event = new EventSecrets({ names: async () => [name], values: async () => ({}), load: async () => ({ [name]: { value: "legacy-value", hosts: row.hosts, inBody: row.in_body, shared: false } }) });
    const standIn = (await event.load())[name]!;
    const filled = await event.fill({ url: `https://apis.roblox.com/token?key=${standIn}`, headers: { authorization: standIn }, body: `client_secret=${standIn}` });
    assert.equal(filled.body, "client_secret=legacy-value", name);
    assert.equal(filled.headers!.authorization, "legacy-value", name);
    assert.equal(filled.url, "https://apis.roblox.com/token?key=legacy-value", name);
  }
  await db.query("insert into bot_secrets (name) values ('NEW_SECRET')");
  const { rows } = await db.query("select name, hosts, in_body from bot_secrets where name in ('BOUND', 'NEW_SECRET') order by name");
  assert.deepEqual(rows, [{ name: "BOUND", hosts: ["api.example.com"], in_body: false }, { name: "NEW_SECRET", hosts: null, in_body: false }]);
});
