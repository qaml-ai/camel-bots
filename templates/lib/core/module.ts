// The shapes every module is written against: Module (what a feature declares and handles), Core (the helpers its
// handlers get as their third argument) and Setting (what /settings shows). compose.ts puts modules together.
import type {
  AgentEvent, AuditEvent, AuthorizedEvent, BoostEvent, ChannelKind, CommandEvent, Ctx, InteractionEvent, Json, Manifest,
  MemberEvent, Message, MessageDeletedEvent, MessageEditedEvent, MessageEvent, ReactionEvent, ScheduleEvent, SpeechEvent,
  ToolCall, VoiceEvent,
} from "camel-bots";

/** A message handler returns STOP to end the chain: later modules don't see the message (moderation deleted it). */
export const STOP = "stop";
export type Stop = typeof STOP;

/** One setting a server's staff change in /settings. `help` is one short line under its label. */
export type Setting =
  | { kind: "channel"; label: string; help?: string; /** What an empty value means ("Same channel as the message"). */ empty?: string; channelTypes?: readonly ChannelKind[] }
  | { kind: "channels"; label: string; help?: string; channelTypes?: readonly ChannelKind[]; max?: number }
  | { kind: "role"; label: string; help?: string; empty?: string }
  | { kind: "roles"; label: string; help?: string; max?: number }
  | { kind: "toggle"; label: string; help?: string; default: boolean }
  | { kind: "number"; label: string; help?: string; default: number; min: number; max: number; /** Whole numbers only. */ integer?: boolean }
  | { kind: "text"; label: string; help?: string; default: string; /** Characters, 1,000 at most. */ max?: number }
  | { kind: "choice"; label: string; help?: string; default: string; /** value → what it means, shown in the picker. */ choices: Readonly<Record<string, string>> }
  | { kind: "duration"; label: string; help?: string; /** In ms, as min and max. */ default: number; min?: number; max?: number };

export type Settings = Readonly<Record<string, Setting>>;

/** A setting's value as a module reads it: channel and role ids are strings, null when none is set. */
export type SettingValue<T extends Setting> =
  T extends { kind: "channel" | "role" } ? string | null
  : T extends { kind: "channels" | "roles" } ? string[]
  : T extends { kind: "toggle" } ? boolean
  : T extends { kind: "number" | "duration" } ? number
  : T extends { kind: "choice"; choices: infer C } ? Extract<keyof C, string>
  : string;

export type SettingValues<S extends Settings> = { -readonly [K in keyof S]: SettingValue<S[K]> };

/** What a module waits for: its kind and key name it within the module and server (setting it again moves it). */
export interface Timer { guild: string; kind: string; key: string; due: number; data: Json | null }
/** `when`: a Date, or a delay in ms (as ctx.schedule.at takes). `guild` "" for a timer of no server. `data`: JSON. */
export interface TimerInput { guild: string; kind: string; key: string; when: Date | number; data?: unknown }
export interface TimerRef { guild: string; kind: string; key: string }

/** Queued work, done a few at a time within Discord's and camel's rate caps (queue.ts). */
export interface Job { id: number; guild: string; kind: string; data: Json; tries: number }
/** Which cap a job counts against: DMs (10 a minute per bot), moderation and roles (30), deletes (60), sends, the rest. */
export type Lane = "dm" | "moderation" | "delete" | "send" | "other";

/** Where post() sends: `purpose` names what it is for ("level-up"), so failures are counted and shown per purpose. */
export interface PostTarget { guild: string; channel: string | null; purpose: string }
export type PostProblem = "no_channel" | "empty" | "stopped" | "not_added" | "no_permission" | "no_access" | "gone" | "invalid" | "busy" | "other";
export type PostResult = { ok: true; id: string } | { ok: false; problem: PostProblem; text: string };

/** The helpers a module's handlers get as their third argument, scoped to that module and this event. */
export interface Core<S extends Settings = Settings> {
  /** The module's id. */
  readonly module: string;
  /** The module's settings in a server, defaults where nobody changed them (one query per event for every module). */
  settings(guild: string): Promise<SettingValues<S>>;
  /** Change one setting (as /settings would): throws, saying why, when the value doesn't fit it. */
  setSetting<K extends Extract<keyof S, string>>(guild: string, key: K, value: SettingValue<S[K]>): Promise<void>;
  /**
   * Send to a channel a server chose: never throws for Discord's refusals. After 3 in a row to the same channel it stops
   * trying (once every 6 hours) and shows the problem in /settings with a Recheck button.
   */
  post(to: PostTarget, message: Message): Promise<PostResult>;
  /** Show a problem on the module's /settings page (null clears it): a role it can't give, say. */
  problem(guild: string, purpose: string, text: string | null): Promise<void>;
  timers: {
    /** Run the module's `timer` handler at `when`: as many as it likes, across servers. */
    set(timer: TimerInput): Promise<void>;
    cancel(timer: TimerRef): Promise<void>;
  };
  queue: {
    /** Queue work for the module's `job` handler, one job per item (JSON), run within `lane`'s cap. How many were queued. */
    add(guild: string, kind: string, items: readonly unknown[], lane?: Lane): Promise<number>;
    /** How many of its jobs wait in a server (of `kind`, or all). */
    pending(guild: string, kind?: string): Promise<number>;
  };
  /** Milliseconds left of this event before it must stop (room to answer is kept): stop a long loop below 3,000. */
  timeLeft(): number;
  /** Whether someone has one of the server's staff roles (/settings, General) or owns the server. Needs `roles` or `moderation`. */
  isStaff(guild: string, user: string): Promise<boolean>;
  /** 0 when `user` may go now (and the cooldown starts), else the ms they still wait. */
  cooldown(guild: string, user: string, name: string, ms: number): Promise<number>;
  /** Into the bot's logs, starting with the module's id. */
  log(...values: unknown[]): void;
}

type Result<R = unknown> = Promise<R> | R;

/** A tool for the bot's agents, as camel-bots' Tool, with `core` as run's fourth argument. */
export interface ModuleTool<S extends Settings = Settings> {
  description: string;
  input: { type: "object"; [key: string]: unknown };
  timeoutMs?: number;
  cpuMs?: number;
  run(args: any, ctx: Ctx, call: ToolCall, core: Core<S>): Result;
}

/**
 * One feature of a bot. Everything it keeps is under its id: customIds start `<id>:`, tables `<id>_`, its commands sit
 * in their own `group`. Handlers are all optional: compose gives the bot only those some module has.
 */
export interface Module<S extends Settings = Settings> {
  /** 1-16 lowercase letters, digits and -: "leveling". */
  id: string;
  /** Its name in /settings and /help: "Leveling". */
  title: string;
  /** One line: what it does. */
  description?: string;
  /** Its commands (each with `group`), modals, agents, schedules and flags: merged into the bot's manifest. */
  manifest?: Manifest;
  /** SQL run once each, in order, never edited after release: add a new one to change a table. */
  migrations?: readonly string[];
  settings?: S;
  /** It checks staff with core.isStaff: /settings then shows the server's staff roles. */
  staff?: boolean;
  /** Extra lines on its /settings page (its role rewards, say). */
  panelText?(guild: string, ctx: Ctx, core: Core<S>): Result<string>;
  /** Runs for every message in the bot's channels, modules in order; return STOP to end the chain. */
  message?(event: MessageEvent, ctx: Ctx, core: Core<S>): Result<void | Stop>;
  /** Its own commands, by name. */
  command?(event: CommandEvent, ctx: Ctx, core: Core<S>): Result;
  /** Its buttons, selects and forms: customIds starting `<id>:`, and its commands' forms. */
  interaction?(event: InteractionEvent, ctx: Ctx, core: Core<S>): Result;
  /** Its manifest schedules, and alarms it named `<id>:…`. Prefer timers: they cost no alarm. */
  schedule?(event: ScheduleEvent, ctx: Ctx, core: Core<S>): Result;
  /** Its timers coming due (core.timers.set). */
  timer?(timer: Timer, ctx: Ctx, core: Core<S>): Result;
  /** Its queued jobs (core.queue.add): throw to try again later (3 tries). */
  job?(job: Job, ctx: Ctx, core: Core<S>): Result;
  /** Its agents' turns ending (agents in its manifest). */
  agent?(event: AgentEvent, ctx: Ctx, core: Core<S>): Result;
  reaction?(event: ReactionEvent, ctx: Ctx, core: Core<S>): Result;
  member?(event: MemberEvent, ctx: Ctx, core: Core<S>): Result;
  messageEdited?(event: MessageEditedEvent, ctx: Ctx, core: Core<S>): Result;
  messageDeleted?(event: MessageDeletedEvent, ctx: Ctx, core: Core<S>): Result;
  voice?(event: VoiceEvent, ctx: Ctx, core: Core<S>): Result;
  boost?(event: BoostEvent, ctx: Ctx, core: Core<S>): Result;
  audit?(event: AuditEvent, ctx: Ctx, core: Core<S>): Result;
  speech?(event: SpeechEvent, ctx: Ctx, core: Core<S>): Result;
  authorized?(event: AuthorizedEvent, ctx: Ctx, core: Core<S>): Result;
  tools?: Readonly<Record<string, ModuleTool<S>>>;
}

/** Any module, whatever its settings: what compose takes. */
export type AnyModule = Module<any>;

/** A module, typed by its settings: `export default defineModule({ id: "leveling", ... })`. */
export function defineModule<const S extends Settings = {}>(module: Module<S>): Module<S> {
  return module;
}
