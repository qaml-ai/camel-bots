import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleBot, runEvent, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { BotManifestSchema } from "../src/runtime/bundle.ts";
import { DEFAULT_LIMITS, LocalDatabase } from "../src/storage/local-db.ts";
import { jsonSchemaProblem, jsonValueProblem, RPC_LIMITS, type JsonSchema, type RpcMethod } from "../src/shared/bot-ui.ts";
import type { BotHost, BotVersion, RpcEvent } from "../src/types.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const method: RpcMethod = { scope: "bot", effect: "read", input: { type: "null" }, output: { type: "integer" } };
const event: RpcEvent = { kind: "rpc", bot: "b1", guild: null, channel: null, at: 0, user: { id: "owner", name: "Ana" },
  caller: { id: "owner", name: "Ana", isOwner: true }, method: "count", args: null, requestId: "one" };

test("RPC schemas accept closed JSON shapes and reject unsupported or unbounded transport values", () => {
  const schema: JsonSchema = { type: "object", properties: { values: { type: "array", items: { type: "integer", minimum: 0 }, maxItems: 3 } }, required: ["values"] };
  assert.equal(jsonSchemaProblem(schema), null);
  assert.equal(jsonValueProblem(schema, { values: [0, 1, 2] }), null);
  assert.match(jsonValueProblem(schema, { values: [1], unexpected: true })!, /no such field/);
  assert.match(jsonValueProblem(schema, { values: [1.5] })!, /integer/);
  assert.match(jsonSchemaProblem({ type: "string", pattern: ".*" })!, /not supported/);
  assert.match(jsonSchemaProblem({ type: "array", items: { $ref: "http:\/\/example.com" } })!, /supported JSON type/);
  assert.match(jsonSchemaProblem({ type: "number", minimum: 2, maximum: 1 })!, /minimum exceeds maximum/);
  assert.match(jsonValueProblem({ type: "string" }, "x".repeat(RPC_LIMITS.jsonBytes))!, /32 KiB/);
  assert.match(jsonValueProblem({ type: "number" }, Infinity)!, /finite number/);
  const cyclic: unknown[] = []; cyclic.push(cyclic);
  assert.match(jsonValueProblem({ type: "array", items: { type: "null" } }, cyclic)!, /cycles/);
  const sparse = Object.assign(new Array<number>(2), { 0: 1, extra: 2 });
  assert.match(jsonValueProblem({ type: "array", items: { type: "number" } }, sparse)!, /dense JSON array/);
  let read = false;
  const getter = Object.defineProperty({}, "value", { enumerable: true, get() { read = true; return 1; } });
  assert.match(jsonValueProblem({ type: "object" }, getter)!, /getters/);
  assert.equal(read, false);
  assert.equal(BotManifestSchema.safeParse({ ui: { entry: "../app.html" }, rpc: { count: method } }).success, false);
  assert.equal(BotManifestSchema.safeParse({ ui: { entry: "ui/index.html" }, rpc: { count: { ...method, access: "everyone" } } }).success, false);
});

test("RPC object enums ignore property order while array enums keep item order", () => {
  const schema: JsonSchema = { type: "object", properties: {
    name: { type: "string" }, values: { type: "array", items: { type: "integer" } },
  }, enum: [{ name: "list", values: [1, 2] }] };
  assert.equal(jsonSchemaProblem(schema), null);
  assert.equal(jsonValueProblem(schema, { values: [1, 2], name: "list" }), null);
  assert.match(jsonValueProblem(schema, { values: [2, 1], name: "list" })!, /declared values/);
});

async function version(body: string, declaration: RpcMethod = method): Promise<BotVersion> {
  const built = await bundleBot({ "bot.ts": `export const manifest = ${JSON.stringify({ rpc: { count: declaration } })};
    export default { async rpc(event, ctx) { ${body} } };` }, "bot.ts", { pool });
  return { ...built, bot: "b1", version: 1, createdAt: 0 };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "camel-ui-rpc-"));
  const local = new LocalDatabase(join(dir, "bot.sqlite"), DEFAULT_LIMITS);
  local.restore({ rows: [] });
  local.begin();
  local.exec("create table counts (id integer primary key, n integer)", []);
  local.exec("insert into counts values (1, 7)", []);
  const prepared = local.prepareCommit()!;
  local.finishCommit(prepared);
  let external = 0;
  const sql: BotHost["sql"] = {
    exec: async (sql, params) => local.exec(sql, params), query: async (sql, params) => local.query(sql, params),
    begin: async () => local.beginTransaction(), commit: async depth => local.commitTransaction(depth), rollback: async depth => local.rollbackTransaction(depth),
  };
  const host = {
    sql,
    discord: {}, log: () => {}, fetch: async () => { external++; throw new Error("external host reached"); },
    config: async () => ({ enabled: true }),
  } as unknown as BotHost;
  return { local, host, external: () => external, close: () => { local.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("RPC returns declared JSON with trusted caller context, and declarations require a handler", { skip }, async () => {
  const f = fixture();
  try {
    const built = await version("if (event.caller.id !== 'owner' || event.guild !== null || !ctx.config.enabled) throw new Error('bad context'); return (await ctx.sql.query('select n from counts'))[0].n;");
    f.local.begin(true);
    const result = await runEvent({ version: built, event, host: f.host, pool });
    f.local.abort();
    assert.equal(result.ok, true, result.error);
    assert.equal(result.result, 7);
    await assert.rejects(bundleBot({ "bot.ts": `export const manifest = ${JSON.stringify({ rpc: { count: method } })}; export default { message() {} };` }, "bot.ts", { pool }), /rpc handler/);
    const missing = await runEvent({ version: built, event: { ...event, method: "missing" }, host: f.host, pool });
    assert.equal(missing.ok, false);
    assert.match(missing.error!, /No such UI method/);
  } finally { f.close(); }
});

test("read RPC refuses external calls and writes including SQL passed through query", { skip }, async () => {
  const f = fixture();
  try {
    for (const body of [
      "await ctx.sql.exec('update counts set n = 99'); return 1;",
      "await ctx.sql.query('update counts set n = 99 returning n'); return 1;",
      "await ctx.sql.query('pragma query_only = off'); return 1;",
      "await ctx.kv.set('x', 1); return 1;",
      "await ctx.fetch('https://example.com'); return 1;",
    ]) {
      const built = await version(body);
      f.local.begin(true);
      const outcome = await runEvent({ version: built, event, host: f.host, pool });
      f.local.abort();
      assert.equal(outcome.ok, false, body);
    }
    assert.equal(f.external(), 0);
    f.local.begin();
    assert.deepEqual(f.local.query("select n from counts", []), [{ n: 7 }]);
    f.local.exec("update counts set n = 8", []);
    f.local.abort();
    const missing = await version("return (await ctx.kv.get('absent')) === undefined ? 1 : 0;");
    f.local.begin(true);
    assert.equal((await runEvent({ version: missing, event, host: f.host, pool })).result, 1);
    f.local.abort();
  } finally { f.close(); }
});

test("RPC rejects non-JSON and schema-invalid results before a write event can be committed", { skip }, async () => {
  const f = fixture();
  try {
    for (const value of ["undefined", "Infinity", "new Date()", "{ get answer() { return 1; } }", "'wrong type'", "'x'.repeat(32768)"]) {
      const built = await version(`await ctx.sql.exec('update counts set n = 99'); return ${value};`, { ...method, effect: "write" });
      f.local.begin();
      const outcome = await runEvent({ version: built, event, host: f.host, pool });
      assert.equal(outcome.ok, false, value);
      f.local.abort();
    }
    f.local.begin();
    assert.deepEqual(f.local.query("select n from counts", []), [{ n: 7 }]);
    f.local.abort();
  } finally { f.close(); }
});
