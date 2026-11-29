// The operator's scan account route uses a real schema, including its user and audit rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { opsHandler } from "../src/ops/api.ts";
import { testDatabase } from "./storage-helpers.ts";

const SCAN_ACCOUNT_URL = "http://bots.test/ops/scan-account";
const TOKEN = randomBytes(32).toString("base64url");
const NAME = "drost-edge";
const REGULAR_USER = "300000000000000011";
const PREFIX_USER = "scan_00000000000000000000000000000000";
const BOT = "b0123456789abcdef";

test("scan accounts are managed by name through the operator API", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const ops = opsHandler({ db, token: TOKEN, node: "scan-account-test" });
  const post = async (body: unknown, token: string | null = TOKEN) => {
    const response = await ops(new Request(SCAN_ACCOUNT_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    }));
    assert.ok(response);
    return response;
  };
  const events = async () => (await db.query("select subject, detail from ops_events where kind = 'scan_account' order by id")).rows;
  const user = async (id: string) => (await db.query("select id, name from users where id = $1", [id])).rows[0];
  await db.query("insert into users (id, name) values ($1, $3), ($2, $3)", [REGULAR_USER, PREFIX_USER, NAME]);

  await t.test("only the operator bearer token can POST", async () => {
    const action = { action: "create", name: NAME };
    assert.equal((await post(action, null)).status, 401);
    assert.equal((await post(action, "wrong")).status, 401);
    const get = await ops(new Request(SCAN_ACCOUNT_URL, { headers: { authorization: `Bearer ${TOKEN}` } }));
    assert.equal(get?.status, 405);
    assert.deepEqual(await events(), []);
    assert.equal((await db.query("select count(*)::int as count from users")).rows[0].count, 2);
  });

  await t.test("create is stable by name, and removal protects regular users and owned bots", async () => {
    const created = await post({ action: "create", name: NAME });
    assert.equal(created.status, 200);
    const { account, changed } = await created.json() as { account: { id: string; name: string }; changed: boolean };
    assert.equal(changed, true);
    assert.match(account.id, /^scan_[0-9a-f]{32}$/);
    assert.notEqual(account.id, PREFIX_USER);
    assert.equal(account.name, NAME);
    assert.deepEqual(await user(account.id), account);

    const duplicate = await post({ action: "create", name: NAME });
    assert.equal(duplicate.status, 200);
    assert.deepEqual(await duplicate.json(), { account, changed: false });
    const list = await post({ action: "list" });
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).accounts, [account]);

    assert.equal((await post({ action: "remove", id: REGULAR_USER })).status, 400);
    assert.equal((await post({ action: "remove", id: PREFIX_USER })).status, 400);

    await db.query("insert into discord_bots (bot, name, manifest) values ($1, 'test bot', '{}')", [BOT]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [BOT, account.id]);
    assert.equal((await post({ action: "remove", name: NAME })).status, 409);
    assert.deepEqual(await user(account.id), account);
    assert.equal((await db.query("select owner from app_bots where bot = $1", [BOT])).rows[0].owner, account.id);

    await db.query("delete from app_bots where bot = $1", [BOT]);
    await db.query("insert into sessions (id, user_id, expires_at) values ('scan-session-fixture', $1, now() + interval '30 days')", [account.id]);
    await db.query("insert into scan_login_tokens (token_hash, user_id, expires_at) values ($1, $2, now() + interval '15 minutes')", [randomBytes(32).toString("hex"), account.id]);
    const removed = await post({ action: "remove", name: NAME });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { account, changed: true });
    assert.equal(await user(account.id), undefined);
    assert.deepEqual(await user(REGULAR_USER), { id: REGULAR_USER, name: NAME });
    assert.deepEqual(await user(PREFIX_USER), { id: PREFIX_USER, name: NAME });
    assert.equal((await db.query("select 1 from sessions where user_id = $1", [account.id])).rowCount, 0);
    assert.equal((await db.query("select 1 from scan_login_tokens where user_id = $1", [account.id])).rowCount, 0);

    const repeated = await post({ action: "remove", name: NAME });
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), { account: null, changed: false });
    assert.deepEqual((await (await post({ action: "list" })).json()).accounts, []);
    const audit = await events();
    assert.ok(!JSON.stringify(audit).includes(TOKEN), "the audit excludes the operator token");
    assert.deepEqual(audit, [
      { subject: account.id, detail: { action: "create", changed: true } },
      { subject: account.id, detail: { action: "create", changed: false } },
      { subject: null, detail: { action: "list", changed: false } },
      { subject: account.id, detail: { action: "remove", changed: false, reason: "owns_resources" } },
      { subject: account.id, detail: { action: "remove", changed: true } },
      { subject: null, detail: { action: "remove", changed: false } },
      { subject: null, detail: { action: "list", changed: false } },
    ]);
  });
});
