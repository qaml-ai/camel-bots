/** Creator accounts (docs/creators.md): approvals, weekly videos, allowances and claimed-before-send DMs. */
import { hasRewardBot } from "./referrals.ts";
import { hasTransferSchema } from "./transfer-schema.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { isSnowflake, snowflakeTime } from "../discord/api.ts";
import { DiscordApiError, type DiscordRest } from "../discord/rest.ts";
import { ApiError } from "../api/http.ts";
import { FIRST_LIVE_SQL } from "../api/community-card.ts";
import { clip } from "../ops/events.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { CREATORS, CREATOR_CODE, CREATOR_COPY, CREATOR_NOTE_MAX, DECLINE_REASONS, VIDEO_REASONS, RESERVED_CREATOR_CODES, creatorCode, creatorLink, creatorNote, creatorVideoKey, type CreatorStatus, type CreatorsMode, type DeclineReason, type VideoReason, type VideoState } from "../shared/creators.ts";
import { CREATOR_ACTIVE_DAYS_SQL, creatorLimitsOnSql } from "./creator-sql.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import type { EndUserCredits } from "./credits.ts";
import { CREATOR_PLATFORM_NAMES, creatorProfile, videoAccount, videoNewProfile, type CreatorPlatform, type CreatorProfile, type VideoAuthorCheck } from "../shared/creators.ts";
export { CREATOR_QUALIFIES_SQL, CREATOR_STATUS_SQL, CREATOR_OFFER_SQL } from "./creator-sql.ts";

export interface CreatorInput { profiles?: Array<{ platform: CreatorPlatform; handle: string }>; socialUrl?: string; videoUrl: string; code: string; disclosure: boolean }
export interface CreatorsOptions {
  db: Db; credits: Pick<EndUserCredits, "applyAllowances">; mode: CreatorsMode; team: string[]; now?: () => Date; ownership?: Ownership;
  fetch?: typeof fetch;
  notices?: { publicUrl: string; dm: (user: string, text: string, kind?: string) => Promise<void> };
  /** The camelCreator role (CREATOR_ROLE): its server and name, through the shared camel app. Absent: no role. */
  role?: { rest: Pick<DiscordRest, "get" | "put" | "delete">; guild: string; name: string };
  onVideo?: (video: { id: string; creator: string; name: string; username: string | null; url: string; previousUrl: string | null; newProfile: Pick<CreatorProfile, "platform" | "handle" | "url"> | null }) => Promise<void>;
  onApplied?: (application: { id: string; name: string; username: string | null; socialUrl: string; videoUrl: string }) => Promise<void>;
}
const DAY = 86_400_000;
/** The full round (makers, every creator, notices), and the check between rounds that ends limits and roles on time. */
const ROUND_MS = 15 * 60_000, EXPIRY_MS = 60_000;
/** How long the camelCreator role's id (or that there is none) is kept before asking Discord again. */
const ROLE_LOOKUP_MS = 10 * 60_000;
/** Discord's Unknown Member and Unknown Role. */
const discordCode = (error: unknown, code: number) => error instanceof DiscordApiError && error.code === code;
const iso = (date: Date | null | undefined) => date?.toISOString() ?? null;
export const validCreatorCode = (code: string) => CREATOR_CODE.test(code) && !RESERVED_CREATOR_CODES.includes(code);
/** All code writers take this lock before checking the other tables. The unique indexes settle same-table races. */
export const lockCreditCodes = (sql: Sql) => sql.query("select pg_advisory_xact_lock(731947217)");
export async function creatorCodeTaken(sql: Sql | Db, code: string, user: string | null = null): Promise<boolean> {
  return !!(await sql.query(`select 1 from creators where code = $1 and user_id is distinct from $2
    union all select 1 from referral_codes where code = $1 union all select 1 from reward_codes where code = $1 limit 1`, [code, user])).rowCount;
}
const badCode = () => new ApiError(400, "bad_code", "Choose 3 to 20 letters and digits, without a reserved name.");
const codeTaken = () => new ApiError(409, "code_taken", "That code is taken. Choose another.");
const videoUsed = () => new ApiError(409, "video_used", "That video has already been added. Add a new one.");
const notOpen = () => new ApiError(403, "not_eligible", "Creator accounts aren't open yet.");
const creatorState = () => new ApiError(409, "creator_state", "That action is not available for this creator's current status.");
const profileDetails = ({ platform, handle, url }: Pick<CreatorProfile, "platform" | "handle" | "url">) => ({ platform, handle, url });
const profileTaken = (profile: Pick<CreatorProfile, "platform" | "handle" | "url">, account?: ReturnType<typeof videoAccount>) => {
  const detected = account && creatorProfile(account.platform, account.handle);
  const details = detected && detected.key === creatorProfile(profile.platform, profile.url)?.key ? detected : profile;
  return new ApiError(409, "profile_taken", `Someone else already claimed @${profile.handle} on ${CREATOR_PLATFORM_NAMES[profile.platform]}. Use Get help if it's yours.`, undefined, undefined, profileDetails(details));
};
type VideoOwner = { account: ReturnType<typeof videoAccount>; check: VideoAuthorCheck };
function checkVideoOwner(owner: VideoOwner, profiles: Array<{ key: string }>): VideoAuthorCheck | null {
  const { account } = owner;
  if (!account) return owner.check;
  // A handle no profile can hold (e.g. "x.com" reads as a bare host) can't be claimed or compared: the team checks it.
  if (!creatorProfile(account.platform, account.handle)) return "unchecked";
  const claims = profiles.filter(p => p.key.startsWith(`${account.platform}:`));
  // A YouTube channel/c/user alias can't be compared with an author handle without resolving the alias.
  if (claims.some(p => p.key.includes("/"))) return "unchecked";
  if (!claims.some(p => p.key === `${account.platform}:${account.handle.toLowerCase()}`))
    return null;
  return owner.check;
}
const validateUrl = (value: string, kind: "social" | "video") => {
  const link = creatorLink(value);
  if (link) return link;
  throw new ApiError(400, `bad_${kind}_url`, "Use a link like tiktok.com/@name, at most 500 characters.");
};

export class Creators {
  readonly options: CreatorsOptions;
  private timer?: ReturnType<typeof setInterval>;
  private expiryTimer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private expiring?: Promise<void>;
  private lease?: Claim;
  private roleFound?: { id: string | null; at: number };
  constructor(options: CreatorsOptions) { this.options = options; }
  private now() { return this.options.now?.() ?? new Date(); }
  private async videoOwner(url: string): Promise<VideoOwner> {
    const account = videoAccount(url);
    if (account) return { account, check: "link" };
    const host = new URL(url).hostname.toLowerCase().replace(/^(www\.|m\.)/, "");
    const platform = ["youtube.com", "youtu.be"].includes(host) ? "youtube"
      : ["tiktok.com", "vm.tiktok.com", "vt.tiktok.com"].includes(host) ? "tiktok" : null;
    if (!platform) return { account: null, check: "unchecked" };
    const endpoint = platform === "youtube" ? "https://www.youtube.com/oembed" : "https://www.tiktok.com/oembed";
    const lookup = new URL(endpoint); lookup.searchParams.set("url", url);
    if (platform === "youtube") lookup.searchParams.set("format", "json");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Race the whole lookup, including its body, even if an injected fetch ignores the abort signal.
      const data = await Promise.race([
        (async () => {
          const response = await (this.options.fetch ?? fetch)(lookup, { signal: controller.signal });
          if (!response.ok) throw new Error("oEmbed failed");
          return await response.json() as { author_url?: unknown; author_unique_id?: unknown } | null;
        })(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("oEmbed timed out")); }, 4_000); }),
      ]);
      let profile: CreatorProfile | null = null;
      if (platform === "youtube" && typeof data?.author_url === "string") {
        const authorUrl = creatorLink(data.author_url);
        if (authorUrl && /^\/@[^/]+\/?$/.test(new URL(authorUrl).pathname)) profile = creatorProfile("youtube", authorUrl);
      } else if (platform === "tiktok" && typeof data?.author_unique_id === "string" && /^[A-Za-z0-9._-]{1,50}$/.test(data.author_unique_id)) {
        profile = creatorProfile("tiktok", data.author_unique_id);
      }
      if (profile?.platform === platform) return { account: { platform, handle: profile.handle }, check: "lookup" };
    } catch { /* Public lookups are best effort; the team sees unchecked videos. */ }
    finally { clearTimeout(timer); }
    return { account: null, check: "unchecked" };
  }
  covered(user: string): boolean {
    return this.options.mode === "on" || this.options.mode === "team" && (user.startsWith("pw_") || this.options.team.includes(user));
  }
  private link(path = "/creators") { return new URL(path, this.options.notices?.publicUrl ?? "http://localhost").toString(); }
  async checkCode(user: string, input: string): Promise<{ code: string; available: boolean; reason: "bad_code" | "taken" | null; suggestion: string | null }> {
    if (!this.covered(user)) throw notOpen();
    const code = creatorCode(input), { db } = this.options;
    if (!validCreatorCode(code)) return { code, available: false, reason: "bad_code", suggestion: null };
    if (!await creatorCodeTaken(db, code, user)) return { code, available: true, reason: null, suggestion: null };
    const candidates = [..."123456789", "TV", "BOT"].map(suffix => (code + suffix).slice(0, 20)).filter(validCreatorCode);
    const { rows } = await db.query(`select code from creators where code = any($1::text[]) and user_id is distinct from $2
      union all select code from referral_codes where code = any($1::text[])
      union all select code from reward_codes where code = any($1::text[])`, [candidates, user]);
    const taken = new Set(rows.map(row => row.code));
    return { code, available: false, reason: "taken", suggestion: candidates.find(candidate => !taken.has(candidate)) ?? null };
  }
  async status(user: string) {
    const { db } = this.options, enabled = this.covered(user);
    const { rows: [account] } = await db.query(`select name, ${FIRST_LIVE_SQL(await hasTransferSchema(db))}, ${CREATOR_ACTIVE_DAYS_SQL} as active_days from users where id = $1`, [user]);
    const base = { enabled, status: "locked" as CreatorStatus, activeDays: account?.active_days ?? 0, needDays: CREATORS.minActiveDays,
      live: !!account?.first_live, code: null as string | null, link: null as string | null, socialUrl: null as string | null, videoUrl: null as string | null,
      appliedAt: null as string | null, activeUntil: null as string | null, declineReason: null as DeclineReason | null, declineNote: null as string | null, suggestedCode: null as string | null,
      profiles: [] as Array<Pick<CreatorProfile, "platform" | "handle" | "url">>,
      videos: [] as Array<{ id: string; url: string; addedAt: string; rejected: boolean; state: VideoState; note: string | null; reason: VideoReason | null; author: string | null; authorCheck: VideoAuthorCheck; newProfile: Pick<CreatorProfile, "platform" | "handle" | "url"> | null }>,
      stats: { views: 0, signups: 0, makers: 0 }, freeAiMultiplier: CREATORS.freeAiMultiplier };
    if (!enabled || !account) return base;
    const { rows: [row] } = await db.query(`select c.*, ${creatorLimitsOnSql("c", "$2")} as on_now,
      (select count(*)::int from referrals r where r.referrer = c.user_id and r.state <> 'void' and r.claimed_at >= c.applied_at) as signups,
      (select count(*)::int from creator_makers m where m.creator = c.user_id and m.counted) as makers
      from creators c where c.user_id = $1`, [user, this.now()]);
    const suggested = account.name.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20);
    base.suggestedCode = validCreatorCode(suggested) && !await creatorCodeTaken(db, suggested) ? suggested : null;
    if (!row) return { ...base, status: base.live && base.activeDays >= CREATORS.minActiveDays ? "offer" as const : "locked" as const };
    const { rows: videos } = await db.query("select * from creator_videos where creator=$1 order by added_at desc,id desc limit 10", [user]);
    const { rows: profiles } = await db.query<Pick<CreatorProfile, "platform" | "handle" | "url">>("select platform,handle,url from creator_profiles where user_id=$1 order by added_at,key", [user]);
    return { ...base, status: (row.status === "approved" && !row.on_now ? "ended" : row.status) as CreatorStatus,
      code: row.code as string, link: row.status === "approved" ? this.link(`/r/${row.code}`) : null,
      socialUrl: row.social_url as string, videoUrl: row.video_url as string, appliedAt: iso(row.applied_at), activeUntil: iso(row.active_until),
      declineReason: row.decline_reason as DeclineReason | null, declineNote: row.status === "declined" ? row.decision_note as string | null : null, stats: { views: row.views as number, signups: row.signups as number, makers: row.makers as number },
      profiles,
      videos: videos.map(v => ({ id: String(v.id), url: v.url as string, addedAt: v.added_at.toISOString() as string, rejected: !!v.rejected_at,
        state: (v.rejected_at ? "rejected" : v.approved_at ? "approved" : "waiting") as VideoState, note: v.note as string | null, reason: v.reject_reason as VideoReason | null,
        author: v.author as string | null, authorCheck: (v.author_check ?? "unchecked") as VideoAuthorCheck, newProfile: videoNewProfile(v.new_profile, v.author) })) };
  }
  async apply(user: string, input: CreatorInput) {
    const profiles: CreatorProfile[] = [];
    const rows = input.profiles ?? (input.socialUrl !== undefined ? [{ platform: "other" as const, handle: validateUrl(input.socialUrl, "social") }] : []);
    for (const [index, row] of rows.entries()) {
      if (!row.handle.trim()) continue;
      const profile = creatorProfile(row.platform, row.handle);
      if (!profile) throw new ApiError(400, "bad_profile", `Check profile ${index + 1}. Use a handle or a profile link.`);
      if (!profiles.some(p => p.key === profile.key)) profiles.push(profile);
    }
    if (profiles.length > CREATORS.maxProfiles) limitHit("creator_profiles", null, user, CREATORS.maxProfiles);
    if (!profiles.length || profiles.length > CREATORS.maxProfiles) throw new ApiError(400, "bad_profiles", "Add 1 to 3 profiles.");
    const video = validateUrl(input.videoUrl, "video"), owner = await this.videoOwner(video);
    const check = checkVideoOwner(owner, profiles);
    if (check === null) {
      // Refuse for a reason adding the profile wouldn't fix first, so the form never offers "Add @x" in vain.
      const detected = creatorProfile(owner.account!.platform, owner.account!.handle)!, { db } = this.options;
      if ((await db.query("select 1 from creator_videos where url_key=$1", [creatorVideoKey(video)])).rowCount) throw videoUsed();
      if ((await db.query("select 1 from creator_profiles where key=$1 and user_id<>$2", [detected.key, user])).rowCount) throw profileTaken(detected);
      const profile = profileDetails(detected);
      throw new ApiError(400, "video_not_yours", `That video is from @${profile.handle} on ${CREATOR_PLATFORM_NAMES[profile.platform]}, not one of your profiles.`, undefined, undefined, profile);
    }
    let application: { name: string; username: string | null; edited: boolean };
    let insertingProfile: CreatorProfile | undefined;
    try {
      application = await transaction(this.options.db, async sql => {
        await lockCreditCodes(sql);
        const { rows: [account] } = await sql.query("select name,username from users where id = $1 for no key update", [user]);
        const { rows: [row] } = await sql.query("select status from creators where user_id = $1 for update", [user]);
        if (row?.status === "removed") throw new ApiError(403, "creator_removed", "Your creator account was removed. Use Get help to contact the team.");
        // A soft limit: the offer waits for CREATOR_QUALIFIES_SQL, but anyone the team sends to /creators can apply.
        if (!this.covered(user) || !account) throw notOpen();
        if (row && row.status !== "declined" && row.status !== "pending") throw new ApiError(409, "already_applied", "You already have a creator application.");
        const social = profiles[0].url, code = creatorCode(input.code);
        if ((await sql.query("select 1 from creator_videos where url_key=$1", [creatorVideoKey(video)])).rowCount) throw videoUsed();
        if (!validCreatorCode(code)) throw badCode();
        if (await creatorCodeTaken(sql, code, user)) throw codeTaken();
        if (!input.disclosure) throw new ApiError(400, "no_disclosure", "Agree to disclose that your video is sponsored.");
        const { rows: [taken] } = await sql.query<CreatorProfile>("select platform,handle,url from creator_profiles where key=any($1::text[]) and user_id<>$2 limit 1", [profiles.map(p => p.key), user]);
        if (taken) throw profileTaken(taken, owner.account);
        await sql.query(`insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at,applied_at,video_author,video_check)
          values($1,'pending',$2,$3,$4,$5,$5,$6,$7) on conflict(user_id) do update set status='pending', code=$2, social_url=$3,
          video_url=$4, disclosure_agreed_at=$5, applied_at=case when creators.status='pending' then creators.applied_at else $5 end,
          decided_at=null, decided_by=null, decline_reason=null, decision_note=null, active_until=null, video_author=$6, video_check=$7`,
        [user, code, social, video, this.now(), owner.account?.handle ?? null, check]);
        await sql.query("delete from creator_profiles where user_id=$1", [user]);
        for (const [index, profile] of profiles.entries()) {
          insertingProfile = profile;
          // now() is fixed within a transaction. Microseconds retain the submitted claim order.
          await sql.query(`insert into creator_profiles(user_id,platform,handle,url,key,added_at)
            values($1,$2,$3,$4,$5,now() + $6 * interval '1 microsecond')`, [user, profile.platform, profile.handle, profile.url, profile.key, index]);
        }
        return { name: account.name as string, username: account.username as string | null, edited: row?.status === "pending" };
      });
    } catch (error) {
      const conflict = error as { code?: string; constraint?: string };
      if (conflict.code === "23505" && conflict.constraint === "creator_profiles_key_key" && insertingProfile) throw profileTaken(insertingProfile, owner.account);
      if (conflict.code === "23505" && conflict.constraint === "creators_code_key") throw codeTaken();
      throw error;
    }
    try { if (!application.edited) await this.options.onApplied?.({ id: user, name: application.name, username: application.username, socialUrl: profiles[0].url, videoUrl: input.videoUrl }); }
    catch (error) { console.error(JSON.stringify({ type: "creator_email_failed", owner: user, error: clip(error) })); }
    return this.status(user);
  }
  async withdraw(user: string) {
    const deleted = await this.options.db.query("delete from creators where user_id=$1 and status='pending' returning user_id", [user]);
    if (!deleted.rowCount) throw creatorState();
    return this.status(user);
  }
  async addVideo(user: string, value: string, confirmedProfile?: string) {
    const url = validateUrl(value, "video"), owner = await this.videoOwner(url);
    let insertingProfile: CreatorProfile | undefined;
    let video: Parameters<NonNullable<CreatorsOptions["onVideo"]>>[0];
    try {
      video = await transaction(this.options.db, async sql => {
        const { rows: [row] } = await sql.query("select * from creators where user_id=$1 for update", [user]);
        if (!this.covered(user) || row?.status !== "approved") throw creatorState();
        if ((await sql.query("select 1 from creator_videos where creator=$1 and approved_at is null and rejected_at is null", [user])).rowCount) {
          limitHit("creator_video_waiting", null, user, 1);
          throw new ApiError(409, "video_waiting", "Your last video is still waiting for us. You can add the next one once we've watched it.");
        }
        const key = creatorVideoKey(url);
        if ((await sql.query("select 1 from creator_videos where url_key=$1", [key])).rowCount) throw videoUsed();
        const { rows: profiles } = await sql.query<{ key: string }>("select key from creator_profiles where user_id=$1", [user]);
        let check = checkVideoOwner(owner, profiles);
        const now = this.now();
        if (check === null) {
          const profile = creatorProfile(owner.account!.platform, owner.account!.handle)!;
          if ((await sql.query("select 1 from creator_profiles where key=$1 and user_id<>$2", [profile.key, user])).rowCount)
            throw profileTaken(profile);
          if (confirmedProfile !== profile.key) throw new ApiError(409, "video_new_profile",
            `That video is from @${profile.handle} on ${CREATOR_PLATFORM_NAMES[profile.platform]}. Add it to your profiles to use it.`, undefined, undefined, profileDetails(profile));
          insertingProfile = profile;
          await sql.query(`insert into creator_profiles(user_id,platform,handle,url,key,added_at) values($1,$2,$3,$4,$5,$6)`,
            [user, profile.platform, profile.handle, profile.url, profile.key, now]);
          check = owner.check;
        }
        const inserted = await sql.query(`insert into creator_videos(creator,url,url_key,added_at,author,author_check,new_profile) values($1,$2,$3,$4,$5,$6,$7)
          on conflict(url_key) do nothing returning id`, [user, url, key, now, owner.account?.handle ?? null, check, insertingProfile?.key ?? null]);
        if (!inserted.rowCount) throw videoUsed();
        const { rows: [account] } = await sql.query("select name,username from users where id=$1", [user]);
        const { rows: [previous] } = await sql.query(`select url from creator_videos where creator=$1 and approved_at is not null and rejected_at is null
          order by added_at desc,id desc limit 1`, [user]);
        return { id: String(inserted.rows[0].id), creator: user, name: account.name as string, username: account.username as string | null,
          url, previousUrl: (previous?.url ?? null) as string | null, newProfile: insertingProfile ? profileDetails(insertingProfile) : null };
      });
    } catch (error) {
      const conflict = error as { code?: string; constraint?: string };
      if (conflict.code === "23505" && conflict.constraint === "creator_profiles_key_key" && insertingProfile) throw profileTaken(insertingProfile, owner.account);
      throw error;
    }
    if (insertingProfile) console.log(JSON.stringify({ type: "creator_profile_added", owner: user, key: insertingProfile.key, video: video.id }));
    try { await this.options.onVideo?.(video); }
    catch (error) { console.error(JSON.stringify({ type: "creator_email_failed", owner: user, error: clip(error) })); }
    await this.reconcile(user);
    return this.status(user);
  }
  async approveVideo(user: string, input: { video: string; note?: string; author: string }) {
    if (!/^[1-9]\d*$/.test(input.video ?? "") || BigInt(input.video) > 9223372036854775807n)
      throw new ApiError(400, "bad_video", "Give a video id.");
    if ((input.note?.length ?? 0) > CREATOR_NOTE_MAX) throw new ApiError(400, "bad_note", `Keep the note to ${CREATOR_NOTE_MAX} characters.`);
    const note = creatorNote(input.note);
    const until = await transaction(this.options.db, async sql => {
      const { rows: [creator] } = await sql.query("select * from creators where user_id=$1 for update", [user]);
      const { rows: [video] } = await sql.query("select * from creator_videos where id=$1", [input.video]);
      if (!video) throw new ApiError(404, "not_found", "Creator video not found.");
      if (creator?.status !== "approved" || video.creator !== user || video.approved_at || video.rejected_at) throw creatorState();
      const now = this.now();
      await sql.query("update creator_videos set approved_at=$2,approved_by=$3,note=$4 where id=$1", [input.video, now, input.author, note]);
      const { rows: [updated] } = await sql.query("update creators set active_until=greatest(active_until,$2) where user_id=$1 returning active_until",
        [user, new Date(now.getTime() + CREATORS.weekDays * DAY)]);
      await sql.query("insert into ops_events(kind,subject,detail) values('creator_video_approved',$1,$2)",
        [user, { author: input.author, video: input.video, url: video.url, note, activeUntil: iso(updated.active_until) }]);
      return updated.active_until as Date;
    });
    await this.reconcile(user);
    await this.dm(user, "creator_video_approved", CREATOR_COPY.videoApproved(until, this.link(), note));
    return this.status(user);
  }
  async rejectVideo(user: string, input: { video: string; reason?: VideoReason; note?: string; author: string }) {
    const reason = input.reason ?? "other";
    if (!VIDEO_REASONS.includes(reason)) throw new ApiError(400, "bad_reason", "Choose a listed video rejection reason.");
    if (!/^[1-9]\d*$/.test(input.video ?? "") || BigInt(input.video) > 9223372036854775807n)
      throw new ApiError(400, "bad_video", "Give a video id.");
    if ((input.note?.length ?? 0) > CREATOR_NOTE_MAX) throw new ApiError(400, "bad_note", `Keep the note to ${CREATOR_NOTE_MAX} characters.`);
    const note = creatorNote(input.note);
    const rejected = await transaction(this.options.db, async sql => {
      const { rows: [creator] } = await sql.query("select * from creators where user_id=$1 for update", [user]);
      const { rows: [video] } = await sql.query("select * from creator_videos where id=$1", [input.video]);
      if (!video) throw new ApiError(404, "not_found", "Creator video not found.");
      if (!creator || video.creator !== user || video.rejected_at) throw creatorState();
      const now = this.now();
      // Whether limits ran before this decision: only then can it be what ended them.
      const { rows: [before] } = await sql.query(`select ${creatorLimitsOnSql("c", "$2")} as on_now from creators c where user_id=$1`, [user, now]);
      await sql.query("update creator_videos set rejected_at=$2,rejected_by=$3,reject_reason=$4,note=$5 where id=$1", [input.video, now, input.author, reason, note]);
      if (video.approved_at && creator.status === "approved") {
        await sql.query(`update creators set active_until=least(active_until,
          coalesce((select max(approved_at) + $2 * interval '1 day' from creator_videos where creator=$1 and approved_at is not null and rejected_at is null),$3))
          where user_id=$1`, [user, CREATORS.weekDays, now]);
      }
      const { rows: [updated] } = await sql.query(`select active_until, ${creatorLimitsOnSql("c", "$2")} as on_now from creators c where user_id=$1`, [user, now]);
      const next: Date | "ended" | "off" | null = !updated.on_now ? (before.on_now ? "ended" : "off") : updated.active_until > now ? updated.active_until : null;
      if (creator.status === "approved") {
        if (next === "ended") await sql.query("update creators set ended_notified_for=active_until where user_id=$1", [user]);
        else if (next instanceof Date && next.getTime() - now.getTime() <= CREATORS.endingNoticeDays * DAY)
          await sql.query("update creators set ending_notified_for=active_until where user_id=$1", [user]);
      }
      let freedProfile: string | null = null;
      if (video.new_profile && (!video.approved_at || reason === "not_yours")) {
        const freed = await sql.query("delete from creator_profiles where user_id=$1 and key=$2", [user, video.new_profile]);
        if (freed.rowCount) freedProfile = video.new_profile;
      }
      await sql.query("insert into ops_events(kind,subject,detail) values('creator_video_rejected',$1,$2)",
        [user, { author: input.author, video: input.video, url: video.url, reason, note, freed_profile: freedProfile, activeUntil: iso(updated.active_until) }]);
      return { url: video.url as string, approved: creator.status === "approved", next, freedProfile };
    });
    if (rejected.freedProfile) console.log(JSON.stringify({ type: "creator_profile_freed", owner: user, key: rejected.freedProfile, video: input.video }));
    await this.reconcile(user);
    // A removed creator has no limits to keep: the DM would ask them for a video that can't count.
    if (rejected.approved) await this.dm(user, "creator_video_rejected", CREATOR_COPY.videoRejected(rejected.url, reason, rejected.next, this.link(), note));
    return this.status(user);
  }
  private async decide(user: string, action: "approve" | "decline" | "remove" | "extend", input: { author: string; code?: string; reason?: string; days?: number; note?: string }) {
    if ((input.note?.length ?? 0) > CREATOR_NOTE_MAX) throw new ApiError(400, "bad_note", `Keep the note to ${CREATOR_NOTE_MAX} characters.`);
    const now = this.now(), note = creatorNote(input.note);
    if (action === "decline" && input.reason !== undefined && !DECLINE_REASONS.includes(input.reason as DeclineReason))
      throw new ApiError(400, "bad_reason", "Choose a listed decline reason.");
    let row;
    try {
      row = await transaction(this.options.db, async sql => {
        await lockCreditCodes(sql);
        const { rows: [before] } = await sql.query("select * from creators where user_id = $1 for update", [user]);
        if (!before) throw new ApiError(404, "not_found", "Creator application not found.");
        if (before.status === "removed" && (action === "approve" || action === "extend"))
          throw new ApiError(409, "creator_state", "Removed accounts can't be approved again.");
        if (action === "approve" && before.status === "approved" || action === "decline" && before.status !== "pending" || action === "extend" && before.status !== "approved" || action === "remove" && before.status === "removed")
          throw new ApiError(409, "creator_state", "That action is not available for this creator's current status.");
        const code = action === "approve" && input.code !== undefined ? creatorCode(input.code) : before.code;
        if (action === "approve") {
          if (!validCreatorCode(code)) throw badCode();
          if (await creatorCodeTaken(sql, code, user)) throw codeTaken();
        }
        if (action === "extend" && (!Number.isSafeInteger(input.days) || input.days! <= 0 || !Number.isFinite(now.getTime() + input.days! * DAY)))
          throw new ApiError(400, "bad_days", "Give a positive whole number of days.");
        const until = action === "approve" ? new Date(now.getTime() + CREATORS.weekDays * DAY)
          : action === "extend" ? new Date(Math.max(before.active_until?.getTime() ?? 0, now.getTime()) + input.days! * DAY) : null;
        if (until && !Number.isFinite(until.getTime())) throw new ApiError(400, "bad_days", "That date is too far ahead.");
        const status = action === "approve" || action === "extend" ? "approved" : action === "decline" ? "declined" : "removed";
        if (action === "approve") await sql.query(`insert into creator_videos(creator,url,url_key,added_at,author,author_check,approved_at,approved_by) values($1,$2,$3,$4,$5,$6,$4,$7)
          on conflict(url_key) do nothing`, [user, before.video_url, creatorVideoKey(before.video_url), now, before.video_author, before.video_check ?? "unchecked", input.author]);
        if (action === "remove") await sql.query("delete from creator_profiles where user_id=$1", [user]);
        const { rows: [updated] } = await sql.query(`update creators set status=$2, code=$3, decided_at=case when $8 then decided_at else $4 end, decided_by=case when $8 then decided_by else $5 end, active_until=$6,
          decline_reason=$7, decision_note=case when $9 then $10 else decision_note end where user_id=$1 returning *`, [user, status, code, now, input.author, until, action === "decline" ? input.reason ?? "other" : null, action === "extend", action === "approve" || action === "decline", note]);
        await sql.query("insert into ops_events(kind,subject,detail) values($1,$2,$3)", [`creator_${action === "approve" ? "approved" : action === "decline" ? "declined" : action === "remove" ? "removed" : "extended"}`, user,
          { author: input.author, code, reason: input.reason ?? null, ...(action === "approve" || action === "decline" ? { note } : {}), days: input.days ?? null, activeUntil: iso(until) }]);
        return updated;
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505" && (error as { constraint?: string }).constraint === "creators_code_key") throw codeTaken();
      throw error;
    }
    await this.reconcile(user);
    if (action === "approve") await this.dm(user, "creator_approved", CREATOR_COPY.approved(row.active_until, row.code, this.link(), note));
    if (action === "decline") await this.dm(user, "creator_declined", CREATOR_COPY.declined((input.reason ?? "other") as DeclineReason, this.link(), note));
    if (action === "remove") await this.dm(user, "creator_removed", CREATOR_COPY.removed);
    return this.status(user);
  }
  approve(user: string, input: { code?: string; note?: string; author: string }) { return this.decide(user, "approve", input); }
  decline(user: string, input: { reason?: DeclineReason; note?: string; author: string }) { return this.decide(user, "decline", input); }
  remove(user: string, input: { reason?: string; author: string }) { return this.decide(user, "remove", input); }
  extend(user: string, input: { days: number; author: string }) { return this.decide(user, "extend", input); }
  private async reconcile(user: string) {
    if (!this.covered(user)) return;
    try {
      const now = this.now();
      const { rows: [row] } = await this.options.db.query(`select c.*, ${creatorLimitsOnSql("c", "$2")} as on_now from creators c where user_id=$1`, [user, now]);
      if (row) {
        const active = row.on_now;
        if (row.limits_on !== active || row.limits_dirty) await this.options.credits.applyAllowances(user, now);
      }
    } catch (error) { console.error(JSON.stringify({ type: "creator_limits_failed", owner: user, error: clip(error) })); }
    await this.reconcileRole(user);
  }
  /**
   * The camelCreator role follows the limits: given while they run, taken when they end or the account is removed. The row
   * stays locked while Discord answers, so a new video and an ending never cross. Someone whose limits run but who
   * isn't in the server is marked `not_in_server` and looked for again each round: they may join later. Each round also
   * gives it back to someone who lost it (left and rejoined, or had it taken by hand).
   */
  private async reconcileRole(user: string) {
    const role = this.options.role;
    if (!role || !isSnowflake(user)) return;
    try {
      await transaction(this.options.db, async sql => {
        // Read videos after the lock: a submission may have committed while we waited for it.
        await sql.query("select user_id from creators where user_id=$1 for update", [user]);
        const { rows: [row] } = await sql.query(`select discord_role, ${creatorLimitsOnSql("c", "$2")} as on_now from creators c where user_id=$1`, [user, this.now()]);
        if (!row) return;
        const active = row.on_now;
        if (!active && row.discord_role === null) return;
        let state: "on" | "not_in_server" | null = null;
        if (active || row.discord_role === "on") {
          const id = await this.creatorRole();
          if (!id) return;
          const member = `/guilds/${role.guild}/members/${user}`;
          try {
            if (active) {
              const found = await role.rest.get<{ roles?: string[] }>(member).catch(error => { if (discordCode(error, 10007)) return null; throw error; });
              if (found && !found.roles?.includes(id)) await role.rest.put(`${member}/roles/${id}`, { reason: "camelBot creator: their limits run" });
              state = found ? "on" : "not_in_server";
            } else {
              await role.rest.delete(`${member}/roles/${id}`, { reason: "camelBot creator: their limits ended" })
                .catch(error => { if (!discordCode(error, 10007)) throw error; });
            }
          } catch (error) {
            if (discordCode(error, 10011)) this.roleFound = undefined;
            throw error;
          }
        }
        if (state === row.discord_role) return;
        await sql.query("update creators set discord_role=$2 where user_id=$1", [user, state]);
        console.log(JSON.stringify({ type: "creator_role", owner: user, role: state ?? "off" }));
      });
    } catch (error) { console.error(JSON.stringify({ type: "creator_role_failed", owner: user, error: clip(error) })); }
  }
  /** The camelCreator role's id, found by name (case aside); null, and logged, when the server has none. */
  private async creatorRole(): Promise<string | null> {
    const role = this.options.role!;
    if (this.roleFound && Date.now() - this.roleFound.at < ROLE_LOOKUP_MS) return this.roleFound.id;
    const roles = await role.rest.get<Array<{ id: string; name: string }>>(`/guilds/${role.guild}/roles`);
    const id = roles.find(r => r.name.toLowerCase() === role.name.toLowerCase())?.id ?? null;
    if (!id) console.error(JSON.stringify({ type: "creator_role_missing", guild: role.guild, name: role.name }));
    this.roleFound = { id, at: Date.now() };
    return id;
  }
  /**
   * Between rounds, every minute: creators whose limits ended lose their allowances and role, unless an on-time video
   * waits for the team. Approving a new video turns both back on at once.
   */
  /** The last round's or minute check's counts, for the Workers tick's summary (src/app/money-tick.ts). */
  lastRound?: { expiring?: number; makers?: number; reconciled?: number };

  /** Creators whose limits ended (limits or role still on): the minute check's rows. */
  private readonly expiringSql = `select user_id from creators c
      where (limits_on or discord_role is not null) and not ${creatorLimitsOnSql("c", "$1")} order by user_id`;
  /** Approved creators' referred friends who published and aren't counted as their makers yet: the round's candidates. */
  /** New makers: a received bot never qualifies anyone (hasRewardBot), once the transfers table exists. */
  private makersSql(transfers: boolean): string {
    return `select r.friend, r.referrer from referrals r join creators c on c.user_id=r.referrer
      where c.status='approved' and r.state <> 'void' and r.claimed_at >= c.applied_at
      and ${hasRewardBot(transfers, "r.friend")}
      and not exists(select 1 from creator_makers m where m.friend=r.friend) order by r.claimed_at,r.friend`;
  }
  /** Everyone a round looks at (reconcile). */
  private readonly reconcileSql = "select user_id from creators where status='approved' or limits_on or limits_dirty or discord_role is not null order by user_id";

  /**
   * What a round would do now, reading through `db` (plain reads only) and writing nothing: the creators whose limits
   * the minute check ends, the makers the round counts, the creators it looks at and those whose allowances it sets
   * again (limits changed or marked dirty). The role (Discord) and the notices aren't previewed: counted as looked at.
   */
  async preview(db: Db): Promise<{ mode: string; expiring: number; makers: number; looked: number; wouldSetAllowances: number }> {
    if (this.options.mode === "off") return { mode: "off", expiring: 0, makers: 0, looked: 0, wouldSetAllowances: 0 };
    const now = this.now();
    const { rows: expiring } = await db.query<{ user_id: string }>(this.expiringSql, [now]);
    const { rows: makers } = await db.query<{ friend: string; referrer: string }>(this.makersSql(await hasTransferSchema(db)));
    const { rows: looked } = await db.query<{ user_id: string }>(this.reconcileSql);
    const { rows: [{ n }] } = await db.query<{ n: number }>(`select count(*)::int as n from creators c
      where (status='approved' or limits_on or limits_dirty or discord_role is not null) and (limits_on <> ${creatorLimitsOnSql("c", "$1")} or limits_dirty)`, [now]);
    const covered = (user: string) => this.covered(user);
    return {
      mode: this.options.mode, expiring: expiring.filter(row => covered(row.user_id)).length, makers: makers.filter(row => covered(row.referrer)).length,
      looked: looked.filter(row => covered(row.user_id)).length, wouldSetAllowances: n,
    };
  }

  async expire(): Promise<void> {
    if (this.options.mode === "off") return;
    const { rows } = await this.options.db.query(this.expiringSql, [this.now()]);
    this.lastRound = { expiring: rows.length };
    for (const row of rows) await this.reconcile(row.user_id);
    if (rows.length) await this.sendNotices(rows.map(row => row.user_id as string));
  }
  async round(): Promise<void> {
    if (this.options.mode === "off") return;
    const { db } = this.options;
    const candidates = await db.query(this.makersSql(await hasTransferSchema(db)));
    this.lastRound = { makers: candidates.rows.length };
    for (const candidate of candidates.rows) {
      if (!this.covered(candidate.referrer)) continue;
      await transaction(db, async sql => {
        const { rows: [creator] } = await sql.query("select * from creators where user_id=$1 for update", [candidate.referrer]);
        // A plain read breaks the creators → referrals → users → creators lock cycle.
        const { rows: [referral] } = await sql.query("select * from referrals where friend=$1", [candidate.friend]);
        if (!creator || creator.status !== "approved" || !referral || referral.state === "void" || referral.claimed_at < creator.applied_at) return;
        const counted = isSnowflake(referral.friend) && referral.claimed_at.getTime() - snowflakeTime(referral.friend) >= CREATORS.makerAccountAgeDays * DAY;
        const now = this.now();
        await sql.query(`insert into creator_makers(friend,creator,counted,at) values($1,$2,$3,$4) on conflict do nothing`,
          [referral.friend, creator.user_id, counted, now]);
      });
    }
    const { rows } = await db.query(this.reconcileSql);
    this.lastRound.reconciled = rows.length;
    for (const row of rows) await this.reconcile(row.user_id);
    await this.sendNotices();
  }
  private async dm(user: string, kind: string, text: string) {
    if (!this.options.notices) return false;
    try { await this.options.notices.dm(user, text, kind); return true; }
    catch (error) { console.error(JSON.stringify({ type: "creator_notice_failed", owner: user, channel: "dm", error: clip(error) })); return false; }
  }
  private async sendNotices(only?: string[]) {
    if (!this.options.notices) return;
    const { db } = this.options;
    const { rows } = await db.query("select user_id from creators where status='approved' and ($1::text[] is null or user_id = any($1)) order by user_id", [only ?? null]);
    for (const { user_id: user } of rows) {
      if (!this.covered(user)) continue;
      const messages = await transaction(db, async sql => {
        // The hold needs a fresh snapshot after any submission holding this lock commits.
        await sql.query("select user_id from creators where user_id=$1 for update", [user]);
        const now = this.now();
        const { rows: [row] } = await sql.query(`select c.*, ${creatorLimitsOnSql("c", "$2")} as on_now,
          exists(select 1 from creator_videos w where w.creator=c.user_id and w.approved_at is null and w.rejected_at is null) as waiting
          from creators c where user_id=$1`, [user, now]);
        if (!row || row.status !== "approved") return [];
        const { rows: [account] } = await sql.query("select notify_referrals from users where id=$1", [user]);
        const texts: Array<{ kind: "ending" | "ended"; text: string }> = [];
        const kind = !row.on_now ? "ended" : !row.waiting && row.active_until.getTime() - now.getTime() <= CREATORS.endingNoticeDays * DAY ? "ending" : null;
        if (kind && row[`${kind}_notified_for`]?.getTime() !== row.active_until.getTime()) {
          await sql.query(`update creators set ${kind}_notified_for=active_until where user_id=$1`, [user]);
          texts.push({ kind, text: kind === "ended" ? CREATOR_COPY.ended(row.code, this.link()) : CREATOR_COPY.ending(row.active_until, this.link()) });
        }
        return account?.notify_referrals ? texts : [];
      });
      for (const { kind, text } of messages) if (await this.dm(user, `creator_${kind}`, text)) console.log(JSON.stringify({ type: "creator_notice", owner: user, kind }));
    }
  }
  start(): void {
    this.timer ??= setInterval(() => { void this.run(); }, ROUND_MS); this.timer.unref();
    this.expiryTimer ??= setInterval(() => { void this.runExpiry(); }, EXPIRY_MS); this.expiryTimer.unref();
  }
  stop(): void { clearInterval(this.timer); clearInterval(this.expiryTimer); this.timer = this.expiryTimer = undefined; }
  async settled(): Promise<void> { await this.running; await this.expiring; }
  /** The round, after any minute check in progress: the two never run at once on a node. */
  run(): Promise<void> {
    return this.running ??= (async () => {
      await this.expiring;
      if (await this.leads()) await this.round();
    })().catch(error => { console.error(JSON.stringify({ type: "creator_round_failed", error: clip(error) })); })
      .finally(() => { this.running = undefined; });
  }
  /** The minute check, on the round's lease; skipped while a round runs, which looks at everyone. */
  runExpiry(): Promise<void> {
    if (this.running) return this.running;
    return this.expiring ??= (async () => {
      if (await this.leads()) await this.expire();
    })().catch(error => { console.error(JSON.stringify({ type: "creator_expiry_failed", error: clip(error) })); })
      .finally(() => { this.expiring = undefined; });
  }
  private async leads(): Promise<boolean> {
    const ownership = this.options.ownership;
    if (!ownership || this.lease && ownership.holds(this.lease)) return true;
    const taken = await ownership.acquire("credits:creators");
    if (!("claim" in taken)) return false;
    this.lease = taken.claim;
    return true;
  }
}

export function creatorAction(service: Creators, user: string, input: { action: "approve" | "decline" | "remove" | "extend" | "reject_video" | "approve_video"; note?: string; code?: string; reason?: string; days?: number; video?: string }, author: string) {
  if (input.action === "approve") return service.approve(user, { code: input.code, note: input.note, author });
  if (input.action === "decline") return service.decline(user, { reason: input.reason as DeclineReason | undefined, note: input.note, author });
  if (input.action === "remove") return service.remove(user, { reason: input.reason, author });
  if (input.action === "approve_video") return service.approveVideo(user, { video: input.video!, note: input.note, author });
  if (input.action === "reject_video") return service.rejectVideo(user, { video: input.video!, reason: input.reason as VideoReason | undefined, note: input.note, author });
  return service.extend(user, { days: input.days!, author });
}
