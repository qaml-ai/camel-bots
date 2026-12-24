import { errorResponse } from "../api/http.ts";
import { TierGates, TierLimitError } from "./tier-gates.ts";
import { parseRolloutMode, type TierRolloutMode } from "../shared/tiers.ts";
import { AppDmStops, configureDmStops } from "../discord/dm-stops.ts";
import { ServerCommandWorker, syncOwnGuildCommands } from "../discord/server-command-sync.ts";
import { FREE_TIER } from "../shared/free-tier.ts";
import { FreeTierAllowances } from "./free-tier.ts";
import { PublicLinks } from "../api/public-links.ts";
import { PgServerCopies, type ServerCopies } from "./server-copy.ts";
import { PreviewServer } from "./preview-server.ts";
import { TestServerCounts } from "./test-server-counts.ts";
import { Creators } from "./creators.ts";
import { CREATOR_ROLE, DEFAULT_CREATORS_MODE, type CreatorsMode } from "../shared/creators.ts";
import { creatorApplicationEmail, creatorVideoEmail } from "../api/help-emails.ts";
import { ownerNoticeDm } from "../ops/owner-notices.ts";
import { inviteCommand } from "../discord/camel/invite.ts";
import { BuilderHealer } from "../ops/heal-builder.ts";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import pg from "pg";
import { createPool, migrate, transaction } from "../db.ts";
import { TWITCH_OFF_RELEASE, TWITCH_WEBHOOK_PATH, Twitch, TwitchApi } from "./twitch.ts";
import type { AgentEvent, AuthorizedEvent, BotEvent, CommandEvent, InteractionEvent } from "../types.ts";
import {
  AppGateways, ASK_PREFIX, BotChatBreaker, BotRoles, CommandRegistrar, DiscordApps, DiscordRest, DmAsks, DmChat, DmCounts, DM_PREFIX, Gateway, GatewayLeases, SHARED_UNIT, PgBotDirectory, PgGatewayState, Personas, SendLimiter, ServerProfiles, ThreadMap, bindBot, createLimiter, moderationLimiter, deleteLimiter, dmLimiter, joinLimiter, pingLimiter, botCommand, createAppInteractionHandler, sharedIntents, withoutRefusedIntent,
  HostError, Intents, PresenceBudget, PresenceFeed, Presences, routePresence, createInteractionHandler, gatewayHandler, globalAllowance, leaveGuild, nodeListener, releaseBot, saveBotProfile, type BotDirectory, type BreakerLimits, type BuilderVia, type RawMessage, type TokenVault, appInstallUrl,
  InteractionType, MessageFlags, ResponseType, shardOf, type BotMessageOptions,
} from "../discord/index.ts";
import { createCamelHandler, syncCamelCommand, type CamelSubcommand } from "../discord/camel/index.ts";
import { createActivityLaunch } from "../discord/activity-launch.ts";
import { addCommand, removeCommand, type ChannelBots } from "../discord/camel/channels.ts";
import { createCommand } from "../discord/camel/create.ts";
import { helpCommand } from "../discord/camel/help.ts";
import { deployCheck } from "../ops/deploy-check.ts";
import { recordUnheard } from "../discord/reach.ts";
import { placeUnplaced } from "../discord/guilds.ts";
import { MADE_WITH_LINE } from "../shared/made-with.ts";
import { DICTATION_LIMITS } from "../shared/dictation.ts";
import { BUNDLE_LIMITS, LocalWorkerdExec, workerdExec, type CodeExecutor, type WorkerdClient } from "../runtime/index.ts";
import { Ownership, S3ObjectStore, WorkerdBotStore, type BotStoreLike, type ObjectStore } from "../storage/index.ts";
import { PagePictures, PictureCleanup } from "../api/page-pictures.ts";
import { BotImageAssets } from "../api/image-assets.ts";
import { PictureWorker } from "../runtime/pictures.ts";
import { pictureBodyLimit } from "../runtime/picture.ts";
import { refuseLargePicture } from "../api/picture-upload.ts";
import { AiCallStats, CamelRunAi } from "./ai.ts";
import { BotAgents, type PreviewTurn } from "./agents.ts";
import { Turns } from "./turns.ts";
import { BuilderDm } from "./builder-dm.ts";
import { CamelRun } from "./camelrun.ts";
import { EndUserCredits } from "./credits.ts";
import type { CreditSkus, PaidCredits } from "./credit-skus.ts";
import { Rewards } from "./rewards.ts";
import { DEFAULT_REWARDS, type RewardsSettings } from "../shared/rewards.ts";
import { Referrals, type ReferralMode } from "./referrals.ts";
import { DEFAULT_REFERRALS } from "../ops/referrals-report.ts";
import { Purchases } from "./purchases.ts";
import { runSmoke, smokeState } from "../ops/smoke.ts";
import { AGENT_TOOLS_PATH, agentToolsHandler } from "../api/agent-tools.ts";
import { changesVia } from "../api/bot-changes.ts";
import { Dispatcher, INTERNAL_SECRET_HEADER, sameSecret, type Dispatched, type PreviewRequest } from "./dispatcher.ts";
import { PreviewRuns } from "./preview-runs.ts";
import { PREVIEW_FILE_LIMITS, PreviewFiles } from "./preview-files.ts";
import { FetchHosts } from "../ops/fetch-hosts.ts";
import { Outbound, type OutboundPolicy } from "./outbound.ts";
import { Feeds } from "./feeds.ts";
import { Scheduler, Schedules, reportAlarmRepair } from "./schedules.ts";
import { BotSecrets } from "./bot-secrets.ts";
import { Inbox } from "./inbox.ts";
import { VoiceCalls, type VoiceOptions } from "./voice.ts";
import { AUDIO_LIMITS } from "./voice-v2/media/jukebox.ts";
import { createVoiceV2, voiceV2Rpc } from "./voice-v2/index.ts";
import { PresenceReader } from "./presence.ts";
import { registerGateway } from "./gateway-nodes.ts";
import { Versions } from "./versions.ts";
import { registerVersionBlobStore } from "./version-blobs.ts";
import { Webhooks, WEBHOOK_LIMITS } from "./webhooks.ts";
import { TemplateStarts, type TemplateStartsMode } from "../api/template-starts.ts";
import { GuildAccess } from "../api/guild-access.ts";
import { pruneTransferLimits } from "./transfer-schema.ts";
import { sweepActivities } from "../api/activity.ts";
import { createApi } from "../api/api.ts";
import type { AutocompleteConfig } from "../api/autocomplete.ts";
import { CreditLedger } from "./credit-ledger.ts";
import { BotJourney } from "../journey/journey.ts";
import { Ideas } from "../api/ideas.ts";
import { FrontDoorCounts } from "../api/front-door.ts";
import { OAuth } from "../api/oauth.ts";
import { OAuthCounts } from "../api/oauth-counts.ts";
import { Auth, migrateSessionCookie, sealWith } from "../api/auth.ts";
import { createScanLogin, type ScanLoginConfig } from "../api/scan-login.ts";
import { SCAN_LOGIN_HEADERS, SCAN_LOGIN_PATH } from "../api/scan-login-shared.ts";
import { BotAuthorizations } from "../discord/authorizations.ts";
import { Bots } from "../api/bots.ts";
import { BUILDER_LIMITS, Builder, PRODUCTION_URL, camelBuilderSkills, draftKey, type BuilderLimits } from "../api/builder.ts";
import { BUILDER_V2_RUNTIME, v2RuntimeUrl, type BuilderV2Tenant } from "./builder-v2.ts";
import type { PromptMode } from "../api/guides.ts";
import { CAMEL_BOTS_SKILL_PREFIX, syncCamelRunSkills } from "../api/skills.ts";
import { Drafts } from "../api/drafts.ts";
import { IssueReports, type Mailer, type IssueReportsConfig } from "../api/issue-reports.ts";
import { ContactEmails } from "../api/contact-email.ts";
import { HELP_TO_DEFAULT, Help } from "../api/help.ts";
import { publishAssets, serveWeb } from "./static.ts";
import { invitePreview } from "./invite-preview.ts";
import { publicTextPreview } from "./public-text-preview.ts";
import { recordCapObserved, setCapObservedSink } from "../storage/cap-observed.ts";
import { clip as clipError, flushDiscordRequests, flushLimitHits, opsEvent, registerOpsAnalyticsSink, routeOf } from "../ops/events.ts";
import { AnalyticsSink, CfAnalyticsClient, ClickHouseClient, ensureClickHouseSchema, registerClickHouseReader, safeClickHouseUrl, type CfAnalyticsConfig, type ClickHouseConfig } from "../analytics/index.ts";
import { oauthOperator, opsHandler } from "../ops/api.ts";
import { Bans } from "./bans.ts";
import { MigrationRepair } from "./migration-repair.ts";
import { AlarmRepair } from "./alarm-repair.ts";
import { SourceRepair } from "./source-repair.ts";
import type { BotFiles } from "../ops/bot-code.ts";
import { OPS_MCP_USERS, createOpsMcp } from "../ops/mcp.ts";
import { OpsReadTokens } from "../ops/read-tokens.ts";
import { OpsWatcher } from "../ops/watcher.ts";
import { refreshServers } from "../ops/servers.ts";
import { BotProfiler } from "../ops/profiler.ts";
import { PromptCategorizer, categoryGraph } from "../ops/prompt-categories.ts";
import { Healer } from "../ops/healer.ts";
import { HEAL_BUCKET, type HealMode } from "../ops/heal-verdict.ts";
import { OwnerNotices } from "../ops/owner-notices.ts";
import { templateUpdatesOrOff, autoUpdatesFromEnv, type TemplateUpdates } from "../templates/update.ts";
import { TemplateUpdatesSweep } from "../templates/update-sweep.ts";
import { MadeWithOff } from "./made-with-off.ts";
import { FirstUsers, tipsStopUrl } from "../api/first-users.ts";
import { FirstUserNotices, camelRunIdeas } from "../ops/first-user-notices.ts";
import { channelAs, postAsBot } from "../discord/post-as.ts";
import { Triage, type TriageWrites } from "../ops/triage.ts";
import { GITHUB_TOKEN_PATH, TRIAGE_BUCKET, TRIAGE_DAILY_USD, TRIAGE_PATH, triageKey } from "../ops/triage-agent.ts";
import { GitHubApp } from "../ops/triage-github.ts";
import { Roblox } from "./roblox.ts";
import { Erlc } from "./erlc.ts";
import { ERLC_OFF_RELEASE, ErlcFeed } from "./erlc-feed.ts";
import { RobloxLinks } from "./roblox-links.ts";
import { LINK_PATH, robloxLinkPages, type RobloxLinkPages } from "../api/roblox-link.ts";
import { webSigninClient } from "../api/discord-signin.ts";
import { limitHit } from "../ops/limit-hits.ts";

/** The routes that take file uploads (src/api/api.ts): a test channel's, and the camel-builder chat's. */
const PREVIEW_UPLOAD = /^\/api\/(bots\/[^/?]+\/preview|builder)\/files(\?|$)/;

export interface NodeConfig {
  builderV2Tenant?: BuilderV2Tenant;
  /** Multiplier in (0, 1] applied to end-user credit billing for Azure GPT text/agent runs (default: 1). */
  gptCostMultiplier?: number;
  /** The availability zone this node runs in, when it has one: the address Discord sees (src/discord/invalid-requests.ts). */
  az?: string;
  /** This node's name in the cluster (ownership, events). */
  node: string;
  /** Postgres: a URL, or a pool (tests pass one on their own schema). */
  database: string | pg.Pool;
  objects: ObjectStore;
  /** The HTTP server: Discord's interactions (POST /interactions) and internal requests (/internal/*). Port 0: any. */
  port: number;
  host?: string;
  /** Where other nodes reach this one's server; by default http://<host>:<port>, or the machine's name when bound to all interfaces. */
  internalUrl?: string;
  /** Shared by every node: internal requests carry it. */
  internalSecret: string;
  discord: {
    token: string;
    applicationId: string;
    publicKey: string;
    apiBase?: string;
    /**
     * The gateway shards this node runs: none (false), or all of them, or `shardIds` of `totalShards`; give each shard to
     * one node. `leased`: its share of every shard and of the own apps' connections, by lease with the other leased
     * nodes (src/discord/gateway-leases.ts).
     */
    gateway?: false | { totalShards?: number; shardIds?: number[]; leased?: boolean };
  };
  /** Where the edge looks bots up; by default the Postgres one, on `database`. */
  directory?: BotDirectory;
  camelRun: {
    url: string; apiKey: string; dailyUsd?: number; decideDailyUsd?: number; timeoutMs?: number; fetch?: typeof globalThis.fetch;
    builderV2Model?: string;
    managerV2Model?: string;
    /** Says what pictures show for a camel-builder model that can't see them (BUILDER_VISION_MODEL; Builder's default otherwise). */
    builderVisionModel?: string;
    /** What camel-builder and its workers are told (BUILDER_PROMPT): `full` by default. */
    builderPrompt?: PromptMode;
    /** camel-builder's web_search and web_fetch (BUILDER_WEB): on unless false. */
    builderWeb?: boolean;
    /** camel-builder's and its workers' use_template, and its prompt lines and guide (BUILDER_TEMPLATES): on unless false. */
    builderTemplates?: boolean;
    /** Sync and attach CamelRun v2 First-Class Skills (CAMELRUN_SKILLS): on unless false. */
    skills?: boolean;
    /**
     * The model every bot's AI uses (BOT_MODEL): ctx.ai and its agents, live and in previews. A bot can't choose one (its
     * `model` is ignored), and camel-builder isn't told which it is. Defaults to azure/gpt-6.1-terra.
     */
    botModel?: string;
    /** The model ctx.ai tries once more on when botModel fails a run for credit, rate or a 5xx (BOT_MODEL_FALLBACK); agents have none. */
    botModelFallback?: string;
    /** What each person may use of their camel-builder (BUILDER_LIMITS by default). */
    builderLimits?: Partial<BuilderLimits>;
    /**
     * Tests only: false starts the node without configuring camelRun's end-user credits, for a camelRun (or a fake) that
     * has none. Its calls still name their end user and bucket.
     */
    configureCredits?: false;
  };
  /**
   * The web app's API (/api, /auth, /builder/mcp, and /mcp with its OAuth server; src/api): sign-in with Discord, bots, the builder. Off without it.
   * Needs the Postgres directory.
   */
  web?: {
    /** Where browsers (and camelRun, for the builder's tools) reach the app: https://bots.camelai.com. */
    publicUrl: string;
    /** Other URLs it answers at (https://bots-next.camelai.com); the builder's tools accept tokens for them too. */
    publicAliases?: string[];
    journey?: { salesUrl: string; salesSecret: string; exportSecret?: string; internalUsers: string[] };
    clientSecret: string;
    /** Website OAuth only; shared bot installs keep their original credentials. */
    signin?: { clientId: string; clientSecret: string };
    sessionSecret: string;
    /** Keys the MCP OAuth server instead of sessionSecret (MCP_OAUTH_SECRET), so either can change alone. */
    oauthSecret?: string;
    scanLogin?: ScanLoginConfig;
    /** Discord's site, for the authorize page (tests use a fake). */
    oauthBase?: string;
    /** The built web app (`npm run build:web`), served at /: dist/web by default. */
    staticDir?: string;
    /** How long an MCP tool waits for camel-builder's turn (src/api/mcp.ts; 40 s): tests shorten it. */
    mcpTurnWaitMs?: number;
    /** Server-only HyperWrite Autocomplete configuration (AUTOCOMPLETE_API_KEY, AUTOCOMPLETE_WEBSITE_ORIGIN). */
    autocomplete?: AutocompleteConfig;
  };
  /**
   * Bring-your-own Discord apps (src/discord/apps.ts): bots under their owners' own Discord applications. Off without
   * it; needs `web` (the apps' interactions endpoint is under its public URL).
   */
  apps?: { vault: TokenVault };
  /**
   * camel-builder's bug reports and feedback (report_issue; src/api/issue-reports.ts), with the web API: stored, and
   * emailed `to` (comma separated) `from` through `mailer` when all three are set. `release`: what this node runs.
   */
  issueReports?: Omit<IssueReportsConfig, "db" | "node">;
  /**
   * Get help (src/api/help.ts), with the web API: requests are stored, and emailed `to` the team (HELP_TO;
   * support@camelai.com by default) through issueReports' mailer and sender, as are the codes that confirm an email a
   * person adds (src/api/contact-email.ts). `retryMs`: the wait after each failed email, the last repeating; `intervalMs`:
   * how often the node looks for unsent ones (and as it starts), whichever node stored them.
   */
  help?: { to?: string; retryMs?: number[]; intervalMs?: number };
  /**
   * The apps' gateway connections: `run` says whether this node holds them (by default, when it holds the shared app's
   * shard 0, or when leased); the rest is how they reconcile and reconnect (tests use short intervals).
   */
  appGateways?: { run?: boolean; intervalMs?: number; retryMs?: number; checkMs?: number; identifyIntervalMs?: number; reconnectBaseMs?: number };
  /** Leased gateways (discord.gateway.leased): how often leases are planned (2 s), and GatewayLeases' options. */
  gatewayLeases?: { tickMs?: number; orphanMs?: number; maxMoves?: number };
  /**
   * Operations (src/ops; docs/operations/observability.md): the operator API at /ops/ when `token` is set (OPS_TOKEN),
   * and the watcher, which emails `alertTo` (support@camelai.com by default) through issueReports' mailer and sender.
   * `watch: false` turns the watcher off (tests run it by hand). With `web`, the team's operations MCP endpoint at
   * /ops/mcp (src/ops/mcp.ts), for the Discord user ids `mcpUsers` (OPS_MCP_USERS; Miguel, Illiana and lettucee by default).
   * `mcpCodeUsers` (OPS_MCP_CODE_USERS) separately allows credit-code creation: Miguel only by default, [] disables it.
   * `mcpSupportUsers` (OPS_MCP_SUPPORT_USERS) allows support replies and verified purchase repair: off by default.
   * `adminToken` (OPS_ADMIN_TOKEN) serves the separate write-capable MCP endpoint at /ops/admin/mcp.
   * `readTokens` (OPS_READ_TOKEN) open GET /api/ops/:tool, and only that, to a bearer, `readTokensPerMinute` (60) a minute
   * each (src/ops/read-tokens.ts). `token` only reads: writes need `operator`, a team operator's ops OAuth sign-in,
   * which defaults to the OAuth server's (src/ops/api.ts `oauthOperator`; tests give their own).
   */
  ops?: { token?: string; operator?: (authorization: string | null) => Promise<string | null>; adminToken?: string; alertTo?: string; watch?: boolean; intervalMs?: number; camelRunCapUsd?: number; mcpUsers?: string[]; mcpCodeUsers?: string[]; mcpSupportUsers?: string[]; readTokens?: string[]; readTokensPerMinute?: number };
  /**
   * The post-deploy smoke (src/ops/smoke.ts): once per `release` (the image's tag and task definition revision; the
   * tag without one), `delayMs` (10 s) after the first node
   * of it starts, one real agent turn and ctx.ai call of the team's bot `bot` (SMOKE_BOT) on camelRun. Its result is at
   * /healthz/smoke. Off without it, or without a release.
   */
  smoke?: { bot: string; delayMs?: number; release?: string };
  /**
   * What published bots do, for the team's dashboard (src/ops/profiler.ts): every 15 minutes on the node holding
   * `ops:profiler`, a model run per changed live bot on the node's camelRun key, under `monthlyUsd` (PROFILER_MONTHLY_USD,
   * $20). Off without it, so tests never run it; main.ts sets it unless PROFILER=off. `model`: PROFILER_MODEL, used
   * first when listed; then `camelRun.botModel` when it is GPT-6 Luna, then Azure's, OpenAI's and OpenRouter's.
   */
  profiler?: { model?: string; monthlyUsd?: number; intervalMs?: number };
  /**
   * The category graph of what people ask for (src/ops/prompt-categories.ts): every 15 minutes on the node holding
   * `ops:categories`, the create-flow ideas not categorized yet, asked about by the decision model in batches, on the
   * node's camelRun key under `monthlyUsd` (PROMPT_CATEGORIES_MONTHLY_USD, $5). Off without it, so tests never run it;
   * main.ts sets it unless PROMPT_CATEGORIES=off.
   */
  promptCategories?: { monthlyUsd?: number; intervalMs?: number };
  /**
   * Self-healing (src/ops/healer.ts; docs/operations/self-heal.md), with the web API: HEAL_MODE `shadow` attempts and
   * verifies fixes (by each bot's heal worker) on the watcher's rounds, records them, and never releases; `off` (the
   * default, and without this) attempts nothing.
   */
  heal?: { mode: HealMode };
  /**
   * Telling owners their own app's bot went offline (src/ops/owner-notices.ts), with own apps: DMs from the shared app,
   * and email through issueReports' mailer and sender. Nothing is sent unless `send` (true unless OWNER_NOTICES=off); `watch:
   * false` turns its rounds off (tests run them by hand).
   */
  ownerNotices?: { send?: boolean; tips?: boolean; winBack?: boolean; watch?: boolean; intervalMs?: number };
  /** Live template fixes. Off unless TEMPLATE_AUTO_UPDATES=on. Settings are read each pass. */
  templateUpdates?: { enabled?: boolean; batch?: number; intervalMs?: number };
  /** The first-user notice's idea (tests); by default one small run on the bots' model (camelRunIdeas). */
  firstUserIdea?: (bot: import("../ops/first-user-notices.ts").IdeaBot) => Promise<string | null>;
  /**
   * The About me line test (src/discord/bio-test.ts): 1 in 5 of Camel's app's servers show "Made with camelAI. Try
   * /camel create" on their bots' looks. Off unless true, so tests never split; main.ts sets it unless BIO_TEST=off.
   */
  bioTest?: boolean;
  /**
   * The shared app's gateway asks for the Presence intent (when its flags say Discord granted it), so its bots with
   * `presence` read members' presences and hear them change (src/discord/presences.ts). Off unless true
   * (SHARED_PRESENCE=on): asking without Discord's grant would close the gateway (4014).
   */
  sharedPresence?: boolean;
  /**
   * The alert-triage agent's tool server at /ops/triage/mcp (src/ops/triage.ts; docs/operations/triage-agent.md), with
   * `web`: off without it, and then the route is a 404. `github`: the camel-triage GitHub App's credentials and the one
   * repository it files issues in. `writes` is dry-run unless set (TRIAGE_WRITES): nothing reaches GitHub. `digest`:
   * true emails the day's digest to the watcher's address (through issueReports' mailer and sender), else it is
   * recorded only. `spend: false` leaves the agent's daily spend limit to tests.
   */
  triage?: {
    github: { appId: string; installationId: string; privateKey: string; repo: string; apiBase?: string; fetch?: typeof globalThis.fetch };
    writes?: TriageWrites; digest?: boolean; spend?: boolean; limits?: ConstructorParameters<typeof Triage>[0]["limits"];
  };
  /**
   * Bots listening in voice channels (VOICE=on; src/app/voice.ts): ctx.voice, the gateway's part of each call, and
   * camelRun's `voice.*` webhooks at /webhooks/camelrun, signed with `webhookSecret` (CAMELRUN_WEBHOOK_SECRET). Off
   * without it: ctx.voice says listening isn't available, and the webhook route is a 404.
   */
  voice?: { webhookSecret: string; joinTimeoutMs?: number; elevenlabsEnabled?: boolean };
  /**
   * Twitch for bots (src/app/twitch.ts; TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, TWITCH_EVENTSUB_SECRET): ctx.twitch,
   * and the manifest's `twitch` through EventSub webhooks at /webhooks/twitch (needs `web`, for its public URL). Off
   * without it: ctx.twitch says so, a release with `twitch` is refused, and the webhook route is a 404.
   */
  twitch?: { clientId: string; clientSecret: string; eventsubSecret: string; apiBase?: string; authBase?: string; fetch?: typeof globalThis.fetch; intervalMs?: number };
  /** The moderation breaker's limits (src/discord/breaker.ts; MODERATION_BREAKER_*): its defaults without it. */
  moderationBreaker?: BreakerLimits;
  /** Template-page onboarding rollout. */
  publicLinks?: "on" | "off";
  templateStarts?: TemplateStartsMode;
  tierGates?: TierRolloutMode;
  tierCapacity?: TierRolloutMode;
  /** Referral rollout and the program-wide UTC monthly budget. */
  referrals?: { mode: ReferralMode; monthlyUsd: number };
  rewards?: RewardsSettings;
  creators?: { mode: CreatorsMode };
  /**
   * Paid credits (docs/paid-credits.md), when CREDIT_SKUS names the SKUs: camelRun gets their markup and limits
   * (src/app/credits.ts), the gateway's purchase events are written down, every node runs the purchases round on its
   * lease (src/app/purchases.ts), and the node has a PaidCredits (`paidCredits`). Off without it: nothing changes.
   * `watch: false` turns the rounds off (tests run them by hand).
   */
  paid?: { skus: CreditSkus; watch?: boolean; tickMs?: number; reconcileMs?: number };
  outbound?: OutboundPolicy;
  /**
   * ctx.roblox and camel's Roblox link page (src/app/roblox.ts, src/api/roblox-link.ts), on with `web`. `oauth`: camel's
   * Roblox OAuth app (ROBLOX_CLIENT_ID, ROBLOX_CLIENT_SECRET): without it the page links by a profile code only. The
   * bases point Roblox's hosts at fakes (tests).
   */
  roblox?: { oauth?: { clientId: string; clientSecret: string }; apiBase?: string; oauthBase?: string };
  /**
   * ER:LC's API for ctx.roblox.erlc and its log feed (src/app/erlc.ts, erlc-feed.ts). `apiKey`: camel's PRC application
   * key (ERLC_API_KEY), which the feed needs (PRC refuses one address reading many servers without it). `base`: tests.
   */
  erlc?: { apiKey?: string; base?: string };
  ownershipTtlMs?: number;
  /** How often each node renews and takes over agent turns (src/app/turns.ts). */
  turnsTickMs?: number;
  /** How long a DM to camel-builder waits for the person's next one (src/app/builder-dm.ts; 0: at once), and at most. */
  builderDmGather?: { ms: number; maxMs?: number };
  /** How often previews' due alarms are looked for (5 s). */
  previewAlarmsTickMs?: number;
  /** How often shared bots' open briefs are looked at, for those no node follows (30 s; src/api/bot-managers.ts). */
  managerSweepMs?: number;
  schedulerTickMs?: number;
  /** Whether to apply deterministic cron stagger via event_inbox.due_at (default true; disable in fast tests). */
  schedulerJitter?: boolean;
  /** How often due servers' bot profiles are applied (5 s). */
  serverProfilesTickMs?: number;
  /** How often the inbox looks for events to retry (1 s). */
  inboxTickMs?: number;
  /** Bot code executor (`WorkerdExec` in production; defaults to `LocalWorkerdExec`). */
  pool?: CodeExecutor;
  /** Optional `WorkerdClient` for `WorkerdBotStore` (defaults to the client of `pool`). */
  workerdClient?: WorkerdClient;
  /** Optional ClickHouse configuration for Phase 1A analytics dual-writes (enabled when CLICKHOUSE_URL is set). */
  clickhouse?: ClickHouseConfig;
  /** Optional Phase 1B flag enabling ClickHouse OLAP read cutover (CLICKHOUSE_READS=true; default false). */
  clickhouseReads?: boolean;
  /** Optional Cloudflare Workers Analytics Engine config (dual-write with ClickHouse or standalone replacement). */
  cfAnalytics?: CfAnalyticsConfig;
  /** Optional flag enabling Cloudflare Workers Analytics Engine OLAP read cutover (CF_ANALYTICS_READS=true). */
  cfAnalyticsReads?: boolean;
  /** Optional Phase 1B bounded Postgres bot_events retention window in days (PG_BOT_EVENTS_RETENTION_DAYS >= 7; default unset). */
  pgBotEventsRetentionDays?: number;
  /** Optional pre-constructed AnalyticsSink (tests). */
  analytics?: AnalyticsSink;
}

export interface BotsNode {
  /** Which server each bot's test channel copies (src/app/server-copy.ts), for previews, camel-builder and the API. */
  readonly copies: ServerCopies;
  readonly node: string;
  readonly url: string;
  readonly db: pg.Pool;
  readonly credits: EndUserCredits;
  readonly directory: BotDirectory;
  readonly dispatcher: Dispatcher;
  readonly versions: Versions;
  readonly scheduler: Scheduler;
  /** Bots' camelRun agents, and the turns this node watches. */
  readonly agents: BotAgents;
  readonly turns: Turns;
  /** The ops watcher (src/ops/watcher.ts): started unless `ops.watch` is false. */
  readonly watcher: OpsWatcher;
  /** Owners told their own app's bot went offline, with own apps. */
  readonly ownerNotices?: OwnerNotices;
  readonly templateUpdates?: TemplateUpdates;
  /** camel-builder's bug reports and feedback, with the web API. */
  readonly reports?: IssueReports;
  /** Get help's requests, with the web API. */
  readonly help?: Help;
  /** camel-builder in Discord DMs, with the web API. */
  readonly builderDm?: BuilderDm;
  /** What happens in people's DMs with the shared app, counted by day (src/discord/dm-counts.ts). */
  readonly dms: DmCounts;
  /** Who people talk to in their DMs with the shared app, the bots' buttons there and the switch box (src/discord/dm-chat.ts). */
  readonly dmChat: DmChat;
  /** camelBot's "Who's this for?" in those DMs (src/discord/dm-asks.ts), with camel-builder in DMs. */
  readonly asks?: DmAsks;
  /** Bots' per-server profiles on the shared app, with the Postgres directory. */
  readonly serverProfiles?: ServerProfiles;
  /** Settled once camelRun's end-user credits are configured (in the background: startCredits). */
  readonly creditsConfigured?: Promise<void>;
  /** Paid credits, with CREDIT_SKUS (`paid`): the wallet and spends the app asks for. */
  readonly paidCredits?: PaidCredits;
  /** The same, as the purchases round that grants them (tests run it by hand). */
  readonly purchases?: Purchases;
  readonly referrals: Referrals;
  readonly rewards: Rewards;
  readonly creators: Creators;
  /** Optional ClickHouse analytics dual-write sink (enabled when CLICKHOUSE_URL is configured). */
  readonly analytics?: AnalyticsSink;
  /** Release a stored version (or roll back to one): point the bot at it, sync its schedules, then its manifest and commands. */
  release(bot: string, version: number): Promise<void>;
  /** Stop taking work, finish what runs, snapshot and release every bot, and leave the cluster. */
  drain(): Promise<void>;
  /** As if the process died: stop everything at once, releasing nothing (tests of takeover). */
  crash(): Promise<void>;
}

const SENT_RETENTION_MS = 30 * 24 * 3600_000;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** One camel-bots node: the shared control plane that runs in a Node process or Worker. */
export async function createNode(config: NodeConfig): Promise<BotsNode> {
  // A boot that fails part way stops what it started (its server and Discord connections keep a process alive), so a
  // process that boots several nodes, as a test file does, can still end.
  const started: Array<() => void> = [];
  try {
    return await bootNode(config, started);
  } catch (error) {
    for (const stop of started.reverse()) { try { stop(); } catch {} }
    throw error;
  }
}

async function bootNode(config: NodeConfig, started: Array<() => void>): Promise<BotsNode> {
  const bootStarted = Date.now();
  const bootPhase = (phase: string) => console.log(JSON.stringify({ type: "boot_phase", node: config.node, phase, ms: Date.now() - bootStarted }));
  const ownsPool = typeof config.database === "string";
  const db = typeof config.database === "string" ? createPool(config.database) : config.database;
  const migrated = await migrate(db);
  bootPhase("migrated");
  registerVersionBlobStore(db, config.objects);
  started.push(() => registerVersionBlobStore(db, null));
  // Optional ClickHouse & Cloudflare Workers Analytics Engine dual-write/standalone sink.
  let chClient: ClickHouseClient | undefined;
  let cfClient: CfAnalyticsClient | undefined;
  let analytics: AnalyticsSink | undefined = config.analytics;
  if (config.clickhouse) {
    chClient = new ClickHouseClient(config.clickhouse);
    console.log(JSON.stringify({
      type: "clickhouse_configured",
      url: safeClickHouseUrl(chClient.url),
      database: chClient.database,
      readsEnabled: config.clickhouseReads === true,
      pgBotEventsRetentionDays: config.pgBotEventsRetentionDays ?? null,
    }));
    void ensureClickHouseSchema(chClient).catch(error => {
      console.error(JSON.stringify({ type: "clickhouse_schema_init_failed", error: error instanceof Error ? error.message : String(error) }));
    });
  }
  if (config.cfAnalytics) {
    cfClient = new CfAnalyticsClient(config.cfAnalytics);
    console.log(JSON.stringify({
      type: "cf_analytics_configured",
      ingestUrl: cfClient.ingestUrl ?? null,
      dataset: cfClient.dataset,
      canWrite: cfClient.canWrite,
      canRead: cfClient.canRead,
      readsEnabled: config.cfAnalyticsReads === true,
    }));
  }
  setCapObservedSink((bot, o) => {
    void recordCapObserved(db, bot, { ...o, level: o.level ?? "limit" });
  });
  started.push(() => setCapObservedSink(null));
  const ownsAnalytics = !config.analytics && Boolean(chClient || cfClient?.canWrite);
  if (!analytics && (chClient || cfClient?.canWrite)) {
    analytics = new AnalyticsSink({
      ...(chClient ? { client: chClient } : {}),
      ...(cfClient?.canWrite ? { cfClient } : {}),
    });
  }
  if (chClient || cfClient) {
    registerClickHouseReader(db, {
      ...(chClient ? { client: chClient } : {}),
      readsEnabled: config.clickhouseReads === true,
      ...(cfClient ? { cfClient } : {}),
      cfReadsEnabled: config.cfAnalyticsReads === true,
      ...(config.pgBotEventsRetentionDays !== undefined ? { pgBotEventsRetentionDays: config.pgBotEventsRetentionDays } : {}),
    });
    started.push(() => registerClickHouseReader(db, null));
  }
  if (analytics) {
    const sink = analytics;
    registerOpsAnalyticsSink(db, sink);
    started.push(() => {
      registerOpsAnalyticsSink(db, null);
      if (ownsAnalytics) sink.stop();
    });
  }
  // The one-off alarm repair says what it put back, on the node that ran it. Its log failing stops nothing.
  await reportAlarmRepair(db, migrated).catch(error => console.error(JSON.stringify({ type: "alarm_repair_report_failed", error: (error as Error).message })));
  const ownership = new Ownership(db, { node: config.node, ttlMs: config.ownershipTtlMs });
  await ownership.start();
  started.push(() => ownership.stop());
  bootPhase("ownership_started");
  const basePool = config.pool ?? new LocalWorkerdExec();
  const openGuests = new Set<import("../runtime/codemode.ts").Guest>();
  const wrapExecutor = (exec: CodeExecutor): CodeExecutor & { scoped?: (options: import("../runtime/index.ts").WorkerdScopeOptions) => CodeExecutor; client?: () => Promise<WorkerdClient>; close?: () => void } => {
    const base = exec as CodeExecutor & { scoped?: (options: import("../runtime/index.ts").WorkerdScopeOptions) => CodeExecutor; client?: () => Promise<WorkerdClient>; close?: () => void };
    return {
      open() {
        const guest = base.open();
        openGuests.add(guest);
        const origEnd = guest.end.bind(guest);
        const origListen = guest.listen.bind(guest);
        guest.end = () => { openGuests.delete(guest); origEnd(); };
        guest.listen = (onMessage, onClose) => origListen(onMessage, reason => { openGuests.delete(guest); onClose(reason); });
        return guest;
      },
      ...(typeof base.scoped === "function" ? { scoped: (opts: import("../runtime/index.ts").WorkerdScopeOptions) => wrapExecutor(base.scoped!(opts)) } : {}),
      ...(typeof base.client === "function" ? { client: () => base.client!() } : {}),
      ...(typeof base.close === "function" ? { close: () => base.close!() } : {}),
    };
  };
  const pool = wrapExecutor(basePool);
  const poolWithClient = basePool as CodeExecutor & { client?: () => Promise<WorkerdClient> };
  const workerdClientSource = config.workerdClient
    ?? (typeof poolWithClient.client === "function"
      ? () => poolWithClient.client!()
      : () => workerdExec().client());
  const workerdStore = new WorkerdBotStore({ db, client: workerdClientSource });
  const store: BotStoreLike = workerdStore;
  const directory = config.directory ?? new PgBotDirectory(db, async (bot, guild) => { await voice?.leave(bot, guild); });
  // Bots hearing bots (src/discord/hear-bots.ts): the node's breaker, whose trips go in the bots' logs (event 0), which
  // camel-builder's logs tool reads, and in the node's.
  const botMessages: BotMessageOptions = {
    camelUsers: [config.discord.applicationId],
    breaker: new BotChatBreaker({
      tripped: note => {
        console.log(JSON.stringify({ type: "bot_chat_breaker", scope: note.scope, channel: note.channel, author: note.author, bots: note.bots, until: new Date(note.until).toISOString() }));
        for (const bot of note.bots) limitHit(`bot_chat_${note.scope}`, bot, null);
        void db.query<{ id: string | number; bot: string; at: Date }>("insert into bot_logs (bot, event_id, level, message, at) select bot, 0, 'warn', $2, now() from unnest($1::text[]) as bot returning id, bot, at", [note.bots, note.message])
          .then(result => {
            if (analytics && result?.rows?.length) {
              analytics.recordBotLogs(result.rows.map(row => ({ id: row.id, bot: row.bot, event_id: 0, level: "warn", message: note.message, at: row.at ?? new Date() })));
            }
          })
          .catch(error => console.error(JSON.stringify({ type: "bot_chat_breaker_log_failed", error: (error as Error).message })));
      },
    }),
  };
  // Every node sends with the shared app's token, and Discord's 50 a second is the token's. Every 5 s each node publishes
  // its own rate (app_nodes.rest_per_second) and reads the other live nodes': it may send what they leave, less some
  // headroom, and never less than an even split among the nodes sending (globalAllowance). A node that doesn't say (one
  // from before this, or silent for 15 s) is taken to use an even split of all the live nodes. Until the first read,
  // half. A node that can't read keeps what it last read.
  let restPeers: number[] = [Number.POSITIVE_INFINITY];
  let restSent = 0;
  let restAt = Date.now();
  const publishRest = () => {
    const now = Date.now();
    const rate = ((rest.globalSent - restSent) * 1000) / Math.max(1, now - restAt);
    restSent = rest.globalSent;
    restAt = now;
    void shareRestRate(db, config.node, rate, DISCORD_GLOBAL_PER_SECOND)
      .then(peers => { restPeers = peers; })
      .catch(error => console.error(JSON.stringify({ type: "rest_rates_failed", error: (error as Error).message })));
  };
  const { mailer, from } = config.issueReports ?? {};
  const alertTo = (config.ops?.alertTo ?? "support@camelai.com").split(",").map(address => address.trim()).filter(Boolean);
  const alertMail = mailer && from && alertTo.length ? { mailer, from, to: alertTo } : undefined;
  configureDmStops(db, [config.discord.applicationId, ...(config.web?.signin ? [config.web.signin.clientId] : [])], alertMail);
  const rest = new DiscordRest({
    dmStops: new AppDmStops(db, "camel"),
    token: config.discord.token, globalPerSecond: DISCORD_GLOBAL_PER_SECOND, globalAllowance: () => globalAllowance(DISCORD_GLOBAL_PER_SECOND, restPeers),
    ...(config.discord.apiBase ? { baseUrl: config.discord.apiBase } : {}),
  });
  publishRest();
  const nodesTimer = setInterval(publishRest, 5_000);
  nodesTimer.unref?.();
  const registrar = new CommandRegistrar({ rest, applicationId: config.discord.applicationId, directory });
  // Paid credits (docs/paid-credits.md; src/app/credit-skus.ts), only when CREDIT_SKUS is set. Off, every bot keeps its
  // "Made with camelAI" line and nothing below changes.
  const paidOn = config.paid !== undefined;
  if (config.apps && !config.web) throw new Error("Bring-your-own Discord apps need the web API (its public URL)");
  const tierGates = new TierGates({
    db, mode: config.tierGates ?? "off",
    get paidCredits() { return paidCredits; },
  });
  const apps = config.apps && config.web
    ? new DiscordApps({ db, tierGates, vault: config.apps.vault, publicUrl: config.web.publicUrl, sharedApplicationId: config.discord.applicationId, ...(config.discord.apiBase ? { apiBase: config.discord.apiBase } : {}), ...(paidOn ? { madeWithOff: true } : {}) })
    : undefined;
  // People's authorizations of bots' own apps (ctx.discord.authorizeLink, addToServer): their state is signed as the
  // web's install links are, and Discord's screen comes back to the same install callback.
  const authorizations = apps && config.web && config.apps
    ? new BotAuthorizations({
      db, vault: config.apps.vault, apps, sign: value => sealWith(config.web!.sessionSecret, value),
      redirectUri: new URL("/auth/install/callback", config.web.publicUrl).toString(), ...(config.discord.apiBase ? { apiBase: config.discord.apiBase } : {}),
    })
    : undefined;
  const admin = { directory, registrar, ...(apps ? { apps } : {}) };
  const serverCommandWorker = directory instanceof PgBotDirectory ? new ServerCommandWorker(db, async (app, guild) => {
    if (!app) {
      const result = await registrar.syncPageCommands(guild);
      if (result.errors.length) console.error(JSON.stringify({ type: "server_commands_sync_errors", guild, errors: result.errors }));
      return;
    }
    if (!apps) throw new Error("This app isn't available. Try again after connecting it.");
    const { rest } = await apps.client(app);
    await syncOwnGuildCommands(rest, app, guild, directory);
  }) : undefined;
  // Per-server profiles of bots on the shared app (src/discord/server-profiles.ts): every node applies due servers.
  const serverProfiles = directory instanceof PgBotDirectory
    ? new ServerProfiles({ db, rest, appId: config.discord.applicationId, bioTest: config.bioTest === true, ...(config.serverProfilesTickMs ? { tickMs: config.serverProfilesTickMs } : {}), ...(paidOn ? { madeWithOff: true } : {}) })
    : undefined;
  // Fed by this node's gateway shards; a channel it has not seen is looked up over REST.
  const threads = new ThreadMap({ rest });
  botMessages.roles = new BotRoles({ rest });
  // Shared-app bots' webhook personas in servers with other camel bots (src/discord/personas.ts): they need the token
  // vault (for the webhooks' tokens) and the public URL (Discord fetches bots' pictures from it).
  // Bots' secrets (ctx.secrets), sealed by the apps' vault: without one, there are none.
  const secrets = config.apps ? new BotSecrets({ db, vault: config.apps.vault }) : undefined;
  const personas = directory instanceof PgBotDirectory && config.apps && config.web
    ? new Personas({ db, rest, applicationId: config.discord.applicationId, vault: config.apps.vault, publicUrl: config.web.publicUrl, threads })
    : undefined;
  const versions = new Versions(db, { objects: config.objects, s3Only: process.env.BOT_VERSIONS_S3_ONLY === "true" });
  const schedules = new Schedules(db, { tierGates });
  const publicUrl = config.web?.publicUrl ?? PRODUCTION_URL;
  const webhooks = new Webhooks(db, publicUrl);
  const feeds = new Feeds(db);
  const dailyUsd = config.camelRun.dailyUsd ?? FREE_TIER.botDailyUsd;
  const v2Tenant: BuilderV2Tenant = config.builderV2Tenant ?? {
    tenantId: "test",
    apiKey: config.camelRun.apiKey,
    url: `${config.camelRun.url.replace(/\/+$/, "").replace(/\/v2$/, "")}/v2`,
  };
  const camelRunConfig = {
    url: config.camelRun.url,
    apiKey: config.camelRun.apiKey,
    ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}),
    v2: v2Tenant,
  };
  // Idempotently sync camel-bots/* First-Class Skills to CamelRun v2 in the background (non-fatal on startup).
  if (config.builderV2Tenant && config.camelRun.skills !== false) {
    const skillsClient = new CamelRun(camelRunConfig);
    const skillsCatalog = camelBuilderSkills({ templates: config.camelRun.builderTemplates !== false, paid: paidOn });
    void syncCamelRunSkills(skillsClient, {
      prefix: CAMEL_BOTS_SKILL_PREFIX,
      skills: skillsCatalog,
      nonFatal: true,
    }).catch(error => console.error(JSON.stringify({ type: "camelrun_skills_sync_failed", error: (error as Error).message })));
  }
  let turns: Turns | undefined;
  const previewDailyUsd = config.camelRun.builderLimits?.dailyUsd ?? BUILDER_LIMITS.dailyUsd;
  // End-user credits keep every daily budget (src/app/credits.ts), configured in the background (startCredits).
  const credits: EndUserCredits = new EndUserCredits({ db, camelRun: camelRunConfig, builderDailyUsd: previewDailyUsd, botDailyUsd: dailyUsd, decideDailyUsd: config.camelRun.decideDailyUsd ?? 0.25, triageDailyUsd: TRIAGE_DAILY_USD, paid: config.paid !== undefined, creatorCovered: user => creators.covered(user), team: config.ops?.mcpUsers ?? OPS_MCP_USERS, ...(config.gptCostMultiplier !== undefined ? { gptCostMultiplier: config.gptCostMultiplier } : {}) });
  credits.useV2Runtime(v2RuntimeUrl(v2Tenant), v2Tenant.apiKey, config.camelRun.fetch);
  const referrals = new Referrals({ db, credits, ownership, mode: config.referrals?.mode ?? "off",
    monthlyUsd: config.referrals?.monthlyUsd ?? DEFAULT_REFERRALS.monthlyUsd, team: config.ops?.mcpUsers ?? OPS_MCP_USERS,
    ...(config.web ? { notices: { publicUrl: config.web.publicUrl, dm: (user, text, kind = "referral") => ownerNoticeDm(rest, user, text, undefined, undefined, kind) } } : {}) });
  const rewards = new Rewards({ db, credits, ownership, ...(config.rewards ?? DEFAULT_REWARDS), team: config.ops?.mcpUsers ?? OPS_MCP_USERS,
    ...(config.web ? { notices: { publicUrl: config.web.publicUrl, dm: (user, text, kind = "reward") => ownerNoticeDm(rest, user, text, undefined, undefined, kind) } } : {}) });
  const creators = new Creators({ db, credits, ownership, mode: config.creators?.mode ?? DEFAULT_CREATORS_MODE, team: config.ops?.mcpUsers ?? OPS_MCP_USERS,
    role: { rest, guild: CREATOR_ROLE.guild, name: CREATOR_ROLE.name },
    ...(config.web ? { notices: { publicUrl: config.web.publicUrl, dm: (user, text, kind = "creator") => ownerNoticeDm(rest, user, text, undefined, undefined, kind) } } : {}),
    onApplied: async application => {
      const { mailer, from } = config.issueReports ?? {};
      const to = (config.help?.to ?? HELP_TO_DEFAULT).split(",").map(value => value.trim()).filter(Boolean);
      if (!mailer || !from || !to.length || !config.web) return;
      await mailer.send({ from: `camel bots <${from}>`, to, ...creatorApplicationEmail(application, config.web.publicUrl) }, AbortSignal.timeout(15_000));
    },
    onVideo: async video => {
      const { mailer, from } = config.issueReports ?? {};
      const to = (config.help?.to ?? HELP_TO_DEFAULT).split(",").map(value => value.trim()).filter(Boolean);
      if (!mailer || !from || !to.length || !config.web) return;
      await mailer.send({ from: `camel bots <${from}>`, to, ...creatorVideoEmail({ ...video, id: video.creator }, config.web.publicUrl) }, AbortSignal.timeout(15_000));
    },
  });
  const freeTier = new FreeTierAllowances(credits, ownership);
  const creditsSetup = config.camelRun.configureCredits !== false ? startCredits(credits, config.web?.publicUrl, db, config.node) : undefined;
  // Paid credits (CREDIT_SKUS): purchases into credit, on whichever node holds their lease (src/app/purchases.ts).
  // `paidCredits` is what other parts are given: absent, nothing offers, grants or charges credits.
  const purchases = config.paid ? new Purchases({
    db, ownership, rest, credits, skus: config.paid.skus, applicationId: config.discord.applicationId, node: config.node,
    ...(config.paid.tickMs ? { tickMs: config.paid.tickMs } : {}), ...(config.paid.reconcileMs ? { reconcileMs: config.paid.reconcileMs } : {}),
  }) : undefined;
  const paidCredits: PaidCredits | undefined = purchases;
  // No "Made with camelAI" line for people who pay (src/app/made-with-off.ts): renewals on its own lease, and a plan's
  // start or end seen at once (Purchases' onPlan).
  const madeWithOff = paidCredits ? new MadeWithOff({ db, paidCredits, ownership, ...(apps ? { apps } : {}) }) : undefined;
  if (purchases && madeWithOff) purchases.onPlan = owner => { void madeWithOff.refreshOwner(owner).catch(() => undefined); };
  const aiStats = new AiCallStats();
  // The MCP OAuth server's steps by hour (src/api/oauth-counts.ts), written when the hour turns (the minute tick below).
  const oauthCounts = new OAuthCounts({ db, node: config.node });
  const ai = new CamelRunAi({ db, url: config.camelRun.url, apiKey: config.camelRun.apiKey, dailyUsd, stats: aiStats, credits,
    nativeTextApiKey: v2Tenant.apiKey, v2Tenant,
    ...(config.camelRun.botModel ? { model: config.camelRun.botModel } : {}), ...(config.camelRun.botModelFallback ? { fallbackModel: config.camelRun.botModelFallback } : {}), ...(config.camelRun.timeoutMs ? { timeoutMs: config.camelRun.timeoutMs } : {}), ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}) });
  // The test channels' runs: one per process, so a write here wakes this node's readers at once.
  const runs = new PreviewRuns(db);
  // Page pictures are read on every node that posts, including nodes without the web API.
  let pictureWorker: PictureWorker | undefined;
  let pictureCleanup: PictureCleanup | undefined;
  const pictureBucket = process.env.PAGES_PICTURE_BUCKET;
  let pagePictures: PagePictures | undefined;
  let imageAssets: BotImageAssets | undefined;
  if (pictureBucket) {
    // Any S3-compatible store (Cloudflare R2, MinIO, ...): PAGES_PICTURE_ENDPOINT, else OBJECT_STORE_ENDPOINT.
    const pictureEndpoint = process.env.PAGES_PICTURE_ENDPOINT?.trim() || process.env.OBJECT_STORE_ENDPOINT?.trim();
    if (!pictureEndpoint) throw new Error("PAGES_PICTURE_BUCKET needs PAGES_PICTURE_ENDPOINT or OBJECT_STORE_ENDPOINT (an S3-compatible endpoint)");
    const picturePrefix = process.env.PAGES_PICTURE_PREFIX ?? "";
    const objects = new S3ObjectStore({
      bucket: pictureBucket,
      prefix: picturePrefix,
      endpoint: pictureEndpoint,
      region: process.env.PAGES_PICTURE_REGION?.trim() || process.env.OBJECT_STORE_REGION?.trim() || "auto",
      forcePathStyle: true,
      accessKeyId: process.env.PAGES_PICTURE_ACCESS_KEY_ID?.trim() || process.env.OBJECT_STORE_ACCESS_KEY_ID?.trim() || "",
      secretAccessKey: process.env.PAGES_PICTURE_SECRET_ACCESS_KEY?.trim() || process.env.OBJECT_STORE_SECRET_ACCESS_KEY?.trim() || "",
    });
    pictureWorker = new PictureWorker();
    const worker = pictureWorker;
    started.push(() => { void worker.close(); });
    pagePictures = new PagePictures({ db, objects, host: await objects.host(), camelRun: new CamelRun(camelRunConfig),
      sign: (key, type, seconds) => objects.signedGet(key, type, seconds), redraw: bytes => worker.redraw(bytes) });
    imageAssets = new BotImageAssets({ db, objects, redraw: bytes => worker.redrawAsset(bytes), camelRun: new CamelRun(camelRunConfig) });
    pictureCleanup = new PictureCleanup(pagePictures, ownership);
    pictureCleanup.start();
    const cleanup = pictureCleanup;
    started.push(() => cleanup.stop());
  }
  // Test-channel files are served with the web app.
  const previewFiles = config.web ? new PreviewFiles({ db, objects: config.objects, publicUrl: config.web.publicUrl, secret: config.web.sessionSecret }) : undefined;
  // Who is signed in, for a preview file asked for without a working signed link (the web API's sessions).
  let signedInUser: ((request: Request) => Promise<string | null>) | undefined;
  let webAuth: Auth | undefined;
  // A preview's ended agent turn goes to the previewed code's agent handler, which the web API's Bots runs.
  let previewDeliver: ((event: AgentEvent, preview: PreviewTurn, costUsd: number) => Promise<Dispatched>) | undefined;
  let fireAlarms: (() => Promise<void>) | undefined;
  /** Shared bots' briefs a lost node was following (BotManagers.sweep), when the builder is on. */
  let sweepManagers: (() => Promise<void>) | undefined;
  const agents = new BotAgents({
    db, camelRun: camelRunConfig, versions, node: config.node, dailyUsd, transcribe: (bot, audio) => ai.transcribe(bot, audio), credits,
    runs, previewDailyUsd, ...(config.camelRun.botModel ? { model: config.camelRun.botModel } : {}),
    v2Tenant,
    previewTranscribe: (owner, bot, audio) => ai.transcribe({ bot, preview: { owner } }, audio),
    ...(config.web ? { publicUrl: config.web.publicUrl } : {}),
    onStarted: turn => void turns?.watch(turn).catch(error => console.error(JSON.stringify({ type: "turn_watch_failed", turn, error: (error as Error).message }))),
  });
  // Bots' ctx.fetch, and camel-builder's save_file (counted apart, per person).
  const fetchHosts = new FetchHosts();
  const outbound = new Outbound({ ...config.outbound, fetchHosts, localGet: url => previewFiles?.localGet(url) });
  // Roblox for bots (ctx.roblox), with the web API, whose link page makes the links they read.
  const roblox = config.web
    ? {
      client: new Roblox(config.roblox?.apiBase ? { base: config.roblox.apiBase } : {}), links: new RobloxLinks(db), publicUrl: config.web.publicUrl,
      erlc: new Erlc({ ...(config.erlc?.apiKey ? { apiKey: config.erlc.apiKey } : {}), ...(config.erlc?.base ? { base: config.erlc.base } : {}) }),
    }
    : undefined;
  // Listening in voice (VOICE=on): the inbox and REST clients it uses are made below, before anything can call it.
  const voiceOptions: VoiceOptions | undefined = config.voice ? {
    db, node: config.node, camelRun: camelRunConfig, internalSecret: config.internalSecret, sharedAppId: config.discord.applicationId, directory, credits,
    restOf: bot => restOf(bot), accept: (key, events): Promise<boolean> => inbox.accept(key, events),
    webhookSecret: config.voice.webhookSecret, ...(config.voice.joinTimeoutMs ? { joinTimeoutMs: config.voice.joinTimeoutMs } : {}),
    ...(config.web ? { publicUrl: config.web.publicUrl } : {}),
    released: async bot => {
      const version = await versions.releasedManifest(bot);
      return version ? { ...(version.handlers ? { handlers: version.handlers } : {}), manifest: version.manifest } : null;
    },
    realtimeAgent: (bot, guild) => agents.voiceAgent(bot, guild),
    ...(analytics ? { analytics } : {}),
  } : undefined;
  const v2 = voiceOptions && createVoiceV2({
    ...voiceOptions,
    camelRun: new CamelRun(camelRunConfig),
    objects: config.objects,
    outbound,
    ...(config.voice?.elevenlabsEnabled ? { elevenlabsEnabled: true } : {}),
  });
  const voice = voiceOptions && new VoiceCalls({ ...voiceOptions, v2 });
  // Members' presences (src/discord/presences.ts): kept by the gateway node holding the connection (the shared app's
  // shard's, with SHARED_PRESENCE, or an own app's: AppGateways, made below), and read from any node.
  const presenceBudget = new PresenceBudget();
  const sharedPresences = new WeakMap<Gateway, Presences>();
  const presenceReader = new PresenceReader({
    db, node: config.node, internalSecret: config.internalSecret, sharedAppId: config.discord.applicationId,
    local: (app, guild, user) => {
      if (app !== config.discord.applicationId) return appGateways?.presence(app, guild, user) ?? null;
      for (const shared of sharedGateways.values()) {
        const shard = shared.shardFor(guild);
        if (!shard?.live) continue;
        const presences = sharedPresences.get(shared);
        if (!presences) return Promise.reject(new HostError("Discord hasn't given camel's shared app its Presence intent yet: connect the bot's own app to read statuses"));
        return presences.read(guild, user, (op, d) => shard.command(op, d));
      }
      return null;
    },
  });
  // What happens in people's DMs with the shared app, by day: where they went, and what bots sent there.
  const dms = new DmCounts(db);
  const testServers = new TestServerCounts(db);
  // Who they talk to there, the bots' buttons and the switch box (src/discord/dm-chat.ts). A bot's Chat in DMs click goes
  // on to it through the interactions inbox (made below), once its DM is open.
  const dmChat: DmChat = new DmChat({
    rest, directory, db, dms, applicationId: config.discord.applicationId, dispatch: (event: InteractionEvent): Promise<void> => interactionInbox(event),
    ...(config.web ? { publicUrl: config.web.publicUrl } : {}),
  });
  // Twitch for bots: its alerts run through the inbox (made below, before Twitch can post).
  const twitch: Twitch | undefined = config.twitch && config.web ? new Twitch({
    db, node: config.node, api: new TwitchApi(config.twitch), eventsubSecret: config.twitch.eventsubSecret,
    callbackUrl: new URL(TWITCH_WEBHOOK_PATH, config.web.publicUrl).toString(), dispatch: (key, events): Promise<boolean> => inbox.accept(key, events),
    ...(config.twitch.intervalMs ? { intervalMs: config.twitch.intervalMs } : {}),
  }) : undefined;
  // ER:LC's logs as events (src/app/erlc-feed.ts): with camel's PRC application key and bots' secrets (their server keys).
  const erlcFeed = roblox?.erlc.authenticated && secrets ? new ErlcFeed({
    db, erlc: roblox.erlc, secret: (bot, name) => secrets.valueForHost(bot, name, "api.erlc.gg").catch(() => undefined), deliver: (key, events) => inbox.accept(key, events),
  }) : undefined;
  const copies = new PgServerCopies({ db, directory, rest, ...(apps ? { apps } : {}), sharedAppId: config.discord.applicationId, server: new PreviewServer(db) });
  const tierCapacity = config.tierCapacity ?? parseRolloutMode(process.env.TIER_CAPACITY, "off");
  const capacityTeam = config.ops?.mcpUsers ?? OPS_MCP_USERS;
  const dispatcher = new Dispatcher({
    tierCapacity, team: capacityTeam,
    copies, imageAssets, testServers, ...(config.web ? { publicUrl: config.web.publicUrl } : {}),
    node: config.node, db, store, versions, schedules, webhooks, feeds, internalSecret: config.internalSecret, pool, dms, dmChat,
    ...(analytics ? { analytics } : {}),
    ...(twitch ? { twitch } : {}),
    outbound, ...(secrets ? { secrets } : {}),
    ai,
    ...(roblox ? { roblox } : {}),
    ...(previewFiles ? { previewFiles } : {}),
    agents,
    ...(voice ? { voice } : {}),
    discord: { pictures: pagePictures, rest, applicationId: config.discord.applicationId, directory, limiter: new SendLimiter(), createLimiter: createLimiter(), moderationLimiter: moderationLimiter(), deleteLimiter: deleteLimiter(), dmLimiter: dmLimiter(), joinLimiter: joinLimiter(), pingLimiter: pingLimiter(), ...(authorizations ? { authorizations } : {}), ...(config.moderationBreaker ? { breaker: config.moderationBreaker } : {}), threads, ...(apps ? { apps } : {}), ...(personas ? { personas } : {}), leave: (bot, guild) => leaveGuild(admin, bot, guild) ,
      presence: (app, guild, user) => presenceReader.read(app, guild, user), ...(config.sharedPresence ? { sharedPresence: true } : {}) },
  });
  // A bot's Discord REST client for its agents' streams: its own app's, or the shared app's.
  const restOf = async (bot: string) => {
    const app = (await directory.bot(bot))?.app;
    if (!app) return rest;
    if (!apps) throw new Error("bring-your-own Discord apps are not configured on this server");
    return (await apps.client(app)).rest;
  };
  turns = new Turns({
    db, node: config.node, agents, dailyUsd, credits, dispatch: event => dispatcher.dispatch(event), discord: restOf, directory, dms, dmChat, ...(personas ? { personas } : {}), ...(config.turnsTickMs ? { tickMs: config.turnsTickMs } : {}),
    runs, ...(previewFiles ? { previewFiles } : {}),
    previewDeliver: (event, preview, costUsd) => previewDeliver ? previewDeliver(event, preview, costUsd) : Promise.resolve({ ran: false, reason: "Previews are not served on this node", retry: true }),
  });
  // Events from outside (gateway messages, interactions, repeating schedules): written before their bots run, retried
  // until an owner runs them, once into each bot (docs/operations/deploy-safety.md).
  // Each event takes its place in its bot's line as it is submitted (src/app/bot-order.ts), so a bot's events queue in
  // the order they came.
  const inbox = new Inbox({
    db, node: config.node, session: () => ownership.sessionId, dispatch: (event, place) => dispatcher.dispatch(event, place), order: bot => dispatcher.order.take(bot),
    onGiveUp: event => dispatcher.giveUp(event), ...(config.inboxTickMs ? { tickMs: config.inboxTickMs } : {}),
  });
  const interactionInbox = (event: CommandEvent | InteractionEvent) => inbox.submit(`interaction:${event.interaction.id}`, [event]).then(() => {});
  const dispatch = (event: BotEvent) => dispatcher.dispatch(event).then(result => {
    if (!result.ran && !result.skipped && !result.recorded) console.error(JSON.stringify({ type: "event_dropped", bot: event.bot, kind: event.kind, reason: result.reason }));
  });

  const release = async (bot: string, version: number, healBase?: number, actor?: string) => {
    const stored = await versions.get(bot, version);
    if (!stored) throw new Error(`Bot ${bot} has no version ${version}`);
    // Refused before anything changes when Discord could not take its commands.
    const profile = await directory.bot(bot);
    if (!profile) throw new Error(`Bot ${bot} has no Discord profile`);
    botCommand(profile, stored.manifest);
    // Its agents' definitions too: camelRun refusing one (an unknown model) refuses the release.
    const prepared = await agents.prepare(bot, profile.name, stored.manifest);
    if (stored.manifest.twitch && !twitch) throw new Error(TWITCH_OFF_RELEASE);
    if (stored.handlers?.includes("erlc") && !erlcFeed) throw new Error(ERLC_OFF_RELEASE);
    await transaction(db, async sql => {
      await tierGates.assertCanGoLive(bot, sql, actor);
      await versions.release(bot, version, sql, healBase);
      await schedules.sync(bot, stored.manifest, sql, actor);
      // Without Twitch no version has `twitch` (above): what an earlier one heard goes.
      if (twitch) await twitch.sync(bot, stored.manifest, sql);
      else await sql.query("delete from twitch_follows where bot = $1", [bot]);
      await webhooks.sync(bot, stored.manifest, sql);
      await feeds.sync(bot, stored.manifest, sql);
    });
    twitch?.kick();
    void erlcFeed?.sync().catch(error => console.error(JSON.stringify({ type: "erlc_sync_failed", error: (error as Error).message })));
    await releaseBot(admin, bot, stored.manifest);
    await agents.apply(bot, prepared);
    // Its calls follow the new manifest (one that stops listening leaves): in the background, as the release is done.
    if (voice) voice.track(voice.released(bot, stored.manifest));
  };

  // `/camel`, the shared app's own command, once the web API's Bots exist (it needs them); before, or without the web
  // API, its interactions get "not available". camel-builder's cards in DMs (custom ids `cb:`, src/app/builder-dm.ts)
  // and the bots' Talk to and Back buttons there (`dm:`, src/discord/dm-chat.ts; a question's, `dm:w:`, src/discord/dm-asks.ts)
  // are answered beside it: never a bot's. So is a bot's Chat in DMs button (`dm:c:`), which reaches the bot only once
  // dm-chat.ts has opened the DM.
  let camel: ReturnType<typeof createCamelHandler> | undefined;
  let builderDm: BuilderDm | undefined;
  // A bot's hello at its go-live (src/api/first-users.ts), with the web API: its DM card's buttons are `fu:`.
  let firstUsers: FirstUsers | undefined;
  // Its tips' emails' Stop these link for an owner, signed by the web API's sessions (src/api/first-users.ts).
  let stopTips: ((user: string) => string) | undefined;
  let asks: DmAsks | undefined;
  const activityLaunch = createActivityLaunch({ db, rest, directory, sharedApp: config.discord.applicationId, publicUrl });
  const interactions = createInteractionHandler({
    publicKey: config.discord.publicKey, applicationId: config.discord.applicationId, directory, rest, dispatch: interactionInbox,
    camel: async interaction => {
      const launched = await activityLaunch.shared(interaction);
      if (launched) return launched;
      if (interaction.type === InteractionType.MESSAGE_COMPONENT && interaction.data?.custom_id?.startsWith(ASK_PREFIX)) {
        return asks ? asks.component(interaction) : json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: "This button isn't available here.", flags: MessageFlags.EPHEMERAL } });
      }
      if (interaction.type === InteractionType.MESSAGE_COMPONENT && interaction.data?.custom_id?.startsWith(DM_PREFIX)) return dmChat.component(interaction);
      if (interaction.type === InteractionType.MESSAGE_COMPONENT && interaction.data?.custom_id?.startsWith("cb:")) {
        return builderDm ? builderDm.component(interaction) : json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: "camel-builder isn't available here.", flags: MessageFlags.EPHEMERAL } });
      }
      if (interaction.type === InteractionType.MESSAGE_COMPONENT && interaction.data?.custom_id?.startsWith("fu:")) {
        return firstUsers ? firstUsers.component(interaction) : json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: "This isn't available here.", flags: MessageFlags.EPHEMERAL } });
      }
      return camel ? camel(interaction) : null;
    },
  });
  const appInteractions = apps && createAppInteractionHandler({
    directory, rest, dispatch: interactionInbox,
    activity: (interaction, app) => activityLaunch.own(interaction, app),
    app: async id => {
      const app = await apps.find(id);
      return app && { publicKey: app.publicKey, ready: app.status === "ready", bot: await directory.appBot(id) };
    },
    publicKeys: () => apps.publicKeys(),
  });
  let accepting = true;
  const smokeRelease = config.smoke?.release ?? config.issueReports?.release?.sha;
  const internal = async (request: Request, path: string): Promise<Response> => {
    if (!sameSecret(request.headers.get(INTERNAL_SECRET_HEADER), config.internalSecret)) return new Response("forbidden", { status: 403 });
    const body = await request.json() as any;
    if (path === "/internal/presence") return json(await presenceReader.handle(body));
    if (path === "/internal/voice-v2") {
      if (!v2) return new Response("not found", { status: 404 });
      try { return json({ result: await v2.handle(voiceV2Rpc(body)) }); }
      catch (error) {
        if (error instanceof HostError) return json({ error: error.message }, 409);
        throw error;
      }
    }
    if (path === "/internal/voice") return voice ? json(await voice.handle(body)) : new Response("not found", { status: 404 });
    // Local administration until the builder exists (scripts/release.ts).
    if (path === "/internal/bind") {
      await saveBotProfile(admin, body.profile);
      if (body.guild) await bindBot(admin, body.profile.id, body.guild, body.channels ?? []);
      return json({ ok: true });
    }
    if (path === "/internal/release") {
      await release(String(body.bot), Number(body.version));
      return json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  };
  const creditLedger = new CreditLedger({ db, credits });
  let api: ((request: Request) => Promise<Response | null>) | undefined;
  let builder: Builder | undefined;
  let robloxLink: RobloxLinkPages | undefined;
  let reports: IssueReports | undefined;
  let help: Help | undefined;
  let agentTools: ((request: Request, bot: string) => Promise<Response>) | undefined;
  let journey: BotJourney | undefined;
  let web: ((request: Request) => Promise<Response | null>) | undefined;
  let scanLogin: ReturnType<typeof createScanLogin>;
  let opsMcp: ((request: Request) => Promise<Response>) | undefined;
  let opsOperator: ((authorization: string | null) => Promise<string | null>) | undefined;
  // With the web API: what the team reads a bot's code with (src/ops/bot-code.ts).
  let publicLinks: PublicLinks | undefined;
  // The team's bans (src/app/bans.ts), for the operator API and the ops MCP's `ban` tool.
  let bans: Bans | undefined;
  // The team's repair of bots' dropped database steps (src/app/migration-repair.ts), for the operator API and the ops
  // MCP's `repair_migrations` tool.
  let migrationRepair: MigrationRepair | undefined;
  let alarmRepair: AlarmRepair | undefined;
  let sourceRepair: SourceRepair | undefined;
  let botFiles: BotFiles | undefined;
  // Made below, once the operator API's camelRun is: the ops tools read it when called (`triage`, `triage_problem`).
  let triage: Triage | undefined;
  let healer: Healer | undefined;
  let templateUpdates: TemplateUpdates | undefined;
  let templateUpdatesSweep: TemplateUpdatesSweep | undefined;
  const triageReader = () => triage;
  if (config.web) {
    const staticDir = config.web.staticDir ?? new URL("../../dist/web", import.meta.url).pathname;
    // Any node but production's (a dev node behind a tunnel, a local run) shows the blue icons.
    const inviteTags = invitePreview({ referrals, publicUrl: config.web.publicUrl });
    web = serveWeb(staticDir, { objects: config.objects, staging: new URL(config.web.publicUrl).origin !== PRODUCTION_URL,
      preview: async (request, path) => (publicLinks && await publicTextPreview(publicLinks)(request, path).catch(() => null)) ?? inviteTags(request, path) });
    // This build's code files beside earlier builds', for pages of either during and after a deploy.
    void publishAssets(staticDir, config.objects)
      .then(result => console.log(JSON.stringify({ type: "web_assets_published", ...result })))
      .catch(error => console.error(JSON.stringify({ type: "web_assets_publish_failed", error: (error as Error).message })));
    if (!(directory instanceof PgBotDirectory)) throw new Error("The web API needs the Postgres directory");
    journey = config.web.journey ? new BotJourney({ db, publicUrl: config.web.publicUrl, ...config.web.journey, internalUsers: [...new Set([...(config.ops?.mcpUsers ?? OPS_MCP_USERS), ...config.web.journey.internalUsers])] }) : undefined;
    // The website's Discord sign-in app (DISCORD_SIGNIN_CLIENT_ID), else camel's: main sign-in and the Roblox link page's
    // Discord step, so neither needs camelBot when there is one.
    const signinApp = webSigninClient(config.web, config.discord.applicationId);
    const auth: Auth = new Auth({ db, journey, referrals, creators, credits, team: config.ops?.mcpUsers ?? OPS_MCP_USERS, publicUrl: config.web.publicUrl, clientId: signinApp.clientId, clientSecret: signinApp.clientSecret, ...(config.web.signin ? { legacyClient: { clientId: config.discord.applicationId, clientSecret: config.web.clientSecret } } : {}), sessionSecret: config.web.sessionSecret, ...(config.web.oauthBase ? { oauthBase: config.web.oauthBase } : {}), ...(config.discord.apiBase ? { apiBase: config.discord.apiBase } : {}) });
    signedInUser = async request => (await auth.session(request))?.user.id ?? null;
    webAuth = auth;
    reports = new IssueReports({ db, node: config.node, ...config.issueReports });
    // Bots' source, in camelRun v2 CamelFS (src/api/drafts.ts): the web API's and the builder's.
    const camelRun = { apiKey: config.camelRun.apiKey, url: config.camelRun.url, ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}), v2: v2Tenant };
    const draftsV2 = { apiKey: v2Tenant.apiKey, url: v2RuntimeUrl(v2Tenant), ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}) };
    const drafts = new Drafts(db, bot => draftKey(publicUrl, bot), draftsV2);
    const postAs = { rest, directory, ...(apps ? { apps } : {}), ...(personas ? { personas } : {}) };
    const hellos: FirstUsers = new FirstUsers({
      db, publicUrl, rest, applicationId: config.discord.applicationId,
      post: (bot, channel, content, scope) => postAsBot(postAs, bot, channel, content, scope),
      channels: (bot, guild) => bots.channels(guild, bot),
      systemChannel: (bot, guild) => bots.systemChannel(guild, bot),
      channelOf: (bot, channel) => channelAs(postAs, bot, channel),
      recordSent: (bot, channel, message) => directory.recordSent(bot, channel, message),
    });
    firstUsers = hellos;
    const bots: Bots = new Bots({
      tierGates,
      copies, imageAssets,
      voiceLibrary: new CamelRun(camelRun),
      db, journey, webhooks, admin: { ...admin, directory }, versions, dispatcher, release, rest, pool, runs, ...(previewFiles ? { previewFiles } : {}), ...(serverProfiles ? { profiles: serverProfiles } : {}),
      sharedAppId: config.discord.applicationId,
      qualifyReferral: owner => referrals.qualify(owner),
      onPreviewReset: (bot, generation) => agents.removePreview(bot, generation),
      // A new bot needs no agent of its own: its owner's camel-builder opens it (and the draft is made then). Not
      // mounted from here, where its owner's agent may be in a turn.
      onDelete: async bot => {
        const results = await Promise.allSettled([builder?.remove(bot), agents.removeBot(bot)]);
        const failed = results.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
      },
      drafts,
      ...(voice ? { voice } : {}),
      ...(secrets ? { secrets } : {}),
      firstUsers: hellos,
      ...(madeWithOff ? { madeWith: madeWithOff } : {}),
    });
    publicLinks = new PublicLinks({ db, bots, tierGates, publicUrl, voice, reportSecret: config.web!.sessionSecret, mode: config.publicLinks ?? "on", sharedPresence: config.sharedPresence });
    builder = new Builder({
      tierGates,
      imageAssets,
      afterTransfer: bot => [appGateways?.reconcile(), agents.ownershipChanged(bot), madeWithOff?.apply([bot])],
      sharedActivity: activityLaunch.sharedKnown,
      qualifyReferral: owner => referrals.qualify(owner),
      get templateUpdates() { return templateUpdates; },
      db, bots, publicLinks, creditLedger, auth, serverCopies: copies, testServers, publicUrl: config.web.publicUrl, ...(config.web.publicAliases ? { publicAliases: config.web.publicAliases } : {}),
      camelRun: { url: config.camelRun.url, apiKey: config.camelRun.apiKey, ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}) },
      v2Tenant,
      ...(config.camelRun.builderV2Model ? { v2Model: config.camelRun.builderV2Model } : {}),
      ...(config.camelRun.managerV2Model ? { v2ManagerModel: config.camelRun.managerV2Model } : {}),
      ...(config.camelRun.builderVisionModel ? { visionModel: config.camelRun.builderVisionModel } : {}),
      outbound,
      ...(config.camelRun.builderPrompt ? { prompt: config.camelRun.builderPrompt } : {}),
      ...(config.bioTest ? { bioTest: true } : {}),
      ...(madeWithOff ? { madeWithOff: true } : {}),
      ...(config.referrals?.mode === "on" ? { referrals: true } : {}),
      creators: creators.options.mode === "on",
      ...(config.camelRun.builderWeb === false ? { web: false } : {}),
      ...(config.camelRun.builderTemplates === false ? { templates: false } : {}),
      ...(config.camelRun.skills === false ? { v2Skills: false } : {}),
      ...(twitch ? { twitch: true } : {}),
      ...(config.camelRun.builderLimits ? { limits: config.camelRun.builderLimits } : {}),
      ...(apps ? { apps } : {}),
      credits,
      drafts, reports, firstUsers: hellos,
      ...(paidCredits ? { paidCredits } : {}),
    });
    // Builder has wired Sharing's hooks: retiring empty shares removes collaborators, not their manager.
    // This runs in the background so a database or camelRun failure never holds up node startup.
    void builder.sharing.reconcile().catch(error => console.error(JSON.stringify({ type: "bot_unshare_reconcile_failed", error: (error as Error).message })));
    templateUpdates = templateUpdatesOrOff({ db, bots, drafts, versions,
      enabled: () => config.templateUpdates?.enabled ?? autoUpdatesFromEnv(process.env) });
    if (templateUpdates) {
      templateUpdatesSweep = new TemplateUpdatesSweep({ updates: templateUpdates, ownership,
        ...(config.templateUpdates?.intervalMs ? { intervalMs: config.templateUpdates.intervalMs } : {}),
        ...(config.templateUpdates?.batch !== undefined ? { batch: () => config.templateUpdates!.batch! } : {}) });
    }
    previewDeliver = (event, preview, costUsd) => bots.previewAgentEvent(event, preview, costUsd);
    // Previews' alarms set to go off soon go off when due (each claimed once, by whichever node is first).
    fireAlarms = async () => {
      for (const alarm of await bots.schedules.due()) {
        void bots.firePreviewAlarm(alarm).catch(error => console.error(JSON.stringify({ type: "preview_alarm_failed", bot: alarm.bot, error: (error as Error).message })));
      }
    };
    const managers = builder.managers;
    sweepManagers = () => managers.sweep();
    const builderInstance = builder;
    const builderCamelRun = new CamelRun({ ...camelRunConfig, builderV2: agent => builderInstance.v2ForAgent(agent) });
    stopTips = user => tipsStopUrl(publicUrl, user, value => auth.seal(value));
    builderDm = new BuilderDm({
      db, node: config.node, builder, bots, referrals: config.referrals?.mode === "on", camelRun: builderCamelRun, rest, applicationId: config.discord.applicationId, directory, publicUrl, dmChat, firstUsers: hellos,
      ...(config.turnsTickMs ? { tickMs: config.turnsTickMs } : {}),
      ...(config.builderDmGather ? { gatherMs: config.builderDmGather.ms, ...(config.builderDmGather.maxMs ? { gatherMaxMs: config.builderDmGather.maxMs } : {}) } : {}),
      ...(paidCredits ? { paidCredits } : {}),
    });
    // The definition now, not on the first chat opened (when that fails, the first chat opened tries again).
    void builder.definitionId().catch(error => console.error(JSON.stringify({ type: "builder_definition_failed", error: (error as Error).message })));
    agentTools = agentToolsHandler({
      db, versions, dispatch: event => dispatcher.dispatch(event), runtime: config.camelRun.url, publicUrl: config.web.publicUrl,
      ...(config.web.publicAliases ? { publicAliases: config.web.publicAliases } : {}),
      tenant: () => builderCamelRun.tenant(),
      v2Tenant,
      ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}),
      previewTool: input => bots.previewTool(input),
    });
    const links = publicLinks, sharing = builder.sharing, making = builder;
    bans = new Bans({
      db, node: config.node,
      // Off and blocked, and out of other people's servers (as `public off <bot> --remove`).
      publicLinkOff: (bot, reason) => links.turnOff(bot, "team", true, true, reason),
      unbindServer: (bot, guild) => bots.unbindServer(bot, guild),
      ...(voice ? { leaveVoice: (bot: string, guild: string) => voice.leave(bot, guild) } : {}),
      removeEditor: (bot, person) => sharing.removeByTeam(bot, person),
      removeCreator: (user, reason, author) => creators.remove(user, { reason, author }),
      stopBuilder: user => making.stopTurn(user),
    });
    migrationRepair = new MigrationRepair({ db, bots, sources: (bot, version) => drafts.version(bot, version) });
    alarmRepair = new AlarmRepair({ db, schedules, node: config.node });
    sourceRepair = new SourceRepair({ db, bots, drafts });
    const channelBots: ChannelBots = {
      owned: user => bots.list(user),
      alreadyHere: (guild, user) => publicLinks!.alreadyHere(guild, user),
      addPublic: (user, bot, guild, channel) => changesVia("discord", () => publicLinks!.bindHere(bot, guild, channel, user)),
      // /camel add and remove: changes made in Discord (src/api/bot-changes.ts).
      add: async (user, bot, guild, channel) => {
        if ((await db.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild])).rowCount) {
          await changesVia("discord", () => publicLinks!.bindHere(bot, guild, channel, user));
          return;
        }
        await changesVia("discord", () => bots.add(user, bot, guild, channel));
        // camel-builder isn't waiting on this add: its hello (if any) is offered in /camel add's private answer.
        const hello = await hellos.offerHere(user, bot).catch(error => {
          console.error(JSON.stringify({ type: "hello_offer_failed", bot, error: (error as Error).message }));
          return null;
        });
        return hello ? { hello } : {};
      },
      inChannel: (guild, channel) => bots.inChannel(guild, channel),
      remove: (bot, guild, channel, by) => changesVia("discord", () => bots.unbind(bot, guild, channel, by)),
      appInstallUrl, permissions: (bot, on) => bots.permissions(bot, on), serverPermissions: (guild, bot) => bots.serverPermissions(guild, bot),
      sharedAppId: config.discord.applicationId, publicUrl: config.web.publicUrl,
    };
    const subcommands: CamelSubcommand[] = [createCommand(builderDm), addCommand(channelBots), removeCommand(channelBots), helpCommand(publicUrl)];
    // /camel invite is registered (shown in Discord) only once referrals are on for everyone: under `team` the team
    // tries it on the web. It's always handled, so a client that still lists it gets an answer.
    const invite = inviteCommand(referrals, builder, publicUrl);
    if (referrals.options.mode === "on") subcommands.push(invite);
    camel = createCamelHandler({ subcommands: referrals.options.mode === "on" ? subcommands : [...subcommands, invite], rest });
    // Every node makes sure as it starts: a no-op when it matches already.
    void syncCamelCommand(rest, config.discord.applicationId, subcommands)
      .then(result => console.log(JSON.stringify({ type: "camel_command_synced", result })))
      .catch(error => console.error(JSON.stringify({ type: "camel_command_sync_failed", error: (error as Error).message })));
    // The MCP endpoints (/mcp, and the team's /ops/mcp) and the OAuth server they sign in with: keys derived from the session secret.
    const team = config.ops?.mcpUsers ?? OPS_MCP_USERS;
    if (config.web.scanLogin) scanLogin = createScanLogin(db, auth, config.web.scanLogin, team, config.node);
    const oauth = new OAuth({ db, auth, publicUrl, ...(config.web.publicAliases ? { publicAliases: config.web.publicAliases } : {}), secret: config.web.oauthSecret || config.web.sessionSecret, opsUsers: new Set(team), counts: oauthCounts });
    botFiles = bots;
    opsOperator = oauthOperator(oauth);
    opsMcp = createOpsMcp({ db, oauth, team, gptCostMultiplier: credits.gptCostMultiplier, code: bots, bans, migrationRepair, alarmRepair, transcripts: builderCamelRun, codeUsers: config.ops?.mcpCodeUsers, supportUsers: config.ops?.mcpSupportUsers, support: { credits, purchases }, node: config.node, triage: triageReader, journey: { enabled: !!journey, exportConfigured: !!journey?.config.exportSecret }, referrals: referrals.options, rewards: rewards.options });
    const mcp = { db, oauth, camelRun: builderCamelRun, ...(config.web.mcpTurnWaitMs ? { turnWaitMs: config.web.mcpTurnWaitMs } : {}) };
    // Get help, and emails people add themselves, sent through the issue reports' mailer and sender.
    const mail = { ...(config.issueReports?.mailer ? { mailer: config.issueReports.mailer } : {}), ...(config.issueReports?.from ? { from: config.issueReports.from } : {}) };
    const emails = new ContactEmails({ db, secret: config.web.sessionSecret, publicUrl, ...mail });
    help = new Help({
      db, bots, builder, credits, publicUrl, to: config.help?.to ?? HELP_TO_DEFAULT, ...mail, node: config.node,
      ...(config.issueReports?.release ? { release: config.issueReports.release } : {}), ...(config.help?.retryMs ? { retryMs: config.help.retryMs } : {}),
      ...(config.help?.intervalMs ? { intervalMs: config.help.intervalMs } : {}),
    });
    // Self-healing: shadow uses a scratch worker; on prompts the owner's normal builder.
    if (config.heal && config.heal.mode !== "off") {
      const healCamelRun = new CamelRun(camelRunConfig);
      const workers = builder.workers;
      healer = new Healer({
        db, objects: config.objects, mode: config.heal.mode, team, node: config.node, pool, ai,
        builder: new BuilderHealer(db, builder, builderCamelRun, config.node),
        sources: (bot, version) => drafts.version(bot, version),
        scratch: (bot, attempt, files, version) => drafts.scratch(bot, attempt, files, version !== undefined ? { version } : undefined),
        worker: (bot, scratch) => workers.ensureHeal(bot, scratch),
        prompt: async (agent, input) => { await healCamelRun.prompt(agent, { text: input.text, requestId: input.requestId, spendLimit: { usd: input.spendUsd }, bucket: HEAL_BUCKET, metadata: { heal: input.requestId } }, AbortSignal.timeout(30_000)); },
        request: (agent, requestId) => healCamelRun.requestOrNull(agent, requestId, AbortSignal.timeout(30_000)),
        abort: async agent => { await healCamelRun.abort(agent); },
        bundle: files => bots.bundle("", Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")))),
        check: files => bots.checkDraft({ files, problems: [], ignored: [] }),
        exportDatabase: async bot => new Uint8Array(await dispatcher.exportDatabase(bot)),
        exportServerDatabase: async (bot, guild) => { const copy = await dispatcher.exportServerDatabase(bot, guild); return copy && new Uint8Array(copy); },
        fetch: (bot, url, init) => outbound.fetch(bot, url, init),
        ...(secrets ? { secrets: (bot: string) => secrets.host(bot) } : {}),
      });
    }
    robloxLink = roblox && robloxLinkPages({
      links: roblox.links, roblox: roblox.client, publicUrl: config.web.publicUrl, seal: value => auth.seal(value), unseal: value => auth.unseal(value),
      discord: { clientId: signinApp.clientId, clientSecret: signinApp.clientSecret, ...(config.discord.apiBase ? { apiBase: config.discord.apiBase } : {}), ...(config.web.oauthBase ? { oauthBase: config.web.oauthBase } : {}) },
      ...(config.roblox?.oauth ? { oauth: { ...config.roblox.oauth, ...(config.roblox.oauthBase ? { base: config.roblox.oauthBase } : {}) } } : {}),
    });
    const pageImageHost = process.env.PAGES_IMAGE_HOST;
    // Discord Activities (src/api/activity.ts): their sessions seal people's Discord tokens with the own apps' vault.
    const activity = config.apps ? { db, vault: config.apps.vault, secret: config.web.sessionSecret, rest: async (app: string) => app === config.discord.applicationId ? rest : (await apps!.client(app)).rest } : undefined;
    api = createApi({ tierGates, activity, sharedActivity: activityLaunch.sharedKnown, publicLinks, pagePictures, pagesEnabled: process.env.PAGES_ENABLED !== "false", pageImageHost, ...(robloxLink ? { robloxLink } : {}), auth, bots, guildAccess: new GuildAccess({ db, auth, targets: bots }), serverCopies: copies, testServers, journey, referrals, rewards, creators, ideas: new Ideas(db), templateStarts: new TemplateStarts(db, config.templateStarts, config.ops?.mcpUsers ?? OPS_MCP_USERS), builder, dictate: (audio, signal) => ai.dictate(audio, signal), ...(config.web.autocomplete ? { autocomplete: config.web.autocomplete } : {}), firstUsers: hellos, directory, mcp, ops: { db, team, readTokens: OpsReadTokens.from(config.ops?.readTokens, config.ops?.readTokensPerMinute), triage: triageReader, referrals: referrals.options, rewards: rewards.options }, ...(apps ? { apps } : {}), ...(authorizations ? { authorizations: { store: authorizations, dispatch: (event: AuthorizedEvent, key: string) => inbox.submit(key, [event]) } } : {}), publicUrl: config.web.publicUrl, ...(config.web.publicAliases ? { publicAliases: config.web.publicAliases } : {}), discord: { clientId: config.discord.applicationId, clientSecret: config.web.clientSecret, ...(config.discord.apiBase ? { apiBase: config.discord.apiBase } : {}) }, help, emails, frontDoor: new FrontDoorCounts(db), ...(paidCredits ? { paidCredits } : {}), creditLedger });
  }

  // The operator API and the watcher read camel-builder's histories in camelRun.
  const opsCamelRun = new CamelRun({ ...camelRunConfig, builderV2: async agent => builder?.v2ForAgent(agent) });
  // First real users' tips (src/ops/first-user-notices.ts), sent in the owner notices' round: the idea in the first-user
  // notice is one small run on the bots' model.
  if (firstUsers && builderDm) firstUsers.builder = builderDm;
  const tips = firstUsers && config.web ? new FirstUserNotices({
    db, rest, publicUrl: config.web.publicUrl, hellos: firstUsers,
    ...(mailer && from ? { mail: { mailer, from } } : {}),
    idea: config.firstUserIdea ?? camelRunIdeas({ ...camelRunConfig, ...(config.camelRun.botModel ? { model: config.camelRun.botModel } : {}) }),
    ...(stopTips ? { stopUrl: stopTips } : {}),
    recordSent: (bot, channel, message) => directory.recordSent(bot, channel, message),
    winBack: config.ownerNotices?.winBack === true,
  }) : undefined;
  const ownerNotices = apps && config.web ? new OwnerNotices({
    tierCapacity: { mode: tierCapacity, team: capacityTeam },
    db, ownership, rest, referrals: config.referrals?.mode === "on", publicUrl: config.web.publicUrl, send: config.ownerNotices?.send ?? false,
    ...(mailer && from ? { mail: { mailer, from } } : {}),
    ...(config.ownerNotices?.intervalMs ? { intervalMs: config.ownerNotices.intervalMs } : {}),
    ...(tips ? { tips, sendTips: config.ownerNotices?.tips !== false } : {}),
    ...(paidCredits ? { paidCredits, creditLedger, botDailyUsd: dailyUsd } : {}),
  }) : undefined;
  // The triage agent's tools: mounted only with its GitHub App's credentials (a malformed key leaves it off, and says so).
  if (config.triage && config.web) {
    try {
      triage = new Triage({
        gptCostMultiplier: credits.gptCostMultiplier,
        db, team: config.ops?.mcpUsers ?? OPS_MCP_USERS, publicUrl: config.web.publicUrl, camelRun: opsCamelRun, github: new GitHubApp(config.triage.github),
        v2Tenant,
        runtime: { url: config.camelRun.url, ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}) },
        ...(config.triage.writes ? { writes: config.triage.writes } : {}), ...(config.triage.limits ? { limits: config.triage.limits } : {}),
        ...(config.triage.digest && mailer && from && alertTo.length ? { digest: { mailer, from, to: alertTo } } : {}),
      });
      console.log(JSON.stringify({ type: "triage_on", writes: triage.writes, repo: config.triage.github.repo, digest: Boolean(config.triage.digest && mailer && from) }));
    } catch (error) {
      console.error(JSON.stringify({ type: "triage_off", reason: (error as Error).message }));
    }
  }
  // Built before the operator API, which answers /ops/prompt_categories; started with the rest below.
  const categories = config.promptCategories
    ? new PromptCategorizer({
      db, ownership, ...camelRunConfig,
      ...(config.builderV2Tenant ? { url: v2RuntimeUrl(config.builderV2Tenant).replace(/\/v2\/?$/, ""), apiKey: config.builderV2Tenant.apiKey } : {}),
      ...config.promptCategories,
    })
    : undefined;
  const ops = opsHandler({ db, pictures: pagePictures, ...(imageAssets ? { imageAssets } : {}), ...(publicLinks ? { publicLinks } : {}), ...(bans ? { bans } : {}), ...(migrationRepair ? { migrationRepair } : {}), ...(alarmRepair ? { alarmRepair } : {}), ...(sourceRepair ? { sourceRepair } : {}), storage: workerdStore, ...(builder ? { builder } : {}), token: config.ops?.token, ...(config.ops?.operator ?? opsOperator ? { operator: config.ops?.operator ?? opsOperator } : {}), camelRun: opsCamelRun, node: config.node, ...(botFiles ? { code: botFiles } : {}), aiDailyUsd: dailyUsd, referrals, creators, referralSettings: referrals.options, rewardSettings: rewards.options, team: config.ops?.mcpUsers ?? OPS_MCP_USERS, ...(ownerNotices ? { ownerNotices } : {}), ...(templateUpdates ? { templateUpdates } : {}), ...(triage ? { triage } : {}), credits,
    adminToken: config.ops?.adminToken, readTokens: config.ops?.readTokens, scanLogin: config.web?.scanLogin,
    ...(categories ? { categories: (days: number) => categoryGraph(db, days) } : {}) });
  const route = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (path === SCAN_LOGIN_PATH) return scanLogin && request.method === "GET" ? scanLogin(request) :
      new Response("not found", { status: 404, headers: SCAN_LOGIN_HEADERS });
    if (path.startsWith("/hooks/")) return accepting ? webhooks.receive(request, (key, events, sql) => inbox.prepare(key, events, sql)) : new Response("draining", { status: 503 });
    if (opsMcp && path === "/ops/mcp") return opsMcp(request);
    // Before the operator API, which answers everything else under /ops/: absent, it does not exist.
    if (path === TRIAGE_PATH) return triage ? triage.handler(request) : new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
    if (path === "/webhooks/camelrun") return voice ? voice.webhook(request) : new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
    if (path === TWITCH_WEBHOOK_PATH) return twitch && accepting ? twitch.webhook(request) : new Response(twitch ? "draining" : "not found", { status: twitch ? 503 : 404, headers: { "cache-control": "no-store" } });
    if (path === GITHUB_TOKEN_PATH) return triage ? triage.exchange(request) : new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
    const operator = await ops(request);
    if (operator) return operator;
    const answered = api && await api(request);
    if (answered) return answered;
    if (robloxLink && path.startsWith(LINK_PATH)) {
      const linking = await robloxLink.handle(request);
      if (linking) return linking;
    }
    if (previewFiles && request.method === "GET" && path.startsWith("/preview-files/")) {
      return previewFiles.serve(path.slice("/preview-files/".length), new URL(request.url).searchParams, async () => signedInUser ? await signedInUser(request) : null);
    }
    const toolsBot = agentTools && AGENT_TOOLS_PATH.exec(path)?.[1];
    if (toolsBot) return accepting ? agentTools!(request, toolsBot) : new Response("draining", { status: 503 });
    if (path === "/healthz") return new Response(accepting ? "ok" : "draining", { status: accepting ? 200 : 503 });
    // The post-deploy smoke's state for a release (this node's by default): no error text, which the logs have.
    if (path === "/healthz/smoke") {
      const release = new URL(request.url).searchParams.get("release") || smokeRelease;
      if (!config.smoke || !release) return json({ state: "off" });
      return json({ release, ...await smokeState(db, release) });
    }
    // The deploy check (src/ops/deploy-check.ts): how gateway messages fared over a deploy.
    if (path === "/healthz/deploy") {
      const since = Number(new URL(request.url).searchParams.get("since"));
      if (!Number.isFinite(since) || since <= 0) return json({ error: "since is a time in ms" }, 400);
      const { messages: _messages, ...report } = await deployCheck(db, { since: new Date(since) });
      return json(report);
    }
    if (path === "/interactions") return accepting ? interactions(request) : new Response("draining", { status: 503 });
    if (appInteractions && path.startsWith("/interactions/")) return accepting ? appInteractions(request, path.slice("/interactions/".length)) : new Response("draining", { status: 503 });
    if (path.startsWith("/internal/") && request.method === "POST") {
      try { return await internal(request, path); }
      catch (error) {
        if (error instanceof TierLimitError) return errorResponse(error);
        return json({ error: (error as Error).message }, 500);
      }
    }
    const page = web && await web(request);
    if (page) return page;
    return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
  };
  // Every 5xx is an ops event (by route), but a draining node's 503s, which the load balancer expects.
  const handler = async (request: Request): Promise<Response> => {
    let response: Response;
    try { response = await route(request); }
    catch (error) {
      if (accepting) void opsEvent(db, "http_5xx", null, { method: request.method, route: routeOf(new URL(request.url).pathname), status: 500, error: (error as Error).message.slice(0, 200) }, config.node);
      throw error;
    }
    if (response.status >= 500 && accepting) void opsEvent(db, "http_5xx", null, { method: request.method, route: routeOf(new URL(request.url).pathname), status: response.status }, config.node);
    return webAuth ? migrateSessionCookie(request, response, webAuth) : response;
  };
  const voiceForwardBytes = Math.ceil(AUDIO_LIMITS.uploadBytes / 3) * 4 + 65_536;
  // A test channel's file uploads take up to a file's limit, a dictation its recording, a webhook its body's; other routes a megabyte.
  const server: Server = createServer(nodeListener(handler, {
    maxBodyBytes: (url, headers) =>
      url === "/internal/voice-v2" && sameSecret(headers.get(INTERNAL_SECRET_HEADER), config.internalSecret)
        ? voiceForwardBytes
        : pictureBodyLimit(url, headers) ??
          (PREVIEW_UPLOAD.test(url)
            ? PREVIEW_FILE_LIMITS.bytes + 65_536
            : url === "/api/dictation"
              ? DICTATION_LIMITS.bytes
              : url.startsWith("/hooks/")
                ? WEBHOOK_LIMITS.bodyBytes
                : 1 << 20),
    bodyTooLarge: (url, headers, method) => refuseLargePicture(handler, url, headers, method),
    closing: () => !accepting,
  }));
  // Idle keep-alive sockets outlive the load balancer's (its idle timeout is 120 s): it closes them, never this node
  // under a request it just sent (an ELB 502). Headers' timeout past it, as Node requires.
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_MS;
  server.headersTimeout = HTTP_KEEP_ALIVE_MS + 1_000;
  await new Promise<void>(resolve => server.listen(config.port, config.host ?? "127.0.0.1", resolve));
  started.push(() => { server.close(); server.closeAllConnections(); });
  bootPhase("http_listening");
  const { port } = server.address() as AddressInfo;
  // Bound to every interface, peers reach it by the machine's name; set internalUrl where that does not resolve.
  const reachable = !config.host || config.host === "0.0.0.0" || config.host === "::" ? (config.host ? hostname() : "127.0.0.1") : config.host;
  const url = config.internalUrl ?? `http://${reachable}:${port}`;
  await db.query("insert into app_nodes (node, url) values ($1, $2) on conflict (node) do update set url = excluded.url, updated_at = now()", [config.node, url]);
  // Its REST rate at once, now that its row is there: until a node says, the others count it as an even split.
  publishRest();

  // Sessions handed off between nodes on drain, and claims that run each camel-builder DM once (gateway-state.ts).
  const gatewayState = new PgGatewayState(db);
  // "Who's this for?" (src/discord/dm-asks.ts), where camel-builder is: on every such node, for the clicks and the sweep.
  if (builderDm) {
    const builderDms = builderDm;
    asks = new DmAsks({
      db, node: config.node, session: () => ownership.sessionId, rest, directory, chat: dmChat, dms,
      inbox: (key, events) => inbox.submit(`shared:${key}`, events), builder: (message, via) => builderDms.receive(message, via),
      claim: key => gatewayState.claim(`shared:${key}`),
    });
  }
  // Gateway dispatches still being handled: a drain waits for them, so the session it hands off is past all of them.
  const handling = new Set<Promise<void>>();
  // DISCORD_SHARDS=leased: this node's share of the shared app's shards and of the own apps' connections, by lease
  // (src/discord/gateway-leases.ts); the other gateway nodes take them over when it drains or dies.
  const leased = config.discord.gateway !== false && config.discord.gateway?.leased === true;
  const { tickMs: _tickMs, ...leaseOptions } = config.gatewayLeases ?? {};
  const leases = leased ? new GatewayLeases({ db, node: config.node, session: () => ownership.sessionId, ...leaseOptions }) : undefined;
  const leaseTickMs = config.gatewayLeases?.tickMs ?? 2_000;
  // The shared app's connections here, by unit: "all" (static shards: one Gateway for them all), or each leased shard's.
  const sharedGateways = new Map<string, Gateway>();
  // Members' presence changes on the shared app's shards, gathered into `presence` events (SHARED_PRESENCE).
  let sharedFeed: PresenceFeed | undefined;
  let presenceWatch: NodeJS.Timeout | undefined;
  const gateway = {
    get shards() { return [...sharedGateways.values()].flatMap(shared => shared.shards); },
    shardFor: (guild: string) => {
      for (const shared of sharedGateways.values()) {
        const shard = shared.shardFor(guild);
        if (shard) return shard;
      }
      return null;
    },
  };
  let sharedTick: Promise<void> | undefined;
  let sharedTimer: NodeJS.Timeout | undefined;
  started.push(() => {
    accepting = false;
    clearTimeout(sharedTimer);
    clearInterval(presenceWatch);
    sharedFeed?.stop();
    for (const shared of sharedGateways.values()) shared.stop();
  });
  if (config.discord.gateway !== false) {
    const { leased: _leased, ...shards } = config.discord.gateway ?? {};
    // Message Content and Server Members only while Discord lets the camel app have them (its flags): asking without
    // one closes the gateway (4014). A session resumes only with the intents it was made with, so they are in its key.
    const readFlags = () => rest.get<{ flags?: number }>("/applications/@me").then(app => app.flags ?? 0, error => {
      console.error(JSON.stringify({ type: "app_flags_unread", error: (error as Error).message }));
      return null;
    });
    const handle = gatewayHandler({
      directory, dispatch, threads,
      self: () => rest.get<{ id: string }>("/users/@me").then(user => user.id),
      claim: key => gatewayState.claim(`shared:${key}`),
      inbox: (key, events) => inbox.submit(`shared:${key}`, events), bots: botMessages, dms, dmChat,
      ...(builderDm ? { builder: (message: RawMessage, via: BuilderVia) => builderDm!.receive(message, via) } : {}), ...(asks ? { asks } : {}),
      ...(purchases ? { purchases: (type: string, data: unknown) => purchases.receive(type, data) } : {}),
      // Bots bound to a server before camel was in it (their sync was skipped: Missing Access) get their commands now.
      joined: async guild => {
        const { created, updated, deleted, errors } = await registrar.syncGuild(guild);
        console.log(JSON.stringify({ type: "guild_joined_sync", guild, created, updated, deleted, errors: errors.length }));
      },
    });
    // Voice calls on the shared app go out on its shard for the server; the app's user is the same on every shard.
    let sharedUser: Promise<string> | undefined;
    const sharedBotUser = () => sharedUser ??= rest.get<{ id: string }>("/users/@me").then(user => user.id, error => { sharedUser = undefined; throw error; });
    voice?.attachShared({ gateway: () => gateway, rest, botUserId: sharedBotUser });
    // SHARED_PRESENCE: presences only in the servers where a shared-app bot asks for them (its released manifest's
    // `presence`), read again every minute; the rest of what Discord sends is dropped as it comes.
    const sharedPresence = config.sharedPresence === true;
    let presenceGuilds = new Set<string>();
    if (sharedPresence) {
      const watched = async () => {
        const { rows } = await db.query<{ guild: string }>(`select distinct g.guild from discord_bindings g join discord_bots b using (bot)
          where b.app is null and (b.manifest->>'presence')::boolean`);
        presenceGuilds = new Set(rows.map(row => row.guild));
        for (const shared of sharedGateways.values()) sharedPresences.get(shared)?.prune();
      };
      await watched().catch(error => console.error(JSON.stringify({ type: "presence_guilds_failed", error: (error as Error).message })));
      presenceWatch = setInterval(() => void watched().catch(error => console.error(JSON.stringify({ type: "presence_guilds_failed", error: (error as Error).message }))), 60_000);
      sharedFeed = new PresenceFeed({
        deliver: async (change, key) => {
          const events = await routePresence(directory, await sharedBotUser(), change, presenceBudget);
          if (events.length) await inbox.submit(key, events);
        },
        onError: error => console.error(JSON.stringify({ type: "presence_event_failed", error: (error as Error).message })),
      });
    }
    let intents = sharedIntents(await readFlags(), sharedPresence);
    let dropping = false;
    // Each unit's shards, to connect it again (with fewer intents).
    const unitShards = new Map<string, { totalShards?: number; shardIds?: number[] }>();
    const connect = async (unit: string, options: { totalShards?: number; shardIds?: number[] }): Promise<void> => {
      const shared = new Gateway({ token: config.discord.token, intents, rest, sessions: gatewayState, sessionKey: `shared:${intents}`, ...options });
      sharedGateways.set(unit, shared);
      unitShards.set(unit, options);
      const presences = (intents & Intents.GUILD_PRESENCES) !== 0 ? new Presences({ watch: guild => presenceGuilds.has(guild) }) : null;
      if (presences) sharedPresences.set(shared, presences);
      shared.on("dispatch", (type: string, data: unknown) => {
        // The busiest dispatch by far, read for presences only.
        if (type === "PRESENCE_UPDATE") {
          const change = presences?.observe(type, data);
          if (change) sharedFeed?.push("shared", change, presences!);
          return;
        }
        presences?.observe(type, data);
        voice?.dispatch(config.discord.applicationId, type, data);
        const done = handle(type, data);
        handling.add(done);
        void done.finally(() => handling.delete(done));
      });
      // A fresh session (not a resume): Discord dropped the app from voice in that shard's servers, so their calls join again.
      shared.on("ready", (_data: unknown, shard: number) => voice?.identified(config.discord.applicationId, (guild: string) => shardOf(guild, shared.shards[0]?.total ?? 1) === shard));
      shared.on("resuming", (shard: number) => console.log(JSON.stringify({ type: "gateway_resuming", shard })));
      shared.on("fatal", (code: number) => {
        console.error(JSON.stringify({ type: "gateway_fatal", code, intents }));
        void opsEvent(db, "gateway_fatal", "shared", { code, intents }, config.node);
        // 4014: Discord took a privileged intent away (past its review line, unapproved). Reconnect without it, so the
        // bots keep hearing mentions, DMs, reactions and servers rather than the whole gateway going dark. Every shard
        // closes alike, so the first one reconnects them all; each retry asks for fewer intents, so this ends.
        if (code !== 4014 || !accepting || sharedGateways.get(unit) !== shared || dropping) return;
        dropping = true;
        void (async () => {
          const flags = await readFlags();
          const next = withoutRefusedIntent(intents) & (flags === null ? ~0 : sharedIntents(flags, sharedPresence));
          if (next === intents) return;
          console.error(JSON.stringify({ type: "gateway_intents_dropped", from: intents, to: next }));
          intents = next;
          for (const [held, old] of [...sharedGateways]) {
            old.stop();
            await connect(held, unitShards.get(held) ?? {});
          }
        })().catch(error => console.error(JSON.stringify({ type: "gateway_reconnect_failed", error: (error as Error).message })))
          .finally(() => { dropping = false; });
      });
      // One line per connection change (rare), so whether the shared app's gateway is connected is visible in the logs.
      shared.on("ready", (_data: unknown, shard: number) => console.log(JSON.stringify({ type: "gateway_ready", shard, intents })));
      shared.on("resumed", (shard: number) => console.log(JSON.stringify({ type: "gateway_resumed", shard })));
      shared.on("closed", (code: number, shard: number) => {
        console.log(JSON.stringify({ type: "gateway_closed", shard, code }));
        if (accepting) void opsEvent(db, "gateway_closed", "shared", { shard, code }, config.node);
      });
      shared.on("stalled", (shard: number) => {
        console.error(JSON.stringify({ type: "gateway_stalled", shard }));
        void opsEvent(db, "gateway_stalled", "shared", { shard }, config.node);
      });
      await shared.start();
    };
    if (!leases) await connect("all", shards);
    else {
      // Every gateway node leases the same units: Discord's recommended shard count when it started (or totalShards).
      // Nodes that started either side of a change of it hold both counts' shards until the next deploy: their events
      // are received twice, and run once (the inbox).
      const total = shards.totalShards ?? (await rest.get<{ shards: number }>("/gateway/bot", { essential: true })).shards;
      const units = [...Array(total).keys()].map(shard => `${SHARED_UNIT}${shard}/${total}`);
      const tick = async () => {
        const plan = await leases.plan(SHARED_UNIT, units);
        let changed = false;
        for (const [unit, shared] of [...sharedGateways]) {
          if (plan.hold.has(unit)) continue;
          sharedGateways.delete(unit);
          changed = true;
          // Given: closed resumably, its session saved before the lease goes, so the node it prefers resumes it.
          if (plan.give.has(unit)) {
            await shared.handoff().catch(error => console.error(JSON.stringify({ type: "gateway_handoff_failed", unit, error: (error as Error).message })));
            await leases.release([unit]);
            console.log(JSON.stringify({ type: "gateway_given", unit }));
          } else {
            shared.stop();
            console.error(JSON.stringify({ type: "gateway_lost", unit }));
          }
        }
        for (const unit of plan.hold) {
          if (sharedGateways.has(unit) || !accepting) continue;
          changed = true;
          console.log(JSON.stringify({ type: "gateway_taken", unit }));
          await connect(unit, { totalShards: total, shardIds: [Number(unit.slice(SHARED_UNIT.length).split("/")[0])] }).catch(error => {
            // Tried again next tick, under the same lease.
            sharedGateways.get(unit)?.stop();
            sharedGateways.delete(unit);
            console.error(JSON.stringify({ type: "gateway_take_failed", unit, error: (error as Error).message }));
          });
        }
        if (changed) await registerGateways();
      };
      const loop = () => {
        sharedTick = tick().catch(error => console.error(JSON.stringify({ type: "gateway_lease_failed", error: (error as Error).message })))
          .finally(() => { if (accepting) { sharedTimer = setTimeout(loop, leaseTickMs); sharedTimer.unref(); } });
      };
      loop();
      await sharedTick;
    }
  }
  bootPhase("shared_gateway_started");
  // Bring-your-own apps' connections live with the shared app's shard 0, so exactly one node holds them; leased, each
  // gateway node holds its share.
  let appGateways: AppGateways | undefined;
  const registerGateways = () => voice ? voice.register() : registerGateway(db, config.node, gateway.shards, Boolean(appGateways));
  const { run: runAppGateways, ...appGatewayOptions } = config.appGateways ?? {};
  if (apps && (runAppGateways ?? (leased || (config.discord.gateway !== false && (config.discord.gateway?.shardIds ?? [0]).includes(0))))) {
    // Before any GUILD_CREATE: own-app bots in servers they aren't placed in yet get every channel there (or stay out
    // where their owner took them out), each logged (auto_bound, reason backfill). A failure leaves them for next start.
    await placeUnplaced(db, directory)
      .then(placed => console.log(JSON.stringify({ type: "auto_bound_backfill", ...placed })))
      .catch(error => console.error(JSON.stringify({ type: "auto_bound_backfill_failed", error: (error as Error).message })));
    appGateways = new AppGateways({ apps, directory, dispatch, threads, inbox: (key, events) => inbox.submit(key, events), sessions: gatewayState, presenceBudget,
      unheard: (bot, guild, channel) => recordUnheard(db, bot, guild, channel), bots: botMessages,
      // Leased, a reconcile is also how this node takes apps another drained or gave: every lease tick.
      ...(leases ? { leases, intervalMs: leaseTickMs } : {}), ...appGatewayOptions,
      ...(voice ? { voice: { dispatch: (app: string, type: string, data: unknown) => voice.dispatch(app, type, data), identified: (app: string) => voice.identified(app) } } : {}) });
    voice?.attachApps(appGateways);
    appGateways.start();
    started.push(() => appGateways!.stop());
  }
  // Where other nodes send their bots' joins and presence reads: the Discord connections this node holds.
  await registerGateways();
  // Claimed schedules and alarms run through the inbox: a repeating schedule's run by its time (and guild when scoped), an alarm by its claim.
  const scheduler = new Scheduler(schedules, event => {
    const key = event.once
      ? `alarm:${event.claim}`
      : event.guild
        ? `schedule:${event.bot}:${event.guild}:${event.name}:${event.scheduledAt}`
        : `schedule:${event.bot}:${event.name}:${event.scheduledAt}`;
    return config.schedulerJitter !== false && event.jitterMs ? inbox.enqueue(key, [event], event.jitterMs) : inbox.submit(key, [event]);
  }, config.schedulerTickMs);
  scheduler.start();
  feeds.start();
  started.push(() => { void feeds.stop(); });
  serverProfiles?.start();
  serverCommandWorker?.start();
  inbox.start();
  twitch?.start();
  erlcFeed?.start();
  turns.start();
  builderDm?.start();
  asks?.start();
  const gatewayShards = config.discord.gateway === false ? "none" : leased ? "leased" : config.discord.gateway?.shardIds ? `${config.discord.gateway.shardIds.join(",")}/${config.discord.gateway.totalShards ?? "?"}` : "all";
  // `madeWith`: the made-with line this release adds; while a live node says another (or none: a release from before
  // it said), own apps get the line before (DiscordApps' #madeWithLine).
  await opsEvent(db, "node_started", null, { sha: config.issueReports?.release?.sha ?? null, version: config.issueReports?.release?.version ?? null, gateway: gatewayShards, appGateways: Boolean(appGateways), madeWith: MADE_WITH_LINE }, config.node);
  const smokeTimer = config.smoke && smokeRelease ? setTimeout(() => {
    void runSmoke({ db, agents, ai, bot: config.smoke!.bot, release: smokeRelease, node: config.node })
      .catch(error => console.error(JSON.stringify({ type: "smoke_error", error: (error as Error).message })));
  }, config.smoke.delayMs ?? 10_000) : undefined;
  // Every node runs one; the one holding its lease checks (src/ops/watcher.ts).
  const watcher = new OpsWatcher({
    db, ownership, camelRun: opsCamelRun, credits, paid: config.paid !== undefined, referrals: referrals.options, rewards: rewards.options, node: config.node, team: config.ops?.mcpUsers ?? OPS_MCP_USERS, ...(config.web ? { publicUrl: config.web.publicUrl } : {}),
    mail: alertMail,
    ...(config.ops?.intervalMs ? { intervalMs: config.ops.intervalMs } : {}),
    external: {
      // camelRun's meter per day and model, kept for the spend tool; the month's spend is summed from it.
      usage: days => opsCamelRun.usage(days),
      busyAgents: () => opsCamelRun.busyAgents(),
      appReach: async () => {
        const app = await rest.get<{ approximate_guild_count?: number; approximate_user_install_count?: number; approximate_user_authorization_count?: number; bot?: { public_flags?: number } }>("/applications/@me");
        if (typeof app.approximate_guild_count !== "number") throw new Error("Discord's application has no approximate_guild_count");
        const count = (value: unknown) => (typeof value === "number" ? value : null);
        // The bot user's VERIFIED_BOT flag (1 << 16): Discord verified the app, and its 100-server cap is gone.
        const verified = typeof app.bot?.public_flags === "number" ? (app.bot.public_flags & (1 << 16)) !== 0 : null;
        return { guilds: app.approximate_guild_count, userInstalls: count(app.approximate_user_install_count), userAuthorizations: count(app.approximate_user_authorization_count), verified };
      },
      ...(config.ops?.camelRunCapUsd ? { capUsd: config.ops.camelRunCapUsd } : {}),
    },
    servers: signal => refreshServers(db, { shared: rest, signal, ...(apps ? { apps } : {}) }),
    ...(healer ? { heal: (signal: AbortSignal) => healer!.round(signal) } : {}),
  });
  if (config.ops?.watch !== false) watcher.start();
  // Never on publish: a model call must not slow or fail one. Its own lease, so it never holds up the watcher's rounds.
  // The bots' model too (BOT_MODEL): the profiler uses it when it is GPT-6 Luna (src/ops/profiler.ts `wantedModels`).
  const profiler = config.profiler
    ? new BotProfiler({ db, ownership, objects: config.objects, ...camelRunConfig, ...(config.camelRun.botModel ? { botModel: config.camelRun.botModel } : {}), ...config.profiler })
    : undefined;
  profiler?.start();
  // The category graph of what people ask for: its own lease, and its own month's cap.
  categories?.start();
  if (config.ownerNotices?.watch !== false) ownerNotices?.start();
  templateUpdatesSweep?.start();
  referrals.start();
  rewards.start();
  creators.start();
  freeTier.start();
  if (config.paid?.watch !== false) purchases?.start();
  madeWithOff?.start();
  // Help requests' emails a node stored but didn't send (it stopped, or the send failed): every node looks, now and on
  // a timer; each email is claimed, so one node sends it.
  help?.start();
  if (config.triage?.spend !== false) triage?.start();
  activityLaunch.start();
  // Which bot sent each message is kept 30 days: replies to older messages no longer route by it.
  const prune = setInterval(() => {
    void (directory as Partial<PgBotDirectory>).pruneSent?.(SENT_RETENTION_MS)
      .catch(error => console.error(JSON.stringify({ type: "prune_sent_failed", error: (error as Error).message })));
    // Done keys (and what given-up events held) last at most a day: 23 hours, plus up to this hourly tick.
    void db.query("delete from webhook_budgets where day < current_date - 1").catch(() => {});
    void pruneTransferLimits(db).catch(error => console.error(JSON.stringify({ type: "transfer_limits_prune_failed", error: (error as Error).message })));
    void inbox.prune(23 * 3600_000)
      .catch(error => console.error(JSON.stringify({ type: "prune_inbox_failed", error: (error as Error).message })));
    void v2?.sweepRecordings().catch(error => console.error(JSON.stringify({ type: "voice_v2_recording_sweep_failed", error: (error as Error).name })));
    void gatewayState.prune(24 * 3600_000)
      .catch(error => console.error(JSON.stringify({ type: "prune_gateway_events_failed", error: (error as Error).message })));
    // Authorizations unused for 30 days, or given to an app the bot has left (src/discord/authorizations.ts).
    void authorizations?.sweep()
      .then(gone => { if (gone) console.log(JSON.stringify({ type: "authorizations_swept", gone })); })
      .catch(error => console.error(JSON.stringify({ type: "authorizations_sweep_failed", error: (error as Error).message })));
    void sweepActivities(db)
      .then(gone => { if (gone.sessions || gone.launches || gone.instances) console.log(JSON.stringify({ type: "activity_swept", ...gone })); })
      .catch(error => console.error(JSON.stringify({ type: "activity_sweep_failed", error: (error as Error).message })));
  }, 3600_000);
  prune.unref();
  // ctx.ai's counts, a minute at a time, for the watcher's ai_calls_failing; and the OAuth steps' once their hour is over.
  const flushStats = () => {
    void aiStats.flush(db, config.node).catch(error => console.error(JSON.stringify({ type: "ai_stats_failed", error: (error as Error).message })));
    void oauthCounts.flush();
    void fetchHosts.flush(db).catch(error => console.error(JSON.stringify({ type: "fetch_hosts_flush_failed", error: (error as Error).message })));
    void flushLimitHits(db, config.node);
    void flushDiscordRequests(db, config.node, config.az ?? null);
  };
  const aiStatsTimer = setInterval(() => {
    flushStats();
  }, 60_000);
  const journeyTimer = journey ? setInterval(() => { void journey!.safely(() => journey!.retryPending()); }, 60_000) : null;
  journeyTimer?.unref();
  aiStatsTimer.unref();
  let filesSweptAt = 0;
  const previewAlarms = setInterval(() => {
    void fireAlarms?.().catch(error => console.error(JSON.stringify({ type: "preview_alarms_failed", error: (error as Error).message })));
    // Hourly: previews' files past their week go.
    if (previewFiles && Date.now() - filesSweptAt > 3600_000) {
      filesSweptAt = Date.now();
      void previewFiles.sweep().catch(error => console.error(JSON.stringify({ type: "preview_files_sweep_failed", error: (error as Error).message })));
    }
  }, config.previewAlarmsTickMs ?? 5_000);
  previewAlarms.unref();
  // Shared bots' briefs (src/api/bot-managers.ts) a lost node was following: their answers still reach their people.
  const managerSweep = sweepManagers ? setInterval(() => {
    void sweepManagers!().catch(error => console.error(JSON.stringify({ type: "manager_sweep_failed", error: (error as Error).message })));
  }, config.managerSweepMs ?? 30_000) : null;
  managerSweep?.unref();
  // Local end-user credits: expire due lots every 5 minutes and settle tracked v2 builder runs every 30 seconds.
  const creditLotsTimer = setInterval(() => {
    void credits.expireDue().catch(error => console.error(JSON.stringify({ type: "local_credit_expire_failed", error: (error as Error).message })));
  }, 5 * 60_000);
  creditLotsTimer.unref();
  const creditV2RunsTimer = config.builderV2Tenant ? setInterval(() => {
    void credits.sweepV2Runs(v2RuntimeUrl(config.builderV2Tenant), config.builderV2Tenant!.apiKey, config.camelRun.fetch)
      .catch(error => console.error(JSON.stringify({ type: "local_credit_v2_sweep_failed", error: (error as Error).message })));
  }, 30_000) : null;
  creditV2RunsTimer?.unref();

  // A drain: idle sockets closed now, requests under way answered in full (each says Connection: close) for up to
  // HTTP_DRAIN_MS, then whatever is left cut. A crash cuts at once.
  const closeServer = (graceMs = HTTP_DRAIN_MS) => new Promise<void>(resolve => {
    const cut = setTimeout(() => server.closeAllConnections(), graceMs);
    server.close(() => { clearTimeout(cut); resolve(); });
    if (graceMs > 0) server.closeIdleConnections();
    else server.closeAllConnections();
  });
  const stopTaking = () => {
    pictureCleanup?.stop();
    void pictureWorker?.close();
    creditsSetup?.stop();
    watcher.stop();
    profiler?.stop();
    categories?.stop();
    ownerNotices?.stop();
    templateUpdatesSweep?.stop();
    referrals.stop();
    rewards.stop();
    creators.stop();
    freeTier.stop();
    purchases?.stop();
    madeWithOff?.stop();
    triage?.stop();
    accepting = false;
    dispatcher.draining = true;
    clearInterval(prune);
    activityLaunch.stop();
    clearInterval(nodesTimer);
    clearTimeout(sharedTimer);
    clearInterval(previewAlarms);
    if (managerSweep) clearInterval(managerSweep);
    if (creditLotsTimer) clearInterval(creditLotsTimer);
    if (creditV2RunsTimer) clearInterval(creditV2RunsTimer);
    clearInterval(aiStatsTimer);
    if (journeyTimer) clearInterval(journeyTimer);
    flushStats();
    scheduler.stop();
    void feeds.stop();
    serverProfiles?.stop();
    serverCommandWorker?.stop();
    inbox.stop();
    twitch?.stop();
    erlcFeed?.stop();
    asks?.stop();
  };
  return {
    node: config.node, url, db, credits, referrals, rewards, creators, directory, copies, dispatcher, versions, scheduler, release, ...(analytics ? { analytics } : {}), ...(creditsSetup ? { creditsConfigured: creditsSetup.done } : {}), ...(paidCredits ? { paidCredits } : {}), ...(purchases ? { purchases } : {}), ...(serverProfiles ? { serverProfiles } : {}), agents, turns, watcher, ...(ownerNotices ? { ownerNotices } : {}), ...(templateUpdates ? { templateUpdates } : {}), ...(reports ? { reports } : {}), ...(help ? { help } : {}), ...(builderDm ? { builderDm } : {}), ...(asks ? { asks } : {}), dms, dmChat,
    async drain() {
      clearTimeout(smokeTimer);
      const started = Date.now();
      stopTaking();
      await feeds.stop();
      const phase = (phase: string) => console.log(JSON.stringify({ type: "drain_phase", node: config.node, phase, ms: Date.now() - started }));
      phase("started");
      // Leased: no longer chosen for any connection, and any take under way finished, before the handoff.
      await leases?.leave().catch(error => console.error(JSON.stringify({ type: "gateway_leave_failed", error: (error as Error).message })));
      await sharedTick;
      await v2?.close();
      // Resumable, so the next node to start the shared app's shards resumes them and misses nothing. Each lease goes as
      // soon as its session is saved, for the other gateway nodes to take at their next tick; the messages still being
      // handled here finish after (below). Waiting for them first kept a node's every connection closed for 32 s behind
      // one own app's backlog (2026-11-10).
      const release = (units: string[]) => leases?.release(units).catch(error => console.error(JSON.stringify({ type: "gateway_release_failed", error: (error as Error).message })));
      await Promise.all([
        ...[...sharedGateways].map(async ([unit, shared]) => {
          await shared.handoff().catch(error => console.error(JSON.stringify({ type: "gateway_handoff_failed", unit, error: (error as Error).message })));
          await release([unit]);
        }),
        // Bring-your-own apps' too, each under its app and token.
        appGateways?.handoff().catch(error => console.error(JSON.stringify({ type: "app_gateway_handoff_failed", error: (error as Error).message }))),
      ]);
      sharedGateways.clear();
      // The next nodes gather the presence changes Discord sends them.
      sharedFeed?.stop();
      // Every session saved: the apps' leases, and any other left.
      await leases?.releaseAll().catch(error => console.error(JSON.stringify({ type: "gateway_release_failed", error: (error as Error).message })));
      phase("gateways_released");
      await Promise.allSettled([...handling, ...voice?.running ?? [], ...(appGateways ? [appGateways.settled()] : [])]);
      // A servers refresh under way stops at its next request (stopTaking), before the pool it writes to closes.
      await watcher.settled();
      // The category graph's call too: its batch's write must land before the pool closes (a prompt already paid for).
      await categories?.settled();
      await healer?.close();
      // Its turns go to the other nodes at once; their streams go on from their rows.
      await turns!.stop();
      // Picks being delivered, before camel-builder's DMs held for the next one go (its stop).
      await asks?.settled();
      await builderDm?.stop();
      await Promise.allSettled([...inbox.running]);
      await Promise.allSettled([...dispatcher.running]);
      await closeServer();
      // The OAuth steps' hour so far, as soon as no request can count more: the next node starts its own.
      await oauthCounts.close();
      // What DM clicks set off after their answer (a Chat in DMs click hands its event to the inbox once the DM is open).
      await dmChat.settled();
      phase("work_finished");
      // And whatever an interaction answered just before the server closed submitted.
      await Promise.allSettled([...inbox.running, ...dispatcher.running]);
      // Paid credits' rounds under way (none starts after stopTaking, a purchase event included), and the wallets a plan's
      // start or end sent to be read again, while this node still holds their leases.
      await referrals.settled();
      await rewards.settled();
      await creators.settled();
      await freeTier.settled();
      await purchases?.settled();
      await madeWithOff?.settled();
      await fetchHosts.flush(db).catch(error => console.error(JSON.stringify({ type: "fetch_hosts_flush_failed", error: (error as Error).message })));
      // Snapshots first, so the next owner of each bot replays little.
      await store.close();
      await ownership.close();
      reports?.close();
      help?.close();
      await reports?.settled();
      await help?.settled();
      await dms.settled();
      await testServers.settled();
      await opsEvent(db, "drain", null, { ms: Date.now() - started }, config.node);
      registerVersionBlobStore(db, null);
      registerClickHouseReader(db, null);
      if (analytics) {
        registerOpsAnalyticsSink(db, null);
        await analytics.drain();
      }
      if (!config.pool) pool.close?.();
      if (ownsPool) await db.end();
    },
    async crash() {
      registerVersionBlobStore(db, null);
      registerClickHouseReader(db, null);
      if (analytics) {
        registerOpsAnalyticsSink(db, null);
        analytics.stop();
      }
      await v2?.close();
      clearTimeout(smokeTimer);
      stopTaking();
      await feeds.stop();
      // The OAuth steps' hour so far: logged at once, its event written if the database still takes it.
      void oauthCounts.close();
      turns!.crash();
      await builderDm?.crash();
      for (const shared of sharedGateways.values()) shared.stop();
      appGateways?.stop();
      ownership.stop();
      reports?.close();
      help?.close();
      await closeServer(0);
      for (const guest of [...openGuests]) guest.end();
      await store.close();
      await healer?.close();
      if (!config.pool) basePool.close?.();
    },
  };
}

/**
 * Publish this node's rate against the shared app's global REST limit, and read the other live nodes' (a second each).
 * A node that hasn't published in 15 s (one from before this, or stuck) counts as an even split of `limit` among the
 * live nodes.
 */
export async function shareRestRate(db: pg.Pool, node: string, rate: number, limit: number): Promise<number[]> {
  const { rows } = await db.query<{ rate: number }>(`
    with mine as (update app_nodes set rest_per_second = $2, rest_at = now() where node = $1)
    select case when a.rest_at > now() - interval '15 seconds' then a.rest_per_second else $3::real / (count(*) over () + 1) end as rate
    from nodes n left join app_nodes a using (node) where n.expires_at > now() and n.node <> $1`, [node, rate, limit]);
  return rows.map(row => Number(row.rate) || 0);
}

/** How long a node's idle keep-alive sockets stay open: past the load balancer's idle timeout (120 s, alb.tf). */
export const HTTP_KEEP_ALIVE_MS = 125_000;
/** How long a draining node's server answers the requests under way before cutting them (the drain's last step). */
export const HTTP_DRAIN_MS = 10_000;

/** Discord's global limit for the shared app's token, a second (shared by every node: globalAllowance). */
const DISCORD_GLOBAL_PER_SECOND = 50;

/** The longest wait between tries at configuring end-user credits while camelRun refuses (startCredits). */
export const CREDITS_RETRY_MAX_MS = 5 * 60_000;

/**
 * As a node starts: camelRun's end-user credits configured (credits.configure), then this
 * environment's triage agent, if there is one, set to spend from its own bucket (its allowance is its cap). In the
 * background: the node serves meanwhile, since every node writes the same settings (the tenant's are most likely
 * already in place), and a node that could not start while camelRun is down would only add an outage of its own. Tried
 * again with backoff (1 s doubling, at most CREDITS_RETRY_MAX_MS) until it is done; each failure is logged and recorded
 * (ops event end_user_credits_unconfigured, the watcher's `end_user_credits` alarm) until a success clears it.
 */
export function startCredits(credits: EndUserCredits, publicUrl: string | undefined, db: pg.Pool, node: string, retryMs = 1_000): { stop(): void; done: Promise<void> } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;
  const wait = (ms: number) => new Promise<void>(resolve => { wake = resolve; timer = setTimeout(resolve, ms); timer.unref(); });
  const done = (async () => {
    for (let attempt = 1; !stopped; attempt++) {
      try {
        await credits.configure();
        if (attempt > 1) await opsEvent(db, "end_user_credits_configured", null, { attempts: attempt }, node);
        break;
      } catch (error) {
        const status = (error as { status?: number }).status ?? null;
        const delay = Math.min(CREDITS_RETRY_MAX_MS, retryMs * 2 ** Math.min(attempt - 1, 20));
        console.error(JSON.stringify({ type: "end_user_credits_configure_failed", attempt, status, retryInMs: delay, error: (error as Error).message }));
        await opsEvent(db, "end_user_credits_unconfigured", null, { attempt, status, error: clipError(error) }, node);
        await wait(delay);
      }
    }
  })();
  return { stop() { stopped = true; clearTimeout(timer); wake?.(); }, done };
}
