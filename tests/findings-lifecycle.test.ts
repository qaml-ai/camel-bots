import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";
import { digest, findingWorsened, reconcile, type Finding } from "../src/ops/watcher.ts";
import * as Q from "../src/ops/queries.ts";
import { opsTools } from "../src/ops/mcp.ts";

const { pool } = await testDatabase();
const db = pool();
await db.query("insert into users (id, name) values ('owner', 'Owner')");
await db.query("insert into discord_bots (bot, name, manifest) values ('bot', 'bot', '{}')");
await db.query("insert into app_bots (bot, owner) values ('bot', 'owner')");
await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status)
  values ('app', 'owner', 'discord-bot', 'App', 'public', 'sealed-test-placeholder', 'needs_token')`);
beforeEach(async () => {
  await db.query("delete from ops_findings; delete from owner_notices; delete from app_incidents; delete from permission_notices; delete from builder_app_news");
});
const finding = (check: string, detail: Record<string, unknown> = {}): Finding => ({
  key: `${check}:test`, check, severity: "warn", summary: `${check} needs attention`, detail: { bot: "bot", ...detail },
});
const state = async (key: string) => (await db.query("select * from ops_findings where key = $1 order by id desc limit 1", [key])).rows[0];
const age = async () => db.query("update ops_findings set opened_at = now() - interval '73 hours'");

test("only successful app notices hand off a current incident; waiting stays listable and resolves", async () => {
  const f = finding("app_status", { app: "app", status: "needs_token" });
  await reconcile(db, [f]);
  const { rows: [incident] } = await db.query(`insert into app_incidents (app, owner, bot, reason, since)
    values ('app', 'owner', 'bot', 'needs_token', now()) returning id`);
  for (const result of ["failed", "unreachable", "skipped"]) {
    await db.query("insert into owner_notices (incident, user_id, app, kind, channel, result) values ($1, 'owner', 'app', 'offline', 'dm', $2)", [incident.id, result]);
    await reconcile(db, [f]);
    assert.equal((await state(f.key)).state, "open");
  }
  await age();
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open", "a check with a notice does not time out after 72 hours");
  await db.query("insert into owner_notices (incident, user_id, app, kind, channel, result) values ($1, 'owner', 'app', 'offline', 'email', 'sent')", [incident.id]);
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "waiting_on_owner");
  assert.equal((await Q.health(db)).openFindings, 0);
  assert.deepEqual(await Q.findings(db), []);
  assert.equal((await Q.findings(db, 7, undefined, true))[0].state, "waiting_on_owner");
  const tool = opsTools(db, []).find(t => t.name === "findings")!;
  assert.deepEqual((await tool.run(tool.input.parse({}))).rows, []);
  assert.equal(((await tool.run(tool.input.parse({ include_waiting: true }))).rows as Array<{ state: string }>)[0].state, "waiting_on_owner");
  assert.doesNotMatch((await digest(db)).text, /app_status needs attention/);
  await reconcile(db, [], 0);
  assert.equal((await state(f.key)).state, "resolved");
  assert.ok((await state(f.key)).resolved_at);
});

test("builder app news counts, but an old token generation does not", async () => {
  const f = finding("app_status", { app: "app", status: "needs_token" });
  const { rows: [app] } = await db.query("select token_generation from discord_apps where application_id = 'app'");
  await db.query("insert into builder_app_news (owner, key) values ('owner', 'needs_token:app:old')");
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open");
  await db.query("insert into builder_app_news (owner, key) values ('owner', $1)", [`needs_token:app:${app.token_generation}`]);
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "waiting_on_owner");
});

test("checks without notices age into waiting, measured worsening reopens once against the saved baseline", async () => {
  const f = finding("bot_failures", { events: 100, failed: 40 });
  await reconcile(db, [f]);
  await age();
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "waiting_on_owner");
  await reconcile(db, [{ ...f, detail: { events: 100, failed: 45 } }]);
  assert.equal((await state(f.key)).state, "waiting_on_owner");
  assert.equal((await reconcile(db, [{ ...f, detail: { events: 100, failed: 51 } }])).opened.length, 1);
  assert.equal((await state(f.key)).state, "open");
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open", "the age clock restarts on worsening");
  assert.equal((await db.query("select count(*)::int as n from ops_findings")).rows[0].n, 1);
  await reconcile(db, [{ ...f, class: "platform_fault" }]);
  await age();
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open");
  assert.equal((await state(f.key)).class, "platform_fault");
});

test("permissions wait only for delivered notices covering the affected channels; a new channel reopens", async () => {
  const f = finding("hidden_channels", { channels: ["one"] });
  await db.query("insert into permission_notices (bot, user_id, channels, permission, via, result) values ('bot', 'owner', '{other}', 'View Channel', 'dm', 'sent')");
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open");
  await db.query("insert into permission_notices (bot, user_id, channels, permission, via, result) values ('bot', 'owner', '{one}', 'View Channel', 'email', 'sent')");
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "waiting_on_owner");
  const worse = { ...f, detail: { bot: "bot", channels: ["one", "two"] } };
  await reconcile(db, [worse]);
  assert.equal((await state(f.key)).state, "open");
  await reconcile(db, [worse]);
  assert.equal((await state(f.key)).state, "open", "the previous notice cannot hide new work");
});

test("silent bots resolve as abandoned, do not churn, and can open again after activity", async () => {
  const f = finding("silent_bot", { serverActive: true, ownerActive: true, lastEventAt: new Date(Date.now() - 80 * 3600_000).toISOString() });
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open", "owner activity preserves an active-server finding");
  const quiet = { ...f, detail: { ...f.detail, serverActive: false } };
  await reconcile(db, [quiet]);
  assert.equal((await state(f.key)).state, "abandoned");
  assert.ok((await state(f.key)).resolved_at);
  await reconcile(db, [quiet]);
  assert.equal((await db.query("select count(*)::int as n from ops_findings")).rows[0].n, 1);
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open", "an active server and active owner can reopen after abandonment");
  await reconcile(db, [quiet]);
  assert.equal((await state(f.key)).state, "abandoned", "the earlier abandoned history does not block a later resolution");
  const active = { ...f, detail: { ...f.detail, lastEventAt: new Date(Date.now() - 8 * 3600_000).toISOString() } };
  await reconcile(db, [active]);
  assert.equal((await state(f.key)).state, "open");
  await reconcile(db, [{ ...active, detail: { ...active.detail, serverActive: false } }]);
  assert.equal((await state(f.key)).state, "abandoned");
  await db.query("delete from ops_findings");
  await reconcile(db, [{ ...f, detail: { ...f.detail, ownerActive: false } }]);
  assert.equal((await state(f.key)).state, "abandoned", "72 hours silent without owner activity, even in active servers");
});

test("platform faults never wait or abandon; escalation and check worsening rules are explicit", async () => {
  const f = { ...finding("silent_bot", { serverActive: false }), class: "platform_fault" as const };
  await reconcile(db, [f]);
  await age();
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open");
  assert.equal(findingWorsened(finding("missing_permissions", { channels: 2 }), { channels: 1 }), true);
  assert.equal(findingWorsened(finding("app_status", { status: "deleted" }), { status: "needs_token" }), false);
  assert.equal(findingWorsened(finding("bot_failures", { events: 0, failed: 0 }), { events: 10, failed: 5 }), false);
});


test("migration preserves open and resolved history and the unique unresolved key", async () => {
  const old = (await testDatabase({ upTo: "107_dm_counts.sql" })).pool();
  await old.query(`insert into ops_findings (key, "check", severity, class, summary, resolved_at) values
    ('old-open', 'app_status', 'warn', 'user_fault', 'open', null),
    ('old-resolved', 'app_status', 'warn', 'user_fault', 'resolved', now())`);
  await migrate(old);
  assert.deepEqual((await old.query("select key, state from ops_findings order by key")).rows,
    [{ key: "old-open", state: "open" }, { key: "old-resolved", state: "resolved" }]);
  await old.query("update ops_findings set state = 'waiting_on_owner' where key = 'old-open'");
  await assert.rejects(old.query(`insert into ops_findings (key, "check", severity, class, summary)
    values ('old-open', 'app_status', 'warn', 'user_fault', 'duplicate')`), /duplicate key/);
});


test("a waiting finding escalates to a platform fault without being handed back", async () => {
  const f = finding("bot_failures", { events: 20, failed: 10 });
  await reconcile(db, [f]);
  await age();
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "waiting_on_owner");
  await reconcile(db, [{ ...f, class: "platform_fault" }]);
  assert.equal((await state(f.key)).state, "open");
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open");
});


test("a previous hidden-channel notice cannot hide a fresh incident in the same channel", async () => {
  await db.query(`insert into permission_notices (bot, user_id, channels, permission, via, result, at)
    values ('bot', 'owner', '{one}', 'View Channel', 'email', 'sent', now() - interval '2 days')`);
  await db.query(`insert into builder_app_news (owner, key, at)
    values ('owner', 'hidden:bot:one:old', now() - interval '2 days')`);
  const f = finding("hidden_channels", { channels: ["one"], since: new Date(Date.now() - 3600_000).toISOString() });
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "open");
  await db.query("insert into builder_app_news (owner, key) values ('owner', 'hidden:bot:one:new')");
  await reconcile(db, [f]);
  assert.equal((await state(f.key)).state, "waiting_on_owner");
});
