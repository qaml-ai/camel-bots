/**
 * Channels an app can't view, from its gateway. From 2026-11-16 Discord sends every bot such channels obfuscated
 * (CHANNEL_OBFUSCATED, src/discord/api.ts): in GUILD_CREATE, and as a CHANNEL_UPDATE when the app loses View Channel;
 * a CHANNEL_UPDATE in full when it gets it back. A channel a bot is added to that its app can't view sends it nothing,
 * while its slash commands still work: those are kept (discord_hidden_channels) for the watcher's `hidden_channels`
 * finding. Names are never read from an obfuscated channel (it's `___hidden___`).
 */

import type { Snowflake } from "../types.ts";
import { isObfuscated, isSnowflake } from "./api.ts";

export interface ChannelVisibility {
  guild: Snowflake;
  /** Sent obfuscated: the app can't view them. */
  hidden: Snowflake[];
  /** Sent in full. */
  visible: Snowflake[];
  /** Every channel of the guild (GUILD_CREATE): any not hidden here is visible. */
  complete: boolean;
}

interface RawChannel {
  id?: unknown;
  guild_id?: unknown;
  name?: string | null;
  flags?: number | null;
}

/** What a dispatch says of which channels the app can view, or null when it says nothing. */
export function channelVisibility(type: string, data: unknown): ChannelVisibility | null {
  const d = data as Record<string, unknown> | null;
  if (!d) return null;
  if (type === "GUILD_CREATE") {
    if (d.unavailable || !isSnowflake(d.id)) return null;
    const channels = ((d.channels as RawChannel[] | undefined) ?? []).filter((c) => isSnowflake(c.id));
    return {
      guild: d.id, complete: true,
      hidden: channels.filter(isObfuscated).map((c) => c.id as Snowflake),
      visible: channels.filter((c) => !isObfuscated(c)).map((c) => c.id as Snowflake),
    };
  }
  if (type === "CHANNEL_CREATE" || type === "CHANNEL_UPDATE") {
    const c = d as RawChannel;
    if (!isSnowflake(c.id) || !isSnowflake(c.guild_id)) return null;
    return isObfuscated(c) ? { guild: c.guild_id, hidden: [c.id], visible: [], complete: false } : { guild: c.guild_id, hidden: [], visible: [c.id], complete: false };
  }
  return null;
}
