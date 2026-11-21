/**
 * A minimal Discord gateway client: identify, heartbeats (with zombie detection), resume, invalid sessions, reconnect
 * requests and sharding, over Node's built-in WebSocket, JSON encoding and no compression.
 *
 * Why not @discordjs/ws: it brings a dependency tree (and its own worker/sharding strategy, compression and
 * @discordjs/rest) for what is ~250 lines here, and its retry and identify-throttling behaviors would be another thing
 * to fake in tests. We need one receive-only connection per shard, MESSAGE_CREATE and GUILD_CREATE/DELETE; we send
 * heartbeats, identify and resume, presence changes, and a voice state update when a bot joins or leaves a voice channel
 * (src/app/voice.ts), so the 120-events-a-minute send limit never comes near.
 */

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import type { BotEvent, Snowflake } from "../types.ts";
import { API_VERSION, Permissions, isSnowflake, type RawMessage } from "./api.ts";
import type { BotDirectory } from "./directory.ts";
import { guildDetails, type GuildDetails } from "./guilds.ts";
import {
  MEMBER_TYPES, REACTION_TYPES, routeMember, routeMessageChange, routeReaction, type RawMemberEvent, type RawMessageDelete, type RawMessageUpdate, type RawReaction,
} from "./guild-events.ts";
import { BUILDER, dmEvent, routeDm, routeMessage, type BotMessageOptions, type BuilderVia } from "./messages.ts";
import type { DmAsks } from "./dm-asks.ts";
import type { DmChat } from "./dm-chat.ts";
import type { DmCounter } from "./dm-counts.ts";
import { VoiceStates, routeAudit, routeBoost, routeVoice, type RawAuditLogEntry } from "./server-events.ts";
import type { ThreadMap } from "./threads.ts";
import { channelVisibility, type ChannelVisibility } from "./visibility.ts";
import type { DiscordRest } from "./rest.ts";
import type { GatewaySession, GatewaySessionStore } from "./gateway-state.ts";

export const GatewayOp = { DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, PRESENCE_UPDATE: 3, VOICE_STATE_UPDATE: 4, RESUME: 6, RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, HEARTBEAT_ACK: 11 } as const;

/** Close codes after which reconnecting can't help (bad token, sharding or intents): stop and report. */
export const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
/** Close codes after which the session can't be resumed: identify again. */
const NEW_SESSION_CLOSE_CODES = new Set([4007, 4009]);
/** Our own closes for a reconnect; 1000/1001 would end the session on Discord's side. */
const RECONNECT_CLOSE = 4000;

interface Payload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

/** Spaces identifies: one per `intervalMs` per rate-limit key (`shard % max_concurrency`). */
export class IdentifyQueue {
  readonly #next = new Map<number, number>();
  readonly #maxConcurrency: number;
  readonly #intervalMs: number;
  constructor(maxConcurrency = 1, intervalMs = 5000) {
    this.#maxConcurrency = maxConcurrency;
    this.#intervalMs = intervalMs;
  }
  async wait(shard: number): Promise<void> {
    const key = shard % this.#maxConcurrency;
    const now = Date.now();
    const at = Math.max(now, this.#next.get(key) ?? 0);
    this.#next.set(key, at + this.#intervalMs);
    if (at > now) await sleep(at - now);
  }
}

export const PRESENCE_STATUSES = ["online", "idle", "dnd", "invisible"] as const;
export type PresenceStatus = (typeof PRESENCE_STATUSES)[number];
/** Activity kinds, with Discord's number for each. `custom` is a custom status: the text alone, no verb. */
export const ACTIVITY_TYPES = { playing: 0, streaming: 1, listening: 2, watching: 3, custom: 4, competing: 5 } as const;
export type ActivityType = keyof typeof ACTIVITY_TYPES;

/**
 * What the bot shows on Discord: its status (online unless said), and `activity` as a custom status, or as `type` says
 * ("Playing <activity>"). `url`: a streaming activity's link (Discord shows the stream only for twitch.tv and youtube.com).
 */
export interface Presence {
  activity: string | null;
  status?: PresenceStatus;
  type?: ActivityType;
  url?: string | null;
}

/** The presence as the gateway takes it (IDENTIFY's `presence`, and PRESENCE_UPDATE). */
export function presencePayload(presence: Presence) {
  const type = presence.type ?? "custom";
  const activity = !presence.activity ? null
    : type === "custom" ? { name: "Custom Status", type: ACTIVITY_TYPES.custom, state: presence.activity }
    : { name: presence.activity, type: ACTIVITY_TYPES[type], ...(type === "streaming" && presence.url ? { url: presence.url } : {}) };
  return { since: null, status: presence.status ?? "online", afk: false, activities: activity ? [activity] : [] };
}

export interface ShardOptions {
  id: number;
  total: number;
  token: string;
  intents: number;
  url: string;
  identify: IdentifyQueue;
  /** First reconnect delay; doubles per failed attempt up to 30 s. */
  reconnectBaseMs?: number;
  /**
   * How long a connection may go without HELLO after connecting, or without READY/RESUMED after identifying or
   * resuming, before it is dropped and retried (default 10 s).
   */
  handshakeTimeoutMs?: number;
  /** A session handed off by another process (gateway-state.ts): the first connection resumes it. */
  resume?: GatewaySession | null;
  /** Sent with IDENTIFY; Discord's default (online, no activity) without it. */
  presence?: Presence;
  /**
   * Asked before each IDENTIFY (not RESUME): false stops the shard for good, with `exhausted`, instead of identifying.
   * Discord resets a token that identifies 1000 times in a day, so a connection that keeps failing must stop first.
   */
  mayIdentify?: () => boolean;
}

/**
 * One gateway connection. Events: `dispatch` (type, data), `ready`, `resumed`, `reconnecting` (resume?), `fatal`
 * (close code), `closed` (code), `stalled` (a handshake step timed out; a reconnect follows), `identifying`, `exhausted`
 * (`mayIdentify` said no: stopped).
 */
export class Shard extends EventEmitter {
  readonly id: number;
  readonly total: number;
  readonly #options: ShardOptions;
  #ws: WebSocket | null = null;
  #seq: number | null = null;
  #sessionId: string | null = null;
  #resumeUrl: string | null = null;
  #heartbeat: NodeJS.Timeout | null = null;
  #acked = true;
  #stopped = false;
  #attempts = 0;
  #presence: Presence | undefined;
  /** A presence set while the session was down, still to send. */
  #presenceUnsent = false;
  #handshake: NodeJS.Timeout | null = null;
  /** Between READY or RESUMED and the connection's end: events are flowing. */
  #live = false;

  constructor(options: ShardOptions) {
    super();
    this.id = options.id;
    this.total = options.total;
    this.#options = options;
    this.#presence = options.presence;
    if (options.resume) {
      this.#sessionId = options.resume.sessionId;
      this.#seq = options.resume.seq;
      this.#resumeUrl = options.resume.resumeUrl;
    }
  }

  /**
   * Change what the bot shows: now when the session is up, and on every later IDENTIFY. While it is down (between
   * connections, or not yet READY or RESUMED on a new one) the change is sent once it is up: a RESUME carries no presence.
   */
  setPresence(presence: Presence): void {
    this.#presence = presence;
    if (this.#live) this.#send({ op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(presence) });
    else this.#presenceUnsent = true;
  }

  /** Send a command (a voice state update) on the session; false, and nothing sent, while it isn't up. */
  command(op: number, d: unknown): boolean {
    if (!this.#live || this.#ws?.readyState !== WebSocket.OPEN) return false;
    this.#send({ op, d });
    return true;
  }

  get sessionId() {
    return this.#sessionId;
  }
  /** Whether the session is up (READY or RESUMED on the current connection). */
  get live() {
    return this.#live;
  }
  get seq() {
    return this.#seq;
  }

  connect(): void {
    this.#stopped = false;
    this.#live = false;
    const resuming = this.#canResume();
    const base = (resuming && this.#resumeUrl) || this.#options.url;
    const url = new URL(base);
    url.searchParams.set("v", String(API_VERSION));
    url.searchParams.set("encoding", "json");
    const ws = new WebSocket(url);
    this.#ws = ws;
    this.#armHandshake(ws);
    ws.addEventListener("message", (e) => {
      if (this.#ws !== ws) return;
      let payload: Payload;
      try {
        payload = JSON.parse(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString("utf8"));
      } catch {
        return;
      }
      this.#onPayload(payload);
    });
    ws.addEventListener("close", (e) => {
      if (this.#ws === ws) this.#onClose(e.code);
    });
    ws.addEventListener("error", () => {
      // A close event follows.
    });
  }

  /**
   * Close for good but keep the session resumable (a 4000 close, not 1000), and return it for another process to resume:
   * Discord replays what it sends in between. Payloads after this are ignored, so `seq` is the last one handled.
   * Null when there is no session yet.
   */
  handoff(): GatewaySession | null {
    const session = this.#canResume() && this.#resumeUrl ? { sessionId: this.#sessionId!, seq: this.#seq!, resumeUrl: this.#resumeUrl } : null;
    this.#stopped = true;
    this.#live = false;
    this.#stopHeartbeat();
    this.#clearHandshake();
    const ws = this.#ws;
    this.#ws = null;
    try {
      ws?.close(RECONNECT_CLOSE);
    } catch {}
    return session;
  }

  /** Close for good (ends the session). */
  stop(): void {
    this.#stopped = true;
    this.#live = false;
    this.#stopHeartbeat();
    this.#clearHandshake();
    const ws = this.#ws;
    this.#ws = null;
    try {
      ws?.close(1000);
    } catch {}
  }

  #canResume(): boolean {
    return this.#sessionId !== null && this.#seq !== null;
  }

  #send(payload: Payload): void {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(payload));
  }

  #onPayload(payload: Payload): void {
    if (typeof payload.s === "number") this.#seq = payload.s;
    switch (payload.op) {
      case GatewayOp.HELLO: {
        this.#clearHandshake();
        const interval = (payload.d as { heartbeat_interval: number }).heartbeat_interval;
        this.#startHeartbeat(interval);
        void this.#authenticate();
        return;
      }
      case GatewayOp.HEARTBEAT:
        this.#send({ op: GatewayOp.HEARTBEAT, d: this.#seq });
        return;
      case GatewayOp.HEARTBEAT_ACK:
        this.#acked = true;
        return;
      case GatewayOp.RECONNECT:
        this.#reconnect(true);
        return;
      case GatewayOp.INVALID_SESSION:
        if (payload.d !== true) {
          this.#sessionId = null;
          this.#seq = null;
        }
        // Discord asks for a 1-5 s wait before identifying again.
        this.#reconnect(payload.d === true, payload.d === true ? 0 : 1000 + Math.random() * 4000);
        return;
      case GatewayOp.DISPATCH: {
        this.#attempts = 0;
        if (payload.t === "READY" || payload.t === "RESUMED") {
          this.#clearHandshake();
          this.#live = true;
          // A RESUME carries no presence: the session shows what was last sent on it, by this process or by the one
          // that handed it over (which may not have sent a change made meanwhile), so a resumed one is sent it again.
          if (this.#presence && (this.#presenceUnsent || payload.t === "RESUMED")) this.#send({ op: GatewayOp.PRESENCE_UPDATE, d: presencePayload(this.#presence) });
          this.#presenceUnsent = false;
        }
        if (payload.t === "READY") {
          const d = payload.d as { session_id: string; resume_gateway_url: string };
          this.#sessionId = d.session_id;
          this.#resumeUrl = d.resume_gateway_url;
          this.emit("ready", payload.d);
        } else if (payload.t === "RESUMED") this.emit("resumed");
        // Its session and sequence number name it: the same on a resume's replay, never again after.
        if (payload.t) this.emit("dispatch", payload.t, payload.d, { session: this.#sessionId, seq: payload.s ?? null } satisfies DispatchMeta);
        return;
      }
    }
  }

  async #authenticate(): Promise<void> {
    const ws = this.#ws;
    if (this.#canResume()) {
      this.#armHandshake(ws);
      this.#send({ op: GatewayOp.RESUME, d: { token: this.#options.token, session_id: this.#sessionId, seq: this.#seq } });
      return;
    }
    await this.#options.identify.wait(this.id);
    if (this.#ws !== ws) return;
    if (this.#options.mayIdentify && !this.#options.mayIdentify()) {
      this.stop();
      this.emit("exhausted");
      return;
    }
    this.emit("identifying");
    this.#armHandshake(ws);
    // The IDENTIFY carries the presence as it is now.
    this.#presenceUnsent = false;
    this.#send({
      op: GatewayOp.IDENTIFY,
      d: {
        token: this.#options.token,
        intents: this.#options.intents,
        properties: { os: process.platform, browser: "camel-bots", device: "camel-bots" },
        shard: [this.id, this.#options.total],
        ...(this.#presence ? { presence: presencePayload(this.#presence) } : {}),
      },
    });
  }

  #startHeartbeat(interval: number): void {
    this.#stopHeartbeat();
    this.#acked = true;
    const beat = () => {
      if (!this.#acked) {
        // No ack since the last beat: the connection is a zombie.
        this.#reconnect(true);
        return;
      }
      this.#acked = false;
      this.#send({ op: GatewayOp.HEARTBEAT, d: this.#seq });
    };
    // The first beat is jittered, as Discord asks, so shards don't beat in lockstep.
    this.#heartbeat = setTimeout(() => {
      beat();
      this.#heartbeat = setInterval(beat, interval);
    }, interval * Math.random());
  }

  /**
   * Drop `ws` and retry unless the next handshake step (HELLO, then READY or RESUMED) comes in time. Without this a
   * connection that never completes its handshake, and so never starts heartbeating, would leave the shard
   * disconnected for good with nothing to notice (seen in production: no socket, no retries, no events).
   */
  #armHandshake(ws: WebSocket | null): void {
    if (!ws) return;
    this.#clearHandshake();
    this.#handshake = setTimeout(() => {
      this.#handshake = null;
      if (this.#ws !== ws || this.#stopped) return;
      this.emit("stalled");
      this.#reconnect(this.#canResume());
    }, this.#options.handshakeTimeoutMs ?? 10_000);
  }

  #clearHandshake(): void {
    if (this.#handshake) clearTimeout(this.#handshake);
    this.#handshake = null;
  }

  #stopHeartbeat(): void {
    if (this.#heartbeat) {
      clearTimeout(this.#heartbeat);
      clearInterval(this.#heartbeat);
    }
    this.#heartbeat = null;
  }

  /** Drop the current socket without waiting for its close handshake (a zombie may never finish it) and reconnect. */
  #reconnect(resume: boolean, delayMs?: number): void {
    this.#live = false;
    const ws = this.#ws;
    this.#ws = null;
    this.#stopHeartbeat();
    this.#clearHandshake();
    try {
      ws?.close(RECONNECT_CLOSE);
    } catch {}
    if (!resume) {
      this.#sessionId = null;
      this.#seq = null;
    }
    this.#schedule(delayMs);
  }

  #onClose(code: number): void {
    this.#live = false;
    this.#ws = null;
    this.#stopHeartbeat();
    this.#clearHandshake();
    this.emit("closed", code);
    if (this.#stopped) return;
    if (FATAL_CLOSE_CODES.has(code)) {
      this.#stopped = true;
      this.emit("fatal", code);
      return;
    }
    if (NEW_SESSION_CLOSE_CODES.has(code)) {
      this.#sessionId = null;
      this.#seq = null;
    }
    this.#schedule();
  }

  #schedule(delayMs?: number): void {
    if (this.#stopped) return;
    const base = this.#options.reconnectBaseMs ?? 1000;
    const delay = delayMs ?? (this.#attempts === 0 ? 0 : Math.min(30_000, base * 2 ** (this.#attempts - 1)));
    this.#attempts++;
    this.emit("reconnecting", this.#canResume());
    setTimeout(() => {
      if (!this.#stopped && !this.#ws) this.connect();
    }, delay);
  }
}

export interface GatewayOptions {
  token: string;
  intents: number;
  /** For GET /gateway/bot (the URL, recommended shard count and identify concurrency). */
  rest: DiscordRest;
  /** Total shards; defaults to Discord's recommendation. */
  totalShards?: number;
  /** The shards this process runs (for splitting shards over nodes); defaults to all. */
  shardIds?: number[];
  identifyIntervalMs?: number;
  reconnectBaseMs?: number;
  handshakeTimeoutMs?: number;
  presence?: Presence;
  /** Where shards hand their sessions off on drain and take them on start (both need `sessionKey`). */
  sessions?: GatewaySessionStore;
  /** Names this connection's sessions in `sessions` ("shared" for the camel app). */
  sessionKey?: string;
  /** A handed-off session older than this is not resumed (default 2 minutes); the shard identifies. */
  sessionMaxAgeMs?: number;
  /**
   * Start no shard while Discord allows fewer identifies than this until its daily reset (default: one per shard):
   * `start` throws `SessionLimitError` instead. Discord resets the token of an app that runs out.
   */
  minSessionsRemaining?: number;
  /** Asked before each shard's IDENTIFY (ShardOptions.mayIdentify), with the shard's id. */
  mayIdentify?: (shard: number) => boolean;
}

/** What GET /gateway/bot says of the app's identifies: how many it may still make, of how many, until `resetAt`. */
export interface SessionLimit {
  remaining: number;
  total: number;
  resetAt: number;
  maxConcurrency: number;
}

/** Too few identifies left today (GatewayOptions.minSessionsRemaining) to start. */
export class SessionLimitError extends Error {
  readonly limit: SessionLimit;
  constructor(limit: SessionLimit) {
    super(`Discord allows ${limit.remaining} more gateway sessions until ${new Date(limit.resetAt).toISOString()}`);
    this.name = "SessionLimitError";
    this.limit = limit;
  }
}

/** All of this process's shards. Re-emits shard events with the shard id appended; `sessions` (SessionLimit) at start. */
export class Gateway extends EventEmitter {
  readonly shards: Shard[] = [];
  readonly #options: GatewayOptions;

  constructor(options: GatewayOptions) {
    super();
    this.#options = options;
  }

  async start(): Promise<void> {
    const info = await this.#options.rest.get<{ url: string; shards: number; session_start_limit: { total: number; remaining: number; reset_after: number; max_concurrency: number } }>("/gateway/bot", { essential: true });
    const total = this.#options.totalShards ?? info.shards;
    const ids = this.#options.shardIds ?? [...Array(total).keys()];
    const { session_start_limit: given } = info;
    const limit: SessionLimit = { remaining: given.remaining, total: given.total, resetAt: Date.now() + given.reset_after, maxConcurrency: given.max_concurrency };
    this.emit("sessions", limit);
    if (limit.remaining < Math.max(ids.length, this.#options.minSessionsRemaining ?? 0)) throw new SessionLimitError(limit);
    const identify = new IdentifyQueue(info.session_start_limit.max_concurrency || 1, this.#options.identifyIntervalMs ?? 5000);
    for (const id of ids) {
      if (id < 0 || id >= total) throw new Error(`shard ${id} is outside 0..${total - 1}`);
      const { sessions, sessionKey } = this.#options;
      const resume = sessions && sessionKey ? await sessions.take(sessionKey, id, total, this.#options.sessionMaxAgeMs ?? 120_000) : null;
      if (resume) this.emit("resuming", id);
      const shard = new Shard({ resume, id, total, token: this.#options.token, intents: this.#options.intents, url: info.url, identify, reconnectBaseMs: this.#options.reconnectBaseMs, handshakeTimeoutMs: this.#options.handshakeTimeoutMs, ...(this.#options.presence ? { presence: this.#options.presence } : {}), ...(this.#options.mayIdentify ? { mayIdentify: () => this.#options.mayIdentify!(id) } : {}) });
      // A dispatch is (type, data, shard, meta); the others end with the shard.
      shard.on("dispatch", (type: string, data: unknown, meta: DispatchMeta) => this.emit("dispatch", type, data, id, meta));
      for (const event of ["ready", "resumed", "reconnecting", "fatal", "closed", "stalled", "identifying", "exhausted"]) {
        shard.on(event, (...args: unknown[]) => this.emit(event, ...args, id));
      }
      this.shards.push(shard);
      shard.connect();
    }
  }

  stop(): void {
    for (const shard of this.shards) shard.stop();
  }

  /** Close every shard resumably and save its session for the next process to start it (see Shard.handoff). */
  async handoff(): Promise<void> {
    const { sessions, sessionKey } = this.#options;
    await Promise.all(this.shards.map(async (shard) => {
      const session = shard.handoff();
      if (session && sessions && sessionKey) await sessions.save(sessionKey, shard.id, shard.total, session);
    }));
  }

  setPresence(presence: Presence): void {
    for (const shard of this.shards) shard.setPresence(presence);
  }

  /** The shard of this process that receives `guild`'s events, or null when another process runs it. */
  shardFor(guild: Snowflake): Shard | null {
    return this.shards.find((shard) => shard.id === shardOf(guild, shard.total)) ?? null;
  }

  /** Whether every shard's session is up (false before `start` made them). */
  get live(): boolean {
    return this.shards.length > 0 && this.shards.every((shard) => shard.live);
  }
}

/** Whether a role's permissions (Discord's decimal string) let a member change its own name, or make webhooks (personas.ts). */
function letsChangeName(permissions: unknown): boolean {
  if (typeof permissions !== "string" || !/^\d+$/.test(permissions)) return false;
  return (BigInt(permissions) & (Permissions.CHANGE_NICKNAME | Permissions.MANAGE_WEBHOOKS | Permissions.ADMINISTRATOR)) !== 0n;
}

/** What names a dispatch: its shard session's id and its sequence number (gateway events have no id of their own). */
export interface DispatchMeta { session: string | null; seq: number | null }

/** Which shard receives a guild's events. */
export function shardOf(guild: Snowflake, total: number): number {
  return Number((BigInt(guild) >> 22n) % BigInt(total));
}

/**
 * An inbox key for a gateway event without an id of its own (a reaction, a member joining): its type, session and
 * sequence number, the same when a resumed session replays it. Without them (never, from Discord), a key of its own.
 */
export const dispatchKey = (type: string, meta?: DispatchMeta) =>
  meta?.session && meta.seq !== null ? `${type}:${meta.session}:${meta.seq}` : `${type}:${randomUUID()}`;

/**
 * The edge's dispatch handler: messages become `MessageEvent`s for their bots, reactions, members joining and leaving,
 * and messages edited and deleted `ReactionEvent`s, `MemberEvent`s and `MessageEditedEvent`s/`MessageDeletedEvent`s
 * (guild-events.ts), and voice changes, boosts and audit log entries `VoiceEvent`s, `BoostEvent`s and `AuditEvent`s
 * (server-events.ts); GUILD_CREATE and GUILD_DELETE track installs (a
 * GUILD_DELETE with `unavailable` is an outage, not a removal), and GUILD_CREATE and GUILD_UPDATE keep the server's
 * details for the team (guilds.ts); channel and thread events feed `threads`, and which channels the app can't view
 * (visibility.ts). A role update that could let the app change its name or make webhooks there (Change Nickname,
 * Manage Webhooks or Administrator), the app's own member update and GUILD_CREATE tell the directory its roles may have
 * changed (`rolesChanged`: a name or a persona's webhook Discord refused is tried again). Purchases (ENTITLEMENT_* and
 * SUBSCRIPTION_*) go to `purchases`.
 */
/** How recent a GUILD_CREATE's `joined_at` is when the app has just joined the server (`gatewayHandler`'s `joined`). */
export const JOINED_MS = 10 * 60_000;

export function gatewayHandler(options: {
  directory: BotDirectory;
  dispatch(event: BotEvent): void | Promise<void>;
  /** Thread parents, fed from these dispatches; share it with the hosts so they see threads as bound too. */
  threads?: ThreadMap;
  /**
   * The app's bot user id when no READY gave it: a session resumed from another process gets RESUMED instead
   * (GET /users/@me).
   */
  self?: () => Promise<Snowflake>;
  /**
   * Claims `MESSAGE_CREATE:<message id>` for a person's DM before it goes anywhere (held, a bot, camel-builder), and
   * for other messages when there is no inbox; a message already claimed is skipped (gateway-state.ts).
   */
  claim?: (key: string) => Promise<boolean>;
  /**
   * Takes a message's bot events under `MESSAGE_CREATE:<message id>` instead of `dispatch` and `claim`: written durably,
   * run at least once and once into each bot, a key seen before skipped (src/app/inbox.ts).
   */
  inbox?(key: string, events: BotEvent[]): Promise<unknown>;
  /**
   * A DM for camel-builder (messages.ts `dmRoute`), claimed as a bot's message is, with how it came (`BuilderVia`);
   * without it such DMs go nowhere.
   */
  builder?: (message: RawMessage, via: BuilderVia) => void | Promise<void>;
  /** How bots' messages reach bots that hear them (hear-bots.ts): the node's breaker. */
  bots?: BotMessageOptions;
  /** Where people's DMs are counted (dm-counts.ts): to camel-builder, or to a bot and how, once each. */
  dms?: DmCounter;
  /**
   * People's DMs with the app (dm-chat.ts): the note for a reply that isn't sent, and the switch to camel-builder when
   * the bot they talk to no longer chats in DMs.
   */
  dmChat?: Pick<DmChat, "refused" | "switchTo">;
  /**
   * camelBot's "Who's this for?" (dm-asks.ts): a typed DM it holds to ask, or sends to camel-builder after a bot that
   * can't read DMs messaged them, is taken there and goes no further here; DM edits and deletes change what it holds.
   */
  asks?: Pick<DmAsks, "typed" | "changed">;
  /**
   * Discord's purchase events (ENTITLEMENT_CREATE/UPDATE/DELETE, SUBSCRIPTION_CREATE/UPDATE/DELETE), which come on shard
   * 0 only: paid credits' (src/app/purchases.ts `receive`, which writes each down for the node holding the purchases
   * lease). Without it (CREDIT_SKUS unset) they are dropped.
   */
  purchases?: (type: string, data: unknown) => Promise<unknown>;
  /**
   * The app just joined a server (a GUILD_CREATE whose `joined_at` is under `JOINED_MS` old, not a new session's):
   * its bots bound there before it was in get their commands now. Each one's release or binding tried, and Discord
   * refused them (Missing Access) while the app wasn't there, and nothing else would try again.
   */
  joined?: (guild: Snowflake) => void | Promise<void>;
  onError?: (error: unknown) => void;
}) {
  let appUserId: Snowflake | null = null;
  let looking: Promise<Snowflake> | null = null;
  // Who is in which voice channel, as this gateway has seen it (server-events.ts).
  const voice = new VoiceStates();
  const onError = options.onError ?? ((error) => console.error("discord gateway:", error));
  const rolesChanged = (guild: Snowflake, change: Parameters<NonNullable<BotDirectory["rolesChanged"]>>[1]) =>
    Promise.resolve(options.directory.rolesChanged?.(guild, change)).catch(onError);
  /**
   * Bot events from a dispatch: into the inbox under `key`, or claimed and dispatched. Whether they were taken: false
   * for none, or a key seen before (another session's copy).
   */
  const deliver = async (key: string, events: BotEvent[]): Promise<boolean> => {
    // Only what some bot takes is written or claimed, so other traffic costs no write.
    if (!events.length) return false;
    if (!options.inbox && options.claim && !(await options.claim(key))) return false;
    return send(key, events);
  };
  /** Bot events into the inbox under `key` (false: a key seen before), or dispatched: whatever claimed them, claimed. */
  const send = async (key: string, events: BotEvent[]): Promise<boolean> => {
    if (options.inbox) return (await options.inbox(key, events)) !== false;
    for (const event of events) await Promise.resolve(options.dispatch(event)).catch(onError);
    return true;
  };
  /** Channels bound bots can't view, as the shared gateway sends them (visibility.ts). */
  const seen = async (visibility: ChannelVisibility | null) => {
    if (visibility) await options.directory.channelVisibility?.(null, visibility);
  };
  const me = async (): Promise<Snowflake | null> => {
    if (!appUserId && options.self) {
      looking ??= options.self().finally(() => (looking = null));
      appUserId = await looking;
    }
    return appUserId;
  };
  /**
   * A server the app is in, with its details for the team. It gets only what `guildDetails` copied, so a big server's
   * GUILD_CREATE (its channels, roles, members) isn't held while the row is written. A failed write fails nothing else.
   */
  const installed = async (guild: Snowflake, name: string, details: GuildDetails) => {
    try {
      await options.directory.guildInstalled(guild, name, details);
    } catch (error) {
      onError(error);
    }
  };
  /**
   * A person's DM, where `dmRoute` says, once (a bot's event under its message's key; else claimed under it): to a bot,
   * to camel-builder, or, a reply to a bot that doesn't chat in DMs, nowhere but camelBot's note saying so. When the
   * bot they talk to no longer chats in DMs, they're switched to camel-builder first. Counted (dm-counts.ts), and when
   * they last wrote kept, before it goes on. What they type may be held first, while camelBot asks who it's for
   * (`asks`). Claimed first, wherever it goes, so another session's copy goes nowhere: never held on one node and sent
   * on by another.
   */
  const personDm = async (message: RawMessage) => {
    const key = `MESSAGE_CREATE:${message.id}`;
    const { route: dm, talk } = await routeDm(options.directory, message);
    if (options.claim && !(await options.claim(key))) return;
    // Should that fail before it took the DM, the DM goes where dmRoute says.
    if (options.asks && (await options.asks.typed(message, dm, talk).catch((error) => { onError(error); return false; }))) return;
    const typed = () => options.directory.dmTyped(message.author.id).catch(onError);
    if (dm.to !== null && dm.to !== BUILDER) {
      // When they wrote, before the bot runs: the inbox runs it before `send` returns, and its answer to a one-off reply
      // must be after their reply, so what they type next asks who it's for (dm-asks.ts).
      await typed();
      // The inbox's key: a retry runs it once.
      if (!(await send(key, [dmEvent(message, dm.to)]))) return;
      options.dms?.add(dm.via === "reply" ? "to_bot_reply" : "to_bot_target");
      return;
    }
    if (dm.to === null ? !options.dmChat : !options.builder) return;
    await typed();
    if (dm.via === "refused") {
      options.dms?.add("reply_refused");
      return void await options.dmChat!.refused(message.channel_id, dm.bot, message.author.id).catch(onError);
    }
    if (dm.via === "fallback") {
      options.dms?.add("fallback");
      if (options.dmChat) await options.dmChat.switchTo(message.author.id, message.channel_id, BUILDER).catch(onError);
      else await options.directory.switchDm(message.author.id, BUILDER).catch(onError);
    }
    options.dms?.add("to_builder");
    const via: BuilderVia = dm.via === "fallback" ? { via: "fallback", from: dm.from } : { via: dm.via === "reply" ? "reply" : "typed" };
    await Promise.resolve(options.builder!(message, via)).catch(onError);
  };
  return (type: string, data: unknown, _shard?: number, meta?: DispatchMeta): Promise<void> => {
    options.threads?.observe(type, data);
    // Before anything awaits, so changes are taken in the order they came.
    const moved = voice.observe(type, data);
    if (type === "GUILD_CREATE" || type === "GUILD_UPDATE") {
      // Read here, not in `run`: its closure would keep the whole payload until the write is done. Nothing it reads
      // can throw out of the handler.
      let guild: { id: Snowflake; name: string; details: GuildDetails; visibility: ChannelVisibility | null } | null = null;
      try {
        const d = (data ?? {}) as { id?: unknown; name?: string; unavailable?: boolean };
        if (!d.unavailable && isSnowflake(d.id)) guild = { id: d.id, name: d.name ?? "", details: guildDetails(data), visibility: channelVisibility(type, data) };
      } catch (error) {
        onError(error);
      }
      if (!guild) return Promise.resolve();
      const { id, name, details, visibility } = guild;
      const fresh = type === "GUILD_CREATE" && details.joinedAt !== undefined && Date.now() - details.joinedAt.getTime() < JOINED_MS;
      // A new session's GUILD_CREATE: role changes made while it was away may never come.
      return installed(id, name, details).then(() => seen(visibility)).catch(onError)
        .then(() => (type === "GUILD_CREATE" ? rolesChanged(id, null) : undefined))
        .then(() => (fresh && options.joined ? Promise.resolve(options.joined(id)).catch(onError) : undefined));
    }
    const run = async () => {
      switch (type) {
        case "MESSAGE_REACTION_ADD":
        case "MESSAGE_REACTION_REMOVE": {
          const self = await me();
          if (!self) return;
          return deliver(dispatchKey(type, meta), await routeReaction(options.directory, self, REACTION_TYPES[type], data as RawReaction, options.threads));
        }
        case "MESSAGE_UPDATE":
        case "MESSAGE_DELETE":
        case "MESSAGE_DELETE_BULK": {
          const change = data as RawMessageUpdate | RawMessageDelete;
          // In a DM, only what camelBot holds changes with it (dm-asks.ts): bots get no DM edits or deletes.
          if (!change.guild_id) return void await options.asks?.changed(type, change).catch(onError);
          const self = await me();
          if (!self) return;
          return deliver(dispatchKey(type, meta), await routeMessageChange(options.directory, self, type, data as RawMessageUpdate | RawMessageDelete, options.threads));
        }
        case "GUILD_MEMBER_ADD":
        case "GUILD_MEMBER_REMOVE": {
          const self = await me();
          if (!self) return;
          return deliver(dispatchKey(type, meta), await routeMember(options.directory, self, MEMBER_TYPES[type], data as RawMemberEvent));
        }
        case "GUILD_ROLE_UPDATE": {
          const { guild_id: guild, role } = (data ?? {}) as { guild_id?: unknown; role?: { id?: unknown; permissions?: unknown } };
          if (isSnowflake(guild) && isSnowflake(role?.id) && letsChangeName(role.permissions)) await rolesChanged(guild, { role: role.id });
          return;
        }
        case "GUILD_MEMBER_UPDATE": {
          const { guild_id: guild, user, roles } = (data ?? {}) as { guild_id?: unknown; user?: { id?: unknown }; roles?: unknown };
          if (!options.directory.rolesChanged || !isSnowflake(guild) || !Array.isArray(roles) || !user?.id || user.id !== (await me())) return;
          await rolesChanged(guild, { roles: roles.filter(isSnowflake) });
          return;
        }
        case "VOICE_STATE_UPDATE": {
          const self = await me();
          if (!self || !moved) return;
          return deliver(dispatchKey(type, meta), await routeVoice(options.directory, self, moved));
        }
        case "GUILD_AUDIT_LOG_ENTRY_CREATE":
          return deliver(dispatchKey(type, meta), await routeAudit(options.directory, data as RawAuditLogEntry));
        case "READY":
          appUserId = (data as { user: { id: Snowflake } }).user.id;
          return;
        case "MESSAGE_CREATE": {
          if (!(await me())) return;
          const message = data as RawMessage;
          if (!message.guild_id && !message.author.bot && !message.webhook_id) return personDm(message);
          // A boost message is a message too: its events go with the message's, under its key.
          const events = [...await routeMessage(options.directory, appUserId!, message, options.threads, options.bots), ...await routeBoost(options.directory, message)];
          await deliver(`MESSAGE_CREATE:${message.id}`, events);
          return;
        }
        case "CHANNEL_CREATE":
        case "CHANNEL_UPDATE":
          return seen(channelVisibility(type, data));
        case "GUILD_DELETE": {
          const guild = data as { id: Snowflake; unavailable?: boolean };
          if (!guild.unavailable) await options.directory.guildRemoved(guild.id, true);
          return;
        }
        case "ENTITLEMENT_CREATE":
        case "ENTITLEMENT_UPDATE":
        case "ENTITLEMENT_DELETE":
        case "SUBSCRIPTION_CREATE":
        case "SUBSCRIPTION_UPDATE":
        case "SUBSCRIPTION_DELETE":
          return void await options.purchases?.(type, data);
      }
    };
    return run().then(() => {}, onError);
  };
}
