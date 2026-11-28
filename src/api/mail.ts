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
  /** More headers, by name (List-Unsubscribe, say). */
  headers?: Record<string, string>;
}
export interface Mailer { send(mail: OutgoingMail, signal: AbortSignal): Promise<void> }

/**
 * Amazon SES (v2), with the task's AWS credentials and AWS_REGION: `from` must be an address its identity verifies.
 * `configurationSet` (SES_CONFIGURATION_SET): every message is sent in it, so its event destinations get the bounces
 * and complaints (camel-bots-mail sends them to support: infra/terraform/mail.tf); without it SES forwards them to the
 * sender only. The task's role must allow sending in it, and it must exist, or every send fails.
 */
export function sesMailer(client = new SESv2Client({}), { configurationSet }: { configurationSet?: string } = {}): Mailer {
  return {
    async send(mail, signal) {
      await client.send(new SendEmailCommand({
        FromEmailAddress: mail.from,
        ...(configurationSet ? { ConfigurationSetName: configurationSet } : {}),
        Destination: { ToAddresses: mail.to, ...(mail.cc?.length ? { CcAddresses: mail.cc } : {}) },
        ...(mail.replyTo?.length ? { ReplyToAddresses: mail.replyTo } : {}),
        ...(mail.tags ? { EmailTags: Object.entries(mail.tags).map(([Name, Value]) => ({ Name, Value })) } : {}),
        Content: {
          Simple: {
            Subject: { Data: mail.subject, Charset: "UTF-8" },
            Body: { Text: { Data: mail.text, Charset: "UTF-8" }, ...(mail.html ? { Html: { Data: mail.html, Charset: "UTF-8" } } : {}) },
            ...(mail.headers ? { Headers: Object.entries(mail.headers).map(([Name, Value]) => ({ Name, Value })) } : {}),
          },
        },
      }), { abortSignal: signal });
    },
  };
}

function parseEmailAddress(raw: string): string | { address: string; name: string } {
  const trimmed = raw.trim();
  const match = /^(.*?)<([^>]+)>$/.exec(trimmed);
  if (!match) return trimmed;
  const name = match[1]!.trim().replace(/^"(.*)"$/, "$1").trim();
  const address = match[2]!.trim();
  return name ? { address, name } : address;
}

/**
 * Sends via Cloudflare Email Sending REST API (`POST /accounts/{accountId}/email/sending/send`), zero AWS dependency.
 * Requires the sender domain (`mail.camelai.com`) to be onboarded in Cloudflare Email Sending.
 */
export function cloudflareEmailMailer(
  options: { accountId: string; apiToken: string; fetchFn?: typeof globalThis.fetch },
): Mailer {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/email/sending/send`;
  return {
    async send(mail, signal) {
      const replyTo = mail.replyTo?.length ? parseEmailAddress(mail.replyTo[0]!) : undefined;
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: parseEmailAddress(mail.from),
          to: mail.to.length === 1 ? mail.to[0] : mail.to,
          ...(mail.cc?.length ? { cc: mail.cc } : {}),
          ...(replyTo ? { reply_to: replyTo } : {}),
          subject: mail.subject,
          text: mail.text,
          ...(mail.html ? { html: mail.html } : {}),
          ...(mail.headers && Object.keys(mail.headers).length ? { headers: mail.headers } : {}),
        }),
        signal,
      });
      const bodyText = await response.text().catch(() => "");
      if (!response.ok) {
        throw new Error(`Cloudflare Email Sending HTTP ${response.status}: ${bodyText.slice(0, 200)}`);
      }
      if (bodyText) {
        try {
          const parsed = JSON.parse(bodyText) as { success?: boolean; errors?: Array<{ message?: string }> };
          if (parsed.success === false) {
            const detail = parsed.errors?.map(e => e.message).filter(Boolean).join("; ") || bodyText.slice(0, 200);
            throw new Error(`Cloudflare Email Sending failed: ${detail}`);
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("Cloudflare Email Sending failed:")) throw err;
        }
      }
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

/**
 * The node's mailer and sender from its environment (src/app/main.ts; README, "Run locally"). MAIL=log: logged, from
 * ISSUE_REPORT_FROM or camel-bots@mail.camelai.com. Otherwise Cloudflare Email Sending when CF_EMAIL_SENDING=true (or
 * CF_EMAIL_API_TOKEN is set), else SES from ISSUE_REPORT_FROM in SES_CONFIGURATION_SET when that is set. Neither: no
 * email (what would be sent is stored only).
 */
export function mailFromEnv(
  env: Record<string, string | undefined>,
  client?: SESv2Client,
  fetchFn?: typeof globalThis.fetch,
): { from: string; mailer: Mailer } | undefined {
  if (env.MAIL === "log") return { from: env.ISSUE_REPORT_FROM || "camel-bots@mail.camelai.com", mailer: logMailer() };
  if (!env.ISSUE_REPORT_FROM) return undefined;
  const cfEmailEnabled = env.CF_EMAIL_SENDING === "true" || Boolean(env.CF_EMAIL_API_TOKEN?.trim());
  if (cfEmailEnabled) {
    const accountId = env.CF_EMAIL_ACCOUNT_ID?.trim() || env.CF_ANALYTICS_ACCOUNT_ID?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim();
    const apiToken = env.CF_EMAIL_API_TOKEN?.trim() || env.CF_ANALYTICS_API_TOKEN?.trim();
    if (accountId && apiToken) {
      return { from: env.ISSUE_REPORT_FROM, mailer: cloudflareEmailMailer({ accountId, apiToken, fetchFn }) };
    }
  }
  const configurationSet = env.SES_CONFIGURATION_SET?.trim();
  return { from: env.ISSUE_REPORT_FROM, mailer: sesMailer(client, configurationSet ? { configurationSet } : {}) };
}

/** The sender as people see it: `camel bots <address>` (an address that has a name already keeps it). */
export const camelBotsFrom = (address: string) => address.includes("<") ? address : `camel bots <${address}>`;
