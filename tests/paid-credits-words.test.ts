// What people read about paid credits (docs/paid-credits.md) where they meet them: camel-builder's free AI used up (its
// words by camelRun's reason, the same in DMs, the web and the ChatGPT app), what camel-builder is told, a worker's line,
// the owner notice of a bot's free AI used, and /api/me's credits (which never wait long on camelRun). No database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApi, WALLET_WAIT_MS, type ApiConfig } from "../src/api/api.ts";
import { builderDayUsed, builderFreeUsed, capReached, creditsNote, dailyBuilderLimit } from "../src/api/builder.ts";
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

test("camel-builder's free AI used up: buy credits, or (at the day's cap) that it resets; the daily limit's words while paid credits are off", () => {
  assert.equal(builderFreeUsed("balance", at19), "camel-builder's free AI for today is used up. It comes back at midnight UTC (in 5 hours), or buy credits to keep going.");
  assert.equal(builderFreeUsed(undefined, at19), builderFreeUsed("balance", at19));
  assert.equal(builderFreeUsed("daily_limit", at19), "camel-builder's free AI for today is used up, and you've used 500 credits today, the most a day allows. Both reset at midnight UTC (in 5 hours).");
  assert.equal(builderFreeUsed("bucket_limit", at19), builderFreeUsed("daily_limit", at19));
  assert.deepEqual(["balance", "daily_limit", "bucket_limit", null].map(capReached), [false, true, true, false]);
  const on = paid(async () => ({ credits: 0, plan: null }));
  assert.equal(builderDayUsed(on, "balance", 50, at19), builderFreeUsed("balance", at19));
  assert.equal(builderDayUsed(undefined, "balance", 50, at19), dailyBuilderLimit(50, at19));
});

test("camel-builder is told the free amounts as configured, where credits are bought, and never to promise free AI", () => {
  const note = creditsNote(APP, { builderUsd: 1, botUsd: 1 });
  assert.match(note, /175 credits of yours \(about 20 messages\)/);
  assert.match(note, /175 credits for each of the person's bots/);
  const other = creditsNote(APP, { builderUsd: 2, botUsd: 0.5 });
  assert.match(other, /350 credits of yours \(about 40 messages\) and 88 credits for each of the person's bots/);
  assert.match(other, /1,000 credits are \$9\.99/);
  assert.match(note, /voice calls/);
  assert.ok(note.includes(STORE));
  assert.match(note, /1,000 credits are \$9\.99/);
  assert.match(note, /the account menu \(their avatar\) has Buy credits/);
  assert.match(note, /Never promise free AI you can't give/);
  assert.doesNotMatch(note, /markup|allowance|bucket/i);
  assert.doesNotMatch(note, /invite/i);
  const invites = creditsNote(APP, { builderUsd: 1, botUsd: 1 }, true);
  assert.match(invites, /`\/camel invite`/);
  assert.match(invites, /say credits \(and invites\)/);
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
  const notice = freeAiNotice({ id: "b1", name: "dice" }, STORE, "https://bots.example");
  assert.equal(notice.subject, "@dice used today's free AI");
  assert.ok(notice.text.startsWith("\\@dice used today's free AI. It comes back at midnight UTC. Credits keep it going\\: they're used after the free AI, by all your bots and camel-builder."));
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
      account: async () => ({ email: null, emailSource: null, notifyOffline: true, notifyTips: true, notifyReferrals: true, termsAgreed: true, termsChanged: false, communityCard: null, announcements: [] }),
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
  const plan = { left: 300, renewsAt: "2026-11-28T00:00:00.000Z", endsAt: null };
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

test("DM invites are appended only with referrals on and a free-AI refusal, keeping the buy buttons", () => {
  const invite = "Or invite a friend with `/camel invite` and you both get 500 credits.";
  const on = paid(async () => ({ credits: 0, plan: null }));
  const words = (referrals: boolean, reason: string) => {
    const dm = new BuilderDm({ builder: { limits: { dailyUsd: 1 } }, referrals, paidCredits: on } as never);
    return (dm as unknown as { dayUsed(reason: string): { text: string; components?: unknown[] } }).dayUsed(reason);
  };
  const dm = words(true, "balance");
  assert.ok(dm.text.endsWith(invite));
  assert.equal(dm.components?.length, 1);
  assert.ok(!words(false, "balance").text.includes(invite));
  assert.ok(!words(true, "daily_limit").text.includes(invite));
  assert.ok(!words(true, "bucket_limit").text.includes(invite));
  const off = new BuilderDm({ builder: { limits: { dailyUsd: 1 } }, referrals: true } as never);
  assert.ok(!(off as unknown as { dayUsed(reason: string): { text: string } }).dayUsed("balance").text.includes(invite));
  const notice = freeAiNotice({ id: "b1", name: "dice" }, STORE, "https://bots.example", true);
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
  const send = async (data: unknown) => handler(new Request("https://bots.example/api/me/paywall", {
    method: "POST", headers: { origin: "https://bots.example", "x-requested-with": "fetch", "content-type": "application/json" }, body: JSON.stringify(data),
  }));
  const event = { action: "buy", trigger: "menu", product: "pack500" };
  const ok = await send(event);
  assert.equal(ok!.status, 200);
  assert.deepEqual(await ok!.json(), { ok: true });
  assert.deepEqual(recorded, [{ kind: "paywall_buy", user: "ana", detail: { trigger: "menu", product: "pack500" } }]);
  for (const bad of [{ ...event, action: "clicked" }, { ...event, trigger: "unknown" }, { ...event, product: "pack1" }]) assert.equal((await send(bad))!.status, 400);
  assert.equal((await send({ action: "shown", trigger: "out" }))!.status, 200);
  signedIn = false;
  assert.equal((await send(event))!.status, 401);
  assert.equal(recorded.length, 2);
});
