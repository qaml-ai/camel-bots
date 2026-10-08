/**
 * The shared contract between the three parts of camel-bots (see PLAN.md): the Discord edge makes `BotEvent`s, the
 * runtime runs a bot's handler for one in a v8-exec process, and every `ctx.*` call the bot makes is answered by a
 * `BotHost`, which the storage and Discord parts implement pieces of.
 */

export type Snowflake = string;

/** What every event carries. */
export interface EventBase {
  bot: string;
  guild: Snowflake | null;
  channel: Snowflake;
  user: { id: Snowflake; name: string };
  /** Epoch ms. */
  at: number;
}

export interface MessageEvent extends EventBase {
  kind: "message";
  message: { id: Snowflake; content: string; mentionsBot: boolean; replyTo?: Snowflake };
}

export interface CommandEvent extends EventBase {
  kind: "command";
  name: string;
  options: Record<string, string | number | boolean>;
  /** The interaction this answers (the edge acknowledges it; `ctx.reply` completes it). */
  /** `ephemeral`: the edge deferred privately (the command is `ephemeral` in the manifest), so replies are private. */
  interaction: { id: Snowflake; token: string; ephemeral?: boolean };
}

export interface InteractionEvent extends EventBase {
  kind: "interaction";
  /** The bot's own id, without the namespace the host adds; for a manifest modal's submit, its command's name. */
  customId: string;
  values?: string[];
  /** A modal's fields. */
  fields?: Record<string, string>;
  interaction: { id: Snowflake; token: string; ephemeral?: boolean };
  message?: { id: Snowflake };
}

export interface ScheduleEvent extends Omit<EventBase, "user" | "channel" | "guild"> {
  kind: "schedule";
  name: string;
  guild: null;
  channel: null;
  user: null;
  /** A one-time alarm (`ctx.schedule.at`), deleted as it runs. */
  once?: true;
  /** Epoch ms: the time it was due, and when it was claimed to run (later when it was missed, as while no node ran). */
  scheduledAt: number;
  firedAt: number;
  /** The JSON it was set with. */
  data?: Json;
  /** An alarm's claim, which the owner must still find on it to run it (Schedules.take); bots never see it. */
  claim?: string;
}

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type BotEvent = MessageEvent | CommandEvent | InteractionEvent | ScheduleEvent;

/**
 * An event as a bot's handler gets it: without the interaction's token, or an alarm's claim. Bots never hold the token
 * (it would let them answer Discord around the host); `ctx.reply` completes the interaction through the host.
 */
export type BotVisibleEvent = WithoutToken<BotEvent>;
type WithoutToken<E> = E extends { interaction: { token: string } } ? Omit<E, "interaction"> & { interaction: { id: Snowflake } } : E extends ScheduleEvent ? Omit<E, "claim"> : E;
/** The handlers the runtime calls, in this order (what `check` reports). */
export const HANDLERS = ["message", "command", "interaction", "schedule"] as const;
export type HandlerName = (typeof HANDLERS)[number];
export const HANDLER_OF: Record<BotEvent["kind"], HandlerName> = { message: "message", command: "command", interaction: "interaction", schedule: "schedule" };

/** A Discord message a bot sends (validated by the host: sizes, embed and component shapes, namespaced custom ids). */
export interface OutgoingMessage {
  content?: string;
  embeds?: Array<{ title?: string; description?: string; url?: string; color?: number; fields?: Array<{ name: string; value: string; inline?: boolean }>; footer?: { text: string }; image?: { url: string }; thumbnail?: { url: string } }>;
  components?: Array<{ type: "row"; components: Array<{ type: "button"; customId?: string; url?: string; label: string; style?: "primary" | "secondary" | "success" | "danger" | "link"; emoji?: string; disabled?: boolean } | { type: "select"; customId: string; placeholder?: string; options: Array<{ label: string; value: string; description?: string }>; min?: number; max?: number }> }>;
  /** Only for interaction replies. */
  ephemeral?: boolean;
}

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

/**
 * Everything a running handler can reach, one event at a time. The runtime turns each `ctx.*` call in the sandbox into
 * a call here (the methods take plain JSON-able arguments). Implementations must enforce their own limits and never
 * trust arguments.
 */
export interface BotHost {
  discord: {
    reply(event: BotEvent, message: OutgoingMessage | string): Promise<{ id: Snowflake | null }>;
    send(channel: Snowflake, message: OutgoingMessage | string): Promise<{ id: Snowflake }>;
    edit(channel: Snowflake, messageId: Snowflake, message: OutgoingMessage | string): Promise<void>;
    react(channel: Snowflake, messageId: Snowflake, emoji: string): Promise<void>;
  };
  /**
   * Statements arrive serialized per event: the runtime sends the next only once the last has settled, in the order the
   * bot made them, even when it starts several at once (`Promise.all`, in a transaction or not).
   */
  sql: {
    exec(sql: string, params: SqlValue[]): Promise<{ changes: number; lastInsertRowid: number | null }>;
    query(sql: string, params: SqlValue[]): Promise<SqlRow[]>;
    /** Opens a transaction for the rest of the handler's statements until `commit`/`rollback` (one at a time). */
    begin(): Promise<void>;
    commit(): Promise<void>;
    rollback(): Promise<void>;
  };
  fetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
  ai(request: { prompt?: string; messages?: Array<{ role: "user" | "assistant"; content: string }>; system?: string; model?: string; json?: boolean }): Promise<{ text: string; json?: unknown }>;
  /** `at`'s `when` is a delay in ms or an ISO-8601 time; `data` is JSON. */
  schedule: { every(name: string, spec: string | number, data?: Json): Promise<void>; at(name: string, when: string | number, data?: Json): Promise<void>; cancel(name: string): Promise<void> };
  log(level: "info" | "warn" | "error", message: string): void;
}

/**
 * Why a storage call failed, on the error's `code`; the runtime maps it to `EventOutcome.reason`. Errors without one of
 * these codes are the bot's own SQL errors, as SQLite reports them (a syntax error, a constraint).
 * - "quota": a size or count limit (the database's size, a query's rows or bytes, an event's changes);
 * - "timeout": a statement ran past its deadline;
 * - "refused": SQL a bot may not run (docs/bot-authoring.md);
 * - "lost_claim": this node no longer owns the bot, so the event's writes were not kept.
 */
export type StorageErrorCode = "quota" | "timeout" | "refused" | "lost_claim";

/**
 * One bot's storage on the node that owns it. The runtime runs each handler as one event: `beginEvent`, the handler's
 * `ctx.sql` calls through `sql`, then `commitEvent`, or `abortEvent` when the handler failed. Events take turns.
 *
 * `commitEvent` resolves once the event's writes are durable; when it rejects they were not kept, or, if Postgres could
 * not say, may have been (the event is not retried: at most once). Discord actions, `fetch` and `ai` are not part of
 * the event: they take effect when made, so a handler whose commit fails may already have replied.
 */
export interface BotStorage {
  sql: BotHost["sql"];
  beginEvent(): Promise<void>;
  /** The record's position in the bot's log, or null when the event wrote nothing. */
  commitEvent(): Promise<{ seq: number | null }>;
  abortEvent(): void;
}

/** A bot version's manifest: what the edge registers and the scheduler runs. */
export interface BotManifest {
  commands?: Array<{
    name: string;
    description: string;
    options?: Array<{ name: string; description: string; type: "string" | "integer" | "number" | "boolean" | "user" | "channel"; required?: boolean; choices?: Array<{ name: string; value: string | number }> }>;
    /** Answer privately: only the user who ran the command sees the replies. */
    ephemeral?: boolean;
    /**
     * Open this form instead of running the bot (a command with a modal has no options). Its submit is an
     * `InteractionEvent` with `customId` the command's name and `fields` by field id.
     */
    modal?: BotModal;
  }>;
  /** Declarative schedules, each running the `schedule` handler with its name: a cron string or an interval in ms. `ctx.schedule` sets dynamic ones. */
  schedules?: Array<{ name: string; every: string | number }>;
}

export interface BotModal {
  title: string;
  fields: Array<{ id: string; label: string; style?: "short" | "paragraph"; required?: boolean; placeholder?: string; min?: number; max?: number }>;
}

/** An immutable bot version. */
export interface BotVersion {
  bot: string;
  version: number;
  /**
   * The bot's ES module bundled and compiled once to a script that sets `__bot` to its exports (`bundleBot`), as each
   * event loads it. Its sources, when recorded, are stored apart (bot_version_files).
   */
  script: string;
  manifest: BotManifest;
  createdAt: number;
}

/** What running one event produced. */
export interface EventOutcome {
  ok: boolean;
  error?: string;
  /** "cpu" | "wall" | "memory" | "host" | "code": what ended it, when it failed. */
  reason?: string;
  cpuMs?: number;
  wallMs: number;
  logs: Array<{ level: "info" | "warn" | "error"; message: string; at: number }>;
}
