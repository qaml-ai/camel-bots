// One event's state. Each event runs in a fresh sandbox, so nothing lasts in memory from one to the next: compose makes
// a Scope as a handler starts, and what it caches (settings, the timer alarm's time) is this event's only.
import type { Ctx, GuildMember, Json, ServerInfo } from "camel-bots";
import type { AnyModule } from "./module.ts";

/** An event's time limit (camel-bots': 30 s), and what is kept back of it to answer and save. */
export const EVENT_MS = 30_000;
export const KEEP_MS = 6_000;
/**
 * How long one alarm run (timers, the queue, the sweep) starts new work: the bot's events run one at a time, so a run
 * never holds the others up for long. What is left runs on the next alarm, a second later.
 */
export const RUN_MS = 8_000;

export interface Scope {
  ctx: Ctx;
  modules: readonly AnyModule[];
  started: number;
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

export function newScope(ctx: Ctx, modules: readonly AnyModule[]): Scope {
  return { ctx, modules, started: Date.now(), broken: new Set(), settings: new Map(), timerDue: undefined, cores: new Map(), apis: new Map(), depth: 0, members: new Map(), servers: new Map() };
}

/** Milliseconds left before the event should stop working, with KEEP_MS kept to answer. */
export function timeLeft(scope: Scope): number {
  return EVENT_MS - KEEP_MS - (Date.now() - scope.started);
}

/** Whether an alarm run should start no more work: past RUN_MS, or `room` short of the event's end. */
export function runOver(scope: Scope, room: number): boolean {
  return Date.now() - scope.started > RUN_MS || timeLeft(scope) < room;
}

/** After a module's part of the event rolled back: what this event cached of the database may be gone with it. */
export function forget(scope: Scope): void {
  scope.settings.clear();
  scope.timerDue = undefined;
}

export function moduleById(scope: Scope, id: string): AnyModule | undefined {
  return scope.modules.find(module => module.id === id);
}
