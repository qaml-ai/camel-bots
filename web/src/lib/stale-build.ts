/**
 * A deploy replaces the app's files while a page is open, or, during a rolling deploy, a node of the other build
 * answers for a moment: a page's code then asks for a file of a build that isn't there (a 404), and that page can't
 * show. Loading the page again gets one build's files throughout. Once a minute at most, so a file that is really
 * missing shows the error page instead of reloading for ever.
 */

const KEY = "camel-bots:stale-build-reload";
const AGAIN_MS = 60_000;

/** A code file of the app that didn't load, as browsers say it. */
export function isStaleBuild(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Loading chunk/i.test(message);
}

/** Reload the page, unless it was reloaded for this a moment ago. Whether it did. */
export function reloadForNewBuild(storage: Pick<Storage, "getItem" | "setItem"> | null, reload: () => void, now = Date.now()): boolean {
  try {
    const last = Number(storage?.getItem(KEY) ?? 0);
    if (now - last < AGAIN_MS) return false;
    storage?.setItem(KEY, String(now));
  } catch {
    // No storage: reload anyway; the browser stops a loop of them.
  }
  reload();
  return true;
}

/** Vite's event for a code file that didn't load: reload instead of failing the page. */
export function reloadOnStaleBuild() {
  window.addEventListener("vite:preloadError", (event) => {
    let storage: Storage | null = null;
    try {
      storage = window.sessionStorage;
    } catch {
      // Storage off.
    }
    if (reloadForNewBuild(storage, () => window.location.reload())) event.preventDefault();
  });
}
