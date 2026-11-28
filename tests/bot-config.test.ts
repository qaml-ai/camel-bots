import { ConfigSchemaSchema } from "../src/runtime/config-schema.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { BotConfig, configGuild, configGuilds, configGuildsAmong, testSettings, testSettingsHash, type ConfigActor } from "../src/app/bot-config.ts";
import { BotManifestSchema } from "../src/runtime/bundle.ts";
import { canonicalTimeZone, COMMON_TIME_ZONES, configValueProblem, configVisible, formatDuration, parseDuration, resolveConfig, resolveConfigLayers, sameConfigValue, type ConfigSchema, type ConfigValues } from "../src/shared/bot-config.ts";
import { testDatabase } from "./storage-helpers.ts";

const OWNER = { kind: "camel", id: "owner", rights: "owner" } as const;

const schema: ConfigSchema = {
  enabled: { type: "boolean", label: "Enabled", default: true },
  greeting: { type: "text", label: "Greeting", default: "hello", multiline: true, showIf: { key: "enabled", equals: true } },
  count: { type: "number", label: "Count", default: 2, min: 1, max: 10 },
  tone: { type: "select", label: "Tone", default: "warm", choices: [{ label: "Warm", value: "warm" }, { label: "Cool", value: "cool" }] },
};

test("single and selected installations equal configGuilds filtered, for shared and own apps", async () => {
  const { pool } = await testDatabase(), db = pool();
  const guilds = Array.from({ length: 30 }, (_, i) => String(100000000000000001n + BigInt(i)));
  const absent = "100000000000000099", app = "500000000000000001";
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status)
    values ($1, 'owner', '600000000000000001', 'Own app', 'test-key', 'test-token', 'ready')`, [app]);
  await db.query("insert into discord_bots (bot, name, app) values ('shared', 'Shared bot', null), ('own', 'Own bot', $1)", [app]);
  for (const [i, guild] of guilds.entries()) {
    await db.query("insert into discord_bindings (bot, guild) values ('shared', $1), ('own', $1)", [guild]);
    // Include missing presence rows, departed apps, and equal names in each app's own installation data.
    if (i % 3 !== 2) await db.query("insert into discord_guilds (guild, name, installed) values ($1, $2, $3)", [guild, `Shared ${i % 4}`, i % 3 === 0]);
    if (i % 3 !== 0) await db.query("insert into app_guilds (app, guild, name, installed) values ($1, $2, $3, $4)", [app, guild, `Own ${i % 4}`, i % 3 === 1]);
  }
  for (const bot of ["shared", "own", "missing"]) {
    const all = await configGuilds(db, bot);
    assert.equal(all.length, bot === "missing" ? 0 : 20);
    for (const guild of [...guilds, absent]) assert.deepEqual(await configGuild(db, bot, guild), all.find(entry => entry.id === guild) ?? null);
    for (const ids of [[], [absent], [guilds[0]], [guilds[7], guilds[2], guilds[7], absent, guilds[0]], [...guilds].reverse()]) {
      assert.deepEqual(await configGuildsAmong(db, bot, ids), all.filter(entry => ids.includes(entry.id)));
    }
  }
});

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
    { enabled: { ...schema.enabled, scope: "user" } },
    { enabled: { ...schema.enabled, scope: "bot" }, greeting: schema.greeting },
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

test("test settings offer only differing, valid bot-wide overrides and copy selected keys atomically", async () => {
  const { pool } = await testDatabase(), db = pool();
  const bot = "settings-offer";
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ($1, 'owner')", [bot]);
  const target: ConfigSchema = {
    greeting: schema.greeting, enabled: schema.enabled, count: schema.count, tone: schema.tone,
    channel: { type: "channel", label: "Channel", default: "" },
    untouched: { type: "text", label: "Untouched", default: "default" },
  };
  const test = {
    enabled: { type: "boolean", value: false }, greeting: { type: "text", value: "hello" },
    count: { type: "number", value: 11 }, tone: { type: "select", value: "cool" },
    channel: { type: "channel", value: "100000000000000001" }, removed: { type: "text", value: "old" },
  };
  const live = {
    greeting: { type: "text", value: "live" }, count: { type: "number", value: 3 },
    tone: test.tone, untouched: { type: "text", value: "keep" },
  };
  await db.query("insert into bot_config (bot, scope, overrides) values ($1, 'preview:1', $2), ($1, 'live', $3)", [bot, test, live]);
  await db.query("insert into bot_guild_config (bot, scope, guild, overrides) values ($1, 'preview:1', 'guild', $2)", [bot, { untouched: { type: "text", value: "per server" } }]);
  const declaration = { schema: target, version: "2" };
  const offer = await testSettings(db, bot, declaration);
  assert.deepEqual(offer, [
    { key: "greeting", field: target.greeting, value: "hello", live: "live" },
    { key: "enabled", field: target.enabled, value: false, live: true },
  ]);
  const settings = offer.map(({ key, value }) => ({ key, value }));
  const store = new BotConfig(db);
  const options = { bot, actor: OWNER, scope: "live", declaration: async () => ({ ...declaration, notify: true }) };
  for (const patch of [{ settings }, { keys: settings.map(setting => setting.key), hash: testSettingsHash(offer) }]) {
    await assert.rejects(store.update({ ...options, patch, guild: "guild" }), { status: 400, code: "invalid_request" });
    await assert.rejects(store.update({ ...options, patch, scope: "preview:1" }), { status: 400, code: "invalid_request" });
    await assert.rejects(store.update({ ...options, patch, actor: { kind: "discord", id: "manager", rights: "manager" } }), { status: 403, code: "not_allowed" });
  }
  const copied = await store.update({ ...options, patch: { settings: [settings[1]] } });
  assert.equal(copied.revision, 1);
  assert.deepEqual(copied.values, { greeting: "live", enabled: false, count: 3, tone: "cool", channel: "", untouched: "keep" });
  await assert.rejects(store.update({ ...options, patch: { settings } }), { status: 409, code: "config_conflict" });
  assert.deepEqual((await db.query("select changed_keys, schema_version from bot_config_audit where bot=$1", [bot])).rows,
    [{ changed_keys: ["enabled"], schema_version: "2" }]);
  const { rows: [queued] } = await db.query("select events from event_inbox where key=$1", [`config:${bot}:live:bot:1`]);
  assert.deepEqual(queued.events[0].changedKeys, ["enabled"]);
  // The old generation's rows can still exist while resetPreview cleans up.
  await db.query("update app_bots set preview_generation = 2 where bot = $1", [bot]);
  assert.deepEqual(await testSettings(db, bot, declaration), []);
});

test("a test settings copy over 32 KiB keeps the live overrides, revision, audit and notifications intact", async () => {
  const { pool } = await testDatabase(), db = pool(), bot = "large-copy";
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ($1, 'owner')", [bot]);
  const fields: ConfigSchema = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map(key => [key, { type: "text", label: key, default: "" }]));
  const live = Object.fromEntries(["a", "b", "c", "d"].map(key => [key, { type: "text", value: "a".repeat(8000) }]));
  const preview = { e: { type: "text", value: "small" }, f: { type: "text", value: "f".repeat(1000) } };
  await db.query("insert into bot_config (bot, scope, overrides, revision) values ($1, 'live', $2, 3), ($1, 'preview:1', $3, 1)", [bot, live, preview]);
  const declared = { schema: fields, version: "1", notify: true };
  const settings = (await testSettings(db, bot, declared)).map(({ key, value }) => ({ key, value }));
  assert.deepEqual(settings.map(setting => setting.key), ["e", "f"]);
  await assert.rejects(new BotConfig(db).update({ bot, actor: OWNER, scope: "live", patch: { settings }, declaration: async () => declared }), /32 KiB/);
  assert.deepEqual((await db.query("select revision, overrides from bot_config where bot = $1 and scope = 'live'", [bot])).rows, [{ revision: 3, overrides: live }]);
  assert.equal((await db.query("select 1 from bot_config_audit where bot = $1", [bot])).rowCount, 0);
  assert.equal((await db.query("select 1 from event_inbox")).rowCount, 0);
});

test("settings writes are atomic, audited, isolated from previews, and conflict on stale revisions or schema", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner'), ('other', 'Other')");
  await db.query("insert into app_bots (bot, owner) values ('config-bot', 'owner')");
  const store = new BotConfig(db);
  const declaration = async () => ({ schema, version: "1", notify: true });
  const update = (values: Record<string, any>, revision = 0, actor = "owner", scope = "live", schemaVersion = "1") => store.update({
    bot: "config-bot", actor: { ...OWNER, id: actor }, scope, declaration, patch: { values, revision, schemaVersion },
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
  assert.deepEqual([audit.actor, audit.actor_kind, audit.actor_rights], ["owner", "camel", "owner"]);
  assert.equal(audit.old_values.count, 2);
  assert.equal(audit.new_values.count, saved.values.count);
  const { rows: [notification] } = await db.query("select * from event_inbox");
  assert.equal(notification.session, null);
  assert.deepEqual(notification.events[0].newValues, saved.values);
  assert.deepEqual(notification.events[0].changedKeys, ["count"]);
  assert.deepEqual(notification.events[0].user, { id: "owner", name: "" }, "an owner's save keeps the released user shape");
  assert.deepEqual(notification.events[0].actor, OWNER);
  await update({ count: null }, 1);
  assert.equal((await store.snapshot("config-bot", "live", schema)).count, 2);
  await store.update({ bot: "config-bot", actor: OWNER, scope: "preview:1", declaration: async () => ({ schema, version: "draft", notify: false }), patch: { values: { greeting: "preview" }, revision: 0, schemaVersion: "draft" } });
  assert.equal((await store.snapshot("config-bot", "preview:1", schema)).greeting, "preview");
  assert.equal((await store.snapshot("config-bot", "live", schema)).greeting, "hello");
  assert.equal((await store.snapshot("config-bot", "preview:2", schema)).greeting, "hello");
  assert.equal((await db.query("select count(*)::int as n from event_inbox")).rows[0].n, 0,
    "the revert collapsed the queued change, and preview adds no live notification");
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

test("server settings layer over existing bot defaults, retain explicit inheritance choices, and notify in their own scope", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('guild-config', 'owner')");
  const fields: ConfigSchema = {
    greeting: { type: "text", label: "Greeting", default: "hello", scope: "guild" },
    ownerNote: { type: "text", label: "Owner note", default: "private", scope: "bot" },
  };
  // A row written by #664 stays the bot-wide fallback, without a data backfill or resetting its revision.
  await db.query(`insert into bot_config (bot, scope, overrides, revision) values ('guild-config', 'live', $1, 4)`,
    [JSON.stringify({ greeting: { type: "text", value: "legacy" }, ownerNote: { type: "text", value: "owner value" } })]);
  const store = new BotConfig(db);
  const one = "100000000000000001", two = "100000000000000002", three = "100000000000000003";
  await db.query("insert into discord_bots (bot, name) values ('guild-config', 'guild-config')");
  for (const guild of [one, two, three]) {
    await db.query("insert into discord_bindings (guild, bot) values ($1, 'guild-config')", [guild]);
    await db.query("insert into discord_guilds (guild, name, installed) values ($1, $1, true)", [guild]);
  }
  const read = (guild?: string, environment = "live") => store.read("guild-config", environment, fields, "1", guild);
  const write = (values: Record<string, string | null>, revision: number, guild?: string, baseRevision?: number, environment = "live") => store.update({
    bot: "guild-config", actor: OWNER, scope: environment, guild,
    declaration: async () => ({ schema: fields, version: "1", notify: environment === "live" }),
    patch: { values, revision, schemaVersion: "1", ...(baseRevision === undefined ? {} : { baseRevision }) },
  });
  assert.equal((await read()).revision, 4);
  assert.equal((await read(one)).values.greeting, "legacy");
  assert.equal((await read(one)).baseRevision, 4);
  assert.deepEqual(Object.keys((await read(one)).schema), ["greeting"]);
  await assert.rejects(write({ ownerNote: "wrong scope" }, 0, one, 4), /scope|option|server/i);
  await assert.rejects(write({ greeting: "missing base" }, 0, one), /revision/i);
  await write({ greeting: "one" }, 0, one, 4);
  await write({ greeting: "two" }, 0, two, 4);
  for (const [guild, greeting] of [[one, "one"], [two, "two"], [three, "legacy"]]) {
    assert.deepEqual(await store.snapshot("guild-config", "live", fields, guild), { greeting, ownerNote: "owner value" });
  }
  assert.deepEqual(await store.snapshot("guild-config", "live", fields), { greeting: "legacy", ownerNote: "owner value" }, "DM/global context gets defaults");
  await db.query("update discord_guilds set installed=false where guild=$1", [one]);
  assert.equal((await store.snapshot("guild-config", "live", fields, one, true)).greeting, "legacy", "a departed app stops applying the retained override");
  await db.query("update discord_guilds set installed=true where guild=$1", [one]);
  await db.query("delete from discord_bindings where bot='guild-config' and guild=$1", [two]);
  assert.equal((await store.snapshot("guild-config", "live", fields, two, true)).greeting, "legacy", "an unbound server stops applying the retained override");
  await db.query("insert into discord_bindings (guild, bot) values ($1, 'guild-config')", [two]);
  assert.equal((await store.snapshot("guild-config", "live", fields, two, true)).greeting, "two", "binding the server again restores its override");
  const { rows: notifications } = await db.query("select key, events from event_inbox order by key");
  assert.equal(new Set(notifications.map(row => row.key)).size, 2, "guild revisions cannot share an inbox key");
  assert.deepEqual(notifications.map(row => {
    const event = row.events[0];
    return [event.guild, event.scope, event.baseRevision, event.revision, event.newValues.greeting, event.newValues.ownerNote];
  }).sort(), [[one, "guild", 4, 1, "one", "owner value"], [two, "guild", 4, 1, "two", "owner value"]]);
  const audit = (await db.query("select guild, base_revision, old_values, new_values from bot_guild_config_audit order by guild")).rows;
  assert.deepEqual(audit.map(row => [row.guild, row.base_revision, row.old_values.greeting, row.new_values.greeting]), [[one, 4, "legacy", "one"], [two, 4, "legacy", "two"]]);
  await assert.rejects(write({ greeting: "stale guild" }, 0, one, 4), /changed|conflict/i);
  await write({ greeting: "legacy" }, 1, one, 4);
  assert.equal((await read(one)).sources.greeting, "guild", "an equal value is still an override");
  await write({ greeting: "new base" }, 4);
  assert.equal((await read(one)).values.greeting, "legacy", "explicit equal override survives a changed default");
  assert.equal((await read(three)).values.greeting, "new base");
  await assert.rejects(write({ greeting: null }, 2, one, 4), /changed|conflict/i);
  await write({ greeting: null }, 2, one, 5);
  assert.deepEqual((await read(one)).overrides, {});
  assert.equal((await read(one)).sources.greeting, "bot");
  assert.equal((await read(one)).values.greeting, "new base");
  await store.update({ bot: "guild-config", actor: OWNER, scope: "live", guild: two,
    declaration: async () => ({ schema: fields, version: "1", notify: true }),
    patch: { values: {}, revision: 1, baseRevision: 5, schemaVersion: "1", resetAll: true } });
  assert.equal((await read(two)).values.greeting, "new base");
  assert.equal((await read()).values.greeting, "new base", "resetting one server retains bot defaults");
  await write({ greeting: "preview base" }, 0, undefined, undefined, "preview:1");
  await write({ greeting: "preview one" }, 0, one, 1, "preview:1");
  assert.equal((await read(one, "preview:1")).values.greeting, "preview one");
  assert.equal((await read(two, "preview:1")).values.greeting, "preview base");
  assert.equal((await read(one, "preview:2")).values.greeting, "hello");
  assert.equal((await read(one)).values.greeting, "new base");
  await db.query("delete from app_bots where bot='guild-config'");
  for (const table of ["bot_config", "bot_config_audit", "bot_guild_config", "bot_guild_config_audit"]) {
    assert.equal((await db.query(`select count(*)::int n from ${table} where bot='guild-config'`)).rows[0].n, 0, table);
  }
});

test("a field with no scope is a server setting, and only scope: \"bot\" refuses a server override", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('default-scope', 'owner')");
  const fields: ConfigSchema = {
    greeting: { type: "text", label: "Greeting", default: "hello" },
    ownerNote: { type: "text", label: "Owner note", default: "private", scope: "bot" },
  };
  const store = new BotConfig(db), guild = "100000000000000001";
  await db.query("insert into discord_bots (bot, name) values ('default-scope', 'default-scope')");
  await db.query("insert into discord_bindings (guild, bot) values ($1, 'default-scope')", [guild]);
  const declaration = async () => ({ schema: fields, version: "1", notify: false });
  const read = (server?: string) => store.read("default-scope", "live", fields, "1", server);
  assert.deepEqual(Object.keys((await read(guild)).schema), ["greeting"], "the server form shows a field with no scope");
  assert.equal((await read(guild)).values.greeting, "hello", "a server with no override inherits the owner's bot-wide value");
  const saved = await store.update({ bot: "default-scope", actor: OWNER, scope: "live", guild, declaration,
    patch: { values: { greeting: "server value" }, revision: 0, baseRevision: 0, schemaVersion: "1" } });
  assert.deepEqual([saved.overrides, saved.sources.greeting, saved.values.greeting], [{ greeting: "server value" }, "guild", "server value"]);
  assert.equal((await store.snapshot("default-scope", "live", fields)).greeting, "hello", "the bot-wide fallback is unchanged");
  await assert.rejects(store.update({ bot: "default-scope", actor: OWNER, scope: "live", guild, declaration,
    patch: { values: { ownerNote: "server note" }, revision: 1, baseRevision: 0, schemaVersion: "1" } }), /bot-wide/);
  await store.update({ bot: "default-scope", actor: OWNER, scope: "live", declaration,
    patch: { values: { greeting: "default", ownerNote: "owner" }, revision: 0, schemaVersion: "1" } });
  assert.equal((await read(guild)).values.greeting, "server value", "the owner-set bot-wide value is the fallback, not an override");
  assert.equal((await read(guild)).values.ownerNote, undefined, "a scope: \"bot\" field stays out of the server view");
  assert.deepEqual((await read()).values, { greeting: "default", ownerNote: "owner" }, "the owner's view still reads every field bot-wide");
});

test("the combined server snapshot stays bounded for both default and server edits, including later schema changes", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('bounded-config', 'owner')");
  const fields: ConfigSchema = Object.fromEntries(["a", "b", "c", "d", "e"].map(key => [key, { type: "text", label: key, default: "", scope: "guild" }]));
  const store = new BotConfig(db), guild = "100000000000000001";
  await db.query("insert into discord_bots (bot, name) values ('bounded-config', 'bounded-config')");
  await db.query("insert into discord_bindings (guild, bot) values ($1, 'bounded-config')", [guild]);
  const write = (values: ConfigValues, revision: number, server?: string, baseRevision?: number) => store.update({
    bot: "bounded-config", actor: OWNER, scope: "live", guild: server,
    declaration: async () => ({ schema: fields, version: "1", notify: false }),
    patch: { values, revision, schemaVersion: "1", ...(baseRevision === undefined ? {} : { baseRevision }) },
  });
  await write({ a: "a".repeat(8000), b: "b".repeat(8000), c: "c".repeat(8000) }, 0);
  await write({ d: "d".repeat(8000) }, 0, guild, 1);
  // A server's merge overflowing never refuses the owner's defaults (a manager of that server could block the owner):
  // the save stands, names the server, and reads of it fall back to what fits, so its events still run.
  const overflowed = await write({ e: "e".repeat(2000) }, 1);
  assert.deepEqual([overflowed.revision, overflowed.values.e, overflowed.overflowingGuilds], [2, "e".repeat(2000), [guild]]);
  assert.deepEqual((await store.read("bounded-config", "live", fields, "1")).overflowingGuilds, [], "a read names none");
  await assert.rejects(write({ e: "e".repeat(1000) }, 1, guild, 2), /32 KiB/i, "a guild edit must include the inherited bytes");
  const forEvents = await store.snapshot("bounded-config", "live", fields, guild);
  assert.equal(forEvents.d, "", "the server's own override is what falls back first");
  assert.equal(forEvents.e, "e".repeat(2000), "valid bot values are retained");
  assert.ok(Buffer.byteLength(JSON.stringify(forEvents)) <= 32 * 1024);
  assert.ok((await store.read("bounded-config", "live", fields, "1", guild)).resetKeys.includes("d"));
  const changed: ConfigSchema = { ...fields, e: { type: "text", label: "e", default: "e".repeat(1000), scope: "guild" } };
  const resolved = await store.read("bounded-config", "live", changed, "2", guild);
  assert.ok(Buffer.byteLength(JSON.stringify(await store.snapshot("bounded-config", "live", changed, guild))) <= 32 * 1024);
  assert.equal(resolved.values.d, "", "schema overflow falls back from the guild layer first");
  assert.ok(resolved.resetKeys.includes("d"));
  assert.equal(resolved.values.a, "a".repeat(8000), "valid bot values are retained when clearing the guild layer is enough");

  // An uninstalled server's old override is retained for a future reinstall, but cannot prevent editing active
  // bot defaults after the schema grows. A later reinstall must resolve that retained value within the bound.
  await db.query("delete from discord_bindings where bot='bounded-config' and guild=$1", [guild]);
  const updated = await store.update({ bot: "bounded-config", actor: OWNER, scope: "live",
    declaration: async () => ({ schema: changed, version: "2", notify: false }),
    patch: { values: { e: "e".repeat(8000) }, revision: 2, schemaVersion: "2" } });
  assert.deepEqual([updated.revision, updated.overflowingGuilds], [3, []], "no installed server constrains the defaults");
  assert.equal(updated.values.e, "e".repeat(8000));
  await db.query("insert into discord_bindings (guild, bot) values ($1, 'bounded-config')", [guild]);
  const reinstalled = await store.snapshot("bounded-config", "live", changed, guild, true);
  assert.equal(reinstalled.d, "");
  assert.equal(reinstalled.e, "e".repeat(8000));
  assert.ok(Buffer.byteLength(JSON.stringify(reinstalled)) <= 32 * 1024);

  // A later release can expand defaults after equal bot/guild overrides were saved. Falling through the guild
  // layer saves no bytes here, but it must still reach the bot layer and eventually the declaration default.
  const equal = JSON.stringify({ text4: { type: "text", value: "y".repeat(3000) } });
  await db.query("update bot_config set overrides=$2 where bot=$1", ["bounded-config", equal]);
  await db.query("update bot_guild_config set overrides=$2 where bot=$1", ["bounded-config", equal]);
  const expanded: ConfigSchema = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`text${i}`, {
    type: "text", label: "Text", default: i < 4 ? "x".repeat(8000) : "", scope: "guild",
  }]));
  const fallback = await store.read("bounded-config", "live", expanded, "3", guild);
  assert.equal(fallback.values.text4, "");
  assert.ok(fallback.resetKeys.includes("text4"));
  assert.ok(Buffer.byteLength(JSON.stringify(await store.snapshot("bounded-config", "live", expanded, guild))) <= 32 * 1024);
});

test("a manager actor writes only one live server's fields, and the installation is rechecked under the bot lock", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner'), ('manager', 'Manager')");
  await db.query("insert into app_bots (bot, owner) values ('managed', 'owner')");
  const fields: ConfigSchema = {
    greeting: { type: "text", label: "Greeting", default: "hello" },
    ownerNote: { type: "text", label: "Owner note", default: "private", scope: "bot" },
  };
  const store = new BotConfig(db), guild = "100000000000000001", other = "100000000000000002";
  await db.query("insert into discord_bots (bot, name) values ('managed', 'managed')");
  await db.query("insert into discord_bindings (guild, bot) values ($1, 'managed')", [guild]);
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'One', true), ($2, 'Two', true)", [guild, other]);
  const manager = { kind: "camel", id: "manager", rights: "manager" } as const;
  const declaration = async () => ({ schema: fields, version: "1", notify: true });
  const write = (values: Record<string, string | null>, server: string | undefined, scope = "live", revision = 0) => store.update({
    bot: "managed", actor: manager, scope, guild: server, declaration,
    patch: { values, revision, schemaVersion: "1", ...(server ? { baseRevision: 0 } : {}) },
  });
  await assert.rejects(write({ greeting: "defaults" }, undefined), (error: any) => error.status === 403, "never bot defaults");
  await assert.rejects(write({ greeting: "preview" }, guild, "preview:1"), (error: any) => error.status === 403, "never previews");
  await assert.rejects(write({ ownerNote: "x" }, guild), (error: any) => error.status === 400 && /bot-wide/.test(error.message), "never a bot-only field");
  await assert.rejects(write({ greeting: "elsewhere" }, other), (error: any) => error.status === 404, "never a server the bot isn't in");
  await assert.rejects(store.update({ bot: "managed", actor: { ...OWNER, id: "manager" }, scope: "live", declaration, patch: { values: { greeting: "x" }, revision: 0, schemaVersion: "1" } }),
    /No such bot/, "an owner actor is rechecked against the bot's owner under the lock");
  const saved = await write({ greeting: "server" }, guild);
  assert.equal(saved.values.greeting, "server");
  assert.equal(saved.values.ownerNote, undefined);
  const { rows: [audit] } = await db.query("select actor, actor_kind, actor_rights from bot_guild_config_audit where bot='managed'");
  assert.deepEqual(audit, { actor: "manager", actor_kind: "camel", actor_rights: "manager" });
  const { rows: [notification] } = await db.query("select events from event_inbox");
  assert.deepEqual([notification.events[0].user, notification.events[0].actor], [{ id: "manager", name: "" }, manager]);
  // The bot leaves the server after the caller's check and before the write: the lock-time recheck refuses it.
  await db.query("update discord_guilds set installed=false where guild=$1", [guild]);
  await assert.rejects(write({ greeting: "too late" }, guild, "live", 1), (error: any) => error.status === 404);
  assert.equal((await db.query("select count(*)::int n from bot_guild_config_audit where bot='managed'")).rows[0].n, 1);
});

test("configChanged notifications still waiting merge into one, are left alone once claimed, and go when reverted", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner'), ('manager', 'Manager')");
  await db.query("insert into app_bots (bot, owner) values ('queued', 'owner')");
  const fields: ConfigSchema = { greeting: { type: "text", label: "Greeting", default: "hello" }, count: { type: "number", label: "Count", default: 1 } };
  const store = new BotConfig(db), guild = "100000000000000001";
  await db.query("insert into discord_bots (bot, name) values ('queued', 'queued')");
  await db.query("insert into discord_bindings (guild, bot) values ($1, 'queued')", [guild]);
  const declaration = async () => ({ schema: fields, version: "1", notify: true });
  const manager: ConfigActor = { kind: "camel", id: "manager", rights: "manager" };
  // A manager flipping fields in one server: one queued notification while no node has taken it.
  const save = (values: Record<string, string | number | null>, revision: number) => store.update({
    bot: "queued", actor: manager, scope: "live", guild, declaration,
    patch: { values, revision, baseRevision: 0, schemaVersion: "1" },
  });
  const waiting = async () => (await db.query("select key, events from event_inbox order by created_at, key")).rows;

  await save({ greeting: "first" }, 0);
  await save({ count: 7 }, 1);
  let rows = await waiting();
  assert.equal(rows.length, 1, "a second save before delivery replaces the waiting event, not adds one");
  assert.equal(rows[0].key, `config:queued:live:${guild}:1`, "the waiting row keeps the key it was written under");
  assert.deepEqual([rows[0].events[0].oldValues, rows[0].events[0].newValues], [{ greeting: "hello", count: 1 }, { greeting: "first", count: 7 }]);
  assert.deepEqual([rows[0].events[0].revision, [...rows[0].events[0].changedKeys].sort()], [2, ["count", "greeting"]]);
  assert.deepEqual(rows[0].events[0].actor, manager, "the latest save's actor");

  // A node claimed it (its sweep set node and session): the next save is its own event, as today.
  await db.query("update event_inbox set node = 'node-a', session = 'session-a'");
  await save({ greeting: "second" }, 2);
  rows = await waiting();
  assert.deepEqual(rows.map(row => row.key), [`config:queued:live:${guild}:1`, `config:queued:live:${guild}:3`]);
  assert.deepEqual([rows[1].events[0].oldValues.greeting, rows[1].events[0].newValues.greeting, rows[1].events[0].changedKeys], ["first", "second", ["greeting"]]);

  // A save that puts the value back leaves nothing to run: the waiting row goes, and no new one is written.
  await db.query("delete from event_inbox");
  await save({ greeting: "third" }, 3);
  assert.equal((await waiting()).length, 1);
  await save({ greeting: "second" }, 4);
  assert.equal((await waiting()).length, 0, "a reverted change queues nothing");
  assert.deepEqual(await store.snapshot("queued", "live", fields, guild), { greeting: "second", count: 7 });
});

test("a manager's size check counts server fields only, so bot-only values can't be measured through a refusal", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner'), ('manager', 'Manager')");
  await db.query("insert into app_bots (bot, owner) values ('measured', 'owner')");
  const fields: ConfigSchema = {
    ...Object.fromEntries([1, 2, 3, 4, 5].map(n => [`server${n}`, { type: "text", label: `Server ${n}`, default: "" }])),
    ...Object.fromEntries([1, 2, 3, 4].map(n => [`note${n}`, { type: "text", label: `Note ${n}`, default: "", scope: "bot" }])),
  };
  const store = new BotConfig(db), guild = "100000000000000001";
  await db.query("insert into discord_bots (bot, name) values ('measured', 'measured')");
  await db.query("insert into discord_bindings (guild, bot) values ($1, 'measured')", [guild]);
  const declaration = async () => ({ schema: fields, version: "1", notify: false });
  const manager = { kind: "camel", id: "manager", rights: "manager" } as const;
  const save = (values: Record<string, string | null>, actor: typeof OWNER | typeof manager, server?: string, revision = 0, baseRevision = 0) => store.update({
    bot: "measured", actor, scope: "live", guild: server, declaration,
    patch: { values, revision, schemaVersion: "1", ...(server ? { baseRevision } : {}) },
  });
  // Bot-only values the owner set fill most of the 32 KiB; a server value then passes it with them.
  await save({ note1: "1".repeat(8000), note2: "2".repeat(8000), note3: "3".repeat(8000), note4: "4".repeat(8000) }, OWNER);
  const value = "g".repeat(3000);
  await assert.rejects(save({ server1: value }, OWNER, guild, 0, 1), /32 KiB/i, "the owner's check counts every value");
  const saved = await save({ server1: value }, manager, guild, 0, 1);
  assert.deepEqual([saved.revision, saved.resetKeys], [1, ["server1"]], "the manager's save stands though the merged snapshot still doesn't fit");
  const { rows: [stored] } = await db.query("select overrides from bot_guild_config where bot = 'measured' and guild = $1", [guild]);
  assert.equal(stored.overrides.server1.value, value, "the server value is saved");
  const merged = await store.snapshot("measured", "live", fields, guild);
  assert.equal(merged.server1, "", "the merge that doesn't fit falls back, as reads always have");
  assert.ok(Buffer.byteLength(JSON.stringify(merged)) <= 32 * 1024);
  // Server fields alone passing the bound is still refused: the check is smaller, not absent.
  const largest = Object.fromEntries([1, 2, 3, 4, 5].map(n => [`server${n}`, "s".repeat(8000)]));
  await assert.rejects(save(largest, manager, guild, 1, 1), /32 KiB/i, "server fields alone can pass the bound");
});

// Discord pickers, durations and time zones (docs/design/bot-config.md, "Guild pickers"; the template core's settings kinds).
const pickers: ConfigSchema = {
  logChannel: { type: "channel", label: "Log channel", default: "", channelTypes: ["text", "announcement"], empty: "No log" },
  watched: { type: "channels", label: "Watched", default: [], max: 3 },
  staff: { type: "role", label: "Staff", default: "" },
  pinged: { type: "roles", label: "Pinged", default: [] },
  cooldown: { type: "duration", label: "Cooldown", default: 600_000, min: 1_000, max: 86_400_000 },
  zone: { type: "timezone", label: "Time zone", default: "UTC" },
  motto: { type: "text", label: "Motto", default: "hi", max: 10 },
};
const C1 = "300000000000000001", C2 = "300000000000000002", C3 = "300000000000000003", R1 = "400000000000000001";

test("picker, duration and time zone kinds validate their declarations and values", () => {
  assert.deepEqual(ConfigSchemaSchema.parse(pickers), pickers);
  for (const [why, invalid] of [
    ["a bot-wide channel", { c: { type: "channel", label: "C", default: "", scope: "bot" } }],
    ["a bot-wide channels", { c: { type: "channels", label: "C", default: [], scope: "bot" } }],
    ["a bot-wide role", { c: { type: "role", label: "C", default: "", scope: "bot" } }],
    ["a bot-wide roles", { c: { type: "roles", label: "C", default: [], scope: "bot" } }],
    ["no default", { c: { type: "channel", label: "C" } }],
    ["a preset channel id", { c: { type: "channel", label: "C", default: C1 } }],
    ["preset role ids", { c: { type: "roles", label: "C", default: [R1] } }],
    ["an unknown channel kind", { c: { type: "channel", label: "C", default: "", channelTypes: ["thread"] } }],
    ["no channel kinds", { c: { type: "channels", label: "C", default: [], channelTypes: [] } }],
    ["a repeated kind", { c: { type: "channel", label: "C", default: "", channelTypes: ["text", "text"] } }],
    ["a zero max", { c: { type: "roles", label: "C", default: [], max: 0 } }],
    ["a negative duration", { d: { type: "duration", label: "D", default: -1 } }],
    ["a fractional duration", { d: { type: "duration", label: "D", default: 1.5 } }],
    ["a duration out of range", { d: { type: "duration", label: "D", default: 10, min: 1_000 } }],
    ["an unknown zone", { z: { type: "timezone", label: "Z", default: "Mars/Olympus" } }],
    ["an offset as a zone", { z: { type: "timezone", label: "Z", default: "+05:00" } }],
    ["a zone not as Intl names it", { z: { type: "timezone", label: "Z", default: "europe/london" } }],
    ["a text default over its max", { t: { type: "text", label: "T", default: "x".repeat(11), max: 10 } }],
    ["showIf on an array option", { r: { type: "roles", label: "R", default: [] }, t: { type: "text", label: "T", default: "", showIf: { key: "r", equals: "" } } }],
  ] as const) assert.equal(ConfigSchemaSchema.safeParse(invalid).success, false, why);
  // showIf on a single picker compares its one value: "" is "none chosen".
  assert.equal(ConfigSchemaSchema.safeParse({ c: { type: "channel", label: "C", default: "" }, t: { type: "text", label: "T", default: "", showIf: { key: "c", equals: "" } } }).success, true);
  const problem = (key: keyof typeof pickers, value: unknown) => configValueProblem(pickers[key]!, value);
  assert.equal(problem("logChannel", C1), null);
  assert.equal(problem("logChannel", ""), null);
  assert.match(problem("logChannel", "#general")!, /id/);
  assert.match(problem("logChannel", [C1])!, /text/i);
  assert.equal(problem("watched", [C1, C2]), null);
  assert.equal(problem("watched", []), null);
  assert.match(problem("watched", [C1, C1])!, /once/);
  assert.match(problem("watched", [C1, C2, C3, "300000000000000004"])!, /at most 3/);
  assert.match(problem("watched", C1)!, /ids/);
  assert.match(problem("pinged", [1])!, /ids/);
  assert.equal(problem("cooldown", 5_000), null);
  assert.match(problem("cooldown", 500)!, /at least 1s/);
  assert.match(problem("cooldown", 2 * 86_400_000)!, /at most 1d/);
  assert.match(problem("cooldown", "10m")!, /duration/);
  assert.equal(problem("zone", "Europe/London"), null);
  assert.match(problem("zone", "Nowhere/City")!, /time zone/);
  assert.match(problem("motto", "x".repeat(11))!, /10 characters/);
  // What people type in the form.
  assert.deepEqual(["10m", "2h", "1d", "90s", "2h 30m", "1 week", "5", "soon", ""].map(parseDuration), [600_000, 7_200_000, 86_400_000, 90_000, 9_000_000, 604_800_000, 300_000, null, null]);
  assert.deepEqual([600_000, 9_000_000, 86_400_000, 0, 250].map(formatDuration), ["10m", "2h 30m", "1d", "0s", "250ms"]);
  assert.deepEqual(["europe/london", "utc", "GMT", "America/New_York", "+05:00", "Nowhere", "tokyo", "New York"].map(canonicalTimeZone), ["Europe/London", "UTC", "UTC", "America/New_York", null, null, "Asia/Tokyo", "America/New_York"]);
  for (const [zone] of COMMON_TIME_ZONES) assert.equal(canonicalTimeZone(zone), zone, zone);
});

test("array values resolve, fall back and count toward the size bound, and changedKeys compares them by value", async () => {
  // Arrays through resolution: a server's ids override, a retyped or invalid saved value falls back.
  const layered = resolveConfigLayers(pickers, {}, { watched: { type: "channels", value: [C1, C2] }, pinged: { type: "role", value: R1 }, staff: { type: "role", value: "nope" } });
  assert.deepEqual([layered.values.watched, layered.values.pinged, layered.values.staff], [[C1, C2], [], ""]);
  assert.deepEqual(layered.sources.watched, "guild");
  assert.deepEqual(layered.resetKeys.sort(), ["pinged", "staff"]);
  // A picker value stored bot-wide (an older binary, a hand edit) never applies: these hold one server's ids.
  const botWide = resolveConfigLayers(pickers, { logChannel: { type: "channel", value: C1 }, watched: { type: "channels", value: [] } });
  assert.deepEqual([botWide.values.logChannel, botWide.sources.logChannel, botWide.resetKeys], ["", "default", ["logChannel"]]);
  assert.equal(botWide.sources.watched, "bot", "an explicit none bot-wide is a valid value");
  // An array is bounded with the rest: the largest saved array falls back first.
  const many: ConfigSchema = { big: { type: "roles", label: "Big", default: [] }, small: { type: "roles", label: "Small", default: [] } };
  const ids = (n: number, base: number) => Array.from({ length: n }, (_, i) => String(BigInt("500000000000000000") + BigInt(base + i)));
  const bounded = resolveConfigLayers(many, {}, { big: { type: "roles", value: ids(1600, 0) }, small: { type: "roles", value: ids(2, 5000) } });
  assert.deepEqual([bounded.values.big, (bounded.values.small as string[]).length, bounded.resetKeys], [[], 2, ["big"]]);
  assert.equal(sameConfigValue([C1, C2], [C1, C2]), true);
  assert.equal(sameConfigValue([C1, C2], [C2, C1]), false);
  assert.equal(sameConfigValue([], ""), false);

  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ('picker-bot', 'owner')");
  await db.query("insert into discord_bots (bot, name) values ('picker-bot', 'picker-bot')");
  const G = "100000000000000001";
  await db.query("insert into discord_bindings (guild, bot) values ($1, 'picker-bot')", [G]);
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'G', true)", [G]);
  const store = new BotConfig(db);
  const write = (values: Record<string, unknown>, revision: number, guild?: string) => store.update({
    bot: "picker-bot", actor: OWNER, scope: "live", guild, declaration: async () => ({ schema: pickers, version: "1", notify: true }),
    patch: { values: values as Record<string, string>, revision, schemaVersion: "1", ...(guild ? { baseRevision: 0 } : {}) },
  });
  // Bot-wide: a picker can be explicitly none, never an id.
  await assert.rejects(write({ logChannel: C1 }, 0), /per server/);
  await assert.rejects(write({ watched: [C1] }, 0), /per server/);
  // A server: arrays save, an equal array changes nothing, and only a different one counts as a change.
  const saved = await write({ watched: [C1, C2], cooldown: 60_000, zone: "Asia/Tokyo" }, 0, G);
  assert.deepEqual([saved.values.watched, saved.overrides.watched, saved.revision], [[C1, C2], [C1, C2], 1]);
  assert.equal((await write({ watched: [C1, C2] }, 1, G)).revision, 1, "the same ids again is no change");
  await write({ watched: [C2, C1], staff: "" }, 1, G);
  await write({ watched: [] }, 2, G);
  const { rows: audits } = await db.query("select revision, changed_keys from bot_guild_config_audit where bot = 'picker-bot' order by revision");
  assert.deepEqual(audits.map(row => [row.revision, row.changed_keys]), [[1, ["watched", "cooldown", "zone"]], [2, ["watched"]], [3, ["watched"]]],
    "an explicit \"\" equal to the inherited none is an override but no change");
  const view = await store.read("picker-bot", "live", pickers, "1", G);
  assert.deepEqual([view.values.watched, view.sources.watched, view.overrides.staff], [[], "guild", ""], "[] is an explicit none, kept as an override");
  await write({ watched: null }, 3, G);
  assert.equal((await store.read("picker-bot", "live", pickers, "1", G)).sources.watched, "default", "null resets to the inherited value");
  // Waiting notifications merge by value too: back to the same ids is no change at all.
  await db.query("delete from event_inbox");
  await write({ pinged: [R1] }, 4, G);
  await write({ pinged: [] }, 5, G);
  assert.equal((await db.query("select count(*)::int n from event_inbox")).rows[0].n, 0, "a revert drops the waiting notification");
});
