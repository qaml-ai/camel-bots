import type { Db } from "../db.ts";
import { clip } from "./events.ts";
import { TEAM_SQL } from "./queries.ts";
import { REFERRAL_TEAM_PAIR_SQL } from "./referrals-report.ts";
import { USAGE_KEY } from "./spend.ts";
import { FREE_AI_USED } from "./owner-notices.ts";
import { LIST_PRICE_USD } from "../app/purchases.ts";
import { CREDIT_MARKUP_BPS, CREDIT_MICRO_USD, type CreditProduct } from "../app/credit-skus.ts";

/**
 * What paid credits sell and cost, for the team's dashboard (the ops tool `money`, the /ops Money tab;
 * docs/paid-credits.md). Money, counts and days only: no names.
 *
 * Sales, refunds, plans and buyers are our purchase records (migrations/134_paid_credits.sql, src/app/purchases.ts),
 * at Discord's list prices. What people spent from their balances, and what they hold, are camelRun's: the watcher
 * copies them (captureCreditDays, migrations/202610291935_credit_days.sql), as it does camelRun's meter
 * (src/ops/spend.ts), which is the AI bill here. Application Test Mode purchases (entitlement type 4) are in no figure
 * but `tests`, and the team's accounts' (`team`) in none but `team`: Discord gives the app's team its products free, so
 * a team member's purchase is a real one (type 8) at $0, never a sale. Their credits are real credits in camelRun, so
 * their paid spend and balances are left out too.
 *
 * What we keep of a sale is an estimate: Discord takes 6% and then 15% of the rest, and about a point goes to tax
 * (KEEP_SHARE). Discord's own payout reports are the real figure.
 */

/** Of a sale's list price, what we keep: 94% after Discord's processing fee, 85% of that after its share, less about a point of tax. */
export const KEEP_SHARE = 0.79;
/** What a credit spent on AI cost us, of what it is charged at: paid spend is charged at cost +75%. */
const COST_OF_CHARGED = 1 / (1 + CREDIT_MARKUP_BPS / 10_000);

export const MONEY_LIMITS = Object.freeze({
  /** People whose days are read in a round, at most (`delayMs` apart); the rest wait for the next round. */
  perRound: 100,
  delayMs: 100,
  /** End users a page of camelRun's list (its most). */
  listPage: 200,
  /** Someone whose days were never read is read back to their first purchase, or (none of ours: a grant made by hand) this many days. */
  firstDays: 90,
  /** The funnel's window: ops events are kept 14 days (OPS_EVENTS_RETENTION_DAYS). */
  funnelDays: 14,
  /** A purchase this soon after running out counts as bought after it. */
  boughtWithinDays: 7,
});

/** camelRun's end-user reads the capture needs (EndUserCredits: endUsers.list and days). */
export interface CreditReads {
  list(options: { after?: string; limit?: number }): Promise<{ endUsers: Array<{ id: string; balance: number }>; next?: string }>;
  days(owner: string, options: { from?: string; to?: string; limit?: number }): Promise<{
    days: Array<{ day: string; paidCharged: number; buckets: Array<{ bucket: string; paidCharged: number }> }>;
    next?: string;
  }>;
}

const DAY_MS = 24 * 3600_000;
const utcDay = (at: Date | number) => new Date(at).toISOString().slice(0, 10);
const num = (value: unknown) => Number(value ?? 0) || 0;
const cents = (usd: number) => Math.round(usd * 100) / 100;
/** camelRun's units as credits, to a hundredth. */
const creditsOf = (micro: unknown) => Math.round(num(micro) / CREDIT_MICRO_USD * 100) / 100;
const usdOfCharged = (micro: number) => micro / 1e6;

/**
 * The watcher's part (on its lease, src/ops/watcher.ts), each round while paid credits are on: camelRun's list of end
 * users read whole (200 a page, its most), each balance other than zero kept (credit_holders), today's sums
 * written (credit_balance_days: the team's left out), and the days of those whose balance moved since their days were
 * last read (since it was 0, for someone never read) read into credit_days, from the day of their last read (or their first purchase), at most `perRound` of them. A
 * balance that didn't move spent nothing paid. A 429, a 5xx, a timeout or a network failure ends the round (the next
 * goes on); another refusal leaves that person to the next round. Stops between reads on `signal`.
 */
export async function captureCreditDays(db: Db, reads: CreditReads, options: { team?: string[]; signal?: AbortSignal; perRound?: number; delayMs?: number; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const done = { holders: 0, read: 0, failed: 0 };
  const balances = new Map<string, number>();
  for (let after: string | undefined, pages = 0; pages < 1000; pages++) {
    if (options.signal?.aborted) return done;
    const page = await reads.list({ ...(after ? { after } : {}), limit: MONEY_LIMITS.listPage });
    for (const user of page.endUsers) if (num(user.balance) !== 0) balances.set(user.id, Math.round(num(user.balance)));
    if (!page.next || !page.endUsers.length) break;
    after = page.next;
  }
  const owners = [...balances.keys()];
  await db.query("update credit_holders set balance = 0, read_at = $2 where balance <> 0 and not (owner = any($1::text[]))", [owners, now]);
  await db.query(`
    insert into credit_holders (owner, balance, read_at) select *, $3::timestamptz from unnest($1::text[], $2::bigint[])
    on conflict (owner) do update set balance = excluded.balance, read_at = excluded.read_at`,
  [owners, owners.map(owner => balances.get(owner)), now]);
  done.holders = balances.size;
  await db.query(`
    insert into credit_balance_days (day, held, holders, owed, owing, read_at)
    select $2::date, coalesce(sum(balance) filter (where balance > 0), 0), count(*) filter (where balance > 0),
      coalesce(-sum(balance) filter (where balance < 0), 0), count(*) filter (where balance < 0), $3
    from credit_holders where not ${TEAM_SQL("owner")}
    on conflict (day) do update set held = excluded.held, holders = excluded.holders, owed = excluded.owed, owing = excluded.owing, read_at = excluded.read_at`,
  [options.team ?? [], utcDay(now), now]);
  // Whose days to read: a balance that moved since they were last read (never read: since it was 0).
  const { rows: due } = await db.query(`
    select h.owner, h.balance, to_char((h.days_read_at at time zone 'utc')::date, 'YYYY-MM-DD') as from_day,
      (select to_char((min(p.received_at) at time zone 'utc')::date, 'YYYY-MM-DD') from credit_purchases p where p.owner = h.owner) as first_day
    from credit_holders h where h.balance <> coalesce(h.days_balance, 0)
    order by h.days_read_at nulls first, h.owner limit $1`, [options.perRound ?? MONEY_LIMITS.perRound]);
  const earliest = utcDay(now.getTime() - (MONEY_LIMITS.firstDays - 1) * DAY_MS);
  for (const [index, row] of due.entries()) {
    if (options.signal?.aborted) break;
    if (index) await new Promise(resolve => setTimeout(resolve, options.delayMs ?? MONEY_LIMITS.delayMs));
    // camelRun reads at most 366 days at a time.
    const floor = utcDay(now.getTime() - 365 * DAY_MS);
    const start: string = row.from_day ?? row.first_day ?? earliest;
    const from = start < floor ? floor : start;
    const days: Array<{ day: string; paid: number; builder: number }> = [];
    try {
      for (let to: string | undefined, pages = 0; pages < 13; pages++) {
        const page = await reads.days(row.owner, { from, ...(to ? { to } : {}), limit: 100 });
        for (const day of page.days) {
          const builder = day.buckets.filter(bucket => bucket.bucket === "builder").reduce((sum, bucket) => sum + num(bucket.paidCharged), 0);
          days.push({ day: day.day, paid: Math.round(num(day.paidCharged)), builder: Math.round(builder) });
        }
        if (!page.next) break;
        to = page.next;
      }
    } catch (error) {
      done.failed++;
      const status = (error as { status?: number }).status ?? 0;
      console.error(JSON.stringify({ type: "credit_days_read_failed", owner: row.owner, status: status || null, error: clip(error, 200) }));
      if (!status || status === 429 || status >= 500 || options.signal?.aborted) break;
      continue;
    }
    await db.query(`
      insert into credit_days (owner, day, paid_charged, builder_charged)
      select $1, * from unnest($2::date[], $3::bigint[], $4::bigint[])
      on conflict (owner, day) do update set paid_charged = excluded.paid_charged, builder_charged = excluded.builder_charged, updated_at = now()
      where (credit_days.paid_charged, credit_days.builder_charged) is distinct from (excluded.paid_charged, excluded.builder_charged)`,
    [row.owner, days.map(day => day.day), days.map(day => day.paid), days.map(day => day.builder)]);
    await db.query("update credit_holders set days_read_at = $2, days_balance = $3 where owner = $1", [row.owner, now, row.balance]);
    done.read++;
  }
  if (done.read || done.failed) console.log(JSON.stringify({ type: "metric", name: "credit_days_capture", ...done }));
  return done;
}

/** A UTC day's row of the `money` tool. */
export interface MoneyDay {
  day: string;
  pack500: number; pack1000: number; pack2500: number; plan_new: number; plan_renewed: number;
  gross_usd: number; refunds: number; refunds_usd: number; kept_usd: number;
  buyers: number; first_buyers: number; plans_ended: number;
  credits_clawed_back: number; credits_unrecovered: number; credits_expired: number; made_with_credits: number;
  paid_credits: number | null; builder_paid_credits: number | null; paid_cost_usd: number | null;
  ai_bill_usd: number | null; held_credits: number | null; owed_credits: number | null;
  tests: number; team: number;
}

/**
 * The ops tool `money`: each UTC day of the last `days` (oldest first, today's so far the last) and the window's
 * totals, from our records (src/ops/money.ts's header says which are camelRun's). Test purchases are in nothing but
 * `tests`, and team accounts' (`team`) in nothing but `team`: not sales, buyers, plans, refunds, paid spend, balances,
 * the line's bots or the funnel. The paywall's device and product groups count people, with purchases within
 * `boughtWithinDays` of their first click on each. By product, only a purchase of that product counts.
 */
export async function moneyReport(db: Db, team: string[], days: number, now = new Date()) {
  const today = "(now() at time zone 'utc')::date";
  // Each query's parameters: the days alone ($1), or the team ($1, for TEAM_SQL) and the days ($2).
  const window = (column: string, days = "$1") => `(${column} at time zone 'utc')::date > ${today} - ${days}::int`;
  const day = (column: string) => `to_char((${column} at time zone 'utc')::date, 'YYYY-MM-DD')`;
  const outside = (column: string) => `not ${TEAM_SQL(column)}`;
  /** A purchase or plan month that counts as a sale: not Test Mode, and not on a team account (the team buys at $0). */
  const sale = (alias = "") => `not ${alias}test and ${outside(`${alias}owner`)}`;
  const params = [days], teamParams = [team, days];
  const BUYS = `
    buys as (
      select owner, granted_at as at from credit_purchases where product <> 'plan' and ${sale()} and granted_at is not null
      union all
      select owner, granted_at from (select *, row_number() over (partition by subscription order by period_start) = 1 as first from credit_plan_months) m
      where first and ${sale()} and granted_at is not null
    ), firsts as (select owner, min(at) as first_at from buys group by owner)`;
  const [packs, months, refunds, ended, buyers, totals, expired, spends, invites, rewards, paid, bill, held, plans, line, funnel, paywall, triggers, devices, products, tests, state] = await Promise.all([
    db.query(`select ${day("granted_at")} as day, product, count(*)::int as n from credit_purchases
      where product <> 'plan' and ${sale()} and granted_at is not null and ${window("granted_at", "$2")} group by 1, 2`, teamParams),
    db.query(`select ${day("granted_at")} as day, count(*) filter (where first)::int as new, count(*) filter (where not first)::int as renewed
      from (select *, row_number() over (partition by subscription order by period_start) = 1 as first from credit_plan_months) m
      where ${sale()} and granted_at is not null and ${window("granted_at", "$2")} group by 1`, teamParams),
    // A refund of something never granted gave nothing back to Discord's buyer we had counted: no dollars, still a refund.
    db.query(`select ${day("coalesce(deleted_at, clawed_back_at)")} as day, product, count(*)::int as n,
        count(*) filter (where granted_at is not null or exists (select 1 from credit_plan_months m where m.entitlement = p.entitlement and m.granted_at is not null))::int as sold,
        coalesce(sum(clawed_back), 0)::bigint as micro, coalesce(sum(unrecovered), 0)::bigint as unrecovered
      from credit_purchases p where deleted and ${sale("p.")} and coalesce(deleted_at, clawed_back_at) is not null and ${window("coalesce(deleted_at, clawed_back_at)", "$2")} group by 1, 2`, teamParams),
    db.query(`select ${day("ended_at")} as day, count(*)::int as n from credit_purchases
      where product = 'plan' and ${sale()} and not deleted and ended_at is not null and ${window("ended_at", "$2")} group by 1`, teamParams),
    db.query(`with ${BUYS}
      select ${day("b.at")} as day, count(distinct b.owner)::int as buyers,
        count(distinct b.owner) filter (where (f.first_at at time zone 'utc')::date = (b.at at time zone 'utc')::date)::int as first_buyers
      from buys b join firsts f using (owner) where ${window("b.at", "$2")} group by 1`, teamParams),
    db.query(`with ${BUYS}, bought as (select distinct owner from buys where ${window("at", "$2")}),
      active as (select distinct owner from builder_daily where day > ${today} - $2::int and ${outside("owner")})
      select (select count(*)::int from bought) as buyers,
        (select count(*)::int from firsts where ${window("first_at", "$2")}) as first_buyers,
        (select count(*)::int from active) as active_builders,
        (select count(*)::int from bought join active using (owner)) as active_buyers,
        (select min(at) from buys) as first_sale_at`, teamParams),
    db.query(`select ${day("expired_at")} as day, coalesce(sum(expired), 0)::bigint as micro from credit_plan_months
      where expired_at is not null and not clawed_back and ${sale()} and ${window("expired_at", "$2")} group by 1`, teamParams),
    db.query(`select ${day("spent_at")} as day, coalesce(sum(credits), 0)::int as credits from credit_spends
      where ${window("spent_at", "$2")} and ${outside("owner")} group by 1`, teamParams),
    db.query(`select coalesce(sum(r.credits),0)::int as credits from referrals r
      cross join lateral (values (r.friend_granted_at), (r.referrer_granted_at)) e(at)
      where ${window("e.at", "$2")} and not ${REFERRAL_TEAM_PAIR_SQL}`, teamParams),
    db.query(`select coalesce(sum(credits),0)::int as credits from credit_rewards
      where granted_at >= ((${today} - ($2::int - 1))::timestamp at time zone 'utc') and ${outside("user_id")}`, teamParams),
    db.query(`select to_char(day, 'YYYY-MM-DD') as day, sum(paid_charged)::bigint as paid, sum(builder_charged)::bigint as builder from credit_days
      where day > ${today} - $2::int and ${outside("owner")} group by 1`, teamParams),
    db.query(`select to_char(day, 'YYYY-MM-DD') as day, sum(cost) as usd from camelrun_usage_daily where day > ${today} - $1::int group by 1`, params),
    db.query(`select to_char(day, 'YYYY-MM-DD') as day, held, holders, owed, owing, read_at from credit_balance_days where day > ${today} - $1::int order by day`, params),
    // A cancelled plan (its subscription ENDING) is paid to its period's end: live until then, over once it has passed.
    db.query(`select count(*) filter (where not ending)::int as renewing, count(*) filter (where ending)::int as cancelling from (
      select exists (select 1 from credit_subscriptions s where (s.subscription = p.subscription or (p.subscription is null and s.owner = p.owner)) and s.status = 2) as ending,
        (select max(s.period_end) from credit_subscriptions s where (s.subscription = p.subscription or (p.subscription is null and s.owner = p.owner)) and s.status = 2) as ending_at
      from credit_purchases p where product = 'plan' and ${sale("p.")} and not deleted and ended_at is null and (ends_at is null or ends_at > now())) live
      where not ending or ending_at is null or ending_at > now()`, [team]),
    // Published bots without the line now (src/discord/made-with-off.ts LINE_OFF_SQL): switched off, and one of the bots
    // its owner's camelBot Plus covers (`plan_at`, MADE_WITH_PLAN_BOTS of them), or else paid for through a time to come.
    db.query(`select count(*) filter (where plan)::int as plan_bots, count(*) filter (where paid and not plan)::int as paid_bots,
        count(distinct owner) filter (where plan)::int as plan_people
      from (select b.owner, mw.paid_through > now() as paid,
          mw.plan_at is not null and exists (select 1 from made_with_owners mo where mo.owner = b.owner and mo.plan) as plan
        from made_with_off mw join app_bots b using (bot)
        where mw.off and exists (select 1 from bot_releases r where r.bot = b.bot) and ${outside("b.owner")}) b`, [team]),
    db.query(`with builder as (
        select subject as owner, min(at) as at from ops_events
        where kind = 'builder_budget' and subject is not null and at > now() - make_interval(days => $2) and ${outside("subject")} group by 1
      ), bots as (
        select user_id as owner, min(at) as at, bool_or(via = 'dm' and result = 'sent') as buttons from permission_notices
        where kind = $3 and at > now() - make_interval(days => $2) and not (result = 'skipped' and detail = 'holds credits') and ${outside("user_id")} group by 1
      ), ran as (select owner, min(at) as at from (select owner, at from builder union all select owner, at from bots) x group by 1)
      select (select count(*)::int from ran) as ran_out, (select count(*)::int from builder) as builder, (select count(*)::int from bots) as bots,
        (select count(*)::int from bots where buttons) as buttons,
        (select count(*)::int from ran where exists (select 1 from credit_purchases p
          where p.owner = ran.owner and not p.test and p.received_at >= ran.at and p.received_at < ran.at + make_interval(days => $4))) as bought`,
    [team, MONEY_LIMITS.funnelDays, FREE_AI_USED, MONEY_LIMITS.boughtWithinDays]),
    db.query(`with events as (
        select kind, subject as owner, at from ops_events
        where kind in ('paywall_shown', 'paywall_buy', 'paywall_invite') and subject is not null
          and at > now() - make_interval(days => $2) and ${outside("subject")}
      ), shown as (select owner, min(at) as at from events where kind = 'paywall_shown' group by 1)
      select (select count(*)::int from shown) as shown,
        (select count(distinct owner)::int from events where kind = 'paywall_buy') as clicked,
        (select count(distinct owner)::int from events where kind = 'paywall_invite') as invited,
        (select count(*)::int from shown where exists (select 1 from credit_purchases p
          where p.owner = shown.owner and not p.test and p.received_at >= shown.at
            and p.received_at < shown.at + make_interval(days => $3))) as bought`,
    [team, MONEY_LIMITS.funnelDays, MONEY_LIMITS.boughtWithinDays]),
    db.query(`select detail->>'trigger' as trigger,
        count(*) filter (where kind = 'paywall_shown')::int as shown,
        count(*) filter (where kind = 'paywall_buy')::int as buy,
        count(*) filter (where kind = 'paywall_invite')::int as invite
      from ops_events where kind in ('paywall_shown', 'paywall_buy', 'paywall_invite') and subject is not null
        and at > now() - make_interval(days => $2) and ${outside("subject")}
      group by 1 order by 1`, [team, MONEY_LIMITS.funnelDays]),
    db.query(`with events as (
        select kind, subject as owner, detail->>'device' as device, at from ops_events
        where kind in ('paywall_shown', 'paywall_buy') and subject is not null
          and at > now() - make_interval(days => $2) and ${outside("subject")}
      ), devices as (select distinct device from events),
      clicks as (select owner, device, min(at) as at from events where kind = 'paywall_buy' group by 1, 2)
      select d.device,
        (select count(distinct e.owner)::int from events e where e.kind = 'paywall_shown' and e.device is not distinct from d.device) as shown,
        (select count(*)::int from clicks c where c.device is not distinct from d.device) as clicked,
        (select count(*)::int from clicks c where c.device is not distinct from d.device and exists (
          select 1 from credit_purchases p where p.owner = c.owner and not p.test and p.received_at >= c.at
            and p.received_at < c.at + make_interval(days => $3))) as bought
      from devices d order by d.device nulls first`,
    [team, MONEY_LIMITS.funnelDays, MONEY_LIMITS.boughtWithinDays]),
    db.query(`with clicks as (
        select subject as owner, detail->>'product' as product, min(at) as at from ops_events
        where kind = 'paywall_buy' and subject is not null
          and at > now() - make_interval(days => $2) and ${outside("subject")}
        group by 1, 2
      )
      select c.product, count(*)::int as clicked,
        count(*) filter (where exists (
          select 1 from credit_purchases p where p.owner = c.owner and not p.test and p.product = c.product
            and p.received_at >= c.at and p.received_at < c.at + make_interval(days => $3)))::int as bought
      from clicks c group by 1 order by c.product nulls first`,
    [team, MONEY_LIMITS.funnelDays, MONEY_LIMITS.boughtWithinDays]),
    // What isn't a sale, as purchases counts it: packs bought and plan months granted, Test Mode's or else the team's.
    db.query(`select ${day("at")} as day, count(*) filter (where test)::int as tests, count(*) filter (where not test)::int as team from (
        select received_at as at, test from credit_purchases where product <> 'plan' and not (${sale()}) and ${window("received_at", "$2")}
        union all select granted_at, test from credit_plan_months where granted_at is not null and not (${sale()}) and ${window("granted_at", "$2")}) t group by 1`, teamParams),
    db.query(`select
      (select count(*)::int from credit_events where done_at is null) as events_waiting,
      (select count(*)::int from credit_events where done_at is null and tries > 0) as events_failing,
      (select count(*)::int from credit_purchases where granted_at is not null and consumed_at is null and not deleted and product <> 'plan') as unconsumed,
      (select max(at) from ops_events where kind = 'credit_skus_wrong' and at > now() - interval '1 day') as skus_wrong_at,
      (select value from ops_state where key = $1) as meter,
      (select to_char(least((select min(day) from credit_balance_days), (select min(day) from credit_days)), 'YYYY-MM-DD')) as paid_from`, [USAGE_KEY]),
  ]);

  const meterFrom = (() => {
    try { return (JSON.parse(state.rows[0].meter ?? "null") as { from?: string } | null)?.from ?? null; } catch { return null; }
  })();
  // Paid spend is known from the first round that read camelRun's balances, or the earliest day it read back to.
  const paidFrom: string | null = state.rows[0].paid_from ?? null;
  const rows = new Map<string, MoneyDay>();
  for (let back = days - 1; back >= 0; back--) {
    const date = utcDay(now.getTime() - back * DAY_MS);
    const known = (from: string | null) => from !== null && date >= from;
    rows.set(date, {
      day: date, pack500: 0, pack1000: 0, pack2500: 0, plan_new: 0, plan_renewed: 0, gross_usd: 0, refunds: 0, refunds_usd: 0, kept_usd: 0,
      buyers: 0, first_buyers: 0, plans_ended: 0, credits_clawed_back: 0, credits_unrecovered: 0, credits_expired: 0, made_with_credits: 0,
      paid_credits: known(paidFrom) ? 0 : null, builder_paid_credits: known(paidFrom) ? 0 : null, paid_cost_usd: known(paidFrom) ? 0 : null,
      ai_bill_usd: known(meterFrom) ? 0 : null, held_credits: null, owed_credits: null, tests: 0, team: 0,
    });
  }
  const at = (date: string) => rows.get(date);
  for (const row of packs.rows) {
    const entry = at(row.day);
    if (!entry) continue;
    entry[row.product as "pack500" | "pack1000" | "pack2500"] += row.n;
    entry.gross_usd += row.n * LIST_PRICE_USD[row.product as CreditProduct];
  }
  for (const row of months.rows) {
    const entry = at(row.day);
    if (!entry) continue;
    entry.plan_new += row.new;
    entry.plan_renewed += row.renewed;
    entry.gross_usd += (row.new + row.renewed) * LIST_PRICE_USD.plan;
  }
  for (const row of refunds.rows) {
    const entry = at(row.day);
    if (!entry) continue;
    entry.refunds += row.n;
    entry.refunds_usd += row.sold * LIST_PRICE_USD[row.product as CreditProduct];
    entry.credits_clawed_back += creditsOf(row.micro);
    entry.credits_unrecovered += creditsOf(row.unrecovered);
  }
  for (const row of ended.rows) if (at(row.day)) at(row.day)!.plans_ended += row.n;
  for (const row of buyers.rows) if (at(row.day)) Object.assign(at(row.day)!, { buyers: row.buyers, first_buyers: row.first_buyers });
  for (const row of expired.rows) if (at(row.day)) at(row.day)!.credits_expired += creditsOf(row.micro);
  for (const row of spends.rows) if (at(row.day)) at(row.day)!.made_with_credits += row.credits;
  for (const row of paid.rows) {
    const entry = at(row.day);
    if (!entry) continue;
    entry.paid_credits = creditsOf(row.paid);
    entry.builder_paid_credits = creditsOf(row.builder);
    entry.paid_cost_usd = usdOfCharged(num(row.paid)) * COST_OF_CHARGED;
  }
  for (const row of bill.rows) if (at(row.day) && at(row.day)!.ai_bill_usd !== null) at(row.day)!.ai_bill_usd = num(row.usd);
  for (const row of held.rows) if (at(row.day)) Object.assign(at(row.day)!, { held_credits: creditsOf(row.held), owed_credits: creditsOf(row.owed) });
  for (const row of tests.rows) if (at(row.day)) Object.assign(at(row.day)!, { tests: row.tests, team: row.team });
  const list = [...rows.values()];
  for (const row of list) {
    row.kept_usd = cents((row.gross_usd - row.refunds_usd) * KEEP_SHARE);
    row.gross_usd = cents(row.gross_usd);
    row.refunds_usd = cents(row.refunds_usd);
    if (row.paid_cost_usd !== null) row.paid_cost_usd = cents(row.paid_cost_usd);
    if (row.ai_bill_usd !== null) row.ai_bill_usd = cents(row.ai_bill_usd);
  }

  const sum = (pick: (row: MoneyDay) => number | null) => list.reduce((total, row) => total + (pick(row) ?? 0), 0);
  const total = totals.rows[0];
  const keptUsd = cents(sum(row => row.kept_usd));
  const paidCost = cents(sum(row => row.paid_cost_usd));
  const billDays = list.filter(row => row.ai_bill_usd !== null);
  const paidBillCost = billDays.reduce((usd, row) => usd + (row.paid_cost_usd ?? 0), 0);
  const latest = held.rows.at(-1);
  const plan = plans.rows[0], made = line.rows[0], ran = funnel.rows[0], open = state.rows[0];
  // The money jobs' latest ticks (src/app/money-tick.ts): what the dry tick found each round would do, and the live tick's rounds.
  const { rows: ticks } = await db.query<{ key: string; value: string; updated_at: Date }>("select key, value, updated_at from ops_state where key in ('money_tick_dry', 'money_tick')");
  const tick = (key: string) => { const row = ticks.find(r => r.key === key); return row ? { ...JSON.parse(row.value), updated_at: new Date(row.updated_at).toISOString() } : null; };
  const jobs = { dry: tick("money_tick_dry"), on: tick("money_tick") };
  return {
    rows: list,
    jobs,
    summary: {
      days, keep_share: KEEP_SHARE, markup_bps: CREDIT_MARKUP_BPS, first_sale_at: total.first_sale_at ? new Date(total.first_sale_at).toISOString() : null,
      gross_usd: cents(sum(row => row.gross_usd)), kept_usd: keptUsd,
      sales: { pack500: sum(row => row.pack500), pack1000: sum(row => row.pack1000), pack2500: sum(row => row.pack2500), plan_new: sum(row => row.plan_new), plan_renewed: sum(row => row.plan_renewed) },
      refunds: sum(row => row.refunds), refunds_usd: cents(sum(row => row.refunds_usd)),
      credits_clawed_back: cents(sum(row => row.credits_clawed_back)), credits_unrecovered: cents(sum(row => row.credits_unrecovered)),
      buyers: total.buyers, first_buyers: total.first_buyers, active_builders: total.active_builders, active_buyers: total.active_buyers,
      buyer_share: total.active_builders ? total.active_buyers / total.active_builders : null,
      plans: { active: plan.renewing + plan.cancelling, cancelling: plan.cancelling, new: sum(row => row.plan_new), renewed: sum(row => row.plan_renewed), ended: sum(row => row.plans_ended) },
      paid: {
        read_from: paidFrom, credits: cents(sum(row => row.paid_credits)), builder_credits: cents(sum(row => row.builder_paid_credits)), cost_usd: paidCost,
        margin_usd: paidFrom === null ? null : cents(keptUsd - paidCost), invite_credits: invites.rows[0].credits, earned_credits: rewards.rows[0].credits,
        credits_expired: cents(sum(row => row.credits_expired)), made_with_credits: sum(row => row.made_with_credits),
      },
      ai_bill: {
        known_from: meterFrom, days: billDays.length, usd: cents(billDays.reduce((usd, row) => usd + (row.ai_bill_usd ?? 0), 0)),
        // The bill less what credits paid for: free AI, and everything else nobody pays for (staging, triage, the profiler).
        unpaid_usd: cents(Math.max(0, billDays.reduce((usd, row) => usd + (row.ai_bill_usd ?? 0), 0) - paidBillCost)),
      },
      held: latest ? {
        credits: creditsOf(latest.held), people: latest.holders, cost_usd: cents(usdOfCharged(num(latest.held)) * COST_OF_CHARGED),
        owed_credits: creditsOf(latest.owed), owing_people: latest.owing, read_at: new Date(latest.read_at).toISOString(),
      } : null,
      made_with: { plan_people: made.plan_people, plan_bots: made.plan_bots, paid_bots: made.paid_bots },
      funnel: { days: MONEY_LIMITS.funnelDays, within_days: MONEY_LIMITS.boughtWithinDays, ran_out: ran.ran_out, builder: ran.builder, bots: ran.bots, buttons: ran.buttons, bought: ran.bought, paywall: { ...paywall.rows[0], by_trigger: triggers.rows, by_device: devices.rows, by_product: products.rows } },
      tests: sum(row => row.tests), team: sum(row => row.team),
      processing: { events_waiting: open.events_waiting, events_failing: open.events_failing, unconsumed: open.unconsumed, skus_wrong_at: open.skus_wrong_at ? new Date(open.skus_wrong_at).toISOString() : null },
    },
  };
}
