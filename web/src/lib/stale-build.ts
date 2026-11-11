/**
 * A deploy replaces the app's files while a page is open, or, during a rolling deploy, a node of the other build
 * answers for a moment: a page's code then asks for a file of a build that isn't there (a 404), and that page can't
 * show. Loading the page again gets one build's files throughout. Once a minute at most, so a file that is really
 * missing shows the error page instead of reloading for ever.
 */

const KEY = "camel-bots:stale-build-reload";
const AGAIN_MS = 60_000;

const FRESH = "_fresh";

/**
 * Load the page again so its code files are asked for anew. Not location.reload(): Safari's engine then reuses the
 * import that failed without asking again; another address (the same, with `_fresh`) makes it ask.
 */
export function loadAfresh() {
  const url = new URL(window.location.href);
  url.searchParams.set(FRESH, String(Date.now()));
  window.location.replace(url.toString());
}

/** Take `_fresh` off the address as the page starts (it only made the browser load the page anew). */
export function dropFreshMark() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(FRESH)) return;
  url.searchParams.delete(FRESH);
  window.history.replaceState(window.history.state, "", url.toString());
}

/** A code file of the app that didn't load, as browsers say it. */
export function isStaleBuild(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Loading chunk/i.test(message);
}

/** Reload the page, unless it was reloaded for this a moment ago. Whether it did. */
export function reloadForNewBuild(storage: Pick<Storage, "getItem" | "setItem"> | null, reload: () => void, now = Date.now()): boolean {
  if (!storage) return false;
  try {
    const last = Number(storage.getItem(KEY) ?? 0);
    if (last && now - last < AGAIN_MS) return false;
    storage.setItem(KEY, String(now));
  } catch {
    // Without a persistent guard, repeated asset failures could reload for ever. Keep the manual recovery UI.
    return false;
  }
  reload();
  return true;
}

// Vite dispatches preloadError before an import rejects. Some browsers omit the failing chunk's URL.
let optionalLoads = 0;
const optionalFailures = new WeakSet<object>();
export async function optionalImport<T>(load: () => Promise<T>): Promise<T> {
  optionalLoads++;
  try {
    return await load();
  } catch (error) {
    if (error && typeof error === "object") optionalFailures.add(error);
    throw error;
  } finally {
    optionalLoads--;
  }
}

/** Vite's event for a code file that didn't load: reload instead of failing the page. */
export function reloadOnStaleBuild() {
  window.addEventListener("vite:preloadError", (event) => {
    // This window is optional. Its gate declines on failure and preserves the chat and its draft.
    const error = (event as Event & { payload?: unknown }).payload;
    const message = error instanceof Error ? error.message : String(error ?? "");
    const url = message.match(/(?:https?:\/\/|\/)[^\s"'<>]+\.(?:m?js|css)(?:[?#][^\s"'<>]*)?/i)?.[0];
    if (url && /\/dashboards-window[-.]/.test(url)) return;
    let storage: Storage | null = null;
    try {
      storage = window.sessionStorage;
    } catch {
      // Storage off.
    }
    if (!url && optionalLoads) {
      // Without a URL, let the importing gate identify its rejection first.
      globalThis.setTimeout(() => {
        if (error && typeof error === "object" && optionalFailures.has(error)) return;
        reloadForNewBuild(storage, loadAfresh);
      }, 0);
    } else if (reloadForNewBuild(storage, loadAfresh)) event.preventDefault();
  });
}
