import { createHash } from "node:crypto";
import { HostError } from "../discord/index.ts";

/**
 * ER:LC's private server API (Police Roleplay Community's PRC API, https://apidocs.erlc.gg) for bots:
 * ctx.roblox.erlc (src/app/roblox-host.ts) and the log feed that turns new log entries into `erlc` events
 * (src/app/erlc-feed.ts). One per node, shared by every bot on it.
 *
 * - **Reads** are one request: GET /v2/server with every part asked for, kept 5 s per private server (its internal id,
 *   the server key's part after the dash, which never changes), so the bots of one server and the feed share it.
 * - **Keys**: a private server's key (the bot's secret) goes in `Server-Key`. With camel's PRC application key
 *   (ERLC_API_KEY) it goes in `Authorization` too: PRC refuses unauthenticated requests made for many servers from one
 *   address (code 2005), and every bot on a node shares its addresses.
 * - **Rate limits**: PRC's windows (X-RateLimit-Bucket, -Remaining, -Reset as an epoch) are kept per bucket, the
 *   application's own (`global`, or per address unauthenticated) and each server's (`command`: 1 per 5 s). A spent
 *   window fails at once, saying when to try again; a 429 stops that bucket for its whole Retry-After, never asked again
 *   sooner (PRC blocks clients that do). A key PRC keeps refusing (403) is left alone for KEY_REST_MS: its owner made a
 *   new one, and PRC blocks clients that keep sending failing requests.
 */

/** A player as PRC names them: `Name:Id`. */
export interface ErlcPlayerRef { name: string; id: number }
export interface ErlcPlayer extends ErlcPlayerRef {
  team: string;
  /** Normal, Server Moderator, Server Administrator, Server Owner, ... */
  permission: string;
  callsign: string | null;
  wantedStars: number;
  location: { x: number; z: number; postal: string; street: string; building: string } | null;
}
export interface ErlcServer {
  name: string;
  ownerId: number;
  coOwnerIds: number[];
  players: number;
  maxPlayers: number;
  joinKey: string;
  accountVerification: string;
  teamBalance: boolean;
}
export interface ErlcVehicle { name: string; owner: string; plate: string; texture: string; color: string }
/** One log entry, as the feed delivers it and the reads list it; `at` in ms. */
export type ErlcEntry =
  | { type: "join" | "leave"; at: number; player: ErlcPlayerRef }
  | { type: "kill"; at: number; killer: ErlcPlayerRef; killed: ErlcPlayerRef }
  | { type: "command"; at: number; player: ErlcPlayerRef; command: string }
  | { type: "modcall"; at: number; caller: ErlcPlayerRef; moderator: ErlcPlayerRef | null }
  | { type: "emergency"; at: number; team: string; caller: number; number: number; description: string; place: string; players: number[] };
export type ErlcEntryType = ErlcEntry["type"];
export const ERLC_ENTRY_TYPES: readonly ErlcEntryType[] = ["join", "leave", "kill", "command", "modcall", "emergency"];

/** Everything one read gives. */
export interface ErlcSnapshot {
  /** The private server's internal id: the part of its key after the dash. */
  id: string;
  server: ErlcServer;
  players: ErlcPlayer[];
  /** Roblox ids in the join queue, first in line first. */
  queue: number[];
  staff: { admins: ErlcPlayerRef[]; mods: ErlcPlayerRef[]; helpers: ErlcPlayerRef[] };
  vehicles: ErlcVehicle[];
  /** Oldest first, every kind together. */
  logs: ErlcEntry[];
}

/** How long one read is kept. */
export const ERLC_CACHE_MS = 5_000;
/** How long a key PRC refused is left alone. */
export const KEY_REST_MS = 10 * 60_000;
/** Refusals in a row that rest a key. */
const KEY_REFUSALS = 3;
const TIMEOUT_MS = 10_000;
const PARTS = ["Players", "Staff", "JoinLogs", "Queue", "KillLogs", "CommandLogs", "ModCalls", "EmergencyCalls", "Vehicles"];

/** A server key: its secret part, a dash, its internal id. */
const KEY = /^([A-Za-z0-9]{4,128})-([A-Za-z0-9]{4,128})$/;
/** The internal id of a server key (shareable: it names the server), or null when it isn't one. */
export function serverIdOf(key: string): string | null {
  return KEY.exec(key.trim())?.[2] ?? null;
}

export function playerRef(value: unknown): ErlcPlayerRef | null {
  if (typeof value !== "string") return null;
  const at = value.lastIndexOf(":");
  const id = Number(value.slice(at + 1));
  return at > 0 && Number.isSafeInteger(id) ? { name: value.slice(0, at), id } : null;
}

/** An entry's fingerprint: entries of one second are told apart by it. */
export const entryKey = (entry: ErlcEntry) => createHash("sha256").update(JSON.stringify(entry)).digest("base64url").slice(0, 16);

/** PRC's words for a refusal, by its code, said to the bot. */
function refusal(code: number | undefined, status: number, secret: string, said: string): string {
  switch (code) {
    case 2000: case 2001: case 2002: return `PRC refused the ER:LC server key in ${secret}: it is wrong or was regenerated. Its owner copies the key again (private server settings, ER:LC API) and saves it on the bot's page`;
    case 2004: return "PRC has banned this server's key from its API";
    case 2005: return "PRC refuses camel's requests for this server (camel's ER:LC application key isn't set up): try again later";
    case 3001: return "PRC refused the command: it isn't a command";
    case 3002: return "the ER:LC server is offline (nobody is in it): commands need someone in the server";
    case 4000: return "PRC says camel may not run commands on this server: its owner authorizes camel's ER:LC app first";
    case 4002: return "PRC doesn't let applications run that command";
    case 4003: return "PRC refused the message: its text is prohibited";
    case 9999: return "the ER:LC server's module is out of date: kick everyone from the private server, then try again";
    default: return `PRC answered ${status}${said ? `: ${said}` : ""}`;
  }
}

export interface ErlcOptions {
  /** camel's PRC application key (ERLC_API_KEY): sent as `Authorization` on every request. */
  apiKey?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  base?: string;
}

export class Erlc {
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #base: string;
  readonly #apiKey: string | undefined;
  readonly #reads = new Map<string, { expires: number; value: Promise<ErlcSnapshot> }>();
  /** Bucket → until when it is spent (ms). */
  readonly #spent = new Map<string, number>();
  /** Server id → refusals in a row, and until when its key rests. */
  readonly #refused = new Map<string, { count: number; until: number; key: string }>();

  constructor(options: ErlcOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#base = (options.base ?? "https://api.erlc.gg").replace(/\/$/, "");
    this.#apiKey = options.apiKey || undefined;
  }

  /** Whether camel has its PRC application key (requests for many servers need it). */
  get authenticated(): boolean { return this.#apiKey !== undefined; }

  /** The buckets a request for `server` (and `route`) falls in before PRC says which. */
  #buckets(server: string, route: "read" | "command"): string[] {
    return [this.#apiKey ? "global" : "unauthenticated-global", ...(this.#apiKey ? [] : [`unauthenticated-server:${server}`]), ...(route === "command" ? [`command:${server}`] : [])];
  }

  /** A bucket's name for keeping: the application's and the address's are one for every server, the rest per server. */
  static #named(bucket: string, server: string): string {
    return bucket === "global" || bucket === "unauthenticated-global" || bucket === "invalid-requests" ? bucket : `${bucket}:${server}`;
  }

  async #request(key: string, secret: string, route: "read" | "command", init: { method: string; path: string; body?: unknown }): Promise<unknown> {
    const server = serverIdOf(key);
    if (!server) throw new HostError(`${secret} doesn't hold an ER:LC server key (it looks like letters, a dash, then more letters): its owner copies it from the private server's settings (ER:LC API)`);
    const now = this.#now();
    const rest = this.#refused.get(server);
    if (rest && rest.key === key && rest.until > now) {
      throw new HostError(`PRC kept refusing the ER:LC server key in ${secret}, so camel stopped using it for ${Math.ceil((rest.until - now) / 60_000)} min: its owner copies the key again and saves it on the bot's page`);
    }
    for (const bucket of this.#buckets(server, route)) {
      const until = this.#spent.get(bucket) ?? 0;
      if (until > now) throw new HostError(`PRC's rate limit for ${route === "command" ? "commands on this server" : "ER:LC reads"} is used up: try again in ${Math.ceil((until - now) / 1000)} s`);
    }
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}${init.path}`, {
        method: init.method,
        headers: { accept: "application/json", "server-key": key, ...(this.#apiKey ? { authorization: this.#apiKey } : {}), ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new HostError("PRC's API didn't answer: try again in a minute");
    }
    const bucket = Erlc.#named(response.headers.get("x-ratelimit-bucket") ?? this.#buckets(server, route).at(-1)!, server);
    const remaining = Number(response.headers.get("x-ratelimit-remaining"));
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    if (response.status === 429) {
      const retry = Number(response.headers.get("retry-after"));
      const until = this.#now() + (Number.isFinite(retry) && retry > 0 ? retry * 1000 : 60_000);
      this.#spent.set(bucket, until);
      console.log(JSON.stringify({ type: "erlc_rate_limited", bucket, retryAfterS: Math.round((until - this.#now()) / 1000) }));
      throw new HostError(`PRC's rate limit for ${route === "command" ? "commands on this server" : "ER:LC reads"} is used up: try again in ${Math.ceil((until - this.#now()) / 1000)} s`);
    }
    if (response.headers.has("x-ratelimit-remaining") && remaining <= 0 && Number.isFinite(reset)) this.#spent.set(bucket, reset * 1000);
    const text = await response.text();
    let body: { code?: number; message?: string } & Record<string, unknown> = {};
    try { body = text ? JSON.parse(text) : {}; } catch {}
    if (response.status >= 200 && response.status < 300) {
      this.#refused.delete(server);
      return body;
    }
    // A key PRC refuses again and again rests: it was regenerated, and PRC blocks clients that keep failing.
    if (response.status === 403 || response.status === 401) {
      const last = this.#refused.get(server);
      const count = last && last.key === key ? last.count + 1 : 1;
      this.#refused.set(server, { count, key, until: count >= KEY_REFUSALS ? this.#now() + KEY_REST_MS : 0 });
    }
    if (body.code === 2005) console.error(JSON.stringify({ type: "erlc_unauthenticated_refused", server }));
    throw new HostError(refusal(typeof body.code === "number" ? body.code : undefined, response.status, secret, typeof body.message === "string" ? body.message.slice(0, 200) : ""));
  }

  /** Everything about a private server now (kept ERLC_CACHE_MS); `secret` names its key in errors. */
  snapshot(key: string, secret: string): Promise<ErlcSnapshot> {
    const server = serverIdOf(key) ?? "";
    const cacheKey = `${server}:${createHash("sha256").update(key).digest("base64url")}`;
    const hit = this.#reads.get(cacheKey);
    if (hit && hit.expires > this.#now()) return hit.value;
    const entry = { expires: Infinity, value: this.#read(key, secret) };
    this.#reads.set(cacheKey, entry);
    entry.value.then(() => { entry.expires = this.#now() + ERLC_CACHE_MS; }, () => { if (this.#reads.get(cacheKey) === entry) this.#reads.delete(cacheKey); });
    // Old reads go: a node holds a few hundred servers at most.
    if (this.#reads.size > 2_000) for (const [name, read] of this.#reads) if (read.expires < this.#now()) this.#reads.delete(name);
    return entry.value;
  }

  async #read(key: string, secret: string): Promise<ErlcSnapshot> {
    const raw = await this.#request(key, secret, "read", { method: "GET", path: `/v2/server?${PARTS.map(part => `${part}=true`).join("&")}` }) as Record<string, any>;
    const refs = (map: unknown): ErlcPlayerRef[] => map && typeof map === "object" ? Object.entries(map as Record<string, string>).map(([id, name]) => ({ id: Number(id), name: String(name) })) : [];
    const ms = (seconds: unknown) => typeof seconds === "number" ? seconds * 1000 : 0;
    const logs: ErlcEntry[] = [];
    for (const log of raw.JoinLogs ?? []) {
      const player = playerRef(log.Player);
      if (player) logs.push({ type: log.Join ? "join" : "leave", at: ms(log.Timestamp), player });
    }
    for (const log of raw.KillLogs ?? []) {
      const killer = playerRef(log.Killer), killed = playerRef(log.Killed);
      if (killer && killed) logs.push({ type: "kill", at: ms(log.Timestamp), killer, killed });
    }
    for (const log of raw.CommandLogs ?? []) {
      const player = playerRef(log.Player);
      if (player) logs.push({ type: "command", at: ms(log.Timestamp), player, command: String(log.Command ?? "") });
    }
    for (const log of raw.ModCalls ?? []) {
      const caller = playerRef(log.Caller);
      if (caller) logs.push({ type: "modcall", at: ms(log.Timestamp), caller, moderator: playerRef(log.Moderator) });
    }
    for (const call of raw.EmergencyCalls ?? []) {
      logs.push({ type: "emergency", at: ms(call.StartedAt), team: String(call.Team ?? ""), caller: Number(call.Caller) || 0, number: Number(call.CallNumber) || 0,
        description: String(call.Description ?? ""), place: String(call.PositionDescriptor ?? ""), players: Array.isArray(call.Players) ? call.Players.map(Number) : [] });
    }
    logs.sort((a, b) => a.at - b.at);
    return {
      id: serverIdOf(key)!,
      server: {
        name: String(raw.Name ?? ""), ownerId: Number(raw.OwnerId) || 0, coOwnerIds: Array.isArray(raw.CoOwnerIds) ? raw.CoOwnerIds.map(Number) : [],
        players: Number(raw.CurrentPlayers) || 0, maxPlayers: Number(raw.MaxPlayers) || 0, joinKey: String(raw.JoinKey ?? ""),
        accountVerification: String(raw.AccVerifiedReq ?? ""), teamBalance: raw.TeamBalance === true,
      },
      players: (raw.Players ?? []).flatMap((player: Record<string, any>) => {
        const ref = playerRef(player.Player);
        if (!ref) return [];
        const at = player.Location;
        return [{ ...ref, team: String(player.Team ?? ""), permission: String(player.Permission ?? ""), callsign: player.Callsign ?? null, wantedStars: Number(player.WantedStars) || 0,
          location: at ? { x: Number(at.LocationX) || 0, z: Number(at.LocationZ) || 0, postal: String(at.PostalCode ?? ""), street: String(at.StreetName ?? ""), building: String(at.BuildingNumber ?? "") } : null }];
      }),
      queue: Array.isArray(raw.Queue) ? raw.Queue.map(Number) : [],
      staff: { admins: refs(raw.Staff?.Admins), mods: refs(raw.Staff?.Mods), helpers: refs(raw.Staff?.Helpers) },
      vehicles: (raw.Vehicles ?? []).map((vehicle: Record<string, any>) => ({ name: String(vehicle.Name ?? ""), owner: String(vehicle.Owner ?? ""), plate: String(vehicle.Plate ?? ""), texture: String(vehicle.Texture ?? ""), color: String(vehicle.ColorName ?? vehicle.ColorHex ?? "") })),
      logs,
    };
  }

  /** Run a command in the private server (`:h hello`), as its virtual server management: PRC's answer. */
  async command(key: string, secret: string, command: string): Promise<{ message: string }> {
    if (typeof command !== "string" || !command.trim().startsWith(":") || command.length > 500) throw new HostError("an ER:LC command is text starting with \":\" (\":h Hello\"), 500 characters at most");
    const answer = await this.#request(key, secret, "command", { method: "POST", path: "/v2/server/command", body: { command: command.trim() } }) as { message?: string };
    return { message: typeof answer.message === "string" ? answer.message : "Success" };
  }
}

/**
 * What a feed knows of a server's logs: the newest second it saw, and the entries of that second (by fingerprint),
 * so one arriving later in the same second still counts as new.
 */
export interface ErlcCursor { at: number; seen: string[] }

/** The entries of `logs` newer than `cursor`, and the cursor after them. A first read (no cursor) delivers none. */
export function newEntries(logs: readonly ErlcEntry[], cursor: ErlcCursor | null): { entries: ErlcEntry[]; cursor: ErlcCursor } {
  const newest = logs.reduce((most, entry) => Math.max(most, entry.at), cursor?.at ?? 0);
  const next: ErlcCursor = { at: newest, seen: logs.filter(entry => entry.at === newest).map(entryKey) };
  if (newest === cursor?.at) next.seen = [...new Set([...cursor.seen, ...next.seen])];
  if (!cursor) return { entries: [], cursor: next };
  const seen = new Set(cursor.seen);
  return { entries: logs.filter(entry => entry.at > cursor.at || (entry.at === cursor.at && !seen.has(entryKey(entry)))), cursor: next };
}
