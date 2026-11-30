import type { Db, Sql } from "../db.ts";
import type { PlanProduct } from "../shared/paywall.ts";

/** Use the same paid-through date and tier precedence for wallets and gates. */
export async function activeDiscordPlan(db: Db | Sql, owner: string, provider?: "discord" | "stripe") {
  const { rows: [plan] } = await db.query<{
    product: PlanProduct; provider: string; entitlement: string; subscription: string | null; status: number | null;
    ends_at: Date | null; period_end: Date | null;
  }>(`
    select p.product, p.provider, p.entitlement, coalesce(p.subscription, s.subscription) as subscription, s.status,
      coalesce(p.ends_at, case when s.status = 2 then s.period_end end) as ends_at, s.period_end
    from credit_purchases p left join lateral (
      select subscription, status, period_end from credit_subscriptions s where s.owner = p.owner
        and s.provider = p.provider
        and (s.subscription = p.subscription or (p.subscription is null
          and coalesce(s.tier, 'plus') = case when p.product = 'pro' then 'pro' else 'plus' end))
      order by s.updated_at desc limit 1
    ) s on true
    where p.owner = $1 ${provider ? "and p.provider = $2" : ""} and p.product in ('plan', 'pro') and not p.deleted and p.ended_at is null
      and s.status is distinct from 1
      and coalesce(p.ends_at, case when s.status = 2 then s.period_end end, 'infinity'::timestamptz) > now()
    order by (p.product = 'pro') desc, p.received_at desc, p.entitlement desc limit 1`, provider ? [owner, provider] : [owner]);
  return plan;
}
