import type { ChatMessage as BuilderChatMessage } from "@camelai/run/chat";
import { createAutocompleteClient, type AutocompleteClient, type BrowserSession, type ChatMessage as AutocompleteChatMessage } from "@hyperwrite/autocomplete";
import { api, type Bot } from "@/api";
import { slugName } from "@/lib/naming";
import { splitUserMessage } from "@/lib/preview-news";
import { managerNotice } from "@/lib/workers";

export const AUTOCOMPLETE_BASE_URL = "https://autocomplete.dev";
const MAX_HISTORY_MESSAGES = 12;
const MAX_MESSAGE_CONTENT_LENGTH = 10_000;
const MAX_DESCRIPTION_LENGTH = 160;
const MAX_CHANNEL_NAMES = 5;
const MAX_OTHER_BOTS = 8;

/**
 * Product-level writing guidance for HyperWrite Autocomplete (`system_prompt`, <= 2,000 chars).
 * Static and free of user PII.
 */
export const AUTOCOMPLETE_SYSTEM_PROMPT =
  "Complete the user's message to camel-builder, an AI Discord bot builder. " +
  "The user describes a Discord bot or asks for changes (commands, embeds, roles, welcome messages, moderation, schedules, polls, voice, or dashboards); " +
  "camel-builder builds and tests the bot, and the user publishes it to Discord when ready. " +
  "Keep completions concise, natural, and specific to building or updating a Discord bot.";

function singleLine(text: string, maxLength: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * Build short, PII-free reference context for HyperWrite Autocomplete (`additional_context`, <= 12,000 chars)
 * describing the currently focused Discord bot, its test/Discord channels, and other bot names.
 * Never includes emails, usernames, or internal/Discord IDs.
 */
export function buildAutocompleteAdditionalContext(options: {
  bot: Bot | null;
  bots?: readonly Bot[];
}): string | undefined {
  const lines: string[] = [];
  const { bot, bots = [] } = options;

  if (bot) {
    const botName = singleLine(bot.name, 64);
    if (botName) {
      lines.push(`Current bot: @${botName} (status: ${bot.status})`);
      const testSlug = slugName(botName);
      if (testSlug) lines.push(`Test channel: #try-${testSlug}`);
    }
    const description = singleLine(bot.description ?? "", MAX_DESCRIPTION_LENGTH);
    if (description) lines.push(`Bot description: ${description}`);

    const channels: string[] = [];
    let hearsAllChannels = false;
    for (const binding of bot.bindings ?? []) {
      if (binding.allChannels) {
        hearsAllChannels = true;
        continue;
      }
      if (!binding.channelId || !binding.channelName || binding.channelName === "a channel") continue;
      const channelName = singleLine(binding.channelName.replace(/^#+/, ""), 64);
      if (channelName && !channels.includes(channelName)) {
        channels.push(channelName);
        if (channels.length >= MAX_CHANNEL_NAMES) break;
      }
    }
    if (channels.length) {
      lines.push(`Discord channels: #${channels.join(", #")}`);
    } else if (hearsAllChannels) {
      lines.push("Discord channels: all channels in server");
    }
  }

  const otherNames: string[] = [];
  for (const candidate of bots) {
    if (bot && candidate.id === bot.id) continue;
    const name = singleLine(candidate.name, 64);
    if (name && !otherNames.includes(name)) {
      otherNames.push(name);
      if (otherNames.length >= MAX_OTHER_BOTS) break;
    }
  }
  if (otherNames.length) {
    lines.push(`Other bots: ${otherNames.map((name) => `@${name}`).join(", ")}`);
  }

  return lines.length ? lines.join("\n") : undefined;
}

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
