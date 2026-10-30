/** Referral attribution, grants and refunds. Team pairs are separate; reservations include them in the budget. */
import type { Db } from "../db.ts";
import { creditsOf } from "../app/credit-skus.ts";
import { DUE_SQL, type ReferralMode } from "../app/referrals.ts";
import { TEAM_SQL } from "./queries.ts";

export interface ReferralSettings { mode: ReferralMode; monthlyUsd: number }
export const DEFAULT_REFERRALS: ReferralSettings = { mode: "off", monthlyUsd: 500 };
interface ReferralDetail {
  friend: string; friend_name: string; referrer: string; referrer_name: string; state: string;
  claimed_at: Date; friend_deferred: boolean; friend_month: string | null; friend_granted_at: Date | null;
  qualified_at: Date | null; qualified_by: string | null; referrer_month: string | null;
  referrer_granted_at: Date | null; voided_at: Date | null; void_reason: string | null; others_count: number;
  friend_refunded_at: Date | null; friend_refund_amount: string | null;
  referrer_refunded_at: Date | null; referrer_refund_amount: string | null;
}
const METRICS = ["codes", "claims", "refused", "friend_grants", "friend_deferred", "deferred_grants", "qualified_reach", "qualified_purchase", "referrer_grants", "capped", "expired", "void", "credits_granted", "credits_refunded"] as const;
const empty = () => ({ ...Object.fromEntries(METRICS.map(key => [key, 0])) as Record<typeof METRICS[number], number>, refused_by_reason: {} as Record<string, number> });
const pairTeam = `(${TEAM_SQL("r.referrer")} or ${TEAM_SQL("r.friend")})`;

/** Today's UTC bucket is partial. Terminal states have no transition time: capped uses qualified_at, expired day 14. */
export async function referralsReport(db: Db, team: string[], days = 30, settings = DEFAULT_REFERRALS, user?: string, now = new Date()) {
  const end = new Date(now); end.setUTCHours(0, 0, 0, 0); end.setUTCDate(end.getUTCDate() + 1);
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - days);
  const month = now.toISOString().slice(0, 7) + "-01";
  const [daily, budget, top, person] = await Promise.all([
    db.query(`with events as (
      select c.created_at as at, ${TEAM_SQL("c.user_id")} as team, 'codes' as kind, 1::bigint as n, null::text as reason from referral_codes c
      union all select e.at, (${TEAM_SQL("e.subject")} or coalesce(${TEAM_SQL("e.detail->>'referrer'")}, false)),
        'refused', 1, coalesce(e.detail->>'reason', 'unknown') from ops_events e where e.kind = 'referral_refused'
      union all select e.at, ${pairTeam}, e.kind, e.n, null from referrals r cross join lateral (values
        (r.claimed_at, 'claims', 1::bigint),
        (r.claimed_at, 'friend_deferred', case when r.friend_deferred then 1 else 0 end),
        (r.friend_granted_at, 'friend_grants', 1),
        (r.friend_granted_at, 'deferred_grants', case when r.friend_deferred then 1 else 0 end),
        (r.qualified_at, 'qualified_reach', case when r.qualified_by = 'reach' then 1 else 0 end),
        (r.qualified_at, 'qualified_purchase', case when r.qualified_by = 'purchase' then 1 else 0 end),
        (r.referrer_granted_at, 'referrer_grants', 1),
        (r.qualified_at, 'capped', case when r.state = 'capped' then 1 else 0 end),
        (r.claimed_at + interval '14 days', 'expired', case when r.state = 'expired' then 1 else 0 end),
        (r.voided_at, 'void', 1),
        (r.friend_granted_at, 'credits_granted', 500), (r.referrer_granted_at, 'credits_granted', 500),
        (r.friend_refunded_at, 'refund_micro', coalesce(r.friend_refund_amount, 0)),
        (r.referrer_refunded_at, 'refund_micro', coalesce(r.referrer_refund_amount, 0))
      ) e(at, kind, n)
    ) select to_char(at at time zone 'utc', 'YYYY-MM-DD') as day, team, kind, reason, sum(n) as n
      from events where at >= $2 and at < $3 and n > 0 group by 1, 2, 3, 4`, [team, start, end]),
    db.query(`select
      count(*) filter (where friend_month = $2)::int + count(*) filter (where referrer_month = $2)::int as reserved_sides,
      count(*) filter (where ($3 = 'on' or ($3 = 'team' and ${TEAM_SQL("r.referrer")}))
        and (${DUE_SQL("'friend'")} or (${DUE_SQL("'referrer'")} and
          (select count(*) from referrals c where c.referrer = r.referrer and c.referrer_month = $2) < 10)))::int as waiting_for_budget
      from referrals r`, [team, month, settings.mode]),
    db.query(`with current as (select * from referrals where
        (claimed_at >= $2::date::timestamp at time zone 'utc' and claimed_at < $3)
        or (referrer_granted_at >= $2::date::timestamp at time zone 'utc' and referrer_granted_at < $3)
        or (state = 'capped' and qualified_at >= $2::date::timestamp at time zone 'utc' and qualified_at < $3)),
      shared as (select r.referrer from referrals r cross join lateral jsonb_array_elements_text(coalesce(r.signals->'others', '[]')) o(id)
        group by r.referrer, o.id having count(distinct r.friend) >= 2)
      select u.id, u.name, ${TEAM_SQL("u.id")} as team,
        count(*) filter (where r.claimed_at >= $2::date::timestamp at time zone 'utc' and r.claimed_at < $3)::int as friends_claimed,
        count(*) filter (where r.referrer_granted_at >= $2::date::timestamp at time zone 'utc' and r.referrer_granted_at < $3)::int as granted,
        count(*) filter (where r.state = 'capped' and r.qualified_at >= $2::date::timestamp at time zone 'utc' and r.qualified_at < $3)::int as capped,
        (select count(*) from referrals f where f.referrer = u.id and not exists(select 1 from app_bots b where b.owner = f.friend)) >= 5 as no_bot_friends,
        exists(select 1 from shared s where s.referrer = u.id) as shared_others,
        exists(select 1 from ops_events e where e.kind = 'referral_refused' and e.at >= $2::date::timestamp at time zone 'utc'
          and e.at < $3 and e.detail->>'referrer' = u.id and e.detail->>'reason' in ('same_email','same_visitor')) as refused_same
      from current r join users u on u.id = r.referrer group by u.id order by friends_claimed desc, u.id limit 20`, [team, month, end]),
    user ? db.query<ReferralDetail>(`select r.friend, f.name as friend_name, r.referrer, u.name as referrer_name, r.state, r.claimed_at,
      r.friend_deferred, r.friend_month::text, r.friend_granted_at, r.qualified_at, r.qualified_by,
      r.referrer_month::text, r.referrer_granted_at, r.voided_at, r.void_reason,
      jsonb_array_length(coalesce(r.signals->'others', '[]')) as others_count,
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
  const reservedCredits = budget.rows[0].reserved_sides * 500;
  return {
    days, rows, summary,
    month: { month, mode: settings.mode, reserved_credits: reservedCredits, budget_credits: settings.monthlyUsd * 100, waiting_for_budget: budget.rows[0].waiting_for_budget },
    top_referrers: top.rows.map(({ no_bot_friends, shared_others, refused_same, team, ...row }) => ({ ...row, flags: [no_bot_friends && "no_bot_friends", shared_others && "shared_others", refused_same && "refused_same", team && "team"].filter(Boolean) })),
    ...(person ? { user: { id: user, as_referrer: person.rows.filter(row => row.referrer === user).map(refundCredits), as_friend: person.rows.filter(row => row.friend === user).map(refundCredits) } } : {}),
  };
}

function refundCredits(row: ReferralDetail) {
  return { ...row, friend_refund_credits: creditsOf(Number(row.friend_refund_amount ?? 0)), referrer_refund_credits: creditsOf(Number(row.referrer_refund_amount ?? 0)) };
}
