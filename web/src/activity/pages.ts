import type { BotPageSummary } from "@/api/pages";

/** The session bot's page list in the cache: its own, so a renewed session asks for it (and its image key) again. */
export const activityPagesKey = (bot?: string, guild?: string) => ["activity", "pages", ...(bot ? [bot] : []), ...(guild ? [guild] : [])];

/**
 * The Activity's open page: the one pressed, else the session's (a button's `page`), else the one the bot marked to
 * open in Discord (`<Page activity>`), else the first. One no longer in the list counts as none.
 */
export function firstPage(pages: readonly BotPageSummary[] | undefined, picked: string | null, session: string | null): string | null {
  if (!pages) return null;
  const has = (id: string | null) => (id === null ? undefined : pages.find(item => item.id === id));
  return (has(picked) ?? has(session) ?? pages.find(item => item.activity) ?? pages[0])?.id ?? null;
}
