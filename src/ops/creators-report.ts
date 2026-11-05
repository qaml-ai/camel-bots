import type { CreatorProfile, VideoAuthorCheck } from "../shared/creators.ts";
import type { Db } from "../db.ts";
import { isSnowflake, snowflakeTime } from "../discord/api.ts";
import { TEAM_SQL, USAGE_SQL } from "./queries.ts";
import { MESSAGED_SQL } from "./referrals-report.ts";
import { personSpendSql } from "./spend.ts";

export async function creatorsReport(db: Db, team: string[], now = new Date()) {
  const start = new Date(now); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - 29);
  const { rows } = await db.query(`with spend as (${personSpendSql("($2::timestamptz at time zone 'utc')::date")})
    select c.*, u.name,
      coalesce((select jsonb_agg(jsonb_build_object('platform',p.platform,'handle',p.handle,'url',p.url) order by p.added_at,p.key)
        from creator_profiles p where p.user_id=c.user_id),'[]'::jsonb) as profiles, u.created_at as joined, ${TEAM_SQL("u.id")} as team,
      (select count(*)::int from user_days d where d.owner=u.id) as active_days,
      (select count(*)::int from app_bots b where b.owner=u.id and exists(select 1 from bot_versions v where v.bot=b.bot)) as live_bots,
      (select count(distinct e.user_id)::int from bot_events e join app_bots b using(bot)
        where b.owner=u.id and e.at >= $3::timestamptz - interval '7 days' and e.user_id <> u.id and ${USAGE_SQL("e")}='used') as people_reached_7d,
      coalesce(s.builder+s.previews+s.bots,0)::float8 as ai_usd_30d,
      (select count(*)::int from referrals r where r.referrer=u.id and r.state <> 'void' and r.claimed_at >= c.applied_at) as signups,
      (select count(*)::int from referrals r where r.referrer=u.id and r.state <> 'void' and r.claimed_at >= greatest(c.applied_at,$2)) as signups_30d,
      (select count(*)::int from referrals r where r.referrer=u.id and r.state <> 'void' and r.claimed_at >= c.applied_at and ${MESSAGED_SQL("r.friend")}) as messaged,
      (select count(*)::int from creator_makers m where m.creator=u.id and m.counted) as makers,
      (select count(*)::int from creator_videos v where v.creator=u.id and v.rejected_at is null) as videos,
      (select max(v.added_at) from creator_videos v where v.creator=u.id and v.rejected_at is null) as last_video_at,
      (select count(*)::int from creator_makers m where m.creator=u.id and m.counted and m.at >= $2) as makers_30d
    from creators c join users u on u.id=c.user_id left join spend s on s.owner=u.id order by c.applied_at,c.user_id`, [team, start, now]);
  const iso = (date: Date | null) => date?.toISOString() ?? null;
  const pending = rows.filter(r => r.status === "pending").map(r => ({ id: r.user_id as string, name: r.name as string,
    applied_at: iso(r.applied_at), code: r.code as string, social_url: r.social_url as string, video_url: r.video_url as string,
    profiles: r.profiles as Array<Pick<CreatorProfile, "platform" | "handle" | "url">>, video_author: r.video_author as string | null, video_check: (r.video_check ?? "unchecked") as VideoAuthorCheck,
    joined: iso(r.joined), active_days: r.active_days as number, live_bots: r.live_bots as number, people_reached_7d: r.people_reached_7d as number,
    discord_account_days: isSnowflake(r.user_id) ? Math.floor((now.getTime() - snowflakeTime(r.user_id)) / 86_400_000) : null, team: r.team as boolean }));
  const accounts = rows.filter(r => r.status === "approved" || r.status === "removed");
  const creators = accounts.map(r => ({ id: r.user_id as string, name: r.name as string, status: (r.status === "approved" && r.active_until <= now ? "ended" : r.status) as string, code: r.code as string,
    approved_at: r.status === "approved" ? iso(r.decided_at) : null, active_until: iso(r.active_until), limits_on: r.limits_on as boolean,
    discord_role: (r.discord_role ?? "off") as "on" | "not_in_server" | "off",
    views: r.views as number, signups: r.signups as number, messaged: r.messaged as number, makers: r.makers as number,
    profiles: r.profiles as Array<Pick<CreatorProfile, "platform" | "handle" | "url">>,
    videos: r.videos as number, last_video_at: iso(r.last_video_at),
    ai_usd_30d: r.ai_usd_30d as number, team: r.team as boolean,
    flags: [...(r.signups >= 5 && (r.signups - r.messaged) * 2 > r.signups ? ["idle_friends"] : []), ...(r.team ? ["team"] : [])] }));
  const sum = (key: string) => accounts.reduce((n, r) => n + Number(r[key]), 0);
  const ai = sum("ai_usd_30d"), makers = sum("makers_30d");
  const { rows: videos } = await db.query(`select v.*, u.name, c.code from creator_videos v join users u on u.id=v.creator
    join creators c on c.user_id=v.creator where v.added_at >= $1::timestamptz - interval '14 days'
    order by v.added_at desc,v.id desc limit 200`, [now]);
  const recent_videos = videos.map(v => ({ id: String(v.id), creator: v.creator as string, name: v.name as string,
    code: v.code as string, url: v.url as string, added_at: iso(v.added_at), rejected: !!v.rejected_at,
    author: v.author as string | null, author_check: (v.author_check ?? "unchecked") as VideoAuthorCheck }));
  return { summary: { pending: pending.length, active: rows.filter(r => r.status === "approved" && r.active_until > now).length,
    ended: rows.filter(r => r.status === "approved" && r.active_until <= now).length, removed: rows.filter(r => r.status === "removed").length,
    signups_30d: sum("signups_30d"), makers_30d: makers, ai_usd_30d: ai, usd_per_maker_30d: makers ? ai / makers : null }, pending, creators, recent_videos };
}

/** Compact text for the CLI and MCP; their JSON still carries the profile and author fields. */
export function compactCreatorsReport(report: Awaited<ReturnType<typeof creatorsReport>>) {
  // A server from before profiles sends none: the CLI may run ahead of the deploy it reads.
  const profiles = (rows: Array<Pick<CreatorProfile, "platform" | "handle">> | undefined) => (rows ?? []).map(p => `${p.platform} @${p.handle}`).join(", ");
  const owner = (author: string | null, check: VideoAuthorCheck) => author && check !== "unchecked" ? `by @${author} (${check})` : "owner not checked";
  return { ...report,
    pending: report.pending.map(r => ({ ...r, profiles: profiles(r.profiles), video_owner: owner(r.video_author, r.video_check) })),
    creators: report.creators.map(r => ({ ...r, profiles: profiles(r.profiles) })),
    recent_videos: report.recent_videos.map(v => ({ ...v, owner: owner(v.author, v.author_check) })),
  };
}
