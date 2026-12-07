import type { ChatMessage as BuilderChatMessage } from "@camelai/run/chat";
import { createAutocompleteClient, type AutocompleteClient, type BrowserSession, type ChatMessage as AutocompleteChatMessage } from "@hyperwrite/autocomplete";
import { api } from "@/api";
import { splitUserMessage } from "@/lib/preview-news";
import { managerNotice } from "@/lib/workers";

export const AUTOCOMPLETE_BASE_URL = "https://autocomplete.dev";
const MAX_HISTORY_MESSAGES = 12;
const MAX_MESSAGE_CONTENT_LENGTH = 10_000;

/**
 * Convert recent completed camel-builder conversation turns into the `{ role, content }` format
 * expected by HyperWrite Autocomplete. Excludes in-progress/failed messages, internal agent
 * notifications, server-injected lead blocks, and the user's current unsent draft.
 */
export function toAutocompleteMessages(messages: readonly BuilderChatMessage[]): readonly AutocompleteChatMessage[] {
  const completed: AutocompleteChatMessage[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      if (message.status !== "sent" || message.agent || managerNotice(message)) continue;
      const content = splitUserMessage(message).text.trim();
      if (!content) continue;
      completed.push({
        role: "user",
        content: content.length > MAX_MESSAGE_CONTENT_LENGTH ? content.slice(0, MAX_MESSAGE_CONTENT_LENGTH) : content,
      });
      continue;
    }
    if (message.streaming) continue;
    const content = message.parts
      .filter((part): part is Extract<(typeof message.parts)[number], { type: "text" }> => part.type === "text" && !part.streaming)
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join("\n\n");
    if (!content) continue;
    completed.push({
      role: "assistant",
      content: content.length > MAX_MESSAGE_CONTENT_LENGTH ? content.slice(0, MAX_MESSAGE_CONTENT_LENGTH) : content,
    });
  }
  return completed.slice(-MAX_HISTORY_MESSAGES);
}

/** Create a direct-to-HyperWrite autocomplete client backed by the app's authenticated session route. */
export function createBuilderAutocompleteClient(
  getSession: () => Promise<BrowserSession> = () => api.autocompleteSession(),
): AutocompleteClient {
  return createAutocompleteClient({
    baseUrl: AUTOCOMPLETE_BASE_URL,
    getSession,
  });
}
