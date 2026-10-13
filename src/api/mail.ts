import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

/**
 * Email out of camel-bots: issue reports, the watcher's alerts and digest, owner notices, help requests and email
 * codes. Through Amazon SES in production, or logged (`logMailer`, MAIL=log) where nothing may be sent. SES takes no
 * idempotency key, so a caller that tries again delivers at least once.
 */
export interface OutgoingMail {
  to: string[];
  /** `name <address>` or a bare address: one SES's identity verifies. */
  from: string;
  subject: string;
  text: string;
  /** Sent with `text` as the plain part, when there is one. */
  html?: string;
  cc?: string[];
  replyTo?: string[];
  /** SES message tags, to match its feedback (bounces, complaints) to what was sent. */
  tags?: Record<string, string>;
}
export interface Mailer { send(mail: OutgoingMail, signal: AbortSignal): Promise<void> }

/** Amazon SES (v2), with the task's AWS credentials and AWS_REGION: `from` must be an address its identity verifies. */
export function sesMailer(client = new SESv2Client({})): Mailer {
  return {
    async send(mail, signal) {
      await client.send(new SendEmailCommand({
        FromEmailAddress: mail.from,
        Destination: { ToAddresses: mail.to, ...(mail.cc?.length ? { CcAddresses: mail.cc } : {}) },
        ...(mail.replyTo?.length ? { ReplyToAddresses: mail.replyTo } : {}),
        ...(mail.tags ? { EmailTags: Object.entries(mail.tags).map(([Name, Value]) => ({ Name, Value })) } : {}),
        Content: {
          Simple: {
            Subject: { Data: mail.subject, Charset: "UTF-8" },
            Body: { Text: { Data: mail.text, Charset: "UTF-8" }, ...(mail.html ? { Html: { Data: mail.html, Charset: "UTF-8" } } : {}) },
          },
        },
      }), { abortSignal: signal });
    },
  };
}

/** Sends nothing: logs who it would go to and its subject (never the body), for local runs and dev (MAIL=log). */
export function logMailer(): Mailer {
  return {
    async send(mail) {
      console.log(JSON.stringify({ type: "mail_logged", to: mail.to, cc: mail.cc ?? [], replyTo: mail.replyTo ?? [], subject: mail.subject }));
    },
  };
}

/** The sender as people see it: `camel bots <address>` (an address that has a name already keeps it). */
export const camelBotsFrom = (address: string) => address.includes("<") ? address : `camel bots <${address}>`;
