/**
 * The gateway connections of bring-your-own apps: one per ready app that serves a bot, on the node that runs the shared
 * app's shard 0 (so exactly one node holds them), or on the gateway node holding its lease (`leases`). Every `intervalMs` it reconciles with Postgres: it connects new apps,
 * disconnects ones that went away (no bot, not ready, deleted), reconnects one whose token or intents changed, and
 * updates presence and the app's name (which its bot answers to besides its own) in place. Each connection reconnects
 * and resumes on its own (gateway.ts); a 4004 close (the token was reset) marks that token generation `needs_token`; a
 * 4014 (a privileged intent is off in the portal: Server Members, else Message Content) re-reads the app's flags and
 * connects without it.
 *
 * A reset token isn't always refused at once: the gateway may only refuse it (4004) at the connection's next reconnect,
 * many minutes later, while the app still shows ready and its bot hears nothing. So every `checkMs` each connected app
 * asks Discord who it is; a 401 marks it `needs_token` (the app's REST client does), and the next reconcile takes it
 * offline, so its owner sees it needs a new token within minutes.
 *
 * The same check sees that the app's slash commands and buttons reach its bot (`#audit`): its Interactions Endpoint URL
 * must be camel's, and its global commands its bot's released ones. Discord forgets neither by itself, but the URL is a
 * field of the app's General Information page in the Developer Portal, which a save of that page from a tab opened before
 * camel set it empties again; Discord then sends interactions over the gateway, where nothing answered them ("The
 * application did not respond"). An empty URL is set again (at once when an interaction arrives over the gateway, which
 * is answered with a word to try again); one pointing elsewhere is the owner's to change, and is recorded for them
 * (`DiscordApps.setCommandsProblem`), like commands Discord didn't take.
 *
 * An app deleted on Discord is refused the same way, so every minute the reconcile also has `DiscordApps.checkDue` ask
 * Discord whether the apps not connected here still exist (those whose token was refused, and ready ones with no
 * bot), each at most every `goneCheckMs` (every minute for a while after its token was refused): one that doesn't is
 * marked `deleted` (`checkGone` says how it is told from a token reset). A 4004 asks at once.
 *
 * On drain, `handoff()` closes every connection resumably and saves its session under `app:<id>:<generation>:<intents>`
 * (gateway-state.ts); the next node to connect that app with that token resumes it, so what Discord sent in between
 * still reaches the bot. Each connection change is logged (`app_gateway_ready`, `_resumed`, `_closed`, `_stalled`) and
 * recorded on the app (`DiscordApps.setGateway`: connected, reconnecting, offline), so its owner and camel-builder can
 * tell on any node whether its bot hears messages.
 *
 * Discord resets a token that identifies 1000 times in a day, so ours never come near: each app has `identifiesPerDay`
 * on this node (a connection that keeps failing goes offline until the day is out), and isn't connected while Discord
 * says fewer than `minSessionsRemaining` are left (`app_gateway_sessions` logs what it says at each connect).
 *
 * A watchdog backs up each connection's own reconnects (gateway.ts: missed heartbeat acks, handshake timeouts, closes,
 * with backoff, resuming when it can): a connection that hasn't been up for `staleMs` is dropped and connected afresh.
 * A new token (the owner pasted one on any node: Postgres says so) reconnects at the next reconcile, every `intervalMs`.
 *
 * Each app's servers, for the team, are kept in app_guilds (guilds.ts) from its GUILD_CREATE, GUILD_UPDATE and
 * GUILD_DELETE (one with `unavailable` is an outage, not a removal); a failed write is logged and changes nothing else.
 * A server the app joins puts its bot in every channel there its app can view, ones made later too, as most Discord
 * bots work (`BotDirectory.bindJoined`: unless it has channels there already), so a bot people add with the app's own
 * invite link works with no setup. Once per stay (app_guilds.placed): its owner taking it out keeps it out.
 *
 * With `leases` (DISCORD_SHARDS=leased), the apps are spread over the gateway nodes: each reconcile connects only the
 * apps this node holds an `app:<id>` lease on, and hands off one it gives to another node (gateway-leases.ts).
 */

import { syncOwnGuildCommands } from "./server-command-sync.ts";
import type { BotEvent, MemberPresence, Snowflake } from "../types.ts";
import { Intents, InteractionType, MessageFlags, ResponseType, type RawInteraction, type RawMessage } from "./api.ts";
import { AppFlags, TOKEN_RESET_DETAIL, appIntents, appPresence, discordFailure, type AppClient, type AppGateway, type AppRecord, type CommandsProblem, type DiscordApps } from "./apps.ts";
import { HostError } from "./manage.ts";
import { PresenceBudget, PresenceFeed, Presences, routeAppPresence, type PresenceChange } from "./presences.ts";
import { registrationDetail, syncAppCommands } from "./commands.ts";
import type { BotDirectory } from "./directory.ts";
import { Gateway, SessionLimitError, dispatchKey, type DispatchMeta, type SessionLimit } from "./gateway.ts";
import {
  MEMBER_TYPES, MESSAGE_CHANGE_TYPES, REACTION_TYPES, routeAppMember, routeAppMessageChange, routeAppReaction, type RawMemberEvent, type RawMessageDelete, type RawMessageUpdate,
  type RawReaction,
} from "./guild-events.ts";
import type { GatewayLeases } from "./gateway-leases.ts";
import type { GatewaySessionStore } from "./gateway-state.ts";
import { appGuildEvent, appGuildInstalled, appGuildPlaced, appGuildRemoved, logAutoBound, type AppGuildEvent } from "./guilds.ts";
import { addressedOnly, hearsMessages, routeAppMessage, type BotMessageOptions } from "./messages.ts";
import { VoiceStates, routeAppAudit, routeAppBoost, routeAppVoice, type RawAuditLogEntry } from "./server-events.ts";
import { DiscordTimeoutError } from "./rest.ts";
import type { ThreadMap } from "./threads.ts";
import { channelVisibility } from "./visibility.ts";

export interface AppGatewaysOptions {
  apps: DiscordApps;
  directory: BotDirectory;
  dispatch(event: BotEvent): void | Promise<void>;
  /** Thread parents; the apps' channel and thread events feed it too. */
  threads?: ThreadMap;
  /** Claims `app:<id>:MESSAGE_CREATE:<message id>` before its bot runs; one already claimed is skipped (gateway-state.ts). */
  claim?: (key: string) => Promise<boolean>;
  /** Where connections hand their sessions off on drain (`handoff`), and resume them from on connect. */
  sessions?: GatewaySessionStore;
  /** Takes a message's events under `app:<id>:MESSAGE_CREATE:<message id>` instead of `dispatch` and `claim` (src/app/inbox.ts). */
  inbox?(key: string, events: BotEvent[]): Promise<unknown>;
  /**
   * The app's owner wrote in a channel of a server its bot is in, but not one the bot is added to, so the bot didn't
   * hear it (nor anyone's message there that doesn't mention it): their bot page says so. Ids only, never the message.
   */
  unheard?(bot: string, guild: Snowflake, channel: Snowflake): Promise<unknown>;
  /** How bots' messages reach bots that hear them (hear-bots.ts): the node's breaker, and the shared app's user. */
  bots?: BotMessageOptions;
  intervalMs?: number;
  /** How often each connected app's token, interactions endpoint and commands are checked with Discord (default 5 minutes). */
  checkMs?: number;
  /** How often each app not connected here is asked about on Discord (`DiscordApps.checkDue`; default 15 minutes). */
  goneCheckMs?: number;
  /** How long a connection may stay down (not READY or RESUMED) before the watchdog connects it afresh (default 2 minutes). */
  staleMs?: number;
  /** After a connection fails for good (a fatal close), how long before it is tried again. */
  retryMs?: number;
  /**
   * IDENTIFYs one app's connections may make in a day on this node (default 50): past it the app goes offline until the
   * oldest is a day old. Discord resets a token that identifies 1000 times in a day, so a connection failing over and
   * over (each reconnect identifying afresh) must stop long before; resumes don't count.
   */
  identifiesPerDay?: number;
  /** An app isn't connected while Discord says it has fewer identifies than this left today (default 100 of 1000). */
  minSessionsRemaining?: number;
  /** Passed to each app's connection (tests use short ones). */
  identifyIntervalMs?: number;
  /** Each connection's presences kept, and how long a member's changes are gathered into one event (presences.ts). */
  presences?: { max?: number; timeoutMs?: number; delayMs?: number };
  /** Bots' `presence` events a minute: the node's, shared with the shared app's gateway. */
  presenceBudget?: PresenceBudget;
  reconnectBaseMs?: number;
  /**
   * Voice calls (src/app/voice.ts): every dispatch of each app's connection, and each new session (READY: a fresh
   * IDENTIFY, after which Discord has dropped the app's voice connections). `link` sends on an app's connection.
   */
  voice?: { dispatch(app: Snowflake, type: string, data: unknown): void; identified(app: Snowflake): void };
  /**
   * Leased (DISCORD_SHARDS=leased; gateway-leases.ts): only apps this node holds a lease on are connected here; one given
   * to another node is handed off and released. Without it, every app is.
   */
  leases?: Pick<GatewayLeases, "plan" | "release">;
  onError?: (error: unknown) => void;
}

/** An app's connection, for a voice state update: its bot user, its REST client, and a send (false while it is down). */
export interface AppLink { botUserId: Snowflake; rest: AppClient["rest"]; command(op: number, d: unknown): boolean }

interface Connection {
  app: Snowflake;
  generation: number;
  intents: number;
  /** Whether its bot's manifest asks for presences (`presence`), so it asks for them when the app has the intent. */
  readsPresence: boolean;
  /** Its members' presences, while it has the Presence intent (presences.ts). */
  presences: Presences | null;
  /** The presence it last sent (presenceKey), so any change to it is sent. */
  presence: string;
  /** The app's name on Discord, which its bot answers to too (kept up to date by `reconcile`). */
  name: string;
  /** Its owner's Discord user id. */
  owner: string;
  gateway: Gateway | null;
  /** The app's REST client for this token, and its bot user (null until connected). */
  rest: AppClient["rest"] | null;
  botUserId: Snowflake | null;
  /** When its token, endpoint and commands were last checked with Discord (0: at the next reconcile). */
  checkedAt: number;
  /** The check under way, if any. */
  auditing: Promise<void> | null;
  /** When the watchdog first saw it down (null: up). */
  downSince: number | null;
  /** Its state writes, in order. */
  recorded: Promise<void>;
  /** Set when it closed for good: when it may be tried again. */
  retryAt: number | null;
}

/** An app's connection as a gateway lease's unit (gateway-leases.ts). */
export const APP_UNIT = "app:";
const appUnit = (app: Snowflake) => `${APP_UNIT}${app}`;

/** The session key of an app's connection: a session belongs to the token it was identified with. */
/** A session is resumed only with the token and intents it was made with (a resume keeps the old intents). */
const sessionKey = (app: Snowflake, generation: number, intents: number) => `app:${app}:${generation}:${intents}`;
const log = (type: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ type, ...fields }));
/** An app's presence as one string, to notice a change to any part of it. */
const presenceKey = (app: AppRecord) => JSON.stringify(appPresence(app));

/** The answer to an interaction that came over the gateway, while camel points the app's endpoint back at itself. */
export const OVER_GATEWAY = "This bot's commands were reconnecting to camel bots. Try that again in a few seconds.";

/**
 * An app with Requires OAuth2 Code Grant on and no client secret here (with one, Add to Discord makes the full code
 * grant itself): its plain invite link can't finish adding it to a server, so its commands there fail.
 */
export function codeGrantDetail(app: string): string {
  return `${app} has Requires OAuth2 Code Grant switched on, so adding it to a server with its invite link doesn't finish: it can't join, or its slash commands answer "Unknown Integration" there. Switch Requires OAuth2 Code Grant off on the app's Bot page in the Developer Portal and save, then add it to the server again with its invite link.`;
}

const DAY_MS = 86_400_000;
/** Apps a reconcile connects at once. */
const CONNECTS_AT_ONCE = 8;
const CONTENT = AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED;
const MEMBERS = AppFlags.GATEWAY_GUILD_MEMBERS | AppFlags.GATEWAY_GUILD_MEMBERS_LIMITED;
const PRESENCE = AppFlags.GATEWAY_PRESENCE | AppFlags.GATEWAY_PRESENCE_LIMITED;

export class AppGateways {
  readonly #options: AppGatewaysOptions;
  readonly #connections = new Map<Snowflake, Connection>();
  /** Messages being routed and dispatched: a handoff waits for them. */
  readonly #handling = new Set<Promise<void>>();
  /** Each app's IDENTIFYs in the last day, oldest first: kept across its connections (identifiesPerDay). */
  readonly #identifies = new Map<Snowflake, number[]>();
  /**
   * An app's flags as Discord gave them when it refused an intent they name (4014): the check leaves them alone until
   * they change (its owner switched something in the portal), or every check would connect it with that intent again.
   */
  readonly #refusedFlags = new Map<Snowflake, number>();
  /** Members' presence changes, gathered into `presence` events (presences.ts). */
  readonly #presenceFeed: PresenceFeed;
  readonly #presenceBudget: PresenceBudget;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  #stopped = false;
  /** When the last `checkDue` started, and whether it is still going. */
  #goneCheckedAt = 0;
  #goneChecking = false;

  constructor(options: AppGatewaysOptions) {
    this.#options = options;
    this.#presenceBudget = options.presenceBudget ?? new PresenceBudget();
    this.#presenceFeed = new PresenceFeed({
      // Tracked, so a handoff waits for it.
      deliver: async (change, key) => this.#track(this.#presenceChanged(key.slice(0, key.indexOf(":")), change, key)),
      ...(options.presences?.delayMs !== undefined ? { delayMs: options.presences.delayMs } : {}),
      onError: (error) => this.#error(error),
    });
  }

  /** The apps connected (or connecting) now. */
  get connected(): Snowflake[] {
    return [...this.#connections.values()].filter((c) => c.gateway).map((c) => c.app);
  }

  start(): void {
    this.#stopped = false;
    const tick = () => {
      void this.reconcile().finally(() => {
        if (!this.#stopped) this.#timer = setTimeout(tick, this.#options.intervalMs ?? 10_000);
      });
    };
    tick();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    for (const connection of this.#connections.values()) connection.gateway?.stop();
    this.#connections.clear();
    this.#presenceFeed.stop();
  }

  /**
   * Stop, closing every connection resumably and saving its session for the next node (a drain), once the reconcile
   * under way is done. It doesn't wait for the messages being handled (`settled`): their connections can go to the
   * next node before they are done, so it resumes them at once rather than after the slowest bot's run.
   */
  async handoff(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#running;
    const connections = [...this.#connections.values()];
    this.#connections.clear();
    // The next node gathers the changes Discord sends it.
    this.#presenceFeed.stop();
    await Promise.all(connections.map(connection => connection.gateway?.handoff().catch(error => this.#error(error))));
  }

  /**
   * The messages and presence changes being handled, done: routed and given to the inbox, and, through the inbox, run
   * by their bots. A drain waits for them after its handoff, before the database closes.
   */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#handling]);
  }

  /** An app's connection here, for a voice state update; null when this node doesn't hold it. */
  link(app: Snowflake): AppLink | null {
    const connection = this.#connections.get(app);
    const shard = connection?.gateway?.shards[0];
    if (!connection?.rest || !connection.botUserId || !shard) return null;
    return { botUserId: connection.botUserId, rest: connection.rest, command: (op, d) => shard.command(op, d) };
  }

  /**
   * A member's presence on an app's connection here (presences.ts); null when this node doesn't hold it live. Throws
   * HostError when the app hasn't the Presence intent switched on, or Discord doesn't say.
   */
  presence(app: Snowflake, guild: Snowflake, user: Snowflake): Promise<MemberPresence> | null {
    const connection = this.#connections.get(app);
    const shard = connection?.gateway?.shards[0];
    if (!connection || !shard?.live) return null;
    if (!connection.presences) {
      return Promise.reject(new HostError(connection.readsPresence
        ? `Discord gives presences only to an app with its Presence Intent, which this bot's app doesn't have: switch on Bot > Presence Intent in Discord's Developer Portal (https://discord.com/developers/applications/${app}/bot), and camel reconnects with it within 5 minutes`
        : "This bot's released version doesn't ask for presences: add `presence: true` to its manifest and publish"));
    }
    return connection.presences.read(guild, user, (op, d) => shard.command(op, d));
  }

  /** Make the connections match Postgres. One at a time. */
  reconcile(): Promise<void> {
    this.#running ??= this.#reconcile()
      .catch((error) => this.#error(error))
      .finally(() => (this.#running = null));
    return this.#running;
  }

  async #reconcile(): Promise<void> {
    const wanted = new Map((await this.#options.apps.ready()).filter((app) => app.bot).map((app) => [app.applicationId, app]));
    // Leased: only the apps this node holds run here (gateway-leases.ts).
    const { leases } = this.#options;
    const plan = leases ? await leases.plan(APP_UNIT, [...wanted.keys()].map(appUnit)) : null;
    const released: string[] = [];
    for (const [id, connection] of this.#connections) {
      const app = wanted.get(id);
      if (!app || app.generation !== connection.generation || appIntents(app.flags, app.readsPresence) !== connection.intents) {
        connection.gateway?.stop();
        this.#connections.delete(id);
      } else if (plan && !plan.hold.has(appUnit(id))) {
        this.#connections.delete(id);
        // Given to the node it prefers: closed resumably and its session saved before the lease goes, so that node
        // resumes it. Lost (another session holds it): closed, with nothing saved.
        if (plan.give.has(appUnit(id))) {
          await connection.gateway?.handoff().catch((error) => this.#error(error));
          released.push(appUnit(id));
          log("app_gateway_given", { app: id, generation: connection.generation });
        } else {
          connection.gateway?.stop();
          log("app_gateway_lost", { app: id, generation: connection.generation });
        }
      }
    }
    if (released.length) await leases!.release(released);
    if (plan) for (const id of wanted.keys()) if (!plan.hold.has(appUnit(id))) wanted.delete(id);
    // Connected after the loop, several at a time: a node draining elsewhere hands this one many apps at once, and each
    // connect waits on KMS and Discord.
    const connecting: AppRecord[] = [];
    for (const app of wanted.values()) {
      if (this.#stopped) return;
      const connection = this.#connections.get(app.applicationId);
      if (connection) {
        connection.name = app.name;
        connection.readsPresence = app.readsPresence;
      }
      if (!connection) connecting.push(app);
      else if (!connection.gateway && connection.retryAt !== null && Date.now() >= connection.retryAt) {
        this.#connections.delete(app.applicationId);
        connecting.push(app);
      } else if (connection.gateway && connection.presence !== presenceKey(app)) {
        connection.presence = presenceKey(app);
        connection.gateway.setPresence(appPresence(app));
      }
      if (connection?.gateway) {
        if (connection.gateway.live) connection.downSince = null;
        else if ((connection.downSince ??= Date.now()) <= Date.now() - (this.#options.staleMs ?? 120_000)) {
          log("app_gateway_restarted", { app: app.applicationId, generation: connection.generation, downMs: Date.now() - connection.downSince });
          connection.gateway.stop();
          this.#connections.delete(app.applicationId);
          connecting.push(app);
          continue;
        }
      }
      if (connection?.gateway && connection.rest && Date.now() - connection.checkedAt >= (this.#options.checkMs ?? 300_000)) this.#check(connection);
    }
    await Promise.all(Array.from({ length: Math.min(CONNECTS_AT_ONCE, connecting.length) }, async () => {
      for (let app = connecting.shift(); app && !this.#stopped; app = connecting.shift()) await this.#connect(app);
    }));
    if (this.#stopped) return;
    // Deleted on Discord? In the background, at most a minute apart, so slow answers never hold up a reconcile.
    if (!this.#goneChecking && Date.now() - this.#goneCheckedAt >= Math.min(60_000, this.#options.goneCheckMs ?? 900_000)) {
      this.#goneChecking = true;
      this.#goneCheckedAt = Date.now();
      void this.#options.apps.checkDue({ everyMs: this.#options.goneCheckMs ?? 900_000, limit: 10 })
        .catch((error) => this.#error(error))
        .finally(() => (this.#goneChecking = false));
    }
  }

  async #connect(app: AppRecord): Promise<void> {
    const intents = appIntents(app.flags, app.readsPresence);
    const connection: Connection = {
      app: app.applicationId, generation: app.generation, intents, readsPresence: app.readsPresence,
      presences: (intents & Intents.GUILD_PRESENCES) !== 0 ? new Presences(this.#options.presences ?? {}) : null, presence: presenceKey(app), name: app.name, owner: app.owner, gateway: null, rest: null, botUserId: null, checkedAt: 0, auditing: null, downSince: null, recorded: Promise.resolve(), retryAt: null,
    };
    const record = (state: AppGateway["state"], detail: string | null = null) => {
      connection.recorded = connection.recorded
        .then(() => this.#options.apps.setGateway(app.applicationId, app.generation, state, detail))
        .catch((error) => this.#error(error));
    };
    this.#connections.set(app.applicationId, connection);
    const failed = (retryAt = Date.now() + (this.#options.retryMs ?? 60_000)) => {
      connection.gateway?.stop();
      connection.gateway = null;
      connection.retryAt = retryAt;
    };
    const identifies = this.#identifies.get(app.applicationId) ?? [];
    this.#identifies.set(app.applicationId, identifies);
    try {
      const client = await this.#options.apps.client(app.applicationId);
      if (client.generation !== app.generation) return void this.#connections.delete(app.applicationId);
      connection.rest = client.rest;
      connection.botUserId = client.botUserId;
      const gateway = new Gateway({
        token: client.token,
        ...(this.#options.sessions ? { sessions: this.#options.sessions, sessionKey: sessionKey(app.applicationId, app.generation, connection.intents) } : {}),
        intents: connection.intents,
        rest: client.rest,
        totalShards: 1,
        presence: appPresence(app),
        minSessionsRemaining: this.#options.minSessionsRemaining ?? 100,
        mayIdentify: () => {
          while (identifies.length && identifies[0]! <= Date.now() - DAY_MS) identifies.shift();
          if (identifies.length >= (this.#options.identifiesPerDay ?? 50)) return false;
          identifies.push(Date.now());
          return true;
        },
        ...(this.#options.identifyIntervalMs !== undefined ? { identifyIntervalMs: this.#options.identifyIntervalMs } : {}),
        ...(this.#options.reconnectBaseMs !== undefined ? { reconnectBaseMs: this.#options.reconnectBaseMs } : {}),
      });
      connection.gateway = gateway;
      // Who is in which voice channel, as this app's gateway has seen it (server-events.ts).
      const voice = new VoiceStates();
      gateway.on("dispatch", (type: string, data: unknown, _shard: number, meta?: DispatchMeta) => {
        // The busiest dispatch by far, read for presences only.
        if (type === "PRESENCE_UPDATE") {
          const change = connection.presences?.observe(type, data);
          if (change) this.#presenceFeed.push(app.applicationId, change, connection.presences!);
          return;
        }
        connection.presences?.observe(type, data);
        this.#options.threads?.observe(type, data);
        const moved = voice.observe(type, data);
        this.#options.voice?.dispatch(app.applicationId, type, data);
        const visibility = channelVisibility(type, data);
        if (visibility && this.#options.directory.channelVisibility) {
          this.#track(this.#options.directory.channelVisibility(app.applicationId, visibility).catch((error) => this.#error(error)));
        }
        if (type === "GUILD_CREATE" || type === "GUILD_UPDATE" || type === "GUILD_DELETE") {
          // Its fields copied now (appGuildEvent), so a big server's payload isn't held while the row is written.
          const guild = appGuildEvent(type, data);
          if (guild) this.#track(this.#guild(app.applicationId, guild));
          return;
        }
        if (type === "INTERACTION_CREATE") return this.#overGateway(connection, client.rest, data as RawInteraction);
        if (type !== "MESSAGE_CREATE" && !(type in REACTION_TYPES) && !(type in MEMBER_TYPES) && !(type in MESSAGE_CHANGE_TYPES) && !moved && type !== "GUILD_AUDIT_LOG_ENTRY_CREATE") return;
        const done = (async () => {
          const bot = await this.#options.directory.appBot(app.applicationId);
          if (!bot) return;
          const { directory, threads } = this.#options;
          // A message that is a boost: its boost events go with the message's, under its key.
          const boosts = type === "MESSAGE_CREATE" ? await routeAppBoost(directory, bot, data as RawMessage) : [];
          const events: BotEvent[] = type === "MESSAGE_CREATE"
            ? await routeAppMessage(directory, bot, client.botUserId, data as RawMessage, threads, client.rest, connection.name, this.#options.bots)
            : type === "VOICE_STATE_UPDATE"
              ? await routeAppVoice(directory, bot, client.botUserId, moved)
            : type === "GUILD_AUDIT_LOG_ENTRY_CREATE"
              ? await routeAppAudit(directory, bot, data as RawAuditLogEntry)
            : type in REACTION_TYPES
              ? await routeAppReaction(directory, bot, client.botUserId, REACTION_TYPES[type as keyof typeof REACTION_TYPES], data as RawReaction, threads, client.rest)
              : type in MESSAGE_CHANGE_TYPES
                ? await routeAppMessageChange(directory, bot, client.botUserId, type as keyof typeof MESSAGE_CHANGE_TYPES, data as RawMessageUpdate | RawMessageDelete, threads, client.rest)
                : await routeAppMember(directory, bot, client.botUserId, MEMBER_TYPES[type as keyof typeof MEMBER_TYPES], data as RawMemberEvent);
          if (!events.length && !boosts.length) {
            const message = data as RawMessage;
            // Not addressed and not in its channels (routeAppMessage): only its owner's, who expects it to hear them.
            if (type === "MESSAGE_CREATE" && message.guild_id && message.author.id === connection.owner && !message.author.bot && !message.webhook_id) {
              await this.#options.unheard?.(bot.id, message.guild_id, message.channel_id);
            }
            return;
          }
          // A message it would hear, but its released code has no message handler (when known): nothing would run, so
          // no inbox row either. Heard all the same (it is added there), so not `unheard`.
          if (type === "MESSAGE_CREATE" && !hearsMessages(bot)) events.length = 0;
          // Likewise one that takes only messages addressed to it (messageEvents "addressed"), for any other message.
          if (type === "MESSAGE_CREATE" && addressedOnly(bot) && events.some((event) => event.kind === "message" && !event.message.mentionsBot)) events.length = 0;
          events.push(...boosts);
          if (!events.length) return;
          await this.#deliver(`app:${app.applicationId}:${type === "MESSAGE_CREATE" ? `MESSAGE_CREATE:${(data as RawMessage).id}` : dispatchKey(type, meta)}`, events);
        })().catch((error) => this.#error(error));
        this.#handling.add(done);
        void done.finally(() => this.#handling.delete(done));
      });
      // One line per connection change (rare), so whether an app is connected is visible in the logs.
      const fields = { app: app.applicationId, generation: app.generation };
      gateway.on("resuming", () => log("app_gateway_resuming", fields));
      gateway.on("ready", () => { log("app_gateway_ready", fields); record("connected"); this.#options.voice?.identified(app.applicationId); });
      gateway.on("resumed", () => { log("app_gateway_resumed", fields); record("connected"); });
      gateway.on("closed", (code: number) => { log("app_gateway_closed", { ...fields, code }); record("reconnecting", `Discord closed the connection (${code})`); });
      gateway.on("sessions", (limit: SessionLimit) => log("app_gateway_sessions", { ...fields, remaining: limit.remaining, total: limit.total, resetAt: new Date(limit.resetAt).toISOString() }));
      gateway.on("identifying", () => log("app_gateway_identifying", { ...fields, today: identifies.length }));
      gateway.on("exhausted", () => {
        const until = identifies[0]! + DAY_MS;
        console.error(JSON.stringify({ type: "app_gateway_identify_budget", ...fields, identifies: identifies.length, until: new Date(until).toISOString() }));
        record("offline", `Its connection to Discord kept failing, so camel stopped reconnecting until ${new Date(until).toISOString()} (Discord resets a token that connects too often)`);
        failed(until);
      });
      gateway.on("stalled", () => { log("app_gateway_stalled", fields); record("reconnecting", "Discord didn't finish connecting in time"); });
      gateway.on("fatal", (code: number) => {
        console.error(JSON.stringify({ type: "app_gateway_fatal", app: app.applicationId, code }));
        // 4014 doesn't say which intent: Presence when it asked for it (the newest switch), else Server Members, else
        // Message Content.
        const refused = (connection.intents & Intents.GUILD_PRESENCES) !== 0 ? "Presence" : (connection.intents & Intents.GUILD_MEMBERS) !== 0 ? "Server Members" : "Message Content";
        record("offline", code === 4004 ? "Discord refused the bot token (4004)"
          : code === 4014 ? `Discord refused the ${refused} intent (4014)` : `Discord refused the connection (${code})`);
        failed();
        if (code === 4004) {
          // Deleted on Discord looks the same: asked at once, so its owner is offered to remove the app (keeping its bot)
          // rather than only a new token; `checkDue` asks again over the next minutes while Discord's lookup still finds it.
          void this.#options.apps.markNeedsToken(app.applicationId, app.generation, TOKEN_RESET_DETAIL)
            .then((marked) => (marked ? this.#options.apps.checkGone(app.applicationId) : null))
            .catch((error) => this.#error(error));
        } else if (code === 4014) {
          // Discord won't give it that intent (the portal's switch is off): record the app as without it, which the next
          // reconcile connects without. Checking the app again in the web app reads its flags afresh.
          const without = refused === "Presence" ? PRESENCE : refused === "Server Members" ? MEMBERS : CONTENT;
          void client.rest.get<{ flags?: number }>("/applications/@me")
            .then((fresh) => {
              this.#refusedFlags.set(app.applicationId, fresh.flags ?? 0);
              return this.#options.apps.setFlags(app.applicationId, (fresh.flags ?? 0) & ~without);
            })
            .catch((error) => this.#error(error));
        }
      });
      await gateway.start();
    } catch (error) {
      this.#error(error);
      if (error instanceof SessionLimitError) {
        // Too few identifies left today: one more could reach Discord's limit, which resets the token.
        record("offline", `Discord allows this app few more connections today (${error.limit.remaining} of ${error.limit.total}); camel waits until ${new Date(error.limit.resetAt).toISOString()}`);
        return void failed(error.limit.resetAt);
      }
      record("reconnecting", "Couldn't start the connection to Discord; trying again");
      failed();
    }
  }

  /** Events under their inbox key: to the inbox, else claimed and dispatched. */
  async #deliver(key: string, events: BotEvent[]): Promise<void> {
    if (this.#options.inbox) return void (await this.#options.inbox(key, events));
    if (this.#options.claim && !(await this.#options.claim(key))) return;
    for (const event of events) {
      await Promise.resolve(this.#options.dispatch(event)).catch((error) => this.#error(error));
    }
  }

  /** A member's presence change that held (PresenceFeed), on `app`'s connection: its bot's event, when it hears them. */
  async #presenceChanged(app: Snowflake, change: PresenceChange, key: string): Promise<void> {
    try {
      const bot = await this.#options.directory.appBot(app);
      const self = this.#connections.get(app)?.botUserId;
      if (!bot || !self) return;
      const events = await routeAppPresence(this.#options.directory, bot, self, change, this.#presenceBudget);
      if (events.length) await this.#deliver(`app:${key}`, events);
    } catch (error) {
      this.#error(error);
    }
  }

  /** Record that the app's bot is in a server, or left it (app_guilds); never throws. */
  async #guild(app: Snowflake, guild: AppGuildEvent): Promise<void> {
    const { apps: { db }, directory } = this.#options;
    try {
      if (guild.removed) return void (await appGuildRemoved(db, app, guild.id));
      const { placed } = await appGuildInstalled(db, app, guild);
      if (placed) return;
      // A server it just joined (or never placed in): every channel, unless its owner picked channels there already.
      const bot = await directory.appBot(app);
      if (!bot) return;
      if (await directory.bindJoined(bot.id, guild.id)) logAutoBound({ app, bot: bot.id, guild: guild.id, reason: "join" });
      await appGuildPlaced(db, app, guild.id);
      if (directory.serverCommands) {
        const { rest } = await this.#options.apps.client(app);
        await syncOwnGuildCommands(rest, app, guild.id, directory);
      }
    } catch (error) {
      this.#error(error);
    }
  }

  /** Work a handoff waits for (`#handling`). Its own frame, so it holds nothing of the dispatch that started it. */
  #track(done: Promise<void>): void {
    this.#handling.add(done);
    void done.finally(() => this.#handling.delete(done));
  }

  /** Check the app now, unless a check is under way. */
  #check(connection: Connection): void {
    connection.checkedAt = Date.now();
    connection.auditing ??= this.#audit(connection)
      .catch((error) => this.#error(error))
      .finally(() => (connection.auditing = null));
  }

  /**
   * Discord sends an app's interactions over the gateway only while it has no Interactions Endpoint URL: answer this one
   * (privately: try again), and point the URL back at camel now.
   */
  #overGateway(connection: Connection, rest: AppClient["rest"], interaction: RawInteraction): void {
    log("app_interaction_over_gateway", { app: connection.app, generation: connection.generation });
    if (interaction.type !== InteractionType.PING && interaction.type !== InteractionType.AUTOCOMPLETE && interaction.id && interaction.token) {
      void rest.post(`/interactions/${interaction.id}/${interaction.token}/callback`, {
        auth: false, retries: 0, body: { type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: OVER_GATEWAY, flags: MessageFlags.EPHEMERAL } },
      }).catch((error) => this.#error(error));
    }
    this.#check(connection);
  }

  /**
   * Whether the app's token still works (a 401 marks its generation needs_token: the client's onUnauthorized, and the
   * next reconcile drops it), and whether its slash commands and buttons reach its bot: its Interactions Endpoint URL
   * set to camel's when it is empty, and its global commands made its bot's released ones when they differ. What camel
   * can't put right is recorded for its owner, and cleared once it is fine. Discord not answering in time changes nothing.
   */
  async #audit(connection: Connection): Promise<void> {
    const rest = connection.rest;
    if (!rest) return;
    const { apps, directory } = this.#options;
    const fields = { app: connection.app, generation: connection.generation };
    const found = await rest.get<{ interactions_endpoint_url?: string | null; bot_require_code_grant?: boolean; flags?: number }>("/applications/@me");
    // Its privileged intents switched in the portal since camel read its flags (Server Members turned on after it was
    // connected, say): recorded, so the next reconcile connects it with the intents it has now. Else a bot with
    // `members` never heard anyone join, and asking for an intent switched off would close the connection (4014).
    const intents = typeof found.flags === "number" ? appIntents(found.flags, connection.readsPresence) : null;
    if (intents !== null && intents !== connection.intents && this.#refusedFlags.get(connection.app) !== found.flags) {
      await apps.setFlags(connection.app, found.flags!);
      log("app_flags_changed", { ...fields, flags: found.flags, intents, before: connection.intents });
    }
    const ours = apps.interactionsUrl(connection.app);
    const url = found.interactions_endpoint_url || null;
    let problem: CommandsProblem | null = null;
    if (!url) {
      try {
        await rest.patch("/applications/@me", { body: { interactions_endpoint_url: ours }, retries: 0 });
        log("app_endpoint_restored", fields);
      } catch (error) {
        if (error instanceof DiscordTimeoutError) throw error;
        problem = {
          kind: "endpoint",
          detail: `${discordFailure(`Discord didn't take camel's interactions endpoint for ${connection.name}`, error, connection.app)}, so its slash commands and buttons don't reach the bot ("The application did not respond"). camel tries again every 5 minutes.`,
        };
      }
    } else if (url !== ours) {
      problem = {
        kind: "endpoint",
        detail: `${connection.name}'s Interactions Endpoint URL is ${url}, not camel's, so Discord sends its slash commands and buttons there and they never reach the bot ("The application did not respond"). Empty that field on the app's General Information page in the Developer Portal and save: camel sets its own again.`,
      };
    }
    if (!problem) {
      const bot = await directory.appBot(connection.app);
      if (bot) {
        try {
          const { changed, entryPoint, drift } = await syncAppCommands(rest, connection.app, bot, await directory.manifest(bot.id));
          // What Discord had instead, by command name: a release's commands missing, or others (the owner's own code
          // registering its old ones with the same token, say) in their place.
          if (changed) log("app_commands_restored", { ...fields, bot: bot.id, ...drift });
          await apps.setEntryPoint(connection.app, entryPoint);
          if (directory.serverCommands) for (const guild of await directory.botGuilds(bot.id)) {
            await syncOwnGuildCommands(rest, connection.app, guild, directory);
          }
        } catch (error) {
          if (error instanceof DiscordTimeoutError) throw error;
          problem = { kind: "registration", detail: registrationDetail(bot.name, error, connection.app) };
        }
      }
    }
    // Last, as the least of them: an invite link that can't add the app (its commands work where it is already).
    if (!problem && found.bot_require_code_grant && !(await apps.find(connection.app))?.hasClientSecret) problem = { kind: "code_grant", detail: codeGrantDetail(connection.name) };
    await apps.setCommandsProblem(connection.app, connection.generation, problem);
  }

  #error(error: unknown): void {
    (this.#options.onError ?? ((e) => console.error(JSON.stringify({ type: "app_gateway_error", error: (e as Error)?.message ?? String(e) }))))(error);
  }
}
