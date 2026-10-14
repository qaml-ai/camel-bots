import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import { transaction, type Db, type Sql } from "../db.ts";
import { scrub } from "../ops/events.ts";
import { emailCodeEmail } from "./help-emails.ts";
import { ApiError, tooMany } from "./http.ts";
import { camelBotsFrom, type Mailer } from "./mail.ts";
import type { MeEmail as MeEmailSchema } from "./schemas.ts";

/**
 * An email the user adds themselves (POST /api/me/email/code, then /confirm), confirmed with a 6-digit code sent to
 * it. Confirmed, it goes in users.contact_email, which only confirm writes: a Discord sign-in, which rewrites
 * users.email, never changes it. It wins over Discord's: help replies and offline notices go to the effective email,
 * coalesce(contact_email, email).
 *
 * Codes (email_codes) are stored as an HMAC keyed from SESSION_SECRET, never as sent. A code works once its email went
 * (sent_at), for 15 minutes, until 5 wrong tries or until a newer one of the user's was sent. The limits keep it from
 * being used to mail someone else much: one code a minute per address, 3 an hour and 10 a day per address (whoever
 * asks), and 10 an hour per user. An address counts as its mailbox (addressKey: any case, any +tag), though the code
 * goes to it as typed.
 */
export const CODE_LIMITS = {
  lifeSeconds: 900,
  resendSeconds: 60,
  perAddressHour: 3,
  perAddressDay: 10,
  perUserHour: 10,
  tries: 5,
};
const SEND_TIMEOUT_MS = 15_000;

/** The effective email of users row `alias`, in SQL: the one they added, else Discord's. */
export const EFFECTIVE_EMAIL_SQL = (alias: string) => `coalesce(${alias}.contact_email, ${alias}.email)`;

export type MeEmail = z.infer<typeof MeEmailSchema>;

/**
 * The mailbox an address reaches, for the limits: lower case, without a +tag (pat+1@example.com is pat@example.com),
 * so tags can't spread one person's mailbox over many limits.
 */
export function addressKeyOf(address: string): string {
  const lower = address.toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at <= 0) return lower;
  const local = lower.slice(0, at);
  return `${local.split("+")[0] || local}${lower.slice(at)}`;
}

/** The effective email of a users row (its email and contact_email), and where it came from. */
export function emailOf(row: { email?: string | null; contact_email?: string | null } | undefined): MeEmail | null {
  if (row?.contact_email) return { address: row.contact_email, source: "added" };
  if (row?.email) return { address: row.email, source: "discord" };
  return null;
}

export interface ContactEmailsConfig {
  db: Db;
  /** SESSION_SECRET: the codes' hash key is derived from it. */
  secret: string;
  /** Absent: codes can't be sent (503 email_unavailable). */
  mailer?: Mailer;
  /** The sender's address (ISSUE_REPORT_FROM). */
  from?: string;
  /** The app's URL: the email's logo comes from it. */
  publicUrl?: string;
}

/** A wait as people read it: minutes, or hours past an hour and a half. */
const later = (seconds: number) => seconds <= 5_400 ? `${Math.max(1, Math.ceil(seconds / 60))} min` : `${Math.ceil(seconds / 3_600)} h`;

export class ContactEmails {
  private readonly config: ContactEmailsConfig;
  private readonly key: Buffer;

  constructor(config: ContactEmailsConfig) {
    this.config = config;
    this.key = createHash("sha256").update(`camel-bots email codes\0${config.secret}`).digest();
  }

  private hash(user: string, addressKey: string, code: string) {
    return createHmac("sha256", this.key).update(`${user}\0${addressKey}\0${code}`).digest("hex");
  }

  /** One at a time per user (sendCode's counts and insert, and a sent code's activation); always taken first. */
  private lockUser(sql: Sql, user: string) {
    return sql.query("select pg_advisory_xact_lock(hashtext('email-codes:' || coalesce(current_schema(), '')), hashtext($1))", [`user:${user}`]);
  }

  /**
   * Email a new code to `address` for `user`, within the limits. It works only once it was sent, and only then
   * replaces their older codes: a send that fails leaves the code they have working, and one still being sent can't be
   * confirmed. Sends that overlap each replace only the codes asked for before them, so the newest sent one wins
   * whichever email goes first.
   */
  async sendCode(user: string, address: string): Promise<{ address: string; expiresInSeconds: number; resendInSeconds: number }> {
    const { db, mailer, from } = this.config;
    if (!mailer || !from) throw new ApiError(503, "email_unavailable", "This server can't send email");
    const addressKey = addressKeyOf(address);
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const id = await transaction(db, async sql => {
      // One at a time per user and per address, so the counts hold until the insert (always user first: no deadlock).
      await this.lockUser(sql, user);
      await sql.query("select pg_advisory_xact_lock(hashtext('email-codes:' || coalesce(current_schema(), '')), hashtext($1))", [`address:${addressKey}`]);
      await sql.query("delete from email_codes where created_at < now() - interval '1 day'");
      // Each count, and how long until the oldest in its window leaves it.
      const { rows: [counts] } = await sql.query(`
        select
          (select extract(epoch from now() - max(created_at)) from email_codes where user_id = $1 and address_key = $2) as last_age,
          count(*) filter (where address_key = $2 and created_at > now() - interval '1 hour')::int as address_hour,
          extract(epoch from min(created_at) filter (where address_key = $2 and created_at > now() - interval '1 hour') + interval '1 hour' - now()) as address_hour_wait,
          count(*) filter (where address_key = $2)::int as address_day,
          extract(epoch from min(created_at) filter (where address_key = $2) + interval '1 day' - now()) as address_day_wait,
          count(*) filter (where user_id = $1 and created_at > now() - interval '1 hour')::int as user_hour,
          extract(epoch from min(created_at) filter (where user_id = $1 and created_at > now() - interval '1 hour') + interval '1 hour' - now()) as user_hour_wait
        from email_codes where (address_key = $2 or user_id = $1) and created_at > now() - interval '1 day'`,
      [user, addressKey]);
      if (counts.last_age !== null && Number(counts.last_age) < CODE_LIMITS.resendSeconds) {
        const wait = Math.ceil(CODE_LIMITS.resendSeconds - Number(counts.last_age));
        throw tooMany("code_cooldown", `You can ask for another code in ${wait} s.`, wait);
      }
      const waits = [
        ...(counts.address_hour >= CODE_LIMITS.perAddressHour ? [Number(counts.address_hour_wait)] : []),
        ...(counts.address_day >= CODE_LIMITS.perAddressDay ? [Number(counts.address_day_wait)] : []),
        ...(counts.user_hour >= CODE_LIMITS.perUserHour ? [Number(counts.user_hour_wait)] : []),
      ];
      if (waits.length) {
        const wait = Math.max(...waits);
        throw tooMany("code_limit", `Too many codes asked for. Try again in ${later(wait)}.`, wait);
      }
      const { rows: [row] } = await sql.query(
        "insert into email_codes (user_id, address, address_key, code_hash, expires_at) values ($1, $2, $3, $4, now() + make_interval(secs => $5)) returning id",
        [user, address, addressKey, this.hash(user, addressKey, code), CODE_LIMITS.lifeSeconds]);
      return row.id as string;
    });
    try {
      await mailer.send({ to: [address], from: camelBotsFrom(from), ...emailCodeEmail(code, this.config.publicUrl), tags: { product: "camel-bots-email-code" } }, AbortSignal.timeout(SEND_TIMEOUT_MS));
    } catch (error) {
      // Not sent: as if never asked for, so it counts toward no limit, and their older code still works. No address in the log.
      await db.query("delete from email_codes where id = $1", [id]).catch(() => {});
      console.error(JSON.stringify({ type: "email_code_failed", user, error: scrub(error, 200) }));
      throw new ApiError(502, "email_send_failed", "We couldn't send the code. Try again in a moment.");
    }
    // Sent: it works now, and replaces the ones asked for before it (ids grow under the user's lock), sent or still
    // being sent, never a newer one: that one replaces this when it goes. A newer one sent already replaced this.
    await transaction(db, async sql => {
      await this.lockUser(sql, user);
      await sql.query("update email_codes set sent_at = now() where id = $1", [id]);
      await sql.query("update email_codes set superseded_at = now() where user_id = $1 and id < $2 and used_at is null and superseded_at is null", [user, id]);
    });
    console.log(JSON.stringify({ type: "email_code_sent", user }));
    return { address, expiresInSeconds: CODE_LIMITS.lifeSeconds, resendInSeconds: CODE_LIMITS.resendSeconds };
  }

  /** Check `code` against the user's latest live one (sent, unused, not replaced): right, its address becomes their email. */
  async confirm(user: string, code: string): Promise<void> {
    // The outcome is decided inside, and thrown after, so a wrong try's count is committed.
    const outcome = await transaction(this.config.db, async sql => {
      const { rows: [row] } = await sql.query(`
        select id, address, address_key, code_hash, attempts, expires_at <= now() as expired from email_codes
        where user_id = $1 and sent_at is not null and used_at is null and superseded_at is null order by id desc limit 1 for update`, [user]);
      if (!row || row.expired) return "expired" as const;
      if (row.attempts >= CODE_LIMITS.tries) return "locked" as const;
      const given = Buffer.from(this.hash(user, row.address_key, code)), expected = Buffer.from(row.code_hash);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        const { rows: [counted] } = await sql.query("update email_codes set attempts = attempts + 1 where id = $1 returning attempts", [row.id]);
        return counted.attempts >= CODE_LIMITS.tries ? "locked" as const : "wrong" as const;
      }
      await sql.query("update email_codes set used_at = now() where id = $1", [row.id]);
      await sql.query("update users set contact_email = $2, contact_email_verified_at = now(), updated_at = now() where id = $1", [user, row.address]);
      return "confirmed" as const;
    });
    console.log(JSON.stringify({ type: "email_code_checked", user, outcome }));
    if (outcome === "expired") throw new ApiError(410, "code_expired", "That code expired. Send a new code.");
    if (outcome === "locked") throw new ApiError(410, "code_locked", "Too many wrong tries. Send a new code.");
    if (outcome === "wrong") throw new ApiError(400, "code_wrong", "That code isn't right.");
  }
}
