/** Referral credits: attribution at sign-in, qualification for 14 days, and reservations before every grant.
 * camelRun keeps the balance and idempotency keys. Postgres keeps the budget, cap and work left to retry.
 */
import { REFERRAL_COPY as copy, referralDate } from "../shared/referral-copy.ts";
import { escapeMarkdown } from "../discord/index.ts";
import { camelBotsFrom, type Mailer } from "../api/mail.ts";
import { paragraph, userEmail } from "../api/user-email.ts";
import { randomInt } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { FIRST_LIVE_SQL } from "../api/community-card.ts";
import { DISCORD_DM_REF } from "../api/builder.ts";
import { CAMEL_CREATE_REF } from "./builder-dm.ts";
import { clip, opsEvent } from "../ops/events.ts";
import { TEAM_SQL } from "../ops/queries.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import type { EndUserCredits } from "./credits.ts";
import { microOfCredits } from "./credit-skus.ts";

export type ReferralMode = "off" | "team" | "on";
export interface ReferralClaim {
  friend: string; code: string; isNew: boolean; visitor: string | null; email: string | null | undefined; verifiedEmail: boolean;
}
export interface ReferralReward { referrer: string; friend: string; monthCount: number; cap: 10; capped: boolean }
export interface ReferralsOptions {
  db: Db; credits: EndUserCredits; mode: ReferralMode; team: string[]; monthlyUsd: number;
  notices?: { publicUrl: string; dm: (user: string, text: string) => Promise<void>; mail?: { mailer: Mailer; from: string } };
  now?: () => Date; onReward?: (event: ReferralReward) => void;
  /** The node's existing lease helper. Tests may call round directly without it. */
  ownership?: Ownership;
}
type Side = "friend" | "referrer";
interface Row {
  friend: string; referrer: string; state: string; claimed_at: Date; friend_deferred: boolean;
  friend_month: string | null; referrer_month: string | null;
  friend_granted_at: Date | null; referrer_granted_at: Date | null;
  friend_refunded_at: Date | null; referrer_refunded_at: Date | null;
  friend_refund_amount: string | null; referrer_refund_amount: string | null;
  friend_name: string; referrer_name: string;
}
const DAY = 86_400_000;
const AMOUNT = microOfCredits(500);
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const monthOf = (date: Date) => date.toISOString().slice(0, 7) + "-01";
const rowsSql = `select r.*, r.friend_month::text as friend_month, r.referrer_month::text as referrer_month, f.name as friend_name, u.name as referrer_name from referrals r
  join users f on f.id = r.friend join users u on u.id = r.referrer`;
/**
 * Whether a side of referral `r` is due to be reserved (budget and cap aside): the friend's when it isn't deferred
 * (whatever came of the referral since, but void: they were promised it at sign-up), or once it qualified; the
 * referrer's once qualified. The round, a claim's place in the queue (reserve) and reserve itself read this one rule.
 */
export const DUE_SQL = (side: string) => `(r.state <> 'void' and case ${side}
  when 'friend' then r.friend_month is null and (not r.friend_deferred or r.state in ('qualified','granted','capped'))
  else r.state = 'qualified' and r.referrer_month is null end)`;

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
    const { rows } = await this.options.db.query(`select ${FIRST_LIVE_SQL} from users where id = $1`, [user]);
    return !!rows[0]?.first_live;
  }
  async codeFor(user: string): Promise<string | null> {
    if (!await this.eligible(user)) return null;
    // A collision is harmless: try another code; concurrent asks for the same user select the winning row.
    for (;;) {
      const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
      await this.options.db.query("insert into referral_codes(user_id, code) values ($1, $2) on conflict do nothing", [user, code]);
      const { rows } = await this.options.db.query("select code, disabled_at from referral_codes where user_id = $1", [user]);
      if (rows[0]) return rows[0].disabled_at ? null : rows[0].code;
    }
  }
  async lookup(code: string): Promise<{ referrer: { id: string; name: string } } | null> {
    const { rows } = await this.options.db.query(`select u.id, u.name from referral_codes c join users u on u.id = c.user_id
      where c.code = $1 and c.disabled_at is null`, [code.trim().toUpperCase()]);
    return rows[0] && await this.eligible(rows[0].id) ? { referrer: rows[0] } : null;
  }
  async summary(user: string, publicUrl: string) {
    const enabled = this.covered(user);
    const resetsOn = new Date(Date.UTC(this.now().getUTCFullYear(), this.now().getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    const { rows: [account] } = await this.options.db.query("select notify_referrals from users where id = $1", [user]);
    // Friend-side attribution is visible only while that referral's referrer is covered.
    const { rows: [inviter] } = await this.options.db.query(`select r.referrer, u.name, r.friend_deferred, r.friend_granted_at
      from referrals r join users u on u.id = r.referrer where r.friend = $1 and r.state <> 'void'`, [user]);
    const invitedBy = inviter && this.covered(inviter.referrer) ? { name: inviter.name as string,
      credits: inviter.friend_granted_at ? "granted" as const : inviter.friend_deferred ? "deferred" as const : "waiting" as const } : null;
    const base = { enabled, eligible: false, link: null as string | null, waiting: 0, thisMonth: 0, cap: 10 as const, totalCredits: 0,
      resetsOn, friends: [] as { name: string; status: "pending" | "granted" | "waiting_budget" | "capped" | "expired" }[], invitedBy,
      notifyReferrals: account?.notify_referrals ?? true };
    if (!enabled) return base;
    const code = await this.codeFor(user);
    const { rows: [counts] } = await this.options.db.query(`select
      count(*) filter (where state in ('pending','qualified') and referrer_granted_at is null) as waiting,
      count(*) filter (where referrer_month = $2) as month,
      count(*) filter (where referrer_granted_at is not null) as total
      from referrals where referrer = $1`, [user, monthOf(this.now())]);
    const { rows: friends } = await this.options.db.query(`select u.name,
      case when r.state = 'qualified' then case when r.referrer_month is null then 'waiting_budget' else 'pending' end else r.state end as status
      from referrals r join users u on u.id = r.friend where r.referrer = $1 and r.state <> 'void'
      order by r.claimed_at desc, r.friend desc limit 50`, [user]);
    return { ...base, eligible: code !== null, link: code ? new URL(`/r/${code}`, publicUrl).toString() : null,
      waiting: Number(counts.waiting), thisMonth: Number(counts.month), totalCredits: Number(counts.total) * 500, friends: friends as typeof base.friends };
  }

  async claim(input: ReferralClaim): Promise<void> {
    const { db } = this.options;
    const refuse = async (reason: string) => {
      console.log(JSON.stringify({ type: "referral_refused", friend: input.friend, reason }));
      await opsEvent(db, "referral_refused", input.friend, { reason, referrer: (await db.query("select user_id from referral_codes where code = $1", [input.code.trim().toUpperCase()])).rows[0]?.user_id ?? null });
    };
    const { rows: [user] } = await db.query(`select signup_ref, created_at,
      (select count(*) from sessions where user_id = users.id) as sessions,
      exists(select 1 from referrals where friend = users.id) as claimed from users where id = $1`, [input.friend]);
    if (!user || user.claimed || !input.isNew &&
      (!([DISCORD_DM_REF, CAMEL_CREATE_REF].includes(user.signup_ref)) || this.now().getTime() - user.created_at.getTime() >= DAY || Number(user.sessions) > 1)) {
      return refuse("existing_account");
    }
    const code = input.code.trim().toUpperCase();
    const { rows: [referrer] } = await db.query(`select u.id, u.email, u.contact_email from referral_codes c
      join users u on u.id = c.user_id where c.code = $1 and c.disabled_at is null`, [code]);
    if (!referrer) return refuse("unknown_code");
    if (referrer.id === input.friend) return refuse("self");
    if (!await this.eligible(referrer.id)) return refuse("referrer_not_live");
    const email = input.verifiedEmail ? referralEmail(input.email) : null;
    if (email && [referrer.email, referrer.contact_email].some(value => referralEmail(value) === email)) return refuse("same_email");
    if (input.visitor) {
      // Events retain earlier visitor ids after active_visitor_id changes; OAuth states belong to no user yet.
      const { rows } = await db.query(`select 1 from bot_journey_accounts where user_id = $1 and (visitor_id = $2::uuid or active_visitor_id = $2::uuid)
        union all select 1 from bot_journey_events where user_id = $1 and visitor_id = $2::uuid limit 1`, [referrer.id, input.visitor]);
      if (rows.length) return refuse("same_visitor");
    }
    let accountAgeDays = 0;
    try { accountAgeDays = (this.now().getTime() - Number((BigInt(input.friend) >> 22n) + 1420070400000n)) / DAY; }
    catch { /* Operator accounts have no Discord snowflake and wait for qualification. */ }
    const deferredBecause = [accountAgeDays < 30 ? "young_account" : null, !email ? "unverified_email" : null].filter(Boolean);
    const inserted = await db.query(`insert into referrals(friend, referrer, code, claimed_at, friend_deferred, signals)
      values ($1,$2,$3,$4,$5,$6) on conflict(friend) do nothing returning friend`,
    [input.friend, referrer.id, code, this.now(), deferredBecause.length > 0, { accountAgeDays, verifiedEmail: !!email, deferredBecause }]);
    if (!inserted.rowCount) return refuse("existing_account");
    if (this.covered(referrer.id) && !deferredBecause.length) await this.pay(input.friend, "friend");
  }

  private async row(sql: Sql | Db, friend: string) {
    return (await sql.query<Row>(`${rowsSql} where r.friend = $1`, [friend])).rows[0];
  }
  private grant(row: Row, side: Side) {
    return this.options.credits.grant(row[side], { amount: AMOUNT, key: `referral:${row.friend}:${side}`,
      reference: side === "friend" ? `Welcome credits: referred by ${row.referrer_name}` : `Referral reward: ${row.friend_name} got started`,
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
    if (!row || !this.covered(row.referrer) || row.state === "void" || row[`${side}_granted_at`]) return null;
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
        (select count(*) from referrals where friend_month = $1) +
        (select count(*) from referrals where referrer_month = $1) as n`, [month])).rows[0].n);
      if ((used + 1) * 500 > this.options.monthlyUsd * 100) return null;
      // A new claim just after the month turns must not use the room owed to older waiting grants. Count those
      // ahead in the round's order, under the same lock. With room for all of them a claim still pays at once.
      const ahead = Number((await sql.query(`with due as (
        select r.*, s.side, s.priority from referrals r cross join (values ('friend',0),('referrer',1)) s(side,priority)
        where ($1 = 'on' or ($1 = 'team' and ${TEAM_SQL("r.referrer").replaceAll("$1", "$2")})) and ${DUE_SQL("s.side")}
          and (s.side = 'friend' or (select count(*) from referrals c where c.referrer = r.referrer and c.referrer_month = $3) < 10)
      ) select count(*) from due where (coalesce(qualified_at,'infinity'::timestamptz),claimed_at,friend,priority) <
        (select coalesce(qualified_at,'infinity'::timestamptz),claimed_at,friend,$5::int from referrals where friend = $4)`,
      [this.options.mode, this.options.team, month, friend, side === "friend" ? 0 : 1])).rows[0].count);
      if ((used + ahead + 1) * 500 > this.options.monthlyUsd * 100) return null;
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
    console.log(JSON.stringify({ type: "referral_granted", friend, referrer: row.referrer, side, credits: 500, month: row[`${side}_month`] }));
    if (side === "referrer") this.notify(row, count + 1, false);
  }

  async round(): Promise<void> {
    const { db } = this.options;
    const attempt = async (friend: string, side: Side) => {
      try { await this.pay(friend, side); }
      catch (error) { console.error(JSON.stringify({ type: "referral_grant_failed", friend, side, error: clip(error) })); }
    };
    const reserved = await db.query(`select friend, friend_month, friend_granted_at, referrer_month, referrer_granted_at
      from referrals where state <> 'void' and ((friend_month is not null and friend_granted_at is null)
      or (referrer_month is not null and referrer_granted_at is null)) order by claimed_at, friend`);
    for (const row of reserved.rows) for (const side of ["friend", "referrer"] as const) {
      if (row[`${side}_month`] && !row[`${side}_granted_at`]) await attempt(row.friend, side);
    }
    // Check the whole window before expiry, including a round delayed until after day 14. The rollup has only
    // usage='used': visible actions plus commands/components even when they did not produce a visible reply.
    // A refunded purchase stops qualifying before this update; refunds after qualification change nothing.
    const pending = await db.query(`select friend from referrals where state = 'pending' order by claimed_at, friend`);
    for (const { friend } of pending.rows) {
      await transaction(db, async sql => {
        const { rows: [row] } = await sql.query("select * from referrals where friend = $1 and state = 'pending' for update", [friend]);
        if (!row) return;
        const until = new Date(Math.min(this.now().getTime(), row.claimed_at.getTime() + 14 * DAY));
        const { rows: others } = await sql.query(`select distinct p.user_id from ops_event_people p join app_bots b on b.bot = p.bot
          where b.owner = $1 and p.user_id not in ($1,$2) and p.last_at >= $3 and p.last_at < $4 order by p.user_id limit 10`, [friend, row.referrer, row.claimed_at, until]);
        // Packs can be reconciled long after purchase. Without starts_at use the entitlement's Discord creation
        // time, never received_at: an old pack first seen after the claim must not qualify.
        const { rows: purchases } = await sql.query(`select 1 from credit_purchases p where not ${TEAM_SQL("p.owner")}
          and p.owner = $2 and not p.test and not p.deleted
          and coalesce(p.starts_at, case when p.entitlement ~ '^[0-9]{17,20}$' then
            to_timestamp((floor(p.entitlement::numeric / 4194304) + 1420070400000) / 1000) end) > $3
          and coalesce(p.starts_at, case when p.entitlement ~ '^[0-9]{17,20}$' then
            to_timestamp((floor(p.entitlement::numeric / 4194304) + 1420070400000) / 1000) end) < $4 limit 1`, [this.options.team, friend, row.claimed_at, until]);
        if (purchases.length || others.length >= 3) await sql.query(`update referrals set state = 'qualified', qualified_at = $2,
          qualified_by = $3, signals = signals || $4::jsonb where friend = $1`, [friend, this.now(), purchases.length ? "purchase" : "reach", { others: others.map(o => o.user_id) }]);
        else if (this.now().getTime() >= row.claimed_at.getTime() + 14 * DAY) await sql.query("update referrals set state = 'expired' where friend = $1", [friend]);
      });
    }
    const due = await db.query(`select friend from referrals r where ${DUE_SQL("'friend'")} or ${DUE_SQL("'referrer'")}
      order by qualified_at nulls last, claimed_at, friend`);
    for (const { friend } of due.rows) { await attempt(friend, "friend"); await attempt(friend, "referrer"); }
    await this.sendNotices();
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
      // Claim before either external send. A failure is logged, never retried by this or another node.
      const { rows: [row] } = await db.query(`update referrals r set referrer_notified_at = now()
        from users u, users f where r.friend = $1 and r.referrer_notified_at is null
        and r.referrer_granted_at is not null and r.state <> 'void' and u.id = r.referrer and f.id = r.friend
        returning r.*, r.referrer_month::text as paid_month, u.name, f.name as friend_name,
        u.notify_referrals, coalesce(u.contact_email, u.email) as email,
        (select c.code from referral_codes c where c.user_id = r.referrer) as code,
        (select count(*) from referrals c where c.referrer = r.referrer and c.referrer_month = r.referrer_month
          and c.referrer_granted_at is not null and (c.referrer_granted_at, c.claimed_at, c.friend) <=
          (r.referrer_granted_at, r.claimed_at, r.friend)) as month_count`, [pending.friend]);
      if (!row || !row.notify_referrals) continue;
      const n = Number(row.month_count);
      const next = new Date(`${row.paid_month}T00:00:00Z`);
      next.setUTCMonth(next.getUTCMonth() + 1);
      const late = row.qualified_at && monthOf(row.qualified_at) < monthOf(row.referrer_granted_at);
      const dm = (n === 10 ? copy.tenth(escapeMarkdown(row.friend_name), referralDate(next.toISOString().slice(0, 10)))
        : copy.reward(escapeMarkdown(row.friend_name), n)) + (late ? copy.late : "");
      const subject = copy.subject(row.friend_name);
      const body = [copy.greeting(row.name), copy.email(row.friend_name, n), copy.emailLink(new URL(`/r/${row.code}`, notices.publicUrl).toString())];
      const sends: [string, () => Promise<void>][] = [["dm", () => notices.dm(row.referrer, dm)]];
      if (row.email && notices.mail) {
        const { mailer, from } = notices.mail;
        sends.push(["email", () => mailer.send({ to: [row.email], from: camelBotsFrom(from), subject,
          text: [...body, copy.emailFooter].join("\n\n"),
          html: userEmail({ title: subject, preheader: subject, publicUrl: notices.publicUrl, body: body.map(text => paragraph(text)), footer: [copy.emailFooter] }),
        }, AbortSignal.timeout(15_000))]);
      }
      for (const [channel, send] of sends) {
        try { await send(); }
        catch (error) { console.error(JSON.stringify({ type: "referral_notice_failed", friend: row.friend, channel, error: clip(error) })); }
      }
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
      let amount = row[`${side}_refund_amount`] === null ? AMOUNT : Number(row[`${side}_refund_amount`]);
      for (let attempt = 0; amount > 0; attempt++) {
        await sql.query(`update referrals set ${side}_refund_amount = $2 where friend = $1`, [friend, amount]);
        const posted = await this.options.credits.refund(row[side], { amount, key: `referral-void:${friend}:${side}`,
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
