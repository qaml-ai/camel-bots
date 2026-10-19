import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { opsTools } from "../src/ops/mcp.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const TEAM = "journey-team";
const PRIVATE = "PRIVATE-CLICK-AND-CLIENT-ID";
const actor = async (id: string, options: { internal?: boolean; analytics?: string; existing?: boolean; days?: number; pending?: boolean } = {}) => {
  const visitor = randomUUID(), account = randomUUID();
  await db.query("insert into users (id, name) values ($1, $1)", [id]);
  await db.query(`insert into bot_journey_visitors (visitor_id, analytics_consent, ads_consent, pending_touch, capture_quality, ga_client_id)
    values ($1, $2, 'granted', $3, $4, $5)`, [visitor, options.analytics ?? "granted", options.pending ? { campaign: { gclid: PRIVATE } } : null, options.pending ? "pending" : "complete", PRIVATE]);
  await db.query(`insert into bot_journey_accounts (user_id, account_ref, visitor_id, active_visitor_id, signup_at, first_touch, acquisition_known, analytics_consent, ads_consent, is_internal)
    values ($1, $2, $3, $3, now() - make_interval(days => $4), $5, $6, $7, 'granted', $8)`,
  [id, account, visitor, options.days ?? 0, options.existing ? null : { source: "google", medium: "organic", campaign: { gclid: PRIVATE } }, !options.existing, options.analytics ?? "granted", options.internal ?? false]);
  return { id, visitor, account };
};
const event = async (who: Awaited<ReturnType<typeof actor>>, name: string, state: "pending" | "acknowledged" | "withdrawn" = "pending") => {
  await db.query(`insert into bot_journey_events (event_id, user_id, visitor_id, name, payload, sent_at, withdrawn_at)
    values ($1, $2, $3, $4, $5, case when $6 = 'acknowledged' then now() end, case when $6 = 'withdrawn' then now() end)`,
  [randomUUID(), who.id, who.visitor, name, { analytics_consent: "granted", ads_consent: "granted", campaign: { gclid: PRIVATE }, ga_client_id: PRIVATE }, state]);
};
const one = await actor("journey-person", { pending: true });
const existing = await actor("journey-existing", { existing: true, days: 40 });
const denied = await actor("journey-denied", { analytics: "denied" });
const internal = await actor("journey-internal", { internal: true });
const team = await actor(TEAM);
await event(one, "bot_created");
await event(one, "bot_added_to_server", "acknowledged");
await event(existing, "bot_created", "withdrawn");
for (const who of [denied, internal, team]) await event(who, "bot_created");
await db.query("insert into bot_journey_events (event_id, name, visitor_id, payload) values ($1, 'bot_builder_arrived', $2, $3)", [randomUUID(), one.visitor, { handoff_id: PRIVATE }]);
const tool = (name: string, status?: { enabled: boolean; exportConfigured: boolean }) => opsTools(db, [TEAM], { journey: status }).find(entry => entry.name === name)!;

// Both tools must stay passive even when an export would withdraw a copy after a sales consent check.
const snapshot = async () => (await db.query("select jsonb_agg(to_jsonb(e) order by sequence) as events from bot_journey_events e")).rows[0].events;

test("journey health distinguishes waiting, acknowledged, withdrawn and local consent; no writes or identities", async () => {
  const before = await snapshot();
  const result = await tool("journey", { enabled: true, exportConfigured: true }).run({}) as any;
  assert.equal(result.summary.enabled, true);
  assert.equal(result.summary.export_configured, true);
  assert.equal(result.summary.accounts, 2);
  assert.equal(result.summary.acquisition_unavailable, 1);
  assert.equal(result.summary.pending_attribution, 1);
  assert.ok(result.summary.oldest_pending_attribution);
  const created = result.rows.find((row: any) => row.name === "bot_created");
  assert.deepEqual([created.recorded, created.pending, created.acknowledged, created.withdrawn, created.pending_local_consent], [3, 2, 0, 1, 1]);
  assert.equal(result.rows.find((row: any) => row.name === "bot_added_to_server").acknowledged, 1);
  assert.equal(result.rows.some((row: any) => row.name === "bot_builder_arrived"), false);
  const text = JSON.stringify(result);
  for (const value of [PRIVATE, one.id, one.account, one.visitor, existing.id, internal.id, TEAM]) assert.equal(text.includes(value), false, value);
  assert.deepEqual(await snapshot(), before);
  assert.equal(((await tool("journey").run({})) as any).summary.enabled, null);
  const off = await tool("journey", { enabled: false, exportConfigured: false }).run({}) as any;
  assert.equal(off.summary.enabled, false);
  assert.equal(off.rows.length, 2, "turning collection off does not erase history");
});

test("journey funnel includes legacy consent choices, excludes internal/team accounts, and keeps unavailable distinct", async () => {
  const before = await snapshot();
  const funnel = tool("journey_funnel");
  const recent = await funnel.run({ days: 30 }) as any;
  assert.equal(recent.truncated, false);
  assert.equal(recent.rows.length, 1);
  const row = recent.rows[0];
  // Migration 102 includes legacy denied accounts; internal and ops-team accounts still do not count.
  assert.deepEqual([row.source, row.medium, row.capture_quality, row.accounts, row.acquired_accounts, row.existing_accounts, row.bot_created, row.bot_added_to_server], ["google", "organic", "complete", 2, 2, 0, 2, 1]);
  const all = await funnel.run({ days: 365 }) as any;
  const old = all.rows.find((entry: any) => entry.capture_quality === "unavailable");
  assert.deepEqual([old.source, old.accounts, old.acquired_accounts, old.existing_accounts, old.bot_created], ["unknown", 1, 0, 1, 1]);
  assert.equal(JSON.stringify(all).includes(PRIVATE), false);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(funnel.input.parse({}), { days: 30 });
  for (const days of [0, 366, 1.5, "30"]) assert.equal(funnel.input.safeParse({ days }).success, false);
});

test("source and medium labels are scrubbed without exposing raw campaign fields", async () => {
  await db.query("update bot_journey_accounts set first_touch = $1 where user_id = $2", [{ source: "private@example.com", medium: "sk-ant-api03-SECRETKEYabcdefghijklmnop", campaign: { gclid: PRIVATE } }, one.id]);
  const text = JSON.stringify(await tool("journey_funnel").run({ days: 30 }));
  for (const value of ["private@example.com", "sk-ant-api03-SECRETKEYabcdefghijklmnop", PRIVATE]) assert.equal(text.includes(value), false);
});

test("individual accounts expose precise milestone data and scrubbed snapshots without leaking browser identifiers", async () => {
  await db.query("update bot_journey_accounts set first_touch = $1 where user_id = $2", [{ source: "google", medium: "cpc", campaign: { utm_campaign: "bots-launch", gclid: PRIVATE, unexpected: PRIVATE }, landing_path: "/new", captured_at: "2026-10-19T12:00:00.000Z" }, one.id]);
  await db.query(`update bot_journey_events set payload = payload || $1::jsonb where user_id = $2 and name = 'bot_created'`, [{ first_touch: { source: "github.com", medium: "referral", campaign: { gclid: PRIVATE, utm_campaign: "original" } }, latest_ad_touch: { source: "google", medium: "cpc", campaign: { gclid: PRIVATE } }, capture_quality: "complete" }, one.id]);
  const before = await snapshot();
  const listing = tool("journey_accounts");
  const args = listing.input.parse({});
  assert.deepEqual(args, { days: 30, limit: 25, include_internal: false });
  const list = await listing.run(args) as any;
  assert.deepEqual(list.rows.map((row: any) => row.user_id).sort(), [one.id, denied.id].sort(), "denied consent can be diagnosed; internal and older signups are omitted by default");
  const listed = list.rows.find((row: any) => row.user_id === one.id);
  assert.equal(listed.first_touch.campaign.utm_campaign, "bots-launch");
  assert.equal(listed.first_touch.google_click_id_present, true);
  assert.ok(listed.bot_created_at && listed.bot_added_to_server_at);
  assert.equal((await listing.run({ ...args, limit: 1 })).truncated, true);
  const inclusive = await listing.run({ ...args, include_internal: true, days: 365 }) as any;
  assert.equal(inclusive.rows.length, 5);
  assert.equal(inclusive.rows.find((row: any) => row.user_id === TEAM).internal, true);
  const detail = await tool("journey_account").run({ account: one.account }) as any;
  assert.equal(detail.account.user_id, one.id);
  assert.equal(detail.account.first_touch.source, "google");
  assert.equal(detail.rows[0].first_touch.source, "github.com", "event snapshot stays distinct from current account snapshot");
  assert.deepEqual(detail.rows.map((row: any) => [row.name, row.state]), [["bot_created", "pending"], ["bot_added_to_server", "acknowledged"]]);
  assert.equal(detail.rows[0].latest_ad_touch.google_click_id_present, true);
  assert.match(detail.rows[0].event_id, /^[0-9a-f-]{36}$/);
  assert.match(detail.rows[0].occurred_at, /Z$/);
  assert.ok(detail.rows[1].acknowledged_at);
  const old = await tool("journey_account").run({ account: existing.id }) as any;
  assert.equal(old.rows[0].state, "withdrawn");
  assert.ok(old.rows[0].withdrawn_at);
  assert.equal((await tool("journey_account").run({ account: internal.id }) as any).account.internal, true);
  await assert.rejects(() => tool("journey_account").run({ account: "not-tracked" }), /No tracked journey/);
  const text = JSON.stringify([list, detail, old]);
  for (const value of [PRIVATE, one.visitor, existing.visitor]) assert.equal(text.includes(value), false, value);
  assert.deepEqual(await snapshot(), before);
});
