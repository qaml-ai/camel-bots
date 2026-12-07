// The production entrypoint uses this exact policy. Local schemas only; no production/customer calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpsMcp, productionOpsAccess } from "../src/ops/mcp.ts";
import type { OAuth } from "../src/api/oauth.ts";
import { testDatabase } from "./storage-helpers.ts";

const operators = ["770463394590490624", "358061924421861378", "1040097008746238112"];
const outsider = "300000000000000099";
const { pool } = await testDatabase();
const db = pool();
const customer = "300000000000000098";
await db.query("insert into users(id,name) values($1,'Isolated customer')", [customer]);
await db.query("insert into issue_reports(id,owner,kind,summary,details,context) values('access-report',$1,'bug','Test','Test','{}')", [customer]);
let who = operators[0]!;
let calls = 0;
const access = productionOpsAccess();
const oauth = {
  authenticate: async (header: string | null, resource: string) => header === "Bearer test-ops" && resource === "ops" ? { owner: who } : undefined,
  opsUser: (user: string) => access.mcpUsers.includes(user), reached: () => "https://bots.example",
} as unknown as OAuth;
const handle = createOpsMcp({ db, oauth, team: access.mcpUsers, codeUsers: access.mcpCodeUsers, supportUsers: access.mcpSupportUsers,
  support: { credits: { get: async () => ({ balance: 0 }) as never, ledger: async () => ({ entries: [] }) }, purchases: {
    customerEntitlements: async () => [], reconcilePurchase: async (_owner, id) => { calls++; return { entitlement: id, product: "pack500" }; },
  } }, node: "equal-ops-test" });
async function rpc(name: string, args: object, token = "test-ops") {
  const response = await handle(new Request("https://bots.example/ops/mcp", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
  return { status: response.status, body: await response.json() };
}
const argsOf = (index: number) => [
  ["customer_purchases", { user: customer, reason: "isolated test" }],
  ["customer_credit_ledger", { user: customer, reason: "isolated test" }],
  ["report_reply", { report: "access-report", text: "Test reply", request_key: `equal-operator-${index}`, reason: "isolated test" }],
  ["purchase_reconcile", { user: customer, entitlement: "600000000000000001", reason: "isolated test" }],
  ["dm_pause", { app: "600000000000000101", reason: "isolated test" }],
  ["dm_resume", { app: "600000000000000101" }],
  ["reward_code_new", { code: `EQUAL_OPS_${index}`, credits: 1, uses: 1, days: 1, reason: "isolated test" }],
  ["bot_capacity", { action: "set", bot: "*", capacity: "observe", days: 1, reason: "isolated test" }],
  ["bot_capacity", { action: "list" }],
  ["bot_capacity", { action: "clear", bot: "*", reason: "isolated test" }],
] as const;

test("production access is exactly the three operators and ignores retired environment splits", () => {
  const names = ["OPS_MCP_USERS", "OPS_MCP_CODE_USERS", "OPS_MCP_SUPPORT_USERS"];
  const previous = names.map(name => process.env[name]);
  try {
    process.env.OPS_MCP_USERS = outsider;
    process.env.OPS_MCP_CODE_USERS = operators[0];
    process.env.OPS_MCP_SUPPORT_USERS = "";
    assert.deepEqual(productionOpsAccess(), { mcpUsers: operators, mcpCodeUsers: operators, mcpSupportUsers: operators });
  } finally { names.forEach((name,index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; }); }
});

test("all three operators can invoke the same reads and every existing write, with their own audit identity", async () => {
  for (const [index,operator] of operators.entries()) {
    who = operator;
    for (const [name,args] of argsOf(index)) {
      const result = await rpc(name,args);
      assert.equal(result.status,200);
      assert.ok(!result.body.result.isError, `${operator} ${name}: ${JSON.stringify(result.body)}`);
    }
    const { rows } = await db.query("select kind from ops_events where detail->>'by'=$1", [operator]);
    for (const kind of ["support_purchases_read", "support_ledger_read", "team_reply", "support_purchase_reconcile_ok", "reward_code_created", "app_dms_stopped", "app_dms_resumed", "ops_bot_capacity"]) assert.ok(rows.some(row => row.kind === kind), `${operator} ${kind}`);
  }
  assert.equal(calls,3);
});

test("outsiders including previously issued ops tokens cannot read or write; other bearer types are refused", async () => {
  who = outsider;
  const before = calls;
  for (const [name,args] of argsOf(99)) {
    assert.equal((await rpc(name,args)).status,403,name);
    for (const token of ["public-mcp", "dashboard-read-token", "operator-api-token"]) assert.equal((await rpc(name,args,token)).status,401,name);
  }
  assert.equal(calls,before);
  assert.equal((await db.query("select count(*)::int as n from reward_codes where code='EQUAL_OPS_99'")).rows[0].n,0);
  assert.equal((await db.query("select count(*)::int as n from support_reply_requests where key='equal-operator-99'")).rows[0].n,0);
});

test("bot_capacity sets, lists and clears the every-bot rollback switch, and refuses a raise for every bot", async () => {
  who = operators[1]!;
  const set = await rpc("bot_capacity", { action: "set", bot: "*", capacity: "observe", reason: "rollback drill" });
  assert.equal(set.body.result.structuredContent.capacity, "observe");
  const listed = (await rpc("bot_capacity", { action: "list" })).body.result.structuredContent.overrides;
  assert.deepEqual(listed.map((row: { bot: string; capacity: string; set_by: string }) => [row.bot, row.capacity, row.set_by]), [["*", "observe", operators[1]]]);
  assert.equal((await rpc("bot_capacity", { action: "clear", bot: "*", reason: "drill over" })).body.result.structuredContent.cleared, true);
  assert.deepEqual((await rpc("bot_capacity", { action: "list" })).body.result.structuredContent.overrides, []);
  const refused = async (args: object) => {
    const { body } = await rpc("bot_capacity", args);
    return Boolean(body.error || body.result?.isError);
  };
  assert.ok(await refused({ action: "set", bot: "*", capacity: "pro", reason: "no" }));
  assert.ok(await refused({ action: "set", bot: "no-such-bot", capacity: "plus", reason: "no" }));
  who = outsider;
  await rpc("bot_capacity", { action: "set", bot: "*", capacity: "observe", reason: "outsider" });
  who = operators[0]!;
  assert.equal((await db.query("select count(*)::int as n from bot_capacity_overrides")).rows[0].n, 0);
});
