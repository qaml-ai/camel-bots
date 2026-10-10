import type { Bot } from "@/api/types";

/**
 * What stops a bot answering, for the notice above its page's tabs (docs/discord-ui.md): one at a time, in the
 * prototype's order. Its own app's token stopped working, or that app is turned off, or not connected to Discord (camel
 * bots keeps reconnecting it: nothing to do but know); it's paused; or its own app isn't
 * in a server where it has channels yet.
 */
export type BotProblem =
  | { kind: "token"; app: string }
  | { kind: "app_off"; app: string }
  | { kind: "disconnected"; app: string; detail: string }
  | { kind: "paused" }
  | { kind: "not_in_server"; app: string; servers: Array<{ id: string; name: string }> };

/** `appServers`: the ids of the servers its own app is in, once known. */
export function botProblem(bot: Pick<Bot, "status" | "app" | "bindings">, appServers?: readonly string[]): BotProblem | null {
  if (bot.app?.status === "needs_token") return { kind: "token", app: bot.app.name };
  if (bot.app?.status === "disabled") return { kind: "app_off", app: bot.app.name };
  if (bot.app?.messages === "not arriving") return { kind: "disconnected", app: bot.app.name, detail: bot.app.problem ?? "" };
  if (bot.status === "paused") return { kind: "paused" };
  if (!bot.app || !appServers) return null;
  const servers = new Map<string, string>();
  for (const binding of bot.bindings) if (!appServers.includes(binding.guildId)) servers.set(binding.guildId, binding.guildName);
  return servers.size ? { kind: "not_in_server", app: bot.app.name, servers: [...servers].map(([id, name]) => ({ id, name })) } : null;
}

/** How long to keep asking Discord for a server after its add page was opened: it may have been closed or cancelled. */
export const WAIT_MS = 5 * 60_000;

/** Servers whose add page was opened, and when. */
export interface Wait {
  ids: string[];
  since: number;
}

/** The servers still waited for: not in the app's servers yet, and asked for less than `WAIT_MS` ago. */
export function stillWaiting(wait: Wait | null, servers: readonly string[] | undefined, now: number): string[] {
  if (!wait || now - wait.since >= WAIT_MS) return [];
  return wait.ids.filter((id) => !servers?.includes(id));
}
