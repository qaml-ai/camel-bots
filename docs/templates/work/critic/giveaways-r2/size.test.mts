// Critic round 2: giveaways' own bundle size (core helpers all kept on both sides), a checkBot of its catalog entry,
// command characters, typecheck time. Measured as tests/templates.test.ts does.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { BUNDLE_BUDGET, bundleSize, checkBot } = await import(W + "/tests/template-harness.ts");
const { assembleTemplate, readCatalog } = await import(W + "/src/templates/assemble.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

async function withAllOfCore(ids: string[]): Promise<number> {
  const { files } = await assembleTemplate(ids);
  const bot = `${files["bot.ts"]}\nimport * as allOfCore from "./lib/core/index.ts";\nexport const keepAllOfCore = allOfCore;\n`;
  return (await bundleSize({ ...files, "bot.ts": bot }, pool)).bytes;
}

test("size, checkBot, commands", { timeout: 200_000 }, async () => {
  const entry = readCatalog().find((e: any) => e.id === "giveaways");
  console.log("catalog entry:", JSON.stringify(entry));
  const { files, problems } = await assembleTemplate(["giveaways"]);
  assert.deepEqual(problems, []);
  const checked = await checkBot(files, { pool });
  console.log("checkBot:", JSON.stringify({ problems: checked.problems, warnings: checked.warnings, sourceBytes: checked.sourceBytes, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: checked.commands, handlers: checked.handlers }));
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings, []);
  const core = await withAllOfCore([]);
  const own = (await withAllOfCore(["giveaways"])) - core;
  console.log(JSON.stringify({ core, ownBytes: own, target: BUNDLE_BUDGET.target("giveaways"), ceiling: BUNDLE_BUDGET.module("giveaways") }));
  // Also: with every other module (the all-in-one)
  const modSizes: Record<string, number> = {};
  for (const f of Object.keys(files).filter(f => f.startsWith("lib/giveaways/"))) modSizes[f] = files[f]!.length;
  console.log("source bytes by file:", JSON.stringify(modSizes));
});
