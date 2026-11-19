// The `core` argument each handler gets: the helpers of settings.ts, post.ts, timers.ts, queue.ts, people.ts, bus.ts
// and raid.ts, bound to its module and this event. Made once per module per event.
import type { Scope } from "./scope.ts";
import { callsLeft, timeLeft, requireGuild } from "./scope.ts";
import type { AnyModule, Core, IdRules } from "./module.ts";
import { checkIdsIn, checkSetting, checkSettingIn, readSettings, writeSetting } from "./settings.ts";
import { clearProblem, plainProblems, post, saveProblem } from "./post.ts";
import { cancelTimer, setTimer } from "./timers.ts";
import { addJobs, pendingJobs } from "./queue.ts";
import { botMayActOn, cooldown, isStaff, mayActOn, member, serverZone, staffRoles } from "./people.ts";
import { setGeneral } from "./panel.ts";
import { emit } from "./bus.ts";
import { endRaid, getRaid, startRaid } from "./raid.ts";
import { commandText } from "./names.ts";

export function coreFor(s: Scope, module: AnyModule): Core<any> {
  const made = s.cores.get(module.id);
  if (made) return made as Core<any>;
  const id = module.id;
  const guild = (value: string) => { requireGuild(s, value); return value; };
  // A blank timer/job guild means this database: old modules use it for sweep and queue work.
  const workGuild = (value: string) => guild(value || (s.serverStorage ? s.guild ?? "" : ""));
  // Whose setting a key is for checkSetting and checkSettingIn: the module's own, else the server's General staff roles
  // or time zone (core's own, which setGeneral saves) for a module with `staff: true` or `timezone: true`. A module's
  // own key of the same name wins: tickets' staffRoles is its own (Ticket staff), not General's.
  const settingOf = (key: string): AnyModule => {
    if (Object.hasOwn(module.settings ?? {}, key)) return module;
    const general = (key === "staffRoles" && module.staff) || (key === "timezone" && module.timezone);
    return (general && s.modules.find(found => found.id === "core")) || module;
  };
  const core: Core<any> = {
    id,
    storage: s.serverStorage ? "server" : "bot",
    eventGuild: s.guild,
    settings: g => readSettings(s, module, guild(g)),
    setSetting: (g, key, value) => writeSetting(s, module, guild(g), key, value),
    checkSetting: (key, value) => checkSetting(settingOf(key), key, value) as never,
    checkSettingIn: (g, key, value) => checkSettingIn(s, settingOf(key), guild(g), key, value) as never,
    checkIdsIn: (g: string, kind: "channel" | "role", ids: readonly string[], options?: IdRules) => checkIdsIn(s, guild(g), kind, ids, options),
    timezone: g => serverZone(s, guild(g)),
    staffRoles: g => staffRoles(s, guild(g)),
    setGeneral: (g, key, value) => setGeneral(s, module, guild(g), key, value),
    post: (to, message) => (guild(to.guild), post(s, id, to, message)),
    problem: (g, purpose, text) => (guild(g), text === null ? clearProblem(s, g, id, purpose) : saveProblem(s, g, id, purpose, { failures: 1, kind: "other", detail: text })),
    problems: g => plainProblems(s, guild(g), id),
    timers: {
      set: timer => setTimer(s, id, { ...timer, guild: workGuild(timer.guild) }),
      cancel: timer => cancelTimer(s, id, { ...timer, guild: workGuild(timer.guild) }),
    },
    queue: {
      add: (g, kind, items, lane) => addJobs(s, id, workGuild(g), kind, items, lane),
      pending: (g, kind) => pendingJobs(s, id, workGuild(g), kind),
    },
    emit: (name, data) => emit(s, id, name, data) as Promise<never[]>,
    module: (other: string) => api(s, other) as never,
    has: other => s.modules.some(found => found.id === other) && !s.broken.has(other),
    raid: {
      get: g => getRaid(s, guild(g)),
      start: (g, options) => startRaid(s, id, guild(g), options),
      end: (g, by) => endRaid(s, id, guild(g), by),
    },
    timeLeft: () => timeLeft(s),
    callsLeft: () => callsLeft(s),
    isStaff: (g, user, roles) => isStaff(s, guild(g), user, roles),
    cooldown: (g, user, name, ms) => cooldown(s, id, guild(g), user, name, ms),
    member: (g, user, options) => member(s, guild(g), user, options?.fresh === true),
    mayActOn: (g, actor, target, verb) => mayActOn(s, guild(g), actor, target, verb),
    botMayActOn: (g, target, verb) => botMayActOn(s, guild(g), target, verb),
    command: (name, group) => commandText(s.modules, module, name, group, s.ctx.commandPrefix),
    log: (...values) => console.log(`[${id}]`, ...values),
  };
  s.cores.set(id, core);
  return core;
}

/** Another module's api for this event, made once with its own core: null when it isn't in the bot, or is off. */
function api(s: Scope, id: string): unknown {
  if (s.apis.has(id)) return s.apis.get(id);
  const target = s.modules.find(module => module.id === id);
  const made = target?.api && !s.broken.has(id) ? target.api(s.ctx, coreFor(s, target)) ?? null : null;
  s.apis.set(id, made);
  return made;
}
