import { waitForLanguageSave } from "@/i18n/preference-save";
import {
  createAgentChat, projectMessages, readsFrom,
  type AgentChatOptions, type ChatError, type ChatSnapshot, type ProjectInput, type ProjectMemo,
} from "@camelai/run/chat";
import type { BuilderChat, BuilderSnapshot } from "./contract";

type Minted = Parameters<typeof readsFrom>[0] & { token: string; expiresAt: number; agentId: string };
type Message = ProjectInput["messages"][number];
type HistoryPage = { entries: { index: number; message: Message }[]; next: number | null };
type AgentState = { requests?: { method: string; state: string; began?: number }[] };

/**
 * Read history and state as soon as the browser token arrives so the conversation can render immediately.
 * The stream reconciles that view when its history is loaded, keeping any older pages read in the meantime.
 */
export function builderChat(options: AgentChatOptions): BuilderChat {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const abort = new AbortController();
  const listeners = new Set<() => void>();
  const memo: ProjectMemo = new Map();
  const pre = { messages: new Map<number, Message>(), next: null as number | null, running: false, read: false };
  let version = 0;
  let started = false;
  let loadingOlder = false;
  let readHistory: ((query: string) => Promise<HistoryPage>) | undefined;
  const failedRequests = new Set<string>();
  let runError: ChatError | null = null;

  function publish() {
    version++;
    for (const listener of [...listeners]) listener();
  }

  async function readFirst(minted: Minted) {
    if (abort.signal.aborted) return;
    const { url, fetch: readFetch = doFetch } = readsFrom(
      minted, options.endpoint, options.thread, doFetch, options.headers, options.credentials,
    );
    const base = `${url}/v1/agents/${encodeURIComponent(minted.agentId)}`;
    const get = (path: string) => readFetch(base + path, {
      headers: { Authorization: `Bearer ${minted.token}` },
      signal: abort.signal,
    });
    readHistory = async (query) => {
      const response = await get("/history?" + query);
      if (response.status === 403) return { entries: [], next: null };
      if (!response.ok) throw new Error(`History read failed: ${response.status}`);
      return response.json();
    };
    const readState = async (): Promise<AgentState> => {
      const response = await get("/state");
      if (response.status === 403 || response.status === 404) return {};
      if (!response.ok) throw new Error(`State read failed: ${response.status}`);
      return response.json();
    };
    const [page, state] = await Promise.all([readHistory("limit=50&maxBytes=262144"), readState()]);
    if (abort.signal.aborted) return;
    for (const { index, message } of page.entries) pre.messages.set(index, message);
    pre.next = page.next;
    pre.running = !!state.requests?.some(({ method, state, began }) =>
      state === "running" && !!began && ["prompt", "continue", "resume"].includes(method));
    pre.read = true;
    publish();
  }

  /** Whether a request of the SDK's is its token mint (`POST endpoint {action: "token"}`); never throws. */
  const mintsToken = (input: RequestInfo | URL, init?: RequestInit) => {
    if (input !== options.endpoint || init?.method !== "POST" || typeof init.body !== "string") return false;
    try { return (JSON.parse(init.body) as { action?: unknown }).action === "token"; } catch { return false; }
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const response = await doFetch(input, init);
    if (!started && !abort.signal.aborted && response.ok && mintsToken(input, init)) {
      started = true;
      void response.clone().json().then(readFirst).catch((error: unknown) => {
        // The SDK still reads history and state when its stream delivers a snapshot.
        if (!abort.signal.aborted) console.warn("builder chat preload failed", error);
      });
    }
    return response;
  };
  // Workers' progress (work_on_bot's sub-agents) as `part.subagent`, for their lines in the chat.
  const chat = createAgentChat({
    ...options, fetch, watch: { ...options.watch, subagents: true },
    onEvent(event) {
      options.onEvent?.(event);
      const notice = event as { type: string; requestId?: string };
      if (notice.type !== "builder_run_failed" || !notice.requestId || failedRequests.has(notice.requestId)) return;
      failedRequests.add(notice.requestId);
      runError = { code: "builder_run_failed", message: "Camel-builder couldn't finish this reply. Please send your message again." };
      publish();
    },
  });

  let source: ChatSnapshot | undefined;
  let snapshot: BuilderSnapshot;
  let projectedVersion = -1;
  let olderFromPre = false;

  function getSnapshot(): BuilderSnapshot {
    const base = chat.getSnapshot();
    if (base === source && version === projectedVersion) return snapshot;

    // The lowest history index the SDK's page holds: a user message carries its index; an assistant message (one per turn,
    // the SDK's projectMessages) is `t:<index of its first message>`. The page may start with either (a page cut inside a
    // turn), so both count; our own sends (`cm_…`, no index yet) do not.
    const sdkLow = base.messages.reduce<number | undefined>((low, message) => {
      const index = message.role === "user" ? message.index : Number(/^t:(\d+)$/.exec(message.id)?.[1]);
      return index === undefined || Number.isNaN(index) ? low : low === undefined ? index : Math.min(low, index);
    }, undefined);
    const indexes = [...pre.messages.keys()]
      .filter((index) => !base.loaded || (sdkLow !== undefined && index < sdkLow))
      .sort((a, b) => a - b);
    const prefix = projectMessages({
      messages: indexes.map((index) => pre.messages.get(index)!),
      indexes, partial: null, running: false,
    }, memo);
    olderFromPre = !base.loaded || indexes.length > 0;
    const pending = base.messages.filter(message => message.role === "user" && message.index === undefined && message.status !== "failed");
    const failedSend = pending.length > 0 && pending.every(message => failedRequests.has(message.id));
    snapshot = {
      ...base,
      loaded: base.loaded || pre.read,
      messages: prefix.length ? [...prefix, ...base.messages] : base.messages,
      hasOlder: olderFromPre ? pre.next !== null : base.hasOlder,
      status: base.status === "submitted" && failedSend ? "ready"
        : base.status === "connecting" && pre.read && pre.running ? "submitted" : base.status,
      error: runError ?? base.error,
    };
    source = base;
    projectedVersion = version;
    return snapshot;
  }

  return {
    getSnapshot,
    subscribe(listener) {
      listeners.add(listener);
      const unsubscribe = chat.subscribe(listener);
      return () => {
        listeners.delete(listener);
        unsubscribe();
      };
    },
    async send(text, options) {
      await waitForLanguageSave();
      if (runError) { runError = null; publish(); }
      return chat.send(text, options);
    },
    answer: async (input, value) => { await waitForLanguageSave(); return chat.answer(input, value); },
    decline: async (input) => { await waitForLanguageSave(); return chat.decline(input); },
    retry: async (messageId) => { await waitForLanguageSave(); return chat.retry(messageId); },
    async loadOlder() {
      getSnapshot();
      if (!olderFromPre) return chat.loadOlder();
      if (pre.next === null || !readHistory || loadingOlder || abort.signal.aborted) return false;
      loadingOlder = true;
      try {
        const page = await readHistory(`limit=50&before=${pre.next}`);
        if (abort.signal.aborted) return false;
        for (const { index, message } of page.entries) pre.messages.set(index, message);
        pre.next = page.next;
        publish();
        return true;
      } catch {
        return false;
      } finally {
        loadingOlder = false;
      }
    },
    // camelRun links files in the agent's own workspace (where the person's pictures are) through the chat's route.
    fileUrl: (path) => chat.fileUrl(path),
    stop: () => chat.stop(),
    destroy() {
      listeners.clear();
      abort.abort();
      chat.destroy();
    },
  };
}
