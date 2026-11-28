import { test } from "node:test";
import assert from "node:assert/strict";
import { BUILDER_INSTRUCTIONS } from "../src/api/builder.ts";

test("the template-start instruction keeps the builder's prompt within its size limit", () => {
  assert.match(BUILDER_INSTRUCTIONS, /<template-start>.*build on it.*never remake it/i);
  assert.ok(BUILDER_INSTRUCTIONS.trim().length <= 18_500, String(BUILDER_INSTRUCTIONS.trim().length));
});
