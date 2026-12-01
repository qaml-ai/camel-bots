import { BotAgents, dailyLimit } from "../src/app/agents.ts";
import { classifyFailure, kindKey } from "../src/ops/heal.ts";
import { FREE_TIER } from "../src/shared/free-tier.ts";
import { REFERRAL_CREDITS, REFERRAL_COPY } from "../src/shared/referral-copy.ts";
import { REWARDS, REWARD_COPY } from "../src/shared/rewards.ts";
import { FREE_CREDIT_DAYS } from "../src/shared/rewards.ts";
// What people read about paid credits (docs/paid-credits.md) where they meet them: camel-builder's free AI used up (its
// words, the same in DMs, the web and the ChatGPT app), what camel-builder is told, a worker's line,
// the owner notice of a bot's free AI used, and /api/me's credits (which never wait long on camelRun). No database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApi, WALLET_WAIT_MS, type ApiConfig } from "../src/api/api.ts";
import { builderDayUsed, builderFreeLow, builderFreeUsed, creditsNote, creditsNoteV2, dailyBuilderLimit } from "../src/api/builder.ts";
import { DAILY_BACK, aiBack, aiBackAt, botAiRefusal, botAiUsed, listenUsed, nextUtcMonthStart, previewAiUsed, utcDate, voicePreviewsUsed } from "../src/app/ai-back.ts";
import { HostError } from "../src/discord/manage.ts";
import { CamelRunAi } from "../src/app/ai.ts";
import { CamelRunError } from "../src/app/camelrun.ts";
import { BUILDER_BUCKET, EndUserCredits } from "../src/app/credits.ts";
import { PreviewRuns } from "../src/app/preview-runs.ts";
import { Turns } from "../src/app/turns.ts";
import type { Db } from "../src/db.ts";
import type { AgentEvent, ScheduleEvent } from "../src/types.ts";
import { aboutMessages } from "../src/shared/paywall.ts";
import { TIER_LIMITS } from "../src/shared/tiers.ts";
import { Auth } from "../src/api/auth.ts";
import { BuilderDm } from "../src/app/builder-dm.ts";
import { parseCreditSkus, storeUrl, type PaidCredits, type Wallet } from "../src/app/credit-skus.ts";
import { freeAiNotice } from "../src/ops/owner-notices.ts";

const SKUS = parseCreditSkus("pack500:100000000000000501,pack1000:100000000000000502,pack2500:100000000000000503,plan:100000000000000504")!;
const APP = "100000000000000777";
const paid = (wallet: (owner: string) => Promise<Wallet>): PaidCredits => ({ skus: SKUS, applicationId: APP, wallet, spend: async () => false });
const STORE = storeUrl(APP);
const products = Object.fromEntries(Object.entries(SKUS.sku).map(([product, sku]) => [product, storeUrl(APP, sku)]));
/** 19:00 UTC: five hours to midnight. */
const at19 = Date.UTC(2026, 9, 28, 19);

test("camel-builder's free AI used up: buy credits or wait for midnight; the daily limit's words while paid credits are off", () => {
  assert.equal(builderFreeUsed(at19), "camel-builder's free AI for today is used up. It comes back at midnight UTC (in 5 hours), or buy credits to keep going.");
  const on = paid(async () => ({ credits: 0, plan: null }));
  assert.equal(builderDayUsed(on, 50, at19), builderFreeUsed(at19));
  assert.equal(builderDayUsed(undefined, 50, at19), dailyBuilderLimit(50, at19));
});

test("camel-builder's free AI nearly used up: about how much is left, when it comes back, and buying credits", () => {
  assert.equal(builderFreeLow(at19), "About 4 messages of today's free AI left. It comes back at midnight UTC (in 5 hours), or buy credits to keep going.");
});

test("camel-builder is told the code-defined free amounts, where credits are bought, and never to promise free AI", () => {
  const note = creditsNote(APP, { builderUsd: 1, botUsd: 1 });
  assert.ok(note.includes(`${FREE_TIER.builderCredits} credits of yours (about 7 messages), ${FREE_TIER.firstDaysCredits} on a person's first two days, and ${FREE_TIER.botCredits} credits shared by all the person's bots`));
  const other = creditsNote(APP, { builderUsd: 2, botUsd: 0.5 });
  assert.equal(other, note);
  assert.match(other, /1,050 credits are \$9\.99/);
  assert.match(note, /voice calls/);
  assert.ok(note.includes("- Past that, credits keep you and all their bots going. They work as soon as they're bought, are used after the free AI, and last until they run out."));
  assert.ok(note.includes(`- The free AI is always used first, for you and for the shared bots pool. After it, the credits that end soonest go first: plan credits (camelBot Plus or Pro) end with the month, and free credits last ${FREE_CREDIT_DAYS} days. Bought packs go last, because they never expire.`));
  assert.ok(note.includes(STORE));
  assert.match(note, /1,050 credits are \$9\.99/);
  assert.match(note, /the account menu \(their avatar\) has Buy credits/);
  assert.match(note, /Never promise free AI you can't give/);
  assert.doesNotMatch(note, /markup|allowance|bucket/i);
  assert.doesNotMatch(note, /invite/i);
  const invites = creditsNote(APP, { builderUsd: 1, botUsd: 1 }, true);
  assert.match(invites, /`\/camel invite`/);
  assert.match(invites, /say credits, invites and the Get free credits page/);
  assert.match(invites, /\/free-credits/);
  assert.ok(invites.includes(`Free credits, from invites or earned, last ${FREE_CREDIT_DAYS} days.`));
  assert.match(invites, /never push them to add a bot to servers just for credits/);
});

test("monthly free AI: camel-builder's used-up and low words name the 1st, a paid plan's its renewal or no date", () => {
  const nov30 = Date.UTC(2026, 10, 30, 21);
  const month = { period: "month" as const, at: nextUtcMonthStart(nov30) };
  assert.equal(utcDate(month.at), "December 1");
  assert.equal(builderFreeUsed(nov30, month), "Your free AI for this month is used up. It comes back on December 1, or buy credits to keep going.");
  assert.equal(builderFreeUsed(nov30, { period: "plan", at: Date.UTC(2026, 11, 14, 8) }), "You're out of credits. Your plan's credits renew on December 14, or buy credits to keep going.");
  assert.equal(builderFreeUsed(nov30, { period: "plan", at: null }), "You're out of credits. Buy credits to keep going.");
  assert.equal(builderFreeLow(nov30, month), "About 4 messages of this month's free AI left. It comes back on December 1, or buy credits to keep going.");
  assert.equal(builderFreeLow(nov30, { period: "plan", at: null }), null);
  // Daily words as before, and the default.
  assert.equal(builderFreeUsed(at19, DAILY_BACK), builderFreeUsed(at19));
  assert.equal(builderDayUsed(paid(async () => ({ credits: 0, plan: null })), 50, nov30, month), builderFreeUsed(nov30, month));
  assert.equal(nextUtcMonthStart(Date.UTC(2026, 11, 31, 23, 59)), Date.UTC(2027, 0, 1));
});

test("monthly free AI: a bot's AI, listening and voice previews refused say the 1st, a plan holder's when they have more", async () => {
  const month = { period: "month" as const, at: Date.UTC(2026, 11, 1) };
  const plan = { period: "plan" as const, at: null };
  assert.equal(botAiUsed(DAILY_BACK), "This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.");
  assert.equal(botAiUsed(month), "This bot's owner has used this month's free AI for their bots. It comes back on December 1, or as soon as they buy credits.");
  assert.equal(botAiUsed(plan), "This bot's owner has used all their AI credits. It comes back as soon as they have more.");
  assert.equal(listenUsed(month), "This bot's owner has used this month's free AI for their bots and has no credits left. Listening comes back on December 1, or as soon as they buy credits.");
  assert.equal(listenUsed(plan), "This bot's owner has used all their AI credits. Listening comes back as soon as they have more.");
  assert.equal(voicePreviewsUsed(DAILY_BACK), "Your camel-builder budget for today is used up: previews come back tomorrow (midnight UTC)");
  assert.equal(voicePreviewsUsed(month), "Your free AI for this month is used up. Voice previews come back on December 1, or as soon as you buy credits.");
  assert.equal(voicePreviewsUsed(plan), "You're out of credits. Voice previews come back as soon as you have more.");
  // The self-healer leaves them alone, as it does the daily words.
  for (const words of [botAiUsed(DAILY_BACK), botAiUsed(month), botAiUsed(plan), listenUsed(month), listenUsed(plan)]) {
    assert.equal(kindKey(classifyFailure("code", words)), "not_fixable:ai_budget", words);
  }
  // Not covered by the monthly free tier: the day. Covered: a wallet's plan says when it renews; none, the 1st.
  const db = {} as never;
  assert.deepEqual(await aiBack(db, "u", false), DAILY_BACK);
  assert.deepEqual(await aiBack(db, "u", true, Date.UTC(2026, 10, 30), null), { period: "month", at: Date.UTC(2026, 11, 1) });
  assert.deepEqual(await aiBack(db, "u", true, Date.UTC(2026, 10, 30), { renewsAt: "2026-12-14T08:00:00.000Z" }), { period: "plan", at: Date.parse("2026-12-14T08:00:00.000Z") });
  assert.deepEqual(await aiBack(db, "u", true, Date.UTC(2026, 10, 30), { renewsAt: null }), { period: "plan", at: null });
});

test("a bot's refusal carries the automatic reset named in its message when known", async () => {
  const now = Date.UTC(2026, 11, 31);
  assert.equal(aiBackAt(DAILY_BACK, now), Date.UTC(2027, 0, 1));
  const renewsAt = "2027-01-14T08:35:00Z";
  const renewal = botAiRefusal(await aiBack({} as never, "owner", true, now, { renewsAt }), now);
  assert.equal(renewal.limit, "day");
  assert.equal(renewal.message, "This bot's owner has used all their AI credits. It comes back on January 14, or as soon as they buy credits.");
  assert.equal(renewal.backAt, Date.parse(renewsAt));
  assert.equal("backAt" in botAiRefusal({ period: "plan", at: null }, now), false);
  const unreadable = { query: async () => { throw new Error("Tier lookup failed"); } };
  const fallback = botAiRefusal(await aiBack(unreadable as never, "owner", true, now), now);
  assert.equal(fallback.message, botAiUsed({ period: "month", at: Date.UTC(2027, 0, 1) }));
  assert.equal("backAt" in fallback, false);
  for (const invalid of [NaN, Infinity, -Infinity]) assert.equal("backAt" in new HostError("used", "day", invalid), false);
  assert.equal("backAt" in new HostError("other error", undefined, now), false);
});

const previewAt = Date.UTC(2026, 10, 30, 22);
const preview = { owner: "preview-owner", actor: "person", generation: 1, code: "draft" } as const;
const previewMonthUsed = "Your free AI for this month is used up, so AI in previews is paused. It comes back on December 1, or as soon as you buy credits.";
const previewPlanUsed = "You've used all your AI credits, so AI in previews is paused. It comes back as soon as you have more.";
const previewRefusal = { endUser: preview.owner, bucket: BUILDER_BUCKET, reason: "balance", message: "This end user is out of credit" } as const;
const previewCamelRun = { url: "https://run.example", apiKey: "test", fetch: async () => Response.json({ id: "agent" }) };

function previewDb(tier: "plus" | null, other: (sql: string, values: unknown[]) => object[] = () => []): Db {
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith("select to_regclass")) return { rows: [{ ok: true }] };
    if (sql.startsWith("select (select case when p.product")) return { rows: [{ tier }] };
    return { rows: other(sql.trim(), values) };
  };
  return { query, connect: async () => ({ query, release() {} }) } as unknown as Db;
}

function previewCredits(db: Db) {
  return new EndUserCredits({ db, camelRun: previewCamelRun, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1, monthlyFreeTier: "team", team: [preview.owner] });
}

test("AI in previews uses the same daily words and gives the date when monthly credits come back", () => {
  assert.equal(previewAiUsed(DAILY_BACK, previewAt), "camel-builder's own daily limit (separate from your bots' AI budget), which pays for AI in previews, is used up. It resets in 2 hours.");
  assert.equal(previewAiUsed({ period: "month", at: Date.UTC(2026, 11, 1) }), previewMonthUsed);
  assert.equal(previewAiUsed({ period: "plan", at: Date.UTC(2026, 11, 14) }), "You've used all your AI credits, so AI in previews is paused. It comes back on December 14, or as soon as you buy credits.");
  assert.equal(previewAiUsed({ period: "plan", at: null }), previewPlanUsed);
});

test("ctx.ai refused in a preview uses the preview owner's monthly Free words", async t => {
  t.mock.method(Date, "now", () => previewAt);
  t.mock.method(console, "error", () => {});
  const db = previewDb(null);
  const credits = previewCredits(db);
  const refusal = t.mock.method(credits, "refusal", async () => previewRefusal);
  const ai = new CamelRunAi({ db, ...previewCamelRun, dailyUsd: 1, credits });
  await assert.rejects(ai.run({ bot: "test-bot", preview }, { prompt: "hello" }), { message: previewMonthUsed, limit: "day" });
  assert.deepEqual(refusal.mock.calls[0]?.arguments, [preview.owner, BUILDER_BUCKET]);
});

test("preview agent sends refused locally or by camelRun use the preview owner's plan words", async t => {
  t.mock.method(console, "error", () => {});
  const db = previewDb("plus", sql => {
    if (sql.startsWith("select count(")) return [{ n: 0 }];
    if (sql.startsWith("insert into preview_runs")) return [{ seq: 1 }];
    return [];
  });
  let allowed = false;
  const credits = previewCredits(db);
  t.mock.method(credits, "remaining", async () => ({ allowed, enabled: false, rawUsd: 0 }));
  const agents = new BotAgents({
    db, credits, versions: {} as never, node: "test", dailyUsd: 1, runs: new PreviewRuns(db), camelRun: previewCamelRun,
  });
  const prompt = t.mock.method(agents.camelRun, "prompt", async () => {
    throw new CamelRunError(402, previewRefusal.message, "END_USER_CREDIT");
  });
  const at = Date.now();
  const event: ScheduleEvent = { kind: "schedule", bot: "test-bot", name: "ask", at, scheduledAt: at, firedAt: at, guild: null, channel: null, user: null };
  const send = () => agents.sendPreview({ bot: event.bot, event, preview, manifest: { agents: { helper: { instructions: "Help." } } }, name: null, key: "one", text: "hello", options: {} });
  await assert.rejects(send(), { message: previewPlanUsed, limit: "day" });
  assert.equal(prompt.mock.callCount(), 0);
  allowed = true;
  await assert.rejects(send(), { message: previewPlanUsed, limit: "day" });
  assert.equal(prompt.mock.callCount(), 1);
});

test("a preview turn ending for the owner's AI budget delivers the monthly Free words", async t => {
  t.mock.method(Date, "now", () => previewAt);
  const row = { id: "turn", bot: "test-bot", name: "helper", key: "one", agent_id: "agent", state: "running", budget_usd: "0.25", preview: { ...preview, run: 1 }, created_at: new Date(previewAt) };
  const db = previewDb(null, (sql, values) => {
    if (sql.startsWith("update bot_agent_turns") && sql.includes("set lease_node")) return [row];
    if (sql.startsWith("update bot_agent_turns set state = 'ended'")) return [{ ...row, outcome: JSON.parse(values[2] as string) }];
    return [];
  });
  const credits = previewCredits(db);
  const agents = new BotAgents({ db, versions: {} as never, node: "test", dailyUsd: 1, camelRun: previewCamelRun });
  t.mock.method(agents.camelRun, "request", async () => ({ id: row.id, state: "completed", outcome: { result: { code: "end_user_credit" } } }));
  let delivered: AgentEvent["error"];
  const turns = new Turns({
    db, agents, node: "test", dailyUsd: 1, directory: {} as never, credits,
    dispatch: async () => assert.fail("expected preview delivery"), discord: async () => assert.fail("expected no stream"),
    previewDeliver: async event => { delivered = event.error; return { ran: false, reason: "test" }; },
  });
  assert.equal(await turns.runOne(row.id), "done");
  assert.deepEqual(delivered, { code: "budget", limit: "day", message: previewMonthUsed });
});

test("with the monthly free tier on, camel-builder is told each plan, its limits, packs and where to buy, all from the tiers", () => {
  const plans = { web: "bots.example", limits: true };
  for (const note of [creditsNote(APP, { builderUsd: 1, botUsd: 1 }, true, true, plans), creditsNoteV2(APP, true, true, plans)]) {
    assert.match(note, /^## Plans, free AI and credits\n/);
    assert.ok(note.includes(`- Free plan: ${TIER_LIMITS.free.monthlyCredits} free AI credits a UTC month (about ${aboutMessages(TIER_LIMITS.free.monthlyCredits)} of your messages), shared by you and all the person's bots`), note);
    assert.ok(note.includes("It comes back at 00:00 UTC on the 1st, and what's left doesn't carry over."));
    assert.ok(note.includes(`New accounts also get ${TIER_LIMITS.free.welcomeCredits} welcome credits once, which last ${TIER_LIMITS.free.welcomeDays} days.`));
    assert.ok(note.includes("- camelBot Plus is $9.99 a month for 1,000 credits a month, and camelBot Pro is $19.99 a month for 2,200. A plan's credits replace the free AI, come each month on its renewal date, and end with that month."));
    assert.ok(note.includes("live bots (published and not paused) 1 / 5 / 15; their own Discord apps 1 / 5 / 15; servers per bot unlimited / unlimited / unlimited; repeating schedules per bot 3 / 25 / 100; custom pages per bot 2 / 10 / 10; collaborators per bot 0 / 1 / 5; no \"Made with camelAI\" line on 0 / 5 / all bots; public install links no / no / yes; bot database Standard / High (4× the storage, 5× the traffic) / Scale (16× the storage, 20× the traffic)."));
    assert.ok(note.includes("- Packs never expire: 500 credits for $4.99, 1,050 for $9.99, 2,650 for $24.99."));
    assert.ok(note.includes(`camelBot's buy buttons in their DMs, or its store: ${STORE}) or on the web at bots.example (Buy credits in the account menu, by card, Apple Pay, Google Pay, Link or USDC). The prices are the same in both.`));
    assert.match(note, /pause a live bot with `update_bot`/);
    assert.match(note, /without pushing/);
    assert.match(note, /Never promise free AI you can't give/);
    assert.match(note, /500 credits a month/);
    assert.doesNotMatch(note, /midnight|every UTC day|first two days|Daily free/i);
    assert.doesNotMatch(note, /markup|allowance|bucket/i);
  }
  // Without the plans' limits on (TIER_GATES off), no limits to explain.
  const noLimits = creditsNoteV2(APP, false, false, { web: "bots.example", limits: false });
  assert.doesNotMatch(noLimits, /live bots|pause a live bot/);
  assert.match(noLimits, /camelBot Pro is \$19\.99 a month/);
  // Without plans (the monthly free tier off or for the team only), the daily note.
  assert.match(creditsNoteV2(APP), /^## Free AI and credits\n- Daily free AI/);
});

test("a worker stopped for credit says camel-builder's AI is used up while paid credits are on, the daily limit while off", () => {
  const ended = (result: Record<string, unknown>, paidOn: boolean) => BuilderDm.workerStatus("dice", { id: "r", state: "completed", status: "failed", outcome: { result } }, paidOn);
  assert.equal(ended({ stopped: "spend_limit", code: "end_user_credit", reason: "balance" }, true), "⏹ **@dice**: stopped, camel-builder's AI is used up for now");
  assert.equal(ended({ code: "end_user_credit", reason: "balance", error: "This end user has used today's allowance" }, true), "⏹ **@dice**: stopped, camel-builder's AI is used up for now");
  assert.equal(ended({ stopped: "spend_limit" }, false), "⏹ **@dice**: stopped, camel-builder's own daily limit is used up");
  // The tenant's monthly cap is not the person's day: no "AI for today", even with paid credits on.
  assert.equal(ended({ stopped: "spend_limit", limit: "tenant" }, true), "⏹ **@dice**: stopped, camel-builder's own daily limit is used up");
});

test("a bot's free AI used: the owner's words, the email's Buy credits, and a DM without the link (its buttons carry it)", () => {
  const notice = freeAiNotice(0, STORE, "https://bots.example", false, at19);
  assert.equal(notice.subject, "Your bots used today's free AI.");
  assert.ok(notice.text.startsWith("**Your bots used today's free AI.**\nAI replies are off until it comes back in 5h, or until you buy credits."));
  assert.ok(notice.text.includes(`Buy credits: ${STORE}`));
  assert.ok(notice.html.includes(STORE));
  assert.ok(!notice.dm.includes(STORE));
  assert.match(notice.dm, /turn off "Tell me when a bot has a problem"\.$/);
});

/** createApi with a signed-in person and `paidCredits`: /api/me as the web app reads it. */
function me(paidCredits?: PaidCredits) {
  const SESSION = { user: { id: "100000000000000001", name: "Ana", avatarUrl: null } };
  const config = {
    auth: {
      session: async () => SESSION,
      account: async () => ({ email: null, emailSource: null, notifyOffline: true, notifyTips: true, notifyReferrals: true, notifyCreditsLow: false, termsAgreed: true, termsChanged: false, communityCard: null, announcements: [] }),
    },
    bots: {}, ideas: {}, directory: {},
    publicUrl: "https://bots.example",
    discord: { clientId: "1", clientSecret: "s" },
    ...(paidCredits ? { paidCredits } : {}),
  } as unknown as ApiConfig;
  const handle = createApi(config);
  return async () => (await (await handle(new Request("https://bots.example/api/me")))!.json()) as Record<string, any>;
}

test("/api/me: no credits while paid credits are off; on, the balance, the plan and the store; camelRun slow or down, the store alone", async () => {
  assert.equal("credits" in await me()(), false);
  const plan: NonNullable<Wallet["plan"]> = { tier: "plus", provider: "discord", left: 300, renewsAt: "2026-11-28T00:00:00.000Z", endsAt: null };
  assert.deepEqual((await me(paid(async () => ({ credits: 1240, plan })))()).credits, { balance: 1240, plan, store: STORE, products });
  assert.deepEqual((await me(paid(async () => { throw new Error("camelRun 503"); }))()).credits, { balance: null, plan: null, store: STORE, products });
  const errors = console.error;
  console.error = () => {};
  try {
    const started = Date.now();
    const late = () => new Promise<Wallet>(resolve => { setTimeout(() => resolve({ credits: 5, plan: null }), WALLET_WAIT_MS + 3_000).unref(); });
    const slow = await me(paid(late))();
    assert.deepEqual(slow.credits, { balance: null, plan: null, store: STORE, products });
    assert.ok(Date.now() - started < WALLET_WAIT_MS + 1_000, "it doesn't wait for camelRun");
  } finally { console.error = errors; }
});

test("DM invites are appended only with referrals and paid credits on, keeping the buy buttons", async () => {
  const invite = REFERRAL_COPY.dayUsed;
  const on = paid(async () => ({ credits: 0, plan: null }));
  type Said = { text: string; components?: unknown[] };
  // dayUsed reads the owner's plan for the buy row (ownerBuyRow): no plan here.
  const db = { query: async () => ({ rows: [], rowCount: 0 }) };
  const said = (dm: BuilderDm, words?: string) => (dm as unknown as { dayUsed(owner: string, words?: string): Promise<Said> }).dayUsed("u1", words);
  const dm = (referrals: boolean) => new BuilderDm({ db, builder: { limits: { dailyUsd: 1 } }, referrals, paidCredits: on, publicUrl: "https://bots.example" } as never);
  const ledger = "Your credits and what used them: <https://bots.example/credits>";
  const told = await said(dm(true));
  assert.ok(told.text.endsWith(`${invite}\n\n${ledger}`));
  assert.equal(told.components?.length, 1);
  // The usual way there: a refusal, with camel-builder's own words for it.
  const refused = await said(dm(true), "camel-builder's free AI for today is used up.");
  assert.equal(refused.text, `camel-builder's free AI for today is used up.\n\n${invite}\n\n${ledger}`);
  assert.equal(refused.components?.length, 1);
  assert.ok(!(await said(dm(false))).text.includes(invite));
  const off = new BuilderDm({ db, builder: { limits: { dailyUsd: 1 } }, referrals: true } as never);
  assert.ok(!(await said(off)).text.includes(invite));
  const notice = freeAiNotice(40, STORE, "https://bots.example", true, at19);
  // Before the line about stopping these messages, and in the buttonless DM too.
  for (const text of [notice.dm, notice.plainDm]) {
    assert.ok(text.includes(invite));
    assert.ok(text.indexOf(invite) < text.indexOf("To stop these messages"));
  }
  assert.ok(!notice.text.includes(invite));
  assert.ok(!notice.text.includes(invite));
  assert.ok(!notice.html.includes(invite));
});

test("POST /api/me/paywall requires a session, checks all enums, and records accepted events", async () => {
  let signedIn = true;
  const recorded: unknown[] = [];
  const auth = { config: { db: { query: async (_sql: string, values: unknown[]) => {
    recorded.push({ kind: values[0], user: values[1], detail: JSON.parse(values[2] as string) });
    return { rows: [], rowCount: 1 };
  } } } } as unknown as Auth;
  const handler = createApi({
    auth: { session: async () => signedIn ? { user: { id: "ana", name: "Ana" } } : null,
      paywall: Auth.prototype.paywall.bind(auth) },
    bots: {}, ideas: {}, directory: {}, publicUrl: "https://bots.example", discord: { clientId: APP, clientSecret: "s" },
  } as unknown as ApiConfig);
  const send = async (data: unknown, userAgent?: string) => handler(new Request("https://bots.example/api/me/paywall", {
    method: "POST", headers: { origin: "https://bots.example", "x-requested-with": "fetch", "content-type": "application/json", ...(userAgent ? { "user-agent": userAgent } : {}) }, body: JSON.stringify(data),
  }));
  const event = { action: "buy", trigger: "byob_limit", product: "plan", placement: "create_flow" };
  const iphoneSafari = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";
  const ok = await send(event, iphoneSafari);
  assert.equal(ok!.status, 200);
  assert.deepEqual(await ok!.json(), { ok: true });
  assert.deepEqual(recorded, [{ kind: "paywall_buy", user: "ana", detail: { trigger: "byob_limit", product: "plan", placement: "create_flow", device: "phone", inApp: null } }]);
  for (const bad of [{ ...event, action: "clicked" }, { ...event, trigger: "unknown" }, { ...event, product: "pack1" }, { ...event, placement: "unknown" }]) assert.equal((await send(bad))!.status, 400);
  assert.equal((await send({ action: "shown", trigger: "out" }))!.status, 200);
  assert.deepEqual(recorded[1], { kind: "paywall_shown", user: "ana", detail: { trigger: "out", device: "unknown", inApp: null } });
  signedIn = false;
  assert.equal((await send(event))!.status, 401);
  assert.equal(recorded.length, 2);
});

test("invite copy pays at the first message, and one-credit rewards use the singular", () => {
  assert.equal(REFERRAL_COPY.discord("https://example/r/A", 0, 3), `**Invite friends to camelBot**\nYour link: https://example/r/A\nWhen a friend makes a new camelBot account with it and sends their first message, you each get ${REFERRAL_CREDITS} credits. You each get ${REWARDS.friend_bot.credits} more when they publish their first bot. Up to 10 friends a month.\nEarned this month: 3 of 10`);
  assert.equal(REFERRAL_COPY.welcome.pending("Alex"), `Welcome! You and Alex each get ${REFERRAL_CREDITS} credits when you send your first message to camel-builder.`);
  for (const text of [REWARD_COPY.first(1, "link"), REWARD_COPY.weekly(1, "link"), REWARD_COPY.maker(1, "link"), REWARD_COPY.friend_bot(1, "link", true), REWARD_COPY.friend_bot(1, "link", false)]) {
    assert.match(text, /1 (?:more )?free credit[. ]/);
    assert.doesNotMatch(text, /1 (?:more )?free credits/);
  }
  const note = creditsNote(APP, { builderUsd: 1, botUsd: 1 }, true, true);
  assert.ok(note.includes(`When a friend makes a new account with their link and sends you their first message, both get ${REFERRAL_CREDITS} credits, and ${REWARDS.friend_bot.credits} more each when the friend publishes their first bot, for up to 10 friends a month.`));
  assert.match(note, /5 times the free AI/);
});


test("the shared-pool refusal names all bots and remains a credit refusal to the healer", () => {
  const words = "This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.";
  assert.equal(dailyLimit(), words);
  assert.equal(kindKey(classifyFailure("code", words)), "not_fixable:ai_budget");
});
