// Adding a bot to Discord from the chat (src/api/builder.ts, list_installs and request_install): the call waits on a url
// input at <public url>/bots/<id>/add?request=<id>, which starts Discord's screen (the server), then the bot's page (its channel); the pick answers the
// input as the person once the bot is in a channel, and the call made again says where. Also GET /bots/:id/add on its
// own (one click from a DM: signed out, sign in and come back) and GET /api/bots/:id/changes. A real node on Postgres,
// with Discord faked at its HTTP boundary and camelRun at its API (tests/camelrun.ts).
import { ownerToolRouter } from "./owner-tools.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { callback, sessionOf, startSignIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const CHANNEL = "200000000000000002";
const DICE = "200000000000000003";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";

test("request_install, list_installs, GET /bots/:id/add and the changes to publish", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 1 });
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = async req => {
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const form = new URLSearchParams(req.body);
      if (form.get("code")!.startsWith("install-")) {
        return { body: { access_token: "installer", guild: { id: GUILD, name: "Test server" } } };
      }
      const user = form.get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) return { body: [{ id: GUILD, name: "Test server", icon: null, owner: true }] };
    if (req.path === "/users/@me" && req.headers.authorization === "Bearer installer") return { body: USERS.ana };
    if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: CHANNEL, name: "general", type: 0, position: 0 }, { id: DICE, name: "dice", type: 0, position: 1 }] };
    // A bot's hello: its channel, and the server's roles and the app's member (it may post there).
    if (req.method === "GET" && (req.path === `/channels/${CHANNEL}` || req.path === `/channels/${DICE}`)) return { body: { id: req.path.split("/")[2], type: 0, guild_id: GUILD, permission_overwrites: [] } };
    if (req.path === `/guilds/${GUILD}/roles`) return { body: [{ id: GUILD, permissions: String(1n << 10n | 1n << 11n) }] };
    if (req.path === `/guilds/${GUILD}/members/${APP}`) return { body: { roles: [] } };
    if (req.path === "/users/@me" && req.headers.authorization === "Bot bot-token") return { body: { id: APP, username: "camelBot" } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "install-chat-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  });
  const base = node.url;
  camelRun.serveTools(request => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
  const go = async (path: string, cookie?: string) => (await fetch(`${base}${path}`, { redirect: "manual", headers: cookie ? { cookie } : {} })).headers.get("location")!;
  /** Sign in from `start` (a sign-in link), answering Discord as `user`: the session, and where it went after. */
  const signIn = async (user: keyof typeof USERS, start = "/auth/discord") => {
    const started = await startSignIn(base, start);
    const back = await callback(base, started, `${user}:${started.state}`);
    return { cookie: sessionOf(back)!, next: back.headers.get("location") };
  };
  const ana = (await signIn("ana")).cookie;
  const bo = (await signIn("bo")).cookie;
  const api = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  const bot = (await api(ana, "POST", "/api/bots", { name: "dice", description: "Rolls dice" })).body.id as string;

  // What publishing would release: everything, as nothing is live; after a release, nothing.
  assert.deepEqual((await api(ana, "GET", `/api/bots/${bot}/changes`)).body, {
    live: null, liveLabel: null, nextVersion: 1, files: [{ path: "bot.ts", change: "added" }], capabilities: [], commands: { added: ["hello"], removed: [] },
  });
  assert.equal((await api(bo, "GET", `/api/bots/${bot}/changes`)).status, 404);
  assert.equal((await api(ana, "POST", `/api/bots/${bot}/release`, {})).status, 200);
  assert.deepEqual((await api(ana, "GET", `/api/bots/${bot}/changes`)).body, { live: 1, liveLabel: null, nextVersion: 2, files: [], capabilities: [], commands: { added: [], removed: [] } });

  // GET /bots/:id/add signed out: sign in first, then back to it, then Discord's one screen.
  const signInFirst = await go(`/bots/${bot}/add`);
  assert.equal(signInFirst, `/auth/discord?next=${encodeURIComponent(`/bots/${bot}/add`)}`);
  const again = await signIn("ana", signInFirst);
  assert.equal(again.next, `/bots/${bot}/add`);
  const screen = new URL(await go(`/bots/${bot}/add`, again.cookie));
  assert.equal(screen.origin + screen.pathname, "https://discord.com/oauth2/authorize");
  assert.equal(screen.searchParams.get("scope"), "bot applications.commands identify");
  // A sign-in from an add link that fails says so, cancelled on Discord's screen too, whose state stays usable.
  const addSignin = await startSignIn(base, signInFirst);
  const cancelled = await fetch(`${base}/auth/discord/callback?error=access_denied&state=${addSignin.state}`, { redirect: "manual", headers: { cookie: addSignin.cookies } });
  assert.equal(cancelled.headers.get("location"), "/?signinError=signin_cancelled");
  const failedToInstall = () => db.query("select 1 from ops_events where kind = 'signin_failed' and detail->>'to' = 'install' and detail->>'stage' = 'callback'");
  for (let tries = 0; tries < 100 && !(await failedToInstall()).rowCount; tries++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await failedToInstall()).rowCount, 1);
  assert.equal((await callback(base, addSignin, `ana:${addSignin.state}`)).headers.get("location"), `/bots/${bot}/add`);
  // Discord fetching a signed-out add link for its preview: the preview, with no sign-in begun or logged.
  const startsOf = async () => (await db.query("select count(*)::int as n from oauth_states")).rows[0].n as number;
  const fetchAs = (userAgent: string) => fetch(`${base}/bots/${bot}/add`, { redirect: "manual", headers: { "user-agent": userAgent } });
  const starts = await startsOf(), logged: string[] = [], log = console.log;
  console.log = (...args: unknown[]) => void logged.push(args.join(" "));
  let preview: Response;
  try { preview = await fetchAs("Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)"); }
  finally { console.log = log; }
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("location"), null);
  assert.equal(preview.headers.get("set-cookie"), null);
  const tags = await preview.text();
  assert.match(tags, /<meta property="og:title" content="camelBot • Discord App">/);
  assert.match(tags, /<meta property="og:image" content="https:\/\/discord\.com\/api\/v9\/applications\/[^/"]+\/og\.png">/);
  assert.equal(await startsOf(), starts);
  assert.ok(!logged.some(line => line.includes('"install_link"')), logged.join("\n"));
  // People go to sign in: browsers, Discord's in-app browser and its desktop app (`discord/<version>`) included.
  for (const userAgent of [
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 discord/255.0",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9163 Chrome/124.0.6367.243 Electron/30.2.0 Safari/537.36",
  ]) {
    assert.equal((await fetchAs(userAgent)).headers.get("location"), signInFirst, userAgent);
  }
  // Signed in, the fetcher's name changes nothing.
  assert.equal((await fetch(`${base}/bots/${bot}/add`, { redirect: "manual", headers: { cookie: again.cookie, "user-agent": "Discordbot/2.0" } })).status, 302);
  // Only a path of this app comes back after a sign-in.
  assert.equal((await signIn("ana", `/auth/discord?next=${encodeURIComponent("//evil.example/x")}`)).next, "/");
  for (const away of ["/\\evil.example", "https://evil.example/", "javascript:alert(1)"]) {
    assert.equal((await signIn("ana", `/auth/discord?next=${encodeURIComponent(away)}`)).next, "/", away);
  }
  // The web app's sign-in from a page (lib/sign-in.ts) comes back to it.
  assert.equal((await signIn("ana", `/auth/discord?next=${encodeURIComponent("/new")}`)).next, "/new");
  // Someone else's bot: not theirs to add; a page says so, with a way to sign in as someone else.
  const notYours = await fetch(`${base}/bots/${bot}/add`, { redirect: "manual", headers: { cookie: bo } });
  assert.equal(notYours.status, 403);
  assert.match(await notYours.text(), /doesn&#39;t own this bot/);

  // The tools, as camelRun calls them.
  const tools = `${publicUrl}/builder/mcp`;
  const routed = ownerToolRouter(db, camelRun, base, tools);
  const mcp = camelRun.recorded(request => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: (await api(ana, "POST", "/api/builder/session")).body.agentId as string };
  const call = async (name: string, args: Record<string, unknown>, options: { key?: string; answer?: { action: "accept" | "decline"; content?: unknown } } = {}) => {
    const params = {
      name, arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}),
      ...(options.answer ? { inputResponses: { input_1: options.answer } } : {}),
    };
    const result = (await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params }, await routed(name, args, identity)))).json()).result;
    if (result.resultType === "input_required") return { asked: result.inputRequests.input_1.params as { mode: string; url: string; message: string; requestedSchema?: any } };
    const text = (result.content[0] as { text: string }).text;
    return { error: result.isError === true, value: result.isError ? text : JSON.parse(text) };
  };

  assert.deepEqual((await call("list_installs", {})).value, { bots: [{ id: bot, name: "dice", status: "live", app: "camel", servers: [] }] });

  // request_install: a card whose page is the bot's one screen, for this request.
  const { asked } = await call("request_install", { bot: "dice" }, { key: "call-1" });
  assert.ok(asked);
  assert.equal(asked.message, "Add @dice to Discord: pick a server and a channel");
  const [, request] = new RegExp(`^${publicUrl}/bots/${bot}/add\\?request=([A-Za-z0-9_-]{32})$`).exec(asked.url) ?? [];
  assert.ok(request, asked.url);
  const input = camelRun.ask((await routed("request_install", { bot }, identity)).agent, { kind: "url", message: asked.message, detail: { url: asked.url, origin: publicUrl }, audience: [USERS.ana.id] });
  // Not someone else's to use.
  assert.equal((await fetch(`${base}/bots/${bot}/add?request=${request}`, { redirect: "manual", headers: { cookie: bo } })).status, 403);

  // The card's page: Discord's screen, which picks the server; back from it, the bot's page picks the channel, and that
  // answers camel-builder's input.
  const link = new URL(await go(`/bots/${bot}/add?request=${request}`, ana));
  const state = link.searchParams.get("state")!;
  const back = await go(`/auth/install/callback?code=install-1&state=${encodeURIComponent(state)}&guild_id=${GUILD}`, ana);
  assert.equal(back, `/bots/${bot}?installed=1&guildId=${GUILD}`);
  assert.equal(input.state, "pending");
  assert.equal((await api(ana, "POST", `/api/bots/${bot}/bindings`, { guildId: GUILD, channelId: CHANNEL })).status, 201);
  assert.equal(input.state, "answered");
  assert.deepEqual(input.answer?.by, { via: "api", from: { id: USERS.ana.id } });
  // Made again with the answer: where it went.
  // Its first go-live, and Ana is in the first-users test's arm that gets a hello (src/api/first-users.ts): camel-builder
  // offers it, as its call goes on (no DM card).
  assert.deepEqual((await call("request_install", { bot: "dice" }, { key: "call-1", answer: { action: "accept" } })).value, {
    done: true, bot: { id: bot, name: "dice" }, guild: { id: GUILD, name: "Test server" }, channel: { id: CHANNEL, name: "general" },
    hello: "Call post_hello for @dice now, with nothing before it: its card says it's live in Test server and offers to post its hello in #general. Don't write the hello yourself.",
  });
  assert.equal(discord.requests.filter(req => req.method === "POST" && req.path === "/users/@me/channels").length, 0);
  // post_hello: a card (a form) with the offer, then its words; Not now, Copy it and Post it are each kept.
  const words = "Hi, I'm dice. Here's what I can do:\n- /dice hello · Say hello\nOr start a message with my name, like “dice, hi”.";
  const offer = "dice is live in Test server. Want dice to say hi so your group knows it's there? It would post this in #general. Reply to change the words or the channel.";
  const hello = await call("post_hello", { bot }, { key: "hello-1" });
  assert.deepEqual([hello.asked?.mode, hello.asked?.message, hello.asked?.requestedSchema?.properties.hello.enum], ["form", `${offer}\n\n${words}`, ["post", "copy"]]);
  assert.deepEqual((await call("post_hello", { bot }, { key: "hello-1", answer: { action: "decline" } })).value, { posted: false, reason: "Not now: they don't want it posted. Don't offer it again unless they ask." });
  const kept = async () => (await db.query("select offered_at is not null as offered, dismissed_at is not null as dismissed, copied_at is not null as copied, posted_at is not null as posted, hello_via from bot_go_lives where bot = $1", [bot])).rows[0];
  assert.deepEqual(await kept(), { offered: true, dismissed: true, copied: false, posted: false, hello_via: "builder" });
  // Never a channel it isn't added to, by name or id (on the shared app, other owners' bots' channels are camelBot's too).
  assert.match(String((await call("post_hello", { bot, channel: "#dice" }, { key: "hello-u1" })).value), /@dice isn't added to a channel called #dice\. Its hello can go only in a channel it's added to\./);
  assert.match(String((await call("post_hello", { bot, channel: DICE }, { key: "hello-u2" })).value), /@dice isn't added to that channel\./);
  assert.equal((await api(ana, "POST", `/api/bots/${bot}/bindings`, { guildId: GUILD, channelId: DICE })).status, 201);
  // Other words, in another of its channels, when asked: copied, to post them yourself.
  const other = await call("post_hello", { bot, text: "Hi @everyone, I'm dice. Roll with /dice hello.", channel: "#dice" }, { key: "hello-2" });
  assert.equal(other.asked?.message, "dice is live in Test server. Want dice to say hi so your group knows it's there? It would post this in #dice. Reply to change the words or the channel.\n\nHi @everyone, I'm dice. Roll with /dice hello.");
  assert.deepEqual((await call("post_hello", { bot, text: "Hi @everyone, I'm dice. Roll with /dice hello.", channel: "#dice" }, { key: "hello-2", answer: { action: "accept", content: { hello: "copy" } } })).value, {
    posted: false, copied: true, channel: "#dice", text: "Hi @everyone, I'm dice. Roll with /dice hello.", next: "They copied it to post it themselves: nothing more to do.",
  });
  assert.match(String((await call("post_hello", { bot, channel: "nowhere" }, { key: "hello-x" })).value), /isn't added to a channel called #nowhere/);
  // Post it: as the bot, mentioning no one (@everyone pings nobody), recorded as its message.
  const said = { bot, text: "Hi @everyone, I'm dice.", channel: DICE };
  assert.ok((await call("post_hello", said, { key: "hello-3" })).asked);
  const posted = (await call("post_hello", said, { key: "hello-3", answer: { action: "accept", content: { hello: "post" } } })).value;
  const message = discord.requests.find(req => req.method === "POST" && req.path === `/channels/${DICE}/messages`)!;
  const { nonce, ...body } = message.body;
  assert.deepEqual(body, { content: "Hi @everyone, I'm dice.", allowed_mentions: { parse: [] }, enforce_nonce: true });
  assert.match(nonce, /^[\w-]{25}$/);
  const { rows: [sent] } = await db.query("select message, bot from discord_sent where channel = $1", [DICE]);
  assert.equal(sent.bot, bot);
  assert.deepEqual(posted, { posted: true, bot: { id: bot, name: "dice" }, channel: "#dice", url: `https://discord.com/channels/${GUILD}/${DICE}/${sent.message}`, text: "Hi @everyone, I'm dice." });
  // The same call again (camelRun's retry) posts nothing more.
  assert.deepEqual((await call("post_hello", said, { key: "hello-3", answer: { action: "accept", content: { hello: "post" } } })).value, posted);
  assert.equal(discord.requests.filter(req => req.method === "POST" && req.path === `/channels/${DICE}/messages`).length, 1);
  // Taken out of #dice: no hello goes there again.
  assert.equal((await api(ana, "DELETE", `/api/bots/${bot}/bindings/${GUILD}/${DICE}`)).status, 204);
  assert.match(String((await call("post_hello", { bot, channel: DICE }, { key: "hello-u3" })).value), /@dice isn't added to that channel\./);
  assert.deepEqual(await kept(), { offered: true, dismissed: true, copied: true, posted: true, hello_via: "builder" });
  // The link again changes nothing more; the request is done.
  assert.match(await go(`/bots/${bot}/add?request=${request}`, ana), /installError=This%20link%20expired/);

  assert.deepEqual((await call("list_installs", { bot: "dice" })).value.bots[0].servers, [
    { id: GUILD, name: "Test server", appInServer: true, channels: [{ id: CHANNEL, name: "general" }] },
  ]);

  // Declined: done false.
  const second = await call("request_install", { bot: "dice", guild: GUILD }, { key: "call-2" });
  assert.ok(second.asked);
  assert.deepEqual((await call("request_install", { bot: "dice", guild: GUILD }, { key: "call-2", answer: { action: "decline" } })).value, { done: false, reason: "The person chose not to add it now" });
  assert.match(String((await call("request_install", { bot: "dice", guild: "nope" }, { key: "call-3" })).value), /guild: a server's id/);

  // Every channel: the card says so; Discord's screen picks the server, with no channel to pick after.
  const everywhere = await call("request_install", { bot: "dice", guild: GUILD, allChannels: true }, { key: "call-4" });
  assert.equal(everywhere.asked?.message, "Add @dice to every channel of a server: pick the server");
  const [, allRequest] = new RegExp(`request=([A-Za-z0-9_-]{32})$`).exec(everywhere.asked!.url) ?? [];
  const allInput = camelRun.ask((await routed("request_install", { bot }, identity)).agent, { kind: "url", message: everywhere.asked!.message, detail: { url: everywhere.asked!.url, origin: publicUrl }, audience: [USERS.ana.id] });
  const allState = new URL(await go(`/bots/${bot}/add?request=${allRequest}`, ana)).searchParams.get("state")!;
  assert.equal(await go(`/auth/install/callback?code=install-2&state=${encodeURIComponent(allState)}&guild_id=${GUILD}`, ana), `/bots/${bot}?added=1&guildId=${GUILD}&allChannels=1`);
  assert.equal(allInput.state, "answered");
  assert.deepEqual((await call("request_install", { bot: "dice", guild: GUILD, allChannels: true }, { key: "call-4", answer: { action: "accept" } })).value, {
    done: true, bot: { id: bot, name: "dice" }, guild: { id: GUILD, name: "Test server" }, allChannels: true,
  });
  assert.deepEqual((await call("list_installs", { bot: "dice" })).value.bots[0].servers, [{ id: GUILD, name: "Test server", appInServer: true, channels: [], allChannels: true }]);
});
