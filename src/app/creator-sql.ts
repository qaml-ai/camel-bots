import type { Db, Sql } from "../db.ts";
import type { PaidTier, PlanTier } from "../shared/tiers.ts";
import { FIRST_LIVE_SQL } from "../api/community-card.ts";
import { CREATORS } from "../shared/creators.ts";
import { FREE_TIER } from "../shared/free-tier.ts";

export const CREATOR_ACTIVE_DAYS_SQL = "(select count(*)::int from user_days d where d.owner = users.id)";
export const CREATOR_QUALIFIES_SQL = (transfers: boolean) => `((select count(*) from (select 1 from user_days d where d.owner=users.id limit ${CREATORS.minActiveDays}) days) >= ${CREATORS.minActiveDays} and (${FIRST_LIVE_SQL(transfers).replace(/ as first_live$/, "")}) is not null)`;
export const CREATOR_OFFER_SQL = (transfers: boolean) => `(${CREATOR_QUALIFIES_SQL(transfers)} and not exists(select 1 from creators c where c.user_id = users.id))`;
/** Limits run until the date, and past it while a video added before the date waits for the team. */
export const creatorLimitsOnSql = (c: string, now: string) => `(${c}.status = 'approved' and (${c}.active_until > ${now}
  or exists(select 1 from creator_videos w where w.creator = ${c}.user_id and w.approved_at is null and w.rejected_at is null and w.added_at < ${c}.active_until)))`;
export const CREATOR_STATUS_SQL = (transfers: boolean) => `coalesce((select case when c.status = 'approved' and not ${creatorLimitsOnSql("c", "now()")} then 'ended' else c.status end
  from creators c where c.user_id = users.id), case when ${CREATOR_QUALIFIES_SQL(transfers)} then 'offer' end) as creator`;
export const creatorActiveSql = (owner: string, now = "now()") => `exists(select 1 from creators c where c.user_id = ${owner} and ${creatorLimitsOnSql("c", now)})`;
/**
 * One allowance rule for camelRun, turn budgets and the reports. A team-set bot budget replaces everyone's, higher or
 * lower. Creators get five times the free base, never less than a team budget. Explicit node budgets (evaluations)
 * remain the fallback; production supplies FREE_TIER. First days are UTC calendar days, not 48 hours.
 */
export const dailyAllowanceSql = (user: string, fallback: string, bucket: "builder" | "bot" = "bot", now = "now()") => {
  const own = bucket === "bot" ? `${user}.ai_daily_usd` : "null::numeric";
  const base = bucket === "builder"
    ? `case when (${fallback})::numeric = ${FREE_TIER.builderDailyUsd} and ${firstDaysSql(user, now)} then ${FREE_TIER.firstDaysDailyUsd} else (${fallback})::numeric end`
    : `(${fallback})::numeric`;
  return `case when ${creatorActiveSql(`${user}.id`, now)} then greatest((${base}) * ${FREE_TIER.creatorMultiplier}, ${own}) else coalesce(${own}, (${base})) end`;
};

export const firstDaysSql = (user: string, now = "now()") =>
  `((${now}::timestamptz at time zone 'utc')::date >= (${user}.created_at at time zone 'utc')::date
    and (${now}::timestamptz at time zone 'utc')::date < (${user}.created_at at time zone 'utc')::date + ${FREE_TIER.firstDays})`;

const purchasesSchema = new WeakMap<object, Promise<boolean>>();
const purchasesSchemaResolved = new WeakMap<object, boolean>();

/** Pre-seed `hasPurchasesSchema(db)` for a fresh per-request `db` pool when the isolate already verified the schema. */
export function primePurchasesSchema(db: object, available: boolean): void {
  purchasesSchemaResolved.set(db, available);
  purchasesSchema.set(db, Promise.resolve(available));
}

/** Synchronous peek at whether `hasPurchasesSchema(db)` resolved `true` on this request's `db`. */
export function peekPurchasesSchema(db: object): boolean | undefined {
  return purchasesSchemaResolved.get(db);
}

export function hasPurchasesSchema(db: Db | Sql, sql: Db | Sql = db): Promise<boolean> {
  const cached = purchasesSchema.get(db);
  if (cached) return cached;
  const check = sql.query<{ ok: boolean }>(
    "select to_regclass('credit_purchases') is not null and to_regclass('credit_subscriptions') is not null as ok",
  ).then(result => {
    const ok = Boolean(result.rows[0]?.ok);
    purchasesSchemaResolved.set(db, ok);
    return ok;
  }).catch(error => {
    purchasesSchema.delete(db);
    purchasesSchemaResolved.delete(db);
    throw error;
  });
  purchasesSchema.set(db, check);
  return check;
}

/** The latest subscription status (Discord or Stripe) can end a cancelled entitlement before its end event arrives. */
const livePurchasesSql = (owner: string, now: string) => `from credit_purchases p
  left join lateral (
    select status, period_end from credit_subscriptions s
    where s.provider = p.provider and (s.subscription = p.subscription or (p.subscription is null and s.owner = p.owner))
    order by s.updated_at desc limit 1
  ) s on true
  where p.owner = ${owner} and p.product in ('plan', 'pro') and not p.deleted
    and p.ended_at is null and (p.ends_at is null or p.ends_at > ${now})
    and s.status is distinct from 1
    and not (s.status = 2 and s.period_end is not null and s.period_end <= ${now})`;

export const activePaidPlanSql = (ownerExpr: string, nowExpr = "now()", purchasesAvailable = true): string =>
  purchasesAvailable ? `exists(select 1 ${livePurchasesSql(ownerExpr, nowExpr)})` : "false";

export const activePaidTierSql = (owner: string, now = "now()", purchasesAvailable = true): string =>
  purchasesAvailable ? `(select case when p.product = 'pro' then 'pro' else 'plus' end ${livePurchasesSql(owner, now)}
    order by (p.product = 'pro') desc limit 1)` : "null::text";

export async function activeOwnerTier(db: Db | Sql, owner: string, now = new Date(), purchasesAvailable?: boolean): Promise<PlanTier> {
  if (!(purchasesAvailable ?? await hasPurchasesSchema(db))) return "free";
  const { rows: [row] } = await db.query<{ tier: PaidTier | null }>(`select ${activePaidTierSql("$1", "$2")} as tier`, [owner, now]);
  return row.tier ?? "free";
}

export const monthlyAllowanceSql = (user: string, now = "now()", purchasesAvailable = true): string => `case
  when ${activePaidPlanSql(`${user}.id`, now, purchasesAvailable)} then 0::numeric
  when ${creatorActiveSql(`${user}.id`, now)} then greatest((${FREE_TIER.monthlyUsd * FREE_TIER.creatorMultiplier})::numeric, coalesce(${user}.ai_daily_usd, 0::numeric))
  else coalesce(${user}.ai_daily_usd, (${FREE_TIER.monthlyUsd})::numeric) end`;

export const monthlyCoveredSql = (userExpr: string, modeParam: string, teamParam: string): string =>
  `(${modeParam} = 'on' or (${modeParam} = 'team' and (${userExpr} like 'pw\\_%' escape '\\' or ${userExpr} = any(${teamParam}::text[]))))`;
