// Stream alerts' dashboard (templates/lib/streams/page.tsx, its handlers in dashboard.ts): the compiled page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { checkBotClean } from "./template-harness.ts";
import { pool, skip } from "./templates-streams-rig.ts";

const options = { skip, timeout: 300_000 };

test("the streams bot, page and all, checks with no problems and no warnings", options, async () => {
  const { files } = await assembleTemplate(["streams"]);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(found => found.id === "streams");
  console.log(JSON.stringify({ problems: checked.problems, warnings: checked.warnings, fetches: page?.data, methods: page?.methods }, null, 1));
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  assert.ok(page);
});
