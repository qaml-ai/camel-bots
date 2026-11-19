// announce and events alone, and together: each checks clean (bundle, typecheck, draft-lint) within its budget, with
// its sizes printed: its own bundled code (core's typed-time parser counted as core's), command characters, typecheck.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { BUNDLE_BUDGET, bundleSize, checkBot, checkBotClean } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

/** Core with its typed-time parser in use: what core weighs in a bot whose module reads typed times. */
async function coreWithParser(): Promise<number> {
  const { files, modules } = await assembleTemplate([]);
  const probe = `import { defineModule, parseWhen, nextRepeat } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", manifest: { commands: [{ name: "z", group: "probe", description: "z" }] },
  async command(event, ctx) { const w = parseWhen("x", 0, "UTC"); await ctx.reply(JSON.stringify("error" in w ? w : nextRepeat(w.repeat!, 0, "UTC"))); } });`;
  const empty = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", manifest: { commands: [{ name: "z", group: "probe", description: "z" }] },
  async command(event, ctx) { await ctx.reply(JSON.stringify("x")); } });`;
  const bot = (code: string) => ({ ...files, "lib/probe/index.ts": code, "bot.ts": botTs([...modules, "probe"]) });
  const [using, plain, core] = await Promise.all([bundleSize(bot(probe), pool), bundleSize(bot(empty), pool), bundleSize([], pool)]);
  return core.bytes + using.bytes - plain.bytes;
}

test("announce and events, alone and together, check clean within their budgets", { skip, timeout: 240_000 }, async () => {
  const core = await coreWithParser();
  console.log(JSON.stringify({ coreAlone: (await bundleSize([], pool)).bytes, coreWithParser: core, coreBudget: BUNDLE_BUDGET.core }));
  const over: string[] = [];
  for (const ids of [["announce"], ["events"], ["announce", "events"]]) {
    const { files } = await assembleTemplate(ids);
    const checked = await checkBotClean(files, { pool });
    const own = checked.bundleBytes - core;
    console.log(JSON.stringify({ ids, own, budget: ids.length === 1 ? BUNDLE_BUDGET.module(ids[0]!) : undefined, commands: checked.commands?.characters, typecheckMs: checked.typecheckMs, problems: checked.problems, warnings: checked.warnings }));
    assert.deepEqual(checked.problems, [], `${ids}: problems`);
    // The one warning is by design: events_signup is the page's member method, and it touches only the caller's own row.
    assert.deepEqual(checked.warnings, ids.includes("events") ? ["ui.methods.events_signup: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)"] : [], `${ids}: warnings`);
    // Scenario 34: no message handler (chat costs nothing), and the forms in the manifest.
    assert.ok(!checked.handlers!.includes("message"), `${ids}: a message handler`);
    const forms = Object.keys(checked.manifest!.modals ?? {}).filter(name => !name.startsWith("core-")).sort();
    assert.deepEqual(forms, [...(ids.includes("announce") ? ["announce-edit", "announce-post"] : []), ...(ids.includes("events") ? ["events-event", "events-ping"] : [])]);
    if (ids.length === 1 && own > BUNDLE_BUDGET.module(ids[0]!)) over.push(`${ids[0]} is ${own} bytes of its own`);
  }
  assert.deepEqual(over, []);
});
