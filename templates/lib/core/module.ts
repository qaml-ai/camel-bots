// The shapes every module is written against: Module (what a feature declares and handles), Core (the helpers its
// handlers get as their third argument) and Setting (what /settings shows). compose.ts puts modules together.
import type {
  AgentEvent, AuditEvent, AuthorizedEvent, BoostEvent, ChannelKind, CommandEvent, CommandPermission, Ctx, GuildMember, InteractionEvent, Json, JsonSchema,
  Manifest, MemberEvent, Message, MessageDeletedEvent, MessageEditedEvent, MessageEvent, PresenceEvent, ReactionEvent, RecordingEvent, ScheduleEvent,
  SpeechEvent, ToolCall, TwitchEvent, VoiceEvent, WebhookEvent, FeedEvent, ErlcEvent,
} from "camel-bots";
import type { AnswerOf, ApiOf, Apis, EventName, Events } from "./events.ts";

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
  | { kind: "duration"; label: string; help?: string; /** In ms, as min and max. */ default: number; min?: number; max?: number }
  /** An IANA time zone ("Europe/London"); people type a zone or a city. */
  | { kind: "timezone"; label: string; help?: string; default: string };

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

/** A value checked as /settings checks it (core.checkSetting): clean, ready for setSetting, or why not in `words`. */
export type SettingCheck<T = Json> = { ok: true; value: T } | { ok: false; words: string };

/** Ids checked to be the server's (core.checkIdsIn): all are, or why the first that isn't, in `words`. */
export type IdsCheck = { ok: true } | { ok: false; words: string };
/**
 * What core.checkIdsIn takes: channels of `channelTypes` (any kind without it); roles never @everyone unless
 * `everyone` is true (true itself, not any value), nor a bot's or an integration's own (managed) unless
 * `managed: "allow"`.
 */
export interface IdRules { channelTypes?: readonly ChannelKind[]; everyone?: boolean; managed?: "refuse" | "allow" }

/**
 * One of a module's problems in a server (core.problems), in plain words for a web page. `channel`: the id of the
 * channel it is about, when it is about one, for the page to show with format="channel" (the text says "the channel").
 * `purpose` is the module's key, never words to show as it is.
 */
export interface ModuleProblem { purpose: string; kind: string; text: string; at: number; channel?: string }

/** The General page's settings (core's), as settingsChanged names them to every module. */
export type GeneralKey = "core.timezone" | "core.staffRoles";

/**
 * What a module waits for: its kind and key name it within the module and server (setting it again moves it). `tries`:
 * how many times its handler threw before (core runs it again: 30 s, 1, 2 and 4 minutes later, then shows a problem).
 */
export interface Timer { guild: string; kind: string; key: string; due: number; data: Json | null; tries: number }
/**
 * `when`: a Date, or a delay in ms (as ctx.schedule.at takes: a delay over a year throws, since that is a deadline
 * passed as a number). `guild` "" for a timer of no server. `data`: JSON. `sooner`: it only ever moves earlier (a
 * debounce a stream of changes can't keep pushing back).
 */
export interface TimerInput { guild: string; kind: string; key: string; when: Date | number; data?: unknown; sooner?: boolean }
export interface TimerRef { guild: string; kind: string; key: string }

/** Queued work, done a few at a time within Discord's and camel's rate caps (queue.ts). */
export interface Job { id: number; guild: string; kind: string; data: Json; tries: number }
/** Which cap a job counts against: DMs (10 a minute per bot), moderation and roles (120), deletes (60), sends, the rest. */
export type Lane = "dm" | "moderation" | "delete" | "send" | "other";

/** Where post() sends: `purpose` names what it is for ("level-up"), so failures are counted and shown per purpose. */
export interface PostTarget { guild: string; channel: string | null; purpose: string }
export type PostProblem = "no_channel" | "empty" | "stopped" | "not_added" | "no_permission" | "no_access" | "gone" | "invalid" | "busy" | "other";
export type PostResult = { ok: true; id: string } | { ok: false; problem: PostProblem; text: string };

/** Raid mode in a server (core.raid), seen by every module. `by`: a module's id, or a person's. */
export interface Raid { since: number; until: number; by: string; reason: string }
/** What a start did: started it, moved its end later, or nothing (staff ended one in the last hour: pass `force`). */
export type RaidStart = "started" | "extended" | "held";

/** The hourly sweep (`sweep` handlers): `daily` is true on the first one of each UTC day. */
export interface Sweep { at: number; daily: boolean }

/** The helpers a module's handlers get as their third argument, scoped to that module and this event. */
export interface Core<S extends Settings = Settings> {
  /** The composed bot's storage mode. */
  readonly storage: "server" | "bot";
  /**
   * The server of the event this handler runs in, or null (README "Helpers"): a message's, command's or click's, a page
   * call's, a bus listener's (its emitter's); an alarm's (timers, queue items, the sweep) is that server's own work with
   * storage "server", null with "bot"; core:sweep, a DM, a webhook or a feed is null.
   */
  readonly eventGuild: string | null;
  /** The module's id. */
  readonly id: string;
  /** The module's settings in a server, defaults where nobody changed them (one query per event for every module). */
  settings(guild: string): Promise<SettingValues<S>>;
  /** Change one setting (as /settings would): throws, saying why, when the value doesn't fit it. */
  setSetting<K extends Extract<keyof S, string>>(guild: string, key: K, value: SettingValue<S[K]>): Promise<void>;
  /**
   * One of the module's own settings checked as /settings checks it, for a page's settings method: `{ ok: true, value }`
   * (clean, ready for setSetting) or `{ ok: false, words }` (one sentence for the person: what it takes). An unknown
   * key is a no, never a throw. A string for a number, a time, a text or a time zone is read as /settings' form reads
   * what people type (empty is the default, "10m" is ten minutes). It asks Discord nothing, so it checks the shape
   * only: a channel or a role is any id. A page's settings method saves with checkSettingIn. It takes the server's
   * General "staffRoles" for a module with `staff: true` and "timezone" with `timezone: true` (checked as core's own,
   * for setGeneral), unless the module has its own setting of that name.
   */
  checkSetting<K extends string>(key: K, value: unknown): SettingCheck<K extends keyof S ? SettingValue<S[K]> : Json>;
  /**
   * checkSetting, and for a channel or role setting that each id is this server's (a channel the bot can see, of the
   * setting's channelTypes), as Discord's pickers in /settings only offer. Ids the setting holds already need no read;
   * new ones one listChannels or listRoles, and one it doesn't list (a thread) is read alone (getChannel, getRole),
   * stopping at the first miss. For a page's settings method, once per save (in a method with
   * `needs: ["manageServer"]`), never in a data read. General's "staffRoles" and "timezone" as checkSetting takes them.
   */
  checkSettingIn<K extends string>(guild: string, key: K, value: unknown): Promise<SettingCheck<K extends keyof S ? SettingValue<S[K]> : Json>>;
  /**
   * Ids that aren't a setting's (a module's own table's, such as a position's roles), checked as checkSettingIn checks
   * a setting's: each is this server's, a channel the bot can see (of `channelTypes`, when given), a role never
   * @everyone (unless `everyone: true`) nor a bot's or an integration's own (unless `managed: "allow"`). None is held,
   * so every id is read: one listChannels or listRoles, then each it lacks alone (getChannel, getRole), stopping at the
   * first miss, 25 different ids at most. `{ ok: true }`, or `{ ok: false, words }`: one sentence for the person, saying
   * why. A wait is thrown.
   * For a page's method, once per save, never in a data read. Since core 7.
   */
  checkIdsIn(guild: string, kind: "channel", ids: readonly string[], options?: Pick<IdRules, "channelTypes">): Promise<IdsCheck>;
  checkIdsIn(guild: string, kind: "role", ids: readonly string[], options?: Pick<IdRules, "everyone" | "managed">): Promise<IdsCheck>;
  /** The server's time zone (General page; "UTC" until staff pick one). Set `timezone: true` on the module. */
  timezone(guild: string): Promise<string>;
  /** The server's staff roles (General page). */
  staffRoles(guild: string): Promise<string[]>;
  /**
   * Change a General setting from a module's own setup (moderation's setup step picks staff roles, events' composer a
   * time zone): checked as /settings checks it (it throws, saying why), only one some module uses, and every other
   * module's settingsChanged hears it. Call it only for staff (a command with `requires`, or core.isStaff). Those hooks
   * may have changed Discord (a staff channel's overwrites), so once it returns, a redraw that throws must not fail the
   * event: catch it and tell the person the change is saved.
   */
  setGeneral(guild: string, key: "timezone" | "staffRoles", value: string | string[]): Promise<void>;
  /**
   * Send to a channel a server chose: never throws for Discord's refusals. After 3 in a row to the same channel it stops
   * trying (once every 6 hours) and shows the problem in /settings with a Recheck button. "busy" (Discord or camel said
   * wait, a backlog) is no refusal: nothing is counted, and the module may try again later (a timer).
   */
  post(to: PostTarget, message: Message): Promise<PostResult>;
  /** Show a problem on the module's /settings page (null clears it): a role it can't give, say. */
  problem(guild: string, purpose: string, text: string | null): Promise<void>;
  /**
   * The module's own problems in a server, as /settings shows them (post()'s refusals and core.problem's), newest
   * first, one per purpose. `text` is plain words for a page, with no Discord markup: a channel is "the channel", and
   * `channel` its id (show it with format="channel"). `kind` is post()'s (`not_added`, `no_permission`, `no_access`,
   * `gone`, `invalid`, `other`); core.problem's is `other`. Reads only, with no Discord call.
   */
  problems(guild: string): Promise<ModuleProblem[]>;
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
  /**
   * Tell the other modules (their `on` handlers, in compose order, in this event and its transaction). The listeners'
   * answers, in order (those that answered nothing left out): `await core.emit(...)` alone is fire and forget. A
   * listener that throws is logged and counted; the emitter and the others go on.
   */
  emit<K extends EventName>(name: K, data: Events[K]): Promise<Array<AnswerOf<K>>>;
  /** What another module lets others read (its `api`), or null when it isn't in this bot (or is off). */
  module<K extends keyof Apis>(id: K): Apis[K] | null;
  /** Raid mode, one per server, shared by every module (raid.ts). */
  raid: {
    /** On now, or null. Free after `settings` in the same event (it is read with them). */
    get(guild: string): Promise<Raid | null>;
    /**
     * Turn it on for `ms` (5 minutes to 24 hours; 30 minutes by default) or, on already, keep it on at least that long
     * from now. It ends by itself after that (emitting raid:ended). Within an hour of staff ending one it doesn't start
     * by itself again unless `force` (the signs are twice the line, or a person asked).
     */
    start(guild: string, options: { by: string; reason: string; ms?: number; force?: boolean }): Promise<RaidStart>;
    /** End it (staff, or a module's End button): false when it wasn't on. */
    end(guild: string, by: string): Promise<boolean>;
  };
  /** Milliseconds left of this event before it must stop (room to answer is kept): stop a long loop below 3,000. */
  timeLeft(): number;
  /**
   * Platform calls (ctx.sql, ctx.discord, ctx.ai, ctx.agent…) this event may still make before it must stop: it is
   * allowed 1,000, core keeps 100, and a transaction counts 2. A loop over many rows or members checks it and stops
   * early, below what one more turn of the loop costs, to go on from a timer: past 1,000 the event fails and every
   * write is undone.
   */
  callsLeft(): number;
  /**
   * Whether someone has one of the server's staff roles (General page) or owns the server. Pass their `roles` when you
   * have them (a fetchMember of your own): then it costs no Discord call unless they have none of them.
   */
  isStaff(guild: string, user: string, roles?: readonly string[]): Promise<boolean>;
  /** 0 when `user` may go now (and the cooldown starts), else the ms they still wait. */
  cooldown(guild: string, user: string, name: string, ms: number): Promise<number>;
  /**
   * A member (their roles, when they joined), read once per event however many modules ask: null when they aren't in
   * the server. `fresh`: read again (after giving or taking a role in this event).
   */
  member(guild: string, user: string, options?: { fresh?: boolean }): Promise<GuildMember | null>;
  /**
   * Whether `actor` may `verb` `target` (kick, time out, give a role to): null when they may, else why not, in words
   * for them ("You can only kick members whose highest role is below yours."). Not themselves, never the owner, else
   * by the order of roles. Reads roles: `roles` or `moderation` in the manifest.
   */
  mayActOn(guild: string, actor: string, target: string, verb: string): Promise<string | null>;
  /** Whether the bot's role is above the member's; null if allowed or the read failed. */
  botMayActOn(guild: string, target: string, verb: string): Promise<string | null>;
  /** Whether another module is in this bot and working (whether or not it has an api): to show a setting only beside it. */
  has(id: string): boolean;
  /**
   * One of this module's own commands as people type it after `/`: "mochi end" on the shared app, "end" on its own.
   * With two modules it keeps its group (COMMAND_NAMES): "mochi giveaway end" or "giveaway end".
   * `group` picks between two of one name.
   */
  command(name: string, group?: string): string;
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
 * Who is using a module's page, and where: camel's own record of the call, never anything the page sent (compose.ts).
 * It has no `rights`: owning or editing the bot says nothing about what someone may do in a server. (compose reads
 * camel's `rights` itself, only to settle who may read: see `needs`.)
 */
export interface PageCaller {
  /** The server the page is open for. Keep every read and write to its rows. */
  guild: { id: string; name: string };
  /** The person using the page. */
  user: { id: string; name: string };
  /** The channel an Activity is open in; null on the web. */
  channel: string | null;
  /** The builder's preview: the chat's test server, where Discord actions are recorded and not sent. */
  preview: boolean;
  /**
   * Whether this person holds every one of these Discord permissions in this server right now (none given: whether
   * they are in the server). Discord is asked once per call, the first time permissions are needed, and nothing is
   * kept for the next call. In a read (data), someone camel calls a manager holds Manage Server without asking (camel
   * read it in the same request); anything more is asked. In the preview it follows who the builder is viewing as
   * (the owner and a manager can, a member can't), since the test server isn't on Discord.
   */
  can(...permissions: CommandPermission[]): Promise<boolean>;
  /**
   * Say no in plain words the person reads (at most 200 characters, cleaned on the server). Stops the handler and
   * undoes its database writes. Never pass an error's message.
   */
  refuse(words: string): never;
}

interface ModulePageHandler<S extends Settings> {
  /**
   * The Discord permissions someone must hold in the server to run this, all of them: `["manageServer"]`,
   * `["manageServer", "ban"]`; `[]` is anyone in the server. Checked before `run`. A method's are asked from
   * Discord on every call, for everyone, the bot's owner too. A read's go by what camel already knows of the person
   * where that is enough, with no call to Discord: the bot's owner and editors read everything (they can read the
   * bot's rows anyway), a server manager reads what needs only Manage Server, and anyone reads what needs nothing.
   * Any other read is asked from Discord.
   */
  needs: readonly CommandPermission[];
  /** The arguments the page sends, as camel-bots' PageHandler takes them: an object's schema. None when left out. */
  input?: JsonSchema;
  output?: JsonSchema;
  /** `args` are the page's (untrusted, checked against `input`); `who` is camel's. */
  run(args: any, who: PageCaller, ctx: Ctx, core: Core<S>): Result;
}

/** What a page reads. It can't write: SQL writes, sends and settings changes are refused (do those in a method). */
export interface ModulePageData<S extends Settings = Settings> extends ModulePageHandler<S> {
  /**
   * The answer while the module's tables aren't there yet (a bot that has had no event since the module was added):
   * `run`'s shape with nothing in it, `{ rows: [], total: 0 }`. `run` isn't called. It is never the answer once the
   * tables exist: while they are behind the module's code (no event since an update), the read is refused with
   * "Getting this ready. Try again in a moment." instead, and the bot's next event brings them up.
   */
  empty: Json;
}

/** What a page does: it runs as an event of its own, like a tool. */
export type ModulePageMethod<S extends Settings = Settings> = ModulePageHandler<S>;

/** A module's part of the bot's `ui` export: the bot has each as `<module id>_<name>` (`moderation_cases`). */
export interface ModuleUi<S extends Settings = Settings> {
  data?: Readonly<Record<string, ModulePageData<S>>>;
  methods?: Readonly<Record<string, ModulePageMethod<S>>>;
}

/** A bus listener: the event's data, and what it answers (for the events that ask: events.ts, Answers). */
export type Listener<K extends EventName, S extends Settings = Settings> = (data: Events[K], ctx: Ctx, core: Core<S>) => Result<AnswerOf<K> | void>;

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
  /**
   * Its commands (each with `group`), modals, agents, schedules and flags: merged into the bot's manifest.
   * `messageEvents: "addressed"`: its message handler only gets messages addressed to the bot (compose skips it for
   * the rest, and the whole bot asks camel for only those when every module with a message handler says so).
   */
  manifest?: Manifest;
  /** SQL run once each, in order, never edited after release: add a new one to change a table. */
  migrations?: readonly string[];
  /** Deliberate cross-server state for global events, migrated separately in ctx.shared.sql. */
  sharedMigrations?: readonly string[];
  /** Public delivery settings mirrored for this module's global events. */
  sharedSettings?: boolean;
  settings?: S;
  /** It checks staff with core.isStaff: /settings then shows the server's staff roles (General page). */
  staff?: boolean;
  /** It reads core.timezone: /settings then shows the server's time zone (General page). */
  timezone?: boolean;
  /** Its first agent is the bot's first: the voice persona camel's calls use. One module at most. */
  firstAgent?: boolean;
  /** Extra lines on its /settings page (its role rewards, say). */
  panelText?(guild: string, ctx: Ctx, core: Core<S>): Result<string>;
  /** Its settings /settings leaves out in a server, unused there (tickets' FAQ channel while the help desk is in the bot). */
  hidden?(guild: string, ctx: Ctx, core: Core<S>): Result<ReadonlyArray<Extract<keyof S, string>>>;
  /**
   * After staff changed settings in /settings: the keys of its own that changed, or General's (`core.timezone`,
   * `core.staffRoles`), which every module hears. Not after core.setSetting (the module made that change itself).
   */
  settingsChanged?(guild: string, changed: ReadonlyArray<Extract<keyof S, string> | GeneralKey>, ctx: Ctx, core: Core<S>): Result;
  /** /settings' Recheck on one of its problems (post()'s stop is cleared first): resume what it paused. A text to show. */
  recheck?(guild: string, purpose: string, ctx: Ctx, core: Core<S>): Result<string | void>;
  /** Hourly in each server database and in the shared database: tidy up, catch what timers missed. */
  sweep?(sweep: Sweep, ctx: Ctx, core: Core<S>): Result;
  /** Bus listeners, by event name ("tickets:open"): run in compose order, in the emitter's event (events.ts). */
  on?: { [K in EventName]?: Listener<K, S> };
  /** What other modules may read (`core.module(id)`): made once per event, with this module's own ctx and core. */
  api?(ctx: Ctx, core: Core<S>): unknown;
  /** Runs for every message in the bot's channels, modules in order; return STOP to end the chain. */
  message?(event: MessageEvent, ctx: Ctx, core: Core<S>): Result<void | Stop>;
  /** Its own commands, by group and name. */
  command?(event: CommandEvent, ctx: Ctx, core: Core<S>): Result;
  /** Its buttons, selects and forms: customIds starting `<id>:`, and its commands' forms. */
  interaction?(event: InteractionEvent, ctx: Ctx, core: Core<S>): Result;
  /** Its manifest schedules, and alarms it named `<id>:…`. Prefer timers and `sweep`: they cost no alarm or schedule. */
  schedule?(event: ScheduleEvent, ctx: Ctx, core: Core<S>): Result;
  /** POSTs to its webhooks, named `<id>` or `<id>-…` (manifest `webhooks`, or ctx.webhooks.create). Check signatures first. */
  webhook?(event: WebhookEvent, ctx: Ctx, core: Core<S>): Result;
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
  /** A recording that ended by itself (`recordVoice: true`): every module that has one hears each. */
  recording?(event: RecordingEvent, ctx: Ctx, core: Core<S>): Result;
  /** Members' statuses (`presence: true`, own apps only). */
  presence?(event: PresenceEvent, ctx: Ctx, core: Core<S>): Result;
  /** A Twitch channel the bot hears going live or offline (`twitch` in its manifest, or channels its code follows): not a server's, so look up which servers want it. */
  twitch?(event: TwitchEvent, ctx: Ctx, core: Core<S>): Result;
  /** A new item in a feed the bot watches (manifest `feeds`, or ctx.feeds.watch): every module that has one hears each, and keeps to its own URLs. */
  feed?(event: FeedEvent, ctx: Ctx, core: Core<S>): Result;
  /** New entries in the ER:LC private server's logs (manifest `erlc`): every module that has one hears each. */
  erlc?(event: ErlcEvent, ctx: Ctx, core: Core<S>): Result;
  tools?: Readonly<Record<string, ModuleTool<S>>>;
  /**
   * What its dashboard page (page.tsx beside index.ts, the bot's ui/<id>.tsx) reads and does. Names are add-only:
   * a released one keeps its name and shapes, since bots keep pages that call it (templates/README.md).
   */
  ui?: ModuleUi<S>;
}

/** Any module, whatever its settings: what compose takes. */
export type AnyModule = Module<any>;

/**
 * A module, typed by its settings: `export default defineModule({ id: "leveling", ... })`. Its `api` must be what
 * events.ts's Apis says for its id.
 */
export function defineModule<const S extends Settings = {}, const I extends string = string>(
  module: Module<S> & { id: I; api?(ctx: Ctx, core: Core<S>): ApiOf<I> },
): Module<S> {
  return module;
}
