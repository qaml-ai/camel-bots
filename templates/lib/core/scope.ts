// One event's state. Each event runs in a fresh sandbox, so nothing lasts in memory from one to the next: compose makes
// a Scope as a handler starts, and what it caches (settings, the timer alarm's time) is this event's only. It also
// counts the event's platform calls, which camel-bots stops at 1,000.
import type { Ctx, GuildMember, Json, ServerInfo, Sql } from "camel-bots";
import type { AnyModule } from "./module.ts";

/** An event's time limit (camel-bots': 30 s), and what is kept back of it to answer and save. */
export const EVENT_MS = 30_000;
export const KEEP_MS = 6_000;
/**
 * How long one alarm run (timers, the queue, the sweep) starts new work: the bot's events run one at a time, so a run
 * never holds the others up for long. What is left runs on the next alarm, a second later.
 */
export const RUN_MS = 8_000;
/**
 * Platform calls one event may make (every ctx.sql, ctx.discord, ctx.ai, ctx.agent… call: camel-bots' `toolCalls`,
 * src/runtime/codemode.ts). Past it every call throws "Codemode tool call limit exceeded", the event fails and every
 * write is undone.
 */
export const CALL_LIMIT = 1_000;
/** What is kept back of CALL_LIMIT, as KEEP_MS is of the time: room to retry a failed item, set the alarm and answer. */
export const KEEP_CALLS = 100;
/** An alarm run starts no more timers, jobs or sweep steps once it has made this many calls: the item in hand has the rest. */
export const STOP_CALLS = 600;

export interface Scope {
  ctx: Ctx;
  /** The current server, enforced only for server-scoped composed bots. */
  guild: string | null;
  serverStorage: boolean;
  modules: readonly AnyModule[];
  started: number;
  /** Platform calls made through `ctx` so far this event (counted as the ctx above hands them out). */
  calls: number;
  /** Modules whose migrations failed in this event: their handlers don't run (migrations.ts). */
  broken: Set<string>;
  /** Stored settings by server, then by module (settings.ts); core's raid row is among them (raid.ts). */
  settings: Map<string, Record<string, Record<string, Json>>>;
  /** When the timer alarm is set for, once read (timers.ts); null when none is. */
  timerDue: number | null | undefined;
  /** Each module's Core for this event (core.ts). */
  cores: Map<string, unknown>;
  /** Each module's api, once asked for (core.module). */
  apis: Map<string, unknown>;
  /** How deep the bus is: a listener that emits (bus.ts). */
  depth: number;
  /** Members and servers read this event (people.ts): each read once. */
  members: Map<string, Promise<GuildMember | null>>;
  servers: Map<string, Promise<ServerInfo>>;
}

/** A fresh Scope, whose `ctx` is the runtime's with each call counted: modules and core go through it. */
export function newScope(ctx: Ctx, modules: readonly AnyModule[], guild: string | null = null, serverStorage = false): Scope {
  const scope: Scope = { ctx, guild, serverStorage, modules, started: Date.now(), calls: 0, broken: new Set(), settings: new Map(), timerDue: undefined, cores: new Map(), apis: new Map(), depth: 0, members: new Map(), servers: new Map() };
  scope.ctx = counting(ctx, scope);
  return scope;
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * `ctx` with every call counted into `scope.calls`: its functions, and its sub-objects' (ctx.discord, ctx.sql…), wrapped
 * once here and never again, each calling the original with its own object as `this`. Not calls: ctx.log, ctx.secrets.
 * One count each, though a few calls make more on the platform (a file or a big batch of decisions go in several): the
 * gap between STOP_CALLS and CALL_LIMIT is the room for those. A transaction counts its begin and commit (2), and its
 * callback is given the counted ctx.sql. ctx.agent(…) and ctx.roblox.erlc(…) count as made (their methods are the use).
 */
function counting(ctx: Ctx, scope: Scope): Ctx {
  const wrap = (from: Record<string, unknown>, skip: readonly string[] = []): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const name of Object.keys(from)) {
      const member = from[name];
      if (skip.includes(name)) continue;
      if (typeof member === "function") out[name] = (...args: unknown[]) => { scope.calls++; return (member as (...args: unknown[]) => unknown).apply(from, args); };
      else out[name] = isPlain(member) ? wrap(member) : member;
    }
    return Object.freeze(out);
  };
  const sql: Sql = Object.freeze({
    ...(wrap(ctx.sql as unknown as Record<string, unknown>) as unknown as Sql),
    transaction: <T>(fn: (sql: Sql) => Promise<T>) => { scope.calls += 2; return ctx.sql.transaction(() => fn(sql)); },
  });
  const counted = wrap(ctx as unknown as Record<string, unknown>, ["log", "secrets", "sql"]);
  // Preserve the runtime's alias in legacy bots and global events: both names use the same database.
  const shared = ctx.shared.sql === ctx.sql ? Object.freeze({ ...counted.shared as object, sql }) : counted.shared;
  return Object.freeze({ ...counted, shared, log: ctx.log, secrets: ctx.secrets, sql }) as unknown as Ctx;
}

/** Milliseconds left before the event should stop working, with KEEP_MS kept to answer. */
export function timeLeft(scope: Scope): number {
  return EVENT_MS - KEEP_MS - (Date.now() - scope.started);
}

/** Platform calls left before the event should stop working, with KEEP_CALLS kept back for core. */
export function callsLeft(scope: Scope): number {
  return Math.max(0, CALL_LIMIT - KEEP_CALLS - scope.calls);
}

/** Whether an alarm run should start no more work: past RUN_MS, `room` short of the event's end, or STOP_CALLS made. */
export function runOver(scope: Scope, room: number): boolean {
  return Date.now() - scope.started > RUN_MS || timeLeft(scope) < room || scope.calls > STOP_CALLS;
}

/** After a module's part of the event rolled back: what this event cached of the database may be gone with it. */
export function forget(scope: Scope): void {
  scope.settings.clear();
  scope.timerDue = undefined;
}

export function moduleById(scope: Scope, id: string): AnyModule | undefined {
  return scope.modules.find(module => module.id === id);
}

/** Server events must never read or write another server through core helpers. */
export function requireGuild(scope: Scope, guild: string): void {
  if (scope.serverStorage && scope.guild !== null && guild !== scope.guild) {
    throw new Error("This event can only use its own server's data");
  }
}
