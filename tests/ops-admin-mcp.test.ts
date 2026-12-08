// The admin MCP tools on a real node and schema, with a separate OAuth grant for the existing operations MCP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { redeemScanLoginToken } from "../src/api/scan-login-tokens.ts";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { transaction } from "../src/db.ts";
import { manageScanAccount } from "../src/ops/scan-account.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { scanLoginTokenHash } from "../src/api/scan-login-shared.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const ADMIN_PATH = "/ops/admin/mcp";
const READ_PATH = "/ops/mcp";
const READ_USER = "300000000000000021";
const TOOLS = ["scan_account_create", "scan_account_list", "scan_account_remove", "scan_login_mint", "scan_login_revoke"];
type Tool = { name: string; annotations: { readOnlyHint: boolean } };
type ToolResult = { isError?: boolean; structuredContent?: unknown };
type RpcReply = { jsonrpc: string; id: number; result?: unknown; error?: { code: number } };

test("admin MCP manages scan accounts and tokens under a separate bearer key", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const adminToken = randomBytes(32).toString("base64url");
  const opsToken = randomBytes(32).toString("base64url");
  const opsReadToken = randomBytes(32).toString("base64url");
  const readToken = `cbo_${randomBytes(32).toString("base64url")}`;
  const scanSecret = randomBytes(32).toString("base64url");

  const configured = await manageScanAccount(db, { action: "create", name: "Configured scanner" });
  assert.ok("account" in configured && configured.account);
  const scanner = configured.account;
  await db.query("insert into users (id, name) values ($1, 'Ops reader')", [READ_USER]);
  await db.query(`insert into mcp_grants (id, owner, client_id, client_name, resource)
    values ('read-grant', $1, 'test-client', 'Test client', 'ops')`, [READ_USER]);
  await db.query(`insert into mcp_tokens (sha256, kind, grant_id, expires_at)
    values ($1, 'access', 'read-grant', now() + interval '1 hour')`, [createHash("sha256").update(readToken).digest("hex")]);

  const discord = await new FakeRest().start();
  discord.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const camelRun = await fakeCamelRun();
  const workerd = new LocalWorkerdExec();
  const nodes: BotsNode[] = [];
  t.after(async () => {
    await Promise.all(nodes.map(node => node.crash()));
    workerd.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  const startNode = async (name: string, token?: string) => {
    const node = await createNode({
      node: name, database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: workerd,
      discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
      camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
      web: { publicUrl: "https://bots.example", clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters",
        scanLogin: { secret: scanSecret, user: scanner.id, ips: "203.0.113.9" } },
      ops: { token: opsToken, operator: tokenOperator(opsToken), adminToken: token, readTokens: [opsReadToken], watch: false, mcpUsers: [READ_USER] },
    });
    nodes.push(node);
    return node;
  };
  const node = await startNode("admin-mcp-test", adminToken);

  let id = 0;
  const send = (path: string, token: string | null, method: string, params: object = {}, base = node.url) => fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const rpc = async (path: string, token: string, method: string, params: object = {}) => {
    const response = await send(path, token, method, params);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const reply = await response.json() as RpcReply;
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, id);
    return reply;
  };
  const call = (name: string, args: object = {}) => rpc(ADMIN_PATH, adminToken, "tools/call", { name, arguments: args });
  const tool = async (name: string, args: object = {}) => {
    const reply = await call(name, args);
    const result = reply.result as ToolResult | undefined;
    assert.ok(!reply.error && result && !result.isError, `${name} should succeed`);
    return result.structuredContent;
  };

  await t.test("admin and existing operations MCP accept only their respective credentials", async () => {
    const disabled = await startNode("admin-mcp-off");
    assert.equal((await send(ADMIN_PATH, adminToken, "initialize", {}, disabled.url)).status, 404);
    const reused = await startNode("admin-mcp-reused-read-token", opsReadToken);
    assert.equal((await send(ADMIN_PATH, opsReadToken, "initialize", {}, reused.url)).status, 404);
    for (const denied of [null, "wrong-token", opsToken, opsReadToken, readToken]) {
      const response = await send(ADMIN_PATH, denied, "tools/call", { name: "scan_account_create", arguments: { name: "Unauthorized" } });
      assert.equal(response.status, 401);
    }
    assert.equal((await db.query("select 1 from scan_accounts where name = 'Unauthorized'")).rowCount, 0);
    assert.equal((await send(READ_PATH, adminToken, "tools/list")).status, 401);
    const readList = (await rpc(READ_PATH, readToken, "tools/list")).result as { tools: Tool[] };
    assert.ok(readList.tools.length > 0);
    assert.ok(readList.tools.some(entry => entry.name === "users" && entry.annotations.readOnlyHint));
    assert.ok(readList.tools.every(entry => !TOOLS.includes(entry.name)));
    const deniedReadCall = (await rpc(READ_PATH, readToken, "tools/call", { name: "scan_login_mint", arguments: {} })).result as ToolResult;
    assert.equal(deniedReadCall.isError, true);
  });

  await t.test("initialize and list the dedicated admin tools", async () => {
    const result = (await rpc(ADMIN_PATH, adminToken, "initialize", {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Test client", version: "1.0.0" },
    })).result as { protocolVersion: string; capabilities: { tools?: object }; serverInfo: { name: string } };
    assert.equal(result.protocolVersion, "2025-03-26");
    assert.ok(result.capabilities.tools);
    assert.ok(result.serverInfo.name);
    const list = (await rpc(ADMIN_PATH, adminToken, "tools/list")).result as { tools: Tool[] };
    assert.deepEqual(list.tools.map(entry => entry.name).sort(), TOOLS);
  });

  await t.test("create, list, remove, and mint and revoke only for the configured account", async () => {
    const name = "Temporary scanner";
    const created = await tool("scan_account_create", { name }) as { account: { id: string; name: string }; changed: boolean };
    assert.ok(created.changed);
    assert.equal(created.account.name, name);
    assert.match(created.account.id, /^scan_[0-9a-f]{32}$/);
    assert.deepEqual(await tool("scan_account_list"), { accounts: [scanner, created.account] });
    const wrongUser = await call("scan_login_mint", { user: created.account.id });
    assert.ok(wrongUser.error || (wrongUser.result as ToolResult | undefined)?.isError, "mint refuses arbitrary account arguments");

    const mintReply = await call("scan_login_mint");
    const mintResult = mintReply.result as ToolResult | undefined;
    assert.ok(!mintReply.error && mintResult && !mintResult.isError, "configured mint succeeds");
    const minted = mintResult.structuredContent as { token: string; hashPrefix: string; expiresInSeconds: number };
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(minted.token), "returns one opaque token");
    assert.ok(JSON.stringify(mintReply).split(minted.token).length === 2, "only structuredContent includes the token");
    assert.equal(minted.expiresInSeconds, 900);
    const hash = await scanLoginTokenHash(scanSecret, minted.token);
    assert.equal(minted.hashPrefix, hash.slice(0, 12));
    const { rows: [saved] } = await db.query(`select user_id, used_at, expires_at > clock_timestamp() as active
      from scan_login_tokens where token_hash = $1`, [hash]);
    assert.deepEqual(saved, { user_id: scanner.id, used_at: null, active: true });

    assert.deepEqual(await tool("scan_login_revoke", { hashPrefix: minted.hashPrefix }), { revoked: true });
    assert.deepEqual(await tool("scan_login_revoke", { hashPrefix: minted.hashPrefix }), { revoked: false });
    assert.equal(await transaction(db, sql => redeemScanLoginToken(sql, scanner.id, hash)), null);
    assert.deepEqual(await tool("scan_account_remove", { name }), { account: created.account, changed: true });
    assert.deepEqual(await tool("scan_account_list"), { accounts: [scanner] });

    const { rows: events } = await db.query("select kind, subject, detail from ops_events where kind like 'scan_%' order by id");
    for (const secret of [adminToken, opsToken, opsReadToken, readToken, scanSecret, minted.token]) {
      assert.ok(!JSON.stringify(events).includes(secret), "audit excludes secrets and bearer tokens");
    }
    assert.ok(events.some(event => event.kind === "scan_account" && event.subject === created.account.id && event.detail.action === "create"));
    assert.ok(events.some(event => event.kind === "scan_account" && event.subject === created.account.id && event.detail.action === "remove"));
    assert.deepEqual(events.filter(event => event.kind.startsWith("scan_login_")), [
      { kind: "scan_login_minted", subject: scanner.id, detail: { tokenHashPrefix: minted.hashPrefix } },
      { kind: "scan_login_revoked", subject: scanner.id, detail: { tokenHashPrefix: minted.hashPrefix, revoked: true } },
      { kind: "scan_login_revoked", subject: null, detail: { tokenHashPrefix: minted.hashPrefix, revoked: false } },
    ]);
  });
});
