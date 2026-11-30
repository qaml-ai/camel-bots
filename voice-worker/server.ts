/**
 * Minimal Node 22 HTTP server running inside each on-demand Cloudflare Container (`basic`: 1/4 vCPU, 1 GiB RAM).
 *
 * Isolates ONLY Discord Voice UDP/SRTP/DAVE + OpenAI WebRTC (`werift`) + ElevenLabs realtime audio +
 * Opus/MP3 audio decoding (`src/app/voice-v2/call-worker.ts`) while 100% of the rest of camel-bots runs on
 * pure Cloudflare Workers + Durable Objects.
 *
 * Endpoints:
 *   GET  /healthz                     -> { ok, activeCalls, draining, uptimeSec, memoryMb }
 *   GET  /metrics                     -> { ok, activeCalls, sessions, totals, memory }
 *   POST /voice/v2/sessions           -> start a CallWorker thread for (app, guild, session)
 *   POST /voice/v2/rpc                -> execute voiceV2Rpc command against active CallWorker
 *   POST /internal/voice-v2           -> alias for /voice/v2/rpc (compatible with VoiceService.command)
 *   DELETE /voice/v2/sessions/:id     -> close an active session
 *   POST /voice/v2/drain              -> mark draining and close all active calls
 */
import { timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type AddressInfo, type LookupFunction } from "node:net";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const CALL_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
/** Leave a voice channel cleanly once no non-bot member has been in it for this long. */
export const EMPTY_CALL_MS = 60_000;
/** Matches src/app/node.ts: 10 MiB audio upload base64-encoded + JSON envelope headroom. */
const MAX_AUDIO_FILE_BYTES = 10 << 20;
const MAX_RPC_BODY_BYTES = Math.ceil(MAX_AUDIO_FILE_BYTES / 3) * 4 + 65_536;
const DEFAULT_BODY_BYTES = 1 << 20;
const MAX_SOURCE_REDIRECTS = 5;
const SOURCE_TIMEOUT_MS = 20_000;
const MAX_SPEAKERS = 50;

export const INTERNAL_SECRET_HEADER = "x-internal-secret";
export const LEGACY_INTERNAL_SECRET_HEADER = "x-camel-internal";

const BLOCKED_V4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
];
const BLOCKED_V6 = [
  "::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2001::/32",
  "2001:db8::/32",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
];

type Cidr = { bytes: Uint8Array; prefix: number };

function addressBytes(address: string): Uint8Array | undefined {
  const version = isIP(address);
  if (version === 4) return Uint8Array.from(address.split(".").map(Number));
  if (version !== 6) return undefined;
  let text = address.toLowerCase().split("%")[0]!;
  let tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = dotted[2]!.split(".").map(Number);
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const groups = (part: string | undefined) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  const left = groups(halves[0]);
  const right = groups(halves[1]);
  const zeros = halves.length > 1 ? 8 - tail.length - left.length - right.length : 0;
  const all = [...left, ...Array(Math.max(0, zeros)).fill(0), ...right, ...tail];
  if (all.length !== 8 || all.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return undefined;
  const bytes = new Uint8Array(16);
  all.forEach((group, index) => {
    bytes[index * 2] = group >> 8;
    bytes[index * 2 + 1] = group & 0xff;
  });
  return bytes;
}

function parseCidr(text: string): Cidr {
  const [address, bits] = text.trim().split("/");
  const bytes = addressBytes(address!);
  const prefix = bits === undefined ? (bytes?.length ?? 0) * 8 : Number(bits);
  if (!bytes || !Number.isInteger(prefix) || prefix < 0 || prefix > bytes.length * 8) {
    throw new Error(`Invalid CIDR ${text}`);
  }
  return { bytes, prefix };
}

function withinCidr(bytes: Uint8Array, range: Cidr): boolean {
  if (bytes.length !== range.bytes.length) return false;
  for (let bit = 0; bit < range.prefix; bit += 8) {
    const mask = range.prefix - bit >= 8 ? 0xff : (0xff << (8 - (range.prefix - bit))) & 0xff;
    if ((bytes[bit / 8]! & mask) !== (range.bytes[bit / 8]! & mask)) return false;
  }
  return true;
}

const BUILT_IN_BLOCKED_CIDRS = [...BLOCKED_V4, ...BLOCKED_V6].map(parseCidr);
const IPV4_MAPPED_CIDR = parseCidr("::ffff:0:0/96");
const NAT64_CIDR = parseCidr("64:ff9b::/96");
const SIX_TO_FOUR_CIDR = parseCidr("2002::/16");

/** Returns a refusal reason if `address` is private, loopback, link-local, metadata, or reserved. */
export function isBlockedVoiceSourceIp(address: string): string | undefined {
  const clean = address.replace(/^\[(.*)\]$/, "$1");
  const bytes = addressBytes(clean);
  if (!bytes) return "not an IP address";
  if (BUILT_IN_BLOCKED_CIDRS.some((range) => withinCidr(bytes, range))) {
    return "a private, local or reserved address";
  }
  const inner =
    bytes.length === 16 && (withinCidr(bytes, IPV4_MAPPED_CIDR) || withinCidr(bytes, NAT64_CIDR))
      ? bytes.slice(12)
      : bytes.length === 16 && withinCidr(bytes, SIX_TO_FOUR_CIDR)
        ? bytes.slice(2, 6)
        : undefined;
  return inner ? isBlockedVoiceSourceIp(inner.join(".")) : undefined;
}

export type HostResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface VoiceOccupantInput {
  userId: string;
  channelId?: string;
  name?: string;
  bot?: boolean;
}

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

function encodeRecordedPayload(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const rec = value as { files?: Array<{ data?: unknown; [k: string]: unknown }>; [k: string]: unknown };
  if (!Array.isArray(rec.files)) return value;
  return {
    ...rec,
    files: rec.files.map((file) => {
      if (file?.data instanceof Uint8Array) {
        return {
          ...file,
          data: {
            voiceBytes: Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength).toString("base64"),
          },
        };
      }
      return file;
    }),
  };
}

export interface CallWorkerSettings {
  speak: boolean;
  bargeIn: boolean;
  speakers: Record<string, string>;
  ignore: string[];
  session?: string;
  provider?: "openai" | "elevenlabs";
}

export interface VoiceRpcCommand {
  op: string;
  pcm?: Uint8Array | { voiceBytes: string };
  audio?: Uint8Array | { voiceBytes: string };
  source?: { url: string } | { bytes: Uint8Array | { voiceBytes: string } };
  reason?: string;
  ended?: boolean;
  session?: string;
  timeoutMs?: number;
  [key: string]: unknown;
}

export interface VoiceRpcRequest {
  session: string;
  app: string;
  guild: string;
  command: VoiceRpcCommand;
}

export interface StartSessionRequest {
  session: string;
  app: string;
  guild: string;
  botUserId?: string;
  channelId?: string;
  settings: CallWorkerSettings;
  callbackUrl?: string;
  occupants?: VoiceOccupantInput[];
  /** True ONLY when `occupants` is a complete channel snapshot (e.g. from GUILD_CREATE-seeded gateway VoiceStates). */
  occupantsComplete?: boolean;
}

export interface WorkerLike {
  on(event: "message", listener: (message: any) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "exit", listener: (code: number) => void): this;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
}

export type WorkerFactory = (settings: CallWorkerSettings) => WorkerLike;

export interface VoiceServerOptions {
  internalSecret: string;
  host?: string;
  port?: number;
  callTimeoutMs?: number;
  emptyCallMs?: number;
  workerFactory?: WorkerFactory;
  fetchImpl?: typeof globalThis.fetch;
  resolveHost?: HostResolver;
  onEvent?: (event: {
    type: "lost" | "transcript" | "recording" | "turn" | "people";
    session: string;
    app: string;
    guild: string;
    payload: unknown;
  }) => void | Promise<void>;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class VoiceHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Exact wire decoder matching `voiceV2Rpc` in `src/app/voice-v2/index.ts`. */
export function decodeVoiceV2Rpc<T extends VoiceRpcRequest>(body: T): T {
  if (body.command?.op === "say") {
    const wire = body.command.pcm as unknown;
    if (wire && typeof wire === "object" && "voiceBytes" in wire && typeof (wire as { voiceBytes?: unknown }).voiceBytes === "string") {
      body.command.pcm = Buffer.from((wire as { voiceBytes: string }).voiceBytes, "base64");
    }
    const audioWire = body.command.audio as unknown;
    if (audioWire && typeof audioWire === "object" && "voiceBytes" in audioWire && typeof (audioWire as { voiceBytes?: unknown }).voiceBytes === "string") {
      body.command.audio = Buffer.from((audioWire as { voiceBytes: string }).voiceBytes, "base64");
    }
  }
  if (body.command?.op === "play" && body.command.source && "bytes" in body.command.source) {
    const wire = body.command.source.bytes as unknown;
    if (wire && typeof wire === "object" && "voiceBytes" in wire && typeof (wire as { voiceBytes?: unknown }).voiceBytes === "string") {
      body.command.source.bytes = Buffer.from((wire as { voiceBytes: string }).voiceBytes, "base64");
    }
  }
  return body;
}

/** Serialize binary Uint8Array / Buffer fields cleanly across HTTP JSON boundaries. */
export function serializeVoiceJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof Uint8Array) {
      return { voiceBytes: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString("base64") };
    }
    if (item && typeof item === "object" && item.type === "Buffer" && Array.isArray(item.data)) {
      return { voiceBytes: Buffer.from(item.data as number[]).toString("base64") };
    }
    return item;
  });
}

export function sameSecret(provided: string | string[] | undefined, expected: string): boolean {
  if (!expected || typeof provided !== "string" || provided.length === 0) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const keyOf = (app: string, guild: string) => `${app}:${guild}`;
const log = (type: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ type, ...fields }));

function defaultWorkerFactory(settings: CallWorkerSettings): WorkerLike {
  const workerUrl = new URL("../src/app/voice-v2/call-worker.ts", import.meta.url);
  return new Worker(workerUrl, { workerData: settings }) as unknown as WorkerLike;
}

interface TrackedOccupant {
  channelId: string;
  name: string;
  bot: boolean;
}

class ManagedCallWorker {
  session: string;
  readonly app: string;
  readonly guild: string;
  readonly botUserId?: string;
  readonly channelId?: string;
  readonly provider: "openai" | "elevenlabs";
  readonly startedAt: number;
  readonly callbackUrl?: string;
  lastRpcAt: number;
  connected = false;
  recordingActive = false;
  readonly credentials: {
    guildId: string;
    channelId: string;
    userId: string;
    sessionId?: string;
    endpoint?: string | null;
    token?: string;
  };
  private readonly credentialsReady = createDeferred<void>();
  private credentialsSettled = false;
  private readonly onLostHandler: (reason: string) => void;
  private readonly onRecordingHandler: (recording: unknown) => void;
  private readonly onPeopleHandler: (payload: {
    speakers: Record<string, string>;
    ignore: string[];
    joinedHuman?: boolean;
  }) => void;

  private readonly worker: WorkerLike;
  private readonly pending = new Map<number, Deferred<unknown>>();
  private readonly callTimeoutMs: number;
  private readonly emptyCallMs: number;
  private readonly baseIgnore: string[];
  private readonly baseSpeakers: Record<string, string>;
  private readonly occupants = new Map<string, TrackedOccupant>();
  private readonly observedUsers = new Set<string>();
  private readonly leftUsers = new Set<string>();
  private occupantsComplete: boolean;
  private loggedIncompleteOccupancy = false;
  private lastPeopleKey = "";
  private emptyTimer?: ReturnType<typeof setTimeout>;
  private sequence = 0;
  private closed = false;
  private leavingLocally = false;
  private closingPromise?: Promise<{ left: boolean; recording?: unknown }>;

  constructor(
    input: StartSessionRequest,
    factory: WorkerFactory,
    callTimeoutMs: number,
    emptyCallMs: number,
    handlers: {
      onLost(reason: string): void;
      onTranscript(utterance: unknown): void;
      onRecording(recording: unknown): void;
      onTurn(turn: unknown): void;
      onPeople(payload: { speakers: Record<string, string>; ignore: string[]; joinedHuman?: boolean }): void;
      onSource(url: string): Promise<Uint8Array>;
    },
  ) {
    this.session = input.session;
    this.app = input.app;
    this.guild = input.guild;
    this.botUserId = input.botUserId;
    this.channelId = input.channelId;
    this.provider = input.settings.provider ?? "openai";
    this.startedAt = Date.now();
    this.lastRpcAt = this.startedAt;
    this.callbackUrl = input.callbackUrl;
    this.callTimeoutMs = callTimeoutMs;
    this.emptyCallMs = emptyCallMs;
    this.baseIgnore = Array.isArray(input.settings.ignore) ? [...input.settings.ignore] : [];
    this.baseSpeakers = { ...(input.settings.speakers ?? {}) };
    this.onLostHandler = handlers.onLost;
    this.onRecordingHandler = handlers.onRecording;
    this.onPeopleHandler = handlers.onPeople;
    this.credentials = {
      guildId: input.guild,
      channelId: input.channelId ?? "",
      userId: input.botUserId ?? "",
    };
    void this.credentialsReady.promise.catch(() => {});

    this.occupantsComplete = input.occupantsComplete === true;
    if (Array.isArray(input.occupants)) {
      for (const occ of input.occupants) {
        if (!occ || typeof occ.userId !== "string" || !occ.userId) continue;
        if (this.botUserId && occ.userId === this.botUserId) continue;
        const occChannel = typeof occ.channelId === "string" && occ.channelId ? occ.channelId : this.channelId ?? "";
        if (!occChannel) continue;
        this.occupants.set(occ.userId, {
          channelId: occChannel,
          name: sanitizeSpeakerName(occ.name),
          bot: occ.bot === true,
        });
      }
    }

    const initialPeople = this.computePeople();
    this.lastPeopleKey = JSON.stringify(initialPeople);

    this.worker = factory({
      ...input.settings,
      speakers: initialPeople.speakers,
      ignore: initialPeople.ignore,
      session: input.settings.session ?? input.session,
      provider: this.provider,
    });

    this.worker.on("error", (error) => {
      this.handleFailure(error instanceof Error ? error.message : String(error), handlers.onLost);
    });
    this.worker.on("exit", (code) => {
      this.handleFailure(`Voice worker exited (${code})`, handlers.onLost);
    });
    this.worker.on("message", (message: any) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "lost") {
        this.handleFailure(String(message.reason ?? "error"), handlers.onLost);
        return;
      }
      if (message.type === "transcript") {
        handlers.onTranscript(message.utterance);
        return;
      }
      if (message.type === "recording") {
        this.recordingActive = false;
        handlers.onRecording(encodeRecordedPayload(message.recording));
        return;
      }
      if (message.type === "turn" && message.turn) {
        handlers.onTurn(message.turn);
        return;
      }
      if (message.type === "result") {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        if (message.error) {
          pending.reject(new VoiceHttpError(409, String(message.detail ?? `Voice worker: ${message.error}`)));
        } else {
          pending.resolve(message.result);
        }
        return;
      }
      if (message.type === "source" && typeof message.url === "string") {
        void handlers.onSource(message.url).then(
          (bytes) => {
            if (!this.closed) this.worker.postMessage({ source: message.id, bytes });
          },
          (error) => {
            if (!this.closed) {
              this.worker.postMessage({
                source: message.id,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          },
        );
      }
    });
  }

  private computePeople(): { speakers: Record<string, string>; ignore: string[] } {
    const speakers: Record<string, string> = {};
    const ignore = new Set<string>(this.baseIgnore);
    if (!this.occupantsComplete) {
      for (const [id, name] of Object.entries(this.baseSpeakers)) {
        if (this.botUserId && id === this.botUserId) continue;
        if (this.leftUsers.has(id)) continue;
        if (Object.keys(speakers).length < MAX_SPEAKERS) speakers[id] = name;
      }
    }
    for (const [id, member] of this.occupants) {
      if (this.botUserId && id === this.botUserId) continue;
      if (member.bot) {
        delete speakers[id];
        ignore.add(id);
      } else if (
        (!this.channelId || member.channelId === this.channelId) &&
        member.name &&
        (id in speakers || Object.keys(speakers).length < MAX_SPEAKERS)
      ) {
        speakers[id] = member.name;
      } else if (this.channelId && member.channelId !== this.channelId) {
        delete speakers[id];
      }
    }
    return { speakers, ignore: [...ignore] };
  }

  private hasHumanInChannel(): boolean {
    if (!this.channelId) return true;
    for (const [id, member] of this.occupants) {
      if (id !== this.botUserId && !member.bot && member.channelId === this.channelId) {
        return true;
      }
    }
    return false;
  }

  private clearEmptyTimer(): void {
    if (this.emptyTimer) {
      clearTimeout(this.emptyTimer);
      this.emptyTimer = undefined;
    }
  }

  private scheduleEmptyCheck(): void {
    if (this.closed || this.leavingLocally || !this.connected || !this.channelId) {
      this.clearEmptyTimer();
      return;
    }
    if (!this.occupantsComplete) {
      this.clearEmptyTimer();
      if (!this.loggedIncompleteOccupancy) {
        this.loggedIncompleteOccupancy = true;
        log("voice_v2_empty_check_skipped", { session: this.session, guild: this.guild, snapshotComplete: false });
      }
      return;
    }
    if (this.hasHumanInChannel()) {
      this.clearEmptyTimer();
      return;
    }
    if (this.emptyTimer) return;
    this.emptyTimer = setTimeout(() => {
      this.emptyTimer = undefined;
      if (this.closed || this.leavingLocally || !this.connected) return;
      if (this.hasHumanInChannel()) return;
      log("voice_v2_empty", { session: this.session, app: this.app, guild: this.guild, channel: this.channelId });
      this.leaveLocally("empty");
    }, this.emptyCallMs);
    this.emptyTimer.unref?.();
  }

  private leaveLocally(reason: string): void {
    if (this.closed || this.leavingLocally) return;
    this.leavingLocally = true;
    this.clearEmptyTimer();
    if (!this.recordingActive) {
      this.handleFailure(reason, this.onLostHandler);
      void this.close();
      return;
    }
    void this.close()
      .then((res) => {
        if (res.recording && typeof res.recording === "object") {
          this.recordingActive = false;
          this.onRecordingHandler(encodeRecordedPayload({ ...(res.recording as Record<string, unknown>), callEnded: true }));
        }
      })
      .finally(() => {
        this.onLostHandler(reason);
      });
  }

  private pushPeopleUpdate(joinedHuman: boolean): void {
    const current = this.computePeople();
    const serialized = JSON.stringify(current);
    const changed = serialized !== this.lastPeopleKey;
    if (changed) {
      this.lastPeopleKey = serialized;
      void this.send({ op: "people", ...current }).catch(() => {});
    }
    if (changed || joinedHuman) {
      this.onPeopleHandler({ ...current, ...(joinedHuman ? { joinedHuman: true } : {}) });
    }
  }

  private resolveCredentialsReady(): void {
    if (this.credentialsSettled) return;
    this.credentialsSettled = true;
    this.credentialsReady.resolve();
  }

  private rejectCredentialsReady(error: unknown): void {
    if (this.credentialsSettled) return;
    this.credentialsSettled = true;
    this.credentialsReady.reject(error);
  }

  syncOccupants(occupants: VoiceOccupantInput[], occupantsComplete: boolean): void {
    if (this.closed || this.leavingLocally) return;
    const next = new Map<string, TrackedOccupant>();
    for (const occ of occupants) {
      if (!occ || typeof occ.userId !== "string" || !occ.userId) continue;
      if (this.botUserId && occ.userId === this.botUserId) continue;
      const occChannel = typeof occ.channelId === "string" && occ.channelId ? occ.channelId : this.channelId ?? "";
      if (!occChannel) continue;
      next.set(occ.userId, {
        channelId: occChannel,
        name: sanitizeSpeakerName(occ.name),
        bot: occ.bot === true,
      });
    }
    // Reconcile users that have not yet received a live VOICE_STATE_UPDATE since session start,
    // while preserving live gateway observations for users already updated on this session.
    for (const id of [...this.occupants.keys()]) {
      if (!this.observedUsers.has(id) && !next.has(id)) {
        this.occupants.delete(id);
      }
    }
    for (const [id, entry] of next) {
      if (this.observedUsers.has(id)) {
        const live = this.occupants.get(id);
        if (live && !live.name && entry.name) {
          this.occupants.set(id, { ...live, name: entry.name });
        }
        continue;
      }
      this.occupants.set(id, entry);
      if (this.channelId && entry.channelId === this.channelId) {
        this.leftUsers.delete(id);
      }
    }
    if (occupantsComplete) {
      this.occupantsComplete = true;
    }
    this.pushPeopleUpdate(false);
    this.scheduleEmptyCheck();
  }

  onGatewayEvent(type: string, data: Record<string, unknown>): void {
    if (this.closed || this.leavingLocally) return;
    this.lastRpcAt = Date.now();
    if (type === "VOICE_SERVER_UPDATE") {
      if (typeof data.token !== "string") return;
      this.credentials.endpoint = typeof data.endpoint === "string" ? data.endpoint : null;
      this.credentials.token = data.token;
    } else if (type === "VOICE_STATE_UPDATE") {
      const userId = typeof data.user_id === "string" ? data.user_id : "";
      if (!userId) return;
      const isBotSelf = this.botUserId
        ? userId === this.botUserId
        : !this.credentials.userId || userId === this.credentials.userId;
      const channelId = typeof data.channel_id === "string" && data.channel_id ? data.channel_id : null;

      if (isBotSelf) {
        if (!this.credentials.userId) this.credentials.userId = userId;
        if (this.channelId && channelId !== this.channelId) {
          if (this.connected) {
            this.leaveLocally("kicked");
          } else {
            this.rejectCredentialsReady(new VoiceHttpError(409, "Discord moved the bot out of the voice channel"));
          }
          return;
        }
        if (typeof data.session_id === "string" && data.session_id) {
          this.credentials.sessionId = data.session_id;
        }
      } else {
        this.observedUsers.add(userId);
        const before = this.occupants.get(userId);
        const member = data.member && typeof data.member === "object" ? (data.member as { user?: { bot?: unknown } }) : undefined;
        const isOtherBot = typeof member?.user?.bot === "boolean" ? member.user.bot : before?.bot ?? false;
        const name = memberDisplayName(member) || before?.name || "";
        if (!channelId) {
          this.occupants.delete(userId);
          this.leftUsers.add(userId);
        } else {
          this.occupants.set(userId, { channelId, name, bot: isOtherBot });
          if (this.channelId && channelId === this.channelId) this.leftUsers.delete(userId);
          else if (this.channelId && channelId !== this.channelId) this.leftUsers.add(userId);
        }
        const joinedHuman = Boolean(
          this.channelId &&
            channelId === this.channelId &&
            (!before || before.channelId !== this.channelId) &&
            !isOtherBot,
        );
        this.pushPeopleUpdate(joinedHuman);
        this.scheduleEmptyCheck();
        return;
      }
    } else {
      return;
    }

    if (this.credentials.sessionId && this.credentials.endpoint && this.credentials.token) {
      if (this.connected) {
        void this.send({ op: "update", credentials: this.credentials }).catch(() => {});
      } else {
        this.resolveCredentialsReady();
      }
    }
  }

  async waitAndConnect(timeoutMs = 12_000): Promise<{ sessionId: string }> {
    if (this.closed) throw new VoiceHttpError(409, "The voice worker has ended");
    if (!(this.credentials.sessionId && this.credentials.endpoint && this.credentials.token)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.credentialsReady.promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new VoiceHttpError(504, "Discord did not answer the voice join")), timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (this.closed) throw new VoiceHttpError(409, "The voice call was cancelled");
    await this.send({ op: "connect", credentials: this.credentials });
    this.connected = true;
    this.scheduleEmptyCheck();
    return { sessionId: this.credentials.sessionId! };
  }

  private handleFailure(reason: string, onLost: (reason: string) => void) {
    if (this.closed) return;
    this.closed = true;
    this.clearEmptyTimer();
    this.rejectCredentialsReady(new VoiceHttpError(409, reason));
    for (const pending of this.pending.values()) {
      pending.reject(new VoiceHttpError(409, reason));
    }
    this.pending.clear();
    onLost(reason);
  }

  async send<T = unknown>(command: VoiceRpcCommand, timeoutMs = this.callTimeoutMs): Promise<T> {
    if (this.closed) throw new VoiceHttpError(409, "The voice worker has ended");
    this.lastRpcAt = Date.now();
    const id = ++this.sequence;
    const pending = createDeferred<unknown>();
    this.pending.set(id, pending);
    const timer = setTimeout(() => {
      pending.reject(new VoiceHttpError(504, `Voice worker timed out during ${command.op}`));
    }, timeoutMs);
    timer.unref?.();
    try {
      this.worker.postMessage({ id, command });
      return (await pending.promise) as T;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  close(): Promise<{ left: boolean; recording?: unknown }> {
    if (this.closingPromise) return this.closingPromise;
    this.closingPromise = (async () => {
      this.clearEmptyTimer();
      let recording: unknown;
      if (!this.closed) {
        try {
          recording = await this.send({ op: "close" }, CLOSE_TIMEOUT_MS);
        } catch {
          // Best-effort graceful close before terminating the worker thread.
        }
      }
      this.closed = true;
      this.recordingActive = false;
      for (const pending of this.pending.values()) {
        pending.reject(new VoiceHttpError(409, "The voice worker has ended"));
      }
      this.pending.clear();
      try {
        await this.worker.terminate();
      } catch {
        // Worker may already have exited.
      }
      return recording !== undefined ? { left: true, recording: encodeRecordedPayload(recording) } : { left: true };
    })();
    return this.closingPromise;
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new VoiceHttpError(413, "Request body too large");
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  const raw = Buffer.concat(chunks, total).toString("utf8");
  try {
    return JSON.parse(raw);
  } catch {
    throw new VoiceHttpError(400, "Invalid JSON body");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = serializeVoiceJson(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

export interface VoiceServerHandle {
  readonly server: Server;
  readonly activeCalls: () => number;
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

export async function validateVoiceSourceUrl(
  rawUrl: string,
  resolveHost: HostResolver = (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
): Promise<{ url: URL; pinned: { address: string; family: number } }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new VoiceHttpError(400, "Voice audio needs a valid HTTPS URL");
  }
  if (parsed.protocol !== "https:") {
    throw new VoiceHttpError(400, "Voice audio needs an HTTPS URL");
  }
  if (parsed.username || parsed.password) {
    throw new VoiceHttpError(400, "Voice audio URL may not carry credentials");
  }
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  if (!host) {
    throw new VoiceHttpError(400, "Voice audio needs a valid HTTPS URL");
  }
  let addresses: Array<{ address: string; family: number }>;
  const literalFamily = isIP(host);
  if (literalFamily) {
    addresses = [{ address: host, family: literalFamily }];
  } else {
    try {
      addresses = await resolveHost(host);
    } catch {
      throw new VoiceHttpError(400, `Audio host ${host} does not resolve`);
    }
    if (!addresses.length) {
      throw new VoiceHttpError(400, `Audio host ${host} does not resolve`);
    }
  }
  for (const entry of addresses) {
    const reason = isBlockedVoiceSourceIp(entry.address);
    if (reason) {
      throw new VoiceHttpError(400, `Audio host ${host} ${literalFamily ? "is" : `resolves to ${entry.address},`} ${reason}`);
    }
  }
  const pinned = addresses.find((a) => a.family === 4) ?? addresses[0]!;
  return { url: parsed, pinned };
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new VoiceHttpError(413, "Audio file exceeds maximum allowed size");
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new VoiceHttpError(413, "Audio file exceeds maximum allowed size");
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new VoiceHttpError(413, "Audio file exceeds maximum allowed size");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function fetchHttpsPinned(
  url: URL,
  pinned: { address: string; family: number },
  maxBytes: number,
  timeoutMs: number,
): Promise<{ status: number; location?: string; bytes?: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const lookup: LookupFunction = (_hostname, opts, cb) =>
      setImmediate(() => {
        if (opts.all) {
          (cb as (err: null, addresses: Array<{ address: string; family: number }>) => void)(null, [pinned]);
        } else {
          cb(null, pinned.address, pinned.family);
        }
      });

    let settled = false;
    const finish = (err?: unknown, value?: { status: number; location?: string; bytes?: Uint8Array }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (err) reject(err);
      else resolve(value!);
    };

    const req = httpsRequest(url, { method: "GET", lookup, timeout: timeoutMs }, (res) => {
      const status = res.statusCode ?? 0;
      const locationHeader = res.headers.location;
      const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
      if (isRedirectStatus(status)) {
        res.resume();
        finish(undefined, { status, location });
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        finish(new VoiceHttpError(502, `Audio URL answered ${status}`));
        return;
      }
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > maxBytes) {
        res.destroy();
        finish(new VoiceHttpError(413, "Audio file exceeds maximum allowed size"));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          req.destroy();
          finish(new VoiceHttpError(413, "Audio file exceeds maximum allowed size"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        finish(undefined, { status, bytes: Uint8Array.from(Buffer.concat(chunks, total)) });
      });
      res.on("error", (err) => finish(new VoiceHttpError(502, `Audio download failed: ${err.message}`)));
    });

    const deadline = setTimeout(() => {
      req.destroy();
      finish(new VoiceHttpError(504, "Audio download timed out"));
    }, timeoutMs);
    deadline.unref?.();

    req.on("timeout", () => {
      req.destroy();
      finish(new VoiceHttpError(504, "Audio download timed out"));
    });
    req.on("error", (err) => {
      finish(new VoiceHttpError(502, `Audio download failed: ${err.message}`));
    });
    req.end();
  });
}

export function createVoiceServer(options: VoiceServerOptions): VoiceServerHandle {
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? 8080;
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const emptyCallMs = options.emptyCallMs ?? EMPTY_CALL_MS;
  const workerFactory = options.workerFactory ?? defaultWorkerFactory;
  const customFetchImpl = options.fetchImpl;
  const fetchImpl = customFetchImpl ?? globalThis.fetch;
  const resolveHost: HostResolver =
    options.resolveHost ?? ((hostname) => dnsLookup(hostname, { all: true, verbatim: true }));

  const startedAt = Date.now();
  const sessions = new Map<string, ManagedCallWorker>();
  const bySessionId = new Map<string, ManagedCallWorker>();
  let draining = false;
  let totalCallsStarted = 0;
  let totalCallsEnded = 0;
  let totalRpcRequests = 0;

  function removeSession(managed: ManagedCallWorker): boolean {
    const key = keyOf(managed.app, managed.guild);
    let removed = false;
    if (sessions.get(key) === managed) {
      sessions.delete(key);
      removed = true;
    }
    if (bySessionId.get(managed.session) === managed) {
      bySessionId.delete(managed.session);
      removed = true;
    }
    if (removed) totalCallsEnded++;
    return removed;
  }

  async function emitCallback(
    managed: ManagedCallWorker,
    type: "lost" | "transcript" | "recording" | "turn" | "people",
    payload: unknown,
  ): Promise<void> {
    const session = managed.session;
    if (options.onEvent) {
      await options.onEvent({ type, session, app: managed.app, guild: managed.guild, payload });
    }
    if (!managed.callbackUrl) return;
    try {
      await fetchImpl(managed.callbackUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_SECRET_HEADER]: options.internalSecret,
        },
        body: serializeVoiceJson({
          type,
          session,
          app: managed.app,
          guild: managed.guild,
          payload,
        }),
        signal: AbortSignal.timeout(type === "recording" ? 30_000 : 10_000),
      });
    } catch (error) {
      log("voice_worker_callback_failed", {
        type,
        session,
        guild: managed.guild,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function downloadSource(url: string): Promise<Uint8Array> {
    const deadlineAt = Date.now() + SOURCE_TIMEOUT_MS;
    let currentUrl = url;
    for (let hop = 0; hop <= MAX_SOURCE_REDIRECTS; hop++) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new VoiceHttpError(504, "Audio download timed out");
      }
      const { url: parsed, pinned } = await validateVoiceSourceUrl(currentUrl, resolveHost);
      if (!customFetchImpl) {
        const result = await fetchHttpsPinned(parsed, pinned, MAX_AUDIO_FILE_BYTES, remainingMs);
        if (isRedirectStatus(result.status)) {
          if (!result.location) {
            throw new VoiceHttpError(502, `Audio URL answered ${result.status}`);
          }
          if (hop === MAX_SOURCE_REDIRECTS) {
            throw new VoiceHttpError(400, "Audio URL redirected too many times");
          }
          currentUrl = new URL(result.location, parsed).toString();
          continue;
        }
        return result.bytes ?? new Uint8Array(0);
      }

      const response = await customFetchImpl(parsed.toString(), {
        redirect: "manual",
        signal: AbortSignal.timeout(remainingMs),
      });
      if (isRedirectStatus(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location) {
          throw new VoiceHttpError(502, `Audio URL answered ${response.status}`);
        }
        if (hop === MAX_SOURCE_REDIRECTS) {
          throw new VoiceHttpError(400, "Audio URL redirected too many times");
        }
        currentUrl = new URL(location, parsed).toString();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new VoiceHttpError(502, `Audio URL answered ${response.status}`);
      }
      return readResponseWithLimit(response, MAX_AUDIO_FILE_BYTES);
    }
    throw new VoiceHttpError(400, "Audio URL redirected too many times");
  }

  function isAuthorized(req: IncomingMessage): boolean {
    const primary = req.headers[INTERNAL_SECRET_HEADER];
    const legacy = req.headers[LEGACY_INTERNAL_SECRET_HEADER];
    return sameSecret(primary, options.internalSecret) || sameSecret(legacy, options.internalSecret);
  }

  async function handleStartSession(body: unknown): Promise<Record<string, unknown>> {
    if (draining) throw new VoiceHttpError(503, "Voice container is draining");
    const input = body as Partial<StartSessionRequest>;
    if (!input || typeof input.session !== "string" || !input.session.trim()) {
      throw new VoiceHttpError(400, "session is required");
    }
    if (typeof input.app !== "string" || !input.app.trim()) {
      throw new VoiceHttpError(400, "app is required");
    }
    if (typeof input.guild !== "string" || !input.guild.trim()) {
      throw new VoiceHttpError(400, "guild is required");
    }
    const key = keyOf(input.app, input.guild);
    const existing = sessions.get(key);
    if (existing) {
      if (existing.session === input.session) {
        return {
          ok: true,
          session: existing.session,
          app: existing.app,
          guild: existing.guild,
          activeCalls: sessions.size,
        };
      }
      throw new VoiceHttpError(409, "A voice call is already active for this guild");
    }

    const settings: CallWorkerSettings = {
      speak: input.settings?.speak === true,
      bargeIn: input.settings?.bargeIn !== false,
      speakers: input.settings?.speakers ?? {},
      ignore: Array.isArray(input.settings?.ignore) ? input.settings.ignore : [],
      ...(input.settings?.provider ? { provider: input.settings.provider } : {}),
      session: input.session,
    };

    const managed = new ManagedCallWorker(
      {
        session: input.session,
        app: input.app,
        guild: input.guild,
        ...(typeof input.botUserId === "string" ? { botUserId: input.botUserId } : {}),
        ...(typeof input.channelId === "string" ? { channelId: input.channelId } : {}),
        settings,
        ...(typeof input.callbackUrl === "string" ? { callbackUrl: input.callbackUrl } : {}),
        ...(Array.isArray(input.occupants) ? { occupants: input.occupants } : {}),
        ...(typeof input.occupantsComplete === "boolean" ? { occupantsComplete: input.occupantsComplete } : {}),
      },
      workerFactory,
      callTimeoutMs,
      emptyCallMs,
      {
        onLost: (reason) => {
          const removed = removeSession(managed);
          if (removed) {
            log("voice_worker_session_lost", { session: managed.session, guild: managed.guild, reason });
            void emitCallback(managed, "lost", { reason });
          }
        },
        onTranscript: (utterance) => {
          void emitCallback(managed, "transcript", utterance);
        },
        onRecording: (recording) => {
          void emitCallback(managed, "recording", recording);
        },
        onTurn: (turn) => {
          void emitCallback(managed, "turn", turn);
        },
        onPeople: (people) => {
          void emitCallback(managed, "people", people);
        },
        onSource: (url) => downloadSource(url),
      },
    );

    sessions.set(key, managed);
    bySessionId.set(managed.session, managed);
    totalCallsStarted++;
    log("voice_worker_session_started", {
      session: managed.session,
      app: managed.app,
      guild: managed.guild,
      activeCalls: sessions.size,
    });
    return {
      ok: true,
      session: managed.session,
      app: managed.app,
      guild: managed.guild,
      activeCalls: sessions.size,
    };
  }

  async function handleRpc(rawBody: unknown): Promise<unknown> {
    totalRpcRequests++;
    const body = rawBody as Partial<VoiceRpcRequest>;
    if (!body || typeof body.session !== "string" || typeof body.app !== "string" || typeof body.guild !== "string" || !body.command || typeof body.command.op !== "string") {
      throw new VoiceHttpError(400, "Invalid voice RPC payload (requires session, app, guild, command.op)");
    }
    const decoded = decodeVoiceV2Rpc(body as VoiceRpcRequest);
    const held = sessions.get(keyOf(decoded.app, decoded.guild));
    const op = decoded.command.op;
    const bestEffort = op === "attribution" || op === "metrics" || op === "note";

    if (!held || held.session !== decoded.session) {
      if (bestEffort) return null;
      if (op === "leave" && decoded.command.ended === true) return { left: false };
      throw new VoiceHttpError(409, "The node is no longer holding this voice call");
    }

    if (op === "leave" || op === "close") {
      try {
        return await held.close();
      } finally {
        removeSession(held);
        log("voice_worker_session_ended", {
          session: held.session,
          guild: held.guild,
          reason: decoded.command.reason ?? op,
          activeCalls: sessions.size,
        });
      }
    }

    if (op === "sync_occupants") {
      const occupants = Array.isArray(decoded.command.occupants)
        ? (decoded.command.occupants as VoiceOccupantInput[])
        : [];
      const complete = decoded.command.occupantsComplete === true;
      held.syncOccupants(occupants, complete);
      return { ok: true, occupantsComplete: complete };
    }

    if (op === "identify" && typeof decoded.command.session === "string" && decoded.command.session.trim()) {
      const nextSession = decoded.command.session.trim();
      if (nextSession !== held.session) {
        bySessionId.delete(held.session);
        held.session = nextSession;
        bySessionId.set(nextSession, held);
      }
      return held.send(decoded.command);
    }

    if (op === "wait_connect") {
      const timeoutMs = typeof decoded.command.timeoutMs === "number" && decoded.command.timeoutMs > 0
        ? Math.min(decoded.command.timeoutMs, 30_000)
        : 12_000;
      return held.waitAndConnect(timeoutMs);
    }

    if (op === "recordStart") {
      const result = await held.send(decoded.command);
      held.recordingActive = true;
      return result;
    }

    if (op === "recordStop") {
      const recorded = await held.send(decoded.command);
      held.recordingActive = false;
      return encodeRecordedPayload(recorded);
    }

    if (op === "say" && decoded.command.audio instanceof Uint8Array && !(decoded.command.pcm instanceof Uint8Array)) {
      const { decodeAudio } = await import("../src/app/voice-v2/media/audio-decode.ts");
      const rawBytes = new Uint8Array(
        decoded.command.audio.buffer,
        decoded.command.audio.byteOffset,
        decoded.command.audio.byteLength,
      );
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(rawBytes);
          controller.close();
        },
      });
      const frames: Uint8Array[] = [];
      for await (const chunk of decodeAudio(stream)) frames.push(chunk);
      const { audio: _ignored, ...rest } = decoded.command;
      return held.send({ ...rest, pcm: Uint8Array.from(Buffer.concat(frames)) });
    }

    return held.send(decoded.command);
  }

  function handleGatewayEvent(rawBody: unknown): { ok: true; delivered?: boolean; ignored?: boolean } {
    const body = (rawBody ?? {}) as {
      type?: unknown;
      app?: unknown;
      applicationId?: unknown;
      guild?: unknown;
      data?: Record<string, unknown>;
    };
    const type = typeof body.type === "string" ? body.type : "";
    const data = body.data && typeof body.data === "object" ? body.data : null;
    if (!data || (type !== "VOICE_STATE_UPDATE" && type !== "VOICE_SERVER_UPDATE")) {
      return { ok: true, delivered: false };
    }
    const guild =
      (typeof body.guild === "string" && body.guild) ||
      (typeof data.guild_id === "string" && data.guild_id) ||
      "";
    const app =
      (typeof body.app === "string" && body.app) ||
      (typeof body.applicationId === "string" && body.applicationId) ||
      "";
    let managed: ManagedCallWorker | undefined;
    if (app && guild) {
      managed = sessions.get(keyOf(app, guild));
      if (!managed) return { ok: true, ignored: true };
    } else if (guild) {
      for (const candidate of sessions.values()) {
        if (candidate.guild === guild) {
          managed = candidate;
          break;
        }
      }
    }
    if (!managed) return { ok: true, delivered: false };
    managed.onGatewayEvent(type, data);
    return { ok: true, delivered: true };
  }

  async function closeAllSessions(): Promise<number> {
    const active = [...sessions.values()];
    await Promise.allSettled(
      active.map(async (managed) => {
        try {
          await managed.close();
        } finally {
          removeSession(managed);
        }
      }),
    );
    return active.length;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const method = req.method ?? "GET";
      const path = url.pathname;

      // Health check: intentionally accessible on container loopback without auth for VoiceContainerDO probes.
      if (method === "GET" && path === "/healthz") {
        const mem = process.memoryUsage();
        sendJson(res, draining ? 503 : 200, {
          ok: !draining,
          activeCalls: sessions.size,
          draining,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          memoryMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
        });
        return;
      }

      if (method === "GET" && path === "/metrics") {
        const mem = process.memoryUsage();
        sendJson(res, 200, {
          ok: !draining,
          activeCalls: sessions.size,
          draining,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          totalCallsStarted,
          totalCallsEnded,
          totalRpcRequests,
          sessions: [...sessions.values()].map((s) => ({
            session: s.session,
            app: s.app,
            guild: s.guild,
            provider: s.provider,
            startedAt: s.startedAt,
            lastRpcAt: s.lastRpcAt,
          })),
          memory: {
            rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
            heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
            heapTotalMb: Math.round((mem.heapTotal / (1024 * 1024)) * 10) / 10,
          },
        });
        return;
      }

      // All RPC & lifecycle endpoints require shared internal secret.
      if (!isAuthorized(req)) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }

      if (method === "POST" && (path === "/voice/v2/sessions" || path === "/voice/v2/start")) {
        const body = await readJsonBody(req, DEFAULT_BODY_BYTES);
        sendJson(res, 200, await handleStartSession(body));
        return;
      }

      if (method === "POST" && (path === "/voice/v2/rpc" || path === "/internal/voice-v2")) {
        const body = await readJsonBody(req, MAX_RPC_BODY_BYTES);
        const result = await handleRpc(body);
        sendJson(res, 200, { result });
        return;
      }

      if (method === "POST" && (path === "/voice/v2/gateway-event" || path === "/_internal/voice/gateway-event")) {
        const body = await readJsonBody(req, DEFAULT_BODY_BYTES);
        sendJson(res, 200, handleGatewayEvent(body));
        return;
      }

      const deleteMatch = method === "DELETE" ? path.match(/^\/voice\/v2\/sessions\/([^/]+)$/) : null;
      if (deleteMatch) {
        const sessionId = decodeURIComponent(deleteMatch[1]!);
        const managed = bySessionId.get(sessionId);
        if (!managed) {
          sendJson(res, 200, { ok: true, closed: false, activeCalls: sessions.size });
          return;
        }
        try {
          await managed.close();
        } finally {
          removeSession(managed);
        }
        sendJson(res, 200, { ok: true, closed: true, activeCalls: sessions.size });
        return;
      }

      if (method === "POST" && path === "/voice/v2/drain") {
        draining = true;
        const closedCount = await closeAllSessions();
        sendJson(res, 200, { ok: true, draining: true, closedCount, activeCalls: sessions.size });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof VoiceHttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      log("voice_worker_http_error", { error: message });
      sendJson(res, 500, { error: message });
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  return {
    server,
    activeCalls: () => sessions.size,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          const addr = server.address() as AddressInfo;
          resolve({ host: addr.address, port: addr.port });
        });
      }),
    close: async () => {
      draining = true;
      await closeAllSessions();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const internalSecret = process.env.INTERNAL_SECRET ?? "";
  if (!internalSecret) {
    console.error(JSON.stringify({ type: "voice_worker_fatal", error: "INTERNAL_SECRET is required" }));
    process.exit(1);
  }
  const host = process.env.HOST ?? "0.0.0.0";
  const port = Number(process.env.PORT ?? 8080);
  const voiceServer = createVoiceServer({ internalSecret, host, port });

  const shutdown = async (signal: string) => {
    log("voice_worker_shutdown", { signal, activeCalls: voiceServer.activeCalls() });
    await voiceServer.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  const bound = await voiceServer.listen();
  log("voice_worker_listening", { host: bound.host, port: bound.port, guild: process.env.VOICE_GUILD_ID ?? null });
}
