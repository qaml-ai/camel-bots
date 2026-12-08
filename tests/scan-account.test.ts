// The operator's scan account route uses a real schema, including its user and audit rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { Auth } from "../src/api/auth.ts";
import { OAuth } from "../src/api/oauth.ts";
import { OAuthCounts } from "../src/api/oauth-counts.ts";
import { MIGRATIONS, migrate, transaction } from "../src/db.ts";
import { opsHandler } from "../src/ops/api.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const SCAN_ACCOUNT_URL = "http://bots.test/ops/scan-account";
const TOKEN = randomBytes(32).toString("base64url");
const NAME = "drost-edge";
const REGULAR_USER = "300000000000000011";
const PREFIX_USER = "scan_00000000000000000000000000000000";
const BOT = "b0123456789abcdef";
const PUBLIC_URL = "https://bots.example";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

test("scan migrations can run while the live auth tables are being written", async () => {
  const { pool } = await testDatabase({ upTo: "202611292229" });
  const db = pool();
  const names = ["202611292230_scan_login_tokens.sql", "202611292237_scan_accounts.sql"];
  const directory = tempDir();
  for (const name of names) copyFileSync(join(MIGRATIONS, name), join(directory, name));
  await transaction(db, async writer => {
    await writer.query("lock table users, sessions in row exclusive mode");
    assert.deepEqual(await migrate(db, directory), names);
  });
});

test("scan accounts are managed by name through the operator API", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  const ops = opsHandler({ db, token: TOKEN, operator: tokenOperator(TOKEN), node: "scan-account-test" });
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
    const removed = await post({ action: "remove", name: NAME });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { account, changed: true });
    assert.equal(await user(account.id), undefined);
    assert.deepEqual(await user(REGULAR_USER), { id: REGULAR_USER, name: NAME });
    assert.deepEqual(await user(PREFIX_USER), { id: PREFIX_USER, name: NAME });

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

  await t.test("teardown revokes the session, scan tokens and OAuth grants in the same transaction", async () => {
    const { account } = await (await post({ action: "create", name: NAME })).json() as { account: { id: string; name: string } };
    const secret = randomBytes(32).toString("base64url");
    const auth = new Auth({ db, publicUrl: PUBLIC_URL, clientId: "discord", clientSecret: "fixture", sessionSecret: secret });
    const oauth = new OAuth({ db, auth, publicUrl: PUBLIC_URL, secret, counts: new OAuthCounts({ db, node: "scan-account-test" }) });
    const redirectUri = "https://client.example/callback";
    const client = oauth.register({ redirect_uris: [redirectUri], token_endpoint_auth_method: "none", client_name: "fixture" });
    const session = "scan-session-fixture", grant = "scan-grant-fixture";
    const access = `cbo_${randomBytes(32).toString("base64url")}`, refresh = `cbr_${randomBytes(32).toString("base64url")}`;
    const code = `cbc_${randomBytes(32).toString("base64url")}`, verifier = randomBytes(32).toString("base64url");

    await db.query("insert into sessions (id, user_id, expires_at) values ($1, $2, now() + interval '30 days')", [session, account.id]);
    await db.query(`insert into scan_login_tokens (token_hash, user_id, expires_at, used_at, session_id) values
      ($1, $3, now() + interval '15 minutes', now(), $4), ($2, $3, now() + interval '15 minutes', null, null)`,
    [randomBytes(32).toString("hex"), randomBytes(32).toString("hex"), account.id, session]);
    await db.query("insert into mcp_grants (id, owner, client_id, client_name) values ($1, $2, $3, 'fixture')", [grant, account.id, client.client_id]);
    await db.query(`insert into mcp_tokens (sha256, kind, grant_id, expires_at, data) values
      ($1, 'access', $5, now() + interval '1 hour', null), ($2, 'refresh', $5, now() + interval '1 day', null),
      ($3, 'code', null, now() + interval '10 minutes', $6), ($4, 'code', null, now() + interval '10 minutes', $7)`,
    [sha(access), sha(refresh), sha(code), "unrelated-code-fixture", grant, {
      owner: account.id, clientId: client.client_id, redirectUri, challenge: createHash("sha256").update(verifier).digest("base64url"), resource: "bots",
    }, { owner: REGULAR_USER }]);

    const browser = new Request(`${PUBLIC_URL}/api/me`, { headers: { cookie: auth.cookie(auth.seal(session), 10).split(";", 1)[0] } });
    assert.equal((await auth.session(browser))?.user.id, account.id);
    assert.equal((await oauth.authenticate(`Bearer ${access}`))?.owner, account.id);

    // A failure at the last write rolls the entire teardown back, including unexchanged OAuth codes.
    await db.query(`alter table ops_events add constraint scan_account_test_audit check
      (kind <> 'scan_account' or detail->>'action' <> 'remove') not valid`);
    assert.equal((await post({ action: "remove", name: NAME })).status, 500);
    assert.equal((await auth.session(browser))?.user.id, account.id);
    assert.equal((await oauth.authenticate(`Bearer ${access}`))?.owner, account.id);
    assert.equal((await db.query("select 1 from scan_accounts where user_id = $1", [account.id])).rowCount, 1);
    assert.equal((await db.query("select 1 from scan_login_tokens where user_id = $1", [account.id])).rowCount, 2);
    assert.equal((await db.query("select 1 from mcp_tokens where sha256 = $1", [sha(code)])).rowCount, 1);
    await db.query("alter table ops_events drop constraint scan_account_test_audit");

    assert.equal((await post({ action: "remove", name: NAME })).status, 200);
    assert.equal(await auth.session(browser), null);
    assert.equal(await oauth.authenticate(`Bearer ${access}`), undefined);
    assert.equal((await db.query("select 1 from sessions where user_id = $1", [account.id])).rowCount, 0);
    assert.equal((await db.query("select 1 from scan_accounts where user_id = $1", [account.id])).rowCount, 0);
    assert.equal((await db.query("select 1 from scan_login_tokens where user_id = $1", [account.id])).rowCount, 0);
    assert.equal((await db.query("select 1 from mcp_grants where owner = $1", [account.id])).rowCount, 0);
    assert.equal((await db.query("select 1 from mcp_tokens where grant_id = $1 or sha256 = $2", [grant, sha(code)])).rowCount, 0);
    assert.equal((await db.query("select 1 from mcp_tokens where sha256 = 'unrelated-code-fixture'")).rowCount, 1);

    const forms: Record<string, string>[] = [
      { grant_type: "refresh_token", refresh_token: refresh },
      { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri },
    ];
    for (const form of forms) {
      const response = await oauth.handle(new Request(`${PUBLIC_URL}/oauth/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: client.client_id, ...form }),
      }));
      assert.equal(response?.status, 400);
      assert.equal((await response.json()).error, "invalid_grant");
    }
  });
});
