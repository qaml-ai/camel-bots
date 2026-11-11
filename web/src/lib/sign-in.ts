/**
 * Where the link that opened the page came from (`?ref=nav-login`: the sales site's LOG IN links to `/?ref=…`), when
 * the server would keep it: letters, digits, `.`, `_` and `-`, at most 64, as its cleanRef (src/api/ideas.ts) has it
 * (the server lowercases it). Anything else is null, and the sign-in carries no source.
 */
export function signInRef(search: string): string | null {
  const ref = new URLSearchParams(search).get("ref");
  return ref !== null && keptRef(ref) ? ref : null;
}
const keptRef = (ref: string) => /^[A-Za-z0-9._-]{1,64}$/.test(ref);

/**
 * Where signing in comes back to: the page the person was on (its path and query, without the last sign-in's error),
 * so a sign-in from /new lands on /new. A source the sign-in carries (signInRef) is taken off too: it goes with the
 * sign-in instead. Only a path of this app: anything else (`//host`, `/\host`) comes back to `/`, as the server's own
 * check (localPath) would have it.
 */
export function signInReturn(at: { pathname: string; search: string }): string {
  const search = new URLSearchParams(at.search);
  const drop = ["signinError", ...(signInRef(at.search) ? ["ref"] : [])].filter((key) => search.has(key));
  let query = at.search;
  if (drop.length) {
    for (const key of drop) search.delete(key);
    query = search.size ? `?${search}` : "";
  }
  const path = `${at.pathname}${query}`;
  return /^\/(?![/\\])/.test(path) ? path : "/";
}

/**
 * The sign-in link that comes back to `at` (signInReturn), with the page's source (signInRef), which becomes the
 * account's `signup_ref` when this sign-in makes it. `agree`: the Terms' version the person agrees to by signing in
 * (the sign-in page's button, under its line saying so), which the server records once the sign-in finishes. `ref`:
 * the page's own source in place of the address's (a public bot's dashboard says `dash-<code>`), when the server would
 * keep it; one it wouldn't keep leaves the address's.
 */
export function signInUrl(at: { pathname: string; search: string }, { agree, referral, ref: given }: { agree?: string; referral?: string; ref?: string } = {}): string {
  const next = referral ? "/?referred=1" : signInReturn(at), ref = given && keptRef(given) ? given : signInRef(at.search);
  const query = [
    ...(referral ? [`referral=${encodeURIComponent(referral)}`] : []),
    ...(next === "/" ? [] : [`next=${encodeURIComponent(next)}`]),
    ...(ref ? [`ref=${encodeURIComponent(ref)}`] : []),
    ...(agree ? [`agree=${encodeURIComponent(agree)}`] : []),
  ];
  return query.length ? `/auth/discord?${query.join("&")}` : "/auth/discord";
}
