// The read-only ops token (OPS_READ_TOKEN, src/ops/read-tokens.ts) on a real node: a bearer for GET /api/ops/:tool and
// nothing else. It answers what the team's web session there answers, and opens no other route: not the operator API
// (/ops/<command>, OPS_TOKEN's), not /ops/mcp or /mcp, not /api/me or any write. Each token is rate limited and logged by
// its id, never itself.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { redactSecrets, scrub } from "../src/ops/events.ts";
import { OPS_TOOL_NAMES } from "../src/ops/mcp.ts";
import { OpsReadTokens, READ_TOKEN_EXCLUDED, tokenId } from "../src/ops/read-tokens.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const MIGUEL = { id: "300000000000000021", username: "miguel", global_name: "Miguel", avatar: null };
const EVE = { id: "300000000000000022", username: "eve", global_name: "Eve", avatar: null };
const PEOPLE: Record<string, typeof MIGUEL> = { miguel: MIGUEL, eve: EVE };
const READ = randomBytes(32).toString("hex");
const ROTATED = randomBytes(32).toString("hex");
const LIMITED = randomBytes(32).toString("hex");
const OPERATOR = randomBytes(32).toString("hex");
// READ reads every tool in the first test and a few more after, within a minute: room for that, and for more tools.
const PER_MINUTE = 2 * OPS_TOOL_NAMES.length + 10;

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
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "ops-read-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  // A short token is left out (too easy to guess).
  ops: { watch: false, mcpUsers: [MIGUEL.id], token: OPERATOR, operator: tokenOperator(OPERATOR), readTokens: [READ, ROTATED, LIMITED, "short-token"], readTokensPerMinute: PER_MINUTE },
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
await db.query("insert into issue_reports (id, owner, kind, summary, details, context) values ('rpt_0123456789abcd', $1, 'bug', 'It broke', 'DETAILS', '{}')", [EVE.id]);

await db.query(`insert into bot_journey_accounts (user_id, account_ref, signup_at, analytics_consent, ads_consent, acquisition_known)
  values ($1, 'a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1', now(), 'granted', 'unknown', false)`, [EVE.id]);
const queryOf = (name: string) => name === "journey_account" ? `?account=${EVE.id}` : "";

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });
/** The `ops_read_token` lines logged while `run` runs. */
const logged = async <T>(run: () => Promise<T>): Promise<{ result: T; lines: any[]; raw: string }> => {
  const original = console.log;
  const raw: string[] = [];
  console.log = (...args: unknown[]) => { raw.push(args.map(String).join(" ")); };
  try {
    const result = await run();
    return { result, raw: raw.join("\n"), lines: raw.flatMap(line => { try { const value = JSON.parse(line); return value?.type === "ops_read_token" ? [value] : []; } catch { return []; } }) };
  } finally {
    console.log = original;
  }
};

test("a read token answers every tool, the same rows as the team's session, and its arguments' limits; never spend, purchases, money, blockers or triage", async () => {
  // What each person and bot cost, what we sold, who got stuck, and the triage agent's issues and who asked for them,
  // are the team's alone: a read token is refused them, whatever it asks.
  assert.deepEqual([...READ_TOKEN_EXCLUDED], ["spend", "purchases", "money", "referrals", "rewards", "creators", "blockers", "triage", "triage_problem"]);
  for (const name of READ_TOKEN_EXCLUDED) {
    for (const query of ["", "?days=7", "?team=true", "?key=42"]) {
      const refused = await get(`/api/ops/${name}${query}`, bearer(READ));
      assert.equal(refused.status, 403, name);
      const body = await refused.json();
      assert.deepEqual(Object.keys(body), ["error"]);
      assert.equal(body.error.code, "not_for_read_token");
    }
    // The team's session still reads it (the triage agent is off on this node: triage says so, triage_problem is a 404).
    const viaSession = await get(`/api/ops/${name}${name === "triage_problem" ? "?key=42" : ""}`, { cookie: miguel });
    assert.equal(viaSession.status, name === "triage_problem" ? 404 : 200, name);
    if (name === "triage") assert.equal((await viaSession.json()).summary.mode, "off_on_this_node");
    if (name === "triage_problem") assert.equal((await viaSession.json()).error.code, "triage_off");
  }
  for (const name of OPS_TOOL_NAMES.filter(tool => !READ_TOKEN_EXCLUDED.includes(tool))) {
    // The session first: its first request marks the user seen.
    const viaSession = await (await get(`/api/ops/${name}${queryOf(name)}`, { cookie: miguel })).json();
    const viaToken = await get(`/api/ops/${name}${queryOf(name)}`, bearer(READ));
    assert.equal(viaToken.status, 200, name);
    assert.equal(viaToken.headers.get("cache-control"), "no-store");
    assert.equal(viaToken.headers.get("access-control-allow-origin"), null);
    const rows = await viaToken.json();
    // health's rows carry live times; the rest match the session's exactly.
    if (name !== "health") assert.deepEqual(rows, viaSession, name);
  }
  // The rotated-in token works the same, alongside.
  assert.equal((await get("/api/ops/reports?days=30", bearer(ROTATED))).status, 200);
  assert.equal((await get("/api/ops/errors?hours=721", bearer(READ))).status, 400);
  assert.equal((await get("/api/ops/nope", bearer(READ))).status, 404);
  const reports = (await (await get("/api/ops/reports", bearer(READ))).json()).rows;
  assert.deepEqual(reports.map((entry: any) => [entry.id, entry.summary]), [["rpt_0123456789abcd", "It broke"]]);
  assert.ok(!JSON.stringify(reports).includes("DETAILS"));
});

test("without a valid token: 401; a session that isn't the team's still 403s", async () => {
  for (const name of OPS_TOOL_NAMES) {
    const none = await get(`/api/ops/${name}`);
    assert.equal(none.status, 401, name);
    assert.equal((await none.json()).error.code, "unauthenticated");
    assert.equal((await get(`/api/ops/${name}`, { cookie: eve })).status, 403, name);
  }
  // A wrong, short, half, longer, unprefixed, or operator token: 401 invalid_token, even beside a team session.
  const wrong = [randomBytes(32).toString("hex"), "short-token", READ.slice(0, 32), `${READ}0`, READ.toUpperCase(), OPERATOR, ""];
  for (const token of wrong) {
    const response = await get("/api/ops/users", bearer(token));
    assert.equal(response.status, 401, token.slice(0, 4));
    assert.equal((await response.json()).error.code, "invalid_token");
  }
  for (const header of [READ, `Basic ${READ}`, `Bearer  ${READ}`, `bearer${READ}`]) {
    assert.equal((await get("/api/ops/users", { authorization: header })).status, 401, header.slice(0, 8));
  }
  assert.equal((await get("/api/ops/users", { ...bearer(randomBytes(32).toString("hex")), cookie: miguel })).status, 401);
  // A read token on an outsider's session: the token's rows, nothing of hers.
  assert.equal((await get("/api/ops/users", { ...bearer(READ), cookie: eve })).status, 200);
});

test("a read token opens no other route", async () => {
  const headers = bearer(READ);
  for (const tool of ["builder_transcript", "manager_transcript", "reward_code_new", "dm_pause", "dm_resume"]) {
    assert.equal((await get(`/api/ops/${tool}?id=${EVE.id}&reason=support`, headers)).status, 404, tool);
  }
  // The operator API is OPS_TOKEN's alone: its reads, its message content and its one write.
  for (const path of ["/ops/creators", "/ops/rewards", "/ops/referrals", "/ops/users", "/ops/errors", "/ops/reports", "/ops/health", `/ops/builder/${EVE.id}?content=1`, "/ops/bots/mochi"]) {
    assert.equal((await get(path, headers)).status, 401, path);
    assert.equal((await get(path, bearer(OPERATOR))).status === 401, false, `${path} with OPS_TOKEN`);
  }
  const reply = await fetch(`${base}/ops/reply`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ to: "rpt_0123456789abcd", text: "hi", author: "bot" }) });
  assert.equal(reply.status, 401);
  assert.equal((await db.query("select count(*)::int as n from team_messages")).rows[0].n, 0);
  // The MCP endpoints take their own OAuth tokens only.
  for (const path of ["/ops/mcp", "/mcp"]) {
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(response.status, 401, path);
  }
  // The web API's other routes see no session: 401.
  for (const path of ["/api/me", "/api/bots", "/api/guilds", "/api/ideas/x"]) assert.equal((await get(path, headers)).status, 401, path);
  const write = await fetch(`${base}/api/bots`, { method: "POST", headers: { ...headers, "content-type": "application/json", "x-requested-with": "fetch", origin: publicUrl }, body: JSON.stringify({ name: "x" }) });
  assert.equal(write.status, 401);
  assert.equal((await db.query("select count(*)::int as n from app_bots")).rows[0].n, 0);
  // And only GET on the tools.
  const post = await fetch(`${base}/api/ops/users`, { method: "POST", headers: { ...headers, "x-requested-with": "fetch", origin: publicUrl } });
  assert.equal(post.status, 405);
});

test("each use is logged by the token's id, route, status and time; never the token", async () => {
  const { lines, raw } = await logged(async () => {
    await get("/api/ops/health", bearer(READ));
    await get("/api/ops/nope", bearer(ROTATED));
    await get("/api/ops/users", bearer(`x${READ}`));
    await get("/api/ops/spend", bearer(READ));
    await get("/api/ops/users", { cookie: miguel });
    await get("/api/ops/daily?days=invalid", { cookie: miguel });
    await get("/api/ops/users", { cookie: eve });
    await get("/api/ops/users");
  });
  const expected = createHash("sha256").update(READ).digest("hex").slice(0, 6);
  assert.equal(tokenId(READ), expected);
  assert.deepEqual(lines.map(line => [line.token, line.route, line.status]), [
    [expected, "/api/ops/health", 200], [tokenId(ROTATED), "/api/ops/nope", 404], [null, "/api/ops/users", 401], [expected, "/api/ops/spend", 403],
  ]);
  assert.ok(lines.every(line => typeof line.ms === "number" && line.ms >= 0));
  const timings = raw.split("\n").flatMap(line => {
    try { const value = JSON.parse(line); return value.type === "ops_tool" ? [value] : []; } catch { return []; }
  });
  assert.deepEqual(timings.map(line => [line.tool, line.status]), [
    ["health", 200], ["nope", 404], ["users", 401], ["spend", 403], ["users", 200],
    ["daily", 400], ["users", 403], ["users", 401],
  ]);
  assert.ok(timings.every(line => typeof line.ms === "number" && line.ms >= 0));
  for (const token of [READ, ROTATED]) assert.ok(!raw.includes(token));
});

test("each token is rate limited on its own", async () => {
  // Within 2 × PER_MINUTE + 1 requests one is refused, even if a minute turns over once on the way.
  let refused: Response | null = null;
  for (let sent = 0; sent <= 2 * PER_MINUTE && !refused; sent++) {
    const response = await get("/api/ops/findings", bearer(LIMITED));
    if (response.status === 429) refused = response;
    else assert.equal(response.status, 200);
  }
  assert.ok(refused, "never limited");
  assert.equal((await refused.json()).error.code, "rate_limited");
  const retry = Number(refused.headers.get("retry-after"));
  assert.ok(retry >= 1 && retry <= 60, String(retry));
  // The other tokens and the team's session are untouched.
  assert.equal((await get("/api/ops/findings", bearer(ROTATED))).status, 200);
  assert.equal((await get("/api/ops/findings", { cookie: miguel })).status, 200);
});

test("OpsReadTokens: off without tokens, short ones left out, every token compared", () => {
  assert.equal(OpsReadTokens.from(undefined), null);
  assert.equal(OpsReadTokens.from([]), null);
  assert.equal(OpsReadTokens.from(["too-short"]), null);
  const tokens = OpsReadTokens.from([READ, ROTATED], 2)!;
  assert.equal(tokens.reader(`Bearer ${READ}`), tokenId(READ));
  assert.equal(tokens.reader(`Bearer ${ROTATED}`), tokenId(ROTATED));
  for (const header of [null, "", "Bearer ", `Bearer ${READ.slice(1)}`, `Bearer ${READ} `, `Token ${READ}`]) assert.equal(tokens.reader(header), null, String(header));
  assert.deepEqual([tokens.take("a"), tokens.take("a"), tokens.take("a"), tokens.take("b")], [true, true, false, true]);
});

test("redactSecrets and scrub: emails, keys, bearer tokens, JWTs and URL credentials", () => {
  const discordToken = "MTIzNDU2Nzg5MDEyMzQ1Njc4.GhIjKl.abcdefghijklmnopqrstuvwxyz0123456789AB";
  const cases: Array<[string, string]> = [
    ["mail eve.x+1@mail.example.co.uk now", "mail [email removed] now"],
    ["Authorization: Bearer abcdefghijkl0123", "Authorization: Bearer [removed]"],
    ["Bot " + discordToken, "Bot [token removed]"],
    [discordToken, "[token removed]"],
    ["redis://user:hunter22@cache:6379/0", "redis://[credentials removed]@cache:6379/0"],
    ["key sk-ant-api03-abcdefghijklmnop1234 used", "key [key removed] used"],
    ["ghp_ABCDEFGHIJKLMNOPQRST0123 and AKIAABCDEFGHIJKLMNOP", "[key removed] and [key removed]"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", "jwt [token removed]"],
    ["password=hunter22! api_key: 'abcdefgh'", "password=[removed] api_key: '[removed]'"],
    ["TypeError: cannot read 'x' of undefined at line 12", "TypeError: cannot read 'x' of undefined at line 12"],
  ];
  for (const [text, expected] of cases) assert.equal(redactSecrets(text), expected, text);
  // Redacted before it's cut, so no secret is left half cut at the end.
  assert.equal(scrub(`${"x".repeat(10)} someone@example.com`, 15), "xxxxxxxxxx [ema…");
  assert.equal(scrub(new Error("failed\nfor someone@example.com")), "failed for [email removed]");
  // A long stack is read only as far as it's kept.
  const started = Date.now();
  assert.equal(scrub(`${"a.".repeat(500_000)}@x`, 20), `${"a.".repeat(10)}…`);
  assert.ok(Date.now() - started < 500);
});
