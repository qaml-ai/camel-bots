import type { BotUiDescriptor } from "@/api/types";

function validJson(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (depth > 32) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object" || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return false;
  if (seen.has(value) || Object.getOwnPropertySymbols(value).length) return false;
  const keys = Object.keys(value);
  if (Array.isArray(value) && (keys.length !== value.length || keys.some((key, index) => key !== String(index)))) return false;
  seen.add(value);
  const valid = Object.values(value).every(child => validJson(child, depth + 1, seen));
  seen.delete(value);
  return valid;
}

/** One opaque frame, one channel. The frame supplies no bot, guild, caller, URL, or policy. */
export function connectBotUi(frame: HTMLIFrameElement, descriptor: BotUiDescriptor,
  call: (method: string, args: unknown, signal: AbortSignal) => Promise<unknown>, failed: (message: string) => void) {
  let port: MessagePort | undefined, closed = false, loads = 0;
  const controllers = new Map<string, AbortController>();
  const close = (message = "The page context changed. Reload it to continue.") => {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    window.removeEventListener("message", hello);
    frame.removeEventListener("load", loaded);
    try { port?.postMessage({ type: "disconnect", error: { code: "context_changed", message } }); } catch { /* The frame may already be gone. */ }
    port?.close();
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
  };
  const loaded = () => {
    if (++loads > 1) { close(); failed("The custom page navigated. Reload it to continue."); }
  };
  const hello = (event: MessageEvent) => {
    if (closed || port || event.source !== frame.contentWindow || event.origin !== "null" || event.data?.type !== "camel-ui-ready" || event.data?.nonce !== descriptor.nonce
      || Object.keys(event.data).some(key => key !== "type" && key !== "nonce")) return;
    clearTimeout(deadline);
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = async ({ data }) => {
      if (closed || !data || typeof data !== "object" || Array.isArray(data) || data.type !== "call" || typeof data.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(data.id)) return;
      const answer = (value: unknown) => { if (!closed) port?.postMessage({ id: data.id, ...value as object }); };
      if (Object.keys(data).some(key => !["id", "type", "method", "args"].includes(key)) || typeof data.method !== "string" || !descriptor.context.methods.includes(data.method) || controllers.has(data.id)) {
        answer({ error: { code: "method_denied", message: "This method or request is not allowed." } }); return;
      }
      let bytes: number;
      try { bytes = validJson(data.args) ? new TextEncoder().encode(JSON.stringify(data.args)).length : Infinity; } catch { bytes = Infinity; }
      if (bytes > 32768) { answer({ error: { code: "invalid_args", message: "Arguments must be plain JSON within 32 KiB. Send less data." } }); return; }
      const controller = new AbortController();
      controllers.set(data.id, controller);
      try { answer({ result: await call(data.method, data.args, controller.signal) }); }
      catch (error) {
        const failure = error as { code?: string; message?: string };
        answer({ error: { code: failure.code ?? "call_failed", message: failure.message ?? "The bot call failed." } });
        if (failure.code === "ui_changed") { close(); failed("This preview changed or expired. Reload it to continue."); }
      } finally { controllers.delete(data.id); }
    };
    port.onmessageerror = () => { close(); failed("The custom page connection failed. Reload it to continue."); };
    port.start();
    frame.contentWindow?.postMessage({ type: "camel-ui-connect", nonce: descriptor.nonce, context: descriptor.context }, "*", [channel.port2]);
  };
  const deadline = setTimeout(() => { close(); failed("The custom page could not connect. Reload it to try again."); }, 30_000);
  window.addEventListener("message", hello);
  frame.addEventListener("load", loaded);
  return close;
}
