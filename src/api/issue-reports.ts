import { createHash, randomBytes } from "node:crypto";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { transaction, type Db } from "../db.ts";
import { redactTokens } from "../discord/apps.ts";

/**
 * Bug reports and feedback about camel-bots itself, which camel-builder sends for its person (report_issue,
 * src/api/builder.ts). Each is stored first (issue_reports), then emailed to the team (ISSUE_REPORT_TO) through a
 * Mailer: the email never holds up or fails the call. One that fails is logged (`issue_report_email_failed`) and tried
 * again once a while later, and with the next report (EMAIL_ATTEMPTS in all). Without a mailer, reports are stored only.
 *
 * What a report carries beyond what the agent wrote is attached here, never taken from the call's arguments: the user,
 * the bot (when the agent named one of theirs), the agent, the release and node, and the turn's recent tool calls.
 */

/** Reports a user may send per RATE_WINDOW. */
export const REPORTS_PER_HOUR = 10;
const RATE_WINDOW = "1 hour";
export const MAX_SUMMARY = 200;
export const MAX_DETAILS = 4_000;
/** Tries at an email: the first, one later (retryMs), and one with a later report. */
const EMAIL_ATTEMPTS = 3;
/** How long a node holds an email it is sending: no other sends it meanwhile. */
const EMAIL_CLAIM = "2 minutes";
const EMAIL_TIMEOUT_MS = 15_000;
/** The turn's tool calls a report keeps, the latest, and the characters of each one's error. */
const RECENT_TOOLS = 10;
const ERROR_LENGTH = 300;

export interface OutgoingMail { to: string[]; from: string; subject: string; text: string; headers?: Record<string, string> }
export interface Mailer { send(mail: OutgoingMail, signal: AbortSignal): Promise<void> }

/** Amazon SES (v2), with the task's AWS credentials and AWS_REGION: `from` must be an address its identity verifies. */
export function sesMailer(client = new SESv2Client({})): Mailer {
  return {
    async send(mail, signal) {
      await client.send(new SendEmailCommand({
        FromEmailAddress: mail.from,
        Destination: { ToAddresses: mail.to },
        Content: { Simple: {
          Subject: { Data: mail.subject, Charset: "UTF-8" }, Body: { Text: { Data: mail.text, Charset: "UTF-8" } },
          ...(mail.headers ? { Headers: Object.entries(mail.headers).map(([Name, Value]) => ({ Name, Value })) } : {}),
        } },
      }), { abortSignal: signal });
    },
  };
}

export interface IssueReportsConfig {
  db: Db;
  /** Where reports are emailed (ISSUE_REPORT_TO, comma separated), from whom (ISSUE_REPORT_FROM), and how. */
  to?: string;
  from?: string;
  mailer?: Mailer;
  /** The running release: package version and git sha (null when unknown). */
  release?: { version: string; sha: string | null };
  node?: string;
  /** How long after a failed email it is tried again (once). */
  retryMs?: number;
}

/** A tool call of the turn, as a report keeps it: its name, and its error if it failed. */
export interface RecentTool { tool: string; error?: string }

export interface ReportInput {
  owner: string;
  agent: string;
  /** The call's idempotency key, when camelRun gave one: the call made again finds its report. */
  key?: string;
  kind: "bug" | "feedback";
  summary: string;
  details?: string;
  bot?: { id: string; name: string } | null;
  recentTools?: RecentTool[] | null;
}

export class IssueReports {
  private readonly config: IssueReportsConfig;
  private readonly to: string[];
  private retry?: NodeJS.Timeout;
  /** The emails being sent now (tests wait for them). */
  private sending = Promise.resolve();

  constructor(config: IssueReportsConfig) {
    this.config = config;
    this.to = (config.to ?? "").split(",").map(address => address.trim()).filter(Boolean);
  }

  /** Whether reports are emailed, or only stored. */
  get emailing(): boolean {
    return Boolean(this.config.mailer && this.config.from && this.to.length);
  }

  /**
   * Store a report (or find the one this call made already), then start its email. Refused past REPORTS_PER_HOUR in
   * the last hour, with a message the agent passes on.
   */
  async report(input: ReportInput): Promise<{ id: string; emailed: boolean }> {
    // A bot token pasted in the chat never reaches the report or its email.
    const summary = redactTokens(input.summary.replace(/\s+/g, " ").trim());
    if (!summary) throw new Error("summary: say in a sentence what went wrong, or what the feedback is");
    if (summary.length > MAX_SUMMARY) throw new Error(`summary: at most ${MAX_SUMMARY} characters; put the rest in details`);
    const details = redactTokens(input.details?.trim() ?? "") || null;
    if (details && details.length > MAX_DETAILS) throw new Error(`details: at most ${MAX_DETAILS} characters`);
    const id = input.key
      ? createHash("sha256").update(`${input.agent}:${input.key}`).digest("base64url").slice(0, 16)
      : randomBytes(12).toString("base64url");
    const { db, release, node } = this.config;
    await transaction(db, async sql => {
      // One at a time per user, so the count holds until the insert.
      await sql.query("select pg_advisory_xact_lock(hashtext('issue-reports:' || coalesce(current_schema(), '')), hashtext($1))", [input.owner]);
      const { rows: [known] } = await sql.query("select owner from issue_reports where id = $1", [id]);
      if (known) {
        if (known.owner !== input.owner) throw new Error("This call's key is another call's");
        return;
      }
      const { rows: [{ count }] } = await sql.query<{ count: number }>(
        `select count(*)::int as count from issue_reports where owner = $1 and created_at > now() - interval '${RATE_WINDOW}'`, [input.owner]);
      if (count >= REPORTS_PER_HOUR) {
        throw new Error(`Not sent: this person has sent ${REPORTS_PER_HOUR} reports in the last hour, the most there can be. Tell them it can be sent again in a while, or they can write to the camel-bots team directly.`);
      }
      const { rows: [user] } = await sql.query("select id, name from users where id = $1", [input.owner]);
      const context = {
        user: { id: input.owner, name: user?.name ?? null, email: null },
        bot: input.bot ?? null,
        agent: input.agent,
        release: release ?? null,
        node: node ?? null,
        recentTools: input.recentTools ?? null,
      };
      await sql.query("insert into issue_reports (id, owner, kind, summary, details, context) values ($1, $2, $3, $4, $5, $6)",
        [id, input.owner, input.kind, summary, details, redactTokens(JSON.stringify(context))]);
    });
    if (this.emailing) this.deliver();
    return { id, emailed: this.emailing };
  }

  /** Send what is unsent, in the background; never throws. */
  deliver(): Promise<void> {
    return this.sending = this.sending.then(() => this.sendPending()).catch(error =>
      console.error(JSON.stringify({ type: "issue_report_email_failed", error: (error as Error).message })));
  }

  /** The emails started so far, finished. */
  settled(): Promise<void> {
    return this.sending;
  }

  close() {
    clearTimeout(this.retry);
  }

  private async sendPending() {
    const { db, mailer, from } = this.config;
    if (!mailer || !from || !this.to.length) return;
    // Claimed, so two nodes don't send the same one; each claim is a try.
    const { rows } = await db.query(`
      update issue_reports set email_attempts = email_attempts + 1, email_claimed_until = now() + interval '${EMAIL_CLAIM}'
      where id in (
        select id from issue_reports
        where emailed_at is null and email_attempts < ${EMAIL_ATTEMPTS} and (email_claimed_until is null or email_claimed_until < now())
        order by created_at limit 10 for update skip locked)
      returning id, kind, summary, details, context, created_at, email_attempts`);
    let retry = false;
    for (const row of rows) {
      try {
        await mailer.send({ to: this.to, from, ...reportEmail(row) }, AbortSignal.timeout(EMAIL_TIMEOUT_MS));
        await db.query("update issue_reports set emailed_at = now(), email_claimed_until = null, email_error = null where id = $1", [row.id]);
      } catch (error) {
        retry ||= row.email_attempts === 1;
        const message = (error as Error).message.slice(0, 500);
        console.error(JSON.stringify({ type: "issue_report_email_failed", report: row.id, attempt: row.email_attempts, error: message }));
        await db.query("update issue_reports set email_claimed_until = null, email_error = $2 where id = $1", [row.id, message]);
      }
    }
    // A first failure is tried once more a while later; the next report tries too.
    if (retry && !this.retry) {
      this.retry = setTimeout(() => { this.retry = undefined; void this.deliver(); }, this.config.retryMs ?? 300_000);
      this.retry.unref();
    }
  }
}

/** A report's email: `[camel-bots bug] <summary>`, and every field in plain text. */
export function reportEmail(row: { id: string; kind: string; summary: string; details: string | null; context: any; created_at: Date }) {
  const { user, bot, agent, release, node, recentTools } = row.context;
  const oneLine = row.summary.replace(/[\r\n]+/g, " ");
  const lines = [
    `${row.kind === "bug" ? "Bug report" : "Feedback"} ${row.id}, ${row.created_at.toISOString()}`,
    "",
    `Summary: ${oneLine}`,
    `User: ${user.name ?? "(unknown name)"} (Discord id ${user.id})`,
    `Email: ${user.email ?? "not known (Discord sign-in asks only for identify and guilds)"}`,
    `Bot: ${bot ? `${bot.name} (${bot.id})` : "none named"}`,
    `Agent: ${agent}`,
    `camel-bots: ${release ? `${release.version}, ${release.sha ?? "sha unknown"}` : "unknown"}${node ? ` on ${node}` : ""}`,
    "",
    "Details:",
    row.details ?? "(none)",
    "",
    "Recent tool calls this turn (oldest first):",
    ...(recentTools === null ? ["(couldn't be read)"] : recentTools.length ? recentTools.map((call: RecentTool) => `- ${call.tool}: ${call.error ? `error: ${call.error}` : "ok"}`) : ["(none)"]),
    "",
    `Reply to them in their camel-builder chat (no AI runs): scripts/ops.ts reply ${row.id} "<text>"`,
  ];
  return { subject: `[camel-bots ${row.kind}] ${oneLine}`, text: `${lines.join("\n")}\n` };
}

/**
 * The tool calls of the agent's latest turn, from a page of its history (camelRun's GET /v1/agents/:id/history): the
 * results since its last user message, the latest RECENT_TOOLS, each one's error clipped.
 */
export function recentTools(page: { entries?: { message: any }[] }): RecentTool[] {
  const messages = (page.entries ?? []).map(entry => entry.message);
  const start = messages.findLastIndex(message => message?.role === "user");
  return messages.slice(start + 1)
    .filter(message => message?.role === "toolResult" && typeof message.toolName === "string")
    .slice(-RECENT_TOOLS)
    .map(message => {
      if (!message.isError) return { tool: message.toolName };
      const text = (Array.isArray(message.content) ? message.content : []).filter((part: any) => part?.type === "text").map((part: any) => part.text).join(" ").trim();
      return { tool: message.toolName, error: text.length > ERROR_LENGTH ? `${text.slice(0, ERROR_LENGTH)}…` : text || "(no message)" };
    });
}
