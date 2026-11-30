import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { botPageUrl, botPageView, pagePausedSchedules, sharedAiState, type BotPageDeps } from "../src/api/bot-page-view.ts";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import { Sharing, type BotAccess } from "../src/api/sharing.ts";
import { BotSecrets } from "../src/app/bot-secrets.ts";
import type { CreditsToday } from "../src/app/credit-ledger.ts";
import type { PaidCredits } from "../src/app/credit-skus.ts";
import { MadeWithOff } from "../src/app/made-with-off.ts";
import { Webhooks } from "../src/app/webhooks.ts";
import { DiscordApps, LocalTokenVault, PgBotDirectory } from "../src/discord/index.ts";
import { failureSignature } from "../src/ops/failure-signature.ts";
import type { ConfigSchema } from "../src/shared/bot-config.ts";
import { SAFETY_DEFAULTS, SAFETY_KINDS, SAFETY_LABELS, safetyChoices } from "../src/shared/safety-limits.ts";
import { recordCopies } from "../src/templates/record.ts";
import { testDatabase } from "./storage-helpers.ts";

const publicUrl = "https://bots.example";
const bot = { id: "b0123456789abcdef", name: "mochi" };
const owner = "ada", editor = "leo", appId = "500000000000000001";
const ownerAccess: BotAccess = { owner, bot: bot.id, role: "owner", shared: true };
const paidCredits: PaidCredits = { applicationId: appId, skus: { sku: { pack500: "1", pack1000: "2", pack2500: "3", plan: "4" }, product: new Map() },
  wallet: async () => ({ credits: 0, plan: null }), spend: async () => { throw new Error("Unexpected charge"); } };
const resetsAt = "2026-11-24T00:00:00.000Z";
// The ten labeled stops, with choices and absolute links, add up to 2 KiB to this fixture.
const busyPageBytes = 7500 + 2048;

test("paused schedules explain common Discord refusals and how to resume", () => {
  const pause = { name: "daily-quiz", failures: 50, pausedAt: resetsAt };
  const fields = { name: pause.name, failures: pause.failures, since: pause.pausedAt };
  const then = "Once that's fixed, camel-builder can turn the schedule back on (update_bot resumeSchedule).";
  for (const [reason, fix] of [
    ["Missing Access in #quotes", "It can't see #quotes. In Discord, open the channel's settings, then Permissions, and let it View Channel and Send Messages."],
    [failureSignature("Error: Discord POST /channels/200000000000000001/messages failed: 403 (50001) Missing Access"),
      "It can't see that channel. In Discord, open the channel's settings, then Permissions, and let it View Channel and Send Messages."],
    [failureSignature("Error: Discord POST /channels/200000000000000001/messages failed: 403 (50013) Missing Permissions"),
      "It isn't allowed to do that there. In Discord, give it the permission it needs in that channel or server (Permissions)."],
    ["Missing Permissions (50013) in #staff", "It isn't allowed to do that in #staff. In Discord, give it the permission it needs in that channel or server (Permissions)."],
    [failureSignature("HostError: Discord refused it: 404 (10003) Unknown Channel"), "That channel is gone. Pick another channel for it, or tell camel-builder which one."],
    ["Unknown Channel (10003) (#Old Feed)", "#Old Feed is gone. Pick another channel for it, or tell camel-builder which one."],
    ["no such column: \"Missing Access\"", undefined],
  ] as const) {
    assert.deepEqual(pagePausedSchedules([{ ...pause, reason }]), { items: [{ ...fields, why: reason, ...(fix ? { fix, then } : {}) }] });
  }
});

test("paused schedule guidance fits the existing budget and hides secrets in reasons", () => {
  const pause = { name: "x".repeat(100), failures: 2_147_483_647, pausedAt: resetsAt };
  const reason = `Missing Access in #${"📣".repeat(50)} while posting quotes`;
  const result = pagePausedSchedules(Array.from({ length: 6 }, () => ({ ...pause, reason })));
  assert.equal(result.items.length, 1);
  assert.equal(result.more, 5);
  assert.match(result.items[0].fix!, /#📣+…/u);
  assert.ok(Buffer.byteLength(JSON.stringify(result.items[0])) + 1 <= 500);

  const prefix = Buffer.from("100000000000000001").toString("base64url");
  const token = `${prefix}.${randomBytes(5).toString("base64url")}.${randomBytes(24).toString("base64url")}`;
  const hidden = pagePausedSchedules([{ ...pause, reason: `Missing Access in #${token}` }]).items[0];
  assert.equal(hidden.why, "Missing Access in #[hidden: Discord bot token]");
  assert.match(hidden.fix!, /can't see that channel/);
  assert.ok(!JSON.stringify(hidden).includes(prefix));
});

function today(leftCredits: number, balance: number | null, usesAi = true): CreditsToday {
  return { day: "2026-11-23", resetsAt, balance, pools: [],
    botsPool: { freeCredits: 100, heldCredits: 0, usedCredits: 100 - leftCredits, leftCredits },
    bots: [{ bot: bot.id, usesAi, freeCredits: 0, paidCredits: 0 }], botsForecast: null, pace: null, forecast: null, low: false };
}

test("shared AI reads the bots pool, handles an unread wallet, and leaves idle bots out of the header", async () => {
  let day = today(1, 0);
  const creditLedger = { today: async () => day };
  const state = () => sharedAiState({ publicUrl, paidCredits, creditLedger }, owner);
  assert.equal(await sharedAiState({ publicUrl, creditLedger }, owner), null);
  const shown = async () => { const { back: _, ...rest } = await state() as Record<string, unknown>; return rest; };
  assert.deepEqual(await shown(), { state: "free", resetsAt, buyLink: publicUrl + "/credits", note: "Your bots have free AI left today." });
  day = today(0, 1);
  const credits = await state() as { state: string; back: string; note: string };
  assert.equal(credits.state, "credits");
  assert.match(credits.note, /using your credits\. The free AI comes back in \d+ (hour|minute)s?\.$/);
  day = today(0, 0);
  const out = await state() as { state: string; note: string; buyLink: string };
  assert.equal(out.state, "out");
  assert.match(out.note, /AI replies have stopped\. .* Commands that don't use AI still work\.$/);
  assert.doesNotMatch(out.note, /UTC/);
  assert.equal(out.buyLink, publicUrl + "/credits");
  day = today(0, 0, false);
  assert.equal(await sharedAiState({ publicUrl, paidCredits, creditLedger }, owner, bot.id), null);
  day = today(0, null);
  assert.deepEqual(await state(), { unavailable: "Couldn’t read today’s AI credits." });
  // Monthly free AI: back on the 1st, said as a day. A paid plan (no free AI at all): credits, back when there are more.
  const monthly = (leftCredits: number, balance: number, freeCredits = 100): CreditsToday => ({ ...today(leftCredits, balance), resetsAt: "2026-12-01T00:00:00.000Z", period: "month",
    botsPool: { freeCredits, heldCredits: 0, usedCredits: freeCredits - leftCredits, leftCredits } });
  day = monthly(40, 0);
  assert.equal((await state() as { note: string }).note, "Your bots have free AI left this month.");
  day = monthly(0, 5);
  assert.deepEqual(await state() as Record<string, unknown>, { state: "credits", back: "on December 1", resetsAt: "2026-12-01T00:00:00.000Z", buyLink: publicUrl + "/credits",
    note: "Your free AI for this month is used up, so your bots are using your credits. The free AI comes back on December 1." });
  day = monthly(0, 0);
  assert.match((await state() as { note: string }).note, /^Your free AI for this month is used up, so your bots' AI replies have stopped\. It comes back on December 1\. To start them again now, \[buy credits\]/);
  day = monthly(0, 500, 0);
  assert.equal((await state() as { note: string }).note, "Your bots are using your credits.");
  day = monthly(0, 0, 0);
  assert.match((await state() as { note: string }).note, /^You're out of credits, so your bots' AI replies have stopped\. To start them again, \[buy credits\]/);
});

test("owner and editor read the same bot through the page services", async t => {
  const db = (await testDatabase()).pool();
  const directory = new PgBotDirectory(db), vault = new LocalTokenVault(randomBytes(32));
  const secrets = new BotSecrets({ db, vault });
  const webhooks = new Webhooks(db, publicUrl);
  const madeWith = new MadeWithOff({ db, paidCredits });
  const bots = new Bots({ db, admin: { directory }, secrets, webhooks, madeWith } as unknown as BotsDeps);
  const publicLinks = new PublicLinks({ db, publicUrl, bots });
  const apps = new DiscordApps({ db, publicUrl, vault, sharedApplicationId: "500000000000000002" });
  const deps: BotPageDeps = { db, bots, apps, publicUrl, madeWithOff: true, publicLinks, paidCredits, creditLedger: { today: async () => today(0, 0) } };
  const sharing = new Sharing(deps);
  const read = async (person: string) => JSON.parse(JSON.stringify(await botPageView(deps, { person, bot, access: await sharing.access(person, bot.id) })));

  await db.query("insert into users (id, name, username) values ('ada','Ada','ada'), ('leo','Leo','leo')");
  await db.query("insert into app_bots (bot, owner, saved_hash, avatar_emoji, voice) values ($1, $2, 'live', '🎲', 'aria')", [bot.id, owner]);
  await directory.createBot({ ...bot, description: "Daily trivia" });
  const config: ConfigSchema = { greeting: { type: "text", label: "Greeting", default: "Hi" } };
  await db.query("insert into bot_versions (bot, version, script, source_hash, manifest) values ($1, 1, '', 'live', $2)", [bot.id, { storage: "server", config }]);
  await db.query("insert into bot_releases (bot, version) values ($1, 1)", [bot.id]);
  const base = await bots.config(owner, bot.id);
  await bots.setConfig(owner, bot.id, { revision: base.revision, schemaVersion: base.schemaVersion, values: { greeting: "Welcome!" } });
  await bots.profiles.save(bot.id, owner, { displayName: "Mochi", bio: "A quiz a day" });
  await bots.setSafetyLimits(owner, bot.id, { ...SAFETY_DEFAULTS, moderationPerMinute: 300, queue: false, breaker: { ...SAFETY_DEFAULTS.breaker, members: 40 } });
  const added = await sharing.invite(owner, bot.id, { username: "leo" });
  await sharing.join(editor, added.url.split("/").at(-1)!);
  const waiting = await sharing.invite(owner, bot.id, { username: "waiting_editor" });
  const secretValue = randomBytes(14).toString("hex");
  await secrets.set(bot.id, "SCORE_KEY", secretValue, ["scores.example"], true);
  const hook = await webhooks.create(bot.id, "scored");
  const publicLink = await publicLinks.turnOn(bot.id, owner);
  assert.ok(publicLink.url);
  await db.query("insert into bot_public_servers (bot, guild) values ($1, '100000000000000003')", [bot.id]);
  await db.query("insert into bot_schedule_pauses (bot, name, reason, signature, failures) values ($1, 'daily-quiz', 'Channel was deleted', 'channel', 50)", [bot.id]);

  const owned = await read(owner);
  assert.equal(owned.about.name, "mochi");
  assert.equal(owned.look.displayName, "Mochi");
  assert.equal(owned.voice.name, "Aria");
  assert.equal(owned.app.camel, true);
  assert.deepEqual(owned.secrets.items, [{ name: "SCORE_KEY", sites: ["scores.example"], inBody: true }]);
  assert.deepEqual(owned.webhooks.items, ["scored"]);
  assert.deepEqual(owned.configuration.values, [{ key: "greeting", label: "Greeting", value: "Welcome!", default: "Hi" }]);
  assert.equal(owned.configuration.changed, 1);
  assert.equal(owned.configuration.servers, undefined);
  assert.deepEqual(owned.editors.editors, [{ name: "Leo", username: "leo" }]);
  assert.deepEqual(owned.editors.invites, [{ username: "waiting_editor" }]);
  assert.deepEqual(owned.publicLink, { label: "Anyone can add mochi", linkName: "mochi's link", on: true, url: publicLink.url, servers: 1, link: botPageUrl(publicUrl, bot.id, "public-link") });
  assert.equal(owned.dashboard.privacy, "ready-made");
  assert.equal(owned.dashboard.termsUrl, publicLink.url + "/terms");
  assert.equal(owned.sharedAi.state, "out");
  assert.equal(owned.madeWith.shown, true);
  const safety = owned.safetyLimits;
  assert.equal(safety.now, "raised");
  assert.equal(safety.wait, false);
  assert.deepEqual(safety.perMinute, { label: "Moderation and role actions a minute", now: 300, choices: [120, 300] });
  assert.equal(safety.stopLasts, "30 minutes");
  assert.deepEqual(safety.stops, SAFETY_KINDS.map(kind => ({ kind, label: SAFETY_LABELS[kind],
    now: kind === "members" ? 40 : SAFETY_DEFAULTS.breaker[kind], choices: safetyChoices(SAFETY_DEFAULTS.breaker[kind]),
    link: publicUrl + "/bots/" + bot.id + "?tab=settings&open=safety&stop=" + kind })));
  assert.deepEqual(safety.stops[0].choices, [20, 40, 60, 80, 100]);
  assert.deepEqual(owned.pausedSchedules.items.map((pause: { name: string; why: string }) => [pause.name, pause.why]), [["daily-quiz", "Channel was deleted"]]);
  assert.ok(Number.isFinite(Date.parse(owned.pausedSchedules.items[0].since)));
  const edited = await read(editor);
  assert.deepEqual(edited.safetyLimits, owned.safetyLimits);
  assert.deepEqual(edited.configuration, owned.configuration);
  assert.equal(edited.editors.owner, "Ada");
  assert.equal(edited.editors.you, "editor");
  assert.equal(edited.editors.historyLink, botPageUrl(publicUrl, bot.id, "history"));
  const privateParts = ["SCORE_KEY", "scores.example", "scored", "waiting_editor", publicLink.url, "tab=share", "add-editor", "open=more",
    '"secrets"', '"webhooks"', '"download"', '"publicLink"', '"sharedAi"', '"madeWith"', '"invites"', '"termsUrl"'];
  for (const hidden of privateParts) assert.ok(!JSON.stringify(edited).includes(hidden), "owner-only data reached the editor");
  for (const result of [owned, edited]) for (const hidden of [secretValue, "/hooks/", hook.url.split("/").at(-1)!, "/join/", waiting.url.split("/").at(-1)!]) {
    assert.ok(!JSON.stringify(result).includes(hidden), "a private value reached the page");
  }
  await assert.rejects(() => botPageView(deps, { person: editor, bot, access: ownerAccess }), /No such/);

  await t.test("a long transfer notice leaves room for an editor", async () => {
    const offer = await sharing.transfers.send(owner, bot.id, editor, "leo");
    await db.query(`insert into bot_webhooks(bot,name,token,source) select $1,'bulk'||i,'unused','dynamic' from generate_series(1,100) i`, [bot.id]);
    try {
      const view = await read(owner);
      assert.equal(view.editors.transfer.direction, "outgoing");
      assert.deepEqual(view.editors.transfer.problems, [{ code: "over_webhooks" }]);
      assert.deepEqual((await read(editor)).editors.transfer.problems, [{ code: "over_webhooks", count: 101, limit: 100, adds: 101 }]);
      assert.deepEqual(view.editors.editors, [{ name: "Leo", username: "leo" }]);
    } finally {
      await sharing.transfers.respond(editor, bot.id, offer.id, false);
      await db.query("delete from bot_webhooks where bot=$1 and name like 'bulk%'", [bot.id]);
    }
  });
  await t.test("a template without bot-wide settings sends staff to its dashboard and /mochi settings", async () => {
    await db.query("update bot_versions set manifest = '{\"storage\":\"server\"}' where bot = $1", [bot.id]);
    await recordCopies(db, bot.id, { "lib/core/settings.ts": "// settings" }, ["lib/core/settings.ts"], 1);
    const result = await read(owner);
    assert.match(result.configuration.none, /\/mochi settings in Discord/);
    assert.deepEqual(result.configuration.dashboard, { label: "Dashboard", link: publicUrl + "/bots/" + bot.id + "/dashboard" });
  });
  await t.test("own app shows its profile and exact invite to the owner, and only public identity to the editor", async () => {
    const token = randomBytes(24).toString("hex"), clientSecret = randomBytes(16).toString("hex");
    await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, description, activity, presence_status, client_secret)
      values ($1, $2, $1, 'Mochi App', 'test-key', $3, 'ready', 'Plays trivia', 'Quiz time', 'idle', $4)`, [appId, owner, token, clientSecret]);
    await directory.setApp(bot.id, appId);
    const result = await read(owner);
    assert.deepEqual([result.app.name, result.app.aboutMe, result.app.presence.status, result.app.addInOneScreen], ["Mochi App", "Plays trivia", "idle", true]);
    assert.match(result.configuration.none, /with \/settings in Discord/);
    assert.deepEqual(result.safetyLimits.perMinute.choices, [120, 300, 600, 1000]);
    assert.equal(result.app.oauthPortal, "https://discord.com/developers/applications/" + appId + "/oauth2");
    assert.equal(result.app.profileLink, botPageUrl(publicUrl, bot.id, "profile"));
    assert.match(result.publicLink.inviteUrl, /discord\.com\/oauth2\/authorize/);
    assert.equal(new URL(result.publicLink.inviteUrl).searchParams.get("client_id"), appId);
    assert.ok(!JSON.stringify(result).includes("open=look"));
    const edited = await read(editor);
    assert.deepEqual(edited.app, { name: "Mochi App", status: "ready" });
    for (const hidden of ["Quiz time", "Plays trivia", "developers/applications", "addInOneScreen", "oauth2", "one-screen", "open=app", "open=name",
      "open=picture", "open=look", "open=profile", ...privateParts]) assert.ok(!JSON.stringify(edited).includes(hidden));
    for (const view of [result, edited]) for (const hidden of [token, clientSecret]) assert.ok(!JSON.stringify(view).includes(hidden));
    await db.query("update discord_apps set status='needs_token' where application_id=$1", [appId]);
    const offline = await read(owner);
    assert.equal(offline.app.profileLink, undefined);
    assert.equal(offline.publicLink.inviteUrl, undefined);
  });
  await t.test("the former owner's editor page lists their own names after transfer", async () => {
    await directory.setApp(bot.id, null);
    const offer = await sharing.transfers.send(owner, bot.id, editor, "leo");
    await sharing.transfers.respond(editor, bot.id, offer.id, true);
    await secrets.set(bot.id, "NEW_OWNER_KEY", "fixture-new", ["private.example"], true, editor);
    const page = await read(owner);
    assert.deepEqual(page.secrets, { names: ["SCORE_KEY"], link: botPageUrl(publicUrl, bot.id, "secrets") });
    for (const hidden of ["NEW_OWNER_KEY", "scores.example", "private.example", secretValue, "fixture-new"]) {
      assert.ok(!JSON.stringify(page).includes(hidden));
    }
  });
});

test("a busy draft keeps 20 visible settings, counts the rest and isolates a failed read", async t => {
  const text = "📣".repeat(100);
  const entries = Array.from({ length: 24 }, (_, i) => ["greeting".padEnd(60, "s") + i, { type: "text", label: text, default: text }]);
  const schema: ConfigSchema = { ...Object.fromEntries(entries), channel: { type: "channel", default: "", label: "Announcements" },
    hidden: { type: "text", label: "Hidden", default: "hidden-until-enabled", showIf: { key: "enabled", equals: true } } };
  const values = Object.fromEntries(Object.entries(schema).map(([key, field]) => [key, field.default]));
  const observed: boolean[] = [];
  const rows = Array.from({ length: 25 }, (_, i) => ({ name: "schedule-" + i, reason: text, failures: 50, pausedAt: resetsAt }));
  const bots = {
    get: async () => ({ ...bot, status: "live", releasedVersion: 1, draftChanged: true, description: text, voice: "rachel",
      avatarEmoji: "🎲", app: null, bindings: [], pausedSchedules: rows }),
    config: async (_who: string, _bot: string, preview: boolean) => {
      observed.push(preview);
      return { schema: preview ? schema : {}, overrides: {}, values, guilds: [] };
    },
    profiles: { get: async () => ({ displayName: "Mochi", bio: text, avatarUrl: null, bannerUrl: null }) },
    secrets: async () => ({ available: true, secrets: Array.from({ length: 25 }, (_, i) => ({ name: "KEY_" + i, hosts: ["a.example"], inBody: false })) }),
    webhooks: { list: async () => { throw new Error("private diagnostic"); } },
    listVersions: async () => [{}, {}],
    madeWithViews: async () => new Map([[bot.id, { shown: true, price: 100 }]]),
  } as unknown as Bots;
  t.mock.method(Sharing.prototype, "view", async () => ({ role: "owner", owner: { name: "Ada" }, invites: Array.from({ length: 10 }, (_, i) => ({ username: "guest" + i })),
    collaborators: Array.from({ length: 50 }, (_, i) => ({ name: text, username: "username" + i })) }));
  const deps: BotPageDeps = { publicUrl, db: {} as BotPageDeps["db"], bots, madeWithOff: true, paidCredits, creditLedger: { today: async () => today(0, 0) },
    publicLinks: { view: async () => ({ available: true, on: true, url: publicUrl + "/b/mochi", servers: 12, canTurnOn: true, page: null }) } };
  const page = JSON.parse(JSON.stringify(await botPageView(deps, { person: owner, bot, access: ownerAccess })));
  assert.deepEqual(observed, [false, true]);
  assert.equal(page.configuration.testingOnly, true);
  assert.equal(page.configuration.values.length, 20);
  assert.equal(page.configuration.more, 4);
  assert.match(page.configuration.note, /server/);
  assert.deepEqual(page.configuration.servers, []);
  assert.deepEqual(page.webhooks, { unavailable: "Couldn’t read its webhook names." });
  assert.ok(!JSON.stringify(page).includes("private diagnostic"));
  assert.ok(!JSON.stringify(page).includes("hidden-until-enabled"));
  assert.equal(page.pausedSchedules.items.length + page.pausedSchedules.more, rows.length);
  assert.equal(page.sharedAi.state, "out");
  assert.equal(page.secrets.items.length + page.secrets.more, 25);
  const bytes = Buffer.byteLength(JSON.stringify(page));
  assert.ok(bytes < busyPageBytes, `busy page was ${bytes} bytes`);
  t.diagnostic(`Busy draft with 24 settings, 25 schedules, 25 secrets and 50 editors: ${bytes} bytes`);
  assert.equal(botPageUrl(publicUrl, "a/b", "config", { server: "1 &2" }), publicUrl + "/bots/a%2Fb?tab=settings&open=config&server=1+%262");
  await t.test("server pickers link to the first five servers in picker order", async sub => {
    const guilds = Array.from({ length: 6 }, (_, i) => ({ id: `10000000000000000${i}`, name: `Club ${i}` }));
    sub.mock.method(bots, "config", async () => ({ schema: { channel: schema.channel }, values: {}, overrides: {}, guilds }));
    const result = await botPageView(deps, { person: owner, bot, access: ownerAccess });
    assert.ok("servers" in result.configuration);
    assert.equal(result.configuration.moreServers, 1);
    assert.deepEqual(result.configuration.servers, guilds.slice(0, 5).map(({ name, id }) => ({
      name, link: publicUrl + "/bots/" + bot.id + "?tab=settings&open=config&server=" + id,
    })));
  });
  await t.test("a template's empty Configuration row points to its server settings", async sub => {
    sub.mock.method(bots, "config", async () => ({ schema: {}, values: {}, overrides: {}, guilds: [] }));
    const db = { query: async () => ({ rows: [{ path: "lib/core/settings.ts" }] }) } as unknown as BotPageDeps["db"];
    const view = await botPageView({ ...deps, db }, { person: owner, bot, access: ownerAccess });
    const dashboard = publicUrl + "/bots/" + bot.id + "/dashboard";
    assert.deepEqual(view.configuration, { none: "Staff change each server’s settings with /mochi settings in Discord or on its dashboard.", dashboard: { label: "Dashboard", link: dashboard } });
  });
  await t.test("an own app keeps its private fields out of the result and its working links intact", async () => {
    const listed = await bots.get(owner, bot.id);
    const app = { id: appId, name: "Mochi App", status: "ready", messages: "arriving" };
    t.mock.method(bots, "get", async () => ({ ...listed, app }));
    const posted = `/hooks/${bot.id}/scored/${"x".repeat(42)}-`;
    t.mock.method(bots.webhooks, "list", async () => [{ name: "scored", url: publicUrl + posted }]);
    const apps = { interactionsUrl: () => publicUrl + "/interactions/" + appId, owned: async () => ({
      applicationId: appId, botUserId: appId, name: app.name, flags: 0, status: app.status, hasClientSecret: true,
      token: "private app token", clientSecret: "private client secret", description: "Plays trivia", activity: publicUrl + posted,
      activityType: "custom", presenceStatus: "idle", createdAt: new Date(), updatedAt: new Date(),
    }) } as unknown as DiscordApps;
    const services = Object.assign(bots, { permissions: async () => 123n, userInstallLink: async () => null });
    const url = publicUrl + "/b/mochipage1";
    const terms = { url: url + "/terms", edited: false, updatedAt: resetsAt };
    const publicLinks: BotPageDeps["publicLinks"] = { view: async () => ({ on: false, url: null, servers: 0, canTurnOn: false, why: "own_app", available: true,
      page: { url, ownApp: true, portalUrl: null, terms, privacy: { ...terms, url: url + "/privacy" } } }) };
    const result = await botPageView({ ...deps, bots: services, apps, publicLinks }, { person: owner, bot, access: ownerAccess });
    const json = JSON.stringify(result);
    const page = JSON.parse(json);
    assert.equal(page.app.addInOneScreen, true);
    assert.equal(page.app.aboutMe, "Plays trivia");
    assert.equal(page.app.presence.text, "[private link]");
    assert.equal(page.app.profileLink, botPageUrl(publicUrl, bot.id, "profile"));
    assert.equal(new URL(page.publicLink.inviteUrl).searchParams.get("permissions"), "123");
    assert.deepEqual(page.webhooks.items, ["scored"]);
    for (const hidden of [posted, "private app token", "private client secret", "open=look"]) assert.ok(!json.includes(hidden));
    assert.ok(Buffer.byteLength(json) < busyPageBytes, `busy own-app page was ${Buffer.byteLength(json)} bytes`);
  });
});

test("editor reads never touch owner services, even when an own app has private details", async t => {
  const calls: string[] = [];
  const forbidden = (name: string) => async () => { calls.push(name); throw new Error("private diagnostic"); };
  const server = "100000000000000003";
  const listed = { ...bot, app: { id: appId, name: "Mochi App", status: "ready", oneScreenInstall: true, activity: "Private status" },
    status: "live", draftChanged: false, releasedVersion: 1, voice: "aria", description: "Daily trivia", avatarEmoji: "🎲",
    pausedSchedules: [], bindings: [{ guildId: server, guildName: "Someone else’s server", other: true }],
    sharing: { role: "collaborator", ownerName: "Ada", owner, transfer: null } };
  const bots = {
    get: async (who: string) => { assert.equal(who, editor); return listed; },
    config: async (who: string) => {
      assert.equal(who, editor);
      return { schema: { score: { type: "boolean", label: "Keep score", default: true } }, values: { score: false }, overrides: { score: false } };
    },
    secrets: async (who: string, id: string) => {
      assert.deepEqual([who, id], [editor, bot.id]);
      return { mine: true, available: true, secrets: [{ name: "MY_KEY", hosts: ["private.example"], inBody: true }] };
    },
    webhooks: { list: forbidden("webhooks") }, profiles: { get: forbidden("look") },
    permissions: forbidden("invite"), madeWithViews: forbidden("wallet"), listVersions: async () => [],
  } as unknown as Bots;
  t.mock.method(Sharing.prototype, "view", async (who: string) => {
    assert.equal(who, editor);
    return { role: "collaborator", owner: { name: "Ada" }, collaborators: [{ name: "Leo", username: "leo" }],
      invites: [{ username: "owner-only-invite" }] };
  });
  const deps = { db: {} as BotPageDeps["db"], publicUrl, bots, paidCredits, madeWithOff: true,
    publicLinks: { view: forbidden("public link") }, apps: { owned: forbidden("Discord app") } as unknown as BotPageDeps["apps"],
    creditLedger: { today: forbidden("credits") } };
  const result = await botPageView(deps, { bot, person: editor, access: { ...ownerAccess, role: "collaborator" } });
  assert.deepEqual(calls, []);
  assert.deepEqual(result.app, { name: "Mochi App", status: "ready" });
  assert.deepEqual(result.secrets, { names: ["MY_KEY"], link: botPageUrl(publicUrl, bot.id, "secrets") });
  assert.equal(result.channels.servers, 0);
  assert.deepEqual(result.editors, { owner: "Ada", editors: [{ name: "Leo", username: "leo" }], you: "editor",
    link: botPageUrl(publicUrl, bot.id, "editors"), historyLink: botPageUrl(publicUrl, bot.id, "history") });
  for (const value of ["owner-only-invite", "Private status", "Someone else’s server", server, "tab=share", "add-editor", "open=name", "open=app",
    "one-screen", "developers/applications", "open=profile", "open=picture", "open=more", '"sharedAi"', '"madeWith"', 'private.example', '"inBody"', '"webhooks"']) {
    assert.ok(!JSON.stringify(result).includes(value), value);
  }
});
