// The team's operations MCP endpoint (/ops/mcp, src/ops/mcp.ts) on a real node: Postgres, Discord faked at its REST
// boundary, camelRun at its HTTP API. Only OPS_MCP_USERS may connect (everyone else gets a 403, at consent and at the
// endpoint); its tokens are for /ops/mcp only and /mcp's for /mcp only; every tool is read-only and answers rows, and
// none of them answers message text, tokens, secrets or sessions.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { OPS_TOOL_NAMES } from "../src/ops/mcp.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const publicUrl = "https://bots.example";
const MIGUEL = { id: "300000000000000021", username: "miguel", global_name: "Miguel", avatar: null };
const EVE = { id: "300000000000000022", username: "eve", global_name: "Eve", avatar: null };
const PEOPLE: Record<string, typeof MIGUEL> = { miguel: MIGUEL, eve: EVE };
// Things no tool may answer.
const SECRETS = {
  botToken: "MTIzNDU2Nzg5MDEyMzQ1Njc4.GhIjKl.abcdefghijklmnopqrstuvwxyz0123456789AB",
  sealed: "SEALED-TOKEN-CIPHERTEXT",
  clientSecret: "CLIENT-SECRET-VALUE",
  instructions: "SECRET INSTRUCTIONS",
  findingExample: "FINDING-EXAMPLE-ERROR-TEXT",
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const who = (new URLSearchParams(String(req.body)).get("code") ?? "").split(":")[0];
    return { body: { access_token: `token-${who}`, refresh_token: `refresh-${who}`, expires_in: 3600 } };
  }
  const who = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  if (req.path === "/users/@me" && who && PEOPLE[who]) return { body: PEOPLE[who] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "ops-mcp-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  ops: { watch: false, mcpUsers: [MIGUEL.id] },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});
const base = node.url;

const signIn = async (who: string) => {
  const state = new URL((await fetch(`${base}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
  return (await fetch(`${base}/auth/discord/callback?code=${who}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
};
const miguel = await signIn("miguel");
const eve = await signIn("eve");

// Eve came from a link; her bot runs under her own app and answered two people, once failing with a token in its error.
await db.query("update users set signup_ref = 'reddit' where id = $1", [EVE.id]);
await db.query("insert into users (id, name, signup_ref) values ('pw_0123456789abcdef', 'camelBots reviewer', 'review')");
await db.query("insert into discord_bots (bot, name, manifest) values ('b00000000000000e1', 'mochi', $1), ('b00000000000000a1', 'teambot', null)",
  [JSON.stringify({ commands: [{ name: "roll", description: "Roll" }], agents: { helper: { instructions: SECRETS.instructions } } })]);
await db.query("insert into app_bots (bot, owner) values ('b00000000000000e1', $1), ('b00000000000000a1', $2)", [EVE.id, MIGUEL.id]);
await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, client_secret)
  values ('600000000000000001', $1, '600000000000000002', 'Mochi App', 'ab', $2, 'ready', $3)`, [EVE.id, SECRETS.sealed, SECRETS.clientSecret]);
await db.query("update discord_bots set app = '600000000000000001' where bot = 'b00000000000000e1'");
await db.query("insert into bot_versions (bot, version, script, manifest) values ('b00000000000000e1', 1, '', '{}')");
await db.query("insert into bot_releases (bot, version) values ('b00000000000000e1', 1)");
await db.query("insert into discord_bindings (guild, bot, channels) values ('100000000000000001', 'b00000000000000e1', '{200000000000000001}')");
await db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node, user_id, user_name, at) values
  ('b00000000000000e1', 1, 'command', true, null, 5, 'n', '400000000000000001', 'reader-one', now() - interval '2 hours'),
  ('b00000000000000e1', 1, 'message', false, $1, 5, 'n', '400000000000000002', 'reader-two', now() - interval '1 hour'),
  ('b00000000000000e1', 1, 'message', true, null, 5, 'n', '400000000000000002', 'reader-two', now() - interval '10 days'),
  ('b00000000000000a1', 1, 'command', true, null, 5, 'n', '400000000000000003', 'reader-three', now() - interval '1 hour')`, [`TypeError: x (with ${SECRETS.botToken})`]);
await db.query(`insert into ops_findings (key, "check", severity, summary, detail) values ('bot_failures:mochi', 'bot_failures', 'warn', 'Bot mochi: 1 of 2 events failed', $1)`,
  [JSON.stringify({ example: SECRETS.findingExample })]);
await db.query(`insert into builder_dm_turns (id, owner, agent, channel, request, state) values ('t1', $1, 'agent', 'dm', 'r1', 'ended')`, [EVE.id]);

// One client, as claude.ai registers (a public client with PKCE).
const client = await (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
  client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none",
}) })).json();
const form = (body: Record<string, string>) => new URLSearchParams(body);
const token = async (body: Record<string, string>) => {
  const response = await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ client_id: client.client_id, ...body }) });
  return { status: response.status, body: await response.json() };
};
/** The authorization request for `resource` (a path, or null to name only `scope`). */
const authorize = (verifier: string, resource: string | null, scope: string) => new URLSearchParams({
  response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, scope, state: "s",
  code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  ...(resource !== null ? { resource: `${publicUrl}${resource}` } : {}),
});
/** Consent as `cookie` and exchange the code: the tokens, or the consent's refusal. */
const connect = async (cookie: string, resource: string | null, scope = "ops") => {
  const verifier = randomBytes(32).toString("base64url");
  const query = authorize(verifier, resource, scope);
  const page = await fetch(`${base}/oauth/authorize?${query}`, { headers: { cookie } });
  const html = await page.text();
  if (page.status !== 200) return { status: page.status, html };
  const allowed = await fetch(`${base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: form({ ...Object.fromEntries(query), decision: "allow" }) });
  if (allowed.status !== 302) return { status: allowed.status, html: await allowed.text() };
  const code = new URL(allowed.headers.get("location")!).searchParams.get("code")!;
  const tokens = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier, ...(resource !== null ? { resource: `${publicUrl}${resource}` } : {}) });
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  return { status: 200, html, tokens: tokens.body };
};
let id = 0;
const rpc = async (path: string, accessToken: string | null, method: string, params: object = {}) => {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  return { status: response.status, headers: response.headers, text: await response.text() };
};
const call = async (accessToken: string, name: string, args: object = {}) => {
  const answer = JSON.parse((await rpc("/ops/mcp", accessToken, "tools/call", { name, arguments: args })).text);
  return answer.result;
};

test("discovery: /ops/mcp names its own protected resource and scope", async () => {
  const challenge = await rpc("/ops/mcp", null, "initialize");
  assert.equal(challenge.status, 401);
  const header = challenge.headers.get("www-authenticate")!;
  assert.match(header, /resource_metadata="https:\/\/bots\.example\/\.well-known\/oauth-protected-resource\/ops\/mcp"/);
  assert.match(header, /scope="ops"/);
  const resource = await (await fetch(`${base}/.well-known/oauth-protected-resource/ops/mcp`)).json();
  assert.deepEqual([resource.resource, resource.authorization_servers, resource.scopes_supported], [`${publicUrl}/ops/mcp`, [publicUrl], ["ops"]]);
  const server = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(server.scopes_supported, ["bots", "ops"]);
  // /mcp's stays as it was.
  assert.equal((await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()).resource, `${publicUrl}/mcp`);
});

test("only OPS_MCP_USERS connect: anyone else gets a 403, at consent and at the endpoint", async () => {
  const refused = await connect(eve, "/ops/mcp");
  assert.equal(refused.status, 403);
  assert.match(refused.html, /for the camelBots team only/);
  // Posting the consent form directly is refused too, and no code is issued.
  const query = authorize(randomBytes(32).toString("base64url"), "/ops/mcp", "ops");
  const posted = await fetch(`${base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie: eve, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: form({ ...Object.fromEntries(query), decision: "allow" }) });
  assert.equal(posted.status, 403);
  assert.equal((await db.query("select count(*)::int as n from mcp_tokens where kind = 'code'")).rows[0].n, 0);
  // She may still connect to /mcp, as anyone may.
  assert.equal((await connect(eve, "/mcp", "bots")).status, 200);
  // An ops grant held by someone no longer on the list (taken off OPS_MCP_USERS) answers 403.
  const access = `cbo_${randomBytes(32).toString("base64url")}`;
  await db.query("insert into mcp_grants (id, owner, client_id, client_name, resource) values ('grt_eve_ops', $1, 'c', 'Claude', 'ops')", [EVE.id]);
  await db.query("insert into mcp_tokens (sha256, kind, grant_id, expires_at) values ($1, 'access', 'grt_eve_ops', now() + interval '1 hour')", [createHash("sha256").update(access).digest("hex")]);
  const forbidden = await rpc("/ops/mcp", access, "tools/list");
  assert.equal(forbidden.status, 403);
  assert.match(JSON.parse(forbidden.text).error_description, /team only/);

  const allowed = await connect(miguel, "/ops/mcp");
  assert.equal(allowed.status, 200);
  assert.match(allowed.html, /production operations data/);
  assert.equal(allowed.tokens.scope, "ops");
});

test("tokens are for one resource: an ops token is refused at /mcp, and a /mcp token at /ops/mcp", async () => {
  const ops = (await connect(miguel, "/ops/mcp")).tokens;
  const bots = (await connect(miguel, "/mcp", "bots")).tokens;
  assert.equal(bots.scope, "bots");
  assert.equal((await rpc("/ops/mcp", ops.access_token, "tools/list")).status, 200);
  assert.equal((await rpc("/mcp", ops.access_token, "tools/list")).status, 401);
  assert.equal((await rpc("/mcp", bots.access_token, "tools/list")).status, 200);
  const refused = await rpc("/ops/mcp", bots.access_token, "tools/list");
  assert.equal(refused.status, 401);
  assert.match(refused.headers.get("www-authenticate")!, /error="invalid_token"/);
  // Refreshing keeps the grant's resource, and naming the other one is refused.
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: ops.refresh_token, resource: `${publicUrl}/mcp` })).body.error, "invalid_target");
  const refreshed = await token({ grant_type: "refresh_token", refresh_token: ops.refresh_token, resource: `${publicUrl}/ops/mcp` });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.scope, "ops");
  assert.equal((await rpc("/ops/mcp", refreshed.body.access_token, "tools/list")).status, 200);
  assert.equal((await rpc("/mcp", refreshed.body.access_token, "tools/list")).status, 401);
  // A client naming no resource gets /ops/mcp by asking for scope ops, else /mcp.
  const byScope = (await connect(miguel, null, "ops")).tokens;
  assert.equal((await rpc("/ops/mcp", byScope.access_token, "tools/list")).status, 200);
  const byDefault = (await connect(miguel, null, "")).tokens;
  assert.equal((await rpc("/ops/mcp", byDefault.access_token, "tools/list")).status, 401);
  assert.equal((await rpc("/mcp", byDefault.access_token, "tools/list")).status, 200);
  // A resource that isn't ours is refused before consent.
  const other = await fetch(`${base}/oauth/authorize?${authorize(randomBytes(32).toString("base64url"), null, "ops")}&resource=${encodeURIComponent("https://evil.example/ops/mcp")}`, { headers: { cookie: miguel }, redirect: "manual" });
  assert.match(other.headers.get("location") ?? "", /error=invalid_target/);
});

test("the tools: read-only, their schemas, and rows a dashboard charts", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const init = JSON.parse((await rpc("/ops/mcp", access_token, "initialize", { protocolVersion: "2025-06-18" })).text).result;
  assert.equal(init.serverInfo.name, "camelbots-ops");
  const { tools } = JSON.parse((await rpc("/ops/mcp", access_token, "tools/list")).text).result;
  assert.deepEqual(tools.map((tool: any) => tool.name), [...OPS_TOOL_NAMES]);
  for (const tool of tools) {
    assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.openWorldHint], [true, false, false], tool.name);
    assert.equal(tool.inputSchema.type, "object", tool.name);
  }
  const schema = (name: string) => tools.find((tool: any) => tool.name === name).inputSchema;
  assert.deepEqual(schema("events_hourly").properties.hours, { type: "integer", minimum: 1, maximum: 168, default: 72, description: schema("events_hourly").properties.hours.description });
  assert.equal(schema("signups_daily").properties.days.default, 90);
  assert.deepEqual(schema("users").properties, {});
  assert.equal(schema("users").required, undefined);

  const users = await call(access_token, "users");
  assert.ok(Array.isArray(users.structuredContent.rows));
  const row = (rows: any[], key: string, value: string) => rows.find(entry => entry[key] === value);
  const eveRow = row(users.structuredContent.rows, "id", EVE.id);
  assert.deepEqual({ ...eveRow, joined: !!eveRow.joined, last_signin: !!eveRow.last_signin, last_seen: !!eveRow.last_seen, last_bot_event: !!eveRow.last_bot_event }, {
    id: EVE.id, name: "Eve", joined: true, ref: "reddit", team: false, last_signin: true, last_seen: true, bots: 1, live_bots: 1, events_7d: 2, failed_7d: 1,
    people_reached_7d: 2, last_bot_event: true, own_apps: [{ name: "Mochi App", status: "ready" }], dm_turns: 1, builder_turns_14d: 0,
  });
  assert.equal(row(users.structuredContent.rows, "id", MIGUEL.id).team, true);
  assert.equal(row(users.structuredContent.rows, "id", "pw_0123456789abcdef").team, true);
  // The text is the same JSON, for clients that read only content.
  assert.deepEqual(JSON.parse(users.content[0].text), users.structuredContent);

  const bots = (await call(access_token, "bots")).structuredContent.rows;
  const mochi = row(bots, "name", "mochi");
  assert.deepEqual({ ...mochi, created: !!mochi.created, published: !!mochi.published, last_event: !!mochi.last_event }, {
    id: "b00000000000000e1", name: "mochi", owner: "Eve", owner_id: EVE.id, team: false, created: true, live_version: 1, published: true,
    runs_on: "own app: Mochi App", servers: 1, events_7d: 2, failed_7d: 1, people_reached_7d: 2, last_event: true, paused: false,
  });
  assert.deepEqual([row(bots, "name", "teambot").team, row(bots, "name", "teambot").runs_on, row(bots, "name", "teambot").live_version], [true, "shared camel app", null]);

  const today = new Date().toISOString().slice(0, 10);
  // Outside the team only: Eve (from reddit), not Miguel nor the reviewer.
  assert.deepEqual((await call(access_token, "signups_daily")).structuredContent.rows, [{ day: today, source: "reddit", count: 1 }]);

  const hourly = (await call(access_token, "events_hourly", { hours: 24 })).structuredContent.rows;
  assert.equal(hourly.reduce((sum: number, entry: any) => sum + entry.ok + entry.failed, 0), 3);
  assert.deepEqual(hourly.filter((entry: any) => entry.team).map((entry: any) => [entry.kind, entry.ok, entry.failed]), [["command", 1, 0]]);
  assert.ok(hourly.every((entry: any) => /^\d{4}-\d\d-\d\dT\d\d:00:00\.000Z$/.test(entry.hour)));
  assert.equal((await call(access_token, "events_hourly")).structuredContent.rows.length >= hourly.length, true);
  const tooMany = await call(access_token, "events_hourly", { hours: 500 });
  assert.equal(tooMany.isError, true);
  assert.match(tooMany.content[0].text, /hours/);

  const findings = (await call(access_token, "findings")).structuredContent.rows;
  assert.deepEqual(findings.map((entry: any) => [entry.check, entry.severity, entry.state, entry.summary]), [["bot_failures", "warn", "open", "Bot mochi: 1 of 2 events failed"]]);
  const health = (await call(access_token, "health")).structuredContent;
  assert.equal(health.rows[0].node, "ops-mcp-node");
  assert.equal(health.summary.open_findings, 1);
  assert.equal((await call(access_token, "nope")).isError, true);
});

test("no tool answers message text, tokens, secrets or sessions", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const { rows: sessions } = await db.query("select id, discord_tokens from sessions");
  const { rows: grants } = await db.query("select id from mcp_grants");
  for (const name of OPS_TOOL_NAMES) {
    const result = await call(access_token, name);
    assert.ok(!result.isError, `${name}: ${JSON.stringify(result)}`);
    const text = JSON.stringify(result);
    for (const [what, secret] of Object.entries(SECRETS)) assert.ok(!text.includes(secret), `${name} leaked ${what}`);
    for (const session of sessions) assert.ok(!text.includes(session.id) && !(session.discord_tokens && text.includes(session.discord_tokens)), `${name} leaked a session`);
    for (const grant of grants) assert.ok(!text.includes(grant.id), `${name} leaked a grant`);
    assert.ok(!/token-(miguel|eve)|refresh-(miguel|eve)|cbo_|cbr_/.test(text), `${name} leaked a token`);
    // Nor the bots' end users, by id or name: only how many.
    assert.ok(!text.includes("400000000000000001") && !text.includes("reader-one"), `${name} named an end user`);
  }
});

// The team's dashboard page (/ops in the web app) reads the same tools over the web session: GET /api/ops/:tool.
const page = (path: string, cookie: string | null) => fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });

test("GET /api/ops/:tool: signed out 401, anyone off OPS_MCP_USERS 403, the team 200; /api/me says which", async () => {
  for (const name of OPS_TOOL_NAMES) {
    const signedOut = await page(`/api/ops/${name}`, null);
    assert.equal(signedOut.status, 401, name);
    assert.equal((await signedOut.json()).error.code, "unauthenticated");
    const outsider = await page(`/api/ops/${name}`, eve);
    assert.equal(outsider.status, 403, name);
    const refused = await outsider.json();
    assert.equal(refused.error.code, "not_team");
    assert.deepEqual(Object.keys(refused), ["error"]);
    assert.equal((await page(`/api/ops/${name}`, miguel)).status, 200, name);
  }
  assert.equal((await page("/api/me", miguel).then(response => response.json())).ops, true);
  assert.equal((await page("/api/me", eve).then(response => response.json())).ops, false);
  // No CORS: nothing lets another site's page read it.
  assert.equal((await page("/api/ops/users", miguel)).headers.get("access-control-allow-origin"), null);
  // Only GET, and only the tools.
  assert.equal((await fetch(`${base}/api/ops/users`, { method: "POST", headers: { cookie: miguel, "x-requested-with": "fetch", origin: publicUrl } })).status, 405);
  assert.equal((await page("/api/ops/nope", miguel)).status, 404);
  assert.equal((await page("/api/ops/nope", eve)).status, 403);
});

test("GET /api/ops/:tool answers what the MCP tool answers, with the same inputs and limits", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const asked: Array<[string, Record<string, number>]> = [
    ["users", {}], ["bots", {}], ["signups_daily", {}], ["signups_daily", { days: 30 }], ["events_hourly", {}], ["events_hourly", { hours: 24 }],
    ["findings", {}], ["findings", { days: 30 }], ["health", {}],
  ];
  for (const [name, args] of asked) {
    const query = new URLSearchParams(Object.entries(args).map(([key, value]) => [key, String(value)]));
    const response = await page(`/api/ops/${name}${query.size ? `?${query}` : ""}`, miguel);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const answered = await response.json();
    assert.deepEqual(answered, (await call(access_token, name, args)).structuredContent, `${name} ${query}`);
  }
  for (const bad of ["/api/ops/events_hourly?hours=169", "/api/ops/events_hourly?hours=0", "/api/ops/signups_daily?days=366", "/api/ops/findings?days=31", "/api/ops/signups_daily?days=ten", "/api/ops/events_hourly?hours=1.5"]) {
    const response = await page(bad, miguel);
    assert.equal(response.status, 400, bad);
    assert.equal((await response.json()).error.code, "invalid_request");
  }
});

test("GET /api/ops/:tool answers no message text, tokens, secrets or sessions", async () => {
  const { rows: sessions } = await db.query("select id, discord_tokens from sessions");
  for (const name of OPS_TOOL_NAMES) {
    const text = await (await page(`/api/ops/${name}`, miguel)).text();
    for (const [what, secret] of Object.entries(SECRETS)) assert.ok(!text.includes(secret), `${name} leaked ${what}`);
    for (const session of sessions) assert.ok(!text.includes(session.id) && !(session.discord_tokens && text.includes(session.discord_tokens)), `${name} leaked a session`);
    assert.ok(!/token-(miguel|eve)|refresh-(miguel|eve)|cbo_|cbr_/.test(text), `${name} leaked a token`);
    assert.ok(!text.includes("400000000000000001") && !text.includes("reader-one"), `${name} named an end user`);
  }
});
