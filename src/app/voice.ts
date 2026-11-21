import { createHmac, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { BotEvent, BotManifest, Snowflake, VoiceRecording } from "../types.ts";
import {
  DiscordApiError, HostError, Permissions, botPermissions, grantUrl, isSnowflake, sharedAppPermissions,
  type AppGateways, type BotDirectory, type DiscordRest, type Gateway, type RawMember, type RawUser,
} from "../discord/index.ts";
import { channelPermissions, type RawOverwrite, type RawRole } from "../discord/reach.ts";
import { lockPublicBot, publicServers, requirePublicCapability } from "../discord/public-consent.ts";
import { type Sql } from "../db.ts";
import { gatewayNodes, registerGateway } from "./gateway-nodes.ts";
import { CamelRun, CamelRunError, type CamelRunConfig } from "./camelrun.ts";
import { BUILDER_BUCKET, botCreditNow, creditError, noteCreditRefusal, type EndUserCredits } from "./credits.ts";
import type { VoiceAgent } from "./agents.ts";
import { INTERNAL_SECRET_HEADER } from "./dispatcher.ts";
import { addressNames, transcriptionPrompt, type VoiceJoinOptions } from "./voice-options.ts";
import { botVoice, callVoice, DEFAULT_VOICE, type VoiceCharacter } from "../shared/voices.ts";
import { limitHit } from "../ops/limit-hits.ts";
import type { VoiceV2 } from "./voice-v2/index.ts";
import { localRecording } from "./voice-v2/service.ts";

/** A voice call refused for its end user's credit: the owner's bots pool used, and no credits behind it. */
const LISTEN_CREDIT_USED = "This bot's owner has used today's AI budget for their bots and has no credits left. Listening comes back at midnight UTC, or as soon as they buy credits.";

/** The bot's Voice setting (app_bots.voice; src/shared/voices.ts), else the default. */
export async function savedVoice(db: Pick<pg.Pool, "query">, bot: string): Promise<string> {
  const { rows: [row] } = await db.query<{ voice: string | null }>("select voice from app_bots where bot = $1", [bot]);
  return (row?.voice && botVoice(row.voice)?.id) || DEFAULT_VOICE;
}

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
  sharedAppId: Snowflake;
  directory: BotDirectory;
  restOf(bot: string): Promise<Rest>;
  accept(key: string, events: BotEvent[]): Promise<boolean>;
  webhookSecret: string;
  joinTimeoutMs?: number;
  publicUrl?: string;
  fetch?: typeof globalThis.fetch;
  released?(bot: string): Promise<{ handlers?: string[]; manifest: { listen?: boolean; speak?: boolean; wakeWords?: string[]; recordVoice?: boolean } } | null>;
  realtimeAgent?(bot: string, guild: Snowflake): Promise<VoiceAgent>;
  previewAgent?(bot: string, manifest: BotManifest, preview: { generation: number; code: "saved" | "draft" }): Promise<VoiceAgent>;
  credits?: EndUserCredits;
}

type CallOptions = VoiceJoinOptions & { voiceFallback?: boolean; voiceName?: string; voiceProvider?: string; rejoined?: boolean };

interface Call {
  app: Snowflake; guild: Snowflake; bot: string; channel: Snowflake; state: "joining" | "live"; session: string | null; voice_session: string | null;
  ignore: Snowflake[]; speak: boolean; options: CallOptions; created_at: Date;
  recording?: string | null;
  realtime?: boolean;
  v2?: boolean;
}

interface RecordingRow {
  id: string; bot: string; guild: Snowflake; channel: Snowflake; session: string; tracks: "mixed" | "speakers"; max_minutes: number;
  state: "recording" | "ended"; ended_by: string | null; stopping_at: Date | null; started_at: Date; ended_at: Date | null; expires_at: Date | null;
}

export type VoiceAudio = { playing: { id: string; title: string | null; positionMs: number } | null; queue: Array<{ id: string; title: string | null }>; volume: number; paused: boolean };
export type VoiceCallView = { guild: Snowflake; channel: Snowflake; speaks: boolean; since: number };

export type VoiceRequest =
  | { op: "join"; v2?: boolean; bot: string; app: Snowflake; guild: Snowflake; channel: Snowflake; name: string; subject: string; bucket?: string; since?: number; speak?: boolean; records?: boolean; options?: VoiceJoinOptions; prompt?: string; realtime?: RealtimeJoin }
  | { op: "leave"; bot: string; app: Snowflake; guild: Snowflake }
  | { op: "refresh"; app: Snowflake; guild: Snowflake; session: string }
  | { op: "ended"; app: Snowflake; guild: Snowflake; session: string; voiceFailure?: boolean; dropped?: boolean };
type VoiceAnswer = { ok: true; result: unknown } | { ok: false; error: string } | { notHere: true };
type RealtimeJoin = { agent: string | null; agentToken?: string; instructions: string; names?: string[]; voiceCharacter?: VoiceCharacter };

export const AUTO_JOIN = Object.freeze({ holdMs: 10 * 60_000 });

export function joinsByItself(manifest: { listen?: boolean; speak?: boolean; autoJoin?: boolean | string[] }, channel: Snowflake): boolean {
  if (manifest.listen !== true) return false;
  const auto = manifest.autoJoin ?? false;
  return Array.isArray(auto) ? auto.includes(channel) : auto;
}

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

export const idleHeld = (reason: string) =>
  `camel ended the bot's last call in that voice channel because ${ENDED[reason] ?? "nobody used it"}, so its code doesn't join it again ` +
  "until a person comes into the channel or asks (a command, a message). Don't rejoin on a schedule: catch this, or use the manifest's autoJoin";

const VOICE_CHANNEL = 2;
const VOICE_NEEDS: ReadonlyArray<readonly [bigint, string]> = [
  [Permissions.VIEW_CHANNEL, "View Channel"], [Permissions.CONNECT, "Connect"], [Permissions.SPEAK, "Speak"], [Permissions.SEND_MESSAGES, "Send Messages"],
];
const log = (type: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ type, ...fields }));
const plainName = (name: string) => name.replace(/[@#<>*_~`|\\]/g, "").slice(0, 80) || "This bot";
const noticeText = (name: string, speak: boolean, records = false) => {
  const stored = records ? "Audio is not stored unless camel says here that it is recording." : speak ? "Audio is not stored." : "Audio is not stored; only the text goes to the bot.";
  return speak
    ? `**${plainName(name)}** is listening, transcribing speech and may speak in this channel. ${stored}`
    : `**${plainName(name)}** is listening and transcribing speech in this channel. ${stored}`;
};

export class VoiceCalls {
  readonly #options: VoiceOptions;
  private readonly v2?: VoiceV2;
  readonly #camelRun: CamelRun;
  readonly #people = new Map<Snowflake, Map<Snowflake, { channel: Snowflake }>>();
  readonly #autoJoining = new Set<string>();
  #shared: { gateway(): Pick<Gateway, "shards" | "shardFor"> | undefined; botUserId(): Promise<Snowflake>; rest: Rest } | null = null;
  #apps: AppGateways | null = null;
  readonly running = new Set<Promise<unknown>>();

  constructor(options: VoiceOptions) {
    this.#options = options;
    this.v2 = options.v2;
    this.v2?.bindJoin((bot, channel, options) => this.#prepareJoin(bot, channel, options, true));
    this.#camelRun = new CamelRun(options.camelRun);
  }

  attachShared(shared: { gateway(): Pick<Gateway, "shards" | "shardFor"> | undefined; botUserId(): Promise<Snowflake>; rest: Rest }): void {
    this.#shared = shared;
  }

  attachApps(apps: AppGateways): void {
    this.#apps = apps;
  }

  async register(): Promise<void> {
    await registerGateway(this.#options.db, this.#options.node, this.#shared?.gateway()?.shards ?? [], Boolean(this.#apps));
  }

  #requireV2(): VoiceV2 {
    if (!this.v2) throw new HostError("Voice isn't available right now");
    return this.v2;
  }

  async join(bot: string, channel: Snowflake, options?: { speak?: boolean; options?: CallOptions; wakeWords?: string[]; unasked?: boolean; records?: boolean }): Promise<{ channel: Snowflake; guild: Snowflake }> {
    if (this.v2) return this.v2.join(bot, channel, options);
    return this.#prepareJoin(bot, channel, options, true);
  }

  async #prepareJoin(bot: string, channel: Snowflake, { speak = false, options = {}, wakeWords = [], unasked = false, records = false }: { speak?: boolean; options?: CallOptions; wakeWords?: string[]; unasked?: boolean; records?: boolean } = {}, v2 = true): Promise<{ channel: Snowflake; guild: Snowflake }> {
    if (!isSnowflake(channel)) throw new HostError("channel must be a voice channel's id");
    const { db, directory } = this.#options;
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
    const lacking = await this.#lacking(rest, raw.guild_id, raw, speak);
    if (lacking.length) {
      const shared = app === this.#options.sharedAppId;
      const permissions = shared ? await sharedAppPermissions(this.#options.db, raw.guild_id, [bot]) : botPermissions(await this.#manifest(bot));
      const where = raw.name ? `voice channel ${raw.name}` : "that voice channel";
      throw new HostError(`${shared ? "camel's app" : "The bot's Discord app"} lacks ${listed(lacking)} in ${where}, so it can't join. ` +
        `Someone who manages the server can grant ${lacking.length > 1 ? "them" : "it"}: ${grantUrl(app, raw.guild_id, permissions | (speak ? Permissions.SPEAK : 0n))}`);
    }
    const { credit, out, since } = await botCreditNow(this.#options.db, bot);
    if (out) {
      limitHit("ai_budget", bot, null);
      throw new HostError(LISTEN_CREDIT_USED);
    }
    if (this.#options.credits?.isLocal) {
      const refused = await this.#options.credits.refusal(credit.subject, credit.bucket);
      if (refused) {
        await noteCreditRefusal(this.#options.db, bot, since, creditError(refused));
        limitHit("ai_budget", bot, null);
        throw new HostError(LISTEN_CREDIT_USED);
      }
    }
    const realtime = await this.#realtime(bot, raw.guild_id, profile.name, options.style, wakeWords);
    const { rows: [released] } = await this.#options.db.query<{ manifest: BotManifest }>(
      "select v.manifest from bot_versions v join bot_releases r on r.bot = v.bot and r.version = v.version where v.bot = $1", [bot]);
    realtime.voiceCharacter = released?.manifest.voiceCharacter;
    const joined = await this.#toGateway(app, raw.guild_id, {
      op: "join", v2, bot, app, guild: raw.guild_id, channel, name: profile.name, subject: credit.subject, bucket: credit.bucket, since, ...(speak ? { speak } : {}), ...(records ? { records } : {}),
      options, prompt: transcriptionPrompt(profile.name, wakeWords, options.vocabulary), realtime,
    }) as { channel: Snowflake; guild: Snowflake };
    await db.query("delete from voice_idle_holds where bot = $1 and guild = $2", [bot, raw.guild_id]);
    return joined;
  }

  async #realtime(bot: string, guild: Snowflake, name: string, style?: string, wakeWords: string[] = []): Promise<RealtimeJoin> {
    const { rows: [row] } = await this.#options.db.query<{ description: string | null }>("select description from discord_bots where bot = $1", [bot]);
    const found = await this.#options.realtimeAgent?.(bot, guild).catch(error => {
      console.error(JSON.stringify({ type: "voice_realtime_agent_failed", bot, error: (error as Error).message.slice(0, 200) }));
      return null;
    });
    return realtimePersona({ name, description: row?.description ?? null, instructions: found?.instructions ?? null, style, agent: found?.agent ?? null, agentToken: found?.agentToken ?? null, abilities: found?.abilities, wakeWords });
  }

  async channelOf(bot: string, guild: Snowflake, user: Snowflake): Promise<Snowflake | null> {
    if (this.v2) return this.v2.channelOf(bot, guild, user);
    if (!isSnowflake(guild)) throw new HostError("guild must be a server's id");
    if (!isSnowflake(user)) throw new HostError("user must be a member's id");
    if (!(await this.#options.directory.botGuilds(bot)).includes(guild)) throw new HostError(`server ${guild} isn't one of the bot's servers`);
    const rest = await this.#options.restOf(bot);
    try {
      const state = await rest.get<{ channel_id?: Snowflake | null }>(`/guilds/${guild}/voice-states/${user}`);
      return state?.channel_id ?? null;
    } catch (error) {
      if (error instanceof DiscordApiError && error.status === 404) return null;
      throw error;
    }
  }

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

  async #manifest(bot: string): Promise<Parameters<typeof botPermissions>[0]> {
    const { rows } = await this.#options.db.query("select manifest from bot_versions where bot = $1 order by version desc limit 1", [bot]);
    return rows[0]?.manifest ?? null;
  }

  async list(bot: string): Promise<VoiceCallView[]> {
    return this.#requireV2().list(bot);
  }

  async leave(bot: string, guild: Snowflake | null, { hold = true }: { hold?: boolean } = {}): Promise<{ left: boolean }> {
    return this.#requireV2().leave(bot, guild, { hold });
  }

  async stop(bot: string, guild: Snowflake | null): Promise<{ stopped: boolean }> {
    return this.#requireV2().stop(bot, guild);
  }

  async recordStart(bot: string, guild: Snowflake | null, given: unknown): Promise<{ id: string; guild: Snowflake; channel: Snowflake; tracks: "mixed" | "speakers"; maxMinutes: number }> {
    return this.#requireV2().recordStart(bot, guild, given);
  }

  async recordStop(bot: string, guild: Snowflake | null): Promise<VoiceRecording> {
    return this.#requireV2().recordStop(bot, guild);
  }

  async recording(bot: string, id: string): Promise<VoiceRecording> {
    return this.#requireV2().recording(bot, id);
  }

  async deleteRecording(bot: string, id: string): Promise<{ deleted: boolean }> {
    return this.#requireV2().deleteRecording(bot, id);
  }

  async recordingFile(bot: string, id: string, name: string, maxBytes: number): Promise<Uint8Array> {
    return this.#requireV2().recordingFile(bot, id, name, maxBytes);
  }

  async forgetRecordings(bot: string): Promise<void> {
    const { rows } = await this.#options.db.query<RecordingRow>("select * from voice_recordings where bot = $1", [bot]);
    for (const row of rows) {
      if (this.v2 && localRecording(row.id)) {
        if (row.state === "recording") await this.leave(bot, row.guild, { hold: false });
        await this.v2.deleteRecording(bot, row.id);
        continue;
      }
      await this.#options.db.query("delete from voice_recordings where id = $1", [row.id]);
    }
  }

  async say(bot: string, guild: Snowflake | null, text: string, options: { interrupt?: boolean } = {}): Promise<{ queued: number }> {
    return this.#requireV2().say(bot, guild, text, options);
  }

  async prompt(bot: string, guild: Snowflake | null, instructions: string, options: { interrupt?: boolean } = {}): Promise<{ queued: number }> {
    return this.#requireV2().prompt(bot, guild, instructions, options);
  }

  async play(bot: string, guild: Snowflake | null, source: { url: string } | { bytes: Uint8Array }, options: { title?: string; next?: boolean; volume?: number } = {}): Promise<{ track: string; position: number }> {
    return this.#requireV2().play(bot, guild, source, options);
  }

  async audio(bot: string, guild: Snowflake | null, control?: { action?: "pause" | "resume" | "skip" | "stop"; volume?: number }): Promise<VoiceAudio> {
    return this.#requireV2().audio(bot, guild, control);
  }

  async startTest(_input: { bot: string; owner: string; name: string; options: VoiceJoinOptions; wakeWords: string[]; manifest: BotManifest; preview: { generation: number; code: "saved" | "draft" } }): Promise<{ session: string; url: string; expiresAt: number | string; speaks: boolean }> {
    throw new HostError("Live voice tests aren't available yet: type what someone says");
  }

  async testSession(_session: string, _bot: string, _owner: string): Promise<{ options: VoiceJoinOptions; speaks: boolean } | null> {
    return null;
  }

  async previewVoice(input: { bot: string; owner: string; voice: string; text: string; signal?: AbortSignal }): Promise<{ audio: ReadableStream<Uint8Array>; contentType: string }> {
    if (this.#options.credits?.isLocal) {
      const refusal = await this.#options.credits.refusal(input.owner, BUILDER_BUCKET);
      if (refusal) {
        limitHit("builder_budget", input.bot, input.owner);
        throw new HostError("Your camel-builder budget for today is used up: previews come back tomorrow (midnight UTC)");
      }
    }
    try {
      const out = await this.#camelRun.speech({
        text: input.text, voice: callVoice(input.voice), subject: input.owner, bucket: BUILDER_BUCKET, context: { bot: input.bot, preview: true },
      }, input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)]) : undefined);
      if (this.#options.credits?.isLocal) {
        const estimatedUsd = Math.max(0.0001, input.text.length * 0.000015);
        await this.#options.credits.debit(input.owner, BUILDER_BUCKET, estimatedUsd, `voice-preview:${crypto.randomUUID()}`, { call: "speech", bot: input.bot, preview: true }).catch(() => undefined);
      }
      return out;
    } catch (error) {
      const { status, code } = error as CamelRunError;
      console.error(JSON.stringify({ type: "voice_preview_refused", bot: input.bot, status: status ?? null, code: code ?? null }));
      if (status === 402) limitHit("builder_budget", input.bot, input.owner);
      throw new HostError(status === 404 ? "Voice previews aren't available yet"
        : status === 402 ? "Your camel-builder budget for today is used up: previews come back tomorrow (midnight UTC)"
        : status === 400 && code !== "SPEECH_UNAVAILABLE" ? "camel couldn't say that line: try other words" : "The preview couldn't be made; try again");
    }
  }

  async endTest(session: string, bot: string, owner: string): Promise<{ ended: boolean }> {
    const { rowCount } = await this.#options.db.query("update preview_voice_sessions set ended_at = now() where session = $1 and bot = $2 and owner = $3 and ended_at is null", [session, bot, owner]);
    return { ended: !!rowCount };
  }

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
    if (request.op !== "join") return answer(await this.handle(request, { local: false }));
    throw new HostError("camel's connection to Discord for that server is reconnecting; try again in a minute");
  }

  async handle(request: VoiceRequest, { local = true } = {}): Promise<VoiceAnswer> {
    const link = await this.#link(request.app, request.guild);
    if (!link && local) return { notHere: true };
    try {
      if (request.op === "join") {
        if (!this.v2) throw new HostError("This gateway node does not support voice v2");
        return { ok: true, result: await this.v2.joinGateway(link!, request, noticeText(request.name, request.speak === true, request.records === true)) };
      }
      return { ok: true, result: { left: false } };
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

  dispatch(app: Snowflake, type: string, data: unknown): void {
    if (this.v2?.dispatch(app, type, data)) return;
    if (type === "GUILD_CREATE") {
      const guild = data as { id?: Snowflake; unavailable?: boolean; voice_states?: Array<{ user_id: Snowflake; channel_id?: Snowflake | null; member?: { user?: RawUser } }> };
      for (const state of guild?.unavailable ? [] : guild?.voice_states ?? []) {
        if (!state.member?.user?.bot && guild.id) this.#seen(guild.id, state.user_id, state.channel_id ?? null);
      }
      return;
    }
    if (type !== "VOICE_STATE_UPDATE") return;
    this.#track((async () => {
      const state = (data ?? {}) as { guild_id?: Snowflake; channel_id: Snowflake | null; user_id: Snowflake; member?: RawMember & { user?: RawUser } };
      if (!state.guild_id || !state.user_id || state.member?.user?.bot) return;
      const before = this.#people.get(state.guild_id)?.get(state.user_id);
      this.#seen(state.guild_id, state.user_id, state.channel_id ?? null);
      if (state.channel_id && before?.channel !== state.channel_id) {
        await this.#options.db.query("delete from voice_idle_holds where guild = $1 and channel = $2", [state.guild_id, state.channel_id]);
        await this.#autoJoin(app, state.guild_id, state.channel_id);
      }
    })());
  }

  #seen(guild: Snowflake, user: Snowflake, channel: Snowflake | null): void {
    let people = this.#people.get(guild);
    if (!people) this.#people.set(guild, (people = new Map()));
    if (!channel) { people.delete(user); return; }
    people.set(user, { channel });
  }

  async #checkPublicBlock(bot: string, guild: string, sql: Pick<Sql, "query"> = this.#options.db): Promise<void> {
    if ((await sql.query(`select 1 from bot_public_links l where l.bot = $1 and l.blocked_at is not null
      and (exists (select 1 from bot_public_servers s where s.bot = l.bot and s.guild = $2)
        or exists (select 1 from bot_public_blocks s where s.bot = l.bot and s.guild = $2 and s.blocked_by = 'team'))`, [bot, guild])).rowCount) {
      throw new HostError("The team blocked this bot in other servers");
    }
  }

  async #autoJoin(app: Snowflake, guild: Snowflake, channel: Snowflake): Promise<void> {
    const key = `${app}:${guild}`;
    if (this.#autoJoining.has(key)) return;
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
        await this.#hold(chosen.bot, guild, "failed");
        log("voice_auto_join_failed", { bot: chosen.bot, app, guild, channel, error: (error as Error).message.slice(0, 200) });
        await this.#botLog(chosen.bot, "warn", `camel: couldn't join voice channel ${channel} by itself: ${(error as Error).message}`);
      }
    } finally {
      this.#autoJoining.delete(key);
    }
  }

  async #hold(bot: string, guild: Snowflake, reason: string): Promise<void> {
    await this.#options.db.query(`
      insert into voice_auto_join_holds (bot, guild, until, reason) values ($1, $2, now() + make_interval(secs => $3), $4)
      on conflict (bot, guild) do update set until = excluded.until, reason = excluded.reason`, [bot, guild, AUTO_JOIN.holdMs / 1000, reason])
      .catch(error => console.error(JSON.stringify({ type: "voice_hold_failed", bot, error: (error as Error).message })));
  }

  identified(app: Snowflake, guilds?: (guild: Snowflake) => boolean): void {
    this.#track((async () => {
      const { rows } = await this.#options.db.query<Call>("select * from voice_calls where app = $1 and state = 'live'", [app]);
      for (const call of rows.filter(row => !guilds || guilds(row.guild))) {
        await this.v2?.gatewayReset(call.bot, call.guild);
      }
    })());
  }

  async #call(app: Snowflake, guild: Snowflake): Promise<Call | null> {
    const { rows: [call] } = await this.#options.db.query<Call>("select * from voice_calls where app = $1 and guild = $2", [app, guild]);
    return call ?? null;
  }

  async webhook(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
    const body = await request.text();
    if (!verifyWebhook(body, request.headers, this.#options.webhookSecret)) return new Response("bad signature", { status: 400 });
    const event = JSON.parse(body) as { id: string; type: string; created?: number; data: Record<string, any> };
    if (await this.v2?.webhook(event)) {
      if (event.type === "voice.session.ended" && typeof event.data.metadata?.botId === "string") {
        await this.#spentRest(event.data.metadata.botId, event.data.session, Number(event.data.costUsd));
      }
    }
    return new Response(null, { status: 204 });
  }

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

  async released(bot: string, manifest: { listen?: boolean; speak?: boolean; wakeWords?: string[]; recordVoice?: boolean }): Promise<void> {
    const { rows } = await this.#options.db.query<Call>("select * from voice_calls where bot = $1 and state = 'live'", [bot]);
    for (const call of rows) {
      const speak = manifest.speak === true;
      if (call.recording && manifest.recordVoice !== true) {
        if (this.v2) await this.v2.recordStop(bot, call.guild);
        await this.#botLog(bot, "info", `camel: stopped recording in voice channel ${call.channel}: its new version doesn't record`);
      }
      if (manifest.listen === true && call.speak === speak && (!speak || call.realtime)) continue;
      try {
        await this.leave(bot, call.guild, { hold: false });
        if (manifest.listen !== true) {
          await this.#botLog(bot, "info", `camel: left voice channel ${call.channel}: its new version doesn't listen`);
          continue;
        }
        await this.join(bot, call.channel, { speak, options: freshCall(call.options), wakeWords: manifest.wakeWords ?? [], records: manifest.recordVoice === true });
        await this.#botLog(bot, "info", `camel: joined voice channel ${call.channel} again ${speak ? "to talk" : "muted"}: its new version ${speak ? "speaks" : "doesn't speak"}`);
        log("voice_rejoined", { bot, guild: call.guild, channel: call.channel, speak });
      } catch (error) {
        await this.#botLog(bot, "warn", `camel: couldn't join voice channel ${call.channel} again for its new version: ${(error as Error).message}`);
      }
    }
  }

  async #botLog(bot: string, level: "info" | "warn", message: string): Promise<void> {
    await this.#options.db.query("insert into bot_logs (bot, event_id, level, message, at) values ($1, 0, $2, $3, now())", [bot, level, message])
      .catch(error => console.error(JSON.stringify({ type: "voice_log_failed", bot, error: (error as Error).message })));
  }

  track(work: Promise<unknown>): void {
    this.#track(work);
  }

  #track(work: Promise<unknown>): void {
    const tracked = work.catch(error => console.error(JSON.stringify({ type: "voice_dispatch_failed", error: (error as Error).message })));
    this.running.add(tracked);
    void tracked.finally(() => this.running.delete(tracked));
  }
}

export const recordingNotice = (name: string, maxMinutes: number) =>
  `**${plainName(name)}** is recording this voice channel now: everyone's voice here is saved as audio (for up to ${maxMinutes} minutes), ` +
  "and the bot's owner decides what is done with it. Leave the channel if you don't want to be recorded.";

interface VoiceChannel { id: string; type?: number; guild_id?: string; name?: string; user_limit?: number; permission_overwrites?: RawOverwrite[] }

function freshCall(options: CallOptions | null): CallOptions {
  const fresh: CallOptions = { ...options };
  delete fresh.rejoined;
  return fresh;
}

const listed = (names: string[]) => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";

export function sharedAppBusy(other: string | null, bot: string, publicUrl?: string): string {
  const own = publicUrl ? `: ${new URL(`/apps/new?name=${encodeURIComponent(bot)}`, publicUrl)}` : "";
  return other
    ? `${other} is in voice in this server already, and on camel's shared app one bot at a time can be. Free it with /${other} leave (or wait for it to leave), ` +
      `or give ${bot} its own Discord app, which has no such limit${own}`
    : `Another camel bot is in voice in this server already, and on camel's shared app one bot at a time can be. Wait for it to leave, or give ${bot} its own Discord app, which has no such limit${own}`;
}

function answer(answered: VoiceAnswer): unknown {
  if ("notHere" in answered) throw new HostError("camel's connection to Discord for that server is reconnecting; try again in a minute");
  if (!answered.ok) throw new HostError(answered.error);
  return answered.result;
}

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
  const room = 8_000 - [who, abilities, how].join("\n\n\n\n").length;
  const character = (input.instructions ?? "").slice(0, Math.max(0, room));
  return { agent: input.agent, ...(input.agentToken ? { agentToken: input.agentToken } : {}), instructions: [who, character, abilities, how].filter(Boolean).join("\n\n").slice(0, 8_000), ...names };
}
