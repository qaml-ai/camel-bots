import { CREATOR_STATUSES, CREATOR_PLATFORMS, VIDEO_AUTHOR_CHECKS, VIDEO_STATES, CREATOR_NOTE_MAX, DECLINE_REASONS, VIDEO_REASONS } from "../shared/creators.ts";
import { PLAN_TIERS, TIER_LIMITS } from "../shared/tiers.ts";
import { z } from "zod";
import { PUBLIC_TEXT_KINDS, PUBLIC_TEXT_MAX } from "../shared/bot-legal.ts";
import { BotConfigViewSchema, ConfigOptionSchema, ConfigPatchSchema, ConfigSchemaSchema, ConfigValueSchema, CopyTestSettingsSchema } from "../runtime/config-schema.ts";
import { CONFIG_CHANNEL_KINDS } from "../shared/bot-config.ts";
import { CREDIT_PRODUCTS, PAYWALL_ACTIONS, PAYWALL_PLACEMENTS, PAYWALL_TRIGGERS, TIER_RESOURCES } from "../shared/paywall.ts";
import { ABOUT_ME_MAX, DISCORD_ABOUT_ME_MAX, MADE_WITH_LINE } from "../shared/made-with.ts";
import { CREATE_FLOW_STEPS, START_SCREEN_SLUG } from "../shared/create-flow-steps.ts";
import { APP_ERROR_REASONS, APP_ERROR_STAGES, APP_PAGES } from "../shared/app-start.ts";
import { FRONT_DOOR_EVENTS, FRONT_DOOR_SOURCES } from "../shared/front-door.ts";
import { COMMUNITY_CARD_ACTIONS, COMMUNITY_CARD_DAYS } from "./community-card.ts";
import { ANNOUNCEMENT_ACTIONS, ANNOUNCEMENTS } from "../shared/announcements.ts";
import { DEFAULT_VOICE, VOICE_LIST, VOICE_PREVIEW_LIMITS, botVoice as isBotVoice } from "../shared/voices.ts";
import { SAFETY_CEILING, SAFETY_DEFAULTS, SAFETY_KINDS, SAFETY_RATE_CEILING, SAFETY_LABELS, type SafetyKind } from "../shared/safety-limits.ts";
import { VoiceCharacterSchema } from "../runtime/voice-character.ts";
import { HANDLERS } from "../types.ts";

/**
 * The web API's shapes: requests are checked against these, and openapi.json is generated from them
 * (`npm run openapi`), so the UI's types and the server never disagree.
 */
const snowflake = z.string().regex(/^\d{15,21}$/, "a Discord id");

export const Problem = z.object({ file: z.string().optional(), line: z.number().int().optional(), message: z.string() }).meta({ id: "Problem" });
export const ApiErrorBody = z.object({
  error: z.object({
    code: z.string().describe("Transfer send and accept return 409 discord_unavailable when Discord cannot verify the app team."), message: z.string(), problems: z.array(Problem).optional().describe("draft_invalid: what check found"),
    resource: z.enum(TIER_RESOURCES).optional(), tier: z.enum(PLAN_TIERS).optional(),
    editor: z.boolean().optional().describe("tier_limit: an editor's change, refused on the bot owner's plan; only the owner can upgrade"),
    requiredTier: z.enum(["plus", "pro"]).nullable().optional(), current: z.number().int().optional(),
    adding: z.number().int().optional().describe("How many the refused change adds."),
    needed: z.number().int().optional().describe("How many to pause or remove to make room on the current plan."),
    upgradeTier: z.enum(["plus", "pro"]).nullable().optional().describe("The requiredTier when a plan fits, otherwise the cheapest plan with the highest limit. Null when no plan raises the limit."),
    upgradeNeeded: z.number().int().nullable().optional().describe("How many to pause or remove after upgrading to upgradeTier. Zero when the change fits there, null without an upgrade."),
    count: z.number().int().optional().describe("Transfer accept only. The recipient’s total including this bot."), limit: z.number().int().optional().describe("The applicable cap."),
    adds: z.number().int().optional().describe("Transfer accept only. This bot’s contribution to the applicable cap."),
    scope: z.enum(["all", "others"]).optional().describe("Transfer accept only, for over_feeds and over_twitch. The account-wide cap or the cap for other people's servers and DMs."),
    retryAfter: z.number().int().optional().describe("A 429: whole seconds until asking again works (also the Retry-After header)"),
    addUrl: z.string().optional().describe("not_added: Discord's screen that adds the bot's app to that server"),
    profile: z.object({ platform: z.enum(CREATOR_PLATFORMS), handle: z.string(), url: z.string() }).optional(),
    field: z.string().optional().describe("field_invalid: the name of the page Field whose value was refused"),
  }),
}).meta({ id: "Error" });

const EmailSource = z.enum(["discord", "added"]);
const PREFERRED_LOCALES = ["en", "es", "pt-BR", "fr", "de", "ja", "hi"] as const;
const PreferredLocale = z.enum(PREFERRED_LOCALES);
/** The effective email and where it came from (src/api/contact-email.ts): Me sends them as `email` and `emailSource`. */
export const MeEmail = z.object({ address: z.string(), source: EmailSource });
export const TierLimits = z.object({
  tier: z.enum(PLAN_TIERS), name: z.string(), priceUsd: z.number(), monthlyCredits: z.number().int(),
  welcomeCredits: z.number().int(), welcomeDays: z.number().int(), maxLiveBots: z.number().int(),
  maxByobApps: z.number().int(), maxServersPerBot: z.number().int().nullable(), publicLinksAllowed: z.boolean(),
  madeWithFreeBots: z.number().int().nullable(), maxSchedulesPerBot: z.number().int(), maxPagesPerBot: z.number().int(),
  maxCollaboratorsPerBot: z.number().int(), capacityLabel: z.enum(["Standard", "High", "Scale"]),
  sqliteMaxDailyRowsWritten: z.number().int(), sqliteMaxDailyRowsRead: z.number().int(),
  sqliteMaxEventRowsRead: z.number().int(), sqliteMaxStorageBytes: z.number().int(),
}).meta({ id: "TierLimits" });
export const Me = z.object({
  tier: z.enum(PLAN_TIERS).optional(), tierLimits: TierLimits.optional(),
  ownApps: z.object({
    counted: z.number().int().describe("Their own Discord apps that count toward their plan: all but those deleted on Discord"),
    unused: z.number().int().describe("Of those, ready and running no bot: a bot can move onto one without connecting another"),
    limit: z.number().int().nullable().describe(`How many their plan allows them to connect (Free ${TIER_LIMITS.free.maxByobApps}, Plus ${TIER_LIMITS.plus.maxByobApps}, Pro ${TIER_LIMITS.pro.maxByobApps}); null when plan limits don't apply to them (TIER_GATES off, or not covered)`),
  }).optional().describe("Their own Discord apps, so the create flow can show the plan an own app needs before any setup: connecting another is refused (402 tier_limit, resource byob) when limit is not null and counted >= limit. Absent while own apps are off on this server"),
  id: z.string(), name: z.string(), avatarUrl: z.string().nullable(),
  sharedActivity: z.boolean().describe("Camel's shared app has Discord Activities on, so its bots' dashboards open inside Discord"),
  // A string, as it always was: a page loaded before emailSource parses /api/me as one, and anything else fails it whole.
  email: z.string().nullable().describe("The effective email, or null: the one they added and confirmed, else the verified one Discord gave at sign-in. Help replies and offline notices go to it"),
  emailSource: EmailSource.nullable().optional().describe("Where email came from (null when there is none): discord, Discord's verified email; added, added and confirmed by code (it wins, and signing in again never changes it). Absent from servers before it: an email is then Discord's"),
  notifyOffline: z.boolean().describe("Whether they're told (a DM from camelBot, and an email) when a bot of theirs has a problem: its own Discord app went offline, or Discord refuses its sends for Missing Permissions. The name is from when it covered going offline only"),
  notifyCreditsLow: z.boolean().describe("Whether they opted into DMs when their credits will run out before free AI resets"),
  notifyReferrals: z.boolean().describe("Whether they get a DM when they earn free credits (\"Free credit updates\")"),
  preferredLocale: PreferredLocale.nullable().optional().describe("The language they chose for the web app; null when they have not chosen one. Independent of Discord's locale"),
  creator: z.enum(["offer", "pending", "approved", "ended", "declined", "removed"]).optional().describe("Creator program state; absent when locked or uncovered"),
  rewards: z.boolean().optional().describe("Whether earned credits are open to them (CREDIT_REWARDS covers them)"),
  referrals: z.boolean().optional().describe("Whether referrals are open to them (REFERRALS covers them): the account menu shows Invite friends and asks GET /api/referrals only then"),
  notifyTips: z.boolean().describe("Whether they get tips for getting their bots used (\"Tips for getting my bots used\", src/ops/first-user-notices.ts): a bot's day-3 follow-up and its first user besides them. A tip's Stop these turns it off"),
  ops: z.boolean().describe("Whether they're on the camelBots team (OPS_MCP_USERS): the /ops dashboard is theirs"),
  unlimited: z.boolean().optional().describe("true for the three founders' accounts (src/app/founders.ts): no plan limits and no AI limit, so the web app shows no free AI amounts or plan limits. Absent for everyone else"),
  termsAgreed: z.boolean().describe("Whether they agreed to the Terms of Service and Privacy Policy as they are now (src/shared/legal.ts TERMS_VERSION): on the sign-in page, in the web app's dialog (POST /api/me/terms), on the MCP consent page or on the card in camelBot's DMs. While false, the web app asks them to agree"),
  termsChanged: z.boolean().describe("Whether they agreed to an earlier version of the Terms and not to them as they are now (src/api/terms.ts termsChanged): the web app's dialog then says what changed (src/shared/legal.ts TERMS_CHANGES). False for someone who never agreed"),
  communityCard: z.object({
    botId: z.string().describe("Their first live bot: the card is on its page"),
    bucket: z.enum(["shown", "holdout"]).describe("shown: the card shows; holdout: it never does (the A/B test's other half)"),
  }).nullable().describe(`The camelAI community card (src/api/community-card.ts): for ${COMMUNITY_CARD_DAYS} days after their first bot went live (its first version), until they join or dismiss it; null: none`),
  announcements: z.array(z.enum(ANNOUNCEMENTS)).describe("The announcements in their chat with camel-builder now (src/shared/announcements.ts), until each ends, a bar is tried or dismissed, or a window first shows. plans-2026-12: a window shown once, for pre-rollout builders with a live bot when the updated plans rollout covers them; dashboards-2026-11: a window shown once, for returning web visitors with a live bot and no page of their own; creator-2026-11: creator accounts, for people with at least three active days, a published bot and no application; invite-2026-10: invite friends, for builders with a live bot; voice-2026-10: voice bots, for builders with a live bot and none that listens in voice yet"),
  credits: z.object({
    balance: z.number().int().nullable().describe("Whole credits they hold, packs' and the plan's together; below zero when they owe credits from a refunded purchase they had already spent (their next purchase pays them first); null when it couldn't be read just now (camelRun slow or down)"),
    plan: z.object({
      tier: z.enum(["plus", "pro"]), provider: z.enum(["discord", "stripe"]),
      left: z.number().int().describe("This month's plan credits left"),
      renewsAt: z.string().nullable().describe("When the next month's credits come (ISO time); null when the plan ends instead"),
      endsAt: z.string().nullable().describe("When the plan ends (ISO time), once cancelled"),
    }).nullable().describe("Their monthly plan while it lasts; null: none, or not read just now"),
    store: z.string().describe("camelBot's store in Discord's App Directory, where credits are bought"),
    products: z.object({ pack500: z.string(), pack1000: z.string(), pack2500: z.string(), plan: z.string(), pro: z.string().optional() }).optional().describe("Each product in Discord's store; absent from older servers"),
    freePeriod: z.enum(["day", "month"]).optional().describe("Whether free AI resets daily (day) or monthly on the 1st UTC (month)"),
  }).optional().describe("Paid AI credits (docs/paid-credits.md), for the account menu; absent while they are off (CREDIT_SKUS unset)"),
}).meta({ id: "Me" });
export const OpsRows = z.object({
  rows: z.array(z.record(z.string(), z.unknown())).describe("One per account, bot, day, hour, finding, node, issue report or error group: counts, names, times, spend in USD and error text with secrets removed"),
  summary: z.record(z.string(), z.unknown()).optional().describe("health: open findings, camelRun spend and cap, guilds, gateway closes and the last deploy; bot_insights: the profiler's month; spend: the month against camelRun's cap, its projection, the window's totals and spend per active builder and bot used; bio_test: the About me line test itself (its lines, state, start and stop, servers per arm)"),
  account: z.record(z.string(), z.unknown()).optional().describe("journey_account: the tracked account and scrubbed attribution snapshots"),
  truncated: z.boolean().optional().describe("journey lists: whether more records matched than the returned limit"),
  people: z.array(z.record(z.string(), z.unknown())).optional().describe("spend only: who drove the most, with their camel-builder, previews and bots' AI"),
  bots: z.array(z.record(z.string(), z.unknown())).optional().describe("spend only: the bots whose own AI cost the most"),
  stalled: z.array(z.record(z.string(), z.unknown())).optional().describe("after_signin only: up to 40 new accounts that built nothing, newest first, with how they were made, how their sign-in went, whether the web app started or failed, and where they stopped"),
  signins: z.array(z.record(z.string(), z.unknown())).optional().describe("after_signin only: every sign-in with Discord in those days outside the team, by the kinds of browser it started and finished in: completed, other_browser, confirmed and held"),
  connects: z.array(z.record(z.string(), z.unknown())).optional().describe("after_signin only: MCP clients connecting (the OAuth server's steps, counted hourly on each node: mcp_oauth), by UTC day, client (chatgpt, codex, mcp or unknown), step (mcp_401, metadata, register, authorize, consent, token) and outcome: count, over the last days whole UTC days (today's so far included)"),
}).meta({ id: "OpsRows" });
export const UpdateMe = z.object({ notifyOffline: z.boolean().optional(), notifyTips: z.boolean().optional(), notifyReferrals: z.boolean().optional(), notifyCreditsLow: z.boolean().optional(), preferredLocale: PreferredLocale.optional() }).meta({ id: "UpdateMe" });
export const AgreeToTerms = z.object({
  version: z.string().max(40).describe("The Terms' version the dialog showed (their date, 2026-10-21): only the current one is taken"),
}).meta({ id: "AgreeToTerms" });
export const CommunityCardEvent = z.object({
  action: z.enum(COMMUNITY_CARD_ACTIONS).describe("eligible: their first live bot's page opened while they have the card (either bucket); shown: it showed; join_clicked: Join the camelAI Discord; dismissed: its ×. Join and dismiss close it for good"),
}).meta({ id: "CommunityCardEvent" });
export const PaywallEvent = z.object({
  action: z.enum(PAYWALL_ACTIONS),
  trigger: z.enum(PAYWALL_TRIGGERS),
  product: z.enum(CREDIT_PRODUCTS).optional(),
  placement: z.enum(PAYWALL_PLACEMENTS).optional().describe("Where it opened, when the page says (src/shared/paywall.ts PAYWALL_PLACEMENTS)"),
}).meta({ id: "PaywallEvent" });
export const AnnouncementEvent = z.object({
  announcement: z.enum(ANNOUNCEMENTS).describe("Which announcement (eligible now, or a shown window still running)"),
  action: z.enum(ANNOUNCEMENT_ACTIONS).describe("shown: the bar showed, or claims the one showing of a window; tried: its button; dismissed: it was closed. Windows show once, bars until tried or dismissed"),
}).meta({ id: "AnnouncementEvent" });
export const AnnouncementRecorded = z.object({ recorded: z.boolean() }).meta({ id: "AnnouncementRecorded" });
export const FrontDoorEvent = z.object({
  event: z.enum(FRONT_DOOR_EVENTS).describe("view: bots.camelai.com/ showed signed out (the sign-in page); sign_in: its Sign in with Discord was pressed"),
  source: z.enum(FRONT_DOOR_SOURCES).describe("How the visit came: ref (with a ?ref= the server keeps), referrer (from another site's page), direct (neither), retry (back from a sign-in that didn't finish)"),
}).meta({ id: "FrontDoorEvent" });
const Place = z.object({ id: snowflake, name: z.string() });
export const HelloDraft = z.object({
  text: z.string().describe("Its words, as the bot posts them (made from its commands)"),
  guild: Place.describe("The server it goes to"),
  channel: Place.describe("The channel it goes to: the one the bot went live in"),
}).meta({ id: "HelloDraft" });
export const Hello = z.object({
  offer: HelloDraft.nullable().describe("The bot's hello as the success screen offers it now (its first go-live, in the test's arm that gets it, not offered in camel-builder's chat, not answered yet, within the hour); null: none"),
}).meta({ id: "Hello" });
export const HelloEvent = z.object({
  action: z.enum(["shown", "post", "copied", "dismissed"]).describe("shown: the offer showed; post: post it now, as the bot; copied: Copy it; dismissed: Not now. Each is kept the first time"),
}).meta({ id: "HelloEvent" });
export const HelloResult = z.object({
  url: z.string().nullable().describe("post: the message in Discord; otherwise null"),
}).meta({ id: "HelloResult" });
export const CreateFlowStep = z.object({
  step: z.enum(CREATE_FLOW_STEPS).describe("The create flow's step reached: describe (what it does), app (how it shows up), connect (your own app) or name (name and picture)"),
  startScreen: z.string().regex(START_SCREEN_SLUG).optional().describe("The start screen the flow opened on (/new?for=<slug>, a camelai.com page's), when it is one the web app knows"),
  // A chip's label, its length as the web app allows it (web/src/lib/start-screens.ts, START_SCREEN_LIMITS.label).
  idea: z.string().min(1).max(30).optional().describe("The start screen's idea (chip) the person clicked, by its label: which ideas get used, and which do not"),
}).meta({ id: "CreateFlowStep" });
const AppPageField = z.enum(APP_PAGES).describe("The page it was on: home (/), new (the create flow), bot (a bot's page) or other");
export const AppBooted = z.object({ page: AppPageField }).meta({ id: "AppBooted" });
export const AppError = z.object({
  stage: z.enum(APP_ERROR_STAGES).describe("startup: the app's code never started (the \"Camel couldn't load\" screen); render: a page showed its error instead"),
  reason: z.enum(APP_ERROR_REASONS).describe("asset: a file of the app didn't load, after its one reload; timeout: 10 seconds without the app starting; error: an exception; stale: a page's code from another build"),
  page: AppPageField,
  error: z.string().max(500).nullable().optional().describe("The first error's message, when there was one: kept cut to 200 characters, with anything like a secret removed"),
}).meta({ id: "AppError" });

export const CamelBot = z.object({
  name: z.string().describe("Its name as Discord shows it: camelBot"),
  tag: z.string().describe("Its username as profiles show it in small print: camelBot#8972"),
  avatarUrl: z.string().nullable(), bannerUrl: z.string().nullable(),
  bio: z.string().nullable().describe("Its About me"),
}).meta({ id: "CamelBot" });

// An email the user adds themselves, confirmed with a 6-digit code (src/api/contact-email.ts).
export const EmailCodeRequest = z.object({ address: z.string().trim().max(254).pipe(z.email("Enter a valid email address")) }).meta({ id: "EmailCodeRequest" });
export const EmailCodeSent = z.object({
  address: z.string(), expiresInSeconds: z.number().int().describe("How long the code works (900)"),
  resendInSeconds: z.number().int().describe("When another code for this address can be asked for (60)"),
}).meta({ id: "EmailCodeSent" });
export const EmailConfirm = z.object({ code: z.string().regex(/^\d{6}$/, "The code is 6 digits") }).meta({ id: "EmailConfirm" });

// Get help (src/api/help.ts): a request to the camel bots team.
export const HELP_TOPICS = ["bot_not_working", "builder_stuck", "adding_to_discord", "account_usage", "feedback", "other"] as const;
export const HELP_BLOCKING = ["low", "medium", "high"] as const;
export const HelpRequest = z.object({
  requestId: z.uuid().describe("One per draft, reused when it is sent again unchanged: a request is stored once per requestId (sent again changed: 409 request_changed)"),
  topic: z.enum(HELP_TOPICS),
  botId: z.string().max(64).nullable().describe("The bot it's about; one that isn't the user's (or was deleted) counts as null"),
  blocking: z.enum(HELP_BLOCKING).describe("low: Just a question; medium: It's slowing me down; high: I'm blocked"),
  description: z.string().trim().min(1).max(4000),
  page: z.string().max(2000).optional().describe("The page's location.href; kept as origin and path, and only when it is this app's"),
  screen: z.string().regex(/^\d{1,5}x\d{1,5}$/).optional().describe("innerWidth x innerHeight"),
}).meta({ id: "HelpRequest" });
export const HelpSent = z.object({
  id: z.string().describe("The request's id, HR- and 4 characters (HR-7KQ2)"),
  replyEmail: z.string().nullable().describe("Where the team replies (CC'd on the confirmation); null: in the camel-builder chat"),
  created: z.boolean().describe("false: an earlier call with this requestId stored it, and this is that request"),
}).meta({ id: "HelpSent" });

export const Guild = z.object({
  id: snowflake, name: z.string(), iconUrl: z.string().nullable(),
  canManage: z.boolean(), botInstalled: z.boolean().describe("Whether the camel app is in this server"),
}).meta({ id: "Guild" });

export const Channel = z.object({ id: snowflake, name: z.string(), category: z.string().nullable().describe("Its category's name") }).meta({ id: "Channel" });

export const Binding = z.object({
  guildId: snowflake, guildName: z.string().nullable(),
  channelId: snowflake.nullable().describe("Null where it hears every channel of the server (allChannels)"), channelName: z.string().nullable(),
  allChannels: z.literal(true).optional().describe("It hears every channel (and thread) of the server its app can view, channels made later too: one binding for the server, without a channel"),
  auto: z.literal(true).optional().describe("With allChannels: the install put it in every channel (a voice bot whose code read no channel), not its owner. It gets no message, reaction, edit or delete events there until its owner picks channels (or All channels)"),
  pickChannels: z.literal(true).optional().describe("With auto: its live code now reads channels (message, reaction, messageEdited or messageDeleted handlers), so its owner should pick its channels there"),
  joined: z.literal(true).optional().describe("With allChannels: its own Discord app joined the server (someone added the app with its invite link) where it had no channels, so it went into every channel there, as most Discord bots do. It hears them as allChannels does; channels picked there replace it"),
  other: z.literal(true).optional().describe("Someone else added the bot there with its public link, so its owner has no owner's rights in that server (its pages answer them as they answer anyone there). Stays true when the owner later adds channels there themselves"),
  camelInstalled: z.boolean().describe("Whether the shared camel app is in the binding's server, as its gateway last said (also for servers the user doesn't manage, which GET /api/guilds leaves out). A bot under its own app needs that app there instead"),
}).meta({ id: "Binding" });

export const BotStatus = z.enum(["draft", "live", "paused", "error"]);

export const AppStatus = z.enum(["ready", "needs_token", "disabled", "deleted"]);
export const BotApp = z.object({
  id: snowflake, name: z.string(), avatarUrl: z.string().nullable(), status: AppStatus,
  oneScreenInstall: z.boolean().describe("The app has a client secret: Add to Discord picks the server on Discord's screen and comes back to the bot's page for its channel"),
  messages: z.enum(["arriving", "connecting", "not arriving"]).describe("Whether the bot hears messages now (its app's gateway connection)"),
  problem: z.string().optional().describe("When messages aren't arriving: what is wrong and what to do"),
  tokenLastedMinutes: z.number().int().optional().describe("needs_token: how many minutes its last token worked before Discord stopped taking it (when known). Under an hour usually means Reset Token was clicked again, or the token was posted somewhere public"),
  commandsProblem: z.string().optional().describe("When its slash commands and buttons don't reach it: what is wrong and what to do"),
  commandsFixUrl: z.string().optional().describe("With commandsProblem, when the fix is its owner's: the app's page in Discord's Developer Portal"),
  entryPoint: z.string().optional().describe("The name of the app's Discord Activity entry point command, which camel keeps beside the bot's (absent: none)"),
  activity: z.object({
    on: z.boolean().describe("Activities is on in the Developer Portal: the app has an entry point command"),
    redirect: z.enum(["ours", "other", "none"]).nullable().describe("Its OAuth2 Redirects as Discord last showed them: ours (camelBots' install callback is there, so Discord's sign-in and one-screen Add to Discord both work), other (some redirect, enough for the Activity), none (Discord's sign-in fails), null (not read yet)"),
    clientSecret: z.boolean().describe("Its client secret is set, so people can sign in to the Activity"),
    seen: z.boolean().describe("Someone has opened its Activity in Discord, so its URL mapping and redirect work"),
  }).optional().describe("The owner's checklist for showing the bot's dashboard inside Discord"),
}).meta({ id: "BotApp" });

/** A bot's "Made with camelAI" line (src/app/made-with-off.ts), while paid credits are on. */
export const MadeWith = z.object({
  shown: z.boolean().describe(`Its About me ends with "${MADE_WITH_LINE}" in Discord`),
  why: z.enum(["plan", "paid", "shown", "short", "paying"]).describe("plan: off, one of the bots the owner's plan covers; paid: switched off and paid for until `until`, renewed from credits before then; short: back on, since a renewal found too few credits; paying: on, with a payment for it still going through (a few minutes; try again then); shown: on"),
  until: z.string().nullable().describe("ISO 8601. paid: when the paid 30 days end; shown: a paid period still running, so switching off again costs nothing until then; else null"),
  plan: z.object({
    used: z.number().int().describe("How many of the owner's bots their plan covers now (this one too, when it's one)"),
    of: z.number().int().nullable().describe("How many bots the plan covers. Null for unlimited."),
  }).nullable().describe(`Plus covers up to ${TIER_LIMITS.plus.madeWithFreeBots} bots. Pro covers all bots. Null when the owner has no plan.`),
  price: z.union([z.literal(0), z.literal(100)]).describe("What switching the line off costs now, in credits, by the same checks the switch makes: 0 with a free place in the plan (none while a payment for this bot is going through) or paid days left, or when it's off already; else 100. Show it, and send it back as SetMadeWith's `expect`"),
  storeUrl: z.string().describe("Discord store for credit packs and subscriptions"),
}).meta({ id: "MadeWith" });
export const SetMadeWith = z.object({
  shown: z.boolean().describe(`false takes the line off: free on all bots with Pro or up to ${TIER_LIMITS.plus.madeWithFreeBots} with Plus, else 100 credits every 30 days, the first now; true puts it back, frees its place in the plan and stops renewing (no refund)`),
  expect: z.union([z.literal(0), z.literal(100)]).optional().describe("With shown false: the price the page showed, in credits (0: free, by the plan or paid days left; 100: a period's price). If turning it off now costs otherwise, nothing is charged or changed: 409 price_changed, whose message says the price now. Absent: whatever it costs now"),
}).meta({ id: "SetMadeWith" });

/** A breaker limit an owner can set: a whole number from its default to SAFETY_CEILING times it. */
const safetyLimit = (defaultValue: number, what: string) =>
  z.number().int().min(defaultValue).max(defaultValue * SAFETY_CEILING).describe(`${what}: ${defaultValue} (the default) to ${defaultValue * SAFETY_CEILING}`);
export const SafetyLimitsInput = z.object({
  moderationPerMinute: z.number().int().min(SAFETY_DEFAULTS.moderationPerMinute).max(SAFETY_RATE_CEILING.ownApp)
    .describe(`${SAFETY_LABELS.moderationPerMinute}: ${SAFETY_DEFAULTS.moderationPerMinute} (the default) to ${SAFETY_RATE_CEILING.sharedApp} on the camel app, ${SAFETY_RATE_CEILING.ownApp} on its own Discord app`),
  queue: z.boolean().describe("Past that rate, a moderation or role action waits for room while its event has time and nobody waits behind it, instead of failing at once (true by default)"),
  breaker: z.object(Object.fromEntries(SAFETY_KINDS.map(kind => [kind, safetyLimit(SAFETY_DEFAULTS.breaker[kind], `The moderation breaker's limit: ${SAFETY_LABELS[kind]}`)])) as Record<SafetyKind, z.ZodNumber>),
}).meta({ id: "SafetyLimitsInput", description: "Every limit, each from its default up to its ceiling; all at their defaults (queue true) sets the bot back to the defaults" });
export const BotSafetyLimits = SafetyLimitsInput.extend({
  setBy: z.string().describe("The user who set them (the bot's owner)"),
  setAt: z.string().describe("ISO 8601"),
}).meta({ id: "BotSafetyLimits" });

export const Webhook = z.object({ name: z.string(), url: z.string() }).meta({ id: "Webhook" });
export const NewWebhook = z.object({ name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/) }).meta({ id: "NewWebhook" });

const TransferPerson = z.object({ id: z.string(), name: z.string().nullable(), username: z.string().nullable(), avatarUrl: z.string().nullable() });
const TransferDirection = z.enum(["outgoing", "incoming"]);
export const TransferProblem = z.object({ code: z.enum(["name_taken", "over_feeds", "over_twitch", "over_webhooks", "not_on_app_team", "voice_live", "made_with_renewing", "over_apps", "too_soon", "plan_live_bots", "plan_apps"]),
  tier: z.enum(PLAN_TIERS).optional().describe("Incoming plan problems only. The recipient's tier."),
  count: z.number().int().optional().describe("For plan problems, the recipient's current count before the transfer. For other caps, the total including this bot."), limit: z.number().int().optional(),
  scope: z.enum(["all", "others"]).optional().describe("Incoming over_feeds and over_twitch only. The account-wide cap or the cap for other people's servers and DMs."),
  adds: z.number().int().optional().describe("Incoming cap problems only. How many the transfer adds under the applicable limit."),
}).meta({ id: "TransferProblem" });
export const BotTransfer = z.object({
  id: z.string(), direction: TransferDirection, from: TransferPerson, to: TransferPerson,
  createdAt: z.string(), expiresAt: z.string(), problems: z.array(TransferProblem).describe("Current blockers to accepting. Outgoing has code only. Incoming cap problems include count, limit and adds."),
  facts: z.object({
    credits7d: z.number().int().nonnegative(),
    secrets: z.number().int().nonnegative().describe("Total number of secrets on this bot."),
    senderSecrets: z.number().int().nonnegative().describe("Number of this bot's secrets set by the sender."),
    appName: z.string().nullable().describe("Name of the bot's own Discord app, or null on Camel's app."),
    madeWithHidden: z.boolean().optional().describe("Outgoing only. The bot’s Made with camelAI line is hidden now."),
    madeWithReturns: z.boolean().optional().describe("Incoming only. A hidden Made with camelAI line would show again if the recipient accepted now."),
  }).describe("Current facts about the transfer, visible to its sender and recipient."),
}).meta({ id: "BotTransfer" });
export const TransferCheck = z.object({ problems: z.array(z.object({ code: z.enum(["name_taken", "not_on_app_team", "too_soon", "voice_live", "made_with_renewing", "plan_live_bots", "plan_apps"]) })) }).meta({ id: "TransferCheck" });
export const SendTransfer = z.object({ to: z.string().min(1), confirm: z.string() }).meta({ id: "SendTransfer" });
export const AnswerTransfer = z.object({ id: z.string().min(1) }).meta({ id: "AnswerTransfer" });
export const SentTransfer = z.object({ transfer: BotTransfer }).meta({ id: "SentTransfer" });

export const Bot = z.object({
  id: z.string(),
  name: z.string().describe("Its handle, unique among the user's bots: on the camel app its slash command (`/mochi`), chosen by the user; under its own app made from the app's name (show `app.name` there)"),
  description: z.string(), avatarEmoji: z.string(),
  avatarColor: z.string().nullable().describe("The colour behind its emoji (#rrggbb); null: its emoji's own"),
  picture: z.string().nullable().describe("On the camel app: the picture uploaded for it (a path on this server), shown in place of its emoji; null: its emoji. Under its own app, its app's picture is its"),
  status: BotStatus.describe("draft: never released; paused: by its owner; error: its latest event failed; live otherwise"),
  banned: z.literal(true).optional().describe("Banned by the camelBots team: paused (status paused) until the team lifts it, and nothing turns it back on, publishes, shares or adds it until then"),
  releasedVersion: z.number().int().nullable(),
  strangerPagesHidden: z.boolean().optional().describe("Its own app's released bot has one database and custom pages a server admin or member could see: those pages stay hidden in servers its owner and editors don't own"),
  draftChanged: z.boolean().describe("The draft differs from the released version (true when nothing is released)"),
  lastActivityAt: z.string().nullable().describe("ISO 8601: when it was last used: its latest event that was a use (an event's `used`)"),
  usesLast24h: z.number().int().describe("How many of its events in the last 24 hours were uses (an event's `used`)"),
  bindings: z.array(Binding),
  pausedSchedules: z.array(z.object({ name: z.string(), reason: z.string(), failures: z.number().int(), pausedAt: z.string() })).describe("Automatically paused schedules; resume one with resumeSchedule, or all with paused: false"),
  notAddedChannels: z.array(z.object({
    channelId: snowflake, channelName: z.string().nullable().describe("When the app could see it"), failures: z.number().int(), lastAt: z.string().describe("ISO 8601"),
  })).describe("Channels its live handlers tried to use in the last day though it isn't added there (those events failed), most recent first, 5 at most: add it there, or change its code"),
  app: BotApp.nullable().describe("The bot's own Discord app, or null under the shared camel app"),
  chatsInDms: z.boolean().describe("People can talk to it in their DMs with camelBot now, with no server: on the shared camel app, released with the manifest's dmChat (or carried over from before it), a message handler, and not paused. Always false under its own app"),
  voice: z.string().describe(`The voice it speaks in, in voice calls: one of ${VOICE_LIST} (${DEFAULT_VOICE} unless its owner picked another). Its code's ctx.voice.join({ voice }) wins`),
  voiceCharacter: VoiceCharacterSchema.optional().describe("The released manifest voice character, overriding the saved Voice setting"),
  madeWith: MadeWith.optional().describe("Its \"Made with camelAI\" line, while paid credits are on: in one bot's answers (GET /api/bots/{id}, and what changes to it answer with), not the list"),
  safetyLimits: BotSafetyLimits.optional().describe("The safety limits its owner raised for it (Settings → Safety limits); absent: the defaults"),
  sharing: z.object({
    role: z.enum(["owner", "collaborator"]).describe("owner: the signed-in user's; collaborator: someone else's, shared with them"),
    owner: z.string().describe("Its owner's user id"), ownerName: z.string().nullable(),
    transfer: z.object({ direction: TransferDirection, person: TransferPerson.pick({ id: true, name: true }), expiresAt: z.string() }).nullable(),
  }).optional().describe("A shared bot (its manager agent writes its code; GET /api/bots/{id}/sharing): absent for one nobody shared"),
  updatedAt: z.string().describe("ISO 8601"),
}).meta({ id: "Bot" });

export const AcceptedTransfer = z.object({ bot: Bot }).meta({ id: "AcceptedTransfer" });

/** A bot's sharing and pending named invites, including before its first editor joins. */
const PendingBotInvite = z.object({
  id: z.string(), username: z.string(), createdAt: z.string(), expiresAt: z.string(),
  ended: z.boolean().describe("It expired unused in the last 7 days: shown so its owner can make a new one"),
});
export const BotSharing = z.object({
  bot: z.string(), shared: z.boolean(), role: z.enum(["owner", "collaborator"]),
  owner: TransferPerson,
  madeWithHidden: z.boolean().optional().describe("Owner only. The bot’s Made with camelAI line is hidden now."),
  transferAvailableAt: z.string().nullable().optional().describe("Owner only. When this bot can be transferred again."),
  transfer: BotTransfer.nullable().describe("The waiting transfer for its sender or recipient, otherwise null."),
  lastTransfer: z.object({
    outcome: z.enum(["accepted", "declined", "cancelled", "expired"]), from: TransferPerson, to: TransferPerson,
    endedAt: z.iso.datetime().describe("When the transfer ended. An unanswered offer ends at its expiry."),
  }).nullable().describe("The bot’s latest transfer if it ended within the last seven days and the viewer was its sender or recipient. Null while an offer is open and for every other viewer."),
  collaborators: z.array(TransferPerson.extend({
    joinedAt: z.string(),
    secrets: z.number().int().nonnegative().optional().describe("How many of this bot’s secrets the editor set. Visible to the owner and that editor."),
    transferProblems: z.array(z.object({ code: z.enum(["name_taken", "not_on_app_team"]) })).optional().describe("Owner only. A conflicting name or a cached negative Discord team check. Omitted when the bot or either account is banned."),
  })),
  invites: z.array(PendingBotInvite).describe("Unused invites, oldest first (never their tokens), live or ended in the last 7 days: the owner's only; empty for collaborators"),
}).meta({ id: "BotSharing" });
export const BotInviteInput = z.object({
  username: z.string().describe("The editor's Discord username (@handle)"),
  days: z.number().int().min(1).max(30).optional().describe("How long it works: 1 to 30 days, 7 by default"),
}).meta({ id: "BotInviteInput" });
export const EditorInviteCard = z.object({ username: z.string(), url: z.string() }).meta({ id: "EditorInviteCard" });
export const BotInvite = z.object({ url: z.string().describe("The invite link: shown only now"), expiresAt: z.string(), invite: PendingBotInvite }).meta({ id: "BotInvite" });
const InvitationBot = z.object({ id: z.string(), name: z.string(), avatarEmoji: z.string().nullable(), avatarColor: z.string().nullable(), picture: z.string().nullable() });
export const BotInvitation = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), bot: InvitationBot, owner: z.object({ name: z.string().nullable() }), username: z.string(), expiresAt: z.string() }),
  z.object({ status: z.literal("joined"), bot: InvitationBot }),
  z.object({ status: z.literal("yours"), bot: InvitationBot, username: z.string() }),
  z.object({ status: z.literal("not_for_you"), you: z.string().nullable() }),
  z.object({ status: z.literal("used") }),
  z.object({ status: z.literal("ended") }),
]).meta({ id: "BotInvitation" });
export const BotActivity = z.object({
  objective: z.string().nullable().describe("Its manager agent's one line on what it works toward now"),
  briefs: z.array(z.object({
    id: z.string(), status: z.enum(["queued", "running", "done", "failed", "asked_back", "stopped"]),
    queuePosition: z.number().int().nullable().describe("1: under way; 2 and on: waiting; null: ended"),
    requester: z.object({ id: z.string(), name: z.string().nullable(), avatarUrl: z.string().nullable() }),
    summary: z.string().nullable().describe("The manager agent's one-line summary of what it did, once it ended"),
    saved: z.boolean(), releasedVersion: z.number().int().nullable(), createdAt: z.string(), endedAt: z.string().nullable(),
  })).describe("Who asked for what, newest first (50 at most): never anyone's words or brief"),
}).meta({ id: "BotActivity" });

const HistoryPerson = z.object({
  name: z.string().nullable().describe("Their display name"), username: z.string().nullable().describe("Their Discord @username"), avatarUrl: z.string().nullable(),
  you: z.boolean().describe("The signed-in person"), role: z.enum(["owner", "editor"]).nullable().describe("Their part in the bot now; null: neither (they left, or manage a server it's in)"),
});
export const BotHistory = z.object({
  items: z.array(z.object({
    id: z.string(), at: z.string(),
    by: HistoryPerson.nullable().describe("Who made it; null: nobody (an automatic template update)"),
    via: z.enum(["web", "camel-builder", "manager", "mcp", "discord"]).nullable().describe("How: the web app, camel-builder, a shared bot's manager agent, the MCP endpoint (the ChatGPT app) or Discord; null: not known"),
    kind: z.string().describe("What: created, renamed, picture, voice, settings, channel_added, released, editor_joined… (src/api/bot-changes.ts, BotChangeKind)"),
    detail: z.record(z.string(), z.unknown()).describe("What the words need, per kind: old and new values (a name, an emoji, a voice), setting labels, server and channel names (null: not known), version numbers, an editor as a person; never an id"),
  })).describe("Newest first"),
  nextCursor: z.string().nullable().describe("Pass as ?cursor for older ones"),
}).meta({ id: "BotHistory" });

/** A voice of src/shared/voices.ts, by its id (River and Daniel, from before, too: they are Rachel and George). */
const botVoice = z.string().refine(id => isBotVoice(id), `one of ${VOICE_LIST}`);

/** The colour behind a bot's emoji. */
const avatarColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "a colour as #rrggbb").transform(color => color.toLowerCase());
/** A bot's picture, as a data: URI (PNG, JPEG or GIF, 700 KB at most). */
const botPicture = z.string().max(1_000_000);

/** Bot names are its slash command (`/mochi`): lowercase letters, digits, - and _. Spaces become dashes. */
const botName = z.string().trim().min(1).max(32).transform(name => name.toLowerCase().replace(/\s+/g, "-"))
  .pipe(z.string().regex(/^[a-z0-9_-]{1,32}$/, "1-32 letters, digits, - or _"));

export const CreateBot = z.object({
  name: botName.optional().describe("On the camel app: its name, free among the user's bots"),
  description: z.string().trim().min(1).max(100),
  avatarEmoji: z.string().min(1).max(16).optional(),
  avatarColor: avatarColor.optional(),
  picture: botPicture.optional().describe("On the camel app: a picture shown in place of its emoji (a data: URI: PNG, JPEG or GIF, 700 KB at most)"),
  appId: snowflake.optional().describe("Under this Discord app of the user's (ready, and running no other bot) from the start: named after the app"),
}).refine(input => (input.name === undefined) !== (input.appId === undefined), "Give either name (a bot on the camel app) or appId (a bot under your own Discord app)")
  .meta({ id: "CreateBot", description: "Exactly one of name and appId" });
export const Idea = z.object({
  prompt: z.string().describe("The idea, as plain text (2,000 characters at most)"),
  botId: z.string().nullable().describe("The bot made from it already, if one was (and still is)"),
}).meta({ id: "Idea", description: "A new bot's idea, from a link (/new?prompt=…)" });
export const StartIdea = z.object({
  name: botName.describe("Its name: numbered (name-2, …) when the user has a bot by that name"),
  description: z.string().trim().min(1).max(100),
  avatarEmoji: z.string().min(1).max(16).optional(),
  avatarColor: avatarColor.optional(),
}).meta({ id: "StartIdea" });
export const IdeaStarted = z.object({
  bot: Bot,
  created: z.boolean().describe("This call made the bot (false: an earlier call did, and this is that bot)"),
}).meta({ id: "IdeaStarted" });
export const TemplateStart = z.object({
  slug: z.string(), picks: z.array(z.string()), arm: z.enum(["template", "control"]), botId: z.string().nullable(),
}).meta({ id: "TemplateStart" });
export const StartTemplate = CreateBot.safeExtend({
  name: StartIdea.shape.name.optional(),
  look: z.boolean().optional().describe("Save its look in Discord on the camel app (default true)"),
  lookAvatar: botPicture.optional().describe("Discord profile avatar when no picture was uploaded"),
  lookBio: z.string().trim().max(ABOUT_ME_MAX.camelApp).optional().describe("Its About me in Discord"),
  pickedMessage: z.string().trim().min(1).max(4_000).optional().describe("The known picked add-ons' sentences, one per line, resolved by the web's start screen"),
  customization: z.string().trim().max(4_000).optional().describe("Optional customization asked for on the Quick-Start screen"),
  locale: PreferredLocale.optional().describe("The web app's active locale when starting the template"),
}).meta({ id: "StartTemplate", description: "Exactly one of name and appId" });
export const TemplateStarted = IdeaStarted.extend({ templated: z.boolean() }).meta({ id: "TemplateStarted" });
export const PendingTemplateStart = z.object({ id: z.string(), bot: z.string(), slug: z.string(), picks: z.array(z.string()), madeAt: z.string().optional().describe("When its bot was made (ISO 8601)") }).meta({ id: "PendingTemplateStart" });
export const UpdateBot = z.object({
  name: botName.optional().describe("Only a bot on the camel app: under its own app its name comes from the app's (409 name_from_app)"), description: z.string().trim().min(1).max(100).optional(),
  avatarEmoji: z.string().min(1).max(16).optional(), paused: z.boolean().optional(),
  resumeSchedule: z.string().min(1).max(64).optional().describe("Resume this automatically paused schedule; its other schedules and events keep running"),
  avatarColor: avatarColor.nullable().optional().describe("The colour behind its emoji; null: its emoji's own"),
  picture: botPicture.nullable().optional().describe("Only a bot on the camel app (409 own_app): a picture shown in place of its emoji (a data: URI: PNG, JPEG or GIF, 700 KB at most); null: its emoji again"),
  voice: botVoice.optional().describe("The voice it speaks in, in voice calls"),
}).meta({ id: "UpdateBot" });

export const VoicePreviewRequest = z.object({
  voice: botVoice.describe("The voice to hear"),
  text: z.string().trim().min(1).max(VOICE_PREVIEW_LIMITS.textChars).optional().describe(`What it says, ${VOICE_PREVIEW_LIMITS.textChars} characters at most; by default a line with the bot's name`),
}).meta({ id: "VoicePreviewRequest" });

export const FileEntry = z.object({ path: z.string(), size: z.number().int() }).meta({ id: "FileEntry" });
export const FileContent = z.object({ path: z.string(), content: z.string() }).meta({ id: "FileContent" });

export const ManifestSchema = z.object({
  config: ConfigSchemaSchema.optional(),
  commands: z.array(z.record(z.string(), z.unknown())).optional(),
  webhooks: z.array(z.object({ name: z.string() })).optional(),
  feeds: z.array(z.object({ url: z.string(), name: z.string().optional() })).optional(),
  schedules: z.array(z.object({ name: z.string(), every: z.union([z.string(), z.number()]) })).optional(),
}).loose().meta({ id: "Manifest" });
export const CheckResult = z.object({
  ok: z.boolean(), manifest: ManifestSchema.optional(),
  handlers: z.array(z.enum(HANDLERS)).optional()
    .describe("When it bundles: which handlers its default export has, in the order listed. A `message` handler may read ordinary messages, whose text needs the app's Message Content intent unless they mention the bot"),
  problems: z.array(Problem),
  warnings: z.array(z.string()).optional().describe("What it accepts but ignores (a model the bot names: camel chooses the model), a message handler that would answer what is said to another camel bot in its channel, and userInstall or dms on the camel app (own apps only). Never fails it"),
}).meta({ id: "CheckResult" });

export const PreviewRequest = z.object({
  kind: z.enum(["message", "command", "interaction", "schedule", "reaction", "member", "messageEdited", "messageDeleted", "voice", "boost", "audit", "speech", "authorized", "presence", "twitch", "webhook", "erlc", "feed"]),
  emoji: z.string().max(100).optional().describe("reaction: the emoji (\"✅\", or <:name:id>)"),
  action: z.enum(["add", "remove", "join", "leave", "move", "online", "offline"]).optional().describe("reaction: add (the default) or remove; member: join (the default) or leave; voice: join (the default), leave or move; presence: join (the default: came online, or changed status) or leave (went offline); twitch: online (the default) or offline"),
  auditAction: z.string().max(32).optional().describe("audit: what the entry did (channelDelete, roleDelete, ban, kick, webhookCreate…)"),
  webhook: z.string().max(64).optional().describe("webhook: the hook's name"),
  headers: z.record(z.string(), z.string()).optional().describe("webhook: the test POST's headers (a signature to check)"),
  feed: z.string().max(2048).optional().describe("feed: public HTTPS URL; fires its latest item as a fake event"),
  schedule: z.string().max(64).optional().describe("schedule: which schedule or alarm to fire (one the bot set in the preview, or its manifest's)"),
  content: z.string().max(4000).optional().describe("message: the message's text; messageEdited: its new text; speech: what was said in voice channel Lounge (typed: a test channel hears no voice); authorized: the authorize link's data; presence: the new custom status (empty: came online with none); twitch: the channel's login (the manifest's first by default); erlc: a command run in the ER:LC server (\":h hi\"; else action join or leave)"),
  command: z.string().max(65).optional().describe("command: the command's name, or its group and name (\"giveaway create\"); a command's form: customId so"),
  options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("command: its options"),
  customId: z.string().max(100).optional().describe("interaction: the component's own custom id"),
  values: z.array(z.string()).optional().describe("interaction: a select's values; a form a select opened (modal): what was chosen"),
  messageId: z.string().max(20).optional().describe("interaction: the id of the message the component is on; reaction: the message reacted to; messageEdited, messageDeleted: the message edited or deleted"),
  clientId: z.string().max(64).optional().describe("The page's own id for the run, echoed in it (so the page knows its own runs)"),
  attachments: z.array(z.string().max(40)).max(10).optional().describe("message: files uploaded to the test channel (POST …/preview/files), by id; command: the files for its attachment options, in order; interaction: a form's file fields', in order"),
  replyTo: z.string().max(20).optional().describe("message: the id of the message it replies to (a reply to the bot addresses it)"),
  fields: z.record(z.string(), z.string().max(4000)).optional().describe("interaction: a form, submitted (a command's: customId its name; a button's: modal its name, customId the button's): text inputs and radio groups by field id"),
  selected: z.record(z.string(), z.array(z.string().max(100)).max(25)).optional().describe("interaction: a form's selects and checkbox groups (a member, role or channel select's by name or id), by field id"),
  checked: z.record(z.string(), z.boolean()).optional().describe("interaction: a form's checkboxes, by field id"),
  modal: z.string().max(32).optional().describe("interaction: the manifest modal a button opened (customId: the button's own, messageId: its message)"),
  as: z.enum(["alex", "sam", "pip"]).optional().describe("Say it as someone else in the server, not the bot's owner; pip: another camel bot (a message only), which reaches only a bot with hearBots"),
  depth: z.number().int().min(1).max(10).optional().describe("A message as pip: how far down a chain of bots answering bots it is (1 by default); camel delivers none of depth 3 or more"),
  channel: z.enum(["try", "general"]).optional().describe("In the test channel's other channel (#general), not its own"),
  userInstall: z.boolean().optional().describe("command, interaction: as from someone's own install of the bot's app (\"Add to my apps\") where the app isn't: event.context \"user\" (an own-app bot's userInstall commands)"),
}).meta({ id: "PreviewRequest" });

export const LogLine = z.object({ level: z.enum(["info", "warn", "error"]), message: z.string(), at: z.number() });
export const Outcome = z.object({
  ok: z.boolean(), error: z.string().optional(), reason: z.string().optional(),
  cpuMs: z.number().optional(), wallMs: z.number(), logs: z.array(LogLine),
}).meta({ id: "Outcome" });
export const PreviewAction = z.object({
  type: z.enum(["reply", "send", "edit", "delete", "react", "agent", "discord"]).describe("agent: a turn agent.send started, whose answer is a run of its own; discord: a thread, channel or permission change, described (`note`), never made"),
  message: z.record(z.string(), z.unknown()).optional().describe("The message as the bot wrote it, once checked as Discord's would be (files by name, type and size)"),
  id: z.string().optional(), channel: z.string().optional(), messageId: z.string().optional(), emoji: z.string().optional(),
  agent: z.string().optional(), key: z.string().optional(), turn: z.string().optional(), note: z.string().optional(),
  name: z.string().optional().describe("discord: what a thread or channel it made is called (`thread “Ticket 1”`, `#tickets`)"),
  warning: z.string().optional().describe("What would go wrong live: a channel the live bot isn't added to"),
}).meta({ id: "PreviewAction" });
export const PreviewRun = z.object({
  seq: z.number().int(), rev: z.number().int(), at: z.number().describe("ms since the epoch"),
  actor: z.enum(["person", "builder"]).describe("Who ran it: the bot's owner, or their camel-builder"),
  kind: z.enum(["run", "reset"]).describe("An event run, or a reset of the test data"),
  code: z.enum(["saved", "draft"]).nullable().describe("What ran: the saved code, or the builder's working draft"),
  clientId: z.string().nullable(),
  request: z.object({
    kind: z.enum(["message", "command", "interaction", "tool", "agent", "schedule", "reaction", "member", "messageEdited", "messageDeleted", "voice", "boost", "audit", "speech", "authorized", "presence", "twitch", "webhook", "erlc", "feed"]).describe("agent: an agent turn's answer (streamed while it runs), then what the bot's agent handler did"),
    emoji: z.string().optional().describe("reaction: its emoji"),
    action: z.enum(["add", "remove", "join", "leave", "move", "online", "offline"]).optional().describe("reaction: add or remove; member: join or leave; voice: join, leave or move; presence: join (online) or leave (offline); twitch: online or offline"),
    auditAction: z.string().optional().describe("audit: what the entry did"),
    content: z.string().optional(), command: z.string().optional(),
    options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    customId: z.string().optional(), values: z.array(z.string()).optional(),
    tool: z.string().optional(), args: z.record(z.string(), z.unknown()).optional(),
    messageId: z.string().optional().describe("A message's own id, or the message whose component was used"),
    mentionsBot: z.boolean().optional().describe("A message: whether it addressed the bot"),
    attachments: z.array(z.object({
      id: z.string(), name: z.string(), url: z.string(), contentType: z.string().nullable(), size: z.number(),
      voice: z.object({ seconds: z.number() }).optional(),
    })).optional().describe("A message's files, or a command's attachment options', as the bot got them"),
    replyTo: z.string().optional(), blank: z.boolean().optional().describe("A message the bot got without text or files (its own app lacks Message Content, and it didn't mention the bot)"),
    depth: z.number().optional().describe("A message as Pip (another camel bot): its chain depth"),
    userInstall: z.boolean().optional().describe("command, interaction: as from someone's own install of its app (\"Add to my apps\")"),
    fields: z.record(z.string(), z.string()).optional().describe("interaction: a form, submitted"),
    selected: z.record(z.string(), z.array(z.string())).optional().describe("interaction: a form's selects and checkbox groups"),
    checked: z.record(z.string(), z.boolean()).optional().describe("interaction: a form's checkboxes"),
    modal: z.string().optional().describe("interaction: the manifest modal a button opened"),
    as: z.string().optional().describe("Who said it, when not the owner"), channel: z.string().optional().describe("Where, when not the test channel's own"),
    webhook: z.string().optional(),
    feed: z.string().optional().describe("feed: the feed whose latest item ran"),
    schedule: z.string().optional().describe("schedule: which fired"), once: z.boolean().optional().describe("schedule: an alarm"),
    auto: z.boolean().optional().describe("schedule: an alarm that went off by itself, not fired by hand"),
    agent: z.string().optional().describe("agent, or a tool its agent called: the agent's name"),
    key: z.string().optional().describe("agent: the bot's key for its agent"),
    turn: z.string().optional().describe("agent: its turn"),
  }).nullable(),
  outcome: Outcome.nullable().describe("Null while it runs"),
  actions: z.array(PreviewAction).nullable().describe("The Discord actions the bot took (recorded, not sent); null while it runs"),
  costUsd: z.number().describe("What its AI cost, from the owner's camel-builder budget"),
}).meta({ id: "PreviewRun" });
export const PreviewFile = z.object({
  id: z.string(), name: z.string(), contentType: z.string(), size: z.number().int(),
  url: z.string().describe("Its link, signed for an hour: until then the bot, camelRun and anyone with it can download the file; after that only the bot's owner and editors, signed in. Files are kept a week"),
  voice: z.object({ seconds: z.number() }).optional(),
}).meta({ id: "PreviewFile" });
export const PreviewTables = z.object({
  tables: z.array(z.object({ name: z.string(), columns: z.array(z.object({ name: z.string(), type: z.string() })), rows: z.number().int() })),
}).meta({ id: "PreviewTables" });
export const PreviewQuery = z.object({ sql: z.string().min(1).max(4000).describe("One SELECT (or WITH … SELECT) statement") }).meta({ id: "PreviewQuery" });
export const PreviewQueryResult = z.object({
  columns: z.array(z.string()), rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))).describe("200 at most; long text cut, blobs by size"),
  more: z.number().int().optional().describe("How many rows more there were"),
}).meta({ id: "PreviewQueryResult" });
export const PreviewSchedule = z.object({
  name: z.string(), kind: z.enum(["every", "at"]).describe("every: a schedule; at: an alarm"),
  every: z.union([z.string(), z.number()]).optional().describe("every: its cron string or interval in ms"),
  nextAt: z.number().describe("ms since the epoch"), data: z.unknown(),
  code: z.enum(["saved", "draft"]), actor: z.enum(["person", "builder"]),
  auto: z.boolean().optional().describe("at: it goes off by itself when due (it was set to go off within 15 minutes)"),
}).meta({ id: "PreviewSchedule" });
export const PreviewRuns = z.object({ runs: z.array(PreviewRun), rev: z.number().int().describe("Ask for runs after this next") }).meta({ id: "PreviewRuns" });
/** A server the test channel could copy (docs/test-server-copy.md, src/app/server-copy.ts CopyChoice). */
export const CopyChoice = z.object({
  guild: snowflake, name: z.string(), iconUrl: z.string().nullable(),
  ready: z.boolean().describe("The bot's Discord app is in it, so it can be copied"),
  addUrl: z.string().optional().describe("Not ready: Discord's screen that adds the bot's app there (the shared app's base permissions; no channel, no bot)"),
}).meta({ id: "CopyChoice" });
export const PreviewServer = z.object({
  copying: z.object({
    guild: snowflake, name: z.string(), iconUrl: z.string().nullable(),
    chosen: z.boolean().describe("The person picked it; false: worked out (the one server the bot is in)"),
  }).nullable().describe("The server the test channel copies; null: the made-up server"),
  problem: z.string().optional().describe("A copy that couldn't be made, in words for the person: the test channel uses the made-up server meanwhile"),
  tried: z.object({
    name: z.string(), app: z.string().describe("The app that reads it: camelBot, or the bot's own"),
    gone: z.boolean().describe("The app isn't in the server anymore"),
    notManager: z.literal(true).optional().describe("The person no longer manages the server"),
  }).optional().describe("With problem: the server it tried to copy, for words in the person's language"),
  madeUpChosen: z.boolean().describe("The person picked the made-up server"),
  choices: z.array(CopyChoice).describe("The servers the person manages, as Discord says now"),
}).meta({ id: "PreviewServer" });
export const PreviewServerEvent = z.object({
  kind: z.enum(["picker_opened", "picker_add_clicked"]).describe("The test channel's server picker opened, or its Add bot link was clicked"),
}).meta({ id: "PreviewServerEvent" });
export const SetPreviewServer = z.object({ guild: snowflake.nullable().describe("null: the made-up server") }).meta({ id: "SetPreviewServer" });
export const ManifestSummary = z.object({ commands: z.array(z.string()), schedules: z.array(z.string()) });
export const Version = z.object({
  version: z.number().int(), label: z.string().nullable().describe("Its label (\"1.1\", \"2.0-beta\"), shown beside its number; null without one"),
  createdAt: z.string().describe("ISO 8601"),
  released: z.boolean().describe("Whether it is the version the bot runs now"), manifest: ManifestSummary,
  releasedBy: z.object({ id: z.string(), name: z.string() }).nullable().describe("Who released it; null when unknown (released before this was recorded)"),
  via: z.enum(["web", "camel-builder", "manager", "mcp", "discord"]).optional().describe("How it was released (web, camel-builder, mcp, discord); absent when unknown"),
  hasSources: z.boolean().describe("Whether its source was recorded: its files can be read, downloaded and rolled back to"),
  rolledBackFrom: z.number().int().nullable().describe("The version a rollback copied into this one"),
  warnings: z.array(z.string()).optional().describe("On a release: what it accepted but ignores (a model the bot names: camel chooses the model)"),
}).meta({ id: "Version" });
const versionLabel = z.string().describe("Letters, digits, \".\", \"-\", \"_\" or \"+\", 1 to 20, starting with a letter or digit, not only digits (src/shared/version-label.ts); unique per bot, ignoring case");
export const Release = z.object({
  version: z.number().int().positive().optional(),
  label: versionLabel.optional().describe("A label for the version released (400 when it isn't one, 409 label_taken when another version has it)"),
}).meta({ id: "Release" });
export const VersionLabel = z.object({ label: versionLabel.nullable().describe("The label, or null to take it off") }).meta({ id: "VersionLabel" });

export const InstallLink = z.object({ url: z.string() }).meta({ id: "InstallLink" });
export const NextSteps = z.object({
  needsChannel: z.boolean().describe("Whether adding it asks for a text channel: false for a voice bot (listen) whose code reads no channel's messages, which goes in every channel of the server at once (its commands work everywhere)"),
  voice: z.object({
    joinCommand: z.string().nullable().describe("The command that brings it into a call, as typed (/mochi join); null when none was found"),
    joinsByItself: z.boolean().describe("It joins someone's voice channel by itself (a voice handler, no join command)"),
    names: z.array(z.string()).describe("What addresses it in a call: its name, a longer name's first word, its manifest's wakeWords"),
    addressedOnly: z.boolean().describe("It answers only what is said to it (its name first): its manifest has wakeWords"),
    speaks: z.boolean().describe("It answers aloud (speak: its realtime voice model)"),
  }).nullable().describe("How people use it in a voice call, from its newest version's manifest and code; null when it doesn't listen"),
}).meta({ id: "NextSteps" });
export const CreateBinding = z.union([
  z.object({ guildId: snowflake, channelId: snowflake }),
  z.object({
    guildId: snowflake,
    allChannels: z.literal(true).describe("Every channel of the server its app can view, made later too, in place of its channels there: it reads every message there, and each one it runs on uses its owner’s shared free AI, then their credits"),
  }),
]).meta({ id: "CreateBinding" });

export const BotEventRow = z.object({
  id: z.string(), version: z.number().int(), kind: z.string(), ok: z.boolean(), reason: z.string().nullable(), error: z.string().nullable(),
  wallMs: z.number(), cpuMs: z.number().nullable(), at: z.string(),
  name: z.string().nullable().describe("A command's name, a component's customId, or a schedule's name (recorded since its release); null for messages"),
  user: z.object({ id: z.string(), name: z.string() }).nullable().describe("Who did it; null for schedules"),
  channelName: z.string().nullable().describe("Where, when it is a channel the bot is in"),
  ignored: z.boolean().describe("The bot ran on it and did nothing people see in Discord: a message, reaction, member join or leave, or schedule it didn't reply to, post, react or start its AI for. Never a command, button or form, its AI's turns and tool calls, a failure, or an event recorded before this was"),
  used: z.boolean().describe("It was a use of the bot, as its lastActivityAt and usesLast24h count them: a command or interaction (failed too), or a message, reaction, member join or leave, or schedule that worked and did something people see (or recorded before `ignored` was). Not its AI's turns and tool calls: what started them counted"),
}).meta({ id: "BotEvent" });
export const BotLogRow = z.object({ id: z.string(), eventId: z.string(), level: z.string(), message: z.string(), at: z.string() }).meta({ id: "BotLog" });
const page = <T extends z.ZodType>(item: T, id: string) => z.object({
  items: z.array(item).describe("Newest first"), nextCursor: z.string().nullable().describe("Pass as ?cursor for older ones"),
}).meta({ id });
export const EventPage = z.object({
  items: z.array(BotEventRow).describe("Newest first"), nextCursor: z.string().nullable().describe("Pass as ?cursor for older ones"),
  hidden: z.boolean().optional().describe("With ?ignored=hide: whether events it ignored were left out of what this page covers (back to its last row, or to the start on the last page)"),
}).meta({ id: "EventPage" });
export const LogPage = page(BotLogRow, "LogPage");

export const BuilderSession = z.object({
  agentId: z.string(), token: z.string().describe("A browser token for the user's camel-builder agent (read only)"),
  expiresAt: z.number().describe("Unix ms"),
  endpoint: z.string().describe("The agent handler route for @camelai/run's chat client: createAgentChat({ endpoint })"),
}).meta({ id: "BuilderSession" });
export const AutocompleteSession = z.union([
  z.object({
    token: z.string().describe("Short-lived browser session token for HyperWrite Autocomplete"),
    expires_at: z.number().int().describe("Unix seconds when the browser session expires"),
    expires_in: z.number().describe("Remaining lifetime in seconds calculated on the server"),
  }),
  z.object({
    enabled: z.literal(false).describe("Autocomplete is not configured on this server"),
  }),
]).meta({ id: "AutocompleteSession" });
export const Dictation = z.object({ text: z.string().describe("What was said; empty when nothing was") }).meta({ id: "Dictation" });

export const BuilderFile = z.object({
  path: z.string().describe("Where camel-builder finds it (/workspace/uploads/web/…): name it in the message's `files`"),
  name: z.string(), contentType: z.string().describe("A picture's from its bytes"), size: z.number().int(),
}).meta({ id: "BuilderFile" });
export const BuilderBudget = z.object({
  dailyUsd: z.number().describe("The day's budget (UTC)"),
  spentUsd: z.number().describe("What the builder's turns and the previews' AI spent of it today"),
  previewsUsd: z.number().describe("What the previews' AI spent of it today"),
  freeLow: z.string().optional().describe("Its free AI is nearly used up and they have no credits: words to show them, in one answer a UTC day (shared with their DMs)"),
}).meta({ id: "BuilderBudget" });

export const TeamMessage = z.object({
  id: z.string(), text: z.string().describe("What the team wrote, as they wrote it (plain text)"),
  report: z.object({ id: z.string(), summary: z.string() }).nullable().describe("The person's report it answers"),
  at: z.string().describe("When it was written (ISO 8601)"),
}).meta({ id: "TeamMessage" });

export const BuilderState = z.object({
  templateStart: PendingTemplateStart.nullable(),
  endpoint: z.string().describe("The agent handler route for @camelai/run's chat client: createAgentChat({ endpoint })"),
  agentId: z.string().nullable().describe("The user's camel-builder agent; null until the chat first opens"),
  openBot: z.string().nullable().describe("The bot whose draft camel-builder has open, if any"),
  teamMessages: z.array(TeamMessage).describe("Messages from the camel team not yet given to camel-builder, the oldest first: the chat shows them as the team's (asking marks them seen), and they go to camel-builder with the next message"),
}).meta({ id: "BuilderState" });

const PresenceStatus = z.enum(["online", "idle", "dnd", "invisible"]).describe("Its status on Discord: online, idle, dnd (Do Not Disturb) or invisible (shown offline)");
const ActivityType = z.enum(["custom", "playing", "streaming", "listening", "watching", "competing"])
  .describe("What the activity text is: custom (a custom status), or Playing, Streaming, Listening to, Watching or Competing in it");
export const DiscordApp = z.object({
  id: snowflake.describe("The application id"), botUserId: snowflake,
  name: z.string().describe("The bot user's name on Discord"), avatarUrl: z.string().nullable(), bannerUrl: z.string().nullable(),
  description: z.string().describe(`The application's description (its About me), as its owner wrote it: Camel adds "${MADE_WITH_LINE}" at its end in Discord`),
  activity: z.string().nullable().describe("Its activity's text on Discord: a custom status, or what activityType says it is doing"),
  presenceStatus: PresenceStatus,
  activityType: ActivityType,
  activityUrl: z.string().nullable().describe("The stream's link, for a streaming activity"),
    status: AppStatus.describe("needs_token: Discord stopped accepting its token; paste a new one. deleted: the app was deleted on Discord; it doesn't count toward the 5, and DELETE removes it"),
  statusDetail: z.string().nullable(),
  botId: z.string().nullable().describe("The bot it serves"),
  messageContent: z.boolean().describe("Whether the Message Content intent is on"),
  serverMembers: z.boolean().describe("Whether the Server Members intent is on (members joining and leaving, for bots with `members`)"),
  interactionsUrl: z.string().describe("Its Interactions Endpoint URL, which camel set"),
  installUrl: z.string().describe("Adds its bot to a server"),
  userInstallUrl: z.string().optional().describe("\"Add to my apps\": adds the app to someone's own account, when its bot's live release has a userInstall command"),
  portalUrl: z.string().describe("Its Bot page in Discord's developer portal"),
  clientSecret: z.boolean().describe("Whether its client secret is set: Add to Discord is then one Discord screen (server and channel) for its bot"),
  oauthPortalUrl: z.string().describe("Its OAuth2 page in Discord's developer portal (the client secret, and Redirects)"),
  installRedirectUri: z.string().describe("The redirect to add under OAuth2 > Redirects for that screen"),
  createdAt: z.string(), updatedAt: z.string(),
}).meta({ id: "DiscordApp" });

export const AppCheck = z.object({
  id: snowflake, botUserId: snowflake, name: z.string(), appName: z.string(), avatarUrl: z.string().nullable(), description: z.string(),
  messageContent: z.boolean(), requiresCodeGrant: z.boolean().describe("Its bot can't be added with a plain link until Requires OAuth2 Code Grant is off"),
  endpointElsewhere: z.string().nullable().describe("Its Interactions Endpoint URL, when it points somewhere else (connecting replaces it)"),
  guildCount: z.number().int().nullable(), connected: z.boolean().describe("Already connected (this replaces its token)"),
}).meta({ id: "AppCheck" });

const botToken = z.string().trim().min(1).max(200);
export const AppToken = z.object({ token: botToken }).meta({ id: "AppToken" });
const TestSetting = z.object({
  key: z.string(), field: ConfigOptionSchema, value: ConfigValueSchema, live: ConfigValueSchema,
}).meta({ id: "TestSetting" });
export const BotChanges = z.object({
  live: z.number().int().nullable().describe("The live version, or null"),
  liveLabel: z.string().nullable().describe("The live version's label, or null"),
  nextVersion: z.number().int().describe("The number publishing now would give"),
  files: z.array(z.object({ path: z.string(), change: z.enum(["added", "changed", "removed"]) })).describe("Code files changed since the live version (notes left out)"),
  capabilities: z.array(z.object({ name: z.enum(["channels", "history", "moderation", "roles", "messages", "manageChannels", "manageRoles", "reactions", "members", "presence", "edits", "voice", "boosts", "audit", "invites", "listen", "speak", "playAudio", "recordVoice", "joinServers", "mentionEveryone", "mentionRoles", "moveMembers", "robloxRanks", "erlcCommands", "manageExpressions", "pins", "scheduledEvents", "manageEvents"]), added: z.boolean().describe("Not in the live version") }))
    .describe("What the saved code's manifest asks of Discord: channels (makes and manages threads and channels; its servers are asked for Manage Channels and Manage Threads), history (reads its channels' messages), moderation (kicks, bans, times out and renames members; Kick Members, Ban Members, Moderate Members and Manage Nicknames), roles (gives, takes and makes roles, and changes who may use the channels it made; Manage Roles), messages (deletes anyone's messages in its channels and DMs its servers' members; Manage Messages), manageChannels (reads, edits, locks, hides, copies and deletes any channel in its servers, and sets anyone's permissions there; Manage Channels and Manage Roles), manageRoles (edits and deletes any role in its servers below the app's own; Manage Roles), reactions (hears reactions in its channels and on its messages), members (hears members join and leave its servers, and lists their members; Discord's Server Members intent), presence (reads members' statuses and custom statuses and hears them change; Discord's Presence intent), edits (hears messages edited and deleted in its channels), voice (hears members join, leave and move between voice channels), boosts (hears its servers boosted), audit (reads its servers' audit logs and hears new entries; View Audit Log), invites (reads its servers' invites and their uses; Manage Server), listen (joins voice channels and hears what people say there, transcribed; Connect), speak (talks in the voice channels it joins, through a realtime voice model as its persona; Speak), playAudio (plays audio, music or sounds, from URLs or files in the voice channels it talks in), recordVoice (records the voice calls it is in when its code asks: camel says so in the channel), joinServers (asks people to authorize its own app and adds those who did to its servers; Create Invite), mentionEveryone (its messages ping @everyone and @here, 3 per channel an hour; Mention Everyone), mentionRoles (its messages ping the roles they mention), moveMembers (moves members between voice channels and disconnects them; Move Members and Connect), robloxRanks (changes people's ranks in Roblox groups with the group owner's Open Cloud key from its secrets), erlcCommands (runs commands in its ER:LC private server with the server's key from its secrets), manageExpressions (makes and deletes its servers' emojis and stickers; Create Expressions and Manage Expressions), pins (pins and unpins messages in its channels; Pin Messages), scheduledEvents (makes scheduled events in its servers, and changes and deletes its own; Create Events), manageEvents (changes and deletes anyone's scheduled events in its servers; Manage Events)"),
  commands: z.object({ added: z.array(z.string()), removed: z.array(z.string()) })
    .describe("Its commands (manifest names, in manifest order) the saved code adds and removes since the live version: all added when nothing is live, none either way when the saved code doesn't bundle or the live manifest isn't kept"),
  testSettings: z.array(TestSetting).describe("Bot-wide test settings available to copy when publishing the first version with settings"),
}).meta({ id: "BotChanges" });
export const ResetDraft = z.object({
  target: z.union([z.enum(["live", "pre_brief"]), z.number().int().min(1)]).optional()
    .describe('What to reset draft HEAD to: "live" (default), "pre_brief" (HEAD before the last manager brief), or a released version number'),
}).meta({ id: "ResetDraft" });
export const DraftReset = z.object({
  bot: z.string(),
  target: z.union([z.enum(["live", "pre_brief"]), z.number().int().min(1)]),
  targetCommit: z.string(),
  commit: z.string(),
  version: z.number().int().optional(),
  briefId: z.string().optional(),
  migrationWarning: z.string().optional(),
}).meta({ id: "DraftReset" });
export const BotDiffFile = z.object({
  path: z.string(),
  status: z.enum(["added", "modified", "deleted"]),
  oldHash: z.string().optional(),
  newHash: z.string().optional(),
  oldSize: z.number().int().optional(),
  newSize: z.number().int().optional(),
  additions: z.number().int().optional(),
  deletions: z.number().int().optional(),
  binary: z.boolean().optional(),
  patch: z.string().optional(),
  truncated: z.boolean().optional(),
}).meta({ id: "BotDiffFile" });
export const BotDiff = z.object({
  from: z.string(),
  to: z.string(),
  fromTree: z.string().optional(),
  toTree: z.string().optional(),
  identical: z.boolean(),
  summary: z.object({
    added: z.number().int(),
    modified: z.number().int(),
    deleted: z.number().int(),
    totalFiles: z.number().int(),
  }),
  files: z.array(BotDiffFile),
  truncated: z.boolean(),
}).meta({ id: "BotDiff" });
export const BotReach = z.object({
  blocked: z.array(z.object({
    guildId: snowflake, channelId: snowflake, channelName: z.string().nullable(),
    missing: z.array(z.string()).describe("What its app's role lacks there, as Discord's channel settings name it: View Channel (it hears nothing there), Send Messages, Read Message History"),
  })).describe("Channels it's added to where its own app's role lacks what it needs, as Discord says now"),
  unheard: z.array(z.object({
    guildId: snowflake, channelId: snowflake, channelName: z.string().nullable().describe("When the app sees it"), lastAt: z.string().describe("ISO 8601: its owner's latest message there"),
  })).describe("Channels where its owner wrote in the last day though it isn't added there, so it heard nothing there but mentions (5 at most)"),
  voice: z.array(z.object({
    guildId: snowflake, guildName: z.string().nullable(),
    missing: z.array(z.string()).describe("What its app lacks in that server to join voice: Connect (it listens), Speak (it talks)"),
    grantUrl: z.string().describe("Discord's screen that grants them, for someone who manages the server"),
  })).describe("For a released bot that listens in voice, on either app: its servers where its app can't join or talk in voice channels"),
}).meta({ id: "BotReach", description: "Where messages (blocked, unheard: a bot under its own app, while its app is ready) and voice (any released voice bot) can't reach a bot" });
export const BotConfig = BotConfigViewSchema.meta({ id: "BotConfig" });
export const SetBotConfig = ConfigPatchSchema.meta({ id: "SetBotConfig" });
export const TestSettings = z.object({ settings: z.array(TestSetting) }).meta({ id: "TestSettings" });
export const CopyTestSettings = CopyTestSettingsSchema.meta({ id: "CopyTestSettings" });
export const ConfigurableBot = z.object({
  id: z.string(), name: z.string(), avatarEmoji: z.string().nullable(),
  rights: z.enum(["owner", "manager"]).describe("owner: the caller owns the bot; manager: they manage this server"),
  hasPage: z.boolean().describe("Whether the viewer can open a released page in this server"),
}).meta({ id: "ConfigurableBot" });
export const ServerBots = z.object({ guild: z.object({ id: snowflake, name: z.string() }), bots: z.array(ConfigurableBot) }).meta({ id: "ServerBots" });
export const ConfigChannel = z.object({
  id: snowflake, name: z.string(), kind: z.enum(CONFIG_CHANNEL_KINDS), category: z.string().nullable().describe("Its category's name"),
}).meta({ id: "ConfigChannel" });
export const ConfigRole = z.object({ id: snowflake, name: z.string(), color: z.number().int().describe("0: no colour") }).meta({ id: "ConfigRole" });
export const ConfigChannels = z.object({ channels: z.array(ConfigChannel) }).meta({ id: "ConfigChannels" });
export const ConfigThread = z.object({
  id: snowflake, name: z.string(), parent: snowflake.describe("Its channel's id"),
}).meta({ id: "ConfigThread" });
export const ConfigThreads = z.object({ threads: z.array(ConfigThread) }).meta({ id: "ConfigThreads" });
export const ConfigRoles = z.object({ roles: z.array(ConfigRole) }).meta({ id: "ConfigRoles" });
export const ConfigMember = z.object({ id: snowflake, name: z.string(), username: z.string(), avatar: z.string().nullable() }).meta({ id: "ConfigMember" });
export const ConfigMembers = z.object({ members: z.array(ConfigMember).max(25) }).meta({ id: "ConfigMembers" });
export const ConfigTargets = z.object({ channels: z.array(ConfigChannel), roles: z.array(ConfigRole), members: z.array(ConfigMember) }).meta({ id: "ConfigTargets" });
export const BotSecret = z.object({
  hosts: z.array(z.string()).nullable(),
  inBody: z.boolean(),
  name: z.string().describe("As the bot's code reads it: ctx.secrets.NAME"),
  updatedAt: z.string().describe("When its value was last set"),
}).meta({ id: "BotSecret" });
export const BotSecrets = z.object({
  mine: z.literal(true).optional().describe("Present for editors. The list contains only secrets they set. Omitted for owners, who see all secrets."),
  secrets: z.array(BotSecret.extend({
    setBy: z.object({ id: z.string(), name: z.string().nullable() }).nullable().optional()
      .describe("Owner list only. The account that set the secret, with its current name if known. Null when no setter was recorded."),
  })).describe("Secret metadata. Values are never returned."),
  max: z.number().int().describe("The most a bot may have"),
  available: z.boolean().describe("false: this server has no vault to keep secrets in"),
}).meta({ id: "BotSecrets" });
export const SecretAsk = z.object({
  asked: z.boolean().describe("Whether the owner's camel-builder is waiting for this secret"),
  hosts: z.array(z.string()).optional().describe("Hosts the call asked for. An empty list means signing or platform use only"),
  inBody: z.boolean().optional().describe("Whether the call asked to allow the secret in a request body"),
}).meta({ id: "SecretAsk" });
export const SetBotSecret = z.object({ hosts: z.array(z.string()).optional(), inBody: z.boolean().optional(), value: z.string().min(1).max(2_000).optional().describe("The API key or token; omit to update only hosts") }).meta({ id: "SetBotSecret" });
export const AppClientSecret = z.object({ secret: z.string().min(1).max(200).describe("From the app's OAuth2 page") }).meta({ id: "AppClientSecret" });
const image = z.string().max(1_000_000).nullable();
export const UpdateApp = z.object({
  name: z.string().trim().min(2).max(32).optional(), avatar: image.optional().describe("A data: URI (PNG, JPEG, GIF or WebP), or null"),
  banner: image.optional(),
  // Loose here (zod counts UTF-16 units: an emoji is two); apps.ts checks it by character (made-with.ts).
  description: z.string().max(2 * DISCORD_ABOUT_ME_MAX.ownApp).optional()
    .describe(`Its About me: it fits ${ABOUT_ME_MAX.ownApp} characters, plus "${MADE_WITH_LINE}", which Camel adds at the end`),
  activity: z.string().max(128).nullable().optional(),
  presenceStatus: PresenceStatus.optional(), activityType: ActivityType.optional(),
  activityUrl: z.string().max(512).nullable().optional().describe("An https link, for streaming only (and needed for it); Discord shows the stream only for twitch.tv and youtube.com links. Another type drops it"),
}).meta({ id: "UpdateApp" });
// A bot's per-server profile on the camel app (src/discord/server-profiles.ts).
export const UpdateBotProfile = z.object({
  displayName: z.string().max(64).nullable().optional().describe("Its name in its servers (their member list and its messages): 1-32 characters; null: its own name"),
  bio: z.string().max(400).nullable().optional()
    .describe(`Its About me in its servers: it fits ${ABOUT_ME_MAX.camelApp} characters, plus "${MADE_WITH_LINE}", which Camel adds at the end`),
  avatar: image.optional().describe("A data: URI (PNG, JPEG or GIF, 700 KB at most), or null for camelBot's"),
  banner: image.optional().describe("A data: URI (PNG, JPEG or GIF, 700 KB at most), or null for none"),
}).meta({ id: "UpdateBotProfile", description: "Fields left out stay as they are" });
export const BotProfile = z.object({
  displayName: z.string().nullable(), bio: z.string().nullable(), avatarUrl: z.string().nullable(), bannerUrl: z.string().nullable(),
  updatedAt: z.string().describe("ISO 8601"),
}).meta({ id: "BotProfile" });
const ServerBot = z.object({ id: z.string(), name: z.string(), emoji: z.string(), mine: z.boolean().describe("The signed-in user owns it"), picture: z.string().nullable().optional().describe("Its look's picture, else (yours) its uploaded picture in Camel; null: its emoji") });
export const ServerIdentity = z.object({
  guildId: snowflake, guildName: z.string().nullable(),
  identity: ServerBot.nullable().describe("The bot whose profile the server shows (or will): the first added there with one; null: camelBot's own look"),
  others: z.array(ServerBot).describe("The other camel bots there: they reply with the identity's name and picture"),
  reason: z.enum(["first", "none"]).describe("Why: the first bot added there with a look, or none there has one (camelBot's own look)"),
  identityAddedAt: z.string().nullable().describe("ISO 8601: when the identity bot was added to the server; null: not known (added before such times were kept)"),
  why: z.string().describe("The reason in words"),
  notShown: z.string().nullable().describe("When this bot isn't the one shown: why, and what would change it, in words"),
  withLook: z.object({ id: z.string(), name: z.string() }).nullable().optional().describe("Once this bot has a look of its own, the other bot whose look still shows here (the first added there, an unknown add time counting as first); null: its own would show"),
  state: z.enum(["applied", "pending", "failed", "partial"]).describe("applied: Discord shows it; pending: on its way; failed: Discord refused (error); partial: Discord shows all of it but the name, since camelBot lacks Change Nickname there (grantUrl grants it, and the name is then tried again)"),
  error: z.string().nullable(), appliedAt: z.string().nullable(), retryAt: z.string().nullable().describe("When Discord asked to wait: when it's tried again"),
  grantUrl: z.string().nullable().describe("partial: Discord's screen that grants camelBot the bot's permissions there, Change Nickname with them, for someone who manages the server"),
}).meta({ id: "ServerIdentity" });
export const ServerProfile = z.object({
  profile: BotProfile.nullable().describe("null: none, so its servers show camelBot's name and picture"),
  servers: z.array(ServerIdentity).describe("Each server it's in on the camel app"),
}).meta({ id: "ServerProfile" });

export const AppGuild = z.object({
  id: snowflake, name: z.string(),
  memberCount: z.number().int().optional().describe("About how many members it has, as Discord counts them (absent when Discord didn't say)"),
}).meta({ id: "AppGuild" });
export const SetBotApp = z.object({ appId: snowflake.nullable().describe("null: back to the shared camel app") }).meta({ id: "SetBotApp" });

export const TokenRequest = z.object({
  id: z.string(),
  purpose: z.enum(["connect", "replace"]).describe("connect: a new Discord app; replace: a new token for `app`"),
  bot: z.object({ id: z.string(), name: z.string() }).nullable().describe("The bot it is for, when camel-builder named one"),
  app: z.object({ id: snowflake, name: z.string(), status: AppStatus }).nullable().describe("replace: the app; connect: the app connected, once it is"),
  state: z.enum(["pending", "done", "expired"]).describe("done: a token was added; a pending one can still be closed in the chat (a newer message closes it)"),
  expiresAt: z.string(),
}).meta({ id: "TokenRequest" });
export const SecretRequest = z.object({
  id: z.string(),
  app: z.object({ id: snowflake, name: z.string() }).describe("The app whose client secret it asks for"),
  state: z.enum(["pending", "done", "expired"]),
  expiresAt: z.string(),
  installRedirectUri: z.string().describe("The redirect to add under the app's OAuth2 Redirects"),
  oauthPortalUrl: z.string().describe("The app's OAuth2 page in Discord's developer portal"),
}).meta({ id: "SecretRequest" });
export const SecretAdded = z.object({
  app: DiscordApp,
  answered: z.boolean().describe("Whether camel-builder was told"),
}).meta({ id: "SecretAdded" });
export const TokenAdded = z.object({
  app: DiscordApp,
  answered: z.boolean().describe("Whether camel-builder was told; when false, accept its input from the chat"),
}).meta({ id: "TokenAdded" });

export const Ok = z.object({ ok: z.literal(true) }).meta({ id: "Ok" });

export const ReferralInvite = z.object({ referrer: z.object({ name: z.string() }), rewards: z.boolean(), creator: z.boolean() }).meta({ id: "ReferralInvite" });
export const Referrals = z.object({
  enabled: z.boolean(), eligible: z.boolean(), link: z.string().nullable(), waiting: z.number().int(), thisMonth: z.number().int(),
  cap: z.literal(10), totalCredits: z.number().int(), resetsOn: z.string(), notifyReferrals: z.boolean(),
  friends: z.array(z.object({ name: z.string(), credits: z.number().int(), status: z.enum(["pending", "granted", "waiting_budget", "capped", "expired"]) })),
  invitedBy: z.object({ name: z.string(), amount: z.number().int(), credits: z.enum(["pending", "granted", "deferred", "waiting"]) }).nullable(),
}).meta({ id: "Referrals" });

/** Credit totals are paid; waitingCredits is unpaid. thisMonth counts earnings, including unpaid, by UTC month. */
export const Rewards = z.object({
  enabled: z.boolean(), live: z.boolean(), totalCredits: z.number().int(), waitingCredits: z.number().int(), resetsOn: z.string(),
  people: z.object({ credits: z.number().int(), thisMonth: z.number().int(), cap: z.number().int(), earnedCredits: z.number().int() }),
  servers: z.object({ credits: z.number().int(), minMembers: z.number().int(), thisMonth: z.number().int(), cap: z.number().int(),
    earnedCredits: z.number().int(), recent: z.array(z.object({ name: z.string(), at: z.string() })) }),
  makers: z.object({ credits: z.number().int(), thisMonth: z.number().int(), cap: z.number().int(), earnedCredits: z.number().int() }),
  friendBots: z.object({ credits: z.number().int(), earnedCredits: z.number().int(), recent: z.array(z.object({ name: z.string(), at: z.string() })) }),
  codes: z.object({ earnedCredits: z.number().int() }),
}).meta({ id: "Rewards" });

const CreditPlan = z.object({ credits: z.number().int(), renewsAt: z.string().nullable(), endsAt: z.string().nullable() });

/** The rail and menu's cached free AI pools and shared credit forecast. */
export const CreditsToday = z.object({
  day: z.string(), resetsAt: z.string(), period: z.enum(["day", "month"]).optional(), balance: z.number().int().nullable(),
  plan: CreditPlan.optional(),
  pools: z.array(z.object({ pool: z.string(), freeCredits: z.number(), leftCredits: z.number(), usedCredits: z.number(), paidCredits: z.number() })),
  botsPool: z.object({ freeCredits: z.number(), usedCredits: z.number(), leftCredits: z.number(), heldCredits: z.number() }).nullable(),
  bots: z.array(z.object({ bot: z.string(), freeCredits: z.number(), paidCredits: z.number(), usesAi: z.boolean() })),
  botsForecast: z.object({ poolRunsOutAt: z.string().nullable(), repliesStopAt: z.string().nullable(), lastsUntilReset: z.boolean() }).nullable(),
  pace: z.number().nullable(),
  forecast: z.object({ fraction: z.number(), lastsUntilReset: z.boolean(), runsOutAt: z.string().nullable() }).nullable(),
  low: z.boolean(),
}).meta({ id: "CreditsToday" });

/**
 * A person's credit ledger (GET /api/credits, src/app/credit-ledger.ts), read from camelRun: credits throughout (paid as
 * charged, free at the same rate). `lots`/`expiring` are null on a camelRun without lots; `today`/`spend` null when it
 * couldn't be read just now.
 */
export const CreditLedger = z.object({
  balance: z.number().int().nullable(),
  lots: z.array(z.object({ credits: z.number().int(), expiresAt: z.string().nullable(), plan: z.boolean() })).nullable(),
  expiring: z.object({ credits: z.number().int(), at: z.string() }).nullable(),
  pools: z.array(z.object({ id: z.string(), kind: z.enum(["builder", "bot"]), name: z.string(), deleted: z.boolean() })),
  today: z.object({
    day: z.string(), resetsAt: z.string(), period: z.enum(["day", "month"]).optional(),
    plan: CreditPlan.optional(),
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
}).meta({ id: "CreditLedger" });

export const RedeemCode = z.object({ code: z.string() }).meta({ id: "RedeemCode" });
export const RedeemedCode = z.object({ credits: z.number().int(), waiting: z.boolean(), pending: z.boolean().optional() }).meta({ id: "RedeemedCode" });

export const CreatorMe = z.object({
  enabled: z.boolean(), status: z.enum(CREATOR_STATUSES), activeDays: z.number().int(), needDays: z.number().int(), live: z.boolean(),
  code: z.string().nullable(), link: z.string().nullable(), socialUrl: z.string().nullable(), videoUrl: z.string().nullable(),
  appliedAt: z.string().nullable(), activeUntil: z.string().nullable(), declineReason: z.enum(DECLINE_REASONS).nullable(), declineNote: z.string().nullable(), suggestedCode: z.string().nullable(),
  profiles: z.array(z.object({ platform: z.enum(CREATOR_PLATFORMS), handle: z.string(), url: z.string() })),
  videos: z.array(z.object({ id: z.string(), url: z.string(), addedAt: z.string(), rejected: z.boolean(), state: z.enum(VIDEO_STATES), note: z.string().nullable(), reason: z.enum(VIDEO_REASONS).nullable(),
    author: z.string().nullable(), authorCheck: z.enum(VIDEO_AUTHOR_CHECKS),
    newProfile: z.object({ platform: z.enum(CREATOR_PLATFORMS), handle: z.string(), url: z.string() }).nullable() })),
  stats: z.object({ views: z.number().int(), signups: z.number().int(), makers: z.number().int() }), freeAiMultiplier: z.number().int().describe("Creators get 5 times the free AI, including first days"),
}).meta({ id: "CreatorMe" });
export const CreatorCodeCheck = z.object({
  code: z.string(), available: z.boolean(), reason: z.enum(["bad_code", "taken"]).nullable(), suggestion: z.string().nullable(),
}).meta({ id: "CreatorCodeCheck" });
export const ApplyCreator = z.object({
  profiles: z.array(z.object({ platform: z.enum(CREATOR_PLATFORMS), handle: z.string().max(300) })).max(10).optional(),
  socialUrl: z.string().optional(), videoUrl: z.string(), code: z.string(), disclosure: z.boolean(),
}).refine(input => input.profiles !== undefined || input.socialUrl !== undefined, { message: "Add 1 to 3 profiles." }).meta({ id: "ApplyCreator" });
export const AddCreatorVideo = z.object({ url: z.string(), profile: z.string().max(120).optional() }).meta({ id: "AddCreatorVideo" });
export const OpsCreator = z.object({ action: z.enum(["approve", "decline", "remove", "extend", "reject_video", "approve_video"]), code: z.string().optional(), video: z.string().optional(),
  reason: z.string().max(1000).optional(), note: z.string().max(CREATOR_NOTE_MAX).optional(), days: z.number().int().positive().optional(),
}).meta({ id: "OpsCreator" });

const PublicLinkWhy = z.enum(["not_live", "own_app", "needs_server_storage", "name_reserved", "team_blocked"]);
const PublicTextLink = z.object({ url: z.string(), edited: z.boolean(), updatedAt: z.iso.date() });
export const PublicPage = z.object({ url: z.string().nullable(), ownApp: z.boolean(), portalUrl: z.string().nullable(),
  terms: PublicTextLink.nullable(), privacy: PublicTextLink.nullable(), why: PublicLinkWhy.optional() }).meta({ id: "PublicPage" });
export const PublicLink = z.discriminatedUnion("canTurnOn", [
  z.object({ on: z.boolean(), url: z.string().nullable(), canTurnOn: z.literal(true), servers: z.number().int(), available: z.boolean(), page: PublicPage.nullable() }),
  z.object({ on: z.literal(false), url: z.null(), canTurnOn: z.literal(false), why: PublicLinkWhy, servers: z.number().int(), available: z.boolean(), page: PublicPage.nullable() }),
]).meta({ id: "PublicLink" });
export const PublicServer = z.object({
  guildId: snowflake, name: z.string().nullable(), iconUrl: z.string().nullable(), members: z.number().int().nullable(),
  addedBy: z.object({ name: z.string() }).nullable(), addedAt: z.string(), people7d: z.number().int(),
}).meta({ id: "PublicServer" });
export const PublicServers = z.object({ servers: z.array(PublicServer), next: z.string().nullable() }).meta({ id: "PublicServers" });
export const PublicBotLook = z.object({
  name: z.string(), avatarEmoji: z.string().nullable(), avatarColor: z.string().nullable(), picture: z.string().nullable(),
  about: z.string().nullable(), commands: z.array(z.object({ name: z.string(), description: z.string() })), asks: z.array(z.string()),
});
export const PublicBot = z.object({ code: z.string(), ownApp: z.boolean(), addUrl: z.string(), bot: PublicBotLook, dashboard: z.boolean().optional() }).meta({ id: "PublicBot" });
export const PublicDashboard = z.object({ owner: z.boolean(), botId: z.string().nullable(), servers: z.array(z.object({
  id: z.string(), name: z.string(), iconUrl: z.string().nullable(), rights: z.enum(["manager", "member"]),
})) }).meta({ id: "PublicDashboard" });
export const PublicTextKind = z.enum(PUBLIC_TEXT_KINDS);
export const LegalFacts = z.object({ storage: z.enum(["bot", "server"]), sharedData: z.boolean(), messages: z.enum(["none", "all", "addressed"]),
  dms: z.boolean(), history: z.boolean(), members: z.boolean(), presence: z.boolean(), listen: z.boolean(), recordVoice: z.boolean(),
  ownApp: z.boolean(), reactions: z.boolean(), edits: z.boolean(), voice: z.boolean() });
export const PublicBotText = z.object({ code: z.string(), ownApp: z.boolean(), bot: PublicBotLook, kind: PublicTextKind,
  text: z.string().nullable(), facts: LegalFacts.optional(), updatedAt: z.iso.date() }).meta({ id: "PublicBotText" });
// Bound raw input before cleaning; setText also checks the normalized code-point limit.
export const PutPublicText = z.object({ text: z.string().max(2 * PUBLIC_TEXT_MAX) }).meta({ id: "PutPublicText" });
export const PublicBotReport = z.object({ reason: z.enum(["spam", "scam", "harmful", "impersonation", "other"]), detail: z.string().max(1000).optional(),
  page: z.enum(["about", "terms", "privacy"]).optional() }).meta({ id: "PublicBotReport" });

/** A requester's manager task, without its prompt, conversation or billing ledger. */
export const ManagerBriefState = z.object({
  answer: z.object({ summary: z.string().optional(), checks: z.enum(["passed", "failed", "not_run"]).optional(), saved: z.boolean().optional(), questions: z.array(z.string()).optional() }).nullable(),
  id: z.string(), status: z.enum(["queued", "running", "done", "failed", "asked_back", "stopped"]),
  state: z.enum(["pending", "sent", "ended", "delivered", "undelivered"]), error: z.string().nullable(),
}).meta({ id: "ManagerBriefState" });
