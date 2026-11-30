// The MCP endpoint (/mcp, src/api/mcp.ts) and its OAuth server (src/api/oauth.ts) on a real node: Postgres, Discord
// faked at its REST boundary, camelRun faked at its HTTP API (tests/camelrun.ts), whose camel-builder turns the tests
// play. The path an app directory's client takes: discovery from the 401, dynamic registration, sign-in (an operator's
// email and password account, or Discord), consent, PKCE, the tools, refresh and revocation.
import { TierLimitError } from "../src/app/tier-gates.ts";
import { tierLimitCounts, tierLimitWords } from "../src/shared/tier-limit-words.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { TURN_LIMIT_REPLY, pickServerForm, pickServerMessage, userAgentKey } from "../src/api/builder.ts";
import { OPENAI_APPS_CHALLENGE } from "../src/api/apps-challenge.ts";
import { STARTERS, createMcp } from "../src/api/mcp.ts";
import { hashPassword } from "../src/api/passwords.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { AI_PLATFORMS, MODEL_ID } from "../plugins/chatgpt/build.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { callback, sessionOf, startSignIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const APP = "500000000000000001";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const publicUrl = "https://bots.example";
const ANA = { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null };
const REVIEWER = { email: "review@example.com", password: "correct-horse-battery-staple-42", user: "pw_0123456789abcdef" };

test("MCP over OAuth: discovery, registration, password and Discord sign-in, consent, the tools, the widget, refresh, revocation", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new LocalWorkerdExec();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = req => {
    if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: "token-ana", refresh_token: "refresh-ana", expires_in: 3600 } };
    if (req.path === "/users/@me" && req.headers.authorization === "Bearer token-ana") return { body: ANA };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "mcp-a", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test", mcpTurnWaitMs: 2500 },
    // The brief below is delivered by hand: no sweep of it.
    managerSweepMs: 3_600_000,
  });
  const base = node.url;
  // The operator's account (scripts/reviewer-account.ts set): a user without Discord, and its password's hash.
  await db.query("insert into users (id, name) values ($1, 'camelBots reviewer')", [REVIEWER.user]);
  await db.query("insert into user_passwords (user_id, email, hash) values ($1, $2, $3)", [REVIEWER.user, REVIEWER.email, await hashPassword(REVIEWER.password)]);

  // Discovery, as a client with nothing but the URL finds it.
  const challenge = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(challenge.status, 401);
  const resourceUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers.get("www-authenticate") ?? "")![1];
  assert.equal(resourceUrl, `${publicUrl}/.well-known/oauth-protected-resource/mcp`);
  const resource = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.deepEqual([resource.resource, resource.authorization_servers], [`${publicUrl}/mcp`, [publicUrl]]);
  const server = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(server.issuer, publicUrl);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.equal(server.authorization_response_iss_parameter_supported, true);
  // The directory's domain challenge: its public token, as plain text.
  const appsChallenge = await fetch(`${base}/.well-known/openai-apps-challenge`);
  assert.deepEqual([appsChallenge.status, await appsChallenge.text()], [200, OPENAI_APPS_CHALLENGE]);

  // Registration, as ChatGPT registers: a confidential client posting its secret.
  const registered = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    client_name: "Test client", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_post",
  }) });
  assert.equal(registered.status, 201);
  const client = await registered.json();
  assert.ok(client.client_secret);
  assert.equal((await fetch(`${base}/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: ["javascript:alert(1)"] }) })).status, 400);

  const authorize = (verifier: string, state: string) => new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, scope: "bots", state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${publicUrl}/mcp`,
  });
  const form = (body: Record<string, string>) => new URLSearchParams(body);
  const exchange = async (body: Record<string, string>) => {
    const response = await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ client_id: client.client_id, client_secret: client.client_secret, resource: `${publicUrl}/mcp`, ...body }) });
    return { status: response.status, body: await response.json() };
  };

  /** Sign in on the consent page with `cookie` (or the reviewer's password), allow, and exchange the code. */
  const connect = async (cookie?: string) => {
    const verifier = randomBytes(32).toString("base64url"), state = randomBytes(8).toString("hex");
    const query = authorize(verifier, state);
    if (!cookie) {
      const page = await fetch(`${base}/oauth/authorize?${query}`);
      const html = await page.text();
      assert.equal(page.status, 200);
      assert.match(html, /Sign in with Discord/);
      assert.match(html, /action="\/auth\/password"[\s\S]*name="email"[\s\S]*name="password"/);
      // The privacy policy and terms, under it.
      assert.match(html, /href="https:\/\/camelai\.com\/bot\/privacy"[^>]*>Privacy<\/a> · <a href="https:\/\/camelai\.com\/bot\/terms"[^>]*>Terms</);
      assert.equal(page.headers.get("referrer-policy"), "same-origin");
      assert.equal(page.headers.get("x-frame-options"), "DENY");
      const next = `/oauth/authorize?${query}`;
      // Another site's form is refused; a wrong password says so and keeps the email.
      assert.equal((await fetch(`${base}/auth/password`, { method: "POST", redirect: "manual", headers: { origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, body: form({ next, email: REVIEWER.email, password: REVIEWER.password }) })).status, 403);
      const wrong = await fetch(`${base}/auth/password`, { method: "POST", redirect: "manual", headers: { origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: form({ next, email: REVIEWER.email, password: "not-the-password-at-all" }) });
      assert.equal(wrong.status, 401);
      assert.match(await wrong.text(), /don&#39;t match an account[\s\S]*review@example\.com/);
      const login = await fetch(`${base}/auth/password`, { method: "POST", redirect: "manual", headers: { origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: form({ next, email: REVIEWER.email.toUpperCase(), password: REVIEWER.password }) });
      assert.equal(login.status, 303);
      assert.equal(login.headers.get("location"), next);
      cookie = login.headers.get("set-cookie")!.split(";")[0];
    }
    const consent = await fetch(`${base}/oauth/authorize?${query}`, { headers: { cookie } });
    assert.match(await consent.text(), /Connect an application\?[\s\S]*Allow/);
    const allowed = await fetch(`${base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: form({ ...Object.fromEntries(query), decision: "allow" }) });
    const back = new URL(allowed.headers.get("location")!);
    assert.deepEqual([`${back.origin}${back.pathname}`, back.searchParams.get("state"), back.searchParams.get("iss")], [REDIRECT, state, publicUrl]);
    // The code is single-use and bound to its verifier.
    assert.equal((await exchange({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: randomBytes(32).toString("base64url") })).status, 400);
    const verifier2 = randomBytes(32).toString("base64url");
    const again = await fetch(`${base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: form({ ...Object.fromEntries(authorize(verifier2, state)), decision: "allow" }) });
    const tokens = await exchange({ grant_type: "authorization_code", code: new URL(again.headers.get("location")!).searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: verifier2 });
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    return { tokens: tokens.body, cookie };
  };

  const reviewer = await connect();
  let tokens = reviewer.tokens;
  // A password session has no Discord: what reads Discord servers says so.
  const guilds = await fetch(`${base}/api/guilds`, { headers: { cookie: reviewer.cookie } });
  assert.deepEqual([guilds.status, (await guilds.json()).error.code], [403, "discord_required"]);
  // Nor does any other route that needs the person's Discord token (their servers, a server's channels, putting a bot
  // in a channel); what needs none works.
  const web = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { cookie: reviewer.cookie, ...(method !== "GET" ? { "x-requested-with": "test", origin: publicUrl, "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : null };
  };
  const GUILD = "100000000000000001", CHANNEL = "200000000000000001";
  const channels = await web("GET", `/api/guilds/${GUILD}/channels`);
  assert.deepEqual([channels.status, channels.body.error.code], [403, "discord_required"]);
  assert.deepEqual((await web("GET", "/api/me")).body.id, REVIEWER.user);

  let nextId = 1;
  const rpc = async (method: string, params: Record<string, unknown> = {}, token = tokens.access_token) => {
    const response = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) });
    return { status: response.status, body: response.status === 200 ? await response.json() : null };
  };
  const call = async (name: string, args: Record<string, unknown> = {}, token?: string) => {
    const { body } = await rpc("tools/call", { name, arguments: args }, token);
    return body.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any };
  };

  const init = (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })).body.result;
  assert.equal(init.protocolVersion, "2025-06-18");
  assert.match(init.instructions, /camel-builder/);
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status, 202);
  const listed = (await rpc("tools/list")).body.result.tools as any[];
  assert.deepEqual(listed.map(tool => tool.name).sort(), ["add_to_channel", "create_bot", "get_bot", "get_builder_reply", "get_install_link", "list_bots", "message_builder", "publish_bot", "record_card_event"]);
  for (const tool of listed) for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"]) assert.equal(typeof tool.annotations[hint], "boolean", `${tool.name} ${hint}`);
  // The directory's scan reads the tools and the instructions: no AI platform's name or model id in them.
  const scanned = JSON.stringify([init.instructions, init.serverInfo, listed.map(({ _meta, ...tool }) => tool)]);
  assert.equal(AI_PLATFORMS.exec(scanned)?.[0], undefined);
  assert.equal(MODEL_ID.exec(scanned)?.[0], undefined);
  const hints = Object.fromEntries(listed.map(tool => [tool.name, [tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.openWorldHint]]));
  assert.deepEqual(hints.publish_bot, [false, true, true]);
  assert.deepEqual(hints.list_bots, [true, false, false]);
  assert.deepEqual(hints.create_bot, [false, false, true]);
  assert.deepEqual(hints.add_to_channel, [false, false, true]);
  // The card's own tools: the model doesn't see record_card_event; the card may call get_install_link.
  assert.equal(listed.find(tool => tool.name === "record_card_event")._meta["openai/visibility"], "private");
  assert.equal(listed.find(tool => tool.name === "get_install_link")._meta["openai/widgetAccessible"], true);
  assert.equal(listed.find(tool => tool.name === "add_to_channel")._meta["openai/outputTemplate"], listed.find(tool => tool.name === "get_bot")._meta["openai/outputTemplate"]);
  const widgetUri = listed.find(tool => tool.name === "get_bot")._meta["openai/outputTemplate"];
  assert.equal(listed.find(tool => tool.name === "get_bot")._meta.ui.resourceUri, widgetUri);
  const widget = (await rpc("resources/read", { uri: widgetUri })).body.result.contents[0];
  assert.equal(widget.mimeType, "text/html;profile=mcp-app");
  assert.match(widget.text, /Add to Discord/);
  assert.deepEqual(widget._meta["openai/widgetCSP"], { connect_domains: [], resource_domains: [] });

  assert.deepEqual((await call("list_bots")).structuredContent, { bots: [], starters: STARTERS });

  // create_bot: the bot, then camel-builder's turn, as the reviewer, which camelRun (the fake) answers.
  const agentKey = userAgentKey(publicUrl, REVIEWER.user);
  const playTurn = async (text: RegExp, finish: (agent: string, request: string) => void) => {
    for (let at = Date.now(); Date.now() - at < 5000; await new Promise(resolve => setTimeout(resolve, 20))) {
      const prompt = camelRun.agent(agentKey)?.prompts.find(entry => text.test(entry.text));
      if (prompt) return finish(camelRun.agent(agentKey)!.id, prompt.requestId);
    }
    throw new Error(`no prompt ${text}`);
  };
  const creating = call("create_bot", { description: "Roll dice for our tabletop game: /roll 2d6", name: "Dice Roller", emoji: "🎲" });
  await playTurn(/dice-roller is a new bot/, (agent, request) => camelRun.end(agent, request, { reply: "Built @dice-roller: try /dice-roller roll 2d6." }));
  const created = await creating;
  assert.ok(!created.isError, created.content[0].text);
  const bot = created.structuredContent.bot;
  assert.deepEqual([bot.name, bot.emoji, bot.status, created.structuredContent.builder.status, created.structuredContent.builder.reply], ["dice-roller", "🎲", "draft", "done", "Built @dice-roller: try /dice-roller roll 2d6."]);
  const firstPrompt = camelRun.agent(agentKey)!.prompts[0];
  assert.match(firstPrompt.text, /dice-roller is a new bot/);

  // A turn longer than the tool waits: working, then get_builder_reply.
  const working = await call("message_builder", { bot: "dice-roller", message: "Add a /flip command too" });
  assert.equal(working.structuredContent.builder.status, "working");
  const requestId = working.structuredContent.builder.requestId;
  assert.match(camelRun.agent(agentKey)!.prompts.at(-1)!.text, /^@dice-roller Add a \/flip command too$/);
  camelRun.end(camelRun.agent(agentKey)!.id, requestId, { reply: "Added /dice-roller flip." });
  assert.deepEqual((await call("get_builder_reply", { requestId })).structuredContent.builder, { requestId, status: "done", reply: "Added /dice-roller flip." });

  // A turn that sent a shared bot's manager agent a brief (src/api/bot-managers.ts): followed on to camel-builder's run
  // with its answer, and the reply is both of theirs; until then, working.
  const briefing = await call("message_builder", { bot: "dice-roller", message: "Add /coin" });
  const briefTurn = briefing.structuredContent.builder.requestId;
  const builderId = camelRun.agent(agentKey)!.id;
  const diceId = (await db.query("select bot from discord_bots where name = 'dice-roller'")).rows[0].bot;
  const manager = (await (await fetch(`${camelRun.url}/v2/agents/bot-manager-dice-roller`, { method: "PUT", headers: { authorization: `Bearer ${camelRun.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ instructions: "Manager" }) })).json()).id as string;
  camelRun.agent(manager)!.requests.set("mb_mcp1", { id: "mb_mcp1", state: "running" });
  await db.query(`insert into manager_briefs (id, bot, agent, person, builder_agent, builder_request, request, notice, task, prompt, state)
    values ('mb_mcp1', $1, $2, $3, $4, $5, 'mb_mcp1', 'mb_mcp1_answer', 'Add /coin', 'Add /coin', 'sent')`, [diceId, manager, REVIEWER.user, builderId, briefTurn]);
  camelRun.end(builderId, briefTurn, { reply: "Its manager is on it." });
  assert.deepEqual((await call("get_builder_reply", { requestId: briefTurn })).structuredContent.builder, { requestId: briefTurn, status: "working", reply: "Its manager is on it.", next: "The bot's manager agent is still on it: call get_builder_reply with this requestId." });
  camelRun.end(manager, "mb_mcp1", { reply: "", output: { summary: "Added /coin", checks: "passed", saved: true, questions: [], objective: "Dice" } });
  camelRun.agent(builderId)!.requests.set("mb_mcp1_answer", { id: "mb_mcp1_answer", state: "running" });
  await db.query("update manager_briefs set state = 'delivered' where id = 'mb_mcp1'");
  camelRun.end(builderId, "mb_mcp1_answer", { reply: "Added /dice-roller coin: try it in its test channel." });
  assert.deepEqual((await call("get_builder_reply", { requestId: briefTurn })).structuredContent.builder, { requestId: briefTurn, status: "done", reply: "Its manager is on it.\n\nAdded /dice-roller coin: try it in its test channel." });

  // The files a turn presented come with links the client can open (#349); one camelRun has no file for, without.
  const drawing = await call("message_builder", { bot: "dice-roller", message: "Draw it a picture" });
  const drawn = drawing.structuredContent.builder.requestId;
  const builderAgent = camelRun.agent(agentKey)!.id;
  camelRun.workspace(builderAgent).put("/pictures/dice.png", Buffer.from("png!"));
  camelRun.end(builderAgent, drawn, { reply: "Here it is.", presented: [
    { type: "file", path: "/workspace/pictures/dice.png", contentType: "image/png", size: 4, caption: "The dice" },
    { type: "file", path: "/workspace/pictures/gone.png", contentType: "image/png", size: 9 },
  ] });
  const shown = (await call("get_builder_reply", { requestId: drawn })).structuredContent.builder;
  assert.deepEqual([shown.status, shown.reply, shown.files.length], ["done", "Here it is.", 2]);
  const [picture, gone] = shown.files;
  assert.deepEqual([picture.name, picture.contentType, picture.size, picture.caption, typeof picture.note], ["dice.png", "image/png", 4, "The dice", "string"]);
  assert.deepEqual([gone.name, gone.url, typeof gone.note], ["gone.png", undefined, "string"]);

  // A turn the model provider refused: said plainly, not in the provider's words.
  const refusing = await call("message_builder", { message: "Something it won't do" });
  const refused = refusing.structuredContent.builder.requestId;
  camelRun.end(camelRun.agent(agentKey)!.id, refused, { reply: "", error: "This request triggered restrictions on violative cyber content and was blocked." }, { status: "failed" });
  assert.deepEqual((await call("get_builder_reply", { requestId: refused })).structuredContent.builder, { requestId: refused, status: "failed", error: "camel-builder can't help with that request: the AI's safety filter blocked it. If that's a mistake, describe what the bot should do in other words." });

  // camel-builder asks a question: the next message answers it, and the run that resumes the turn is followed.
  const asking = call("message_builder", { message: "Make the dice prettier" });
  await playTurn(/^Make the dice prettier$/, (agent, request) => {
    camelRun.suspend(agent, request, [{ kind: "question", message: "Which style?", detail: { questions: [{ question: "Which style?", options: [{ label: "Emoji" }, { label: "Embed" }], multiSelect: false, allowOther: true }] } }]);
  });
  const asked = (await asking).structuredContent.builder;
  assert.equal(asked.status, "needs_you");
  assert.deepEqual(asked.asks[0].questions, [{ question: "Which style?", options: ["Emoji", "Embed"], ownWords: true }]);
  const answering = call("message_builder", { message: "embed" });
  for (let at = Date.now(); camelRun.agent(agentKey)!.requests.get(asked.requestId)?.status === "input_required" && Date.now() - at < 5000;) await new Promise(resolve => setTimeout(resolve, 20));
  camelRun.end(camelRun.agent(agentKey)!.id, asked.requestId, { reply: "Dice now come in an embed." });
  const answered = (await answering).structuredContent.builder;
  assert.deepEqual([answered.requestId, answered.status, answered.reply], [asked.requestId, "done", "Dice now come in an embed."]);
  assert.deepEqual(camelRun.agent(agentKey)!.inputs[0].answer?.content, { answers: { "Which style?": "Embed" } });

  // Titled form choices relay server names, and replies map those names back to the form's values.
  const serverSchema = pickServerForm([{ guild: "100000000000000001", name: "Cozy Corner" }, { guild: "100000000000000002", name: "Dice Goblins" }]);
  const serverChoices: Array<[Record<string, unknown>, string]> = [
    [{ message: "  cOzY cOrNeR  " }, "100000000000000001"],
    // Passing args.bot must NOT prepend @bot before matching choiceForm (ChatGPT MCP pick_test_server bug).
    [{ bot: "dice-roller", message: "Cozy Corner" }, "100000000000000001"],
    // Leading @bot mention inside message, option value, and 1-based numeric index all match cleanly.
    [{ bot: "dice-roller", message: "@dice-roller Dice Goblins" }, "100000000000000002"],
    [{ bot: "dice-roller", message: "100000000000000002" }, "100000000000000002"],
    [{ bot: "dice-roller", message: "2" }, "100000000000000002"],
    [{ message: "Another server" }, "another"],
    [{ message: "Lots of servers" }, "many"],
  ];
  for (const [idx, [args, value]] of serverChoices.entries()) {
    const picking = call("message_builder", { message: `pick the server #${idx} ${value}` });
    await playTurn(new RegExp(`^pick the server #${idx} ${value}$`), (agent, request) => camelRun.suspend(agent, request, [{ kind: "form", message: pickServerMessage(), detail: { requestedSchema: serverSchema } }]));
    const pick = (await picking).structuredContent.builder;
    assert.equal(pick.status, "needs_you");
    assert.deepEqual(pick.asks, [{ kind: "question", message: pickServerMessage(), questions: [{ question: "Which server is this bot for?", options: ["Cozy Corner", "Dice Goblins", "Another server", "Lots of servers"], ownWords: false }], next: "Ask the person, then send their answer with message_builder." }]);
    const input = camelRun.agent(agentKey)!.inputs.at(-1)!;
    const choosing = call("message_builder", args);
    for (let at = Date.now(); camelRun.agent(agentKey)!.requests.get(pick.requestId)?.status === "input_required" && Date.now() - at < 5000;) await new Promise(resolve => setTimeout(resolve, 20));
    if (value === "another") {
      camelRun.suspend(builderAgent, pick.requestId, [{ kind: "url", message: "Pick the server your test channel should copy", detail: { url: `${publicUrl}/?copyServer=${bot.id}` } }]);
      const link = (await choosing).structuredContent.builder;
      assert.equal(link.status, "needs_you");
      assert.deepEqual(link.asks, [{ kind: "link", message: "Pick the server your test channel should copy", url: `${publicUrl}/?copyServer=${bot.id}`, next: "Give the person this link; it opens in their browser." }]);
    } else {
      camelRun.end(builderAgent, pick.requestId, { reply: "Picked." });
      assert.equal((await choosing).structuredContent.builder.status, "done");
    }
    assert.deepEqual(input.answer?.content, { server: value });
    assert.equal((input.answer?.by as { actor?: string }).actor, REVIEWER.user);
  }

  // A reply that isn't a choice stays a message to camel-builder.
  const askingAgain = call("message_builder", { message: "ask which server again" });
  await playTurn(/^ask which server again$/, (agent, request) => camelRun.suspend(agent, request, [{ kind: "form", message: pickServerMessage(), detail: { requestedSchema: serverSchema } }]));
  assert.equal((await askingAgain).structuredContent.builder.status, "needs_you");
  const unmatched = camelRun.agent(agentKey)!.inputs.at(-1)!;
  const explaining = call("message_builder", { message: "I'm still deciding" });
  await playTurn(/^I'm still deciding$/, (agent, request) => camelRun.end(agent, request, { reply: "Take your time." }));
  assert.equal((await explaining).structuredContent.builder.reply, "Take your time.");
  assert.equal(unmatched.state, "superseded");
  assert.equal(unmatched.answer?.action === "accept", false);

  // An approval it asks for points at publish_bot.
  const approving = call("message_builder", { bot: "dice-roller", message: "ship it" });
  await playTurn(/ship it$/, (agent, request) => camelRun.suspend(agent, request, [{ kind: "approval", message: "Publish?", detail: { tool: "bot__publish_bot", arguments: { bot: bot.id } } }]));
  assert.match((await approving).structuredContent.builder.asks[0].message, /publish @dice-roller[\s\S]*publish_bot/);
  // A made-with one says which way, the charge its card shows, and where it's confirmed.
  const madeWith = call("message_builder", { bot: "dice-roller", message: "take the tag off" });
  await playTurn(/take the tag off$/, (agent, request) => camelRun.suspend(agent, request, [{ kind: "approval", message: "Allow?", detail: { tool: "bot__set_made_with", arguments: { bot: bot.id, shown: false, credits: 100 } } }]));
  const cardDirections = `Confirm on the card in the camelBots web chat (${publicUrl}) or in your camelBot DMs.`;
  assert.equal((await madeWith).structuredContent.builder.asks[0].message, `camel-builder asks to take “Made with camelAI” off @dice-roller, for 100 credits now and 100 every 30 days. ${cardDirections}`);

  // The same requester owns one bot and edits another. Only their own cards are relayed.
  const edited = "b0000000000000ca2";
  await db.query("insert into users (id, name) values ('cards-owner', 'Owner')");
  await db.query("insert into app_bots (bot, owner) values ($1, 'cards-owner')", [edited]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'editor-test')", [edited]);
  await db.query("insert into bot_shares (bot) values ($1)", [edited]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [edited, REVIEWER.user]);
  const actions = ["invite_editor", "remove_bot_secret", "turn_off_public_link"];
  const batch = call("message_builder", { message: "show the page actions" });
  await playTurn(/^show the page actions$/, (agent, request) => camelRun.suspend(agent, request,
    [bot.id, edited].flatMap(id => actions.flatMap(name => [name, `bot__${name}`].map(tool => ({
      kind: "approval" as const, message: "Allow?", detail: { tool, arguments: { bot: id, ...(tool === "bot__turn_off_public_link" ? { leaveServers: true } : {}) } },
    }))))));
  const pending = (await batch).structuredContent.builder;
  assert.equal(pending.status, "needs_you");
  assert.equal(pending.asks.length, actions.length * 2);
  const messages = pending.asks.map((ask: { message: string }) => ask.message);
  assert.deepEqual(messages.sort(), [
    "invite someone to edit @dice-roller.", "invite someone to edit @dice-roller.",
    "remove a saved secret from @dice-roller.", "remove a saved secret from @dice-roller.",
    "turn off the public link for @dice-roller.", "turn off the public link for @dice-roller. The bot will leave every server that added it with the link.",
  ].map(action => `camel-builder asks to ${action} ${cardDirections}`).sort());
  const approvals = camelRun.agent(agentKey)!.inputs.filter(input => input.requestId === pending.requestId);
  assert.equal(approvals.length, actions.length * 4);
  for (const input of approvals) {
    if ((input.detail.arguments as { bot: string }).bot === bot.id) assert.equal(input.state, "pending");
    else {
      assert.equal(input.state, "declined");
      const reason = (input.answer?.content as { reason: string }).reason;
      if (String(input.detail.tool).endsWith("remove_bot_secret")) assert.equal(reason, "Editors can remove only secrets they set.");
      else assert.match(reason, /^Only the bot's owner can .*\. Ask its owner\.$/);
    }
  }
  await db.query("delete from app_bots where bot = $1", [edited]);
  await db.query("delete from discord_bots where bot = $1", [edited]);

  // One about a bot the person doesn't have is declined, saying why, not relayed: the turn goes on.
  const notTheirs = call("message_builder", { message: "delete the old one" });
  await playTurn(/^delete the old one$/, (agent, request) => camelRun.suspend(agent, request, [{ kind: "approval", message: "Delete?", detail: { tool: "bot__delete_bot", arguments: { bot: "b00000000000000ff" } } }]));
  const declinedInput = camelRun.agent(agentKey)!.inputs.at(-1)!;
  for (let at = Date.now(); declinedInput.state !== "declined" && Date.now() - at < 5000;) await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(String((declinedInput.answer!.content as { reason: string }).reason), /^the person has no bot "b00000000000000ff"/);
  for (let at = Date.now(); camelRun.agent(agentKey)!.requests.get(declinedInput.requestId)?.status === "input_required" && Date.now() - at < 5000;) await new Promise(resolve => setTimeout(resolve, 20));
  camelRun.end(camelRun.agent(agentKey)!.id, declinedInput.requestId, { reply: "Which bot do you mean?" });
  assert.deepEqual([(await notTheirs).structuredContent.builder.status, (await notTheirs).structuredContent.builder.reply], ["done", "Which bot do you mean?"]);

  // A key in a message is hidden from camel-builder, and the person is told; a turn out of time says how to go on.
  const key = `AIza${"x1".repeat(17)}y`;
  const keyed = call("message_builder", { message: `use my gemini key ${key}` });
  await playTurn(/^use my gemini key \[hidden: Google API key\]$/, (agent, request) => camelRun.end(agent, request, { stopped: "turn_limit", code: "turn_limit", error: "This run stopped at its time limit of 5 minutes. Send another message to continue" }, { stopped: "turn_limit", status: "failed" }));
  const outOfTime = (await keyed).structuredContent.builder;
  assert.equal(outOfTime.status, "done");
  assert.equal(outOfTime.error, undefined);
  assert.equal(outOfTime.reply, TURN_LIMIT_REPLY);
  assert.match(outOfTime.note, /time limit for one answer\. To go on, send it "continue"/);
  assert.match(outOfTime.secretsHidden, /^Tell the person: I hid a Google API key in your message[\s\S]*this ChatGPT conversation/);
  assert.ok(!camelRun.saw(key));

  // The card, the install link and publishing.
  const card = (await call("get_bot", { bot: "@Dice-Roller" })).structuredContent;
  assert.equal(card.bot.id, bot.id);
  const link = new URL(card.install.url);
  assert.deepEqual([link.origin, link.searchParams.get("client_id")], ["https://discord.com", APP]);
  assert.match((await call("get_install_link", { bot: bot.id })).structuredContent.install.url, /^https:\/\/discord\.com\/oauth2\/authorize\?/);
  const published = await call("publish_bot", { bot: "dice-roller" });
  assert.ok(!published.isError, published.content[0].text);
  assert.deepEqual([published.structuredContent.published, published.structuredContent.bot.status, published.structuredContent.bot.publishedVersion], [1, "live", 1]);
  // In no channel yet: the model is told it answers nobody until the person adds it, with the link.
  assert.match(published.structuredContent.next, /is in no channel yet, so it answers nobody: a bot only answers in the channels it's added to\. .*install\.url/);
  assert.equal(published.structuredContent.bot.chatsInDms, false);
  // A live bot's failures: how many, the commonest kind and its latest line, with what people wrote left out (#7).
  assert.equal((await call("get_bot", { bot: "dice-roller" })).structuredContent.failingLately, undefined);
  await db.query(`insert into bot_events (bot, version, kind, name, ok, error, wall_ms, node, user_id, user_name, at) values
    ($1, 1, 'command', 'roll', false, 'SyntaxError: Unexpected token ''m'', "meet me at 5"... is not valid JSON\n    at bot.ts:3', 1, 'n', '900000000000000001', 'someone', now() - interval '1 hour'),
    ($1, 1, 'command', 'roll', false, 'SyntaxError: Unexpected token ''m'', "meet me at 6"... is not valid JSON', 1, 'n', '900000000000000001', 'someone', now() - interval '2 hours'),
    ($1, 1, 'schedule', 'daily', false, 'TypeError: x is undefined', 1, 'n', null, null, now() - interval '3 hours'),
    ($1, 1, 'command', 'roll', false, 'old', 1, 'n', null, null, now() - interval '2 days')`, [bot.id]);
  const failing = (await call("get_bot", { bot: "dice-roller" })).structuredContent.failingLately;
  assert.deepEqual([failing.count, failing.kind, failing.hours], [3, "command roll", 24]);
  assert.equal(failing.latestLine, `SyntaxError: Unexpected token "…", "…"... is not valid JSON`);
  assert.match(failing.next, /^@dice-roller failed 3 times in the last 24 hours\. .*message_builder/);
  assert.ok(!/meet me|someone|900000000000000001/.test(JSON.stringify(failing)));
  // One that chats in DMs (carried over, as migrations/111 did): the person can talk to it there, but nobody in a server.
  await db.query("update discord_bots set dm_chat_carried = true where bot = $1", [bot.id]);
  const chatting = await call("publish_bot", { bot: "dice-roller" });
  assert.ok(!chatting.isError, chatting.content[0].text);
  assert.equal(chatting.structuredContent.bot.chatsInDms, true);
  assert.match(chatting.structuredContent.next, /^dice-roller chats in DMs, so the person can talk to it in their Discord DMs with camelBot\. It is in no channel yet, so nobody in a server can use it\. Tell the person both, and how to add it: .*install\.url/);
  assert.equal((await call("get_bot", { bot: "dice-roller" })).structuredContent.bot.chatsInDms, true);
  await db.query("update discord_bots set dm_chat_carried = false where bot = $1", [bot.id]);
  assert.match((await call("get_bot", { bot: "nope" })).content[0].text, /no bot called nope/);
  assert.equal((await call("create_bot", {})).isError, true);
  // A bot token never reaches camel-builder, from a message or a new bot's description.
  const token = `${Buffer.from("1558342476270538905").toString("base64").replace(/=+$/, "")}.GAbcde.${"k".repeat(38)}`;
  const prompted = camelRun.agent(agentKey)!.prompts.length;
  for (const [name, args] of [["message_builder", { message: `my token is ${token}` }], ["create_bot", { description: `A bot with token ${token}` }]] as const) {
    const refused = await call(name, args);
    assert.equal(refused.isError, true, name);
    assert.match(refused.content[0]!.text, /looks like a Discord bot token/);
  }
  assert.equal(camelRun.agent(agentKey)!.prompts.length, prompted);
  // A name it makes up from what the bot does is never refused: not giveaway-bot (a popular bot's), the next words.
  const giving = call("create_bot", { description: "Giveaway bot for our server" });
  await playTurn(/^@giveaway-server is a new bot\./, (agent, request) => camelRun.end(agent, request, { reply: "Built it." }));
  const given = await giving;
  assert.ok(!given.isError, given.content[0].text);
  assert.equal(given.structuredContent.bot.name, "giveaway-server");
  // One it's asked for is: in plain words, asking for another.
  const famous = await call("create_bot", { description: "Levels", name: "MEE6" });
  assert.equal(famous.isError, true);
  assert.match(famous.content[0].text, /mee6 is already a well-known Discord bot\. Discord's rules don't allow using another bot's name\. Pick a different one\./);

  // Someone signed in with Discord connects too, and sees only their own bots; the reviewer's request isn't theirs.
  // The sign-in page's Discord link names the client ("Test client": mcp) as the source, so the account it makes has it.
  const signInHtml = await (await fetch(`${base}/oauth/authorize?${authorize(randomBytes(32).toString("base64url"), "s")}`)).text();
  const signInLink = /href="(\/auth\/discord\?[^"]+)"/.exec(signInHtml)![1]!.replaceAll("&amp;", "&");
  assert.match(signInLink, /^\/auth\/discord\?ref=mcp&next=%2Foauth%2Fauthorize%3F/);
  const started = await startSignIn(base, signInLink);
  const signedIn = await callback(base, started, "ana");
  assert.match(signedIn.headers.get("location")!, /^\/oauth\/authorize\?response_type=code&/);
  assert.equal((await db.query("select signup_ref from users where id = $1", [ANA.id])).rows[0].signup_ref, "mcp");
  const ana = await connect(sessionOf(signedIn)!);
  assert.deepEqual((await call("list_bots", {}, ana.tokens.access_token)).structuredContent, { bots: [], starters: STARTERS });
  assert.match((await call("get_bot", { bot: bot.id }, ana.tokens.access_token)).content[0].text, /no bot called/);
  assert.equal((await call("get_builder_reply", { requestId }, ana.tokens.access_token)).isError, true);
  // By id or by name, no tool reaches the reviewer's bot for ana, and nothing reaches camel-builder or Discord for it.
  const prompts = camelRun.agent(agentKey)!.prompts.length;
  const live = (await call("get_bot", { bot: bot.id })).structuredContent.bot.publishedVersion;
  for (const [name, args] of [["get_install_link", { bot: bot.id }], ["publish_bot", { bot: bot.id }], ["publish_bot", { bot: "dice-roller" }], ["message_builder", { bot: bot.id, message: "delete everything" }]] as const) {
    const result = await call(name, args, ana.tokens.access_token);
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /no bot called/, name);
  }
  assert.equal(camelRun.agent(agentKey)!.prompts.length, prompts);
  assert.equal((await call("get_bot", { bot: bot.id })).structuredContent.bot.publishedVersion, live, "the reviewer's bot is as it was");
  // The bot binding route needs a Discord token too, for the reviewer's own bot.
  const bind = await web("POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: CHANNEL });
  assert.deepEqual([bind.status, bind.body.error.code], [403, "discord_required"]);

  // Refresh rotates; a reused refresh token past its grace ends the grant. Revocation ends it at once.
  const refreshed = await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);
  assert.deepEqual((await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).body, refreshed.body, "a retry within the grace gets the same tokens");
  tokens = refreshed.body;
  assert.equal((await rpc("ping")).status, 200);
  const revoked = await fetch(`${base}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ client_id: client.client_id, client_secret: client.client_secret, token: tokens.refresh_token }) });
  assert.equal(revoked.status, 200);
  assert.equal((await rpc("ping")).status, 401);
  assert.equal((await rpc("ping", {}, ana.tokens.access_token)).status, 200, "another grant stands");

  // Wrong passwords are limited per address and email, so ten from one address don't lock the account out of another.
  const signIn = (ip: string, email: string, password: string) => fetch(`${base}/auth/password`, {
    method: "POST", redirect: "manual", headers: { origin: publicUrl, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip }, body: form({ email, password }),
  });
  for (let i = 0; i < 10; i++) assert.equal((await signIn("198.51.100.1", REVIEWER.email, `wrong-${i}`)).status, 401);
  const limited = await signIn("198.51.100.1", REVIEWER.email, REVIEWER.password);
  assert.equal(limited.status, 429);
  assert.match(await limited.text(), /Too many sign-in attempts/);
  assert.equal((await signIn("198.51.100.2", REVIEWER.email, REVIEWER.password)).status, 303, "another address still signs in");
  // An unknown email and a wrong password get the same answer.
  const [unknown, wrongOne] = await Promise.all([signIn("198.51.100.3", "nobody@example.com", "whatever-it-is"), signIn("198.51.100.4", REVIEWER.email, "whatever-it-is")]);
  assert.deepEqual([unknown.status, wrongOne.status], [401, 401]);
  assert.equal((await unknown.text()).replace(/nobody@example\.com/, "X"), (await wrongOne.text()).replace(/review@example\.com/, "X"));
  // Per address, whatever the emails: 30 failures in 15 minutes. Per email, whatever the address: 100 in an hour.
  await db.query("insert into password_failures (scope, key) select 'ip', '198.51.100.5' from generate_series(1, 30)");
  assert.equal((await signIn("198.51.100.5", REVIEWER.email, REVIEWER.password)).status, 429);
  await db.query("insert into password_failures (scope, key) select 'email', $1 from generate_series(1, 100)", [REVIEWER.email]);
  assert.equal((await signIn("198.51.100.6", REVIEWER.email, REVIEWER.password)).status, 429);
  await db.query("delete from password_failures");
  // At most 4 scrypt checks run at once and 16 wait: a burst past that is told to come back, not queued without end.
  const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => signIn(`203.0.113.${i}`, `burst-${i}@example.com`, "not-a-password")));
  const statuses = burst.map(response => response.status);
  assert.ok(statuses.includes(429), `some refused as busy (${statuses.join(",")})`);
  assert.ok(statuses.every(status => status === 401 || status === 429));
  assert.ok(statuses.filter(status => status === 401).length >= 20);
});

test("MCP guards: body size cap, batch limit & sequential execution, create_bot admission/cleanup/cap, and publish_bot managerBusy", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});

  let admitBudget = 1;
  let admitActive = 0;
  let maxConcurrentAdmits = 0;
  let promptFailure: Error | null = null;
  let managerIsBusy = false;
  let releasedCount = 0;
  let botList: Array<any> = [];
  const createdBots: string[] = [];
  const removedBots: string[] = [];

  const db = {
    async query(sql: string) {
      if (sql.includes("select id, name from users")) return { rows: [{ id: "u1", name: "Ada" }], rowCount: 1 };
      if (sql.includes("from mcp_first_builds")) return { rows: [], rowCount: 0 };
      if (sql.includes("ops_state")) return { rows: [{ claimed: false, updated_at: new Date() }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  const oauth = {
    authenticate: async () => ({ owner: "u1", client: "test-client" }),
    reached: () => publicUrl,
    counts: { count: () => {} },
  };
  const bots = {
    list: async () => botList,
    create: async (_owner: string, input: { name: string; description: string }) => {
      const id = `b_${createdBots.length + 1}`;
      createdBots.push(id);
      const bot = { id, name: input.name, description: input.description, bindings: [], publishedVersion: null, unpublishedChanges: true, app: null, dmChats: false, chatsInDms: false };
      botList.push(bot);
      return bot;
    },
    remove: async (_owner: string, id: string) => {
      removedBots.push(id);
      botList = botList.filter(b => b.id !== id);
    },
    release: async () => {
      releasedCount++;
      return { version: 1 };
    },
  };
  const builder = {
    limits: { dailyUsd: 5 },
    ensureAgent: async () => "agt_builder",
    admit: async (_owner: string, _agent: string, _source: string, count = true) => {
      admitActive++;
      if (admitActive > maxConcurrentAdmits) maxConcurrentAdmits = admitActive;
      await new Promise(resolve => setTimeout(resolve, 15));
      admitActive--;
      if (admitBudget <= 0) return { text: "Rate limit reached", credit: false };
      if (count) admitBudget--;
      return null;
    },
    pendingInputs: async () => [],
    lead: async () => ({ team: [], text: null }),
    assertCurrentRuntime: async () => {},
    v2ForAgent: async () => true,
    managerBusy: async () => managerIsBusy,
    managers: { sentBy: async () => [] },
  };
  const camelRun = {
    prompt: async () => {
      if (promptFailure) throw promptFailure;
      return { ok: true };
    },
    request: async () => ({ state: "completed", outcome: { ok: true, result: { reply: "Done." } } }),
    requestOrNull: async () => null,
  };

  const handler = createMcp({
    db: db as any,
    oauth: oauth as any,
    bots: bots as any,
    builder: builder as any,
    camelRun: camelRun as any,
    publicUrl,
    installLink: async () => `${publicUrl}/install`,
    turnWaitMs: 500,
  });

  const post = (body: string | ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
    handler(new Request(`${publicUrl}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer ok", "content-type": "application/json", ...headers },
      body,
      ...(typeof body === "string" ? {} : { duplex: "half" } as any),
    }));

  // 1) Oversized POST body (> 256 KiB) rejected with 413 (both declared and chunked).
  const huge = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(260 * 1024) } });
  const tooBig = await post(huge);
  assert.equal(tooBig.status, 413);
  const chunkedHuge = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoded = new TextEncoder().encode(huge);
      controller.enqueue(encoded.subarray(0, 140 * 1024));
      controller.enqueue(encoded.subarray(140 * 1024));
      controller.close();
    },
  });
  const tooBigChunked = await post(chunkedHuge);
  assert.equal(tooBigChunked.status, 413);

  // 2) JSON-RPC batch > 5 items rejected with 400 / -32600.
  const oversizeBatch = Array.from({ length: 6 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }));
  const badBatch = await post(JSON.stringify(oversizeBatch));
  assert.equal(badBatch.status, 400);
  assert.equal((await badBatch.json()).error.code, -32600);

  // 3) JSON-RPC batch executes sequentially so batched message_builder calls cannot race past builder.admit.
  admitBudget = 1;
  maxConcurrentAdmits = 0;
  const msgBatch = Array.from({ length: 3 }, (_, i) => ({
    jsonrpc: "2.0", id: i + 1, method: "tools/call",
    params: { name: "message_builder", arguments: { message: `hello ${i}` } },
  }));
  const batchRes = await post(JSON.stringify(msgBatch));
  assert.equal(batchRes.status, 200);
  const batchJson = await batchRes.json() as Array<{ result: { isError?: boolean; content: Array<{ text: string }> } }>;
  assert.equal(batchJson.length, 3);
  assert.equal(maxConcurrentAdmits, 1, "batch items must execute sequentially");
  assert.equal(batchJson[0]!.result.isError, undefined, "first batched message admitted");
  assert.equal(batchJson[1]!.result.isError, true, "second batched message refused by rate gate");
  assert.equal(batchJson[2]!.result.isError, true, "third batched message refused by rate gate");

  // 4) create_bot checks builder.admit BEFORE creating a draft bot (0 bots created when refused).
  admitBudget = 0;
  const refusedCreate = await post(JSON.stringify({
    jsonrpc: "2.0", id: 10, method: "tools/call",
    params: { name: "create_bot", arguments: { description: "A test dice bot" } },
  }));
  const refusedJson = await refusedCreate.json();
  assert.equal(refusedJson.result.isError, true);
  assert.match(refusedJson.result.content[0].text, /Rate limit reached/);
  assert.equal(createdBots.length, 0, "must not create a permanent draft bot when builder.admit refuses");

  // 5a) create_bot cleans up newly created draft bot on definitive pre-accept rejections (4xx / quota / builder_moved).
  for (const [label, err] of [
    ["429 busy", Object.assign(new Error("busy"), { status: 429 })],
    ["402 service_limit", Object.assign(new Error("service limit"), { status: 402 })],
    ["400 bad request", Object.assign(new Error("bad request"), { status: 400 })],
  ] as const) {
    admitBudget = 1;
    const beforeCreated: number = createdBots.length;
    const beforeRemoved: number = removedBots.length;
    promptFailure = err;
    const res = await post(JSON.stringify({
      jsonrpc: "2.0", id: 11, method: "tools/call",
      params: { name: "create_bot", arguments: { description: `A bot rejected by ${label}` } },
    }));
    const json = await res.json();
    assert.equal(json.result.isError, true, `${label}: expected tool error`);
    assert.equal(createdBots.length, beforeCreated + 1, `${label}: draft bot was created`);
    assert.equal(removedBots.length, beforeRemoved + 1, `${label}: draft bot must be removed on definitive pre-accept rejection`);
    assert.equal(removedBots.at(-1), createdBots.at(-1), `${label}: removed the newly created draft bot`);
  }

  // 5b) create_bot KEEPS newly created draft bot on ambiguous failures (5xx / 408 / network error) where CamelRun may have accepted.
  for (const [label, err] of [
    ["503 upstream", Object.assign(new Error("upstream 503"), { status: 503 })],
    ["408 timeout", Object.assign(new Error("request timeout"), { status: 408 })],
    ["network ECONNRESET", new Error("ECONNRESET")],
  ] as const) {
    admitBudget = 1;
    const beforeCreated: number = createdBots.length;
    const beforeRemoved: number = removedBots.length;
    promptFailure = err;
    const res = await post(JSON.stringify({
      jsonrpc: "2.0", id: 110, method: "tools/call",
      params: { name: "create_bot", arguments: { description: `A bot with ambiguous ${label}` } },
    }));
    const json = await res.json();
    assert.equal(json.result.isError, true, `${label}: expected tool error`);
    assert.equal(createdBots.length, beforeCreated + 1, `${label}: draft bot was created`);
    assert.equal(removedBots.length, beforeRemoved, `${label}: must NOT delete draft bot on ambiguous failure`);
  }
  promptFailure = null;

  // 6a) create_bot enforces per-owner cap of 100 owned bots (including bots shared as owner).
  admitBudget = 1;
  const createdBeforeCap = createdBots.length;
  botList = Array.from({ length: 100 }, (_, i) => ({
    id: `existing_${i}`,
    name: `bot-${i}`,
    bindings: [],
    ...(i === 0 ? { sharing: { role: "owner", owner: "u1", ownerName: "Ada", transfer: null } } : {}),
  }));
  const cappedCreate = await post(JSON.stringify({
    jsonrpc: "2.0", id: 12, method: "tools/call",
    params: { name: "create_bot", arguments: { description: "One bot too many" } },
  }));
  const cappedJson = await cappedCreate.json();
  assert.equal(cappedJson.result.isError, true);
  assert.match(cappedJson.result.content[0].text, /100 bots/);
  assert.equal(createdBots.length, createdBeforeCap, "must not call bots.create once owned cap is reached");

  // 6b) Shared collaborations (sharing.role === "collaborator") do NOT count toward the owner's 100-bot cap.
  admitBudget = 1;
  botList = [
    ...Array.from({ length: 99 }, (_, i) => ({ id: `owned_${i}`, name: `owned-${i}`, bindings: [] })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `collab_${i}`,
      name: `collab-${i}`,
      bindings: [],
      sharing: { role: "collaborator", owner: "u_other", ownerName: "Other", transfer: null },
    })),
  ];
  const underOwnedCapCreate = await post(JSON.stringify({
    jsonrpc: "2.0", id: 120, method: "tools/call",
    params: { name: "create_bot", arguments: { description: "My 100th owned bot despite collaborations" } },
  }));
  const underOwnedCapJson = await underOwnedCapCreate.json();
  assert.equal(underOwnedCapJson.result.isError, undefined, "99 owned + 5 collaborations must be allowed to create the 100th owned bot");
  assert.equal(createdBots.length, createdBeforeCap + 1, "bots.create must succeed when owned count < 100");

  // 7) publish_bot refuses while manager agent is busy without calling bots.release.
  botList = [{ id: "b_busy", name: "busy-bot", bindings: [] }];
  managerIsBusy = true;
  const busyPublish = await post(JSON.stringify({
    jsonrpc: "2.0", id: 13, method: "tools/call",
    params: { name: "publish_bot", arguments: { bot: "b_busy" } },
  }));
  const busyPublishJson = await busyPublish.json();
  assert.equal(busyPublishJson.result.isError, true);
  assert.match(busyPublishJson.result.content[0].text, /manager agent is working/i);
  assert.equal(releasedCount, 0, "must not release while manager agent is busy");

  managerIsBusy = false;
  for (const editor of [false, true]) {
    const detail = tierLimitCounts("bot", "free", 1)!;
    if (editor) detail.editor = true;
    const message = tierLimitWords(detail)!;
    t.mock.method(bots, "release", async () => { throw new TierLimitError(detail, message); });
    const res = await post(JSON.stringify({ jsonrpc: "2.0", id: 14, method: "tools/call",
      params: { name: "publish_bot", arguments: { bot: "b_busy" } } }));
    const { result } = await res.json();
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, editor ? message : message + " See plans at https://bots.example/credits.");
  }
});
