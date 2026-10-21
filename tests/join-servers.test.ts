// Adding people to servers (the manifest's `joinServers`): each guard of the authorize link and the stored tokens
// (src/discord/authorizations.ts) and of the host's authorizeLink and addToServer (src/discord/host.ts), with Discord
// faked at its HTTP boundary and Postgres where tokens are kept.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { CommandEvent, MessageEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter } from "../src/discord/host.ts";
import { AUTHORIZE_SCOPES, AuthorizationError, BotAuthorizations, type AuthorizeClaim } from "../src/discord/authorizations.ts";
import { BREAKER_DEFAULTS, type BreakerLimits } from "../src/discord/breaker.ts";
import { JOIN_PERMISSIONS, botPermissions } from "../src/discord/install.ts";
import { LocalTokenVault } from "../src/discord/vault.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { sealWith } from "../src/api/auth.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const APP = "700000000000000001";
const OTHER_APP = "700000000000000002";
const GUILD = "100000000000000001";
const ELSEWHERE = "100000000000000777";
const CHANNEL = "200000000000000001";
const ANA = "300000000000000001";
const BO = { id: "300000000000000002", username: "bo", global_name: "Bo", avatar: null };
const SECRET = "own-client-secret-0123456789";
const REDIRECT = "https://bots.example/auth/install/callback";
const SESSION_SECRET = "a-session-secret-of-at-least-32-characters";

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
const fake = await new FakeRest().start();
after(async () => { await fake.stop(); await pg?.close(); });

/** What Discord's token endpoint answers next, by grant: tokens, or a refusal. */
let tokens: { scope: string; expires: number; refuse?: string } = { scope: "identify guilds.join", expires: 604800 };
let issued = 0;
fake.handler = req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const form = new URLSearchParams(String(req.body));
    const [client, secret] = Buffer.from(String(req.headers.authorization).replace(/^Basic /, ""), "base64").toString().split(":");
    if (client !== APP || secret !== SECRET) return { status: 401, body: { error: "invalid_client" } };
    if (tokens.refuse) return { status: 400, body: { error: tokens.refuse } };
    issued++;
    const kind = form.get("grant_type") === "refresh_token" ? "refreshed" : "access";
    return { body: { access_token: `${kind}-${issued}`, refresh_token: `refresh-${issued}`, expires_in: tokens.expires, scope: tokens.scope, token_type: "Bearer" } };
  }
  if (req.method === "POST" && req.path === "/oauth2/token/revoke") return { body: {} };
  // The app's own user (the bot's token): what the host never adds to a server.
  if (req.method === "GET" && req.path === "/users/@me" && req.headers.authorization === "Bot app-token") return { body: { id: APP, username: "gate" } };
  if (req.method === "GET" && req.path === "/users/@me" && /^Bearer (access|refreshed)-/.test(String(req.headers.authorization))) return { body: BO };
  return undefined;
};

const vault = new LocalTokenVault(randomBytes(32));
let secret: string | null = SECRET;
let redirects = [REDIRECT];
const authorizations = () => new BotAuthorizations({
  db: pg!.db, vault, sign: value => sealWith(SESSION_SECRET, value), redirectUri: REDIRECT, apiBase: fake.url,
  apps: { clientSecret: async () => secret, hasRedirect: async (_app, uri) => redirects.includes(uri) },
});
/** The claim a link's state carries, checked as the callback checks it (the web's seal). */
function claimOf(link: string): AuthorizeClaim {
  const state = new URL(link).searchParams.get("state")!;
  const at = state.lastIndexOf(".");
  assert.equal(sealWith(SESSION_SECRET, state.slice(0, at)), state, "signed with the session secret");
  return JSON.parse(Buffer.from(state.slice(0, at), "base64url").toString("utf8"));
}

beforeEach(async () => {
  tokens = { scope: "identify guilds.join", expires: 604800 };
  issued = 0;
  secret = SECRET;
  redirects = [REDIRECT];
  fake.requests.length = 0;
  if (!pg) return;
  await pg.db.query("delete from discord_bots");
  await pg.db.query("delete from discord_apps");
  await pg.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
  for (const app of [APP, OTHER_APP]) {
    await pg.db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'App', 'k', 't', 'ready')", [app, ANA]);
  }
  await pg.db.query(`insert into discord_bots (bot, name, app, manifest) values ('gate', 'gate', $1, '{"joinServers": true}')`, [APP]);
});

test("the link: Discord's screen for the bot's own app, identify and guilds.join, camel's redirect, a signed state that expires; only with the app's secret and redirect", { skip }, async () => {
  const store = authorizations();
  const link = await store.link("gate", APP, GUILD);
  const url = new URL(link);
  assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
  assert.deepEqual([url.searchParams.get("client_id"), url.searchParams.get("scope"), url.searchParams.get("redirect_uri"), url.searchParams.get("response_type")],
    [APP, AUTHORIZE_SCOPES.join(" "), REDIRECT, "code"]);
  const claim = claimOf(link);
  assert.deepEqual([claim.k, claim.b, claim.a, claim.d], ["authz", "gate", APP, GUILD]);
  assert.ok(claim.e > Date.now() && claim.e <= Date.now() + 30 * 60_000);
  // No client secret, or no redirect of camel's: refused, saying which.
  secret = null;
  await assert.rejects(store.link("gate", APP), (e: unknown) => e instanceof AuthorizationError && e.code === "needs_client_secret");
  secret = SECRET;
  redirects = [];
  await assert.rejects(store.link("gate", APP), (e: unknown) => e instanceof AuthorizationError && e.code === "needs_redirect");
  redirects = [REDIRECT];
  await assert.rejects(store.link("gate", APP, "x".repeat(101)), (e: unknown) => e instanceof AuthorizationError && e.code === "invalid_data");
});

test("the callback keeps the person's tokens sealed (never in plain text), for that bot and app only", { skip }, async () => {
  const store = authorizations();
  const claim = claimOf(await store.link("gate", APP));
  const { user, scopes } = await store.complete(claim, "code-1");
  assert.equal(user.id, BO.id);
  assert.deepEqual(scopes, ["identify", "guilds.join"]);
  const { rows: [row] } = await pg!.db.query(`select * from bot_authorizations where bot = 'gate' and "user" = $1`, [BO.id]);
  assert.equal(row.app, APP);
  assert.ok(!JSON.stringify(row).includes("access-1") && !JSON.stringify(row).includes("refresh-1"), "sealed");
  assert.equal(await store.accessToken("gate", APP, BO.id), "access-1");
  // Another bot, or the same bot asked under another app: nothing.
  assert.equal(await store.accessToken("other", APP, BO.id), null);
  assert.equal(await store.accessToken("gate", OTHER_APP, BO.id), null, "under another app: none (and forgotten)");
  assert.equal((await pg!.db.query("select count(*)::int as n from bot_authorizations")).rows[0].n, 0);
});

test("the callback refuses a bot that moved to another app or stopped asking, and Discord's answer without guilds.join", { skip }, async () => {
  const store = authorizations();
  const claim = claimOf(await store.link("gate", APP));
  await pg!.db.query("update discord_bots set app = $1 where bot = 'gate'", [OTHER_APP]);
  await assert.rejects(store.complete(claim, "code-1"), (e: unknown) => e instanceof AuthorizationError && e.code === "bot_changed");
  await pg!.db.query(`update discord_bots set app = $1, manifest = '{}' where bot = 'gate'`, [APP]);
  await assert.rejects(store.complete(claim, "code-1"), (e: unknown) => e instanceof AuthorizationError && e.code === "bot_changed");
  await pg!.db.query(`update discord_bots set manifest = '{"joinServers": true}' where bot = 'gate'`);
  tokens.scope = "identify";
  await assert.rejects(store.complete(claim, "code-1"), (e: unknown) => e instanceof AuthorizationError && e.code === "scope_missing");
  // A code Discord refuses (used twice, or forged).
  tokens.refuse = "invalid_grant";
  await assert.rejects(store.complete(claim, "code-1"), (e: unknown) => e instanceof AuthorizationError && e.code === "invalid_grant");
  assert.equal((await pg!.db.query("select count(*)::int as n from bot_authorizations")).rows[0].n, 0, "nothing kept");
});

test("a token about to expire is refreshed on use; one Discord won't refresh (revoked) is deleted", { skip }, async () => {
  const store = authorizations();
  tokens.expires = 60;
  await store.complete(claimOf(await store.link("gate", APP)), "code-1");
  assert.equal(await store.accessToken("gate", APP, BO.id), "refreshed-2", "refreshed, as it expires within 5 minutes");
  assert.equal(fake.find("POST", "/oauth2/token").length, 2);
  await pg!.db.query(`update bot_authorizations set expires_at = now() - interval '1 minute'`);
  tokens.refuse = "invalid_grant";
  assert.equal(await store.accessToken("gate", APP, BO.id), null);
  assert.equal((await pg!.db.query("select count(*)::int as n from bot_authorizations")).rows[0].n, 0);
  // Discord down is not a revocation: kept, and the bot told to try again.
  tokens.refuse = undefined;
  await store.complete(claimOf(await store.link("gate", APP)), "code-2");
  await pg!.db.query(`update bot_authorizations set expires_at = now() - interval '1 minute'`);
  tokens.refuse = "server_error";
  await assert.rejects(store.accessToken("gate", APP, BO.id), AuthorizationError);
  assert.equal((await pg!.db.query("select count(*)::int as n from bot_authorizations")).rows[0].n, 1);
});

test("deleted after 30 days unused (revoked on Discord first), when the bot moves to another app, and with the bot or the app", { skip }, async () => {
  const store = authorizations();
  await store.complete(claimOf(await store.link("gate", APP)), "code-1");
  assert.equal(await store.sweep(), 0);
  await pg!.db.query(`update bot_authorizations set used_at = now() - interval '31 days'`);
  assert.equal(await store.sweep(), 1);
  assert.equal(fake.find("POST", "/oauth2/token/revoke").length, 1);
  assert.equal(new URLSearchParams(String(fake.find("POST", "/oauth2/token/revoke")[0]!.body)).get("token"), "access-1");
  await store.complete(claimOf(await store.link("gate", APP)), "code-2");
  await pg!.db.query("update discord_bots set app = $1 where bot = 'gate'", [OTHER_APP]);
  assert.equal(await store.sweep(), 1);
  await pg!.db.query("update discord_bots set app = $1 where bot = 'gate'", [APP]);
  await store.complete(claimOf(await store.link("gate", APP)), "code-3");
  await pg!.db.query("delete from discord_bots where bot = 'gate'");
  assert.equal((await pg!.db.query("select count(*)::int as n from bot_authorizations")).rows[0].n, 0, "gone with the bot");
});

// The host: what bot code can ask, against a fake store of authorizations.

/** A store where only BO authorized `gate`, whose token is "bo-token". */
function fakeAuthorizations() {
  const forgotten: string[] = [];
  return {
    forgotten,
    link: async (bot: string, app: string, data?: string) => `https://discord.com/oauth2/authorize?client_id=${app}&bot=${bot}${data ? `&d=${data}` : ""}`,
    accessToken: async (bot: string, _app: string, user: string) => (bot === "gate" && user === BO.id ? "bo-token" : null),
    forget: async (_bot: string, user: string) => { forgotten.push(user); },
  };
}

const command = (bot = "gate"): CommandEvent => ({
  kind: "command", bot, guild: GUILD, channel: CHANNEL, user: { id: ANA, name: "Ana" }, at: Date.now(), delivery: snowflake(),
  interaction: { id: snowflake(), token: "tok" }, name: "join", options: {},
});

async function hostFor(options: { ownApp?: boolean; capabilities?: Record<string, boolean>; breaker?: BreakerLimits; joinLimiter?: SendLimiter; event?: CommandEvent | MessageEvent } = {}) {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "gate", name: "gate" });
  if (options.ownApp !== false) await directory.setApp("gate", APP);
  await directory.bind("gate", GUILD, [CHANNEL]);
  const store = fakeAuthorizations();
  const rest = new DiscordRest({ token: "app-token", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
  const host = new DiscordBotHost({
    rest, applicationId: options.ownApp === false ? "500000000000000001" : APP, ownApp: options.ownApp !== false, directory, limiter: new SendLimiter({ limit: 1000 }),
    capabilities: options.capabilities ?? { joinServers: true }, event: options.event ?? command(), authorizations: store,
    ...(options.breaker ? { breaker: options.breaker } : {}), ...(options.joinLimiter ? { joinLimiter: options.joinLimiter } : {}),
  });
  return { host, store, directory };
}

const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);
const puts = () => fake.find("PUT", new RegExp(`^/guilds/\\d+/members/\\d+$`));

test("authorizeLink and addToServer: own app only, with joinServers", async () => {
  const shared = (await hostFor({ ownApp: false })).host;
  await assert.rejects(shared.authorizeLink({}), refused(/only for a bot under its own Discord app/));
  await assert.rejects(shared.addToServer(GUILD, BO.id, {}), refused(/only for a bot under its own Discord app/));
  const without = (await hostFor({ capabilities: {} })).host;
  await assert.rejects(without.authorizeLink({}), refused(/needs `joinServers: true`/));
  await assert.rejects(without.addToServer(GUILD, BO.id, {}), refused(/needs `joinServers: true`/));
  const { host } = await hostFor();
  assert.deepEqual(await host.authorizeLink({ data: GUILD }), { url: `https://discord.com/oauth2/authorize?client_id=${APP}&bot=gate&d=${GUILD}` });
  await assert.rejects(host.authorizeLink({ data: "x".repeat(101) }), refused(/at most 100 characters/));
  assert.equal(puts().length, 0);
});

test("through someone's own install (context user) a bot can make its authorize link, but not add anyone", async () => {
  const event = { ...command(), context: "user" as const };
  const { host } = await hostFor({ event });
  assert.equal((await host.authorizeLink({})).url.startsWith("https://discord.com/oauth2/authorize"), true);
  await assert.rejects(host.addToServer(GUILD, BO.id, {}), refused(/can only answer/));
});

test("addToServer: only into the bot's servers, only someone who authorized this bot, roles only with roles; the token goes to Discord, never back", async () => {
  fake.requests.length = 0;
  const { host } = await hostFor();
  await assert.rejects(host.addToServer(ELSEWHERE, BO.id, {}), refused(/only to servers it is added to/));
  await assert.rejects(host.addToServer(GUILD, ANA, {}), refused(/hasn't authorized this bot/));
  await assert.rejects(host.addToServer(GUILD, BO.id, { roles: ["400000000000000001"] }), refused(/needs `roles: true`/));
  await assert.rejects(host.addToServer(GUILD, BO.id, { roles: Array.from({ length: 11 }, () => snowflake()) }), refused(/at most 10 role ids/));
  await assert.rejects(host.addToServer(GUILD, APP, {}), refused(/can't add its own app/));
  assert.equal(puts().length, 0, "nothing reached Discord");
  const result = await host.addToServer(GUILD, BO.id, {});
  assert.deepEqual(result, { added: true });
  assert.ok(!JSON.stringify(result).includes("bo-token"));
  const [put] = puts();
  assert.equal(put!.path, `/guilds/${GUILD}/members/${BO.id}`);
  assert.deepEqual(put!.body, { access_token: "bo-token" });
  assert.equal(put!.headers.authorization, "Bot app-token");
  // With roles (and `roles: true`); and someone already in: added false.
  const withRoles = (await hostFor({ capabilities: { joinServers: true, roles: true } })).host;
  const handler = fake.handler;
  fake.handler = req => req.method === "PUT" && req.path.startsWith("/guilds/") ? { status: 204 } : handler(req);
  try {
    assert.deepEqual(await withRoles.addToServer(GUILD, BO.id, { roles: ["400000000000000001", "400000000000000001"] }), { added: false });
    assert.deepEqual(puts().at(-1)!.body, { access_token: "bo-token", roles: ["400000000000000001"] });
  } finally { fake.handler = handler; }
});

test("addToServer: a token Discord no longer takes (they removed the app) is forgotten and the bot told to send a new link", async () => {
  const { host, store } = await hostFor();
  const handler = fake.handler;
  fake.handler = req => req.method === "PUT" && req.path.startsWith("/guilds/") ? { status: 403, body: { code: 50025, message: "Invalid OAuth2 access token" } } : handler(req);
  try {
    await assert.rejects(host.addToServer(GUILD, BO.id, {}), refused(/authorization no longer works .*authorizeLink\(\) again/));
    assert.deepEqual(store.forgotten, [BO.id]);
  } finally { fake.handler = handler; }
});

test("addToServer: 10 a minute per bot, and the moderation breaker stops a bot pulling people in en masse", async () => {
  const limiter = new SendLimiter({ limit: 2, windowMs: 60_000, what: "people added to servers" });
  const breaker: BreakerLimits = { ...BREAKER_DEFAULTS, max: { ...BREAKER_DEFAULTS.max, joins: 3 } };
  const { host } = await hostFor({ joinLimiter: limiter });
  await host.addToServer(GUILD, BO.id, {});
  await host.addToServer(GUILD, BO.id, {});
  await assert.rejects(host.addToServer(GUILD, BO.id, {}), (e: unknown) => /people added to servers/.test((e as Error).message));
  // The breaker counts each add in the ledger: past its limit, refused for the cool-off, before Discord is asked.
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "gate", name: "gate" });
  await directory.setApp("gate", APP);
  await directory.bind("gate", GUILD, [CHANNEL]);
  const make = () => new DiscordBotHost({
    rest: new DiscordRest({ token: "app-token", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 }), applicationId: APP, ownApp: true, directory,
    limiter: new SendLimiter({ limit: 1000 }), capabilities: { joinServers: true }, event: command(), authorizations: fakeAuthorizations(), breaker,
  });
  for (let i = 0; i < 3; i++) await make().addToServer(GUILD, BO.id, {});
  const before = puts().length;
  await assert.rejects(make().addToServer(GUILD, BO.id, {}), refused(/stopped this bot's .*adding people to servers.*more than 3 people added to servers/));
  assert.equal(puts().length, before, "refused before Discord");
  await assert.rejects(make().addToServer(GUILD, BO.id, {}), refused(/stopped this bot's/));
});

test("joinServers asks its servers for Create Invite", () => {
  assert.equal(botPermissions({ joinServers: true }) & JOIN_PERMISSIONS, JOIN_PERMISSIONS);
  assert.equal(botPermissions({}) & JOIN_PERMISSIONS, 0n);
});
