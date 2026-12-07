// @vitest-environment jsdom
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatMessage as BuilderChatMessage } from "@camelai/run/chat";
import { AutocompleteError, type AutocompleteClient, type CompletionRequest, type SuggestionInput } from "@hyperwrite/autocomplete";
import type { Bot } from "@/api";
import {
  AUTOCOMPLETE_SYSTEM_PROMPT,
  buildAutocompleteAdditionalContext,
  createBuilderAutocompleteClient,
  toAutocompleteMessages,
} from "./autocomplete";
import { Composer } from "./composer";

vi.mock("@/api", () => ({
  api: {
    mode: "real",
    uploadBuilderFile: () => Promise.reject(new Error("unused")),
    autocompleteSession: () => Promise.reject(new Error("unused")),
  },
}));

vi.mock("@/i18n", async (original) => {
  const actual = await original<typeof import("@/i18n")>();
  return {
    ...actual,
    T: ({ source }: { source: string }) => source,
    useI18n: () => ({ t: actual.translate, number: (n: number) => String(n), locale: "en" }),
  };
});

function mountComposer(options: {
  initialValue?: string;
  bots?: readonly Bot[];
  userId?: string;
  conversationId?: string;
  botId?: string | null;
  messages?: readonly { role: "user" | "assistant"; content: string }[];
  systemPrompt?: string;
  additionalContext?: string;
  autocompleteEnabled?: boolean;
  client: AutocompleteClient;
  onSend?: (text: string) => void;
}) {
  const sent: string[] = [];
  let latestValue = options.initialValue ?? "";

  function Harness(props: {
    userId?: string;
    conversationId?: string;
    botId?: string | null;
    messages?: readonly { role: "user" | "assistant"; content: string }[];
    systemPrompt?: string;
    additionalContext?: string;
    enabled?: boolean;
    client: AutocompleteClient;
  }) {
    const [value, setValue] = useState(options.initialValue ?? "");
    latestValue = value;
    return (
      <Composer
        bots={options.bots ?? []}
        value={value}
        onChange={setValue}
        onSend={(text) => {
          sent.push(text);
          options.onSend?.(text);
          setValue("");
        }}
        cue={{ tick: 0, caret: null, glow: false }}
        userId={props.userId}
        conversationId={props.conversationId}
        botId={props.botId}
        messages={props.messages}
        systemPrompt={props.systemPrompt}
        additionalContext={props.additionalContext}
        autocompleteEnabled={props.enabled ?? true}
        autocompleteClient={props.client}
      />
    );
  }

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  const renderProps = (props: {
    userId?: string;
    conversationId?: string;
    botId?: string | null;
    messages?: readonly { role: "user" | "assistant"; content: string }[];
    systemPrompt?: string;
    additionalContext?: string;
    enabled?: boolean;
    client?: AutocompleteClient;
  }) => {
    flushSync(() => {
      root.render(
        <Harness
          userId={props.userId ?? options.userId ?? "user-1"}
          conversationId={props.conversationId ?? options.conversationId ?? "agent-1"}
          botId={props.botId !== undefined ? props.botId : (options.botId ?? "bot-1")}
          messages={props.messages ?? options.messages}
          systemPrompt={props.systemPrompt ?? options.systemPrompt}
          additionalContext={props.additionalContext ?? options.additionalContext}
          enabled={props.enabled ?? options.autocompleteEnabled ?? true}
          client={props.client ?? options.client}
        />,
      );
    });
  };

  renderProps({});

  const textarea = () => host.querySelector("textarea")!;
  const typeText = (text: string) => {
    const el = textarea();
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(el, text);
    el.setSelectionRange(text.length, text.length);
    flushSync(() => {
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const pressKey = (key: string, init: KeyboardEventInit = {}) => {
    const el = textarea();
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    flushSync(() => {
      el.dispatchEvent(event);
    });
    return event;
  };

  return { host, root, renderProps, textarea, typeText, pressKey, sent, getValue: () => latestValue };
}

function makeMockClient(overrides: {
  getSuggestions?: (req: CompletionRequest) => Promise<readonly SuggestionInput[]>;
  getAvailability?: AutocompleteClient["getAvailability"];
} = {}) {
  const requests: CompletionRequest[] = [];
  const warmSession = vi.fn(() => Promise.resolve());
  const resetSession = vi.fn();
  const dispose = vi.fn();
  const getSuggestions = vi.fn(async (req: CompletionRequest) => {
    requests.push(req);
    return overrides.getSuggestions ? overrides.getSuggestions(req) : [];
  });
  const getAvailability = vi.fn(
    overrides.getAvailability ?? (async () => ({ status: "ready" as const, retry_after_seconds: 0 })),
  );
  const client: AutocompleteClient = { getSuggestions, getAvailability, warmSession, resetSession, dispose };
  return { client, requests, warmSession, resetSession, dispose, getSuggestions, getAvailability };
}

describe("toAutocompleteMessages", () => {
  it("extracts completed user and assistant turns and strips internal server envelopes", () => {
    const messages: BuilderChatMessage[] = [
      {
        id: "u1",
        role: "user",
        text: "<preview-news>\nsome test run\n</preview-news>\n\nBuild a welcome bot",
        parts: [],
        status: "sent",
        createdAt: 1,
      },
      {
        id: "a1",
        role: "assistant",
        streaming: false,
        createdAt: 2,
        parts: [
          { type: "text", id: "t1", text: "Sure, I will create a welcome bot.", streaming: false },
          { type: "tool", id: "tool1", name: "bot__save", state: "done", input: undefined, args: {} } as never,
        ],
      },
      {
        id: "u-failed",
        role: "user",
        text: "failed draft",
        parts: [],
        status: "failed",
        createdAt: 3,
      },
      {
        id: "u-worker",
        role: "user",
        text: "worker notification",
        parts: [],
        status: "sent",
        createdAt: 4,
        agent: { kind: "notification", agentId: "w1" } as never,
      },
      {
        id: "a-streaming",
        role: "assistant",
        streaming: true,
        createdAt: 5,
        parts: [{ type: "text", id: "t2", text: "Still typing...", streaming: true }],
      },
    ];

    expect(toAutocompleteMessages(messages)).toEqual([
      { role: "user", content: "Build a welcome bot" },
      { role: "assistant", content: "Sure, I will create a welcome bot." },
    ]);
  });
});

describe("buildAutocompleteAdditionalContext", () => {
  it("builds concise, PII-free bot and channel context without IDs", () => {
    const mochi = {
      id: "b_secret_id_1",
      name: "mochi",
      description: "Greets new members and assigns roles",
      status: "live",
      bindings: [
        { guildId: "100000000000000001", guildName: "Private Guild", channelId: "200000000000000001", channelName: "welcome" },
        { guildId: "100000000000000001", guildName: "Private Guild", channelId: "200000000000000002", channelName: "general" },
      ],
    } as unknown as Bot;
    const penny = { id: "b_secret_id_2", name: "penny", description: "", status: "draft", bindings: [] } as unknown as Bot;

    const context = buildAutocompleteAdditionalContext({ bot: mochi, bots: [mochi, penny] });
    expect(context).toContain("Current bot: @mochi (status: live)");
    expect(context).toContain("Test channel: #try-mochi");
    expect(context).toContain("Bot description: Greets new members and assigns roles");
    expect(context).toContain("Discord channels: #welcome, #general");
    expect(context).toContain("Other bots: @penny");
    // Must not expose internal/Discord IDs or server names.
    expect(context).not.toContain("b_secret_id_1");
    expect(context).not.toContain("100000000000000001");
    expect(context).not.toContain("200000000000000001");
    expect(context).not.toContain("Private Guild");
    expect(AUTOCOMPLETE_SYSTEM_PROMPT.length).toBeLessThan(2000);
    expect(buildAutocompleteAdditionalContext({ bot: null, bots: [] })).toBeUndefined();
  });
});

describe("createBuilderAutocompleteClient optional & failure resilience", () => {
  it("disables permanently on { enabled: false } without retrying or throwing", async () => {
    let sessionCalls = 0;
    let fetchCalls = 0;
    const onDisabled = vi.fn();
    const client = createBuilderAutocompleteClient({
      getSession: async () => {
        sessionCalls++;
        return { enabled: false as const };
      },
      fetch: async () => {
        fetchCalls++;
        return new Response("{}");
      },
      onDisabled,
    });

    await client.warmSession();
    expect(sessionCalls).toBe(1);
    expect(onDisabled).toHaveBeenCalledTimes(1);

    // Subsequent warmSession / getSuggestions / getAvailability calls never retry.
    await client.warmSession();
    const suggestions = await client.getSuggestions({
      requestId: "00000000-0000-4000-8000-000000000001",
      prefix: "Hello ",
      contextKey: "u:c:b",
      messages: [],
      allowPartial: false,
      trigger: "word_boundary",
      signal: new AbortController().signal,
    });
    const availability = await client.getAvailability();

    expect(suggestions).toEqual([]);
    expect(availability.status).toBe("unavailable");
    expect(sessionCalls).toBe(1);
    expect(fetchCalls).toBe(0);
  });

  it("fails silently and cools down on session-mint failures, upstream 5xx, timeouts, and network errors", async () => {
    let nowMs = 10_000;
    let sessionCalls = 0;
    let fetchCalls = 0;
    let mode: "session-fail" | "upstream-500" | "network-fail" | "timeout" = "session-fail";

    const client = createBuilderAutocompleteClient({
      now: () => nowMs,
      failureCooldownMs: 30_000,
      timeoutMs: 30,
      getSession: async () => {
        sessionCalls++;
        if (mode === "session-fail") throw new Error("503 service unavailable");
        return { token: "tok", expires_at: 2_000_000_000, expires_in: 600 };
      },
      fetch: async (_url, init) => {
        fetchCalls++;
        if (mode === "upstream-500") return new Response("upstream down", { status: 500 });
        if (mode === "network-fail") throw new TypeError("Failed to fetch");
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    });

    const req = () => ({
      requestId: "00000000-0000-4000-8000-000000000002",
      prefix: "Hello ",
      contextKey: "u:c:b",
      messages: [] as const,
      allowPartial: false,
      trigger: "word_boundary" as const,
      signal: new AbortController().signal,
    });

    // 1. Session-mint failure enters cooldown; repeated calls within 30s do not spam retries.
    await client.warmSession();
    expect(sessionCalls).toBe(1);
    expect(await client.getSuggestions(req())).toEqual([]);
    expect(sessionCalls).toBe(1);
    expect(fetchCalls).toBe(0);

    // 2. After cooldown expires, upstream 500 fails silently and enters cooldown.
    nowMs += 31_000;
    mode = "upstream-500";
    expect(await client.getSuggestions(req())).toEqual([]);
    expect(sessionCalls).toBe(2);
    expect(fetchCalls).toBe(1);
    expect(await client.getSuggestions(req())).toEqual([]);
    expect(fetchCalls).toBe(1);

    // 3. After cooldown expires, network error fails silently and enters cooldown.
    nowMs += 31_000;
    mode = "network-fail";
    expect(await client.getSuggestions(req())).toEqual([]);
    expect(fetchCalls).toBe(2);
    expect(await client.getSuggestions(req())).toEqual([]);
    expect(fetchCalls).toBe(2);

    // 4. After cooldown expires, timeout fails silently and enters cooldown.
    nowMs += 31_000;
    mode = "timeout";
    expect(await client.getSuggestions(req())).toEqual([]);
    expect(fetchCalls).toBe(3);
    expect(await client.getSuggestions(req())).toEqual([]);
    expect(fetchCalls).toBe(3);
  });
});

describe("Composer HyperWrite Autocomplete integration", () => {
  it("shows a visible gray suggestion after a word + space and accepts one word on Tab", async () => {
    const mock = makeMockClient({
      getSuggestions: async (req) => (req.prefix === "Hello " ? [{ id: "s1", text: "world from camel" }] : []),
    });
    const view = mountComposer({ client: mock.client });

    // Does not eagerly call /api/autocomplete-session on mount before the user engages the composer.
    expect(mock.warmSession).not.toHaveBeenCalled();

    view.typeText("Hello ");
    expect(mock.warmSession).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      const ghost = view.host.querySelector("[data-typeahead-suggestion]");
      expect(ghost?.textContent).toBe("world from camel");
    });

    // Ensure the ghost mirror uses the visible Discord text color rather than inheriting text-transparent.
    const ghostLayer = view.host.querySelector<HTMLElement>("[data-typeahead-ghost]");
    expect(ghostLayer).not.toBeNull();
    const mirrorEl = ghostLayer!.firstElementChild as HTMLElement;
    expect(mirrorEl.style.color).toBe("var(--dc-text)");

    // Tab accepts one word only.
    view.pressKey("Tab");
    expect(view.getValue()).toBe("Hello world ");

    // Enter still sends the message normally.
    view.pressKey("Enter");
    expect(view.sent).toEqual(["Hello world "]);
  });

  it("keeps typing and sending functional through timeout, 429, credit exhaustion, and empty responses", async () => {
    let call = 0;
    const mock = makeMockClient({
      getSuggestions: async () => {
        call++;
        if (call === 1) throw new AutocompleteError("timeout");
        if (call === 2) throw new AutocompleteError("rate_limited", 429, 1000);
        if (call === 3) throw new AutocompleteError("credits_exhausted", 402);
        return [];
      },
      getAvailability: async () => ({ status: "exhausted", retry_after_seconds: 60 }),
    });

    const view = mountComposer({ client: mock.client });
    view.typeText("First ");
    await vi.waitFor(() => expect(mock.getSuggestions).toHaveBeenCalledTimes(1));

    view.typeText("Second ");
    await vi.waitFor(() => expect(mock.getSuggestions).toHaveBeenCalledTimes(2));

    view.typeText("Third ");
    await vi.waitFor(() => expect(mock.getSuggestions).toHaveBeenCalledTimes(3));

    // Typing and sending remain completely functional, and Tab is not swallowed when no suggestion is shown.
    view.typeText("Still works fine");
    const tabEvent = view.pressKey("Tab");
    expect(tabEvent.defaultPrevented).toBe(false);
    view.pressKey("Enter");
    expect(view.sent).toEqual(["Still works fine"]);
  });

  it("preserves @mention Tab picking when the mention list is open", async () => {
    const mock = makeMockClient({
      getSuggestions: async () => [{ id: "s1", text: " should not fire" }],
    });
    const bot = { id: "b1", name: "mochi", status: "live", bindings: [] } as unknown as Bot;
    const view = mountComposer({ bots: [bot], client: mock.client });

    view.typeText("@mo");
    expect(view.host.querySelector('[role="listbox"]')).not.toBeNull();
    view.pressKey("Tab");
    expect(view.getValue()).toBe("@mochi ");
  });

  it("passes product systemPrompt, bot additionalContext, recent messages, and updates contextKey on chat/bot switch", async () => {
    const mock1 = makeMockClient({
      getSuggestions: async () => [{ id: "s1", text: "there" }],
    });
    const mock2 = makeMockClient({
      getSuggestions: async () => [{ id: "s2", text: "again" }],
    });
    const history = [
      { role: "user" as const, content: "Make a welcome bot" },
      { role: "assistant" as const, content: "I built @mochi for you." },
    ];

    const view = mountComposer({
      userId: "user-1",
      conversationId: "chat-a",
      botId: "bot-a",
      messages: history,
      additionalContext: "Current bot: @mochi (status: draft)\nTest channel: #try-mochi",
      client: mock1.client,
    });
    view.typeText("Hello ");
    await vi.waitFor(() => expect(mock1.requests.length).toBeGreaterThan(0));
    expect(mock1.requests[0]!.contextKey).toBe("user-1:chat-a:bot-a");
    expect(mock1.requests[0]!.systemPrompt).toBe(AUTOCOMPLETE_SYSTEM_PROMPT);
    expect(mock1.requests[0]!.additionalContext).toContain("Current bot: @mochi");
    expect(mock1.requests[0]!.messages).toEqual(history);

    // Bot switch updates contextKey.
    view.renderProps({ userId: "user-1", conversationId: "chat-a", botId: "bot-b", client: mock1.client });
    view.typeText("Hello bot ");
    await vi.waitFor(() => expect(mock1.requests.some((r) => r.contextKey === "user-1:chat-a:bot-b")).toBe(true));

    // Conversation switch updates contextKey.
    view.renderProps({ userId: "user-1", conversationId: "chat-b", botId: "bot-b", client: mock1.client });
    view.typeText("Hello world ");
    await vi.waitFor(() => expect(mock1.requests.some((r) => r.contextKey === "user-1:chat-b:bot-b")).toBe(true));

    // User switch resets the previous client's session (not dispose).
    view.renderProps({ userId: "user-2", conversationId: "chat-c", botId: "bot-c", client: mock2.client });
    expect(mock1.resetSession).toHaveBeenCalledTimes(1);
    expect(mock1.dispose).not.toHaveBeenCalled();

    // Unmount (logout) resets the current client's session (not dispose).
    flushSync(() => view.root.unmount());
    expect(mock2.resetSession).toHaveBeenCalledTimes(1);
    expect(mock2.dispose).not.toHaveBeenCalled();
  });
});
