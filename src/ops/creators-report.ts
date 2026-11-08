import { CREATOR_PLATFORM_NAMES, creatorProfile, discordProfileUrl, videoNewProfile, type CreatorProfile, type VideoAuthorCheck, type VideoState, type DeclineReason } from "../shared/creators.ts";
import { creatorLimitsOnSql } from "../app/creator-sql.ts";
import type { Db } from "../db.ts";
import { isSnowflake, snowflakeTime } from "../discord/api.ts";
import { TEAM_SQL, USAGE_SQL } from "./queries.ts";
import { MESSAGED_SQL } from "./referrals-report.ts";
import { personSpendSql } from "./spend.ts";

/** Each creator's last videos, with what we decided and told them: their row on the Creators tab opens to these. */
const HISTORY = 5;
const newProfile = videoNewProfile;

export async function creatorsReport(db: Db, team: string[], now = new Date()) {
  const start = new Date(now); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - 29);
  const { rows } = await db.query(`with spend as (${personSpendSql("($2::timestamptz at time zone 'utc')::date")})
    select c.*, u.name, u.username, ${creatorLimitsOnSql("c", "$3")} as on_now,
      exists(select 1 from creator_videos w where w.creator=c.user_id and w.approved_at is null and w.rejected_at is null) as waiting,
      (select count(*)::int from creator_videos w where w.creator=c.user_id and w.approved_at is null and w.rejected_at is null) as videos_waiting,
      array(select w.new_profile from creator_videos w where w.creator=c.user_id and w.approved_at is null and w.rejected_at is null and w.new_profile is not null) as waiting_profiles,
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
      (select count(*)::int from creator_videos v where v.creator=u.id and v.approved_at is not null and v.rejected_at is null) as videos,
      (select max(v.added_at) from creator_videos v where v.creator=u.id and v.approved_at is not null and v.rejected_at is null) as last_video_at,
      (select count(*)::int from creator_makers m where m.creator=u.id and m.counted and m.at >= $2) as makers_30d,
      coalesce((select jsonb_agg(to_jsonb(h) - 'n' order by h.added_at desc, h.n desc) from (select v.id as n, v.id::text as id, v.url, v.added_at,
        case when v.rejected_at is not null then 'rejected' when v.approved_at is not null then 'approved' else 'waiting' end as state,
        v.reject_reason as reason, v.note, v.new_profile, v.author from creator_videos v where v.creator=u.id order by v.added_at desc, v.id desc limit ${HISTORY}) h),'[]'::jsonb) as history
    from creators c join users u on u.id=c.user_id left join spend s on s.owner=u.id order by c.applied_at,c.user_id`, [team, start, now]);
  const iso = (date: Date | null) => date?.toISOString() ?? null;
  const pending = rows.filter(r => r.status === "pending").map(r => ({ id: r.user_id as string, name: r.name as string, username: r.username as string | null, discord_url: discordProfileUrl(r.user_id),
    applied_at: iso(r.applied_at), code: r.code as string, social_url: r.social_url as string, video_url: r.video_url as string,
    profiles: r.profiles as Array<Pick<CreatorProfile, "platform" | "handle" | "url">>, video_author: r.video_author as string | null, video_check: (r.video_check ?? "unchecked") as VideoAuthorCheck,
    joined: iso(r.joined), active_days: r.active_days as number, live_bots: r.live_bots as number, people_reached_7d: r.people_reached_7d as number,
    discord_account_days: isSnowflake(r.user_id) ? Math.floor((now.getTime() - snowflakeTime(r.user_id)) / 86_400_000) : null, team: r.team as boolean }));
  const declined = rows.filter(r => r.status === "declined").sort((a, b) => b.decided_at - a.decided_at || a.user_id.localeCompare(b.user_id)).slice(0, 200)
    .map(r => ({ id: r.user_id as string, name: r.name as string, username: r.username as string | null, discord_url: discordProfileUrl(r.user_id),
      applied_at: iso(r.applied_at), decided_at: iso(r.decided_at), decided_by: r.decided_by as string | null,
      reason: (r.decline_reason ?? "other") as DeclineReason, note: r.decision_note as string | null, code: r.code as string, video_url: r.video_url as string,
      profiles: r.profiles as Array<Pick<CreatorProfile, "platform" | "handle" | "url">>, video_author: r.video_author as string | null, video_check: (r.video_check ?? "unchecked") as VideoAuthorCheck }));
  const accounts = rows.filter(r => r.status === "approved" || r.status === "removed");
  const creators = accounts.map(r => ({ id: r.user_id as string, name: r.name as string, username: r.username as string | null, discord_url: discordProfileUrl(r.user_id), status: (r.status === "approved" && !r.on_now ? "ended" : r.status) as string, code: r.code as string,
    approved_at: r.status === "approved" ? iso(r.decided_at) : null, active_until: iso(r.active_until), limits_on: r.limits_on as boolean,
    held: !!r.on_now && r.active_until <= now, waiting: r.waiting as boolean,
    history: (r.history as Array<{ id: string; url: string; added_at: string; state: VideoState; reason: string | null; note: string | null; new_profile: string | null; author: string | null }>)
      .map(({ author, ...h }) => ({ ...h, added_at: new Date(h.added_at).toISOString(), new_profile: newProfile(h.new_profile, author) })),
    discord_role: (r.discord_role ?? "off") as "on" | "not_in_server" | "off",
    views: r.views as number, signups: r.signups as number, messaged: r.messaged as number, makers: r.makers as number,
    profiles: (r.profiles as Array<Pick<CreatorProfile, "platform" | "handle" | "url">>).map(p => ({ ...p, waiting: (r.waiting_profiles as string[]).includes(creatorProfile(p.platform, p.url)?.key ?? "") })),
    videos: r.videos as number, last_video_at: iso(r.last_video_at),
    ai_usd_30d: r.ai_usd_30d as number, team: r.team as boolean,
    flags: [...(r.signups >= 5 && (r.signups - r.messaged) * 2 > r.signups ? ["idle_friends"] : []), ...(r.team ? ["team"] : [])] }));
  const sum = (key: string) => accounts.reduce((n, r) => n + Number(r[key]), 0);
  const ai = sum("ai_usd_30d"), makers = sum("makers_30d");
  const { rows: waiting } = await db.query(`select v.*, u.name, u.username, c.code, c.active_until,
      ${creatorLimitsOnSql("c", "$1")} and c.active_until <= $1 as held,
      coalesce((select jsonb_agg(p order by p.added_at desc,p.id::bigint desc) from
        (select id::text, url, added_at from creator_videos where creator=v.creator and approved_at is not null and rejected_at is null
          order by added_at desc,creator_videos.id desc limit 3) p),'[]'::jsonb) as previous
    from creator_videos v join users u on u.id=v.creator join creators c on c.user_id=v.creator
    where c.status='approved' and v.approved_at is null and v.rejected_at is null order by v.added_at,v.id limit 200`, [now]);
  const waiting_videos = waiting.map(v => ({ id: String(v.id), creator: v.creator as string, name: v.name as string,
    username: v.username as string | null, discord_url: discordProfileUrl(v.creator), code: v.code as string, url: v.url as string,
    added_at: iso(v.added_at), author: v.author as string | null, author_check: (v.author_check ?? "unchecked") as VideoAuthorCheck,
    new_profile: newProfile(v.new_profile, v.author), active_until: iso(v.active_until), held: v.held as boolean,
    previous: (v.previous as Array<{ id: string; url: string; added_at: string }>).map(p => ({ ...p, added_at: new Date(p.added_at).toISOString() })) }));
  const { rows: videos } = await db.query(`select v.*, u.name, u.username, c.code from creator_videos v join users u on u.id=v.creator
    join creators c on c.user_id=v.creator where v.added_at >= $1::timestamptz - interval '14 days'
    order by v.added_at desc,v.id desc limit 200`, [now]);
  const recent_videos = videos.map(v => ({ id: String(v.id), creator: v.creator as string, name: v.name as string,
    username: v.username as string | null, discord_url: discordProfileUrl(v.creator), code: v.code as string, url: v.url as string, added_at: iso(v.added_at), rejected: !!v.rejected_at,
    state: (v.rejected_at ? "rejected" : v.approved_at ? "approved" : "waiting") as VideoState, reason: v.reject_reason as string | null,
    note: v.note as string | null, decided_at: iso(v.rejected_at ?? v.approved_at), decided_by: (v.rejected_by ?? v.approved_by) as string | null,
    new_profile: newProfile(v.new_profile, v.author), author: v.author as string | null, author_check: (v.author_check ?? "unchecked") as VideoAuthorCheck }));
  return { summary: { pending: pending.length, declined: rows.filter(r => r.status === "declined").length, videos_waiting: accounts.filter(r => r.status === "approved").reduce((n, r) => n + r.videos_waiting, 0), active: rows.filter(r => r.on_now).length,
    ended: rows.filter(r => r.status === "approved" && !r.on_now).length, removed: rows.filter(r => r.status === "removed").length,
    signups_30d: sum("signups_30d"), makers_30d: makers, ai_usd_30d: ai, usd_per_maker_30d: makers ? ai / makers : null }, pending, declined, creators, waiting_videos, recent_videos };
}

/** Compact text for the CLI and MCP; their JSON still carries the profile and author fields. */
export function compactCreatorsReport(report: Awaited<ReturnType<typeof creatorsReport>>) {
  // A server from before profiles sends none: the CLI may run ahead of the deploy it reads.
  const profiles = (rows: Array<Pick<CreatorProfile, "platform" | "handle">> | undefined) => (rows ?? []).map(p => `${p.platform} @${p.handle}`).join(", ");
  const owner = (author: string | null, check: VideoAuthorCheck) => author && check !== "unchecked" ? `by @${author} (${check})` : "owner not checked";
  const added = (profile: ReturnType<typeof newProfile> | undefined) => profile ? `new profile @${profile.handle} on ${CREATOR_PLATFORM_NAMES[profile.platform]} (${profile.url})` : "";
  return { ...report,
    pending: report.pending.map(r => ({ ...r, profiles: profiles(r.profiles), video_owner: owner(r.video_author, r.video_check) })),
    declined: (report.declined ?? []).map(r => ({ ...r, profiles: profiles(r.profiles), video_owner: owner(r.video_author, r.video_check) })),
    waiting_videos: (report.waiting_videos ?? []).map(v => ({ ...v, new_profile: added(v.new_profile), owner: owner(v.author, v.author_check), previous: v.previous.map(p => p.url).join(", ") })),
    creators: report.creators.map(r => ({ ...r, profiles: profiles(r.profiles), history: (r.history ?? []).map(h => `${h.added_at.slice(0, 10)} ${h.state}${h.new_profile ? ` ${added(h.new_profile)}` : ""}`).join(", ") })),
    recent_videos: report.recent_videos.map(v => ({ ...v, new_profile: added(v.new_profile), owner: owner(v.author, v.author_check) })),
  };
}
