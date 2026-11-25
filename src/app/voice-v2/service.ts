import { deferred } from "./deferred.ts";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type pg from "pg";
import { transaction } from "../../db.ts";
import { DiscordApiError, GatewayOp, HostError, isSnowflake, person, type RawMember, type RawUser } from "../../discord/index.ts";
import { lockPublicBot } from "../../discord/public-consent.ts";
import type { BotEvent, Snowflake, VoiceRecording } from "../../types.ts";
import type { ObjectStore } from "../../storage/object-store.ts";
import { callVoice, DEFAULT_VOICE } from "../../shared/voices.ts";
import { botCredit, creditError, creditRefused, noteCreditRefusal, type EndUserCredits } from "../credits.ts";
import { limitHit } from "../../ops/limit-hits.ts";
import { INTERNAL_SECRET_HEADER } from "../dispatcher.ts";
import { AUTO_JOIN, savedVoice, sharedAppBusy, type VoiceCalls, type Link, type VoiceOptions, type VoiceRequest, recordingNotice } from "../voice.ts";
import { addressNames, names, recordOptions, RECORDING, type VoiceJoinOptions } from "../voice-options.ts";
import { AUDIO_LIMITS } from "./media/jukebox.ts";
import { CamelRunError, type CamelRun } from "../camelrun.ts";
import type { Outbound } from "../outbound.ts";
import type { Command, Recorded, Settings, Utterance } from "./call-worker.ts";
import type { VoiceCredentials } from "./media/contracts.ts";
import { safeError } from "./media/diagnostic.ts";

export type Join = Extract<VoiceRequest, { op: "join" }>;
type CallOptions = VoiceJoinOptions & { rejoined?: boolean };
export type Call = {
  app: Snowflake; guild: Snowflake; bot: string; channel: Snowflake; node: string; state: "joining" | "live";
  session: string; created_at: Date; speak: boolean; options: CallOptions; recording: string | null;
};
export type Webhook = { id: string; type: string; created?: number; data: Record<string, any> };
export type Dependencies = Pick<VoiceOptions, "db" | "node" | "internalSecret" | "directory" | "restOf" | "released" | "accept" | "fetch" | "joinTimeoutMs" | "publicUrl" | "credits" | "analytics">
  & { camelRun: CamelRun; objects: ObjectStore; outbound: Pick<Outbound, "fetchBytes">; elevenlabsEnabled?: boolean };
export type Rpc = { session: string; app: string; guild: string; command: Exclude<Command, { op: "recordStart" | "offer" | "answer" | "connect_signed_url" | "connect" | "update" | "people" }> | { op: "leave"; reason: string; ended?: boolean } | { op: "startRecording"; given: unknown } };
const CALL_TIMEOUT = 15_000;
/** Leave a voice channel cleanly once no non-bot member has been in it for this long. */
const EMPTY_CALL_MS = 60_000;
type VoiceTurn = { id: string; speechEndAt: number; askedAt: number; firstAudioAt: number; ms: number };

/**
 * Resolve the terminal voice-session end reason without letting a generic `"error"` (such as the WebRTC
 * `oai-events` channel closing ~100ms before camelRun's `budget`/`max_duration` webhook arrives) clobber
 * a concrete non-error terminal reason (`budget`, `max_duration`, `requested`, `idle`, `empty`, `kicked`).
 */
export function resolveVoiceEndReason(localReason: string, remoteReason?: string | null): string {
  const remote = typeof remoteReason === "string" && remoteReason.trim() ? remoteReason.trim() : undefined;
  if (remote && remote !== "error") return remote;
  if (localReason !== "error") return localReason;
  return remote ?? localReason;
}

/** The one line a call leaves behind for the canary: ids and numbers only, camelRun's money figures passed through. */
export function callEndedLine(call: Pick<Call, "session" | "bot" | "guild" | "options">, provider: "openai" | "elevenlabs", data: Record<string, any>, firstAudioMs: number[]) {
  const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  const startedAt = number(data.startedAt), endedAt = number(data.endedAt), costUsd = number(data.costUsd);
  const minutes = startedAt !== null && endedAt !== null && endedAt >= startedAt ? Math.round((endedAt - startedAt) / 6_000) / 10 : null;
  const sorted = [...firstAudioMs].sort((a, b) => a - b);
  return {
    call: call.session, provider, bot: call.bot, guild: call.guild, reason: String(data.reason ?? "error"), minutes,
    turns: number(data.turns), asks: number(data.asks), audioSeconds: number(data.audioSeconds), costUsd,
    costPerMinute: costUsd !== null && minutes ? Math.round(costUsd / minutes * 1000) / 1000 : null,
    firstAudioP50Ms: sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null, responses: sorted.length,
    rejoined: call.options.rejoined === true,
  };
}
const keyOf = (app: string, guild: string) => `${app}:${guild}`;
const log = (type: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ type, ...fields }));
export const recordingPrefix = (id: string) => `voice-v2/${id}/`;
export const localRecording = (id: string) => /^v2r_[a-f0-9-]{36}$/.test(id);

class CallWorker {
  private readonly worker: Worker;
  private readonly pending = new Map<number, ReturnType<typeof deferred<unknown>>>();
  private sequence = 0;
  private closed = false;

  constructor(settings: Settings, handlers: {
    lost(reason: string): void; transcript(value: Utterance): void; recording(value: Recorded): void; source(url: string): Promise<Uint8Array>; turn?(value: VoiceTurn): void;
  }) {
    this.worker = new Worker(new URL("./call-worker.ts", import.meta.url), { workerData: settings });
    this.worker.on("error", error => this.failed(safeError(error), handlers.lost));
    this.worker.on("exit", code => this.failed(`Voice worker exited (${code})`, handlers.lost));
    this.worker.on("message", message => {
      if (message.type === "lost") handlers.lost(message.reason);
      if (message.type === "transcript") handlers.transcript(message.utterance);
      if (message.type === "recording") handlers.recording(message.recording);
      if (message.type === "turn" && message.turn) handlers.turn?.(message.turn);
      if (message.type === "result") {
        const pending = this.pending.get(message.id);
        if (message.error) pending?.reject(new HostError(message.detail ?? `Voice worker: ${message.error}`));
        else pending?.resolve(message.result);
      }
      if (message.type === "source") {
        void handlers.source(message.url).then(
          bytes => { if (!this.closed) this.worker.postMessage({ source: message.id, bytes }); },
          error => { if (!this.closed) this.worker.postMessage({ source: message.id, error: safeError(error) }); },
        );
      }
    });
  }

  private failed(reason: string, lost: (reason: string) => void) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new HostError(reason));
    lost(reason);
  }

  async send<T>(command: Command, timeout = CALL_TIMEOUT): Promise<T> {
    if (this.closed) throw new HostError("The voice worker has ended");
    const id = ++this.sequence;
    const pending = deferred<unknown>();
    this.pending.set(id, pending);
    const timer = setTimeout(() => pending.reject(new HostError(`Voice worker timed out during ${command.op}`)), timeout);
    try {
      this.worker.postMessage({ id, command });
      return await pending.promise as T;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  async close() {
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new HostError("The voice worker has ended"));
    await this.worker.terminate();
  }
}

type Held = {
  call: Call; link: Link; worker: CallWorker; ready: ReturnType<typeof deferred<void>>;
  credentials: Partial<VoiceCredentials>; people: string; guildState: Promise<void>; updates: Promise<void>;
  sent: boolean; active: boolean; endedReason?: string; remoteReason?: string; transcripts: Promise<void>; ending?: Promise<{ left: boolean }>; recording?: string; recordingWork?: Promise<VoiceRecording>; endedSession?: string; recordingNoticeAt?: number;
  firstAudioMs: number[]; emptyTimer?: ReturnType<typeof setTimeout>;
};
type State = { guild_id?: string; channel_id?: string | null; user_id?: string; session_id?: string; member?: RawMember & { user?: RawUser } };
type Seen = { channel: string; name: string; bot: boolean };

export class VoiceService {
  private readonly calls = new Map<string, Held>();
  private readonly members = new Map<string, Map<string, Seen>>();
  private readonly recentFirstAudio = new Map<string, number[]>();
  private closing = false;
  joinCall?: VoiceCalls["join"];
  readonly db: pg.Pool;

  readonly deps: Dependencies;

  constructor(deps: Dependencies) { this.deps = deps; this.db = deps.db; }

  async find(bot: string, guild: string | null, leave = false): Promise<Call | undefined> {
    if (guild !== null && !isSnowflake(guild)) throw new HostError("guild must be a server's id");
    const { rows } = await this.db.query<Call & { v2: boolean }>(
      "select * from voice_calls where bot = $1 and ($2::text is null or guild = $2) and ($3 or state = 'live')", [bot, guild, leave]);
    if (rows.length > 1) throw new HostError("The bot is in voice in more than one server: pass the server's id");
    if (rows[0] && !rows[0].v2) throw new HostError("This voice call just changed; try again");
    return rows[0];
  }

  private people(guild: string, channel: string, given: string[] = []) {
    const members = this.members.get(guild);
    const speakers: Record<string, string> = {};
    const ignore = new Set(given);
    for (const [id, member] of members ?? []) {
      if (member.bot) ignore.add(id);
      else if (member.channel === channel && member.name && Object.keys(speakers).length < 50) speakers[id] = member.name;
    }
    return { speakers, ignore: [...ignore] };
  }

  private seen(guild: string, state: State) {
    if (!state.user_id) return;
    let members = this.members.get(guild);
    if (!members) this.members.set(guild, members = new Map());
    if (!state.channel_id) { members.delete(state.user_id); return; }
    const before = members.get(state.user_id);
    const raw = state.member?.user;
    const name = raw ? person(raw, state.member, guild).name.replace(/[\[\]\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) : before?.name ?? "";
    members.set(state.user_id, { channel: state.channel_id, name, bot: raw?.bot ?? before?.bot ?? false });
  }

  async joinGateway(link: Link, request: Join, notice: string) {
    if (this.closing) throw new HostError("This voice node is retiring; try again");
    const { app, guild, bot, channel } = request;
    const key = keyOf(app, guild);
    const speak = request.speak === true;
    const agent = request.realtime?.agent;
    if (!agent) throw new HostError("Voice v2 needs an agent for this bot");
    const options = request.options ?? {};
    const voice = options.voice ?? request.realtime?.voiceCharacter ?? await savedVoice(this.db, bot);
    const requestedProvider = (typeof voice === "object" ? voice.provider : undefined) ?? "openai";
    if (requestedProvider !== "openai" && requestedProvider !== "elevenlabs") throw new HostError("Voice v2 currently supports OpenAI and ElevenLabs voices");
    const elevenlabsEnabled = this.deps.elevenlabsEnabled === true;
    const provider: "openai" | "elevenlabs" = requestedProvider === "elevenlabs" && !elevenlabsEnabled ? "openai" : requestedProvider;
    const selectedVoice = provider === "elevenlabs" && typeof voice === "object"
      ? voice.id
      : callVoice(typeof voice === "string" ? voice : (voice.id || DEFAULT_VOICE));
    if (requestedProvider === "elevenlabs" && provider === "openai") {
      log("voice_v2_provider_fallback", { bot, from: "elevenlabs", to: "openai", voice: selectedVoice });
    }
    let spendLimitUsd: number | undefined;
    if (this.deps.credits && request.subject && request.bucket) {
      const rem = await this.deps.credits.remaining(request.subject, request.bucket);
      if (!rem.allowed) {
        if (request.since !== undefined) await noteCreditRefusal(this.db, bot, request.since, creditError(rem.refusal!));
        limitHit("ai_budget", bot, null);
        throw new HostError("This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.", "day");
      }
      if (rem.enabled) {
        const { rows: [active] } = await this.db.query<{ n: number }>(
          "select count(*)::int as n from voice_calls c join app_bots b using (bot) where b.owner = $1 and c.v2",
          [request.subject],
        );
        const share = Math.floor((rem.rawUsd / ((active?.n ?? 0) + 1)) * 1_000_000) / 1_000_000;
        if (share < 0.01) {
          if (request.since !== undefined) {
            await noteCreditRefusal(this.db, bot, request.since, creditError({ reason: "balance", endUser: request.subject, bucket: request.bucket, message: "Out of credit" }));
          }
          limitHit("ai_budget", bot, null);
          throw new HostError("This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.", "day");
        }
        spendLimitUsd = share;
      }
    }
    const claimed = await transaction(this.db, async sql => {
      await lockPublicBot(sql, bot);
      const allowed = await sql.query(`select 1 from discord_bindings b where b.bot = $1 and b.guild = $2
        and not exists (select 1 from bot_public_links l where l.bot = $1 and l.blocked_at is not null
          and (exists (select 1 from bot_public_servers s where s.bot = l.bot and s.guild = $2)
            or exists (select 1 from bot_public_blocks s where s.bot = l.bot and s.guild = $2 and s.blocked_by = 'team')))`, [bot, guild]);
      if (!allowed.rowCount) throw new HostError("The bot can no longer join voice in that server");
      await sql.query(`delete from voice_calls c where c.app = $1 and c.guild = $2 and c.v2 and c.session is null
        and c.updated_at < now() - interval '1 minute'
        and not exists (select 1 from nodes n where n.node = c.node and n.expires_at > now())`, [app, guild]);
      return sql.query<Call>(`insert into voice_calls (app, guild, bot, channel, state, node, speak, realtime, agent_id, options, v2)
        values ($1, $2, $3, $4, 'joining', $5, $6, true, $7, $8, true) on conflict (app, guild) do nothing returning *`,
        [app, guild, bot, channel, this.deps.node, speak, agent, JSON.stringify({ ...options, voice: provider === "elevenlabs" ? voice : selectedVoice })]);
    });
    const call = claimed.rows[0];
    if (!call) {
      const { rows: [existing] } = await this.db.query("select * from voice_calls where app = $1 and guild = $2", [app, guild]);
      if (existing && existing.bot !== bot) {
        const other = await this.deps.directory.bot(existing.bot);
        throw new HostError(sharedAppBusy(other?.name ?? null, request.name, this.deps.publicUrl));
      }
      if (existing?.state === "live" && existing.channel === channel) return { channel, guild };
      throw new HostError("Leave the current call in this server before joining another channel");
    }
    let held: Held | undefined;
    try {
      const people = this.people(guild, channel, options.ignore);
      const worker = new CallWorker({ speak, bargeIn: options.bargeIn !== false, ...people }, {
        lost: reason => {
          if (!held || held.ending) return;
          log("voice_v2_lost", { bot, guild, reason });
          if (!held.active) {
            held.endedReason = reason;
            held.ready.reject(new HostError(reason));
          }
          else if (reason === "max_duration") void this.maxDuration(held).catch(error => this.failed("voice_v2_end_failed", call, error));
          else if (reason === "idle") void this.end(held, "idle").catch(error => this.failed("voice_v2_end_failed", call, error));
          else void this.end(held, "error").catch(error => this.failed("voice_v2_end_failed", call, error));
        },
        turn: turn => {
          if (!held) return;
          held.firstAudioMs.push(turn.ms);
          if (!call.session) return;
          const speechEndAt = new Date(turn.speechEndAt);
          const askedAt = new Date(turn.askedAt);
          const firstAudioAt = new Date(turn.firstAudioAt);
          const session = call.session;
          void this.db.query(
            `insert into voice_turns (id, bot, session, speech_end_at, asked_at, first_audio_at)
             values ($1, $2, $3, $4, $5, $6)
             on conflict (id) do nothing`,
            [turn.id, bot, session, speechEndAt, askedAt, firstAudioAt],
          ).then(() => {
            this.deps.analytics?.recordVoiceTurn({
              id: turn.id,
              bot,
              session,
              speech_end_at: speechEndAt,
              asked_at: askedAt,
              first_audio_at: firstAudioAt,
            });
          }).catch(error => log("voice_turn_write_failed", { bot, session, error: (error as Error).message }));
        },
        transcript: utterance => {
          if (!held || held.ending) return;
          held.transcripts = held.transcripts.then(async () => {
            await this.deps.camelRun.voiceTranscript(call.session, {
              speaker: utterance.user ?? "unknown", text: utterance.text.slice(0, 4_000),
              startedAt: utterance.startedAt, endedAt: utterance.at,
            });
          }).catch(error => log("voice_v2_transcript_failed", { bot, guild, session: call.session,
            status: error instanceof CamelRunError ? error.status : undefined }));
        },
        recording: value => {
          if (held?.recording) {
            held.recordingWork = this.storeRecording(held, value);
            void held.recordingWork.catch(error => this.failed("voice_v2_recording_failed", call, error));
          }
        },
        source: async url => {
          const download = await this.deps.outbound.fetchBytes(bot, url, { maxBytes: AUDIO_LIMITS.fileBytes });
          if (download.status < 200 || download.status >= 300) throw new HostError(`Audio URL answered ${download.status}`);
          return download.body;
        },
      });
      held = { call, link, worker, ready: deferred<void>(), credentials: { guildId: guild, channelId: channel, userId: link.botUserId },
        people: JSON.stringify(people), guildState: Promise.resolve(), updates: Promise.resolve(), sent: false, active: false, transcripts: Promise.resolve(), firstAudioMs: [] };
      void held.ready.promise.catch(() => {});
      this.calls.set(key, held);
      const body = {
        agent, subject: request.subject, bucket: request.bucket, context: { bot },
        metadata: { botId: bot, app, guild }, speakers: people.speakers, instructions: request.realtime?.instructions, language: options.language, voice: selectedVoice,
        maxMinutes: 30,
        ...(spendLimitUsd !== undefined ? { spendLimitUsd } : {}),
      };
      const created = provider === "elevenlabs"
        ? await this.deps.camelRun.createVoiceCall({ ...body, provider })
        : await this.deps.camelRun.createVoiceCall({ ...body, provider, interruptResponse: false, sdp: await worker.send<string>({ op: "offer" }) });
      call.session = created.id;
      await worker.send({ op: "identify", session: created.id, provider });
      const live = await this.db.query("update voice_calls set session = $3 where app = $1 and guild = $2 and v2 and node = $4", [app, guild, call.session, this.deps.node]);
      if (!live.rowCount || held.ending) throw new HostError("The voice call was cancelled");
      if (provider === "elevenlabs") {
        if (!created.connect || !("signedUrl" in created.connect) || typeof created.connect.signedUrl !== "string") {
          throw new HostError("camelRun did not return an ElevenLabs signed URL");
        }
        const baseLanguage = options.language?.split("-")[0].toLowerCase();
        const language = baseLanguage === "tl" ? "fil" : baseLanguage;
        await worker.send({ op: "connect_signed_url", signedUrl: created.connect.signedUrl, voiceId: selectedVoice, language });
      } else {
        if (!created.connect || !("sdpAnswer" in created.connect) || typeof created.connect.sdpAnswer !== "string") throw new HostError("camelRun did not return an OpenAI answer");
        await worker.send({ op: "answer", sdp: created.connect.sdpAnswer });
      }
      await link.rest.post(`/channels/${channel}/messages`, { body: { content: notice, allowed_mentions: { parse: [] } } });
      held.sent = link.command(GatewayOp.VOICE_STATE_UPDATE, { guild_id: guild, channel_id: channel, self_mute: !speak, self_deaf: false });
      if (!held.sent) throw new HostError("Discord's gateway is reconnecting; try again");
      const timer = setTimeout(() => held!.ready.reject(new HostError("Discord did not answer the voice join")), this.deps.joinTimeoutMs ?? 10_000);
      try { await held.ready.promise; }
      finally { clearTimeout(timer); }
      await worker.send({ op: "connect", credentials: held.credentials as VoiceCredentials });
      if (held.ending || held.endedReason) throw new HostError("The voice call was cancelled");
      await this.db.query("update voice_calls set state = 'live', voice_session = $2, updated_at = now() where session = $1", [call.session, held.credentials.sessionId]);
      if (held.ending || held.endedReason) throw new HostError("The voice call was cancelled");
      held.active = true;
      this.scheduleEmptyCheck(held);
      await this.updatePeople(held);
      return { channel, guild };
    } catch (error) {
      if (creditRefused(error)) {
        if (request.since !== undefined) await noteCreditRefusal(this.db, bot, request.since, error);
        limitHit("ai_budget", bot, null);
      }
      if (held) await this.end(held, held.endedReason === "max_duration" ? "max_duration" : "error").catch(failure => this.failed("voice_v2_end_failed", call, failure));
      else await this.db.query("delete from voice_calls where app = $1 and guild = $2 and node = $3 and v2 and session is null", [app, guild, this.deps.node]);
      if (call.session && held?.ending && !held.endedSession) await this.deps.camelRun.endVoiceCall(call.session, "error").catch(failure => this.failed("voice_v2_end_failed", call, failure));
      throw error instanceof HostError ? error : new HostError(`Could not start voice v2 (${safeError(error)}): ${(error as Error).message}`);
    }
  }

  private scheduleEmptyCheck(held: Held) {
    if (held.ending || !held.active) {
      clearTimeout(held.emptyTimer);
      held.emptyTimer = undefined;
      return;
    }
    const members = this.members.get(held.call.guild);
    if (!members) return;
    const hasHuman = [...members.entries()].some(([id, member]) => id !== held.link.botUserId && !member.bot && member.channel === held.call.channel);
    if (hasHuman) {
      clearTimeout(held.emptyTimer);
      held.emptyTimer = undefined;
      return;
    }
    if (held.emptyTimer) return;
    held.emptyTimer = setTimeout(() => {
      held.emptyTimer = undefined;
      if (held.ending || !held.active) return;
      log("voice_v2_empty", { bot: held.call.bot, guild: held.call.guild, channel: held.call.channel });
      void this.end(held, "empty").catch(error => this.failed("voice_v2_end_failed", held.call, error));
    }, EMPTY_CALL_MS);
    held.emptyTimer.unref();
  }

  private async recordIdleHold(bot: string, guild: string, channel: string, reason: string) {
    if (reason !== "empty" && reason !== "idle") return;
    await this.db.query(
      `insert into voice_idle_holds (bot, guild, channel, reason, at) values ($1, $2, $3, $4, now())
       on conflict (bot, guild) do update set channel = excluded.channel, reason = excluded.reason, at = now()`,
      [bot, guild, channel, reason],
    ).catch(error => log("voice_idle_hold_failed", { bot, guild, error: (error as Error).message }));
    await this.db.query(
      `insert into voice_auto_join_holds (bot, guild, until, reason) values ($1, $2, now() + $3 * interval '1 second', $4)
       on conflict (bot, guild) do update set until = excluded.until, reason = excluded.reason`,
      [bot, guild, AUTO_JOIN.holdMs / 1000, reason],
    ).catch(error => log("voice_hold_failed", { bot, guild, error: (error as Error).message }));
  }

  private failed(type: string, call: Call, error: unknown) {
    log(type, { bot: call.bot, guild: call.guild, session: call.session, error: safeError(error) });
  }

  private updatePeople(held: Held) {
    const { call } = held;
    const current = this.people(call.guild, call.channel, call.options.ignore);
    const serialized = JSON.stringify(current);
    if (held.ending || !held.active) return Promise.resolve();
    return held.updates = held.updates.catch(() => {}).then(async () => {
      if (serialized === held.people || held.ending) return;
      await held.worker.send({ op: "people", ...current });
      await this.deps.camelRun.updateVoiceCall(call.session, { speakers: current.speakers });
      held.people = serialized;
    });
  }

  dispatch(app: string, type: string, raw: unknown): boolean {
    if (type === "GUILD_CREATE") {
      const guild = raw as { id?: string; unavailable?: boolean; voice_states?: State[] };
      if (guild?.id && !guild.unavailable) {
        this.members.set(guild.id, new Map());
        for (const state of guild.voice_states ?? []) this.seen(guild.id, state);
      }
      return false;
    }
    if (type === "GUILD_DELETE") {
      const guild = (raw as { id?: string })?.id;
      if (guild) this.members.delete(guild);
    }
    if (type !== "VOICE_STATE_UPDATE" && type !== "VOICE_SERVER_UPDATE") return false;
    const data = raw as State & { endpoint?: string | null; token?: string };
    const guild = data?.guild_id;
    if (!guild) return false;
    const held = this.calls.get(keyOf(app, guild));
    if (!held) {
      if (type === "VOICE_STATE_UPDATE") this.seen(guild, data);
      return false;
    }
    const { call } = held;
    const work = async () => {
      const before = data.user_id ? this.members.get(guild)?.get(data.user_id) : undefined;
      if (type === "VOICE_STATE_UPDATE") this.seen(guild, data);
      if (held.ending || !held.sent) return;
      if (type === "VOICE_SERVER_UPDATE") {
        if (typeof data.token !== "string") return;
        held.credentials.endpoint = data.endpoint ?? null;
        held.credentials.token = data.token;
      } else if (data.user_id === held.link.botUserId) {
        if (data.channel_id !== call.channel) {
          if (held.active) await this.end(held, "kicked");
          else held.ready.reject(new HostError("Discord moved the bot out of the voice channel"));
          return;
        }
        if (data.session_id) held.credentials.sessionId = data.session_id;
      } else {
        if (held.recording && data.channel_id === call.channel && (!before || before.channel !== call.channel) && !data.member?.user?.bot
          && Date.now() - (held.recordingNoticeAt ?? 0) >= RECORDING.reminderMs) {
          held.recordingNoticeAt = Date.now();
          await held.link.rest.post(`/channels/${call.channel}/messages`, { body: {
            content: "This call is being recorded. Everyone's voice here is saved as audio. Leave the channel if you don't want to be recorded.",
            allowed_mentions: { parse: [] },
          } });
        }
        await this.updatePeople(held);
        this.scheduleEmptyCheck(held);
        return;
      }
      if (held.active) await held.worker.send({ op: "update", credentials: held.credentials as VoiceCredentials });
      else if (held.credentials.sessionId && held.credentials.endpoint && held.credentials.token) held.ready.resolve();
    };
    held.guildState = held.guildState.then(work).catch(error => this.failed("voice_v2_dispatch_failed", call, error));
    return true;
  }

  private async maxDuration(held: Held, ended = false) {
    if (held.ending) return held.ending;
    const { call } = held;
    const left = await this.end(held, "max_duration", ended);
    const options = { ...call.options, rejoined: true };
    if (!this.closing && !call.options.rejoined && this.joinCall
      && [...this.members.get(call.guild)?.entries() ?? []].some(([id, member]) => id !== held.link.botUserId && !member.bot && member.channel === call.channel)) {
      try {
        const { manifest } = await this.deps.released?.(call.bot) ?? {};
        await this.joinCall(call.bot, call.channel, {
          options, speak: call.speak, wakeWords: manifest?.wakeWords, records: manifest?.recordVoice === true,
        });
      } catch (error) { this.failed("voice_v2_rejoin_failed", call, error); }
    }
    return left;
  }

  private end(held: Held, reason: string, ended = false) {
    if (held.ending) return held.ending;
    held.ending = this.finish(held, reason, ended).catch(error => { held.ending = undefined; throw error; });
    return held.ending;
  }

  private async finish(held: Held, reason: string, ended: boolean) {
    const { call, link, worker } = held;
    clearTimeout(held.emptyTimer);
    held.emptyTimer = undefined;
    held.ready.reject(new HostError("The voice call ended"));
    const submitted = call.session;
    if (submitted && held.firstAudioMs.length) {
      if (this.recentFirstAudio.size >= 200) this.recentFirstAudio.delete(this.recentFirstAudio.keys().next().value!);
      this.recentFirstAudio.set(submitted, [...held.firstAudioMs]);
    }
    const endCall = !ended && submitted ? this.deps.camelRun.endVoiceCall(call.session, reason) : Promise.resolve();
    const closeWorker = (async () => {
      try {
        const recorded = await worker.send<Recorded | undefined>({ op: "close" }, 5_000);
        if (recorded && held.recording) await this.storeRecording(held, recorded, true);
        if (held.recordingWork) await held.recordingWork;
      } catch (error) {
        this.failed("voice_v2_worker_close_failed", call, error);
        if (held.recording) await this.db.query("update voice_recordings set state = 'failed', ended_at = now() where id = $1", [held.recording]);
      } finally { await worker.close(); }
    })();
    if (held.sent) {
      if (!link.command(GatewayOp.VOICE_STATE_UPDATE, { guild_id: call.guild, channel_id: null, self_mute: true, self_deaf: false })) {
        log("voice_v2_gateway_leave_failed", { bot: call.bot, guild: call.guild });
      }
      held.sent = false;
    }
    const [endedCall, closed] = await Promise.allSettled([endCall, closeWorker]);
    if (endedCall.status === "rejected") throw endedCall.reason;
    held.endedSession = submitted;
    const endCallReason = submitted && endedCall.value && typeof endedCall.value === "object" && endedCall.value.reason
      ? String(endedCall.value.reason)
      : undefined;
    const settledReason = resolveVoiceEndReason(resolveVoiceEndReason(reason, endCallReason), held.remoteReason);
    if (submitted && endedCall.value && typeof endedCall.value === "object") {
      const info = endedCall.value;
      const costUsd = typeof info.costUsd === "number" && Number.isFinite(info.costUsd) ? info.costUsd : 0;
      await this.settleVoiceSession({
        bot: call.bot, guild: call.guild, session: submitted,
        provider: typeof call.options.voice === "object" && call.options.voice.provider === "elevenlabs" ? "elevenlabs" : "openai",
        reason: settledReason, costUsd, startedAt: info.startedAt ?? call.created_at.getTime(), endedAt: info.endedAt ?? Date.now(),
        turns: info.turns ?? 0, audioSeconds: info.audioSeconds ?? 0,
      }).catch(error => this.failed("voice_v2_settle_failed", call, error));
    }
    if (settledReason === "empty" || settledReason === "idle") {
      await this.recordIdleHold(call.bot, call.guild, call.channel, settledReason);
    }
    if (closed.status === "rejected") throw closed.reason;
    await this.db.query("delete from voice_calls where app = $1 and guild = $2 and v2 and node = $3", [call.app, call.guild, this.deps.node]);
    this.calls.delete(keyOf(call.app, call.guild));
    return { left: true };
  }

  /** Atomically apply incremental mid-call voice spend (from `usage.recorded`) to bot_ai_spend + end_user_ledger. */
  private async recordVoiceTurnSpend(bot: string, session: string, turnUsd: number, eventId: string): Promise<void> {
    if (!(turnUsd > 0) || !Number.isFinite(turnUsd)) return;
    const applied = await transaction(this.db, async sql => {
      await sql.query(
        "insert into voice_session_spend (session, bot, counted_usd) values ($1, $2, 0) on conflict (session) do nothing",
        [session, bot],
      );
      const { rows: [row] } = await sql.query<{ counted_usd: string; total_usd: string | null }>(
        "select counted_usd, total_usd from voice_session_spend where session = $1 for update",
        [session],
      );
      if (!row || row.total_usd !== null) return false;
      await sql.query(
        "update voice_session_spend set counted_usd = counted_usd + $2::numeric, updated_at = now() where session = $1",
        [session, turnUsd],
      );
      await sql.query(
        `insert into bot_ai_spend (bot, day, usd) values ($1, (now() at time zone 'utc')::date, $2::numeric)
         on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd`,
        [bot, turnUsd],
      );
      return true;
    });
    if (!applied || !this.deps.credits) return;
    const credit = await botCredit(this.db, bot);
    await this.deps.credits.debit(credit.subject, credit.bucket, turnUsd, `voice_turn:${eventId}`, { call: "voice_realtime", session }).catch(error => {
      console.error(JSON.stringify({ type: "local_credit_debit_failed", bot, call: "voice_realtime", session, error: (error as Error).message }));
    });
    const refused = await this.deps.credits.refusal(credit.subject, credit.bucket).catch(() => undefined);
    if (refused) {
      await noteCreditRefusal(this.db, bot, Date.now(), creditError(refused)).catch(() => {});
      limitHit("ai_budget", bot, null);
      await this.deps.camelRun.endVoiceCall(session, "budget").catch(() => {});
    }
  }

  /**
   * Idempotently settle a voice session's total cost (from `endVoiceCall` or `voice.session.ended` webhook).
   * Safe even if `voice_calls` row was already deleted or called multiple times: only debits the unsettled delta
   * (`total_usd - counted_usd`), records `voice_sessions_ended` for `/ops/voice`, and marks budget exhaustion.
   */
  private async settleVoiceSession(input: {
    bot: string; guild?: string | null; session: string; provider: "openai" | "elevenlabs";
    reason: string; costUsd: number; startedAt?: number | null; endedAt?: number | null;
    turns?: number | null; audioSeconds?: number | null;
  }): Promise<void> {
    const costUsd = Number.isFinite(input.costUsd) && input.costUsd > 0 ? input.costUsd : 0;
    const delta = costUsd > 0 ? await transaction(this.db, async sql => {
      await sql.query(
        "insert into voice_session_spend (session, bot, counted_usd) values ($1, $2, 0) on conflict (session) do nothing",
        [input.session, input.bot],
      );
      const { rows: [row] } = await sql.query<{ counted_usd: string; total_usd: string | null }>(
        "select counted_usd, total_usd from voice_session_spend where session = $1 for update",
        [input.session],
      );
      const prevCounted = Number(row?.counted_usd ?? 0);
      const prevTotal = Number(row?.total_usd ?? 0);
      const nextTotal = Math.max(prevTotal, costUsd);
      const rest = Math.max(0, Math.round((nextTotal - prevCounted) * 1_000_000) / 1_000_000);
      const nextCounted = prevCounted + rest;
      await sql.query(
        "update voice_session_spend set counted_usd = $2::numeric, total_usd = $3::numeric, updated_at = now() where session = $1",
        [input.session, nextCounted, nextTotal],
      );
      if (rest > 0) {
        await sql.query(
          `insert into bot_ai_spend (bot, day, usd) values ($1, (now() at time zone 'utc')::date, $2::numeric)
           on conflict (bot, day) do update set usd = bot_ai_spend.usd + excluded.usd`,
          [input.bot, rest],
        );
      }
      return { rest, nextTotal };
    }) : { rest: 0, nextTotal: 0 };

    if (delta.rest > 0 && this.deps.credits) {
      const credit = await botCredit(this.db, input.bot);
      const key = `voice:${input.session}:${Math.round(delta.nextTotal * 1_000_000)}`;
      await this.deps.credits.debit(credit.subject, credit.bucket, delta.rest, key, { call: "voice_realtime", session: input.session }).catch(error => {
        console.error(JSON.stringify({ type: "local_credit_debit_failed", bot: input.bot, call: "voice_realtime", session: input.session, error: (error as Error).message }));
      });
    }

    if (input.guild) {
      await this.db.query(
        `insert into voice_sessions_ended (session, bot, guild, reason, started_at, ended_at, utterances, speech_seconds, cost_usd)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric)
         on conflict (session) do update set
           reason = case
             when voice_sessions_ended.reason <> 'error' and excluded.reason = 'error' then voice_sessions_ended.reason
             else excluded.reason
           end,
           started_at = coalesce(voice_sessions_ended.started_at, excluded.started_at),
           ended_at = greatest(voice_sessions_ended.ended_at, excluded.ended_at),
           utterances = greatest(voice_sessions_ended.utterances, excluded.utterances),
           speech_seconds = greatest(voice_sessions_ended.speech_seconds, excluded.speech_seconds),
           cost_usd = greatest(voice_sessions_ended.cost_usd, excluded.cost_usd)`,
        [
          input.session,
          input.bot,
          input.guild,
          input.reason,
          input.startedAt ? new Date(input.startedAt) : null,
          new Date(input.endedAt ?? Date.now()),
          Math.max(0, Math.round(Number(input.turns ?? 0))),
          Math.max(0, Number(input.audioSeconds ?? 0)),
          costUsd,
        ],
      ).catch(error => {
        console.error(JSON.stringify({ type: "voice_sessions_ended_write_failed", bot: input.bot, session: input.session, error: (error as Error).message }));
      });
    }

    if (input.reason === "budget") {
      const credit = await botCredit(this.db, input.bot).catch(() => null);
      if (credit) {
        await noteCreditRefusal(this.db, input.bot, Date.now(), creditError({ reason: "balance", endUser: credit.subject, bucket: credit.bucket, message: "Voice call reached its spend limit" })).catch(() => {});
      }
      limitHit("ai_budget", input.bot, null);
    }
  }

  async sweepRecordings() {
    const { rows } = await this.db.query<{ id: string }>("select id from voice_recordings where starts_with(id, 'v2r_') and expires_at < now()");
    for (const { id } of rows) {
      for await (const { key } of this.deps.objects.list(recordingPrefix(id))) await this.deps.objects.delete(key);
      await this.db.query("delete from voice_recordings where id = $1 and expires_at < now()", [id]);
    }
  }

  async close() {
    this.closing = true;
    await Promise.allSettled([...this.calls.values()].map(held => this.end(held, "error").catch(error => this.failed("voice_v2_end_failed", held.call, error))));
  }

  async command<T>(call: Call, command: Rpc["command"]): Promise<T> {
    const request = { session: call.session, app: call.app, guild: call.guild, command };
    if (call.node === this.deps.node) return await this.handle(request) as T;
    const { rows: [node] } = await this.db.query("select a.url from app_nodes a join nodes n using (node) where a.node = $1 and n.expires_at > now()", [call.node]);
    if (!node) {
      if (command.op === "leave") {
        if (!command.ended && call.session) await this.deps.camelRun.endVoiceCall(call.session, command.reason);
        await this.db.query("delete from voice_calls where session = $1 and v2", [call.session]);
        return { left: true } as T;
      }
      throw new HostError("The node holding this voice call is gone");
    }
    const response = await (this.deps.fetch ?? fetch)(new URL("/internal/voice-v2", node.url), {
      method: "POST", headers: { "content-type": "application/json", [INTERNAL_SECRET_HEADER]: this.deps.internalSecret },
      body: JSON.stringify(request, (_key, value) => value instanceof Uint8Array ? { voiceBytes: Buffer.from(value).toString("base64") } : value?.type === "Buffer" && Array.isArray(value.data) ? { voiceBytes: Buffer.from(value.data).toString("base64") } : value),
      signal: AbortSignal.timeout(30_000),
    });
    const result = await response.json().catch(() => ({})) as { result?: T; error?: string };
    if (!response.ok) throw new HostError(result.error ?? `Voice node answered ${response.status}`);
    return result.result as T;
  }

  async handle(request: Rpc) {
    const held = this.calls.get(keyOf(request.app, request.guild));
    const bestEffort = request.command.op === "attribution" || request.command.op === "metrics" || request.command.op === "note";
    if (!held || held.call.session !== request.session) {
      if (bestEffort) return null;
      if (request.command.op === "leave" && request.command.ended) return { left: false };
      throw new HostError("The node is no longer holding this voice call");
    }
    if (request.command.op === "leave") {
      if (request.command.ended && request.command.reason && request.command.reason !== "error") {
        held.remoteReason = request.command.reason;
      }
      if (request.command.reason === "max_duration" && typeof held.call.options.voice === "object" && held.call.options.voice.provider === "elevenlabs") {
        return this.maxDuration(held, request.command.ended);
      }
      return this.end(held, request.command.reason, request.command.ended);
    }
    if (held.ending) {
      if (bestEffort) return null;
      throw new HostError("The voice call is ending");
    }
    if (request.command.op === "startRecording") return this.startRecording(held, request.command.given);
    if (request.command.op === "recordStop") {
      if (held.recordingWork) return held.recordingWork;
      if (!held.recording) throw new HostError("The bot isn't recording that call");
      const work = held.worker.send<Recorded>({ op: "recordStop" }).then(recorded => this.storeRecording(held, recorded, false, false));
      held.recordingWork = work;
      try { return await work; }
      finally { if (held.recordingWork === work) held.recordingWork = undefined; }
    }
    return held.worker.send(request.command);
  }

  async hold(call: Call) {
    await this.db.query(`insert into voice_auto_join_holds (bot, guild, until, reason) values ($1, $2, now() + $3 * interval '1 second', 'left')
      on conflict (bot, guild) do update set until = excluded.until, reason = excluded.reason`, [call.bot, call.guild, AUTO_JOIN.holdMs / 1000]);
  }

  async channelOf(bot: string, guild: string, user: string): Promise<string | null> {
    if (!isSnowflake(guild)) throw new HostError("guild must be a server's id");
    if (!isSnowflake(user)) throw new HostError("user must be a member's id");
    if (!(await this.deps.directory.botGuilds(bot)).includes(guild)) throw new HostError(`server ${guild} isn't one of the bot's servers`);
    try { return (await (await this.deps.restOf(bot)).get<{ channel_id?: string }>(`/guilds/${guild}/voice-states/${user}`))?.channel_id ?? null; }
    catch (error) { if (error instanceof DiscordApiError && error.status === 404) return null; throw error; }
  }

  async list(bot: string) {
    const { rows } = await this.db.query<Call>("select * from voice_calls where bot = $1 and state = 'live' order by created_at", [bot]);
    return rows.map(call => ({ guild: call.guild, channel: call.channel, speaks: call.speak, since: new Date(call.created_at).getTime() }));
  }

  async webhook(event: Webhook): Promise<boolean> {
    const data = event.data;
    const session = typeof data?.session === "string" ? data.session
      : typeof data?.context?.voiceCall === "string" ? data.context.voiceCall : null;
    const elevenlabs = data?.provider === "elevenlabs";
    if ((!elevenlabs && data?.provider !== "openai") || !session || !session.startsWith("vc_")) return false;

    // Mid-call per-turn realtime billing (`usage.recorded`): debit immediately even while the call is live.
    if (event.type === "usage.recorded") {
      const botId = typeof data.metadata?.botId === "string" ? data.metadata.botId
        : typeof data.context?.bot === "string" ? data.context.bot : null;
      const costUsd = Number(data.cost?.usd ?? 0);
      if (botId && costUsd > 0) {
        await this.recordVoiceTurnSpend(botId, session, costUsd, event.id);
      }
      return true;
    }

    const { rows: [call] } = await this.db.query<Call>("select * from voice_calls where session = $1 and v2", [session]);

    // Always settle `voice.session.ended` even if `voice_calls` was already deleted by `finish()` on normal leave/kick.
    if (event.type === "voice.session.ended") {
      const botId = call?.bot ?? (typeof data.metadata?.botId === "string" ? data.metadata.botId : null);
      const guildId = call?.guild ?? (typeof data.metadata?.guild === "string" ? data.metadata.guild : null);
      if (!botId) return true;
      const metrics = call ? await this.command<{ firstAudioMs: number[] }>(call, { op: "metrics" }).catch(() => null) : null;
      const firstAudioMs = metrics?.firstAudioMs?.length ? metrics.firstAudioMs : (this.recentFirstAudio.get(session) ?? []);
      this.recentFirstAudio.delete(session);
      const syntheticCall = call ?? { session, bot: botId, guild: guildId ?? "", options: {} };
      const endedLine = callEndedLine(syntheticCall, elevenlabs ? "elevenlabs" : "openai", data, firstAudioMs);
      log("voice_v2_call_ended", endedLine);
      await this.settleVoiceSession({
        bot: botId,
        guild: guildId,
        session,
        provider: elevenlabs ? "elevenlabs" : "openai",
        reason: endedLine.reason,
        costUsd: endedLine.costUsd ?? 0,
        startedAt: typeof data.startedAt === "number" ? data.startedAt : null,
        endedAt: typeof data.endedAt === "number" ? data.endedAt : Date.now(),
        turns: endedLine.turns,
        audioSeconds: endedLine.audioSeconds,
      });
      if (call && (endedLine.reason === "empty" || endedLine.reason === "idle")) {
        await this.recordIdleHold(call.bot, call.guild, call.channel, endedLine.reason);
      }
      if (call) {
        await this.command(call, { op: "leave", reason: endedLine.reason, ended: true }).catch(() => undefined);
      }
      return true;
    }

    if (!call || data.metadata?.botId !== call.bot) return true;
    const voice = call.options.voice;
    if (elevenlabs !== (typeof voice === "object" && voice.provider === "elevenlabs")) return true;
    if (event.type === "voice.agent.replied") {
      if (elevenlabs && data.late === true && typeof data.reply === "string" && data.reply.trim()) {
        await this.command(call, { op: "note", text: "[The agent's late reply] " + data.reply }).catch(() => null);
      }
      log("voice_agent_replied", { bot: call.bot, session: call.session, outcome: data.outcome, ms: data.ms, late: data.late, replyChars: data.replyChars ?? data.reply?.length });
    } else if (event.type === "voice.utterance" && typeof data.text === "string" && data.text.trim()) {
      const released = await this.deps.released?.(call.bot);
      if (released?.handlers?.includes("speech") === false) return true;
      if (elevenlabs && data.reported !== "client") return true;
      const attribution = elevenlabs ? {
        user: isSnowflake(data.speakerId) ? data.speakerId : null,
        at: typeof data.endedAt === "number" ? data.endedAt : ((event.created ?? 0) * 1000 || Date.now()),
        startedAt: typeof data.startedAt === "number" ? data.startedAt : undefined,
      } : await this.command<Utterance | null>(call, { op: "attribution", text: data.text.trim(), seq: data.seq }).catch(() => null);
      const { user, roles } = attribution?.user ? await this.speaker(call, attribution.user) : { user: { id: "unknown", name: "Unknown speaker" }, roles: [] };
      if (call.options.only?.length && !call.options.only.includes(user.id) && !roles.some(role => call.options.only!.includes(role))) return true;
      await this.deps.accept(`voice:${event.id}`, [{
        kind: "speech", bot: call.bot, guild: call.guild, channel: call.channel, user,
        text: data.text, seconds: Number(data.seconds) || 0, language: call.options.language ?? null,
        at: attribution?.at ?? ((event.created ?? 0) * 1000 || Date.now()), ...(attribution ? { startedAt: attribution.startedAt } : {}),
        addressed: names(data.text, addressNames((await this.deps.directory.bot(call.bot))?.name ?? "", released?.manifest.wakeWords ?? [])),
      }]);
    }
    return true;
  }

  private async speaker(call: Call, user: string) {
    const rest = await this.deps.restOf(call.bot);
    const member = await rest.get<RawMember & { user?: RawUser }>(`/guilds/${call.guild}/members/${user}`).catch(() => null);
    return member?.user?.id === user
      ? { user: person(member.user, member, call.guild), roles: (member as { roles?: string[] }).roles ?? [] }
      : { user: { id: user, name: this.members.get(call.guild)?.get(user)?.name || "Unknown speaker" }, roles: [] };
  }

  async storeRecording(held: Held, recorded: Recorded, callEnded = false, notify = true): Promise<VoiceRecording> {
    const id = held.recording!;
    const view = await this.saveRecording(held.call, id, recorded, callEnded);
    held.recording = undefined;
    if (notify) await this.deps.accept(`voice:recording:${id}`, [{
      kind: "recording", bot: held.call.bot, guild: view.guild, channel: view.channel, user: null,
      at: Date.now(), recording: view,
    }]);
    return view;
  }

  async saveRecording(call: Call, id: string, recorded: Recorded, callEnded = false): Promise<VoiceRecording> {
    const { rows: [row] } = await this.db.query("select * from voice_recordings where id = $1 and bot = $2", [id, call.bot]);
    if (!row) throw new HostError("The recording row is gone");
    const view: VoiceRecording = {
      id, guild: call.guild, channel: call.channel, tracks: row.tracks, seconds: recorded.seconds,
      endedBy: callEnded ? "callEnded" : recorded.reason === "max_duration" ? "maxMinutes" : recorded.reason === "max_size" ? "maxSize" : "stopped",
      startedAt: new Date(row.started_at).getTime(), expiresAt: Date.now() + RECORDING.retentionDays * 86_400_000,
      files: recorded.files.map(file => ({ name: file.name, contentType: "audio/ogg", size: file.bytes, seconds: file.seconds, ...(file.speakerId ? { speaker: file.speakerId } : {}) })),
    };
    for (const file of recorded.files) await this.deps.objects.put(recordingPrefix(id) + file.name, Uint8Array.from(file.data));
    await this.deps.objects.put(recordingPrefix(id) + "manifest.json", Buffer.from(JSON.stringify(view)));
    await transaction(this.db, async sql => {
      await sql.query("update voice_recordings set state = 'ready', ended_by = $2, ended_at = now(), expires_at = $3 where id = $1", [id, view.endedBy, new Date(view.expiresAt)]);
      await sql.query("update voice_calls set recording = null where session = $1 and recording = $2", [call.session, id]);
    });
    return view;
  }

  private async startRecording(held: Held, given: unknown) {
    const { call, link, worker } = held;
    const { tracks, maxMinutes } = recordOptions(given);
    if (held.recording) throw new HostError("The bot is recording that call already");
    const id = `v2r_${randomUUID()}`;
    held.recording = id;
    held.recordingWork = undefined;
    try {
      const name = (await this.deps.directory.bot(call.bot))?.name ?? "This bot";
      await link.rest.post(`/channels/${call.channel}/messages`, { body: { content: recordingNotice(name, maxMinutes), allowed_mentions: { parse: [] } } });
      if (held.ending) throw new HostError("The voice call is ending");
      const startedAt = Date.now();
      await transaction(this.db, async sql => {
        await sql.query("insert into voice_recordings (id, bot, guild, channel, session, tracks, max_minutes, started_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
          [id, call.bot, call.guild, call.channel, call.session, tracks, maxMinutes, new Date(startedAt)]);
        await sql.query("update voice_calls set recording = $2 where session = $1", [call.session, id]);
      });
      await worker.send({ op: "recordStart", startedAt, tracks, maxMinutes, maxBytes: RECORDING.maxBytes });
      return { id, guild: call.guild, channel: call.channel, tracks, maxMinutes };
    } catch (error) {
      held.recording = undefined;
      await transaction(this.db, async sql => {
        await sql.query("update voice_calls set recording = null where session = $1 and recording = $2", [call.session, id]);
        await sql.query("delete from voice_recordings where id = $1", [id]);
      });
      throw error;
    }
  }
}
