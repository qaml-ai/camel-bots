// The team's operations MCP endpoint (/ops/mcp, src/ops/mcp.ts) on a real node: Postgres, Discord faked at its REST
// boundary, camelRun at its HTTP API. Only OPS_MCP_USERS may connect (everyone else gets a 403, at consent and at the
// endpoint); its tokens are for /ops/mcp only and /mcp's for /mcp only; read tools answer rows, with a separately allowlisted credit-code write;
// dashboard tools never answer messages; MCP-only transcripts are scoped and redacted. No tokens, secrets or sessions. The triage agent is on here, live (its GitHub faked,
// though its tools read no GitHub), so `triage` and `triage_problem` read its record.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { lastSeenDue } from "../src/api/auth.ts";
import { CHAT_PATH, userAgentKey } from "../src/api/builder.ts";
import { FetchHosts } from "../src/ops/fetch-hosts.ts";
import { OPS_TOOL_NAMES, opsTools, type OpsToolsOptions } from "../src/ops/mcp.ts";
import { TEST_SERVER_KINDS } from "../src/app/test-server-counts.ts";
import { DM_KINDS } from "../src/discord/dm-counts.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { fakeGitHub } from "./triage-fakes.ts";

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
  guildOwner: "800000000000000123",
  // A live version's agent instructions, tool descriptions and code, and a profile's error (bot_insights).
  versionInstructions: "SECRET-VERSION-INSTRUCTIONS",
  toolDescription: "SECRET-TOOL-DESCRIPTION",
  code: "SECRET-BOT-CODE",
  profileError: "SECRET-PROFILE-ERROR",
  // What error text and reports can carry: the tools answer that text with these removed.
  email: "eve.secret@example.com",
  apiKey: "sk-ant-api03-SECRETKEYabcdefghijklmnop",
  bearer: "BEARERVALUE0123456789abcdef",
  dbPassword: "DBPASSWORD123",
  githubToken: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SIGNATUREVALUE",
  reportDetails: "REPORT-DETAILS-TEXT",
  reportContext: "REPORT-CONTEXT-TEXT",
  replyText: "TEAM-REPLY-TEXT",
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const who = (new URLSearchParams(String(req.body)).get("code") ?? "").split(":")[0];
    return { body: { access_token: `token-${who}`, refresh_token: `refresh-${who}`, expires_in: 3600 } };
  }
  const who = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  if (req.path === "/users/@me" && who && PEOPLE[who]) return { body: PEOPLE[who] };
  // Read once, as each account is made (Auth.signupContext): each owns a server of their own.
  if (req.path === "/users/@me/guilds" && who && PEOPLE[who]) return { body: [{ id: "100000000000000009", name: "Their first", icon: null, owner: true, permissions: "0" }] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "ops-mcp-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  ops: { watch: false, mcpUsers: [MIGUEL.id], mcpCodeUsers: [MIGUEL.id] },
  triage: { github: fakeGitHub().config, writes: "on", spend: false },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});
const base = node.url;

const signIn = (who: string) => signInAt(base, who);
const miguel = await signIn("miguel");
const eve = await signIn("eve");
// What her servers said, read after the sign-in's redirect.
for (let tries = 0; (await db.query("select manages_a_server from users where id = $1", [EVE.id])).rows[0].manages_a_server === null; tries++) {
  if (tries > 250) throw new Error("Eve's sign-up context wasn't recorded");
  await new Promise(resolve => setTimeout(resolve, 20));
}

// Eve came from a link; her bot runs under her own app. This week it answered a command and a message, ran an agent's
// turn and failed once (a token in its error); it only heard a message and a schedule (acted false), and a message from
// before that was recorded (acted null) is in no figure. Since what else it did was recorded too (worked): it counted a
// message's XP and logged on a schedule without posting (quiet use), answered a command and a message that it saved as
// well (used, once each), heard a reaction it did nothing with, and failed on a message whose work was rolled back.
await db.query("update users set signup_ref = 'reddit' where id = $1", [EVE.id]);
await db.query("insert into users (id, name, signup_ref) values ('pw_0123456789abcdef', 'camelBots reviewer', 'review')");
await db.query("insert into discord_bots (bot, name, manifest) values ('b00000000000000e1', 'mochi', $1), ('b00000000000000a1', 'teambot', null)",
  [JSON.stringify({ commands: [{ name: "roll", description: "Roll" }], agents: { helper: { instructions: SECRETS.instructions } } })]);
await db.query("insert into app_bots (bot, owner) values ('b00000000000000e1', $1), ('b00000000000000a1', $2)", [EVE.id, MIGUEL.id]);
await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, client_secret)
  values ('600000000000000001', $1, '600000000000000002', 'Mochi App', 'ab', $2, 'ready', $3)`, [EVE.id, SECRETS.sealed, SECRETS.clientSecret]);
await db.query("update discord_bots set app = '600000000000000001' where bot = 'b00000000000000e1'");
await db.query("insert into bot_versions (bot, version, script, manifest) values ('b00000000000000e1', 1, $1, $2)", [`/* ${SECRETS.code} */`, JSON.stringify({
  commands: [{ name: "roll", description: "Roll" }], agents: { helper: { instructions: SECRETS.versionInstructions } },
  tools: [{ name: "lookup", description: SECRETS.toolDescription, input: { type: "object" } }],
})]);
await db.query("insert into bot_releases (bot, version) values ('b00000000000000e1', 1)");
// Its profile (src/ops/profiler.ts): what the team may see, and an error it may not.
await db.query(`insert into bot_insights (bot, version, input_hash, prompt_version, status, category, tags, summary, features, risk, model, cost_usd, error)
  values ('b00000000000000e1', 1, 'h', 1, 'done', 'games', '{}', 'Rolls dice for the server', '{slash_commands,ai_agents,tools}', 'none', 'openai/gpt-6-luna', 0.003, $1)`, [SECRETS.profileError]);
// What she and her bot cost (src/ops/spend.ts): money by day, person and bot, never what anyone wrote.
await db.query("insert into builder_spend_daily (owner, day, agent, usd, source) values ($1, (now() at time zone 'utc')::date - 1, 'agent-eve', 0.42, 'limit')", [EVE.id]);
await db.query("insert into builder_preview_spend (owner, day, usd) values ($1, (now() at time zone 'utc')::date - 1, 0.05)", [EVE.id]);
await db.query("insert into bot_ai_spend (bot, day, usd) values ('b00000000000000e1', (now() at time zone 'utc')::date - 1, 0.3), ('b00000000000000a1', (now() at time zone 'utc')::date - 1, 0.1)");
await db.query("insert into camelrun_usage_daily (day, model, kind, cost) values ((now() at time zone 'utc')::date - 1, 'anthropic/claude-sonnet-5', 'turn', 1)");
await db.query("insert into discord_bindings (guild, bot, channels) values ('100000000000000001', 'b00000000000000e1', '{200000000000000001}')");
// Her app's bot is in her own server; the camel app is in someone else's community, with no bot of ours bound there.
await db.query("insert into app_guilds (app, guild, name, installed, member_count, locale, owner_id) values ('600000000000000001', '100000000000000001', 'Eve''s place', true, 12, 'en-GB', $1)", [EVE.id]);
await db.query("insert into discord_guilds (guild, name, installed, member_count, features, owner_id) values ('100000000000000002', 'Big community', true, 5000, '{COMMUNITY}', $1)", [SECRETS.guildOwner]);
await db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node, user_id, user_name, at) values
  ('b00000000000000e1', 1, 'command', true, null, 5, 'n', '400000000000000001', 'reader-one', now() - interval '2 hours'),
  ('b00000000000000e1', 1, 'message', false, $1, 5, 'n', '400000000000000002', 'reader-two', now() - interval '1 hour'),
  ('b00000000000000e1', 1, 'message', true, null, 5, 'n', '400000000000000002', 'reader-two', now() - interval '10 days'),
  ('b00000000000000a1', 1, 'command', true, null, 5, 'n', '400000000000000003', 'reader-three', now() - interval '1 hour')`, [`TypeError: x (with ${SECRETS.botToken}) mailing ${SECRETS.email}`]);
// Each with the server it came from (a schedule has none), as events are recorded since migrations/063.
await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, user_name, acted, guild, at) values
  ('b00000000000000e1', 1, 'message', true, 5, 'n', '400000000000000004', 'reader-four', true, '100000000000000001', now() - interval '30 minutes'),
  ('b00000000000000e1', 1, 'agent', true, 5, 'n', '400000000000000001', 'reader-one', false, '100000000000000001', now() - interval '29 minutes'),
  ('b00000000000000e1', 1, 'message', true, 5, 'n', '400000000000000005', 'reader-five', false, '100000000000000001', now() - interval '30 minutes'),
  ('b00000000000000e1', 1, 'schedule', true, 5, 'n', null, null, false, null, now() - interval '30 minutes'),
  ('b00000000000000e1', 1, 'message', true, 5, 'n', '400000000000000006', 'reader-six', null, null, now() - interval '3 hours')`);
// The failure is the same bug again (the same error, so one group in the errors tool).
await db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node, user_id, user_name, acted, worked, at) values
  ('b00000000000000e1', 1, 'message', true, null, 5, 'n', '400000000000000007', 'reader-seven', false, true, now() - interval '20 minutes'),
  ('b00000000000000e1', 1, 'schedule', true, null, 5, 'n', null, null, false, true, now() - interval '20 minutes'),
  ('b00000000000000e1', 1, 'command', true, null, 5, 'n', '400000000000000001', 'reader-one', false, true, now() - interval '20 minutes'),
  ('b00000000000000e1', 1, 'message', true, null, 5, 'n', '400000000000000004', 'reader-four', true, true, now() - interval '20 minutes'),
  ('b00000000000000e1', 1, 'reaction', true, null, 5, 'n', '400000000000000008', 'reader-eight', false, false, now() - interval '20 minutes'),
  ('b00000000000000e1', 1, 'message', false, $1, 5, 'n', '400000000000000002', 'reader-two', false, true, now() - interval '20 minutes')`,
  [`TypeError: x (with ${SECRETS.botToken}) mailing ${SECRETS.email}`]);
await db.query(`insert into ops_findings (key, "check", severity, class, summary, detail) values ('bot_failures:mochi', 'bot_failures', 'warn', 'user_fault', 'Bot mochi: 1 of 2 events failed', $1)`,
  [JSON.stringify({ bot: "b00000000000000e1", failed: 1, events: 2, example: `TypeError for ${SECRETS.email} with ${SECRETS.botToken}`, nested: [{ why: `token=${SECRETS.githubToken}` }] })]);
// A report and a reply (only the summary may show, redacted), and error text carrying secrets, by every source the errors tool reads.
await db.query(`insert into issue_reports (id, owner, kind, summary, details, context) values ('rpt_0123456789abcd', $1, 'bug', $2, $3, $4)`,
  [EVE.id, `Deploy fails for ${SECRETS.email} with ${SECRETS.botToken}`, SECRETS.reportDetails, JSON.stringify({ note: SECRETS.reportContext })]);
await db.query(`insert into team_messages (id, owner, report, author, text) values ('tm_1', $1, 'rpt_0123456789abcd', 'Miguel', $2)`, [EVE.id, SECRETS.replyText]);
await db.query(`insert into ops_events (kind, subject, detail, node) values
  ('builder_tool_error', 'deploy', $1, 'n'), ('builder_turn_error', $2, $3, 'n'), ('app_gateway', '600000000000000001', $4, 'n'), ('http_5xx', null, $5, 'n')`, [
  JSON.stringify({ owner: EVE.id, error: `401 from api: key ${SECRETS.apiKey}, token=${SECRETS.githubToken}` }), EVE.id,
  JSON.stringify({ ts: "1", error: `Authorization: Bearer ${SECRETS.bearer} refused; jwt ${SECRETS.jwt}` }),
  JSON.stringify({ state: "failed", detail: `postgres://camel:${SECRETS.dbPassword}@db.internal/bots unreachable` }),
  JSON.stringify({ method: "GET", route: "/api/bots/:id", status: 502 }),
]);
await db.query(`insert into builder_dm_turns (id, owner, agent, channel, request, state) values ('t1', $1, 'agent', 'dm', 'r1', 'ended')`, [EVE.id]);
// The triage agent's record (src/ops/triage.ts): mochi's failures (finding bot_failures:mochi) are the problem
// bot_failures:handler, with issue #41; Eve asked for a dark mode, issue #42 (its text carrying what a body may not
// show); an external alarm is open with no issue yet; and #7 was closed long ago.
await db.query(`insert into triage_issues (key, dry, number, state, class, severity, title, body, labels, requesters, opened_at) values
  ('bot_failures:handler', false, 41, 'open', 'user_fault', 'warn', $1, $2, '["triage","user-code"]', '[]', now() - interval '1 day'),
  ('feature:dark-mode', false, 42, 'open', 'feature', null, 'Dark mode for the dashboard', $3, '["triage","feature-request"]', $4, now() - interval '2 days'),
  ('report:old-thing', false, 7, 'closed', 'feature', null, 'Something old', 'Long done.', '["triage"]', '[]', now() - interval '90 days')`,
  [`Bots fail in their handlers (token ${SECRETS.githubToken})`, `Mochi throws a TypeError.\n\nOwner: ${SECRETS.email}`, `People want a dark mode.\nSee ${SECRETS.apiKey}`, JSON.stringify([EVE.id])]);
await db.query("update triage_issues set closed_at = now() - interval '80 days' where number = 7");
await db.query(`insert into triage_occurrences (finding, problem, "check", class, severity, summary, first_seen, opened_at, last_seen, count, source, detail, event_at)
  values ('alarm:us-east-1:bots-5xx', 'alarm:bots-5xx', 'aws_alarm', 'platform_fault', 'warn', 'bots-5xx is in ALARM', now() - interval '1 hour', now() - interval '1 hour', now(), 1, 'alarm', $1, now() - interval '1 hour')`,
  [JSON.stringify({ reason: `Threshold crossed (Bearer ${SECRETS.bearer})` })]);
await db.query(`insert into bot_journey_accounts (user_id, account_ref, signup_at, analytics_consent, ads_consent, acquisition_known)
  values ($1, 'a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1', now(), 'granted', 'unknown', false)`, [EVE.id]);

// What happened in DMs with camelBot (src/discord/dm-counts.ts): counts by UTC day and kind only.
await db.query(`insert into dm_counts (day, kind, count) values
  ((now() at time zone 'utc')::date, 'to_builder', 3), ((now() at time zone 'utc')::date, 'to_bot_target', 1), ((now() at time zone 'utc')::date, 'skipped', 1),
  ((now() at time zone 'utc')::date - 2, 'bot_reply', 4), ((now() at time zone 'utc')::date - 40, 'heard', 2)`);

// Test-server counts include repeated people across days and kinds, plus the team's account.
await db.query(`insert into test_server_counts (day, kind, actor, owner, bot, n) values
  ((now() at time zone 'utc')::date - 2, 'run_copy_auto', 'person', $1, 'copy-bot', 2),
  ((now() at time zone 'utc')::date - 2, 'run_copy_auto', 'builder', $1, 'copy-bot', 3),
  ((now() at time zone 'utc')::date, 'run_copy_auto', 'person', $1, 'copy-bot', 1),
  ((now() at time zone 'utc')::date, 'run_copy_picked', 'person', $1, 'copy-bot', 4),
  ((now() at time zone 'utc')::date, 'run_made_up', 'person', $1, 'copy-bot', 2),
  ((now() at time zone 'utc')::date, 'picker_opened', '', 'picker-only', 'picker-bot', 6),
  ((now() at time zone 'utc')::date, 'run_copy_auto', 'person', $2, 'team-copy-bot', 9),
  ((now() at time zone 'utc')::date - 40, 'run_failed', 'person', $1, 'copy-bot', 7)`, [EVE.id, MIGUEL.id]);

// The front door (src/api/front-door.ts): views and sign-ins by UTC day and how the visit came, counts only.
await db.query(`insert into front_door_days (day, event, source, count) values
  ((now() at time zone 'utc')::date, 'view', 'direct', 10), ((now() at time zone 'utc')::date, 'view', 'ref', 4),
  ((now() at time zone 'utc')::date, 'view', 'referrer', 6), ((now() at time zone 'utc')::date, 'view', 'retry', 2),
  ((now() at time zone 'utc')::date, 'sign_in', 'direct', 3), ((now() at time zone 'utc')::date, 'sign_in', 'ref', 2),
  ((now() at time zone 'utc')::date, 'sign_in', 'referrer', 1), ((now() at time zone 'utc')::date, 'sign_in', 'retry', 2),
  ((now() at time zone 'utc')::date - 3, 'view', 'direct', 5), ((now() at time zone 'utc')::date - 3, 'sign_in', 'direct', 1),
  ((now() at time zone 'utc')::date - 40, 'view', 'direct', 9)`);

/** Arguments for the tools that need some, in the loops over every tool. */
const ARGS: Record<string, Record<string, string>> = { journey_account: { account: EVE.id }, triage_problem: { key: "bot_failures:handler" } };
const argsOf = (name: string) => ARGS[name] ?? {};
const queryOf = (name: string) => ARGS[name] ? `?${new URLSearchParams(ARGS[name])}` : "";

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
  const page = await fetch(`${base}/oauth/authorize?${query}`, { headers: { cookie }, redirect: "manual" });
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

test("the tools: read/write annotations, their schemas, and rows a dashboard charts", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const init = JSON.parse((await rpc("/ops/mcp", access_token, "initialize", { protocolVersion: "2025-06-18" })).text).result;
  assert.equal(init.serverInfo.name, "camelbots-ops");
  const { tools } = JSON.parse((await rpc("/ops/mcp", access_token, "tools/list")).text).result;
  assert.deepEqual(tools.map((tool: any) => tool.name), [...OPS_TOOL_NAMES, "bot_code", "bot_changes", "builder_transcript", "manager_transcript", "reward_code_new", "ban", "repair_migrations", "repair_alarms", "dm_pause", "dm_resume", "bot_capacity", "customer_purchases", "customer_credit_ledger", "report_reply"]);
  for (const tool of tools) {
    assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.openWorldHint], [!["reward_code_new", "ban", "repair_migrations", "repair_alarms", "dm_pause", "dm_resume", "bot_capacity", "report_reply"].includes(tool.name), ["ban", "repair_migrations", "dm_pause", "dm_resume"].includes(tool.name), false], tool.name);
    assert.equal(tool.annotations.idempotentHint, !["reward_code_new", "repair_migrations"].includes(tool.name), tool.name);
    assert.equal(tool.inputSchema.type, "object", tool.name);
  }
  // bot_changes (/ops/mcp only, src/api/bot-changes.ts): a bot's by its name, with who and the detail in words; a bot
  // it can't name, or neither a bot nor a person, is the error.
  await db.query("insert into bot_changes (bot, person, via, kind, detail) values ('b00000000000000e1', $1, 'web', 'renamed', $2)", [EVE.id, JSON.stringify({ name: { from: "moji", to: "mochi" } })]);
  const changed = (await call(access_token, "bot_changes", { bot: "mochi" })).structuredContent.rows;
  assert.deepEqual(changed.map((change: any) => [change.bot, change.person, change.via, change.kind, change.summary]), [["b00000000000000e1", EVE.id, "web", "renamed", 'name: "moji" → "mochi"']]);
  assert.equal((await call(access_token, "bot_changes", {})).isError, true);
  assert.equal((await call(access_token, "bot_changes", { bot: "nobody" })).isError, true);
  const schema = (name: string) => tools.find((tool: any) => tool.name === name).inputSchema;
  assert.deepEqual(schema("events_hourly").properties.hours, { type: "integer", minimum: 1, maximum: 168, default: 72, description: schema("events_hourly").properties.hours.description });
  assert.deepEqual(schema("events_hourly").properties.days, { type: "integer", minimum: 1, maximum: 90, default: 30, description: schema("events_hourly").properties.days.description });
  assert.deepEqual([schema("events_hourly").properties.by.enum, schema("events_hourly").properties.by.default], [["hour", "day"], "hour"]);
  assert.equal(schema("signups_daily").properties.days.default, 90);
  assert.deepEqual(schema("daily").properties.days, { type: "integer", minimum: 1, maximum: 365, default: 90, description: schema("daily").properties.days.description });
  assert.deepEqual(schema("actives").properties.days, { type: "integer", minimum: 1, maximum: 90, default: 30, description: schema("actives").properties.days.description });
  assert.deepEqual(schema("bot_cohorts").properties.weeks, { type: "integer", minimum: 1, maximum: 12, default: 12, description: schema("bot_cohorts").properties.weeks.description });
  assert.deepEqual(schema("used_by_others").properties.days, { type: "integer", minimum: 1, maximum: 30, default: 30, description: schema("used_by_others").properties.days.description });
  assert.deepEqual(schema("users").properties, {});
  assert.equal(schema("users").required, undefined);

  const users = await call(access_token, "users");
  assert.ok(Array.isArray(users.structuredContent.rows));
  const row = (rows: any[], key: string, value: string) => rows.find(entry => entry[key] === value);
  const eveRow = row(users.structuredContent.rows, "id", EVE.id);
  assert.deepEqual({ ...eveRow, joined: !!eveRow.joined, last_signin: !!eveRow.last_signin, last_seen: !!eveRow.last_seen, last_bot_event: !!eveRow.last_bot_event }, {
    id: EVE.id, name: "Eve", joined: true, ref: "reddit", source: "reddit", team: false, last_signin: true, last_seen: true, bots: 1, live_bots: 1,
    // Used: the commands and the messages it answered, and quietly the XP message and the logging schedule (the agent's
    // turn is AI work, in none). Reached: reader-one and reader-four, who saw it do something; not reader-seven, whose XP
    // it counted quietly. Heard: a message, a schedule, a reaction.
    events_7d: 6, quiet_7d: 2, failed_7d: 2, heard_7d: 3, untracked_7d: 1, people_reached_7d: 2, last_bot_event: true, own_apps: [{ name: "Mochi App", status: "ready" }], dm_turns: 1, builder_turns_14d: 0,
    // Signing in made today an active day.
    builder_messages_total: 0, builder_messages_7d: 0, builder_messages_30d: 0, first_builder_message_day: null, last_builder_message_day: null, active_days_30d: 1,
    // Mochi's one version, published when the fixture was written.
    first_live_at: (await db.query("select created_at from bot_versions where bot = 'b00000000000000e1'")).rows[0].created_at.toISOString(), versions_published: 1,
    // No agreement to the Terms (no sign-in page's button); she connected an MCP client to /mcp above (an /ops/mcp
    // grant doesn't count); the web app never said it started for her.
    terms_via: null, app_booted_at: null, banned_at: null, builder_sources: [],
    mcp_connected_at: (await db.query("select min(created_at) as at from mcp_grants where owner = $1 and resource = 'bots'", [EVE.id])).rows[0].at.toISOString(),
    // Her sign-in came with no Cloudflare country (not behind Cloudflare here), and her Discord said no locale.
    country: null, locale: null,
  });
  // Someone who never published: no first live time, no versions.
  assert.deepEqual([row(users.structuredContent.rows, "id", MIGUEL.id).first_live_at, row(users.structuredContent.rows, "id", MIGUEL.id).versions_published], [null, 0]);
  assert.deepEqual([row(users.structuredContent.rows, "id", MIGUEL.id).team, row(users.structuredContent.rows, "id", MIGUEL.id).events_7d], [true, 1]);
  assert.equal(row(users.structuredContent.rows, "id", "pw_0123456789abcdef").team, true);
  // The text is the same JSON, for clients that read only content.
  assert.deepEqual(JSON.parse(users.content[0].text), users.structuredContent);

  const bots = (await call(access_token, "bots")).structuredContent.rows;
  const mochi = row(bots, "name", "mochi");
  assert.deepEqual({ ...mochi, created: !!mochi.created, published: !!mochi.published, last_event: !!mochi.last_event }, {
    id: "b00000000000000e1", name: "mochi", owner: "Eve", owner_id: EVE.id, team: false, created: true, live_version: 1, published: true,
    runs_on: "own app: Mochi App", servers: 1, events_7d: 6, quiet_7d: 2, failed_7d: 2, heard_7d: 3, untracked_7d: 1, people_reached_7d: 2, people_reached_others_7d: 2,
    last_event: true, paused: false, raised_safety_limits: null, database_mb: null, banned_at: null,
  });
  assert.deepEqual([row(bots, "name", "teambot").team, row(bots, "name", "teambot").runs_on, row(bots, "name", "teambot").live_version], [true, "shared camel app", null]);
  // A bot whose owner raised its safety limits says which.
  await db.query(`insert into bot_safety_limits (bot, limits, set_by) values ($1, '{"moderationPerMinute": 300, "queue": false, "breaker": {"members": 40}}', $2)`, [mochi.id, EVE.id]);
  assert.equal(row((await call(access_token, "bots")).structuredContent.rows, "name", "mochi").raised_safety_limits, "300 moderation and role actions a minute (failing past it), 40 members banned or kicked in 10 minutes");
  await db.query("delete from bot_safety_limits");

  const today = new Date().toISOString().slice(0, 10);
  // Outside the team only: Eve (from reddit), not Miguel nor the reviewer. She managed a server when she signed up.
  assert.deepEqual((await call(access_token, "signups_daily")).structuredContent.rows, [{
    day: today, source: "reddit", count: 1, manages_a_server: 1, shares_a_server: 0, unknown: 0, countries: {}, country_unknown: 1, locales: {}, locale_unknown: 1,
  }]);

  const hourly = (await call(access_token, "events_hourly", { hours: 24 })).structuredContent.rows;
  assert.equal(hourly.reduce((sum: number, entry: any) => sum + entry.ok + entry.failed, 0), 14);
  assert.deepEqual(hourly.filter((entry: any) => entry.team).map((entry: any) => [entry.kind, entry.ok, entry.failed, entry.used, entry.quiet, entry.ai, entry.heard, entry.untracked]), [["command", 1, 0, 1, 0, 0, 0, 0]]);
  assert.ok(hourly.every((entry: any) => /^\d{4}-\d\d-\d\dT\d\d:00:00\.000Z$/.test(entry.hour)));
  // Outside the team, by kind ([ok, failed, used, quiet, ai, heard, untracked]): each ok event used, quiet, AI work, heard
  // or untracked; a command that only worked is used, and the failed ones are in failed only, whatever they did.
  const byKind = (rows: any[]) => {
    const kinds: Record<string, number[]> = {};
    for (const entry of rows.filter(entry => !entry.team)) kinds[entry.kind] = [entry.ok, entry.failed, entry.used, entry.quiet, entry.ai, entry.heard, entry.untracked].map((value, index) => value + (kinds[entry.kind]?.[index] ?? 0));
    return kinds;
  };
  assert.deepEqual(byKind(hourly), {
    agent: [1, 0, 0, 0, 1, 0, 0], command: [2, 0, 2, 0, 0, 0, 0], message: [5, 2, 2, 1, 0, 1, 1], reaction: [1, 0, 0, 0, 0, 1, 0], schedule: [2, 0, 0, 1, 0, 1, 0],
  });
  // By UTC day: the same columns, ten days back too.
  const daily = (await call(access_token, "events_hourly", { by: "day", days: 30 })).structuredContent.rows;
  assert.ok(daily.every((entry: any) => /^\d{4}-\d\d-\d\dT00:00:00\.000Z$/.test(entry.hour)));
  assert.deepEqual(byKind(daily), {
    agent: [1, 0, 0, 0, 1, 0, 0], command: [2, 0, 2, 0, 0, 0, 0], message: [6, 2, 2, 1, 0, 1, 2], reaction: [1, 0, 0, 0, 0, 1, 0], schedule: [2, 0, 0, 1, 0, 1, 0],
  });
  assert.match((await call(access_token, "events_hourly", { by: "day", days: 91 })).content[0].text, /days/);
  assert.equal((await call(access_token, "events_hourly")).structuredContent.rows.length >= hourly.length, true);
  const tooMany = await call(access_token, "events_hourly", { hours: 500 });
  assert.equal(tooMany.isError, true);
  assert.match(tooMany.content[0].text, /hours/);

  const findings = (await call(access_token, "findings")).structuredContent.rows;
  assert.deepEqual(findings.map((entry: any) => [entry.check, entry.severity, entry.class, entry.state, entry.summary]), [["bot_failures", "warn", "user_fault", "open", "Bot mochi: 1 of 2 events failed"]]);
  // Its stable key, to tell the same problem again, and its detail with the text in it redacted.
  assert.deepEqual([findings[0].key, findings[0].detail], ["bot_failures:mochi", {
    bot: "b00000000000000e1", failed: 1, events: 2, example: "TypeError for [email removed] with [token removed]", nested: [{ why: "token=[key removed]" }],
  }]);
  const health = (await call(access_token, "health")).structuredContent;
  assert.equal(health.rows[0].node, "ops-mcp-node");
  assert.equal(health.summary.open_findings, 1);
  // Servers, one row each, biggest first: the community the camel app is in (no bot of ours there yet), and Eve's own.
  const servers = (await call(access_token, "servers")).structuredContent.rows;
  assert.deepEqual(servers.map((entry: any) => [entry.name, entry.apps, entry.members, entry.community, entry.owner_is_builder, entry.bots, entry.events_7d, entry.people_reached_7d, entry.used_7d, entry.heard_7d, entry.team]), [
    ["Big community", ["shared camel app"], 5000, true, false, [], 0, 0, 0, 0, false],
    // Its own used events (the answered message), and its bot's that say no server (a command, quiet work, a schedule):
    // 6, and the two people who saw it act; and the server's own alone, from
    // the events that say they came from it: one used (the answered message), one heard (the agent's turn is AI work,
    // the schedule and the older message say no server).
    ["Eve's place", ["own app: Mochi App"], 12, null, true, ["mochi"], 6, 2, 1, 1, false],
  ]);
  assert.deepEqual(Object.keys(servers[0]), [
    "guild", "name", "apps", "members", "online", "locale", "community", "verified_or_partnered", "boost_tier", "created", "joined_at", "counted_at", "owner_is_builder", "bots",
    "events_7d", "people_reached_7d", "used_7d", "heard_7d", "team",
  ]);
  // Do people come back: Eve and the reviewer signed up today (the reviewer is the team's, in no cohort), and today
  // is an active day for Eve.
  const cohorts = (await call(access_token, "cohorts")).structuredContent.rows;
  const thisWeek = (await db.query("select to_char(date_trunc('week', (now() at time zone 'utc')::date::timestamp), 'YYYY-MM-DD') as day")).rows[0].day;
  assert.ok(cohorts.some((entry: any) => entry.cohort === thisWeek && entry.week === 0 && entry.reached >= 1 && entry.active >= 1 && entry.complete === false));
  assert.deepEqual(Object.keys(cohorts[0]), ["cohort", "size", "week", "reached", "active", "complete", "sources"]);
  // Published bots only (teambot never was), with what the profiler made of them.
  const profiles = (await call(access_token, "bot_insights")).structuredContent;
  assert.deepEqual(profiles.rows.map((entry: any) => [entry.name, entry.owner, entry.category, entry.summary, entry.features, entry.risk, entry.status, entry.stale]),
    [["mochi", "Eve", "games", "Rolls dice for the server", ["slash_commands", "ai_agents", "tools"], "none", "done", false]]);
  assert.deepEqual(Object.keys(profiles.summary), ["month", "spent_usd", "cap_usd"]);
  assert.deepEqual((await call(access_token, "bot_insights", { risk: "review" })).structuredContent.rows, []);
  assert.equal((await call(access_token, "bot_insights", { category: "spaceship" })).isError, true);
  assert.equal((await call(access_token, "nope")).isError, true);

  // Reports: who and what kind, the summary redacted; never the details, the context or the team's reply.
  const reports = (await call(access_token, "reports")).structuredContent.rows;
  assert.deepEqual(reports.map((entry: any) => ({ ...entry, at: !!entry.at })), [{
    id: "rpt_0123456789abcd", at: true, kind: "bug", user_id: EVE.id, user_name: "Eve",
    summary: "Deploy fails for [email removed] with [token removed]", emailed: false, replies: 1,
  }]);
  assert.equal((await call(access_token, "reports", { days: 31 })).isError, true);

  // Errors: one row per group, every source, the text redacted.
  const errors = (await call(access_token, "errors")).structuredContent.rows;
  const by = (source: string) => errors.filter((entry: any) => entry.source === source);
  assert.deepEqual(Object.keys(errors[0]).sort(), ["count", "error", "kind", "last_at", "name", "reason", "source", "subject", "users"]);
  assert.deepEqual(by("handler").map((entry: any) => [entry.subject, entry.name, entry.kind, entry.count, entry.error]),
    [["b00000000000000e1", "mochi", "message", 2, "TypeError: x (with [token removed]) mailing [email removed]"]]);
  assert.deepEqual(by("builder_tool").map((entry: any) => [entry.subject, entry.count, entry.users, entry.error]),
    [["deploy", 1, 1, "401 from api: key [key removed], token=[key removed]"]]);
  assert.deepEqual(by("builder_turn").map((entry: any) => [entry.subject, entry.error]), [[EVE.id, "Authorization: Bearer [removed] refused; jwt [token removed]"]]);
  assert.deepEqual(by("app_gateway").map((entry: any) => [entry.subject, entry.name, entry.reason, entry.error]),
    [["600000000000000001", "Mochi App", "failed", "postgres://[credentials removed]@db.internal/bots unreachable"]]);
  assert.deepEqual(by("http_5xx").map((entry: any) => [entry.subject, entry.kind, entry.reason, entry.count]), [["/api/bots/:id", "GET", "502", 1]]);
  assert.equal((await call(access_token, "errors", { hours: 721 })).isError, true);
});

test("health uses the Worker's version and leaves node and gateway data to Node", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const nodeHealth = (await call(access_token, "health")).structuredContent;
  const [row] = nodeHealth.rows;
  assert.equal(row.node, "ops-mcp-node");
  assert.deepEqual(nodeHealth.summary.last_deploy, { sha: row.sha, at: new Date(row.started_at).toISOString() });
  assert.deepEqual([nodeHealth.summary.gateway_closed_24h, nodeHealth.summary.gateway_stalled_24h, nodeHealth.summary.gateway_fatal_24h], [0, 0, 0]);
  assert.equal(nodeHealth.summary.runtime, undefined);
  assert.equal(nodeHealth.summary.nodes, undefined);

  const version = { id: "worker-version-id", at: "2026-11-28T00:00:00.000Z" };
  const health = (version: NonNullable<OpsToolsOptions["runtime"]>["version"]) =>
    opsTools(db, [MIGUEL.id], { runtime: { name: "cloudflare-workers", version } }).find(tool => tool.name === "health")!.run({});
  const summary = {
    ...nodeHealth.summary,
    runtime: "cloudflare-workers",
    nodes: "none: production is one Cloudflare Worker, so there are no node rows",
    gateway_closed_24h: null, gateway_stalled_24h: null, gateway_fatal_24h: null,
  };
  assert.deepEqual(await health(version), { rows: [], summary: { ...summary, last_deploy: { version: version.id, at: version.at } } });
  assert.deepEqual(await health(null), { rows: [], summary: { ...summary, last_deploy: null } });
});

test("journey tools retain numeric identities in HTTP queries and coerce only declared primitive fields", async () => {
  const account = await (await page(`/api/ops/journey_account?account=${EVE.id}`, miguel)).json();
  assert.equal(account.account.user_id, EVE.id);
  const listed = await page("/api/ops/journey_accounts?include_internal=true&limit=1&days=30", miguel);
  assert.equal(listed.status, 200);
  assert.equal((await page("/api/ops/journey?toString=ignored", miguel)).status, 200);
  assert.equal((await page("/api/ops/journey_accounts?include_internal=maybe", miguel)).status, 400);
  assert.equal((await page("/api/ops/journey_account?account=not-tracked", miguel)).status, 404);
  const status = await (await page("/api/ops/journey", miguel)).json();
  assert.equal(status.summary.enabled, false);
  assert.equal(status.summary.export_configured, false);
});

test("no tool answers message text, tokens, secrets or sessions", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const { rows: sessions } = await db.query("select id, discord_tokens from sessions");
  const { rows: grants } = await db.query("select id from mcp_grants");
  for (const name of OPS_TOOL_NAMES) {
    const result = await call(access_token, name, argsOf(name));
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
    const signedOut = await page(`/api/ops/${name}${queryOf(name)}`, null);
    assert.equal(signedOut.status, 401, name);
    assert.equal((await signedOut.json()).error.code, "unauthenticated");
    const outsider = await page(`/api/ops/${name}${queryOf(name)}`, eve);
    assert.equal(outsider.status, 403, name);
    const refused = await outsider.json();
    assert.equal(refused.error.code, "not_team");
    assert.deepEqual(Object.keys(refused), ["error"]);
    assert.equal((await page(`/api/ops/${name}${queryOf(name)}`, miguel)).status, 200, name);
  }
  // No OPS_READ_TOKEN on this node: a bearer is no way in.
  const bearer = await fetch(`${base}/api/ops/users`, { headers: { authorization: `Bearer ${"a".repeat(64)}` } });
  assert.equal(bearer.status, 401);
  assert.equal((await bearer.json()).error.code, "unauthenticated");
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
  const asked: Array<[string, Record<string, number | string>]> = [
    ["users", {}], ["bots", {}], ["signups_daily", {}], ["signups_daily", { days: 30 }], ["events_hourly", {}], ["events_hourly", { hours: 24 }], ["events_hourly", { by: "day", days: 90 }],
    ["findings", {}], ["findings", { days: 30 }], ["health", {}], ["daily", {}], ["daily", { days: 365 }], ["servers", {}],
    ["bot_insights", {}], ["bot_insights", { category: "games" }], ["bot_insights", { risk: "review" }],
    ["reports", {}], ["reports", { days: 30 }], ["errors", {}], ["errors", { hours: 1 }],
    ["cohorts", {}], ["cohorts", { weeks: 4 }], ["actives", {}], ["actives", { days: 90 }], ["bot_cohorts", {}], ["bot_cohorts", { weeks: 4 }],
    ["used_by_others", {}], ["used_by_others", { days: 30 }], ["first_users", {}], ["template_starts", {}], ["template_starts", { days: 7, team: "true" }], ["announcements", {}], ["announcements", { team: "true" }],
    ["spend", {}], ["spend", { days: 7 }], ["spend", { days: 90, team: "true" }],
    ["blockers", {}], ["blockers", { days: 1 }], ["blockers", { days: 14 }], ["blockers", { days: 14, parts: "days" }],
    ["dms", {}], ["dms", { days: 365 }], ["test_servers", {}], ["test_servers", { days: 1, team: "true" }], ["front_door_daily", {}], ["front_door_daily", { days: 1 }],
    ["triage", {}], ["triage_problem", { key: "bot_failures:handler" }], ["triage_problem", { key: "feature:dark-mode" }], ["triage_problem", { key: "#42" }],
  ];
  for (const [name, args] of asked) {
    const query = new URLSearchParams(Object.entries(args).map(([key, value]) => [key, String(value)]));
    const response = await page(`/api/ops/${name}${query.size ? `?${query}` : ""}`, miguel);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const answered = await response.json();
    const result = (await call(access_token, name, args)).structuredContent;
    if (name === "dms") {
      const { stops, ...activity } = result;
      assert.deepEqual(stops, []);
      assert.deepEqual(answered, activity);
    } else assert.deepEqual(answered, result, `${name} ${query}`);
  }
  for (const bad of ["/api/ops/events_hourly?hours=169", "/api/ops/events_hourly?hours=0", "/api/ops/events_hourly?by=day&days=91", "/api/ops/events_hourly?by=week", "/api/ops/signups_daily?days=366",
    "/api/ops/findings?days=31", "/api/ops/signups_daily?days=ten", "/api/ops/events_hourly?hours=1.5", "/api/ops/daily?days=366", "/api/ops/daily?days=0",
    "/api/ops/reports?days=0", "/api/ops/errors?hours=721", "/api/ops/cohorts?weeks=13", "/api/ops/cohorts?weeks=0",
    "/api/ops/actives?days=91", "/api/ops/actives?days=0", "/api/ops/bot_cohorts?weeks=13", "/api/ops/bot_cohorts?weeks=0", "/api/ops/used_by_others?days=91", "/api/ops/used_by_others?days=0", "/api/ops/spend?days=91", "/api/ops/spend?team=1",
    "/api/ops/dms?days=366", "/api/ops/dms?days=0", "/api/ops/test_servers?days=366", "/api/ops/test_servers?days=0", "/api/ops/front_door_daily?days=366", "/api/ops/front_door_daily?days=0",
    "/api/ops/blockers?days=15", "/api/ops/blockers?days=0", "/api/ops/blockers?parts=people", "/api/ops/triage_problem", "/api/ops/triage_problem?key="]) {
    const response = await page(bad, miguel);
    assert.equal(response.status, 400, bad);
    assert.equal((await response.json()).error.code, "invalid_request");
  }
});

test("GET /api/ops/:tool answers no message text, tokens, secrets or sessions", async () => {
  const { rows: sessions } = await db.query("select id, discord_tokens from sessions");
  for (const name of OPS_TOOL_NAMES) {
    const text = await (await page(`/api/ops/${name}${queryOf(name)}`, miguel)).text();
    for (const [what, secret] of Object.entries(SECRETS)) assert.ok(!text.includes(secret), `${name} leaked ${what}`);
    for (const session of sessions) assert.ok(!text.includes(session.id) && !(session.discord_tokens && text.includes(session.discord_tokens)), `${name} leaked a session`);
    assert.ok(!/token-(miguel|eve)|refresh-(miguel|eve)|cbo_|cbr_/.test(text), `${name} leaked a token`);
    assert.ok(!text.includes("400000000000000001") && !text.includes("reader-one"), `${name} named an end user`);
  }
});

/** Resolve once `predicate` holds, asking again every 20 ms (fails after `timeoutMs`). */
const eventually = async (predicate: () => Promise<boolean>, timeoutMs = 5000) => {
  for (const deadline = Date.now() + timeoutMs; !(await predicate()); await new Promise(resolve => setTimeout(resolve, 20))) {
    if (Date.now() > deadline) throw new Error("timed out");
  }
};
/** The UTC day `n` days back, as builder_daily and the tools write it. */
const dayAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

test("each message camel-builder takes counts for its UTC day and where it came from, for good, and the users tool reads them", async () => {
  // Two from the web chat, and one from the ChatGPT app (/mcp), whose turn the fake camelRun ends.
  const post = (path: string, json?: unknown) => fetch(`${base}${path}`, {
    method: "POST", headers: { cookie: eve, "x-requested-with": "fetch", origin: publicUrl, ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  assert.ok((await post("/api/builder/session")).ok);
  for (const text of ["a bot for my server", "with a /roll command"]) {
    assert.equal((await post(CHAT_PATH, { action: "send", text, clientId: `client-${randomBytes(6).toString("hex")}` })).status, 200);
  }
  const app = (await connect(eve, "/mcp", "bots")).tokens.access_token;
  const asking = rpc("/mcp", app, "tools/call", { name: "message_builder", arguments: { message: "from the app" } });
  const agent = () => camelRun.agent(userAgentKey(publicUrl, EVE.id));
  await eventually(async () => !!agent()?.prompts.some(prompt => prompt.text === "from the app"));
  camelRun.end(agent()!.id, agent()!.prompts.find(prompt => prompt.text === "from the app")!.requestId, { reply: "ok" });
  assert.equal((await asking).status, 200);
  const counted = async () => (await db.query("select to_char(day, 'YYYY-MM-DD') as day, source, messages from builder_daily where owner = $1 order by day, source", [EVE.id])).rows;
  await eventually(async () => (await counted()).reduce((sum, row) => sum + row.messages, 0) === 3);
  assert.deepEqual(await counted(), [{ day: dayAgo(0), source: "mcp", messages: 1 }, { day: dayAgo(0), source: "web", messages: 2 }]);
  assert.equal((await db.query("select count(*)::int as n from user_days where owner = $1 and day = (now() at time zone 'utc')::date", [EVE.id])).rows[0].n, 1);

  // Older days: from a DM 6 days ago, the web 10, and rebuilt from history 29 and 30 days ago (the last 30 days are
  // today and the 29 before it).
  await db.query(`insert into builder_daily (owner, day, source, messages) values ($1, (now() at time zone 'utc')::date - 6, 'dm', 4),
    ($1, (now() at time zone 'utc')::date - 10, 'web', 2), ($1, (now() at time zone 'utc')::date - 29, 'history', 5), ($1, (now() at time zone 'utc')::date - 30, 'history', 7)`, [EVE.id]);
  await db.query("insert into user_days (owner, day) values ($1, (now() at time zone 'utc')::date - 10), ($1, (now() at time zone 'utc')::date - 30)", [EVE.id]);
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const row = (await call(access_token, "users")).structuredContent.rows.find((entry: any) => entry.id === EVE.id);
  const fields = ["builder_turns_14d", "builder_messages_total", "builder_messages_7d", "builder_messages_30d", "first_builder_message_day", "last_builder_message_day", "active_days_30d"];
  assert.deepEqual(Object.fromEntries(fields.map(field => [field, row[field]])), {
    builder_turns_14d: 9, builder_messages_total: 21, builder_messages_7d: 7, builder_messages_30d: 14,
    first_builder_message_day: dayAgo(30), last_builder_message_day: dayAgo(0), active_days_30d: 2,
  });
});

test("last seen is written every 5 minutes and at a new UTC day's first request, and that day is an active one", async () => {
  const due = async (lastSeen: string | null, now: string) =>
    (await db.query(`select ${lastSeenDue("$1::timestamptz", "$2::timestamptz")} as due`, [lastSeen, now])).rows[0].due as boolean;
  assert.deepEqual([
    await due(null, "2026-10-12T10:00:00Z"),
    await due("2026-10-12T09:54:00Z", "2026-10-12T10:00:00Z"),
    await due("2026-10-12T09:57:00Z", "2026-10-12T10:00:00Z"),
    // Two minutes before, but yesterday (UTC): a new day's first request.
    await due("2026-10-11T23:59:00Z", "2026-10-12T00:01:00Z"),
    await due("2026-10-12T00:00:00Z", "2026-10-12T00:03:00Z"),
  ], [true, true, false, true, false]);
  // Written, the UTC day it gave last_seen_at is the user's active day.
  await db.query("update users set last_seen_at = now() - interval '10 minutes' where id = $1", [EVE.id]);
  await db.query("delete from user_days where owner = $1 and day = (now() at time zone 'utc')::date", [EVE.id]);
  assert.equal((await page("/api/me", eve)).status, 200);
  const days = async () => (await db.query(`
    select to_char(d.day, 'YYYY-MM-DD') as day, to_char((u.last_seen_at at time zone 'utc')::date, 'YYYY-MM-DD') as seen
    from user_days d join users u on u.id = d.owner where d.owner = $1 and d.day >= (u.last_seen_at at time zone 'utc')::date`, [EVE.id])).rows;
  await eventually(async () => (await days()).length === 1);
  const [written] = await days();
  assert.equal(written.day, written.seen);
});

test("a failing builder_daily write never fails the message: it goes to camel-builder, and the failure is logged", async () => {
  const before = (await db.query("select coalesce(sum(messages), 0)::int as n from builder_daily where owner = $1", [EVE.id])).rows[0].n;
  const logged: string[] = [];
  const error = console.error;
  await db.query("alter table builder_daily add constraint refuse_all check (false) not valid");
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    const sent = await fetch(`${base}${CHAT_PATH}`, {
      method: "POST", headers: { cookie: eve, "x-requested-with": "fetch", origin: publicUrl, "content-type": "application/json" },
      body: JSON.stringify({ action: "send", text: "counted or not", clientId: `client-${randomBytes(6).toString("hex")}` }),
    });
    assert.equal(sent.status, 200);
    assert.ok(camelRun.agent(userAgentKey(publicUrl, EVE.id))!.prompts.some(prompt => prompt.text === "counted or not"));
    await eventually(async () => logged.some(line => /activity_record_failed.*builder_daily/.test(line)));
  } finally {
    console.error = error;
    await db.query("alter table builder_daily drop constraint refuse_all");
  }
  assert.equal((await db.query("select coalesce(sum(messages), 0)::int as n from builder_daily where owner = $1", [EVE.id])).rows[0].n, before);
});

test("daily: one row per UTC day, today the last and a day with nothing all zeros, outside the team only", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const day = (n: number) => `((now() at time zone 'utc')::date - ${n})`;
  const at = (n: number) => `((${day(n)} + time '12:00') at time zone 'utc')`;
  const OUTSIDER = "300000000000000031", REVIEWER = "pw_daily0000000000";
  // Four days ago: an outsider and a team account (pw_) sign up and make a bot each; the outsider, Eve and Miguel (the
  // team's) message camel-builder. Three days ago the outsider's bot publishes and answers a person, fails on another
  // message, only hears a third and a schedule, counts a fourth's XP and logs on a schedule without posting (quiet use),
  // its agent works, and one message is from before what bots did was recorded (untracked); a deleted bot (its events stay) answers someone, and the team's bot is used too. Two days ago, a
  // second version, which answers someone, and another deleted bot that only saves what someone said (used quietly).
  await db.query(`insert into users (id, name, created_at) values ($1, 'Outsider', ${at(4)}), ($2, 'Reviewer', ${at(4)})`, [OUTSIDER, REVIEWER]);
  await db.query(`insert into builder_daily (owner, day, source, messages) values ($1, ${day(4)}, 'web', 3), ($1, ${day(4)}, 'dm', 1),
    ($2, ${day(4)}, 'mcp', 2), ($3, ${day(4)}, 'web', 7), ($1, ${day(3)}, 'history', 4)`, [OUTSIDER, EVE.id, MIGUEL.id]);
  await db.query(`insert into user_days (owner, day) values ($1, ${day(4)}), ($2, ${day(4)}), ($3, ${day(4)}), ($1, ${day(2)})`, [OUTSIDER, EVE.id, MIGUEL.id]);
  await db.query(`insert into app_bots (bot, owner, created_at) values ('b0000000000000d01', $1, ${at(4)}), ('b0000000000000d02', $2, ${at(4)})`, [OUTSIDER, REVIEWER]);
  await db.query(`insert into bot_versions (bot, version, script, manifest, created_at) values
    ('b0000000000000d01', 1, '', '{}', ${at(3)}), ('b0000000000000d01', 2, '', '{}', ${at(2)}), ('b0000000000000d02', 1, '', '{}', ${at(3)})`);
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, at) values
    ('b0000000000000d01', 1, 'message', true, 5, 'n', '510000000000000001', true, ${at(3)}),
    ('b0000000000000d01', 1, 'message', false, 5, 'n', '510000000000000001', false, ${at(3)}),
    ('b0000000000000d01', 1, 'message', true, 5, 'n', '510000000000000005', false, ${at(3)}),
    ('b0000000000000d01', 1, 'schedule', true, 5, 'n', null, false, ${at(3)}),
    ('b0000000000000d01', 1, 'agent', true, 5, 'n', '510000000000000001', false, ${at(3)}),
    ('b0000000000000d03', 1, 'command', true, 5, 'n', '510000000000000004', false, ${at(3)}),
    ('b0000000000000d02', 1, 'command', true, 5, 'n', '510000000000000003', false, ${at(3)}),
    ('b0000000000000d02', 1, 'command', false, 5, 'n', '510000000000000003', false, ${at(2)}),
    ('b0000000000000d01', 1, 'message', true, 5, 'n', '510000000000000006', null, ${at(3)}),
    ('b0000000000000d01', 2, 'message', true, 5, 'n', '510000000000000002', true, ${at(2)})`);
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, worked, at) values
    ('b0000000000000d01', 1, 'message', true, 5, 'n', '510000000000000006', false, true, ${at(3)}),
    ('b0000000000000d01', 1, 'schedule', true, 5, 'n', null, false, true, ${at(3)}),
    ('b0000000000000d04', 1, 'message', true, 5, 'n', '510000000000000007', false, true, ${at(2)})`);

  const rows = (await call(access_token, "daily", { days: 6 })).structuredContent.rows;
  assert.deepEqual(rows.map((entry: any) => entry.day), [5, 4, 3, 2, 1, 0].map(dayAgo));
  const zero = { signups: 0, builders_active: 0, builder_messages: 0, active_users: 0, bots_created: 0, bots_first_live: 0, versions_published: 0, bots_active: 0, events: 0, failed_events: 0, people_reached: 0, quiet: 0, heard: 0, ai: 0,
    untracked_events: 0,
  };
  assert.deepEqual(rows.slice(0, 4), [
    { day: dayAgo(5), ...zero },
    { day: dayAgo(4), ...zero, signups: 1, builders_active: 2, builder_messages: 6, active_users: 2, bots_created: 1 },
    // Used: the answered message and the deleted bot's command, and quietly the XP message and the logging schedule; the
    // message only heard, the schedule and the agent apart. Reached: the two people who saw a bot do something.
    { day: dayAgo(3), ...zero, builders_active: 1, builder_messages: 4, bots_first_live: 1, versions_published: 1, bots_active: 2, events: 4, failed_events: 1, people_reached: 2, quiet: 2, heard: 2, ai: 1, untracked_events: 1 },
    // A bot used only quietly is active, but the person whose words it saved saw nothing: not reached.
    { day: dayAgo(2), ...zero, active_users: 1, versions_published: 1, bots_active: 2, events: 2, people_reached: 1, quiet: 1 },
  ]);
  // Its bot events are events_hourly's by day, the same events sorted the same way (events: used + quiet): the growth
  // series and Bot activity agree.
  const hourly = (await call(access_token, "events_hourly", { by: "day", days: 6 })).structuredContent.rows.filter((entry: any) => !entry.team);
  for (const entry of rows) {
    const that = hourly.filter((hour: any) => hour.hour.slice(0, 10) === entry.day);
    const sum = (field: string) => that.reduce((total: number, hour: any) => total + hour[field], 0);
    assert.deepEqual([entry.events, entry.quiet, entry.failed_events, entry.heard, entry.ai, entry.untracked_events],
      [sum("used") + sum("quiet"), sum("quiet"), sum("failed"), sum("heard"), sum("ai"), sum("untracked")], entry.day);
  }
  // The message from before acted was recorded (acted null): both tools say it untracked, and neither counts it used.
  const third = hourly.filter((hour: any) => hour.hour.slice(0, 10) === dayAgo(3) && hour.kind === "message");
  assert.deepEqual([rows[2].untracked_events, third.reduce((total: number, hour: any) => total + hour.untracked, 0)], [1, 1]);
  assert.equal(third.reduce((total: number, hour: any) => total + hour.used + hour.quiet, 0), 2, "the answered message and the one worked on quietly; the untracked one in no use");
  // 90 days by default, one a day, the last today; a year at most.
  const days = (await call(access_token, "daily")).structuredContent.rows;
  assert.deepEqual([days.length, days[0].day, days.at(-1).day], [90, dayAgo(89), dayAgo(0)]);
  assert.deepEqual((await call(access_token, "daily", { days: 1 })).structuredContent.rows.map((entry: any) => entry.day), [dayAgo(0)]);
  assert.equal((await call(access_token, "daily", { days: 365 })).structuredContent.rows.length, 365);
  assert.equal((await call(access_token, "daily", { days: 366 })).isError, true);
});

test("cohorts: outside sign-ups by UTC week, and how many came back each week since; the weeks not over yet say so", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  // Mondays (UTC) n days before this week's, at noon: whatever today is, these weeks are behind us.
  const monday = (n: number) => `(date_trunc('week', (now() at time zone 'utc')::date::timestamp)::date - ${n})`;
  const noon = (n: number) => `((${monday(n)} + time '12:00') at time zone 'utc')`;
  const DEE = "300000000000000041", ANN = "300000000000000042", BOB = "300000000000000043", TEAMMATE = "pw_cohort000000000";
  // Three weeks back Dee signs up, and comes back once, in her second week. Two weeks back Ann and Bob do, and the
  // team's account (in no cohort): Ann comes back in her second week, Bob in his second and third (his third is this one).
  await db.query(`insert into users (id, name, created_at) values ($1, 'Dee', ${noon(21)}), ($2, 'Ann', ${noon(14)}), ($3, 'Bob', ${noon(14)}), ($4, 'Teammate', ${noon(14)})`,
    [DEE, ANN, BOB, TEAMMATE]);
  await db.query(`insert into user_days (owner, day) values ($1, ${monday(13)}), ($2, ${monday(14)}), ($2, ${monday(7)}), ($3, ${monday(14)}), ($3, ${monday(1)}), ($3, ${monday(0)}),
    ($4, ${monday(14)}), ($4, ${monday(7)}), ($4, ${monday(0)})`, [DEE, ANN, BOB, TEAMMATE]);
  const [weeks21, weeks14] = (await db.query(`select to_char(${monday(21)}, 'YYYY-MM-DD') as a, to_char(${monday(14)}, 'YYYY-MM-DD') as b`)).rows.map(row => [row.a, row.b])[0];

  const rows = (await call(access_token, "cohorts", { weeks: 4 })).structuredContent.rows;
  const cells = (cohort: string) => rows.filter((entry: any) => entry.cohort === cohort).map((entry: any) => [entry.size, entry.week, entry.reached, entry.active, entry.complete]);
  assert.deepEqual(cells(weeks21), [[1, 0, 1, 0, true], [1, 1, 1, 1, true], [1, 2, 1, 0, true], [1, 3, 1, 0, false]], "a week that includes today isn't over");
  assert.deepEqual(cells(weeks14), [[2, 0, 2, 2, true], [2, 1, 2, 2, true], [2, 2, 2, 1, false]], "their fourth week hasn't begun: no row");
  // Oldest first; 12 weeks by default, never more.
  assert.deepEqual(rows.map((entry: any) => entry.cohort), [...rows.map((entry: any) => entry.cohort)].sort());
  assert.ok((await call(access_token, "cohorts")).structuredContent.rows.some((entry: any) => entry.cohort === weeks21));
  assert.deepEqual((await call(access_token, "cohorts", { weeks: 1 })).structuredContent.rows.filter((entry: any) => entry.cohort <= weeks14), []);
  assert.equal((await call(access_token, "cohorts", { weeks: 13 })).isError, true);
});

test("quiet use counts once: in daily, events_hourly, servers, users and bots, and never as a person reached", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const OWNER = "300000000000000051", BOT = "b0000000000000q01", GUILD = "100000000000000051", READER = "520000000000000001";
  // Today and yesterday (UTC), so an event just after midnight is still in.
  const days = async () => {
    const rows = (await call(access_token, "daily", { days: 2 })).structuredContent.rows;
    const sum = (field: string) => rows.reduce((total: number, row: any) => total + row[field], 0);
    return { events: sum("events"), quiet: sum("quiet"), bots: sum("bots_active"), people: sum("people_reached") };
  };
  const hours = async () => {
    const rows = (await call(access_token, "events_hourly", { by: "day", days: 2 })).structuredContent.rows.filter((row: any) => !row.team);
    return { used: rows.reduce((total: number, row: any) => total + row.used, 0), quiet: rows.reduce((total: number, row: any) => total + row.quiet, 0) };
  };
  const [daysBefore, hoursBefore] = [await days(), await hours()];
  await db.query("insert into users (id, name) values ($1, 'Quiet owner')", [OWNER]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'xp')", [BOT]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [BOT, OWNER]);
  await db.query("insert into discord_guilds (guild, name, installed, member_count) values ($1, 'Quiet place', true, 30)", [GUILD]);
  await db.query("insert into discord_bindings (guild, bot, channels) values ($1, $2, '{}')", [GUILD, BOT]);
  // One message it worked on without posting anything: it saved the reader's XP.
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, worked, guild, at)
    values ($1, 1, 'message', true, 5, 'n', $2, false, true, $3, now() - interval '5 minutes')`, [BOT, READER, GUILD]);

  const [daysAfter, hoursAfter] = [await days(), await hours()];
  assert.deepEqual([daysAfter.events - daysBefore.events, daysAfter.quiet - daysBefore.quiet, daysAfter.bots - daysBefore.bots, daysAfter.people - daysBefore.people], [1, 1, 1, 0],
    "daily: used once, quiet once, nobody reached");
  assert.deepEqual([hoursAfter.used - hoursBefore.used, hoursAfter.quiet - hoursBefore.quiet], [0, 1], "events_hourly: quiet apart from used (the visible ones), once");
  const owner = (await call(access_token, "users")).structuredContent.rows.find((row: any) => row.id === OWNER);
  assert.deepEqual([owner.events_7d, owner.quiet_7d, owner.people_reached_7d], [1, 1, 0]);
  const bot = (await call(access_token, "bots")).structuredContent.rows.find((row: any) => row.id === BOT);
  assert.deepEqual([bot.events_7d, bot.quiet_7d, bot.people_reached_7d], [1, 1, 0]);
  const server = (await call(access_token, "servers")).structuredContent.rows.find((row: any) => row.guild === GUILD);
  assert.deepEqual([server.events_7d, server.used_7d, server.heard_7d, server.people_reached_7d], [1, 1, 0, 0]);
});

test("blockers: who got stuck and how, by person and UTC day, outside the team only; refusals told apart; failing bots with their most common failure, redacted", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const SAM = "300000000000000061", KIM = "300000000000000062", BOT = "b0000000000000s01", READER = "400000000000000009";
  const today = "(date_trunc('day', now() at time zone 'utc') at time zone 'utc')";
  const todayAt = (minutes: number) => `greatest(now() - interval '${minutes} minutes', ${today})`;
  const yesterday = `(${today} - interval '12 hours')`;
  await db.query("insert into users (id, name) values ($1, 'Sam'), ($2, 'Kim')", [SAM, KIM]);
  // Sam: camel-builder turned him away at his budget twice today, once yesterday and once 9 days back; a tool failed for
  // him; one reply failed, and the provider refused two (one flagged so, an older one known by its words). The team's
  // own, and a tool error from nobody's chat, count nowhere.
  await db.query(`insert into ops_events (kind, subject, detail, node, at) values
    ('builder_budget', $1, '{"dailyUsd":2}', 'n', now()),
    ('builder_budget', $1, '{"dailyUsd":2}', 'n', ${todayAt(2)}),
    ('builder_budget', $1, '{"dailyUsd":2}', 'n', ${yesterday}),
    ('builder_budget', $1, '{"dailyUsd":2}', 'n', now() - interval '9 days'),
    ('builder_tool_error', 'publish', $2, 'n', ${todayAt(3)}),
    ('builder_turn_error', $1, $3, 'n', ${todayAt(4)}),
    ('builder_turn_error', $1, $4, 'n', ${todayAt(5)}),
    ('builder_turn_error', $1, $5, 'n', ${todayAt(6)}),
    ('builder_budget', $6, '{"dailyUsd":2}', 'n', now()),
    ('builder_tool_error', 'deploy', $7, 'n', now()),
    ('builder_tool_error', 'deploy', '{"owner":null,"error":"no chat"}', 'n', now()),
    ('builder_turn_error', 'pw_0123456789abcdef', '{"ts":"9","error":"boom"}', 'n', now())`, [
    SAM, JSON.stringify({ owner: SAM, error: `publish failed for ${SECRETS.email}` }),
    JSON.stringify({ ts: "2", error: "boom", refusal: false }), JSON.stringify({ ts: "3", error: "x", refusal: true }),
    JSON.stringify({ ts: "4", error: "This request triggered restrictions on violative cyber content and was blocked" }),
    MIGUEL.id, JSON.stringify({ owner: MIGUEL.id, error: "team" }),
  ]);
  // Sam asked for help himself (Get help): a report too.
  await db.query(`insert into issue_reports (id, owner, kind, summary, details, context, created_at) values ('HR-S4MX', $1, 'help', 'Stuck at my budget', 'Stuck at my budget', '{}', ${todayAt(7)})`, [SAM]);
  // Eve's own apps: one needs a new token since two days ago, one is turned off. Kim has only an app to fix.
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, token_refused_at) values
    ('600000000000000011', $1, '600000000000000012', 'Eve Two', 'ab', $3, 'needs_token', now() - interval '2 days'),
    ('600000000000000021', $1, '600000000000000022', 'Eve Three', 'ab', $3, 'disabled', null),
    ('600000000000000031', $2, '600000000000000032', 'Kim App', 'ab', $3, 'needs_token', null),
    ('600000000000000041', $4, '600000000000000042', 'Team App', 'ab', $3, 'needs_token', now())`, [EVE.id, KIM, SECRETS.sealed, MIGUEL.id]);
  // Sam's bot fails mostly in its code, an end user's id and a key in the error, and once on time: 5 of its 6 events. A
  // small bot fails on every one of its 5, with V8's JSON.parse error quoting what someone wrote. Sixty busy bots each
  // fail 30 times, but on under a tenth of their events: below the line, never crowding the broken ones out. The team's
  // bot fails too.
  const TINY = "b0000000000000s02", NOISY = "300000000000000063";
  await db.query("insert into users (id, name) values ($1, 'Noisy')", [NOISY]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'stuck'), ($2, 'tiny')", [BOT, TINY]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2), ($3, $2)", [BOT, SAM, TINY]);
  await db.query(`insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at) values
    ($1, 1, 'command', false, 'code', $2, 5, 'n', now() - interval '1 minute'),
    ($1, 1, 'command', false, 'code', $2, 5, 'n', now() - interval '2 minutes'),
    ($1, 1, 'command', false, 'code', $2, 5, 'n', now() - interval '3 minutes'),
    ($1, 1, 'command', false, 'code', $2, 5, 'n', now() - interval '4 minutes'),
    ($1, 1, 'command', false, 'wall', 'Time limit exceeded', 5, 'n', now() - interval '5 minutes'),
    ($1, 1, 'command', true, null, null, 5, 'n', now() - interval '6 minutes'),
    ('b00000000000000a1', 1, 'command', false, 'code', 'team bug', 5, 'n', now())`,
  [BOT, `Error: member ${READER} not found with ${SECRETS.apiKey}\n    at handler (bot.js:12)`]);
  await db.query(`insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at)
    select $1, 1, 'message', false, 'code', $2, 5, 'n', now() - make_interval(mins => i) from generate_series(1, 5) i`,
  [TINY, `SyntaxError: Unexpected token 'm', "meet me at"... is not valid JSON\n    at JSON.parse (<anonymous>)`]);
  await db.query("insert into discord_bots (bot, name) select 'b00000000000n' || lpad(i::text, 4, '0'), 'noisy' || i from generate_series(1, 60) i");
  await db.query("insert into app_bots (bot, owner) select 'b00000000000n' || lpad(i::text, 4, '0'), $1 from generate_series(1, 60) i", [NOISY]);
  await db.query(`insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at)
    select 'b00000000000n' || lpad(i::text, 4, '0'), 1, 'message', j > 30, case when j <= 30 then 'code' end, case when j <= 30 then 'busy bug' end, 5, 'n', now() - interval '1 hour'
    from generate_series(1, 60) i, generate_series(1, 400) j`);

  const answer = (await call(access_token, "blockers")).structuredContent;
  assert.deepEqual(Object.keys(answer), ["rows", "days", "bots", "bots_below"]);
  const person = (id: string) => answer.rows.find((row: any) => row.id === id);
  const sam = person(SAM);
  assert.deepEqual({ ...sam, last_at: !!sam.last_at }, {
    id: SAM, name: "Sam", budget: 3, budget_days: 2, tool_errors: 1, turn_errors: 1, refusals: 2, reports: 1, apps_need_token: 0, apps_turned_off: 0, last_at: true, app_refused_at: null,
  });
  // Eve's from the start: a tool error, a failed reply (its words are no refusal) and her report; her apps to fix now.
  const eveRow = person(EVE.id);
  assert.deepEqual([eveRow.budget, eveRow.tool_errors, eveRow.turn_errors, eveRow.refusals, eveRow.reports, eveRow.apps_need_token, eveRow.apps_turned_off, !!eveRow.app_refused_at],
    [0, 1, 1, 0, 1, 1, 1, true]);
  // Kim has only her app: last, with no time of her own. The latest first.
  assert.deepEqual([answer.rows.at(-1).id, answer.rows.at(-1).last_at, answer.rows.at(-1).apps_need_token], [KIM, null, 1]);
  assert.equal(answer.rows[0].id, SAM);
  // The team's accounts are in no row; every row has the same fields.
  assert.ok(!answer.rows.some((row: any) => row.id === MIGUEL.id || row.id.startsWith("pw_")));
  assert.deepEqual(answer.rows.map((row: any) => Object.keys(row)), answer.rows.map(() => [
    "id", "name", "budget", "budget_days", "tool_errors", "turn_errors", "refusals", "reports", "apps_need_token", "apps_turned_off", "last_at", "app_refused_at",
  ]));
  // One row a UTC day, today the last; yesterday's is Sam's one budget hit; today's has none of the team's.
  assert.deepEqual(answer.days.map((day: any) => day.day), [6, 5, 4, 3, 2, 1, 0].map(dayAgo));
  assert.deepEqual(answer.days.at(-2), { day: dayAgo(1), people: 1, budget: 1, tool_errors: 0, turn_errors: 0, refusals: 0, reports: 0 });
  const todays = answer.days.at(-1);
  assert.deepEqual([todays.budget, todays.refusals, todays.tool_errors, todays.people], [2, 2, 2, 2]);
  // 14 days take in the one 9 days back; never more than ops_events keep. The days alone, for a chart: the same days.
  const fortnight = (await call(access_token, "blockers", { days: 14 })).structuredContent;
  const samLonger = fortnight.rows.find((row: any) => row.id === SAM);
  assert.deepEqual([fortnight.days.length, samLonger.budget, samLonger.budget_days], [14, 4, 3]);
  assert.deepEqual((await call(access_token, "blockers", { days: 14, parts: "days" })).structuredContent, { days: fortnight.days });
  assert.equal((await call(access_token, "blockers", { days: 15 })).isError, true);
  assert.equal((await call(access_token, "blockers", { days: 0 })).isError, true);
  assert.equal((await call(access_token, "blockers", { parts: "people" })).isError, true);

  // Bots failing a lot: the threshold before the cap, so the two broken small ones are there and none of the sixty busy
  // ones (nor Eve's, 2 failures); those are counted below. The most failed first, then the larger share.
  assert.deepEqual(answer.bots.map((bot: any) => bot.id), [TINY, BOT]);
  assert.ok(answer.bots_below >= 61, `bots_below ${answer.bots_below}`);
  // Each with why most of its failures failed, and that reason's latest example: its first line, the key and the end
  // user's id gone, and nothing in quotes (what someone wrote) left.
  const stuck = answer.bots.find((bot: any) => bot.id === BOT);
  assert.deepEqual({ ...stuck, last_failed_at: !!stuck.last_failed_at }, {
    id: BOT, name: "stuck", owner: "Sam", owner_id: SAM, events: 6, failed: 5, last_failed_at: true, reason: "code", reason_failed: 4, error: "Error: member N not found with [key removed]",
  });
  assert.equal(answer.bots[0].error, "SyntaxError: Unexpected token \"…\", \"…\"... is not valid JSON");
  // Never a message, a turn's error, a tool's error, a bot's end user's words or a secret; the same answer over the
  // dashboard's route.
  const text = JSON.stringify(answer) + JSON.stringify(fortnight);
  for (const [what, secret] of Object.entries(SECRETS)) assert.ok(!text.includes(secret), `blockers leaked ${what}`);
  for (const words of [READER, "violative", "boom", "publish failed", "no chat", "team bug", "busy bug", "meet me"]) assert.ok(!text.includes(words), `blockers answered ${words}`);
  assert.deepEqual(await (await page("/api/ops/blockers?days=14", miguel)).json(), fortnight);
  assert.deepEqual(await (await page("/api/ops/blockers?days=14&parts=days", miguel)).json(), { days: fortnight.days });
});

test("triage: the agent's status, every problem with its issue and what it will do next, and the themes", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const result = await call(access_token, "triage");
  assert.ok(!result.isError, JSON.stringify(result));
  const answer = result.structuredContent;
  assert.deepEqual({ ...answer.summary, ticked_at: null }, {
    mode: "on", repo: "qaml-ai/camel-bots", digest: "recorded only", ticked_at: null, tick_failure: null, tick_failed_at: null, spend_day: null, breaker: "closed", open_issues: 2, issues: 3,
    pending: 1, dry_run_open: 0, labels_missing: [], thresholds: answer.summary.thresholds,
  });
  assert.equal(typeof answer.summary.thresholds.user_fault_bots, "number");
  // A problem with its issue (the title redacted), and one with none yet: the alarm, which will get one.
  const handler = answer.rows.find((row: any) => row.key === "bot_failures:handler");
  assert.deepEqual([handler.class, handler.open, handler.affected, handler.issue.number, handler.issue.state, handler.issue.url, handler.issue.labels],
    ["user_fault", 1, 1, 41, "open", "https://github.com/qaml-ai/camel-bots/issues/41", ["triage", "user-code"]]);
  assert.match(handler.issue.title, /^Bots fail in their handlers \(token \[[a-z ]+\]\)$/);
  assert.equal(typeof handler.next, "string");
  // When one of its occurrences was last seen: the dashboard's Last seen.
  assert.equal(typeof handler.last_seen, "string");
  assert.ok(Date.parse(handler.last_seen) >= Date.parse(handler.oldest_open), JSON.stringify(handler));
  const alarm = answer.rows.find((row: any) => row.key === "alarm:bots-5xx");
  assert.deepEqual([alarm.class, alarm.open, alarm.issue, alarm.next], ["platform_fault", 1, null, "upsert_issue: it has no issue yet"]);
  // The theme, with how many asked and what it waits for; the issue closed long ago is in neither list.
  const theme = answer.others.find((row: any) => row.key === "feature:dark-mode");
  assert.deepEqual([theme.requesters, theme.issue.number, theme.issue.title], [1, 42, "Dark mode for the dashboard"]);
  assert.match(theme.next, /^set_status/);
  assert.ok(![...answer.rows, ...answer.others].some((row: any) => row.key === "report:old-thing"));
  // Never a draft, a note or the record of writes.
  assert.deepEqual(Object.keys(answer).sort(), ["others", "rows", "summary"]);
});

test("triage_problem: one problem in full, by key or issue number, with what it came from", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const problem = async (key: string | number) => {
    const result = await call(access_token, "triage_problem", { key });
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent;
  };
  // A watcher problem: its issue as last written (secrets out), its occurrence, the finding, and mochi's failures.
  const handler = await problem("bot_failures:handler");
  assert.deepEqual([handler.key, handler.mode, handler.class, handler.check, handler.open, handler.occurrence_count], ["bot_failures:handler", "on", "user_fault", "bot_failures", 1, 1]);
  assert.deepEqual([handler.issue.number, handler.issue.url, handler.issue.state, handler.issue.labels], [41, "https://github.com/qaml-ai/camel-bots/issues/41", "open", ["triage", "user-code"]]);
  assert.ok(handler.issue.body.startsWith("Mochi throws a TypeError.\n\nOwner: "), handler.issue.body);
  assert.deepEqual(handler.occurrences.map((entry: any) => [entry.finding, entry.bot, entry.bot_name, entry.owner, entry.source, entry.drafted]),
    [["bot_failures:mochi", "b00000000000000e1", "mochi", EVE.id, "watcher", false]]);
  assert.deepEqual(handler.findings.map((entry: any) => [entry.key, entry.state, typeof entry.id]), [["bot_failures:mochi", "open", "number"]]);
  assert.ok(handler.errors.length > 0);
  assert.ok(handler.errors.every((entry: any) => entry.source === "handler" && entry.subject === "b00000000000000e1"), JSON.stringify(handler.errors));
  assert.equal(handler.error_hours, 24);
  assert.deepEqual(handler.reports, []);
  // The same by its issue's number, however it is written.
  for (const ref of [41, "41", "#41"]) assert.deepEqual({ ...await problem(ref), errors: null }, { ...handler, errors: null }, String(ref));

  // A theme: the reports of the people who asked, as the reports tool answers them (its summary redacted, never its details).
  const theme = await problem("#42");
  assert.deepEqual([theme.key, theme.class, theme.requesters, theme.issue.number, theme.issue.requesters, theme.occurrences, theme.findings, theme.errors],
    ["feature:dark-mode", "feature", 1, 42, 1, [], [], []]);
  const reports = (await call(access_token, "reports", { days: 30 })).structuredContent.rows;
  assert.deepEqual(theme.reports, reports.filter((report: any) => report.user_id === EVE.id));
  assert.deepEqual(theme.reports.map((report: any) => report.id), ["rpt_0123456789abcd"]);

  // A problem with no issue: the alarm, with its reason (redacted) and nothing to match in the errors.
  const alarm = await problem("alarm:bots-5xx");
  assert.deepEqual([alarm.issue, alarm.next, alarm.occurrences.length, alarm.findings, alarm.errors, alarm.error_hours], [null, "upsert_issue: it has no issue yet", 1, [], [], null]);
  assert.match(alarm.occurrences[0].detail.reason, /^Threshold crossed \(/);
  // An issue closed long ago, by its number: its record, with nothing due.
  const old = await problem(7);
  assert.deepEqual([old.key, old.issue.state, old.next, old.reports], ["report:old-thing", "closed", null, []]);

  // Nothing of the kind: an error that says so, here and over the dashboard's route (404).
  for (const key of ["nothing:here", "#999"]) assert.equal((await call(access_token, "triage_problem", { key })).isError, true, key);
  assert.equal((await page("/api/ops/triage_problem?key=%23999", miguel)).status, 404);
  assert.equal((await page("/api/ops/triage_problem?key=42", eve)).status, 403);
  const text = JSON.stringify([handler, theme, alarm, old]);
  for (const [what, secret] of Object.entries(SECRETS)) assert.ok(!text.includes(secret), `triage_problem leaked ${what}`);
});

test("the clients the dashboard's \"Use with your AI\" card offers register and get a code at their own callbacks", async () => {
  // Each client's documented callback (checked 2026-10-16): ChatGPT's per-app one (and its older shared one), Claude's,
  // Claude Code's loopback on a random port, Cursor's desktop loopback, web and app-scheme ones, and VS Code's loopback
  // and web ones.
  const callbacks = [
    "https://chatgpt.com/connector/oauth/abc123", "https://chatgpt.com/connector_platform_oauth_redirect",
    "https://claude.ai/api/mcp/auth_callback", "http://localhost:54321/callback",
    "http://localhost:8787/callback", "https://www.cursor.com/agents/mcp/oauth/callback", "cursor://anysphere.cursor-mcp/oauth/callback",
    "http://127.0.0.1:33418/", "https://vscode.dev/redirect",
  ];
  for (const callback of callbacks) {
    const registered = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      client_name: "A client", redirect_uris: [callback], token_endpoint_auth_method: "none",
    }) });
    assert.equal(registered.status, 201, callback);
    const query = new URLSearchParams({
      response_type: "code", client_id: (await registered.json()).client_id, redirect_uri: callback, scope: "ops", state: "s", resource: `${publicUrl}/ops/mcp`,
      code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"), code_challenge_method: "S256",
    });
    assert.equal((await fetch(`${base}/oauth/authorize?${query}`, { headers: { cookie: miguel } })).status, 200, callback);
    const allowed = await fetch(`${base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie: miguel, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: form({ ...Object.fromEntries(query), decision: "allow" }) });
    assert.equal(allowed.status, 302, callback);
    const [to, params] = allowed.headers.get("location")!.split("?");
    assert.equal(to, callback);
    assert.ok(new URLSearchParams(params).get("code"), callback);
  }
});

test("dms: what happened in DMs with camelBot, by UTC day and kind, oldest first, with each kind's total; every kind described", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const { tools } = JSON.parse((await rpc("/ops/mcp", access_token, "tools/list")).text).result;
  const tool = tools.find((entry: any) => entry.name === "dms");
  assert.deepEqual(tool.inputSchema.properties.days, { type: "integer", minimum: 1, maximum: 365, default: 30, description: tool.inputSchema.properties.days.description });
  for (const [kind, what] of Object.entries(DM_KINDS)) assert.ok(tool.description.includes(`${kind} (${what})`), kind);
  const month = (await call(access_token, "dms")).structuredContent;
  assert.deepEqual(month.rows, [
    { day: dayAgo(2), kind: "bot_reply", count: 4 },
    { day: dayAgo(0), kind: "skipped", count: 1 }, { day: dayAgo(0), kind: "to_bot_target", count: 1 }, { day: dayAgo(0), kind: "to_builder", count: 3 },
  ]);
  assert.deepEqual(month.totals, { bot_reply: 4, skipped: 1, to_bot_target: 1, to_builder: 3 });
  // Further back, the older day's; today's alone with one day.
  assert.equal((await call(access_token, "dms", { days: 60 })).structuredContent.totals.heard, 2);
  assert.deepEqual((await call(access_token, "dms", { days: 1 })).structuredContent.rows.map((row: any) => row.kind), ["skipped", "to_bot_target", "to_builder"]);
});

test("front_door_daily: the front door's views and sign-ins by UTC day and source, new visits' rate, and the day's direct sign-ups; POST /api/front-door counts them signed out", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  // Accounts made that UTC day outside the team (Miguel, and the operator-made pw_) by signing in with Discord (a
  // username), with no ref.
  const directSignups = async (daysAgo: number) => Number((await db.query(`
    select count(*) from users where (created_at at time zone 'UTC')::date = (now() at time zone 'utc')::date - $1::int
      and coalesce(signup_ref, '') = '' and username is not null and id <> $2 and id not like 'pw\\_%'`, [daysAgo, MIGUEL.id])).rows[0].count);
  const today = { direct_views: 10, direct_sign_ins: 3, ref_views: 4, ref_sign_ins: 2, referrer_views: 6, referrer_sign_ins: 1, retry_views: 2, retry_sign_ins: 2 };
  const month = (await call(access_token, "front_door_daily")).structuredContent;
  assert.deepEqual(month.rows, [
    { day: dayAgo(3), views: 5, sign_ins: 1, sign_in_rate: 0.2, direct_views: 5, direct_sign_ins: 1, ref_views: 0, ref_sign_ins: 0, referrer_views: 0, referrer_sign_ins: 0, retry_views: 0, retry_sign_ins: 0, direct_signups: await directSignups(3) },
    // New visits only: the retries are beside them, in no total.
    { day: dayAgo(0), views: 20, sign_ins: 6, sign_in_rate: 0.3, ...today, direct_signups: await directSignups(0) },
  ]);
  assert.deepEqual(month.totals, { views: 25, sign_ins: 7, sign_in_rate: 0.28, ...today, direct_views: 15, direct_sign_ins: 4, direct_signups: month.rows[0].direct_signups + month.rows[1].direct_signups });
  // Further back, the older day's (no sign-ins: a rate of 0); today's alone with one day.
  assert.equal((await call(access_token, "front_door_daily", { days: 60 })).structuredContent.rows[0].sign_in_rate, 0);
  assert.deepEqual((await call(access_token, "front_door_daily", { days: 1 })).structuredContent.rows.map((row: any) => row.day), [dayAgo(0)]);
  // An account made by DMing camelBot (no username, no ref: src/api/builder.ts discordUser) isn't a direct sign-up; one
  // made by signing in with Discord is.
  const signedUp = async () => (await call(access_token, "front_door_daily", { days: 1 })).structuredContent.rows[0].direct_signups as number;
  const before = await signedUp();
  await db.query("insert into users (id, name) values ('300000000000000091', 'Came by DM')");
  assert.equal(await signedUp(), before);
  await db.query("insert into users (id, name, username) values ('300000000000000092', 'Came to the page', 'page_person')");
  assert.equal(await signedUp(), before + 1);

  // Signed out, from the app's page: counted, and nothing about who sent it kept.
  const count = (body: unknown, headers: Record<string, string> = { "x-requested-with": "fetch", origin: publicUrl }) =>
    fetch(`${base}/api/front-door`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  assert.equal((await count({ event: "view", source: "direct" })).status, 204);
  assert.equal((await count({ event: "sign_in", source: "referrer" })).status, 204);
  const now = (await call(access_token, "front_door_daily", { days: 1 })).structuredContent.rows[0];
  assert.equal(now.direct_views, 11);
  assert.equal(now.referrer_sign_ins, 2);
  // Only the events and sources there are; and like every write, only from the app's own pages.
  for (const bad of [{ event: "click", source: "direct" }, { event: "view", source: "google" }, { event: "view" }]) {
    const refused = await count(bad);
    assert.equal(refused.status, 400, JSON.stringify(bad));
  }
  assert.equal((await count({ event: "view", source: "direct" }, {})).status, 403);
  assert.equal((await count({ event: "view", source: "direct" }, { "x-requested-with": "fetch", origin: "https://evil.example" })).status, 403);
  const directViews = async () => Number((await db.query("select count from front_door_days where day = (now() at time zone 'utc')::date and event = 'view' and source = 'direct'")).rows[0].count);
  assert.equal(await directViews(), 11);

  // One client (its address, as Cloudflare gives it) counts 10 a minute at most; another still counts.
  const from = (ip: string) => ({ "x-requested-with": "fetch", origin: publicUrl, "cf-connecting-ip": ip });
  for (let sent = 0; sent < 10; sent++) assert.equal((await count({ event: "view", source: "direct" }, from("203.0.113.77"))).status, 204, `${sent}`);
  const limited = await count({ event: "sign_in", source: "direct" }, from("203.0.113.77"));
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, "front_door_limited");
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal((await count({ event: "view", source: "direct" }, from("203.0.113.78"))).status, 204);
  assert.equal(await directViews(), 22);
});


test("fetch_hosts MCP and ops API show only outside accounts, counts and domains", async () => {
  const login = await connect(miguel, "/ops/mcp");
  const counts = new FetchHosts();
  counts.record("b00000000000000e1", "https://api.example.co.uk/private?key=hidden", { status: 403 });
  counts.record("b00000000000000e1", "https://www.example.co.uk/other", { status: 200, contentType: "text/html", accept: "application/json" });
  counts.record("b00000000000000a1", "https://team.example.com/", { status: 500 });
  await counts.flush(db);
  const result = await call(login.tokens.access_token, "fetch_hosts", { days: 7 });
  assert.equal(result.structuredContent.rows.length, 1);
  const [row] = result.structuredContent.rows;
  assert.equal(row.domain, "example.co.uk");
  assert.equal(row.bots, 1); assert.equal(row.owners, 1); assert.equal(row.calls, 2);
  assert.equal(row.auth, 1); assert.equal(row.auth_rate, 0.5);
  assert.equal(row.html_for_json, 1); assert.equal(row.html_for_json_rate, 0.5);
  assert.equal(row.failure_rate, 0.5);
  assert.doesNotMatch(JSON.stringify(result), /private|hidden|team.example|other/);
  const api = await page("/api/ops/fetch_hosts?days=7", miguel);
  assert.equal(api.status, 200);
  assert.deepEqual(await api.json(), result.structuredContent);
  const invalid = await call(login.tokens.access_token, "fetch_hosts", { days: 31 });
  assert.equal(invalid.isError, true);
});

test("test_servers: its schema, every kind, daily counts, distinct people and the optional team", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const { tools } = JSON.parse((await rpc("/ops/mcp", access_token, "tools/list")).text).result;
  const tool = tools.find((entry: any) => entry.name === "test_servers");
  assert.equal(tool.title, "Test channels that copy a server");
  assert.deepEqual(tool.inputSchema.properties.days, { type: "integer", minimum: 1, maximum: 365, default: 30, description: "How many UTC days, today's included (1 to 365; 30 by default)" });
  assert.deepEqual(tool.inputSchema.properties.team, {
    // As template_starts' team: the schema keeps no default past the string's transform (false when left out, below).
    anyOf: [{ type: "boolean" }, { type: "string", enum: ["true", "false"] }], description: "Include the team's accounts",
  });
  for (const [kind, what] of Object.entries(TEST_SERVER_KINDS)) assert.ok(tool.description.includes(`${kind} (${what})`), kind);
  const count = (n: number, person: number, builder: number, owners = 1, bots = 1) => ({ n, person, builder, owners, bots });
  const month = (await call(access_token, "test_servers")).structuredContent;
  assert.deepEqual(month, {
    rows: [
      { day: dayAgo(2), kind: "run_copy_auto", ...count(5, 2, 3) },
      { day: dayAgo(0), kind: "picker_opened", ...count(6, 0, 0) },
      { day: dayAgo(0), kind: "run_copy_auto", ...count(1, 1, 0) },
      { day: dayAgo(0), kind: "run_copy_picked", ...count(4, 4, 0) },
      { day: dayAgo(0), kind: "run_made_up", ...count(2, 2, 0) },
    ],
    totals: { picker_opened: count(6, 0, 0), run_copy_auto: count(6, 3, 3), run_copy_picked: count(4, 4, 0), run_made_up: count(2, 2, 0) },
    people: { rows: [{ day: dayAgo(2), on_copy: 1, on_made_up: 0, ran: 1 }, { day: dayAgo(0), on_copy: 1, on_made_up: 1, ran: 1 }], totals: { on_copy: 1, on_made_up: 1, ran: 1 } },
  });
  const team = (await call(access_token, "test_servers", { team: true })).structuredContent;
  assert.deepEqual(team.totals.run_copy_auto, count(15, 12, 3, 2, 2));
  assert.deepEqual(team.people.totals, { on_copy: 2, on_made_up: 1, ran: 2 });
  assert.deepEqual((await call(access_token, "test_servers", { team: "true" })).structuredContent, team);
  for (const team of [false, "false"]) assert.deepEqual((await call(access_token, "test_servers", { team })).structuredContent, month);
  const today = (await call(access_token, "test_servers", { days: 1 })).structuredContent;
  assert.equal(today.people.rows.length, 1);
  assert.deepEqual(today.totals.run_copy_auto, count(1, 1, 0));
  assert.equal((await call(access_token, "test_servers", { days: 60 })).structuredContent.totals.run_failed.n, 7);
  for (const days of [0, 366]) assert.equal((await call(access_token, "test_servers", { days })).isError, true);
});

test("transcripts use product links, audit the OAuth reader, and stay outside web/read-token tools", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const existing = camelRun.agent(userAgentKey(publicUrl, EVE.id))!;
  assert.ok(existing);
  const original = existing.history;
  existing.history = [
    { role: "user", timestamp: 1700000000000, content: "Please fix my bot; email user@example.com" },
    { role: "assistant", timestamp: 1700000001000, content: [{ type: "text", text: "I found the issue" }, { type: "thinking", thinking: "HIDDEN REASONING" }] },
    { role: "toolResult", toolName: "check_bot", isError: true, content: "HIDDEN TOOL RESULT" },
  ];
  await db.query("insert into bot_managers (bot, agent) values ('b00000000000000e1', $1) on conflict (bot) do update set agent = excluded.agent", [existing.id]);
  try {
    for (const [name, id] of [["builder_transcript", EVE.id], ["manager_transcript", "b00000000000000e1"]]) {
      const page = await call(access_token, name, { id, reason: "support regression", limit: 2 });
      assert.equal(page.isError, undefined, JSON.stringify(page));
      assert.deepEqual(page.structuredContent.rows.map((row: any) => row.index), [1, 2]);
      assert.ok(!JSON.stringify(page).includes("HIDDEN"));
      const older = await call(access_token, name, { id, reason: "support regression", cursor: page.structuredContent.next_cursor, limit: 2 });
      assert.equal(older.structuredContent.rows[0].text, "Please fix my bot; email [email removed]");
      assert.equal(older.structuredContent.next_cursor, null);
      assert.equal((await call(access_token, name, { id })).isError, true);
      assert.equal((await fetch(`${base}/api/ops/${name}`, { headers: { cookie: miguel } })).status, 404);
    }
    const { rows } = await db.query("select detail from ops_events where kind = 'ops_content_read' and detail->>'reason' = 'support regression'");
    assert.equal(rows.length, 4);
    assert.ok(rows.every(row => row.detail.by === MIGUEL.id && row.detail.via === "mcp"));
    assert.ok(!JSON.stringify(rows).includes("Please fix"));
    assert.equal((await call(access_token, "manager_transcript", { id: existing.id, reason: "test" })).isError, true);
  } finally { existing.history = original; await db.query("delete from bot_managers where bot = 'b00000000000000e1'"); }
});

test("credit-code MCP write uses the signed-in operator, never a dashboard or public-MCP route", async () => {
  const { access_token } = (await connect(miguel, "/ops/mcp")).tokens;
  const created = await call(access_token, "reward_code_new", { code: "ISOLATED_TEST", credits: 5, uses: 2, days: 1, reason: "isolated integration test" });
  assert.equal(created.isError, undefined, JSON.stringify(created));
  assert.equal(created.structuredContent.maximum_credits, "10");
  const { rows: [audit] } = await db.query("select detail from ops_events where kind='reward_code_created' and subject='ISOLATED_TEST'");
  assert.equal(audit.detail.by, MIGUEL.id);
  assert.equal(audit.detail.via, "mcp");
  assert.equal((await fetch(`${base}/api/ops/reward_code_new`, { headers: { cookie: miguel } })).status, 404);
  // The public resource must request its own scope; asking it for ops is refused before any code is issued.
  const mismatch = await fetch(`${base}/oauth/authorize?${authorize(randomBytes(32).toString("base64url"), "/mcp", "ops")}`, { headers: { cookie: miguel }, redirect: "manual" });
  assert.equal(mismatch.status, 302);
  assert.equal(new URL(mismatch.headers.get("location")!).searchParams.get("error"), "invalid_scope");
  const publicToken = (await connect(miguel, "/mcp", "bots")).tokens.access_token;
  const publicResult = JSON.parse((await rpc("/mcp", publicToken, "tools/call", { name: "reward_code_new", arguments: { code: "UNREACHABLE", credits: 5, uses: 1, days: 1, reason: "test" } })).text);
  assert.ok(publicResult.error || publicResult.result?.isError);
  assert.equal((await db.query("select count(*)::int as n from reward_codes where code='UNREACHABLE'")).rows[0].n, 0);
});
