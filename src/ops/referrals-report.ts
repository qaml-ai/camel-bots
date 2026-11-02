/**
 * Referral attribution, grants and refunds (docs/referrals.md), for noticing farming early: claims a day, the top
 * referrers this month with how many of their friends never messaged camel-builder or published a bot, and the budget
 * used. Team pairs are counted apart; reservations include them in the budget.
 */
import type { Db } from "../db.ts";
import { creditsOf } from "../app/credit-skus.ts";
import { DUE_SQL, type ReferralMode } from "../app/referrals.ts";
import { TEAM_SQL } from "./queries.ts";

export interface ReferralSettings { mode: ReferralMode; monthlyUsd: number }
export const DEFAULT_REFERRALS: ReferralSettings = { mode: "off", monthlyUsd: 10_000 };
interface ReferralDetail {
  credits: number; friend: string; friend_name: string; referrer: string; referrer_name: string; state: string;
  claimed_at: Date; friend_month: string | null; friend_granted_at: Date | null; referrer_month: string | null;
  referrer_granted_at: Date | null; voided_at: Date | null; void_reason: string | null;
  friend_refunded_at: Date | null; friend_refund_amount: string | null;
  referrer_refunded_at: Date | null; referrer_refund_amount: string | null;
}
const METRICS = ["codes", "claims", "refused", "friend_grants", "referrer_grants", "capped", "void", "credits_granted", "credits_refunded"] as const;
/** Whether friend `f` (a users row's id column) ever messaged camel-builder (the web, DMs, ChatGPT), as after-signin's `built` reads it. */
export const MESSAGED_SQL = (f: string) => `(exists (select 1 from builder_daily d where d.owner = ${f}) or exists (select 1 from builder_sends s where s.source <> 'heal' and s.owner = ${f})
  or exists (select 1 from builder_dm_turns t where t.owner = ${f}))`;
/** Whether friend `f` has a published bot (a version released, as FIRST_LIVE_SQL). */
const PUBLISHED_SQL = (f: string) => `exists (select 1 from app_bots b join bot_versions v using (bot) where b.owner = ${f})`;
const empty = () => ({ ...Object.fromEntries(METRICS.map(key => [key, 0])) as Record<typeof METRICS[number], number>, refused_by_reason: {} as Record<string, number> });
export const REFERRAL_TEAM_PAIR_SQL = `(${TEAM_SQL("r.referrer")} or ${TEAM_SQL("r.friend")})`;

/** Today's UTC bucket is partial. Capped counts on its claim's day (a claim is capped or paid as it's made). */
export async function referralsReport(db: Db, team: string[], days = 30, settings = DEFAULT_REFERRALS, user?: string, now = new Date()) {
  const end = new Date(now); end.setUTCHours(0, 0, 0, 0); end.setUTCDate(end.getUTCDate() + 1);
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - days);
  const month = now.toISOString().slice(0, 7) + "-01";
  const [daily, budget, top, person] = await Promise.all([
    db.query(`with events as (
      select c.created_at as at, ${TEAM_SQL("c.user_id")} as team, 'codes' as kind, 1::bigint as n, null::text as reason from referral_codes c
      union all select e.at, (${TEAM_SQL("e.subject")} or coalesce(${TEAM_SQL("e.detail->>'referrer'")}, false)),
        'refused', 1, coalesce(e.detail->>'reason', 'unknown') from ops_events e where e.kind = 'referral_refused'
      union all select e.at, ${REFERRAL_TEAM_PAIR_SQL}, e.kind, e.n, null from referrals r cross join lateral (values
        (r.claimed_at, 'claims', 1::bigint),
        (r.friend_granted_at, 'friend_grants', 1),
        (r.referrer_granted_at, 'referrer_grants', 1),
        (r.claimed_at, 'capped', case when r.state = 'capped' then 1 else 0 end),
        (r.voided_at, 'void', 1),
        (r.friend_granted_at, 'credits_granted', r.credits), (r.referrer_granted_at, 'credits_granted', r.credits),
        (r.friend_refunded_at, 'refund_micro', coalesce(r.friend_refund_amount, 0)),
        (r.referrer_refunded_at, 'refund_micro', coalesce(r.referrer_refund_amount, 0))
      ) e(at, kind, n)
    ) select to_char(at at time zone 'utc', 'YYYY-MM-DD') as day, team, kind, reason, sum(n) as n
      from events where at >= $2 and at < $3 and n > 0 group by 1, 2, 3, 4`, [team, start, end]),
    db.query(`select
      (select count(*) from referrals x where x.state <> 'void' and x.claimed_at >= $4)::int as referred,
      (select count(*) from referrals x where x.state <> 'void' and x.claimed_at >= $4 and not ${MESSAGED_SQL("x.friend")})::int as never_messaged,
      (select count(*) from referrals x where x.state <> 'void' and x.claimed_at >= $4 and not ${PUBLISHED_SQL("x.friend")})::int as never_published,
      coalesce(sum(credits) filter (where friend_month = $2),0)::int + coalesce(sum(credits) filter (where referrer_month = $2),0)::int as reserved_credits,
      count(*) filter (where ($3 = 'on' or ($3 = 'team' and ${TEAM_SQL("r.referrer")}))
        and (${DUE_SQL("'friend'")} or (${DUE_SQL("'referrer'")} and
          (select count(*) from referrals c where c.referrer = r.referrer and c.referrer_month = $2) < 10)))::int as waiting_for_budget
      from referrals r`, [team, month, settings.mode, start]),
    db.query(`with current as (select * from referrals where
        (claimed_at >= $2::date::timestamp at time zone 'utc' and claimed_at < $3)
        or (referrer_granted_at >= $2::date::timestamp at time zone 'utc' and referrer_granted_at < $3)
),
      friends as (select f.referrer, f.friend, ${MESSAGED_SQL("f.friend")} as messaged, ${PUBLISHED_SQL("f.friend")} as published
        from referrals f where f.state <> 'void' and f.referrer in (select referrer from current))
      select u.id, u.name, ${TEAM_SQL("u.id")} as team,
        count(*) filter (where r.claimed_at >= $2::date::timestamp at time zone 'utc' and r.claimed_at < $3)::int as friends_claimed,
        count(*) filter (where r.referrer_granted_at >= $2::date::timestamp at time zone 'utc' and r.referrer_granted_at < $3)::int as granted,
        count(*) filter (where r.state = 'capped' and r.claimed_at >= $2::date::timestamp at time zone 'utc' and r.claimed_at < $3)::int as capped,
        (select count(*) from friends f where f.referrer = u.id)::int as friends_all_time,
        (select count(*) from friends f where f.referrer = u.id and not f.messaged)::int as friends_never_messaged,
        (select count(*) from friends f where f.referrer = u.id and not f.published)::int as friends_never_published
      from current r join users u on u.id = r.referrer group by u.id order by friends_claimed desc, u.id limit 20`, [team, month, end]),
    user ? db.query<ReferralDetail>(`select r.credits, r.friend, f.name as friend_name, r.referrer, u.name as referrer_name, r.state, r.claimed_at,
      r.friend_month::text, r.friend_granted_at,
      r.referrer_month::text, r.referrer_granted_at, r.voided_at, r.void_reason,
      r.friend_refunded_at, r.friend_refund_amount, r.referrer_refunded_at, r.referrer_refund_amount
      from referrals r join users f on f.id = r.friend join users u on u.id = r.referrer
      where r.friend = $1 or r.referrer = $1 order by r.claimed_at desc, r.friend`, [user]) : null,
  ]);
  const rows = Array.from({ length: days }, (_, i) => ({ day: new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10), ...empty(), team: empty() }));
  const summary = { ...empty(), team: empty() };
  for (const event of daily.rows) {
    const row = rows.find(row => row.day === event.day);
    if (!row) continue;
    for (const totals of [event.team ? row.team : row, event.team ? summary.team : summary]) {
      if (event.kind === "refund_micro") totals.credits_refunded += Number(event.n);
      else if (event.kind in totals && event.kind !== "refused_by_reason") totals[event.kind as typeof METRICS[number]] += Number(event.n);
      if (event.kind === "refused") totals.refused_by_reason[event.reason] = (totals.refused_by_reason[event.reason] ?? 0) + Number(event.n);
    }
  }
  // Convert only after summing micro-USD, so fractional-credit refunds don't lose a credit per side.
  for (const row of [...rows, summary]) for (const totals of [row, row.team]) totals.credits_refunded = creditsOf(totals.credits_refunded);
  const reservedCredits = budget.rows[0].reserved_credits;
  return {
    days, rows, summary,
    // Of the accounts referred in these days (void left out): how many never messaged camel-builder, and never
    // published a bot. Real friends mostly do one; farmed accounts mostly do neither.
    referred: { accounts: budget.rows[0].referred, never_messaged: budget.rows[0].never_messaged, never_published: budget.rows[0].never_published,
      never_messaged_pct: pct(budget.rows[0].never_messaged, budget.rows[0].referred), never_published_pct: pct(budget.rows[0].never_published, budget.rows[0].referred) },
    month: { month, mode: settings.mode, reserved_credits: reservedCredits, budget_credits: settings.monthlyUsd * 100, waiting_for_budget: budget.rows[0].waiting_for_budget },
    // A referrer with 5 or more friends, most of whom never messaged camel-builder, looks like accounts made for the
    // credits (`idle_friends`): a review signal only, for `scripts/ops.ts referral void`.
    top_referrers: top.rows.map(({ team, ...row }) => ({ ...row,
      flags: [row.friends_all_time >= 5 && row.friends_never_messaged * 2 > row.friends_all_time && "idle_friends", team && "team"].filter(Boolean) })),
    ...(person ? { user: { id: user, as_referrer: person.rows.filter(row => row.referrer === user).map(refundCredits), as_friend: person.rows.filter(row => row.friend === user).map(refundCredits) } } : {}),
  };
}

const pct = (n: number, of: number) => of ? Math.round(n * 1000 / of) / 10 : null;

function refundCredits(row: ReferralDetail) {
  return { ...row, friend_refund_credits: creditsOf(Number(row.friend_refund_amount ?? 0)), referrer_refund_credits: creditsOf(Number(row.referrer_refund_amount ?? 0)) };
}
