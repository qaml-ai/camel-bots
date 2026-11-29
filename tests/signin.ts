// Signing in through a test node's Discord sign-in the way a browser does. The start (GET /auth/discord, or a page that
// sends there: /new?prompt=, /bots/:id/add) sets cookies, the sign-in's start cookie among them, and the browser sends
// them back to the callback. A callback without the start cookie is another browser's: its sign-in is held until the
// person confirms it (src/api/auth.ts), so a test of that leaves `cookies` out.

/** The cookies a response sets, as a browser sends them next (`name=value; name=value`): cleared ones left out. */
export function cookiesOf(response: Response, jar: Map<string, string> = new Map()): Map<string, string> {
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const at = pair!.indexOf("=");
    const name = pair!.slice(0, at), value = pair!.slice(at + 1);
    if (/;\s*Max-Age=0\b/i.test(line) || value === "") jar.delete(name);
    else jar.set(name, value);
  }
  return jar;
}

export const cookieHeader = (jar: Map<string, string>) => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

/** A sign-in started in one browser: Discord's authorize address, its state, and that browser's cookies. */
export interface Started { authorize: URL; state: string; cookies: string; response: Response }

/**
 * Start a sign-in at `path` (a path of the node at `base`), following the node's own redirects until one goes to
 * Discord, with `headers` on each request (a User-Agent, Sec-Fetch-Site) and the cookies collected on the way.
 */
export async function startSignIn(base: string, path = "/auth/discord", headers: Record<string, string> = {}): Promise<Started> {
  const jar = new Map<string, string>();
  let url = new URL(path, base);
  for (let hops = 0; hops < 5; hops++) {
    const response = await fetch(url, { redirect: "manual", headers: { ...headers, ...(jar.size ? { cookie: cookieHeader(jar) } : {}) } });
    cookiesOf(response, jar);
    const location = response.headers.get("location");
    if (!location) throw new Error(`${url.pathname} answered ${response.status} without going to Discord`);
    const next = new URL(location, url);
    if (next.origin !== new URL(base).origin) return { authorize: next, state: next.searchParams.get("state")!, cookies: cookieHeader(jar), response };
    url = next;
  }
  throw new Error(`${path} kept redirecting`);
}

/**
 * Back from Discord's page to the callback with `code` (the fake Discord's: `ana:<state>` signs in ana), in the browser
 * the sign-in started in (`started.cookies`, the default) or in another one (`cookies` given: `""` for none).
 */
export function callback(base: string, started: Started, code: string, init: { cookies?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const cookies = init.cookies ?? started.cookies;
  return fetch(`${base}/auth/discord/callback?code=${encodeURIComponent(code)}&state=${started.state}`, {
    redirect: "manual", headers: { ...init.headers, ...(cookies ? { cookie: cookies } : {}) },
  });
}

/** The session cookie (`__Host-camel_session=…`) an answer sets, or undefined. */
export const sessionOf = (response: Response) =>
  response.headers.getSetCookie().find(cookie => cookie.startsWith("__Host-camel_session="))?.split(";")[0];

/**
 * Sign in as `who` in one browser, from `start`: the session cookie (`__Host-camel_session=…`). The fake Discord of most tests
 * names who signs in by the code's part before a colon.
 */
export async function signIn(base: string, who: string, start = "/auth/discord"): Promise<string> {
  const started = await startSignIn(base, start);
  const back = await callback(base, started, `${who}:${started.state}`);
  const session = sessionOf(back);
  if (!session) throw new Error(`signing in as ${who} answered ${back.status} without a session`);
  return session;
}
