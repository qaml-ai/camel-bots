// The `core` argument each handler gets: the helpers of settings.ts, post.ts, timers.ts, queue.ts and people.ts, bound
// to its module and this event. Made once per module per event.
import type { Scope } from "./scope.ts";
import { timeLeft } from "./scope.ts";
import type { AnyModule, Core } from "./module.ts";
import { readSettings, writeSetting } from "./settings.ts";
import { clearProblem, post, saveProblem } from "./post.ts";
import { cancelTimer, setTimer } from "./timers.ts";
import { addJobs, pendingJobs } from "./queue.ts";
import { cooldown, isStaff } from "./people.ts";

export function coreFor(scope: Scope, module: AnyModule): Core<any> {
  const made = scope.cores.get(module.id);
  if (made) return made as Core<any>;
  const id = module.id;
  const core: Core<any> = {
    module: id,
    settings: guild => readSettings(scope, module, guild),
    setSetting: (guild, key, value) => writeSetting(scope, module, guild, key, value),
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
    timeLeft: () => timeLeft(scope),
    isStaff: (guild, user) => isStaff(scope, guild, user),
    cooldown: (guild, user, name, ms) => cooldown(scope, id, guild, user, name, ms),
    log: (...values) => console.log(`[${id}]`, ...values),
  };
  scope.cores.set(id, core);
  return core;
}
