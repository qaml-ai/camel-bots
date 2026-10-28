// compose(modules): one bot from its modules. It merges their manifests (and adds /settings and /help), and gives the
// bot one handler per kind of event some module handles, which routes each event:
// - message: every module in order, until one returns STOP;
// - command: by name (names are unique across groups: `event.name` has no group); interaction: by customId's prefix
//   (`<module id>:`), or a command form's name; schedule: the timer alarm, or the module whose schedule it is; agent
//   and tools: by name; reactions, members, voice and the rest: every module that has the handler.
// Each module runs alone: a throw is logged with its id and the rest go on. A command or click that throws gets a short
// private "something went wrong" and then fails the event (logged, its writes undone), as it would without compose.
import type { Bot, Command, Ctx, Manifest, Tools } from "camel-bots";
import type { AnyModule, Core, Job, Timer } from "./module.ts";
import { STOP } from "./module.ts";
import { newScope, type Scope } from "./scope.ts";
import { applyMigrations } from "./migrations.ts";
import { coreFor } from "./core.ts";
import { SETTINGS_MODALS, settingsClick, settingsCommand } from "./panel.ts";
import { helpCard } from "./help.ts";
import { TIMER_ALARM, runTimers } from "./timers.ts";
import { DRAIN, drainQueue, type JobOutcome } from "./queue.ts";
import { errorText } from "./text.ts";
import { privately } from "./ui.ts";

export interface Composed {
  manifest: Manifest;
  handlers: Bot;
  tools: Tools;
}

const ID = /^[a-z][a-z0-9-]{0,15}$/;
const SOMETHING_WRONG = "Something went wrong with that. Try again in a moment; if it keeps happening, tell the server's staff.";
const SETTINGS_COMMAND: Command = { name: "settings", description: "Change this bot's settings for this server", requires: ["manageServer"], ephemeral: true };
const HELP_COMMAND: Command = { name: "help", description: "What this bot can do", ephemeral: true };

/** Core's own tables. Like any module's: append only. */
const CORE_MIGRATIONS = [
  "create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))",
  "create table if not exists core_problems (guild text not null, module text not null, purpose text not null, channel_id text not null default '', failures integer not null default 0, kind text not null, detail text not null, at integer not null, primary key (guild, module, purpose))",
  "create table if not exists core_timers (module text not null, guild text not null, kind text not null, key text not null, due integer not null, data text, primary key (module, guild, kind, key))",
  "create index if not exists core_timers_due on core_timers (due)",
  "create table if not exists core_state (name text primary key not null, value text not null)",
  "create table if not exists core_queue (id integer primary key, module text not null, guild text not null, kind text not null, lane text not null, data text not null, tries integer not null default 0, not_before integer not null)",
  "create index if not exists core_queue_lane on core_queue (lane, not_before, id)",
  "create table if not exists core_lanes (lane text primary key not null, recent text not null)",
  "create table if not exists core_cooldowns (guild text not null, module text not null, name text not null, user_id text not null, until integer not null, primary key (guild, module, name, user_id))",
];

/** The handlers every event of their kind goes to, in each module that has one. */
const FAN_OUT = ["reaction", "member", "messageEdited", "messageDeleted", "voice", "boost", "audit", "speech", "authorized"] as const;
type HandlerName = "message" | "command" | "interaction" | "schedule" | "timer" | "job" | "agent" | (typeof FAN_OUT)[number];
/** Handlers camel-bots runs only with their manifest flag (and refuses one without the other). */
const PAIRED: ReadonlyArray<[HandlerName, keyof Manifest]> = [["reaction", "reactions"], ["voice", "voice"], ["boost", "boosts"], ["messageEdited", "edits"], ["messageDeleted", "edits"]];
const FLAGS = ["channels", "history", "moderation", "messages", "edits", "dmChat", "roles", "manageChannels", "reactions", "members", "voice", "boosts", "listen", "speak", "audit", "invites", "joinServers"] as const;

export function compose(modules: readonly AnyModule[]): Composed {
  checkIds(modules);
  const all: readonly AnyModule[] = [coreModule(modules), ...modules];
  return { manifest: mergeManifests(all), handlers: handlersFor(all), tools: toolsFor(all) };
}

function checkIds(modules: readonly AnyModule[]) {
  const seen = new Set<string>(["core"]);
  for (const module of modules) {
    if (!ID.test(module.id)) throw new Error(`Module id "${module.id}": 1-16 lowercase letters, digits and -, starting with a letter`);
    if (seen.has(module.id)) throw new Error(`Two modules have the id "${module.id}"${module.id === "core" ? " (core is lib/core's own)" : ""}: ids are unique`);
    seen.add(module.id);
  }
}

/** lib/core as a module of its own: its tables, /settings and /help, and the staff roles setting. */
function coreModule(modules: readonly AnyModule[]): AnyModule {
  const commands = modules.flatMap(module => module.manifest?.commands ?? []);
  const hasSettings = modules.some(module => Object.keys(module.settings ?? {}).length > 0 || module.staff);
  const own: Command[] = [];
  if (hasSettings && !commands.some(command => command.name === "settings")) own.push(SETTINGS_COMMAND);
  if (!commands.some(command => command.name === "help")) own.push(HELP_COMMAND);
  return {
    id: "core", title: "General", description: "Settings for the whole bot.",
    migrations: CORE_MIGRATIONS,
    settings: { staffRoles: { kind: "roles", label: "Staff roles", help: "Who may use staff buttons (claim a ticket, review an application). The server's owner always may." } },
    manifest: { commands: own, ...(own.includes(SETTINGS_COMMAND) ? { modals: SETTINGS_MODALS } : {}) },
  };
}

/** Every module's manifest as one: lists joined (a name used twice is an error naming both modules), flags OR'd. */
function mergeManifests(all: readonly AnyModule[]): Manifest {
  const merged: Manifest = {};
  const owners = new Map<string, string>();
  const claim = (what: string, name: string, module: string) => {
    const other = owners.get(`${what}:${name}`);
    if (other) throw new Error(`${other} and ${module} both have a ${what} named "${name}"${what === "command" ? " (names are unique across groups)" : ""}: rename one`);
    owners.set(`${what}:${name}`, module);
  };
  for (const module of all) {
    const manifest = module.manifest ?? {};
    for (const command of manifest.commands ?? []) {
      claim("command", command.name, module.id);
      (merged.commands ??= []).push(command);
    }
    for (const schedule of manifest.schedules ?? []) {
      claim("schedule", schedule.name, module.id);
      (merged.schedules ??= []).push(schedule);
    }
    for (const [name, modal] of Object.entries(manifest.modals ?? {})) {
      claim("modal", name, module.id);
      (merged.modals ??= {})[name] = modal;
    }
    for (const [name, agent] of Object.entries(manifest.agents ?? {})) {
      claim("agent", name, module.id);
      (merged.agents ??= {})[name] = agent;
    }
    for (const flag of FLAGS) if (manifest[flag]) merged[flag] = true;
    if (manifest.hearBots) merged.hearBots = merged.hearBots === true || manifest.hearBots === true ? true : "camel";
    if (manifest.autoJoin) {
      merged.autoJoin = merged.autoJoin === true || manifest.autoJoin === true ? true
        : [...new Set([...(Array.isArray(merged.autoJoin) ? merged.autoJoin : []), ...manifest.autoJoin])];
    }
    if (manifest.wakeWords) merged.wakeWords = [...new Set([...(merged.wakeWords ?? []), ...manifest.wakeWords])].slice(0, 10);
    if (manifest.voiceCharacter && !merged.voiceCharacter) merged.voiceCharacter = manifest.voiceCharacter;
  }
  for (const [handler, flag] of PAIRED) if (all.some(module => typeof module[handler] === "function")) (merged as Record<string, unknown>)[flag] = true;
  const staff = all.find(module => module.staff);
  if (staff && !merged.roles && !merged.moderation) {
    throw new Error(`${staff.id} has staff: true: core.isStaff reads members' roles, which needs roles: true or moderation: true in its manifest`);
  }
  return merged;
}

/** Start an event: its scope, and every module's tables brought up to date. */
async function begin(all: readonly AnyModule[], ctx: Ctx): Promise<Scope> {
  const scope = newScope(ctx, all);
  await applyMigrations(scope);
  return scope;
}

/** Call one of a module's handlers as a method (`this` is the module). */
function call(module: AnyModule, name: HandlerName, event: unknown, ctx: Ctx, core: Core<any>): unknown {
  const handler = module[name] as unknown as (this: AnyModule, event: unknown, ctx: Ctx, core: Core<any>) => unknown;
  return handler.call(module, event, ctx, core);
}

/** Run a module's part of an event alone: a throw is logged with its id, and undefined comes back. */
async function guarded(module: AnyModule, what: string, run: () => unknown): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    console.error(`[${module.id}] ${what} failed:`, error);
    return undefined;
  }
}

/** Run a command or click: one that throws answers privately, then fails the event with the module's id in front. */
async function answer(ctx: Ctx, module: AnyModule, what: string, run: () => unknown): Promise<void> {
  try {
    await run();
  } catch (error) {
    await ctx.reply(privately(SOMETHING_WRONG)).catch(() => undefined);
    if (error instanceof Error) {
      error.message = `[${module.id}] ${what}: ${error.message}`;
      throw error;
    }
    throw new Error(`[${module.id}] ${what}: ${errorText(error)}`);
  }
}

function handlersFor(all: readonly AnyModule[]): Bot {
  const having = (name: HandlerName) => all.filter(module => typeof module[name] === "function");
  const owner = (what: "commands" | "schedules", name: string) => all.find(module => module.manifest?.[what]?.some(entry => entry.name === name));
  const core = all[0]!;
  const handlers: Bot = {};

  handlers.command = async (event, ctx) => {
    const scope = await begin(all, ctx);
    const module = owner("commands", event.name);
    if (module === core) {
      await answer(ctx, core, `/${event.name}`, () => (event.name === "settings" ? settingsCommand(scope, event.guild) : ctx.reply(helpCard(all))));
      return;
    }
    if (!module?.command) {
      await ctx.reply(privately("That command isn't used any more."));
      return;
    }
    if (scope.broken.has(module.id)) throw await brokenAnswer(ctx, module);
    await answer(ctx, module, `/${event.name}`, () => call(module, "command", event, ctx, coreFor(scope, module)));
  };

  handlers.interaction = async (event, ctx) => {
    const scope = await begin(all, ctx);
    const prefix = event.customId.split(":")[0];
    if (prefix === "core") {
      await answer(ctx, core, "settings", () => settingsClick(scope, event));
      return;
    }
    // A command's form submits with the command's name as its customId.
    const module = all.find(found => found.id === prefix && found !== core) ?? owner("commands", event.customId);
    if (!module?.interaction) {
      await ctx.reply(privately("This button isn't used any more."));
      return;
    }
    if (scope.broken.has(module.id)) throw await brokenAnswer(ctx, module);
    await answer(ctx, module, `${event.customId}`, () => call(module, "interaction", event, ctx, coreFor(scope, module)));
  };

  handlers.schedule = async (event, ctx) => {
    const scope = await begin(all, ctx);
    if (event.name === TIMER_ALARM) {
      await runTimers(scope, event, (module, timer) => runTimer(scope, module, timer));
      return;
    }
    const module = owner("schedules", event.name) ?? all.find(found => event.name.startsWith(`${found.id}:`));
    if (!module?.schedule || scope.broken.has(module.id)) {
      console.warn(`[core] no module runs the schedule ${event.name}`);
      return;
    }
    await guarded(module, `schedule ${event.name}`, () => call(module, "schedule", event, ctx, coreFor(scope, module)));
  };

  const listening = having("message");
  if (listening.length) {
    handlers.message = async (event, ctx) => {
      const scope = await begin(all, ctx);
      for (const module of listening) {
        if (scope.broken.has(module.id)) continue;
        const result = await guarded(module, "message", () => call(module, "message", event, ctx, coreFor(scope, module)));
        if (result === STOP) break;
      }
    };
  }

  if (having("agent").length) {
    handlers.agent = async (event, ctx) => {
      const scope = await begin(all, ctx);
      const module = all.find(found => found.manifest?.agents?.[event.agent.name] && found.agent);
      if (!module || scope.broken.has(module.id)) return;
      await guarded(module, `agent ${event.agent.name}`, () => call(module, "agent", event, ctx, coreFor(scope, module)));
    };
  }

  for (const name of FAN_OUT) {
    const modules = having(name);
    if (!modules.length) continue;
    (handlers as Record<string, unknown>)[name] = async (event: unknown, ctx: Ctx) => {
      const scope = await begin(all, ctx);
      for (const module of modules) {
        if (!scope.broken.has(module.id)) await guarded(module, name, () => call(module, name, event, ctx, coreFor(scope, module)));
      }
    };
  }
  return handlers;
}

/** A due timer: the queue's drain (core's own), or its module's `timer` handler. */
async function runTimer(scope: Scope, module: AnyModule, timer: Timer): Promise<void> {
  if (module.id === "core" && timer.kind === DRAIN.kind) {
    await drainQueue(scope, (owner, job) => runJob(scope, owner, job));
    return;
  }
  if (!module.timer) {
    console.warn(`[${module.id}] a timer (${timer.kind}:${timer.key}) came due, but the module has no timer handler: dropped`);
    return;
  }
  await guarded(module, `timer ${timer.kind}:${timer.key}`, () => call(module, "timer", timer, scope.ctx, coreFor(scope, module)));
}

async function runJob(scope: Scope, module: AnyModule, job: Job): Promise<JobOutcome> {
  try {
    await call(module, "job", job, scope.ctx, coreFor(scope, module));
    return { ok: true };
  } catch (error) {
    console.warn(`[${module.id}] job ${job.kind} failed (try ${job.tries + 1}): ${errorText(error)}`);
    return { ok: false, error: errorText(error) };
  }
}

/** A command or click for a module whose migration failed (logged): a private answer, and an error for the event. */
async function brokenAnswer(ctx: Ctx, module: AnyModule): Promise<Error> {
  await ctx.reply(privately(SOMETHING_WRONG)).catch(() => undefined);
  return new Error(`[${module.id}] its tables couldn't be updated (a migration failed: see the logs), so it is off`);
}

/** Every module's tools, each run as its own event with its module's core. */
function toolsFor(all: readonly AnyModule[]): Tools {
  const tools: Tools = {};
  for (const module of all) {
    for (const [name, tool] of Object.entries(module.tools ?? {})) {
      if (Object.hasOwn(tools, name)) throw new Error(`Two modules have a tool named "${name}": rename one`);
      tools[name] = {
        description: tool.description,
        input: tool.input,
        ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
        ...(tool.cpuMs !== undefined ? { cpuMs: tool.cpuMs } : {}),
        async run(args, ctx, toolCall) {
          const scope = await begin(all, ctx);
          if (scope.broken.has(module.id)) throw new Error(`[${module.id}] its tables couldn't be updated (a migration failed: see the logs)`);
          return tool.run(args, ctx, toolCall, coreFor(scope, module));
        },
      };
    }
  }
  return tools;
}
