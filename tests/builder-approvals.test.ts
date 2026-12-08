// The approvals camel-bots relays for signed-in people (src/app/builder-approvals.ts): one row per (input, person).
import { test } from "node:test";
import assert from "node:assert/strict";
import { BuilderApprovals } from "../src/app/builder-approvals.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

test("an approval counts for the person it was relayed for only, and nobody can claim another's input first", async () => {
  const approvals = new BuilderApprovals(db);
  // Someone records the input id first: the person's own approval of it still counts for them.
  await approvals.record("intruder", "agent-x", "in_shared");
  await approvals.record("owner-1", "agent-1", "in_shared");
  await approvals.record("owner-1", "agent-1", "in_shared");
  assert.equal(await approvals.approved("owner-1", "in_shared"), true);
  assert.equal(await approvals.approved("intruder", "in_shared"), true);
  assert.equal(await approvals.approved("owner-2", "in_shared"), false);
  assert.equal(await approvals.approved("owner-1", "in_other"), false);
  assert.equal((await db.query("select count(*)::int as n from builder_input_approvals where input = 'in_shared'")).rows[0].n, 2);
});
