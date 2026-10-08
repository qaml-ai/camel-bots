import { useCallback, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { api, ApiError, type EventOutcome, type OutgoingMessage, type PreviewRequest } from "@/api";
import { errorText } from "@/api/queries";

/** The preview channel's messages, kept per bot while the page is open (switching tabs keeps them). */

export interface PreviewEntry {
  id: string;
  at: number;
  author: "me" | "bot" | "system";
  message: OutgoingMessage;
  /** For a bot reply: what it answered ("used /roll", "clicked Roll again"). */
  trigger?: string;
  reactions?: string[];
  pending?: boolean;
  outcome?: EventOutcome;
  /** For a failed event: what it was, in words ("/roll"). */
  failedOn?: string;
}

const stores = new Map<string, { entries: PreviewEntry[]; listeners: Set<() => void> }>();
function store(botId: string) {
  let found = stores.get(botId);
  if (!found) stores.set(botId, (found = { entries: [], listeners: new Set() }));
  return found;
}
function update(botId: string, change: (entries: PreviewEntry[]) => PreviewEntry[]) {
  const target = store(botId);
  target.entries = change(target.entries);
  for (const listener of target.listeners) listener();
}

let counter = 0;
const nextId = () => `p${Date.now()}-${counter++}`;

function describe(request: PreviewRequest, label?: string): string {
  if (request.kind === "command") return `/${request.command}`;
  if (request.kind === "interaction") return label ? `“${label}”` : "a button";
  return "your message";
}

export function usePreview(botId: string, botName: string) {
  const target = store(botId);
  const entries = useSyncExternalStore(
    (listener) => {
      target.listeners.add(listener);
      return () => target.listeners.delete(listener);
    },
    () => target.entries,
  );

  const run = useCallback(
    async (request: PreviewRequest, mine: OutgoingMessage | null, trigger: string | undefined, label?: string) => {
      const ownId = nextId();
      const waiting = nextId();
      update(botId, (list) => [
        ...list,
        ...(mine ? [{ id: ownId, at: Date.now(), author: "me" as const, message: mine }] : []),
        { id: waiting, at: Date.now(), author: "bot" as const, message: {}, pending: true, trigger },
      ]);
      try {
        const result = await api.preview(botId, request);
        update(botId, (list) => {
          const out = list.filter((entry) => entry.id !== waiting);
          if (!result.outcome.ok) {
            out.push({ id: waiting, at: Date.now(), author: "bot", message: {}, trigger, outcome: result.outcome, failedOn: describe(request, label) });
            return out;
          }
          let first = true;
          for (const action of result.actions) {
            if (action.type === "react" && action.emoji) {
              const own = out.find((entry) => entry.id === ownId);
              if (own) own.reactions = [...(own.reactions ?? []), action.emoji];
            } else if (action.type === "edit" && action.message) {
              const last = [...out].reverse().find((entry) => entry.author === "bot" && !entry.pending);
              if (last) Object.assign(last, { message: action.message });
            } else if (action.message) {
              out.push({ id: nextId(), at: Date.now(), author: "bot", message: action.message, trigger: first ? trigger : undefined, outcome: first ? result.outcome : undefined });
              first = false;
            }
          }
          if (first) {
            const content = request.kind === "message" ? "No reply. Mention the bot or use a command to get its attention." : "The bot finished without replying.";
            out.push({ id: waiting, at: Date.now(), author: "system", message: { content }, outcome: result.outcome });
          }
          return [...out];
        });
      } catch (error) {
        // The draft doesn't build: that's the bot's problem to show here, not a toast.
        if (error instanceof ApiError && error.status === 422) {
          const outcome: EventOutcome = { ok: false, error: error.message.replace(/^The draft does not build:\s*/, ""), reason: "build", wallMs: 0, logs: [] };
          update(botId, (list) => list.map((entry) => (entry.id === waiting ? { ...entry, pending: false, outcome, failedOn: describe(request, label) } : entry)));
          return;
        }
        update(botId, (list) => list.filter((entry) => entry.id !== waiting));
        toast.error(errorText(error));
      }
    },
    [botId],
  );

  return {
    entries,
    sendText: (content: string) => run({ kind: "message", content }, { content }, undefined),
    sendCommand: (command: string, options: Record<string, string | number | boolean>) =>
      run({ kind: "command", command, options }, null, `used /${botName} ${command}`),
    click: (customId: string, label: string, values?: string[]) => run({ kind: "interaction", customId, values }, null, `clicked ${label}`, label),
    async reset() {
      try {
        await api.resetPreview(botId);
        update(botId, (list) => [...list, { id: nextId(), at: Date.now(), author: "system", message: { content: "Test data reset. The bot starts fresh." } }]);
      } catch (error) {
        toast.error(errorText(error));
      }
    },
    clear: () => update(botId, () => []),
  };
}
