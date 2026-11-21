import type { ActivityBot } from "@shared/activity";
import type { BotPageSummary } from "@/api/pages";

/** The session bot's page list in the cache: its own, so a renewed session asks for it (and its image key) again. */
export const activityPagesKey = (bot?: string, guild?: string) => ["activity", "pages", ...(bot ? [bot] : []), ...(guild ? [guild] : [])];
/** The bots in the session's server, for the picker and Switch bot. */
export const activityBotsKey = ["activity", "bots"];

/**
 * The Activity's open page: the one pressed, else the session's (a button's `page`), else the one the bot marked to
 * open in Discord (`<Page activity>`), else the first. One no longer in the list counts as none.
 */
export function firstPage(pages: readonly BotPageSummary[] | undefined, picked: string | null, session: string | null): string | null {
  if (!pages) return null;
  const has = (id: string | null) => (id === null ? undefined : pages.find(item => item.id === id));
  return (has(picked) ?? has(session) ?? pages.find(item => item.activity) ?? pages[0])?.id ?? null;
}

/** The web app, where an Activity sends people for what it doesn't have (inside Discord its own host is discordsays.com). */
const WEB_URL = "https://bots.camelai.com";

/**
 * Where a manager changes the bot's settings on the web: its owner, the bot's own dashboard in this server; a server's
 * manager, Settings' Server settings (/settings/servers), the nearest the web goes to one server's bot.
 */
export const settingsUrl = (bot: Pick<ActivityBot, "id" | "rights">, guild: string) =>
  bot.rights === "owner" ? `${WEB_URL}/bots/${encodeURIComponent(bot.id)}/dashboard?server=${encodeURIComponent(guild)}` : `${WEB_URL}/settings/servers`;
