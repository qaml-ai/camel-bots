/**
 * Which channel a thread belongs to. A message in a thread carries the thread's id, so a thread under a bound channel
 * only counts as bound once we know its parent. The gateway tells us (GUILD_CREATE's channels and active threads,
 * CHANNEL_CREATE, THREAD_CREATE/UPDATE/DELETE, THREAD_LIST_SYNC); a channel we haven't heard of is looked up once over
 * REST. Both facts are permanent (a thread keeps its parent, a channel never becomes a thread), so entries only leave
 * when the map is full (oldest first) or a thread is deleted.
 */

import { lookupChannel, type LookupRoom } from "./channel-lookups.ts";
import { HostError } from "./manage.ts";
import type { Snowflake } from "../types.ts";
import { THREAD_TYPES, isSnowflake } from "./api.ts";
import type { DiscordRest } from "./rest.ts";
import { DiscordHeldError } from "./invalid-requests.ts";

interface RawChannel {
  id: Snowflake;
  type?: number;
  parent_id?: Snowflake | null;
}

export class ThreadMap {
  readonly #rest: DiscordRest | null;
  readonly #max: number;
  /** channel → its parent when it is a thread, or null when it is not one. */
  readonly #parents: Map<Snowflake, Snowflake | null>;
  readonly #lookups = new Map<Snowflake, Promise<Snowflake | null>>();

  /**
   * `parents`: what is known, when it outlives this map. A Cloudflare Worker makes a map per request over its isolate's
   * (cloudflare-worker/src/worker-node.ts), so no request waits on another's lookup.
   */
  constructor(options: { rest?: DiscordRest; max?: number; parents?: Map<Snowflake, Snowflake | null> } = {}) {
    this.#rest = options.rest ?? null;
    this.#max = options.max ?? 200_000;
    this.#parents = options.parents ?? new Map();
  }

  get size(): number {
    return this.#parents.size;
  }

  #set(channel: Snowflake, parent: Snowflake | null): void {
    this.#parents.delete(channel);
    this.#parents.set(channel, parent);
    if (this.#parents.size > this.#max) this.#parents.delete(this.#parents.keys().next().value!);
  }

  #channel(raw: RawChannel | undefined): void {
    if (!raw || !isSnowflake(raw.id)) return;
    if (raw.type !== undefined && THREAD_TYPES.has(raw.type)) {
      if (isSnowflake(raw.parent_id)) this.#set(raw.id, raw.parent_id);
    } else this.#set(raw.id, null);
  }

  /**
   * The parent of a thread, or null for a channel that isn't one (or that we can't see). `rest` looks unknown channels
   * up with another app's token (a bring-your-own app sees servers the shared app may not be in), within `room`
   * (lookupChannel).
   */
  async parentOf(channel: Snowflake, rest: DiscordRest | null = this.#rest, room?: LookupRoom, bot = "thread-map"): Promise<Snowflake | null> {
    const known = this.#parents.get(channel);
    if (known !== undefined) return known;
    if (!rest) return null;
    const key = `${bot}:${channel}`;
    const pending = this.#lookups.get(key);
    if (pending) return pending;
    const lookup = lookupChannel<RawChannel>(rest, bot, channel, room)
      .then((raw) => {
        this.#channel(raw);
        return this.#parents.get(channel) ?? null;
      })
      // Refusals live for 60 seconds in lookupChannel; transient errors are never remembered. A host's lookup (one with
      // `room`) held by the guard (invalid-requests.ts) says so, rather than "not added"; the gateway's is no answer.
      .catch(error => { if (error instanceof HostError || (room && error instanceof DiscordHeldError)) throw error; return null; })
      .finally(() => this.#lookups.delete(key));
    this.#lookups.set(key, lookup);
    return lookup;
  }

  /** Feed a gateway dispatch. */
  observe(type: string, data: unknown): void {
    const d = data as Record<string, unknown> | null;
    if (!d) return;
    switch (type) {
      case "GUILD_CREATE":
        for (const c of (d.channels as RawChannel[] | undefined) ?? []) this.#channel(c);
        for (const t of (d.threads as RawChannel[] | undefined) ?? []) this.#channel(t);
        return;
      case "CHANNEL_CREATE":
      case "THREAD_CREATE":
      case "THREAD_UPDATE":
        this.#channel(d as unknown as RawChannel);
        return;
      case "THREAD_DELETE":
        if (isSnowflake(d.id)) this.#parents.delete(d.id);
        return;
      case "THREAD_LIST_SYNC":
        for (const t of (d.threads as RawChannel[] | undefined) ?? []) this.#channel(t);
        return;
    }
  }
}
