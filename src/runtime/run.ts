import { readFileSync } from "node:fs";
import { HANDLER_OF, HANDLERS, type BotEvent, type BotHost, type BotVisibleEvent, type AudioInput, type BotVersion, type EventOutcome, type HandlerName, type Json, type OutgoingMessage, type SqlRow, type SqlValue } from "../types.ts";
import { errorText } from "./rpc.ts";
import { executeCode, type CodeExecutor, type CodeResult, type ToolBridge } from "./codemode.ts";

/** The sandbox's side of an event (prelude.js): a function expression, called with the event, script, handler and limits. */
export const PRELUDE = readFileSync(new URL("./prelude.js", import.meta.url), "utf8");

/** One event's limits: CPU and wall time, and how many log lines and characters it keeps. The heap is v8-exec's, 128 MB. */
export interface EventLimits { cpuMs: number; wallMs: number; logs: number; logCharacters: number }

export const EVENT_LIMITS = Object.freeze({
  defaults: { cpuMs: 2_000, wallMs: 30_000, logs: 100, logCharacters: 32_000 } satisfies EventLimits,
  max: { cpuMs: 10_000, wallMs: 120_000, logs: 500, logCharacters: 64_000 } satisfies EventLimits,
  /** One log line's characters, before it is cut. */
  logLength: 4_000,
});

/** What the output holds besides logs: the cut notice and the prelude's result, whose error is at most 6,000 characters. */
const RESULT_CHARACTERS = 16_000;
/** v8-exec's most output for one execution. */
const MAX_OUTPUT_CHARACTERS = 128_000;
/** A tool's result, as JSON: the most a tool event may return to its agent's model. */
export const TOOL_RESULT_CHARACTERS = 64_000;

function eventLimits(limits: Partial<EventLimits> = {}): EventLimits {
  const resolved = { ...EVENT_LIMITS.defaults, ...limits };
  for (const name of Object.keys(EVENT_LIMITS.defaults) as (keyof EventLimits)[]) {
    const value = resolved[name];
    if (!Number.isInteger(value) || value < 1 || value > EVENT_LIMITS.max[name]) throw new RangeError(`limits.${name} must be 1..${EVENT_LIMITS.max[name]}`);
  }
  return resolved;
}

/** The bot's view of an event: without the interaction's token, which would let it answer Discord around the host, an alarm's claim, or an agent event's delivery id. */
function visible(event: BotEvent): BotVisibleEvent {
  if ("interaction" in event) return { ...event, interaction: { id: event.interaction.id } };
  if (event.kind === "schedule") { const { claim: _, ...rest } = event; return rest; }
  if (event.kind === "agent") { const { delivery: _, ...rest } = event; return rest; }
  return event;
}

/**
 * JSON as a literal in the code v8-exec runs, with "<" escaped: v8-exec strips TypeScript from code that has one,
 * which must never touch the bot's script or its event.
 */
const literal = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

type Log = EventOutcome["logs"][number];
type Prelude = { ok: true; handled?: boolean; manifest?: unknown; handlers?: unknown; others?: unknown; tools?: unknown; result?: unknown } | { ok: false; error: { message: string; stack: string } };

/**
 * Load a bot's script in a fresh v8-exec process and call one handler (or, with `handler` null, describe it: its
 * manifest, which of HANDLERS it has, and its default export's other functions).
 */
export async function execute(options: {
  script: string; event: unknown; handler: HandlerName | null; limits: EventLimits;
  bridge: ToolBridge; onLog?: (log: Log) => void; pool?: CodeExecutor;
}): Promise<{ result: Prelude; cpuMs?: number }> {
  const { limits } = options;
  const code = `return (\n${PRELUDE}\n)(${[options.event ?? null, options.script, options.handler, { ...limits, logLength: EVENT_LIMITS.logLength }, HANDLERS].map(literal).join(", ")});`;
  // A tool's result rides in the prelude's, so its event has room for one (and a description, its tools').
  const room = RESULT_CHARACTERS + (options.handler === "tool" || options.handler === null ? TOOL_RESULT_CHARACTERS : 0);
  let logs = 0;
  const run: CodeResult = await executeCode({
    code, bridge: options.bridge, timeoutMs: limits.wallMs, cpuMs: limits.cpuMs, maxOutputCharacters: Math.min(MAX_OUTPUT_CHARACTERS, limits.logCharacters + room),
    ...(options.pool ? { pool: options.pool } : {}),
    onEvent: ({ text }) => {
      let value: any;
      try { value = JSON.parse(text); } catch {}
      // The prelude's result is output too; anything else not shaped as its log lines is the bot writing to `text`.
      if (typeof value?.ok === "boolean") return;
      // Its cut notice is one past the count.
      if (++logs > limits.logs + 1) return;
      const log: Log = typeof value?.level === "string" && ["info", "warn", "error"].includes(value.level) && typeof value.message === "string"
        ? { level: value.level, message: value.message.slice(0, EVENT_LIMITS.logLength + 1), at: Date.now() }
        : { level: "info", message: text.slice(0, EVENT_LIMITS.logLength + 1), at: Date.now() };
      options.onLog?.(log);
    },
  });
  const returned = run.returned?.index !== undefined ? run.output[run.returned.index] : undefined;
  let result: Prelude | undefined;
  try { result = returned === undefined ? undefined : JSON.parse(returned); } catch {}
  if (typeof result?.ok !== "boolean") throw new Error("The sandbox returned no result");
  return { result, ...(run.cpuMs !== undefined ? { cpuMs: run.cpuMs } : {}) };
}

/**
 * Run one bot handler for one event, in a fresh v8-exec process. Every `ctx.*` call crosses the bridge to `host`; what
 * the host throws, the bot gets as an error it can catch. Bot errors and limits come back in the outcome; nothing here
 * throws but invalid `limits`.
 */
export async function runEvent(options: { version: BotVersion; event: BotEvent; host: BotHost; limits?: Partial<EventLimits>; pool?: CodeExecutor }): Promise<EventOutcome> {
  const { event, host } = options;
  const limits = eventLimits(options.limits);
  const started = performance.now();
  const logs: Log[] = [];
  const transaction = { open: false };
  const outcome = (fields: Omit<EventOutcome, "wallMs" | "logs">): EventOutcome => ({ ...fields, wallMs: Math.round(performance.now() - started), logs });
  try {
    const { result, cpuMs } = await execute({
      script: options.version.script, event: visible(event), handler: HANDLER_OF[event.kind], limits, bridge: bridge(host, event, transaction),
      ...(options.pool ? { pool: options.pool } : {}),
      onLog: log => {
        logs.push(log);
        try { host.log(log.level, log.message); } catch {}
      },
    });
    const cpu = cpuMs !== undefined ? { cpuMs } : {};
    if (result.ok && event.kind === "tool") {
      const json = JSON.stringify(result.result ?? null);
      if (json.length > TOOL_RESULT_CHARACTERS) return outcome({ ok: false, reason: "code", error: `The tool's result is ${json.length} characters of JSON; at most ${TOOL_RESULT_CHARACTERS}`, ...cpu });
      return outcome({ ok: true, result: result.result ?? null, ...cpu });
    }
    if (result.ok) return outcome({ ok: true, ...cpu });
    return outcome({ ok: false, reason: "code", error: [result.error.message, result.error.stack].filter(Boolean).join("\n"), ...cpu });
  } catch (error) {
    const message = errorText(error);
    if (/CPU limit exceeded|SIGXCPU/.test(message)) return outcome({ ok: false, reason: "cpu", error: `CPU limit exceeded: the handler used over ${limits.cpuMs} ms of CPU`, cpuMs: limits.cpuMs });
    if (/memory limit exceeded/i.test(message)) return outcome({ ok: false, reason: "memory", error: "Memory limit exceeded: the handler used over 128 MB of heap" });
    if (/timed out/.test(message)) return outcome({ ok: false, reason: "wall", error: `Time limit exceeded: the event took over ${limits.wallMs} ms${message.match(/ while .* still running/)?.[0] ?? ""}` });
    return outcome({ ok: false, reason: "host", error: message.slice(0, 2000) });
  } finally {
    // A handler stopped mid-transaction (a limit, or a forgotten commit) leaves nothing half done.
    if (transaction.open) await host.sql.rollback().catch(() => {});
  }
}

/** The names of the tools the prelude calls; `bridge` answers each from the host. */
export const TOOL_NAMES = ["reply", "discord_send", "discord_edit", "discord_react", "sql_exec", "sql_query", "sql_begin", "sql_commit", "sql_rollback", "fetch", "ai", "schedule_every", "schedule_at", "schedule_cancel", "agent_send", "agent_stop", "agent_reset", "transcribe"] as const;

const string = (value: unknown, name: string) => {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
  return value;
};
const optional = <T>(value: unknown, name: string, check: (value: unknown, name: string) => T) => value === undefined || value === null ? undefined : check(value, name);
const record = (value: unknown, name: string) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${name} must be an object`);
  return value as Record<string, unknown>;
};
const agentName = (value: unknown) => optional(value, "name", string) ?? null;
const message = (value: unknown) => typeof value === "string" ? value : record(value, "message") as OutgoingMessage;
const sqlValue = (value: unknown): SqlValue => {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  const tagged = record(value, "SQL parameter");
  if (typeof tagged.$bigint === "string" && /^-?\d{1,20}$/.test(tagged.$bigint)) return BigInt(tagged.$bigint);
  if (typeof tagged.$bytes === "string") return new Uint8Array(Buffer.from(tagged.$bytes, "base64"));
  throw new TypeError("SQL parameters are strings, numbers, booleans, bigints, Uint8Arrays or null");
};
const sqlParams = (value: unknown) => {
  if (!Array.isArray(value)) throw new TypeError("params must be an array");
  return value.map(sqlValue);
};
/** camelRun's limits on one audio file, and on the audio of one ctx.ai call or agent turn. */
export const AUDIO_LIMITS = Object.freeze({ bytes: 25_000_000, seconds: 30 * 60, files: 5 });
const AUDIO_HOSTS = ["cdn.discordapp.com", "media.discordapp.net"];
/** An attachment of a message event, as audio to transcribe: its URL on Discord's CDN, and what it says of itself. */
const audioInput = (value: unknown, name: string): AudioInput => {
  const given = record(value, name);
  const url = string(given.url, `${name}.url`);
  let host;
  try { const parsed = new URL(url); host = parsed.protocol === "https:" ? parsed.hostname : null; } catch { host = null; }
  if (!host || !AUDIO_HOSTS.includes(host)) throw new TypeError(`${name} must be an attachment of a Discord message (its url on cdn.discordapp.com)`);
  const contentType = optional(given.contentType, `${name}.contentType`, string);
  if (contentType && !/^(audio|video)\//.test(contentType)) throw new TypeError(`${name} is ${contentType}, not audio`);
  if (typeof given.size === "number" && given.size > AUDIO_LIMITS.bytes) throw new TypeError(`${name} is over 25 MB, the most transcription takes`);
  const voice = given.voice && typeof given.voice === "object" ? (given.voice as Record<string, unknown>).seconds : undefined;
  const seconds = typeof voice === "number" ? voice : typeof given.seconds === "number" ? given.seconds : undefined;
  if (seconds !== undefined && seconds > AUDIO_LIMITS.seconds) throw new TypeError(`${name} is over 30 minutes, the most transcription takes`);
  const file = optional(given.name, `${name}.name`, string);
  return { url, ...(file ? { name: file } : {}), ...(contentType ? { contentType } : {}), ...(seconds !== undefined && seconds >= 0 ? { seconds } : {}) };
};
const audioList = (value: unknown) => {
  if (!Array.isArray(value)) throw new TypeError("audio must be an array of attachments");
  if (value.length > AUDIO_LIMITS.files) throw new TypeError(`audio takes at most ${AUDIO_LIMITS.files} attachments`);
  return value.map((entry, index) => audioInput(entry, `audio[${index}]`));
};
const encodeRow = (row: SqlRow) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
  typeof value === "bigint" ? { $bigint: String(value) } : value instanceof Uint8Array ? { $bytes: Buffer.from(value).toString("base64") } : value]));

/** The host's side of `ctx`: each tool's arguments checked and passed on as the contract's types, nothing else. */
function bridge(host: BotHost, event: BotEvent, transaction: { open: boolean }): ToolBridge {
  // One statement at a time, in the order the bot made them (BotHost.sql): the guest sends its calls in order, and
  // each starts only once the one before it has settled, so a Promise.all keeps its order, in a transaction or out.
  let statements: Promise<unknown> = Promise.resolve();
  const serial = <T>(statement: () => Promise<T>) => {
    const result = statements.then(statement);
    statements = result.catch(() => {});
    return result;
  };
  const channel = (value: unknown) => optional(value, "channel", string) ?? event.channel ?? (() => { throw new TypeError("This event has no channel: pass one"); })();
  const tools: Record<(typeof TOOL_NAMES)[number], (args: Record<string, unknown>) => Promise<unknown>> = {
    reply: args => host.discord.reply(event, message(args.message)),
    discord_send: args => host.discord.send(string(args.channel, "channel"), message(args.message)),
    discord_edit: args => host.discord.edit(channel(args.channel), string(args.messageId, "messageId"), message(args.message)),
    discord_react: args => {
      const own = "message" in event ? event.message?.id : undefined;
      const id = optional(args.messageId, "messageId", string) ?? own ?? (() => { throw new TypeError("This event has no message: pass a message id"); })();
      return host.discord.react(channel(args.channel), id, string(args.emoji, "emoji"));
    },
    sql_exec: args => {
      const sql = string(args.sql, "sql"), params = sqlParams(args.params);
      return serial(() => host.sql.exec(sql, params));
    },
    sql_query: args => {
      const sql = string(args.sql, "sql"), params = sqlParams(args.params);
      return serial(async () => (await host.sql.query(sql, params)).map(encodeRow));
    },
    sql_begin: () => serial(async () => { await host.sql.begin(); transaction.open = true; }),
    sql_commit: () => serial(async () => { await host.sql.commit(); transaction.open = false; }),
    sql_rollback: () => serial(async () => { transaction.open = false; await host.sql.rollback(); }),
    fetch: args => {
      const init = optional(args.init, "init", record) ?? {};
      const headers = optional(init.headers, "headers", record);
      if (headers && !Object.values(headers).every(value => typeof value === "string")) throw new TypeError("headers must be strings");
      const method = optional(init.method, "method", string), body = optional(init.body, "body", string);
      return host.fetch(string(args.url, "url"), { ...(method ? { method } : {}), ...(headers ? { headers: headers as Record<string, string> } : {}), ...(body !== undefined ? { body } : {}) });
    },
    ai: args => {
      const messages = optional(args.messages, "messages", value => {
        if (!Array.isArray(value) || !value.every(entry => (entry?.role === "user" || entry?.role === "assistant") && typeof entry.content === "string")) throw new TypeError("messages must be { role: \"user\" | \"assistant\", content: string }[]");
        return value.map(entry => ({ role: entry.role as "user" | "assistant", content: entry.content as string }));
      });
      const prompt = optional(args.prompt, "prompt", string), system = optional(args.system, "system", string), model = optional(args.model, "model", string);
      const audio = optional(args.audio, "audio", audioList);
      if (prompt === undefined && !messages && !audio?.length) throw new TypeError("ctx.ai takes a prompt, messages or audio");
      return host.ai({ ...(prompt !== undefined ? { prompt } : {}), ...(messages ? { messages } : {}), ...(system !== undefined ? { system } : {}), ...(model ? { model } : {}), ...(args.json === true ? { json: true } : {}), ...(audio?.length ? { audio } : {}) });
    },
    transcribe: args => {
      const options = optional(args.options, "options", record) ?? {};
      const language = optional(options.language, "language", string), prompt = optional(options.prompt, "prompt", string);
      return host.transcribe(audioInput(args.audio, "the attachment"), { ...(language ? { language } : {}), ...(prompt ? { prompt } : {}) });
    },
    schedule_every: args => {
      if (typeof args.spec !== "string" && typeof args.spec !== "number") throw new TypeError("spec must be a cron string or milliseconds");
      return host.schedule.every(string(args.name, "name"), args.spec, args.data as Json | undefined);
    },
    schedule_at: args => {
      if (typeof args.when !== "string" && typeof args.when !== "number") throw new TypeError("when must be a Date, an ISO-8601 string or a delay in ms");
      return host.schedule.at(string(args.name, "name"), args.when, args.data as Json | undefined);
    },
    schedule_cancel: args => host.schedule.cancel(string(args.name, "name")),
    agent_send: args => {
      const options = optional(args.options, "options", record) ?? {};
      const stream = optional(options.stream, "stream", value => {
        if (value === true) return true as const;
        if (value === false) return undefined;
        return { channel: string(record(value, "stream").channel, "stream.channel") };
      });
      const user = optional(options.user, "user", value => {
        const given = record(value, "user");
        return { id: string(given.id, "user.id"), name: string(given.name, "user.name") };
      });
      const maxUsd = optional(options.maxUsd, "maxUsd", value => {
        if (typeof value !== "number" || !(value > 0)) throw new TypeError("maxUsd must be a positive number");
        return value;
      });
      const data = optional(options.data, "data", value => {
        const given = record(value, "data");
        if (!Object.values(given).every(entry => typeof entry === "string")) throw new TypeError("data's values must be strings");
        return given as Record<string, string>;
      });
      const audio = optional(options.audio, "audio", audioList);
      return host.agent.send(agentName(args.name), string(args.key, "key"), string(args.text, "text"), {
        ...(stream ? { stream } : {}), ...(user ? { user } : {}), ...(maxUsd !== undefined ? { maxUsd } : {}), ...(data ? { data } : {}), ...(audio?.length ? { audio } : {}),
      });
    },
    agent_stop: args => host.agent.stop(agentName(args.name), string(args.key, "key")),
    agent_reset: args => host.agent.reset(agentName(args.name), string(args.key, "key")),
  };
  return {
    names: [...TOOL_NAMES],
    async call(name, args) {
      // The host's errors reach the bot as their message alone.
      try { return (await tools[name as keyof typeof tools](args)) ?? null; }
      catch (error) { throw new Error(errorText(error).slice(0, 2000)); }
    },
  };
}
