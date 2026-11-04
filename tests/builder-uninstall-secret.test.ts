// camel-builder's uninstall (behind the person's approval, like delete_bot), request_client_secret (a secure page
// for an own app's client secret, like request_bot_token's), and adding a bot under its own app to channels: request_install
// on Discord's one screen once the app's OAuth2 page has our redirect, else on the bot's page; or list_channels and add_channel. A real node on Postgres, Discord faked at its HTTP
// boundary, camelRun at its API (tests/camelrun.ts).
import { ownerToolRouter } from "./owner-tools.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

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

test("uninstall waits for the owner's approval; request_client_secret takes the secret on its own page, never in the chat", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 1 });
  const apps = new FakeApps();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = async req => {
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
    if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: GENERAL, name: "general", type: 0, position: 0 }, { id: PLAYGROUND, name: "playground", type: 0, position: 1 }, { id: LOUNGE, name: "Lounge", type: 2, position: 2 }] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "uninstall-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
  });
  const base = node.url;
  camelRun.serveTools(request => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
  const signIn = (user: keyof typeof USERS) => signInAt(base, user);
  const [ana, bo] = [await signIn("ana"), await signIn("bo")];
  const api = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };

  const tools = `${publicUrl}/builder/mcp`;
  const routed = ownerToolRouter(db, camelRun, base, tools);
  const mcp = camelRun.recorded(request => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: (await api(ana, "POST", "/api/builder/session")).body.agentId as string };
  const call = async (name: string, args: Record<string, unknown>, options: { key?: string; approvedBy?: Record<string, unknown>; answer?: { action: "accept" | "decline" } } = {}) => {
    const message = {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}), ...(options.answer ? { inputResponses: { input_1: options.answer } } : {}) },
    };
    const caller = await routed(name, args, identity);
    const request = options.approvedBy
      ? new Request(tools, {
        method: "POST", body: JSON.stringify(message),
        headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream",
          authorization: `Bearer ${await camelRun.runtime.token(caller, tools, { claims: { approval: { input: `in_${randomBytes(4).toString("hex")}`, by: options.approvedBy, at: Date.now() } } })}`,
        },
      })
      : await camelRun.runtime.request(tools, message, caller);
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
  assert.deepEqual(input.answer?.by, { via: "api", from: { id: USERS.ana.id } });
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
  discord.handler = req => req.path === "/guilds/100000000000000077/channels" ? { status: 403, body: { code: 50001, message: "Missing Access" } } : handler(req);
  assert.match(String((await call("add_channel", { bot: tally, guild: "100000000000000077", channel: GENERAL })).value), new RegExp(`isn't in that server: share https://discord\\.com/oauth2/authorize\\?client_id=${own.id}`));
  assert.match(String((await call("list_channels", { bot: "dice" })).value), /Camel's app: request_install .* \/camel add bot:dice/);

  // Once its owner adds the redirect in the portal, request_install shows Discord's one screen.
  own.redirects = [`${publicUrl}/auth/install/callback`];
  assert.equal((await call("request_install", { bot: tally }, { key: "inst-2" })).asked!.message, "Add @tally to Discord: pick a server and a channel");

  // Without it, the person picks the channel on the bot's page: that answers the card, and the call says where.
  own.redirects = [];
  own.guilds = [{ id: GUILD, name: "Test server" }];
  const card = (await call("request_install", { bot: tally }, { key: "inst-3" })).asked!;
  const waiting = camelRun.ask((await routed("request_install", { bot: tally }, identity)).agent, { kind: "url", message: card.message, detail: { url: card.url!, origin: publicUrl }, audience: [USERS.ana.id] });
  assert.equal((await api(ana, "POST", `/api/bots/${tally}/bindings`, { guildId: GUILD, channelId: GENERAL })).status, 201);
  assert.equal(waiting.state, "answered");
  assert.deepEqual(waiting.answer?.by, { via: "api", from: { id: USERS.ana.id } });
  assert.deepEqual((await call("request_install", { bot: tally }, { key: "inst-3", answer: { action: "accept" } })).value, {
    done: true, bot: { id: tally, name: "tally" }, guild: { id: GUILD, name: "Test server" }, channel: { id: GENERAL, name: "general" },
  });
});
