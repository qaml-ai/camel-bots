import { ConfigSchemaSchema } from "../src/runtime/config-schema.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { BotConfig } from "../src/app/bot-config.ts";
import { BotManifestSchema } from "../src/runtime/bundle.ts";
import { configVisible, resolveConfig, type ConfigSchema } from "../src/shared/bot-config.ts";
import { testDatabase } from "./storage-helpers.ts";

const schema: ConfigSchema = {
  enabled: { type: "boolean", label: "Enabled", default: true },
  greeting: { type: "text", label: "Greeting", default: "hello", multiline: true, showIf: { key: "enabled", equals: true } },
  count: { type: "number", label: "Count", default: 2, min: 1, max: 10 },
  tone: { type: "select", label: "Tone", default: "warm", choices: [{ label: "Warm", value: "warm" }, { label: "Cool", value: "cool" }] },
};

test("manifest configuration validates defaults, choices, dependencies and transport bounds", () => {
  assert.deepEqual(BotManifestSchema.parse({ config: schema }).config, schema);
  for (const invalid of [
    { count: { ...schema.count, default: "2" } },
    { count: { ...schema.count, default: 11 } },
    { count: { ...schema.count, min: 3, max: 1 } },
    { count: { ...schema.count, default: Infinity } },
    { tone: { ...schema.tone, default: "absent" } },
    { tone: { ...schema.tone, choices: [{ label: "A", value: "warm" }, { label: "B", value: "warm" }] } },
    { enabled: { ...schema.enabled, showIf: { key: "enabled", equals: true } } },
    { enabled: { ...schema.enabled, showIf: { key: "missing", equals: true } } },
    { enabled: { ...schema.enabled, showIf: { key: "constructor", equals: "x" } } },
    { enabled: { ...schema.enabled, showIf: { key: "toString", equals: "x" } } },
    { enabled: { ...schema.enabled, showIf: { key: "greeting", equals: true } }, greeting: schema.greeting },
    { enabled: { ...schema.enabled, showIf: { key: "greeting", equals: "hello" } }, greeting: schema.greeting },
    { key: { type: "secret", label: "Key", default: "x" } },
    { text: { type: "text", label: "Text", default: "x".repeat(8001) } },
  ]) assert.equal(ConfigSchemaSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
  const large = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`text${i}`, { type: "text", label: "Text", description: "x".repeat(1000), default: "" }]));
  assert.equal(ConfigSchemaSchema.safeParse(large).success, false);
  assert.equal(configVisible(schema.greeting!, { enabled: false }), false);
  assert.equal(configVisible(schema.greeting!, { enabled: true }), true);
});

test("schema evolution preserves compatible values and uses defaults for invalid or retyped ones", () => {
  const values = resolveConfig(schema, {
    enabled: { type: "boolean", value: false }, greeting: { type: "number", value: 20 },
    count: { type: "number", value: 200 }, removed: { type: "text", value: "old" },
  });
  assert.deepEqual(values, { values: { enabled: false, greeting: "hello", count: 2, tone: "warm" }, resetKeys: ["greeting", "count"] });
  assert.equal(configVisible(schema.greeting!, values.values), false);
  assert.equal(values.values.greeting, "hello", "hidden values remain readable");
});

test("settings writes are atomic, audited, isolated from previews, and conflict on stale revisions or schema", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner'), ('other', 'Other')");
  await db.query("insert into app_bots (bot, owner) values ('config-bot', 'owner')");
  const store = new BotConfig(db);
  const declaration = async () => ({ schema, version: "1", notify: true });
  const update = (values: Record<string, any>, revision = 0, actor = "owner", scope = "live", schemaVersion = "1") => store.update({
    bot: "config-bot", actor, scope, declaration, patch: { values, revision, schemaVersion },
  });
  assert.deepEqual((await store.read("config-bot", "live", schema, "1")).values, resolveConfig(schema).values);
  for (const values of [{ count: 0 }, { count: "3" }, { enabled: "true" }, { tone: "other" }, { unknown: true }, { greeting: "x".repeat(8001) }]) {
    await assert.rejects(update(values));
  }
  assert.equal((await db.query("select count(*)::int as n from bot_config_audit")).rows[0].n, 0);
  await assert.rejects(update({ enabled: false }, 0, "other"), /No such bot/);
  await assert.rejects(update({ enabled: false }, 0, "owner", "live", "old"), /code changed/);
  const results = await Promise.allSettled([update({ count: 3 }), update({ count: 4 })]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1, "one writer wins");
  assert.equal(results.filter(result => result.status === "rejected").length, 1);
  const saved = await store.read("config-bot", "live", schema, "1");
  assert.equal(saved.revision, 1);
  const { rows: [audit] } = await db.query("select * from bot_config_audit");
  assert.equal(audit.actor, "owner");
  assert.equal(audit.old_values.count, 2);
  assert.equal(audit.new_values.count, saved.values.count);
  const { rows: [notification] } = await db.query("select * from event_inbox");
  assert.equal(notification.session, null);
  assert.deepEqual(notification.events[0].newValues, saved.values);
  assert.deepEqual(notification.events[0].changedKeys, ["count"]);
  assert.equal(notification.events[0].user.id, "owner");
  await update({ count: null }, 1);
  assert.equal((await store.snapshot("config-bot", "live", schema)).count, 2);
  await store.update({ bot: "config-bot", actor: "owner", scope: "preview:1", declaration: async () => ({ schema, version: "draft", notify: false }), patch: { values: { greeting: "preview" }, revision: 0, schemaVersion: "draft" } });
  assert.equal((await store.snapshot("config-bot", "preview:1", schema)).greeting, "preview");
  assert.equal((await store.snapshot("config-bot", "live", schema)).greeting, "hello");
  assert.equal((await store.snapshot("config-bot", "preview:2", schema)).greeting, "hello");
  assert.equal((await db.query("select count(*)::int as n from event_inbox")).rows[0].n, 2, "preview adds no live notification");
  await db.query("delete from app_bots where bot='config-bot'");
  assert.equal((await db.query("select count(*)::int as n from bot_config_audit")).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int as n from bot_config")).rows[0].n, 0);
});

test("new defaults cannot push a runtime snapshot past its transport budget", () => {
  const expanded: ConfigSchema = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`text${i}`, { type: "text", label: "Text", default: i < 4 ? "x".repeat(8000) : "" }]));
  assert.equal(ConfigSchemaSchema.safeParse(expanded).success, true);
  const resolved = resolveConfig(expanded, { text4: { type: "text", value: "y".repeat(3000) } });
  assert.equal(resolved.values.text4, "");
  assert.deepEqual(resolved.resetKeys, ["text4"]);
  assert.ok(Buffer.byteLength(JSON.stringify(resolved.values)) <= 32 * 1024);
});
