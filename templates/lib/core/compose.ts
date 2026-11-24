// compose(modules): one bot from its modules. It merges their manifests (and adds /settings and /help), and gives the
// bot one handler per kind of event some module handles, which routes each event:
// - message: every module in order, until one returns STOP (a module with messageEvents "addressed" only gets
//   messages addressed to the bot);
// - command: by group and name; interaction: by customId's prefix (`<module id>:`), a command form's name, or the
//   Chat in DMs button to the module with dmChat; schedule: the timer alarm, the sweep, or the module whose schedule it
//   is; agent and tools: by name; reactions, members, voice and the rest: every module that has the handler.
// A page's data and methods (a module's `ui`) are the bot's `ui`, each under its module's id (uiFor, at the end).
// Each module's part runs alone (guard.ts): in its own transaction, a throw logged, counted and undone, and the rest go
// on. A command or click that throws gets a short private "something went wrong" and then fails the event (logged, its
// writes undone), as it would without compose.
import type { Bot, Command, CommandEvent, CommandPermission, Ctx, Manifest, PageCall, PageHandler, Tools, Ui } from "camel-bots";
import type { AnyModule, Core, Job, ModulePageData, ModulePageMethod, PageCaller, Sweep, Timer } from "./module.ts";
import { STOP } from "./module.ts";
import { forget, newScope, runOver, type Scope } from "./scope.ts";
import { applyMigrations } from "./migrations.ts";
import { coreFor } from "./core.ts";
import { flatNames } from "./names.ts";
import { SETTINGS_MODALS, settingsClick, settingsCommand } from "./panel.ts";
import { commandPath, helpCard } from "./help.ts";
import { TIMER_ALARM, runTimers, setTimer } from "./timers.ts";
import { DRAIN, JOB_TRIES, drainQueue, type JobOutcome } from "./queue.ts";
import { RAID_TIMER, raidTimer } from "./raid.ts";
import { BUSY, countFailure, isBusy, isolated } from "./guard.ts";
import { errorText, joinList } from "./text.ts";
import { saveProblem } from "./post.ts";
import { privately } from "./ui.ts";
import { member } from "./people.ts";

export interface Composed {
  manifest: Manifest;
  handlers: Bot;
  tools: Tools;
  /**
   * The modules' page data and methods (uiFor), empty when none has any. bot.ts exports it as `ui` only in a bot
   * with a module page: a bot without one has no `ui` export at all, so camel still gives it its own Settings page.
   */
  ui: Required<Ui>;
}

export { COMMAND_NAMES } from "./names.ts";

const ID = /^[a-z][a-z0-9-]{0,15}$/;
const SOMETHING_WRONG = "Something went wrong with that. Try again in a moment; if it keeps happening, tell the server's staff.";
const SETTINGS_COMMAND: Command = { name: "settings", description: "Change this bot's settings for this server", requires: ["manageServer"], ephemeral: true };
const HELP_COMMAND: Command = { name: "help", description: "What this bot can do", ephemeral: true };
/** The one manifest schedule behind every module's `sweep`: hourly (interval, naturally phased per bot). A sweep cut short goes on from a core timer. */
const SWEEP = { name: "core:sweep", every: 3_600_000 } as const;
const SWEEP_REST = "sweep";
const SERVER_SWEEP = "core:server-sweep";
/** A busy timer (Discord or camel said wait) runs again this much later. */
const BUSY_RETRY_MS = 30_000;
/** A timer whose handler throws runs again (30 s, 1, 2, 4 minutes later), this many runs in all, then shows a problem. */
const TIMER_TRIES = 5;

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
  "create table if not exists core_failures (guild text not null, module text not null, day text not null, count integer not null, what text not null, detail text not null, at integer not null, primary key (guild, module))",
  "alter table core_timers add column tries integer not null default 0",
];

/** The handlers every event of their kind goes to, in each module that has one. */
const FAN_OUT = ["reaction", "member", "messageEdited", "messageDeleted", "voice", "boost", "audit", "speech", "authorized", "recording", "presence", "twitch", "feed", "erlc"] as const;
type HandlerName = "message" | "command" | "interaction" | "schedule" | "webhook" | "timer" | "job" | "agent" | (typeof FAN_OUT)[number];
/** Handlers camel-bots runs only with their manifest flag (and refuses one without the other). */
const PAIRED: ReadonlyArray<[HandlerName, keyof Manifest]> = [["reaction", "reactions"], ["voice", "voice"], ["boost", "boosts"], ["messageEdited", "edits"], ["messageDeleted", "edits"]];
const FLAGS = [
  "channels", "history", "moderation", "messages", "edits", "dmChat", "roles", "manageChannels", "manageRoles", "mentionEveryone", "mentionRoles",
  "reactions", "members", "presence", "voice", "boosts", "listen", "speak", "recordVoice", "playAudio", "audit", "invites", "joinServers", "moveMembers",
  "robloxRanks", "erlcCommands", "manageExpressions", "pins", "scheduledEvents", "manageEvents",
] as const;

/** A command as the bot registers it, and the module and declaration it routes to. */
type Route = { module: AnyModule; declared: Command; registered: Command };
const routeKey = (group: string | undefined, name: string) => `${group ?? ""} ${name}`;

export function compose(modules: readonly AnyModule[], options: { storage?: "server" | "bot" } = {}): Composed {
  checkIds(modules);
  // The bot's own code (`custom`) doesn't count: adding a command of its own leaves a template's names as they were.
  const flat = flatNames(modules);
  const all: readonly AnyModule[] = [coreModule(modules, flat), ...modules];
  const routes = commandRoutes(all, flat);
  return { manifest: { ...mergeManifests(all, routes), ...options, ...(options.storage === "server" ? { sharedMigrations: ["create table if not exists core_migrations (module text primary key not null, count integer not null, checksum text not null)"] } : {}) }, handlers: handlersFor(all, routes, options.storage === "server"), tools: toolsFor(all, options.storage === "server"), ui: uiFor(all, options.storage === "server") };
}

function checkIds(modules: readonly AnyModule[]) {
  const seen = new Set<string>(["core"]);
  for (const module of modules) {
    if (!ID.test(module.id)) throw new Error(`Module id "${module.id}": 1-16 lowercase letters, digits and -, starting with a letter`);
    if (seen.has(module.id)) throw new Error(`Two modules have the id "${module.id}"${module.id === "core" ? " (core is lib/core's own)" : ""}: ids are unique`);
    seen.add(module.id);
  }
  const first = modules.filter(module => module.firstAgent);
  if (first.length > 1) throw new Error(`${first.map(module => module.id).join(" and ")} both want the bot's first agent (firstAgent: the voice persona): only one may have it`);
}

/** lib/core as a module of its own: its tables, /settings and /help, and the General page (staff roles, time zone). */
function coreModule(modules: readonly AnyModule[], flat: boolean): AnyModule {
  // The modules' commands at the top (/settings and /help are core's unless a module has its own).
  const commands = modules.flatMap(module => module.manifest?.commands ?? []).filter(command => flat || !command.group);
  const staff = modules.some(module => module.staff), zone = modules.some(module => module.timezone);
  const hasSettings = staff || zone || modules.some(module => Object.keys(module.settings ?? {}).length > 0);
  const own: Command[] = [];
  if (hasSettings && !commands.some(command => command.name === "settings")) own.push(SETTINGS_COMMAND);
  if (!commands.some(command => command.name === "help")) own.push(HELP_COMMAND);
  return {
    id: "core", title: "General", description: "Settings for the whole bot.",
    migrations: CORE_MIGRATIONS,
    sharedMigrations: CORE_MIGRATIONS,
    settings: {
      ...(staff ? { staffRoles: { kind: "roles", label: "Staff roles", help: "Who may use staff buttons (claim a ticket, review an application). The server's owner always may." } } : {}),
      ...(zone ? { timezone: { kind: "timezone", label: "Time zone", default: "UTC", help: "The server's time: daily posts, \"today\", events and sessions follow it." } } : {}),
    },
    manifest: { commands: own, ...(own.includes(SETTINGS_COMMAND) ? { modals: SETTINGS_MODALS } : {}) },
  };
}

/** Every command as registered (without its group when `flat`), by group and name: a pair used twice names both modules. */
function commandRoutes(all: readonly AnyModule[], flat: boolean): Map<string, Route> {
  const routes = new Map<string, Route>();
  for (const module of all) {
    for (const declared of module.manifest?.commands ?? []) {
      const registered: Command = flat && module.id !== "core" && declared.group ? (({ group: _, ...rest }) => rest)(declared) : declared;
      const key = routeKey(registered.group, registered.name);
      const other = routes.get(key);
      if (other) throw new Error(`${other.module.id} and ${module.id} both have the command "${commandPath(registered)}": rename one, or put it in the module's own group`);
      routes.set(key, { module, declared, registered });
    }
  }
  return routes;
}

/** Every module's manifest as one: lists joined (a name used twice is an error naming both modules), flags OR'd. */
function mergeManifests(all: readonly AnyModule[], routes: Map<string, Route>): Manifest {
  const merged: Manifest = {};
  const owners = new Map<string, string>();
  const claim = (what: string, name: string, module: string) => {
    const other = owners.get(`${what}:${name}`);
    if (other) throw new Error(`${other} and ${module} both have a ${what} named "${name}": rename one`);
    owners.set(`${what}:${name}`, module);
  };
  const commands = [...routes.values()].map(route => route.registered);
  if (commands.length) merged.commands = commands;
  // Its agents first, for the module that wants the bot's first agent (the voice persona).
  const agentOrder = [...all].sort((a, b) => Number(b.firstAgent === true) - Number(a.firstAgent === true));
  for (const module of agentOrder) {
    for (const [name, agent] of Object.entries(module.manifest?.agents ?? {})) {
      claim("agent", name, module.id);
      (merged.agents ??= {})[name] = agent;
    }
  }
  for (const module of all) {
    const manifest = module.manifest ?? {};
    for (const schedule of manifest.schedules ?? []) {
      claim("schedule", schedule.name, module.id);
      (merged.schedules ??= []).push(schedule);
    }
    for (const [name, modal] of Object.entries(manifest.modals ?? {})) {
      claim("modal", name, module.id);
      (merged.modals ??= {})[name] = modal;
    }
    for (const hook of manifest.webhooks ?? []) {
      if (webhookOwner(all, hook.name) !== module) throw new Error(`${module.id}'s webhook "${hook.name}": a module's webhooks are named "${module.id}" or "${module.id}-…", so compose knows whose a POST is`);
      claim("webhook", hook.name, module.id);
      (merged.webhooks ??= []).push(hook);
    }
    // Feeds watched: every module's (one URL once); each module's feed handler picks the items of its own.
    for (const feed of manifest.feeds ?? []) {
      if (!(merged.feeds ?? []).some(other => other.url === feed.url)) (merged.feeds ??= []).push(feed);
    }
    // One ER:LC private server a bot: its key's secret named once, the log kinds every module wants.
    if (manifest.erlc) {
      if (merged.erlc?.secret && manifest.erlc.secret && merged.erlc.secret !== manifest.erlc.secret) {
        throw new Error(`Two modules name different ER:LC key secrets (${merged.erlc.secret}, ${manifest.erlc.secret}) in ${module.id}: one bot hears one private server's logs`);
      }
      const secret = merged.erlc?.secret ?? manifest.erlc.secret;
      const events = [...new Set([...(merged.erlc?.events ?? []), ...(manifest.erlc.events ?? [])])];
      merged.erlc = { ...(secret ? { secret } : {}), ...(events.length ? { events } : {}) };
    }
    // Twitch channels heard: every module's, each told by `event.action` whether it went live or offline.
    if (manifest.twitch) {
      const channels = [...new Set([...(merged.twitch?.channels ?? []), ...(manifest.twitch.channels ?? [])])];
      const events = [...new Set([...(merged.twitch?.events ?? []), ...(manifest.twitch.events ?? ["online" as const])])];
      merged.twitch = { ...(channels.length ? { channels } : {}), events };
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
  if (all.some(module => module.sweep)) {
    claim("schedule", SWEEP.name, "core");
    (merged.schedules ??= []).push(SWEEP);
  }
  for (const [handler, flag] of PAIRED) if (all.some(module => typeof module[handler] === "function")) (merged as Record<string, unknown>)[flag] = true;
  // A twitch handler hears the channels its code follows (ctx.twitch.follow) with no list of its own.
  if (!merged.twitch && all.some(module => typeof module.twitch === "function")) merged.twitch = {};
  // An erlc handler hears the server whose key is the bot's ERLC_SERVER_KEY when no module names another.
  if (!merged.erlc && all.some(module => typeof module.erlc === "function")) merged.erlc = {};
  // Only messages addressed to the bot when every module that reads messages asks for only those; otherwise all come,
  // and compose skips the modules that asked (handlersFor).
  const reading = all.filter(module => typeof module.message === "function");
  if (reading.length && reading.every(module => module.manifest?.messageEvents === "addressed")) merged.messageEvents = "addressed";
  return merged;
}

/** Whose webhook a name is: the module named so, or the longest id it starts with followed by "-" (`streams-youtube`). */
function webhookOwner(all: readonly AnyModule[], name: string): AnyModule | undefined {
  return all.filter(module => name === module.id || name.startsWith(`${module.id}-`)).sort((a, b) => b.id.length - a.id.length)[0];
}

/** Start an event: its scope, and every module's tables brought up to date. */
async function begin(all: readonly AnyModule[], ctx: Ctx, event: unknown, serverStorage: boolean): Promise<Scope> {
  const guild = guildOf(event) || null;
  const scope = newScope(ctx, all, guild, serverStorage);
  await applyMigrations(scope);
  if (serverStorage) await applyMigrations(scope, true);
  if (serverStorage && guild && all.some(module => module.sweep)) {
    const [armed] = await scope.ctx.sql.query("select value from core_state where name = 'server_sweep'");
    if (!armed) {
      await scope.ctx.schedule.at(SERVER_SWEEP, 3_600_000);
      await scope.ctx.sql.exec("insert into core_state (name, value) values ('server_sweep', '1')");
    }
  }
  return scope;
}

/** Call one of a module's handlers as a method (`this` is the module). */
function call(module: AnyModule, name: HandlerName, event: unknown, ctx: Ctx, core: Core<any>): unknown {
  const handler = module[name] as unknown as (this: AnyModule, event: unknown, ctx: Ctx, core: Core<any>) => unknown;
  return handler.call(module, event, ctx, core);
}

/** An event's server, when it has one: what failures are counted against. */
const guildOf = (event: unknown) => {
  const guild = (event as { guild?: unknown } | null)?.guild;
  return typeof guild === "string" ? guild : "";
};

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

function handlersFor(all: readonly AnyModule[], routes: Map<string, Route>, serverStorage: boolean): Bot {
  const having = (name: HandlerName) => all.filter(module => typeof module[name] === "function");
  const scheduleOwner = (name: string) => all.find(module => module.manifest?.schedules?.some(entry => entry.name === name));
  // A command's form: by its name and the group its submit carries (none on a form opened before submits had it).
  const formOwner = (name: string, group: string | undefined) =>
    [...routes.values()].find(route => route.registered.name === name && route.registered.modal && (group === undefined || route.registered.group === group));
  const core = all[0]!;
  const handlers: Bot = {};
  /** The command an event names: by group and name; an event without its group (from before groups came), by name. */
  const routeOf = (event: CommandEvent) => {
    const found = routes.get(routeKey(event.group, event.name));
    if (found || event.group !== undefined) return found;
    const named = [...routes.values()].filter(route => route.registered.name === event.name);
    return named.length === 1 ? named[0] : undefined;
  };

  handlers.command = async (event, raw) => {
    const scope = await begin(all, raw, event, serverStorage);
    const ctx = scope.ctx;
    const route = routeOf(event);
    const module = route?.module;
    if (module === core) {
      await answer(ctx, core, `/${event.name}`, () => (event.name === "settings" ? settingsCommand(scope, event.guild) : ctx.reply(helpCard(all, [...routes.values()], ctx.commandPrefix))));
      return;
    }
    if (!route || !module?.command) {
      await ctx.reply(privately("That command isn't used any more."));
      return;
    }
    if (scope.broken.has(module.id)) throw await brokenAnswer(ctx, module);
    // The module sees its own group, however the command is registered.
    const own: CommandEvent = { ...event };
    if (route.declared.group) own.group = route.declared.group;
    else delete own.group;
    await answer(ctx, module, `/${commandPath(route.declared)}`, () => call(module, "command", own, ctx, coreFor(scope, module)));
  };

  handlers.interaction = async (event, raw) => {
    const scope = await begin(all, raw, event, serverStorage);
    const ctx = scope.ctx;
    const prefix = event.customId.split(":")[0];
    if (prefix === "core") {
      await answer(ctx, core, "settings", () => settingsClick(scope, event));
      return;
    }
    // A command's form submits with the command's name as its customId, and its group; the Chat in DMs button ("dm"
    // unless it was given one) goes to the module that chats in DMs.
    const module = all.find(found => found.id === prefix && found !== core) ?? formOwner(event.customId, event.group)?.module
      ?? (event.dmOpened || event.customId === "dm" ? all.find(found => found.manifest?.dmChat && found.interaction) : undefined);
    if (!module?.interaction) {
      await ctx.reply(privately("This button isn't used any more."));
      return;
    }
    if (scope.broken.has(module.id)) throw await brokenAnswer(ctx, module);
    await answer(ctx, module, `${event.customId}`, () => call(module, "interaction", event, ctx, coreFor(scope, module)));
  };

  handlers.schedule = async (event, raw) => {
    const scope = await begin(all, raw, event, serverStorage);
    const ctx = scope.ctx;
    if (event.name === TIMER_ALARM) {
      await runTimers(scope, event, (module, timer) => runTimer(scope, module, timer));
      return;
    }
    if (event.name === SWEEP.name || event.name === SERVER_SWEEP) {
      if (event.name === SERVER_SWEEP) await ctx.schedule.at(SERVER_SWEEP, 3_600_000);
      await runSweep(scope, all.filter(module => module.sweep).map(module => module.id), await firstSweepToday(scope));
      return;
    }
    const module = scheduleOwner(event.name) ?? all.find(found => event.name.startsWith(`${found.id}:`));
    if (!module?.schedule || scope.broken.has(module.id)) {
      console.warn(`[core] no module runs the schedule ${event.name}`);
      return;
    }
    await isolated(scope, module, `schedule ${event.name}`, null, () => call(module, "schedule", event, ctx, coreFor(scope, module)));
  };

  if (all.some(module => typeof module.webhook === "function")) {
    handlers.webhook = async (event, raw) => {
      const scope = await begin(all, raw, event, serverStorage);
      const ctx = scope.ctx;
      const module = webhookOwner(all, event.name);
      if (!module?.webhook || scope.broken.has(module.id)) {
        console.warn(`[core] no module takes the webhook ${event.name}`);
        return;
      }
      await isolated(scope, module, `webhook ${event.name}`, null, () => call(module, "webhook", event, ctx, coreFor(scope, module)));
    };
  }

  const listening = having("message");
  if (listening.length) {
    handlers.message = async (event, raw) => {
      const scope = await begin(all, raw, event, serverStorage);
      const ctx = scope.ctx;
      for (const module of listening) {
        if (scope.broken.has(module.id)) continue;
        if (module.manifest?.messageEvents === "addressed" && !event.message.mentionsBot) continue;
        const result = await isolated(scope, module, "message", event.guild, () => call(module, "message", event, ctx, coreFor(scope, module)));
        if (result === STOP) break;
      }
    };
  }

  if (having("agent").length) {
    handlers.agent = async (event, raw) => {
      const scope = await begin(all, raw, event, serverStorage);
      const ctx = scope.ctx;
      const module = all.find(found => found.manifest?.agents?.[event.agent.name] && found.agent);
      if (!module || scope.broken.has(module.id)) return;
      await isolated(scope, module, `agent ${event.agent.name}`, event.guild, () => call(module, "agent", event, ctx, coreFor(scope, module)));
    };
  }

  for (const name of FAN_OUT) {
    const modules = having(name);
    if (!modules.length) continue;
    (handlers as Record<string, unknown>)[name] = async (event: unknown, raw: Ctx) => {
      const scope = await begin(all, raw, event, serverStorage);
      const ctx = scope.ctx;
      for (const module of modules) {
        if (!scope.broken.has(module.id)) await isolated(scope, module, name, guildOf(event), () => call(module, name, event, ctx, coreFor(scope, module)));
      }
    };
  }
  return handlers;
}

/** A due timer: core's own (the queue's drain, raid mode's end, the sweep's rest), or its module's `timer` handler. */
async function runTimer(scope: Scope, module: AnyModule, timer: Timer): Promise<void> {
  if (module.id === "core") {
    if (timer.kind === DRAIN.kind) await drainQueue(scope, (owner, job) => runJob(scope, owner, job));
    else if (timer.kind === RAID_TIMER) await raidTimer(scope, timer);
    else if (timer.kind === SWEEP_REST) {
      const rest = timer.data as { left?: string[]; daily?: boolean } | null;
      await runSweep(scope, rest?.left ?? [], rest?.daily === true);
    }
    return;
  }
  if (!module.timer) {
    console.warn(`[${module.id}] a timer (${timer.kind}:${timer.key}) came due, but the module has no timer handler: dropped`);
    return;
  }
  // What a failed timer needs written (to run again, or its problem) never throws out of the failure itself: the run goes
  // on to the other timers, and a write that can't be made is logged, so that timer is dropped.
  const quietly = async (what: string, write: () => Promise<unknown>) => {
    try { await write(); } catch (error) { console.error(`[${module.id}] timer ${timer.kind}:${timer.key}: ${what} couldn't be saved, so it is dropped: ${errorText(error)}`); }
  };
  const again = (when: number, tries: number) => quietly("running it again", () => setTimer(scope, module.id, { guild: timer.guild, kind: timer.kind, key: timer.key, when, data: timer.data, sooner: true }, tries));
  const ran = await isolated(scope, module, `timer ${timer.kind}:${timer.key}`, timer.guild, () => call(module, "timer", timer, scope.ctx, coreFor(scope, module)), async error => {
    // Its writes were undone (its own retry with them): core runs it again, later each time, then gives up and says so.
    const tries = timer.tries + 1;
    if (tries < TIMER_TRIES) await again(BUSY_RETRY_MS * 2 ** (tries - 1), tries);
    else await quietly("its problem", () => saveProblem(scope, timer.guild, module.id, `timer:${timer.kind}`, { failures: tries, kind: "other", detail: `Its ${timer.kind} timer (${timer.key}) failed ${tries} times and was dropped: ${errorText(error)}` }));
  });
  // Discord or camel said wait (a backlog's fail-fast): its writes were undone, so it all runs again in a moment.
  if (ran === BUSY) await again(BUSY_RETRY_MS, timer.tries);
}

async function runJob(scope: Scope, module: AnyModule, job: Job): Promise<JobOutcome> {
  try {
    // In its own transaction, as guard.ts runs every module's part: a job that throws leaves none of its writes.
    await scope.ctx.sql.transaction(async () => { await call(module, "job", job, scope.ctx, coreFor(scope, module)); });
    return { ok: true };
  } catch (error) {
    forget(scope);
    const busy = isBusy(error);
    console.warn(`[${module.id}] job ${job.kind} ${busy ? "waits (Discord or camel said wait)" : `failed (try ${job.tries + 1})`}: ${errorText(error)}`);
    if (!busy && job.tries + 1 >= JOB_TRIES) await countFailure(scope, module.id, job.guild, `job ${job.kind}`, error).catch(() => 0);
    return { ok: false, error: errorText(error), busy };
  }
}


/** Whether this is the first sweep of the UTC day (and note that it ran). */
async function firstSweepToday(scope: Scope): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10);
  const [row] = await scope.ctx.sql.query<{ value: string }>("select value from core_state where name = 'sweep_day'");
  if (row?.value === day) return false;
  await scope.ctx.sql.exec("insert into core_state (name, value) values ('sweep_day', ?) on conflict (name) do update set value = excluded.value", day);
  return true;
}

/** Each module's sweep in turn while the run has time and calls (scope.ts); the rest go on from a core timer a second later. */
async function runSweep(scope: Scope, ids: readonly string[], daily: boolean): Promise<void> {
  const sweep: Sweep = { at: Date.now(), daily };
  for (const [index, id] of ids.entries()) {
    if (index > 0 && runOver(scope, 6_000)) {
      await setTimer(scope, "core", { guild: scope.guild ?? "", kind: SWEEP_REST, key: "rest", when: 1_000, data: { left: ids.slice(index), daily } });
      return;
    }
    const module = scope.modules.find(found => found.id === id);
    if (!module?.sweep || scope.broken.has(id)) continue;
    await isolated(scope, module, "sweep", null, () => module.sweep!(sweep, scope.ctx, coreFor(scope, module)));
  }
}

/** A command or click for a module whose migration failed (logged): a private answer, and an error for the event. */
async function brokenAnswer(ctx: Ctx, module: AnyModule): Promise<Error> {
  await ctx.reply(privately(SOMETHING_WRONG)).catch(() => undefined);
  return new Error(`[${module.id}] its tables couldn't be updated (a migration failed: see the logs), so it is off`);
}

/** Every module's tools, each run as its own event with its module's core. */
function toolsFor(all: readonly AnyModule[], serverStorage: boolean): Tools {
  const tools: Tools = {};
  for (const module of all) {
    for (const [name, tool] of Object.entries(module.tools ?? {})) {
      if (Object.hasOwn(tools, name)) throw new Error(`Two modules have a tool named "${name}": rename one`);
      tools[name] = {
        description: tool.description,
        input: tool.input,
        ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
        ...(tool.cpuMs !== undefined ? { cpuMs: tool.cpuMs } : {}),
        async run(args, raw, toolCall) {
          const scope = await begin(all, raw, toolCall, serverStorage);
          if (scope.broken.has(module.id)) throw new Error(`[${module.id}] its tables couldn't be updated (a migration failed: see the logs)`);
          return tool.run(args, scope.ctx, toolCall, coreFor(scope, module));
        },
      };
    }
  }
  return tools;
}

// Pages. A module's dashboard handlers (`ui` on the module) made into the bot's `ui` export: what its page (page.tsx
// beside the module's index.ts, the bot's ui/<id>.tsx) reads (`data`) and does (`methods`).
// - Names carry the module's id: moderation's `cases` is the bot's `moderation_cases`.
// - The server and the person come from camel's own record of the call (the handler's `who`), never from what the
//   page sent, and a handler can't declare an argument named like either.
// - Each handler says which Discord permissions it `needs`, checked here before the module's code (`admit`).
//   An action (a method) is always checked against what the person holds in that server as Discord has it at that
//   moment, the bot's owner too: owning or editing the bot is no permission to act. A read (data) goes by camel's own
//   `rights` where they are enough, at no call to Discord: an owner can read the bot's rows anyway, and camel's
//   `manager` is Discord's Manage Server, read in the same request. A read that needs more is asked from Discord.
//   `rights` only ever come from camel's call: nothing a page sends stands in for them.
// - Data starts without touching the database: no migration runs (a data handler may only read). While the module's
//   tables don't exist the page gets the handler's `empty` answer. Once they exist and are behind its code, the read
//   is refused with words instead: a page never says nothing when there is something.
// - A method starts as a tool does: every module's tables brought up to date, then the module's code with its core.
// - Every refusal of the person using the page is made in one place, `refuse`.
// (This is in compose.ts, not a file of its own, for bots with an older lib/core: adding a module writes any core file
// a bot lacks beside the core files it has, and a new file would not typecheck against those.)

const PAGE_NAME = /^[a-z][a-zA-Z0-9_]*$/;
/** camel-bots' own limit on a data or method name. */
const PAGE_NAME_LENGTH = 64;
/** Arguments no page handler takes: the server, and the person using the page, are `who`'s. */
const TRUSTED = /^(guild|server|user|actor|caller|viewer)(_?id)?$/i;
const SNOWFLAKE = /^\d{15,22}$/;
/** Needing one of these is "the server's managers" to camel, which then lets nobody else as far as the bot. */
const MANAGER: readonly CommandPermission[] = ["manageServer", "administrator"];
const PERMISSION_WORDS: Partial<Record<CommandPermission, string>> = {
  administrator: "Administrator", manageServer: "Manage Server", manageRoles: "Manage Roles", manageChannels: "Manage Channels",
  manageMessages: "Manage Messages", manageThreads: "Manage Threads", manageNicknames: "Manage Nicknames", ban: "Ban Members", kick: "Kick Members",
  timeout: "Timeout Members",
};

type PageOp = "data" | "methods";
type PageEntry = ModulePageData<any> | ModulePageMethod<any>;

/** A module's page handler as the bot has it: `<module id>_<name>`, with the id's - as _ (a name has none). */
const pageName = (id: string, name: string) => `${id.replace(/-/g, "_")}_${name}`;

/** Every module's page handlers as the bot's `ui`. */
function uiFor(all: readonly AnyModule[], serverStorage: boolean): Required<Ui> {
  const ui: Required<Ui> = { data: {}, methods: {} };
  const owners: Record<PageOp, Map<string, string>> = { data: new Map(), methods: new Map() };
  for (const module of all) {
    for (const op of ["data", "methods"] as const) {
      for (const [short, entry] of Object.entries<PageEntry>(module.ui?.[op] ?? {})) {
        const at = `[${module.id}] ui.${op}.${short}`;
        if (!PAGE_NAME.test(short)) throw new Error(`${at}: a name is letters, digits and _, starting with a lowercase letter`);
        const name = pageName(module.id, short);
        if (name.length > PAGE_NAME_LENGTH) throw new Error(`${at}: "${name}" is longer than ${PAGE_NAME_LENGTH} characters: shorten the name`);
        const other = owners[op].get(name);
        if (other !== undefined) throw new Error(`${other} and ${module.id} both have a page ${op === "data" ? "data" : "method"} that comes out as "${name}": rename one`);
        owners[op].set(name, module.id);
        checkPageEntry(at, op, entry);
        ui[op][name] = { ...describedPage(entry), run: op === "data" ? dataRun(all, module, entry as ModulePageData<any>, serverStorage) : methodRun(all, module, entry, serverStorage) };
      }
    }
  }
  return ui;
}

/**
 * What is wrong with a page handler as written, thrown as the bot loads: `check` shows it before anything is
 * published. `needs` takes no manifest flag: the gate and `who.can` read only the page call's own caller in its own
 * server, which camel lets any bot do (a module that reads other members' permissions still takes `roles` or
 * `moderation`).
 */
function checkPageEntry(at: string, op: PageOp, entry: PageEntry): void {
  if (typeof entry?.run !== "function") throw new Error(`${at}: needs a run function`);
  if (!Array.isArray(entry.needs) || entry.needs.some(permission => typeof permission !== "string" || !permission)) {
    throw new Error(`${at}: say who may run it. needs: ["manageServer"] (the Discord permissions someone must hold in the server; [] for anyone in it)`);
  }
  if (op === "data" && (entry as ModulePageData<any>).empty === undefined) {
    throw new Error(`${at}: needs \`empty\`, what the page gets before the module's tables are there: { rows: [] }`);
  }
  const taken = trustedName(entry.input);
  if (taken) {
    throw new Error(`${at}: its input takes "${taken}" from the page. The server and the person using the page are \`who\`'s (camel's own record); name someone acted on "member" or "target"`);
  }
}

/** The first argument, at any depth of an input's schema, named like the server or the person using the page. */
function trustedName(schema: unknown): string | null {
  if (typeof schema !== "object" || schema === null) return null;
  const { properties, items } = schema as { properties?: Record<string, unknown>; items?: unknown };
  for (const [name, child] of Object.entries(properties ?? {})) {
    if (TRUSTED.test(name)) return name;
    const inner = trustedName(child);
    if (inner) return inner;
  }
  return trustedName(items);
}

/**
 * What camel-bots is told of a page handler. `access` is only its first door (camel's own idea of a manager, which the
 * bot's owner and editors pass in any server): who may really run it is `needs`, checked in `admit`.
 */
function describedPage(entry: PageEntry): Pick<PageHandler, "access" | "input" | "output"> {
  return {
    access: entry.needs.some(permission => MANAGER.includes(permission)) ? "guildAdmin" : "member",
    ...(entry.input !== undefined ? { input: entry.input } : {}),
    ...(entry.output !== undefined ? { output: entry.output } : {}),
  };
}

function dataRun(all: readonly AnyModule[], module: AnyModule, entry: ModulePageData<any>, serverStorage: boolean): PageHandler["run"] {
  return async (args, raw, pageCall) => {
    const scope = newScope(raw, all, pageCall.guild.id, serverStorage);
    const caller = callerOf(scope, pageCall, "data");
    await admit("data", entry, caller, pageCall);
    const tables = await tablesOf(scope, all, module);
    if (tables === "none") return JSON.parse(JSON.stringify(entry.empty));
    if (tables === "behind") refuse(pageCall, "Getting this ready. Try again in a moment.");
    return entry.run(args, caller.who, scope.ctx, coreFor(scope, module));
  };
}

function methodRun(all: readonly AnyModule[], module: AnyModule, entry: ModulePageMethod<any>, serverStorage: boolean): PageHandler["run"] {
  return async (args, raw, pageCall) => {
    const scope = newScope(raw, all, pageCall.guild.id, serverStorage);
    const caller = callerOf(scope, pageCall, "methods");
    await admit("methods", entry, caller, pageCall);
    await applyMigrations(scope);
    if (serverStorage) await applyMigrations(scope, true);
    if (scope.broken.has(module.id)) throw new Error(`[${module.id}] its tables couldn't be updated (a migration failed: see the logs)`);
    return entry.run(args, caller.who, scope.ctx, coreFor(scope, module));
  };
}

/**
 * A page handler's `who`, from camel's call alone. `can` asks Discord for the person's permissions in the server (one
 * ctx.discord.memberPermissions: the member, the server and its roles), once per call however often it is asked, and
 * keeps nothing for the next call; with no permission named it only asks whether they are a member (fetchMember). In a
 * read, someone camel calls a manager holds Manage Server with no call at all, as `readSettled` trusts it: camel read
 * it in the same request, and a live page's refetches (every viewer's, on every write) would otherwise ask each time.
 * Someone camel calls a member doesn't, also with no call, when Manage Server is all that is asked: camel's member is
 * the same reading of the person in that server (src/api/guild-access.ts, pageRightsFor), with no Manage Server found.
 * That fails closed: a member just made a manager reads as a member until camel reads them again. Owners and editors
 * (camel's "owner": owning the bot isn't Manage Server) and every action still ask Discord.
 * Someone who isn't in the server (an editor of the bot, say) can do nothing. In the preview there is no Discord to
 * ask (its people are stand-ins, and a copied server answers for the builder's own account), so `can` follows who the
 * builder is viewing as: camel sets `preview` itself, only on a preview run, whose actions are recorded and not sent.
 */
function callerOf(scope: Scope, pageCall: PageCall, op: PageOp): { who: PageCaller; permissions(): Promise<readonly CommandPermission[] | null>; timedOut(): Promise<boolean> } {
  const guild = pageCall.guild.id, user = pageCall.user.id;
  const real = SNOWFLAKE.test(guild) && SNOWFLAKE.test(user);
  let held: Promise<readonly CommandPermission[] | null> | undefined;
  const permissions = () => {
    if (held) return held;
    const read: Promise<readonly CommandPermission[] | null> = real ? scope.ctx.discord.memberPermissions(guild, user) : Promise.resolve(null);
    held = read;
    // A failed read isn't kept: the next asks Discord again.
    read.catch(() => { if (held === read) held = undefined; });
    return read;
  };
  const who: PageCaller = Object.freeze({
    guild: Object.freeze({ id: guild, name: pageCall.guild.name }),
    user: Object.freeze({ id: user, name: pageCall.user.name }),
    channel: pageCall.channel,
    preview: pageCall.preview,
    refuse: (words: string) => pageCall.refuse(words),
    async can(...wanted: CommandPermission[]) {
      if (pageCall.preview) return pageCall.rights !== "member" || wanted.length === 0;
      if (!real) return false;
      if (op === "data" && pageCall.rights === "manager" && wanted.every(permission => permission === "manageServer")) return true;
      if (op === "data" && pageCall.rights === "member" && wanted.length > 0 && wanted.every(permission => permission === "manageServer")) return false;
      if (!wanted.length) return (await member(scope, guild, user)) !== null;
      const list = await permissions();
      return list !== null && wanted.every(permission => list.includes(permission));
    },
  });
  // Whether Discord has them timed out now (their member, fetchMember): a failed read is no.
  const timedOut = async () => real && ((await member(scope, guild, user).catch(() => null))?.timedOutUntil ?? 0) > Date.now();
  return { who, permissions, timedOut };
}

/** Say no to the person using the page. Anything else thrown stays a fault. */
function refuse(pageCall: PageCall, words: string): never {
  return pageCall.refuse(words);
}

/**
 * Whether camel's own answer about the person settles a read, with no call to Discord. An owner (or editor) can read
 * the bot's rows anyway. camel's manager is Discord's Manage Server (or Administrator, or owning the server), read in
 * the same request, so it settles a read that needs nothing more. A member's settles one that needs nothing.
 */
function readSettled(rights: PageCall["rights"], needs: readonly CommandPermission[]): boolean {
  if (rights === "owner") return true;
  if (rights === "manager") return needs.every(permission => permission === "manageServer");
  return rights === "member" && needs.length === 0;
}

/**
 * Stop anyone who may not run a page handler, before the module's code. An action is always asked from Discord: the
 * person's own permissions in the server, fresh, whatever camel calls them. So is a read that `readSettled` doesn't
 * settle. Only the call's own `rights` are read here, never the page's arguments. Someone Discord says isn't in the
 * server is told so. Should the host refuse the read for a server reached by a public link ("This server hasn't
 * allowed …"; camel lets a page call read its own caller there), the bot can't check. Any other failed read stays a fault.
 */
async function admit(op: PageOp, entry: PageEntry, caller: ReturnType<typeof callerOf>, pageCall: PageCall): Promise<void> {
  const { who, permissions } = caller;
  if (op === "data" && readSettled(pageCall.rights, entry.needs)) return;
  try {
    if (await who.can(...entry.needs)) return;
  } catch (error) {
    if (errorText(error).startsWith("This server hasn't allowed ")) refuse(pageCall, "The bot can't check your permissions in this server.");
    throw error;
  }
  if (!entry.needs.length) refuse(pageCall, `Only people in ${who.guild.name} can use this.`);
  const held = who.preview ? [] : await permissions();
  if (held === null) refuse(pageCall, `Only people in ${who.guild.name} can use this.`);
  // Discord leaves a timed-out member View Channel and Read Message History at most (the permissions read as those and
  // no more, or none where only a channel's own rules give View Channel): told that, not a permission they hold. Their
  // member is read only then.
  if (op === "methods" && !who.preview && held.every(permission => permission === "view" || permission === "history") && await caller.timedOut()) {
    refuse(pageCall, "You're timed out in this server, so you can't do that until it ends.");
  }
  const needs = op === "methods" ? entry.needs.filter(permission => !held.includes(permission)) : entry.needs;
  const words = needs.map(permission => PERMISSION_WORDS[permission] ?? permission);
  refuse(pageCall, op === "methods" ? `You need ${joinList(words)} in this server to do that.` : `Only people with ${joinList(words)} in ${who.guild.name} can use this.`);
}

/**
 * The tables a module's page data reads (core's and its own), by the migrations recorded as applied: `none` while the
 * module's don't exist (nothing has happened yet), `behind` when they exist and the code has migrations they lack, else
 * `ready`. Read only (one query): a data handler can't run migrations, so the bot's next event or method does.
 */
async function tablesOf(scope: Scope, all: readonly AnyModule[], module: AnyModule): Promise<"none" | "behind" | "ready"> {
  let rows: Array<{ module: string; count: number }>;
  try {
    rows = await scope.ctx.sql.query<{ module: string; count: number }>("select module, count from core_migrations");
  } catch (error) {
    if (/no such table/i.test(errorText(error))) return "none";
    throw error;
  }
  const applied = new Map(rows.map(row => [row.module, Number(row.count)]));
  if (module.migrations?.length && !applied.has(module.id)) return "none";
  return all.filter(found => found.id === "core" || found === module)
    .every(needed => (applied.get(needed.id) ?? 0) >= (needed.migrations?.length ?? 0)) ? "ready" : "behind";
}

