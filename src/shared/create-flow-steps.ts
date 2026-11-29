/**
 * The create flow's steps (web/src/lib/create-flow.ts), in the order a new user meets them: what it does, how it shows
 * up, connect your own app (that path only), name and picture. The web app tells the server which step a user with no
 * bots yet reached (POST /api/me/create-flow), so a sign-up who leaves before making a bot shows where they stopped
 * (`scripts/ops.ts signups`, the watcher's funnel_drop). Bots made from an idea's link skip the flow.
 *
 * No imports: the web app imports this file too, as `@shared/create-flow-steps`.
 */
export const CREATE_FLOW_STEPS = ["describe", "app", "connect", "name"] as const;
export type CreateFlowStep = (typeof CREATE_FLOW_STEPS)[number];

/**
 * A start screen's slug (`/new?for=voice`: the first step made for a camelai.com page, web/src/lib/start-screens.ts),
 * and the add-on ids a link can start it with (`&add=embeds,purge`). The server's /new keeps them through sign-in and
 * the web app reads them, both with startScreenSlug and startAddOnIds, so a link means the same either way; the web app
 * then shows only the screens and add-ons it has. The server records the slug with the steps.
 */
export const START_SCREEN_SLUG = /^[a-z0-9-]{1,32}$/;
/** The most add-on ids a link carries; more are left out. */
export const MAX_START_ADD_ONS = 20;
/** The longest `add` read (20 ids of 32 characters, commas and spaces); a longer one is ignored whole. */
export const MAX_START_ADD_LENGTH = 1_000;

/** `for`'s slug: trimmed and lowercased, or null when it isn't one. */
export function startScreenSlug(value: string | null | undefined): string | null {
  const slug = typeof value === "string" ? value.trim().toLowerCase() : "";
  return START_SCREEN_SLUG.test(slug) ? slug : null;
}

/** `add`'s ids, each one checked on its own: trimmed, lowercased, the well-formed ones once each, at most 20. */
export function startAddOnIds(value: string | null | undefined): string[] {
  if (typeof value !== "string" || value.length > MAX_START_ADD_LENGTH) return [];
  const ids = value.split(",").map((id) => id.trim().toLowerCase()).filter((id) => START_SCREEN_SLUG.test(id));
  return [...new Set(ids)].slice(0, MAX_START_ADD_ONS);
}

/** A two-letter language with an optional two-letter or three-digit region. */
export function startLang(value: string | null | undefined): string | null {
  const tag = value?.trim();
  if (!tag || !/^[a-z]{2}(?:-[a-z]{2}|-\d{3})?$/i.test(tag)) return null;
  const [language, region] = tag.split("-");
  return region ? `${language.toLowerCase()}-${region.toUpperCase()}` : language.toLowerCase();
}

/** Keep the last screen, add-ons and language, as the web app's router reads them. */
export function startPath(params: URLSearchParams): string {
  const screen = startScreenSlug(params.getAll("for").at(-1)), ids = startAddOnIds(params.getAll("add").at(-1));
  const lang = startLang(params.getAll("lang").at(-1));
  const query = [...(screen ? [`for=${screen}`] : []), ...(ids.length ? [`add=${ids.join(",")}`] : []), ...(lang ? [`lang=${lang}`] : [])];
  return query.length ? `/new?${query.join("&")}` : "/new";
}
