import type { ServerIdentity } from "@/api/types";

/**
 * Where another Camel bot's look shows instead of a bot's. Every Camel bot in a server shows one look: the first one
 * added there with a look of its own (src/discord/server-profiles.ts, `identityOf`). Each says so only where it
 * applies: null when no server of the bot's shows another bot's look.
 */

/** Names in a list, as people say them: "a", "a and b", "a, b and c". */
const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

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
  return found && `${found.names}, where ${found.one ? `${found.one}'s look shows` : "other bots' looks show"}`;
}

/**
 * The same, for a bot getting its first look: the servers where another bot's look will still show, because it was
 * surely added there first (the server's `withLook`). Where that isn't known, nothing is said.
 */
export function otherLooksOnceSet(servers: readonly ServerIdentity[]): string | null {
  const ahead = servers.filter((server) => server.withLook);
  if (!ahead.length) return null;
  const shown = [...new Set(ahead.map((server) => server.withLook!.name))];
  const names = listed([...new Set(ahead.map((server) => server.guildName ?? "a server"))]);
  return `${names}, where ${shown.length === 1 ? `${shown[0]}'s look shows` : "other bots' looks show"}`;
}

/** The same as a sentence of its own: "Dice Goblins shows goblin-gm's look instead". */
export function lookInstead(servers: readonly ServerIdentity[], botId: string): string | null {
  const found = shownElsewhere(servers, botId);
  return found && `${found.names} ${found.many ? "show" : "shows"} ${found.one ? `${found.one}'s look` : "other bots' looks"} instead`;
}

/** Whether any of its servers has another Camel bot in it, whose look may show there once the bot's own is removed. */
export function sharesAServer(servers: readonly ServerIdentity[]): boolean {
  return servers.some((server) => server.others.length + (server.identity ? 1 : 0) > 1);
}
