import { describe, expect, test } from "vitest";
import { builderChat } from "./builder-chat";
import type { BuilderSnapshot } from "./contract";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 });

/**
 * The agent handler's token action, and camelRun's reads as the SDK's watcher makes them: the stream opens (`ready`),
 * then its snapshot comes, then the history (and the state, when no turn runs) is read. Each read waits on `release`.
 */
function fakeRuntime(options: { entries: Array<{ index: number; message: unknown }>; turn?: unknown }) {
  const reads: string[] = [];
  const waiting = new Map<string, () => void>();
  const release = (path: string) => { waiting.get(path)?.(); waiting.delete(path); };
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "https://bots.test");
    if (url.pathname === "/api/bots/b1/builder") return json({ token: "t", expiresAt: Date.now() + 900_000, agentId: "agt_1", url: "https://run.test" });
    const path = url.pathname.replace("/v1/agents/agt_1", "");
    reads.push(path);
    if (path === "/inputs") return json([]);
    if (path === "/events") {
      const frames = `event: ready\ndata: {}\n\nid: 7\ndata: ${JSON.stringify({ type: "snapshot", cursor: 7, requestId: null, turn: options.turn ?? null })}\n\n`;
      // The stream stays open after its snapshot, as camelRun's does.
      return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode(frames)) }), { headers: { "content-type": "text/event-stream" } });
    }
    await new Promise<void>((resolve) => waiting.set(path, resolve));
    if (path === "/history") return json({ entries: options.entries, next: null });
    if (path === "/state") return json({ requests: [] });
    return new Response("{}", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, reads, release, waits: (path: string) => waiting.has(path) };
}

async function until(check: () => boolean) {
  for (let tries = 0; !check(); tries++) {
    if (tries > 200) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("builderChat", () => {
  test("is not loaded while the stream is open but the conversation is still being read; then it is, with its messages", async () => {
    const runtime = fakeRuntime({ entries: [{ index: 0, message: user("make a bot") }, { index: 1, message: assistant("done") }] });
    const chat = builderChat({ endpoint: "/api/bots/b1/builder", fetch: runtime.fetch });
    const seen: BuilderSnapshot[] = [];
    chat.subscribe(() => seen.push(chat.getSnapshot()));
    await until(() => runtime.waits("/history"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // What the chat alone says now would show the empty state: ready, no messages.
    expect(chat.getSnapshot()).toMatchObject({ status: "ready", messages: [], loaded: false });
    runtime.release("/history");
    await until(() => runtime.waits("/state"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(chat.getSnapshot().loaded).toBe(false);
    runtime.release("/state");
    await until(() => chat.getSnapshot().loaded);
    expect(chat.getSnapshot().messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    // Never loaded and empty on the way.
    expect(seen.filter((snapshot) => snapshot.loaded && snapshot.messages.length === 0)).toEqual([]);
    chat.destroy();
  });

  test("an empty conversation is loaded once read, with no messages", async () => {
    const runtime = fakeRuntime({ entries: [] });
    const chat = builderChat({ endpoint: "/api/bots/b1/builder", fetch: runtime.fetch });
    let notified = 0;
    chat.subscribe(() => notified++);
    await until(() => runtime.waits("/history"));
    runtime.release("/history");
    await until(() => runtime.waits("/state"));
    const before = notified;
    runtime.release("/state");
    await until(() => chat.getSnapshot().loaded);
    expect(notified).toBeGreaterThan(before);
    expect(chat.getSnapshot()).toMatchObject({ status: "ready", messages: [], loaded: true });
    chat.destroy();
  });

  test("with a turn running, the history is the last read", async () => {
    const runtime = fakeRuntime({ entries: [{ index: 0, message: user("add /help") }], turn: { start: 1, count: 0, messages: [], partial: null } });
    const chat = builderChat({ endpoint: "/api/bots/b1/builder", fetch: runtime.fetch });
    await until(() => runtime.waits("/history"));
    runtime.release("/history");
    await until(() => chat.getSnapshot().loaded);
    expect(chat.getSnapshot().messages.map((message) => message.role)).toEqual(["user"]);
    expect(runtime.reads).not.toContain("/state");
    chat.destroy();
  });
});
