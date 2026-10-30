import type { Guild } from "@/api";

/**
 * What an own app's servers say now against `before`, those it was in as the watch started (null until known: nothing
 * has joined yet). `guild`: a server it joined that the person can pick a channel in: `waitingFor` when it's that one,
 * else the first. `unlisted`: servers it joined that aren't in the list of those they manage, which may be older than
 * the server.
 */
export function appJoined(before: ReadonlySet<string> | null, servers: readonly string[] | undefined, managed: readonly Pick<Guild, "id" | "canManage">[] | undefined, waitingFor?: string): { guild: string | null; unlisted: string[] } {
  if (!before || !servers || !managed) return { guild: null, unlisted: [] };
  const added = servers.filter((id) => !before.has(id));
  const theirs = added.filter((id) => managed.some((guild) => guild.id === id && guild.canManage));
  return {
    guild: waitingFor && theirs.includes(waitingFor) ? waitingFor : (theirs[0] ?? null),
    unlisted: added.filter((id) => !managed.some((guild) => guild.id === id)),
  };
}
