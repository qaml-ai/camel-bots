import { timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { BotEvent, BotHost, BotVersion, EventOutcome } from "../types.ts";
import { DiscordBotHost, type BotDirectory, type DiscordRest, type SendLimiter, type ThreadMap } from "../discord/index.ts";
import { runEvent, type CodeExecutor } from "../runtime/index.ts";
import { NotOwner, type BotStore } from "../storage/index.ts";
import type { CamelRunAi } from "./ai.ts";
import type { Outbound } from "./outbound.ts";
import type { Schedules } from "./schedules.ts";
import type { Versions } from "./versions.ts";

/** Logs kept per bot: older ones are deleted as new ones come. */
export const LOGS_PER_BOT = 1_000;
/** The header carrying the cluster's shared secret on internal requests. */
export const INTERNAL_SECRET_HEADER = "x-camel-internal";
/** A forwarded event is forwarded at most this many times more (ownership can move while it is in flight). */
const MAX_HOPS = 2;

export interface DispatcherOptions {
  node: string;
  db: pg.Pool;
  store: BotStore;
  versions: Versions;
  schedules: Schedules;
  outbound: Outbound;
  ai: CamelRunAi;
  discord: { rest: DiscordRest; applicationId: string; directory: BotDirectory; limiter: SendLimiter; threads?: ThreadMap };
  internalSecret: string;
  pool?: CodeExecutor;
}

export type Dispatched = { ran: false; reason: string } | { ran: true; node: string; outcome: EventOutcome };

/**
 * EventOutcome.reason for a commit that failed, from its StorageErrorCode: what the bot's writes ran into (a quota, a
 * statement's deadline, refused SQL, SQLite's own errors) is "code"; this node losing the bot, or anything else, "host".
 */
export function commitReason(error: unknown): "code" | "host" {
  const code = (error as { code?: unknown })?.code;
  if (code === "quota" || code === "timeout" || code === "refused") return "code";
  return typeof code === "string" && code.startsWith("ERR_SQLITE") ? "code" : "host";
}

export function sameSecret(given: string | null, secret: string) {
  const a = Buffer.from(given ?? ""), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Runs each event on the node that owns its bot: this one (opening the bot's database, which acquires it when nobody
 * live holds it) or the owner, over internal HTTP. On the owner: begin the database's event, run the handler with a
 * BotHost made of the Discord edge's host, the database, the outbound policy, camelRun and the schedules; commit on
 * ok, else roll back; finalize the interaction; and record the outcome and its logs.
 */
export class Dispatcher {
  private readonly options: DispatcherOptions;
  /** Events running here, for drain. */
  readonly running = new Set<Promise<unknown>>();

  constructor(options: DispatcherOptions) { this.options = options; }

  dispatch(event: BotEvent, hops = 0): Promise<Dispatched> {
    const run = this.route(event, hops);
    this.running.add(run);
    void run.finally(() => this.running.delete(run)).catch(() => {});
    return run;
  }

  private async route(event: BotEvent, hops: number): Promise<Dispatched> {
    const { store, versions } = this.options;
    if (!(await versions.released(event.bot))) return { ran: false, reason: "the bot has no released version" };
    const route = await store.route(event.bot);
    if (route !== "self") return this.forward(route.node, event, hops);
    try {
      return await this.runHere(event);
    } catch (error) {
      if (error instanceof NotOwner) return this.forward(error.owner, event, hops);
      throw error;
    }
  }

  private async forward(node: string, event: BotEvent, hops: number): Promise<Dispatched> {
    if (hops >= MAX_HOPS) return this.failed(event, `ownership of bot ${event.bot} kept moving`);
    const { rows } = await this.options.db.query("select url from app_nodes where node = $1", [node]);
    if (!rows[0]) return this.failed(event, `node ${node} has no internal address`);
    try {
      const response = await fetch(new URL("/internal/events", rows[0].url), {
        method: "POST",
        headers: { "content-type": "application/json", [INTERNAL_SECRET_HEADER]: this.options.internalSecret },
        body: JSON.stringify({ event, hops: hops + 1 }),
        signal: AbortSignal.timeout(150_000),
      });
      if (!response.ok) throw new Error(`${response.status} ${(await response.text()).slice(0, 200)}`);
      return await response.json() as Dispatched;
    } catch (error) {
      return this.failed(event, `forwarding to ${node} failed: ${(error as Error).message}`);
    }
  }

  /** An event that never ran: say so in the log, and to the user when it is an interaction waiting on "thinking…". */
  private async failed(event: BotEvent, reason: string): Promise<Dispatched> {
    console.error(JSON.stringify({ type: "event_not_run", bot: event.bot, kind: event.kind, reason }));
    await this.discordHost(event).finalize({ ok: false }).catch(() => {});
    return { ran: false, reason };
  }

  private discordHost(event: BotEvent) {
    return new DiscordBotHost({ ...this.options.discord, event });
  }

  private async runHere(event: BotEvent): Promise<Dispatched> {
    const { store, versions, outbound, ai, schedules } = this.options;
    const database = await store.open(event.bot);
    // Read again here: a release may have landed since routing, and the owner runs what is current.
    const version = await versions.released(event.bot);
    if (!version) return { ran: false, reason: "the bot has no released version" };
    const discord = this.discordHost(event);
    const host: BotHost = {
      discord,
      sql: database.sql,
      fetch: (url, init) => outbound.fetch(event.bot, url, init),
      ai: request => ai.run(event.bot, request),
      schedule: { every: (name, spec) => schedules.every(event.bot, name, spec), cancel: name => schedules.cancel(event.bot, name) },
      // The outcome carries the event's logs, and they are recorded with it.
      log: () => {},
    };
    await database.beginEvent();
    let outcome: EventOutcome;
    try {
      outcome = await runEvent({ version, event, host, ...(this.options.pool ? { pool: this.options.pool } : {}) });
    } catch (error) {
      database.abortEvent();
      throw error;
    }
    if (outcome.ok) {
      try { await database.commitEvent(); }
      catch (error) {
        outcome = { ...outcome, ok: false, reason: commitReason(error), error: `The event's writes were not saved: ${(error as Error).message}` };
      }
    } else database.abortEvent();
    await discord.finalize(outcome).catch(error => console.error(JSON.stringify({ type: "finalize_failed", bot: event.bot, error: (error as Error).message })));
    await this.record(version, event, outcome).catch(error => console.error(JSON.stringify({ type: "event_record_failed", bot: event.bot, error: (error as Error).message })));
    return { ran: true, node: this.options.node, outcome };
  }

  private async record(version: BotVersion, event: BotEvent, outcome: EventOutcome) {
    const { db, node } = this.options;
    const { rows } = await db.query(`
      insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, cpu_ms, node) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [event.bot, version.version, event.kind, outcome.ok, outcome.reason ?? null, outcome.error ?? null, outcome.wallMs, outcome.cpuMs ?? null, node]);
    if (!outcome.logs.length) return;
    const id = rows[0].id;
    await db.query(`
      insert into bot_logs (bot, event_id, level, message, at)
      select $1, $2, level, message, to_timestamp(at / 1000.0) from jsonb_to_recordset($3::jsonb) as l(level text, message text, at double precision)`,
      [event.bot, id, JSON.stringify(outcome.logs)]);
    await db.query(`
      delete from bot_logs where bot = $1 and id < (select id from bot_logs where bot = $1 order by id desc offset $2 limit 1)`, [event.bot, LOGS_PER_BOT - 1]);
  }
}
