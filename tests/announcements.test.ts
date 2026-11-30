// Announcements above the chat's message box (src/shared/announcements.ts, src/api/announcements.ts): who gets the voice
// one and until when, and, on a real node (Postgres, Discord and camelRun faked), /api/me's announcements and
// POST /api/me/announcement, kept once each.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { announcementsFor, DASHBOARDS_ANNOUNCEMENT, DASHBOARDS_ANNOUNCEMENT_ENDS, INVITE_ANNOUNCEMENT, INVITE_ANNOUNCEMENT_ENDS, PLANS_ANNOUNCEMENT, PLANS_ANNOUNCEMENT_BEFORE, PLANS_ANNOUNCEMENT_ENDS, VOICE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT_ENDS } from "../src/shared/announcements.ts";
import { Auth } from "../src/api/auth.ts";
import { announcements as loadAnnouncements, PAGES_BACKFILL_DONE_KEY, recordAnnouncement } from "../src/api/announcements.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { callback, sessionOf, startSignIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
const PAGES_BACKFILL_KEY = "bot_pages_backfill";

const BEFORE_END = Date.parse("2026-10-20T12:00:00Z");

test("announcements: invite first for live bots until the plans launch (2026-11-30), voice for those not using voice through November 9", () => {
  const facts = (over: Partial<Parameters<typeof announcementsFor>[0]> = {}) => ({ liveBot: true, voiceBot: false, ownPage: false, webBefore: false, shown: [], closed: [], ...over });
  assert.deepEqual(announcementsFor(facts(), BEFORE_END), [INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]);
  assert.deepEqual(announcementsFor(facts({ liveBot: false }), BEFORE_END), []);
  assert.deepEqual(announcementsFor(facts({ voiceBot: true }), BEFORE_END), [INVITE_ANNOUNCEMENT]);
  assert.deepEqual(announcementsFor(facts({ closed: [VOICE_ANNOUNCEMENT] }), BEFORE_END), [INVITE_ANNOUNCEMENT]);
  assert.deepEqual(announcementsFor(facts({ closed: [INVITE_ANNOUNCEMENT] }), BEFORE_END), [VOICE_ANNOUNCEMENT]);
  assert.deepEqual(announcementsFor(facts({ closed: [INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT] }), BEFORE_END), []);
  assert.deepEqual(announcementsFor(facts(), VOICE_ANNOUNCEMENT_ENDS - 1), [INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]);
  assert.deepEqual(announcementsFor(facts(), VOICE_ANNOUNCEMENT_ENDS), [INVITE_ANNOUNCEMENT]);
  assert.deepEqual(announcementsFor(facts(), INVITE_ANNOUNCEMENT_ENDS - 1), [INVITE_ANNOUNCEMENT]);
  assert.deepEqual(announcementsFor(facts(), INVITE_ANNOUNCEMENT_ENDS), []);
});

// /api/me answers at the node's own time: past the end, every answer is [] (the test above says so), and these skip.
const ended = Date.now() >= VOICE_ANNOUNCEMENT_ENDS ? "the voice announcement ended on 2026-11-10" : false;

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const USERS: Record<string, { id: string; username: string; global_name: string; avatar: null }> = {
  eve: { id: "300000000000000065", username: "eve", global_name: "Eve", avatar: null },
  fox: { id: "300000000000000066", username: "fox", global_name: "Fox", avatar: null },
  gia: { id: "300000000000000067", username: "gia", global_name: "Gia", avatar: null },
  ana: { id: "300000000000000061", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000062", username: "bo", global_name: "Bo", avatar: null },
  di: { id: "300000000000000064", username: "di", global_name: "Di", avatar: null },
  cy: { id: "300000000000000063", username: "cy", global_name: "Cy", avatar: null },
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
  const signedIn = Object.keys(USERS).find(name => req.headers.authorization === `Bearer token-${name}`);
  if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "announcements-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  ops: { watch: false },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});
const base = node.url;

const signIn = async (name: string) => {
  const started = await startSignIn(base, "/auth/discord", { "sec-fetch-site": "same-origin" });
  const back = await callback(base, started, `${name}:${started.state}`);
  assert.equal(back.status, 302);
  return sessionOf(back)!;
};
const call = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
const announced = async (cookie: string) => (await call(cookie, "GET", "/api/me")).body.announcements;
const send = (cookie: string, action: string, announcement: string = VOICE_ANNOUNCEMENT) => call(cookie, "POST", "/api/me/announcement", { announcement, action });
/** A bot of `name`'s: a draft, or with a first version (released), whose manifest is `manifest`. */
const bot = async (name: string, id: string, manifest?: Record<string, unknown>) => {
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, USERS[name].id]);
  if (!manifest) return;
  await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', $2)", [id, JSON.stringify(manifest)]);
  await db.query("insert into bot_releases (bot, version) values ($1, 1)", [id]);
};
const row = async (name: string) => (await db.query("select announcement, shown_at is not null as shown, closed, closed_at is not null as closed_at from user_announcements where user_id = $1", [USERS[name].id])).rows;
/** The announcement_* ops events (written after, never waited for) for `name`, once there are `count`. */
const events = async (name: string, count: number) => {
  for (let tries = 0; tries < 250; tries++) {
    const { rows } = await db.query("select kind, detail from ops_events where kind like 'announcement_%' and subject = $1 order by id", [USERS[name].id]);
    if (rows.length >= count) return rows;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`${count} announcement events weren't recorded for ${name}`);
};
const detail = { announcement: VOICE_ANNOUNCEMENT };

test("for a builder with a live bot: shown, then ×, each kept once, and gone for good", { skip: ended }, async () => {
  const ana = await signIn("ana");
  // No bot, or only a draft: none, and nothing is recorded.
  assert.deepEqual(await announced(ana), []);
  await bot("ana", "bot_ana_draft");
  assert.deepEqual(await announced(ana), []);
  assert.equal((await send(ana, "shown")).status, 200);
  assert.deepEqual(await row("ana"), []);

  // A live bot (that doesn't listen in voice): it's theirs, on GET and PATCH /api/me.
  await bot("ana", "bot_ana_live", { commands: [{ name: "roll", description: "Roll a die" }] });
  assert.deepEqual(await announced(ana), [INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]);
  assert.deepEqual((await call(ana, "PATCH", "/api/me", { notifyOffline: true })).body.announcements, [INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]);

  // Shown twice (two tabs): one row, one event.
  assert.equal((await send(ana, "shown")).status, 200);
  assert.equal((await send(ana, "shown")).status, 200);
  assert.deepEqual(await row("ana"), [{ announcement: VOICE_ANNOUNCEMENT, shown: true, closed: null, closed_at: false }]);
  assert.deepEqual(await events("ana", 1), [{ kind: "announcement_shown", detail }]);
  // Still theirs until it's closed.
  assert.deepEqual(await announced(ana), [INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]);

  // ×: closed for good, on every device (it's the server's); Try it after it changes nothing.
  assert.equal((await send(ana, "dismissed")).status, 200);
  assert.equal((await send(ana, "tried")).status, 200);
  assert.equal((await send(ana, "shown")).status, 200);
  assert.deepEqual(await announced(ana), [INVITE_ANNOUNCEMENT]);
  assert.deepEqual(await row("ana"), [{ announcement: VOICE_ANNOUNCEMENT, shown: true, closed: "dismissed", closed_at: true }]);
  await events("ana", 2);
  // A moment for any event that shouldn't be there: none is.
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(await events("ana", 2), [{ kind: "announcement_shown", detail }, { kind: "announcement_dismissed", detail }]);
});

test("Try it closes it for good; first, before shown arrived, it records shown too", { skip: ended }, async () => {
  const bo = await signIn("bo");
  await bot("bo", "bot_bo", {});
  assert.deepEqual(await announced(bo), [INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]);
  assert.equal((await send(bo, "tried")).status, 200);
  assert.deepEqual(await row("bo"), [{ announcement: VOICE_ANNOUNCEMENT, shown: true, closed: "tried", closed_at: true }]);
  assert.deepEqual(await events("bo", 2), [{ kind: "announcement_shown", detail }, { kind: "announcement_tried", detail }]);
  // shown arriving after it changes nothing.
  await send(bo, "shown");
  await send(bo, "dismissed");
  assert.deepEqual(await announced(bo), [INVITE_ANNOUNCEMENT]);
  assert.equal((await row("bo"))[0].closed, "tried");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await events("bo", 2)).length, 2);
  // Only the announcements and actions there are.
  assert.equal((await send(bo, "clicked")).status, 400);
  assert.equal((await send(bo, "shown", "voice-2099-01")).status, 400);
});

test("not for a builder whose bot listens in voice already (its live version's manifest)", { skip: ended }, async () => {
  const cy = await signIn("cy");
  await bot("cy", "bot_cy_text", {});
  assert.deepEqual(await announced(cy), [INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]);
  await bot("cy", "bot_cy_voice", { listen: true, speak: true, autoJoin: true });
  assert.deepEqual(await announced(cy), [INVITE_ANNOUNCEMENT]);
  // Nothing is recorded for someone it isn't for.
  assert.equal((await send(cy, "shown")).status, 200);
  assert.deepEqual(await row("cy"), []);
  // Its live version stopped listening (a newer one released without `listen`): it's theirs again.
  await db.query("insert into bot_versions (bot, version, script, manifest) values ('bot_cy_voice', 2, '', '{}')");
  await db.query("update bot_releases set version = 2 where bot = 'bot_cy_voice'");
  assert.deepEqual(await announced(cy), [INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT]);
});


test("the invite announcement closes across devices and records its actions, including for voice bot owners", { skip: Date.now() >= INVITE_ANNOUNCEMENT_ENDS }, async () => {
  const di = await signIn("di");
  await bot("di", "bot_di_voice", { listen: true });
  assert.deepEqual(await announced(di), [INVITE_ANNOUNCEMENT]);
  assert.equal((await send(di, "tried", INVITE_ANNOUNCEMENT)).status, 200);
  assert.deepEqual(await announced(di), []);
  await send(di, "shown", INVITE_ANNOUNCEMENT);
  assert.deepEqual(await events("di", 2), [
    { kind: "announcement_shown", detail: { announcement: INVITE_ANNOUNCEMENT } },
    { kind: "announcement_tried", detail: { announcement: INVITE_ANNOUNCEMENT } },
  ]);
});

test("paywall ops events keep the signed-in person, trigger and optional product", async () => {
  const di = await signIn("di");
  const response = await call(di, "POST", "/api/me/paywall", { action: "buy", trigger: "menu", product: "plan" });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true });
  const { rows } = await db.query("select kind, subject, detail from ops_events where kind = 'paywall_buy' and subject = $1", [USERS.di.id]);
  assert.deepEqual(rows, [{ kind: "paywall_buy", subject: USERS.di.id, detail: { trigger: "menu", product: "plan", device: "unknown", inApp: null } }]);
});


test("dashboards: returning builders with a live bot, no own page, and no prior showing", () => {
  const now = Date.parse("2026-11-12T12:00:00Z");
  const facts = { liveBot: true, voiceBot: false, ownPage: false, webBefore: true, pagesKnown: true, shown: [], closed: [] };
  assert.equal(announcementsFor(facts, now)[0], DASHBOARDS_ANNOUNCEMENT);
  for (const change of [{ pagesKnown: false }, { pagesKnown: undefined }, { liveBot: false }, { ownPage: true }, { webBefore: false }, { shown: [DASHBOARDS_ANNOUNCEMENT] }, { closed: [DASHBOARDS_ANNOUNCEMENT] }]) {
    assert.equal(announcementsFor({ ...facts, ...change }, now).includes(DASHBOARDS_ANNOUNCEMENT), false);
  }
  assert.equal(announcementsFor(facts, DASHBOARDS_ANNOUNCEMENT_ENDS - 1).includes(DASHBOARDS_ANNOUNCEMENT), true);
  assert.equal(announcementsFor(facts, DASHBOARDS_ANNOUNCEMENT_ENDS).includes(DASHBOARDS_ANNOUNCEMENT), false);
});

test("the window shows once, then keeps its button after leaving the audience", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-12T12:00:00Z"));
  const eve = await signIn("eve");
  const hasWindow = async () => (await announced(eve)).includes(DASHBOARDS_ANNOUNCEMENT);
  assert.equal(await hasWindow(), false);
  await bot("eve", "bot_eve_draft");
  await db.query("update users set app_booted_at = now() - interval '13 hours' where id = $1", [USERS.eve.id]);
  assert.equal(await hasWindow(), false, "a draft alone is not a live bot");
  await bot("eve", "bot_eve_live", {});
  await db.query("update users set app_booted_at = null where id = $1", [USERS.eve.id]);
  await db.query("update sessions set created_at = now() - interval '2 days' where user_id = $1", [USERS.eve.id]);
  assert.equal(await hasWindow(), false, "an old session can be an MCP sign-in, not an app visit");
  await db.query("update users set app_booted_at = now() - interval '11 hours' where id = $1", [USERS.eve.id]);
  assert.equal(await hasWindow(), false);
  await db.query("update users set app_booted_at = now() - interval '13 hours' where id = $1", [USERS.eve.id]);
  assert.equal(await hasWindow(), false, "saved pages are still unknown");
  await db.query("insert into ops_state (key, value) values ($1, '{}')", [PAGES_BACKFILL_KEY]);
  assert.equal(await hasWindow(), false, "progress alone does not release the window");
  await db.query("update ops_state set value = '{\"done\": \"2026-11-11\"}' where key = $1", [PAGES_BACKFILL_KEY]);
  assert.equal(await hasWindow(), false, "the JSON done field is not the marker");
  await db.query("update ops_state set value = 'not JSON' where key = $1", [PAGES_BACKFILL_KEY]);
  assert.equal(await hasWindow(), false, "the progress value is never parsed");
  await db.query("insert into ops_state (key, value) values ($1, 'done')", [PAGES_BACKFILL_DONE_KEY]);
  assert.equal(await hasWindow(), true);
  await db.query("update app_bots set page_made_at = now() where bot = 'bot_eve_draft'");
  assert.equal(await hasWindow(), false, "an own page on any owned bot, even a draft");
  await db.query("update app_bots set page_made_at = null where bot = 'bot_eve_draft'");
  assert.equal((await call(eve, "PATCH", "/api/me", { notifyOffline: true })).body.announcements[0], DASHBOARDS_ANNOUNCEMENT);
  const claims = await Promise.all([send(eve, "shown", DASHBOARDS_ANNOUNCEMENT), send(eve, "shown", DASHBOARDS_ANNOUNCEMENT)]);
  assert.deepEqual(claims.map(result => result.status), [200, 200]);
  assert.deepEqual(claims.map(result => result.body.recorded).sort(), [false, true]);
  assert.deepEqual((await send(eve, "shown", DASHBOARDS_ANNOUNCEMENT)).body, { recorded: false });
  assert.equal(await hasWindow(), false);
  assert.deepEqual(await row("eve"), [{ announcement: DASHBOARDS_ANNOUNCEMENT, shown: true, closed: null, closed_at: false }]);
  // Even a page made while it is open doesn't lose the button's result.
  await db.query("update app_bots set page_made_at = now() where bot = 'bot_eve_live'");
  assert.deepEqual((await send(eve, "tried", DASHBOARDS_ANNOUNCEMENT)).body, { recorded: true });
  assert.deepEqual((await send(eve, "tried", DASHBOARDS_ANNOUNCEMENT)).body, { recorded: false });
  await send(eve, "dismissed", DASHBOARDS_ANNOUNCEMENT);
  assert.equal((await row("eve"))[0].closed, "tried");
  assert.deepEqual(await events("eve", 2), [
    { kind: "announcement_shown", detail: { announcement: DASHBOARDS_ANNOUNCEMENT } },
    { kind: "announcement_tried", detail: { announcement: DASHBOARDS_ANNOUNCEMENT } },
  ]);
});

test("a window outside the audience cannot invent a showing; dismissal after shown works only while running", async t => {
  const clock = t.mock.method(Date, "now", () => Date.parse("2026-11-12T12:00:00Z"));
  const fox = await signIn("fox");
  for (const action of ["tried", "dismissed", "shown"]) await send(fox, action, DASHBOARDS_ANNOUNCEMENT);
  assert.deepEqual(await row("fox"), []);
  for (const name of ["fox", "gia"]) {
    const cookie = name === "fox" ? fox : await signIn(name);
    await bot(name, `bot_${name}_window`, {});
    await db.query("update users set app_booted_at = now() - interval '13 hours' where id = $1", [USERS[name].id]);
    await send(cookie, "shown", DASHBOARDS_ANNOUNCEMENT);
    if (name === "gia") clock.mock.mockImplementation(() => DASHBOARDS_ANNOUNCEMENT_ENDS);
    await send(cookie, "dismissed", DASHBOARDS_ANNOUNCEMENT);
    assert.equal((await row(name))[0].closed, name === "fox" ? "dismissed" : null);
  }
  assert.deepEqual(await events("fox", 2), [
    { kind: "announcement_shown", detail: { announcement: DASHBOARDS_ANNOUNCEMENT } },
    { kind: "announcement_dismissed", detail: { announcement: DASHBOARDS_ANNOUNCEMENT } },
  ]);
});

test("plans: pre-rollout builders with a live bot covered by monthly rollout, prioritized before dashboards", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const facts = {
    liveBot: true,
    existingAccount: true,
    plansLive: true,
    voiceBot: false,
    ownPage: false,
    pagesKnown: true,
    webBefore: true,
    shown: [],
    closed: [],
  };
  const active = announcementsFor(facts, now);
  assert.equal(active[0], PLANS_ANNOUNCEMENT);
  assert.equal(active[1], DASHBOARDS_ANNOUNCEMENT);
  for (const change of [
    { plansLive: false },
    { plansLive: undefined },
    { liveBot: false },
    { existingAccount: false },
    { existingAccount: undefined },
    { shown: [PLANS_ANNOUNCEMENT] },
    { closed: [PLANS_ANNOUNCEMENT] },
  ]) {
    assert.equal(announcementsFor({ ...facts, ...change }, now).includes(PLANS_ANNOUNCEMENT), false);
  }
  assert.equal(announcementsFor(facts, PLANS_ANNOUNCEMENT_ENDS - 1).includes(PLANS_ANNOUNCEMENT), true);
  assert.equal(announcementsFor(facts, PLANS_ANNOUNCEMENT_ENDS).includes(PLANS_ANNOUNCEMENT), false);
});

test("plans window: enforces pre-launch account + pre-launch bot_releases cutoff, rollout coverage, and once-only shown/tried/dismissed", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-02T12:00:00Z"));
  const covered = new Set<string>();
  const auth = new Auth({
    db,
    publicUrl,
    clientId: APP,
    clientSecret: "client-secret",
    sessionSecret: "a-session-secret-of-at-least-32-characters",
    credits: {
      accountCreated: () => {},
      isMonthlyCovered: (owner) => covered.has(owner),
    },
  });
  const seedUser = async (id: string, createdAt: string) => {
    await db.query("insert into users (id, name, created_at) values ($1, $1, $2::timestamptz)", [id, createdAt]);
  };
  const seedLiveBot = async (owner: string, botId: string, releasedAt: string) => {
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [botId, owner]);
    await db.query("insert into bot_versions (bot, version, script, manifest, created_at) values ($1, 1, '', '{}', $2::timestamptz)", [botId, releasedAt]);
    await db.query("insert into bot_releases (bot, version, released_at) values ($1, 1, $2::timestamptz)", [botId, releasedAt]);
  };

  // Pre-launch user with no live bot (draft only) -> never gets plans announcement.
  const draftUser = "300000000000000071";
  await seedUser(draftUser, "2026-11-30T02:29:59Z");
  await db.query("insert into app_bots (bot, owner) values ('bot_plans_draft', $1)", [draftUser]);
  covered.add(draftUser);
  assert.equal((await auth.account(draftUser)).announcements.includes(PLANS_ANNOUNCEMENT), false);
  assert.equal(await auth.announcement(draftUser, PLANS_ANNOUNCEMENT, "shown"), false);

  // Pre-launch user with ONLY an unpublished bot_versions row (no bot_releases) -> never gets plans announcement.
  const unpublishedUser = "300000000000000075";
  await seedUser(unpublishedUser, "2026-11-29T18:00:00Z");
  await db.query("insert into app_bots (bot, owner) values ('bot_plans_unpub', $1)", [unpublishedUser]);
  await db.query("insert into bot_versions (bot, version, script, manifest, created_at) values ('bot_plans_unpub', 1, '', '{}', '2026-11-29T19:00:00Z'::timestamptz)");
  covered.add(unpublishedUser);
  assert.equal((await auth.account(unpublishedUser)).announcements.includes(PLANS_ANNOUNCEMENT), false);
  assert.equal(await auth.announcement(unpublishedUser, PLANS_ANNOUNCEMENT, "shown"), false);

  // Pre-launch user who publishes their first bot AT/AFTER 2026-11-30T02:30:00Z -> never gets plans announcement.
  const postPublishUser = "300000000000000076";
  await seedUser(postPublishUser, "2026-11-28T12:00:00Z");
  await seedLiveBot(postPublishUser, "bot_plans_late_release", PLANS_ANNOUNCEMENT_BEFORE);
  covered.add(postPublishUser);
  assert.equal((await auth.account(postPublishUser)).announcements.includes(PLANS_ANNOUNCEMENT), false);
  assert.equal(await auth.announcement(postPublishUser, PLANS_ANNOUNCEMENT, "shown"), false);

  // Post-launch account created AT/AFTER cutoff with a live bot -> never gets plans announcement.
  const newUser = "300000000000000072";
  await seedUser(newUser, PLANS_ANNOUNCEMENT_BEFORE);
  await seedLiveBot(newUser, "bot_plans_new", "2026-11-30T03:00:00Z");
  covered.add(newUser);
  assert.equal((await auth.account(newUser)).announcements.includes(PLANS_ANNOUNCEMENT), false);
  assert.equal(await auth.announcement(newUser, PLANS_ANNOUNCEMENT, "shown"), false);

  // Pre-launch user with a pre-launch bot_releases row, NOT covered by rollout -> hidden until covered.
  const existingUser = "300000000000000073";
  await seedUser(existingUser, "2026-11-25T10:00:00Z");
  await seedLiveBot(existingUser, "bot_plans_existing", "2026-11-30T02:29:59Z");
  assert.equal((await auth.account(existingUser)).announcements.includes(PLANS_ANNOUNCEMENT), false);
  assert.equal(await auth.announcement(existingUser, PLANS_ANNOUNCEMENT, "shown"), false);

  // Covered by rollout -> eligible, first in list, shown once, then tried closes existing row once.
  covered.add(existingUser);
  assert.equal((await auth.account(existingUser)).announcements[0], PLANS_ANNOUNCEMENT);
  assert.equal((await loadAnnouncements(db, existingUser, { plansLive: true }))[0], PLANS_ANNOUNCEMENT);
  assert.equal((await loadAnnouncements(db, existingUser, { plansLive: false })).includes(PLANS_ANNOUNCEMENT), false);

  assert.equal(await auth.announcement(existingUser, PLANS_ANNOUNCEMENT, "shown"), true);
  assert.equal(await auth.announcement(existingUser, PLANS_ANNOUNCEMENT, "shown"), false);
  assert.equal((await auth.account(existingUser)).announcements.includes(PLANS_ANNOUNCEMENT), false);

  assert.equal(await auth.announcement(existingUser, PLANS_ANNOUNCEMENT, "tried"), true);
  assert.equal(await auth.announcement(existingUser, PLANS_ANNOUNCEMENT, "tried"), false);
  assert.equal(await auth.announcement(existingUser, PLANS_ANNOUNCEMENT, "dismissed"), false);
  const { rows: triedRows } = await db.query(
    "select announcement, shown_at is not null as shown, closed, closed_at is not null as closed_at from user_announcements where user_id = $1",
    [existingUser],
  );
  assert.deepEqual(triedRows, [{ announcement: PLANS_ANNOUNCEMENT, shown: true, closed: "tried", closed_at: true }]);

  // Another eligible pre-launch builder dismissing directly after shown.
  const dismissUser = "300000000000000074";
  await seedUser(dismissUser, "2026-11-15T08:00:00Z");
  await seedLiveBot(dismissUser, "bot_plans_dismiss", "2026-11-20T09:00:00Z");
  assert.equal(await recordAnnouncement(db, dismissUser, PLANS_ANNOUNCEMENT, "shown", { plansLive: true }), true);
  assert.equal(await recordAnnouncement(db, dismissUser, PLANS_ANNOUNCEMENT, "dismissed", { plansLive: true }), true);
  assert.equal(await recordAnnouncement(db, dismissUser, PLANS_ANNOUNCEMENT, "dismissed", { plansLive: true }), false);
  const { rows: dismissedRows } = await db.query(
    "select announcement, shown_at is not null as shown, closed from user_announcements where user_id = $1",
    [dismissUser],
  );
  assert.deepEqual(dismissedRows, [{ announcement: PLANS_ANNOUNCEMENT, shown: true, closed: "dismissed" }]);
});
