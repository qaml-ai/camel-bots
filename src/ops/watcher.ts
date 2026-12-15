import { activeDmStops } from "../discord/dm-stops.ts";
import { sendDmPauseAlert } from "./dm-pause-email.ts";
import { STORAGE_TOTALS_SQL } from "./storage-totals.ts";
import type { Db } from "../db.ts";
import { monthTotal, type CamelRun, type UsageDay } from "../app/camelrun.ts";
import type { Mailer } from "../api/issue-reports.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import { providerRefusal } from "../app/refusal.ts";
import { clip, forgetEventMembers, opsEvent, pruneBotLogs, pruneOpsEvents } from "./events.ts";
import { pruneBotChanges } from "../api/bot-changes.ts";
import { rollUpBots } from "./activity.ts";
import { pruneHealAttempts, prunePayloads } from "./heal.ts";
import { pruneFetchHosts } from "./fetch-hosts.ts";
import { failureSignature } from "./failure-signature.ts";
import { forgetCreateRunServers } from "../discord/bio-test.ts";
import * as Q from "./queries.ts";
import { SERVERS_REFRESH_MS, type ServersRefreshed } from "./servers.ts";
import { refusedAtStart, type EndUserCredits } from "../app/credits.ts";
import { backfillUsage, captureBuilderSpend, creditBuilderSpent, saveUsage, usageMonthDays } from "./spend.ts";
import { captureCreditDays } from "./money.ts";
import type { RewardsSettings } from "../shared/rewards.ts";
import type { ReferralSettings } from "./referrals-report.ts";
import { CREATE_FLOW_STEPS } from "../shared/create-flow-steps.ts";
import { ADDRESS_INVALID_MAX, DISCORD_INVALID_LIMIT, DISCORD_INVALID_WINDOW_MIN, NODE_INVALID_MAX } from "../discord/invalid-requests.ts";
import { raisedText, safetyLimitsFrom, safetyLimitsRaised } from "../shared/safety-limits.ts";
import { AFTER_SIGNUP_COLUMNS, afterSignupDetail, afterSignupOf, stoppedAt } from "./after-signin.ts";
import { DEFAULT_LIMITS } from "../storage/index.ts";
import {
  readClickHouseBotFailures,
  readClickHouseBotsFailingWide,
  readClickHouseDigestEventCounts24h,
  readClickHouseMissingPermissions,
  readClickHouseOtherChannelActivity,
  readClickHouseSilentBotCandidates,
  readClickHouseWallCpuEvents,
  withClickHouseFallback,
} from "../analytics/index.ts";
import { prunePgBotEvents } from "./event-prune.ts";

/**
 * The watcher (docs/operations/observability.md, "Alerts"): every few minutes, on whichever node holds the
 * `ops:watcher` lease, run the checks below and keep what they find in ops_findings, each with its class. A platform
 * fault is emailed to the team as it opens (with a per-key cooldown), and on resolution if its opening was emailed;
 * an issue that goes on sends nothing more. Everything else is emailed only in the daily digest (DIGEST_HOUR UTC).
 */
export const WATCHER_ACTOR = "ops:watcher";

/**
 * What kind of problem a finding is, which decides who hears of it (docs/operations/observability.md, "Classes"):
 * - platform_fault: ours, and breaking now. Emailed as it opens.
 * - user_fault: a user's own code or own app; its owner is who can fix it (and is told by camel-builder or the notices).
 * - product_signal: how the product is used and where it rubs: the funnel, budgets, camel-builder's errors.
 * - quiet: probably nothing wrong, worth a look.
 * All but platform_fault are in the daily digest only.
 */
export type FindingClass = "platform_fault" | "user_fault" | "product_signal" | "quiet";
export const FINDING_CLASSES: readonly FindingClass[] = ["platform_fault", "user_fault", "product_signal", "quiet"];

/** Each check's class. A finding can say otherwise (Finding.class) when what it found decides it, as noted. */
export const CHECK_CLASS: Readonly<Record<string, FindingClass>> = Object.freeze({
  gateway: "platform_fault",
  gateway_missing: "platform_fault",
  smoke: "platform_fault",
  /** SMOKE_BOT can't be smoked (deleted, unpublished, no agents): deploys go ungated until it's changed. */
  smoke_skipped: "platform_fault",
  agent_turns: "platform_fault",
  /** A node can't configure camelRun's end-user credits (it serves, and keeps trying). */
  end_user_credits: "platform_fault",
  stripe_reconcile: "platform_fault",
  inbox_backlog: "platform_fault",
  inbox_retries: "platform_fault",
  inbox_dropped: "platform_fault",
  bot_overloaded: "product_signal",
  http_5xx: "platform_fault",
  /** Sign-in broken: ours (our client secret, our save) or Discord's, and nobody gets in. */
  signin_failures: "platform_fault",
  /** The only check that sees a sign-in broken before Discord's page: emailed once per quiet spell. */
  signups_quiet: "platform_fault",
  /** At 80% of the cap; at 50%, a product_signal. */
  camelrun_spend: "platform_fault",
  /** At 95% of the tenant's busy-agent limit; at 80%, a product_signal. */
  camelrun_busy: "platform_fault",
  /** camelRun refusing runs for the tenant's busy agents at once: bots', previews' and camel-builder's turns. */
  camelrun_busy_refused: "platform_fault",
  /** Someone who bought credits held back by a limit: emailed as it opens, once per person, signal and UTC day. */
  paying_person_limited: "platform_fault",
  /** A bot's database near its size cap (src/storage/workerd-store.ts): at the cap its writes fail. */
  bot_storage: "product_signal",
  /** Past a fifth of Discord's limit from one address: at the limit Discord restricts every bot sending from it. */
  camel_app_dm_ceiling: "platform_fault",
  app_dms_stopped: "user_fault",
  discord_invalid_requests: "platform_fault",
  /** Failures the runtime caused (reason `host`) are a platform_fault. */
  bot_failures: "user_fault",
  /** Many owners' bots failing at once: ours, whatever each bot's own finding says. */
  bots_failing_wide: "platform_fault",
  /** ctx.ai calls failing on our side or camelRun's, across bots. */
  ai_calls_failing: "platform_fault",
  app_status: "user_fault",
  app_gateway: "user_fault",
  app_loop: "user_fault",
  mass_moderation: "user_fault",
  /** On the shared camel app, a platform_fault: what it did was done as camel, which Discord holds the app to. */
  moderation_breaker: "user_fault",
  /** A bot whose owner raised its safety limits (src/shared/safety-limits.ts): listed for the team, never emailed or filed. */
  raised_safety_limits: "quiet",
  missing_permissions: "user_fault",
  hidden_channels: "user_fault",
  /** Bots' spoken answers slow across bots (speech end to first audio): the pipeline's, not one bot's. */
  voice_latency: "platform_fault",
  /** Calls camelRun ended with an error or lost credentials, across bots. */
  voice_errors: "platform_fault",
  funnel_drop: "product_signal",
  builder_budget: "product_signal",
  builder_tool: "product_signal",
  builder_turns: "product_signal",
  builder_refusals: "product_signal",
  /** camel-builder's own mistakes: tool calls refused for what they asked (a 4xx: a preview it can't run, a tool it named wrong). */
  builder_mistakes: "product_signal",
  /** At 95 servers (5 from Discord's cap), a platform_fault. */
  guild_count: "product_signal",
  /** At THRESHOLDS.sharedShards.critical, a platform_fault. */
  shared_shards: "product_signal",
  /** At 9,000 users (1,000 from Discord's review line), a platform_fault. */
  privileged_intents: "product_signal",
  silent_bot: "quiet",
  slow_drain: "quiet",
  /** Self-healing attempts failing for our reasons (camelRun, the database, unreadable code), not the fixes' (src/ops/healer.ts). */
  heal_errors: "product_signal",
  referral_spike: "product_signal",
  reward_spike: "product_signal",
  public_reports: "product_signal",
});

/**
 * The most people's ids a windowed finding keeps (detail.people): who it was about, kept across the rounds of one
 * opening (reconcile adds each round's to the last), so triage can count a day's distinct people across windows.
 */
const MAX_PEOPLE = 100;

/** Days of the last 30 on which someone with a live bot used camel-builder, from which the digest calls them serious. */
const LIMITS_SERIOUS_DAYS = 3;

/** A finding's class: its own, else its check's; a check missing from CHECK_CLASS is a product_signal (never emailed alone). */
export const classOf = (finding: Pick<Finding, "check" | "class">): FindingClass => finding.class ?? CHECK_CLASS[finding.check] ?? "product_signal";

/** Every threshold, in one place; docs/operations/observability.md explains each. */
export const THRESHOLDS = Object.freeze({
  referralSpike: { claims: 10, budgetShare: 0.8 },
  rewardSpike: { credits: 1_000, budgetShare: 0.8 },
  /**
   * Agent turns across all bots and previews failing before they ran (camelRun's record has an error: "The agent could
   * not run this turn"): at least `failures` in `windowMin`, and over `rate` of the turns that ended then.
   */
  agentTurns: { windowMin: 30, failures: 5, rate: 0.5 },
  /** A bot's handler failures: at least `failures` in `windowMin`, and over `rate` of its events then. */
  botFailures: { windowMin: 15, failures: 5, rate: 0.3 },
  /**
   * A busy live bot gone quiet. Only a bot with `perDay` events or more on each of the 7 days before its last one; and
   * silent `activeGapFactor` times its usual daily lull (each day's longest gap between events, the median of the 7)
   * while other bots in its servers had events from people, or else `gapFactor` times it; never less than `quietHours`.
   * An active server alone was too little: 12 findings in a week (#306), each over by itself, the latest a bot quiet
   * for 6 h whose usual lull was 10 h.
   */
  silentBot: { perDay: 3, quietHours: 6, activeGapFactor: 1.5, gapFactor: 3 },
  /** An own app's gateway reconnecting this long. */
  appReconnectingMin: 10,
  /** An own app's gateway reconnect loop: `changes` to reconnecting in `windowMin`. */
  appLoop: { windowMin: 30, changes: 5 },
  /**
   * The shared gateway: any stall or fatal close, or `closes` close incidents, in `windowMin`.
   * Closes across distinct shards within `blipWindowSec` of a burst's start count once (one Discord blip drops every
   * shard together), while repeated closes on the same shard count every close.
   */
  gateway: { windowMin: 15, closes: 5, blipWindowSec: 60 },
  /**
   * The shared app's busiest gateway shard (SHARED_SHARD_COUNT shards; a server is on (id >> 22) % count), in servers:
   * Discord refuses a shard past `limit` (close 4011), so raise the count well before.
   */
  sharedShards: { warn: 2_000, critical: 2_250, limit: 2_500 },
  /**
   * Missing across checks for longer than a normal handover: Node drains for at most 120 s (docs/operations/deploy-safety.md),
   * versus a 30 s heartbeat, 15 s orphan wait and 2 s lease tick (ownership.ts, gateway-leases.ts, app/node.ts).
   */
  gatewayMissingGraceMs: 2 * 60_000,
  /** The inbox: `stale` events pending over 2 minutes (for `confirmMin`), any pending at `attempts` tries, any dropped in the last hour. */
  inbox: { stale: 20, confirmMin: 5, attempts: 5 },
  /**
   * Failing for everyone at once (ai_calls_failing, bots_failing_wide, and builder_turns made a
   * platform_fault): in `windowMin`, at least `failures` failures, from at least `bots` bots (or people, for
   * camel-builder) and `owners` owners, and at least `rate` of the tries. bots_failing_wide counts a bot failing at
   * `botFailures` failures and over `rate` of its events, unless it met that condition over the baseline from
   * `baselineFromMin` to `baselineToMin` minutes ago (24 to 2 hours). The 2-hour gap keeps an outage from aging
   * itself out into the baseline. Chronic bot bugs are excluded; quiet bots still count. The bots must share their
   * top error signature, or each have mostly non-code failures, so unrelated handler bugs don't page together.
   */
  platformWide: { windowMin: 15, baselineFromMin: 1440, baselineToMin: 120, failures: 5, bots: 3, owners: 2, rate: 0.5, botFailures: 2 },
  /** camel-builder: one tool's errors (`errors` from `users` people; not calls it refused for what they asked) or `turnErrors` failed turns, in `windowMin`. */
  builder: { windowMin: 30, errors: 5, users: 2, turnErrors: 2 },
  /** Self-healing attempts ending in `error` in 24 hours: at least `errors`, and over `rate` of those that ended. */
  healErrors: { errors: 3, rate: 0.5 },
  /**
   * camel-builder's mistakes: tool calls refused for what they asked (a 4xx), at least `calls` in `windowMin`, and at
   * least `rate` of the messages people sent it then (a mistake every fourth message is the builder, not one person).
   */
  builderMistakes: { windowMin: 60, calls: 5, rate: 0.25 },
  /** Discord's invalid requests from one address: `count` in Discord's own window, a fifth of its limit (src/discord/invalid-requests.ts). */
  discordInvalidRequests: { windowMin: DISCORD_INVALID_WINDOW_MIN, count: 2_000 },
  /** API 5xx: `count` in `windowMin`. */
  http5xx: { windowMin: 10, count: 5 },
  /** A new user with no builder message (web, DM or MCP) and no bot `afterMin` after signing up (looked at until `untilMin`). */
  funnel: { afterMin: 30, untilMin: 90 },
  /** Sign-in: `failures` failed after reaching Discord in `windowMin`, critical when none succeeded, else warn when over `rate` of tries. */
  signinFailures: { windowMin: 15, failures: 3, rate: 0.5 },
  /** No sign-up in `quietHours`, while those hours of the last `days` days (after the first sign-up; at least `minDays` of them) averaged `expected`. */
  signupsQuiet: { quietHours: 4, expected: 4, days: 7, minDays: 3 },
  /** A bot's mass moderation: `actions` bans, kicks, timeouts and renames, or `dms` DMs, in `windowMin` (told; the moderation breaker is what stops one). */
  massModeration: { windowMin: 10, actions: 50, dms: 50 },
  /** A bot's sends refused for Missing Permissions (50013): `failures` in `windowMin`. */
  missingPermissions: { windowMin: 60, failures: 3 },
  /** A drain that took longer than this. */
  drainMs: 90_000,
  /** camelRun's spend this UTC month against the tenant's cap (maxMonthlyCost): warn at `warn`, critical at `critical`. */
  camelRunSpend: { capUsd: 10_000, warn: 0.5, critical: 0.8 },
  /** The tenant's agents busy at once (GET /v2/billing busyAgents) against its limit, the UTC day's peak: warn at `warn`, critical at `critical`. */
  camelRunBusy: { warn: 0.8, critical: 0.95 },
  /** Someone who bought credits refused by a limit: any hit in `windowMin` opens it (docs/operations/observability.md, `paying_person_limited`). */
  payingLimited: { windowMin: 15 },
  /** A bot's database, as reported from its workerd shard(s) in `bot_snapshots`, at `warn` of its size cap. */
  botStorage: { warn: 0.8 },
  /** Runs camelRun refused for the tenant's busy agents at once (BUSY_AGENT_LIMIT) in `windowMin`: any, then `critical`. */
  camelRunBusyRefused: { windowMin: 30, critical: 10 },
  /** The shared app's servers (read daily): Discord verification can be requested at `warn`; unverified apps stop at `cap`. */
  guilds: { warn: 75, critical: 95, cap: 100 },
  /**
   * The users the shared app can reach (its servers' members, summed: an upper bound): Discord reviews privileged
   * intents (Message Content, Server Members) from `review` (changelog 2026-06-10); apply before it.
   */
  reach: { warn: 7_500, critical: 9_000, review: Q.PRIVILEGED_REVIEW_USERS },
  /**
   * Voice: answers said aloud in `windowMin` (at least `answers`, from `bots` bots) whose p95 from the person stopping to
   * the bot's first audio is over `p95Ms` (`criticalMs`: critical); or answers whose audio never started over `unplayed`
   * of them. The voice eval's baseline (camelRun's tests/voice-eval) is about 3 s at p50 and 7 s at p95 for camel-bots'
   * bots before voice events were pushed at once.
   */
  voiceLatency: { windowMin: 60, answers: 10, bots: 2, p95Ms: 8_000, criticalMs: 15_000, unplayed: 0.3 },
  /** Calls ended by camelRun's error or lost credentials in `windowMin`: at least `calls`, on `bots` bots. */
  voiceErrors: { windowMin: 60, calls: 3, bots: 2 },
});

/**
 * What the watcher reads outside Postgres, kept in ops_state for the checks, `health` and the digest: camelRun's spend
 * this month (every round), and the shared app's reach (once a day). With `usage`, camelRun's meter per day and model
 * (GET /v2/usage), the month so far each round: it gives the month's spend, and is kept for the `spend` tool
 * (camelrun_usage_daily, src/ops/spend.ts); a year of it is read once apart (OpsWatcher's background reads).
 */
export interface ExternalReads {
  monthSpend?: () => Promise<number>;
  usage?: (days: number) => Promise<UsageDay[]>;
  appReach?: () => Promise<AppReach>;
  /** The tenant's agents busy now and the most it may have busy at once (GET /v2/billing), read every round. */
  busyAgents?: () => Promise<{ busy: number; limit: number | null }>;
  /** The tenant's monthly cap in USD (THRESHOLDS.camelRunSpend.capUsd by default). */
  capUsd?: number;
}

/**
 * The shared app's counts from GET /applications/@me: approximate_guild_count, approximate_user_install_count (users who
 * installed it to their account) and approximate_user_authorization_count (users with an OAuth2 grant for it). None is
 * the users it can reach in servers, which the review line counts (`reachableUsers` sums its servers' members instead).
 */
export interface AppReach {
  guilds: number;
  userInstalls: number | null;
  userAuthorizations: number | null;
  /** Whether Discord verified the app (its bot user's VERIFIED_BOT flag); null when it didn't say. */
  verified?: boolean | null;
}

/**
 * Read what is due and keep it in ops_state ('camelrun_spend', 'camelrun_busy', 'guild_count'; with `usage`, camelrun_usage_daily too);
 * a failed read is logged and skipped.
 */
export async function refreshExternal(db: Db, reads: ExternalReads, now = new Date()): Promise<void> {
  const save = (key: string, value: unknown) => db.query(`
    insert into ops_state (key, value, updated_at) values ($1, $2, $3) on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
    [key, JSON.stringify(value), now]);
  if (reads.usage) {
    // The cap's reading first, on its own (the 50% and 80% findings read it), then the meter's rows for the spend tool:
    // a failure keeping the rows never keeps the cap's reading stale.
    const days = usageMonthDays(now);
    let rows: UsageDay[] | null = null;
    try {
      rows = await reads.usage(days);
      await save("camelrun_spend", { month: now.toISOString().slice(0, 7), spentUsd: monthTotal(rows, now), capUsd: reads.capUsd ?? THRESHOLDS.camelRunSpend.capUsd, at: now.toISOString() });
    }
    catch (error) { console.error(JSON.stringify({ type: "ops_camelrun_spend_failed", error: (error as Error).message })); }
    if (rows) {
      try { await saveUsage(db, rows, days, now); }
      catch (error) { console.error(JSON.stringify({ type: "ops_camelrun_usage_failed", error: clip(error, 200) })); }
    }
  } else if (reads.monthSpend) {
    try { await save("camelrun_spend", { month: now.toISOString().slice(0, 7), spentUsd: await reads.monthSpend(), capUsd: reads.capUsd ?? THRESHOLDS.camelRunSpend.capUsd, at: now.toISOString() }); }
    catch (error) { console.error(JSON.stringify({ type: "ops_camelrun_spend_failed", error: (error as Error).message })); }
  }
  if (reads.busyAgents) {
    // Busy agents are a moment's count: the day's peak is kept, so a round between bursts doesn't hide one.
    try {
      const { busy, limit } = await reads.busyAgents();
      const day = now.toISOString().slice(0, 10);
      const kept = await external<{ day: string; peak: number }>(db, "camelrun_busy");
      const peak = Math.max(busy, kept?.day === day ? kept.peak : 0);
      await save("camelrun_busy", { day, busy, peak, limit, at: now.toISOString() });
    }
    catch (error) { console.error(JSON.stringify({ type: "ops_camelrun_busy_failed", error: (error as Error).message })); }
  }
  if (reads.appReach) {
    const { rows: [last] } = await db.query("select value, updated_at from ops_state where key = 'guild_count'");
    // A reading from before `verified` was kept says nothing of it: read again now, not a day after it.
    const unversioned = (() => { try { return last ? !("verified" in JSON.parse(last.value)) : false; } catch { return true; } })();
    if (!last || unversioned || now.getTime() - (last.updated_at as Date).getTime() >= 24 * 3600_000 - 60_000) {
      try {
        const read = await reads.appReach();
        await save("guild_count", { count: read.guilds, userInstalls: read.userInstalls, userAuthorizations: read.userAuthorizations, verified: read.verified ?? null, at: now.toISOString() });
      }
      catch (error) { console.error(JSON.stringify({ type: "ops_guild_count_failed", error: (error as Error).message })); }
    }
  }
}

/**
 * Every app's servers and their counts (src/ops/servers.ts), once SERVERS_REFRESH_MS has passed since the last one that
 * finished: kept as 'servers_refresh' in ops_state, with what it did. One stopped by a drain, or that threw, isn't kept,
 * so the next tick tries again (a failed app inside it waits for the next refresh). Whether one ran.
 */
export async function refreshServersDue(db: Db, refresh: (signal: AbortSignal) => Promise<ServersRefreshed>, signal: AbortSignal, now = new Date()): Promise<boolean> {
  const { rows: [last] } = await db.query("select updated_at from ops_state where key = 'servers_refresh'");
  if ((last && now.getTime() - (last.updated_at as Date).getTime() < SERVERS_REFRESH_MS - 60_000) || signal.aborted) return false;
  try {
    const done = await refresh(signal);
    if (done.stopped) return true;
    await db.query(`
      insert into ops_state (key, value, updated_at) values ('servers_refresh', $1, $2) on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [JSON.stringify({ ...done, at: now.toISOString() }), now]);
  } catch (error) {
    console.error(JSON.stringify({ type: "ops_servers_refresh_failed", error: clip(error, 200) }));
  }
  return true;
}

/** A value refreshExternal keeps. */
async function external<T>(db: Db, key: string): Promise<T | null> {
  const { rows: [row] } = await db.query("select value from ops_state where key = $1", [key]);
  try { return row ? JSON.parse(row.value) as T : null; } catch { return null; }
}

/** A finding not seen for this long is resolved. */
export const RESOLVE_MS = 15 * 60_000;
/** Flapping keys don't page again within six hours. */
export const REOPEN_EMAIL_HOURS = 6;
export const DIGEST_HOUR = 15;

export interface Finding {
  key: string;
  check: string;
  severity: "warn" | "critical";
  /** When what was found decides it; else CHECK_CLASS's. */
  class?: FindingClass;
  summary: string;
  detail?: Record<string, unknown>;
  /** A one-off: opened once ever per key, closed quietly. */
  once?: boolean;
  /** Emailed only when it has lasted this long. */
  confirmMs?: number;
  /** How many times it happened, for a check that counts it: the row keeps the most it was told (ops_findings.hits). */
  hits?: number;
}

export async function dmAlerts(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`select id, subject, detail from ops_events
    where kind = 'camel_app_dm_ceiling' and at > now() - interval '1 hour'`);
  const findings: Finding[] = rows.map(row => ({ key: `camel_app_dm_ceiling:${row.id}`, check: "camel_app_dm_ceiling",
    once: true, severity: "critical", class: "platform_fault", summary: "Bots on Camel's app reached their shared hourly DM ceiling.",
    detail: { subject: row.subject, ...row.detail } }));
  for (const stop of await activeDmStops(db)) {
    const who = stop.stopped_by ? "An operator paused DMs" : `Discord refused DMs (code ${stop.code})`;
    findings.push({ key: `app_dms_stopped:${stop.app}:${stop.stopped_at.toISOString()}`, check: "app_dms_stopped",
      ...(stop.app === "camel" ? { severity: "critical", class: "platform_fault" } : { severity: "warn" }),
      summary: `${who}. DMs from ${stop.app} are paused until ${stop.until?.toISOString() ?? "an operator resumes them"}.`,
      detail: { subject: stop.app, code: stop.code, since: stop.stopped_at, until: stop.until } });
  }
  return findings;
}

/**
 * Every check, now. `camelRun` lets the builder check read failed turns from recent builders' histories. `team`: the
 * team's Discord user ids (OPS_MCP_USERS), whose accounts aren't sign-ups.
 */
export async function detect(db: Db, options: { camelRun?: CamelRun; now?: Date; team?: string[]; rewards?: RewardsSettings; referrals?: ReferralSettings; sharedShards?: number } = {}): Promise<Finding[]> {
  if (options.camelRun) await recordBuilderTurnErrors(db, options.camelRun).catch(error =>
    console.error(JSON.stringify({ type: "ops_builder_turns_failed", error: (error as Error).message })));
  const now = options.now ?? new Date();
  const checks: Array<[string, () => Promise<Finding[]>]> = [
    ["dm_alerts", () => dmAlerts(db)],
    ["public_reports", () => publicReports(db, now)],
    ["bot_failures", () => botFailures(db)],
    ["bots_failing_wide", () => botsFailingWide(db)],
    ["ai_calls_failing", () => aiCallsFailing(db)],
    ["silent_bots", () => silentBots(db)],
    ["own_apps", () => ownApps(db)],
    ["gateway", () => gateway(db, now)],
    ["inbox", () => inbox(db)],
    ["overloads", () => overloads(db)],
    ["smoke", () => smoke(db)],
    ["smoke_skipped", () => smokeSkipped(db)],
    ["agent_turns", () => agentTurns(db)],
    ["end_user_credits", () => endUserCredits(db)],
    ["stripe_reconcile", () => stripeReconcile(db)],
    ["builder", () => builder(db)],
    ["http_5xx", () => http5xx(db)],
    ["funnel", () => funnel(db)],
    ["signin_failures", () => signinFailures(db)],
    ["signups_quiet", () => signupsQuiet(db, now, options.team)],
    ["budget", () => budget(db)],
    ["drains", () => drains(db)],
    ["mass_moderation", () => massModeration(db)],
    ["moderation_breakers", () => moderationBreakers(db)],
    ["raised_safety_limits", () => raisedSafetyLimits(db)],
    ["discord_invalid_requests", () => discordInvalidRequests(db)],
    ["missing_permissions", () => missingPermissions(db)],
    ["camelrun_spend", () => camelRunSpend(db, now)],
    ["camelrun_busy", () => camelRunBusy(db, now)],
    ["camelrun_busy_refused", () => camelRunBusyRefused(db)],
    ["paying_person_limited", () => payingPersonLimited(db)],
    ["bot_storage", () => botStorage(db)],
    ["guilds", () => guilds(db)],
    ["shared_shards", () => sharedShards(db, options.sharedShards)],
    ["reach", () => reach(db)],
    ["hidden_channels", () => hiddenChannels(db)],
    ["voice_latency", () => voiceLatency(db)],
    ["voice_errors", () => voiceErrors(db)],
    ["heal_errors", () => healErrors(db)],
    ["referral_spike", () => referralSpike(db, options.referrals, now)],
    ["reward_spike", () => rewardSpike(db, options.rewards, now)],
  ];
  const settled = await Promise.allSettled(checks.map(async ([name, run]) => {
    try { return await run(); }
    catch (error) {
      console.error(JSON.stringify({ type: "ops_check_failed", check: name, error: clip(error, 300) }));
      return [] as Finding[];
    }
  }));
  return settled.flatMap(entry => entry.status === "fulfilled" ? entry.value : []);
}

/** Earned credits are a review signal only. Never blocks or changes a grant. */
export async function rewardSpike(db: Db, settings?: RewardsSettings, now = new Date()): Promise<Finding[]> {
  if (!settings || settings.mode === "off") return [];
  const month = now.toISOString().slice(0, 7) + "-01";
  const [owners, reserved] = await Promise.all([
    db.query(`select user_id, sum(credits)::int as credits from credit_rewards
      where earned_at > $1::timestamptz - interval '24 hours' and earned_at <= $1
      group by user_id having sum(credits) > $2 order by credits desc, user_id`, [now, THRESHOLDS.rewardSpike.credits]),
    db.query("select coalesce(sum(credits),0)::int as credits from credit_rewards where month = $1", [month]),
  ]);
  const credits = reserved.rows[0].credits, budget = settings.monthlyCredits;
  if (!owners.rows.length && credits <= budget * THRESHOLDS.rewardSpike.budgetShare) return [];
  return [{ key: "reward_spike", check: "reward_spike", severity: "warn",
    summary: `Rewards: ${owners.rows.length} owners above ${THRESHOLDS.rewardSpike.credits} credits in 24 h; ${credits}/${budget} monthly credits reserved`,
    detail: { owners: owners.rows.slice(0, 20), owner_count: owners.rows.length, month, reserved_credits: credits, budget_credits: budget },
  }];
}

/** A referral burst or a nearly reserved monthly budget. Review only; never changes a grant. */
export async function referralSpike(db: Db, settings?: ReferralSettings, now = new Date()): Promise<Finding[]> {
  if (!settings || settings.mode === "off") return [];
  const month = now.toISOString().slice(0, 7) + "-01";
  const [claims, reserved] = await Promise.all([
    db.query(`select referrer, count(*)::int as claims from referrals
      where claimed_at > $1::timestamptz - interval '24 hours' and claimed_at <= $1
      group by referrer having count(*) > $2 order by claims desc, referrer`, [now, THRESHOLDS.referralSpike.claims]),
    db.query(`select (coalesce(sum(credits) filter (where friend_month = $1),0) + coalesce(sum(credits) filter (where referrer_month = $1),0))::int as credits
      from referrals`, [month]),
  ]);
  const credits = reserved.rows[0].credits;
  const budget = settings.monthlyUsd * 100;
  if (!claims.rows.length && credits <= budget * THRESHOLDS.referralSpike.budgetShare) return [];
  return [{ key: "referral_spike", check: "referral_spike", severity: "warn",
    summary: `Referrals: ${claims.rows.length} referrers above 10 claims in 24 h; ${credits}/${budget} monthly credits reserved`,
    detail: { referrers: claims.rows.slice(0, 20), referrer_count: claims.rows.length, month, reserved_credits: credits, budget_credits: budget },
  }];
}

/**
 * Self-healing attempts (src/ops/healer.ts) ending in `error`, ours rather than the fixes' (camelRun failing the heal
 * worker's run, the bot's code unreadable): at least THRESHOLDS.healErrors.errors in 24 hours, and over its rate of
 * the attempts that ended then.
 */
async function healErrors(db: Db): Promise<Finding[]> {
  const { errors, rate } = THRESHOLDS.healErrors;
  const { rows: [row] } = await db.query(`
    select count(*)::int as ended, count(*) filter (where state = 'error')::int as failed,
      (array_agg(reason order by id desc) filter (where state = 'error'))[1] as latest
    from heal_attempts where finished_at > now() - interval '24 hours'`);
  if (!row || row.failed < errors || row.failed / row.ended <= rate) return [];
  return [{
    key: "heal_errors", check: "heal_errors", severity: "warn",
    summary: `${row.failed} of ${row.ended} self-healing attempts in 24 h failed for our reasons (latest: ${clip(String(row.latest ?? "unknown"), 160)})`,
    detail: { ended: row.ended, errors: row.failed },
  }];
}

/** The post-deploy smoke (src/ops/smoke.ts) failed for the release the newest live node runs, in the last 6 hours. */
async function smoke(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`
    select e.detail->>'release' as release, e.subject as bot, e.detail, e.at from ops_events e
    where e.kind = 'smoke_failed' and e.at > now() - interval '6 hours'
      and not exists (select 1 from ops_events ok where ok.kind = 'smoke_ok' and ok.detail->>'release' = e.detail->>'release' and ok.id > e.id)
    order by e.id desc limit 1`);
  return rows.map(row => {
    const failed = row.detail?.agent?.ok === false ? `agent turn: ${row.detail.agent.error}` : `ctx.ai: ${row.detail?.ai?.error}`;
    return {
      key: `smoke:${row.release}`, check: "smoke", severity: "critical",
      summary: `Release ${row.release}: the post-deploy smoke failed on @${row.bot} (${clip(failed, 160)})`,
      detail: { release: row.release, bot: row.bot, agent: row.detail?.agent ?? null, ai: row.detail?.ai ?? null },
    };
  });
}

/**
 * The latest post-deploy smoke in a day was skipped: SMOKE_BOT can't be smoked (deleted, unpublished, no agents), so
 * deploys and settings rolls aren't gated on bots' AI working. Open until a smoke runs on a bot that can be.
 */
async function smokeSkipped(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`
    select kind, subject as bot, detail from ops_events
    where kind in ('smoke_ok', 'smoke_failed', 'smoke_skipped') and at > now() - interval '24 hours'
    order by id desc limit 1`);
  return rows.filter(row => row.kind === "smoke_skipped").map(row => ({
    key: `smoke_skipped:${row.bot}`, check: "smoke_skipped", severity: "warn",
    summary: `The post-deploy smoke is skipped: ${clip(String(row.detail?.reason ?? "SMOKE_BOT can't be smoked"), 160)}. Deploys aren't gated on bots' AI: set SMOKE_BOT to a released team bot with an agent`,
    detail: { bot: row.bot, release: row.detail?.release ?? null, reason: row.detail?.reason ?? null },
  }));
}

/**
 * Nodes that could not configure camelRun's end-user credits as they started (src/app/node.ts startCredits): each
 * serves and keeps trying, so this is open while a node's latest try (in the last hour) failed with no success since.
 */
async function endUserCredits(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`
    select distinct on (node) node, kind, detail, at from ops_events
    where kind in ('end_user_credits_unconfigured', 'end_user_credits_configured') and at > now() - interval '1 hour' and node is not null
    order by node, id desc`);
  const failing = rows.filter(row => row.kind === "end_user_credits_unconfigured");
  if (!failing.length) return [];
  return [{
    key: "end_user_credits:unconfigured", check: "end_user_credits", severity: "critical",
    summary: `${failing.length} node${failing.length === 1 ? "" : "s"} could not configure camelRun's end-user credits (still trying; latest: ${clip(String(failing[0].detail?.error ?? "unknown"), 160)})`,
    detail: { nodes: failing.map(row => row.node), attempts: failing.map(row => row.detail?.attempt ?? null) },
  }];
}

async function stripeReconcile(db: Db): Promise<Finding[]> {
  const outcome = await external<{ ok: boolean; failures: Record<string, { count: number; error: string }> }>(db, "stripe_reconcile");
  if (!outcome || outcome.ok) return [];
  const steps = Object.entries(outcome.failures).map(([name, f]) => `${name} (${f.count}): ${f.error}`);
  return [{
    key: "stripe_reconcile:failed", check: "stripe_reconcile", severity: "critical",
    summary: "Stripe reconciliation failed: " + clip(steps.join(", "), 240),
    detail: outcome,
  }];
}

/** Agent turns (bots' and previews') failing before they ran, across bots: camelRun refusing to run them. */
async function agentTurns(db: Db): Promise<Finding[]> {
  const { windowMin, failures, rate } = THRESHOLDS.agentTurns;
  const { rows: [row] } = await db.query(`
    select count(*)::int as n, count(*) filter (where outcome->'error'->>'code' = 'failed')::int as failed,
      count(distinct bot) filter (where outcome->'error'->>'code' = 'failed')::int as bots
    from bot_agent_turns where ended_at > now() - make_interval(mins => $1)`, [windowMin]);
  if (!row || row.failed < failures || row.failed / row.n <= rate) return [];
  return [{
    key: "agent_turns:failing", check: "agent_turns", severity: "critical",
    summary: `Agent turns: ${row.failed} of ${row.n} failed before they ran in ${windowMin} min, on ${row.bots} bot${row.bots === 1 ? "" : "s"} (camelRun's record has an error; the logs' agent_turn_ended says which)`,
    detail: { failed: row.failed, turns: row.n, bots: row.bots, windowMin },
  }];
}

export async function botFailures(db: Db): Promise<Finding[]> {
  const { windowMin, failures, rate } = THRESHOLDS.botFailures;
  const rows = await withClickHouseFallback(
    db,
    "bot_failures",
    async ch => {
      const chRows = await readClickHouseBotFailures(ch, { windowMin, failures, rate });
      if (!chRows.length) return [];
      const botIds = [...new Set(chRows.map(row => row.bot))];
      const { rows: nameRows } = await db.query<{ bot: string; name: string }>(
        "select bot, name from discord_bots where bot = any($1)",
        [botIds],
      );
      const names = new Map(nameRows.map(row => [row.bot, row.name]));
      return chRows.map(row => ({
        bot: row.bot,
        name: names.get(row.bot) ?? null,
        n: row.n,
        failed: row.failed,
        host: row.host,
        example: row.example,
      }));
    },
    async () => {
      const { rows } = await db.query<{
        bot: string;
        name: string | null;
        n: number;
        failed: number;
        host: number;
        example: string | null;
      }>(`
        select e.bot, d.name, count(*)::int as n, count(*) filter (where not e.ok)::int as failed,
          count(*) filter (where not e.ok and e.reason = 'host')::int as host,
          (array_agg(coalesce(e.error, e.reason) order by e.id desc) filter (where not e.ok))[1] as example
        from bot_events e left join discord_bots d using (bot)
        where e.at > now() - make_interval(mins => $1) group by 1, 2
        having count(*) filter (where not e.ok) >= $2 and count(*) filter (where not e.ok)::float / count(*) > $3`, [windowMin, failures, rate]);
      return rows;
    },
  );
  return rows.map(row => {
    // Mostly the runtime's own failures (reason host), not the handler's: ours.
    const host = row.host * 2 > row.failed;
    return {
      key: `bot_failures:${row.bot}`, check: "bot_failures", severity: "warn", ...(host ? { class: "platform_fault" as const } : {}),
      summary: `@${row.name ?? row.bot}: ${row.failed} of ${row.n} events failed in ${windowMin} min${host ? " (the runtime's failures, not the handler's)" : ""}`,
      detail: { bot: row.bot, failed: row.failed, host: row.host, events: row.n, example: row.example ? clip(row.example, 200) : null },
    };
  });
}

/**
 * Many owners' bots failing at once (THRESHOLDS.platformWide): each at `botFailures` failures and over `rate` of its
 * events, `bots` bots of `owners` owners. One broken bot is its owner's (bot_failures), and one or two at a time is
 * the usual. Require a shared top error or mostly non-code failures: unrelated handler bugs aren't an outage.
 * Exclude bots already failing over the baseline from 24 to 2 hours ago: chronic bugs overlapping aren't a new
 * outage. The 2-hour gap keeps an outage from aging itself out into the baseline.
 * No baseline events means a quiet bot, which still counts. Each bot's own finding stays as it is.
 */
/**
 * Refusals that are each bot's own doing however many hit them at once, never an outage: a schedule joining again a
 * voice channel whose last call nobody used (src/app/voice.ts idleHeld; they start together as the rule ships).
 */
const OWN_REFUSALS = /camel ended the bot's last call in that voice channel because/;

export async function botsFailingWide(db: Db): Promise<Finding[]> {
  const { windowMin, baselineFromMin, baselineToMin, bots, owners, rate, botFailures } = THRESHOLDS.platformWide;
  const rows = await withClickHouseFallback(
    db,
    "bots_failing_wide",
    async ch => {
      const chRows = await readClickHouseBotsFailingWide(ch, {
        windowMin,
        baselineFromMin,
        baselineToMin,
        botFailures,
        rate,
      });
      if (!chRows.length) return [];
      const botIds = [...new Set(chRows.map(row => row.bot))];
      const { rows: metaRows } = await db.query<{ bot: string; name: string | null; owner: string }>(`
        select x.bot, d.name, coalesce(b.owner, 'bot:' || x.bot) as owner
        from unnest($1::text[]) as x(bot)
        left join discord_bots d on d.bot = x.bot
        left join app_bots b on b.bot = x.bot`, [botIds]);
      const meta = new Map(metaRows.map(row => [row.bot, row]));
      return chRows.map(row => {
        const info = meta.get(row.bot);
        return {
          bot: row.bot,
          name: info?.name ?? null,
          owner: info?.owner ?? `bot:${row.bot}`,
          n: row.n,
          failed: row.failed,
          noncode: row.noncode,
          example: row.example,
          errors: row.errors,
        };
      });
    },
    async () => {
      const { rows } = await db.query<{
        bot: string;
        name: string | null;
        owner: string;
        n: number;
        failed: number;
        noncode: number;
        example: string | null;
        errors: Array<{ error: string | null; n: number }>;
      }>(`
        with before as (
          select bot from bot_events
          where at > now() - make_interval(mins => $4) and at <= now() - make_interval(mins => $5)
          group by bot
          having count(*) filter (where not ok) >= $2 and count(*) filter (where not ok)::float / count(*) > $3
        ), recent as (
          select bot, ok, reason, error, count(*)::int as n, max(id) as last_id from bot_events e
          where at > now() - make_interval(mins => $1) and not exists (select 1 from before where before.bot = e.bot)
          group by bot, ok, reason, error
        )
        select e.bot, d.name, coalesce(b.owner, 'bot:' || e.bot) as owner, sum(e.n)::int as n,
          sum(e.n) filter (where not e.ok)::int as failed,
          coalesce(sum(e.n) filter (where not e.ok and e.reason <> 'code'), 0)::int as noncode,
          (array_agg(coalesce(e.error, e.reason) order by e.last_id desc) filter (where not e.ok))[1] as example,
          jsonb_agg(jsonb_build_object('error', e.error, 'n', e.n) order by e.last_id desc) filter (where not e.ok) as errors
        from recent e left join discord_bots d using (bot) left join app_bots b using (bot)
        group by 1, 2, 3
        having sum(e.n) filter (where not e.ok) >= $2 and (sum(e.n) filter (where not e.ok))::float / sum(e.n) > $3
        order by failed desc`, [windowMin, botFailures, rate, baselineFromMin, baselineToMin]);
      return rows;
    },
  );
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const counts = new Map<string, number>();
    for (const error of row.errors as Array<{ error: string | null; n: number }>) {
      if (OWN_REFUSALS.test(error.error ?? "")) continue;
      const signature = failureSignature(error.error);
      if (signature) counts.set(signature, (counts.get(signature) ?? 0) + error.n);
    }
    const signature = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (signature) groups.set(signature, [...(groups.get(signature) ?? []), row]);
  }
  // Limits and host failures can have different text on each bot. Unknown (null) reasons aren't evidence of this.
  const candidates = [...groups].map(([signature, group]) => ({ signature, group }));
  candidates.push({ signature: "non-code failures", group: rows.filter(row => row.noncode * 2 > row.failed) });
  const shared = candidates.filter(({ group }) => group.length >= bots && new Set(group.map(row => row.owner)).size >= owners)
    .sort((a, b) => b.group.length - a.group.length)[0];
  if (!shared) return [];
  const { signature, group } = shared;
  const people = new Set(group.map(row => row.owner)).size;
  const failed = group.reduce((sum, row) => sum + row.failed, 0);
  return [{
    key: "bots_failing_wide", check: "bots_failing_wide", severity: "critical",
    summary: `${group.length} bots of ${people} owners failing at once: ${failed} failed events in ${windowMin} min (top: @${group[0].name ?? group[0].bot})`,
    detail: { bots: group.length, owners: people, failed, signature, signatureBots: group.length,
      top: group.slice(0, 5).map(row => ({ bot: row.bot, failed: row.failed, events: row.n, example: row.example ? clip(row.example, 200) : null })) },
  }];
}


/**
 * ctx.ai failing across bots (THRESHOLDS.platformWide), from each node's minute counts (`ai_calls` events,
 * src/app/ai.ts AiCallStats): calls refused by camelRun or failed there (not a budget used, a timeout of the handler's
 * own, or images it would not take). The detail names the failures' kinds.
 */
/** Bots' spoken answers too slow, or never starting, across bots (voice_turns): THRESHOLDS.voiceLatency. */
async function voiceLatency(db: Db): Promise<Finding[]> {
  const { windowMin, answers, bots, p95Ms, criticalMs, unplayed } = THRESHOLDS.voiceLatency;
  const { rows: [row] } = await db.query(`
    select count(*)::int as answers, count(distinct bot)::int as bots,
      count(*) filter (where first_audio_at is null and asked_at < now() - interval '1 minute')::int as unplayed,
      percentile_cont(0.5) within group (order by extract(epoch from first_audio_at - speech_end_at) * 1000) filter (where first_audio_at is not null) as p50,
      percentile_cont(0.95) within group (order by extract(epoch from first_audio_at - speech_end_at) * 1000) filter (where first_audio_at is not null) as p95
    from voice_turns where asked_at > now() - make_interval(mins => $1)`, [windowMin]);
  if (row.answers < answers || row.bots < bots) return [];
  const p95 = row.p95 === null ? null : Math.round(Number(row.p95)), p50 = row.p50 === null ? null : Math.round(Number(row.p50));
  const slow = p95 !== null && p95 > p95Ms, silent = row.unplayed > unplayed * row.answers;
  if (!slow && !silent) return [];
  return [{
    key: "voice_latency", check: "voice_latency", severity: (p95 ?? 0) > criticalMs || silent ? "critical" : "warn",
    summary: silent
      ? `Voice: ${row.unplayed} of ${row.answers} spoken answers in ${windowMin} min never started playing, on ${row.bots} bots`
      : `Voice: bots answer slowly: ${p95} ms at p95 (p50 ${p50} ms) from the person stopping to the first audio, ${row.answers} answers on ${row.bots} bots in ${windowMin} min`,
    detail: { answers: row.answers, bots: row.bots, unplayed: row.unplayed, p50Ms: p50, p95Ms: p95 },
  }];
}

/** Calls camelRun ended with an error or lost credentials, across bots (voice_sessions_ended): THRESHOLDS.voiceErrors. */
async function voiceErrors(db: Db): Promise<Finding[]> {
  const { windowMin, calls, bots } = THRESHOLDS.voiceErrors;
  const { rows: [row] } = await db.query(`
    select count(*)::int as failed, count(distinct bot)::int as bots, count(*) filter (where reason = 'credentials')::int as credentials,
      (select count(*)::int from voice_sessions_ended where ended_at > now() - make_interval(mins => $1)) as calls
    from voice_sessions_ended where reason in ('error', 'credentials') and ended_at > now() - make_interval(mins => $1)`, [windowMin]);
  if (row.failed < calls || row.bots < bots) return [];
  return [{
    key: "voice_errors", check: "voice_errors", severity: row.failed >= row.calls / 2 ? "critical" : "warn",
    summary: `Voice: ${row.failed} of ${row.calls} calls in ${windowMin} min ended by a failure (${row.credentials} lost Discord's credentials), on ${row.bots} bots`,
    detail: { failed: row.failed, calls: row.calls, bots: row.bots, credentials: row.credentials },
  }];
}

async function aiCallsFailing(db: Db): Promise<Finding[]> {
  const { windowMin, failures, bots, owners, rate } = THRESHOLDS.platformWide;
  // Each node's per-minute counts (ai_call_minutes), and the one-per-flush `ai_calls` events older nodes wrote.
  const { rows } = await db.query(`
    select jsonb_build_object('ok', ok, 'failed', failed, 'bots', bots, 'kinds', kinds) as detail
      from ai_call_minutes where minute > now() - make_interval(mins => $1)
    union all
    select detail from ops_events where kind = 'ai_calls' and at > now() - make_interval(mins => $1)`, [windowMin]);
  let ok = 0, failed = 0;
  const failing = new Set<string>();
  const kinds: Record<string, number> = {};
  for (const { detail } of rows) {
    ok += Number(detail?.ok ?? 0);
    failed += Number(detail?.failed ?? 0);
    for (const bot of detail?.bots ?? []) failing.add(String(bot));
    for (const [kind, n] of Object.entries(detail?.kinds ?? {})) kinds[kind] = (kinds[kind] ?? 0) + Number(n);
  }
  if (failed < failures || failing.size < bots || failed < rate * (ok + failed)) return [];
  const { rows: [people] } = await db.query(`
    select count(distinct coalesce(b.owner, 'bot:' || x.bot))::int as owners from unnest($1::text[]) as x(bot) left join app_bots b using (bot)`, [[...failing]]);
  if (people.owners < owners) return [];
  return [{
    key: "ai_calls_failing", check: "ai_calls_failing", severity: "critical",
    summary: `ctx.ai failing: ${failed} of ${ok + failed} calls failed in ${windowMin} min, on ${failing.size} bots of ${people.owners} owners`,
    detail: { failed, calls: ok + failed, bots: failing.size, owners: people.owners, kinds },
  }];
}

/**
 * A bot banning, kicking, timing out or renaming many members at once, or DMing many (counted on their own: spam under
 * the app's name) (discord_actions): a runaway, a raid or spam, for us to look at. Deletes of messages and channels aren't
 * counted: below the moderation breaker's limits they are ordinary work, and past them the breaker stops the bot and has
 * its own finding (moderation_breaker).
 */
const MASS_ACTIONS = ["ban", "kick", "timeout", "setNickname"] as const;

async function massModeration(db: Db): Promise<Finding[]> {
  const { windowMin, actions, dms } = THRESHOLDS.massModeration;
  const { rows } = await db.query(`
    with recent as (select bot, guild, action from discord_actions where done and action in (${[...MASS_ACTIONS, "dm"].map(action => `'${action}'`).join(", ")}) and at > now() - make_interval(mins => $1))
    select r.bot, d.name, count(*) filter (where r.action <> 'dm')::int as n, count(*) filter (where r.action = 'dm')::int as dms, count(distinct r.guild)::int as guilds,
      (select jsonb_object_agg(action, k) from (select action, count(*)::int as k from recent x where x.bot = r.bot group by action) t) as actions
    from recent r left join discord_bots d using (bot) group by 1, 2
    having count(*) filter (where r.action <> 'dm') >= $2 or count(*) filter (where r.action = 'dm') >= $3`, [windowMin, actions, dms]);
  return rows.map(row => ({
    key: `mass_moderation:${row.bot}`, check: "mass_moderation", severity: "warn",
    summary: `@${row.name ?? row.bot}: ${[row.n ? `${row.n} moderation actions` : "", row.dms ? `${row.dms} DMs` : ""].filter(Boolean).join(" and ")} in ${windowMin} min (${Object.entries(row.actions ?? {}).map(([action, k]) => `${k} ${action}`).join(", ")}; ${row.guilds} server${row.guilds === 1 ? "" : "s"})`,
    detail: { bot: row.bot, actions: row.actions, guilds: row.guilds },
  }));
}

/**
 * Discord's invalid requests per egress group (`az`), from each node's minute counts: far enough under Discord's limit
 * to look before it restricts the address, which would stop every bot sending from it. Critical once the guard
 * (src/discord/invalid-requests.ts) held requests back at a node's or the address's ceiling: every bot's but
 * interactions' fail there until the count falls. Bots held for their own refusals are said too, and count as limit
 * hits (`discord_refusals`).
 */
async function discordInvalidRequests(db: Db): Promise<Finding[]> {
  const { windowMin, count } = THRESHOLDS.discordInvalidRequests;
  const { rows } = await db.query(`
    select detail from ops_events where kind = 'discord_invalid_requests' and at > now() - make_interval(mins => $1)`, [windowMin]);
  const perAz = new Map<string, { invalid: number; unauthorized: number; forbidden: number; limited: number; held: number; botHeld: number; routes: Record<string, number> }>();
  for (const { detail } of rows) {
    const az = String(detail?.az ?? "unknown");
    const sum = perAz.get(az) ?? { invalid: 0, unauthorized: 0, forbidden: 0, limited: 0, held: 0, botHeld: 0, routes: {} };
    sum.invalid += Number(detail?.invalid ?? 0);
    sum.unauthorized += Number(detail?.unauthorized ?? 0);
    sum.forbidden += Number(detail?.forbidden ?? 0);
    sum.limited += Number(detail?.limited ?? 0);
    sum.held += Number(detail?.held ?? 0);
    sum.botHeld += Number(detail?.botHeld ?? 0);
    for (const [route, n] of Object.entries(detail?.routes ?? {})) sum.routes[route] = (sum.routes[route] ?? 0) + Number(n);
    perAz.set(az, sum);
  }
  return [...perAz].filter(([, sum]) => sum.invalid >= count || sum.held > 0).map(([az, sum]) => {
    const routes = Object.entries(sum.routes).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const requests = (n: number) => `${n} request${n === 1 ? "" : "s"}`;
    const held = [
      sum.held ? `; the guard held back ${requests(sum.held)} at a node's ceiling (${NODE_INVALID_MAX}) or the address's (${ADDRESS_INVALID_MAX}): every bot's but interactions'` : "",
      sum.botHeld ? `; ${requests(sum.botHeld)} held back for their bot's or class's own refusals (limit_hit discord_refusals, discord_route_refusals, discord_member_refusals, discord_class_refusals)` : "",
    ].join("");
    return {
      key: `discord_invalid_requests:${az}`, check: "discord_invalid_requests", severity: sum.held ? "critical" as const : "warn" as const,
      summary: `Discord's invalid requests from ${az}: ${sum.invalid} in ${windowMin} min, against its limit of ${DISCORD_INVALID_LIMIT} per address (401: ${sum.unauthorized}, 403: ${sum.forbidden}, 429: ${sum.limited}); most on ${routes[0]?.[0] ?? "no route"}${held}`,
      detail: { az, ...sum, routes: Object.fromEntries(routes), limit: DISCORD_INVALID_LIMIT },
    };
  });
}

/**
 * Bots whose moderation breaker is tripped (src/discord/breaker.ts; moderation_breakers): the host is refusing their
 * destructive actions until it lifts. A runaway, or someone using the bot to wreck a server (a nuke).
 */
async function moderationBreakers(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`
    select m.bot, d.name, d.app, m.kind, m.count, m.max, m.guild, m.until, m.trips, m.scope, s.limits
    from moderation_breakers m left join discord_bots d using (bot) left join bot_safety_limits s using (bot) where m.until > now()`);
  return rows.map(row => ({ ...row, raised: !row.scope && row.limits !== null && safetyLimitsRaised(safetyLimitsFrom(row.limits)) })).map(row => ({
    key: `moderation_breaker:${row.bot}${row.scope ? `:${row.scope}` : ""}`, check: "moderation_breaker", severity: "warn", ...(row.app ? {} : { class: "platform_fault" as const }),
    summary: `@${row.name ?? row.bot}: stopped from destructive actions${row.scope ? ` in server ${row.scope}` : ""} until ${(row.until as Date).toISOString().slice(11, 16)} UTC (${row.count} ${row.kind} against a limit of ${row.max}${row.raised ? ", its owner's raised limit" : ""}${row.app ? "" : "; on the camel app"})`,
    detail: { bot: row.bot, kind: row.kind, count: row.count, max: row.max, guild: row.guild, until: (row.until as Date).toISOString(), trips: row.trips, raised: row.raised },
    hits: row.trips as number,
  }));
}

/**
 * Bots whose owners raised their safety limits (src/shared/safety-limits.ts; bot_safety_limits): open while raised, so
 * the team sees which bots may moderate and delete faster than everyone's defaults, by whom and since when. Quiet:
 * never emailed, and triage keeps it to the safety section (never an issue).
 */
async function raisedSafetyLimits(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`
    select s.bot, d.name, d.app, s.limits, s.set_by, s.set_at, b.owner
    from bot_safety_limits s left join discord_bots d using (bot) left join app_bots b using (bot)`);
  return rows.filter(row => safetyLimitsRaised(safetyLimitsFrom(row.limits))).map(row => ({
    key: `raised_safety_limits:${row.bot}`, check: "raised_safety_limits", severity: "warn",
    summary: `@${row.name ?? row.bot}: its owner raised its safety limits ${(row.set_at as Date).toISOString().slice(0, 10)} (${raisedText(safetyLimitsFrom(row.limits))}${row.app ? "" : "; on the camel app"})`,
    detail: { bot: row.bot, owner: row.owner, limits: safetyLimitsFrom(row.limits), set_by: row.set_by, set_at: (row.set_at as Date).toISOString() },
  }));
}

/**
 * Bots whose sends Discord refused for permissions (50013): their app's role lacks Send Messages, or View Channel, in a
 * channel, and a channel it can't view sends it no messages either, while slash commands work. An own-app bot's page
 * names the channel and what to allow (src/discord/reach.ts).
 */
export async function missingPermissions(db: Db): Promise<Finding[]> {
  const { windowMin, failures } = THRESHOLDS.missingPermissions;
  const rows = await withClickHouseFallback(
    db,
    "missing_permissions",
    async ch => {
      const chRows = await readClickHouseMissingPermissions(ch, { windowMin, failures });
      if (!chRows.length) return [];
      const botIds = [...new Set(chRows.map(row => row.bot))];
      const { rows: nameRows } = await db.query<{ bot: string; name: string }>(
        "select bot, name from discord_bots where bot = any($1)",
        [botIds],
      );
      const names = new Map(nameRows.map(row => [row.bot, row.name]));
      // Match PG `join discord_bots` inner-join semantics: exclude bots missing from discord_bots.
      return chRows.flatMap(row => {
        if (!names.has(row.bot)) return [];
        return [{
          bot: row.bot,
          name: names.get(row.bot)!,
          n: row.n,
          channels: row.channels,
          channel_ids: row.channel_ids,
        }];
      });
    },
    async () => {
      const { rows } = await db.query<{
        bot: string;
        name: string;
        n: number;
        channels: number;
        channel_ids: string[] | null;
      }>(`
        select e.bot, d.name, count(*)::int as n, count(distinct e.channel)::int as channels, array_agg(distinct e.channel) filter (where e.channel is not null) as channel_ids from bot_events e join discord_bots d using (bot)
        where e.at > now() - make_interval(mins => $1) and not e.ok and e.error like '%(50013) Missing Permissions%'
        group by 1, 2 having count(*) >= $2`, [windowMin, failures]);
      return rows;
    },
  );
  return rows.map(row => ({
    key: `missing_permissions:${row.bot}`, check: "missing_permissions", severity: "warn" as const,
    summary: `@${row.name}: ${row.n} sends refused for Missing Permissions in ${row.channels} channel${row.channels === 1 ? "" : "s"} (in ${windowMin} min)`,
    detail: { bot: row.bot, refused: row.n, channels: row.channels, channelIds: row.channel_ids ?? [] },
  }));
}

/**
 * Busy bots gone quiet (THRESHOLDS.silentBot): a steady bot (`perDay`+ events on each of the 7 days before its last),
 * live and unpaused, with its own app (if any) connected, silent for `activeGapFactor` times its usual daily lull while
 * other bots had events from people in its servers (messages, commands, buttons, reactions, members, by bot_channels;
 * schedules say nothing of a server), or else for `gapFactor` times it, and `quietHours` at least. A quiet server makes
 * no finding: its other bots are quiet too, and its nights are in the lull. Nor does an own app that has left every
 * server its bot is added to (app_guilds): nothing reaches it there, and that is its owner's doing.
 */
export async function silentBots(db: Db): Promise<Finding[]> {
  const { perDay, quietHours, activeGapFactor, gapFactor } = THRESHOLDS.silentBot;
  const formatFindings = (
    relevant: Array<{ bot: string; name: string; last_at: Date; n: number; lull_s: number }>,
    activityOf: Map<string, { owner_active: boolean; server_active: boolean }>,
    now: number,
  ): Finding[] => {
    const findings: Finding[] = [];
    for (const row of relevant) {
      const act = activityOf.get(row.bot);
      const serverActive = act?.server_active ?? false;
      const ownerActive = act?.owner_active ?? false;
      const quietMs = now - (row.last_at as Date).getTime();
      const lullMs = Number(row.lull_s) * 1000;
      const needMs = Math.max(quietHours * 3600_000, (serverActive ? activeGapFactor : gapFactor) * lullMs);
      if (quietMs < needMs) continue;
      const hours = (ms: number) => `${Math.round(ms / 360_000) / 10} h`;
      findings.push({
        key: `silent_bot:${row.bot}`, check: "silent_bot", severity: "warn",
        summary: `@${row.name}: no events for ${hours(quietMs)} (${Math.round(row.n / 7)} a day the week before, longest daily lull about ${hours(lullMs)})${serverActive ? "; other bots in its servers had events meanwhile" : ""}`,
        detail: { bot: row.bot, eventsWeekBefore: row.n, lastEventAt: (row.last_at as Date).toISOString(), usualLullHours: Math.round(lullMs / 360_000) / 10, serverActive, ownerActive },
      });
    }
    return findings;
  };

  return withClickHouseFallback(
    db,
    "silent_bots",
    async ch => {
      // Phase 1 (metadata in PG, 7-day activity scan in ClickHouse):
      const { rows: eligible } = await db.query<{ bot: string; name: string; no_msg: boolean }>(`
        select r.bot, d.name,
          coalesce(v.handlers is not null and not ('message' = any (v.handlers)), false) as no_msg
        from bot_releases r left join bot_versions v using (bot, version) join discord_bots d using (bot)
          left join app_bots b using (bot) left join discord_apps a on a.application_id = d.app
        where not coalesce(b.paused, false) and (d.app is null or (a.status = 'ready' and a.gateway_state = 'connected'))
          and (d.app is null or exists (
            select 1 from discord_bindings g where g.bot = d.bot
              and not exists (select 1 from app_guilds ag where ag.app = d.app and ag.guild = g.guild and not ag.installed)))`);
      if (!eligible.length) return [];
      const namesByBot = new Map(eligible.map(e => [e.bot, e.name]));
      const chCandidates = await readClickHouseSilentBotCandidates(ch, eligible, { perDay, quietHours, activeGapFactor });
      if (!chCandidates.length) return [];
      const relevant = chCandidates.map(c => ({ ...c, name: namesByBot.get(c.bot) ?? c.bot }));

      // Phase 2: owner activity and guild/channel mapping from PG; peer-bot activity from ClickHouse.
      const now = Date.now();
      const sinceByBot = new Map(relevant.map(r => [r.bot, Math.max(r.last_at.getTime(), now - 24 * 3600_000)]));
      const minSince = new Date(Math.min(...sinceByBot.values()));
      const botIds = relevant.map(r => r.bot);
      const [{ rows: ownerRows }, { rows: bindingRows }] = await Promise.all([
        db.query<{ bot: string; owner_active: boolean }>(`
          select t.bot,
            exists (select 1 from app_bots b join users u on u.id = b.owner where b.bot = t.bot
              and (u.last_seen_at > now() - interval '72 hours'
                or exists (select 1 from builder_sends bs where bs.source <> 'heal' and bs.owner = b.owner and bs.at > now() - interval '72 hours'))) as owner_active
          from unnest($1::text[]) as t(bot)`, [botIds]),
        db.query<{ bot: string; guild: string }>(
          "select bot, guild from discord_bindings where bot = any($1)",
          [botIds],
        ),
      ]);
      const guilds = [...new Set(bindingRows.map(r => r.guild))];
      const { rows: channelRows } = guilds.length
        ? await db.query<{ channel: string; guild: string }>(
            "select distinct channel, guild from bot_channels where guild = any($1)",
            [guilds],
          )
        : { rows: [] as Array<{ channel: string; guild: string }> };
      const guildByChannel = new Map(channelRows.map(r => [r.channel, r.guild]));
      const otherAct = channelRows.length
        ? await readClickHouseOtherChannelActivity(ch, [...guildByChannel.keys()], minSince)
        : [];

      const guildOtherActivity = new Map<string, Array<{ bot: string; maxAtMs: number }>>();
      for (const act of otherAct) {
        const guild = guildByChannel.get(act.channel);
        if (!guild) continue;
        let list = guildOtherActivity.get(guild);
        if (!list) { list = []; guildOtherActivity.set(guild, list); }
        list.push({ bot: act.bot, maxAtMs: act.max_at.getTime() });
      }
      const guildsByBot = new Map<string, string[]>();
      for (const row of bindingRows) {
        let list = guildsByBot.get(row.bot);
        if (!list) { list = []; guildsByBot.set(row.bot, list); }
        list.push(row.guild);
      }
      const ownerActiveByBot = new Map(ownerRows.map(r => [r.bot, r.owner_active]));
      const activityOf = new Map<string, { owner_active: boolean; server_active: boolean }>();
      for (const row of relevant) {
        const sinceMs = sinceByBot.get(row.bot)!;
        const botGuilds = guildsByBot.get(row.bot) ?? [];
        const serverActive = botGuilds.some(guild =>
          (guildOtherActivity.get(guild) ?? []).some(oa => oa.bot !== row.bot && oa.maxAtMs > sinceMs),
        );
        activityOf.set(row.bot, {
          owner_active: ownerActiveByBot.get(row.bot) ?? false,
          server_active: serverActive,
        });
      }
      return formatFindings(relevant, activityOf, now);
    },
    async () => {
      // A bot whose released code has no message handler gets no messages any more (src/discord/messages.ts): the ones it
      // ran for nothing before don't count, or it would look gone quiet the week it stopped getting them.
      // Phase 1: find steady silent candidates using (bot, at) index probes to eliminate non-7-day bots before scanning
      // the 7-day event window, and only run the server-activity lookup in Phase 2 when relevant bots exist.
      const { rows: relevant } = await db.query<{ bot: string; name: string; last_at: Date; n: number; lull_s: number }>(`
        with eligible as materialized (
          select r.bot, d.name,
            coalesce(v.handlers is not null and not ('message' = any (v.handlers)), false) as no_msg
          from bot_releases r left join bot_versions v using (bot, version) join discord_bots d using (bot)
            left join app_bots b using (bot) left join discord_apps a on a.application_id = d.app
          where not coalesce(b.paused, false) and (d.app is null or (a.status = 'ready' and a.gateway_state = 'connected'))
            -- Under its own app, the app still in one of its servers: one removed from them all (its owner kicked it, or
            -- replaced it with another app) hears nothing there by their doing, and has its owner notice (app_not_in_server).
            and (d.app is null or exists (
              select 1 from discord_bindings g where g.bot = d.bot
                and not exists (select 1 from app_guilds ag where ag.app = d.app and ag.guild = g.guild and not ag.installed)))),
        candidates as materialized (
          select el.bot, el.name, el.no_msg, last_ev.at as last_at
          from eligible el
          cross join lateral (
            select e.at from bot_events e
            where e.bot = el.bot and e.at > now() - interval '9 days'
            order by e.at desc limit 1) last_ev
          where not el.no_msg and last_ev.at < now() - make_interval(hours => $2)
            and exists (select 1 from bot_events e where e.bot = el.bot and e.at > last_ev.at - interval '7 days' and e.at <= last_ev.at - interval '6 days')
            and exists (select 1 from bot_events e where e.bot = el.bot and e.at > last_ev.at - interval '4 days' and e.at <= last_ev.at - interval '3 days')
          union all
          select el.bot, el.name, el.no_msg, last_ev.at as last_at
          from eligible el
          cross join lateral (
            select e.at from bot_events e
            where e.bot = el.bot and e.at > now() - interval '9 days' and e.kind <> 'message'
            order by e.at desc limit 1) last_ev
          where el.no_msg and last_ev.at < now() - make_interval(hours => $2)
            and exists (select 1 from bot_events e where e.bot = el.bot and e.at > last_ev.at - interval '7 days' and e.at <= last_ev.at - interval '6 days' and e.kind <> 'message')
            and exists (select 1 from bot_events e where e.bot = el.bot and e.at > last_ev.at - interval '4 days' and e.at <= last_ev.at - interval '3 days' and e.kind <> 'message')),
        week_raw as (
          select c.bot, c.last_at, e.at from candidates c
          cross join lateral (
            select e.at from bot_events e
            where e.bot = c.bot and e.at > c.last_at - interval '7 days' and e.at <= c.last_at) e
          where not c.no_msg
          union all
          select c.bot, c.last_at, e.at from candidates c
          cross join lateral (
            select e.at from bot_events e
            where e.bot = c.bot and e.at > c.last_at - interval '7 days' and e.at <= c.last_at and e.kind <> 'message') e
          where c.no_msg),
        week as (
          select bot, floor(extract(epoch from last_at - at) / 86400)::int as day,
            at - lag(at) over (partition by bot order by at) as gap
          from week_raw),
        days as (select bot, day, count(*)::int as n, coalesce(max(gap), interval '0') as lull from week group by 1, 2),
        steady as (
          select bot, sum(n)::int as n, percentile_cont(0.5) within group (order by extract(epoch from lull)) as lull_s
          from days group by bot having count(*) filter (where n >= $1) = 7)
        select c.bot, c.name, c.last_at, s.n, s.lull_s
        from candidates c join steady s using (bot)
        where extract(epoch from now() - c.last_at) >= greatest($2 * 3600, $3 * s.lull_s)`, [perDay, quietHours, activeGapFactor]);
      if (!relevant.length) return [];

      // Phase 2: only for the few steady silent bots, check owner activity and peer-bot activity in their servers.
      const now = Date.now();
      const minSince = new Date(Math.min(...relevant.map(r => Math.max(r.last_at.getTime(), now - 24 * 3600_000))));
      const { rows: activity } = await db.query<{ bot: string; owner_active: boolean; server_active: boolean }>(`
        with target as materialized (
          select t.bot, t.last_at, greatest(t.last_at, now() - interval '24 hours') as since
          from unnest($1::text[], $2::timestamptz[]) as t(bot, last_at)
        ),
        relevant_guilds as materialized (
          select t.bot, t.since, g.guild
          from target t join discord_bindings g on g.bot = t.bot
        ),
        relevant_channels as materialized (
          select distinct ch.channel, ch.guild from bot_channels ch where ch.guild in (select guild from relevant_guilds)
        ),
        other_activity as materialized (
          select o.bot, rc.guild, max(o.at) as max_at
          from bot_events o join relevant_channels rc on rc.channel = o.channel
          where o.at > $3::timestamptz
            and o.kind in ('message', 'command', 'interaction', 'reaction', 'member')
          group by o.bot, rc.guild
        )
        select t.bot,
          exists (select 1 from app_bots b join users u on u.id = b.owner where b.bot = t.bot
            and (u.last_seen_at > now() - interval '72 hours'
              or exists (select 1 from builder_sends bs where bs.source <> 'heal' and bs.owner = b.owner and bs.at > now() - interval '72 hours'))) as owner_active,
          exists (
            select 1 from relevant_guilds rg join other_activity oa on oa.guild = rg.guild and oa.bot <> rg.bot and oa.max_at > rg.since
            where rg.bot = t.bot) as server_active
        from target t`, [relevant.map(r => r.bot), relevant.map(r => r.last_at), minSince]);
      const activityOf = new Map(activity.map(row => [row.bot, row]));
      return formatFindings(relevant, activityOf, now);
    },
  );
}

async function ownApps(db: Db): Promise<Finding[]> {
  const { appReconnectingMin, appLoop } = THRESHOLDS;
  const { rows } = await db.query(`
    select a.application_id, a.name, a.status, a.status_detail, a.gateway_state, a.gateway_detail, a.gateway_since, d.bot, d.name as bot_name
    from discord_apps a join discord_bots d on d.app = a.application_id
    where a.status <> 'ready' or a.gateway_state = 'offline'
      or (a.gateway_state = 'reconnecting' and a.gateway_since < now() - make_interval(mins => $1))`, [appReconnectingMin]);
  const findings: Finding[] = rows.map(row => row.status !== "ready"
    ? {
      key: `app_status:${row.application_id}`, check: "app_status", severity: "warn" as const,
      summary: row.status === "deleted" ? `Own app ${row.name} (@${row.bot_name}) was deleted on Discord; its owner removes it` : `Own app ${row.name} (@${row.bot_name}) is ${row.status}`,
      detail: { app: row.application_id, bot: row.bot, status: row.status, why: row.status_detail },
    }
    : {
      key: `app_gateway:${row.application_id}`, check: "app_gateway", severity: "warn" as const,
      summary: `Own app ${row.name} (@${row.bot_name}): gateway ${row.gateway_state} since ${(row.gateway_since as Date).toISOString()}`,
      detail: { app: row.application_id, bot: row.bot, state: row.gateway_state, why: row.gateway_detail },
    });
  const { rows: loops } = await db.query(`
    select e.subject, a.name, count(*)::int as n from ops_events e left join discord_apps a on a.application_id = e.subject
    where e.kind = 'app_gateway' and e.detail->>'state' = 'reconnecting' and e.at > now() - make_interval(mins => $1)
    group by 1, 2 having count(*) >= $2`, [appLoop.windowMin, appLoop.changes]);
  for (const row of loops) {
    findings.push({
      key: `app_loop:${row.subject}`, check: "app_loop", severity: "warn",
      summary: `Own app ${row.name ?? row.subject}: gateway reconnected ${row.n} times in ${appLoop.windowMin} min`, detail: { app: row.subject, reconnects: row.n },
    });
  }
  return findings;
}

/**
 * Count shared-gateway close incidents from `gateway_closed` events.
 * One Discord blip closes every shard together, so closes on distinct shards within `blipWindowMs` of a burst's start
 * count as one incident (max closes of any single shard in the burst), while repeated closes on one shard count in full.
 */
export function countGatewayCloseIncidents(
  events: ReadonlyArray<{ at: Date; shard: string | null }>,
  blipWindowMs = THRESHOLDS.gateway.blipWindowSec * 1000,
): number {
  const sorted = [...events].sort((a, b) => a.at.getTime() - b.at.getTime());
  let total = 0;
  let burstStart: number | null = null;
  let perShard = new Map<string, number>();
  const flush = () => {
    let max = 0;
    for (const count of perShard.values()) if (count > max) max = count;
    total += max;
    perShard = new Map();
  };
  for (const event of sorted) {
    const ms = event.at.getTime();
    if (burstStart === null || ms - burstStart > blipWindowMs) {
      if (burstStart !== null) flush();
      burstStart = ms;
    }
    const key = event.shard ?? "";
    perShard.set(key, (perShard.get(key) ?? 0) + 1);
  }
  if (burstStart !== null) flush();
  return total;
}

async function gateway(db: Db, now: Date): Promise<Finding[]> {
  const { windowMin, closes, blipWindowSec } = THRESHOLDS.gateway;
  const findings: Finding[] = [];
  const { rows } = await db.query<{ kind: string; at: Date; shard: string | null; code: string | null }>(`
    select kind, at, detail->>'shard' as shard, detail->>'code' as code
    from ops_events
    where kind in ('gateway_closed', 'gateway_stalled', 'gateway_fatal') and at > now() - make_interval(mins => $1)
    order by at`, [windowMin]);
  const closedRows = rows.filter(row => row.kind === "gateway_closed");
  const closed = countGatewayCloseIncidents(closedRows, blipWindowSec * 1000);
  const shardCloses = closedRows.length;
  const stalled = rows.filter(row => row.kind === "gateway_stalled").length;
  const fatalRows = rows.filter(row => row.kind === "gateway_fatal");
  const fatal = fatalRows.length;
  const codes = [...new Set(fatalRows.map(row => row.code).filter((code): code is string => code !== null))];
  if (fatal || stalled || closed >= closes) {
    const closeLabel = shardCloses > closed ? `${closed} closes (${shardCloses} across shards)` : `${closed} closes`;
    findings.push({
      key: "gateway:shared", check: "gateway", severity: fatal ? "critical" : "warn",
      summary: `Shared gateway: ${closeLabel}, ${stalled} stalls, ${fatal} fatal in ${windowMin} min`
        + (codes.includes("4011") ? ": Discord requires more shards (4011), raise SHARED_SHARD_COUNT and deploy" : ""),
      detail: { closed, shardCloses, stalled, fatal, codes },
    });
  }
  // Only once nodes report it (node_started): until then, no node says either way.
  const { rows: [held] } = await db.query(`
    with live as (select a.node from app_nodes a join nodes n using (node) where n.expires_at > now()),
    started as (select distinct on (node) node, detail from ops_events where kind = 'node_started' and node in (select node from live) order by node, id desc)
    select count(*)::int as reporting, count(*) filter (where detail->>'gateway' is not null and detail->>'gateway' <> 'none')::int as holding from started`);
  // Leased gateway nodes (src/discord/gateway-leases.ts) say "leased" whether or not they hold a shard: while any is a
  // member, a shard of the shared app must be held under a live heartbeat.
  const { rows: [leased] } = await db.query(`
    select (select count(*) from gateway_members m join nodes n on n.node = m.node and n.session = m.session where n.expires_at > now())::int as members,
      (select count(*) from gateway_leases l join nodes n on n.node = l.node and n.session = l.session
       where n.expires_at > now() and starts_with(l.unit, 'shared:'))::int as shards`);
  if ((held.reporting > 0 && held.holding === 0) || (leased.members > 0 && leased.shards === 0)) {
    // Keep the first missing observation across watcher-node handovers. A finding's confirmMs only delays email:
    // it still opens immediately, and can be emailed after recovery while waiting for RESOLVE_MS.
    const { rows: [missing] } = await db.query(`
      insert into ops_state (key, value, updated_at) values ('gateway_missing_since', '', $1)
      on conflict (key) do update set value = ops_state.value returning updated_at`, [now]);
    const since = new Date(missing.updated_at);
    if (now.getTime() - since.getTime() > THRESHOLDS.gatewayMissingGraceMs) findings.push({
      key: "gateway:missing", check: "gateway_missing", severity: "critical",
      summary: "No live node holds the shared Discord gateway: bots hear no messages",
      detail: { liveNodes: held.reporting, since: since.toISOString() },
    });
  } else {
    await db.query("delete from ops_state where key = 'gateway_missing_since'");
  }
  return findings;
}

/** Recent shedding, counted per bot; a flood is a product signal, never a platform page. */
async function overloads(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`select o.*, d.name from bot_overloads o left join discord_bots d using (bot)
    where o.last_at > now() - interval '1 hour'`);
  return rows.map(row => ({ key: `bot_overloaded:${row.bot}`, check: "bot_overloaded", severity: "warn",
    summary: `@${row.name ?? row.bot}: ${row.dropped} events skipped during a flood`,
    detail: { bot: row.bot, dropped: Number(row.dropped), since: row.first_at, lastAt: row.last_at } }));
}

/**
 * The inbox's health. Events of bots whose own Discord app can't be used now (needs a new token, disabled, deleted)
 * are left out of every count: they fail because of that app, which app_status reports as the owner's to fix, and the
 * dispatcher no longer retries them (src/app/dispatcher.ts); how many there were is in the detail. Everything else, a
 * database or a node of ours failing included, counts. A single hot bot is a product signal while the remainder
 * stays below the platform threshold.
 */
async function inbox(db: Db): Promise<Finding[]> {
  const { stale, confirmMin, attempts } = THRESHOLDS.inbox;
  const { rows: [row] } = await db.query(`
    with recent as (
      select i.*, case when not exists (
        select 1 from jsonb_array_elements(i.events) e where e->>'bot' is distinct from i.events->0->>'bot'
      ) then i.events->0->>'bot' end as bot, exists (
        select 1 from discord_bots d join discord_apps a on a.application_id = d.app
        where d.bot = i.events->0->>'bot' and a.status <> 'ready') as app_down
      from event_inbox i where done_at is null or (dropped is not null and done_at > now() - interval '1 hour')),
    per_bot as (
      select bot, count(*) filter (where done_at is null and created_at < now() - interval '2 minutes')::int as stale,
        count(*) filter (where dropped is not null and done_at > now() - interval '1 hour')::int as dropped
      from recent where not app_down and bot is not null group by bot)
    select (select coalesce(jsonb_agg(jsonb_build_object('bot', p.bot, 'name', d.name, 'stale', p.stale, 'dropped', p.dropped)), '[]'::jsonb)
      from per_bot p left join discord_bots d on d.bot = p.bot) as bots,
      count(*) filter (where not app_down and done_at is null and created_at < now() - interval '2 minutes')::int as stale,
      count(*) filter (where not app_down and done_at is null and attempts >= $1)::int as retrying,
      coalesce(max(attempts) filter (where not app_down and done_at is null), 0)::int as max_attempts,
      count(*) filter (where not app_down and dropped is not null and done_at > now() - interval '1 hour')::int as dropped,
      min(created_at) filter (where not app_down and done_at is null) as oldest,
      count(*) filter (where app_down and (done_at is null or dropped is not null))::int as own_app_down
    from recent`, [attempts]);
  const findings: Finding[] = [];
  const oldest = row.oldest ? (row.oldest as Date).toISOString() : null;
  const left = row.own_app_down ? { ownAppDown: row.own_app_down } : {};
  // A hot bot is a product signal only while the rest stays below the platform threshold. Multi-bot rows stay platform-wide.
  // A flood, not a stray drop: one event of ours given up on is still a platform fault (#198).
  const dominant = (field: "stale" | "dropped", threshold: number, floor = 0) =>
    (row.bots as { bot: string; name: string | null; stale: number; dropped: number }[])
      .find(bot => bot[field] >= Math.max(floor, row[field] * 0.8) && row[field] - bot[field] < threshold);
  if (row.stale >= stale) {
    const bot = dominant("stale", stale);
    findings.push(bot
      ? { key: `inbox:backlog:${bot.bot}`, check: "inbox_backlog", severity: "warn", class: "product_signal", confirmMs: confirmMin * 60_000, summary: `@${bot.name ?? bot.bot}: ${bot.stale} events pending over 2 minutes`, detail: { bot: bot.bot, stale: bot.stale, total: row.stale, remainder: row.stale - bot.stale, oldest, ...left } }
      : { key: "inbox:backlog", check: "inbox_backlog", severity: "critical", confirmMs: confirmMin * 60_000, summary: `Event inbox: ${row.stale} events pending over 2 minutes`, detail: { stale: row.stale, oldest, ...left } });
  }
  if (row.retrying > 0) findings.push({ key: "inbox:retries", check: "inbox_retries", severity: "warn", summary: `Event inbox: ${row.retrying} events retried ${attempts}+ times (max ${row.max_attempts})`, detail: { retrying: row.retrying, maxAttempts: row.max_attempts, oldest, ...left } });
  if (row.dropped > 0) {
    const bot = dominant("dropped", 1, 20);
    findings.push(bot
      ? { key: `inbox:dropped:${bot.bot}`, check: "inbox_dropped", severity: "warn", class: "product_signal", summary: `@${bot.name ?? bot.bot}: ${bot.dropped} events given up on in the last hour`, detail: { bot: bot.bot, dropped: bot.dropped, total: row.dropped, remainder: row.dropped - bot.dropped, ...left } }
      : { key: "inbox:dropped", check: "inbox_dropped", severity: "critical", summary: `Event inbox: ${row.dropped} events given up on in the last hour`, detail: { dropped: row.dropped, ...left } });
  }
  return findings;
}

async function builder(db: Db): Promise<Finding[]> {
  const { windowMin, errors, users, turnErrors } = THRESHOLDS.builder;
  const wide = THRESHOLDS.platformWide;
  const { rows } = await db.query(`
    select subject as tool, count(*)::int as n, count(distinct detail->>'owner')::int as users, (array_agg(detail->>'error' order by id desc))[1] as example,
      (array_agg(distinct detail->>'owner') filter (where detail->>'owner' is not null))[1:${MAX_PEOPLE}] as people
    from ops_events where kind = 'builder_tool_error' and at > now() - make_interval(mins => $1)
      -- A call the tool refused for what it asked (a 4xx: src/api/builder.ts recordToolErrors) is no fault of the tool's: builder_mistakes.
      and not coalesce((detail->>'refused')::boolean, false)
    group by 1 having count(*) >= $2 and count(distinct detail->>'owner') >= $3`, [windowMin, errors, users]);
  const findings: Finding[] = rows.map(row => ({
    key: `builder_tool:${row.tool}`, check: "builder_tool", severity: "warn",
    summary: `camel-builder tool ${row.tool}: ${row.n} errors for ${row.users} people in ${windowMin} min`, detail: { tool: row.tool, errors: row.n, users: row.users, people: row.people ?? [], example: row.example },
  }));
  findings.push(...await builderMistakes(db));
  // Today's failed turns (UTC), the provider's refusals told apart: those are its safety filter, not our failures.
  const { rows: turns } = await db.query(`
    select e.subject, u.name, e.detail, e.at > now() - make_interval(mins => $1) as recent, e.at > now() - make_interval(mins => $2) as wide
    from ops_events e left join users u on u.id = e.subject
    where e.kind = 'builder_turn_error' and e.at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc' order by e.id desc`, [windowMin, wide.windowMin]);
  const failed = turns.filter(row => row.recent && !turnRefused(row.detail));
  if (failed.length >= turnErrors) {
    const people = new Set(failed.map(row => row.subject)).size;
    findings.push({ key: "builder_turns", check: "builder_turns", severity: "warn", summary: `camel-builder: ${failed.length} turns failed for ${people} people in ${windowMin} min`, detail: { failed: failed.length, users: people, people: [...new Set(failed.map(row => row.subject as string))].slice(0, MAX_PEOPLE), example: failed[0].detail?.error ?? null } });
  }
  // Failing for everyone (THRESHOLDS.platformWide): ours, and emailed. The tries are the messages people sent then.
  const failedWide = failed.filter(row => row.wide);
  const peopleWide = new Set(failedWide.map(row => row.subject)).size;
  if (failedWide.length >= wide.failures && peopleWide >= wide.bots) {
    const { rows: [sent] } = await db.query("select count(*)::int as n from ops_events where kind = 'builder_send' and at > now() - make_interval(mins => $1)", [wide.windowMin]);
    if (failedWide.length >= wide.rate * Math.max(sent.n, failedWide.length)) {
      findings.push({
        key: "builder_turns:wide", check: "builder_turns", severity: "critical", class: "platform_fault",
        summary: `camel-builder failing for everyone: ${failedWide.length} turns failed for ${peopleWide} people in ${wide.windowMin} min (${sent.n} messages sent)`,
        detail: { failed: failedWide.length, users: peopleWide, people: [...new Set(failedWide.map(row => row.subject as string))].slice(0, MAX_PEOPLE), sent: sent.n, example: failedWide[0].detail?.error ?? null },
      });
    }
  }
  // One per person and day, and only once; a product_signal, so the digest lists it and counts the day's blocked turns.
  const day = new Date().toISOString().slice(0, 10);
  const refused = new Map<string, { name: string | null; n: number; recent: boolean }>();
  for (const row of turns.filter(row => turnRefused(row.detail))) {
    const entry = refused.get(row.subject) ?? { name: row.name ?? null, n: 0, recent: false };
    entry.n++;
    entry.recent ||= row.recent;
    refused.set(row.subject, entry);
  }
  for (const [user, entry] of refused) {
    if (!entry.recent) continue;
    findings.push({
      key: `builder_refusals:${user}:${day}`, check: "builder_refusals", severity: "warn", once: true,
      summary: `camel-builder: the model provider blocked ${entry.n} of ${entry.name ?? user}'s requests today (safety filter)`, detail: { user, blocked: entry.n }, hits: entry.n,
    });
  }
  return findings;
}

/**
 * camel-builder's mistakes as a rate: the tool calls refused for what they asked (a 4xx the tool answered: a preview as
 * Alex of a command that needs Manage Server, a schedule the bot never set, a tool or command it named wrong), against
 * the messages people sent it in the same window. The builder_tool check leaves these out (#213): they are no fault of
 * the tool's, but many of them are the builder's prompt or its tools' descriptions misleading it.
 */
async function builderMistakes(db: Db): Promise<Finding[]> {
  const { windowMin, calls, rate } = THRESHOLDS.builderMistakes;
  const { rows: [row] } = await db.query(`
    select count(*) filter (where kind = 'builder_tool_error')::int as n, count(*) filter (where kind = 'builder_send')::int as sends,
      count(distinct detail->>'owner') filter (where kind = 'builder_tool_error')::int as users,
      (array_agg(distinct detail->>'owner') filter (where kind = 'builder_tool_error' and detail->>'owner' is not null))[1:${MAX_PEOPLE}] as people,
      (array_agg(subject || ': ' || coalesce(detail->>'error', '') order by id desc) filter (where kind = 'builder_tool_error'))[1] as example
    from ops_events where at > now() - make_interval(mins => $1)
      and (kind = 'builder_send' or kind = 'builder_tool_error' and coalesce((detail->>'refused')::boolean, false))`, [windowMin]);
  if (!row || row.n < calls || row.n < rate * row.sends) return [];
  const { rows: tools } = await db.query(`
    select subject as tool, count(*)::int as n from ops_events
    where kind = 'builder_tool_error' and coalesce((detail->>'refused')::boolean, false) and at > now() - make_interval(mins => $1)
    group by 1 order by 2 desc, 1 limit 5`, [windowMin]);
  const share = row.sends ? Math.round(100 * row.n / row.sends) : 100;
  return [{
    key: "builder_mistakes", check: "builder_mistakes", severity: "warn",
    summary: `camel-builder: ${row.n} tool calls refused for what they asked, for ${row.users} people, against ${row.sends} messages in ${windowMin} min (${share}%; most: ${tools.map(entry => `${entry.tool} ${entry.n}`).join(", ")})`,
    detail: { calls: row.n, sends: row.sends, percent: share, users: row.users, people: row.people ?? [], tools: Object.fromEntries(tools.map(entry => [entry.tool, entry.n])), example: row.example },
  }];
}

/** Whether a builder_turn_error event is the provider refusing the turn (flagged when recorded; older ones by their error). */
const turnRefused = (detail: { refusal?: boolean; error?: string } | null | undefined) => !!detail && (detail.refusal === true || providerRefusal(detail.error));

/**
 * Failed camel-builder turns (stopReason error, or refusal) of people who sent a message lately, from their histories in
 * camelRun, as `builder_turn_error` events (once each; `refusal` when the provider refused it), or `builder_budget` when
 * their end-user credit stopped it. Bounded: the 20 latest such people, 20 messages each.
 */
async function recordBuilderTurnErrors(db: Db, camelRun: CamelRun) {
  const { rows } = await db.query(`
    select distinct on (s.subject) s.subject as owner, a.agent from ops_events s join builder_agents a on a.owner = s.subject
    where s.kind = 'builder_send' and s.at > now() - interval '15 minutes' order by s.subject, s.id desc limit 20`);
  const since = Date.now() - 20 * 60_000;
  for (const row of rows) {
    const page = await camelRun.history(row.agent, 20, AbortSignal.timeout(10_000)).catch(() => null);
    const messages = (page?.entries ?? []).map(entry => entry.message);
    for (const message of messages) {
      const stopReason: string | undefined = message?.stopReason;
      if (message?.role !== "assistant" || (stopReason !== "error" && stopReason !== "refusal") || typeof message.timestamp !== "number" || message.timestamp < since) continue;
      // camelRun's end-user credit stopped it: the person's day used up (the chat says so), not a failed turn.
      const kind = refusedAtStart(message.errorMessage) === "budget" ? "builder_budget" : "builder_turn_error";
      const { rowCount } = await db.query("select 1 from ops_events where kind = $3 and subject = $1 and detail->>'ts' = $2", [row.owner, String(message.timestamp), kind]);
      if (!rowCount) await opsEvent(db, kind, row.owner, kind === "builder_budget" ? { ts: String(message.timestamp) } : {
        ts: String(message.timestamp), error: clip(message.errorMessage ?? stopReason, 300), refusal: providerRefusal(message.errorMessage, stopReason),
      });
    }
  }
}

async function http5xx(db: Db): Promise<Finding[]> {
  const { windowMin, count } = THRESHOLDS.http5xx;
  const { rows } = await db.query(`
    select detail->>'route' as route, count(*)::int as n from ops_events
    where kind = 'http_5xx' and at > now() - make_interval(mins => $1) group by 1 order by n desc`, [windowMin]);
  const total = rows.reduce((sum, row) => sum + row.n, 0);
  if (total < count) return [];
  return [{ key: "http_5xx", check: "http_5xx", severity: "warn", summary: `API: ${total} 5xx responses in ${windowMin} min (top: ${rows[0].route})`, detail: { total, routes: rows.slice(0, 5) } }];
}

async function funnel(db: Db): Promise<Finding[]> {
  const { afterMin, untilMin } = THRESHOLDS.funnel;
  const { rows } = await db.query(`
    select u.id, u.name, u.created_at, u.signup_ref, ${AFTER_SIGNUP_COLUMNS("$3")} from users u
    where u.created_at < now() - make_interval(mins => $1) and u.created_at > now() - make_interval(mins => $2)
      -- camel-builder from anywhere: the web, Discord DMs (builder_dm_turns) or the ChatGPT app (MCP); builder_sends
      -- holds every message let through (Builder.admit) for a day, and predates ops_events' builder_send.
      and not exists (select 1 from ops_events e where e.kind = 'builder_send' and e.subject = u.id)
      and not exists (select 1 from builder_sends s where s.source <> 'heal' and s.owner = u.id)
      and not exists (select 1 from builder_dm_turns t where t.owner = u.id)
      and not exists (select 1 from app_bots b where b.owner = u.id)`, [afterMin, untilMin, [...CREATE_FLOW_STEPS]]);
  return rows.map(row => {
    const after = afterSignupOf(row);
    return {
      key: `funnel:${row.id}`, check: "funnel_drop", severity: "warn", once: true,
      summary: `New user ${row.name} has not built anything ${afterMin} min after signing up${row.signup_ref ? ` (ref ${row.signup_ref})` : ""}; ${stoppedAt(after).text}`,
      // flowStep: the furthest create-flow step they reached (src/shared/create-flow-steps.ts); null: the page never said.
      // The rest: how the account was made and what happened after (src/ops/after-signin.ts), `stopped` its code.
      detail: { user: row.id, signedUpAt: (row.created_at as Date).toISOString(), ref: row.signup_ref, flowStep: after.flowStep, ...afterSignupDetail(after) },
    };
  });
}

/**
 * Sign-in failing, from the callback's signin_failed and signin_completed events. Failures with nobody signing in is
 * sign-in broken for whoever tries: critical. With some signing in, a warn once failures are most of the tries (one
 * step failing for some). Only failures after a round trip to Discord count (the token, me and save steps): anyone can
 * call the callback, so its callback and state steps' failures may be bots or garbage, and a cancelled sign-in (the
 * callback step) is someone backing out, not our failure.
 */
async function signinFailures(db: Db): Promise<Finding[]> {
  const { windowMin, failures, rate } = THRESHOLDS.signinFailures;
  const { rows } = await db.query(`
    select coalesce(subject, 'signin_failed') as code, count(*)::int as n, (array_agg(detail order by id desc))[1] as example,
      (select count(*)::int from ops_events where kind = 'signin_completed' and at > now() - make_interval(mins => $1)) as completed
    from ops_events where kind = 'signin_failed' and detail->>'stage' in ('token', 'me', 'save') and at > now() - make_interval(mins => $1)
    group by 1 order by n desc, max(id) desc`, [windowMin]);
  const failed = rows.reduce((sum, row) => sum + row.n, 0);
  if (failed < failures) return [];
  const completed: number = rows[0].completed;
  if (completed > 0 && failed / (failed + completed) <= rate) return [];
  // The most common code's latest: where it failed, and what Discord said (invalid_client: our client secret).
  const top = rows[0], seen = top.example ?? {};
  const example = { stage: seen.stage ?? null, status: seen.status ?? null, discordError: seen.discordError ?? null, ...(seen.error ? { error: clip(seen.error, 200) } : {}) };
  return [{
    key: "signin_failures", check: "signin_failures", severity: completed ? "warn" : "critical",
    summary: `Sign-in: ${completed ? `${failed} of ${failed + completed} failed` : `${failed} failed, none succeeded`} in ${windowMin} min (top: ${[top.code, example.discordError ?? example.status].filter(part => part != null).join(", ")})`,
    detail: { failed, completed, byCode: Object.fromEntries(rows.map(row => [row.code, row.n])), example },
  }];
}

/**
 * Sign-ups gone quiet: no new account outside the team (queries.ts' TEAM_SQL) in the last `quietHours`, while those
 * clock hours of the last `days` days averaged `expected` or more. Only days whose hours came after the first account
 * count (before it there was no product to sign up to), and it waits for `minDays` of them. At 4 expected, none by
 * chance is about 2% (e^-4); at night fewer are expected, so a night's lull doesn't fire. One per quiet spell, keyed by
 * the last sign-up, and one-off: a usual count that dips and comes back while it stays quiet never opens it again, and
 * it closes quietly once someone signs up.
 */
export async function signupsQuiet(db: Db, now = new Date(), team: string[] = []): Promise<Finding[]> {
  const { quietHours, expected, days, minDays } = THRESHOLDS.signupsQuiet;
  // Day k's hours: from k days and quietHours before now, to k days before now.
  const { rows: [row] } = await db.query(`
    with outside as (select u.created_at from users u where not ${Q.TEAM_SQL("u.id")} and u.created_at <= $2::timestamptz),
    past as (
      select (select count(*)::int from outside o
        where o.created_at > $2::timestamptz - make_interval(hours => 24 * k + $3) and o.created_at <= $2::timestamptz - make_interval(hours => 24 * k)) as n
      from generate_series(1, $4::int) k where $2::timestamptz - make_interval(hours => 24 * k + $3) >= (select min(created_at) from outside)
    )
    select (select max(created_at) from outside) as last,
      (select count(*)::int from outside where created_at > $2::timestamptz - make_interval(hours => $3)) as recent,
      (select count(*)::int from past) as days, (select coalesce(sum(n), 0)::int from past) as total`, [team, now, quietHours, days]);
  if (!row.last || row.recent > 0 || row.days < minDays || row.total / row.days < expected) return [];
  const last = (row.last as Date).toISOString(), usual = row.total / row.days;
  return [{
    key: `signups_quiet:${last}`, check: "signups_quiet", severity: "warn", once: true,
    summary: `No sign-ups in ${quietHours} h; usually ~${Math.round(usual)} by now (last ${last.slice(0, 16).replace("T", " ")} UTC)`,
    detail: { lastSignupAt: last, quietHours, usual: Math.round(usual * 10) / 10, days: row.days },
  }];
}

async function budget(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`
    select e.subject, u.name, max(e.at) as at, max((e.detail->>'dailyUsd')::numeric) as usd,
      (select count(*)::int from ops_events d where d.kind = 'builder_budget' and d.subject = e.subject and d.at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc') as hits
    from ops_events e left join users u on u.id = e.subject
    where e.kind = 'builder_budget' and e.at > now() - interval '15 minutes' group by 1, 2`);
  return rows.map(row => ({
    key: `budget:${row.subject}:${(row.at as Date).toISOString().slice(0, 10)}`, check: "builder_budget", severity: "warn", once: true,
    summary: `${row.name ?? row.subject} hit today's camel-builder budget${row.usd ? ` ($${Number(row.usd)})` : ""}`, detail: { user: row.subject }, hits: row.hits as number,
  }));
}

async function drains(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`
    select id, node, (detail->>'ms')::int as ms, at from ops_events
    where kind = 'drain' and (detail->>'ms')::int > $1 and at > now() - interval '15 minutes'`, [THRESHOLDS.drainMs]);
  return rows.map(row => ({
    key: `drain:${row.id}`, check: "slow_drain", severity: "warn", once: true,
    summary: `Node ${row.node} took ${Math.round(row.ms / 1000)} s to drain`, detail: { node: row.node, ms: row.ms },
  }));
}

/**
 * camelRun's spend this month at `warn` or `critical` of the cap: one finding per month and level, with the daily pace and
 * the day it would reach the cap at that pace. One-off: it opens (and emails) once, and closes quietly when the month turns.
 */
export async function camelRunSpend(db: Db, now = new Date()): Promise<Finding[]> {
  const spend = await external<{ month: string; spentUsd: number; capUsd: number }>(db, "camelrun_spend");
  const month = now.toISOString().slice(0, 7);
  if (!spend || spend.month !== month || !(spend.capUsd > 0)) return [];
  const { warn, critical } = THRESHOLDS.camelRunSpend;
  const share = spend.spentUsd / spend.capUsd;
  if (share < warn) return [];
  const level = share >= critical ? critical : warn;
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const days = Math.max((now.getTime() - start) / 86_400_000, 1 / 24);
  const pace = spend.spentUsd / days;
  const left = Math.max(spend.capUsd - spend.spentUsd, 0);
  const capAt = pace > 0 ? new Date(now.getTime() + (left / pace) * 86_400_000) : null;
  const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const usd = (value: number) => `$${value.toFixed(2)}`;
  return [{
    key: `camelrun_spend:${month}:${Math.round(level * 100)}`, check: "camelrun_spend", severity: level === critical ? "critical" : "warn", once: true,
    ...(level === critical ? {} : { class: "product_signal" as const }),
    summary: `camelRun spend this month: ${usd(spend.spentUsd)} of the ${usd(spend.capUsd)} cap (${Math.round(share * 100)}%), ${usd(pace)} a day; ${left === 0 ? "at the cap: model calls are refused" : capAt && capAt.getTime() < monthEnd ? `reaches the cap about ${capAt.toISOString().slice(0, 10)}` : "on pace to stay under it this month"}`,
    detail: { month, spentUsd: Math.round(spend.spentUsd * 100) / 100, capUsd: spend.capUsd, share: Math.round(share * 1000) / 1000, dailyUsd: Math.round(pace * 100) / 100, capAt: capAt?.toISOString() ?? null },
  }];
}

/**
 * camelRun's busy agents (the UTC day's peak) at `warn` or `critical` of the tenant's limit: past it, builder turns and
 * bots' agents get 429 BUSY_AGENT_LIMIT. One finding per day and level, closed quietly when the day turns.
 */
export async function camelRunBusy(db: Db, now = new Date()): Promise<Finding[]> {
  const read = await external<{ day: string; busy: number; peak: number; limit: number | null }>(db, "camelrun_busy");
  const day = now.toISOString().slice(0, 10);
  // No limit (camelRun's internal tier): the peak is kept, and nothing to warn of.
  if (!read || read.day !== day || read.limit === null || !(read.limit > 0)) return [];
  const { warn, critical } = THRESHOLDS.camelRunBusy;
  const share = read.peak / read.limit;
  if (share < warn) return [];
  const level = share >= critical ? critical : warn;
  return [{
    key: `camelrun_busy:${day}:${Math.round(level * 100)}`, check: "camelrun_busy", severity: level === critical ? "critical" : "warn", once: true,
    ...(level === critical ? {} : { class: "product_signal" as const }),
    summary: `camelRun busy agents peaked at ${read.peak} of the tenant's ${read.limit} today (${Math.round(share * 100)}%); past it, turns get 429 BUSY_AGENT_LIMIT`,
    detail: { day, peak: read.peak, busy: read.busy, limit: read.limit, share: Math.round(share * 1000) / 1000 },
  }];
}

/** Runs camelRun refused for the tenant's busy agents at once (ops_events busy_agent_limit) in the window. */
export async function camelRunBusyRefused(db: Db): Promise<Finding[]> {
  const { windowMin, critical } = THRESHOLDS.camelRunBusyRefused;
  const { rows: [row] } = await db.query(`
    select count(*)::int as n, count(distinct subject)::int as subjects, array_agg(distinct coalesce(detail->>'where', '?') order by coalesce(detail->>'where', '?')) as wheres
    from ops_events where kind = 'busy_agent_limit' and at > now() - make_interval(mins => $1)`, [windowMin]);
  if (!row?.n) return [];
  return [{
    key: "camelrun_busy_refused:limit", check: "camelrun_busy_refused", severity: row.n >= critical ? "critical" : "warn",
    summary: `camelRun refused ${row.n} run${row.n === 1 ? "" : "s"} in ${windowMin} min for the tenant's busy agents at once (BUSY_AGENT_LIMIT), for ${row.wheres.join(", ")}: people were told it's busy. camelRun's limit for the tenant needs raising`,
    detail: { refused: row.n, subjects: row.subjects, where: row.wheres, windowMin },
  }];
}

/** Who has bought credits, and since when: real purchases granted and not refunded. Credits granted as a gift or a referral aren't bought. */
const PAYING_SQL = `select owner, min(granted_at) as since from credit_purchases where granted_at is not null and not test and not deleted group by owner`;

/** A builder_turn_error that is the person's credit, not a failure. As refusedAtStart reads them, on the clipped text the event keeps. */
const CREDIT_TURN_SQL = `detail->>'error' ~ '^(This end user|This agent has reached its spend limit)'`;

/**
 * Someone who bought credits held back by a limit, from what is on record, after their first purchase: camel-builder's
 * budget, a turn stopped for credit, a voice call refused, their bot's breaker tripped, their bot's events out of wall
 * or CPU time. It opens within `windowMin` of a hit, once per person, signal and UTC day, and is emailed as a platform
 * fault: our first paying customer was stopped for hours at a cap and nothing said so. `hits`: the day's, but for
 * wall and cpu, the window's (bot_events is too big to count a day of on every round).
 */
export async function payingPersonLimited(db: Db): Promise<Finding[]> {
  const { windowMin } = THRESHOLDS.payingLimited;
  const wallCpu = await withClickHouseFallback(
    db,
    "paying_person_limited",
    ch => readClickHouseWallCpuEvents(ch, { windowMin }),
    async () => null,
  );
  const botEventsBranch = wallCpu !== null
    ? `union all select b.owner, e.reason, e.at
       from unnest($2::text[], $3::text[], $4::timestamptz[]) as e(bot, reason, at) join app_bots b using (bot), day
       where e.at > day.recent`
    : `union all select b.owner, e.reason, e.at from bot_events e join app_bots b using (bot), day
       where e.at > day.recent and not e.ok and e.reason in ('wall', 'cpu')`;
  const params = wallCpu !== null
    ? [windowMin, wallCpu.map(e => e.bot), wallCpu.map(e => e.reason), wallCpu.map(e => e.at)]
    : [windowMin];
  const { rows } = await db.query(`
    with day as (select date_trunc('day', now() at time zone 'utc') at time zone 'utc' as start, now() - make_interval(mins => $1) as recent),
    paying as (${PAYING_SQL}),
    hits as (
      select e.subject as owner, 'builder_budget' as signal, e.at from ops_events e, day
      where e.kind = 'builder_budget' and e.at >= day.start
      union all select e.subject, 'builder_credit', e.at from ops_events e, day
      where e.kind = 'builder_turn_error' and e.at >= day.start and e.${CREDIT_TURN_SQL}
      union all select b.owner, 'voice_refused', e.at from ops_events e join app_bots b on b.bot = e.subject, day
      where e.kind = 'voice_session_refused' and e.at >= day.start
      union all select b.owner, 'moderation_breaker', m.tripped_at from moderation_breakers m join app_bots b using (bot), day
      where m.tripped_at >= day.start
      ${botEventsBranch}
    )
    select h.owner, u.name, h.signal, count(*)::int as hits, max(h.at) as last_at, p.since
    from hits h join paying p using (owner) left join users u on u.id = h.owner, day
    where h.at >= p.since group by 1, 2, 3, p.since, day.recent having max(h.at) > day.recent order by 1, 3`, params);
  const today = new Date().toISOString().slice(0, 10);
  return rows.map(row => ({
    key: `paying_person_limited:${row.owner}:${row.signal}:${today}`, check: "paying_person_limited", severity: "critical", once: true, hits: row.hits as number,
    summary: `${row.name ?? row.owner}, who bought credits, was held back: ${row.signal} ${row.hits} time${row.hits === 1 ? "" : "s"} today`,
    detail: { user: row.owner, signal: row.signal, hits: row.hits, lastAt: (row.last_at as Date).toISOString(), bought: (row.since as Date).toISOString() },
  }));
}

/** Bots whose database, as of its latest snapshot, is at THRESHOLDS.botStorage.warn of DEFAULT_LIMITS.maxBytes: past the cap their writes fail. */
export async function botStorage(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`
    with storage_totals as (${STORAGE_TOTALS_SQL})
    select b.bot, d.name, s.bytes, b.owner, s.largest
    from storage_totals s join app_bots b using (bot)
    left join discord_bots d using (bot)
    where s.bytes >= $1`, [Math.floor(THRESHOLDS.botStorage.warn * DEFAULT_LIMITS.maxBytes)]);
  return rows.map(row => {
    const mb = Math.round(Number(row.bytes) / 1048576);
    return {
      key: `bot_storage:${row.bot}`, check: "bot_storage", severity: "warn",
      summary: `@${row.name ?? row.bot}: its databases total ${mb} MB; largest store ${Math.round(Number(row.largest) / 1048576)} MB of ${DEFAULT_LIMITS.maxBytes / 1048576} MB per store`,
      detail: { bot: row.bot, owner: row.owner, bytes: Number(row.bytes), max: DEFAULT_LIMITS.maxBytes },
    };
  });
}

/**
 * The digest's line: yesterday's (UTC) limit hits by limit, the 5 that held back the most people first. From limit_hits
 * (src/ops/limit-hits.ts), the budget and credit events, and events out of wall or CPU time. `serious`: people with a
 * live bot who used camel-builder on at least LIMITS_SERIOUS_DAYS of the last 30 days. `paying`: as PAYING_SQL.
 */
export async function limitsYesterday(db: Db, now = new Date()): Promise<string> {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end.getTime() - 86_400_000);
  const { rows } = await db.query(`
    with hits as (
      select h."limit", h.n, coalesce(h.owner, b.owner) as owner
      from ops_events e cross join lateral jsonb_to_recordset(e.detail->'hits') as h("limit" text, bot text, owner text, n int) left join app_bots b on b.bot = h.bot
      where e.kind = 'limit_hits' and e.at >= $1 and e.at < $2
      union all select 'builder_budget', 1, subject from ops_events where kind = 'builder_budget' and at >= $1 and at < $2
      union all select 'builder_budget', 1, subject from ops_events where kind = 'builder_turn_error' and at >= $1 and at < $2 and ${CREDIT_TURN_SQL}
      union all select 'event_' || e.reason, 1, b.owner from bot_events e left join app_bots b using (bot) where e.at >= $1 and e.at < $2 and not e.ok and e.reason in ('wall', 'cpu')
    ), people as (select distinct owner from hits where owner is not null),
    serious as (
      select p.owner from people p where exists (select 1 from app_bots a join bot_releases r using (bot) where a.owner = p.owner)
        and (select count(distinct d.day) from builder_daily d where d.owner = p.owner and d.day > $2::timestamptz::date - 30) >= $3
    ), paying as (${PAYING_SQL})
    select h."limit", sum(h.n)::int as hits, count(distinct h.owner)::int as people,
      count(distinct h.owner) filter (where s.owner is not null)::int as serious, count(distinct h.owner) filter (where p.owner is not null)::int as paying
    from hits h left join serious s using (owner) left join paying p using (owner)
    group by 1 order by people desc, hits desc limit 5`, [start, end, LIMITS_SERIOUS_DAYS]);
  return `Limits yesterday: ${rows.map(row => `${row.limit} ${row.hits} (${row.people} ${row.people === 1 ? "person" : "people"}, ${row.serious} serious, ${row.paying} paying)`).join(" · ") || "none"}`;
}

/**
 * The shared app's server count at THRESHOLDS.guilds.warn or more: time to request verification (unverified apps stop
 * at the cap). Nothing once Discord has verified it: the cap is gone.
 */
export async function guilds(db: Db): Promise<Finding[]> {
  const read = await external<{ count: number; verified?: boolean | null; at: string }>(db, "guild_count");
  const { warn, critical, cap } = THRESHOLDS.guilds;
  if (!read || read.verified === true || read.count < warn) return [];
  return [{
    key: "guilds:shared", check: "guild_count", severity: read.count >= critical ? "critical" : "warn", ...(read.count >= critical ? { class: "platform_fault" as const } : {}),
    summary: `The camel app is in ${read.count} servers: request Discord verification (unverified apps can't join more than ${cap})`,
    detail: { count: read.count, cap, readAt: read.at },
  }];
}

/**
 * The shared app's busiest gateway shard at THRESHOLDS.sharedShards.warn servers or more (`discord_guilds`, installed):
 * Discord closes a shard past `limit` with 4011 and it stays dark, so SHARED_SHARD_COUNT (cloudflare-worker/wrangler.jsonc)
 * goes up before then. Nothing without a count (a Node deploy).
 */
export async function sharedShards(db: Db, count?: number): Promise<Finding[]> {
  if (!count) return [];
  const { warn, critical, limit } = THRESHOLDS.sharedShards;
  const { rows: [busiest] } = await db.query<{ shard: number; guilds: number }>(`
    select ((guild::bigint >> 22) % $1)::int as shard, count(*)::int as guilds
    from discord_guilds where installed and guild ~ '^[0-9]{1,19}$'
    group by 1 order by 2 desc, 1 limit 1`, [count]);
  if (!busiest || busiest.guilds < warn) return [];
  const { shard, guilds } = busiest;
  return [{
    key: "shards:shared", check: "shared_shards", severity: guilds >= critical ? "critical" : "warn",
    ...(guilds >= critical ? { class: "platform_fault" as const } : {}),
    summary: `The camel app's gateway shard ${shard} of ${count} is in ${guilds} servers: Discord refuses a shard past ${limit} (4011), so raise SHARED_SHARD_COUNT and deploy`,
    detail: { shards: count, shard, guilds, limit },
  }];
}

/** The shared app nearing Discord's privileged-intent review line (THRESHOLDS.reach): apply for the review in time. */
export async function reach(db: Db): Promise<Finding[]> {
  const { warn, critical, review } = THRESHOLDS.reach;
  const { users, guilds } = await Q.reachableUsers(db);
  if (users < warn) return [];
  return [{
    key: "reach:shared", check: "privileged_intents", severity: users >= critical ? "critical" : "warn", ...(users >= critical ? { class: "platform_fault" as const } : {}),
    summary: `The camel app reaches up to ${users} users in ${guilds} servers: Discord reviews Message Content and Server Members access from ${review}; apply in the Developer Portal (App Verification) before then`,
    detail: { users, guilds, review },
  }];
}

/**
 * Bots added to channels their app can't view (its gateway sent them obfuscated, src/discord/visibility.ts): they hear
 * nothing there while their slash commands work. Someone has to allow View Channel there for the app's role. As the
 * owner notice has them (owner-notices.ts `hiddenProblems`): a paused bot hears nothing anyway, and an app that isn't
 * ready has its own finding and notice.
 */
export async function hiddenChannels(db: Db): Promise<Finding[]> {
  const { rows } = await db.query(`
    select d.bot, d.name, d.app, count(*)::int as n, array_agg(h.channel order by h.since) as channels, min(h.since) as since
    from discord_hidden_channels h
      join discord_bots d on coalesce(d.app, '') = h.app
      join discord_bindings g on g.bot = d.bot and g.guild = h.guild and h.channel = any(g.channels)
      left join app_bots b on b.bot = d.bot
      left join discord_apps a on a.application_id = d.app
    where not coalesce(b.paused, false) and (d.app is null or a.status = 'ready')
    group by 1, 2, 3`);
  return rows.map(row => ({
    key: `hidden_channels:${row.bot}`, check: "hidden_channels", severity: "warn" as const,
    summary: `@${row.name}: added to ${row.n} channel${row.n === 1 ? "" : "s"} ${row.app ? "its own app" : "the camel app"} can't view (private), so it hears nothing there: allow View Channel there for the app`,
    detail: { bot: row.bot, app: row.app ?? null, channels: (row.channels as string[]).slice(0, 10), since: new Date(row.since).toISOString() },
  }));
}

export interface Reconciled {
  opened: Array<{ key: string; summary: string }>;
  resolved: Array<{ key: string; summary: string }>;
}

/** Worsening is measured against the handoff, so small increases cannot ratchet the baseline upwards. */
export function findingWorsened(finding: Finding, baseline: Record<string, unknown> | null): boolean {
  const detail = finding.detail ?? {};
  if (!baseline) return false;
  if (finding.check === "bot_failures") {
    const rate = (d: Record<string, unknown>) => Number(d.failed) / Number(d.events);
    return Number(detail.events) > 0 && rate(detail) + 1e-9 >= rate(baseline) + 0.1;
  }
  if (finding.check === "hidden_channels" && Array.isArray(detail.channels) && Array.isArray(baseline.channels))
    return detail.channels.some(channel => !(baseline.channels as unknown[]).includes(channel));
  if (finding.check === "missing_permissions") return Number(detail.channels) > Number(baseline.channels);
  return false;
}

/** Only successful delivery counts. Failed, unreachable, skipped and pending attempts leave work visible. */
async function waitOnOwner(db: Db) {
  await db.query(`
    update ops_findings f set state = 'waiting_on_owner', waiting_detail = f.detail
    where f.resolved_at is null and f.state = 'open' and f.class in ('user_fault', 'quiet') and (
      (f."check" in ('app_status', 'app_gateway', 'app_loop') and exists (
        select 1 from app_incidents i join owner_notices n on n.incident = i.id
        where i.app = f.detail->>'app' and i.resolved_at is null and n.kind = 'offline' and n.result = 'sent'
          and n.at >= coalesce(f.attention_at, '-infinity'::timestamptz)))
      or (f."check" = 'app_status' and exists (
        select 1 from builder_app_news n join discord_apps a on a.application_id = f.detail->>'app'
        where n.owner = a.owner and n.at >= coalesce(f.attention_at, '-infinity'::timestamptz) and n.key = case when f.detail->>'status' = 'deleted'
          then 'deleted:' || a.application_id else 'needs_token:' || a.application_id || ':' || a.token_generation end))
      or (f."check" in ('missing_permissions', 'hidden_channels') and exists (
        select 1 from permission_notices n where n.bot = f.detail->>'bot' and n.result = 'sent' and n.at >= coalesce(f.attention_at, '-infinity'::timestamptz)
          and (f."check" = 'missing_permissions' and n.permission <> 'View Channel'
              and n.at > now() - interval '7 days' and n.channels @> array(select jsonb_array_elements_text(f.detail->'channelIds'))
            or f."check" = 'hidden_channels' and n.permission = 'View Channel'
              and n.at >= coalesce((f.detail->>'since')::timestamptz, '-infinity'::timestamptz) and n.channels @> array(select jsonb_array_elements_text(f.detail->'channels')))))
      or (f."check" = 'hidden_channels' and not exists (
        select 1 from jsonb_array_elements_text(f.detail->'channels') ch where not exists (
          select 1 from builder_app_news n join app_bots b on b.owner = n.owner
          where b.bot = f.detail->>'bot' and n.at >= coalesce(f.attention_at, '-infinity'::timestamptz)
            and n.at >= coalesce((f.detail->>'since')::timestamptz, '-infinity'::timestamptz) and starts_with(n.key, 'hidden:' || b.bot || ':' || ch || ':'))))
      or (f."check" = 'bot_failures' and f.detail->>'example' like '%(50013) Missing Permissions%' and exists (
        select 1 from permission_notices n where n.bot = f.detail->>'bot' and n.result = 'sent'
          and n.at >= coalesce(f.attention_at, '-infinity'::timestamptz) and n.at > now() - interval '60 minutes'))
      or (f."check" = 'moderation_breaker' and exists (
        select 1 from moderation_breakers m where m.bot = f.detail->>'bot' and m.notified_at >= coalesce(f.attention_at, '-infinity'::timestamptz)
          and m.notice like '%: sent%'))
      or (f."check" not in ('app_status', 'app_gateway', 'app_loop', 'missing_permissions', 'hidden_channels', 'moderation_breaker')
        and coalesce(f.attention_at, f.opened_at) < now() - interval '72 hours'))`);
}

/** Keep unresolved rows unique, including those waiting for their owner; close both when the check clears. */
export async function reconcile(db: Db, found: Finding[], resolveMs = RESOLVE_MS): Promise<Reconciled> {
  const opened: Reconciled["opened"] = [];
  for (const finding of found) {
    const { rows: [previous] } = await db.query("select state, severity, class, waiting_detail from ops_findings where key = $1 and resolved_at is null", [finding.key]);
    const abandoned = previous?.class !== "platform_fault" && classOf(finding) !== "platform_fault" && finding.check === "silent_bot" && (
      finding.detail?.serverActive === false || (finding.detail?.ownerActive === false
        && Date.now() - Date.parse(String(finding.detail?.lastEventAt)) > 72 * 3600_000));
    // A quiet server stays abandoned through repeated ticks, even after the normal candidate window expires.
    if (abandoned) {
      const { rowCount } = await db.query(`select 1 from ops_findings where key = $1 and state = 'abandoned'
        and detail->>'lastEventAt' = $2 and not exists (select 1 from ops_findings current where current.key = $1 and current.resolved_at is null)`, [finding.key, finding.detail?.lastEventAt]);
      if (rowCount) continue;
    }
    const worsened = previous?.state === "waiting_on_owner" && (classOf(finding) === "platform_fault"
      || finding.severity === "critical" && previous.severity !== "critical" || findingWorsened(finding, previous.waiting_detail));
    const detail = finding.detail ? JSON.stringify(finding.detail) : null;
    const notifyAfter = finding.confirmMs ?? 0;
    const { rows } = finding.once
      ? await db.query(`
          insert into ops_findings (key, "check", severity, class, summary, detail, notify_resolved, notify_after)
          select $1, $2, $3, $4, $5, $6, false, now() where not exists (select 1 from ops_findings where key = $1)
          returning (xmax = 0) as inserted`, [finding.key, finding.check, finding.severity, classOf(finding), finding.summary, detail])
      : await db.query(`
          insert into ops_findings (key, "check", severity, class, summary, detail, notify_after, hits) values ($1, $2, $3, $4, $5, $6, now() + $7 * interval '1 millisecond', $9)
          on conflict (key) where resolved_at is null do update set last_seen_at = now(), summary = excluded.summary, hits = greatest(ops_findings.hits, excluded.hits),
            -- Who a windowed finding was about (detail.people): every round's of this opening, not only the last window's.
            detail = case when jsonb_typeof(ops_findings.detail->'people') = 'array' and jsonb_typeof(excluded.detail->'people') = 'array'
              then excluded.detail || jsonb_build_object('people', (select coalesce(jsonb_agg(p), '[]') from (select p from (
                select jsonb_array_elements(excluded.detail->'people') as p union select jsonb_array_elements(ops_findings.detail->'people')) u limit ${MAX_PEOPLE}) l))
              else excluded.detail end,
            state = case when $8 then 'open' else ops_findings.state end,
            attention_at = case when $8 then now() else ops_findings.attention_at end,
            waiting_detail = case when $8 then null else ops_findings.waiting_detail end,
            severity = case when excluded.severity = 'critical' then 'critical' else ops_findings.severity end,
            class = case when excluded.class = 'platform_fault' then 'platform_fault' else ops_findings.class end
          returning (xmax = 0) as inserted`, [finding.key, finding.check, finding.severity, classOf(finding), finding.summary, detail, notifyAfter, worsened, finding.hits ?? null]);
    // A one-off opens once, but what it counts goes on: its row hears the count. (Its summary keeps its first words.)
    if (finding.once && finding.hits !== undefined) await db.query("update ops_findings set hits = greatest(hits, $2) where key = $1", [finding.key, finding.hits]);
    if (abandoned) await db.query("update ops_findings set state = 'abandoned', resolved_at = now() where key = $1 and resolved_at is null and class <> 'platform_fault'", [finding.key]);
    if (!abandoned && (rows[0]?.inserted || worsened)) opened.push({ key: finding.key, summary: finding.summary });
  }
  await waitOnOwner(db);
  const { rows: resolved } = await db.query(`
    update ops_findings set state = 'resolved', resolved_at = now()
    where resolved_at is null and not (key = any($1)) and last_seen_at < now() - $2 * interval '1 millisecond'
    returning key, summary`, [found.map(finding => finding.key), resolveMs]);
  return { opened, resolved: resolved.map(row => ({ key: row.key as string, summary: row.summary as string })) };
}

export interface WatcherMail { mailer: Mailer; from: string; to: string[] }

/**
 * Email what is due, platform faults only (the rest wait for the digest): those opened and lasted long enough that were
 * not emailed yet (in the last day), in one email; then those resolved whose opening was emailed,
 * in another. Reopens within six hours are consumed without sending, and don't send a recovery either. Otherwise
 * marked only once sent: a failed send is tried next tick.
 */
export async function notify(db: Db, mail: WatcherMail | undefined, publicUrl?: string): Promise<{ opened: number; resolved: number }> {
  if (!mail) return { opened: 0, resolved: 0 };
  // Consume flaps permanently, but keep the rows for findings/triage/digest. No recovery for an opening not sent.
  await db.query(`
    update ops_findings f set emailed_at = now(), notify_resolved = false
    where f.class = 'platform_fault' and f.emailed_at is null and f.resolved_at is null and f.notify_after <= now()
      and f.opened_at > now() - interval '1 day' and exists (
        select 1 from ops_findings p where p.key = f.key and p.id < f.id
          and p.emailed_at > now() - make_interval(hours => $1))`, [REOPEN_EMAIL_HOURS]);
  const { rows: due } = await db.query(`
    select id, "check", severity, summary, detail, opened_at from ops_findings
    where class = 'platform_fault' and "check" <> 'app_dms_stopped' and emailed_at is null and resolved_at is null and notify_after <= now() and opened_at > now() - interval '1 day' order by severity = 'critical' desc, opened_at`);
  if (due.length) {
    const critical = due.filter(row => row.severity === "critical").length;
    const lines = due.map(row => `- [${row.severity}] ${row.summary}\n    ${row.check}, since ${(row.opened_at as Date).toISOString()}${row.detail ? `\n    ${JSON.stringify(row.detail)}` : ""}`);
    await mail.mailer.send({
      to: mail.to, from: mail.from,
      subject: `[camel-bots ops] ${critical ? "CRITICAL: " : ""}${due.length === 1 ? due[0].summary : `${due.length} new findings`}`,
      text: `${lines.join("\n")}\n\nWhat each means and what to do first: docs/operations/observability.md (camel-bots).\nList: scripts/ops.ts findings${publicUrl ? ` (${publicUrl})` : ""}\n`,
    }, AbortSignal.timeout(15_000));
    await db.query("update ops_findings set emailed_at = now() where id = any($1)", [due.map(row => row.id)]);
  }
  // Send recovery for every emailed opening, regardless of incident duration.
  const { rows: closed } = await db.query(`
    select id, summary, opened_at, resolved_at from ops_findings
    where resolved_at is not null and resolved_emailed_at is null and emailed_at is not null and notify_resolved and resolved_at > now() - interval '1 day'
    order by resolved_at`);
  if (closed.length) {
    const lines = closed.map(row => `- ${row.summary}\n    open ${(row.opened_at as Date).toISOString()} to ${(row.resolved_at as Date).toISOString()}`);
    await mail.mailer.send({
      to: mail.to, from: mail.from,
      subject: `[camel-bots ops] resolved: ${closed.length === 1 ? closed[0].summary : `${closed.length} findings`}`,
      text: `No longer seen for ${RESOLVE_MS / 60_000} minutes:\n${lines.join("\n")}\n`,
    }, AbortSignal.timeout(15_000));
    await db.query("update ops_findings set resolved_emailed_at = now() where id = any($1)", [closed.map(row => row.id)]);
  }
  return { opened: due.length, resolved: closed.length };
}

/** Where to start on a finding: the ops command for what it is about (docs/operations/observability.md has the rest). */
export function fixFor(check: string, detail: Record<string, unknown> | null): string {
  const about = (key: string) => typeof detail?.[key] === "string" ? ` ${detail[key]}` : "";
  switch (check) {
    case "bot_overloaded": case "bot_failures": case "silent_bot": case "mass_moderation": case "moderation_breaker": case "raised_safety_limits": case "missing_permissions": case "hidden_channels": case "bot_storage": return `scripts/ops.ts bot${about("bot")}`;
    case "app_status": case "app_gateway": case "app_loop": return "scripts/ops.ts apps";
    case "app_dms_stopped": return "scripts/ops.ts dms";
    case "funnel_drop": case "signups_quiet": return "scripts/ops.ts signups";
    case "builder_budget": case "builder_refusals": case "paying_person_limited": return `scripts/ops.ts builder${about("user")}`;
    case "inbox_backlog": case "inbox_retries": case "inbox_dropped": return "scripts/ops.ts inbox";
    case "builder_tool": case "builder_turns": case "builder_mistakes": case "http_5xx": return "scripts/ops.ts errors --since 24h";
    case "ai_calls_failing": case "bots_failing_wide": case "end_user_credits": return "scripts/ops.ts errors --since 1h";
    case "discord_invalid_requests": return "scripts/ops.ts errors --since 1h";
    case "reward_spike": return "scripts/ops.ts rewards";
    case "referral_spike": return "scripts/ops.ts referrals";
    case "heal_errors": return "scripts/ops.ts heal --attempts";
    case "voice_latency": case "voice_errors": return "scripts/ops.ts voice --since 1h";
    case "gateway": case "gateway_missing": case "slow_drain": case "camelrun_spend": case "camelrun_busy": case "guild_count": case "shared_shards": case "privileged_intents": return "scripts/ops.ts health";
    default: return "scripts/ops.ts findings";
  }
}

const CLASS_TITLES: Record<FindingClass, string> = {
  platform_fault: "Platform faults (ours; each was emailed as it opened)",
  user_fault: "User faults (a user's own code or app; the owner is who can fix it)",
  product_signal: "Product signals (the funnel, budgets, camel-builder's errors)",
  quiet: "Quiet (probably nothing wrong)",
};
/** Items listed per class (new ones first); the counts per check cover them all. */
const DIGEST_ITEMS = 5;

/** Words a summary is grouped by (similarKey): lowercase, no punctuation, no filler, plural "s" folded. */
const FILLER = new Set("the and for with that this can could would should please add make let want need like able have has into from use using when what more bot bots camel camelbots feature request support".split(" "));

/** Feedback summaries with the same words (any order) are one request: a cheap grouping, no model. */
export function similarKey(summary: string): string {
  const words = summary.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/)
    .filter(word => word.length > 2 && !FILLER.has(word)).map(word => word.length > 3 ? word.replace(/s$/, "") : word);
  return [...new Set(words)].sort().join(" ") || summary.trim().toLowerCase();
}

export interface DigestOptions {
  /** The last digest's time: findings opened after it are new, reports after it are listed (24 hours ago by default). */
  since?: Date;
  now?: Date;
  publicUrl?: string;
}

/**
 * The daily digest's text, the one email for everything but platform faults: the day's numbers and camelRun's spend;
 * the findings by class (new since the last digest, or ongoing), with counts per check and the top items, each with
 * where to start; and the builder reports since the last digest (kind, the user's name, the summary; never details).
 */
export async function digest(db: Db, options: DigestOptions = {}): Promise<{ subject: string; text: string }> {
  const now = options.now ?? new Date();
  const since = options.since ?? new Date(now.getTime() - 86_400_000);
  const day = 86400;
  const [signups, errors, limitsLine, metaTotals, eventTotals, found, reportRows, turnErrors] = await Promise.all([
    Q.signups(db, day), Q.errors(db, day),
    // A line of the digest: never why there is none.
    limitsYesterday(db, now).catch(error => {
      console.error(JSON.stringify({ type: "ops_limits_digest_failed", error: clip(error, 200) }));
      return "Limits yesterday: not read";
    }),
    db.query(`
      select (select count(*)::int from users) as users,
        (select count(*)::int from users where last_seen_at > now() - interval '24 hours') as active,
        (select count(*)::int from bot_releases) as live_bots,
        (select count(*)::int from ops_events where kind = 'builder_send' and at > now() - interval '24 hours') as builder_sends`),
    withClickHouseFallback(
      db,
      "watcher_digest_events_24h",
      ch => readClickHouseDigestEventCounts24h(ch),
      async () => {
        const { rows: [row] } = await db.query<{
          events: number; failed: number; used: number; quiet: number; ai: number; heard: number; untracked: number;
        }>(`
          select count(*)::int as events,
            count(*) filter (where not e.ok)::int as failed,
            -- Use and chatter apart (Q.USAGE_SQL): the failure rate stays over every event.
            count(*) filter (where ${Q.USAGE_SQL("e")} in ('used', 'quiet'))::int as used,
            count(*) filter (where ${Q.USAGE_SQL("e")} = 'quiet')::int as quiet,
            count(*) filter (where ${Q.USAGE_SQL("e")} = 'ai')::int as ai,
            count(*) filter (where ${Q.USAGE_SQL("e")} = 'heard')::int as heard,
            count(*) filter (where ${Q.USAGE_SQL("e")} = 'untracked')::int as untracked
          from bot_events e where e.at > now() - interval '24 hours'`);
        return row;
      },
    ),
    db.query(`
      select "check", class, summary, detail, opened_at, resolved_at, hits from ops_findings
      where state <> 'waiting_on_owner' and (opened_at > $1 or resolved_at is null or resolved_at > $1) order by opened_at desc limit 2000`, [since]),
    db.query(`
      select r.id, r.kind, r.summary, r.owner, u.name from issue_reports r left join users u on u.id = r.owner
      where r.created_at > $1 order by r.created_at limit 500`, [since]),
    // Every failed turn since the last digest, not errors' latest 20: counted by error, then the provider's refusals told apart.
    db.query(`
      select detail->>'refusal' = 'true' as refusal, detail->>'error' as error, count(*)::int as n from ops_events
      where kind = 'builder_turn_error' and at > $1 group by 1, 2`, [since]),
  ]);
  const turnCounts = { failed: 0, blocked: 0 };
  for (const row of turnErrors.rows) turnCounts[turnRefused({ refusal: row.refusal === true, error: row.error }) ? "blocked" : "failed"] += row.n;
  const t = { ...metaTotals.rows[0], ...eventTotals };
  const [spend, servers, reached] = await Promise.all([external<{ month: string; spentUsd: number; capUsd: number }>(db, "camelrun_spend"), external<{ count: number; verified?: boolean | null }>(db, "guild_count"), Q.reachableUsers(db)]);
  const { funnel } = signups;

  const sections: string[] = [];
  const counts = {} as Record<FindingClass, number>;
  for (const cls of FINDING_CLASSES) {
    const rows = found.rows.filter(row => row.class === cls);
    counts[cls] = rows.length;
    const isNew = (row: any) => (row.opened_at as Date) > since;
    const fresh = rows.filter(isNew).length;
    const title = `${CLASS_TITLES[cls]}: ${rows.length ? `${fresh} new, ${rows.length - fresh} ongoing` : "none"}`;
    if (!rows.length) { sections.push(title); continue; }
    const checks = new Map<string, { n: number; fresh: number }>();
    for (const row of rows) {
      const entry = checks.get(row.check) ?? { n: 0, fresh: 0 };
      entry.n++;
      if (isNew(row)) entry.fresh++;
      checks.set(row.check, entry);
    }
    const top = [...rows].sort((a, b) => Number(isNew(b)) - Number(isNew(a)) || (b.opened_at as Date).getTime() - (a.opened_at as Date).getTime()).slice(0, DIGEST_ITEMS);
    sections.push([
      title,
      `  ${[...checks].sort((a, b) => b[1].n - a[1].n).map(([check, entry]) => `${check} ${entry.n}${entry.fresh && entry.fresh < entry.n ? ` (${entry.fresh} new)` : ""}`).join(" · ")}`,
      ...top.map(row => `  ${isNew(row) ? "new    " : "ongoing"} ${row.summary}${row.hits > 1 ? ` (${row.hits} times)` : ""}${row.resolved_at ? " (resolved)" : ""}\n          → ${fixFor(row.check, row.detail)}`),
      ...(rows.length > top.length ? [`  and ${rows.length - top.length} more: scripts/ops.ts findings`] : []),
    ].join("\n"));
  }

  // Help requests (Get help, src/api/help.ts) on a line of their own: they aren't camel-builder's feedback.
  const helps = reportRows.rows.filter(row => row.kind === "help");
  const reports = reportRows.rows.filter(row => row.kind !== "help");
  const bugs = reports.filter(row => row.kind === "bug");
  const groups = new Map<string, { summary: string; n: number; people: Set<string> }>();
  for (const row of reports.filter(row => row.kind !== "bug")) {
    const key = similarKey(row.summary);
    const group = groups.get(key) ?? { summary: row.summary, n: 0, people: new Set<string>() };
    group.n++;
    group.people.add(row.owner ?? row.id);
    groups.set(key, group);
  }
  const reportLines = [
    `Builder reports since the last digest: ${reports.length ? `${bugs.length} bug${bugs.length === 1 ? "" : "s"}, ${reports.length - bugs.length} feedback` : "none"}`,
    ...bugs.slice(0, 10).map(row => `  bug      ${row.name ?? "(gone)"}: ${row.summary} [${row.id}]`),
    ...[...groups.values()].sort((a, b) => b.people.size - a.people.size || b.n - a.n).slice(0, 10)
      .map(group => `  feedback ${group.n > 1 ? `${group.n}x from ${group.people.size} ${group.people.size === 1 ? "person" : "people"}: ` : ""}${group.summary}`),
    ...(bugs.length > 10 || groups.size > 10 ? ["  more: scripts/ops.ts reports --since 2d"] : []),
    `Help requests since the last digest: ${helps.length || "none"}`,
    ...helps.slice(0, 10).map(row => `  help     ${row.name ?? "(gone)"}: ${row.summary} [${row.id}]`),
    ...(helps.length > 10 ? ["  more: scripts/ops.ts reports --since 2d"] : []),
  ];

  const pct = (part: number, whole: number) => whole ? ` (${Math.round((100 * part) / whole)}%)` : "";
  const text = [
    `camel-bots, since ${since.toISOString().slice(0, 16)}Z (to ${now.toISOString().slice(0, 16)}Z)`,
    "",
    `Users: ${t.users} in all, ${t.active} seen, ${funnel.signups} new. Live bots: ${t.live_bots}. Builder messages: ${t.builder_sends}.`,
    `Bot events: ${t.events}, ${t.failed} failed${pct(t.failed, t.events)}. Of the rest, used: ${t.used} (a command or button, or a message, reaction, join or schedule a bot did something for), ${t.quiet} of them quietly (saved data, called an outside service or used AI without posting); AI working: ${t.ai} (agents' turns and tool calls); only heard: ${t.heard}; not tracked yet: ${t.untracked} (from before what bots did was recorded).`,
    `camelRun spend ${spend ? `${spend.month}: $${spend.spentUsd.toFixed(2)} of the $${spend.capUsd} cap${pct(spend.spentUsd, spend.capUsd)}` : "not read"}. camel app servers: ${servers ? (servers.verified === true ? `${servers.count} (verified)` : `${servers.count} of ${THRESHOLDS.guilds.cap} (unverified)`) : "not read"}; users it reaches: up to ${reached.users} of the ${THRESHOLDS.reach.review} review line.`,
    `Funnel (new users): ${funnel.signups} signed up, ${funnel.builder} used the builder, ${funnel.published} published, ${funnel.installed} installed.`,
    limitsLine,
    `camel-builder tool errors: ${errors.builderTools.reduce((sum, row) => sum + row.count, 0)}; failed turns: ${turnCounts.failed}; blocked by the provider's safety filter: ${turnCounts.blocked}; API 5xx: ${errors.http5xx.reduce((sum, row) => sum + row.count, 0)}; inbox drops: ${errors.inboxDropped.reduce((sum, row) => sum + row.count, 0)}.`,
    "",
    ...sections.flatMap(section => [section, ""]),
    ...reportLines,
    "",
    `More: scripts/ops.ts findings | errors --since 24h | signups | reports${options.publicUrl ? ` · ${options.publicUrl}/ops` : ""}. Each check's first step: docs/operations/observability.md (camel-bots).`,
  ].join("\n");
  const subject = `[camel-bots ops] daily: ${counts.platform_fault} platform, ${counts.user_fault} user, ${counts.product_signal} product, ${counts.quiet} quiet; ${funnel.signups} signups, ${t.used} used events, ${reports.length} reports${helps.length ? `, ${helps.length} help` : ""}`;
  return { subject, text: `${text}\n` };
}

export interface WatcherOptions {
  db: Db;
  ownership: Ownership;
  mail?: WatcherMail;
  camelRun?: CamelRun;
  publicUrl?: string;
  /** This node, in ops events. */
  node?: string;
  /** How often it checks (5 minutes). */
  intervalMs?: number;
  /** camelRun's spend and the shared app's server count. */
  external?: ExternalReads;
  /** camelRun's end-user credits, which camel-builder's spend is read from (captureBuilderSpend). */
  credits?: EndUserCredits;
  /** Paid credits are on (CREDIT_SKUS): people's balances and paid spend are read from `credits` too (captureCreditDays). */
  paid?: boolean;
  rewards?: RewardsSettings;
  referrals?: ReferralSettings;
  /** The shared app's gateway shards (SHARED_SHARD_COUNT), for the shared_shards check. */
  sharedShards?: number;
  /** The team's Discord user ids (OPS_MCP_USERS): their accounts aren't sign-ups. */
  team?: string[];
  /**
   * Every app's servers (src/ops/servers.ts `refreshServers`), every SERVERS_REFRESH_MS on the lease's node: on a timer
   * of its own, so a refresh that takes minutes holds up no check. `stop` stops it between requests.
   */
  servers?: (signal: AbortSignal) => Promise<ServersRefreshed>;
  /**
   * Self-healing (src/ops/healer.ts): a round of attempts, each watcher round on the lease's node, in the background so
   * the checks never wait on it (an attempt takes minutes). Absent, or HEAL_MODE=off, nothing is attempted.
   */
  heal?: (signal: AbortSignal) => Promise<unknown>;
}

/** ops_state keys for OpsWatcher's hourly prunes and daily member/server forgets, shared across Worker invocations. */
export const OPS_PRUNED_AT_KEY = "ops_pruned_at";
export const OPS_FORGOT_AT_KEY = "ops_forgot_at";
const OPS_PRUNE_MS = 3_600_000;
const OPS_FORGET_MS = 24 * 3_600_000;

/**
 * Atomically claim a periodic maintenance window in `ops_state` so fresh Worker invocations do not repeat hourly/daily
 * work on every tick. Returns whether this caller claimed the window and the latest `updated_at` timestamp (so a
 * long-lived Node process can skip DB queries until due). Falls back to claimed=true if `ops_state` does not exist.
 */
async function claimOpsInterval(db: Db, key: string, intervalMs: number, now: Date): Promise<{ claimed: boolean; updatedAt: number | null }> {
  const secs = Math.max(1, Math.floor(intervalMs / 1000));
  try {
    const { rows: [row] } = await db.query<{ claimed: boolean; updated_at: Date | string }>(
      `with claimed as (
         insert into ops_state (key, value, updated_at) values ($1, $2, $3::timestamptz)
         on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at
         where ops_state.updated_at <= $3::timestamptz - make_interval(secs => $4)
         returning updated_at
       )
       select true as claimed, updated_at from claimed
       union all
       select false as claimed, updated_at from ops_state where key = $1 and not exists (select 1 from claimed)`,
      [key, now.toISOString(), now, secs],
    );
    if (!row) return { claimed: false, updatedAt: null };
    const updatedAt = row.updated_at instanceof Date ? row.updated_at.getTime() : Date.parse(String(row.updated_at));
    return { claimed: row.claimed === true, updatedAt: Number.isNaN(updatedAt) ? null : updatedAt };
  } catch (error) {
    if ((error as { code?: string })?.code === "42P01") return { claimed: true, updatedAt: now.getTime() };
    throw error;
  }
}

/**
 * Runs the checks every `intervalMs` on whichever node holds the `ops:watcher` lease; the others skip their turn. The
 * servers' refresh, when due, ticks as often beside them, on the node holding the lease.
 */
export class OpsWatcher {
  private readonly options: WatcherOptions;
  private claim?: Claim;
  private timer?: ReturnType<typeof setInterval>;
  private serversTimer?: ReturnType<typeof setInterval>;
  private running?: Promise<unknown>;
  private refreshing?: Promise<boolean>;
  private prunedAt = 0;
  private forgotAt = 0;
  /** camel-builder's spend limits read before they reset (captureBuilderSpend): a round's reads, under way. */
  private capturing?: Promise<void>;
  /** Bots' lives and days in use (rollUpBots): a round's rollup, under way. */
  private rolling?: Promise<void>;
  /** Self-healing's round (options.heal), under way. */
  private healing?: Promise<void>;
  private stopping = new AbortController();

  constructor(options: WatcherOptions) { this.options = options; }

  start() {
    if (this.stopping.signal.aborted) this.stopping = new AbortController();
    const every = this.options.intervalMs ?? 5 * 60_000;
    this.timer ??= setInterval(() => void this.run(), every);
    this.timer.unref();
    if (this.options.servers && !this.serversTimer) {
      this.serversTimer = setInterval(() => void this.refreshServers(), every);
      this.serversTimer.unref();
    }
  }

  /**
   * Stop both timers, and any background work under way at its next request (`settled` waits for them).
   */
  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    clearInterval(this.serversTimer);
    this.serversTimer = undefined;
    this.stopping.abort();
  }

  /** Once a servers refresh, the spend reads, the bot rollup and healing under way are done (stopped, after `stop`). */
  async settled(): Promise<void> {
    await Promise.all([this.refreshing, this.capturing, this.rolling, this.healing]);
  }

  /**
   * The servers' refresh if it is due and this node holds the lease (taken by the checks' rounds); whether one ran.
   * One at a time; never throws.
   */
  refreshServers(now = new Date()): Promise<boolean> {
    const { db, ownership, servers } = this.options;
    return this.refreshing ??= (async () => {
      if (!servers || this.stopping.signal.aborted || !this.claim || !ownership.holds(this.claim)) return false;
      return refreshServersDue(db, servers, this.stopping.signal, now);
    })().catch(error => {
      console.error(JSON.stringify({ type: "ops_servers_refresh_failed", error: clip(error, 200) }));
      return false;
    }).finally(() => { this.refreshing = undefined; });
  }

  /** One round, if this node holds (or can take) the lease; undefined when another node does. */
  run(): Promise<{ found: number; opened: number; resolved: number; emailed: { opened: number; resolved: number }; digest: boolean } | undefined> {
    return (this.running ??= this.round().catch(error => {
      console.error(JSON.stringify({ type: "ops_watcher_failed", error: (error as Error).message }));
      return undefined;
    }).finally(() => { this.running = undefined; })) as Promise<any>;
  }

  private async round() {
    const { db, ownership, camelRun, team } = this.options;
    if (!this.claim || !ownership.holds(this.claim)) {
      const taken = await ownership.acquire(WATCHER_ACTOR);
      if (!("claim" in taken)) return undefined;
      this.claim = taken.claim;
    }
    const pauseSent = this.options.mail && await sendDmPauseAlert(db, this.options.mail);
    if (this.options.external) await refreshExternal(db, this.options.external);
    this.startSpendCapture();
    this.startBotRollup();
    this.startHeal();
    const found = await detect(db, {
      referrals: this.options.referrals, rewards: this.options.rewards, ...(camelRun ? { camelRun } : {}), ...(team ? { team } : {}),
      ...(this.options.sharedShards ? { sharedShards: this.options.sharedShards } : {}),
    });
    const { opened, resolved } = await reconcile(db, found);
    let emailed = { opened: 0, resolved: 0 };
    try { emailed = await notify(db, this.options.mail, this.options.publicUrl); }
    catch (error) { console.error(JSON.stringify({ type: "ops_alert_email_failed", error: (error as Error).message })); }
    if (pauseSent) emailed.opened++;
    const sentDigest = await sendDigest(db, this.options.mail, new Date(), this.options.publicUrl).catch(error => {
      console.error(JSON.stringify({ type: "ops_digest_failed", error: (error as Error).message }));
      return false;
    });
    // Bounded Postgres bot_events retention pruner (Phase 1B): opt-in via PG_BOT_EVENTS_RETENTION_DAYS >= 7
    // with ClickHouse reachability & freshness guards; deletes at most 20,000 rows per 5-minute watcher tick.
    await prunePgBotEvents(db, { signal: this.stopping.signal })
      .catch(error => console.error(JSON.stringify({ type: "pg_bot_events_prune_failed", error: clip(error, 200) })));
    const nowMs = Date.now();
    if (nowMs - this.prunedAt >= OPS_PRUNE_MS) {
      const gate = await claimOpsInterval(db, OPS_PRUNED_AT_KEY, OPS_PRUNE_MS, new Date(nowMs))
        .catch(error => { console.error(JSON.stringify({ type: "ops_prune_claim_failed", error: (error as Error).message })); return { claimed: false, updatedAt: null }; });
      if (gate.claimed) {
        this.prunedAt = nowMs;
        await pruneFetchHosts(db).catch(error => console.error(JSON.stringify({ type: "fetch_hosts_prune_failed", error: (error as Error).message })));
        await pruneOpsEvents(db).catch(error => console.error(JSON.stringify({ type: "ops_events_prune_failed", error: (error as Error).message })));
        await pruneBotChanges(db).catch(error => console.error(JSON.stringify({ type: "bot_changes_prune_failed", error: (error as Error).message })));
        await prunePayloads(db).catch(error => console.error(JSON.stringify({ type: "event_payloads_prune_failed", error: (error as Error).message })));
        await pruneHealAttempts(db).catch(error => console.error(JSON.stringify({ type: "heal_attempts_prune_failed", error: (error as Error).message })));
        await pruneBotLogs(db)
          .catch(error => console.error(JSON.stringify({ type: "bot_logs_prune_failed", error: (error as Error).message })));
        await db.query("delete from discord_actions where at < now() - interval '30 days'")
          .catch(error => console.error(JSON.stringify({ type: "discord_actions_prune_failed", error: (error as Error).message })));
      } else if (gate.updatedAt !== null) {
        this.prunedAt = gate.updatedAt > nowMs - OPS_PRUNE_MS ? gate.updatedAt : nowMs;
      }
    }
    // Daily (persisted in ops_state so Worker ticks do not rescan every 5 minutes): bot events past 30 days lose the member they were for.
    if (nowMs - this.forgotAt >= OPS_FORGET_MS) {
      const gate = await claimOpsInterval(db, OPS_FORGOT_AT_KEY, OPS_FORGET_MS, new Date(nowMs))
        .catch(error => { console.error(JSON.stringify({ type: "ops_forget_claim_failed", error: (error as Error).message })); return { claimed: false, updatedAt: null }; });
      if (gate.claimed) {
        this.forgotAt = nowMs;
        await forgetEventMembers(db)
          .then(cleared => console.log(JSON.stringify({ type: "metric", name: "bot_event_members_cleared", cleared })))
          .catch(error => console.error(JSON.stringify({ type: "bot_event_members_clear_failed", error: (error as Error).message })));
        // And /camel create runs past 90 days lose the server they were run in (src/discord/bio-test.ts).
        await forgetCreateRunServers(db)
          .then(cleared => console.log(JSON.stringify({ type: "metric", name: "camel_create_run_servers_cleared", cleared })))
          .catch(error => console.error(JSON.stringify({ type: "camel_create_run_servers_clear_failed", error: (error as Error).message })));
      } else if (gate.updatedAt !== null) {
        this.forgotAt = gate.updatedAt > nowMs - OPS_FORGET_MS ? gate.updatedAt : nowMs;
      }
    }
    console.log(JSON.stringify({ type: "metric", name: "ops_watcher", found: found.length, opened: opened.length, resolved: resolved.length, emailed }));
    return { found: found.length, opened: opened.length, resolved: resolved.length, emailed, digest: sentDigest };
  }

  /**
   * bot_lifetimes and bot_days (rollUpBots), by the lease holder each round, in the background so the checks never wait
   * on it: deleted bots' rows anonymized (the team's, `team`, removed), the last few minutes of bot events, and after
   * this release's deploy every day back to the first event, a month of days a round. Logged, in counts, when it read
   * more than today and yesterday or anonymized or removed a bot.
   */
  private startBotRollup() {
    if (this.rolling) return;
    this.rolling = rollUpBots(this.options.db, { team: this.options.team, signal: this.stopping.signal })
      .then(rollup => { if (rollup.days > 2 || rollup.eventDays > 2 || rollup.anonymized || rollup.removed) console.log(JSON.stringify({ type: "metric", name: "bot_rollup", ...rollup })); })
      .catch(error => console.error(JSON.stringify({ type: "bot_rollup_failed", error: clip(error, 200) })))
      .finally(() => { this.rolling = undefined; });
  }

  /** Self-healing's round, by the lease holder, in the background; one at a time (an attempt can outlast a round). */
  private startHeal() {
    const { heal } = this.options;
    if (!heal || this.healing) return;
    this.healing = heal(this.stopping.signal)
      .then(() => undefined)
      .catch(error => console.error(JSON.stringify({ type: "heal_round_failed", error: clip(error, 200) })))
      .finally(() => { this.healing = undefined; });
  }

  /**
   * The spend tool's reads, by the lease holder each round, in the background so a slow camelRun never holds up the
   * checks: once, camelRun's meter a year back (backfillUsage); then camel-builder's spend, from camelRun's end-user
   * credits while the day lasts (captureBuilderSpend), a camelRun read at a time; and while paid credits are on, the
   * balances and paid spend the money tool shows (captureCreditDays).
   */
  private startSpendCapture() {
    const { credits, db } = this.options;
    const usage = this.options.external?.usage;
    if ((!credits && !usage) || this.capturing) return;
    this.capturing = (async () => {
      // Once: camelRun's meter a year back, a long read of its own.
      if (usage) {
        await backfillUsage(db, usage).catch(error => console.error(JSON.stringify({ type: "ops_camelrun_usage_backfill_failed", error: clip(error, 200) })));
      }
      if (credits && !this.stopping.signal.aborted) {
        await captureBuilderSpend(db, (owner, signal) => creditBuilderSpent(db, credits, owner, signal), { signal: this.stopping.signal })
          .catch(error => console.error(JSON.stringify({ type: "builder_spend_capture_failed", error: clip(error, 200) })));
      }
      if (credits && this.options.paid && !this.stopping.signal.aborted) {
        const reads = { list: credits.endUsers.list.bind(credits.endUsers), days: credits.days.bind(credits) };
        await captureCreditDays(db, reads, { team: this.options.team, signal: this.stopping.signal })
          .catch(error => console.error(JSON.stringify({ type: "credit_days_capture_failed", error: clip(error, 200) })));
      }
    })().finally(() => { this.capturing = undefined; });
  }
}

/**
 * The daily digest, once a day from DIGEST_HOUR UTC: claimed in ops_state first, so one node sends it. It covers what
 * came since the last one sent ('digest_at'; 24 hours the first time). Whether it did.
 */
export async function sendDigest(db: Db, mail: WatcherMail | undefined, now = new Date(), publicUrl?: string): Promise<boolean> {
  if (!mail || now.getUTCHours() < DIGEST_HOUR) return false;
  const today = now.toISOString().slice(0, 10);
  const { rows } = await db.query(`
    insert into ops_state (key, value) values ('digest_day', $1)
    on conflict (key) do update set value = excluded.value, updated_at = now() where ops_state.value < excluded.value
    returning key`, [today]);
  if (!rows.length) return false;
  const { rows: [last] } = await db.query("select value from ops_state where key = 'digest_at'");
  const lastAt = last ? new Date(last.value) : null;
  const since = lastAt && !Number.isNaN(lastAt.getTime()) && lastAt < now ? lastAt : new Date(now.getTime() - 86_400_000);
  const { subject, text } = await digest(db, { since, now, ...(publicUrl ? { publicUrl } : {}) });
  try {
    await mail.mailer.send({ to: mail.to, from: mail.from, subject, text }, AbortSignal.timeout(15_000));
  } catch (error) {
    // Not sent: the next round tries again.
    await db.query("update ops_state set value = '' where key = 'digest_day' and value = $1", [today]);
    throw error;
  }
  await db.query(`
    insert into ops_state (key, value, updated_at) values ('digest_at', $1, now())
    on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`, [now.toISOString()]);
  return true;
}

/** Reports ask the team to review content; they never remove or block a bot automatically. */
export async function publicReports(db: Db, now = new Date()): Promise<Finding[]> {
  const { rows } = await db.query(`select r.bot, d.name, count(*)::int as reports from bot_public_reports r join discord_bots d using (bot)
    where r.at > $1::timestamptz - interval '24 hours' group by r.bot, d.name having count(*) >= 3`, [now]);
  return rows.map(row => ({ key: `public_reports:${row.bot}`, check: "public_reports", severity: "warn",
    summary: `${row.name} has ${row.reports} public reports in 24 hours`, detail: { bot: row.bot, reports: row.reports } }));
}
