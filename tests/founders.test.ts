import assert from "node:assert/strict";
import { test } from "node:test";
import { FOUNDER_IDS, FOUNDERS_SQL, isFounder } from "../src/app/founders.ts";

test("only the three founders qualify, by exact Discord id in JS and SQL", () => {
  const ids = ["770463394590490624", "358061924421861378", "1040097008746238112"];
  assert.deepEqual(FOUNDER_IDS, ids);
  assert.ok(Object.isFrozen(FOUNDER_IDS));
  assert.equal(FOUNDERS_SQL, `array[${ids.map(id => `'${id}'`).join(",")}]::text[]`);
  for (const id of ids) assert.equal(isFounder(id), true);
  for (const id of ["770463394590490625", "", null, undefined, "pw_x", ` ${ids[0]}`, `${ids[0]} `]) {
    assert.equal(isFounder(id), false);
  }
});
