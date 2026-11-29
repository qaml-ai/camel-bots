/**
 * The places on a bot's page that a link can open (docs/discord-ui.md): its tabs, and the Settings, Share and Editors
 * rows, windows and dialogs inside them. camel-builder links the person to the exact one (src/api/bot-page-view.ts,
 * `bot_page`); the web app opens it (web/src/router.tsx `open`, pages/discord/bot/linked-place.tsx) and draws a link to
 * one in the chat as a pill named `bot › label` (components/discord/page-link.tsx). `label` is the page's own words.
 *
 * The web app imports this file too, as `@shared/bot-page-places` (web/vite.config.ts).
 */
import type { SafetyKind } from "./safety-limits.ts";
import { canParseUrl } from "./url.ts";

export type BotPageTab = "activity" | "versions" | "dashboard" | "channels" | "share" | "settings" | "editors";

export const BOT_PAGE_PLACES = {
  // Its tabs.
  activity: { tab: "activity", label: "Activity" },
  versions: { tab: "versions", label: "Versions" },
  dashboard: { tab: "dashboard", label: "Dashboard" },
  channels: { tab: "channels", label: "Channels" },
  share: { tab: "share", label: "Share" },
  settings: { tab: "settings", label: "Settings" },
  editors: { tab: "editors", label: "Editors" },
  // Settings: rows (scrolled to and lit up) and windows (opened).
  app: { tab: "settings", label: "Discord app" },
  "one-screen": { tab: "settings", label: "Add to Discord in one screen" },
  name: { tab: "settings", label: "Name" },
  picture: { tab: "settings", label: "Picture" },
  look: { tab: "settings", label: "Look in Discord" },
  profile: { tab: "settings", label: "More profile options" },
  voice: { tab: "settings", label: "Voice" },
  config: { tab: "settings", label: "Configuration" },
  secrets: { tab: "settings", label: "Secrets" },
  safety: { tab: "settings", label: "Safety limits" },
  webhooks: { tab: "settings", label: "Webhooks" },
  more: { tab: "settings", label: "Pause, download or delete" },
  // Share: the link anyone can post (Camel's app). Named as the tab: the section's own title says whether it's on.
  "public-link": { tab: "share", label: "Share" },
  // Editors: its dialogs.
  "add-editor": { tab: "editors", label: "Add an editor" },
  transfer: { tab: "editors", label: "Transfer ownership" },
  history: { tab: "editors", label: "Who changed what" },
} as const satisfies Record<string, { tab: BotPageTab; label: string }>;

export type BotPagePlace = keyof typeof BOT_PAGE_PLACES;
export const BOT_PAGE_PLACE_IDS = Object.keys(BOT_PAGE_PLACES) as [BotPagePlace, ...BotPagePlace[]];
export const isBotPagePlace = (value: unknown): value is BotPagePlace => typeof value === "string" && Object.hasOwn(BOT_PAGE_PLACES, value);

/** Whether a place is a whole tab (its address names only the tab), not something in one. */
export const isTabPlace = (place: BotPagePlace): boolean => BOT_PAGE_PLACES[place].tab === place;

/** The place an address opens. Older links use "page" for the Dashboard tab. */
export function botPagePlaceOf({ open, tab, setup }: { open?: unknown; tab?: unknown; setup?: unknown }): BotPagePlace | undefined {
  if (isBotPagePlace(open)) return open;
  if (setup === "discord" || tab === "page") return "dashboard";
  return isBotPagePlace(tab) && isTabPlace(tab) ? tab : undefined;
}

/**
 * A bot's page, or a place on it: `/bots/<id>`, `/bots/<id>?tab=share`, `/bots/<id>?tab=settings&open=safety`.
 * `server`: Configuration on that server. `stop`: a Safety limits row. `secret`: a Secrets row.
 */
export function botPagePath(botId: string, place?: BotPagePlace, extra: { server?: string; secret?: string; stop?: SafetyKind } = {}): string {
  const search = new URLSearchParams();
  if (place) {
    if (place !== "transfer") search.set("tab", BOT_PAGE_PLACES[place].tab);
    if (!isTabPlace(place)) search.set("open", place);
  }
  if (extra.server) search.set("server", extra.server);
  if (extra.secret) search.set("secret", extra.secret);
  if (extra.stop) search.set("stop", extra.stop);
  const query = search.toString();
  return `/bots/${encodeURIComponent(botId)}${query ? `?${query}` : ""}`;
}

/** Its dashboard at full size (the pages people open), or one page of it. */
export const botDashboardPath = (botId: string, page?: string): string =>
  `/bots/${encodeURIComponent(botId)}/dashboard${page ? `?${new URLSearchParams({ page })}` : ""}`;

/** Chat can link to a place. Only trusted UI cards can prefill a form. Used by both web chat and DMs. */
export function chatSiteLink(href: string, origin: string) {
  if (!canParseUrl(href)) return null;
  const url = new URL(href);
  if (url.origin !== origin) return null;
  const page = /^\/bots\/([^/]+)(\/dashboard)?\/?$/i.exec(url.pathname);
  if (page) {
    const kept = new URL(url.pathname, origin);
    for (const key of page[2] ? ["page"] : ["tab", "open", "server", "stop", "fix", "pick", "installed", "guildId"]) {
      const value = url.searchParams.get(key);
      if (value) kept.searchParams.set(key, value);
    }
    return { href: kept.href, bot: page[1], dashboard: !!page[2] };
  }
  // Other routes (including redirects) keep their own parameters, apart from form and chat prefills.
  let changed = false;
  for (const key of ["secret", "hosts", "inBody", "ask", "installError", "suggest"]) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  return { href: changed ? url.href : href };
}
