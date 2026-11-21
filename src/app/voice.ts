import { transaction, type Sql } from "../db.ts";
import { lockPublicBot, publicServers, requirePublicCapability } from "../discord/public-consent.ts";
/**
 * Bots talking in voice channels (VOICE=on; camelRun's docs/guides/voice-calls.md). camelRun holds the call itself:
 * the voice WebSocket, the audio, Discord's end-to-end encryption, and its realtime brain (brain: "realtime", a
 * speech-to-speech model that hears the call and answers aloud as the bot's persona, asking the bot's agent through
 * ask_agent) for a bot that talks (`speak`), or a muted session that only transcribes (brain: "listen") for one that
 * only listens. There is no other voice path (no text-to-speech of the bot's replies, no say). camel-bots does what
 * needs the bot's gateway and its Discord app:
 *
 * - Join (ctx.voice.join, on whichever node runs the bot): the channel is checked (a voice channel in one of the bot's
 *   servers, its manifest's `listen`, its AI budget), then the request goes to the node holding the Discord connection
 *   for that server (the shared app's shard, `shardOf`, or the bot's own app's; app_nodes.gateway says which), over
 *   /internal/voice. There a `voice_calls` row is claimed (one per app and server: on the shared app one camel bot at
 *   a time), OP 4 is sent (unmuted when it talks, never deafened), and Discord's two answers are collected: the bot's own
 *   VOICE_STATE_UPDATE (its voice session_id) and VOICE_SERVER_UPDATE (endpoint and token). They go to camelRun (POST
 *   /v1/voice/sessions) with the owner as subject, the bot's bucket, the other bots in the server to ignore and, for a
 *   bot that talks, the persona (who the bot is, its first agent's instructions, the join's style), that agent
 *   (ask_agent, key voice-<server>) and the names of the people in the channel (PATCHed as people come in). Then
 *   camel itself posts camelRun's notice in the voice channel's chat: people must know they are transcribed, so bot
 *   code can't turn it off, and a bot whose notice can't be posted doesn't stay.
 * - While it lasts (on the gateway node): a later VOICE_SERVER_UPDATE, a move or a new voice session is forwarded
 *   (PATCH); another bot coming into the channel is added to the ignored; the bot's own VOICE_STATE_UPDATE without a
 *   channel (disconnected, kicked) ends the session. A fresh IDENTIFY (READY, not a resume) drops the bot from voice on
 *   Discord's side, so the gateway node sends OP 4 again for its calls there, and the new answers are forwarded.
 * - camelRun's webhooks (POST /webhooks/camelrun, any node, Standard Webhooks signatures): `voice.utterance` (what
 *   someone said, which the model has answered or not already) becomes a `speech` event for a bot with a speech
 *   handler, a transcript, through the inbox (once per event id); `voice.session.ended` (empty, idle, budget,
 *   kicked…) sends the leave OP 4 and says why in the bot's logs; after one nobody used (empty, idle) the bot's code
 *   can't join that channel from an event no person caused (a schedule's keep-alive) until a person comes into it or
 *   asks (voice_idle_holds). A call whose realtime brain lost its provider
 *   (`realtime_failed`) joins again once: in its own voice, or in the default voice when its voice was what failed
 *   (`realtimeFailure`; a voice camelRun refuses at the start, `voiceRefused`, too). camelRun's end-user credits keep
 *   the bot's day: the session spends from the bot's bucket, and camelRun ends it (`budget`) once that is used. What a
 *   call costs is recorded on the bot's day (bot_ai_spend) for the dashboard: each utterance's and speech's as it comes,
 *   and the rest of its total when it ends (voice_session_spend).
 *
 * - Recording (ctx.voice.record, the manifest's `recordVoice`): camelRun keeps the call's audio while the bot records
 *   (qaml-ai/run's voice recordings), and its files RECORDING.retentionDays. camel posts in the voice channel's chat as a
 *   recording starts (before it starts: no notice, no recording) and stops, and to people who come into the channel
 *   while it records (once a minute at most); voice_recordings says whose each is. A recording that ends without the
 *   bot's stop (its limits, its call ended) comes to its `recording` handler (`voice.recording.ended`).
 *
 * The voice token is passed to camelRun and never logged or stored here.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { BotEvent, BotManifest, RecordingEvent, Snowflake, SpeechEvent, VoiceRecording } from "../types.ts";
import {
  DiscordApiError, GatewayOp, HostError, Permissions, botPermissions, grantUrl, isSnowflake, person, sharedAppPermissions,
  type AppGateways, type BotDirectory, type DiscordRest, type Gateway, type RawMember, type RawUser,
} from "../discord/index.ts";
import { channelPermissions, type RawOverwrite, type RawRole } from "../discord/reach.ts";
import { gatewayNodes, registerGateway } from "./gateway-nodes.ts";
import { CamelRun, CamelRunError, type CamelRunConfig, type CamelRunRecording, type VoiceSessionInput, type VoiceTrack } from "./camelrun.ts";
import { BUILDER_BUCKET, botCreditNow, creditRefused, noteCreditRefusal } from "./credits.ts";

/** A voice call camelRun refused for its end user's credit: the owner's bots pool used, and no credits behind it. */
const LISTEN_CREDIT_USED = "This bot's owner has used today's AI budget for their bots and has no credits left. Listening comes back at midnight UTC, or as soon as they buy credits.";
import type { VoiceAgent } from "./agents.ts";
import { INTERNAL_SECRET_HEADER } from "./dispatcher.ts";
import { addressNames, names, recordOptions, RECORDING, transcriptionPrompt, type VoiceJoinOptions } from "./voice-options.ts";
import { botVoice, callVoice, DEFAULT_VOICE, OPENAI_VOICES, type VoiceCharacter } from "../shared/voices.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { opsEvent } from "../ops/events.ts";
import type { VoiceV2 } from "./voice-v2/index.ts";
import { localRecording } from "./voice-v2/service.ts";

/** The bot's Voice setting (app_bots.voice; src/shared/voices.ts), else the default. */
export async function savedVoice(db: Pick<pg.Pool, "query">, bot: string): Promise<string> {
  const { rows: [row] } = await db.query<{ voice: string | null }>("select voice from app_bots where bot = $1", [bot]);
  return (row?.voice && botVoice(row.voice)?.id) || DEFAULT_VOICE;
}

/**
 * A character's own provider and voice, or one of ours (or an OpenAI name) as the OpenAI realtime voice it is. An OpenAI
 * character named by an OpenAI name ({ id: "nova" }) is that voice too: the realtime model refuses nova, onyx and fable.
 */
const sessionVoice = (name: string | VoiceCharacter) => typeof name === "string"
  ? { voice: callVoice(name), provider: "openai" as const }
  : (name.provider ?? "openai") === "openai" && Object.hasOwn(OPENAI_VOICES, name.id)
    ? { voice: callVoice(name.id), provider: "openai" as const }
    : { voice: name.id, provider: name.provider ?? "openai", ...(name.publicOwnerId ? { publicOwnerId: name.publicOwnerId } : {}) };

/** The REST calls voice makes with an app's client. */
type Rest = Pick<DiscordRest, "get" | "post">;

/** One Discord connection a call can go out on: the shared app's shard for the server, or an own app's. */
export interface Link { botUserId: Snowflake; rest: Rest; command(op: number, d: unknown): boolean }

export interface VoiceOptions {
  db: pg.Pool;
  v2?: VoiceV2;
  node: string;
  camelRun: CamelRunConfig;
  internalSecret: string;
  /** The shared camel app's id: a bot without an own app is in voice under it. */
  sharedAppId: Snowflake;
  directory: BotDirectory;
  /** A bot's Discord REST client: its own app's, or the shared app's. */
  restOf(bot: string): Promise<Rest>;
  /** Writes a bot event durably and runs it (Inbox.accept); false when its key was written before. */
  accept(key: string, events: BotEvent[]): Promise<boolean>;
  /** camelRun's webhook endpoint secret (whsec_…), for `voice.*` events. */
  webhookSecret: string;
  /** How long Discord has to answer a join (10 s). */
  joinTimeoutMs?: number;
  /** The web app's address, for the link to a bot's own Discord app in the shared app's one-bot-per-server refusal. */
  publicUrl?: string;
  /** For forwarding to other nodes (tests). */
  fetch?: typeof globalThis.fetch;
  /**
   * The bot's released version, for each utterance: whether it has a speech handler (`handlers` undefined: not worked
   * out yet), and its manifest (a call from before realtime voice joins again with its wake words).
   */
  released?(bot: string): Promise<{ handlers?: string[]; manifest: { listen?: boolean; speak?: boolean; wakeWords?: string[]; recordVoice?: boolean } } | null>;
  /**
   * The bot's agent a call's realtime brain asks (camelRun's ask_agent; its first agent, keyed by the server), and its
   * persona (that agent's instructions). No agent: the model only talks.
   */
  realtimeAgent?(bot: string, guild: Snowflake): Promise<VoiceAgent>;
  /** A live voice test's agent and persona: the tested code's, as a preview agent (BotAgents.previewVoiceAgent). */
  previewAgent?(bot: string, manifest: BotManifest, preview: { generation: number; code: "saved" | "draft" }): Promise<VoiceAgent>;
}

/**
 * A call's options as camel keeps them: the join's, the voice it speaks in (its name, and its provider when not OpenAI),
 * and whether it was joined again already, in the default voice (`voiceFallback`) or its own (`rejoined`): once a call.
 */
type CallOptions = VoiceJoinOptions & { voiceFallback?: boolean; voiceName?: string; voiceProvider?: string; rejoined?: boolean };

/** A row of voice_calls. */
interface Call {
  app: Snowflake; guild: Snowflake; bot: string; channel: Snowflake; state: "joining" | "live"; session: string | null; voice_session: string | null;
  ignore: Snowflake[]; speak: boolean; options: CallOptions; created_at: Date;
  /** The recording it is making now (ctx.voice.record), if any. */
  recording?: string | null;
  /** Started with a realtime brain: every call since realtime voice became the only voice (calls before it weren't). */
  realtime?: boolean;
  v2?: boolean;
}

/** What ctx.voice.audio tells: the track playing (where it is), those waiting, the volume, whether it is paused. */
export type VoiceAudio = { playing: { id: string; title: string | null; positionMs: number } | null; queue: Array<{ id: string; title: string | null }>; volume: number; paused: boolean };

/** A call the bot is in, as ctx.voice.list tells it. */
export type VoiceCallView = { guild: Snowflake; channel: Snowflake; speaks: boolean; since: number };

/** A join waiting for Discord's two answers. */
interface Pending { channel: Snowflake; sessionId?: string; server?: { endpoint: string | null; token: string }; done(): void }

/** What /internal/voice takes. */
export type VoiceRequest =
  | { op: "join"; v2?: boolean; bot: string; app: Snowflake; guild: Snowflake; channel: Snowflake; name: string; subject: string; bucket?: string; since?: number; speak?: boolean; records?: boolean; options?: VoiceJoinOptions; prompt?: string; realtime?: RealtimeJoin }
  | { op: "leave"; bot: string; app: Snowflake; guild: Snowflake }
  | { op: "refresh"; app: Snowflake; guild: Snowflake; session: string }
  | { op: "ended"; app: Snowflake; guild: Snowflake; session: string; voiceFailure?: boolean; dropped?: boolean };
type VoiceAnswer = { ok: true; result: unknown } | { ok: false; error: string } | { notHere: true };
/** A join's realtime brain: the agent it asks, optional v2 scoped token, the persona it speaks as, and the names that address it (its wake words). */
type RealtimeJoin = { agent: string | null; agentToken?: string; instructions: string; names?: string[]; voiceCharacter?: VoiceCharacter };

/** How long a bot doesn't join a server's voice by itself after it was told to leave, disconnected, or failed to join. */
export const AUTO_JOIN = Object.freeze({ holdMs: 10 * 60_000 });

/**
 * Whether a bot with this manifest joins `channel` by itself when a person enters it: `autoJoin` true or naming the
 * channel. Left out, it doesn't: bots made before auto-join keep joining only when their code does (camel-builder
 * writes `autoJoin: true` for a bot that talks). Never without `listen`.
 */
export function joinsByItself(manifest: { listen?: boolean; speak?: boolean; autoJoin?: boolean | string[] }, channel: Snowflake): boolean {
  if (manifest.listen !== true) return false;
  const auto = manifest.autoJoin ?? false;
  return Array.isArray(auto) ? auto.includes(channel) : auto;
}

/** Why a join nobody asked for is refused: the bot's last call in that channel was one nobody used. */
export const idleHeld = (reason: string) =>
  `camel ended the bot's last call in that voice channel because ${ENDED[reason] ?? "nobody used it"}, so its code doesn't join it again ` +
  "until a person comes into the channel or asks (a command, a message). Don't rejoin on a schedule: catch this, or use the manifest's autoJoin";

/** People named for a realtime brain's notes of who speaks, at most (camelRun's limit), and a name's length. */
const SPEAKERS = Object.freeze({ max: 50, nameChars: 40 });

/** Why camelRun ended a session, as the bot's logs say it. */
const ENDED: Record<string, string> = {
  requested: "it was asked to leave",
  empty: "nobody else was in the channel",
  idle: "nobody spoke for a while",
  max_duration: "the call reached its longest length",
  budget: "the bot's AI budget for today ran out",
  kicked: "the bot was disconnected from the channel",
  credentials: "Discord stopped taking the bot's voice connection",
  error: "the voice connection failed",
};

/**
 * What camel says in the voice channel's chat when it ends a call itself, so the people there know why the bot went
 * (the bot's logs say it too). Not for a leave someone asked for or a disconnect someone did: they know.
 */
const ENDED_NOTE: Record<string, string> = {
  empty: "nobody else was here for a minute",
  idle: "nobody spoke for 30 minutes",
  max_duration: "the call reached 4 hours, the longest camel stays",
  budget: "it used today's free AI budget, and its owner has no credits left; it can join again at midnight UTC, or as soon as they buy credits",
  credentials: "Discord stopped taking its voice connection",
  error: "its voice connection failed",
};

/** Discord's voice channel type (stage channels aren't joined: their audience can't speak). */
const VOICE_CHANNEL = 2;
/**
 * How long camelRun has to start a session (10 s). With Discord's 10 s to answer and the notice, a join fits a command
 * handler's 30 s with time left to reply (a handler cut off at 30 s says "Something went wrong" instead).
 */
const SESSION_TIMEOUT_MS = 10_000;
/** What a bot's app needs in a voice channel to join it (and to post the notice in its chat), by Discord's names. */
const VOICE_NEEDS: ReadonlyArray<readonly [bigint, string]> = [
  [Permissions.VIEW_CHANNEL, "View Channel"], [Permissions.CONNECT, "Connect"], [Permissions.SPEAK, "Speak"], [Permissions.SEND_MESSAGES, "Send Messages"],
];
const log = (type: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ type, ...fields }));
const leaveOp = (guild: Snowflake) => ({ guild_id: guild, channel_id: null, self_mute: true, self_deaf: false });
/** OP 4 into a channel: muted unless the bot talks (`speak` in its manifest), never deafened (it listens). */
const joinOp = (guild: Snowflake, channel: Snowflake, speak: boolean) => ({ guild_id: guild, channel_id: channel, self_mute: !speak, self_deaf: false });
/**
 * What camel tells a channel as a bot joins: always that it transcribes, that it may talk when it does, and for a bot
 * that may record (`recordVoice`), that camel says so when it does.
 */
const noticeText = (name: string, speak: boolean, records = false) => {
  const stored = records ? "Audio is not stored unless camel says here that it is recording." : speak ? "Audio is not stored." : "Audio is not stored; only the text goes to the bot.";
  return speak
    ? `**${plainName(name)}** is listening, transcribing speech and may speak in this channel. ${stored}`
    : `**${plainName(name)}** is listening and transcribing speech in this channel. ${stored}`;
};
/** A bot's name as plain text in the notice: no mentions, no markdown. */
const plainName = (name: string) => name.replace(/[@#<>*_~`|\\]/g, "").slice(0, 80) || "This bot";

export class VoiceCalls {
  readonly #options: VoiceOptions;
  private readonly v2?: VoiceV2;
  readonly #camelRun: CamelRun;
  readonly #pending = new Map<string, Pending>();
  /** Bots seen in each server's voice channels, from this node's gateways: never transcribed. */
  readonly #bots = new Map<Snowflake, Set<Snowflake>>();
  /** People in each server's voice channels and their names, from this node's gateways: a realtime brain's speakers. */
  readonly #people = new Map<Snowflake, Map<Snowflake, { channel: Snowflake; name: string }>>();
  #shared: { gateway(): Pick<Gateway, "shards" | "shardFor"> | undefined; botUserId(): Promise<Snowflake>; rest: Rest } | null = null;
  #apps: AppGateways | null = null;
  /** Work started by gateway dispatches and webhooks, for tests and drain. */
  readonly running = new Set<Promise<unknown>>();

  constructor(options: VoiceOptions) {
    this.#options = options;
    this.v2 = options.v2;
    this.v2?.bindJoin((bot, channel, options) => this.#prepareJoin(bot, channel, options, true));
    this.#camelRun = new CamelRun(options.camelRun);
  }

  /** This node holds (some of) the shared app's shards: joins for servers on them go out here. */
  attachShared(shared: { gateway(): Pick<Gateway, "shards" | "shardFor"> | undefined; botUserId(): Promise<Snowflake>; rest: Rest }): void {
    this.#shared = shared;
  }

  /** This node holds the own apps' connections. */
  attachApps(apps: AppGateways): void {
    this.#apps = apps;
  }

  /** Say in app_nodes which Discord connections this node holds, so other nodes send it their joins. */
  async register(): Promise<void> {
    await registerGateway(this.#options.db, this.#options.node, this.#shared?.gateway()?.shards ?? [], Boolean(this.#apps));
  }

  // The bot's side: ctx.voice, on the node running its event.

  /**
   * ctx.voice.join: be in `channel`, a voice channel in one of the bot's servers: talking with the people there through
   * a realtime brain with `speak`, else muted, transcribing.
   */
  async join(bot: string, channel: Snowflake, options?: { speak?: boolean; options?: CallOptions; wakeWords?: string[]; unasked?: boolean; records?: boolean }): Promise<{ channel: Snowflake; guild: Snowflake }> {
    if (await this.#v2Owns(bot, undefined, true)) return this.v2!.join(bot, channel, options);
    return this.#prepareJoin(bot, channel, options);
  }

  async #v2Owns(bot: string, guild?: Snowflake | null, joining = false, includeJoining = false): Promise<boolean> {
    return Boolean(await (joining ? this.v2?.handles(bot) : this.v2?.owns(bot, guild, includeJoining)));
  }

  async #prepareJoin(bot: string, channel: Snowflake, { speak = false, options = {}, wakeWords = [], unasked = false, records = false }: { speak?: boolean; options?: CallOptions; wakeWords?: string[]; unasked?: boolean; records?: boolean } = {}, v2 = false): Promise<{ channel: Snowflake; guild: Snowflake }> {
    if (!isSnowflake(channel)) throw new HostError("channel must be a voice channel's id");
    const { db, directory } = this.#options;
    // Nobody used its last call there: no person asked for this one (a schedule's keep-alive), so it waits for one.
    if (unasked) {
      const { rows: [held] } = await db.query<{ reason: string }>("select reason from voice_idle_holds where bot = $1 and channel = $2", [bot, channel]);
      if (held) throw new HostError(idleHeld(held.reason));
    }
    const profile = await directory.bot(bot);
    if (!profile) throw new HostError("This bot has no Discord profile");
    const rest = await this.#options.restOf(bot);
    const raw = await rest.get<VoiceChannel>(`/channels/${channel}`).catch(() => null);
    if (!raw?.guild_id || !(await directory.botGuilds(bot)).includes(raw.guild_id)) {
      throw new HostError(`channel ${channel} isn't a voice channel in one of the bot's servers (or the bot can't see it)`);
    }
    if (raw.type !== VOICE_CHANNEL) throw new HostError(`channel ${channel} isn't a voice channel: ctx.voice.join takes a voice channel's id`);
    if (!profile.app) {
      await this.#checkPublicBlock(bot, raw.guild_id);
      try {
        const consent = await publicServers(db, bot, this.#options.publicUrl ?? "https://bots.camelai.com");
        await requirePublicCapability(consent, raw.guild_id, "listen");
        if (speak) await requirePublicCapability(consent, raw.guild_id, "speak");
        if (records) await requirePublicCapability(consent, raw.guild_id, "recordVoice");
      } catch (error) {
        await this.#hold(bot, raw.guild_id, "consent");
        log("voice_consent_refused", { bot, guild: raw.guild_id, channel });
        await this.#botLog(bot, "warn", (error as Error).message);
        throw error;
      }
    }
    const app = profile.app ?? this.#options.sharedAppId;
    // What Discord would refuse without saying why (the join would wait 10 s, then fail): said now, with the grant link.
    const lacking = await this.#lacking(rest, raw.guild_id, raw, speak);
    if (lacking.length) {
      const shared = app === this.#options.sharedAppId;
      const permissions = shared ? await sharedAppPermissions(this.#options.db, raw.guild_id, [bot]) : botPermissions(await this.#manifest(bot));
      const where = raw.name ? `voice channel ${raw.name}` : "that voice channel";
      throw new HostError(`${shared ? "camel's app" : "The bot's Discord app"} lacks ${listed(lacking)} in ${where}, so it can't join. ` +
        `Someone who manages the server can grant ${lacking.length > 1 ? "them" : "it"}: ${grantUrl(app, raw.guild_id, permissions | (speak ? Permissions.SPEAK : 0n))}`);
    }
    const { credit, out, since } = await botCreditNow(this.#options.db, bot);
    // Refused for credit today, its owner's credit unchanged since (bot_credit_out): refused as camelRun would, before joining.
    if (out) {
      limitHit("ai_budget", bot, null);
      throw new HostError(LISTEN_CREDIT_USED);
    }
    const realtime = speak || v2 ? await this.#realtime(bot, raw.guild_id, profile.name, options.style, wakeWords) : undefined;
    if (realtime) {
      const { rows: [released] } = await this.#options.db.query<{ manifest: BotManifest }>(
        "select v.manifest from bot_versions v join bot_releases r on r.bot = v.bot and r.version = v.version where v.bot = $1", [bot]);
      realtime.voiceCharacter = released?.manifest.voiceCharacter;
    }
    const joined = await this.#toGateway(app, raw.guild_id, {
      op: "join", ...(v2 ? { v2 } : {}), bot, app, guild: raw.guild_id, channel, name: profile.name, subject: credit.subject, bucket: credit.bucket, since, ...(speak ? { speak } : {}), ...(records ? { records } : {}),
      // Its names and the words it expects help the transcription hear them.
      options, prompt: transcriptionPrompt(profile.name, wakeWords, options.vocabulary), ...(realtime ? { realtime } : {}),
    }) as { channel: Snowflake; guild: Snowflake };
    await db.query("delete from voice_idle_holds where bot = $1 and guild = $2", [bot, raw.guild_id]);
    return joined;
  }

  /**
   * A call's realtime brain: the agent it asks and the persona it speaks as (who the bot is by name and description,
   * its agent's instructions, and the join's `style`), and with wake words in its manifest the names that address it
   * (in a group, only turns that name it, or from someone talking with it, are answered; without, the model judges).
   */
  async #realtime(bot: string, guild: Snowflake, name: string, style?: string, wakeWords: string[] = []): Promise<RealtimeJoin> {
    const { rows: [row] } = await this.#options.db.query<{ description: string | null }>("select description from discord_bots where bot = $1", [bot]);
    const found = await this.#options.realtimeAgent?.(bot, guild).catch(error => {
      console.error(JSON.stringify({ type: "voice_realtime_agent_failed", bot, error: (error as Error).message.slice(0, 200) }));
      return null;
    });
    return realtimePersona({ name, description: row?.description ?? null, instructions: found?.instructions ?? null, style, agent: found?.agent ?? null, agentToken: found?.agentToken ?? null, abilities: found?.abilities, wakeWords });
  }

  /**
   * ctx.voice.channelOf: the voice channel `user` is in now in `guild` (one of the bot's servers), or null. Discord's
   * own record (GET /guilds/{guild}/voice-states/{user}), as the bot's app sees it: for "join me".
   */
  async channelOf(bot: string, guild: Snowflake, user: Snowflake): Promise<Snowflake | null> {
    if (await this.#v2Owns(bot, guild)) return this.v2!.channelOf(bot, guild, user);
    if (!isSnowflake(guild)) throw new HostError("guild must be a server's id");
    if (!isSnowflake(user)) throw new HostError("user must be a member's id");
    if (!(await this.#options.directory.botGuilds(bot)).includes(guild)) throw new HostError(`server ${guild} isn't one of the bot's servers`);
    const rest = await this.#options.restOf(bot);
    try {
      const state = await rest.get<{ channel_id?: Snowflake | null }>(`/guilds/${guild}/voice-states/${user}`);
      return state?.channel_id ?? null;
    } catch (error) {
      // Not in voice: Discord's Unknown Voice State (10065), a 404.
      if (error instanceof DiscordApiError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * What the bot's app lacks in a voice channel of `guild` to join it (View Channel, Connect, Send Messages for the
   * notice, and Speak when it talks), from the server's roles, its member and the channel's overwrites. None when
   * Discord can't say (the check is a courtesy: the join itself still decides).
   */
  async #lacking(rest: Rest, guild: Snowflake, channel: VoiceChannel, speak: boolean): Promise<string[]> {
    try {
      const me = await rest.get<{ id: Snowflake }>("/users/@me");
      const [roles, member] = await Promise.all([rest.get<RawRole[]>(`/guilds/${guild}/roles`), rest.get<{ roles: Snowflake[] }>(`/guilds/${guild}/members/${me.id}`)]);
      const allowed = channelPermissions(guild, roles, { id: me.id, roles: member.roles }, channel.permission_overwrites ?? []);
      return VOICE_NEEDS.filter(([bit]) => speak || bit !== Permissions.SPEAK).filter(([bit]) => !(allowed & bit)).map(([, name]) => name);
    } catch {
      return [];
    }
  }

  /** The bot's newest version's manifest (what its grant link asks for). */
  async #manifest(bot: string): Promise<Parameters<typeof botPermissions>[0]> {
    const { rows } = await this.#options.db.query("select manifest from bot_versions where bot = $1 order by version desc limit 1", [bot]);
    return rows[0]?.manifest ?? null;
  }

  /** ctx.voice.list: the calls the bot is in now (one per server at most). */
  async list(bot: string): Promise<VoiceCallView[]> {
    if (await this.#v2Owns(bot)) return this.v2!.list(bot);
    const { rows } = await this.#options.db.query<Call>("select * from voice_calls where bot = $1 and state = 'live' order by created_at", [bot]);
    return rows.map(call => ({ guild: call.guild, channel: call.channel, speaks: call.speak, since: new Date(call.created_at).getTime() }));
  }

  /**
   * ctx.voice.leave: leave `guild`'s voice (the event's server, or the one server the bot listens in, when null). Asked
   * by the bot (`hold`), it doesn't join there by itself again for AUTO_JOIN.holdMs.
   */
  async leave(bot: string, guild: Snowflake | null, { hold = true }: { hold?: boolean } = {}): Promise<{ left: boolean }> {
    if (await this.#v2Owns(bot, guild, false, true)) return this.v2!.leave(bot, guild, { hold });
    if (guild !== null && !isSnowflake(guild)) throw new HostError("guild must be a server's id");
    const { rows } = await this.#options.db.query<Call>("select * from voice_calls where bot = $1 and ($2::text is null or guild = $2)", [bot, guild]);
    if (!rows.length) return { left: false };
    if (rows.length > 1) throw new HostError("The bot listens in more than one server: pass the server's id (ctx.voice.leave(guild))");
    const call = rows[0]!;
    if (hold) await this.#hold(bot, call.guild, "left");
    return await this.#toGateway(call.app, call.guild, { op: "leave", bot, app: call.app, guild: call.guild }) as { left: boolean };
  }

  /** ctx.voice.stop: cut off what the bot is saying, in `guild` or its only call (its realtime brain goes on listening). */
  async stop(bot: string, guild: Snowflake | null): Promise<{ stopped: boolean }> {
    if (await this.#v2Owns(bot, guild)) return this.v2!.stop(bot, guild);
    const call = await this.#botCall(bot, guild);
    if (!call.speak) return { stopped: false };
    return this.#camelRun.stopSpeaking(call.session!);
  }

  // Recordings (ctx.voice.record, the manifest's `recordVoice`): camelRun records the call's audio (qaml-ai/run's voice
  // recordings); camel tells the channel as one starts and stops, and people who come in while it records.

  /**
   * ctx.voice.record.start: record the bot's call in `guild` (its only one, when null). camel's notice goes first: a
   * recording people weren't told of never starts.
   */
  async recordStart(bot: string, guild: Snowflake | null, given: unknown): Promise<{ id: string; guild: Snowflake; channel: Snowflake; tracks: "mixed" | "speakers"; maxMinutes: number }> {
    if (await this.#v2Owns(bot, guild)) return this.v2!.recordStart(bot, guild, given);
    const { tracks, maxMinutes } = recordOptions(given);
    const call = await this.#botCall(bot, guild);
    if (call.recording) throw new HostError("The bot is recording that call already: ctx.voice.record.stop() first");
    const { db } = this.#options;
    const name = (await this.#options.directory.bot(bot))?.name ?? "This bot";
    const rest = await this.#options.restOf(bot);
    const say = (content: string) => rest.post(`/channels/${call.channel}/messages`, { body: { content, allowed_mentions: { parse: [] } } });
    try {
      await say(recordingNotice(name, maxMinutes));
    } catch (error) {
      console.error(JSON.stringify({ type: "voice_recording_notice_failed", bot, guild: call.guild, error: (error as Error).message.slice(0, 200) }));
      throw new HostError("camel couldn't post the notice that the bot is recording in the voice channel's chat (it needs Send Messages there), so it didn't record");
    }
    let started: CamelRunRecording;
    try {
      started = await this.#camelRun.startRecording(call.session!, {
        tracks, maxMinutes, maxBytes: RECORDING.maxBytes, retentionHours: RECORDING.retentionDays * 24, metadata: { botId: bot, guild: call.guild },
      });
    } catch (error) {
      const { status, code } = error as CamelRunError;
      console.error(JSON.stringify({ type: "voice_recording_refused", bot, guild: call.guild, status: status ?? null, code: code ?? null }));
      await say(`**${plainName(name)}** didn't start recording after all.`).catch(() => {});
      throw new HostError(status === 404 ? "Recording voice calls isn't available yet"
        : status === 409 && code === "VOICE_RECORDING_EXISTS" ? "The bot is recording that call already: ctx.voice.record.stop() first"
        : status === 409 ? "The bot's voice call there just ended" : "camel couldn't start recording; try again");
    }
    await db.query("insert into voice_recordings (id, bot, guild, channel, session, tracks, max_minutes) values ($1, $2, $3, $4, $5, $6, $7)",
      [started.id, bot, call.guild, call.channel, call.session, tracks, maxMinutes]);
    await db.query("update voice_calls set recording = $3 where app = $1 and guild = $2 and session = $4", [call.app, call.guild, started.id, call.session]);
    log("voice_recording_started", { bot, guild: call.guild, recording: started.id, tracks, maxMinutes });
    return { id: started.id, guild: call.guild, channel: call.channel, tracks, maxMinutes };
  }

  /**
   * ctx.voice.record.stop: stop the bot's recording in `guild` (its only call, when null) and answer its files (camelRun
   * makes them in a second or two). Files that take longer, and a recording that ended by itself meanwhile, come to the
   * `recording` handler instead.
   */
  async recordStop(bot: string, guild: Snowflake | null): Promise<VoiceRecording> {
    if (await this.#v2Owns(bot, guild)) return this.v2!.recordStop(bot, guild);
    const call = await this.#botCall(bot, guild);
    if (!call.recording) throw new HostError("The bot isn't recording there: ctx.voice.record.start() first");
    const { db } = this.#options;
    await db.query("update voice_recordings set stopping_at = now() where id = $1 and state = 'recording'", [call.recording]);
    let view: CamelRunRecording;
    try {
      view = await this.#camelRun.stopRecording(call.session!);
    } catch (error) {
      await db.query("update voice_recordings set stopping_at = null where id = $1", [call.recording]);
      if ((error as CamelRunError).code === "VOICE_NOT_RECORDING") throw new HostError("The recording had ended already (its limit): it comes to the recording handler");
      throw new HostError("camel couldn't stop the recording; try again");
    }
    if (view.state !== "ready") {
      // Its files come later, with camelRun's webhook: to the recording handler then.
      await db.query("update voice_recordings set stopping_at = null where id = $1", [view.id]);
      throw new HostError(view.state === "failed" ? "The recording failed: camel couldn't make its files" : "The recording stopped, and its files are still being made: they come to the recording handler");
    }
    const ended = await this.#recordingEnded(view);
    if (!ended) throw new HostError("The recording had ended already: it comes to the recording handler");
    return ended;
  }

  /** ctx.voice.record.get: one of the bot's recordings again, while camelRun keeps it. */
  async recording(bot: string, id: string): Promise<VoiceRecording> {
    if (this.v2 && localRecording(id)) return this.v2!.recording(bot, id);
    const row = await this.#recordingRow(bot, id);
    if (row.state === "recording") throw new HostError("That recording is still going: ctx.voice.record.stop() first");
    const view = await this.#camelRun.recording(id).catch(() => null);
    if (!view || view.state !== "ready") throw new HostError(view?.state === "failed" ? "That recording failed: it has no files" : `That recording's files are gone: camel keeps them ${RECORDING.retentionDays} days`);
    return recordingOf(row, view);
  }

  /** ctx.voice.record.delete: delete one of the bot's recordings now, rather than when it expires. */
  async deleteRecording(bot: string, id: string): Promise<{ deleted: boolean }> {
    if (this.v2 && localRecording(id)) return this.v2!.deleteRecording(bot, id);
    const { rows: [row] } = await this.#options.db.query<RecordingRow>("select * from voice_recordings where id = $1 and bot = $2", [id, bot]);
    if (!row) return { deleted: false };
    if (row.state === "recording") throw new HostError("That recording is still going: ctx.voice.record.stop() first");
    await this.#camelRun.deleteRecording(id);
    await this.#options.db.query("delete from voice_recordings where id = $1", [id]);
    log("voice_recording_deleted", { bot, recording: id });
    return { deleted: true };
  }

  /** One of a recording's files, for the event's files (`maxBytes`: what the event has room for). */
  async recordingFile(bot: string, id: string, name: string, maxBytes: number): Promise<Uint8Array> {
    if (this.v2 && localRecording(id)) return this.v2!.recordingFile(bot, id, name, maxBytes);
    await this.#recordingRow(bot, id);
    return this.#camelRun.recordingFile(id, name, maxBytes);
  }

  /**
   * Every recording of a deleted bot's, stopped and deleted at camelRun. One camelRun can't delete now is logged and
   * left to expire there (RECORDING.retentionDays): a deletion never waits on it.
   */
  async forgetRecordings(bot: string): Promise<void> {
    const { rows } = await this.#options.db.query<RecordingRow>("select * from voice_recordings where bot = $1", [bot]);
    for (const row of rows) {
      if (this.v2 && localRecording(row.id)) {
        if (row.state === "recording") await this.leave(bot, row.guild, { hold: false });
        await this.v2.deleteRecording(bot, row.id);
        continue;
      }
      try {
        if (row.state === "recording") await this.#camelRun.stopRecording(row.session).catch(() => {});
        await this.#camelRun.deleteRecording(row.id);
      } catch (error) {
        console.error(JSON.stringify({ type: "voice_recording_delete_failed", bot, recording: row.id, error: (error as Error).message.slice(0, 200) }));
      }
      await this.#options.db.query("delete from voice_recordings where id = $1", [row.id]);
    }
  }

  async #recordingRow(bot: string, id: string): Promise<RecordingRow> {
    if (typeof id !== "string" || !/^vr_[a-f0-9]{24}$/.test(id)) throw new HostError("id must be one of the bot's recordings' ids (vr_…)");
    const { rows: [row] } = await this.#options.db.query<RecordingRow>("select * from voice_recordings where id = $1 and bot = $2", [id, bot]);
    if (!row) throw new HostError("That isn't one of the bot's recordings");
    return row;
  }

  /**
   * A recording ended (camelRun's answer to a stop, or its webhook): its row marked ended once, the call no longer
   * recording, and camel's line in the voice channel's chat. Null when it was marked ended already.
   */
  async #recordingEnded(view: CamelRunRecording): Promise<VoiceRecording | null> {
    const { db } = this.#options;
    const { rows: [row] } = await db.query<RecordingRow>(`
      update voice_recordings set state = 'ended', ended_by = $2, ended_at = now(), expires_at = to_timestamp($3 / 1000.0), stopping_at = null
      where id = $1 and state = 'recording' returning *`, [view.id, endedBy(view.endReason), view.expiresAt ?? Date.now()]);
    if (!row) return null;
    await db.query("update voice_calls set recording = null where recording = $1", [view.id]);
    log("voice_recording_ended", { bot: row.bot, guild: row.guild, recording: view.id, reason: view.endReason, state: view.state, seconds: view.seconds, files: view.files.length });
    try {
      const name = (await this.#options.directory.bot(row.bot))?.name ?? "This bot";
      const rest = await this.#options.restOf(row.bot);
      await rest.post(`/channels/${row.channel}/messages`, { body: { content: `**${plainName(name)}** stopped recording this voice channel${RECORDING_ENDED[endedBy(view.endReason)]?.(row.max_minutes) ?? ""}.`, allowed_mentions: { parse: [] } } });
    } catch (error) {
      console.error(JSON.stringify({ type: "voice_recording_notice_failed", bot: row.bot, guild: row.guild, error: (error as Error).message.slice(0, 200) }));
    }
    return recordingOf(row, view);
  }

  /**
   * camelRun's `voice.recording.ended`: a recording ended without the bot's own stop answering it (its limits, its call
   * ended, a stop whose files took longer): to the bot's `recording` handler, once, or its logs say where it is.
   */
  async #recordingWebhook(id: string, data: Record<string, any>): Promise<void> {
    const view = data.recording as CamelRunRecording | undefined;
    if (!view?.id) return;
    const { rows: [row] } = await this.#options.db.query<RecordingRow>("select * from voice_recordings where id = $1", [view.id]);
    // The bot's own stop is waiting for camelRun's answer, which gives it the recording.
    if (!row || (view.endReason === "stopped" && row.stopping_at && Date.now() - new Date(row.stopping_at).getTime() < 60_000)) return;
    const ended = await this.#recordingEnded(view);
    if (!ended) return;
    if (view.state !== "ready") {
      await this.#botLog(row.bot, "warn", `camel: recording ${view.id} in voice channel ${row.channel} failed: its files couldn't be made`);
      return;
    }
    const released = await this.#options.released?.(row.bot) ?? null;
    // Its handlers not worked out yet (`handlers` undefined): the event goes, and runs if it has one.
    if (released && released.handlers?.includes("recording") !== false) {
      const event: RecordingEvent = { kind: "recording", bot: row.bot, guild: row.guild, channel: row.channel, user: null, at: Date.now(), recording: ended };
      await this.#options.accept(`voice-recording:${id}`, [event]);
    } else {
      await this.#botLog(row.bot, "info", `camel: recording ${view.id} ended (${ended.endedBy}); the bot has no recording handler: ctx.voice.record.get("${view.id}") gets it until ${new Date(ended.expiresAt).toISOString().slice(0, 10)}`);
    }
  }

  /** People who came into a recorded call's channel are told, once a minute a channel at most. */
  async #recordingReminder(app: Snowflake, guild: Snowflake, channel: Snowflake): Promise<void> {
    const call = await this.#call(app, guild);
    if (!call?.recording || call.channel !== channel) return;
    const last = this.#reminded.get(channel) ?? 0;
    if (Date.now() - last < RECORDING.reminderMs) return;
    this.#reminded.set(channel, Date.now());
    try {
      const name = (await this.#options.directory.bot(call.bot))?.name ?? "This bot";
      const rest = await this.#options.restOf(call.bot);
      await rest.post(`/channels/${channel}/messages`, { body: { content: `**${plainName(name)}** is recording this voice channel: everyone's voice here is saved as audio. Leave the channel if you don't want to be recorded.`, allowed_mentions: { parse: [] } } });
    } catch (error) {
      console.error(JSON.stringify({ type: "voice_recording_notice_failed", bot: call.bot, guild, error: (error as Error).message.slice(0, 200) }));
    }
  }

  /** When each recorded channel's people were last told it records (#recordingReminder). */
  readonly #reminded = new Map<Snowflake, number>();

  /**
   * ctx.voice.say: the bot says `text`, word for word, in its call's voice (camelRun's text to speech, on the bot's
   * budget as its speech is), after what it is saying (`interrupt`: at once), in `guild` or its only call.
   */
  async say(bot: string, guild: Snowflake | null, text: string, options: { interrupt?: boolean } = {}): Promise<{ queued: number }> {
    if (await this.#v2Owns(bot, guild)) return this.v2!.say(bot, guild, text, options);
    const call = await this.#talkingCall(bot, guild);
    const { queued } = await this.#output(() => this.#camelRun.say(call.session!, { text, ...(options.interrupt ? { interrupt: true } : {}) }));
    log("voice_say", { bot, guild: call.guild, session: call.session, chars: text.length, interrupt: Boolean(options.interrupt) });
    return { queued };
  }

  /** ctx.voice.prompt: the call's voice model speaks up on its own about `instructions`, in its own words. */
  async prompt(bot: string, guild: Snowflake | null, instructions: string, options: { interrupt?: boolean } = {}): Promise<{ queued: number }> {
    if (await this.#v2Owns(bot, guild)) return this.v2!.prompt(bot, guild, instructions, options);
    const call = await this.#talkingCall(bot, guild);
    const { queued } = await this.#output(() => this.#camelRun.promptVoice(call.session!, { instructions, ...(options.interrupt ? { interrupt: true } : {}) }));
    log("voice_prompt", { bot, guild: call.guild, session: call.session, chars: instructions.length });
    return { queued };
  }

  /** ctx.voice.play: queue audio in the call, by https URL (camelRun reads it as it plays) or as the file's bytes. */
  async play(bot: string, guild: Snowflake | null, source: { url: string } | { bytes: Uint8Array }, options: { title?: string; next?: boolean; volume?: number } = {}): Promise<{ track: string; position: number }> {
    if (await this.#v2Owns(bot, guild)) return this.v2!.play(bot, guild, source, options);
    const call = await this.#talkingCall(bot, guild);
    const queued = await this.#output(() => this.#camelRun.playAudio(call.session!, source, options));
    log("voice_play", { bot, guild: call.guild, session: call.session, track: queued.track.id, source: queued.track.source });
    return { track: queued.track.id, position: queued.position };
  }

  /** ctx.voice.audio: what the call plays and has waiting, after `action` (pause, resume, skip, stop) and `volume`. */
  async audio(bot: string, guild: Snowflake | null, control?: { action?: "pause" | "resume" | "skip" | "stop"; volume?: number }): Promise<VoiceAudio> {
    if (await this.#v2Owns(bot, guild)) return this.v2!.audio(bot, guild, control);
    const call = await this.#talkingCall(bot, guild);
    const state = await this.#output(() => this.#camelRun.audio(call.session!, control));
    const track = (entry: VoiceTrack) => ({ id: entry.id, title: entry.title });
    return {
      playing: state.playing ? { ...track(state.playing), positionMs: state.playing.positionMs } : null,
      queue: state.queue.map(track), volume: state.volume, paused: state.paused,
    };
  }

  /** The bot's live call that talks (its realtime brain says and plays), in `guild` or its only one. */
  async #talkingCall(bot: string, guild: Snowflake | null): Promise<Call> {
    const call = await this.#botCall(bot, guild);
    if (!call.speak || !call.realtime || !call.session) throw new HostError("The bot joined that call to listen only: saying and playing need `speak: true` in the manifest (it joins again when that is released)");
    return call;
  }

  /** A say, prompt or audio call to camelRun, its refusals said as the bot's code can act on them. */
  async #output<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof CamelRunError)) throw error;
      const { status, code, message } = error;
      throw new HostError(
        status === 404 ? "Saying and playing in voice aren't available yet, or the call just ended"
          : status === 409 ? "The bot's voice call just ended: ctx.voice.join again"
          : status === 503 ? "The bot's voice call is moving between camel's servers; try again in a moment"
          : status === 402 ? creditRefused(error) ? "This bot's owner has used today's AI budget for their bots and has no credits left. It can speak again at midnight UTC, or as soon as they buy credits." : "The AI service has reached its limit; try again later"
          // Its own words: the queue is full, the file too big, the format or URL not one it plays.
          : status === 400 || status === 413 || status === 415 || status === 422 || status === 429 ? message || `camelRun answered ${status}${code ? ` (${code})` : ""}`
          : "camel couldn't reach the bot's voice call; try again");
    }
  }

  // Live voice tests: the owner's browser as the call (camelRun's provider "browser"), from the bot's test channel.

  /**
   * Start a live voice test of `bot` for its owner: a camelRun session with a realtime brain, as live, that their
   * browser joins with its socket (the answer's `url`, a short-lived token in it). The persona and agent are the tested
   * code's (`agent`: a preview agent, on the owner's camel-builder day). What it hears comes back through the browser
   * (heard), never webhooks; the owner's camel-builder day pays, as previews do. One at a time per bot and owner: a new
   * one ends the last.
   */
  async startTest(input: { bot: string; owner: string; name: string; options: VoiceJoinOptions; wakeWords: string[]; manifest: BotManifest; preview: { generation: number; code: "saved" | "draft" } }): Promise<{ session: string; url: string; expiresAt: number | string; speaks: boolean }> {
    const { db } = this.#options;
    const { rows: before } = await db.query<{ session: string }>("update preview_voice_sessions set ended_at = now() where bot = $1 and owner = $2 and ended_at is null returning session", [input.bot, input.owner]);
    for (const { session } of before) await this.#camelRun.endVoiceSession(session).catch(() => {});
    const { options } = input;
    const speaks = input.manifest.speak === true;
    const { rows: [row] } = await db.query<{ description: string | null }>("select description from discord_bots where bot = $1", [input.bot]);
    const agent = !speaks ? null : await this.#options.previewAgent?.(input.bot, input.manifest, input.preview).catch(error => {
      console.error(JSON.stringify({ type: "voice_test_agent_failed", bot: input.bot, error: (error as Error).message.slice(0, 200) }));
      return null;
    }) ?? null;
    const realtime = realtimePersona({ name: input.name, description: row?.description ?? null, instructions: agent?.instructions ?? null, style: options.style, agent: agent?.agent ?? null, agentToken: agent?.agentToken ?? null, abilities: agent?.abilities, wakeWords: input.wakeWords });
    const voice = options.voice ?? input.manifest.voiceCharacter ?? await savedVoice(db, input.bot);
    const selectedVoice = sessionVoice(voice);
    const common = {
      subject: input.owner, bucket: BUILDER_BUCKET, context: { bot: input.bot, preview: true }, metadata: { preview: true, botId: input.bot }, emptySeconds: 300, maxMinutes: 30,
      ...(options.pauseMs ? { silenceMs: options.pauseMs } : {}), ...(options.language ? { language: options.language } : {}),
      prompt: transcriptionPrompt(input.name, input.wakeWords, options.vocabulary),
    };
    let created;
    try {
      const voiceHeaders = realtime.agentToken ? { "x-camelrun-v2-agent-token": realtime.agentToken } : undefined;
      created = speaks ? await this.#camelRun.createBrowserVoiceSession({
        ...common, deliver: { webhooks: false, ...(realtime.agent ? { agent: realtime.agent } : {}) },
        // As live: a join option, the manifest character, then the saved Voice setting.
        ...(typeof voice === "string" ? { voice: selectedVoice.voice } : {}), ...(options.bargeIn !== undefined ? { bargeIn: options.bargeIn } : {}),
        brain: "realtime", realtime: { instructions: realtime.instructions, ...selectedVoice }, ...(realtime.names ? { addressing: { names: realtime.names } } : {}),
      }, voiceHeaders) : await listening(body => this.#camelRun.createBrowserVoiceSession(body), { ...common, deliver: { webhooks: false as const } });
    } catch (error) {
      const { status, code } = error as CamelRunError;
      console.error(JSON.stringify({ type: "voice_test_refused", bot: input.bot, status: status ?? null, code: code ?? null }));
      if (status === 402) limitHit("builder_budget", input.bot, input.owner);
      throw new HostError(status === 400 || status === 404 ? "Live voice tests aren't available yet: type what someone says"
        : status === 402 ? "Your camel-builder budget for today is used up: tests come back tomorrow (midnight UTC)" : "The live call couldn't start; try again");
    }
    await db.query("insert into preview_voice_sessions (session, bot, owner, options, speaks) values ($1, $2, $3, $4, $5)", [created.id, input.bot, input.owner, JSON.stringify(options), speaks]);
    await db.query("delete from preview_voice_sessions where ended_at < now() - interval '1 day'");
    const url = `${created.browser.url}${created.browser.url.includes("?") ? "&" : "?"}token=${encodeURIComponent(created.browser.token)}`;
    log("voice_test_started", { bot: input.bot, session: created.id, agent: Boolean(realtime.agent) });
    return { session: created.id, url, expiresAt: created.browser.expiresAt, speaks };
  }

  /** A live test's session, if it is the owner's for this bot and not ended. */
  async testSession(session: string, bot: string, owner: string): Promise<{ options: VoiceJoinOptions; speaks: boolean } | null> {
    const { rows: [row] } = await this.#options.db.query("select options, speaks from preview_voice_sessions where session = $1 and bot = $2 and owner = $3 and ended_at is null", [session, bot, owner]);
    return row ? { options: row.options, speaks: row.speaks } : null;
  }

  /**
   * A voice's preview (Settings → Voice): `text` said in `voice` by camelRun's POST /v1/speech, streamed back as WAV
   * as it is made and kept nowhere. It names no provider, so OpenAI's text to speech says it, in the OpenAI voice a call
   * speaks in (`callVoice`): the same voice as the call. Paid from the owner's camel-builder day, as previews are.
   * Throws HostError saying why when camelRun can't make it.
   */
  async previewVoice(input: { bot: string; owner: string; voice: string; text: string; signal?: AbortSignal }): Promise<{ audio: ReadableStream<Uint8Array>; contentType: string }> {
    try {
      return await this.#camelRun.speech({
        text: input.text, voice: callVoice(input.voice), subject: input.owner, bucket: BUILDER_BUCKET, context: { bot: input.bot, preview: true },
      }, input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)]) : undefined);
    } catch (error) {
      const { status, code } = error as CamelRunError;
      console.error(JSON.stringify({ type: "voice_preview_refused", bot: input.bot, status: status ?? null, code: code ?? null }));
      if (status === 402) limitHit("builder_budget", input.bot, input.owner);
      throw new HostError(status === 404 ? "Voice previews aren't available yet"
        : status === 402 ? "Your camel-builder budget for today is used up: previews come back tomorrow (midnight UTC)"
        : status === 400 && code !== "SPEECH_UNAVAILABLE" ? "camel couldn't say that line: try other words" : "The preview couldn't be made; try again");
    }
  }

  /** End a live test (the browser hung up, or the person closed it). */
  async endTest(session: string, bot: string, owner: string): Promise<{ ended: boolean }> {
    const { rowCount } = await this.#options.db.query("update preview_voice_sessions set ended_at = now() where session = $1 and bot = $2 and owner = $3 and ended_at is null", [session, bot, owner]);
    if (rowCount) await this.#camelRun.endVoiceSession(session).catch(() => {});
    return { ended: !!rowCount };
  }

  /** The bot's live call in `guild`, or its only one. */
  async #botCall(bot: string, guild: Snowflake | null): Promise<Call> {
    if (guild !== null && !isSnowflake(guild)) throw new HostError("guild must be a server's id");
    const { rows } = await this.#options.db.query<Call>("select * from voice_calls where bot = $1 and ($2::text is null or guild = $2) and state = 'live'", [bot, guild]);
    if (!rows.length) throw new HostError("The bot isn't in a voice channel there: ctx.voice.join first");
    if (rows.length > 1) throw new HostError("The bot is in voice in more than one server: pass the server's id");
    return rows[0]!;
  }

  /** Run a request on the node holding the connection for `app` and `guild`: this one when it does, else each that may. */
  async #toGateway(app: Snowflake, guild: Snowflake, request: VoiceRequest): Promise<unknown> {
    const here = await this.handle(request, { local: true });
    if (!("notHere" in here)) return answer(here);
    for (const node of await gatewayNodes(this.#options.db, this.#options.node, this.#options.sharedAppId, app, guild)) {
      let response: Response;
      try {
        response = await (this.#options.fetch ?? fetch)(new URL("/internal/voice", node.url), {
          method: "POST", headers: { "content-type": "application/json", [INTERNAL_SECRET_HEADER]: this.#options.internalSecret },
          body: JSON.stringify(request), signal: AbortSignal.timeout(40_000),
        });
      } catch (error) {
        console.error(JSON.stringify({ type: "voice_forward_failed", node: node.node, op: request.op, error: (error as Error).message }));
        continue;
      }
      if (!response.ok) {
        console.error(JSON.stringify({ type: "voice_forward_failed", node: node.node, op: request.op, status: response.status }));
        continue;
      }
      const answered = await response.json() as VoiceAnswer;
      if (!("notHere" in answered)) return answer(answered);
    }
    // No node holds the connection: a leave still ends the listening (Discord drops the bot from voice with it).
    if (request.op !== "join") return answer(await this.handle(request, { local: false }));
    throw new HostError("camel's connection to Discord for that server is reconnecting; try again in a minute");
  }

  // The gateway node's side.

  /**
   * A request for the connection holding `app` and `guild` (/internal/voice, or this node's own): `notHere` when this
   * node doesn't hold it live. `local: false` does what can be done without it (a leave's row and session).
   */
  async handle(request: VoiceRequest, { local = true } = {}): Promise<VoiceAnswer> {
    const link = await this.#link(request.app, request.guild);
    if (!link && local) return { notHere: true };
    try {
      if (request.op === "refresh") {
        const call = await this.#call(request.app, request.guild);
        if (link && call?.state === "live" && call.session === request.session) {
          if (!link.command(GatewayOp.VOICE_STATE_UPDATE, joinOp(call.guild, call.channel, call.speak))) {
            throw new HostError("The bot's Discord gateway is reconnecting; voice credentials could not be refreshed");
          }
        }
        return { ok: true, result: null };
      }
      if (request.op === "join") return { ok: true, result: await this.#join(link!, request) };
      if (request.op === "leave") return { ok: true, result: await this.#leave(link, request.app, request.guild, { bot: request.bot }) };
      return { ok: true, result: await this.#ended(link, request) };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: error.message };
      throw error;
    }
  }

  async #link(app: Snowflake, guild: Snowflake): Promise<Link | null> {
    if (app !== this.#options.sharedAppId) return this.#apps?.link(app) ?? null;
    const shard = this.#shared?.gateway()?.shardFor(guild);
    if (!this.#shared || !shard?.live) return null;
    return { botUserId: await this.#shared.botUserId(), rest: this.#shared.rest, command: (op, d) => shard.command(op, d) };
  }

  async #join(link: Link, request: Extract<VoiceRequest, { op: "join" }>): Promise<{ channel: Snowflake; guild: Snowflake }> {
    if (request.v2) {
      if (!this.v2) throw new HostError("This gateway node does not support voice v2");
      return this.v2.joinGateway(link, request, noticeText(request.name, request.speak === true, request.records === true));
    }
    const { db } = this.#options;
    const { bot, app, guild, channel } = request;
    // Claim under the same lock as removal/blocking, so a delayed gateway request cannot join after removal.
    const speak = request.speak === true;
    const claimed = await transaction(db, async sql => {
      await lockPublicBot(sql, bot);
      await this.#checkPublicBlock(bot, guild, sql);
      if (!(await sql.query("select 1 from discord_bindings where bot = $1 and guild = $2", [bot, guild])).rowCount) throw new HostError("The bot is no longer in that server");
      await sql.query("delete from voice_calls where app = $1 and guild = $2 and not v2 and state = 'joining' and updated_at < now() - interval '1 minute'", [app, guild]);
      return sql.query("insert into voice_calls (app, guild, bot, channel, state, node, speak, agent_id) values ($1, $2, $3, $4, 'joining', $5, $6, $7) on conflict (app, guild) do nothing",
        [app, guild, bot, channel, this.#options.node, speak, request.realtime?.agent ?? null]);
    });
    if (!claimed.rowCount) {
      const { rows: [call] } = await db.query<Call>("select * from voice_calls where app = $1 and guild = $2", [app, guild]);
      if (!call) throw new HostError("The bot's voice call there just ended; try again");
      if (call.bot !== bot) {
        const other = await this.#options.directory.bot(call.bot);
        throw new HostError(sharedAppBusy(other?.name ?? null, request.name, this.#options.publicUrl));
      }
      if (call.v2) throw new HostError("Leave the current v2 call before changing its voice service");
      if (call.state === "joining") throw new HostError("The bot is joining voice in this server already");
      // Already in: a move. Discord answers with the bot's new channel, which is forwarded to camelRun (`#self`).
      if (call.channel !== channel && !link.command(GatewayOp.VOICE_STATE_UPDATE, joinOp(guild, channel, call.speak))) {
        throw new HostError("camel's connection to Discord is reconnecting; try again in a minute");
      }
      // Its options as given now: camel's own (only, style) apply at once, and whom camelRun ignores is told it.
      // camelRun's others (voice, bargeIn, pauseMs, language, vocabulary) stay as the session started, and so does camel's
      // record of its voice and whether it was joined again.
      const { voiceFallback, voiceName, voiceProvider, rejoined } = call.options;
      const options: CallOptions = {
        ...request.options, ...(voiceFallback ? { voiceFallback } : {}), ...(voiceName ? { voiceName } : {}), ...(voiceProvider ? { voiceProvider } : {}), ...(rejoined ? { rejoined } : {}),
      };
      const ignore = [...new Set([...call.ignore, ...options.ignore ?? []])].slice(0, 50);
      if (call.session && ignore.length !== call.ignore.length) await this.#camelRun.updateVoiceSession(call.session, { ignoreUserIds: ignore });
      await db.query("update voice_calls set options = $3, ignore = $4, agent_id = $5, updated_at = now() where app = $1 and guild = $2", [app, guild, JSON.stringify(options), JSON.stringify(ignore), request.realtime?.agent ?? null]);
      return { channel, guild };
    }
    const key = `${app}:${guild}`;
    let pending!: Pending;
    const answered = new Promise<void>(resolve => { pending = { channel, done: resolve }; });
    this.#pending.set(key, pending);
    const fail = async (message: string, session?: string) => {
      this.#pending.delete(key);
      await db.query("delete from voice_calls where app = $1 and guild = $2 and bot = $3", [app, guild, bot]);
      link.command(GatewayOp.VOICE_STATE_UPDATE, leaveOp(guild));
      if (session) await this.#camelRun.endVoiceSession(session).catch(error => console.error(JSON.stringify({ type: "voice_end_failed", bot, session, error: (error as Error).message })));
      throw new HostError(message);
    };
    if (!link.command(GatewayOp.VOICE_STATE_UPDATE, joinOp(guild, channel, speak))) {
      return fail("camel's connection to Discord is reconnecting; try again in a minute");
    }
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      answered.then(() => false),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), this.#options.joinTimeoutMs ?? 10_000); }),
    ]);
    clearTimeout(timer);
    this.#pending.delete(key);
    if (timedOut || !pending.sessionId || !pending.server) {
      log("voice_join_unanswered", { bot, app, guild, channel });
      // Its permissions were checked before: a full channel is the usual reason left.
      const raw = await link.rest.get<VoiceChannel>(`/channels/${channel}`).catch(() => null);
      const full = raw?.user_limit ? ` It may be full (it holds ${raw.user_limit}).` : "";
      return fail(`Discord didn't let the bot into ${raw?.name ? `voice channel ${raw.name}` : "that voice channel"} within ${Math.round((this.#options.joinTimeoutMs ?? 10_000) / 1000)} seconds.${full} Try again in a minute`);
    }
    if (!(await db.query("select 1 from voice_calls where app = $1 and guild = $2 and bot = $3", [app, guild, bot])).rowCount) return fail("The voice call was cancelled");
    const options: CallOptions = request.options ?? {};
    // Other bots, and the members it was told to ignore: never transcribed (nor billed).
    const ignore = [...new Set([...this.#bots.get(guild) ?? [], ...options.ignore ?? []])].filter(user => user !== link.botUserId).slice(0, 50);
    const voice = speak ? options.voice ?? request.realtime?.voiceCharacter ?? await savedVoice(db, bot) : undefined;
    if (voice !== undefined) options.voiceName = typeof voice === "object" ? voice.name ?? voice.id : botVoice(voice)?.name ?? voice;
    const selectedVoice = voice === undefined ? undefined : sessionVoice(voice);
    if (selectedVoice && selectedVoice.provider !== "openai") options.voiceProvider = selectedVoice.provider;
    else delete options.voiceProvider;
    const body: VoiceSessionInput = {
      discord: { guildId: guild, channelId: channel, userId: link.botUserId, sessionId: pending.sessionId, endpoint: pending.server.endpoint, token: pending.server.token },
      subject: request.subject, ...(request.bucket ? { bucket: request.bucket } : {}),
      context: { bot }, metadata: { botId: bot, app, guild }, ignoreUserIds: ignore,
      notice: noticeText(request.name, speak, request.records === true),
      ...(options.pauseMs ? { silenceMs: options.pauseMs } : {}), ...(options.language ? { language: options.language } : {}), ...(request.prompt ? { prompt: request.prompt } : {}),
      // Its voice (its code's, else its owner's pick in Settings → Voice) and barge-in.
      ...(typeof voice === "string" ? { voice: selectedVoice!.voice } : {}), ...(speak && options.bargeIn !== undefined ? { bargeIn: options.bargeIn } : {}),
      // The model answers aloud as the bot's persona, asking its agent; it hears who speaks by name.
      ...(speak && request.realtime ? {
        brain: "realtime" as const, realtime: { instructions: request.realtime.instructions, ...selectedVoice },
        ...(request.realtime.agent ? { deliver: { agent: request.realtime.agent } } : {}), speakers: this.#speakers(guild, channel),
        ...(request.realtime.names ? { addressing: { names: request.realtime.names } } : {}),
      } : {}),
    };
    let session;
    const voiceHeaders = request.realtime?.agentToken ? { "x-camelrun-v2-agent-token": request.realtime.agentToken } : undefined;
    try {
      // A bot that only listens: a muted session that transcribes (brain "listen").
      session = speak && request.realtime ? await this.#camelRun.createVoiceSession(body, AbortSignal.timeout(SESSION_TIMEOUT_MS), voiceHeaders)
        : await listening(input => this.#camelRun.createVoiceSession(input, AbortSignal.timeout(SESSION_TIMEOUT_MS)), body);
    } catch (firstError) {
      let error = firstError;
      // The default voice only for a refusal of the call's voice, and only when it is another voice.
      const isDefault = selectedVoice?.provider === "openai" && selectedVoice.voice === callVoice(DEFAULT_VOICE);
      if (speak && request.realtime && !options.voiceFallback && !isDefault && voiceRefused(firstError, selectedVoice?.provider ?? "openai")) {
        options.voiceFallback = true;
        options.voice = { provider: "openai", id: callVoice(DEFAULT_VOICE) };
        delete options.voiceProvider;
        body.realtime = { ...body.realtime, provider: "openai", voice: callVoice(DEFAULT_VOICE) };
        delete body.realtime.publicOwnerId;
        delete body.voice;
        await this.#fallbackNotice(link, bot, channel, options.voiceName);
        try { session = await this.#camelRun.createVoiceSession(body, AbortSignal.timeout(SESSION_TIMEOUT_MS), voiceHeaders); }
        catch (retryError) { error = retryError; }
      }
      if (!session) {
        const { status, code } = error as CamelRunError;
        console.error(JSON.stringify({ type: "voice_session_refused", bot, app, guild, status: status ?? null, code: code ?? null, error: (error as Error).message.slice(0, 200) }));
        void opsEvent(this.#options.db, "voice_session_refused", bot, { status: status ?? null, code: code ?? null }, this.#options.node);
        if (creditRefused(error)) {
          if (request.since !== undefined) await noteCreditRefusal(this.#options.db, bot, request.since, error);
          limitHit("ai_budget", bot, null);
        }
        else if (status === 429 && code === "VOICE_SESSION_LIMIT") limitHit("voice_sessions", bot, null);
        return fail(status === 409 ? "Another voice session is open for this app in this server; try again in a minute"
          : status === 429 && code === "VOICE_SESSION_LIMIT" ? "camel's voice calls are all in use right now (it holds a few at once across all bots); try again in a few minutes"
          : status === 402 ? creditRefused(error) ? LISTEN_CREDIT_USED : "The AI service has reached its limit; try again later"
          : status === 400 && (code === "TRANSCRIPTION_UNAVAILABLE" || code === "REALTIME_UNAVAILABLE") || status === 404 ? "Voice isn't available right now"
          : "camel couldn't start the voice call; try again");
      }
    }
    // camelRun says how the bot should be in the channel; it joined as its manifest said, and changes if they differ.
    const talks = session.join ? !session.join.self_mute : speak;
    if (talks !== speak) link.command(GatewayOp.VOICE_STATE_UPDATE, joinOp(guild, channel, talks));
    const live = await db.query("update voice_calls set state = 'live', session = $3, voice_session = $4, ignore = $5, node = $6, speak = $7, options = $8, realtime = $9, updated_at = now() where app = $1 and guild = $2",
      [app, guild, session.id, pending.sessionId, JSON.stringify(ignore), this.#options.node, talks, JSON.stringify(options), Boolean(speak && request.realtime)]);
    if (!live.rowCount) return fail("The voice call was cancelled", session.id);
    try {
      await link.rest.post(`/channels/${session.notice.channelId}/messages`, { body: { content: session.notice.text, allowed_mentions: { parse: [] } } });
    } catch (error) {
      console.error(JSON.stringify({ type: "voice_notice_failed", bot, app, guild, session: session.id, error: (error as Error).message.slice(0, 200) }));
      return fail("camel couldn't post the notice that the bot is listening in the voice channel's chat (it needs Send Messages there), so it didn't stay", session.id);
    }
    log("voice_joined", { bot, app, guild, channel, session: session.id });
    return { channel, guild };
  }

  async #fallbackNotice(link: Link, bot: string, channel: Snowflake, name?: string): Promise<void> {
    log("voice_fallback", { bot, channel, voice: name ?? "unknown", provider: "openai" });
    await this.#botLog(bot, "warn", `camel: voice_fallback: ${name ?? "selected voice"} unavailable; using a default voice`);
    await link.rest.post(`/channels/${channel}/messages`, { body: {
      content: `my voice '${plainName(name ?? "selected voice")}' isn't available, using a default voice; ask the builder to pick another`, allowed_mentions: { parse: [] },
    } }).catch(() => {});
  }

  /** Stop listening: the row goes first (so the bot's own channel-less voice state isn't taken for a kick), then camelRun's session, then OP 4. */
  async #leave(link: Link | null, app: Snowflake, guild: Snowflake, { bot, reason = "requested" }: { bot?: string; reason?: string }): Promise<{ left: boolean }> {
    const { rows: [call] } = await this.#options.db.query<Call>("delete from voice_calls where app = $1 and guild = $2 and ($3::text is null or bot = $3) returning *", [app, guild, bot ?? null]);
    if (!call) return { left: false };
    this.#pending.get(`${app}:${guild}`)?.done();
    // Someone disconnected it: it doesn't join there by itself again for a while.
    if (reason === "kicked") await this.#hold(call.bot, guild, "disconnected");
    if (call.session) await this.#camelRun.endVoiceSession(call.session).catch(error => console.error(JSON.stringify({ type: "voice_end_failed", bot: call.bot, session: call.session, error: (error as Error).message })));
    link?.command(GatewayOp.VOICE_STATE_UPDATE, leaveOp(guild));
    log("voice_left", { bot: call.bot, app, guild, session: call.session, reason });
    if (reason !== "requested") await this.#botLog(call.bot, "info", `camel: stopped listening in voice channel ${call.channel}: ${ENDED[reason] ?? reason}`);
    return { left: true };
  }

  /**
   * camelRun ended the session (its webhook, on any node): leave the channel; `rejoining` when the call joins again
   * (its voice or its connection failed, once a call). The webhook's node says why it left.
   */
  async #ended(link: Link | null, request: Extract<VoiceRequest, { op: "ended" }>): Promise<{ left: boolean; rejoining?: boolean }> {
    // Only while it is still the server's call: a session ended after the bot joined afresh leaves the new one be.
    const { rows: [call] } = await this.#options.db.query<Call>("delete from voice_calls where session = $1 returning *", [request.session]);
    if (call) link?.command(GatewayOp.VOICE_STATE_UPDATE, leaveOp(request.guild));
    if (call && link && call.speak && call.realtime && (request.voiceFailure || request.dropped) && !call.options.voiceFallback && !call.options.rejoined) {
      // The delete above claims the retry across nodes and duplicate ended events.
      if (call.session) await this.#camelRun.endVoiceSession(call.session).catch(() => {});
      // Its voice failed: the default voice, saying so. Its connection failed: its own voice again.
      const fallback = Boolean(request.voiceFailure);
      if (fallback) await this.#fallbackNotice(link, call.bot, call.channel, call.options.voiceName);
      else {
        log("voice_dropped", { bot: call.bot, app: call.app, guild: call.guild, session: call.session });
        await this.#botLog(call.bot, "warn", `camel: joining voice channel ${call.channel} again: the voice connection failed`);
      }
      const options: CallOptions = fallback ? { ...call.options, voiceFallback: true, voice: { provider: "openai", id: callVoice(DEFAULT_VOICE) } } : { ...call.options, rejoined: true };
      try {
        const { manifest } = await this.#options.released?.(call.bot) ?? {};
        await this.join(call.bot, call.channel, { speak: true, wakeWords: manifest?.wakeWords, options, records: manifest?.recordVoice === true });
        return { left: false, rejoining: true };
      } catch (error) {
        await this.#botLog(call.bot, "warn", `camel: ${fallback ? "default voice retry" : "joining again"} failed: ${(error as Error).message}`);
      }
    }
    return { left: Boolean(call) };
  }

  /**
   * A dispatch on one of this node's connections (`app`: the shared app's id, or an own app's): the bot's own voice
   * state and voice server (a join's answers, or changes to forward), and bots in voice (to ignore).
   */
  dispatch(app: Snowflake, type: string, data: unknown): void {
    if (this.v2?.dispatch(app, type, data)) return;
    if (type === "GUILD_CREATE") {
      const guild = data as { id?: Snowflake; unavailable?: boolean; voice_states?: Array<{ user_id: Snowflake; member?: { user?: RawUser } }> };
      for (const state of guild?.unavailable ? [] : guild?.voice_states ?? []) {
        if (state.member?.user?.bot && guild.id) this.#botSeen(guild.id, state.user_id);
        else if (guild.id) this.#seen(guild.id, state.user_id, (state as { channel_id?: Snowflake | null }).channel_id ?? null, state.member);
      }
      return;
    }
    if (type !== "VOICE_STATE_UPDATE" && type !== "VOICE_SERVER_UPDATE") return;
    this.#track((async () => {
      if (type === "VOICE_SERVER_UPDATE") {
        const { guild_id: guild, endpoint, token } = (data ?? {}) as { guild_id?: Snowflake; endpoint?: string | null; token?: string };
        if (!guild || typeof token !== "string") return;
        const pending = this.#pending.get(`${app}:${guild}`);
        if (pending) {
          pending.server = { endpoint: endpoint ?? null, token };
          if (pending.sessionId) pending.done();
          return;
        }
        const call = await this.#call(app, guild);
        if (call?.session && !call.v2) {
          await this.#camelRun.updateVoiceSession(call.session, { discord: { endpoint: endpoint ?? null, token } });
          log("voice_server_forwarded", { bot: call.bot, app, guild, session: call.session, moving: endpoint === null || endpoint === undefined });
        }
        return;
      }
      const state = (data ?? {}) as { guild_id?: Snowflake; channel_id: Snowflake | null; user_id: Snowflake; session_id?: string; member?: RawMember & { user?: RawUser } };
      if (!state.guild_id || !state.user_id) return;
      const self = await this.#self(app);
      if (state.user_id === self) return this.#selfState(app, state.guild_id, state.channel_id ?? null, state.session_id ?? null);
      if (state.member?.user?.bot) {
        this.#botSeen(state.guild_id, state.user_id);
        if (state.channel_id) await this.#ignoreBot(app, state.guild_id, state.channel_id, state.user_id);
        return;
      }
      const before = this.#people.get(state.guild_id)?.get(state.user_id);
      this.#seen(state.guild_id, state.user_id, state.channel_id ?? null, state.member);
      // Someone came into a realtime call's channel (or was renamed): its brain hears their name.
      if (state.channel_id && (before?.channel !== state.channel_id || before.name !== this.#people.get(state.guild_id)?.get(state.user_id)?.name)) {
        await this.#renameSpeakers(app, state.guild_id, state.channel_id);
      }
      // Someone came into a voice channel: bots whose last call there nobody used may join it again, and a bot that
      // joins by itself may.
      if (state.channel_id && before?.channel !== state.channel_id) {
        // Into a call being recorded: they are told.
        await this.#recordingReminder(app, state.guild_id, state.channel_id);
        await this.#options.db.query("delete from voice_idle_holds where guild = $1 and channel = $2", [state.guild_id, state.channel_id]);
        await this.#autoJoin(app, state.guild_id, state.channel_id);
      }
    })());
  }

  /** Someone's voice channel (null: none) and name in `guild`, as a dispatch said it. */
  #seen(guild: Snowflake, user: Snowflake, channel: Snowflake | null, member?: RawMember & { user?: RawUser }): void {
    let people = this.#people.get(guild);
    if (!people) this.#people.set(guild, (people = new Map()));
    if (!channel) { people.delete(user); return; }
    const name = member?.user ? person(member.user, member, guild).name : people.get(user)?.name ?? "";
    people.set(user, { channel, name });
  }

  /**
   * Auto-join: a person came into `channel` on this node's connection for `app`. With no call of the app in that server
   * (on the shared app one bot at a time; never moving a bot that is in another channel there), the first of the app's
   * bots there whose released manifest joins by itself (`autoJoin`) into that channel, and
   * isn't held (it was told to leave, disconnected, or its join failed lately), joins it. Once at a time per server.
   */
  async #checkPublicBlock(bot: string, guild: string, sql: Pick<Sql, "query"> = this.#options.db): Promise<void> {
    if ((await sql.query(`select 1 from bot_public_links l where l.bot = $1 and l.blocked_at is not null
      and (exists (select 1 from bot_public_servers s where s.bot = l.bot and s.guild = $2)
        or exists (select 1 from bot_public_blocks s where s.bot = l.bot and s.guild = $2 and s.blocked_by = 'team'))`, [bot, guild])).rowCount) {
      throw new HostError("The team blocked this bot in other servers");
    }
  }

  async #autoJoin(app: Snowflake, guild: Snowflake, channel: Snowflake): Promise<void> {
    const key = `${app}:${guild}`;
    if (this.#autoJoining.has(key) || this.#pending.has(key)) return;
    this.#autoJoining.add(key);
    try {
      if (await this.#call(app, guild)) return;
      const shared = app === this.#options.sharedAppId;
      const candidates = shared
        ? (await this.#options.directory.guildBots(guild)).map(found => ({ bot: found.bot.id, manifest: found.manifest ?? null }))
        : await (async () => {
          const own = await this.#options.directory.appBot(app);
          return own && (await this.#options.directory.botGuilds(own.id)).includes(guild) ? [{ bot: own.id, manifest: await this.#options.directory.manifest(own.id) }] : [];
        })();
      const eligible = candidates.filter(({ manifest }) => manifest && joinsByItself(manifest, channel)).sort((x, y) => x.bot.localeCompare(y.bot));
      if (!eligible.length) return;
      const { rows } = await this.#options.db.query<{ bot: string }>("select bot from voice_auto_join_holds where guild = $1 and bot = any($2) and until > now()", [guild, eligible.map(found => found.bot)]);
      const held = new Set(rows.map(row => row.bot));
      const chosen = eligible.find(found => !held.has(found.bot));
      if (!chosen) return;
      try {
        await this.join(chosen.bot, channel, { speak: chosen.manifest!.speak === true, wakeWords: chosen.manifest!.wakeWords ?? [], records: chosen.manifest!.recordVoice === true });
        log("voice_auto_joined", { bot: chosen.bot, app, guild, channel });
      } catch (error) {
        // No permission, no budget, the channel full: not again for a while (each try would flicker it in and out).
        await this.#hold(chosen.bot, guild, "failed");
        log("voice_auto_join_failed", { bot: chosen.bot, app, guild, channel, error: (error as Error).message.slice(0, 200) });
        await this.#botLog(chosen.bot, "warn", `camel: couldn't join voice channel ${channel} by itself: ${(error as Error).message}`);
      }
    } finally {
      this.#autoJoining.delete(key);
    }
  }

  /** The bot doesn't join `guild`'s voice by itself for AUTO_JOIN.holdMs (`reason`: left, disconnected, failed). */
  async #hold(bot: string, guild: Snowflake, reason: string): Promise<void> {
    await this.#options.db.query(`
      insert into voice_auto_join_holds (bot, guild, until, reason) values ($1, $2, now() + make_interval(secs => $3), $4)
      on conflict (bot, guild) do update set until = excluded.until, reason = excluded.reason`, [bot, guild, AUTO_JOIN.holdMs / 1000, reason])
      .catch(error => console.error(JSON.stringify({ type: "voice_hold_failed", bot, error: (error as Error).message })));
  }

  /** The names of the people in a voice channel, for a realtime brain (`speakers`): one line each, at most SPEAKERS. */
  #speakers(guild: Snowflake, channel: Snowflake): Record<string, string> {
    const speakers: Record<string, string> = {};
    for (const [user, seen] of this.#people.get(guild) ?? []) {
      const name = seen.name.replace(/[\[\]\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, SPEAKERS.nameChars);
      if (seen.channel === channel && name && Object.keys(speakers).length < SPEAKERS.max) speakers[user] = name;
    }
    return speakers;
  }

  /** A realtime call in `channel` (on this node's connection): camelRun gets who is in it now, by name. */
  async #renameSpeakers(app: Snowflake, guild: Snowflake, channel: Snowflake): Promise<void> {
    const call = await this.#call(app, guild);
    if (!call?.session || call.v2 || !call.realtime || call.channel !== channel || call.state !== "live") return;
    await this.#camelRun.updateVoiceSession(call.session, { speakers: this.#speakers(guild, channel) });
  }

  /** A connection identified afresh (READY): Discord dropped its voice connections, so its calls (`guild`'s, when given) join again. */
  identified(app: Snowflake, guilds?: (guild: Snowflake) => boolean): void {
    this.#track((async () => {
      const { rows } = await this.#options.db.query<Call>("select * from voice_calls where app = $1 and state = 'live'", [app]);
      for (const call of rows.filter(row => !guilds || guilds(row.guild))) {
        if (call.v2) { await this.v2?.gatewayReset(call.bot, call.guild); continue; }
        const link = await this.#link(app, call.guild);
        const sent = link?.command(GatewayOp.VOICE_STATE_UPDATE, joinOp(call.guild, call.channel, call.speak));
        log("voice_rejoin", { bot: call.bot, app, guild: call.guild, session: call.session, sent: Boolean(sent) });
      }
    })());
  }

  async #self(app: Snowflake): Promise<Snowflake | null> {
    if (app === this.#options.sharedAppId) return this.#shared ? this.#shared.botUserId() : null;
    return this.#apps?.link(app)?.botUserId ?? null;
  }

  /** The bot's own voice state: a join's session, else a move, a new voice session, or out of voice (kicked). */
  async #selfState(app: Snowflake, guild: Snowflake, channel: Snowflake | null, voiceSession: string | null): Promise<void> {
    const pending = this.#pending.get(`${app}:${guild}`);
    if (pending) {
      if (channel === pending.channel && voiceSession) {
        pending.sessionId = voiceSession;
        if (pending.server) pending.done();
      }
      return;
    }
    const call = await this.#call(app, guild);
    if (!call?.session || call.v2) return;
    if (!channel) {
      // Disconnected by someone, or the channel deleted: end the session (camelRun would, after waiting for new credentials).
      await this.#leave(null, app, guild, { bot: call.bot, reason: "kicked" });
      return;
    }
    const changed = { ...(channel !== call.channel ? { channelId: channel } : {}), ...(voiceSession && voiceSession !== call.voice_session ? { sessionId: voiceSession } : {}) };
    if (!Object.keys(changed).length) return;
    await this.#camelRun.updateVoiceSession(call.session, { discord: changed });
    await this.#options.db.query("update voice_calls set channel = $3, voice_session = coalesce($4, voice_session), updated_at = now() where app = $1 and guild = $2",
      [app, guild, channel, voiceSession]);
    log("voice_state_forwarded", { bot: call.bot, app, guild, session: call.session, moved: "channelId" in changed });
  }

  /** Another bot came into a call's channel: camelRun stops counting or transcribing it. */
  async #ignoreBot(app: Snowflake, guild: Snowflake, channel: Snowflake, user: Snowflake): Promise<void> {
    const call = await this.#call(app, guild);
    if (!call?.session || call.v2 || call.channel !== channel || call.ignore.includes(user) || call.ignore.length >= 50) return;
    const ignore = [...call.ignore, user];
    await this.#camelRun.updateVoiceSession(call.session, { ignoreUserIds: ignore });
    await this.#options.db.query("update voice_calls set ignore = $3 where app = $1 and guild = $2", [app, guild, JSON.stringify(ignore)]);
  }

  #botSeen(guild: Snowflake, user: Snowflake): void {
    let bots = this.#bots.get(guild);
    if (!bots) this.#bots.set(guild, (bots = new Set()));
    bots.add(user);
  }

  async #call(app: Snowflake, guild: Snowflake): Promise<Call | null> {
    const { rows: [call] } = await this.#options.db.query<Call>("select * from voice_calls where app = $1 and guild = $2", [app, guild]);
    return call ?? null;
  }

  // camelRun's webhooks, on any node.

  /** POST /webhooks/camelrun: a signed `voice.*` event. 2xx once it is handled or written down; 400 when unsigned. */
  async webhook(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
    const body = await request.text();
    if (!verifyWebhook(body, request.headers, this.#options.webhookSecret)) return new Response("bad signature", { status: 400 });
    const event = JSON.parse(body) as { id: string; type: string; created?: number; data: Record<string, any> };
    if (await this.v2?.webhook(event)) {
      if (event.type === "voice.session.ended" && typeof event.data.metadata?.botId === "string") {
        await this.#spentRest(event.data.metadata.botId, event.data.session, Number(event.data.costUsd));
      }
      return new Response(null, { status: 204 });
    }
    const data = event.data ?? {};
    if (event.type === "voice.utterance") await this.#utterance(event.id, data);
    else if (event.type === "voice.session.error" && data.code === "credentials_needed") {
      const { rows: [call] } = await this.#options.db.query<Call>("select * from voice_calls where session = $1 and state = 'live'", [data.session]);
      if (call) await this.#toGateway(call.app, call.guild, { op: "refresh", app: call.app, guild: call.guild, session: call.session! });
    }
    else if (event.type === "voice.session.ended") await this.#sessionEnded(data);
    else if (event.type === "voice.speech.ended") await this.#speechEnded(event.id, data);
    else if (event.type === "voice.speech.started") await this.#speechStarted(data, Number(event.created) * 1000 || Date.now());
    else if (event.type === "voice.session.started") log("voice_live", { session: data.session, bot: data.metadata?.botId ?? null });
    else if (event.type === "voice.recording.ended") await this.#recordingWebhook(event.id, data);
    else if (event.type === "voice.audio.ended") await this.#audioEnded(data);
    return new Response(null, { status: 204 });
  }

  /**
   * An utterance: the call's realtime brain heard it and answered it (or chose not to) already. For a bot with a speech
   * handler (its released manifest's `listen`, which needs one) it is a `speech` event, a transcript, once per webhook
   * event (the inbox's key), if the session is still its call and its speaker is among `only`. What transcribing it cost
   * is recorded on the bot's day for the dashboard either way, once (bot_ai_spend; camelRun's end-user credit keeps the
   * budget).
   */
  async #utterance(id: string, data: Record<string, any>): Promise<void> {
    const { db } = this.#options;
    const { rows: [call] } = await db.query<Call>("select * from voice_calls where session = $1", [data.session]);
    const text = typeof data.text === "string" ? data.text : "";
    if (!call || String(data.metadata?.botId) !== call.bot || !text.trim() || !isSnowflake(data.speakerId)) return;
    const released = await this.#options.released?.(call.bot) ?? null;
    // A talking bot's call from before realtime voice (it answered through text to speech, now gone): it joins again,
    // realtime, so its people hear it answer. Its utterances until then are still transcripts.
    if (call.speak && !call.realtime && released?.manifest.listen === true && released.manifest.speak === true) this.#rejoinRealtime(call, released.manifest.wakeWords ?? []);
    const handlers = released?.handlers;
    const { user, roles } = await this.#speaker(call.bot, call.guild, data.speakerId);
    const only = call.options?.only;
    const heard = handlers?.includes("speech") !== false && (!only?.length || only.includes(user.id) || roles.some(role => only.includes(role)));
    log("voice_heard", { bot: call.bot, session: call.session, realtime: data.brain === "realtime", addressed: data.addressed ?? null, delivered: heard });
    if (heard) {
      const event: SpeechEvent = {
        kind: "speech", bot: call.bot, guild: call.guild, channel: call.channel, user,
        at: Number(data.endedAt) || Date.now(), text, seconds: Number(data.seconds) || 0, language: typeof data.language === "string" ? data.language : null,
        // A realtime brain judged it; a listening session doesn't: its name or a wake word, then.
        addressed: typeof data.addressed === "boolean" ? data.addressed
          : names(text, addressNames((await this.#options.directory.bot(call.bot))?.name ?? "", released?.manifest.wakeWords ?? [])),
        ...(Number(data.startedAt) ? { startedAt: Number(data.startedAt) } : {}),
      };
      if (!(await this.#options.accept(`voice:${id}`, [event]))) return;
    } else if (!(await db.query("insert into voice_speech_costs (event_id, bot, usd) values ($1, $2, 0) on conflict do nothing", [id, call.bot])).rowCount) return;
    await this.#spent(call.bot, call.session!, Number(data.costUsd) || 0);
  }

  /** Servers an auto-join is being tried in (app:guild), so one person's moves try once at a time. */
  readonly #autoJoining = new Set<string>();

  /** Calls being joined again realtime (by session), so a burst of utterances rejoins once. */
  readonly #rejoining = new Set<string>();

  /** Join a call from before realtime voice again, realtime, as a release would (`released`): in the background. */
  #rejoinRealtime(call: Call, wakeWords: string[]): void {
    if (!call.session || this.#rejoining.has(call.session)) return;
    const session = call.session;
    this.#rejoining.add(session);
    this.#track((async () => {
      try {
        await this.leave(call.bot, call.guild, { hold: false });
        await this.join(call.bot, call.channel, { speak: true, options: freshCall(call.options), wakeWords, records: (await this.#options.released?.(call.bot))?.manifest.recordVoice === true });
        await this.#botLog(call.bot, "info", `camel: joined voice channel ${call.channel} again to talk: voice calls are realtime now`);
        log("voice_rejoined", { bot: call.bot, guild: call.guild, channel: call.channel, from: session });
      } catch (error) {
        await this.#botLog(call.bot, "warn", `camel: couldn't join voice channel ${call.channel} again with realtime voice: ${(error as Error).message}`);
        log("voice_rejoin_failed", { bot: call.bot, guild: call.guild, from: session, error: (error as Error).message.slice(0, 200) });
      } finally {
        setTimeout(() => this.#rejoining.delete(session), 60_000).unref();
      }
    })());
  }

  /**
   * Part of what a call cost the bot (an utterance's, a speech's), on its day for the dashboard (bot_ai_spend) and
   * counted on the call (voice_session_spend), so that its end adds only the rest. Nothing once the call has ended: its
   * total had this part already.
   */
  async #spent(bot: string, session: string, usd: number): Promise<void> {
    if (!(usd > 0)) return;
    await this.#options.db.query(`
      with counted as (
        insert into voice_session_spend as s (session, bot, counted_usd) values ($2, $1, $3::numeric)
        on conflict (session) do update set counted_usd = s.counted_usd + excluded.counted_usd, updated_at = now() where s.total_usd is null
        returning s.bot
      )
      insert into bot_ai_spend (bot, day, usd) select bot, (now() at time zone 'utc')::date, $3::numeric from counted
      on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd`, [bot, session, usd]);
  }

  /**
   * A call ended: the rest of its total (camelRun's costUsd less what its utterances and speeches put on the bot's day),
   * on the bot's day for the dashboard, once per call. camelRun sends no event for most of a realtime call's cost (the
   * model listening to everyone, choosing to stay silent, answers cut off or never played): only its total has it.
   * The rest goes on the day the call ended, so a call that crossed midnight UTC puts its earlier day's part on the next
   * (a call lasts 4 hours at most, camelRun's maxMinutes, and the bot's day ends it on `budget`).
   */
  async #spentRest(bot: string, session: string, total: number): Promise<void> {
    if (!(total > 0)) return;
    await this.#options.db.query(`
      with ended as (
        insert into voice_session_spend as s (session, bot, total_usd) values ($2, $1, $3::numeric)
        on conflict (session) do update set total_usd = excluded.total_usd, updated_at = now() where s.total_usd is null
        returning s.bot, greatest(s.total_usd - s.counted_usd, 0) as rest
      )
      insert into bot_ai_spend (bot, day, usd) select bot, (now() at time zone 'utc')::date, rest from ended where rest > 0
      on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd`, [bot, session, total]);
  }

  /**
   * Something the bot said ended (done, interrupted, stopped): its cost recorded on the bot's day for the dashboard, once
   * per event (bot_ai_spend; camelRun's end-user credit keeps the budget, and ends the session once it is used).
   */
  async #speechEnded(id: string, data: Record<string, any>): Promise<void> {
    const { db } = this.#options;
    const { rows: [call] } = await db.query<Call>("select * from voice_calls where session = $1", [data.session]);
    const bot = call?.bot ?? (typeof data.metadata?.botId === "string" ? data.metadata.botId : null);
    log("voice_spoke", { bot, session: data.session, speech: data.speechId ?? null, reason: data.reason ?? null, by: data.by ?? null, seconds: data.seconds ?? null });
    if (!bot || typeof data.session !== "string") return;
    const usd = Number(data.costUsd) || 0;
    if (!(usd > 0)) return;
    const counted = await db.query("insert into voice_speech_costs (event_id, bot, usd) values ($1, $2, $3) on conflict do nothing", [id, bot, usd]);
    if (!counted.rowCount) return;
    await this.#spent(bot, data.session, usd);
  }

  /**
   * Something the bot says started playing: an answer's first audio (voice_turns). A say's is its request plus camelRun's
   * `latencyMs`; an agent's answer (`reply.requestId`, its turn) its first sentence's start (`startedAt`, else the event's
   * second), once.
   */
  async #speechStarted(data: Record<string, any>, created: number): Promise<void> {
    const latencyMs = Number(data.latencyMs);
    log("voice_speaking", { session: data.session, speech: data.speechId ?? null, bot: data.metadata?.botId ?? null, latencyMs: Number.isFinite(latencyMs) ? latencyMs : null });
    const { db } = this.#options;
    const update = (sql: string, params: unknown[]) => db.query(sql, params).catch(error => console.error(JSON.stringify({ type: "voice_turn_failed", error: (error as Error).message })));
    if (typeof data.reply?.requestId === "string") {
      const at = Number(data.startedAt) || created;
      await update("update voice_turns set first_audio_at = to_timestamp($2 / 1000.0) where id = $1 and first_audio_at is null", [`turn:${data.reply.requestId}`, at]);
    } else if (typeof data.speechId === "string" && Number.isFinite(latencyMs)) {
      await update("update voice_turns set first_audio_at = asked_at + make_interval(secs => $2 / 1000.0) where id = $1 and first_audio_at is null", [data.speechId, latencyMs]);
    }
  }

  /** Audio the bot played ended: for ops, and in the bot's logs when it couldn't be played (its URL, its format). */
  async #audioEnded(data: Record<string, any>): Promise<void> {
    const bot = data.metadata?.botId === undefined ? null : String(data.metadata.botId);
    log("voice_played", { bot, session: data.session ?? null, track: data.trackId ?? null, reason: data.reason ?? null, seconds: data.seconds ?? null, source: data.source ?? null });
    if (!bot || data.reason !== "error") return;
    const what = typeof data.title === "string" && data.title ? `"${data.title.slice(0, 100)}"` : `track ${String(data.trackId ?? "")}`;
    await this.#botLog(bot, "warn", `camel: couldn't play ${what} in voice: ${String(data.error ?? "it couldn't be read").slice(0, 300)}`);
  }

  /** Who spoke, by their member in the server (name, avatar) and their roles; just the id when Discord doesn't say. */
  async #speaker(bot: string, guild: Snowflake, user: Snowflake): Promise<{ user: SpeechEvent["user"]; roles: Snowflake[] }> {
    try {
      const rest = await this.#options.restOf(bot);
      const member = await rest.get<RawMember & { user: RawUser }>(`/guilds/${guild}/members/${user}`);
      if (member?.user?.id === user) return { user: person(member.user, member, guild), roles: (member as { roles?: Snowflake[] }).roles ?? [] };
    } catch {}
    return { user: { id: user, name: "" }, roles: [] };
  }

  /**
   * camelRun ended a session: the rest of its cost goes on the bot's day, the bot leaves the channel (on the node holding
   * its connection), and its logs say why.
   */
  async #sessionEnded(data: Record<string, any>): Promise<void> {
    const { rows: [call] } = await this.#options.db.query<Call>("select * from voice_calls where session = $1", [data.session]);
    const reason = typeof data.reason === "string" ? data.reason : "error";
    // For ops: the call, why it ended and its totals (once), whether or not it is still the bot's call here (a bot that
    // left asked for the end, and its row went first). A month of calls and answers is kept.
    const bot = call?.bot ?? (data.metadata?.botId === undefined ? null : String(data.metadata.botId));
    if (bot && typeof data.session === "string") {
      await this.#options.db.query(`
        insert into voice_sessions_ended (session, bot, guild, reason, started_at, ended_at, utterances, speech_seconds, cost_usd)
        values ($1, $2, $3, $4, to_timestamp($5 / 1000.0), to_timestamp($6 / 1000.0), $7, $8, $9) on conflict do nothing`,
      [data.session, bot, String(data.guildId ?? call?.guild ?? ""), reason, Number(data.startedAt) || null, Number(data.endedAt) || Date.now(), Number(data.utterances) || 0, Number(data.speechSeconds) || 0, Number(data.costUsd) || 0])
        .then(() => this.#options.db.query("delete from voice_turns where asked_at < now() - interval '30 days'"))
        .then(() => this.#options.db.query("delete from voice_sessions_ended where ended_at < now() - interval '30 days'"))
        .then(() => this.#options.db.query("delete from voice_session_spend where updated_at < now() - interval '30 days'"))
        .then(() => this.#options.db.query("delete from voice_idle_holds where at < now() - interval '30 days'"))
        // A recording whose end camel never heard of is long over: its files go when camelRun's do.
        .then(() => this.#options.db.query("update voice_recordings set state = 'ended', expires_at = started_at + interval '31 days' where state = 'recording' and started_at < now() - interval '1 day'"))
        .then(() => this.#options.db.query("delete from voice_recordings where not starts_with(id, 'v2r_') and expires_at < now()"))
        .catch(error => console.error(JSON.stringify({ type: "voice_session_record_failed", bot, error: (error as Error).message })));
      // The rest of its cost on the bot's day: a failure fails the webhook, and camelRun's retry adds it (once).
      await this.#spentRest(bot, data.session, Number(data.costUsd) || 0);
    }
    if (!call) return;
    const failure = call.speak && call.realtime ? realtimeFailure(data, call.options?.voiceProvider) : null;
    log("voice_ended", { bot: call.bot, app: call.app, guild: call.guild, session: call.session, reason, detail: typeof data.detail === "string" ? data.detail : null, utterances: data.utterances ?? null, speechSeconds: data.speechSeconds ?? null });
    const ended = await this.#toGateway(call.app, call.guild, {
      op: "ended", app: call.app, guild: call.guild, session: call.session!, ...(failure === "voice" ? { voiceFailure: true } : failure === "dropped" ? { dropped: true } : {}),
    }) as { left: boolean; rejoining?: boolean };
    // The gateway's node joined it again (once a call) and said so, or another node has this ending.
    if (failure && (ended.rejoining || !ended.left)) return;
    // Nobody used it: its code doesn't join that channel again until a person comes in or asks (a schedule's
    // keep-alive held one of camel's few voice sessions around the clock).
    const unused = reason === "empty" || reason === "idle";
    if (unused) {
      await this.#options.db.query(`
        insert into voice_idle_holds (bot, guild, channel, reason) values ($1, $2, $3, $4)
        on conflict (bot, guild) do update set channel = excluded.channel, reason = excluded.reason, at = now()`, [call.bot, call.guild, call.channel, reason]);
      log("voice_idle_held", { bot: call.bot, guild: call.guild, channel: call.channel, reason });
    }
    if (reason !== "requested") await this.#botLog(call.bot, reason === "error" || reason === "credentials" ? "warn" : "info",
      `camel: stopped listening in voice channel ${call.channel}: ${ENDED[reason] ?? reason}${unused ? "; its code joins it again once a person comes in or asks" : ""}`);
    if (ENDED_NOTE[reason]) await this.#endedNote(call, reason);
  }

  /** camel ended the call: a line in the voice channel's chat saying why, best effort (the logs say why the line failed). */
  async #endedNote(call: Call, reason: string): Promise<void> {
    try {
      const name = (await this.#options.directory.bot(call.bot))?.name ?? "The bot";
      const rest = await this.#options.restOf(call.bot);
      await rest.post(`/channels/${call.channel}/messages`, { body: { content: `**${plainName(name)}** left the voice channel: ${ENDED_NOTE[reason]}.`, allowed_mentions: { parse: [] } } });
    } catch (error) {
      console.error(JSON.stringify({ type: "voice_ended_note_failed", bot: call.bot, guild: call.guild, reason, error: (error as Error).message.slice(0, 200) }));
    }
  }

  /**
   * A new version of `bot` is live: its calls follow its manifest. One that no longer listens leaves; one whose `speak`
   * changed joins again, talking (realtime) or muted, in a new camelRun session, with camel's notice saying so again; a
   * talking call from before realtime voice joins again realtime. Otherwise the call goes on as it started: its persona
   * changes from its next call.
   */
  async released(bot: string, manifest: { listen?: boolean; speak?: boolean; wakeWords?: string[]; recordVoice?: boolean }): Promise<void> {
    const { rows } = await this.#options.db.query<Call>("select * from voice_calls where bot = $1 and state = 'live'", [bot]);
    for (const call of rows) {
      const speak = manifest.speak === true;
      // A version that doesn't record stops the recording (to its recording handler, if it has one).
      if (call.recording && manifest.recordVoice !== true) {
        if (this.v2 && call.v2) await this.v2.recordStop(bot, call.guild);
        else {
          const view = await this.#camelRun.stopRecording(call.session!).catch(() => null);
          if (view?.state === "ready") await this.#recordingWebhook(`released:${view.id}`, { recording: view });
        }
        await this.#botLog(bot, "info", `camel: stopped recording in voice channel ${call.channel}: its new version doesn't record`);
      }
      // As it is: listening still, and talking (realtime) or muted as its manifest says.
      if (manifest.listen === true && call.speak === speak && (!speak || call.realtime)) continue;
      try {
        await this.leave(bot, call.guild, { hold: false });
        if (manifest.listen !== true) {
          await this.#botLog(bot, "info", `camel: left voice channel ${call.channel}: its new version doesn't listen`);
          continue;
        }
        // As it was joined: its options (voice, style, pause…) and its new version's wake words.
        await this.join(bot, call.channel, { speak, options: freshCall(call.options), wakeWords: manifest.wakeWords ?? [], records: manifest.recordVoice === true });
        await this.#botLog(bot, "info", `camel: joined voice channel ${call.channel} again ${speak ? "to talk" : "muted"}: its new version ${speak ? "speaks" : "doesn't speak"}`);
        log("voice_rejoined", { bot, guild: call.guild, channel: call.channel, speak });
      } catch (error) {
        await this.#botLog(bot, "warn", `camel: couldn't join voice channel ${call.channel} again for its new version: ${(error as Error).message}`);
      }
    }
  }

  /** A line in the bot's logs from camel itself, outside any event (event 0). */
  async #botLog(bot: string, level: "info" | "warn", message: string): Promise<void> {
    await this.#options.db.query("insert into bot_logs (bot, event_id, level, message, at) values ($1, 0, $2, $3, now())", [bot, level, message])
      .catch(error => console.error(JSON.stringify({ type: "voice_log_failed", bot, error: (error as Error).message })));
  }

  /** Work started outside an event (a release's), for tests and drain. */
  track(work: Promise<unknown>): void {
    this.#track(work);
  }

  #track(work: Promise<unknown>): void {
    const tracked = work.catch(error => console.error(JSON.stringify({ type: "voice_dispatch_failed", error: (error as Error).message })));
    this.running.add(tracked);
    void tracked.finally(() => this.running.delete(tracked));
  }
}

/** A row of voice_recordings. */
interface RecordingRow {
  id: string; bot: string; guild: Snowflake; channel: Snowflake; session: string; tracks: "mixed" | "speakers"; max_minutes: number;
  state: "recording" | "ended"; ended_by: string | null; stopping_at: Date | null; started_at: Date; ended_at: Date | null; expires_at: Date | null;
}

/** What camel tells a voice channel as a recording starts. */
export const recordingNotice = (name: string, maxMinutes: number) =>
  `**${plainName(name)}** is recording this voice channel now: everyone's voice here is saved as audio (for up to ${maxMinutes} minutes), ` +
  "and the bot's owner decides what is done with it. Leave the channel if you don't want to be recorded.";

/** Why a recording ended, as the bot's code is told it, from camelRun's endReason. */
const endedBy = (reason: CamelRunRecording["endReason"]): VoiceRecording["endedBy"] =>
  reason === "max_duration" ? "maxMinutes" : reason === "max_size" ? "maxSize" : reason === "session_ended" ? "callEnded" : "stopped";

/** What camel's line says of a recording that ended by itself. */
const RECORDING_ENDED: Partial<Record<VoiceRecording["endedBy"], (maxMinutes: number) => string>> = {
  maxMinutes: minutes => ` (it reached ${minutes} minutes, its longest)`,
  maxSize: () => " (it reached its largest size)",
  callEnded: () => " (the bot left the call)",
};

/** A recording as the bot's code gets it (its files without handles: the bridge adds them). */
function recordingOf(row: RecordingRow, view: CamelRunRecording): VoiceRecording {
  return {
    id: view.id, guild: row.guild, channel: row.channel, tracks: view.tracks, seconds: view.seconds ?? 0, endedBy: endedBy(view.endReason),
    startedAt: view.startedAt, expiresAt: view.expiresAt ?? Date.now() + RECORDING.retentionDays * 86_400_000,
    files: view.files.map(file => ({ name: file.name, contentType: "audio/ogg" as const, size: file.bytes, seconds: file.seconds, ...(file.speakerId ? { speaker: file.speakerId } : {}) })),
  };
}

/** A voice channel as GET /channels/{id} gives it, the fields read here. */
interface VoiceChannel { id: string; type?: number; guild_id?: string; name?: string; user_limit?: number; permission_overwrites?: RawOverwrite[] }

/** A call's options for a new call of it (a release's, realtime's): it may join again once on its own, too. */
function freshCall(options: CallOptions | null): CallOptions {
  const fresh: CallOptions = { ...options };
  delete fresh.rejoined;
  return fresh;
}

/** "A", "A and B", "A, B and C". */
const listed = (names: string[]) => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";

/**
 * Another bot is in voice in the server on the shared app, which holds one voice connection per server: who, how to
 * free it, and that an own app has no such limit (its link, when the web app's address is known).
 */
export function sharedAppBusy(other: string | null, bot: string, publicUrl?: string): string {
  const own = publicUrl ? `: ${new URL(`/apps/new?name=${encodeURIComponent(bot)}`, publicUrl)}` : "";
  return other
    ? `${other} is in voice in this server already, and on camel's shared app one bot at a time can be. Free it with /${other} leave (or wait for it to leave), ` +
      `or give ${bot} its own Discord app, which has no such limit${own}`
    : `Another camel bot is in voice in this server already, and on camel's shared app one bot at a time can be. Wait for it to leave, or give ${bot} its own Discord app, which has no such limit${own}`;
}

/** What a gateway answered, as the caller gets it: its result, or its refusal as a HostError. */
function answer(answered: VoiceAnswer): unknown {
  if ("notHere" in answered) throw new HostError("camel's connection to Discord for that server is reconnecting; try again in a minute");
  if (!answered.ok) throw new HostError(answered.error);
  return answered.result;
}

/**
 * A Standard Webhooks signature (camelRun's webhooks): `webhook-signature` holds `v1,<base64 HMAC-SHA256 of
 * "<id>.<timestamp>.<body>">` (several, space-separated, during a secret's rotation), keyed with the secret's base64
 * part, sent within 5 minutes.
 */
export function verifyWebhook(body: string, headers: Headers, secret: string, now = Date.now()): boolean {
  const v2Sig = headers.get("x-camelrun-signature");
  if (v2Sig) {
    const parts = Object.fromEntries(v2Sig.split(",").map(p => p.trim().split("=", 2)));
    const ts = parts.t, sig = parts.v1;
    if (!ts || !sig || !/^\d+$/.test(ts) || !/^[0-9a-f]{64}$/i.test(sig)) return false;
    if (Math.abs(now / 1000 - Number(ts)) > 300) return false;
    const expected = createHmac("sha256", secret).update(`${ts}.${body}`).digest();
    const given = Buffer.from(sig, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
  const id = headers.get("webhook-id"), timestamp = headers.get("webhook-timestamp"), signatures = headers.get("webhook-signature");
  if (!id || !timestamp || !signatures || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${timestamp}.${body}`).digest();
  return signatures.split(" ").some(entry => {
    const [version, signature] = entry.split(",", 2);
    if (version !== "v1" || !signature) return false;
    const given = Buffer.from(signature, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/**
 * Start a session that only transcribes (a bot without `speak`): brain "listen", muted, no model. camelRun before its
 * listen brain refuses the name (400): asked again without it, its default session with no `speak` only transcribes.
 */
async function listening<T, B extends object>(create: (body: B & { brain?: "listen" }) => Promise<T>, body: B): Promise<T> {
  try {
    return await create({ ...body, brain: "listen" });
  } catch (error) {
    if ((error as CamelRunError).status !== 400 || (error as CamelRunError).code === "TRANSCRIPTION_UNAVAILABLE") throw error;
    return create(body);
  }
}

/**
 * A realtime brain's persona (camelRun's `realtime.instructions`, 8,000 characters at most). With an agent, the model is
 * the bot's voice: who the bot is by name and description, its character (its agent's instructions), what its agent
 * can do (ask_agent: so the model knows what to ask it for), and how it speaks (ctx.voice.join's `style`). Without one
 * it is the bot. With wake words, the names that address it (its name, a longer name's first word, its wake words).
 */
export function realtimePersona(input: { name: string; description: string | null; instructions: string | null; style?: string; agent: string | null; agentToken?: string | null; abilities?: string[]; wakeWords?: string[] }): RealtimeJoin {
  const name = input.name.replace(/[-_]+/g, " ");
  const about = input.description ? `: ${input.description}` : "";
  const how = input.style ? `How you speak: ${input.style}` : "";
  const names = input.wakeWords?.length ? { names: addressNames(input.name, input.wakeWords).slice(0, 20) } : {};
  if (!input.agent) {
    const instructions = [`You are ${name}, a Discord bot${about}.`, input.instructions ?? "", how].filter(Boolean).join("\n\n").slice(0, 8_000);
    return { agent: null, instructions, ...names };
  }
  const who = `You are the voice of ${name}, a Discord bot${about}. You speak as ${name}${input.instructions ? ", in its character:" : "."}`;
  const abilities = input.abilities?.length ? [
    `${name}'s agent (ask_agent) is its brain and does the work behind your voice. It can:`,
    ...input.abilities.map(ability => `- ${ability}`),
    "Ask it whenever a request touches any of these, and for any fact you would otherwise guess.",
  ].join("\n") : "";
  // The character gives way first: the rest says what the call needs.
  const room = 8_000 - [who, abilities, how].join("\n\n\n\n").length;
  const character = (input.instructions ?? "").slice(0, Math.max(0, room));
  return { agent: input.agent, ...(input.agentToken ? { agentToken: input.agentToken } : {}), instructions: [who, character, abilities, how].filter(Boolean).join("\n\n").slice(0, 8_000), ...names };
}

/**
 * Whether camelRun refused to start a call for its voice (`provider`: the voice's), so the default voice may start it: a
 * 400 naming the voice (realtime.voice, voice, realtime.publicOwnerId, an ElevenLabs voice it can't use), or for a voice
 * on another provider than OpenAI, that provider (realtime.provider or realtime.model, or no key or price for it:
 * REALTIME_UNAVAILABLE, REALTIME_UNPRICED). Not camelRun's other refusals, though their words say "voice": a session
 * open already (409), the account's live sessions (429), voice off (404). Those failed whatever the voice.
 */
export function voiceRefused(error: unknown, provider: string): boolean {
  const { status, code, message } = (error ?? {}) as Partial<CamelRunError>;
  if (status === 404) return code === "VOICE_NOT_FOUND";
  if (status !== 400) return false;
  const text = String(message ?? "");
  if (/^(realtime\.voice|realtime\.publicOwnerId|voice)[ :]/.test(text) || /find shared voice|unavailable to this account/i.test(text)) return true;
  return provider !== "openai" && (code === "REALTIME_UNAVAILABLE" || code === "REALTIME_UNPRICED" || /^realtime\.(provider|model)[ :]/.test(text));
}

/** A realtime call that failed this soon after it started, with nothing heard, never got going. */
export const EARLY_FAILURE_MS = 2 * 60_000;

/**
 * Why camelRun ended a realtime call, when camel joins it again: its brain's connection to the voice provider failed
 * (camelRun's `realtime_failed`: dropped too often, or refused for good). `voice` when the voice is on another provider
 * than OpenAI (`voiceProvider`; an ElevenLabs library voice is only checked as it connects) and the call never got going
 * (nothing heard, within EARLY_FAILURE_MS): the default voice, then. Else `dropped`: its own voice again. OpenAI's voices
 * are checked as a call starts (voiceRefused), so an OpenAI call that fails later never failed for its voice. Null for
 * any other ending.
 */
export function realtimeFailure(data: { detail?: unknown; utterances?: unknown; startedAt?: unknown; endedAt?: unknown }, voiceProvider?: string): "voice" | "dropped" | null {
  if (data.detail !== "realtime_failed") return null;
  // startedAt is null until Discord's side of the call is up: a voice that fails at once often beats it.
  const started = Number(data.startedAt);
  const early = !(Number(data.utterances) > 0) && !(started > 0 && Number(data.endedAt) - started >= EARLY_FAILURE_MS);
  return voiceProvider && voiceProvider !== "openai" && early ? "voice" : "dropped";
}
