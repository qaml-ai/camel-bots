import type { Db } from "../db.ts";
import { isSnowflake, snowflakeTime } from "../discord/api.ts";
import { TEAM_SQL, USAGE_SQL } from "./queries.ts";
import { MESSAGED_SQL } from "./referrals-report.ts";
import { personSpendSql } from "./spend.ts";

export async function creatorsReport(db: Db, team: string[], now = new Date()) {
  const start = new Date(now); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - 29);
  const { rows } = await db.query(`with spend as (${personSpendSql("($2::timestamptz at time zone 'utc')::date")})
    select c.*, u.name, u.created_at as joined, ${TEAM_SQL("u.id")} as team,
      (select count(*)::int from user_days d where d.owner=u.id) as active_days,
      (select count(*)::int from app_bots b where b.owner=u.id and exists(select 1 from bot_versions v where v.bot=b.bot)) as live_bots,
      (select count(distinct e.user_id)::int from bot_events e join app_bots b using(bot)
        where b.owner=u.id and e.at >= $3::timestamptz - interval '7 days' and e.user_id <> u.id and ${USAGE_SQL("e")}='used') as people_reached_7d,
      coalesce(s.builder+s.previews+s.bots,0)::float8 as ai_usd_30d,
      (select count(*)::int from referrals r where r.referrer=u.id and r.state <> 'void' and r.claimed_at >= c.applied_at) as signups,
      (select count(*)::int from referrals r where r.referrer=u.id and r.state <> 'void' and r.claimed_at >= greatest(c.applied_at,$2)) as signups_30d,
      (select count(*)::int from referrals r where r.referrer=u.id and r.state <> 'void' and r.claimed_at >= c.applied_at and ${MESSAGED_SQL("r.friend")}) as messaged,
      (select count(*)::int from creator_makers m where m.creator=u.id and m.counted) as makers,
      (select count(*)::int from creator_makers m where m.creator=u.id and m.counted and m.at >= $2) as makers_30d
    from creators c join users u on u.id=c.user_id left join spend s on s.owner=u.id order by c.applied_at,c.user_id`, [team, start, now]);
  const iso = (date: Date | null) => date?.toISOString() ?? null;
  const pending = rows.filter(r => r.status === "pending").map(r => ({ id: r.user_id as string, name: r.name as string,
    applied_at: iso(r.applied_at), code: r.code as string, social_url: r.social_url as string, video_url: r.video_url as string,
    joined: iso(r.joined), active_days: r.active_days as number, live_bots: r.live_bots as number, people_reached_7d: r.people_reached_7d as number,
    discord_account_days: isSnowflake(r.user_id) ? Math.floor((now.getTime() - snowflakeTime(r.user_id)) / 86_400_000) : null, team: r.team as boolean }));
  const accounts = rows.filter(r => r.status === "approved" || r.status === "removed");
  const creators = accounts.map(r => ({ id: r.user_id as string, name: r.name as string, status: (r.status === "approved" && r.active_until <= now ? "ended" : r.status) as string, code: r.code as string,
    approved_at: r.status === "approved" ? iso(r.decided_at) : null, active_until: iso(r.active_until), limits_on: r.limits_on as boolean,
    views: r.views as number, signups: r.signups as number, messaged: r.messaged as number, makers: r.makers as number,
    ai_usd_30d: r.ai_usd_30d as number, team: r.team as boolean,
    flags: [...(r.signups >= 5 && (r.signups - r.messaged) * 2 > r.signups ? ["idle_friends"] : []), ...(r.team ? ["team"] : [])] }));
  const sum = (key: string) => accounts.reduce((n, r) => n + Number(r[key]), 0);
  const ai = sum("ai_usd_30d"), makers = sum("makers_30d");
  return { summary: { pending: pending.length, active: rows.filter(r => r.status === "approved" && r.active_until > now).length,
    ended: rows.filter(r => r.status === "approved" && r.active_until <= now).length, removed: rows.filter(r => r.status === "removed").length,
    signups_30d: sum("signups_30d"), makers_30d: makers, ai_usd_30d: ai, usd_per_maker_30d: makers ? ai / makers : null }, pending, creators };
}
