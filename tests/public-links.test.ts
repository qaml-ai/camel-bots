import { test, after } from "node:test";
import { camelRuleMessage } from "../src/discord/camel-app-rules.ts";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { signIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { DiscordBotHost, HostError, SendLimiter } from "../src/discord/host.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { BOT_PERMISSIONS, MODERATION_PERMISSIONS, SHARED_APP_PERMISSIONS, botPermissions } from "../src/discord/install.ts";
import { publicReports, CHECK_CLASS } from "../src/ops/watcher.ts";
import { publicServers } from "../src/discord/public-consent.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { createApi } from "../src/api/api.ts";
import { compilePages } from "../src/api/pages.ts";
import { OwnerNotices, publicAddNotice } from "../src/ops/owner-notices.ts";
import type { Bots } from "../src/api/bots.ts";
import type { BotManifest, MessageEvent } from "../src/types.ts";
import type { PageTree } from "../src/shared/pages/tree.ts";

const APP = "500000000000000001", GUILD = "100000000000000002", OWN = "100000000000000003";
const GENERAL = "200000000000000002", OTHER_CHANNEL = "200000000000000003";
const ANA = { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null };
const BO = { id: "300000000000000002", username: "bo", global_name: "Bo", avatar: null };
const origin = "https://bots.example", secret = "a-session-secret-of-at-least-32-characters";
const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built";
const decode = (state: string) => JSON.parse(Buffer.from(state.split(".")[0]!, "base64url").toString());
const seal = (claim: unknown) => {
  const value = Buffer.from(JSON.stringify(claim)).toString("base64url");
  return `${value}.${createHmac("sha256", secret).update(value).digest("base64url")}`;
};
const pickToken = (html: string) => /name="t" value="([^"]+)"/.exec(html)?.[1];

test("public bot exposes only whether a released dashboard is available, never its bot id or page details", async () => {
  const bot = "b0123456789abcdef", code = "dashboard1";
  const manifest: BotManifest = { ui: { data: { secret: { access: "owner", input: { type: "object" } } }, methods: {} } };
  const compile = (source: string) => {
    const result = compilePages({ "ui/index.tsx": source }, manifest);
    assert.deepEqual(result.problems, []);
    return result.pages;
  };
  const member = compile('import { Page, Text } from "@camel/ui"; export default <Page title="Hidden title" access="member"><Text>Members</Text></Page>;');
  const owner = compile('import { Page, Text } from "@camel/ui"; export default <Page title="Hidden title"><Text>Owner only</Text></Page>;');
  const pruned = compile('import { Page, Text, bot } from "@camel/ui"; export default <Page title="Hidden title" access="guildAdmin"><Text>{bot.data("secret")}</Text></Page>;');
  const row = { bot, app: null as string | null, version: 0, manifest };
  let releasedPages: PageTree[] | null = member, pageReads = 0;
  const links = Object.assign(new PublicLinks({ publicUrl: origin, bots: {} as Bots, db: {
    query: async (sql: string, values: unknown[]) => {
      assert.equal(sql, "select pages, manifest from bot_versions where bot = $1 and version = $2");
      assert.deepEqual(values, [bot, row.version]);
      pageReads++;
      return { rows: [{ pages: releasedPages, manifest: row.manifest }] };
    },
  } as any }), { page: async () => row, publicBot: async () => ({ code, ownApp: !!row.app,
    bot: { name: "mochi", avatarEmoji: null, avatarColor: null, picture: null, about: null, commands: [], asks: [] } }) });
  const makeApi = (pagesEnabled = true, configured = true) => createApi({ publicUrl: origin,
    auth: { session: async () => null, seal: () => "fake-claim" }, bots: { setPageAuthorizer() {} },
    guildAccess: configured ? {} : undefined, pagesEnabled,
    publicLinks: links,
  } as any);
  const cases: Array<{ pages: PageTree[] | null; config?: BotManifest["config"]; expected: boolean }> = [
    { pages: member, expected: true }, { pages: owner, expected: false }, { pages: pruned, expected: false },
    { pages: null, expected: false }, { pages: [], expected: false },
    { pages: null, config: { greeting: { type: "text", label: "Greeting", default: "hi" } }, expected: true },
    { pages: null, config: { greeting: { type: "text", label: "Greeting", default: "hi", scope: "bot" } }, expected: false },
  ];
  for (const app of [null, APP]) for (const entry of cases) {
    row.app = app; row.version++; releasedPages = entry.pages; row.manifest = { ...manifest, config: entry.config };
    const before = pageReads, api = makeApi();
    for (let i = 0; i < 2; i++) {
      const response = (await api(new Request(`${origin}/api/public-bots/${code}`)))!;
      assert.equal(response.status, 200);
      const value = await response.json();
      assert.equal(value.dashboard, entry.expected);
      assert.deepEqual(Object.keys(value).sort(), ["addUrl", "bot", "code", "dashboard", "ownApp"]);
      for (const hidden of [bot, "Hidden title", "sourceHash", "secret", "greeting"]) assert.ok(!JSON.stringify(value).includes(hidden), hidden);
      assert.equal(pageReads, before + 1, "both true and false stay cached for the release");
    }
  }
  row.version++; releasedPages = member;
  const before = pageReads;
  for (const api of [makeApi(false), makeApi(true, false)]) {
    const response = (await api(new Request(`${origin}/api/public-bots/${code}`)))!;
    assert.equal(response.status, 200); assert.equal((await response.json()).dashboard, false);
  }
  assert.equal(pageReads, before, "disabled pages skip the dashboard read");
});

test("About and shared availability share at most 500 releases, including concurrent reads, and separate bots", async () => {
  let pageReads = 0, version = 1;
  const db = { query: async (sql: string) => {
    if (sql === "select version from bot_releases where bot = $1") return { rows: [{ version }] };
    assert.equal(sql, "select pages, manifest from bot_versions where bot = $1 and version = $2");
    pageReads++;
    await new Promise(resolve => setImmediate(resolve));
    return { rows: [{ pages: null, manifest: {} }] };
  } } as any;
  const links = new PublicLinks({ publicUrl: origin, bots: {} as Bots, db });
  const access = new GuildAccess({ db, auth: {} as any });
  const unavailable = { member: false, manager: false };
  const row = { bot: "bot", version: 1, manifest: {} } as Parameters<PublicLinks["dashboard"]>[0];
  assert.deepEqual(await Promise.all([links.dashboard(row), access.pageAvailability("bot")]), [false, unavailable]);
  assert.equal(pageReads, 1, "concurrent consumers share the page read");
  assert.equal(await links.dashboard({ ...row, bot: "other" }), false);
  assert.equal(pageReads, 2);
  for (version = 2; version <= 500; version++) assert.deepEqual(await access.pageAvailability("bot"), unavailable);
  assert.equal(pageReads, 501);
  assert.equal(await links.dashboard({ ...row, version: 500 }), false);
  assert.equal(pageReads, 501);
  assert.equal(await links.dashboard(row), false);
  assert.equal(pageReads, 502, "the oldest release was evicted");
});

test("public links, installs, lifecycle, reports and the team kill switch", { skip, timeout: 120_000 }, async t => {
  const fake = await new FakeRest().start(), runtime = await fakeCamelRun(), v8 = new V8Exec({ prespawn: 1 });
  let node: BotsNode | undefined;
  after(async () => { await node?.crash(); v8.close(); await fake.stop(); await runtime.close(); });
  let guild = GUILD;
  let tokenPermissions: string | undefined = String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS), channelFailure = false, manages = true;
  fake.handler = req => {
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const code = new URLSearchParams(req.body).get("code")!;
      return { body: code.startsWith("install") ? { access_token: "installer", guild: { id: guild, name: "Cool Server", system_channel_id: GENERAL, ...(tokenPermissions === undefined ? {} : { roles: [{ managed: true, tags: { bot_id: APP }, permissions: tokenPermissions }] }) } }
        : { access_token: `token-${code.split(":")[0]}`, refresh_token: "refresh", expires_in: 3600 } };
    }
    if (req.path === "/users/@me") return { body: req.headers.authorization === "Bearer token-ana" ? ANA : BO };
    if (req.path === "/users/@me/guilds") return { body: [GUILD, OWN].map(id => ({ id, name: "Cool Server", owner: manages })) };
    if (channelFailure && /\/guilds\/\d+\/channels$/.test(req.path)) return { status: 403, body: {} };
    if (/\/guilds\/\d+\/channels$/.test(req.path)) return { body: [{ id: GENERAL, name: "general", type: 0 }, { id: OTHER_CHANNEL, name: "games", type: 0 }] };
    if (/\/channels\/\d+$/.test(req.path)) return { body: { id: req.path.split("/").at(-1), guild_id: guild, name: "general", type: 0 } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase(), db = pool();
  const staticDir = tempDir(); writeFileSync(`${staticDir}/index.html`, "<html>public SPA</html>");
  node = await createNode({ node: "public-test", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), pool: v8, port: 0, internalSecret: "s",
    discord: { token: "test", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: fake.url, gateway: false },
    camelRun: { url: runtime.url, apiKey: runtime.apiKey, fetch: runtime.fetch },
    web: { publicUrl: origin, sessionSecret: secret, clientSecret: "test-secret", oauthBase: "https://discord.test", staticDir },
    ops: { token: "operator-test", watch: false }, ownerNotices: { send: false },
  });
  const base = node.url, ana = await signIn(base, "ana"), bo = await signIn(base, "bo");
  const call = async (method: string, path: string, data?: unknown, cookie = ana) => {
    const response = await fetch(`${base}${path}`, { method, redirect: "manual", headers: { cookie, "x-requested-with": "fetch", origin, "content-type": "application/json" }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const bot = (await call("POST", "/api/bots", { name: "Mochi", description: "PRIVATE DESCRIPTION" })).body;
  // This lifecycle covers pre-rollout bots on the shared Discord app.
  await db.query("update app_bots set own_app_required = false where bot = $1", [bot.id]);
  const path = `/api/bots/${bot.id}/public-link`;
  const count = async (table: string, where = "", args: unknown[] = []) => Number((await db.query(`select count(*) from ${table} where bot = $1 ${where}`, [bot.id, ...args])).rows[0].count);
  const add = async (code: string, g?: string) => {
    const path = g ? `/b/${code}/add?guild=${g}` : (await call("GET", `/api/public-bots/${code}`, undefined, "")).body.addUrl;
    let response = await fetch(new URL(path, base), { redirect: "manual" });
    if (response.status === 200) {
      const html = await response.text();
      const href = /href="([^"]+confirmed=[^"]+)"/.exec(html)![1].replaceAll("&amp;", "&");
      response = await fetch(new URL(href, base), { redirect: "manual" });
    }
    return new URL(response.headers.get("location")!);
  };
  const back = async (state: string, permissions = botPermissions({}, { sharedApp: true })) => {
    const response = await fetch(`${base}/auth/install/callback?${new URLSearchParams({ state, code: "install-code", guild_id: guild, permissions: String(permissions) })}`);
    return { status: response.status, html: await response.text() };
  };
  const pick = async (token: string, channel = GENERAL) => {
    if (!token) return { status: 200, html: "already updated" };
    const response = await fetch(`${base}/auth/install/channel`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token, channel }) });
    return { status: response.status, html: await response.text() };
  };
  let code = "";
  await t.test("turn-on refusals, owner/editor access and a private public projection", async () => {
    const reset = await call("POST", `${path}/code`);
    assert.equal(reset.status, 200); assert.equal(reset.body.why, "not_live"); assert.equal(reset.body.on, false);
    assert.equal((await call("PUT", path)).body.error.code, "not_live");
    assert.equal((await call("GET", path)).body.why, "not_live");
    assert.equal((await call("POST", `/api/bots/${bot.id}/release`, {})).status, 200);
    await db.query("update bot_versions set manifest = manifest || '{\"storage\":\"bot\"}' where bot = $1", [bot.id]);
    assert.equal((await call("PUT", path)).body.error.code, "needs_server_storage");
    await db.query(`update bot_versions set manifest = manifest || '{"storage":"server","commands":[{"name":"hello","description":"Say hi"},{"group":"game","name":"start","description":"Play"}]}' where bot = $1`, [bot.id]);
    await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'Own', 'test', 'test', 'disabled')", [APP, ANA.id]);
    await db.query("update discord_bots set app = $2 where bot = $1", [bot.id, APP]);
    assert.equal((await call("PUT", path)).body.error.code, "own_app");
    await db.query("update discord_bots set app = null, name = 'discord' where bot = $1", [bot.id]);
    assert.deepEqual((await call("PUT", path)).body.error, {
      code: "name_reserved", message: "Pick a name that isn't another bot's or Discord's first.",
    });
    await db.query("update discord_bots set name = 'mochi' where bot = $1", [bot.id]);
    assert.equal((await call("GET", path, undefined, bo)).status, 404);
    await db.query("insert into bot_shares (bot) values ($1)", [bot.id]);
    await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot.id, BO.id]);
    assert.equal((await call("GET", path, undefined, bo)).status, 200);
    assert.equal((await call("PUT", path, undefined, bo)).body.error.code, "owner_only");
    const on = await call("PUT", path); assert.equal(on.status, 200); code = new URL(on.body.url).pathname.split("/").at(-1)!;
    assert.match(code, /^[a-z0-9]{10}$/);
    assert.deepEqual(on.body, { on: true, url: `${origin}/b/${code}`, canTurnOn: true, servers: 0, available: true, page: {
      url: `${origin}/b/${code}`, ownApp: false, portalUrl: null,
      terms: { url: `${origin}/b/${code}/terms`, edited: false, updatedAt: on.body.page.terms.updatedAt },
      privacy: { url: `${origin}/b/${code}/privacy`, edited: false, updatedAt: on.body.page.privacy.updatedAt },
    } });
    await db.query("insert into bot_profiles (bot, bio, set_by) values ($1, 'About <mochi>', $2)", [bot.id, ANA.id]);
    await db.query("update app_bots set picture_hash = repeat('a', 64) where bot = $1", [bot.id]);
    const pub = (await call("GET", `/api/public-bots/${code}`, undefined, "")).body;
    assert.deepEqual(pub.bot.commands.map((c: { name: string }) => c.name), ["/mochi hello", "/mochi game start"]);
    assert.equal(pub.bot.about, "About <mochi>");
    for (const hidden of [bot.id, ANA.id, BO.id, "PRIVATE DESCRIPTION", "owner"]) assert.ok(!JSON.stringify(pub).includes(hidden), hidden);
    assert.equal((await call("PATCH", `/api/bots/${bot.id}`, { name: "dyno" })).body.error.code, "name_reserved");
    // A camel-looking name can't come to a live link by a rename either (T1); the name stays.
    for (const name of ["camelaiofficial", "camelbot2", "official-camelbot"]) {
      assert.deepEqual((await call("PATCH", `/api/bots/${bot.id}`, { name })).body.error,
        { code: "name_reserved", message: "Pick a name that doesn't look like camelBot's, Discord's or another bot's." }, name);
    }
    assert.equal((await call("GET", `/api/public-bots/${code}`, undefined, "")).body.bot.name, "mochi");
  });
  await t.test("own-app name checks leave existing Camel links alone; a camel-looking name can't turn one on", async () => {
    const links = new PublicLinks({ db, bots: {} as Bots, publicUrl: origin });
    const camelLooking = new Set(["camelbot", "camelbot-support", "camelai-official", "camelbuilder-helper", "camelb0t", "came1ai",
      "carnelbot", "official-camelbot", "camel-bot", "camel-ai"]);
    try {
      for (const name of [
        "midjourney", "camelbot", "mee6-bot", "camelbot-support", "camelai-official", "camelbuilder-helper", "camelb0t",
        "came1ai", "carnelbot", "official-camelbot", "dyn0", "rnee6", "camel-dice", "camel-bot", "camel-ai", "rnidjourney",
        "midjoumey", "midj0urney",
      ]) {
        await db.query("update discord_bots set name = $2 where bot = $1", [bot.id, name]);
        assert.equal((await call("GET", `/api/public-bots/${code}`, undefined, "")).status, 200, name);
        assert.equal((await call("GET", `/api/public-bots/${code}/terms`, undefined, "")).status, 200, name);
        assert.equal((await links.allowed(code, GUILD)).name, name);
        assert.equal((await links.view(bot.id)).page?.url, `${origin}/b/${code}`);
        await links.turnOff(bot.id, ANA.id, false);
        if (camelLooking.has(name)) {
          // S4: off, it can't come back on under that name; renamed, the same address does.
          await assert.rejects(links.turnOn(bot.id, ANA.id), { code: "name_reserved" }, name);
          await db.query("update discord_bots set name = 'mochi' where bot = $1", [bot.id]);
        }
        assert.equal((await links.turnOn(bot.id, ANA.id)).page?.url, `${origin}/b/${code}`, name);
      }
    } finally { await db.query("update discord_bots set name = 'mochi' where bot = $1", [bot.id]); }
  });
  await t.test("Discord previews, SPA and add state", async () => {
    const preview = await fetch(`${base}/b/${code}`, { headers: { "user-agent": "Discordbot/2.0" } });
    const html = await preview.text(); assert.match(html, /og:site_name" content="camelBots/); assert.match(html, /About &lt;mochi&gt;/); assert.ok(!html.includes(ANA.id));
    assert.match(await (await fetch(`${base}/b/${code}`)).text(), /public SPA/);
    assert.match(await (await fetch(`${base}/b/${code}/add`, { headers: { "user-agent": "Discordbot/2.0" } })).text(), /og:title/);
    const link = await add(code, GUILD), state = decode(link.searchParams.get("state")!);
    assert.equal(link.searchParams.get("scope"), "bot applications.commands identify");
    assert.equal(link.searchParams.get("guild_id"), GUILD); assert.equal(link.searchParams.get("disable_guild_select"), "true");
    assert.equal(state.k, "use"); assert.equal(state.c, code); assert.equal(state.b, undefined); assert.equal(state.u, undefined); assert.equal(state.g, GUILD);
    assert.ok(state.e > Date.now() + 29 * 60_000 && state.e <= Date.now() + 30 * 60_000);
  });
  await t.test("public callback and pick bind only the release, with no hello", async () => {
    await db.query("insert into bot_versions (bot, version, script, manifest) select bot, 2, script, manifest || '{\"moderation\":true}' from bot_versions where bot = $1 and version = 1", [bot.id]);
    const response = await back((await add(code)).searchParams.get("state")!);
    assert.equal(response.status, 200, response.html); assert.match(response.html, new RegExp(`/b/${code}/add`));
    const token = pickToken(response.html); assert.ok(token); assert.equal(decode(token).p, code);
    assert.equal(await count("bot_public_servers"), 0);
    for (const hidden of [bot.id, ANA.id]) assert.ok(!JSON.stringify(decode(token)).includes(hidden));
    assert.equal(BigInt((await add(code)).searchParams.get("permissions")!), botPermissions({}, { sharedApp: true }), "ask only for the release");
    const done = await pick(token); assert.equal(done.status, 200, done.html); assert.match(done.html, /@mochi is in #general/);
    assert.match(done.html, /Make your own bot/); assert.match(done.html, new RegExp(`/b/${code}/make`));
    for (const hidden of [bot.id, ANA.id]) assert.ok(!done.html.includes(hidden));
    const make = (await fetch(`${base}/b/${code}/make`, { redirect: "manual" })).headers.get("location")!;
    assert.equal(make, `/new?ref=public-${code}`);
    assert.equal((await db.query("select version from bot_releases where bot = $1", [bot.id])).rows[0].version, 1);
    assert.equal(await count("bot_versions"), 2);
    assert.equal((await db.query("select added_by from bot_public_servers where bot = $1", [bot.id])).rows[0].added_by, BO.id);
    assert.equal(await count("bot_installs"), 0);
    const servers = (await call("GET", `/api/bots/${bot.id}/public-servers?q=COOL`)).body;
    assert.equal(servers.servers.length, 1); assert.equal(servers.servers[0].addedBy.name, "Bo");
    assert.equal(servers.servers[0].people7d, 0);
    const grant = await back((await add(code, GUILD)).searchParams.get("state")!, MODERATION_PERMISSIONS);
    await pick(pickToken(grant.html)!);
    assert.equal(grant.status, 200);
    assert.match(grant.html, /Updated: mochi can now/);
    assert.equal(pickToken(grant.html), undefined);
    const consent = await publicServers(db, bot.id, origin);
    await consent.load?.();
    assert.equal(consent.servers.get(GUILD), BOT_PERMISSIONS | SHARED_APP_PERMISSIONS);
    assert.equal(await count("permission_notices", "and kind = 'public_add_queue'"), 1);
  });
  await t.test("round 2: a grant with no managed role never trusts redirect permissions", async () => {
    await db.query("update bot_public_servers set permissions = 0, capabilities = '{}' where bot = $1", [bot.id]);
    const state = (await add(code, GUILD)).searchParams.get("state")!;
    tokenPermissions = undefined;
    try {
      const response = await back(state, botPermissions({ moderation: true }));
      await pick(pickToken(response.html)!);
      const consent = (await db.query("select permissions, capabilities from bot_public_servers where bot = $1", [bot.id])).rows[0];
      assert.equal(consent.permissions, "0"); assert.deepEqual(consent.capabilities, []);
    } finally { tokenPermissions = String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS); }
  });
  await t.test("round 2: sealed names survive a publish and missing managed roles grant nothing", async () => {
    await db.query("update bot_public_servers set permissions = 0, capabilities = '{}' where bot = $1", [bot.id]);
    await db.query(`update bot_versions set manifest = manifest || '{"history":true,"roles":true}' where bot = $1 and version = 1`, [bot.id]);
    const state = (await add(code, GUILD)).searchParams.get("state")!;
    assert.deepEqual(new Set(decode(state).capabilities), new Set(["history", "roles"]));
    await db.query(`update bot_versions set manifest = manifest || '{"manageRoles":true}' where bot = $1 and version = 1`, [bot.id]);
    tokenPermissions = undefined;
    const missing = await back(state, botPermissions({ roles: true, manageRoles: true }));
    assert.match(missing.html, /Updated:/); assert.equal(pickToken(missing.html), undefined);
    let consent = (await db.query("select permissions, capabilities from bot_public_servers where bot = $1", [bot.id])).rows[0];
    assert.equal(consent.permissions, "0"); assert.deepEqual(consent.capabilities, []);
    tokenPermissions = String(botPermissions({ roles: true }, { sharedApp: true }));
    await back(state);
    consent = (await db.query("select capabilities from bot_public_servers where bot = $1", [bot.id])).rows[0];
    assert.deepEqual(new Set(consent.capabilities), new Set(["history", "roles"]));
    assert.equal((await call("GET", `/api/bots/${bot.id}/public-servers`)).body.servers[0].addedBy.id, undefined);
    await db.query("update bot_versions set manifest = manifest - 'history' - 'roles' - 'manageRoles' where bot = $1 and version = 1", [bot.id]);
    await db.query("update bot_public_servers set permissions = $2, capabilities = '{}' where bot = $1", [bot.id, String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS)]);
    tokenPermissions = String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS);
  });
  await t.test("round 2: guild permission unions exclude other bots' drafts", async () => {
    const other = (await call("POST", "/api/bots", { name: "draft-guard", description: "guard" }, bo)).body;
    // This lifecycle covers pre-rollout bots on the shared Discord app.
    await db.query("update app_bots set own_app_required = false where bot = $1", [other.id]);
    await call("POST", `/api/bots/${other.id}/release`, {}, bo);
    await db.query(`insert into bot_versions (bot, version, script, manifest) values ($1, 2, '', '{"moderation":true}')`, [other.id]);
    await new PgBotDirectory(db).bind(other.id, GUILD, [GENERAL]);
    assert.equal(BigInt((await add(code, GUILD)).searchParams.get("permissions")!) & MODERATION_PERMISSIONS, 0n);
    await new PgBotDirectory(db).unbind(other.id, GUILD);
  });
  await t.test("a guild grant preserves permissions needed only by another Camel bot", async () => {
    const other = (await call("POST", "/api/bots", { name: "union-guard", description: "guard" }, bo)).body;
    // This lifecycle covers pre-rollout bots on the shared Discord app.
    await db.query("update app_bots set own_app_required = false where bot = $1", [other.id]);
    await call("POST", `/api/bots/${other.id}/release`, {}, bo);
    await db.query("update bot_versions set manifest = manifest || '{\"moderation\":true}' where bot = $1", [other.id]);
    await db.query("update bot_versions set manifest = manifest - 'moderation' where bot = $1 and version = 2", [bot.id]);
    await db.query("insert into discord_bindings (bot, guild, channels) values ($1, $2, $3)", [other.id, GUILD, [GENERAL]]);
    try {
      const url = await add(code, GUILD);
      assert.equal(BigInt(url.searchParams.get("permissions")!) & MODERATION_PERMISSIONS, MODERATION_PERMISSIONS);
      await db.query("update bot_versions set manifest = manifest || '{\"moderation\":true}' where bot = $1 and version = 1", [bot.id]);
      tokenPermissions = url.searchParams.get("permissions")!;
      await pick(pickToken((await back(url.searchParams.get("state")!)).html)!);
      assert.equal(BigInt((await db.query("select permissions from bot_public_servers where bot = $1", [bot.id])).rows[0].permissions) & MODERATION_PERMISSIONS, 0n,
        "a release while Discord is open cannot borrow the other bot's consent");
    }
    finally {
      tokenPermissions = String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS);
      await db.query("update bot_versions set manifest = manifest - 'moderation' where bot = $1 and version = 1", [bot.id]);
      await new PgBotDirectory(db).unbind(other.id, GUILD);
      await db.query("update bot_versions set manifest = manifest || '{\"moderation\":true}' where bot = $1 and version = 2", [bot.id]);
    }
  });
  await t.test("a guild grant includes other bots, but neither URL nor role can grant unasked bits", async () => {
    assert.equal(BigInt((await add(code, GUILD)).searchParams.get("permissions")!) & MODERATION_PERMISSIONS, 0n, "guild links also use the release");
    const other = (await call("POST", "/api/bots", { name: "guard", description: "guard" }, bo)).body;
    // This lifecycle covers pre-rollout bots on the shared Discord app.
    await db.query("update app_bots set own_app_required = false where bot = $1", [other.id]);
    await call("POST", `/api/bots/${other.id}/release`, {}, bo);
    await db.query("update bot_versions set manifest = '{\"moderation\":true}' where bot = $1", [other.id]);
    await db.query("insert into discord_bindings (bot, guild, channels) values ($1, $2, $3)", [other.id, GUILD, [GENERAL]]);
    assert.equal(BigInt((await add(code, GUILD)).searchParams.get("permissions")!) & MODERATION_PERMISSIONS, MODERATION_PERMISSIONS);
    await db.query("update bot_versions set manifest = manifest || '{\"moderation\":true}' where bot = $1 and version = 1", [bot.id]);
    await db.query("update bot_public_servers set permissions = 0 where bot = $1", [bot.id]);
    tokenPermissions = String(BOT_PERMISSIONS);
    const denied = await back((await add(code)).searchParams.get("state")!, MODERATION_PERMISSIONS);
    await pick(pickToken(denied.html)!);
    assert.equal(BigInt((await db.query("select permissions from bot_public_servers where bot = $1", [bot.id])).rows[0].permissions), BOT_PERMISSIONS);
    tokenPermissions = String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS);
    await db.query("update bot_versions set manifest = manifest - 'moderation' where bot = $1 and version = 1", [bot.id]);
    await new PgBotDirectory(db).unbind(other.id, GUILD);
  });
  await t.test("a used pick cannot add again after the server removes the bot", async () => {
    await new PgBotDirectory(db).unbind(bot.id, GUILD);
    const token = pickToken((await back((await add(code)).searchParams.get("state")!)).html)!;
    await pick(token);
    await new PgBotDirectory(db).unbind(bot.id, GUILD);
    const expired = await pick(token);
    assert.match(expired.html, /This add already finished/);
    assert.match(expired.html, new RegExp(`/b/${code}/add`));
    assert.equal(pickToken(expired.html), undefined);
    assert.equal(await count("discord_bindings"), 0);
    await pick(pickToken((await back((await add(code)).searchParams.get("state")!)).html)!);
  });
  await t.test("listing 403 keeps other servers; only a real departure deletes them", async () => {
    const directory = new PgBotDirectory(db);
    channelFailure = true;
    const listed = await call("GET", `/api/guilds/${GUILD}/channels?bot=${bot.id}`);
    assert.equal(listed.status, 409, JSON.stringify(listed));
    assert.equal(await count("bot_public_servers"), 1);
    assert.equal(await directory.isInstalled(GUILD), false);
    channelFailure = false;
    await directory.guildRemoved(GUILD);
    assert.equal(await count("bot_public_servers"), 1); assert.equal(await count("discord_bindings"), 1);
    await directory.guildRemoved(GUILD, true);
    assert.equal(await count("bot_public_servers"), 0); assert.equal(await count("discord_bindings"), 0);
    await pick(pickToken((await back((await add(code)).searchParams.get("state")!)).html)!);
  });
  await t.test("server pages preserve timestamp precision and count people who used the bot", async () => {
    await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, guild, acted, worked, at)
      select $1, 1, kind, true, 1, 'test', person, $2, acted, true, now() - age from (values
        ($3::text, 'command', true, interval '1 hour'), ($4::text, 'command', true, interval '1 hour'),
        ($4::text, 'message', true, interval '2 hours'), ('quiet', 'message', false, interval '1 hour'),
        ('old', 'command', true, interval '8 days'), ('agent', 'agent', true, interval '1 hour')
      ) as used(person, kind, acted, age)`, [bot.id, GUILD, ANA.id, BO.id]);
    assert.equal((await call("GET", `/api/bots/${bot.id}/public-servers`)).body.servers[0].people7d, 1);
    await db.query(`insert into discord_guilds (guild, name, installed, member_count)
      select (110000000000000000::bigint + n)::text, 'Paged server ' || n, true, 100 from generate_series(1, 51) n`);
    await db.query(`insert into bot_public_servers (bot, guild, added_at)
      select $1, (110000000000000000::bigint + n)::text, '2026-11-09 01:02:03.123456+00'::timestamptz from generate_series(1, 51) n`, [bot.id]);
    const first = (await call("GET", `/api/bots/${bot.id}/public-servers?q=pAgEd`)).body;
    assert.equal(first.servers.length, 50); assert.ok(first.next); assert.equal(first.servers[0].members, 100);
    const last = (await call("GET", `/api/bots/${bot.id}/public-servers?q=paged&cursor=${first.next}`)).body;
    assert.equal(last.servers.length, 1); assert.equal(last.next, null);
    assert.equal(new Set([...first.servers, ...last.servers].map(s => s.guildId)).size, 51);
    assert.equal((await call("GET", `/api/bots/${bot.id}/public-servers?cursor=bad`)).status, 400);
    await db.query("delete from bot_public_servers where bot = $1 and guild <> $2", [bot.id, GUILD]);
  });
  await t.test("link-off and reset invalidate in-flight callbacks and pick forms", async () => {
    await new PgBotDirectory(db).unbind(bot.id, GUILD);
    const state = (await add(code)).searchParams.get("state")!, token = pickToken((await back(state)).html)!;
    await pick(token);
    await call("DELETE", path);
    assert.equal((await call("GET", `/api/public-bots/${code}`)).body.error.code, "link_off");
    assert.match((await back(state)).html, /This link doesn&#39;t work anymore/);
    assert.equal((await pick(token)).status, 404);
    assert.equal(await count("bot_public_servers"), 1);
    await call("PUT", path);
    const old = code; const changed = await call("POST", `${path}/code`); code = new URL(changed.body.url).pathname.split("/").at(-1)!;
    assert.notEqual(code, old); assert.equal((await call("GET", `/api/public-bots/${old}`)).status, 404);
    assert.equal((await back(state)).status, 404); assert.equal((await pick(token)).status, 404);
    assert.equal((await back(seal({ k: "use", b: bot.id, c: code, e: Date.now() - 1 }))).status, 400);
  });
  await t.test("owner binding preserves consent, and removal blocks public installs", async () => {
    // The bots list marks a server someone else added the bot to (`other`): its owner has no owner's rights there, so
    // their dashboards leave it out. A server of the owner's own has no mark. The other server's id sorts first here.
    const marks = async (cookie = ana) => (await call("GET", `/api/bots/${bot.id}`, undefined, cookie)).body.bindings
      .map((binding: { guildId: string; channelId: string | null; other?: true }) => [binding.guildId, binding.channelId, binding.other ?? null]);
    await db.query("insert into discord_bindings (bot, guild, channels) values ($1, $2, $3)", [bot.id, OWN, [GENERAL]]);
    assert.deepEqual(await marks(), [[GUILD, GENERAL, true], [OWN, GENERAL, null]]);
    assert.deepEqual((await call("GET", "/api/bots")).body.find((listed: { id: string }) => listed.id === bot.id).bindings.map((binding: { other?: true }) => binding.other ?? null), [true, null]);
    assert.deepEqual(await marks(bo), await marks(), "the bot's editor is told the same");
    await db.query("delete from discord_bindings where bot = $1 and guild = $2", [bot.id, OWN]);
    manages = false;
    assert.equal((await call("POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: OTHER_CHANNEL })).status, 403);
    assert.equal(await count("bot_public_servers"), 1);
    manages = true;
    assert.equal((await call("POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: OTHER_CHANNEL })).status, 201);
    assert.equal(await count("bot_public_servers"), 1);
    // The owner added a channel there themselves: it is still the other person's server, so both stay marked.
    assert.deepEqual(await marks(), [[GUILD, GENERAL, true], [GUILD, OTHER_CHANNEL, true]]);
    const page = await back((await add(code)).searchParams.get("state")!); assert.match(page.html, /Updated:/);
    assert.equal(await count("bot_public_servers"), 1, "owner and editor binds preserve consent");
    await new PgBotDirectory(db).unbind(bot.id, GUILD);
    const fresh = await back((await add(code)).searchParams.get("state")!); await pick(pickToken(fresh.html)!);
    assert.equal((await call("DELETE", `/api/bots/${bot.id}/public-servers/${GUILD}`, undefined, bo)).status, 204);
    assert.equal(await count("bot_public_servers"), 0); assert.equal(await count("discord_bindings"), 0);
    assert.equal((await db.query("select detail from bot_changes where bot = $1 and kind = 'public_server_removed' order by id desc limit 1", [bot.id])).rows[0].detail.server, "Cool Server");
    assert.equal((await db.query("select blocked_by from bot_public_blocks where bot = $1", [bot.id])).rows[0].blocked_by, BO.id);
    assert.match((await back((await add(code)).searchParams.get("state")!)).html, /maker removed it from this server/);
    assert.equal(await new PgBotDirectory(db).isInstalled(GUILD), true);
    await db.query("delete from bot_public_blocks where bot = $1", [bot.id]);
  });
  await t.test("conflicts, removal without a block, and leaving the server", async () => {
    const other = (await call("POST", "/api/bots", { name: "other", description: "other" }, bo)).body;
    // This lifecycle covers pre-rollout bots on the shared Discord app.
    await db.query("update app_bots set own_app_required = false where bot = $1", [other.id]);
    assert.ok(other.id);
    await call("POST", `/api/bots/${other.id}/release`, {}, bo);
    await db.query("update bot_versions set manifest = manifest || '{\"moderation\":true}' where bot = $1", [other.id]);
    await db.query("update discord_bots set name = 'mochi' where bot = $1", [other.id]);
    await db.query("insert into discord_bindings (bot, guild, channels) values ($1, $2, $3)", [other.id, GUILD, [GENERAL]]);
    const page = await back((await add(code)).searchParams.get("state")!);
    assert.match(page.html, /Give the other bots back their permissions/);
    assert.match((await pick(pickToken(page.html)!)).html, /This server already has a Camel bot called mochi/);
    assert.equal(await count("bot_public_servers"), 0, "name clashes leave no other-server row");
    await new PgBotDirectory(db).unbind(other.id, GUILD);
    await pick(pickToken(page.html)!);
    assert.equal((await call("DELETE", `${path}?remove=1`)).status, 200);
    assert.equal(await count("bot_public_servers"), 0); assert.equal(await count("bot_public_blocks"), 0); assert.equal(await count("discord_bindings"), 0);
    await call("PUT", path);
    await pick(pickToken((await back((await add(code)).searchParams.get("state")!)).html)!);
    await new PgBotDirectory(db).guildRemoved(GUILD, true);
    assert.equal(await count("bot_public_servers"), 0); assert.equal(await count("discord_bindings"), 0);
    await pick(pickToken((await back((await add(code)).searchParams.get("state")!)).html)!);
    assert.equal((await call("DELETE", `/api/bots/${bot.id}/bindings/${GUILD}/${GENERAL}`)).status, 204);
    assert.equal(await count("bot_public_servers"), 0);
    await pick(pickToken((await back((await add(code)).searchParams.get("state")!)).html)!);
    const host = new DiscordBotHost({ directory: new PgBotDirectory(db), applicationId: APP,
      rest: new DiscordRest({ token: "t", baseUrl: fake.url }), limiter: new SendLimiter(),
      leave: (id, server) => new PgBotDirectory(db).unbind(id, server),
      event: { kind: "message", bot: bot.id, guild: GUILD, channel: GENERAL, at: Date.now(), user: { id: BO.id, name: "Bo" },
        message: { id: snowflake(), content: "leave", mentionsBot: true } } });
    await host.leaveServer(GUILD);
    assert.equal(await count("bot_public_servers"), 0); assert.equal(await count("discord_bindings"), 0);
  });
  await t.test("reports are CSRF protected, rate limited and never store the address", async () => {
    const route = `/api/public-bots/${code}/report`;
    assert.equal((await fetch(`${base}${route}`, { method: "POST", body: JSON.stringify({ reason: "spam" }) })).status, 403);
    for (let n = 0; n < 5; n++) assert.equal((await call("POST", route, { reason: "spam", detail: "review me" }, "")).status, 204);
    assert.equal((await call("POST", route, { reason: "spam" }, "")).status, 429);
    const rows = (await db.query("select * from bot_public_reports where bot = $1", [bot.id])).rows;
    assert.match(rows[0].reporter, /^[a-f0-9]{64}$/); assert.ok(!JSON.stringify(rows).includes("127.0.0.1"));
    assert.equal((await publicReports(db))[0]!.key, `public_reports:${bot.id}`); assert.equal(CHECK_CLASS.public_reports, "product_signal");
    await db.query("update bot_public_reports set at = now() - interval '25 hours' where bot = $1", [bot.id]);
    assert.deepEqual(await publicReports(db), []);
  });
  await t.test("ops reads and the kill switch", async () => {
    await pick(pickToken((await back((await add(code)).searchParams.get("state")!)).html)!);
    const route = `/ops/public-links/${bot.id}/off`;
    assert.equal((await fetch(`${base}${route}`, { method: "POST" })).status, 401);
    const report = await fetch(`${base}/ops/public-links?bot=${bot.id}`, { headers: { authorization: "Bearer operator-test" } });
    assert.equal((await report.json()).links[0].servers, 1);
    const blocked = await fetch(`${base}${route}`, { method: "POST", headers: { authorization: "Bearer operator-test", "content-type": "application/json" }, body: JSON.stringify({ remove: false, reason: "review" }) });
    assert.equal(blocked.status, 200);
    const event: MessageEvent = { kind: "message", bot: bot.id, guild: GUILD, channel: GENERAL, at: Date.now(), user: { id: BO.id, name: "Bo" }, message: { id: snowflake(), content: "hello", mentionsBot: true } };
    const dropped = await node!.dispatcher.dispatch(event);
    assert.equal(dropped.ran, false); assert.match("reason" in dropped ? dropped.reason : "", /team blocked/);
    const strangerDm = await node!.dispatcher.dispatch({ ...event, guild: null, user: { id: "300000000000000099", name: "Stranger" }, message: { ...event.message, id: snowflake() } });
    assert.equal(strangerDm.ran, false); assert.match("reason" in strangerDm ? strangerDm.reason : "", /team blocked/);
    const ownerDm = await node!.dispatcher.dispatch({ ...event, guild: null, user: { id: ANA.id, name: "Ana" }, message: { ...event.message, id: snowflake() } });
    assert.ok(ownerDm.ran, JSON.stringify(ownerDm));
    await db.query("insert into bot_shares (bot) values ($1) on conflict do nothing", [bot.id]);
    await db.query("insert into bot_collaborators (bot, person) values ($1, $2) on conflict do nothing", [bot.id, BO.id]);
    const editorDm = await node!.dispatcher.dispatch({ ...event, guild: null, message: { ...event.message, id: snowflake() } });
    assert.ok(editorDm.ran, JSON.stringify(editorDm));
    await db.query("delete from bot_collaborators where bot = $1", [bot.id]);
    // Removal can land after routing, but before the queued handler reads its metadata.
    await db.query("update bot_public_links set blocked_at = null where bot = $1", [bot.id]);
    const metadata = node!.versions.releasedMetadata.bind(node!.versions);
    let reads = 0;
    node!.versions.releasedMetadata = async id => {
      if (++reads === 2) {
        const off = await fetch(`${base}${route}`, { method: "POST", headers: { authorization: "Bearer operator-test", "content-type": "application/json" }, body: JSON.stringify({ remove: true, reason: "reports reviewed" }) });
        assert.equal(off.status, 200, await off.text());
      }
      return metadata(id);
    };
    try {
      const queued = await node!.dispatcher.dispatch({ ...event, message: { ...event.message, id: snowflake() } });
      assert.equal(queued.ran, false); assert.match("reason" in queued ? queued.reason : "", /team blocked/);
    } finally { node!.versions.releasedMetadata = metadata; }
    assert.equal(await count("discord_bindings"), 0);
    assert.equal((await db.query("select blocked_by from bot_public_blocks where bot = $1", [bot.id])).rows[0].blocked_by, "team");
  });
  await t.test("notices stop after the first five and respect opt-out", async () => {
    await db.query("delete from bot_public_blocks where bot = $1", [bot.id]);
    assert.equal((await call("PUT", path)).body.error.code, "public_link_blocked");
    assert.equal((await call("POST", `${path}/code`)).body.error.code, "public_link_blocked");
    await fetch(`${base}/ops/public-links/${bot.id}/unblock`, { method: "POST", headers: { authorization: "Bearer operator-test" } });
    await call("PUT", path);
    for (let n = 4; n <= 9; n++) {
      guild = `10000000000000000${n}`;
      await pick(pickToken((await back((await add(code)).searchParams.get("state")!)).html)!);
    }
    assert.equal(await count("permission_notices", "and kind = 'public_add_queue'"), 5);
    await db.query("update users set notify_offline = false where id = $1", [ANA.id]);
    const notices = new OwnerNotices({ db, publicUrl: origin, rest: new DiscordRest({ token: "t", baseUrl: fake.url }), ownership: {} as never, send: false });
    await notices.deliverPublicAdds();
    assert.equal(await count("permission_notices", "and kind = 'public_add' and result = 'skipped'"), 5);
    assert.match(publicAddNotice({ id: bot.id, name: "mochi" }, "Cool Server", 1240, origin).text, /mochi was added to Cool Server \(1,240 members\). See where it's used in its Settings./);
  });
  await t.test("flag off refuses adds but preserves reading, removal and the kill switch", async () => {
    const state = (await add(code)).searchParams.get("state")!;
    await new PgBotDirectory(db).unbind(bot.id, guild);
    const token = pickToken((await back(state)).html)!;
    await pick(token);
    const kept = await count("discord_bindings");
    await node!.crash(); node = undefined;
    const { createApi } = await import("../src/api/api.ts"); const { Auth } = await import("../src/api/auth.ts");
    const bots = { worked: async () => ({ owner: ANA.id }), owned: async () => ({}), syncServer: async () => {} } as unknown as Bots;
    const links = new PublicLinks({ db, bots, publicUrl: origin, mode: "off" });
    const api = createApi({ auth: new Auth({ db, publicUrl: origin, clientId: APP, clientSecret: "t", sessionSecret: secret }), bots, ideas: {} as never,
      directory: new PgBotDirectory(db), publicUrl: origin, discord: { clientId: APP, clientSecret: "t" }, publicLinks: links });
    const view = await api(new Request(origin + path, { headers: { cookie: ana } }));
    assert.equal(view?.status, 200); assert.equal((await view!.json()).available, false);
    assert.equal((await links.servers(bot.id)).servers.length, kept);
    assert.deepEqual(await links.alreadyHere(guild, BO.id), []);
    await assert.rejects(links.bindHere(bot.id, guild, OTHER_CHANNEL, BO.id), /Public links are off/);
    await assert.rejects(links.turnOn(bot.id, ANA.id), /Public links are off/);
    assert.equal((await links.turnOn(bot.id, ANA.id, true)).available, false);
    for (const route of [`/b/${code}`, `/api/public-bots/${code}`, `/b/${code}/add`, `/auth/install/callback?state=${encodeURIComponent(state)}`]) {
      assert.equal((await api(new Request(origin + route)))?.status, 404);
    }
    const picked = await api(new Request(origin + "/auth/install/channel", { method: "POST", headers: { origin }, body: new URLSearchParams({ t: token, channel: GENERAL }) }));
    assert.equal(picked?.status, 404);
    assert.equal(await count("discord_bindings"), kept);
    await links.remove(bot.id, guild, ANA.id);
    assert.equal(await count("discord_bindings"), kept - 1);
    const { opsHandler } = await import("../src/ops/api.ts");
    const ops = opsHandler({ db, token: "test", publicLinks: links });
    const killed = await ops(new Request(`${origin}/ops/public-links/${bot.id}/off`, { method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" }, body: JSON.stringify({ remove: true, reason: "test" }) }));
    assert.equal(killed?.status, 200);
    assert.equal(await count("discord_bindings"), 0);
  });
});

test("public server consent and default safety limits follow the target server", async () => {
  const fake = await new FakeRest().start(); after(() => fake.stop());
  fake.handler = req => req.path === "/users/@me" ? { body: { id: APP, username: "camel" } } : req.method === "PUT" ? { status: 204 } : undefined;
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi", name: "mochi" }); await directory.bind("mochi", GUILD, [GENERAL]); await directory.bind("mochi", OWN, [OTHER_CHANNEL]);
  const event: MessageEvent = { kind: "message", bot: "mochi", guild: GUILD, channel: GENERAL, at: Date.now(), user: { id: ANA.id, name: "Ana" }, message: { id: snowflake(), content: "ban", mentionsBot: true } };
  const consent = { name: "mochi", url: `${origin}/b/abcdefghij/add`, servers: new Map([[GUILD, 0n]]), capabilities: new Map([[GUILD, new Set<string>()]]) };
  const make = () => new DiscordBotHost({ rest: new DiscordRest({ token: "test", baseUrl: fake.url }), applicationId: APP, directory, event,
    capabilities: { moderation: true }, publicConsent: consent, limiter: new SendLimiter({ limit: 1000 }) });
  await assert.rejects(make().ban(GUILD, BO.id, {}), /This server hasn't allowed mochi to ban, kick and time out members.*abcdefghij\/add\?guild=/);
  await make().ban(OWN, BO.id, {});
  consent.capabilities.get(GUILD)!.add("moderation");
  consent.servers.set(GUILD, MODERATION_PERMISSIONS); await make().ban(GUILD, BO.id, {});
  consent.capabilities.get(GUILD)!.delete("moderation"); consent.servers.set(GUILD, MODERATION_PERMISSIONS & ~(1n << 2n)); await assert.rejects(make().ban(GUILD, BO.id, {}), HostError);
  consent.capabilities.get(GUILD)!.add("moderation");
  consent.servers.set(GUILD, MODERATION_PERMISSIONS);
  directory.otherServers.set("mochi", new Set([GUILD]));
  directory.safetyLimits = async () => ({ moderationPerMinute: 300, queue: false, breaker: { members: 100, channels: 25, roles: 25, expressions: 50, events: 25, messages: 2500, joins: 250, voice: 300, ranks: 300, erlc: 100 } });
  // Two bans already went through, one in each server. Both count toward the shared-app limit.
  for (let n = 2; n < 10; n++) await make().ban(GUILD, BO.id, {});
  await assert.rejects(make().ban(GUILD, BO.id, {}), { message: camelRuleMessage.camel_app_kick_ban });
  assert.equal(await directory.breaker("mochi", GUILD), null);
  // The public members breaker includes timeouts. Nine bans here plus eleven timeouts use its twenty.
  for (let n = 0; n < 11; n++) await make().timeout(GUILD, BO.id, 60, {});
  await assert.rejects(make().timeout(GUILD, BO.id, 60, {}), /paused|stopped/i);
  assert.equal((await directory.breaker("mochi", GUILD))?.max, 20);
  await directory.upsertBot({ id: "rates", name: "rates" });
  await directory.bind("rates", GUILD, [GENERAL]); await directory.bind("rates", OWN, [OTHER_CHANNEL]);
  const rate = new SendLimiter({ limit: 300, windowMs: 60_000, what: "moderation and role actions" });
  const rates = () => new DiscordBotHost({ rest: new DiscordRest({ token: "test", baseUrl: fake.url }), applicationId: APP, directory,
    event: { ...event, bot: "rates" }, capabilities: { moderation: true }, publicConsent: consent,
    moderationLimiter: rate, limiter: new SendLimiter({ limit: 1000 }) });
  for (let n = 0; n < 120; n++) await rates().unban(GUILD, BO.id, {});
  await assert.rejects(rates().unban(GUILD, BO.id, {}), /120 moderation and role actions.*Other servers use the default limits/);
  await rates().unban(OWN, BO.id, {});
});
