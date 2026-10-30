import { test } from "node:test";
import { V8Exec } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a13ce09170ecfc61e/src/runtime/index.ts";
import { assembleTemplate } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a13ce09170ecfc61e/src/templates/assemble.ts";
import { bundleSize, checkBot } from "./harness.ts";
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
test("size", { timeout: 120_000 }, async () => {
  const core = await bundleSize([], pool).catch(async () => bundleSize(["custom"], pool));
  const hd = await bundleSize(["helpdesk"], pool);
  console.log("core", core.bytes, "helpdesk bot", hd.bytes, "module", ((hd.bytes - core.bytes) / 1024).toFixed(1), "KB");
  const { files } = await assembleTemplate(["helpdesk"]);
  const t0 = Date.now(); const r1 = await checkBot(files, { pool } as any); const t1 = Date.now(); const r2 = await checkBot(files, { pool } as any);
  console.log("chars", (r1 as any).commands?.characters, "check", t1 - t0, "ms then", Date.now() - t1, "ms", JSON.stringify(r1).slice(0, 400));
});
