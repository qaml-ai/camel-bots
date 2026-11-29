/**
 * Referral credits (docs/referrals.md): when someone makes a new account through a person's link and sends their first builder message or publishes a bot, both get the
 * claim's promised credits. One referral per new account, never one's own; a referrer is paid for 10 a UTC month at most (past that,
 * never); and the program for REFERRALS_MONTHLY_USD a month (past that, the next month, oldest first). Each side is
 * reserved before its grant, so a retry never spends the cap or the budget twice. camelRun keeps the balance and the
 * idempotency keys; Postgres the budget, the cap and the work left to retry.
 *
 * Claims wait pending until a builder message or publication qualifies them. The sweep recovers missed
 * hooks from builder_daily, recent builder_sends or bot_versions. Old qualified and granted claims keep their promises.
 */
import { hasTransferSchema, neverTransferred } from "./transfer-schema.ts";
import { ApiError } from "../api/http.ts";
import { CREATORS } from "../shared/creators.ts";
import { lockCreditCodes } from "./creators.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { REFERRAL_COPY as copy, REFERRAL_CREDITS, referralDate } from "../shared/referral-copy.ts";
import { FREE_CREDIT_DAYS } from "../shared/rewards.ts";
import { escapeMarkdown } from "../discord/index.ts";
import { randomInt } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { DISCORD_DM_REF } from "../api/builder.ts";
import { CAMEL_CREATE_REF } from "./builder-dm.ts";
import { clip, opsEvent } from "../ops/events.ts";
import { TEAM_SQL } from "../ops/queries.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import type { EndUserCredits } from "./credits.ts";
import { microOfCredits } from "./credit-skus.ts";

export type ReferralMode = "off" | "team" | "on";
export interface ReferralClaim {
  friend: string; code: string; isNew: boolean; email: string | null | undefined; verifiedEmail: boolean;
}
export interface ReferralReward { referrer: string; friend: string; monthCount: number; cap: 10; capped: boolean }
export interface ReferralsOptions {
  db: Db; credits: EndUserCredits; mode: ReferralMode; team: string[]; monthlyUsd: number;
  /**
   * The referrer's reward notice: a DM from camelBot only. Never an email: the address is Discord's (OAuth), and
   * Discord's Developer Policy bars contacting people off Discord with it for this (2026-10-30).
   */
  notices?: { publicUrl: string; dm: (user: string, text: string, kind?: string) => Promise<void> };
  now?: () => Date; onReward?: (event: ReferralReward) => void;
  /** The node's existing lease helper. Tests may call round directly without it. */
  ownership?: Ownership;
}
type Side = "friend" | "referrer";
/** What a round would do now (preview, src/app/money-tick.ts), in credits (1 credit = 1 US cent) and USD. */
export interface ReferralsPreview {
  /** Pending claims the round would qualify first. */
  wouldQualify: number;
  /** Reserved (promised) sides unpaid: all paid. */
  reservedSides: number; reservedCredits: number;
  monthUsedCredits: number; monthlyCredits: number;
  /** Due claims (up to `limit`), the sides it would pay, those the month's budget leaves waiting, and referrer sides at their ten-a-month cap. */
  dueClaims: number; wouldPaySides: number; wouldPayCredits: number; wouldPayUsd: number; waitingSides: number; waitingCredits: number; capped: number;
  /** Referrer DMs pending now. */
  notices: number;
}
interface Row {
  credits: number; friend: string; referrer: string; state: string; claimed_at: Date; friend_deferred: boolean;
  friend_month: string | null; referrer_month: string | null;
  friend_granted_at: Date | null; referrer_granted_at: Date | null;
  friend_refunded_at: Date | null; referrer_refunded_at: Date | null;
  friend_refund_amount: string | null; referrer_refund_amount: string | null;
  friend_name: string; referrer_name: string; qualified_by: string | null;
  friend_banned: boolean; referrer_banned: boolean;
}
const MESSAGED_SQL = (owner: string) => `(exists(select 1 from builder_daily d where d.owner=${owner} and d.messages > 0)
  or exists(select 1 from builder_sends s where s.owner=${owner} and s.source <> 'heal'))`;
export const hasRewardBot = (enabled: boolean, owner: string) => `exists(select 1 from app_bots b join bot_versions v using(bot)
  where b.owner = ${owner} and ${neverTransferred(enabled, "b.bot")})`;
const QUALIFIED_BY_SQL = (enabled: boolean, owner: string) => `case when ${MESSAGED_SQL(owner)} then 'message'
  when ${hasRewardBot(enabled, owner)} then 'publish' end`;
/** Whether account `user` (SQL) isn't banned (src/app/bans.ts): a banned friend's claim doesn't qualify. */
const NOT_BANNED_SQL = (user: string) => `not exists(select 1 from users b where b.id=${user} and b.banned_at is not null)`;
const DAY = 86_400_000;
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const monthOf = (date: Date) => date.toISOString().slice(0, 7) + "-01";
const rowsSql = `select r.*, r.friend_month::text as friend_month, r.referrer_month::text as referrer_month, f.name as friend_name, u.name as referrer_name,
  f.banned_at is not null as friend_banned, u.banned_at is not null as referrer_banned from referrals r
  join users f on f.id = r.friend join users u on u.id = r.referrer`;
/**
 * Whether a side of referral `r` is due to be reserved (budget and cap aside): the friend's until reserved, whatever
 * came of the referrer's (capped too), but void; the referrer's while `qualified` (not yet reserved, capped or void).
 * Never a banned account's side (src/app/bans.ts). The round, a claim's place in the queue (reserve) and reserve itself
 * read this one rule.
 */
export const DUE_SQL = (side: string) => `(r.state not in ('void','pending') and case ${side}
  when 'friend' then r.friend_month is null
  else r.state = 'qualified' and r.referrer_month is null end
  and not exists(select 1 from users b where b.id = case ${side} when 'friend' then r.friend else r.referrer end and b.banned_at is not null))`;

/** Plus tags for every domain; Gmail's dots and googlemail alias as well. */
export function referralEmail(value: string | null | undefined): string | null {
  if (!value) return null;
  const parts = value.trim().toLowerCase().split("@");
  if (parts.length !== 2) return null;
  let [local, domain] = parts;
  local = local.split("+")[0];
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replaceAll(".", "");
  return `${local}@${domain}`;
}

export class Referrals {
  readonly options: ReferralsOptions;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private lease?: Claim;
  constructor(options: ReferralsOptions) { this.options = options; }
  private now() { return this.options.now?.() ?? new Date(); }
  covered(referrer: string): boolean {
    return this.options.mode === "on" || this.options.mode === "team" && (referrer.startsWith("pw_") || this.options.team.includes(referrer));
  }
  async eligible(user: string): Promise<boolean> {
    const { rows } = await this.options.db.query(`select ${hasRewardBot(await hasTransferSchema(this.options.db), "users.id")} as live from users where id = $1 and banned_at is null`, [user]);
    return !!rows[0]?.live;
  }
  async codeFor(user: string): Promise<string | null> {
    if (!await this.eligible(user)) return null;
    // A collision is harmless: try another code; concurrent asks for the same user select the winning row.
    for (;;) {
      const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
      await transaction(this.options.db, async sql => {
        await lockCreditCodes(sql);
        await sql.query(`insert into referral_codes(user_id, code) select $1, $2
          where not exists(select 1 from creators where code=$2) and not exists(select 1 from reward_codes where code=$2)
          on conflict do nothing`, [user, code]);
      });
      const { rows } = await this.options.db.query("select code, disabled_at from referral_codes where user_id = $1", [user]);
      if (rows[0]) return rows[0].disabled_at ? null : rows[0].code;
    }
  }
  /** The one code-owner lookup, shared by link previews, claims and refusal records. */
  private async codeOwner(code: string, sql: Db | Sql = this.options.db) {
    const { rows: [row] } = await sql.query<{ id: string; name: string; email: string | null; contact_email: string | null; creator: boolean }>(`select u.id,u.name,u.email,u.contact_email,c.creator
      from (select user_id,false as creator from referral_codes where code=$1 and disabled_at is null
        union all select user_id,true from creators where code=$1 and status='approved') c join users u on u.id=c.user_id and u.banned_at is null`, [code.trim().toUpperCase()]);
    return row;
  }
  async isCreatorCode(code: string): Promise<boolean> { return (await this.codeOwner(code))?.creator === true; }
  async lookup(code: string, options: { count?: boolean } = {}): Promise<{ referrer: { id: string; name: string }; creator: boolean } | null> {
    const row = await this.codeOwner(code);
    if (!row || !row.creator && !await this.eligible(row.id)) return null;
    if (options.count && row.creator && this.covered(row.id)) await this.options.db.query("update creators set views=views+1 where user_id=$1 and status='approved'", [row.id]);
    return { referrer: { id: row.id, name: row.name }, creator: row.creator };
  }
  async redeemCreatorCode(friend: string, input: string): Promise<{ credits: number; waiting: boolean; pending: boolean }> {
    const code = input.trim().toUpperCase();
    await transaction(this.options.db, async sql => {
      const { rows: [user] } = await sql.query("select * from users where id=$1 for update", [friend]);
      const referrer = await this.codeOwner(code, sql);
      if (!user || !referrer?.creator || !this.covered(referrer.id))
        throw new ApiError(404, "unknown_code", "Code not found.");
      if (this.now().getTime() - user.created_at.getTime() >= CREATORS.codeWindowDays * DAY) {
        limitHit("creator_code_window", null, friend, CREATORS.codeWindowDays);
        throw new ApiError(409, "code_new_accounts", `Creator codes work within ${CREATORS.codeWindowDays} days of signing up. You can still earn credits on the Free credits page.`);
      }
      if ((await sql.query("select 1 from referrals where friend=$1", [friend])).rowCount)
        throw new ApiError(409, "code_already_referred", "You already used an invite or creator code.");
      const emails = [user.email, user.contact_email].map(referralEmail).filter(Boolean);
      if (referrer.id === friend || [referrer.email, referrer.contact_email].some(email => !!referralEmail(email) && emails.includes(referralEmail(email))))
        throw new ApiError(409, "own_code", "You can't use your own creator code.");
      if (!await this.insert(sql, friend, referrer.id, code)) throw new ApiError(409, "code_already_referred", "You already used an invite or creator code.");
    });
    await this.qualify(friend);
    const { rows: [row] } = await this.options.db.query("select credits, state, friend_granted_at from referrals where friend=$1", [friend]);
    return { credits: row.credits, waiting: !row.friend_granted_at, pending: row.state === "pending" };
  }
  async summary(user: string, publicUrl: string) {
    const enabled = this.covered(user);
    const resetsOn = new Date(Date.UTC(this.now().getUTCFullYear(), this.now().getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    const { rows: [account] } = await this.options.db.query("select notify_referrals from users where id = $1", [user]);
    // Friend-side attribution is visible only while that referral's referrer is covered.
    const { rows: [inviter] } = await this.options.db.query(`select r.referrer, u.name, r.credits, r.state, r.friend_deferred, r.friend_granted_at
      from referrals r join users u on u.id = r.referrer where r.friend = $1 and r.state <> 'void'`, [user]);
    const invitedBy = inviter && this.covered(inviter.referrer) ? { name: inviter.name as string, amount: inviter.credits as number,
      credits: inviter.state === "pending" ? "pending" as const : inviter.friend_granted_at ? "granted" as const : inviter.friend_deferred ? "deferred" as const : "waiting" as const } : null;
    const base = { enabled, eligible: false, link: null as string | null, waiting: 0, thisMonth: 0, cap: 10 as const, totalCredits: 0,
      resetsOn, friends: [] as { name: string; credits: number; status: "pending" | "granted" | "waiting_budget" | "capped" | "expired" }[], invitedBy,
      notifyReferrals: account?.notify_referrals ?? true };
    if (!enabled) return base;
    const { rows: [creator] } = await this.options.db.query("select code from creators where user_id=$1 and status='approved'", [user]);
    const code = creator?.code ?? await this.codeFor(user);
    const { rows: [counts] } = await this.options.db.query(`select
      count(*) filter (where state in ('pending','qualified') and referrer_granted_at is null) as waiting,
      count(*) filter (where referrer_month = $2) as month,
      coalesce(sum(credits) filter (where referrer_granted_at is not null),0) as total
      from referrals where referrer = $1`, [user, monthOf(this.now())]);
    const { rows: friends } = await this.options.db.query(`select u.name, r.credits,
      case when r.state = 'qualified' then case when r.referrer_month is null then 'waiting_budget' else 'pending' end else r.state end as status
      from referrals r join users u on u.id = r.friend where r.referrer = $1 and r.state <> 'void'
      order by r.claimed_at desc, r.friend desc limit 50`, [user]);
    return { ...base, eligible: code !== null, link: code ? new URL(`/r/${code}`, publicUrl).toString() : null,
      waiting: Number(counts.waiting), thisMonth: Number(counts.month), totalCredits: Number(counts.total), friends: friends as typeof base.friends };
  }

  async claim(input: ReferralClaim): Promise<void> {
    const { db } = this.options;
    const refuse = async (reason: string) => {
      console.log(JSON.stringify({ type: "referral_refused", friend: input.friend, reason }));
      await opsEvent(db, "referral_refused", input.friend, { reason, referrer: (await this.codeOwner(input.code))?.id ?? null });
    };
    const { rows: [user] } = await db.query(`select signup_ref, created_at,
      (select count(*) from sessions where user_id = users.id) as sessions,
      exists(select 1 from referrals where friend = users.id) as claimed, banned_at is not null as banned from users where id = $1`, [input.friend]);
    if (user?.banned) return refuse("banned");
    if (!user || user.claimed || !input.isNew &&
      (!([DISCORD_DM_REF, CAMEL_CREATE_REF].includes(user.signup_ref)) || this.now().getTime() - user.created_at.getTime() >= DAY || Number(user.sessions) > 1)) {
      return refuse("existing_account");
    }
    const code = input.code.trim().toUpperCase();
    const referrer = await this.codeOwner(code);
    if (!referrer) return refuse("unknown_code");
    if (referrer.id === input.friend) return refuse("self");
    if (!referrer.creator && !await this.eligible(referrer.id)) return refuse("referrer_not_live");
    const email = input.verifiedEmail ? referralEmail(input.email) : null;
    if (email && [referrer.email, referrer.contact_email].some(value => referralEmail(value) === email)) return refuse("same_email");
    if (!await this.insert(db, input.friend, referrer.id, code)) return refuse("existing_account");
    if (this.covered(referrer.id)) await this.qualify(input.friend);
  }
  private async insert(sql: Sql | Db, friend: string, referrer: string, code: string): Promise<boolean> {
    const inserted = await sql.query(`insert into referrals(friend, referrer, code, claimed_at, state, qualified_at, friend_deferred, credits)
      values ($1, $2, $3, $4, 'pending', null, false, $5) on conflict (friend) do nothing returning friend`, [friend, referrer, code, this.now(), REFERRAL_CREDITS]);
    return !!inserted.rowCount;
  }
  /** Indexed no-op without a pending claim. A person's message or publication counts, never an automatic heal. */
  async qualify(friend: string): Promise<void> {
    const enabled = await hasTransferSchema(this.options.db);
    const { rows } = await this.options.db.query(`update referrals r set state='qualified', qualified_by=${QUALIFIED_BY_SQL(enabled, "r.friend")}, qualified_at=$2
      where r.friend=$1 and r.state='pending' and (${QUALIFIED_BY_SQL(enabled, "r.friend")}) is not null and ${NOT_BANNED_SQL("r.friend")} returning referrer`, [friend, this.now()]);
    if (rows[0] && this.covered(rows[0].referrer)) await this.payClaim(friend, true);
  }

  private async payClaim(friend: string, bestEffort = false): Promise<void> {
    for (const side of ["friend", "referrer"] as const) {
      try { await this.pay(friend, side); }
      catch (error) {
        if (!bestEffort) throw error;
        console.error(JSON.stringify({ type: "referral_grant_failed", friend, side, error: clip(error) }));
      }
    }
  }

  private async row(sql: Sql | Db, friend: string) {
    return (await sql.query<Row>(`${rowsSql} where r.friend = $1`, [friend])).rows[0];
  }
  private grant(row: Row, side: Side) {
    return this.options.credits.grant(row[side], { amount: microOfCredits(row.credits), key: `referral:${row.friend}:${side}`,
      expiresAt: this.now().getTime() + FREE_CREDIT_DAYS * DAY,
      reference: side === "friend" ? `Welcome credits: referred by ${row.referrer_name}` : `Referral reward: ${row.friend_name} ${row.qualified_by === "message" ? "started building" : row.qualified_by === "publish" ? "published a bot" : "signed up"}`,
      metadata: { referral: row.friend, side } });
  }
  private notify(row: Row, monthCount: number, capped: boolean) {
    try { this.options.onReward?.({ referrer: row.referrer, friend: row.friend, monthCount, cap: 10, capped }); }
    catch { console.error(JSON.stringify({ type: "referral_notice_failed", friend: row.friend })); }
  }
  /** Reserve under the global lock. External credit calls happen only after this transaction commits. */
  private async reserve(sql: Sql, friend: string, side: Side): Promise<{ row: Row; count: number; capped: boolean } | null> {
    await sql.query("select pg_advisory_xact_lock(731947215)");
    await sql.query("select friend from referrals where friend = $1 for update", [friend]);
    let row = await this.row(sql, friend);
    // A banned account earns nothing (src/app/bans.ts), even a side reserved before its ban: it waits, as unpaid.
    if (!row || !this.covered(row.referrer) || row.state === "void" || row[`${side}_granted_at`] || row[`${side}_banned`]) return null;
    let count = 0;
    // A prior reservation is a promise, even if the qualification window subsequently expired.
    if (!row[`${side}_month`]) {
      if (!(await sql.query(`select ${DUE_SQL("$2")} as due from referrals r where friend = $1`, [friend, side])).rows[0]?.due) return null;
      const month = monthOf(this.now());
      if (side === "referrer") {
        count = Number((await sql.query("select count(*) from referrals where referrer = $1 and referrer_month = $2", [row.referrer, month])).rows[0].count);
        if (count >= 10) {
          await sql.query("update referrals set state = 'capped' where friend = $1", [friend]);
          return { row, count, capped: true };
        }
      }
      const used = Number((await sql.query(`select
        (select coalesce(sum(credits),0) from referrals where friend_month = $1) +
        (select coalesce(sum(credits),0) from referrals where referrer_month = $1) as n`, [month])).rows[0].n);
      if (used + row.credits > this.options.monthlyUsd * 100) return null;
      // A new claim just after the month turns must not use the room owed to older waiting grants. Count those
      // ahead in the round's order, under the same lock. With room for all of them a claim still pays at once.
      const ahead = Number((await sql.query(`with due as (
        select r.*, s.side, s.priority from referrals r cross join (values ('friend',0),('referrer',1)) s(side,priority)
        where ($1 = 'on' or ($1 = 'team' and ${TEAM_SQL("r.referrer").replaceAll("$1", "$2")})) and ${DUE_SQL("s.side")}
          and (s.side = 'friend' or (select count(*) from referrals c where c.referrer = r.referrer and c.referrer_month = $3) < 10)
      ) select coalesce(sum(credits),0) as credits from due where (coalesce(qualified_at,'infinity'::timestamptz),claimed_at,friend,priority) <
        (select coalesce(qualified_at,'infinity'::timestamptz),claimed_at,friend,$5::int from referrals where friend = $4)`,
      [this.options.mode, this.options.team, month, friend, side === "friend" ? 0 : 1])).rows[0].credits);
      if (used + ahead + row.credits > this.options.monthlyUsd * 100) return null;
      await sql.query(`update referrals set ${side}_month = $2 where friend = $1`, [friend, month]);
      row = await this.row(sql, friend);
    } else if (side === "referrer") {
      count = Number((await sql.query("select count(*) from referrals where referrer = $1 and referrer_month = $2", [row.referrer, row.referrer_month])).rows[0].count) - 1;
    }
    return { row, count, capped: false };
  }

  /**
   * Pay one side: reserve it (one transaction, under the lock), then post the grant, then mark it granted. Nothing
   * serializes the grant itself: every post of a side has its one key, so a claim's grant and a round's retry, or a
   * void's re-post, give the credits once; and a void row is never marked granted.
   */
  private async pay(friend: string, side: Side): Promise<void> {
    const reserved = await transaction(this.options.db, sql => this.reserve(sql, friend, side));
    if (!reserved) return;
    const { row, count, capped } = reserved;
    if (capped) { this.notify(row, count, true); return; }
    await this.grant(row, side);
    const { rowCount } = await this.options.db.query(`update referrals set ${side}_granted_at = $2${side === "referrer" ? ", state = 'granted'" : ""}
      where friend = $1 and state <> 'void' and ${side}_granted_at is null`, [friend, this.now()]);
    if (!rowCount) return;
    console.log(JSON.stringify({ type: "referral_granted", friend, referrer: row.referrer, side, credits: row.credits, month: row[`${side}_month`] }));
    if (side === "referrer") this.notify(row, count + 1, false);
  }

  /**
   * One round: pending claims that qualify now, the reserved (promised) sides unpaid, then the due claims in order, then
   * the notices. Unbounded on Node; the Workers tick (src/app/money-tick.ts) passes `limit`: at most that many due
   * claims a round (the reserved sides are promises, always paid).
   */
  async round(options: { limit?: number } = {}): Promise<{ qualified: number; reservedSides: number; claims: number }> {
    const { db } = this.options;
    const enabled = await hasTransferSchema(db);
    const qualified = await db.query(`update referrals r set state='qualified', qualified_by=${QUALIFIED_BY_SQL(enabled, "r.friend")}, qualified_at=$1
      where r.state='pending' and (${QUALIFIED_BY_SQL(enabled, "r.friend")}) is not null and ${NOT_BANNED_SQL("r.friend")}`, [this.now()]);
    const attempt = async (friend: string, side: Side) => {
      try { await this.pay(friend, side); }
      catch (error) { console.error(JSON.stringify({ type: "referral_grant_failed", friend, side, error: clip(error) })); }
    };
    const result = { qualified: qualified.rowCount ?? 0, reservedSides: 0, claims: 0 };
    const reserved = await db.query(`select friend, friend_month, friend_granted_at, referrer_month, referrer_granted_at
      from referrals where state <> 'void' and ((friend_month is not null and friend_granted_at is null)
      or (referrer_month is not null and referrer_granted_at is null)) order by claimed_at, friend`);
    for (const row of reserved.rows) for (const side of ["friend", "referrer"] as const) {
      if (row[`${side}_month`] && !row[`${side}_granted_at`]) { result.reservedSides++; await attempt(row.friend, side); }
    }
    const due = await db.query(`select friend from referrals r where ${DUE_SQL("'friend'")} or ${DUE_SQL("'referrer'")}
      order by coalesce(r.qualified_at, 'infinity'::timestamptz), r.claimed_at, r.friend limit $1`, [options.limit ?? null]);
    for (const { friend } of due.rows) { result.claims++; await attempt(friend, "friend"); await attempt(friend, "referrer"); }
    await this.sendNotices();
    return result;
  }

  /**
   * What `round(options)` would do now, reading through `db` (plain reads only) and writing nothing: the pending claims
   * that qualify, the reserved sides unpaid (all paid), the due sides it would pay in the round's order while the
   * month's budget holds (reserve's rule: the month's grants, plus the due sides ahead, plus this one) and the
   * referrer's ten-a-month cap, and the notices pending. Credits are US cents.
   */
  async preview(db: Db, options: { limit?: number } = {}): Promise<ReferralsPreview> {
    const now = this.now(), month = monthOf(now);
    const qualifies = `(${QUALIFIED_BY_SQL(await hasTransferSchema(db), "r.friend")}) is not null and ${NOT_BANNED_SQL("r.friend")}`;
    const { rows: [pending] } = await db.query<{ n: number }>(`select count(*)::int as n from referrals r where r.state = 'pending' and ${qualifies}`);
    const { rows: [reserved] } = await db.query<{ sides: number; credits: string }>(`select
      count(*) filter (where friend_month is not null and friend_granted_at is null)::int + count(*) filter (where referrer_month is not null and referrer_granted_at is null)::int as sides,
      coalesce(sum(credits) filter (where friend_month is not null and friend_granted_at is null), 0) + coalesce(sum(credits) filter (where referrer_month is not null and referrer_granted_at is null), 0) as credits
      from referrals where state <> 'void'`);
    const { rows: [used] } = await db.query<{ n: string }>(`select
      (select coalesce(sum(credits),0) from referrals where friend_month = $1) +
      (select coalesce(sum(credits),0) from referrals where referrer_month = $1) as n`, [month]);
    // The due sides once the pending claims that qualify now are qualified (the round's first statement), in its order.
    const state = `case when r.state = 'pending' and ${qualifies} then 'qualified' else r.state end`;
    const qualifiedAt = `case when r.state = 'pending' and ${qualifies} then $3::timestamptz else r.qualified_at end`;
    const due = await db.query<{ friend: string; referrer: string; credits: number; friend_due: boolean; referrer_due: boolean; referrer_count: string }>(`
      select r.friend, r.referrer, r.credits,
        (${state} not in ('void','pending') and r.friend_month is null and ${NOT_BANNED_SQL("r.friend")}) as friend_due,
        (${state} = 'qualified' and r.referrer_month is null and ${NOT_BANNED_SQL("r.referrer")}) as referrer_due,
        (select count(*) from referrals c where c.referrer = r.referrer and c.referrer_month = $1) as referrer_count
      from referrals r where (${state} not in ('void','pending') and r.friend_month is null and ${NOT_BANNED_SQL("r.friend")})
        or (${state} = 'qualified' and r.referrer_month is null and ${NOT_BANNED_SQL("r.referrer")})
      order by coalesce(${qualifiedAt}, 'infinity'::timestamptz), r.claimed_at, r.friend limit $2`, [month, options.limit ?? null, now]);
    const budget = this.options.monthlyUsd * 100;
    const preview: ReferralsPreview = {
      wouldQualify: pending.n, reservedSides: reserved.sides, reservedCredits: Number(reserved.credits),
      monthUsedCredits: Number(used.n), monthlyCredits: budget,
      dueClaims: due.rows.length, wouldPaySides: 0, wouldPayCredits: 0, wouldPayUsd: 0, waitingSides: 0, waitingCredits: 0, capped: 0, notices: 0,
    };
    let ahead = 0;
    const paidThisMonth = new Map<string, number>();
    for (const row of due.rows) {
      if (!this.covered(row.referrer)) continue;
      for (const side of ["friend", "referrer"] as const) {
        if (!row[`${side}_due`]) continue;
        if (side === "referrer") {
          const count = Number(row.referrer_count) + (paidThisMonth.get(row.referrer) ?? 0);
          if (count >= 10) { preview.capped++; continue; }
        }
        if (preview.monthUsedCredits + ahead + row.credits > budget) { preview.waitingSides++; preview.waitingCredits += row.credits; continue; }
        ahead += row.credits;
        preview.wouldPaySides++; preview.wouldPayCredits += row.credits;
        if (side === "referrer") paidThisMonth.set(row.referrer, (paidThisMonth.get(row.referrer) ?? 0) + 1);
      }
    }
    preview.wouldPayUsd = preview.wouldPayCredits / 100;
    const { rows: notices } = await db.query<{ referrer: string }>(`select r.referrer from referrals r
      where r.referrer_granted_at is not null and r.referrer_notified_at is null and r.state <> 'void'`);
    preview.notices = notices.filter(row => this.covered(row.referrer)).length;
    return preview;
  }

  private async sendNotices(): Promise<void> {
    const notices = this.options.notices;
    if (!notices) return;
    const { db } = this.options;
    const { rows } = await db.query(`select r.friend, r.referrer from referrals r
      where r.referrer_granted_at is not null and r.referrer_notified_at is null and r.state <> 'void'
      order by r.referrer_granted_at, r.claimed_at, r.friend`);
    for (const pending of rows) {
      if (!this.covered(pending.referrer)) continue;
      // Claim before the DM, including when another node is running the same round.
      const { rows: [row] } = await db.query(`update referrals r set referrer_notified_at = now()
        from users u, users f where r.friend = $1 and r.referrer_notified_at is null
        and r.referrer_granted_at is not null and r.state <> 'void' and u.id = r.referrer and f.id = r.friend
        returning r.*, r.referrer_month::text as paid_month, u.name, f.name as friend_name,
        u.notify_referrals,
        (select count(*) from referrals c where c.referrer = r.referrer and c.referrer_month = r.referrer_month
          and c.referrer_granted_at is not null and (c.referrer_granted_at, c.claimed_at, c.friend) <=
          (r.referrer_granted_at, r.claimed_at, r.friend)) as month_count`, [pending.friend]);
      if (!row || !row.notify_referrals) continue;
      const n = Number(row.month_count);
      const next = new Date(`${row.paid_month}T00:00:00Z`);
      next.setUTCMonth(next.getUTCMonth() + 1);
      const late = row.qualified_at && monthOf(row.qualified_at) < monthOf(row.referrer_granted_at);
      const dm = (n === 10 ? copy.tenth(escapeMarkdown(row.friend_name), referralDate(next.toISOString().slice(0, 10)), row.credits)
        : copy.reward(escapeMarkdown(row.friend_name), n, row.credits)) + (late ? copy.late : "");
      try { await notices.dm(row.referrer, dm, "referral_reward"); }
      catch (error) { console.error(JSON.stringify({ type: "referral_notice_failed", friend: row.friend, channel: "dm", error: clip(error) })); }
    }
  }

  async void(friend: string, reason: string): Promise<void> {
    const sql = this.options.db;
    await sql.query("update referrals set state = 'void', voided_at = $2, void_reason = $3 where friend = $1 and state <> 'void'", [friend, this.now(), reason]);
    const row = await this.row(sql, friend);
    if (!row) throw new Error("Unknown referral");
    for (const side of ["friend", "referrer"] as const) {
      if (!row[`${side}_month`] || row[`${side}_refunded_at`]) continue;
      await this.grant(row, side);
      let amount = row[`${side}_refund_amount`] === null ? microOfCredits(row.credits) : Number(row[`${side}_refund_amount`]);
      for (let attempt = 0; amount > 0; attempt++) {
        await sql.query(`update referrals set ${side}_refund_amount = $2 where friend = $1`, [friend, amount]);
        const posted = await this.options.credits.refund(row[side], { amount, key: `referral-void:${friend}:${side}`,
          lot: `referral:${friend}:${side}`,
          reference: "Referral credits removed", metadata: { referral: friend, side } });
        if ("entry" in posted) break;
        if (attempt >= 2) throw new Error("Referral refund balance kept changing; retry the void");
        amount = Math.min(amount, posted.refundable);
      }
      await sql.query(`update referrals set ${side}_refund_amount = $2, ${side}_refunded_at = $3,
        signals = signals || $4::jsonb where friend = $1`, [friend, amount, this.now(), { [`${side}Refunded`]: amount }]);
    }
    console.log(JSON.stringify({ type: "referral_voided", friend, referrer: row.referrer }));
  }

  start(): void {
    this.timer ??= setInterval(() => { void this.run(); }, 15 * 60_000);
    this.timer.unref();
  }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }
  async settled(): Promise<void> { await this.running; }
  run(): Promise<void> {
    return this.running ??= (async () => {
      const ownership = this.options.ownership;
      if (ownership && (!this.lease || !ownership.holds(this.lease))) {
        const taken = await ownership.acquire("credits:referrals");
        if (!("claim" in taken)) return;
        this.lease = taken.claim;
      }
      await this.round();
    })().catch(error => { console.error(JSON.stringify({ type: "referral_round_failed", error: clip(error) })); })
      .finally(() => { this.running = undefined; });
  }
}
