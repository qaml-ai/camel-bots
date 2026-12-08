// A shared gateway shard's reconnect, for operators: POST /ops/gateways/shared/reconnect (an operator's ops OAuth
// sign-in, never the operator token) and the ops MCP's gateway_reconnect, both audited with who asked. Every id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { OAuth } from "../src/api/oauth.ts";
import { opsHandler } from "../src/ops/api.ts";
import { createOpsMcp } from "../src/ops/mcp.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const OPERATOR = "770000000000000021", OUTSIDER = "300000000000000021", TOKEN = "ops-token-for-reconnects";
const calls: Array<[number, boolean]> = [];
const gatewayReconnect = async (shardId: number, fresh: boolean) => {
  calls.push([shardId, fresh]);
  return shardId === 9 ? { status: 409, body: { ok: false, error: "shard_busy" } } : { status: 200, body: { name: `shared-shard-${shardId}`, ok: true } };
};
const audits = async () => (await db.query("select kind, subject, detail from ops_events where kind in ('ops_gateway_reconnect', 'ops_api_write') order by id")).rows;

test("POST /ops/gateways/shared/reconnect: an operator's sign-in only, audited with them, then the shard asked", async () => {
  const handle = opsHandler({ db, token: TOKEN, gatewayReconnect, node: "t",
    operator: async header => header === "Bearer ops-oauth" ? OPERATOR : null });
  const post = (body: unknown, authorization = "Bearer ops-oauth") => handle(new Request("https://bots.example/ops/gateways/shared/reconnect", {
    method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  assert.equal((await post({ shardId: 1, fresh: true, reason: "fatal close" }, `Bearer ${TOKEN}`))?.status, 401);
  assert.deepEqual(calls, []);
  assert.equal((await post({ shardId: -1, reason: "x" }))?.status, 400);
  assert.equal((await post({ shardId: 1 }))?.status, 400, "a reason is required");
  const ok = await post({ shardId: 1, reason: "fatal close 4000" });
  assert.equal(ok?.status, 200);
  assert.deepEqual(await ok!.json(), { shard: 1, name: "shared-shard-1", ok: true });
  assert.deepEqual(calls, [[1, true]], "fresh by default");
  const refused = await post({ shardId: 9, fresh: false, reason: "resume" });
  assert.equal(refused?.status, 409);
  const rows = (await audits()).filter(row => row.kind === "ops_gateway_reconnect");
  assert.deepEqual(rows.map(row => [row.subject, row.detail.by, row.detail.via, row.detail.fresh, row.detail.outcome]),
    [["1", OPERATOR, "ops-api", true, "ok"], ["9", OPERATOR, "ops-api", false, "refused"]]);
  // Every write through the API is also recorded with its signed-in operator, whatever the body says.
  const writes = (await audits()).filter(row => row.kind === "ops_api_write");
  assert.ok(writes.length >= 4);
  assert.ok(writes.every(row => row.subject === OPERATOR && row.detail.by === OPERATOR && typeof row.detail.status === "number"));
  assert.equal((await handle(new Request("https://bots.example/ops/gateways/shared/reconnect", { method: "POST", headers: { authorization: "Bearer ops-oauth" }, body: "{}" }).clone()))?.status, 400);
  // Without the gateway (a node with no GATEWAY_CONTROL): 503.
  const off = opsHandler({ db, token: TOKEN, operator: async () => OPERATOR });
  assert.equal((await off(new Request("https://bots.example/ops/gateways/shared/reconnect", { method: "POST", headers: { authorization: "Bearer x" }, body: JSON.stringify({ shardId: 0, reason: "r" }) })))?.status, 503);
});

test("ops MCP gateway_reconnect: a write for the operators, audited first; not there without the gateway", async () => {
  calls.length = 0;
  let who = OPERATOR;
  const oauth = {
    authenticate: async (header: string | null, resource: string) => header === "Bearer ops-oauth" && resource === "ops" ? { owner: who } : undefined,
    opsUser: () => true, reached: () => "https://bots.example",
  } as unknown as OAuth;
  const config = { db, oauth, team: [OPERATOR, OUTSIDER], codeUsers: [OPERATOR], gatewayReconnect, node: "t" };
  const rpc = async (method: string, params: object, handler = createOpsMcp(config)) =>
    (await (await handler(new Request("https://bots.example/ops/mcp", { method: "POST", headers: { authorization: "Bearer ops-oauth" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }))).json()).result;
  const tool = (await rpc("tools/list", {})).tools.find((entry: any) => entry.name === "gateway_reconnect");
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.match(tool.description, /^WRITE: /);
  assert.equal((await rpc("tools/list", {}, createOpsMcp({ ...config, gatewayReconnect: undefined }))).tools.some((entry: any) => entry.name === "gateway_reconnect"), false);

  const done = await rpc("tools/call", { name: "gateway_reconnect", arguments: { shard_id: 2, reason: "fatal close, Miguel asked" } });
  assert.equal(done.isError, undefined, JSON.stringify(done));
  assert.deepEqual(calls, [[2, true]]);
  const [row] = (await audits()).filter(entry => entry.kind === "ops_gateway_reconnect" && entry.subject === "2");
  assert.deepEqual([row.detail.by, row.detail.via, row.detail.outcome], [OPERATOR, "mcp", "ok"]);

  who = OUTSIDER;
  const refused = await rpc("tools/call", { name: "gateway_reconnect", arguments: { shard_id: 3, reason: "x" } });
  assert.equal(refused.isError, true);
  assert.deepEqual(calls, [[2, true]], "an operator without the write allowlist asks nothing");
  assert.equal((await rpc("tools/call", { name: "gateway_reconnect", arguments: { shard_id: 3 } })).isError, true, "a reason is required");
});
