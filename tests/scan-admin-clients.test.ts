import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runScanAccount } from "../scripts/scan-account.ts";
import { runScanLogin } from "../scripts/scan-login.ts";
import { scanLoginTokenHash } from "../src/api/scan-login-shared.ts";
import { manageScanAccount } from "../src/ops/scan-account.ts";
import { TEST_DATABASE_URL, tempDir, testDatabase } from "./storage-helpers.ts";

const BASE = "https://staging.example";
const ENDPOINT = `${BASE}/ops/admin/mcp`;
const ADMIN_TOKEN = randomBytes(32).toString("base64url");

function captureOutput(t: TestContext) {
  const stdout: string[] = [], stderr: string[] = [];
  t.mock.method(console, "log", (text: string) => stdout.push(text));
  t.mock.method(console, "error", (text: string) => stderr.push(text));
  return { stdout, stderr };
}

function mockAdmin(reply: (name: string) => Response) {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const fetchAdmin: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, ENDPOINT);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.ok(request.headers.get("authorization") === `Bearer ${ADMIN_TOKEN}`, "sets the admin bearer token");
    assert.equal(request.headers.get("accept"), "application/json, text/event-stream");
    assert.equal(request.headers.get("content-type"), "application/json");
    const body = await request.json();
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.method, "tools/call");
    assert.equal(body.id, 1);
    calls.push(body.params);
    return reply(body.params.name);
  };
  return { calls, fetchAdmin };
}

const success = (structuredContent: Record<string, unknown>) => Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent } });

test("scan-account uses the selected admin endpoint for create, list, and remove", async t => {
  const { stdout, stderr } = captureOutput(t);
  const account = { id: "scan_1234", name: "engagement" };
  const { calls, fetchAdmin } = mockAdmin(name => name === "scan_account_list" ?
    success({ accounts: [account] }) : success({ account, changed: true }));
  const env = { OPS_URL: ENDPOINT, OPS_ADMIN_TOKEN: ADMIN_TOKEN };

  assert.equal(await runScanAccount(["create", "engagement", "--ops-url", BASE], { ...env, OPS_URL: "http://wrong.example" }, fetchAdmin), 0);
  assert.equal(await runScanAccount(["list"], env, fetchAdmin), 0);
  assert.equal(await runScanAccount(["remove", "engagement"], env, fetchAdmin), 0);
  assert.deepEqual(calls, [
    { name: "scan_account_create", arguments: { name: "engagement" } },
    { name: "scan_account_list", arguments: {} },
    { name: "scan_account_remove", arguments: { name: "engagement" } },
  ]);
  assert.deepEqual(stdout.map(line => JSON.parse(line)), [{ account, changed: true }, { accounts: [account] }, { account, changed: true }]);
  assert.deepEqual(stderr, []);
});

test("scan-login writes the remotely minted token only to a new 0600 file", async t => {
  const { stdout, stderr } = captureOutput(t);
  const dir = await mkdtemp(join(tmpdir(), "scan-admin-client-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, "token");
  const token = randomBytes(32).toString("base64url");
  const hashPrefix = "fedcba987654";
  const { calls, fetchAdmin } = mockAdmin(() => success({ token, hashPrefix, expiresInSeconds: 900 }));
  const env = { OPS_ADMIN_TOKEN: ADMIN_TOKEN };

  assert.equal(await runScanLogin([output, "--ops-url", ENDPOINT], env, fetchAdmin), 0);
  assert.deepEqual(calls, [{ name: "scan_login_mint", arguments: {} }]);
  assert.ok((await readFile(output, "utf8")) === `${token}\n`, "the private file contains the correct token");
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  assert.equal(stdout.length, 1);
  assert.ok(stdout[0].includes(hashPrefix), "prints the safe hash prefix for revocation");
  assert.ok(!stdout[0].includes(token) && !stdout[0].includes(ADMIN_TOKEN), "credentials stay out of output");
  assert.deepEqual(stderr, []);

  assert.equal(await runScanLogin([output], { ...env, OPS_URL: BASE }, fetchAdmin), 1);
  assert.equal(calls.length, 1, "existing output prevents a mint request");
  assert.ok((await readFile(output, "utf8")) === `${token}\n`, "existing file stays intact");
});

test("scan-login audits a direct mint and refuses to mint for an ordinary user", async t => {
  const { stdout } = captureOutput(t);
  const { pool, schema } = await testDatabase();
  const db = pool();
  const created = await manageScanAccount(db, { action: "create", name: "CLI scanner" });
  assert.ok("account" in created && created.account);
  const url = new URL(TEST_DATABASE_URL);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const secret = randomBytes(32).toString("base64url");
  const env = { DATABASE_URL: url.href, SCAN_LOGIN_SECRET: secret };
  const directory = tempDir();
  const output = join(directory, "scan-token");
  assert.equal(await runScanLogin([output], { ...env, SCAN_LOGIN_USER: created.account.id }), 0);
  const token = (await readFile(output, "utf8")).trim();
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(token));
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  assert.ok(stdout.every(line => !line.includes(token) && !line.includes(secret)));
  const hash = await scanLoginTokenHash(secret, token);
  const { rows } = await db.query("select subject, detail, node from ops_events where kind = 'scan_login_minted' and subject = $1", [created.account.id]);
  assert.ok(rows.length === 1 && !JSON.stringify(rows).includes(token));
  assert.deepEqual(rows, [{ subject: created.account.id, detail: { tokenHashPrefix: hash.slice(0, 12) }, node: "scan-login-cli" }]);

  const ordinary = "pw_not_a_scanner";
  await db.query("insert into users (id, name) values ($1, 'Ordinary user')", [ordinary]);
  const refused = join(directory, "refused-token");
  assert.equal(await runScanLogin([refused], { ...env, SCAN_LOGIN_USER: ordinary }), 1);
  await assert.rejects(stat(refused), { code: "ENOENT" });
  assert.equal((await db.query("select 1 from scan_login_tokens where user_id = $1", [ordinary])).rowCount, 0);
});

test("the admin clients refuse unsafe URLs and server errors without printing credentials", async t => {
  const { stdout, stderr } = captureOutput(t);
  const dir = await mkdtemp(join(tmpdir(), "scan-admin-client-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, "token");
  const { calls, fetchAdmin } = mockAdmin(() => Response.json({
    jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: ADMIN_TOKEN }] },
  }));
  const env = { OPS_ADMIN_TOKEN: ADMIN_TOKEN, DATABASE_URL: "unused" };

  assert.equal(await runScanAccount(["list"], { ...env, OPS_URL: "http://staging.example" }, fetchAdmin), 2);
  assert.equal(await runScanLogin([output, "--ops-url", `${ENDPOINT}?bad=1`], env, fetchAdmin), 2);
  assert.equal(await runScanAccount(["list"], { OPS_URL: ENDPOINT, DATABASE_URL: "unused" }, fetchAdmin), 2);
  assert.deepEqual(calls, []);

  assert.equal(await runScanLogin([output], { ...env, OPS_URL: ENDPOINT }, fetchAdmin), 1);
  assert.deepEqual(calls, [{ name: "scan_login_mint", arguments: {} }]);
  await assert.rejects(stat(output), { code: "ENOENT" });
  assert.equal(stderr.at(-1), "Could not mint and write a scan login token through the ops admin endpoint.");
  assert.deepEqual(stdout, []);
  assert.ok(stderr.every(line => !line.includes(ADMIN_TOKEN)), "server error text stays out of output");
});
