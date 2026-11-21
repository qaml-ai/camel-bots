/**
 * Where our API is and how a request reaches it, for the one page that isn't the app: the Discord Activity's shell
 * (web/src/activity). It sets a base path (its routes are under /activity, which Discord's proxy adds by itself), a
 * bearer (it has no cookie) and the key its page images load with. The app never calls configureApi, so its requests
 * go to /api/... with its cookie, as they always have.
 */
interface ApiRuntime {
  /** Put before every `/api/...` path: "" (the app, or inside Discord) or "/activity" (the shell opened from our host). */
  base: string;
  /** `Authorization: Bearer` on every request, and no cookie. Kept in memory only. */
  bearer: string | null;
  /** The Activity's `k=` for `/api/pages/img` (ActivityPagesExtra): an <img> can't send the bearer. */
  imageKey: string | null;
  /** A 401 while a bearer is set: the shell renews its session. */
  onUnauthorized: (() => void) | null;
}

const runtime: ApiRuntime = { base: "", bearer: null, imageKey: null, onUnauthorized: null };

export function configureApi(next: Partial<ApiRuntime>) {
  Object.assign(runtime, next);
}

/** Where one of our paths (`/api/...`) is asked for. */
export const apiPath = (path: string) => `${runtime.base}${path}`;

/** What a request carries to say who is asking: the bearer, else the cookie (`credentials`). */
export function apiAuth(): { headers: Record<string, string>; credentials: RequestCredentials } {
  return runtime.bearer ? { headers: { Authorization: `Bearer ${runtime.bearer}` }, credentials: "omit" } : { headers: {}, credentials: "same-origin" };
}

/** A request with the bearer was refused (401): the session is gone, and the shell is told. */
export function apiUnauthorized() {
  if (runtime.bearer) runtime.onUnauthorized?.();
}

/** A page image through our proxy, which validates it again: `/api/pages/img?u=…`, with the Activity's key when it has one. */
export const pageImagePath = (source: string) =>
  `${runtime.base}/api/pages/img?u=${encodeURIComponent(source)}${runtime.imageKey ? `&k=${encodeURIComponent(runtime.imageKey)}` : ""}`;
