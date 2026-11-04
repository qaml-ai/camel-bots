import type { RpcMethods } from "../shared/bot-ui.ts";

/** The browser SDK is generated from the checked RPC declaration, never from author-supplied JavaScript. */
export type UiRpcTypes = RpcMethods;

function typeOf(value: unknown): string {
  if (!value || typeof value !== "object") return "unknown";
  const schema = value as Record<string, unknown>;
  if (Array.isArray(schema.enum)) return schema.enum.map(value => JSON.stringify(value)).join(" | ") || "never";
  switch (schema.type) {
    case "null": return "null";
    case "boolean": return "boolean";
    case "integer": case "number": return "number";
    case "string": return "string";
    case "array": return `Array<${typeOf(schema.items)}>`;
    case "object": {
      const required = Array.isArray(schema.required) ? schema.required : [];
      const properties = schema.properties && typeof schema.properties === "object" ? schema.properties as Record<string, unknown> : {};
      return Object.keys(properties).length ? `{ ${Object.entries(properties).map(([name, field]) => `${JSON.stringify(name)}${required.includes(name) ? "" : "?"}: ${typeOf(field)};`).join(" ")} }` : "Record<string, never>";
    }
    default: return "unknown";
  }
}

export function generateBotUiTypes(rpc: UiRpcTypes = {}): string {
  return `declare module "@camel/bot" {
  export interface BotContext {
    readonly bot: { readonly id: string; readonly name: string };
    readonly guild: { readonly id: string; readonly name: string } | null;
    readonly user: { readonly id: string; readonly name: string; readonly isOwner: true };
    readonly preview: true;
    readonly methods: readonly string[];
  }
  interface Methods {
    ${Object.entries(rpc).map(([name, spec]) => `${JSON.stringify(name)}: { input: ${typeOf(spec.input)}; output: ${typeOf(spec.output)} };`).join("\n    ")}
  }
  export const bot: {
    readonly context: BotContext;
    call<M extends keyof Methods>(method: M, args: Methods[M]["input"]): Promise<Methods[M]["output"]>;
  };
  export const ready: Promise<void>;
}
`;
}

/** Source of the virtual @camel/bot module. It has no HTTP client or access to the parent's session. */
export function botUiClientSource(appOrigin: string, methods: string[]): string {
  return `
const appOrigin = ${JSON.stringify(appOrigin)};
const methods = new Set(${JSON.stringify(methods)});
const nonce = new URLSearchParams(location.hash.slice(1)).get("nonce");
const pending = new Map();
let port, context, stopped = false, sequence = 0;
let connected, connectionFailed;
export const ready = new Promise((resolve, reject) => { connected = resolve; connectionFailed = reject; });
const error = (code, message) => Object.assign(new Error(message), { code });
const fail = (problem) => {
  if (stopped) return;
  stopped = true;
  clearTimeout(connectTimer);
  window.removeEventListener("message", connect);
  connectionFailed(problem);
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(problem); }
  pending.clear();
  if (port) port.close();
};
const freeze = value => {
  if (value && typeof value === "object") { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
};
const json = value => {
  const seen = new Set();
  const visit = (entry, depth) => {
    if (depth > 32) throw error("invalid_request", "JSON must be at most 32 levels deep; flatten the value");
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") return;
    if (typeof entry === "number" && Number.isFinite(entry)) return;
    if (!entry || typeof entry !== "object" || (!Array.isArray(entry) && Object.getPrototypeOf(entry) !== Object.prototype && Object.getPrototypeOf(entry) !== null)) throw error("invalid_request", "Arguments must be plain JSON values");
    if (seen.has(entry) || Object.getOwnPropertySymbols(entry).length) throw error("invalid_request", "JSON cannot contain cycles or symbol keys");
    seen.add(entry);
    if (Array.isArray(entry) && (Object.keys(entry).length !== entry.length || Object.keys(entry).some((key, index) => key !== String(index)))) throw error("invalid_request", "Use a dense JSON array");
    for (const child of Object.values(entry)) visit(child, depth + 1);
    seen.delete(entry);
  };
  visit(value, 0);
  const text = JSON.stringify(value);
  if (new TextEncoder().encode(text).length > 32768) throw error("payload_too_large", "A UI call must fit 32 KiB; send less data");
  return JSON.parse(text);
};
function connect(event) {
  const message = event.data;
  if (stopped || port || event.source !== parent || event.origin !== appOrigin || !message || message.type !== "camel-ui-connect" || message.nonce !== nonce || event.ports.length !== 1) return;
  try { context = freeze(json(message.context)); } catch { fail(error("invalid_context", "The page context is invalid; reload the preview")); return; }
  clearTimeout(connectTimer);
  window.removeEventListener("message", connect);
  port = event.ports[0];
  port.onmessage = event => {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "disconnect") { fail(error(message.error?.code || "disconnected", message.error?.message || "The page context changed; reload the preview")); return; }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(error(typeof message.error.code === "string" ? message.error.code : "rpc_failed", typeof message.error.message === "string" ? message.error.message : "The call failed"));
    else if (Object.hasOwn(message, "result")) {
      try { entry.resolve(json(message.result)); } catch (problem) { entry.reject(problem); }
    } else entry.reject(error("invalid_response", "The call returned an invalid response"));
  };
  port.onmessageerror = () => fail(error("invalid_response", "The page connection failed; reload the preview"));
  port.start();
  connected();
}
const connectTimer = setTimeout(() => fail(error("connection_timeout", "The page could not connect; reload the preview")), 30000);
window.addEventListener("message", connect);
window.addEventListener("pagehide", () => fail(error("disconnected", "The page was closed")), { once: true });
if (!nonce || !/^[a-zA-Z0-9_-]{16,200}$/.test(nonce) || parent === window) fail(error("invalid_context", "Open this page from its bot's preview"));
else parent.postMessage({ type: "camel-ui-ready", nonce }, appOrigin);
export const bot = Object.freeze({
  get context() { if (!context) throw error("not_connected", "The page has not connected yet"); return context; },
  async call(method, args) {
    if (typeof method !== "string" || !methods.has(method)) throw error("unknown_method", "The bot has no declared method with that name");
    const input = json(args);
    await ready;
    if (stopped) throw error("disconnected", "The page context changed; reload the preview");
    return new Promise((resolve, reject) => {
      const id = String(++sequence);
      const timer = setTimeout(() => { pending.delete(id); reject(error("outcome_unknown", "The call did not finish in time; check its result before trying again")); }, 30000);
      pending.set(id, { resolve, reject, timer });
      try { port.postMessage({ id, type: "call", method, args: input }); }
      catch { clearTimeout(timer); pending.delete(id); reject(error("disconnected", "The page connection failed; reload the preview")); }
    });
  },
});
`;
}
