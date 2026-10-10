/**
 * Where signing in comes back to: the page the person was on (its path and query, without the last sign-in's error),
 * so a sign-in from /new lands on /new. Only a path of this app: anything else (`//host`, `/\host`) comes back to `/`,
 * as the server's own check (localPath) would have it.
 */
export function signInReturn(at: { pathname: string; search: string }): string {
  const search = new URLSearchParams(at.search);
  let query = at.search;
  if (search.has("signinError")) {
    search.delete("signinError");
    query = search.size ? `?${search}` : "";
  }
  const path = `${at.pathname}${query}`;
  return /^\/(?![/\\])/.test(path) ? path : "/";
}

/** The sign-in link that comes back to `at` (signInReturn). */
export function signInUrl(at: { pathname: string; search: string }): string {
  const next = signInReturn(at);
  return next === "/" ? "/auth/discord" : `/auth/discord?next=${encodeURIComponent(next)}`;
}
