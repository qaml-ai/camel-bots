// A first bot started on the MCP consent page (src/api/oauth.ts, src/api/mcp.ts startFirstBuild): someone with no bots
// says what it should do, Allow starts camel-builder on it, and the first tool call from the app answers `building`.
// A token typed there never goes; it's offered once per account; a create_bot made before connecting doesn't make a
// second bot; list_bots' empty answer offers starters.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { userAgentKey } from "../src/api/builder.ts";
import { STARTERS } from "../src/api/mcp.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { callback, sessionOf, startSignIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const APP = "500000000000000001";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const publicUrl = "https://bots.example";
const PEOPLE: Record<string, { id: string; username: string; global_name: string; avatar: null }> = {
  bo: { id: "300000000000000011", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "300000000000000012", username: "cy", global_name: "Cy", avatar: null },
  di: { id: "300000000000000013", username: "di", global_name: "Di", avatar: null },
};

test("MCP consent page: the first bot starts at Allow, and the first tool call follows it", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 0 });
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = req => {
    if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, refresh_token: "r", expires_in: 3600 } };
    const who = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
    if (req.path === "/users/@me" && who && PEOPLE[who]) return { body: PEOPLE[who] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "mcp-first", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test", mcpTurnWaitMs: 1500 },
  });
  const base = node.url;
  const client = await (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post",
  }) })).json();
  const form = (body: Record<string, string>) => new URLSearchParams(body);
  const signIn = async (who: string) => sessionOf(await callback(base, await startSignIn(base), `${who}:x`))!;
  const authorize = (verifier: string) => new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, scope: "bots", state: "s",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${publicUrl}/mcp`,
  });
  const page = async (cookie: string, verifier = randomBytes(32).toString("base64url")) => (await fetch(`${base}/oauth/authorize?${authorize(verifier)}`, { headers: { cookie } })).text();
  /** Allow, with `fields` (the first-bot box's); the tokens, or the answer when it didn't redirect. */
  const allow = async (cookie: string, fields: Record<string, string> = {}) => {
    const verifier = randomBytes(32).toString("base64url");
    const allowed = await fetch(`${base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: form({ ...Object.fromEntries(authorize(verifier)), ...fields, decision: "allow" }) });
    if (allowed.status !== 302) return { status: allowed.status, html: await allowed.text() };
    const code = new URL(allowed.headers.get("location")!).searchParams.get("code")!;
    const tokens = await (await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({
      grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier, client_id: client.client_id, client_secret: client.client_secret,
    }) })).json();
    return { status: 302, token: tokens.access_token as string };
  };
  let nextId = 1;
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const response = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }) });
    return ((await response.json()).result) as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any };
  };
  const prompts = (who: string) => camelRun.agent(userAgentKey(publicUrl, PEOPLE[who]!.id))?.prompts ?? [];
  const agentOf = (who: string) => camelRun.agent(userAgentKey(publicUrl, PEOPLE[who]!.id))!.id;

  // Bo, new: the page asks what the first bot should do, with the starters as choices.
  const bo = await signIn("bo");
  const html = await page(bo);
  assert.match(html, /What should your first bot do\?/);
  for (const starter of STARTERS) assert.ok(html.includes(`<span>${starter.label}</span>`), starter.label);
  assert.match(html, /<textarea name="idea"/);
  // A token typed there: the page again, saying why, and nothing goes to camel-builder.
  const token = `${Buffer.from("1558342476270538905").toString("base64").replace(/=+$/, "")}.GAbcde.${"k".repeat(38)}`;
  const refused = await allow(bo, { idea: `use ${token}` });
  assert.equal(refused.status, 400);
  assert.match(refused.html!, /looks like a Discord bot token/);
  assert.ok(!refused.html!.includes(token));
  assert.equal(prompts("bo").length, 0);
  // A starter and their own words: one bot, and camel-builder on it before the app calls anything.
  const connected = await allow(bo, { starter: "1", idea: "Questions about space" });
  assert.equal(connected.status, 302);
  const [prompt] = prompts("bo");
  assert.match(prompt!.text, /^@\S+ is a new bot\. Build it: A trivia game: .*leaderboard for the server\. Questions about space$/);
  const { rows: [row] } = await db.query("select bot, request_id, claimed_at from mcp_first_builds where owner = $1", [PEOPLE.bo!.id]);
  assert.deepEqual([typeof row.bot, row.request_id, row.claimed_at], ["string", prompt!.requestId, null]);
  // Offered once: with a bot (and a first build) the page no longer asks.
  assert.doesNotMatch(await page(bo), /What should your first bot do/);
  // The first tool call answers what's building; the next ones don't.
  const listed = (await call(connected.token!, "list_bots")).structuredContent;
  assert.deepEqual([listed.bots.length, listed.building.requestId, listed.building.status, listed.building.bot.id], [1, prompt!.requestId, "working", row.bot]);
  assert.match(listed.building.next, /get_builder_reply/);
  assert.equal((await call(connected.token!, "list_bots")).structuredContent.building, undefined);
  camelRun.end(agentOf("bo"), prompt!.requestId, { reply: "Built it: try /trivia." });
  assert.deepEqual((await call(connected.token!, "get_builder_reply", { requestId: prompt!.requestId })).structuredContent.builder.reply, "Built it: try /trivia.");

  // Cy's app asked create_bot before they connected, and asks again after: the bot from the consent page, not a second.
  const cy = await signIn("cy");
  const cyConnected = await allow(cy, { idea: "Rolls dice for our game nights" });
  const [cyPrompt] = prompts("cy");
  const again = call(cyConnected.token!, "create_bot", { description: "A dice bot" });
  camelRun.end(agentOf("cy"), cyPrompt!.requestId, { reply: "Dice are ready." });
  const created = (await again).structuredContent;
  assert.deepEqual([created.builder.status, created.builder.reply], ["done", "Dice are ready."]);
  assert.match(created.note, /no other bot was made/);
  assert.equal(prompts("cy").length, 1);
  assert.equal((await call(cyConnected.token!, "list_bots")).structuredContent.bots.length, 1);

  // Di says nothing on the page: nothing is built, and list_bots' empty answer is a next step with the starters.
  const di = await signIn("di");
  const diConnected = await allow(di);
  assert.equal(prompts("di").length, 0);
  const empty = await call(diConnected.token!, "list_bots");
  assert.deepEqual(empty.structuredContent, { bots: [], starters: STARTERS });
  assert.match(empty.content[0]!.text, /^No bots yet\. Ask the person what their first bot should do, offering the starters/);
  assert.equal((await db.query("select count(*)::int as n from mcp_first_builds where owner = $1", [PEOPLE.di!.id])).rows[0].n, 0);
});
