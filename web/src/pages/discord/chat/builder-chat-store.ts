import { api, type BuilderChat } from "@/api";

type HeldChat = { user: string; pending: Promise<BuilderChat>; chat: BuilderChat | null };
let held: HeldChat | null = null;

/** The signed-in person's chat with camel-builder, kept while the app is open: a ChatPage remount reuses it. */
export function peekBuilderChat(user: string): BuilderChat | null {
  return held?.user === user ? held.chat : null;
}

export function builderChatFor(user: string): Promise<BuilderChat> {
  return held?.user === user ? held.pending : replaceBuilderChat(user);
}

export function replaceBuilderChat(user: string): Promise<BuilderChat> {
  resetBuilderChats();
  const pending = Promise.resolve().then(() => api.builder()).then((chat) => {
    if (held !== entry) {
      chat.destroy();
      throw new Error("Builder chat was replaced");
    }
    entry.chat = chat;
    return chat;
  }).catch((error: unknown) => {
    if (held === entry) held = null;
    throw error;
  });
  const entry: HeldChat = { user, pending, chat: null };
  held = entry;
  return pending;
}

export function resetBuilderChats(): void {
  const previous = held;
  held = null;
  previous?.chat?.destroy();
}
