/**
 * Pure Cloudflare Workers Discord Voice v2 coordinator.
 *
 * Bridges stateless `camel-bots-worker` requests + Durable Object Discord Gateways
 * (`SharedGatewayDO` / `AppGatewayPoolDO`) with the isolated `camel-bots-voice` Cloudflare Container
 * (`VoiceContainerDO`, 1 container per active guild, $0 idle).
 *
 * Zero `@discordjs/voice`, zero `werift`, zero `@snazzah/davey`, zero `minimp3-wasm`, zero `opusscript`.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Db } from "../../src/db.ts";
import { transaction } from "../../src/db.ts";
import {
  DiscordApiError,
  HostError,
  Permissions,
  botPermissions,
  grantUrl,
  isSnowflake,
  person,
  sharedAppPermissions,
  type BotDirectory,
  type DiscordRest,
  type RawMember,
  type RawUser,
} from "../../src/discord/index.ts";
import { channelPermissions, type RawOverwrite, type RawRole } from "../../src/discord/reach.ts";
import { lockPublicBot, publicServers, requirePublicCapability } from "../../src/discord/public-consent.ts";
import type { BotEvent, BotManifest, HandlerName, Snowflake, VoiceAudioState, VoiceRecording } from "../../src/types.ts";
import { CamelRun, CamelRunError } from "../../src/app/camelrun.ts";
import {
  BUILDER_BUCKET,
  botCreditNow,
  creditError,
  creditRefused,
  noteCreditRefusal,
  type EndUserCredits,
} from "../../src/app/credits.ts";
import type { BotAgents } from "../../src/app/agents.ts";
import { callVoice, DEFAULT_VOICE } from "../../src/shared/voices.ts";
import { addressNames, names, RECORDING, recordOptions, transcriptionPrompt, type VoiceJoinOptions } from "../../src/app/voice-options.ts";
import { limitHit } from "../../src/ops/limit-hits.ts";
import { aiBack, botAiRefusalFor, listenUsed, voicePreviewsUsed } from "../../src/app/ai-back.ts";
import { recordVoiceTurnSpend, settleVoiceSession, type VoiceSpendDeps } from "../../src/app/voice-v2/spend.ts";
import type { AnalyticsSink } from "../../src/analytics/index.ts";
import type { R2ObjectStore } from "../../src/storage/r2-object-store.ts";
import { appPoolIndex, DEFAULT_POOL_COUNT } from "./app-gateway-pool-do.ts";
import {
  DEFAULT_GATEWAY_APP_BUCKETS,
  GatewayOp,
  appBucketName,
  sharedBucketName,
  type FetcherLike,
} from "./gateway-protocol.ts";
import type {
  DurableObjectNamespaceLike,
  WorkerEnv,
  WorkerVoiceProxy,
} from "./worker-node.ts";

const VOICE_CHANNEL = 2;
const VOICE_NEEDS: ReadonlyArray<readonly [bigint, string]> = [
  [Permissions.VIEW_CHANNEL, "View Channel"],
  [Permissions.CONNECT, "Connect"],
  [Permissions.SPEAK, "Speak"],
  [Permissions.SEND_MESSAGES, "Send Messages"],
];
const AUTO_JOIN_HOLD_SECS = 10 * 60;
const RECORDING_PREFIX = (id: string) => `voice-v2/${id}/`;

const ENDED_REASONS: Record<string, string> = {
  requested: "it was asked to leave",
  empty: "nobody else was in the channel",
  idle: "nobody spoke for a while",
  max_duration: "the call reached its longest length",
  budget: "the bot's AI budget for today ran out",
  kicked: "the bot was disconnected from the channel",
  credentials: "Discord stopped taking the bot's voice connection",
  error: "the voice connection failed",
};

const VALID_END_REASONS = new Set(Object.keys(ENDED_REASONS));

function normalizeEndReason(raw: unknown): string {
  return typeof raw === "string" && VALID_END_REASONS.has(raw) ? raw : "error";
}

/**
 * A `voice_calls` row (`c`) that is permanently dead and must not block joins, auto-join, or listing:
 * 1. Any `joining` row older than 2 minutes (a Worker join finishes within ~30s; `cf-worker` may hold a
 *    `nodes` heartbeat from unrelated requests, so `joining` expiry cannot depend on `nodes`).
 * 2. Any `live` `cf-worker` row whose `updated_at` is older than 90 minutes (conservative 3× backstop
 *    past the 30-minute `maxMinutes` call limit; active turn/utterance/usage events touch `updated_at`).
 * 3. Any row belonging to a non-`cf-worker` legacy node whose `nodes` lease has expired (e.g. pre-cutover
 *    EC2 `ip-10-78-...` rows left in `joining` or `live` state, whether `v2` is true or false).
 */
export function staleWorkerVoiceCall(nodeParam: string): string {
  return `((c.state = 'joining' and c.updated_at < now() - interval '2 minutes')
  or (c.state = 'live' and c.node = ${nodeParam} and c.updated_at < now() - interval '90 minutes')
  or (c.node is distinct from ${nodeParam}
    and not exists (select 1 from nodes n where n.node = c.node and n.expires_at > now())))`;
}

/** Mirrors `joinsByItself` in `src/app/voice.ts` without pulling Node-only voice dependencies into Workers. */
export function joinsByItself(
  manifest: { listen?: boolean; speak?: boolean; autoJoin?: boolean | string[] } | null | undefined,
  channel: Snowflake,
): boolean {
  if (!manifest || manifest.listen !== true) return false;
  const auto = manifest.autoJoin ?? false;
  return Array.isArray(auto) ? auto.includes(channel) : auto === true;
}

class ConsentRefusedError extends HostError {}

/** Isolate-local dedupe for concurrent human `VOICE_STATE_UPDATE` auto-join attempts on `(app, guild)`. */
const isolateAutoJoining = new Set<string>();

function idleHeldMessage(reason: string): string {
  return (
    `camel ended the bot's last call in that voice channel because ${ENDED_REASONS[reason] ?? "nobody used it"}, so its code doesn't join it again ` +
    "until a person comes into the channel or asks (a command, a message). Don't rejoin on a schedule: catch this, or use the manifest's autoJoin"
  );
}

function listed(items: string[]): string {
  return items.length <= 1 ? items[0] ?? "" : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function plainName(name: string): string {
  return name.replace(/[@#<>*_~`|\\]/g, "").slice(0, 80) || "This bot";
}

function noticeText(name: string, speak: boolean, records = false): string {
  const stored = records
    ? "Audio is not stored unless camel says here that it is recording."
    : speak
      ? "Audio is not stored."
      : "Audio is not stored; only the text goes to the bot.";
  return speak
    ? `**${plainName(name)}** is listening, transcribing speech and may speak in this channel. ${stored}`
    : `**${plainName(name)}** is listening and transcribing speech in this channel. ${stored}`;
}

function recordingNotice(name: string, maxMinutes: number): string {
  return (
    `**${plainName(name)}** is recording this voice channel now: everyone's voice here is saved as audio (for up to ${maxMinutes} minutes), ` +
    "and the bot's owner decides what is done with it. Leave the channel if you don't want to be recorded."
  );
}

const RECORDING_REMINDER_TEXT =
  "This call is being recorded. Everyone's voice here is saved as audio. Leave the channel if you don't want to be recorded.";

function sanitizeSpeakerName(rawName: unknown): string {
  if (typeof rawName !== "string") return "";
  return rawName.replace(/[\[\]\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
}

function memberDisplayName(member: unknown): string {
  if (!member || typeof member !== "object") return "";
  const m = member as { nick?: unknown; user?: { global_name?: unknown; username?: unknown } };
  const raw =
    (typeof m.nick === "string" && m.nick) ||
    (typeof m.user?.global_name === "string" && m.user.global_name) ||
    (typeof m.user?.username === "string" && m.user.username) ||
    "";
  return sanitizeSpeakerName(raw);
}

export interface VoiceOccupantSeed {
  userId: Snowflake;
  channelId?: Snowflake;
  name?: string;
  bot?: boolean;
}

interface WireRecordedFile {
  name: string;
  contentType?: string;
  bytes?: number;
  seconds: number;
  speakerId?: string;
  data: Uint8Array | { voiceBytes: string } | { type: "Buffer"; data: number[] } | string;
}

interface WireRecorded {
  files: WireRecordedFile[];
  seconds: number;
  reason?: "stopped" | "max_duration" | "max_size";
  callEnded?: boolean;
}

function decodeWireBytes(raw: WireRecordedFile["data"]): Uint8Array {
  if (raw instanceof Uint8Array) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (typeof raw === "string") {
    return new Uint8Array(Buffer.from(raw, "base64"));
  }
  if (raw && typeof raw === "object") {
    if ("voiceBytes" in raw && typeof raw.voiceBytes === "string") {
      return new Uint8Array(Buffer.from(raw.voiceBytes, "base64"));
    }
    if ("type" in raw && raw.type === "Buffer" && "data" in raw && Array.isArray(raw.data)) {
      return Uint8Array.from(raw.data);
    }
  }
  return new Uint8Array(0);
}

function buildRealtimePersona(input: {
  name: string;
  description: string | null;
  instructions: string | null;
  style?: string;
  agent: string | null;
  agentToken?: string | null;
  abilities?: string[];
  wakeWords?: string[];
}): { agent: string | null; agentToken?: string; instructions: string; names?: string[] } {
  const name = input.name.replace(/[-_]+/g, " ");
  const about = input.description ? `: ${input.description}` : "";
  const how = input.style ? `How you speak: ${input.style}` : "";
  const names = input.wakeWords?.length ? { names: addressNames(input.name, input.wakeWords).slice(0, 20) } : {};
  if (!input.agent) {
    const instructions = [`You are ${name}, a Discord bot${about}.`, input.instructions ?? "", how]
      .filter(Boolean)
      .join("\n\n")
      .slice(0, 8_000);
    return { agent: null, instructions, ...names };
  }
  const who = `You are the voice of ${name}, a Discord bot${about}. You speak as ${name}${input.instructions ? ", in its character:" : "."}`;
  const abilities = input.abilities?.length
    ? [
        `${name}'s agent (ask_agent) is its brain and does the work behind your voice. It can:`,
        ...input.abilities.map((ability) => `- ${ability}`),
        "Ask it whenever a request touches any of these, and for any fact you would otherwise guess.",
      ].join("\n")
    : "";
  const room = 8_000 - [who, abilities, how].join("\n\n\n\n").length;
  const character = (input.instructions ?? "").slice(0, Math.max(0, room));
  return {
    agent: input.agent,
    ...(input.agentToken ? { agentToken: input.agentToken } : {}),
    instructions: [who, character, abilities, how].filter(Boolean).join("\n\n").slice(0, 8_000),
    ...names,
  };
}

function serializeVoicePayload(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof Uint8Array) {
      return { voiceBytes: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString("base64") };
    }
    return item;
  });
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function parsePositiveInt(raw: string | undefined, fallback: number, max = 64): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
}

function sharedShardForGuild(guild: Snowflake, shardCount: number): number {
  if (shardCount <= 1) return 0;
  try {
    return Number((BigInt(guild) >> 22n) % BigInt(shardCount));
  } catch {
    return 0;
  }
}

export async function sendGatewayVoiceState(
  env: Pick<
    WorkerEnv,
    | "SHARED_GATEWAY"
    | "APP_GATEWAY_POOL"
    | "GATEWAY_CONTROL"
    | "SHARED_GATEWAY_BACKEND"
    | "APP_GATEWAY_BACKEND"
    | "GATEWAY_APP_BUCKETS"
    | "INTERNAL_SECRET"
    | "SHARED_SHARD_COUNT"
    | "APP_GATEWAY_POOLS"
    | "APP_POOL_COUNT"
  >,
  sharedAppId: Snowflake,
  app: Snowflake,
  guild: Snowflake,
  channelId: Snowflake | null,
  speak: boolean,
): Promise<boolean> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;
  const payload = {
    guild_id: guild,
    channel_id: channelId,
    self_mute: channelId ? !speak : false,
    self_deaf: false,
  };

  if (app === sharedAppId) {
    const useWf = Boolean(env.GATEWAY_CONTROL) && (env.SHARED_GATEWAY_BACKEND === "workflow" || !env.SHARED_GATEWAY);
    const ns = useWf ? env.GATEWAY_CONTROL : env.SHARED_GATEWAY;
    if (!ns) return false;
    const shardCount = parsePositiveInt(env.SHARED_SHARD_COUNT, 1, 64);
    const shardId = sharedShardForGuild(guild, shardCount);
    const stub = ns.get(ns.idFromName(sharedBucketName(shardId)));
    const res = await stub
      .fetch("https://gateway.internal/command", {
        method: "POST",
        headers,
        body: JSON.stringify({ op: GatewayOp.VOICE_STATE_UPDATE, d: payload }),
      })
      .catch(() => null);
    return Boolean(res?.ok);
  }

  const useWfApps = Boolean(env.GATEWAY_CONTROL) && (env.APP_GATEWAY_BACKEND === "workflow" || !env.APP_GATEWAY_POOL);
  if (useWfApps && env.GATEWAY_CONTROL) {
    const bucketCount = parsePositiveInt(env.GATEWAY_APP_BUCKETS, DEFAULT_GATEWAY_APP_BUCKETS, 256);
    const stub = env.GATEWAY_CONTROL.get(env.GATEWAY_CONTROL.idFromName(appBucketName(app, bucketCount)));
    const res = await stub
      .fetch("https://gateway.internal/command", {
        method: "POST",
        headers,
        body: JSON.stringify({ applicationId: app, op: GatewayOp.VOICE_STATE_UPDATE, d: payload }),
      })
      .catch(() => null);
    return Boolean(res?.ok);
  }

  if (!env.APP_GATEWAY_POOL) return false;
  const poolCount = parsePositiveInt(env.APP_GATEWAY_POOLS ?? env.APP_POOL_COUNT, DEFAULT_POOL_COUNT, 64);
  const poolIndex = appPoolIndex(app, poolCount);
  const stub = env.APP_GATEWAY_POOL.get(env.APP_GATEWAY_POOL.idFromName(`app-pool-${poolIndex}`));
  const res = await stub
    .fetch("https://gateway.internal/command", {
      method: "POST",
      headers,
      body: JSON.stringify({ applicationId: app, op: GatewayOp.VOICE_STATE_UPDATE, d: payload }),
    })
    .catch(() => null);
  return Boolean(res?.ok);
}

/**
 * Fetches a fresh, authoritative voice channel occupant snapshot from the owning Gateway's stateful
 * `VoiceStates`. Returns `null` when the guild is not seeded by `GUILD_CREATE` or the gateway cannot answer.
 */
export async function fetchGatewayVoiceOccupants(
  env: Pick<
    WorkerEnv,
    | "SHARED_GATEWAY"
    | "APP_GATEWAY_POOL"
    | "GATEWAY_CONTROL"
    | "SHARED_GATEWAY_BACKEND"
    | "APP_GATEWAY_BACKEND"
    | "GATEWAY_APP_BUCKETS"
    | "INTERNAL_SECRET"
    | "SHARED_SHARD_COUNT"
    | "APP_GATEWAY_POOLS"
    | "APP_POOL_COUNT"
  >,
  sharedAppId: Snowflake,
  app: Snowflake,
  guild: Snowflake,
  channel: Snowflake,
): Promise<VoiceOccupantSeed[] | null> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.INTERNAL_SECRET) headers["x-internal-secret"] = env.INTERNAL_SECRET;

  let res: Response | null = null;
  if (app === sharedAppId) {
    const useWf = Boolean(env.GATEWAY_CONTROL) && (env.SHARED_GATEWAY_BACKEND === "workflow" || !env.SHARED_GATEWAY);
    const ns = useWf ? env.GATEWAY_CONTROL : env.SHARED_GATEWAY;
    if (!ns) return null;
    const shardCount = parsePositiveInt(env.SHARED_SHARD_COUNT, 1, 64);
    const shardId = sharedShardForGuild(guild, shardCount);
    const stub = ns.get(ns.idFromName(sharedBucketName(shardId)));
    res = await stub
      .fetch("https://gateway.internal/voice/occupants", {
        method: "POST",
        headers,
        body: JSON.stringify({ guild, channel }),
      })
      .catch(() => null);
  } else {
    const useWfApps = Boolean(env.GATEWAY_CONTROL) && (env.APP_GATEWAY_BACKEND === "workflow" || !env.APP_GATEWAY_POOL);
    if (useWfApps && env.GATEWAY_CONTROL) {
      const bucketCount = parsePositiveInt(env.GATEWAY_APP_BUCKETS, DEFAULT_GATEWAY_APP_BUCKETS, 256);
      const stub = env.GATEWAY_CONTROL.get(env.GATEWAY_CONTROL.idFromName(appBucketName(app, bucketCount)));
      res = await stub
        .fetch("https://gateway.internal/voice/occupants", {
          method: "POST",
          headers,
          body: JSON.stringify({ applicationId: app, guild, channel }),
        })
        .catch(() => null);
    } else {
      if (!env.APP_GATEWAY_POOL) return null;
      const poolCount = parsePositiveInt(env.APP_GATEWAY_POOLS ?? env.APP_POOL_COUNT, DEFAULT_POOL_COUNT, 64);
      const poolIndex = appPoolIndex(app, poolCount);
      const stub = env.APP_GATEWAY_POOL.get(env.APP_GATEWAY_POOL.idFromName(`app-pool-${poolIndex}`));
      res = await stub
        .fetch("https://gateway.internal/voice/occupants", {
          method: "POST",
          headers,
          body: JSON.stringify({ applicationId: app, guild, channel }),
        })
        .catch(() => null);
    }
  }

  if (!res?.ok) return null;
  const parsed = (await res.json().catch(() => null)) as {
    ok?: unknown;
    complete?: unknown;
    occupants?: unknown;
  } | null;
  if (!parsed || parsed.ok !== true || parsed.complete !== true || !Array.isArray(parsed.occupants)) {
    return null;
  }
  const valid: VoiceOccupantSeed[] = [];
  for (const item of parsed.occupants) {
    if (!item || typeof item !== "object") continue;
    const occ = item as { userId?: unknown; channelId?: unknown; name?: unknown; bot?: unknown };
    if (typeof occ.userId !== "string" || !isSnowflake(occ.userId)) continue;
    valid.push({
      userId: occ.userId,
      channelId: typeof occ.channelId === "string" && isSnowflake(occ.channelId) ? occ.channelId : channel,
      ...(typeof occ.name === "string" && occ.name ? { name: occ.name } : {}),
      ...(typeof occ.bot === "boolean" ? { bot: occ.bot } : {}),
    });
  }
  return valid;
}

interface VoiceCallRow {
  app: Snowflake;
  guild: Snowflake;
  bot: string;
  channel: Snowflake;
  state: "joining" | "live";
  session: string | null;
  speak: boolean;
  options: VoiceJoinOptions & { voice?: string | { provider?: string; id?: string }; rejoined?: boolean };
  created_at: Date;
  v2: boolean;
  recording?: string | null;
  realtime?: boolean;
}

interface VoiceChannelRaw {
  guild_id?: Snowflake;
  type?: number;
  name?: string;
  permission_overwrites?: RawOverwrite[];
}

export interface WorkerVoiceDeps {
  voiceService: FetcherLike;
  env: WorkerEnv;
  db: Db;
  directory: BotDirectory;
  restOf: (bot: string) => Promise<Pick<DiscordRest, "get" | "post">>;
  camelRun: CamelRun;
  publicUrl: string;
  sharedAppId: Snowflake;
  credits?: EndUserCredits;
  agents?: BotAgents;
  blobsStore?: R2ObjectStore;
  analytics?: AnalyticsSink;
  nodeName?: string;
  accept?: (key: string, events: BotEvent[]) => Promise<unknown>;
  released?: (bot: string) => Promise<{ manifest: BotManifest; handlers?: HandlerName[] } | null>;
}

export interface WorkerVoiceController extends WorkerVoiceProxy {
  leave(bot: string, guild: string | null, options?: { hold?: boolean }): Promise<{ left: boolean }>;
  maybeAutoJoinVoice(
    app: Snowflake,
    data: unknown,
    options?: {
      hasActiveCall?: boolean;
      botUserId?: Snowflake;
      occupants?: VoiceOccupantSeed[];
      occupantsComplete?: boolean;
    },
  ): Promise<boolean>;
  handleCallback(body: Record<string, unknown>): Promise<{ ok: boolean }>;
  handleWebhook(request: Request): Promise<Response>;
  sweepRecordings(): Promise<number>;
  released(
    bot: string,
    manifest: { listen?: boolean; speak?: boolean; wakeWords?: string[]; recordVoice?: boolean },
  ): Promise<void>;
  identified(appId: Snowflake, guilds?: (guild: Snowflake) => boolean): Promise<void>;
}

function verifyCamelRunWebhook(body: string, headers: Headers, secret: string, now = Date.now()): boolean {
  const v2Sig = headers.get("x-camelrun-signature");
  if (!v2Sig || !secret) return false;
  const parts = Object.fromEntries(v2Sig.split(",").map((p) => p.trim().split("=", 2)));
  const ts = parts.t;
  const sig = parts.v1;
  if (!ts || !sig || !/^\d+$/.test(ts) || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  if (Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${ts}.${body}`).digest();
  const given = Buffer.from(sig, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Full pure-Workers Discord Voice v2 controller backed by `env.VOICE_SERVICE` (`camel-bots-voice`
 * Cloudflare Containers), Hyperdrive Postgres (`voice_calls` / `voice_recordings` / `voice_turns`),
 * R2 (`blobsStore`), CamelRun realtime voice, and DO Gateways (`SharedGatewayDO` / `AppGatewayPoolDO`).
 */
export function createWorkerVoice(deps: WorkerVoiceDeps): WorkerVoiceController {
  const {
    voiceService,
    env,
    db,
    directory,
    restOf,
    camelRun,
    publicUrl,
    sharedAppId,
    credits,
    agents,
    blobsStore,
    analytics,
    nodeName = "cf-worker",
    accept,
    released,
  } = deps;
  /** When `subject`'s AI comes back (src/app/ai-back.ts), for a refusal's words: the day's, the month's or a plan's. */
  const backFor = (subject: string) => aiBack(db, subject, credits?.isMonthlyCovered?.(subject) === true);

  const voiceHeaders = (guild: string): Record<string, string> => ({
    "content-type": "application/json",
    "x-voice-guild-id": guild,
    ...(env.INTERNAL_SECRET ? { "x-internal-secret": env.INTERNAL_SECRET } : {}),
  });

  /**
   * camelRun's end of a call. A failure is logged as the Node process logs it (`voice_v2_end_failed`) and answered
   * false: the caller keeps the voice_calls row then, so camelRun's session, still live and billing, is not forgotten
   * (a later leave, lost or the joining sweep ends it; camelRun's own max_duration is the backstop). Never swallowed.
   */
  const endCamelRunCall = async (call: Pick<VoiceCallRow, "bot" | "guild">, session: string, reason: string): Promise<boolean> => {
    try {
      await camelRun.endVoiceCall(session, reason);
      return true;
    } catch (error) {
      console.error(JSON.stringify({ type: "voice_v2_end_failed", bot: call.bot, guild: call.guild, session, reason, error: (error as Error).message?.slice(0, 300) ?? String(error) }));
      return false;
    }
  };

  /** The gateway's leave of the channel; a failure is logged as the Node process logs it (`voice_v2_gateway_leave_failed`), never swallowed. */
  const leaveGatewayChannel = async (call: Pick<VoiceCallRow, "app" | "guild" | "bot">): Promise<void> => {
    const sent = await sendGatewayVoiceState(env, sharedAppId, call.app, call.guild, null, false).catch((error: unknown) => {
      console.error(JSON.stringify({ type: "voice_v2_gateway_leave_failed", bot: call.bot, guild: call.guild, error: (error as Error).message?.slice(0, 300) ?? String(error) }));
      return true;
    });
    if (!sent) console.log(JSON.stringify({ type: "voice_v2_gateway_leave_failed", bot: call.bot, guild: call.guild }));
  };

  const voicePost = async <T = unknown>(
    path: string,
    guild: string,
    payload: unknown,
  ): Promise<T> => {
    const response = await voiceService.fetch(`https://voice.internal${path}`, {
      method: "POST",
      headers: voiceHeaders(guild),
      body: serializeVoicePayload(payload),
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
      throw new HostError(msg);
    }
    return (parsed && "result" in parsed ? parsed.result : parsed) as T;
  };

  const voiceRpc = async <T = unknown>(
    call: Pick<VoiceCallRow, "session" | "app" | "guild">,
    command: Record<string, unknown>,
  ): Promise<T> => {
    if (!call.session) throw new HostError("The voice call is still connecting; try again");
    return voicePost<T>("/voice/v2/rpc", call.guild, {
      session: call.session,
      app: call.app,
      guild: call.guild,
      command,
    });
  };

  const recordingReminderAt = new Map<string, number>();

  const touchVoiceCall = async (session: string): Promise<void> => {
    await db
      .query("update voice_calls set updated_at = now() where session = $1 and state = 'live'", [session])
      .catch(() => {});
  };

  const findCall = async (bot: string, guild: string | null, includeJoining = false): Promise<VoiceCallRow | undefined> => {
    if (guild !== null && !isSnowflake(guild)) throw new HostError("guild must be a server's id");
    const { rows } = await db.query<VoiceCallRow>(
      `select app, guild, bot, channel, state, session, speak, options, created_at, v2, recording, realtime
       from voice_calls c
       where c.bot = $1 and ($2::text is null or c.guild = $2)
         and ($3 or (c.state = 'live' and not (${staleWorkerVoiceCall("$4")})))`,
      [bot, guild, includeJoining, nodeName],
    );
    if (rows.length > 1) throw new HostError("The bot is in voice in more than one server: pass the server's id");
    return rows[0];
  };

  const recordAutoJoinHold = async (bot: string, guild: Snowflake, reason: string): Promise<void> => {
    await db
      .query(
        `insert into voice_auto_join_holds (bot, guild, until, reason) values ($1, $2, now() + $3 * interval '1 second', $4)
         on conflict (bot, guild) do update set until = excluded.until, reason = excluded.reason`,
        [bot, guild, AUTO_JOIN_HOLD_SECS, reason],
      )
      .catch((error: unknown) =>
        console.error(
          JSON.stringify({
            type: "voice_hold_failed",
            bot,
            guild,
            reason,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
  };

  const recordIdleHold = async (bot: string, guild: Snowflake, channel: Snowflake, reason: string): Promise<void> => {
    if (reason !== "empty" && reason !== "idle") return;
    await db
      .query(
        `insert into voice_idle_holds (bot, guild, channel, reason, at) values ($1, $2, $3, $4, now())
         on conflict (bot, guild) do update set channel = excluded.channel, reason = excluded.reason, at = now()`,
        [bot, guild, channel, reason],
      )
      .catch((error: unknown) =>
        console.error(
          JSON.stringify({
            type: "voice_idle_hold_failed",
            bot,
            guild,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
    await recordAutoJoinHold(bot, guild, reason);
  };

  const recordBotLog = async (bot: string, level: "info" | "warn", message: string): Promise<void> => {
    await db
      .query<{ id: string | number; at: Date }>(
        "insert into bot_logs (bot, event_id, level, message, at) values ($1, 0, $2, $3, now()) returning id, at",
        [bot, level, message],
      )
      .then((result) => {
        const row = result?.rows?.[0];
        if (analytics && row) {
          analytics.recordBotLog({ id: row.id, bot, event_id: 0, level, message, at: row.at ?? new Date() });
        }
      })
      .catch((error: unknown) =>
        console.error(
          JSON.stringify({
            type: "voice_log_failed",
            bot,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
  };

  const liveCall = async (bot: string, guild: string | null, requireSpeak = false): Promise<VoiceCallRow> => {
    const call = await findCall(bot, guild, false);
    if (!call) throw new HostError("The bot isn't in a voice channel there: ctx.voice.join first");
    if (requireSpeak && !call.speak) {
      throw new HostError("The bot joined that call to listen only: speaking needs `speak: true` in the manifest");
    }
    return call;
  };

  const savedBotVoice = async (bot: string): Promise<string> => {
    const { rows: [row] } = await db.query<{ voice: string | null }>("select voice from app_bots where bot = $1", [bot]);
    return row?.voice || DEFAULT_VOICE;
  };

  const lackingPermissions = async (
    rest: Pick<DiscordRest, "get" | "post">,
    guild: Snowflake,
    channel: VoiceChannelRaw,
    speak: boolean,
  ): Promise<{ botUserId: Snowflake; lacking: string[] }> => {
    const me = await rest.get<{ id: Snowflake }>("/users/@me");
    try {
      const [roles, member] = await Promise.all([
        rest.get<RawRole[]>(`/guilds/${guild}/roles`),
        rest.get<{ roles: Snowflake[] }>(`/guilds/${guild}/members/${me.id}`),
      ]);
      const allowed = channelPermissions(
        guild,
        roles,
        { id: me.id, roles: member.roles },
        channel.permission_overwrites ?? [],
      );
      const lacking = VOICE_NEEDS
        .filter(([bit]) => speak || bit !== Permissions.SPEAK)
        .filter(([bit]) => !(allowed & bit))
        .map(([, name]) => name);
      return { botUserId: me.id, lacking };
    } catch {
      return { botUserId: me.id, lacking: [] };
    }
  };

  const recordingRow = async (bot: string, id: string) => {
    const { rows: [row] } = await db.query<{ state: string; expires_at: Date; guild: string }>(
      "select state, expires_at, guild from voice_recordings where id = $1 and bot = $2",
      [id, bot],
    );
    return row;
  };

  const getRecording = async (bot: string, id: string): Promise<VoiceRecording> => {
    const row = await recordingRow(bot, id);
    if (row?.state === "recording") throw new HostError("That recording is still going: ctx.voice.record.stop() first");
    if (row?.state !== "ready" || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new HostError("That recording's files are gone");
    }
    if (!blobsStore) throw new HostError("Recording storage is not configured");
    const manifest = await blobsStore.get(RECORDING_PREFIX(id) + "manifest.json");
    if (!manifest) throw new HostError("That recording's files are gone");
    return JSON.parse(Buffer.from(manifest).toString("utf8")) as VoiceRecording;
  };

  const deleteRecording = async (bot: string, id: string): Promise<{ deleted: boolean }> => {
    const row = await recordingRow(bot, id);
    if (!row) return { deleted: false };
    if (row.state === "recording") throw new HostError("That recording is still going: ctx.voice.record.stop() first");
    if (blobsStore) {
      for await (const { key } of blobsStore.list(RECORDING_PREFIX(id))) {
        await blobsStore.delete(key);
      }
    }
    await db.query("delete from voice_recordings where id = $1 and bot = $2", [id, bot]);
    return { deleted: true };
  };

  const markRecordingFailed = async (id: string, session?: string | null): Promise<void> => {
    await db
      .query(
        `update voice_recordings
         set state = 'failed', ended_at = now(),
             expires_at = coalesce(expires_at, now() + $2 * interval '1 day')
         where id = $1 and state = 'recording'`,
        [id, RECORDING.retentionDays],
      )
      .catch(() => {});
    if (session) {
      await db
        .query("update voice_calls set recording = null where session = $1 and recording = $2", [session, id])
        .catch(() => {});
    }
  };

  const saveRecording = async (
    call: Pick<VoiceCallRow, "bot" | "guild" | "channel" | "session">,
    id: string,
    recorded: WireRecorded,
    callEnded = false,
    notify = true,
  ): Promise<VoiceRecording> => {
    const { rows: [row] } = await db.query<{
      id: string;
      tracks: "mixed" | "speakers";
      started_at: Date;
    }>("select id, tracks, started_at from voice_recordings where id = $1 and bot = $2", [id, call.bot]);
    if (!row) throw new HostError("The recording row is gone");
    if (!blobsStore) throw new HostError("Recording storage is not configured");
    const files = Array.isArray(recorded?.files) ? recorded.files : [];
    const decodedFiles = files.map((file) => {
      const bytes = decodeWireBytes(file.data);
      return {
        name: file.name,
        bytes,
        size: typeof file.bytes === "number" && Number.isFinite(file.bytes) ? file.bytes : bytes.byteLength,
        seconds: typeof file.seconds === "number" && Number.isFinite(file.seconds) ? file.seconds : 0,
        ...(file.speakerId ? { speaker: file.speakerId } : {}),
      };
    });
    const view: VoiceRecording = {
      id,
      guild: call.guild,
      channel: call.channel,
      tracks: row.tracks,
      seconds: typeof recorded?.seconds === "number" && Number.isFinite(recorded.seconds) ? recorded.seconds : 0,
      endedBy: callEnded
        ? "callEnded"
        : recorded?.reason === "max_duration"
          ? "maxMinutes"
          : recorded?.reason === "max_size"
            ? "maxSize"
            : "stopped",
      startedAt: new Date(row.started_at).getTime(),
      expiresAt: Date.now() + RECORDING.retentionDays * 86_400_000,
      files: decodedFiles.map((file) => ({
        name: file.name,
        contentType: "audio/ogg" as const,
        size: file.size,
        seconds: file.seconds,
        ...(file.speaker ? { speaker: file.speaker } : {}),
      })),
    };
    // Persist a durable retention deadline BEFORE uploading any R2 objects so partial uploads on failure are swept.
    await db.query(
      "update voice_recordings set expires_at = coalesce(expires_at, $2) where id = $1",
      [id, new Date(view.expiresAt)],
    );
    for (const file of decodedFiles) {
      await blobsStore.put(RECORDING_PREFIX(id) + file.name, file.bytes);
    }
    await blobsStore.put(RECORDING_PREFIX(id) + "manifest.json", Buffer.from(JSON.stringify(view)));
    await transaction(db, async (sql) => {
      await sql.query(
        "update voice_recordings set state = 'ready', ended_by = $2, ended_at = now(), expires_at = $3 where id = $1",
        [id, view.endedBy, new Date(view.expiresAt)],
      );
      if (call.session) {
        await sql.query("update voice_calls set recording = null where session = $1 and recording = $2", [
          call.session,
          id,
        ]);
      }
    });
    if (notify && accept) {
      await accept(`voice:recording:${id}`, [
        {
          kind: "recording",
          bot: call.bot,
          guild: view.guild,
          channel: view.channel,
          user: null,
          at: Date.now(),
          recording: view,
        },
      ]);
    }
    return view;
  };

  const recordStart: WorkerVoiceController["recordStart"] = async (bot, guild, given) => {
    const call = await liveCall(bot, guild, false);
    const { tracks, maxMinutes } = recordOptions(given);
    if (call.recording) throw new HostError("The bot is recording that call already");
    if (!call.session) throw new HostError("The voice call is still connecting; try again");
    const id = `v2r_${randomUUID()}`;
    const name = (await directory.bot(bot))?.name ?? "This bot";
    const rest = await restOf(bot);
    await rest.post(`/channels/${call.channel}/messages`, {
      body: { content: recordingNotice(name, maxMinutes), allowed_mentions: { parse: [] } },
    });
    const startedAt = Date.now();
    await transaction(db, async (sql) => {
      const claimed = await sql.query(
        "update voice_calls set recording = $2, updated_at = now() where session = $1 and recording is null",
        [call.session, id],
      );
      if (!claimed.rowCount) {
        const { rows: [current] } = await sql.query<{ recording: string | null }>(
          "select recording from voice_calls where session = $1",
          [call.session],
        );
        if (current?.recording) throw new HostError("The bot is recording that call already");
        throw new HostError("The voice call is ending");
      }
      await sql.query(
        `insert into voice_recordings (id, bot, guild, channel, session, tracks, max_minutes, started_at, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          call.bot,
          call.guild,
          call.channel,
          call.session,
          tracks,
          maxMinutes,
          new Date(startedAt),
          new Date(startedAt + RECORDING.retentionDays * 86_400_000),
        ],
      );
    });
    try {
      await voiceRpc(call, { op: "recordStart", startedAt, tracks, maxMinutes, maxBytes: RECORDING.maxBytes });
      return { id, guild: call.guild, channel: call.channel, tracks, maxMinutes };
    } catch (error) {
      await transaction(db, async (sql) => {
        await sql.query("update voice_calls set recording = null where session = $1 and recording = $2", [call.session, id]);
        await sql.query("delete from voice_recordings where id = $1", [id]);
      }).catch(() => {});
      throw error;
    }
  };

  const recordStop: WorkerVoiceController["recordStop"] = async (bot, guild) => {
    const call = await liveCall(bot, guild, false);
    if (!call.recording) throw new HostError("The bot isn't recording that call");
    const recorded = await voiceRpc<WireRecorded>(call, { op: "recordStop" });
    try {
      return await saveRecording(call, call.recording, recorded, false, false);
    } catch (error) {
      await markRecordingFailed(call.recording, call.session);
      throw error;
    }
  };

  const sweepRecordings = async (): Promise<number> => {
    const { rows } = await db.query<{ id: string }>(
      "select id from voice_recordings where starts_with(id, 'v2r_') and expires_at < now()",
    );
    let swept = 0;
    for (const { id } of rows) {
      if (blobsStore) {
        for await (const { key } of blobsStore.list(RECORDING_PREFIX(id))) {
          await blobsStore.delete(key);
        }
      }
      const deleted = await db.query("delete from voice_recordings where id = $1 and expires_at < now()", [id]);
      if (deleted.rowCount) swept++;
    }
    return swept;
  };

  const leave = async (bot: string, guild: string | null, { hold = true }: { hold?: boolean } = {}): Promise<{ left: boolean }> => {
    const call = await findCall(bot, guild, true);
    if (!call) return { left: false };
    if (hold) await recordAutoJoinHold(call.bot, call.guild, "left");
    // Tell camelRun `requested` BEFORE closing the media worker's WebRTC/WS peer, otherwise OpenAI/ElevenLabs
    // observes the abrupt peer close first and records the session as `reason = 'error'`.
    const isPending = Boolean(call.session?.startsWith("pending_"));
    const camelRunEnded = !call.session || isPending || (await endCamelRunCall(call, call.session, "requested"));
    const leaveRes = call.session
      ? await voiceRpc<{ left?: boolean; recording?: WireRecorded }>(call, { op: "leave", reason: "requested" }).catch(() => null)
      : null;
    if (call.recording) {
      if (leaveRes?.recording) {
        await saveRecording(call, call.recording, leaveRes.recording, true, true).catch(async (error: unknown) => {
          console.error(
            JSON.stringify({
              type: "voice_v2_recording_failed",
              bot: call.bot,
              guild: call.guild,
              session: call.session,
              error: error instanceof Error ? error.message.slice(0, 300) : String(error),
            }),
          );
          await markRecordingFailed(call.recording!, call.session);
        });
      } else {
        await markRecordingFailed(call.recording, call.session);
      }
    }
    await leaveGatewayChannel(call);
    if (!camelRunEnded) {
      // The row stays, as the Node process keeps its call: the next leave ends camelRun's session.
      throw new HostError("The voice call could not be ended with camelRun; try leaving again");
    }
    await db.query(
      "delete from voice_calls where app = $1 and guild = $2 and (session = $3 or ($3::text is null and session is null))",
      [call.app, call.guild, call.session],
    );
    return { left: true };
  };

  const join: WorkerVoiceController["join"] = async (bot, channel, joinOpts = {}) => {
      const {
        speak = false,
        options = {},
        wakeWords = [],
        unasked = false,
        records = false,
        occupants,
        callerUserId,
      } = joinOpts as {
        speak?: boolean;
        options?: VoiceJoinOptions;
        wakeWords?: string[];
        unasked?: boolean;
        records?: boolean;
        occupants?: VoiceOccupantSeed[];
        callerUserId?: Snowflake;
      };
      if (!isSnowflake(channel)) throw new HostError("channel must be a voice channel's id");
      if (unasked) {
        const { rows: [held] } = await db.query<{ reason: string }>(
          "select reason from voice_idle_holds where bot = $1 and channel = $2",
          [bot, channel],
        );
        if (held) throw new HostError(idleHeldMessage(held.reason));
      }
      const profile = await directory.bot(bot);
      if (!profile) throw new HostError("This bot has no Discord profile");
      const rest = await restOf(bot);
      const raw = await rest.get<VoiceChannelRaw>(`/channels/${channel}`).catch(() => null);
      if (!raw?.guild_id || !(await directory.botGuilds(bot)).includes(raw.guild_id)) {
        throw new HostError(`channel ${channel} isn't a voice channel in one of the bot's servers (or the bot can't see it)`);
      }
      if (raw.type !== VOICE_CHANNEL) {
        throw new HostError(`channel ${channel} isn't a voice channel: ctx.voice.join takes a voice channel's id`);
      }
      const guild = raw.guild_id;
      if (!profile.app) {
        const blocked = await db.query(
          `select 1 from bot_public_links l where l.bot = $1 and l.blocked_at is not null
           and (exists (select 1 from bot_public_servers s where s.bot = l.bot and s.guild = $2)
             or exists (select 1 from bot_public_blocks s where s.bot = l.bot and s.guild = $2 and s.blocked_by = 'team'))`,
          [bot, guild],
        );
        if (blocked.rowCount) throw new HostError("The team blocked this bot in other servers");
        try {
          const consent = await publicServers(db, bot, publicUrl);
          await requirePublicCapability(consent, guild, "listen");
          if (speak) await requirePublicCapability(consent, guild, "speak");
          if (records) await requirePublicCapability(consent, guild, "recordVoice");
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          await recordAutoJoinHold(bot, guild, "consent");
          console.log(JSON.stringify({ type: "voice_consent_refused", bot, guild, channel }));
          await recordBotLog(bot, "warn", msg);
          throw new ConsentRefusedError(msg);
        }
      }

      const app = profile.app ?? sharedAppId;
      const { botUserId, lacking } = await lackingPermissions(rest, guild, raw, speak);
      if (lacking.length) {
        const shared = app === sharedAppId;
        const { rows: [latest] } = await db.query<{ manifest: BotManifest }>(
          "select manifest from bot_versions where bot = $1 order by version desc limit 1",
          [bot],
        );
        const permissions = shared
          ? await sharedAppPermissions(db, guild, [bot])
          : botPermissions(latest?.manifest ?? null);
        const where = raw.name ? `voice channel ${raw.name}` : "that voice channel";
        throw new HostError(
          `${shared ? "camel's app" : "The bot's Discord app"} lacks ${listed(lacking)} in ${where}, so it can't join. ` +
            `Someone who manages the server can grant ${lacking.length > 1 ? "them" : "it"}: ${grantUrl(app, guild, permissions | (speak ? Permissions.SPEAK : 0n))}`,
        );
      }

      const { credit, out, since } = await botCreditNow(db, bot);
      if (out) {
        limitHit("ai_budget", bot, null);
        throw new HostError(listenUsed(await backFor(credit.subject)));
      }
      let spendLimitUsd: number | undefined;
      if (credits) {
        const refused = await credits.refusal(credit.subject, credit.bucket);
        if (refused) {
          await noteCreditRefusal(db, bot, since, creditError(refused));
          limitHit("ai_budget", bot, null);
          throw new HostError(listenUsed(await backFor(credit.subject)));
        }
        const rem = await credits.remaining(credit.subject, credit.bucket);
        if (!rem.allowed) {
          await noteCreditRefusal(db, bot, since, creditError(rem.refusal!));
          limitHit("ai_budget", bot, null);
          throw new HostError(listenUsed(await backFor(credit.subject)));
        }
        if (rem.enabled) {
          const { rows: [active] } = await db.query<{ n: number }>(
            `select count(*)::int as n from voice_calls c join app_bots b using (bot)
             where b.owner = $1 and c.v2 and not (${staleWorkerVoiceCall("$2")})`,
            [credit.subject, nodeName],
          );
          const share = Math.floor((rem.rawUsd / ((active?.n ?? 0) + 1)) * 1_000_000) / 1_000_000;
          if (share < 0.01) {
            await noteCreditRefusal(
              db,
              bot,
              since,
              creditError({ reason: "balance", endUser: credit.subject, bucket: credit.bucket, message: "Out of credit" }),
            );
            limitHit("ai_budget", bot, null);
            throw new HostError(listenUsed(await backFor(credit.subject)));
          }
          spendLimitUsd = share;
        }
      }

      const [{ rows: [botRow] }, { rows: [released] }, voiceAgent] = await Promise.all([
        db.query<{ description: string | null }>("select description from discord_bots where bot = $1", [bot]),
        db.query<{ manifest: BotManifest }>(
          "select v.manifest from bot_versions v join bot_releases r on r.bot = v.bot and r.version = v.version where v.bot = $1",
          [bot],
        ),
        agents
          ? agents.voiceAgent(bot, guild).catch((error) => {
              console.error(JSON.stringify({ type: "voice_realtime_agent_failed", bot, error: (error as Error).message.slice(0, 200) }));
              return null;
            })
          : Promise.resolve(null),
      ]);

      const persona = buildRealtimePersona({
        name: profile.name,
        description: botRow?.description ?? null,
        instructions: voiceAgent?.instructions ?? null,
        style: options.style,
        agent: voiceAgent?.agent ?? null,
        agentToken: voiceAgent?.agentToken ?? null,
        abilities: voiceAgent?.abilities,
        wakeWords,
      });
      if (!persona.agent) throw new HostError("Voice v2 needs an agent for this bot");

      const voiceChoice = options.voice ?? released?.manifest.voiceCharacter ?? (await savedBotVoice(bot));
      const requestedProvider = (typeof voiceChoice === "object" ? voiceChoice.provider : undefined) ?? "openai";
      if (requestedProvider !== "openai" && requestedProvider !== "elevenlabs") {
        throw new HostError("Voice v2 currently supports OpenAI and ElevenLabs voices");
      }
      const elevenlabsEnabled = env.ELEVENLABS_VOICE === "on" || env.ELEVENLABS_VOICE === "true";
      const provider: "openai" | "elevenlabs" =
        requestedProvider === "elevenlabs" && !elevenlabsEnabled ? "openai" : requestedProvider;
      const selectedVoice =
        provider === "elevenlabs" && typeof voiceChoice === "object"
          ? voiceChoice.id
          : callVoice(typeof voiceChoice === "string" ? voiceChoice : voiceChoice.id || DEFAULT_VOICE);

      const tempSession = `pending_${randomUUID()}`;
      const { claimed, swept } = await transaction(db, async (sql) => {
        const { rows: [payer] } = await sql.query("select owner from app_bots where bot = $1 for share", [bot]);
        if (credit.subject && credit.subject !== (payer?.owner ?? `bot:${bot}`)) throw new HostError("The bot changed owner. Try joining again.");
        await lockPublicBot(sql, bot);
        const allowed = await sql.query(
          `select 1 from discord_bindings b where b.bot = $1 and b.guild = $2
           and not exists (select 1 from bot_public_links l where l.bot = $1 and l.blocked_at is not null
             and (exists (select 1 from bot_public_servers s where s.bot = l.bot and s.guild = $2)
               or exists (select 1 from bot_public_blocks s where s.bot = l.bot and s.guild = $2 and s.blocked_by = 'team')))`,
          [bot, guild],
        );
        if (!allowed.rowCount) throw new HostError("The bot can no longer join voice in that server");
        const sweptRes = await sql.query<{ bot: string; guild: string; session: string | null; state: string; node: string }>(
          `delete from voice_calls c where c.app = $1 and c.guild = $2 and ${staleWorkerVoiceCall("$3")}
           returning bot, guild, session, state, node`,
          [app, guild, nodeName],
        );
        const claimedRes = await sql.query<VoiceCallRow>(
          `insert into voice_calls (app, guild, bot, channel, state, session, node, speak, realtime, agent_id, options, v2)
           values ($1, $2, $3, $4, 'joining', $5, $6, $7, true, $8, $9, true)
           on conflict (app, guild) do nothing
           returning app, guild, bot, channel, state, session, speak, options, created_at, v2, recording, realtime`,
          [
            app,
            guild,
            bot,
            channel,
            tempSession,
            nodeName,
            speak,
            persona.agent,
            JSON.stringify({ ...options, voice: provider === "elevenlabs" ? voiceChoice : selectedVoice }),
          ],
        );
        return { claimed: claimedRes, swept: sweptRes.rows };
      });

      for (const stale of swept) {
        if ((stale.state === "joining" || stale.node === nodeName) && stale.session && !stale.session.startsWith("pending_")) {
          await endCamelRunCall({ bot: stale.bot, guild: stale.guild }, stale.session, "error");
        }
      }

      const call = claimed.rows[0];
      if (!call) {
        const { rows: [existing] } = await db.query<VoiceCallRow>(
          "select app, guild, bot, channel, state, session, speak, options, created_at, v2, recording, realtime from voice_calls where app = $1 and guild = $2",
          [app, guild],
        );
        if (existing && existing.bot !== bot) {
          const other = await directory.bot(existing.bot);
          throw new HostError(
            `${other?.name ?? "Another bot"} is already in a voice channel on this server using camel's shared Discord app.`,
          );
        }
        if (existing?.state === "live" && existing.channel === channel) return { channel, guild };
        throw new HostError("Leave the current call in this server before joining another channel");
      }

      let activeSession = tempSession;
      let camelRunSession: string | null = null;
      let sessionSaved = false;
      let workerStarted = false;
      let gatewaySent = false;

      const initialOccupants: VoiceOccupantSeed[] | undefined = Array.isArray(occupants)
        ? occupants
        : callerUserId && isSnowflake(callerUserId) && callerUserId !== botUserId
          ? [{ userId: callerUserId, channelId: channel, bot: false }]
          : undefined;
      const buildPeople = (list: VoiceOccupantSeed[] | undefined) => {
        const speakers: Record<string, string> = {};
        const ignore = new Set<string>(Array.isArray(options.ignore) ? options.ignore : []);
        for (const occ of list ?? []) {
          if (!occ || occ.userId === botUserId) continue;
          if (occ.bot) {
            ignore.add(occ.userId);
          } else {
            const cleanName = sanitizeSpeakerName(occ.name);
            if (cleanName && (!occ.channelId || occ.channelId === channel) && Object.keys(speakers).length < 50) {
              speakers[occ.userId] = cleanName;
            }
          }
        }
        return { speakers, ignore: [...ignore] };
      };
      const { speakers: seededSpeakers, ignore: initialIgnore } = buildPeople(initialOccupants);
      let initialSpeakers = seededSpeakers;

      try {
        await voicePost("/voice/v2/sessions", guild, {
          session: tempSession,
          app,
          guild,
          botUserId,
          channelId: channel,
          callbackUrl: `${publicUrl.replace(/\/+$/, "")}/_internal/voice/callback`,
          ...(initialOccupants ? { occupants: initialOccupants } : {}),
          occupantsComplete: false,
          settings: {
            speak,
            bargeIn: options.bargeIn !== false,
            speakers: initialSpeakers,
            ignore: initialIgnore,
            provider,
          },
        });
        workerStarted = true;

        // Reconcile every join AFTER both `voice_calls` is committed AND the voice-worker session exists,
        // so any user who joined during pre-insert awaits is included and every subsequent VOICE_STATE_UPDATE
        // is already forwarded to `voice-worker`. Only mark `occupantsComplete: true` once reconciled.
        let snapshotComplete = false;
        const freshOccupants = await fetchGatewayVoiceOccupants(env, sharedAppId, app, guild, channel);
        if (freshOccupants) {
          initialSpeakers = buildPeople(freshOccupants).speakers;
          await voicePost("/voice/v2/rpc", guild, {
            session: tempSession,
            app,
            guild,
            command: { op: "sync_occupants", occupants: freshOccupants, occupantsComplete: true },
          }).then(() => {
            snapshotComplete = true;
          }).catch((error) => {
            console.error(
              JSON.stringify({
                type: "voice_v2_sync_occupants_failed",
                bot,
                guild,
                channel,
                error: error instanceof Error ? error.message.slice(0, 200) : String(error),
              }),
            );
          });
        }

        const callBody = {
          agent: persona.agent,
          subject: credit.subject,
          bucket: credit.bucket,
          context: { bot },
          metadata: { botId: bot, app, guild },
          speakers: initialSpeakers,
          instructions: persona.instructions,
          language: options.language,
          voice: selectedVoice,
          maxMinutes: 30,
          ...(spendLimitUsd !== undefined ? { spendLimitUsd } : {}),
        };

        let created: Awaited<ReturnType<CamelRun["createVoiceCall"]>>;
        if (provider === "elevenlabs") {
          created = await camelRun.createVoiceCall({ ...callBody, provider });
        } else {
          const sdpOffer = await voicePost<string>("/voice/v2/rpc", guild, {
            session: tempSession,
            app,
            guild,
            command: { op: "offer" },
          });
          created = await camelRun.createVoiceCall({ ...callBody, provider, interruptResponse: false, sdp: sdpOffer });
        }

        camelRunSession = created.id;
        await voicePost("/voice/v2/rpc", guild, {
          session: tempSession,
          app,
          guild,
          command: { op: "identify", session: created.id, provider },
        });
        activeSession = created.id;

        const updated = await db.query(
          "update voice_calls set session = $3, updated_at = now() where app = $1 and guild = $2 and session = $5 and v2 and node = $4",
          [app, guild, created.id, nodeName, tempSession],
        );
        if (!updated.rowCount) throw new HostError("The voice call was cancelled");
        sessionSaved = true;

        if (provider === "elevenlabs") {
          if (!created.connect || !("signedUrl" in created.connect) || typeof created.connect.signedUrl !== "string") {
            throw new HostError("camelRun did not return an ElevenLabs signed URL");
          }
          const baseLanguage = options.language?.split("-")[0]?.toLowerCase();
          const language = baseLanguage === "tl" ? "fil" : baseLanguage;
          await voicePost("/voice/v2/rpc", guild, {
            session: activeSession,
            app,
            guild,
            command: { op: "connect_signed_url", signedUrl: created.connect.signedUrl, voiceId: selectedVoice, language },
          });
        } else {
          if (!created.connect || !("sdpAnswer" in created.connect) || typeof created.connect.sdpAnswer !== "string") {
            throw new HostError("camelRun did not return an OpenAI answer");
          }
          await voicePost("/voice/v2/rpc", guild, {
            session: activeSession,
            app,
            guild,
            command: { op: "answer", sdp: created.connect.sdpAnswer },
          });
        }

        await rest
          .post(`/channels/${channel}/messages`, {
            body: { content: noticeText(profile.name, speak, records), allowed_mentions: { parse: [] } },
          })
          .catch(() => {});

        gatewaySent = await sendGatewayVoiceState(env, sharedAppId, app, guild, channel, speak);
        if (!gatewaySent) throw new HostError("Discord's gateway is reconnecting; try again");

        const connected = await voicePost<{ sessionId: string }>("/voice/v2/rpc", guild, {
          session: activeSession,
          app,
          guild,
          command: { op: "wait_connect", timeoutMs: 12_000 },
        });

        const live = await db.query(
          "update voice_calls set state = 'live', voice_session = $2, updated_at = now() where app = $3 and guild = $4 and session = $1 and state = 'joining'",
          [activeSession, connected.sessionId, app, guild],
        );
        if (!live.rowCount) throw new HostError("The voice call was cancelled");
        await db.query("delete from voice_idle_holds where bot = $1 and guild = $2", [bot, guild]);
        // Count known humans even when the snapshot is partial; completeness means the container received
        // an authoritative snapshot. Never log the occupants themselves (IDs or names).
        const humanCount = new Set((freshOccupants ?? initialOccupants ?? [])
          .filter((occupant) => occupant && typeof occupant.userId === "string" && occupant.userId &&
            occupant.userId !== botUserId && !occupant.bot &&
            (!occupant.channelId || occupant.channelId === channel))
          .map((occupant) => occupant.userId)).size;
        console.log(JSON.stringify({ type: "voice_v2_join_occupants", bot, guild, session: activeSession, snapshotComplete, humanCount }));
        return { channel, guild };
      } catch (error) {
        if (creditRefused(error)) {
          await noteCreditRefusal(db, bot, since, error);
          limitHit("ai_budget", bot, null);
        }
        const camelRunEnded = !camelRunSession || (await endCamelRunCall({ bot, guild }, camelRunSession, "error"));
        if (workerStarted) {
          await voiceService
            .fetch(`https://voice.internal/voice/v2/sessions/${encodeURIComponent(activeSession)}`, {
              method: "DELETE",
              headers: voiceHeaders(guild),
            })
            .catch(() => {});
        }
        if (gatewaySent) await leaveGatewayChannel({ app, guild, bot });
        // camelRun's session ended, or the joining row stays for the sweep above to end it with the next join.
        if (camelRunEnded) {
          const rowSession = sessionSaved ? camelRunSession! : tempSession;
          await db
            .query(
              "delete from voice_calls where app = $1 and guild = $2 and session = $3",
              [app, guild, rowSession],
            )
            .catch(() => {});
        }
        throw error instanceof HostError ? error : new HostError(`Could not start voice v2: ${(error as Error).message}`);
      }
  };

  return {
    join,

    async channelOf(bot, guild, user) {
      if (!isSnowflake(guild)) throw new HostError("guild must be a server's id");
      if (!isSnowflake(user)) throw new HostError("user must be a member's id");
      if (!(await directory.botGuilds(bot)).includes(guild)) {
        throw new HostError(`server ${guild} isn't one of the bot's servers`);
      }
      const rest = await restOf(bot);
      try {
        const state = await rest.get<{ channel_id?: Snowflake | null }>(`/guilds/${guild}/voice-states/${user}`);
        return state?.channel_id ?? null;
      } catch (error) {
        if (error instanceof DiscordApiError && error.status === 404) return null;
        throw error;
      }
    },

    leave,

    async list(bot) {
      const { rows } = await db.query<{
        guild: string;
        channel: string;
        speak: boolean;
        created_at: Date;
      }>(
        `select guild, channel, speak, created_at from voice_calls c
         where c.bot = $1 and c.state = 'live' and not (${staleWorkerVoiceCall("$2")})`,
        [bot, nodeName],
      );
      return rows.map((r) => ({
        guild: r.guild,
        channel: r.channel,
        speaks: Boolean(r.speak),
        since: new Date(r.created_at).getTime(),
      }));
    },

    async stop(bot, guild) {
      const call = await liveCall(bot, guild, false);
      if (!call.speak) return { stopped: false };
      return voiceRpc<{ stopped: boolean }>(call, { op: "stop" });
    },

    async say(bot, guild, text, options = {}) {
      const call = await liveCall(bot, guild, true);
      const { credit: { subject, bucket }, since } = await botCreditNow(db, bot);
      if (credits) {
        const refusal = await credits.refusal(subject, bucket);
        if (refusal) {
          await noteCreditRefusal(db, bot, since, creditError(refusal));
          limitHit("ai_budget", bot, null);
          throw await botAiRefusalFor(db, subject, credits);
        }
      }
      const voiceOpt = call.options?.voice;
      const voiceName = typeof voiceOpt === "string" ? voiceOpt : callVoice(await savedBotVoice(bot));
      const { audio } = await camelRun.speech({ text, voice: voiceName, subject, bucket, context: { bot } });
      if (credits) {
        const estimatedUsd = Math.max(0.0001, text.length * 0.000015);
        await credits.debit(subject, bucket, estimatedUsd, `speech:${randomUUID()}`, { call: "speech", bot }).catch(() => {});
      }
      const audioBytes = await readStreamBytes(audio);
      return voiceRpc<{ queued: number }>(call, { op: "say", audio: audioBytes, text, ...options });
    },

    async prompt(bot, guild, instructions, options = {}) {
      const call = await liveCall(bot, guild, true);
      return voiceRpc<{ queued: number }>(call, { op: "prompt", instructions, ...options });
    },

    async play(bot, guild, source, options = {}) {
      if ("url" in source) {
        let parsed: URL;
        try {
          parsed = new URL(source.url);
        } catch {
          throw new HostError("Voice audio needs a valid HTTPS URL");
        }
        if (parsed.protocol !== "https:") throw new HostError("Voice audio needs an HTTPS URL");
      }
      const call = await liveCall(bot, guild, true);
      return voiceRpc<{ track: string; position: number }>(call, { op: "play", source, options });
    },

    async audio(bot, guild, control) {
      const call = await liveCall(bot, guild, true);
      const state = await voiceRpc<VoiceAudioState>(call, { op: "audio", ...control });
      const track = (entry: VoiceAudioState["queue"][number]) => ({ id: entry.id, title: entry.title });
      return {
        playing: state.playing ? { ...track(state.playing), positionMs: state.playing.positionMs } : null,
        queue: (state.queue ?? []).map(track),
        volume: state.volume,
        paused: state.paused,
      };
    },

    recordStart,
    recordStop,
    sweepRecordings,

    async released(bot, manifest) {
      const { rows } = await db.query<VoiceCallRow>(
        `select app, guild, bot, channel, state, session, speak, options, created_at, v2, recording, realtime
         from voice_calls c
         where c.bot = $1 and c.state = 'live' and not (${staleWorkerVoiceCall("$2")})`,
        [bot, nodeName],
      );
      for (const call of rows) {
        const speak = manifest.speak === true;
        if (call.recording && manifest.recordVoice !== true) {
          await recordStop(bot, call.guild).catch((error: unknown) =>
            console.error(
              JSON.stringify({
                type: "voice_v2_recording_stop_failed",
                bot,
                guild: call.guild,
                error: error instanceof Error ? error.message.slice(0, 300) : String(error),
              }),
            ),
          );
          await recordBotLog(bot, "info", `camel: stopped recording in voice channel ${call.channel}: its new version doesn't record`);
        }
        if (manifest.listen === true && call.speak === speak && (!speak || call.realtime !== false)) continue;
        try {
          await leave(bot, call.guild, { hold: false });
          if (manifest.listen !== true) {
            await recordBotLog(bot, "info", `camel: left voice channel ${call.channel}: its new version doesn't listen`);
            continue;
          }
          const freshOptions = { ...(call.options ?? {}) };
          delete freshOptions.rejoined;
          await join(bot, call.channel, {
            speak,
            options: freshOptions,
            wakeWords: manifest.wakeWords ?? [],
            records: manifest.recordVoice === true,
          });
          await recordBotLog(
            bot,
            "info",
            `camel: joined voice channel ${call.channel} again ${speak ? "to talk" : "muted"}: its new version ${speak ? "speaks" : "doesn't speak"}`,
          );
          console.log(JSON.stringify({ type: "voice_rejoined", bot, guild: call.guild, channel: call.channel, speak }));
        } catch (error) {
          await recordBotLog(
            bot,
            "warn",
            `camel: couldn't join voice channel ${call.channel} again for its new version: ${(error as Error).message}`,
          );
        }
      }
    },

    async identified(appId, guilds) {
      const { rows } = await db.query<VoiceCallRow>(
        `select app, guild, bot, channel, state, session, speak, options, created_at, v2, recording, realtime
         from voice_calls c
         where c.app = $1 and c.state = 'live' and not (${staleWorkerVoiceCall("$2")})`,
        [appId, nodeName],
      );
      for (const call of rows.filter((row) => !guilds || guilds(row.guild))) {
        const camelRunEnded = !call.session || (await endCamelRunCall(call, call.session, "credentials"));
        const leaveRes = call.session
          ? await voiceRpc<{ left?: boolean; recording?: WireRecorded }>(call, {
              op: "leave",
              reason: "credentials",
            }).catch(() => null)
          : null;
        if (call.recording) {
          if (leaveRes?.recording) {
            await saveRecording(call, call.recording, leaveRes.recording, true, true).catch(async () => {
              await markRecordingFailed(call.recording!, call.session);
            });
          } else {
            await markRecordingFailed(call.recording, call.session);
          }
        }
        await leaveGatewayChannel(call);
        if (camelRunEnded) {
          await db.query(
            "delete from voice_calls where app = $1 and guild = $2 and (session = $3 or ($3::text is null and session is null))",
            [call.app, call.guild, call.session],
          );
        }
      }
    },

    recording: getRecording,
    deleteRecording,

    async recordingFile(bot, id, name, maxBytes) {
      const view = await getRecording(bot, id);
      const file = view.files.find((f) => f.name === name);
      if (!file) throw new HostError("That recording file does not exist");
      if (file.size > maxBytes) throw new HostError("That recording file is too big for this event");
      if (!blobsStore) throw new HostError("Recording storage is not configured");
      const bytes = await blobsStore.get(RECORDING_PREFIX(id) + name);
      if (!bytes) throw new HostError("That recording file is gone");
      return bytes;
    },

    async previewVoice(input) {
      if (credits) {
        const refusal = await credits.refusal(input.owner, BUILDER_BUCKET);
        if (refusal) {
          limitHit("builder_budget", input.bot, input.owner);
          throw new HostError(voicePreviewsUsed(await backFor(input.owner)));
        }
      }
      try {
        const out = await camelRun.speech(
          {
            text: input.text,
            voice: callVoice(input.voice),
            subject: input.owner,
            bucket: BUILDER_BUCKET,
            context: { bot: input.bot, preview: true },
          },
          input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)]) : undefined,
        );
        if (credits) {
          const estimatedUsd = Math.max(0.0001, input.text.length * 0.000015);
          await credits
            .debit(input.owner, BUILDER_BUCKET, estimatedUsd, `voice-preview:${randomUUID()}`, {
              call: "speech",
              bot: input.bot,
              preview: true,
            })
            .catch(() => {});
        }
        return out;
      } catch (error) {
        const { status, code } = error as CamelRunError;
        if (status === 402) limitHit("builder_budget", input.bot, input.owner);
        throw new HostError(
          status === 404
            ? "Voice previews aren't available yet"
            : status === 402
              ? voicePreviewsUsed(await backFor(input.owner))
              : status === 400 && code !== "SPEECH_UNAVAILABLE"
                ? "camel couldn't say that line: try other words"
                : "The preview couldn't be made; try again",
        );
      }
    },

    async forgetRecordings(bot) {
      const { rows } = await db.query<{ id: string; state: string; guild: string }>(
        "select id, state, guild from voice_recordings where bot = $1",
        [bot],
      );
      for (const row of rows) {
        if (row.state === "recording") await leave(bot, row.guild, { hold: false }).catch(() => {});
        await deleteRecording(bot, row.id).catch(() => {});
      }
    },

    async maybeAutoJoinVoice(app, data, options = {}) {
      if (!isSnowflake(app) || !data || typeof data !== "object") return false;
      const state = data as {
        guild_id?: unknown;
        channel_id?: unknown;
        user_id?: unknown;
        member?: { user?: { bot?: unknown } };
      };
      const guildId = typeof state.guild_id === "string" ? state.guild_id : "";
      const channelId = typeof state.channel_id === "string" ? state.channel_id : "";
      const userId = typeof state.user_id === "string" ? state.user_id : "";
      if (!isSnowflake(guildId) || !isSnowflake(channelId) || !isSnowflake(userId)) return false;
      if (state.member?.user?.bot === true || userId === app || (options.botUserId && userId === options.botUserId)) {
        return false;
      }

      // Any non-bot member present in a voice channel clears idle/empty holds for that channel
      // (matching `src/app/voice.ts` dispatch), even when another call is active or no bot auto-joins.
      await db
        .query("delete from voice_idle_holds where guild = $1 and channel = $2", [guildId, channelId])
        .catch(() => {});

      if (options.hasActiveCall === true) return false;

      const key = `${app}:${guildId}`;
      if (isolateAutoJoining.has(key)) return false;
      isolateAutoJoining.add(key);
      try {
        if (options.hasActiveCall === undefined) {
          const { rowCount } = await db.query(
            `select 1 from voice_calls c where c.app = $1 and c.guild = $2 and not (${staleWorkerVoiceCall("$3")}) limit 1`,
            [app, guildId, nodeName],
          );
          if (rowCount) return false;
        }

        const shared = app === sharedAppId;
        const candidates = shared
          ? (await directory.guildBots(guildId)).map((found) => ({
              bot: found.bot.id,
              manifest: found.manifest ?? null,
            }))
          : await (async () => {
              const own = await directory.appBot(app);
              if (!own) return [];
              if (!(await directory.botGuilds(own.id)).includes(guildId)) return [];
              return [{ bot: own.id, manifest: await directory.manifest(own.id) }];
            })();

        const eligible = candidates
          .filter(
            (found): found is { bot: string; manifest: BotManifest } =>
              Boolean(found.manifest) && joinsByItself(found.manifest, channelId),
          )
          .sort((x, y) => x.bot.localeCompare(y.bot));
        if (!eligible.length) return false;

        const { rows } = await db.query<{ bot: string }>(
          "select bot from voice_auto_join_holds where guild = $1 and bot = any($2) and until > now()",
          [guildId, eligible.map((found) => found.bot)],
        );
        const held = new Set(rows.map((row) => row.bot));
        const chosen = eligible.find((found) => !held.has(found.bot));
        if (!chosen) return false;

        try {
          const initialName = memberDisplayName(state.member);
          let seedOccupants: VoiceOccupantSeed[];
          if (Array.isArray(options.occupants)) {
            const byUser = new Map<Snowflake, VoiceOccupantSeed>();
            for (const occ of options.occupants) {
              if (!occ || !isSnowflake(occ.userId)) continue;
              byUser.set(occ.userId, {
                userId: occ.userId,
                channelId: occ.channelId ?? channelId,
                ...(occ.name ? { name: occ.name } : {}),
                ...(occ.bot !== undefined ? { bot: occ.bot } : {}),
              });
            }
            const trigger = byUser.get(userId);
            byUser.set(userId, {
              userId,
              channelId,
              ...(initialName ? { name: initialName } : trigger?.name ? { name: trigger.name } : {}),
              bot: false,
            });
            seedOccupants = [...byUser.values()];
          } else {
            seedOccupants = [{ userId, channelId, ...(initialName ? { name: initialName } : {}), bot: false }];
          }
          await (
            join as (
              bot: string,
              channel: Snowflake,
              opts?: Record<string, unknown>,
            ) => Promise<{ channel: Snowflake; guild: Snowflake }>
          )(chosen.bot, channelId, {
            speak: chosen.manifest.speak === true,
            wakeWords: chosen.manifest.wakeWords ?? [],
            records: chosen.manifest.recordVoice === true,
            occupants: seedOccupants,
          });
          console.log(JSON.stringify({ type: "voice_auto_joined", bot: chosen.bot, app, guild: guildId, channel: channelId }));
          return true;
        } catch (error) {
          // Another isolate may have claimed (app, guild) concurrently; don't penalize with a failed hold or warning.
          const { rowCount: claimedElsewhere } = await db
            .query(
              `select 1 from voice_calls c where c.app = $1 and c.guild = $2 and not (${staleWorkerVoiceCall("$3")}) limit 1`,
              [app, guildId, nodeName],
            )
            .catch(() => ({ rowCount: 0 }));
          if (claimedElsewhere) return false;

          const message = error instanceof Error ? error.message : String(error);
          if (!(error instanceof ConsentRefusedError)) {
            await recordAutoJoinHold(chosen.bot, guildId, "failed");
          }
          console.log(
            JSON.stringify({
              type: "voice_auto_join_failed",
              bot: chosen.bot,
              app,
              guild: guildId,
              channel: channelId,
              error: message.slice(0, 200),
            }),
          );
          if (!(error instanceof ConsentRefusedError)) {
            await recordBotLog(chosen.bot, "warn", `camel: couldn't join voice channel ${channelId} by itself: ${message}`);
          }
          return false;
        }
      } finally {
        isolateAutoJoining.delete(key);
      }
    },

    async handleCallback(body) {
      const type = typeof body.type === "string" ? body.type : "";
      const session = typeof body.session === "string" ? body.session : "";
      const app = typeof body.app === "string" ? body.app : "";
      const guild = typeof body.guild === "string" ? body.guild : "";
      const payload = (body.payload ?? {}) as Record<string, unknown>;
      if (!type || !session) return { ok: false };

      const { rows: [call] } = await db.query<VoiceCallRow>(
        "select app, guild, bot, channel, state, session, speak, options, created_at, v2, recording, realtime from voice_calls where session = $1 or (app = $2 and guild = $3) limit 1",
        [session, app, guild],
      );

      if (type === "lost") {
        const rawReason = typeof payload.reason === "string" ? payload.reason : "error";
        const reason = normalizeEndReason(rawReason);
        const isPendingSession = session.startsWith("pending_");
        console.log(
          JSON.stringify({
            type: "voice_v2_lost",
            bot: call?.bot ?? null,
            guild: call?.guild ?? guild,
            session,
            reason,
            ...(rawReason !== reason ? { detail: rawReason.slice(0, 200) } : {}),
          }),
        );
        // The row is matched by session or by server: a late callback for an earlier call (including a delayed
        // `pending_*` callback from a failed join) finds the newer call that took the server since, and must not
        // leave its channel, delete its row or hold its bot. Only its own non-pending CamelRun session ends.
        if (call && call.session !== session) {
          if (!isPendingSession) {
            await endCamelRunCall(call, session, reason);
          }
        } else if (call) {
          await leaveGatewayChannel(call);
          // camelRun's session ended, or the row stays so the call is not forgotten while camelRun still bills it.
          if (isPendingSession || (await endCamelRunCall(call, session, reason))) {
            try {
              await db.query("delete from voice_calls where app = $1 and guild = $2 and session = $3", [
                call.app,
                call.guild,
                session,
              ]);
            } catch (error) {
              console.error(
                JSON.stringify({
                  type: "voice_v2_delete_call_failed",
                  bot: call.bot,
                  guild: call.guild,
                  session,
                  error: error instanceof Error ? error.message.slice(0, 300) : String(error),
                }),
              );
              throw error;
            }
          }
          if (reason === "empty" || reason === "idle") {
            await recordIdleHold(call.bot, call.guild, call.channel, reason);
          } else if (reason === "kicked") {
            await recordAutoJoinHold(call.bot, call.guild, "kicked");
          }
        }
        return { ok: true };
      }

      if (type === "people") {
        if (payload.speakers && typeof payload.speakers === "object" && !Array.isArray(payload.speakers) && !session.startsWith("pending_")) {
          await camelRun.updateVoiceCall(session, { speakers: payload.speakers }).catch(() => {});
        }
        if (call && call.session === session && call.recording && payload.joinedHuman === true) {
          const now = Date.now();
          const lastAt = recordingReminderAt.get(session) ?? 0;
          if (now - lastAt >= RECORDING.reminderMs) {
            recordingReminderAt.set(session, now);
            const rest = await restOf(call.bot).catch(() => null);
            await rest
              ?.post(`/channels/${call.channel}/messages`, {
                body: { content: RECORDING_REMINDER_TEXT, allowed_mentions: { parse: [] } },
              })
              .catch(() => {});
          }
        }
        return { ok: true };
      }

      if (type === "recording") {
        let recordingId = call && call.session === session ? call.recording ?? null : null;
        let target: Pick<VoiceCallRow, "bot" | "guild" | "channel" | "session"> | null =
          call && call.session === session ? call : null;
        if (!recordingId || !target) {
          const { rows: [recRow] } = await db.query<{
            id: string;
            bot: string;
            guild: Snowflake;
            channel: Snowflake;
            session: string;
          }>(
            "select id, bot, guild, channel, session from voice_recordings where session = $1 and state = 'recording' order by started_at desc limit 1",
            [session],
          );
          if (recRow) {
            recordingId = recRow.id;
            target = { bot: recRow.bot, guild: recRow.guild, channel: recRow.channel, session: recRow.session };
          }
        }
        if (recordingId && target) {
          try {
            await saveRecording(target, recordingId, payload as unknown as WireRecorded, payload.callEnded === true, true);
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "voice_v2_recording_failed",
                bot: target.bot,
                guild: target.guild,
                session,
                recording: recordingId,
                error: error instanceof Error ? error.message.slice(0, 300) : String(error),
              }),
            );
            await markRecordingFailed(recordingId, session);
            throw error;
          }
        }
        return { ok: true };
      }

      if (type === "transcript") {
        const text = typeof payload.text === "string" ? payload.text.slice(0, 4_000) : "";
        if (text) {
          await touchVoiceCall(session);
          await camelRun
            .voiceTranscript(session, {
              speaker: typeof payload.user === "string" ? payload.user : "unknown",
              text,
              startedAt: typeof payload.startedAt === "number" ? payload.startedAt : Date.now(),
              endedAt: typeof payload.at === "number" ? payload.at : Date.now(),
            })
            .catch(() => {});
        }
        return { ok: true };
      }

      if (type === "turn" && call && call.session === session) {
        const id = typeof payload.id === "string" ? payload.id : randomUUID();
        const speechEndAt = new Date(Number(payload.speechEndAt) || Date.now());
        const askedAt = new Date(Number(payload.askedAt) || Date.now());
        const firstAudioAt = new Date(Number(payload.firstAudioAt) || Date.now());
        await touchVoiceCall(session);
        await db
          .query(
            `insert into voice_turns (id, bot, session, speech_end_at, asked_at, first_audio_at)
             values ($1, $2, $3, $4, $5, $6)
             on conflict (id) do nothing`,
            [id, call.bot, session, speechEndAt, askedAt, firstAudioAt],
          )
          .catch(() => {});
        analytics?.recordVoiceTurn({
          id,
          bot: call.bot,
          session,
          speech_end_at: speechEndAt,
          asked_at: askedAt,
          first_audio_at: firstAudioAt,
        });
        return { ok: true };
      }

      return { ok: true };
    },

    async handleWebhook(request) {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const secret = env.CAMELRUN_WEBHOOK_SECRET?.trim() || "";
      if (!secret) return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
      const body = await request.text();
      if (!verifyCamelRunWebhook(body, request.headers, secret)) {
        return new Response("bad signature", { status: 400 });
      }
      let event: { id?: string; type?: string; created?: number; data?: Record<string, any> } | null = null;
      try {
        event = JSON.parse(body) as { id?: string; type?: string; created?: number; data?: Record<string, any> };
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      const data = event?.data;
      const spend: VoiceSpendDeps = { db, credits, node: nodeName };
      const session =
        typeof data?.session === "string"
          ? data.session
          : typeof data?.context?.voiceCall === "string"
            ? data.context.voiceCall
            : null;
      if (session && session.startsWith("vc_")) {
        if (event?.type === "usage.recorded") {
          // A turn's cost, on the books at once (src/app/voice-v2/spend.ts, as the Node process): the call ends when
          // the owner's credit is out.
          await touchVoiceCall(session);
          const botId =
            typeof data?.metadata?.botId === "string"
              ? data.metadata.botId
              : typeof data?.context?.bot === "string"
                ? data.context.bot
                : null;
          const costUsd = Number(data?.cost?.usd ?? 0);
          if (botId && costUsd > 0) {
            const { refused } = await recordVoiceTurnSpend(spend, botId, session, costUsd, event.id ?? randomUUID());
            if (refused) await endCamelRunCall({ bot: botId, guild: typeof data?.metadata?.guild === "string" ? data.metadata.guild : "" }, session, "budget");
          }
        } else if (event?.type === "voice.session.ended") {
          let call: VoiceCallRow | undefined;
          try {
            const found = await db.query<VoiceCallRow>(
              "select app, guild, bot, channel, state, session, speak, options, created_at, v2, recording, realtime from voice_calls where session = $1 and v2",
              [session],
            );
            call = found.rows[0];
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "voice_v2_delete_call_failed",
                session,
                step: "select",
                error: error instanceof Error ? error.message.slice(0, 300) : String(error),
              }),
            );
            return new Response("failed to load voice call", { status: 500 });
          }
          const endReason = String(data?.reason ?? "error");
          if (call) {
            const leaveRes = await voiceRpc<{ left?: boolean; recording?: WireRecorded }>(call, {
              op: "leave",
              reason: endReason,
              ended: true,
            }).catch(() => null);
            if (call.recording) {
              if (leaveRes?.recording) {
                await saveRecording(call, call.recording, leaveRes.recording, true, true).catch(async (error: unknown) => {
                  console.error(
                    JSON.stringify({
                      type: "voice_v2_recording_failed",
                      bot: call.bot,
                      guild: call.guild,
                      session,
                      error: error instanceof Error ? error.message.slice(0, 300) : String(error),
                    }),
                  );
                  await markRecordingFailed(call.recording!, session);
                });
              } else {
                await markRecordingFailed(call.recording, session);
              }
            }
            await leaveGatewayChannel(call);
            try {
              await db.query("delete from voice_calls where app = $1 and guild = $2 and session = $3", [
                call.app,
                call.guild,
                session,
              ]);
            } catch (error) {
              console.error(
                JSON.stringify({
                  type: "voice_v2_delete_call_failed",
                  bot: call.bot,
                  guild: call.guild,
                  session,
                  step: "delete",
                  error: error instanceof Error ? error.message.slice(0, 300) : String(error),
                }),
              );
              return new Response("failed to delete voice call", { status: 500 });
            }
            if (endReason === "empty" || endReason === "idle") {
              await recordIdleHold(call.bot, call.guild, call.channel, endReason);
            } else if (endReason === "kicked") {
              await recordAutoJoinHold(call.bot, call.guild, "kicked");
            }
          }
          // The call's total, charged once (the rest after its turns, by a key the total fixes) and its
          // voice_sessions_ended row for `/ops/voice`: the same settlement as the Node process
          // (src/app/voice-v2/spend.ts). After the teardown above, so a slow database never holds the channel; it
          // never throws (a failed charge or row is logged and in ops_events as `voice_settlement_failed`).
          const botId = call?.bot ?? (typeof data?.metadata?.botId === "string" ? data.metadata.botId : null);
          const guildId = call?.guild ?? (typeof data?.metadata?.guild === "string" ? data.metadata.guild : null);
          if (botId) {
            const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
            const voiceOpt = call?.options?.voice;
            await settleVoiceSession(spend, {
              bot: botId,
              guild: guildId,
              session,
              provider: data?.provider === "elevenlabs" || (typeof voiceOpt === "object" && voiceOpt !== null && voiceOpt.provider === "elevenlabs") ? "elevenlabs" : "openai",
              reason: String(data?.reason ?? "error"),
              costUsd: number(data?.costUsd) ?? number(data?.cost?.usd) ?? 0,
              startedAt: number(data?.startedAt),
              endedAt: number(data?.endedAt) ?? Date.now(),
              turns: number(data?.turns),
              audioSeconds: number(data?.audioSeconds),
            });
          }
        } else if (event?.type === "voice.agent.replied" || event?.type === "voice.utterance") {
          const { rows: [call] } = await db
            .query<VoiceCallRow>(
              "select app, guild, bot, channel, state, session, speak, options, created_at, v2, recording, realtime from voice_calls where session = $1 and v2",
              [session],
            )
            .catch(() => ({ rows: [] as VoiceCallRow[] }));
          const botId = typeof data?.metadata?.botId === "string" ? data.metadata.botId : null;
          if (call && botId === call.bot) {
            await touchVoiceCall(session);
            const voiceOpt = call.options?.voice;
            const elevenlabs = typeof voiceOpt === "object" && voiceOpt !== null && voiceOpt.provider === "elevenlabs";
            if (event.type === "voice.agent.replied") {
              if (elevenlabs && data?.late === true && typeof data?.reply === "string" && data.reply.trim()) {
                await voiceRpc(call, { op: "note", text: "[The agent's late reply] " + data.reply }).catch(() => {});
              }
            } else if (event.type === "voice.utterance" && typeof data?.text === "string" && data.text.trim() && accept) {
              const rel = released ? await released(call.bot).catch(() => null) : null;
              if (rel?.handlers?.includes("speech") !== false && (!elevenlabs || data?.reported === "client")) {
                const attribution = elevenlabs
                  ? {
                      user: isSnowflake(data.speakerId) ? data.speakerId : null,
                      at: typeof data.endedAt === "number" ? data.endedAt : ((Number(event.created) || 0) * 1000 || Date.now()),
                      startedAt: typeof data.startedAt === "number" ? data.startedAt : undefined,
                    }
                  : await voiceRpc<{ user?: string | null; at?: number; startedAt?: number } | null>(call, {
                      op: "attribution",
                      text: data.text.trim(),
                      seq: data.seq,
                    }).catch(() => null);
                let user: { id: string; name: string } = { id: "unknown", name: "Unknown speaker" };
                let roles: string[] = [];
                if (attribution?.user && isSnowflake(attribution.user)) {
                  const rest = await restOf(call.bot).catch(() => null);
                  const member = rest
                    ? await rest.get<RawMember & { user?: RawUser }>(`/guilds/${call.guild}/members/${attribution.user}`).catch(() => null)
                    : null;
                  if (member?.user?.id === attribution.user) {
                    user = person(member.user, member, call.guild);
                    roles = (member as { roles?: string[] }).roles ?? [];
                  } else {
                    user = { id: attribution.user, name: "Unknown speaker" };
                  }
                }
                const only = call.options?.only;
                if (!only?.length || only.includes(user.id) || roles.some((r) => only.includes(r))) {
                  const botProfile = await directory.bot(call.bot).catch(() => null);
                  await accept(`voice:${event.id ?? randomUUID()}`, [
                    {
                      kind: "speech",
                      bot: call.bot,
                      guild: call.guild,
                      channel: call.channel,
                      user,
                      text: data.text,
                      seconds: Number(data.seconds) || 0,
                      language: call.options?.language ?? null,
                      at: attribution?.at ?? ((Number(event.created) || 0) * 1000 || Date.now()),
                      ...(attribution?.startedAt !== undefined ? { startedAt: attribution.startedAt } : {}),
                      addressed: names(data.text, addressNames(botProfile?.name ?? "", rel?.manifest.wakeWords ?? [])),
                    },
                  ]);
                }
              }
            }
          }
        }
      }
      return new Response(null, { status: 204 });
    },
  };
}
