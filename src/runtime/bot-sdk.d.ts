// The types a bot is written against: `import type { Bot, Manifest } from "camel-bots"`. `check` typechecks a bot's
// draft with them (src/runtime/typecheck.ts) and the builder agent reads them. Their shapes are src/types.ts's as a bot
// sees them (tests/bot-sdk.test.ts keeps the two in step); ctx is what src/runtime/prelude.js builds.

declare module "camel-bots" {
  export type Snowflake = string;

  interface EventBase {
    /** The bot's id. */
    bot: string;
    /** The server, or null in a DM. */
    guild: Snowflake | null;
    channel: Snowflake;
    /** Who did it: their id and display name. */
    user: { id: Snowflake; name: string };
    /** When, in epoch ms. */
    at: number;
  }

  /** A message the bot sees: in its channels, one that mentions or names it, a reply to it, or a DM. */
  export interface MessageEvent extends EventBase {
    kind: "message";
    message: { id: Snowflake; content: string; mentionsBot: boolean; replyTo?: Snowflake };
  }

  /** One of the bot's slash commands: `/<bot> <name> option:value`. */
  export interface CommandEvent extends EventBase {
    kind: "command";
    name: string;
    options: Record<string, string | number | boolean>;
    interaction: { id: Snowflake };
  }

  /** A button, select or modal of the bot's own. */
  export interface InteractionEvent extends EventBase {
    kind: "interaction";
    /** The component's customId as the bot set it; for a manifest modal's submit, its command's name. */
    customId: string;
    /** A select's chosen values. */
    values?: string[];
    /** A modal's fields, by field id. */
    fields?: Record<string, string>;
    interaction: { id: Snowflake };
    /** The message the component is on. */
    message?: { id: Snowflake };
  }

  /** One of the bot's schedules firing, or one of its alarms (`ctx.schedule.at`, then `once` is true). */
  export interface ScheduleEvent {
    kind: "schedule";
    bot: string;
    name: string;
    at: number;
    guild: null;
    channel: null;
    user: null;
    /** A one-time alarm: it is gone once this runs (set it again to repeat it). */
    once?: true;
    /** Epoch ms: when it was due, and when it fired (later than due when it was missed, as during an outage). */
    scheduledAt: number;
    firedAt: number;
    /** The JSON passed to `at` or `every`. */
    data?: Json;
  }

  export type BotEvent = MessageEvent | CommandEvent | InteractionEvent | ScheduleEvent;

  export interface Embed {
    title?: string;
    description?: string;
    url?: string;
    color?: number;
    fields?: Array<{ name: string; value: string; inline?: boolean }>;
    footer?: { text: string };
    image?: { url: string };
    thumbnail?: { url: string };
  }
  export interface Button { type: "button"; customId?: string; url?: string; label: string; style?: "primary" | "secondary" | "success" | "danger" | "link"; emoji?: string; disabled?: boolean }
  export interface Select { type: "select"; customId: string; placeholder?: string; options: Array<{ label: string; value: string; description?: string }>; min?: number; max?: number }
  export interface Row { type: "row"; components: Array<Button | Select> }

  /** A message the bot sends: text, or content with embeds and components. */
  export interface OutgoingMessage {
    content?: string;
    embeds?: Embed[];
    components?: Row[];
    /** Only the user sees it: replies to commands and components only. */
    ephemeral?: boolean;
  }
  export type Message = string | OutgoingMessage;

  export type SqlValue = string | number | bigint | null | Uint8Array;
  export type SqlRow = Record<string, SqlValue>;
  export interface Sql {
    /** Run one statement: `?` placeholders, parameters after it. */
    exec(sql: string, ...params: Array<SqlValue | boolean>): Promise<{ changes: number; lastInsertRowid: number | null }>;
    /** Rows of one statement; name their shape: `query<{ name: string; points: number }>(...)`. */
    query<T extends object = SqlRow>(sql: string, ...params: Array<SqlValue | boolean>): Promise<T[]>;
    /** All or nothing: a throw inside rolls back what `fn` wrote. One at a time; no nesting. */
    transaction<T>(fn: (sql: Sql) => Promise<T>): Promise<T>;
  }

  export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
  export interface Kv {
    /** The value, or undefined when there is none. */
    get<T = Json>(key: string): Promise<T | undefined>;
    set(key: string, value: Json): Promise<void>;
    delete(key: string): Promise<void>;
    /** Entries whose key starts with `prefix`, by key, `limit` (1000) at most. */
    list<T = Json>(prefix?: string, limit?: number): Promise<Array<{ key: string; value: T }>>;
  }

  export interface FetchResponse {
    status: number;
    ok: boolean;
    headers: Record<string, string>;
    body: string;
    text(): Promise<string>;
    json<T = unknown>(): Promise<T>;
  }

  export interface AiRequest {
    prompt?: string;
    messages?: Array<{ role: "user" | "assistant"; content: string }>;
    system?: string;
    model?: string;
    /** Ask for a JSON object: it comes back as `json`. */
    json?: boolean;
  }

  export interface Ctx {
    /** Answer the event: a reply to a message, or the response to a command or component. */
    reply(message: Message): Promise<{ id: Snowflake | null }>;
    discord: {
      /** Post in one of the bot's channels (or the event's). */
      send(channel: Snowflake, message: Message): Promise<{ id: Snowflake }>;
      /** Edit one of the bot's messages: on a component's event, `edit(event.message.id, …)` updates its message. */
      edit(messageId: Snowflake, message: Message, channel?: Snowflake): Promise<void>;
      /** React to a message: the event's, by default. */
      react(emoji: string, messageId?: Snowflake, channel?: Snowflake): Promise<void>;
    };
    /** The bot's own SQLite database. */
    sql: Sql;
    /** JSON values by key, in a `kv` table of the same database. */
    kv: Kv;
    /** https only, to the public internet; 10 s and 1 MB at most. */
    fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<FetchResponse>;
    /** A language model's answer, billed to the bot's owner within a daily budget. */
    ai(request: string | AiRequest): Promise<{ text: string; json?: unknown }>;
    /**
     * Schedules and alarms the bot sets itself, each running the `schedule` handler with its name. Schedules and alarms
     * share names: setting a name replaces what had it (but a manifest schedule's), and `cancel` removes either.
     */
    schedule: {
      /** Repeat: a five-field cron string in UTC, or an interval of 60000 ms to 31 days; 25 at most. `data`: JSON, 4 KB at most, as `event.data`. */
      every(name: string, every: string | number, data?: Json): Promise<void>;
      /**
       * Fire once (a reminder, a timeout): at a Date or ISO-8601 time, or after a delay in ms; 1 s to a year ahead, to
       * the second; 200 pending at most. The event has `once: true` and `data`. A handler that fails is not retried.
       */
      at(name: string, when: Date | string | number, data?: Json): Promise<void>;
      /** Stop a schedule or alarm; a name with none is fine. */
      cancel(name: string): Promise<void>;
    };
    /** Into the bot's logs. */
    log(...values: unknown[]): void;
  }

  type Handler<E> = (event: E, ctx: Ctx) => Promise<unknown> | unknown;

  /** A bot's default export: `export default { async message(event, ctx) {} } satisfies Bot`. Every handler is optional. */
  export interface Bot {
    message?: Handler<MessageEvent>;
    command?: Handler<CommandEvent>;
    interaction?: Handler<InteractionEvent>;
    schedule?: Handler<ScheduleEvent>;
  }

  export interface CommandOption {
    name: string;
    description: string;
    type: "string" | "integer" | "number" | "boolean" | "user" | "channel";
    required?: boolean;
    choices?: Array<{ name: string; value: string | number }>;
  }
  export interface Modal {
    title: string;
    fields: Array<{ id: string; label: string; style?: "short" | "paragraph"; required?: boolean; placeholder?: string; min?: number; max?: number }>;
  }
  export interface Command {
    /** 1-32 lowercase letters, digits, - or _. */
    name: string;
    /** 1-100 characters. */
    description: string;
    options?: CommandOption[];
    /** Answer privately: only the user who ran it sees the replies. */
    ephemeral?: boolean;
    /** Open this form instead (no options then); its submit is an interaction with customId the command's name. */
    modal?: Modal;
  }
  /** `export const manifest = { ... } satisfies Manifest`: the bot's slash commands and schedules. */
  export interface Manifest {
    commands?: Command[];
    /** Each runs the schedule handler with its name: a five-field cron string in UTC, or an interval in ms (60000 at least). */
    schedules?: Array<{ name: string; every: string | number }>;
  }
}

/** Into the bot's logs, as ctx.log (warn and error at their levels). */
declare var console: {
  log(...values: unknown[]): void;
  info(...values: unknown[]): void;
  debug(...values: unknown[]): void;
  warn(...values: unknown[]): void;
  error(...values: unknown[]): void;
};
