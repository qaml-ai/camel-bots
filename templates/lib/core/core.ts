// The `core` argument each handler gets: the helpers of settings.ts, post.ts, timers.ts, queue.ts, people.ts, bus.ts
// and raid.ts, bound to its module and this event. Made once per module per event.
import type { Scope } from "./scope.ts";
import { callsLeft, timeLeft } from "./scope.ts";
import type { AnyModule, Core } from "./module.ts";
import { readSettings, writeSetting } from "./settings.ts";
import { clearProblem, post, saveProblem } from "./post.ts";
import { cancelTimer, setTimer } from "./timers.ts";
import { addJobs, pendingJobs } from "./queue.ts";
import { botMayActOn, cooldown, isStaff, mayActOn, member, serverZone, staffRoles } from "./people.ts";
import { setGeneral } from "./panel.ts";
import { emit } from "./bus.ts";
import { endRaid, getRaid, startRaid } from "./raid.ts";
import { commandText } from "./names.ts";

export function coreFor(scope: Scope, module: AnyModule): Core<any> {
  const made = scope.cores.get(module.id);
  if (made) return made as Core<any>;
  const id = module.id;
  const core: Core<any> = {
    id,
    settings: guild => readSettings(scope, module, guild),
    setSetting: (guild, key, value) => writeSetting(scope, module, guild, key, value),
    timezone: guild => serverZone(scope, guild),
    staffRoles: guild => staffRoles(scope, guild),
    setGeneral: (guild, key, value) => setGeneral(scope, module, guild, key, value),
    post: (to, message) => post(scope, id, to, message),
    problem: (guild, purpose, text) => (text === null ? clearProblem(scope, guild, id, purpose) : saveProblem(scope, guild, id, purpose, { failures: 1, kind: "other", detail: text })),
    timers: {
      set: timer => setTimer(scope, id, timer),
      cancel: timer => cancelTimer(scope, id, timer),
    },
    queue: {
      add: (guild, kind, items, lane) => addJobs(scope, id, guild, kind, items, lane),
      pending: (guild, kind) => pendingJobs(scope, id, guild, kind),
    },
    emit: (name, data) => emit(scope, id, name, data) as Promise<never[]>,
    module: (other: string) => api(scope, other) as never,
    has: other => scope.modules.some(found => found.id === other) && !scope.broken.has(other),
    raid: {
      get: guild => getRaid(scope, guild),
      start: (guild, options) => startRaid(scope, id, guild, options),
      end: (guild, by) => endRaid(scope, id, guild, by),
    },
    timeLeft: () => timeLeft(scope),
    callsLeft: () => callsLeft(scope),
    isStaff: (guild, user, roles) => isStaff(scope, guild, user, roles),
    cooldown: (guild, user, name, ms) => cooldown(scope, id, guild, user, name, ms),
    member: (guild, user, options) => member(scope, guild, user, options?.fresh === true),
    mayActOn: (guild, actor, target, verb) => mayActOn(scope, guild, actor, target, verb),
    botMayActOn: (guild, target, verb) => botMayActOn(scope, guild, target, verb),
    command: (name, group) => commandText(scope.modules, module, name, group, scope.ctx.commandPrefix),
    log: (...values) => console.log(`[${id}]`, ...values),
  };
  scope.cores.set(id, core);
  return core;
}

/** Another module's api for this event, made once with its own core: null when it isn't in the bot, or is off. */
function api(scope: Scope, id: string): unknown {
  if (scope.apis.has(id)) return scope.apis.get(id);
  const target = scope.modules.find(module => module.id === id);
  const made = target?.api && !scope.broken.has(id) ? target.api(scope.ctx, coreFor(scope, target)) ?? null : null;
  scope.apis.set(id, made);
  return made;
}
