import type { BuilderChat } from "./contract";
import { api } from "./index";

/** A builder chat started ahead of its page, for the page to take when it mounts. */
let started: { id: string; chat: Promise<BuilderChat> } | null = null;

/**
 * Start connecting a bot's builder chat now (the bot route's loader), so it loads while the page's code, the person
 * and the bot do. One at a time: starting another bot's drops the one not taken.
 */
export function startBuilderChat(id: string) {
  if (started?.id === id) return;
  dropStarted();
  started = { id, chat: api.builder(id) };
}

/** The chat started for this bot, or a new one. */
export function takeBuilderChat(id: string): Promise<BuilderChat> {
  if (started?.id !== id) return api.builder(id);
  const { chat } = started;
  started = null;
  return chat;
}

function dropStarted() {
  void started?.chat.then((chat) => chat.destroy(), () => {});
  started = null;
}
