import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db.ts";
import { ApiError } from "./http.ts";
import type { Mailer } from "./issue-reports.ts";

/**
 * People's email addresses (migrations/041_user_email.sql), for telling them about their bots: owner notices
 * (src/ops/owner-notices.ts) and the team's replies when an operator asks (scripts/ops.ts reply --email).
 *
 * - Where an address comes from: Discord's verified email at sign-in (src/api/auth.ts), or one the person types in
 *   their account settings, which counts once they open the link we email it (`startVerify`, `verify`). A typed one
 *   is never replaced by Discord's.
 * - The web asks people with none (`prompt`): signing in again with Discord when they signed in before camel asked
 *   for their email, else typing one.
 * - Every email we send them carries a link that unsubscribes them from all of it (`unsubscribeUrl`, also as
 *   List-Unsubscribe), signed for their account, so it needs no sign-in.
 * - Addresses are never logged: logs and the operator API name the user, and at most show `maskEmail`.
 */

/** Links a person may ask to be emailed per VERIFY_WINDOW, and how long one works. */
export const VERIFY_PER_HOUR = 5;
const VERIFY_WINDOW = "1 hour";
const VERIFY_HOURS = 24;
const MAX_EMAIL = 254;
const EMAIL = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

/** Any address in a text (a mail service's error can quote one) as `[email]`, for logs and stored errors. */
export const redactEmails = (text: string) => text.replace(/[^\s<>()"',;:]+@[^\s<>()"',;:]+/g, "[email]");

/** `ana@example.com` as `a**@example.com`: enough to tell addresses apart, not to read them. */
export const maskEmail = (address: string) => address.replace(/^(.)([^@]*)@/, (_all, first: string, rest: string) => `${first}${"*".repeat(Math.min(rest.length, 6))}@`);

/** What the web asks a person with no address: sign in with Discord again (it may give one), or type one. */
export type EmailPrompt = "discord" | "link" | null;

export interface EmailAccount {
  email: string | null;
  emailSource: "discord" | "link" | null;
  /** They unsubscribed: nothing is emailed to them. */
  emailOff: boolean;
  emailPrompt: EmailPrompt;
}

export type Emailed = "sent" | "no_email" | "unsubscribed" | "no_mailer" | "failed";

export interface UserEmailConfig {
  db: Db;
  publicUrl: string;
  /** Signs the unsubscribe links (a key derived from it: SESSION_SECRET). */
  secret: string;
  /** SES and the sender (ISSUE_REPORT_FROM); absent, nothing is emailed and `startVerify` answers 503. */
  mail?: { mailer: Mailer; from: string };
}

export class UserEmail {
  private readonly config: UserEmailConfig;
  private readonly key: Buffer;

  constructor(config: UserEmailConfig) {
    this.config = config;
    this.key = createHash("sha256").update(`camel-bots unsubscribe\0${config.secret}`).digest();
  }

  get canSend() { return !!this.config.mail; }
  get publicUrl() { return this.config.publicUrl; }

  /** A person's address and settings, as /api/me adds them. */
  async account(user: string): Promise<EmailAccount> {
    const { rows: [row] } = await this.config.db.query(
      "select email, email_source, email_checked_at, email_off_at, email_prompt_dismissed_at from users where id = $1", [user]);
    const email: string | null = row?.email ?? null;
    return {
      email, emailSource: email ? (row.email_source ?? "discord") : null, emailOff: !!row?.email_off_at,
      emailPrompt: email || !row || row.email_prompt_dismissed_at ? null : row.email_checked_at ? "link" : "discord",
    };
  }

  /** Close the banner for good, or turn all email off or back on. */
  async update(user: string, change: { emailPromptDismissed?: boolean; emailOff?: boolean }): Promise<void> {
    if (change.emailPromptDismissed) await this.config.db.query("update users set email_prompt_dismissed_at = coalesce(email_prompt_dismissed_at, now()) where id = $1", [user]);
    if (change.emailOff !== undefined) {
      await this.config.db.query("update users set email_off_at = case when $2 then coalesce(email_off_at, now()) end where id = $1", [user, change.emailOff]);
    }
  }

  /** Email a link that makes `address` theirs once opened. Refused: a malformed address, too many links lately. */
  async startVerify(user: string, address: string): Promise<void> {
    const { db, mail, publicUrl } = this.config;
    const email = address.trim();
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) throw new ApiError(400, "invalid_email", "That doesn't look like an email address.");
    if (!mail) throw new ApiError(503, "email_unavailable", "Email isn't set up on this server.");
    const { rows: [{ n }] } = await db.query(`select count(*)::int as n from email_verifications where user_id = $1 and created_at > now() - interval '${VERIFY_WINDOW}'`, [user]);
    if (n >= VERIFY_PER_HOUR) throw new ApiError(429, "rate_limited", "That's a lot of links for one hour. Try again later.");
    const token = randomBytes(32).toString("base64url");
    await db.query(`insert into email_verifications (token_hash, user_id, email, expires_at) values ($1, $2, $3, now() + interval '${VERIFY_HOURS} hours')`,
      [hash(token), user, email]);
    const link = new URL(`/email/verify?t=${token}`, publicUrl).toString();
    try {
      await mail.mailer.send({
        to: [email], from: mail.from, subject: "Confirm your email for camel bots",
        text: [
          "Open this link to get camel bots' notices about your bots at this address:",
          link,
          "",
          `It works for ${VERIFY_HOURS} hours. If you didn't ask for this, ignore it: nothing changes.`,
        ].join("\n") + "\n",
      }, AbortSignal.timeout(15_000));
    } catch (error) {
      console.error(JSON.stringify({ type: "email_verify_send_failed", user, error: redactEmails((error as Error).message).slice(0, 200) }));
      throw new ApiError(502, "email_failed", "Couldn't send the email. Try again in a minute.");
    }
    console.log(JSON.stringify({ type: "email_verify_sent", user }));
  }

  /** Open a link from `startVerify`: the address becomes the person's (and email is on). Null for a used or old link. */
  async verify(token: string): Promise<{ user: string } | null> {
    const { rows: [row] } = await this.config.db.query(`
      with used as (
        update email_verifications set used_at = now() where token_hash = $1 and used_at is null and expires_at > now() returning user_id, email)
      update users u set email = used.email, email_source = 'link', email_off_at = null, updated_at = now() from used where u.id = used.user_id
      returning u.id`, [hash(token)]);
    if (!row) return null;
    console.log(JSON.stringify({ type: "email_verified", user: row.id, source: "link" }));
    return { user: row.id };
  }

  /** The link in every email that unsubscribes `user` from all of it, without signing in. */
  unsubscribeUrl(user: string): string {
    const url = new URL("/email/unsubscribe", this.config.publicUrl);
    url.search = new URLSearchParams({ u: user, t: this.sign(user) }).toString();
    return url.toString();
  }

  /** Unsubscribe by a link's `u` and `t`: false when the signature doesn't match. */
  async unsubscribe(user: string, signature: string): Promise<boolean> {
    const given = Buffer.from(signature), expected = Buffer.from(this.sign(user));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
    await this.update(user, { emailOff: true });
    console.log(JSON.stringify({ type: "email_unsubscribed", user }));
    return true;
  }

  /** The lines every email ends with, and its List-Unsubscribe headers. */
  footer(user: string): { text: string; headers: Record<string, string> } {
    const url = this.unsubscribeUrl(user);
    return {
      text: `\n\n--\nYou get this because you have an account on camel bots. Unsubscribe from all camel bots email: ${url}`,
      headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    };
  }

  /** Email a person, if we have their address and they haven't unsubscribed. Never throws; logs the user, not the address. */
  async send(user: string, message: { subject: string; text: string }, kind: string): Promise<{ result: Emailed; address?: string }> {
    const { db, mail } = this.config;
    const { rows: [row] } = await db.query("select email, email_off_at from users where id = $1", [user]);
    if (!row?.email) return { result: "no_email" };
    const address = maskEmail(row.email);
    if (row.email_off_at) return { result: "unsubscribed", address };
    if (!mail) return { result: "no_mailer", address };
    const footer = this.footer(user);
    try {
      await mail.mailer.send({ to: [row.email], from: mail.from, subject: message.subject, text: `${message.text}${footer.text}\n`, headers: footer.headers }, AbortSignal.timeout(15_000));
      console.log(JSON.stringify({ type: "user_email_sent", user, kind }));
      return { result: "sent", address };
    } catch (error) {
      console.error(JSON.stringify({ type: "user_email_failed", user, kind, error: redactEmails((error as Error).message).slice(0, 200) }));
      return { result: "failed", address };
    }
  }

  private sign(user: string) { return createHmac("sha256", this.key).update(user).digest("base64url"); }
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
