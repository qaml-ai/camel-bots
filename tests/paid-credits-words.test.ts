import { dailyLimit } from "../src/app/agents.ts";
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
import { builderDayUsed, builderFreeLow, builderFreeUsed, creditsNote, dailyBuilderLimit } from "../src/api/builder.ts";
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
  assert.ok(note.includes(`- The free AI is always used first, for you and for the shared bots pool. After it, the credits that end soonest go first: camelBot Plus credits end with the month, and free credits last ${FREE_CREDIT_DAYS} days. Bought packs go last, because they never expire.`));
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

test("a worker stopped for credit says camel-builder's AI is used up while paid credits are on, the daily limit while off", () => {
  const ended = (result: Record<string, unknown>, paidOn: boolean) => BuilderDm.workerStatus("dice", { id: "r", state: "completed", status: "failed", outcome: { result } }, paidOn);
  assert.equal(ended({ stopped: "spend_limit", code: "end_user_credit", reason: "balance" }, true), "⏹ **@dice**: stopped, camel-builder's AI for today is used up");
  assert.equal(ended({ code: "end_user_credit", reason: "balance", error: "This end user has used today's allowance" }, true), "⏹ **@dice**: stopped, camel-builder's AI for today is used up");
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

test("DM invites are appended only with referrals and paid credits on, keeping the buy buttons", () => {
  const invite = REFERRAL_COPY.dayUsed;
  const on = paid(async () => ({ credits: 0, plan: null }));
  type Said = { text: string; components?: unknown[] };
  const said = (dm: BuilderDm, words?: string) => (dm as unknown as { dayUsed(words?: string): Said }).dayUsed(words);
  const dm = (referrals: boolean) => new BuilderDm({ builder: { limits: { dailyUsd: 1 } }, referrals, paidCredits: on, publicUrl: "https://bots.example" } as never);
  const ledger = "Your credits and what used them: <https://bots.example/credits>";
  const told = said(dm(true));
  assert.ok(told.text.endsWith(`${invite}\n\n${ledger}`));
  assert.equal(told.components?.length, 1);
  // The usual way there: a refusal, with camel-builder's own words for it.
  const refused = said(dm(true), "camel-builder's free AI for today is used up.");
  assert.equal(refused.text, `camel-builder's free AI for today is used up.\n\n${invite}\n\n${ledger}`);
  assert.equal(refused.components?.length, 1);
  assert.ok(!said(dm(false)).text.includes(invite));
  const off = new BuilderDm({ builder: { limits: { dailyUsd: 1 } }, referrals: true } as never);
  assert.ok(!said(off).text.includes(invite));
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
  const event = { action: "buy", trigger: "menu", product: "pack500" };
  const iphoneSafari = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";
  const ok = await send(event, iphoneSafari);
  assert.equal(ok!.status, 200);
  assert.deepEqual(await ok!.json(), { ok: true });
  assert.deepEqual(recorded, [{ kind: "paywall_buy", user: "ana", detail: { trigger: "menu", product: "pack500", device: "phone", inApp: null } }]);
  for (const bad of [{ ...event, action: "clicked" }, { ...event, trigger: "unknown" }, { ...event, product: "pack1" }]) assert.equal((await send(bad))!.status, 400);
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
