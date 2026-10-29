// The verification template (templates/lib/verification/) checks clean, alone and in the commonest all-in-one built so
// far, with its switches on too; its sizes and times are printed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { BUNDLE_BUDGET, bundleSize, checkBot } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

/** The module's config.ts with its switches flipped, as camel-builder flips them. */
export function switched(files: Record<string, string>, flips: { channels?: boolean; kicks?: boolean; minecraft?: boolean }): Record<string, string> {
  let config = files["lib/verification/config.ts"]!;
  if (flips.channels) config = config.replace("export const CHANNELS: boolean = false;", "export const CHANNELS: boolean = true;");
  if (flips.kicks) config = config.replace("export const KICKS: boolean = false;", "export const KICKS: boolean = true;");
  if (flips.minecraft) config = config.replace('export const GAME = null as "minecraft" | null;', 'export const GAME = "minecraft" as "minecraft" | null;');
  return { ...files, "lib/verification/config.ts": config };
}

test("verification checks clean alone, with every switch on, and beside welcome, leveling, tickets and moderation; within its budget", { skip, timeout: 240_000 }, async () => {
  const core = (await bundleSize([], pool)).bytes;
  for (const [name, ids, flips] of [
    ["verification", ["verification"], {}],
    ["verification, every switch on", ["verification"], { channels: true, kicks: true, minecraft: true }],
    ["the all-in-one so far", ["moderation", "welcome", "leveling", "tickets", "verification"], {}],
  ] as const) {
    const { files, problems } = await assembleTemplate([...ids]);
    assert.deepEqual(problems, [], name);
    const checked = await checkBot(switched(files, flips), { pool });
    assert.deepEqual(checked.problems, [], `${name}: problems`);
    assert.deepEqual(checked.warnings, [], `${name}: warnings`);
    const budget = checked.commands!;
    assert.ok(budget.characters <= budget.limits.characters && budget.top <= budget.limits.top, JSON.stringify(budget));
    for (const count of Object.values(budget.groups)) assert.ok(count <= budget.limits.perGroup);
    console.log(JSON.stringify({ template: name, bundleBytes: checked.bundleBytes, own: checked.bundleBytes - core, typecheckMs: checked.typecheckMs, commands: { total: budget.total, characters: budget.characters } }));
    if (name === "verification") {
      assert.ok(checked.bundleBytes - core <= BUNDLE_BUDGET.module("verification"), `verification adds ${checked.bundleBytes - core} bytes; its ceiling is ${BUNDLE_BUDGET.module("verification")}`);
      // Manage Roles only by default: no channels, moderation or messages.
      assert.equal(checked.manifest?.roles, true);
      assert.equal(checked.manifest?.members, true);
      for (const flag of ["channels", "manageChannels", "moderation", "messages"] as const) assert.equal(checked.manifest?.[flag], undefined, flag);
    }
  }
});
