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
  return { names: listed([...new Set(elsewhere.map((server) => server.guildName ?? "a server"))]), one: shown.length === 1 ? shown[0]! : null };
}

/** The servers that show another bot's look now: "Dice Goblins, where goblin-gm's look shows". */
export function otherLooks(servers: readonly ServerIdentity[], botId: string): string | null {
  const found = shownElsewhere(servers, botId);
  return found && `${found.names}, where ${found.one ? `${found.one}'s look shows` : "other bots' looks show"}`;
}

/**
 * For a bot with no look yet, about to get one: where it will show only if it was added before the bot shown there
 * now (which then stays): "in Dice Goblins, only if it was added there before goblin-gm".
 */
export function lookIfFirst(servers: readonly ServerIdentity[], botId: string): string | null {
  const found = shownElsewhere(servers, botId);
  return found && `in ${found.names}, only if it was added there before ${found.one ?? "the bot whose look shows there now"}`;
}
