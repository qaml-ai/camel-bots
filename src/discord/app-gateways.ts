/**
 * The gateway connections of bring-your-own apps: one per ready app that serves a bot, on the node that runs the shared
 * app's shard 0 (so exactly one node holds them). Every `intervalMs` it reconciles with Postgres: it connects new apps,
 * disconnects ones that went away (no bot, not ready, deleted), reconnects one whose token or intents changed, and
 * updates presence and the app's name (which its bot answers to besides its own) in place. Each connection reconnects
 * and resumes on its own (gateway.ts); a 4004 close (the token was reset) marks that token generation `needs_token`; a
 * 4014 (the Message Content intent is off in the portal) re-reads the app's flags and connects without it.
 *
 * Later these can be leased across gateway nodes like bots (an `app:<id>` actor in the ownership table): `reconcile`
 * would only take the apps this node holds.
 */

import type { MessageEvent, Snowflake } from "../types.ts";
import type { RawMessage } from "./api.ts";
import { AppFlags, appIntents, type AppRecord, type DiscordApps } from "./apps.ts";
import type { BotDirectory } from "./directory.ts";
import { Gateway } from "./gateway.ts";
import { routeAppMessage } from "./messages.ts";
import type { ThreadMap } from "./threads.ts";

export interface AppGatewaysOptions {
  apps: DiscordApps;
  directory: BotDirectory;
  dispatch: (event: MessageEvent) => void | Promise<void>;
  /** Thread parents; the apps' channel and thread events feed it too. */
  threads?: ThreadMap;
  /** Claims `app:<id>:MESSAGE_CREATE:<message id>` before its bot runs; one already claimed is skipped (gateway-state.ts). */
  claim?: (key: string) => Promise<boolean>;
  intervalMs?: number;
  /** After a connection fails for good (a fatal close), how long before it is tried again. */
  retryMs?: number;
  /** Passed to each app's connection (tests use short ones). */
  identifyIntervalMs?: number;
  reconnectBaseMs?: number;
  onError?: (error: unknown) => void;
}

interface Connection {
  app: Snowflake;
  generation: number;
  intents: number;
  activity: string | null;
  /** The app's name on Discord, which its bot answers to too (kept up to date by `reconcile`). */
  name: string;
  gateway: Gateway | null;
  /** Set when it closed for good: when it may be tried again. */
  retryAt: number | null;
}

const CONTENT = AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED;

export class AppGateways {
  readonly #options: AppGatewaysOptions;
  readonly #connections = new Map<Snowflake, Connection>();
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  #stopped = false;

  constructor(options: AppGatewaysOptions) {
    this.#options = options;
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
    for (const [id, connection] of this.#connections) {
      const app = wanted.get(id);
      if (!app || app.generation !== connection.generation || appIntents(app.flags) !== connection.intents) {
        connection.gateway?.stop();
        this.#connections.delete(id);
      }
    }
    for (const app of wanted.values()) {
      if (this.#stopped) return;
      const connection = this.#connections.get(app.applicationId);
      if (connection) connection.name = app.name;
      if (!connection) await this.#connect(app);
      else if (!connection.gateway && connection.retryAt !== null && Date.now() >= connection.retryAt) {
        this.#connections.delete(app.applicationId);
        await this.#connect(app);
      } else if (connection.gateway && connection.activity !== app.activity) {
        connection.activity = app.activity;
        connection.gateway.setPresence({ activity: app.activity });
      }
    }
  }

  async #connect(app: AppRecord): Promise<void> {
    const connection: Connection = { app: app.applicationId, generation: app.generation, intents: appIntents(app.flags), activity: app.activity, name: app.name, gateway: null, retryAt: null };
    this.#connections.set(app.applicationId, connection);
    const failed = () => {
      connection.gateway?.stop();
      connection.gateway = null;
      connection.retryAt = Date.now() + (this.#options.retryMs ?? 60_000);
    };
    try {
      const client = await this.#options.apps.client(app.applicationId);
      if (client.generation !== app.generation) return void this.#connections.delete(app.applicationId);
      const gateway = new Gateway({
        token: client.token,
        intents: connection.intents,
        rest: client.rest,
        totalShards: 1,
        presence: { activity: app.activity },
        ...(this.#options.identifyIntervalMs !== undefined ? { identifyIntervalMs: this.#options.identifyIntervalMs } : {}),
        ...(this.#options.reconnectBaseMs !== undefined ? { reconnectBaseMs: this.#options.reconnectBaseMs } : {}),
      });
      connection.gateway = gateway;
      gateway.on("dispatch", (type: string, data: unknown) => {
        this.#options.threads?.observe(type, data);
        if (type !== "MESSAGE_CREATE") return;
        void (async () => {
          const bot = await this.#options.directory.appBot(app.applicationId);
          if (!bot) return;
          const events = await routeAppMessage(this.#options.directory, bot, client.botUserId, data as RawMessage, this.#options.threads, client.rest, connection.name);
          if (!events.length) return;
          if (this.#options.claim && !(await this.#options.claim(`app:${app.applicationId}:MESSAGE_CREATE:${(data as RawMessage).id}`))) return;
          for (const event of events) {
            await Promise.resolve(this.#options.dispatch(event)).catch((error) => this.#error(error));
          }
        })().catch((error) => this.#error(error));
      });
      gateway.on("fatal", (code: number) => {
        console.error(JSON.stringify({ type: "app_gateway_fatal", app: app.applicationId, code }));
        failed();
        if (code === 4004) {
          void this.#options.apps.markNeedsToken(app.applicationId, app.generation, "Discord rejected the bot token when connecting (it was reset).").catch((error) => this.#error(error));
        } else if (code === 4014) {
          // Discord won't give it Message Content (the portal's switch is off): record the app as without it, which the
          // next reconcile connects without. Checking the app again in the web app reads its flags afresh.
          void client.rest.get<{ flags?: number }>("/applications/@me")
            .then((fresh) => this.#options.apps.setFlags(app.applicationId, (fresh.flags ?? 0) & ~CONTENT))
            .catch((error) => this.#error(error));
        }
      });
      await gateway.start();
    } catch (error) {
      this.#error(error);
      failed();
    }
  }

  #error(error: unknown): void {
    (this.#options.onError ?? ((e) => console.error(JSON.stringify({ type: "app_gateway_error", error: (e as Error)?.message ?? String(e) }))))(error);
  }
}
