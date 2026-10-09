import type { Channel } from "@/api";

/** Where the user last added a bot, kept in this browser: "Add to Discord" starts there next time. */
export interface LastPlace {
  guildId: string;
  channelId: string;
}

const KEY = "camel-bots:last-place";

export function lastPlace(): LastPlace | null {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<LastPlace> | null;
    return typeof value?.guildId === "string" && typeof value.channelId === "string" ? { guildId: value.guildId, channelId: value.channelId } : null;
  } catch {
    return null;
  }
}

export function rememberPlace(place: LastPlace) {
  try {
    localStorage.setItem(KEY, JSON.stringify(place));
  } catch {
    // Storage off (a private window, say): nothing to remember with.
  }
}

/**
 * The channel to suggest for a bot in a server: one named after it, else the one last used there, else #general; never
 * one it's in already.
 */
export function suggestChannel(channels: Channel[], botName: string, taken: Set<string>, last: LastPlace | null): Channel | null {
  const free = channels.filter((channel) => !taken.has(channel.id));
  const named = (name: string) => free.find((channel) => channel.name.toLowerCase() === name.toLowerCase());
  return named(botName) ?? free.find((channel) => channel.id === last?.channelId) ?? named("general") ?? null;
}
