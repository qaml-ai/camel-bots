/**
 * A small Discord REST client: per-route buckets learned from the rate-limit headers, a global limit (proactive 50/s
 * plus global 429s), 429 retry-after, a bounded queue and per-attempt and overall timeouts. Requests in one route are
 * sent one at a time, so a bucket's remaining count is never raced. Before each try, the guard on Discord's invalid
 * requests (invalid-requests.ts) may refuse it: DiscordHeldError.
 */

import { AppDmsStopped, type AppDmStops, type DmSource } from "./dm-stops.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_API_BASE } from "./api.ts";
import { createHash } from "node:crypto";
import { discordRoom, forgetDiscordRefusal, noteBotRefusal, noteDiscordResponse, rememberDiscordRefusal, repeatedRefusal, type RefusalKeys } from "./invalid-requests.ts";

export { DiscordHeldError } from "./invalid-requests.ts";

export interface RestOptions {
  dmStops?: AppDmStops;
  token: string;
  baseUrl?: string;
  /** Per attempt. */
  timeoutMs?: number;
  /** For the whole request, waits and retries included: a request that would have to wait past it fails instead. */
  deadlineMs?: number;
  /** Requests queued or in flight before new ones are refused. */
  maxQueue?: number;
  /** Retries after a 429 or a 5xx (5xx only for non-POST requests). */
  maxRetries?: number;
  /** Discord's global limit is 50 requests per second per bot token. */
  globalPerSecond?: number;
  /**
   * How many of globalPerSecond this process may send a second now (all of it by default; at least 1), since Discord
   * counts the token's requests from every process together (globalAllowance below, for processes that publish their
   * rates to each other).
   */
  globalAllowance?: () => number;
  userAgent?: string;
  /** Called when Discord answers 401 to a request made with the bot token: the token no longer works. */
  onUnauthorized?: () => void;
}

export interface RequestOptions {
  /** The caller knows this send or edit goes into a DM. */
  dm?: boolean;
  dmSource?: DmSource;
  dmStops?: AppDmStops;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  /** Send `Authorization: Bot …`. Interaction webhooks don't need it. */
  auth?: boolean;
  /** Retries after a 429 or a 5xx, instead of the client's `maxRetries` (0: fail at once, with the wait in the error). */
  retries?: number;
  /** Upload these with `body` as multipart: `files[n]`, the body as `payload_json` (with its `attachments`). */
  files?: Array<{ name: string; data: Uint8Array; contentType: string }>;
  /** A multipart form of these fields instead of a JSON body (a sticker's: its name, tags and `file`). */
  form?: Record<string, string | { name: string; data: Uint8Array; contentType: string }>;
  /** What the server's audit log says the action was for (X-Audit-Log-Reason). */
  reason?: string;
  /**
   * A webhook of the app's own (personas.ts), not an interaction's: its Unknown Webhook means deleted, not "the ack
   * hasn't reached Discord yet", so it isn't tried again.
   */
  ownWebhook?: boolean;
  /**
   * The longest it may wait on a rate limit, or for the requests ahead of it in its route (ms; Infinity: until the
   * deadline), asked again as it waits: past it, it fails at once (RateLimitedError, `impatient`). A bot's background
   * event's while the bot is backlogged (src/app/dispatcher.ts), so a slow bucket fails one call instead of holding up
   * the bot's other events.
   */
  maxWaitMs?: () => number;
  /**
   * The latest a wait on a rate limit, or for the requests ahead of it in its route, may end (epoch ms): a wait past it
   * fails at once (RateLimitedError, `impatient`). A bot's calls', a few seconds before its event's time limit, so a
   * slow bucket fails the call while its handler can still answer, rather than the whole event. A function is asked
   * again as it waits: an event's time can grow (EventClock).
   */
  waitBy?: number | (() => number);
  /** The latest a request may still be with Discord (epoch ms): past it, it fails with DiscordTimeoutError, so its handler can catch that rather than be stopped with it. */
  sendBy?: () => number;
  /** Told when the request ends, however it ends: its route, how long it took in all (waits, retries), and how much of that was Discord answering. */
  observe?: (call: { route: string; ms: number; sentMs: number }) => void;
  /**
   * Whose request it is, for the guard on Discord's invalid requests (invalid-requests.ts): a bot's (host.ts), whose
   * refused requests are counted apart, and held back past BOT_INVALID_MAX; a refusal of access or a permission is
   * remembered for the same request (REPEAT_FIRST_MS), and a route's past ROUTE_INVALID_MAX. Asked at each try.
   */
  who?: () => string | undefined;
  /** False: a refusal isn't remembered for the same request here, as its caller keeps its own (channel-lookups.ts). */
  remember?: boolean;
  /**
   * The person whose doing it is (the event's user, with `who`): their events' refused requests are counted apart for
   * the bot, and held past MEMBER_INVALID_MAX (invalid-requests.ts). Asked once a request.
   */
  actor?: () => string | undefined;
  /**
   * Sent even when the address is at the guard's ADDRESS_INVALID_MAX: what keeps the node connected (GET /gateway/bot).
   * An interaction's responses always are.
   */
  essential?: boolean;
}

/** An upload's attempt gets this many times the client's per-attempt time (still within the request's deadline). */
const UPLOAD_TIME = 3;
/** The wait bounds and observer a view supplies for each request (RequestOptions). */
type Patience = Pick<RequestOptions, "dm" | "dmSource" | "dmStops" | "maxWaitMs" | "waitBy" | "sendBy" | "observe" | "who" | "actor">;
/** How often a wait with `maxWaitMs` asks it again. */
const PATIENCE_TICK_MS = 250;
const timeOf = (at: number | (() => number) | undefined) => typeof at === "function" ? at() : at;
/** Tries again of an interaction webhook Discord doesn't know yet (250, 500 and 1000 ms apart). */
const UNKNOWN_WEBHOOK_RETRIES = 3;

/** Bounds on `fieldErrors`: how many fields it names, each one's characters, and the whole. */
const FIELD_ERRORS = Object.freeze({ fields: 5, each: 160, total: 600 });

/**
 * The fields Discord refused, from an error body's `errors` tree (`{ options: { 3: { description: { _errors: [{ code,
 * message }] } } } }`): "options[3].description: Must be between 1 and 100 in length." for each, joined with "; ". Up
 * to five fields, each cut short, then how many more: "Invalid Form Body" alone names none. Empty when there is no tree.
 */
export function fieldErrors(body: unknown): string {
  const tree = typeof body === "object" && body !== null ? (body as { errors?: unknown }).errors : undefined;
  const found: string[] = [];
  const walk = (node: unknown, path: string, depth: number) => {
    if (!node || typeof node !== "object" || depth > 12) return;
    const own = (node as { _errors?: unknown })._errors;
    if (Array.isArray(own)) {
      const messages = own.map(entry => typeof (entry as { message?: unknown })?.message === "string" ? (entry as { message: string }).message : typeof (entry as { code?: unknown })?.code === "string" ? (entry as { code: string }).code : "").filter(Boolean);
      if (messages.length) found.push(`${path || "body"}: ${[...new Set(messages)].join(" ")}`.slice(0, FIELD_ERRORS.each));
    }
    for (const [key, child] of Object.entries(node)) {
      if (key !== "_errors") walk(child, /^\d+$/.test(key) ? `${path}[${key}]` : path ? `${path}.${key}` : key, depth + 1);
    }
  };
  walk(tree, "", 0);
  if (!found.length) return "";
  const shown = found.slice(0, FIELD_ERRORS.fields);
  const text = shown.join("; ") + (found.length > shown.length ? `; and ${found.length - shown.length} more` : "");
  return text.length > FIELD_ERRORS.total ? `${text.slice(0, FIELD_ERRORS.total - 1)}…` : text;
}

export class DiscordApiError extends Error {
  readonly status: number;
  /** Discord's JSON error code, when there is one. */
  readonly code: number | undefined;
  readonly body: unknown;
  /** When each try's answer came, in ms after the request was made (more than one when it was tried again). */
  readonly attempts: readonly number[];
  constructor(method: string, route: string, status: number, body: unknown, attempts: readonly number[] = []) {
    const code = typeof body === "object" && body !== null && typeof (body as { code?: unknown }).code === "number" ? (body as { code: number }).code : undefined;
    const message = typeof body === "object" && body !== null && typeof (body as { message?: unknown }).message === "string" ? (body as { message: string }).message : "";
    // With the fields it refused: "400 (50035) Invalid Form Body" alone left publish_bot's reader nothing to fix.
    const fields = fieldErrors(body);
    super(`Discord ${method} ${route} failed: ${status}${code !== undefined ? ` (${code})` : ""}${message ? ` ${message}` : ""}${fields ? ` (${fields})` : ""}`);
    this.name = "DiscordApiError";
    this.status = status;
    this.code = code;
    this.body = body;
    this.attempts = attempts;
  }
}

export const finalDmRefusal = (error: unknown) => error instanceof DiscordApiError &&
  (error.code === 50007 || error.code === 50278 || error.code === 340002);

/** A stream or interactive turn gets no immediate fallback or lease retry for either refusal. */
export const dmDeliveryRefused = (error: unknown) => finalDmRefusal(error) || error instanceof AppDmsStopped ||
  (error instanceof DiscordApiError && dmStopCode(error.code));

function dmStopCode(code: number | undefined): code is 20026 | 40004 {
  return code === 20026 || code === 40004;
}

function dmRecipient(options: RequestOptions, opening: boolean, path: string, route: string): string {
  if (options.dmSource && "person" in options.dmSource && options.dmSource.person) return options.dmSource.person;
  if (opening) {
    const recipient = (options.body as { recipient_id?: unknown } | undefined)?.recipient_id;
    if (typeof recipient === "string" && recipient) return recipient;
  }
  return /^\/channels\/([^/?]+)/.exec(path)?.[1] ?? route;
}

/** Discord doesn't know an interaction's webhook (404, 10015): its token expired, or its ack never reached Discord. */
export function isUnknownWebhook(error: unknown): error is DiscordApiError {
  return error instanceof DiscordApiError && error.status === 404 && error.code === 10015;
}

export class RateLimitedError extends Error {
  readonly retryAfterMs: number;
  /** Discord's global limit (every request made with the token), not one route's bucket. */
  readonly global: boolean;
  /** Not waited for: longer than the request's `maxWaitMs` allowed then. */
  readonly impatient: boolean;
  constructor(route: string, retryAfterMs: number, global = false, impatient: boolean | "late" = false) {
    super(`Discord ${route} is ${global ? "globally " : ""}rate limited for ${Math.ceil(retryAfterMs)} ms` +
      (impatient === "late" ? ": not waited for, as the event would end first (try it again later, or do less in one event)"
        : impatient ? ": not waited for, as the bot's other events are waiting their turn (try it again later)" : ""));
    this.name = "RateLimitedError";
    this.retryAfterMs = retryAfterMs;
    this.global = global;
    this.impatient = impatient !== false;
  }
}

/** Discord didn't answer within the request's time. */
export class DiscordTimeoutError extends Error {
  constructor(route: string, timeoutMs: number) {
    super(`Discord ${route} timed out after ${timeoutMs} ms`);
    this.name = "DiscordTimeoutError";
  }
}

export class QueueFullError extends Error {
  constructor(max: number) {
    super(`the Discord request queue is full (${max})`);
    this.name = "QueueFullError";
  }
}

interface Bucket {
  remaining: number;
  resetAt: number;
}

const MAJOR_PARENTS = new Set(["channels", "guilds", "webhooks"]);

/**
 * The rate-limit route of a request: the method and path with ids replaced, except the major parameter (the first
 * channel, guild or webhook id and token), and reaction emoji collapsed. Requests with the same route share a bucket.
 */
export function routeOf(method: string, path: string): { route: string; major: string; interaction: boolean } {
  const segments = path.split("?")[0]!.split("/").filter(Boolean);
  const out: string[] = [];
  let major = "";
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const prev = segments[i - 1];
    if (prev === "activity-instances") {
      out.push(":instance");
      continue;
    }
    if (prev === "reactions") {
      out.push(":emoji");
      break;
    }
    if (!major && prev && MAJOR_PARENTS.has(prev) && /^\d+$/.test(seg)) {
      major = seg;
      out.push(seg);
      if (prev === "webhooks" && segments[i + 1] && !/^\d+$/.test(segments[i + 1]!) && segments[i + 1] !== "messages") {
        major += `/${segments[i + 1]}`;
        out.push(":token");
        i++;
      }
      continue;
    }
    out.push(/^\d+$/.test(seg) ? ":id" : seg);
  }
  const interaction = segments[0] === "interactions" || (segments[0] === "webhooks" && major.includes("/"));
  return { route: `${method} /${out.join("/")}`, major, interaction };
}

export class DiscordRest {
  readonly baseUrl: string;
  readonly #dmStops: AppDmStops | undefined;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #deadlineMs: number;
  readonly #maxQueue: number;
  readonly #maxRetries: number;
  readonly #globalPerSecond: number;
  readonly #globalAllowance: (() => number) | undefined;
  /** Requests counted against the global limit since this client was made, for a rate to publish. */
  #globalSent = 0;
  readonly #userAgent: string;
  readonly #onUnauthorized: (() => void) | undefined;
  #pending = 0;
  #globalUntil = 0;
  #globalWindow: number[] = [];
  /** route → the bucket hash Discord told us. */
  readonly #hashes = new Map<string, string>();
  /** bucket hash + major parameter (or the route, until the hash is known) → its state. */
  readonly #buckets = new Map<string, Bucket>();
  /** route + major parameter → the tail of its request chain. */
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(options: RestOptions) {
    this.#dmStops = options.dmStops;
    this.#token = options.token;
    this.baseUrl = (options.baseUrl ?? DEFAULT_API_BASE).replace(/\/$/, "");
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#deadlineMs = options.deadlineMs ?? 30_000;
    this.#maxQueue = options.maxQueue ?? 1000;
    this.#maxRetries = options.maxRetries ?? 3;
    this.#globalPerSecond = options.globalPerSecond ?? 50;
    this.#globalAllowance = options.globalAllowance;
    this.#userAgent = options.userAgent ?? "DiscordBot (https://github.com/qaml-ai/camel-bots, 0.1)";
    this.#onUnauthorized = options.onUnauthorized;
  }

  async checkDm() { await this.#dmStops?.check(); }

  /** This process's part of the token's global limit, a second. */
  get globalPerSecond(): number {
    const allowance = this.#globalAllowance?.() ?? this.#globalPerSecond;
    return Number.isFinite(allowance) ? Math.max(1, Math.min(this.#globalPerSecond, Math.floor(allowance))) : this.#globalPerSecond;
  }

  /** Requests counted against the global limit so far (a counter: its change over time is this process's rate). */
  get globalSent(): number {
    return this.#globalSent;
  }

  /** Requests queued or in flight. */
  get pending(): number {
    return this.#pending;
  }

  get<T = unknown>(path: string, options?: RequestOptions) {
    return this.request<T>("GET", path, options);
  }
  post<T = unknown>(path: string, options?: RequestOptions) {
    return this.request<T>("POST", path, options);
  }
  patch<T = unknown>(path: string, options?: RequestOptions) {
    return this.request<T>("PATCH", path, options);
  }
  put<T = unknown>(path: string, options?: RequestOptions) {
    return this.request<T>("PUT", path, options);
  }
  delete<T = unknown>(path: string, options?: RequestOptions) {
    return this.request<T>("DELETE", path, options);
  }

  /**
   * This client, each request of it waiting on a rate limit no longer than `maxWaitMs` allows (RequestOptions), unless
   * it says otherwise.
   */
  patient(maxWaitMs: () => number): DiscordRest {
    return this.within({ maxWaitMs });
  }

  /** This client, each request with these wait bounds and observer (RequestOptions), unless it says otherwise. */
  within(patience: Patience): DiscordRest {
    const request = (method: string, path: string, options: RequestOptions = {}) => this.request(method, path, { ...patience, ...options });
    const verbs: Record<string, string> = { get: "GET", post: "POST", patch: "PATCH", put: "PUT", delete: "DELETE" };
    return new Proxy(this, {
      get: (target, key) => {
        if (key === "request") return request;
        if (key === "within") return (more: Patience) => target.within({ ...patience, ...more });
        if (key === "patient") return (maxWaitMs: () => number) => target.within({ ...patience, maxWaitMs });
        if (key === "checkDm" && patience.dmStops) return () => patience.dmStops!.check();
        if (typeof key === "string" && verbs[key]) return (path: string, options?: RequestOptions) => request(verbs[key]!, path, options);
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    if (this.#pending >= this.#maxQueue) throw new QueueFullError(this.#maxQueue);
    const started = performance.now();
    const spent = { sentMs: 0 };
    this.#pending++;
    const { route, major, interaction } = routeOf(method, path);
    const lockKey = `${route}|${major}`;
    const deadline = Date.now() + this.#deadlineMs;
    // Its turn in its route: once the requests before it there are done.
    const previous = this.#locks.get(lockKey);
    const turn = previous ? previous.then(() => {}, () => {}) : Promise.resolve();
    const run = (previous && (options.maxWaitMs || options.waitBy !== undefined) ? this.#waitTurn(turn, options, route) : turn)
      .then(() => this.#send<T>(method, path, options, route, major, interaction, deadline, spent));
    // One that gave up before its turn leaves the next waiting for the requests before it.
    const tail = run.then(() => {}, () => turn);
    this.#locks.set(lockKey, tail);
    try {
      return await run;
    } finally {
      this.#pending--;
      if (this.#locks.get(lockKey) === tail) this.#locks.delete(lockKey);
      try { options.observe?.({ route, ms: performance.now() - started, sentMs: spent.sentMs }); } catch {}
    }
  }

  #bucketKey(route: string, major: string): string {
    const hash = this.#hashes.get(route);
    return hash ? `${hash}|${major}` : `${route}|${major}`;
  }

  /**
   * Wait until `at`, failing at once when that is past the deadline or `waitBy`, or longer than `maxWaitMs` allows
   * (asked again as it waits).
   */
  async #waitUntil(at: number, deadline: number, route: string, global = false, { maxWaitMs, waitBy }: Patience = {}): Promise<void> {
    for (;;) {
      const wait = at - Date.now();
      if (wait <= 0) return;
      if (at > deadline) throw new RateLimitedError(route, wait, global);
      const by = timeOf(waitBy);
      if (by !== undefined && at > by) throw new RateLimitedError(route, wait, global, "late");
      if (maxWaitMs && wait > maxWaitMs()) throw new RateLimitedError(route, wait, global, true);
      await sleep(maxWaitMs ? Math.min(wait, PATIENCE_TICK_MS) : wait);
    }
  }

  /** Wait for `turn` (the requests before this one in its route) while `maxWaitMs` and `waitBy` allow, asked again as it waits. */
  async #waitTurn(turn: Promise<void>, { maxWaitMs, waitBy }: Patience, route: string): Promise<void> {
    const started = Date.now();
    const done = turn.then(() => true);
    for (;;) {
      const now = Date.now();
      const waited = now - started;
      const by = timeOf(waitBy);
      if (by !== undefined && now >= by) throw new RateLimitedError(route, waited, false, "late");
      const left = Math.min(maxWaitMs ? maxWaitMs() - waited : Infinity, by !== undefined ? by - now : Infinity);
      if (left < 0) throw new RateLimitedError(route, waited, false, true);
      if (await Promise.race([done, sleep(Math.min(left, PATIENCE_TICK_MS) + 1, false)])) return;
    }
  }

  async #waitGlobal(deadline: number, route: string, patience: Patience = {}): Promise<void> {
    await this.#waitUntil(this.#globalUntil, deadline, route, true, patience);
    for (;;) {
      const now = Date.now();
      while (this.#globalWindow.length && this.#globalWindow[0]! <= now - 1000) this.#globalWindow.shift();
      if (this.#globalWindow.length < this.globalPerSecond) {
        this.#globalWindow.push(now);
        this.#globalSent++;
        return;
      }
      await this.#waitUntil(this.#globalWindow[0]! + 1000, deadline, route, true, patience);
    }
  }

  async #send<T>(method: string, path: string, options: RequestOptions, route: string, major: string, interaction: boolean, deadline: number, spent: { sentMs: number }): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(options.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { "user-agent": this.#userAgent };
    if (options.auth !== false) headers.authorization = `Bot ${this.#token}`;
    if (options.reason) headers["x-audit-log-reason"] = encodeURIComponent(options.reason.slice(0, 512));
    // Multipart sets its own content type, with the boundary.
    const upload = !!options.files?.length || !!options.form;
    if (options.body !== undefined && !upload) headers["content-type"] = "application/json";
    const maxRetries = options.retries ?? this.#maxRetries;
    const started = Date.now();
    const answered: number[] = [];

    // An interaction's own responses; a persona's webhook (ownWebhook) is a bot's message like any other.
    const essential = (interaction && !options.ownWebhook) || options.essential === true;
    const openingDm = method === "POST" && path === "/users/@me/channels";
    const dm = options.dm || openingDm;
    const stops = dm ? options.dmStops ?? this.#dmStops : undefined;
    if (stops) await stops.check();
    const keys = options.who && !essential ? refusalKeys(method, path, options) : undefined;
    // A refusal, remembered for the bot when it says the same request would be refused again (invalid-requests.ts).
    const refused = (error: DiscordApiError) => {
      const who = options.who?.();
      if (who && keys && error.status === 403 && options.remember !== false) rememberDiscordRefusal(who, keys, error.code, { method, route, status: error.status, body: error.body });
      return error;
    };
    for (let attempt = 0; ; attempt++) {
      // The same request Discord refused just before is told the same, and not sent.
      const again = options.remember === false ? undefined : repeatedRefusal(options.who?.(), keys);
      if (again) throw new DiscordApiError(again.method, again.route, again.status, again.body);
      // Held ones fail before they wait their turn.
      discordRoom(route, options.who?.(), essential, keys);
      // Interaction webhooks aren't bound by the bot's global limit.
      if (!interaction) await this.#waitGlobal(deadline, route, options);
      const bucket = this.#buckets.get(this.#bucketKey(route, major));
      if (bucket && bucket.remaining <= 0) await this.#waitUntil(bucket.resetAt, deadline, route, false, options);
      if (bucket && bucket.remaining > 0) bucket.remaining--;

      if (stops) await stops.check();
      const sendBy = options.sendBy?.() ?? Infinity;
      if (sendBy <= Date.now()) throw new RateLimitedError(route, 0, false, "late");
      const timeout = Math.min(this.#timeoutMs * (upload ? UPLOAD_TIME : 1), deadline - Date.now(), sendBy - Date.now());
      if (timeout <= 0) throw new RateLimitedError(route, 0);
      // Again once its waits are over: requests queued at once all passed the first while the count was low.
      discordRoom(route, options.who?.(), essential, keys);
      let response: Response;
      let text: string;
      const sent = performance.now();
      try {
        try {
          response = await fetch(url, {
            method,
            headers,
            body: options.form ? form(options.form) : options.files?.length ? multipart(options.body, options.files) : options.body === undefined ? undefined : JSON.stringify(options.body),
            signal: AbortSignal.timeout(timeout),
          });
        } catch (error) {
          if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
            throw new DiscordTimeoutError(route, timeout);
          }
          throw error;
        }
        noteDiscordResponse(response.status, response.headers.get("x-ratelimit-scope"), route, options.who?.());
        this.#learn(route, major, response.headers);
        answered.push(Date.now() - started);
        text = await response.text();
      } finally {
        spent.sentMs += performance.now() - sent;
      }

      let body: unknown = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }

      const code = (body as { code?: number } | null)?.code;
      if (keys && response.status === 403) { const who = options.who?.(); if (who) noteBotRefusal(who, keys, typeof code === "number" ? code : undefined); }
      if (dm && (method === "POST" || method === "PATCH") && !path.endsWith("/typing") && !response.ok && (dmStopCode(code) || code === 340002)) {
        if (stops) {
          const detail = (body as { message?: unknown })?.message;
          const message = typeof detail === "string" ? detail : "";
          if (code === 340002) await stops.limited(dmRecipient(options, openingDm, path, route), message, options.dmSource);
          else await stops.stop(code, message, options.dmSource);
        }
        throw refused(new DiscordApiError(method, route, response.status, body, answered));
      }
      if (dm && !response.ok && (code === 50007 || code === 50278)) throw refused(new DiscordApiError(method, route, response.status, body, answered));
      if (response.status === 429) {
        const retryAfterMs = retryAfter(response.headers, body);
        const global = response.headers.get("x-ratelimit-global") === "true" || (body as { global?: unknown } | null)?.global === true;
        if (global) this.#globalUntil = Math.max(this.#globalUntil, Date.now() + retryAfterMs);
        else {
          const key = this.#bucketKey(route, major);
          this.#buckets.set(key, { remaining: 0, resetAt: Math.max(this.#buckets.get(key)?.resetAt ?? 0, Date.now() + retryAfterMs) });
        }
        if (attempt >= maxRetries) throw new RateLimitedError(route, retryAfterMs, global);
        continue;
      }
      if (response.status >= 500 && method !== "POST" && attempt < maxRetries) {
        await this.#waitUntil(Date.now() + 250 * 2 ** attempt, deadline, route);
        continue;
      }
      // An interaction's webhook used right after its ack can reach Discord before the ack has: Unknown Webhook. Its
      // handler's first reply came 150-330 ms after the ack each time it happened. Nothing was sent, so a POST too is
      // tried again; a token that really expired (15 minutes) costs these waits once. So does an interaction whose ack
      // Discord never took (it reached Discord past 3 s: "The application did not respond"): its webhook never exists.
      // The error's `attempts` help tell them apart (host.ts reports `interaction_unknown_webhook`).
      if (response.status === 404 && interaction && !options.ownWebhook && (body as { code?: unknown } | null)?.code === 10015 && attempt < UNKNOWN_WEBHOOK_RETRIES) {
        await this.#waitUntil(Date.now() + 250 * 2 ** attempt, deadline, route);
        continue;
      }
      if (response.status === 401 && options.auth !== false) this.#onUnauthorized?.();
      if (!response.ok) throw refused(new DiscordApiError(method, route, response.status, body, answered));
      if (keys) { const who = options.who?.(); if (who) forgetDiscordRefusal(who, keys); }
      return body as T;
    }
  }

  #learn(route: string, major: string, headers: Headers): void {
    const hash = headers.get("x-ratelimit-bucket");
    const remaining = headers.get("x-ratelimit-remaining");
    const resetAfter = headers.get("x-ratelimit-reset-after");
    if (hash) this.#hashes.set(route, hash);
    if (remaining === null || resetAfter === null) return;
    const key = this.#bucketKey(route, major);
    this.#buckets.set(key, { remaining: Number(remaining), resetAt: Date.now() + Number(resetAfter) * 1000 });
    if (this.#buckets.size > 10_000) this.#prune();
  }

  /** Interaction tokens and channels make new buckets forever; forget the ones that have reset. */
  #prune(): void {
    const now = Date.now();
    for (const [key, bucket] of this.#buckets) if (bucket.resetAt <= now) this.#buckets.delete(key);
  }
}

/**
 * A bot's request's keys for the guard's memory of refusals (invalid-requests.ts): its target and its route.
 * - The target: the method and path, and the body. A message's (sent or edited) by its fields only, so a member's
 *   command posting in a channel the bot can't post in is the same request whatever it says, while a file (Attach
 *   Files) or a reply (Read Message History) is another. Anything else by its whole body: one person's DM, a channel
 *   made in one category, a member moved to one voice channel, each its own.
 * - The route: the path with the ids a member can vary (members, users, messages, bans, reactions) as :id, its
 *   channel, server and roles kept, and the body's fields: so a role above the bot's own is held, not every role.
 */
function refusalKeys(method: string, path: string, options: RequestOptions): RefusalKeys {
  const actor = options.actor?.();
  // A webhook's thread (a persona's) is its own target, though it goes as a query.
  const base = path.split("?")[0]!, thread = options.query?.thread_id, body = options.body;
  const at = thread === undefined ? base : `${base}?thread_id=${thread}`;
  const fields = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).sort().join(",") : Array.isArray(body) ? "[]" : "";
  const shape = `${fields}${options.files?.length ? "+files" : ""}${options.form ? "+form" : ""}`;
  const message = /^\/channels\/\d+\/messages(?:\/\d+)?$/.test(base) || /^\/webhooks\/\d+\/[^/]+(?:\/messages\/[^/]+)?$/.test(base);
  const whole = message || body === undefined ? shape : `${shape} ${createHash("sha256").update(JSON.stringify(body)).digest("base64url").slice(0, 22)}`;
  return {
    target: `${method} ${at} ${whole}`,
    route: `${method} ${at.replace(/\/(members|users|messages|bans|reactions)\/[^/]+/g, "/$1/:id")} ${shape}`,
    ...(actor ? { actor } : {}),
  };
}

function multipart(body: unknown, files: NonNullable<RequestOptions["files"]>): FormData {
  const form = new FormData();
  form.append("payload_json", JSON.stringify(body ?? {}));
  files.forEach((file, i) => form.append(`files[${i}]`, new Blob([file.data as Uint8Array<ArrayBuffer>], { type: file.contentType }), file.name));
  return form;
}

function form(fields: NonNullable<RequestOptions["form"]>): FormData {
  const out = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === "string") out.append(name, value);
    else out.append(name, new Blob([value.data as Uint8Array<ArrayBuffer>], { type: value.contentType }), value.name);
  }
  return out;
}

function retryAfter(headers: Headers, body: unknown): number {
  const fromBody = (body as { retry_after?: unknown } | null)?.retry_after;
  if (typeof fromBody === "number" && Number.isFinite(fromBody)) return Math.max(0, fromBody * 1000);
  const fromHeader = Number(headers.get("retry-after"));
  return Number.isFinite(fromHeader) && fromHeader > 0 ? fromHeader * 1000 : 1000;
}

/**
 * One process's allowance of a token's global limit (`limit` a second), from the rates the other processes sending with
 * it last published (`others`, a second each). Whatever the others leave, less a fifth of the limit for them to grow
 * into before they publish again, so a busy process isn't throttled while the rest are idle; and never less than an
 * even split among the processes sending now (itself and each other above `idle` a second), so when all are busy each
 * gets its part (the headroom kept even then, while there are others at all). Processes that send nothing (a gateway
 * node whose bots are quiet) take none.
 */
export function globalAllowance(limit: number, others: number[], { headroom = 0.2, idle = 0.5 } = {}): number {
  const used = others.reduce((sum, rate) => sum + Math.max(0, rate), 0);
  if (!others.length) return limit;
  const senders = 1 + others.filter((rate) => rate > idle).length;
  return Math.max(Math.min(limit / senders, limit * (1 - headroom)), limit * (1 - headroom) - used);
}
