import assert from "node:assert/strict";
import { test } from "node:test";
import { Auth } from "../src/api/auth.ts";
import { Builder } from "../src/api/builder.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import type { Db } from "../src/db.ts";
import { RequestScope } from "../cloudflare-worker/src/request-scope.ts";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** Fails on either starting or completing a query after the request's pool has closed. */
function scopedDb(run: (sql: string) => Promise<unknown[]> | unknown[]) {
  let ended = false;
  const queries: string[] = [];
  const db = {
    async query(sql: string) {
      assert.equal(ended, false, `query started after db.end(): ${sql}`);
      queries.push(sql);
      const rows = await run(sql);
      assert.equal(ended, false, `query completed after db.end(): ${sql}`);
      return { rows, rowCount: rows.length };
    },
    async end() { ended = true; },
  } as unknown as Db;
  return { db, queries, ended: () => ended };
}

test("OAuth signup tracks its Discord read and both later database queries before the pool closes", async t => {
  const guilds = gate();
  const attribution = gate();
  const attributionStarted = gate();
  const { db, ended, queries } = scopedDb(async sql => {
    if (sql.includes("returning verifier")) return [{ verifier: "verifier", next: null, idea_prompt: null, idea_ref: null, journey_visitor_id: null, terms_version: null, start: null, referral_code: null }];
    if (sql.includes("returning (xmax = 0) as inserted")) return [{ inserted: true }];
    if (sql.includes("with ours as")) {
      attributionStarted.resolve();
      await attribution.promise;
      return [{ servers: 0 }];
    }
    if (sql.includes("select count(*)::int as n from discord_guilds")) return [{ n: 0 }];
    return [];
  });
  const scope = new RequestScope("signup");
  scope.defer(() => db.end());
  const tracked: string[] = [];
  const auth = new Auth({
    db, publicUrl: "https://bots.example", clientId: "test", clientSecret: "test", sessionSecret: "x".repeat(32),
    background(task, label) { tracked.push(label!); scope.fork(task, label); },
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ access_token: "test-access", scope: "identify", expires_in: 60 }));
  t.mock.method(auth, "discord", async (_access: string, path: string) => {
    if (path === "/users/@me") return { id: "300000000000000001", username: "test" };
    assert.equal(path, "/users/@me/guilds");
    await guilds.promise;
    return [];
  });
  const authorize = await auth.start();
  const url = new URL(`https://bots.example/auth/discord/callback?code=test&state=${new URL(authorize).searchParams.get("state")}`);
  const signed = await auth.finish(url, new Request(url, { headers: { cookie: auth.startCookie(authorize)!.split(";")[0]! } }));
  assert.equal(signed.held, false);
  assert.ok(!signed.held && signed.signupContext);
  assert.deepEqual(tracked, ["signup-context"]);

  const waiting: Promise<unknown>[] = [];
  await scope.close({ waitUntil(task) { waiting.push(task); } });
  assert.equal(ended(), false, "the response returned while Discord was pending");
  guilds.resolve();
  await attributionStarted.promise;
  assert.equal(ended(), false, "attribution's delayed database work still owns the pool");
  attribution.resolve();
  await Promise.all(waiting);
  assert.equal(queries.filter(sql => sql.includes("with ours as")).length, 1);
  assert.equal(queries.filter(sql => sql.includes("select count(*)::int as n from discord_guilds")).length, 1);
  assert.equal(ended(), true);
});

test("Builder.admit tracks the entire delayed preview-to-spend chain before db.end", async () => {
  const preview = gate();
  const spend = gate();
  const spendStarted = gate();
  const { db, ended, queries } = scopedDb(async sql => {
    if (sql.includes("select banned_at")) return [{ banned_at: null }];
    if (sql.includes("select count(*)::int as n")) return [{ n: 0 }];
    if (sql.includes("update builder_agents set spend_day")) return [{ day: "2026-11-29", spend_before: 0 }];
    if (sql.includes("select usd from builder_preview_spend")) { await preview.promise; return [{ usd: 0.05 }]; }
    if (sql.includes("insert into builder_spend_daily")) { spendStarted.resolve(); await spend.promise; return []; }
    throw new Error(`Unexpected query: ${sql}`);
  });
  const scope = new RequestScope("builder");
  scope.defer(() => db.end());
  const builder = new Builder({
    db, auth: null as never, bots: null as never, publicUrl: "https://bots.example",
    camelRun: { url: "https://run.example", apiKey: "test" },
    v2Tenant: { tenantId: "test", apiKey: "test", url: "https://run.example/v2" },
    credits: { today: async () => ({ available: 0, today: { buckets: [{ bucket: "builder", allowance: 1_000_000, allowanceSpent: 200_000, allowanceLeft: 800_000, paidSpent: 0 }] } }) } as never,
    background: (task, label) => scope.fork(task, label),
  });
  assert.equal(await builder.admit("owner", "agent", "web", false), null);
  assert.equal(scope.size, 1);
  const waiting: Promise<unknown>[] = [];
  await scope.close({ waitUntil(task) { waiting.push(task); } });
  assert.equal(ended(), false);
  preview.resolve();
  await spendStarted.promise;
  assert.equal(ended(), false, "the spend write starts after the response and retains the pool");
  spend.resolve();
  await Promise.all(waiting);
  assert.equal(queries.filter(sql => sql.includes("insert into builder_spend_daily")).length, 1);
  assert.equal(ended(), true);
});

test("a new account's allowance work belongs to EndUserCredits.settled before db.end", async t => {
  const allowance = gate();
  const { db, ended } = scopedDb(() => []);
  const credits = new EndUserCredits({
    db, camelRun: { url: "https://run.example", apiKey: "test" }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1,
  });
  t.mock.method(credits, "applyAllowances", async () => {
    await allowance.promise;
    await db.query("allowances written after signup returns");
  });
  const scope = new RequestScope("signup-allowances");
  scope.defer(() => db.end());
  scope.defer(() => credits.settled());
  credits.accountCreated("owner");
  const waiting: Promise<unknown>[] = [];
  await scope.close({ waitUntil(task) { waiting.push(task); } });
  assert.equal(ended(), false);
  allowance.resolve();
  await Promise.all(waiting);
  assert.equal(ended(), true);
});
