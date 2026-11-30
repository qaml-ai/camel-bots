import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { type TierLimitDetail } from "../src/api/http.ts";
import { compilePages, customPagePaths } from "../src/api/pages.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import { Sharing } from "../src/api/sharing.ts";
import { parseCreditSkus, type PaidCredits } from "../src/app/credit-skus.ts";
import { FOUNDER_IDS } from "../src/app/founders.ts";
import { productOptionsFromEnv } from "../src/app/product-env.ts";
import { Schedules } from "../src/app/schedules.ts";
import { resolveDbPlanTier, TierGates, TierLimitError } from "../src/app/tier-gates.ts";
import { Versions } from "../src/app/versions.ts";
import type { Db } from "../src/db.ts";
import { DiscordApps, HostError, PgBotDirectory } from "../src/discord/index.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { PLAN_TIERS, tierLimits, type PlanTier } from "../src/shared/tiers.ts";
import type { BotManifest } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const user = "100000000000000001", bot = "b0000000000000001";
const channel = "200000000000000002", oldChannel = "200000000000000001";
const publicUrl = "https://bots.example";
const page = 'import { Page, Text } from "@camel/ui"; export default <Page title="Hello"><Text>Hello</Text></Page>;';
const filesOf = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`ui/page-${i}.tsx`, page]));
const skus = "pack500:100000000000000501,pack1000:100000000000000502,pack2500:100000000000000503,plan:100000000000000504";
const proSku = "100000000000000505";

async function denied(call: () => Promise<unknown>, detail: TierLimitDetail) {
  takeLimitHits();
  await assert.rejects(call, (err: unknown) => {
    assert.ok(err instanceof TierLimitError);
    assert.deepEqual(err.tierLimit, detail);
    assert.equal(err.code, "tier_limit");
    assert.equal(err.status, 402);
    assert.ok(err.message.length > 0);
    return true;
  });
  assert.deepEqual(takeLimitHits().map(hit => [hit.limit, hit.n]), [[`tier_${detail.resource}`, 1]]);
}

test("rollout uses TIER_GATES and gates only pw_ accounts in team mode and exempts founders in every mode", async () => {
  assert.equal(productOptionsFromEnv({}).tierGates, "off");
  assert.equal(productOptionsFromEnv({ TIER_GATES: "on" }).tierCapacity, "off");
  for (const mode of ["off", "team", "on"] as const) {
    const capacity = productOptionsFromEnv({ TIER_CAPACITY: mode });
    assert.equal(capacity.tierCapacity, mode);
    assert.equal(capacity.tierGates, "off");
    const gates = new TierGates({ db: {} as Db, mode: productOptionsFromEnv({ TIER_GATES: mode }).tierGates,
      resolveTier: async () => "free" });
    for (const owner of ["teammate", "pw_test", "regular", ...FOUNDER_IDS]) {
      const gated = !FOUNDER_IDS.includes(owner) && (mode === "on" || (mode === "team" && owner === "pw_test"));
      assert.equal(gates.covered(owner), gated);
      const invite = () => gates.assertCanInviteCollaborator(owner, bot, 0);
      if (gated) await assert.rejects(invite, TierLimitError);
      else await invite();
    }
  }
});

for (const tier of PLAN_TIERS) test(`${tier} limits apply only to additions`, async () => {
  let count = 0;
  const db = { query: async () => ({ rows: [{ n: count }] }) } as unknown as Db;
  const gates = new TierGates({ db, mode: "on", resolveTier: async () => tier });
  const limits = {
    free: { maxLiveBots: 1, maxByobApps: 0, maxServersPerBot: 10, maxSchedulesPerBot: 3, maxPagesPerBot: 2, maxCollaboratorsPerBot: 0 },
    plus: { maxLiveBots: 3, maxByobApps: 1, maxServersPerBot: null, maxSchedulesPerBot: 25, maxPagesPerBot: 10, maxCollaboratorsPerBot: 1 },
    pro: { maxLiveBots: 10, maxByobApps: 5, maxServersPerBot: null, maxSchedulesPerBot: 100, maxPagesPerBot: 10, maxCollaboratorsPerBot: 5 },
  }[tier];
  const next = tier === "free" ? "plus" : tier === "plus" ? "pro" : null;
  const check = async (resource: TierLimitDetail["resource"], limit: number, call: (used: number) => Promise<void>, requiredTier: TierLimitDetail["requiredTier"] = next) => {
    if (limit > 0) { count = limit - 1; await call(count); }
    count = limit;
    await denied(() => call(count), { resource, tier, requiredTier, limit, current: count });
  };
  await check("bot", limits.maxLiveBots, () => gates.assertCanCreateBot(user));
  await check("bot", limits.maxLiveBots, () => gates.assertCanUnpauseBot(user, bot));
  await check("byob", limits.maxByobApps, used => gates.assertCanConnectByobApp(user, used));
  if (limits.maxServersPerBot !== null) await check("server", limits.maxServersPerBot, () => gates.assertCanBindNewServer(user, bot, "guild"));
  else { count = 1000; await gates.assertCanBindNewServer(user, bot, "guild"); }
  await check("schedule", limits.maxSchedulesPerBot, used => gates.assertCanAddSchedule(user, bot, used));
  await check("collaborator", limits.maxCollaboratorsPerBot, used => gates.assertCanInviteCollaborator(user, bot, used));
  await check("page", limits.maxPagesPerBot, used => gates.assertCanAddCustomPages(user, bot, Object.keys(filesOf(used + 1)), new Set(Object.keys(filesOf(used)))), tier === "free" ? "plus" : null);
  if (tier === "pro") await gates.assertCanEnablePublicLink(user, bot);
  else await denied(() => gates.assertCanEnablePublicLink(user, bot), { resource: "public_link", tier, requiredTier: "pro", limit: 0, current: 0 });

  const files = filesOf(limits.maxPagesPerBot + 1);
  const existing = new Set(customPagePaths(files));
  await gates.assertCanAddCustomPages(user, bot, [...existing], existing);
  assert.deepEqual(compilePages(files, {}, { maxPages: limits.maxPagesPerBot, existingPages: existing }).problems, []);
  assert.equal(compilePages(files, {}, { maxPages: limits.maxPagesPerBot }).problems[0]?.code, "pages_limit");
});

const api = (config: Partial<ApiConfig>, owner = user) => createApi({
  auth: { session: async () => ({ user: { id: owner, name: "Ana", avatarUrl: null } }),
    account: async () => ({ email: null, notifyOffline: true, notifyTips: true, notifyReferrals: true,
      notifyCreditsLow: false, termsAgreed: true, termsChanged: false, communityCard: null, announcements: [] }) },
  bots: {}, directory: {}, ideas: {}, publicUrl, discord: { clientId: "1", clientSecret: "test" }, ...config,
} as ApiConfig);

test("/api/me exposes effective limits, paid tier and provider, and only configured products", async () => {
  for (const tier of PLAN_TIERS) {
    const paidCredits: PaidCredits = { skus: parseCreditSkus(tier === "pro" ? `${skus},pro:${proSku}` : skus)!,
      applicationId: "1", spend: async () => false,
      wallet: async () => ({ credits: 4, plan: tier === "free" ? null : { tier, provider: "discord", left: 4, renewsAt: null, endsAt: null } }) };
    const handle = api({ paidCredits });
    const res = await handle(new Request(publicUrl + "/api/me"));
    assert.equal(res?.status, 200);
    const body = await res!.json();
    assert.equal("unlimited" in body, false);
    assert.deepEqual([body.tier, body.tierLimits, body.credits.plan], [tier, tierLimits(tier), (await paidCredits.wallet(user)).plan]);
    assert.equal("pro" in body.credits.products, tier === "pro");
    if (tier === "pro") assert.ok(body.credits.products.pro.endsWith("/" + proSku));
  }
});

test("/api/me gives each founder the unlimited flag on their actual tier", async () => {
  for (const owner of FOUNDER_IDS) {
    const res = await api({}, owner)(new Request(publicUrl + "/api/me"));
    assert.equal(res?.status, 200);
    const body = await res!.json();
    assert.equal(body.unlimited, true);
    assert.equal(body.tier, "free");
  }
});

test("the API returns structured 402 tier limits", async () => {
  const gates = new TierGates({ mode: "on", db: {} as Db, resolveTier: async () => "free" });
  const handle = api({ bots: { create: () => gates.assertCanConnectByobApp(user, 0) } as unknown as Bots });
  const res = await handle(new Request(publicUrl + "/api/bots", { method: "POST",
    headers: { origin: publicUrl, "x-requested-with": "fetch", "content-type": "application/json" },
    body: JSON.stringify({ name: "test-bot", description: "Saves notes" }) }));
  assert.equal(res?.status, 402);
  const { error } = await res!.json();
  const detail: TierLimitDetail = { resource: "byob", tier: "free", requiredTier: "plus", limit: 0, current: 0 };
  assert.deepEqual(error, { code: "tier_limit", message: error.message, ...detail });
  assert.ok(error.message.length > 0);
});

test("database gates grandfather existing resources through the service entry points", async t => {
  const db = (await testDatabase()).pool();
  let tier: PlanTier = "free";
  const gates = new TierGates({ db, mode: "on", resolveTier: async () => tier });
  const directory = new PgBotDirectory(db);
  const versions = new Versions(db);
  const schedules = new Schedules(db, { tierGates: gates });
  const editor = "100000000000000002";
  await db.query("insert into users (id, name) values ($1, 'Owner'), ($2, 'Editor')", [user, editor]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2), ('older', $2)", [bot, user]);
  await directory.createBot({ id: bot, name: "notes" });
  let files = filesOf(3);
  let manifest: BotManifest = { storage: "server" };
  const drafts = {
    saved: async () => ({ files, snapshot: "head" }),
    repoClient: { ls: async (_repo: string, { at }: { at: string }) => {
      assert.equal(at, "accepted");
      return { entries: [{ type: "file", path: "/ui/page-2.tsx" }] };
    } },
    withReleaseSnapshot: async (_bot: string, _files: unknown, _snapshot: unknown, work: (pin: () => Promise<string>) => Promise<unknown>) => work(async () => "head"),
  };
  const bots = new Bots({ db, tierGates: gates, admin: { directory, registrar: { syncGuild: async () => ({}) } },
    rest: { get: async () => [{ id: channel, name: "general", type: 0 }] }, drafts, versions,
    builds: { typecheck: async () => [] }, release: async (id: string, version: number) => { await versions.release(id, version); },
  } as unknown as BotsDeps);
  t.mock.method(bots, "get", async () => ({ id: bot }));
  t.mock.method(bots, "bundle", async () => ({ ok: true, script: "", manifest, pages: compilePages(files, manifest).pages, handlers: [], warnings: [] }));
  t.mock.method(bots, "listVersions", async () => []);

  await t.test("editing, pausing and publishing over-cap bots remain available", async () => {
    await assert.rejects(bots.create(user, { name: "new-bot", description: "" }), TierLimitError);
    await bots.update(user, bot, { avatarEmoji: "🌵", paused: false });
    await bots.update(user, bot, { paused: true });
    await assert.rejects(bots.update(user, bot, { name: "renamed", paused: false }), TierLimitError);
    assert.equal((await directory.bot(bot))?.name, "notes");
    const first = await versions.create(bot, "", manifest, { pages: compilePages(filesOf(2), manifest).pages });
    await bots.release(bot, first.version);
    assert.equal((await versions.released(bot))?.version, first.version);
  });

  await t.test("new servers are gated, changing an existing binding still works", async () => {
    for (let i = 1; i <= 11; i++) await directory.bind(bot, `guild-${i}`, [oldChannel]);
    await bots.bind(bot, "guild-1", channel);
    assert.deepEqual((await directory.binding(bot, "guild-1"))?.channels.sort(), [oldChannel, channel]);
    await assert.rejects(bots.bind(bot, "guild-12", channel), TierLimitError);
    assert.equal(await directory.binding(bot, "guild-12"), null);
  });

  await t.test("reconnecting and rotating an existing app bypass the BYOB limit", async () => {
    const apps = new DiscordApps({ db, publicUrl, sharedApplicationId: "shared", tierGates: gates,
      vault: { seal: async () => "sealed", open: async () => "test" } });
    let id = "100000000000000003";
    t.mock.method(apps, "inspect", async () => ({ applicationId: id, botUserId: id, name: "notes", publicKey: "a".repeat(64),
      avatar: null, banner: null, description: "", flags: 0, interactionsEndpointUrl: apps.interactionsUrl(id) }));
    const token = ["a".repeat(20), "bbbb", "c".repeat(24)].join(".");
    await assert.rejects(apps.connect(user, token), TierLimitError);
    tier = "plus";
    await apps.connect(user, token);
    tier = "free";
    await apps.connect(user, token, id);
    await apps.connect(user, token);
    assert.equal((await db.query("select token_generation from discord_apps where application_id = $1", [id])).rows[0].token_generation, 3);
    id = "100000000000000004";
    await assert.rejects(apps.connect(user, token), TierLimitError);
  });

  await t.test("a public link can be kept and reset after a downgrade", async () => {
    const links = new PublicLinks({ db, bots, publicUrl, tierGates: gates });
    await assert.rejects(links.turnOn(bot, user), TierLimitError);
    tier = "pro";
    const on = await links.turnOn(bot, user);
    tier = "free";
    assert.equal((await links.turnOn(bot, user)).url, on.url);
    const reset = await links.turnOn(bot, user, true);
    assert.equal(reset.on, true);
    assert.notEqual(reset.url, on.url);
  });

  await t.test("accepted draft paths and released pages can be edited above the current cap", async () => {
    await db.query("update app_bots set repo_id = 'repo', saved_snapshot = 'accepted' where bot = $1", [bot]);
    assert.ok((await bots.saveDraft(bot, files, { id: "accepted" })).saved);
    await bots.release(bot);
    files = filesOf(4);
    await db.query("update app_bots set saved_snapshot = 'accepted' where bot = $1", [bot]);
    await assert.rejects(bots.saveDraft(bot, files, { id: "new" }), TierLimitError);
    await assert.rejects(bots.release(bot), TierLimitError);
    files = {};
  });

  await t.test("dynamic schedules, manifest sync and release share the cap while alarms and core:sweep are exempt", async () => {
    const specs = (...names: string[]) => names.map(name => ({ name, every: 60_000 }));
    tier = "pro";
    await schedules.every(bot, "dynamic", 60_000, undefined, "one");
    await schedules.at(bot, "alarm", 60_000);
    manifest = { storage: "server", schedules: specs("core:sweep", "one", "two", "three") };
    await schedules.sync(bot, manifest);
    tier = "free";
    await schedules.every(bot, "dynamic", 120_000, undefined, "one");
    await assert.rejects(schedules.every(bot, "dynamic", 120_000, undefined, "two"), (err: unknown) =>
      err instanceof HostError && "tierLimit" in err && (err.tierLimit as TierLimitDetail).resource === "schedule");
    await schedules.sync(bot, manifest);
    await bots.release(bot);
    manifest = { storage: "server", schedules: specs("core:sweep", "one", "two", "three", "four") };
    await assert.rejects(schedules.sync(bot, manifest), TierLimitError);
    await assert.rejects(bots.release(bot), TierLimitError);
    await schedules.sync(bot, { schedules: specs("core:sweep", "one", "four") });
  });

  await t.test("active invites count once per username, expired invites free a seat, and editors retain access", async () => {
    const sharing = new Sharing({ db, publicUrl, tierGates: gates });
    await db.query("insert into bot_shares (bot) values ($1) on conflict do nothing", [bot]);
    tier = "plus";
    await sharing.invite(user, bot, { username: "guest" });
    await sharing.invite(user, bot, { username: "@Guest" });
    await assert.rejects(sharing.invite(user, bot, { username: "another" }), TierLimitError);
    await db.query("update bot_invites set expires_at = now() where bot = $1", [bot]);
    await sharing.invite(user, bot, { username: "another" });
    await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, editor]);
    tier = "free";
    assert.equal((await sharing.access(editor, bot)).role, "collaborator");
    await assert.rejects(sharing.invite(user, bot, { username: "third" }), TierLimitError);
  });

  await t.test("a wallet failure falls back to the highest entitlement still paid through", async () => {
    const fallback = new TierGates({ db, mode: "off", paidCredits: { wallet: async () => { throw new Error("offline"); } } as unknown as PaidCredits });
    await db.query(`insert into credit_purchases (entitlement, owner, sku, product, type, subscription)
      values ('plus', $1, '1', 'plan', 5, 's1'), ('pro', $1, '2', 'pro', 5, 's2')`, [user]);
    assert.equal(await fallback.tierOf(user), "pro");
    await db.query("insert into credit_subscriptions (subscription, owner, status, period_end, tier) values ('s2', $1, 2, now() - interval '1 minute', 'pro')", [user]);
    assert.equal(await fallback.tierOf(user), "plus");
    await db.query("update credit_purchases set deleted = true where entitlement = 'plus'");
    assert.equal(await resolveDbPlanTier(db, user), "free");
  });
});

test("a founder can add resources past the plan limits through the services", async t => {
  const owner = FOUNDER_IDS[0];
  const db = (await testDatabase()).pool();
  let tier: PlanTier = "plus";
  const gates = new TierGates({ db, mode: "on", resolveTier: async () => tier });
  const directory = new PgBotDirectory(db);
  const versions = new Versions(db);
  const bots = new Bots({ db, tierGates: gates, versions, admin: { directory, registrar: { syncGuild: async () => ({}) } },
    rest: { get: async () => [{ id: channel, name: "general", type: 0 }] },
  } as unknown as BotsDeps);
  t.mock.method(bots, "get", async () => ({ id: bot }));
  await db.query("insert into users(id, name) values ($1, 'Founder')", [owner]);
  await db.query("insert into app_bots(bot, owner) select 'active-' || i, $1 from generate_series(1, 3) i", [owner]);
  await bots.create(owner, { name: "fourth", description: "Keeps notes." });
  await db.query("insert into app_bots(bot, owner, paused) values ($1, $2, true)", [bot, owner]);
  await directory.createBot({ id: bot, name: "notes" });
  await bots.update(owner, bot, { paused: false });
  assert.equal((await db.query("select count(*)::int as n from app_bots where owner=$1 and not paused", [owner])).rows[0].n, 5);

  const apps = new DiscordApps({ db, publicUrl, sharedApplicationId: "shared", tierGates: gates,
    vault: { seal: async () => "sealed", open: async () => "test" } });
  for (const id of ["100000000000000003", "100000000000000004"]) {
    t.mock.method(apps, "inspect", async () => ({ applicationId: id, botUserId: id, name: "notes", publicKey: "a".repeat(64),
      avatar: null, banner: null, description: "", flags: 0, interactionsEndpointUrl: apps.interactionsUrl(id) }));
    await apps.connect(owner, ["a".repeat(20), "bbbb", "c".repeat(24)].join("."));
  }

  tier = "free";
  for (let i = 1; i <= 10; i++) await directory.bind(bot, `guild-${i}`, [oldChannel]);
  await bots.bind(bot, "guild-11", channel);
  assert.deepEqual((await directory.binding(bot, "guild-11"))?.channels, [channel]);
  tier = "plus";

  const schedules = new Schedules(db, { tierGates: gates });
  const manifest = { storage: "server" as const, schedules: Array.from({ length: 26 }, (_, i) => ({ name: `clock-${i}`, every: 60_000 })) };
  await schedules.sync(bot, manifest);
  await schedules.every(bot, "extra", 60_000);
  // Free allows 2 pages; Plus and Pro allow 10, which is also every bot's own most (PAGE_LIMITS.pages), a platform limit.
  tier = "free";
  const files = { ...filesOf(3), "bot.ts": 'export const manifest = {storage:"server"}; export default {message() {}};' };
  assert.ok((await bots.saveDraft(bot, files, { id: "head" })).saved);
  const bundle = await bots.bundle(bot, files);
  assert.ok(bundle.ok);
  assert.equal(bundle.pages.length, 3);
  const version = await versions.create(bot, bundle.script, manifest, { pages: bundle.pages });
  await versions.release(bot, version.version);
  tier = "plus";

  const sharing = new Sharing({ db, publicUrl, tierGates: gates });
  for (const username of ["first", "second"]) await sharing.invite(owner, bot, { username });
  const links = new PublicLinks({ db, bots, publicUrl, tierGates: gates });
  assert.equal((await links.turnOn(bot, owner)).on, true);
});
