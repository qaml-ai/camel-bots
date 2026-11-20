import { managerTool } from "./manager-fixture.ts";
// The web API (src/api) on a real node: Postgres, v8-exec and SQLite, with Discord faked at its HTTP boundary (OAuth,
import { REWARDS } from "../src/shared/rewards.ts";
// the user's and the app's REST calls) and camelRun faked at its HTTP API and its identity tokens (tests/camelrun.ts).
import { test, after } from "node:test";
import { Agents } from "@camelai/run";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { crc32, inflateRawSync } from "node:zlib";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { definitionKey, draftKey, userAgentKey } from "../src/api/builder.ts";
import { PREVIEW_CHANNEL, PREVIEW_CHANNELS, PREVIEW_GUILD, PREVIEW_PEOPLE, PREVIEW_VOICE, sourceHash, TEMPLATE } from "../src/api/bots.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { BundleMap } from "../src/runtime/source-map.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { CommandEvent } from "../src/types.ts";
import { openapi } from "../scripts/openapi.ts";
import { USAGE_SQL } from "../src/ops/queries.ts";
import { rollUpEventDays } from "../src/ops/event-rollup.ts";
import { rollUpBots } from "../src/ops/activity.ts";
import { LocalTokenVault, MADE_WITH_LINE, MAX_APPS_PER_OWNER, Permissions } from "../src/discord/index.ts";
import { notAddedMessage } from "../src/discord/manage.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { callback, cookiesOf, signIn as signInAt, startSignIn, type Started } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const OTHER_GUILD = "100000000000000003";
const CHANNEL = "200000000000000002";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: "abc" },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};

test("openapi.json is generated from the API's schemas (npm run openapi)", () => {
  assert.deepEqual(JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8")), JSON.parse(JSON.stringify(openapi())));
});

test("OpenAPI describes public links, policies, other servers and anonymous reports", () => {
  const api = openapi();
  for (const path of ["/api/bots/{id}/public-link", "/api/bots/{id}/public-link/code", "/api/bots/{id}/public-servers", "/api/bots/{id}/public-servers/{guild}", "/api/public-bots/{code}", "/api/public-bots/{code}/report"]) {
    assert.ok(api.paths[path], path);
  }
  assert.ok(api.paths["/api/bots/{id}/public-texts/{kind}"]?.put);
  assert.ok(api.paths["/api/bots/{id}/public-texts/{kind}"]?.delete);
  assert.ok(api.paths["/api/public-bots/{code}/terms"]?.get);
  assert.ok(api.paths["/api/public-bots/{code}/privacy"]?.get);
});

test("OpenAPI describes page mentions and member pickers without exposing channel permissions", () => {
  const api = openapi();
  const route = api.paths["/api/servers/{guildId}/bots/{botId}/members"].get as any;
  assert.ok(route.parameters.some((parameter: any) => parameter.name === "q" && parameter.in === "query"));
  const schemas = api.components.schemas as any;
  assert.ok(schemas.ConfigMember.properties.avatar);
  assert.ok(schemas.ConfigTargets.properties.members);
  assert.ok(schemas.PageDataResult.anyOf.some((result: any) => result.properties?.mentions));
  assert.ok(!schemas.ConfigChannel.properties.everyoneCanView);
});

/** A zip's files by path, in order (its local headers: deflated or stored). */
function unzip(archive: Buffer): Record<string, string> {
  const files: Record<string, string> = {};
  let at = 0;
  while (archive.readUInt32LE(at) === 0x04034b50) {
    const [method, size, nameLength, extra] = [archive.readUInt16LE(at + 8), archive.readUInt32LE(at + 18), archive.readUInt16LE(at + 26), archive.readUInt16LE(at + 28)];
    const name = archive.subarray(at + 30, at + 30 + nameLength).toString();
    const data = archive.subarray(at + 30 + nameLength + extra, at + 30 + nameLength + extra + size);
    const content = method === 8 ? inflateRawSync(data) : data;
    assert.equal(crc32(content), archive.readUInt32LE(at + 14));
    files[name] = content.toString();
    at += 30 + nameLength + extra + size;
  }
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  assert.equal(archive.readUInt16LE(archive.length - 12), Object.keys(files).length);
  return files;
}

test("the web API: sign-in, owners only, drafts, preview isolation, release and rollback, bindings, install, the builder", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const runtime = camelRun.runtime;
  const v8 = new V8Exec({ prespawn: 2 });
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });

  // Discord: OAuth (codes name the user), the user's own calls (tokens name the user), and the app's.
  const verifiers = new Map<string, string>();
  const challenges = new Map<string, string>();
  const apps = new FakeApps();
  let failProfile = false;
  // How the shared app's channel list fails next: kicked from the server, or a 403 for something else. (A rate limit
  // would hold the route's bucket for the rest of the test: tests/discord-errors.test.ts has it.)
  let channelsFail: "kicked" | "denied" | null = null;
  // The user's guild list answers 429 this many times first.
  let guildsLimited = 0;
  // #general's overwrites, as own apps see them (src/discord/reach.ts): @everyone can't view or read history there, and
  // the app's role is allowed to view it (`role`) or not; or, as Discord answers from 2026-11-16 (channel obfuscation),
  // left out of the list and 403 on its own (`omitted`).
  let general: "open" | "hidden" | "role" | "omitted" = "open";
  discord.handler = async req => {
    if (channelsFail && req.path === `/guilds/${GUILD}/channels` && req.headers.authorization === "Bot bot-token") {
      const fail = channelsFail;
      channelsFail = null;
      if (fail === "kicked") return { status: 403, body: { message: "Missing Access", code: 50001 } };
      return { status: 403, body: { message: "Missing Permissions", code: 50013 } };
    }
    if (guildsLimited > 0 && req.path === "/users/@me/guilds") {
      guildsLimited--;
      return { status: 429, headers: { "retry-after": "0.05" }, body: { message: "You are being rate limited.", retry_after: 0.05, global: false } };
    }
    if (failProfile && req.method === "PATCH" && req.path === "/users/@me") return { status: 429, headers: { "retry-after": "1800" }, body: { message: "You are being rate limited.", retry_after: 1800, global: false } };
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const form = new URLSearchParams(req.body);
      if (form.get("grant_type") === "authorization_code" && form.get("code")!.startsWith("install-")) {
        return { body: { access_token: "installer", guild: { id: GUILD, name: "Test server" } } };
      }
      const [user, challengeKey] = form.get("code")!.split(":");
      verifiers.set(challengeKey, form.get("code_verifier") ?? "");
      // How Discord refuses a wrong client secret.
      if (user === "refused") return { status: 401, body: { error: "invalid_client", error_description: "Invalid \"client_secret\" in request." } };
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    if (req.path === "/users/@me" && req.headers.authorization === "Bearer token-limited") {
      return { status: 429, body: { message: "You are being rate limited.", retry_after: 30, global: false } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) {
      return { body: [
        { id: GUILD, name: "Test server", icon: null, owner: user === "ana", permissions: user === "ana" ? "8" : "0" },
        { id: OTHER_GUILD, name: "Elsewhere", icon: "i", owner: false, permissions: String(1 << 5) },
      ] };
    }
    if (req.path === `/guilds/${GUILD}/channels`) {
      return { body: [
        { id: "200000000000000010", name: "Bots", type: 4, position: 0 },
        { id: "200000000000000011", name: "commands", type: 0, position: 0, parent_id: "200000000000000010" },
        {
          id: CHANNEL, name: "general", type: 0, position: 1,
          permission_overwrites: general === "open" ? [] : [
            { id: GUILD, type: 0, allow: "0", deny: String((1 << 10) | (1 << 16)) },
            ...(general === "role" ? [{ id: "800000000000000001", type: 0, allow: String(1 << 10), deny: "0" }] : []),
          ],
        },
        { id: "200000000000000009", name: "Voice", type: 2 },
      ].filter(channel => general !== "omitted" || channel.id !== CHANNEL) };
    }
    if (req.path === `/channels/${CHANNEL}` && general === "omitted") return { status: 403, body: { message: "Missing Access", code: 50001 } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    if (req.path === `/guilds/${GUILD}/roles`) return { body: [{ id: GUILD, permissions: String((1 << 10) | (1 << 11) | (1 << 16)) }, { id: "800000000000000001", permissions: "0" }] };
    if (req.path.startsWith(`/guilds/${GUILD}/members/`)) return { body: { roles: ["800000000000000001"] } };
    return undefined;
  };

  const { pool } = await testDatabase();
  const db = pool();
  const publicUrl = "https://bots.example";
  node = await createNode({
    node: "api-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
    // Voice on (VOICE=on), as in production: previews of speech say what a talking bot would speak.
    voice: { webhookSecret: `whsec_${Buffer.from("api test").toString("base64")}` },
  });
  const base = node.url;

  // A file-looking URL outside the web handler must not inherit a CDN's cacheable default for 404s either.
  for (const method of ["GET", "HEAD"]) {
    const missing = await fetch(`${base}/healthz/missing.js`, { method });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("cache-control"), "no-store");
  }

  // Each sign-in's outcome is an ops event, written after the redirect: the next one, once it is there.
  let signins = 0;
  const signinEvent = async () => {
    signins++;
    for (let tries = 0; tries < 250; tries++) {
      const { rows } = await db.query("select kind, subject, detail from ops_events where kind in ('signin_completed', 'signin_failed') order by id");
      if (rows.length >= signins) {
        assert.equal(rows.length, signins, "one event a sign-in");
        return rows[signins - 1];
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`sign-in event ${signins} wasn't recorded`);
  };

  // Sign in: the redirect carries a state and a PKCE challenge, the callback exchanges the code with its verifier.
  const signIn = async (user: keyof typeof USERS) => {
    const started = await startSignIn(base);
    assert.equal(started.response.status, 302);
    const { authorize, state } = started;
    assert.equal(authorize.origin + authorize.pathname, "https://discord.test/oauth2/authorize");
    assert.equal(authorize.searchParams.get("scope"), "identify guilds email");
    assert.equal(authorize.searchParams.get("redirect_uri"), `${publicUrl}/auth/discord/callback`);
    challenges.set(state, authorize.searchParams.get("code_challenge")!);
    const back = await callback(base, started, `${user}:${state}`);
    assert.equal(back.headers.get("location"), "/");
    const cookie = back.headers.getSetCookie().find(line => line.startsWith("camel_session="))!;
    assert.match(cookie, /HttpOnly; Secure; SameSite=Lax; Max-Age=2592000/);
    assert.equal(createHash("sha256").update(verifiers.get(state)!).digest("base64url"), challenges.get(state));
    // Their first: it made the account. No link's ref; to the web app, from a link (no page of the site), and back
    // with the start cookie (the browser it started in); Node's fetch is no known browser.
    assert.deepEqual(await signinEvent(), { kind: "signin_completed", subject: USERS[user].id, detail: {
      isNew: true, ref: null, to: "app", started: "link", sameBrowser: true, confirmed: false, device: "unknown", inApp: null, startDevice: "unknown", startInApp: null,
    } });
    // The state is used up.
    const again = await callback(base, started, `${user}:${state}`);
    assert.match(again.headers.get("location")!, /signinError=signin_expired/);
    assert.deepEqual(await signinEvent(), { kind: "signin_failed", subject: "signin_expired", detail: { stage: "state" } });
    return cookie.split(";")[0];
  };
  const ana = await signIn("ana");
  const bo = await signIn("bo");

  // A sign-in that fails sends the person back with its code, as ever, and is logged and recorded with the step it
  // failed at and what Discord said: never the code, state, verifier, tokens, client secret or the rest of its answer.
  // Each comes back to the browser it started in (`started`), where one started.
  const failing = async (query: string, started?: Started) => {
    const callback = await fetch(`${base}/auth/discord/callback?${query}`, { redirect: "manual", headers: started ? { cookie: started.cookies } : {} });
    assert.equal(callback.status, 302);
    // No cookie set; the start's is cleared.
    assert.equal(cookiesOf(callback).size, 0);
    const { kind, subject, detail } = await signinEvent();
    assert.equal(kind, "signin_failed");
    return { location: callback.headers.get("location"), subject, detail };
  };
  const refusedStart = await startSignIn(base);
  const signinLines: string[] = [];
  const logError = console.error;
  console.error = (...args: unknown[]) => void signinLines.push(args.join(" "));
  let badSecret: Awaited<ReturnType<typeof failing>>;
  try { badSecret = await failing(`code=refused:${refusedStart.state}&state=${refusedStart.state}`, refusedStart); }
  finally { console.error = logError; }
  // A wrong client secret, told apart from a bad code by Discord's OAuth error.
  assert.deepEqual(badSecret, { location: "/?signinError=discord_refused", subject: "discord_refused", detail: { stage: "token", status: 401, discordError: "invalid_client", to: "app" } });
  assert.deepEqual(signinLines.filter(line => line.startsWith('{"type":"signin_failed"')).map(line => JSON.parse(line)),
    [{ type: "signin_failed", code: "discord_refused", stage: "token", status: 401, discordError: "invalid_client", ref: null, to: "app" }]);
  const limitedStart = await startSignIn(base);
  assert.deepEqual(await failing(`code=limited:${limitedStart.state}&state=${limitedStart.state}`, limitedStart),
    { location: "/?signinError=rate_limited", subject: "rate_limited", detail: { stage: "me", status: 429, to: "app" } });
  const cancelledStart = await startSignIn(base);
  assert.deepEqual(await failing(`error=access_denied&error_description=The+resource+owner+or+authorization+server+denied+the+request&state=${cancelledStart.state}`, cancelledStart),
    { location: "/?signinError=signin_cancelled", subject: "signin_cancelled", detail: { stage: "callback", discordError: "access_denied", to: "app" } });
  assert.deepEqual(await failing("state=no-code"), { location: "/?signinError=invalid_callback", subject: "invalid_callback", detail: { stage: "callback" } });
  assert.deepEqual(await failing("code=ana:never&state=never-started"), { location: "/?signinError=signin_expired", subject: "signin_expired", detail: { stage: "state" } });
  // Older than 10 minutes: expired too.
  const oldStart = await startSignIn(base);
  await db.query("update oauth_states set created_at = now() - interval '11 minutes' where state = $1", [oldStart.state]);
  assert.deepEqual(await failing(`code=ana:${oldStart.state}&state=${oldStart.state}`, oldStart), { location: "/?signinError=signin_expired", subject: "signin_expired", detail: { stage: "state" } });
  const recorded = JSON.stringify((await db.query("select subject, detail from ops_events where kind like 'signin_%'")).rows);
  for (const secret of ["client-secret", "token-", "refresh-", "Invalid", "resource owner", refusedStart.state, limitedStart.state, oldStart.state, ...[...verifiers.values()].filter(Boolean)]) {
    assert.ok(!recorded.includes(secret), `ops_events has ${secret}`);
  }

  const call = async (cookie: string | null, method: string, path: string, json?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, {
      method, redirect: "manual",
      headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    const type = response.headers.get("content-type") ?? "";
    return { status: response.status, body: type.includes("json") ? await response.json() : type.includes("sqlite") ? new Uint8Array(await response.arrayBuffer()) : await response.text() };
  };

  assert.deepEqual((await call(ana, "GET", "/api/me")).body, { id: USERS.ana.id, name: "Ana", avatarUrl: `https://cdn.discordapp.com/avatars/${USERS.ana.id}/abc.png`, email: null, emailSource: null, notifyOffline: true, notifyTips: true, notifyReferrals: true, notifyCreditsLow: false, preferredLocale: null, rewards: true, ops: false, termsAgreed: false, termsChanged: false, communityCard: null, announcements: [] });
  assert.deepEqual((await call(null, "GET", "/api/me")).body, { error: { code: "unauthenticated", message: "Sign in first" } });
  assert.equal((await call(`${ana}x`, "GET", "/api/me")).status, 401);

  assert.equal((await call(null, "GET", "/api/rewards")).status, 401);
  const rewards = (await call(ana, "GET", "/api/rewards")).body;
  assert.equal(rewards.enabled, true); assert.equal(rewards.live, false);
  assert.equal(rewards.people.credits, REWARDS.person.credits); assert.equal(rewards.servers.minMembers, 10);
  node.rewards.options.mode = "team"; node.rewards.options.team = [USERS.ana.id];
  assert.equal((await call(bo, "GET", "/api/rewards")).body.enabled, false);
  assert.equal((await call(bo, "GET", "/api/me")).body.rewards, undefined);
  node.rewards.options.mode = "on";

  // Referral routes hide the program while off, and never expose a referrer's id publicly.
  assert.equal((await call(null, "GET", "/api/referrals")).status, 401);
  assert.equal((await call(ana, "GET", "/api/referrals")).body.enabled, false);
  assert.equal((await call(ana, "PATCH", "/api/me", { notifyReferrals: false })).body.notifyReferrals, false);
  assert.equal((await call(ana, "PATCH", "/api/me", { notifyCreditsLow: true })).body.notifyCreditsLow, true);
  assert.equal((await call(ana, "GET", "/api/me")).body.notifyCreditsLow, true);
  assert.equal((await call(ana, "PATCH", "/api/me", { notifyCreditsLow: "yes" })).status, 400);
  const unchanged = (await call(ana, "PATCH", "/api/me", {})).body;
  assert.equal(unchanged.notifyCreditsLow, true);
  assert.equal(unchanged.notifyReferrals, false);
  assert.equal((await call(ana, "PATCH", "/api/me", { notifyCreditsLow: false })).body.notifyCreditsLow, false);
  const discordLocale = (await db.query("select locale from users where id = $1", [USERS.ana.id])).rows[0].locale;
  assert.equal((await call(ana, "PATCH", "/api/me", { preferredLocale: "pt-BR" })).body.preferredLocale, "pt-BR");
  assert.equal((await call(ana, "GET", "/api/me")).body.preferredLocale, "pt-BR");
  assert.equal((await db.query("select locale from users where id = $1", [USERS.ana.id])).rows[0].locale, discordLocale, "the app preference never replaces Discord's locale");
  assert.equal((await call(ana, "PATCH", "/api/me", { preferredLocale: "en-US" })).status, 400);
  assert.equal((await call(ana, "GET", "/api/me")).body.preferredLocale, "pt-BR");
  assert.equal((await call(ana, "PATCH", "/api/me", { preferredLocale: "en" })).body.preferredLocale, "en");
  assert.equal((await call(ana, "GET", "/api/me")).body.notifyTips, true);
  assert.equal((await call(ana, "PATCH", "/api/me", { notifyReferrals: true })).body.notifyReferrals, true);
  assert.equal((await call(null, "GET", "/api/referrals/invite/UNKNOWN")).status, 404);
  const referralBot = "00000000-0000-4000-8000-000000000001";
  await db.query("insert into app_bots(bot,owner) values($1,$2)", [referralBot, USERS.ana.id]);
  await db.query("insert into bot_versions(bot,version,script,manifest) values($1,1,'','{}')", [referralBot]);
  const referralCode = await node.referrals.codeFor(USERS.ana.id);
  assert.deepEqual((await call(null, "GET", `/api/referrals/invite/${referralCode}`)).body, { referrer: { name: "Ana" }, rewards: false, creator: false });
  node.referrals.options.mode = "team";
  node.referrals.options.team = [USERS.ana.id];
  const referralView = (await call(ana, "GET", "/api/referrals")).body;
  assert.equal(referralView.enabled, true);
  assert.equal(referralView.eligible, true);
  assert.equal(referralView.link, `${publicUrl}/r/${referralCode}`);
  assert.equal((await call(bo, "GET", "/api/referrals")).body.enabled, false);
  assert.deepEqual((await call(null, "GET", `/api/referrals/invite/${referralCode}`)).body, { referrer: { name: "Ana" }, rewards: true, creator: false });
  await db.query("update referral_codes set disabled_at=now() where user_id=$1", [USERS.ana.id]);
  assert.equal((await call(null, "GET", `/api/referrals/invite/${referralCode}`)).status, 404);
  await db.query("delete from referral_codes where user_id=$1", [USERS.ana.id]);
  await db.query("delete from app_bots where bot=$1", [referralBot]);
  node.referrals.options.mode = "off";

  // Guilds: only those the user manages, and whether the app is in them.
  await pool().query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true)", [GUILD]);
  assert.deepEqual((await call(ana, "GET", "/api/guilds")).body, [
    { id: GUILD, name: "Test server", iconUrl: null, canManage: true, botInstalled: true },
    { id: OTHER_GUILD, name: "Elsewhere", iconUrl: `https://cdn.discordapp.com/icons/${OTHER_GUILD}/i.png`, canManage: true, botInstalled: false },
  ]);
  assert.deepEqual((await call(bo, "GET", "/api/guilds")).body.map((guild: { id: string }) => guild.id), [OTHER_GUILD]);

  // CSRF: a mutation needs X-Requested-With, and the app's own Origin.
  assert.equal((await fetch(`${base}/api/bots`, { method: "POST", headers: { cookie: ana, "content-type": "application/json" }, body: "{}" })).status, 403);
  assert.equal((await call(ana, "POST", "/api/bots", { name: "x", description: "y" }, { origin: "https://evil.example" })).status, 403);

  // Create: from the template. It gets no agent of its own: its owner's camel-builder opens it.
  const created = await call(ana, "POST", "/api/bots", { name: "Counter Bot", description: "Counts things" });
  assert.equal(created.status, 201);
  const bot = created.body;
  assert.equal((await db.query("select server_storage_required from app_bots where bot = $1", [bot.id])).rows[0].server_storage_required, true);
  // The long lifecycle below exercises a legacy one-database bot.
  await db.query("update app_bots set server_storage_required = false where bot = $1", [bot.id]);
  assert.deepEqual({ ...bot, id: undefined, updatedAt: undefined }, { id: undefined, name: "counter-bot", description: "Counts things", avatarEmoji: "🤖", avatarColor: null, picture: null, status: "draft", releasedVersion: null, draftChanged: true, lastActivityAt: null, usesLast24h: 0, bindings: [], notAddedChannels: [], pausedSchedules: [], app: null, chatsInDms: false, voice: "rachel", updatedAt: undefined });
  assert.equal(camelRun.agents.size, 0);
  const definition = camelRun.calls.find(entry => entry.path === "/v1/definitions")!.body;
  assert.deepEqual(definition.mcpServers, [{ name: "bot", url: `${publicUrl}/builder/mcp`, auth: { type: "runtime" }, exposure: "direct", audience: `urn:camelrun:test:${definitionKey(publicUrl)}`, approval: { tools: { publish_bot: "always", rollback_bot: "always", update_templates: "always", undo_template_update: "always", delete_bot: "always", uninstall: "always", add_all_channels: "always", enable_server_members: "always", remove_app: "always", set_bot_profile: "always", set_app_pictures: "always" } } }]);
  assert.equal(definition.applyOnUpdate, true);
  assert.equal(definition.fileTools, true);
  assert.match(definition.systemPrompt, /^# You are camel-builder/);
  assert.match(definition.systemPrompt, /a table without a `PRIMARY KEY`/);
  // The owner's camel-builder, made as their chat first opens, acts for them; opening the bot puts its draft (its own
  // volume, seeded with the saved code) at /bot, beside the agent's own workspace, for camelRun's file tools.
  const agent = camelRun.agent((await call(ana, "POST", "/api/builder/session")).body.agentId)!;
  assert.equal(agent.key, userAgentKey(publicUrl, USERS.ana.id));
  assert.deepEqual([agent.body.subject, agent.body.context, agent.body.definition], [USERS.ana.id, { builder: "user" }, camelRun.definitions.get(definitionKey(publicUrl))!.id]);
  const tools = `${publicUrl}/builder/mcp`;
  const mcp = (request: Request) => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
  const tool = async (name: string, args: Record<string, unknown>, identity = { subject: USERS.ana.id, context: { builder: "user" } as Record<string, unknown>, agent: agent.id }) => {
    const result = await runtime.callTool(mcp, tools, name, args, identity);
    const text = (result.content[0] as { text: string }).text;
    return { error: result.isError === true, value: result.isError ? text : JSON.parse(text) };
  };
  const managerSave = async () => {
    const result = await managerTool(db, camelRun, mcp, tools, { subject: USERS.ana.id, agent: agent.id }, bot.id, "save", {});
    const text = result.content[0].text;
    return { error: result.isError === true, value: result.isError ? text : JSON.parse(text) };
  };
  assert.deepEqual((await tool("open_bot", { bot: "counter-bot" })).value.files, ["bot.ts"]);
  const [draftVolume] = camelRun.volumes.keys();
  // The draft is a camelRun project, made once by its key (`bot-<id>`, with the environment's part off production).
  assert.equal(camelRun.calls.find(entry => entry.method === "POST" && entry.path === "/v1/volumes")!.body.key, draftKey(publicUrl, bot.id));
  assert.deepEqual(agent.mounts, [{ volumeId: draftVolume, path: "/bot", mode: "rw" }, { volumeId: agent.mounts[1].volumeId, path: "/workspace", mode: "rw" }]);
  const volume = camelRun.volumes.get(draftVolume)!;
  assert.deepEqual([...volume.files.keys()], ["/bot.ts"]);
  assert.equal(volume.files.get("/bot.ts")!.content.toString(), (await call(ana, "GET", `/api/bots/${bot.id}/files/bot.ts`)).body.content);
  assert.equal((await call(ana, "POST", "/api/bots", { name: "Bad Name!", description: "x" })).status, 400);
  // The template bundles and typechecks against the bot SDK; it answers messages and its command.
  assert.deepEqual((await call(ana, "POST", `/api/bots/${bot.id}/check`)).body, { ok: true, manifest: { commands: [{ name: "hello", description: "Say hello" }], storage: "server" }, handlers: ["message", "command"], problems: [] });

  // Nobody else sees or touches it: every route answers 404, as for a bot that does not exist.
  assert.deepEqual((await call(bo, "GET", "/api/bots")).body, []);
  for (const [method, path, json] of [
    ["GET", `/api/bots/${bot.id}`], ["PATCH", `/api/bots/${bot.id}`, { paused: true }], ["DELETE", `/api/bots/${bot.id}`],
    ["GET", `/api/bots/${bot.id}/files`], ["GET", `/api/bots/${bot.id}/files/bot.ts`],
    ["POST", `/api/bots/${bot.id}/check`], ["POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "hi" }], ["DELETE", `/api/bots/${bot.id}/preview`],
    ["GET", `/api/bots/${bot.id}/versions`], ["POST", `/api/bots/${bot.id}/release`, {}],
    ["GET", `/api/bots/${bot.id}/versions/1/files`], ["GET", `/api/bots/${bot.id}/versions/1/files/bot.ts`], ["GET", `/api/bots/${bot.id}/versions/1/download`],
    ["POST", `/api/bots/${bot.id}/versions/1/rollback`], ["PATCH", `/api/bots/${bot.id}/versions/1`, { label: "1.0" }],
    ["GET", `/api/bots/${bot.id}/install`], ["POST", `/api/bots/${bot.id}/bindings`, { guildId: OTHER_GUILD, channelId: CHANNEL }],
    ["GET", `/api/bots/${bot.id}/events`], ["GET", `/api/bots/${bot.id}/logs`], ["GET", `/api/bots/${bot.id}/export`],
  ] as Array<[string, string, unknown?]>) {
    const answer = await call(bo, method, path, json);
    assert.equal(answer.status, 404, `${method} ${path}`);
  }

  // Drafts (the builder's to write): a counter, checked. The saved code is a snapshot of the bot's project in camelRun,
  // as a save makes it: here, made directly with each change.
  const savedCode: Record<string, string> = { "bot.ts": TEMPLATE };
  const saveAs = async () => {
    const snapshot = camelRun.snapshot(draftVolume, savedCode);
    await db.query("update app_bots set saved_snapshot = $2, saved_hash = $3 where bot = $1", [bot.id, snapshot, sourceHash(savedCode)]);
  };
  const write = async (path: string, content: string) => { savedCode[path] = content; await saveAs(); };
  const remove = async (path: string) => { delete savedCode[path]; await saveAs(); };
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/files`)).body.map((file: { path: string }) => file.path), ["bot.ts"]);
  const source = `
    import type { Bot, Manifest } from "camel-bots";
    export const manifest = { commands: [{ name: "add", description: "Add one" }] } satisfies Manifest;
    export default {
      async command(event, ctx) {
        const count = ((await ctx.kv.get<number>("count")) ?? 0) + 1;
        await ctx.kv.set("count", count);
        await ctx.reply({ content: "count " + count, components: [{ type: "row", components: [{ type: "button", customId: "again", label: "Again" }] }] });
      },
    } satisfies Bot;`;
  await write("bot.ts", source);
  // The web app only reads the code: the builder writes it.
  assert.equal((await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: source })).status, 405);
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/files/bot.ts`)).status, 405);
  assert.deepEqual((await call(ana, "POST", `/api/bots/${bot.id}/check`)).body, { ok: true, manifest: { commands: [{ name: "add", description: "Add one" }] }, handlers: ["command"], problems: [] });
  // Untyped handlers still bundle; their type errors are reported with file and line.
  await write("bot.ts", source.replace("} satisfies Bot;", "};"));
  const untyped = (await call(ana, "POST", `/api/bots/${bot.id}/check`)).body;
  assert.equal(untyped.ok, false);
  assert.deepEqual([untyped.manifest, untyped.handlers], [{ commands: [{ name: "add", description: "Add one" }] }, ["command"]]);
  assert.deepEqual(untyped.problems[0], { file: "bot.ts", line: 5, message: "Parameter 'event' implicitly has an 'any' type." });
  // Type errors block a release (with the problems), not a preview.
  const refused = await call(ana, "POST", `/api/bots/${bot.id}/release`, {});
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error.code, "draft_invalid");
  assert.deepEqual(refused.body.error.problems, untyped.problems);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body, []);
  // (A message: this bot has no message handler, so the preview database stays as it is.)
  const untypedPreview = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "hi" })).body;
  assert.deepEqual([untypedPreview.outcome.ok, untypedPreview.actions], [true, []]);
  await write("bot.ts", source);
  await write("broken.ts", "export const x = (;");
  await write("bot.ts", `import "./broken";\n${source}`);
  const broken = (await call(ana, "POST", `/api/bots/${bot.id}/check`)).body;
  assert.deepEqual([broken.ok, broken.manifest, broken.handlers], [false, undefined, undefined]);
  assert.equal(broken.problems[0].file, "broken.ts");
  assert.equal(broken.problems[0].line, 1);
  await remove("broken.ts");
  await write("bot.ts", source);

  // Preview: the draft runs against its own database; its Discord actions are recorded.
  const preview = async () => (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "command", command: "add" })).body;
  const first = await preview();
  assert.equal(first.outcome.ok, true, first.outcome.error);
  assert.equal(first.actions[0].type, "reply");
  assert.equal(first.actions[0].message.content, "count 1");
  // As the bot wrote it: its own custom ids (the panel clicks them), the message's id (a click names it).
  assert.equal(first.actions[0].message.components[0].components[0].customId, "again");
  assert.match(first.actions[0].id, /^\d{17,20}$/);
  const clicked = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "interaction", customId: "again", messageId: first.actions[0].id, clientId: "page-1" })).body;
  assert.deepEqual([clicked.clientId, clicked.request.messageId, clicked.actor, clicked.code], ["page-1", first.actions[0].id, "person", "saved"]);
  // The test channel's transcript: each run, in the order written, then only what changed after the rev given.
  const transcript = (await call(ana, "GET", `/api/bots/${bot.id}/preview`)).body;
  assert.deepEqual(transcript.runs.slice(-2).map((run: { seq: number; kind: string; request: { kind: string } }) => [run.seq, run.kind, run.request.kind]), [[first.seq, "run", "command"], [clicked.seq, "run", "interaction"]]);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/preview?after=${transcript.rev}`)).body, { runs: [], rev: transcript.rev });
  // Waiting, a reader gets the next run as soon as it is written; no one else reads a bot's transcript.
  const waited = call(ana, "GET", `/api/bots/${bot.id}/preview?after=${transcript.rev}&wait=1`);
  assert.equal((await call(bo, "GET", `/api/bots/${bot.id}/preview`)).status, 404);
  assert.equal((await preview()).actions[0].message.content, "count 2");
  assert.deepEqual((await waited).body.runs.map((run: { request: { command: string } }) => run.request.command), ["add"]);
  assert.equal(discord.find("POST", /\/webhooks\//).length + discord.find("PATCH", /\/webhooks\//).length, 0);

  // Release: a new version from the draft; the live bot has its own database, which the preview never touched.
  await write("NOTES.md", "v1 notes");
  const released = await call(ana, "POST", `/api/bots/${bot.id}/release`, {});
  assert.deepEqual(released.body, {
    version: 1, label: null, createdAt: released.body.createdAt, released: true, manifest: { commands: ["add"], schedules: [] },
    releasedBy: { id: USERS.ana.id, name: "Ana" }, hasSources: true, rolledBackFrom: null,
  });
  await remove("NOTES.md");
  // Its handlers are kept with it: routing reads the released version's.
  const handlersOf = async (version: number) => (await db.query("select handlers from bot_versions where bot = $1 and version = $2", [bot.id, version])).rows[0].handlers;
  assert.deepEqual(await handlersOf(1), ["command"]);
  const v1Pages = (await db.query("select pages from bot_versions where bot = $1 and version = 1", [bot.id])).rows[0].pages;
  assert.equal(v1Pages[0].id, "index");
  assert.equal(v1Pages[0].root.c[0].t, "Settings");
  // Its sources are kept in camelRun, as a pinned snapshot of the bot's project (notes included), as they were released.
  const v1Snapshot = (await db.query("select snapshot from bot_versions where bot = $1 and version = 1", [bot.id])).rows[0].snapshot;
  assert.deepEqual([volume.snapshots.get(v1Snapshot)?.pinned, volume.snapshots.get(v1Snapshot)?.labels], [true, { release: "v1" }]);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions/1/files`)).body, [
    { path: "NOTES.md", size: 8 }, { path: "bot.ts", size: Buffer.byteLength(source) },
  ]);
  const afterRelease = (await call(ana, "GET", `/api/bots/${bot.id}`)).body;
  assert.deepEqual([afterRelease.status, afterRelease.draftChanged, afterRelease.lastActivityAt], ["live", false, null]);
  // Notes are not part of what a release bundles; code is.
  await write("NOTES.md", "ideas");
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, false);
  await write("bot.ts", `${source}\n// later`);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, true);
  await write("bot.ts", source);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, false);
  await remove("NOTES.md");
  const live = async () => {
    const event: CommandEvent = { kind: "command", bot: bot.id, guild: GUILD, channel: CHANNEL, user: { id: USERS.ana.id, name: "Ana" }, at: Date.now(), name: "add", options: {}, interaction: { id: snowflake(), token: `t-${snowflake()}` } };
    const result = await node!.dispatcher.dispatch(event);
    assert.ok(result.ran && result.outcome.ok, JSON.stringify(result));
    return discord.find("PATCH", `/webhooks/${APP}/${event.interaction.token}/messages/@original`)[0].body.content;
  };
  assert.equal(await live(), "count 1");
  assert.equal((await preview()).actions[0].message.content, "count 3");
  assert.equal(await live(), "count 2");
  // A reset starts the preview database afresh, and leaves the live one alone; the old generation's storage is deleted.
  const stores = async () => (await db.query("select bot from bot_owners where bot like $1 order by bot", [`${bot.id}%`])).rows.map(row => row.bot);
  assert.deepEqual(await stores(), [bot.id, `${bot.id}--preview-1`]);
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/preview`)).status, 204);
  assert.deepEqual(await stores(), [bot.id]);
  assert.equal((await db.query("select count(*)::int as n from bot_log where bot = $1", [`${bot.id}--preview-1`])).rows[0].n, 0);
  assert.equal((await preview()).actions[0].message.content, "count 1");
  assert.equal(await live(), "count 3");
  // A bot that makes threads and reads history: publishing shows what it asks of Discord; a preview makes nothing in
  // Discord (it says what it did), and reads the test channel's messages.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { channels: true, history: true } satisfies Manifest;
    export default {
      async message(event, ctx) {
        const thread = await ctx.discord.createThread(event.channel, { name: "ticket", members: [event.user.id] });
        const said = await ctx.discord.fetchMessages(event.channel, { limit: 5 });
        await ctx.discord.send(thread.id, said.map(m => m.author.name + ": " + m.content).join(" | "));
      },
    } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities, [{ name: "channels", added: true }, { name: "history", added: true }]);
  const ticket = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "I need help" })).body;
  assert.equal(ticket.outcome.ok, true, ticket.outcome.error);
  assert.deepEqual([ticket.actions[0].type, ticket.actions[0].note], ["discord", "Made a private thread “ticket” in #try for Ana (a preview changes nothing in Discord)"]);
  assert.deepEqual([ticket.actions[1].type, ticket.actions[1].channel], ["send", ticket.actions[0].id]);
  // The bot's replies and the person's messages, oldest first, the message being handled last.
  assert.equal(ticket.actions[1].message.content, "counter-bot: count 1 | counter-bot: count 2 | counter-bot: count 3 | counter-bot: count 1 | Ana: I need help");
  // A moderation and roles bot: publishing shows both; a preview bans and gives roles in no server, and says so.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { moderation: true, roles: true } satisfies Manifest;
    export default {
      async message(event, ctx) {
        const roles = await ctx.discord.listRoles(event.guild!);
        await ctx.discord.addRole(event.guild!, event.user.id, roles[0].id, { reason: "verified" });
        await ctx.discord.timeout(event.guild!, event.user.id, 600, { reason: "spam" });
      },
    } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities, [{ name: "moderation", added: true }, { name: "roles", added: true }]);
  const moderated = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "spam spam" })).body;
  assert.equal(moderated.outcome.ok, true, moderated.outcome.error);
  assert.deepEqual(moderated.actions.map((action: { note: string }) => action.note.replace(/until \S+/, "until …")), [
    "Gave role Moderator to Ana (reason: verified) (a preview changes nothing in Discord)",
    "Timed out Ana until … (reason: spam) (a preview changes nothing in Discord)",
  ]);
  // A verification bot on reactions, with a welcome on join: publishing shows both; previews run them.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { reactions: true, members: true, roles: true } satisfies Manifest;
    export default {
      async reaction(event, ctx) {
        if (event.action === "add" && event.emoji === "✅") await ctx.discord.addRole(event.guild!, event.user.id, "100000000000000012", { reason: "verified" });
      },
      async member(event, ctx) { await ctx.discord.send("100000000000000001", \`\${event.action} \${event.user.name}\${event.user.serverTag ? \` [\${event.user.serverTag.text}]\` : ""}\`); },
    } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities.map((c: { name: string }) => c.name), ["roles", "reactions", "members"]);
  const reacted = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "reaction", emoji: "✅", messageId: "900000000000000123", as: "alex" })).body;
  assert.equal(reacted.outcome.ok, true, reacted.outcome.error);
  assert.deepEqual([reacted.request.kind, reacted.request.emoji, reacted.request.action, reacted.actions[0].note], ["reaction", "✅", "add", "Gave role Member to Alex (reason: verified) (a preview changes nothing in Discord)"]);
  const joined = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "member", action: "leave", as: "sam" })).body;
  assert.equal(joined.outcome.ok, true, joined.outcome.error);
  // Sam shows a server tag (PREVIEW_SERVER_TAG), as a member may.
  assert.equal(joined.actions[0].message.content, "leave Sam [TEST]");
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "reaction", emoji: "not an emoji" })).status, 400);
  // Roles it didn't make and pings past users: publishing shows those too.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { manageRoles: true, mentionEveryone: true, mentionRoles: true, moveMembers: true } satisfies Manifest;
    export default { async message(event, ctx) { await ctx.discord.deleteRole(event.message.content); } } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities,
    [{ name: "manageRoles", added: true }, { name: "mentionEveryone", added: true }, { name: "mentionRoles", added: true }, { name: "moveMembers", added: true }]);
  // Playing audio in its calls: publishing shows it (#441).
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { listen: true, speak: true, playAudio: true } satisfies Manifest;
    export default { async command(event, ctx) { await ctx.voice.play("https://example.com/theme.mp3"); } } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities,
    [{ name: "listen", added: true }, { name: "speak", added: true }, { name: "playAudio", added: true }]);
  // A /nuke on any channel: publishing shows what it asks; previews describe it.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { manageChannels: true } satisfies Manifest;
    export default {
      async message(event, ctx) {
        const copy = await ctx.discord.cloneChannel(event.channel, { reason: "nuke" });
        await ctx.discord.deleteChannel(event.channel, { reason: "nuke" });
        await ctx.discord.lockChannel(copy.id);
      },
    } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities, [{ name: "manageChannels", added: true }]);
  const nuked = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "nuke" })).body;
  assert.equal(nuked.outcome.ok, true, nuked.outcome.error);
  assert.deepEqual(nuked.actions.map((action: { note: string }) => action.note.replace(" (a preview changes nothing in Discord)", "")), [
    "Copied #try as #try, with its settings and permissions (not its messages) (reason: nuke)", "Deleted #try (reason: nuke)", "Locked #try for @everyone",
  ]);
  // A mod log on edits and deletes, which deletes, DMs and renames: publishing shows what it asks; previews run it.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { edits: true, messages: true, moderation: true } satisfies Manifest;
    export default {
      async messageEdited(event, ctx) {
        await ctx.discord.deleteMessage(event.message.id, event.channel, { reason: "edited" });
        await ctx.discord.dm(event.user.id, "edited: " + event.message.content);
        await ctx.discord.setNickname(event.guild!, event.user.id, "editor");
      },
      async messageDeleted(event, ctx) { await ctx.discord.send(event.channel, "gone: " + event.messages.join(",")); },
    } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities.map((c: { name: string }) => c.name), ["moderation", "messages", "edits"]);
  const changed = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "messageEdited", content: "now spam", messageId: "900000000000000124", as: "alex" })).body;
  assert.equal(changed.outcome.ok, true, changed.outcome.error);
  assert.deepEqual([changed.request.kind, changed.request.content, changed.request.messageId], ["messageEdited", "now spam", "900000000000000124"]);
  assert.deepEqual(changed.actions.map((action: { type: string; messageId?: string; note?: string }) => action.note ?? `${action.type} ${action.messageId}`), [
    "delete 900000000000000124",
    "Sent Alex a DM: “edited: now spam” (a preview changes nothing in Discord)",
    "Renamed Alex “editor” (a preview changes nothing in Discord)",
  ]);
  const deleted = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "messageDeleted", messageId: "900000000000000125" })).body;
  assert.equal(deleted.outcome.ok, true, deleted.outcome.error);
  assert.equal(deleted.actions[0].message.content, "gone: 900000000000000125");
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "messageEdited", messageId: "900000000000000124" })).status, 400);
  // Bots hearing bots (#270): Pip, another camel bot, reaches only a bot with hearBots, within camel's loop limits.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export default { async message(event, ctx) { await ctx.reply("hi " + event.user.name); } } satisfies Bot;`);
  const unheard = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "hello", as: "pip" })).body;
  assert.deepEqual([unheard.outcome.ok, unheard.outcome.reason, unheard.actions], [false, "not_delivered", []]);
  assert.match(unheard.outcome.error, /hearBots/);
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { hearBots: "camel" } satisfies Manifest;
    export default {
      async message(event, ctx) { if (event.message.fromBot) await ctx.reply(["hi", event.user.name, event.message.fromBot.camelBot, event.message.fromBot.depth].join(" ")); },
    } satisfies Bot;`);
  const fromPip = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "hello", as: "pip", depth: 2 })).body;
  assert.equal(fromPip.outcome.ok, true, fromPip.outcome.error);
  assert.deepEqual([fromPip.actions[0].message.content, fromPip.request.as, fromPip.request.depth], ["hi Pip pip 2", "Pip", 2]);
  const deep = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "hello", as: "pip", depth: 3 })).body;
  assert.deepEqual([deep.outcome.reason, deep.actions], ["not_delivered", []]);
  assert.match(deep.outcome.error, /3 messages down a chain/);
  // The breaker: 6 of one bot's messages a minute, then a pause.
  for (let i = 0; i < 5; i++) assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: `again ${i}`, as: "pip" })).body.outcome.ok, true);
  const tripped = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "and again", as: "pip" })).body;
  assert.equal(tripped.outcome.reason, "not_delivered");
  assert.match(tripped.outcome.error, /more than 6 of Pip's messages reached it in a minute/);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "command", command: "x", as: "pip" })).status, 400);
  // Two groups' commands of one name: a preview names one with its group first, and the event carries the group.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { commands: [{ name: "setup", group: "mod", description: "Mod" }, { name: "setup", group: "verify", description: "Verify" },
      { name: "feedback", group: "mod", description: "Tell us", modal: { title: "Feedback", fields: [{ id: "text", label: "What" }] } }] } satisfies Manifest;
    export default { async command(event, ctx) { await ctx.reply(event.group + " " + event.name); } } satisfies Bot;`);
  const unsure = await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "command", command: "setup" });
  assert.equal(unsure.status, 400);
  assert.match(JSON.stringify(unsure.body), /\/setup is in more than one group \(\/mod setup, \/verify setup\): name it with its group, as \\"mod setup\\"/);
  const grouped = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "command", command: "verify setup" })).body;
  assert.equal(grouped.outcome.ok, true, grouped.outcome.error);
  assert.equal(grouped.actions[0].message.content, "verify setup");
  // A grouped command's form is submitted by its group and name too.
  const form = await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "command", command: "mod feedback" });
  assert.equal(form.status, 400);
  assert.match(JSON.stringify(form.body), /opens a form: submit it \(kind interaction, customId \\"mod feedback\\", fields\)/);
  // A bot that takes only messages addressed to it: live, no other reaches it, and its preview says so.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { messageEvents: "addressed" } satisfies Manifest;
    export default { async message(event, ctx) { await ctx.reply("you called?"); } } satisfies Bot;`);
  const chatter = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "nice weather" })).body;
  assert.deepEqual([chatter.outcome.ok, chatter.outcome.reason, chatter.actions], [false, "not_delivered", []]);
  assert.match(chatter.outcome.error, /messageEvents "addressed", and the message doesn't address it/);
  const called = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: `${bot.name}, hi` })).body;
  assert.equal(called.outcome.ok, true, called.outcome.error);
  assert.equal(called.actions[0].message.content, "you called?");
  // Voice time, boost thanks and an anti-nuke: publishing shows what they ask; previews run each kind.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { voice: true, boosts: true, audit: true } satisfies Manifest;
    export default {
      async voice(event, ctx) { await ctx.discord.send("${PREVIEW_CHANNEL}", event.action + " " + event.user.name + " " + event.from + " " + event.channel); },
      async boost(event, ctx) { await ctx.reply("thanks " + event.user.name + " x" + event.boost.count); },
      async audit(event, ctx) { await ctx.discord.send("${PREVIEW_CHANNEL}", event.entry.action + " by " + event.entry.user + " on " + event.entry.target); },
    } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities.map((c: { name: string }) => c.name), ["voice", "boosts", "audit"]);
  const voiced = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "voice", action: "move", as: "sam" })).body;
  assert.equal(voiced.outcome.ok, true, voiced.outcome.error);
  assert.equal(voiced.actions[0].message.content, `move Sam ${PREVIEW_VOICE.lounge} ${PREVIEW_VOICE.games}`);
  const boosted = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "boost" })).body;
  assert.deepEqual([boosted.outcome.ok, boosted.actions[0].type], [true, "reply"]);
  assert.match(boosted.actions[0].message.content, /^thanks .+ x1$/);
  const nuke = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "audit", auditAction: "channelDelete", as: "alex" })).body;
  assert.equal(nuke.actions[0].message.content, `channelDelete by ${PREVIEW_PEOPLE.alex.id} on ${PREVIEW_CHANNELS.general}`);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "audit", auditAction: "nuke" })).status, 400);
  // A vanity role bot: publishing shows it reads presences; a preview's presence change is typed, and getPresence reads it.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { presence: true } satisfies Manifest;
    export default {
      async presence(event, ctx) {
        const now = await ctx.discord.getPresence(event.user.id);
        await ctx.discord.send("${PREVIEW_CHANNEL}", event.before.status + " " + event.before.customStatus + " -> " + now.status + " " + now.customStatus);
      },
    } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities.map((c: { name: string }) => c.name), ["presence"]);
  const vanity = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "presence", content: "discord.gg/camel", as: "sam" })).body;
  assert.equal(vanity.outcome.ok, true, vanity.outcome.error);
  assert.deepEqual([vanity.request.kind, vanity.request.content, vanity.request.as], ["presence", "discord.gg/camel", "Sam"]);
  assert.equal(vanity.actions[0].message.content, "online null -> online discord.gg/camel");
  const gone = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "presence", action: "leave" })).body;
  assert.equal(gone.actions[0].message.content, "online null -> offline null");
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "presence", action: "move" })).status, 400);
  // A go-live alert bot: a preview's twitch event is made up (no Twitch needed), its manifest's first channel by default.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { twitch: { channels: ["shroud", "pokimane"] } } satisfies Manifest;
    export default {
      async twitch(event, ctx) {
        await ctx.discord.send("${PREVIEW_CHANNEL}", event.action + " " + event.streamer.login + " " + event.stream?.title + " " + event.streamer.url);
        await ctx.reply("no");
      },
    } satisfies Bot;`);
  const wentLive = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "twitch" })).body;
  assert.deepEqual([wentLive.request.kind, wentLive.request.action], ["twitch", "online"]);
  assert.equal(wentLive.actions[0].message.content, "online shroud Testing my camel bot https://www.twitch.tv/shroud");
  // It has nothing to reply to: the bot's ctx.reply fails saying where to post.
  assert.equal(wentLive.outcome.ok, false);
  assert.match(wentLive.outcome.error, /a twitch event has nothing to reply to/);
  const named = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "twitch", content: "https://twitch.tv/Pokimane" })).body;
  assert.equal(named.request.content, "pokimane");
  assert.equal(named.actions[0].message.content, "online pokimane Testing my camel bot https://www.twitch.tv/pokimane");
  // Offline isn't among its events; a login that isn't one; a bot without `twitch`.
  assert.match((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "twitch", action: "offline" })).body.error.message, /hears its Twitch channels go online, not offline/);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "twitch", content: "not a login" })).status, 400);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "twitch", action: "leave" })).status, 400);
  // A bot listening in voice: publishing shows it listens; a preview's speech is typed (no voice in a test channel).
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { listen: true } satisfies Manifest;
    export default {
      async speech(event, ctx) { await ctx.reply(event.user.name + " said " + event.text + " in " + event.channel + " (" + event.seconds + " s)"); },
    } satisfies Bot;`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities.map((c: { name: string }) => c.name), ["listen"]);
  const heard = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "speech", content: "add milk to the list", as: "sam" })).body;
  assert.equal(heard.outcome.ok, true, heard.outcome.error);
  assert.deepEqual([heard.request.kind, heard.request.content, heard.request.as], ["speech", "add milk to the list", "Sam"]);
  assert.deepEqual([heard.actions[0].type, heard.actions[0].message.content], ["reply", `Sam said add milk to the list in ${PREVIEW_VOICE.lounge} (2 s)`]);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "speech" })).status, 400);
  // A live voice test of a voice character: a camelRun browser call with a realtime brain as live (its persona, its
  // style, its wake words), paid from the owner's camel-builder day; what it heard runs the saved code's speech handler
  // as a transcript, and nothing is said through text to speech. Ended, it hears nothing more.
  await write("bot.ts", `import type { Bot, Manifest } from "camel-bots";
    export const manifest = { listen: true, speak: true, wakeWords: ["mochi"], voiceCharacter: { provider: "elevenlabs", id: "cat-library-id", name: "Cat", publicOwnerId: "manifest-owner" } } satisfies Manifest;
    export default {
      async speech(event, ctx) { await ctx.reply("You said: " + event.text); },
    } satisfies Bot;`);
  const liveTest = (await call(ana, "POST", `/api/bots/${bot.id}/preview/voice`, { voice: "coral", style: "Warm.", pauseMs: 1200 })).body;
  assert.match(liveTest.url, /^wss:\/\/camelrun\.test\/v1\/voice\/sessions\/vs_[0-9a-f]+\/socket\?token=vt_vs_/);
  assert.equal(liveTest.speaks, true);
  const made = camelRun.voiceSessions.get(liveTest.session)!;
  // A bot without agents: its call asks one that answers for it (web search, its tools), as a preview agent.
  assert.deepEqual([made.body.provider, made.body.bucket, made.body.brain, made.body.voice, made.body.silenceMs], ["browser", "builder", "realtime", "coral", 1200]);
  assert.deepEqual([made.body.realtime.provider, made.body.realtime.voice], ["openai", "coral"], "string join option overrides the manifest character");
  assert.equal(made.body.realtime.publicOwnerId, undefined, "string override clears library ownership");
  assert.equal(made.body.deliver.webhooks, false);
  assert.match(made.body.deliver.agent, /^client_/);
  assert.match(made.body.realtime.instructions, /^You are the voice of counter bot, a Discord bot: .*\n- search the web.*\n\nHow you speak: Warm\.$/s);
  assert.deepEqual(made.body.addressing, { names: ["counter-bot", "mochi"] });
  assert.match(made.body.prompt, /mochi/);
  const heardLive = (await call(ana, "POST", `/api/bots/${bot.id}/preview/voice/${liveTest.session}/heard`, { text: "Mochi, what's for dinner?" })).body;
  assert.equal(heardLive.outcome.ok, true, heardLive.outcome.error);
  assert.equal(heardLive.actions[0].message.content, "You said: Mochi, what's for dinner?");
  assert.deepEqual(made.said, [], "nothing said but by the model");
  assert.deepEqual((await call(ana, "DELETE", `/api/bots/${bot.id}/preview/voice/${liveTest.session}`)).body, { ended: true });
  assert.equal(made.ended, true);
  for (const voice of [undefined, { provider: "grok", id: "ara" }, { provider: "elevenlabs", id: "cat-library-id", publicOwnerId: "override-owner" }]) {
    const next = await call(ana, "POST", `/api/bots/${bot.id}/preview/voice`, voice ? { voice } : {});
    assert.equal(next.status, 200, JSON.stringify(next.body));
    const session = camelRun.voiceSessions.get(next.body.session)!;
    assert.deepEqual([session.body.realtime.provider, session.body.realtime.voice], voice ? [voice.provider, voice.id] : ["elevenlabs", "cat-library-id"]);
    assert.equal(session.body.realtime.publicOwnerId, voice ? ("publicOwnerId" in voice ? voice.publicOwnerId : undefined) : "manifest-owner");
    assert.equal(session.body.voice, undefined, "native IDs are only sent in realtime.voice");
    await call(ana, "DELETE", `/api/bots/${bot.id}/preview/voice/${next.body.session}`);
  }
  // A voice of the list, or an OpenAI name typed or as an object, is the OpenAI realtime voice it is (Laura's marin; the
  // realtime model refuses nova and fable, as the fake does).
  for (const [voice, sent] of [["laura", "marin"], [{ id: "nova" }, "marin"], [{ provider: "openai", id: "fable" }, "ballad"]] as const) {
    const next = await call(ana, "POST", `/api/bots/${bot.id}/preview/voice`, { voice });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    const session = camelRun.voiceSessions.get(next.body.session)!;
    assert.deepEqual([session.body.realtime.provider, session.body.realtime.voice], ["openai", sent], JSON.stringify(voice));
    await call(ana, "DELETE", `/api/bots/${bot.id}/preview/voice/${next.body.session}`);
  }
  const badVoice = await call(ana, "POST", `/api/bots/${bot.id}/preview/voice`, { voice: { provider: "bad", id: "cat" } });
  assert.equal(badVoice.status, 400);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview/voice/${liveTest.session}/heard`, { text: "mochi?" })).status, 404);
  // The simulated call is gone with the text-to-speech path.
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview/call`, { lines: [{ says: "hi" }] })).status, 404);
  await write("bot.ts", source);
  // camelRun down: the source can't be read (a 503 that says so), and the live bot runs as ever, from its bundle.
  camelRun.down("GET", /\/v1\/volumes\/vol_\w+\/files$/);
  const unavailable = await call(ana, "GET", `/api/bots/${bot.id}/versions/1/files`);
  assert.deepEqual([unavailable.status, unavailable.body.error.code], [503, "source_unavailable"]);
  assert.equal(await live(), "count 4");
  camelRun.heal();
  const exported = (await call(ana, "GET", `/api/bots/${bot.id}/export`)).body as Uint8Array;
  assert.equal(Buffer.from(exported.subarray(0, 15)).toString(), "SQLite format 3");

  // A second version, then a rollback to the first.
  await write("bot.ts", source.replace(`"add", description: "Add one"`, `"add", description: "Add one" }, { name: "show", description: "Show"`));
  // The draft's hash agrees with Postgres's however its text is spelled (bytes, not UTF-16 units).
  await write("lib/unicode.ts", "export const party = \"🎉 é ü 中\";");
  // A label it doesn't take, or one another version has, releases nothing (#499).
  await call(ana, "PATCH", `/api/bots/${bot.id}/versions/1`, { label: "1.0-Beta" });
  for (const [label, status] of [["12", 400], ["1.0 final", 400], ["1.0-beta", 409]] as const) {
    const refused = await call(ana, "POST", `/api/bots/${bot.id}/release`, { label });
    assert.equal(refused.status, status, `${label}: ${JSON.stringify(refused.body)}`);
  }
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.nextVersion, 2);
  const labelled = (await call(ana, "POST", `/api/bots/${bot.id}/release`, { label: "1.1" })).body;
  assert.deepEqual([labelled.version, labelled.label], [2, "1.1"]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, false);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.liveLabel, "1.1");
  // Labels change and come off later; the number stays the version.
  assert.equal((await call(ana, "PATCH", `/api/bots/${bot.id}/versions/2`, { label: "1.0-BETA" })).body.error.code, "label_taken");
  assert.equal((await call(ana, "PATCH", `/api/bots/${bot.id}/versions/1`, { label: null })).body.label, null);
  assert.equal((await call(ana, "PATCH", `/api/bots/${bot.id}/versions/1`, { label: "1.0-beta" })).body.label, "1.0-beta");
  assert.equal((await call(ana, "PATCH", `/api/bots/${bot.id}/versions/9`, { label: "9.0" })).status, 404);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body.map((entry: { version: number; label: string | null }) => [entry.version, entry.label]), [[2, "1.1"], [1, "1.0-beta"]]);
  await remove("lib/unicode.ts");
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body.map((entry: { version: number; released: boolean; manifest: unknown }) => [entry.version, entry.released, entry.manifest]),
    [[2, true, { commands: ["add", "show"], schedules: [] }], [1, false, { commands: ["add"], schedules: [] }]]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/2/files/lib/unicode.ts`)).body.content, "export const party = \"🎉 é ü 中\";");
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/2/files/nope.ts`)).status, 404);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/2/files/..%2Fx.ts`)).status, 400);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/9/files`)).body.error.code, "not_found");
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/x/files`)).status, 404);

  // The download: a zip of the version's files in a folder, and a manifest.
  const download = await fetch(`${base}/api/bots/${bot.id}/versions/2/download`, { headers: { cookie: ana } });
  assert.equal(download.headers.get("content-type"), "application/zip");
  assert.equal(download.headers.get("content-disposition"), `attachment; filename="counter-bot-v2.zip"`);
  const archive = unzip(Buffer.from(await download.arrayBuffer()));
  assert.deepEqual(Object.keys(archive), ["counter-bot-v2/bot.ts", "counter-bot-v2/lib/unicode.ts", "counter-bot-v2/camel-bots-version.json"]);
  assert.equal(archive["counter-bot-v2/lib/unicode.ts"], "export const party = \"🎉 é ü 中\";");
  assert.equal(archive["counter-bot-v2/bot.ts"], (await call(ana, "GET", `/api/bots/${bot.id}/versions/2/files/bot.ts`)).body.content);
  const described = JSON.parse(archive["counter-bot-v2/camel-bots-version.json"]);
  assert.deepEqual({ ...described, createdAt: undefined, sourceHash: undefined }, {
    bot: bot.id, name: "counter-bot", version: 2, createdAt: undefined, releasedBy: "Ana", rolledBackFrom: null, entry: "bot.ts",
    commands: ["add", "show"], schedules: [], sourceHash: undefined, files: ["bot.ts", "lib/unicode.ts"],
  });
  assert.match(described.sourceHash, /^[0-9a-f]{64}$/);

  // A rollback releases a new version made from the old one (history only grows), and the saved code and the builder's
  // draft become its files.
  await write("bot.ts", `${source}\n// unreleased work`);
  volume.files.set("/scratch.ts", { content: Buffer.from("unsaved"), version: ++volume.seq });
  // As if v1 were made before handlers were kept: the rollback's check of its script finds them again.
  await db.query("update bot_versions set handlers = null where bot = $1 and version = 1", [bot.id]);
  const rolledBack = await call(ana, "POST", `/api/bots/${bot.id}/versions/1/rollback`);
  assert.equal(rolledBack.status, 200, JSON.stringify(rolledBack.body));
  assert.deepEqual(await handlersOf(3), ["command"]);
  assert.deepEqual({ ...rolledBack.body, createdAt: undefined }, {
    version: 3, label: null, createdAt: undefined, released: true, manifest: { commands: ["add"], schedules: [] },
    releasedBy: { id: USERS.ana.id, name: "Ana" }, hasSources: true, rolledBackFrom: 1,
  });
  assert.deepEqual((await db.query("select pages from bot_versions where bot = $1 and version = 3", [bot.id])).rows[0].pages, v1Pages);
  const afterRollback = (await call(ana, "GET", `/api/bots/${bot.id}`)).body;
  assert.deepEqual([afterRollback.releasedVersion, afterRollback.draftChanged], [3, false]);
  const filesOf = async (path: string) => Object.fromEntries(await Promise.all((await call(ana, "GET", path)).body.map(async (file: { path: string }) =>
    [file.path, (await call(ana, "GET", `${path}/${file.path}`)).body.content])));
  const v1 = await filesOf(`/api/bots/${bot.id}/versions/1/files`);
  assert.deepEqual(await filesOf(`/api/bots/${bot.id}/versions/3/files`), v1);
  assert.deepEqual(await filesOf(`/api/bots/${bot.id}/files`), v1);
  assert.deepEqual(Object.fromEntries([...volume.files].map(([path, file]) => [path.slice(1), file.content.toString()])), v1);
  assert.equal((await db.query("select saved_seq from app_bots where bot = $1", [bot.id])).rows[0].saved_seq, String(volume.seq));
  const v1Script = (await db.query("select version, script, source_map from bot_versions where bot = $1 and version in (1, 3) order by version", [bot.id])).rows;
  assert.equal(v1Script[1].script, v1Script[0].script);
  // A publish keeps its script's map, and a rollback copies it with the script.
  assert.ok(BundleMap.parse(v1Script[0].source_map), "the release kept its map");
  assert.equal(v1Script[1].source_map, v1Script[0].source_map);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body.map((entry: { version: number; released: boolean }) => [entry.version, entry.released]), [[3, true], [2, false], [1, false]]);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/versions/9/rollback`)).status, 404);
  // The old re-pointing rollback is gone.
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/rollback`, { version: 1 })).status, 404);
  // A version released before sources were kept: listed as such, and not readable or rolled back to.
  const legacy = await node.versions.create(bot.id, v1Script[0].script, { commands: [{ name: "add", description: "Add one" }] });
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body[0].hasSources, false);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/${legacy.version}/files`)).body.error.code, "source_not_recorded");
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/${legacy.version}/download`)).body.error.code, "source_not_recorded");
  const refusedRollback = await call(ana, "POST", `/api/bots/${bot.id}/versions/${legacy.version}/rollback`);
  assert.deepEqual([refusedRollback.status, refusedRollback.body.error.code], [409, "source_not_recorded"]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.releasedVersion, 3);
  await db.query("delete from bot_versions where bot = $1 and version = $2", [bot.id, legacy.version]);
  // A version whose script no longer loads on the runtime as it is now: refused, nothing released. Its code goes into
  // the builder's draft instead, for camel-builder to fix (the draft as it was kept as a snapshot); the saved code stays.
  const stale = await node.versions.create(bot.id, "throw new Error('needs an older host')", { commands: [{ name: "add", description: "Add one" }] }, { snapshot: camelRun.snapshot(draftVolume, v1, "release:stale") });
  volume.files.set("/wip.ts", { content: Buffer.from("work in progress"), version: ++volume.seq });
  const savedBefore = await filesOf(`/api/bots/${bot.id}/files`);
  const refusedStale = await call(ana, "POST", `/api/bots/${bot.id}/versions/${stale.version}/rollback`);
  assert.deepEqual([refusedStale.status, refusedStale.body.error.code], [409, "version_incompatible"]);
  assert.match(refusedStale.body.error.message, /needs an older host.*Its code is now in camel-builder's draft .*ask camel-builder to fix it/);
  assert.deepEqual(Object.fromEntries([...volume.files].map(([path, file]) => [path.slice(1), file.content.toString()])), v1);
  const [kept] = [...volume.snapshots.values()].filter(snapshot => snapshot.name.startsWith("before-restore:"));
  assert.match(kept.name, new RegExp(`^before-restore:v${stale.version}:`));
  assert.equal(kept.files.get("/wip.ts")?.content.toString(), "work in progress");
  assert.deepEqual(await filesOf(`/api/bots/${bot.id}/files`), savedBefore);
  assert.deepEqual((await db.query("select max(version)::int as v from bot_versions where bot = $1", [bot.id])).rows[0].v, stale.version);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.releasedVersion, 3);
  await db.query("delete from bot_versions where bot = $1 and version = $2", [bot.id, stale.version]);

  // Events and logs.
  const events = (await call(ana, "GET", `/api/bots/${bot.id}/events`)).body;
  assert.equal(events.items.length, 4);
  assert.deepEqual(events.items.map((event: { kind: string; ok: boolean }) => [event.kind, event.ok]), [["command", true], ["command", true], ["command", true], ["command", true]]);
  // What each was for, who did it, and where (the channel is not one the bot is in yet, so it has no name here).
  assert.deepEqual([events.items[0].name, events.items[0].user, events.items[0].channelName], ["add", { id: USERS.ana.id, name: "Ana" }, null]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.lastActivityAt, events.items[0].at);
  assert.equal(events.nextCursor, null);

  // Live: new events and logs stream as they are recorded.
  const stream = await fetch(`${base}/api/bots/${bot.id}/live`, { headers: { cookie: ana } });
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  const reader = stream.body!.getReader();
  let received = "";
  const until = async (pattern: RegExp) => {
    while (!pattern.test(received)) received += new TextDecoder().decode((await reader.read()).value);
  };
  await until(/: live/);
  await live();
  await until(/event: event\ndata: \{[^\n]*"kind":"command"/);
  await reader.cancel();
  assert.equal((await fetch(`${base}/api/bots/${bot.id}/live`, { headers: { cookie: bo } })).status, 404);

  // The bots' old per-bot chat routes are gone.
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/builder`, { action: "token" })).status, 404);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/builder/session`)).status, 404);

  // Bindings: a channel of a guild the user manages; channels come from the app's view of the guild.
  assert.deepEqual((await call(ana, "GET", `/api/guilds/${GUILD}/channels`)).body, [
    { id: CHANNEL, name: "general", category: null },
    { id: "200000000000000011", name: "commands", category: "Bots" },
  ]);
  assert.equal((await call(bo, "GET", `/api/guilds/${GUILD}/channels`)).status, 403);
  // A short limit on the user's guild list is waited out.
  guildsLimited = 1;
  assert.equal((await call(ana, "GET", `/api/guilds/${GUILD}/channels`)).body.length, 2);
  // Why Discord didn't list them, each its own way; when the app was kicked, the server shows Install again.
  const failed = async (fail: NonNullable<typeof channelsFail>) => {
    channelsFail = fail;
    const answer = await call(ana, "GET", `/api/guilds/${GUILD}/channels`);
    return [answer.status, answer.body.error.code];
  };
  assert.deepEqual(await failed("denied"), [502, "discord_error"]);
  const installed = async () => (await call(ana, "GET", "/api/guilds")).body.find((guild: { id: string }) => guild.id === GUILD).botInstalled;
  assert.equal(await installed(), true);
  assert.deepEqual(await failed("kicked"), [409, "app_not_installed"]);
  assert.equal(await installed(), false);
  await pool().query("update discord_guilds set installed = true where guild = $1", [GUILD]);
  const bound = await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: CHANNEL });
  assert.equal(bound.status, 201, JSON.stringify(bound.body));
  assert.deepEqual(bound.body.bindings, [{ guildId: GUILD, guildName: "Test server", channelId: CHANNEL, channelName: "general", camelInstalled: true }]);
  // Now the channel has a name, events there show it.
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/events`)).body.items[0].channelName, "general");
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: "200000000000000009" })).status, 400);
  assert.ok(discord.find("POST", `/applications/${APP}/guilds/${GUILD}/commands`).some(request => request.body.name === "counter-bot"));
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/bindings/${GUILD}/${CHANNEL}`)).status, 204);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}`)).body.bindings, []);
  // All channels: one binding for the server, without a channel, in place of its channels there.
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: CHANNEL })).status, 201);
  const everywhere = await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, allChannels: true });
  assert.equal(everywhere.status, 201, JSON.stringify(everywhere.body));
  const all = [{ guildId: GUILD, guildName: "Test server", channelId: null, channelName: null, allChannels: true, camelInstalled: true }];
  assert.deepEqual(everywhere.body.bindings, all);
  // Its server's channels have names for its Activity.
  assert.equal((await pool().query("select name from bot_channels where channel = '200000000000000011'")).rows[0]?.name, "commands");
  // A channel added now changes nothing; one channel can't be left alone; "all" takes it out of the server.
  assert.deepEqual((await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: CHANNEL })).body.bindings, all);
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/bindings/${GUILD}/${CHANNEL}`)).status, 409);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, allChannels: false })).status, 400);
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/bindings/${GUILD}/all`)).status, 204);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}`)).body.bindings, []);
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/bindings/${GUILD}/all`)).status, 404);

  // Install: a link with a signed state, and its callback back to the bot's page.
  const link = new URL((await call(ana, "GET", `/api/bots/${bot.id}/install?guildId=${GUILD}`)).body.url);
  assert.equal(link.searchParams.get("client_id"), APP);
  assert.equal(link.searchParams.get("redirect_uri"), `${publicUrl}/auth/install/callback`);
  const state = link.searchParams.get("state")!;
  const back = await fetch(`${base}/auth/install/callback?code=install-1&state=${encodeURIComponent(state)}&guild_id=${GUILD}`, { headers: { cookie: ana }, redirect: "manual" });
  assert.equal(back.headers.get("location"), `/bots/${bot.id}?installed=1&guildId=${GUILD}`);
  const stolen = await fetch(`${base}/auth/install/callback?code=install-1&state=${encodeURIComponent(state)}&guild_id=${GUILD}`, { headers: { cookie: bo }, redirect: "manual" });
  // Someone else's browser, and Discord says another account authorized: a page saying so, nothing added.
  assert.equal(stolen.status, 400);
  assert.match(await stolen.text(), /someone else&#39;s bot/);

  // The builder: a browser token for the owner's own agent, and the tools, answered only for the owner's own agent,
  // about their own bots.
  const session = (await call(ana, "POST", "/api/builder/session")).body;
  assert.deepEqual({ ...session, expiresAt: undefined }, { agentId: agent.id, token: `browser-${agent.id}`, expiresAt: undefined, endpoint: "/api/builder/chat" });
  // Opened again with nothing changed, camelRun is asked only for the token; an agent with no setup recorded (or a
  // different one) is set up again, its open bot's draft still at /bot.
  const camelRunCalls = async (work: () => Promise<unknown>) => {
    const before = camelRun.calls.length;
    await work();
    return camelRun.calls.slice(before).map(entry => `${entry.method} ${entry.path.split("?")[0]}`);
  };
  const reopen = () => call(ana, "POST", "/api/builder/session");
  assert.deepEqual(await camelRunCalls(reopen), [`POST /v1/agents/${agent.id}/browser-tokens`]);
  await pool().query("update builder_agents set setup = 'old' where owner = $1", [USERS.ana.id]);
  assert.deepEqual(await camelRunCalls(reopen), ["POST /v1/agents", `PATCH /v1/agents/${agent.id}/configuration`, `GET /v1/agents/${agent.id}/mounts`, `POST /v1/agents/${agent.id}/browser-tokens`]);
  assert.deepEqual(await camelRunCalls(reopen), [`POST /v1/agents/${agent.id}/browser-tokens`]);
  // The agent's file tools write the draft (here, straight into its volume); check and preview read it, save makes it
  // the bot's code, only when it checks clean.
  const saved = (await call(ana, "GET", `/api/bots/${bot.id}/files/bot.ts`)).body.content;
  const edit = (path: string, content: string | null) => {
    if (content === null) volume.files.delete(`/${path}`);
    else volume.files.set(`/${path}`, { content: Buffer.from(content), version: ++volume.seq });
    if (content === null) volume.seq++;
  };
  const reply = saved.replace(`"count " + count`, `word + " " + count`);
  edit("bot.ts", reply);
  const unresolved = (await tool("check", { bot: "counter-bot" })).value;
  assert.deepEqual(unresolved.bot, { id: bot.id, name: "counter-bot" });
  assert.equal(unresolved.ok, false);
  assert.match(unresolved.problems[0].message, /word/);
  // save takes no bot (it saves the draft at /bot), and fails with the problems check finds, one a line.
  const refusedSave = await managerSave();
  assert.equal(refusedSave.error, true);
  assert.match(refusedSave.value, new RegExp(`^Error: Not published\\. Fix these and publish again:\nbot\\.ts:${unresolved.problems[0].line}: .*word`));
  const published = () => [...volume.snapshots.values()].filter(snapshot => snapshot.name.startsWith("published:"));
  assert.equal(published().length, 0, "a save that fails keeps no version");
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/files/bot.ts`)).body.content, saved, "a draft with problems is not saved");
  edit("bot.ts", `import { word } from "./lib/words";\n${reply}`);
  edit("lib/words.ts", "export const word = 'hi';");
  edit("scratch.txt", "not part of the bot");
  edit("NOTES.md", "ideas");
  const draftChecked = (await tool("check", { bot: bot.id })).value;
  assert.deepEqual([draftChecked.ok, draftChecked.handlers, draftChecked.ignored], [true, ["command"], ["scratch.txt"]]);
  // A preview runs the draft; the owner's preview runs the saved code.
  assert.equal((await tool("preview", { bot: "@counter-bot", kind: "command", command: "add" })).value.actions[0].message.content, "hi 2");
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "command", command: "add" })).body.actions[0].message.content, "count 3");
  // What the builder's preview left out, where exactly one value makes sense, is taken and said (`defaulted`): the
  // bot's only command, the only button the latest preview showed, a message's text. None to take: an error saying so.
  const said = " Say so if you tell the person what ran";
  const unnamed = (await tool("preview", { bot: "counter-bot", kind: "command" })).value;
  assert.deepEqual([unnamed.request.command, unnamed.actions[0].message.content, unnamed.defaulted], ["add", "hi 4", `no command given: ran /add, the bot's only command.${said}`]);
  const clickedOnly = (await tool("preview", { bot: "counter-bot", kind: "interaction" })).value;
  assert.deepEqual([clickedOnly.request.customId, clickedOnly.request.messageId, clickedOnly.defaulted],
    ["again", unnamed.actions[0].id, `no customId given: used "again" (message ${unnamed.actions[0].id}), the only button or select the latest preview showed.${said}`]);
  const blank = (await tool("preview", { bot: "counter-bot", kind: "message", content: "" })).value;
  assert.deepEqual([blank.request.content, blank.outcome.ok, blank.defaulted], ["hi", true, `no content given: sent "hi".${said}`]);
  const unscheduled = await tool("preview", { bot: "counter-bot", kind: "schedule" });
  assert.equal(unscheduled.error, true);
  assert.match(unscheduled.value, /schedule: the bot has no schedule or alarm to fire/);
  // Saved: a snapshot of the draft (a version of its project), read, checked and stored as the saved code.
  const savedNow = (await managerSave()).value;
  // It says what runs live, read at the save (#215): the person may have published since camel-builder last looked.
  assert.deepEqual(savedNow, {
    bot: { id: bot.id, name: "counter-bot" }, saved: true, files: ["NOTES.md", "bot.ts", "lib/words.ts"], handlers: ["command"], ignored: ["scratch.txt"],
    live: { releasedVersion: 3, said: "Version 3 runs live; this saved code isn't in it until it is published" },
    // And what its servers must give it (#228): nothing beyond the basics here.
    servers: "Publishing asks its servers for no permission beyond reading and sending messages: don't tell the person to grant any.",
  });
  assert.deepEqual(published().map(snapshot => snapshot.seq), [volume.seq]);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/files`)).body.map((file: { path: string }) => file.path), ["NOTES.md", "bot.ts", "lib/words.ts"]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, true);
  assert.equal((await db.query("select saved_seq from app_bots where bot = $1", [bot.id])).rows[0].saved_seq, String(volume.seq));
  // A release bundles the saved code, not the volume.
  edit("bot.ts", "this does not build (");
  const third = (await call(ana, "POST", `/api/bots/${bot.id}/release`, {})).body;
  assert.deepEqual([third.version, third.manifest.commands], [4, ["add"]]);
  // The builder reads released versions.
  const listed = (await tool("versions", { bot: "counter-bot" })).value;
  assert.deepEqual(listed.bot, { id: bot.id, name: "counter-bot" });
  assert.deepEqual(listed.versions.map((entry: { version: number; released: boolean; files: string[] }) => [entry.version, entry.released, entry.files]),
    [[4, true, ["NOTES.md", "bot.ts", "lib/words.ts"]], [3, false, ["NOTES.md", "bot.ts"]], [2, false, ["bot.ts", "lib/unicode.ts"]], [1, false, ["NOTES.md", "bot.ts"]]]);
  assert.equal((await tool("read_version_file", { bot: "counter-bot", version: 4, path: "/bot/lib/words.ts" })).value.content, "export const word = 'hi';");
  assert.equal((await tool("read_version_file", { bot: "counter-bot", version: 1, path: "NOTES.md" })).value.content, "v1 notes");
  assert.match((await tool("read_version_file", { bot: "counter-bot", version: 1, path: "lib/words.ts" })).value, /no file/);
  assert.equal((await tool("versions", { bot: "bnope" })).error, true);
  assert.match((await tool("read_version_file", { bot: bot.id, version: 1, path: "bot.ts" }, { subject: USERS.bo.id, context: { builder: "user" }, agent: agent.id })).value, /not its person's camel-builder/);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/versions/1/rollback`)).body.version, 5);
  // The map stays on the server: no version API and no builder tool carries it, nor any part of it.
  const stored = (await db.query("select source_map from bot_versions where bot = $1 and source_map is not null", [bot.id])).rows.map(row => row.source_map as string);
  assert.equal(stored.length, 5, "each release and rollback kept a map");
  const pieces = stored.flatMap(map => { const { mappings } = JSON.parse(map) as { mappings: string }; return [mappings.slice(0, 40), mappings.slice(-40)]; });
  const answers: Record<string, unknown> = {
    versions: (await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body,
    label: (await call(ana, "PATCH", `/api/bots/${bot.id}/versions/5`, { label: null })).body,
    files: (await call(ana, "GET", `/api/bots/${bot.id}/versions/5/files`)).body,
    bot: (await call(ana, "GET", `/api/bots/${bot.id}`)).body,
    changes: (await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body,
    builderVersions: (await tool("versions", { bot: "counter-bot" })).value,
    builderList: (await tool("list_bots", {})).value,
    builderLogs: (await tool("logs", { bot: "counter-bot" })).value,
    builderFile: (await tool("read_version_file", { bot: "counter-bot", version: 5, path: "bot.ts" })).value,
  };
  for (const [name, answer] of Object.entries(answers)) {
    const text = JSON.stringify(answer);
    assert.doesNotMatch(text, /source_?map/i, name);
    for (const piece of pieces) assert.ok(!text.includes(piece), `${name}: a piece of a map`);
  }
  assert.equal((await tool("logs", { bot: "counter-bot" })).value.events.length, 5);
  assert.equal((await tool("logs", { bot: "counter-bot" })).value.notAdded, undefined);
  // Live events refused for a channel the bot isn't added to: the builder's list_bots, open_bot and logs name it (and
  // the API's bot), merged per channel, most recent first; a day-old one and other errors don't count.
  const NOT_ADDED = "200000000000000077";
  await db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node, at) values
    ($1, 1, 'interaction', false, $2, 7, 'n', now() - interval '2 minutes'), ($1, 1, 'interaction', false, $3, 7, 'n', now() - interval '1 minute'),
    ($1, 1, 'command', false, $4, 7, 'n', now()), ($1, 1, 'command', false, $5, 7, 'n', now() - interval '2 days'), ($1, 1, 'command', false, 'Error: boom', 7, 'n', now())`,
  [bot.id, `Error: ${notAddedMessage(NOT_ADDED, null)}`, `Error: ${notAddedMessage(NOT_ADDED, "verify-logs")}`, `Error: ${notAddedMessage(CHANNEL, null)}`, `Error: ${notAddedMessage("200000000000000078", null)}`]);
  const notAdded = (await tool("logs", { bot: "counter-bot" })).value.notAdded;
  assert.deepEqual(notAdded.channels.map((entry: { channel: string; name: string | null; failures: number }) => [entry.channel, entry.name, entry.failures]),
    [[CHANNEL, null, 1], [NOT_ADDED, "verify-logs", 2]]);
  assert.match(notAdded.fix, /isn't added to them/);
  assert.deepEqual((await tool("list_bots", {})).value.bots.find((entry: { id: string }) => entry.id === bot.id).notAdded, notAdded);
  assert.deepEqual((await tool("open_bot", { bot: "counter-bot" })).value.notAdded, notAdded);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}`)).body.notAddedChannels.map((entry: { channelId: string }) => entry.channelId), [CHANNEL, NOT_ADDED]);
  // A draft made before projects (its volume made without a key) is a project all the same: opened and saved in place.
  const oldDraft = `vol_${"ab".repeat(12)}`;
  camelRun.volumes.set(oldDraft, volume);
  camelRun.volumes.delete(draftVolume);
  await db.query("update app_bots set draft_volume = $2 where bot = $1", [bot.id, oldDraft]);
  assert.equal((await tool("open_bot", { bot: bot.id })).error, false);
  assert.equal(agent.mounts[0].volumeId, oldDraft);
  // The rollback made v5's code the draft: saved as it is, it is the code that runs live.
  assert.deepEqual((await managerSave()).value.live, { releasedVersion: 5, said: "Version 5 runs live, with this saved code" });
  // A model the code asks ctx.ai for is ignored: the builder's check and save warn of it, and it saves.
  edit("lib/ask.ts", "export const ask = (ctx: { ai(options: object): unknown }) => ctx.ai({ prompt: \"hi\", model: \"openai/gpt-5\" });");
  const ignoredModel = ["ctx.ai's model option (in lib/ask.ts) is ignored: camel chooses the model every bot's AI runs on"];
  const builderChecked = (await tool("check", { bot: bot.id })).value;
  assert.deepEqual([builderChecked.ok, builderChecked.warnings], [true, ignoredModel]);
  const savedAsk = (await managerSave()).value;
  assert.deepEqual([savedAsk.saved, savedAsk.warnings, savedAsk.live.releasedVersion], [true, ignoredModel, 5]);
  assert.equal(published().length, 3);
  // Another user's agent, a per-bot agent, or another bot: refused.
  assert.match((await tool("save", {}, { subject: USERS.bo.id, context: { builder: "user" }, agent: `client_${"0".repeat(40)}` })).value, /not its person's camel-builder/);
  assert.match((await tool("save", {}, { subject: USERS.ana.id, context: { bot: bot.id }, agent: agent.id })).value, /not a camel-builder chat/);
  // A name that is no bot of theirs ("camel-builder", "bot", a misremembered id) means the open bot.
  for (const ref of ["bnope", "camel-builder", "bot__check"]) assert.equal((await tool("check", { bot: ref })).value.ok, true);
  // A token for another tenant is not accepted at all.
  const foreign = await runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check", arguments: { bot: bot.id } } }, { subject: USERS.ana.id, context: { builder: "user" }, agent: agent.id, tenant: "someone-else" });
  assert.equal((await mcp(foreign)).status, 401);
  assert.equal((await mcp(new Request(tools, { method: "POST", body: "{}" }))).status, 401);

  // Bring your own Discord app: check a token (nothing saved), connect it (camel becomes its interactions endpoint; the
  // token never comes back), run the bot under it (its commands move), edit what Discord shows, then move back and
  // disconnect.
  const own = apps.add({ owner: USERS.ana.id, username: "Counter Deluxe", flags: 0, endpoint: "https://elsewhere.example/i", guilds: [{ id: GUILD, name: "Test server" }] });
  const checked = await call(ana, "POST", "/api/apps/check", { token: ` Bot ${own.token} ` });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.deepEqual({ ...checked.body, appName: undefined }, {
    id: own.id, botUserId: own.botUserId, name: "Counter Deluxe", appName: undefined, avatarUrl: null, description: "", messageContent: false,
    requiresCodeGrant: false, endpointElsewhere: "https://elsewhere.example/i", guildCount: 1, connected: false,
  });
  assert.equal(await db.query("select 1 from discord_apps").then(result => result.rowCount), 0, "a check saves nothing");
  assert.equal((await call(bo, "POST", "/api/apps/check", { token: own.token })).body.error.code, "not_owner");
  assert.equal((await call(ana, "POST", "/api/apps/check", { token: "nope" })).body.error.code, "invalid_token");
  const connected = await call(ana, "POST", "/api/apps", { token: own.token });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  assert.ok(!JSON.stringify(connected.body).includes(own.token), "the token never comes back");
  assert.equal(connected.body.interactionsUrl, `${publicUrl}/interactions/${own.id}`);
  assert.equal(own.endpoint, `${publicUrl}/interactions/${own.id}`);
  assert.equal(connected.body.status, "ready");
  assert.equal(connected.body.botId, null);
  const invite = new URL(connected.body.installUrl);
  assert.deepEqual([invite.searchParams.get("client_id"), invite.searchParams.get("scope"), invite.searchParams.get("integration_type")], [own.id, "bot applications.commands", "0"]);
  // The app's own install link (the portal's, its Add App button) adds the bot too, not only its commands; its user
  // install stays as it was.
  assert.deepEqual(own.installConfig, {
    "0": { oauth2_install_params: { scopes: ["applications.commands", "bot"], permissions: invite.searchParams.get("permissions") } },
    "1": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } },
  });
  assert.deepEqual((await call(ana, "GET", "/api/apps")).body.map((entry: { id: string }) => entry.id), [own.id]);
  assert.deepEqual((await call(bo, "GET", "/api/apps")).body, []);
  assert.equal((await call(bo, "GET", `/api/apps/${own.id}`)).status, 404);
  assert.equal((await call(bo, "PUT", `/api/bots/${bot.id}/app`, { appId: own.id })).status, 404);

  // "Add to my apps" (userInstall) is an own app's: on the camel app, the builder's check warns and its preview is refused.
  const userSource = `
    import type { Bot, Manifest } from "camel-bots";
    export const manifest = { commands: [{ name: "add", description: "Add one", userInstall: true }, { name: "setup", description: "Set it up" }] } satisfies Manifest;
    export default {
      async command(event, ctx) {
        await ctx.reply("context " + (event.context ?? "none"));
        if (event.context === "user") await ctx.discord.send(event.channel!, "elsewhere");
      },
    } satisfies Bot;`;
  const draftBot = volume.files.get("/bot.ts")!.content.toString();
  edit("bot.ts", userSource);
  const userWarnings = async () => ((await tool("check", { bot: bot.id })).value.warnings ?? []).filter((warning: string) => /userInstall/.test(warning));
  assert.match((await userWarnings()).join("\n"), /^\/add: userInstall \("Add to my apps"\) does nothing on the camel app/);
  const onShared = await tool("preview", { bot: bot.id, kind: "command", command: "add", userInstall: true });
  assert.equal(onShared.error, true);
  assert.match(onShared.value, /userInstall: "Add to my apps" is only for a bot on its own Discord app \(request_bot_token, then switch_app\)/);

  const moved = await call(ana, "PUT", `/api/bots/${bot.id}/app`, { appId: own.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.app, { id: own.id, name: "Counter Deluxe", avatarUrl: null, status: "ready", oneScreenInstall: false, messages: "connecting", activity: { on: false, seen: false, clientSecret: false } });
  // Under its own app it takes the app's name (tests below have every rule).
  assert.equal(moved.body.name, "counter-deluxe");
  assert.deepEqual(own.commands.map(command => command.name), ["add"]);
  assert.equal((await call(ana, "GET", `/api/apps/${own.id}`)).body.botId, bot.id);
  // On its own app: no warning, and a preview runs a userInstall command as from someone's own install, where the bot
  // can only answer; a command without userInstall isn't offered there. Its "Add to my apps" link comes with a release
  // that has one (list_apps, publish_bot).
  assert.deepEqual(await userWarnings(), []);
  const asUser = (await tool("preview", { bot: bot.id, kind: "command", command: "add", userInstall: true })).value;
  assert.equal(asUser.request.userInstall, true);
  assert.deepEqual(asUser.actions.map((action: { type: string; message?: { content?: string } }) => [action.type, action.message?.content]), [["reply", "context user"]]);
  assert.match(asUser.outcome.error, /^Error: send: where the bot runs through someone's own install of its app/);
  const notUser = await tool("preview", { bot: bot.id, kind: "command", command: "setup", userInstall: true });
  assert.equal(notUser.error, true);
  assert.match(notUser.value, /\/setup has no userInstall: live, from someone's own install \("Add to my apps"\) it isn't offered/);
  const asInstalled = (await tool("preview", { bot: bot.id, kind: "command", command: "add" })).value;
  assert.deepEqual(asInstalled.actions.map((action: { message?: { content?: string } }) => action.message?.content), ["context none"]);
  edit("bot.ts", draftBot);
  const releasedBefore = await node.directory.manifest(bot.id);
  const appsListed = async () => (await tool("list_apps", {})).value.apps.find((entry: { id: string }) => entry.id === own.id);
  const appPage = async () => (await call(ana, "GET", `/api/apps/${own.id}`)).body.userInstallUrl;
  assert.deepEqual([(await appsListed()).userInstallUrl, await appPage()], [undefined, undefined], "no release with a userInstall command yet");
  await node.directory.setManifest(bot.id, { commands: [{ name: "add", description: "Add one", userInstall: true }] });
  const addToMyApps = `https://discord.com/oauth2/authorize?client_id=${own.id}&integration_type=1&scope=applications.commands`;
  assert.deepEqual([(await appsListed()).userInstallUrl, await appPage()], [addToMyApps, addToMyApps]);
  assert.deepEqual((await call(ana, "GET", "/api/apps")).body.map((entry: { userInstallUrl?: string }) => entry.userInstallUrl), [addToMyApps]);
  await node.directory.setManifest(bot.id, releasedBefore);
  // Its channels and servers, as its own app sees them.
  const before = discord.requests.length;
  assert.equal((await call(ana, "GET", `/api/guilds/${GUILD}/channels?bot=${bot.id}`)).body.length, 2);
  assert.equal(discord.requests.slice(before).find(request => request.path === `/guilds/${GUILD}/channels`)!.headers.authorization, `Bot ${own.token}`);
  assert.equal((await call(bo, "GET", `/api/guilds/${GUILD}/channels?bot=${bot.id}`)).status, 404);
  assert.deepEqual((await call(ana, "GET", `/api/apps/${own.id}/guilds`)).body, [{ id: GUILD, name: "Test server" }]);
  // Where messages can't reach it (src/discord/reach.ts), as its own app sees it: a channel it's added to that its
  // role can't see or read the history of, and the channels its owner wrote in today that it isn't added to.
  const toGeneral = await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: CHANNEL });
  assert.equal(toGeneral.status, 201, JSON.stringify(toGeneral.body));
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/reach`)).body, { blocked: [], unheard: [], voice: [] });
  general = "hidden";
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/reach`)).body.blocked, [
    { guildId: GUILD, channelId: CHANNEL, channelName: "general", missing: ["View Channel", "Send Messages", "Read Message History"] },
  ]);
  general = "role";
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/reach`)).body.blocked.map((entry: { missing: string[] }) => entry.missing), [["Read Message History"]]);
  // Private channels its app can't view: not offered (until 2026-11-16 Discord lists them, and their overwrites say so;
  // from then on it leaves them out, and says 403 of the channel itself); adding one says what to allow; and one it's
  // added to still shows as blocked, by the name it had when it was added.
  for (const mode of ["hidden", "omitted"] as const) {
    general = mode;
    assert.deepEqual((await call(ana, "GET", `/api/guilds/${GUILD}/channels?bot=${bot.id}`)).body.map((channel: { id: string }) => channel.id), ["200000000000000011"], mode);
    const refused = await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: CHANNEL });
    assert.equal(refused.status, 400, mode);
    assert.equal(refused.body.error.code, "channel_hidden");
    assert.match(refused.body.error.message, /Counter Deluxe can't see that channel: it's private\. .*allow View Channel/);
    assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/reach`)).body.blocked, [
      { guildId: GUILD, channelId: CHANNEL, channelName: "general", missing: ["View Channel", "Send Messages", "Read Message History"] },
    ], mode);
  }
  general = "open";
  await db.query(`insert into bot_unheard_channels (bot, guild, channel, last_at) values
    ($1, $2, '200000000000000011', now() - interval '5 minutes'), ($1, $2, $3, now()), ($1, $2, '200000000000000012', now() - interval '2 days')`, [bot.id, GUILD, CHANNEL]);
  const reach = (await call(ana, "GET", `/api/bots/${bot.id}/reach`)).body;
  assert.deepEqual(reach.unheard.map((entry: { channelId: string; channelName: string | null }) => [entry.channelId, entry.channelName]), [["200000000000000011", "commands"]],
    "not its own channel, nor one from two days ago");
  assert.equal((await call(bo, "GET", `/api/bots/${bot.id}/reach`)).status, 404);
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/bindings/${GUILD}/${CHANNEL}`)).status, 204);

  // What Discord shows: name, description, custom status; Discord's limit on name changes comes back plainly.
  const edited = await call(ana, "PATCH", `/api/apps/${own.id}`, { name: "Counter Max", description: "Counts things", activity: "Counting sheep" });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual([edited.body.name, edited.body.description, edited.body.activity], ["Counter Max", "Counts things", "Counting sheep"]);
  // Discord gets the made-with line after the About me; the API gives the text as written.
  assert.deepEqual([own.username, own.description], ["Counter Max", `Counts things\n\n${MADE_WITH_LINE}`]);
  // Its presence: a status, and an activity of a kind (a stream with its link).
  assert.deepEqual([edited.body.presenceStatus, edited.body.activityType, edited.body.activityUrl], ["online", "custom", null]);
  const streaming = await call(ana, "PATCH", `/api/apps/${own.id}`, { presenceStatus: "idle", activityType: "streaming", activity: "Speedruns", activityUrl: "https://twitch.tv/kit" });
  assert.equal(streaming.status, 200, JSON.stringify(streaming.body));
  assert.deepEqual([streaming.body.presenceStatus, streaming.body.activityType, streaming.body.activity, streaming.body.activityUrl], ["idle", "streaming", "Speedruns", "https://twitch.tv/kit"]);
  assert.equal((await call(ana, "PATCH", `/api/apps/${own.id}`, { presenceStatus: "away" })).status, 400);
  const linkless = await call(ana, "PATCH", `/api/apps/${own.id}`, { activityType: "playing", activityUrl: "https://twitch.tv/kit" });
  assert.deepEqual([linkless.status, linkless.body.error.message], [400, "Only a streaming activity has a link"]);
  const watching = await call(ana, "PATCH", `/api/apps/${own.id}`, { activityType: "watching" });
  assert.deepEqual([watching.body.activityType, watching.body.activity, watching.body.activityUrl], ["watching", "Speedruns", null]);
  const avatar = await call(ana, "PATCH", `/api/apps/${own.id}`, { avatar: "data:image/png;base64,iVBORw0KGgo=" });
  assert.match(avatar.body.avatarUrl, new RegExp(`/avatars/${own.botUserId}/a0+\.png`));
  assert.equal((await call(ana, "PATCH", `/api/apps/${own.id}`, { avatar: "https://example.com/a.png" })).body.error.code, "invalid_image");
  failProfile = true;
  const limited = await call(ana, "PATCH", `/api/apps/${own.id}`, { name: "Counter Ultra" });
  failProfile = false;
  assert.equal(limited.status, 429);
  assert.match(limited.body.error.message, /twice an hour\). Try again in 30 minutes/);
  assert.equal((await call(ana, "POST", `/api/apps/${own.id}/message-content`)).body.messageContent, true);
  assert.equal(own.flags & (1 << 19), 1 << 19);

  // A new token must be the same app's.
  const stranger = apps.add({ owner: USERS.ana.id });
  assert.equal((await call(ana, "PUT", `/api/apps/${own.id}/token`, { token: stranger.token })).status, 400);
  // A token that stopped working, a release meanwhile (its commands can't reach the app), then a new token: they do.
  await db.query("update discord_apps set status = 'needs_token', token_at = now() - interval '5 minutes', token_refused_at = now() where application_id = $1", [own.id]);
  // Meanwhile its events are not run and not retried: the inbox would only retry them 20 times and give them up (#198).
  const now = Date.now();
  const waiting = await node.dispatcher.dispatch({ kind: "schedule", bot: bot.id, name: "tick", at: now, firedAt: now, scheduledAt: now, guild: null, channel: null, user: null });
  assert.deepEqual(waiting, { ran: false, reason: "the bot's own Discord app needs a new bot token" });
  // Refused 5 minutes after it was added: the bot's app says so, for its page to explain.
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.app.tokenLastedMinutes, 5);
  own.commands = [];
  assert.equal((await call(ana, "PUT", `/api/apps/${own.id}/token`, { token: own.token })).status, 200);
  assert.deepEqual(own.commands.map(command => command.name), ["add"]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.app.tokenLastedMinutes, undefined);
  assert.deepEqual((await db.query("select token_at > now() - interval '1 minute' as fresh, token_refused_at from discord_apps where application_id = $1", [own.id])).rows[0], { fresh: true, token_refused_at: null });

  // Moved back to the camel app, its commands leave the app; then the app is disconnected (one that runs a bot can be
  // too: the test below).
  const movedBack = await call(ana, "PUT", `/api/bots/${bot.id}/app`, { appId: null });
  assert.equal(movedBack.body.app, null);
  assert.deepEqual(own.commands, []);
  assert.equal((await call(ana, "DELETE", `/api/apps/${own.id}`)).status, 204);
  assert.deepEqual((await call(ana, "GET", "/api/apps")).body, []);

  // The saved code's ctx.ai model (saved above): check and a release warn of it, never fail on it.
  const askChecked = (await call(ana, "POST", `/api/bots/${bot.id}/check`)).body;
  assert.deepEqual([askChecked.ok, askChecked.warnings], [true, ignoredModel]);
  const askReleased = (await call(ana, "POST", `/api/bots/${bot.id}/release`, {})).body;
  assert.deepEqual([askReleased.released, askReleased.warnings], [true, ignoredModel]);

  // Pause, then delete.
  assert.equal((await call(ana, "PATCH", `/api/bots/${bot.id}`, { paused: true, avatarEmoji: "🧮" })).body.status, "paused");
  const paused = await node.dispatcher.dispatch({ kind: "command", bot: bot.id, guild: GUILD, channel: CHANNEL, user: { id: USERS.ana.id, name: "Ana" }, at: Date.now(), name: "add", options: {}, interaction: { id: snowflake(), token: "tp" } });
  assert.deepEqual(paused, { ran: false, reason: "the bot is paused" });
  await db.query("insert into bot_logs (bot, event_id, level, message, at) values ($1, 0, 'log', 'someone said hi', now())", [bot.id]);
  // Give the event rollup a completed prefix, then verify real API deletion removes it too.
  await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,at,user_id)
    values ($1,1,'command',true,1,'test',now()-interval '10 minutes',$2)`, [bot.id, USERS.ana.id]);
  await rollUpEventDays(db, { maxDays: 100 });
  assert.ok((await db.query("select count(*)::int as n from ops_event_counts where bot=$1", [bot.id])).rows[0].n > 0);
  // The retention rollup has not run yet: deletion itself keeps its days in use and first version.
  const { rows: [usedOn] } = await db.query(`
    select (select array_agg(day order by day) from (select distinct to_char((e.at at time zone 'utc')::date, 'YYYY-MM-DD') as day
        from bot_events e where e.bot = $1 and ${USAGE_SQL("e")} in ('used', 'quiet')) used) as days,
      (select min(created_at) from bot_versions where bot = $1) as first_live`, [bot.id]);
  assert.ok(usedOn.days?.length, "its live commands were used");
  assert.equal((await db.query("select count(*)::int as n from bot_days where bot = $1", [bot.id])).rows[0].n, 0);
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}`)).status, 204);
  // Its logs and events' rows go with it.
  assert.deepEqual((await db.query("select (select count(*)::int from bot_logs where bot = $1) as logs, (select count(*)::int from bot_events where bot = $1) as events", [bot.id])).rows[0], { logs: 0, events: 0 });
  for (const table of ["ops_event_counts", "ops_event_hours", "ops_event_people", "ops_event_kind_hours"]) {
    assert.equal((await db.query(`select count(*)::int as n from ${table} where bot=$1`, [bot.id])).rows[0].n, 0, table);
  }
  // Its days in use and its life stay, for the team's retention figures: counts and days only, with its id and owner
  // until the next watcher round's rollup anonymizes them.
  assert.deepEqual((await db.query("select array_agg(to_char(day, 'YYYY-MM-DD') order by day) as days, min(owner) as owner from bot_days where bot = $1", [bot.id])).rows[0],
    { days: usedOn.days, owner: USERS.ana.id });
  assert.deepEqual((await db.query("select owner, first_live_at, deleted_at is not null as deleted from bot_lifetimes where bot = $1", [bot.id])).rows,
    [{ owner: USERS.ana.id, first_live_at: usedOn.first_live, deleted: true }]);
  assert.deepEqual((await call(ana, "GET", "/api/bots")).body, []);
  assert.equal((await rollUpBots(db, { team: [] })).anonymized, 1);
  // Then no row has its id or Ana (who has no other bot): under a random id, with no owner, its times cut to the day.
  const keptRows = { days: (await db.query("select * from bot_days")).rows, lives: (await db.query("select * from bot_lifetimes")).rows };
  for (const id of [bot.id, USERS.ana.id]) assert.ok(!JSON.stringify(keptRows).includes(id), id);
  const { rows: [anonymous] } = await db.query(`
    select l.bot, l.owner, l.first_live_at = date_trunc('day', $1::timestamptz, 'UTC') as live_day,
      l.created_at = date_trunc('day', l.created_at, 'UTC') and l.deleted_at = date_trunc('day', l.deleted_at, 'UTC') as cut,
      (select array_agg(to_char(d.day, 'YYYY-MM-DD') order by d.day) from bot_days d where d.bot = l.bot and d.owner is null) as days
    from bot_lifetimes l where l.owner is null`, [usedOn.first_live]);
  assert.match(anonymous.bot, /^gone_[0-9a-f]{16}$/);
  assert.deepEqual([anonymous.owner, anonymous.live_day, anonymous.cut, anonymous.days], [null, true, true, usedOn.days]);
  // Its draft volume (taken out of camel-builder, where it was open), live and preview databases went with it; the
  // owner's camel-builder stays.
  assert.deepEqual([...camelRun.agents.values()].map(entry => [entry.id, entry.mounts.map(mount => mount.path)]), [[agent.id, ["/workspace"]]]);
  assert.equal(camelRun.volumes.size, 0);
  assert.deepEqual(await stores(), []);
  assert.equal((await db.query("select count(*)::int as n from bot_log where bot like $1", [`${bot.id}%`])).rows[0].n, 0);
  assert.equal((await call(ana, "POST", "/auth/logout")).status, 204);
  assert.equal((await call(ana, "GET", "/api/me")).status, 401);
});

/**
 * A node with the web API and bring-your-own apps (unless `apps` is false), Discord and camelRun faked, and two
 * signed-in users. Nothing on it runs bot code: no v8-exec process starts, so tests on it run without v8-exec too.
 * `member`: how each user is in GUILD, as Discord's guild list says when asked (else its owner, with Administrator).
 */
async function appsNode(t: { after(fn: () => Promise<void>): void }, options: { apps?: boolean; databasePoolSize?: number; member?: (user: keyof typeof USERS) => { owner: boolean; permissions: bigint } | null } = {}) {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 0 });
  let node: BotsNode | undefined;
  t.after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  const apps = new FakeApps();
  discord.handler = async req => {
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, refresh_token: "r", expires_in: 3600 } };
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) {
      const membership = options.member?.(user);
      if (membership === null) return { body: [] };
      const { owner, permissions } = membership ?? { owner: true, permissions: Permissions.ADMINISTRATOR };
      return { body: [{ id: GUILD, name: "Test server", icon: null, owner, permissions: String(permissions) }] };
    }
    if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: CHANNEL, name: "general", type: 0, position: 0 }] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const database = pool();
  if (options.databasePoolSize !== undefined) database.options.max = options.databasePoolSize;
  const publicUrl = "https://bots.example";
  node = await createNode({
    node: "apps-node", database, dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    ...(options.apps === false ? {} : { apps: { vault: new LocalTokenVault(randomBytes(32)) } }),
  });
  const base = node.url;
  const signIn = (user: keyof typeof USERS) => signInAt(base, user);
  const call = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  const create = async (cookie: string, name: string) => {
    const created = await call(cookie, "POST", "/api/bots", { name, description: "Does things" });
    await pool().query("update app_bots set server_storage_required = false where bot = $1", [created.body.id]);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  };
  return { node, discord, apps, camelRun, sourceRuntime: new Agents({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch }).runtime, db: pool(), call, create, ana: await signIn("ana"), bo: await signIn("bo") };
}

/** An API answer's status and error code. */
const code = (answer: { status: number; body: any }) => [answer.status, answer.body?.error?.code];

test("builder check and save warn when a draft declares a column missing from the live table", { skip, timeout: 60_000 }, async t => {
  const { node, camelRun, sourceRuntime, db, call, create, ana } = await appsNode(t);
  const bot = await create(ana, "schema-warning");
  const session = await call(ana, "POST", "/api/builder/session");
  assert.equal(session.status, 200, JSON.stringify(session.body));
  const mcp = (request: Request) => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = name === "save"
      ? await managerTool(db, camelRun, mcp, "https://bots.example/builder/mcp", { subject: USERS.ana.id, agent: session.body.agentId }, bot, name, args)
      : await camelRun.runtime.callTool(mcp, "https://bots.example/builder/mcp", name, args,
        { subject: USERS.ana.id, context: { builder: "user" }, agent: session.body.agentId });
    const text = (result.content[0] as { text: string }).text;
    assert.ok(!result.isError, text);
    return JSON.parse(text);
  };
  await tool("open_bot", { bot });
  const { Drafts } = await import("../src/api/drafts.ts");
  const draft = await new Drafts(db, sourceRuntime, id => draftKey("https://bots.example", id)).volume(bot);
  const original = `import type { Bot, Manifest } from "camel-bots";
export const manifest = { commands: [{ name: "add", description: "Add a row" }] } satisfies Manifest;
export default {
  async command(event, ctx) {
    await ctx.sql.exec("create table if not exists t (id integer primary key, a text)");
    await ctx.sql.exec("insert into t (a) values (?)", "live");
  }
} satisfies Bot;`;
  const schemaWarnings = (result: { warnings?: string[] }) => (result.warnings ?? []).filter(warning => warning.includes("the live bot's"));
  await draft.write("bot.ts", original);
  const first = await tool("save", {});
  assert.equal(first.saved, true);
  assert.deepEqual(schemaWarnings(first), [], "an unreleased bot has no live schema");
  const released = await call(ana, "POST", `/api/bots/${bot}/release`, {});
  assert.equal(released.status, 200, JSON.stringify(released.body));
  const ran = await node.dispatcher.dispatch({ kind: "command", bot, guild: GUILD, channel: CHANNEL,
    user: { id: USERS.ana.id, name: "Ana" }, at: Date.now(), name: "add", options: {}, interaction: { id: snowflake(), token: "schema-test" } });
  assert.equal(ran.ran, true);
  assert.ok(ran.ran && ran.outcome.ok, JSON.stringify(ran));
  assert.deepEqual((await node.dispatcher.previewQuery({ store: bot, sql: "select id, a from t" })).rows, [[1, "live"]]);

  const changed = original.replace("a text)", "a text, b text)");
  await draft.write("bot.ts", changed);
  // Even fresh preview data has the new column; it says nothing about the live table.
  await tool("reset_test_data", { bot });
  assert.equal((await tool("preview", { bot, kind: "command", command: "add" })).outcome.ok, true);
  const checked = await tool("check", { bot });
  assert.equal(checked.ok, true, JSON.stringify(checked));
  const warnings = schemaWarnings(checked);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^bot\.ts:5: the live bot's `t` table has no `b` column/);
  assert.match(warnings[0]!, /`alter table t add column b TEXT`/);
  const saved = await tool("save", {});
  assert.equal(saved.saved, true);
  assert.deepEqual(schemaWarnings(saved), warnings);

  await draft.write("bot.ts", changed.replace('    await ctx.sql.exec("insert', '    await ctx.sql.exec("alter table t add column b text");\n    await ctx.sql.exec("insert'));
  const migrated = await tool("check", { bot });
  assert.equal(migrated.ok, true, JSON.stringify(migrated));
  assert.deepEqual(schemaWarnings(migrated), []);
  const savedMigration = await tool("save", {});
  assert.equal(savedMigration.saved, true);
  assert.deepEqual(schemaWarnings(savedMigration), []);
  assert.deepEqual((await node.dispatcher.previewQuery({ store: bot, sql: "select name from pragma_table_info('t')" })).rows, [["id"], ["a"]], "warnings only read the live table");
});

test("own-app setup: the token checked, both intents switched on by the app itself, each step logged without the token", { timeout: 60_000 }, async t => {
  const { apps, call, ana, bo } = await appsNode(t);
  const logged: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); log(...args); };
  t.after(() => { console.log = log; });
  const setup = () => logged.filter(line => line.includes('"type":"app_setup"')).map(line => JSON.parse(line) as Record<string, unknown>);

  // A new app: no privileged intent on yet.
  const own = apps.add({ username: "Mochi", flags: 0 });
  const check = await call(ana, "POST", "/api/apps/check", { token: own.token });
  assert.equal(check.status, 200, JSON.stringify(check.body));
  assert.deepEqual([check.body.messageContent, check.body.requiresCodeGrant, check.body.connected], [false, false, false]);
  const connected = await call(ana, "POST", "/api/apps", { token: own.token });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  assert.deepEqual([connected.body.messageContent, connected.body.serverMembers], [false, false]);

  // Switched on as the portal's switches do: the "limited" flags, set by the app with its own token.
  const members = await call(ana, "POST", `/api/apps/${own.id}/server-members`);
  assert.equal(members.status, 200, JSON.stringify(members.body));
  assert.deepEqual([members.body.messageContent, members.body.serverMembers], [false, true]);
  assert.equal(own.flags, 1 << 15);
  const content = await call(ana, "POST", `/api/apps/${own.id}/message-content`);
  assert.deepEqual([content.body.messageContent, content.body.serverMembers], [true, true]);
  assert.equal(own.flags, (1 << 15) | (1 << 19));
  // Switching on what's on already changes nothing; another account can't.
  assert.equal((await call(ana, "POST", `/api/apps/${own.id}/server-members`)).body.serverMembers, true);
  assert.equal(own.flags, (1 << 15) | (1 << 19));
  assert.deepEqual(code(await call(bo, "POST", `/api/apps/${own.id}/server-members`)), [404, "not_found"]);

  // The common failures, each with its own code: a reset token, an app another Discord account owns.
  const reset = `${own.token.slice(0, -4)}zzzz`;
  assert.deepEqual(code(await call(ana, "POST", "/api/apps/check", { token: reset })), [400, "invalid_token"]);
  const theirs = apps.add({ owner: USERS.bo.id });
  assert.deepEqual(code(await call(ana, "POST", "/api/apps", { token: theirs.token })), [403, "not_owner"]);

  assert.deepEqual(setup().map(entry => [entry.step, entry.outcome, entry.app ?? null, entry.user]), [
    ["check", "ok", own.id, USERS.ana.id],
    ["connect", "ok", own.id, USERS.ana.id],
    ["check", "invalid_token", null, USERS.ana.id],
    ["connect", "not_owner", null, USERS.ana.id],
  ]);
  assert.deepEqual(setup().slice(0, 2).map(entry => entry.flags), [0, 0]);
  const all = logged.join("\n");
  for (const token of [own.token, reset, theirs.token]) assert.ok(!all.includes(token), "a token in the log");
});

test("an app deleted on Discord: found when the owner is at the limit, not counted, and removing it frees its bot, code kept", { timeout: 60_000 }, async t => {
  const { node, apps, db, call, create, ana, bo } = await appsNode(t);
  const gone = apps.add({ username: "Admin Abuse" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: gone.token })).status, 200);
  const bot = await create(ana, "abuse");
  assert.equal((await call(ana, "PUT", `/api/bots/${bot}/app`, { appId: gone.id })).status, 200);
  await node.directory.setManifest(bot, { commands: [{ name: "ping", description: "Ping" }] });
  assert.equal((await call(ana, "POST", `/api/bots/${bot}/bindings`, { guildId: GUILD, channelId: CHANNEL })).status, 201);
  for (let i = 1; i < MAX_APPS_PER_OWNER; i++) assert.equal((await call(ana, "POST", "/api/apps", { token: apps.add({ username: `Spare ${i}` }).token })).status, 200);
  assert.deepEqual(code(await call(ana, "POST", "/api/apps", { token: apps.add({ username: "One more" }).token })), [409, "limit"]);

  // Deleted in the developer portal. Nothing has noticed yet, but connecting another app at the limit asks Discord
  // about the owner's apps first: this one is gone, so it no longer counts, and the new one connects.
  apps.deleteApp(gone);
  const extra = apps.add({ username: "One more" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: extra.token })).status, 200);
  const listed = (await call(ana, "GET", "/api/apps")).body as Array<{ id: string; status: string; botId: string | null }>;
  assert.deepEqual([listed.length, listed.filter(app => app.status !== "deleted").length], [MAX_APPS_PER_OWNER + 1, MAX_APPS_PER_OWNER]);
  assert.deepEqual(listed.find(app => app.id === gone.id), { ...listed.find(app => app.id === gone.id)!, status: "deleted", botId: bot });
  // Its bot's page says so, with what to do.
  const before = (await call(ana, "GET", `/api/bots/${bot}`)).body;
  assert.deepEqual([before.app.status, before.app.messages], ["deleted", "not arriving"]);
  assert.match(before.app.problem, /deleted on Discord.*remove_app/);
  // Only its owner removes it.
  assert.equal((await call(bo, "DELETE", `/api/apps/${gone.id}`)).status, 404);

  // Removed: the bot moves to the camel app, in no server, with its name, profile, release and code; the app is gone.
  const files = (await call(ana, "GET", `/api/bots/${bot}/files`)).body;
  assert.equal((await call(ana, "DELETE", `/api/apps/${gone.id}`)).status, 204);
  const after = (await call(ana, "GET", `/api/bots/${bot}`)).body;
  assert.deepEqual([after.name, after.app, after.bindings], [before.name, null, []]);
  assert.deepEqual(await node.directory.manifest(bot), { commands: [{ name: "ping", description: "Ping" }] });
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot}/files`)).body, files);
  assert.equal((await db.query("select count(*)::int as n from discord_apps where application_id = $1", [gone.id])).rows[0].n, 0);
  assert.deepEqual((await call(ana, "GET", "/api/apps")).body.map((app: { id: string }) => app.id).sort(), listed.filter(app => app.id !== gone.id).map(app => app.id).sort());
  // Still five that count: a seventh is refused until one of them goes.
  assert.deepEqual(code(await call(ana, "POST", "/api/apps", { token: apps.add({ username: "Seventh" }).token })), [409, "limit"]);
  // A working app that runs a bot can be removed the same way: the bot leaves it, its commands are cleared.
  assert.equal((await call(ana, "PUT", `/api/bots/${bot}/app`, { appId: extra.id })).status, 200);
  assert.deepEqual(extra.commands.map(command => command.name), ["ping"]);
  assert.equal((await call(ana, "DELETE", `/api/apps/${extra.id}`)).status, 204);
  assert.deepEqual([(await call(ana, "GET", `/api/bots/${bot}`)).body.app, extra.commands, extra.endpoint], [null, [], null]);
});

test("bot names: unique among an owner's bots; under its own app a bot takes the app's name and follows it", { timeout: 60_000 }, async t => {
  const { apps, discord, call, create, ana, bo } = await appsNode(t);
  const named = async (cookie: string, bot: string) => (await call(cookie, "GET", `/api/bots/${bot}`)).body.name;
  const bind = async (cookie: string, bot: string) => assert.equal((await call(cookie, "POST", `/api/bots/${bot}/bindings`, { guildId: GUILD, channelId: CHANNEL })).status, 201);

  // On Camel's app the owner names a bot: unique among their own bots (never numbered for them), not across owners.
  const mochi = await create(ana, "mochi");
  assert.deepEqual(code(await call(ana, "POST", "/api/bots", { name: "Mochi", description: "x" })), [409, "name_taken"]);
  const bosMochi = await create(bo, "mochi");
  const dice = await create(ana, "dice");
  assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${dice}`, { name: "mochi" })), [409, "name_taken"]);
  assert.equal((await call(ana, "PATCH", `/api/bots/${dice}`, { name: "dice", description: "Rolls dice" })).status, 200);
  assert.equal((await call(ana, "PATCH", `/api/bots/${dice}`, { name: "dicey" })).body.name, "dicey");
  assert.deepEqual(code(await call(ana, "POST", "/api/bots", { name: "help", description: "x" })), [409, "conflict"]);
  // The per-server check still applies: two bots of Camel's app in one server can't share a name.
  await bind(ana, dice);
  await bind(bo, bosMochi);
  assert.deepEqual(code(await call(bo, "PATCH", `/api/bots/${bosMochi}`, { name: "dicey" })), [409, "conflict"]);

  // Moving onto its own app, a bot takes the app's name, numbered when another of the owner's bots has it, and no
  // server's other bots constrain it there.
  const bosDicey = await create(bo, "dicey-bot");
  await bind(bo, bosDicey);
  const diceyApp = apps.add({ username: "Dicey Bot" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: diceyApp.token })).status, 200);
  const movedDice = await call(ana, "PUT", `/api/bots/${dice}/app`, { appId: diceyApp.id });
  assert.equal(movedDice.status, 200, JSON.stringify(movedDice.body));
  assert.deepEqual([movedDice.body.name, movedDice.body.app.name, movedDice.body.bindings.length], ["dicey-bot", "Dicey Bot", 1]);
  const pebble = await create(ana, "pebble");
  const pebbleApp = apps.add({ username: "Pebble" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: pebbleApp.token })).status, 200);
  assert.equal((await call(ana, "PUT", `/api/bots/${mochi}/app`, { appId: pebbleApp.id })).body.name, "pebble-2");
  // Its name is the app's: renamed only by renaming the app; other changes go through.
  assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${mochi}`, { name: "rocky" })), [409, "name_from_app"]);
  assert.equal((await call(ana, "PATCH", `/api/bots/${mochi}`, { name: "pebble-2", description: "Still pebble" })).status, 200);
  // Owners' names stay unique whichever app a bot is on.
  assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${pebble}`, { name: "dicey-bot" })), [409, "name_taken"]);

  // When the app's name changes (an edit here, a refresh, a new token, connecting it again), its bot follows, unless
  // its name is already made from the new one.
  assert.equal((await call(ana, "PATCH", `/api/apps/${pebbleApp.id}`, { name: "Pebble", description: "A pebble" })).status, 200);
  assert.equal(await named(ana, mochi), "pebble-2");
  // A number stays only while another of the owner's bots has the base: once that one is free, the bot takes it.
  assert.equal((await call(ana, "PATCH", `/api/bots/${pebble}`, { name: "pebbles" })).status, 200);
  assert.equal((await call(ana, "POST", `/api/apps/${pebbleApp.id}/refresh`)).status, 200);
  assert.equal(await named(ana, mochi), "pebble");
  assert.equal((await call(ana, "PATCH", `/api/apps/${pebbleApp.id}`, { name: "Rocky" })).status, 200);
  assert.equal(await named(ana, mochi), "rocky");
  pebbleApp.username = "Rocky Road";
  assert.equal((await call(ana, "POST", `/api/apps/${pebbleApp.id}/refresh`)).status, 200);
  assert.equal(await named(ana, mochi), "rocky-road");
  pebbleApp.username = "Dicey Bot";
  assert.equal((await call(ana, "PUT", `/api/apps/${pebbleApp.id}/token`, { token: pebbleApp.token })).status, 200);
  assert.equal(await named(ana, mochi), "dicey-bot-2");
  pebbleApp.username = "Stone Cold";
  assert.equal((await call(ana, "POST", "/api/apps", { token: pebbleApp.token })).status, 200);
  assert.equal(await named(ana, mochi), "stone-cold");
  assert.deepEqual(code(await call(ana, "POST", "/api/bots", { name: "stone-cold", description: "x" })), [409, "name_taken"]);
  // A later part of a profile edit failing (its description) doesn't keep the bot from following the name Discord took.
  const working = discord.handler;
  discord.handler = async req => req.method === "PATCH" && req.path === "/applications/@me" ? { status: 400, body: { message: "Nope", code: 0 } } : working(req);
  assert.deepEqual(code(await call(ana, "PATCH", `/api/apps/${pebbleApp.id}`, { name: "Stone", description: "Rocks" })), [400, "discord"]);
  discord.handler = working;
  assert.equal(await named(ana, mochi), "stone");
  // An app that runs no bot renames nothing.
  const spare = apps.add({ username: "Spare" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: spare.token })).status, 200);
  assert.equal((await call(ana, "PATCH", `/api/apps/${spare.id}`, { name: "Pebble" })).status, 200);
  assert.equal(await named(ana, pebble), "pebbles");
  // Straight from one own app to another: it takes the new app's name, and the old app is free. Here the old app's
  // commands can't be removed: the move stands all the same, and the 502 says just that.
  const keeping = discord.handler;
  discord.handler = async req => req.path === `/applications/${pebbleApp.id}/commands` ? { status: 400, body: { message: "Nope", code: 0 } } : keeping(req);
  const switching = await call(ana, "PUT", `/api/bots/${mochi}/app`, { appId: spare.id });
  discord.handler = keeping;
  assert.deepEqual(code(switching), [502, "discord"]);
  assert.match(switching.body.error.message, /^The bot moved, with its commands where it is now, but its old Discord app's commands couldn't be removed .*Nope/);
  const switched = await call(ana, "GET", `/api/bots/${mochi}`);
  assert.deepEqual([switched.status, switched.body.name, switched.body.app?.id], [200, "pebble", spare.id]);
  assert.deepEqual([(await call(ana, "GET", `/api/apps/${pebbleApp.id}`)).body.botId, (await call(ana, "GET", `/api/apps/${spare.id}`)).body.botId], [null, mochi]);
  // Renaming a bot under its own app leaves the camel app's commands in its servers alone.
  const before = discord.requests.length;
  assert.equal((await call(ana, "PATCH", `/api/apps/${diceyApp.id}`, { name: "Dicey" })).status, 200);
  assert.equal(await named(ana, dice), "dicey");
  assert.deepEqual(discord.requests.slice(before).filter(request => request.path.startsWith(`/applications/${APP}/`)), []);
  assert.equal((await call(ana, "PATCH", `/api/apps/${diceyApp.id}`, { name: "Dicey Bot" })).status, 200);

  // Back on Camel's app a bot keeps its name, unless that collides in one of its servers (which says what to do).
  const clash = await call(ana, "PUT", `/api/bots/${dice}/app`, { appId: null });
  assert.deepEqual(code(clash), [409, "conflict"]);
  assert.match(clash.body.error.message, /already called "dicey-bot".*Rename its Discord app first.*or take it out of that server/);
  assert.equal((await call(ana, "GET", `/api/bots/${dice}`)).body.app.id, diceyApp.id);
  assert.equal((await call(bo, "PATCH", `/api/bots/${bosDicey}`, { name: "dice-2" })).status, 200);
  const back = await call(ana, "PUT", `/api/bots/${dice}/app`, { appId: null });
  assert.deepEqual([back.status, back.body.name, back.body.app], [200, "dicey-bot", null]);
  assert.equal((await call(ana, "PATCH", `/api/bots/${dice}`, { name: "dicey" })).body.name, "dicey");
});

test("known names (a popular bot's, Discord's, camel's own): refused when new; a bot that has one keeps it", { timeout: 60_000 }, async t => {
  const { apps, db, call, create, ana } = await appsNode(t);
  const refusal = async (answer: Promise<{ status: number; body: any }>) => { const { status, body } = await answer; return [status, body?.error?.code, body?.error?.message]; };

  // Made or renamed on the camel app: refused in plain words, with no copy of it suggested.
  assert.deepEqual(await refusal(call(ana, "POST", "/api/bots", { name: "MEE6", description: "x" })),
    [409, "known_name", "mee6 is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one."]);
  const dice = await create(ana, "dice");
  for (const name of ["carl-bot", "Carl Bot", "carlbot", "dyno-bot", "poketwo", "midjourney", "ticket_tool"]) {
    assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${dice}`, { name })), [409, "known_name"], name);
  }
  assert.deepEqual(await refusal(call(ana, "PATCH", `/api/bots/${dice}`, { name: "clyde" })),
    [409, "known_name", "clyde is a name Discord uses for itself. Pick another."]);
  assert.deepEqual(await refusal(call(ana, "POST", "/api/bots", { name: "camel-builder", description: "x" })), [409, "known_name", "camel-builder is a name Camel uses for itself. Pick another."]);
  assert.deepEqual(code(await call(ana, "POST", "/api/bots", { name: "camel", description: "x" })), [409, "known_name"]);
  // Only the whole name: a name with one in it is fine.
  for (const name of ["dynamo", "mudae-fan", "craigslist-helper", "carl"]) assert.equal((await call(ana, "PATCH", `/api/bots/${dice}`, { name })).status, 200, name);

  // A bot that has one already (named before the list had it) keeps working: changed, and added to a server, as before.
  await db.query("update discord_bots set name = 'dyno' where bot = $1", [dice]);
  assert.equal((await call(ana, "PATCH", `/api/bots/${dice}`, { name: "dyno", description: "Still dyno" })).status, 200);
  assert.equal((await call(ana, "POST", `/api/bots/${dice}/bindings`, { guildId: GUILD, channelId: CHANNEL })).status, 201);
  assert.deepEqual([(await call(ana, "GET", `/api/bots/${dice}`)).body.name, (await call(ana, "GET", `/api/bots/${dice}`)).body.description], ["dyno", "Still dyno"]);
  // Written another way, it's the same name: kept. Another known one isn't.
  assert.equal((await call(ana, "PATCH", `/api/bots/${dice}`, { name: "Dyno_" })).body.name, "dyno_");
  assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${dice}`, { name: "wick" })), [409, "known_name"]);

  // Its own app: connecting one keeps the name it has on Discord, and so does saving it; a new name that's known is
  // refused before Discord is asked.
  const arcane = apps.add({ username: "Arcane" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: arcane.token })).status, 200);
  assert.equal((await call(ana, "PATCH", `/api/apps/${arcane.id}`, { name: "Arcane", description: "Levels" })).status, 200);
  // The same name written another way stays too (camel-builder sends a bot's name lowercase).
  assert.equal((await call(ana, "PATCH", `/api/apps/${arcane.id}`, { name: "arcane", description: "Levels up" })).status, 200);
  assert.deepEqual(await refusal(call(ana, "PATCH", `/api/apps/${arcane.id}`, { name: "Dank Memer" })),
    [400, "known_name", "Dank Memer is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one."]);
  assert.equal(arcane.username, "arcane");
  // A bot under it takes its name; back on the camel app that would be its command there, so it waits for a new one,
  // and says how to get one.
  const pebble = await create(ana, "pebble");
  assert.equal((await call(ana, "PUT", `/api/bots/${pebble}/app`, { appId: arcane.id })).body.name, "arcane");
  const back = await call(ana, "PUT", `/api/bots/${pebble}/app`, { appId: null });
  assert.deepEqual(code(back), [409, "known_name"]);
  assert.equal(back.body.error.message, "arcane is a well-known bot's name, so Camel's app can't use it. Rename your bot in Settings first. That renames your Discord app too.");
  // Its app deleted on Discord, it can't be renamed: removing the app is the way, with the button's name.
  await db.query("update discord_apps set status = 'deleted' where application_id = $1", [arcane.id]);
  assert.equal((await call(ana, "PUT", `/api/bots/${pebble}/app`, { appId: null })).body.error.message,
    "Your Discord app was deleted. Click Remove app on your bot's page to move it back to Camel's app. arcane is a well-known bot's name, so your bot gets a new one, which you can change in Settings.");
  await db.query("update discord_apps set status = 'ready' where application_id = $1", [arcane.id]);
  assert.equal((await call(ana, "PATCH", `/api/apps/${arcane.id}`, { name: "Arcana" })).status, 200);
  const moved = await call(ana, "PUT", `/api/bots/${pebble}/app`, { appId: null });
  assert.deepEqual([moved.status, moved.body.name, moved.body.app], [200, "arcana", null]);

  // Removing an app whose name is a known one (connecting isn't checked: Discord has the name already): its bot goes
  // back to the camel app named after what it does, never as the known bot.
  const mee6 = apps.add({ username: "MEE6" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: mee6.token })).status, 200);
  const levels = await call(ana, "POST", "/api/bots", { appId: mee6.id, description: "Levels up chatty members" });
  assert.deepEqual([levels.status, levels.body.name], [201, "mee6"]);
  assert.equal((await call(ana, "DELETE", `/api/apps/${mee6.id}`)).status, 204);
  const after = (await call(ana, "GET", `/api/bots/${levels.body.id}`)).body;
  assert.deepEqual([after.name, after.app], ["levels-chatty", null]);
});

test("a bot created under its own app: named after it, there from the start, never on the camel app", { timeout: 60_000 }, async t => {
  const { node, discord, apps, db, call, create, ana, bo } = await appsNode(t);
  const pebble = apps.add({ username: "Pebble" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: pebble.token })).status, 200);
  const make = (cookie: string, json: Record<string, unknown>) => call(cookie, "POST", "/api/bots", { description: "Skips stones", ...json });
  const named = async (bot: string) => (await call(ana, "GET", `/api/bots/${bot}`)).body.name;

  // Exactly one of a name (on the camel app) and an app.
  for (const json of [{}, { name: "rocky", appId: pebble.id }, { appId: "pebble" }]) assert.deepEqual(code(await make(ana, json)), [400, "invalid_request"], JSON.stringify(json));
  // Only the user's own apps, with a working token, and running no other bot.
  assert.deepEqual(code(await make(bo, { appId: pebble.id })), [404, "not_found"]);
  assert.deepEqual(code(await make(ana, { appId: "700000000000009999" })), [404, "not_found"]);
  await db.query("update discord_apps set status = 'needs_token' where application_id = $1", [pebble.id]);
  assert.deepEqual(code(await make(ana, { appId: pebble.id })), [409, "app_unavailable"]);
  await db.query("update discord_apps set status = 'ready' where application_id = $1", [pebble.id]);
  const bots = async () => (await call(ana, "GET", "/api/bots")).body.map((bot: { name: string }) => bot.name).sort();
  assert.deepEqual(await bots(), []);

  // When Discord won't take the app's commands for it: 502, and nothing of it is left (no row, no profile),
  // with the app free. A move onto the app is refused the same way.
  const rows = async () => (await db.query("select (select count(*) from app_bots)::int as bots, (select count(*) from discord_bots)::int as profiles")).rows[0];
  const working = discord.handler;
  discord.handler = async req => req.path === `/applications/${pebble.id}/commands` ? { status: 400, body: { message: "Nope", code: 0 } } : working(req);
  const refused = await make(ana, { appId: pebble.id });
  assert.deepEqual(code(refused), [502, "discord"]);
  assert.match(refused.body.error.message, /Nope/);
  assert.deepEqual(await rows(), { bots: 0, profiles: 0 });
  assert.equal((await call(ana, "GET", `/api/apps/${pebble.id}`)).body.botId, null);
  const rocky = await create(ana, "rocky");
  await node.directory.setManifest(rocky, { commands: [{ name: "roll", description: "Roll a die" }] });
  assert.deepEqual(code(await call(ana, "PUT", `/api/bots/${rocky}/app`, { appId: pebble.id })), [502, "discord"]);
  // The move itself stands (it already has the app's name); moving it there again, once Discord takes the commands,
  // syncs them.
  assert.deepEqual([(await call(ana, "GET", `/api/bots/${rocky}`)).body.app?.id, await named(rocky), pebble.commands], [pebble.id, "pebble", []]);
  discord.handler = working;
  const retried = await call(ana, "PUT", `/api/bots/${rocky}/app`, { appId: pebble.id });
  assert.deepEqual([retried.status, retried.body.name, pebble.commands.map(command => command.name)], [200, "pebble", ["roll"]]);
  assert.equal((await call(ana, "PUT", `/api/bots/${rocky}/app`, { appId: null })).status, 200);
  assert.deepEqual(pebble.commands, []);
  // A released manifest its app can't take: 422 manifest_invalid (moving it again won't help), which still says that
  // the bot moved.
  await node.directory.setManifest(rocky, { commands: [{ name: "Bad Name", description: "Roll a die" }] });
  const unsynced = await call(ana, "PUT", `/api/bots/${rocky}/app`, { appId: pebble.id });
  assert.deepEqual(code(unsynced), [422, "manifest_invalid"]);
  assert.match(unsynced.body.error.message, /^The bot moved, but its Discord app didn't take its commands: .*lowercase/);
  assert.equal((await call(ana, "GET", `/api/bots/${rocky}`)).body.app?.id, pebble.id);
  assert.equal((await call(ana, "DELETE", `/api/bots/${rocky}`)).status, 204);
  assert.deepEqual(await bots(), []);

  // Named after the app (numbered when the user has a bot by that name), with its emoji. Every version of its profile
  // (a trigger logs them) is under the app: it never is the camel app's, which never registers anything for it.
  await create(ana, "pebble");
  await db.query("create table profile_log (bot text, app text)");
  await db.query("create function log_profile() returns trigger language plpgsql as $$ begin insert into profile_log values (new.bot, new.app); return new; end $$");
  await db.query("create trigger log_profile after insert or update on discord_bots for each row execute function log_profile()");
  const before = discord.requests.length;
  const created = await make(ana, { appId: pebble.id, avatarEmoji: "🪨" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual({ ...created.body, id: undefined, updatedAt: undefined }, {
    id: undefined, name: "pebble-2", description: "Skips stones", avatarEmoji: "🪨", avatarColor: null, picture: null, status: "draft", releasedVersion: null, draftChanged: true,
    lastActivityAt: null, usesLast24h: 0, bindings: [], notAddedChannels: [], pausedSchedules: [], app: { id: pebble.id, name: "Pebble", avatarUrl: null, status: "ready", oneScreenInstall: false, messages: "connecting", activity: { on: false, seen: false, clientSecret: false } }, chatsInDms: false, voice: "rachel", updatedAt: undefined,
  });
  // Its owner's checklist for showing it inside Discord: each step on its own (entry point, seen, client secret).
  const checklist = async () => (await call(ana, "GET", `/api/bots/${created.body.id}`)).body.app.activity;
  assert.deepEqual(await checklist(), { on: false, seen: false, clientSecret: false });
  await db.query("update discord_apps set entry_point_command = 'launch' where application_id = $1", [pebble.id]);
  assert.deepEqual(await checklist(), { on: true, seen: false, clientSecret: false });
  await db.query("update discord_apps set activity_seen_at = now() where application_id = $1", [pebble.id]);
  assert.deepEqual(await checklist(), { on: true, seen: true, clientSecret: false });
  await db.query("update discord_apps set client_secret = 'x' where application_id = $1", [pebble.id]);
  assert.deepEqual(await checklist(), { on: true, seen: true, clientSecret: true });
  await db.query("update discord_apps set entry_point_command = null, activity_seen_at = null, client_secret = null where application_id = $1", [pebble.id]);
  const logged = (await db.query("select app from profile_log where bot = $1", [created.body.id])).rows.map(row => row.app);
  assert.ok(logged.length > 0 && logged.every(app => app === pebble.id), JSON.stringify(logged));
  assert.deepEqual(discord.requests.slice(before).filter(request => request.path.startsWith(`/applications/${APP}/`)), []);
  assert.equal((await node.directory.bot(created.body.id))!.app, pebble.id);
  assert.equal((await call(ana, "GET", `/api/apps/${pebble.id}`)).body.botId, created.body.id);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${created.body.id}/files`)).body.map((file: { path: string }) => file.path), ["bot.ts"]);
  // An app runs one bot, even when two are made for it at once.
  assert.deepEqual(code(await make(ana, { appId: pebble.id })), [409, "conflict"]);
  const twin = apps.add({ username: "Twin" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: twin.token })).status, 200);
  const both = await Promise.all([make(ana, { appId: twin.id }), make(ana, { appId: twin.id })]);
  assert.deepEqual(both.map(code).sort(), [[201, undefined], [409, "conflict"]]);
  assert.equal((await db.query("select count(*)::int as n from discord_bots where app = $1", [twin.id])).rows[0].n, 1);
  // A bot on the camel app can be given its emoji when it is made too.
  assert.equal((await make(ana, { name: "pip", avatarEmoji: "🪨" })).body.avatarEmoji, "🪨");
  assert.deepEqual(await bots(), ["pebble", "pebble-2", "pip", "twin"]);
  assert.deepEqual(await rows(), { bots: 4, profiles: 4 });

  // Without bring-your-own apps on the server: 503, and bots on the camel app as before.
  const off = await appsNode(t, { apps: false });
  assert.deepEqual(code(await off.call(off.ana, "POST", "/api/bots", { appId: pebble.id, description: "x" })), [503, "apps_unavailable"]);
  await off.create(off.ana, "mochi");
});

test("the web lets a server's owner, an Administrator or Manage Server add bots there, as Discord's guild list says; not Manage Channels alone", { timeout: 60_000 }, async t => {
  // Discord's guild list has a user's own permissions in a server (their roles'), not expanded: Administrator brings no
  // other bit along, and an owner's needn't have either (36953089 is Discord's own example of an owner's).
  const everyone = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.READ_MESSAGE_HISTORY;
  const member = { ana: { owner: true, permissions: 36953089n }, bo: { owner: false, permissions: Permissions.ADMINISTRATOR | everyone } };
  const { db, call, create, ana, bo } = await appsNode(t, { member: user => member[user] });
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true)", [GUILD]);
  /** Whether the server is in the user's list, and how its channels' list answers them. */
  const manages = async (cookie: string) => [
    (await call(cookie, "GET", "/api/guilds")).body.some((guild: { id: string }) => guild.id === GUILD),
    (await call(cookie, "GET", `/api/guilds/${GUILD}/channels`)).status,
  ];

  // An Administrator who doesn't own the server: it's listed, with its channels, and their bot goes in one.
  assert.deepEqual(await manages(bo), [true, 200]);
  const bot = await create(bo, "mochi");
  const bound = await call(bo, "POST", `/api/bots/${bot}/bindings`, { guildId: GUILD, channelId: CHANNEL });
  assert.equal(bound.status, 201, JSON.stringify(bound.body));
  assert.deepEqual(bound.body.bindings, [{ guildId: GUILD, guildName: "Test server", channelId: CHANNEL, channelName: "general", camelInstalled: true }]);
  // Its owner, though neither bit is set for them; Manage Server.
  assert.deepEqual(await manages(ana), [true, 200]);
  member.bo = { owner: false, permissions: Permissions.MANAGE_GUILD | everyone };
  assert.deepEqual(await manages(bo), [true, 200]);

  // Manage Channels alone isn't enough here (it is for /camel add, in that channel): not listed, and refused.
  member.bo = { owner: false, permissions: Permissions.MANAGE_CHANNELS | everyone };
  assert.deepEqual(await manages(bo), [false, 403]);
  const refused = await call(bo, "POST", `/api/bots/${bot}/bindings`, { guildId: GUILD, channelId: CHANNEL });
  assert.deepEqual([...code(refused), refused.body.error.message], [403, "not_a_manager", "You need Manage Server or Administrator in that server"]);
  // Its bot still says camel is in that server, which the person's list leaves out now (as for one put there with
  // /camel add); and when camel leaves it.
  const camelIn = async () => (await call(bo, "GET", `/api/bots/${bot}`)).body.bindings.map((binding: { camelInstalled: boolean }) => binding.camelInstalled);
  assert.deepEqual(await camelIn(), [true]);
  await db.query("update discord_guilds set installed = false where guild = $1", [GUILD]);
  assert.deepEqual(await camelIn(), [false]);
  // A server camel never joined has no row at all (a bot under its own app can be bound there).
  await db.query("delete from discord_guilds where guild = $1", [GUILD]);
  assert.deepEqual(await camelIn(), [false]);
});

test("a bot's chatsInDms: whether people can talk to it in their DMs with camelBot now, as their DMs are routed (BotDirectory.dmChats)", { timeout: 60_000 }, async t => {
  const { node, apps, db, call, create, ana } = await appsNode(t);
  const bot = await create(ana, "aria");
  const chats = async () => {
    const one = (await call(ana, "GET", `/api/bots/${bot}`)).body.chatsInDms;
    const listed = (await call(ana, "GET", "/api/bots")).body.find((entry: { id: string }) => entry.id === bot).chatsInDms;
    assert.equal(listed, one, "the list says the same");
    assert.equal(one, await node.directory.dmChats(bot), "as DMs reach it");
    return one;
  };
  const release = async (handlers: string[]) => {
    await db.query("insert into bot_versions (bot, version, script, manifest, handlers) values ($1, 1, '', '{}', $2) on conflict (bot, version) do update set handlers = excluded.handlers", [bot, handlers]);
    await db.query("insert into bot_releases (bot, version) values ($1, 1) on conflict (bot) do nothing", [bot]);
  };
  // A draft: never released.
  assert.equal(await chats(), false);
  await node.directory.setManifest(bot, { dmChat: true });
  await release(["message"]);
  assert.equal(await chats(), true);
  await release(["command"]);
  assert.equal(await chats(), false, "no message handler");
  await release(["message", "command"]);
  // Paused by its owner, and back.
  assert.equal((await call(ana, "PATCH", `/api/bots/${bot}`, { paused: true })).body.chatsInDms, false);
  assert.equal((await call(ana, "PATCH", `/api/bots/${bot}`, { paused: false })).body.chatsInDms, true);
  // Its manifest leaves dmChat out: as migrations/111 carried it over; set, the manifest's wins.
  await node.directory.setManifest(bot, {});
  assert.equal(await chats(), false);
  await db.query("update discord_bots set dm_chat_carried = true where bot = $1", [bot]);
  assert.equal(await chats(), true, "carried over");
  await node.directory.setManifest(bot, { dmChat: false });
  assert.equal(await chats(), false, "its maker turned it off");
  // Under its own app: never, as its DMs are its own app's.
  await node.directory.setManifest(bot, { dmChat: true });
  const app = apps.add({ username: "Aria" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: app.token })).status, 200);
  const moved = await call(ana, "PUT", `/api/bots/${bot}/app`, { appId: app.id });
  assert.deepEqual([moved.status, moved.body.app?.id, moved.body.chatsInDms], [200, app.id, false], JSON.stringify(moved.body));
  assert.equal(await chats(), false);
});

test("a bot's Last used and uses count real use: not what it ignored, a failed message, or its AI's work; commands and events from before that was recorded do", { timeout: 60_000 }, async t => {
  const { db, call, create, ana } = await appsNode(t);
  const bot = await create(ana, "mochi");
  const got = async () => (await call(ana, "GET", `/api/bots/${bot}`)).body;
  const lastUsed = async () => (await got()).lastActivityAt;
  const now = Date.now();
  const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);
  /** An event as the dispatcher records it: `acted` null for one recorded before what bots did was (migrations/063). */
  const record = (minutes: number, kind: string, acted: boolean | null, ok = true) => db.query(
    "insert into bot_events (bot, version, kind, ok, wall_ms, node, acted, at) values ($1, 1, $2, $3, 5, 'n', $4, $5)", [bot, kind, ok, acted, minutesAgo(minutes)]);
  assert.equal(await lastUsed(), null);
  // A use more than a day ago: Last used, but not one of the last 24 hours'.
  await record(25 * 60, "command", false);
  assert.deepEqual([await lastUsed(), (await got()).usesLast24h], [minutesAgo(25 * 60).toISOString(), 0]);

  // Before acted was recorded: counts as it always did, so an older bot doesn't look never used.
  await record(60, "message", null);
  assert.equal(await lastUsed(), minutesAgo(60).toISOString());
  // Messages, reactions, member joins and schedules it ran on and did nothing visible for aren't use.
  await record(55, "message", false);
  await record(54, "reaction", false);
  await record(53, "member", false);
  await record(52, "schedule", false);
  assert.equal(await lastUsed(), minutesAgo(60).toISOString());
  // A command or a button always is, whatever it did; a message is once the bot did something people see.
  await record(50, "command", false);
  assert.equal(await lastUsed(), minutesAgo(50).toISOString());
  await record(45, "message", true);
  assert.equal(await lastUsed(), minutesAgo(45).toISOString());
  await record(40, "interaction", false);
  assert.equal(await lastUsed(), minutesAgo(40).toISOString());
  // Its AI's work (an agent turn's end, a tool call) isn't another use: the message or command that started the turn
  // counted already, so one question counts once.
  await record(35, "agent", false);
  await record(34, "tool", true);
  assert.equal(await lastUsed(), minutesAgo(40).toISOString());
  // A message, reaction, member join, schedule or AI turn that failed isn't, whatever it did: a bot that crashes on
  // every message doesn't look used.
  const failed = [[33, "message", false], [32, "message", true], [31, "reaction", false], [30, "member", false], [29, "schedule", false], [28, "agent", false], [27, "tool", true]] as const;
  for (const [minutes, kind, acted] of failed) await record(minutes, kind, acted, false);
  assert.equal(await lastUsed(), minutesAgo(40).toISOString());
  // A command or interaction that failed is: someone chose to use the bot. So is a failure from before acted was.
  await record(20, "command", false, false);
  assert.equal(await lastUsed(), minutesAgo(20).toISOString());
  await record(15, "interaction", false, false);
  assert.equal(await lastUsed(), minutesAgo(15).toISOString());
  await record(10, "message", null, false);
  assert.equal(await lastUsed(), minutesAgo(10).toISOString());
  await record(1, "message", false);
  assert.equal(await lastUsed(), minutesAgo(10).toISOString());
  // The last 24 hours' uses, by the same rule: the message from before acted was, the command, the message it replied
  // to, the button, and the failed command, button and old message.
  assert.equal((await got()).usesLast24h, 7);
  // The bot list says the same.
  const listed = (await call(ana, "GET", "/api/bots")).body.find((entry: { id: string }) => entry.id === bot);
  assert.deepEqual([listed.lastActivityAt, listed.usesLast24h], [minutesAgo(10).toISOString(), 7]);

  // Activity has every event, each saying whether the bot ignored it, for the page to hide them unless asked: only
  // what it ran on and let be, never a failure, which shows as a problem.
  type Row = { kind: string; ok: boolean; ignored: boolean; used: boolean; at: string };
  const events: Row[] = (await call(ana, "GET", `/api/bots/${bot}/events`)).body.items;
  assert.equal(events.length, 22);
  assert.deepEqual(events.filter(event => event.ignored).map(event => [event.kind, event.ok]), [["message", true], ["schedule", true], ["member", true], ["reaction", true], ["message", true]]);
  assert.deepEqual(events.filter(event => !event.ok).map(event => event.ignored), Array(10).fill(false));
  // And whether each was a use, by the rule Last used reads: its newest use is Last used; of the failures, only the
  // command, the interaction and the one from before acted was; not its AI's work.
  assert.equal(events.find(event => event.used)?.at, minutesAgo(10).toISOString());
  assert.deepEqual(events.filter(event => !event.ok && event.used).map(event => event.kind), ["message", "interaction", "command"]);
  assert.deepEqual(events.filter(event => event.kind === "agent" || event.kind === "tool").map(event => event.used), [false, false, false, false]);
  assert.equal(events.filter(event => event.used).length, 8);

  // Its 60 newest events ignored (people chatting): it was still used 10 minutes ago, 7 times in the day. Every event
  // fills a page of 50 with them; ?ignored=hide leaves them out, so a page holds only what Activity shows, and says
  // some were left out.
  for (let index = 0; index < 60; index++) await record(0.9 - index / 100, "message", false);
  assert.deepEqual([await lastUsed(), (await got()).usesLast24h], [minutesAgo(10).toISOString(), 7]);
  const everything = (await call(ana, "GET", `/api/bots/${bot}/events`)).body;
  assert.deepEqual([everything.items.length, everything.items.every((event: Row) => event.ignored), everything.hidden], [50, true, undefined]);
  const shown = (await call(ana, "GET", `/api/bots/${bot}/events?ignored=hide`)).body;
  assert.deepEqual([shown.items.length, shown.items.some((event: Row) => event.ignored), shown.items[0].at, shown.nextCursor, shown.hidden], [17, false, minutesAgo(10).toISOString(), null, true]);
  const older = (await call(ana, "GET", `/api/bots/${bot}/events?ignored=hide&cursor=${everything.nextCursor}`)).body;
  assert.deepEqual([older.items.length, older.hidden], [17, true]);
  // A bot that ignored nothing: nothing left out.
  const dice = await create(ana, "dice");
  await db.query("insert into bot_events (bot, version, kind, ok, wall_ms, node, acted) values ($1, 1, 'command', true, 5, 'n', true)", [dice]);
  const diceShown = (await call(ana, "GET", `/api/bots/${dice}/events?ignored=hide`)).body;
  assert.deepEqual([diceShown.items.length, diceShown.hidden], [1, false]);

  // Quiet work is use too (migrations/065): a message it posted nothing for but saved (an XP count) moves Last used and
  // counts in the day's uses, and Activity shows it, as a use; one it neither answered nor saved stays ignored.
  const quietly = (minutes: number, worked: boolean) => db.query(
    "insert into bot_events (bot, version, kind, ok, wall_ms, node, acted, worked, at) values ($1, 1, 'message', true, 5, 'n', false, $2, $3)", [bot, worked, minutesAgo(minutes)]);
  await quietly(0.5, false);
  assert.deepEqual([await lastUsed(), (await got()).usesLast24h], [minutesAgo(10).toISOString(), 7]);
  await quietly(0.4, true);
  assert.deepEqual([await lastUsed(), (await got()).usesLast24h], [minutesAgo(0.4).toISOString(), 8]);
  const quiet = (await call(ana, "GET", `/api/bots/${bot}/events?ignored=hide`)).body.items[0];
  assert.deepEqual([quiet.at, quiet.kind, quiet.ignored, quiet.used], [minutesAgo(0.4).toISOString(), "message", false, true]);
});

test("inbound webhooks: owner controls, live delivery, private payloads and isolated preview", { timeout: 60_000 }, async t => {
  const webhookPool = new V8Exec({ prespawn: 0 });
  t.after(() => webhookPool.close());
  const { node, db, call, create, ana, bo, sourceRuntime } = await appsNode(t);
  const bot = await create(ana, "hook-bot");
  const prefix = `/api/bots/${bot}/webhooks`;
  assert.equal((await call(bo, "GET", prefix)).status, 404);
  assert.equal((await call(bo, "POST", prefix, { name: "github" })).status, 404);
  const made = await call(ana, "POST", prefix, { name: "github" });
  assert.equal(made.status, 200);
  const path = new URL(made.body.url).pathname;
  assert.equal((await fetch(node.url + path, { method: "POST", body: "{}" })).status, 410);
  const bundled = await import("../src/runtime/index.ts").then(m => m.bundleBot({ "bot.ts": `
    export const manifest = { webhooks: [{name: "github"}] };
    export default { async webhook(e, ctx) {
      const old = await ctx.kv.get("count") || 0;
      await ctx.kv.set("count", old + 1);
      if (e.body !== "private-payload") throw new Error("wrong payload");
    } };
  ` }, "bot.ts", { pool: webhookPool }));
  const stored = await node.versions.create(bot, bundled.script, bundled.manifest, { handlers: bundled.handlers });
  await node.release(bot, stored.version);
  assert.equal((await call(ana, "GET", prefix)).body[0].url, made.body.url);
  const sent = await fetch(node.url + path, { method: "POST", body: "private-payload", headers: { "x-test-signature": "private-signature" } });
  assert.equal(sent.status, 202);
  for (let i = 0; i < 100; i++) {
    if ((await db.query("select 1 from bot_events where bot=$1 and kind='webhook' and ok", [bot])).rowCount) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await db.query("select 1 from bot_events where bot=$1 and kind='webhook' and ok", [bot])).rowCount, 1);
  // The owner can fire the same handler in isolated test data, without touching live URLs.
  const { Drafts } = await import("../src/api/drafts.ts");
  const drafts = new Drafts(db, sourceRuntime, id => draftKey("https://bots.example", id));
  const snapshot = await drafts.pinRelease(bot, stored.version, { "bot.ts": `
    export default { async webhook(e, ctx) {
      await ctx.kv.set("only-preview", true);
      ctx.log(e.name + ":" + e.body);
      try { await ctx.webhooks.rotate(e.name); } catch (error) { ctx.log(error.message); }
    } };
  ` });
  await drafts.restore(bot, snapshot);
  await db.query("update app_bots set saved_snapshot=$2 where bot=$1", [bot, snapshot]);
  const preview = await call(ana, "POST", `/api/bots/${bot}/preview`, { kind: "webhook", webhook: "github", content: "preview-body" });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.outcome.ok, true, preview.body.outcome.error);
  assert.ok(preview.body.outcome.logs.some((line: { message: string }) => line.message === "github:preview-body"));
  assert.ok(preview.body.outcome.logs.some((line: { message: string }) => line.message.includes("not available in preview")));
  assert.deepEqual(preview.body.request, { kind: "webhook", webhook: "github" });
  assert.equal((await call(ana, "GET", prefix)).body[0].url, made.body.url);
  const samples = JSON.stringify((await db.query("select payload from bot_event_payloads where bot=$1", [bot])).rows);
  assert.ok(!samples.includes("private-payload"));
  assert.ok(!samples.includes("private-signature"));
  assert.equal((await call(bo, "POST", `${prefix}/github/rotate`)).status, 404);
  const rotated = await call(ana, "POST", `${prefix}/github/rotate`);
  assert.notEqual(rotated.body.url, made.body.url);
  assert.equal((await fetch(node.url + path, { method: "POST", body: "{}" })).status, 404);
  assert.equal((await call(ana, "PATCH", `/api/bots/${bot}`, { paused: true })).status, 200);
  assert.equal((await fetch(node.url + new URL(rotated.body.url).pathname, { method: "POST", body: "{}" })).status, 503);
});

test("bot configuration: owner controls, durable notification failure, live snapshots and isolated preview values", { skip, timeout: 60_000 }, async t => {
  const { node, call, create, ana, bo, db, sourceRuntime } = await appsNode(t);
  const bot = await create(ana, "configurable");
  const files = { "bot.ts": `
    export const manifest = { config: {
      enabled: { type: "boolean", label: "Enabled", default: true },
      greeting: { type: "text", label: "Greeting", default: "hello" },
      count: { type: "number", label: "Count", default: 2, min: 1, max: 10 }
    } };
    export default {
      message(event, ctx) { ctx.log(ctx.config.greeting); },
      configChanged(event, ctx) {
        ctx.log("changed:" + ctx.config.greeting);
        throw new Error("notification failed");
      }
    };
  ` };
  const configPool = new V8Exec({ prespawn: 0 });
  t.after(() => configPool.close());
  const built = await import("../src/runtime/index.ts").then(m => m.bundleBot(files, "bot.ts", { pool: configPool }));
  const version = await node.versions.create(bot, built.script, built.manifest, { handlers: built.handlers });
  await node.release(bot, version.version);
  const { Drafts } = await import("../src/api/drafts.ts");
  const drafts = new Drafts(db, sourceRuntime, id => draftKey("https://bots.example", id));
  const snapshot = await drafts.pinRelease(bot, version.version, files);
  await drafts.restore(bot, snapshot);
  await db.query("update app_bots set saved_snapshot=$2 where bot=$1", [bot, snapshot]);
  const path = `/api/bots/${bot}/config`;
  const live = await call(ana, "GET", path);
  assert.equal(live.status, 200);
  assert.equal(live.body.values.greeting, "hello");
  for (const method of ["GET", "PATCH"]) assert.equal((await call(bo, method, path, method === "PATCH" ? { values: { enabled: false }, revision: 0, schemaVersion: String(version.version) } : undefined)).status, 404);
  const invalid = await call(ana, "PATCH", path, { revision: live.body.revision, schemaVersion: live.body.schemaVersion, values: { count: 0 } });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error.message, /count.*at least 1/);
  const patch = { revision: live.body.revision, schemaVersion: live.body.schemaVersion, values: { greeting: "live value" } };
  const changed = await call(ana, "PATCH", path, patch);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.values.greeting, "live value");
  assert.equal((await call(ana, "PATCH", path, patch)).status, 409);
  for (let i = 0; i < 150; i++) {
    if ((await db.query("select 1 from bot_events where bot=$1 and kind='configChanged'", [bot])).rowCount) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const { rows: events } = await db.query("select ok from bot_events where bot=$1 and kind='configChanged'", [bot]);
  assert.deepEqual(events.map(row => row.ok), [false], "notification ran once and failed");
  assert.equal((await call(ana, "GET", path)).body.values.greeting, "live value", "failure does not undo settings");
  assert.equal((await db.query("select version from bot_releases where bot=$1", [bot])).rows[0].version, version.version, "edit needs no release");
  const run = await node.dispatcher.dispatch({ kind: "message", bot, guild: GUILD, channel: CHANNEL, user: { id: USERS.ana.id, name: "Ana" }, at: Date.now(), message: { id: "config-message", content: "hello", mentionsBot: true } });
  assert.equal(run.ran, true);
  assert.ok((await db.query("select message from bot_logs where bot=$1", [bot])).rows.some(row => row.message === "live value"));
  const preview = await call(ana, "GET", `${path}?preview=true`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.values.greeting, "hello");
  const previewSaved = await call(ana, "PATCH", `${path}?preview=true`, { revision: 0, schemaVersion: preview.body.schemaVersion, values: { greeting: "preview value" } });
  assert.equal(previewSaved.status, 200, JSON.stringify(previewSaved.body));
  const previewRun = await call(ana, "POST", `/api/bots/${bot}/preview`, { kind: "message", content: "hello" });
  assert.equal(previewRun.body.outcome.ok, true, JSON.stringify(previewRun.body));
  assert.ok(previewRun.body.outcome.logs.some((line: { message: string }) => line.message === "preview value"));
  assert.equal((await call(ana, "GET", path)).body.values.greeting, "live value");
  assert.equal((await db.query("select count(*)::int n from bot_config_audit where bot=$1", [bot])).rows[0].n, 2);
  const reset = await call(ana, "DELETE", `/api/bots/${bot}/preview`);
  assert.equal(reset.status, 204);
  const freshPreview = await call(ana, "GET", `${path}?preview=true`);
  assert.equal(freshPreview.body.values.greeting, "hello");
  assert.notEqual(freshPreview.body.schemaVersion, preview.body.schemaVersion, "a reset must invalidate a form even when code and revision zero match");
  const stalePreview = await call(ana, "PATCH", `${path}?preview=true`, { revision: 0, schemaVersion: preview.body.schemaVersion, values: { greeting: "stale form" } });
  assert.deepEqual(code(stalePreview), [409, "config_conflict"]);
  assert.equal((await call(ana, "GET", `${path}?preview=true`)).body.values.greeting, "hello");
  const retyped = await import("../src/runtime/index.ts").then(m => m.bundleBot({ "bot.ts": files["bot.ts"].replace('type: "text", label: "Greeting", default: "hello"', 'type: "number", label: "Greeting", default: 7') }, "bot.ts", { pool: configPool }));
  const next = await node.versions.create(bot, retyped.script, retyped.manifest, { handlers: retyped.handlers });
  await node.release(bot, next.version);
  const fallback = await call(ana, "GET", path);
  assert.equal(fallback.body.values.greeting, 7);
  assert.deepEqual(fallback.body.resetKeys, ["greeting"]);
  assert.equal((await call(ana, "PATCH", path, { revision: changed.body.revision, schemaVersion: changed.body.schemaVersion, values: { enabled: false } })).status, 409);
  await node.release(bot, version.version);
  assert.equal((await call(ana, "GET", path)).body.values.greeting, "live value", "returning to a compatible schema restores the override");
});

test("preview configuration refuses a save whose draft changed before it, and a draft camelRun can't read is a 503", { skip, timeout: 30_000 }, async t => {
  const { camelRun, call, create, ana, db, sourceRuntime } = await appsNode(t);
  const bot = await create(ana, "config-stale-draft");
  const { Drafts } = await import("../src/api/drafts.ts");
  const drafts = new Drafts(db, sourceRuntime, id => draftKey("https://bots.example", id));
  const volume = await drafts.volume(bot);
  const source = (maximum: number) => `export const manifest = { config: {
    count: { type: "number", label: "Count", default: 1, min: 0, max: ${maximum} }
  } }; export default { async message() {} };`;
  await volume.write("bot.ts", source(10));
  const path = `/api/bots/${bot}/config?preview=true`;
  const initial = await call(ana, "GET", path);
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  // The builder saves the draft between the person's form loading and its save: the form's schema is stale.
  await volume.write("bot.ts", source(5));
  const stale = await call(ana, "PATCH", path, { revision: 0, schemaVersion: initial.body.schemaVersion, values: { count: 4 } });
  assert.deepEqual(code(stale), [409, "config_conflict"]);
  // The schema the form sent is no longer the draft's: BotConfig.update's version check.
  assert.match(stale.body.error.message, /configuration or code changed/i);
  assert.equal((await db.query("select count(*)::int n from bot_config_audit where bot = $1", [bot])).rows[0].n, 0, "nothing is saved");
  // camelRun down while the save reads the draft: a 503 that says so (reach), not a 500.
  const current = await call(ana, "GET", path);
  assert.equal(current.status, 200, JSON.stringify(current.body));
  // Every attempt fails: the SDK retries a 5xx, so one fault (`fail`) would be retried into a successful save.
  camelRun.down("GET", /\/v1\/volumes\/vol_\w+\/files$/, 500);
  const unavailable = await call(ana, "PATCH", path, { revision: 0, schemaVersion: current.body.schemaVersion, values: { count: 4 } });
  camelRun.heal();
  assert.deepEqual([unavailable.status, unavailable.body.error.code], [503, "source_unavailable"]);
  assert.equal((await db.query("select count(*)::int n from bot_config_audit where bot = $1", [bot])).rows[0].n, 0, "nothing is saved");
  // Once camelRun answers again, the same form saves.
  const saved = await call(ana, "PATCH", path, { revision: 0, schemaVersion: current.body.schemaVersion, values: { count: 4 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.values.count, 4);
});

test("a preview draft too large to read is a 400 that says to fix the draft, not a raw 413", { skip, timeout: 30_000 }, async t => {
  const { camelRun, call, create, ana, db, sourceRuntime } = await appsNode(t);
  const bot = await create(ana, "config-huge-draft");
  const { Drafts } = await import("../src/api/drafts.ts");
  const drafts = new Drafts(db, sourceRuntime, id => draftKey("https://bots.example", id));
  await (await drafts.volume(bot)).write("bot.ts", `export const manifest = { config: {
    count: { type: "number", label: "Count", default: 1, min: 0, max: 10 }
  } }; export default { async message() {} };`);
  const path = `/api/bots/${bot}/config?preview=true`;
  const initial = await call(ana, "GET", path);
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  // camelRun refuses the whole-draft read (413): Drafts.read makes that a draft with problems, so the save is the 400
  // that says to fix the draft (reach leaves a 4xx as it is).
  camelRun.fail("GET", /\/v1\/volumes\/vol_\w+\/files$/, 413);
  const refused = await call(ana, "PATCH", path, { revision: 0, schemaVersion: initial.body.schemaVersion, values: { count: 4 } });
  assert.deepEqual([refused.status, refused.body.error.code], [400, "invalid_request"]);
  assert.match(refused.body.error.message, /Fix the draft before configuring its preview/);
  assert.equal((await db.query("select count(*)::int n from bot_config_audit where bot = $1", [bot])).rows[0].n, 0, "nothing is saved");
  const saved = await call(ana, "PATCH", path, { revision: 0, schemaVersion: initial.body.schemaVersion, values: { count: 4 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
});

test("preview configuration reads the draft before its transaction, so no camelRun call runs under the bot lock", { skip, timeout: 30_000 }, async t => {
  const { node, camelRun, call, create, ana, db, sourceRuntime } = await appsNode(t, { databasePoolSize: 1 });
  const previousTimeout = node.db.options.connectionTimeoutMillis;
  node.db.options.connectionTimeoutMillis = 1_000;
  t.after(() => { node.db.options.connectionTimeoutMillis = previousTimeout; });
  const bot = await create(ana, "config-race");
  const { Drafts } = await import("../src/api/drafts.ts");
  const drafts = new Drafts(db, sourceRuntime, id => draftKey("https://bots.example", id));
  const volume = await drafts.volume(bot);
  await volume.write("bot.ts", `export const manifest = { config: {
    count: { type: "number", label: "Count", default: 1, min: 0, max: 10 }
  } }; export default { async message() {} };`);
  const path = `/api/bots/${bot}/config?preview=true`;
  const initial = await call(ana, "GET", path);
  assert.equal(initial.status, 200, JSON.stringify(initial.body));

  const lock = await db.connect();
  let saving: ReturnType<typeof call> | undefined;
  try {
    await lock.query("begin");
    await lock.query("select bot from app_bots where bot = $1 for no key update", [bot]);
    const { rows: [{ pid }] } = await lock.query("select pg_backend_pid() as pid");
    saving = call(ana, "PATCH", path, { revision: 0, schemaVersion: initial.body.schemaVersion, values: { count: 8 } });
    // Wait for this PATCH's actual database lock, not an arbitrary delay or another test's query.
    const deadline = Date.now() + 10_000;
    let waiting = false;
    while (!waiting && Date.now() < deadline) {
      waiting = (await db.query(`select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
        and query = 'select owner from app_bots where bot = $1 for no key update'`, [pid])).rowCount === 1;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(waiting, "the save must have read the draft and reached the bot lock");
    // Its draft is read before the lock is taken, so camelRun going away now doesn't reach the save: nothing it does
    // while holding the row (and a pool connection) is a network call. With one connection, a read under the lock
    // would deadlock instead.
    camelRun.down("GET", /\/v1\/volumes\/vol_\w+\/files$/);
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  const saved = await saving!;
  camelRun.heal();
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.values.count, 8);
  assert.equal((await db.query("select count(*)::int n from bot_config_audit where bot = $1", [bot])).rows[0].n, 1);
});

test("preview configuration rejects a server selection changed while its save waits for the bot lock", { skip, timeout: 30_000 }, async t => {
  const { node, discord, call, create, ana, db, sourceRuntime } = await appsNode(t);
  const bot = await create(ana, "config-copy-race");
  const original = discord.handler;
  discord.handler = async request => {
    const path = request.path.split("?")[0];
    if (path === "/users/@me" && request.headers.authorization === "Bot bot-token") return { body: { id: "500000000000000009" } };
    const match = path?.match(/^\/guilds\/(\d+)(.*)$/);
    if (match && [GUILD, OTHER_GUILD].includes(match[1]!)) {
      const [, guild, suffix] = match;
      if (!suffix) return { body: { id: guild, name: guild === GUILD ? "First" : "Second", owner_id: USERS.ana.id, icon: null } };
      if (suffix === "/channels") return { body: [] };
      if (suffix === "/roles") return { body: [{ id: guild, name: "@everyone", position: 0, permissions: "8" }] };
      if (suffix?.startsWith("/members/")) return { body: { roles: [guild] } };
    }
    return original(request);
  };
  for (const guild of [GUILD, OTHER_GUILD]) await node.directory.bind(bot, guild, [CHANNEL]);
  const { Drafts } = await import("../src/api/drafts.ts");
  const drafts = new Drafts(db, sourceRuntime, id => draftKey("https://bots.example", id));
  await (await drafts.volume(bot)).write("bot.ts", `export const manifest = { config: {
    greeting: { type: "text", label: "Greeting", default: "hello", scope: "guild" }
  } }; export default { async message() {} };`);
  assert.equal((await node.copies.choose(USERS.ana.id, bot, GUILD)).kind, "copy");
  const path = `/api/bots/${bot}/config?preview=true&guild=${GUILD}`;
  const initial = await call(ana, "GET", path);
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  const lock = await db.connect();
  let saving: ReturnType<typeof call> | undefined;
  try {
    await lock.query("begin");
    await lock.query("select bot from app_bots where bot=$1 for update", [bot]);
    const { rows: [{ pid }] } = await lock.query("select pg_backend_pid() as pid");
    saving = call(ana, "PATCH", path, { values: { greeting: "old server" }, revision: 0, baseRevision: 0, schemaVersion: initial.body.schemaVersion });
    const deadline = Date.now() + 10_000;
    let waiting = false;
    while (!waiting && Date.now() < deadline) {
      waiting = (await db.query(`select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
        and query = 'select owner from app_bots where bot = $1 for no key update'`, [pid])).rowCount === 1;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(waiting, "the save must capture the first server before waiting for its bot lock");
    // The picker writes this row independently of a configuration save's transaction.
    await db.query("update preview_copies set guild=$2, chosen_at=now() where bot=$1", [bot, OTHER_GUILD]);
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  const refused = await saving!;
  assert.deepEqual(code(refused), [409, "config_conflict"]);
  assert.equal((await db.query("select count(*)::int n from bot_guild_config where bot=$1", [bot])).rows[0].n, 0);
  const current = await call(ana, "GET", `/api/bots/${bot}/config?preview=true&guild=${OTHER_GUILD}`);
  assert.equal(current.status, 200, JSON.stringify(current.body));
  assert.equal(current.body.values.greeting, "hello");
});

test("owner server configuration resolves each event guild, preserves access outside the server, and isolates preview resets", { skip, timeout: 60_000 }, async t => {
  const { node, apps, call, create, ana, bo, db, sourceRuntime } = await appsNode(t, {
    member: user => user === "ana" ? null : { owner: true, permissions: Permissions.ADMINISTRATOR },
  });
  const bot = await create(ana, "server-config");
  const third = "100000000000000004";
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'First', true), ($2, 'Second', true), ($3, 'Third', true)", [GUILD, OTHER_GUILD, third]);
  for (const guild of [GUILD, OTHER_GUILD, third]) await node.directory.bind(bot, guild, [CHANNEL]);
  const files = { "bot.ts": `
    export const manifest = { config: {
      greeting: { type: "text", label: "Greeting", default: "hello", scope: "guild" },
      ownerNote: { type: "text", label: "Owner note", default: "private", scope: "bot" }
    } };
    export default {
      message(event, ctx) { ctx.log(JSON.stringify({ kind: "message", guild: event.guild, greeting: ctx.config.greeting, ownerNote: ctx.config.ownerNote })); },
      configChanged(event, ctx) {
        if (!Object.isFrozen(ctx.config) || ctx.config.greeting !== event.newValues.greeting) throw new Error("wrong configuration snapshot");
        ctx.log(JSON.stringify({ kind: "configChanged", guild: event.guild, scope: event.scope, baseRevision: event.baseRevision, greeting: ctx.config.greeting }));
      }
    };
  ` };
  const v8 = new V8Exec({ prespawn: 0 });
  t.after(() => v8.close());
  const built = await import("../src/runtime/index.ts").then(m => m.bundleBot(files, "bot.ts", { pool: v8 }));
  const version = await node.versions.create(bot, built.script, built.manifest, { handlers: built.handlers });
  await node.release(bot, version.version);
  const { Drafts } = await import("../src/api/drafts.ts");
  const drafts = new Drafts(db, sourceRuntime, id => draftKey("https://bots.example", id));
  const snapshot = await drafts.pinRelease(bot, version.version, files);
  await drafts.restore(bot, snapshot);
  await db.query("update app_bots set saved_snapshot=$2 where bot=$1", [bot, snapshot]);
  const path = `/api/bots/${bot}/config`;
  const read = (guild?: string, preview = false) => call(ana, "GET", path + (guild || preview ? `?${new URLSearchParams({ ...(guild ? { guild } : {}), ...(preview ? { preview: "true" } : {}) })}` : ""));
  const save = async (values: Record<string, string | null>, guild?: string, preview = false) => {
    const current = await read(guild, preview);
    assert.equal(current.status, 200, JSON.stringify(current.body));
    return call(ana, "PATCH", path + (guild || preview ? `?${new URLSearchParams({ ...(guild ? { guild } : {}), ...(preview ? { preview: "true" } : {}) })}` : ""), {
      values, revision: current.body.revision, schemaVersion: current.body.schemaVersion, ...(guild ? { baseRevision: current.body.baseRevision } : {}),
    });
  };
  assert.deepEqual((await read()).body.guilds.map((guild: { id: string }) => guild.id).sort(), [GUILD, OTHER_GUILD, third]);
  assert.equal((await call(bo, "GET", `${path}?guild=${GUILD}`)).status, 404, "being the server's owner does not grant bot settings access");
  assert.equal((await save({ greeting: "base", ownerNote: "owner value" })).status, 200);
  const first = await save({ greeting: "first" }, GUILD);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal((await save({ greeting: "second" }, OTHER_GUILD)).status, 200);
  assert.deepEqual((await read(GUILD)).body.schema, { greeting: built.manifest.config!.greeting });
  assert.equal((await read(GUILD)).body.values.ownerNote, undefined, "the server form only edits server fields");
  assert.equal((await read(third)).body.values.greeting, "base");
  assert.equal((await save({ greeting: "latest" }, GUILD)).status, 200);
  for (const [guild, expected] of [[GUILD, "latest"], [OTHER_GUILD, "second"], [third, "base"], [null, "base"]] as const) {
    const ran = await node.dispatcher.dispatch({ kind: "message", bot, guild, channel: CHANNEL, user: { id: USERS.ana.id, name: "Ana" }, at: Date.now(), message: { id: snowflake(), content: "hello", mentionsBot: true } });
    assert.equal(ran.ran, true, JSON.stringify(ran));
    const logs = (await db.query("select message from bot_logs where bot=$1 and message like '{%'", [bot])).rows.map(row => JSON.parse(row.message));
    assert.ok(logs.some(log => log.kind === "message" && log.guild === guild && log.greeting === expected && log.ownerNote === "owner value"), `${guild ?? "DM"} resolves ${expected}`);
  }
  const deadline = Date.now() + 5_000;
  const heard = (changes: Array<Record<string, unknown>>) => [
    changes.some(log => log.scope === "bot" && log.guild === null && log.greeting === "base"),
    // A second save of the same server before its queued row ran merges into it (tests/bot-config.test.ts): the bot
    // hears the latest value, with the earliest snapshot's old values.
    changes.some(log => log.scope === "guild" && log.guild === GUILD && log.baseRevision === 1 && log.greeting === "latest"),
    changes.some(log => log.scope === "guild" && log.guild === OTHER_GUILD && log.greeting === "second"),
  ];
  let changes: Array<Record<string, unknown>> = [];
  do {
    changes = (await db.query("select message from bot_logs where bot=$1 and message like '{%'", [bot])).rows.map(row => JSON.parse(row.message)).filter(log => log.kind === "configChanged");
    if (heard(changes).every(Boolean)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.deepEqual(heard(changes), [true, true, true]);
  assert.equal((await db.query("select count(*)::int n from bot_events where bot=$1 and kind='configChanged' and not ok", [bot])).rows[0].n, 0);

  await db.query("update discord_guilds set installed=false where guild=$1", [GUILD]);
  assert.deepEqual(code(await read(GUILD)), [404, "not_found"], "removed installation denies a stale server selection");
  const removedSave = await call(ana, "PATCH", `${path}?guild=${GUILD}`, { values: { greeting: "must not save" }, revision: 2, baseRevision: 1, schemaVersion: String(version.version) });
  assert.deepEqual(code(removedSave), [404, "not_found"]);
  await db.query("update discord_guilds set installed=true where guild=$1", [GUILD]);
  assert.equal((await read(GUILD)).body.values.greeting, "latest", "reinstallation restores the retained override");

  assert.equal((await save({ greeting: "preview base" }, undefined, true)).status, 200);
  assert.equal((await save({ greeting: "preview server" }, PREVIEW_GUILD, true)).status, 200);
  const preview = await call(ana, "POST", `/api/bots/${bot}/preview`, { kind: "message", content: "hello" });
  assert.equal(preview.body.outcome.ok, true, JSON.stringify(preview.body));
  assert.ok(preview.body.outcome.logs.some((line: { message: string }) => line.message.includes('"greeting":"preview server"')));
  assert.equal((await read(OTHER_GUILD)).body.values.greeting, "second");
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot}/preview`)).status, 204);
  assert.equal((await read(PREVIEW_GUILD, true)).body.values.greeting, "hello");
  assert.equal((await db.query("select count(*)::int n from bot_guild_config where bot=$1 and scope like 'preview:%'", [bot])).rows[0].n, 0);
  assert.equal((await read(GUILD)).body.values.greeting, "latest");

  // An own app's installation is independent of the shared app in the same server.
  const own = apps.add({ username: "Config App" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: own.token })).status, 200);
  const created = await call(ana, "POST", "/api/bots", { appId: own.id, description: "Server settings" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const ownBot = created.body.id as string;
  await node.directory.bind(ownBot, GUILD, [CHANNEL]);
  await db.query("insert into app_guilds (app, guild, name, installed) values ($1, $2, 'Own server', true)", [own.id, GUILD]);
  await db.query("update discord_guilds set installed=false where guild=$1", [GUILD]);
  const ownVersion = await node.versions.create(ownBot, built.script, built.manifest, { handlers: built.handlers });
  await node.release(ownBot, ownVersion.version);
  const ownPath = `/api/bots/${ownBot}/config?guild=${GUILD}`;
  const ownView = await call(ana, "GET", ownPath);
  assert.equal(ownView.status, 200, JSON.stringify(ownView.body));
  assert.deepEqual(ownView.body.guilds, [{ id: GUILD, name: "Own server" }]);
  const ownSaved = await call(ana, "PATCH", ownPath, { revision: 0, baseRevision: 0, schemaVersion: ownView.body.schemaVersion, values: { greeting: "own app" } });
  assert.equal(ownSaved.status, 200, JSON.stringify(ownSaved.body));
  const { BotConfig } = await import("../src/app/bot-config.ts");
  assert.equal((await new BotConfig(db).snapshot(ownBot, "live", built.manifest.config, GUILD, true)).greeting, "own app");
  await db.query("update app_guilds set installed=false where app=$1 and guild=$2", [own.id, GUILD]);
  assert.deepEqual(code(await call(ana, "GET", ownPath)), [404, "not_found"]);
  assert.equal((await new BotConfig(db).snapshot(ownBot, "live", built.manifest.config, GUILD, true)).greeting, "hello");
});

test("released dashboards count generated settings only when a server field exists", { skip, timeout: 60_000 }, async t => {
  const { node, db, call, create, ana, bo } = await appsNode(t);
  const { compilePages, hasPageAt, isGeneratedPage } = await import("../src/api/pages.ts");
  const { bundleBot } = await import("../src/runtime/index.ts");
  const v8 = new V8Exec({ prespawn: 0 });
  t.after(() => v8.close());
  const bot = await create(ana, "dashboard"), publicCode = "dashboardsettings";
  await node.directory.bind(bot, GUILD, [CHANNEL]);
  await db.query('insert into bot_public_links (bot, code, "on", made_by) values ($1, $2, true, $3)', [bot, publicCode, USERS.ana.id]);
  const cases = [
    { name: "no ui or settings", config: {}, page: false, expected: false },
    { name: "bot-only settings", config: { note: { type: "text", label: "Note", scope: "bot", default: "private" } }, page: false, expected: false },
    { name: "server settings", config: { greeting: { type: "text", label: "Greeting", default: "hello" } }, page: false, expected: true },
    { name: "real ui page", config: {}, page: true, expected: true },
  ];
  for (const entry of cases) {
    const files: Record<string, string> = { "bot.ts": `export const manifest = { storage: "server", config: ${JSON.stringify(entry.config)} }; export default { async message() {} };` };
    if (entry.page) files["ui/index.tsx"] = 'import { Page, Text } from "@camel/ui"; export default <Page title="Scores" access="member"><Text>Scores</Text></Page>;';
    const built = await bundleBot({ "bot.ts": files["bot.ts"] }, "bot.ts", { pool: v8 });
    const compiled = compilePages(files, built.manifest);
    assert.deepEqual(compiled.problems, [], entry.name);
    assert.equal(isGeneratedPage(compiled.pages[0]), !entry.page, entry.name);
    for (const level of ["owner", "guildAdmin"] as const) {
      assert.equal(hasPageAt(compiled.pages, built.manifest.ui, built.manifest.config, level), entry.expected, `${entry.name}: ${level}`);
    }
    await node.release(bot, (await node.versions.create(bot, built.script, built.manifest, { handlers: built.handlers, pages: compiled.pages })).version);
    const publicBot = await call("", "GET", `/api/public-bots/${publicCode}`);
    assert.equal(publicBot.status, 200, JSON.stringify(publicBot.body));
    assert.equal(publicBot.body.dashboard, entry.expected, entry.name);
    for (const cookie of [ana, bo]) {
      const listed = await call(cookie, "GET", `/api/servers/${GUILD}/bots`);
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      assert.equal(listed.body.bots.find((entry: { id: string }) => entry.id === bot).hasPage, entry.expected, entry.name);
    }
  }
});

test("server managers read and change one server's settings of a bot installed there, and nothing else; only Discord failures are cached", { skip, timeout: 60_000 }, async t => {
  // Ana owns the bots and is in no server; Bo's rights in GUILD (and, below, OTHER_GUILD) are what Discord says now.
  let bo: { owner: boolean; permissions: bigint } | null = { owner: false, permissions: Permissions.ADMINISTRATOR };
  const { node, discord, call, create, ana, bo: boCookie, db } = await appsNode(t, { member: user => user === "ana" ? null : bo });
  let discordDown = false, boElsewhere = false;
  let onGuilds: (() => Promise<void>) | null = null;
  const original = discord.handler;
  // A server Bo manages that has no bot at all: only Discord's list names it.
  const QUIET_GUILD = "100000000000000009";
  discord.handler = async request => {
    if (request.path === "/users/@me/guilds") {
      if (discordDown) return { status: 500, body: { message: "Internal Server Error" } };
      if (onGuilds) await onGuilds();
      if (boElsewhere && request.headers.authorization === "Bearer token-bo") return { body: [{ id: OTHER_GUILD, name: "Other", icon: null, owner: true, permissions: "0" }] };
      if (request.headers.authorization === "Bearer token-bo") {
        const answer = await original(request) as { body: unknown[] };
        return { body: [...answer.body, { id: QUIET_GUILD, name: "Quiet server", icon: null, owner: true, permissions: "0" }] };
      }
    }
    return original(request);
  };
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true), ($2, 'Other', true)", [GUILD, OTHER_GUILD]);
  const files = { "bot.ts": `export const manifest = { config: {
    greeting: { type: "text", label: "Greeting", default: "hello" },
    ownerNote: { type: "text", label: "Owner note", default: "private", scope: "bot" }
  } }; export default { async message() {}, configChanged(event, ctx) { ctx.log(JSON.stringify({ kind: "changed", user: event.user, actor: event.actor })); } };` };
  const v8 = new V8Exec({ prespawn: 0 });
  t.after(() => v8.close());
  const built = await import("../src/runtime/index.ts").then(m => m.bundleBot(files, "bot.ts", { pool: v8 }));
  const release = async (bot: string, manifest = built.manifest) => node.release(bot, (await node.versions.create(bot, built.script, manifest, { handlers: built.handlers })).version);
  const bot = await create(ana, "greeter"), plain = await create(ana, "plain"), away = await create(ana, "away");
  await release(bot);
  const pageOnlyManifest = { ...built.manifest, config: { ownerNote: built.manifest.config!.ownerNote! } };
  const { compilePages } = await import("../src/api/pages.ts");
  const pageOnly = compilePages({ "ui/index.tsx": 'import { Page, Text } from "@camel/ui"; export default <Page title="Scores" access="member"><Text>Scores</Text></Page>;' }, pageOnlyManifest);
  assert.deepEqual(pageOnly.problems, []);
  await node.release(plain, (await node.versions.create(plain, built.script, pageOnlyManifest, { handlers: built.handlers, pages: pageOnly.pages })).version);
  await release(away);
  for (const id of [bot, plain]) await node.directory.bind(id, GUILD, [CHANNEL]);
  await node.directory.bind(away, OTHER_GUILD, [CHANNEL]);
  const path = (guild: string, id: string) => `/api/servers/${guild}/bots/${id}/settings`;
  const audits = async () => (await db.query("select actor, actor_kind, actor_rights from bot_guild_config_audit where bot = $1 order by revision", [bot])).rows;
  const save = async (cookie: string, values: Record<string, string | null>, guild = GUILD, id = bot) => {
    const current = await call(cookie, "GET", path(guild, id));
    assert.equal(current.status, 200, JSON.stringify(current.body));
    return call(cookie, "PATCH", path(guild, id), { values, revision: current.body.revision, baseRevision: current.body.baseRevision, schemaVersion: current.body.schemaVersion });
  };

  // An Administrator who doesn't own them: the bots installed here, and only this server's fields of one.
  const listed = await call(boCookie, "GET", `/api/servers/${GUILD}/bots`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body, { guild: { id: GUILD, name: "Test server" }, bots: [
    { id: bot, name: "greeter", avatarEmoji: listed.body.bots[0].avatarEmoji, rights: "manager", hasPage: true },
    { id: plain, name: "plain", avatarEmoji: listed.body.bots[1].avatarEmoji, rights: "manager", hasPage: true },
  ] });
  const view = await call(boCookie, "GET", path(GUILD, bot));
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.deepEqual(Object.keys(view.body.schema), ["greeting"]);
  assert.deepEqual([view.body.values, view.body.inheritedValues, view.body.sources, view.body.guilds], [{ greeting: "hello" }, { greeting: "hello" }, { greeting: "default" }, [{ id: GUILD, name: "Test server" }]]);
  assert.ok(!JSON.stringify(view.body).includes("private"), "a bot-only field's value never reaches a manager");
  const saved = await save(boCookie, { greeting: "hi from bo" });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.values, saved.body.sources.greeting], [{ greeting: "hi from bo" }, "guild"]);
  assert.deepEqual(await audits(), [{ actor: USERS.bo.id, actor_kind: "camel", actor_rights: "manager" }]);
  // The bot hears who saved: the released `user` shape, and the actor with its rights.
  let heard: Array<Record<string, unknown>> = [];
  for (const deadline = Date.now() + 5_000; !heard.length && Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 20))) {
    heard = (await db.query("select message from bot_logs where bot = $1 and message like '{%'", [bot])).rows.map(row => JSON.parse(row.message)).filter(log => log.kind === "changed");
  }
  assert.deepEqual(heard, [{ kind: "changed", user: { id: USERS.bo.id, name: "" }, actor: { kind: "camel", id: USERS.bo.id, rights: "manager" } }]);
  // A bot-only field, and a save without the bot defaults' revision, are refused.
  assert.deepEqual(code(await save(boCookie, { ownerNote: "mine now" })), [400, "invalid_request"]);
  assert.deepEqual(code(await call(boCookie, "PATCH", path(GUILD, bot), { values: { greeting: "x" }, revision: 1, schemaVersion: view.body.schemaVersion })), [400, "invalid_request"]);
  // The owner's routes stay the owner's.
  for (const route of [`/api/bots/${bot}/config`, `/api/bots/${bot}/config?guild=${GUILD}`, `/api/bots/${bot}`, `/api/bots/${bot}/secrets`]) {
    assert.equal((await call(boCookie, "GET", route)).status, 404, route);
  }
  assert.equal((await call(boCookie, "PATCH", `/api/bots/${bot}/config?guild=${GUILD}`, { values: { greeting: "x" }, revision: 1, baseRevision: 0, schemaVersion: view.body.schemaVersion })).status, 404);

  // A managed server with no bot installed is named from Discord's list, not by its id.
  const quiet = await call(boCookie, "GET", `/api/servers/${QUIET_GUILD}/bots`);
  assert.equal(quiet.status, 200, JSON.stringify(quiet.body));
  assert.deepEqual(quiet.body, { guild: { id: QUIET_GUILD, name: "Quiet server" }, bots: [] });

  // Managers and owners retain 404 for an absent installation. Strangers cannot tell it from missing rights.
  const guildCalls = () => discord.requests.filter(request => request.path === "/users/@me/guilds").length;
  const asksBefore = guildCalls();
  const managedAbsent = await call(boCookie, "GET", path(GUILD, away));
  assert.equal(guildCalls(), asksBefore + 1, "an absent installation still asks Discord");
  assert.deepEqual([...code(managedAbsent), managedAbsent.body.error.message], [404, "not_found", "No such bot in that server"]);
  const forbidden = await call(boCookie, "GET", path(OTHER_GUILD, away));
  const absent = await call(boCookie, "GET", path("100000000000000010", away));
  assert.equal(guildCalls(), asksBefore + 3);
  assert.deepEqual([...code(absent), absent.body.error.message], [403, "not_a_manager", "You can't open this in that server."]);
  assert.deepEqual(forbidden, absent);
  assert.deepEqual(code(await call(ana, "GET", path(GUILD, away))), [404, "not_found"]);
  assert.equal(guildCalls(), asksBefore + 3, "the owner skips Discord for an absent installation");
  assert.deepEqual(code(await call(boCookie, "GET", `/api/servers/${OTHER_GUILD}/bots`)), [403, "not_a_manager"]);
  assert.deepEqual(code(await call(boCookie, "GET", path("not-a-server", bot))), [400, "invalid_request"]);
  // A manager of another server only.
  boElsewhere = true;
  assert.deepEqual(code(await call(boCookie, "GET", path(GUILD, bot))), [403, "not_a_manager"]);
  assert.deepEqual(code(await call(boCookie, "GET", `/api/servers/${GUILD}/bots`)), [403, "not_a_manager"]);
  boElsewhere = false;

  // Lost permission between the read and the write: the write asks Discord again, and nothing is saved.
  const before = await call(boCookie, "GET", path(GUILD, bot));
  bo = { owner: false, permissions: Permissions.MANAGE_CHANNELS };
  const lost = await call(boCookie, "PATCH", path(GUILD, bot), { values: { greeting: "lost" }, revision: before.body.revision, baseRevision: before.body.baseRevision, schemaVersion: before.body.schemaVersion });
  assert.deepEqual(code(lost), [403, "not_a_manager"]);
  assert.equal((await audits()).length, 1);
  bo = null;
  assert.deepEqual(code(await call(boCookie, "GET", path(GUILD, bot))), [403, "not_a_manager"], "not in the server at all");
  bo = { owner: false, permissions: Permissions.MANAGE_GUILD };

  // Discord failing fails closed, with when to ask again; the owner needs no Discord answer.
  t.mock.method(console, "error", () => {});
  const realNow = Date.now;
  let clockOffset = 0, retryAfter = 0;
  t.mock.method(Date, "now", () => realNow() + clockOffset);
  discordDown = true;
  for (const [method, route] of [["GET", path(GUILD, bot)], ["GET", path(GUILD, away)], ["PATCH", path(GUILD, bot)], ["GET", `/api/servers/${GUILD}/bots`]] as const) {
    const down = await call(boCookie, method, route, method === "PATCH" ? { values: { greeting: "down" }, revision: 1, baseRevision: 0, schemaVersion: view.body.schemaVersion } : undefined);
    assert.deepEqual(code(down), [503, "discord_unavailable"], route);
    assert.ok(down.body.error.retryAfter > 0);
    retryAfter = down.body.error.retryAfter;
  }
  assert.equal((await call(ana, "GET", path(GUILD, bot))).status, 200);
  discordDown = false;
  clockOffset += (retryAfter + 1) * 1000;

  // The bot leaves while Discord answers: the installation check sees it leave and refuses the write.
  const current = await call(boCookie, "GET", path(GUILD, bot));
  onGuilds = async () => { await db.query("update discord_guilds set installed = false where guild = $1", [GUILD]); };
  const left = await call(boCookie, "PATCH", path(GUILD, bot), { values: { greeting: "gone" }, revision: current.body.revision, baseRevision: current.body.baseRevision, schemaVersion: current.body.schemaVersion });
  assert.deepEqual(code(left), [404, "not_found"]);
  onGuilds = null;
  assert.equal((await audits()).length, 1);
  await db.query("update discord_guilds set installed = true where guild = $1", [GUILD]);

  // A session with no Discord tokens (a password sign-in) is never a manager.
  await db.query("update sessions set discord_tokens = null where user_id = $1", [USERS.bo.id]);
  assert.deepEqual(code(await call(boCookie, "GET", path(GUILD, bot))), [403, "not_a_manager"]);
  assert.deepEqual(code(await call(boCookie, "GET", `/api/servers/${GUILD}/bots`)), [403, "not_a_manager"]);

  // The owner, outside the server: its bots there, and its non-picker fields, recorded as the owner's.
  const owned = await call(ana, "GET", `/api/servers/${GUILD}/bots`);
  assert.deepEqual(owned.body.bots.map((entry: { id: string; rights: string }) => [entry.id, entry.rights]), [[bot, "owner"], [plain, "owner"]]);
  const byOwner = await save(ana, { greeting: "from the owner" });
  assert.equal(byOwner.status, 200, JSON.stringify(byOwner.body));
  assert.deepEqual((await audits()).at(-1), { actor: USERS.ana.id, actor_kind: "camel", actor_rights: "owner" });
  assert.equal((await call(ana, "GET", `/api/bots/${bot}/config?guild=${GUILD}`)).body.values.greeting, "from the owner", "one store behind both views");
});

test("channel and role settings: listing for the server's managers and its owner while in it, ids checked at save, deleted ones kept", { skip, timeout: 60_000 }, async t => {
  // Ana owns the bot; she is in the server or not (`anaIn`). Bo's rights there are what Discord says now.
  let anaIn = true;
  let bo: { owner: boolean; permissions: bigint } | null = { owner: false, permissions: Permissions.MANAGE_GUILD };
  const { node, discord, call, create, ana, bo: boCookie, db } = await appsNode(t, { member: user => user === "ana" ? anaIn ? { owner: false, permissions: 0n } : null : bo });
  const FORUM = "200000000000000031", CATEGORY = "200000000000000032", VOICE = "200000000000000033", HIDDEN = "200000000000000034", NEWS = "200000000000000035", ELSEWHERE = "200000000000000099";
  const EMOJI = "900000000000000001";
  const STAFF = "800000000000000011", MEMBERS = "800000000000000012", BOT_ROLE = "800000000000000013";
  // A private channel: @everyone can't view it, the app's role can. BOT_USER is the shared app's own Discord user.
  const PRIVATE = "200000000000000036", BOT_USER = "700000000000000001";
  // Active threads, for a page's channel field that takes them: one in #general, one in the channel the app can't view.
  const THREAD = "200000000000000037", HIDDEN_THREAD = "200000000000000038";
  let channelsDown = false, rolesDown = false, memberDown = false, generalGone = false;
  const original = discord.handler;
  discord.handler = async request => {
    if (request.path.startsWith(`/guilds/${GUILD}/members/search?`)) {
      const query = new URL(request.path, "https://discord.test").searchParams;
      assert.equal(query.get("limit"), "25");
      if (query.get("query") === "fail") return { status: 403, body: { code: 50001, message: "Missing Access" } };
      return { body: Array.from({ length: 30 }, (_, i) => ({ nick: i === 0 ? "Alex" : null,
        user: { id: String(BigInt(USERS.bo.id) + BigInt(i)), username: `person${i}`, global_name: i === 1 ? "Sam" : null, avatar: null } })) };
    }
    if (request.path === `/guilds/${GUILD}/channels` && request.headers.authorization === "Bot bot-token") {
      if (channelsDown) return { status: 500, body: { message: "Internal Server Error" } };
      return { body: [
        ...(generalGone ? [] : [{ id: CHANNEL, name: "general", type: 0, position: 1, parent_id: CATEGORY }]),
        { id: CATEGORY, name: "Chat", type: 4, position: 0 },
        { id: NEWS, name: "news", type: 5, position: 2, parent_id: CATEGORY },
        { id: FORUM, name: "ideas", type: 15, position: 3 },
        { id: VOICE, name: "Lounge", type: 2, position: 4 },
        // A channel the app can't view, as the gateway and (until 2026-11-16) REST sent one: never offered.
        { id: HIDDEN, name: "___hidden___", type: 0, position: 5, flags: 1 << 17 },
        { id: PRIVATE, name: "staff-only", type: 0, position: 6, permission_overwrites: [
          { id: GUILD, type: 0, allow: "0", deny: String(Permissions.VIEW_CHANNEL) }, { id: BOT_ROLE, type: 0, allow: String(Permissions.VIEW_CHANNEL), deny: "0" },
        ] },
      ] };
    }
    if (request.path === `/guilds/${GUILD}/emojis`) return { body: [{ id: EMOJI, name: "party", animated: true }] };
    if (request.path === `/guilds/${GUILD}/threads/active` && request.headers.authorization === "Bot bot-token") {
      return { body: { threads: [{ id: THREAD, name: "plans", type: 11, parent_id: CHANNEL }, { id: HIDDEN_THREAD, name: "secret", type: 11, parent_id: HIDDEN }], members: [] } };
    }
    if (request.path === "/users/@me" && request.headers.authorization === "Bot bot-token") return { body: { id: BOT_USER, username: "camel" } };
    if (request.path === `/guilds/${GUILD}/members/${BOT_USER}` && request.headers.authorization === "Bot bot-token") {
      return memberDown ? { status: 503, body: { message: "Service Unavailable" } } : { body: { roles: [BOT_ROLE] } };
    }
    if (request.path === `/guilds/${GUILD}/roles` && request.headers.authorization === "Bot bot-token") {
      if (rolesDown) return { status: 503, body: { message: "Service Unavailable" } };
      return { body: [
        { id: GUILD, name: "@everyone", position: 0, permissions: "0" },
        { id: MEMBERS, name: "Members", position: 1, permissions: "0", color: 0 },
        { id: STAFF, name: "<b>Staff</b>", position: 3, permissions: "0", color: 0x3498db },
        { id: BOT_ROLE, name: "camel", position: 2, permissions: "0", managed: true },
      ] };
    }
    return original(request);
  };
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true)", [GUILD]);
  const files = { "bot.ts": `export const manifest = { config: {
    logChannel: { type: "channel", label: "Log channel", default: "", channelTypes: ["text", "announcement"] },
    watched: { type: "channels", label: "Watched", default: [] },
    staff: { type: "role", label: "Staff", default: "" },
    pinged: { type: "roles", label: "Pinged", default: [] },
    cooldown: { type: "duration", label: "Cooldown", default: 60000 },
    greeting: { type: "text", label: "Greeting", default: "hello" }
  } }; export default { async message() {} };` };
  const v8 = new V8Exec({ prespawn: 0 });
  t.after(() => v8.close());
  const built = await import("../src/runtime/index.ts").then(m => m.bundleBot(files, "bot.ts", { pool: v8 }));
  const bot = await create(ana, "pickers");
  await node.release(bot, (await node.versions.create(bot, built.script, built.manifest, { handlers: built.handlers })).version);
  await node.directory.bind(bot, GUILD, [CHANNEL]);
  const base = `/api/servers/${GUILD}/bots/${bot}`;
  const save = async (cookie: string, values: Record<string, unknown>) => {
    const current = await call(cookie, "GET", `${base}/settings`);
    assert.equal(current.status, 200, JSON.stringify(current.body));
    return call(cookie, "PATCH", `${base}/settings`, { values, revision: current.body.revision, baseRevision: current.body.baseRevision, schemaVersion: current.body.schemaVersion });
  };
  t.mock.method(console, "error", () => {});

  // Discord failing to list fails closed, with what happened; nothing is made up.
  channelsDown = true;
  assert.deepEqual(code(await call(ana, "GET", `${base}/channels`)), [502, "discord_error"]);
  channelsDown = false;
  rolesDown = true;
  assert.deepEqual(code(await call(ana, "GET", `${base}/roles`)), [502, "discord_error"]);
  // A save that names a new id can't be checked either: refused, not saved unchecked.
  assert.deepEqual(code(await save(ana, { staff: STAFF })), [502, "discord_error"]);
  // The view check failing (the app's roles, or its member, unread) hides a channel that denies View Channel to
  // @everyone, rather than offering it; and that listing isn't kept, so the next read asks again.
  const listedIds = async () => ((await call(ana, "GET", `${base}/channels`)).body.channels as Array<{ id: string }>).map(channel => channel.id);
  assert.ok(!(await listedIds()).includes(PRIVATE), "roles unread: hidden");
  assert.deepEqual(code(await save(ana, { logChannel: PRIVATE })), [400, "invalid_request"], "and not accepted at save");
  rolesDown = false;
  memberDown = true;
  assert.ok(!(await listedIds()).includes(PRIVATE), "member unread: hidden");
  assert.deepEqual(code(await save(ana, { logChannel: PRIVATE })), [400, "invalid_request"]);
  memberDown = false;

  // The owner in the server: every kind but threads, what the app can't view left out; roles without @everyone or managed ones.
  const channels = await call(ana, "GET", `${base}/channels`);
  assert.equal(channels.status, 200, JSON.stringify(channels.body));
  // In Discord's order: uncategorized first (the category among them), then under each category.
  assert.deepEqual(channels.body.channels, [
    { id: CATEGORY, name: "Chat", kind: "category", category: null },
    { id: FORUM, name: "ideas", kind: "forum", category: null },
    { id: VOICE, name: "Lounge", kind: "voice", category: null },
    { id: PRIVATE, name: "staff-only", kind: "text", category: null },
    { id: CHANNEL, name: "general", kind: "text", category: "Chat" },
    { id: NEWS, name: "news", kind: "announcement", category: "Chat" },
  ]);
  assert.ok(!channels.body.channels.some((channel: { id: string }) => channel.id === HIDDEN));
  // A page's channel field that takes threads: the active ones under a channel the list offers, with the same rights.
  assert.deepEqual((await call(ana, "GET", `${base}/threads`)).body, { threads: [{ id: THREAD, name: "plans", parent: CHANNEL }] });
  assert.equal((await call(boCookie, "GET", `${base}/threads`)).status, 200);
  assert.deepEqual((await call(ana, "GET", `${base}/emojis`)).body, { emojis: [{ id: EMOJI, name: "party", animated: true }] });
  assert.equal((await call(boCookie, "GET", `${base}/emojis`)).status, 200);
  const roles = await call(ana, "GET", `${base}/roles`);
  assert.deepEqual(roles.body, { roles: [{ id: STAFF, name: "<b>Staff</b>", color: 0x3498db }, { id: MEMBERS, name: "Members", color: 0 }] });
  // Member search has the same rights and a bounded query and answer.
  for (const suffix of ["", "?q=", `?q=${"x".repeat(101)}`]) assert.deepEqual(code(await call(ana, "GET", `${base}/members${suffix}`)), [400, "invalid_request"]);
  for (const q of ["a", "x".repeat(100), "Al & S"]) {
    const people = await call(ana, "GET", `${base}/members?q=${encodeURIComponent(q)}`);
    assert.equal(people.status, 200, JSON.stringify(people.body));
    assert.equal(people.body.members.length, 25);
    assert.deepEqual(people.body.members.slice(0, 3), [
      { id: USERS.bo.id, name: "Alex", username: "person0", avatar: null },
      { id: String(BigInt(USERS.bo.id) + 1n), name: "Sam", username: "person1", avatar: null },
      { id: String(BigInt(USERS.bo.id) + 2n), name: "person2", username: "person2", avatar: null },
    ]);
  }
  assert.deepEqual(code(await call(ana, "GET", `${base}/members?q=fail`)), [409, "app_not_installed"]);
  assert.equal((await call(boCookie, "GET", `${base}/members?q=a`)).status, 200);
  // A manager who doesn't own it; anyone else is refused, as for the settings themselves.
  assert.equal((await call(boCookie, "GET", `${base}/channels`)).status, 200);
  bo = { owner: false, permissions: Permissions.MANAGE_CHANNELS };
  assert.deepEqual(code(await call(boCookie, "GET", `${base}/members?q=a`)), [403, "not_a_manager"]);
  assert.deepEqual(code(await call(boCookie, "GET", `${base}/channels`)), [403, "not_a_manager"]);
  assert.deepEqual(code(await call(boCookie, "GET", `${base}/threads`)), [403, "not_a_manager"]);
  assert.deepEqual(code(await call(boCookie, "GET", `${base}/roles`)), [403, "not_a_manager"]);
  assert.deepEqual(code(await call(boCookie, "GET", `${base}/emojis`)), [403, "not_a_manager"]);
  bo = null;
  assert.deepEqual(code(await call(boCookie, "GET", `${base}/members?q=a`)), [403, "not_a_manager"]);
  assert.deepEqual(code(await call(boCookie, "GET", `${base}/roles`)), [403, "not_a_manager"]);
  assert.deepEqual(code(await call(boCookie, "GET", `${base}/emojis`)), [403, "not_a_manager"]);
  bo = { owner: false, permissions: Permissions.MANAGE_GUILD };
  for (const picker of ["channels", "threads", "roles", "emojis"]) {
    assert.deepEqual(code(await call(boCookie, "GET", `/api/servers/${GUILD}/bots/bot_absent/${picker}`)), [404, "not_found"]);
  }

  // Save-time checks: the id is that server's, of a kind the setting takes, and one the bot can see or choose.
  for (const [values, why] of [
    [{ logChannel: ELSEWHERE }, /isn't a channel of that server/],
    [{ logChannel: FORUM }, /forum channel; choose a text or announcement/],
    [{ logChannel: HIDDEN }, /isn't a channel of that server the bot can see/],
    [{ watched: [CHANNEL, ELSEWHERE] }, /isn't a channel/],
    [{ staff: GUILD }, /@everyone/],
    [{ pinged: [BOT_ROLE] }, /isn't a role/],
    [{ staff: "#staff" }, /id/],
  ] as const) {
    const refused = await save(ana, values);
    assert.deepEqual(code(refused), [400, "invalid_request"], JSON.stringify(values));
    assert.match(refused.body.error.message, why);
  }
  assert.equal((await db.query("select count(*)::int n from bot_guild_config_audit where bot = $1", [bot])).rows[0].n, 0);
  const saved = await save(boCookie, { logChannel: CHANNEL, watched: [CHANNEL, VOICE], staff: STAFF, pinged: [MEMBERS, STAFF], cooldown: 7_200_000 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.values, { logChannel: CHANNEL, watched: [CHANNEL, VOICE], staff: STAFF, pinged: [MEMBERS, STAFF], cooldown: 7_200_000, greeting: "hello" });
  // The bot-wide layer can't hold one server's ids.
  const defaults = await call(ana, "GET", `/api/bots/${bot}/config`);
  assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${bot}/config`, { values: { logChannel: CHANNEL }, revision: defaults.body.revision, schemaVersion: defaults.body.schemaVersion })), [400, "invalid_request"]);

  // The owner outside the server: no browsing, but non-picker fields and a pasted id the server checks still save.
  anaIn = false;
  assert.deepEqual(code(await call(ana, "GET", `${base}/members?q=a`)), [403, "not_in_server"]);
  assert.deepEqual(code(await call(ana, "GET", `${base}/channels`)), [403, "not_in_server"]);
  assert.deepEqual(code(await call(ana, "GET", `${base}/threads`)), [403, "not_in_server"]);
  assert.deepEqual(code(await call(ana, "GET", `${base}/roles`)), [403, "not_in_server"]);
  assert.deepEqual(code(await call(ana, "GET", `${base}/emojis`)), [403, "not_in_server"]);
  assert.equal((await save(ana, { greeting: "from outside" })).status, 200);
  assert.equal((await save(ana, { logChannel: NEWS })).status, 200, "a pasted id of that server");
  assert.deepEqual(code(await save(ana, { logChannel: ELSEWHERE })), [400, "invalid_request"]);
  // A channel of the wrong kind is refused without its name or kind: they can't browse that server's channels.
  const wrongKind = await save(ana, { logChannel: FORUM });
  assert.deepEqual(code(wrongKind), [400, "invalid_request"]);
  assert.match(wrongKind.body.error.message, /isn't a text or announcement channel of that server/);
  assert.ok(!/ideas|forum/.test(wrongKind.body.error.message), wrongKind.body.error.message);
  const outsideView = await call(ana, "GET", `/api/bots/${bot}/config?guild=${GUILD}`);
  const ownRoute = await call(ana, "PATCH", `/api/bots/${bot}/config?guild=${GUILD}`, { values: { logChannel: FORUM }, revision: outsideView.body.revision, baseRevision: outsideView.body.baseRevision, schemaVersion: outsideView.body.schemaVersion });
  assert.ok(!/ideas|forum/.test(ownRoute.body.error.message), ownRoute.body.error.message);
  // The owner's own route checks the same way.
  const ownView = await call(ana, "GET", `/api/bots/${bot}/config?guild=${GUILD}`);
  assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${bot}/config?guild=${GUILD}`, { values: { staff: BOT_ROLE }, revision: ownView.body.revision, baseRevision: ownView.body.baseRevision, schemaVersion: ownView.body.schemaVersion })), [400, "invalid_request"]);
  anaIn = true;
  // In the server, the owner's own route names it, as the manager's view does.
  const insideView = await call(ana, "GET", `/api/bots/${bot}/config?guild=${GUILD}`);
  const named = await call(ana, "PATCH", `/api/bots/${bot}/config?guild=${GUILD}`, { values: { logChannel: FORUM }, revision: insideView.body.revision, baseRevision: insideView.body.baseRevision, schemaVersion: insideView.body.schemaVersion });
  assert.match(named.body.error.message, /#ideas is a forum channel/);

  // The test server's channels and roles are the owner's alone.
  assert.deepEqual(code(await call(boCookie, "GET", `/api/bots/${bot}/config/preview-targets`)), [404, "not_found"]);
  const previewTargets = await call(ana, "GET", `/api/bots/${bot}/config/preview-targets`);
  assert.equal(previewTargets.status, 200, JSON.stringify(previewTargets.body));
  assert.deepEqual(previewTargets.body.emojis, []);
  assert.ok(previewTargets.body.channels.some((entry: { name: string }) => entry.name === "try"));
  assert.deepEqual(previewTargets.body.members, [
    { id: USERS.ana.id, name: "Ana", username: "ana", avatar: `https://cdn.discordapp.com/avatars/${USERS.ana.id}/abc.png` },
    { ...PREVIEW_PEOPLE.alex, username: "alex", avatar: null }, { ...PREVIEW_PEOPLE.sam, username: "sam", avatar: null },
  ]);

  // A channel deleted later keeps its stored id (the form shows it as unavailable); adding another id beside it still saves.
  generalGone = true;
  const kept = await call(ana, "GET", `${base}/settings`);
  assert.deepEqual(kept.body.values.watched, [CHANNEL, VOICE]);
  const added = await save(ana, { watched: [CHANNEL, VOICE, NEWS] });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.values.watched, [CHANNEL, VOICE, NEWS]);
  // But a deleted channel is never newly chosen: a save asks Discord, whatever the pickers' copy still says.
  assert.deepEqual(code(await save(ana, { logChannel: CHANNEL })), [400, "invalid_request"]);
  // Listing is the bot's view, read once per app and server for a short while: names only, never rights.
  const listings = discord.requests.filter(request => request.path === `/guilds/${GUILD}/channels`).length;
  await call(ana, "GET", `${base}/channels`);
  await call(boCookie, "GET", `${base}/channels`);
  assert.ok(discord.requests.filter(request => request.path === `/guilds/${GUILD}/channels`).length - listings <= 1, "kept briefly per app and server");
  bo = null;
  assert.deepEqual(code(await call(boCookie, "GET", `${base}/channels`)), [403, "not_a_manager"], "a kept listing grants nothing");
});
