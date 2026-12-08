// The operator-only surfaces of the team's migration repair (src/app/migration-repair.ts): the operator API's POST
// /ops/repair/migrations (src/ops/api.ts) and the ops MCP's `repair_migrations` tool, gated and audited as `ban` is
// (src/ops/mcp.ts). The repair itself is faked here; it has its own tests. Every id is made up, in a fresh schema.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { OAuth } from "../src/api/oauth.ts";
import { ApiError } from "../src/api/http.ts";
import type { MigrationRepair, RepairView } from "../src/app/migration-repair.ts";
import { opsHandler } from "../src/ops/api.ts";
import { createOpsMcp } from "../src/ops/mcp.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const { pool } = await testDatabase();
const db = pool();

const OWNER = "300000000000000041";
const OPERATOR = "770000000000000011", READER = "770000000000000012";
await db.query("insert into users (id, name) values ($1, 'Repair Owner')", [OWNER]);
for (const [bot, name] of [["b00000000000000r1", "stepsbot"], ["b00000000000000r2", "twin"], ["b00000000000000r3", "twin"]]) {
  await db.query("insert into discord_bots (bot, name) values ($1, $2)", [bot, name]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, OWNER]);
}

/** What the fake repair was asked, how many audit rows existed when it was, and what it answers or throws. */
const asked: Array<{ bot: string; options: unknown; audits: number }> = [];
let next: RepairView | Error = { bot: "", name: null, owner: null, live: 3, status: "restored", failures24h: 2, version: 4, restores: [{ field: "migrations", live: 1, restored: 2, from: 2 }] };
const SCAN = { dryRun: true as const, scanned: 2, bots: [{ bot: "b00000000000000r1", name: "stepsbot", owner: OWNER, live: 3, status: "restorable" as const, failures24h: 2 }], unfixed: [] };
let scans = 0;
const audits = async () => Number((await db.query("select count(*) as n from ops_events where kind = 'ops_repair_migrations'")).rows[0].n);
const repair = {
  async repair(bot: string, options: unknown) {
    asked.push({ bot, options, audits: await audits() });
    if (next instanceof Error) throw next;
    return { ...next, bot };
  },
  async scan() { scans++; return SCAN; },
} as unknown as MigrationRepair;
const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];

test("the operator API: 503 without the repair, POST only, a bot unless it's a dry run, and an applied repair recorded", async () => {
  const token = "ops-test-token-for-repairs";
  const call = (method: string, body?: unknown, handle = opsHandler({ db, token: token, operator: tokenOperator(token), migrationRepair: repair }), path = "repair/migrations") => handle(new Request(`https://bots.example/ops/${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  })).then(async response => ({ status: response!.status, body: await response!.json() }));

  assert.deepEqual(await call("POST", { dryRun: true }, opsHandler({ db, token: token, operator: tokenOperator(token) })), { status: 503, body: { error: "the migration repair is off on this node" } });
  assert.equal((await call("GET")).status, 405);
  assert.equal((await call("POST", { dryRun: true }, undefined, "repair/other")).status, 404);
  for (const body of [{}, { dryRun: false }, { bot: "  " }, { bot: 5, dryRun: true }, { bot: "stepsbot", dryRun: "yes" }, { bot: "stepsbot", reason: "x".repeat(1001) }, [1]]) {
    assert.equal((await call("POST", body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call("POST", { bot: "nobot" })).status, 404);
  assert.equal((await call("POST", { bot: "twin", dryRun: true })).status, 409);
  assert.deepEqual([asked.length, scans], [0, 0]);

  // No bot, a dry run: the scan as it is, and nothing recorded.
  assert.deepEqual(await call("POST", { dryRun: true }), { status: 200, body: SCAN });
  assert.equal(scans, 1);
  // One bot by name, a dry run: passed through, nothing recorded.
  next = { bot: "", name: "stepsbot", owner: OWNER, live: 3, status: "restorable", failures24h: 2, restores: [{ field: "migrations", live: 1, restored: 2, from: 2 }] };
  const dry = await call("POST", { bot: "@stepsbot", dryRun: true });
  assert.deepEqual([dry.status, dry.body.status, asked.at(-1)!.bot, asked.at(-1)!.options], [200, "restorable", "b00000000000000r1", { dryRun: true, by: "operator", via: "ops-api" }]);
  assert.equal(await one("select count(*)::int as n from ops_events where kind = 'migrations_restored'").then(row => row.n), 0);

  // Applied: recorded with who, why and how it went.
  next = { bot: "", name: "stepsbot", owner: OWNER, live: 3, status: "restored", failures24h: 2, version: 4, restores: [{ field: "migrations", live: 1, restored: 2, from: 2 }] };
  const applied = await call("POST", { bot: "b00000000000000r1", reason: " servers fail on v3 " });
  assert.deepEqual([applied.status, applied.body.version, asked.at(-1)!.options], [200, 4, { dryRun: false, by: "operator", via: "ops-api", reason: "servers fail on v3" }]);
  const event = await one("select subject, detail from ops_events where kind = 'migrations_restored' order by id desc limit 1");
  assert.deepEqual([event.subject, event.detail], ["b00000000000000r1", { by: "operator", via: "ops-api", reason: "servers fail on v3", status: "restored", version: 4, restores: [{ field: "migrations", live: 1, restored: 2, from: 2 }] }]);

  // A release refusal is its status and code, recorded too.
  next = new ApiError(409, "version_conflict", "The live version changed");
  const refused = await call("POST", { bot: "b00000000000000r1" });
  assert.deepEqual(refused, { status: 409, body: { error: "The live version changed", code: "version_conflict" } });
  const failed = await one("select detail from ops_events where kind = 'migrations_restored' order by id desc limit 1");
  assert.deepEqual([failed.detail.status, failed.detail.code, failed.detail.reason], ["error", "version_conflict", null]);

  const readOnly = await call("POST", {}, undefined, "users");
  assert.equal(readOnly.status, 405);
  assert.match(readOnly.body.error, /\/ops\/repair\/migrations/);
});

test("the ops MCP's repair_migrations: only the operators ban is for, a reason required, audited before it runs", async () => {
  let who: string | undefined = OPERATOR;
  const oauth = {
    authenticate: async (header: string | null, resource: string) => header === "Bearer ops-oauth" && resource === "ops" && who ? { owner: who } : undefined,
    opsUser: (id: string) => [OPERATOR, READER].includes(id), reached: () => "https://bots.example",
  } as unknown as OAuth;
  const config = { db, oauth, team: [OPERATOR, READER], codeUsers: [OPERATOR], migrationRepair: repair, node: "repair-test" };
  const handle = createOpsMcp(config);
  const rpc = async (method: string, params: object, handler = handle) => {
    const response = await handler(new Request("https://bots.example/ops/mcp", { method: "POST", headers: { authorization: "Bearer ops-oauth", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
    return { status: response.status, body: await response.json() };
  };
  const use = (args: object, handler = handle) => rpc("tools/call", { name: "repair_migrations", arguments: args }, handler);

  const { tools } = (await rpc("tools/list", {})).body.result;
  const tool = tools.find((entry: any) => entry.name === "repair_migrations");
  assert.ok(tool.description.startsWith("WRITE:"));
  assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.idempotentHint], [false, true, false]);
  assert.deepEqual(tool.inputSchema.required.sort(), ["dry_run", "reason"]);
  assert.equal((await rpc("tools/list", {}, createOpsMcp({ ...config, migrationRepair: undefined }))).body.result.tools.some((entry: any) => entry.name === "repair_migrations"), false);
  const [askedBefore, auditsBefore] = [asked.length, await audits()];

  // Outside the team: no tool at all. In the team but not allowed: refused. No reason, no bot without dry_run, no
  // dry_run, or an extra field: refused. Nothing is asked of the repair, and nothing is audited.
  who = "300000000000000099";
  assert.equal((await use({ bot: "stepsbot", dry_run: true, reason: "check" })).status, 403);
  who = READER;
  const denied = (await use({ bot: "stepsbot", dry_run: true, reason: "check" })).body.result;
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /OPS_MCP_CODE_USERS/);
  who = OPERATOR;
  for (const args of [{ bot: "stepsbot", dry_run: true }, { bot: "stepsbot", dry_run: true, reason: "  " }, { dry_run: false, reason: "fix them all" }, { bot: "stepsbot", reason: "x" }, { bot: "stepsbot", dry_run: true, reason: "x", by: READER }]) {
    assert.equal((await use(args)).body.result.isError, true, JSON.stringify(args));
  }
  assert.equal((await use({ bot: "stepsbot", dry_run: false, reason: "x" }, createOpsMcp({ ...config, codeUsers: [] }))).body.result.isError, true);
  assert.deepEqual([asked.length, await audits()], [askedBefore, auditsBefore]);

  // The scan, then one bot: the audit row is written before the repair runs, and its outcome added after.
  const scanned = (await use({ dry_run: true, reason: "which bots" })).body.result;
  assert.deepEqual([scanned.isError, scanned.structuredContent], [undefined, SCAN]);
  next = { bot: "", name: "stepsbot", owner: OWNER, live: 3, status: "restored", failures24h: 2, version: 4, problems: [] };
  const done = (await use({ bot: "stepsbot", dry_run: false, reason: "owner asked in support" })).body.result;
  assert.deepEqual([done.isError, done.structuredContent.status, done.structuredContent.version], [undefined, "restored", 4]);
  assert.deepEqual(asked.at(-1), { bot: "b00000000000000r1", options: { dryRun: false, by: OPERATOR, via: "ops-mcp", reason: "owner asked in support" }, audits: auditsBefore + 2 });
  const audit = await one("select subject, detail from ops_events where kind = 'ops_repair_migrations' order by id desc limit 1");
  assert.deepEqual([audit.subject, audit.detail], ["stepsbot", { by: OPERATOR, via: "mcp", bot: "stepsbot", dry_run: false, reason: "owner asked in support", outcome: "ok", resolved: "b00000000000000r1", status: "restored", version: 4, problems: 0 }]);
  const scanAudit = await one("select detail from ops_events where kind = 'ops_repair_migrations' and subject is null order by id desc limit 1");
  assert.deepEqual([scanAudit.detail.dry_run, scanAudit.detail.outcome, scanAudit.detail.scanned, scanAudit.detail.bots], [true, "ok", 2, 1]);

  // A failure is the error, and the audit row says so.
  next = new ApiError(409, "version_conflict", "The live version changed");
  assert.equal((await use({ bot: "stepsbot", dry_run: false, reason: "again" })).body.result.isError, true);
  assert.equal((await one("select detail from ops_events where kind = 'ops_repair_migrations' order by id desc limit 1")).detail.outcome, "failed");
  assert.equal((await use({ bot: "nobody", dry_run: true, reason: "check" })).body.result.isError, true);
  assert.equal((await one("select detail from ops_events where kind = 'ops_repair_migrations' and subject = 'nobody'")).detail.outcome, "failed");
});

test("given steps: the operator API passes them through for one bot byte for byte, refuses a bad list or steps without a bot, and records the counts", async () => {
  const token = "ops-test-token-for-repairs";
  const call = (body: unknown) => opsHandler({ db, token: token, operator: tokenOperator(token), migrationRepair: repair })(new Request("https://bots.example/ops/repair/migrations", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  })).then(async response => ({ status: response!.status, body: await response!.json() }));
  const [askedBefore, scansBefore] = [asked.length, scans];
  for (const steps of [[], {}, null, "x", { other: ["x"] }, { migrations: "x" }, { migrations: [""] }, { migrations: ["  "] }, { migrations: [1] }, { migrations: ["a"], sharedMigrations: [""] }]) {
    assert.equal((await call({ bot: "stepsbot", dryRun: true, steps })).status, 400, JSON.stringify(steps));
  }
  assert.deepEqual(await call({ dryRun: true, steps: { migrations: ["a"] } }), { status: 400, body: { error: "steps are one bot's: name it" } });
  assert.deepEqual([asked.length, scans], [askedBefore, scansBefore]);

  // Kept exactly as given: whitespace is part of a step's text.
  const STEPS = { migrations: ["create table if not exists settings (\n      guild text\n    )", "alter table settings add column target TEXT "] };
  const SETS = [{ field: "migrations" as const, live: 2, set: 2 }];
  next = { bot: "", name: "stepsbot", owner: OWNER, live: 3, status: "restorable", failures24h: 7, sets: SETS };
  const dry = await call({ bot: "stepsbot", dryRun: true, steps: STEPS });
  assert.deepEqual([dry.status, dry.body.sets, asked.at(-1)!.options], [200, SETS, { dryRun: true, by: "operator", via: "ops-api", steps: STEPS }]);
  next = { bot: "", name: "stepsbot", owner: OWNER, live: 3, status: "restored", failures24h: 7, version: 4, sets: SETS };
  const applied = await call({ bot: "stepsbot", reason: "v2 edited step 1", steps: STEPS });
  assert.deepEqual([applied.status, applied.body.version, asked.at(-1)!.options], [200, 4, { dryRun: false, by: "operator", via: "ops-api", reason: "v2 edited step 1", steps: STEPS }]);
  const event = await one("select subject, detail from ops_events where kind = 'migrations_restored' order by id desc limit 1");
  assert.deepEqual([event.subject, event.detail], ["b00000000000000r1", { by: "operator", via: "ops-api", reason: "v2 edited step 1", status: "restored", version: 4, restores: [], sets: SETS }]);
});

test("given steps: the ops MCP's repair_migrations passes them through for one bot as given, refuses bad ones before any audit, and audits the counts", async () => {
  const oauth = {
    authenticate: async (header: string | null, resource: string) => header === "Bearer ops-oauth" && resource === "ops" ? { owner: OPERATOR } : undefined,
    opsUser: (id: string) => [OPERATOR, READER].includes(id), reached: () => "https://bots.example",
  } as unknown as OAuth;
  const handle = createOpsMcp({ db, oauth, team: [OPERATOR, READER], codeUsers: [OPERATOR], migrationRepair: repair, node: "repair-test" });
  const rpc = async (method: string, params: object) => {
    const response = await handle(new Request("https://bots.example/ops/mcp", { method: "POST", headers: { authorization: "Bearer ops-oauth", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
    return (await response.json()).result;
  };
  const use = (args: object) => rpc("tools/call", { name: "repair_migrations", arguments: args });
  const tool = (await rpc("tools/list", {})).tools.find((entry: any) => entry.name === "repair_migrations");
  assert.deepEqual(Object.keys(tool.inputSchema.properties.steps.properties).sort(), ["migrations", "sharedMigrations"]);
  assert.ok(!tool.inputSchema.required.includes("steps"));

  const [askedBefore, auditsBefore] = [asked.length, await audits()];
  for (const steps of [{}, { other: ["x"] }, { migrations: "x" }, { migrations: ["  "] }, { migrations: [1] }]) {
    assert.equal((await use({ bot: "stepsbot", dry_run: true, reason: "edited step", steps })).isError, true, JSON.stringify(steps));
  }
  assert.equal((await use({ dry_run: true, reason: "edited step", steps: { migrations: ["a"] } })).isError, true, "steps without a bot");
  assert.deepEqual([asked.length, await audits()], [askedBefore, auditsBefore]);

  const STEPS = { migrations: ["  create table if not exists settings (id integer primary key)", "alter table settings add column target TEXT"] };
  next = { bot: "", name: "stepsbot", owner: OWNER, live: 2, status: "restored", failures24h: 7, version: 3, sets: [{ field: "migrations", live: 2, set: 2 }] };
  const done = await use({ bot: "stepsbot", dry_run: false, reason: "founder asked", steps: STEPS });
  assert.deepEqual([done.isError, done.structuredContent.status, done.structuredContent.sets], [undefined, "restored", [{ field: "migrations", live: 2, set: 2 }]]);
  assert.deepEqual(asked.at(-1)!.options, { dryRun: false, by: OPERATOR, via: "ops-mcp", reason: "founder asked", steps: STEPS });
  const audit = await one("select detail from ops_events where kind = 'ops_repair_migrations' order by id desc limit 1");
  assert.deepEqual(audit.detail, { by: OPERATOR, via: "mcp", bot: "stepsbot", dry_run: false, reason: "founder asked", steps: { migrations: 2 }, outcome: "ok", resolved: "b00000000000000r1", status: "restored", version: 3, problems: 0 });
});
