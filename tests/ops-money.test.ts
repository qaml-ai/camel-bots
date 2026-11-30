// What paid credits sell and cost (src/ops/money.ts, the ops tool `money`): sales, refunds, plans, buyers, the funnel
// and the line's bots from our records, Postgres only; people's paid spend and balances as the watcher copies them from
// camelRun's end users (captureCreditDays, against a fake of its two reads). Test purchases and the team are left out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KEEP_SHARE, captureCreditDays, moneyReport, type CreditReads } from "../src/ops/money.ts";
import { purchasesReport } from "../src/app/purchases.ts";
import { USAGE_KEY } from "../src/ops/spend.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

const ANA = "400000000000000001", BO = "400000000000000002", CY = "400000000000000003", EVE = "400000000000000004", FAY = "400000000000000005";
const GIL = "400000000000000006", TEAM = "400000000000000009";
const team = [TEAM];
const DAY_MS = 24 * 3600_000;
const dayOf = (back: number) => new Date(Date.now() - back * DAY_MS).toISOString().slice(0, 10);
const ago = (days: number) => `now() - interval '${days} days'`;

async function pack(entitlement: string, owner: string, product: string, back: number, extra: { test?: boolean; granted?: boolean; refunded?: { back: number; clawed: number; owed: number } } = {}) {
  const credits = { pack500: 500, pack1000: 1000, pack2500: 2500 }[product];
  await db.query(`insert into credit_purchases (entitlement, owner, sku, product, type, test, received_at, granted_at, credits, consumed_at)
    values ($1, $2, 'sku', $3, $4, $5, ${ago(back)}, ${extra.granted === false ? "null" : ago(back)}, $6, ${extra.granted === false ? "null" : ago(back)})`,
  [entitlement, owner, product, extra.test ? 4 : 8, extra.test ?? false, extra.granted === false ? null : credits]);
  if (extra.refunded) {
    await db.query(`update credit_purchases set deleted = true, deleted_at = ${ago(extra.refunded.back)}, clawed_back_at = ${ago(extra.refunded.back)},
      clawback = $2, clawed_back = $2, unrecovered = $3 where entitlement = $1`, [entitlement, extra.refunded.clawed * 10_000, extra.refunded.owed * 10_000]);
  }
}

async function plan(entitlement: string, owner: string, subscription: string, months: number[], extra: { endedBack?: number; ending?: boolean; expired?: number } = {}) {
  await db.query(`insert into credit_purchases (entitlement, owner, sku, product, type, test, subscription, received_at, ended_at)
    values ($1, $2, 'plan-sku', 'plan', 8, false, $3, ${ago(Math.max(...months))}, ${extra.endedBack === undefined ? "null" : ago(extra.endedBack)})`, [entitlement, owner, subscription]);
  for (const back of months) {
    await db.query(`insert into credit_plan_months (subscription, period_start, owner, entitlement, credits, granted_at, period_end)
      values ($1, ${ago(back)}, $2, $3, 1250, ${ago(back)}, ${ago(back - 30)})`, [subscription, owner, entitlement]);
  }
  if (extra.expired !== undefined) {
    await db.query(`update credit_plan_months set expired = $2, expired_at = ${ago(extra.endedBack ?? 0)} where subscription = $1`, [subscription, extra.expired * 10_000]);
  }
  await db.query("insert into credit_subscriptions (subscription, owner, status, period_end) values ($1, $2, $3, now() + interval '20 days')", [subscription, owner, extra.ending ? 2 : 0]);
}

test("with nothing sold, every day is there with zeros; what hasn't been read yet is null, not 0", async () => {
  const { rows, summary } = await moneyReport(db, team, 7);
  assert.equal(rows.length, 7);
  assert.equal(rows.at(-1)!.day, dayOf(0));
  assert.ok(rows.every(row => row.gross_usd === 0 && row.kept_usd === 0 && row.buyers === 0 && row.tests === 0));
  // camelRun's meter and people's balances are read by the watcher: before its first round, unknown.
  assert.ok(rows.every(row => row.paid_credits === null && row.ai_bill_usd === null && row.held_credits === null));
  assert.equal(summary.first_sale_at, null);
  assert.equal(summary.held, null);
  assert.equal(summary.buyer_share, null);
  assert.equal(summary.paid.invite_credits, 0);
  assert.equal(summary.paid.earned_credits, 0);
  assert.equal(summary.paid.margin_usd, null);
  assert.deepEqual(summary.plans, { active: 0, cancelling: 0, new: 0, renewed: 0, ended: 0 });
  assert.deepEqual(summary.made_with, { plan_people: 0, plan_bots: 0, paid_bots: 0 });
  assert.deepEqual(summary.funnel, { days: 14, within_days: 7, ran_out: 0, builder: 0, bots: 0, buttons: 0, bought: 0, paywall: { shown: 0, clicked: 0, invited: 0, bought: 0, by_trigger: [], by_device: [], by_product: [], by_placement: [] } });
  assert.equal(summary.keep_share, KEEP_SHARE);
  assert.equal(summary.gpt_multiplier, 1);
});

test("a team account's real purchase is no sale: Discord gives the team its products at $0, so it is counted apart", async () => {
  // The founder's own camelBot Plus and a pack, real ones (type 8, not Test Mode), as the team bought while testing; the
  // pack refunded, the plan's month expired by hand.
  await pack("e-team-real-1", TEAM, "pack1000", 0, { refunded: { back: 0, clawed: 1000, owed: 0 } });
  await plan("e-team-plan", TEAM, "sub-team", [0]);
  await db.query("insert into credit_spends (key, owner, credits, spent_at) values ('made-with:team-real', $1, 100, now())", [TEAM]);
  const { rows, summary } = await moneyReport(db, team, 7);
  const today = rows.at(-1)!;
  assert.deepEqual({ gross: summary.gross_usd, kept: summary.kept_usd, refunds: summary.refunds, buyers: summary.buyers, first: summary.first_buyers }, { gross: 0, kept: 0, refunds: 0, buyers: 0, first: 0 });
  assert.equal(summary.first_sale_at, null);
  assert.deepEqual(summary.sales, { pack500: 0, pack1000: 0, pack2500: 0, plan_new: 0, plan_renewed: 0 });
  assert.deepEqual(summary.plans, { active: 0, cancelling: 0, new: 0, renewed: 0, ended: 0 });
  assert.equal(summary.paid.margin_usd, null);
  assert.equal(summary.paid.made_with_credits, 0);
  // Counted apart: the pack and the plan's month.
  assert.deepEqual({ tests: today.tests, team: today.team }, { tests: 0, team: 2 });
  assert.deepEqual({ tests: summary.tests, team: summary.team }, { tests: 0, team: 2 });

  // The purchases tool agrees.
  const purchases = await purchasesReport(db, 7, team);
  assert.deepEqual(
    { packs: purchases.summary.packs, starts: purchases.summary.plan_starts, gross: purchases.summary.gross_usd, refunds: purchases.summary.refunds, spent: purchases.summary.credits_spent, live: purchases.summary.live_plans, tests: purchases.summary.tests, team: purchases.summary.team },
    { packs: 0, starts: 0, gross: 0, refunds: 0, spent: 0, live: 0, tests: 0, team: 2 },
  );
  // Without the team's list, as before: their purchase reads as a sale.
  assert.equal((await purchasesReport(db, 7)).summary.gross_usd, 19.98);
});

test("sales, refunds, plans, buyers, the line's bots and the funnel, from our records; tests and the team apart", async () => {
  for (const [id, name] of [[ANA, "Ana"], [BO, "Bo"], [CY, "Cy"], [EVE, "Eve"], [FAY, "Fay"], [GIL, "Gil"], [TEAM, "Team"]]) {
    await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
  }
  await pack("e-ana-1", ANA, "pack500", 2);
  await pack("e-ana-2", ANA, "pack1000", 0);
  // Bo's pack is refunded the day he bought it: 2,000 credits taken back, 500 spent already and owed.
  await pack("e-bo-1", BO, "pack2500", 0, { refunded: { back: 0, clawed: 2000, owed: 500 } });
  await pack("e-cy-1", CY, "pack500", 1);
  // Refunded before it was granted: a refund, but no money we had counted.
  await pack("e-cy-2", CY, "pack500", 4, { granted: false, refunded: { back: 4, clawed: 0, owed: 0 } });
  // The team's Application Test Mode purchase: in tests alone.
  await pack("e-team-1", TEAM, "pack500", 0, { test: true });
  // Cy's plan began 35 days ago (outside the window) and renewed 5 days ago; Bo's began 3 days ago and is cancelled,
  // paid to its month's end; Eve's began 10 days ago and ended yesterday, 300 credits unused.
  await plan("e-cy-plan", CY, "sub-cy", [35, 5]);
  await plan("e-bo-plan", BO, "sub-bo", [3], { ending: true });
  await plan("e-eve-plan", EVE, "sub-eve", [10], { endedBack: 1, expired: 300 });
  await db.query(`insert into credit_spends (key, owner, credits, spent_at) values ('made-with:a', $1, 100, now()), ('made-with:t', $2, 100, now())`, [ANA, TEAM]);
  // Active builders: Ana, Cy and Fay (and the team, left out); Ana and Cy bought.
  for (const owner of [ANA, CY, FAY, TEAM]) await db.query("insert into builder_daily (owner, day, source, messages) values ($1, (now() at time zone 'utc')::date, 'web', 3)", [owner]);
  // Without the line: Ana's bot, switched off and paid for; Bo's two published bots, switched off and covered by his plan
  // (his draft isn't published; his third bot is on). The team's is left out.
  for (const [bot, owner, published] of [["b-ana", ANA, true], ["b-bo-1", BO, true], ["b-bo-2", BO, true], ["b-bo-draft", BO, false], ["b-team", TEAM, true]] as const) {
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
    if (!published) continue;
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [bot]);
    await db.query("insert into bot_releases (bot, version) values ($1, 1)", [bot]);
  }
  await db.query("insert into app_bots (bot, owner) values ('b-bo-on', $1)", [BO]);
  await db.query("insert into bot_versions (bot, version, script, manifest) values ('b-bo-on', 1, '', '{}')");
  await db.query("insert into bot_releases (bot, version) values ('b-bo-on', 1)");
  await db.query(`insert into made_with_off (bot, off, paid_through, plan_at) values ('b-ana', true, now() + interval '20 days', null),
    ('b-bo-1', true, null, now()), ('b-bo-2', true, now() + interval '3 days', now()), ('b-bo-draft', true, null, now()), ('b-bo-on', false, null, null),
    ('b-team', true, null, now())`);
  await db.query("insert into made_with_owners (owner, plan) values ($1, true), ($2, true)", [BO, TEAM]);
  // Ran out: Ana and Fay at camel-builder's day; Cy's bot used its free AI and he was sent the buy buttons; Gil holds
  // credits (skipped: not out of anything). Ana and Cy bought within 7 days after.
  await db.query(`insert into ops_events (kind, subject, at) values ('builder_budget', $1, ${ago(3)}), ('builder_budget', $2, ${ago(3)}), ('builder_budget', $3, ${ago(1)})`, [ANA, FAY, TEAM]);
  await db.query(`insert into permission_notices (bot, user_id, channels, via, result, detail, kind, incident, at) values
    ('b-cy', $1, '{}', 'dm', 'sent', null, 'free_ai_used', 'd', ${ago(2)}), ('b-cy', $1, '{}', 'email', 'sent', null, 'free_ai_used', 'd', ${ago(2)}),
    ('b-gil', $2, '{}', 'dm', 'skipped', 'holds credits', 'free_ai_used', 'd', ${ago(2)})`, [CY, GIL]);
  // camelRun's meter: known from 10 days ago.
  await db.query(`insert into camelrun_usage_daily (day, model, kind, responses, input, output, cache_read, cache_write, cost, platform_cost)
    values ((now() at time zone 'utc')::date, 'm', 'text', 1, 0, 0, 0, 0, 40.5, 0), ((now() at time zone 'utc')::date - 1, 'm', 'text', 1, 0, 0, 0, 0, 30, 0)`);
  await db.query("insert into ops_state (key, value) values ($1, $2)", [USAGE_KEY, JSON.stringify({ from: dayOf(9), at: new Date().toISOString() })]);

  const { rows, summary } = await moneyReport(db, team, 30);
  const today = rows.at(-1)!;
  assert.equal(rows.length, 30);
  assert.deepEqual(
    { pack500: today.pack500, pack1000: today.pack1000, pack2500: today.pack2500, gross: today.gross_usd, refunds: today.refunds, refunds_usd: today.refunds_usd, kept: today.kept_usd, tests: today.tests },
    { pack500: 0, pack1000: 1, pack2500: 1, gross: 34.98, refunds: 1, refunds_usd: 24.99, kept: 7.89, tests: 1 },
  );
  // The team's real pack and plan month (the test before), apart from the test pack.
  assert.equal(today.team, 2);
  assert.equal(today.credits_clawed_back, 2000);
  assert.equal(today.credits_unrecovered, 500);
  assert.equal(today.made_with_credits, 100);
  assert.equal(today.ai_bill_usd, 40.5);
  assert.equal(rows.at(-2)!.ai_bill_usd, 30);
  // Before the meter was first read: unknown. After it, a day without rows cost nothing.
  assert.equal(rows.at(-11)!.ai_bill_usd, null);
  assert.equal(rows.at(-10)!.ai_bill_usd, 0);
  const at = (back: number) => rows.find(row => row.day === dayOf(back))!;
  assert.equal(at(4).refunds, 1);
  assert.equal(at(4).refunds_usd, 0);
  assert.equal(at(5).plan_renewed, 1);
  assert.equal(at(3).plan_new, 1);
  assert.equal(at(1).plans_ended, 1);
  assert.equal(at(1).credits_expired, 300);

  assert.equal(summary.gross_usd, 74.93);
  assert.equal(summary.refunds_usd, 24.99);
  assert.equal(summary.kept_usd, 39.44);
  assert.deepEqual(summary.sales, { pack500: 2, pack1000: 1, pack2500: 1, plan_new: 2, plan_renewed: 1 });
  assert.equal(summary.refunds, 2);
  assert.equal(summary.tests, 1);
  assert.equal(summary.team, 2);
  // Buyers: Ana, Bo, Cy and Eve (Cy's renewal isn't buying; his pack is); Cy bought before, 35 days ago.
  assert.deepEqual({ buyers: summary.buyers, first: summary.first_buyers, active: summary.active_builders, activeBuyers: summary.active_buyers }, { buyers: 4, first: 3, active: 3, activeBuyers: 2 });
  assert.equal(summary.buyer_share, 2 / 3);
  assert.equal(today.buyers, 2);
  assert.equal(at(1).first_buyers, 0);
  assert.deepEqual(summary.plans, { active: 2, cancelling: 1, new: 2, renewed: 1, ended: 1 });
  assert.deepEqual(summary.made_with, { plan_people: 1, plan_bots: 2, paid_bots: 1 });
  assert.deepEqual(summary.funnel, { days: 14, within_days: 7, ran_out: 3, builder: 2, bots: 1, buttons: 1, bought: 2, paywall: { shown: 0, clicked: 0, invited: 0, bought: 0, by_trigger: [], by_device: [], by_product: [], by_placement: [] } });
  assert.ok(summary.first_sale_at);
  assert.equal(summary.paid.margin_usd, null, "balances have not been read yet, even with sales");
  assert.equal(summary.ai_bill.usd, 70.5);
  assert.equal(summary.ai_bill.known_from, dayOf(9));
});

test("the watcher copies camelRun's balances and paid spend: only balances that moved are read again; the team apart", async () => {
  const balances = new Map<string, number>([[ANA, 3_250_000], [BO, -5_000_000], [TEAM, 10_000_000], ["400000000000000099", 0]]);
  const read: string[] = [];
  const fail = new Map<string, number>();
  const reads: CreditReads = {
    // Two people a page, so the list is read in pages.
    async list({ after }) {
      const all = [...balances].map(([id, balance]) => ({ id, balance })).sort((a, b) => a.id.localeCompare(b.id));
      const start = after ? all.findIndex(user => user.id === after) + 1 : 0;
      const page = all.slice(start, start + 2);
      return { endUsers: page, ...(start + 2 < all.length ? { next: page.at(-1)!.id } : {}) };
    },
    async days(owner, { from }) {
      read.push(`${owner}:${from}`);
      const status = fail.get(owner);
      if (status) throw Object.assign(new Error(`camelRun ${status}`), { status });
      if (owner === ANA) {
        return { days: [
          { day: dayOf(0), paidCharged: 1_750_000, buckets: [{ bucket: "builder", paidCharged: 700_000 }, { bucket: "bot:b-ana", paidCharged: 1_050_000 }] },
          { day: dayOf(1), paidCharged: 500_000, buckets: [{ bucket: "bot:b-ana", paidCharged: 500_000 }] },
        ] };
      }
      if (owner === TEAM) return { days: [{ day: dayOf(0), paidCharged: 900_000, buckets: [{ bucket: "builder", paidCharged: 900_000 }] }] };
      return { days: [] };
    },
  };
  const first = await captureCreditDays(db, reads, { team, delayMs: 0 });
  assert.deepEqual(first, { holders: 3, read: 3, failed: 0 });
  // Each read back to their first purchase (the tests before's): Ana's 2 days ago, Bo's plan 3, the team's today.
  assert.deepEqual(read.sort(), [`${ANA}:${dayOf(2)}`, `${BO}:${dayOf(3)}`, `${TEAM}:${dayOf(0)}`].sort());
  const { rows: [snapshot] } = await db.query("select held, holders, owed, owing from credit_balance_days where day = (now() at time zone 'utc')::date");
  assert.deepEqual({ ...snapshot, held: Number(snapshot.held), owed: Number(snapshot.owed) }, { held: 3_250_000, holders: 1, owed: 5_000_000, owing: 1 });

  // Nothing moved: nothing is read again.
  read.length = 0;
  assert.deepEqual(await captureCreditDays(db, reads, { team, delayMs: 0 }), { holders: 3, read: 0, failed: 0 });
  assert.deepEqual(read, []);

  // Ana spent more, and Bo paid his debt and has nothing left (gone from the list's balances): both read from the day
  // of their last read. camelRun busy for the first of them ends the round; the next round reads both.
  balances.set(ANA, 2_000_000);
  balances.set(BO, 0);
  fail.set(ANA, 503);
  assert.deepEqual(await captureCreditDays(db, reads, { team, delayMs: 0 }), { holders: 2, read: 0, failed: 1 });
  fail.clear();
  read.length = 0;
  assert.deepEqual(await captureCreditDays(db, reads, { team, delayMs: 0 }), { holders: 2, read: 2, failed: 0 });
  assert.deepEqual(read.sort(), [`${ANA}:${dayOf(0)}`, `${BO}:${dayOf(0)}`].sort());

  const { rows, summary } = await moneyReport(db, team, 30);
  const today = rows.at(-1)!;
  // Ana's 175 credits today (70 of them camel-builder's) cost us $1.00 at cost +75%; the team's are left out.
  assert.deepEqual({ credits: today.paid_credits, builder: today.builder_paid_credits, cost: today.paid_cost_usd }, { credits: 175, builder: 70, cost: 1 });
  assert.equal(rows.at(-2)!.paid_credits, 50);
  // Known from the earliest day read back to: before it, unknown.
  assert.equal(rows.at(-3)!.paid_credits, null);
  assert.equal(summary.paid.read_from, dayOf(1));
  assert.equal(summary.paid.credits, 225);
  assert.equal(summary.paid.cost_usd, 1.29);
  // Sales kept in the window ($39.44), less the AI paid with credits ($1.29).
  assert.equal(summary.paid.margin_usd, 38.15);
  // The bill less what paid credits paid for ($1.00 and $0.29), on the days the meter knows.
  assert.equal(summary.ai_bill.unpaid_usd, 69.21);
  assert.deepEqual(summary.held && { credits: summary.held.credits, people: summary.held.people, owed: summary.held.owed_credits, cost: summary.held.cost_usd }, { credits: 200, people: 1, owed: 0, cost: 1.14 });
  assert.equal(today.held_credits, 200);
});

test("the GPT multiplier changes the estimated cost of paid and held credits", async () => {
  const now = new Date("2026-11-29T12:00:00Z");
  const db = (await testDatabase({ now })).pool();
  const day = now.toISOString().slice(0, 10);
  await db.query("insert into credit_days(owner,day,paid_charged) values ($1,$2,1225000)", [ANA, day]);
  await db.query("insert into credit_balance_days(day,held,holders,owed,owing) values ($1,2450000,1,0,0)", [day]);
  await db.query(`insert into camelrun_usage_daily(day,model,kind,responses,input,output,cache_read,cache_write,cost,platform_cost)
    values ($1,'model','text',1,0,0,0,0,3,0)`, [day]);
  await db.query("insert into ops_state(key,value) values ($1,$2)", [USAGE_KEY, JSON.stringify({ from: day })]);
  for (const [multiplier, paidCost, heldCost, unpaid] of [[1, 0.7, 1.4, 2.3], [0.7, 1, 2, 2]]) {
    const { rows, summary } = await moneyReport(db, team, 1, now, { gptCostMultiplier: multiplier });
    assert.equal(summary.gpt_multiplier, multiplier);
    assert.equal(rows[0].paid_credits, 122.5);
    assert.equal(rows[0].paid_cost_usd, paidCost);
    assert.equal(summary.paid.cost_usd, paidCost);
    assert.equal(summary.paid.margin_usd, -paidCost);
    assert.equal(summary.held?.cost_usd, heldCost);
    assert.equal(summary.ai_bill.unpaid_usd, unpaid);
  }
});

test("invite spend can exceed sales kept: margin uses money, and grants count each side without team pairs", async () => {
  const db = (await testDatabase()).pool();
  for (const id of [ANA, BO, CY, EVE, FAY, GIL, TEAM, "pw_inviter"]) {
    await db.query("insert into users (id, name) values ($1, $1)", [id]);
  }
  // Both sides granted this week, even though the claim is older and the friend's credits were refunded.
  await db.query(`insert into referrals (friend, referrer, code, friend_deferred, state, claimed_at, friend_granted_at, referrer_granted_at, friend_refunded_at, friend_refund_amount) values
    ($2, $1, 'CODE2345', false, 'void', ${ago(10)}, ${ago(1)}, now(), now(), 5000000),
    ($3, $7, 'CODE2345', false, 'granted', now(), now(), now(), null, null),
    ($7, $1, 'CODE2345', false, 'granted', now(), now(), now(), null, null),
    ($4, 'pw_inviter', 'CODE2345', false, 'granted', now(), now(), now(), null, null),
    ($5, $1, 'CODE2345', false, 'granted', ${ago(10)}, ${ago(8)}, ${ago(8)}, null, null),
    ($6, $1, 'CODE2345', false, 'pending', now(), null, null, null, null)`, [ANA, BO, CY, EVE, FAY, GIL, TEAM]);
  await db.query(`insert into credit_days (owner, day, paid_charged)
    values ($1, (now() at time zone 'utc')::date, 3500000)`, [ANA]);
  let report = await moneyReport(db, team, 7);
  assert.equal(report.summary.first_sale_at, null);
  assert.equal(report.summary.kept_usd, 0);
  assert.equal(report.summary.paid.read_from, dayOf(0));
  assert.equal(report.summary.paid.cost_usd, 2);
  assert.equal(report.summary.paid.margin_usd, -2, "invite credits can be spent before any sale");

  await db.query(`insert into credit_purchases (entitlement, owner, sku, product, type, test, credits, received_at, granted_at, consumed_at)
    values ('invite-sale', $1, 'sku', 'pack500', 8, false, 500, now(), now(), now())`, [ANA]);
  await db.query("update credit_days set paid_charged = 8750000 where owner = $1", [ANA]);
  report = await moneyReport(db, team, 7);
  assert.equal(report.summary.kept_usd, 3.94);
  assert.equal(report.summary.paid.cost_usd, 5);
  assert.equal(report.summary.paid.margin_usd, -1.06);
  assert.equal(report.summary.paid.margin_usd, Math.round((report.summary.kept_usd - report.summary.paid.cost_usd) * 100) / 100);
  assert.equal(report.summary.paid.invite_credits, 1000);
  // A current claim can coexist with old 500-credit grants in the same report.
  await db.query("update referrals set state='granted',credits=200,friend_granted_at=now(),referrer_granted_at=now() where friend=$1", [GIL]);
  assert.equal((await moneyReport(db, team, 7)).summary.paid.invite_credits, 1400);
  assert.equal((await moneyReport(db, team, 1)).summary.paid.invite_credits, 900, "each side counts on its own grant's day");
});

test("the paywall funnel counts people, trigger events, devices, products and placements within seven days, without team or tests", async () => {
  const buyer = "400000000000000101", late = "400000000000000102", tester = "400000000000000103", old = "400000000000000104";
  await pack("paywall-buyer", buyer, "pack500", 6);
  await pack("paywall-late", late, "pack500", 1);
  await pack("paywall-test", tester, "pack500", 1, { test: true });
  await pack("paywall-old", old, "pack500", 1);
  for (const [owner, kind, trigger, back, device, product, placement] of [
    [buyer, "shown", "out", 12, "phone"], [buyer, "shown", "out", 11, "phone"],
    [buyer, "buy", "out", 7, "phone", "pack500"], [buyer, "buy", "out", 1, "phone", "pack500"], [buyer, "buy", "menu", 7, "phone", "pack1000"],
    [late, "shown", "out", 13, "desktop"], [late, "shown", "menu", 2, "desktop"], [late, "buy", "low", 2, "desktop", "pack500"],
    [late, "invite", "gift", 2, "desktop"], [late, "invite", "gift", 2, "desktop"],
    [tester, "shown", "out", 2, "phone"], [tester, "buy", "out", 2, "phone", "pack500"],
    [old, "shown", "out", 15, "tablet"], [old, "shown", "out", 2], [old, "buy", "menu", 2],
    [TEAM, "shown", "out", 2, "tablet", undefined, "refusal"], [TEAM, "buy", "menu", 2, "tablet", "pack2500"], [TEAM, "invite", "gift", 2, "tablet"],
    ["pw_paywall", "shown", "out", 2], [null, "shown", "out", 2],
    [buyer, "shown", "byob_limit", 11, "phone", undefined, "create_flow"], [buyer, "shown", "byob_limit", 4, "phone", undefined, "create_flow"],
    [buyer, "buy", "byob_limit", 7, "phone", "pack500", "create_flow"],
    [late, "shown", "byob_limit", 12, "desktop", undefined, "create_flow"], [late, "shown", "byob_limit", 2, "desktop", undefined, "create_flow"],
    [late, "shown", "byob_limit", 2, "desktop", undefined, "refusal"], [tester, "shown", "byob_limit", 2, "phone", undefined, "refusal"],
  ] as const) {
    await db.query(`insert into ops_events (kind, subject, detail, at) values ($1, $2, $3, ${ago(back)})`, [`paywall_${kind}`, owner, JSON.stringify({ trigger, device, product, placement })]);
  }
  const { summary } = await moneyReport(db, team, 1);
  // Buyer and old bought after being shown; late bought too late for its first shown, but after its desktop click.
  // Buyer's repeated phone click still counts once and keeps its first click's time. Tester has only a test purchase.
  assert.deepEqual(summary.funnel.paywall, {
    shown: 4, clicked: 4, invited: 1, bought: 2,
    by_trigger: [
      { trigger: "byob_limit", shown: 6, buy: 1, invite: 0 },
      { trigger: "gift", shown: 0, buy: 0, invite: 2 },
      { trigger: "low", shown: 0, buy: 1, invite: 0 },
      { trigger: "menu", shown: 1, buy: 2, invite: 0 },
      { trigger: "out", shown: 5, buy: 3, invite: 0 },
    ],
    by_device: [
      { device: null, shown: 1, clicked: 1, bought: 1 },
      { device: "desktop", shown: 1, clicked: 1, bought: 1 },
      { device: "phone", shown: 2, clicked: 2, bought: 1 },
    ],
    // Old's click names no product; buyer clicked pack1000 but bought pack500. Only buyer and late bought pack500.
    by_product: [
      { product: null, clicked: 1, bought: 0 },
      { product: "pack1000", clicked: 1, bought: 0 },
      { product: "pack500", clicked: 3, bought: 2 },
    ],
    // Late bought within seven days of the refusal, but over seven days after first seeing the create flow.
    by_placement: [
      { trigger: "byob_limit", placement: "create_flow", shown: 4, buy: 1, people: 2, bought: 1 },
      { trigger: "byob_limit", placement: "refusal", shown: 2, buy: 0, people: 2, bought: 1 },
    ],
  });
});


test("earned credits are paid rewards outside the team, separate from invite credits and sales", async () => {
  const db = (await testDatabase()).pool();
  for (const user of [ANA, TEAM, "pw_rewards"]) await db.query("insert into users(id,name) values($1,$1)", [user]);
  await db.query(`insert into credit_rewards(key,user_id,kind,subject,bot,credits,earned_at,granted_at) values
    ('person', $1, 'person','hash','gone',10,${ago(10)},now()),
    ('server', $1, 'server','guild','gone',50,now(),now()),
    ('maker', $1, 'maker','maker-hash','gone',50,now(),now()),
    ('friend_bot', $1, 'friend_bot','friend','gone',50,now(),now()),
    ('code', $1, 'code','CAMEL50',null,50,now(),now()),
    ('waiting', $1, 'person','hash2','gone',10,now(),null),
    ('old', $1, 'person','hash3','gone',10,${ago(10)},${ago(8)}),
    ('team', $2, 'person','hash4','gone',10,now(),now()),
    ('operator', 'pw_rewards', 'person','hash5','gone',10,now(),now())`, [ANA, TEAM]);
  const { summary } = await moneyReport(db, team, 7);
  assert.equal(summary.paid.earned_credits, 210); assert.equal(summary.paid.invite_credits, 0); assert.equal(summary.gross_usd, 0);
});
