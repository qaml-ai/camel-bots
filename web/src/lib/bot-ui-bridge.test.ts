import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BotUiDescriptor } from "@/api/types";
import { connectBotUi } from "./bot-ui-bridge";

const descriptor: BotUiDescriptor = {
  id: "preview", url: "https://bot-ui.camelai.test/preview/page#nonce=nonce", nonce: "nonce", sourceHash: "hash", generation: 1,
  expiresAt: "2099-01-01T00:00:00.000Z", config: "extend", guilds: [{ id: "guild", name: "Book Club" }],
  context: { bot: { id: "bot", name: "Counter" }, user: { id: "owner", name: "Owner", isOwner: true }, guild: { id: "guild", name: "Book Club" }, preview: true, methods: ["increment"] },
};
type Handler = (event: MessageEvent) => unknown;
type Call = (method: string, args: unknown, signal: AbortSignal) => Promise<unknown>;
class Port {
  onmessage: Handler | null = null;
  onmessageerror: (() => void) | null = null;
  postMessage = vi.fn();
  close = vi.fn();
  start = vi.fn();
}
function setup(call = vi.fn<Call>(async () => 1)) {
  const messages = new Set<Handler>(), loads = new Set<() => void>(), channels: Array<{ port1: Port; port2: Port }> = [];
  const postMessage = vi.fn();
  const contentWindow = { postMessage };
  const frame = { contentWindow, addEventListener: (_name: string, listener: () => void) => loads.add(listener), removeEventListener: (_name: string, listener: () => void) => loads.delete(listener) } as unknown as HTMLIFrameElement;
  vi.stubGlobal("window", { addEventListener: (_name: string, listener: Handler) => messages.add(listener), removeEventListener: (_name: string, listener: Handler) => messages.delete(listener) });
  vi.stubGlobal("MessageChannel", class { port1 = new Port(); port2 = new Port(); constructor() { channels.push(this); } });
  const failed = vi.fn();
  const close = connectBotUi(frame, descriptor, call, failed);
  const hello = (change: Partial<MessageEvent> = {}) => {
    for (const listener of [...messages]) listener({ source: contentWindow, origin: "null", data: { type: "camel-ui-ready", nonce: descriptor.nonce }, ...change } as MessageEvent);
  };
  return { channels, postMessage, call, failed, close, hello, loads, messages,
    request: async (data: unknown) => { await channels[0]!.port1.onmessage?.({ data } as MessageEvent); },
    load: () => { for (const listener of [...loads]) listener(); },
  };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

test("only this opaque frame's nonce can receive a channel and trusted caller context", () => {
  const bridge = setup();
  bridge.hello({ source: {} as Window });
  bridge.hello({ origin: "https://bot-ui.camelai.test" });
  bridge.hello({ data: { type: "camel-ui-ready", nonce: "wrong" } });
  bridge.hello({ data: { type: "camel-ui-ready", nonce: descriptor.nonce, guild: "attacker" } });
  bridge.hello({ data: { type: "other", nonce: descriptor.nonce } });
  expect(bridge.channels).toHaveLength(0);
  bridge.hello(); bridge.hello();
  expect(bridge.channels).toHaveLength(1);
  expect(bridge.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "camel-ui-connect", nonce: descriptor.nonce, context: descriptor.context }, "*", [bridge.channels[0]!.port2]);
  expect(bridge.channels[0]!.port1.start).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(30_000);
  expect(bridge.failed).not.toHaveBeenCalled();
  bridge.close();
});

test("only bounded declared calls reach the server and errors preserve their code", async () => {
  const bridge = setup(); bridge.hello();
  await bridge.request({ id: "1", type: "call", method: "increment", args: { by: 1 } });
  expect(bridge.call).toHaveBeenCalledWith("increment", { by: 1 }, expect.any(AbortSignal));
  expect(bridge.channels[0]!.port1.postMessage).toHaveBeenLastCalledWith({ id: "1", result: 1 });
  for (const data of [
    { id: "2", type: "call", method: "missing", args: {} },
    { id: "3", type: "call", method: "increment", args: {}, bot: "other" },
    { id: "4", type: "call", method: "increment", args: "x".repeat(32769) },
    { id: "5", type: "call", method: "increment", args: new Date() },
    { id: "6", type: "call", method: "increment", args: undefined },
    { id: "7", type: "call", method: "increment", args: NaN },
  ]) await bridge.request(data);
  await bridge.request({ id: 8, type: "call", method: "increment", args: {} });
  await bridge.request({ id: "9", type: "other", method: "increment", args: {} });
  expect(bridge.call).toHaveBeenCalledOnce();
  bridge.call.mockRejectedValueOnce(Object.assign(new Error("Denied"), { code: "method_denied" }));
  await bridge.request({ id: "10", type: "call", method: "increment", args: null });
  expect(bridge.channels[0]!.port1.postMessage).toHaveBeenLastCalledWith({ id: "10", error: { code: "method_denied", message: "Denied" } });
  bridge.close();
});

test("cleanup aborts pending work, disconnects the frame and ignores late replies", async () => {
  let finish: ((result: unknown) => void) | undefined;
  const call = vi.fn((_method: string, _args: unknown, _signal: AbortSignal) => new Promise(resolve => { finish = resolve; }));
  const bridge = setup(call); bridge.hello();
  const request = bridge.request({ id: "1", type: "call", method: "increment", args: {} });
  const signal = bridge.call.mock.calls[0]![2];
  bridge.close(); bridge.close();
  expect(signal.aborted).toBe(true);
  expect(bridge.channels[0]!.port1.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "disconnect", error: { code: "context_changed", message: expect.any(String) } });
  expect(bridge.channels[0]!.port1.close).toHaveBeenCalledOnce();
  expect(bridge.messages.size).toBe(0);
  expect(bridge.loads.size).toBe(0);
  finish!(2); await request;
  expect(bridge.channels[0]!.port1.postMessage).toHaveBeenCalledOnce();
});

test("stale previews, navigation and connection failure disable the bridge", async () => {
  const stale = setup(vi.fn<Call>(async () => { throw Object.assign(new Error("Changed"), { code: "ui_changed" }); })); stale.hello();
  await stale.request({ id: "1", type: "call", method: "increment", args: {} });
  expect(stale.failed).toHaveBeenCalledWith("This preview changed or expired. Reload it to continue.");
  expect(stale.channels[0]!.port1.close).toHaveBeenCalledOnce();

  const navigated = setup(); navigated.hello(); navigated.load();
  expect(navigated.failed).not.toHaveBeenCalled();
  navigated.load();
  expect(navigated.failed).toHaveBeenCalledWith("The custom page navigated. Reload it to continue.");
  expect(navigated.channels[0]!.port1.close).toHaveBeenCalledOnce();

  const timeout = setup(); vi.advanceTimersByTime(30_000);
  expect(timeout.failed).toHaveBeenCalledWith("The custom page could not connect. Reload it to try again.");
  timeout.hello(); expect(timeout.channels).toHaveLength(0);
  const broken = setup(); broken.hello(); broken.channels[0]!.port1.onmessageerror?.();
  expect(broken.failed).toHaveBeenCalledWith("The custom page connection failed. Reload it to continue.");
});
