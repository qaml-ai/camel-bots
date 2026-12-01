/**
 * Durable, isolate-shared `BotChatBreaker` for Cloudflare Workers.
 *
 * On Node, `BotChatBreaker` kept its sliding-window timestamps and cooldowns in process memory for the
 * lifetime of the node. On Workers, constructing a fresh `BotChatBreaker` per request reset every window
 * on every gateway dispatch, so bot-to-bot loops could never trip `channelPerMinute` or `pairPerMinute`.
 *
 * `WorkerBotChatBreaker`:
 * 1. Keeps pure-data timestamp maps (`sent`, `pausedAt`) in an isolate-level `BotChatBreakerState`
 *    (no I/O handles, safe across requests).
 * 2. When `BOT_LIMITS` (`BotLimitsDO`) is bound, syncs per-channel windows (`chat_sent`, `chat_paused`)
 *    under `idFromName(\`bot-chat:${channel}\`)` before and after bot-message routing. Pauses store the
 *    trip timestamp `now` (never a future `until` beyond `now + 60_000`), so `BotLimitsDO`'s
 *    `unionWindows(..., now - keepMs, now + 60_000)` merges them cleanly across isolates without any
 *    changes to `BotLimitsDO`.
 * 3. Fails open if the DO is unavailable or slow (`syncTimeoutMs`), falling back to isolate memory.
 */
import {
  BotChatBreaker,
  HEAR_BOTS_LIMITS,
  type BotAuthor,
  type BotChatBreakerOptions,
  type BreakerTripNote,
} from "../../src/discord/hear-bots.ts";
import { unionWindows } from "../../src/shared/time-windows.ts";
import type { Snowflake } from "../../src/types.ts";
import {
  BOT_LIMITS_LOG_INTERVAL_MS,
  BOT_LIMITS_SYNC_TIMEOUT_MS,
  type BotLimitWindows,
  type BotLimitsNamespaceLike,
} from "./bot-limits-do.ts";

const MINUTE = 60_000;
const SENT_LIMITER = "chat_sent";
const PAUSED_LIMITER = "chat_paused";
const MAX_STATE_KEYS = 20_000;

/** Pure-data state shared across requests inside a single Worker isolate. */
export interface BotChatBreakerState {
  sent: Map<string, number[]>;
  pausedAt: Map<string, number[]>;
  checks: number;
  failures: number;
  lastFailureLogAt?: number;
}

export function createBotChatBreakerState(): BotChatBreakerState {
  return { sent: new Map(), pausedAt: new Map(), checks: 0, failures: 0 };
}

export interface WorkerBotChatBreakerOptions extends Omit<BotChatBreakerOptions, "limits"> {
  /** Override rate/cooldown limits (widened from literal defaults for tests). */
  limits?: Partial<{ channelPerMinute: number; pairPerMinute: number; cooldownMs: number; depth: number }>;
  /** Pure-data state kept across requests in this isolate. */
  state?: BotChatBreakerState;
  /** Optional `BotLimitsDO` namespace for cross-isolate sliding-window durability. */
  namespace?: BotLimitsNamespaceLike;
  /** `x-internal-secret` header for `BotLimitsDO`. */
  secret?: string;
  /** Per-sync timeout in ms (default: `BOT_LIMITS_SYNC_TIMEOUT_MS`). */
  timeoutMs?: number;
}

function keyBelongsToChannel(key: string, channel: Snowflake): boolean {
  return (
    key === `channel:${channel}` ||
    key.startsWith(`pair:${channel}:`) ||
    key.startsWith(`depth:${channel}:`)
  );
}

/**
 * `BotChatBreaker` backed by isolate-level state and optional `BotLimitsDO` cross-isolate sync.
 */
export class WorkerBotChatBreaker extends BotChatBreaker {
  readonly #limits: { channelPerMinute: number; pairPerMinute: number; cooldownMs: number; depth: number };
  readonly #now: () => number;
  readonly #tripped: (note: BreakerTripNote) => void;
  readonly #state: BotChatBreakerState;
  readonly #namespace?: BotLimitsNamespaceLike;
  readonly #secret?: string;
  readonly #timeoutMs: number;
  readonly #dirtyChannels = new Set<Snowflake>();

  constructor(options: WorkerBotChatBreakerOptions = {}) {
    super(options as BotChatBreakerOptions);
    const { channelPerMinute, pairPerMinute, cooldownMs, depth } = HEAR_BOTS_LIMITS;
    this.#limits = { channelPerMinute, pairPerMinute, cooldownMs, depth, ...options.limits };
    this.#now = options.now ?? Date.now;
    this.#tripped = options.tripped ?? ((note) => console.log(JSON.stringify({ type: "bot_chat_breaker", ...note })));
    this.#state = options.state ?? createBotChatBreakerState();
    this.#namespace = options.namespace;
    this.#secret = options.secret;
    this.#timeoutMs = options.timeoutMs ?? BOT_LIMITS_SYNC_TIMEOUT_MS;
  }

  override get limits() {
    return this.#limits;
  }

  /** Whether `admit()` mutated state for `channel` during this invocation (needs `"after"` DO sync). */
  dirty(channel: Snowflake): boolean {
    return this.#dirtyChannels.has(channel);
  }

  #window(key: string, now: number): number[] {
    const times = (this.#state.sent.get(key) ?? []).filter((at) => at > now - MINUTE);
    if (times.length) this.#state.sent.set(key, times);
    else this.#state.sent.delete(key);
    return times;
  }

  #pausedTimes(key: string, now: number): number[] {
    const floor = now - this.#limits.cooldownMs;
    const times = (this.#state.pausedAt.get(key) ?? []).filter((at) => at > floor);
    if (times.length) this.#state.pausedAt.set(key, times);
    else this.#state.pausedAt.delete(key);
    return times;
  }

  #isPaused(key: string, now: number): boolean {
    return this.#pausedTimes(key, now).length > 0;
  }

  #pause(key: string, now: number): void {
    const times = this.#pausedTimes(key, now);
    times.push(now);
    this.#state.pausedAt.set(key, times.slice(-5));
  }

  #sweep(now: number): void {
    if (++this.#state.checks % 500 !== 0 && this.#state.sent.size + this.#state.pausedAt.size <= MAX_STATE_KEYS) {
      return;
    }
    for (const key of [...this.#state.sent.keys()]) this.#window(key, now);
    for (const key of [...this.#state.pausedAt.keys()]) this.#pausedTimes(key, now);
    while (this.#state.sent.size > MAX_STATE_KEYS) {
      const oldest = this.#state.sent.keys().next().value;
      if (oldest === undefined) break;
      this.#state.sent.delete(oldest);
    }
    while (this.#state.pausedAt.size > MAX_STATE_KEYS) {
      const oldest = this.#state.pausedAt.keys().next().value;
      if (oldest === undefined) break;
      this.#state.pausedAt.delete(oldest);
    }
  }

  #snapshotChannel(channel: Snowflake, now: number): BotLimitWindows {
    const sent: Record<string, number[]> = {};
    const paused: Record<string, number[]> = {};
    for (const key of [...this.#state.sent.keys()]) {
      if (!keyBelongsToChannel(key, channel)) continue;
      const times = this.#window(key, now);
      if (times.length) sent[key] = [...times];
    }
    for (const key of [...this.#state.pausedAt.keys()]) {
      if (!keyBelongsToChannel(key, channel)) continue;
      const times = this.#pausedTimes(key, now);
      if (times.length) paused[key] = [...times];
    }
    const windows: BotLimitWindows = {};
    if (Object.keys(sent).length) windows[SENT_LIMITER] = sent;
    if (Object.keys(paused).length) windows[PAUSED_LIMITER] = paused;
    return windows;
  }

  #mergeChannel(channel: Snowflake, windows: BotLimitWindows, now: number): void {
    const ceiling = now + MINUTE;
    const remoteSent = windows[SENT_LIMITER] ?? {};
    for (const [key, times] of Object.entries(remoteSent)) {
      if (!keyBelongsToChannel(key, channel)) continue;
      const merged = unionWindows(this.#window(key, now), times, now - MINUTE, ceiling);
      if (merged.length) this.#state.sent.set(key, merged);
      else this.#state.sent.delete(key);
    }
    const remotePaused = windows[PAUSED_LIMITER] ?? {};
    const pauseFloor = now - this.#limits.cooldownMs;
    for (const [key, times] of Object.entries(remotePaused)) {
      if (!keyBelongsToChannel(key, channel)) continue;
      const merged = unionWindows(this.#pausedTimes(key, now), times, pauseFloor, ceiling);
      if (merged.length) this.#state.pausedAt.set(key, merged.slice(-5));
      else this.#state.pausedAt.delete(key);
    }
  }

  /**
   * Syncs `channel`'s sliding windows and active cooldowns with `BotLimitsDO` (`bot-chat:${channel}`).
   * Fails open if unbound or if the DO call errors/times out.
   */
  async sync(channel: Snowflake, phase: "before" | "after" = "before"): Promise<void> {
    if (!this.#namespace) return;
    if (phase === "after" && !this.#dirtyChannels.has(channel)) return;
    const at = this.#now();
    const windows = this.#snapshotChannel(channel, at);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.#secret) headers["x-internal-secret"] = this.#secret;
      const stub = this.#namespace.get(this.#namespace.idFromName(`bot-chat:${channel}`), { locationHint: "enam" });
      const res = await stub.fetch("https://bot-limits/sync", {
        method: "POST",
        headers,
        body: JSON.stringify({ windows }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!res.ok) {
        await res.arrayBuffer().catch(() => {});
        throw new Error(`BotLimitsDO answered ${res.status}`);
      }
      const body = (await res.json()) as { windows?: BotLimitWindows };
      this.#mergeChannel(channel, body.windows ?? {}, this.#now());
      if (phase === "after") this.#dirtyChannels.delete(channel);
    } catch (error) {
      this.#state.failures++;
      if (
        this.#state.lastFailureLogAt === undefined ||
        at - this.#state.lastFailureLogAt >= BOT_LIMITS_LOG_INTERVAL_MS
      ) {
        this.#state.lastFailureLogAt = at;
        console.error(
          JSON.stringify({
            type: "cf_worker_bot_chat_breaker_sync_failed",
            channel,
            failures: this.#state.failures,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
  }

  override admit(channel: Snowflake, author: BotAuthor, bots: string[]): string[] {
    if (!bots.length) return [];
    const now = this.#now();
    this.#sweep(now);
    const { channelPerMinute, pairPerMinute, cooldownMs, depth } = this.#limits;
    if (author.depth >= depth) {
      const told = bots.filter((bot) => !this.#isPaused(`depth:${channel}:${bot}`, now));
      for (const bot of told) this.#pause(`depth:${channel}:${bot}`, now);
      if (told.length) {
        this.#dirtyChannels.add(channel);
        this.#tripped({
          scope: "depth",
          channel,
          author: author.key,
          bots: told,
          until: now + cooldownMs,
          message:
            `camel: a bot's message in channel ${channel} wasn't delivered: it was ${author.depth} messages down a chain of bots answering bots, ` +
            `and bots hear at most ${depth - 1} (the platform's limit against loops; said once in ${Math.round(cooldownMs / MINUTE)} min)`,
        });
      }
      return [];
    }
    const channelKey = `channel:${channel}`;
    if (this.#isPaused(channelKey, now)) return [];
    if (this.#window(channelKey, now).length >= channelPerMinute) {
      this.#pause(channelKey, now);
      this.#dirtyChannels.add(channel);
      this.#tripped({
        scope: "channel",
        channel,
        author: author.key,
        bots,
        until: now + cooldownMs,
        message:
          `camel: bots' messages in channel ${channel} pause for ${Math.round(cooldownMs / MINUTE)} min: more than ${channelPerMinute} were delivered to bots there in a minute ` +
          "(the platform's limit against bots looping each other). People's messages still arrive",
      });
      return [];
    }
    const admitted: string[] = [];
    for (const bot of bots) {
      const pairKey = `pair:${channel}:${author.key}>${bot}`;
      if (this.#isPaused(pairKey, now)) continue;
      const times = this.#window(pairKey, now);
      if (times.length >= pairPerMinute) {
        this.#pause(pairKey, now);
        this.#dirtyChannels.add(channel);
        const who = author.camelBot ? `bot ${author.camelBot}` : author.key.replace(":", " ");
        this.#tripped({
          scope: "pair",
          channel,
          author: author.key,
          bots: [bot],
          until: now + cooldownMs,
          message:
            `camel: messages from ${who} in channel ${channel} pause for ${Math.round(cooldownMs / MINUTE)} min for this bot: more than ${pairPerMinute} reached it in a minute ` +
            "(the platform's limit against bots looping each other). People's messages still arrive",
        });
        continue;
      }
      times.push(now);
      this.#state.sent.set(pairKey, times);
      admitted.push(bot);
    }
    if (admitted.length) {
      const times = this.#window(channelKey, now);
      times.push(now);
      this.#state.sent.set(channelKey, times);
      this.#dirtyChannels.add(channel);
    }
    return admitted;
  }
}
