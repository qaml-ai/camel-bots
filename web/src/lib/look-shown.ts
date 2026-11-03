import { translate as translateText } from "@/i18n";
import type { ServerIdentity } from "@/api/types";

/**
 * Where another Camel bot's look shows instead of a bot's. Every Camel bot in a server shows one look: the first one
 * added there with a look of its own (src/discord/server-profiles.ts, `identityOf`). Each says so only where it
 * applies: null when no server of the bot's shows another bot's look.
 */

/** Names in a list, as people say them: "a", "a and b", "a, b and c". */
const listed = (names: string[]) => (names.length < 2 ? names.join("") : translateText("{value1} and {value2}", { value1: String(names.slice(0, -1).join(", ")), value2: String(names.at(-1)) }));

function shownElsewhere(servers: readonly ServerIdentity[], botId: string) {
  const elsewhere = servers.filter((server) => server.identity && server.identity.id !== botId);
  if (!elsewhere.length) return null;
  const shown = [...new Set(elsewhere.map((server) => server.identity!.name))];
  const names = [...new Set(elsewhere.map((server) => server.guildName ?? "a server"))];
  return { names: listed(names), many: names.length > 1, one: shown.length === 1 ? shown[0]! : null };
}

/** The servers that show another bot's look now: "Dice Goblins, where goblin-gm's look shows". */
export function otherLooks(servers: readonly ServerIdentity[], botId: string): string | null {
  const found = shownElsewhere(servers, botId);
  return found && translateText("{value1}, where {value2}", { value1: String(found.names), value2: String((found.one ? translateText("{value1}'s look shows", { value1: String(found.one) }) : translateText("other bots' looks show"))) });
}

/**
 * The same, for a bot getting its first look: the servers where another bot's look will still show, because it was
 * added there first, an unknown add time counting as first (the server's `withLook`).
 */
export function otherLooksOnceSet(servers: readonly ServerIdentity[]): string | null {
  const ahead = servers.filter((server) => server.withLook);
  if (!ahead.length) return null;
  const shown = [...new Set(ahead.map((server) => server.withLook!.name))];
  const names = listed([...new Set(ahead.map((server) => server.guildName ?? "a server"))]);
  return translateText("{value1}, where {value2}", { value1: String(names), value2: String((shown.length === 1 ? translateText("{value1}'s look shows", { value1: String(shown[0]) }) : translateText("other bots' looks show"))) });
}

/** The same as a sentence of its own: "Dice Goblins shows goblin-gm's look instead". */
export function lookInstead(servers: readonly ServerIdentity[], botId: string): string | null {
  const found = shownElsewhere(servers, botId);
  return found && translateText("{value1} {value2} {value3} instead", { value1: String(found.names), value2: String((found.many ? translateText("show") : translateText("shows"))), value3: String((found.one ? translateText("{value1}'s look", { value1: String(found.one) }) : translateText("other bots' looks"))) });
}

/** Whether any of its servers has another Camel bot in it, whose look may show there once the bot's own is removed. */
export function sharesAServer(servers: readonly ServerIdentity[]): boolean {
  return servers.some((server) => server.others.length + (server.identity ? 1 : 0) > 1);
}
