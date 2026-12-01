import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { ApiError, type TierLimitDetail } from "../src/api/http.ts";
import { compilePages, customPagePaths } from "../src/api/pages.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import { Sharing } from "../src/api/sharing.ts";
import { parseCreditSkus, type PaidCredits } from "../src/app/credit-skus.ts";
import { FOUNDER_IDS } from "../src/app/founders.ts";
import { productOptionsFromEnv } from "../src/app/product-env.ts";
import { Schedules } from "../src/app/schedules.ts";
import { resolveDbPlanTier, TierGates, TierLimitError } from "../src/app/tier-gates.ts";
import { Versions } from "../src/app/versions.ts";
import { transaction, type Db } from "../src/db.ts";
import { DiscordApps, HostError, PgBotDirectory } from "../src/discord/index.ts";
import { createDirectoryHotCache } from "../src/discord/pg-directory.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { tierLimitWords } from "../src/shared/tier-limit-words.ts";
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

function isTierRefusal(err: unknown): err is TierLimitError {
  if (!(err instanceof TierLimitError)) return false;
  assert.equal(err.message, tierLimitWords(err.tierLimit));
  return true;
}

async function denied(call: () => Promise<unknown>, detail: TierLimitDetail) {
  takeLimitHits();
  await assert.rejects(call, (err: unknown) => {
    assert.ok(isTierRefusal(err));
    assert.deepEqual(err.tierLimit, detail);
    assert.equal(err.code, "tier_limit");
    assert.equal(err.status, 402);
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
      if (gated) await assert.rejects(invite, isTierRefusal);
      else await invite();
    }
  }
});

for (const tier of PLAN_TIERS) test(`${tier} limits apply only to additions`, async () => {
  let count = 0;
  let released = false;
  const db = { query: async (query: string) => query.startsWith("select 1 from bot_releases")
    ? { rowCount: released ? 1 : 0 }
    : { rows: [{ owner: user, paused: false, n: count }] } } as unknown as Db;
  const gates = new TierGates({ db, mode: "on", resolveTier: async () => tier });
  const limits = {
    free: { maxLiveBots: 1, maxByobApps: 1, maxServersPerBot: null, maxSchedulesPerBot: 3, maxPagesPerBot: 2, maxCollaboratorsPerBot: 0 },
    plus: { maxLiveBots: 5, maxByobApps: 5, maxServersPerBot: null, maxSchedulesPerBot: 25, maxPagesPerBot: 10, maxCollaboratorsPerBot: 1 },
    pro: { maxLiveBots: 15, maxByobApps: 15, maxServersPerBot: null, maxSchedulesPerBot: 100, maxPagesPerBot: 10, maxCollaboratorsPerBot: 5 },
  }[tier];
  const next = tier === "free" ? "plus" : tier === "plus" ? "pro" : null;
  const check = async (resource: TierLimitDetail["resource"], limit: number, call: (used: number) => Promise<void>, requiredTier: TierLimitDetail["requiredTier"] = next) => {
    if (limit > 0) { count = limit - 1; await call(count); }
    count = limit;
    await denied(() => call(count), { resource, tier, requiredTier, limit, current: count,
      adding: 1, needed: 1, upgradeTier: requiredTier, upgradeNeeded: requiredTier ? 0 : null });
  };
  await check("bot", limits.maxLiveBots, () => gates.assertCanGoLive(bot));
  released = true;
  await check("bot", limits.maxLiveBots, () => gates.assertCanUnpauseBot(user, bot));
  await check("byob", limits.maxByobApps, used => gates.assertCanConnectByobApp(user, used));
  assert.equal(tierLimits(tier).maxServersPerBot, limits.maxServersPerBot);
  count = 1000;
  await gates.assertCanBindNewServer(user, bot, "guild");
  await check("schedule", limits.maxSchedulesPerBot, used => gates.assertCanAddSchedule(user, bot, used));
  await check("collaborator", limits.maxCollaboratorsPerBot, used => gates.assertCanInviteCollaborator(user, bot, used));
  await check("page", limits.maxPagesPerBot, used => gates.assertCanAddCustomPages(user, bot, Object.keys(filesOf(used + 1)), new Set(Object.keys(filesOf(used)))), tier === "free" ? "plus" : null);
  if (tier === "pro") await gates.assertCanEnablePublicLink(user, bot);
  else await denied(() => gates.assertCanEnablePublicLink(user, bot), { resource: "public_link", tier, requiredTier: "pro", limit: 0, current: 0,
    adding: 1, needed: 1, upgradeTier: "pro", upgradeNeeded: 0 });

  const files = filesOf(limits.maxPagesPerBot + 1);
  const existing = new Set(customPagePaths(files));
  await gates.assertCanAddCustomPages(user, bot, [...existing], existing);
  assert.deepEqual(compilePages(files, {}, { maxPages: limits.maxPagesPerBot, existingPages: existing }).problems, []);
  assert.equal(compilePages(files, {}, { maxPages: limits.maxPagesPerBot }).problems[0]?.code, "pages_limit");
});

test("unpausing one more bot on Free with 17 live bots explains both ways to make room", async () => {
  const db = { query: async () => ({ rowCount: 1, rows: [{ n: 17 }] }) } as unknown as Db;
  const gates = new TierGates({ db, mode: "on", resolveTier: async () => "free" });
  await assert.rejects(() => gates.assertCanUnpauseBot(user, bot), (err: unknown) => {
    assert.ok(isTierRefusal(err));
    assert.deepEqual(err.tierLimit, {
      resource: "bot", tier: "free", requiredTier: null, limit: 1, current: 17,
      adding: 1, needed: 17, upgradeTier: "pro", upgradeNeeded: 3,
    });
    assert.equal(err.message, "You have 17 live bots, over your Free plan limit of 1. Existing bots stay online. Pause 17 bots to make room, or upgrade to camelBot Pro and pause 3.");
    return true;
  });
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

test("/api/me says how many own apps count and the plan's limit on another", async t => {
  const getMe = async (config: Partial<ApiConfig>) => {
    const response = await api(config)(new Request(publicUrl + "/api/me"));
    assert.equal(response?.status, 200);
    return response!.json();
  };
  const apps = { usage: async (owner: string) => { assert.equal(owner, user); return { counted: 1, unused: 0 }; } } as DiscordApps;
  for (const [mode, tier, limit] of [["on", "free", 1], ["on", "plus", 5], ["on", "pro", 15], ["off", "free", null], ["team", "free", null]] as const) {
    const tierGates = new TierGates({ mode, db: {} as Db, resolveTier: async () => tier });
    assert.deepEqual((await getMe({ apps, tierGates })).ownApps, { counted: 1, unused: 0, limit });
  }
  // A founder's own apps have no plan limit, so the web shows no plan badge on them.
  const founderApps = { usage: async () => ({ counted: 30, unused: 0 }) } as unknown as DiscordApps;
  const gatesOn = new TierGates({ mode: "on", db: {} as Db, resolveTier: async () => "free" });
  const founder = await api({ apps: founderApps, tierGates: gatesOn }, FOUNDER_IDS[0])(new Request(publicUrl + "/api/me"));
  assert.deepEqual((await founder!.json()).ownApps, { counted: 30, unused: 0, limit: null });
  assert.equal("ownApps" in await getMe({}), false);
  const log = t.mock.method(console, "error", () => {});
  const failed = { usage: async () => { throw new Error("offline"); } } as unknown as DiscordApps;
  assert.equal("ownApps" in await getMe({ apps: failed }), false);
  assert.deepEqual(log.mock.calls.map(call => JSON.parse(call.arguments[0])), [{ type: "own_apps_read_failed", user, error: "offline" }]);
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
  const handle = api({ bots: { create: () => gates.assertCanConnectByobApp(user, 1) } as unknown as Bots });
  const res = await handle(new Request(publicUrl + "/api/bots", { method: "POST",
    headers: { origin: publicUrl, "x-requested-with": "fetch", "content-type": "application/json" },
    body: JSON.stringify({ name: "test-bot", description: "Saves notes" }) }));
  assert.equal(res?.status, 402);
  const { error } = await res!.json();
  const detail: TierLimitDetail = { resource: "byob", tier: "free", requiredTier: "plus", limit: 1, current: 1,
    adding: 1, needed: 1, upgradeTier: "plus", upgradeNeeded: 0 };
  assert.deepEqual(error, { code: "tier_limit", message: tierLimitWords(detail), ...detail });
});

test("database gates grandfather existing resources through the service entry points", async t => {
  const db = (await testDatabase()).pool();
  let tier: PlanTier = "free";
  const editor = "100000000000000002";
  const gates = new TierGates({ db, mode: "on", resolveTier: async owner => owner === editor ? "pro" : tier });
  const directory = new PgBotDirectory(db);
  const versions = new Versions(db);
  const schedules = new Schedules(db, { tierGates: gates });
  await db.query("insert into users (id, name) values ($1, 'Owner'), ($2, 'Editor')", [user, editor]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2), ('older', $2)", [bot, user]);
  await directory.createBot({ id: bot, name: "notes" });
  await db.query("insert into bot_shares (bot) values ($1)", [bot]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, editor]);
  let files = filesOf(3);
  let manifest: BotManifest = { storage: "server" };
  const drafts = {
    saved: async () => ({ files, snapshot: "head" }),
    restore: async () => 1,
    repoClient: { ls: async (_repo: string, { at }: { at: string }) => {
      assert.equal(at, "accepted");
      return { entries: [{ type: "file", path: "/ui/page-2.tsx" }] };
    } },
    withReleaseSnapshot: async (_bot: string, _files: unknown, _snapshot: unknown, work: (pin: () => Promise<string>) => Promise<unknown>) => work(async () => "head"),
  };
  const registrar = { syncGuild: async () => ({}), registerBot: async () => [] };
  // Runs where Node's and the Workers' release do their own work (agents, commands) between Bots.release's first
  // live-bot check and the locked one in the release transaction.
  let beforeLockedCheck: ((bot: string) => Promise<unknown>) | undefined;
  const deps = { db, tierGates: gates, admin: { directory, registrar },
    rest: { within() { return this; }, get: async () => [{ id: channel, name: "general", type: 0 }] }, drafts, versions,
    dispatcher: { preview: async () => ({ outcome: { ok: true, wallMs: 1, logs: [] }, actions: [] }) },
    builds: { typecheck: async () => [] }, release: async (id: string, version: number, base?: number, actor?: string) => {
      await beforeLockedCheck?.(id);
      await transaction(db, async sql => {
        await gates.assertCanGoLive(id, sql, actor);
        await versions.release(id, version, sql, base);
      });
    },
  } as unknown as BotsDeps;
  const bots = new Bots(deps);
  t.mock.method(bots, "get", async (_owner: string, id: string) => ({ id }));
  t.mock.method(bots, "bundle", async () => ({ ok: true, script: "", manifest, pages: compilePages(files, manifest).pages, handlers: [], warnings: [] }));
  t.mock.method(bots, "listVersions", async () => []);

  await t.test("draft creation, builds and previews stay available at the live bot limit", async () => {
    const older = await versions.create("older", "", manifest);
    await versions.release("older", older.version);
    for (const name of ["draft-one", "draft-two", "draft-three"]) {
      const draft = await bots.create(user, { name, description: "A draft" });
      const code = { files: { "bot.ts": "export default { message() {} }" }, problems: [], ignored: [] };
      assert.equal((await bots.check(draft.id, code)).ok, true);
      const preview = await bots.preview({ id: user, name: "Owner" }, draft.id, { kind: "tool", tool: "preview" }, { draft: code });
      assert.equal(preview.outcome?.ok, true);
      assert.equal(await versions.released(draft.id), null);
    }
  });

  await t.test("only a first unpaused release or resuming a released bot takes a live place", async () => {
    const ownerWords = "You've reached your Free plan limit of 1 live bot. Existing bots stay online. Upgrade to camelBot Plus for up to 5, or camelBot Pro for up to 15.";
    const editorWords = "This counts toward the owner's plan, which has no room for another live bot. Ask the owner to make room or upgrade their plan.";
    const refusal = (by: string) => (error: unknown) => {
      assert.ok(isTierRefusal(error));
      assert.equal(error.message, by === editor ? editorWords : ownerWords);
      assert.equal(error.tierLimit.editor, by === editor ? true : undefined);
      assert.equal(error.tierLimit.tier, "free");
      assert.equal(error.tierLimit.current, 1);
      return true;
    };
    for (const by of [user, editor]) await assert.rejects(bots.release(bot, undefined, by), refusal(by));
    assert.equal((await db.query("select 1 from bot_versions where bot = $1", [bot])).rowCount, 0);

    await bots.update(user, bot, { paused: true });
    await bots.update(editor, bot, { paused: false });
    await bots.update(user, bot, { paused: true });
    const script = 'var __bot = { manifest: { storage: "server" }, default: { message() {} } };';
    const first = await versions.create(bot, script, manifest, { snapshot: "snap_first", pages: compilePages(filesOf(2), manifest).pages });
    await bots.release(bot, first.version, editor);
    for (const by of [user, editor]) await assert.rejects(bots.update(by, bot, { paused: false }), refusal(by));
    await assert.rejects(bots.update(user, bot, { name: "renamed", paused: false }), refusal(user));
    assert.equal((await directory.bot(bot))?.name, "notes");

    await bots.update(user, "older", { paused: true });
    await bots.update(editor, bot, { paused: false });
    // Grandfather another live bot. Neither republishing nor rolling back needs a second place.
    await db.query("update app_bots set paused = false where bot = 'older'");
    await bots.release(bot, first.version, editor);
    await bots.rollback(bot, first.version, editor);
    assert.equal((await versions.released(bot))?.version, first.version + 1);
  });

  await t.test("a first release and an unpause compete for one owner's last place", async () => {
    const owner = "race-owner";
    await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
    await db.query("insert into app_bots (bot, owner, paused) values ('new-live', $1, false), ('resume', $1, true)", [owner]);
    for (const id of ["new-live", "resume"]) await versions.create(id, "", manifest);
    await versions.release("resume", 1);
    const attempts = await Promise.allSettled([
      bots.release("new-live", 1, owner),
      bots.update(owner, "resume", { paused: false }),
    ]);
    assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
    const refusal = attempts.find(a => a.status === "rejected");
    assert.ok(refusal?.status === "rejected" && isTierRefusal(refusal.reason));
    assert.equal(refusal.reason.tierLimit.current, 1);
    const { rows } = await db.query("select b.bot from app_bots b join bot_releases using (bot) where owner = $1 and not paused", [owner]);
    assert.equal(rows.length, 1);
  });

  await t.test("a rename with a resume that loses the last live place keeps the name, records it, and stays paused", async t => {
    // Node's directory, and the Workers' with its per-isolate profile cache.
    for (const [i, dir] of [new PgBotDirectory(db), new PgBotDirectory(db, undefined, db, createDirectoryHotCache())].entries()) {
      const owner = `rename-owner-${i}`, resumed = `rename-${i}`, other = `rename-other-${i}`;
      await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
      await db.query("insert into app_bots (bot, owner, paused) values ($1, $3, true), ($2, $3, true)", [resumed, other, owner]);
      for (const id of [resumed, other]) {
        await dir.createBot({ id, name: id });
        await versions.create(id, "", manifest);
        await versions.release(id, 1);
      }
      const racing = new Bots({ ...deps, admin: { ...deps.admin, directory: dir } });
      t.mock.method(racing, "get", async (_owner: string, id: string) => ({ id }));
      // Past the rename's first live-bot check, as it is about to save the profile, the owner's other bot resumes.
      const manifestOf = dir.manifest.bind(dir);
      let raced = false;
      t.mock.method(dir, "manifest", async (id: string) => {
        if (id === resumed && !raced) {
          raced = true;
          await racing.update(owner, other, { paused: false });
        }
        return manifestOf(id);
      });
      assert.equal((await dir.bot(resumed))?.name, resumed);
      await assert.rejects(racing.update(owner, resumed, { name: "renamed", paused: false }), (error: unknown) => {
        assert.ok(isTierRefusal(error));
        assert.deepEqual([error.status, error.code, error.tierLimit.resource, error.tierLimit.current], [402, "tier_limit", "bot", 1]);
        return true;
      });
      assert.ok(raced);
      assert.equal((await dir.bot(resumed))?.name, "renamed");
      assert.deepEqual((await db.query("select b.name, a.paused from discord_bots b join app_bots a using (bot) where bot = $1", [resumed])).rows,
        [{ name: "renamed", paused: true }]);
      assert.deepEqual((await db.query("select kind, detail from bot_changes where bot = $1 order by id", [resumed])).rows,
        [{ kind: "renamed", detail: { name: { from: resumed, to: "renamed" } } }]);
    }
  });

  await t.test("a labelled publish that loses the last live place gives its label back", async () => {
    const owner = "label-owner", saved = files;
    files = {};
    try {
      await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
      await db.query("insert into app_bots (bot, owner, paused) values ('label-a', $1, false), ('label-b', $1, false)", [owner]);
      // Both pass the first check and make their labelled version before either reaches the locked one.
      let arrived = 0, go!: () => void;
      const both = new Promise<void>(resolve => { go = resolve; });
      beforeLockedCheck = async () => { if (++arrived === 2) go(); await both; };
      // A release that fails before the hook lets the other one go too, so a failure here can't hang the file.
      const attempts = await Promise.allSettled(["label-a", "label-b"].map(id => bots.release(id, undefined, owner, undefined, "launch").finally(() => go())));
      beforeLockedCheck = undefined;
      assert.equal(arrived, 2);
      assert.equal(attempts.filter(attempt => attempt.status === "fulfilled").length, 1);
      const lost = attempts.findIndex(attempt => attempt.status === "rejected");
      assert.ok(isTierRefusal((attempts[lost] as PromiseRejectedResult).reason));
      const [winner, loser] = lost === 0 ? ["label-b", "label-a"] : ["label-a", "label-b"];
      const versionsOf = async (id: string) => (await db.query(`select v.version, v.label, r.version is not null as released
        from bot_versions v left join bot_releases r on r.bot = v.bot and r.version = v.version where v.bot = $1 order by v.version`, [id])).rows;
      assert.deepEqual(await versionsOf(winner), [{ version: 1, label: "launch", released: true }]);
      assert.deepEqual(await versionsOf(loser), [{ version: 1, label: null, released: false }]);

      // Once there is room, the same labelled publish works.
      await bots.update(owner, winner, { paused: true });
      await bots.release(loser, undefined, owner, undefined, "launch");
      assert.deepEqual(await versionsOf(loser), [{ version: 1, label: null, released: false }, { version: 2, label: "launch", released: true }]);
      await bots.update(owner, loser, { paused: true });
    } finally {
      beforeLockedCheck = undefined;
      files = saved;
    }
  });

  await t.test("a rollback or a labelled re-release that loses the last live place publishes nothing and keeps the label", async () => {
    const owner = "rollback-owner";
    await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
    await db.query("insert into app_bots (bot, owner, paused) values ('roll', $1, false), ('roll-other', $1, true)", [owner]);
    const script = 'var __bot = { manifest: { storage: "server" }, default: { message() {} } };';
    await versions.create("roll", script, manifest, { snapshot: "snap_roll", label: "first" });
    await versions.create("roll-other", "", manifest);
    await versions.release("roll-other", 1);
    const labelOfFirst = async () => (await db.query("select label from bot_versions where bot = 'roll' and version = 1")).rows[0].label;
    // The owner's other bot resumes once the request is past its first check.
    const takeLastPlace = async (id: string) => {
      if (id !== "roll") return;
      beforeLockedCheck = undefined;
      await bots.update(owner, "roll-other", { paused: false });
    };
    try {
      beforeLockedCheck = takeLastPlace;
      await assert.rejects(bots.rollback("roll", 1, owner), isTierRefusal);
      assert.equal(await versions.released("roll"), null);

      await bots.update(owner, "roll-other", { paused: true });
      beforeLockedCheck = takeLastPlace;
      await assert.rejects(bots.release("roll", 1, owner, undefined, "launch"), isTierRefusal);
      assert.equal(await versions.released("roll"), null);
      assert.equal(await labelOfFirst(), "first");

      await bots.update(owner, "roll-other", { paused: true });
      await bots.rollback("roll", 1, owner);
      assert.deepEqual((await db.query("select v.rolled_back_from from bot_releases r join bot_versions v using (bot, version) where r.bot = 'roll'")).rows,
        [{ rolled_back_from: 1 }]);
      assert.equal(await labelOfFirst(), "first");
    } finally {
      beforeLockedCheck = undefined;
    }
  });

  await t.test("Free allows new servers past eleven and changes to existing bindings", async () => {
    for (let i = 1; i <= 11; i++) await directory.bind(bot, `guild-${i}`, [oldChannel]);
    await bots.bind(bot, "guild-1", channel);
    assert.deepEqual((await directory.binding(bot, "guild-1"))?.channels.sort(), [oldChannel, channel]);
    await bots.bind(bot, "guild-12", channel);
    assert.deepEqual((await directory.binding(bot, "guild-12"))?.channels, [channel]);
  });

  await t.test("Free allows one app, including reconnects and token rotation, and Plus allows a second", async () => {
    const apps = new DiscordApps({ db, publicUrl, sharedApplicationId: "shared", tierGates: gates,
      vault: { seal: async () => "sealed", open: async () => "test" } });
    let id = "100000000000000003";
    t.mock.method(apps, "inspect", async () => ({ applicationId: id, botUserId: id, name: "notes", publicKey: "a".repeat(64),
      avatar: null, banner: null, description: "", flags: 0, interactionsEndpointUrl: apps.interactionsUrl(id) }));
    const token = ["a".repeat(20), "bbbb", "c".repeat(24)].join(".");
    await apps.connect(user, token);
    await apps.connect(user, token, id);
    await apps.connect(user, token);
    assert.equal((await db.query("select token_generation from discord_apps where application_id = $1", [id])).rows[0].token_generation, 3);
    id = "100000000000000004";
    await denied(() => apps.connect(user, token), { resource: "byob", tier: "free", requiredTier: "plus", limit: 1, current: 1,
      adding: 1, needed: 1, upgradeTier: "plus", upgradeNeeded: 0 });
    tier = "plus";
    assert.equal((await apps.connect(user, token)).applicationId, id);
    tier = "free";
  });

  await t.test("a public link can be kept and reset after a downgrade", async () => {
    const links = new PublicLinks({ db, bots, publicUrl, tierGates: gates });
    await assert.rejects(links.turnOn(bot, user), isTierRefusal);
    await assert.rejects(links.turnOn(bot, editor), { message: "Public install links need the bot's owner to have camelBot Pro." });
    tier = "pro";
    const on = await links.turnOn(bot, user);
    tier = "free";
    assert.equal((await links.turnOn(bot, user)).url, on.url);
    const code = new URL(on.url!).pathname.split("/").at(-1)!;
    const grant = { expires: Date.now() + 60_000, permissions: 0n };
    await links.installed(code, "guild-13", { id: "stranger", name: "stranger" }, grant.expires);
    await links.bind(code, "guild-13", channel, false, grant);
    assert.deepEqual((await directory.binding(bot, "guild-13"))?.channels, [channel]);
    const reset = await links.turnOn(bot, user, true);
    assert.equal(reset.on, true);
    assert.notEqual(reset.url, on.url);
  });

  await t.test("only the owner and editors see tier details when a bot reaches a limit", async () => {
    const check = (actor: string | null) => gates.check("bot", user, bot, "free", 1, 1, db, actor);
    for (const actor of ["stranger", null]) {
      takeLimitHits();
      await assert.rejects(check(actor), (error: unknown) => {
        assert.ok(error instanceof ApiError && !(error instanceof TierLimitError));
        assert.deepEqual([error.status, error.code, error.message, error.tierLimit],
          [409, "bot_at_limit", "This bot can't take on more right now.", undefined]);
        return true;
      });
      assert.deepEqual(takeLimitHits().map(hit => [hit.limit, hit.n]), [["tier_bot", 1]]);
    }
    await denied(() => check(editor), { resource: "bot", tier: "free", requiredTier: "plus", limit: 1, current: 1,
      adding: 1, needed: 1, upgradeTier: "plus", upgradeNeeded: 0, editor: true });
  });

  await t.test("accepted draft paths and released pages can be edited above the current cap", async () => {
    await db.query("update app_bots set repo_id = 'repo', saved_snapshot = 'accepted' where bot = $1", [bot]);
    assert.ok((await bots.saveDraft(bot, files, { id: "accepted" })).saved);
    await bots.release(bot);
    files = filesOf(4);
    await db.query("update app_bots set saved_snapshot = 'accepted' where bot = $1", [bot]);
    await assert.rejects(bots.saveDraft(bot, files, { id: "new" }), isTierRefusal);
    await assert.rejects(bots.saveDraft(bot, files, { id: "new" }, editor),
      { message: "This counts toward the owner's plan, which allows 2 custom pages per bot. Combine or remove 2 pages to make room. Or ask the owner to upgrade their plan." });
    await assert.rejects(bots.release(bot), isTierRefusal);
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
    await assert.rejects(schedules.every(bot, "dynamic", 120_000, undefined, "two"), (err: unknown) => {
      assert.ok(err instanceof HostError && "tierLimit" in err);
      const detail: TierLimitDetail = { resource: "schedule", tier: "free", requiredTier: "plus", limit: 3, current: 4,
        adding: 1, needed: 2, upgradeTier: "plus", upgradeNeeded: 0 };
      assert.deepEqual(err.tierLimit, detail);
      assert.equal(err.message, tierLimitWords(detail));
      return true;
    });
    await schedules.sync(bot, manifest);
    await bots.release(bot);
    manifest = { storage: "server", schedules: specs("core:sweep", "one", "two", "three", "four") };
    const editorSchedule = { message: "This counts toward the owner's plan, which allows 3 repeating schedules per bot. Remove 2 repeating schedules to make room. Or ask the owner to upgrade their plan." };
    await assert.rejects(bots.release(bot, undefined, editor), editorSchedule);
    await assert.rejects(schedules.sync(bot, manifest, db, editor), editorSchedule);
    await assert.rejects(schedules.sync(bot, manifest), isTierRefusal);
    await assert.rejects(bots.release(bot), isTierRefusal);
    await schedules.sync(bot, { schedules: specs("core:sweep", "one", "four") });
  });

  await t.test("active invites count once per username, expired invites free a seat, and editors retain access", async () => {
    await db.query("delete from bot_collaborators where bot = $1 and person = $2", [bot, editor]);
    const sharing = new Sharing({ db, publicUrl, tierGates: gates });
    await db.query("insert into bot_shares (bot) values ($1) on conflict do nothing", [bot]);
    tier = "plus";
    await sharing.invite(user, bot, { username: "guest" });
    await sharing.invite(user, bot, { username: "@Guest" });
    await assert.rejects(sharing.invite(user, bot, { username: "another" }), isTierRefusal);
    await db.query("update bot_invites set expires_at = now() where bot = $1", [bot]);
    await sharing.invite(user, bot, { username: "another" });
    await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, editor]);
    tier = "free";
    assert.equal((await sharing.access(editor, bot)).role, "collaborator");
    await assert.rejects(sharing.invite(user, bot, { username: "third" }), isTierRefusal);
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
  const bots = new Bots({ db, tierGates: gates, versions, drafts: {}, release: (id: string, version: number) => versions.release(id, version),
    admin: { directory, registrar: { syncGuild: async () => ({}) } },
    rest: { get: async () => [{ id: channel, name: "general", type: 0 }] },
  } as unknown as BotsDeps);
  t.mock.method(bots, "get", async (_owner: string, id: string) => ({ id }));
  await db.query("insert into users(id, name) values ($1, 'Founder')", [owner]);
  const active = ["active-1", "active-2", "active-3", "active-4", "active-5"];
  await db.query("insert into app_bots(bot, owner) select unnest($1::text[]), $2", [active, owner]);
  await db.query("insert into app_bots(bot, owner, paused) values ($1, $2, true)", [bot, owner]);
  await directory.createBot({ id: bot, name: "notes" });
  for (const id of [...active, bot]) {
    await versions.create(id, "", { storage: "server" });
    await versions.release(id, 1);
  }
  const sixth = await bots.create(owner, { name: "sixth", description: "Keeps notes." });
  await versions.create(sixth.id, "", { storage: "server" });
  await bots.release(sixth.id, 1, owner);
  await bots.update(owner, bot, { paused: false });
  assert.equal((await db.query("select count(*)::int as n from app_bots join bot_releases using (bot) where owner = $1 and not paused", [owner])).rows[0].n, 7);

  const apps = new DiscordApps({ db, publicUrl, sharedApplicationId: "shared", tierGates: gates,
    vault: { seal: async () => "sealed", open: async () => "test" } });
  let appId = "";
  t.mock.method(apps, "inspect", async () => ({ applicationId: appId, botUserId: appId, name: "notes", publicKey: "a".repeat(64),
    avatar: null, banner: null, description: "", flags: 0, interactionsEndpointUrl: apps.interactionsUrl(appId) }));
  for (let i = 1; i <= 6; i++) {
    tier = i <= 2 ? "free" : "plus";
    appId = `10000000000000000${i}`;
    await apps.connect(owner, ["a".repeat(20), "bbbb", "c".repeat(24)].join("."));
    assert.equal(await apps.counted(owner), i);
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
