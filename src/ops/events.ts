/// <reference lib="es2024.string" />

import { hasTransferSchema } from "../app/transfer-schema.ts";
import type { Db } from "../db.ts";
import type { AnalyticsSink } from "../analytics/index.ts";
import { redactTokens } from "../discord/apps.ts";
import { DISCORD_INVALID_WINDOW_MIN, setDiscordPeers, takeDiscordResponses } from "../discord/invalid-requests.ts";
import { takeLimitHits } from "./limit-hits.ts";

/** Per-database optional ClickHouse dual-write sink registered by createNode(). */
const analyticsSinks = new WeakMap<object, AnalyticsSink>();

/** Register (or clear with null) the ClickHouse dual-write sink for opsEvent() calls on this Db pool. */
export function registerOpsAnalyticsSink(db: Db, sink: AnalyticsSink | null): void {
  if (sink) analyticsSinks.set(db, sink);
  else analyticsSinks.delete(db);
}

/**
 * Operational events (ops_events, migrations/035_ops.sql): what the operator API and the watcher read that was only a
 * log line before. Metadata only: never a message's text, a token or a secret. Recording never throws and never holds
 * up the caller; past PER_MINUTE events a minute on a node, the rest that minute are dropped (a storm of 5xx stays one
 * line in the logs, not thousands of rows).
 */
export type OpsEventKind =
  | "public_add"
  | "app_dm_limited"
  | "paywall_shown" | "paywall_buy" | "paywall_invite"
  | "http_5xx" | "gateway_closed" | "gateway_stalled" | "gateway_fatal" | "node_started" | "drain" | "app_gateway"
  | "builder_send" | "builder_budget" | "builder_tool_error" | "builder_turn_error" | "bot_bound" | "ops_content_read" | "team_reply"
  | "ai_budget_set" | "builder_backfill" | "builder_spend_backfill" | "bot_insight" | "signin_failed" | "signin_completed"
  | "scan_login" | "scan_login_minted" | "scan_login_revoked" | "scan_account"
  // A sign-in with Discord that came back to another browser than it started in, held there until the person finishes
  // it (src/api/auth.ts Auth.signinHeld): who, and how it went.
  | "signin_held"
  // Who set a bot's per-server profile, and which fields (moderation's trail; never the text or images).
  | "bot_profile_set"
  // A page refused at check or save. Only its refusal code, component and optional prop, never its source or words.
  | "page_refused"
  // A bot's "Made with camelAI" line switched on or off by its owner (paid credits: src/app/made-with-off.ts): who, and which.
  | "bot_made_with_set"
  // The create flow's step a user with no bots yet reached (src/shared/create-flow-steps.ts): where sign-ups stop.
  | "create_flow_step"
  // After a sign-up (src/shared/app-start.ts): the web app started for someone signed in (once an account), it
  // couldn't start or a page failed, and Allow or Deny on the MCP consent page (the ChatGPT app connecting).
  | "app_booted" | "app_error" | "mcp_consent"
  // The MCP OAuth server's steps on a node in one hour, by step, client and outcome (src/api/oauth-counts.ts).
  | "mcp_oauth"
  // The post-deploy smoke's result (src/ops/smoke.ts), for its bot: the release, what failed and camelRun's words; or
  // skipped: SMOKE_BOT can't be smoked (deleted, unpublished, no agents), and why.
  | "smoke_ok" | "smoke_failed" | "smoke_skipped"
  // ctx.ai's calls on a node, a minute's counts (src/app/ai.ts AiCallStats): the watcher's ai_calls_failing.
  | "ai_calls"
  // A bot crossed a SQLite usage cap (observe-only, nothing is refused; src/storage/cap-observed.ts): the bot, the cap
  // (daily_write, daily_read, event_read), its limit and the value, once per bot, cap and UTC day.
  | "sqlite_cap_observed"
  // A node could not configure camelRun's end-user credits as it started (still trying), and its
  // success after (src/app/node.ts startCredits): the watcher's end_user_credits.
  | "end_user_credits_unconfigured" | "end_user_credits_configured"
  // A tracked CamelRun v2 run remained unreadable (`unknown`) or stuck `running` past the max retention age and was cleared by sweepV2Runs.
  | "v2_run_abandoned"
  // A voice call's cost could not be charged to its owner's credit (step debit) or its voice_sessions_ended row could
  // not be written (step record) as it ended (src/app/voice-v2/spend.ts): the bot, the session and the error's words.
  // `/ops/voice` lists them; before this they were a swallowed catch on the Workers deploy.
  | "voice_settlement_failed"
  // camelRun refused a bot's agent definition: the tenant has as many as it allows (src/app/agents.ts
  // DefinitionLimitError). The watcher's agent_definitions.
  | "agent_definition_limit"
  // The definitions sweep deleted what nothing used (POST /ops/definitions): how many.
  | "definitions_swept"
  // The team's repair of a bot's dropped database steps (POST /ops/repair/migrations, not a dry run): who, why, how it went.
  | "migrations_restored"
  // The team's audited source patch (POST /ops/repair/sources, not a dry run): who, why, version and files.
  | "sources_repaired"
  // The category graph's round (src/ops/prompt-categories.ts): prompts put in a node, and what that cost.
  | "prompt_categories_run"
  // camelRun refused a run for the tenant's busy agents at once (429 BUSY_AGENT_LIMIT): where (bot turn, preview, the
  // builder's DM). The watcher's camelrun_busy_refused.
  | "busy_agent_limit"
  // Someone agreed to the Terms and Privacy Policy (src/shared/legal.ts): the version, and where (sign-in, the web
  // app's dialog, the MCP consent page). Once per person and version.
  | "terms_agreed"
  // The camelAI community card's A/B test (src/api/community-card.ts): each once per person, with their bucket (shown,
  // holdout) and the bot. A person's are written once each, so they need no limit of their own.
  | "community_card_eligible" | "community_card_shown" | "community_card_join_clicked" | "community_card_dismissed"
  // A self-healing attempt began, and how it ended (src/ops/healer.ts): verified, or failed with its state and reason.
  | "heal_attempted" | "heal_verified" | "heal_failed" | "heal_prompted" | "heal_published" | "heal_declined"
  // Announcements above the chat's message box (src/api/announcements.ts): each once per person and announcement, with
  // its id. Written once each, so they need no limit of their own.
  | "announcement_shown" | "announcement_tried" | "announcement_dismissed"
  // First real users (src/api/first-users.ts): a bot's first go-live (with its owner's arm), and its hello offered (where),
  // shown, posted, refused (what its role lacked), copied or dismissed. Each once per bot, but a refusal.
  | "bot_went_live" | "hello_offered" | "hello_shown" | "hello_posted" | "hello_refused" | "hello_copied" | "hello_dismissed"
  // Its notices (src/ops/first-user-notices.ts): its first user besides its owner found, the day-3 follow-up and the
  // first-user notice sent (by dm or email), and what the owner clicked on one. Each once per bot.
  | "bot_first_other_user" | "follow_up_sent" | "first_user_sent" | "tip_answered"
  // The win-back to someone who connected an MCP app and left, once their first bot was built (MCP_WIN_BACK=on).
  | "win_back_sent" | "schedule_paused" | "schedule_resumed"
  // Repeating schedules' times that were due but never claimed, passed over as a late claim moved each to its next time
  // (src/app/schedules.ts nextTick): the count, how many schedules, a sample with how late each claim was. None while the
  // claimers keep up; a count is lag of more than a period. Per claim loop (the Workers cron or a claim job), or per claim on Node.
  | "schedule_ticks_skipped"
  // event_inbox rows the Workers cron gave up on (cloudflare-worker/src/worker-node.ts, step 4b): pending past 14 minutes
  // or 20 attempts (matching Node's Inbox), closed with `dropped` set so the watcher's inbox_dropped sees them: the count,
  // by kind and reason, and a sample of keys. Lost work; none while dispatch never throws.
  | "inbox_abandoned"
  // The team's repair of dropped alarms (POST /ops/repair/alarms, not a dry run; src/app/alarm-repair.ts): who, why, how
  // many put back, skipped and refused. Each alarm put back is its own `alarm_repaired` row.
  | "alarms_repaired"
  // Paid credits (src/app/purchases.ts): CREDIT_SKUS names an id Discord doesn't list with its product's type, so that
  // product's purchases are held (which, and what Discord said); a purchase event given up after failing its every try.
  | "credit_skus_wrong" | "purchase_event_abandoned" | "stripe_reconcile_failed" | "stripe_event_abandoned" | "stripe_dispute_clawback"
  | "stripe_plan_canceled" // A refund or dispute stopped future plan payments.
  | "stripe_partial_refund" // Part of a payment and its credits were returned.
  | "stripe_dispute_closed" // The dispute result and the credits and debt restored.
  | "stripe_paid_inactive_refunded" // We sent an automatic refund or found no Stripe payment to return.
  | "stripe_invoice_no_credits" // A paid invoice granted no credits.
  | "stripe_payment_failed" // A plan payment failed, with its retry status.
  | "stripe_action_failed" // Stripe refused a cancellation or reported a failed automatic refund.
  | "stripe_event_waiting" // A webhook has waited a day for its payment or grant.
  | "stripe_inquiry" // Stripe opened or closed an inquiry about a charge.
  | "plan_both_providers" // Discord recorded a plan for someone with a live Stripe plan.
  | "referral_refused" | "reward_blocked" | "reward_unblocked"
  | "creator_approved" | "creator_declined" | "creator_removed" | "creator_extended"
  // The plan-lots migration applied (2026-11-03, since removed): who, and how many months marked or failed.
  | "plan_lots_applied"
  // The team read a bot's code (src/ops/bot-code.ts): who, how, which version and path; never the content.
  | "ops_code_read"
  // camelRun refused a voice call for a bot (src/app/voice.ts): its status and code, for the paying_person_limited check.
  | "voice_session_refused"
  // The limits people hit on a node, a minute's counts by limit and bot or owner (src/ops/limit-hits.ts): the digest's "Limits yesterday".
  | "limit_hits"
  // Discord's answers that count as invalid requests on a node, a minute's counts with its AZ (src/discord/invalid-requests.ts):
  // the watcher's discord_invalid_requests.
  | "discord_invalid_requests";

/**
 * Every kind's events a minute on a node. The kinds with their own limits (KIND_PER_MINUTE) together leave room
 * for a 5xx, a smoke test's result or a gateway's trouble.
 */
export const PER_MINUTE = 300;
export const OPS_EVENTS_RETENTION_DAYS = 14;
/** An error's text in a detail: its first characters, tokens redacted. */
export const ERROR_CHARS = 300;

let minute = 0;
let count = 0;

/**
 * Sign-in failures' own limit a minute on a node, within PER_MINUTE. Anyone can cause one (GET /auth/discord/callback
 * needs no session), so past it they're dropped before they count toward PER_MINUTE: a flood of them can't crowd the
 * other kinds (a 5xx, a builder message) out of the minute. Each failure's log line is still written (Auth.signinFailed).
 */
export const SIGNIN_FAILED_PER_MINUTE = 30;
/**
 * The create flow's steps' own limit a minute on a node: any signed-in user can send them (POST /api/me/create-flow),
 * so a page sending them in a loop can't crowd out the other kinds. About 25 people sign up a day.
 */
export const CREATE_FLOW_STEP_PER_MINUTE = 30;
/**
 * The web app's errors' own limit a minute on a node: anyone can send one (POST /api/app-error needs no session). One
 * client gets APP_ERROR_PER_CLIENT of them a minute before a 429 (src/api/client-limit.ts).
 */
export const APP_ERROR_PER_MINUTE = 30;
export const APP_ERROR_PER_CLIENT = 10;
/** The MCP consent page's Allow and Deny: a signed-in form, but one anyone with an account can post again and again. */
export const MCP_CONSENT_PER_MINUTE = 30;
/** The paywall's events, each kind's own limit: any signed-in user can send them (POST /api/me/paywall). */
export const PAYWALL_PER_MINUTE = 10;
/** The kinds with a limit of their own, and each one's count this minute. */
const KIND_PER_MINUTE: Partial<Record<OpsEventKind, number>> = {
  signin_failed: SIGNIN_FAILED_PER_MINUTE, create_flow_step: CREATE_FLOW_STEP_PER_MINUTE, app_error: APP_ERROR_PER_MINUTE,
  mcp_consent: MCP_CONSENT_PER_MINUTE,
  page_refused: 60, // A builder looping on checks must leave room for other kinds.
  paywall_shown: PAYWALL_PER_MINUTE, paywall_buy: PAYWALL_PER_MINUTE, paywall_invite: PAYWALL_PER_MINUTE,
};
const kindCount = new Map<OpsEventKind, number>();
/**
 * Kinds outside PER_MINUTE: a node writes one an hour at most, holding counts it has already let go of, so a flood of
 * other kinds at that minute mustn't drop it; the record of the team reading a bot's code, which only the team can
 * cause; and a node's limit hits, one event a minute at most, for the same reason as the first.
 */
const UNLIMITED = new Set<OpsEventKind>(["mcp_oauth", "ops_code_read", "limit_hits", "discord_invalid_requests"]);

/** camelRun refused a run because the tenant has as many agents busy as it allows (429 BUSY_AGENT_LIMIT). */
export const busyAgentLimit = (error: unknown) => (error as { code?: string }).code === "BUSY_AGENT_LIMIT";

// Hide private editor invites and inbound webhook tokens in ops and support text.
export const redactOpsTokens = (text: string) => redactTokens(text)
  .replace(/(\/(?:join|api\/bot-invites)\/)[\w-]{43}(?![\w-])/g, "$1[invite removed]")
  .replace(/(\/hooks\/[^/\s]+\/[^/\s]+\/)[\w-]{43}(?![\w-])/g, "$1[webhook token removed]");

const graphemes = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;

/** Keep whole graphemes within a UTF-16 limit. */
export function cutText(text: string, chars: number): string {
  text = text.toWellFormed();
  if (text.length <= chars) return text;
  if (chars <= 0) return "";
  if (!graphemes) {
    const cut = text.slice(0, chars);
    return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
  }
  // Look past the cut to find the grapheme containing the first omitted unit.
  const segments = graphemes.segment(text.slice(0, chars + 16));
  return text.slice(0, segments.containing(chars)!.index);
}

export function clip(error: unknown, chars = ERROR_CHARS): string {
  const text = redactOpsTokens(String(error instanceof Error ? error.message : error).replace(/\s+/g, " ").trim());
  const cut = cutText(text, chars);
  return text.length > chars ? `${cut}…` : cut;
}

/** What else looks like a secret in text, past Discord tokens: what `redactSecrets` removes. */
const URL_CREDENTIALS_IN_TEXT: [RegExp, string] = [/(\/\/)[^\s/:@]+:[^\s/@]+@/g, "$1[credentials removed]@"];
const EMAIL_IN_TEXT: [RegExp, string] = [/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}/g, "[email removed]"];
const SECRETS_IN_TEXT: Array<[RegExp, string | ((match: string, ...groups: string[]) => string)]> = [
  [/\b(Bearer|Basic|Bot)\s+[\w.~+/=-]{8,}/gi, "$1 [removed]"],
  [/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]*/g, "[token removed]"],
  [/\b(?:sk|pk|rk)[-_](?:live_|test_|ant-|proj-)?[\w-]{16,}/g, "[key removed]"],
  [/\b(?:gh[pousr]_|github_pat_|xox[abposr]-|AKIA|ASIA|AIza|cb[a-z]_)[\w-]{12,}/g, "[key removed]"],
  [/\b(token|secret|password|passwd|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',;&]{6,}/gi, (_, name, separator) => `${name}${separator}[removed]`],
  // A link's or a path's query (an OAuth code or state, an idea's id, a page's search): its address stays.
  [/(\bhttps?:\/\/[^\s?#"'<>]+|(?<![\w/.])\/[\w./%~-]*)\?(?!\[query removed\])[^\s#"'<>]+/gi, "$1?[query removed]"],
];

/**
 * Text with what could be a secret or a person removed: Discord tokens (`redactTokens`), credentials in URLs,
 * emails (unless `keepEmails`), bearer and API keys, JWTs, `token=...`-style values and links' queries. For text bound
 * for the team's tools (src/ops/mcp.ts), which a scheduled agent reads too.
 */
export function redactSecrets(text: string, options?: { keepEmails?: boolean }): string {
  const patterns = options?.keepEmails ? [URL_CREDENTIALS_IN_TEXT, ...SECRETS_IN_TEXT] : [URL_CREDENTIALS_IN_TEXT, EMAIL_IN_TEXT, ...SECRETS_IN_TEXT];
  return patterns.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement as string), redactOpsTokens(text));
}

/**
 * `clip` for the team's tools: secrets removed (`redactSecrets`) before the final cut, so none is left half cut.
 * The patterns read only the first `chars` and 512 more, which keeps them quick on a long stack.
 */
export function scrub(value: unknown, chars = ERROR_CHARS): string {
  const text = cutText(String(value instanceof Error ? value.message : value), chars + 512);
  return clip(redactSecrets(text.replace(/\s+/g, " ")), chars);
}

/** Safe JSON for Postgres jsonb: strips NUL escapes (\u0000) and replaces lone surrogates with U+FFFD. */
function safeOpsJsonb(detail: Record<string, unknown>): string {
  return JSON.stringify(detail)
    .replace(/(?<!\\)((?:\\\\)*)\\u0000/g, "$1")
    .replace(/(?<!\\)((?:\\\\)*)\\ud[89a-f][0-9a-f]{2}/gi, "$1\\ufffd");
}

/** Write a required audit event on the caller's transaction, propagating any failure. */
export async function writeOpsEvent(sql: Pick<Db, "query">, kind: OpsEventKind, subject: string | null,
  detail: Record<string, unknown> | null, node: string | null): Promise<void> {
  await sql.query("insert into ops_events (kind, subject, detail, node) values ($1, $2, $3, $4)",
    [kind, subject === null ? null : subject.replaceAll("\0", ""), detail && safeOpsJsonb(detail), node]);
}

/** Record one event; returns once written (or dropped), and never throws. */
export function opsEvent(db: Db, kind: OpsEventKind, subject: string | null, detail: Record<string, unknown> | null = null, node: string | null = null): Promise<void> {
  const now = Math.floor(Date.now() / 60_000);
  if (now !== minute) { minute = now; count = 0; kindCount.clear(); }
  const own = KIND_PER_MINUTE[kind];
  if (own !== undefined) {
    const counted = (kindCount.get(kind) ?? 0) + 1;
    kindCount.set(kind, counted);
    if (counted > own) return Promise.resolve();
  }
  if (!UNLIMITED.has(kind) && ++count > PER_MINUTE) return Promise.resolve();
  const failed = (error: unknown) => console.error(JSON.stringify({ type: "ops_event_failed", kind, error: (error as Error).message }));
  try {
    const cleanSubject = subject === null ? null : subject.replaceAll("\0", "");
    const cleanDetail = detail && safeOpsJsonb(detail);
    return db.query<{ id?: string | number; at?: Date }>("insert into ops_events (kind, subject, detail, node) values ($1, $2, $3, $4) returning id, at", [kind, cleanSubject, cleanDetail, node])
      .then(result => {
        const sink = analyticsSinks.get(db);
        if (sink) {
          const row = result?.rows?.[0];
          sink.recordOpsEvent({
            id: row?.id ?? 0,
            kind,
            subject: cleanSubject,
            detail: cleanDetail ?? "",
            node,
            at: row?.at ?? new Date(),
          });
        }
      }, failed);
  } catch (error) {
    failed(error);
    return Promise.resolve();
  }
}

/** The hits since the last flush, as one event; none, none. Never throws, as opsEvent. */
export async function flushLimitHits(db: Db, node: string | null = null): Promise<void> {
  const hits = takeLimitHits();
  if (hits.length) await opsEvent(db, "limit_hits", null, { hits }, node);
}

// An old node can renew a one-hour row without updating stopped_at. Its newest stop event is the current one.
export const currentCamelPauseEvent = `select e.id from app_dm_stops s join ops_events e on e.subject = s.app and e.at >= s.stopped_at
  where s.app = 'camel' and e.kind = 'app_dms_stopped' order by e.id desc limit 1`;

export async function pruneOpsEvents(db: Db): Promise<void> {
  await db.query(`delete from ops_events e where at < now() - interval '${OPS_EVENTS_RETENTION_DAYS} days'
    and not (e.id in (${currentCamelPauseEvent}) and detail->>'alert' is distinct from 'sent')`);
  await db.query(`delete from cap_observed_days where day < current_date - ${OPS_EVENTS_RETENTION_DAYS}`);
}

/**
 * This node's answers from Discord since the last flush: a log line every minute, so a quiet node shows as zero, and an
 * ops event when any counted as invalid, or the guard held any request back. Then what the other nodes on its address
 * (its AZ) wrote in the window, for the guard (invalid-requests.ts). Never throws, as opsEvent.
 */
export async function flushDiscordRequests(db: Db, node: string | null = null, az: string | null = null): Promise<void> {
  const counts = takeDiscordResponses();
  console.log(JSON.stringify({ type: "discord_invalid_requests", node, az, ...counts }));
  if (counts.invalid || counts.held || counts.botHeld || counts.repeated) await opsEvent(db, "discord_invalid_requests", null, { az, ...counts }, node);
  if (!az || !node) return;
  try {
    const { rows } = await db.query<{ n: number }>(`
      select coalesce(sum((detail->>'invalid')::int), 0)::int as n from ops_events
      where kind = 'discord_invalid_requests' and at > now() - make_interval(mins => $1) and detail->>'az' = $2 and node is distinct from $3`,
      [DISCORD_INVALID_WINDOW_MIN, az, node]);
    setDiscordPeers(Number(rows[0]?.n ?? 0));
  } catch (error) {
    console.error(JSON.stringify({ type: "discord_peers_failed", error: (error as Error).message }));
  }
}

/**
 * How long a bot's logs are kept (bot_logs: what its code logged, message text included), besides the newest 1,000 a
 * bot (Dispatcher.record): docs/operations/data-handling.md.
 */
export const BOT_LOGS_RETENTION_DAYS = 7;

export async function pruneBotLogs(db: Db): Promise<void> {
  await db.query(`delete from bot_logs where at < now() - interval '${BOT_LOGS_RETENTION_DAYS} days'`);
}

/**
 * What a bot event (bot_events `e`) was, for the usage figures: the one definition the operator API, the team's tools
 * and dashboard page, and the watcher's digest read. Each event is one of:
 *  - 'failed': its handler failed, whatever the event was. Failures are counted apart (failed_7d, the charts' red),
 *    never as use nor as chatter.
 *  - 'used': a command, or a button, menu or form (interaction): a person chose to use the bot. Any other event in
 *    which the bot did something people see in Discord (bot_events.acted: it replied, posted, reacted, moderated, or
 *    started an agent turn).
 *  - 'quiet': a message, reaction, member join or leave, or schedule (or a kind not named here) in which the bot did
 *    nothing people see but did work (bot_events.worked: saved rows in its database, called an outside service, used
 *    AI, set or cancelled a schedule): an XP counter, a logger. Use: every usage figure counts used and quiet together
 *    (`in ('used', 'quiet')`), and the tools say quiet apart (quiet_7d, the hours' and days' `quiet`). But people
 *    reached are the ones who saw the bot do something ('used' alone): an XP bot doesn't reach everyone who chats.
 *  - 'ai': an agent turn's end (agent) or a call of the bot's tools by its agent (tool): the bot's AI at work on what
 *    an event that counted already asked (the command, or the message that started the turn, acted), so one question
 *    counts once. Its own layer on the chart, in no usage figure.
 *  - 'heard': one of those the bot ran on and did nothing for, visible or not: how chatty its servers are, which no
 *    usage figure counts. One recorded before worked was (migrations/065) but after acted is heard unless it acted.
 *  - 'untracked': one of those from before acted was recorded (migrations/063): in no figure, and said apart
 *    (untracked_7d). They age out of the 7-day windows a week after the release that records it; nothing guesses what
 *    they did.
 */
export const USAGE_SQL = (e: string) => `(case when not ${e}.ok then 'failed'
  when ${e}.kind in ('agent', 'tool') then 'ai'
  when ${e}.kind in ('command', 'interaction') or ${e}.acted then 'used'
  when not ${e}.acted and ${e}.worked then 'quiet'
  when ${e}.acted is null then 'untracked' else 'heard' end)`;

/**
 * How long a bot event keeps who it was for (bot_events.user_id, user_name: a Discord member's id and name). After it,
 * the row stays for the usage figures without them (docs/operations/data-handling.md); people_reached is null for
 * days older than this (Q.daily).
 */
export const MEMBER_RETENTION_DAYS = 30;
/** Rows a statement clears: short statements, each its own transaction, so inserts are never held up for long. */
export const MEMBER_FORGET_BATCH = 5_000;
/**
 * How far past the 30 days a run looks: the job runs daily, so a week covers a watcher down for days. Older rows are
 * not looked at again; after a longer outage, run it once with a bigger `lookbackDays`.
 */
export const MEMBER_FORGET_LOOKBACK_DAYS = 7;

/**
 * Clear user_id and user_name on bot events that turned MEMBER_RETENTION_DAYS old in the last `lookbackDays`,
 * MEMBER_FORGET_BATCH rows at a time until none are left (or `maxBatches`: the rest wait for the next run). Each
 * statement walks bot_events_at (migrations/035) forward from where the last one stopped, so a run reads its window
 * once and needs no index of its own (building one would hold up event writes). Idempotent: a cleared row matches no
 * statement again. Returns the rows cleared.
 */
export async function forgetEventMembers(db: Db, options: { batch?: number; maxBatches?: number; lookbackDays?: number } = {}): Promise<number> {
  const batch = options.batch ?? MEMBER_FORGET_BATCH;
  const maxBatches = options.maxBatches ?? 200;
  const lookbackDays = options.lookbackDays ?? MEMBER_FORGET_LOOKBACK_DAYS;
  const { rows: [range] } = await db.query<{ cutoff: Date; from: Date }>(`
    select now() - interval '${MEMBER_RETENTION_DAYS} days' as cutoff, now() - make_interval(days => ${MEMBER_RETENTION_DAYS} + $1::int) as from`, [lookbackDays]);
  await db.query("delete from bot_choosers where last_at < $1", [range.cutoff]);
  const transfers = await hasTransferSchema(db);
  let from = range.from;
  let cleared = 0;
  for (let round = 0; round < maxBatches; round++) {
    // Found on bot_events_at, then cleared by primary key: one statement joining the two plans a scan of the table.
    const { rows } = await db.query<{ id: string; at: Date }>(`
      select id, at from bot_events where at >= $1 and at < $2 and (user_id is not null or user_name is not null)
      order by at limit $3`, [from, range.cutoff, batch]);
    if (rows.length) {
      // Keep the earliest use for reward deduplication before erasing the member id, in the same statement.
      const { rowCount } = await db.query(`${transfers ? `with remembered as (
        insert into reward_past_people(bot, person, first_at)
        select e.bot, sha256(convert_to('reward-bot-person:' || e.bot || ':' || e.user_id, 'UTF8')), min(e.at)
        from bot_events e join app_bots b using (bot) where e.id = any($1::bigint[])
          and e.user_id is not null and e.user_chose and ${USAGE_SQL("e")} = 'used' group by 1, 2
        on conflict (bot, person) do update set first_at = excluded.first_at
        where excluded.first_at < reward_past_people.first_at)` : ""}
        update bot_events set user_id = null, user_name = null where id = any($1::bigint[])`, [rows.map(row => row.id)]);
      cleared += rowCount ?? 0;
    }
    if (rows.length < batch) break;
    from = new Date(Math.max(...rows.map(row => row.at.getTime())));
  }
  return cleared;
}

/** A request path as a route: ids and numbers become `:id`, so 5xx group by route. */
export function routeOf(path: string): string {
  if (path.startsWith("/hooks/")) return "/hooks/:bot/:name/:token";
  return path.split("?")[0].split("/").map(part =>
    /^\d+$/.test(part) || /^[A-Za-z0-9_-]{16,}$/.test(part) || /^b[0-9a-f]{8,}$/.test(part) ? ":id" : part).join("/").slice(0, 120);
}
