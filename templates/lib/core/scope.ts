// One event's state. Each event runs in a fresh sandbox, so nothing lasts in memory from one to the next: compose makes
// a Scope as a handler starts, and what it caches (settings, the timer alarm's time) is this event's only.
import type { Ctx, Json } from "camel-bots";
import type { AnyModule } from "./module.ts";

/** An event's time limit (camel-bots': 30 s), and what is kept back of it to answer and save. */
export const EVENT_MS = 30_000;
export const KEEP_MS = 6_000;

export interface Scope {
  ctx: Ctx;
  modules: readonly AnyModule[];
  started: number;
  /** Modules whose migrations failed in this event: their handlers don't run (migrations.ts). */
  broken: Set<string>;
  /** Stored settings by server, then by module (settings.ts). */
  settings: Map<string, Record<string, Record<string, Json>>>;
  /** When the timer alarm is set for, once read (timers.ts); null when none is. */
  timerDue: number | null | undefined;
  /** Each module's Core for this event (compose.ts). */
  cores: Map<string, unknown>;
}

export function newScope(ctx: Ctx, modules: readonly AnyModule[]): Scope {
  return { ctx, modules, started: Date.now(), broken: new Set(), settings: new Map(), timerDue: undefined, cores: new Map() };
}

/** Milliseconds left before the event should stop working, with KEEP_MS kept to answer. */
export function timeLeft(scope: Scope): number {
  return EVENT_MS - KEEP_MS - (Date.now() - scope.started);
}

export function moduleById(scope: Scope, id: string): AnyModule | undefined {
  return scope.modules.find(module => module.id === id);
}
