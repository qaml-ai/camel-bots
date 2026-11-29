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
