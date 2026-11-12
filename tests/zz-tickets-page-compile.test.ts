import { test } from "node:test";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { checkBot } from "./template-harness.ts";
const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "no v8";
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
test("tickets page compiles", { skip, timeout: 300_000 }, async () => {
  for (const ids of [["tickets"], ["moderation", "welcome", "leveling", "tickets", "verification", "giveaways", "character"]]) {
    const { files } = await assembleTemplate(ids);
    const checked = await checkBot(files, { pool });
    console.log("IDS", ids.join(","), "problems", JSON.stringify(checked.problems, null, 1));
    console.log("warnings", JSON.stringify(checked.warnings, null, 1));
    console.log("bundle", checked.bundleBytes, "typecheck", JSON.stringify(checked.typecheckMs));
  }
});
