// camel-builder's uninstall (behind the person's approval, like delete_bot), request_client_secret (a secure page
// for an own app's client secret, like request_bot_token's), and adding a bot under its own app to channels: request_install
// on Discord's one screen once the app's OAuth2 page has our redirect, else on the bot's page; or list_channels and add_channel. A real node on Postgres, Discord faked at its HTTP
// boundary, camelRun at its API (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { Builder } from "../src/api/builder.ts";
import { activityChecklist, inDiscordBrief } from "../src/api/apps.ts";
import { compilePages } from "../src/api/pages.ts";
import { notAddedMessage } from "../src/discord/manage.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { relayedApproval } from "./builder-approvals-fixture.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const GENERAL = "200000000000000002";
const PLAYGROUND = "200000000000000003";
/** A voice channel: its text chat is camel-builder's to add a bot to (#304), not the web pickers'. */
const LOUNGE = "200000000000000004";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";
const SECRET = "own-client-secret-0123456789";

test("the Discord dashboard brief counts the four setup steps and names the released opening page", () => {
  const { pages, problems } = compilePages({
    "ui/staff.tsx": 'import { Page } from "@camel/ui"; export default <Page title="Staff" access="guildAdmin" order={0} />;',
    "ui/later.tsx": 'import { Page } from "@camel/ui"; export default <Page title="Later" access="member" order={3} />;',
    "ui/first.tsx": 'import { Page } from "@camel/ui"; export default <Page title="A title" access="member" order={1} />;',
  }, { commands: [] });
  assert.deepEqual(problems, []);
  const bot = { id: "tally", bindings: [
    { other: true, guildId: "other", channelId: "private" }, { guildId: GUILD, channelId: null }, { guildId: GUILD, channelId: GENERAL },
  ] };
  const empty = activityChecklist({ entryPoint: null, redirect: null, clientSecret: false, seen: false });
  const own = (activity: Partial<typeof empty>, live = pages, draft: boolean | null = false, collaborator = false, smallGuild?: string) => {
    const brief = inDiscordBrief({ ...bot, app: { id: APP, name: "Tally", activity: { ...empty, ...activity } },
      ...(collaborator ? { sharing: { role: "collaborator", ownerName: "Ana" } } : {}) }, { live, draft, publicUrl, sharedOn: false, smallGuild });
    assert.ok("activities" in brief);
    return brief;
  };
  const portal = `https://discord.com/developers/applications/${APP}`;
  assert.deepEqual(own({}), { opens: false, app: "Tally", activities: "off", redirect: "unknown", clientSecret: false, openedOnce: false, done: "0 of 4",
    firstPage: "first (none marked: the first page a member may open)", setupUrl: `${publicUrl}/bots/tally?tab=dashboard&setup=discord`,
    next: { step: 1, do: `In URL Mappings, paste ${new URL(publicUrl).host}/activity into TARGET and press Save Changes. Then, in Settings, turn on Enable Activities and tick the iOS and Android boxes.`, url: portal + "/embedded/url-mappings" },
    unverified: "Until Discord verifies Tally, only its owner, their app team and up to 50 testers can open it, and only in servers with fewer than 25 members. A bigger server's members can't open it yet. To open it for everyone, the owner verifies Tally in the Developer Portal, under App Verification. Discord asks them to prove who they are." });
  const seen = own({ seen: true });
  assert.deepEqual([seen.done, seen.next], ["2 of 4", { step: 2, do: "Turn on Enable Activities, and tick the iOS and Android boxes.", url: portal + "/embedded/settings" }]);
  assert.deepEqual(own({ on: true }).next, { step: 3, do: `On Discord's OAuth2 page, under Redirects, add camelBots' sign-in link, ${publicUrl}/auth/install/callback, and press Save Changes. Then press Reset Secret. Tally stays online. Paste the new Client Secret into the setup window, not into the chat.`, url: portal + "/oauth2" });
  assert.equal(own({ on: true, clientSecret: true, redirect: "none" }).next?.do, `On Discord's OAuth2 page, under Redirects, add camelBots' sign-in link, ${publicUrl}/auth/install/callback, and press Save Changes.`);
  // Only what's missing: a saved secret is never reset; a redirect already there isn't added again.
  assert.equal(own({ on: true, clientSecret: true }).next?.do, `On Discord's OAuth2 page, under Redirects, add camelBots' sign-in link, ${publicUrl}/auth/install/callback, and press Save Changes.`);
  assert.equal(own({ on: true, redirect: "ours" }).next?.do, "On Discord's OAuth2 page, press Reset Secret. Tally stays online. Paste the new Client Secret into the setup window, not into the chat.");
  assert.equal(own({ on: true }, [], null).pages, "unknown: its draft couldn't be read just now");
  const ready = { on: true, clientSecret: true, redirect: "ours" as const };
  assert.deepEqual([own(ready).done, own(ready).opens, own(ready).next?.url], ["2 of 4", true, "https://discord.com/app"]);
  const other = own({ ...ready, redirect: "other" }, pages, false, true, GUILD);
  assert.ok("onlyOwner" in other && !("setupUrl" in other));
  assert.deepEqual([other.next?.step, other.next?.url, other.note, other.onlyOwner],
    [4, `https://discord.com/channels/${GUILD}`, "One more thing. On Discord's OAuth2 page, add camelBots' sign-in link under Redirects too, and keep the link that's there. Then people can add Tally to a server in one step.", "Ana owns the app: only they can set this up."]);
  const done = own({ ...ready, redirect: null, seen: true });
  assert.deepEqual([done.done, done.opens, done.next], ["4 of 4", true, undefined]);
  assert.deepEqual([own(ready, []).firstPage, own(ready, []).pages, own(ready, [], true).pages, own(ready, [], true).opens],
    [null, "none: it needs a page first (work_on_bot)", "draft only: it opens once a version with a page is published", false]);
  const camel = (sharedOn: boolean) => inDiscordBrief({ ...bot, app: null }, {
    live: pages.map(page => page.id === "later" ? { ...page, activity: true } : page), draft: false, publicUrl, sharedOn });
  assert.deepEqual(camel(true), { app: "camelBot", opens: true, nothingToSetUp: true, firstPage: "later (marked <Page activity>)",
    how: "Members press the App Launcher next to the message box, pick camelBot, then Launch.", tryUrl: `https://discord.com/channels/${GUILD}/${GENERAL}` });
  assert.equal(camel(false).opens, false);
  assert.ok("camelBotOff" in camel(false));
});

test("uninstall waits for the owner's approval; request_client_secret takes the secret on its own page, never in the chat", { skip, timeout: 120_000 }, async t => {
  let builder: Builder | undefined;
  const toolServerV2 = Builder.prototype.toolServerV2;
  t.mock.method(Builder.prototype, "toolServerV2", function (this: Builder, request: Request) {
    builder = this;
    return toolServerV2.call(this, request);
  });
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new LocalWorkerdExec();
  const apps = new FakeApps();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = async req => {
    if (req.method === "GET" && req.path === `/applications/${APP}/commands`) return { body: [{ type: 4, name: "Launch" }] };
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const form = new URLSearchParams(req.body);
      const [client, secret] = Buffer.from(String(req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString().split(":");
      if (client && apps.byId(client)) return secret === SECRET ? { body: { access_token: "cc", token_type: "Bearer" } } : { status: 401, body: { error: "invalid_client" } };
      const user = form.get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) return { body: [{ id: GUILD, name: "Test server", icon: null, owner: user === "ana", permissions: user === "ana" ? "8" : "0" }] };
    if (req.method === "GET" && req.path === `/guilds/${GUILD}`) return { body: { id: GUILD, owner_id: USERS.ana.id, roles: [] } };
    if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: GENERAL, name: "general", type: 0, position: 0 }, { id: PLAYGROUND, name: "playground", type: 0, position: 1 }, { id: LOUNGE, name: "Lounge", type: 2, position: 2 }] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  node = await createNode({
    node: "uninstall-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
  });
  const base = node.url;
  const signIn = (user: keyof typeof USERS) => signInAt(base, user);
  const [ana, bo] = [await signIn("ana"), await signIn("bo")];
  const api = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };

  const tools = `${publicUrl}/builder/mcp/v2`;
  const mcp = camelRun.recorded(request => fetch(`${base}${new URL(request.url).pathname}`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: (await api(ana, "POST", "/api/builder/session")).body.agentId as string };
  const call = async (name: string, args: Record<string, unknown>, options: { as?: typeof identity; key?: string; request?: string; approvedBy?: Record<string, unknown>; answer?: { action: "accept" | "decline" } } = {}) => {
    const message = {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}), ...(options.answer ? { inputResponses: { input_1: options.answer } } : {}) },
    };
    const as = options.as ?? identity;
    const reqId = options.request ?? "run_test";
    const fakeAgent = camelRun.agent(as.agent);
    if (fakeAgent && !fakeAgent.requests.has(reqId)) {
      fakeAgent.requests.set(reqId, { id: reqId, state: "running", text: "" });
    }
    const request = new Request(tools, {
      method: "POST", body: JSON.stringify(message),
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        authorization: `Bearer ${await camelRun.runtime.token(as, tools, { claims: {
          req: reqId,
          ...(options.approvedBy ? { approval: { input: await relayedApproval(node!.db, (options.approvedBy as { id?: string; from?: string }).id ?? (options.approvedBy as { from?: string }).from), by: { id: (options.approvedBy as { id?: string; from?: string }).id ?? (options.approvedBy as { from?: string }).from }, at: Date.now() } } : {}),
        } })}`,
      },
    });
    const result = (await (await mcp(request)).json()).result;
    if (result.resultType === "input_required") return { asked: (result.inputRequests.input_1?.params ?? Object.values(result.inputRequests)[0]) as { mode?: string; url?: string; message: string }, value: null as any };
    const text = (result.content[0] as { text: string }).text;
    return { error: result.isError === true, value: result.isError ? text : JSON.parse(text) };
  };

  // uninstall: a bot in two channels of a server the camel app is in.
  await pool().query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true)", [GUILD]);
  const bot = (await api(ana, "POST", "/api/bots", { name: "dice", description: "Rolls dice" })).body.id as string;
  assert.equal((await api(ana, "POST", `/api/bots/${bot}/release`, {})).status, 200);
  for (const channel of [GENERAL, PLAYGROUND]) assert.equal((await api(ana, "POST", `/api/bots/${bot}/bindings`, { guildId: GUILD, channelId: channel })).status, 201);
  // It asks first; someone else's approval, or none, isn't the owner's.
  assert.ok((await call("uninstall", { bot, guild: GUILD, channel: GENERAL }, { key: "un-1" })).asked);
  assert.match(String((await call("uninstall", { bot, guild: GUILD, channel: GENERAL }, { key: "un-1", approvedBy: { via: "api", from: USERS.bo.id } })).value), /needs the person's own approval/);
  const removed = await call("uninstall", { bot, guild: GUILD, channel: GENERAL }, { key: "un-1", approvedBy: { via: "api", from: USERS.ana.id } });
  assert.deepEqual(removed.value, {
    bot: { id: bot, name: "dice" }, removed: { guild: GUILD, guildName: "Test server", channel: GENERAL, channelName: "general" },
    channels: [{ guildId: GUILD, guildName: "Test server", channelId: PLAYGROUND, channelName: "playground" }],
  });
  // Made again after a lost connection: the same answer, not "not in that channel".
  assert.deepEqual((await call("uninstall", { bot, guild: GUILD, channel: GENERAL }, { key: "un-1", approvedBy: { via: "api", from: USERS.ana.id } })).value, removed.value);
  assert.match(String((await call("uninstall", { bot, guild: GUILD, channel: GENERAL }, { key: "un-2", approvedBy: { via: "api", from: USERS.ana.id } })).value), /not in that channel/);
  assert.deepEqual((await api(ana, "GET", `/api/bots/${bot}`)).body.bindings.map((binding: { channelId: string }) => binding.channelId), [PLAYGROUND]);

  // request_client_secret: for one of the person's apps only.
  const own = apps.add({ owner: USERS.ana.id, username: "Tally" });
  assert.equal((await api(ana, "POST", "/api/apps", { token: own.token })).status, 200);
  assert.match(String((await call("request_client_secret", { app: "700000000000009999" }, { key: "sec-0" })).value), /No Discord app/);
  const { asked } = await call("request_client_secret", { app: own.id }, { key: "sec-1" });
  assert.ok(asked);
  const [, id] = new RegExp(`^${publicUrl}/client-secret/([A-Za-z0-9_-]{32})$`).exec(asked.url!) ?? [];
  assert.ok(id, asked.url);
  assert.equal(asked.message, "Add Tally's client secret");
  const input = camelRun.ask(identity.agent, { kind: "url", message: asked.message, detail: { url: asked.url!, origin: publicUrl }, audience: [USERS.ana.id] });

  // Its page: what to do, the owner's only.
  const shown = await api(ana, "GET", `/api/builder/secret-requests/${id}`);
  assert.deepEqual({ ...shown.body, expiresAt: undefined }, {
    id, app: { id: own.id, name: "Tally" }, state: "pending", expiresAt: undefined,
    installRedirectUri: `${publicUrl}/auth/install/callback`, oauthPortalUrl: `https://discord.com/developers/applications/${own.id}/oauth2`,
  });
  assert.equal((await api(bo, "GET", `/api/builder/secret-requests/${id}`)).status, 404);
  assert.equal((await api(bo, "POST", `/api/builder/secret-requests/${id}`, { secret: SECRET })).status, 404);
  // One Discord doesn't take: said so, and the request stays open.
  const wrong = await api(ana, "POST", `/api/builder/secret-requests/${id}`, { secret: "not-the-secret-0123456789" });
  assert.deepEqual([wrong.status, wrong.body.error.code], [400, "invalid_secret"]);
  assert.equal(input.state, "pending");
  // The right one: set on the app, and camel-builder's question answered as the person, with nothing in it.
  const added = await api(ana, "POST", `/api/builder/secret-requests/${id}`, { secret: SECRET });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual([added.body.app.clientSecret, added.body.answered], [true, true]);
  assert.ok(!JSON.stringify(added.body).includes(SECRET));
  assert.equal(input.state, "answered");
  assert.deepEqual(input.answer?.by, { via: "api", actor: USERS.ana.id });
  assert.equal(input.answer?.content, undefined);
  assert.equal((await api(ana, "GET", `/api/builder/secret-requests/${id}`)).body.state, "done");
  assert.equal((await api(ana, "POST", `/api/builder/secret-requests/${id}`, { secret: SECRET })).body.error.code, "request_closed");
  // The call made again: done, with the app; the secret never reached camelRun.
  assert.deepEqual((await call("request_client_secret", { app: own.id }, { key: "sec-1", answer: { action: "accept" } })).value, { done: true, app: { id: own.id, name: "Tally" } });
  assert.ok(!JSON.stringify(camelRun.calls).includes(SECRET));
  // Declined: done false.
  assert.ok((await call("request_client_secret", { app: own.id }, { key: "sec-2" })).asked);
  assert.deepEqual((await call("request_client_secret", { app: own.id }, { key: "sec-2", answer: { action: "decline" } })).value, { done: false, reason: "The person chose not to add it now" });

  // A bot under that app, published, whose app was invited to a server by hand: in no channel there yet.
  const made = await api(ana, "POST", "/api/bots", { appId: own.id, description: "Tallies" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const tally = made.body.id as string;
  own.guilds = [{ id: GUILD, name: "Test server" }];
  // Not published yet: add_channel says to publish first.
  assert.match(String((await call("add_channel", { bot: tally, guild: GUILD, channel: GENERAL })).value), /publish_bot first/);
  assert.equal((await api(ana, "POST", `/api/bots/${tally}/release`, {})).status, 200);
  assert.deepEqual((await call("list_installs", { bot: tally })).value.bots[0].servers, [{ id: GUILD, name: "Test server", appInServer: true, channels: [] }]);

  // Its OAuth2 page lacks our redirect, so Discord would refuse its screen ("Invalid OAuth2 redirect_uri"): request_install's
  // card goes to the bot's page instead, which invites the app and picks the channel.
  const onPage = (await call("request_install", { bot: tally }, { key: "inst-1" })).asked!;
  assert.equal(onPage.message, "Add @tally to Discord: invite Tally to a server, then pick its channel");
  assert.match(onPage.url!, new RegExp(`^${publicUrl}/bots/${tally}/add\\?request=[A-Za-z0-9_-]{32}$`));
  const link = await fetch(`${base}${new URL(onPage.url!).pathname}${new URL(onPage.url!).search}`, { headers: { cookie: ana }, redirect: "manual" });
  assert.deepEqual([link.status, link.headers.get("location")], [302, `/bots/${tally}?pick=1`]);
  assert.deepEqual((await call("request_install", { bot: tally }, { key: "inst-1", answer: { action: "decline" } })).value, { done: false, reason: "The person chose not to add it now" });

  // list_channels and add_channel: the app's servers (and its invite link), a server's channels, then one of them.
  const servers = (await call("list_channels", { bot: tally })).value;
  assert.deepEqual(servers.servers, [{ id: GUILD, name: "Test server" }]);
  assert.equal(new URL(servers.invite).searchParams.get("client_id"), own.id);
  assert.deepEqual((await call("list_channels", { bot: tally, guild: GUILD })).value.channels.map((c: { id: string; botIsIn: boolean; voice?: true }) => [c.id, c.botIsIn, c.voice ?? false]), [[GENERAL, false, false], [PLAYGROUND, false, false], [LOUNGE, false, true]]);
  const put = await call("add_channel", { bot: tally, guild: GUILD, channel: PLAYGROUND });
  assert.equal(put.error, false, String(put.value));
  assert.deepEqual(put.value.channels.map((binding: { channelId: string }) => binding.channelId), [PLAYGROUND]);
  // Its first go-live, by camel-builder's own tool, and Ana is in the first-users test's arm that gets a hello: offered
  // there, once (src/api/first-users.ts); a later add doesn't say it again.
  assert.equal(put.value.hello, "Call post_hello for @tally now, with nothing before it: its card says it's live in Test server and offers to post its hello in #playground. Don't write the hello yourself.");
  assert.deepEqual((await call("list_channels", { bot: tally, guild: GUILD })).value.channels.map((c: { id: string; botIsIn: boolean }) => [c.id, c.botIsIn]), [[GENERAL, false], [PLAYGROUND, true], [LOUNGE, false]]);
  assert.deepEqual((await call("list_installs", { bot: tally })).value.bots[0].servers, [{ id: GUILD, name: "Test server", appInServer: true, channels: [{ id: PLAYGROUND, name: "playground" }] }]);
  // Not a channel of that server; a server its app isn't in (with the link that adds it there); a bot on the camel app.
  assert.match(String((await call("add_channel", { bot: tally, guild: GUILD, channel: "200000000000000099" })).value), /not a text channel of that server/);
  // Several channels: in one call, or in calls at once (camel-builder's parallel calls), neither undoing the other.
  const both = await call("add_channel", { bot: tally, guild: GUILD, channels: [GENERAL, PLAYGROUND] });
  assert.equal(both.error, false, String(both.value));
  assert.deepEqual(both.value.channels.map((binding: { channelId: string }) => binding.channelId).sort(), [GENERAL, PLAYGROUND]);
  assert.match(String((await call("add_channel", { bot: tally, guild: GUILD, channels: [GENERAL, "200000000000000099"] })).value), /not a text channel of that server/);
  // A voice channel's text chat (#304): camel-builder adds it; the web's pickers list and take text channels only.
  const voice = await call("add_channel", { bot: tally, guild: GUILD, channel: LOUNGE });
  assert.equal(voice.error, false, String(voice.value));
  assert.deepEqual(voice.value.channels.map((binding: { channelId: string; channelName: string }) => [binding.channelId, binding.channelName]).find(([id]: string[]) => id === LOUNGE), [LOUNGE, "Lounge"]);
  assert.deepEqual((await api(ana, "GET", `/api/guilds/${GUILD}/channels?bot=${tally}`)).body.map((c: { id: string }) => c.id), [GENERAL, PLAYGROUND]);
  await node.db.query("delete from discord_bindings where bot = $1", [tally]);
  assert.equal((await api(ana, "POST", `/api/bots/${tally}/bindings`, { guildId: GUILD, channelId: LOUNGE })).status, 400);
  await node.db.query("delete from discord_bindings where bot = $1", [tally]);
  const parallel = await Promise.all([call("add_channel", { bot: tally, guild: GUILD, channel: GENERAL }), call("add_channel", { bot: tally, guild: GUILD, channel: PLAYGROUND })]);
  assert.ok(parallel.every(result => !result.error), JSON.stringify(parallel.map(result => result.value)));
  assert.deepEqual((await call("list_channels", { bot: tally, guild: GUILD })).value.channels.map((c: { id: string; botIsIn: boolean }) => [c.id, c.botIsIn]), [[GENERAL, true], [PLAYGROUND, true], [LOUNGE, false]]);

  // add_all_channels: every channel of the server, once the person approves; then add_channel changes nothing.
  assert.ok((await call("add_all_channels", { bot: tally, guild: GUILD }, { key: "all-1" })).asked);
  assert.deepEqual((await api(ana, "GET", `/api/bots/${tally}`)).body.bindings.map((binding: { channelId: string }) => binding.channelId).sort(), [GENERAL, PLAYGROUND]);
  const everywhere = await call("add_all_channels", { bot: tally, guild: GUILD }, { key: "all-1", approvedBy: { via: "api", from: USERS.ana.id } });
  assert.equal(everywhere.error, false, String(everywhere.value));
  assert.deepEqual(everywhere.value.added, { guild: GUILD, allChannels: true });
  assert.deepEqual(everywhere.value.channels, [{ guildId: GUILD, guildName: "Test server", channelId: null, channelName: null, allChannels: true }]);
  assert.equal((await call("list_channels", { bot: tally, guild: GUILD })).value.allChannels, true);
  assert.ok((await call("list_channels", { bot: tally, guild: GUILD })).value.channels.every((c: { botIsIn: boolean }) => c.botIsIn));
  assert.deepEqual((await call("list_installs", { bot: tally })).value.bots[0].servers, [{ id: GUILD, name: "Test server", appInServer: true, channels: [], allChannels: true }]);
  assert.equal((await call("add_channel", { bot: tally, guild: GUILD, channel: GENERAL })).value.note, "It hears every channel of that server already: nothing changed");
  // A bot on the camel app: Discord's screen (request_install with allChannels) instead.
  assert.match(String((await call("add_all_channels", { bot, guild: GUILD }, { key: "all-2", approvedBy: { via: "api", from: USERS.ana.id } })).value), /runs on Camel's app/);
  // uninstall: one channel can't be left alone; "all" takes it out of the server.
  assert.match(String((await call("uninstall", { bot: tally, guild: GUILD, channel: GENERAL }, { key: "un-3", approvedBy: { via: "api", from: USERS.ana.id } })).value), /hears every channel in that server/);
  const out = await call("uninstall", { bot: tally, guild: GUILD, channel: "all" }, { key: "un-4", approvedBy: { via: "api", from: USERS.ana.id } });
  assert.deepEqual([out.value.removed.guildName, out.value.channels], ["Test server", []]);
  // Every channel by its app's joining the server (someone added the app with its invite link): shown as such, and a
  // channel picked there replaces it (it isn't the owner's All channels, which add_channel leaves alone).
  await node.db.query("insert into discord_bindings (guild, bot, channels, all_channels, all_joined) values ($1, $2, '{}', true, true)", [GUILD, tally]);
  assert.deepEqual((await api(ana, "GET", `/api/bots/${tally}`)).body.bindings.map((binding: { allChannels?: true; joined?: true }) => [binding.allChannels, binding.joined]), [[true, true]]);
  const replaced = await call("add_channel", { bot: tally, guild: GUILD, channel: GENERAL });
  assert.equal(replaced.value.note, undefined);
  assert.deepEqual(replaced.value.channels.map((binding: { channelId: string | null }) => binding.channelId), [GENERAL]);
  for (const channel of [GENERAL, PLAYGROUND]) assert.equal((await call("add_channel", { bot: tally, guild: GUILD, channel })).error, false);
  own.guilds = [];
  const handler = discord.handler;
  discord.handler = req => (req.path === "/guilds/100000000000000077/channels" || req.path === "/guilds/100000000000000077") ? { status: 403, body: { code: 50001, message: "Missing Access" } } : handler(req);
  assert.match(String((await call("add_channel", { bot: tally, guild: "100000000000000077", channel: GENERAL })).value), new RegExp(`isn't in that server: share https://discord\\.com/oauth2/authorize\\?client_id=${own.id}`));
  assert.match(String((await call("list_channels", { bot: "dice" })).value), /Camel's app: request_install .* \/camel add bot:dice/);

  // Once its owner adds the redirect in the portal, request_install shows Discord's one screen.
  own.redirects = [`${publicUrl}/auth/install/callback`];
  assert.equal((await call("request_install", { bot: tally }, { key: "inst-2" })).asked!.message, "Add @tally to Discord: pick a server and a channel");

  // Without it, the person picks the channel on the bot's page: that answers the card, and the call says where.
  own.redirects = [];
  own.guilds = [{ id: GUILD, name: "Test server" }];
  const card = (await call("request_install", { bot: tally }, { key: "inst-3" })).asked!;
  const waiting = camelRun.ask(identity.agent, { kind: "url", message: card.message, detail: { url: card.url!, origin: publicUrl }, audience: [USERS.ana.id] });
  assert.equal((await api(ana, "POST", `/api/bots/${tally}/bindings`, { guildId: GUILD, channelId: GENERAL })).status, 201);
  assert.equal(waiting.state, "answered");
  assert.deepEqual(waiting.answer?.by, { via: "api", actor: USERS.ana.id });
  assert.deepEqual((await call("request_install", { bot: tally }, { key: "inst-3", answer: { action: "accept" } })).value, {
    done: true, bot: { id: tally, name: "tally" }, guild: { id: GUILD, name: "Test server" }, channel: { id: GENERAL, name: "general" },
  });

  const OTHER = "100000000000000070";
  const OTHER_ALL = "100000000000000071";
  const OTHER_CHANNEL = "200000000000000070";
  const OTHER_SECOND = "200000000000000071";
  const db = pool();
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Public visitors', true), ($2, 'Public all channels', true)", [OTHER, OTHER_ALL]);
  await db.query("insert into bot_channels (guild, channel, name) values ($1, $2, 'visitors'), ($1, $3, 'visitors-two')", [OTHER, OTHER_CHANNEL, OTHER_SECOND]);
  for (const id of [bot, tally]) {
    await db.query("insert into discord_bindings (bot, guild, channels, all_channels) values ($1, $2, $3, false), ($1, $4, '{}', true)", [id, OTHER, [OTHER_CHANNEL, OTHER_SECOND], OTHER_ALL]);
    await db.query("insert into bot_public_servers (bot, guild) values ($1, $2), ($1, $3)", [id, OTHER, OTHER_ALL]);
  }
  own.guilds.push({ id: OTHER, name: "Public visitors" }, { id: OTHER_ALL, name: "Public all channels" });

  await t.test("builder lists only owned channels and counts distinct other servers; the web keeps its bindings", async () => {
    const listed = (await call("list_bots", {})).value.bots;
    for (const id of [bot, tally]) {
      const entry = listed.find((entry: { id: string }) => entry.id === id);
      assert.ok(entry.channels.length);
      assert.ok(entry.channels.every((channel: { guildId: string }) => channel.guildId === GUILD));
      const manage = id === bot ? ` (manage them on [Share](${publicUrl}/bots/${id}?tab=share))` : "";
      assert.equal(entry.otherServers, `In 2 other servers people added it to with its public link${manage}.`);
      assert.equal(entry.page, `${publicUrl}/bots/${id}`);
      assert.equal(entry.moreChannels, undefined);
      const installs = (await call("list_installs", { bot: id })).value.bots[0];
      assert.deepEqual(installs.servers.map((server: { id: string }) => server.id), [GUILD]);
      assert.equal(installs.otherServers, entry.otherServers);
      const web = (await api(ana, "GET", `/api/bots/${id}`)).body;
      assert.equal(web.bindings.filter((binding: { other?: boolean }) => binding.other).length, 3);
    }
    const channels = (await call("list_channels", { bot: tally })).value;
    assert.deepEqual(channels.servers, [{ id: GUILD, name: "Test server" }]);
    assert.match(channels.otherServers, /^In 2 other servers /);
    const opened = await call("open_bot", { bot });
    assert.equal(opened.error, false, opened.value);
    assert.match(opened.value.otherServers, /^In 2 other servers /);
    assert.ok(!JSON.stringify(opened.value).includes(OTHER));
  });

  await t.test("other-server tools refuse before reading Discord or changing bindings, consent, or blocks", async () => {
    const snapshot = async () => ({
      bindings: (await db.query("select * from discord_bindings where bot = any($1) order by bot, guild", [[bot, tally]])).rows,
      public: (await db.query("select * from bot_public_servers where bot = any($1) order by bot, guild", [[bot, tally]])).rows,
      blocks: (await db.query("select * from bot_public_blocks where bot = any($1)", [[bot, tally]])).rows,
      installs: (await db.query("select * from builder_install_requests where bot = any($1) order by id", [[bot, tally]])).rows,
    });
    const before = await snapshot();
    const requests = discord.requests.length;
    for (const id of [bot, tally]) {
      for (const guild of [OTHER, OTHER_ALL]) {
        for (const name of ["list_channels", "add_channel", "add_all_channels", "uninstall", "request_install", "preview_data", "reset_test_data"]) {
          const args = { bot: id, guild, channel: guild === OTHER_ALL ? "all" : OTHER_CHANNEL, server: guild };
          // Each tool receives only the fields it declares.
          const input = name === "preview_data" || name === "reset_test_data" ? { bot: id, server: guild }
            : name === "list_channels" || name === "add_all_channels" || name === "request_install" ? { bot: id, guild }
            : { bot: id, guild, channel: args.channel };
          const result = await call(name, input, { key: `other-${id}-${guild}-${name}`, approvedBy: { via: "api", from: USERS.ana.id } });
          assert.equal(result.error, true, `${name}: ${JSON.stringify(result)}`);
          assert.match(result.value, /someone else's server.*public link/);
          if (name === "uninstall") assert.match(result.value, /Share tab.*other servers.*stops that server adding it again/);
        }
      }
    }
    assert.equal(discord.requests.length, requests, "refused calls never contact Discord");
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("hello drafts exclude other servers and resolve an owner's uncached channel by name", async () => {
    for (const id of [bot, tally]) {
      const hello = await call("post_hello", { bot: id, channel: OTHER_CHANNEL });
      assert.equal(hello.error, true);
      assert.match(hello.value, /isn't added to that channel/);
    }
    const { rows: [binding] } = await db.query("select channels, all_channels from discord_bindings where bot = $1 and guild = $2", [tally, GUILD]);
    await db.query("update discord_bindings set channels = '{}', all_channels = true where bot = $1 and guild = $2", [tally, GUILD]);
    await db.query("delete from bot_channels where channel = $1", [GENERAL]);
    await db.query("update bot_channels set name = 'general' where channel = $1", [OTHER_CHANNEL]);
    try {
      const hello = await call("post_hello", { bot: tally, channel: "general" });
      assert.ok(hello.asked, String(hello.value));
      assert.match(hello.asked.message, /Test server.*#general/);
    } finally {
      await db.query("update discord_bindings set channels = $3, all_channels = $4 where bot = $1 and guild = $2", [tally, GUILD, binding.channels, binding.all_channels]);
      await db.query("insert into bot_channels (guild, channel, name) values ($1, $2, 'general') on conflict (channel) do update set name = excluded.name", [GUILD, GENERAL]);
      await db.query("update bot_channels set name = 'visitors' where channel = $1", [OTHER_CHANNEL]);
    }
  });

  await t.test("pending approvals and install cards recheck other-server status", async () => {
    assert.ok(builder);
    for (const tool of ["uninstall", "add_all_channels"]) {
      const input = camelRun.ask(identity.agent, { kind: "approval", message: "Allow?", detail: { tool: `bot__${tool}`, arguments: { bot, guild: OTHER, channel: OTHER_CHANNEL } }, audience: [USERS.ana.id] });
      assert.equal(await builder.declineUnknownBot(USERS.ana.id, input), true);
      assert.equal(input.state, "declined");
      assert.match((input.answer?.content as { reason: string }).reason, /someone else's server.*public link/);
    }
    const waiting = await call("request_install", { bot: tally, guild: GUILD }, { key: "becomes-other" });
    assert.ok(waiting.asked);
    const request = new URL(waiting.asked.url!).searchParams.get("request")!;
    const input = camelRun.ask(identity.agent, { kind: "url", message: waiting.asked.message, detail: { url: waiting.asked.url!, origin: publicUrl }, audience: [USERS.ana.id] });
    // Even an owner's prior binding follows the web's current `other` flag when the consent row exists.
    await db.query("insert into bot_public_servers (bot, guild) values ($1, $2)", [tally, GUILD]);
    try {
      assert.equal(await builder.installRequest(USERS.ana.id, request), null);
      assert.equal(await builder.installed(USERS.ana.id, request, GUILD, GENERAL), true);
      assert.equal(input.state, "declined");
      assert.equal((await db.query("select fulfilled_at from builder_install_requests where id = $1", [request])).rows[0].fulfilled_at, null);
      assert.equal(await builder.installed(USERS.ana.id, request, GUILD, GENERAL), false, "the card is answered only once");
      const result = await call("request_install", { bot: tally, guild: GUILD }, { key: "becomes-other", answer: { action: "accept" } });
      assert.equal(result.error, true);
      assert.match(result.value, /someone else's server.*public link/);
      const added = await call("add_channel", { bot: tally, guild: GUILD, channel: GENERAL });
      assert.equal(added.error, true);
      assert.match(added.value, /someone else's server.*public link/);
    } finally { await db.query("delete from bot_public_servers where bot = $1 and guild = $2", [tally, GUILD]); }
  });

  await t.test("an install card without a server declines when the web picker chooses an other server", async () => {
    assert.ok(builder);
    const waiting = await call("request_install", { bot: tally }, { key: "picked-other" });
    assert.ok(waiting.asked);
    const request = new URL(waiting.asked.url!).searchParams.get("request")!;
    const input = camelRun.ask(identity.agent, { kind: "url", message: waiting.asked.message, detail: { url: waiting.asked.url!, origin: publicUrl }, audience: [USERS.ana.id] });
    assert.equal(await builder.pickedHere(USERS.ana.id, tally, OTHER, OTHER_CHANNEL), true);
    assert.equal(input.state, "declined");
    assert.equal((await db.query("select fulfilled_at from builder_install_requests where id = $1", [request])).rows[0].fulfilled_at, null);
  });

  await t.test("owned-server tools still work and their results exclude other-server bindings", async () => {
    const added = await call("add_channel", { bot: tally, guild: GUILD, channel: PLAYGROUND });
    assert.equal(added.error, false, added.value);
    assert.ok(added.value.channels.every((channel: { guildId: string }) => channel.guildId === GUILD));
    const removed = await call("uninstall", { bot: tally, guild: GUILD, channel: PLAYGROUND }, { key: "own-with-others", approvedBy: { via: "api", from: USERS.ana.id } });
    assert.equal(removed.error, false, removed.value);
    assert.deepEqual(removed.value.channels.map((channel: { channelId: string }) => channel.channelId), [GENERAL]);
    assert.equal((await call("list_channels", { bot: tally, guild: GUILD })).error, false);
    assert.ok((await call("request_install", { bot: tally, guild: GUILD }, { key: "own-install-with-others" })).asked);
    assert.equal((await db.query("select count(*)::int as n from bot_public_servers where bot = $1", [tally])).rows[0].n, 2);
  });

  await t.test("builder logs and failures still include other-server events, but the bot's server list and channel advice leave them out", async () => {
    for (const [guild, channel, error] of [
      [GUILD, GENERAL, "Owned failure"], [OTHER, OTHER_CHANNEL, notAddedMessage(OTHER_CHANNEL, "visitors")],
      [GUILD, GENERAL, notAddedMessage(OTHER_CHANNEL, "visitors")], [GUILD, GENERAL, notAddedMessage(OTHER_SECOND, "visitors-two")],
    ]) {
      const { rows: [event] } = await db.query(`insert into bot_events (bot, version, kind, ok, reason, error, guild, channel, wall_ms, node)
        values ($1, 1, 'command', false, 'code', $2, $3, $4, 1, 'test') returning id`, [bot, error, guild, channel]);
      await db.query("insert into bot_logs (bot, event_id, level, message, at) values ($1, $2, 'error', $3, now())", [bot, event.id, error]);
    }
    const web = (await api(ana, "GET", `/api/bots/${bot}`)).body;
    assert.ok(web.notAddedChannels.some((channel: { channelId: string }) => channel.channelId === OTHER_CHANNEL), "the web's view is unchanged");
    const logs = (await call("logs", { bot })).value;
    assert.ok(logs.events.some((event: { error: string }) => event.error === "Owned failure"));
    assert.ok(logs.logs.some((line: { message: string }) => line.message === "Owned failure"));
    assert.ok(logs.events.some((event: { error: string }) => event.error.includes("visitors")));
    assert.ok(logs.logs.some((line: { message: string }) => line.message.includes("visitors")));
    assert.equal(logs.notAdded, undefined);
    const failures = (await call("failures", { bot })).value;
    assert.ok(failures.groups.some((group: { error: string }) => group.error === "Owned failure"));
    assert.ok(failures.groups.some((group: { error: string }) => group.error.includes("visitors")), "a failure in an other server is in the answer");
    const listed = (await call("list_bots", {})).value.bots.find((entry: { id: string }) => entry.id === bot);
    assert.equal(listed.notAdded, undefined);
  });

  await t.test("Activity setup asks only the owner and resumes only their exact URL when ready", async t => {
    assert.ok(builder);
    const ready = t.mock.method(builder, "activityReady");
    const setup = (bot: string, options?: Parameters<typeof call>[2]) => call("request_activity_setup", { bot }, options);
    const summary = async (id: string) => (await call("list_bots", {})).value.bots.find((entry: { id: string }) => entry.id === id).inDiscord;
    assert.equal((await setup(tally)).value.needsPage, true);
    assert.equal(await summary(tally), undefined);
    const path = "ui/scores.tsx", source = 'import { Page } from "@camel/ui"; export default <Page title="Scores" access="member" activity />;';
    for (const id of [bot, tally]) await builder.drafts.write(id, [{ path, content: source }]);
    const camel = (await setup(bot)).value;
    assert.deepEqual([camel.done, camel.onCamelsApp, camel.nothingToSetUp, camel.inDiscord.opens, camel.inDiscord.pages],
      [true, true, true, false, "draft only: it opens once a version with a page is published"]);
    // list_bots keeps to what's live: it reads no drafts.
    assert.equal(await summary(bot), undefined);

    const boIdentity = { ...identity, subject: USERS.bo.id, agent: (await api(bo, "POST", "/api/builder/session")).body.agentId as string };
    await db.query("insert into bot_shares (bot) values ($1)", [tally]);
    await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [tally, USERS.bo.id]);
    const collaborator = (await setup(tally, { as: boIdentity })).value;
    assert.equal(collaborator.done, false);
    assert.equal(collaborator.onlyOwner, "Ana");
    assert.equal(collaborator.inDiscord.setupUrl, undefined);
    assert.equal((await call("open_bot", { bot: tally }, { as: boIdentity })).value.inDiscord.onlyOwner, collaborator.inDiscord.onlyOwner);

    // Collaborator cannot enumerate or bind the owner's own-app servers/channels.
    const beforeCollabDiscord = discord.requests.length;
    for (const [name, args, approvedBy] of [
      ["list_channels", { bot: tally }, undefined],
      ["list_channels", { bot: tally, guild: GUILD }, undefined],
      ["add_channel", { bot: tally, guild: GUILD, channel: GENERAL }, undefined],
      ["add_all_channels", { bot: tally, guild: GUILD }, { via: "api", from: USERS.bo.id }],
    ] as const) {
      const refused = await call(name, args, { as: boIdentity, key: `collab-${name}-${"guild" in args ? args.guild : "all"}`, ...(approvedBy ? { approvedBy } : {}) });
      assert.equal(refused.error, true, `${name}: ${JSON.stringify(refused)}`);
      assert.match(String(refused.value), /Only tally's owner/, name);
    }
    assert.equal(discord.requests.length, beforeCollabDiscord, "collaborator own-app channel refusals never contact Discord");

    // Owner cannot enumerate or bind channels in a server they don't manage (even if their app is installed there).
    const UNMANAGED = "100000000000000088";
    const prevHandler = discord.handler;
    discord.handler = req => {
      if (req.method === "GET" && req.path === `/guilds/${UNMANAGED}`) return { body: { id: UNMANAGED, owner_id: USERS.bo.id, roles: [] } };
      if (req.method === "GET" && req.path === `/guilds/${UNMANAGED}/members/${USERS.ana.id}`) return { body: { roles: [] } };
      return prevHandler(req);
    };
    try {
      for (const [name, args, approvedBy] of [
        ["list_channels", { bot: tally, guild: UNMANAGED }, undefined],
        ["add_channel", { bot: tally, guild: UNMANAGED, channel: GENERAL }, undefined],
        ["add_all_channels", { bot: tally, guild: UNMANAGED }, { via: "api", from: USERS.ana.id }],
      ] as const) {
        const refused = await call(name, args, { key: `unmanaged-${name}`, ...(approvedBy ? { approvedBy } : {}) });
        assert.equal(refused.error, true, `${name}: ${JSON.stringify(refused)}`);
        assert.match(String(refused.value), /Manage Server or Administrator/, name);
      }
      assert.equal(discord.requests.some(req => req.path === `/guilds/${UNMANAGED}/channels`), false, "unmanaged server channels are never fetched");
    } finally {
      discord.handler = prevHandler;
    }

    // add_channel and add_all_channels are refused in a turn answering a manager agent's notice.
    await db.query(`insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt)
      values ('chan-notice-brief', $1, 'manager', $2, $3, 'req-chan', 'chan-manager-notice', 'task', 'prompt')`, [tally, USERS.ana.id, identity.agent]);
    try {
      assert.match(String((await call("add_channel", { bot: tally, guild: GUILD, channel: GENERAL }, { request: "chan-manager-notice" })).value), /answers a manager agent's answer/);
      assert.match(String((await call("add_all_channels", { bot: tally, guild: GUILD }, { key: "all-notice", request: "chan-manager-notice", approvedBy: { via: "api", from: USERS.ana.id } })).value), /answers a manager agent's answer/);
    } finally {
      await db.query("delete from manager_briefs where id = 'chan-notice-brief'");
    }

    await db.query("update discord_apps set entry_point_command = null, oauth_redirect = 'none', activity_seen_at = null where application_id = $1", [own.id]);
    const url = `${publicUrl}/bots/${tally}?tab=dashboard&setup=discord`;
    const asked = (await setup(tally, { key: "act" })).asked!;
    assert.deepEqual([asked.url, asked.message], [url, "Put @tally's dashboard inside Discord"]);
    const closed = (await setup(tally, { key: "act-closed", answer: { action: "decline" } })).value;
    assert.deepEqual([closed.done, closed.closed, closed.inDiscord.setupUrl], [false, true, url]);
    const ask = (page: string, as = identity) => camelRun.ask(as.agent, { kind: "url", message: asked.message, detail: { url: page }, audience: [as.subject] });
    const wrongBot = ask(url.replace(tally, bot)), extra = ask(url + "&extra=1"), wrongOwner = ask(url, boIdentity);
    const otherAudience = camelRun.ask(identity.agent, { kind: "url", message: asked.message, detail: { url }, audience: [USERS.bo.id] });
    const wrongKind = camelRun.ask(identity.agent, { kind: "form", message: asked.message, detail: { url }, audience: [USERS.ana.id] });
    const waiting = ask(url);
    assert.equal(await builder.activityReady(own.id), false);
    assert.equal(waiting.state, "pending");
    own.commands.push({ type: 4, name: "launch" });
    own.redirects = ["https://example.test/redirect"];
    await db.query(`insert into app_guilds (app, guild, name, installed, member_count)
      values ($1, $2, 'Ours', true, 14), ($1, $3, 'Other', true, 2), ($1, $4, 'Left', false, 3)
      on conflict (app, guild) do update set member_count = excluded.member_count, installed = excluded.installed`, [own.id, GUILD, OTHER, OTHER_ALL]);
    assert.equal((await api(ana, "POST", `/api/apps/${own.id}/refresh`)).status, 200);
    assert.equal(await ready.mock.calls.at(-1)?.result, true);
    assert.equal(waiting.state, "answered");
    assert.ok([wrongBot, extra, wrongOwner, otherAudience, wrongKind].every(input => input.state === "pending"));
    assert.deepEqual(waiting.answer?.by, { via: "api", actor: USERS.ana.id });
    const resumed = (await setup(tally, { key: "act", answer: { action: "accept" } })).value;
    assert.deepEqual([resumed.done, resumed.already, resumed.inDiscord.opens, resumed.inDiscord.next.url], [true, undefined, false, `https://discord.com/channels/${GUILD}`]);
    assert.deepEqual((await setup(tally)).value, { done: true, already: true, inDiscord: resumed.inDiscord });
    const app = (await call("list_apps", {})).value.apps.find((item: { id: string }) => item.id === own.id);
    assert.deepEqual(app.inDiscord, { activities: "on", clientSecret: true, redirect: "other", openedOnce: false, next: resumed.inDiscord.next });
    assert.ok(!JSON.stringify(resumed).includes(SECRET));

    const release = compilePages({ [path]: source }, {}).pages;
    await db.query("update bot_versions set pages = $2 where bot = any($1)", [[bot, tally], JSON.stringify(release)]);
    assert.equal((await setup(bot)).value.inDiscord.opens, true);
    assert.equal(await summary(tally), "opens: members press the App Launcher next to the message box, pick Tally, then Launch");
    assert.equal((await call("open_bot", { bot: tally })).value.inDiscord.firstPage, "scores (marked <Page activity>)");
    for (const via of ["settings", "request"]) {
      assert.equal((await api(ana, "DELETE", `/api/apps/${own.id}/client-secret`)).status, 200);
      assert.equal(await summary(tally), "1 of 4 set up");
      const input = ask(url);
      if (via === "settings") assert.equal((await api(ana, "PUT", `/api/apps/${own.id}/client-secret`, { secret: SECRET })).status, 200);
      else {
        const card = (await call("request_client_secret", { app: own.id }, { key: "act-secret" })).asked!;
        const id = new URL(card.url!).pathname.split("/").pop();
        assert.equal((await api(ana, "POST", `/api/builder/secret-requests/${id}`, { secret: SECRET })).status, 200);
      }
      assert.equal(await ready.mock.calls.at(-1)?.result, true);
      assert.equal(input.state, "answered");
    }
    assert.ok(!JSON.stringify(camelRun.calls).includes(SECRET));
  });
});
