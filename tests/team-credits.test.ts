import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { Agents } from "@camelai/run";
import { EndUserCredits } from "../src/app/credits.ts";
import { CREDIT_MICRO_USD } from "../src/app/credit-skus.ts";
import { TeamCredits } from "../src/app/team-credits.ts";
import { Teams } from "../src/app/teams.ts";
import { ApiError, matcher, type Route } from "../src/api/http.ts";
import { registerTeamRoutes } from "../src/api/teams.ts";
import type { Session } from "../src/api/auth.ts";
import { fakeCamelRun, type FakeEndUser } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const unit = CREDIT_MICRO_USD;
const isApiError = (status: number, code?: string) => (error: unknown) => error instanceof ApiError && error.status === status && (!code || error.code === code);

/** The existing fake owns settings/entries/usage. This isolated proxy adds the atomic transfer contract only.
 * The actual ledger's lock ordering, lot expiry and concurrent debits are tested in camelRun's transfer suite. */
async function fixture(t: TestContext) {
  const fake = await fakeCamelRun();
  const held = new Map<string, number>();
  const transfers: Array<{ from: string; to: string; amount: number; key: string }> = [];
  const completed = new Map<string, { from: string; to: string; amount: number; result: unknown }>();
  let transferStatus = 200;
  const proxy = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const path = new URL(request.url!, "http://test").pathname;
      const match = /^\/v1\/end-users\/([^/]+)\/transfers$/.exec(path);
      const send = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
      if (match && request.method === "POST") {
        if (transferStatus !== 200) return send(transferStatus, { code: "NOT_FOUND", error: "Transfers are unavailable" });
        const from = decodeURIComponent(match[1]);
        const { to, amount, key, description } = JSON.parse(raw) as { to: string; amount: number; key: string; description?: string };
        transfers.push({ from, to, amount, key });
        const previous = completed.get(key);
        if (previous) {
          if (previous.from !== from || previous.to !== to || previous.amount !== amount) return send(409, { code: "IDEMPOTENCY_CONFLICT", error: "A different transfer used this key" });
          return send(200, { ...previous.result!, replayed: true });
        }
        const source = fake.endUser(from), target = fake.endUser(to);
        if (amount > source.balance - (held.get(from) ?? 0)) return send(409, { code: "INSUFFICIENT_BALANCE", error: "The balance is held or spent" });
        const parts: Array<{ amount: number; expiresAt: number | null }> = [];
        let left = amount, reserved = held.get(from) ?? 0;
        for (const lot of [...source.lots].sort((a, b) => a.expiresAt - b.expiresAt)) {
          const protectedAmount = Math.min(reserved, lot.remaining);
          reserved -= protectedAmount;
          const moved = Math.min(left, lot.remaining - protectedAmount);
          if (moved > 0) { parts.push({ amount: moved, expiresAt: lot.expiresAt }); lot.remaining -= moved; left -= moved; }
        }
        if (left > 0) parts.push({ amount: left, expiresAt: null });
        const append = (user: FakeEndUser, amount: number, kind: string, entryKey: string, peer: string) => {
          user.balance += amount;
          const entry = { id: user.ledger.length + 1, amount, kind, key: entryKey, reference: key, description, raw: 0, allowance: 0, writtenOff: 0, bucket: null, metadata: { peer }, balanceAfter: user.balance, createdAt: Date.now() };
          user.ledger.unshift(entry);
          return entry;
        };
        const debit = append(source, -amount, "spend", `${key}:out`, to);
        const credits = parts.map((part, index) => {
          const entryKey = `${key}:in:${index}`;
          const entry = append(target, part.amount, "grant", entryKey, from);
          if (part.expiresAt !== null) target.lots.push({ key: entryKey, amount: part.amount, remaining: part.amount, expiresAt: part.expiresAt, createdAt: Date.now() });
          return entry;
        });
        const result = { debit, credits, replayed: false };
        completed.set(key, { from, to, amount, result });
        return send(200, result);
      }
      const upstream = await fetch(`${fake.url}${request.url}`, {
        method: request.method,
        headers: { authorization: String(request.headers.authorization ?? ""), "content-type": "application/json" },
        ...(raw ? { body: raw } : {}),
      });
      const body = await upstream.json() as Record<string, unknown>;
      const user = /^\/v1\/end-users\/([^/]+)$/.exec(path);
      if (user && request.method === "GET") body.held = held.get(decodeURIComponent(user[1])) ?? 0;
      return send(upstream.status, body);
    } catch (error) { response.writeHead(500); response.end(JSON.stringify({ error: String(error) })); }
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve())); await fake.close(); });
  const { pool } = await testDatabase();
  const db = pool();
  const users = { alice: "710000000000000001", bob: "710000000000000002", outsider: "710000000000000003" };
  for (const [name, id] of Object.entries(users)) await db.query("insert into users(id,name) values($1,$2)", [id, name]);
  const teams = new Teams(db), team = await teams.create(users.alice, "Shared wallet");
  const invite = await teams.invite(users.alice, team.id, { userId: users.bob, role: "member" });
  await teams.accept(users.bob, invite.token);
  const credits = new EndUserCredits({ db, camelRun: { url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, apiKey: fake.apiKey }, builderDailyUsd: 1, botDailyUsd: 0.5, triageDailyUsd: 10, paid: true });
  await credits.configure();
  const wallet = new TeamCredits(teams, credits);
  const grant = async (user: string, amount: number, expiresAt?: number) => credits.camelRun.endUserEntry(user, { kind: "grant", amount: amount * unit, key: `purchase:${user}:${fake.endUser(user).ledger.length}`, ...(expiresAt ? { expiresAt } : {}) });
  type Context = { session: Session | null };
  const routes: Route<Context>[] = [];
  registerTeamRoutes((method, path, handler) => routes.push({ method, path, handler }), context => {
    if (!context.session) throw new ApiError(401, "unauthenticated", "Sign in");
    return context.session;
  }, teams, wallet);
  const post = async (user: string | null, payload: unknown) => {
    const path = `/api/teams/${team.id}/credits/transfers`, match = matcher(routes)("POST", path);
    assert.ok(match && "route" in match);
    return match.route.handler(new Request(`http://test${path}`, { method: "POST", body: JSON.stringify(payload) }), match.params, {
      session: user ? { id: "session", user: { id: user, name: "Person", avatarUrl: null } } : null,
    });
  };
  return { db, fake, held, transfers, users, teams, team, credits, wallet, grant, post, unavailable: () => { transferStatus = 404; } };
}

test("a member transfers their own purchased credits to the team's subject, with entries on both accounts", async t => {
  const f = await fixture(t), expiry = Date.now() + 86_400_000;
  await f.grant(f.users.bob, 10, expiry); await f.grant(f.users.bob, 10);
  await f.grant(f.users.alice, 100);
  const response = await f.post(f.users.bob, { credits: 15, requestId: "request-one" });
  assert.equal(response.status, 200);
  const balance = await response.json() as { balance: number; transferableCredits: number; lots: Array<{ credits: number; expiresAt: string | null }> };
  assert.equal(balance.balance, 15); assert.equal(balance.transferableCredits, 5);
  assert.deepEqual(balance.lots.map(lot => [lot.credits, lot.expiresAt]), [[10, new Date(expiry).toISOString()], [5, null]]);
  assert.equal(f.transfers[0].from, f.users.bob); assert.equal(f.transfers[0].to, f.team.billingSubject);
  assert.equal(f.transfers[0].amount, 15 * unit);
  assert.equal(f.fake.endUser(f.users.bob).balance, 5 * unit);
  assert.equal(f.fake.endUser(f.users.alice).balance, 100 * unit);
  assert.equal(f.fake.endUser(f.users.bob).ledger[0].amount, -15 * unit);
  assert.equal(f.fake.endUser(f.team.billingSubject).ledger.reduce((sum, entry) => sum + entry.amount, 0), 15 * unit);
  const audit = (await f.db.query("select actor,detail from team_audit where action='credits.transferred'")).rows;
  assert.equal(audit.length, 1); assert.equal(audit[0].actor, f.users.bob);
});

test("transfer replay is idempotent, conflicts cannot redirect it, and concurrent members retain separate keys", async t => {
  const f = await fixture(t);
  await f.grant(f.users.alice, 50); await f.grant(f.users.bob, 50);
  const requests = await Promise.all(Array.from({ length: 8 }, () => f.wallet.transfer(f.users.bob, f.team.id, { credits: 10, requestId: "same" })));
  assert.ok(requests.every(result => result.balance === 10));
  assert.equal(f.fake.endUser(f.users.bob).balance, 40 * unit);
  assert.equal(f.fake.endUser(f.team.billingSubject).balance, 10 * unit);
  assert.equal((await f.db.query("select id from team_audit where action='credits.transferred'")).rowCount, 1);
  await assert.rejects(f.wallet.transfer(f.users.bob, f.team.id, { credits: 11, requestId: "same" }), isApiError(409, "transfer_conflict"));
  await f.wallet.transfer(f.users.alice, f.team.id, { credits: 5, requestId: "same" });
  assert.notEqual(f.transfers[0].key, f.transfers.at(-1)!.key);
  assert.equal(f.fake.endUser(f.team.billingSubject).balance, 15 * unit);
});

test("held credit cannot be transferred, and authentication or membership cannot be spoofed in the body", async t => {
  const f = await fixture(t);
  await f.grant(f.users.bob, 20); f.held.set(f.users.bob, 15 * unit);
  assert.equal((await f.wallet.get(f.users.bob, f.team.id)).transferableCredits, 5);
  await assert.rejects(f.wallet.transfer(f.users.bob, f.team.id, { credits: 6, requestId: "held" }), isApiError(409, "insufficient_credits"));
  assert.equal(f.fake.endUser(f.users.bob).balance, 20 * unit);
  assert.equal(f.fake.endUser(f.team.billingSubject).balance, 0);
  assert.equal((await f.db.query("select id from team_audit where action='credits.transferred'")).rowCount, 0);
  await assert.rejects(f.post(null, { credits: 1, requestId: "signed-out" }), isApiError(401));
  await assert.rejects(f.post(f.users.outsider, { credits: 1, requestId: "outsider" }), isApiError(404));
  await assert.rejects(f.post(f.users.bob, { credits: 1, requestId: "spoof", from: f.users.alice }), isApiError(400));
  assert.equal(f.transfers.length, 1, "only the authorized held-credit attempt reaches camelRun");
  await f.wallet.transfer(f.users.bob, f.team.id, { credits: 5, requestId: "available" });
  assert.equal(f.fake.endUser(f.users.bob).balance, 15 * unit);
});

test("teams get no free builder pool, each bot retains its free pool, and exhausted team work is refused", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.fake.endUser(f.team.billingSubject).allowances, { builder: 0 });
  assert.equal((await f.credits.today(f.team.billingSubject, ["builder", "bot:first", "bot:second"])).today.buckets[0].allowance, 0);
  const pools = (await f.credits.today(f.team.billingSubject, ["bot:first", "bot:second"])).today.buckets;
  assert.deepEqual(pools.map(bucket => bucket.allowance), [500_000, 500_000]);
  await assert.rejects(new Agents(f.credits.options.camelRun).run({ input: "unfunded shared work", subject: f.team.billingSubject, bucket: "builder", dataCollection: "deny" }), /out of credit/);
  await f.grant(f.users.bob, 2); await f.wallet.transfer(f.users.bob, f.team.id, { credits: 2, requestId: "fund" });
  f.fake.charge(f.team.billingSubject, "builder", 10_000);
  assert.equal(f.fake.endUser(f.team.billingSubject).balance, 2 * unit - 17_500, "the team pays the normal markup");
  assert.equal(f.fake.endUser(f.users.bob).balance, 0, "the member only pays the explicit transfer");
});

test("an unavailable atomic transfer API fails closed without debiting the personal balance", async t => {
  const f = await fixture(t); await f.grant(f.users.bob, 10); f.unavailable();
  await assert.rejects(f.wallet.transfer(f.users.bob, f.team.id, { credits: 5, requestId: "unavailable" }), isApiError(503, "transfers_unavailable"));
  assert.equal(f.fake.endUser(f.users.bob).balance, 10 * unit);
  assert.equal(f.fake.endUser(f.team.billingSubject).balance, 0);
});
