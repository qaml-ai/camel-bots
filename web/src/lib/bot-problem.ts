import { translate as translateText } from "@/i18n";
import type { Bot } from "@/api/types";

/**
 * What stops a bot answering, for the notice above its page's tabs (docs/discord-ui.md): one at a time, in the
 * prototype's order. Its own app was deleted on Discord, or its token stopped working, or that app is turned off, or not
 * connected to Discord (camel bots keeps reconnecting it: nothing to do but know), or its commands and buttons don't
 * reach it; it's paused; its own app isn't
 * in a server where it has channels yet; or its code posts in a channel it isn't added to.
 */
export type BotProblem =
  | { kind: "deleted"; app: string }
  | { kind: "token"; app: string }
  | { kind: "app_off"; app: string }
  | { kind: "disconnected"; app: string; detail: string }
  | { kind: "commands"; app: string; detail: string; fixUrl: string | null }
  | { kind: "paused" }
  | { kind: "not_in_server"; app: string; servers: Array<{ id: string; name: string }> }
  | { kind: "not_added"; channels: Array<{ id: string; name: string | null }>; failures: number };

/** `appServers`: the ids of the servers its own app is in, once known. */
export function botProblem(bot: Pick<Bot, "status" | "app" | "bindings"> & Partial<Pick<Bot, "notAddedChannels">>, appServers?: readonly string[]): BotProblem | null {
  if (bot.app?.status === "deleted") return { kind: "deleted", app: bot.app.name };
  if (bot.app?.status === "needs_token") return { kind: "token", app: bot.app.name };
  if (bot.app?.status === "disabled") return { kind: "app_off", app: bot.app.name };
  if (bot.app?.messages === "not arriving") return { kind: "disconnected", app: bot.app.name, detail: bot.app.problem ?? "" };
  if (bot.app?.commandsProblem) return { kind: "commands", app: bot.app.name, detail: bot.app.commandsProblem, fixUrl: bot.app.commandsFixUrl ?? null };
  if (bot.status === "paused") return { kind: "paused" };
  if (bot.app && appServers) {
    const servers = new Map<string, string>();
    for (const binding of bot.bindings) if (!appServers.includes(binding.guildId)) servers.set(binding.guildId, binding.guildName);
    if (servers.size) return { kind: "not_in_server", app: bot.app.name, servers: [...servers].map(([id, name]) => ({ id, name })) };
  }
  const notAdded = bot.notAddedChannels ?? [];
  if (!notAdded.length) return null;
  return {
    kind: "not_added",
    channels: notAdded.map((channel) => ({ id: channel.channelId, name: channel.channelName })),
    failures: notAdded.reduce((sum, channel) => sum + channel.failures, 0),
  };
}

/** The channels of a `not_added` problem, as a notice names them: `#name`, or "a channel" for one the app can't see. */
export function notAddedNames(channels: Array<{ name: string | null }>): string {
  const named = [...new Set(channels.map((channel) => (channel.name ? `#${channel.name}` : "a channel")))];
  return named.length > 1 ? translateText("{value1} and {value2}", { value1: String(named.slice(0, -1).join(", ")), value2: String(named.at(-1)) }) : named[0]!;
}

/** A token Discord stopped taking within this many minutes of being added: reset again, or posted somewhere public. */
export const SOON_MINUTES = 60;

/** What to say about a token Discord stopped taking `minutes` after it was added, when that was soon: why, and the steps. */
export function tokenResetSoon(app: string, minutes: number | undefined): string | null {
  if (minutes === undefined || minutes > SOON_MINUTES) return null;
  const when = minutes < 1 ? "right after" : minutes === 1 ? "a minute after" : translateText("{value1} minutes after", { value1: String(minutes) });
  return translateText("Discord stopped accepting {value1}'s token {value2} you added it. That happens when Reset Token is clicked again, or the token is pasted somewhere Discord scans (a Discord message, GitHub). On its Bot page, click Reset Token once, copy the token, and paste it here. Then keep it private.", { value1: String(app), value2: String(when) });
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
