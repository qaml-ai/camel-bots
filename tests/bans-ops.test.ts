// The team's bans (src/app/bans.ts) end to end on Postgres, with Discord and the other services faked at Bans' deps:
// banning and unbanning accounts and bots, a Discord id with no account yet, retries of failed steps, the history; the
// operator API's routes (src/ops/api.ts POST /ops/ban, /ops/unban, GET /ops/bans); and the ops MCP's `ban` tool, gated as
// reward_code_new is (src/ops/mcp.ts). Every id here is made up, in a fresh disposable schema.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { OAuth } from "../src/api/oauth.ts";
import { Bans, accountBanned, botBanned, type BansDeps } from "../src/app/bans.ts";
import { opsHandler } from "../src/ops/api.ts";
import { createOpsMcp } from "../src/ops/mcp.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const { pool } = await testDatabase();
const db = pool();

const SPAMMER = "300000000000000001", FRIEND = "300000000000000002", NOBODY = "300000000000000003";
const OPERATOR = "770000000000000001", READER = "770000000000000002";

/** What Bans asked the fakes to do, and a server whose unbind fails once. */
const calls: string[] = [];
let failUnbind = new Set<string>();
const deps: BansDeps = {
  db,
  publicLinkOff: async (bot, reason) => { calls.push(`public_off:${bot}:${reason}`); },
  unbindServer: async (bot, guild) => {
    if (failUnbind.has(guild)) { failUnbind.delete(guild); throw new Error(`Discord said no for ${guild}`); }
    calls.push(`unbind:${bot}:${guild}`);
    await db.query("delete from discord_bindings where bot = $1 and guild = $2", [bot, guild]);
  },
  leaveVoice: async (bot, guild) => { calls.push(`voice:${bot}:${guild}`); },
  removeEditor: async (bot, person) => { calls.push(`editor:${bot}:${person}`); await db.query("delete from bot_collaborators where bot = $1 and person = $2", [bot, person]); },
  removeCreator: async (user, reason, author) => { calls.push(`creator:${user}:${reason}:${author}`); await db.query("update creators set status = 'removed' where user_id = $1", [user]); },
  stopBuilder: async user => { calls.push(`builder:${user}`); },
};
const bans = new Bans(deps);

async function user(id: string, name: string) {
  await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
}
async function bot(id: string, name: string, owner: string, guilds: string[] = []) {
  await db.query("insert into discord_bots (bot, name) values ($1, $2)", [id, name]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, owner]);
  for (const guild of guilds) await db.query("insert into discord_bindings (guild, bot) values ($1, $2)", [guild, id]);
}
const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
const count = async (sql: string, params: unknown[] = []) => Number((await one(sql, params)).n);

test("banning an account: its sessions, grants, bots, editor places, creator membership and referral code; unbanning undoes what the ban did", async () => {
  await user(SPAMMER, "Spammer");
  await user(FRIEND, "Friend");
  await db.query("insert into sessions (id, user_id, discord_tokens, expires_at) values ('s1', $1, null, now() + interval '1 day'), ('s2', $1, null, now() + interval '1 day')", [SPAMMER]);
  await db.query("insert into mcp_grants (id, owner, client_id, client_name) values ('g1', $1, 'c1', 'ChatGPT')", [SPAMMER]);
  await db.query("insert into mcp_tokens (sha256, kind, grant_id, expires_at) values ('t1', 'access', 'g1', now() + interval '1 hour')");
  await db.query("insert into referral_codes (user_id, code) values ($1, 'SPAMREF')", [SPAMMER]);
  await db.query("insert into creators (user_id, status, code, social_url, video_url, disclosure_agreed_at) values ($1, 'approved', 'SPAMCREATOR', 'https://example.com', 'https://example.com/v', now())", [SPAMMER]);
  // Two bots of the spammer's (one in two servers, one banned on its own first), and the friend's shared bot it edits.
  await bot("b00000000000000s1", "invites", SPAMMER, ["900000000000000001", "900000000000000002"]);
  await bot("b00000000000000s2", "kicker", SPAMMER, ["900000000000000003"]);
  await bot("b00000000000000f1", "friendly", FRIEND);
  await db.query("insert into bot_shares (bot) values ('b00000000000000f1')");
  await db.query("insert into bot_collaborators (bot, person) values ('b00000000000000f1', $1)", [SPAMMER]);

  const direct = await bans.banBot("b00000000000000s2", { by: OPERATOR, via: "ops-mcp", reason: "kicked members" });
  assert.deepEqual([direct.already, direct.servers, direct.publicLink, direct.problems], [false, ["900000000000000003"], "off", []]);
  assert.equal(await botBanned(db, "b00000000000000s2"), true);

  calls.length = 0;
  failUnbind = new Set(["900000000000000002"]);
  const banned = await bans.banUser(SPAMMER, { by: "operator", via: "ops-api", reason: "DM invite spam" });
  assert.deepEqual([banned.exists, banned.already, banned.sessions, banned.grants, banned.editorOf, banned.creator], [true, false, 2, 1, ["b00000000000000f1"], "removed"]);
  assert.deepEqual(banned.bots.map(entry => [entry.bot, entry.already]), [["b00000000000000s1", false], ["b00000000000000s2", true]]);
  // One server's unbind failed: the ban holds, and the problem says which.
  assert.deepEqual(banned.problems.map(problem => [problem.step, problem.target]), [["unbind", "900000000000000002"]]);
  assert.deepEqual(banned.bots[0].servers, ["900000000000000001"]);
  assert.ok(calls.includes(`builder:${SPAMMER}`) && calls.includes(`editor:b00000000000000f1:${SPAMMER}`) && calls.includes(`creator:${SPAMMER}:DM invite spam:operator`));
  assert.equal(await count("select count(*) as n from sessions where user_id = $1", [SPAMMER]), 0);
  assert.equal(await count("select count(*) as n from mcp_grants where owner = $1", [SPAMMER]), 0);
  assert.equal(await count("select count(*) as n from mcp_tokens where grant_id = 'g1'"), 0);
  const row = await one("select banned_at, ban_reason, banned_by, rewards_blocked_at from users where id = $1", [SPAMMER]);
  assert.ok(row.banned_at);
  assert.deepEqual([row.ban_reason, row.banned_by, row.rewards_blocked_at?.getTime()], ["DM invite spam", "operator", row.banned_at.getTime()]);
  assert.ok((await one("select disabled_at from referral_codes where user_id = $1", [SPAMMER])).disabled_at);
  assert.equal((await one("select status from creators where user_id = $1", [SPAMMER])).status, "removed");
  assert.equal(await accountBanned(db, SPAMMER), true);
  for (const id of ["b00000000000000s1", "b00000000000000s2"]) {
    assert.deepEqual(await one("select paused, banned_at is not null as banned from app_bots where bot = $1", [id]), { paused: true, banned: true }, id);
  }
  // The bot banned with the account says so; the one banned on its own keeps its own row.
  assert.equal((await one("select account from bans where kind = 'bot' and target = 'b00000000000000s1' order by id desc limit 1")).account, SPAMMER);
  assert.equal((await one("select account from bans where kind = 'bot' and target = 'b00000000000000s2' order by id desc limit 1")).account, null);
  assert.deepEqual((await db.query("select kind from bot_changes where bot = 'b00000000000000s1' order by id")).rows.map(entry => entry.kind), ["banned", "channel_removed"]);

  // Banning again retries what failed, and adds no ban to the history.
  const bansBefore = await count("select count(*) as n from bans");
  const retried = await bans.banUser(SPAMMER, { by: "operator", via: "ops-api", reason: "retry" });
  assert.deepEqual([retried.already, retried.problems], [true, []]);
  assert.deepEqual(retried.bots[0].servers, ["900000000000000002"]);
  assert.equal(await count("select count(*) as n from discord_bindings where bot in ('b00000000000000s1', 'b00000000000000s2')"), 0);
  assert.equal(await count("select count(*) as n from bans"), bansBefore);
  assert.equal((await one("select ban_reason from users where id = $1", [SPAMMER])).ban_reason, "DM invite spam");

  const listed = await bans.list();
  assert.deepEqual(listed.users.map(entry => [entry.id, entry.exists]), [[SPAMMER, true]]);
  assert.deepEqual(listed.bots.map(entry => entry.bot).sort(), ["b00000000000000s1", "b00000000000000s2"]);

  const unbanned = await bans.unbanUser(SPAMMER, { by: "operator", via: "ops-api", reason: "appeal" });
  assert.deepEqual([unbanned.unbanned, unbanned.bots], [true, ["b00000000000000s1"]]);
  assert.deepEqual(await one("select banned_at, ban_reason, rewards_blocked_at from users where id = $1", [SPAMMER]), { banned_at: null, ban_reason: null, rewards_blocked_at: null });
  assert.equal((await one("select disabled_at from referral_codes where user_id = $1", [SPAMMER])).disabled_at, null);
  assert.equal(await accountBanned(db, SPAMMER), false);
  // Both stay paused; the one banned on its own stays banned. Creator membership and editor places don't come back.
  assert.deepEqual(await one("select paused, banned_at from app_bots where bot = 'b00000000000000s1'"), { paused: true, banned_at: null });
  assert.deepEqual(await one("select paused, banned_at is not null as banned from app_bots where bot = 'b00000000000000s2'"), { paused: true, banned: true });
  assert.equal((await one("select status from creators where user_id = $1", [SPAMMER])).status, "removed");
  assert.equal(await count("select count(*) as n from bot_collaborators where person = $1", [SPAMMER]), 0);
  // Unbanning again changes nothing.
  assert.deepEqual(await bans.unbanUser(SPAMMER, { by: "operator", via: "ops-api" }), { user: SPAMMER, unbanned: false, bots: [] });

  // The history stays: every ban and unban, oldest first here.
  const history = (await db.query("select kind, target, action, by, via, account from bans where target in ($1, 'b00000000000000s1', 'b00000000000000s2') order by id", [SPAMMER])).rows;
  assert.deepEqual(history.map(entry => [entry.kind, entry.target, entry.action, entry.account]), [
    ["bot", "b00000000000000s2", "ban", null], ["user", SPAMMER, "ban", null], ["bot", "b00000000000000s1", "ban", SPAMMER],
    ["user", SPAMMER, "unban", null], ["bot", "b00000000000000s1", "unban", SPAMMER],
  ]);
  assert.deepEqual((await bans.list()).history.slice(0, 2).map(entry => [entry.target, entry.action]), [["b00000000000000s1", "unban"], [SPAMMER, "unban"]]);
});

test("rewards and a referral code turned off before the ban stay off after the unban", async () => {
  const id = "300000000000000011";
  await user(id, "Blocked first");
  await db.query("update users set rewards_blocked_at = now() - interval '1 day' where id = $1", [id]);
  await db.query("insert into referral_codes (user_id, code, disabled_at) values ($1, 'BLOCKEDREF', now() - interval '1 day')", [id]);
  await bans.banUser(id, { by: "operator", via: "ops-api" });
  await bans.unbanUser(id, { by: "operator", via: "ops-api" });
  assert.ok((await one("select rewards_blocked_at from users where id = $1", [id])).rewards_blocked_at);
  assert.ok((await one("select disabled_at from referral_codes where user_id = $1", [id])).disabled_at);
});

test("a Discord id with no account yet: banned before the account is made, listed, and unbanned", async () => {
  const banned = await bans.banUser(NOBODY, { by: OPERATOR, via: "ops-mcp", reason: "alt account" });
  assert.deepEqual([banned.exists, banned.already, banned.sessions, banned.grants, banned.bots, banned.problems], [false, false, 0, 0, [], []]);
  assert.equal(await accountBanned(db, NOBODY), true);
  assert.equal(await count("select count(*) as n from users where id = $1", [NOBODY]), 0);
  const listed = (await bans.list()).users.find(entry => entry.id === NOBODY);
  assert.deepEqual([listed?.exists, listed?.name, listed?.ban_reason, listed?.banned_by], [false, null, "alt account", OPERATOR]);
  assert.equal((await bans.banUser(NOBODY, { by: OPERATOR, via: "ops-mcp" })).already, true);
  // Only a Discord id can be banned without an account.
  await assert.rejects(bans.banUser("pw_nobody", { by: "operator", via: "ops-api" }), /No account pw_nobody/);
  assert.deepEqual(await bans.unbanUser(NOBODY, { by: OPERATOR, via: "ops-mcp" }), { user: NOBODY, unbanned: true, bots: [] });
  assert.equal(await accountBanned(db, NOBODY), false);
  assert.equal((await bans.list()).users.some(entry => entry.id === NOBODY), false);
  await assert.rejects(bans.unbanUser(NOBODY, { by: OPERATOR, via: "ops-mcp" }), /No banned account/);
});

test("the operator API: the operator token, ban and unban by id or name, the list, and 503 without bans", async () => {
  const token = "ops-test-token-for-bans";
  const handle = opsHandler({ db, token: token, operator: tokenOperator(token), bans });
  const call = (method: string, path: string, body?: unknown, auth = `Bearer ${token}`) => handle(new Request(`https://bots.example/ops/${path}`, {
    method, headers: { authorization: auth, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  })).then(async response => ({ status: response!.status, body: await response!.json() }));
  await user("300000000000000021", "Api Owner");
  await bot("b00000000000000a1", "apibot", "300000000000000021", ["900000000000000021"]);
  await bot("b00000000000000a2", "twin", "300000000000000021");
  await bot("b00000000000000a3", "twin", "300000000000000021");

  for (const [method, path] of [["POST", "ban"], ["POST", "unban"], ["GET", "bans"]]) {
    const body = method === "GET" ? undefined : { kind: "bot", id: "apibot" };
    assert.equal((await call(method, path, body, "Bearer wrong")).status, 401, path);
    assert.equal((await call(method, path, body, "")).status, 401, path);
  }
  assert.equal(await botBanned(db, "b00000000000000a1"), false);

  assert.equal((await call("POST", "ban", { kind: "server", id: "apibot" })).status, 400);
  assert.equal((await call("POST", "ban", { kind: "bot" })).status, 400);
  assert.equal((await call("POST", "ban", { kind: "bot", id: "apibot", reason: 5 })).status, 400);
  assert.equal((await call("GET", "ban")).status, 405);
  assert.equal((await call("POST", "ban", { kind: "bot", id: "nobot" })).status, 404);
  const twins = await call("POST", "ban", { kind: "bot", id: "twin" });
  assert.equal(twins.status, 409);
  assert.deepEqual(twins.body.matches.sort(), ["b00000000000000a2", "b00000000000000a3"]);

  const botBan = await call("POST", "ban", { kind: "bot", id: "@apibot", reason: "spam" });
  assert.equal(botBan.status, 200, JSON.stringify(botBan.body));
  assert.deepEqual([botBan.body.bot, botBan.body.already, botBan.body.servers, botBan.body.publicLink], ["b00000000000000a1", false, ["900000000000000021"], "off"]);
  assert.deepEqual(await one("select by, via, reason from bans where target = 'b00000000000000a1'"), { by: "operator", via: "ops-api", reason: "spam" });

  // An account by its name, and a Discord id with no account.
  const byName = await call("POST", "ban", { kind: "user", id: "api owner" });
  assert.equal(byName.status, 200, JSON.stringify(byName.body));
  assert.deepEqual([byName.body.user, byName.body.exists, byName.body.bots.length], ["300000000000000021", true, 3]);
  const pending = await call("POST", "ban", { kind: "user", id: "300000000000000029", reason: "alt" });
  assert.deepEqual([pending.status, pending.body.exists], [200, false]);
  assert.equal((await call("POST", "ban", { kind: "user", id: "no such person" })).status, 404);

  const listed = await call("GET", "bans?limit=5");
  assert.equal(listed.status, 200);
  assert.ok(listed.body.users.some((entry: any) => entry.id === "300000000000000029" && entry.exists === false));
  assert.ok(listed.body.bots.some((entry: any) => entry.bot === "b00000000000000a1"));
  assert.equal(listed.body.history.length, 5);
  assert.equal((await call("GET", "bans?limit=0")).status, 400);

  const botUnban = await call("POST", "unban", { kind: "bot", id: "b00000000000000a1" });
  assert.deepEqual(botUnban.body, { bot: "b00000000000000a1", unbanned: true });
  assert.deepEqual(await one("select paused, banned_at from app_bots where bot = 'b00000000000000a1'"), { paused: true, banned_at: null });
  const userUnban = await call("POST", "unban", { kind: "user", id: "300000000000000021" });
  assert.deepEqual([userUnban.body.unbanned, userUnban.body.bots.sort()], [true, ["b00000000000000a2", "b00000000000000a3"]]);
  assert.equal((await call("POST", "unban", { kind: "user", id: "300000000000000028" })).status, 404);

  // Other POSTs are still refused, naming the ban routes; without bans, 503.
  const readOnly = await call("POST", "users", {});
  assert.equal(readOnly.status, 405);
  assert.match(readOnly.body.error, /\/ops\/ban, \/ops\/unban/);
  const off = opsHandler({ db, token: token, operator: tokenOperator(token) });
  const unavailable = await off(new Request("https://bots.example/ops/ban", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ kind: "bot", id: "apibot" }) }));
  assert.deepEqual([unavailable!.status, await unavailable!.json()], [503, { error: "bans unavailable" }]);
});

test("the ops MCP's ban tool: only the operators reward_code_new is for, a reason required, audited with who", async () => {
  let who: string | undefined = OPERATOR;
  const oauth = {
    authenticate: async (header: string | null, resource: string) => header === "Bearer ops-oauth" && resource === "ops" && who ? { owner: who } : undefined,
    opsUser: (id: string) => [OPERATOR, READER].includes(id), reached: () => "https://bots.example",
  } as unknown as OAuth;
  const config = { db, oauth, team: [OPERATOR, READER], codeUsers: [OPERATOR], bans, node: "bans-test" };
  const handle = createOpsMcp(config);
  const rpc = async (method: string, params: object, handler = handle) => {
    const response = await handler(new Request("https://bots.example/ops/mcp", { method: "POST", headers: { authorization: "Bearer ops-oauth", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
    return { status: response.status, body: await response.json() };
  };
  const ban = (args: object, handler = handle) => rpc("tools/call", { name: "ban", arguments: args }, handler);
  await user("300000000000000031", "Mcp Owner");
  await bot("b00000000000000m1", "mcpbot", "300000000000000031");

  const { tools } = (await rpc("tools/list", {})).body.result;
  const tool = tools.find((entry: any) => entry.name === "ban");
  assert.ok(tool.description.startsWith("WRITE:"));
  assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint], [false, true]);
  assert.deepEqual(tool.inputSchema.required.sort(), ["action", "id", "reason", "target"]);
  assert.equal((await rpc("tools/list", {}, createOpsMcp({ ...config, bans: undefined }))).body.result.tools.some((entry: any) => entry.name === "ban"), false);
  const bansBefore = await count("select count(*) as n from bans");

  // Outside the team: no tool at all. In the team but not allowed: refused. No reason: refused. Nothing changes.
  who = "300000000000000099";
  assert.equal((await ban({ target: "bot", id: "mcpbot", action: "ban", reason: "spam" })).status, 403);
  who = READER;
  const refused = (await ban({ target: "bot", id: "mcpbot", action: "ban", reason: "spam" })).body.result;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /OPS_MCP_CODE_USERS/);
  who = OPERATOR;
  for (const args of [{ target: "bot", id: "mcpbot", action: "ban" }, { target: "bot", id: "mcpbot", action: "ban", reason: "  " }, { target: "bot", id: "mcpbot", action: "ban", reason: "x", by: READER }]) {
    assert.equal((await ban(args)).body.result.isError, true, JSON.stringify(args));
  }
  for (const handler of [createOpsMcp({ ...config, codeUsers: [] }), createOpsMcp({ ...config, team: [READER] })]) {
    assert.equal((await ban({ target: "bot", id: "mcpbot", action: "ban", reason: "spam" }, handler)).body.result.isError, true);
  }
  assert.equal(await botBanned(db, "b00000000000000m1"), false);
  assert.equal(await count("select count(*) as n from bans"), bansBefore);

  const done = (await ban({ target: "bot", id: "mcpbot", action: "ban", reason: "DM invite spam" })).body.result;
  assert.equal(done.isError, undefined, JSON.stringify(done));
  assert.deepEqual([done.structuredContent.target, done.structuredContent.action, done.structuredContent.bot], ["bot", "ban", "b00000000000000m1"]);
  assert.deepEqual(await one("select by, via, reason from bans where target = 'b00000000000000m1'"), { by: OPERATOR, via: "ops-mcp", reason: "DM invite spam" });
  const audit = await one("select subject, detail from ops_events where kind = 'ops_ban' and subject = 'mcpbot' order by id desc limit 1");
  assert.deepEqual([audit.detail.by, audit.detail.via, audit.detail.action, audit.detail.reason, audit.detail.outcome, audit.detail.resolved],
    [OPERATOR, "mcp", "ban", "DM invite spam", "ok", "b00000000000000m1"]);

  const account = (await ban({ target: "user", id: "300000000000000031", action: "ban", reason: "owner of the spam bot" })).body.result.structuredContent;
  assert.deepEqual([account.user, account.bots.map((entry: any) => [entry.bot, entry.already])], ["300000000000000031", [["b00000000000000m1", true]]]);
  const lifted = (await ban({ target: "user", id: "300000000000000031", action: "unban", reason: "appeal accepted" })).body.result.structuredContent;
  // The bot was banned on its own first, so it stays banned.
  assert.deepEqual([lifted.unbanned, lifted.bots], [true, []]);
  const failed = (await ban({ target: "user", id: "nobody by that name", action: "ban", reason: "spam" })).body.result;
  assert.equal(failed.isError, true);
  assert.equal((await one("select detail from ops_events where kind = 'ops_ban' and subject = 'nobody by that name'")).detail.outcome, "failed");
});
