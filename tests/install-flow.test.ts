// Adding a bot to Discord on a real node (Postgres, v8-exec), with Discord faked at its HTTP boundary: the install
// (Discord's own server picker, then the channel picked on the bot's page; a voice bot goes in every channel; links from
// before webhook.incoming was dropped still finish) and `/camel add` and `/camel remove`.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Agents } from "@camelai/run";
import { draftKey } from "../src/api/builder.ts";
import { Bots } from "../src/api/bots.ts";
import { Drafts } from "../src/api/drafts.ts";
import { ApiError } from "../src/api/http.ts";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { InteractionType, OptionType } from "../src/discord/api.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { BOT_PERMISSIONS, CHANNEL_PERMISSIONS, LocalTokenVault, MODERATION_PERMISSIONS, ROLE_PERMISSIONS, SHARED_APP_PERMISSIONS } from "../src/discord/index.ts";
import { randomBytes } from "node:crypto";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const OTHER_GUILD = "100000000000000003";
const GENERAL = "200000000000000002";
const PLAYGROUND = "200000000000000003";
const VOICE = "200000000000000009";
/** A channel Discord says the app can't view (Missing Access). */
const HIDDEN = "200000000000000099";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};

test("Add to Discord in one screen, and /camel add and remove", { skip, timeout: 120_000 }, async t => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new LocalWorkerdExec();
  const keys = ed25519();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });

  // What the next install code's token response says: the guild the bot joined (its system channel), and on a link
  // from before webhook.incoming was dropped, the webhook made in the channel picked.
  let install: { guild: string; system?: string; webhook?: Record<string, string> } = { guild: GUILD };
  /** Who authorized on Discord's screen (identify). */
  let installer: (typeof USERS)[keyof typeof USERS] = USERS.ana;
  let globalCommands: any[] = [];
  const apps = new FakeApps();
  // An own app's client secret, as Discord knows it (null: reset since).
  let ownSecret: string | null = "own-client-secret-0123456789";
  discord.handler = async req => {
    if (req.path === `/applications/${APP}/commands`) {
      if (req.method === "GET") return { body: globalCommands };
      if (req.method === "POST") { globalCommands = [{ ...req.body, id: "900000000000000001" }]; return { body: globalCommands[0] }; }
    }
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const form = new URLSearchParams(req.body);
      const [client, secret] = Buffer.from(String(req.headers.authorization).replace(/^Basic /, ""), "base64").toString().split(":");
      if (client && apps.byId(client)) {
        if (secret !== ownSecret) return { status: 401, body: { error: "invalid_client" } };
        if (form.get("grant_type") === "client_credentials") return { body: { access_token: "cc", token_type: "Bearer", scope: "identify" } };
      }
      if (form.get("grant_type") === "authorization_code" && form.get("code")!.startsWith("install-")) {
        return { body: { access_token: "installer", guild: { id: install.guild, name: "Test server", icon: null, system_channel_id: install.system ?? null }, ...(install.webhook ? { webhook: install.webhook } : {}) } };
      }
      const user = form.get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) return { body: [{ id: GUILD, name: "Test server", icon: null, owner: true }] };
    if (req.path === "/users/@me" && req.headers.authorization === "Bearer installer") return { body: installer };
    if (req.path === `/guilds/${GUILD}/channels` || req.path === `/guilds/${OTHER_GUILD}/channels`) {
      return { body: [{ id: GENERAL, name: "general", type: 0, position: 0 }, { id: PLAYGROUND, name: "playground", type: 0, position: 1 }, { id: VOICE, name: "Voice", type: 2 }] };
    }
    if (req.path === `/channels/${HIDDEN}`) return { status: 403, body: { code: 50001, message: "Missing Access" } };
    if (req.method === "DELETE" && req.path.startsWith("/webhooks/")) return { status: 204 };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };

  const { pool } = await testDatabase();
  const publicUrl = "https://bots.example";
  node = await createNode({
    node: "install-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
  });
  const base = node.url;

  // `/camel` is registered as the node starts, as a global command.
  await until(() => globalCommands.length === 1);
  assert.deepEqual([globalCommands[0].name, globalCommands[0].options.map((o: { name: string }) => o.name)], ["camel", ["create", "add", "remove", "help"]]);

  const signIn = (user: keyof typeof USERS) => signInAt(base, user);
  const ana = await signIn("ana");
  const bo = await signIn("bo");
  const call = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, redirect: "manual",
      headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const bot = (await call(ana, "POST", "/api/bots", { name: "Counter Bot", description: "Counts things" })).body;
  const back = async (cookie: string, state: string, code = "install-1", guild = GUILD) =>
    (await fetch(`${base}/auth/install/callback?code=${code}&state=${encodeURIComponent(state)}&guild_id=${guild}`, { headers: { cookie }, redirect: "manual" })).headers.get("location")!;
  const link = async (query = "") => new URL((await call(ana, "GET", `/api/bots/${bot.id}/install${query}`)).body.url);

  // The link: Discord's screen picks the server (no webhook.incoming: its channel picker read as "add a webhook").
  const first = await link();
  assert.equal(first.searchParams.get("scope"), "bot applications.commands identify");
  assert.equal(first.searchParams.get("guild_id"), null);

  await t.test("the install link accepts one list of up to 20 distinct offered config keys", async t => {
    const keys = ["a".repeat(64), ...Array.from({ length: 19 }, (_, i) => `setting_${i}A`)];
    const stateOf = (url: URL) => JSON.parse(Buffer.from(url.searchParams.get("state")!.split(".")[0]!, "base64url").toString());
    assert.equal(Object.hasOwn(stateOf(first), "t"), false);
    assert.equal(Object.hasOwn(stateOf(first), "th"), false);
    // The full list is well-formed, but this bot has never offered these keys.
    const unavailable = await call(ana, "GET", `/api/bots/${bot.id}/install?testSettings=${keys.join(",")}`);
    assert.deepEqual([unavailable.status, unavailable.body.error.code], [409, "config_conflict"]);
    t.mock.method(Bots.prototype, "testSettings", async () => keys.map(key => ({ key, value: true, live: false, field: { type: "boolean", label: key, default: false } })));
    assert.deepEqual(stateOf(await link(`?testSettings=${keys.join(",")}`)).t, keys);
    for (const value of ["", "a,", "a,a", "Upper", "a-b", "a,%20b", "a".repeat(65), [...keys, "extra"].join(","), "a&testSettings=b"]) {
      const answer = await call(ana, "GET", `/api/bots/${bot.id}/install?testSettings=${value}`);
      assert.deepEqual([answer.status, answer.body.error.code], [400, "invalid_request"], value);
      assert.match(answer.body.error.message, /testSettings/);
    }
  });

  // Back from it: the app is in the server, and the bot's page opens its channel picker there, suggesting the server's
  // system channel. Nothing is released or bound until the channel is picked.
  install = { guild: GUILD, system: GENERAL };
  assert.equal(await back(ana, first.searchParams.get("state")!), `/bots/${bot.id}?installed=1&guildId=${GUILD}&suggest=${GENERAL}`);
  let current = (await call(ana, "GET", `/api/bots/${bot.id}`)).body;
  assert.deepEqual([current.releasedVersion, current.bindings], [null, []]);
  assert.equal((await pool().query("select installed from discord_guilds where guild = $1", [GUILD])).rows[0].installed, true);
  assert.equal(discord.find("DELETE", /\/webhooks\//).length, 0);
  // Picked there (the web app releases, then binds): in the channel.
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/next-steps`)).body, { needsChannel: true, voice: null });
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/release`, {})).status, 200);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: GENERAL })).status, 201);
  current = (await call(ana, "GET", `/api/bots/${bot.id}`)).body;
  assert.equal(current.releasedVersion, 1);
  assert.deepEqual(current.bindings, [{ guildId: GUILD, guildName: "Test server", channelId: GENERAL, channelName: "general", camelInstalled: true }]);
  assert.ok(discord.find("POST", `/applications/${APP}/guilds/${GUILD}/commands`).some(request => request.body.name === "counter-bot"));

  // It asks for the basic permissions, and on the shared app Change Nickname (its look in Discord); a bot whose newest
  // version declares `channels` asks for what makes channels too.
  assert.equal(first.searchParams.get("permissions"), String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS));
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/changes`)).body.capabilities, []);
  await pool().query(`update bot_versions set manifest = manifest || '{"channels": true}' where bot = $1`, [bot.id]);
  assert.equal((await link()).searchParams.get("permissions"), String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS | CHANNEL_PERMISSIONS));
  await pool().query(`update bot_versions set manifest = manifest - 'channels' || '{"moderation": true, "roles": true}' where bot = $1`, [bot.id]);
  assert.equal((await link()).searchParams.get("permissions"), String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS | MODERATION_PERMISSIONS | ROLE_PERMISSIONS));
  await pool().query(`update bot_versions set manifest = manifest - 'moderation' - 'roles' where bot = $1`, [bot.id]);

  // Next time too, nothing is preselected (the last server used was easy to take for another with a near-identical
  // name); a server picked here is locked.
  const again = await link();
  assert.deepEqual([again.searchParams.get("guild_id"), again.searchParams.get("disable_guild_select")], [null, null]);
  const locked = await link(`?guildId=${OTHER_GUILD}`);
  assert.deepEqual([locked.searchParams.get("guild_id"), locked.searchParams.get("disable_guild_select")], [OTHER_GUILD, "true"]);
  // Another camel bot in a server the user's bots are in, a moderation bot: the link asks for its permissions too, since
  // camel is in the server already and Discord sets its role there to exactly what is ticked. A server picked here
  // where that bot isn't: only this one's.
  const mod = "b00000000000000d1";
  await pool().query("insert into app_bots (bot, owner) values ($1, $2)", [mod, USERS.bo.id]);
  await pool().query("insert into discord_bots (bot, name) values ($1, 'mod')", [mod]);
  await pool().query(`insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{"moderation": true}')`, [mod]);
  await pool().query("insert into discord_bindings (guild, bot, channels) values ($1, $2, '{}')", [GUILD, mod]);
  assert.equal((await link()).searchParams.get("permissions"), String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS | MODERATION_PERMISSIONS));
  assert.equal((await link(`?guildId=${GUILD}`)).searchParams.get("permissions"), String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS | MODERATION_PERMISSIONS));
  assert.equal((await link(`?guildId=${OTHER_GUILD}`)).searchParams.get("permissions"), String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS));
  for (const table of ["discord_bindings", "bot_versions", "discord_bots", "app_bots"]) await pool().query(`delete from ${table} where bot = $1`, [mod]);

  // A link made before webhook.incoming was dropped (they lived 30 minutes): the channel picked on Discord's screen
  // counts, and its webhook is deleted with its own token. Already in the server, it only adds a channel: no new release.
  install = { guild: GUILD, webhook: { id: "700000000000000002", token: "t2", channel_id: PLAYGROUND, guild_id: GUILD } };
  assert.equal(await back(ana, again.searchParams.get("state")!), `/bots/${bot.id}?added=1&guildId=${GUILD}&channelId=${PLAYGROUND}`);
  current = (await call(ana, "GET", `/api/bots/${bot.id}`)).body;
  assert.equal(current.releasedVersion, 1);
  assert.deepEqual(current.bindings.map((binding: { channelId: string }) => binding.channelId), [GENERAL, PLAYGROUND]);
  await until(() => discord.find("DELETE", "/webhooks/700000000000000002/t2").length === 1);
  assert.equal(discord.find("DELETE", "/webhooks/700000000000000002/t2")[0]!.headers.authorization, undefined);

  // A legacy link's channel the bot can't live in: in the server, so its page opens the picker there, saying why.
  install = { guild: GUILD, webhook: { id: "700000000000000003", token: "t3", channel_id: VOICE, guild_id: GUILD } };
  const refused = new URL(await back(ana, again.searchParams.get("state")!), base);
  assert.deepEqual([refused.searchParams.get("installed"), refused.searchParams.get("guildId")], ["1", GUILD]);
  assert.match(refused.searchParams.get("installError")!, /not a text channel/);
  // Its webhook names another guild than the bot joined: not taken; the page's picker opens on the server it joined.
  install = { guild: GUILD, webhook: { id: "700000000000000004", token: "t4", channel_id: GENERAL, guild_id: OTHER_GUILD } };
  assert.equal(await back(ana, again.searchParams.get("state")!), `/bots/${bot.id}?installed=1&guildId=${GUILD}`);
  // Back in another browser (Discord's own, say), signed in as nobody or as someone else: the Discord account that
  // authorized must be the owner's. Then a page of its own says how it went, needing no session: which server (so a
  // wrong pick shows), the channel to pick next, and a way to add it to another server instead.
  const page = async (cookie: string | null, state: string, code = "install-2", guild = GUILD) => {
    const response = await fetch(`${base}/auth/install/callback?code=${code}&state=${encodeURIComponent(state)}&guild_id=${guild}`, { headers: cookie ? { cookie } : {}, redirect: "manual" });
    return { status: response.status, location: response.headers.get("location"), text: await response.text(), cache: response.headers.get("cache-control") };
  };
  install = { guild: GUILD, system: GENERAL };
  const pickNext = await page(null, again.searchParams.get("state")!);
  assert.deepEqual([pickNext.status, pickNext.location, pickNext.cache], [200, null, "no-store"]);
  assert.match(pickNext.text, /Added to Test server: pick its channel/);
  assert.match(pickNext.text, /<b>Test server<\/b><small>Server<\/small>/);
  // It picks the channel itself, with no sign-in: the text channels the app can see, #general picked.
  assert.ok(pickNext.text.includes(`<select id="pick" name="channel"><option value="${GENERAL}" selected>#general</option><option value="${PLAYGROUND}">#playground</option></select>`), pickNext.text);
  assert.ok(pickNext.text.includes(`href="/bots/${bot.id}/add">Wrong server? Add it to another`), pickNext.text);
  const pickToken = /name="t" value="([^"]+)"/.exec(pickNext.text)![1]!;
  const pick = async (channel: string, origin: string | null = publicUrl, token = pickToken) => {
    const response = await fetch(`${base}/auth/install/channel`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...(origin ? { origin } : {}) }, body: new URLSearchParams({ t: token, channel }) });
    return { status: response.status, text: await response.text() };
  };
  // Another site's form is refused; a token that isn't the picker's (an install's state) is an expired page.
  assert.equal((await pick(GENERAL, "https://evil.example")).status, 403);
  assert.equal((await pick(GENERAL, null)).status, 403);
  assert.match((await pick(GENERAL, publicUrl, again.searchParams.get("state")!)).text, /This page expired/);
  // A channel it can't use: the page again, saying why, with the list as it is now (what can be picked).
  const notText = await pick(VOICE);
  assert.equal(notText.status, 200);
  assert.match(notText.text, /<div class="notice" role="alert">That channel is not a text channel of that server<\/div>/);
  assert.ok(notText.text.includes(`<option value="${GENERAL}" selected>#general</option>`));
  const hidden = await pick(HIDDEN);
  assert.match(hidden.text, /class="notice" role="alert">the camel bots app can&#39;t see that channel: it&#39;s private/);
  // Picked: in the channel, and the page says where and how to try it.
  const picked = await pick(PLAYGROUND);
  assert.equal(picked.status, 200);
  assert.match(picked.text, /@counter-bot is live in #playground/);
  assert.match(picked.text, /On Test server\. Type \/ in #playground to use its commands, and ask a friend to try it\./);
  assert.ok(picked.text.includes(`href="https://discord.com/channels/${GUILD}/${PLAYGROUND}"`));
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}`)).body.bindings.map((binding: { channelId: string }) => binding.channelId), [GENERAL, PLAYGROUND]);
  install = { guild: GUILD, webhook: { id: "700000000000000009", token: "t9", channel_id: PLAYGROUND, guild_id: GUILD } };
  const elsewhere = await page(null, again.searchParams.get("state")!);
  assert.equal(elsewhere.status, 200);
  assert.match(elsewhere.text, /@counter-bot is in #playground/);
  assert.match(elsewhere.text, new RegExp(`https://discord.com/channels/${GUILD}/${PLAYGROUND}`));
  installer = USERS.bo;
  const stranger = await page(bo, again.searchParams.get("state")!);
  assert.equal(stranger.status, 400);
  assert.match(stranger.text, /someone else&#39;s bot/);
  // Its ways on: try again, or pick the channel in the app.
  assert.match(stranger.text, new RegExp(`href="/bots/${bot.id}/add"`));
  assert.match(stranger.text, new RegExp(`href="/bots/${bot.id}\\?pick=1"`));
  installer = USERS.ana;
  // A state that isn't ours: a page saying the link expired.
  const forged = await page(null, "nope");
  assert.equal(forged.status, 400);
  assert.match(forged.text, /This link expired/);
  install = { guild: GUILD };

  // /camel, signed as Discord would.
  const camel = async (sub: string, value: string, user: (typeof USERS)[keyof typeof USERS], options: { type?: number; channel?: string; permissions?: string } = {}) => {
    const body = JSON.stringify({
      id: snowflake(), application_id: APP, type: options.type ?? InteractionType.APPLICATION_COMMAND, token: `tok-${snowflake()}`,
      guild_id: GUILD, channel_id: options.channel ?? GENERAL, member: { user, permissions: options.permissions ?? String(1n << 5n) },
      data: { name: "camel", type: 1, options: [{ name: sub, type: OptionType.SUB_COMMAND, options: [{ name: "bot", type: OptionType.STRING, value, ...(options.type === InteractionType.AUTOCOMPLETE ? { focused: true } : {}) }] }] },
    });
    const response = await fetch(`${base}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body });
    return (await response.json()).data;
  };
  // Autocomplete: the Discord user's own camel bots (their sign-in made their Discord id theirs).
  assert.deepEqual((await camel("add", "", USERS.ana, { type: InteractionType.AUTOCOMPLETE })).choices, [{ name: "counter-bot", value: bot.id }]);
  assert.deepEqual((await camel("add", "", USERS.bo, { type: InteractionType.AUTOCOMPLETE })).choices, []);
  // Bo manages the server but owns no bots: Ana's isn't his to add.
  assert.match((await camel("add", bot.id, USERS.bo)).content, /no camel bots yet/);
  // Ana without Manage Server or Manage Channels: refused.
  assert.match((await camel("add", bot.id, USERS.ana, { permissions: "0" })).content, /Manage Server or Manage Channels/);

  // Remove from a channel, and add it back, from Discord.
  assert.deepEqual((await camel("remove", "", USERS.bo, { type: InteractionType.AUTOCOMPLETE, channel: PLAYGROUND })).choices, [{ name: "counter-bot", value: bot.id }]);
  assert.equal((await camel("remove", bot.id, USERS.bo, { channel: PLAYGROUND })).content, `counter-bot left <#${PLAYGROUND}>. It's still in its other channels in this server.`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}`)).body.bindings.map((binding: { channelId: string }) => binding.channelId), [GENERAL]);
  assert.equal((await camel("add", bot.id, USERS.ana, { channel: PLAYGROUND })).content, `counter-bot is in <#${PLAYGROUND}> now. Type / here to use its commands.`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}`)).body.bindings.map((binding: { channelId: string }) => binding.channelId), [GENERAL, PLAYGROUND]);
  assert.match((await camel("add", bot.id, USERS.ana, { channel: VOICE })).content, /can't live here/);

  // A bot under its own Discord app: one screen once the app's client secret is set, through the same callback.
  const own = apps.add({ owner: USERS.ana.id, username: "Tally" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: own.token })).status, 200);
  const made = await call(ana, "POST", "/api/bots", { appId: own.id, description: "Tallies" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const tally = made.body;
  assert.equal(tally.app.oneScreenInstall, false);
  assert.equal((await call(ana, "GET", `/api/bots/${tally.id}/install`)).body.error.code, "needs_client_secret");
  // Checked with Discord before it's kept; never sent back; sealed at rest.
  assert.equal((await call(ana, "PUT", `/api/apps/${own.id}/client-secret`, { secret: "not-the-secret-0123456789" })).body.error.code, "invalid_secret");
  assert.equal((await call(bo, "PUT", `/api/apps/${own.id}/client-secret`, { secret: ownSecret })).status, 404);
  const set = await call(ana, "PUT", `/api/apps/${own.id}/client-secret`, { secret: ownSecret });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual([set.body.clientSecret, set.body.installRedirectUri, set.body.oauthPortalUrl], [true, `${publicUrl}/auth/install/callback`, `https://discord.com/developers/applications/${own.id}/oauth2`]);
  assert.ok(!JSON.stringify(set.body).includes(ownSecret!));
  const stored = (await pool().query("select client_secret from discord_apps where application_id = $1", [own.id])).rows[0].client_secret as string;
  assert.ok(stored.startsWith("aes:") && !stored.includes(ownSecret!));
  assert.equal((await call(ana, "GET", `/api/bots/${tally.id}`)).body.app.oneScreenInstall, true);
  // Discord refuses its screen until our redirect is on the app's OAuth2 page, which only its owner can add: until
  // then, a 409 that says what to add where, and the add link picks the channel in camel bots instead.
  const missing = (await call(ana, "GET", `/api/bots/${tally.id}/install`)).body.error;
  assert.equal(missing.code, "needs_redirect");
  assert.ok(missing.message.includes(`${publicUrl}/auth/install/callback`) && missing.message.includes(`https://discord.com/developers/applications/${own.id}/oauth2`), missing.message);
  assert.equal((await fetch(`${base}/bots/${tally.id}/add`, { redirect: "manual", headers: { cookie: ana } })).headers.get("location"), `/bots/${tally.id}?pick=1`);
  own.redirects = [`${publicUrl}/auth/install/callback`];

  const ownLink = await link().then(() => call(ana, "GET", `/api/bots/${tally.id}/install`)).then(answer => new URL(answer.body.url));
  // Still the code grant without webhook.incoming (identify needs it): the app's client secret and our redirect.
  assert.deepEqual([ownLink.searchParams.get("client_id"), ownLink.searchParams.get("scope"), ownLink.searchParams.get("response_type")], [own.id, "bot applications.commands identify", "code"]);
  install = { guild: GUILD };
  const exchanges = discord.find("POST", "/oauth2/token").length;
  assert.equal(await back(ana, ownLink.searchParams.get("state")!), `/bots/${tally.id}?installed=1&guildId=${GUILD}`);
  // The code was the app's, exchanged with its secret.
  assert.equal(discord.find("POST", "/oauth2/token").slice(exchanges)[0]!.headers.authorization, `Basic ${Buffer.from(`${own.id}:${ownSecret}`).toString("base64")}`);
  assert.equal((await call(ana, "POST", `/api/bots/${tally.id}/release`, {})).status, 200);
  assert.equal((await call(ana, "POST", `/api/bots/${tally.id}/bindings`, { guildId: GUILD, channelId: GENERAL })).status, 201);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${tally.id}`)).body.bindings.map((binding: { channelId: string }) => binding.channelId), [GENERAL]);

  // Reset in the portal since: the secret is forgotten, and the page picks channels itself again.
  ownSecret = null;
  assert.match(decodeURIComponent(await back(ana, ownLink.searchParams.get("state")!)), /installError=Discord stopped accepting the app's client secret/);
  assert.equal((await call(ana, "GET", `/api/apps/${own.id}`)).body.clientSecret, false);
  // And removing it is the owner's too.
  ownSecret = "own-client-secret-0123456789";
  await call(ana, "PUT", `/api/apps/${own.id}/client-secret`, { secret: ownSecret });
  assert.equal((await call(ana, "DELETE", `/api/apps/${own.id}/client-secret`)).body.clientSecret, false);

  // `/camel remove` in its last channel there: it's out of the server, and its own app stays a member.
  assert.equal((await camel("remove", tally.id, USERS.bo)).content, `${tally.name} left <#${GENERAL}>, its last channel in this server. Its own Discord app, Tally, stays in the server.`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${tally.id}`)).body.bindings, []);

  // A voice bot whose code reads no channel: no channel to pick. It goes in every channel of the server it was added
  // to (its commands work in all of them), and the page says what to do next in a call, from its manifest and code.
  const echo = (await call(ana, "POST", "/api/bots", { name: "echo", description: "Talks in voice" })).body;
  assert.equal((await call(ana, "POST", `/api/bots/${echo.id}/release`, {})).status, 200);
  await pool().query(`
    update bot_versions set handlers = '{command,speech}', script = script || ' ctx.voice.join(); ctx.voice.converse(e);',
      manifest = manifest || '{"listen": true, "speak": true, "wakeWords": ["computer"], "commands": [{"name": "join", "description": "Join your voice channel", "options": [{"name": "channel", "description": "A voice channel", "type": "channel", "channelTypes": ["voice"]}]}]}'
    where bot = $1`, [echo.id]);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${echo.id}/next-steps`)).body, {
    needsChannel: false, voice: { joinCommand: "/echo join", joinsByItself: false, names: ["echo", "computer"], addressedOnly: true, speaks: true },
  });
  const voiceLink = new URL((await call(ana, "GET", `/api/bots/${echo.id}/install`)).body.url);
  install = { guild: GUILD, system: GENERAL };
  assert.equal(await back(ana, voiceLink.searchParams.get("state")!), `/bots/${echo.id}?added=1&guildId=${GUILD}&allChannels=1`);
  // Every channel by the install, not its owner (auto): kept as such, so it reads no channel there.
  assert.deepEqual((await call(ana, "GET", `/api/bots/${echo.id}`)).body.bindings, [{ guildId: GUILD, guildName: "Test server", channelId: null, channelName: null, allChannels: true, auto: true, camelInstalled: true }]);
  assert.deepEqual((await pool().query("select all_channels, all_auto from discord_bindings where bot = $1", [echo.id])).rows, [{ all_channels: true, all_auto: true }]);
  // In another browser: its own page, with the steps.
  const voicePage = await fetch(`${base}/auth/install/callback?code=install-3&state=${encodeURIComponent(voiceLink.searchParams.get("state")!)}&guild_id=${GUILD}`, { redirect: "manual" });
  const voiceText = await voicePage.text();
  assert.equal(voicePage.status, 200);
  assert.match(voiceText, /@echo is in Test server/);
  assert.match(voiceText, /It&#39;s a voice bot, so it needs no text channel/);
  assert.match(voiceText, /<h2>What next<\/h2><ol><li>Join a voice channel/);
  assert.match(voiceText, /Type \/echo join/);
  assert.match(voiceText, /Start with its name: &quot;Echo, …&quot; \(or &quot;Computer&quot;\)/);
  // A bot that reads messages too picks its channel, voice or not.
  await pool().query("update bot_versions set handlers = '{command,speech,message}' where bot = $1", [echo.id]);
  assert.equal((await call(ana, "GET", `/api/bots/${echo.id}/next-steps`)).body.needsChannel, true);
  // Its live code reads messages now: the page asks its owner to pick channels there (it reads none meanwhile).
  assert.equal((await call(ana, "GET", `/api/bots/${echo.id}`)).body.bindings[0].pickChannels, true);
  // Installed again: it reads channels now, so the picker; the owner's pick takes the install's place, that channel only.
  assert.equal(await back(ana, voiceLink.searchParams.get("state")!, "install-4"), `/bots/${echo.id}?installed=1&guildId=${GUILD}&suggest=${GENERAL}`);
  assert.equal((await call(ana, "POST", `/api/bots/${echo.id}/bindings`, { guildId: GUILD, channelId: GENERAL })).status, 201);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${echo.id}`)).body.bindings, [{ guildId: GUILD, guildName: "Test server", channelId: GENERAL, channelName: "general", camelInstalled: true }]);
  // All channels picked by the owner: every channel, not the install's, and an install later leaves it so.
  assert.equal((await call(ana, "POST", `/api/bots/${echo.id}/bindings`, { guildId: GUILD, allChannels: true })).status, 201);
  await pool().query("update bot_versions set handlers = '{command,speech}' where bot = $1", [echo.id]);
  assert.match(await back(ana, voiceLink.searchParams.get("state")!, "install-5"), /added=1&guildId=\d+&allChannels=1$/);
  assert.deepEqual((await pool().query("select all_channels, all_auto from discord_bindings where bot = $1", [echo.id])).rows, [{ all_channels: true, all_auto: false }]);
  // A stranger's public voice install binds every channel from the release, with no owner session or draft release.
  await pool().query("update bot_versions set manifest = manifest || '{\"storage\":\"server\"}' where bot = $1", [echo.id]);
  const publicLink = (await call(ana, "PUT", `/api/bots/${echo.id}/public-link`)).body;
  assert.equal(publicLink.on, true);
  const code = new URL(publicLink.url).pathname.split("/").at(-1)!;
  // A bare add link goes to the public page first; its Add button carries the page's short-lived token.
  assert.equal((await fetch(`${base}/b/${code}/add`, { redirect: "manual" })).headers.get("location"), `/b/${code}`);
  const publicBot = await (await fetch(`${base}/api/public-bots/${code}`)).json() as { addUrl: string };
  const add = await fetch(new URL(publicBot.addUrl, base), { redirect: "manual" });
  const publicState = new URL(add.headers.get("location")!).searchParams.get("state")!;
  installer = USERS.bo;
  install = { guild: OTHER_GUILD };
  const publicPage = await fetch(`${base}/auth/install/callback?code=install-public&state=${encodeURIComponent(publicState)}&guild_id=${OTHER_GUILD}`);
  const publicText = await publicPage.text();
  assert.equal(publicPage.status, 200, publicText);
  assert.match(publicText, /@echo is in every channel/);
  assert.match(publicText, /Make your own bot/);
  assert.doesNotMatch(publicText, /name="channel"/);
  assert.deepEqual((await pool().query("select all_channels, all_auto from discord_bindings where bot = $1 and guild = $2", [echo.id, OTHER_GUILD])).rows, [{ all_channels: true, all_auto: true }]);
  assert.equal((await pool().query("select added_by from bot_public_servers where bot = $1 and guild = $2", [echo.id, OTHER_GUILD])).rows[0].added_by, USERS.bo.id);

  await t.test("a server-side install copies chosen test settings after release and tolerates a stale selection", async t => {
    const made = await call(ana, "POST", "/api/bots", { name: "greeter", description: "Greets members" });
    assert.equal(made.status, 201);
    const id = made.body.id, path = `/api/bots/${id}`, preview = `${path}/config?preview=true`;
    const db = pool();
    const runtime = new Agents({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch }).runtime;
    const volume = await new Drafts(db, runtime, bot => draftKey(publicUrl, bot)).volume(id);
    const source = `export const manifest = { storage: "server", config: {
      greeting: { type: "text", label: "Greeting", default: "Hello" }, enabled: { type: "boolean", label: "Enabled", default: true },
      farewell: { type: "text", label: "Farewell", default: "Bye" }
    } }; export default { async message() {} };`;
    await volume.write("bot.ts", source);
    await db.query("update app_bots set saved_snapshot = $2 where bot = $1", [id, camelRun.snapshot(volume.id, { "bot.ts": source })]);
    const { revision, schemaVersion } = (await call(ana, "GET", preview)).body;
    assert.equal((await call(ana, "PATCH", preview, { values: { greeting: "Welcome!", enabled: false, farewell: "See you!" }, revision, schemaVersion })).status, 200);
    const state = async (query = "") => {
      const link = await call(ana, "GET", `${path}/install${query}`);
      assert.equal(link.status, 200);
      return new URL(link.body.url).searchParams.get("state")!;
    };
    const overrides = async () => (await call(ana, "GET", `${path}/config`)).body.overrides;
    const stale = await state("?testSettings=greeting,enabled");
    const chosen = await state("?testSettings=enabled");
    const sealed = JSON.parse(Buffer.from(stale.split(".")[0], "base64url").toString());
    assert.deepEqual(sealed.t, ["greeting", "enabled"]);
    assert.match(sealed.th, /^[A-Za-z0-9_-]{22}$/);
    assert.ok(!JSON.stringify(sealed).includes("Welcome!"));
    assert.equal((await call(ana, "GET", path)).body.releasedVersion, null);
    const logs = t.mock.method(console, "log");
    const errors = t.mock.method(console, "error");
    const atBind: unknown[] = [];
    let bindError: ApiError | undefined;
    const bind = Bots.prototype.bind;
    t.mock.method(Bots.prototype, "bind", async function (this: Bots, ...args: Parameters<Bots["bind"]>) {
      if (args[0] === id) {
        atBind.push(await overrides());
        if (bindError) throw bindError;
      }
      return bind.apply(this, args);
    });
    installer = USERS.ana;
    install = { guild: GUILD, webhook: { id: "700000000000000010", token: "t10", channel_id: GENERAL, guild_id: GUILD } };
    const addedTo = (channel: string) => `/bots/${id}?added=1&guildId=${GUILD}&channelId=${channel}`;
    assert.equal(await back(ana, chosen), `${addedTo(GENERAL)}&testSettings=1`);
    assert.deepEqual(atBind, [{ enabled: false }], "the first bind already sees the chosen value");
    assert.equal((await call(ana, "GET", path)).body.releasedVersion, 1);
    assert.deepEqual(await overrides(), { enabled: false });
    install = { guild: GUILD, webhook: { id: "700000000000000011", token: "t11", channel_id: PLAYGROUND, guild_id: GUILD } };
    assert.equal(await back(ana, stale), `${addedTo(PLAYGROUND)}&testSettings=failed`);
    const current = (await call(ana, "GET", path)).body;
    assert.deepEqual(current.bindings.map((binding: { channelId: string }) => binding.channelId), [GENERAL, PLAYGROUND]);
    assert.deepEqual(await overrides(), { enabled: false }, "enabled is stale, so greeting is not copied either");
    assert.equal(await back(ana, await state()), addedTo(PLAYGROUND));
    assert.deepEqual(await overrides(), { enabled: false });
    const copies = logs.mock.calls.map(call => call.arguments[0]).filter(line => String(line).includes('"install_test_settings_copied"'));
    assert.deepEqual(copies.map(line => JSON.parse(line)), [{ type: "install_test_settings_copied", bot: id, count: 1 }]);
    const failures = errors.mock.calls.map(call => call.arguments[0]).filter(line => String(line).includes('"install_test_settings_failed"'));
    assert.deepEqual(failures.map(line => JSON.parse(line)), [{ type: "install_test_settings_failed", bot: id, count: 2,
      code: "config_conflict", error: "Test settings changed. Reload and try again." }]);

    // The web owner picks next. Even an offered setting on an already released bot stays out of live config.
    install = { guild: GUILD };
    const greetingState = await state("?testSettings=greeting");
    assert.equal(await back(ana, greetingState), `/bots/${id}?installed=1&guildId=${GUILD}`);
    assert.deepEqual(await overrides(), { enabled: false });
    // In Discord's browser, the callback's own picker completes the add as the person who made the link.
    const picker = await page(null, greetingState);
    assert.equal(picker.status, 200);
    assert.deepEqual(await overrides(), { enabled: false });
    const token = /name="t" value="([^"]+)"/.exec(picker.text)![1]!;
    const hidden = await pick(HIDDEN, publicUrl, token);
    assert.equal(hidden.status, 200);
    assert.match(hidden.text, /class="notice" role="alert">the camel bots app can&#39;t see that channel: it&#39;s private/);
    assert.doesNotMatch(hidden.text, /didn&#39;t go live/);
    assert.deepEqual(await overrides(), { enabled: false, greeting: "Welcome!" });
    const retry = /name="t" value="([^"]+)"/.exec(hidden.text)![1]!;
    const retryClaim = JSON.parse(Buffer.from(retry.split(".")[0], "base64url").toString());
    assert.equal(retryClaim.tc, 1);
    assert.ok(!("t" in retryClaim) && !("th" in retryClaim));
    for (const form of [retry, token]) {
      const picked = await pick(PLAYGROUND, publicUrl, form);
      assert.equal(picked.status, 200);
      assert.match(picked.text, /@greeter is live in #playground/);
      assert.equal(picked.text.match(/<p>Your test setting is live too\.<\/p>/g)?.length, 1);
      assert.doesNotMatch(picked.text, /didn&#39;t go live/);
    }
    // The original form is stale again if its selection no longer matches the current test values.
    const beforeReplay = (await call(ana, "GET", preview)).body;
    assert.equal((await call(ana, "PATCH", preview, { values: { greeting: "Hello again!" }, revision: beforeReplay.revision, schemaVersion: beforeReplay.schemaVersion })).status, 200);
    const replayed = await pick(PLAYGROUND, publicUrl, token);
    assert.match(replayed.text, /Your test settings didn&#39;t go live/);
    assert.deepEqual(await overrides(), { enabled: false, greeting: "Welcome!" });
    assert.deepEqual((await db.query("select changed_keys from bot_config_audit where bot = $1 and scope = 'live' order by revision", [id])).rows,
      [{ changed_keys: ["enabled"] }, { changed_keys: ["greeting"] }]);
    assert.deepEqual((await db.query("select detail->'fields' as fields from bot_changes where bot = $1 and kind = 'settings' order by id", [id])).rows,
      [{ fields: ["enabled"] }, { fields: ["greeting"] }]);
    assert.equal(logs.mock.calls.filter(call => String(call.arguments[0]).includes('"install_test_settings_copied"')).length, 2);
    assert.equal(errors.mock.calls.filter(call => String(call.arguments[0]).includes('"install_test_settings_failed"')).length, 2);

    // A voice bot that reads no channel goes straight back to its page after the install.
    await db.query(`update bot_versions set handlers = '{speech}', manifest = manifest || '{"listen": true}' where bot = $1`, [id]);
    install = { guild: OTHER_GUILD };
    const addedAll = `/bots/${id}?added=1&guildId=${OTHER_GUILD}&allChannels=1`;
    const farewellState = await state("?testSettings=farewell");
    // The key is still offered, but the test value changed during Discord authorization.
    const edited = (await call(ana, "GET", preview)).body;
    assert.equal((await call(ana, "PATCH", preview, { values: { farewell: "Goodnight!" }, revision: edited.revision, schemaVersion: edited.schemaVersion })).status, 200);
    assert.equal(await back(ana, farewellState, "install-6", OTHER_GUILD), `${addedAll}&testSettings=failed`);
    assert.deepEqual(await overrides(), { enabled: false, greeting: "Welcome!" });
    assert.ok((await call(ana, "GET", path)).body.bindings.some((binding: { guildId: string; allChannels?: boolean }) => binding.guildId === OTHER_GUILD && binding.allChannels));
    // A live edit can leave the key on offer. The install still preserves what the owner just saved.
    const beforeLiveEdit = await state("?testSettings=farewell");
    const live = (await call(ana, "GET", `${path}/config`)).body;
    assert.equal((await call(ana, "PATCH", `${path}/config`, { values: { farewell: "Later!" }, revision: live.revision, schemaVersion: live.schemaVersion })).status, 200);
    assert.equal(await back(ana, beforeLiveEdit, "install-edited", OTHER_GUILD), `${addedAll}&testSettings=failed`);
    assert.deepEqual(await overrides(), { enabled: false, greeting: "Welcome!", farewell: "Later!" });
    const currentState = await state("?testSettings=farewell");
    assert.equal(await back(ana, currentState, "install-7", OTHER_GUILD), `${addedAll}&testSettings=1`);
    assert.deepEqual(await overrides(), { enabled: false, greeting: "Welcome!", farewell: "Goodnight!" });
    assert.equal(await back(ana, currentState, "install-8", OTHER_GUILD), `${addedAll}&testSettings=1`);

    // The callback reports the copy even when the direct bind fails, in both browsers.
    const latest = (await call(ana, "GET", preview)).body;
    assert.equal((await call(ana, "PATCH", preview, { values: { greeting: "Good morning!", enabled: true }, revision: latest.revision, schemaVersion: latest.schemaVersion })).status, 200);
    bindError = new ApiError(403, "channel_hidden", "That channel is private.");
    const failedRedirect = await back(ana, await state("?testSettings=greeting"), "install-bind-failed", OTHER_GUILD);
    assert.equal(failedRedirect, `/bots/${id}?installed=1&guildId=${OTHER_GUILD}&installError=That%20channel%20is%20private.&testSettings=1`);
    const failedPage = await page(null, await state("?testSettings=enabled"), "install-bind-failed-page", OTHER_GUILD);
    assert.equal(failedPage.status, 400);
    assert.match(failedPage.text, /<p>That channel is private\.<\/p><p>Your test setting is live too\.<\/p>/);
    assert.deepEqual(await overrides(), { enabled: true, greeting: "Good morning!", farewell: "Goodnight!" });
  });
});
