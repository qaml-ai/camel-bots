import { afterEach, expect, test, vi } from "vitest";
import { builderChat } from "./builder-chat";
import type { BuilderChat, BuilderSnapshot } from "./contract";

const endpoint = "/api/bots/b1/builder";
const roles = (snapshot: BuilderSnapshot) => snapshot.messages.map((message) => message.role);
const turn = (index: number, text: string) => [
  { index, message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } },
  { index: index + 1, message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 2 } },
];

function fakeRuntime(options: {
  entries?: { index: number; message: unknown }[];
  older?: ReturnType<typeof turn>;
  requests?: { method: string; state: string; began: number }[];
  historyStatus?: number;
} = {}) {
  const reads: { path: string; authorization: string | null }[] = [];
  const json = (value: unknown, status = 200) => Response.json(value, { status });
  let release: (() => void) | undefined;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), "https://bots.test");
    if (url.pathname === endpoint) {
      if (JSON.parse(String(init?.body)).action === "send") return json({});
      return json({ token: "t", expiresAt: Date.now() + 900_000, agentId: "agt_1", url: "https://run.test" });
    }
    const path = url.pathname.replace("/v1/agents/agt_1", "");
    reads.push({ path: path + url.search, authorization: new Headers(init?.headers).get("Authorization") });
    switch (path) {
      case "/inputs":
        return json([]);
      case "/events": {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
            release = () => {
              const frames = 'event: ready\ndata: {}\n\nid: 7\ndata: {"type":"snapshot","cursor":7,"requestId":null,"turn":null}\n\n';
              controller.enqueue(new TextEncoder().encode(frames));
            };
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      case "/history":
        if (url.searchParams.get("before") === "40") return json({ entries: options.older, next: null });
        return json({ entries: options.entries ?? [], next: options.older ? 40 : null }, options.historyStatus);
      case "/state":
        return json({ requests: options.requests ?? [] });
      default:
        return json({}, 404);
    }
  };
  return {
    fetch, reads,
    event(data: object) { stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`)); },
    async release() {
      await vi.waitFor(() => expect(release).toBeDefined());
      release!();
    },
  };
}

let chat: BuilderChat;
afterEach(() => chat.destroy());

test("renders the conversation from the history read before the stream delivers anything", async () => {
  const runtime = fakeRuntime({ entries: turn(0, "make a bot") });
  chat = builderChat({ endpoint, fetch: runtime.fetch });
  const seen: BuilderSnapshot[] = [];
  chat.subscribe(() => seen.push(chat.getSnapshot()));

  await vi.waitFor(() => expect(chat.getSnapshot().loaded).toBe(true));
  const eager = chat.getSnapshot();
  expect(chat.getSnapshot()).toBe(eager);
  expect(eager).toMatchObject({ hasOlder: false, status: "connecting" });
  expect(roles(eager)).toEqual(["user", "assistant"]);
  expect(runtime.reads).toEqual(expect.arrayContaining([
    { path: "/history?limit=50&maxBytes=262144", authorization: "Bearer t" },
    { path: "/state", authorization: "Bearer t" },
  ]));

  await runtime.release();
  await vi.waitFor(() => expect(chat.getSnapshot().messages[0]).not.toBe(eager.messages[0]));
  expect(chat.getSnapshot()).toMatchObject({ loaded: true, status: "ready" });
  expect(roles(chat.getSnapshot())).toEqual(["user", "assistant"]);
  const loaded = seen.findIndex((snapshot) => snapshot.loaded);
  expect(loaded).toBeGreaterThanOrEqual(0);
  expect(seen.slice(loaded).every((snapshot) =>
    snapshot.loaded && snapshot.messages.length === 2)).toBe(true);
});

test("a turn running at read time shows as working", async () => {
  const runtime = fakeRuntime({ requests: [{ method: "prompt", state: "running", began: 1 }] });
  chat = builderChat({ endpoint, fetch: runtime.fetch });
  await vi.waitFor(() => expect(chat.getSnapshot()).toMatchObject({ loaded: true, status: "submitted" }));
});

test("older pages loaded before the stream came stay", async () => {
  const runtime = fakeRuntime({ entries: turn(40, "newer"), older: turn(0, "older") });
  chat = builderChat({ endpoint, fetch: runtime.fetch });
  await vi.waitFor(() => expect(chat.getSnapshot().hasOlder).toBe(true));

  expect(await chat.loadOlder()).toBe(true);
  expect(runtime.reads).toContainEqual({ path: "/history?limit=50&before=40", authorization: "Bearer t" });
  const paged = chat.getSnapshot();
  expect(roles(paged)).toEqual(["user", "assistant", "user", "assistant"]);

  await runtime.release();
  await vi.waitFor(() => expect(chat.getSnapshot().messages[2]).not.toBe(paged.messages[2]));
  const reconciled = chat.getSnapshot();
  expect(reconciled.messages.slice(0, 2)).toEqual(paged.messages.slice(0, 2));
  expect(reconciled.messages[0]).toBe(paged.messages[0]);
  expect(roles(reconciled)).toEqual(roles(paged));
  expect(reconciled.hasOlder).toBe(false);
});

test("a stream page that starts inside a turn (an assistant message first) does not show that turn twice", async () => {
  // The preload holds the turn at 40 (user, assistant); the SDK's page begins at the assistant message, 41.
  const runtime = fakeRuntime({ entries: turn(40, "newer"), older: turn(0, "older") });
  let streamReads = 0;
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(String(input), "https://bots.test");
    // The SDK's own history read (made after its snapshot, without maxBytes) answers the page from 41 on.
    if (url.pathname.endsWith("/history") && !url.searchParams.has("maxBytes") && !url.searchParams.has("before") && ++streamReads) {
      return Promise.resolve(Response.json({ entries: turn(40, "newer").slice(1), next: 41 }));
    }
    return runtime.fetch(input, init);
  };
  chat = builderChat({ endpoint, fetch });
  await vi.waitFor(() => expect(chat.getSnapshot().loaded).toBe(true));
  expect(await chat.loadOlder()).toBe(true);
  expect(roles(chat.getSnapshot())).toEqual(["user", "assistant", "user", "assistant"]);

  await runtime.release();
  await vi.waitFor(() => expect(streamReads).toBeGreaterThan(0));
  await vi.waitFor(() => expect(chat.getSnapshot().messages.at(-1)).not.toBe(undefined));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const reconciled = chat.getSnapshot();
  // Our turn at 0 stays; the turn at 40 is shown once: its user message from the preload is below the SDK's page start
  // (41), its assistant message is the SDK's.
  expect(roles(reconciled)).toEqual(["user", "assistant", "user", "assistant"]);
  expect(reconciled.messages.map((message) => message.id)).toEqual(["m:0", "t:1", "m:40", "t:41"]);
});

test("a token that reads no history (403) is loaded with nothing", async () => {
  const runtime = fakeRuntime({ historyStatus: 403 });
  chat = builderChat({ endpoint, fetch: runtime.fetch });
  await vi.waitFor(() => expect(chat.getSnapshot()).toMatchObject({ loaded: true, messages: [], hasOlder: false }));
});

test("an empty conversation is loaded once read", async () => {
  const runtime = fakeRuntime();
  chat = builderChat({ endpoint, fetch: runtime.fetch });
  const notify = vi.fn();
  chat.subscribe(notify);
  await vi.waitFor(() => expect(chat.getSnapshot()).toMatchObject({ loaded: true, messages: [] }));
  expect(notify).toHaveBeenCalled();
});

test("an accepted v2 send stops showing as working if it fails before its history echo", async () => {
  const runtime = fakeRuntime();
  chat = builderChat({ endpoint, fetch: runtime.fetch });
  await runtime.release();
  await vi.waitFor(() => expect(chat.getSnapshot().status).toBe("ready"));
  const failed = await chat.send("try this");
  if (!failed) throw new Error("The chat did not send the message");
  await vi.waitFor(() => expect(chat.getSnapshot().status).toBe("submitted"));
  runtime.event({ type: "event", event: { type: "builder_run_failed", requestId: failed.id } });
  runtime.event({ type: "response", id: failed.id });
  await vi.waitFor(() => expect(chat.getSnapshot()).toMatchObject({ status: "ready", error: { code: "builder_run_failed" } }));
  await chat.send("try another message");
  await vi.waitFor(() => expect(chat.getSnapshot()).toMatchObject({ status: "submitted", error: null }));
});

test("a v2 turn shows text and its in-flight tool before the terminal response", async () => {
  const input = { index: 1, message: { role: "user", content: "Check my bot", timestamp: 1 } };
  const entries: { index: number; message: unknown }[] = [input];
  const runtime = fakeRuntime({ entries });
  chat = builderChat({ endpoint, fetch: runtime.fetch });
  await runtime.release();
  await vi.waitFor(() => expect(chat.getSnapshot().status).toBe("ready"));

  const snapshot = { type: "snapshot", turn: { messages: [], partial: { role: "assistant", content: [], timestamp: 2 } } };
  runtime.event(snapshot);
  runtime.event({ type: "event", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Checking your bot" } } });
  await vi.waitFor(() => expect(chat.getSnapshot().messages.at(-1)).toMatchObject({
    role: "assistant", streaming: true, parts: expect.arrayContaining([expect.objectContaining({ type: "text", text: "Checking your bot" })]),
  }));

  entries.push({ index: 2, message: { role: "assistant", stopReason: "toolUse", timestamp: 2, content: [
    { type: "text", text: "Checking your bot" }, { type: "toolCall", id: "c1", name: "bot__list_bots", arguments: {} },
  ] } });
  runtime.event(snapshot);
  await vi.waitFor(() => expect(chat.getSnapshot().messages.at(-1)).toMatchObject({
    role: "assistant", streaming: true, parts: expect.arrayContaining([expect.objectContaining({ type: "tool", id: "c1", state: "running" })]),
  }));
  entries.push({ index: 3, message: { role: "toolResult", toolCallId: "c1", toolName: "bot__list_bots", content: [{ type: "text", text: "found it" }], timestamp: 3 } });
  runtime.event(snapshot);
  await vi.waitFor(() => expect(chat.getSnapshot().messages.at(-1)).toMatchObject({
    role: "assistant", streaming: true, parts: expect.arrayContaining([expect.objectContaining({ type: "tool", id: "c1", state: "done" })]),
  }));
});
