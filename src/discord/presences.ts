/**
 * Members' presences (Discord's Presence intent, privileged), for bots whose manifest asks (`presence`): what
 * ctx.discord.getPresence reads and what `presence` events are made of. Kept in memory by the gateway node holding the
 * connection, one `Presences` per connection (an own app's, or the shared app's when SHARED_PRESENCE is on), from
 * what Discord sends it; never written anywhere.
 *
 * - GUILD_CREATE carries the presences of the server's members who aren't offline: the server is then known whole,
 *   and anyone not kept is offline (or invisible, or not in it). Its READY's servers are forgotten until then.
 * - PRESENCE_UPDATE replaces one member's (an offline one is dropped from a whole server, kept as offline elsewhere).
 * - A server not known whole (a session resumed by another node gets no GUILD_CREATE; or one too big to keep) asks
 *   Discord for the one member read (op 8 REQUEST_GUILD_MEMBERS with `user_ids` and `presences`), and keeps the answer;
 *   updates keep it current from then on.
 *
 * At most `max` members are kept per connection, with at most 5 activities each and texts cut at 128 characters: a
 * server whose presences don't fit isn't kept whole (reads ask Discord), and an update that doesn't fit is dropped. What
 * is dropped is a member's presence only: nothing else of the update is kept, nor is it logged.
 *
 * `observe` returns a change of a member's custom status, or their coming online or going offline (`differs`: what
 * `presence` events are about), when what it was before is known; activity changes alone (a new song) aren't changes.
 *
 * Events (`PresenceFeed`): a member's changes within `delayMs` (10 s) are one, made only if they still differ from
 * before then, so someone typing a status or flickering offline and back costs nothing; they go to the bots in that
 * server whose released version has a `presence` handler, each at most PRESENCE_EVENTS_PER_MINUTE (`PresenceBudget`;
 * past it they are dropped and counted in `presence_events_dropped`, a line a minute per bot). At most `maxPending`
 * members wait at once per feed; past it, changes are dropped too.
 */

import type { BotManifest, HandlerName, MemberPresence, PresenceActivity, PresenceEvent, Snowflake } from "../types.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import { HostError } from "./manage.ts";

/** An activity in PRESENCE_UPDATE, GUILD_CREATE and GUILD_MEMBERS_CHUNK, as far as this reads it. */
interface RawActivity {
  type?: number;
  name?: string;
  state?: string | null;
  details?: string | null;
  url?: string | null;
  emoji?: { name?: string; id?: string | null; animated?: boolean } | null;
}

/** A presence as Discord sends it, as far as this reads it. */
export interface RawPresence {
  user?: { id?: Snowflake };
  guild_id?: Snowflake;
  status?: string;
  activities?: RawActivity[];
}

/** A member's status or custom status changed: `before` as it was. */
export interface PresenceChange { guild: Snowflake; user: Snowflake; before: MemberPresence; after: MemberPresence }

const ACTIVITY_KINDS: Readonly<Record<number, PresenceActivity["type"]>> = { 0: "playing", 1: "streaming", 2: "listening", 3: "watching", 4: "custom", 5: "competing" };
const STATUSES: ReadonlySet<string> = new Set(["online", "idle", "dnd"]);
const MAX_ACTIVITIES = 5;
const MAX_TEXT = 128;
export const OFFLINE: MemberPresence = Object.freeze({ status: "offline", customStatus: null, activities: Object.freeze([]) as unknown as PresenceActivity[] });

const text = (value: unknown) => (typeof value === "string" && value ? value.slice(0, MAX_TEXT) : undefined);

function activity(raw: RawActivity): PresenceActivity {
  const emoji = raw.emoji?.name ? (raw.emoji.id ? `<${raw.emoji.animated ? "a" : ""}:${raw.emoji.name}:${raw.emoji.id}>` : raw.emoji.name).slice(0, MAX_TEXT) : undefined;
  const state = text(raw.state), details = text(raw.details), url = text(raw.url);
  return {
    type: ACTIVITY_KINDS[raw.type ?? -1] ?? "other", name: text(raw.name) ?? "",
    ...(state ? { state } : {}), ...(details ? { details } : {}), ...(url ? { url } : {}), ...(emoji ? { emoji } : {}),
  };
}

/** A presence as bots get it: fresh strings and objects only, so nothing of Discord's payload is held. */
export function memberPresence(raw: RawPresence): MemberPresence {
  const status = raw.status && STATUSES.has(raw.status) ? raw.status as MemberPresence["status"] : "offline";
  if (status === "offline") return OFFLINE;
  const activities = (Array.isArray(raw.activities) ? raw.activities : []).slice(0, MAX_ACTIVITIES).map(activity);
  const custom = activities.find((a) => a.type === "custom");
  return { status, customStatus: custom?.state ?? null, activities };
}

/**
 * Whether a change is one bots hear of: a custom status, or coming online or going offline. Switches between online,
 * idle and do not disturb alone are left out: Discord switches people to idle by itself, many times a day.
 */
export const differs = (a: MemberPresence, b: MemberPresence) => a.customStatus !== b.customStatus || (a.status === "offline") !== (b.status === "offline");

/**
 * What a presence read on an own app's connection without presences says: the app hasn't the Presence intent (`reads`:
 * its released version asks for presences), or its version doesn't ask. The node (app-gateways.ts) and the Workers pool
 * (cloudflare-worker/src/app-gateway-pool-do.ts) both say this. Check again reads the app's intents from Discord, and
 * the next reconcile connects with them.
 */
export function presencesOff(app: Snowflake, reads: boolean): string {
  return reads
    ? `Discord gives presences only to an app with its Presence Intent, which this bot's app doesn't have: switch on Bot > Presence Intent in Discord's Developer Portal (https://discord.com/developers/applications/${app}/bot), then press Check again on the bot's Discord app in camelBots`
    : "This bot's released version doesn't ask for presences: add `presence: true` to its manifest and publish";
}

interface Guild {
  /** Seen whole (its GUILD_CREATE kept): a member not kept is offline. */
  whole: boolean;
  members: Map<Snowflake, MemberPresence>;
}

interface Pending { resolve(presence: MemberPresence): void; reject(error: Error): void; timer: NodeJS.Timeout; guild: Snowflake; user: Snowflake }

export interface PresencesOptions {
  /** Members kept at most (default 20,000). */
  max?: number;
  /** Which servers to keep (default: all): the shared app's keeps only those with a bot asking for presences. */
  watch?(guild: Snowflake): boolean;
  /** How long Discord has to answer a read (default 5 s). */
  timeoutMs?: number;
}

export interface PresencesSnapshot {
  guilds: Record<Snowflake, { whole: boolean; members: Array<[Snowflake, MemberPresence]> }>;
}

export class Presences {
  readonly #guilds = new Map<Snowflake, Guild>();
  readonly #pending = new Map<string, Pending>();
  readonly #max: number;
  readonly #watch: (guild: Snowflake) => boolean;
  readonly #timeoutMs: number;
  #size = 0;

  /** Serializes current in-memory presences for handoff across Workflow step rotations (kept in memory only). */
  snapshot(): PresencesSnapshot {
    const guilds: PresencesSnapshot["guilds"] = {};
    for (const [guildId, guild] of this.#guilds) {
      guilds[guildId] = {
        whole: guild.whole,
        members: [...guild.members.entries()],
      };
    }
    return { guilds };
  }

  /** Restores presences from a prior step's in-memory snapshot, respecting `#max`. */
  restore(snap: PresencesSnapshot | null | undefined): void {
    this.#guilds.clear();
    this.#size = 0;
    if (!snap || typeof snap !== "object" || !snap.guilds || typeof snap.guilds !== "object") return;
    for (const [guildId, entry] of Object.entries(snap.guilds)) {
      if (!guildId || !entry || !Array.isArray(entry.members)) continue;
      if (this.#size + entry.members.length > this.#max) continue;
      const members = new Map<Snowflake, MemberPresence>();
      for (const pair of entry.members) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const [userId, presence] = pair;
        if (typeof userId !== "string" || !presence || typeof presence !== "object") continue;
        members.set(userId, presence);
      }
      this.#guilds.set(guildId, { whole: entry.whole === true, members });
      this.#size += members.size;
    }
  }
  #nonce = 0;

  constructor(options: PresencesOptions = {}) {
    this.#max = options.max ?? 20_000;
    this.#watch = options.watch ?? (() => true);
    this.#timeoutMs = options.timeoutMs ?? 5_000;
  }

  /** Members kept now. */
  get size(): number {
    return this.#size;
  }

  /** Take in a dispatch (in the order they come); a change bots hear of, or null. */
  observe(type: string, data: unknown): PresenceChange | null {
    switch (type) {
      case "PRESENCE_UPDATE": return this.#update(data as RawPresence);
      case "GUILD_CREATE": {
        const guild = data as { id?: Snowflake; unavailable?: boolean; presences?: RawPresence[] };
        if (!guild?.id) return null;
        this.#forget(guild.id);
        if (guild.unavailable || !this.#watch(guild.id)) return null;
        const presences = Array.isArray(guild.presences) ? guild.presences : [];
        // Too many to keep: not kept whole, so reads ask Discord.
        if (this.#size + presences.length > this.#max) {
          this.#guilds.set(guild.id, { whole: false, members: new Map() });
          return null;
        }
        const members = new Map<Snowflake, MemberPresence>();
        for (const raw of presences) {
          const presence = raw?.user?.id ? memberPresence(raw) : OFFLINE;
          if (presence !== OFFLINE) members.set(raw.user!.id!, presence);
        }
        this.#guilds.set(guild.id, { whole: true, members });
        this.#size += members.size;
        return null;
      }
      case "GUILD_DELETE": {
        const guild = data as { id?: Snowflake };
        if (guild?.id) this.#forget(guild.id);
        return null;
      }
      case "READY": {
        // A new session: what was kept of its servers may be stale until their GUILD_CREATE.
        for (const guild of (data as { guilds?: Array<{ id?: Snowflake }> })?.guilds ?? []) if (guild?.id) this.#forget(guild.id);
        return null;
      }
      case "GUILD_MEMBERS_CHUNK":
        this.#chunk(data as Chunk);
        return null;
      case "RATE_LIMITED": {
        const limited = data as { opcode?: number; retry_after?: number; meta?: { nonce?: string } };
        const pending = limited?.opcode === 8 && limited.meta?.nonce ? this.#pending.get(limited.meta.nonce) : undefined;
        if (pending) this.#settle(limited.meta!.nonce!)?.reject(new HostError(`Discord limits how often camel asks it for presences in that server: try again in ${Math.max(1, Math.ceil(limited.retry_after ?? 30))} s`));
        return null;
      }
    }
    return null;
  }

  /** Forget the servers no longer watched (the shared app's, once no bot there asks for presences). */
  prune(): void {
    for (const guild of [...this.#guilds.keys()]) if (!this.#watch(guild)) this.#forget(guild);
  }

  /** What is known of a member's presence without asking Discord; undefined when the server isn't known whole. */
  get(guild: Snowflake, user: Snowflake): MemberPresence | undefined {
    const known = this.#guilds.get(guild);
    return known?.members.get(user) ?? (known?.whole ? OFFLINE : undefined);
  }

  /**
   * A member's presence: as kept, else as Discord says (op 8 sent with `send`, the connection's shard for the server;
   * false: it is down). Throws HostError when Discord doesn't answer in time, or limits these.
   */
  async read(guild: Snowflake, user: Snowflake, send: (op: number, d: unknown) => boolean): Promise<MemberPresence> {
    const known = this.get(guild, user);
    if (known) return known;
    const nonce = `p${++this.#nonce}`;
    const answer = new Promise<MemberPresence>((resolve, reject) => {
      const timer = setTimeout(() => this.#settle(nonce)?.reject(new HostError("Discord didn't say that member's presence in time; try again")), this.#timeoutMs);
      this.#pending.set(nonce, { resolve, reject, timer, guild, user });
    });
    if (!send(8, { guild_id: guild, user_ids: [user], presences: true, limit: 0, nonce })) {
      this.#settle(nonce)?.reject(new HostError("camel's connection to Discord for that server is reconnecting; try again in a minute"));
    }
    return answer;
  }

  #update(raw: RawPresence): PresenceChange | null {
    const guild = raw?.guild_id, user = raw?.user?.id;
    if (!guild || !user) return null;
    const known = this.#watched(guild);
    if (!known) return null;
    const after = memberPresence(raw);
    const before = known.members.get(user) ?? (known.whole ? OFFLINE : undefined);
    this.#keep(known, user, after);
    return before && differs(before, after) ? { guild, user, before, after } : null;
  }

  /** Keep a member's presence (an offline one in a whole server is its absence); one that doesn't fit is dropped. */
  #keep(guild: Guild, user: Snowflake, presence: MemberPresence): void {
    const had = guild.members.has(user);
    if (presence === OFFLINE && guild.whole) {
      if (had) {
        guild.members.delete(user);
        this.#size--;
      }
      return;
    }
    if (!had && this.#size >= this.#max) {
      // Its absence would say offline: the server isn't known whole anymore.
      guild.whole = false;
      return;
    }
    if (!had) this.#size++;
    guild.members.set(user, presence);
  }

  /** A server's members kept, started when it is watched and wasn't yet; null when it isn't watched. */
  #watched(guild: Snowflake): Guild | null {
    let known = this.#guilds.get(guild);
    if (!known && this.#watch(guild)) this.#guilds.set(guild, (known = { whole: false, members: new Map() }));
    return known ?? null;
  }

  #forget(guild: Snowflake): void {
    const known = this.#guilds.get(guild);
    if (!known) return;
    this.#size -= known.members.size;
    this.#guilds.delete(guild);
  }

  #chunk(chunk: Chunk): void {
    const pending = chunk?.nonce ? this.#pending.get(chunk.nonce) : undefined;
    if (!pending || chunk.guild_id !== pending.guild) return;
    const raw = (chunk.presences ?? []).find((p) => p?.user?.id === pending.user);
    // Found without a presence (Discord leaves offline ones out), or not found: offline.
    let presence = raw ? memberPresence(raw) : OFFLINE;
    const known = this.#watched(pending.guild);
    // An update that came first is newer. Kept only for a member (one not found may never send an update to correct it).
    const kept = known?.members.get(pending.user);
    if (kept) presence = kept;
    else if (known && (chunk.members ?? []).some((m) => m?.user?.id === pending.user)) this.#keep(known, pending.user, presence);
    this.#settle(chunk.nonce!)?.resolve(presence);
  }

  #settle(nonce: string): Pending | undefined {
    const pending = this.#pending.get(nonce);
    if (!pending) return undefined;
    this.#pending.delete(nonce);
    clearTimeout(pending.timer);
    return pending;
  }
}

/** GUILD_MEMBERS_CHUNK's data, as far as this reads it. */
interface Chunk { guild_id?: Snowflake; nonce?: string; members?: Array<{ user?: { id?: Snowflake } }>; presences?: RawPresence[]; not_found?: Snowflake[] }

/** The most `presence` events a bot gets a minute (more are dropped); a member's changes within 10 s are one. */
export const PRESENCE_EVENTS_PER_MINUTE = 60;

/** Each bot's `presence` events in the last minute, per node (shared by its connections). */
export class PresenceBudget {
  readonly #perMinute: number;
  readonly #sent = new Map<string, number[]>();
  readonly #dropped = new Map<string, number>();
  #reportedAt = 0;

  constructor(perMinute = PRESENCE_EVENTS_PER_MINUTE) {
    this.#perMinute = perMinute;
  }

  /** Whether `bot` may have one more now (counted when so); a drop is counted for the minute's log line. */
  take(bot: string, now = Date.now()): boolean {
    const sent = (this.#sent.get(bot) ?? []).filter((at) => at > now - 60_000);
    const ok = sent.length < this.#perMinute;
    if (ok) sent.push(now);
    if (sent.length) this.#sent.set(bot, sent);
    else this.#sent.delete(bot);
    if (!ok) this.#dropped.set(bot, (this.#dropped.get(bot) ?? 0) + 1);
    if (now - this.#reportedAt >= 60_000) {
      this.#reportedAt = now;
      for (const [dropped, count] of this.#dropped) console.log(JSON.stringify({ type: "presence_events_dropped", bot: dropped, count }));
      this.#dropped.clear();
    }
    return ok;
  }
}

export interface PresenceFeedOptions {
  /** A change that held (still differs from before after `delayMs`), under its inbox key. */
  deliver(change: PresenceChange, key: string): Promise<void>;
  /** How long a member's changes are gathered into one (default 10 s). */
  delayMs?: number;
  /** Members waiting at most (default 5,000). */
  maxPending?: number;
  onError?(error: unknown): void;
}

/** Gathers each member's changes for `delayMs`, then delivers one when it still differs (see the top of this file). */
export class PresenceFeed {
  readonly #options: PresenceFeedOptions;
  readonly #pending = new Map<string, { timer: NodeJS.Timeout; flush: () => Promise<void> }>();

  constructor(options: PresenceFeedOptions) {
    this.#options = options;
  }

  /**
   * A change on a connection whose presences are `presences`; `scope` tells connections apart in keys (an app's id).
   * The member's first change starts the wait, and keeps what was before it.
   */
  push(scope: string, change: PresenceChange, presences: Presences): void {
    const id = `${scope}:${change.guild}:${change.user}`;
    if (this.#pending.has(id) || this.#pending.size >= (this.#options.maxPending ?? 5_000)) return;
    const delayMs = this.#options.delayMs ?? 10_000;
    // Two nodes holding the same connection for a moment (a handoff) gather the same change: one key, run once.
    const key = `${scope}:PRESENCE:${change.guild}:${change.user}:${Math.floor(Date.now() / delayMs)}`;
    const deliverNow = async () => {
      this.#pending.delete(id);
      const after = presences.get(change.guild, change.user) ?? change.after;
      if (!differs(change.before, after)) return;
      try {
        await this.#options.deliver({ ...change, after }, key);
      } catch (error) {
        this.#options.onError?.(error);
      }
    };
    const timer = setTimeout(() => {
      void deliverNow();
    }, delayMs);
    this.#pending.set(id, { timer, flush: deliverNow });
  }

  /** Immediately delivers any pending debounced changes (e.g. before Workflow step rotation) and clears their timers. */
  async flush(scope?: string): Promise<void> {
    const prefix = scope === undefined ? null : `${scope}:`;
    const tasks: Array<Promise<void>> = [];
    for (const [id, entry] of [...this.#pending.entries()]) {
      if (prefix !== null && !id.startsWith(prefix)) continue;
      clearTimeout(entry.timer);
      this.#pending.delete(id);
      tasks.push(entry.flush());
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  /** Cancels pending changes for one scope, or for the whole feed when no scope is supplied. */
  stop(scope?: string): void {
    const prefix = scope === undefined ? null : `${scope}:`;
    for (const [id, entry] of this.#pending) {
      if (prefix !== null && !id.startsWith(prefix)) continue;
      clearTimeout(entry.timer);
      this.#pending.delete(id);
    }
  }
}

function presenceEvent(bot: string, change: PresenceChange): PresenceEvent {
  return { kind: "presence", bot, guild: change.guild, channel: null, user: { id: change.user, name: "" }, at: Date.now(), presence: change.after, before: change.before };
}

/** Whether a bot hears presence changes: its manifest asks, and its version has the handler (when known). */
const hearsPresence = (manifest: BotManifest | null | undefined, handlers: HandlerName[] | undefined) => manifest?.presence === true && (!handlers || handlers.includes("presence"));

/** A change on the shared app's gateway → the events of the bots in that server that hear presences, within budget. */
export async function routePresence(directory: BotDirectory, appUserId: Snowflake, change: PresenceChange, budget: PresenceBudget): Promise<PresenceEvent[]> {
  if (change.user === appUserId) return [];
  return (await directory.guildBots(change.guild)).filter((b) => hearsPresence(b.manifest, b.handlers) && budget.take(b.bot.id)).map((b) => presenceEvent(b.bot.id, change));
}

/** A change on a bring-your-own app's gateway → its bot's event, when it is added to that server and hears presences. */
export async function routeAppPresence(directory: BotDirectory, bot: BotProfile & { handlers?: HandlerName[] }, appUserId: Snowflake, change: PresenceChange, budget: PresenceBudget): Promise<PresenceEvent[]> {
  if (change.user === appUserId) return [];
  const binding = await directory.binding(bot.id, change.guild);
  if (!binding || (!binding.all && !binding.channels.length)) return [];
  return hearsPresence(await directory.manifest(bot.id), bot.handlers) && budget.take(bot.id) ? [presenceEvent(bot.id, change)] : [];
}
