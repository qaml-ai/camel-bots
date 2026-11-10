import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type pg from "pg";
import { OPS_MCP_USERS } from "../src/ops/mcp.ts";
import { expireFreeCredits, expiryTeam } from "../scripts/expire-free-credits.ts";
import { freeCreditsToMark } from "../src/app/credits.ts";
import { CREDIT_MICRO_USD as C } from "../src/app/credit-skus.ts";
import type { EndUserLot } from "../src/app/camelrun.ts";

const NOW = Date.parse("2026-11-10T18:00:00Z");
const lot = (remaining: number, expiresAt: number | null, key: string | null = "plus"): EndUserLot => ({
  key, amount: remaining, remaining, expiresAt, createdAt: NOW,
});

test("existing free credits: keep live lots and every bought credit, ignoring expired lots and the synthetic remainder", () => {
  assert.equal(freeCreditsToMark(100 * C, [], 0, NOW), 100 * C, "no lots");
  assert.equal(freeCreditsToMark(100 * C, [lot(40 * C, NOW + 1)], 20 * C, NOW), 40 * C, "Plus and bought");
  assert.equal(freeCreditsToMark(100 * C, [lot(80 * C, NOW + 1)], 30 * C, NOW), 0, "unlotted below bought");
  assert.equal(freeCreditsToMark(100 * C, [lot(40 * C, NOW - 1), lot(10 * C, NOW)], 0, NOW), 100 * C, "expired lots");
  assert.equal(freeCreditsToMark(-10 * C, [], 0, NOW), 0, "negative balance");
  assert.equal(freeCreditsToMark(100 * C, [lot(40 * C, NOW + 1), lot(60 * C, null, null)], 20 * C, NOW), 40 * C);
});

const script = fileURLToPath(new URL("../scripts/expire-free-credits.ts", import.meta.url));
function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    execFile(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", script, ...args], {
      env: { ...process.env, ...env }, timeout: 30_000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: Number(error?.code ?? 0), output: stdout + stderr });
    });
  });
}

test("the one-off refuses missing, invalid and out-of-range expiry dates before doing any work", async () => {
  for (const args of [
    ["--apply"], ["--apply", "--expires", "tomorrow"], ["--expires", "2026-11-10"],
    ["--apply", "--expires", new Date(Date.now() + 3_600_000).toISOString()],
    ["--apply", "--expires", new Date(Date.now() + 61 * 86_400_000).toISOString()], ["--concurrency", "0"],
  ]) assert.equal((await run(args)).code, 2);
});

test("the one-off pages, protects packs, retries, resumes and reports only anonymous totals", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(readFileSync(new URL("../migrations/134_paid_credits.sql", import.meta.url), "utf8"));
  const expiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const expiresAt = Date.parse(expiry);
  const people = new Map<string, { balance: number; lots: EndUserLot[] }>([
    ["person-free", { balance: 100 * C, lots: [] }],
    ["person-buyer", { balance: 100 * C, lots: [lot(20 * C, expiresAt)] }],
    ["person-spent-buyer", { balance: 10 * C, lots: [] }],
    ["person-small", { balance: C - 1, lots: [] }],
    ["person-moving", { balance: 50 * C, lots: [] }],
    ["person-done", { balance: 50 * C, lots: [] }],
    ["team-private", { balance: 100 * C, lots: [] }],
    ["pw_private", { balance: 100 * C, lots: [] }],
  ]);
  for (let i = 0; i < 194; i++) people.set(`zero-private-${i}`, { balance: 0, lots: [] });
  for (const [owner, product, credits, isTest, deleted, granted] of [
    ["person-buyer", "small", 30, false, false, true],
    ["person-buyer", "large", 10, false, false, true],
    ["person-buyer", "plan", 1250, false, false, true],
    ["person-buyer", "small", 999, true, false, true],
    ["person-buyer", "small", 999, false, true, true],
    ["person-buyer", "small", 999, false, false, false],
    ["person-spent-buyer", "small", 30, false, false, true],
    ["person-moving", "small", 20, false, false, true],
  ] as const) {
    await db.query(`insert into credit_purchases (entitlement, owner, sku, product, type, credits, test, deleted, granted_at)
      values (gen_random_uuid()::text, $1, 'sku', $2, 8, $3, $4, $5, case when $6 then now() end)`, [owner, product, credits, isTest, deleted, granted]);
  }
  const marks: Array<{ owner: string; key: string; amount: number; expiresAt: number }> = [];
  const reads: string[] = [];
  const pages: string[] = [];
  let retryList = true, retryRead = true, retryMark = true, moving = true;
  let fatal = false;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const send = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "retry-after": "0" } });
    if (url.pathname === "/v1/end-users") {
      if (retryList) { retryList = false; return send(503, {}); }
      assert.equal(url.searchParams.get("limit"), "200");
      pages.push(url.searchParams.get("after") ?? "");
      const ids = [...people.keys(), "person-gone", "person-failed"];
      const offset = url.searchParams.has("after") ? 200 : 0;
      // Like camelRun's list, each entry carries its balance (the gone and failed ones held some when listed).
      return send(200, { endUsers: ids.slice(offset, offset + 200).map(id => ({ id, balance: people.get(id)?.balance ?? 10 * C })), ...(offset ? {} : { next: "page-two" }) });
    }
    const owner = decodeURIComponent(url.pathname.split("/")[3]!);
    if (owner === "person-gone") return send(404, { error: "private name" });
    if (owner === "person-failed") return send(fatal ? 403 : 404, { error: "private name", id: owner });
    const person = people.get(owner)!;
    if (init?.method === "GET") {
      if (retryRead) { retryRead = false; return send(429, {}); }
      reads.push(owner);
      return send(200, { ...person, lots: [...person.lots, lot(person.balance - person.lots.reduce((sum, entry) => sum + entry.remaining, 0), null, null)] });
    }
    const body = JSON.parse(String(init?.body));
    if (retryMark) { retryMark = false; return send(503, {}); }
    if (owner === "person-done") return send(409, { code: "IDEMPOTENCY_CONFLICT" });
    if (owner === "person-moving" && moving) {
      moving = false;
      person.balance = 25 * C;
      return send(409, { code: "INSUFFICIENT_BALANCE", available: person.balance });
    }
    marks.push({ owner, ...body });
    const marked = lot(body.amount, body.expiresAt, body.key);
    person.lots.push(marked);
    return send(201, { lot: marked, replayed: false });
  };
  const check = async (apply: boolean, concurrency = 4) => {
    const lines: string[] = [];
    const failures = await expireFreeCredits({
      db: db as unknown as Pick<pg.Pool, "query">,
      config: { url: "http://localhost", apiKey: "test-private-key", fetch: fetcher },
      team: new Set(["team-private"]), apply, concurrency, expiresAt, log: line => lines.push(line),
    });
    return { code: failures ? 1 : 0, output: lines.join("\n") };
  };
  const dry = await check(false);
  assert.equal(dry.code, 0, dry.output);
  assert.match(dry.output, /concurrency 4/);
  assert.match(dry.output, /people read 6, skipped as team 2, nothing to mark 196, gone \(404\) 2/);
  assert.match(dry.output, /buyers protected 3, protected pack credits 90/);
  assert.match(dry.output, /people to mark 4, credits to mark: total 220, median 45, 90th percentile 100, max 100/);
  assert.equal(marks.length, 0);
  assert.deepEqual(pages, ["", "page-two"]);
  assert(!reads.includes("team-private") && !reads.includes("pw_private"));
  assert(!reads.some(id => id.startsWith("zero-private-")), "nobody at zero is read");

  const applied = await check(true, 2);
  assert.equal(applied.code, 0, applied.output);
  assert.match(applied.output, /marked 3, marked credits 145, already done 1/);
  assert.deepEqual(marks.map(({ owner, amount }) => [owner, amount]).sort(), [["person-buyer", 40 * C], ["person-free", 100 * C], ["person-moving", 5 * C]]);
  assert(marks.every(entry => entry.expiresAt === expiresAt && entry.key === `free-credits-2026-11:${entry.owner}`));
  assert.equal(people.get("person-moving")!.balance - people.get("person-moving")!.lots[0]!.remaining, 20 * C, "the conflict retry protects bought credits");

  const again = await check(true);
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /marked 0, marked credits 0, already done 4/);
  assert.equal(marks.length, 3);
  fatal = true;
  const failure = await check(false);
  assert.equal(failure.code, 1);
  assert.match(failure.output, /failed 1: read, status 403/);
  for (const output of [dry.output, applied.output, again.output, failure.output]) {
    for (const privateText of [...people.keys(), "person-gone", "person-failed", "private name", "test-private-key"]) assert(!output.includes(privateText), output);
  }
});

test("the one-off defaults to the app's team and honors an explicit team list", () => {
  assert.deepEqual([...expiryTeam()], OPS_MCP_USERS);
  assert.deepEqual([...expiryTeam("")], OPS_MCP_USERS);
  assert.deepEqual([...expiryTeam(" first, second, ")], ["first", "second"]);
});
