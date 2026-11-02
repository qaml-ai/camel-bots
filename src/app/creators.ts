/** Creator accounts (docs/creators.md): approvals, maker days, allowances and claimed-before-send DMs. */
import { transaction, type Db, type Sql } from "../db.ts";
import { isSnowflake, snowflakeTime } from "../discord/api.ts";
import { ApiError } from "../api/http.ts";
import { FIRST_LIVE_SQL } from "../api/community-card.ts";
import { clip } from "../ops/events.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { CREATORS, CREATOR_CODE, CREATOR_COPY, CREATOR_DAILY_CREDITS, DECLINE_REASONS, RESERVED_CREATOR_CODES, creatorCode, type CreatorStatus, type CreatorsMode, type DeclineReason } from "../shared/creators.ts";
import { CREATOR_ACTIVE_DAYS_SQL, CREATOR_QUALIFIES_SQL } from "./creator-sql.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import type { EndUserCredits } from "./credits.ts";
export { CREATOR_QUALIFIES_SQL, CREATOR_STATUS_SQL, CREATOR_OFFER_SQL } from "./creator-sql.ts";

export interface CreatorInput { socialUrl: string; videoUrl: string; code: string; disclosure: boolean }
export interface CreatorsOptions {
  db: Db; credits: Pick<EndUserCredits, "applyAllowances">; mode: CreatorsMode; team: string[]; now?: () => Date; ownership?: Ownership;
  notices?: { publicUrl: string; dm: (user: string, text: string) => Promise<void> };
  onApplied?: (application: { id: string; name: string; socialUrl: string; videoUrl: string }) => Promise<void>;
}
const DAY = 86_400_000;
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
const validateUrl = (value: string, kind: "social" | "video") => {
  try {
    const url = new URL(value);
    if (value.length <= 500 && ["https:", "http:"].includes(url.protocol) && url.hostname.includes(".")) return value;
  } catch { /* The error below names the field. */ }
  throw new ApiError(400, `bad_${kind}_url`, "Use a full http or https link, at most 500 characters.");
};

export class Creators {
  readonly options: CreatorsOptions;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private lease?: Claim;
  constructor(options: CreatorsOptions) { this.options = options; }
  private now() { return this.options.now?.() ?? new Date(); }
  covered(user: string): boolean {
    return this.options.mode === "on" || this.options.mode === "team" && (user.startsWith("pw_") || this.options.team.includes(user));
  }
  private link(path = "/creators") { return new URL(path, this.options.notices?.publicUrl ?? "http://localhost").toString(); }
  async status(user: string) {
    const { db } = this.options, enabled = this.covered(user);
    const { rows: [account] } = await db.query(`select name, ${FIRST_LIVE_SQL}, ${CREATOR_ACTIVE_DAYS_SQL} as active_days from users where id = $1`, [user]);
    const base = { enabled, status: "locked" as CreatorStatus, activeDays: account?.active_days ?? 0, needDays: CREATORS.minActiveDays,
      live: !!account?.first_live, code: null as string | null, link: null as string | null, socialUrl: null as string | null, videoUrl: null as string | null,
      appliedAt: null as string | null, activeUntil: null as string | null, declineReason: null as DeclineReason | null, suggestedCode: null as string | null,
      stats: { views: 0, signups: 0, makers: 0 }, dailyCredits: CREATOR_DAILY_CREDITS };
    if (!enabled || !account) return base;
    const { rows: [row] } = await db.query(`select c.*,
      (select count(*)::int from referrals r where r.referrer = c.user_id and r.state <> 'void' and r.claimed_at >= c.applied_at) as signups,
      (select count(*)::int from creator_makers m where m.creator = c.user_id and m.counted) as makers
      from creators c where c.user_id = $1`, [user]);
    const suggested = account.name.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20);
    base.suggestedCode = validCreatorCode(suggested) && !await creatorCodeTaken(db, suggested) ? suggested : null;
    if (!row) return { ...base, status: base.live && base.activeDays >= CREATORS.minActiveDays ? "offer" as const : "locked" as const };
    return { ...base, status: (row.status === "approved" && row.active_until <= this.now() ? "ended" : row.status) as CreatorStatus,
      code: row.code as string, link: row.status === "approved" ? this.link(`/r/${row.code}`) : null,
      socialUrl: row.social_url as string, videoUrl: row.video_url as string, appliedAt: iso(row.applied_at), activeUntil: iso(row.active_until),
      declineReason: row.decline_reason as DeclineReason | null, stats: { views: row.views as number, signups: row.signups as number, makers: row.makers as number } };
  }
  async apply(user: string, input: CreatorInput) {
    let name: string;
    try {
      name = await transaction(this.options.db, async sql => {
        await lockCreditCodes(sql);
        const { rows: [account] } = await sql.query(`select name, ${CREATOR_QUALIFIES_SQL} as qualifies from users where id = $1 for no key update`, [user]);
        const { rows: [row] } = await sql.query("select status from creators where user_id = $1 for update", [user]);
        if (row?.status === "removed") throw new ApiError(403, "creator_removed", "Your creator account was removed. Use Get help to contact the team.");
        if (!this.covered(user) || !account || (!row && !account.qualifies)) {
          limitHit("creator_eligibility", null, user, CREATORS.minActiveDays);
          throw new ApiError(403, "not_eligible", `Publish a bot and use camelBot on ${CREATORS.minActiveDays} days to apply.`);
        }
        if (row && row.status !== "declined") throw new ApiError(409, "already_applied", "You already have a creator application.");
        const social = validateUrl(input.socialUrl, "social"), video = validateUrl(input.videoUrl, "video"), code = creatorCode(input.code);
        if (!validCreatorCode(code)) throw badCode();
        if (await creatorCodeTaken(sql, code, user)) throw codeTaken();
        if (!input.disclosure) throw new ApiError(400, "no_disclosure", "Agree to disclose that your video is sponsored.");
        await sql.query(`insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at,applied_at)
          values($1,'pending',$2,$3,$4,$5,$5) on conflict(user_id) do update set status='pending', code=$2, social_url=$3,
          video_url=$4, disclosure_agreed_at=$5, applied_at=$5, decided_at=null, decided_by=null, decline_reason=null, active_until=null`,
        [user, code, social, video, this.now()]);
        return account.name as string;
      });
    } catch (error) { if ((error as { code?: string }).code === "23505") throw codeTaken(); throw error; }
    try { await this.options.onApplied?.({ id: user, name, socialUrl: input.socialUrl, videoUrl: input.videoUrl }); }
    catch (error) { console.error(JSON.stringify({ type: "creator_email_failed", owner: user, error: clip(error) })); }
    return this.status(user);
  }
  private async decide(user: string, action: "approve" | "decline" | "remove" | "extend", input: { author: string; code?: string; reason?: string; days?: number }) {
    const now = this.now();
    if (action === "decline" && input.reason !== undefined && !DECLINE_REASONS.includes(input.reason as DeclineReason))
      throw new ApiError(400, "bad_reason", "Choose a listed decline reason.");
    let row;
    try {
      row = await transaction(this.options.db, async sql => {
        await lockCreditCodes(sql);
        const { rows: [before] } = await sql.query("select * from creators where user_id = $1 for update", [user]);
        if (!before) throw new ApiError(404, "not_found", "Creator application not found.");
        if (action === "approve" && before.status === "approved" || action === "decline" && before.status !== "pending" || action === "extend" && before.status !== "approved" || action === "remove" && before.status === "removed")
          throw new ApiError(409, "creator_state", "That action is not available for this creator's current status.");
        const code = action === "approve" && input.code !== undefined ? creatorCode(input.code) : before.code;
        if (action === "approve") {
          if (!validCreatorCode(code)) throw badCode();
          if (await creatorCodeTaken(sql, code, user)) throw codeTaken();
        }
        if (action === "extend" && (!Number.isSafeInteger(input.days) || input.days! <= 0 || !Number.isFinite(now.getTime() + input.days! * DAY)))
          throw new ApiError(400, "bad_days", "Give a positive whole number of days.");
        const until = action === "approve" ? new Date(now.getTime() + CREATORS.startDays * DAY)
          : action === "extend" ? new Date(Math.max(before.active_until?.getTime() ?? 0, now.getTime()) + input.days! * DAY) : null;
        if (until && !Number.isFinite(until.getTime())) throw new ApiError(400, "bad_days", "That date is too far ahead.");
        const status = action === "approve" || action === "extend" ? "approved" : action === "decline" ? "declined" : "removed";
        const { rows: [updated] } = await sql.query(`update creators set status=$2, code=$3, decided_at=case when $8 then decided_at else $4 end, decided_by=case when $8 then decided_by else $5 end, active_until=$6,
          decline_reason=$7 where user_id=$1 returning *`, [user, status, code, now, input.author, until, action === "decline" ? input.reason ?? "other" : null, action === "extend"]);
        await sql.query("insert into ops_events(kind,subject,detail) values($1,$2,$3)", [`creator_${action === "approve" ? "approved" : action === "decline" ? "declined" : action === "remove" ? "removed" : "extended"}`, user,
          { author: input.author, code, reason: input.reason ?? null, days: input.days ?? null, activeUntil: iso(until) }]);
        return updated;
      });
    } catch (error) { if ((error as { code?: string }).code === "23505") throw codeTaken(); throw error; }
    await this.reconcile(user);
    if (action === "approve") await this.dm(user, CREATOR_COPY.approved(row.active_until, row.code, this.link()));
    if (action === "decline") await this.dm(user, CREATOR_COPY.declined((input.reason ?? "other") as DeclineReason, this.link()));
    if (action === "remove") await this.dm(user, CREATOR_COPY.removed);
    return this.status(user);
  }
  approve(user: string, input: { code?: string; author: string }) { return this.decide(user, "approve", input); }
  decline(user: string, input: { reason?: DeclineReason; author: string }) { return this.decide(user, "decline", input); }
  remove(user: string, input: { reason?: string; author: string }) { return this.decide(user, "remove", input); }
  extend(user: string, input: { days: number; author: string }) { return this.decide(user, "extend", input); }
  private async reconcile(user: string) {
    if (!this.covered(user)) return;
    try {
      const { rows: [row] } = await this.options.db.query("select * from creators where user_id=$1", [user]);
      if (!row) return;
      const now = this.now(), active = row.status === "approved" && row.active_until > now;
      if (row.limits_on === active && !row.limits_dirty) return;
      await this.options.credits.applyAllowances(user, now);
    } catch (error) { console.error(JSON.stringify({ type: "creator_limits_failed", owner: user, error: clip(error) })); }
  }
  async round(): Promise<void> {
    if (this.options.mode === "off") return;
    const { db } = this.options;
    const candidates = await db.query(`select r.friend, r.referrer from referrals r join creators c on c.user_id=r.referrer
      where c.status='approved' and r.state <> 'void' and r.claimed_at >= c.applied_at
      and exists(select 1 from app_bots b join bot_versions v using(bot) where b.owner=r.friend)
      and not exists(select 1 from creator_makers m where m.friend=r.friend) order by r.claimed_at,r.friend`);
    for (const candidate of candidates.rows) {
      if (!this.covered(candidate.referrer)) continue;
      await transaction(db, async sql => {
        const { rows: [creator] } = await sql.query("select * from creators where user_id=$1 for update", [candidate.referrer]);
        // A plain read breaks the creators → referrals → users → creators lock cycle.
        const { rows: [referral] } = await sql.query("select * from referrals where friend=$1", [candidate.friend]);
        if (!creator || creator.status !== "approved" || !referral || referral.state === "void" || referral.claimed_at < creator.applied_at) return;
        const counted = isSnowflake(referral.friend) && referral.claimed_at.getTime() - snowflakeTime(referral.friend) >= CREATORS.makerAccountAgeDays * DAY;
        const now = this.now();
        const inserted = await sql.query(`insert into creator_makers(friend,creator,counted,at) values($1,$2,$3,$4) on conflict do nothing returning friend`,
          [referral.friend, creator.user_id, counted, now]);
        if (!inserted.rowCount || !counted) return;
        const ceiling = now.getTime() + CREATORS.maxDaysAhead * DAY;
        const previous = creator.active_until?.getTime() ?? now.getTime();
        const until = Math.max(previous, Math.min(Math.max(previous, now.getTime()) + CREATORS.daysPerMaker * DAY, ceiling));
        if (until < Math.max(previous, now.getTime()) + CREATORS.daysPerMaker * DAY) limitHit("creator_days_ahead", null, creator.user_id, CREATORS.maxDaysAhead);
        await sql.query("update creators set active_until=$2 where user_id=$1", [creator.user_id, new Date(until)]);
      });
    }
    const { rows } = await db.query("select user_id from creators where status='approved' or limits_on or limits_dirty order by user_id");
    for (const row of rows) await this.reconcile(row.user_id);
    await this.sendNotices();
  }
  private async dm(user: string, text: string) {
    try { await this.options.notices?.dm(user, text); }
    catch (error) { console.error(JSON.stringify({ type: "creator_notice_failed", owner: user, channel: "dm", error: clip(error) })); }
  }
  private async sendNotices() {
    if (!this.options.notices) return;
    const { db } = this.options;
    const { rows } = await db.query("select user_id from creators where status='approved' order by user_id");
    for (const { user_id: user } of rows) {
      if (!this.covered(user)) continue;
      const messages = await transaction(db, async sql => {
        const { rows: [row] } = await sql.query("select * from creators where user_id=$1 for update", [user]);
        if (!row || row.status !== "approved") return [];
        const { rows: [account] } = await sql.query("select notify_referrals from users where id=$1", [user]);
        const now = this.now(), texts: string[] = [];
        const makers = await sql.query("update creator_makers set notified_at=$2 where creator=$1 and notified_at is null returning counted", [user, now]);
        if (makers.rows.some(m => m.counted)) texts.push(CREATOR_COPY.maker(row.active_until, this.link()));
        const kind = row.active_until <= now ? "ended" : row.active_until.getTime() - now.getTime() <= CREATORS.endingNoticeDays * DAY ? "ending" : null;
        if (kind && row[`${kind}_notified_for`]?.getTime() !== row.active_until.getTime()) {
          await sql.query(`update creators set ${kind}_notified_for=active_until where user_id=$1`, [user]);
          texts.push(kind === "ended" ? CREATOR_COPY.ended(row.code, this.link()) : CREATOR_COPY.ending(row.active_until, row.code, this.link()));
        }
        return account?.notify_referrals ? texts : [];
      });
      for (const message of messages) await this.dm(user, message);
    }
  }
  start(): void { this.timer ??= setInterval(() => { void this.run(); }, 15 * 60_000); this.timer.unref(); }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }
  async settled(): Promise<void> { await this.running; }
  run(): Promise<void> {
    return this.running ??= (async () => {
      const ownership = this.options.ownership;
      if (ownership && (!this.lease || !ownership.holds(this.lease))) {
        const taken = await ownership.acquire("credits:creators");
        if (!("claim" in taken)) return;
        this.lease = taken.claim;
      }
      await this.round();
    })().catch(error => { console.error(JSON.stringify({ type: "creator_round_failed", error: clip(error) })); })
      .finally(() => { this.running = undefined; });
  }
}

export function creatorAction(service: Creators, user: string, input: { action: "approve" | "decline" | "remove" | "extend"; code?: string; reason?: string; days?: number }, author: string) {
  if (input.action === "approve") return service.approve(user, { code: input.code, author });
  if (input.action === "decline") return service.decline(user, { reason: input.reason as DeclineReason | undefined, author });
  if (input.action === "remove") return service.remove(user, { reason: input.reason, author });
  return service.extend(user, { days: input.days!, author });
}
