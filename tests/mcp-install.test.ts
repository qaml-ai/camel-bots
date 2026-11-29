// Adding a bot to Discord from the ChatGPT app (src/api/mcp.ts) on a real node, Discord and camelRun faked: the card's
// install link comes back to a page that picks the channel itself, whoever the browser is signed in as; add_to_channel
// puts a bot in a server camelBot is already in with the person's bots, refusing a channel it can't use with those it
// can. And the funnel's log lines: mcp_session, mcp_call, mcp_turn_delivered, mcp_turn_abandoned, install_* with `via`.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { userAgentKey } from "../src/api/builder.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519, until } from "./discord/fakes.ts";
import { signIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const APP = "500000000000000001";
const GUILD = "100000000000000002";
const GENERAL = "200000000000000002", PLAYGROUND = "200000000000000003", VOICE = "200000000000000009", HIDDEN = "200000000000000099";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const ANA = { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null };

test("ChatGPT app installs: the return page picks the channel, add_to_channel, and the funnel's logs", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new LocalWorkerdExec();
  let node: BotsNode | undefined;
  // Every JSON line the node logs, parsed.
  const lines: Array<Record<string, any>> = [];
  const { log, error } = console;
  const keep = (args: unknown[]) => { try { const line = JSON.parse(String(args[0])); if (line && typeof line === "object") lines.push(line); } catch {} };
  console.log = (...args: unknown[]) => { keep(args); log(...args); };
  console.error = (...args: unknown[]) => { keep(args); error(...args); };
  after(async () => {
    console.log = log; console.error = error;
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  const logged = (type: string, match: Record<string, unknown> = {}) => lines.filter(line => line.type === type && Object.entries(match).every(([key, value]) => line[key] === value));

  let managesServer = false, permissionError = true;
  discord.handler = req => {
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const code = new URLSearchParams(req.body).get("code")!;
      if (code.startsWith("install-")) return { body: { access_token: "installer", ...(code === "install-no-identity" ? { scope: "bot applications.commands" } : {}), guild: { id: GUILD, name: "Test server", icon: null, system_channel_id: GENERAL } } };
      return { body: { access_token: "token-ana", refresh_token: "refresh-ana", expires_in: 3600 } };
    }
    if (req.path === "/users/@me" && (req.headers.authorization === "Bearer token-ana" || req.headers.authorization === "Bearer installer")) return { body: ANA };
    if (req.path === `/guilds/${GUILD}/members/${ANA.id}`) return permissionError
      ? { status: 503, body: { message: "Unavailable" } } : { body: { roles: [] } };
    if (req.path === `/guilds/${GUILD}/channels`) {
      return { body: [{ id: GENERAL, name: "general", type: 0, position: 0 }, { id: PLAYGROUND, name: "playground", type: 0, position: 1 }, { id: VOICE, name: "Voice", type: 2 }] };
    }
    if (req.path === `/guilds/${GUILD}`) return { body: { id: GUILD, owner_id: managesServer ? ANA.id : "another-user", roles: [], system_channel_id: GENERAL } };
    if (req.path === "/users/@me/guilds") return { body: [{ id: GUILD, name: "Test server", owner: true }, { id: "100000000000000077", name: "Big server", permissions: "32" }, { id: "100000000000000078", name: "Member only", permissions: "0" }] };
    if (req.path === `/channels/${HIDDEN}`) return { status: 403, body: { code: 50001, message: "Missing Access" } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  const publicUrl = "https://bots.example";
  node = await createNode({
    node: "mcp-install", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test", mcpTurnWaitMs: 1500 },
  });
  const base = node.url;

  // Ana signs in with Discord and connects the app, as ChatGPT does.
  const cookie = await signIn(base, "ana");
  // A new account's servers at sign-in: how many they manage, and how many have camelBot (none yet). Counts only.
  await until(() => logged("signup_context").length === 1);
  assert.deepEqual((({ managed, managedWithCamelBot }) => ({ managed, managedWithCamelBot }))(logged("signup_context")[0]!), { managed: 2, managedWithCamelBot: 0 });
  const client = await (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    client_name: "ChatGPT", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_post",
  }) })).json();
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, scope: "bots", state: "s1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${publicUrl}/mcp`,
  });
  const allowed = await fetch(`${base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(query), decision: "allow" }) });
  const code = new URL(allowed.headers.get("location")!).searchParams.get("code")!;
  const tokens = await (await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({
    client_id: client.client_id, client_secret: client.client_secret, resource: `${publicUrl}/mcp`, grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier,
  }) })).json();
  assert.ok(tokens.access_token);

  // A turn from an earlier conversation nobody fetched: the first request's sweep logs it, once.
  await db.query("insert into mcp_turns (request_id, owner, agent, started_at) values ('mcp_old', $1, 'agent-gone', now() - interval '1 hour')", [ANA.id]);

  let nextId = 1;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) });
    return (await response.json()).result;
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => await rpc("tools/call", { name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any };

  // initialize and tools/list: who opened the app, with which client.
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "openai-mcp", version: "1.0.0" } });
  assert.ok(!(await rpc("tools/list")).tools.some((tool: { name: string }) => /transfer/.test(tool.name)));
  assert.deepEqual(logged("mcp_session").map(line => [line.method, line.owner, line.client, line.clientName ?? null, line.clientVersion ?? null]),
    [["initialize", ANA.id, "ChatGPT", "openai-mcp", "1.0.0"], ["tools/list", ANA.id, "ChatGPT", null, null]]);
  await until(() => logged("mcp_turn_abandoned").length === 1);
  assert.deepEqual((({ owner, request, polls, finished }) => ({ owner, request, polls, finished }))(logged("mcp_turn_abandoned")[0]!), { owner: ANA.id, request: "mcp_old", polls: 0, finished: false });

  // A bot, its turn delivered with the create_bot call (no polls), its description's length logged (never its text).
  const agentKey = userAgentKey(publicUrl, ANA.id);
  const playTurn = async (text: RegExp, reply: string) => {
    await until(() => !!camelRun.agent(agentKey)?.prompts.some(entry => text.test(entry.text)));
    const prompt = camelRun.agent(agentKey)!.prompts.find(entry => text.test(entry.text))!;
    camelRun.end(camelRun.agent(agentKey)!.id, prompt.requestId, { reply });
  };
  const description = "Greets people who say hello";
  const creating = call("create_bot", { description, name: "greeter" });
  await playTurn(/greeter is a new bot/, "Built @greeter.");
  const greeter = (await creating).structuredContent.bot;
  assert.equal(logged("mcp_bot_created")[0]!.descriptionChars, description.length);
  const created = logged("mcp_call", { tool: "create_bot" })[0]!;
  assert.deepEqual([created.outcome, created.client, created.status, typeof created.ms], ["ok", "ChatGPT", "done", "number"]);
  assert.deepEqual((({ status, polls }) => ({ status, polls }))(logged("mcp_turn_delivered", { request: created.request })[0]!), { status: "done", polls: 0 });
  // One that outlasts the call: polled, then delivered with its poll count.
  const working = (await call("message_builder", { bot: "greeter", message: "Say hi with an emoji" })).structuredContent.builder;
  assert.equal(working.status, "working");
  assert.equal(logged("mcp_turn_delivered", { request: working.requestId }).length, 0);
  camelRun.end(camelRun.agent(agentKey)!.id, working.requestId, { reply: "Done." });
  assert.equal((await call("get_builder_reply", { requestId: working.requestId })).structuredContent.builder.status, "done");
  assert.deepEqual([logged("mcp_call", { tool: "get_builder_reply" })[0]!.poll, logged("mcp_turn_delivered", { request: working.requestId })[0]!.polls], [1, 1]);
  // A refusal has its code.
  await call("get_bot", { bot: "nope" });
  assert.equal(logged("mcp_call", { tool: "get_bot", outcome: "tool_error" })[0]!.code, "no_bot");
  assert.equal(logged("mcp_call", { tool: "get_builder_reply", outcome: "tool_error" }).length, 0);
  await call("get_builder_reply", { requestId: "mcp_nope" });
  assert.equal(logged("mcp_call", { tool: "get_builder_reply", outcome: "tool_error" })[0]!.code, "no_request");

  // The card: in no server yet, and none to offer; its link is the MCP's.
  const card = (await call("get_bot", { bot: "greeter" })).structuredContent;
  assert.deepEqual([card.bot.installedIn, card.servers], [[], []]);
  assert.equal(logged("install_link_made", { bot: greeter.id, via: "mcp" }).at(-1)!.owner, ANA.id);
  const state = new URL(card.install.url).searchParams.get("state")!;
  // Back from Discord's screen in the browser that is signed in as Ana: the page picks the channel (not the web app's).
  const back = await fetch(`${base}/auth/install/callback?code=install-1&state=${encodeURIComponent(state)}&guild_id=${GUILD}`, { headers: { cookie }, redirect: "manual" });
  const page = await back.text();
  assert.deepEqual([back.status, back.headers.get("location")], [200, null]);
  assert.match(page, /Added to Test server: pick its channel/);
  assert.ok(page.includes(`<option value="${GENERAL}" selected>#general</option>`), page);
  assert.deepEqual((({ stage, via, owner, session, where }) => ({ stage, via, owner, session, where }))(logged("install_link", { bot: greeter.id })[0]!), { stage: "pick_channel", via: "mcp", owner: ANA.id, session: "owner", where: "page" });
  const token = /name="t" value="([^"]+)"/.exec(page)![1]!;
  // Back in ChatGPT without picking there: the card offers that server (they added camelBot to it) and its channels.
  const returned = (await call("get_bot", { bot: "greeter" })).structuredContent;
  assert.deepEqual(returned.servers, [{ id: GUILD, name: "Test server", members: null, bots: [] }]);
  assert.deepEqual([returned.picker.server.id, returned.picker.suggested, returned.picker.channels.length], [GUILD, GENERAL, 2]);
  assert.deepEqual((await db.query("select guild, owner, via from bot_installs where bot = $1", [greeter.id])).rows, [{ guild: GUILD, owner: ANA.id, via: "mcp" }]);
  assert.equal(typeof logged("install_link", { bot: greeter.id })[0]!.linkAgeMs, "number");
  const picked = await fetch(`${base}/auth/install/channel`, { method: "POST", headers: { origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: token, channel: GENERAL }) });
  const done = await picked.text();
  assert.match(done, /@greeter is live in #general/);
  assert.match(done, /Go back to ChatGPT: it&#39;s added, and the bot&#39;s card shows it\./);
  assert.deepEqual((({ via, owner, where, channel }) => ({ via, owner, where, channel }))(logged("install_completed", { bot: greeter.id })[0]!), { via: "mcp", owner: ANA.id, where: "page", channel: GENERAL });
  // The card checks again: live there, with the ids to open it in Discord.
  const live = (await call("get_bot", { bot: "greeter" })).structuredContent;
  assert.deepEqual([live.bot.status, live.bot.installedIn], ["live", [{ server: "Test server", channel: "#general", serverId: GUILD, channelId: GENERAL }]]);
  assert.deepEqual(live.servers, [{ id: GUILD, name: "Test server", members: null, bots: ["greeter"] }]);

  // Discord can return without identify. A signed-in owner still gets an install row for the card.
  await db.query("delete from bot_installs where guild=$1", [GUILD]);
  const fresh = (await call("get_install_link", { bot: "greeter" })).structuredContent;
  const noIdentity = new URL(fresh.install.url).searchParams.get("state")!;
  await fetch(`${base}/auth/install/callback?code=install-no-identity&state=${encodeURIComponent(noIdentity)}&guild_id=${GUILD}`, { headers: { cookie }, redirect: "manual" });
  assert.deepEqual((await db.query("select owner,installer_verified_at from bot_installs where guild=$1", [GUILD])).rows,
    [{ owner: ANA.id, installer_verified_at: null }]);
  assert.deepEqual((await call("add_to_channel", { bot: "greeter" })).structuredContent.servers, []);
  // Discord errors leave the row unverified and are retried.
  // A bot binding stays after a transfer. It cannot authorize the new owner to use the installer's server.
  await db.query("insert into users (id, name) values ('300000000000000099', 'Installer')");
  await db.query("update bot_installs set owner = $1 where guild = $2", ["300000000000000099", GUILD]);
  assert.deepEqual((await call("add_to_channel", { bot: "greeter" })).structuredContent.servers, []);
  assert.equal((await call("add_to_channel", { bot: "greeter", server: GUILD, channel: PLAYGROUND })).isError, true);
  permissionError = false;
  managesServer = true;
  assert.deepEqual((await call("add_to_channel", { bot: "greeter" })).structuredContent.servers.map((server: { id: string }) => server.id), [GUILD]);
  managesServer = false;
  await db.query("update bot_installs set owner = $1 where guild = $2", [ANA.id, GUILD]);

  // A binding-only yes can list the server, but the named binding checks current permission.
  assert.equal((await call("add_to_channel", { bot: "greeter", server: GUILD, channel: PLAYGROUND })).isError, true);
  managesServer = true;
  // A second bot goes in that server without Discord's screen: add_to_channel lists the server, then its channels.
  const making = call("create_bot", { description: "Rolls dice", name: "dice" });
  await playTurn(/dice is a new bot/, "Built @dice.");
  await making;
  const listed = (await call("add_to_channel", { bot: "dice" })).structuredContent;
  assert.deepEqual(listed.servers.map((server: { id: string }) => server.id), []);
  assert.match(listed.next, /install.url/);
  const picker = (await call("add_to_channel", { bot: "dice", server: "test server" })).structuredContent.picker;
  assert.deepEqual(picker, { server: { id: GUILD, name: "Test server", members: null }, channels: [{ id: GENERAL, name: "#general", category: null }, { id: PLAYGROUND, name: "#playground", category: null }], suggested: GENERAL });
  // A channel it can't use is refused with the ones it can, and the code is logged.
  for (const [channel, codeWanted] of [["#nope", "no_channel"], [VOICE, "invalid_request"], [HIDDEN, "channel_hidden"]] as const) {
    const refused = await call("add_to_channel", { bot: "dice", server: GUILD, channel });
    assert.equal(refused.isError, undefined, channel);
    assert.equal(refused.structuredContent.refused.code, codeWanted);
    assert.equal(refused.structuredContent.picker.channels.length, 2);
    assert.equal(logged("mcp_call", { tool: "add_to_channel", outcome: "refused", code: codeWanted }).length, 1, channel);
  }
  // Only servers it is in with the person's bots.
  const elsewhere = await call("add_to_channel", { bot: "dice", server: "100000000000000099" });
  assert.equal(elsewhere.isError, true);
  assert.match(elsewhere.content[0]!.text, /isn't in a server called 100000000000000099 with the person's bots \(it is in Test server\)\. .*get_install_link/);
  assert.equal(logged("mcp_call", { tool: "add_to_channel", outcome: "tool_error" })[0]!.code, "not_your_server");
  const added = (await call("add_to_channel", { bot: "dice", server: GUILD, channel: "playground" })).structuredContent;
  assert.deepEqual([added.bot.status, added.bot.publishedVersion, added.added], ["live", 1, { server: "Test server", serverId: GUILD, channel: "#playground", channelId: PLAYGROUND }]);
  assert.match(added.next, /@dice is live in #playground on Test server: type \/ there to use its commands, and ask a friend to try it\./);
  assert.deepEqual((({ via, where, guild, channel }) => ({ via, where, guild, channel }))(logged("install_completed", { where: "add_to_channel" })[0]!), { via: "mcp", where: "add_to_channel", guild: GUILD, channel: PLAYGROUND });
  // A public binding and even an old public install are not evidence that the owner manages that server.
  await db.query("insert into bot_public_servers (bot, guild) values ($1, $3), ($2, $3)", [greeter.id, added.bot.id, GUILD]);
  await db.query("update bot_installs set via = 'public' where guild = $1", [GUILD]);
  const publicCard = (await call("get_bot", { bot: "greeter" })).structuredContent;
  assert.deepEqual(publicCard.servers, []);
  assert.deepEqual(publicCard.bot.installedIn, []);
  assert.equal(publicCard.picker, undefined);
  assert.equal((await call("add_to_channel", { bot: "greeter", server: GUILD, channel: PLAYGROUND })).isError, true);
  assert.equal((await db.query("select count(*)::int as n from bot_public_servers where guild = $1", [GUILD])).rows[0].n, 2);
  // The card's events: the event's name, for the person's own bot only.
  assert.deepEqual((await call("record_card_event", { bot: "dice", event: "picker_shown" })).structuredContent, { ok: true });
  assert.deepEqual((({ owner, bot, event }) => ({ owner, bot, event }))(logged("mcp_card_event")[0]!), { owner: ANA.id, bot: added.bot.id, event: "picker_shown" });
  assert.equal((await call("record_card_event", { bot: "dice", event: "anything" })).isError, true);
  // No message text in any of the funnel's lines.
  const funnel = lines.filter(line => /^(mcp_|install_)/.test(line.type));
  assert.ok(funnel.length > 10);
  for (const text of [description, "Say hi with an emoji", "Built @greeter."]) assert.ok(!JSON.stringify(funnel).includes(text), text);
});
