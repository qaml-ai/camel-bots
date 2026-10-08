import type { ChatSnapshot, ToolPart } from "@camelai/run/chat";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, type Bot, type BuilderChat } from "@/api";
import { invalidateDraft } from "@/api/queries";
import { KICKOFF_KEY } from "@/pages/home/describe-box";

const EMPTY: ChatSnapshot = { status: "connecting", messages: [], inputs: [], error: null, hasOlder: false, connected: false, agentId: null };
const noop = () => () => {};

/** Tool calls that change the draft: when one finishes, the preview and versions refetch. */
export const WRITES = /write|edit|create|delete|patch|apply|save|release|version/i;

/** The bot's builder chat: connects, streams, and keeps the draft's queries fresh as the agent works. */
export function useBuilderChat(bot: Bot) {
  const [chat, setChat] = useState<BuilderChat | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const client = useQueryClient();

  useEffect(() => {
    let alive = true;
    let made: BuilderChat | null = null;
    api.builder(bot.id).then(
      (next) => {
        if (!alive) return next.destroy();
        made = next;
        setChat(next);
      },
      (error: Error) => alive && setFailed(error.message),
    );
    return () => {
      alive = false;
      made?.destroy();
    };
  }, [bot.id]);

  const snapshot = useSyncExternalStore(chat ? chat.subscribe : noop, () => chat?.getSnapshot() ?? EMPTY);

  // A brand-new bot: start the builder on its description, once.
  useEffect(() => {
    if (!chat || snapshot.status === "connecting" || snapshot.messages.length > 0) return;
    let ask: string | null = null;
    try {
      ask = window.sessionStorage.getItem(KICKOFF_KEY(bot.id));
      window.sessionStorage.removeItem(KICKOFF_KEY(bot.id));
    } catch {
      // No storage: the person sends the first message.
    }
    if (ask) void chat.send(ask);
  }, [chat, snapshot.status, snapshot.messages.length, bot.id]);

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

  return { chat, snapshot, failed };
}
