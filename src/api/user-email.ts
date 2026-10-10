import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Db } from "../db.ts";
import type { Mailer } from "./issue-reports.ts";

/**
 * People's email addresses (migrations/041_user_email.sql), for telling them about their bots: owner notices
 * (src/ops/owner-notices.ts) and the team's replies when an operator asks (scripts/ops.ts reply --email).
 *
 * - The address is Discord's verified email, kept at sign-in (src/api/auth.ts); people who signed in before camel asked
 *   for the `email` scope have none until they sign in again.
 * - Every email we send them carries a link that unsubscribes them from all of it (`unsubscribeUrl`, also as
 *   List-Unsubscribe), signed for their account, so it needs no sign-in.
 * - Addresses are never logged: logs and the operator API name the user, and at most show `maskEmail`.
 */

/** Any address in a text (a mail service's error can quote one) as `[email]`, for logs and stored errors. */
export const redactEmails = (text: string) => text.replace(/[^\s<>()"',;:]+@[^\s<>()"',;:]+/g, "[email]");

/** `ana@example.com` as `a**@example.com`: enough to tell addresses apart, not to read them. */
export const maskEmail = (address: string) => address.replace(/^(.)([^@]*)@/, (_all, first: string, rest: string) => `${first}${"*".repeat(Math.min(rest.length, 6))}@`);

export interface EmailAccount {
  email: string | null;
  /** They unsubscribed: nothing is emailed to them. */
  emailOff: boolean;
}

export type Emailed = "sent" | "no_email" | "unsubscribed" | "no_mailer" | "failed";

export interface UserEmailConfig {
  db: Db;
  publicUrl: string;
  /** Signs the unsubscribe links (a key derived from it: SESSION_SECRET). */
  secret: string;
  /** SES and the sender (ISSUE_REPORT_FROM); absent, nothing is emailed. */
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

  /** A person's address and whether they unsubscribed, as /api/me adds them. */
  async account(user: string): Promise<EmailAccount> {
    const { rows: [row] } = await this.config.db.query("select email, email_off_at from users where id = $1", [user]);
    return { email: row?.email ?? null, emailOff: !!row?.email_off_at };
  }

  /** Turn all email off, or back on. */
  async setOff(user: string, off: boolean): Promise<void> {
    await this.config.db.query("update users set email_off_at = case when $2 then coalesce(email_off_at, now()) end where id = $1", [user, off]);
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
    await this.setOff(user, true);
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

