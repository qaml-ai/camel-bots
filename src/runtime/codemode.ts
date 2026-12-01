// vendored from qaml-ai/run@4e0f1fa5585d1ae9368dc4898f00cc5a3f6e709f, keep in sync (changes marked "camel-bots:")
// (src/codemode.ts's executeCode and its guest checks, and src/limits.ts's SANDBOX_LIMITS; without tool search, fs,
// CodeGate or tool schemas: a bot's tools are the runtime's own, and their arguments are checked by name in run.ts)
import { Rpc, errorText, type WireMessage } from "./rpc.ts";
import { workerdExec } from "./workerd-local.ts";

export const SANDBOX_LIMITS = Object.freeze({
  /** One execution's guest heap limit. */
  heapBytes: 128 * 1024 * 1024,
  /** One execution's CPU limit. */
  cpuMs: 2_000, maxCpuMs: 30_000,
  timeoutMs: 30_000, maxTimeoutMs: 120_000, outputCharacters: 32_000, maxOutputCharacters: 128_000,
  /** Code, as the sandbox gets it: a bot's bundle with the runtime's prelude. */
  codeCharacters: 1_500_000,
  /** camel-bots: 1,000 (camelRun's is 256). */
  toolCalls: 1_000,
  concurrentTools: 32,
  argumentBytes: 128 * 1024,
  resultBytes: 1024 * 1024,
  /**
   * camel-bots: 56 MiB (camelRun's is 8): a message's files (24 MiB) cross as base64, in chunks (run.ts's file_put), and
   * a file read into code (8 MiB, ctx.files.read) comes back the same way.
   */
  totalToolBytes: 56 * 1024 * 1024,
  outputEvents: 1024,
});

export function jsonWithinLimit(value: unknown, maxBytes: number, label: string): string {
  const json = JSON.stringify(value);
  if (json === undefined || Buffer.byteLength(json) > maxBytes) throw new Error(`${label} exceeds JSON size limit`);
  return json;
}

/** The tools code may call (`tools.<name>(args)`), answered by `call`. */
export interface ToolBridge {
  names: string[];
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

/** One execution's link to its guest sandbox (`WorkerdExec`). */
export interface Guest {
  /** Whether the execution has started, rather than waiting in a queue. */
  readonly dispatched: boolean;
  send(message: WireMessage): void;
  /** Messages from the guest, unvalidated; `onClose` when the connection goes away first. */
  listen(onMessage: (message: unknown) => void, onClose: (reason: string) => void): void;
  /** Cancel the guest and release its slot. */
  end(): void;
}

/** Where code runs: each execution opens a guest and talks to it over its wire. */
export interface CodeExecutor {
  open(): Guest;
  close?(): void;
}

/** Tool calls, output events and the answer: more than this from one execution means the sandbox is misbehaving. */
const GUEST_MESSAGE_LIMIT = SANDBOX_LIMITS.toolCalls + SANDBOX_LIMITS.outputEvents + 8;

/**
 * Everything a guest sends is untrusted: the guest sandbox could be compromised.
 * Keep only the checked fields of the messages a guest may send.
 */
function guestMessage(value: any): WireMessage {
  const id = value?.id;
  const validId = typeof id === "string" && id.length <= 64;
  if (value?.type === "request" && validId && value.method === "tool" && typeof value.params?.name === "string") {
    return { type: "request", id, method: "tool", params: { name: value.params.name, args: value.params.args } };
  }
  if (value?.type === "response" && validId) {
    if (value.error === undefined) return { type: "response", id, result: value.result };
    if (typeof value.error === "string") return { type: "response", id, error: value.error.slice(0, 4096) };
  }
  if (value?.type === "event" && value.event?.type === "output" && typeof value.event.text === "string") {
    return { type: "event", event: { type: "output", text: value.event.text } };
  }
  if (value?.type === "event" && (value.event?.type === "queued" || value.event?.type === "started")) {
    return { type: "event", event: { type: value.event.type } };
  }
  throw new Error("Codemode sandbox sent an invalid message");
}

/** Where in an execution's output its return value is (absent when cut entirely), whether it was rendered as JSON, and whether it was cut. */
export type Returned = { index?: number; json: boolean; truncated: boolean };

/** What an execution printed, in order (its return value included), what it returned, and the guest's CPU time (as the sandbox reports it). */
export type CodeResult = { output: string[]; truncated: boolean; returned?: Returned; cpuMs?: number; sqlWrote?: boolean; deliveryRecorded?: boolean; alreadyDelivered?: boolean; databaseSizeBytes?: number };

function guestResult(value: any, maxOutputCharacters: number): CodeResult {
  const output = value?.output;
  const returned = value?.returned;
  if (!Array.isArray(output) || typeof value.truncated !== "boolean" || output.length > SANDBOX_LIMITS.outputEvents ||
    !output.every(part => typeof part === "string") || output.reduce((total, part) => total + part.length, 0) > maxOutputCharacters ||
    (returned !== undefined && (typeof returned?.json !== "boolean" || typeof returned.truncated !== "boolean" ||
      (returned.index !== undefined && !(Number.isInteger(returned.index) && returned.index >= 0 && returned.index < output.length))))) {
    throw new Error("Codemode sandbox returned an invalid result");
  }
  const cpuMs = Number.isSafeInteger(value.cpuMs) && value.cpuMs >= 0 ? value.cpuMs as number : undefined;
  const sqlWrote = value.sqlWrote === true ? true : undefined;
  const deliveryRecorded = value.deliveryRecorded === true ? true : undefined;
  const alreadyDelivered = value.alreadyDelivered === true ? true : undefined;
  const databaseSizeBytes = Number.isSafeInteger(value.databaseSizeBytes) && value.databaseSizeBytes >= 0 ? value.databaseSizeBytes as number : undefined;
  return { output, truncated: value.truncated, ...(returned ? { returned: { ...(returned.index !== undefined ? { index: returned.index } : {}), json: returned.json, truncated: returned.truncated } } : {}), ...(cpuMs !== undefined ? { cpuMs } : {}), ...(sqlWrote ? { sqlWrote } : {}), ...(deliveryRecorded ? { deliveryRecorded } : {}), ...(alreadyDelivered ? { alreadyDelivered } : {}), ...(databaseSizeBytes !== undefined ? { databaseSizeBytes } : {}) };
}

export async function executeCode(options: {
  code: string; bridge: ToolBridge; signal?: AbortSignal;
  timeoutMs?: number; cpuMs?: number; maxOutputCharacters?: number;
  /** When the time is up, if it can be later than `timeoutMs`, asked again when it passes (epoch ms); never past `maxTimeoutMs`. */
  until?: () => number; maxTimeoutMs?: number;
  onEvent?: (event: { type: "output"; text: string }) => void;
  /** Fired when `BotShardDO` queues this execution behind an active per-bot turn lock. */
  onQueued?: () => void;
  /** Fired when `BotShardDO` acquires the per-bot turn lock and begins executing user code. */
  onStarted?: () => void;
  /** Where to run: by default this process's workerd runner (`workerdExec`). */
  pool?: CodeExecutor;
}): Promise<CodeResult> {
  const timeoutMs = options.timeoutMs ?? SANDBOX_LIMITS.timeoutMs;
  const maxTimeoutMs = Math.max(timeoutMs, options.maxTimeoutMs ?? timeoutMs);
  const cpuMs = options.cpuMs ?? SANDBOX_LIMITS.cpuMs;
  const maxOutputCharacters = options.maxOutputCharacters ?? SANDBOX_LIMITS.outputCharacters;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || maxTimeoutMs > SANDBOX_LIMITS.maxTimeoutMs) throw new Error(`timeoutMs must be 1..${SANDBOX_LIMITS.maxTimeoutMs}`);
  if (!Number.isInteger(cpuMs) || cpuMs < 1 || cpuMs > SANDBOX_LIMITS.maxCpuMs) throw new Error(`cpuMs must be 1..${SANDBOX_LIMITS.maxCpuMs}`);
  if (!Number.isInteger(maxOutputCharacters) || maxOutputCharacters < 1 || maxOutputCharacters > SANDBOX_LIMITS.maxOutputCharacters) throw new Error(`maxOutputCharacters must be 1..${SANDBOX_LIMITS.maxOutputCharacters}`);
  if (typeof options.code !== "string" || options.code.length > SANDBOX_LIMITS.codeCharacters) throw new Error("Invalid or oversized code");
  let started = performance.now();
  const pool = options.pool ?? workerdExec();
  // Tool calls still running, by name: a timeout while one runs names it.
  const pending = new Map<string, number>();
  const timedOut = () => {
    const waiting = [...pending.keys()];
    return `Codemode timed out after ${timeoutMs}ms${waiting.length ? ` while ${waiting.slice(0, 3).join(", ")} ${waiting.length === 1 ? "was" : "were"} still running` : ""}; external side effects may have completed`;
  };
  const controller = new AbortController();
  let guest: Guest | undefined;
  let rpc: Rpc | undefined;
  const stop = (reason: string) => {
    if (controller.signal.aborted) return;
    controller.abort(new Error(reason));
    rpc?.close(reason);
    guest?.end();
  };
  const abort = () => stop("Codemode aborted; any external tool side effects may already have completed");
  const waiting = () => `Codemode timed out after ${timeoutMs}ms waiting for a sandbox worker`;
  const expire = () => {
    const left = options.until ? options.until() - Date.now() : 0;
    if (left <= 0) return stop(guest?.dispatched ? timedOut() : waiting());
    timer = setTimeout(expire, Math.max(left, 50));
  };
  let timer = setTimeout(expire, timeoutMs);
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    controller.signal.throwIfAborted();
    guest = pool.open();
    controller.signal.throwIfAborted();
    const link = guest;
    const channel = rpc = new Rpc(message => link.send(message));
    let received = 0;
    link.listen(message => {
      if (++received > GUEST_MESSAGE_LIMIT) return stop("Codemode sandbox sent too many messages");
      let checked: WireMessage;
      try { checked = guestMessage(message); }
      catch (error) { return stop(errorText(error)); }
      void channel.receive(checked);
    }, stop);
    // The worker bounds output too; this side holds the same line in case it does not.
    let remaining = maxOutputCharacters;
    let events = 0;
    let startedExecution = false;
    channel.onEvent = event => {
      if (event.type === "queued") {
        if (!startedExecution) options.onQueued?.();
        return;
      }
      if (event.type === "started") {
        if (startedExecution || controller.signal.aborted) return;
        startedExecution = true;
        started = performance.now();
        options.onStarted?.();
        clearTimeout(timer);
        const nextMs = options.until ? Math.max(1, options.until() - Date.now()) : timeoutMs;
        timer = setTimeout(expire, nextMs);
        return;
      }
      const text = event.text.slice(0, remaining);
      if (!text || ++events > SANDBOX_LIMITS.outputEvents) return;
      remaining -= text.length;
      options.onEvent?.({ type: "output", text });
    };
    let calls = 0;
    let inflight = 0;
    let transferred = 0;
    channel.handler = async (method, params) => {
      if (method !== "tool" || !options.bridge.names.includes(params.name)) throw new Error("Unknown tool");
      if (!params.args || typeof params.args !== "object" || Array.isArray(params.args)) throw new Error("Tool arguments must be a JSON object");
      const bytes = Buffer.byteLength(jsonWithinLimit(params.args, SANDBOX_LIMITS.argumentBytes, "Tool arguments"));
      if (++calls > SANDBOX_LIMITS.toolCalls) throw new Error("Codemode tool call limit exceeded");
      if (inflight >= SANDBOX_LIMITS.concurrentTools) throw new Error("Too many concurrent tool calls");
      transferred += bytes;
      if (transferred > SANDBOX_LIMITS.totalToolBytes) throw new Error("Codemode transfer limit exceeded");
      controller.signal.throwIfAborted();
      inflight++;
      const name: string = params.name;
      pending.set(name, (pending.get(name) ?? 0) + 1);
      try {
        const result = await options.bridge.call(name, params.args, controller.signal);
        controller.signal.throwIfAborted();
        const json = jsonWithinLimit(result ?? null, SANDBOX_LIMITS.resultBytes, "Tool result");
        transferred += Buffer.byteLength(json);
        if (transferred > SANDBOX_LIMITS.totalToolBytes) throw new Error("Codemode transfer limit exceeded");
        return json;
      } finally {
        inflight--;
        const left = (pending.get(name) ?? 1) - 1;
        if (left > 0) pending.set(name, left); else pending.delete(name);
      }
    };
    // camel-bots: give the guest a 250 ms backstop margin past this side's authoritative
    // EventClock timer (and don't subtract pre-start queue/connect time when notifyStarted
    // resets the clock on "started") so the guest never beats host-side timeout attribution.
    const notifyStarted = Boolean(options.onQueued || options.onStarted);
    const guestBaseMs = notifyStarted ? maxTimeoutMs : Math.max(1, Math.ceil(maxTimeoutMs - (performance.now() - started)));
    const remainingMs = Math.min(SANDBOX_LIMITS.maxTimeoutMs, guestBaseMs + 250);
    const result = await channel.request("execute", { code: options.code, tools: options.bridge.names, maxOutputCharacters, timeoutMs: remainingMs, cpuMs, ...(notifyStarted ? { notifyStarted: true } : {}) });
    return guestResult(result, maxOutputCharacters);
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    // The guest's own deadline can report just before this side's timer fires.
    if (
      performance.now() - started >= maxTimeoutMs ||
      (guest?.dispatched && /^Codemode timed out\b/.test(errorText(error)))
    ) {
      throw new Error(timedOut());
    }
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    guest?.end();
    stop("Codemode completed");
  }
}
