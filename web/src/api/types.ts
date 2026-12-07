import { CONFIG_CHANNEL_KINDS } from "@shared/bot-config";
import { CREATOR_STATUSES, CREATOR_PLATFORMS, VIDEO_AUTHOR_CHECKS, DECLINE_REASONS, VIDEO_REASONS, VIDEO_STATES } from "@shared/creators";
import { TIER_RESOURCES, type TierResource } from "@shared/paywall";
import { PLAN_TIERS, tierLimits as resolveTierLimits, type PaidTier, type PlanTier } from "@shared/tiers";
import { z } from "zod";
import { DEFAULT_VOICE } from "@shared/voices";
import { ANNOUNCEMENTS, type Announcement } from "@shared/announcements";
import { SAFETY_DEFAULTS } from "@shared/safety-limits";
import type { APP_ERROR_REASONS, APP_ERROR_STAGES, AppPage } from "@shared/app-start";

/** The API's shapes. The real client parses every response with these; the mock produces them. */

/** The server sends times as ISO 8601; the app uses epoch ms. */
const time = z.union([z.string(), z.number()]).transform((value) => (typeof value === "number" ? value : Date.parse(value)));

/**
 * The person's email: Discord's verified one (`discord`), or one they added and confirmed with a code (`added`, which
 * wins, and signing in again never changes it).
 */
export const EMAIL_SOURCES = ["discord", "added"] as const;
export type MeEmail = { address: string; source: (typeof EMAIL_SOURCES)[number] };

/**
 * The signed-in person (/api/me), their email read as one `MeEmail` (or null). It comes as two fields: `email`, the
 * address, a string as it always was (a page loaded before `emailSource` reads it as one, and anything else would fail
 * its whole account), and `emailSource`, where it came from. A node from before `emailSource` sends none: its address
 * is Discord's. A source this page doesn't know (a later node's) doesn't fail it either: it's not said to be Discord's.
 */
export const COMMUNITY_BUCKETS = ["shown", "holdout"] as const;
/** What the bot page tells the server about the community card (POST /api/me/community-card), each kept once. */
export const COMMUNITY_CARD_ACTIONS = ["eligible", "shown", "join_clicked", "dismissed"] as const;
export type CommunityCardAction = (typeof COMMUNITY_CARD_ACTIONS)[number];
/** The app couldn't start, or a page showed its error (POST /api/app-error, @shared/app-start), for operations. */
export type AppErrorReport = { stage: (typeof APP_ERROR_STAGES)[number]; reason: (typeof APP_ERROR_REASONS)[number]; page: AppPage; error?: string | null };

export const tierLimitsSchema = z.object({
  tier: z.enum(PLAN_TIERS),
  name: z.string(),
  priceUsd: z.number(),
  monthlyCredits: z.number(),
  welcomeCredits: z.number(),
  welcomeDays: z.number(),
  maxLiveBots: z.number(),
  maxByobApps: z.number(),
  maxServersPerBot: z.number().nullable(),
  publicLinksAllowed: z.boolean(),
  madeWithFreeBots: z.number().nullable(),
  maxSchedulesPerBot: z.number(),
  maxPagesPerBot: z.number(),
  maxCollaboratorsPerBot: z.number(),
  capacityLabel: z.enum(["Standard", "High", "Scale"]),
  sqliteMaxDailyRowsWritten: z.number(),
  sqliteMaxDailyRowsRead: z.number(),
  sqliteMaxEventRowsRead: z.number(),
  sqliteMaxStorageBytes: z.number(),
});

export const meSchema = z
  .object({
    tier: z.enum(PLAN_TIERS).optional(),
    tierLimits: tierLimitsSchema.optional(),
    id: z.string(),
    name: z.string(),
    avatarUrl: z.string().nullable().optional(),
    /** Where help replies and offline notices go, besides a DM: one they added, else Discord's. */
    email: z.string().nullable().optional(),
    emailSource: z.enum(EMAIL_SOURCES).nullable().optional().catch("added"),
    /** Whether they're told when a bot of theirs has a problem (its own app offline, Missing Permissions); named for going offline only. */
    preferredLocale: z.string().nullable().optional(),
    notifyOffline: z.boolean().optional(),
    sharedActivity: z.boolean().default(false),
    /** Whether they get tips for getting their bots used (a bot's day-3 follow-up, its first user besides them); absent from a server from before it. */
    notifyTips: z.boolean().optional(),
    /** Whether earning free credits sends a DM ("Free credit updates"). */
    notifyReferrals: z.boolean().optional(),
    /** Whether camelBot DMs them when their credits won't last until free AI resets ("Credits running low"); off unless they turn it on. */
    notifyCreditsLow: z.boolean().optional(),
    /** Referrals are open to them (REFERRALS covers them): only then the menu shows Invite friends and asks /api/referrals. */
    referrals: z.boolean().optional(),
    rewards: z.boolean().optional(),
    creator: z.enum(["offer", "pending", "approved", "ended", "declined", "removed"]).optional(),
    /** On the camelBots team (OPS_MCP_USERS): the /ops dashboard is theirs. */
    ops: z.boolean().optional(),
    /**
     * One of the three founders' accounts (the server's src/app/founders.ts): no plan limits and no AI limit, so the
     * app shows no free AI amounts, rings or plan limits for them. Absent for everyone else.
     */
    unlimited: z.boolean().optional(),
    /**
     * Agreed to the Terms and Privacy Policy as they are now: while false, a dialog asks (TermsDialog). A node from
     * before it sends none: agreed, so a page newer than its server never asks what that server can't record.
     */
    termsAgreed: z.boolean().optional(),
    /**
     * Agreed to an earlier version of the Terms and not to them as they are now: the dialog says what changed
     * (@shared/legal TERMS_CHANGES). A node from before it sends none: not said, as before.
     */
    termsChanged: z.boolean().optional(),
    /**
     * The camelAI community card (lib/community-card.ts): for a while after their first bot went live, on that bot's
     * page, in the A/B test's shown bucket (holdout: never shown). null: none; absent from a server from before it.
     */
    communityCard: z.object({ botId: z.string(), bucket: z.enum(COMMUNITY_BUCKETS) }).nullable().optional().catch(null),
    /**
     * The announcements in the chat they get now (lib/announcement.ts), first first. Ids this page
     * doesn't know (a later node's) are left out; a node from before them sends none.
     */
    announcements: z.array(z.string()).optional().catch([]),
    /**
     * Their own Discord apps (lib/own-app-room.ts): how many count toward the plan, how many run no bot, and how many
     * the plan allows them to connect (null: plan limits don't apply to them). Absent while own apps are off, and from a
     * server from before it: then nothing is said about room, and the token step's refusal still opens the paywall.
     */
    ownApps: z.object({ counted: z.number(), unused: z.number(), limit: z.number().nullable() }).optional().catch(undefined),
    /**
     * Paid AI credits (the server's docs/paid-credits.md), for the account menu and what the chat says when camel-builder's
     * free AI is used up: whole credits held (null: not read just now), the monthly plan, and the store's link. Absent
     * while paid credits are off (and from a server from before them): null.
     */
    credits: z
      .object({
        balance: z.number().nullable(),
        plan: z
          .object({
            tier: z.enum(["plus", "pro"]).optional().default("plus"),
            provider: z.enum(["discord", "stripe"]).optional().default("discord"),
            left: z.number(),
            renewsAt: z.string().nullable(),
            endsAt: z.string().nullable(),
          })
          .nullable(),
        store: z.string(),
        products: z
          .object({ pack500: z.string(), pack1000: z.string(), pack2500: z.string(), plan: z.string(), pro: z.string().optional() })
          .nullable()
          .optional()
          .transform(value => value ?? null),
        freePeriod: z.enum(["day", "month"]).optional(),
      })
      .nullable()
      .optional()
      .catch(null),
  })
  .transform(({ email, emailSource, termsAgreed, termsChanged, announcements, credits, tier, tierLimits, ...me }) => {
    const resolvedTier: PlanTier = tier ?? credits?.plan?.tier ?? "free";
    return {
      ...me,
      tier: resolvedTier,
      tierLimits: tierLimits ?? resolveTierLimits(resolvedTier),
      email: (email ? { address: email, source: emailSource ?? "discord" } : null) satisfies MeEmail | null,
      termsAgreed: termsAgreed ?? true,
      termsChanged: termsChanged ?? false,
      announcements: (announcements ?? []).filter((id): id is Announcement => (ANNOUNCEMENTS as readonly string[]).includes(id)),
      credits: credits ?? null,
    };
  });
/** A person's credits as /api/me says them (null while paid credits are off). */
export type MeCredits = Me["credits"];
export type Me = z.infer<typeof meSchema>;
/** /api/me as the server sends it (the mock answers it so too). */
export type MeResponse = z.input<typeof meSchema>;

/**
 * The team's dashboard (`/ops`): what /ops/mcp's tools answer (GET /api/ops/:tool), row for row. Counts, names and
 * times only. Times are ISO strings or null. Fields added since (`untracked_7d`, `quiet_7d`, the hours' `used` and the
 * rest) are optional: a page deployed before its API, or a half-done deploy, still parses an older node's rows.
 * `events_7d` counts used events, quiet ones included; `quiet_7d` says how many of them were quiet (the bot worked
 * without posting: saved data, called an outside service, used AI). `people_reached_7d` counts only people who saw a bot
 * do something: quiet work reaches nobody.
 */
const at = z.string().nullable();
export const opsUserSchema = z.object({
  id: z.string(), name: z.string(), joined: at, ref: z.string().nullable(), team: z.boolean(), last_signin: at, last_seen: at,
  /** Where they came from (src/ops/queries.ts SIGNUP_SOURCE_SQL): the link's ref, else chatgpt, codex or mcp, else direct. Absent from an older API. */
  source: z.string().optional(),
  bots: z.number(), live_bots: z.number(), events_7d: z.number(), quiet_7d: z.number().optional(), failed_7d: z.number(), untracked_7d: z.number().optional(),
  people_reached_7d: z.number(), last_bot_event: at,
  own_apps: z.array(z.object({ name: z.string(), status: z.string() })), dm_turns: z.number(), builder_turns_14d: z.number(),
  // Optional: an API from before them (a half-done deploy) answers rows without them. Missing is unknown, not zero.
  /** Messages to camel-builder (web, DMs, the ChatGPT app; before those were counted, rebuilt from its history): ever, and the last 7 and 30 UTC days. */
  builder_messages_total: z.number().optional(), builder_messages_7d: z.number().optional(), builder_messages_30d: z.number().optional(),
  /** UTC days (YYYY-MM-DD) of the first and last message to camel-builder; null: none. */
  first_builder_message_day: z.string().nullable().optional(), last_builder_message_day: z.string().nullable().optional(),
  /** UTC days of the last 30 they signed in or messaged camel-builder. */
  active_days_30d: z.number().optional(),
  /** When the first of their bots first went live (its first version); null: none ever did. */
  first_live_at: at.optional(),
  /** Every version of their bots (a deleted bot's go with it). */
  versions_published: z.number().optional(),
  /**
   * The country they first signed in on the website from (ISO 3166-1 alpha-2, as Cloudflare says it) and their Discord
   * app's language (en-US, pt-BR); null: not recorded yet.
   */
  country: z.string().nullable().optional(), locale: z.string().nullable().optional(),
});
export type OpsUser = z.infer<typeof opsUserSchema>;
export const opsBotSchema = z.object({
  id: z.string(), name: z.string().nullable(), owner: z.string().nullable(), owner_id: z.string(), team: z.boolean(), created: at,
  live_version: z.number().nullable(), published: at, runs_on: z.string(), servers: z.number(), events_7d: z.number(), quiet_7d: z.number().optional(),
  failed_7d: z.number(), untracked_7d: z.number().optional(), people_reached_7d: z.number(), last_event: at, paused: z.boolean(),
});
export type OpsBot = z.infer<typeof opsBotSchema>;
/**
 * signups_daily's row, with what their Discord servers said at sign-up (src/api/signup-context.ts): how many managed a
 * server, how many were in one with an outside camel bot, how many weren't read. Absent from a server before that.
 * Where they are from and their language: country code (and Discord locale) to how many, and how many have none
 * recorded. Absent from a server before those.
 */
export const opsSignupSchema = z.object({
  day: z.string(), source: z.string(), count: z.number(),
  manages_a_server: z.number().optional(), shares_a_server: z.number().optional(), unknown: z.number().optional(),
  countries: z.record(z.string(), z.number()).optional(), country_unknown: z.number().optional(),
  locales: z.record(z.string(), z.number()).optional(), locale_unknown: z.number().optional(),
});
export type OpsSignup = z.infer<typeof opsSignupSchema>;
/**
 * events_hourly's row: an hour's or (by day) a UTC day's events of one kind. `ok` splits into used (something people
 * see), quiet (work without posting), ai, heard and untracked (src/ops/queries.ts USAGE_SQL); a failed event is in
 * `failed` only. An older node's rows have none of them, or (from before quiet was) all but quiet: its quiet work is
 * in heard.
 */
export const opsHourSchema = z.object({
  hour: z.string(), kind: z.string(), ok: z.number(), failed: z.number(), team: z.boolean(),
  used: z.number().optional(), quiet: z.number().optional(), ai: z.number().optional(), heard: z.number().optional(), untracked: z.number().optional(),
});
export type OpsHour = z.infer<typeof opsHourSchema>;
/**
 * Growth outside the team, one row per UTC day (YYYY-MM-DD), oldest first, today the last, a day with nothing all zeros.
 * Every field required: an API from before the tool has no /api/ops/daily at all (404, thrown as ApiError), and one
 * that has it answers them all.
 */
export const opsDaySchema = z.object({
  day: z.string(), signups: z.number(), builders_active: z.number(), builder_messages: z.number(), active_users: z.number(),
  bots_created: z.number(), bots_first_live: z.number(), versions_published: z.number(),
  bots_active: z.number(), events: z.number(), failed_events: z.number(),
  /** null for a day more than 30 days back: events keep who they were for 30 days (src/ops/events.ts MEMBER_RETENTION_DAYS). */
  people_reached: z.number().nullable(),
  /**
   * Bot events sorted as events_hourly's (used ones in events, quiet ones included): of those, the quiet ones; ones bots
   * only heard; and AI work. Optional: an older node's rows lack them.
   */
  quiet: z.number().optional(), heard: z.number().optional(), ai: z.number().optional(),
  /** Events from before what bots did was recorded: in no other count. Optional: an API from before it doesn't say. */
  untracked_events: z.number().optional(),
});
export type OpsDay = z.infer<typeof opsDaySchema>;
/**
 * Do people come back (`cohorts`): outside sign-ups by UTC week (`cohort`, its Monday), and per week since sign-up
 * (`week` 0: their first 7 days): members whose week has begun (`reached`), of them active in it, and whether it is
 * over for all of them. Required: an API from before the tool has no /api/ops/cohorts (404).
 */
export const opsCohortSchema = z.object({
  cohort: z.string(), size: z.number(), week: z.number(), reached: z.number(), active: z.number(), complete: z.boolean(),
  /** The week's members by source (SIGNUP_SOURCE_SQL). Absent from an older API. */
  sources: z.record(z.string(), z.number()).optional(),
});
export type OpsCohort = z.infer<typeof opsCohortSchema>;
/**
 * Who is active (`actives`), outside users only, one row per UTC day (YYYY-MM-DD), oldest first, today (still going) the
 * last. For builders (people who messaged camel-builder): how many that day, in the 7 UTC days ending that day and in
 * the 30 ending it; the 7 days' split into `new` (their first message ever was in those 7 days), `returning` (also
 * active in the 7 days before) and `back` (not in the 7 days before, but some time earlier), so new + returning + back
 * = builders_7d; and `lost`: active in the 7 days before, not in these 7. The same for outside bots in use (a bot did
 * something: answered, posted or worked quietly), deleted bots included. Required: an API from before the tool has no
 * /api/ops/actives (404).
 */
export const opsActiveDaySchema = z.object({
  day: z.string(),
  builders: z.number(), builders_7d: z.number(), builders_30d: z.number(),
  builders_new: z.number(), builders_returning: z.number(), builders_back: z.number(), builders_lost: z.number(),
  bots: z.number(), bots_7d: z.number(), bots_30d: z.number(),
  bots_new: z.number(), bots_returning: z.number(), bots_back: z.number(), bots_lost: z.number(),
});
export type OpsActiveDay = z.infer<typeof opsActiveDaySchema>;
/**
 * Do bots stay in use (`bot_cohorts`): outside bots by the UTC week they first went live (`cohort`, its Monday), and per
 * week since (`week` 0: the bot's first 7 days from its own go-live day, so not every bot by definition: one can go
 * live and never be used): bots whose week has begun (`reached`), of them used in it, and whether it is over for all
 * of them. `minimum`: the cell includes days from before what bots did with events was recorded (then only commands
 * and buttons counted), so `active` is at least this. Required: an API from before the tool has no
 * /api/ops/bot_cohorts (404).
 */
export const opsBotCohortSchema = opsCohortSchema.extend({ minimum: z.boolean() });
export type OpsBotCohort = z.infer<typeof opsBotCohortSchema>;
/** Which events_hourly rows: per UTC hour over the last `hours` (1 to 168), or per UTC day over the last `days` (1 to 90). */
export type OpsRange = { by: "hour"; hours: number } | { by: "day"; days: number };
export const opsFindingSchema = z.object({
  id: z.number(), check: z.string(), severity: z.string(), class: z.string(), summary: z.string(), state: z.enum(["open", "waiting_on_owner", "resolved", "abandoned"]),
  opened_at: at, last_seen_at: at, resolved_at: at, emailed: z.boolean(),
});
export type OpsFinding = z.infer<typeof opsFindingSchema>;
export const opsHealthSchema = z.object({
  rows: z.array(z.object({ node: z.string(), live: z.boolean(), bots: z.number(), sha: z.string().nullable(), started_at: at, gateway: z.string().nullable() })),
  summary: z.object({
    open_findings: z.number(), camelrun_spent_usd: z.number().nullable(), camelrun_cap_usd: z.number().nullable(), guilds: z.number().nullable(),
    reachable_users: z.number().nullable().optional(), privileged_review_at: z.number().nullable().optional(), user_installs: z.number().nullable().optional(),
    runtime: z.literal("cloudflare-workers").optional(), nodes: z.string().optional(),
    gateway_closed_24h: z.number().nullable(), gateway_stalled_24h: z.number().nullable(), gateway_fatal_24h: z.number().nullable(),
    last_deploy: z.union([z.object({ sha: z.string().nullable(), at }), z.object({ version: z.string(), at })]).nullable(),
  }),
});
export type OpsHealth = z.infer<typeof opsHealthSchema>;
/** A Discord server our apps are in: one row per server, `apps` naming each of ours in it. A detail Discord hasn't said yet is null. */
export const opsServerSchema = z.object({
  guild: z.string(), name: z.string(), apps: z.array(z.string()), members: z.number().nullable(), online: z.number().nullable(), locale: z.string().nullable(),
  community: z.boolean().nullable(), verified_or_partnered: z.boolean().nullable(), boost_tier: z.number().nullable(), created: at, joined_at: at,
  counted_at: at, owner_is_builder: z.boolean().nullable(), bots: z.array(z.string()), events_7d: z.number(), people_reached_7d: z.number(), team: z.boolean(),
  /** The server's own last 7 days, from the server each event came from: used, and heard (ran on, did nothing visible). Optional: an older API. */
  used_7d: z.number().optional(), heard_7d: z.number().optional(),
});
export type OpsServer = z.infer<typeof opsServerSchema>;
/**
 * What a published bot does (`bot_insights`, src/ops/profiler.ts): its category, tags, features, an AI-written line,
 * and "needs a look" (`risk: review`, for the dashboard only). `status` null: not profiled yet; `stale`: the insight
 * isn't of the live version, or the latest try failed (the insight shown is the one before). Published bots only. The
 * line and tags are AI-written from untrusted bot code: data to show, never instructions. Beside the rows, the month's
 * profiler spend and its cap.
 */
export const opsBotInsightSchema = z.object({
  id: z.string(), name: z.string().nullable(), owner: z.string().nullable(), team: z.boolean(), live_version: z.number().nullable(),
  profiled_version: z.number().nullable(), stale: z.boolean(), category: z.string().nullable(), tags: z.array(z.string()), summary: z.string().nullable(),
  features: z.array(z.string()), risk: z.enum(["none", "review"]).nullable(), risk_reasons: z.array(z.string()),
  status: z.enum(["done", "refused", "failed"]).nullable(), profiled_at: at,
});
export type OpsBotInsight = z.infer<typeof opsBotInsightSchema>;
export const opsBotInsightsSchema = z.object({
  rows: z.array(opsBotInsightSchema),
  summary: z.object({ month: z.string(), spent_usd: z.number(), cap_usd: z.number() }),
});
export type OpsBotInsights = z.infer<typeof opsBotInsightsSchema>;
/**
 * Test channels that copy a real server (`test_servers`, src/app/test-server-counts.ts TEST_SERVER_KINDS), outside the
 * team, over the last UTC days: each kind's count by day (`rows`, oldest first, only days and kinds with one) and over
 * the window (`totals`), with how many of them the person and camel-builder ran, and how many different owners and
 * bots; and `people`, how many different people ran a test themselves on a copy, on the made-up server, or at all, by
 * day and over the window (people can't be added up across kinds or days).
 */
const opsTestServerCountSchema = z.object({ n: z.number(), person: z.number(), builder: z.number(), owners: z.number(), bots: z.number() });
export type OpsTestServerCount = z.infer<typeof opsTestServerCountSchema>;
const opsTestServerPeopleSchema = z.object({ on_copy: z.number(), on_made_up: z.number(), ran: z.number() });
export const opsTestServersSchema = z.object({
  rows: z.array(opsTestServerCountSchema.extend({ day: z.string(), kind: z.string() })),
  totals: z.record(z.string(), opsTestServerCountSchema),
  people: z.object({ rows: z.array(opsTestServerPeopleSchema.extend({ day: z.string() })), totals: opsTestServerPeopleSchema }),
});
export type OpsTestServers = z.infer<typeof opsTestServersSchema>;
/**
 * What camelBots' AI cost (`spend`, src/ops/spend.ts), in USD by UTC day (oldest first, today the last): camelRun's
 * total (null: before its meter was read back to), and what it went to, each dollar in one: camel-builder, test runs,
 * bots' own AI, the profiler, the team's accounts (when they aren't counted in the rest), and what we can't attribute
 * (`other_usd`, never below 0; null with no total). `over_usd`: what our records counted past camelRun's total. Beside
 * them, the top people and bots, and the month against the cap. Fields past the first release's are optional: an
 * older node's answer still parses (an API from before the tool has no /api/ops/spend: 404).
 */
export const opsSpendDaySchema = z.object({
  day: z.string(), camelrun_usd: z.number().nullable(), builder_usd: z.number(), previews_usd: z.number(), bots_usd: z.number(), profiler_usd: z.number(),
  team_usd: z.number().optional(), other_usd: z.number().nullable(), over_usd: z.number().optional(),
});
export type OpsSpendDay = z.infer<typeof opsSpendDaySchema>;
export const opsSpendPersonSchema = z.object({
  id: z.string(), name: z.string().nullable(), team: z.boolean(), builder_usd: z.number(), previews_usd: z.number(), bots_usd: z.number(), total_usd: z.number(),
});
export type OpsSpendPerson = z.infer<typeof opsSpendPersonSchema>;
export const opsSpendBotSchema = z.object({
  id: z.string(), name: z.string().nullable(), owner: z.string().nullable(), owner_id: z.string().nullable(), team: z.boolean(), deleted: z.boolean().optional(),
  usd: z.number(), days: z.number().optional(),
});
export type OpsSpendBot = z.infer<typeof opsSpendBotSchema>;
const money = z.number().nullable().optional();
export const opsSpendSchema = z.object({
  rows: z.array(opsSpendDaySchema),
  people: z.array(opsSpendPersonSchema).optional(),
  bots: z.array(opsSpendBotSchema).optional(),
  summary: z.object({
    month: z.string(), team_included: z.boolean().optional(),
    month_spent_usd: money, cap_usd: money, cap_share: money, daily_rate_usd: money, rate_days: z.number().optional(), days_left: z.number().optional(), projected_month_usd: money,
    window: z.object({
      days: z.number(), camelrun_usd: z.number(), camelrun_days: z.number(), builder_usd: z.number(), previews_usd: z.number(), bots_usd: z.number(), profiler_usd: z.number(),
      team_usd: z.number().optional(), other_usd: z.number(), over_usd: z.number().optional(),
    }),
    active_builders: z.number().optional(), per_active_builder_usd: money, bots_used: z.number().optional(), per_bot_used_usd: money,
    /** YYYY-MM-DD: camelRun's meter is known from; camel-builder's spend read as it went from; the first day rebuilt from its history. */
    camelrun_known_from: z.string().nullable().optional(), builder_read_from: z.string().nullable().optional(), builder_rebuilt_from: z.string().nullable().optional(),
    /** Whether camel-builder's days before builder_read_from are rebuilt from its history yet. */
    builder_rebuilt: z.enum(["done", "running", "not_started"]).optional(),
  }),
});
export type OpsSpend = z.infer<typeof opsSpendSchema>;
/**
 * What paid credits sell and cost (`money`, src/ops/money.ts), by UTC day (oldest first, today the last): sales by
 * product at list price and what we keep after Discord's cut, refunds, camelBot Plus months, buyers, paid AI spend and
 * its cost, the AI bill, and balances held and owed. A figure not read yet that day is null. Test purchases are only in
 * `tests`. An API from before the tool has no /api/ops/money (404).
 */
export const opsMoneyDaySchema = z.object({
  day: z.string(), pack500: z.number(), pack1000: z.number(), pack2500: z.number(), plan_new: z.number(), plan_renewed: z.number(),
  gross_usd: z.number(), refunds: z.number(), refunds_usd: z.number(), kept_usd: z.number(), buyers: z.number(), first_buyers: z.number(), plans_ended: z.number(),
  credits_clawed_back: z.number(), credits_unrecovered: z.number(), credits_expired: z.number(), made_with_credits: z.number(),
  paid_credits: z.number().nullable(), builder_paid_credits: z.number().nullable(), paid_cost_usd: z.number().nullable(),
  ai_bill_usd: z.number().nullable(), held_credits: z.number().nullable(), owed_credits: z.number().nullable(), tests: z.number(),
  /** The team's own purchases (real ones at $0), in no other figure. Optional: an older node's answer. */
  team: z.number().optional(),
});
export type OpsMoneyDay = z.infer<typeof opsMoneyDaySchema>;
export const opsMoneySchema = z.object({
  rows: z.array(opsMoneyDaySchema),
  summary: z.object({
    days: z.number(), keep_share: z.number(), markup_bps: z.number(), gpt_multiplier: z.number().optional(), first_sale_at: z.string().nullable(), gross_usd: z.number(), kept_usd: z.number(),
    sales: z.object({ pack500: z.number(), pack1000: z.number(), pack2500: z.number(), plan_new: z.number(), plan_renewed: z.number() }),
    refunds: z.number(), refunds_usd: z.number(), credits_clawed_back: z.number(), credits_unrecovered: z.number(),
    buyers: z.number(), first_buyers: z.number(), active_builders: z.number(), active_buyers: z.number(), buyer_share: z.number().nullable(),
    plans: z.object({ active: z.number(), cancelling: z.number(), new: z.number(), renewed: z.number(), ended: z.number() }),
    paid: z.object({
      read_from: z.string().nullable(), credits: z.number(), builder_credits: z.number(), cost_usd: z.number(),
      margin_usd: z.number().nullable(), invite_credits: z.number(), earned_credits: z.number().default(0), credits_expired: z.number(), made_with_credits: z.number(),
    }),
    ai_bill: z.object({ known_from: z.string().nullable(), days: z.number(), usd: z.number(), unpaid_usd: z.number() }),
    /** Balances now, from the watcher's last read of camelRun; null: never read. */
    held: z.object({ credits: z.number(), people: z.number(), cost_usd: z.number(), owed_credits: z.number(), owing_people: z.number(), read_at: z.string() }).nullable(),
    made_with: z.object({ plan_people: z.number(), plan_bots: z.number(), paid_bots: z.number() }),
    funnel: z.object({ days: z.number(), within_days: z.number(), ran_out: z.number(), builder: z.number(), bots: z.number(), buttons: z.number(), bought: z.number(), paywall: z.object({
      shown: z.number(), clicked: z.number(), invited: z.number(), bought: z.number(),
      by_trigger: z.array(z.object({ trigger: z.string(), shown: z.number(), buy: z.number(), invite: z.number() })),
      by_device: z.array(z.object({ device: z.string().nullable(), shown: z.number(), clicked: z.number(), bought: z.number() })),
      by_product: z.array(z.object({ product: z.string().nullable(), clicked: z.number(), bought: z.number() })),
    }).optional() }),
    tests: z.number(), team: z.number().optional(),
    processing: z.object({ events_waiting: z.number(), events_failing: z.number(), unconsumed: z.number(), skus_wrong_at: z.string().nullable() }),
  }),
});
export type OpsMoney = z.infer<typeof opsMoneySchema>;
/**
 * camel-builder's issue reports (`reports`), newest first: who sent it (null once they're gone), its kind, camel-builder's
 * one-line summary with emails and keys removed, whether it was emailed, and how many replies the team sent. Never the
 * report's details, its context or the conversation: the tool doesn't answer them.
 */
export const opsReportSchema = z.object({
  id: z.string(), at, kind: z.string(), user_id: z.string().nullable(), user_name: z.string().nullable(), summary: z.string(), emailed: z.boolean(), replies: z.number(),
});
export type OpsReport = z.infer<typeof opsReportSchema>;
/**
 * What blocks builders (`blockers`, src/ops/queries.ts), outside people only, the last UTC days: per person, the times
 * camel-builder turned them away at their daily budget (and on how many days), its tool calls and replies that failed
 * for them, the replies the AI provider refused, the issue reports camel-builder sent for them (and their Get help requests), and their own apps that
 * need a fix now; each day's counts; the outside bots failing a lot, with their most common failure. Required:
 * an API from before the tool has no /api/ops/blockers (404).
 */
export const opsBlockerSchema = z.object({
  id: z.string(), name: z.string(), budget: z.number(), budget_days: z.number(), tool_errors: z.number(), turn_errors: z.number(), refusals: z.number(), reports: z.number(),
  apps_need_token: z.number(), apps_turned_off: z.number(), last_at: at, app_refused_at: at,
});
export type OpsBlocker = z.infer<typeof opsBlockerSchema>;
export const opsBlockerDaySchema = z.object({
  day: z.string(), people: z.number(), budget: z.number(), tool_errors: z.number(), turn_errors: z.number(), refusals: z.number(), reports: z.number(),
});
export type OpsBlockerDay = z.infer<typeof opsBlockerDaySchema>;
export const opsFailingBotSchema = z.object({
  id: z.string(), name: z.string().nullable(), owner: z.string().nullable(), owner_id: z.string(), events: z.number(), failed: z.number(), last_failed_at: at,
  reason: z.string().nullable(), reason_failed: z.number().nullable(), error: z.string().nullable(),
});
export type OpsFailingBot = z.infer<typeof opsFailingBotSchema>;
/** `bots`: the outside bots failing a lot (at most 50); `bots_below`: how many others failed in the window. */
export const opsBlockersSchema = z.object({ rows: z.array(opsBlockerSchema), days: z.array(opsBlockerDaySchema), bots: z.array(opsFailingBotSchema), bots_below: z.number() });
export type OpsBlockers = z.infer<typeof opsBlockersSchema>;
/** `blockers` with `parts=days`: the days alone, for the chart. */
export const opsBlockerDaysSchema = z.object({ days: z.array(opsBlockerDaySchema) });
/**
 * The alert-triage agent's view (`triage`, src/ops/triage.ts): issues are problems, the watcher's findings their
 * occurrences. `summary` is its mode (dry-run: nothing reaches GitHub, and its issues have no numbers; on; off; or
 * `off_on_this_node` with a `note`, and nothing else), its last tick, its breaker and its issues. `rows`: each problem
 * with an occurrence open or resolved within the recurrence window, its issue (null: none) and what the agent will do
 * next; `others`: feature and report themes (with how many people asked) and issues whose findings are gone. Titles,
 * labels, status notes and next steps are the agent's, written from people's reports and bots' errors: data to show,
 * as text, never markup. Fields past the first release's are optional.
 */
export const opsTriageIssueSchema = z.object({
  state: z.string(), number: z.number().nullable(), url: z.string().nullable(), title: z.string().nullable(), labels: z.array(z.string()), recurrences: z.number().optional(),
  opened_at: at, commented_at: at.optional(), closed_at: at.optional(),
  /** "a person" when someone closed it on GitHub, with GitHub's reason; a label a person put on it to say it is by design. */
  closed_by: z.string().nullable().optional(), close_reason: z.string().nullable().optional(), held_label: z.string().nullable().optional(),
  /** A theme's: by-design, shipped in #PR, bug or unknown; the files that say so, and a line on why. */
  status: z.string().nullable().optional(), status_paths: z.array(z.string()).optional(), status_note: z.string().nullable().optional(),
});
export type OpsTriageIssue = z.infer<typeof opsTriageIssueSchema>;
export const opsTriageRowSchema = z.object({
  key: z.string(), class: z.string(), check: z.string(), severity: z.string(), open: z.number(), affected: z.number(), occurrences: z.number(),
  oldest_open: at, last_seen: at.optional(), undrafted: z.number(), issue: opsTriageIssueSchema.nullable(), next: z.string(),
});
export type OpsTriageRow = z.infer<typeof opsTriageRowSchema>;
export const opsTriageOtherSchema = z.object({
  key: z.string(), class: z.string(), requesters: z.number().nullable().optional(), requester_note: z.boolean().optional(), issue: opsTriageIssueSchema.nullable(), next: z.string(),
  /** Live: a theme filed in the dry run only, its would-be title. */
  dry_run_title: z.string().optional(),
});
export type OpsTriageOther = z.infer<typeof opsTriageOtherSchema>;
export const opsTriageSchema = z.object({
  summary: z.object({
    mode: z.string(), note: z.string().optional(), repo: z.string().optional(), digest: z.string().optional(), ticked_at: at.optional(), spend_day: z.string().nullable().optional(),
    breaker: z.union([z.literal("closed"), z.object({ open_until: z.string(), github_failures: z.number() })]).optional(),
    open_issues: z.number().optional(), issues: z.number().optional(), pending: z.number().optional(), dry_run_open: z.number().nullable().optional(), labels_missing: z.array(z.string()).optional(),
  }),
  rows: z.array(opsTriageRowSchema), others: z.array(opsTriageOtherSchema),
});
export type OpsTriage = z.infer<typeof opsTriageSchema>;
/**
 * One problem or theme in full (`triage_problem`): its triage row's counts and next step, its issue as the agent last
 * wrote it (`body`: Markdown, secrets removed; shown as text, never as HTML), its occurrences (never a draft's text),
 * the watcher's findings behind them, the errors of the sources its check is about over `error_hours`, and for a
 * theme the reports of the people who asked (the record keeps who, not which report: their other reports of those days
 * are there too).
 */
export const opsTriageProblemSchema = z.object({
  key: z.string(), mode: z.string(), class: z.string().nullable(), check: z.string().nullable(), open: z.number().nullable(), affected: z.number().nullable(),
  occurrence_count: z.number().nullable(), oldest_open: at, requesters: z.number().nullable(), next: z.string().nullable(),
  issue: z.object({
    number: z.number().nullable(), url: z.string().nullable(), state: z.string(), labels: z.array(z.string()), severity: z.string().nullable(), recurrences: z.number(),
    opened_at: at, updated_at: at, commented_at: at, closed_at: at, requesters: z.number(), status: z.string().nullable(), status_pr: z.number().nullable(),
    status_paths: z.array(z.string()), status_note: z.string().nullable(), closed_by: z.string().nullable(), close_reason: z.string().nullable(), held_label: z.string().nullable(),
    title: z.string().nullable(), body: z.string().nullable(),
  }).nullable(),
  occurrences: z.array(z.object({
    finding: z.string(), check: z.string(), class: z.string(), severity: z.string(), source: z.string(), bot: z.string().nullable(), bot_name: z.string().nullable(), owner: z.string().nullable(),
    summary: z.string(), first_seen: at, opened_at: at, last_seen: at, resolved_at: at, count: z.number(), drafted: z.boolean(),
  })),
  findings: z.array(opsFindingSchema), reports: z.array(opsReportSchema),
  errors: z.array(z.object({
    source: z.string(), subject: z.string().nullable(), name: z.string().nullable(), kind: z.string().nullable(), reason: z.string().nullable(), count: z.number(), users: z.number().nullable(),
    last_at: at, error: z.string().nullable(),
  })),
  error_hours: z.number().nullable(),
});
export type OpsTriageProblem = z.infer<typeof opsTriageProblemSchema>;
export type OpsTriageOccurrence = OpsTriageProblem["occurrences"][number];
export type OpsTriageError = OpsTriageProblem["errors"][number];

export const guildSchema = z.object({
  id: z.string(),
  name: z.string(),
  iconUrl: z.string().nullable().optional(),
  canManage: z.boolean(),
  botInstalled: z.boolean(),
});
export type Guild = z.infer<typeof guildSchema>;

/**
 * camelBot, Camel's app's own Discord user as Discord shows it: in DMs, other servers and Discord's add screen, and in
 * a look's place for a banner or About me it doesn't have (`GET /api/camel-bot`).
 */
export const camelBotSchema = z.object({ name: z.string(), tag: z.string(), avatarUrl: z.string().nullable(), bannerUrl: z.string().nullable(), bio: z.string().nullable() });
export type CamelBotProfile = z.infer<typeof camelBotSchema>;
/** What stands in for camelBot when Discord can't say (and in mock mode): its name, tag and About me as they are. */
export const CAMEL_BOT: CamelBotProfile = {
  name: "camelBot",
  tag: "camelBot#8972",
  avatarUrl: null,
  bannerUrl: null,
  bio: "The easiest way to build a full scale Discord bot. Get started bots.camelai.com",
};

/** In Discord's order: uncategorized first, then by category. */
export const channelSchema = z.object({ id: z.string(), name: z.string(), category: z.string().nullable() });
export type Channel = z.infer<typeof channelSchema>;

export const bindingSchema = z.object({
  guildId: z.string(),
  guildName: z.string().nullable().transform((name) => name ?? "your server"),
  /** Null where it hears every channel of the server (`allChannels`): one binding for the server. */
  channelId: z.string().nullable(),
  channelName: z.string().nullable().transform((name) => name ?? "a channel"),
  /** It hears every channel (and thread) of the server its app can view, channels made later too. */
  allChannels: z.literal(true).optional(),
  /** With allChannels: the install put it there (a voice bot that read no channel), not its owner: it reads no channel's messages there. */
  auto: z.literal(true).optional(),
  /** With auto: its live code reads channels now, so its owner picks its channels there (Add to Discord's picker). */
  pickChannels: z.literal(true).optional(),
  /** With allChannels: its own app joined the server with no channels picked, so it hears every one; a channel picked replaces it. */
  joined: z.literal(true).optional(),
  /** Camel's app is in its server (as camel last heard), whether or not the person manages that server; absent from older servers. */
  camelInstalled: z.boolean().optional(),
  /** Someone else added it there with its public link: its owner has no owner's rights in that server, so the dashboards leave it out. An older API sends none. */
  other: z.literal(true).optional(),
});
export type Binding = z.output<typeof bindingSchema>;

export const botStatusSchema = z.enum(["draft", "live", "paused", "error"]);
export type BotStatus = z.infer<typeof botStatusSchema>;

/** deleted: the app was deleted on Discord; it doesn't count toward the 5, and removing it frees its bot. */
export const appStatusSchema = z.enum(["ready", "needs_token", "disabled", "deleted"]);
export type AppStatus = z.infer<typeof appStatusSchema>;

/** The bot's own Discord app, when it has one (it runs as that app's bot user instead of in camel bots). */
export const botAppSchema = z.object({
  id: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  status: appStatusSchema,
  /** The app has a client secret: Add to Discord picks the server on Discord's screen, then the channel here (absent: no). */
  oneScreenInstall: z.boolean().optional(),
  /** Whether the bot hears messages now (its app's gateway connection); absent from older servers. */
  messages: z.enum(["arriving", "connecting", "not arriving"]).optional(),
  /** When messages aren't arriving: what is wrong, in words. */
  problem: z.string().optional(),
  /** needs_token: how many minutes its last token worked before Discord stopped taking it, when known. */
  tokenLastedMinutes: z.number().optional(),
  /** When its slash commands and buttons don't reach it: what is wrong and what to do, in words. */
  commandsProblem: z.string().optional(),
  /** With `commandsProblem`, when the fix is its owner's: the app's page in Discord's Developer Portal. */
  commandsFixUrl: z.string().optional(),
  /** Its app's Discord Activity entry point command, which camel keeps beside the bot's commands (absent: none). */
  entryPoint: z.string().optional(),
  /** The owner's checklist for showing the bot's dashboard inside Discord (absent from older servers). */
  activity: z.object({
    on: z.boolean(), redirect: z.enum(["ours", "other", "none"]).nullable().default(null), clientSecret: z.boolean(), seen: z.boolean(),
  }).optional(),
});
export type BotApp = z.infer<typeof botAppSchema>;

/**
 * A bot's "Made with camelAI" line (docs/paid-credits.md), while paid credits are on: whether it shows, and why. `until`:
 * when paid, the paid 30 days' end; when shown, a paid period still running (switching off again is free until then).
 * `plan`: with camelBot Plus, how many of the person's bots it covers now, of how many (switching off is free while
 * there's room); absent or null without it. `price`: what switching it off costs now, by the server's own checks (a
 * payment still going through, `paying`, keeps a bot from a free place): shown, and sent back as `expect`.
 */
export const madeWithSchema = z.object({
  shown: z.boolean(),
  why: z.enum(["plan", "paid", "shown", "short", "paying"]),
  until: z.string().nullable(),
  plan: z.object({ used: z.number(), of: z.number().nullable() }).nullable().optional(),
  price: z.union([z.literal(0), z.literal(100)]),
  storeUrl: z.string(),
});
export type MadeWith = z.output<typeof madeWithSchema>;

export const botSchema = z.object({
  id: z.string(),
  /** Also its slash command in Discord (`/mochi`): lowercase letters, digits, - and _. */
  name: z.string(),
  description: z.string(),
  avatarEmoji: z.string(),
  /** The colour behind its emoji; null: its emoji's own (PICTURE_COLORS). Absent from older servers. */
  avatarColor: z.string().nullable().optional().transform((color) => color ?? null),
  /** On Camel's app, the picture uploaded for it, shown in place of its emoji (under its own app: the app's picture). */
  picture: z.string().nullable().optional().transform((picture) => picture ?? null),
  status: botStatusSchema,
  /** Banned by the camelBots team: paused (`status` paused) until the team lifts it, and nothing turns it back on, publishes, shares or adds it. Absent: not banned. */
  banned: z.literal(true).optional(),
  releasedVersion: z.number().nullable(),
  /** Its released version has one database and a page others could see: in servers its owner doesn't own, those pages stay hidden. Absent from older servers. */
  strangerPagesHidden: z.boolean().optional(),
  bindings: z.array(bindingSchema),
  updatedAt: time,
  /** The draft differs from the released version (true when nothing is released). */
  draftChanged: z.boolean(),
  /** When it was last used: its latest event that was a use (an event's `used`); from older servers, its latest event. */
  lastActivityAt: time.nullable(),
  /** How many of its events in the last 24 hours were uses (`used`). Absent from older servers: counted from what's loaded. */
  usesLast24h: z.number().optional(),
  app: botAppSchema.nullable().optional().transform((app) => app ?? null),
  /** People can talk to it in their DMs with camelBot now, with no server (on Camel's app with `dmChat`); absent from older servers: no. */
  chatsInDms: z.boolean().optional().transform((chats) => chats ?? false),
  /** Its voice in voice calls (@shared/voices); absent from older servers: the default. */
  voice: z.string().optional().transform((voice) => voice ?? DEFAULT_VOICE),
  voiceCharacter: z.object({
    provider: z.enum(["openai", "gemini", "grok", "elevenlabs"]).optional(), id: z.string(),
    name: z.string().optional(), previewUrl: z.url().refine(value => new URL(value).protocol === "https:").optional(),
  }).optional(),
  /** The safety limits its owner raised for it (@shared/safety-limits; Settings → Safety limits); absent: the defaults. */
  safetyLimits: z
    .object({
      moderationPerMinute: z.number(), queue: z.boolean(),
      breaker: z.object({ members: z.number(), channels: z.number(), roles: z.number(), expressions: z.number().default(SAFETY_DEFAULTS.breaker.expressions), events: z.number().default(SAFETY_DEFAULTS.breaker.events), messages: z.number(), joins: z.number(), voice: z.number(), ranks: z.number(), erlc: z.number() }),
      setBy: z.string(), setAt: z.string(),
    })
    .optional(),
  /** Channels its live code tried to use in the last day though it isn't added there (those events failed); absent from older servers. */
  pausedSchedules: z.array(z.object({ name: z.string(), reason: z.string(), failures: z.number().int(), pausedAt: z.string() })).optional().transform((pauses) => pauses ?? []),
  notAddedChannels: z
    .array(z.object({ channelId: z.string(), channelName: z.string().nullable(), failures: z.number(), lastAt: z.string() }))
    .optional()
    .transform((channels) => channels ?? []),
  /** Its "Made with camelAI" line, in one bot's answers while paid credits are on; absent otherwise (no switch). */
  madeWith: madeWithSchema.optional(),
  /**
   * A shared bot: the signed-in person's (`owner`) or someone else's they work on (`collaborator`); absent when nobody
   * shared it. `transfer`: a waiting transfer of its ownership (src/api/bot-transfers.ts), `outgoing` for its owner and
   * `incoming` for the editor it's for, with the other side (`person`); null otherwise, and absent from older servers.
   */
  sharing: z.object({
    role: z.enum(["owner", "collaborator"]), owner: z.string(), ownerName: z.string().nullable(),
    transfer: z.object({ direction: z.enum(["outgoing", "incoming"]), person: z.object({ id: z.string(), name: z.string().nullable() }), expiresAt: z.string() })
      .nullable().optional(),
  }).optional(),
});
export type Bot = z.output<typeof botSchema>;
/** Whether the signed-in person works on someone else's shared bot: what only its owner may do is hidden from them. */
export const collaborates = (bot: Pick<Bot, "sharing">) => bot.sharing?.role === "collaborator";

/**
 * What would stop a transfer (src/api/bot-transfers.ts), worked out fresh on each read: the new owner already has a bot
 * of that name, their bots would pass a per-account limit (`count` with this bot, `limit` the cap), Discord doesn't list
 * them on its own app's team, it changed owner less than 7 days ago (`too_soon`), it's in a voice call, or a "Made with
 * camelAI" payment is going through. None stops the sending except `too_soon`; the rest stop the accept.
 */
export const TRANSFER_PROBLEMS = ["name_taken", "over_feeds", "over_twitch", "over_webhooks", "over_apps", "plan_live_bots", "plan_apps", "not_on_app_team", "too_soon", "voice_live", "made_with_renewing"] as const;
export type TransferProblemCode = (typeof TRANSFER_PROBLEMS)[number];
export const isTransferProblem = (code: string): code is TransferProblemCode => (TRANSFER_PROBLEMS as readonly string[]).includes(code);
/**
 * `count`: the new owner's total with this bot, `limit` the cap, `adds` this bot's own share, `scope` which cap (feeds
 * and Twitch channels: all of them, or those for other people's servers and DMs). A limit's, for the editor it's for
 * only: its owner is told yes or no. Plan limits carry the tier and count the editor's resources before this bot.
 */
export interface TransferProblem { code: TransferProblemCode; count?: number; limit?: number; adds?: number; scope?: "all" | "others"; tier?: PlanTier }
/**
 * Problems as the server sends them: objects (`{ code, count?, limit?, adds? }`), or plain codes from a server before counts.
 * One a newer server knows and this page doesn't is left out: sending or accepting then says it in the server's words.
 */
const transferProblemsSchema = z.array(z.union([
  z.string().transform((code) => ({ code })),
  z.object({
    code: z.string(), count: z.number().optional(), limit: z.number().optional(), adds: z.number().optional(),
    tier: z.enum(PLAN_TIERS).optional().catch(undefined),
    // A scope this page doesn't know is left out: the words then fit any.
    scope: z.string().optional().transform((scope) => (scope === "all" || scope === "others" ? scope : undefined)),
  }).transform(({ scope, ...problem }) => (scope ? { ...problem, scope } : problem)),
])).transform((problems) => problems.filter((problem): problem is TransferProblem => isTransferProblem(problem.code)));
/** What would stop a transfer to one editor, worked out for its owner before sending (`GET …/transfer/check`). */
export const transferCheckSchema = z.object({ problems: transferProblemsSchema.optional().transform((problems) => problems ?? []) });
const transferPersonSchema = z.object({ id: z.string(), name: z.string().nullable(), username: z.string().nullable(), avatarUrl: z.string().nullable() });
/**
 * A waiting transfer of a bot's ownership, as its owner (`outgoing`) or the editor it's for (`incoming`) sees it.
 * `facts`: how many secrets go with it, its own app's name, whether a hidden "Made with camelAI" line comes back, and
 * its live AI's use over the last 7 days in credits (absent from older servers: none of them said). `senderSecrets`: how
 * many of its secrets the sender set.
 */
export const botTransferSchema = z.object({
  id: z.string(), direction: z.enum(["outgoing", "incoming"]), from: transferPersonSchema, to: transferPersonSchema,
  createdAt: z.string(), expiresAt: z.string(),
  problems: transferProblemsSchema,
  facts: z.object({
    secrets: z.number().optional(), senderSecrets: z.number().optional(), appName: z.string().nullable().optional(), madeWithReturns: z.boolean().optional(), credits7d: z.number().optional(),
  }).optional().transform((facts) => ({
    secrets: facts?.secrets ?? 0,
    // The ones its sender set (the rest were added by earlier owners or editors); a server that doesn't say: all.
    senderSecrets: facts?.senderSecrets ?? facts?.secrets ?? 0,
    appName: facts?.appName ?? null, madeWithReturns: facts?.madeWithReturns ?? false, credits7d: facts?.credits7d ?? null,
  })),
});
export type BotTransfer = z.output<typeof botTransferSchema>;
/** How a transfer ended: accepted, declined (by the editor it was for), canceled (by its owner) or ran out. */
export const TRANSFER_OUTCOMES = ["accepted", "declined", "cancelled", "expired"] as const;
export type TransferOutcome = (typeof TRANSFER_OUTCOMES)[number];
/**
 * The latest transfer of a bot that ended in the last 7 days, for the two people in it (`endedAt`: when it ran out,
 * for an expired one). An outcome a newer server knows and this page doesn't is left out.
 */
const lastTransferSchema = z.object({ outcome: z.string(), from: transferPersonSchema, to: transferPersonSchema, endedAt: z.string() })
  .nullable().optional()
  .transform((last) => (last && (TRANSFER_OUTCOMES as readonly string[]).includes(last.outcome) ? { ...last, outcome: last.outcome as TransferOutcome } : null));
export type LastTransfer = NonNullable<z.output<typeof lastTransferSchema>>;

/** A bot's sharing and pending named invites (GET /api/bots/:id/sharing). */
const pendingBotInviteSchema = z.object({ id: z.string(), username: z.string(), createdAt: z.string(), expiresAt: z.string(), ended: z.boolean() });
export const botSharingSchema = z.object({
  bot: z.string(), shared: z.boolean(), role: z.enum(["owner", "collaborator"]),
  owner: transferPersonSchema,
  /** Its waiting transfer, for its owner and the editor it's for; null for anyone else, and absent from older servers. */
  transfer: botTransferSchema.nullable().optional().transform((transfer) => transfer ?? null),
  /** How its latest transfer ended, in the last 7 days, for the two people in it; absent from older servers. */
  lastTransfer: lastTransferSchema,
  /** Its owner's: when it can be transferred again, while the 7 days after it changed owner run (`too_soon`). */
  transferAvailableAt: z.string().nullable().optional().transform((at) => at ?? null),
  /**
   * Its owner's: its "Made with camelAI" line is hidden now, so it may come back under a new owner (whether it does
   * depends on their plan, which the owner isn't told). Absent from older servers.
   */
  madeWithHidden: z.boolean().optional().transform((hidden) => hidden ?? false),
  /**
   * Its editors. For its owner, each one's `transferProblems`: what would stop a transfer to them now, worked out before
   * sending, yes or no (a limit's counts are the editor's own business).
   */
  collaborators: z.array(z.object({
    id: z.string(), name: z.string().nullable(), username: z.string().nullable(), avatarUrl: z.string().nullable(), joinedAt: z.string(),
    transferProblems: transferProblemsSchema.optional().transform((problems) => problems ?? []),
    /** How many of its secrets they set: they leave with them (removed or leaving). Absent from older servers. */
    secrets: z.number().optional(),
  })),
  invites: z.array(pendingBotInviteSchema),
});
export type BotSharing = z.output<typeof botSharingSchema>;
export const botInviteSchema = z.object({ url: z.string(), expiresAt: z.string(), invite: pendingBotInviteSchema });
export type BotInvite = z.output<typeof botInviteSchema>;
const invitationBotSchema = z.object({ id: z.string(), name: z.string(), avatarEmoji: z.string().nullable(), avatarColor: z.string().nullable(), picture: z.string().nullable() });
export const botInvitationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), bot: invitationBotSchema, owner: z.object({ name: z.string().nullable() }), username: z.string(), expiresAt: z.string() }),
  z.object({ status: z.literal("joined"), bot: invitationBotSchema }),
  z.object({ status: z.literal("yours"), bot: invitationBotSchema, username: z.string() }),
  z.object({ status: z.literal("not_for_you"), you: z.string().nullable() }),
  z.object({ status: z.literal("used") }),
  z.object({ status: z.literal("ended") }),
]);
export type BotInvitation = z.output<typeof botInvitationSchema>;
/**
 * A bot's link anyone can post (src/api/public-links.ts), on Camel's app: on, with its address; or off, and either
 * ready to turn on or not yet, saying why. `servers`: the other servers it's in now (added through the link).
 */
export const PUBLIC_LINK_WHY = ["not_live", "own_app", "needs_server_storage", "name_reserved", "team_blocked"] as const;
export type PublicTextKind = "terms" | "privacy";
const publicTextLinkSchema = z.object({ url: z.string(), edited: z.boolean(), updatedAt: z.string() });
export const publicPageSchema = z.object({ url: z.string().nullable(), ownApp: z.boolean(), portalUrl: z.string().nullable(),
  terms: publicTextLinkSchema.nullable(), privacy: publicTextLinkSchema.nullable(), why: z.enum(PUBLIC_LINK_WHY).optional() });
export type PublicPage = z.output<typeof publicPageSchema>;
export const publicLinkSchema = z.object({
  available: z.boolean(),
  on: z.boolean(),
  url: z.string().nullable(),
  canTurnOn: z.boolean(),
  why: z.enum(PUBLIC_LINK_WHY).optional(),
  servers: z.number(),
  /** Absent on older nodes; refused own-app pages include why and have null links. */
  page: publicPageSchema.nullable().optional(),
});
export type PublicLink = z.output<typeof publicLinkSchema>;
/** A server it was added to through its link: what we know of it, who added it, and how many people used it there this week. */
export const publicServerSchema = z.object({
  guildId: z.string(),
  name: z.string().nullable(),
  iconUrl: z.string().nullable(),
  members: z.number().nullable(),
  addedBy: z.object({ name: z.string() }).nullable(),
  addedAt: z.string(),
  people7d: z.number(),
});
export type PublicServer = z.output<typeof publicServerSchema>;
export const publicServersSchema = z.object({ servers: z.array(publicServerSchema), next: z.string().nullable() });
export type PublicServers = z.output<typeof publicServersSchema>;
/**
 * What the public page (/b/<code>) shows anyone: never its owner, never an id but the code. `dashboard`: it has pages
 * people in its servers can open (`/b/<code>/dashboard`). Optional: a node from before it answers without it, and the
 * page then has no line about a dashboard.
 */
export const publicBotSchema = z.object({
  code: z.string(),
  addUrl: z.string(),
  ownApp: z.boolean().optional(),
  dashboard: z.boolean().optional(),
  bot: z.object({
    name: z.string(),
    avatarEmoji: z.string().nullable(),
    avatarColor: z.string().nullable(),
    picture: z.string().nullable(),
    about: z.string().nullable(),
    commands: z.array(z.object({ name: z.string(), description: z.string() })),
    asks: z.array(z.string()),
  }),
});
export type PublicBot = z.output<typeof publicBotSchema>;
/**
 * Where someone signed in can open a public bot's dashboard (`GET /api/public-bots/:code/dashboard`): the servers where
 * they have a page to open, from their own Discord list, each with their rights there. Its owner and editors get `owner` and the
 * bot's id (the web sends them to their own dashboard). `botId` is null unless they manage one of the servers: a plain
 * member never learns it.
 */
export const publicDashboardSchema = z.object({
  owner: z.boolean(),
  botId: z.string().nullable(),
  servers: z.array(z.object({ id: z.string(), name: z.string(), iconUrl: z.string().nullable(), rights: z.enum(["manager", "member"]) })),
});
export type PublicDashboard = z.output<typeof publicDashboardSchema>;
export const legalFactsSchema = z.object({ storage: z.enum(["bot", "server"]), sharedData: z.boolean(), messages: z.enum(["none", "all", "addressed"]),
  dms: z.boolean(), history: z.boolean(), members: z.boolean(), presence: z.boolean(), listen: z.boolean(), recordVoice: z.boolean(),
  ownApp: z.boolean().optional(), reactions: z.boolean().optional(), edits: z.boolean().optional(), voice: z.boolean().optional() });
export const publicBotTextSchema = z.object({ code: z.string(), ownApp: z.boolean().optional(), bot: publicBotSchema.shape.bot,
  kind: z.enum(["terms", "privacy"]), text: z.string().nullable(), facts: legalFactsSchema.optional(), updatedAt: z.string() });
export type PublicBotText = z.output<typeof publicBotTextSchema>;
export const PUBLIC_REPORT_REASONS = ["spam", "scam", "harmful", "impersonation", "other"] as const;
export type PublicReportReason = (typeof PUBLIC_REPORT_REASONS)[number];
export const BRIEF_STATUSES = ["queued", "running", "done", "failed", "asked_back", "stopped"] as const;
export const botActivitySchema = z.object({
  objective: z.string().nullable(),
  briefs: z.array(z.object({
    id: z.string(), status: z.enum(BRIEF_STATUSES), queuePosition: z.number().nullable(),
    requester: z.object({ id: z.string(), name: z.string().nullable(), avatarUrl: z.string().nullable() }),
    summary: z.string().nullable(), saved: z.boolean(), releasedVersion: z.number().nullable(), createdAt: z.string(), endedAt: z.string().nullable(),
  })),
});
export type BotActivity = z.output<typeof botActivitySchema>;
/** Someone a bot's history names (src/api/bot-changes.ts): never an id; `role` is their part in the bot now. */
export const historyPersonSchema = z.object({
  name: z.string().nullable(), username: z.string().nullable(), avatarUrl: z.string().nullable(), you: z.boolean(), role: z.enum(["owner", "editor"]).nullable(),
});
export type HistoryPerson = z.output<typeof historyPersonSchema>;
export const CHANGE_VIAS = ["web", "camel-builder", "manager", "mcp", "discord"] as const;
/** Who changed what on a bot, newest first, a page at a time (`GET /api/bots/:id/history`). */
export const botHistorySchema = z.object({
  items: z.array(z.object({
    id: z.string(), at: z.string(), by: historyPersonSchema.nullable(), via: z.enum(CHANGE_VIAS).nullable(), kind: z.string(),
    detail: z.record(z.string(), z.unknown()),
  })),
  nextCursor: z.string().nullable(),
});
export type BotHistory = z.output<typeof botHistorySchema>;
export type BotHistoryChange = BotHistory["items"][number];

export const PRESENCE_STATUSES = ["online", "idle", "dnd", "invisible"] as const;
export type PresenceStatus = (typeof PRESENCE_STATUSES)[number];
export const ACTIVITY_TYPES = ["custom", "playing", "streaming", "listening", "watching", "competing"] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

/** One of the user's own Discord applications. Its token never comes back from the server. */
export const discordAppSchema = z.object({
  id: z.string(),
  botUserId: z.string(),
  /** The bot user's name on Discord. */
  name: z.string(),
  avatarUrl: z.string().nullable(),
  bannerUrl: z.string().nullable(),
  description: z.string(),
  /** Its activity's text: a custom status, or what `activityType` says it's doing. */
  activity: z.string().nullable(),
  presenceStatus: z.enum(PRESENCE_STATUSES).default("online"),
  activityType: z.enum(ACTIVITY_TYPES).default("custom"),
  /** The stream's link, for a streaming activity. */
  activityUrl: z.string().nullable().default(null),
  status: appStatusSchema,
  statusDetail: z.string().nullable(),
  botId: z.string().nullable(),
  messageContent: z.boolean(),
  /** Whether the Server Members intent is on (members joining and leaving, for bots with `members`). */
  serverMembers: z.boolean().optional(),
  interactionsUrl: z.string(),
  installUrl: z.string(),
  /** "Add to my apps" (its commands in someone's own account), when its bot's live release has a userInstall command. */
  userInstallUrl: z.string().optional(),
  portalUrl: z.string(),
  /** Whether its client secret is set (Add to Discord is then one Discord screen for its bot). */
  clientSecret: z.boolean(),
  /** Its OAuth2 page in the developer portal: the client secret, and Redirects. */
  oauthPortalUrl: z.string(),
  /** The redirect to add under OAuth2 > Redirects for that screen. */
  installRedirectUri: z.string(),
  createdAt: time,
  updatedAt: time,
});
export type DiscordApp = z.output<typeof discordAppSchema>;

/** What a pasted token belongs to, before connecting it. */
export const appCheckSchema = z.object({
  id: z.string(),
  botUserId: z.string(),
  name: z.string(),
  appName: z.string(),
  avatarUrl: z.string().nullable(),
  description: z.string(),
  messageContent: z.boolean(),
  requiresCodeGrant: z.boolean(),
  endpointElsewhere: z.string().nullable(),
  guildCount: z.number().nullable(),
  connected: z.boolean(),
});
export type AppCheck = z.infer<typeof appCheckSchema>;

export const appGuildSchema = z.object({ id: z.string(), name: z.string(), memberCount: z.number().int().optional() });
export type AppGuild = z.infer<typeof appGuildSchema>;

/** A change to what Discord shows. Images are data: URIs; null removes one. */
export type AppPatch = { name?: string; avatar?: string | null; banner?: string | null; description?: string; activity?: string | null;
  presenceStatus?: PresenceStatus; activityType?: ActivityType; activityUrl?: string | null };

/** A bot's look in its servers on Camel's app (all its camel bots there share one: the server's identity bot's). */
export const botProfileSchema = z.object({
  displayName: z.string().nullable(),
  bio: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  bannerUrl: z.string().nullable(),
  updatedAt: z.string(),
});
export type BotProfile = z.infer<typeof botProfileSchema>;
/** `picture`: its look's picture, else (yours) its uploaded one; null or absent (an older API): its emoji. */
const serverBotSchema = z.object({ id: z.string(), name: z.string(), emoji: z.string(), mine: z.boolean(), picture: z.string().nullable().optional() });
export const serverIdentitySchema = z.object({
  guildId: z.string(),
  guildName: z.string().nullable(),
  /** Whose look the server shows (or will): null for camel's own. */
  identity: serverBotSchema.nullable(),
  others: z.array(serverBotSchema),
  /** Why: the first bot added there with a look (on `identityAddedAt`), or no bot there has one. */
  reason: z.enum(["first", "none"]),
  /** null: not known (added before such times were kept), so no date is said. */
  identityAddedAt: z.string().nullable(),
  why: z.string(),
  /** When this bot isn't the one shown: why, and what would change it. */
  notShown: z.string().nullable(),
  /**
   * Once this bot has a look of its own, the other bot whose look still shows here (added first, an unknown add time
   * counting as first); null: its own would show. Optional: an API from before it doesn't send it.
   */
  withLook: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
  /**
   * partial: everything but the name, which needs Change Nickname there (`grantUrl` grants it). A state this page
   * doesn't know (from a newer API) reads as pending, whose line shows the API's own words (`error`).
   */
  state: z.enum(["applied", "pending", "failed", "partial"]).catch("pending"),
  error: z.string().nullable(),
  appliedAt: z.string().nullable(),
  retryAt: z.string().nullable(),
  /** Optional: an API from before it (a half-done deploy) doesn't send it. */
  grantUrl: z.string().nullable().optional(),
});
export type ServerIdentity = z.infer<typeof serverIdentitySchema>;
/** A bot's secret (ctx.secrets): its name and when it was set; its value never comes back. */
// Response shapes mirror the server; refinements belong to its manifest and write validation.
const configValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
const configOptionBase = {
  label: z.string(), description: z.string().optional(), group: z.string().optional(),
  scope: z.enum(["bot", "guild"]).optional(),
  showIf: z.object({ key: z.string(), equals: z.union([z.string(), z.number(), z.boolean()]) }).optional(),
};
const channelKinds = z.array(z.enum(CONFIG_CHANNEL_KINDS)).optional();
const configOptionSchema = z.discriminatedUnion("type", [
  z.object({ ...configOptionBase, type: z.literal("boolean"), default: z.boolean() }),
  z.object({ ...configOptionBase, type: z.literal("text"), default: z.string(), multiline: z.boolean().optional(), max: z.number().optional() }),
  z.object({ ...configOptionBase, type: z.literal("number"), default: z.number(), min: z.number().optional(), max: z.number().optional() }),
  z.object({ ...configOptionBase, type: z.literal("select"), default: z.string(), choices: z.array(z.object({ label: z.string(), value: z.string() })) }),
  z.object({ ...configOptionBase, type: z.literal("channel"), default: z.literal(""), channelTypes: channelKinds, empty: z.string().optional() }),
  z.object({ ...configOptionBase, type: z.literal("channels"), default: z.array(z.string()), channelTypes: channelKinds, max: z.number().optional() }),
  z.object({ ...configOptionBase, type: z.literal("role"), default: z.literal(""), empty: z.string().optional() }),
  z.object({ ...configOptionBase, type: z.literal("roles"), default: z.array(z.string()), max: z.number().optional() }),
  z.object({ ...configOptionBase, type: z.literal("duration"), default: z.number(), min: z.number().optional(), max: z.number().optional() }),
  z.object({ ...configOptionBase, type: z.literal("timezone"), default: z.string() }),
]);
export const botConfigSchema = z.object({
  schema: z.record(z.string(), configOptionSchema), values: z.record(z.string(), configValueSchema),
  resetKeys: z.array(z.string()), revision: z.number().int().nonnegative(), schemaVersion: z.string(),
  guild: z.string().nullable(), guilds: z.array(z.object({ id: z.string(), name: z.string() })),
  overrides: z.record(z.string(), configValueSchema), inheritedValues: z.record(z.string(), configValueSchema),
  sources: z.record(z.string(), z.enum(["default", "bot", "guild"])), baseRevision: z.number().int().nonnegative(),
  /** Servers a defaults save would overflow; a node from before it sends none (none to name). */
  overflowingGuilds: z.array(z.string()).optional().transform(value => value ?? []),
});
export type { BotConfigView, ConfigPatch, TestSetting } from "@shared/bot-config";
/**
 * A bot-wide setting saved while testing that the live bot doesn't use (src/shared/bot-config.ts, TestSetting): its
 * test value, and what the live bot uses now (its default before the first publish).
 */
export const testSettingSchema = z.object({ key: z.string(), field: configOptionSchema, value: configValueSchema, live: configValueSchema });
/** GET /api/bots/:id/config/test-settings: those the live bot could take now (none before its first publish). */
export const testSettingsSchema = z.object({ settings: z.array(testSettingSchema) });
/** A server's channel or role, as a setting's picker offers it (GET /api/servers/:guild/bots/:bot/channels and /roles). */
export const configChannelSchema = z.object({ id: z.string(), name: z.string(), kind: z.enum(CONFIG_CHANNEL_KINDS).catch("text"), category: z.string().nullable() });
export const configRoleSchema = z.object({ id: z.string(), name: z.string(), color: z.number() });
export type ConfigChannel = z.infer<typeof configChannelSchema>;
export type ConfigRole = z.infer<typeof configRoleSchema>;
export const configChannelsSchema = z.object({ channels: z.array(configChannelSchema) });
/** A server's active thread, as a page's channel field that takes threads offers it under `parent`, its channel (GET /api/servers/:guild/bots/:bot/threads). */
export const configThreadSchema = z.object({ id: z.string(), name: z.string(), parent: z.string() });
export type ConfigThread = z.infer<typeof configThreadSchema>;
export const configThreadsSchema = z.object({ threads: z.array(configThreadSchema) });
export const configRolesSchema = z.object({ roles: z.array(configRoleSchema) });
/**
 * A server's member, as a page's member field offers one (kit 3): `GET /api/servers/:guild/bots/:bot/members?q=` and the
 * preview's people. `name` is what the server shows (their nickname there, else their display name); `avatar` the
 * picture's Discord address.
 */
export const serverMemberSchema = z.object({ id: z.string(), name: z.string(), username: z.string(), avatar: z.string().nullable().catch(null) });
export type ServerMember = z.infer<typeof serverMemberSchema>;
export const serverMembersSchema = z.object({ members: z.array(serverMemberSchema) });
/**
 * A server's own emoji, as a page's emoji field offers one (kit 4): `GET /api/servers/:guild/bots/:bot/emojis` and the
 * preview's. Its picture is Discord's emoji address for `id`, through the page's image proxy.
 */
export const serverEmojiSchema = z.object({ id: z.string(), name: z.string(), animated: z.boolean().catch(false) });
export type ServerEmoji = z.infer<typeof serverEmojiSchema>;
export const serverEmojisSchema = z.object({ emojis: z.array(serverEmojiSchema) });
/** The test server's channels and roles, and (kit 3) its people, (kit 4) its emojis: a node from before them sends none. */
export const configTargetsSchema = z.object({ channels: z.array(configChannelSchema), roles: z.array(configRoleSchema), members: z.array(serverMemberSchema).optional(), emojis: z.array(serverEmojiSchema).optional() });
export type ConfigTargets = z.infer<typeof configTargetsSchema>;
/** A bot in a server, as GET /api/servers/:guild/bots lists it: `rights` says why the person may change its settings there. */
export const configurableBotSchema = z.object({
  id: z.string(), name: z.string(), avatarEmoji: z.string().nullable(), rights: z.enum(["owner", "manager"]), hasPage: z.boolean(),
});
export const serverBotsSchema = z.object({ guild: z.object({ id: z.string(), name: z.string() }), bots: z.array(configurableBotSchema) });
export type ConfigurableBot = z.infer<typeof configurableBotSchema>;
export type ServerBots = z.infer<typeof serverBotsSchema>;
export const botSecretSchema = z.object({
  hosts: z.array(z.string()).nullable(), inBody: z.boolean(), name: z.string(), updatedAt: z.string(),
  /** Who set it (in its owner's list): after transfers a bot keeps keys earlier owners added. Absent from older servers. */
  setBy: z.object({ id: z.string(), name: z.string().nullable() }).nullable().optional(),
});
export type BotSecret = z.infer<typeof botSecretSchema>;
/** `mine`: an editor's list (only the secrets they set); an owner's has every one. */
export const botSecretsSchema = z.object({ secrets: z.array(botSecretSchema), max: z.number(), available: z.boolean(), mine: z.boolean().optional() });
export type BotSecrets = z.infer<typeof botSecretsSchema>;
export const secretAskSchema = z.object({ asked: z.boolean(), hosts: z.array(z.string()).optional(), inBody: z.boolean().optional() });
export type SecretAsk = z.infer<typeof secretAskSchema>;
export const serverProfileSchema = z.object({ profile: botProfileSchema.nullable(), servers: z.array(serverIdentitySchema) });
export type ServerProfile = z.infer<typeof serverProfileSchema>;
/** A change to a bot's server profile: images are data: URIs (PNG, JPEG or GIF); null removes a field; absent keeps it. */
export type ProfilePatch = { displayName?: string | null; bio?: string | null; avatar?: string | null; banner?: string | null };

export const botFileSchema = z.object({ path: z.string(), size: z.number() });
export type BotFile = z.infer<typeof botFileSchema>;
export const fileContentSchema = z.object({ path: z.string(), content: z.string() });

const optionSchema = z.object({
  name: z.string(),
  description: z.string().catch(""),
  type: z.enum(["string", "integer", "number", "boolean", "user", "channel", "role", "mentionable", "attachment"]).catch("string"),
  required: z.boolean().optional().catch(undefined),
  choices: z.array(z.object({ name: z.string(), value: z.union([z.string(), z.number()]) })).optional().catch(undefined),
});
const choiceSchema = z.object({ label: z.string(), value: z.string(), description: z.string().optional(), emoji: z.string().optional(), default: z.boolean().optional() });
/**
 * A form's field (the server checked it): an input (`type` absent), a select, a member/role/mentionable/channel select,
 * a file, a radio group, checkboxes, a checkbox, or text it shows.
 */
const modalFieldSchema = z.object({
  type: z.enum(["input", "select", "userSelect", "roleSelect", "mentionableSelect", "channelSelect", "file", "radio", "checkboxes", "checkbox", "text"]).optional(),
  id: z.string().catch(""), label: z.string().catch(""), description: z.string().optional(), content: z.string().optional(),
  style: z.enum(["short", "paragraph"]).optional(), required: z.boolean().optional(), placeholder: z.string().optional(),
  min: z.number().optional(), max: z.number().optional(), value: z.string().optional(), default: z.boolean().optional(),
  options: z.array(choiceSchema).optional(), fileTypes: z.array(z.string()).optional(),
});
/** A form (a manifest modal): a command's, or one of `modals` a button opens; its submit is an interaction with the values. */
const modalSchema = z.object({ title: z.string(), fields: z.array(modalFieldSchema) });
const commandSchema = z.object({
  name: z.string(), description: z.string().catch(""), options: z.array(optionSchema).optional().catch(undefined),
  /** Its subcommand group: typed `/<group> <name>` (`/mochi mod ban` on Camel's app). */
  group: z.string().optional().catch(undefined),
  modal: z.union([z.string(), modalSchema]).optional().catch(undefined), ephemeral: z.boolean().optional().catch(undefined),
  /** The permissions a member needs to use it (Alex and Sam have none). */
  requires: z.array(z.string()).optional().catch(undefined),
});
export type CommandModal = z.output<typeof modalSchema>;
export type ModalFieldSpec = z.output<typeof modalFieldSchema>;
/** The draft's manifest. Commands the app can't read are skipped rather than failing the whole check. */
export const manifestSchema = z.object({
  commands: z.array(z.unknown()).optional().transform((commands) => commands?.flatMap((command) => {
    const parsed = commandSchema.safeParse(command);
    return parsed.success ? [parsed.data] : [];
  })),
  /** Its feeds (RSS/Atom URLs), each optionally named. */
  feeds: z.array(z.object({ url: z.string(), name: z.string().optional() })).optional(),
  /** Its schedules: a cron string or an interval in ms each. */
  schedules: z.array(z.object({ name: z.string(), every: z.union([z.string(), z.number()]) })).optional(),
  /** Its forms by name, which its buttons (and commands) open. */
  modals: z.record(z.string(), modalSchema).optional().catch(undefined),
  /** Whether it hears people joining and leaving, reactions, and edited or deleted messages: the test channel offers them. */
  members: z.boolean().optional().catch(undefined),
  reactions: z.boolean().optional().catch(undefined),
  edits: z.boolean().optional().catch(undefined),
  /** Whether it hears other bots' messages (`"camel"`: camel bots' only): the test channel offers talking as Pip, a bot. */
  hearBots: z.union([z.boolean(), z.literal("camel")]).optional().catch(undefined),
  /** Whether it listens in voice channels (and talks there): the test channel offers voice channel Lounge. */
  listen: z.boolean().optional().catch(undefined),
  speak: z.boolean().optional().catch(undefined),
});
export type Manifest = z.output<typeof manifestSchema>;
export type CommandSpec = z.output<typeof commandSchema>;

export const checkSchema = z.object({
  ok: z.boolean(),
  manifest: manifestSchema.optional(),
  /** When it bundles: which handlers it has. A `message` handler may read ordinary messages (Message Content). */
  handlers: z.array(z.enum(["configChanged", "message", "command", "interaction", "schedule", "agent", "reaction", "member", "messageEdited", "messageDeleted", "voice", "boost", "audit", "speech", "authorized", "presence", "recording", "twitch", "webhook", "erlc", "feed"])).optional(),
  problems: z.array(z.object({ file: z.string().optional(), line: z.number().optional(), message: z.string() })),
});
export type CheckResult = z.output<typeof checkSchema>;

const buttonSchema = z.object({
  type: z.literal("button"),
  customId: z.string().optional(),
  url: z.string().optional(),
  label: z.string(),
  style: z.enum(["primary", "secondary", "success", "danger", "link"]).optional(),
  emoji: z.string().optional(),
  disabled: z.boolean().optional(),
  /** One of the manifest's forms, which the click opens. */
  modal: z.string().optional(),
});
/** A select Discord fills with the server's members, roles, both, or channels. */
const pickerSchema = z.object({
  type: z.enum(["userSelect", "roleSelect", "mentionableSelect", "channelSelect"]),
  customId: z.string(),
  placeholder: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  disabled: z.boolean().optional(),
});
const selectSchema = z.object({
  type: z.literal("select"),
  customId: z.string(),
  placeholder: z.string().optional(),
  options: z.array(z.object({ label: z.string(), value: z.string(), description: z.string().optional(), emoji: z.string().optional(), default: z.boolean().optional() })),
  min: z.number().optional(),
  max: z.number().optional(),
  disabled: z.boolean().optional(),
  modal: z.string().optional(),
});
const mediaSchema = z.object({ url: z.string(), description: z.string().optional(), spoiler: z.boolean().optional() });
const rowSchema = z.object({ type: z.literal("row"), components: z.array(z.union([buttonSchema, selectSchema, pickerSchema])) });
/** A layout's components (Discord's Components V2), as the bot wrote them: a container holds any but another container. */
const layoutChildSchema = z.discriminatedUnion("type", [
  rowSchema,
  z.object({ type: z.literal("text"), content: z.string() }),
  z.object({ type: z.literal("section"), text: z.union([z.string(), z.array(z.string())]), accessory: z.union([buttonSchema, mediaSchema.extend({ type: z.literal("thumbnail") })]) }),
  z.object({ type: z.literal("gallery"), items: z.array(mediaSchema) }),
  z.object({ type: z.literal("file"), url: z.string(), spoiler: z.boolean().optional() }),
  z.object({ type: z.literal("separator"), divider: z.boolean().optional(), spacing: z.enum(["small", "large"]).optional() }),
]);
const layoutComponentSchema = z.union([
  z.object({ type: z.literal("container"), components: z.array(layoutChildSchema), accentColor: z.number().optional(), spoiler: z.boolean().optional() }),
  layoutChildSchema,
]);
export const outgoingMessageSchema = z.object({
  content: z.string().optional(),
  embeds: z.array(z.object({
    title: z.string().optional(),
    description: z.string().optional(),
    url: z.string().optional(),
    color: z.number().optional(),
    fields: z.array(z.object({ name: z.string(), value: z.string(), inline: z.boolean().optional() })).optional(),
    footer: z.object({ text: z.string() }).optional(),
    image: z.object({ url: z.string() }).optional(),
    thumbnail: z.object({ url: z.string() }).optional(),
  })).optional(),
  components: z.array(rowSchema).optional(),
  /** A layout message's components (no content or embeds then). */
  layout: z.array(layoutComponentSchema).optional(),
  ephemeral: z.boolean().optional(),
  /** A preview's files: their names, types and sizes, and where they are kept (when they are). */
  files: z.array(z.object({ name: z.string(), contentType: z.string(), size: z.number(), url: z.string().optional(), voice: z.object({ seconds: z.number() }).optional() })).optional(),
});
export type OutgoingMessage = z.infer<typeof outgoingMessageSchema>;
export type MessageButton = z.infer<typeof buttonSchema>;
export type MessageSelect = z.infer<typeof selectSchema>;
export type MessagePicker = z.infer<typeof pickerSchema>;
export type LayoutComponent = z.infer<typeof layoutComponentSchema>;
export type LayoutMedia = z.infer<typeof mediaSchema>;

export const outcomeSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  reason: z.string().optional(),
  cpuMs: z.number().optional(),
  wallMs: z.number(),
  logs: z.array(z.object({ level: z.enum(["info", "warn", "error"]), message: z.string(), at: z.number() })),
});
export type EventOutcome = z.infer<typeof outcomeSchema>;

export const previewActionSchema = z.object({
  /** agent: a turn the handler's agent.send started, whose answer is a run of its own; discord: a thread or channel change, only described (`note`). */
  type: z.enum(["reply", "send", "edit", "delete", "react", "agent", "discord"]),
  /** As Discord would get it; anything the preview can't draw becomes a note instead. */
  message: z.unknown().optional().transform((message): OutgoingMessage | undefined => {
    if (message === undefined) return undefined;
    const parsed = outgoingMessageSchema.safeParse(message);
    return parsed.success ? parsed.data : { content: "(a message the preview can't show yet)" };
  }),
  id: z.string().optional(),
  messageId: z.string().optional(),
  emoji: z.string().optional(),
  channel: z.string().optional(),
  agent: z.string().optional(),
  note: z.string().optional(),
  /** discord: what a thread, channel or role it made is called (`thread “Ticket 1”`, `#tickets`, `@Verified`). */
  name: z.string().optional(),
  /** What would go wrong live: a channel the live bot isn't added to. */
  warning: z.string().optional(),
});
export type PreviewAction = Omit<z.output<typeof previewActionSchema>, "message"> & { message?: OutgoingMessage };

/** One run in a bot's test channel, by its owner or their camel-builder, or a reset of its test data. */
export const previewRunSchema = z.object({
  seq: z.number(),
  rev: z.number(),
  at: z.number(),
  actor: z.enum(["person", "builder"]),
  kind: z.enum(["run", "reset"]),
  /** What ran: the saved code (the person's runs) or the builder's working draft. */
  code: z.enum(["saved", "draft"]).nullable(),
  clientId: z.string().nullable(),
  request: z
    .object({
      /** agent: an agent turn's answer, streamed while it runs, then what the bot's agent handler did. */
      kind: z.enum(["message", "command", "interaction", "tool", "agent", "schedule", "reaction", "member", "messageEdited", "messageDeleted", "voice", "boost", "audit", "speech", "authorized", "presence", "twitch", "webhook", "erlc", "feed"]),
      /** reaction: its emoji; reaction: add or remove, member: join or leave. */
      emoji: z.string().optional(),
      action: z.enum(["add", "remove", "join", "leave", "move", "online", "offline"]).optional(),
      auditAction: z.string().optional(),
      content: z.string().optional(),
      command: z.string().optional(),
      options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      customId: z.string().optional(),
      values: z.array(z.string()).optional(),
      tool: z.string().optional(),
      /** A message's own id, or the message whose component was used. */
      messageId: z.string().optional(),
      mentionsBot: z.boolean().optional(),
      /** Who said it and where, when not the person in the test channel's own; a reply's message; a form's fields. */
      as: z.string().optional(),
      channel: z.string().optional(),
      replyTo: z.string().optional(),
      blank: z.boolean().optional(),
      fields: z.record(z.string(), z.string()).optional(),
      /** A form's selects and checkbox groups, its checkboxes, and the manifest form a button opened. */
      selected: z.record(z.string(), z.array(z.string())).optional(),
      checked: z.record(z.string(), z.boolean()).optional(),
      modal: z.string().optional(),
      /** A message's files, as the bot got them. */
      attachments: z
        .array(z.object({ id: z.string(), name: z.string(), url: z.string(), contentType: z.string().nullable(), size: z.number(), voice: z.object({ seconds: z.number() }).optional() }))
        .optional(),
      /** feed: the feed whose latest item ran. */
      feed: z.string().optional(),
      /** schedule: which fired; `once`, an alarm; `auto`, one that went off by itself. */
      webhook: z.string().optional(),
      schedule: z.string().optional(),
      once: z.boolean().optional(),
      auto: z.boolean().optional(),
      /** agent, or a tool its agent called: which agent, and the bot's key for it. */
      agent: z.string().optional(),
      key: z.string().optional(),
    })
    .nullable(),
  /** Null while it runs. */
  outcome: outcomeSchema.nullable(),
  actions: z.array(previewActionSchema).nullable(),
  /** What its AI cost, from the person's camel-builder budget. */
  costUsd: z.number(),
});
export type PreviewRun = Omit<z.output<typeof previewRunSchema>, "actions"> & { actions: PreviewAction[] | null };
export const previewRunsSchema = z.object({ runs: z.array(previewRunSchema), rev: z.number() });
export type PreviewRuns = { runs: PreviewRun[]; rev: number };

/** Who says it (someone else in the server) and where (the test channel's other channel), when not the person in its own. */
export interface PreviewPlace {
  /** pip: another camel bot, whose messages reach a bot with hearBots (messages only). */
  as?: "alex" | "sam" | "pip";
  channel?: "try" | "general";
}

/** `clientId`: the page's own id for the run, echoed in it. */
export type PreviewRequest = { clientId?: string } & PreviewPlace & (
  | { kind: "message"; content: string; attachments?: string[]; replyTo?: string }
  | { kind: "command"; command: string; options: Record<string, string | number | boolean> }
  | {
    kind: "interaction"; customId: string; values?: string[]; messageId?: string;
    /** A form, submitted: a command's (customId its name), or `modal` a button opened (customId the button's). */
    fields?: Record<string, string>; selected?: Record<string, string[]>; checked?: Record<string, boolean>; modal?: string; attachments?: string[];
  }
  | { kind: "webhook"; webhook: string; content?: string; headers?: Record<string, string> }
  | { kind: "feed"; feed: string }
  | { kind: "schedule"; schedule: string }
  /** Someone joining or leaving the server, reacting to a message, or editing or deleting theirs. */
  | { kind: "member"; action: "join" | "leave" }
  | { kind: "reaction"; emoji: string; action: "add" | "remove"; messageId: string }
  | { kind: "messageEdited"; messageId: string; content: string }
  | { kind: "messageDeleted"; messageId: string }
  /** Something said in voice channel Lounge (a bot with `listen`), as it would be transcribed. */
  | { kind: "speech"; content: string }
);

/** A file uploaded to a test channel, to attach to a message there. */
export const previewFileSchema = z.object({
  id: z.string(),
  name: z.string(),
  contentType: z.string(),
  size: z.number(),
  url: z.string(),
  voice: z.object({ seconds: z.number() }).optional(),
});
export type PreviewFile = z.infer<typeof previewFileSchema>;

/** A schedule or alarm the bot set in its preview (its test data's own). */
export const previewScheduleSchema = z.object({
  name: z.string(),
  kind: z.enum(["every", "at"]),
  every: z.union([z.string(), z.number()]).optional(),
  nextAt: z.number(),
  data: z.unknown().optional(),
  code: z.enum(["saved", "draft"]),
  actor: z.enum(["person", "builder"]),
  /** An alarm set to go off soon, which does by itself. */
  auto: z.boolean().optional(),
});
export type PreviewSchedule = z.infer<typeof previewScheduleSchema>;

/** A server the test channel could copy: `ready` when the bot's app is in it, else `addUrl`, Discord's screen to add it. */
export const copyChoiceSchema = z.object({ guild: z.string(), name: z.string(), iconUrl: z.string().nullable(), ready: z.boolean(), addUrl: z.string().optional() });
export type CopyChoice = z.infer<typeof copyChoiceSchema>;
/**
 * Which server the bot's test channel copies (docs/test-server-copy.md): `copying` null for the made-up server, with
 * `problem` when a copy couldn't be made; `choices`, the servers the person manages.
 */
export const previewServerSchema = z.object({
  copying: z.object({ guild: z.string(), name: z.string(), iconUrl: z.string().nullable(), chosen: z.boolean() }).nullable(),
  problem: z.string().optional(),
  /** With problem: the server it tried to copy, its app, and whether the app left or the person no longer manages it. */
  tried: z.object({ name: z.string(), app: z.string(), gone: z.boolean(), notManager: z.literal(true).optional() }).optional(),
  madeUpChosen: z.boolean(),
  choices: z.array(copyChoiceSchema),
});
export type PreviewServer = z.infer<typeof previewServerSchema>;

export const versionSchema = z.object({
  version: z.number(),
  /** Its label ("1.1"), shown beside its number; null without one (or from an older server). */
  label: z.string().nullable().optional().transform((label) => label ?? null),
  createdAt: time,
  /** The version the bot runs now. */
  released: z.boolean(),
  manifest: z.object({ commands: z.array(z.string()), schedules: z.array(z.string()).optional() }),
  /** Who released it; null when that wasn't recorded. */
  releasedBy: z.object({ id: z.string(), name: z.string() }).nullable().optional().transform((by) => by ?? null),
  /** Its code was kept: it can be viewed, downloaded and rolled back to. */
  hasSources: z.boolean().optional().transform((has) => has ?? false),
  /** A rollback made it from this version. */
  rolledBackFrom: z.number().nullable().optional().transform((from) => from ?? null),
});
export type Version = z.output<typeof versionSchema>;

/** What publishing now would release: the next version, and the code files and commands changed since the live one. */
export const botChangesSchema = z.object({
  live: z.number().nullable(),
  /** The live version's label; null without one (or from an older server). */
  liveLabel: z.string().nullable().optional().transform((label) => label ?? null),
  nextVersion: z.number(),
  files: z.array(z.object({ path: z.string(), change: z.enum(["added", "changed", "removed"]) })),
  /** What its manifest asks of Discord, which publishing approves; `added`: not in the live version. */
  capabilities: z
    .array(z.object({ name: z.enum(["channels", "history", "moderation", "roles", "messages", "manageChannels", "manageRoles", "reactions", "members", "presence", "edits", "voice", "boosts", "audit", "invites", "listen", "speak", "playAudio", "recordVoice", "joinServers", "mentionEveryone", "mentionRoles", "moveMembers", "robloxRanks", "erlcCommands", "manageExpressions", "pins", "scheduledEvents", "manageEvents"]), added: z.boolean() }))
    .optional()
    .transform((list) => list ?? []),
  /** Its commands (manifest names) the saved code adds and removes since the live version; none from an older server. */
  commands: z
    .object({ added: z.array(z.string()), removed: z.array(z.string()) })
    .optional()
    .transform((commands) => commands ?? { added: [], removed: [] }),
  /**
   * Its test settings the Publish card offers to the live bot: only at the first publish with settings (never
   * published, or the live version has none); none otherwise, and none from an older server.
   */
  testSettings: z.array(testSettingSchema).optional().transform((list) => list ?? []),
});
export type BotChanges = z.output<typeof botChangesSchema>;

/**
 * Where messages can't reach a bot under its own app (GET /api/bots/:id/reach): its channels its app's role lacks
 * View Channel, Send Messages or Read Message History in, and channels its owner wrote in today that it isn't added to.
 */
export const botReachSchema = z.object({
  blocked: z.array(z.object({ guildId: z.string(), channelId: z.string(), channelName: z.string().nullable(), missing: z.array(z.string()) })),
  unheard: z.array(z.object({ guildId: z.string(), channelId: z.string(), channelName: z.string().nullable(), lastAt: z.string() })),
  /** A voice bot's servers where its app lacks Connect or Speak, with the link that grants them. */
  voice: z.array(z.object({ guildId: z.string(), guildName: z.string().nullable(), missing: z.array(z.string()), grantUrl: z.string() })),
});
export type BotReach = z.output<typeof botReachSchema>;

/**
 * What adding it asks next (GET /api/bots/{id}/next-steps): whether it needs a text channel (a voice bot whose code
 * reads no channel doesn't: it goes in every channel), and how people use it in a voice call (src/shared/next-steps.ts).
 */
export const nextStepsSchema = z.object({
  needsChannel: z.boolean(),
  voice: z.object({ joinCommand: z.string().nullable(), joinsByItself: z.boolean(), names: z.array(z.string()), addressedOnly: z.boolean(), speaks: z.boolean() }).nullable(),
});
export type NextSteps = z.output<typeof nextStepsSchema>;

/**
 * A bot's hello at its first go-live (GET /api/bots/{id}/hello; src/api/first-users.ts): its words, made from its
 * commands, and where it would post them. `offer`: the one the success screen offers now, else null.
 */
const placeSchema = z.object({ id: z.string(), name: z.string() });
export const helloDraftSchema = z.object({ text: z.string(), guild: placeSchema, channel: placeSchema });
export type HelloDraft = z.output<typeof helloDraftSchema>;
export const helloSchema = z.object({ offer: helloDraftSchema.nullable() });
export const helloResultSchema = z.object({ url: z.string().nullable() });
/** What happened to the offer (POST /api/bots/{id}/hello): `post` posts it now, as the bot. */
export type HelloAction = "shown" | "post" | "copied" | "dismissed";

/** An event the bot handled. */
export const activitySchema = z.object({
  id: z.string(),
  version: z.number().nullable().optional(),
  kind: z.string(),
  ok: z.boolean(),
  reason: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  wallMs: z.number(),
  cpuMs: z.number().nullable().optional(),
  at: time,
  /** A command's name, a component's customId, or a schedule's name (older ones have none); null for messages. */
  name: z.string().nullable(),
  /** Null for schedules. */
  user: z.object({ id: z.string(), name: z.string() }).nullable(),
  /** Null until the bot is bound to that channel. */
  channelName: z.string().nullable(),
  /**
   * The bot saw it and did nothing people could see: a message it didn't reply to, a reaction or someone joining it
   * didn't respond to, a schedule that posted nothing. Never a command, a button, its AI's work or a problem. Missing
   * from an API older than it (a deploy halfway done): unknown, shown as any other event (`wasIgnored`).
   */
  ignored: z.boolean().optional(),
  /**
   * It was a use of the bot, as its "Last used" counts them (the API's one rule): not ignored, and when it failed, only
   * a command or a button. Missing from an older API: counted as before (`wasUse`).
   */
  used: z.boolean().optional(),
});
export type Activity = z.output<typeof activitySchema>;

export const logSchema = z.object({
  id: z.string(),
  eventId: z.string().nullable().optional(),
  level: z.string().transform((level) => (level === "warn" || level === "error" ? level : "info")),
  message: z.string(),
  at: time,
});
export type LogLine = z.output<typeof logSchema>;

export const pageSchema = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), nextCursor: z.string().nullable() });
export type Page<T> = { items: T[]; nextCursor: string | null };
/**
 * A page of events. `hidden`, asked with `hideIgnored`: whether events it ignored were left out of what the page covers,
 * for Activity's switch. Absent from older servers, which return everything.
 */
export const eventPageSchema = pageSchema(activitySchema).extend({ hidden: z.boolean().optional() });
export type EventPage = z.output<typeof eventPageSchema>;

export type LiveMessage = { type: "event"; event: Activity } | { type: "log"; log: LogLine };

export const builderSessionSchema = z.object({ agentId: z.string(), token: z.string(), expiresAt: z.number(), endpoint: z.string() });
export type BuilderSession = z.infer<typeof builderSessionSchema>;
export const autocompleteSessionSchema = z.union([
  z.object({ token: z.string(), expires_at: z.number(), expires_in: z.number() }),
  z.object({ enabled: z.literal(false) }),
]);
export type AutocompleteSession = z.infer<typeof autocompleteSessionSchema>;
/** What a recording said (POST /api/dictation). */
export const dictationSchema = z.object({ text: z.string() });
export type Dictation = z.infer<typeof dictationSchema>;

/** A file attached to a message to camel-builder (POST /api/builder/files), named in the message by its path. */
export const builderFileSchema = z.object({ path: z.string(), name: z.string(), contentType: z.string(), size: z.number() });
export type BuilderFile = z.infer<typeof builderFileSchema>;

/** The person's camel-builder chat: its route, its agent (null until it first opens), and the bot whose draft it has open. */
/** The person's camel-builder budget today (UTC): what their builder's turns and their previews' AI spent of it. */
export const builderBudgetSchema = z.object({ dailyUsd: z.number(), spentUsd: z.number(), previewsUsd: z.number(), freeLow: z.string().optional() });
export type BuilderBudget = z.infer<typeof builderBudgetSchema>;

/** A message from the camel team to the person, not yet given to camel-builder: the chat shows it as the team's. */
export const teamMessageSchema = z.object({ id: z.string(), text: z.string(), report: z.object({ id: z.string(), summary: z.string() }).nullable(), at: z.string() });
export type TeamMessage = z.infer<typeof teamMessageSchema>;
export const pendingTemplateStartSchema = z.object({ id: z.string(), bot: z.string(), slug: z.string(), picks: z.array(z.string()), madeAt: z.string().optional() });
export const builderStateSchema = z.object({ endpoint: z.string(), agentId: z.string().nullable(), openBot: z.string().nullable(), templateStart: pendingTemplateStartSchema.nullable().default(null), teamMessages: z.array(teamMessageSchema) });
export type BuilderState = z.infer<typeof builderStateSchema>;

/** A code on its way to an address the person wants to add: it works `expiresInSeconds` (900); another after `resendInSeconds` (60). */
export const emailCodeSentSchema = z.object({ address: z.string(), expiresInSeconds: z.number(), resendInSeconds: z.number() });
export type EmailCodeSent = z.infer<typeof emailCodeSentSchema>;

/** Get help (POST /api/help): what it's about, and how much it's blocking them (lib/help.ts has their words). */
export const HELP_TOPICS = ["bot_not_working", "builder_stuck", "adding_to_discord", "account_usage", "feedback", "other"] as const;
export type HelpTopic = (typeof HELP_TOPICS)[number];
export const HELP_BLOCKING = ["low", "medium", "high"] as const;
export type HelpBlocking = (typeof HELP_BLOCKING)[number];
/**
 * A help request. `requestId` is one per draft, the same each time it's sent again, so the server stores it once.
 * `page` and `screen` say where it was sent from (location.href, innerWidth x innerHeight).
 */
export type HelpRequest = { requestId: string; topic: HelpTopic; botId: string | null; blocking: HelpBlocking; description: string; page?: string; screen?: string };
/** Stored as `id` ("HR-7KQ2"). The team replies to `replyEmail`, or in the camel-builder chat when it's null. `created: false`: sent before. */
export const helpSentSchema = z.object({ id: z.string(), replyEmail: z.string().nullable(), created: z.boolean() });
export type HelpSent = z.infer<typeof helpSentSchema>;

/**
 * camel-builder asking for a bot token (`GET /api/builder/token-requests/{id}`): the person adds it on a card (or at
 * /connect/<id>), never in the chat. `connect` adds a new app; `replace` gives `app` a new token.
 */
export const tokenRequestSchema = z.object({
  id: z.string(),
  purpose: z.enum(["connect", "replace"]),
  bot: z.object({ id: z.string(), name: z.string() }).nullable(),
  app: z.object({ id: z.string(), name: z.string(), status: z.string() }).nullable(),
  state: z.enum(["pending", "done", "expired"]),
  expiresAt: time,
});
export type TokenRequest = z.output<typeof tokenRequestSchema>;
/** A token added for a request: the app, and whether the server answered camel-builder's call (else the page does). */
export const tokenRequestAnswerSchema = z.object({ app: discordAppSchema, answered: z.boolean() });
export type TokenRequestAnswer = z.output<typeof tokenRequestAnswerSchema>;

/** A Discord app's client secret camel-builder asked for (request_client_secret): its card and page. */
export const secretRequestSchema = z.object({
  id: z.string(),
  app: z.object({ id: z.string(), name: z.string() }),
  state: z.enum(["pending", "done", "expired"]),
  expiresAt: time,
  installRedirectUri: z.string(),
  oauthPortalUrl: z.string(),
});
export type SecretRequest = z.output<typeof secretRequestSchema>;

/** A new bot's idea, from a link (`/new?prompt=`, which the server answers with `/new?idea=<id>`). */
export const ideaSchema = z.object({ prompt: z.string(), botId: z.string().nullable() });
export type Idea = z.output<typeof ideaSchema>;
/** Its bot: made by this call (`created`), or by an earlier one. */
export const ideaStartedSchema = z.object({ bot: botSchema, created: z.boolean() });
export type IdeaStarted = z.output<typeof ideaStartedSchema>;
export const templateStartSchema = z.object({ slug: z.string(), picks: z.array(z.string()), arm: z.enum(["template", "control"]), botId: z.string().nullable() });
export type TemplateStart = z.output<typeof templateStartSchema>;
export const templateStartedSchema = ideaStartedSchema.extend({ templated: z.boolean() });
export type TemplateStarted = z.output<typeof templateStartedSchema>;
export type StartTemplate = {
  description: string;
  avatarEmoji?: string;
  avatarColor?: string;
  look?: boolean;
  lookAvatar?: string;
  lookBio?: string;
  pickedMessage?: string;
  customization?: string;
  locale?: import("@/i18n").Locale;
} & ({ name: string; appId?: never; picture?: string } | { appId: string; name?: never; picture?: never });
export type StartIdea = { name: string; description: string; avatarEmoji?: string; avatarColor?: string };

/** `picture`: an uploaded picture (a data: URI) on Camel's app, or null for its emoji again; `avatarColor` null: its emoji's own. */
export type { SafetyLimits } from "@shared/safety-limits";
export type BotPatch = Partial<Pick<Bot, "name" | "description" | "avatarEmoji" | "avatarColor" | "voice">> & { paused?: boolean; resumeSchedule?: string; picture?: string | null };
/**
 * A new bot: `name` on Camel's app, or `appId` under one of the user's own apps from the start (named after it). Its
 * picture: its emoji on `avatarColor`, or on Camel's app `picture` (a data: URI).
 */
export type NewBot = { description: string; avatarEmoji?: string; avatarColor?: string } & ({ name: string; appId?: never; picture?: string } | { appId: string; name?: never; picture?: never });

export const creatorProfileSchema = z.object({ platform: z.enum(CREATOR_PLATFORMS), handle: z.string(), url: z.string() });

/** Structured details carried on a 402 `tier_limit` refusal from the server. */
export interface TierLimitInfo {
  resource: TierResource;
  tier: PlanTier;
  requiredTier: PaidTier | null;
  limit: number;
  current: number;
  adding?: number;
  needed?: number;
  upgradeTier?: PaidTier | null;
  upgradeNeeded?: number | null;
  editor?: true;
  message?: string;
}

type TierLimitListener = (detail: TierLimitInfo) => void;
let tierLimitListener: TierLimitListener | null = null;
export function onTierLimitError(listener: TierLimitListener | null) {
  tierLimitListener = listener;
}
export function notifyTierLimitError(detail: TierLimitInfo) {
  tierLimitListener?.(detail);
}

/** A failed call, with words a person can read. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** A 429's whole seconds until asking again works. */
  readonly retryAfter?: number;
  readonly profile?: z.infer<typeof creatorProfileSchema>;
  /** A page call's `field_invalid` (kit 3): the name of the field its words are about, when the server says. */
  readonly field?: string;
  /** A transfer's refusal: a limit's counts (`count`, `limit`, `adds`, `scope`). */
  readonly extra?: Omit<TransferProblem, "code">;
  /** A 402 `tier_limit` refusal: which resource hit its tier cap, and which tier unlocks more. */
  readonly tierLimit?: TierLimitInfo;
  constructor(status: number, code: string, message: string, retryAfter?: number, profile?: unknown, field?: unknown, extra?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
    const parsed = creatorProfileSchema.safeParse(profile);
    if (parsed.success) this.profile = parsed.data;
    if (typeof field === "string" && field) this.field = field;
    if (extra && typeof extra === "object") {
      const said = extra as Record<string, unknown>;
      const number = (key: string) => (typeof said[key] === "number" && Number.isFinite(said[key]) ? { [key]: said[key] as number } : {});
      const tier = PLAN_TIERS.find(tier => tier === said.tier);
      const found = {
        ...(isTransferProblem(code) && tier ? { tier } : {}),
        ...number("count"), ...number("limit"), ...number("adds"),
        ...(said.scope === "all" || said.scope === "others" ? { scope: said.scope as "all" | "others" } : {}),
      };
      if (Object.keys(found).length) this.extra = found;
      if (
        code === "tier_limit" &&
        typeof said.resource === "string" &&
        (TIER_RESOURCES as readonly string[]).includes(said.resource) &&
        tier &&
        typeof said.limit === "number" &&
        typeof said.current === "number"
      ) {
        const requiredTier = said.requiredTier === "plus" || said.requiredTier === "pro" ? said.requiredTier : null;
        this.tierLimit = {
          resource: said.resource as TierResource,
          tier,
          requiredTier,
          limit: said.limit,
          current: said.current,
          ...(said.editor === true ? { editor: true } : {}),
          ...number("adding"),
          ...number("needed"),
          ...(said.upgradeTier === "plus" || said.upgradeTier === "pro" || said.upgradeTier === null ? { upgradeTier: said.upgradeTier } : {}),
          ...(said.upgradeNeeded === null ? { upgradeNeeded: null } : number("upgradeNeeded")),
          message,
        };
      }
    }
  }
}

/** A bot's test data: its tables, their columns and how many rows. */
export const previewTablesSchema = z.object({
  tables: z.array(z.object({ name: z.string(), columns: z.array(z.object({ name: z.string(), type: z.string() })), rows: z.number() })),
});
export type PreviewTables = z.infer<typeof previewTablesSchema>;
/** What a read of it found: columns and rows (200 at most, long text cut). */
export const previewQueryResultSchema = z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))), more: z.number().optional() });
export type PreviewQueryResult = z.infer<typeof previewQueryResultSchema>;

export const referralInviteSchema = z.object({ referrer: z.object({ name: z.string() }), rewards: z.boolean(), creator: z.boolean().optional() });
export const referralsSchema = z.object({
  enabled: z.boolean(), eligible: z.boolean(), link: z.string().nullable(), waiting: z.number().int(), thisMonth: z.number().int(),
  cap: z.literal(10), totalCredits: z.number().int(), resetsOn: z.string(), notifyReferrals: z.boolean(),
  friends: z.array(z.object({ name: z.string(), credits: z.number().int(), status: z.enum(["pending", "granted", "waiting_budget", "capped", "expired"]) })),
  invitedBy: z.object({ name: z.string(), amount: z.number().int(), credits: z.enum(["pending", "granted", "deferred", "waiting"]) }).nullable(),
});
export type Referrals = z.infer<typeof referralsSchema>;
export type ReferralInvite = z.infer<typeof referralInviteSchema>;

/** Credit totals are paid; waitingCredits is unpaid. thisMonth counts earnings, including unpaid, by UTC month. */
export const rewardsSchema = z.object({
  enabled: z.boolean(), live: z.boolean(), totalCredits: z.number().int(), waitingCredits: z.number().int(), resetsOn: z.string(),
  people: z.object({ credits: z.number().int(), thisMonth: z.number().int(), cap: z.number().int(), earnedCredits: z.number().int() }),
  servers: z.object({ credits: z.number().int(), minMembers: z.number().int(), thisMonth: z.number().int(), cap: z.number().int(),
    earnedCredits: z.number().int(), recent: z.array(z.object({ name: z.string(), at: time })) }),
  makers: z.object({ credits: z.number().int(), thisMonth: z.number().int(), cap: z.number().int(), earnedCredits: z.number().int() }),
  friendBots: z.object({ credits: z.number().int(), earnedCredits: z.number().int(), recent: z.array(z.object({ name: z.string(), at: time })) }),
  codes: z.object({ earnedCredits: z.number().int() }),
});
export type Rewards = z.infer<typeof rewardsSchema>;

/** GET /api/credits (the server's src/app/credit-ledger.ts): credits throughout, read from camelRun each time. */
/**
 * Monthly mode, when a plan (camelBot Plus or Pro) replaces free AI: its credits left, and when its month renews or
 * (cancelled) ends. `resetsAt` is then that date. Absent for everyone else.
 */
export const planCreditsSchema = z.object({ credits: z.number(), renewsAt: z.string().nullable(), endsAt: z.string().nullable() });

export const creditLedgerSchema = z.object({
  balance: z.number().int().nullable(),
  lots: z.array(z.object({ credits: z.number().int(), expiresAt: z.string().nullable(), plan: z.boolean() })).nullable(),
  expiring: z.object({ credits: z.number().int(), at: z.string() }).nullable(),
  pools: z.array(z.object({ id: z.string(), kind: z.enum(["builder", "bot"]), name: z.string(), deleted: z.boolean() })),
  today: z.object({
    day: z.string(), resetsAt: z.string(), period: z.enum(["day", "month"]).optional(), plan: planCreditsSchema.optional(),
    pools: z.array(z.object({
      pool: z.string(), freeCredits: z.number(), usedCredits: z.number(), leftCredits: z.number(), paidCredits: z.number(),
      decide: z.object({ freeCredits: z.number(), usedCredits: z.number(), leftCredits: z.number() }).nullable(),
    })),
  }).nullable(),
  spend: z.object({
    range: z.enum(["day", "week"]), from: z.string(), to: z.string(), truncated: z.boolean(),
    rows: z.array(z.object({ at: z.string(), pool: z.string(), resource: z.enum(["agent", "ai", "images", "voice", "decide", "builder", "other"]), credits: z.number() })),
  }).nullable(),
  days: z.array(z.object({ day: z.string(), pool: z.string(), freeCredits: z.number(), paidCredits: z.number() })),
  history: z.object({
    rows: z.array(z.object({ id: z.string(), at: z.string(), kind: z.enum(["purchase", "plan", "expiry", "refund", "reward", "referral", "spend", "writeoff", "adjustment", "grant"]), credits: z.number(), label: z.string().nullable() })),
    next: z.number().int().nullable(),
  }),
});
export type CreditLedger = z.infer<typeof creditLedgerSchema>;
export type CreditRange = NonNullable<CreditLedger["spend"]>["range"];
export type CreditResource = NonNullable<CreditLedger["spend"]>["rows"][number]["resource"];
export type CreditHistoryKind = CreditLedger["history"]["rows"][number]["kind"];

/**
 * GET /api/credits/today (the server's S.CreditsToday): today's free AI for camel-builder and the bots pool, the shared
 * balance, the pace it's being spent at and whether it lasts until the reset. The rail, the account menu, the chat's
 * bars and a bot's page read it. `balance` null: the wallet couldn't be read. A pool with no row: not known.
 */
export const creditsTodaySchema = z.object({
  day: z.string(),
  resetsAt: z.string(),
  period: z.enum(["day", "month"]).optional(),
  plan: planCreditsSchema.optional(),
  balance: z.number().int().nullable(),
  pools: z.array(z.object({ pool: z.string(), freeCredits: z.number(), leftCredits: z.number(), usedCredits: z.number(), paidCredits: z.number() })),
  botsPool: z.object({ freeCredits: z.number(), usedCredits: z.number(), leftCredits: z.number(), heldCredits: z.number() }).nullable().default(null),
  bots: z.array(z.object({ bot: z.string(), freeCredits: z.number(), paidCredits: z.number(), usesAi: z.boolean() })).default([]),
  botsForecast: z.object({ poolRunsOutAt: z.string().nullable(), repliesStopAt: z.string().nullable(), lastsUntilReset: z.boolean() }).nullable().default(null),
  pace: z.number().nullable(),
  forecast: z.object({ fraction: z.number(), lastsUntilReset: z.boolean(), runsOutAt: z.string().nullable() }).nullable(),
  low: z.boolean(),
});
export type CreditsToday = z.infer<typeof creditsTodaySchema>;

export const redeemedCodeSchema = z.object({ credits: z.number().int(), waiting: z.boolean(), pending: z.boolean().optional() });
export type RedeemedCode = z.infer<typeof redeemedCodeSchema>;

export const creatorMeSchema = z.object({
  enabled: z.boolean(), status: z.enum(CREATOR_STATUSES), activeDays: z.number().int(), needDays: z.number().int(), live: z.boolean(),
  code: z.string().nullable(), link: z.string().nullable(), socialUrl: z.string().nullable(), videoUrl: z.string().nullable(),
  appliedAt: z.string().nullable(), activeUntil: z.string().nullable(), declineReason: z.enum(DECLINE_REASONS).nullable(), suggestedCode: z.string().nullable(),
  // A node from before video review, during a deploy, sends no note or state: every video it has counted.
  declineNote: z.string().nullable().default(null),
  profiles: z.array(z.object({ platform: z.enum(CREATOR_PLATFORMS), handle: z.string(), url: z.string() })),
  videos: z.array(z.object({ id: z.string(), url: z.string(), addedAt: z.string(), rejected: z.boolean(), reason: z.enum(VIDEO_REASONS).nullable(),
    state: z.enum(VIDEO_STATES).optional(), note: z.string().nullable().default(null),
    author: z.string().nullable(), authorCheck: z.enum(VIDEO_AUTHOR_CHECKS),
    // A node from before profiles could be added with a video sends none.
    newProfile: z.object({ platform: z.enum(CREATOR_PLATFORMS), handle: z.string(), url: z.string() }).nullish() })),
  stats: z.object({ views: z.number().int(), signups: z.number().int(), makers: z.number().int() }), freeAiMultiplier: z.number().int().describe("Creators get 5 times the free AI, including first days"),
});
export type CreatorMe = z.infer<typeof creatorMeSchema>;
/** A video's review state, also from a node that sent none. */
export const videoState = (video: CreatorMe["videos"][number]) => video.state ?? (video.rejected ? "rejected" : "approved");
export const creatorCodeCheckSchema = z.object({
  code: z.string(), available: z.boolean(), reason: z.enum(["bad_code", "taken"]).nullable(), suggestion: z.string().nullable(),
});
export type CreatorCodeCheck = z.infer<typeof creatorCodeCheckSchema>;
export type ApplyCreator = import("./openapi.gen").components["schemas"]["ApplyCreator"];
export interface AddCreatorVideo { url: string; profile?: string }
export interface OpsCreator { action: "approve" | "decline" | "remove" | "extend" | "reject_video" | "approve_video"; code?: string; reason?: string; days?: number; video?: string; note?: string }
/** Who someone is in Discord: their @name and a link to their profile (null for test users). */
const discordPerson = { username: z.string().nullable(), discord_url: z.string().nullable() };
const opsVideoLink = z.object({ id: z.string(), url: z.string(), added_at: z.string() });
export const opsCreatorsSchema = z.object({
  summary: z.object({ pending: z.number(), videos_waiting: z.number(), declined: z.number(), active: z.number(), ended: z.number(), removed: z.number(), signups_30d: z.number(), makers_30d: z.number(), ai_usd_30d: z.number(), usd_per_maker_30d: z.number().nullable() }),
  pending: z.array(z.object({ id: z.string(), name: z.string(), ...discordPerson, applied_at: z.string(), code: z.string(), social_url: z.string(), video_url: z.string(),
    profiles: creatorMeSchema.shape.profiles, video_author: z.string().nullable(), video_check: z.enum(VIDEO_AUTHOR_CHECKS), joined: z.string(),
    active_days: z.number(), live_bots: z.number(), people_reached_7d: z.number(), discord_account_days: z.number().nullable(), team: z.boolean() })),
  declined: z.array(z.object({ id: z.string(), name: z.string(), ...discordPerson, applied_at: z.string(), decided_at: at, decided_by: z.string().nullable(),
    reason: z.enum(DECLINE_REASONS), note: z.string().nullable(), code: z.string(), video_url: z.string(), profiles: creatorMeSchema.shape.profiles,
    video_author: z.string().nullable(), video_check: z.enum(VIDEO_AUTHOR_CHECKS) })),
  creators: z.array(z.object({ id: z.string(), name: z.string(), ...discordPerson, status: z.string(), code: z.string(), approved_at: at, active_until: at, limits_on: z.boolean(),
    held: z.boolean(), waiting: z.boolean(), profiles: z.array(creatorProfileSchema.extend({ waiting: z.boolean().optional() })), videos: z.number(), last_video_at: at,
    // Their last few videos, newest first, with what we decided and told them.
    history: z.array(z.object({ id: z.string(), url: z.string(), added_at: z.string(), state: z.enum(VIDEO_STATES), reason: z.enum(VIDEO_REASONS).nullable(), note: z.string().nullable(), new_profile: creatorProfileSchema.nullable().default(null) })).default([]),
    views: z.number(), signups: z.number(), messaged: z.number(), makers: z.number(), ai_usd_30d: z.number(), flags: z.array(z.string()), team: z.boolean() })),
  waiting_videos: z.array(z.object({ id: z.string(), creator: z.string(), name: z.string(), ...discordPerson, code: z.string(), url: z.string(), added_at: z.string(),
    new_profile: creatorProfileSchema.nullable().default(null), author: z.string().nullable(), author_check: z.enum(VIDEO_AUTHOR_CHECKS), active_until: at, held: z.boolean(), previous: z.array(opsVideoLink) })),
  recent_videos: z.array(z.object({ id: z.string(), creator: z.string(), name: z.string(), ...discordPerson, code: z.string(), url: z.string(), added_at: z.string(), rejected: z.boolean(),
    state: z.enum(VIDEO_STATES), reason: z.enum(VIDEO_REASONS).nullable(), note: z.string().nullable(), decided_at: at, decided_by: z.string().nullable(),
    new_profile: creatorProfileSchema.nullable().default(null), author: z.string().nullable(), author_check: z.enum(VIDEO_AUTHOR_CHECKS) })),
});
export type OpsCreators = z.infer<typeof opsCreatorsSchema>;
export type OpsCreatorAction = OpsCreator;
export type OpsCreatorApplication = OpsCreators["pending"][number];
export type OpsCreatorRow = OpsCreators["creators"][number];
export type OpsCreatorVideo = OpsCreators["recent_videos"][number];
export type OpsCreatorWaitingVideo = OpsCreators["waiting_videos"][number];
export type OpsCreatorDeclined = OpsCreators["declined"][number];

export const managerBriefStateSchema = z.object({
  answer: z.object({ summary: z.string().optional(), checks: z.enum(["passed", "failed", "not_run"]).optional(), saved: z.boolean().optional(), questions: z.array(z.string()).optional() }).nullable(),
  id: z.string(), status: z.enum(["queued", "running", "done", "failed", "asked_back", "stopped"]),
  state: z.enum(["pending", "sent", "ended", "delivered", "undelivered"]), error: z.string().nullable(),
});
export type ManagerBriefState = z.infer<typeof managerBriefStateSchema>;
