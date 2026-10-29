import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a3fb922212ee316df";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { checkBot } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
test("typecheck: core alone, leveling, tickets", { timeout: 200_000 }, async () => {
  for (const ids of [[], ["leveling"], ["tickets"], ["tickets"]]) {
    const { files } = await assembleTemplate(ids);
    const c = await checkBot(files, { pool });
    console.log(JSON.stringify({ ids, typecheckMs: c.typecheckMs }));
  }
});
