// All codes in this file exist only in a fresh disposable test schema, never production.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { OAuth } from "../src/api/oauth.ts";
import { createOpsMcp, OPS_MCP_CODE_USERS, opsTools } from "../src/ops/mcp.ts";
import { createRewardCode, rewardCodeInput } from "../src/ops/reward-codes.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const person = "operator-id", reader = "reader-id";
let who: string | undefined = person;
const oauth = {
  authenticate: async (header: string | null, resource: string) => header === "Bearer ops-oauth" && resource === "ops" && who ? { owner: who } : undefined,
  opsUser: (id: string) => [person, reader].includes(id), reached: () => "https://bots.example",
} as unknown as OAuth;
const config = { db, oauth, team: [person, reader], codeUsers: [person], node: "reward-code-test" };
const handle = createOpsMcp(config);
const args = (extra = {}) => ({ code: "MCP_TEST", credits: 25, uses: 3, days: 7, reason: "requested test campaign", ...extra });
async function rpc(name: string, input: object, handler = handle, token = "ops-oauth") {
  const response = await handler(new Request("https://bots.example/ops/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }) }));
  return { status: response.status, body: await response.json() };
}
async function count() { return (await db.query("select count(*)::int as n from reward_codes")).rows[0].n; }

test("MCP writes require ops OAuth, team AND write allowlist; read tools do not include code creation", async () => {
  assert.ok(!opsTools(db, [person]).some(tool => (tool.name as string) === "reward_code_new"));
  const initial = await count();
  assert.equal((await rpc("reward_code_new", args(), handle, "operator-token")).status, 401);
  who = "outsider";
  assert.equal((await rpc("reward_code_new", args())).status, 403);
  who = reader;
  const denied = await rpc("reward_code_new", args());
  assert.equal(denied.body.result.isError, true);
  assert.match(denied.body.result.content[0].text, /OPS_MCP_CODE_USERS/);
  assert.equal((await rpc("reward_code_new", args(), createOpsMcp({ ...config, team: [person], codeUsers: [reader] }))).body.result.isError, true);
  who = person;
  for (const handler of [createOpsMcp({ ...config, codeUsers: [] }), createOpsMcp({ ...config, codeUsers: undefined })]) {
    assert.equal((await rpc("reward_code_new", args(), handler)).body.result.isError, true);
  }
  assert.equal(OPS_MCP_CODE_USERS.length, 1);
  assert.equal(await count(), initial);
});

test("explicit terms only; safe input validation performs no writes", async () => {
  const initial = await count();
  for (const extra of [{ credits: undefined }, { uses: undefined }, { days: undefined }, { reason: " " }, { uses: 0 }, { credits: 1.5 }, { days: -1 }, { credits: 2147483648 }, { code: "bad code" }, { code: "x".repeat(101) }, { note: "x".repeat(1001) }, { author: "spoof" }]) {
    assert.equal(rewardCodeInput.safeParse(args(extra)).success, false);
    assert.equal((await rpc("reward_code_new", args(extra))).body.result.isError, true);
  }
  assert.equal(await count(), initial);
});

test("creates normalized code and atomic audit with authenticated identity; duplicates do not mint extra grants", async () => {
  const result = (await rpc("reward_code_new", args({ code: " mcp_test ", note: "campaign password=secretvalue" }))).body.result;
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const value = result.structuredContent;
  assert.deepEqual([value.code, value.credits, value.max_uses, value.maximum_credits], ["MCP_TEST", 25, 3, "75"]);
  assert.ok(Math.abs(Date.parse(value.expires_at) - Date.now() - 7 * 86400000) < 5000);
  assert.ok(!JSON.stringify(value).includes("secretvalue"));
  const { rows: [audit] } = await db.query("select detail from ops_events where kind='reward_code_created' and subject='MCP_TEST'");
  assert.deepEqual([audit.detail.by, audit.detail.via, audit.detail.reason], [person, "mcp", "requested test campaign"]);
  assert.equal((await rpc("reward_code_new", args())).body.result.isError, true);
  assert.equal((await db.query("select count(*)::int as n from reward_codes where code='MCP_TEST'")).rows[0].n, 1);
  // The same shared implementation used by the operator endpoint enforces collisions.
  await assert.rejects(createRewardCode(db, args(), { by: "operator", via: "operator" }), /already exists/);
});

test("concurrent calls and creator/referral namespaces cannot issue duplicate codes", async () => {
  const answers = await Promise.all([rpc("reward_code_new", args({ code: "RACE_TEST" })), rpc("reward_code_new", args({ code: "RACE_TEST" }))]);
  assert.equal(answers.filter(answer => !answer.body.result.isError).length, 1);
  await db.query("insert into users(id,name) values('reward-test-owner','Owner')");
  await db.query("insert into referral_codes(user_id,code) values('reward-test-owner','REFERRAL_TEST')");
  assert.equal((await rpc("reward_code_new", args({ code: "REFERRAL_TEST" }))).body.result.isError, true);
  await db.query("insert into creators(user_id,status,code,social_url,video_url,disclosure_agreed_at) values('reward-test-owner','pending','CREATOR_TEST','https://example.com','https://example.com/video',now())");
  assert.equal((await rpc("reward_code_new", args({ code: "CREATOR_TEST" }))).body.result.isError, true);
});

test("audit failure rolls back code creation", async () => {
  await db.query(`create function reject_reward_code_audit() returns trigger language plpgsql as $$ begin
    if NEW.kind='reward_code_created' and NEW.subject='ROLLBACK_TEST' then raise exception 'test audit failure'; end if; return NEW; end $$`);
  await db.query("create trigger reject_reward_code_audit before insert on ops_events for each row execute function reject_reward_code_audit()");
  assert.equal((await rpc("reward_code_new", args({ code: "ROLLBACK_TEST" }))).body.result.isError, true);
  assert.equal((await db.query("select count(*)::int as n from reward_codes where code='ROLLBACK_TEST'")).rows[0].n, 0);
});

test("DM controls use the same operator allowlist and audit the signed-in person", async () => {
  const app = "600000000000000123";
  const pause = { app, reason: "Discord review" };
  for (const [name, args] of [["dm_pause", pause], ["dm_resume", { app }]] as const) {
    assert.equal((await rpc(name, args, handle, "operator-token")).status, 401);
    who = reader;
    assert.equal((await rpc(name, args)).body.result.isError, true);
    who = person;
    assert.equal((await rpc(name, { ...args, author: "spoof" })).body.result.isError, true);
  }
  assert.equal((await rpc("dm_pause", { app })).body.result.isError, true);
  assert.equal((await rpc("dm_pause", pause)).body.result.structuredContent.changed, true);
  const { stops: [stop] } = (await rpc("dms", {})).body.result.structuredContent;
  assert.deepEqual([stop.app, stop.until, stop.reason, stop.stopped_by], [app, null, pause.reason, person]);
  assert.equal((await rpc("dm_resume", { app, note: "cleared" })).body.result.structuredContent.changed, true);
  assert.deepEqual((await rpc("dms", {})).body.result.structuredContent.stops, []);
  const audit = await db.query(`select kind, node, detail->>'by' as by, detail->>'via' as via,
    coalesce(detail->>'reason',detail->>'note') as why from ops_events where subject=$1 order by id`, [app]);
  assert.deepEqual(audit.rows, [
    { kind: "app_dms_stopped", node: config.node, by: person, via: "ops-mcp", why: "Discord review" },
    { kind: "app_dms_resumed", node: config.node, by: person, via: "ops-mcp", why: "cleared" },
  ]);
});
