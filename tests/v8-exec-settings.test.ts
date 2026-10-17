import assert from "node:assert/strict";
import { test } from "node:test";
import { V8Exec } from "../src/runtime/index.ts";

test("a node's runner takes AGENT_V8_MAX from the environment unless told its max; 64 by default", () => {
  const before = process.env.AGENT_V8_MAX;
  try {
    delete process.env.AGENT_V8_MAX;
    assert.equal(new V8Exec({ prespawn: 0 }).max, 64);
    process.env.AGENT_V8_MAX = "12";
    assert.equal(new V8Exec({ prespawn: 0 }).max, 12, "as src/app/node.ts makes it: { prespawn: 2 } and no max");
    assert.equal(new V8Exec({ prespawn: 0, max: 3 }).max, 3);
    process.env.AGENT_V8_MAX = "lots";
    assert.throws(() => new V8Exec({ prespawn: 0 }), /Invalid v8-exec process limits/);
  } finally {
    if (before === undefined) delete process.env.AGENT_V8_MAX;
    else process.env.AGENT_V8_MAX = before;
  }
});
