// Nodes share Discord's global REST limit by publishing their rates (src/app/node.ts shareRestRate, globalAllowance in
// src/discord/rest.ts): each reads the other live nodes', fresh ones as published, silent ones as an even split. Real
// Postgres.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { shareRestRate } from "../src/app/node.ts";
import { globalAllowance } from "../src/discord/rest.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
after(async () => { await pg?.close(); });

test("each node reads the others' published rates; dead nodes don't count, silent ones are an even split", { skip: !pg && "TEST_DATABASE_URL is not set" }, async () => {
  const db = pg!.db;
  for (const node of ["a", "b", "c", "gone"]) {
    await db.query("insert into nodes (node, session, expires_at) values ($1, 's', now() + interval '1 minute')", [node]);
    await db.query("insert into app_nodes (node, url) values ($1, 'http://x')", [node]);
  }
  await db.query("update nodes set expires_at = now() - interval '1 second' where node = 'gone'");
  // c hasn't published (a node from before this): an even split of the three live nodes.
  assert.deepEqual((await shareRestRate(db, "b", 30, 50)).map(Math.round), [17, 17], "a and c silent so far: 50 / 3 each");
  const fromA = await shareRestRate(db, "a", 2, 50);
  assert.deepEqual(fromA.map(Math.round).sort(), [17, 30], "b's 30, c's even split");
  assert.equal((await db.query("select rest_per_second from app_nodes where node = 'a'")).rows[0].rest_per_second, 2, "a's own published");
  // b busy, c (say a gateway node) publishing 0: a may use what b leaves, less headroom.
  await shareRestRate(db, "c", 0, 50);
  const peers = await shareRestRate(db, "a", 2, 50);
  assert.deepEqual(peers.sort(), [0, 30]);
  assert.equal(globalAllowance(50, peers), 25, "b's 30 leaves 10 under the headroom, but a gets its even split of the two sending");
  await shareRestRate(db, "b", 3, 50);
  assert.equal(Math.round(globalAllowance(50, await shareRestRate(db, "a", 2, 50))), 37, "b quiet now: a borrows what it leaves, less a fifth");
});
