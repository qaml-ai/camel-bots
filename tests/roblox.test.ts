// ctx.roblox (src/app/roblox.ts, src/app/roblox-host.ts) and camel's Roblox link page (src/api/roblox-link.ts):
// Roblox's APIs faked at fetch; Discord's REST with FakeRest for the ledger and the breaker.
import { test, after, beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { MessageEvent } from "../src/types.ts";
import { Roblox, MAX_WAIT_MS } from "../src/app/roblox.ts";
import { PREVIEW_LINK, ROBLOXRANKS_NEEDED, robloxHost, type RobloxHostOptions } from "../src/app/roblox-host.ts";
import type { RobloxLink, RobloxLinks } from "../src/app/roblox-links.ts";
import { LINK_PATH, ROBLOX_CALLBACK_PATH, robloxLinkPages, type RobloxLinkConfig } from "../src/api/roblox-link.ts";
import { webSigninClient } from "../src/api/discord-signin.ts";
import { cookies } from "../src/api/http.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter } from "../src/discord/host.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import type { BreakerLimits } from "../src/discord/breaker.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
/** Roblox (and Discord's OAuth) faked at fetch: each request recorded, answered by `answer`. */
function fakeFetch(answer: (method: string, url: URL, body: string, headers: Headers) => Reply | undefined) {
  const requests: Array<{ method: string; url: URL; body: string; headers: Headers }> = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : "";
    const headers = new Headers(init.headers);
    requests.push({ method, url, body, headers });
    const reply = answer(method, url, body, headers) ?? { status: 404, body: { errors: [{ message: "not found" }] } };
    return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers ?? {} });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

const BASE = "https://roblox.test";
const ROLES = [{ id: 1, name: "Guest", rank: 0, memberCount: 0 }, { id: 10, name: "Member", rank: 1, memberCount: 50 }, { id: 20, name: "Officer", rank: 100, memberCount: 5 }, { id: 99, name: "Owner", rank: 255, memberCount: 1 }];
const builderman = { id: 156, name: "builderman", displayName: "Builder", description: "hello", created: "2006-03-08T00:00:00Z", isBanned: false, hasVerifiedBadge: true };

/** A fake Roblox: one user (156, builderman, in group 7 as Member), group 7, game 13058 (place 1818). */
function fakeRoblox(extra?: (method: string, url: URL, body: string, headers: Headers) => Reply | undefined) {
  let groupRole = ROLES[1]!;
  const fake = fakeFetch((method, url, body, headers) => {
    const found = extra?.(method, url, body, headers);
    if (found) return found;
    const path = url.pathname;
    if (path === "/users/v1/users/156") return { body: builderman };
    if (path.startsWith("/users/v1/users/")) return { status: 404, body: { errors: [{ code: 3, message: "The user id is invalid." }] } };
    if (path === "/users/v1/usernames/users") return { body: { data: JSON.parse(body).usernames[0].toLowerCase() === "builderman" ? [{ id: 156, name: "builderman" }] : [] } };
    if (path === "/users/v1/users" && method === "POST") return { body: { data: JSON.parse(body).userIds.filter((id: number) => id === 156).map(() => ({ id: 156, name: "builderman", displayName: "Builder", hasVerifiedBadge: true })) } };
    if (path === "/thumbnails/v1/users/avatar-headshot") return { body: { data: [{ targetId: 156, state: "Completed", imageUrl: "https://tr.rbxcdn.com/head.png" }] } };
    if (path === "/groups/v2/users/156/groups/roles") return { body: { data: [{ group: { id: 7, name: "Police", memberCount: 56, hasVerifiedBadge: false }, role: groupRole }] } };
    if (path === "/groups/v2/groups" && url.searchParams.get("groupIds") === "7") return { body: { data: [{ id: 7, name: "Police", description: "", owner: { id: 1, type: "User" }, created: "2020-01-01T00:00:00Z", hasVerifiedBadge: false }] } };
    if (path === "/groups/v1/groups/7/roles") return { body: { groupId: 7, roles: ROLES } };
    if (path === "/apis/universes/v1/places/1818/universe") return { body: { universeId: 13058 } };
    if (path === "/games/v1/games" && url.searchParams.get("universeIds") === "13058") return { body: { data: [{ id: 13058, rootPlaceId: 1818, name: "Crossroads", description: "", creator: { id: 1, name: "Roblox", type: "User" }, playing: 12, visits: 1000, maxPlayers: 10, favoritedCount: 3, created: "", updated: "" }] } };
    if (path === "/apis/cloud/v2/groups/7/memberships/156" && method === "PATCH") {
      if (headers.get("x-api-key") !== "key-7") return { status: 403, body: { code: "PERMISSION_DENIED", message: "Insufficient scope." } };
      groupRole = ROLES.find(role => `groups/7/roles/${role.id}` === JSON.parse(body).role)!;
      return { body: { path: "groups/7/memberships/156", role: JSON.parse(body).role } };
    }
    return undefined;
  });
  return fake;
}

test("reads are cached, made once when asked at once, and found by name, place and type", async () => {
  const fake = fakeRoblox();
  const roblox = new Roblox({ base: BASE, fetch: fake.fetch });
  const [a, b] = await Promise.all([roblox.user(156), roblox.user("156")]);
  assert.deepEqual(a, { id: 156, name: "builderman", displayName: "Builder", verified: true, description: "hello", created: "2006-03-08T00:00:00Z", banned: false });
  assert.deepEqual(a, b);
  assert.deepEqual(await roblox.user("@BuilderMan"), a, "by username, any case, @ allowed");
  assert.equal(await roblox.user("nobody_here"), null);
  assert.equal(await roblox.user(999), null);
  assert.equal(fake.requests.filter(r => r.url.pathname === "/users/v1/users/156").length, 1, "one read for all of them");
  assert.deepEqual((await roblox.users([156, 999])).map(user => user.name), ["builderman"]);
  assert.equal(await roblox.avatar(156), "https://tr.rbxcdn.com/head.png");
  assert.equal(fake.requests.find(r => r.url.pathname.includes("avatar-headshot"))!.url.searchParams.get("size"), "150x150");
  await assert.rejects(roblox.avatar(156, { size: 151 }), /size is one of 48, 60/);
  assert.deepEqual(await roblox.groups(156), [{ group: { id: 7, name: "Police", memberCount: 56, verified: false }, role: { id: 10, name: "Member", rank: 1 } }]);
  assert.deepEqual((await roblox.group(7))?.roles.map(role => role.name), ["Guest", "Member", "Officer", "Owner"]);
  assert.equal((await roblox.game(1818, { place: true }))?.playing, 12);
  assert.equal((await roblox.game(13058))?.name, "Crossroads");
  await assert.rejects(roblox.user(-3 as never), (error: unknown) => error instanceof HostError && /must be a Roblox id/.test(error.message));
});

test("Roblox's rate limit: a spent window waits when it turns soon, else fails saying when; a 429 the same", async () => {
  let now = 1_000_000;
  const slept: number[] = [];
  let remaining = 0, reset = 2;
  const fake = fakeRoblox((_method, url) => url.pathname === "/users/v1/users/156"
    ? { body: builderman, headers: { "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": String(reset) } } : undefined);
  const roblox = new Roblox({ base: BASE, fetch: fake.fetch, now: () => now, sleep: async ms => { slept.push(ms); now += ms; } });
  await roblox.descriptionNow(156);
  // The window is spent and turns in 2 s: the next read waits for it.
  await roblox.descriptionNow(156);
  assert.deepEqual(slept, [2_000]);
  // Spent for 40 s: it fails at once, and Roblox isn't asked.
  reset = 40;
  await roblox.descriptionNow(156);
  const asked = fake.requests.length;
  await assert.rejects(roblox.descriptionNow(156), /Roblox's rate limit for a user is used up: try again in 40 s/);
  assert.equal(fake.requests.length, asked);
  // A 429 with a short wait is asked again once; a long one fails.
  now += 60_000;
  let limited = 1;
  const r429 = new Roblox({ base: BASE, now: () => now, sleep: async ms => { now += ms; }, fetch: fakeRoblox((_m, url) => url.pathname === "/groups/v2/users/156/groups/roles" && limited-- > 0
    ? { status: 429, body: { errors: [{ message: "Too many requests" }] }, headers: { "x-ratelimit-reset": "1" } } : undefined).fetch });
  assert.equal((await r429.groups(156)).length, 1);
  const slow = new Roblox({ base: BASE, now: () => now, sleep: async () => {}, fetch: fakeRoblox((_m, url) => url.pathname === "/groups/v1/groups/7/roles"
    ? { status: 429, headers: { "retry-after": String(MAX_WAIT_MS / 1000 + 30) } } : undefined).fetch });
  await assert.rejects(slow.group(7), /rate limit for a group's roles is used up: try again in 33 s/);
});

test("transient malformed 200 outage payloads throw retryable errors instead of empty groups or null group", async () => {
  const htmlOutage = new Roblox({
    base: BASE,
    fetch: (async () => new Response("<html>temporarily unavailable</html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof globalThis.fetch,
  });
  await assert.rejects(htmlOutage.groups(156), (error: unknown) => error instanceof HostError && /unexpected response.*try again in a minute/i.test(error.message));
  await assert.rejects(htmlOutage.group(7), (error: unknown) => error instanceof HostError && /unexpected response.*try again in a minute/i.test(error.message));
  await assert.rejects(htmlOutage.user(156), (error: unknown) => error instanceof HostError && /unexpected response.*try again in a minute/i.test(error.message));

  const roles503 = new Roblox({
    base: BASE,
    fetch: fakeRoblox((_m, url) => url.pathname === "/groups/v1/groups/7/roles"
      ? { status: 503, body: { errors: [{ message: "Service unavailable" }] } } : undefined).fetch,
  });
  await assert.rejects(roles503.group(7), (error: unknown) => error instanceof HostError && /503|try again/i.test(error.message));
});

test("setRank: by rank or role name, through Open Cloud with the key, its current role read first; refusals say what to fix", async () => {
  const fake = fakeRoblox();
  const roblox = new Roblox({ base: BASE, fetch: fake.fetch });
  const change = await roblox.setRank("key-7", "ROBLOX_API_KEY", 7, 156, "officer");
  assert.deepEqual([change.from.name, change.to.name, change.changed], ["Member", "Officer", true]);
  const patch = fake.requests.find(r => r.method === "PATCH")!;
  assert.equal(patch.url.pathname, "/apis/cloud/v2/groups/7/memberships/156");
  assert.deepEqual(JSON.parse(patch.body), { role: "groups/7/roles/20" });
  assert.equal(patch.headers.get("x-api-key"), "key-7");
  assert.equal((await roblox.groups(156)).find(entry => entry.group.id === 7)?.role.rank, 100, "their groups are read again after a change");
  assert.equal((await roblox.setRank("key-7", "ROBLOX_API_KEY", 7, 156, 100)).changed, false, "they have it already");
  await assert.rejects(roblox.setRank("key-7", "K", 7, 156, 255), /can't give the guest \(0\) or owner \(255\) rank/);
  await assert.rejects(roblox.setRank("key-7", "K", 7, 156, "Captain"), /group 7 has no role “Captain”: its roles are Member \(1\), Officer \(100\), Owner \(255\)/);
  await assert.rejects(roblox.setRank("wrong", "ROBLOX_API_KEY", 7, 156, 1), /the API key in ROBLOX_API_KEY may not change ranks in group 7: it needs the group:write permission/);
  await assert.rejects(roblox.setRank("key-7", "K", 7, 999, 1), /Roblox user 999 isn't in group 7/);
});

/** Links in memory, as RobloxLinks keeps them. */
class MemoryLinks {
  rows = new Map<string, RobloxLink>();
  async get(user: string) { return this.rows.get(user) ?? null; }
  async set(user: string, account: { id: number; name: string; displayName: string }, via: RobloxLink["via"]) {
    const link = { ...account, via, linkedAt: new Date().toISOString() };
    this.rows.set(user, link);
    return link;
  }
  async remove(user: string) { return this.rows.delete(user); }
}

const ANA = "300000000000000001", BEN = "300000000000000002";

test("ctx.roblox's host: linked only for the event's person or members; setRank needs robloxRanks and the key secret, and is ledgered", async () => {
  const links = new MemoryLinks();
  await links.set(ANA, { id: 156, name: "builderman", displayName: "Builder" }, "oauth");
  const acted: unknown[][] = [];
  const options = (more: Partial<RobloxHostOptions> = {}): RobloxHostOptions => ({
    roblox: new Roblox({ base: BASE, fetch: fakeRoblox().fetch }), links: links as unknown as RobloxLinks, publicUrl: "https://bots.example", manifest: { robloxRanks: true },
    sharesServer: async user => user === ANA, secret: async name => name === "ROBLOX_API_KEY" ? "key-7" : undefined,
    act: async (...args) => { acted.push(args.slice(0, 6)); await args[6](); }, ...more,
  });
  const host = robloxHost(options());
  assert.equal((await host.linked(ANA))?.name, "builderman");
  await assert.rejects(host.linked(BEN), /reads only the event's person or members of the bot's servers/);
  await assert.rejects(host.linked("ana" as never), /takes a Discord user/);
  assert.equal(await host.linkUrl(), "https://bots.example/roblox/link");
  const change = await host.setRank(7, 156, "Officer", { reason: "promoted", guild: "100000000000000001" });
  assert.equal(change.to.rank, 100);
  assert.deepEqual(acted, [["ctx.roblox.setRank", "robloxRank", "100000000000000001", "7:156", "promoted", "set Roblox user 156's rank in group 7"]]);
  await assert.rejects(robloxHost(options({ manifest: {} })).setRank(7, 156, 1, {}), new RegExp(ROBLOXRANKS_NEEDED.replace(/[()`]/g, ".")));
  await assert.rejects(host.setRank(7, 156, 1, { secret: "OTHER_KEY" }), /needs the group's Open Cloud API key in the bot's secret OTHER_KEY/);
  await assert.rejects(host.setRank(7, 156, 1, { secret: "bad name" }), /secret is the name of one of the bot's secrets/);
  await assert.rejects(robloxHost(options({ secret: undefined })).setRank(7, 156, 1, {}), /needs the bot's secrets .* which this server doesn't have yet/);
  // A preview: everyone linked to the sample; a rank change described, never made.
  const logs: string[] = [];
  const preview = robloxHost(options({ preview: { log: message => logs.push(message) }, act: async () => { throw new Error("never") } }));
  assert.deepEqual(await preview.linked(BEN), PREVIEW_LINK);
  assert.equal((await preview.setRank(7, 156, 100, {})).to.name, "Officer");
  assert.deepEqual(logs, ["would set Roblox user 156's rank in group 7 to Officer (100); a preview never changes ranks"]);
});

// Discord's side: actOutside ledgers the change and the breaker's `ranks` kind stops a bot demoting a whole group.
const discord = await new FakeRest().start();
after(() => discord.stop());
const rest = new DiscordRest({ token: "t", baseUrl: discord.url, timeoutMs: 10_000, maxRetries: 0 });
const GUILD = "100000000000000001", BOUND = "200000000000000001";
discord.handler = req => {
  const path = req.path.split("?")[0]!;
  if (req.method === "GET" && path === "/users/@me") return { body: { id: "500000000000000009", username: "camel", bot: true } };
  if (req.method === "GET" && path === `/guilds/${GUILD}/members/${ANA}`) return { body: { user: { id: ANA }, roles: [] } };
  if (req.method === "GET" && /^\/guilds\/\d+\/members\/\d+/.test(path)) return { status: 404, body: { code: 10007, message: "Unknown Member" } };
  return undefined;
};
let directory: MemoryBotDirectory;
beforeEach(async () => {
  directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "rank1", name: "ranker" });
  await directory.bind("rank1", GUILD, [BOUND]);
});
const breaker: BreakerLimits = { windowMin: 10, cooloffMin: 30, max: { members: 20, channels: 5, roles: 5, expressions: 10, events: 5, messages: 500, joins: 50, voice: 60, ranks: 2, erlc: 20 } };
const discordHost = (user = ANA, logs: string[] = []) => {
  const event: MessageEvent = { kind: "message", bot: "rank1", guild: GUILD, channel: BOUND, user: { id: user, name: "x" }, at: Date.now(), delivery: snowflake(), message: { id: snowflake(), content: "!promote", mentionsBot: true } };
  return new DiscordBotHost({ rest, applicationId: "500000000000000001", directory, limiter: new SendLimiter({ limit: 1000 }), event, maxActionsPerEvent: 100, breaker,
    capabilities: {}, moderationLimiter: new SendLimiter({ limit: 1000, windowMs: 60_000 }), log: message => logs.push(message) });
};

test("rank changes are in the ledger and the bot's logs, and past the breaker's ranks limit they stop", async () => {
  const logs: string[] = [];
  let made = 0;
  const change = () => discordHost(ANA, logs).actOutside("ctx.roblox.setRank", "robloxRank", null, "7:156", "promoted", "set Roblox user 156's rank in group 7", async () => { made++; });
  await change();
  await change();
  await assert.rejects(change(), (error: unknown) => error instanceof HostError && /stopped this bot's .*Roblox rank changes.* more than 2 Roblox ranks changed in 10 minutes/.test(error.message));
  assert.equal(made, 2, "the third is refused before Roblox is asked");
  assert.equal(logs[0], `set Roblox user 156's rank in group 7 (for server ${GUILD}) (reason: promoted)`);
  await assert.rejects(discordHost().actOutside("ctx.roblox.setRank", "robloxRank", "100000000000000099", "7:1", undefined, "x", async () => {}), /acts only for servers the bot is added to/);
  // Membership: the event's person at once; anyone else asked of Discord.
  assert.equal(await discordHost(BEN).sharesServer(BEN), true);
  assert.equal(await discordHost(BEN).sharesServer(ANA), true);
  assert.equal(await discordHost(ANA).sharesServer("300000000000000003"), false);
});

// The link page.
const SECRET = "s";
const sign = (value: string) => createHmac("sha256", SECRET).update(value).digest("base64url");
const seal = (value: string) => `${value}.${sign(value)}`;
const unseal = (sealed: string | undefined) => {
  if (!sealed) return null;
  const at = sealed.lastIndexOf(".");
  return at > 0 && sign(sealed.slice(0, at)) === sealed.slice(at + 1) ? sealed.slice(0, at) : null;
};
const SITE = "https://bots.example";
const WHO = "__Host-camel_rblx";
const START = "__Host-camel_rblx_start";
const sealedJson = (value: object) => seal(Buffer.from(JSON.stringify(value)).toString("base64url"));
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

function linkSetup(withOAuth: boolean, description = "hello", clientId = "camel", userinfo: () => Reply = () => ({ body: { sub: "156", preferred_username: "builderman", nickname: "Builder" } })) {
  const links = new MemoryLinks();
  const roblox = fakeRoblox((_method, url) => url.pathname === "/users/v1/users/156" ? { body: { ...builderman, description } } : undefined);
  const challenges = new Map<string, string>();
  const exchanges: URLSearchParams[] = [];
  // A code works once, as Discord's and Roblox's do. A failed try leaves it usable: nothing here counts on a provider
  // spending a code it refused.
  const used = new Set<string>();
  const once = (code: string | null, ok: boolean) => !!code && ok && !used.has(code) && !!used.add(code);
  const outside = fakeFetch((method, url, body) => {
    if (url.host === "discord.test" && url.pathname === "/api/oauth2/token" && method === "POST") {
      const form = new URLSearchParams(body);
      exchanges.push(form);
      const verifier = form.get("code_verifier"), challenge = challenges.get(form.get("code") ?? "");
      const ok = form.get("client_id") === "camel" && form.get("client_secret") === "dsecret" &&
        form.get("redirect_uri") === `${SITE}/auth/discord/callback` && !!verifier && challengeOf(verifier) === challenge;
      if (!once(form.get("code"), ok)) return { status: 400, body: { error: "invalid_grant" } };
      return { body: { access_token: "dtoken" } };
    }
    if (url.host === "discord.test" && url.pathname === "/api/users/@me") return { body: { id: ANA, username: "ana", global_name: "Ana" } };
    if (url.host === "discord.test" && url.pathname === "/api/oauth2/token/revoke") return { body: {} };
    if (url.host === "roblox-oauth.test" && url.pathname === "/oauth/v1/token") {
      const code = new URLSearchParams(body).get("code");
      return once(code, !!code?.startsWith("rcode")) ? { body: { access_token: "rtoken", refresh_token: "rrefresh" } } : { status: 400, body: {} };
    }
    if (url.host === "roblox-oauth.test" && url.pathname === "/oauth/v1/userinfo") return userinfo();
    if (url.host === "roblox-oauth.test" && url.pathname === "/oauth/v1/token/revoke") return { body: {} };
    return undefined;
  });
  const config: RobloxLinkConfig = {
    links: links as unknown as RobloxLinks, roblox: new Roblox({ base: BASE, fetch: roblox.fetch }), publicUrl: SITE, seal, unseal, fetch: outside.fetch,
    discord: { clientId, clientSecret: "dsecret", apiBase: "https://discord.test/api", oauthBase: "https://discord.test" },
    ...(withOAuth ? { oauth: { clientId: "rbx", clientSecret: "rsecret", base: "https://roblox-oauth.test/oauth" } } : {}),
  };
  const pages = robloxLinkPages(config);
  const authorize = (location: string) => {
    const params = new URL(location).searchParams;
    const state = params.get("state")!, claim = pages.claimOf(state), challenge = params.get("code_challenge");
    assert.ok(claim);
    assert.ok(challenge);
    const code = `dcode:${claim.n}`;
    challenges.set(code, challenge);
    return { state, code, challenge };
  };
  return { links, pages, outside, exchanges, authorize };
}

/** A browser: keeps the page's cookies, and sends its forms from the site. */
function browser({ pages, authorize }: ReturnType<typeof linkSetup>) {
  const jar = new Map<string, string>();
  const keep = (response: Response) => {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const [name, value] = pair!.split("=");
      if (/Max-Age=0/.test(line)) jar.delete(name!); else jar.set(name!, value!);
    }
    return response;
  };
  const headers = (more: Record<string, string> = {}) => ({ ...more, ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}) });
  const get = async (path: string) => keep((await pages.handle(new Request(SITE + path, { headers: headers() })))!);
  const back = async (state: string, params: Record<string, string>, path = "/auth/discord/callback") => {
    const url = new URL(path, SITE);
    url.search = new URLSearchParams({ ...params, state }).toString();
    const claim = pages.claimOf(state);
    assert.ok(claim);
    return keep(await pages.discordBack(new Request(url, { headers: headers() }), url, claim));
  };
  return {
    jar, get, back,
    start: async (path = LINK_PATH) => authorize((await get(path)).headers.get("location")!),
    post: async (path: string, form: Record<string, string> = {}, origin = SITE, site?: string) => keep((await pages.handle(new Request(SITE + path, { method: "POST", body: new URLSearchParams(form), headers: headers({ origin, ...(site ? { "sec-fetch-site": site } : {}), "content-type": "application/x-www-form-urlencoded" }) })))!),
    discordBack: (location: string, code = authorize(location).code, path?: string) => {
      const state = new URL(location).searchParams.get("state")!;
      return back(state, { code }, path);
    },
  };
}

function assertCleared(response: Response, name: string) {
  const line = response.headers.getSetCookie().find(cookie => cookie.startsWith(`${name}=;`));
  assert.match(line ?? "", /;\s*Max-Age=0\b/i);
}

/**
 * A callback that didn't finish: a redirect to its notice page (`why`), so no code stays in the address bar, and no
 * who cookie set. The notice page's HTML.
 */
async function noticeOf(response: Response, why: string) {
  assert.equal(response.status, 302);
  const location = response.headers.get("location")!;
  assert.equal(location, `${LINK_PATH}/notice?why=${why}#`, "ends in #: no fragment carried on");
  assert.ok(!response.headers.getSetCookie().some(line => /^__Host-camel_rblx=[^;]/.test(line)), "no who cookie set");
  return (await linkSetup(false).pages.handle(new Request(SITE + location)))!.text();
}

async function startAgain(response: Response) {
  assert.ok(!response.headers.getSetCookie().some(line => line.startsWith(`${WHO}=`)), "who cookie untouched");
  const html = await noticeOf(response, "again");
  assert.match(html, /Start again here/);
  const link = /href="([^"]+)">Start again<\/a>/.exec(html);
  assert.ok(link);
  assert.equal(link[1], LINK_PATH);
  return link[1];
}

async function assertExpired(response: Response) {
  const html = await noticeOf(response, "expired");
  assert.match(html, /This page expired/);
  assert.match(html, /href="\/roblox\/link">Start over<\/a>/);
}

function linkLogs(t: TestContext) {
  const logs: Array<{ type: string; outcome: string; reason?: string }> = [];
  t.mock.method(console, "log", (line: string) => logs.push(JSON.parse(line)));
  return logs;
}

test("the link page: Discord says who, Roblox's sign-in says which account, and the link replaces any; nothing of theirs is kept", async () => {
  const setup = linkSetup(true);
  const { links, outside } = setup;
  const ana = browser(setup);
  const start = await ana.get(LINK_PATH);
  assert.equal(start.status, 302);
  const toDiscord = new URL(start.headers.get("location")!);
  assert.equal(toDiscord.origin + toDiscord.pathname, "https://discord.test/oauth2/authorize");
  assert.deepEqual([toDiscord.searchParams.get("scope"), toDiscord.searchParams.get("redirect_uri"), toDiscord.searchParams.get("code_challenge_method")], ["identify", `${SITE}/auth/discord/callback`, "S256"]);
  assert.match(toDiscord.searchParams.get("code_challenge")!, /^[\w-]{43}$/);
  const claim = setup.pages.claimOf(toDiscord.searchParams.get("state"))!;
  assert.equal(claim.c, "camel");
  assert.match(claim.n, /^[\w-]{16}$/);
  assert.ok(ana.jar.get(START));
  const identified = await ana.discordBack(toDiscord.href);
  assert.equal(identified.headers.get("location"), `${LINK_PATH}#`);
  assertCleared(identified, START);
  assert.ok(!outside.requests.some(r => r.url.pathname === "/api/oauth2/token/revoke"));
  const home = await (await ana.get(LINK_PATH)).text();
  assert.match(home, /You&#39;re @Ana on Discord/);
  assert.match(home, /can see the Roblox account you link/);
  // To Roblox, with PKCE, and back.
  const go = await ana.post(`${LINK_PATH}/roblox`);
  const toRoblox = new URL(go.headers.get("location")!);
  assert.equal(toRoblox.origin + toRoblox.pathname, "https://roblox-oauth.test/oauth/v1/authorize");
  assert.deepEqual([toRoblox.searchParams.get("scope"), toRoblox.searchParams.get("redirect_uri"), toRoblox.searchParams.get("code_challenge_method")], ["openid profile", `${SITE}${ROBLOX_CALLBACK_PATH}`, "S256"]);
  const state = toRoblox.searchParams.get("state")!;
  // Someone else's browser can't finish it, and spends its code (revoking the grant): a copied link is worth nothing.
  const ben = browser(setup), nobody = browser(setup);
  ben.jar.set(WHO, sealedJson({ k: "rbxw", d: BEN, u: "Ben", e: Date.now() + 60_000 }));
  assert.match(await noticeOf(await ben.get(`${ROBLOX_CALLBACK_PATH}?code=rcode&state=${encodeURIComponent(state)}`), "other_account"), /started for another Discord account/);
  await assertExpired(await nobody.get(`${ROBLOX_CALLBACK_PATH}?code=rcode2&state=${encodeURIComponent(state)}`));
  assert.deepEqual(outside.requests.filter(r => r.url.pathname === "/oauth/v1/token").map(r => new URLSearchParams(r.body).get("code")), ["rcode", "rcode2"]);
  assert.equal(outside.requests.filter(r => r.url.pathname === "/oauth/v1/token/revoke").length, 2);
  assert.equal(outside.requests.some(r => r.url.pathname === "/oauth/v1/userinfo"), false, "never read");
  // Its own browser, with the spent code: away from the code's address, to the page saying so.
  const failed = await ana.get(`${ROBLOX_CALLBACK_PATH}?code=rcode&state=${encodeURIComponent(state)}`);
  assert.equal(failed.headers.get("location"), `${LINK_PATH}?notice=roblox_failed#`);
  assert.match(await (await ana.get(failed.headers.get("location")!)).text(), /Roblox didn&#39;t say which account is yours/);
  // A state that isn't one of its own: nothing to spend it with, so only the redirect keeps the code from being copied.
  await assertExpired(await ana.get(`${ROBLOX_CALLBACK_PATH}?code=rcode9&state=junk`));
  const cancelled = await ana.get(`${ROBLOX_CALLBACK_PATH}?error=access_denied&state=${encodeURIComponent(state)}`);
  assert.match(await (await ana.get(cancelled.headers.get("location")!)).text(), /you may have cancelled/);
  assert.equal(links.rows.size, 0);
  const again = new URL((await ana.post(`${LINK_PATH}/roblox`)).headers.get("location")!).searchParams.get("state")!;
  const back = await ana.get(`${ROBLOX_CALLBACK_PATH}?code=rcode3&state=${encodeURIComponent(again)}`);
  assert.equal(back.headers.get("location"), `${LINK_PATH}?notice=linked#`, "away from the callback's address");
  assert.match(await (await ana.get(back.headers.get("location")!)).text(), /Linked to Builder/);
  assert.deepEqual({ ...links.rows.get(ANA), linkedAt: "" }, { id: 156, name: "builderman", displayName: "Builder", via: "oauth", linkedAt: "" });
  const exchange = outside.requests.find(r => r.url.pathname === "/oauth/v1/token")!;
  assert.ok(new URLSearchParams(exchange.body).get("code_verifier"), "PKCE's verifier sent");
  assert.equal(new URLSearchParams(outside.requests.find(r => r.url.pathname === "/oauth/v1/token/revoke")!.body).get("token"), "rrefresh", "Roblox's grant revoked");
  // Unlink.
  assert.match(await (await ana.post(`${LINK_PATH}/unlink`)).text(), /Unlinked/);
  assert.equal(links.rows.size, 0);
  // A form from another site is refused.
  assert.equal((await ana.post(`${LINK_PATH}/unlink`, {}, "https://evil.example")).status, 403);
  // A browser that sends Origin "null" (a no-referrer page, a redirect chain) is judged by Sec-Fetch-Site.
  assert.match(await (await ana.post(`${LINK_PATH}/unlink`, {}, "null", "same-origin")).text(), /nothing to unlink/);
  assert.equal((await ana.post(`${LINK_PATH}/unlink`, {}, "null", "cross-site")).status, 403);
  assert.equal((await ana.post(`${LINK_PATH}/unlink`, {}, "null")).status, 403);
  // The page keeps its Origin on the forms it posts: not no-referrer, which makes Chrome send "null".
  assert.equal((await ana.get(LINK_PATH)).headers.get("referrer-policy"), "same-origin");
});

test("Discord's step finishes only in the browser it started in; anywhere else its code is spent unread", async t => {
  const logs = linkLogs(t);
  const setup = linkSetup(false);
  const ana = browser(setup), other = browser(setup), ben = browser(setup);
  // A link to ana's finished step, opened in another browser: refused, and its code used up there.
  const step = await ana.start();
  const finish = (which: typeof ana, code = step.code) => which.back(step.state, { code });
  const restart = await startAgain(await finish(other));
  assert.equal(setup.exchanges.length, 1, "spent");
  assert.ok(logs.some(log => log.type === "roblox_link" && log.outcome === "discord_other_browser" && (log as { spent?: boolean }).spent === true));
  // So the copied link is worth nothing in ana's browser either.
  const copied = await finish(ana);
  assert.match(await noticeOf(copied, "failed"), /Try again in a moment/);
  assert.equal(ana.jar.has(WHO), false);
  // A browser that is someone already keeps being them, back on its own page; a start cookie with a wrong value is
  // refused too.
  const second = await ana.start();
  const benWho = sealedJson({ k: "rbxw", d: BEN, u: "Ben", e: Date.now() + 60_000 });
  ben.jar.set(WHO, benWho);
  const benBack = await ben.back(second.state, { code: second.code });
  assert.equal(benBack.headers.get("location"), `${LINK_PATH}#`);
  assert.ok(!benBack.headers.getSetCookie().some(line => line.startsWith(`${WHO}=`)));
  assert.equal(ben.jar.get(WHO), benWho);
  const third = await ana.start();
  other.jar.set(START, "x".repeat(43));
  await startAgain(await other.back(third.state, { code: third.code }));
  // ana's own browser finishes a step of its own, once.
  const own = await ana.start();
  const exchanged = setup.exchanges.length;
  const done = await ana.back(own.state, { code: own.code });
  assert.equal(done.status, 302);
  assert.equal(done.headers.get("location"), `${LINK_PATH}#`);
  assert.ok(ana.jar.get(WHO));
  assert.equal(ana.jar.has(START), false);
  assert.equal(setup.exchanges.length, exchanged + 1);
  // Opened again (a reload): back to its own page.
  assert.equal((await ana.back(own.state, { code: own.code })).headers.get("location"), `${LINK_PATH}#`);
  // Start again, in the other browser: its own step finishes there.
  const fresh = await other.start(restart);
  assert.notEqual(fresh.state, step.state);
  assert.equal((await other.back(fresh.state, { code: fresh.code })).headers.get("location"), `${LINK_PATH}#`);
  assert.ok(other.jar.get(WHO));
});

test("Discord's code needs the PKCE verifier from the step that issued it; a new step replaces the browser's last", async () => {
  const setup = linkSetup(false);
  const ana = browser(setup);
  const first = await ana.start(), second = await ana.start();
  assert.notEqual(first.code, second.code);
  assert.notEqual(first.challenge, second.challenge);
  // One start cookie at a time: the second step's replaced the first's (no code sent, so none is spent).
  await startAgain(await ana.back(first.state, { error: "access_denied" }));
  // The first step's code, tried first with the second's state: the verifier doesn't match its challenge.
  const mixed = await ana.back(second.state, { code: first.code });
  assert.equal(setup.exchanges.filter(form => form.get("code") === first.code).length, 1);
  assert.match(await noticeOf(mixed, "failed"), /Not linked/);
  assert.equal(ana.jar.has(WHO), false);
  assertCleared(mixed, START);
  const exchange = setup.exchanges.at(-1)!;
  assert.equal(exchange.get("code"), first.code);
  assert.equal(challengeOf(exchange.get("code_verifier")!), second.challenge);
  // Its own code and verifier.
  const third = await ana.start();
  assert.equal((await ana.back(third.state, { code: third.code })).status, 302);
  assert.ok(ana.jar.get(WHO));
  assert.equal(challengeOf(setup.exchanges.at(-1)!.get("code_verifier")!), third.challenge);
});

test("Discord asking for consent starts a fresh step in the same browser", async () => {
  const setup = linkSetup(false);
  for (const error of ["consent_required", "interaction_required"]) {
    const ana = browser(setup), other = browser(setup);
    const first = await ana.start();
    const before = setup.exchanges.length;
    await startAgain(await other.back(first.state, { error }));
    const retry = await ana.back(first.state, { error });
    assert.equal(retry.status, 302);
    const to = new URL(retry.headers.get("location")!);
    assert.equal(to.origin + to.pathname, "https://discord.test/oauth2/authorize");
    assert.equal(to.searchParams.get("prompt"), "consent");
    const fresh = setup.authorize(to.href);
    assert.notEqual(fresh.state, first.state);
    const mark = ana.jar.get(START);
    assert.ok(mark);
    // The new step's start cookie replaced the first's: the first can't finish now.
    await startAgain(await ana.back(first.state, { error }));
    assert.equal(ana.jar.get(START), mark);
    assert.equal(setup.exchanges.length, before);
    const back = await ana.back(fresh.state, { code: fresh.code });
    assert.equal(back.headers.get("location"), `${LINK_PATH}#`);
    assert.ok(ana.jar.get(WHO));
  }
  const ana = browser(setup);
  const step = await ana.start();
  const declined = await ana.back(step.state, { error: "access_denied" });
  assert.match(await noticeOf(declined, "declined"), /nothing changed/);
  assertCleared(declined, START);
});

test("a Discord step from before the deploy asks to start over at either callback", async t => {
  const logs = linkLogs(t);
  const setup = linkSetup(false);
  const ana = browser(setup);
  const state = sealedJson({ k: "rblx", e: Date.now() + 60_000, n: "0123456789abcdef" });
  for (const path of ["/auth/install/callback", "/auth/discord/callback"]) {
    await assertExpired(await ana.back(state, { code: "old-code" }, path));
    assert.deepEqual(logs.pop(), { type: "roblox_link", outcome: "discord_expired", reason: "old_state" });
  }
  assert.equal(setup.exchanges.length, 0);
});

test("a Discord step expires at another app, at the install callback, or when its time runs out", async t => {
  const logs = linkLogs(t);
  const setup = linkSetup(false);
  const ana = browser(setup), otherApp = browser(linkSetup(false, "hello", "other"));
  const fromOther = await otherApp.start();
  for (const [name, value] of otherApp.jar) ana.jar.set(name, value);
  const expectExpired = async (step: typeof fromOther, reason: string, path?: string) => {
    const response = await ana.back(step.state, { code: step.code }, path);
    await assertExpired(response);
    assertCleared(response, START);
    assert.deepEqual(logs.pop(), { type: "roblox_link", outcome: "discord_expired", reason });
  };
  await expectExpired(fromOther, "other_app");
  await expectExpired(await ana.start(), "other_callback", "/auth/install/callback");
  const timedOut = await ana.start();
  const expires = setup.pages.claimOf(timedOut.state)!.e;
  t.mock.method(Date, "now", () => expires + 1);
  await expectExpired(timedOut, "expired");
  assert.equal(setup.exchanges.length, 0);
});

test("claimOf recognizes only a sealed Discord step for the Roblox link page", () => {
  const { pages } = linkSetup(false);
  const claim = { k: "rblx", e: Date.now() + 60_000, n: "0123456789abcdef", c: "camel" };
  const state = sealedJson(claim);
  assert.deepEqual(pages.claimOf(state), claim);
  assert.equal(pages.claimOf(randomBytes(24).toString("base64url")), null);
  assert.equal(pages.claimOf(sealedJson({ k: "pick" })), null);
  assert.equal(pages.claimOf(`${state}x`), null);
  assert.equal(pages.claimOf(null), null);
});

test("Roblox's grant is revoked even when reading the account fails or isn't an answer", async t => {
  const logs = linkLogs(t);
  for (const userinfo of [() => ({ body: undefined }), () => { throw new Error("connection reset"); }]) {
    const setup = linkSetup(true, "hello", "camel", userinfo);
    const ana = browser(setup);
    await ana.discordBack((await ana.get(LINK_PATH)).headers.get("location")!);
    const state = new URL((await ana.post(`${LINK_PATH}/roblox`)).headers.get("location")!).searchParams.get("state")!;
    const back = await ana.get(`${ROBLOX_CALLBACK_PATH}?code=rcode&state=${encodeURIComponent(state)}`);
    assert.equal(back.headers.get("location"), `${LINK_PATH}?notice=roblox_failed#`);
    assert.equal(setup.links.rows.size, 0);
    assert.equal(setup.outside.requests.filter(r => r.url.pathname === "/oauth/v1/token/revoke").length, 1);
    assert.equal(logs.at(-1)?.outcome, "roblox_userinfo_failed");
  }
});

test("cookies(): a value that won't decode is left out, and only spaces and tabs are trimmed", () => {
  // Any site under the same domain can set cookies: neither may fail a request or pass for a `__Host-` cookie.
  const header = "a=1; z=%; \u00a0__Host-camel_rblx=evil;b = 2 ;\tc=%20x\t; =nameless; d";
  assert.deepEqual(cookies(new Request(SITE, { headers: { cookie: header } })), { a: "1", "\u00a0__Host-camel_rblx": "evil", b: "2", c: " x" });
  // Long runs of spaces, which anyone can send, are read in one pass.
  const spaces = " ".repeat(16_000);
  assert.deepEqual(cookies(new Request(SITE, { headers: { cookie: `a=x${spaces}y${spaces}; b=1` } })), { a: `x${spaces}y`, b: "1" });
});

test("webSigninClient uses the website's sign-in app when set and camelBot otherwise", () => {
  const signin = { clientId: "signin", clientSecret: "signin-secret" };
  assert.deepEqual(webSigninClient({ clientSecret: "shared-secret", signin }, "camel"), signin);
  assert.deepEqual(webSigninClient({ clientSecret: "shared-secret" }, "camel"), { clientId: "camel", clientSecret: "shared-secret" });
});

test("without camel's Roblox app the page links by a code in the profile's About, which it reads back", async () => {
  const setup = linkSetup(false);
  const { links } = setup;
  const ana = browser(setup);
  await ana.discordBack((await ana.get(LINK_PATH)).headers.get("location")!);
  const home = await (await ana.get(LINK_PATH)).text();
  assert.doesNotMatch(home, /Link with Roblox/);
  assert.equal((await ana.post(`${LINK_PATH}/roblox`)).status, 404);
  // Its callback still answers only with a redirect.
  const off = await ana.get(`${ROBLOX_CALLBACK_PATH}?code=rcode&state=x`);
  assert.equal(off.headers.get("location"), `${LINK_PATH}?notice=roblox_off#`);
  assert.match(await (await ana.get(off.headers.get("location")!)).text(), /isn&#39;t on here: use a code/);
  assert.match(await (await ana.post(`${LINK_PATH}/code`, { username: "nobody_here" })).text(), /no Roblox account named/);
  const codePage = await (await ana.post(`${LINK_PATH}/code`, { username: "builderman" })).text();
  const code = /<div class="code">([a-z ]+)<\/div>/.exec(codePage)![1]!;
  assert.equal(code.split(" ").length, 5);
  // Not in the profile yet ("hello").
  assert.match(await (await ana.post(`${LINK_PATH}/check`)).text(), /isn&#39;t in that profile&#39;s About yet/);
  assert.equal(links.rows.size, 0);
  // In it now, among other words and punctuation.
  const again = browser(linkSetup(false, `Hi! ${code.toUpperCase()}. bye`));
  for (const [name, value] of ana.jar) again.jar.set(name, value);
  const done = await again.post(`${LINK_PATH}/check`);
  assert.match(await done.text(), /Linked to Builder.*take the code out/s);
});

test("ctx.roblox.erlc's host: the key from the manifest's secret (or the one named), commands need erlcCommands, bans are ledgered as erlcBan", async () => {
  const { Erlc } = await import("../src/app/erlc.ts");
  const sent: string[] = [];
  const erlc = new Erlc({ base: "https://prc.test", fetch: (async (_url: string, init: RequestInit = {}) => {
    sent.push(`${new Headers(init.headers).get("server-key")} ${init.body ?? ""}`);
    return new Response(JSON.stringify(init.method === "POST" ? { message: "Success" } : { Name: "Tampa", JoinLogs: [] }), { status: 200 });
  }) as typeof globalThis.fetch });
  const acted: unknown[][] = [];
  const keys: Record<string, string> = { TAMPA: "privateA-Server1", ERLC_SERVER_KEY: "privateB-Server2" };
  const host = (manifest: RobloxHostOptions["manifest"], preview?: RobloxHostOptions["preview"]) => robloxHost({
    roblox: new Roblox({ base: BASE, fetch: fakeRoblox().fetch }), links: new MemoryLinks() as unknown as RobloxLinks, publicUrl: "https://bots.example", manifest, erlc,
    sharesServer: async () => true, secret: async name => keys[name], act: async (...args) => { acted.push(args.slice(1, 4)); await args[6](); }, ...(preview ? { preview } : {}),
  });
  assert.equal((await host({ erlc: { secret: "TAMPA" } }).erlc(null)).id, "Server1");
  assert.equal((await host({}).erlc(null)).id, "Server2");
  assert.equal((await host({ erlc: { secret: "TAMPA" } }).erlc("ERLC_SERVER_KEY")).id, "Server2");
  await assert.rejects(host({}).erlc("NOPE"), /needs the private server's key in the bot's secret NOPE/);
  await assert.rejects(host({}).erlcCommand(null, ":h hi", {}), /needs `erlcCommands: true`/);
  assert.deepEqual(await host({ erlcCommands: true }).erlcCommand(null, ":kick Ben", { reason: "rdm" }), { message: "Success" });
  await host({ erlcCommands: true }).erlcCommand(null, ":h hi", {});
  assert.deepEqual(acted, [["erlcBan", null, "Server2::kick Ben"], ["erlcCommand", null, "Server2::h hi"]]);
  assert.deepEqual(sent.filter(line => line.includes("command")), ['privateB-Server2 {"command":":kick Ben"}', 'privateB-Server2 {"command":":h hi"}']);
  const logs: string[] = [];
  assert.match((await host({ erlcCommands: true }, { log: message => logs.push(message) }).erlcCommand(null, ":ban Ben", {})).message, /preview/);
  assert.deepEqual(logs, ['would run ":ban Ben" in the ER:LC server; a preview never runs commands']);
});
