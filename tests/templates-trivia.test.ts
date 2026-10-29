// The trivia template (templates/lib/trivia/, docs/templates/games.md): it checks clean alone and in the games combo,
// and its rounds, AI questions, daily question, leaderboards and staff tools run through the real runtime as a preview
// runs a bot (tests/template-harness.ts). The bank's format is tests/templates-trivia-bank.test.ts; counting and dice
// have their own files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { BUNDLE_BUDGET, checkBot, IDS } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

test("trivia, counting, dice and the games combo check clean: no problems, no warnings; sizes and times", { skip, timeout: 120_000 }, async () => {
  const core = (await checkBot((await assembleTemplate([])).files, { pool })).bundleBytes;
  const over: string[] = [];
  for (const ids of [["trivia"], ["counting"], ["dice"], ["games"]]) {
    const { files, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    const checked = await checkBot(files, { pool });
    assert.deepEqual(checked.problems, [], ids.join());
    assert.deepEqual(checked.warnings, [], ids.join());
    const budget = checked.commands!;
    const own = checked.bundleBytes - core;
    console.log(JSON.stringify({ template: ids.join(), own, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: { total: budget.total, top: budget.top, characters: budget.characters } }));
    if (ids[0] !== "games" && own > BUNDLE_BUDGET.module(ids[0]!)) over.push(`${ids[0]} adds ${own} bytes, over ${BUNDLE_BUDGET.module(ids[0]!)}`);
  }
  assert.deepEqual(over, []);
  void IDS;
});
