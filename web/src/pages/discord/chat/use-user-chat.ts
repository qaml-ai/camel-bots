import type { ToolPart } from "@camelai/run/chat";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, type Bot, type BuilderSnapshot } from "@/api";
import { errorText, invalidateDraft, keys } from "@/api/queries";
import { partBot } from "@/lib/current-bot";
import { toolName } from "@/lib/steps";
import { builderChatFor, peekBuilderChat, replaceBuilderChat } from "./builder-chat-store";
import { LOOKS } from "./turn-pages";

const EMPTY: BuilderSnapshot = { loaded: false, status: "connecting", messages: [], inputs: [], error: null, hasOlder: false, connected: false, agentId: null };
const noop = () => () => {};

/** The chat's agent and open bot (`GET /api/builder`): where the chat starts when nothing in it names a bot. */
export const useBuilderState = () => useQuery({ queryKey: ["builder"], queryFn: () => api.builderState() });

/**
 * The person's chat with camel-builder: connects, streams, and keeps the bots' queries fresh as it works on them (each
 * call's result names its bot).
 */
export function useUserChat(bots: readonly Bot[], user: string) {
  const [current, setCurrent] = useState(() => ({ user, chat: peekBuilderChat(user) }));
  const chat = current.user === user ? current.chat : peekBuilderChat(user);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const client = useQueryClient();

  useEffect(() => {
    let alive = true;
    setFailed(null);
    const pending = attempt === 0 ? builderChatFor(user) : replaceBuilderChat(user);
    pending.then(
      (next) => alive && setCurrent({ user, chat: next }),
      (error: unknown) => alive && setFailed(errorText(error)),
    );
    return () => { alive = false; };
  }, [user, attempt]);

  const snapshot = useSyncExternalStore(chat ? chat.subscribe : noop, () => chat?.getSnapshot() ?? EMPTY);

  // When a call that changes a bot finishes, or a turn ends, refetch what shows it.
  const seen = useRef<Set<string> | null>(null);
  const wasBusy = useRef(false);
  const refs = useRef(bots);
  refs.current = bots;
  useEffect(() => {
    if (!snapshot.loaded) return;
    const first = seen.current === null;
    seen.current ??= new Set();
    const changed = new Set<string>();
    let list = false;
    for (const message of snapshot.messages) {
      if (message.role !== "assistant") continue;
      for (const part of message.parts) {
        if (part.type !== "tool" || part.state !== "done" || seen.current.has(part.id)) continue;
        seen.current.add(part.id);
        // What the chat held when it opened is already in the queries.
        if (first || !part.name.startsWith("bot__") || LOOKS.has(toolName(part.name))) continue;
        const bot = partBot(part as ToolPart, refs.current);
        if (bot) changed.add(bot);
        else list = true;
      }
    }
    const busy = snapshot.status === "streaming" || snapshot.status === "submitted";
    if (wasBusy.current && !busy) list = true;
    wasBusy.current = busy;
    for (const bot of changed) invalidateDraft(client, bot);
    if (list || changed.size) {
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      void client.invalidateQueries({ queryKey: ["builder"] });
    }
  }, [snapshot, client]);

  // The chat couldn't be set up, or it lost its connection for good.
  const lost = snapshot.status === "error" || (!!snapshot.error && !snapshot.connected);
  const problem = failed ?? (lost ? errorText(snapshot.error) : null);
  return { chat, snapshot, problem, retry: () => setAttempt((count) => count + 1) };
}
