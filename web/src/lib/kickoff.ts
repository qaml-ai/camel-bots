import type { BuilderChat } from "@/api";

/** The longest message the builder's chat takes, in characters (the server's MAX_MESSAGE refuses longer with a 413). */
export const MAX_MESSAGE = 8_000;

/** The builder starts on what the person asked for (all of it, not just the short description), once. */
export const KICKOFF_KEY = (botId: string) => `camel-bots:kickoff:${botId}`;

type Storage = Pick<globalThis.Storage, "getItem" | "removeItem">;

/** The session's storage, or null where there is none (private modes, blocked storage). */
export function sessionStore(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Start a brand-new bot's builder on what was asked for: send it, and forget it only once it was sent. One that
 * failed (refused, or the connection dropped) stays in storage, for the next time the chat opens. The chat is the
 * person's one conversation about all their bots, so it may hold messages already. Returns whether it sent one.
 */
export async function kickoff(chat: Pick<BuilderChat, "send" | "getSnapshot">, bot: { id: string; name: string }, storage: Storage | null): Promise<boolean> {
  const botId = bot.id;
  let ask: string | null = null;
  try {
    ask = storage?.getItem(KICKOFF_KEY(botId)) ?? null;
  } catch {
    // No storage: the person sends the first message.
  }
  if (!ask) return false;
  // Sent before, though its answer was lost (as it was asked, or as the server sends it from the bot's page, naming the
  // bot first): forgotten, not sent again.
  const sentAs = [ask, `@${bot.name} ${ask}`];
  if (chat.getSnapshot().messages.some((entry) => entry.role === "user" && sentAs.includes(entry.text))) {
    try {
      storage?.removeItem(KICKOFF_KEY(botId));
    } catch {
      // Storage that reads but can't remove: nothing more to do.
    }
    return false;
  }
  let sent: unknown;
  try {
    sent = await chat.send(ask);
  } catch {
    return false;
  }
  // The chat client reports a failed send on the message (its status), not by throwing.
  const id = (sent as { id?: unknown } | undefined)?.id;
  const message = typeof id === "string" ? chat.getSnapshot().messages.find((entry) => entry.id === id) : undefined;
  if (message?.role === "user" && message.status === "failed") return false;
  try {
    storage?.removeItem(KICKOFF_KEY(botId));
  } catch {
    // Storage that reads but can't remove: nothing more to do.
  }
  return true;
}
