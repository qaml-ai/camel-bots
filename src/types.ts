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
  interaction: { id: Snowflake; token: string };
}

export interface InteractionEvent extends EventBase {
  kind: "interaction";
  /** The bot's own id, without the namespace the host adds. */
  customId: string;
  values?: string[];
  /** A modal's fields. */
  fields?: Record<string, string>;
  interaction: { id: Snowflake; token: string };
  message?: { id: Snowflake };
}

export interface ScheduleEvent extends Omit<EventBase, "user" | "channel" | "guild"> {
  kind: "schedule";
  name: string;
  guild: null;
  channel: null;
  user: null;
}

export type BotEvent = MessageEvent | CommandEvent | InteractionEvent | ScheduleEvent;
export type HandlerName = "message" | "command" | "interaction" | "schedule";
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
  schedule: { every(name: string, spec: string | number): Promise<void>; cancel(name: string): Promise<void> };
  log(level: "info" | "warn" | "error", message: string): void;
}

/** A bot version's manifest: what the edge registers and the scheduler runs. */
export interface BotManifest {
  commands?: Array<{ name: string; description: string; options?: Array<{ name: string; description: string; type: "string" | "integer" | "number" | "boolean" | "user" | "channel"; required?: boolean; choices?: Array<{ name: string; value: string | number }> }> }>;
}

/** An immutable bot version. */
export interface BotVersion {
  bot: string;
  version: number;
  /** The bot's ES module bundled to one script that sets `__bot` to its exports (`bundleBot`). */
  bundle: string;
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
