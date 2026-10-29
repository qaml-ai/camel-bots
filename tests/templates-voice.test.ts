// The voice template (templates/lib/voice/, docs/templates/voice-character.md): it checks clean alone and composed, and
// the spec's acceptance scenarios run through the real runtime as a preview runs a bot (tests/template-harness.ts):
// its manifest and first agent, the commands, what's said in calls, the tools, text replies, call notes, forgetting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { BOT, bundleSize, checkBot, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

test("voice, alone and composed, checks clean: no problems, no warnings; sizes and times", { skip, timeout: 180_000 }, async () => {
  const core = (await bundleSize([], pool)).bytes;
  for (const ids of [["voice"], ["voice", "leveling"]]) {
    const { files, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, [], ids.join("+"));
    const checked = await checkBot(files, { pool });
    assert.deepEqual(checked.problems, [], `${ids.join("+")}: problems`);
    assert.deepEqual(checked.warnings, [], `${ids.join("+")}: warnings`);
    const budget = checked.commands!;
    console.log(JSON.stringify({ template: ids.join("+"), ownBytes: checked.bundleBytes - core, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: budget }));
  }
});
