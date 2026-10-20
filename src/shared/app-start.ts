/**
 * What the web app tells the server about starting, for operations (docs/operations/observability.md, "After a
 * sign-up"): that it started for someone signed in (POST /api/me/booted, once an account), and that it couldn't (POST
 * /api/app-error), so a new account that never reached the create flow shows why. Which page, as one of a few names,
 * never its address.
 *
 * No imports: the web app imports this file too, as `@shared/app-start`. web/index.html's startup script, which must work
 * without the app's files, has its own copy of `appPage`.
 */
export const APP_PAGES = ["home", "new", "bot", "other"] as const;
export type AppPage = (typeof APP_PAGES)[number];

/** startup: the app's code never started (index.html's "Camel couldn't load"); render: a page showed its error instead. */
export const APP_ERROR_STAGES = ["startup", "render"] as const;
/**
 * asset: one of the app's files didn't load, after its one reload; timeout: 10 seconds without the app starting (it may
 * still start after); error: an exception (a page's, or one before the app started); stale: a page's code from another
 * build (a deploy).
 */
export const APP_ERROR_REASONS = ["asset", "timeout", "error", "stale"] as const;

/** A path's page: home (/), new (the create flow), bot (a bot's page) or other. */
export function appPage(pathname: string): AppPage {
  if (pathname === "/") return "home";
  if (pathname === "/new") return "new";
  return /^\/bots\/[^/]+$/.test(pathname) ? "bot" : "other";
}
