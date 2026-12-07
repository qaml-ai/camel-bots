// The scanner's URL at the Cloudflare boundary, and its signed request to a real node with Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleScanLogin } from "../cloudflare-worker/scan-login/scan-login.ts";
import { mintScanLoginToken } from "../src/api/scan-login-tokens.ts";
import { createNode, type BotsNode, type NodeConfig } from "../src/app/index.ts";
import { transaction } from "../src/db.ts";
import { manageScanAccount } from "../src/ops/scan-account.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { SCAN_LOGIN_HASH_HEADER, SCAN_LOGIN_IP_HEADER, SCAN_LOGIN_PROOF_HEADER, scanLoginTokenHash } from "../src/api/scan-login-shared.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { sessionOf } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const CIDR_IP = "203.0.113.9";
const EXACT_IP = "203.0.113.10";
const SECRET = randomBytes(32).toString("base64url");
const PUBLIC_URL = "https://bots.example";
const PATH = "/__scan/login";

async function noToken(response: Response, token: string) {
  assert.ok(!JSON.stringify([...response.headers]).includes(token), "response headers must exclude the token");
  const body = await response.text();
  assert.ok(!body.includes(token), "response body must exclude the token");
  return body;
}

async function refused(response: Response, token: string) {
  const body = await noToken(response, token);
  assert.equal(response.status, 403);
  assert.ok(!sessionOf(response), "a refusal sets no session cookie");
  return body;
}

test("scan login at the edge and on the app node", async t => {
  const { pool, schema } = await testDatabase();
  const db = pool();
  const provisioned = await manageScanAccount(db, { action: "create", name: "Scan account" });
  assert.ok("account" in provisioned && provisioned.account);
  const { id: user, name: accountName } = provisioned.account;
  const discord = await new FakeRest().start();
  discord.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const camelRun = await fakeCamelRun();
  const workerd = new LocalWorkerdExec();
  const nodes: BotsNode[] = [];
  t.after(async () => {
    await Promise.all(nodes.map(node => node.crash().catch(() => {})));
    workerd.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });

  const staticDir = tempDir();
  writeFileSync(join(staticDir, "index.html"), "<html>web app</html>");
  const auth = { publicUrl: PUBLIC_URL, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", staticDir };
  const enabled = { ...auth, scanLogin: { secret: SECRET, user, ips: `${CIDR_IP}/32, ${EXACT_IP}` } };
  const start = async (name: string, web: NodeConfig["web"]) => {
    const node = await createNode({
      node: name, database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: workerd, web,
      discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
      camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
      ops: { watch: false },
    });
    nodes.push(node);
    return node;
  };

  const issue = () => transaction(db, sql => mintScanLoginToken(sql, SECRET, user));
  const mint = async () => {
    const minted = await issue();
    assert.ok(minted, "the configured scan account can mint a token");
    return minted.token;
  };
  const url = (base: string, token: string) => `${base}${PATH}?${new URLSearchParams({ t: token })}`;
  // At this boundary CF-Connecting-IP is written by Cloudflare. The Worker strips the query before fetching the node.
  const scan = async (node: BotsNode, token: string, headers: HeadersInit = { "cf-connecting-ip": CIDR_IP }) => {
    let forwarded: Request | undefined;
    const response = await handleScanLogin(new Request(url(PUBLIC_URL, token), { headers }), { SCAN_LOGIN_SECRET: SECRET }, async (input, init) => {
      forwarded = new Request(input, init);
      const origin = new URL(forwarded.url);
      return fetch(new URL(`${origin.pathname}${origin.search}`, node.url), { method: forwarded.method, headers: forwarded.headers, redirect: "manual" });
    });
    assert.ok(forwarded, "the Worker reached the origin");
    const origin = new URL(forwarded.url);
    assert.ok(!origin.search, "origin URL must have no query string");
    assert.ok(!JSON.stringify([...forwarded.headers]).includes(token), "origin headers must exclude the token");
    assert.equal(origin.pathname, PATH);
    return response;
  };

  await t.test("the ingress Worker rejects suffix paths without forwarding their query", async () => {
    const token = await mint();
    const response = await handleScanLogin(new Request(`${PUBLIC_URL}${PATH}/other?t=${token}`),
      { SCAN_LOGIN_SECRET: SECRET }, async () => assert.fail("the Worker must not reach the origin"));
    await noToken(response, token);
    assert.equal(response.status, 404);
  });
  await t.test("the ingress Worker refuses subrequests by cf-worker, and not plain x-real-ip", async () => {
    const token = await mint();
    // cf-worker is what Cloudflare adds to fetch subrequests.
    let reached = false;
    const refusedResponse = await handleScanLogin(
      new Request(url(PUBLIC_URL, token), { headers: { "cf-connecting-ip": CIDR_IP, "cf-worker": "worker.example" } }),
      { SCAN_LOGIN_SECRET: SECRET }, async () => { reached = true; return new Response(null); });
    await refused(refusedResponse, token);
    assert.equal(reached, false, "a subrequest never reaches the origin");
    // x-real-ip alone must pass: the edge sets it on ordinary external requests too, so refusing it would refuse
    // every real scan (observed live).
    const forwarded = await handleScanLogin(
      new Request(url(PUBLIC_URL, token), { headers: { "cf-connecting-ip": CIDR_IP, "x-real-ip": CIDR_IP } }),
      { SCAN_LOGIN_SECRET: SECRET }, async () => new Response(null, { status: 204 }));
    assert.equal(forwarded.status, 204, "an ordinary request with x-real-ip is forwarded");
  });
  await t.test("404 with scan login unset even when the web app is served", async () => {
    const node = await start("scan-login-off", auth);
    assert.equal((await fetch(node.url)).status, 200);
    const token = await mint();
    const response = await scan(node, token);
    await noToken(response, token);
    assert.equal(response.status, 404);
  });

  const node = await start("scan-login-on", enabled);
  await t.test("a configured account must have scan membership when it mints or redeems", async () => {
    const token = await mint();
    const hash = await scanLoginTokenHash(SECRET, token);
    await db.query("delete from scan_accounts where user_id = $1", [user]);
    try {
      assert.ok((await issue()) === null, "mint refuses an account without scan membership");
      await refused(await scan(node, token), token);
      const { rows: [pending] } = await db.query("select used_at from scan_login_tokens where token_hash = $1", [hash]);
      assert.equal(pending?.used_at, null);
    } finally {
      await db.query("insert into scan_accounts (user_id, name) values ($1, $2)", [user, accountName]);
    }
  });
  await t.test("403 for malformed, unknown, or expired tokens with the same body", async () => {
    const expired = await mint();
    await db.query("update scan_login_tokens set expires_at = now() - interval '1 second' where token_hash = $1", [await scanLoginTokenHash(SECRET, expired)]);
    const malformed = "not-a-valid-token";
    const unknown = randomBytes(32).toString("base64url");
    const body = await refused(await scan(node, malformed), malformed);
    assert.equal(await refused(await scan(node, unknown), unknown), body);
    assert.equal(await refused(await scan(node, expired), expired), body);
  });

  await t.test("a valid token needs the allowed IP and the edge signature, then stays usable until it expires", async t => {
    const logs: string[] = [];
    for (const level of ["log", "error", "warn"] as const) t.mock.method(console, level, (...args: unknown[]) => logs.push(args.map(String).join(" ")));
    const token = await mint();
    const hash = await scanLoginTokenHash(SECRET, token);
    const { rows: [minted] } = await db.query(`
      select token_hash, used_at, expires_at > now() and expires_at <= now() + interval '15 minutes' as valid_ttl
      from scan_login_tokens where token_hash = $1`, [hash]);
    assert.ok(minted && minted.token_hash === hash && minted.used_at === null && minted.valid_ttl, "minted token is hashed, unspent, and valid for at most 15 minutes");
    const wrongIp = await scan(node, token, { "cf-connecting-ip": "203.0.113.11", "x-forwarded-for": CIDR_IP });
    const forbidden = await refused(wrongIp, token);
    const direct = await fetch(url(node.url, token), { redirect: "manual", headers: { "cf-connecting-ip": CIDR_IP } });
    assert.equal(await refused(direct, token), forbidden);
    const forged = await fetch(`${node.url}${PATH}`, {
      redirect: "manual",
      headers: { [SCAN_LOGIN_IP_HEADER]: CIDR_IP, [SCAN_LOGIN_HASH_HEADER]: hash, [SCAN_LOGIN_PROOF_HEADER]: "0".repeat(64) },
    });
    assert.equal(await refused(forged, token), forbidden);

    const response = await scan(node, token, { "cf-connecting-ip": CIDR_IP, referer: url(PUBLIC_URL, token) });
    await noToken(response, token);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "/");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    const session = sessionOf(response);
    assert.ok(session, "sets the host-locked session cookie");
    assert.ok(response.headers.getSetCookie().includes(`${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`), "uses the normal cookie attributes");
    const me = await fetch(`${node.url}/api/me`, { headers: { cookie: session } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).id, user);
    // A scanner may spend its first request on a client that drops the cookie (a fingerprint pass before the crawl).
    // The token must therefore still redeem until it expires, from the allowed IP only.
    const again = await scan(node, token);
    assert.equal(again.status, 303);
    await noToken(again, token);

    const { rows: [spent] } = await db.query("select used_at from scan_login_tokens where token_hash = $1", [hash]);
    assert.ok(spent.used_at instanceof Date);
    const { rows: [saved] } = await db.query(`
      select s.discord_tokens is null as no_discord_tokens, extract(epoch from s.expires_at - s.created_at) = 2592000 as normal_lifetime
      from sessions s join scan_login_tokens t on t.session_id = s.id
      where s.user_id = $1 and t.token_hash = $2`, [user, hash]);
    assert.deepEqual(saved, { no_discord_tokens: true, normal_lifetime: true });
    const { rows } = await db.query("select subject, detail from ops_events where kind = 'scan_login'");
    assert.ok(!JSON.stringify(rows).includes(token), "audit excludes the token");
    // Two redemptions of the same token (the replay above) each record their own audit row.
    assert.deepEqual(rows, [
      { subject: user, detail: { ip: CIDR_IP, tokenHashPrefix: hash.slice(0, 12) } },
      { subject: user, detail: { ip: CIDR_IP, tokenHashPrefix: hash.slice(0, 12) } },
    ]);
    assert.ok(logs.every(line => !line.includes(token) && !line.includes(SECRET)), "logs exclude the token and secret");
  });

  await t.test("simultaneous redemption by two nodes serializes on the token row", async () => {
    const other = await start("scan-login-other", enabled);
    const token = await mint();
    const headers = { "cf-connecting-ip": EXACT_IP };
    const { rows: [before] } = await db.query("select count(*)::int as count from sessions where user_id = $1", [user]);
    const responses = await Promise.all([scan(node, token, headers), scan(other, token, headers)]);
    await Promise.all(responses.map(response => noToken(response, token)));
    assert.deepEqual(responses.map(response => response.status).sort(), [303, 303]);
    assert.equal(responses.filter(response => sessionOf(response)).length, 2);
    const { rows: [after] } = await db.query("select count(*)::int as count from sessions where user_id = $1", [user]);
    assert.equal(after.count - before.count, 2);
  });

  await t.test("rate limiting is per IP and does not spend the token", async t => {
    const nextMinute = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
    t.mock.method(Date, "now", () => nextMinute);
    const headers = { "cf-connecting-ip": EXACT_IP };
    const malformed = "not-a-valid-token";
    for (let i = 0; i < 60; i++) await refused(await scan(node, malformed, headers), malformed);

    const token = await mint();
    const limited = await scan(node, token, headers);
    await noToken(limited, token);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    const allowed = await scan(node, token);
    await noToken(allowed, token);
    assert.equal(allowed.status, 303);
  });

  await t.test("redemption waits for a concurrent ban and leaves the token unspent", async () => {
    const token = await mint();
    const hash = await scanLoginTokenHash(SECRET, token);
    let redemption: Promise<Response> | undefined;
    try {
      await transaction(db, async ban => {
        await ban.query("select id from users where id = $1 for update", [user]);
        await ban.query("update users set banned_at = now() where id = $1", [user]);
        await ban.query("delete from sessions where user_id = $1", [user]);
        const { rows: [{ pid }] } = await ban.query("select pg_backend_pid() as pid");
        redemption = scan(node, token);
        const deadline = Date.now() + 5_000;
        while (!(await db.query(`select 1 from pg_stat_activity
          where application_name = $1 and $2 = any(pg_blocking_pids(pid))`, [schema, pid])).rowCount) {
          assert.ok(Date.now() < deadline, "redemption reaches the locked account row before the ban commits");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      });
      assert.ok(redemption);
      await refused(await redemption, token);
      const { rows: [pending] } = await db.query("select used_at from scan_login_tokens where token_hash = $1", [hash]);
      assert.equal(pending?.used_at, null);
      assert.equal((await db.query("select 1 from sessions where user_id = $1", [user])).rowCount, 0);
    } finally {
      await redemption?.catch(() => {});
      await db.query("update users set banned_at = null where id = $1", [user]);
    }
    const allowed = await scan(node, token);
    await noToken(allowed, token);
    assert.equal(allowed.status, 303);
  });
});
