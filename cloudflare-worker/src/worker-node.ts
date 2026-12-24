/**
 * Pure Cloudflare Workers + Durable Objects control-plane runtime for camel-bots.
 *
 * Full production parity (`createApi`, `Dispatcher`, `opsHandler`, `agentToolsHandler`,
 * `Webhooks`, `PagePictures`, `Bots`, `Builder`, `Auth`, `OAuth`, `Credits`, `Purchases`,
 * `DiscordApps`, `Personas`, `BotAuthorizations`, `BotSecrets`, `PreviewFiles`, `CamelRunAi`,
 * `BotAgents`) with:
 * - ZERO containers (voice calls proxy to dedicated right-sized `camel-bots-voice` service)
 * - ZERO native Node/voice modules (`sharp`, `esbuild`, `child_process`, `ws`,
 *   ZERO `@discordjs/voice` / `werift` / `davey`
 *
 * Subsystems wired:
 * - Hyperdrive Postgres (`createPool` over `env.HYPERDRIVE.connectionString`)
 * - Native R2 object stores (`R2ObjectStore` over `env.BLOBS` and `env.PICTURES`)
 * - Zero-hop `BotShardDO` runtime (`CfWorkerdClient` / `CfWorkerdExec` + `WorkerdBotStore`)
 * - Pure-JS TypeScript bundler & typechecker (`WorkerBuilds`)
 * - Pure-JS PNG encoder & SVG renderer hook (`cf-image-render.ts` -> `registerImageRenderer`)
 * - Native Cloudflare Images picture redraw (`createCloudflareImagesRedraw` over `env.IMAGES`)
 * - Pure AES-256-GCM token vault (`WorkerAesTokenVault`, byte-compatible with `LocalTokenVault`)
 * - Pure Cloudflare Email Sending REST mailer (`createWorkerMailer`)
 * - Cloudflare Workers Analytics Engine (`CfAnalyticsClient` + `AnalyticsSink` + OLAP reader)
 * - Full `Dispatcher` (`src/app/dispatcher.ts` + `src/runtime/run.ts` host RPC bridge)
 * - Full `createApi` + `opsHandler` + `createOpsMcp` + `agentToolsHandler` + `Webhooks` + `Twitch`
 * - Discord Interactions Ed25519 verification & routing (`createInteractionHandler` / `createAppInteractionHandler`)
 * - Unified Discord Gateway orchestration (`GatewayWorkflow` + Hibernating `GatewayControlDO`)
 * - Voice Service Binding proxy (`env.VOICE_SERVICE` -> `camel-bots-voice`)
 * - Static SPA asset fallback (`env.ASSETS`)
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createPool, transaction, type Db } from "../../src/db.ts";
import { pruneTransferLimits } from "../../src/app/transfer-schema.ts";
import { R2ObjectStore, type R2BucketLike } from "../../src/storage/r2-object-store.ts";
import { Ownership, WorkerdBotStore, type BotStoreLike } from "../../src/storage/index.ts";
import { CfWorkerdClient, CfWorkerdExec, type ServiceBindingFetcher } from "../../src/runtime/cf-workerd-client.ts";
import { WorkerBuilds, codeOf } from "../../src/runtime/cf-build.ts";
import { registerDefaultBuilds } from "../../src/runtime/build.ts";
import { createCloudflareImagesAssetRedraw, createCloudflareImagesRedraw, type CloudflareImagesBinding } from "../../src/runtime/cf-pictures.ts";
import {
  createCfSvgRenderer,
  encodeRgbaToPng as encodeRgbaToPngPure,
  type SvgRendererServiceBinding,
} from "../../src/runtime/cf-image-render.ts";
import { registerImageRenderer } from "../../src/runtime/image-render.ts";
import type { CodeExecutor, WorkerdClient } from "../../src/runtime/index.ts";
import {
  AnalyticsSink,
  CfAnalyticsClient,
  cfAnalyticsConfigFromEnv,
  registerClickHouseReader,
} from "../../src/analytics/index.ts";
import type { AnalyticsEngineDatasetLike } from "../../src/analytics/cf-ae.ts";
import { flushLimitHits, opsEvent, registerOpsAnalyticsSink, routeOf } from "../../src/ops/events.ts";
import { recordCapObserved, type CapObservation } from "../../src/storage/cap-observed.ts";
import { takeDiscordResponses } from "../../src/discord/invalid-requests.ts";
import { createBotLimitsSync, createBotLimitsSyncState } from "./bot-limits-do.ts";
import { deleteBatched, PRUNE_BATCH } from "../../src/storage/batched-delete.ts";
import { sweepActivities } from "../../src/api/activity.ts";
import { createPublicRequestLimiter } from "./public-rate-limit-do.ts";
import { ACTIVITY_CSP, ASSET_NAME } from "../../src/app/activity-csp.ts";
import { registerVersionBlobStore } from "../../src/app/version-blobs.ts";
import {
  ASK_PREFIX,
  BotRoles,
  CommandRegistrar,
  DM_PREFIX,
  DiscordApps,
  DiscordRest,
  DmAsks,
  DmChat,
  DmCounts,
  HostError,
  InteractionType,
  MessageFlags,
  Personas,
  PgBotDirectory,
  PgGatewayState,
  ResponseType,
  SendLimiter,
  ServerProfiles,
  ThreadMap,
  appInstallUrl,
  botCommand,
  createAppInteractionHandler,
  createInteractionHandler,
  createLimiter,
  deleteLimiter,
  dmLimiter,
  joinLimiter,
  leaveGuild,
  moderationLimiter,
  pingLimiter,
  releaseBot,
  sharedIntents,
  type BotMessageOptions,
  type BuilderVia,
  type RawMessage,
  type RequestOptions,
  type TokenVault,
} from "../../src/discord/index.ts";
import { AppDmStops, configureDmStops } from "../../src/discord/dm-stops.ts";
import { discordFailure, type CommandsProblem, type ReadyAppCacheEntry } from "../../src/discord/apps.ts";
import { createDirectoryHotCache, type DirectoryHotCache } from "../../src/discord/pg-directory.ts";
import { registrationDetail, syncAppCommands } from "../../src/discord/commands.ts";
import { byBot } from "../../src/discord/hear-bots.ts";
import { recordUnheard } from "../../src/discord/reach.ts";
import { DiscordTimeoutError } from "../../src/discord/rest.ts";
import { BotAuthorizations } from "../../src/discord/authorizations.ts";
import { createActivityLaunch, type ActivityState } from "../../src/discord/activity-launch.ts";
import { createCamelHandler, type CamelSubcommand } from "../../src/discord/camel/index.ts";
import { addCommand, removeCommand, type ChannelBots } from "../../src/discord/camel/channels.ts";
import { createCommand } from "../../src/discord/camel/create.ts";
import { helpCommand } from "../../src/discord/camel/help.ts";
import { inviteCommand } from "../../src/discord/camel/invite.ts";
import { channelAs, postAsBot } from "../../src/discord/post-as.ts";
import {
  BUILDER,
  addressedOnly,
  dmEvent,
  hearsMessages,
  routeAppMessage,
  routeDm,
  routeMessage,
} from "../../src/discord/messages.ts";
import { isSnowflake, type RawInteraction } from "../../src/discord/api.ts";
import {
  MEMBER_TYPES,
  MESSAGE_CHANGE_TYPES,
  REACTION_TYPES,
  routeAppMember,
  routeAppMessageChange,
  routeAppReaction,
  routeMember,
  routeMessageChange,
  routeReaction,
  type RawMemberEvent,
  type RawMessageDelete,
  type RawMessageUpdate,
  type RawReaction,
} from "../../src/discord/guild-events.ts";
import {
  VoiceStates,
  routeAppAudit,
  routeAppBoost,
  routeAppVoice,
  routeAudit,
  routeBoost,
  routeVoice,
  type RawAuditLogEntry,
  type RawVoiceState,
  type VoiceChange,
} from "../../src/discord/server-events.ts";
import {
  appGuildEvent,
  appGuildInstalled,
  appGuildPlaced,
  appGuildRemoved,
  guildDetails,
  logAutoBound,
} from "../../src/discord/guilds.ts";
import { channelVisibility } from "../../src/discord/visibility.ts";
import {
  PresenceBudget,
  routeAppPresence,
  routePresence,
  type PresenceChange,
} from "../../src/discord/presences.ts";
import { OVER_GATEWAY, codeGrantDetail } from "../../src/discord/app-gateways.ts";
import { bioTestFromEnv } from "../../src/discord/bio-test.ts";
import { breakerLimits } from "../../src/discord/breaker.ts";
import { VersionBundleCache, Versions, type VersionMetadata } from "../../src/app/versions.ts";
import { peekPurchasesSchema, primePurchasesSchema } from "../../src/app/creator-sql.ts";
import type { RouteCheckResult } from "../../src/app/dispatcher.ts";
import { autoUpdatesBatchFromEnv, autoUpdatesFromEnv, templateUpdatesOrOff, type TemplateUpdates } from "../../src/templates/update.ts";
import { TemplateUpdatesSweep } from "../../src/templates/update-sweep.ts";
import { Schedules, skippedTicks, type SkippedTicks } from "../../src/app/schedules.ts";
import { limitHit } from "../../src/ops/limit-hits.ts";
import { nextCron, parseCron } from "../../src/app/cron.ts";
import { Webhooks } from "../../src/app/webhooks.ts";
import { Feeds } from "../../src/app/feeds.ts";
import { FEED_LIMITS } from "../../src/app/feed-parser.ts";
import { Outbound } from "../../src/app/outbound.ts";
import {
  hasBundledTemplates,
  registerBundledTemplates,
  type BundledTemplates,
} from "../../src/templates/assemble.ts";
import { FetchHosts } from "../../src/ops/fetch-hosts.ts";
import { BotSecrets } from "../../src/app/bot-secrets.ts";
import { CamelRun, monthTotal } from "../../src/app/camelrun.ts";
import {
  DEFAULT_GPT_COST_MULTIPLIER,
  EndUserCredits,
  parseGptCostMultiplier,
} from "../../src/app/credits.ts";
import { CreditLedger } from "../../src/app/credit-ledger.ts";
import { parseCreditSkus, type PaidCredits } from "../../src/app/credit-skus.ts";
import { StripePurchases } from "../../src/app/stripe-purchases.ts";
import { StripeClient, parseStripePrices } from "../../src/app/stripe-client.ts";
import { TierGates } from "../../src/app/tier-gates.ts";
import { parseRolloutMode, type TierRolloutMode } from "../../src/shared/tiers.ts";
import { Purchases } from "../../src/app/purchases.ts";
import { BuilderDm } from "../../src/app/builder-dm.ts";
import { MadeWithOff } from "../../src/app/made-with-off.ts";
import { Referrals, type ReferralMode } from "../../src/app/referrals.ts";
import { DEFAULT_REFERRALS } from "../../src/ops/referrals-report.ts";
import { Rewards } from "../../src/app/rewards.ts";
import { DEFAULT_REWARDS } from "../../src/shared/rewards.ts";
import { Creators } from "../../src/app/creators.ts";
import { CREATOR_ROLE, DEFAULT_CREATORS_MODE, type CreatorsMode } from "../../src/shared/creators.ts";
import { FREE_TIER } from "../../src/shared/free-tier.ts";
import { SCAN_LOGIN_HEADERS, SCAN_LOGIN_PATH } from "../../src/api/scan-login-shared.ts";
import { AiCallStats, CamelRunAi } from "../../src/app/ai.ts";
import { BotAgents, type PreviewTurn } from "../../src/app/agents.ts";
import { Turns } from "../../src/app/turns.ts";
import { ErlcFeed } from "../../src/app/erlc-feed.ts";
import { PreviewRuns } from "../../src/app/preview-runs.ts";
import { PreviewFiles } from "../../src/app/preview-files.ts";
import { PgServerCopies } from "../../src/app/server-copy.ts";
import { PreviewServer } from "../../src/app/preview-server.ts";
import { TestServerCounts } from "../../src/app/test-server-counts.ts";
import { Dispatcher, type BotTierCacheEntry, type Dispatched, type DispatcherOptions } from "../../src/app/dispatcher.ts";
import { INBOX_LIMITS } from "../../src/app/inbox.ts";
import { builderV2TenantFromEnv, v2RuntimeUrl, type BuilderV2Tenant } from "../../src/app/builder-v2.ts";
import {
  TWITCH_OFF_RELEASE,
  TWITCH_WEBHOOK_PATH,
  Twitch,
  TwitchApi,
  twitchFromEnv,
} from "../../src/app/twitch.ts";
import { Roblox } from "../../src/app/roblox.ts";
import { RobloxLinks } from "../../src/app/roblox-links.ts";
import { Erlc } from "../../src/app/erlc.ts";
import { Bans } from "../../src/app/bans.ts";
import { MigrationRepair } from "../../src/app/migration-repair.ts";
import { AlarmRepair } from "../../src/app/alarm-repair.ts";
import { SourceRepair } from "../../src/app/source-repair.ts";
import { createApi, createApiState, type ApiState } from "../../src/api/api.ts";
import { autocompleteConfigFromEnv } from "../../src/api/autocomplete.ts";
import { Auth, migrateSessionCookie, sealWith } from "../../src/api/auth.ts";
import { ClientLimit } from "../../src/api/client-limit.ts";
import { createScanLogin } from "../../src/api/scan-login.ts";
import { OAuth } from "../../src/api/oauth.ts";
import { OAuthCounts } from "../../src/api/oauth-counts.ts";
import { Bots, type BotsDeps } from "../../src/api/bots.ts";
import { changesVia } from "../../src/api/bot-changes.ts";
import {
  BUILDER_LIMITS,
  Builder,
  PRODUCTION_URL,
  builderTemplates,
  builderWeb,
  camelBuilderSkills,
  draftKey,
} from "../../src/api/builder.ts";
import { promptMode } from "../../src/api/guides.ts";
import { camelRunSkillsEnabled, type SyncSkillsResult } from "../../src/api/skills.ts";
import { Drafts } from "../../src/api/drafts.ts";
import { PublicLinks } from "../../src/api/public-links.ts";
import { GuildAccess } from "../../src/api/guild-access.ts";
import { Ideas } from "../../src/api/ideas.ts";
import { TemplateStarts, templateStartsMode } from "../../src/api/template-starts.ts";
import { FrontDoorCounts } from "../../src/api/front-door.ts";
import { FirstUsers, tipsStopUrl } from "../../src/api/first-users.ts";
import { IssueReports } from "../../src/api/issue-reports.ts";
import { ContactEmails } from "../../src/api/contact-email.ts";
import { HELP_TO_DEFAULT, Help } from "../../src/api/help.ts";
import { creatorApplicationEmail, creatorVideoEmail } from "../../src/api/help-emails.ts";
import { PagePictures } from "../../src/api/page-pictures.ts";
import { BotImageAssets } from "../../src/api/image-assets.ts";
import { AGENT_TOOLS_PATH, agentToolsHandler } from "../../src/api/agent-tools.ts";
import { LINK_PATH, robloxLinkPages, type RobloxLinkPages } from "../../src/api/roblox-link.ts";
import { signinClientFromEnv, webSigninClient } from "../../src/api/discord-signin.ts";
import { OPS_ADMIN_MCP_PATH } from "../../src/ops/admin-mcp.ts";
import { oauthOperator, opsHandler } from "../../src/ops/api.ts";
import { OPS_MCP_USERS, createOpsMcp, productionOpsAccess } from "../../src/ops/mcp.ts";
import { BotJourney, signedHeaders } from "../../src/journey/journey.ts";
import { captureCreditDays } from "../../src/ops/money.ts";
import { OpsReadTokens } from "../../src/ops/read-tokens.ts";
import { OwnerNotices, ownerNoticeDm, ownerNoticesFromEnv } from "../../src/ops/owner-notices.ts";
import { FirstUserNotices, camelRunIdeas } from "../../src/ops/first-user-notices.ts";
import { captureBuilderSpend, creditBuilderSpent, saveUsage, usageMonthDays } from "../../src/ops/spend.ts";
import { GITHUB_TOKEN_PATH, TRIAGE_DAILY_USD, TRIAGE_PATH } from "../../src/ops/triage-agent.ts";
import { Triage, type TriageWrites } from "../../src/ops/triage.ts";
import { GitHubApp, type GitHubAppConfig } from "../../src/ops/triage-github.ts";
import { OpsWatcher } from "../../src/ops/watcher.ts";
import { refreshServers } from "../../src/ops/servers.ts";
import { Healer } from "../../src/ops/healer.ts";
import { BuilderHealer } from "../../src/ops/heal-builder.ts";
import { HEAL_BUCKET, type HealMode } from "../../src/ops/heal-verdict.ts";
import {
  opsServersRefreshDue,
  opsTickDue,
  runOpsServersRefresh,
  runOpsTick,
  type OpsServersRefreshResult,
  type OpsTickResult,
} from "../../src/ops/tick.ts";
import { buildMoneyJobs, moneyJobsMode, moneyTickDue, runMoneyTick, type MoneyTickResult } from "../../src/app/money-tick.ts";
import type {
  AgentEvent,
  AuthorizedEvent,
  BotEvent,
  InteractionEvent,
  MemberPresence,
  ScheduleEvent,
  Snowflake,
  VoiceAudioState,
  VoiceRecording,
} from "../../src/types.ts";
import {
  DEFAULT_GATEWAY_APP_BUCKETS,
  SHARDING_REQUIRED_ACTION,
  appBucketName,
  appBucketNameByIndex,
  gatewayBucketIndex,
  partitionAppsByBucket,
  refusedIntentFlagBits,
  sharedBucketName,
  type ActivityType,
  type PersistedFatal,
  type FetcherLike,
  type GatewayDispatchEnvelope,
  type PoolAppSpec,
  type PoolPresenceAnswer,
  type PresenceStatus,
  type WorkflowBindingLike,
} from "./gateway-protocol.ts";
import { createWorkerVoice, staleWorkerVoiceCall, type WorkerVoiceController } from "./worker-voice.ts";
import { createServerCommandWorker, enqueueJoinedGuild, roundJobs, runRound, type WorkerRounds } from "./worker-rounds.ts";
import { syncBuilderSkills } from "./worker-skills.ts";
import {
  WorkerBotChatBreaker,
  createBotChatBreakerState,
  type BotChatBreakerState,
} from "./worker-bot-chat-breaker.ts";
import {
  RequestScope,
  packScheduleQueueJobs,
  runPool,
  sendQueueBatches,
  type QueueMessageBatchLike,
  type InboxWake,
  type QueueProducerLike,
  type ScheduleDispatchItem,
  type WorkerQueueJob,
} from "./request-scope.ts";
import type { GatewayWorkflowParams } from "./gateway-control-do.ts";

// Register pure-Workers PNG encoder & SVG renderer globally so `src/runtime/run.ts` NEVER loads native `sharp`.
registerImageRenderer({
  encodeRgbaToPng: (rgba, width, height) => encodeRgbaToPngPure({ width, height, rgba }),
  renderSvgToPng: (svg, options, internal) => createCfSvgRenderer().renderSvg(svg, options, internal),
});

const WORKER_NODE_NAME = "cf-worker";
/** How long which bot sent each Discord message is kept (`discord_sent`; src/app/node.ts keeps the same 30 days). */
const SENT_RETENTION_MS = 30 * 24 * 3600_000;
/**
 * How long one invocation's heartbeat row in `nodes` lives without renewal (src/storage/ownership.ts). Each invocation
 * joins lazily under its own name (`${sessionId}-inbox`, `-ops`, `-money`, `-servers`, etc.): rows it holds
 * (`event_inbox`, `dm_held`, `bot_owners`) read as held while it lives, and as a dead node's once it is gone. One name
 * for the whole deploy, as before, made every invocation's registration replace the others' sessions.
 *
 * Once joined, `Ownership` (`autoRenew: true`) actively renews its heartbeat every `INVOCATION_HEARTBEAT_MS` (10 s):
 * - Fast requests (<10 s, 99%+ of traffic) issue zero extra renewal queries and drop their `nodes` row in `close()`.
 * - Long-running live invocations (slow handlers, queued bot runs, ops/money/servers ticks) renew continuously with
 *   ~8 retry attempts before fencing (surviving ~75 s transient DB hiccups, matching Node's cadence) so
 *   `claimInboxSweep`, `abandonInboxRows`, and peers never steal their work.
 * - Crashed/evicted invocations (deploy cutover, OOM, CPU limit kill where `close()` never runs) expire within
 *   `INVOCATION_LEASE_MS` (90 s), so the next 1-minute cron tick recovers orphaned events in ~90–150 s — well within
 *   the 14-minute retry budget and Discord's 15-minute slash-command token window.
 */
export const INVOCATION_LEASE_MS = 90_000;
/** Active heartbeat renewal cadence while a joined Worker invocation stays alive (~8 tries before the 81 s fence). */
export const INVOCATION_HEARTBEAT_MS = 10_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const FETCH_COMPAT_INSTALLED = Symbol.for("camel_bots.workers_fetch_compat");
const workerEnvStorage = new AsyncLocalStorage<WorkerEnv>();

function resolveServiceBindingForUrl(input: RequestInfo | URL, env: WorkerEnv | undefined): FetcherLike | null {
  if (!env || (!env.CAMELRUN_V2 && !env.CAMELRUN_INGRESS)) return null;
  let parsed: URL;
  try {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  let camelRunHost = "run.camelai.com";
  if (env.CAMELRUN_URL) {
    try {
      camelRunHost = new URL(env.CAMELRUN_URL).hostname;
    } catch {}
  }
  if (parsed.hostname !== camelRunHost && parsed.hostname !== "run.camelai.com") {
    return null;
  }
  if ((parsed.pathname === "/v2" || parsed.pathname.startsWith("/v2/")) && env.CAMELRUN_V2) {
    return env.CAMELRUN_V2;
  }
  if (env.CAMELRUN_INGRESS) {
    return env.CAMELRUN_INGRESS;
  }
  return null;
}

async function invokeWorkersCompatFetch(
  baseFetch: typeof globalThis.fetch,
  env: WorkerEnv | undefined,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const serviceBinding = resolveServiceBindingForUrl(input, env);
  const wantsError =
    init?.redirect === "error" ||
    (init?.redirect === undefined && input instanceof Request && input.redirect === "error");

  const invoke = (reqInput: RequestInfo | URL, reqInit?: RequestInit): Promise<Response> => {
    if (serviceBinding) {
      const normalized = reqInput instanceof URL ? reqInput.toString() : reqInput;
      return serviceBinding.fetch(normalized, reqInit);
    }
    return baseFetch(reqInput, reqInit);
  };

  if (!wantsError) {
    return invoke(input, init);
  }
  const nextInit: RequestInit = { ...init, redirect: "manual" };
  const nextInput = input instanceof Request && input.redirect === "error" ? new Request(input, nextInit) : input;
  const response = nextInput !== input ? await invoke(nextInput) : await invoke(input, nextInit);
  if (
    REDIRECT_STATUSES.has(response.status) ||
    (response.status >= 300 && response.status < 400 && response.headers.has("location"))
  ) {
    await response.body?.cancel().catch(() => {});
    throw new TypeError(`Unexpected redirect (${response.status})`);
  }
  return response;
}

/**
 * Returns a `fetch` bound directly to `env`'s CamelRun Service Bindings (`CAMELRUN_V2` / `CAMELRUN_INGRESS`),
 * safe for long-lived SSE `ReadableStream` callbacks that execute after `handleWorkerRequest` returns.
 */
export function createEnvFetch(
  env: WorkerEnv,
  baseFetch: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  return (input, init) => invokeWorkersCompatFetch(baseFetch, env, input, init);
}

/**
 * Cloudflare Workers `fetch()` compatibility wrapper:
 * 1. Routes same-zone `run.camelai.com` subrequests through zero-hop Service Bindings
 *    (`env.CAMELRUN_V2` for `/v2/*`, `env.CAMELRUN_INGRESS` otherwise) via `AsyncLocalStorage`,
 *    avoiding Cloudflare same-zone Worker route HTTP 530 errors.
 * 2. Translates `redirect: "error"` (unsupported on Workers) to `redirect: "manual"` and rejects
 *    any 3xx redirect response with a `TypeError`, preserving strict no-redirect SSRF protection.
 */
export function wrapFetchForWorkers(baseFetch: typeof globalThis.fetch): typeof globalThis.fetch {
  if ((baseFetch as unknown as Record<symbol, unknown>)[FETCH_COMPAT_INSTALLED]) {
    return baseFetch;
  }
  const wrapped: typeof globalThis.fetch = (input, init) =>
    invokeWorkersCompatFetch(baseFetch, workerEnvStorage.getStore(), input, init);
  (wrapped as unknown as Record<symbol, unknown>)[FETCH_COMPAT_INSTALLED] = true;
  return wrapped;
}

const rawGlobalFetch: typeof globalThis.fetch | undefined =
  typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined;

if (rawGlobalFetch) {
  globalThis.fetch = wrapFetchForWorkers(rawGlobalFetch);
}

/** Structural subset of Cloudflare `Hyperdrive` binding. */
export interface HyperdriveLike {
  readonly connectionString: string;
}

/** Structural subset of Cloudflare `DurableObjectId`. */
export interface DurableObjectIdLike {
  toString(): string;
  readonly name?: string;
}

/** Structural subset of Cloudflare `DurableObjectStub`. */
export interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** Structural subset of Cloudflare `DurableObjectNamespace`. */
export interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike, options?: { locationHint?: string }): DurableObjectStubLike;
}

/** Hint Eastern North America (`enam`) for new gateway & per-bot DOs so they sit beside Discord's ATL/IAD PoPs. */
const ENAM_LOCATION_HINT = { locationHint: "enam" } as const;

/** Structural subset of Cloudflare `ExecutionContext`. */
export interface WorkerExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

/** Structural subset of Cloudflare `ScheduledController`. */
export interface WorkerScheduledControllerLike {
  readonly cron?: string;
  readonly scheduledTime: number;
}

type WorkerVersionMetadata = { readonly id: string; readonly timestamp: string; readonly tag?: string };

/** Bindings and environment variables for `camel-bots-worker`. */
export interface WorkerEnv {
  HYPERDRIVE?: HyperdriveLike;
  /** The read-only Postgres login (pg_read_all_data, pg_read_all_stats) for the ops MCP's `sql` tool alone; no tool without it. */
  OPS_SQL_HYPERDRIVE?: HyperdriveLike;
  BLOBS?: R2BucketLike;
  PICTURES?: R2BucketLike;
  WORKERD?: ServiceBindingFetcher;
  IMAGES?: CloudflareImagesBinding;
  SVG_RENDERER?: SvgRendererServiceBinding;
  CAMELRUN_V2?: FetcherLike;
  CAMELRUN_INGRESS?: FetcherLike;
  GATEWAY_CONTROL?: DurableObjectNamespaceLike;
  GATEWAY_WORKFLOW?: WorkflowBindingLike<GatewayWorkflowParams>;
  /** One Durable Object per bot: its abuse caps' windows across isolates (bot-limits-do.ts). Unbound: caps are per isolate. */
  BOT_LIMITS?: DurableObjectNamespaceLike;
  /** Atomic public-request budgets shared across isolates and colos, one DO per hashed client/key. */
  PUBLIC_LIMITS?: DurableObjectNamespaceLike;
  /** Dynamic DO Alarm scheduler (`SchedulerDO`) replacing 5-second `schedule_claim` PG polling. */
  SCHEDULER?: DurableObjectNamespaceLike;
  /** Direct Workers Analytics Engine dataset binding (`camel_bots_events`) for 0 ms in-process writes. */
  BOT_EVENTS_AE?: AnalyticsEngineDatasetLike;
  VOICE_SERVICE?: FetcherLike;
  DISPATCH_SERVICE?: FetcherLike;
  JOBS_QUEUE?: QueueProducerLike<WorkerQueueJob>;
  SLOW_QUEUE?: QueueProducerLike<WorkerQueueJob>;
  ASSETS?: FetcherLike;
  CF_VERSION_METADATA?: WorkerVersionMetadata;

  // Non-secret config vars
  PUBLIC_URL?: string;
  PUBLIC_ALIASES?: string;
  BOT_JOURNEY_ENABLED?: string;
  BOT_JOURNEY_SALES_URL?: string;
  BOT_JOURNEY_INTERNAL_USERS?: string;
  CAMELRUN_URL?: string;
  CAMELRUN_MONTHLY_CAP_USD?: string;
  CF_WORKERD_URL?: string;
  CF_WORKERD_SHARDS?: string;
  OBJECT_STORE_BUCKET?: string;
  OBJECT_STORE_REGION?: string;
  OBJECT_STORE_PREFIX?: string;
  OBJECT_STORE_ENDPOINT?: string;
  PAGES_PICTURE_BUCKET?: string;
  PAGES_PICTURE_REGION?: string;
  PAGES_PICTURE_ENDPOINT?: string;
  PAGES_IMAGE_HOST?: string;
  PAGES_ENABLED?: string;
  CF_ANALYTICS_INGEST_URL?: string;
  CF_ANALYTICS_DATASET?: string;
  CF_ANALYTICS_READS?: string;
  CF_EMAIL_SENDING?: string;
  BOT_VERSIONS_S3_ONLY?: string;
  ISSUE_REPORT_FROM?: string;
  HELP_TO?: string;
  OPS_ALERT_TO?: string;
  OPS_READ_TOKEN?: string;
  SCAN_LOGIN_USER?: string;
  SCAN_LOGIN_IPS?: string;
  /** `off` leaves the watcher's rounds, self-healing and the servers' refresh out of the cron (src/ops/tick.ts). */
  OPS_WATCH?: string;
  /** The money jobs (src/app/money-tick.ts): `off`, `dry` (unset: what each round would do, writing nothing) or `on`. */
  MONEY_JOBS?: string;
  /** The commit this version runs (deploy.yml's `--var`): node_started's sha, the health tool's last_deploy. */
  RELEASE_SHA?: string;
  HEAL_MODE?: string;
  TRIAGE?: string;
  TRIAGE_WRITES?: string;
  TRIAGE_DIGEST?: string;
  TRIAGE_REPO?: string;
  TRIAGE_USER_FAULT_BOTS?: string;
  TRIAGE_USER_FAULT_HOURS?: string;
  TRIAGE_SIGNAL_PEOPLE?: string;
  TRIAGE_SIGNAL_HOURS?: string;
  TRIAGE_SIGNAL_QUIET_HOURS?: string;
  TRIAGE_FUNNEL_DROP_PERCENT?: string;
  BOT_MODEL?: string;
  BOT_MODEL_FALLBACK?: string;
  BUILDER_V2_MODEL?: string;
  MANAGER_V2_MODEL?: string;
  BUILDER_VISION_MODEL?: string;
  BUILDER_PROMPT?: string;
  BUILDER_WEB?: string;
  BUILDER_TEMPLATES?: string;
  CAMELRUN_SKILLS?: string;
  GPT_CREDIT_MULTIPLIER?: string;
  DECIDE_DAILY_USD?: string;
  VOICE?: string;
  ELEVENLABS_VOICE?: string;
  BIO_TEST?: string;
  SHARED_PRESENCE?: string;
  /** "off": alarms wait for the 5 s claim jobs instead of a `schedule_claim` job at their second (ALARM_WAKE_WITHIN_MS). */
  SCHEDULE_ALARM_WAKE?: string;
  CREATORS?: string;
  CREDIT_REWARDS?: string;
  REWARDS_MONTHLY_CREDITS?: string;
  PUBLIC_LINKS?: string;
  TEMPLATE_STARTS?: string;
  TEMPLATE_AUTO_UPDATES?: string;
  TEMPLATE_AUTO_UPDATES_BATCH?: string;
  OWNER_NOTICES?: string;
  OWNER_TIPS?: string;
  MCP_WIN_BACK?: string;
  REFERRALS?: string;
  REFERRALS_MONTHLY_USD?: string;
  CREDIT_SKUS?: string;
  MONTHLY_FREE_TIER?: string;
  MONTHLY_FREE_TIER_CUTOFF?: string;
  TIER_GATES?: string;
  TIER_CAPACITY?: string;
  STRIPE_CHECKOUT?: string;
  STRIPE_PRICES?: string;
  STRIPE_PORTAL_CONFIGURATION?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  SHARED_SHARD_COUNT?: string;
  GATEWAY_APP_BUCKETS?: string;
  GATEWAY_STEP_HOLD_MS?: string;
  GATEWAY_MAX_CYCLES?: string;
  WORKER_ORIGIN?: string;
  MAIL?: string;
  DISCORD_API_BASE?: string;
  DISCORD_OAUTH_BASE?: string;
  DISCORD_GATEWAY_URL?: string;
  AUTOCOMPLETE_WEBSITE_ORIGIN?: string;

  // Secrets (set via `wrangler secret put`)
  AUTOCOMPLETE_API_KEY?: string;
  DATABASE_URL?: string;
  INTERNAL_SECRET?: string;
  SESSION_SECRET?: string;
  /** Keys the MCP OAuth server (client ids, client secrets) when set; SESSION_SECRET otherwise. */
  MCP_OAUTH_SECRET?: string;
  OPS_TOKEN?: string;
  OPS_ADMIN_TOKEN?: string;
  SCAN_LOGIN_SECRET?: string;
  BOT_JOURNEY_SALES_SECRET?: string;
  BOT_JOURNEY_EXPORT_SECRET?: string;
  DISCORD_TOKEN?: string;
  DISCORD_APPLICATION_ID?: string;
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_CLIENT_SECRET?: string;
  DISCORD_SIGNIN_CLIENT_ID?: string;
  DISCORD_SIGNIN_CLIENT_SECRET?: string;
  CAMELRUN_API_KEY?: string;
  BUILDER_V2_TENANT?: string;
  CAMELRUN_WEBHOOK_SECRET?: string;
  WORKERD_AUTH_TOKEN?: string;
  CF_WORKERD_AUTH_TOKEN?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  OBJECT_STORE_ACCESS_KEY_ID?: string;
  OBJECT_STORE_SECRET_ACCESS_KEY?: string;
  CF_ANALYTICS_ACCOUNT_ID?: string;
  CF_ANALYTICS_API_TOKEN?: string;
  CF_ANALYTICS_INGEST_TOKEN?: string;
  CF_EMAIL_ACCOUNT_ID?: string;
  CF_EMAIL_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  TWITCH_CLIENT_ID?: string;
  TWITCH_CLIENT_SECRET?: string;
  TWITCH_EVENTSUB_SECRET?: string;
  ROBLOX_CLIENT_ID?: string;
  ROBLOX_CLIENT_SECRET?: string;
  ERLC_API_KEY?: string;
  /** The camel-triage GitHub App (docs/operations/triage-agent.md): the triage tool server is mounted only with all three. */
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;

  [key: string]: unknown;
}

/** Pure-Workers outgoing email shape (mirrors `src/api/mail.ts`). */
export interface WorkerOutgoingMail {
  to: string[];
  from: string;
  subject: string;
  text: string;
  html?: string;
  cc?: string[];
  replyTo?: string[];
  headers?: Record<string, string>;
}

export interface WorkerMailer {
  send(mail: WorkerOutgoingMail, signal: AbortSignal): Promise<void>;
}

/** Pure-Workers AES-256-GCM token vault matching `LocalTokenVault` wire format (`aes:<iv>.<tag>.<data>`). */
export class WorkerAesTokenVault implements TokenVault {
  private static readonly PREFIX = "aes:";
  readonly #key: Buffer;

  constructor(key: Buffer | string) {
    const bytes =
      typeof key === "string"
        ? /^[0-9a-fA-F]{64}$/.test(key.trim())
          ? Buffer.from(key.trim(), "hex")
          : Buffer.from(key.trim(), "base64")
        : key;
    if (bytes.length !== 32) {
      throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)");
    }
    this.#key = bytes;
  }

  async seal(applicationId: string, token: string): Promise<string> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(`camel-bots app token\0${applicationId}`));
    const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return WorkerAesTokenVault.PREFIX + [iv, cipher.getAuthTag(), data].map((p) => p.toString("base64")).join(".");
  }

  async open(applicationId: string, sealed: string): Promise<string> {
    if (!sealed.startsWith(WorkerAesTokenVault.PREFIX)) {
      throw new Error(`application ${applicationId}'s token was sealed by another kind of vault`);
    }
    const parts = sealed.slice(WorkerAesTokenVault.PREFIX.length).split(".");
    if (parts.length !== 3) {
      throw new Error(`application ${applicationId}'s sealed token is malformed`);
    }
    const [iv, tag, data] = parts.map((p) => Buffer.from(p, "base64"));
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.#key, iv!);
      decipher.setAAD(Buffer.from(`camel-bots app token\0${applicationId}`));
      decipher.setAuthTag(tag!);
      return Buffer.concat([decipher.update(data!), decipher.final()]).toString("utf8");
    } catch {
      throw new Error(`application ${applicationId}'s token does not open with this key`);
    }
  }
}

function parseEmailAddress(raw: string): string | { address: string; name: string } {
  const trimmed = raw.trim();
  const match = /^(.*?)<([^>]+)>$/.exec(trimmed);
  if (!match) return trimmed;
  const name = match[1]!.trim().replace(/^"(.*)"$/, "$1").trim();
  const address = match[2]!.trim();
  return name ? { address, name } : address;
}

/** Pure-Workers Cloudflare Email Sending REST mailer. */
export function createWorkerMailer(
  env: WorkerEnv,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): { from: string; mailer: WorkerMailer } | undefined {
  const from = env.ISSUE_REPORT_FROM?.trim() || "camel-bots@mail.camelai.com";
  if (env.MAIL === "log") {
    return {
      from,
      mailer: {
        async send(mail) {
          console.log(
            JSON.stringify({
              type: "mail_logged",
              to: mail.to,
              cc: mail.cc ?? [],
              replyTo: mail.replyTo ?? [],
              subject: mail.subject,
            }),
          );
        },
      },
    };
  }
  const cfEnabled = env.CF_EMAIL_SENDING === "true" || Boolean(env.CF_EMAIL_API_TOKEN?.trim());
  const accountId =
    env.CF_EMAIL_ACCOUNT_ID?.trim() || env.CF_ANALYTICS_ACCOUNT_ID?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = env.CF_EMAIL_API_TOKEN?.trim() || env.CF_ANALYTICS_API_TOKEN?.trim();
  if (!cfEnabled || !accountId || !apiToken) return undefined;

  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/email/sending/send`;
  return {
    from,
    mailer: {
      async send(mail, signal) {
        const replyTo = mail.replyTo?.length ? parseEmailAddress(mail.replyTo[0]!) : undefined;
        const response = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiToken}`,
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
      },
    },
  };
}

/**
 * Pure-Workers voice proxy backed by the right-sized `camel-bots-voice` Service Binding (`env.VOICE_SERVICE`).
 * Satisfies both `DispatcherOptions["voice"]` and `BotsDeps["voice"]` without pulling `@discordjs/voice` / `werift` / `davey`.
 */
export type WorkerVoiceProxy = NonNullable<DispatcherOptions["voice"]> & NonNullable<BotsDeps["voice"]>;

function serializeVoicePayload(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof Uint8Array) {
      return { voiceBytes: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString("base64") };
    }
    return item;
  });
}

export function createWorkerVoiceProxy(
  voiceService: FetcherLike,
  env: WorkerEnv,
  db?: Db,
): WorkerVoiceProxy {
  const rpc = async <T>(
    op: string,
    params: Record<string, unknown>,
    guildHint?: string | null,
  ): Promise<T> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
    if (guildHint) headers["x-voice-guild-id"] = guildHint;
    const response = await voiceService.fetch("https://voice.internal/voice/v2/rpc", {
      method: "POST",
      headers,
      body: serializeVoicePayload({
        ...(guildHint ? { guild: guildHint } : {}),
        command: { op, ...params },
      }),
    });
    const text = await response.text().catch(() => "");
    let parsed: { result?: T; error?: string } | null = null;
    try {
      parsed = text ? (JSON.parse(text) as { result?: T; error?: string }) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const msg = parsed?.error || `Voice service error (HTTP ${response.status})`;
      if (response.status >= 400 && response.status < 500) throw new HostError(msg);
      throw new Error(msg);
    }
    return (parsed && "result" in parsed ? parsed.result : parsed) as T;
  };

  return {
    join: (bot, channel, options) => rpc("join", { bot, channel, options }),
    channelOf: (bot, guild, user) => rpc("channelOf", { bot, guild, user }, guild),
    leave: (bot, guild) => rpc("leave", { bot, guild }, guild),
    list: async (bot) => {
      if (db) {
        const { rows } = await db.query<{
          guild: string;
          channel: string;
          speak: boolean;
          created_at: Date;
        }>(
          "select guild, channel, speak, created_at from voice_calls where bot = $1 and state = 'live'",
          [bot],
        );
        return rows.map((r) => ({
          guild: r.guild,
          channel: r.channel,
          speaks: Boolean(r.speak),
          since: new Date(r.created_at).getTime(),
        }));
      }
      return rpc("list", { bot });
    },
    stop: (bot, guild) => rpc("stop", { bot, guild }, guild),
    recordStart: (bot, guild, options) => rpc("recordStart", { bot, guild, options }, guild),
    recordStop: (bot, guild) => rpc<VoiceRecording>("recordStop", { bot, guild }, guild),
    recording: (bot, id) => rpc<VoiceRecording>("recording", { bot, id }),
    deleteRecording: (bot, id) => rpc("deleteRecording", { bot, id }),
    recordingFile: async (bot, id, name, maxBytes) => {
      const res = await rpc<{ voiceBytes?: string } | Uint8Array>("recordingFile", { bot, id, name, maxBytes });
      if (res instanceof Uint8Array) return res;
      if (res && typeof res === "object" && typeof res.voiceBytes === "string") {
        return new Uint8Array(Buffer.from(res.voiceBytes, "base64"));
      }
      return new Uint8Array(0);
    },
    say: (bot, guild, text, options) => rpc("say", { bot, guild, text, options }, guild),
    prompt: (bot, guild, instructions, options) => rpc("prompt", { bot, guild, instructions, options }, guild),
    play: (bot, guild, source, options) => rpc("play", { bot, guild, source, options }, guild),
    audio: (bot, guild, control) => rpc<VoiceAudioState>("audio", { bot, guild, control }, guild),
    previewVoice: async (input) => {
      const res = await rpc<{ voiceBytes?: string; contentType?: string }>("previewVoice", {
        bot: input.bot,
        owner: input.owner,
        voice: input.voice,
        text: input.text,
      });
      const bytes =
        res && typeof res.voiceBytes === "string"
          ? new Uint8Array(Buffer.from(res.voiceBytes, "base64"))
          : new Uint8Array(0);
      const audio = new ReadableStream<Uint8Array>({
        start(controller) {
          if (bytes.byteLength > 0) controller.enqueue(bytes);
          controller.close();
        },
      });
      return { audio, contentType: res?.contentType || "audio/mpeg" };
    },
    forgetRecordings: async (bot) => {
      await rpc("forgetRecordings", { bot }).catch(() => {});
    },
  };
}

/** Constant-time SHA-256 comparison for secrets and bearer tokens. */
export function constantTimeMatch(provided: string | null | undefined, expected: string | null | undefined): boolean {
  if (!provided || !expected) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Hostname a `DISPATCH_SERVICE` self-binding request carries (`https://internal/_internal/...`). Public traffic only
 * reaches this Worker through its custom domains, so a request on this hostname came through a service binding.
 */
export const INTERNAL_SERVICE_HOSTNAME = "internal";

/**
 * `/_internal/*` paths the voice Worker and its containers call over the public hostname: they have no service
 * binding back to this Worker. Every other `/_internal/*` path is served only through the service binding.
 */
const PUBLIC_INTERNAL_PATHS: ReadonlySet<string> = new Set(["/_internal/voice/callback"]);

/** Whether `/_internal/*` may be served for this request URL: service-binding hostname, or a public-callable path. */
export function isInternalOriginAllowed(url: URL): boolean {
  return url.hostname === INTERNAL_SERVICE_HOSTNAME || PUBLIC_INTERNAL_PATHS.has(url.pathname);
}

export function isInternalAuthorized(request: Request, env: WorkerEnv): boolean {
  if (!env.INTERNAL_SECRET) return false;
  return constantTimeMatch(request.headers.get("x-internal-secret"), env.INTERNAL_SECRET);
}

export function isOpsAuthorized(request: Request, env: WorkerEnv): boolean {
  if (!env.OPS_TOKEN) return false;
  const auth = request.headers.get("authorization") ?? "";
  const match = /^Bearer (.+)$/.exec(auth);
  return Boolean(match && constantTimeMatch(match[1], env.OPS_TOKEN));
}

export function parsePositiveInt(raw: string | undefined, fallback: number, max = 128): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
}

/**
 * ctx.discord.getPresence on Workers: members' presences live in the memory of the GatewayWorkflow bucket holding the own
 * app's connection (src/discord/presences.ts), bridged by Hibernating GatewayControlDO (POST /presence/read). The shared
 * app's shards keep none (no SHARED_PRESENCE here), so a shared-app bot is told so, as on a node without its Presence intent.
 */
export function poolPresenceReader(
  env: Pick<WorkerEnv, "GATEWAY_CONTROL" | "GATEWAY_APP_BUCKETS" | "INTERNAL_SECRET">,
  sharedAppId: Snowflake,
): (app: Snowflake, guild: Snowflake, user: Snowflake) => Promise<MemberPresence> {
  return async (app, guild, user) => {
    if (app === sharedAppId) {
      throw new HostError("Discord hasn't given camel's shared app its Presence intent yet: connect the bot's own app to read statuses");
    }
    const ns = env.GATEWAY_CONTROL;
    if (!ns) throw new HostError("ctx.discord.getPresence isn't available here");
    const targetName = appBucketName(app, parsePositiveInt(env.GATEWAY_APP_BUCKETS, DEFAULT_GATEWAY_APP_BUCKETS, 256));
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
    const response = await ns.get(ns.idFromName(targetName), ENAM_LOCATION_HINT).fetch("https://gateway.internal/presence/read", {
      method: "POST",
      headers,
      body: JSON.stringify({ applicationId: app, guild, user }),
    });
    const answer = (await response.json().catch(() => null)) as PoolPresenceAnswer | null;
    if (answer && "ok" in answer) {
      if (answer.ok) return answer.presence;
      throw new HostError(answer.error);
    }
    if (!response.ok) throw new Error(`The app gateway pool didn't read the presence (HTTP ${response.status})`);
    throw new HostError("camel's connection to Discord for that server is reconnecting; try again in a minute");
  };
}

export function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function stringEnvRecord(env: WorkerEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function resolvePictureHost(env: WorkerEnv, publicUrl: string): string {
  const explicit = env.PAGES_IMAGE_HOST?.trim();
  if (explicit) return explicit.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const endpoint = env.PAGES_PICTURE_ENDPOINT?.trim() || env.OBJECT_STORE_ENDPOINT?.trim();
  if (endpoint) {
    try {
      return new URL(endpoint).host;
    } catch {}
  }
  return new URL(publicUrl).host;
}

/** Optional overrides for dependency injection in tests. */
export interface WorkerNodeOptions {
  /** `"dispatch"` skips heavy HTTP API / Builder / Ops / MCP assembly on hot gateway dispatch & cron paths. */
  mode?: "full" | "dispatch";
  db?: Db;
  builds?: WorkerBuilds;
  pool?: CodeExecutor;
  store?: BotStoreLike;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
  /** Own background work until it settles, before this invocation closes its database pool. */
  background?: (work: Promise<unknown>, label?: string) => void;
  /** Tests: run events here instead of the Dispatcher; a returned `Dispatched` is the inbox's to act on. */
  onDispatchEvent?: (event: BotEvent, deliveryKey: string, signal?: AbortSignal) => Promise<Dispatched | void>;
  /** Tests: who is told when the cron's step 4b gives up an interaction (default: Dispatcher.giveUp). */
  onGiveUp?: (event: BotEvent) => Promise<void>;
  /** What is known of the shared app's Activity (default: this isolate's; tests pass their own). */
  activityState?: ActivityState;
  /** Isolate-persistent pure-data state for createApi() ClientLimits, PageGuards, and Activities (default: this isolate's). */
  apiState?: ApiState;
  /** Pure-data `WorkerBotChatBreaker` state (default: this isolate's; tests pass their own). */
  botChatBreakerState?: BotChatBreakerState;
  /**
   * Optional plain-data isolate caches (`versionBundles`, `knownShards`, `lastRecordedSize`, `botTierCache`,
   * `appPublicKeys`, `purchasesSchemaReady`, plus Tier 2 15s routing/metadata/readyApps/payloadSampled caches).
   * In production (`!options.db`), defaults to this isolate's shared caches; in unit tests injecting `options.db`,
   * stays unshared unless explicitly provided here.
   */
  isolateCaches?: WorkerIsolateCaches;
  /**
   * When true, `POST /_internal/gateway/dispatch` dispatches directly through `Dispatcher` (relying on
   * `BotShardDO._camel_deliveries` for idempotency and falling back to `event_inbox` only on retryable failure),
   * eliminating 4 PG writes (`nodes` + `event_inbox`) per happy-path gateway event.
   */
  directGatewayDispatch?: boolean;
}

/**
 * The inbox's retries on Workers, aligned with Node's `Inbox` (`src/app/inbox.ts`, `INBOX_LIMITS`):
 * - Fast recovery: first `queueWakes` (4) retries wake via `JOBS_QUEUE` (`inbox_retry`) with 1, 2, 4, 8 s backoff (~15 s).
 * - Durability window: rows still failing after that are carried by the 1-minute cron sweep (`claimInboxSweep`) across
 *   Node's full 14-minute (`maxAgeMs`) / 20-attempt (`attempts`) budget without flooding `JOBS_QUEUE`.
 * - Give-up (step 4b): once past `attempts` or `maxAgeMs`, closed as dropped, webhook payloads stripped immediately
 *   (`docs/operations/data-handling.md`), and waiting interactions answered via `Dispatcher.giveUp` before Discord's
 *   15-minute token expires.
 */
export const WORKER_INBOX_LIMITS = Object.freeze({
  attempts: INBOX_LIMITS.attempts,
  maxAgeMs: INBOX_LIMITS.maxAgeMs,
  backoffMs: INBOX_LIMITS.backoffMs,
  maxBackoffMs: INBOX_LIMITS.maxBackoffMs,
  /**
   * Tries woken by their own JOBS_QUEUE job after the backoff (1, 2, 4 and 8 s), so a hiccup everywhere doesn't flood
   * the queue schedules and feeds share (a job per try was ~15k a minute). Rows still failing after them are picked up
   * every minute by the cron's sweep (`claimInboxSweep`) up to `attempts` (20) or `maxAgeMs` (14 minutes).
   */
  queueWakes: 4,
  /**
   * While a retry runs, its row's `due_at` is this far on (past a handler's longest wall time, 120 s): the cron's sweep
   * and its give-up (step 4b) take only due rows, so they leave it alone.
   */
  leaseMs: 3 * 60_000,
  /** A row's events run side by side, this many at a time (a Worker keeps six connections open at once). */
  concurrency: 6,
});
export type WorkerInboxLimits = { [K in keyof typeof WORKER_INBOX_LIMITS]: number };

/** A done row's events: who each went to and what kind, never what it said (as src/app/inbox.ts). */
const STRIPPED_INBOX_EVENTS =
  "(select coalesce(jsonb_agg(jsonb_build_object('bot', e->'bot', 'kind', e->'kind')), '[]'::jsonb) from jsonb_array_elements(events) e)";

/** The delivery key each event carries into its bot's database, the same on every try. */
function deliveryKeyOf(key: string, events: readonly BotEvent[], index: number): string {
  const event = events[index]!;
  return ("delivery" in event && typeof event.delivery === "string" ? event.delivery : undefined) ??
    (events.length === 1 ? key : `${key}:${index}`);
}

export interface WorkerInboxOptions {
  db: Db;
  node: string;
  /** This invocation's heartbeat session (a getter tracks session rotation if Ownership ever fences). */
  session: string | (() => string);
  /** Run one event (Dispatcher.dispatch): its `retry` lets the row go to be tried again. */
  dispatch: (event: BotEvent, deliveryKey: string, signal?: AbortSignal) => Promise<Dispatched | void>;
  /** Registers this invocation's heartbeat (Ownership.join) before its first row goes in, so the row reads as held. */
  join?: () => Promise<void>;
  /** Subscribe to invocation lease fences so queued and in-flight dispatches for a fenced session stop at once. */
  onFence?: (listener: (reason: string) => void) => (() => void) | void;
  /** Wake a row again after `delayMs` (a JOBS_QUEUE `inbox_retry` job). Without it, the cron's sweep finds it. */
  wake?: (wake: InboxWake, delayMs: number) => Promise<void>;
  limits?: Partial<WorkerInboxLimits>;
}

/**
 * Events from outside on Workers: gateway messages, interactions, webhooks, schedules and feeds are written to
 * `event_inbox` under their key before their bots run, and a key written before is a duplicate (an overlapping gateway
 * session, a re-sent forward) and is skipped. The invocation that wrote a row runs its events at once, side by side,
 * holding the row meanwhile (its node and session, under the invocation's heartbeat: `join`). When an owner could not
 * run one (the dispatcher's `retry`: a store, workerd or database hiccup in its run), the row is let go and tried
 * again after src/app/inbox.ts's backoff, its first four tries woken by a JOBS_QUEUE `inbox_retry` job (`retry`), one
 * still failing then left to the cron. A run marks done or lets go only a row it still holds. Each try carries the
 * same delivery key per event, which the bot's database records with the handler's writes (or alone when it failed),
 * so a retry of an event that ran does nothing. A throw lets the row go and is thrown on: the caller retries it (a
 * packed schedule item goes back to the queue, 395332187) or the cron's sweep does (claimInboxSweep). Rows the sweep
 * claimed run through `runClaimed`, settled the same way. The cron gives up rows past 20 tries or 14 minutes (step 4b).
 *
 * Before: a run that came back `retry` was marked done, here and on the sweep's paths, so a hiccup lost the event.
 */
export class WorkerInbox {
  readonly #db: Db;
  readonly #node: string;
  readonly #session: () => string;
  readonly #dynamicSession: boolean;
  readonly #dispatch: WorkerInboxOptions["dispatch"];
  readonly #joinCluster?: () => Promise<void>;
  #joining?: Promise<void>;
  readonly #activeRuns = new Map<string, Set<AbortController>>();
  readonly #wake?: WorkerInboxOptions["wake"];
  readonly #limits: WorkerInboxLimits;

  constructor(options: WorkerInboxOptions) {
    this.#db = options.db;
    this.#node = options.node;
    this.#dynamicSession = typeof options.session === "function";
    this.#session = typeof options.session === "function" ? options.session : () => options.session as string;
    this.#dispatch = options.dispatch;
    this.#joinCluster = options.join;
    this.#wake = options.wake;
    this.#limits = { ...WORKER_INBOX_LIMITS, ...options.limits };
    options.onFence?.((reason) => {
      const current = this.#session();
      for (const [runSession, controllers] of this.#activeRuns) {
        if (!this.#dynamicSession || runSession !== current) {
          for (const controller of controllers) {
            if (!controller.signal.aborted) {
              controller.abort(new Error(`Invocation lease fenced: ${reason}`));
            }
          }
        }
      }
    });
  }

  /** This invocation's heartbeat row: coalesces concurrent calls and re-joins if Ownership ever fenced. */
  join(): Promise<void> {
    if (!this.#joinCluster) return Promise.resolve();
    return this.#joining ??= this.#joinCluster().finally(() => { this.#joining = undefined; });
  }

  /** Write `events` under dedup `key` and run them; returns `false` if already claimed. */
  async submit(key: string, events: BotEvent[]): Promise<boolean> {
    const session = await this.#write(key, events);
    if (session === null) return false;
    await this.#run(key, events, 1, session);
    return true;
  }

  /** Write `events` under dedup `key` and dispatch them; returns `false` if already claimed. */
  async accept(key: string, events: BotEvent[]): Promise<boolean> {
    const session = await this.#write(key, events);
    if (session === null) return false;
    await this.#run(key, events, 1, session);
    return true;
  }

  /** Transactional inbox preparation for `Webhooks.receive`: inserts in the caller's tx and returns a kick function. */
  async prepare(
    key: string,
    events: BotEvent[],
    client: Pick<Db, "query">,
    track?: (promise: Promise<unknown>) => void,
  ): Promise<() => void> {
    await this.join();
    const session = this.#session();
    const { rowCount } = await client.query(
      "insert into event_inbox (key, events, node, session) values ($1, $2, $3, $4) on conflict do nothing",
      [key, JSON.stringify(events), this.#node, session],
    );
    if (!rowCount) return () => {};
    return () => {
      const work = this.#run(key, events, 1, session).catch((error) => {
        console.error(
          JSON.stringify({
            type: "cf_worker_inbox_run_failed",
            key,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      });
      if (track) track(work);
      else void work;
    };
  }

  /**
   * Try a row again after its backoff (its `inbox_retry` wake-up): take it while it is still let go, then run it.
   * `attempts`: the tries its wake-up was sent after; a row tried since is not taken (a late or second wake-up would
   * skip its backoff). "none": done, taken or tried since (the cron's sweep), or gone.
   */
  async retry(key: string, attempts?: number): Promise<"ran" | "retry" | "none"> {
    // Joined first: the row then reads as held while this run has it.
    await this.join();
    const session = this.#session();
    const { rows: [row] } = await this.#db.query<{ events: BotEvent[] | null; attempts: number }>(
      `update event_inbox set node = $2, session = $3, attempts = attempts + 1, due_at = now() + $4 * interval '1 millisecond'
       where key = $1 and done_at is null and session is null
         and ($5::int is null or attempts = $5::int)
         and attempts < $6::int
         and created_at > now() - $7 * interval '1 millisecond'
       returning events, attempts`,
      [key, this.#node, session, this.#limits.leaseMs, attempts ?? null, this.#limits.attempts, this.#limits.maxAgeMs],
    );
    if (!row) return "none";
    return await this.#run(key, Array.isArray(row.events) ? row.events : [], row.attempts, session);
  }

  /**
   * Run and settle a row the cron's sweep claimed (claimInboxSweep), or one a queue redelivery or a re-sent batch item
   * (395332187) finds written, by what the dispatcher answers, as any try: done, or let go on a `retry`. Before, these
   * paths marked the row done whatever it answered. It is taken over first (this invocation's node and session), unless
   * it is done (it ran, or step 4b gave it up) or a live invocation holds it (that run settles it), so no two runs have
   * it at once. `takeOver` (a queue redelivery: the consumer that held it was killed, its heartbeat live up to
   * INVOCATION_LEASE_MS) takes it from a live holder too, as main's redelivery ran it at once; a done row still is not.
   * One never written (its write failed) runs from the item, with no row to settle, as before. "none": done, or held by
   * a live run.
   */
  async runClaimed(
    key: string,
    events: BotEvent[],
    options: { takeOver?: boolean; expectedAttempts?: number } = {},
  ): Promise<"ran" | "retry" | "none"> {
    await this.join();
    const session = this.#session();
    const expectedAttempts = typeof options.expectedAttempts === "number" ? options.expectedAttempts : null;
    const { rows: [row] } = await this.#db.query<{ events: BotEvent[] | null; attempts: number }>(
      `update event_inbox e
       set node = $2,
           session = $3,
           attempts = case when ($6::int is not null and e.attempts = $6::int) or ($6::int is null and e.session is null)
                           then e.attempts + 1 else e.attempts end,
           due_at = now() + $4 * interval '1 millisecond'
       where e.key = $1 and e.done_at is null
         and ($5::boolean or e.session is null or not exists (
           select 1 from nodes n where n.node = e.node and n.session = e.session and n.expires_at > now()))
         and (case when ($6::int is not null and e.attempts = $6::int) or ($6::int is null and e.session is null)
                   then e.attempts + 1 else e.attempts end) <= $7::int
         and e.created_at > now() - $8 * interval '1 millisecond'
         and ($6::int is null or e.attempts in ($6::int, $6::int + 1))
       returning e.events, e.attempts`,
      [
        key,
        this.#node,
        session,
        this.#limits.leaseMs,
        options.takeOver === true,
        expectedAttempts,
        this.#limits.attempts,
        this.#limits.maxAgeMs,
      ],
    );
    if (row) return await this.#run(key, Array.isArray(row.events) ? row.events : events, row.attempts, session);
    if (events.length === 0) return "none";
    const { rowCount } = await this.#db.query("select 1 from event_inbox where key = $1", [key]);
    if (rowCount) return "none";
    // Attempt 1 crashed before inserting into `event_inbox`: insert durably via `#write` + `#run` so
    // `{ ran: false, retry: true }` is retried with backoff and `done_at` is recorded against future redeliveries.
    const written = await this.#write(key, events);
    if (written === null) return "none";
    return await this.#run(key, events, 1, written);
  }

  async #write(key: string, events: BotEvent[]): Promise<string | null> {
    await this.join();
    const session = this.#session();
    const { rowCount } = await this.#db.query(
      "insert into event_inbox (key, events, node, session) values ($1, $2, $3, $4) on conflict do nothing",
      [key, JSON.stringify(events), this.#node, session],
    );
    return rowCount ? session : null;
  }

  /**
   * Dispatch the events (each with its delivery key) side by side; then done, or let go to be tried again when an
   * owner could not run one. A throw comes back once every event has settled, the row let go first (its due time kept)
   * for the caller's retry (a queue redelivery, a re-sent batch item) or the cron's sweep to take. A row it could not
   * update stays held: the cron sweep's once this invocation's heartbeat is gone.
   */
  async #run(key: string, events: BotEvent[], attempts: number, session: string): Promise<"ran" | "retry"> {
    const controller = new AbortController();
    let controllers = this.#activeRuns.get(session);
    if (!controllers) {
      controllers = new Set();
      this.#activeRuns.set(session, controllers);
    }
    controllers.add(controller);
    const isFenced = () => {
      if (controller.signal.aborted) return true;
      if (this.#session() !== session) {
        controller.abort(new Error("Invocation lease fenced"));
        return true;
      }
      return false;
    };

    const results: Array<Dispatched | void> = new Array(events.length);
    const thrown: unknown[] = [];
    const order = events.map((_, index) => index);
    let fenced = false;
    // Each runner takes the next event at once, so the first ones start (and take their places in their bots' lines)
    // in the order they came.
    try {
      const runner = async () => {
        for (let index = order.shift(); index !== undefined; index = order.shift()) {
          if (isFenced()) {
            fenced = true;
            break;
          }
          try {
            results[index] = await this.#dispatch(events[index]!, deliveryKeyOf(key, events, index), controller.signal);
          } catch (error) {
            if (isFenced()) {
              fenced = true;
              break;
            }
            thrown.push(error);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(this.#limits.concurrency, events.length)) }, runner));
      if (isFenced()) fenced = true;
    } finally {
      controllers.delete(controller);
      if (controllers.size === 0) this.#activeRuns.delete(session);
    }
    if (thrown.length > 0) {
      // This run is done with it: held, a retry's runClaimed would leave it to this live invocation and wait for the sweep.
      // Pull `due_at` back to `now()` if a claim/retry lease parked it in the future so the next sweep retries immediately.
      await this.#db
        .query("update event_inbox set node = null, session = null, due_at = least(due_at, now()) where key = $1 and done_at is null and session = $2", [key, session])
        .catch((error) => console.error(JSON.stringify({ type: "inbox_update_failed", key, error: error instanceof Error ? error.message : String(error) })));
      throw thrown[0];
    }
    if (fenced) {
      // This session lost its heartbeat lease: stop all work for it without marking the row done or writing to Postgres.
      // The cron sweep reclaims the row as soon as the expired `nodes` row drops out.
      return "retry";
    }
    const retry = results.find((result): result is Extract<Dispatched, { ran: false }> => Boolean(result && !result.ran && result.retry));
    try {
      if (!retry) {
        // Only while this run still holds it: one that outlived its hold must not finish a row the cron took again or
        // gave up.
        await this.#db.query(
          `update event_inbox set done_at = now(), node = null, session = null, events = ${STRIPPED_INBOX_EVENTS}
           where key = $1 and done_at is null and session = $2`,
          [key, session],
        );
        return "ran";
      }
      const { backoffMs, maxBackoffMs } = this.#limits;
      const exhausted = attempts >= this.#limits.attempts;
      const delayMs = exhausted ? 0 : Math.min(maxBackoffMs, backoffMs * 2 ** (attempts - 1));
      // Expected now and then (a hiccup), so a warning, not an error for Workers Issues.
      console.warn(JSON.stringify({ type: "event_retry", key, attempts, delayMs, reason: retry.reason }));
      // Only while this run still holds it.
      const { rowCount } = await this.#db.query(
        "update event_inbox set node = null, session = null, due_at = now() + $2 * interval '1 millisecond' where key = $1 and done_at is null and session = $3",
        [key, delayMs, session],
      );
      // The first tries are woken after their backoff; later ones, and any whose wake-up failed, are the cron's.
      if (!exhausted && rowCount && this.#wake && attempts <= this.#limits.queueWakes) {
        await this.#wake({ key, attempts }, delayMs).catch((error) => {
          console.error(JSON.stringify({ type: "inbox_wake_failed", key, error: error instanceof Error ? error.message : String(error) }));
        });
      }
      return "retry";
    } catch (error) {
      console.error(JSON.stringify({ type: "inbox_update_failed", key, error: error instanceof Error ? error.message : String(error) }));
      return retry ? "retry" : "ran";
    }
  }
}

/** Assembled pure-Workers control-plane node with full production parity. */
export interface WorkerNode {
  readonly rounds?: WorkerRounds;
  readonly env: WorkerEnv;
  readonly db?: Db;
  readonly blobsStore?: R2ObjectStore;
  readonly picturesStore?: R2ObjectStore;
  readonly workerd?: CfWorkerdClient;
  readonly workerdExec?: CfWorkerdExec;
  readonly workerdStore?: WorkerdBotStore;
  readonly store?: BotStoreLike;
  readonly builds: WorkerBuilds;
  readonly redrawPicture?: (bytes: Uint8Array) => Promise<{ bytes: Uint8Array; width: number; height: number; format: "jpg" }>;
  readonly vault?: WorkerAesTokenVault;
  readonly mailer?: { from: string; mailer: WorkerMailer };
  readonly analytics?: CfAnalyticsClient;
  readonly analyticsSink?: AnalyticsSink;
  readonly directory?: PgBotDirectory;
  readonly versions?: Versions;
  readonly rest?: DiscordRest;
  readonly voice?: WorkerVoiceProxy;
  readonly voiceController?: WorkerVoiceController;
  readonly dispatcher?: Dispatcher;
  readonly schedules?: Schedules;
  /**
   * The shared gateway's thread parents (src/discord/threads.ts): a message in a thread of a bound channel is bound. Over
   * the isolate's (isolateThreads), fed by the gateway's channel and thread events.
   */
  readonly threads?: ThreadMap;
  /**
   * How the shared and BYO gateways' messages reach bots (src/discord/messages.ts BotMessageOptions), as src/app/node.ts routes
   * them: the camel app's users, its roles (a role mention addresses the bot it belongs to) and the durable bots-hearing-bots
   * breaker (`WorkerBotChatBreaker`, backed by isolate state + `BotLimitsDO`).
   */
  readonly botMessages?: BotMessageOptions;
  readonly botChatBreaker?: WorkerBotChatBreaker;
  readonly testServers?: TestServerCounts;
  readonly feeds?: Feeds;
  readonly webhooks?: Webhooks;
  readonly pagePictures?: PagePictures;
  readonly apps?: DiscordApps;
  readonly personas?: Personas;
  readonly authorizations?: BotAuthorizations;
  readonly secrets?: BotSecrets;
  readonly previewFiles?: PreviewFiles;
  readonly credits?: EndUserCredits;
  readonly purchases?: Purchases;
  readonly stripePurchases?: StripePurchases;
  readonly madeWithOff?: MadeWithOff;
  readonly ai?: CamelRunAi;
  readonly agents?: BotAgents;
  readonly turns?: Turns;
  readonly erlcFeed?: ErlcFeed;
  readonly auth?: Auth;
  readonly journey?: BotJourney;
  readonly scanLogin?: ReturnType<typeof createScanLogin>;
  readonly oauth?: OAuth;
  readonly bots?: Bots;
  readonly builder?: Builder;
  readonly templateUpdates?: TemplateUpdates;
  readonly ownerNotices?: OwnerNotices;
  readonly help?: Help;
  readonly twitch?: Twitch;
  readonly robloxLink?: RobloxLinkPages;
  readonly api?: (request: Request) => Promise<Response | null>;
  readonly ops?: (request: Request) => Promise<Response | null>;
  readonly opsMcp?: (request: Request) => Promise<Response>;
  readonly agentTools?: (request: Request, bot: string) => Promise<Response>;
  readonly dmChat?: DmChat;
  readonly dms?: DmCounts;
  readonly builderDm?: BuilderDm;
  /**
   * `/camel`, the shared app's own command (src/discord/camel/), as src/app/node.ts answers it: null for any other
   * interaction. `track` keeps the request open for what it leaves running (a late reply, /camel create's first message
   * to camel-builder).
   */
  readonly camel?: (interaction: RawInteraction, track?: (promise: Promise<unknown>) => void) => Promise<Response | null>;
  readonly asks?: DmAsks;
  readonly firstUsers?: FirstUsers;
  readonly activityLaunch?: ReturnType<typeof createActivityLaunch>;
  readonly signedInUser?: (request: Request) => Promise<string | null>;
  readonly inbox?: WorkerInbox;
  readonly isolateCaches?: WorkerIsolateCaches;
  readonly sessionId: string;
  readonly refreshOpsSpend?: (now?: Date) => Promise<OpsSpendRefreshResult>;
  /** The alert-triage agent's tools (src/ops/triage.ts), built on first use; undefined while TRIAGE or its GitHub App is off. */
  readonly triage?: () => Triage | undefined;
  /** One ops tick (src/ops/tick.ts): the watcher's round, self-healing and the triage spend reset, under this invocation's lease. */
  readonly runOpsTick?: (now?: Date) => Promise<OpsTickResult>;
  /** Every app's servers, when due (src/ops/tick.ts `runOpsServersRefresh`). */
  readonly refreshOpsServers?: (now?: Date) => Promise<OpsServersRefreshResult>;
  readonly runTemplateUpdatesSweep?: () => Promise<void>;
  readonly runOwnerNotices?: () => Promise<void>;
  /** One money tick (src/app/money-tick.ts): the credit, reward, referral, creator and made-with rounds due, dry or on, under this invocation's lease. */
  readonly runMoneyTick?: (now?: Date) => Promise<MoneyTickResult>;
  /**
   * camel-builder's skills on camelRun (worker-skills.ts), as src/app/node.ts synced them at boot: the cron runs it.
   * Absent without BUILDER_V2_TENANT or with CAMELRUN_SKILLS off.
   */
  readonly syncBuilderSkills?: (now?: Date) => Promise<SyncSkillsResult | null>;
  /** Once the referral qualifications a request started (builder turns) are done: drained before `close` ends the pool. */
  readonly referralsSettled?: () => Promise<void>;
  /**
   * The counters this invocation kept in memory, written: ctx.ai's calls (the watcher's ai_calls_failing), the OAuth
   * steps, fetch hosts, limit hits and Discord's invalid answers. Node flushed them every minute from a timer; a Worker
   * has no timer between requests, so each invocation writes its own before `close` ends the pool. Never throws.
   */
  readonly flushCounters?: () => Promise<void>;
  /** Run one event: what the Dispatcher said (nothing without one), its `retry` for the inbox to act on. */
  dispatchEvent(event: BotEvent, deliveryKey: string): Promise<Dispatched | void>;
  close(): Promise<void>;
}

export interface OpsSpendRefreshResult {
  usageRows: number;
  monthUsd: number | null;
  busy?: number;
  builderRead?: number;
  builderClosed?: number;
  creditHolders?: number;
  creditDaysRead?: number;
  errors: string[];
}

/**
 * Plain-data isolate-scoped caches shared across Worker requests inside a single isolate (holds ZERO Promises,
 * DB pools, or I/O handles, so it can never trigger Cloudflare Workers cross-request I/O errors).
 *
 * Eliminates redundant hot-path Postgres, R2, and BotShardDO round trips that previously missed on every request
 * because `createWorkerNode()` builds fresh service instances per invocation:
 * - `versionBundles`: immutable frozen `(bot, version)` bundles (capped at 24 MiB / 200 entries for 128 MiB isolates)
 * - `knownShards`: 5-minute TTL cache of shards already registered in `bot_shard_storage`
 * - `knownMigrations`: 5-minute TTL cache of verified migration fingerprints per shard (skips redundant `/migrate` RPC)
 * - `lastRecordedSize`: 5-minute / 64 KiB throttle state for `bot_snapshots` writes
 * - `botTierCache`: 60s TTL `(bot -> { owner, tier, overrides })` cache for quota scoping
 * - `appPublicKeys`: immutable `(applicationId -> Ed25519 publicKey)` map for fast `POST /interactions/:appId` verification
 *   (status & bot assignment are still read fresh before routing, avoiding cross-bot reassignment staleness)
 * - `purchasesSchemaReady`: avoids running `SELECT to_regclass('credit_purchases')` on every request
 */
export interface WorkerIsolateCaches {
  readonly versionBundles: VersionBundleCache;
  readonly knownShards: Map<string, number>;
  readonly knownMigrations: Map<string, { fingerprint: string; verifiedAt: number }>;
  readonly lastRecordedSize: Map<string, { bytes: number; recordedAt: number }>;
  readonly botTierCache: Map<string, BotTierCacheEntry>;
  readonly appPublicKeys: Map<string, string>;
  readonly directory: DirectoryHotCache;
  readonly releasedMeta: Map<string, { value: VersionMetadata | null; expiresAt: number }>;
  readonly routeCheck: Map<string, { value: RouteCheckResult; expiresAt: number }>;
  readonly readyApps: Map<string, { value: ReadyAppCacheEntry | null; expiresAt: number }>;
  readonly payloadSampledDay: Map<string, { day: string; count: number }>;
  readonly recentGatewayKeys: Map<string, number>;
  schedulerArmState: { alarmAt: number; minAtMs: number } | null;
  purchasesSchemaReady: boolean;
}

const WORKER_VERSION_CACHE_MAX_BYTES = 10 * 1024 * 1024;
const WORKER_VERSION_CACHE_MAX_ENTRIES = 100;
const RECENT_GATEWAY_KEY_TTL_MS = 60_000;
const RECENT_GATEWAY_KEY_MAX_ENTRIES = 4_096;

export function createWorkerIsolateCaches(): WorkerIsolateCaches {
  return {
    versionBundles: new VersionBundleCache(WORKER_VERSION_CACHE_MAX_BYTES, WORKER_VERSION_CACHE_MAX_ENTRIES),
    knownShards: new Map<string, number>(),
    knownMigrations: new Map<string, { fingerprint: string; verifiedAt: number }>(),
    lastRecordedSize: new Map<string, { bytes: number; recordedAt: number }>(),
    botTierCache: new Map<string, BotTierCacheEntry>(),
    appPublicKeys: new Map<string, string>(),
    directory: createDirectoryHotCache(15_000),
    releasedMeta: new Map<string, { value: VersionMetadata | null; expiresAt: number }>(),
    routeCheck: new Map<string, { value: RouteCheckResult; expiresAt: number }>(),
    readyApps: new Map<string, { value: ReadyAppCacheEntry | null; expiresAt: number }>(),
    payloadSampledDay: new Map<string, { day: string; count: number }>(),
    recentGatewayKeys: new Map<string, number>(),
    schedulerArmState: null,
    purchasesSchemaReady: false,
  };
}

/** Evict a bot's short-TTL routing/release/pause caches in this isolate after a local mutation. */
function invalidateBotHotCaches(caches: WorkerIsolateCaches | undefined, bot: string): void {
  if (!caches) return;
  caches.releasedMeta.delete(bot);
  const prefix = `${bot}\n`;
  for (const k of caches.routeCheck.keys()) if (k.startsWith(prefix)) caches.routeCheck.delete(k);
  caches.directory.bot.delete(bot);
  for (const k of caches.directory.binding.keys()) if (k.startsWith(prefix)) caches.directory.binding.delete(k);
  for (const [appId, entry] of caches.directory.appBot) if (entry.value?.id === bot) caches.directory.appBot.delete(appId);
  for (const [g, entry] of caches.directory.guildBots) {
    if (entry.value.some((gb) => gb.bot.id === bot)) caches.directory.guildBots.delete(g);
  }
}

/** Evict a BYO app's cached ready status/token and bot mapping in this isolate. */
function invalidateAppHotCaches(caches: WorkerIsolateCaches | undefined, appId: string): void {
  if (!caches) return;
  caches.readyApps.delete(appId);
  const botId = caches.directory.appBot.get(appId)?.value?.id;
  caches.directory.appBot.delete(appId);
  if (botId) invalidateBotHotCaches(caches, botId);
}

const isolateHotPathCaches = createWorkerIsolateCaches();

// Isolate-level pure-JS TypeScript bundler/typechecker (reuses parsed ES2023 + SDK lib ASTs across requests).
const sharedBuilds = new WorkerBuilds();
registerDefaultBuilds(sharedBuilds);
const presenceBudget = new PresenceBudget();
/** Whether camel's shared app has its Activity on, as Discord last said in this isolate (createActivityLaunch). */
const sharedActivityState: ActivityState = {};
/** Isolate-persistent pure-data state for createApi() rate limits, page guards, and Activities caches/holds (no Promises/I/O). */
const isolateApiState: ApiState = createApiState();
// Worker nodes are constructed per request. Keep the scan rate-limit window across requests in this isolate.
let scanLoginLimit: ClientLimit | undefined;
let lastScanLoginOff: string | undefined;
let lastJourneyOff: string | undefined;
let lastJourneyExportOff = false;
const SHARED_ACTIVITY_MAX_AGE_MS = 10 * 60_000;
/** How long GET /api/me and camel-builder's tools wait for that read in a new isolate. */
const SHARED_ACTIVITY_WARM_MS = 1_500;
/**
 * A bot's Discord caps (src/discord/host.ts: actions, creates, moderation and role actions, deletes, DMs, people added,
 * @everyone pings) count across this isolate's requests, as they counted across a node's events. Made per request, as
 * the node is, each event started at zero and no cap between events ever filled. Isolates don't share them, so a bot
 * whose events spread over several isolates still gets more than a node allowed; a cap for all of them needs a Durable
 * Object or Postgres. They hold timestamps only (no I/O), so sharing them across requests is safe.
 */
const isolateLimiters = {
  limiter: new SendLimiter(),
  createLimiter: createLimiter(),
  moderationLimiter: moderationLimiter(),
  deleteLimiter: deleteLimiter(),
  dmLimiter: dmLimiter(),
  joinLimiter: joinLimiter(),
  pingLimiter: pingLimiter(),
};
// Only timestamp windows and counters survive requests. Sync clients and I/O stay invocation-local.
const isolateBotLimitsState = createBotLimitsSyncState();
const isolateBotChatBreakerState = createBotChatBreakerState();
/** Per-app cooldown (ms) for BYO Interactions Endpoint URL repair triggered by gateway INTERACTION_CREATE. */
const isolateAppRepairAt = new Map<string, number>();
const APP_REPAIR_COOLDOWN_MS = 60_000;

/**
 * What this isolate's gateway dispatches and lookups taught it: which channels are threads and their parents
 * (threads.ts), and whose bot each role is (bot-roles.ts). Plain data, kept across requests: each request makes its own
 * ThreadMap and BotRoles over it, so no request waits on another's in-flight lookup. Smaller than the Node process's
 * (200,000 and 100,000), for an isolate's 128 MB.
 */
const isolateThreadParents = new Map<string, string | null>();
const isolateRoleOwners = new Map<string, string | null>();
const ISOLATE_MAP_MAX = 20_000;

/** A request's ThreadMap over the isolate's: `rest` looks an unknown channel up. */
export function isolateThreads(rest?: DiscordRest): ThreadMap {
  return new ThreadMap({ ...(rest ? { rest } : {}), parents: isolateThreadParents, max: ISOLATE_MAP_MAX });
}

/** A request's BotRoles over the isolate's: `rest` looks an unknown role up (none: only what is known counts). */
export function isolateBotRoles(rest?: DiscordRest): BotRoles {
  return new BotRoles({ ...(rest ? { rest } : {}), owners: isolateRoleOwners, max: ISOLATE_MAP_MAX });
}

/**
 * How long routing may wait on Discord to look a channel or role up. A dispatch holds one of its gateway's few forward
 * slots (gateway-protocol.ts BoundedDispatchQueue) while it routes, and the queue drops the oldest waiting events when they
 * are full, so a slow or rate-limited Discord fails the lookup rather than the slots: no retries, and a lookup that
 * fails counts as unknown (threads.ts, bot-roles.ts).
 */
export const ROUTING_LOOKUP_MS = 2_500;

/** The REST client of routing's lookups: ROUTING_LOOKUP_MS for each, all waits included, and no retries. */
export function routingLookupRest(token: string, baseUrl?: string): DiscordRest {
  return new DiscordRest({
    token,
    ...(baseUrl ? { baseUrl } : {}),
    timeoutMs: ROUTING_LOOKUP_MS,
    deadlineMs: ROUTING_LOOKUP_MS,
    maxRetries: 0,
  });
}

/**
 * A bring-your-own app's REST client for routing its gateway events (routingLookupRest's, with the app's token), made
 * (its token read and opened) only when a route asks Discord something: a thread's parent it doesn't know, or a
 * mentioned role's bot. Its bot may be in servers the shared app isn't, so the shared token would be refused there.
 * Once per request.
 */
class LazyAppRest extends DiscordRest {
  readonly #open: () => Promise<DiscordRest>;
  #client: Promise<DiscordRest> | null = null;

  constructor(open: () => Promise<DiscordRest>, baseUrl?: string) {
    super({ token: "", ...(baseUrl ? { baseUrl } : {}) });
    this.#open = open;
  }

  override request<T = unknown>(method: string, path: string, options?: RequestOptions): Promise<T> {
    this.#client ??= this.#open();
    return this.#client.then((rest) => rest.request<T>(method, path, options));
  }
}

/**
 * The inbox key of a gateway event without an id of its own (a reaction, a member joining, an audit entry): where it
 * came from, its type, and its session and sequence number, the same when a resumed session replays it. Discord numbers
 * each new session from 1, so a key without the session took one the last session used (kept 23 hours), and the event
 * was skipped as seen. Without a session or sequence (never, from Discord), a key of its own. As the Node gateway's
 * `dispatchKey` (src/discord/gateway.ts).
 */
export function gatewayDedupKey(envelope: Pick<GatewayDispatchEnvelope, "source" | "applicationId" | "shardId" | "type" | "meta">): string {
  const from = `gw:${envelope.source}:${envelope.applicationId ?? envelope.shardId}:${envelope.type}`;
  const session = envelope.meta?.session;
  const seq = envelope.meta?.seq;
  return session && typeof seq === "number" ? `${from}:${session}:${seq}` : `${from}:${randomUUID()}`;
}

const TEMPLATES_R2_KEY = "platform/templates-bundle.json.gz";

/**
 * Lazily hydrates the in-memory templates bundle (`src/templates/assemble.ts`) once per Worker isolate
 * from R2 (`platform/templates-bundle.json.gz`) so `use_template` and `create_bot` work on diskless Workers.
 *
 * IMPORTANT: Never share an in-flight I/O Promise across requests in Cloudflare Workers (doing so triggers
 * cross-request promise resolution errors). Cache only the parsed data via `registerBundledTemplates()`.
 */
async function ensureTemplatesLoaded(bucket: R2BucketLike | undefined): Promise<void> {
  if (!bucket || hasBundledTemplates()) return;
  try {
    const obj = await bucket.get(TEMPLATES_R2_KEY);
    if (!obj) return;
    const gzBytes = new Uint8Array(await obj.arrayBuffer());
    const stream = new Response(gzBytes).body!.pipeThrough(new DecompressionStream("gzip"));
    const text = await new Response(stream).text();
    const parsed = JSON.parse(text) as BundledTemplates;
    if (parsed && Array.isArray(parsed.catalog) && parsed.files && typeof parsed.files === "object") {
      registerBundledTemplates(parsed);
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "cf_worker_templates_load_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

/**
 * Instantiates a full-parity pure-Workers control-plane node from Cloudflare bindings (`env`).
 * Safe for per-request lifecycle in Cloudflare Workers (closes ephemeral PG pools cleanly).
 */
export function createWorkerNode(env: WorkerEnv, options: WorkerNodeOptions = {}): WorkerNode {
  const envMap = stringEnvRecord(env);
  const version = env.CF_VERSION_METADATA;
  const runtime = { name: "cloudflare-workers" as const, version: version ? { id: version.id, at: version.timestamp } : null };
  const connectionString = env.HYPERDRIVE?.connectionString?.trim() || env.DATABASE_URL?.trim();
  const ownsDb = !options.db && Boolean(connectionString);
  const activeIsolateCaches = options.isolateCaches ?? (ownsDb ? isolateHotPathCaches : undefined);
  const db =
    options.db ??
    (connectionString
      ? createPool(connectionString, {
          max: options.mode === "dispatch" ? 2 : 4,
          idleTimeoutMillis: 10_000,
          connectionTimeoutMillis: 10_000,
        })
      : undefined);
  // The ops MCP's `sql` tool (src/ops/sql.ts) gets its own small pool on the read-only login, owned and closed with
  // this node; never the read-write `db`, so without the binding there is no `sql` tool at all.
  const opsSqlConnectionString = env.OPS_SQL_HYPERDRIVE?.connectionString?.trim();
  const opsSqlDb = opsSqlConnectionString
    ? createPool(opsSqlConnectionString, { max: 2, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 })
    : undefined;
  if (db && activeIsolateCaches?.purchasesSchemaReady) {
    primePurchasesSchema(db, true);
  }

  // If a dedicated SVG_RENDERER service binding is present on this env, wire it into the pure-Workers image hook.
  if (env.SVG_RENDERER) {
    const svgRenderer = createCfSvgRenderer({ serviceBinding: env.SVG_RENDERER });
    registerImageRenderer({
      encodeRgbaToPng: (rgba, width, height) => encodeRgbaToPngPure({ width, height, rgba }),
      renderSvgToPng: (svg, opts, internal) => svgRenderer.renderSvg(svg, opts, internal),
    });
  }

  const blobsStore = env.BLOBS
    ? new R2ObjectStore(env.BLOBS, {
        prefix: env.OBJECT_STORE_PREFIX ?? "snapshots/",
        endpoint: env.OBJECT_STORE_ENDPOINT,
        bucket: env.OBJECT_STORE_BUCKET ?? "camel-bots-blobs",
        accessKeyId: env.OBJECT_STORE_ACCESS_KEY_ID,
        secretAccessKey: env.OBJECT_STORE_SECRET_ACCESS_KEY,
        region: env.OBJECT_STORE_REGION ?? "auto",
      })
    : undefined;

  const picturesStore = env.PICTURES
    ? new R2ObjectStore(env.PICTURES, {
        endpoint: env.PAGES_PICTURE_ENDPOINT ?? env.OBJECT_STORE_ENDPOINT,
        bucket: env.PAGES_PICTURE_BUCKET ?? "camel-bots-pictures",
        accessKeyId: env.OBJECT_STORE_ACCESS_KEY_ID,
        secretAccessKey: env.OBJECT_STORE_SECRET_ACCESS_KEY,
        region: env.PAGES_PICTURE_REGION ?? "auto",
      })
    : undefined;

  const workerdToken = env.CF_WORKERD_AUTH_TOKEN?.trim() || env.WORKERD_AUTH_TOKEN?.trim();
  const onCapObserved = db
    ? (bot: string, o: CapObservation) => {
        const work = recordCapObserved(db, bot, { ...o }, WORKER_NODE_NAME);
        if (options.background) options.background(work, "sqlite_cap_observed");
        else void work;
      }
    : undefined;
  // With the WORKERD binding, requests go to its default `https://workerd.internal` URL: CF_WORKERD_URL names a
  // standalone workerd (local or self-hosted) and only applies without the binding.
  const workerdUrl = env.WORKERD ? undefined : env.CF_WORKERD_URL?.trim() || undefined;
  const workerd =
    env.WORKERD || workerdUrl
      ? new CfWorkerdClient({
          ...(env.WORKERD ? { fetcher: env.WORKERD } : {}),
          ...(workerdUrl ? { baseUrl: workerdUrl } : {}),
          ...(workerdToken ? { authToken: workerdToken } : {}),
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(onCapObserved ? { onCapObserved } : {}),
        })
      : undefined;

  const workerdExec =
    env.WORKERD || workerdUrl
      ? new CfWorkerdExec({
          ...(env.WORKERD ? { fetcher: env.WORKERD } : {}),
          ...(workerdUrl ? { baseUrl: workerdUrl } : {}),
          ...(workerdToken ? { authToken: workerdToken } : {}),
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(onCapObserved ? { onCapObserved } : {}),
        })
      : undefined;

  const builds = options.builds ?? sharedBuilds;
  const redrawAsset = env.IMAGES ? createCloudflareImagesAssetRedraw(env.IMAGES) : undefined;
  const redrawPicture = env.IMAGES ? createCloudflareImagesRedraw(env.IMAGES) : undefined;
  const vault = env.TOKEN_ENCRYPTION_KEY?.trim() ? new WorkerAesTokenVault(env.TOKEN_ENCRYPTION_KEY) : undefined;
  const mailer = createWorkerMailer(env, options.fetch);

  const aeCfg = cfAnalyticsConfigFromEnv(envMap);
  const analyticsFetch: typeof globalThis.fetch | undefined =
    options.fetch ??
    (env.WORKERD
      ? (input, init) => {
          const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (urlStr.includes("/v1/analytics/ingest")) {
            return env.WORKERD!.fetch(input, init);
          }
          return globalThis.fetch(input, init);
        }
      : undefined);
  const analytics = aeCfg || env.BOT_EVENTS_AE
    ? new CfAnalyticsClient({
        ...(aeCfg ?? {}),
        ...(env.BOT_EVENTS_AE ? { directDataset: env.BOT_EVENTS_AE } : {}),
        ...(analyticsFetch ? { fetch: analyticsFetch } : {}),
      })
    : undefined;
  const analyticsSink = analytics?.canWrite ? new AnalyticsSink({ cfClient: analytics }) : undefined;

  // Register per-Db pure-Workers stores and Cloudflare Analytics Engine OLAP reads/writes.
  if (db) {
    if (blobsStore) registerVersionBlobStore(db, blobsStore);
    if (analytics) {
      registerClickHouseReader(db, {
        readsEnabled: false,
        cfClient: analytics,
        cfReadsEnabled: env.CF_ANALYTICS_READS !== "false",
      });
    }
    if (analyticsSink) registerOpsAnalyticsSink(db, analyticsSink);
  }

  const nodeName = WORKER_NODE_NAME;
  const sessionId = `cf-worker-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const publicUrl = env.PUBLIC_URL?.trim() || PRODUCTION_URL;
  const publicAliases = (env.PUBLIC_ALIASES ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  const sharedAppId = env.DISCORD_APPLICATION_ID?.trim() || "";
  const internalSecret = env.INTERNAL_SECRET?.trim() || "";
  const sessionSecret = env.SESSION_SECRET?.trim() || "";
  const scanLoginConfig = sessionSecret && env.SCAN_LOGIN_SECRET && env.SCAN_LOGIN_USER && env.SCAN_LOGIN_IPS
    ? { secret: env.SCAN_LOGIN_SECRET, user: env.SCAN_LOGIN_USER, ips: env.SCAN_LOGIN_IPS }
    : undefined;
  const camelRunUrl = env.CAMELRUN_URL?.trim() || "https://run.camelai.com";
  const camelRunApiKey = env.CAMELRUN_API_KEY?.trim() || "";

  const workerdStore =
    db && workerd
      ? new WorkerdBotStore({
          db,
          client: () => Promise.resolve(workerd as unknown as WorkerdClient),
          ...(activeIsolateCaches
            ? {
                knownShards: activeIsolateCaches.knownShards,
                knownMigrations: activeIsolateCaches.knownMigrations,
                lastRecordedSize: activeIsolateCaches.lastRecordedSize,
              }
            : {}),
        })
      : undefined;
  const store: BotStoreLike | undefined = options.store ?? workerdStore;
  const pool: CodeExecutor | undefined = options.pool ?? workerdExec;

  let voiceController: WorkerVoiceController | undefined;
  let voice: WorkerVoiceProxy | undefined = env.VOICE_SERVICE
    ? createWorkerVoiceProxy(env.VOICE_SERVICE, env, db)
    : undefined;

  const directory = db
    ? new PgBotDirectory(
        db,
        async (bot, guild) => {
          await voice?.leave(bot, guild).catch(() => {});
        },
        db,
        activeIsolateCaches?.directory,
      )
    : undefined;

  const versions = db
    ? new Versions(db, {
        objects: blobsStore,
        s3Only: env.BOT_VERSIONS_S3_ONLY === "true" && Boolean(blobsStore),
        ...(activeIsolateCaches
          ? {
              bundleCache: activeIsolateCaches.versionBundles,
              releasedMetaCache: activeIsolateCaches.releasedMeta,
            }
          : {}),
      })
    : undefined;

  const alertTo = (env.OPS_ALERT_TO ?? "support@camelai.com")
    .split(",")
    .map((address) => address.trim())
    .filter(Boolean);
  const alertMail = mailer && alertTo.length ? { mailer: mailer.mailer, from: mailer.from, to: alertTo } : undefined;
  let signinCfg: ReturnType<typeof signinClientFromEnv> | undefined;
  try {
    signinCfg = signinClientFromEnv(envMap);
  } catch {
    signinCfg = undefined;
  }
  if (db) {
    const signinId = signinCfg?.clientId ?? env.DISCORD_SIGNIN_CLIENT_ID?.trim();
    const camelIds = [sharedAppId, ...(signinId ? [signinId] : [])].filter(Boolean);
    configureDmStops(db, camelIds, alertMail);
  }

  const rest = env.DISCORD_TOKEN
    ? new DiscordRest({
        ...(db ? { dmStops: new AppDmStops(db, "camel") } : {}),
        token: env.DISCORD_TOKEN,
        ...(env.DISCORD_API_BASE ? { baseUrl: env.DISCORD_API_BASE } : {}),
      })
    : undefined;

  // Fallback REST instance for internal wiring when `db` is present in unit tests without `DISCORD_TOKEN`.
  const effectiveRest =
    rest ??
    new DiscordRest({
      ...(db ? { dmStops: new AppDmStops(db, "camel") } : {}),
      token: env.DISCORD_TOKEN ?? "unconfigured",
      ...(env.DISCORD_API_BASE ? { baseUrl: env.DISCORD_API_BASE } : {}),
    });
  // Discord quarantined camelBot for DM spam on 2026-11-17. Owner notices and first-user tips pace their backlog
  // after an outage: one request a second sends a two-request DM about every two seconds.
  const noticeRest = new DiscordRest({
    ...(db ? { dmStops: new AppDmStops(db, "camel") } : {}),
    token: env.DISCORD_TOKEN ?? "unconfigured",
    ...(env.DISCORD_API_BASE ? { baseUrl: env.DISCORD_API_BASE } : {}),
    globalPerSecond: 1,
  });

  // Fed by the gateway dispatches this isolate handles (handleGatewayDispatch); a channel or role it hasn't seen is
  // looked up within ROUTING_LOOKUP_MS. Hosts and personas look threads up with their own clients (they pass them).
  const lookupRest = routingLookupRest(env.DISCORD_TOKEN ?? "unconfigured", env.DISCORD_API_BASE);
  const threads = isolateThreads(lookupRest);
  const botRoles = isolateBotRoles(lookupRest);

  // Safe product settings parsing (never throws on optional production vars in tests).
  let paidSkus = null as ReturnType<typeof parseCreditSkus>;
  try {
    paidSkus = parseCreditSkus(env.CREDIT_SKUS);
  } catch {
    paidSkus = null;
  }
  let stripePrices: ReturnType<typeof parseStripePrices> = null;
  let stripeMode: TierRolloutMode = "off";
  let monthlyFreeTier: TierRolloutMode = "off";
  let tierGatesMode: TierRolloutMode = "off";
  let tierCapacity: TierRolloutMode = "off";
  try { monthlyFreeTier = parseRolloutMode(env.MONTHLY_FREE_TIER, "off"); } catch { console.error("Invalid MONTHLY_FREE_TIER"); }
  try { tierGatesMode = parseRolloutMode(env.TIER_GATES, "off"); } catch { console.error("Invalid TIER_GATES"); }
  try { tierCapacity = parseRolloutMode(env.TIER_CAPACITY, "off"); } catch { console.error("Invalid TIER_CAPACITY"); }
  if (env.STRIPE_SECRET_KEY) {
    try { stripePrices = parseStripePrices(env.STRIPE_PRICES); } catch { console.error("Invalid STRIPE_PRICES"); }
    try { stripeMode = parseRolloutMode(env.STRIPE_CHECKOUT, "off"); } catch { console.error("Invalid STRIPE_CHECKOUT"); }
  }
  const paidOn = paidSkus !== null;
  const opsAccess = productionOpsAccess();
  const team = opsAccess.mcpUsers ?? OPS_MCP_USERS;
  const gptCostMultiplier = parseGptCostMultiplier(env.GPT_CREDIT_MULTIPLIER, DEFAULT_GPT_COST_MULTIPLIER);
  const dailyUsd = FREE_TIER.botDailyUsd;
  const previewDailyUsd = BUILDER_LIMITS.dailyUsd;
  const decideDailyUsd = Number(env.DECIDE_DAILY_USD ?? 0.25) || 0.25;
  let parsedBuilderV2Tenant: BuilderV2Tenant | undefined;
  try {
    parsedBuilderV2Tenant = builderV2TenantFromEnv(env.BUILDER_V2_TENANT);
  } catch {
    parsedBuilderV2Tenant = undefined;
  }
  const v2Tenant: BuilderV2Tenant = parsedBuilderV2Tenant ?? {
    tenantId: "cf-worker",
    apiKey: camelRunApiKey || "unconfigured",
    url: `${camelRunUrl.replace(/\/+$/, "").replace(/\/v2$/, "")}/v2`,
  };
  const boundFetch = options.fetch ?? (env.CAMELRUN_V2 || env.CAMELRUN_INGRESS ? createEnvFetch(env) : undefined);
  const camelRunConfig = {
    url: camelRunUrl,
    apiKey: camelRunApiKey || "unconfigured",
    ...(boundFetch ? { fetch: boundFetch } : {}),
    v2: v2Tenant,
  };
  // The builders' own tenant and client (BUILDER_V2_TENANT, the CAMELRUN_V2 binding), and the catalog their settings
  // make, as src/app/node.ts syncs it: only with that tenant, and CAMELRUN_SKILLS on. A malformed switch leaves it off.
  let syncBuilderSkillsImpl: WorkerNode["syncBuilderSkills"];
  if (parsedBuilderV2Tenant) {
    const { tenantId } = parsedBuilderV2Tenant;
    try {
      const templates = builderTemplates(env.BUILDER_TEMPLATES);
      if (camelRunSkillsEnabled(env.CAMELRUN_SKILLS)) {
        syncBuilderSkillsImpl = async (now = new Date()) => syncBuilderSkills({
          db,
          client: new CamelRun(camelRunConfig),
          tenantId,
          catalog: camelBuilderSkills({ templates, paid: paidOn }),
          now,
          signal: AbortSignal.timeout(30_000),
        });
      }
    } catch (error) {
      console.error(JSON.stringify({ type: "cf_worker_skills_sync_off", error: error instanceof Error ? error.message : String(error) }));
    }
  }

  let dispatcher: Dispatcher | undefined;
  let rounds: WorkerRounds | undefined;
  let schedules: Schedules | undefined;
  let sharedThreads: ThreadMap | undefined;
  let botMessages: BotMessageOptions | undefined;
  let botChatBreaker: WorkerBotChatBreaker | undefined;
  let testServers: TestServerCounts | undefined;
  let ownerNoticesLease: Ownership | undefined;
  let feeds: Feeds | undefined;
  let webhooks: Webhooks | undefined;
  let pagePictures: PagePictures | undefined;
  let imageAssets: BotImageAssets | undefined;
  let apps: DiscordApps | undefined;
  let personas: Personas | undefined;
  let authorizations: BotAuthorizations | undefined;
  let secrets: BotSecrets | undefined;
  let previewFiles: PreviewFiles | undefined;
  let credits: EndUserCredits | undefined;
  let purchases: Purchases | undefined;
  let stripePurchases: StripePurchases | undefined;
  let madeWithOff: MadeWithOff | undefined;
  let ai: CamelRunAi | undefined;
  let agents: BotAgents | undefined;
  let turns: Turns | undefined;
  let erlcFeed: ErlcFeed | undefined;
  let auth: Auth | undefined;
  let journey: BotJourney | undefined;
  let scanLogin: WorkerNode["scanLogin"];
  let oauth: OAuth | undefined;
  let bots: Bots | undefined;
  let builder: Builder | undefined;
  let templateUpdates: TemplateUpdates | undefined;
  let ownerNotices: OwnerNotices | undefined;
  let runTemplateUpdatesSweep: WorkerNode["runTemplateUpdatesSweep"];
  let runOwnerNotices: WorkerNode["runOwnerNotices"];
  let help: Help | undefined;
  let twitch: Twitch | undefined;
  let robloxLink: RobloxLinkPages | undefined;
  let api: ((request: Request) => Promise<Response | null>) | undefined;
  let ops: ((request: Request) => Promise<Response | null>) | undefined;
  let opsMcp: ((request: Request) => Promise<Response>) | undefined;
  let triage: (() => Triage | undefined) | undefined;
  let runOpsTickImpl: ((now?: Date) => Promise<OpsTickResult>) | undefined;
  let refreshOpsServers: ((now?: Date) => Promise<OpsServersRefreshResult>) | undefined;
  let runMoneyTickImpl: ((now?: Date) => Promise<MoneyTickResult>) | undefined;
  let referralsSettled: (() => Promise<void>) | undefined;
  let agentTools: ((request: Request, bot: string) => Promise<Response>) | undefined;
  let dmChat: DmChat | undefined;
  let dms: DmCounts | undefined;
  let builderDm: BuilderDm | undefined;
  let camel: WorkerNode["camel"];
  let asks: DmAsks | undefined;
  let firstUsers: FirstUsers | undefined;
  let activityLaunch: ReturnType<typeof createActivityLaunch> | undefined;
  let signedInUser: ((request: Request) => Promise<string | null>) | undefined;
  let inbox: WorkerInbox | undefined;
  let refreshOpsSpend: ((now?: Date) => Promise<OpsSpendRefreshResult>) | undefined;
  /** What `flushCounters` writes, by name: each service's own flush, registered where it is made. */
  const flushes: Array<{ name: string; flush: () => Promise<void> }> = [];

  // Event dispatcher: uses real `Dispatcher` when wired (unless test overrides via `options.onDispatchEvent`).
  // Throws and `{ ran: false, retry: true }` outcomes (including one-off alarms after a lost workerd/network answer)
  // stay with `WorkerInbox`, which retries the exact same claim and delivery key — matching Node's `Inbox` — so
  // `BotDatabase.delivered(delivery)` sees an already-committed alarm handler and deletes it instead of firing twice.
  const dispatchEvent = async (event: BotEvent, deliveryKey: string, signal?: AbortSignal): Promise<Dispatched | void> => {
    if (signal?.aborted) {
      return { ran: false, reason: "invocation lease fenced", retry: true };
    }
    if (options.onDispatchEvent || dispatcher) {
      const eventWithDelivery = "delivery" in event && event.delivery ? event : { ...event, delivery: deliveryKey };
      let result: Dispatched | void;
      try {
        result = options.onDispatchEvent
          ? await options.onDispatchEvent(event, deliveryKey, signal)
          : await dispatcher?.dispatch(eventWithDelivery, undefined, signal);
      } catch (error) {
        if (signal?.aborted) {
          return { ran: false, reason: "invocation lease fenced", retry: true };
        }
        throw error;
      }
      if (!result || result.ran) return result;
      if (signal?.aborted) {
        return { ran: false, reason: "invocation lease fenced", retry: true };
      }
      if (!result.retry && !result.skipped && !result.recorded) {
        const expectedDrop =
          result.reason === "the bot is paused" ||
          result.reason === "the bot has no released version" ||
          result.reason === "the alarm was cancelled, replaced or claimed again";
        const log = expectedDrop ? console.log : console.warn;
        log(
          JSON.stringify({
            type: "cf_worker_event_dropped",
            bot: event.bot,
            kind: event.kind,
            reason: result.reason,
          }),
        );
      }
      return result;
    }
    if (!workerd) return;
    // Minimal fallback when only `WORKERD` is bound without Postgres/store.
    const shardId = event.guild ? `${event.bot}:${event.guild}` : event.bot;
    const guest = workerd.exec({ shard: shardId, nativeSql: true, delivery: deliveryKey });
    try {
      const version = versions ? await versions.released(event.bot) : null;
      if (!version) return;
      guest.send({
        type: "request",
        id: deliveryKey,
        method: "execute",
        params: {
          bot: event.bot,
          version: version.version,
          script: version.script,
          event,
          delivery: deliveryKey,
        },
      });
    } finally {
      guest.end();
    }
  };

  // This invocation's place in the cluster (INVOCATION_LEASE_MS): what the inbox, DM asks and the purchases' lease name.
  // Joins lazily on first use, renews every INVOCATION_HEARTBEAT_MS while alive (zero extra queries on fast requests),
  // and leaves immediately in `close()`.
  const lease = db
    ? new Ownership(db, {
        node: `${sessionId}-inbox`,
        ttlMs: INVOCATION_LEASE_MS,
        heartbeatMs: INVOCATION_HEARTBEAT_MS,
        autoRenew: true,
      })
    : undefined;
  if (db && lease) {
    const invocation = lease;
    const jobs = env.JOBS_QUEUE;
    inbox = new WorkerInbox({
      db,
      node: invocation.node,
      session: () => invocation.sessionId,
      dispatch: dispatchEvent,
      join: () => invocation.join(),
      onFence: (listener) => invocation.onFence(listener),
      // A retry is woken by the queue after its backoff; without one (tests, local), by the cron sweep.
      ...(jobs
        ? {
            wake: (wake: InboxWake, delayMs: number) =>
              jobs.send({ kind: "inbox_retry", ...wake }, { delaySeconds: Math.max(1, Math.ceil(delayMs / 1000)) }),
          }
        : {}),
    });
  }

  // Wire full production control-plane services whenever Postgres (`db`) is available.
  if (db && directory && versions && inbox && lease) {
    const ownership = lease;
    const registrar = new CommandRegistrar({
      rest: effectiveRest,
      applicationId: sharedAppId || "0",
      directory,
    });

    let paidCreditsRef: PaidCredits | undefined;
    const tierGates = new TierGates({
      db,
      mode: tierGatesMode,
      get paidCredits() { return paidCreditsRef; },
    });

    apps =
      vault && sharedAppId
        ? new DiscordApps({
            db,
            tierGates,
            vault,
            publicUrl,
            sharedApplicationId: sharedAppId,
            ...(env.DISCORD_API_BASE ? { apiBase: env.DISCORD_API_BASE } : {}),
            ...(paidOn ? { madeWithOff: true } : {}),
            ...(activeIsolateCaches ? { readyAppCache: activeIsolateCaches.readyApps } : {}),
          })
        : undefined;

    authorizations =
      apps && vault && sessionSecret
        ? new BotAuthorizations({
            db,
            vault,
            apps,
            sign: (value) => sealWith(sessionSecret, value),
            redirectUri: new URL("/auth/install/callback", publicUrl).toString(),
            ...(env.DISCORD_API_BASE ? { apiBase: env.DISCORD_API_BASE } : {}),
          })
        : undefined;

    const admin = { directory, registrar, ...(apps ? { apps } : {}) };
    const serverProfiles = new ServerProfiles({
      db,
      rest: effectiveRest,
      appId: sharedAppId || "0",
      bioTest: bioTestFromEnv(env.BIO_TEST),
      ...(paidOn ? { madeWithOff: true } : {}),
    });
    sharedThreads = threads;
    // Bots hearing bots (src/discord/hear-bots.ts): durable across isolates (isolate state + BotLimitsDO),
    // with trip logs tracked in RequestScope so `db.end()` never cancels the `bot_logs` insert.
    botChatBreaker = new WorkerBotChatBreaker({
      state: options.botChatBreakerState ?? isolateBotChatBreakerState,
      ...(env.BOT_LIMITS ? { namespace: env.BOT_LIMITS } : {}),
      ...(internalSecret ? { secret: internalSecret } : {}),
      ...(options.now ? { now: options.now } : {}),
      tripped: (note) => {
        console.log(JSON.stringify({ type: "bot_chat_breaker", scope: note.scope, channel: note.channel, author: note.author, bots: note.bots, until: new Date(note.until).toISOString() }));
        for (const bot of note.bots) limitHit(`bot_chat_${note.scope}`, bot, null);
        const logTrip = db
          .query<{ id: string | number; bot: string; at: Date }>(
            "insert into bot_logs (bot, event_id, level, message, at) select bot, 0, 'warn', $2, now() from unnest($1::text[]) as bot returning id, bot, at",
            [note.bots, note.message],
          )
          .then((result) => {
            if (analyticsSink && result.rows.length) {
              analyticsSink.recordBotLogs(result.rows.map((row) => ({ id: row.id, bot: row.bot, event_id: 0, level: "warn", message: note.message, at: row.at ?? new Date() })));
            }
          })
          .catch((error) => console.error(JSON.stringify({ type: "bot_chat_breaker_log_failed", error: error instanceof Error ? error.message : String(error) })));
        if (options.background) options.background(logTrip, "bot_chat_breaker_log");
        else void logTrip;
      },
    });
    botMessages = {
      camelUsers: sharedAppId ? [sharedAppId] : [],
      roles: botRoles,
      breaker: botChatBreaker,
    };
    secrets = vault ? new BotSecrets({ db, vault }) : undefined;
    personas =
      vault && sharedAppId
        ? new Personas({
            db,
            rest: effectiveRest,
            applicationId: sharedAppId,
            vault,
            publicUrl,
            threads,
          })
        : undefined;

    schedules = new Schedules(db, { tierGates });
    if (env.SCHEDULER && env.SCHEDULE_ALARM_WAKE !== "off") {
      const schedulerNs = env.SCHEDULER;
      let localArmState: { alarmAt: number; minAtMs: number } | null = null;
      const getArmState = () => (activeIsolateCaches ? activeIsolateCaches.schedulerArmState : localArmState);
      const setArmState = (next: { alarmAt: number; minAtMs: number } | null) => {
        if (activeIsolateCaches) activeIsolateCaches.schedulerArmState = next;
        else localArmState = next;
      };
      schedules.onSet = (at, source) => {
        if (source !== "alarm") return;
        const now = Date.now();
        const atMs = at.getTime();
        if (atMs - now > ALARM_WAKE_WITHIN_MS) return;
        const current = getArmState();
        if (current && now < current.alarmAt && Math.max(atMs, current.minAtMs) >= current.alarmAt - 250) {
          return;
        }
        const optimisticAlarmAt = Math.max(now + 1_000, atMs);
        let optimistic: { alarmAt: number; minAtMs: number } | null = null;
        if (!current || now >= current.alarmAt) {
          optimistic = { alarmAt: optimisticAlarmAt, minAtMs: now + 1_000 };
          setArmState(optimistic);
        } else if (optimisticAlarmAt < current.alarmAt) {
          optimistic = { alarmAt: current.alarmAt, minAtMs: Math.min(current.minAtMs, optimisticAlarmAt) };
          setArmState(optimistic);
        }
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (internalSecret) headers["x-internal-secret"] = internalSecret;
        const arm = schedulerNs
          .get(schedulerNs.idFromName("global"), ENAM_LOCATION_HINT)
          .fetch("https://scheduler.internal/arm", {
            method: "POST",
            headers,
            body: JSON.stringify({ atMs, precise: true }),
          })
          .then(async (res) => {
            if (!res.ok) {
              await res.arrayBuffer().catch(() => {});
              if (optimistic && getArmState() === optimistic) setArmState(null);
              return;
            }
            const data = (await res.json().catch(() => null)) as { alarmAt?: unknown; minAtMs?: unknown } | null;
            if (typeof data?.alarmAt === "number" && Number.isFinite(data.alarmAt)) {
              const minAtMs =
                typeof data.minAtMs === "number" && Number.isFinite(data.minAtMs) ? data.minAtMs : data.alarmAt;
              setArmState({ alarmAt: data.alarmAt, minAtMs });
            }
          })
          .catch((error) => {
            if (optimistic && getArmState() === optimistic) setArmState(null);
            console.error(JSON.stringify({ type: "cf_worker_scheduler_arm_failed", at: at.toISOString(), error: error instanceof Error ? error.message : String(error) }));
          });
        if (options.background) options.background(arm, "scheduler_arm");
        else void arm;
      };
    } else if (env.JOBS_QUEUE && env.SCHEDULE_ALARM_WAKE !== "off") {
      const queue = env.JOBS_QUEUE;
      const woken = new Set<number>();
      schedules.onSet = (at, source) => {
        if (source !== "alarm") return;
        const delayMs = at.getTime() - Date.now();
        if (delayMs > ALARM_WAKE_WITHIN_MS) return;
        const second = Math.floor(at.getTime() / 1000);
        if (woken.has(second)) return;
        woken.add(second);
        const send = queue
          .send({ kind: "schedule_claim", round: 0, wake: true }, { delaySeconds: Math.max(0, Math.ceil(delayMs / 1000)) })
          .catch((error) => console.error(JSON.stringify({ type: "cf_worker_alarm_wake_failed", at: at.toISOString(), error: error instanceof Error ? error.message : String(error) })));
        if (options.background) options.background(send, "schedule_alarm_wake");
        else void send;
      };
    }
    webhooks = new Webhooks(db, publicUrl);
    const feedOutbound = new Outbound({
      maxResponseBytes: FEED_LIMITS.bytes,
      maxFileBytes: FEED_LIMITS.bytes,
      perMinute: 1000,
      perMinuteBytes: 1024 * 1024 * 1024,
      ...(options.fetch || rawGlobalFetch ? { fetch: options.fetch ?? rawGlobalFetch } : {}),
    });
    feeds = new Feeds(db, feedOutbound);

    const helpTo = (env.HELP_TO ?? HELP_TO_DEFAULT)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const creatorsMode = (
      env.CREATORS === "off" || env.CREATORS === "team" || env.CREATORS === "on"
        ? env.CREATORS
        : DEFAULT_CREATORS_MODE
    ) as CreatorsMode;
    const rewardsMode = (
      env.CREDIT_REWARDS === "off" || env.CREDIT_REWARDS === "team" || env.CREDIT_REWARDS === "on"
        ? env.CREDIT_REWARDS
        : DEFAULT_REWARDS.mode
    );
    const rewardsMonthlyCredits = Number(env.REWARDS_MONTHLY_CREDITS ?? DEFAULT_REWARDS.monthlyCredits) || DEFAULT_REWARDS.monthlyCredits;
    const referralsMode = (
      env.REFERRALS === "off" || env.REFERRALS === "team" || env.REFERRALS === "on"
        ? env.REFERRALS
        : "off"
    ) as ReferralMode;
    const referralsMonthlyUsd = Number(env.REFERRALS_MONTHLY_USD ?? DEFAULT_REFERRALS.monthlyUsd) || DEFAULT_REFERRALS.monthlyUsd;

    let creatorsRef!: Creators;
    credits = new EndUserCredits({
      db,
      camelRun: camelRunConfig,
      builderDailyUsd: previewDailyUsd,
      botDailyUsd: dailyUsd,
      decideDailyUsd,
      triageDailyUsd: TRIAGE_DAILY_USD,
      paid: paidOn || !!stripePrices,
      creatorCovered: (user) => creatorsRef.covered(user),
      team,
      gptCostMultiplier,
      monthlyFreeTier,
      ...(env.MONTHLY_FREE_TIER_CUTOFF ? { monthlyFreeTierCutoff: env.MONTHLY_FREE_TIER_CUTOFF } : {}),
    });
    credits.useV2Runtime(v2RuntimeUrl(v2Tenant), v2Tenant.apiKey, boundFetch);

    const referrals = new Referrals({
      db,
      credits,
      ownership,
      mode: referralsMode,
      monthlyUsd: referralsMonthlyUsd,
      team,
      notices: {
        publicUrl,
        dm: (user, text, kind = "referral") => ownerNoticeDm(effectiveRest, user, text, undefined, undefined, kind),
      },
    });

    const rewards = new Rewards({
      db,
      credits,
      ownership,
      mode: rewardsMode,
      monthlyCredits: rewardsMonthlyCredits,
      team,
      notices: {
        publicUrl,
        dm: (user, text, kind = "reward") => ownerNoticeDm(effectiveRest, user, text, undefined, undefined, kind),
      },
    });

    creatorsRef = new Creators({
      db,
      credits,
      ownership,
      mode: creatorsMode,
      team,
      role: { rest: effectiveRest, guild: CREATOR_ROLE.guild, name: CREATOR_ROLE.name },
      notices: {
        publicUrl,
        dm: (user, text, kind = "creator") => ownerNoticeDm(effectiveRest, user, text, undefined, undefined, kind),
      },
      ...(mailer && helpTo.length
        ? {
            onApplied: async (application) => {
              await mailer.mailer.send(
                { from: `camel bots <${mailer.from}>`, to: helpTo, ...creatorApplicationEmail(application, publicUrl) },
                AbortSignal.timeout(15_000),
              );
            },
            onVideo: async (video) => {
              await mailer.mailer.send(
                {
                  from: `camel bots <${mailer.from}>`,
                  to: helpTo,
                  ...creatorVideoEmail({ ...video, id: video.creator }, publicUrl),
                },
                AbortSignal.timeout(15_000),
              );
            },
          }
        : {}),
    });
    const creators = creatorsRef;

    purchases =
      paidSkus && sharedAppId
        ? new Purchases({
            db,
            ownership,
            rest: effectiveRest,
            credits,
            skus: paidSkus,
            applicationId: sharedAppId,
            node: nodeName,
          })
        : undefined;
    const paidCredits: PaidCredits | undefined = purchases;
    paidCreditsRef = paidCredits;
    madeWithOff = paidCredits
      ? new MadeWithOff({ db, paidCredits, ownership, ...(apps ? { apps } : {}) })
      : undefined;
    if (purchases && madeWithOff) {
      const madeWith = madeWithOff;
      const creditsRef = credits;
      purchases.onPlan = (owner) => {
        const work = Promise.allSettled([
          madeWith.refreshOwner(owner).catch((error) => {
            console.error(JSON.stringify({ type: "made_with_off_refresh_owner_failed", owner, error: error instanceof Error ? error.message : String(error) }));
          }),
          creditsRef.applyAllowances(owner).catch(() => {}),
        ]);
        if (options.background) options.background(work, "made_with_off_refresh_owner");
        else void work;
      };
    }
    if (env.STRIPE_SECRET_KEY && stripePrices) {
      stripePurchases = new StripePurchases({ db, credits, prices: stripePrices, team, publicUrl, node: nodeName, mode: stripeMode,
        client: new StripeClient({ secretKey: env.STRIPE_SECRET_KEY, fetch: options.fetch }),
        webhookSecret: env.STRIPE_WEBHOOK_SECRET,
        portalConfiguration: env.STRIPE_PORTAL_CONFIGURATION?.trim() || undefined });
      const madeWith = madeWithOff;
      const creditsRef = credits;
      stripePurchases.onPlan = owner => {
        const refresh = Promise.allSettled([
          madeWith ? madeWith.refreshOwner(owner) : Promise.resolve(),
          creditsRef.applyAllowances(owner),
        ]);
        if (options.background) options.background(refresh, "stripe-plan-refresh");
        else void refresh.catch(() => {});
      };
    }
    rounds = { serverProfiles, registrar, serverCommands: createServerCommandWorker(db, registrar, apps, directory) };

    // A builder turn's referral qualification (src/api/builder.ts `counted`) runs in the background: kept here so the
    // request's scope drains it before the pool closes, instead of a `void` that `db.end()` could cut.
    const referralQualifications = new Set<Promise<unknown>>();
    const qualifyReferral = (owner: string): Promise<void> => {
      const work = referrals.qualify(owner);
      referralQualifications.add(work);
      void work.catch(() => undefined).finally(() => referralQualifications.delete(work));
      return work;
    };
    referralsSettled = async () => { while (referralQualifications.size) await Promise.allSettled([...referralQualifications]); };

    // The money jobs (src/app/money-tick.ts): what src/app/node.ts runs on timers, once per `money_tick` queue job, each
    // under this invocation's own lease (one name per tick, as the ops tick), dry by default (MONEY_JOBS).
    const moneyJobs = buildMoneyJobs({
      credits,
      v2: { baseUrl: v2RuntimeUrl(v2Tenant), apiKey: v2Tenant.apiKey, fetch: boundFetch ?? fetch },
      rewards,
      referrals,
      creators,
      ...(madeWithOff ? { madeWithOff } : {}),
    });
    runMoneyTickImpl = (now = new Date()) => {
      const lease = new Ownership(db, {
        node: `${sessionId}-money`,
        ttlMs: INVOCATION_LEASE_MS,
        heartbeatMs: INVOCATION_HEARTBEAT_MS,
        autoRenew: true,
      });
      return runMoneyTick({ db, ownership: lease, mode: moneyJobsMode(env.MONEY_JOBS), jobs: moneyJobs, now, background: options.background });
    };

    const aiStats = new AiCallStats();
    flushes.push({ name: "ai_stats", flush: () => aiStats.flush(db, nodeName) });
    ai = new CamelRunAi({
      db,
      url: camelRunUrl,
      apiKey: camelRunApiKey || "unconfigured",
      dailyUsd,
      stats: aiStats,
      credits,
      nativeTextApiKey: v2Tenant.apiKey,
      v2Tenant,
      ...(env.BOT_MODEL ? { model: env.BOT_MODEL } : {}),
      ...(env.BOT_MODEL_FALLBACK ? { fallbackModel: env.BOT_MODEL_FALLBACK } : {}),
      ...(boundFetch ? { fetch: boundFetch } : {}),
    });

    const runs = new PreviewRuns(db);

    if (picturesStore && redrawPicture) {
      pagePictures = new PagePictures({
        db,
        objects: picturesStore,
        host: resolvePictureHost(env, publicUrl),
        camelRun: new CamelRun(camelRunConfig),
        sign: (key, type, seconds) => picturesStore.signedGet(key, type, seconds),
        redraw: redrawPicture,
      });
    }
    if (picturesStore) {
      imageAssets = new BotImageAssets({
        db,
        objects: picturesStore,
        redraw: redrawAsset,
        camelRun: new CamelRun(camelRunConfig),
      });
    }

    previewFiles =
      blobsStore && sessionSecret
        ? new PreviewFiles({ db, objects: blobsStore, publicUrl, secret: sessionSecret })
        : undefined;

    // Unique per-invocation lease owner for `BotAgents` and `Turns` (matching `BuilderDm`), so concurrent Workers
    // cannot share `"cf-worker"` and steal or double-stream each other's active agent turns.
    const turnsNode = `${nodeName}:${crypto.randomUUID()}`;

    agents = new BotAgents({
      db,
      camelRun: camelRunConfig,
      versions,
      node: turnsNode,
      dailyUsd,
      transcribe: (bot, audio) => ai!.transcribe(bot, audio),
      credits,
      runs,
      previewDailyUsd,
      ...(env.BOT_MODEL ? { model: env.BOT_MODEL } : {}),
      v2Tenant,
      previewTranscribe: (owner, bot, audio) => ai!.transcribe({ bot, preview: { owner } }, audio),
      publicUrl,
      onStarted: (turnId) => {
        const q = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
        if (q) {
          const send = q.send({ kind: "agent_turn", turnId, leaseNode: turnsNode }).catch((error) => {
            console.error(
              JSON.stringify({
                type: "cf_worker_agent_turn_enqueue_failed",
                turnId,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          });
          if (options.background) options.background(send, "agent_turn_enqueue");
          else void send;
        }
      },
    });

    if (env.VOICE_SERVICE) {
      voiceController = createWorkerVoice({
        voiceService: env.VOICE_SERVICE,
        env,
        db,
        directory,
        restOf: async (bot) => {
          const profile = await directory.bot(bot);
          return profile?.app && apps ? (await apps.client(profile.app)).rest : effectiveRest;
        },
        camelRun: new CamelRun(camelRunConfig),
        publicUrl,
        sharedAppId: sharedAppId || "0",
        credits,
        agents,
        blobsStore,
        analytics: analyticsSink,
        nodeName,
        accept: async (key, events) => {
          const event = events[0];
          if (event?.kind !== "recording" || event.recording.endedBy !== "callEnded") return inbox!.accept(key, events);
          // ctx.voice.leave holds the bot's turn. Persist the notification before returning, but let the
          // invocation track its dispatch: the recording handler needs that same turn to run.
          const dispatch = await inbox!.prepare(key, events, db, options.background);
          dispatch();
        },
        released: (bot) => versions.released(bot),
      });
      voice = voiceController;
    }

    const fetchHosts = new FetchHosts();
    flushes.push({ name: "fetch_hosts", flush: () => fetchHosts.flush(db) });
    const outbound = new Outbound({
      fetchHosts,
      localGet: url => previewFiles?.localGet(url),
      ...(options.fetch || rawGlobalFetch ? { fetch: options.fetch ?? rawGlobalFetch } : {}),
    });

    const roblox = {
      client: new Roblox(),
      links: new RobloxLinks(db),
      publicUrl,
      erlc: new Erlc({ ...(env.ERLC_API_KEY ? { apiKey: env.ERLC_API_KEY } : {}) }),
    };

    if (roblox.erlc.authenticated && secrets) {
      erlcFeed = new ErlcFeed({
        db,
        erlc: roblox.erlc,
        secret: async (bot, name) => (await secrets!.values(bot, [name]))[name],
        deliver: (key, events) => inbox!.accept(key, events),
      });
    }

    dms = new DmCounts(db);
    testServers = new TestServerCounts(db);
    const interactionInbox = (event: InteractionEvent) =>
      inbox!.submit(`int:${event.interaction.id}`, [{ ...event, delivery: `int:${event.interaction.id}` }]).then(() => {});
    dmChat = new DmChat({
      rest: effectiveRest,
      directory,
      db,
      dms,
      applicationId: sharedAppId || "0",
      dispatch: interactionInbox,
      publicUrl,
    });
    // Instantiate `DmAsks` outside `mode !== "dispatch"` so `/_internal/gateway/dispatch` can hold DMs, ask
    // "Who's this for?", handle cant-read notes, and track DM edits/deletes without assembling the full web API.
    const asksGatewayState = new PgGatewayState(db);
    asks = new DmAsks({
      db,
      node: ownership.node,
      session: () => ownership.sessionId,
      rest: effectiveRest,
      directory,
      chat: dmChat,
      dms,
      inbox: (key, events) => inbox!.submit(`shared:${key}`, events),
      builder: async (message, via) => {
        const q = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
        if (q) {
          await q.send({ kind: "builder_dm_message", message, via });
          return;
        }
        if (builderDm) {
          builderDm.start();
          await builderDm.receive(message, via);
          await builderDm.drainFor(45_000);
        }
      },
      claim: (key) => asksGatewayState.claim(`shared:${key}`),
    });

    const twitchCfg = twitchFromEnv(envMap);
    twitch = !("off" in twitchCfg)
      ? new Twitch({
          db,
          // Unique per invocation so concurrent Worker invocations never share `twitch_lease`.
          node: `${nodeName}:${crypto.randomUUID()}`,
          api: new TwitchApi({ ...twitchCfg, ...(options.fetch ? { fetch: options.fetch } : {}) }),
          eventsubSecret: twitchCfg.eventsubSecret,
          callbackUrl: new URL(TWITCH_WEBHOOK_PATH, publicUrl).toString(),
          dispatch: (key, events) => inbox!.accept(key, events),
        })
      : undefined;
    if (twitch) {
      // On Workers, never arm a 1s setTimeout that fires after `db.end()`; enqueue a `twitch` round instead.
      let twitchKicked = false;
      twitch.kick = () => {
        if (twitchKicked) return;
        twitchKicked = true;
        const q = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
        if (!q) return;
        const send = q.send({ kind: "round", round: "twitch" }, { delaySeconds: 1 }).catch((error) => {
          console.error(JSON.stringify({ type: "cf_worker_twitch_kick_enqueue_failed", error: error instanceof Error ? error.message : String(error) }));
        });
        if (options.background) options.background(send, "twitch_kick");
        else void send;
      };
    }

    const copies = new PgServerCopies({
      db,
      directory,
      rest: effectiveRest,
      ...(apps ? { apps } : {}),
      sharedAppId: sharedAppId || "0",
      server: new PreviewServer(db),
    });

    // Wire real `Dispatcher` when a bot store is available (`WorkerdBotStore(CfWorkerdClient)` or injected test store).
    if (store) {
      let parsedBreaker: ReturnType<typeof breakerLimits> | undefined;
      try {
        parsedBreaker = breakerLimits(envMap);
      } catch {
        parsedBreaker = undefined;
      }
      // A bot's caps across isolates (H6): its Discord limiters and its fetch cap are read from its BotLimitsDO before
      // each of its events and written back after. Unbound (tests, a deploy without the DO): per isolate, as before.
      const botLimits = env.BOT_LIMITS
        ? createBotLimitsSync(env.BOT_LIMITS, {
            actions: isolateLimiters.limiter,
            creates: isolateLimiters.createLimiter,
            moderation: isolateLimiters.moderationLimiter,
            deletes: isolateLimiters.deleteLimiter,
            dms: isolateLimiters.dmLimiter,
            joins: isolateLimiters.joinLimiter,
            pings: isolateLimiters.pingLimiter,
            fetch: outbound,
          }, { state: isolateBotLimitsState, ...(internalSecret ? { secret: internalSecret } : {}) })
        : undefined;
      dispatcher = new Dispatcher({
        tierCapacity,
        team,
        reuseRoutedMetadata: true,
        ...(activeIsolateCaches
          ? {
              botTierCache: activeIsolateCaches.botTierCache,
              routeCheckCache: activeIsolateCaches.routeCheck,
              payloadSampledDay: activeIsolateCaches.payloadSampledDay,
              backgroundRecord: Boolean(options.background),
            }
          : {}),
        copies,
        imageAssets,
        testServers,
        publicUrl,
        ...(botLimits ? { limits: botLimits } : {}),
        background: options.background,
        node: nodeName,
        db,
        store,
        versions,
        schedules,
        webhooks,
        feeds,
        internalSecret,
        ...(pool ? { pool } : {}),
        dms,
        dmChat,
        ...(analyticsSink ? { analytics: analyticsSink } : {}),
        ...(twitch ? { twitch } : {}),
        outbound,
        ...(secrets ? { secrets } : {}),
        ai,
        roblox,
        ...(previewFiles ? { previewFiles } : {}),
        agents,
        ...(voice ? { voice } : {}),
        discord: {
          pictures: pagePictures,
          rest: effectiveRest,
          applicationId: sharedAppId || "0",
          directory,
          ...isolateLimiters,
          ...(authorizations ? { authorizations } : {}),
          ...(parsedBreaker ? { breaker: parsedBreaker } : {}),
          threads,
          ...(apps ? { apps } : {}),
          ...(personas ? { personas } : {}),
          leave: (bot, guild) => leaveGuild(admin, bot, guild),
          ...(env.SHARED_PRESENCE === "on" ? { sharedPresence: true } : {}),
          presence: poolPresenceReader(env, sharedAppId || "0"),
        },
      });
    }

    let previewDeliver:
      | ((event: AgentEvent, preview: PreviewTurn, costUsd: number) => Promise<Dispatched>)
      | undefined;

    turns = new Turns({
      db,
      node: turnsNode,
      agents,
      dailyUsd,
      credits,
      dispatch: async (event) =>
        dispatcher
          ? dispatcher.dispatch(event)
          : dispatchEvent(event, event.delivery ?? event.turn).then(() => ({
              ran: true as const,
              node: nodeName,
              outcome: { ok: true as const, worked: true, wallMs: 0, logs: [] },
            })),
      discord: async (bot) => {
        const profile = await directory.bot(bot);
        return profile?.app && apps ? (await apps.client(profile.app)).rest : effectiveRest;
      },
      directory,
      dms,
      dmChat,
      ...(personas ? { personas } : {}),
      runs,
      ...(previewFiles ? { previewFiles } : {}),
      previewDeliver: (event, preview, costUsd) =>
        previewDeliver
          ? previewDeliver(event, preview, costUsd)
          : Promise.resolve({ ran: false as const, reason: "Previews are not served on this node", retry: true }),
    });

    const release = async (bot: string, version: number, healBase?: number, actor?: string) => {
      const stored = await versions.get(bot, version);
      if (!stored) throw new Error(`Bot ${bot} has no version ${version}`);
      const profile = await directory.bot(bot);
      if (!profile) throw new Error(`Bot ${bot} has no Discord profile`);
      botCommand(profile, stored.manifest);
      const prepared = await agents!.prepare(bot, profile.name, stored.manifest);
      if (stored.manifest.twitch && !twitch) throw new Error(TWITCH_OFF_RELEASE);
      await transaction(db, async (sql) => {
        await tierGates.assertCanGoLive(bot, sql, actor);
        await versions.release(bot, version, sql, healBase);
        await schedules!.sync(bot, stored.manifest, sql, actor);
        if (twitch) await twitch.sync(bot, stored.manifest, sql);
        else await sql.query("delete from twitch_follows where bot = $1", [bot]);
        await webhooks!.sync(bot, stored.manifest, sql);
        await feeds!.sync(bot, stored.manifest, sql);
      });
      twitch?.kick();
      await releaseBot(admin, bot, stored.manifest);
      await agents!.apply(bot, prepared);
      if (voice && "released" in voice && typeof voice.released === "function") {
        const releasedManifest = stored.manifest;
        const work = Promise.resolve(voice.released(bot, releasedManifest)).catch((error) => {
          console.error(JSON.stringify({ type: "voice_released_failed", bot, error: error instanceof Error ? error.message : String(error) }));
        });
        if (options.background) options.background(work, "voice_released");
        else await work;
      }
    };

    const usageCamelRun = new CamelRun(camelRunConfig);
    const parsedCapUsd = Number(env.CAMELRUN_MONTHLY_CAP_USD);
    const camelRunCapUsd = Number.isFinite(parsedCapUsd) && parsedCapUsd > 0 ? parsedCapUsd : 10_000;
    refreshOpsSpend = async (now = new Date()): Promise<OpsSpendRefreshResult> => {
      const result: OpsSpendRefreshResult = { usageRows: 0, monthUsd: null, errors: [] };
      const saveState = (key: string, value: unknown) =>
        db.query(
          `insert into ops_state (key, value, updated_at) values ($1, $2, $3)
           on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
          [key, JSON.stringify(value), now],
        );

      // 1. Refresh CamelRun's daily meter (`camelrun_usage_daily`) & monthly spend (`ops_state['camelrun_spend']`).
      const days = usageMonthDays(now);
      let rows: Awaited<ReturnType<CamelRun["usage"]>> | null = null;
      try {
        rows = await usageCamelRun.usage(days);
        const spentUsd = monthTotal(rows, now);
        result.usageRows = rows.length;
        result.monthUsd = spentUsd;
        await saveState("camelrun_spend", {
          month: now.toISOString().slice(0, 7),
          spentUsd,
          capUsd: camelRunCapUsd,
          at: now.toISOString(),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        result.errors.push(`camelrun_spend: ${msg}`);
        console.error(JSON.stringify({ type: "ops_camelrun_spend_failed", error: msg }));
      }
      if (rows) {
        try {
          await saveUsage(db, rows, days, now);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          result.errors.push(`camelrun_usage: ${msg}`);
          console.error(JSON.stringify({ type: "ops_camelrun_usage_failed", error: msg }));
        }
      }

      // 2. Refresh CamelRun busy agents peak (`ops_state['camelrun_busy']`).
      try {
        const { busy, limit } = await usageCamelRun.busyAgents();
        const day = now.toISOString().slice(0, 10);
        const { rows: [prev] } = await db.query<{ value: string }>(
          "select value from ops_state where key = 'camelrun_busy'",
        );
        let kept: { day?: string; peak?: number } | null = null;
        try {
          kept = prev?.value ? JSON.parse(prev.value) : null;
        } catch {
          kept = null;
        }
        const peak = Math.max(busy, kept?.day === day && typeof kept.peak === "number" ? kept.peak : 0);
        result.busy = busy;
        await saveState("camelrun_busy", { day, busy, peak, limit, at: now.toISOString() });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        result.errors.push(`camelrun_busy: ${msg}`);
        console.error(JSON.stringify({ type: "ops_camelrun_busy_failed", error: msg }));
      }

      // 3. Refresh today's builder spend (`builder_spend_daily`) & paid credit balances/days (`credit_balance_days`, `credit_days`).
      if (credits) {
        const spendSignal = AbortSignal.timeout(20_000);
        try {
          const done = await captureBuilderSpend(
            db,
            (owner, signal) => creditBuilderSpent(db, credits!, owner, signal),
            { perRound: 30, signal: spendSignal },
          );
          result.builderRead = done.read;
          result.builderClosed = done.closed;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          result.errors.push(`builder_spend: ${msg}`);
          console.error(JSON.stringify({ type: "builder_spend_capture_failed", error: msg }));
        }

        if (paidOn || stripePrices) {
          const creditSignal = AbortSignal.timeout(20_000);
          try {
            const done = await captureCreditDays(
              db,
              {
                list: credits.endUsers.list.bind(credits.endUsers),
                days: credits.days.bind(credits),
              },
              { team, perRound: 30, signal: creditSignal, now },
            );
            result.creditHolders = done.holders;
            result.creditDaysRead = done.read;
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            result.errors.push(`credit_days: ${msg}`);
            console.error(JSON.stringify({ type: "credit_days_capture_failed", error: msg }));
          }
        }
      }

      console.log(JSON.stringify({ type: "cf_worker_ops_spend_refresh", ...result }));
      return result;
    };

    // Both the HTTP routes and the dispatch-mode retry round need the resolver.
    if (env.BOT_JOURNEY_ENABLED === "true") {
      const salesSecret = env.BOT_JOURNEY_SALES_SECRET?.trim();
      let off: { reason: string; error?: string } | undefined;
      if (!salesSecret) {
        off = { reason: "missing_sales_secret" };
      } else {
        const salesUrl = env.BOT_JOURNEY_SALES_URL?.trim() || "https://camelai.com";
        const rawExportSecret = env.BOT_JOURNEY_EXPORT_SECRET?.trim();
        let exportSecret: string | undefined;
        if (rawExportSecret) {
          try {
            signedHeaders(rawExportSecret, "{}");
            exportSecret = rawExportSecret;
          } catch {
            if (!lastJourneyExportOff) {
              lastJourneyExportOff = true;
              console.error(JSON.stringify({ type: "bot_journey_export_off", reason: "invalid_export_secret" }));
            }
          }
        }
        const internalUsers = [...new Set([
          ...team,
          ...(env.BOT_JOURNEY_INTERNAL_USERS ?? "").split(",").map((value) => value.trim()).filter(Boolean),
        ])];
        try {
          journey = new BotJourney({
            db, publicUrl, salesUrl, salesSecret, internalUsers,
            ...(exportSecret ? { exportSecret } : {}),
            ...(options.fetch ? { fetch: options.fetch } : {}),
          });
        } catch (error) {
          off = { reason: "invalid_config", error: error instanceof Error ? error.message : String(error) };
        }
      }
      if (off) {
        const line = JSON.stringify({ type: "bot_journey_off", ...off });
        if (line !== lastJourneyOff) {
          lastJourneyOff = line;
          console.error(line);
        }
      }
    }

    if (options.mode !== "dispatch") {
    const creditLedger = new CreditLedger({ db, credits });
    const draftsV2 = {
      apiKey: v2Tenant.apiKey,
      url: v2RuntimeUrl(v2Tenant),
      ...(boundFetch ? { fetch: boundFetch } : {}),
    };
    const drafts = new Drafts(db, (bot) => draftKey(publicUrl, bot), draftsV2);
    const postAs = { rest: effectiveRest, directory, ...(apps ? { apps } : {}), ...(personas ? { personas } : {}) };

    let botsRef: Bots | undefined;
    firstUsers = new FirstUsers({
      db,
      publicUrl,
      rest: effectiveRest,
      applicationId: sharedAppId || "0",
      post: (bot, channel, content, scope) => postAsBot(postAs, bot, channel, content, scope),
      channels: (bot, guild) => botsRef!.channels(guild, bot),
      systemChannel: (bot, guild) => botsRef!.systemChannel(guild, bot),
      channelOf: (bot, channel) => channelAs(postAs, bot, channel),
      recordSent: (bot, channel, message) => directory.recordSent(bot, channel, message),
    });

    activityLaunch = createActivityLaunch({
      db,
      rest: effectiveRest,
      directory,
      sharedApp: sharedAppId || "0",
      publicUrl,
      // This launcher lives one request; what Discord said lives in the isolate, read again after 10 minutes.
      state: options.activityState ?? sharedActivityState,
      maxAgeMs: SHARED_ACTIVITY_MAX_AGE_MS,
    });

    const effectiveSessionSecret = sessionSecret || "cf-worker-ephemeral-session-secret";
    const discordClientSecret = env.DISCORD_CLIENT_SECRET?.trim() || "";
    const signinApp = webSigninClient(
      { clientSecret: discordClientSecret, ...(signinCfg ? { signin: signinCfg } : {}) },
      sharedAppId || "0",
    );

    auth = new Auth({
      db,
      ...(journey ? { journey } : {}),
      background: options.background,
      referrals,
      creators,
      credits,
      team,
      publicUrl,
      clientId: signinApp.clientId,
      clientSecret: signinApp.clientSecret,
      ...(signinCfg ? { legacyClient: { clientId: sharedAppId || "0", clientSecret: discordClientSecret } } : {}),
      sessionSecret: effectiveSessionSecret,
      ...(env.DISCORD_OAUTH_BASE ? { oauthBase: env.DISCORD_OAUTH_BASE } : {}),
      ...(env.DISCORD_API_BASE ? { apiBase: env.DISCORD_API_BASE } : {}),
    });
    if (scanLoginConfig) scanLogin = createScanLogin(db, auth, scanLoginConfig, team, nodeName, scanLoginLimit ??= new ClientLimit(10));
    signedInUser = async (request) => (await auth!.session(request))?.user.id ?? null;

    // `Bots` needs a `Dispatcher` instance; if no store was bound, create a minimal Dispatcher over an empty in-memory store stub.
    const effectiveDispatcher =
      dispatcher ??
      new Dispatcher({
        ...(activeIsolateCaches ? { botTierCache: activeIsolateCaches.botTierCache } : {}),
        copies,
        imageAssets,
        testServers,
        publicUrl,
        node: nodeName,
        db,
        store: {
          async open() {
            throw new Error("WORKERD binding is not configured");
          },
          async release() {},
          async destroy() {},
          async close() {},
        },
        versions,
        schedules,
        webhooks,
        feeds,
        internalSecret,
        ...(pool ? { pool } : {}),
        dms,
        dmChat,
        outbound,
        ai,
        agents,
        ...(voice ? { voice } : {}),
        discord: {
          pictures: pagePictures,
          rest: effectiveRest,
          applicationId: sharedAppId || "0",
          directory,
          limiter: new SendLimiter(),
          threads,
        },
      });

    let builderRef: Builder | undefined;
    bots = new Bots({
      ...(journey ? { journey } : {}),
      tierGates,
      copies,
      imageAssets,
      voiceLibrary: new CamelRun(camelRunConfig),
      db,
      webhooks,
      admin: { ...admin, directory },
      versions,
      dispatcher: effectiveDispatcher,
      release,
      rest: effectiveRest,
      ...(pool ? { pool } : {}),
      builds,
      runs,
      ...(previewFiles ? { previewFiles } : {}),
      profiles: serverProfiles,
      sharedAppId: sharedAppId || "0",
      qualifyReferral,
      onPreviewReset: (bot, generation) => agents!.removePreview(bot, generation),
      onDelete: async (bot) => {
        const results = await Promise.allSettled([builderRef?.remove(bot), agents!.removeBot(bot)]);
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      },
      drafts,
      ...(voice ? { voice } : {}),
      ...(secrets ? { secrets } : {}),
      firstUsers,
      ...(madeWithOff ? { madeWith: madeWithOff } : {}),
    });
    botsRef = bots;
    previewDeliver = (event, preview, costUsd) => bots!.previewAgentEvent(event, preview, costUsd);

    // Lightweight routes (/api/me, /healthz, /events) skip ensureTemplatesLoaded() on cold isolates;
    // only construct TemplateUpdates when the templates bundle is loaded (or in non-R2 test environments).
    if (!env.BLOBS || hasBundledTemplates()) {
      templateUpdates = templateUpdatesOrOff({ db, bots, drafts, versions,
        enabled: () => autoUpdatesFromEnv(envMap) });
    }
    if (templateUpdates) {
      const updates = templateUpdates;
      runTemplateUpdatesSweep = async () => {
        const lease = new Ownership(db, {
          node: `${sessionId}-templates`,
          ttlMs: INVOCATION_LEASE_MS,
          heartbeatMs: INVOCATION_HEARTBEAT_MS,
        });
        try {
          await lease.start();
          await new TemplateUpdatesSweep({ updates, ownership: lease,
            batch: () => autoUpdatesBatchFromEnv(envMap) }).run();
        } finally {
          await lease.close();
        }
      };
    }

    const publicLinksMode = env.PUBLIC_LINKS === "off" ? "off" : "on";
    const publicLinks = new PublicLinks({
      db,
      tierGates,
      bots,
      publicUrl,
      ...(voice ? { voice: voice as unknown as ConstructorParameters<typeof PublicLinks>[0]["voice"] } : {}),
      reportSecret: effectiveSessionSecret,
      mode: publicLinksMode,
      sharedPresence: env.SHARED_PRESENCE === "on",
    });

    const reports = new IssueReports({
      db,
      node: nodeName,
      ...(mailer ? { mailer: mailer.mailer, from: mailer.from } : {}),
    });

    if (camelRunApiKey) {
      let resolvedPromptMode: ReturnType<typeof promptMode> = "full";
      try {
        resolvedPromptMode = promptMode(env.BUILDER_PROMPT);
      } catch {
        resolvedPromptMode = "full";
      }
      builder = new Builder({
        background: options.background,
        imageAssets,
        afterTransfer: bot => [agents!.ownershipChanged(bot), madeWithOff?.apply([bot])],
        sharedActivity: activityLaunch.sharedKnown,
        qualifyReferral,
        templateUpdates,
        db,
        bots,
        publicLinks,
        creditLedger,
        auth,
        serverCopies: copies,
        testServers,
        publicUrl,
        ...(publicAliases.length ? { publicAliases } : {}),
        camelRun: { url: camelRunUrl, apiKey: camelRunApiKey, ...(boundFetch ? { fetch: boundFetch } : {}) },
        v2Tenant,
        ...(env.BUILDER_V2_MODEL ? { v2Model: env.BUILDER_V2_MODEL } : {}),
        ...(env.MANAGER_V2_MODEL ? { v2ManagerModel: env.MANAGER_V2_MODEL } : {}),
        managerFollowMs: 0,
        managerOnFollow: (id) => {
          const q = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
          if (q) {
            const send = q.send({ kind: "manager_step", briefId: id }, { delaySeconds: 3 }).catch((error) => {
              console.error(
                JSON.stringify({
                  type: "cf_worker_manager_step_enqueue_failed",
                  briefId: id,
                  error: error instanceof Error ? error.message : String(error),
                }),
              );
            });
            if (options.background) options.background(send, "manager_step_enqueue");
            else void send;
          }
        },
        ...(env.BUILDER_VISION_MODEL ? { visionModel: env.BUILDER_VISION_MODEL } : {}),
        outbound,
        prompt: resolvedPromptMode,
        ...(bioTestFromEnv(env.BIO_TEST) ? { bioTest: true } : {}),
        ...(madeWithOff ? { madeWithOff: true } : {}),
        ...(referralsMode === "on" ? { referrals: true } : {}),
        creators: creatorsMode === "on",
        ...(!builderWeb(env.BUILDER_WEB) ? { web: false } : {}),
        ...(!builderTemplates(env.BUILDER_TEMPLATES) ? { templates: false } : {}),
        ...(!camelRunSkillsEnabled(env.CAMELRUN_SKILLS) ? { v2Skills: false } : {}),
        ...(twitch ? { twitch: true } : {}),
        limits: { dailyUsd: previewDailyUsd },
        ...(apps ? { apps } : {}),
        credits,
        drafts,
        reports,
        firstUsers,
        ...(paidCredits ? { paidCredits } : {}),
        tierGates,
      });
      builderRef = builder;
    }

    const builderCamelRun = new CamelRun({
      ...camelRunConfig,
      builderV2: async (agent) => builder?.v2ForAgent(agent),
    });

    if (builder) {
      builderDm = new BuilderDm({
        db,
        // Its own name per invocation: its leases are its own, so one queue job's stop() (drainFor) releases only the
        // turns it followed, never a turn another job is still following.
        node: `${nodeName}:${crypto.randomUUID()}`,
        builder,
        bots,
        referrals: referralsMode === "on",
        camelRun: builderCamelRun,
        rest: effectiveRest,
        applicationId: sharedAppId || "0",
        directory,
        publicUrl,
        dmChat,
        firstUsers,
        tickMs: 600_000,
        gatherMs: 0,
        ...(boundFetch ? { fetch: boundFetch } : {}),
        ...(paidCredits ? { paidCredits } : {}),
      });
      if (firstUsers) firstUsers.builder = builderDm;
    }

    // `/camel`, the shared app's own command, as src/app/node.ts builds it (handleSharedInteractions answers it).
    const camelBots = bots, hellos = firstUsers, dmBuilder = builderDm, making = builder;
    const channelBots: ChannelBots = {
      owned: (user) => camelBots.list(user),
      alreadyHere: (guild, user) => publicLinks.alreadyHere(guild, user),
      addPublic: (user, bot, guild, channel) => changesVia("discord", () => publicLinks.bindHere(bot, guild, channel, user)),
      // /camel add and remove: changes made in Discord (src/api/bot-changes.ts).
      add: async (user, bot, guild, channel) => {
        if ((await db.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild])).rowCount) {
          await changesVia("discord", () => publicLinks.bindHere(bot, guild, channel, user));
          return;
        }
        await changesVia("discord", () => camelBots.add(user, bot, guild, channel));
        // camel-builder isn't waiting on this add: its hello (if any) is offered in /camel add's private answer.
        const hello = await hellos.offerHere(user, bot).catch((error) => {
          console.error(JSON.stringify({ type: "hello_offer_failed", bot, error: (error as Error).message }));
          return null;
        });
        return hello ? { hello } : {};
      },
      inChannel: (guild, channel) => camelBots.inChannel(guild, channel),
      remove: (bot, guild, channel, by) => changesVia("discord", () => camelBots.unbind(bot, guild, channel, by)),
      appInstallUrl,
      permissions: (bot, on) => camelBots.permissions(bot, on),
      serverPermissions: (guild, bot) => camelBots.serverPermissions(guild, bot),
      sharedAppId: sharedAppId || "0",
      publicUrl,
    };
    // Not synced here: Discord keeps the registered global command. Invite is answered whether or not
    // it's listed, as there.
    const subcommands: CamelSubcommand[] = [addCommand(channelBots), removeCommand(channelBots), helpCommand(publicUrl)];
    if (making) subcommands.push(inviteCommand(referrals, making, publicUrl));
    // The handler is made per call, so what it leaves running (a late reply, /camel create's idea) is that request's.
    camel = (interaction, track) => {
      const create = dmBuilder && createCommand({
        create: (user, channel, idea, guild, locale) => dmBuilder.create(user, channel, idea, guild, locale, (delivery) => {
          // A queue tick follows the idea's turn, as for `cb:`.
          const work = tickAfter(env, dmBuilder, delivery);
          if (track) track(work);
          else void work;
        }),
      });
      return createCamelHandler({
        subcommands: create ? [create, ...subcommands] : subcommands,
        rest: effectiveRest,
        // Under Discord's 3 s with room for a cold isolate.
        budgetMs: 1500,
        ...(track ? { onBackground: track } : {}),
      })(interaction);
    };

    let agentToolsImpl: ((request: Request, bot: string) => Promise<Response>) | undefined;
    agentTools = (request: Request, bot: string) => {
      agentToolsImpl ??= agentToolsHandler({
        db,
        versions,
        dispatch: (event) => effectiveDispatcher.dispatch(event),
        runtime: camelRunUrl,
        publicUrl,
        ...(publicAliases.length ? { publicAliases } : {}),
        tenant: () => builderCamelRun.tenant(),
        v2Tenant,
        ...(boundFetch ? { fetch: boundFetch } : {}),
        previewTool: (input) => bots!.previewTool(input),
      });
      return agentToolsImpl(request, bot);
    };

    const activeVoice = voice;
    const bans = new Bans({
      db,
      node: nodeName,
      publicLinkOff: (bot, reason) => publicLinks.turnOff(bot, "team", true, true, reason),
      unbindServer: (bot, guild) => bots!.unbindServer(bot, guild),
      ...(activeVoice ? { leaveVoice: (bot: string, guild: string) => activeVoice.leave(bot, guild) } : {}),
      ...(builder ? { removeEditor: (bot: string, person: string) => builder!.sharing.removeByTeam(bot, person) } : {}),
      removeCreator: (user, reason, author) => creators.remove(user, { reason, author }),
      ...(builder ? { stopBuilder: (user: string) => builder!.stopTurn(user) } : {}),
    });
    const migrationRepair = new MigrationRepair({
      db,
      bots,
      sources: (bot, version) => drafts.version(bot, version),
    });
    const sourceRepair = new SourceRepair({ db, bots, drafts });
    const alarmRepair = schedules ? new AlarmRepair({ db, schedules, node: nodeName }) : undefined;

    const oauthCounts = new OAuthCounts({ db, node: nodeName });
    // The hour so far, not only a turned hour: an isolate may not live to see the hour turn.
    flushes.push({ name: "oauth_counts", flush: () => oauthCounts.close() });
    oauth = new OAuth({
      db,
      auth,
      publicUrl,
      ...(publicAliases.length ? { publicAliases } : {}),
      secret: env.MCP_OAUTH_SECRET?.trim() || effectiveSessionSecret,
      opsUsers: new Set(team),
      counts: oauthCounts,
    });

    let opsMcpImpl: ((request: Request) => Promise<Response>) | undefined;
    opsMcp = (request: Request) => {
      opsMcpImpl ??= createOpsMcp({
        db,
        journey: { enabled: Boolean(journey), exportConfigured: Boolean(journey?.config.exportSecret) },
        gptCostMultiplier,
        oauth: oauth!,
        team,
        runtime,
        code: bots,
        bans,
        migrationRepair,
        ...(alarmRepair ? { alarmRepair } : {}),
        ...(env.GATEWAY_CONTROL ? { gatewayReconnect: (shardId: number, fresh: boolean) => requestSharedShardReconnect(env, shardId, fresh) } : {}),
        transcripts: builderCamelRun,
        codeUsers: opsAccess.mcpCodeUsers,
        supportUsers: opsAccess.mcpSupportUsers,
        support: { credits: credits!, purchases },
        node: nodeName,
        triage: () => triage?.(),
        referrals: referrals.options,
        rewards: rewards.options,
        ...(opsSqlDb ? { sqlDb: opsSqlDb } : {}),
      });
      return opsMcpImpl(request);
    };

    const mailCfg = mailer ? { mailer: mailer.mailer, from: mailer.from } : {};
    const emails = new ContactEmails({ db, secret: effectiveSessionSecret, publicUrl, ...mailCfg });
    help = new Help({
      db,
      credits,
      release: version || env.RELEASE_SHA?.trim()
        ? { version: version?.id ?? "cloudflare-workers", sha: env.RELEASE_SHA?.trim() || null }
        : undefined,
      bots,
      ...(builder ? { builder } : {}),
      publicUrl,
      to: env.HELP_TO ?? HELP_TO_DEFAULT,
      ...mailCfg,
      node: nodeName,
      onDeliver: async () => {
        const q = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
        if (q) {
          await q.send({ kind: "help_deliver" });
          return;
        }
        await help!.deliver();
      },
    });

    robloxLink = robloxLinkPages({
      links: roblox.links,
      roblox: roblox.client,
      publicUrl,
      seal: (value) => auth!.seal(value),
      unseal: (value) => auth!.unseal(value),
      discord: {
        clientId: signinApp.clientId,
        clientSecret: signinApp.clientSecret,
        ...(env.DISCORD_API_BASE ? { apiBase: env.DISCORD_API_BASE } : {}),
        ...(env.DISCORD_OAUTH_BASE ? { oauthBase: env.DISCORD_OAUTH_BASE } : {}),
      },
      ...(env.ROBLOX_CLIENT_ID && env.ROBLOX_CLIENT_SECRET
        ? { oauth: { clientId: env.ROBLOX_CLIENT_ID, clientSecret: env.ROBLOX_CLIENT_SECRET } }
        : {}),
    });

    const opsReadTokens = (env.OPS_READ_TOKEN ?? "").split(",").map(token => token.trim()).filter(Boolean);
    const readTokens = OpsReadTokens.from(opsReadTokens);

    const activity =
      vault && sharedAppId
        ? {
            db,
            vault,
            secret: effectiveSessionSecret,
            rest: async (app: string) =>
              app === sharedAppId ? effectiveRest : (await apps!.client(app)).rest,
          }
        : undefined;

    let startsMode: ReturnType<typeof templateStartsMode> = "off";
    try {
      startsMode = templateStartsMode(env.TEMPLATE_STARTS);
    } catch {
      startsMode = "off";
    }

    const autocomplete = autocompleteConfigFromEnv(envMap);
    api = createApi({
      ...(journey ? { journey } : {}),
      stripePurchases,
      tierGates,
      ...(options.now ? { now: options.now } : {}),
      state: options.apiState ?? isolateApiState,
      ...(activity ? { activity: { ...activity, startLimiter: createPublicRequestLimiter(env.PUBLIC_LIMITS, { secret: env.INTERNAL_SECRET }) } } : {}),
      publicRequestLimiter: createPublicRequestLimiter(env.PUBLIC_LIMITS, { secret: env.INTERNAL_SECRET }),
      sharedActivity: activityLaunch.sharedKnown,
      publicLinks,
      ...(pagePictures ? { pagePictures } : {}),
      pagesEnabled: env.PAGES_ENABLED !== "false",
      ...(env.PAGES_IMAGE_HOST ? { pageImageHost: env.PAGES_IMAGE_HOST } : {}),
      robloxLink,
      auth,
      bots,
      guildAccess: new GuildAccess({ db, auth, targets: bots }),
      serverCopies: copies,
      testServers,
      referrals,
      rewards,
      creators,
      ideas: new Ideas(db),
      templateStarts: new TemplateStarts(db, startsMode, team),
      ...(builder ? { builder } : {}),
      ...(camelRunApiKey ? { dictate: (audio, signal) => ai!.dictate(audio, signal) } : {}),
      ...(autocomplete ? { autocomplete } : {}),
      firstUsers,
      directory,
      mcp: { db, oauth, camelRun: builderCamelRun },
      ops: {
        db,
        team,
        runtime,
        readTokens,
        referrals: referrals.options,
        rewards: rewards.options,
      },
      ...(apps ? { apps } : {}),
      ...(authorizations
        ? {
            authorizations: {
              store: authorizations,
              dispatch: (event: AuthorizedEvent, key: string) => inbox!.submit(key, [event]),
            },
          }
        : {}),
      publicUrl,
      ...(publicAliases.length ? { publicAliases } : {}),
      discord: {
        clientId: sharedAppId || "0",
        clientSecret: discordClientSecret,
        ...(env.DISCORD_API_BASE ? { apiBase: env.DISCORD_API_BASE } : {}),
      },
      help,
      emails,
      frontDoor: new FrontDoorCounts(db),
      ...(paidCredits ? { paidCredits } : {}),
      creditLedger,
    });

    const opsCamelRun = new CamelRun({
      ...camelRunConfig,
      builderV2: async (agent) => builder?.v2ForAgent(agent),
    });

    if (apps) {
      const noticeSettings = ownerNoticesFromEnv(envMap);
      const tips = new FirstUserNotices({
        db, rest: noticeRest, publicUrl, hellos: firstUsers,
        ...(mailer ? { mail: mailer } : {}),
        idea: camelRunIdeas({ ...camelRunConfig, ...(env.BOT_MODEL ? { model: env.BOT_MODEL } : {}) }),
        stopUrl: (user) => tipsStopUrl(publicUrl, user, (value) => auth!.seal(value)),
        recordSent: (bot, channel, message) => directory.recordSent(bot, channel, message),
        winBack: noticeSettings.winBack,
      });
      const notices = (lease: Ownership) => new OwnerNotices({
        db, ownership: lease, rest: noticeRest, publicUrl,
        send: noticeSettings.send, tips, sendTips: noticeSettings.tips,
        referrals: referralsMode === "on",
        monthlyFreeTier,
        tierCapacity: { mode: tierCapacity, team },
        team,
        ...(mailer ? { mail: mailer } : {}),
        ...(paidCredits ? { paidCredits, creditLedger, botDailyUsd: dailyUsd } : {}),
      });
      ownerNoticesLease = new Ownership(db, {
        node: `${sessionId}-notices`,
        ttlMs: INVOCATION_LEASE_MS,
        heartbeatMs: INVOCATION_HEARTBEAT_MS,
      });
      ownerNotices = notices(ownerNoticesLease);
      runOwnerNotices = async () => {
        const lease = new Ownership(db, {
          node: `${sessionId}-notices`,
          ttlMs: INVOCATION_LEASE_MS,
          heartbeatMs: INVOCATION_HEARTBEAT_MS,
        });
        try {
          await lease.start();
          await notices(lease).run();
        } finally {
          await lease.close();
        }
      };
    }

    // The ops plane on Workers (src/ops/tick.ts): what src/app/node.ts starts on timers runs here from the `ops_tick`
    // and `ops_servers_refresh` queue jobs the cron enqueues, each invocation under a lease of its own.

    // The alert-triage agent's tools (/ops/triage/mcp, docs/operations/triage-agent.md): with TRIAGE=on and the
    // camel-triage GitHub App's three credentials as Worker secrets; built on first use (a request, the ops tools, a tick).
    // Triage operates on watcher findings and builder reports.
    const triageGitHub: GitHubAppConfig | undefined =
      env.GITHUB_APP_ID && env.GITHUB_APP_INSTALLATION_ID && env.GITHUB_APP_PRIVATE_KEY
        ? {
            appId: env.GITHUB_APP_ID.trim(),
            installationId: env.GITHUB_APP_INSTALLATION_ID.trim(),
            privateKey: env.GITHUB_APP_PRIVATE_KEY.includes("\n") ? env.GITHUB_APP_PRIVATE_KEY : env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n"),
            repo: env.TRIAGE_REPO?.trim() || "qaml-ai/camel-bots",
            ...(rawGlobalFetch ? { fetch: rawGlobalFetch } : {}),
          }
        : undefined;
    const wholeEnv = (value: string | undefined) => (value && /^\d+$/.test(value.trim()) ? Number(value.trim()) : undefined);
    const triageLimits = {
      ...(wholeEnv(env.TRIAGE_USER_FAULT_BOTS) ? { userFaultBots: wholeEnv(env.TRIAGE_USER_FAULT_BOTS)! } : {}),
      ...(wholeEnv(env.TRIAGE_USER_FAULT_HOURS) ? { userFaultHours: wholeEnv(env.TRIAGE_USER_FAULT_HOURS)! } : {}),
      ...(wholeEnv(env.TRIAGE_SIGNAL_PEOPLE) ? { signalPeople: wholeEnv(env.TRIAGE_SIGNAL_PEOPLE)! } : {}),
      ...(wholeEnv(env.TRIAGE_SIGNAL_HOURS) ? { signalHours: wholeEnv(env.TRIAGE_SIGNAL_HOURS)! } : {}),
      ...(wholeEnv(env.TRIAGE_SIGNAL_QUIET_HOURS) ? { signalQuietHours: wholeEnv(env.TRIAGE_SIGNAL_QUIET_HOURS)! } : {}),
      ...(wholeEnv(env.TRIAGE_FUNNEL_DROP_PERCENT) && wholeEnv(env.TRIAGE_FUNNEL_DROP_PERCENT)! <= 100 ? { funnelDropPercent: wholeEnv(env.TRIAGE_FUNNEL_DROP_PERCENT)! } : {}),
    };
    const triageWrites: TriageWrites = env.TRIAGE_WRITES === "on" ? "on" : env.TRIAGE_WRITES === "off" ? "off" : "dry-run";
    let triageImpl: Triage | undefined;
    let triageBuilt = false;
    triage = () => {
      if (triageBuilt) return triageImpl;
      triageBuilt = true;
      if (env.TRIAGE !== "on") return undefined;
      if (!triageGitHub) {
        console.log(JSON.stringify({ type: "triage_off", reason: "the GitHub App's credentials are not set" }));
        return undefined;
      }
      try {
        triageImpl = new Triage({
          db,
          gptCostMultiplier,
          team,
          publicUrl,
          camelRun: opsCamelRun,
          github: new GitHubApp(triageGitHub),
          v2Tenant,
          runtime: { url: camelRunUrl, ...(boundFetch ? { fetch: boundFetch } : {}) },
          writes: triageWrites,
          limits: triageLimits,
          ...(env.TRIAGE_DIGEST === "email" && alertMail ? { digest: alertMail } : {}),
        });
        console.log(JSON.stringify({ type: "triage_on", writes: triageImpl.writes, repo: triageGitHub.repo, digest: Boolean(env.TRIAGE_DIGEST === "email" && alertMail) }));
      } catch (error) {
        console.error(JSON.stringify({ type: "triage_off", reason: (error as Error).message }));
      }
      return triageImpl;
    };

    // Self-healing (src/ops/healer.ts; docs/operations/self-heal.md), a round each tick: as src/app/node.ts builds it,
    // and only for a tick (no request needs it).
    const healMode: HealMode = env.HEAL_MODE === "on" || env.HEAL_MODE === "shadow" ? env.HEAL_MODE : "off";
    const buildHealer = (): Healer | undefined => {
      if (healMode === "off" || !builder || !bots || !dispatcher) return undefined;
      const healCamelRun = new CamelRun(camelRunConfig);
      const healWorkers = builder.workers;
      const healBots = bots;
      const healDispatcher = dispatcher;
      const healSecrets = secrets;
      return new Healer({
        db,
        ...(blobsStore ? { objects: blobsStore } : {}),
        mode: healMode,
        team,
        node: nodeName,
        ...(pool ? { pool } : {}),
        ...(ai ? { ai } : {}),
        builder: new BuilderHealer(db, builder, builderCamelRun, nodeName),
        sources: (bot, version) => drafts.version(bot, version),
        scratch: (bot, attempt, files, version) => drafts.scratch(bot, attempt, files, version !== undefined ? { version } : undefined),
        worker: (bot, scratch) => healWorkers.ensureHeal(bot, scratch),
        prompt: async (agent, input) => {
          await healCamelRun.prompt(agent, { text: input.text, requestId: input.requestId, spendLimit: { usd: input.spendUsd }, bucket: HEAL_BUCKET, metadata: { heal: input.requestId } }, AbortSignal.timeout(30_000));
        },
        request: (agent, requestId) => healCamelRun.requestOrNull(agent, requestId, AbortSignal.timeout(30_000)),
        abort: async (agent) => { await healCamelRun.abort(agent); },
        bundle: (files) => healBots.bundle("", Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")))),
        check: (files) => healBots.checkDraft({ files, problems: [], ignored: [] }),
        exportDatabase: async (bot) => new Uint8Array(await healDispatcher.exportDatabase(bot)),
        exportServerDatabase: async (bot, guild) => { const copy = await healDispatcher.exportServerDatabase(bot, guild); return copy && new Uint8Array(copy); },
        fetch: (bot, url, init) => outbound.fetch(bot, url, init),
        ...(healSecrets ? { secrets: (bot: string) => healSecrets.host(bot) } : {}),
      });
    };

    // The shared app's counts from Discord, for the watcher's guilds and reach checks (as src/app/node.ts reads them).
    const appReach = async () => {
      const app = await effectiveRest.get<{ approximate_guild_count?: number; approximate_user_install_count?: number; approximate_user_authorization_count?: number; bot?: { public_flags?: number } }>("/applications/@me");
      if (typeof app.approximate_guild_count !== "number") throw new Error("Discord's application has no approximate_guild_count");
      const count = (value: unknown) => (typeof value === "number" ? value : null);
      const verified = typeof app.bot?.public_flags === "number" ? (app.bot.public_flags & (1 << 16)) !== 0 : null;
      return { guilds: app.approximate_guild_count, userInstalls: count(app.approximate_user_install_count), userAuthorizations: count(app.approximate_user_authorization_count), verified };
    };
    const releaseSha = env.RELEASE_SHA?.trim() || null;
    runOpsTickImpl = (now = new Date()) => {
      // This tick's own registration, named after the invocation: the watcher takes `ops:watcher` through it and the
      // tick closes it when done (src/ops/tick.ts says why one name per tick).
      const lease = new Ownership(db, {
        node: `${sessionId}-ops`,
        ttlMs: INVOCATION_LEASE_MS,
        heartbeatMs: INVOCATION_HEARTBEAT_MS,
        autoRenew: true,
      });
      const healer = buildHealer();
      // No `credits`/`usage` reads here: the `ops_spend_refresh` job keeps camelrun_spend, the meter and builder spend.
      const watcher = new OpsWatcher({
        db,
        sharedShards: parsePositiveInt(env.SHARED_SHARD_COUNT, 1, 64),
        ownership: lease,
        camelRun: opsCamelRun,
        referrals: referrals.options,
        rewards: rewards.options,
        node: nodeName,
        team,
        publicUrl,
        ...(alertMail ? { mail: alertMail } : {}),
        external: { appReach },
        ...(healer ? { heal: (signal: AbortSignal) => healer.round(signal) } : {}),
      });
      return runOpsTick({
        db,
        ownership: lease,
        watcher,
        ...(triage?.() ? { triage: triage()! } : {}),
        heartbeat: { node: nodeName, url: publicUrl, session: sessionId, release: { sha: releaseSha }, gateway: "durable-objects" },
        pruneNodesLike: `${nodeName}-%`,
        now,
        ...(options.background ? { background: options.background } : {}),
      });
    };
    refreshOpsServers = (now = new Date()) => {
      const lease = new Ownership(db, {
        node: `${sessionId}-servers`,
        ttlMs: INVOCATION_LEASE_MS,
        heartbeatMs: INVOCATION_HEARTBEAT_MS,
        autoRenew: true,
      });
      return runOpsServersRefresh({
        db,
        ownership: lease,
        servers: (signal) => refreshServers(db, { shared: effectiveRest, signal, ...(apps ? { apps } : {}) }),
        now,
      });
    };

    let opsImpl: ((request: Request) => Promise<Response | null>) | undefined;
    ops = (request: Request) => {
      opsImpl ??= opsHandler({
        db,
        ...(imageAssets ? { imageAssets } : {}),
        ...(pagePictures ? { pictures: pagePictures } : {}),
        publicLinks,
        bans,
        migrationRepair,
        ...(alarmRepair ? { alarmRepair } : {}),
        sourceRepair,
        ...(workerdStore ? { storage: workerdStore } : {}),
        ...(builder ? { builder } : {}),
        ...(templateUpdates ? { templateUpdates } : {}),
        ...(ownerNotices ? { ownerNotices } : {}),
        ...(env.OPS_TOKEN ? { token: env.OPS_TOKEN } : {}),
        ...(oauth ? { operator: oauthOperator(oauth) } : {}),
        ...(env.GATEWAY_CONTROL ? { gatewayReconnect: (shardId: number, fresh: boolean) => requestSharedShardReconnect(env, shardId, fresh) } : {}),
        adminToken: env.OPS_ADMIN_TOKEN,
        readTokens: opsReadTokens,
        scanLogin: scanLoginConfig,
        camelRun: opsCamelRun,
        node: nodeName,
        code: bots,
        aiDailyUsd: dailyUsd,
        referrals,
        creators,
        referralSettings: referrals.options,
        rewardSettings: rewards.options,
        team,
        credits,
        ...(triage?.() ? { triage: triage()! } : {}),
      });
      return opsImpl(request);
    };
    }
  }

  if (!scanLogin && options.mode !== "dispatch") {
    const missing = Object.entries({
      SCAN_LOGIN_SECRET: env.SCAN_LOGIN_SECRET,
      SCAN_LOGIN_USER: env.SCAN_LOGIN_USER,
      SCAN_LOGIN_IPS: env.SCAN_LOGIN_IPS,
      SESSION_SECRET: sessionSecret,
    }).filter(([, value]) => !value?.trim()).map(([binding]) => binding);
    const reason = missing.length ? "missing_bindings" : !auth ? "auth_unavailable" : "invalid_scan_account_or_ips";
    const line = JSON.stringify({ type: "scan_login_off", reason, ...(missing.length ? { missing } : {}) });
    if (line !== lastScanLoginOff) {
      lastScanLoginOff = line;
      console.log(line);
    }
  }

  return {
    env,
    db,
    rounds,
    journey,
    blobsStore,
    picturesStore,
    workerd,
    workerdExec,
    workerdStore,
    store,
    builds,
    redrawPicture,
    vault,
    mailer,
    analytics,
    analyticsSink,
    directory,
    versions,
    rest,
    voice,
    voiceController,
    dispatcher,
    schedules,
    threads: sharedThreads,
    botMessages,
    botChatBreaker,
    testServers,
    feeds,
    webhooks,
    pagePictures,
    apps,
    personas,
    authorizations,
    secrets,
    previewFiles,
    credits,
    purchases,
    stripePurchases,
    madeWithOff,
    ai,
    agents,
    turns,
    erlcFeed,
    auth,
    scanLogin,
    oauth,
    bots,
    builder,
    templateUpdates,
    ownerNotices,
    help,
    twitch,
    robloxLink,
    api,
    ops,
    opsMcp,
    agentTools,
    dmChat,
    dms,
    builderDm,
    camel,
    asks,
    firstUsers,
    activityLaunch,
    signedInUser,
    inbox,
    isolateCaches: activeIsolateCaches,
    sessionId,
    refreshOpsSpend,
    triage,
    runOpsTick: runOpsTickImpl,
    refreshOpsServers,
    runTemplateUpdatesSweep,
    runOwnerNotices,
    runMoneyTick: runMoneyTickImpl,
    syncBuilderSkills: syncBuilderSkillsImpl,
    referralsSettled,
    ...(db
      ? {
          flushCounters: async () => {
            const failed = (name: string, error: unknown) =>
              console.error(JSON.stringify({ type: "cf_worker_flush_failed", name, error: error instanceof Error ? error.message : String(error) }));
            await Promise.all([
              ...flushes.map((f) => f.flush().catch((error) => failed(f.name, error))),
              flushLimitHits(db, nodeName).catch((error) => failed("limit_hits", error)),
              (async () => {
                // As flushDiscordRequests (src/ops/events.ts) writes it, without its per-flush log line: one per
                // invocation would be noise. No AZ on Workers, so no peers' count is read back (the address-wide
                // ceiling in invalid-requests.ts stays per isolate).
                const counts = takeDiscordResponses();
                if (counts.invalid || counts.held || counts.botHeld || counts.repeated) {
                  await opsEvent(db, "discord_invalid_requests", null, { az: null, ...counts }, nodeName);
                }
              })().catch((error) => failed("discord_invalid_requests", error)),
            ]);
          },
        }
      : {}),
    dispatchEvent,
    async close() {
      if (db) {
        if (activeIsolateCaches && !activeIsolateCaches.purchasesSchemaReady && peekPurchasesSchema(db) === true) {
          activeIsolateCaches.purchasesSchemaReady = true;
        }
        registerVersionBlobStore(db, null);
        registerClickHouseReader(db, null);
        registerOpsAnalyticsSink(db, null);
      }
      twitch?.stop();
      workerd?.close();
      workerdExec?.close();
      if (analyticsSink) {
        await analyticsSink.drain().catch(() => {});
      }
      if (ownerNoticesLease) {
        await ownerNoticesLease.close().catch((error) => console.error(JSON.stringify({ type: "cf_worker_notices_lease_close_failed", error: error instanceof Error ? error.message : String(error) })));
      }
      // Leave the cluster: rows this invocation still names (an inbox row whose run failed before done_at) are a dead
      // node's at once, not after INVOCATION_LEASE_MS. Never registered: nothing to delete, one no-op statement.
      if (lease) {
        await lease.close().catch((error) => console.error(JSON.stringify({ type: "cf_worker_lease_close_failed", error: error instanceof Error ? error.message : String(error) })));
      }
      if (ownsDb && db) {
        await db.end().catch(() => {});
      }
      if (opsSqlDb) {
        await opsSqlDb.end().catch(() => {});
      }
    },
  };
}

interface ReadyAppRow {
  application_id: string;
  bot_user_id: string;
  name: string;
  owner: string;
  flags: string | number;
  token: string;
  token_generation: number;
  activity: string | null;
  presence_status: PresenceStatus | null;
  activity_type: ActivityType | null;
  activity_url: string | null;
  reads_presence: boolean | null;
}

export interface ReadyByoApps {
  apps: PoolAppSpec[];
  /** Ready apps whose token could not be unsealed this time: the pools keep their current connections for these. */
  unresolved: string[];
}

/**
 * Loads ready BYO Discord applications from Postgres (over Hyperdrive) and unseals their tokens via
 * `WorkerAesTokenVault`. A database error throws (the caller then reconciles nothing); a token that will not open
 * puts its app in `unresolved` instead of dropping it, so one bad row cannot disconnect a running bot. No ready app at
 * all throws too: the cron calls its list complete, and production has thousands, so none means a bad read (the wrong
 * database, a broken join), not "disconnect every bot". The cost: the very last own app of all, once it stops being
 * ready, stays connected until another is ready.
 */
export async function loadReadyByoApps(
  db: Db,
  vault: WorkerAesTokenVault,
  filter?: { poolIndex: number; poolCount: number },
): Promise<ReadyByoApps> {
  const { rows } = await db.query<ReadyAppRow>(`
    select
      a.application_id,
      a.bot_user_id,
      a.name,
      a.owner,
      a.flags,
      a.token,
      a.token_generation,
      a.activity,
      a.presence_status,
      a.activity_type,
      a.activity_url,
      coalesce((b.manifest ->> 'presence')::boolean, false) as reads_presence
    from discord_apps a
    inner join discord_bots b on b.app = a.application_id
    where a.status = 'ready'
  `);
  if (!rows.length) throw new Error("Postgres listed no ready own apps; their connections are kept as they are");

  const specs: PoolAppSpec[] = [];
  const unresolved: string[] = [];
  for (const row of rows) {
    if (filter && gatewayBucketIndex(row.application_id, filter.poolCount) !== filter.poolIndex) {
      continue;
    }
    try {
      const token = await vault.open(row.application_id, row.token);
      specs.push({
        applicationId: row.application_id,
        token,
        generation: row.token_generation,
        flags: Number(row.flags ?? 0),
        readsPresence: Boolean(row.reads_presence),
        botUserId: row.bot_user_id,
        name: row.name,
        owner: row.owner,
        presence:
          row.activity || (row.presence_status && row.presence_status !== "online")
            ? {
                activity: row.activity,
                status: row.presence_status ?? "online",
                type: row.activity_type ?? "custom",
                url: row.activity_url,
              }
            : null,
      });
    } catch (err) {
      unresolved.push(row.application_id);
      console.error(
        JSON.stringify({
          type: "cf_worker_app_token_open_failed",
          applicationId: row.application_id,
          generation: row.token_generation,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
  return { apps: specs, unresolved };
}

async function handleHealthz(request: Request, node: WorkerNode, details = false): Promise<Response> {
  const url = new URL(request.url);
  const dbParam = url.searchParams.get("db");
  const shouldCheckDb = dbParam === "1" || (dbParam !== "0" && Boolean(node.db));

  let dbStatus: { checked: boolean; ok?: boolean; latencyMs?: number; error?: string } = { checked: false };
  let ok = true;

  if (shouldCheckDb) {
    if (!node.db) {
      ok = false;
      dbStatus = { checked: true, ok: false, error: "hyperdrive_not_configured" };
    } else {
      const started = Date.now();
      try {
        await node.db.query("SELECT 1");
        dbStatus = { checked: true, ok: true, latencyMs: Date.now() - started };
      } catch (error) {
        ok = false;
        dbStatus = {
          checked: true,
          ok: false,
          latencyMs: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }

  if (!details) return jsonResponse({ ok, ...(dbStatus.latencyMs !== undefined ? { latencyMs: dbStatus.latencyMs } : {}) }, ok ? 200 : 503);

  return jsonResponse(
    {
      ok,
      runtime: "cloudflare-workers",
      containers: 0,
      hyperdrive: Boolean(node.env.HYPERDRIVE),
      r2: Boolean(node.env.BLOBS),
      picturesR2: Boolean(node.env.PICTURES),
      images: Boolean(node.env.IMAGES),
      workerd: Boolean(node.env.WORKERD || node.env.CF_WORKERD_URL),
      dispatcher: Boolean(node.dispatcher),
      api: Boolean(node.api),
      ops: Boolean(node.ops),
      gateways: {
        shared: Boolean(node.env.GATEWAY_CONTROL),
        appPool: Boolean(node.env.GATEWAY_CONTROL),
        control: Boolean(node.env.GATEWAY_CONTROL),
        workflow: Boolean(node.env.GATEWAY_WORKFLOW),
        backend: "workflow",
      },
      voice: Boolean(node.env.VOICE_SERVICE),
      queue: Boolean(node.env.JOBS_QUEUE),
      db: dbStatus,
    },
    ok ? 200 : 503,
  );
}

/**
 * Once `work` that may have started or answered a camel-builder turn is done (/camel create's idea, a `cb:` click):
 * this invocation's BuilderDm, never started, follows no turns, so its leases are let go (under its own name: only this
 * invocation's turns), and a queue tick takes them over at once instead of after their 60 s lease.
 */
function tickAfter(env: WorkerEnv, builderDm: BuilderDm, work: Promise<unknown>): Promise<unknown> {
  const q = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
  return work.then(() => builderDm.stop()).then(() => q?.send({ kind: "builder_dm_tick" }, { delaySeconds: 1 })).catch(() => {});
}

async function handleSharedInteractions(
  request: Request,
  node: WorkerNode,
  track?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  if (!node.env.DISCORD_PUBLIC_KEY || !node.env.DISCORD_APPLICATION_ID) {
    return jsonResponse({ error: "discord_interactions_not_configured" }, 503);
  }
  if (!node.directory) {
    return jsonResponse({ error: "database_not_configured" }, 503);
  }
  const rest =
    node.rest ??
    new DiscordRest({
      token: node.env.DISCORD_TOKEN ?? "unconfigured",
      ...(node.env.DISCORD_API_BASE ? { baseUrl: node.env.DISCORD_API_BASE } : {}),
    });

  const handler = createInteractionHandler({
    publicKey: node.env.DISCORD_PUBLIC_KEY,
    applicationId: node.env.DISCORD_APPLICATION_ID,
    directory: node.directory,
    rest,
    ...(track ? { onBackground: track } : {}),
    dispatch: async (event) => {
      const key = `int:${event.interaction.id}`;
      const work = node.inbox
        ? node.inbox.submit(key, [{ ...event, delivery: key }]).then(() => undefined)
        : node.dispatchEvent({ ...event, delivery: key }, key).then(() => undefined);
      if (track) track(work);
      return work;
    },
    camel: async (interaction) => {
      const launched = await node.activityLaunch?.shared(interaction);
      if (launched) return launched;
      // Each button's work after its answer (a pick's delivery, a switch box, a hello posted) stays in this request's
      // scope (`track`), so the database isn't closed under it.
      if (interaction.type === InteractionType.MESSAGE_COMPONENT && interaction.data?.custom_id?.startsWith(ASK_PREFIX)) {
        if (!node.asks) {
          return jsonResponse({
            type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: "This button isn't available here.", flags: MessageFlags.EPHEMERAL },
          });
        }
        // Joined first: a pick (dm_held.picked_node/picked_session) reads as held only under a live heartbeat.
        await node.inbox?.join().catch(() => {});
        return node.asks.component(interaction, track);
      }
      if (interaction.type === InteractionType.MESSAGE_COMPONENT && interaction.data?.custom_id?.startsWith(DM_PREFIX)) {
        return node.dmChat
          ? node.dmChat.component(interaction, track)
          : jsonResponse({
              type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
              data: { content: "This button isn't available here.", flags: MessageFlags.EPHEMERAL },
            });
      }
      if (interaction.type === InteractionType.MESSAGE_COMPONENT && interaction.data?.custom_id?.startsWith("cb:")) {
        if (!node.builderDm) {
          return jsonResponse({
            type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: "camel-builder isn't available here.", flags: MessageFlags.EPHEMERAL },
          });
        }
        const builderDm = node.builderDm;
        // The click goes on after its acknowledgement, in this request's scope; once it's done, a queue tick follows any
        // turn it started or answered.
        return builderDm.component(interaction, (work) => {
          const followed = tickAfter(node.env, builderDm, work);
          if (track) track(followed);
          else void followed;
        });
      }
      if (interaction.type === InteractionType.MESSAGE_COMPONENT && interaction.data?.custom_id?.startsWith("fu:")) {
        return node.firstUsers
          ? node.firstUsers.component(interaction, track)
          : jsonResponse({
              type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
              data: { content: "This isn't available here.", flags: MessageFlags.EPHEMERAL },
            });
      }
      return node.camel ? node.camel(interaction, track) : null;
    },
  });
  return handler(request);
}

async function handleAppInteractions(
  request: Request,
  appId: string,
  node: WorkerNode,
  track?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  if (!node.db || !node.directory) {
    return jsonResponse({ error: "database_not_configured" }, 503);
  }
  const rest =
    node.rest ??
    new DiscordRest({
      token: node.env.DISCORD_TOKEN ?? "unconfigured",
      ...(node.env.DISCORD_API_BASE ? { baseUrl: node.env.DISCORD_API_BASE } : {}),
    });

  const handler = createAppInteractionHandler({
    directory: node.directory,
    rest,
    ...(track ? { onBackground: track } : {}),
    ...(node.isolateCaches ? { knownPublicKeys: node.isolateCaches.appPublicKeys } : {}),
    ...(node.activityLaunch
      ? { activity: (interaction, app) => node.activityLaunch!.own(interaction, app) }
      : {}),
    app: async (applicationId) => {
      const { rows } = await node.db!.query<{
        public_key: string;
        status: string;
        bot: string | null;
        name: string | null;
        description: string | null;
        prefix: string | null;
      }>(
        `select a.public_key, a.status, b.bot, b.name, b.description, b.prefix
         from discord_apps a
         left join discord_bots b on b.app = a.application_id
         where a.application_id = $1`,
        [applicationId],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        publicKey: row.public_key,
        ready: row.status === "ready",
        bot: row.bot
          ? {
              id: row.bot,
              name: row.name ?? "bot",
              ...(row.description !== null ? { description: row.description } : {}),
              ...(row.prefix !== null ? { prefix: row.prefix } : {}),
              app: applicationId,
            }
          : null,
      };
    },
    dispatch: async (event) => {
      const key = `int:${appId}:${event.interaction.id}`;
      const work = node.inbox
        ? node.inbox.submit(key, [{ ...event, delivery: key }]).then(() => undefined)
        : node.dispatchEvent({ ...event, delivery: key }, key).then(() => undefined);
      if (track) track(work);
      return work;
    },
  });
  return handler(request, appId);
}

/**
 * Extracts the voice channel transition for a VOICE_STATE_UPDATE envelope.
 * When the gateway DO observed GUILD_CREATE/GUILD_DELETE/VOICE_STATE_UPDATE in its stateful VoiceStates
 * (`voiceObserved === true`), trusts `voiceChange` directly (so `null` suppresses mute/deafen/camera toggles and
 * `move`/`leave` keep their `from` channel). Falls back to stateless observation only for legacy envelopes without it.
 */
function voiceChangeFromEnvelope(envelope: GatewayDispatchEnvelope): VoiceChange | null {
  if (envelope.voiceObserved) {
    if (!envelope.voiceChange) return null;
    return envelope.voiceChange.raw
      ? envelope.voiceChange
      : { ...envelope.voiceChange, raw: envelope.data as RawVoiceState };
  }
  return new VoiceStates().observe(envelope.type, envelope.data);
}

const VOICE_RECORDING_PREFIX = (id: string) => `voice-v2/${id}/`;

/**
 * Prunes expired `voice_recordings` rows (`expires_at <= now()`) and removes their R2 `voice-v2/<id>/*`
 * audio objects via `blobsStore`. If R2 deletion fails for a recording, its DB row is kept for the next
 * hourly sweep so audio files are never orphaned.
 */
export async function pruneExpiredVoiceRecordings(
  db: Pick<Db, "query">,
  blobsStore?: Pick<R2ObjectStore, "list" | "delete">,
  limit = 100,
): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `select id from voice_recordings
     where expires_at is not null and expires_at <= now()
     order by expires_at asc
     limit $1`,
    [limit],
  );
  let pruned = 0;
  for (const { id } of rows) {
    try {
      if (blobsStore) {
        for await (const { key } of blobsStore.list(VOICE_RECORDING_PREFIX(id))) {
          await blobsStore.delete(key);
        }
      }
      const { rowCount } = await db.query(
        "delete from voice_recordings where id = $1 and expires_at is not null and expires_at <= now()",
        [id],
      );
      if (rowCount) pruned++;
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "cf_worker_voice_recording_prune_failed",
          id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  return pruned;
}

/**
 * Restores a BYO app's Interactions Endpoint URL and global commands (matching `AppGateways.#audit`),
 * invoked when Discord sends an `INTERACTION_CREATE` over a BYO gateway because the portal's URL was cleared.
 */
export async function repairAppEndpoint(
  node: Pick<WorkerNode, "apps" | "directory">,
  appId: Snowflake,
): Promise<{ restored: boolean; problem: CommandsProblem | null }> {
  const { apps, directory } = node;
  if (!apps) return { restored: false, problem: null };
  const client = await apps.client(appId);
  const appInfo = await apps.find(appId).catch(() => null);
  const appName = appInfo?.name ?? appId;
  const fields = { app: appId, generation: client.generation };
  const found = await client.rest.get<{
    interactions_endpoint_url?: string | null;
    bot_require_code_grant?: boolean;
    flags?: number;
    redirect_uris?: string[];
  }>("/applications/@me");
  await apps.setOAuthRedirect(appId, found.redirect_uris).catch((error) => {
    console.error(JSON.stringify({ type: "app_oauth_redirect_update_failed", ...fields, error: error instanceof Error ? error.message : String(error) }));
  });
  const ours = apps.interactionsUrl(appId);
  const url = found.interactions_endpoint_url || null;
  let restored = false;
  let problem: CommandsProblem | null = null;
  if (!url) {
    try {
      await client.rest.patch("/applications/@me", { body: { interactions_endpoint_url: ours }, retries: 0 });
      restored = true;
      console.log(JSON.stringify({ type: "app_endpoint_restored", ...fields }));
    } catch (error) {
      if (error instanceof DiscordTimeoutError) throw error;
      problem = {
        kind: "endpoint",
        detail: `${discordFailure(`Discord didn't take camel's interactions endpoint for ${appName}`, error, appId)}, so its slash commands and buttons don't reach the bot ("The application did not respond"). camel tries again every 5 minutes.`,
      };
    }
  } else if (url !== ours) {
    problem = {
      kind: "endpoint",
      detail: `${appName}'s Interactions Endpoint URL is ${url}, not camel's, so Discord sends its slash commands and buttons there and they never reach the bot ("The application did not respond"). Empty that field on the app's General Information page in the Developer Portal and save: camel sets its own again.`,
    };
  }
  if (!problem && directory) {
    const bot = await directory.appBot(appId);
    if (bot) {
      try {
        const { changed, entryPoint, drift } = await syncAppCommands(client.rest, appId, bot, await directory.manifest(bot.id));
        if (changed) console.log(JSON.stringify({ type: "app_commands_restored", ...fields, bot: bot.id, ...drift }));
        await apps.setEntryPoint(appId, entryPoint);
      } catch (error) {
        if (error instanceof DiscordTimeoutError) throw error;
        problem = { kind: "registration", detail: registrationDetail(bot.name, error, appId) };
      }
      await directory.serverCommands?.audit(bot.id).catch((error) => {
        console.error(JSON.stringify({ type: "app_server_commands_audit_failed", ...fields, bot: bot.id, error: error instanceof Error ? error.message : String(error) }));
      });
    }
  }
  if (!problem && found.bot_require_code_grant && !appInfo?.hasClientSecret) {
    problem = { kind: "code_grant", detail: codeGrantDetail(appName) };
  }
  await apps.setCommandsProblem(appId, client.generation, problem);
  return { restored, problem };
}

async function handleGatewayDispatch(
  request: Request,
  node: WorkerNode,
  track?: (promise: Promise<unknown>) => void,
  directDispatch = false,
): Promise<Response> {
  if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);
  const envelope = (await request.json().catch(() => null)) as GatewayDispatchEnvelope | null;
  if (!envelope || typeof envelope.type !== "string" || (envelope.source !== "shared" && envelope.source !== "app")) {
    return jsonResponse({ ok: false, error: "invalid_dispatch_envelope" }, 400);
  }

  const dedupKey = gatewayDedupKey(envelope);
  // Channel and thread events (and a GUILD_CREATE's channels) teach the isolate's ThreadMap, before anything routes.
  node.threads?.observe(envelope.type, envelope.data);

  // Forward voice gateway signaling events to VOICE_SERVICE container ONLY when an active/joining
  // `voice_calls` row exists for (app, guild) — keeps idle voice containers at $0 and avoids wasted subrequests —
  // AND continue routing VOICE_STATE_UPDATE to bots listening to `onVoice` events!
  let forwardedToVoice = false;
  if (
    (envelope.type === "VOICE_STATE_UPDATE" || envelope.type === "VOICE_SERVER_UPDATE") &&
    node.env.VOICE_SERVICE
  ) {
    const guildId =
      envelope.data && typeof envelope.data === "object" && typeof (envelope.data as { guild_id?: unknown }).guild_id === "string"
        ? (envelope.data as { guild_id: string }).guild_id
        : undefined;
    const appId =
      envelope.source === "shared"
        ? (node.env.DISCORD_APPLICATION_ID ?? "")
        : (envelope.applicationId ?? "");
    let hasActiveCall = !node.db;
    if (node.db && appId && guildId) {
      const { rowCount } = await node.db
        .query(
          `select 1 from voice_calls c where c.app = $1 and c.guild = $2 and not (${staleWorkerVoiceCall("$3")}) limit 1`,
          [appId, guildId, WORKER_NODE_NAME],
        )
        .catch(() => ({ rowCount: 0 }));
      hasActiveCall = Boolean(rowCount);
    }
    if (hasActiveCall && guildId) {
      forwardedToVoice = true;
      const forward = node.env.VOICE_SERVICE.fetch("https://voice.internal/voice/v2/gateway-event", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(node.env.INTERNAL_SECRET ? { "x-internal-secret": node.env.INTERNAL_SECRET } : {}),
          "x-voice-guild-id": guildId,
        },
        body: JSON.stringify({
          type: envelope.type,
          app: appId,
          guild: guildId,
          data: envelope.data,
        }),
      }).catch((err) => console.error("voice forward failed:", err));
      if (track) track(forward);
      else await forward;
      if (envelope.type === "VOICE_SERVER_UPDATE") {
        return jsonResponse({ ok: true, accepted: true, routedEvents: 1, forwardedToVoice: true, dedupKey });
      }
    }
    if (envelope.type === "VOICE_STATE_UPDATE" && appId && node.voiceController) {
      const initialOccupants = Array.isArray(envelope.channelOccupants) ? envelope.channelOccupants : undefined;
      const autoJoin = node.voiceController
        .maybeAutoJoinVoice(appId, envelope.data, {
          hasActiveCall,
          ...(initialOccupants ? { occupants: initialOccupants } : {}),
        })
        .catch((err) =>
          console.error(
            JSON.stringify({
              type: "voice_auto_join_dispatch_failed",
              app: appId,
              guild: guildId ?? null,
              error: err instanceof Error ? err.message : String(err),
            }),
          ),
        );
      if (track) track(autoJoin);
      else await autoJoin;
    }
  }

  // Forward Discord entitlement/subscription purchase events into `Purchases.receive`.
  if (
    node.purchases &&
    envelope.source === "shared" &&
    (envelope.type.startsWith("ENTITLEMENT_") || envelope.type.startsWith("SUBSCRIPTION_"))
  ) {
    const slowQueue = node.env.SLOW_QUEUE ?? node.env.JOBS_QUEUE;
    if (slowQueue) {
      // Fast non-blocking write into `credit_events` + immediate queue handoff: never block gateway dispatch on
      // Discord REST / CamelRun calls or full 31-day entitlement reconciliation.
      const recorded = await node.purchases.receive(envelope.type, envelope.data, { run: false });
      if (recorded) {
        await slowQueue.send({ kind: "purchases_reconcile" }).catch(() => {});
      }
      return jsonResponse({ ok: true, accepted: true, type: envelope.type, purchaseRecorded: recorded, dedupKey });
    }
    const recorded = await node.purchases.receive(envelope.type, envelope.data);
    await node.purchases.settled();
    return jsonResponse({ ok: true, accepted: true, type: envelope.type, purchaseRecorded: recorded, dedupKey });
  }

  // Full production-parity gateway event routing for both shared and BYO app gateways:
  let routedEvents: BotEvent[] = [];
  let messageDedupKey: string | undefined;

  if (node.directory && envelope.data && typeof envelope.data === "object") {
    const { type, data } = envelope;

    if (envelope.source === "shared") {
      const appUserId = node.env.DISCORD_APPLICATION_ID ?? "";
      if (type === "GUILD_CREATE" || type === "GUILD_UPDATE") {
        const d = data as { id?: unknown; name?: string; unavailable?: boolean };
        if (!d.unavailable && isSnowflake(d.id)) {
          await node.directory.guildInstalled(d.id, d.name ?? "", guildDetails(data)).catch(() => {});
          const vis = channelVisibility(type, data);
          if (vis) await node.directory.channelVisibility?.(null, vis).catch(() => {});
          if (type === "GUILD_CREATE") await node.directory.rolesChanged?.(d.id, null).catch(() => {});
          if (type === "GUILD_CREATE") await enqueueJoinedGuild(node, d.id, data, track);
        }
      } else if (type === "GUILD_DELETE") {
        const d = data as { id?: unknown; unavailable?: boolean };
        if (!d.unavailable && isSnowflake(d.id)) {
          await node.directory.guildRemoved(d.id, true).catch(() => {});
        }
      } else if (type === "CHANNEL_CREATE" || type === "CHANNEL_UPDATE") {
        const vis = channelVisibility(type, data);
        if (vis) await node.directory.channelVisibility?.(null, vis).catch(() => {});
      } else if (type === "MESSAGE_CREATE" && appUserId) {
        const rawMsg = data as RawMessage;
        messageDedupKey = `MESSAGE_CREATE:${rawMsg.id}`;
        if (!rawMsg.guild_id && !rawMsg.author?.bot && !rawMsg.webhook_id) {
          const { route: dm, talk } = await routeDm(node.directory, rawMsg);
          const heldByAsks = node.asks
            ? await node.asks.typed(rawMsg, dm, talk).catch((error) => {
                console.error(JSON.stringify({ type: "dm_asks_typed_failed", error: error instanceof Error ? error.message : String(error) }));
                return false;
              })
            : false;
          if (!heldByAsks) {
            // The gateway's dispatch node has no BuilderDm. With a queue it counts and enqueues the DM.
            // The queue's full node (needsFullNode) runs it.
            const slowQueue = node.env.SLOW_QUEUE ?? node.env.JOBS_QUEUE;
            if (dm.to !== null && dm.to !== BUILDER) {
              await node.directory.dmTyped(rawMsg.author.id).catch(() => {});
              node.dms?.add(dm.via === "reply" ? "to_bot_reply" : "to_bot_target");
              routedEvents = [dmEvent(rawMsg, dm.to)];
            } else if (dm.to === null && dm.via === "refused" && node.dmChat) {
              await node.directory.dmTyped(rawMsg.author.id).catch(() => {});
              node.dms?.add("reply_refused");
              await node.dmChat.refused(rawMsg.channel_id, dm.bot, rawMsg.author.id).catch(() => {});
            } else if (dm.to === BUILDER && (slowQueue || node.builderDm)) {
              await node.directory.dmTyped(rawMsg.author.id).catch(() => {});
              if (dm.via === "fallback") {
                node.dms?.add("fallback");
                if (node.dmChat) await node.dmChat.switchTo(rawMsg.author.id, rawMsg.channel_id, BUILDER).catch(() => {});
                else await node.directory.switchDm(rawMsg.author.id, BUILDER).catch(() => {});
              }
              node.dms?.add("to_builder");
              const via: BuilderVia =
                dm.via === "fallback"
                  ? { via: "fallback", from: dm.from }
                  : { via: dm.via === "reply" ? "reply" : "typed" };
              if (slowQueue) {
                await slowQueue.send({ kind: "builder_dm_message", message: rawMsg, via });
              } else if (node.builderDm) {
                node.builderDm.start();
                await node.builderDm.receive(rawMsg, via);
                await node.builderDm.drainFor(45_000);
              }
            }
          }
        } else {
          // With the thread map and the message options, as src/discord/gateway.ts routes on Node: without them a
          // message in a thread of a bound channel reached no bot, a role mention addressed none, and bots' messages
          // were attributed and admitted without the durable breaker.
          const syncBreaker = Boolean(rawMsg.guild_id && byBot(rawMsg) && node.botChatBreaker);
          if (syncBreaker) await node.botChatBreaker!.sync(rawMsg.channel_id, "before");
          const [msgs, boosts] = await Promise.all([
            routeMessage(node.directory, appUserId, rawMsg, node.threads, node.botMessages),
            routeBoost(node.directory, rawMsg),
          ]);
          if (syncBreaker && node.botChatBreaker!.dirty(rawMsg.channel_id)) {
            const after = node.botChatBreaker!.sync(rawMsg.channel_id, "after");
            if (track) track(after);
            else await after;
          }
          routedEvents = [...msgs, ...boosts];
        }
      } else if ((type === "MESSAGE_REACTION_ADD" || type === "MESSAGE_REACTION_REMOVE") && appUserId) {
        routedEvents = await routeReaction(node.directory, appUserId, REACTION_TYPES[type], data as RawReaction, node.threads);
      } else if (type === "MESSAGE_UPDATE" || type === "MESSAGE_DELETE" || type === "MESSAGE_DELETE_BULK") {
        const change = data as RawMessageUpdate | RawMessageDelete;
        // In a DM, only what camelBot holds changes with it (dm-asks.ts): bots get no DM edits or deletes.
        if (!change.guild_id) {
          await node.asks?.changed(type, change).catch((error) => {
            console.error(JSON.stringify({ type: "dm_asks_changed_failed", error: error instanceof Error ? error.message : String(error) }));
          });
        } else if (appUserId) {
          routedEvents = await routeMessageChange(node.directory, appUserId, type, change, node.threads);
        }
      } else if ((type === "GUILD_MEMBER_ADD" || type === "GUILD_MEMBER_REMOVE") && appUserId) {
        routedEvents = await routeMember(node.directory, appUserId, MEMBER_TYPES[type], data as RawMemberEvent);
      } else if (type === "VOICE_STATE_UPDATE" && appUserId) {
        const moved = voiceChangeFromEnvelope(envelope);
        routedEvents = await routeVoice(node.directory, appUserId, moved);
      } else if (type === "GUILD_AUDIT_LOG_ENTRY_CREATE") {
        routedEvents = await routeAudit(node.directory, data as RawAuditLogEntry);
      } else if (type === "PRESENCE_CHANGE" && appUserId) {
        const payload = data as { change?: PresenceChange; key?: string };
        if (payload?.change) {
          if (payload.key) messageDedupKey = payload.key;
          routedEvents = await routePresence(node.directory, appUserId, payload.change, presenceBudget);
        }
      }
    } else if (envelope.source === "app" && envelope.applicationId && node.db) {
      const appId = envelope.applicationId;
      const vis = channelVisibility(type, data);
      if (vis) await node.directory.channelVisibility?.(appId, vis).catch(() => {});

      if (type === "GUILD_CREATE" || type === "GUILD_UPDATE" || type === "GUILD_DELETE") {
        const guild = appGuildEvent(type, data);
        if (guild) {
          if (guild.removed) {
            await appGuildRemoved(node.db, appId, guild.id).catch(() => {});
          } else {
            const { placed } = await appGuildInstalled(node.db, appId, guild);
            if (!placed) {
              const appBot = await node.directory.appBot(appId);
              if (appBot && (await node.directory.bindJoined(appBot.id, guild.id))) {
                logAutoBound({ app: appId, bot: appBot.id, guild: guild.id, reason: "join" });
              }
              await appGuildPlaced(node.db, appId, guild.id).catch(() => {});
            }
          }
        }
      } else if (type === "INTERACTION_CREATE" && node.apps) {
        const interaction = data as RawInteraction;
        if (interaction.type !== InteractionType.PING && interaction.type !== InteractionType.AUTOCOMPLETE && interaction.id && interaction.token) {
          const client = await node.apps.client(appId).catch(() => null);
          if (client) {
            await client.rest
              .post(`/interactions/${interaction.id}/${interaction.token}/callback`, {
                auth: false,
                retries: 0,
                body: {
                  type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                  data: { content: OVER_GATEWAY, flags: MessageFlags.EPHEMERAL },
                },
              })
              .catch(() => {});
          }
        }
        // Restore the app's Interactions Endpoint URL (rate-limited per app so a burst never hammers Discord).
        const nowMs = Date.now();
        const lastRepair = isolateAppRepairAt.get(appId) ?? 0;
        if (nowMs - lastRepair >= APP_REPAIR_COOLDOWN_MS) {
          if (isolateAppRepairAt.size > 1_000) {
            for (const [k, t] of isolateAppRepairAt) if (nowMs - t >= APP_REPAIR_COOLDOWN_MS) isolateAppRepairAt.delete(k);
          }
          isolateAppRepairAt.set(appId, nowMs);
          const slowQueue = node.env.SLOW_QUEUE ?? node.env.JOBS_QUEUE;
          const repair = slowQueue
            ? slowQueue.send({ kind: "app_repair_endpoint", applicationId: appId }).catch((error) => {
                console.error(JSON.stringify({ type: "cf_worker_app_repair_enqueue_failed", app: appId, error: error instanceof Error ? error.message : String(error) }));
              })
            : repairAppEndpoint(node, appId).catch((error) => {
                console.error(JSON.stringify({ type: "cf_worker_app_repair_failed", app: appId, error: error instanceof Error ? error.message : String(error) }));
              });
          if (track) track(repair);
          else await repair;
        }
      } else if (
        type === "MESSAGE_CREATE" ||
        type in REACTION_TYPES ||
        type in MEMBER_TYPES ||
        type in MESSAGE_CHANGE_TYPES ||
        type === "VOICE_STATE_UPDATE" ||
        type === "GUILD_AUDIT_LOG_ENTRY_CREATE" ||
        type === "PRESENCE_CHANGE"
      ) {
        const [appBot, appRow] = await Promise.all([
          node.directory.appBot(appId),
          node.apps && node.isolateCaches
            ? node.apps.readReadyApp(appId).then((entry) =>
                entry && entry.status === "ready"
                  ? { bot_user_id: entry.botUserId, name: entry.name, owner: entry.owner }
                  : undefined,
              )
            : node.db
                .query<{ bot_user_id: string; name: string; owner: string | null }>(
                  `select bot_user_id, name, owner from discord_apps where application_id = $1 and status = 'ready'`,
                  [appId],
                )
                .then((r) => r.rows[0]),
        ]);
        if (appBot && appRow) {
          // The app's own token for what routing asks Discord (an unknown thread, a role): read only if it asks.
          const apps = node.apps;
          const appRest = apps
            ? new LazyAppRest(async () => routingLookupRest((await apps.client(appId)).token, node.env.DISCORD_API_BASE), node.env.DISCORD_API_BASE)
            : undefined;
          if (type === "MESSAGE_CREATE") {
            const rawMsg = data as RawMessage;
            messageDedupKey = `app:${appId}:MESSAGE_CREATE:${rawMsg.id}`;
            const syncBreaker = Boolean(rawMsg.guild_id && byBot(rawMsg) && node.botChatBreaker);
            if (syncBreaker) await node.botChatBreaker!.sync(rawMsg.channel_id, "before");
            const [msgs, boosts] = await Promise.all([
              routeAppMessage(
                node.directory,
                appBot,
                appRow.bot_user_id,
                rawMsg,
                node.threads,
                appRest,
                appRow.name,
                { ...node.botMessages, roles: isolateBotRoles(appRest) },
              ),
              routeAppBoost(node.directory, appBot, rawMsg),
            ]);
            if (syncBreaker && node.botChatBreaker!.dirty(rawMsg.channel_id)) {
              const after = node.botChatBreaker!.sync(rawMsg.channel_id, "after");
              if (track) track(after);
              else await after;
            }
            if (!msgs.length && !boosts.length) {
              // Not addressed and not in its channels (routeAppMessage): only its owner's, who expects it to hear them.
              if (rawMsg.guild_id && appRow.owner && rawMsg.author?.id === appRow.owner && !rawMsg.author.bot && !rawMsg.webhook_id) {
                await recordUnheard(node.db, appBot.id, rawMsg.guild_id, rawMsg.channel_id).catch(() => {});
              }
            }
            const filteredMsgs =
              !hearsMessages(appBot) || (addressedOnly(appBot) && msgs.some((ev) => ev.kind === "message" && !ev.message.mentionsBot))
                ? []
                : msgs;
            routedEvents = [...filteredMsgs, ...boosts];
          } else if (type in REACTION_TYPES) {
            routedEvents = await routeAppReaction(
              node.directory,
              appBot,
              appRow.bot_user_id,
              REACTION_TYPES[type as keyof typeof REACTION_TYPES],
              data as RawReaction,
              node.threads,
              appRest,
            );
          } else if (type in MESSAGE_CHANGE_TYPES) {
            routedEvents = await routeAppMessageChange(
              node.directory,
              appBot,
              appRow.bot_user_id,
              type as keyof typeof MESSAGE_CHANGE_TYPES,
              data as RawMessageUpdate | RawMessageDelete,
              node.threads,
              appRest,
            );
          } else if (type in MEMBER_TYPES) {
            routedEvents = await routeAppMember(
              node.directory,
              appBot,
              appRow.bot_user_id,
              MEMBER_TYPES[type as keyof typeof MEMBER_TYPES],
              data as RawMemberEvent,
            );
          } else if (type === "VOICE_STATE_UPDATE") {
            const moved = voiceChangeFromEnvelope(envelope);
            routedEvents = await routeAppVoice(node.directory, appBot, appRow.bot_user_id, moved);
          } else if (type === "GUILD_AUDIT_LOG_ENTRY_CREATE") {
            routedEvents = await routeAppAudit(node.directory, appBot, data as RawAuditLogEntry);
          } else if (type === "PRESENCE_CHANGE") {
            const payload = data as { change?: PresenceChange; key?: string };
            if (payload?.change) {
              if (payload.key) messageDedupKey = payload.key;
              routedEvents = await routeAppPresence(
                node.directory,
                appBot,
                appRow.bot_user_id,
                payload.change,
                presenceBudget,
              );
            }
          }
        }
      }
    }
  }

  const effectiveKey = messageDedupKey ?? dedupKey;
  if (routedEvents.length > 0) {
    const tagged = routedEvents.map((ev, i) => ({ ...ev, delivery: `${effectiveKey}:${i}` }));
    if (directDispatch) {
      // Fast zero-inbox path for gateway dispatches:
      // - Same-isolate rapid replay dedup (60s TTL) prevents redundant routing on gateway reconnects.
      // - Cross-isolate idempotency is guaranteed atomically by `BotShardDO._camel_deliveries` (7-day SQLite dedup).
      // - Eliminates 4 synchronous PG writes (`nodes` INSERT/DELETE + `event_inbox` INSERT/UPDATE) on happy-path events.
      // - Any event returning `{ ran: false, retry: true }` or throwing falls back to `event_inbox` (`WorkerInbox`) for durable retry!
      const recent = node.isolateCaches?.recentGatewayKeys;
      const nowMs = Date.now();
      if (recent) {
        const seenAt = recent.get(effectiveKey);
        if (seenAt !== undefined && nowMs - seenAt < RECENT_GATEWAY_KEY_TTL_MS) {
          return jsonResponse({
            ok: true,
            accepted: false,
            routedEvents: tagged.length,
            ...(forwardedToVoice ? { forwardedToVoice: true } : {}),
            dedupKey: effectiveKey,
          });
        }
        if (recent.has(effectiveKey)) recent.delete(effectiveKey);
        else if (recent.size >= RECENT_GATEWAY_KEY_MAX_ENTRIES) {
          const oldest = recent.keys().next().value;
          if (oldest !== undefined) recent.delete(oldest);
        }
        recent.set(effectiveKey, nowMs);
      }
      const retryNeeded: BotEvent[] = [];
      await Promise.all(
        tagged.map(async (ev) => {
          try {
            const res = await node.dispatchEvent(ev, ev.delivery!);
            if (res && !res.ran && res.retry) retryNeeded.push(ev);
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "cf_gateway_direct_dispatch_retry",
                key: effectiveKey,
                bot: ev.bot,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
            retryNeeded.push(ev);
          }
        }),
      );
      if (retryNeeded.length > 0 && node.inbox) {
        recent?.delete(effectiveKey);
        await node.inbox.accept(effectiveKey, retryNeeded);
      }
      return jsonResponse({
        ok: true,
        accepted: true,
        routedEvents: tagged.length,
        ...(forwardedToVoice ? { forwardedToVoice: true } : {}),
        dedupKey: effectiveKey,
      });
    }
    if (node.inbox) {
      const accepted = await node.inbox.accept(effectiveKey, tagged);
      return jsonResponse({ ok: true, accepted, routedEvents: tagged.length, ...(forwardedToVoice ? { forwardedToVoice: true } : {}), dedupKey: effectiveKey });
    }
    const work = Promise.all(tagged.map((ev) => node.dispatchEvent(ev, ev.delivery!)));
    if (track) track(work);
    else await work;
    return jsonResponse({ ok: true, accepted: true, routedEvents: tagged.length, ...(forwardedToVoice ? { forwardedToVoice: true } : {}), dedupKey: effectiveKey });
  }

  return jsonResponse({
    ok: true,
    accepted: true,
    type: envelope.type,
    source: envelope.source,
    routedEvents: 0,
    ...(forwardedToVoice ? { forwardedToVoice: true } : {}),
    dedupKey: effectiveKey,
  });
}

async function queryGatewayClusterStatus(env: WorkerEnv) {
  const sharedShardCount = parsePositiveInt(env.SHARED_SHARD_COUNT, 1, 64);
  const appPoolCount = parsePositiveInt(env.GATEWAY_APP_BUCKETS, DEFAULT_GATEWAY_APP_BUCKETS, 256);
  const headers: Record<string, string> = {};
  if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;

  const controlNs = env.GATEWAY_CONTROL;
  const sharedPromises = controlNs
    ? Array.from({ length: sharedShardCount }, async (_, shardId) => {
        const name = sharedBucketName(shardId);
        try {
          const stub = controlNs.get(controlNs.idFromName(name), ENAM_LOCATION_HINT);
          const res = await stub.fetch("https://gateway.internal/status", { method: "GET", headers });
          const body = await res.json().catch(() => null);
          return { name, shardId, ok: res.ok, status: body };
        } catch (error) {
          return { name, shardId, ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      })
    : [];

  const poolPromises = controlNs
    ? Array.from({ length: appPoolCount }, async (_, poolIndex) => {
        const name = appBucketNameByIndex(poolIndex);
        try {
          const stub = controlNs.get(controlNs.idFromName(name), ENAM_LOCATION_HINT);
          const res = await stub.fetch("https://gateway.internal/status", { method: "GET", headers });
          const body = await res.json().catch(() => null);
          return { name, poolIndex, ok: res.ok, status: body };
        } catch (error) {
          return { name, poolIndex, ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      })
    : [];

  const [sharedShards, appPools] = await Promise.all([Promise.all(sharedPromises), Promise.all(poolPromises)]);
  return {
    ok: true,
    backend: "workflow",
    sharedShardCount,
    appPoolCount,
    sharedShards,
    appPools,
  };
}

/**
 * Ask shared shard `shardId`'s GatewayControlDO to reconnect (`fresh`: a new session). For the internal route and the
 * operators' audited write (POST /ops/gateways/shared/reconnect, ops MCP `gateway_reconnect`).
 */
async function requestSharedShardReconnect(env: WorkerEnv, shardId: number, fresh: boolean): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!env.GATEWAY_CONTROL) return { status: 503, body: { ok: false, error: "shared_gateway_not_bound" } };
  const name = sharedBucketName(shardId);
  const stub = env.GATEWAY_CONTROL.get(env.GATEWAY_CONTROL.idFromName(name), ENAM_LOCATION_HINT);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
  const res = await stub.fetch("https://gateway.internal/reconnect", { method: "POST", headers, body: JSON.stringify({ fresh }) });
  const result = await res.json().catch(() => null);
  console.error(JSON.stringify({ type: "cf_shared_gateway_reconnect_requested", shardId, fresh, status: res.status }));
  return { status: res.status, body: { name, ...(result && typeof result === "object" ? result as Record<string, unknown> : { ok: res.ok }) } };
}

async function handleVoiceForward(request: Request, env: WorkerEnv): Promise<Response> {
  if (!env.VOICE_SERVICE) {
    return jsonResponse({ ok: false, error: "voice_service_not_configured" }, 503);
  }
  const url = new URL(request.url);
  const forwardPath =
    url.pathname === "/_internal/voice/healthz"
      ? "/healthz"
      : url.pathname === "/_internal/voice/metrics"
        ? "/metrics"
        : url.pathname;
  const targetUrl = new URL(forwardPath + url.search, "https://voice.internal");
  const headers = new Headers(request.headers);
  if (env.INTERNAL_SECRET) headers.set("x-internal-secret", env.INTERNAL_SECRET);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body = hasBody ? await request.arrayBuffer() : undefined;
  return env.VOICE_SERVICE.fetch(
    new Request(targetUrl.toString(), {
      method: request.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
    }),
  );
}

async function handleOpsRoute(request: Request, node: WorkerNode): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === OPS_ADMIN_MCP_PATH) {
    return await node.ops?.(request) ?? jsonResponse({ error: "not found" }, 404);
  }

  // Team Operations MCP endpoint (`/ops/mcp`, OAuth-authenticated by `createOpsMcp`).
  if (path === "/ops/mcp" && node.opsMcp) {
    return node.opsMcp(request);
  }

  // The alert-triage agent's tool server and its GitHub token exchange (src/ops/triage.ts): camelRun's identity tokens,
  // checked inside, never the operator token. A 404 while triage is off here, as on the Node process.
  if (path === TRIAGE_PATH || path === GITHUB_TOKEN_PATH) {
    const triage = node.triage?.();
    if (!triage) return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
    return path === TRIAGE_PATH ? triage.handler(request) : triage.exchange(request);
  }

  // Writes go to `opsHandler`, which serves them only to a team operator's OAuth sign-in, never to OPS_TOKEN.
  const reading = request.method === "GET" || request.method === "HEAD";
  if (!reading) {
    const handled = node.ops ? await node.ops(request) : null;
    return handled ?? jsonResponse({ error: "not_found", path }, 404);
  }
  if (!node.env.OPS_TOKEN) return jsonResponse({ error: "ops_disabled" }, 404);
  if (!isOpsAuthorized(request, node.env)) return jsonResponse({ error: "unauthorized" }, 401);

  // Workers-native operational endpoints (Durable Objects & Workerd Service Binding):
  if (request.method === "GET" && (path === "/ops/health" || path === "/ops/status")) {
    return handleHealthz(new Request(`${url.origin}/healthz?db=1`), node, true);
  }
  if (request.method === "GET" && path === "/ops/gateways") {
    return jsonResponse(await queryGatewayClusterStatus(node.env));
  }
  if (request.method === "GET" && path === "/ops/workerd") {
    if (!node.workerd) return jsonResponse({ ok: false, error: "workerd_not_configured" }, 503);
    const health = await node.workerd.health();
    return jsonResponse({ ok: true, workerd: health });
  }
  const shardMatch = path.match(/^\/ops\/shards\/([^/]+)$/);
  if (request.method === "GET" && shardMatch) {
    if (!node.workerd) return jsonResponse({ ok: false, error: "workerd_not_configured" }, 503);
    const info = await node.workerd.shardInfo(decodeURIComponent(shardMatch[1]!));
    return jsonResponse({ ok: true, shard: info });
  }

  // Delegate all other `/ops/*` endpoints to the real production `opsHandler`:
  if (node.ops) {
    const handled = await node.ops(request);
    if (handled) return handled;
  }

  return jsonResponse({ error: "not_found", path }, 404);
}

async function handlePureWorkerApiExtras(request: Request, node: WorkerNode): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "GET" && path === "/api/health") {
    return handleHealthz(request, node);
  }

  // Pure-Workers TypeScript typecheck & bundle endpoints (internal or ops-authenticated):
  if (request.method === "POST" && (path === "/api/build/typecheck" || path === "/api/build/bundle")) {
    if (!isInternalAuthorized(request, node.env) && !isOpsAuthorized(request, node.env)) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
    const payload = (await request.json().catch(() => null)) as {
      files?: Record<string, string>;
      entry?: string;
      mapped?: boolean;
      limit?: number;
    } | null;
    if (!payload || !payload.files || typeof payload.files !== "object") {
      return jsonResponse({ error: "missing_files" }, 400);
    }
    const sources = codeOf(payload.files);
    if (path === "/api/build/typecheck") {
      const problems = await node.builds.typecheck(sources, payload.limit ?? 20);
      return jsonResponse({ ok: problems.length === 0, problems });
    }
    const entry = payload.entry ?? "bot.ts";
    try {
      if (payload.mapped) {
        const result = await node.builds.bundleMapped(sources, entry);
        return jsonResponse({ ok: true, ...result });
      }
      const script = await node.builds.bundle(sources, entry);
      return jsonResponse({ ok: true, script });
    } catch (error) {
      return jsonResponse(
        {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          problems: (error as { problems?: unknown }).problems ?? [],
        },
        422,
      );
    }
  }

  // Native Cloudflare Images picture redraw endpoint (internal or ops-authenticated):
  if (request.method === "POST" && path === "/api/pictures/redraw") {
    if (!isInternalAuthorized(request, node.env) && !isOpsAuthorized(request, node.env)) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
    if (!node.redrawPicture) {
      return jsonResponse({ error: "images_binding_not_configured" }, 503);
    }
    const input = new Uint8Array(await request.arrayBuffer());
    const redrawn = await node.redrawPicture(input);
    return new Response(new Uint8Array(redrawn.bytes), {
      status: 200,
      headers: {
        "content-type": "image/jpeg",
        "x-image-width": String(redrawn.width),
        "x-image-height": String(redrawn.height),
        "cache-control": "no-store",
      },
    });
  }

  return null;
}

/**
 * Keeps the per-request DB pool and bindings alive for the full lifetime of an SSE (`text/event-stream`)
 * response (e.g. `GET /api/bots/:id/live`, builder chat streams), closing `node` only once the stream
 * finishes or the client disconnects.
 */
function trackStreamingResponse(
  response: Response,
  track: (promise: Promise<unknown>) => void,
  env?: WorkerEnv,
): Response {
  const ct = response.headers.get("content-type") ?? "";
  if (!response.body || !ct.includes("text/event-stream")) return response;
  const source = response.body;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let settled = false;
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
  });
  track(donePromise);

  const runWithEnv = <T>(fn: () => Promise<T>): Promise<T> =>
    env ? workerEnvStorage.run(env, fn) : fn();

  const wrapped = new ReadableStream<Uint8Array>({
    start() {
      reader = source.getReader();
    },
    async pull(controller) {
      try {
        const { done, value } = await runWithEnv(() => reader!.read());
        if (done) {
          controller.close();
          resolveDone();
          return;
        }
        if (value) controller.enqueue(value);
      } catch (error) {
        controller.error(error);
        resolveDone();
      }
    },
    async cancel(reason) {
      try {
        await runWithEnv(() => (reader ? reader.cancel(reason) : Promise.resolve()));
      } catch {
        // Ignore downstream cancel errors.
      } finally {
        resolveDone();
      }
    },
  });

  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Serve the Activity shell and the assets Discord proxies under its iframe's URL mapping. */
export async function serveActivityAsset(request: Request, assets: FetcherLike): Promise<Response | null> {
  const { method } = request;
  if (method !== "GET" && method !== "HEAD") return null;

  const send = (body: BodyInit | null, init: ResponseInit) => {
    const headers = new Headers(init.headers);
    headers.set("content-security-policy", ACTIVITY_CSP);
    headers.set("x-content-type-options", "nosniff");
    headers.delete("x-frame-options");
    return new Response(method === "HEAD" ? null : body, { ...init, headers });
  };
  const missing = () => send("not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });

  // Read the path before URL parsing can normalize any dot segments in the request URL.
  const rawPath = /^https?:\/\/[^/?#]+(\/[^?#]*)/i.exec(request.url)?.[1] ?? "/";
  let path: string;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    // A malformed suffix can still belong to the Activity API or static routes.
    const [, root, route] = rawPath.split(/\/|%2f/i, 3).map(segment => {
      try { return decodeURIComponent(segment); }
      catch { return segment; }
    });
    return root === "activity" && route !== "api" ? missing() : null;
  }
  if (!/^\/activity(?:\/|$)/.test(path) || /^\/activity\/api(?:\/|$)/.test(path)) return null;

  const url = new URL(request.url);
  let name: string | undefined;
  if (path === "/activity" || path === "/activity/") {
    url.pathname = "/activity";
  } else {
    const prefix = "/activity/assets/";
    if (!path.startsWith(prefix)) return missing();
    name = path.slice(prefix.length);
    if (!ASSET_NAME.test(name) || name === "." || name === "..") return missing();
    url.pathname = "/assets/" + name;
  }

  const response = await assets.fetch(new Request(url, { method, redirect: "manual" }));
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (!response.ok || (name && !name.endsWith(".html") && type === "text/html")) return missing();
  return send(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * Main HTTP request router for the pure Cloudflare Workers control plane.
 */
export async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  ctx?: WorkerExecutionContextLike,
  options?: WorkerNodeOptions,
): Promise<Response> {
  return workerEnvStorage.run(env, async () => {
  const url = new URL(request.url);
  const { pathname } = url;

  const isLightweightGatewayInternal =
    pathname === "/_internal/gateway/dispatch" ||
    pathname === "/_internal/gateway/apps" ||
    pathname === "/_internal/gateway/app-status" ||
    pathname === "/_internal/gateway/status" ||
    pathname === "/_internal/gateway/shared/reconnect" ||
    pathname === "/_internal/schedule/dispatch" ||
    pathname === "/_internal/schedules/claim" ||
    pathname === "/_internal/scheduler/tick" ||
    pathname === "/_internal/feeds/tick" ||
    pathname === "/_internal/ops/refresh-spend" ||
    pathname === "/_internal/voice/callback" ||
    pathname === "/webhooks/camelrun" || pathname === "/webhooks/stripe";
  const needsTemplates =
    !isLightweightGatewayInternal &&
    pathname !== SCAN_LOGIN_PATH &&
    pathname !== OPS_ADMIN_MCP_PATH &&
    !pathname.endsWith("/events") &&
    !pathname.endsWith("/live") &&
    !pathname.startsWith("/api/billing") &&
    !pathname.startsWith("/api/credits") &&
    !pathname.startsWith("/journey/") &&
    pathname !== "/api/me" &&
    pathname !== "/healthz" &&
    pathname !== "/healthz/ready";
  if (needsTemplates && env.BLOBS && !hasBundledTemplates()) {
    await ensureTemplatesLoaded(env.BLOBS);
  }
  const scope = new RequestScope(pathname);
  const node = createWorkerNode(env, {
    ...options,
    background: (work, label) => scope.fork(work, label),
    ...(isLightweightGatewayInternal && !options?.mode ? { mode: "dispatch" } : {}),
  });
  scope.defer(() => node.close());
  scope.defer(() => node.flushCounters?.());
  // LIFO: drain any in-process help delivery, DM/test-server counts, DM chat/ask work, and background credit settlements BEFORE `node.close()` calls `db.end()`.
  scope.defer(() => node.help?.settled());
  scope.defer(() => node.credits?.settled());
  scope.defer(() => node.madeWithOff?.settled());
  scope.defer(() => node.purchases?.settled());
  scope.defer(() => node.referralsSettled?.());
  scope.defer(() => node.dms?.settled());
  scope.defer(() => node.dmChat?.settled());
  scope.defer(() => node.asks?.settled());
  scope.defer(() => node.testServers?.settled());
  const track = (promise: Promise<unknown>) => scope.fork(promise);
  const record5xx = (status: number, error?: unknown) => {
    if (!node.db) return;
    const message = error instanceof Error ? error.message : String(error);
    track(opsEvent(node.db, "http_5xx", null, {
      method: request.method,
      route: routeOf(pathname),
      status,
      ...(error !== undefined ? { error: message.slice(0, 200) } : {}),
    }, WORKER_NODE_NAME));
  };

  const route = async (): Promise<Response> => {
    // The edge Worker strips the query before calling this origin. Keep that route in front of this Worker so
    // invocation telemetry never sees a token-bearing URL.
    if (pathname === SCAN_LOGIN_PATH) {
      return node.scanLogin && request.method === "GET" ? node.scanLogin(request) :
        new Response("not found", { status: 404, headers: SCAN_LOGIN_HEADERS });
    }
    // 1. Health check (`GET /healthz`, `GET /healthz/ready`)
    if (request.method === "GET" && (pathname === "/healthz" || pathname === "/healthz/ready")) {
      return await handleHealthz(request, node);
    }

    // 2. Discord Interactions (`POST /interactions` and `POST /interactions/:appId`)
    if (pathname === "/interactions") {
      return await handleSharedInteractions(request, node, track);
    }
    const appInteractionMatch = pathname.match(/^\/interactions\/([^/]+)$/);
    if (appInteractionMatch) {
      return await handleAppInteractions(request, decodeURIComponent(appInteractionMatch[1]!), node, track);
    }

    // 3. Internal control-plane endpoints (`/_internal/*`): service binding only (except the voice callback), and
    // always gated by `x-internal-secret`. A public hostname gets the same 404 as an unknown path.
    if (pathname.startsWith("/_internal/")) {
      if (!isInternalOriginAllowed(url)) {
        return jsonResponse({ error: "not_found" }, 404);
      }
      if (!isInternalAuthorized(request, env)) {
        return jsonResponse({ error: "forbidden" }, 403);
      }

      if (pathname === "/_internal/gateway/dispatch") {
        const directGateway = options?.directGatewayDispatch ?? (!options?.onDispatchEvent && Boolean(node.isolateCaches));
        return await handleGatewayDispatch(request, node, track, directGateway);
      }

      if (request.method === "GET" && pathname === "/_internal/gateway/status") {
        return jsonResponse(await queryGatewayClusterStatus(env));
      }

      if (request.method === "GET" && pathname === "/_internal/gateway/apps") {
        if (!node.db || !node.vault) {
          // Not a list of apps, an absence of one: the pool must not disconnect anything over it.
          return jsonResponse({ apps: [], unresolved: [], complete: false });
        }
        const poolParam = url.searchParams.get("pool");
        const countParam = url.searchParams.get("poolCount");
        const filter =
          poolParam !== null
            ? {
                poolIndex: Number(poolParam),
                poolCount: parsePositiveInt(
                  countParam ?? env.GATEWAY_APP_BUCKETS,
                  DEFAULT_GATEWAY_APP_BUCKETS,
                  256,
                ),
              }
            : undefined;
        const { apps, unresolved } = await loadReadyByoApps(node.db, node.vault, filter);
        return jsonResponse({ apps, unresolved, complete: true });
      }

      // Operator: clear a shared shard's persisted fatal state and IDENTIFY afresh (`{ shardId, fresh: true }`).
      // Without `fresh: true` a fatal shard answers 409 and stays down; this is the only path out of fatal.
      if (request.method === "POST" && pathname === "/_internal/gateway/shared/reconnect") {
        if (!env.GATEWAY_CONTROL) return jsonResponse({ ok: false, error: "shared_gateway_not_bound" }, 503);
        const body = (await request.json().catch(() => null)) as { shardId?: number; fresh?: boolean } | null;
        const shardId = body?.shardId ?? 0;
        if (!Number.isInteger(shardId) || shardId < 0) return jsonResponse({ ok: false, error: "invalid_shard" }, 400);
        const { status, body: result } = await requestSharedShardReconnect(env, shardId, body?.fresh === true);
        return jsonResponse(result, status);
      }

      if (request.method === "POST" && pathname === "/_internal/gateway/app-status") {
        const body = (await request.json().catch(() => null)) as {
          event?: string;
          applicationId?: string;
          generation?: number;
          detail?: string | null;
          refusedIntent?: string;
          state?: string;
          resumed?: boolean;
          fresh?: boolean;
          identified?: boolean;
          kind?: string;
          shardId?: number;
          totalShards?: number;
          code?: number;
          intents?: number;
        } | null;
        if (!body) return jsonResponse({ ok: false, error: "invalid_payload" }, 400);
        if (body.event === "shared") {
          // The shared shard's own health (GatewayBucketEngine onSharedStatus): the ops events the Node gateway wrote, which the
          // watcher's shared-gateway check (gateway_closed/stalled/fatal in the window) and `health` read.
          const kind = body.kind;
          if (kind !== "closed" && kind !== "stalled" && kind !== "fatal" || typeof body.shardId !== "number") {
            return jsonResponse({ ok: false, error: "invalid_payload" }, 400);
          }
          const detail = {
            shard: body.shardId,
            ...(typeof body.code === "number" ? { code: body.code } : {}),
            ...(typeof body.intents === "number" ? { intents: body.intents } : {}),
          };
          if (kind !== "closed") console.error(JSON.stringify({ type: `gateway_${kind}`, ...detail }));
          if (node.db) await opsEvent(node.db, `gateway_${kind}`, "shared", detail, WORKER_NODE_NAME);
          return jsonResponse({ ok: true });
        }
        if (!body.applicationId) {
          return jsonResponse({ ok: false, error: "invalid_payload" }, 400);
        }
        const notifyVoiceIdentified = (applicationId: string) => {
          const fn = (node.voice as { identified?: (app: string) => Promise<void> | void } | undefined)?.identified;
          if (!fn) return;
          track(
            Promise.resolve(fn.call(node.voice, applicationId)).catch((error) => {
              console.error(JSON.stringify({ type: "voice_identified_failed", applicationId, error: error instanceof Error ? error.message : String(error) }));
            }),
          );
        };
        if (body.event === "ready" || body.event === "identified") {
          notifyVoiceIdentified(body.applicationId);
        } else if (node.db) {
          if (body.event === "gateway") {
            // An app's gateway state, from its bucket (GatewayBucketEngine onAppGatewayState), on the record as the Node
            // gateways kept it (DiscordApps.setGateway: `connected`/`reconnecting`/`offline`, since, and one
            // `app_gateway` ops event per change): what bot pages show, what owner notices' downApps and recovery
            // read, and what the watcher's app_status check counts. Before this, the Worker set it only to `offline`
            // on needs_token, so every app's state was frozen at the cutover's value.
            const state = body.state;
            if (state !== "connected" && state !== "reconnecting" && state !== "offline") {
              return jsonResponse({ ok: false, error: "invalid_payload" }, 400);
            }
            if (!node.apps) return jsonResponse({ ok: false, error: "no_apps" }, 503);
            await node.apps.setGateway(body.applicationId, body.generation ?? 1, state, body.detail ?? null);
            if (state === "connected" && (body.resumed === false || body.fresh === true || body.identified === true)) {
              notifyVoiceIdentified(body.applicationId);
            }
          } else if (body.event === "needs_token") {
            invalidateAppHotCaches(node.isolateCaches, body.applicationId);
            const { rowCount } = await node.db.query(
              `update discord_apps
               set status = 'needs_token',
                   status_detail = $3,
                   token_refused_at = now(),
                   gone_checked_at = null,
                   gateway_state = 'offline',
                   gateway_detail = $3,
                   updated_at = now()
               where application_id = $1 and token_generation = $2`,
              [body.applicationId, body.generation ?? 1, body.detail ?? "Discord refused the bot token (4004)"],
            );
            if (node.apps && (rowCount ?? 0) > 0) {
              track(
                node.apps.checkGone(body.applicationId).catch((error) => {
                  console.error(JSON.stringify({ type: "cf_worker_app_check_gone_failed", applicationId: body.applicationId, error: error instanceof Error ? error.message : String(error) }));
                }),
              );
            }
          } else if (body.event === "intent_refused") {
            // As the Node gateways did: Discord won't give the app that intent (the portal's switch is off), so the
            // record stops asking for it. That makes the downgrade durable across pool DO evictions, and the next
            // reconcile adopts it without another IDENTIFY. Re-reading the app in the web app sets the flag again
            // once the switch is on.
            const refused = body.refusedIntent;
            const bits =
              refused === "GUILD_PRESENCES" || refused === "GUILD_MEMBERS" || refused === "MESSAGE_CONTENT"
                ? refusedIntentFlagBits(refused)
                : 0;
            await node.db.query(
              `update discord_apps
               set flags = coalesce(flags, 0) & ~($3::int),
                   gateway_detail = $2,
                   updated_at = now()
               where application_id = $1`,
              [body.applicationId, `Refused intent ${refused ?? "privileged"} (4014)`, bits],
            );
            console.error(
              JSON.stringify({
                type: "cf_worker_app_intent_refused",
                applicationId: body.applicationId,
                generation: body.generation ?? null,
                refusedIntent: refused ?? null,
                flagsCleared: bits,
              }),
            );
          }
        }
        return jsonResponse({ ok: true });
      }

      if (request.method === "POST" && pathname === "/_internal/scheduler/tick") {
        if (!node.schedules) return jsonResponse({ ok: false, error: "schedules_unavailable" }, 503);
        let claimed = 0;
        if (env.JOBS_QUEUE) {
          const wave = await claimScheduleWave(node.schedules, env.JOBS_QUEUE, {
            maxItems: 1500,
            budgetMs: 15_000,
            claimer: "cf-scheduler-do",
          });
          claimed = wave.claimed;
        }
        const nextDueMs = await node.schedules.nextDueMs().catch(() => null);
        return jsonResponse({ ok: true, claimed, nextDueMs });
      }

      if (request.method === "POST" && pathname === "/_internal/schedule/dispatch") {
        type DispatchItem = { key: string; events: BotEvent[]; alreadyInInbox?: boolean };
        const body = (await request.json().catch(() => null)) as
          | { batch?: DispatchItem[] }
          | DispatchItem
          | null;
        const items: DispatchItem[] =
          body && "batch" in body && Array.isArray(body.batch)
            ? body.batch
            : body && "key" in body && typeof body.key === "string" && Array.isArray(body.events)
              ? [body]
              : [];
        if (items.length === 0) {
          return jsonResponse({ ok: false, error: "invalid_schedule_dispatch" }, 400);
        }
        const runItem = async (item: DispatchItem) => {
          if (item.alreadyInInbox) {
            // Settled by what the dispatcher answers (a `retry` lets the row go), not marked done whatever it said.
            if (node.inbox) {
              await node.inbox.runClaimed(item.key, item.events);
              return;
            }
            for (let i = 0; i < item.events.length; i++) {
              const ev = item.events[i]!;
              const deliveryKey =
                ("delivery" in ev && typeof ev.delivery === "string" ? ev.delivery : undefined) ??
                (item.events.length === 1 ? item.key : `${item.key}:${i}`);
              await node.dispatchEvent(ev, deliveryKey);
            }
            return;
          }
          if (node.inbox) {
            await node.inbox.accept(item.key, item.events);
          } else {
            await Promise.all(item.events.map((ev, i) => node.dispatchEvent(ev, `${item.key}:${i}`)));
          }
        };
        // Execute synchronously (do NOT return 202 + ctx.waitUntil) so the caller's bounded worker pool
        // enforces strict backpressure and never piles dozens of concurrent dispatches into one 128 MiB isolate.
        for (const item of items) {
          try {
            await runItem(item);
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "cf_worker_schedule_dispatch_item_failed",
                key: item.key,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        }
        return jsonResponse({ ok: true, accepted: true, items: items.length });
      }

      if (request.method === "POST" && pathname === "/_internal/schedules/claim") {
        if (!node.schedules || !env.DISPATCH_SERVICE) {
          return jsonResponse({ ok: true, claimed: 0 });
        }
        const body = (await request.json().catch(() => ({}))) as { rounds?: number; batchSize?: number };
        const rounds = Math.min(Math.max(1, Number(body.rounds ?? 2) || 2), 4);
        const batchSize = Math.min(Math.max(10, Number(body.batchSize ?? 100) || 100), 150);
        const internalHeaders: Record<string, string> = { "content-type": "application/json" };
        if (env.INTERNAL_SECRET) internalHeaders["x-internal-secret"] = env.INTERNAL_SECRET;
        let totalClaimed = 0;
        const started = Date.now();
        for (let r = 0; r < rounds; r++) {
          if (Date.now() - started > 20_000) break;
          const claimed: ScheduleEvent[] = await node.schedules.claimDue(batchSize);
          if (claimed.length === 0) break;
          totalClaimed += claimed.length;
          const items: Array<{ key: string; events: ScheduleEvent[] }> = claimed.map((event) => {
            const key = event.once
              ? `alarm:${event.bot}:${event.name}:${event.guild ?? ""}:${event.claim}`
              : `schedule:${event.bot}:${event.name}:${event.guild ?? ""}:${event.scheduledAt}`;
            return { key, events: [{ ...event, delivery: key }] };
          });
          // Pack 2 events per async 202 dispatch call (run sequentially inside the isolate = zero OOMs),
          // fanned out in waves of 10 so Hyperdrive pool slots never saturate.
          const chunks: Array<Array<{ key: string; events: ScheduleEvent[] }>> = [];
          for (let i = 0; i < items.length; i += 2) chunks.push(items.slice(i, i + 2));
          for (let i = 0; i < chunks.length; i += 10) {
            await Promise.all(
              chunks.slice(i, i + 10).map(async (batch) => {
                const res = await env.DISPATCH_SERVICE!.fetch("https://internal/_internal/schedule/dispatch", {
                  method: "POST",
                  headers: internalHeaders,
                  body: JSON.stringify({ batch }),
                });
                await res.arrayBuffer().catch(() => {});
              }),
            );
          }
          if (claimed.length < batchSize) break;
        }
        return jsonResponse({ ok: true, claimed: totalClaimed });
      }

      if (request.method === "POST" && pathname === "/_internal/feeds/tick") {
        if (!node.feeds) {
          return jsonResponse({ ok: true, skipped: "feeds_not_configured" });
        }
        const work = node.feeds.tick();
        if (ctx) {
          track(work);
          return jsonResponse({ ok: true, accepted: true }, 202);
        }
        await work;
        return jsonResponse({ ok: true });
      }

      if (request.method === "POST" && pathname === "/_internal/ops/refresh-spend") {
        if (!node.refreshOpsSpend) {
          return jsonResponse({ ok: true, skipped: "db_not_configured" });
        }
        const refreshed = await node.refreshOpsSpend();
        return jsonResponse({ ok: refreshed.errors.length === 0, ...refreshed });
      }

      if (request.method === "POST" && pathname === "/_internal/managers/sweep") {
        if (!node.builder) {
          return jsonResponse({ ok: true, skipped: "builder_not_configured" });
        }
        const work = node.builder.managers.sweep(40, true);
        if (ctx) {
          track(work);
          return jsonResponse({ ok: true, accepted: true }, 202);
        }
        await work;
        return jsonResponse({ ok: true });
      }

      if (request.method === "POST" && pathname === "/_internal/voice/callback") {
        if (!node.voiceController) {
          return jsonResponse({ ok: false, error: "voice_controller_not_configured" }, 503);
        }
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body || typeof body !== "object") {
          return jsonResponse({ ok: false, error: "invalid_payload" }, 400);
        }
        return jsonResponse(await node.voiceController.handleCallback(body));
      }

      if (pathname.startsWith("/_internal/voice/")) {
        return await handleVoiceForward(request, env);
      }

      return jsonResponse({ error: "not_found", path: pathname }, 404);
    }

    // 4. Inbound bot webhooks (`/hooks/:bot/:name/:token`)
    if (pathname.startsWith("/hooks/") && node.webhooks && node.inbox) {
      return await node.webhooks.receive(request, (key, events, sql) => node.inbox!.prepare(key, events, sql, track));
    }

    // 5. External webhooks: CamelRun voice webhooks (`/webhooks/camelrun`) & Twitch EventSub (`/webhooks/twitch`)
    if (pathname === "/webhooks/stripe") {
      if (!node.stripePurchases) return new Response("not found", { status: 404 });
      return await node.stripePurchases.receiveWebhook(request, { onRetryNeeded: async () => {
        await (env.SLOW_QUEUE ?? env.JOBS_QUEUE)?.send({ kind: "purchases_reconcile" }, { delaySeconds: 10 });
      } });
    }
    if (pathname === "/webhooks/camelrun") {
      if (node.voiceController) return await node.voiceController.handleWebhook(request);
      return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
    }
    if (pathname === TWITCH_WEBHOOK_PATH) {
      return node.twitch
        ? await node.twitch.webhook(request)
        : new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
    }

    // 6. Ops API (`/ops/*`, including `/ops/mcp`, Workers-native gateway/workerd routes, and full `opsHandler`)
    if (pathname.startsWith("/ops/")) {
      const opsRes = await handleOpsRoute(request, node);
      if (node.isolateCaches && request.method !== "GET" && request.method !== "HEAD" && opsRes.status < 400) {
        const publicLinkBot = pathname.match(/^\/ops\/public-links\/([^/]+)/)?.[1];
        if (publicLinkBot) invalidateBotHotCaches(node.isolateCaches, decodeURIComponent(publicLinkBot));
      }
      return opsRes;
    }

    // 7. Pure-Workers helper API routes (`/api/health`, `/api/build/*`, `/api/pictures/redraw`)
    if (pathname.startsWith("/api/")) {
      const extra = await handlePureWorkerApiExtras(request, node);
      if (extra) return extra;
    }

    // 8. Full production `createApi(...)` (Discord OAuth `/auth/*`, `/api/me`, `/api/bots/*`, builder chat,
    //    pages, `/mcp`, `/oauth/*`, `/.well-known/*`, paid credits, help, referrals, creators, public links,
    //    `/b/*`, `/bots/:id/add`, `/activity/api/*`)
    // GET /api/me and camel-builder's tools say whether camelBot's Activity is on from what this isolate knows: a new
    // isolate asks Discord first, briefly, or it would say off.
    if (node.activityLaunch && (pathname === "/api/me" || pathname.startsWith("/builder/mcp"))) {
      await node.activityLaunch.warm(SHARED_ACTIVITY_WARM_MS);
    }
    if (node.api) {
      const apiResponse = await node.api(request);
      if (apiResponse) {
        if (node.isolateCaches && request.method !== "GET" && request.method !== "HEAD" && apiResponse.status < 400) {
          const botId = pathname.match(/^\/api\/bots\/([^/]+)/)?.[1];
          if (botId) invalidateBotHotCaches(node.isolateCaches, decodeURIComponent(botId));
          const appId = pathname.match(/^\/api\/apps\/([^/]+)/)?.[1];
          if (appId) invalidateAppHotCaches(node.isolateCaches, decodeURIComponent(appId));
        }
        return trackStreamingResponse(apiResponse, track, env);
      }
    }

    // 9. Roblox account linking pages (`/link/*`)
    if (node.robloxLink && pathname.startsWith(LINK_PATH)) {
      const linked = await node.robloxLink.handle(request);
      if (linked) return linked;
    }

    // 10. Test-channel preview files (`/preview-files/*`)
    if (node.previewFiles && request.method === "GET" && pathname.startsWith("/preview-files/")) {
      return await node.previewFiles.serve(
        pathname.slice("/preview-files/".length),
        url.searchParams,
        async () => (node.signedInUser ? await node.signedInUser(request) : null),
      );
    }

    // 11. Bot agent MCP tools (`/agents/mcp/:bot`)
    const toolsBot = node.agentTools && AGENT_TOOLS_PATH.exec(pathname)?.[1];
    if (toolsBot) {
      return await node.agentTools!(request, toolsBot);
    }

    // 12. Discord Activity shell and assets. The Activity API is handled above.
    const activity = env.ASSETS && await serveActivityAsset(request, env.ASSETS);
    if (activity) return activity;

    // 13. Static SPA fallback (`env.ASSETS`)
    if (env.ASSETS) {
      return await env.ASSETS.fetch(request);
    }

    return jsonResponse({ error: "not_found", path: pathname }, 404);
  };

  try {
    let response: Response;
    try { response = await route(); }
    catch (error) {
      record5xx(500, error);
      throw error;
    }
    if (response.status >= 500) record5xx(response.status);
    if (pathname === SCAN_LOGIN_PATH || pathname === OPS_ADMIN_MCP_PATH) return response;
    return node.auth ? migrateSessionCookie(request, response, node.auth) : response;
  } finally {
    await scope.close(ctx);
  }
  });
}

export interface ScheduledTickSummary {
  sharedShardsWoken: number;
  appPoolsReconciled: number;
  byoAppsPartitioned: number;
  schedulesTriggered: number;
  /** Repeating schedules' due times the cron's claims passed over (src/app/schedules.ts SkippedTicks): lag, when not 0. */
  schedulesSkipped?: number;
  /** Shared shards whose intents differed from the camel app's flags, configured and identifying again this tick. */
  sharedIntentsChanged?: number;
  inboxSwept?: number;
  /** event_inbox rows given up on this tick (`inbox_abandoned` ops event): pending past 14 minutes or 20 retries. */
  inboxAbandoned?: number;
  feedsTicked?: boolean;
  managersSwept?: boolean;
  /** Set when the tick synced camel-builder's skills. Absent while the previous sync is fresh. */
  skillsSynced?: { upserted: number; deleted: number };
  errors: string[];
}

/**
 * Claiming and running schedules on Workers. The cron claims the minute's wave at :00 and leaves `schedule_claim` jobs
 * every 5 s to the next; each claim loop runs `SCHEDULE_CLAIMERS` claims at once (`for update skip locked` keeps them
 * apart), packs what it claimed `SCHEDULE_PACK_SIZE` to a queue message, and the consumer runs a message's items
 * `SCHEDULE_BATCH_CONCURRENCY` at a time rather than one after another. The lag between a schedule's time and its run
 * is what these bound: before (one claimer, packs of 5 run in sequence) a wave of 2,000 ticks took minutes to run
 * through the queue's 30 consumers, and `claimDue` moved every late schedule later still (2026-11-26..28).
 */
export const SCHEDULE_CLAIMERS = 2;
export const SCHEDULE_CLAIM_ROWS = 100;
export const SCHEDULE_PACK_SIZE = 8;
export const SCHEDULE_BATCH_CONCURRENCY = 8;
/**
 * An alarm due within this gets a `schedule_claim` job at its second (createWorkerNode wires `Schedules.onSet`), so it
 * fires at its time as on Node, where the Scheduler woke within milliseconds of an alarm being set. Without it a chain
 * of `ctx.schedule.at` alarms every few seconds gained up to 5 s plus the queue's latency per link: the camel templates'
 * `core:timer` and bots' 5-15 s chains ran at a third to half of their rate (2026-11-26..29). Alarms further off are
 * caught by the jobs the cron leaves every 5 s. One job per second an alarm is due in, per node.
 */
export const ALARM_WAKE_WITHIN_MS = 60_000;
/** event_inbox rows the cron sweeps per batch, per bot per batch, and wave bounds per cron tick (step 4). */
export const INBOX_SWEEP_BATCH = 100;
export const INBOX_SWEEP_PER_BOT = 20;
export const INBOX_SWEEP_MAX_BATCHES = 5;
export const INBOX_SWEEP_BUDGET_MS = 10_000;
/** event_inbox rows the cron gives up on per tick (step 4b): a backlog drains over a few ticks, each one counted. */
export const INBOX_ABANDON_BATCH = 200;

/**
 * A dispatch that threw (the shard or workerd, the database, a Durable Object: never the bot's code, whose failures are
 * outcomes) for an alarm: release the alarm (Schedules.release) so it fires again after `alarmReleaseMs` with its claim
 * cleared, and say so. True when it was released: the throw is then handled, and the event's inbox row is done with.
 * False for anything else (the caller rethrows): a repeating schedule's tick is one tick, and the inbox's retries cover
 * a message; an alarm whose claim no longer matches was replaced or claimed again, and needs nothing.
 */
export async function settleThrownAlarm(schedules: Pick<Schedules, "release"> | undefined, event: BotEvent, error: unknown): Promise<boolean> {
  if (!schedules || event.kind !== "schedule" || !event.once || !event.claim) return false;
  const message = error instanceof Error ? error.message : String(error);
  try {
    const released = await schedules.release(event);
    console.warn(JSON.stringify({ type: "cf_worker_alarm_released", bot: event.bot, name: event.name, released, error: message.slice(0, 300) }));
    return released;
  } catch (releaseError) {
    // Left claimed: its lease lapses and it is claimed again, no attempt counted; taken, it is released in an hour.
    console.error(JSON.stringify({ type: "cf_worker_alarm_release_failed", bot: event.bot, name: event.name, error: releaseError instanceof Error ? releaseError.message : String(releaseError) }));
    return false;
  }
}

/** A claimed event as one queue item, keyed once per schedule time (or alarm claim) so a retry never runs it twice. */
export function scheduleDispatchItem(event: ScheduleEvent): ScheduleDispatchItem {
  const key = event.once
    ? `alarm:${event.bot}:${event.name}:${event.guild ?? ""}:${event.claim}`
    : `schedule:${event.bot}:${event.name}:${event.guild ?? ""}:${event.scheduledAt}`;
  return { key, events: [{ ...event, delivery: key }] };
}

/**
 * One claim loop: claim what is due, `SCHEDULE_CLAIMERS` claims at a time, and enqueue it packed, until two claims in a
 * row find nothing, `maxItems` were claimed or `budgetMs` passed. The ticks the claims passed over are recorded once
 * (`Schedules.recordSkipped`). Each wave logs one `cf_worker_schedule_claim_wave` line (claimer, events claimed, claims
 * made, how it stopped, ms, skips): with it a minute's claiming is readable from the logs, where before only the cron's
 * own wave was. How many events were claimed, and the skips.
 */
export async function claimScheduleWave(
  schedules: Schedules,
  queue: QueueProducerLike<WorkerQueueJob>,
  options: { maxItems: number; budgetMs: number; claimer: string },
): Promise<{ claimed: number; claims: number; skipped: SkippedTicks; stopped: "empty" | "cap" | "budget" }> {
  const started = Date.now();
  const skipped = skippedTicks();
  let total = 0;
  let claims = 0;
  let emptyClaims = 0;
  await runPool<true>({
    concurrency: SCHEDULE_CLAIMERS,
    next: () => (total < options.maxItems && emptyClaims < 2 && Date.now() - started < options.budgetMs ? true : null),
    worker: async () => {
      claims++;
      const claimed = await schedules.claimDue(SCHEDULE_CLAIM_ROWS, skipped);
      if (claimed.length === 0) {
        // `claimDue` filters paused bots and non-ready apps, so one empty claim can be a filtered batch.
        emptyClaims++;
        return;
      }
      emptyClaims = 0;
      total += claimed.length;
      await sendQueueBatches(queue, packScheduleQueueJobs(claimed.map(scheduleDispatchItem), SCHEDULE_PACK_SIZE));
    },
  });
  const stopped = emptyClaims >= 2 ? "empty" : total >= options.maxItems ? "cap" : "budget";
  await schedules.recordSkipped(skipped, options.claimer);
  console.log(JSON.stringify({ type: "cf_worker_schedule_claim_wave", claimer: options.claimer, claimed: total, claims, stopped, ms: Date.now() - started, skipped: skipped.ticks }));
  return { claimed: total, claims, skipped, stopped };
}

/**
 * The camel app's flags (GET /applications/@me), or null when they could not be read. `sharedIntents` turns them into the
 * shared gateway's intents: Message Content and Server Members only while Discord lets the app have them (asking without
 * closes the gateway with 4014). Read each cron tick, one request; unread, this tick changes no shard's intents, so a
 * failed read never makes a shard identify again.
 */
/**
 * The cron's inbox sweep: claims pending rows (named for this deploy's `cf-worker`, this invocation's session) across
 * Node's full durability window (`WORKER_INBOX_LIMITS.attempts` = 20, `WORKER_INBOX_LIMITS.maxAgeMs` = 14 minutes). A
 * row some invocation still holds (its (node, session) has a live heartbeat in `nodes`: WorkerInbox's `-inbox` lease,
 * actively renewed every `INVOCATION_HEARTBEAT_MS`) is not taken, however old: a long run is not a lost one. Unheld
 * rows (`session is null`) are taken as soon as `due_at <= now()`; orphaned rows whose holder's heartbeat has expired
 * (or left via `close()`) are recovered on the very next cron tick (~1–2 minutes after a crash) without waiting for
 * any static age delay. A row this sweep just claimed (`node = 'cf-worker'`, no `nodes` row) is due again `leaseMs`
 * (3 minutes) on so neither the next tick's sweep nor step 4b takes it while its job travels through `JOBS_QUEUE`.
 */
export async function claimInboxSweep(
  db: Pick<import("pg").Pool, "query">,
  session: string,
  options: { limit?: number; perBot?: number; botCounts?: ReadonlyMap<string, number> } = {},
): Promise<Array<{ key: string; events: BotEvent[] }>> {
  const limit = Math.max(1, Math.min(500, options.limit ?? INBOX_SWEEP_BATCH));
  const perBot = Math.max(1, Math.min(limit, options.perBot ?? INBOX_SWEEP_PER_BOT));
  const priorBots: string[] = [];
  const priorCounts: number[] = [];
  if (options.botCounts) {
    for (const [bot, count] of options.botCounts) {
      if (count > 0) {
        priorBots.push(bot);
        priorCounts.push(Math.floor(count));
      }
    }
  }
  const { rows } = await db.query<{ key: string; events: BotEvent[] }>(
    `with prior(bot, claimed) as (
       select * from unnest($8::text[], $9::int[])
     ),
     eligible as (
       select e.key, e.attempts,
         coalesce(p.claimed, 0) + row_number() over (partition by coalesce(e.events->0->>'bot', e.key) order by e.due_at asc, e.key asc) as bot_rank
       from event_inbox e
       left join prior p on p.bot = coalesce(e.events->0->>'bot', e.key)
       where e.done_at is null
         and coalesce(p.claimed, 0) < $6
         and e.attempts < $4
         and e.created_at > now() - $5 * interval '1 millisecond'
         and (
           (e.session is null and e.due_at <= now())
           or (e.session is not null
             and (e.node is distinct from $1 or e.due_at <= now())
             and not exists (select 1 from nodes n where n.node = e.node and n.session = e.session and n.expires_at > now()))
         )
     )
     update event_inbox i
     set node = $1, session = $2, attempts = i.attempts + 1, due_at = now() + $3 * interval '1 millisecond'
     from (
       select e.key from event_inbox e
       join eligible r on r.key = e.key and r.attempts = e.attempts
       where r.bot_rank <= $6
         and e.done_at is null
         and e.attempts < $4
         and e.created_at > now() - $5 * interval '1 millisecond'
         and (
           (e.session is null and e.due_at <= now())
           or (e.session is not null
             and (e.node is distinct from $1 or e.due_at <= now())
             and not exists (select 1 from nodes n where n.node = e.node and n.session = e.session and n.expires_at > now()))
         )
       order by r.bot_rank asc, e.due_at asc, e.key asc
       limit $7
       for update of e skip locked
     ) due
     where i.key = due.key
     returning i.key, i.events`,
    [WORKER_NODE_NAME, session, WORKER_INBOX_LIMITS.leaseMs, WORKER_INBOX_LIMITS.attempts, WORKER_INBOX_LIMITS.maxAgeMs, perBot, limit, priorBots, priorCounts],
  );
  return rows;
}

/**
 * The cron's step 4b: give up (close as `dropped`) up to `limit` rows pending past 14 minutes or 20 attempts, oldest
 * first, stripping `webhook:%` payloads immediately (`docs/operations/data-handling.md`) and returning the interactions
 * still waiting on them (under 15 minutes old, so age-expired slash commands are answered before Discord's token
 * expires). A row some invocation still holds (live heartbeat in `nodes`) is left alone until the 4x (56-minute)
 * backstop, and a sweep-claimed row (`node = 'cf-worker'`) is left alone until its `due_at` passes while in transit.
 */
export async function abandonInboxRows(db: Pick<import("pg").Pool, "query">, limit = INBOX_ABANDON_BATCH): Promise<Array<{ key: string; attempts: number; created_at: Date | string; bots: string[]; kinds: string[]; waiting: BotEvent[] | null }>> {
  const { rows } = await db.query<{ key: string; attempts: number; created_at: Date | string; bots: string[]; kinds: string[]; waiting: BotEvent[] | null }>(
    `update event_inbox
     set done_at = now(), node = null, session = null,
       dropped = case when attempts >= $2 then 'attempts' else 'expired' end,
       events = case when key like 'webhook:%' then ${STRIPPED_INBOX_EVENTS} else events end
     where key in (
       select i.key from event_inbox i
       where i.done_at is null
         and (
           (
             (i.attempts >= $2 or i.created_at <= now() - $3 * interval '1 millisecond')
             and (
               (i.session is null and (i.due_at <= now() or i.created_at <= now() - $3 * interval '1 millisecond'))
               or (i.session is not null
                 and (i.node is distinct from $4 or i.due_at <= now())
                 and not exists (select 1 from nodes n where n.node = i.node and n.session = i.session and n.expires_at > now()))
             )
           )
           or i.created_at <= now() - 4 * $3 * interval '1 millisecond'
         )
       order by i.created_at asc
       limit $1
       for update skip locked
     )
     returning key, attempts, created_at,
       (select coalesce(array_agg(distinct e->>'bot'), '{}') from jsonb_array_elements(events) e) as bots,
       (select coalesce(array_agg(distinct e->>'kind'), '{}') from jsonb_array_elements(events) e) as kinds,
       case when created_at > now() - interval '15 minutes'
         then (select coalesce(jsonb_agg(e), '[]'::jsonb) from jsonb_array_elements(events) e where e->>'kind' in ('command', 'interaction'))
       end as waiting`,
    [limit, WORKER_INBOX_LIMITS.attempts, WORKER_INBOX_LIMITS.maxAgeMs, WORKER_NODE_NAME],
  );
  return rows;
}

export async function readSharedAppFlags(node: Pick<WorkerNode, "rest">): Promise<number | null> {
  if (!node.rest) return null;
  try {
    const app = await node.rest.get<{ flags?: number }>("/applications/@me");
    return app.flags ?? 0;
  } catch (error) {
    console.error(JSON.stringify({ type: "app_flags_unread", error: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

interface DueScheduleRow {
  bot: string;
  name: string;
  source: string;
  cron: string | null;
  interval_ms: string | number | null;
  next_at: Date | string;
}

/**
 * 1-minute Cron Trigger handler.
 * 0. Enqueues housekeeping and claims the minute's schedules and alarms when `JOBS_QUEUE` is bound.
 * 1. Wakes/reconciles all shared `GatewayControlDO` buckets (`shared-shard-0..N-1`).
 * 2. Loads ready BYO apps via Hyperdrive PG + `WorkerAesTokenVault`, partitions across `GatewayControlDO`
 *    buckets (`app-bucket-0..B-1`), and pushes `POST /reconcile`.
 * 3. Claims and triggers due schedules when `JOBS_QUEUE` is absent.
 * 4. Sweeps pending inbox rows and gives up on exhausted retries.
 * 5. Runs the hourly retention prunes.
 * 6. Syncs camel-builder's skills when due, after step 0 and alongside steps 1 through 5.
 */
export async function runWorkerScheduled(
  controller: WorkerScheduledControllerLike,
  env: WorkerEnv,
  ctx?: WorkerExecutionContextLike,
  options?: WorkerNodeOptions,
): Promise<ScheduledTickSummary> {
  return workerEnvStorage.run(env, async () => {
  const scope = new RequestScope("cron");
  const node = createWorkerNode(env, {
    ...options,
    background: (work, label) => scope.fork(work, label),
    ...(options?.mode ? {} : { mode: "dispatch" }),
  });
  scope.defer(() => node.close());
  scope.defer(() => node.flushCounters?.());
  scope.defer(() => node.dms?.settled());
  scope.defer(() => node.dmChat?.settled());
  scope.defer(() => node.asks?.settled());
  scope.defer(() => node.testServers?.settled());
  const now = new Date(options?.now ? options.now() : controller.scheduledTime || Date.now());
  const sharedShardCount = parsePositiveInt(env.SHARED_SHARD_COUNT, 1, 64);
  const appBucketCount = parsePositiveInt(env.GATEWAY_APP_BUCKETS, DEFAULT_GATEWAY_APP_BUCKETS, 256);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;

  const summary: ScheduledTickSummary = {
    sharedShardsWoken: 0,
    appPoolsReconciled: 0,
    byoAppsPartitioned: 0,
    schedulesTriggered: 0,
    errors: [],
  };

  // Safe staging guard: while GATEWAY_CRON_ENABLED="false" (pre-cutover), skip opening duplicate
  // Discord Gateway connections or firing bot_schedules when gateway cron is disabled.
  if (env.GATEWAY_CRON_ENABLED === "false") {
    await scope.close();
    return summary;
  }

  const toScheduleJob = scheduleDispatchItem;

  try {
    // 0. When `JOBS_QUEUE` is bound (production), enqueue slow housekeeping into `SLOW_QUEUE` (or `JOBS_QUEUE`
    //    fallback), enqueue 5 staggered `schedule_claim` jobs at +10..50s into fast `JOBS_QUEUE`, and claim the
    //    `:00` schedule/alarm wave FIRST (before DO gateway reconcile) so alarms execute in <2s!
    if (env.JOBS_QUEUE) {
      const slowQueue = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
      try {
        await Promise.all([
          sendQueueBatches(slowQueue, [
            { body: { kind: "feeds_tick" } },
            { body: { kind: "managers_sweep", limit: 60 } },
            { body: { kind: "turns_sweep", limit: 60 } },
            { body: { kind: "builder_dm_tick" } },
            { body: { kind: "help_deliver" } },
            { body: { kind: "erlc_tick", sync: true } },
            { body: { kind: "erlc_tick" }, delaySeconds: 20 },
            { body: { kind: "erlc_tick" }, delaySeconds: 40 },
            // Previews' alarms (ctx.schedule.at in camel-builder's test channel) go off when due: Node swept every 5 s
            // (src/app/node.ts fireAlarms); here four times a minute, each alarm claimed once (due() deletes it).
            { body: { kind: "preview_alarms" } },
            { body: { kind: "preview_alarms" }, delaySeconds: 15 },
            { body: { kind: "preview_alarms" }, delaySeconds: 30 },
            { body: { kind: "preview_alarms" }, delaySeconds: 45 },
            ...(now.getUTCMinutes() % 2 === 0 ? [{ body: { kind: "purchases_reconcile" as const } }] : []),
            ...(now.getUTCMinutes() % 5 === 0 ? [{ body: { kind: "ops_spend_refresh" as const } }] : []),
            ...(now.getUTCMinutes() % 15 === 0 ? [{ body: { kind: "apps_check_due" as const } }] : []),
            ...(now.getUTCMinutes() === 0 ? [{ body: { kind: "agents_sweep_idle" as const } }] : []),
            // The ops plane (src/ops/tick.ts): the watcher's round every 5 minutes, every app's servers hourly.
            ...(env.OPS_WATCH !== "off" && opsTickDue(now) ? [{ body: { kind: "ops_tick" as const } }] : []),
            ...(env.OPS_WATCH !== "off" && opsServersRefreshDue(now) ? [{ body: { kind: "ops_servers_refresh" as const } }] : []),
            ...(env.OPS_WATCH !== "off" && autoUpdatesFromEnv(stringEnvRecord(env)) && now.getUTCMinutes() % 30 === 15
              ? [{ body: { kind: "template_updates_sweep" as const } }] : []),
            ...(env.OPS_WATCH !== "off" && now.getUTCMinutes() % 5 === 2
              ? [{ body: { kind: "owner_notices_tick" as const } }] : []),
            // The money jobs (src/app/money-tick.ts): every 5 minutes, two past; MONEY_JOBS=off enqueues none.
            ...(moneyJobsMode(env.MONEY_JOBS) !== "off" && moneyTickDue(now) ? [{ body: { kind: "money_tick" as const, at: now.getTime() } }] : []),
            // node.ts's other background rounds (cloudflare-worker/src/worker-rounds.ts).
            ...roundJobs(now, { twitch: Boolean(node.twitch), journey: Boolean(node.journey) }),
          ]),
          // When `SCHEDULER` (SchedulerDO) is bound, dynamic DO Alarms replace the 11×5s `schedule_claim` polling jobs!
          ...(env.SCHEDULER
            ? []
            : [
                sendQueueBatches(env.JOBS_QUEUE, [
                  { body: { kind: "schedule_claim", round: 1 }, delaySeconds: 5 },
                  { body: { kind: "schedule_claim", round: 2 }, delaySeconds: 10 },
                  { body: { kind: "schedule_claim", round: 3 }, delaySeconds: 15 },
                  { body: { kind: "schedule_claim", round: 4 }, delaySeconds: 20 },
                  { body: { kind: "schedule_claim", round: 5 }, delaySeconds: 25 },
                  { body: { kind: "schedule_claim", round: 6 }, delaySeconds: 30 },
                  { body: { kind: "schedule_claim", round: 7 }, delaySeconds: 35 },
                  { body: { kind: "schedule_claim", round: 8 }, delaySeconds: 40 },
                  { body: { kind: "schedule_claim", round: 9 }, delaySeconds: 45 },
                  { body: { kind: "schedule_claim", round: 10 }, delaySeconds: 50 },
                  { body: { kind: "schedule_claim", round: 11 }, delaySeconds: 55 },
                ]),
              ]),
        ]);
        summary.feedsTicked = true;
        summary.managersSwept = true;
      } catch (error) {
        summary.errors.push(`queue_housekeeping: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (node.schedules) {
        try {
          const wave = await claimScheduleWave(node.schedules, env.JOBS_QUEUE, { maxItems: 1500, budgetMs: 15_000, claimer: "cf-worker-cron" });
          summary.schedulesTriggered += wave.claimed;
          summary.schedulesSkipped = (summary.schedulesSkipped ?? 0) + wave.skipped.ticks;
          if (env.SCHEDULER) {
            const nextDueMs = await node.schedules.nextDueMs().catch(() => null);
            if (nextDueMs !== null && nextDueMs < 60_000) {
              const stub = env.SCHEDULER.get(env.SCHEDULER.idFromName("global"), ENAM_LOCATION_HINT);
              const armRes = await stub.fetch("https://scheduler.internal/arm", {
                method: "POST",
                headers,
                body: JSON.stringify({ atMs: Date.now() + Math.max(7_500, nextDueMs) }),
              });
              if (!armRes.ok) {
                const text = await armRes.text().catch(() => "");
                summary.errors.push(`scheduler_arm: HTTP ${armRes.status}`);
                console.error(JSON.stringify({ type: "cf_worker_scheduler_arm_failed", status: armRes.status, detail: text.slice(0, 120) }));
                // Fall back to enqueueing 5s schedule_claim jobs for this minute so due schedules aren't delayed.
                await sendQueueBatches(env.JOBS_QUEUE, [
                  { body: { kind: "schedule_claim", round: 1 }, delaySeconds: 5 },
                  { body: { kind: "schedule_claim", round: 2 }, delaySeconds: 10 },
                  { body: { kind: "schedule_claim", round: 3 }, delaySeconds: 15 },
                  { body: { kind: "schedule_claim", round: 4 }, delaySeconds: 20 },
                  { body: { kind: "schedule_claim", round: 5 }, delaySeconds: 25 },
                  { body: { kind: "schedule_claim", round: 6 }, delaySeconds: 30 },
                  { body: { kind: "schedule_claim", round: 7 }, delaySeconds: 35 },
                  { body: { kind: "schedule_claim", round: 8 }, delaySeconds: 40 },
                  { body: { kind: "schedule_claim", round: 9 }, delaySeconds: 45 },
                  { body: { kind: "schedule_claim", round: 10 }, delaySeconds: 50 },
                  { body: { kind: "schedule_claim", round: 11 }, delaySeconds: 55 },
                ]);
              } else {
                const cronCaches = options?.isolateCaches ?? (options?.db ? undefined : isolateHotPathCaches);
                const data = (await armRes.json().catch(() => null)) as { alarmAt?: unknown; minAtMs?: unknown } | null;
                if (cronCaches && typeof data?.alarmAt === "number" && Number.isFinite(data.alarmAt)) {
                  const minAtMs =
                    typeof data.minAtMs === "number" && Number.isFinite(data.minAtMs) ? data.minAtMs : data.alarmAt;
                  cronCaches.schedulerArmState = { alarmAt: data.alarmAt, minAtMs };
                }
              }
            }
          }
        } catch (error) {
          summary.errors.push(`schedules: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    // 6. camel-builder's skills (worker-skills.ts), which src/app/node.ts synced once at boot and nothing on Workers did
    //    from the 11-26 cutover. From the cron, not an isolate's first request: a tick runs on the version deployed when
    //    it fires, so an isolate still serving the last version during a deploy never writes its catalog back. It runs
    //    beside the steps below and never fails the tick.
    const skillsSync = node.syncBuilderSkills
      ? node.syncBuilderSkills(now).then(
          (result) => {
            if (!result) return;
            if (result.ok) summary.skillsSynced = { upserted: result.upserted.length, deleted: result.deleted.length };
            else summary.errors.push(`skills_sync: ${result.error ?? "failed"}`);
          },
          (error) => {
            const message = error instanceof Error ? error.message : String(error);
            summary.errors.push(`skills_sync: ${message}`);
            console.error(JSON.stringify({ type: "camelrun_skills_sync_failed", error: message }));
          },
        )
      : undefined;

    // 1. Wake / ensure every shared shard is running via unified GatewayWorkflow + GatewayControlDO.
    if (env.GATEWAY_CONTROL) {
      const controlNs = env.GATEWAY_CONTROL;
      const flags = await readSharedAppFlags(node);
      const intents = flags === null ? null : sharedIntents(flags, env.SHARED_PRESENCE === "on");
      await Promise.all(
        Array.from({ length: sharedShardCount }, async (_, shardId) => {
          const name = sharedBucketName(shardId);
          try {
            const stub = controlNs.get(controlNs.idFromName(name), ENAM_LOCATION_HINT);
            const start = (config: Record<string, unknown>) => stub.fetch("https://gateway.internal/start", {
              method: "POST",
              headers,
              body: JSON.stringify({
                shardId,
                totalShards: sharedShardCount,
                ...(env.DISCORD_GATEWAY_URL ? { gatewayUrl: env.DISCORD_GATEWAY_URL } : {}),
                ...config,
              }),
            });
            const res = await start({});
            if (!res.ok) {
              const refused = (await res.json().catch(() => null)) as { status?: { fatal?: PersistedFatal | null } } | null;
              const fatal = refused?.status?.fatal;
              if (!fatal) {
                summary.errors.push(`${name}: HTTP ${res.status}`);
                return;
              }
              summary.errors.push(`${name}: fatal close ${fatal.code}` + (fatal.code === 4011 ? ` (sharding required: ${SHARDING_REQUIRED_ACTION})` : ""));
              if (node.db) await opsEvent(node.db, "gateway_fatal", "shared", {
                shard: shardId, total: sharedShardCount, code: fatal.code, since: new Date(fatal.at).toISOString(),
                ...(fatal.code === 4011 ? { reason: "sharding_required" } : {}),
              }, WORKER_NODE_NAME);
              return;
            }
            summary.sharedShardsWoken++;
            const answer = (await res.json().catch(() => null)) as { status?: { intents?: unknown } } | null;
            const current = answer?.status?.intents;
            if (intents === null || typeof current !== "number" || current === intents) return;
            console.log(JSON.stringify({ type: "cf_shared_gateway_intents_changed", shard: name, from: current, to: intents, flags }));
            summary.sharedIntentsChanged = (summary.sharedIntentsChanged ?? 0) + 1;
            const configured = await start({ intents });
            await configured.arrayBuffer().catch(() => {});
            if (!configured.ok) {
              summary.errors.push(`${name}: intents HTTP ${configured.status}`);
              return;
            }
          } catch (error) {
            summary.errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }),
      );

      // 2. Reconcile all BYO app buckets (`app-bucket-0..B-1`) via unified GatewayWorkflow + GatewayControlDO.
      // Only run when BYO buckets are configured or a DB/vault is present (so shared-only unit tests omit it cleanly).
      let loaded: ReadyByoApps | null = null;
      if (env.GATEWAY_APP_BUCKETS !== undefined || node.db || node.vault) {
        if (!node.db || !node.vault) {
          summary.errors.push("load_byo_apps: no database or token vault; pools left as they are");
        } else {
          try {
            loaded = await loadReadyByoApps(node.db, node.vault);
            summary.byoAppsPartitioned = loaded.apps.length;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            summary.errors.push(`load_byo_apps: ${message}`);
            console.error(
              JSON.stringify({ type: "cf_worker_byo_apps_load_failed", poolCount: appBucketCount, error: message }),
            );
          }
        }
      }
      if (loaded) {
        const buckets = partitionAppsByBucket(loaded.apps, appBucketCount);
        const unresolvedBuckets = new Map<number, string[]>();
        for (const applicationId of loaded.unresolved) {
          const idx = gatewayBucketIndex(applicationId, appBucketCount);
          const list = unresolvedBuckets.get(idx) ?? [];
          list.push(applicationId);
          unresolvedBuckets.set(idx, list);
        }
        if (loaded.unresolved.length > 0) {
          console.error(
            JSON.stringify({
              type: "cf_worker_byo_apps_unresolved",
              unresolved: loaded.unresolved.length,
              loaded: loaded.apps.length,
              applicationIds: loaded.unresolved.slice(0, 10),
            }),
          );
        }
        let nextIdx = 0;
        await runPool<number>({
          concurrency: 16,
          next: () => (nextIdx < appBucketCount ? nextIdx++ : null),
          worker: async (bucketIndex) => {
            const name = appBucketNameByIndex(bucketIndex);
            const apps = buckets.get(bucketIndex) ?? [];
            const unresolved = unresolvedBuckets.get(bucketIndex) ?? [];
            try {
              const stub = controlNs.get(controlNs.idFromName(name), ENAM_LOCATION_HINT);
              const res = await stub.fetch("https://gateway.internal/reconcile", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  poolIndex: bucketIndex,
                  poolCount: appBucketCount,
                  apps,
                  unresolved,
                  complete: true,
                }),
              });
              await res.arrayBuffer().catch(() => {});
              if (res.ok) summary.appPoolsReconciled++;
              else summary.errors.push(`${name}: HTTP ${res.status}`);
            } catch (error) {
              summary.errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
            }
          },
        });
      }
    }

    // 2b. Service Binding fallback for feeds/managers when `JOBS_QUEUE` is not bound (local/tests).
    if (!env.JOBS_QUEUE && env.DISPATCH_SERVICE) {
      await Promise.all([
        (async () => {
          try {
            const res = await env.DISPATCH_SERVICE!.fetch("https://internal/_internal/feeds/tick", {
              method: "POST",
              headers,
            });
            await res.arrayBuffer().catch(() => {});
            if (res.ok) summary.feedsTicked = true;
            else summary.errors.push(`feeds_tick: HTTP ${res.status}`);
          } catch (error) {
            summary.errors.push(`feeds_tick: ${error instanceof Error ? error.message : String(error)}`);
          }
        })(),
        (async () => {
          try {
            const res = await env.DISPATCH_SERVICE!.fetch("https://internal/_internal/managers/sweep", {
              method: "POST",
              headers,
            });
            await res.arrayBuffer().catch(() => {});
            if (res.ok) summary.managersSwept = true;
            else summary.errors.push(`managers_sweep: HTTP ${res.status}`);
          } catch (error) {
            summary.errors.push(`managers_sweep: ${error instanceof Error ? error.message : String(error)}`);
          }
        })(),
      ]);
    }

    // 3. Fallback schedule claiming when `JOBS_QUEUE` is absent (tests/local).
    const dispatchScheduledBatch = async (
      items: Array<{ key: string; events: BotEvent[]; alreadyInInbox?: boolean }>,
    ): Promise<number> => {
      let dispatched = 0;
      if (env.DISPATCH_SERVICE) {
        let cursor = 0;
        await runPool({
          concurrency: Math.min(8, Math.max(1, items.length)),
          next: () => (cursor < items.length ? items[cursor++]! : null),
          worker: async (item) => {
            const res = await env.DISPATCH_SERVICE!.fetch("https://internal/_internal/schedule/dispatch", {
              method: "POST",
              headers,
              body: JSON.stringify(item),
            });
            await res.arrayBuffer().catch(() => {});
            if (res.ok) dispatched += item.events.length;
            else summary.errors.push(`sched_dispatch(${item.key}): HTTP ${res.status}`);
          },
          onError: (error, item) => {
            summary.errors.push(`sched_dispatch(${item.key}): ${error instanceof Error ? error.message : String(error)}`);
          },
        });
        return dispatched;
      }

      for (const item of items) {
        try {
          if (item.alreadyInInbox) {
            // Settled by what the dispatcher answers (a `retry` lets the row go), not marked done whatever it said.
            if (node.inbox) {
              await node.inbox.runClaimed(item.key, item.events);
            } else {
              for (let idx = 0; idx < item.events.length; idx++) {
                const ev = item.events[idx]!;
                await node.dispatchEvent(ev, item.events.length === 1 ? item.key : `${item.key}:${idx}`);
              }
            }
            dispatched += item.events.length;
          } else if (node.inbox) {
            await node.inbox.accept(item.key, item.events);
            dispatched += item.events.length;
          } else {
            for (let idx = 0; idx < item.events.length; idx++) {
              await node.dispatchEvent(item.events[idx]!, item.key);
            }
            dispatched += item.events.length;
          }
        } catch (error) {
          summary.errors.push(`sched_dispatch(${item.key}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return dispatched;
    };

    if (!env.JOBS_QUEUE && node.schedules) {
      try {
        const schedStart = Date.now();
        if (env.DISPATCH_SERVICE) {
          const maxItems = 750;
          const batchSize = 50;
          const pending: ScheduleDispatchItem[] = [];
          let totalClaimed = 0;
          let emptyCalls = 0;
          let exhausted = false;
          let claimInflight: Promise<void> | null = null;

          const refill = async (): Promise<void> => {
            if (exhausted || totalClaimed >= maxItems || Date.now() - schedStart > 35_000) {
              exhausted = true;
              return;
            }
            if (!claimInflight) {
              claimInflight = (async () => {
                try {
                  const claimed = await node.schedules!.claimDue(batchSize);
                  if (claimed.length === 0) {
                    emptyCalls++;
                    if (emptyCalls >= 2) exhausted = true;
                    return;
                  }
                  emptyCalls = 0;
                  totalClaimed += claimed.length;
                  for (const event of claimed) pending.push(toScheduleJob(event));
                } finally {
                  claimInflight = null;
                }
              })();
            }
            await claimInflight;
          };

          await refill();
          await runPool<ScheduleDispatchItem>({
            concurrency: 16,
            next: async () => {
              if (Date.now() - schedStart >= 45_000) return null;
              if (pending.length === 0) {
                if (exhausted) return null;
                await refill();
                if (pending.length === 0) return null;
              }
              return pending.shift() ?? null;
            },
            worker: async (item) => {
              const res = await env.DISPATCH_SERVICE!.fetch("https://internal/_internal/schedule/dispatch", {
                method: "POST",
                headers,
                body: JSON.stringify(item),
              });
              await res.arrayBuffer().catch(() => {});
              if (res.ok) summary.schedulesTriggered += item.events.length;
              else summary.errors.push(`sched_dispatch(${item.key}): HTTP ${res.status}`);
            },
            onError: (error, item) => {
              summary.errors.push(`sched_dispatch(${item.key}): ${error instanceof Error ? error.message : String(error)}`);
            },
          });
        } else {
          const claimed = await node.schedules.claimDue(50);
          if (claimed.length > 0) {
            summary.schedulesTriggered += await dispatchScheduledBatch(claimed.map(toScheduleJob));
          }
        }
      } catch (error) {
        summary.errors.push(`schedules: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // 4. Sweep pending `event_inbox` rows (`feed:*` or retries) into `JOBS_QUEUE` (packed) or Service Binding fallback,
    //    in a bounded wave (up to INBOX_SWEEP_MAX_BATCHES batches / INBOX_SWEEP_BUDGET_MS) so brief blips drain quickly
    //    without starving healthy bots behind a noisy one.
    if (node.db && (env.JOBS_QUEUE || env.DISPATCH_SERVICE)) {
      try {
        const sweepStarted = Date.now();
        let totalSwept = 0;
        const botCounts = new Map<string, number>();
        for (let wave = 0; wave < INBOX_SWEEP_MAX_BATCHES; wave++) {
          if (wave > 0 && Date.now() - sweepStarted >= INBOX_SWEEP_BUDGET_MS) break;
          const rows = await claimInboxSweep(node.db, node.sessionId, { botCounts });
          for (const r of rows) {
            const first = Array.isArray(r.events) ? r.events[0] : undefined;
            const bot = first && typeof first.bot === "string" ? first.bot : r.key;
            botCounts.set(bot, (botCounts.get(bot) ?? 0) + 1);
          }
          const valid: ScheduleDispatchItem[] = rows
            .filter((r) => Array.isArray(r.events) && r.events.length > 0)
            .map((r) => ({ key: r.key, events: r.events, alreadyInInbox: true }));
          if (valid.length > 0) {
            if (env.JOBS_QUEUE) {
              await sendQueueBatches(env.JOBS_QUEUE, packScheduleQueueJobs(valid, 10));
              totalSwept += valid.reduce((acc, item) => acc + item.events.length, 0);
            } else {
              totalSwept += await dispatchScheduledBatch(valid);
            }
          }
          if (rows.length < INBOX_SWEEP_BATCH) break;
        }
        if (totalSwept > 0) summary.inboxSwept = totalSwept;
      } catch (error) {
        summary.errors.push(`inbox_sweep: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // 4b. Give up, loudly, on what the sweep will never retry again: rows pending past 14 minutes or 20 attempts. Until
    //     now they stayed pending for good (never swept, never pruned, never counted: 6,184 of them from the 11-26
    //     cutover on by 11-29). Closed as Node's Inbox closed a row it gave up on: `done_at` set, `dropped` the reason,
    //     the events kept for the day (data-handling.md; a webhook's body goes at once) so a row can still be redriven by
    //     hand; the watcher's inbox_dropped finding counts them, and one `inbox_abandoned` ops event a tick says how many,
    //     of what. Up to INBOX_ABANDON_BATCH a tick. The slash commands and buttons in a row given up within 15 minutes
    //     (their token's life) are answered as failed (Dispatcher.giveUp), as Node's Inbox did.
    if (node.db && (env.JOBS_QUEUE || env.DISPATCH_SERVICE)) {
      try {
        const rows = await abandonInboxRows(node.db);
        if (rows.length > 0) {
          summary.inboxAbandoned = rows.length;
          const byKind: Record<string, number> = {};
          for (const row of rows) for (const kind of row.kinds) byKind[kind] = (byKind[kind] ?? 0) + 1;
          const sample = rows.slice(0, 20).map((row) => ({ key: row.key, bots: row.bots, attempts: row.attempts, ageMin: Math.round((now.getTime() - new Date(row.created_at).getTime()) / 60_000) }));
          await opsEvent(node.db, "inbox_abandoned", null, { count: rows.length, byKind, sample }, "cf-worker");
          const giveUp = options?.onGiveUp ?? node.dispatcher?.giveUp.bind(node.dispatcher);
          let told = 0;
          if (giveUp) {
            for (const row of rows) {
              for (const event of row.waiting ?? []) {
                await giveUp(event).catch(() => {});
                told++;
              }
            }
          }
          console.warn(JSON.stringify({ type: "cf_worker_inbox_abandoned", count: rows.length, byKind, sample: sample.slice(0, 5), told }));
        }
      } catch (error) {
        summary.errors.push(`inbox_abandon: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // 5. Hourly retention prunes, the Node process's list (src/app/node.ts `prune`): each logged when it fails, none
    // fatal to the tick. Which bot sent each message is kept 30 days (replies to older messages no longer route by it);
    // done inbox keys and webhook budgets a day; claimed gateway events a day; authorizations unused 30 days or given to
    // an app the bot left; Activity sessions, launches and instances past their time; previews' files past their week.
    if (node.db && now.getUTCMinutes() === 0) {
      const db = node.db;
      const prune = async (name: string, run: () => Promise<unknown>) => {
        try {
          const gone = await run();
          if (typeof gone === "number" ? gone > 0 : gone && typeof gone === "object" && Object.values(gone).some((n) => typeof n === "number" && n > 0)) {
            console.log(JSON.stringify({ type: "cf_worker_pruned", name, gone }));
          }
        } catch (error) {
          summary.errors.push(`prune_${name}: ${error instanceof Error ? error.message : String(error)}`);
          console.error(JSON.stringify({ type: "cf_worker_prune_failed", name, error: error instanceof Error ? error.message : String(error) }));
        }
      };
      // Every one batched (deleteBatched: PRUNE_BATCH rows a statement, PRUNE_BUDGET_MS a prune), so the first run after
      // a backlog neither times out the invocation nor holds long locks; the rest goes next hour.
      await prune("event_inbox", () => deleteBatched(db, "event_inbox", "s.done_at < now() - interval '23 hours'"));
      await prune("webhook_budgets", () => deleteBatched(db, "webhook_budgets", "s.day < current_date - 1"));
      await prune("ai_call_minutes", () => deleteBatched(db, "ai_call_minutes", "s.minute < now() - interval '2 days'"));
      await prune("discord_sent", () => node.directory?.pruneSent(SENT_RETENTION_MS, PRUNE_BATCH) ?? Promise.resolve(0));
      await prune("gateway_events", () => new PgGatewayState(db).prune(24 * 3600_000));
      await prune("authorizations", () => node.authorizations?.sweep() ?? Promise.resolve(0));
      await prune("activities", () => sweepActivities(db));
      await prune("preview_files", () => node.previewFiles?.sweep() ?? Promise.resolve(0));
      await prune("transfer_limits", () => pruneTransferLimits(db));
      await prune("bot_agent_turns", () =>
        deleteBatched(db, "bot_agent_turns", "s.state = 'delivered' and s.delivered_at < now() - interval '7 days'"),
      );
      await prune("voice_recordings", async () => {
        const voiceSweeper = node.voice as { sweepRecordings?: () => Promise<number | void> } | undefined;
        if (voiceSweeper?.sweepRecordings) {
          const swept = await voiceSweeper.sweepRecordings();
          return typeof swept === "number" ? swept : 0;
        }
        return pruneExpiredVoiceRecordings(db, node.blobsStore);
      });
      if (!env.JOBS_QUEUE && node.agents) {
        await prune("idle_agents", () => node.agents!.sweepIdle(30));
      }
    }

    await skillsSync;
    return summary;
  } finally {
    // Scheduled handlers have no waiting HTTP client; drain inside the handler's own budget instead of the 30s waitUntil cutoff.
    await scope.close();
  }
  });
}

export interface QueueBatchSummary {
  queue: string;
  total: number;
  acked: number;
  retried: number;
  errors: string[];
}

/**
 * Cloudflare Queues consumer for `camel-bots-jobs`:
 * Processes messages sequentially within one Worker isolate (Cloudflare scales across isolates up to
 * `max_concurrency: 16`), eliminating OOM pile-ups while providing automatic exponential retry + DLQ.
 * Supports packed `schedule_batch` (10 schedules/msg = 10x lower queue cost), 10-second `schedule_claim`
 * ticks, `agent_turn` / `turns_sweep` streaming & delivery, `feeds_tick`, `managers_sweep`, and `erlc_tick`.
 */
export async function handleWorkerQueue(
  batch: QueueMessageBatchLike<WorkerQueueJob>,
  env: WorkerEnv,
  ctx?: WorkerExecutionContextLike,
  options?: WorkerNodeOptions,
): Promise<QueueBatchSummary> {
  return workerEnvStorage.run(env, async () => {
    const needsFullNode = batch.messages.some(
      (m) =>
        m.body?.kind === "managers_sweep" ||
        m.body?.kind === "manager_step" ||
        m.body?.kind === "help_deliver" ||
        m.body?.kind === "builder_dm_message" ||
        m.body?.kind === "builder_dm_tick" ||
        m.body?.kind === "turns_sweep" ||
        m.body?.kind === "agent_turn" ||
        // The ops tick's self-healing round needs the builder; the servers' refresh, the ops assembly.
        m.body?.kind === "ops_tick" ||
        // A preview alarm runs the bot's draft in its test channel: the builder's preview machinery.
        m.body?.kind === "preview_alarms" ||
        m.body?.kind === "ops_servers_refresh" ||
        m.body?.kind === "template_updates_sweep" ||
        m.body?.kind === "owner_notices_tick" ||
        m.body?.kind === "money_tick",
    );
    if (needsFullNode && env.BLOBS && !hasBundledTemplates()) {
      await ensureTemplatesLoaded(env.BLOBS);
    }
    const scope = new RequestScope(`queue:${batch.queue}`);
    const node = createWorkerNode(env, {
      ...options,
      background: (work, label) => scope.fork(work, label),
      ...(options?.mode ? {} : { mode: needsFullNode ? "full" : "dispatch" }),
    });
    scope.defer(() => node.close());
    scope.defer(() => node.flushCounters?.());
    // LIFO: finish credit settlements, referral qualifications, and DM/test-server work before node.close() ends the pool.
    scope.defer(() => node.credits?.settled());
    scope.defer(() => node.madeWithOff?.settled());
    scope.defer(() => node.referralsSettled?.());
    scope.defer(() => node.dms?.settled());
    scope.defer(() => node.dmChat?.settled());
    scope.defer(() => node.asks?.settled());
    scope.defer(() => node.testServers?.settled());

    const summary: QueueBatchSummary = {
      queue: batch.queue,
      total: batch.messages.length,
      acked: 0,
      retried: 0,
      errors: [],
    };

    const runScheduleItem = async (item: ScheduleDispatchItem, attempts: number): Promise<void> => {
      if (item.alreadyInInbox || attempts > 1) {
        let alreadyDone = false;
        if (node.db && !item.alreadyInInbox && attempts > 1) {
          const check = await node.db
            .query<{ done_at: Date | string | null }>("select done_at from event_inbox where key = $1", [item.key])
            .catch(() => ({ rows: [] }));
          alreadyDone = Boolean(check.rows[0]?.done_at);
        }
        if (alreadyDone) return;
        // Settled by what the dispatcher answers (a `retry` lets the row go), not marked done whatever it said. A
        // redelivery takes the row from a holder that looks live: the consumer it went to first was killed.
        if (node.inbox) {
          await node.inbox.runClaimed(item.key, item.events, { takeOver: attempts > 1 });
          return;
        }
        for (let idx = 0; idx < item.events.length; idx++) {
          const ev = item.events[idx]!;
          const deliveryKey =
            ("delivery" in ev && typeof ev.delivery === "string" ? ev.delivery : undefined) ??
            (item.events.length === 1 ? item.key : `${item.key}:${idx}`);
          await node.dispatchEvent(ev, deliveryKey);
        }
      } else if (node.inbox) {
        await node.inbox.accept(item.key, item.events);
      } else {
        for (let idx = 0; idx < item.events.length; idx++) {
          const ev = item.events[idx]!;
          const deliveryKey =
            ("delivery" in ev && typeof ev.delivery === "string" ? ev.delivery : undefined) ??
            (item.events.length === 1 ? item.key : `${item.key}:${idx}`);
          await node.dispatchEvent(ev, deliveryKey);
        }
      }
    };

    try {
      for (const message of batch.messages) {
        const job = message.body;
        try {
          if (!job || typeof job !== "object" || !("kind" in job)) {
            message.ack();
            summary.acked++;
            continue;
          }

          if (job.kind === "feeds_tick") {
            if (node.feeds) await node.feeds.tick();
          } else if (job.kind === "round") {
            await runRound(job, node);
          } else if (job.kind === "help_deliver") {
            if (node.help) await node.help.deliver();
          } else if (job.kind === "managers_sweep") {
            const slowQueue = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
            if (node.builder) {
              if (slowQueue) {
                const ids = await node.builder.managers.openBriefIds(job.limit ?? 60);
                if (ids.length > 0) {
                  await sendQueueBatches(
                    slowQueue,
                    ids.map((briefId) => ({ body: { kind: "manager_step" as const, briefId } })),
                  );
                }
              } else {
                await node.builder.managers.sweep(job.limit ?? 40, true);
              }
            }
          } else if (job.kind === "manager_step") {
            if (node.builder && job.briefId) {
              await node.builder.managers.step(job.briefId, 5);
            }
          } else if (job.kind === "erlc_tick") {
            if (node.erlcFeed) {
              if (job.sync) await node.erlcFeed.sync();
              await node.erlcFeed.tick();
            }
          } else if (job.kind === "ops_spend_refresh") {
            if (node.refreshOpsSpend) {
              await node.refreshOpsSpend();
            }
          } else if (job.kind === "ops_tick") {
            // Never retried: the tick itself never throws, and the next one is five minutes away.
            if (node.runOpsTick) await node.runOpsTick();
          } else if (job.kind === "ops_servers_refresh") {
            if (node.refreshOpsServers) await node.refreshOpsServers();
          } else if (job.kind === "template_updates_sweep") {
            if (node.runTemplateUpdatesSweep) await node.runTemplateUpdatesSweep();
          } else if (job.kind === "owner_notices_tick") {
            if (node.runOwnerNotices) await node.runOwnerNotices();
          } else if (job.kind === "money_tick") {
            // Never retried: the tick never throws, and the next one is five minutes away. Its minute is the cron's (`at`): which
            // jobs are due is decided by it, not by when the queue got to the message.
            if (node.runMoneyTick) await node.runMoneyTick(job.at ? new Date(job.at) : undefined);
          } else if (job.kind === "preview_alarms") {
            if (node.bots) {
              const bots = node.bots;
              const due = await bots.schedules.due();
              await Promise.all(due.map((alarm) =>
                bots.firePreviewAlarm(alarm).catch((error) =>
                  console.error(JSON.stringify({ type: "preview_alarm_failed", bot: alarm.bot, error: error instanceof Error ? error.message : String(error) })))));
              if (due.length) console.log(JSON.stringify({ type: "cf_worker_preview_alarms", fired: due.length }));
            }
          } else if (job.kind === "purchases_reconcile") {
            if (node.purchases) {
              await node.purchases.run();
              await node.purchases.settled();
            }
            await node.stripePurchases?.reconcileRecent();
          } else if (job.kind === "agents_sweep_idle") {
            if (node.agents) {
              const deleted = await node.agents.sweepIdle(30);
              if (deleted > 0) console.log(JSON.stringify({ type: "cf_worker_pruned", name: "idle_agents", gone: deleted }));
            }
          } else if (job.kind === "apps_check_due") {
            if (node.apps) {
              const checked = await node.apps.checkDue({ everyMs: 900_000, limit: 10 });
              if (checked > 0) console.log(JSON.stringify({ type: "cf_worker_apps_check_due", checked }));
            }
          } else if (job.kind === "app_repair_endpoint") {
            if (node.apps && isSnowflake(job.applicationId)) {
              await repairAppEndpoint(node, job.applicationId);
            }
          } else if (job.kind === "builder_dm_message") {
            const slowQueue = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
            // Once per Discord message: a gateway DO resumes up to 25 s back and replays
            // that DM, and a job that throws after the prompt went out is retried. Either would be a second turn, a
            // second answer and a second charge. Claimed first: at most once.
            const first = node.builderDm && job.message
              ? !node.db || (await new PgGatewayState(node.db).claim(`builder-dm:MESSAGE_CREATE:${job.message.id}`))
              : false;
            if (node.builderDm && job.message && first) {
              node.builderDm.start();
              await node.builderDm.receive(job.message, job.via);
              const { active } = await node.builderDm.drainFor(45_000);
              if (active > 0 && slowQueue) {
                await slowQueue.send({ kind: "builder_dm_tick" }, { delaySeconds: 2 }).catch(() => {});
              }
            }
          } else if (job.kind === "builder_dm_tick") {
            const slowQueue = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
            if (node.asks) {
              await node.inbox?.join().catch(() => {});
              await node.asks.sweep().catch((error) => {
                console.error(JSON.stringify({ type: "dm_asks_sweep_failed", error: error instanceof Error ? error.message : String(error) }));
              });
            }
            if (node.builderDm) {
              node.builderDm.start();
              await node.builderDm.tick();
              const { active } = await node.builderDm.drainFor(45_000);
              if (active > 0 && slowQueue) {
                await slowQueue.send({ kind: "builder_dm_tick" }, { delaySeconds: 2 });
              }
            }
          } else if (job.kind === "turns_sweep") {
            const slowQueue = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
            if (node.turns) {
              const swept = await node.turns.claimSweep(job.limit ?? 40);
              if (swept.running.length > 0 && slowQueue) {
                const leaseNode = node.turns.node;
                await sendQueueBatches(
                  slowQueue,
                  swept.running.map((turnId) => ({ body: { kind: "agent_turn" as const, turnId, leaseNode } })),
                );
              }
            }
          } else if (job.kind === "agent_turn") {
            const slowQueue = env.SLOW_QUEUE ?? env.JOBS_QUEUE;
            if (node.turns && job.turnId) {
              const outcome = await node.turns.runOne(job.turnId, 45_000, job.leaseNode);
              if (outcome === "reschedule" && slowQueue) {
                await slowQueue.send({ kind: "agent_turn", turnId: job.turnId, leaseNode: node.turns.node }, { delaySeconds: 2 });
              }
            }
          } else if (job.kind === "schedule_claim") {
            if (node.schedules && env.JOBS_QUEUE) {
              await claimScheduleWave(node.schedules, env.JOBS_QUEUE, { maxItems: 1500, budgetMs: 20_000, claimer: job.wake ? "cf-worker-wake" : `cf-worker-claim-${job.round ?? 0}` });
            }
          } else if (job.kind === "inbox_retry") {
            // A redelivery (the first went to a consumer that threw or was killed, maybe holding the row it took)
            // takes the row over ONLY if it has not already moved past `job.attempts + 1`, exhausted attempts, or expired;
            // a first delivery takes it only while unheld at the exact tries it was sent after.
            if (node.inbox && typeof job.key === "string") {
              const expectedAttempts = typeof job.attempts === "number" ? job.attempts : undefined;
              if (message.attempts > 1) {
                await node.inbox.runClaimed(job.key, [], {
                  takeOver: true,
                  ...(expectedAttempts !== undefined ? { expectedAttempts } : {}),
                });
              } else {
                await node.inbox.retry(job.key, expectedAttempts);
              }
            }
          } else if (job.kind === "schedule") {
            await runScheduleItem(job, message.attempts);
          } else if (job.kind === "schedule_batch") {
            // The pack's items run at once (SCHEDULE_BATCH_CONCURRENCY), so one slow bot never holds the others' ticks.
            const failedItems: ScheduleDispatchItem[] = [];
            const pending = [...job.items];
            await runPool<ScheduleDispatchItem>({
              concurrency: SCHEDULE_BATCH_CONCURRENCY,
              next: () => pending.shift() ?? null,
              worker: (item) => runScheduleItem(item, message.attempts),
              onError: (itemError, item) => {
                const msg = itemError instanceof Error ? itemError.message : String(itemError);
                summary.errors.push(`schedule_batch(${item.key}): ${msg}`);
                failedItems.push(item);
              },
            });
            if (failedItems.length > 0) {
              if (env.JOBS_QUEUE) {
                // Isolate failed items individually so the already-succeeded items in this batch never re-run. The item's
                // inbox row exists by now (`accept` wrote it before dispatching), so the retry must run it as one already
                // in the inbox: as a fresh accept it found the key taken, did nothing, and left the row pending until the
                // sweep's retries or, past 30 minutes, for good.
                await sendQueueBatches(
                  env.JOBS_QUEUE,
                  failedItems.map((item) => ({
                    body: { kind: "schedule" as const, key: item.key, events: item.events, alreadyInInbox: true },
                    delaySeconds: 15,
                  })),
                );
              } else {
                throw new Error(`${failedItems.length} schedule_batch item(s) failed`);
              }
            }
          }

          message.ack();
          summary.acked++;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          summary.errors.push(`${job?.kind ?? "unknown"}(${message.id}): ${msg}`);
          message.retry({ delaySeconds: Math.min(60, 15 * Math.max(1, message.attempts)) });
          summary.retried++;
        }
      }
      return summary;
    } finally {
      // Queue handlers have no waiting HTTP client; drain inside the handler's own budget instead of the 30s waitUntil cutoff.
      await scope.close();
    }
  });
}
