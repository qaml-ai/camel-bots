import { AppDmStops } from "../discord/dm-stops.ts";
import { choseForDm } from "../discord/camel-app-rules.ts";
import { publicServers, type PublicConsent } from "../discord/public-consent.ts";
import { strangerSql } from "../api/guild-access.ts";
import type { BotImageAssets } from "../api/image-assets.ts";
import type { PagePictures } from "../api/page-pictures.ts";
import { StorageTurns } from "./storage-turns.ts";
import { EventStores, MigrationError } from "./event-stores.ts";
import { BotConfig, previewConfigScope } from "./bot-config.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import type { PageEvent, BotEvent, BotHost, BotManifest, BotVersion, EventOutcome, RobloxHost, FetchOptions, FetchedMessage, SqlRow, SqlValue, VoiceRecording, VoiceAudioState } from "../types.ts";
import { DiscordBotHost, HostError, PAGE_BUSY, PAGE_LOOKUP_SHARE, addressedOnly, pageRetryAfterMs, commandPath, hearsMessages, isSnowflake, nameLine, snowflakeTime, type BotDirectory, type BreakerLimits, type DiscordApps, type DiscordRest, type DmChat, type DmCounter, type DmKind, type DiscordHostOptions, type Personas, type SendLimiter, type ThreadMap } from "../discord/index.ts";
import { PAGE_LIMITS } from "../shared/bot-ui.ts";
import { TIER_LIMITS, parseRolloutMode, tierCapacityEnforced, tierRank, type PlanTier, type TierRolloutMode } from "../shared/tiers.ts";
import { activeOwnerTier } from "./creator-sql.ts";
import { OPS_MCP_USERS } from "../ops/mcp.ts";
import { isFounder } from "./founders.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { AGENT_LIMITS, EVENT_FILES, EVENT_LIMITS, EventClock, loadScript, pageProblem, runEvent, type CodeExecutor, type WorkerdScopeOptions } from "../runtime/index.ts";
import { refusalWords } from "../runtime/run.ts";
import { svgPictureHost } from "../runtime/svg-pictures.ts";
import { TurnExpired, storeGroup, type BotDatabaseLike, type BotStoreLike, type PageCallRecord } from "../storage/index.ts";
import { decisionLines, type Ai } from "./ai.ts";
import { joinOptions, personAsked, recordOptions, RECORDING, type VoiceJoinOptions } from "./voice-options.ts";
import type { BotAgents, StreamHost } from "./agents.ts";
import type { BotSecrets } from "./bot-secrets.ts";
import type { Outbound } from "./outbound.ts";
import type { Roblox } from "./roblox.ts";
import type { Erlc } from "./erlc.ts";
import { robloxHost } from "./roblox-host.ts";
import type { RobloxLinks } from "./roblox-links.ts";
import { PREVIEW_ROLES, RecordingDiscordHost, copyNames, previewMessages, type PreviewAction } from "./preview.ts";
import type { CopySource, ServerCopies, ServerCopy } from "./server-copy.ts";
import type { TestServerCounter, TestServerKind } from "./test-server-counts.ts";
import { botPermissions, grantUrl } from "../discord/install.ts";
import { PreviewServer } from "./preview-server.ts";
import { ServerCommands } from "../discord/server-commands.ts";
import { PreviewServerCommands } from "./preview-server-commands.ts";
import { previewLayout, previewSent } from "./preview-runs.ts";
import { PREVIEW_CHANNELS, PREVIEW_GUILD, PREVIEW_PEOPLE, PREVIEW_VOICE } from "../api/bots.ts";
import { PreviewSchedules } from "./preview-schedules.ts";
import type { PreviewFiles } from "./preview-files.ts";
import { Feeds } from "./feeds.ts";
import type { Schedules } from "./schedules.ts";
import { previewTwitchHost, type Twitch } from "./twitch.ts";
import { readsOthersServer, type Versions, type VersionMetadata } from "./versions.ts";
import { SUCCESS_SAMPLE_PER_DAY, capturePayload } from "../ops/heal.ts";
import { INBOX_LIMITS } from "./inbox.ts";
import { BotOrder, type Place } from "./bot-order.ts";
import type { Webhooks } from "./webhooks.ts";
import { Games } from "../games/status.ts";
import type { AnalyticsSink } from "../analytics/index.ts";

/** The rewards signal includes messages addressed by name or prefix. */
export function eventChosen(event: BotEvent): boolean | null {
  if (!event.user || !("bot" in event.user) || typeof event.user.bot !== "boolean") return null;
  if (event.user.bot) return false;
  if (event.kind === "command" || event.kind === "interaction") return true;
  return event.kind === "message" && event.message.mentionsBot && !event.message.fromBot;
}
/** Logs kept per bot: older ones are deleted as new ones come. */
export const LOGS_PER_BOT = 1_000;
/**
 * A bot's logs are trimmed back to LOGS_PER_BOT once it has written this many more lines here (and on its first event
 * after this node starts), not on every event: a trim reads the bot's newest LOGS_PER_BOT index entries, so on every
 * event it was most of what an event cost Postgres. A bot keeps at most this many lines over, until its next trim.
 */
export const LOGS_TRIM_EVERY = 100;
/** The header carrying the cluster's shared secret on internal requests. */
export const INTERNAL_SECRET_HEADER = "x-camel-internal";
/** An event that waited longer than this for its bot's turn (its events before it, its database) is logged, once a minute per bot at most. */
export const TURN_WAIT_LOG_MS = 10_000;
/** More than this many waiting events: shed new gateway background work. */
export const BACKLOG_CAP = 200;
/**
 * More than this many interactive events waiting (commands, clicks, messages addressed to the bot): shed new addressed
 * messages too, against a flood of mentions. Commands and clicks are never shed.
 */
export const ADDRESSED_CAP = 50;
/** This many waiting events or more: a bot is backlogged, and its background events' Discord calls don't wait long. */
export const BACKLOGGED = 10;
/**
 * The longest a background event's Discord call waits on a rate limit while its bot is BACKLOGGED: past it the call
 * fails at once, rather than hold the bot's turn, and every event behind it, up to the REST client's 30 s. A message
 * delete's short wait still goes through. Before, aegis (2026-10-26) held each turn on channel deletes until its
 * handler's 30 s ran out, and shed 628 events in five minutes.
 */
export const BACKLOGGED_RATE_WAIT_MS = 2_000;
/** The part of a bot's action window a page's lookups may fill (host.ts, where the host's own page lookups use it too). */
export { PAGE_LOOKUP_SHARE };

/**
 * Which lane of its bot's turn queue an event waits in (BotDatabase.beginEvent): a person waiting on the bot
 * (a command, a click, a message addressed to it: its mention, name or prefix, a reply to it, a DM) passes background
 * work; an agent turn's or a tool's keeps its place.
 */
export function eventLane(event: BotEvent): "interactive" | "background" | "barrier" {
  // A page's read waits like a person's click; its methods keep their place, as an agent's tools do.
  if (event.kind === "page") return event.op === "data" ? "interactive" : "barrier";
  if (event.kind === "agent" || event.kind === "tool") return "barrier";
  return event.kind === "command" || event.kind === "interaction" || event.kind === "authorized" || ("interaction" in event && !!event.interaction)
    || (event.kind === "message" && event.message?.mentionsBot === true)
    ? "interactive" : "background";
}

const SHED_KINDS: readonly string[] = ["message", "reaction", "member", "audit", "messageEdited", "messageDeleted"];

/**
 * Whether a new gateway event is shed, given the bot's own waiting events (`waiting`: `ownBacklog`) and how many of them
 * are interactive (`interactive`): background work past BACKLOG_CAP; a message addressed to the bot only past
 * ADDRESSED_CAP of its own lane, never for background work queued ahead of it. Page calls waiting aren't counted: a
 * burst of page reads never makes the bot drop its own events.
 */
export function shedAtBacklog(event: BotEvent, waiting: number, interactive = 0): boolean {
  if (!SHED_KINDS.includes(event.kind)) return false;
  const lane = eventLane(event);
  if (lane === "background") return waiting > BACKLOG_CAP;
  return lane === "interactive" && event.kind === "message" && !("interaction" in event && event.interaction) && interactive > ADDRESSED_CAP;
}

/**
 * How long a moderation action past its rate may wait now, given the bot's own waiting events (`waiting`: `ownBacklog`)
 * and how many of them are background work (ms). It holds its bot's turn, in any lane: so none while a person or an
 * agent waits behind it, and not long while its bot is backlogged. It fails, saying so, and the bot can try again.
 */
export function moderationWaitAllowed(waiting: number, background: number): number {
  return waiting > background ? 0 : waiting >= BACKLOGGED ? BACKLOGGED_RATE_WAIT_MS : Infinity;
}

/**
 * The bot's own events waiting for its turn: its backlog less the page calls waiting (StorageTurns and BotDatabase
 * `pages`). Only these decide its shedding (`shedAtBacklog`), BACKLOGGED and its moderation waits, so page calls, however
 * many wait, never drop its events or cut their waits short. Page calls are bounded by their own limits instead
 * (PageGuard, PAGE_LIMITS.queuedPerBot, their deadline).
 */
export function ownBacklog(turns: { backlog: number; pages: number }): number {
  return Math.max(0, turns.backlog - turns.pages);
}

/**
 * Whether a page call's failure is its share's own refusal, left uncaught: its host refused one of its actions for the
 * share (`pastShare`), and the handler's error is those words (PAGE_BUSY, as the sandbox names an error: "Error: …").
 * A handler that caught the refusal and then failed for its own bug is that bug, recorded as any other.
 */
export function pageBusy(outcome: EventOutcome, pastShare: boolean): boolean {
  return pastShare && !outcome.ok && outcome.reason === "code" && !outcome.platform && outcome.error?.split("\n", 1)[0] === `Error: ${PAGE_BUSY}`;
}

export interface RouteCheckResult {
  paused: boolean;
  shared_app: boolean;
  app_status: string | null;
  public_blocked: boolean;
}

export interface VoiceLeaveOptions {
  hold?: boolean;
  /** A tool's own agent may need its result before camelRun can finish ending the session. */
  background?: DispatcherOptions["background"];
}

export interface DispatcherOptions {
  tierCapacity?: TierRolloutMode;
  team?: readonly string[];
  resolvePlanTier?: (owner: string, now?: Date) => Promise<PlanTier>;
  /** Optional plain-data `(bot -> { owner, tier, at })` cache shared across requests in a Worker isolate (60s TTL). */
  botTierCache?: Map<string, BotTierCacheEntry>;
  /** Optional plain-data short-TTL (15s) cache for `Dispatcher.route()` pause/app_status/public_blocked check. */
  routeCheckCache?: Map<string, { value: RouteCheckResult; expiresAt: number }>;
  /** TTL for `routeCheckCache` entries (default: 15,000 ms). */
  routeCheckTtlMs?: number;
  /** Optional plain-data UTC-day cache tracking bots that already hit `SUCCESS_SAMPLE_PER_DAY` payload samples. */
  payloadSampledDay?: Map<string, { day: string; count: number }>;
  /**
   * When true (with `background` set), defer `Dispatcher.record()` onto `background` (`ctx.waitUntil` / RequestScope)
   * so Discord gateway callers don't wait on PG `INSERT INTO bot_events` while still draining before `db.end()`.
   */
  backgroundRecord?: boolean;
  /**
   * When true (stateless Cloudflare Workers where `route()` and `runUncapped()` execute back-to-back in the same
   * invocation with no cross-node forward), reuse the `releasedMetadata(bot)` read from `route()` inside `runUncapped()`.
   */
  reuseRoutedMetadata?: boolean;
  publicUrl?: string;
  copies?: ServerCopies;
  /** The bot's saved pictures for ctx.images.renderSvg. */
  imageAssets?: Pick<BotImageAssets, "read" | "names" | "sizes">;
  /**
   * A bot's Discord and fetch caps across the processes serving it: `sync` joins what they took to this process's
   * windows before the bot's event runs, and publishes this process's after it (cloudflare-worker/src/bot-limits-do.ts).
   * Never throws. Without it the caps count this process's actions alone, as one node's did.
   */
  limits?: { sync(bot: string, phase?: "before" | "after"): Promise<void> };
  /** Keep post-event sync alive without delaying the response; absent on the long-lived Node process. */
  background?: (work: Promise<unknown>, label?: string) => void;
  node: string;
  db: pg.Pool;
  store: BotStoreLike;
  versions: Versions;
  schedules: Schedules;
  webhooks?: Webhooks;
  /** ctx.feeds (src/app/feeds.ts); its own on the options' database without. */
  feeds?: Feeds;
  outbound: Outbound;
  /** ctx.roblox (src/app/roblox-host.ts): the node's Roblox client, the links people made, and the link page's site. */
  roblox?: { client: Roblox; links: RobloxLinks; publicUrl: string; erlc?: Erlc };
  ai: Ai;
  /** Bots' secrets (ctx.secrets); without them (no vault), ctx.secrets is empty. */
  secrets?: BotSecrets;
  /** The bots' camelRun agents (ctx.agent); without them, `ctx.agent` says agents are not set up here. */
  agents?: BotAgents;
  /** `apps`: bring-your-own apps, whose bots act with their own app's token and webhooks. */
  /**
   * `createLimiter`: the node's cap on the threads and channels each bot makes; `moderationLimiter`, on its moderation
   * and role actions; `deleteLimiter` and `dmLimiter`, on its deletes of anyone's messages and its DMs; `breaker`: the
   * moderation breaker's limits (src/discord/breaker.ts).
   */
  discord: {
    pictures?: Pick<PagePictures, "read" | "sizes">;
    rest: DiscordRest; applicationId: string; directory: BotDirectory; limiter: SendLimiter; createLimiter?: SendLimiter; moderationLimiter?: SendLimiter; deleteLimiter?: SendLimiter; dmLimiter?: SendLimiter;
    /** `joinLimiter`: its people added to servers; `authorizations`: people's authorizations of own apps (both own apps' only). */
    joinLimiter?: SendLimiter; authorizations?: DiscordHostOptions["authorizations"];
    /** `pingLimiter`: its @everyone and @here pings, per channel. */
    pingLimiter?: SendLimiter;
    /** Members' presences (getPresence; src/app/presence.ts), and whether the shared app reads them (SHARED_PRESENCE). */
    presence?: DiscordHostOptions["presence"]; sharedPresence?: boolean;
    breaker?: BreakerLimits; threads?: ThreadMap; apps?: DiscordApps;
    /** Webhook personas for shared-app bots in servers with other camel bots (src/discord/personas.ts). */
    personas?: Personas;
    /** Takes a bot out of a server (ctx.discord.leaveServer; src/discord/admin.ts leaveGuild). */
    leave?: DiscordHostOptions["leave"];
  };
  internalSecret: string;
  /**
   * Where DMs with the shared app are counted (src/discord/dm-counts.ts): what became of those that went to its bots
   * (skipped, not run, heard, failed), and its bots' messages there (the event's Discord host counts those).
   */
  dms?: DmCounter;
  /** Test channels' counts (src/app/test-server-counts.ts): each test run, and what a run on a copy caught. Absent, nothing is counted. */
  testServers?: TestServerCounter;
  /** People's DMs with the shared app (src/discord/dm-chat.ts): its bots' buttons there, and their name line's "can't read replies". */
  dmChat?: DmChat;
  /** Optional ClickHouse dual-write sink (Phase 1A analytics). */
  analytics?: AnalyticsSink;
  pool?: CodeExecutor;
  /** Where previews' files are kept, to show in the test channel; without it, only their names are. */
  previewFiles?: PreviewFiles;
  /** Twitch for bots (src/app/twitch.ts); without it, ctx.twitch says it isn't set up. */
  twitch?: Twitch;
  /** Bots listening in voice channels (VOICE=on; src/app/voice.ts); without it, ctx.voice says it isn't available. */
  voice?: {
    join(bot: string, channel: string, options: { speak?: boolean; options?: VoiceJoinOptions; wakeWords?: string[]; unasked?: boolean; records?: boolean }): Promise<{ channel: string; guild: string }>;
    channelOf(bot: string, guild: string, user: string): Promise<string | null>;
    leave(bot: string, guild: string | null, options?: VoiceLeaveOptions): Promise<{ left: boolean }>;
    list(bot: string): Promise<Array<{ guild: string; channel: string; speaks: boolean; since: number }>>;
    stop(bot: string, guild: string | null): Promise<{ stopped: boolean }>;
    recordStart(bot: string, guild: string | null, options: unknown): Promise<{ id: string; guild: string; channel: string; tracks: "mixed" | "speakers"; maxMinutes: number }>;
    recordStop(bot: string, guild: string | null): Promise<VoiceRecording>;
    recording(bot: string, id: string): Promise<VoiceRecording>;
    deleteRecording(bot: string, id: string): Promise<{ deleted: boolean }>;
    recordingFile(bot: string, id: string, name: string, maxBytes: number): Promise<Uint8Array>;
    say(bot: string, guild: string | null, text: string, options?: { interrupt?: boolean }): Promise<{ queued: number }>;
    prompt(bot: string, guild: string | null, instructions: string, options?: { interrupt?: boolean }): Promise<{ queued: number }>;
    play(bot: string, guild: string | null, source: { url: string } | { bytes: Uint8Array }, options?: { title?: string; next?: boolean; volume?: number }): Promise<{ track: string; position: number }>;
    audio(bot: string, guild: string | null, control?: { action?: "pause" | "resume" | "skip" | "stop"; volume?: number }): Promise<VoiceAudioState>;
  };
}

/** ctx.voice.join's options as a preview's note says them ("" with none). */
function previewVoiceOptions(options: VoiceJoinOptions, talks: boolean): string {
  return [
    talks && options.voice ? `voice ${typeof options.voice === "string" ? options.voice : `${options.voice.provider ?? "openai"}/${options.voice.name ?? options.voice.id}`}` : "", talks && options.style ? `style: ${options.style.slice(0, 80)}` : "",
    talks && options.bargeIn === false ? "talks on when interrupted" : "", options.pauseMs ? `a ${options.pauseMs} ms pause ends what someone says` : "",
    options.language ? `language ${options.language}` : "", options.vocabulary?.length ? `expects ${options.vocabulary.slice(0, 5).join(", ")}` : "",
    options.only?.length ? `hears only ${options.only.length} member${options.only.length === 1 ? "" : "s"} or roles` : "",
    options.ignore?.length ? `ignores ${options.ignore.length} member${options.ignore.length === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(", ");
}

const LISTEN_NEEDED = "ctx.voice needs `listen: true` in the manifest";
const RECORD_NEEDED = "ctx.voice.record needs `recordVoice: true` in the manifest (with `listen: true`)";
/** A preview's recording: it records nothing, and answers one second of silence as its file. */
const PREVIEW_RECORDING = "vr_000000000000000000000000";
const PREVIEW_RECORDING_FILE = Buffer.from("T2dnUwACAAAAAAAAAAA7B+W4AAAAAPFOz3ABE09wdXNIZWFkAQEAAIC7AAAAAABPZ2dTAAAAAAAAAAAAADsH5bgBAAAAvrU1mQEeT3B1c1RhZ3MOAAAAY2FtZWxSdW4gdm9pY2UAAAAAT2dnUwAEgLsAAAAAAAA7B+W4AgAAAC6yip0yAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwP4//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//74//4=", "base64");
/** ctx.voice.join() without a channel, in an event without a person in a server (a schedule, a DM). */
const JOIN_WHO = "ctx.voice.join() without a channel joins the voice channel of the person who used the command, and this event has none: pass a voice channel's id";
/** ctx.voice.say, prompt and play without `speak`: they need a call it talks in. */
const SPEAK_NEEDED = "ctx.voice.say, prompt and play need `speak: true` in the manifest (a bot talks in the calls it joins)";
/** ctx.voice.play without `playAudio`. */
const PLAY_AUDIO_NEEDED = "ctx.voice.play needs `playAudio: true` in the manifest (with `speak: true`): its owner sees that it plays audio when publishing it";
/** ctx.voice.stop outside a call: as live (src/app/voice.ts). */
const NOT_IN_CALL = "The bot isn't in a voice channel there: ctx.voice.join first";
/** "Join me", but they aren't in voice: said to them by the bot's reply, usually. */
const NOT_IN_VOICE = "you're not in a voice channel in this server: join one first, or pick one";

/**
 * `retry`: it did not run for a reason that may pass (its owner could not be reached), not one that will stay.
 * `recorded`: the owner already logged this refusal.
 * `skipped`: nothing of the bot's would have run it (a message to a bot without a message handler): not a drop.
 */
export type Dispatched = { ran: false; reason: string; retry?: boolean; skipped?: true; recorded?: true } | { ran: true; node: string; outcome: EventOutcome };

/**
 * A draft's event run against the bot's preview database (`store`), never its live one. Its AI is paid from `owner`'s
 * camel-builder budget, not the bot's.
 */
export interface PreviewRequest {
  bot: string; owner?: string; store: string; script: string; manifest: BotManifest; event: BotEvent;
  /** The script's source map (bundleBot), so the run's error and logs name the bot's files: never given to its code. */
  sourceMap?: string;
  /** The copy already read for this event, also sent when another node runs it. */
  copied?: { source: CopySource; copy: ServerCopy | null };
  /** Additional targets for this event on the made-up server. */
  standIns?: Pick<ServerCopy, "roles" | "channels"> & { people: { id: string; name: string }[] };
  /** Which test data and code, and who ran it: what a turn its agent.send starts carries (src/app/agents.ts). */
  preview?: { generation: number; code: "saved" | "draft"; actor: "person" | "builder" };
}
/** A read of a preview's database: its columns, and rows of values (capped), `more` when there were more rows. */
export interface PreviewQueryResult { columns: string[]; rows: Array<Array<string | number | null>>; more?: number }
export const PREVIEW_QUERY_LIMITS = Object.freeze({ rows: 200, valueCharacters: 500 });

/**
 * A read of a store (previewQuery). `deadline` (ms since the epoch): read as background work, read-only, and given up
 * when its turn hasn't come by then; without it, it waits its turn as other callers do.
 */
export interface PreviewQueryRequest { store: string; sql: string; params?: SqlValue[]; deadline?: number }

/** A value as shown: text cut to its limit, a blob by its size, a bigint as text. */
function shownValue(value: SqlValue | undefined): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return `<blob, ${value.byteLength} bytes>`;
  if (typeof value === "string" && value.length > PREVIEW_QUERY_LIMITS.valueCharacters) return `${value.slice(0, PREVIEW_QUERY_LIMITS.valueCharacters)}…`;
  return value;
}

/** `costUsd`: what its AI cost. */
export interface PreviewResult { outcome: EventOutcome; actions: PreviewAction[]; costUsd: number }

/**
 * EventOutcome.reason for a commit that failed, from its StorageErrorCode: what the bot's writes ran into (a quota, a
 * statement's deadline, refused SQL, SQLite's own errors) is "code"; this node losing the bot, or anything else, "host".
 */
export function commitReason(error: unknown): "code" | "host" {
  const code = (error as { code?: unknown })?.code;
  if (code === "quota" || code === "timeout" || code === "refused") return "code";
  return typeof code === "string" && code.startsWith("ERR_SQLITE") ? "code" : "host";
}

/**
 * Whether a failed alarm fires again (Schedules.retry) rather than being deleted: it failed on the platform's side, not
 * in the bot's code. Reason "host" is the sandbox or host failing, or the event's writes not saved for a reason of
 * ours (`commitReason`); `platform` is a host call Postgres refused (EventOutcome.platform). Out of CPU, time or
 * memory, and the bot's own errors, are the bot's: running those again would fail again.
 */
/** Whether an enforced rollout also enforces the plan storage cap. Off until deleting data is shown to free room. */
export const ENFORCE_STORAGE_CAP = false;

/** The team's capacity exception for one bot, or for every bot ('*'): migrations/202612071800_bot_capacity_overrides.sql. */
export type BotCapacityOverride = "plus" | "pro" | "observe";
export interface BotTierCacheEntry {
  owner: string | null;
  tier: PlanTier;
  at: number;
  /** This bot's own override, and the one for every bot. */
  capacity?: BotCapacityOverride | null;
  allBots?: BotCapacityOverride | null;
}

/**
 * The caps and enforcement a bot gets from its owner's tier, the rollout mode and the team's overrides. An `observe`
 * override (the bot's, or '*' for every bot) never enforces; `plus` or `pro` raises the bot to that plan's caps, never
 * lowers them. Founders' bots are never enforced (src/app/founders.ts).
 */
export function botCapacity(entry: Pick<BotTierCacheEntry, "owner" | "tier" | "capacity" | "allBots">, mode: TierRolloutMode, team: readonly string[]): { tier: PlanTier; enforceCaps: boolean } {
  const raised = entry.capacity === "plus" || entry.capacity === "pro" ? entry.capacity : null;
  const tier = raised && tierRank(raised) > tierRank(entry.tier) ? raised : entry.tier;
  const observed = entry.capacity === "observe" || entry.allBots === "observe";
  return { tier, enforceCaps: !observed && !isFounder(entry.owner) && tierCapacityEnforced(mode, entry.owner, team) };
}

export function alarmRetried(outcome: EventOutcome): boolean {
  return !outcome.ok && (outcome.reason === "host" || outcome.platform === true);
}

/** A tool event's limits: its tool's `timeoutMs` (30 s by default) and `cpuMs`, within an event's maximums. */
export function toolLimits(manifest: BotManifest, name: string) {
  const tool = manifest.tools?.find(entry => entry.name === name);
  return { wallMs: tool?.timeoutMs ?? AGENT_LIMITS.toolTimeoutMs.default, ...(tool?.cpuMs ? { cpuMs: tool.cpuMs } : {}) };
}

/** When a page call gives up: PAGE_LIMITS.wallMs from when the server made it, its wait for the bot's turn included. */
const pageDeadline = (event: PageEvent) => event.at + PAGE_LIMITS.wallMs;

/** A page's data call: run read-only (LocalDatabase.begin) and rolled back, never committed. */
const pageRead = (event: BotEvent) => event.kind === "page" && event.op === "data";

/**
 * A page method's call id, claimed in the bot's database before the method runs (docs/design/pages.md §3, #677's
 * bot_ui_calls moved into the bot's SQLite as bot-ui.md asks), in the open event `database` began. A record already
 * there ends that event and answers: its known result or error, `call_reused` for other args, or `outcome_unknown`
 * when it started but no result was saved (still running, or its node died, or its commit's answer was lost): a retry
 * never runs it twice. Else "started" is committed in an event of its own, which survives whatever the method's event
 * does, and the method's event begins.
 */
export async function pageClaim(database: BotDatabaseLike, version: Pick<BotVersion, "manifest">, event: PageEvent): Promise<{ outcome: EventOutcome } | { claimed: PageCallRecord }> {
  const answer = (fields: Omit<EventOutcome, "wallMs" | "logs">): { outcome: EventOutcome } => ({ outcome: { ...fields, wallMs: 0, logs: [] } });
  // An undeclared or forbidden call, or one with args its input doesn't take, leaves nothing behind, and nobody gets a
  // stored result without the access its method asks.
  const checked = pageProblem(version, event);
  if ("problem" in checked) { database.abortEvent(); return answer({ ok: false, reason: "request", error: checked.problem }); }
  // A stored result is the caller's: the same id from another person, server or preview is another call's.
  const args = createHash("sha256").update(JSON.stringify([event.op, event.name, event.args, event.call.user.id, event.call.guild.id, event.call.preview])).digest("base64url");
  let known: PageCallRecord | null;
  try { known = await database.pageCall(event.call.id); }
  catch (error) { database.abortEvent(); throw error; }
  if (known) {
    database.abortEvent();
    if (known.args !== args) return answer({ ok: false, reason: "call_reused", error: "This call id was already used for another method or other args: use a new id for a new call" });
    if (known.state === "ok") return answer({ ok: true, result: JSON.parse(known.result ?? "null"), replayed: true });
    if (known.state === "done") return answer({ ok: true, result: null, replayed: true, reason: "result_not_kept", error: "This call finished, but its result was too big to keep for a retry: reload the page's data" });
    if (known.state === "failed") {
      // The bot's own no (call.refuse) is answered again in the same words, cleaned again; any other failure as before.
      const words = known.result?.startsWith(REFUSED) ? refusalWords(known.result.slice(REFUSED.length)) : null;
      if (words !== null) return answer({ ok: false, reason: "refused", error: words, replayed: true });
      // A call told the bot was busy is told so again.
      if (known.result?.startsWith(BUSY)) return answer({ ok: false, reason: "page_calls_queued", error: known.result.slice(BUSY.length), replayed: true });
      return answer({ ok: false, reason: "code", error: known.result ?? "The method failed", replayed: true });
    }
    return answer({ ok: false, reason: "outcome_unknown", error: "This call started but its result was not saved (it may still be running, or it was cut off): check the page's data before trying it again" });
  }
  const claimed: PageCallRecord = { id: event.call.id, args, state: "started", result: null };
  try { await database.commitEvent({ page: claimed }); }
  catch (error) {
    // Nothing ran. If the record landed after all, a retry finds it started: outcome_unknown, never a second run.
    return answer({ ok: false, reason: "host", error: `The call could not be recorded, so it did not run: ${(error as Error).message}` });
  }
  try { await database.beginEvent("barrier", { deadline: pageDeadline(event), page: true }); }
  catch (error) {
    if (!(error instanceof TurnExpired)) throw error;
    // The claim is durable, but the method never ran. Keep a definite failure for retries.
    const outcome: EventOutcome = {
      ok: false, reason: "page_call_expired", error: "The page call expired while waiting for the bot's turn; the method did not run", wallMs: 0, logs: [],
    };
    // We did not acquire a turn: abortEvent would abort the event ahead of us.
    await recordPageFailure(database, claimed, outcome);
    return { outcome };
  }
  return { claimed };
}

/**
 * How a kept failure says it was the bot's own no (call.refuse): this line, then the cleaned words, which hold no line
 * break. Any other failure's text is the bot's to shape, so one that begins like it is kept a space further in and a
 * retry can never read a crash as a refusal.
 */
const REFUSED = "refused\n";
/** As REFUSED, for a call told the bot was busy (`pageBusy`): a retry with its id is told so again, not a failure. */
const BUSY = "page_calls_queued\n";
const keptFailure = (outcome: EventOutcome) => {
  const text = outcome.error ?? "The method failed";
  const marker = outcome.reason === "refused" && outcome.error ? REFUSED : outcome.reason === "page_calls_queued" ? BUSY : "";
  return (marker ? marker + text : text.startsWith(REFUSED) || text.startsWith(BUSY) ? ` ${text}` : text).slice(0, 2000);
};

/** Record a failure in its own turn; the caller must not hold an open event. */
async function recordPageFailure(database: BotDatabaseLike, claimed: PageCallRecord, outcome: EventOutcome): Promise<void> {
  try {
    await database.beginEvent("barrier", { page: true });
    await database.commitEvent({ page: { ...claimed, state: "failed", result: keptFailure(outcome) } });
  } catch (error) { console.error(JSON.stringify({ type: "page_call_record_failed", bot: database.bot, error: (error as Error).message })); }
}

/**
 * End a page method's event: its writes and its result commit together; a failed method's writes are rolled back and
 * its error recorded by itself. A commit whose answer was lost records nothing more: its call stays "started" (or is
 * "ok" when it landed), so a retry gets outcome_unknown or the result, never "failed" for writes that were kept.
 */
export async function pageFinish(database: BotDatabaseLike, claimed: PageCallRecord, outcome: EventOutcome, worked: boolean): Promise<{ outcome: EventOutcome; worked: boolean }> {
  if (outcome.ok) {
    try {
      // A retry gets the result back only when it is small (PAGE_LIMITS.keptResultBytes); a bigger one, its hash.
      const json = JSON.stringify(outcome.result ?? null);
      const kept: PageCallRecord = Buffer.byteLength(json) <= PAGE_LIMITS.keptResultBytes ? { ...claimed, state: "ok", result: json }
        : { ...claimed, state: "done", result: createHash("sha256").update(json).digest("base64url") };
      const { wrote } = await database.commitEvent({ page: kept });
      if (outcome.databaseSizeBytes !== undefined) database.recordSize?.(outcome.databaseSizeBytes);
      return { outcome, worked: worked || wrote || outcome.sqlWrote === true };
    } catch (error) {
      return { outcome: { ...outcome, ok: false, reason: "outcome_unknown", error: `The method's writes may not have been saved: ${(error as Error).message}` }, worked };
    }
  }
  database.abortEvent();
  await recordPageFailure(database, claimed, outcome);
  return { outcome, worked };
}

export function sameSecret(given: string | null, secret: string) {
  const a = Buffer.from(given ?? ""), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

const OTHERS_SERVER_COLUMNS = `exists (select 1 from bot_public_servers s where s.bot = $1 and s.guild = $2) as added, ${strangerSql("$1", "$2")}`;

/**
 * Runs each event on the node that owns its bot: this one (opening the bot's database, which acquires it when nobody
 * live holds it) or the owner, over internal HTTP. On the owner: begin the database's event, run the handler with a
 * BotHost made of the Discord edge's host, the database, the outbound policy, camelRun and the schedules; commit on
 * ok, else roll back; finalize the interaction; and record the outcome and its logs.
 */
export class Dispatcher {
  /** This node is draining (Node.drain): its forwards don't wait for another owner to let a bot go. */
  draining = false;
  private readonly options: DispatcherOptions;
  private readonly botTierCache: Map<string, BotTierCacheEntry>;
  private tierCachePrunedAt = Date.now();
  /** Events running here, for drain. */
  readonly running = new Set<Promise<unknown>>();
  /**
   * Versions whose handlers are being worked out here (`learnHandlers`), and when working them out last failed, for
   * whatever reason (tried again an hour later, not on every message).
   */
  private readonly learning = new Map<string, Promise<void>>();
  private readonly unlearned = new Map<string, number>();
  /** Log lines each bot wrote here since its logs were last trimmed (`record`). */
  private readonly untrimmed = new Map<string, number>();
  /** Deliveries running here or waiting their bot's turn, by bot and delivery (`runOnce`). */
  private readonly storageTurns = new Map<string, StorageTurns>();
  private readonly delivering = new Map<string, Promise<Dispatched>>();
  /** What one page call's or fetch's lookups (`pageMember`) read of their bot once, for all of them: kept with the event. */
  private readonly pageLookups = new WeakMap<PageEvent, Promise<{ metadata: VersionMetadata | null; consent?: PublicConsent }>>();
  /** When each bot's long wait for its turn was last logged (TURN_WAIT_LOG_MS). */
  private readonly waitLogged = new Map<string, number>();
  /** When each bot's backlogged turn was last logged. */
  private readonly backloggedLogged = new Map<string, number>();
  /** Each bot's events in the order they arrived, up to its turn queue (bot-order.ts): the inbox takes their places. */
  readonly order = new BotOrder();
  /** ctx.games.status, live and preview: one cache and one set of rate limits for the node. */
  private readonly games = new Games();

  /** A game query of `bot`'s, counted against its owner's limit too (the bot's own name when it has none yet). */
  private async gameStatus(bot: string, query: unknown) {
    const { rows: [row] } = await this.options.db.query<{ owner: string }>("select owner from app_bots where bot = $1", [bot]);
    return this.games.status(bot, row?.owner ?? bot, query);
  }

  /** Feed event previews must use the same transport as ctx.feeds (Web Fetch on Workers). */
  readonly feeds: Feeds;
  constructor(options: DispatcherOptions) {
    this.options = options;
    this.botTierCache = options.botTierCache ?? new Map();
    this.feeds = options.feeds ?? new Feeds(options.db);
  }

  /** Run `event`, queued in its `place` in the bot's line (taken now when not given). */
  dispatch(event: BotEvent, place: Place = this.order.take(event.bot), signal?: AbortSignal): Promise<Dispatched> {
    if (signal?.aborted) {
      place.go();
      return Promise.resolve({ ran: false, reason: "invocation lease fenced", retry: true });
    }
    const run = this.withLimits(event.bot, () => this.route(event, place, signal)).finally(() => place.go());
    this.running.add(run);
    void run.finally(() => this.running.delete(run)).catch(() => {});
    return run;
  }

  /** `run` between the bot's caps being read from the shared store and written back to it (DispatcherOptions.limits). */
  private async withLimits<T>(bot: string, run: () => Promise<T>): Promise<T> {
    const limits = this.options.limits;
    if (!limits) return run();
    await limits.sync(bot, "before");
    try { return await run(); }
    finally {
      const publish = limits.sync(bot, "after");
      if (this.options.background) this.options.background(publish, "bot_limits_after");
      else await publish;
    }
  }

  private async route(event: BotEvent, place: Place, signal?: AbortSignal): Promise<Dispatched> {
    if (signal?.aborted) return { ran: false, reason: "invocation lease fenced", retry: true };
    const { versions, db } = this.options;
    const version = await versions.releasedMetadata(event.bot);
    if (signal?.aborted) return { ran: false, reason: "invocation lease fenced", retry: true };
    if (!version) {
      await this.countDm(event, "not_run");
      return { ran: false, reason: "the bot has no released version" };
    }
    // Routing gives a bot without a message handler no messages, DMs included (src/discord/messages.ts); this catches
    // a release since. Before its database is opened or its code loaded, and no Activity row.
    if (event.kind === "message" && !hearsMessages(version)) {
      await this.countDm(event, "skipped");
      return { ran: false, reason: "the bot has no message handler", skipped: true };
    }
    const userId = "user" in event ? event.user?.id ?? null : null;
    const routeCache = this.options.routeCheckCache;
    // The SQL query only depends on `userId` in DMs (`guild === null`); omit `userId` for guild events so
    // every user chatting in the same server shares the same cached entry!
    const routeKey = routeCache ? (event.guild ? `${event.bot}\n${event.guild}` : `${event.bot}\n\n${userId ?? ""}`) : "";
    let row: RouteCheckResult | undefined;
    if (routeCache) {
      const now = Date.now();
      const hit = routeCache.get(routeKey);
      if (hit && hit.expiresAt > now) {
        routeCache.delete(routeKey);
        routeCache.set(routeKey, hit);
        row = hit.value;
      } else if (hit) {
        routeCache.delete(routeKey);
      }
    }
    if (!row) {
      const { rows } = await db.query<RouteCheckResult>(`
        select b.paused, d.bot is not null and d.app is null as shared_app, a.status as app_status,
          exists (select 1 from bot_public_links l where l.bot = b.bot and l.blocked_at is not null and (
            exists (select 1 from bot_public_servers s where s.bot = b.bot and s.guild = $2)
            or exists (select 1 from bot_public_blocks s where s.bot = b.bot and s.guild = $2 and s.blocked_by = 'team')
            or ($2::text is null and $3::text is not null and b.owner <> $3
              and not exists (select 1 from bot_collaborators c where c.bot = b.bot and c.person = $3)))) as public_blocked
        from (select $1::text as bot) wanted left join app_bots b using (bot) left join discord_bots d using (bot)
        left join discord_apps a on a.application_id = d.app`, [event.bot, event.guild, userId]);
      row = rows[0] ?? { paused: false, shared_app: false, app_status: null, public_blocked: false };
      if (routeCache) {
        if (routeCache.size >= 4_096) {
          const oldest = routeCache.keys().next().value;
          if (oldest !== undefined) routeCache.delete(oldest);
        }
        routeCache.set(routeKey, { value: row, expiresAt: Date.now() + (this.options.routeCheckTtlMs ?? 15_000) });
      }
    }
    if (row.public_blocked) return { ran: false, reason: "the team blocked this bot in other servers", skipped: true };
    if (event.kind === "schedule" && !event.once && (await db.query("select 1 from bot_schedule_pauses where bot = $1 and name = $2 and guild is not distinct from $3 and resumed_at is null", [event.bot, event.name, event.guild])).rowCount) {
      return { ran: false, reason: "the schedule is paused", skipped: true };
    }
    if (row.paused) {
      await this.countDm(event, "not_run");
      return { ran: false, reason: "the bot is paused" };
    }
    // Its own app can't be used (Discord refused its token: needs_token; or disabled, deleted): the handler could not
    // reach Discord (discordHost), and trying again changes nothing until its owner fixes the app, which they are told
    // (src/ops/owner-notices.ts). So it is not retried, and is no inbox retry or drop; an interaction still waiting on
    // "thinking…" is told it failed. Its schedules wait in the scheduler meanwhile (Schedules.claimDue).
    if (row.app_status && row.app_status !== "ready") {
      if ("interaction" in event && event.interaction) await this.giveUp(event);
      const status = row.app_status === "needs_token" ? "needs a new bot token" : row.app_status === "deleted" ? "was deleted on Discord" : `is ${row.app_status}`;
      return { ran: false, reason: `the bot's own Discord app ${status}` };
    }
    if (row.shared_app && choseForDm(event) && event.user) {
      await this.options.discord.directory.recordChoice(event.bot, event.user.id, event.at);
    }
    if (signal?.aborted) return { ran: false, reason: "invocation lease fenced", retry: true };
    try {
      return await this.runOnce(event, place, signal, this.options.reuseRoutedMetadata ? version : undefined);
    } catch (error) {
      if (signal?.aborted) return { ran: false, reason: "invocation lease fenced", retry: true };
      // Its sender retries it (src/app/inbox.ts): an interaction keeps its "thinking…" until then, or until `giveUp`.
      console.error(JSON.stringify({ type: "event_not_run", bot: event.bot, kind: event.kind, reason: (error as Error).message }));
      return { ran: false, reason: (error as Error).message, retry: true };
    }
  }

  /**
   * Resolve a displayed user through the bot's own Discord host (and its installation). A page's lookups (names,
   * mentions, member picks) count in the bot's action window on this node, but only while it is under half full
   * (PAGE_LOOKUP_SHARE, as its calls' own actions: `pageShare`): the bot's own events always keep the other half, in
   * every server. That half is one for all of a public bot's other servers (its `<bot>:public` key, docs/design/pages.md
   * §10). The lookups of one call or fetch (one `event`) read the bot's release and its other servers
   * (bot_public_servers) once, together: the consent stays that one event's, as every host's does.
   */
  async pageMember(event: PageEvent, manifest: BotManifest, user: string): Promise<string | null> {
    if (event.call.preview) return Object.values(PREVIEW_PEOPLE).find(person => person.id === user)?.name ?? null;
    const clock = new EventClock({ wallMs: 10_000 });
    let read = this.pageLookups.get(event);
    if (!read) {
      read = (async () => {
        const metadata = await this.options.versions.releasedMetadata(event.bot);
        return { metadata, ...(metadata?.hasOtherServers ? { consent: await publicServers(this.options.db, event.bot, this.options.publicUrl ?? "https://bots.camelai.com") } : {}) };
      })();
      this.pageLookups.set(event, read);
      // A failed read isn't kept: the next lookup reads again.
      read.catch(() => { if (this.pageLookups.get(event) === read) this.pageLookups.delete(event); });
    }
    const { metadata, consent } = await read;
    const { host } = await this.discordHost(event, manifest, [], clock, undefined, undefined, metadata?.hasOtherServers === true, metadata?.publicLinkOn === true, this.pageShare("page_lookups"), consent);
    return (await host.fetchMember(event.guild, user))?.name ?? null;
  }

  /**
   * Pages' share of the bot's action window (PAGE_LOOKUP_SHARE of SendLimiter's 200 per 10 s: 100), for a page's
   * lookups and its calls' own actions alike: one of them takes room only while the window, the bot's own events'
   * actions included, holds fewer than that. So all of a bot's pages together, whoever has them open, fill at most half,
   * and its own events always keep the rest. Its refusals count as the limit `name`.
   */
  private pageShare(name: string): NonNullable<DiscordHostOptions["share"]> {
    return { most: Math.floor(this.options.discord.limiter.limit * PAGE_LOOKUP_SHARE), name };
  }

  /** Set by the page API on every web node; called after queueing, before dedupe or bot code. */
  authorizePage?: (event: PageEvent, waitMs: number) => Promise<void>;

  private async pageAuthorization(event: PageEvent, waitMs = 0): Promise<EventOutcome | null> {
    if (!event.pageAuth) return null;
    try {
      if (!this.authorizePage) throw new Error("Page authorization unavailable");
      await this.authorizePage(event, waitMs);
      return null;
    } catch (error) {
      const code = (error as { code?: string }).code;
      const status = (error as { status?: number }).status;
      const unavailable = !status || status === 429 || status >= 500;
      return { ok: false, reason: code === "version_changed" ? code : unavailable ? "page_unavailable" : "page_forbidden",
        error: unavailable ? "Couldn't check page access; try again shortly" : "You no longer have access; reload the page", wallMs: 0, logs: [] };
    }
  }

  /** Run a draft's event on its preview database: the handler's actions are recorded, not sent. */
  preview(request: PreviewRequest): Promise<PreviewResult> {
    return this.previewHere(request);
  }

  /**
   * A read of a preview's database (its test data): the statement runs inside an event that is then
   * rolled back, so nothing it does is kept, with the store's own statement limits. Rows and values are capped.
   */
  async previewQuery(request: PreviewQueryRequest): Promise<PreviewQueryResult> {
    const answer = await this.previewQueryAnswer(request);
    if ("error" in answer) throw new Error(answer.error);
    return answer;
  }

  /**
   * Read-only batch of preview statements in a single storage turn (rolled back on abort), avoiding compound SELECTs.
   */
  async previewQueryBatch(request: { store: string; statements: ReadonlyArray<{ sql: string; params?: SqlValue[] }>; deadline?: number }): Promise<PreviewQueryResult[]> {
    if (!request.statements.length) return [];
    const database = await this.options.store.open(request.store);
    await database.beginEvent("background", { readOnly: true, ...(request.deadline !== undefined ? { deadline: request.deadline } : {}) });
    try {
      const results = database.sql.batch
        ? (await database.sql.batch(request.statements)).map(entry => entry.rows)
        : await Promise.all(request.statements.map(stmt => database.sql.query(stmt.sql, stmt.params ?? [])));
      return results.map(rows => {
        const columns = rows.length ? Object.keys(rows[0]!) : [];
        const shown = rows.slice(0, PREVIEW_QUERY_LIMITS.rows).map(row => columns.map(column => shownValue(row[column])));
        return { columns, rows: shown, ...(rows.length > shown.length ? { more: rows.length - shown.length } : {}) };
      });
    } finally {
      database.abortEvent();
    }
  }

  /**
   * previewQuery's answer, returning a statement error (no such column, syntax error) as data.
   */
  async previewQueryAnswer(request: PreviewQueryRequest): Promise<PreviewQueryResult | { error: string }> {
    const database = await this.options.store.open(request.store);
    // With a deadline (a live bot's, read for check), it waits as background work and leaves the line at the deadline.
    await (request.deadline === undefined ? database.beginEvent() : database.beginEvent("background", { readOnly: true, deadline: request.deadline }));
    try {
      let rows: SqlRow[];
      try { rows = await database.sql.query(request.sql, request.params ?? []); }
      catch (error) { return { error: (error as Error).message }; }
      const columns = rows.length ? Object.keys(rows[0]) : [];
      const shown = rows.slice(0, PREVIEW_QUERY_LIMITS.rows).map(row => columns.map(column => shownValue(row[column])));
      return { columns, rows: shown, ...(rows.length > shown.length ? { more: rows.length - shown.length } : {}) };
    } finally {
      database.abortEvent();
    }
  }

  /** Delete a store's storage for good (`WorkerdBotStore.destroy`): a live bot's, or a preview generation's. */
  async destroy(id: string): Promise<void> {
    // Delete any preview generations belonging to `id` before wiping the root bot's shards.
    const { rows } = await this.options.db.query<{ bot: string }>(
      "select shard_id as bot from bot_shard_storage where starts_with(shard_id, $1 || '--preview-') and shard_id !~ '--g[0-9]+$'",
      [id],
    );
    for (const row of rows) await this.destroy(row.bot);
    return this.destroyHere(id);
  }

  /**
   * One server's database (`…--g<guild>`: a preview's, reset on its own) is deleted in its bot's storage turn, as an
   * event of that bot or preview generation runs in it: never under a running event, which would write to a database
   * that is gone, nor between an event's migrations and its handler. A whole bot's or generation's goes at once: it is
   * never opened again.
   */
  private async destroyHere(id: string): Promise<void> {
    const group = storeGroup(id);
    if (group === id) return this.options.store.destroy(id);
    const queue = this.storageQueue(group);
    queue.users++;
    let release: (() => void) | undefined;
    try {
      release = await queue.enter("interactive");
      await this.options.store.destroy(id);
    } finally {
      queue.users--;
      if (release) this.releaseStorageQueue(group, queue, release);
      else if (!queue.users && !queue.queued && this.storageTurns.get(group) === queue) this.storageTurns.delete(group);
    }
  }

  /** The servers that have a database of the bot's (per-server storage), by id. */
  async serverDatabases(bot: string): Promise<string[]> {
    const { rows } = await this.options.db.query<{ bot: string }>(
      "select shard_id as bot from bot_shard_storage where starts_with(shard_id, $1 || '--g') order by shard_id",
      [bot],
    );
    return rows.map(row => row.bot.slice(bot.length + 3)).filter(isSnowflake);
  }

  /** A consistent copy of one server's database of the bot's; null when that server has none (opening it would make one). */
  async exportServerDatabase(bot: string, guild: string): Promise<ArrayBuffer | null> {
    if (!isSnowflake(guild)) return null;
    const target = `${bot}--g${guild}`;
    const { rowCount } = await this.options.db.query(
      "select 1 from bot_shard_storage where shard_id = $1 limit 1",
      [target],
    );
    return rowCount ? this.exportDatabase(target) : null;
  }

  /** A consistent copy of a bot's live database (its shared one, with per-server storage). */
  async exportDatabase(bot: string): Promise<ArrayBuffer> {
    const database = await this.options.store.open(bot);
    try {
      const dir = await mkdtemp(join(tmpdir(), "camel-bots-export-"));
      try {
        await database.exportTo(join(dir, "bot.sqlite"));
        const file = await readFile(join(dir, "bot.sqlite"));
        return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
      } finally { await rm(dir, { recursive: true, force: true }); }
    } catch (error) {
      if (
        typeof database.exportSqlDump === "function" &&
        error instanceof Error &&
        error.message.includes("unavailable in the pure Cloudflare Workers runtime")
      ) {
        const dump = await database.exportSqlDump();
        return dump.buffer.slice(dump.byteOffset, dump.byteOffset + dump.byteLength) as ArrayBuffer;
      }
      throw error;
    }
  }

  /** An event given up on without running: tell the user when it is an interaction waiting on "thinking…". */
  async giveUp(event: BotEvent): Promise<void> {
    // Interaction webhooks need no token, only the app the interaction came to. On the shared app, what it says in a DM
    // starts with the bot's name line, as its own messages there do.
    const profile = await this.options.discord.directory.bot(event.bot).catch(() => null);
    const app = profile?.app;
    await new DiscordBotHost({ ...this.options.discord, ...(app ? { applicationId: app, ownApp: true, rest: this.options.discord.rest.within({ dmStops: new AppDmStops(this.options.db, app) }) } : profile ? this.inDms(profile) : {}), event }).finalize({ ok: false }).catch(() => {});
  }

  /**
   * The event's Discord host: with the shared app's token, or its bot's own app's (throws AppUnavailable when that can't
   * be used), and what the running version's manifest lets it do.
   */
  /** `consent`: the event's other servers, already read for it (pageMember); else read here when it has any. */
  private async discordHost(event: BotEvent, manifest: BotManifest, logs: EventOutcome["logs"], clock: EventClock, rateWaitMs?: () => number, moderationWaitMs?: () => number, hasOtherServers = false, publicLinkOn = false, share?: DiscordHostOptions["share"], consent?: PublicConsent): Promise<{ host: DiscordBotHost; shared: boolean }> {
    const { directory, apps } = this.options.discord;
    const profile = await directory.bot(event.bot);
    const app = profile?.app;
    const capabilities = {
      channels: manifest.channels === true, history: manifest.history === true, moderation: manifest.moderation === true, roles: manifest.roles === true, messages: manifest.messages === true,
      manageChannels: manifest.manageChannels === true, members: manifest.members === true, audit: manifest.audit === true, invites: manifest.invites === true,
      joinServers: manifest.joinServers === true, manageRoles: manifest.manageRoles === true, mentionEveryone: manifest.mentionEveryone === true,
      mentionRoles: manifest.mentionRoles === true, moveMembers: manifest.moveMembers === true, presence: manifest.presence === true,
      manageExpressions: manifest.manageExpressions === true, pins: manifest.pins === true,
      scheduledEvents: manifest.scheduledEvents === true, manageEvents: manifest.manageEvents === true,
    };
    // A create past the bot's rate waits for room until shortly before the handler is stopped.
    const deadline = () => clock.callEnd();
    const modals = Object.keys(manifest.modals ?? {});
    const serverCommands = new ServerCommands(this.options.db);
    // Its moderation and role actions go in its logs, with the handler's own, and so does what the host did other than
    // asked so the event could go on (as warnings).
    const log = (message: string, level: "info" | "warn" = "info") => { logs.push({ level, message: `camel: ${message}`, at: Date.now() }); };
    if (!app) {
      // On the shared app, its DM messages start with its name line, have its button, and are counted.
      const inDms = { ...(profile ? this.inDms(profile) : {}), ...(this.options.dms ? { dms: this.options.dms } : {}) };
      return { host: new DiscordBotHost({ ...this.options.discord, publicLinkOn, publicConsent: consent ?? (hasOtherServers ? await publicServers(this.options.db, event.bot, this.options.publicUrl ?? "https://bots.camelai.com") : undefined), event, capabilities, modals, serverCommands, log, deadline, ...(rateWaitMs ? { rateWaitMs } : {}), ...(moderationWaitMs ? { moderationWaitMs } : {}), ...(share ? { share } : {}), ...inDms }), shared: true };
    }
    if (!apps) throw new Error("bring-your-own Discord apps are not configured on this server");
    const client = await apps.client(app);
    const { personas: _, ...shared } = this.options.discord;
    return { host: new DiscordBotHost({ ...shared, rest: client.rest, applicationId: app, ownApp: true, event, capabilities, modals, serverCommands, log, deadline, ...(rateWaitMs ? { rateWaitMs } : {}), ...(moderationWaitMs ? { moderationWaitMs } : {}), ...(share ? { share } : {}) }), shared: false };
  }

  /**
   * One of a bot's secrets' values, for the host's own use (ctx.roblox's keys), opened only when a call needs it
   * and permitted by the secret's `hosts` allowlist; never given to the bot's code. Nothing where bots have no secrets.
   */
  private secretOf(bot: string): { secret?: (name: string, host: string) => Promise<string | undefined> } {
    const secrets = this.options.secrets;
    if (!secrets) return {};
    return {
      secret: async (name, host) => typeof secrets.valueForHost === "function"
        ? secrets.valueForHost(bot, name, host)
        : (await secrets.values(bot, [name]))[name],
    };
  }

  /** A live event's ctx.roblox: each call that answers counts as work done (bot_events.worked), as ctx.fetch does. */
  private liveRoblox(event: BotEvent, manifest: BotManifest, discord: DiscordBotHost, working: <T>(call: Promise<T>) => Promise<T>): RobloxHost {
    const { client, links, publicUrl, erlc } = this.options.roblox!;
    const host = robloxHost({
      roblox: client, links, publicUrl, manifest, ...(erlc ? { erlc } : {}),
      sharesServer: user => discord.sharesServer(user), ...this.secretOf(event.bot),
      act: (call, action, guild, target, reason, said, act) => discord.actOutside(call, action, guild, target, reason, said, act),
    });
    return Object.fromEntries(Object.entries(host).map(([name, method]) => [name, (...args: unknown[]) => working((method as (...args: unknown[]) => Promise<unknown>)(...args))])) as unknown as RobloxHost;
  }

  /** A shared-app bot's host options for DMs: its name line, and its button there (src/discord/dm-chat.ts). */
  private inDms(profile: { name: string }) {
    return { dmLine: nameLine(profile), ...(this.options.dmChat ? { dmChat: { chat: this.options.dmChat, name: profile.name } } : {}) };
  }

  /**
   * Count what became of a person's DM to a bot on the shared app (src/discord/dm-counts.ts): only a message event
   * without a server, and not an own app's (its DMs are its own app's). `shared`: whether the bot is on the shared app,
   * when that is known; else it is looked up. The count's write is not waited for, and nothing here fails the event.
   */
  private async countDm(event: BotEvent, kind: DmKind, shared?: boolean): Promise<void> {
    const { dms } = this.options;
    if (!dms || event.kind !== "message" || event.guild || shared === false) return;
    if (shared === undefined) {
      // A bot gone from the directory (deleted) counts as the shared app's; one that can't be read now isn't counted.
      const profile = await this.options.discord.directory.bot(event.bot).catch(() => undefined);
      if (profile === undefined || profile?.app) return;
    }
    dms.add(kind);
  }

  /**
   * runHere, once per delivery at a time: a delivery already running here, or waiting its bot's turn, is joined, not
   * queued again. Its sender's forward times out when the bot's events before it take long (a burst of clicks), and the
   * inbox retries it while it still waits here; before (2026-10-19's backlog), each retry queued one more copy behind
   * them, to find it delivered already, and the bot's queue grew with every round of retries.
   */
  private runOnce(event: BotEvent, place?: Place, signal?: AbortSignal, prefetchedMetadata?: VersionMetadata): Promise<Dispatched> {
    const delivery = "delivery" in event ? event.delivery : undefined;
    if (!delivery) return this.runHere(event, place, signal, prefetchedMetadata);
    const key = `${event.bot}\n${delivery}`;
    const running = this.delivering.get(key);
    if (running) {
      // Queued (or running) already in the place it took.
      place?.go();
      return running;
    }
    const run = this.runHere(event, place, signal, prefetchedMetadata).finally(() => this.delivering.delete(key));
    this.delivering.set(key, run);
    return run;
  }

  private readonly pageQueue = new Map<string, number>();
  private reservePage(event: BotEvent): (() => void) | null {
    if (event.kind !== "page") return () => {};
    const count = this.pageQueue.get(event.bot) ?? 0;
    if (count >= PAGE_LIMITS.queuedPerBot) {
      limitHit("page_calls_queued", event.bot, event.user.id, PAGE_LIMITS.queuedPerBot);
      return null;
    }
    this.pageQueue.set(event.bot, count + 1);
    return () => {
      const remaining = this.pageQueue.get(event.bot)! - 1;
      if (remaining) this.pageQueue.set(event.bot, remaining);
      else this.pageQueue.delete(event.bot);
    };
  }

  private storageQueue(key: string) {
    let queue = this.storageTurns.get(key);
    if (!queue) { queue = new StorageTurns(); this.storageTurns.set(key, queue); }
    return queue;
  }

  private releaseStorageQueue(key: string, queue: StorageTurns, release: () => void) {
    release();
    if (!queue.users && !queue.queued && this.storageTurns.get(key) === queue) this.storageTurns.delete(key);
  }

  private async runHere(event: BotEvent, place?: Place, signal?: AbortSignal, prefetchedMetadata?: VersionMetadata): Promise<Dispatched> {
    if (signal?.aborted) { place?.go(); return { ran: false, reason: "invocation lease fenced", retry: true }; }
    const release = this.reservePage(event);
    if (!release) { place?.go(); return { ran: false, reason: "page_calls_queued" }; }
    try { return await this.runUncapped(event, place, signal, prefetchedMetadata); }
    catch (error) {
      if (signal?.aborted) return { ran: false, reason: "invocation lease fenced", retry: true };
      if (error instanceof TurnExpired) return { ran: false, reason: "page_call_expired" };
      if (!(error instanceof MigrationError)) throw error;
      const outcome = error.outcome();
      if (error.version) await this.record(error.version, event, outcome, false, false);
      await this.giveUp(event);
      return { ran: true, node: this.options.node, outcome };
    } finally { release(); }
  }

  private async runUncapped(event: BotEvent, place?: Place, signal?: AbortSignal, prefetchedMetadata?: VersionMetadata): Promise<Dispatched> {
    if (signal?.aborted) return { ran: false, reason: "invocation lease fenced", retry: true };
    const database = await this.options.store.open(event.bot);
    const backlog = this.storageTurns.get(event.bot) ?? database;
    if (shedAtBacklog(event, ownBacklog(backlog), backlog.waitingIn("interactive", { pages: false }))) {
      // Counting it must not turn the shed into a retry: a raid's database hiccup would re-send what was shed.
      await this.options.db.query(`insert into bot_overloads (bot) values ($1)
        on conflict (bot) do update set
          dropped = case when bot_overloads.last_at < now() - interval '1 hour' then 1 else bot_overloads.dropped + 1 end,
          first_at = case when bot_overloads.last_at < now() - interval '1 hour' then now() else bot_overloads.first_at end,
          last_at = now()`, [event.bot]).catch(error => console.error(JSON.stringify({ type: "bot_overload_count_failed", bot: event.bot, error: (error as Error).message })));
      console.log(JSON.stringify({ type: "event_dropped", bot: event.bot, kind: event.kind, reason: "bot_overloaded" }));
      return { ran: false, reason: "bot_overloaded", recorded: true };
    }
    // Reuse the release metadata already read in `route()` when present (eliminates a redundant PG round-trip per event).
    const metadata = prefetchedMetadata ?? await this.options.versions.releasedMetadata(event.bot);
    if (!metadata) return { ran: false, reason: "the bot has no released version" };
    if (signal?.aborted) return { ran: false, reason: "invocation lease fenced", retry: true };
    if (metadata.storage === "server" || metadata.hasMigrations || this.storageTurns.has(event.bot)) {
      const queue = this.storageQueue(event.bot);
      queue.users++;
      try { return await this.runVersion(event, place, metadata, database, queue, signal); }
      finally {
        queue.users--;
        if (!queue.users && !queue.queued && this.storageTurns.get(event.bot) === queue) this.storageTurns.delete(event.bot);
      }
    }
    return this.runVersion(event, place, metadata, database, undefined, signal);
  }

  private async botQuotaScope(bot: string): Promise<WorkerdScopeOptions> {
    const { db, node, resolvePlanTier } = this.options;
    const now = Date.now();
    const expiresBefore = now - 60_000;
    if (this.tierCachePrunedAt <= expiresBefore) {
      for (const [key, entry] of this.botTierCache) if (entry.at <= expiresBefore) this.botTierCache.delete(key);
      this.tierCachePrunedAt = now;
    }
    let owner: string | null = null;
    let tier: PlanTier = "free";
    let enforceCaps = false;
    try {
      let entry = this.botTierCache.get(bot);
      if (!entry || entry.at <= expiresBefore) {
        const { rows } = await db.query<{ owner: string | null; capacity: BotCapacityOverride | null; all_bots: BotCapacityOverride | null }>(`
          select (select owner from app_bots where bot = $1) as owner,
            (select capacity from bot_capacity_overrides where bot = $1 and (expires_at is null or expires_at > now())) as capacity,
            (select capacity from bot_capacity_overrides where bot = '*' and (expires_at is null or expires_at > now())) as all_bots`, [bot]);
        owner = rows[0]?.owner ?? null;
        if (owner) tier = resolvePlanTier ? await resolvePlanTier(owner) : await activeOwnerTier(db, owner);
        entry = { owner, tier, at: now, capacity: rows[0]?.capacity ?? null, allBots: rows[0]?.all_bots ?? null };
        if (this.botTierCache.has(bot)) this.botTierCache.delete(bot);
        else if (this.botTierCache.size >= 4_096) {
          const oldest = this.botTierCache.keys().next().value;
          if (oldest !== undefined) this.botTierCache.delete(oldest);
        }
        this.botTierCache.set(bot, entry);
      }
      owner = entry.owner;
      const mode = this.options.tierCapacity ?? parseRolloutMode(typeof process !== "undefined" ? process.env?.TIER_CAPACITY : undefined, "off");
      // Even where TIER_CAPACITY enforces the caps, the founders' bots have none (src/app/founders.ts), and the team's
      // overrides raise or lift one bot's (docs/operations/plan-capacity.md).
      ({ tier, enforceCaps } = botCapacity(entry, mode, this.options.team ?? OPS_MCP_USERS));
    } catch (error) {
      tier = "free";
      enforceCaps = false;
      console.error(JSON.stringify({ type: "bot_capacity_lookup_failed", bot, error: error instanceof Error ? error.message : String(error) }));
    }
    const limits = TIER_LIMITS[tier];
    return {
      maxDailyRowsWritten: limits.sqliteMaxDailyRowsWritten,
      maxDailyRowsRead: limits.sqliteMaxDailyRowsRead,
      maxEventRowsRead: limits.sqliteMaxEventRowsRead,
      maxStorageBytes: limits.sqliteMaxStorageBytes,
      enforceCaps,
      // The storage cap stays observed while the others are enforced: a bot already over it couldn't save anything,
      // and SQLite keeps a database's size after a delete, so deleting may not free room (docs/operations/plan-capacity.md).
      ...(enforceCaps && !ENFORCE_STORAGE_CAP ? { enforceStorage: false } : {}),
      capacityLabel: limits.capacityLabel,
      capReport: { owner, db, node, ...(this.options.background ? { background: this.options.background } : {}) },
    };
  }

  /** Scope `WorkerdExec` / `LocalWorkerdExec` to `BotShardDO` with `nativeSql: true`. */
  private executionPool(database: BotDatabaseLike, readOnly: boolean, delivery?: string, quotaScope?: WorkerdScopeOptions): CodeExecutor | undefined {
    const pool = this.options.pool;
    if (!pool) return pool;
    const scopedPool = pool as CodeExecutor & { scoped?: (options: WorkerdScopeOptions) => CodeExecutor };
    if (typeof scopedPool.scoped !== "function") return pool;
    const bot = storeGroup(database.bot);
    return scopedPool.scoped({
      ...quotaScope,
      ...(quotaScope?.capReport && bot !== database.bot ? { capReport: { ...quotaScope.capReport, bot } } : {}),
      shard: database.bot,
      nativeSql: true,
      ...(readOnly ? { readOnly: true } : {}),
      ...(!readOnly && delivery ? { delivery } : {}),
    });
  }

  private async runVersion(event: BotEvent, place: Place | undefined, metadata: VersionMetadata, base: BotDatabaseLike, queue?: StorageTurns, signal?: AbortSignal): Promise<Dispatched> {
    const { store, versions, outbound, ai, schedules } = this.options;
    let database = base;
    const backlog = queue ?? base;
    // The version is pinned when this owner accepts the event, including its storage mode.
    // A page loaded from another version calls what that version declared: it reloads instead (409 version_changed).
    if (event.kind === "page" && event.version !== undefined && event.version !== metadata.version) return { ran: false, reason: "version_changed" };
    if (event.kind === "message" && !hearsMessages(metadata)) {
      await this.countDm(event, "skipped");
      return { ran: false, reason: "the bot has no message handler", skipped: true };
    }
    const version = await versions.shared(event.bot, metadata.version);
    if (!version) return { ran: false, reason: "the bot has no released version" };
    const stores = new EventStores(store, event.bot, version.manifest, event.guild, pageRead(event), signal);
    // Routing gives a bot that takes only messages addressed to it no others (src/discord/messages.ts); this catches a
    // release since, and a retry.
    if (event.kind === "message" && !event.message.mentionsBot && addressedOnly(version.manifest)) {
      return { ran: false, reason: "the bot takes only messages addressed to it", skipped: true };
    }
    if (event.kind === "message" && !metadata.handlers) void this.learnHandlers(version);
    const hostLogs: EventOutcome["logs"] = [];
    // A background event's Discord calls don't wait long on a rate limit while its bot is backlogged.
    const rateWaitMs = eventLane(event) === "background" ? () => ownBacklog(backlog) >= BACKLOGGED ? BACKLOGGED_RATE_WAIT_MS : Infinity : undefined;
    // Its time counts from its turn. A background event stops waiting on slow calls while its bot's others wait, as its
    // Discord calls do on a rate limit: a flood's events go by at the usual pace. So does any event on a draining node,
    // keeping drains well inside the 120 s shutdown budget.
    const clock = new EventClock({
      wallMs: event.kind === "tool" ? toolLimits(version.manifest, event.name).wallMs : event.kind === "page" ? PAGE_LIMITS.wallMs : EVENT_LIMITS.defaults.wallMs,
      maxMs: event.kind === "page" ? PAGE_LIMITS.wallMs : EVENT_LIMITS.defaults.waitingWallMs,
      ...(event.kind === "page" ? { deadline: pageDeadline(event) } : {}),
      mayWait: () => event.kind !== "page" && !this.draining && (eventLane(event) !== "background" || ownBacklog(backlog) < BACKLOGGED),
    });
    const moderationWaitMs = () => moderationWaitAllowed(ownBacklog(backlog), backlog.waitingIn("background"));
    // A page call's Discord actions, as its lookups, take room only while the bot's window is under half full: however
    // many people loop a page's reads and presses, the bot's own events keep the other half.
    const { host: discord, shared } = await this.discordHost(event, version.manifest, hostLogs, clock, rateWaitMs, moderationWaitMs, metadata.hasOtherServers === true, metadata.publicLinkOn === true,
      event.kind === "page" ? this.pageShare("page_actions") : undefined);
    // An alarm runs only for the claim that still holds it, which this marks taken: once, whichever node claimed it. It
    // is deleted (`done`) once the handler has run, so a retry after this node died mid-handler runs it again. One whose
    // handler failed on the platform's side (the sandbox or host, its writes not saved by us, Postgres refusing a host
    // call's statement) is kept to fire again instead (Schedules.retry): the bot's own failure deletes it, as before.
    if (signal?.aborted) return { ran: false, reason: "invocation lease fenced", retry: true };
    if (event.kind === "schedule" && !(await schedules.take(event))) return { ran: false, reason: "the alarm was cancelled, replaced or claimed again" };
    const done = async (failed?: EventOutcome) => {
      if (event.kind !== "schedule") return;
      const settle = failed && alarmRetried(failed) ? schedules.retry(event) : schedules.done(event);
      await settle.catch(error => console.error(JSON.stringify({ type: "alarm_done_failed", bot: event.bot, error: (error as Error).message })));
    };
    // Whether it started an agent turn: as good as acting (bot_events.acted), though the turn's answer comes later.
    let startedTurn = false;
    let joinedVoice = false;
    // Whether it did work people may not see (bot_events.worked): set once a ctx.fetch, AI call, or schedule set or
    // cancelled has succeeded (a refused or failed one leaves it, and so does cancelling one there wasn't); rows it
    // changed are added once they are committed.
    let worked = false;
    const working = <T>(call: Promise<T>): Promise<T> => call.then(value => { worked = true; return value; });
    let aiFetchMs = 0;
    const timed = <T>(call: Promise<T>): Promise<T> => {
      const started = performance.now();
      return working(call).finally(() => { aiFetchMs += performance.now() - started; });
    };
    // ctx.othersServer: whether the event's server is someone else's, read with the team-block check in its turn
    // (below): one of the bot's other servers (bot_public_servers), or, on its own app, a stranger's (strangerSql).
    // Only for code that names it, in a server: else it is false and costs nothing (a shared-app bot with no other
    // servers reads nothing either).
    const readsOthers = !!event.guild && readsOthersServer(version);
    let othersServer: boolean | undefined;
    let probing: Promise<boolean> | undefined;
    // Other people share half of each bot's and owner's watches and follows (feeds.ts and twitch.ts).
    // In a server, use ctx.othersServer's test, read once even for code that never names it. In a DM, count a
    // person who is neither the owner nor an editor (as the team block below reads one). Events with neither a server
    // nor a person (a global-storage bot's alarms, feed and twitch events) count as the owner's. A failed read fails
    // the watch or follow, and the next one reads again.
    const dmUser = !event.guild && "user" in event ? event.user?.id ?? null : null;
    const forOthers = (): Promise<boolean> => {
      if (othersServer !== undefined) return Promise.resolve(othersServer);
      if (!event.guild && !dmUser) return Promise.resolve(false);
      return probing ??= (event.guild
        ? this.options.db.query<{ others: boolean }>(`select added or stranger as others from (select ${OTHERS_SERVER_COLUMNS}) s`, [event.bot, event.guild])
        : this.options.db.query<{ others: boolean }>(`select not exists (select 1 from app_bots b where b.bot = $1 and b.owner = $2)
            and not exists (select 1 from bot_collaborators c where c.bot = $1 and c.person = $2) as others`, [event.bot, dmUser])
      ).then(({ rows: [row] }) => row!.others === true).catch(error => { probing = undefined; throw error; });
    };
    const assertUnsharedWebhooks = async () => {
      const runningVersion = version?.version;
      const { rowCount } = runningVersion !== undefined
        ? await this.options.db.query(
            `select 1 from bot_collaborators where bot = $1
             union all
             select 1 from bot_versions v join app_bots b using (bot)
             where v.bot = $1 and v.version = $2 and v.released_by is not null and v.released_by <> b.owner
             limit 1`,
            [event.bot, runningVersion],
          )
        : await this.options.db.query("select 1 from bot_collaborators where bot = $1 limit 1", [event.bot]);
      if (rowCount) throw new HostError("ctx.webhooks is not available on shared bots: only the bot's owner can manage webhooks from the bot's page");
    };
    const host: BotHost = {
      config: () => new BotConfig(this.options.db).snapshot(event.bot, "live", version.manifest.config, event.guild, true),
      commandPrefix: () => discord.commandPrefix(),
      othersServer: async () => othersServer ?? false,
      discord,
      ...(this.options.webhooks ? { webhooks: {
        create: async name => { await assertUnsharedWebhooks(); return working(this.options.webhooks!.create(event.bot, name)); },
        list: async () => { await assertUnsharedWebhooks(); return this.options.webhooks!.list(event.bot); },
        rotate: async name => { await assertUnsharedWebhooks(); return working(this.options.webhooks!.rotate(event.bot, name)); },
        remove: async name => { await assertUnsharedWebhooks(); return working(this.options.webhooks!.remove(event.bot, name)); },
      } } : {}),
      sql: database.sql,
      shared: { sql: stores.sharedSql(database) },
      games: { status: query => working(this.gameStatus(event.bot, query)) },
      feeds: this.feeds.host(event.bot, false, forOthers),
      fetch: (url, init) => timed(outbound.fetch(event.bot, url, init)),
      ai: (request, options) => timed(ai.run(event.bot, request, options)),
      transcribe: (audio, options) => timed(ai.transcribe(event.bot, audio, options)),
      images: {
        generate: (request, options) => timed(ai.image(event.bot, request, options)),
        ...svgPictureHost(event.bot, event.guild, false, this.options.imageAssets, this.options.discord.pictures),
        takeFetch: () => outbound.takeRequest(event.bot),
      },
      decide: (request, options) => timed(ai.decide(event.bot, request, options)),
      schedule: {
        every: (name, spec, data) => working(schedules.every(event.bot, name, spec, data, version.manifest.storage === "server" ? event.guild : null, version.manifest.storage === "server")),
        at: (name, when, data) => working(schedules.at(event.bot, name, when, data, version.manifest.storage === "server" ? event.guild : null, version.manifest.storage === "server")),
        cancel: async name => { if (await schedules.cancel(event.bot, name, version.manifest.storage === "server" ? event.guild : null)) worked = true; },
      },
      agent: this.agentHost(event, discord, () => { startedTurn = true; }),
      // Joining posts camel's notice in the voice channel's chat: people see it, so it has acted.
      ...(this.options.voice ? { voice: this.voiceHost(event, version.manifest, discord, () => { joinedVoice = true; }, text => discord.progress(text)) } : {}),
      ...(this.options.roblox ? { roblox: this.liveRoblox(event, version.manifest, discord, working) } : {}),
      ...(this.options.twitch ? { twitch: this.options.twitch.host(event.bot, version.manifest, working, forOthers) } : {}),
      // The outcome carries the event's logs, and they are recorded with it.
      log: () => {},
      ...(this.options.secrets ? { secrets: this.options.secrets.host(event.bot) } : {}),
    };
    // Its bot's events take their turns in the order they came (bot-order.ts): once those before it have queued, so does
    // it, and the next may.
    const asked = Date.now();
    if (place) await place.ready;
    if (signal?.aborted) { place?.go(); return { ran: false, reason: "invocation lease fenced", retry: true }; }
    const waiting = backlog.queued;
    // A page call's turn is counted apart (`ownBacklog`).
    const turn = queue ? queue.enter(eventLane(event), event.kind === "page" ? pageDeadline(event) : undefined, event.kind === "page") : null;
    // Legacy bots still enter their database queue here, before letting the next arrival through.
    const databaseTurn = !queue ? database.beginEvent(eventLane(event), { readOnly: pageRead(event), ...(event.kind === "page" ? { deadline: pageDeadline(event), page: true } : {}) }) : null;
    place?.go();
    let releaseTurn: (() => void) | undefined;
    try {
      if (turn) releaseTurn = await turn;
      else await databaseTurn;
    } catch (error) {
      if (error instanceof TurnExpired) return { ran: false, reason: "page_call_expired" };
      throw error;
    }
    try {
      if (signal?.aborted) {
        if (!queue) database.abortEvent();
        return { ran: false, reason: "invocation lease fenced", retry: true };
      }
      // Events may have waited in the queue since the route check. A team block wins before their handler starts. For
      // code that names ctx.othersServer, the same statement says whether the event's server is someone else's: it
      // runs for such an own app's event in a server too, its one more read per event, and a failed read fails the
      // event (a one-database bot's turn, begun already, is ended first). Other bots' events read nothing more.
      if (metadata.hasOtherServers || metadata.publicBlocked || (readsOthers && !shared)) {
        const read = this.options.db.query<{ added?: boolean; stranger?: boolean; blocked: boolean }>(`select
          ${readsOthers ? `${OTHERS_SERVER_COLUMNS},` : ""}
          exists (select 1 from bot_public_links l where l.bot = $1 and l.blocked_at is not null
            and (exists (select 1 from bot_public_servers s where s.bot = $1 and s.guild = $2)
              or exists (select 1 from bot_public_blocks s where s.bot = $1 and s.guild = $2 and s.blocked_by = 'team')
              or ($2::text is null and $3::text is not null and not exists (select 1 from app_bots b where b.bot = $1 and b.owner = $3)
                and not exists (select 1 from bot_collaborators c where c.bot = $1 and c.person = $3)))) as blocked`, [event.bot, event.guild, "user" in event ? event.user?.id ?? null : null]);
        let other: { added?: boolean; stranger?: boolean; blocked: boolean } | undefined;
        try { ({ rows: [other] } = await read); }
        catch (error) { if (!queue) database.abortEvent(); throw error; }
        if (other?.blocked) {
          if (!queue) database.abortEvent();
          return { ran: false, reason: "the team blocked this bot in other servers", skipped: true };
        }
        // strangerSql counts a missing app_guilds row as a stranger's, so a server is needed first (readsOthers).
        if (readsOthers) othersServer = other!.added === true || other!.stranger === true;
      }
      if (queue) {
        // An idle server handle can be evicted while its event waits. Open and bind it only in the granted turn.
        database = await stores.open();
        host.sql = database.sql;
        host.shared = { sql: stores.sharedSql(database) };
        try { await stores.prepare(database); }
        catch (error) { if (error instanceof MigrationError) error.version = version; throw error; }
        await database.beginEvent(eventLane(event), { readOnly: pageRead(event), ...(event.kind === "page" ? { deadline: pageDeadline(event), page: true } : {}) });
      }
    if (event.kind === "page") {
      const denied = await this.pageAuthorization(event, Date.now() - asked);
      if (denied) { database.abortEvent(); return { ran: true, node: this.options.node, outcome: denied }; }
    }
    const turnStarted = performance.now();
    this.noteWait(event, Date.now() - asked, waiting);
    // A delivery (an inbox key, an agent turn's) runs its handler once: the bot's database records it as the event
    // commits (BotDatabase.commitEvent), and events of a bot run one at a time, so a retry finds it once the first has.
    const delivery = "delivery" in event ? event.delivery : undefined;
    // A page method runs once per call id: a retry gets the known result, or outcome_unknown (pageClaim).
    let claimed: PageCallRecord | undefined;
    if (event.kind === "page" && event.op === "method") {
      const claimedAt = Date.now();
      const claim = await pageClaim(database, version, event);
      if ("outcome" in claim) return { ran: true, node: this.options.node, outcome: claim.outcome };
      claimed = claim.claimed;
      // Claiming commits then joins the queue a second time. Rights may have changed during that wait too.
      const denied = await this.pageAuthorization(event, Date.now() - claimedAt);
      if (denied) {
        const finished = await pageFinish(database, claimed, denied, false);
        return { ran: true, node: this.options.node, outcome: finished.outcome };
      }
    }
    if (delivery) {
      let seen: boolean;
      try { seen = await database.delivered(delivery); }
      catch (error) {
        database.abortEvent();
        throw error;
      }
      if (seen) {
        database.abortEvent();
        await done();
        return { ran: false, reason: "the event was delivered already", skipped: true };
      }
    }
    // An interaction that waited for its turn past the inbox's deadline was given up on, its person told it failed
    // (Inbox, onGiveUp), and its token is about to lapse: it is not run late, to act after "failed" and answer no one.
    if ("interaction" in event && event.interaction && Date.now() - snowflakeTime(event.interaction.id) > INBOX_LIMITS.maxAgeMs) {
      database.abortEvent();
      return { ran: false, reason: "the interaction waited too long for the bot's turn: it was given up on" };
    }
    if (signal?.aborted) {
      database.abortEvent();
      await stores.abort();
      return { ran: false, reason: "invocation lease fenced", retry: true };
    }
    let outcome: EventOutcome;
    try {
      const quotaScope = this.options.pool ? await this.botQuotaScope(event.bot) : undefined;
      const pool = this.executionPool(database, pageRead(event), claimed ? undefined : delivery, quotaScope);
      outcome = await runEvent({ version, event, host, clock, ...(signal ? { signal } : {}), ...(pool ? { pool } : {}), ...(event.kind === "tool" ? { limits: toolLimits(version.manifest, event.name) } : {}) });
    } catch (error) {
      database.abortEvent();
      await stores.abort();
      if (signal?.aborted) return { ran: false, reason: "invocation lease fenced", retry: true };
      throw error;
    }
    if (outcome.alreadyDelivered) {
      database.abortEvent();
      await stores.abort();
      await done();
      return { ran: false, reason: "the event was delivered already", skipped: true };
    }
    if (signal?.aborted && !outcome.deliveryRecorded) {
      database.abortEvent();
      await stores.abort();
      return { ran: false, reason: "invocation lease fenced", retry: true };
    }
    // A page call whose handler failed with its share's refusal is told the bot is busy, as when too many page calls
    // wait (page_calls_queued: 429): its bot's own events came first, its code didn't fail. It may ask again once what
    // refused has room (`busyMs`), held to 1 to 10 s: the share's and the slice's windows are 10 s.
    if (event.kind === "page" && pageBusy(outcome, discord.pastShare)) {
      outcome = { ...outcome, reason: "page_calls_queued", retryAfterMs: pageRetryAfterMs(discord.busyMs ?? 0) };
    }
    try { if (await stores.finish(outcome.ok)) worked = true; }
    catch (error) { outcome = { ...outcome, ok: false, reason: error instanceof MigrationError ? error.reason : "code", error: (error as Error).message }; }
    if (pageRead(event)) {
      database.abortEvent();
      if (outcome.databaseSizeBytes !== undefined) database.recordSize?.(outcome.databaseSizeBytes);
    } else if (claimed) ({ outcome, worked } = await pageFinish(database, claimed, outcome, worked));
    else if (outcome.ok) {
      // It ends the event, saved or not. Whether the handler changed rows it kept (bot_events.worked) is the commit's
      // own word, read before the delivery's row goes in.
      try {
        const commitDelivery = delivery && !outcome.deliveryRecorded ? delivery : undefined;
        const { wrote } = await database.commitEvent(commitDelivery ? { delivery: commitDelivery } : {});
        if (wrote || outcome.sqlWrote) worked = true;
        if (outcome.databaseSizeBytes !== undefined) database.recordSize?.(outcome.databaseSizeBytes);
      } catch (error) {
        outcome = { ...outcome, ok: false, reason: commitReason(error), error: `The event's writes were not saved: ${(error as Error).message}` };
      }
    } else database.abortEvent();
    this.noteBackloggedTurn(event, outcome, backlog.backlog, performance.now() - turnStarted, discord.spent, aiFetchMs);
    // The handler failed, or its writes were not saved: they are gone, and its delivery is recorded alone, so it is not
    // run again.
    if (!outcome.ok && delivery && !outcome.deliveryRecorded) {
      try {
        await database.beginEvent(eventLane(event));
        await database.commitEvent({ delivery });
      } catch (error) { console.error(JSON.stringify({ type: "delivery_record_failed", bot: event.bot, error: (error as Error).message })); }
    }
    if (hostLogs.length) outcome = { ...outcome, logs: [...outcome.logs, ...hostLogs].sort((a, b) => a.at - b.at) };
    await done(outcome);
    await discord.finalize(outcome).catch(error => console.error(JSON.stringify({ type: "finalize_failed", bot: event.bot, error: (error as Error).message })));
    const acted = discord.acted || startedTurn || joinedVoice;
    // A page's reads come at page-load and refresh rates: only a failed one is recorded, as every method call is.
    // The bot's own no (call.refuse) is neither a failure nor work done: it leaves no row, so nothing that counts
    // failures (alerts, error rates, self-heal) or successes can count it, and its words stay out of Postgres. Nor
    // does a viewer's call that its `input` refused ("request"): a member sending bad args is not the bot failing. Nor
    // one told the bot is busy ("page_calls_queued"): `limit_hit` `page_actions` and `page_lookups` count those.
    const quiet = event.kind === "page" && (outcome.reason === "refused" || outcome.reason === "request" || outcome.reason === "page_calls_queued");
    if (!quiet && (!pageRead(event) || !outcome.ok)) {
      const recordWork = this.record(version, event, outcome, acted, worked).catch(error =>
        console.error(JSON.stringify({ type: "event_record_failed", bot: event.bot, error: (error as Error).message })),
      );
      if (this.options.backgroundRecord && this.options.background) {
        this.options.background(recordWork, "bot_event_record");
      } else {
        await recordWork;
      }
    }
    // A person's DM it ran on: failed, or nothing posted (heard).
    if (!outcome.ok) await this.countDm(event, "failed", shared);
    else if (!acted) await this.countDm(event, "heard", shared);
    return { ran: true, node: this.options.node, outcome };
    } finally {
      if (queue && releaseTurn) this.releaseStorageQueue(event.bot, queue, releaseTurn);
    }
  }

  /** A long wait for the bot's turn, logged (TURN_WAIT_LOG_MS) with how many events were ahead of it. */
  private noteWait(event: BotEvent, waitMs: number, ahead: number) {
    if (waitMs < TURN_WAIT_LOG_MS) return;
    const now = Date.now();
    if (now - (this.waitLogged.get(event.bot) ?? 0) < 60_000) return;
    this.waitLogged.set(event.bot, now);
    for (const [bot, at] of this.waitLogged) if (now - at >= 60_000) this.waitLogged.delete(bot);
    console.log(JSON.stringify({ type: "event_turn_wait", bot: event.bot, kind: event.kind, waitMs, ahead }));
  }

  /** A turn of a backlogged bot, logged once a minute per bot at most: where its time went (ops: what holds a bot's turn in a flood). */
  private noteBackloggedTurn(event: BotEvent, outcome: EventOutcome, backlog: number, turnMs: number, spent: DiscordBotHost["spent"], aiFetchMs: number) {
    if (backlog < BACKLOGGED) return;
    const now = Date.now();
    if (now - (this.backloggedLogged.get(event.bot) ?? 0) < 60_000) return;
    this.backloggedLogged.set(event.bot, now);
    for (const [bot, at] of this.backloggedLogged) if (now - at >= 60_000) this.backloggedLogged.delete(bot);
    console.log(JSON.stringify({
      type: "event_turn_backlogged", bot: event.bot, kind: event.kind, ok: outcome.ok, ...(!outcome.ok ? { reason: outcome.reason } : {}), backlog,
      turnMs: Math.round(turnMs), handlerMs: Math.round(outcome.wallMs), ...(outcome.cpuMs !== undefined ? { cpuMs: Math.round(outcome.cpuMs) } : {}),
      discordCalls: spent.calls, discordMs: Math.round(spent.ms), discordSentMs: Math.round(spent.sentMs), slowestRoute: spent.slowestRoute,
      slowestMs: Math.round(spent.slowestMs), limiterMs: Math.round(spent.limiterMs), aiFetchMs: Math.round(aiFetchMs),
    }));
  }

  /**
   * Work out the handlers of a version made before they were kept, as a rollback checks a script (`loadScript`), and
   * keep them on that version (bot_versions.handlers, only while unknown): routing reads the released version's, so a
   * bot without a message handler gets no more messages. Once per version at a time here, tracked in `running` for
   * drain; after a failure (a script that doesn't load, the sandbox or Postgres), not again here for an hour, and its
   * messages are delivered as before. Never throws.
   */
  private learnHandlers(version: BotVersion): Promise<void> {
    const key = `${version.bot}/${version.version}`;
    if ((this.unlearned.get(key) ?? 0) > Date.now() - 3600_000) return Promise.resolve();
    this.unlearned.delete(key);
    const pending = this.learning.get(key);
    if (pending) return pending;
    const { versions, pool } = this.options;
    const learning: Promise<void> = (async () => {
      try {
        const { handlers } = await loadScript(version.script, pool ? { pool } : {});
        await versions.fillHandlers(version.bot, version.version, handlers);
      } catch (error) {
        this.unlearned.set(key, Date.now());
        console.error(JSON.stringify({ type: "handlers_unknown", bot: version.bot, version: version.version, error: (error as Error).message }));
      }
    })().finally(() => {
      this.learning.delete(key);
      this.running.delete(learning);
    });
    this.learning.set(key, learning);
    this.running.add(learning);
    return learning;
  }

  /** `ctx.agent` for a live event: the bot's agents, streaming through the event's Discord host; `started` once a turn is. */
  private agentHost(event: BotEvent, discord: DiscordBotHost, started: () => void): BotHost["agent"] {
    const agents = this.options.agents;
    const missing = async (): Promise<never> => { throw new HostError("Agents are not set up on this server"); };
    if (!agents) return { send: missing, stop: missing, reset: missing };
    return {
      send: async (name, key, text, options) => {
        const turn = await agents.send({ bot: event.bot, event, name, key, text, options, stream: discord });
        started();
        return turn;
      },
      stop: (name, key) => agents.stop(event.bot, name, key),
      reset: (name, key) => agents.reset(event.bot, name, key),
    };
  }

  /** `ctx.voice` for a live event: only with `listen` in the running version's manifest; `leave` without a server takes the event's. */
  /**
   * `progress`: says what a command is doing while it shows "thinking…": a join waits for Discord (10 s at most) and
   * camelRun, so the person sees "Joining…" rather than a long think.
   */
  private voiceHost(event: BotEvent, manifest: BotManifest, discord: DiscordBotHost, acted: () => void, progress: (text: string) => Promise<void>): NonNullable<BotHost["voice"]> {
    const voice = this.options.voice!;
    const consent = async (capability: "listen" | "speak" | "recordVoice" | "playAudio", guild: string | null) => {
      if (guild) await discord.requirePublicCapability(capability, guild);
      else for (const call of await voice.list(event.bot)) await discord.requirePublicCapability(capability, call.guild);
    };
    const recordingGuilds = new Map<string, Promise<string | null>>();
    const recordConsent = async (id: string) => {
      let read = recordingGuilds.get(id);
      if (!read) {
        read = this.options.db.query("select guild from voice_recordings where bot = $1 and id = $2", [event.bot, id]).then(({ rows }) => rows[0]?.guild ?? null);
        recordingGuilds.set(id, read);
      }
      const guild = await read;
      if (guild) await consent("recordVoice", guild);
    };
    const listens = () => { if (manifest.listen !== true) throw new HostError(LISTEN_NEEDED); };
    const records = () => { listens(); if (manifest.recordVoice !== true) throw new HostError(RECORD_NEEDED); };
    const talks = () => { listens(); if (manifest.speak !== true) throw new HostError(SPEAK_NEEDED); };
    return {
      join: async (channel, options) => {
        listens();
        // "Join me": the voice channel the event's person is in now.
        if (channel === null) {
          const user = "user" in event && event.user ? event.user.id : null;
          if (!user || !event.guild) throw new HostError(JOIN_WHO);
          channel = await voice.channelOf(event.bot, event.guild, user);
          if (!channel) throw new HostError(NOT_IN_VOICE);
        }
        await discord.requirePublicChannelCapability("listen", channel);
        if (manifest.speak) await discord.requirePublicChannelCapability("speak", channel);
        if (manifest.recordVoice) await discord.requirePublicChannelCapability("recordVoice", channel);
        await progress(`Joining <#${channel}>…`);
        const result = await voice.join(event.bot, channel, { speak: manifest.speak === true, options: joinOptions(options), wakeWords: manifest.wakeWords ?? [], unasked: !personAsked(event), records: manifest.recordVoice === true });
        acted();
        return result;
      },
      channelOf: async (user, guild) => {
        listens();
        const where = guild ?? event.guild;
        if (!where) throw new HostError("ctx.voice.channelOf(user, guild) needs the server's id outside a server's event");
        await consent("listen", where);
        return voice.channelOf(event.bot, where, user);
      },
      leave: async guild => {
        listens();
        await consent("listen", guild ?? event.guild ?? null);
        const background = event.kind === "tool" ? this.options.background : undefined;
        return voice.leave(event.bot, guild ?? event.guild ?? null, { background });
      },
      list: async () => {
        listens();
        const calls = await voice.list(event.bot);
        const allowed = [];
        for (const call of calls) { try { await discord.requirePublicGuild(call.guild); allowed.push(call); } catch (error) { if (!(error instanceof HostError)) throw error; } }
        return allowed;
      },
      stop: async guild => {
        listens();
        await consent("listen", guild ?? event.guild ?? null);
        return voice.stop(event.bot, guild ?? event.guild ?? null);
      },
      record: {
        start: async (guild, options) => {
          records();
          // Starting posts camel's notice in the voice channel's chat: people see it, so it has acted.
          await consent("recordVoice", guild ?? event.guild ?? null);
          const started = await voice.recordStart(event.bot, guild ?? event.guild ?? null, options);
          acted();
          return started;
        },
        stop: async guild => {
          records();
          await consent("recordVoice", guild ?? event.guild ?? null);
          const stopped = await voice.recordStop(event.bot, guild ?? event.guild ?? null);
          acted();
          return stopped;
        },
        get: async id => { records(); await recordConsent(id); return voice.recording(event.bot, id); },
        delete: async id => { records(); await recordConsent(id); return voice.deleteRecording(event.bot, id); },
        file: async (id, name) => { records(); await recordConsent(id); return voice.recordingFile(event.bot, id, name, EVENT_FILES.bytes); },
      },
      say: async (text, options) => {
        talks();
        await consent("speak", options.guild ?? event.guild ?? null);
        const said = await voice.say(event.bot, options.guild ?? event.guild ?? null, text, options.interrupt ? { interrupt: true } : {});
        acted();
        return said;
      },
      prompt: async (instructions, options) => {
        talks();
        await consent("speak", options.guild ?? event.guild ?? null);
        const said = await voice.prompt(event.bot, options.guild ?? event.guild ?? null, instructions, options.interrupt ? { interrupt: true } : {});
        acted();
        return said;
      },
      play: async (source, { guild, ...options }) => {
        talks();
        if (manifest.playAudio !== true) throw new HostError(PLAY_AUDIO_NEEDED);
        await consent("playAudio", guild ?? event.guild ?? null);
        await consent("speak", guild ?? event.guild ?? null);
        const played = await voice.play(event.bot, guild ?? event.guild ?? null, source, options);
        acted();
        return played;
      },
      audio: async ({ guild, ...control }) => {
        talks();
        await consent("speak", guild ?? event.guild ?? null);
        return voice.audio(event.bot, guild ?? event.guild ?? null, Object.keys(control).length ? control : undefined);
      },
    };
  }

  /** A preview's ctx.agent: its own agents when it says whose and which test data (else a note that it ran none). */
  private previewAgents(request: PreviewRequest, discord: RecordingDiscordHost, logs: EventOutcome["logs"]): BotHost["agent"] {
    const { agents } = this.options;
    const { bot, event, manifest, owner, preview } = request;
    if (!agents || !owner || !preview) {
      return {
        send: async (name, key) => { logs.push({ level: "warn", message: `agent.send to ${name ?? "the agent"} (key ${key}) was not run: a preview starts no agent turns here`, at: Date.now() }); return { turn: "preview" }; },
        stop: async () => {},
        reset: async () => {},
      };
    }
    const turn = { owner, ...preview };
    // Its answer takes the interaction's response only while the handler hasn't answered it.
    const stream: StreamHost = {
      takeResponse: () => discord.takeResponse(),
      checkChannel: async (channel: unknown) => { if (!isSnowflake(channel)) throw new HostError("channel must be a Discord channel id"); return channel; },
    };
    return {
      send: async (name, key, text, options) => {
        const started = await agents.sendPreview({ bot, manifest, preview: turn, event, name, key, text, options, stream });
        discord.actions.push({ type: "agent", agent: started.agent, key, turn: started.turn });
        return { turn: started.turn };
      },
      stop: (name, key) => agents.stopPreview(bot, preview, manifest, name, key),
      reset: (name, key) => agents.resetPreviewAgent(bot, preview, manifest, name, key),
    };
  }

  private async previewHere(request: PreviewRequest): Promise<PreviewResult> {
    const release = this.reservePage(request.event);
    if (!release) return { outcome: { ok: false, reason: "page_calls_queued", error: "Too many page calls are waiting; try again shortly", wallMs: 0, logs: [] }, actions: [], costUsd: 0 };
    const needsQueue = request.manifest.storage === "server" || request.manifest.migrations !== undefined || request.manifest.sharedMigrations !== undefined;
    if (!needsQueue) return this.previewRun(request).finally(release);
    const queue = this.storageQueue(request.store);
    queue.users++;
    let releaseTurn: (() => void) | undefined;
    try {
      releaseTurn = await queue.enter(eventLane(request.event), request.event.kind === "page" ? pageDeadline(request.event) : undefined);
      return await this.previewRun(request);
    }
    catch (error) {
      if (error instanceof TurnExpired) return { outcome: { ok: false, reason: "page_call_expired", error: error.message, wallMs: 0, logs: [] }, actions: [], costUsd: 0 };
      if (!(error instanceof MigrationError)) throw error;
      return { outcome: error.outcome(), actions: [], costUsd: 0 };
    } finally { queue.users--; if (releaseTurn) this.releaseStorageQueue(request.store, queue, releaseTurn); else if (!queue.users && !queue.queued) this.storageTurns.delete(request.store); release(); }
  }

  private async previewRun(request: PreviewRequest): Promise<PreviewResult> {
    const { store, outbound, ai, testServers } = this.options;
    const { bot, event, owner } = request;
    const stores = new EventStores(store, request.store, request.manifest, event.guild, pageRead(event));
    const database = await stores.open();
    await stores.prepare(database);
    const copied = request.copied ?? (request.owner && this.options.copies ? await this.options.copies.read(request.owner, bot).catch(() => null) : null);
    const copy = copied?.copy && (event.guild == null || event.guild === copied.copy.guild) ? copied.copy : null;
    const count = owner && testServers
      ? (kind: TestServerKind) => testServers.add(kind, { owner, bot, actor: request.preview?.actor ?? "" }) : undefined;
    // An agent's finished turn belongs to the run counted when it started.
    if (copied && event.kind !== "agent") {
      const tried = copied.source.kind === "made-up" ? copied.source.tried : undefined;
      count?.(copy ? (copied.source.chosen ? "run_copy_picked" : "run_copy_auto")
        : tried ? (tried.notManager ? "run_not_manager" : tried.gone ? "run_gone" : "run_failed") : "run_made_up");
    }
    const standIns = copy ? undefined : request.standIns;
    const people = [...Object.values(PREVIEW_PEOPLE), ...(standIns?.people ?? [])];
    const serverRoles = copy?.roles ?? [...PREVIEW_ROLES, ...(standIns?.roles ?? [])];
    const copiedVoice = (copy ?? standIns)?.channels.filter(channel => channel.type === "voice" || channel.type === "stage") ?? [];
    const labels = { [PREVIEW_CHANNELS.try]: "#try", ...(!copy || event.channel === PREVIEW_CHANNELS.general ? { [PREVIEW_CHANNELS.general]: "#general" } : {}), [PREVIEW_VOICE.lounge]: "voice channel Lounge", [PREVIEW_VOICE.games]: "voice channel Games", ...Object.fromEntries(copiedVoice.map(channel => [channel.id, `${channel.type} channel ${channel.name}`])), ...Object.fromEntries(people.map(person => [person.id, person.name])) };
    const { directory } = this.options.discord;
    const previewLogs: EventOutcome["logs"] = [];
    if (copied?.source.kind === "made-up" && copied.source.problem) {
      previewLogs.push({ level: "warn", message: `camel: ${copied.source.problem}, so this test used the made-up server.`, at: Date.now() });
    }
    // What earlier runs of its test data made of the test server (#225), and where this run's changes go.
    const generation = request.preview?.generation;
    const kept = new PreviewServer(this.options.db);
    const server = generation !== undefined ? { state: await kept.read(bot, generation, serverRoles), writes: kept.writes(bot, generation) } : undefined;
    // The copy's voice channels, Lounge, Games, and those the bot made; and the call it is in, as live: a
    // speech event's, else the one an earlier run since the last reset joined.
    const voiceChannels = [...Object.values(PREVIEW_VOICE) as string[], ...copiedVoice.map(channel => channel.id), ...(server?.state.channels ?? []).filter(made => made.type === "voice").map(made => made.id)];
    let inVoice: string | null = event.kind === "speech" ? event.channel : await this.previewCall(bot, voiceChannels);
    // Audio a preview "plays": described, and kept for ctx.voice.audio within the run.
    const previewTracks: Array<{ id: string; title: string | null }> = [];
    let previewVolume = 0.5;
    const previewTalks = () => {
      if (request.manifest.listen !== true) throw new HostError(LISTEN_NEEDED);
      if (request.manifest.speak !== true) throw new HostError(SPEAK_NEEDED);
      if (!inVoice) throw new HostError(NOT_IN_CALL);
    };
    // As live, a shared-app bot's DMs (ctx.discord.dm, an ephemeral reply sent as one) start with its name line, which
    // says when it can't read replies: the draft's `dmChat`, else as the live bot.
    const profile = await directory.bot(bot).catch(() => null);
    const reads = profile && !profile.app ? request.manifest.dmChat ?? await directory.dmChats(bot).catch(() => true) : true;
    const serverForms = generation !== undefined && event.guild ? (await new PreviewServerCommands(this.options.db).read(bot, generation, event.guild)).forms : {};
    const discord = new RecordingDiscordHost(event, {
      serverModalNames: Object.keys(serverForms),
      commandPrefix: profile?.app ? "" : profile?.name ?? "",
      ...(generation !== undefined ? { serverCommands: new PreviewServerCommands(this.options.db).writer(bot, generation, request.manifest) } : {}),
      pictures: this.options.discord.pictures,
      ...(count ? { caught: count } : {}),
      ...(profile && !profile.app ? { dmLine: nameLine(profile, reads) } : {}), ...(profile?.app ? { ownApp: true } : {}),
      ...(server ? { server } : {}),
      ...(copy ? { copy, grant: grantUrl(profile?.app ?? this.options.discord.applicationId, copy.guild, botPermissions(request.manifest)) } : {}),
      warn: message => { previewLogs.push({ level: "warn", message: `camel: ${message}`, at: Date.now() }); },
      manifest: request.manifest, labels, people, serverRoles, ...(standIns ? { channels: standIns.channels } : {}), ...(request.owner ? { owner: request.owner } : {}), history: (channel, options) => this.previewHistory(bot, channel, options),
      // A bot that hears every channel of a server may use any of its channels: one of them, as far as the preview knows.
      live: async channel => (await directory.isBoundChannel(bot, channel)) || (await directory.allChannelGuilds(bot)).length > 0 || (await directory.createdChannel(bot, channel)) !== null,
      sentLayout: messageId => previewLayout(this.options.db, bot, messageId),
      sent: messageId => previewSent(this.options.db, bot, messageId),
    });
    // Real calls, paid from the owner's camel-builder budget, never the bot's: testing leaves the live bot's budget be.
    let costUsd = 0;
    const payer = { bot, preview: { owner: request.owner ?? "" }, spent: (usd: number) => { costUsd += usd; } };
    const host: BotHost = {
      // Match the live app's spelling in previews too.
      config: () => new BotConfig(this.options.db).snapshot(bot, previewConfigScope(request.preview?.generation ?? 0), request.manifest.config, event.guild),
      commandPrefix: async () => profile?.app ? "" : profile?.name ?? "",
      discord,
      sql: database.sql,
      shared: { sql: stores.sharedSql(database) },
      games: { status: query => this.gameStatus(bot, query) },
      feeds: this.feeds.host(bot, true),
      fetch: (url, init) => outbound.fetch(bot, url, init),
      // The live bot's secrets: a test channel tries the code with what it will run with.
      ...(this.options.secrets ? { secrets: this.options.secrets.host(bot) } : {}),
      ai: (req, options) => ai.run(payer, req, options),
      transcribe: (audio, options) => ai.transcribe(payer, audio, options),
      images: {
        generate: (request, options) => ai.image(payer, request, options),
        ...svgPictureHost(bot, event.guild, true, this.options.imageAssets, this.options.discord.pictures),
        takeFetch: () => outbound.takeRequest(bot),
      },
      // Each answer's probabilities in the preview's logs, so the builder (and the person) can tune the bot's thresholds.
      decide: async (req, options) => {
        const decided = await ai.decide(payer, req, options);
        for (const line of decisionLines(decided)) previewLogs.push({ level: "info", message: `camel: ${line}`, at: Date.now() });
        return decided;
      },
      // A preview's schedules are its test data's own: they never fire the live bot.
      schedule: request.preview
        ? new PreviewSchedules(this.options.db).host({ bot, generation: request.preview.generation, code: request.preview.code, actor: request.preview.actor, guild: request.manifest.storage === "server" ? event.guild : null, server: request.manifest.storage === "server" })
        : { every: async () => {}, at: async () => {}, cancel: async () => {} },
      // A preview's turns are real, on agents of its own, streamed into its test channel, never Discord.
      agent: this.previewAgents(request, discord, previewLogs),
      // Roblox's data for real; links and rank changes as samples (src/app/roblox-host.ts).
      ...(this.options.roblox ? { roblox: robloxHost({
        roblox: this.options.roblox.client, links: this.options.roblox.links, publicUrl: this.options.roblox.publicUrl, manifest: request.manifest,
        ...(this.options.roblox.erlc ? { erlc: this.options.roblox.erlc } : {}),
        sharesServer: async () => true, ...this.secretOf(bot),
        act: async () => { throw new HostError("previews never change ranks"); },
        preview: { log: message => { previewLogs.push({ level: "info", message: `camel: ${message}`, at: Date.now() }); } },
      }) } : {}),
      // Real reads; follows are noted, never made (src/app/twitch.ts).
      ...(this.options.twitch ? { twitch: previewTwitchHost(this.options.twitch, bot, request.manifest, note => discord.twitchNote(note)) } : {}),
      // Nothing joins voice from a test channel: what it would do is described, and speech is tried with a `speech` event.
      // Where listening is off, as live: ctx.voice says it isn't available.
      ...(this.options.voice ? { voice: {
        join: async (asked, given) => {
          if (request.manifest.listen !== true) throw new HostError(LISTEN_NEEDED);
          // "Join me": in the test server everyone is in Lounge, where its speech events are.
          const channel = asked ?? PREVIEW_VOICE.lounge;
          if (!isSnowflake(channel)) throw new HostError("channel must be a voice channel's id");
          // As live: only a voice channel.
          if (!voiceChannels.includes(channel)) {
            const label = (labels as Record<string, string>)[channel];
            if (copy) throw new HostError(`channel ${channel}${label ? ` (${label})` : ""} isn't a voice channel in the test server: use a copied voice or stage channel, Lounge or Games`);
            throw new HostError(label ? `channel ${channel} (${label}) isn't a voice channel: ctx.voice.join takes a voice channel's id (the test server's are Lounge and Games)`
              : `channel ${channel} isn't a voice channel in the test server: its voice channels are Lounge (${PREVIEW_VOICE.lounge}) and Games (${PREVIEW_VOICE.games})`);
          }
          const options = joinOptions(given);
          const talks = request.manifest.speak === true;
          const how = previewVoiceOptions(options, talks);
          inVoice = channel;
          discord.voiceNote(talks
            ? `Joined ${(labels as Record<string, string>)[channel] ?? `channel ${channel}`} to talk${how ? ` (${how})` : ""}; live, a realtime voice model talks with the people there as the bot, asking its first agent for anything beyond talk, and camel posts in its chat that it is listening. Nothing is heard in a typed preview: start a live voice test to talk with it`
            : `Joined ${(labels as Record<string, string>)[channel] ?? `channel ${channel}`} to listen, muted${how ? ` (${how})` : ""}; live, camel posts in its chat that it is transcribing. Nothing is heard in a preview: try a speech event`, channel);
          return { channel, guild: copy?.guild ?? PREVIEW_GUILD };
        },
        channelOf: async () => {
          if (request.manifest.listen !== true) throw new HostError(LISTEN_NEEDED);
          return PREVIEW_VOICE.lounge;
        },
        list: async () => {
          if (request.manifest.listen !== true) throw new HostError(LISTEN_NEEDED);
          return inVoice ? [{ guild: copy?.guild ?? PREVIEW_GUILD, channel: inVoice, speaks: request.manifest.speak === true, since: Date.now() }] : [];
        },
        leave: async () => {
          if (request.manifest.listen !== true) throw new HostError(LISTEN_NEEDED);
          if (!inVoice) return { left: false };
          inVoice = null;
          discord.voiceNote("Left voice");
          return { left: true };
        },
        stop: async () => {
          if (request.manifest.listen !== true) throw new HostError(LISTEN_NEEDED);
          if (!inVoice) throw new HostError(NOT_IN_CALL);
          discord.voiceNote("Stopped talking in voice");
          return { stopped: true };
        },
        // As live, but nothing is recorded: its file is a second of silence.
        record: (() => {
          const records = () => {
            if (request.manifest.listen !== true) throw new HostError(LISTEN_NEEDED);
            if (request.manifest.recordVoice !== true) throw new HostError(RECORD_NEEDED);
          };
          let recording: { channel: string; tracks: "mixed" | "speakers"; maxMinutes: number; startedAt: number } | null = null;
          const made = (channel: string, startedAt: number): VoiceRecording => ({
            id: PREVIEW_RECORDING, guild: copy?.guild ?? PREVIEW_GUILD, channel, tracks: "mixed", seconds: 1, endedBy: "stopped", startedAt, expiresAt: startedAt + RECORDING.retentionDays * 86_400_000,
            files: [{ name: "recording.ogg", contentType: "audio/ogg", size: PREVIEW_RECORDING_FILE.byteLength, seconds: 1 }],
          });
          return {
            start: async (_guild, given) => {
              records();
              if (!inVoice) throw new HostError(NOT_IN_CALL);
              const { tracks, maxMinutes } = recordOptions(given);
              recording = { channel: inVoice, tracks, maxMinutes, startedAt: Date.now() };
              discord.voiceNote(`Started recording ${(labels as Record<string, string>)[inVoice] ?? `channel ${inVoice}`} (${tracks === "speakers" ? "a file each speaker" : "one file"}, up to ${maxMinutes} minutes); live, camel first posts in its chat that the bot is recording, and tells people who join. Nothing is recorded in a preview: stopping gives a second of silence`, inVoice);
              return { id: PREVIEW_RECORDING, guild: copy?.guild ?? PREVIEW_GUILD, channel: inVoice, tracks, maxMinutes };
            },
            stop: async () => {
              records();
              if (!recording) throw new HostError("The bot isn't recording there: ctx.voice.record.start() first");
              const { channel, startedAt } = recording;
              recording = null;
              discord.voiceNote("Stopped recording; live, camel posts in the voice channel's chat that it stopped", channel);
              return made(channel, startedAt);
            },
            get: async id => {
              records();
              if (id !== PREVIEW_RECORDING) throw new HostError("That isn't one of the bot's recordings");
              return made(inVoice ?? PREVIEW_VOICE.lounge, Date.now());
            },
            delete: async id => { records(); return { deleted: id === PREVIEW_RECORDING }; },
            file: async () => { records(); return new Uint8Array(PREVIEW_RECORDING_FILE); },
          } satisfies NonNullable<NonNullable<BotHost["voice"]>["record"]>;
        })(),
        // What it would say or play is described: a typed preview has no call to hear it in.
        say: async (text, options) => {
          previewTalks();
          discord.voiceNote(`Says in voice${options.interrupt ? " now, cutting off what it is saying" : ""}: "${text.slice(0, 300)}${text.length > 300 ? "…" : ""}"; live, in its voice, once its turn comes`);
          return { queued: 0 };
        },
        prompt: async (instructions, options) => {
          previewTalks();
          discord.voiceNote(`Asks its voice model to speak up${options.interrupt ? " now" : ""}: "${instructions.slice(0, 300)}${instructions.length > 300 ? "…" : ""}"; live, it says that in its own words`);
          return { queued: 0 };
        },
        play: async (source, options) => {
          previewTalks();
          if (request.manifest.playAudio !== true) throw new HostError(PLAY_AUDIO_NEEDED);
          const what = options.title ? `"${options.title.slice(0, 100)}"` : "url" in source ? source.url.slice(0, 200) : `a file of ${Math.ceil(source.bytes.byteLength / 1024)} KB`;
          discord.voiceNote(`Queues audio in voice: ${what}${options.volume !== undefined ? ` at volume ${options.volume}` : ""}; live, it plays after what plays, and nothing plays in a preview`);
          previewTracks.push({ id: `preview-${previewTracks.length + 1}`, title: options.title ?? null });
          return { track: previewTracks.at(-1)!.id, position: previewTracks.length - 1 };
        },
        audio: async options => {
          previewTalks();
          if (options.action) discord.voiceNote(`Audio in voice: ${options.action}`);
          if (options.action === "stop") previewTracks.splice(0);
          if (options.action === "skip") previewTracks.shift();
          if (options.volume !== undefined) previewVolume = options.volume;
          const [playing, ...queue] = previewTracks;
          return { playing: playing ? { ...playing, positionMs: 0 } : null, queue, volume: previewVolume, paused: options.action === "pause" };
        },
      } } : {}),
      log: () => {},
    };
    const version: BotVersion = { bot, version: 0, script: request.script, ...(request.sourceMap ? { sourceMap: request.sourceMap } : {}), manifest: request.manifest, createdAt: Date.now() };
    const asked = Date.now();
    try { await database.beginEvent(eventLane(event) === "interactive" ? "interactive" : "barrier", { readOnly: pageRead(event), ...(event.kind === "page" ? { deadline: pageDeadline(event) } : {}) }); }
    catch (error) {
      if (error instanceof TurnExpired) return { outcome: { ok: false, reason: "page_call_expired", error: error.message, wallMs: 0, logs: [] }, actions: [], costUsd: 0 };
      throw error;
    }
    if (event.kind === "page") {
      const denied = await this.pageAuthorization(event, Date.now() - asked);
      if (denied) { database.abortEvent(); return { outcome: denied, actions: [], costUsd: 0 }; }
    }
    // A page method runs once per call id in a preview too, against the preview's database.
    let claimed: PageCallRecord | undefined;
    if (event.kind === "page" && event.op === "method") {
      const claimedAt = Date.now();
      const claim = await pageClaim(database, request, event);
      if ("outcome" in claim) return { outcome: claim.outcome, actions: [], costUsd: 0 };
      claimed = claim.claimed;
      const denied = await this.pageAuthorization(event, Date.now() - claimedAt);
      if (denied) {
        const finished = await pageFinish(database, claimed, denied, false);
        return { outcome: finished.outcome, actions: [], costUsd: 0 };
      }
    }
    let outcome: EventOutcome;
    try {
      const pool = this.executionPool(database, pageRead(event));
      outcome = await runEvent({ version, event, host, ...(pool ? { pool } : {}), ...(event.kind === "tool" ? { limits: toolLimits(version.manifest, event.name) } : {}) });
    } catch (error) {
      database.abortEvent();
      await stores.abort();
      throw error;
    }
    try { await stores.finish(outcome.ok); }
    catch (error) { outcome = { ...outcome, ok: false, reason: error instanceof MigrationError ? error.reason : "code", error: (error as Error).message }; }
    if (pageRead(event)) {
      database.abortEvent();
      if (outcome.databaseSizeBytes !== undefined) database.recordSize?.(outcome.databaseSizeBytes);
    } else if (claimed) ({ outcome } = await pageFinish(database, claimed, outcome, false));
    else if (outcome.ok) {
      try {
        await database.commitEvent();
        if (outcome.databaseSizeBytes !== undefined) database.recordSize?.(outcome.databaseSizeBytes);
      }
      catch (error) { outcome = { ...outcome, ok: false, reason: commitReason(error), error: `The event's writes were not saved: ${(error as Error).message}` }; }
    } else database.abortEvent();
    if (previewLogs.length) outcome = { ...outcome, logs: [...outcome.logs, ...previewLogs].sort((a, b) => a.at - b.at) };
    // The files it attached, kept where the test channel can show them; a failed run's too (live, what it sent before
    // it failed went out).
    const { previewFiles } = this.options;
    if (previewFiles && request.preview) {
      const generation = request.preview.generation;
      await discord.keep(async file => (await previewFiles.put(bot, generation, file)).url);
    }
    return { outcome, actions: copy ? [...copyNames(copy, discord.actions), ...discord.actions] : discord.actions, costUsd };
  }

  /**
   * The voice channel a bot's previews left it in: the newest join or leave note of its runs since the last reset
   * (a join's note names its channel), or null. So a /say after a /join in an earlier run talks, as live.
   */
  private async previewCall(bot: string, voice: string[]): Promise<string | null> {
    const { rows } = await this.options.db.query<{ actions: PreviewAction[] | null }>(`
      select actions from preview_runs where bot = $1 and kind = 'run'
        and seq > coalesce((select max(seq) from preview_runs where bot = $1 and kind = 'reset'), 0)
      order by seq desc limit 20`, [bot]);
    for (const { actions } of rows) {
      for (const action of [...actions ?? []].reverse()) {
        if (action.type !== "discord" || typeof action.note !== "string") continue;
        if (action.note.startsWith("Left voice")) return null;
        if (action.note.startsWith("Joined ") && action.channel && voice.includes(action.channel)) return action.channel;
      }
    }
    return null;
  }

  /** A preview's `fetchMessages`: the test channel's messages, from its kept runs. */
  private async previewHistory(bot: string, channel: string, options: FetchOptions & { limit: number }): Promise<FetchedMessage[]> {
    const { rows } = await this.options.db.query(`
      select r.request, r.actions, r.at, u.id as owner, u.name as owner_name, d.name as bot_name
      from preview_runs r join users u on u.id = r.owner left join discord_bots d on d.bot = r.bot
      where r.bot = $1 and r.kind = 'run' order by r.seq`, [bot]);
    // The files people attached, by links signed again now: those the runs kept may be past their hour.
    const { previewFiles } = this.options;
    const signed = (request: Record<string, any> | null) => previewFiles && Array.isArray(request?.attachments)
      ? { ...request, attachments: request.attachments.map((file: { url?: unknown }) => typeof file?.url === "string" ? { ...file, url: previewFiles.fresh(file.url) } : file) }
      : request;
    return previewMessages(
      rows.map(row => ({ request: signed(row.request), actions: row.actions, at: new Date(row.at).getTime(), owner: { id: row.owner, name: row.owner_name } })),
      channel, PREVIEW_CHANNELS, { id: "100000000000000009", name: rows[0]?.bot_name ?? bot }, PREVIEW_PEOPLE, options,
    );
  }

  /**
   * The event's row in bot_events, with its logs. `acted`: whether its handler did something people see in Discord, or
   * started an agent turn (DiscordBotHost.acted): the team's usage figures count a message, reaction, member join or
   * schedule only when it did (src/ops/queries.ts USAGE_SQL). `worked`: whether it did work people may not see (rows
   * its commit kept, a ctx.fetch, AI, a schedule set or cancelled), apart from `acted`: one that didn't act but worked
   * is quiet use. `guild` is the event's own server (null in a DM, for a schedule, and for an agent's turn or tool call
   * started from neither). A preview's run is never recorded here (preview_runs).
   *
   * With it, in the same statement, the event as its handler got it (bot_event_payloads, src/ops/heal.ts
   * `capturePayload`): always when it failed, and for the first SUCCESS_SAMPLE_PER_DAY of the bot's successful events
   * of that kind and name each UTC day. Events of a bot run one at a time, so the count is not raced.
   */
  private async record(version: BotVersion, event: BotEvent, outcome: EventOutcome, acted: boolean, worked: boolean) {
    const { db, node, analytics } = this.options;
    const eventName = event.kind === "command" ? commandPath(event) : event.kind === "tool" || event.kind === "page" || event.kind === "schedule" || event.kind === "webhook" ? event.name : event.kind === "interaction" ? event.customId : event.kind === "agent" ? event.agent.name
      : event.kind === "reaction" ? `${event.action} ${event.emoji}` : event.kind === "member" || event.kind === "voice" ? event.action
      : event.kind === "messageDeleted" ? `${event.messages.length}` : event.kind === "audit" ? event.entry.action : event.kind === "boost" ? `${event.boost.count}`
      // A presence event's: "offline", "online", or "status" (its custom status changed).
      : event.kind === "presence" ? (event.presence.status === "offline" ? "offline" : event.presence.customStatus !== event.before.customStatus ? "status" : "online")
      : event.kind === "twitch" ? `${event.action} ${event.streamer.login}`
      // An ER:LC event's: how many log entries it brought.
      : event.kind === "erlc" ? `${event.entries.length}` : null;
    const userId = event.user?.id ?? null;
    const userName = event.user?.name ?? null;
    const guild = event.guild ?? null;
    const userChose = eventChosen(event);
    const sampleCache = this.options.payloadSampledDay;
    const sampleKey = sampleCache ? `${event.bot}\n${event.kind}\n${eventName ?? ""}` : "";
    const todayUtc = sampleCache ? new Date().toISOString().slice(0, 10) : "";
    const cachedSample = sampleCache?.get(sampleKey);
    const skipPayloadSample = Boolean(
      outcome.ok && sampleCache && cachedSample && cachedSample.day === todayUtc && cachedSample.count >= SUCCESS_SAMPLE_PER_DAY,
    );
    let inserted: { id: string | number; at: Date } | undefined;
    if (skipPayloadSample) {
      const { rows } = await db.query<{ id: string | number; at: Date }>(`
        insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, cpu_ms, node, name, user_id, user_name, channel, acted, guild, worked, user_chose)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) returning id, at`,
        [event.bot, version.version, event.kind, outcome.ok, outcome.reason ?? null, outcome.error ?? null, outcome.wallMs, outcome.cpuMs ?? null, node,
          eventName, userId, userName, event.channel, acted, guild, worked, userChose]);
      inserted = rows[0];
    } else {
      const { rows } = await db.query<{ id: string | number; at: Date; captured_count?: number }>(`
        with e as (
          insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, cpu_ms, node, name, user_id, user_name, channel, acted, guild, worked, user_chose)
          values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $19) returning id, bot, kind, name, ok, at
        ), captured as (
          insert into bot_event_payloads (event_id, bot, kind, name, ok, payload, at)
          select e.id, e.bot, e.kind, e.name, e.ok, $17::jsonb, e.at from e
          where not e.ok or (select count(*) from bot_event_payloads s where s.bot = e.bot and s.kind = e.kind and s.name is not distinct from e.name and s.ok
            and s.at >= (now() at time zone 'utc')::date at time zone 'utc') < $18
          returning 1
        )
        select e.id, e.at, (select count(*)::int from captured) as captured_count from e`,
        [event.bot, version.version, event.kind, outcome.ok, outcome.reason ?? null, outcome.error ?? null, outcome.wallMs, outcome.cpuMs ?? null, node,
          eventName, userId, userName, event.channel, acted, guild, worked,
          JSON.stringify(capturePayload(event)), SUCCESS_SAMPLE_PER_DAY, userChose]);
      inserted = rows[0];
      if (outcome.ok && sampleCache && inserted) {
        const captured = Number(rows[0]?.captured_count ?? 1);
        const nextCount = captured === 0
          ? SUCCESS_SAMPLE_PER_DAY
          : (cachedSample && cachedSample.day === todayUtc ? cachedSample.count + 1 : 1);
        if (sampleCache.has(sampleKey)) sampleCache.delete(sampleKey);
        else if (sampleCache.size >= 4_096) {
          const oldest = sampleCache.keys().next().value;
          if (oldest !== undefined) sampleCache.delete(oldest);
        }
        sampleCache.set(sampleKey, { day: todayUtc, count: nextCount });
      }
    }
    if (analytics && inserted) {
      analytics.recordBotEvent({
        id: inserted.id,
        bot: event.bot,
        version: version.version,
        kind: event.kind,
        name: eventName,
        guild,
        channel: event.channel,
        user_id: userId,
        user_name: userName,
        ok: outcome.ok,
        reason: outcome.reason ?? null,
        wall_ms: outcome.wallMs,
        cpu_ms: outcome.cpuMs ?? null,
        error: outcome.error ?? null,
        node,
        acted,
        worked,
        user_chose: userChose,
        at: inserted.at ?? new Date(),
      });
    }
    if (!outcome.logs.length) return;
    const id = inserted.id;
    const { rows: logRows } = await db.query<{ id: string | number; level: string; message: string; at: Date }>(`
      insert into bot_logs (bot, event_id, level, message, at)
      select $1, $2, level, message, to_timestamp(at / 1000.0) from jsonb_to_recordset($3::jsonb) as l(level text, message text, at double precision)
      returning id, level, message, at`,
      [event.bot, id, JSON.stringify(outcome.logs)]);
    if (analytics && logRows.length) {
      analytics.recordBotLogs(logRows.map(row => ({
        id: row.id,
        bot: event.bot,
        event_id: id,
        level: row.level,
        message: row.message,
        at: row.at,
      })));
    }
    const written = (this.untrimmed.get(event.bot) ?? LOGS_TRIM_EVERY) + outcome.logs.length;
    if (written < LOGS_TRIM_EVERY) { this.untrimmed.set(event.bot, written); return; }
    this.untrimmed.set(event.bot, 0);
    await db.query(`
      delete from bot_logs where bot = $1 and id < (select id from bot_logs where bot = $1 order by id desc offset $2 limit 1)`, [event.bot, LOGS_PER_BOT - 1]);
  }
}
