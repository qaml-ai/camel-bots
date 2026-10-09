import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * The app's path end to end against a running camelBots, as ChatGPT takes it: discovery from the 401, dynamic client
 * registration with ChatGPT's redirect URI, sign-in on the consent page with an email and password (the reviewers' way
 * in), consent, the code exchange with PKCE, then the tools the review cases use: list_bots, create_bot (a real
 * camel-builder turn, on the account's builder budget), get_builder_reply until it is done, get_bot, publish_bot and
 * get_install_link, and a refresh. The bot it made is deleted (through the web API, signed in with the same password)
 * and the grant revoked, even when a step fails.
 *
 *   CAMELBOTS_EMAIL=reviewer@example.com CAMELBOTS_PASSWORD_FILE=~/.config/camel-bots/password-reviewer \
 *     node --experimental-strip-types plugins/chatgpt/e2e.ts [https://bots.camelai.com]
 *
 * With --demo it instead makes sure the account has the demo bot the review cases name (greeter), built and
 * published, and keeps it. The password is read from CAMELBOTS_PASSWORD_FILE (as infra/reviewer.sh writes it) or
 * CAMELBOTS_PASSWORD, and never printed; nor is any token.
 */
const args = process.argv.slice(2);
const demo = args.includes("--demo");
const base = (args.find(arg => !arg.startsWith("--")) ?? "https://bots.camelai.com").replace(/\/$/, "");
const email = process.env.CAMELBOTS_EMAIL;
const password = process.env.CAMELBOTS_PASSWORD_FILE ? readFileSync(process.env.CAMELBOTS_PASSWORD_FILE, "utf8").replace(/\r?\n$/, "") : process.env.CAMELBOTS_PASSWORD;
if (!email || !password) { console.error("Set CAMELBOTS_EMAIL, and CAMELBOTS_PASSWORD_FILE or CAMELBOTS_PASSWORD, to the sign-in of the account to test with"); process.exit(2); }
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
/** How long a camel-builder turn may take before the walk gives up on it. */
const TURN_MS = 8 * 60_000;

const step = (name: string) => console.log(`- ${name}`);
function check(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(`Failed: ${what}`); }
const form = (body: Record<string, string>) => new URLSearchParams(body);

// Discovery, as a client with nothing but the URL finds it.
const challenge = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
const resourceUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers.get("www-authenticate") ?? "")?.[1];
check(challenge.status === 401 && resourceUrl, "an unauthenticated /mcp answers 401 naming its resource metadata");
const resource = await (await fetch(resourceUrl)).json();
check(resource.resource === `${base}/mcp`, `the resource is the URL reached (${resource.resource})`);
const issuer = resource.authorization_servers[0];
const server = await (await fetch(`${issuer}/.well-known/oauth-authorization-server`)).json();
check(server.issuer === issuer, "the authorization server's issuer is the one the resource names");
check(server.code_challenge_methods_supported?.includes("S256"), "PKCE S256 is advertised");
check(server.authorization_response_iss_parameter_supported === true, "iss is returned");
const pages = new URL(server.authorization_endpoint).origin;
step(`discovery: resource ${resource.resource}, issuer ${issuer}, scopes ${resource.scopes_supported}`);

const registered = await fetch(server.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
  client_name: "camelBots app e2e", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_post",
}) });
check(registered.status === 201, `registration answers 201 (got ${registered.status})`);
const client = await registered.json();
step("dynamic client registration with ChatGPT's redirect URI");

const verifier = randomBytes(32).toString("base64url");
const state = randomBytes(8).toString("hex");
const query = new URLSearchParams({
  response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, scope: resource.scopes_supported.join(" "), state,
  code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: resource.resource,
});
const authorize = `${server.authorization_endpoint}?${query}`;
const signIn = await fetch(authorize);
const signInPage = await signIn.text();
check(signIn.status === 200 && /action="\/auth\/password"[\s\S]*name="email"[\s\S]*name="password"/.test(signInPage), "the sign-in page offers email and password sign-in");
check(signIn.headers.get("referrer-policy") !== "no-referrer", "the sign-in page doesn't send Referrer-Policy: no-referrer");
const login = await fetch(`${pages}/auth/password`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: pages }, body: form({ next: `/oauth/authorize?${query}`, email, password }) });
check(login.status === 303, `email and password sign-in answers 303 (got ${login.status})`);
const cookie = login.headers.get("set-cookie")!.split(";")[0];
const consent = await fetch(authorize, { headers: { cookie } });
check(/Allow/.test(await consent.text()), "the consent page asks to allow the client");
const allowed = await fetch(server.authorization_endpoint, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: pages, cookie }, body: form({ ...Object.fromEntries(query), decision: "allow" }) });
const back = new URL(allowed.headers.get("location") ?? "about:blank");
check(`${back.origin}${back.pathname}` === REDIRECT && back.searchParams.get("state") === state && back.searchParams.get("iss") === issuer, "consent redirects to ChatGPT with the state and iss");
step("sign-in with an email and password, and consent");

const exchange = async (body: Record<string, string>) => {
  const response = await fetch(server.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ client_id: client.client_id, client_secret: client.client_secret, resource: resource.resource, ...body }) });
  const json = await response.json();
  check(response.ok, `token endpoint: ${json.error ?? response.status}`);
  return json;
};
let tokens = await exchange({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: verifier });
step(`code exchange: access token for ${tokens.expires_in} s, scope ${tokens.scope}`);

let id = 1;
const rpc = async (method: string, params: Record<string, unknown> = {}) => {
  const response = await fetch(resource.resource, { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }) });
  check(response.ok, `${method}: ${response.status}`);
  const body = await response.json();
  check(!body.error, `${method}: ${body.error?.message}`);
  return body.result;
};
const call = async (name: string, argsOf: Record<string, unknown> = {}) => {
  const result = await rpc("tools/call", { name, arguments: argsOf });
  check(!result.isError, `${name}: ${result.content?.[0]?.text?.slice(0, 300)}`);
  return result.structuredContent;
};
/** A builder turn, followed until it is done (or asks something, which the walk reports and stops at). */
const finish = async (turn: any) => {
  for (const started = Date.now(); turn.status === "working"; ) {
    check(Date.now() - started < TURN_MS, "camel-builder finished within 8 minutes");
    turn = (await call("get_builder_reply", { requestId: turn.requestId })).builder;
  }
  check(turn.status === "done", `camel-builder's turn ended ${turn.status}: ${JSON.stringify(turn.asks ?? turn.error ?? "").slice(0, 300)}`);
  return turn;
};
const webApi = (method: string, path: string) => fetch(`${pages}${path}`, { method, headers: { cookie, "x-requested-with": "e2e", origin: pages } });

let made: { id: string; name: string } | undefined;
try {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "camelbots-app-e2e", version: "1" } });
  const listed = (await rpc("tools/list")).tools as any[];
  for (const tool of listed) for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"]) check(typeof tool.annotations?.[hint] === "boolean", `${tool.name} states ${hint}`);
  const widget = (await rpc("resources/read", { uri: listed.find(tool => tool.name === "get_bot")._meta["openai/outputTemplate"] })).contents[0];
  check(widget.mimeType === "text/html;profile=mcp-app" && /Add to Discord/.test(widget.text), "the bot card widget is served");
  step(`initialize (${init.serverInfo.name} ${init.protocolVersion}); ${listed.length} tools with explicit hints; the widget`);

  const bots = (await call("list_bots")).bots as any[];
  step(`list_bots: ${bots.map(bot => `${bot.name} (${bot.status})`).join(", ") || "none"}`);

  if (demo) {
    let greeter = bots.find(bot => bot.name === "greeter");
    if (!greeter) {
      const created = await call("create_bot", { name: "greeter", emoji: "👋", description: "Welcome new members: when someone says hi or hello in the channel, greet them by name and point them to the rules. A /greeter rules command shows three short server rules." });
      greeter = created.bot;
      const turn = await finish(created.builder);
      step(`create_bot greeter: ${JSON.stringify(turn.reply.slice(0, 160))}`);
    }
    if (greeter.status === "draft" || greeter.unpublishedChanges) step(`publish_bot greeter: v${(await call("publish_bot", { bot: "greeter" })).published}`);
    step("the demo bot greeter is ready (kept)");
  } else {
    const name = `e2e-${randomBytes(3).toString("hex")}`;
    const created = await call("create_bot", { name, emoji: "🎲", description: "Roll dice: a roll command that takes dice like 2d6 and answers with each die and the total." });
    made = created.bot;
    const turn = await finish(created.builder);
    step(`create_bot ${name}, then camel-builder: ${JSON.stringify(turn.reply.slice(0, 160))}`);
    const card = await call("get_bot", { bot: name });
    check(card.bot.id === made!.id && card.install.url?.startsWith("https://discord.com/"), "get_bot shows the card with its install link");
    step(`get_bot: ${card.bot.status}, ${card.testChannel.length} test channel line(s)`);
    const published = await call("publish_bot", { bot: name });
    check(published.bot.status === "live", "publish_bot makes it live");
    step(`publish_bot: v${published.published}`);
    const link = await call("get_install_link", { bot: name });
    check(new URL(link.install.url).searchParams.get("scope")?.includes("bot"), "get_install_link is Discord's install screen");
    step(`get_install_link: ${new URL(link.install.url).origin}, valid ${link.install.expiresInMinutes} min`);
  }

  tokens = await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  await rpc("ping");
  step("refresh token rotated");
} finally {
  if (made) {
    const deleted = await webApi("DELETE", `/api/bots/${made.id}`);
    console.log(`- deleted ${made.name}: ${deleted.status}`);
  }
  const revoked = await fetch(server.revocation_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ client_id: client.client_id, client_secret: client.client_secret, token: tokens.refresh_token }) });
  const after = await fetch(resource.resource, { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
  console.log(`- revoked the grant (${revoked.status}); its access token now gets ${after.status}`);
  if (after.status !== 401) process.exitCode = 1;
  await webApi("POST", "/auth/logout");
}
console.log("ok");
