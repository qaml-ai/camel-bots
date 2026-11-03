import { translate as translateText } from "@/i18n";
import type { BotReach } from "@/api/types";

/**
 * Why a bot under its own app misses messages while its slash commands still work, for the notice above its page's
 * tabs, after `botProblem`'s (docs/discord-ui.md): its app's role can't see (or post in) a channel it's added to; a voice
 * bot's app lacks Connect or Speak in one of its servers (on either app); or,
 * for a bot whose code reads messages, its owner wrote in a channel it isn't added to, or Message Content is off.
 */
export type ReachProblem =
  | { kind: "blocked"; channel: { id: string; name: string | null }; missing: string[] }
  | { kind: "unheard"; channel: { id: string; guildId: string; name: string | null } }
  | { kind: "voice"; guild: { id: string; name: string | null }; missing: string[]; grantUrl: string }
  | { kind: "content_off" };

/**
 * `reads`: its code handles messages (a bot of slash commands only needn't hear its owner chat elsewhere);
 * `contentOff`: its own app is ready with Message Content off.
 */
export function reachProblem(reach: BotReach | undefined, { reads, contentOff }: { reads: boolean; contentOff: boolean }): ReachProblem | null {
  const blocked = reach?.blocked[0];
  if (blocked) return { kind: "blocked", channel: { id: blocked.channelId, name: blocked.channelName }, missing: blocked.missing };
  // A voice bot whose app can't join (or talk in) a server's voice channels: one added before it listened, usually.
  const voice = reach?.voice?.[0];
  if (voice) return { kind: "voice", guild: { id: voice.guildId, name: voice.guildName }, missing: voice.missing, grantUrl: voice.grantUrl };
  if (!reads) return null;
  const unheard = reach?.unheard[0];
  if (unheard) return { kind: "unheard", channel: { id: unheard.channelId, guildId: unheard.guildId, name: unheard.channelName } };
  return contentOff ? { kind: "content_off" } : null;
}

/** "#name", or "a channel" for one the app can't name. */
export const channelLabel = (name: string | null) => (name ? `#${name}` : "a channel");

/** "A", "A and B", "A, B and C". */
export function listed(names: string[]): string {
  return names.length > 1 ? translateText("{value1} and {value2}", { value1: String(names.slice(0, -1).join(", ")), value2: String(names.at(-1)) }) : (names[0] ?? "");
}
