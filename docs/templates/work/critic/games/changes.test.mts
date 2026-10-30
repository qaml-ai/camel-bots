// Critic round 1 (games): section 9 changes made the way camel-builder would, on a scratch copy of the assembled games
// bot, guided by the READMEs. Each is checked (checkBot) and run. Run from the module's worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a04c72e7464297089";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, checkBot, textOf } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" }, ada = { id: IDS.ada, name: "Ada" };
const edit = (files: Record<string, string>, path: string, from: string | RegExp, to: string) => {
  const before = files[path]!;
  const after = before.replace(from, to);
  assert.notEqual(after, before, `${path}: ${from}`);
  files[path] = after;
};
const replies = (run: any) => run.actions.filter((a: any) => a.type === "reply").map((a: any) => ({ text: textOf(a.message), private: a.message?.ephemeral === true || a.ephemeral === true }));
const report = (name: string, checked: any) => console.log(`CHANGE ${name}: problems ${JSON.stringify(checked.problems)} warnings ${JSON.stringify(checked.warnings)} typecheck ${JSON.stringify(checked.typecheckMs)}`);

test("6 only staff start rounds; 9 count by 2s; 13 private rolls; 4 longer rounds (25 questions)", { timeout: 300_000 }, async () => {
  const { files } = await assembleTemplate(["games"]);
  // 6 (README "Only staff start rounds"): requires on play, and the again branch checks core.isStaff first.
  edit(files, "lib/trivia/index.ts", `name: "play", group: "trivia", description: "Start a trivia round here",`, `name: "play", group: "trivia", description: "Start a trivia round here", requires: ["manageMessages"],`);
  edit(files, "lib/trivia/index.ts", `if (kind === "again") {`, `if (kind === "again") {
      if (!(await core.isStaff(guild, event.user.id))) return void (await say("Only staff can start trivia rounds."));`);
  // 9 (counting README): count by 2s in nextNumber.
  edit(files, "lib/counting/rules.ts", "return current + 1;", "return current + 2;");
  // 13 (dice README): a private option on roll, ephemeral on the reply.
  edit(files, "lib/dice/index.ts", `options: [{ name: "dice", description: "Like d20, 2d6 or 3d8+2 (d20 if empty)", type: "string" }] },`,
    `options: [{ name: "dice", description: "Like d20, 2d6 or 3d8+2 (d20 if empty)", type: "string" }, { name: "private", description: "Only you see it", type: "boolean" }] },`);
  edit(files, "lib/dice/index.ts", "async function rollDice(ctx: Ctx, name: string, typed: string): Promise<void> {", "async function rollDice(ctx: Ctx, name: string, typed: string, secret = false): Promise<void> {");
  edit(files, "lib/dice/index.ts", "await ctx.reply({ content: text, components: again });", "await ctx.reply({ content: text, components: secret ? [] : again, ephemeral: secret });");
  edit(files, "lib/dice/index.ts", `return rollDice(ctx, name, String(event.options.dice ?? "").trim());`, `return rollDice(ctx, name, String(event.options.dice ?? "").trim(), event.options.private === true);`);
  // 4 (trivia README "Longer rounds"): the questions default and its max in settings.ts.
  edit(files, "lib/trivia/settings.ts", "default: 10, min: 3, max: 20,", "default: 25, min: 3, max: 30,");
  const checked = await checkBot(files, { pool });
  report("6+9+13+4", checked);
  assert.deepEqual(checked.problems, []);

  const rig = await TemplateRig.start(files, pool);
  try {
    await rig.command("help");
    // 6: Bo (no Manage Messages) is refused by Discord; Ada (the owner) starts it.
    const refused = await rig.command("trivia play", {}, { user: bo });
    console.log("6 Bo play:", refused.outcome.reason ?? "ran");
    const play = await rig.command("trivia play", {}, { user: ada });
    console.log("6 Ada play:", replies(play).map((r: any) => r.text.split("\n")[1]));
    // 4: 25 questions a round by default.
    const total = rig.query("select want, total from trivia_rounds")[0];
    console.log("4 the round:", JSON.stringify(total));
    // 9: count by 2s.
    const panel = await rig.command("settings");
    const intro = await rig.click("core:s:set:counting:channel", { messageId: rig.lastMessageId(panel), values: [IDS.general] });
    console.log("9 intro:", intro.actions.filter((a: any) => a.type === "send").map((a: any) => textOf(a.message)));
    for (const [text, user] of [["2", ada], ["4", bo], ["6", ada]] as const) {
      const run = await rig.message(text, { user });
      console.log(`9 ${user.name} ${text}:`, run.calls.filter((c: any) => c.method === "react").map((c: any) => c.args.at(-1)), replies(run).map((r: any) => r.text));
    }
    // 13: a private roll.
    const roll = await rig.command("fun roll", { dice: "d20", private: true }, { user: bo });
    console.log("13 private roll:", JSON.stringify(replies(roll)));
  } finally { rig.close(); }
});

test("3 a round by itself every few hours, as the README says: a timer kind `auto` that calls startRound", { timeout: 300_000 }, async () => {
  const { files } = await assembleTemplate(["trivia"]);
  edit(files, "lib/trivia/index.ts", `if (timer.kind === "daily") return postDaily(ctx, core, timer);`,
    `if (timer.kind === "auto") {
      await core.timers.set({ guild: timer.guild, kind: "auto", key: timer.key, when: 3 * 3_600_000 });
      return startRound(ctx, core, { guild: timer.guild, channel: timer.key, user: { id: "auto", name: "the bot" }, at: Date.now() }, {});
    }
    if (timer.kind === "daily") return postDaily(ctx, core, timer);`);
  edit(files, "lib/trivia/index.ts", `async settingsChanged(guild, changed, ctx, core) {`, `async settingsChanged(guild, changed, ctx, core) {
    if (changed.includes("channels")) await core.timers.set({ guild, kind: "auto", key: (await core.settings(guild)).channels[0] ?? "", when: 1_000 });`);
  const checked = await checkBot(files, { pool });
  report("3", checked);
  const rig = await TemplateRig.start(files, pool);
  try {
    await rig.command("help");
    const panel = await rig.command("settings");
    await rig.click("core:s:set:trivia:channels", { messageId: rig.lastMessageId(panel), values: [IDS.general] });
    const auto = await rig.alarm();
    console.log("3 auto round:", JSON.stringify({ ok: auto?.outcome.ok, error: auto?.outcome.error, actions: auto?.actions.map((a: any) => [a.type, textOf(a.message ?? "").split("\n")[0]]), logs: auto?.logs.slice(-3) }));
    console.log("3 round row:", JSON.stringify(rig.query("select state, lobby_id from trivia_rounds")));
  } finally { rig.close(); }
});
