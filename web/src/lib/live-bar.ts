import { translate as translateText } from "@/i18n";
import type { Bot } from "@/api/types";
import { chatsInDms } from "@shared/no-server";

/** What the chat's bar above the message box says of a bot, and its one action; null when it's live as saved, and in a channel. */
export interface LiveBarState {
  text: string;
  action: "publish" | "add";
}

/**
 * The chat's bar for the bot it's about (pages/discord/chat/live-bar.tsx): saved changes not live (`pending`, as
 * usePending counts them), or never published once it has a command, offer Publish; published in no channel, Add to a
 * channel (one that chats in DMs answers its owner there, but nobody in a server). Nothing for a paused bot, or one
 * whose own app isn't ready (the bot's page says what to fix first).
 */
export function liveBar(bot: Pick<Bot, "status" | "releasedVersion" | "bindings" | "app" | "chatsInDms">, { pending, commands }: { pending: number; commands: number }): LiveBarState | null {
  if (bot.status === "paused" || (bot.app && bot.app.status !== "ready")) return null;
  if (bot.releasedVersion === null) return commands > 0 ? { text: "isn't live yet: publish it so people can use it in Discord.", action: "publish" } : null;
  if (pending > 0) return { text: translateText("has {value1} not live yet: Discord still runs version {value2}.", { value1: String((pending === 1 ? translateText("a change") : translateText("{value1} changes", { value1: String(pending) }))), value2: String(bot.releasedVersion) }), action: "publish" };
  if (!bot.bindings.length) {
    return { text: chatsInDms(bot) ? "works in your DMs with camelBot, but nobody in a server can use it yet." : "is live, but in no channel, so it answers nobody yet.", action: "add" };
  }
  return null;
}

/**
 * Whether liveBar's null for `bot` is its answer, not only what hasn't loaded yet: a bot never published waits for its
 * check (its commands), a published one for its versions (changes not live). Paused, or its own app not ready: there's
 * no bar either way. Until it's settled, nothing takes the bar's place (lib/announcement.ts).
 */
export function liveBarSettled(bot: Pick<Bot, "status" | "releasedVersion" | "app">, loaded: { versions: boolean; check: boolean }): boolean {
  if (bot.status === "paused" || (bot.app && bot.app.status !== "ready")) return true;
  return bot.releasedVersion === null ? loaded.check : loaded.versions;
}
