// The bus: modules tell each other what happened (`core.emit`) and listen (`on` in defineModule), without importing
// each other. Listeners run in compose order, in the emitter's event and transaction, each with its own core and in
// its own savepoint (guard.ts): a throw is logged, counted and undone, and the rest go on. Event names and data are
// typed in events.ts.
import type { Scope } from "./scope.ts";
import { callsLeft } from "./scope.ts";
import type { AnyModule } from "./module.ts";
import { coreFor } from "./core.ts";
import { BUSY, FAILED, isolated } from "./guard.ts";

/** How deep listeners may emit in turn: past it the event is dropped (a loop: two modules answering each other). */
const MAX_DEPTH = 3;

export async function emit(scope: Scope, from: string, name: string, data: unknown): Promise<unknown[]> {
  const listeners = scope.modules.filter(module => typeof (module.on as Record<string, unknown> | undefined)?.[name] === "function");
  if (!listeners.length) return [];
  if (scope.depth >= MAX_DEPTH) {
    console.error(`[${from}] ${name}: not delivered, as listeners emitted ${MAX_DEPTH} deep (two modules answering each other's events?)`);
    return [];
  }
  const guild = typeof (data as { guild?: unknown } | null)?.guild === "string" ? (data as { guild: string }).guild : "";
  const answers: unknown[] = [];
  scope.depth++;
  try {
    for (const module of listeners) {
      if (scope.broken.has(module.id)) continue;
      // The run's platform calls are all but used (camel-bots stops it at 1,000, undoing every write): the listeners
      // left hear nothing, which costs one delivery and keeps what the emitter did. A listener is part of its emitter's
      // item, so the 600 an alarm run stops starting items at doesn't cut it short.
      if (callsLeft(scope) <= 0) {
        console.error(`[${from}] ${name}: not delivered to ${module.id} or the listeners after it, as this run has used its platform calls`);
        break;
      }
      const answer = await isolated(scope, module, `on ${name}`, guild, () => listen(module, name, data, scope));
      if (answer !== undefined && answer !== BUSY && answer !== FAILED) answers.push(answer);
    }
  } finally {
    scope.depth--;
  }
  return answers;
}

function listen(module: AnyModule, name: string, data: unknown, scope: Scope): unknown {
  const handler = (module.on as Record<string, (this: AnyModule, data: unknown, ctx: Scope["ctx"], core: unknown) => unknown>)[name]!;
  return handler.call(module, data, scope.ctx, coreFor(scope, module));
}
