import type { ToolPart } from "@camelai/run/chat";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Bot, BuilderChat, BuilderSnapshot } from "@/api";
import { releaseBuilderChat, takeBuilderChat } from "@/api/builder-start";
import { errorText, invalidateDraft } from "@/api/queries";
import { KICKOFF_KEY } from "@/pages/home/describe-box";

const EMPTY: BuilderSnapshot = { loaded: false, status: "connecting", messages: [], inputs: [], error: null, hasOlder: false, connected: false, agentId: null };
const noop = () => () => {};

/** Tool calls that change the draft: when one finishes, the preview and versions refetch. */
export const WRITES = /write|edit|create|delete|patch|apply|save|release|version/i;

/** The bot's builder chat: connects, streams, and keeps the draft's queries fresh as the agent works. */
export function useBuilderChat(bot: Bot) {
  const [chat, setChat] = useState<BuilderChat | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const client = useQueryClient();

  useEffect(() => {
    let alive = true;
    let made: BuilderChat | null = null;
    setFailed(null);
    setChat(null);
    // Started by the route when it was opened, or now (again, after a retry).
    takeBuilderChat(bot.id).then(
      (next) => {
        if (!alive) return next.destroy();
        made = next;
        setChat(next);
      },
      (error: unknown) => alive && setFailed(errorText(error)),
    );
    return () => {
      alive = false;
      releaseBuilderChat(bot.id);
      made?.destroy();
    };
  }, [bot.id, attempt]);

  const snapshot = useSyncExternalStore(chat ? chat.subscribe : noop, () => chat?.getSnapshot() ?? EMPTY);

  // A brand-new bot: start the builder on what was asked, once, when the chat is up (kept until then). The chat is the
  // person's one conversation about all their bots, so it may hold other bots' messages already: what was asked is
  // taken out of storage as it is sent, which keeps it to once.
  useEffect(() => {
    if (!chat || !snapshot.loaded || !snapshot.connected || snapshot.status === "connecting" || snapshot.status === "error") return;
    let ask: string | null = null;
    try {
      ask = window.sessionStorage.getItem(KICKOFF_KEY(bot.id));
      window.sessionStorage.removeItem(KICKOFF_KEY(bot.id));
    } catch {
      // No storage: the person sends the first message.
    }
    if (ask) void chat.send(ask);
  }, [chat, snapshot.loaded, snapshot.connected, snapshot.status, bot.id]);

  // Refetch the draft when a write finishes or a turn ends.
  const seen = useRef(new Set<string>());
  const wasBusy = useRef(false);
  useEffect(() => {
    let changed = false;
    for (const message of snapshot.messages) {
      if (message.role !== "assistant") continue;
      for (const part of message.parts) {
        if (part.type !== "tool" || part.state !== "done" || seen.current.has(part.id)) continue;
        seen.current.add(part.id);
        if (WRITES.test((part as ToolPart).name)) changed = true;
      }
    }
    const busy = snapshot.status === "streaming" || snapshot.status === "submitted";
    if (wasBusy.current && !busy) changed = true;
    wasBusy.current = busy;
    if (changed) invalidateDraft(client, bot.id);
  }, [snapshot, client, bot.id]);

  // The chat could not be set up, or it lost its connection to the builder for good.
  const lost = snapshot.status === "error" || (!!snapshot.error && !snapshot.connected);
  const problem = failed ? { text: failed, detail: null } : lost ? { text: "We couldn't reach it. Try again in a moment.", detail: errorText(snapshot.error) } : null;
  return { chat, snapshot, problem, retry: () => setAttempt((count) => count + 1) };
}
