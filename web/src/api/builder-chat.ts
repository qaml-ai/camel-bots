import { waitForLanguageSave } from "@/i18n/preference-save";
import { createAgentChat, type AgentChatOptions, type ChatSnapshot } from "@camelai/run/chat";
import type { BuilderChat, BuilderSnapshot } from "./contract";

/** The watcher's reads of the conversation when its stream's snapshot comes: history, then (no turn running) state. */
const READS = /\/v1\/agents\/[^/]+\/(history|state)(\?|$)/;

/**
 * `createAgentChat` over `endpoint`, whose snapshot also says whether the conversation so far has been read
 * (`loaded`). The chat's own snapshot cannot tell an empty conversation from one still loading: it is `ready` with no
 * messages as soon as the stream opens, before the watcher reads the history. Its stream starts with a snapshot, which
 * the watcher takes in by reading the history (and the state, when no turn runs) and then publishes; so the
 * conversation is in once those reads are done, nothing else is being read, and the chat has published.
 */
export function builderChat(options: AgentChatOptions): BuilderChat {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const listeners = new Set<() => void>();
  let loaded = false;
  let reading = 0;
  let read = false;
  const settle = () => {
    // After the watcher's next steps (another read, or taking in what it read and publishing it), all microtasks.
    setTimeout(() => {
      if (loaded || !read || reading) return;
      loaded = true;
      for (const listener of [...listeners]) listener();
    });
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (loaded || !READS.test(url)) return doFetch(input, init);
    reading++;
    try {
      // Read whole here, so its end is known; these are small JSON answers.
      const response = await doFetch(input, init);
      const body = await response.arrayBuffer();
      // A token that cannot read history (403) leaves the stream alone: what it shows is what there is.
      read ||= response.ok || response.status === 403;
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } finally {
      reading--;
      settle();
    }
  };
  // Workers' progress (work_on_bot's sub-agents) as `part.subagent`, for their lines in the chat.
  const chat = createAgentChat({ ...options, fetch, watch: { ...options.watch, subagents: true } });

  let source: ChatSnapshot | null = null;
  let snapshot: BuilderSnapshot | null = null;
  return {
    getSnapshot() {
      const next = chat.getSnapshot();
      if (next !== source || snapshot?.loaded !== loaded) {
        source = next;
        snapshot = { ...next, loaded };
      }
      return snapshot!;
    },
    subscribe(listener) {
      listeners.add(listener);
      const unsubscribe = chat.subscribe(listener);
      return () => {
        listeners.delete(listener);
        unsubscribe();
      };
    },
    send: async (text, options) => { await waitForLanguageSave(); return chat.send(text, options); },
    answer: async (input, value) => { await waitForLanguageSave(); return chat.answer(input, value); },
    decline: async (input) => { await waitForLanguageSave(); return chat.decline(input); },
    retry: async (messageId) => { await waitForLanguageSave(); return chat.retry(messageId); },
    loadOlder: () => chat.loadOlder(),
    // camelRun links files in the agent's own workspace (where the person's pictures are) through the chat's route.
    fileUrl: (path) => chat.fileUrl(path),
    stop: () => chat.stop(),
    destroy() {
      listeners.clear();
      chat.destroy();
    },
  };
}
