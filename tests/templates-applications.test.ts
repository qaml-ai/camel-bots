// The applications template (templates/lib/applications/, docs/templates/applications.md section 13).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { bundleSize, checkBot } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

test("applications checks clean: no problems, no warnings; sizes and times", { skip, timeout: 120_000 }, async () => {
  const { files, problems } = await assembleTemplate(["applications"]);
  assert.deepEqual(problems, []);
  const checked = await checkBot(files, { pool });
  const core = await bundleSize([], pool);
  console.log(JSON.stringify({ problems: checked.problems, warnings: checked.warnings, bundle: checked.bundleBytes, own: checked.bundleBytes - core.bytes, typecheck: checked.typecheckMs, commands: checked.commands }));
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings, []);
});
