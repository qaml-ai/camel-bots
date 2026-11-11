import type { BuilderChat } from "@/api";
import { splitPreviewNews } from "./preview-news";

/** The longest message the builder's chat takes, in characters (the server's MAX_MESSAGE refuses longer with a 413). */
export const MAX_MESSAGE = 8_000;
/** The longest a new bot's description can be: its kickoff goes out as "@name <description>" (a name is 32 at most). */
export const MAX_ASK = MAX_MESSAGE - "@ ".length - 32;

/** The builder starts on what the person asked for (all of it, not just the short description), once. */
export const KICKOFF_KEY = (botId: string) => `camel-bots:kickoff:${botId}`;
/** When a kickoff was last sent and not yet known to have arrived: a reload meanwhile doesn't send it again. */
export const KICKOFF_SENDING_KEY = (botId: string) => `camel-bots:kickoff:${botId}:sending`;
/** How long a kickoff on its way is waited for before it's taken as lost and sent again. */
export const KICKOFF_WAIT_MS = 60_000;

type Storage = Pick<globalThis.Storage, "getItem" | "removeItem" | "setItem">;

/** The session's storage, or null where there is none (private modes, blocked storage). */
export function sessionStore(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** Any listed bot still has a kickoff to send or confirm. Even an empty saved key keeps the window out. */
export function pendingKickoff(bots: readonly { id: string }[], storage: Pick<Storage, "getItem"> | null): boolean {
  try {
    return bots.some(bot => storage?.getItem(KICKOFF_KEY(bot.id)) != null || storage?.getItem(KICKOFF_SENDING_KEY(bot.id)) != null);
  } catch {
    return false;
  }
}

/**
 * How a kickoff went: `sent`; `none` (nothing to send, or it's in the chat already); `waiting` (one on its way, from
 * before a reload); `failed` (kept, to try again the next time the chat opens); `too-long` (the server refused it for
 * its length, or a bot token in it: forgotten, since it would fail again).
 */
export type KickoffResult = "sent" | "none" | "waiting" | "failed" | "too-long";

/** When a kickoff on its way from before a reload stops being waited for (and is sent again if it hasn't arrived). */
export function kickoffWaitsUntil(botId: string, storage: Pick<Storage, "getItem"> | null): number | null {
  try {
    const since = Number(storage?.getItem(KICKOFF_SENDING_KEY(botId)));
    return since ? since + KICKOFF_WAIT_MS : null;
  } catch {
    return null;
  }
}

/** Refused for what it says (too long, or holding a bot token): it would fail again. */
const tooLong = (error: unknown) => {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  return status === 413 || code === "message_too_long" || code === "token_in_message";
};

/**
 * Start a brand-new bot's builder on what was asked for, "@name <ask>": send it, and forget it only once it was sent.
 * One that failed (refused, or the connection dropped) stays in storage, for the next time the chat opens; one too
 * long to send is dropped. It's marked as on its way before it goes, so a reload before the answer doesn't send it
 * twice: it's waited for, and sent again only if it hasn't arrived after a minute. `send` names the bot itself (the
 * chat page's sends "@name <ask>"); the chat holds it as "@name ask".
 */
export async function kickoff(chat: Pick<BuilderChat, "send" | "getSnapshot">, bot: { id: string; name: string }, storage: Storage | null, now = Date.now()): Promise<KickoffResult> {
  const key = KICKOFF_KEY(bot.id);
  const sending = KICKOFF_SENDING_KEY(bot.id);
  const read = (name: string) => {
    try {
      return storage?.getItem(name) ?? null;
    } catch {
      // No storage: the person sends the first message.
      return null;
    }
  };
  const forget = (...names: string[]) => {
    for (const name of names)
      try {
        storage?.removeItem(name);
      } catch {
        // Storage that reads but can't remove: nothing more to do.
      }
  };
  const ask = read(key);
  if (!ask) return "none";
  // Sent before, though its answer was lost: forgotten, not sent again. Only as camel-builder has it, naming the bot: the
  // same words about another bot, or without the name, aren't it.
  const sentAs = `@${bot.name} ${ask}`;
  if (chat.getSnapshot().messages.some((entry) => entry.role === "user" && entry.status !== "failed" && splitPreviewNews(entry.text).text === sentAs)) {
    forget(key, sending);
    return "none";
  }
  // On its way from before a reload: wait for it, rather than send it twice. While camel-builder is busy, a message
  // queued behind its turn isn't in the history yet, so it's waited for past the minute too. A mark from the future
  // (the clock was set back) is stale.
  const since = Number(read(sending));
  const { status } = chat.getSnapshot();
  const busy = status === "streaming" || status === "submitted";
  if (since && since <= now && (now - since < KICKOFF_WAIT_MS || busy)) return "waiting";
  try {
    storage?.setItem(sending, String(now));
  } catch {
    // Without storage it can't be marked: a reload mid-send is the only way to send it twice.
  }
  let sent: unknown;
  try {
    sent = await chat.send(ask);
  } catch (error) {
    if (tooLong(error)) {
      forget(key, sending);
      return "too-long";
    }
    forget(sending);
    return "failed";
  }
  // The chat client reports a failed send on the message (its status), not by throwing.
  const id = (sent as { id?: unknown } | undefined)?.id;
  const message = typeof id === "string" ? chat.getSnapshot().messages.find((entry) => entry.id === id) : undefined;
  if (message?.role === "user" && message.status === "failed") {
    if (tooLong(message.error)) {
      forget(key, sending);
      return "too-long";
    }
    forget(sending);
    return "failed";
  }
  forget(key, sending);
  return "sent";
}
