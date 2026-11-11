import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fakeCamelRun } from "./camelrun.ts";
import { CamelRun } from "../src/app/camelrun.ts";

const fake = await fakeCamelRun({ listen: false });
after(() => fake.close());
const run = new CamelRun({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
const settings = (sharedAllowances: Record<string, number>) => run.endUserSettings({ enabled: true, allowances: { builder: 100, "bot:*": 100, "decide:*": 25, "*": 0 }, sharedAllowances, markupBps: 7500 });
const get = async (id: string, buckets = ["bot:a", "bot:b", "builder", "decide:a"]) => await run.endUser(id, buckets) as any;

test("shared keys replace ordinary allowances, reserve across members, include unused pools, and keep own free/paid spend", async () => {
  await settings({ "bot:*": 100 });
  const user = fake.endUser("a"); user.balance = 1000;
  fake.charge("a", "bot:a", 60);
  user.held["bot:a"] = 20;
  let view = await get("a");
  assert.deepEqual(view.today.pools, [{ key: "bot:*", allowance: 100, allowanceSpent: 60, held: 20, allowanceLeft: 20 }]);
  assert.equal(view.today.buckets.find((b: any) => b.bucket === "bot:b").allowanceLeft, 20);
  user.held["bot:a"] = 0;
  fake.charge("a", "bot:b", 60);
  view = await get("a");
  assert.deepEqual(view.today.buckets.filter((b: any) => b.bucket.startsWith("bot:")).map((b: any) => [b.bucket, b.allowanceSpent, b.paidSpent, b.allowanceLeft]), [["bot:a",60,0,0],["bot:b",40,35,0]]);
  assert.equal(view.today.buckets.find((b: any) => b.bucket === "builder").allowanceLeft, 100);
  assert.equal(view.today.buckets.find((b: any) => b.bucket === "decide:a").allowanceLeft, 25);
  assert.equal((await get("unused")).today.pools[0].allowanceLeft, 100);
});

test("matching uses exact then longest prefix then star; null restores the tenant pool and PUT replaces maps", async () => {
  await settings({ "*": 10, "bot:*": 100, "bot:long*": 200, "bot:longest": 300 });
  await run.endUserAllowances("keys", { "bot:*": null }, { "bot:*": 500 });
  const view = await get("keys", ["bot:a", "bot:longer", "bot:longest", "other"]);
  assert.deepEqual(view.today.buckets.map((b: any) => [b.pool.key, b.allowance]), [["bot:*",500],["bot:long*",200],["bot:longest",300],["*",10]]);
  await run.endUserAllowances("keys", { "bot:*": null }, { "bot:*": null });
  assert.equal((await get("keys")).today.buckets[0].allowance, 100);
  await settings({ "bot:*": 45 });
  assert.deepEqual((await get("keys")).today.pools.map((p: any) => p.key), ["bot:*"]);
});

test("moving into a pool counts earlier per-bucket free spend without rewriting its attribution", async () => {
  await settings({});
  fake.charge("switch", "bot:a", 80); fake.charge("switch", "bot:b", 70);
  await settings({ "bot:*": 100 });
  const view = await get("switch");
  assert.equal(view.today.pools[0].allowanceSpent, 150);
  assert.equal(view.today.pools[0].allowanceLeft, 0);
  assert.deepEqual(view.today.buckets.filter((b: any) => b.bucket.startsWith("bot:")).map((b: any) => b.allowanceSpent), [80,70]);
});


test("direct seeded spend still overrides a previously recorded day in test fixtures", async () => {
  await settings({ "bot:*": 100 });
  fake.charge("seeded", "builder", 10);
  fake.endUser("seeded").spent.builder = 100;
  assert.equal((await get("seeded")).today.buckets.find((b: any) => b.bucket === "builder").allowanceLeft, 0);
});
