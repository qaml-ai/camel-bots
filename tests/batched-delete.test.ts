// The hourly prunes' batching (src/storage/batched-delete.ts): a backlog is removed in statements of at most `batch` rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deleteBatched } from "../src/storage/batched-delete.ts";
import { testDatabase } from "./storage-helpers.ts";

test("deleteBatched removes a backlog in bounded statements and leaves the fresh rows", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into webhook_budgets (scope, day) select 'old-' || i, current_date - 5 from generate_series(1, 25) i");
  await db.query("insert into webhook_budgets (scope, day) values ('fresh', current_date)");
  const sizes: number[] = [];
  const spy = { query: async (sql: string, params?: unknown[]) => { const r = await db.query(sql, params); sizes.push(r.rowCount ?? 0); return r; } };
  const gone = await deleteBatched(spy as unknown as Parameters<typeof deleteBatched>[0], "webhook_budgets", "s.day < current_date - 1", [], { batch: 10 });
  assert.equal(gone, 25);
  assert.deepEqual(sizes, [10, 10, 5]);
  assert.equal((await db.query("select count(*)::int as n from webhook_budgets")).rows[0].n, 1);
  // Over budget: stops after the statement that ran, the rest waits for the next run.
  await db.query("insert into webhook_budgets (scope, day) select 'again-' || i, current_date - 5 from generate_series(1, 25) i");
  assert.equal(await deleteBatched(db, "webhook_budgets", "s.day < current_date - 1", [], { batch: 10, budgetMs: -1 }), 10);
  // Parameters come before the limit.
  assert.equal(await deleteBatched(db, "webhook_budgets", "s.day < current_date - $1::int", [1]), 15);
});
