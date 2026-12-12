import { resolveConfig } from "../shared/bot-config.ts";
import { PAGE_LIMITS, READ_ONLY_REFUSAL, accessAllows, jsonValueProblem, pageCallProblem, type PageHandlerSpec } from "../shared/bot-ui.ts";
import { serverCommandCaller } from "../discord/server-commands.ts";
import { PAGE_LIMITS as PAGE_TREE_LIMITS } from "../shared/pages/tree.ts";
import { readFileSync } from "node:fs";
import { HANDLER_OF, HANDLERS, type AiImage, type BotEvent, type DecisionItem, type DecisionQuestion, type DecisionRequest, type DecisionState, type BotHost, type ExpressionImage, type BotVisibleEvent, type AudioInput, type BotVersion, type EventOutcome, type HandlerName, type ImageRequest, type Json, type OutgoingFile, type VoiceRecording, type OutgoingMessage, type PageEvent, type SqlRow, type SqlValue } from "../types.ts";
import { HostError, snowflake } from "../discord/manage.ts";
import { FILE_LIMITS, FILE_TYPES } from "../discord/files.ts";
import { CUSTOM_EMOJI, emojiUrl } from "../discord/expressions.ts";
import { connectionLost, postgresError } from "../db.ts";
import { errorText } from "./rpc.ts";
import { removedVoiceCalls } from "./voice-removed.ts";
import { HmacCalls, safeEqual } from "./webhook-crypto.ts";
import { imageInfo } from "./image-info.ts";
import { IMAGE_RENDER_LIMITS, RenderPlatformError, checkRenderOptions, checkSvgBytes, encodeRgbaToPng, normalizePngName, renderSvgToPng, type RenderedPng } from "./image-render.ts";
import { resolveSvgPictures, SvgPictureCache } from "./svg-pictures.ts";
import { executeCode, type CodeExecutor, type CodeResult, type ToolBridge } from "./codemode.ts";
import { EventSecrets, usesSecrets } from "./secrets.ts";
import { EventClock } from "./event-clock.ts";
import { mapStack } from "./source-map.ts";

/** The words of a plan capacity refusal (workerd/src/shard-quota.ts capacityErrorMessage). */
export const CAPACITY_REFUSAL = /reached its (?:daily database activity|database storage) capacity|exceeded the bot's per-event database activity capacity/;

/** The sandbox's side of an event (prelude.js): a function expression, called with the event, script, handler and limits. */
export const PRELUDE = readFileSync(new URL("./prelude.js", import.meta.url), "utf8");

/**
 * One event's limits: CPU and wall time, the most its wall time can grow to while it waits on something slow
 * (EventClock), and how many log lines and characters it keeps. The heap is v8-exec's, 128 MB.
 */
export interface EventLimits { cpuMs: number; wallMs: number; waitingWallMs: number; logs: number; logCharacters: number }

export const EVENT_LIMITS = Object.freeze({
  defaults: { cpuMs: 5_000, wallMs: 30_000, waitingWallMs: 120_000, logs: 100, logCharacters: 32_000 } satisfies EventLimits,
  max: { cpuMs: 10_000, wallMs: 120_000, waitingWallMs: 120_000, logs: 500, logCharacters: 64_000 } satisfies EventLimits,
  /** One log line's characters, before it is cut. */
  logLength: 4_000,
  /** What ctx.ai leaves of an event's wall time: it gives up this long before the end, so the handler can still answer. */
  aiRoomMs: 5_000,
});

/** What the output holds besides logs: the cut notice and the prelude's result, whose error is at most 6,000 characters. */
const RESULT_CHARACTERS = 16_000;
/** v8-exec's most output for one execution. */
const MAX_OUTPUT_CHARACTERS = 128_000;
/** A tool's result, as JSON: the most a tool event may return to its agent's model. */
export const TOOL_RESULT_CHARACTERS = 64_000;
/** A webhook body's text per webhook_body call: prelude.js reads parts of this size until a shorter one. */
const WEBHOOK_BODY_PART = 16_384;
/** Tools that wait on something slow: the event's clock stops while one runs (EventClock). AI, the SVG renderer, and Discord's calls at times. */
const SLOW_TOOLS: ReadonlySet<string> = new Set(["ai", "images_generate", "images_render_svg", "images_encode_png", "transcribe", "decide"]);
const waits = (tool: string) => SLOW_TOOLS.has(tool) || tool.startsWith("discord_");

function eventLimits(limits: Partial<EventLimits> = {}): EventLimits {
  const resolved = { ...EVENT_LIMITS.defaults, ...limits };
  for (const name of Object.keys(EVENT_LIMITS.defaults) as (keyof EventLimits)[]) {
    const value = resolved[name];
    if (!Number.isInteger(value) || value < 1 || value > EVENT_LIMITS.max[name]) throw new RangeError(`limits.${name} must be 1..${EVENT_LIMITS.max[name]}`);
  }
  return resolved;
}

/** The bot's view of an event: without the interaction's token, which would let it answer Discord around the host, an alarm's claim, or the event's delivery id and chain depth. */
function visible(event: BotEvent): BotVisibleEvent {
  const { delivery: _, chain: _chain, dmChoice: _choice, ...rest } = event as BotEvent & { delivery?: string; chain?: number; dmChoice?: true };
  if (rest.kind === "page") { const { pageAuth: _auth, ...shown } = rest; return shown; }
  if ("interaction" in rest) return { ...rest, interaction: { id: rest.interaction.id } } as BotVisibleEvent;
  if (rest.kind === "schedule") { const { claim: _claim, jitterMs: _jitter, ...shown } = rest; return shown; }
  return rest as BotVisibleEvent;
}

/**
 * JSON as a literal in the code v8-exec runs, with "<" escaped: v8-exec strips TypeScript from code that has one,
 * which must never touch the bot's script or its event.
 */
const literal = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

type Log = EventOutcome["logs"][number];
/**
 * A log line kept: at most EVENT_LIMITS.logLength characters and "…", as the prelude cuts its own. Text the bot wrote
 * itself is cut the same way, so no place in the script (bot.js:LINE:COL) is ever left cut short where it would read
 * as another place: the host maps none followed by "…" (source-map.ts). The prelude's cut lines pass unchanged.
 */
const logLine = (text: string) => text.length > EVENT_LIMITS.logLength + 1 ? `${text.slice(0, EVENT_LIMITS.logLength)}…` : text;
/** What the sandbox returned. `refused` is what a page call's `call.refuse` was given (prelude.js), not yet cleaned. */
type Prelude = { ok: true; handled?: boolean; manifest?: unknown; handlers?: unknown; others?: unknown; tools?: unknown; ui?: unknown; result?: unknown } | { ok: false; error: { message: string; stack: string }; refused?: unknown };

/**
 * A bot's reason for refusing a page call (`call.refuse`) as the one line a person reads, or null when it has no words
 * to show. Text only. Line breaks become spaces; control characters, Unicode's direction overrides and isolates, and
 * halves of a broken pair are removed; then it is trimmed and cut to PAGE_LIMITS.refusalCharacters, "…" included.
 * Text with nothing to read (empty, or only spaces and characters that draw nothing) is no words.
 * The bot's code shares the sandbox with the prelude, so what comes back as a refusal is whatever the bot chose to
 * send: this is the whole of what a refusal can carry out, here and again when a kept one is replayed
 * (dispatcher.ts's pageClaim), and a bot can say this much by calling `call.refuse` anyway.
 */
export function refusalWords(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, " ").replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, "").trim();
  if (!/[^\s\p{Cf}]/u.test(text)) return null;
  // Whole characters, so the cut never leaves half of one.
  const line = [...text];
  return line.length > PAGE_TREE_LIMITS.refusalCharacters ? `${line.slice(0, PAGE_TREE_LIMITS.refusalCharacters - 1).join("").trimEnd()}…` : text;
}

/** What one run of a bot's script is: its script, event and handler, limits, and what the prelude is handed besides. */
export interface ScriptRun {
  script: string; event: unknown; handler: HandlerName | null; limits: EventLimits;
  /** ctx.secrets: each name's stand-in (src/runtime/secrets.ts), never its value. */
  secrets?: Record<string, string>;
  commandPrefix?: string;
  /** ctx.othersServer (BotHost.othersServer). */
  othersServer?: boolean;
  config?: import("../shared/bot-config.ts").ConfigValues;
  /** A page's data handler: ctx.kv reads without creating its table (the host refuses everything but reads). */
  readOnly?: boolean;
  /** The shared SQL host is a different database from the event SQL host. */
  separateSharedStorage?: boolean;
  /** Remaining wall-time budget (ms) exposed to `ctx.timeLeftMs()`; defaults to `limits.wallMs`. */
  wallBudgetMs?: number;
}

/**
 * The code v8-exec runs for one run: the prelude, called with the script and the rest as JSON literals. Its length is
 * what SANDBOX_LIMITS.codeCharacters (codemode.ts) bounds, so a script too long for it can't load or run at all.
 */
export function sandboxCode(run: ScriptRun): string {
  return `return (\n${PRELUDE}\n)(${[run.event ?? null, run.script, run.handler, { ...run.limits, wallBudgetMs: run.wallBudgetMs ?? run.limits.wallMs, logLength: EVENT_LIMITS.logLength, readOnly: run.readOnly === true, separateSharedStorage: run.separateSharedStorage === true }, HANDLERS, run.secrets ?? {}, run.commandPrefix ?? "", run.config ?? {}, run.othersServer === true].map(literal).join(", ")});`;
}

/**
 * Load a bot's script in a fresh v8-exec process and call one handler (or, with `handler` null, describe it: its
 * manifest, which of HANDLERS it has, and its default export's other functions).
 */
export async function execute(options: ScriptRun & {
  bridge: ToolBridge; onLog?: (log: Log) => void; pool?: CodeExecutor;
  /** The event's time, when it can grow past `limits.wallMs`. */
  clock?: EventClock;
  /** Non-page events defer their `wallMs` execution clock while waiting in `BotShardDO`'s per-bot turn lock queue. */
  onQueued?: () => void;
  onStarted?: () => void;
  signal?: AbortSignal;
}): Promise<{ result: Prelude; cpuMs?: number; sqlWrote?: true; deliveryRecorded?: true; alreadyDelivered?: true; databaseSizeBytes?: number }> {
  const { limits } = options;
  const wallBudgetMs = options.wallBudgetMs ?? (options.clock ? Math.max(0, Math.round(options.clock.end() - Date.now())) : limits.wallMs);
  const code = sandboxCode({ ...options, wallBudgetMs });
  // A tool's result rides in the prelude's, so its event has room for one (and a description, its tools').
  const room = RESULT_CHARACTERS + (options.handler === "tool" || options.handler === "page" || options.handler === null ? TOOL_RESULT_CHARACTERS : 0);
  let logs = 0;
  const run: CodeResult = await executeCode({
    code, bridge: options.bridge, timeoutMs: limits.wallMs, ...(options.clock ? { until: () => options.clock!.end(), maxTimeoutMs: options.clock.maxMs } : {}), cpuMs: limits.cpuMs, maxOutputCharacters: Math.min(MAX_OUTPUT_CHARACTERS, limits.logCharacters + room),
    ...(options.pool ? { pool: options.pool } : {}),
    ...(options.onQueued ? { onQueued: options.onQueued } : {}),
    ...(options.onStarted ? { onStarted: options.onStarted } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    onEvent: ({ text }) => {
      let value: any;
      try { value = JSON.parse(text); } catch {}
      // The prelude's result is output too; anything else not shaped as its log lines is the bot writing to `text`.
      if (typeof value?.ok === "boolean") return;
      // Its cut notice is one past the count.
      if (++logs > limits.logs + 1) return;
      const log: Log = typeof value?.level === "string" && ["info", "warn", "error"].includes(value.level) && typeof value.message === "string"
        ? { level: value.level, message: logLine(value.message), at: Date.now() }
        : { level: "info", message: logLine(text), at: Date.now() };
      options.onLog?.(log);
    },
  });
  if (run.alreadyDelivered) {
    return {
      result: { ok: true, handled: false },
      alreadyDelivered: true as const,
      ...(run.cpuMs !== undefined ? { cpuMs: run.cpuMs } : {}),
      ...(run.databaseSizeBytes !== undefined ? { databaseSizeBytes: run.databaseSizeBytes } : {}),
    };
  }
  const returned = run.returned?.index !== undefined ? run.output[run.returned.index] : undefined;
  let result: Prelude | undefined;
  try { result = returned === undefined ? undefined : JSON.parse(returned); } catch {}
  if (typeof result?.ok !== "boolean") throw new Error("The sandbox returned no result");
  return {
    result,
    ...(run.cpuMs !== undefined ? { cpuMs: run.cpuMs } : {}),
    ...(run.sqlWrote ? { sqlWrote: true as const } : {}),
    ...(run.deliveryRecorded ? { deliveryRecorded: true as const } : {}),
    ...(run.databaseSizeBytes !== undefined ? { databaseSizeBytes: run.databaseSizeBytes } : {}),
  };
}

/**
 * Run one bot handler for one event, in a fresh v8-exec process. Every `ctx.*` call crosses the bridge to `host`; what
 * the host throws, the bot gets as an error it can catch. Bot errors and limits come back in the outcome; nothing here
 * throws but invalid `limits`. Once it resolves, none of the handler's SQL is running or left to run.
 */
export async function runEvent(options: { version: BotVersion; event: BotEvent; host: BotHost; limits?: Partial<EventLimits>; pool?: CodeExecutor; clock?: EventClock; signal?: AbortSignal }): Promise<EventOutcome> {
  const { event, host } = options;
  // A page call has one deadline, its queue wait included (the caller's clock), and no slow-call extension past it.
  const limits = eventLimits(event.kind === "page" ? {
    ...options.limits, wallMs: Math.min(options.limits?.wallMs ?? PAGE_LIMITS.wallMs, PAGE_LIMITS.wallMs),
    waitingWallMs: Math.min(options.limits?.waitingWallMs ?? PAGE_LIMITS.wallMs, PAGE_LIMITS.wallMs),
  } : options.limits);
  const clock = options.clock ?? new EventClock({ wallMs: limits.wallMs, maxMs: limits.waitingWallMs,
    ...(event.kind === "page" ? { deadline: event.at + PAGE_LIMITS.wallMs, mayWait: () => false } : {}),
  });
  clock.start();
  if (event.kind === "page" && clock.end() <= Date.now()) {
    clock.finish();
    return { ok: false, reason: "page_call_expired", error: "The page call expired before its handler could run", wallMs: 0, logs: [] };
  }
  // A page call runs only what pageProblem lets through, checked here again whatever the caller checked.
  let page: PageHandlerSpec | undefined;
  if (event.kind === "page") {
    const checked = pageProblem(options.version, event);
    if ("problem" in checked) { clock.finish(); return { ok: false, reason: "request", error: checked.problem, wallMs: 0, logs: [] }; }
    page = checked.spec;
  }
  const readOnly = event.kind === "page" && event.op === "data";
  let started = performance.now();
  const logs: Log[] = [];
  // A logged error's stack names the bot's files and lines, as the event's error does.
  const log = (logged: Log) => {
    const line = { ...logged, message: mapStack(logged.message, options.version) };
    logs.push(line);
    try { host.log(line.level, line.message); } catch {}
  };
  const transaction = { open: 0, sharedOpen: 0 };
  // Only a bot whose code names `secrets` has its secrets' names looked up.
  // A data handler has none: it can't fetch, so a stand-in would be of no use to it.
  const secrets = !readOnly && host.secrets && usesSecrets(options.version.script) ? new EventSecrets(host.secrets) : undefined;
  const tools = bridge(host, event, transaction, clock, secrets, readOnly);
  const outcome = (fields: Omit<EventOutcome, "wallMs" | "logs">): EventOutcome => ({ ...fields, ...(!fields.ok && tools.platformFault() ? { platform: true as const } : {}), wallMs: Math.round(performance.now() - started), logs });
  try {
    const standIns = secrets ? await secrets.load() : undefined;
    let shown = visible(event);
    // Old durable inbox entries predate per-server settings; their revision is the bot-wide base revision.
    if (shown.kind === "configChanged") shown = { ...shown, scope: shown.scope ?? "bot", baseRevision: shown.baseRevision ?? shown.revision };
    // A recording's files are the event's files: their bytes fetched now, so the code attaches or transcribes them.
    if (shown.kind === "recording") shown = { ...shown, recording: await tools.recording(shown.recording) };
    let commandPrefix = "";
    try { commandPrefix = await host.commandPrefix?.() ?? ""; }
    catch { log({ level: "warn", message: "Couldn't read the bot's command prefix; using an empty prefix", at: Date.now() }); }
    // Not guessed when it can't be read: the event fails (reason "host") rather than run told it is the owner's server.
    const othersServer = await host.othersServer?.() === true;
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("Execution aborted");
    const deferWallForLock = event.kind !== "page";
    const { result, cpuMs, sqlWrote, deliveryRecorded, alreadyDelivered, databaseSizeBytes } = await execute({
      script: options.version.script, event: shown, handler: HANDLER_OF[event.kind], limits, clock, bridge: tools,
      commandPrefix, othersServer, readOnly, separateSharedStorage: !!host.shared && host.shared.sql !== host.sql,
      config: event.kind === "configChanged" ? event.newValues : host.config ? await host.config() : resolveConfig(options.version.manifest.config).values,
      ...(options.pool ? { pool: options.pool } : {}), ...(standIns ? { secrets: standIns } : {}),
      ...(deferWallForLock ? {
        onQueued: () => { clock.beginQueueWait(); },
        onStarted: () => { started = performance.now(); clock.endQueueWait(); },
      } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      onLog: log,
    });
    const cpu = {
      ...(cpuMs !== undefined ? { cpuMs } : {}),
      ...(sqlWrote ? { sqlWrote: true as const } : {}),
      ...(deliveryRecorded ? { deliveryRecorded: true as const } : {}),
      ...(databaseSizeBytes !== undefined ? { databaseSizeBytes } : {}),
    };
    if (alreadyDelivered) return outcome({ ok: true, alreadyDelivered: true, ...cpu });
    if (result.ok && event.kind === "page") {
      if (!result.handled) return outcome({ ok: false, reason: "code", error: `This bot has no page ${event.op === "data" ? "data" : "method"} ${event.name}`, ...cpu });
      const value = result.result ?? null;
      const json = JSON.stringify(value);
      if (json.length > PAGE_LIMITS.resultCharacters) return outcome({ ok: false, reason: "code", error: `The result is ${json.length} characters of JSON; at most ${PAGE_LIMITS.resultCharacters}: return fewer rows (a limit) or fewer fields`, ...cpu });
      const problem = page!.output ? jsonValueProblem(page!.output, value, Infinity) : null;
      if (problem) return outcome({ ok: false, reason: "code", error: `The result doesn't match the declared output: ${problem}`, ...cpu });
      return outcome({ ok: true, result: value, ...cpu });
    }
    if (result.ok && event.kind === "tool") {
      const json = JSON.stringify(result.result ?? null);
      if (json.length > TOOL_RESULT_CHARACTERS) return outcome({ ok: false, reason: "code", error: `The tool's result is ${json.length} characters of JSON; at most ${TOOL_RESULT_CHARACTERS}`, ...cpu });
      return outcome({ ok: true, result: result.result ?? null, ...cpu });
    }
    if (result.ok) return outcome({ ok: true, ...cpu });
    // The bot's own "no" to a page call: a reason of its own, its cleaned words the error. Not a failure of its code.
    if (event.kind === "page" && result.refused !== undefined) {
      const words = refusalWords(result.refused);
      if (words !== null) return outcome({ ok: false, reason: "refused", error: words, ...cpu });
      return outcome({ ok: false, reason: "code", error: "call.refuse was given no words to show: give it a short line of plain text", ...cpu });
    }
    // QuickJS throws a catchable `InternalError: out of memory` when the isolate hits its heap cap, which prelude.js
    // catches and returns as an error result. Classify it as `reason: "memory"` just like an uncaught isolate OOM.
    if (/^(?:InternalError:\s*)?out of memory\b|memory limit exceeded/i.test(result.error.message)) {
      return outcome({ ok: false, reason: "memory", error: "Memory limit exceeded: the handler used over 128 MB of heap", ...cpu });
    }
    // Its stack's places in the script, said as the bot's files and lines (source-map.ts): what everyone reads of it.
    return outcome({ ok: false, reason: "code", error: [result.error.message, mapStack(result.error.stack, options.version)].filter(Boolean).join("\n"), ...cpu });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const message = errorText(error);
    if (/CPU limit exceeded|SIGXCPU/.test(message)) return outcome({ ok: false, reason: "cpu", error: `CPU limit exceeded: the handler used over ${limits.cpuMs} ms of CPU`, cpuMs: limits.cpuMs });
    if (/memory limit exceeded/i.test(message)) return outcome({ ok: false, reason: "memory", error: "Memory limit exceeded: the handler used over 128 MB of heap" });
    if (/timed out/.test(message)) return outcome({ ok: false, reason: "wall", error: `Time limit exceeded: the event took over ${clock.allowedMs()} ms${message.match(/ while .* still running/)?.[0] ?? ""}` });
    // A plan capacity cap refusing the event's commit (workerd/src/shard-quota.ts capacityErrorMessage) is the bot's
    // own limit, not the platform's: never retried as a host failure, which would only hit the cap again.
    if (CAPACITY_REFUSAL.test(message)) return outcome({ ok: false, reason: "code", error: message.slice(0, 2000) });
    return outcome({ ok: false, reason: "host", error: message.slice(0, 2000) });
  } finally {
    clock.finish();
    // A handler stopped by a limit may leave SQL queued behind a statement still running. `host.sql` is the bot's
    // database, not this event's: what ran later would land in the bot's next event.
    await tools.end();
    // A handler stopped mid-transaction (a limit, or a forgotten commit) leaves nothing half done.
    if (transaction.open > 0) await host.sql.rollback(1).catch(() => {});
    if (transaction.sharedOpen > 0) await host.shared?.sql.rollback(1).catch(() => {});
    transaction.open = 0;
    transaction.sharedOpen = 0;
  }
}

/** The manifest's own `ui.data` or `ui.methods` entry by that name, never an inherited one such as `toString`. */
export function pageSpec(manifest: Pick<BotVersion["manifest"], "ui">, op: "data" | "method", name: string): PageHandlerSpec | undefined {
  const items = op === "data" ? manifest.ui?.data : manifest.ui?.methods;
  return items && Object.hasOwn(items, name) ? items[name] : undefined;
}

/**
 * Whether a page call may run, before anything of it is recorded or run: a declared handler, for a call the server
 * built (pageCallProblem), by someone its access lets in, with args its input takes. The dispatcher asks before it
 * claims a method's call id; runEvent asks again.
 */
export function pageProblem(version: Pick<BotVersion, "manifest">, event: PageEvent): { spec: PageHandlerSpec } | { problem: string } {
  const spec = event.op === "data" || event.op === "method" ? pageSpec(version.manifest, event.op, event.name) : undefined;
  const kind = event.op === "data" ? "data" : "method";
  if (!spec) return { problem: `This bot has no page ${kind} ${String(event.name).slice(0, 64)}` };
  const problem = pageCallProblem(event.call, event) ?? (event.user?.id !== event.call.user.id ? "the call is for another user than its event" : null)
    ?? (!accessAllows(spec.access, event.call.rights) ? `This page ${kind} is for ${spec.access === "owner" ? "the bot's owner" : "server managers"} only` : null);
  if (problem) return { problem };
  const args = jsonValueProblem(spec.input, event.args);
  return args ? { problem: `The ${kind}'s args: ${args}` } : { spec };
}

/** The names of the tools the prelude calls; `bridge` answers each from the host. */
export const TOOL_NAMES = ["error_info", "reply", "discord_send", "discord_edit", "discord_delete_message", "discord_delete_any_message", "discord_delete_messages", "discord_dm", "discord_react", "discord_create_thread", "discord_create_channel", "discord_add_member",
  "discord_remove_member", "discord_edit_thread", "discord_delete_channel", "discord_get_channel", "discord_edit_channel", "discord_channel_everyone", "discord_clone_channel", "discord_fetch_messages", "discord_set_permissions", "discord_kick", "discord_ban", "discord_unban",
  "discord_timeout", "discord_set_nickname", "discord_add_role", "discord_remove_role", "discord_create_role", "discord_edit_role", "discord_delete_role", "discord_list_roles", "discord_bot_role", "discord_fetch_member", "discord_member_permissions", "discord_list_channels", "discord_get_server", "discord_list_members", "discord_get_presence", "discord_list_invites", "discord_fetch_audit_log", "discord_authorize_link", "discord_add_to_server", "discord_leave_server", "discord_move_member",
  "discord_get_role", "discord_pin", "discord_unpin", "discord_list_pins", "discord_list_emojis", "discord_create_emoji", "discord_delete_emoji", "discord_list_stickers", "discord_create_sticker", "discord_delete_sticker", "discord_set_server_commands", "discord_set_server_forms",
  "discord_list_events", "discord_create_event", "discord_edit_event", "discord_delete_event", "sql_exec", "sql_query", "sql_batch", "sql_begin", "sql_commit", "sql_rollback", "games_status", "fetch", "ai", "schedule_every", "schedule_at", "schedule_cancel", "agent_send", "agent_stop", "agent_reset", "transcribe", "decide", "file_put", "file_read", "file_info", "images_generate", "images_render_svg", "images_encode_png", "voice_join", "voice_channel_of", "voice_leave", "voice_removed", "voice_stop", "voice_list",
  "voice_record_start", "voice_record_stop", "voice_record_get", "voice_record_delete", "voice_say", "voice_prompt", "voice_play", "voice_audio", "roblox_user", "roblox_users", "roblox_avatar", "roblox_groups", "roblox_group", "roblox_game", "roblox_linked", "roblox_link_url", "roblox_set_rank",
  "twitch_channel", "twitch_stream", "twitch_clips", "twitch_videos", "twitch_follow", "twitch_unfollow", "twitch_following",
  "webhook_body", "webhook_create", "webhook_list", "webhook_rotate", "webhook_remove", "crypto_hmac", "crypto_equal", "roblox_erlc", "roblox_erlc_command",
  "feeds_watch", "feeds_unwatch", "feeds_list", "feeds_read"] as const;

/**
 * What a page's data handler may call: SQL (writes refused by SQLite), its event's own files, crypto, and Discord reads.
 * A list of what is allowed, so a tool added later is refused in reads until someone decides it only reads.
 */
export const READ_TOOLS: ReadonlySet<string> = new Set<(typeof TOOL_NAMES)[number]>([
  "error_info", "sql_exec", "sql_query", "sql_batch", "sql_begin", "sql_commit", "sql_rollback", "file_put", "file_read", "file_info", "crypto_hmac", "crypto_equal",
  "discord_get_channel", "discord_fetch_messages", "discord_list_roles", "discord_bot_role", "discord_get_role", "discord_fetch_member",
  "discord_member_permissions", "discord_list_channels", "discord_get_server", "discord_list_members", "discord_get_presence", "discord_list_invites",
  "discord_fetch_audit_log", "discord_list_pins", "discord_list_emojis", "discord_list_stickers", "discord_list_events", "voice_list",
]);
/** A refused tool as the bot called it. */
const CTX_OF: Record<string, string> = {
  reply: "ctx.reply", fetch: "ctx.fetch", ai: "ctx.ai", decide: "ctx.decide", transcribe: "ctx.transcribe", images_generate: "ctx.images.generate", images_render_svg: "ctx.images.renderSvg", images_encode_png: "ctx.images.encodePng",
  schedule_every: "ctx.schedule.every", schedule_at: "ctx.schedule.at", schedule_cancel: "ctx.schedule.cancel",
  agent_send: "ctx.agent().send", agent_stop: "ctx.agent().stop", agent_reset: "ctx.agent().reset", games_status: "ctx.games.status",
  ...Object.fromEntries(TOOL_NAMES.filter(name => name.startsWith("discord_")).map(name => [name, `ctx.discord.${name.slice(8).replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase())}`])),
  ...Object.fromEntries(TOOL_NAMES.filter(name => /^(feeds|webhook|voice|twitch|roblox)_/.test(name)).map(name => [name, `ctx.${name.split("_")[0]!.replace(/^webhook$/, "webhooks")}`])),
};

const string = (value: unknown, name: string) => {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
  return value;
};
/** A transaction's depth, as the prelude names it (the innermost open when it doesn't). */
const depthOf = (args: unknown, open: number) => {
  const depth = (args as { depth?: unknown } | null)?.depth;
  return typeof depth === "number" && Number.isInteger(depth) && depth >= 1 ? depth : open;
};
const optional = <T>(value: unknown, name: string, check: (value: unknown, name: string) => T) => value === undefined || value === null ? undefined : check(value, name);
const record = (value: unknown, name: string) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${name} must be an object`);
  return value as Record<string, unknown>;
};
const agentName = (value: unknown) => optional(value, "name", string) ?? null;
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
/** ctx.voice where this camel-bots server runs without voice (VOICE isn't on: self-hosted, or a test node). */
const VOICE_OFF = "Voice calls are turned off on this camel-bots server (VOICE isn't on), so ctx.voice can't join, listen or talk here";
/** ctx.twitch where this camel-bots server has no Twitch app (TWITCH_CLIENT_ID and the rest unset). */
const TWITCH_OFF = "Twitch isn't set up on this camel-bots server, so ctx.twitch can't reach Twitch here";
/** ctx.twitch's host, or why there is none. */
const twitchOf = (host: BotHost) => {
  if (!host.twitch) throw new Error(TWITCH_OFF);
  return host.twitch;
};
/** camelRun's limits on one audio file, and on the audio of one ctx.ai call or agent turn. */
export const AUDIO_LIMITS = Object.freeze({ bytes: 25_000_000, seconds: 30 * 60, files: 5 });
const DISCORD_CDN = ["cdn.discordapp.com", "media.discordapp.net"];
/** An attachment's URL: on Discord's CDN, over https, or one of the event's own (`own`: a preview's are on our origin). */
const attachmentUrl = (given: Record<string, unknown>, name: string, own: ReadonlySet<string>) => {
  const url = string(given.url, `${name}.url`);
  if (own.has(url)) return url;
  let host;
  try { const parsed = new URL(url); host = parsed.protocol === "https:" ? parsed.hostname : null; } catch { host = null; }
  if (!host || !DISCORD_CDN.includes(host)) throw new TypeError(`${name} must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)`);
  return url;
};
/** What ctx.voice.say and prompt take at most (camelRun's limits). */
export const VOICE_OUTPUT = Object.freeze({ sayChars: 4_000, promptChars: 2_000, uploadBytes: 10 * 1024 * 1024 });
/**
 * What ctx.voice.play plays: an https URL (a string, or an attachment's `url`), which camelRun reads as it plays, or a
 * file of this event (`handle`: fetched, made, or bytes the bot gave), sent as its bytes.
 */
const audioSource = (value: unknown, files: EventFiles): { url: string } | { bytes: Uint8Array } => {
  const https = (url: string, at: string) => {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new TypeError(`${at} must be an https URL of an audio file or stream`); }
    if (parsed.protocol !== "https:") throw new TypeError(`${at} must be an https URL (not ${parsed.protocol}//) of an audio file or stream`);
    return { url };
  };
  if (typeof value === "string") return https(value, "source");
  const given = record(value, "source");
  if (given.handle === undefined) return https(string(given.url, "source.url"), "source.url");
  const { data } = files.get(given.handle, "source", "ctx.voice.play");
  if (data.byteLength > VOICE_OUTPUT.uploadBytes) throw new TypeError(`source is over ${VOICE_OUTPUT.uploadBytes / 1024 / 1024} MB, the most a file to play may be: give an https URL for a bigger one`);
  return { bytes: data };
};
/** An attachment, as audio to transcribe: its URL (on Discord's CDN, or the event's own), and what it says of itself. */
const audioInput = (value: unknown, name: string, own: ReadonlySet<string>): AudioInput => {
  const given = record(value, name);
  const url = attachmentUrl(given, name, own);
  const contentType = optional(given.contentType, `${name}.contentType`, string);
  if (contentType && !/^(audio|video)\//.test(contentType)) throw new TypeError(`${name} is ${contentType}, not audio`);
  if (typeof given.size === "number" && given.size > AUDIO_LIMITS.bytes) throw new TypeError(`${name} is over 25 MB, the most transcription takes`);
  const voice = given.voice && typeof given.voice === "object" ? (given.voice as Record<string, unknown>).seconds : undefined;
  const seconds = typeof voice === "number" ? voice : typeof given.seconds === "number" ? given.seconds : undefined;
  if (seconds !== undefined && seconds > AUDIO_LIMITS.seconds) throw new TypeError(`${name} is over 30 minutes, the most transcription takes`);
  const file = optional(given.name, `${name}.name`, string);
  return { url, ...(file ? { name: file } : {}), ...(contentType ? { contentType } : {}), ...(seconds !== undefined && seconds >= 0 ? { seconds } : {}) };
};
/** camelRun's most states in one decisions request (the prelude splits a larger batch's calls under the bridge's 128 KB). */
export const DECISION_ITEMS = 100;
const QUESTION_TYPES = ["noul", "choice", "score"];
/** One state and its questions, by shape: camelRun checks the rest (ids, criteria, sizes) and says what is wrong. */
const decisionItem = (value: unknown, at: string): DecisionItem => {
  const given = record(value, at || "ctx.decide's request");
  const { state, questions } = given;
  if (typeof state !== "string" && (!state || typeof state !== "object")) throw new TypeError(`${at}state must be text, or a JSON object or array`);
  if (typeof state === "string" && !state.trim()) throw new TypeError(`${at}state must be a non-empty string (ctx.decide: input must be a non-empty string)`);
  const asked = record(questions, `${at}questions`);
  if (!Object.keys(asked).length) throw new TypeError(`${at}questions needs a question: { id: { type: "noul" | "choice" | "score", instructions } }`);
  for (const [id, entry] of Object.entries(asked)) {
    const question = record(entry, `${at}questions.${id}`);
    if (!QUESTION_TYPES.includes(question.type as string)) throw new TypeError(`${at}questions.${id}.type must be "noul", "choice" or "score"`);
    if (typeof question.instructions !== "string") throw new TypeError(`${at}questions.${id}.instructions must be a string`);
  }
  return { state: state as DecisionState, questions: asked as Record<string, DecisionQuestion> };
};
/** ctx.decide's request: one state (`{state, questions}`) or a batch (`{items}`, 1 to 100). */
const decisionRequest = (value: unknown): DecisionRequest => {
  const given = record(value, "ctx.decide's request");
  if (given.items === undefined) return decisionItem(given, "");
  if (given.state !== undefined || given.questions !== undefined) throw new TypeError("ctx.decide takes { state, questions } or { items }, not both");
  if (!Array.isArray(given.items) || !given.items.length || given.items.length > DECISION_ITEMS) throw new TypeError(`items must be 1 to ${DECISION_ITEMS} { state, questions }`);
  return { items: given.items.map((item, index) => decisionItem(item, `items[${index}].`)) };
};
/**
 * The URLs of an event's own attachments, from the host's copy of it: a message's files, a command's attachment options,
 * or a form's files. The bridge adds those of the messages fetchMessages gives it (`bridge`), never any the bot sends.
 */
const ownAttachments = (event: BotEvent): Set<string> => new Set(
  (event.kind === "message" ? event.message.attachments ?? [] : event.kind === "command" ? Object.values(event.options)
    : event.kind === "interaction" ? Object.values(event.files ?? {}).flat() : [])
    .flatMap(file => file && typeof file === "object" && typeof file.url === "string" ? [file.url] : []));
const encodeRow = (row: SqlRow) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
  typeof value === "bigint" ? { $bigint: String(value) } : value instanceof Uint8Array ? { $bytes: Buffer.from(value).toString("base64") } : value]));

/**
 * One event's files, held here while it runs and gone with it: at most this many, and bytes in all. `readBytes`: the
 * most of one ctx.files.read gives the bot's code, crossing as base64 in `readChunk`s under the bridge's 1 MiB result.
 */
export const EVENT_FILES = Object.freeze({ files: 32, bytes: 48 * 1024 * 1024, readBytes: 8 * 1024 * 1024, readChunk: 512 * 1024 });
/** camelRun's limits on images to edit: 4, PNG, JPEG or WebP, 25 MB each. */
export const IMAGE_INPUT = Object.freeze({ images: 4, bytes: 25_000_000, types: ["image/png", "image/jpeg", "image/webp"] });
const IMAGE_OPTIONS = { size: ["1024x1024", "1536x1024", "1024x1536"], quality: ["low", "medium", "high"] } as const;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/**
 * A fetched file's name, as a message's files take one: the link's last segment (letters, digits, `.`, `_`, `-`) with
 * an extension for its type, or `file` with one.
 */
export function fetchedName(url: string, contentType: string): string {
  let last = "";
  try { last = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? ""); } catch { /* a link it fetched parses */ }
  const base = last.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80);
  const own = /\.([A-Za-z0-9]+)$/.exec(base)?.[1]?.toLowerCase();
  const extension = Object.entries(FILE_TYPES).find(([, type]) => type === contentType)?.[0];
  if (own && (!extension || FILE_TYPES[own] === contentType)) return base;
  const stem = (own ? base.slice(0, -own.length - 1) : base) || "file";
  return `${stem}.${extension ?? "bin"}`;
}

interface EventFile {
  chunks: Buffer[];
  bytes: number;
  name?: string;
  contentType?: string;
  guild?: string;
}

/**
 * The files a bot uses in one event, by handle: the bytes it uploads (`file_put`, in chunks small enough for the
 * bridge), and the images it makes. Its messages and image edits name them by handle, so their bytes cross the bridge
 * once, or (an image made) never.
 */
class EventFiles {
  readonly #files = new Map<string, EventFile>();
  #bytes = 0;
  #next = 0;

  /** What one more file may be: what a message may attach, or less when the event's files are nearly full. */
  get room() { return Math.min(FILE_LIMITS.bytes, EVENT_FILES.bytes - this.#bytes); }

  #room(bytes: number) {
    if (this.#bytes + bytes > EVENT_FILES.bytes) throw new RangeError(`an event's files are ${EVENT_FILES.bytes / 1024 / 1024} MiB at most`);
    this.#bytes += bytes;
  }

  #create(entry: EventFile) {
    if (this.#files.size >= EVENT_FILES.files) throw new RangeError(`an event has ${EVENT_FILES.files} files at most`);
    const handle = `file-${++this.#next}`;
    this.#files.set(handle, entry);
    return handle;
  }

  /** Add a chunk of base64 (or UTF-8 text) to an upload (a new one without a handle); its handle. */
  put(handle: string | null, base64: string): string {
    if (!BASE64.test(base64) || base64.length % 4) throw new TypeError("a file's data must be base64 (or a Uint8Array)");
    return this.#putChunk(handle, Buffer.from(base64, "base64"));
  }

  putText(handle: string | null, text: string): string {
    return this.#putChunk(handle, Buffer.from(text, "utf8"));
  }

  #putChunk(handle: string | null, chunk: Buffer): string {
    const entry = handle === null ? undefined : this.#files.get(handle);
    if (handle !== null && !entry) throw new TypeError(`no file ${handle} in this event`);
    if ((entry?.bytes ?? 0) + chunk.length > FILE_LIMITS.bytes) throw new RangeError(`a file is ${FILE_LIMITS.bytes / 1024 / 1024} MiB at most`);
    this.#room(chunk.length);
    if (entry) { entry.chunks.push(chunk); entry.bytes += chunk.length; return handle!; }
    return this.#create({ chunks: [chunk], bytes: chunk.length });
  }

  /** Remove a temporary upload handle and return its bytes to the event's budget. */
  dropUpload(handle: string): void {
    const entry = this.#files.get(handle);
    if (!entry || entry.name !== undefined) return;
    this.#files.delete(handle);
    this.#bytes = Math.max(0, this.#bytes - entry.bytes);
  }

  add(data: Uint8Array, name: string, contentType: string, guild?: string): string {
    this.#room(data.byteLength);
    return this.#create({ chunks: [Buffer.from(data.buffer, data.byteOffset, data.byteLength)], bytes: data.byteLength, name, contentType, guild });
  }

  #entry(handle: unknown, name: string, use?: string): EventFile {
    const entry = typeof handle === "string" ? this.#files.get(handle) : undefined;
    if (!entry) throw new TypeError(`${name} is no file of this event: an image or file is used in the event that made it`);
    if (entry.guild !== undefined && use) {
      throw new TypeError(`${name} was drawn with a picture of this server (a pic_ id), so it can only be posted in this server or DMed to its members: ${use} can't take it.`);
    }
    return entry;
  }

  /** Check an upload before joining or decoding any chunks. */
  size(handle: unknown, name: string, use: string): number {
    return this.#entry(handle, name, use).bytes;
  }

  get(handle: unknown, name: string, use?: string) {
    const entry = this.#entry(handle, name, use);
    if (entry.chunks.length > 1) entry.chunks = [Buffer.concat(entry.chunks)];
    const chunk = entry.chunks[0]!;
    const data = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    return { data, name: entry.name, contentType: entry.contentType, guild: entry.guild };
  }

  /** ctx.files.read: `readChunk` bytes of a file from `at`, as base64, and its size; files over `readBytes` refused. */
  read(handle: unknown, at: unknown): { data: string; size: number } {
    const { data } = this.get(handle, "the file", "ctx.files.read");
    if (data.byteLength > EVENT_FILES.readBytes) throw new RangeError(`the file is ${(data.byteLength / 1024 / 1024).toFixed(1)} MiB; ctx.files.read takes ${EVENT_FILES.readBytes / 1024 / 1024} MiB at most (attach it, or give it to ctx.ai, by itself)`);
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 || at > data.byteLength) throw new RangeError("at must be an offset within the file");
    return { data: Buffer.from(data.buffer, data.byteOffset + at, Math.min(EVENT_FILES.readChunk, data.byteLength - at)).toString("base64"), size: data.byteLength };
  }

  /** ctx.files.info: a file's name, type and size, and a picture's format and pixels from its header. */
  info(handle: unknown) {
    const { data, name, contentType } = this.get(handle, "the file");
    const image = imageInfo(data);
    return { name: name ?? null, contentType: contentType ?? null, size: data.byteLength, ...(image ? { image } : {}) };
  }
}

/**
 * The host's side of `ctx`: each tool's arguments checked and passed on as the contract's types, nothing else. `end`
 * refuses the SQL calls that have not started, and waits for the one running (its statement deadline bounds it).
 */
function bridge(host: BotHost, event: BotEvent, transaction: { open: number; sharedOpen: number }, clock: EventClock, secrets?: EventSecrets, readOnly = false): ToolBridge & { end(): Promise<void>; recording(recording: VoiceRecording): Promise<VoiceRecording>; platformFault(): boolean } {
  // Whether a call failed on the platform's side (EventOutcome.platform): Postgres's own refusal of a statement of
  // ours, in any call, a ctx.schedule call that lost its connection (only Postgres is behind those; a ctx.fetch's
  // refused connection is the bot's to handle), or renderSvg's storage or renderer (RenderPlatformError).
  let platformFault = false;
  const files = new EventFiles();
  // A model that hasn't answered by then fails the call, not the event.
  const aiDeadline = () => clock.callEnd() - EVENT_LIMITS.aiRoomMs;
  const roblox = () => {
    if (!host.roblox) throw new Error("ctx.roblox isn't set up on this server");
    return host.roblox;
  };
  // A secret's stand-in as an HMAC key is its value, here and only here: the bot gets the digest.
  const hmacCalls = new HmacCalls(secrets ? text => secrets.key(text) : undefined);
  let body: string | undefined;
  const webhooks = () => { if (!host.webhooks) throw new Error("Webhooks are not available in preview; publish and manage them on the bot page"); return host.webhooks; };
  const own = ownAttachments(event);
  /** A message's files, by handle (the prelude uploads a file's bytes first), as their bytes. */
  const message = (value: unknown): OutgoingMessage | string => {
    if (typeof value === "string") return value;
    const given = record(value, "message");
    if (given.files === undefined) return given as OutgoingMessage;
    if (!Array.isArray(given.files)) throw new TypeError("files must be an array");
    if (given.files.length > FILE_LIMITS.files) throw new TypeError(`files has ${given.files.length} items; the limit is ${FILE_LIMITS.files}`);
    return { ...given, files: given.files.map((entry, index): OutgoingFile => {
      const at = `files[${index}]`;
      const file = record(entry, at);
      const stored = files.get(file.handle, at);
      const name = optional(file.name, `${at}.name`, string) ?? stored.name;
      if (!name) throw new TypeError(`${at} needs a name`);
      const contentType = optional(file.contentType, `${at}.contentType`, string) ?? stored.contentType;
      return { name, data: stored.data, ...(stored.guild !== undefined ? { guild: stored.guild } : {}), ...(contentType ? { contentType } : {}) };
    }) } as OutgoingMessage;
  };
  /** An image to edit: an attachment (camelRun fetches its URL) or an event's file, PNG, JPEG or WebP. */
  const imageInput = (value: unknown, at: string): NonNullable<ImageRequest["images"]>[number] => {
    const given = record(value, at);
    const contentType = optional(given.contentType, `${at}.contentType`, string);
    if (given.handle === undefined) {
      const url = attachmentUrl(given, at, own);
      if (contentType && !IMAGE_INPUT.types.includes(contentType)) throw new TypeError(`${at} is ${contentType}; images to edit are PNG, JPEG or WebP`);
      if (typeof given.size === "number" && given.size > IMAGE_INPUT.bytes) throw new TypeError(`${at} is over 25 MB, the most an image to edit may be`);
      return { url };
    }
    const stored = files.get(given.handle, at, "ctx.images.generate");
    const name = (optional(given.name, `${at}.name`, string) ?? stored.name)?.toLowerCase();
    const type = contentType ?? stored.contentType ?? (name ? Object.entries(EXTENSIONS).find(([, ext]) => name.endsWith(`.${ext}`))?.[0] : undefined);
    if (!type || !IMAGE_INPUT.types.includes(type)) throw new TypeError(`${at} is ${type ?? "of no known type"}; images to edit are PNG, JPEG or WebP (give its contentType)`);
    if (stored.data.byteLength > IMAGE_INPUT.bytes) throw new TypeError(`${at} is over 25 MB, the most an image to edit may be`);
    return { data: stored.data, contentType: type };
  };
  /** An image for ctx.ai's or an agent's model: an attachment (camelRun fetches its URL) or an event's file; the host checks its type and size. */
  const aiImage = (value: unknown, at: string, use?: string): AiImage => {
    const given = record(value, at);
    const name = optional(given.name, `${at}.name`, string), contentType = optional(given.contentType, `${at}.contentType`, string);
    if (given.handle === undefined) {
      const url = attachmentUrl(given, at, own);
      return { url, ...(name ? { name } : {}), ...(contentType ? { contentType } : {}), ...(typeof given.size === "number" ? { size: given.size } : {}) };
    }
    const stored = files.get(given.handle, at, use);
    const file = name ?? stored.name, type = contentType ?? stored.contentType;
    return { data: stored.data, ...(file ? { name: file } : {}), ...(type ? { contentType: type } : {}) };
  };
  /** Audio to transcribe: an attachment (camelRun fetches its URL), or an event's file (a recording's) as its bytes. */
  const toAudio = (value: unknown, at: string): AudioInput => {
    const given = record(value, at);
    // A recording's file that wasn't fetched into the event (too large, or recording off) says why.
    if (given.handle === undefined && typeof given.error === "string") throw new TypeError(`${at} is a recording's file that ${given.error}`);
    if (given.handle === undefined) return audioInput(given, at, own);
    const stored = files.get(given.handle, at);
    if (stored.data.byteLength > AUDIO_LIMITS.bytes) throw new TypeError(`${at} is over 25 MB, the most transcription takes`);
    const seconds = typeof given.seconds === "number" ? given.seconds : undefined;
    if (seconds !== undefined && seconds > AUDIO_LIMITS.seconds) throw new TypeError(`${at} is over 30 minutes, the most transcription takes`);
    const name = optional(given.name, `${at}.name`, string) ?? stored.name;
    return { data: stored.data, ...(name ? { name } : {}), ...(stored.contentType ? { contentType: stored.contentType } : {}), ...(seconds !== undefined ? { seconds } : {}) };
  };
  const toAudioList = (value: unknown) => {
    if (!Array.isArray(value)) throw new TypeError("audio must be an array of attachments or files");
    if (value.length > AUDIO_LIMITS.files) throw new TypeError(`audio takes at most ${AUDIO_LIMITS.files} attachments`);
    return value.map((entry, index) => toAudio(entry, `audio[${index}]`));
  };
  const recorder = () => {
    if (!host.voice) throw new Error(VOICE_OFF);
    if (!host.voice.record) throw new Error("Recording voice calls isn't available here");
    return host.voice.record;
  };
  /** A recording's files as the event's (by handle); one that doesn't fit in the event's files says so instead. */
  const withFiles = async (given: VoiceRecording): Promise<VoiceRecording> => ({
    ...given,
    files: await Promise.all(given.files.map(async file => {
      try {
        const data = await recorder().file(given.id, file.name);
        return { ...file, handle: files.add(data, file.name, file.contentType) };
      } catch (error) {
        return { ...file, error: `wasn't fetched: ${error instanceof RangeError ? error.message : errorText(error).slice(0, 200)}` };
      }
    })),
  });
  /**
   * An emoji's or sticker's image, as bytes: an event's file (by handle), or an image on Discord's CDN (an attachment,
   * a server emoji's or a message's sticker's `url`, or a custom emoji as messages write it, `<:name:id>`), fetched as
   * the bot's own ctx.fetch is. The host reads its type from the bytes.
   */
  const expressionImage = async (value: unknown): Promise<ExpressionImage> => {
    let url: string;
    if (typeof value === "string") {
      const custom = CUSTOM_EMOJI.exec(value.trim());
      if (!custom) throw new TypeError("image as text is a custom emoji as messages write it (<:name:id>); a Unicode emoji has no image to copy");
      url = emojiUrl(custom[3]!, custom[1] === "a");
    } else {
      const given = record(value, "image");
      if (given.handle !== undefined) {
        const stored = files.get(given.handle, "image", "an emoji or sticker");
        return { data: stored.data, ...(stored.contentType ? { contentType: stored.contentType } : {}) };
      }
      if (given.format === "lottie") throw new TypeError("a Lottie sticker can't be copied: only Discord's own servers have them");
      url = attachmentUrl(given, "image", own);
    }
    const response = await host.fetch(url, {});
    if (response.status !== 200 || !response.bytes) throw new TypeError(`image: Discord's CDN answered ${response.status} for ${url}`);
    return { data: response.bytes, ...(response.headers["content-type"] ? { contentType: response.headers["content-type"] } : {}) };
  };
  const aiImages = (value: unknown, use?: string) => {
    if (!Array.isArray(value)) throw new TypeError("images must be an array of attachments or files");
    return value.map((entry, index) => aiImage(entry, `images[${index}]`, use));
  };
  let made = 0;
  let rendered = 0;
  let renders: Promise<unknown> = Promise.resolve();
  const cache = new SvgPictureCache();
  function checkRenderCount() {
    if (rendered >= IMAGE_RENDER_LIMITS.perEvent) {
      throw new RangeError(`ctx.images.renderSvg / encodePng can be called at most ${IMAGE_RENDER_LIMITS.perEvent} times per event`);
    }
  }
  function queueRender<T>(signal: AbortSignal, draw: () => Promise<T>) {
    rendered++;
    const result = renders.then(() => {
      signal.throwIfAborted();
      return draw();
    });
    renders = result.catch(() => {});
    return result;
  }
  function addPng(png: RenderedPng, name: string, guild?: string) {
    if (!name) name = `image-${++made}.png`;
    const handle = files.add(png.data, name, "image/png", guild);
    return { handle, name, contentType: "image/png", size: png.data.byteLength, width: png.width, height: png.height };
  }
  // One statement at a time, in the order the bot made them (BotHost.sql): the guest sends its calls in order, and
  // each starts only once the one before it has settled, so a Promise.all keeps its order, in a transaction or out.
  let statements: Promise<unknown> = Promise.resolve();
  let ended = false;
  const serial = <T>(statement: () => Promise<T>) => {
    const result = statements.then(() => {
      if (ended) throw new Error("The handler has stopped: its SQL calls still waiting were not run");
      return statement();
    });
    statements = result.catch(() => {});
    return result;
  };
  const storage = (args: Record<string, unknown>) => args.shared === true && host.shared?.sql !== host.sql && host.shared
    ? { sql: host.shared.sql, get open() { return transaction.sharedOpen; }, set open(value: number) { transaction.sharedOpen = value; } }
    : { sql: host.sql, get open() { return transaction.open; }, set open(value: number) { transaction.open = value; } };
  const channel = (value: unknown) => optional(value, "channel", string) ?? event.channel ?? (() => { throw new TypeError("This event has no channel: pass one"); })();
  /** A refused AI call's credit metadata, by its words (they cross to the bot alone): the owner's AI used up, and when it comes back. */
  const errorLimits = new Map<string, { limit: "day"; backAt?: number }>();
  const tools: Record<(typeof TOOL_NAMES)[number], (args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>> = {
    reply: args => host.discord.reply(event, message(args.message)),
    discord_send: args => host.discord.send(string(args.channel, "channel"), message(args.message)),
    discord_edit: args => host.discord.edit(channel(args.channel), string(args.messageId, "messageId"), message(args.message)),
    discord_delete_message: args => host.discord.delete(channel(args.channel), string(args.messageId, "messageId")),
    discord_delete_any_message: args => host.discord.deleteMessage(channel(args.channel), string(args.messageId, "messageId"), record(args.options ?? {}, "options")),
    discord_delete_messages: args => {
      if (!Array.isArray(args.messageIds)) throw new TypeError("messageIds must be an array of message ids");
      return host.discord.deleteMessages(channel(args.channel), args.messageIds.map(id => string(id, "messageIds[]")), record(args.options ?? {}, "options"));
    },
    discord_dm: args => {
      const options = record(args.options ?? {}, "options");
      const guild = options.guild === undefined ? undefined : snowflake(options.guild, "guild");
      return host.discord.dm(string(args.user, "user"), message(args.message), guild === undefined ? undefined : { guild });
    },
    discord_react: args => {
      const own = "message" in event ? event.message?.id : undefined;
      const id = optional(args.messageId, "messageId", string) ?? own ?? (() => { throw new TypeError("This event has no message: pass a message id"); })();
      return host.discord.react(channel(args.channel), id, string(args.emoji, "emoji"));
    },
    // The host checks these arguments itself (src/discord/manage.ts): a preview's host takes them as the live one does.
    discord_create_thread: args => {
      const options = record(args.options ?? {}, "options");
      // A forum post's first message, its files by handle as a message's.
      return host.discord.createThread(string(args.channel, "channel"), (options.post !== undefined ? { ...options, post: message(options.post) } : options) as never);
    },
    discord_create_channel: args => host.discord.createChannel(record(args.options ?? {}, "options") as never),
    discord_add_member: args => host.discord.addMember(string(args.channel, "channel"), string(args.user, "user")),
    discord_remove_member: args => host.discord.removeMember(string(args.channel, "channel"), string(args.user, "user")),
    discord_edit_thread: args => host.discord.editThread(string(args.thread, "thread"), record(args.edit ?? {}, "edit") as never),
    discord_delete_channel: args => host.discord.deleteChannel(string(args.channel, "channel"), record(args.options ?? {}, "options")),
    discord_get_channel: args => host.discord.getChannel(string(args.channel, "channel")),
    discord_edit_channel: args => host.discord.editChannel(string(args.channel, "channel"), record(args.edit ?? {}, "edit") as never, record(args.options ?? {}, "options")),
    discord_channel_everyone: args => {
      const changes = { lock: "lockChannel", unlock: "unlockChannel", hide: "hideChannel", unhide: "unhideChannel" } as const;
      const change = changes[args.change as keyof typeof changes];
      if (!change) throw new TypeError("change must be lock, unlock, hide or unhide");
      return host.discord[change](string(args.channel, "channel"), record(args.options ?? {}, "options"));
    },
    discord_clone_channel: args => host.discord.cloneChannel(string(args.channel, "channel"), record(args.options ?? {}, "options") as never),
    discord_fetch_messages: async args => {
      const page = await host.discord.fetchMessages(string(args.channel, "channel"), record(args.options ?? {}, "options") as never);
      // Their attachments are the event's own from here on (a preview's are on our origin): taken from the host's answer
      // before it crosses to the bot, so the bot never adds one.
      for (const message of page) for (const file of message.attachments ?? []) if (typeof file.url === "string") own.add(file.url);
      return page;
    },
    discord_set_permissions: args => host.discord.setPermissions(string(args.channel, "channel"), record(args.target, "target") as never,
      args.permissions === null || args.permissions === undefined ? null : record(args.permissions, "permissions") as never, record(args.options ?? {}, "options")),
    discord_kick: args => host.discord.kick(string(args.guild, "guild"), string(args.user, "user"), record(args.options ?? {}, "options")),
    discord_ban: args => host.discord.ban(string(args.guild, "guild"), string(args.user, "user"), record(args.options ?? {}, "options") as never),
    discord_unban: args => host.discord.unban(string(args.guild, "guild"), string(args.user, "user"), record(args.options ?? {}, "options")),
    discord_timeout: args => host.discord.timeout(string(args.guild, "guild"), string(args.user, "user"), args.until as never, record(args.options ?? {}, "options")),
    discord_set_nickname: args => host.discord.setNickname(string(args.guild, "guild"), string(args.user, "user"), args.nick === null || args.nick === undefined ? null : string(args.nick, "nick"),
      record(args.options ?? {}, "options")),
    discord_add_role: args => host.discord.addRole(string(args.guild, "guild"), string(args.user, "user"), string(args.role, "role"), record(args.options ?? {}, "options")),
    discord_remove_role: args => host.discord.removeRole(string(args.guild, "guild"), string(args.user, "user"), string(args.role, "role"), record(args.options ?? {}, "options")),
    discord_create_role: args => host.discord.createRole(record(args.options ?? {}, "options") as never),
    discord_edit_role: args => host.discord.editRole(string(args.role, "role"), record(args.edit ?? {}, "edit") as never),
    discord_delete_role: args => host.discord.deleteRole(string(args.role, "role")),
    discord_list_roles: args => host.discord.listRoles(string(args.guild, "guild")),
    discord_bot_role: args => host.discord.botRole(optional(args.guild, "guild", string)),
    discord_get_role: args => host.discord.getRole(optional(args.guild, "guild", string), string(args.role, "role")),
    discord_fetch_member: args => host.discord.fetchMember(string(args.guild, "guild"), string(args.user, "user")),
    discord_member_permissions: args => host.discord.memberPermissions(string(args.guild, "guild"), string(args.user, "user"), optional(args.channel, "channel", string) ?? null),
    discord_list_channels: args => host.discord.listChannels(optional(args.guild, "guild", string) ?? null),
    // Without a server, the host takes the event's (or the bot's only one).
    discord_get_server: args => host.discord.getServer(optional(args.guild, "guild", string) ?? null),
    discord_list_members: args => host.discord.listMembers(optional(args.guild, "guild", string) ?? null, record(args.options ?? {}, "options")),
    discord_get_presence: args => host.discord.getPresence(string(args.user, "user"), optional(args.guild, "guild", string) ?? null),
    discord_list_invites: args => host.discord.listInvites(optional(args.guild, "guild", string) ?? null),
    discord_fetch_audit_log: args => host.discord.fetchAuditLog(optional(args.guild, "guild", string) ?? null, record(args.options ?? {}, "options")),
    // The host checks these itself (src/discord/host.ts): a token never crosses to the bot.
    discord_authorize_link: args => host.discord.authorizeLink(record(args.options ?? {}, "options")),
    discord_move_member: args => host.discord.moveMember(string(args.guild, "guild"), string(args.user, "user"), optional(args.channel, "channel", string) ?? null, record(args.options ?? {}, "options")),
    discord_leave_server: args => host.discord.leaveServer(string(args.guild, "guild")),
    discord_set_server_commands: args => host.discord.setServerCommands(args.commands as never),
    discord_set_server_forms: args => host.discord.setServerForms(args.forms as never),
    discord_add_to_server: args => host.discord.addToServer(string(args.guild, "guild"), string(args.user, "user"), record(args.options ?? {}, "options")),
    discord_pin: args => host.discord.pin(channel(args.channel), string(args.messageId, "messageId"), record(args.options ?? {}, "options")),
    discord_unpin: args => host.discord.unpin(channel(args.channel), string(args.messageId, "messageId"), record(args.options ?? {}, "options")),
    discord_list_pins: async args => {
      const page = await host.discord.listPins(channel(args.channel), record(args.options ?? {}, "options"));
      // Their attachments are the event's own from here on, as fetchMessages' are.
      for (const message of page) for (const file of message.attachments ?? []) if (typeof file.url === "string") own.add(file.url);
      return page;
    },
    // An emoji's or sticker's image crosses as bytes (expressionImage); the host checks the rest.
    discord_list_emojis: args => host.discord.listEmojis(optional(args.guild, "guild", string) ?? null),
    discord_create_emoji: async args => {
      const options = record(args.options, "options");
      return host.discord.createEmoji({ ...options, image: await expressionImage(options.image) } as never);
    },
    discord_delete_emoji: args => host.discord.deleteEmoji(string(args.emoji, "emoji"), record(args.options ?? {}, "options")),
    discord_list_stickers: args => host.discord.listStickers(optional(args.guild, "guild", string) ?? null),
    discord_create_sticker: async args => {
      const options = record(args.options, "options");
      return host.discord.createSticker({ ...options, image: await expressionImage(options.image) } as never);
    },
    discord_delete_sticker: args => host.discord.deleteSticker(string(args.sticker, "sticker"), record(args.options ?? {}, "options")),
    discord_list_events: args => host.discord.listScheduledEvents(optional(args.guild, "guild", string) ?? null),
    discord_create_event: args => host.discord.createScheduledEvent(record(args.options, "options") as never),
    discord_edit_event: args => host.discord.editScheduledEvent(string(args.event, "event"), record(args.edit, "edit") as never),
    discord_delete_event: args => host.discord.deleteScheduledEvent(string(args.event, "event")),
    sql_exec: args => {
      const sql = string(args.sql, "sql"), params = sqlParams(args.params);
      return serial(() => storage(args).sql.exec(sql, params));
    },
    sql_query: args => {
      const sql = string(args.sql, "sql"), params = sqlParams(args.params);
      return serial(async () => (await storage(args).sql.query(sql, params)).map(encodeRow));
    },
    sql_batch: args => {
      if (!Array.isArray(args.statements)) throw new TypeError("statements must be an array");
      if (args.statements.length > 500) throw new RangeError("ctx.sql.batch takes at most 500 statements per call");
      const statements = args.statements.map((entry, index) => {
        const item = record(entry, `statements[${index}]`);
        return {
          sql: string(item.sql, `statements[${index}].sql`),
          params: item.params === undefined ? [] : sqlParams(item.params),
        };
      });
      return serial(async () => {
        const target = storage(args);
        if (target.sql.batch) {
          const results = await target.sql.batch(statements);
          return results.map(entry => ({
            rows: entry.rows.map(encodeRow),
            changes: entry.changes,
            lastInsertRowid: entry.lastInsertRowid,
          }));
        }
        if (!statements.length) return [];
        const depth = (await target.sql.begin()) ?? target.open + 1;
        target.open = depth;
        try {
          const out: Array<{ rows: Record<string, unknown>[]; changes: number; lastInsertRowid: number | null }> = [];
          for (const stmt of statements) {
            const stripped = stmt.sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/, "").trim();
            const isRead = /^(?:SELECT|VALUES|PRAGMA|EXPLAIN)\b/i.test(stripped)
              || (/^WITH\b/i.test(stripped) && !/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(stripped));
            if (isRead) {
              const rows = await target.sql.query(stmt.sql, stmt.params);
              out.push({ rows: rows.map(encodeRow), changes: 0, lastInsertRowid: null });
            } else {
              const res = await target.sql.exec(stmt.sql, stmt.params);
              out.push({ rows: [], changes: res.changes, lastInsertRowid: res.lastInsertRowid });
            }
          }
          await target.sql.commit(depth);
          target.open = depth - 1;
          return out;
        } catch (error) {
          target.open = Math.min(target.open, depth - 1);
          await target.sql.rollback(depth).catch(() => {});
          throw error;
        }
      });
    },
    // Transactions nest (savepoints), each named by its depth: `open` is the innermost's, so a handler stopped inside
    // them rolls back each.
    sql_begin: args => serial(async () => { const target = storage(args); const depth = (await target.sql.begin()) ?? target.open + 1; target.open = depth; return depth; }),
    sql_commit: args => serial(async () => { const target = storage(args); const depth = depthOf(args, target.open); await target.sql.commit(depth); target.open = depth - 1; }),
    sql_rollback: args => serial(async () => { const target = storage(args); const depth = depthOf(args, target.open); target.open = Math.min(target.open, depth - 1); await target.sql.rollback(depth); }),
    games_status: args => host.games.status(record(args.options, "options") as never),
    fetch: async args => {
      const init = optional(args.init, "init", record) ?? {};
      const headers = optional(init.headers, "headers", record);
      if (headers && !Object.values(headers).every(value => typeof value === "string")) throw new TypeError("headers must be strings");
      const method = optional(init.method, "method", string), given = optional(init.body, "body", string);
      // The bot's own URL (its stand-ins, not their values) names a file it fetched.
      const url = string(args.url, "url");
      const asked = { url, ...(headers ? { headers: headers as Record<string, string> } : {}), ...(given !== undefined ? { body: given } : {}) };
      // ctx.secrets' stand-ins become their values here, on the way out (src/runtime/secrets.ts).
      const request = secrets ? await secrets.fill(asked) : asked;
      const { body } = request;
      let response: Awaited<ReturnType<BotHost["fetch"]>>;
      // A file it gets is kept as the event's: no bigger than what is left of their room.
      try { response = await host.fetch(request.url, { ...(method ? { method } : {}), ...(request.headers ? { headers: request.headers } : {}), ...(body !== undefined ? { body } : {}), maxBytes: files.room }); }
      catch (error) {
        if (!secrets?.opened) throw error;
        throw new Error(secrets.hide(errorText(error)));
      }
      // A value an API echoes back never reaches the bot.
      if (secrets?.opened) response = {
        ...response,
        body: secrets.hide(response.body),
        headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key, secrets.hide(value)])),
        ...(response.bytes ? { bytes: secrets.hideBytes(response.bytes) } : {}),
      };
      // ctx.files reads an attachment as a file, even text.
      if (!response.bytes && args.file !== true) return { status: response.status, headers: response.headers, body: response.body };
      // A picture or other file stays here, as a file of the event: the bot sends it, or gives it to ctx.ai, by handle.
      const bytes = response.bytes ?? Buffer.from(response.body);
      const contentType = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() || (response.bytes ? "application/octet-stream" : "text/plain");
      const name = fetchedName(url, contentType);
      return { status: response.status, headers: response.headers, body: "", file: { handle: files.add(bytes, name, contentType), name, contentType, size: bytes.byteLength } };
    },
    error_info: async args => errorLimits.get(string(args.message, "message")) ?? {},
    ai: args => {
      const messages = optional(args.messages, "messages", value => {
        if (!Array.isArray(value) || !value.every(entry => (entry?.role === "user" || entry?.role === "assistant") && typeof entry.content === "string")) throw new TypeError("messages must be { role: \"user\" | \"assistant\", content: string }[]");
        return value.map(entry => ({ role: entry.role as "user" | "assistant", content: entry.content as string }));
      });
      const prompt = optional(args.prompt, "prompt", string), system = optional(args.system, "system", string), model = optional(args.model, "model", string);
      const audio = optional(args.audio, "audio", toAudioList);
      const images = optional(args.images, "images", value => aiImages(value));
      // Images alone reach the host, which says what they need with them.
      if (prompt === undefined && !messages && !audio?.length && !images?.length) throw new TypeError("ctx.ai takes a prompt, messages or audio");
      return host.ai({
        ...(prompt !== undefined ? { prompt } : {}), ...(messages ? { messages } : {}), ...(system !== undefined ? { system } : {}), ...(model ? { model } : {}),
        ...(args.json === true ? { json: true } : {}), ...(audio?.length ? { audio } : {}), ...(images?.length ? { images } : {}),
      }, { deadline: aiDeadline() });
    },
    transcribe: args => {
      const options = optional(args.options, "options", record) ?? {};
      const language = optional(options.language, "language", string), prompt = optional(options.prompt, "prompt", string);
      return host.transcribe(toAudio(args.audio, "the attachment"), { ...(language ? { language } : {}), ...(prompt ? { prompt } : {}) });
    },
    // As ctx.ai's: it gives up in time for the handler to answer.
    decide: args => host.decide(decisionRequest(args.request), { deadline: aiDeadline() }),
    // A webhook's text, read in parts: escaped as JSON, control characters could take it past the code's limit.
    webhook_body: async args => {
      body ??= event.kind === "webhook" ? Buffer.from(event.rawBody, "base64").toString("utf8").replace(/\u0000/g, "\ufffd") : undefined;
      const offset = args.offset;
      if (body === undefined || !Number.isInteger(offset) || (offset as number) < 0 || (offset as number) > body.length) throw new TypeError("Invalid webhook body offset");
      return body.slice(offset as number, (offset as number) + WEBHOOK_BODY_PART);
    },
    webhook_create: args => webhooks().create(string(args.name, "name")),
    webhook_list: async () => webhooks().list(),
    webhook_rotate: args => webhooks().rotate(string(args.name, "name")),
    webhook_remove: args => webhooks().remove(string(args.name, "name")),
    crypto_hmac: args => hmacCalls.call(args),
    crypto_equal: async args => safeEqual(args.a, args.b),
    feeds_watch: args => { if (!host.feeds) throw new Error("Feeds are not available here"); return host.feeds.watch(string(args.url, "url"), optional(args.name, "name", string)); },
    feeds_unwatch: args => { if (!host.feeds) throw new Error("Feeds are not available here"); return host.feeds.unwatch(string(args.url, "url")); },
    feeds_list: () => { if (!host.feeds) throw new Error("Feeds are not available here"); return host.feeds.list(); },
    feeds_read: args => { if (!host.feeds) throw new Error("Feeds are not available here"); return host.feeds.read(string(args.url, "url")); },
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
      const audio = optional(options.audio, "audio", toAudioList);
      // As ctx.ai's: the host checks them, and what they need with them.
      const images = optional(options.images, "images", value => aiImages(value, "ctx.agent().send"));
      return host.agent.send(agentName(args.name), string(args.key, "key"), string(args.text, "text"), {
        ...(stream ? { stream } : {}), ...(user ? { user } : {}), ...(maxUsd !== undefined ? { maxUsd } : {}), ...(data ? { data } : {}), ...(audio?.length ? { audio } : {}),
        ...(images?.length ? { images } : {}),
      });
    },
    file_put: async args => args.text !== undefined
      ? files.putText(optional(args.handle, "handle", string) ?? null, string(args.text, "text"))
      : files.put(optional(args.handle, "handle", string) ?? null, string(args.data, "data")),
    file_read: async args => files.read(args.handle, args.at ?? 0),
    file_info: async args => files.info(args.handle),
    images_generate: async args => {
      const prompt = string(args.prompt, "prompt");
      if (!prompt.trim()) throw new TypeError("prompt must not be empty");
      if (prompt.length > 32_000) throw new TypeError("prompt is 32,000 characters at most");
      const size = optional(args.size, "size", string), quality = optional(args.quality, "quality", string);
      if (size && !(IMAGE_OPTIONS.size as readonly string[]).includes(size)) throw new TypeError(`size must be ${IMAGE_OPTIONS.size.join(", ")}`);
      if (quality && !(IMAGE_OPTIONS.quality as readonly string[]).includes(quality)) throw new TypeError(`quality must be ${IMAGE_OPTIONS.quality.join(", ")}`);
      const images = optional(args.images, "images", value => {
        if (!Array.isArray(value)) throw new TypeError("images must be an array of attachments or files");
        if (value.length > IMAGE_INPUT.images) throw new TypeError(`images takes at most ${IMAGE_INPUT.images}`);
        return value.map((entry, index) => imageInput(entry, `images[${index}]`));
      });
      // As ctx.ai's: it gives up in time for the handler to answer.
      const image = await host.images.generate({
        prompt, ...(size ? { size: size as ImageRequest["size"] } : {}), ...(quality ? { quality: quality as ImageRequest["quality"] } : {}), ...(images?.length ? { images } : {}),
      }, { deadline: aiDeadline() });
      const name = `image-${++made}.${EXTENSIONS[image.contentType] ?? "png"}`;
      return { handle: files.add(image.data, name, image.contentType), name, contentType: image.contentType, size: image.data.byteLength, width: image.width, height: image.height };
    },
    images_render_svg: async (args, signal) => {
      try {
        checkRenderCount();
        const given = optional(args.options, "options", record) ?? {};
        const options = checkRenderOptions({
          width: given.width ?? undefined, height: given.height ?? undefined, background: given.background ?? undefined,
        });
        const name = normalizePngName(given.name, "");
        const upload = optional(args.handle, "handle", string);
        if (upload !== undefined) checkSvgBytes(files.size(upload, "svg", "ctx.images.renderSvg"));
        const input = upload === undefined ? string(args.svg, "svg") : undefined;
        return await queueRender(signal, async () => {
          let svg = input;
          if (upload !== undefined) {
            // A direct file_put could have appended a chunk while this render waited.
            checkSvgBytes(files.size(upload, "svg", "ctx.images.renderSvg"));
            const { data } = files.get(upload, "svg");
            svg = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
          }
          const resolved = await resolveSvgPictures(svg, host.images, { bot: event.bot, cache, signal });
          const png = await renderSvgToPng(resolved.svg as string, options, {
            maxSvgBytes: IMAGE_RENDER_LIMITS.svgBytes + resolved.addedBytes, pictures: resolved.pictures, signal,
          });
          signal.throwIfAborted();
          return addPng(png, name, resolved.server ? event.guild ?? "" : undefined);
        });
      } finally {
        if (typeof args.handle === "string") files.dropUpload(args.handle);
      }
    },
    images_encode_png: async (args, signal) => {
      try {
        checkRenderCount();
        const upload = string(args.handle, "rgba");
        files.size(upload, "rgba", "ctx.images.encodePng");
        const name = normalizePngName(args.name, "");
        return await queueRender(signal, async () => {
          const { data } = files.get(upload, "rgba");
          const png = await encodeRgbaToPng(data, args.width, args.height);
          signal.throwIfAborted();
          return addPng(png, name);
        });
      } finally {
        if (typeof args.handle === "string") files.dropUpload(args.handle);
      }
    },
    // Listening in voice (the manifest's `listen`): the host checks the channel and the manifest.
    // ctx.roblox: ids and names are checked by the host (src/app/roblox.ts), which says what it wants.
    roblox_user: async args => roblox().user(args.user as never),
    roblox_users: async args => roblox().users(args.ids as never),
    roblox_avatar: async args => roblox().avatar(args.user as never, record(args.options ?? {}, "options")),
    roblox_groups: async args => roblox().groups(args.user as never),
    roblox_group: async args => roblox().group(args.group as never),
    roblox_game: async args => roblox().game(args.game as never, record(args.options ?? {}, "options")),
    roblox_linked: async args => roblox().linked(string(args.user, "user")),
    roblox_link_url: async () => roblox().linkUrl(),
    // One part of an ER:LC server's state (the whole is one read, kept 5 s), so the bridge carries only what was asked.
    roblox_erlc: async args => {
      const parts = { server: "server", players: "players", queue: "queue", staff: "staff", vehicles: "vehicles", logs: "logs" } as const;
      const part = parts[args.part as keyof typeof parts];
      if (!part) throw new TypeError("part must be server, players, queue, staff, vehicles or logs");
      const snapshot = await roblox().erlc(optional(args.secret, "secret", string) ?? null);
      return part === "server" ? { id: snapshot.id, ...snapshot.server } : snapshot[part];
    },
    roblox_erlc_command: async args => {
      const options = record(args.options ?? {}, "options");
      return roblox().erlcCommand(optional(args.secret, "secret", string) ?? null, string(args.command, "command"), {
        ...(options.reason !== undefined ? { reason: options.reason as string } : {}),
        ...(options.guild !== undefined && options.guild !== null ? { guild: string(options.guild, "guild") } : {}),
      });
    },
    roblox_set_rank: async args => {
      const options = record(args.options ?? {}, "options");
      return roblox().setRank(args.group as never, args.user as never, args.role as never, {
        ...(options.reason !== undefined ? { reason: options.reason as string } : {}), ...(options.secret !== undefined ? { secret: options.secret as string } : {}),
        ...(options.guild !== undefined && options.guild !== null ? { guild: string(options.guild, "guild") } : {}),
      });
    },
    voice_join: async args => {
      if (!host.voice) throw new Error(VOICE_OFF);
      // Its options are checked by the host, which knows the voices and limits.
      return host.voice.join(optional(args.channel, "channel", string) ?? null, args.options);
    },
    voice_channel_of: async args => {
      if (!host.voice) throw new Error(VOICE_OFF);
      return host.voice.channelOf(string(args.user, "user"), optional(args.guild, "guild", string) ?? null);
    },
    voice_list: async () => {
      if (!host.voice) throw new Error(VOICE_OFF);
      return host.voice.list();
    },
    voice_leave: async args => {
      if (!host.voice) throw new Error(VOICE_OFF);
      return host.voice.leave(optional(args.guild, "guild", string) ?? null);
    },
    // ctx.voice.converse, removed with realtime voice (bundle's removedVoiceCalls): a released bot's code that still
    // calls it is told what to do instead.
    voice_removed: async () => {
      const [said] = removedVoiceCalls("voice.converse(");
      throw new Error(said!);
    },
    // Words said and speaking up in its call (the host checks that it talks there).
    voice_say: async args => {
      if (!host.voice) throw new Error(VOICE_OFF);
      const text = string(args.text, "text");
      if (!text.trim()) throw new TypeError("text must say something");
      if (text.length > VOICE_OUTPUT.sayChars) throw new TypeError(`text is ${text.length} characters; ctx.voice.say takes ${VOICE_OUTPUT.sayChars} at most`);
      const options = optional(args.options, "options", value => record(value, "options")) ?? {};
      return host.voice.say(text, { guild: optional(options.guild, "options.guild", string) ?? null, ...(options.interrupt === true ? { interrupt: true } : {}) });
    },
    voice_prompt: async args => {
      if (!host.voice) throw new Error(VOICE_OFF);
      const instructions = string(args.instructions, "instructions");
      if (!instructions.trim()) throw new TypeError("instructions must say something");
      if (instructions.length > VOICE_OUTPUT.promptChars) throw new TypeError(`instructions are ${instructions.length} characters; ctx.voice.prompt takes ${VOICE_OUTPUT.promptChars} at most`);
      const options = optional(args.options, "options", value => record(value, "options")) ?? {};
      return host.voice.prompt(instructions, { guild: optional(options.guild, "options.guild", string) ?? null, ...(options.interrupt === true ? { interrupt: true } : {}) });
    },
    // Audio played in its call: an https URL (a string, or an attachment's), or a file of this event (bytes).
    voice_play: async args => {
      if (!host.voice) throw new Error(VOICE_OFF);
      const options = optional(args.options, "options", value => record(value, "options")) ?? {};
      const volume = optional(options.volume, "options.volume", value => {
        if (typeof value !== "number" || !(value >= 0 && value <= 1)) throw new TypeError("options.volume must be a number from 0 to 1");
        return value;
      });
      const title = optional(options.title, "options.title", string)?.slice(0, 200);
      return host.voice.play(audioSource(args.source, files), {
        guild: optional(options.guild, "options.guild", string) ?? null, ...(title ? { title } : {}), ...(options.next === true ? { next: true } : {}), ...(volume !== undefined ? { volume } : {}),
      });
    },
    voice_audio: async args => {
      if (!host.voice) throw new Error(VOICE_OFF);
      const action = optional(args.action, "action", string);
      if (action !== undefined && !["pause", "resume", "skip", "stop", "volume", "state"].includes(action)) throw new TypeError("action must be pause, resume, skip, stop or volume");
      const volume = optional(args.volume, "volume", value => {
        if (typeof value !== "number" || !(value >= 0 && value <= 1)) throw new TypeError("volume must be a number from 0 to 1");
        return value;
      });
      return host.voice.audio({
        guild: optional(args.guild, "guild", string) ?? null,
        ...(action === "pause" || action === "resume" || action === "skip" || action === "stop" ? { action } : {}), ...(volume !== undefined ? { volume } : {}),
      });
    },
    voice_stop: async args => {
      if (!host.voice) throw new Error(VOICE_OFF);
      return host.voice.stop(optional(args.guild, "guild", string) ?? null);
    },
    // Recording its call (`recordVoice`): the host checks the manifest, the call and the options; the files it gives
    // back are the event's.
    voice_record_start: async args => {
      const options = optional(args.options, "options", record) ?? {};
      return recorder().start(optional(options.guild, "guild", string) ?? null, options);
    },
    voice_record_stop: async args => withFiles(await recorder().stop(optional(args.guild, "guild", string) ?? null)),
    voice_record_get: async args => withFiles(await recorder().get(string(args.id, "id"))),
    voice_record_delete: async args => recorder().delete(string(args.id, "id")),
    // The host checks logins and options (src/app/twitch.ts).
    twitch_channel: async args => twitchOf(host).channel(string(args.login, "login")),
    twitch_stream: async args => twitchOf(host).stream(string(args.login, "login")),
    twitch_clips: async args => twitchOf(host).clips(string(args.login, "login"), record(args.options ?? {}, "options")),
    twitch_videos: async args => twitchOf(host).videos(string(args.login, "login"), record(args.options ?? {}, "options")),
    twitch_follow: async args => twitchOf(host).follow(string(args.login, "login")),
    twitch_unfollow: async args => twitchOf(host).unfollow(string(args.login, "login")),
    twitch_following: async () => twitchOf(host).following(),
    agent_stop: args => host.agent.stop(agentName(args.name), string(args.key, "key")),
    agent_reset: args => host.agent.reset(agentName(args.name), string(args.key, "key")),
  };
  return {
    names: [...TOOL_NAMES],
    async call(name, args, signal) {
      // These calls give the same specific refusal through ctx and a direct bridge call, including data handlers.
      if (name === "discord_set_server_commands") serverCommandCaller(event, "setServerCommands");
      if (name === "discord_set_server_forms") serverCommandCaller(event, "setServerForms");
      // A page's data handler reads: anything else is refused here, before the host sees it, whether the bot called it
      // through ctx or the sandbox's `tools` directly. SQL writes are refused by BotShardDO too (readOnly).
      if (readOnly && !READ_TOOLS.has(name)) throw new Error(`${CTX_OF[name] ?? name}: ${READ_ONLY_REFUSAL}`);
      // The host's errors reach the bot as their message alone.
      const call = () => tools[name as keyof typeof tools](args, signal) as Promise<unknown>;
      try { return (await (waits(name) ? clock.slow(call) : call())) ?? null; }
      catch (error) {
        const message = errorText(error).slice(0, 2000);
        if (error instanceof RenderPlatformError || postgresError(error) || (name.startsWith("schedule_") && connectionLost(error))) platformFault = true;
        if (error instanceof HostError && error.limit === "day") errorLimits.set(message, { limit: "day", ...(error.backAt !== undefined ? { backAt: error.backAt } : {}) });
        else errorLimits.delete(message);
        throw new Error(message);
      }
    },
    async end() {
      ended = true;
      await statements;
    },
    recording: withFiles,
    platformFault: () => platformFault,
  };
}
