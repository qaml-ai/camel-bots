import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { TEMPLATE_STARTS } from "../src/shared/template-starts.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { planTemplate } from "../src/templates/draft.ts";
import { TEMPLATE } from "../src/api/bots.ts";
import { AUTO_ALARM_MS } from "../src/app/preview-schedules.ts";
import { components, TemplateRig, textOf } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
for (const [slug, entry] of Object.entries(TEMPLATE_STARTS)) {
  if (!entry.demo) continue;
  test(`${slug}'s fresh template demo gives a visible reply without setup or AI`, { skip, timeout: 120_000 }, async () => {
    const plan = await planTemplate({ "bot.ts": TEMPLATE }, entry.templates, { starter: TEMPLATE });
    const rig = await TemplateRig.start(plan.writes, pool);
    rig.commandPrefix = "mochi";
    let aiCalls = 0;
    rig.ai = async () => { aiCalls++; throw new Error("A start demo must not call AI"); };
    rig.decide = async () => { aiCalls++; throw new Error("A start demo must not call decide"); };
    try {
      const demo = entry.demo!;
      const startedAt = Date.now();
      const run = demo.kind === "command" ? await rig.command(demo.command, demo.options)
        : demo.kind === "member" ? await rig.member("join") : await rig.message(demo.content);
      assert.equal(run.outcome.ok, true, JSON.stringify(run.outcome));
      const messages = run.actions.flatMap(action => "message" in action ? [action.message] : []);
      assert.ok(messages.length, "a message is visible");
      const text = messages.map(textOf).join("\n");
      const buttons = messages.flatMap(components);
      if (slug === "dnd") { assert.match(text, /2d6\+3/); assert.ok(buttons.some(button => String(button.customId ?? "").startsWith("dice:roll:"))); }
      if (slug === "trivia") {
        assert.match(text, /## Mixed trivia[\s\S]*10 questions[\s\S]*The first question comes <t:\d+:R>/);
        // Trivia sets a core timer for its first question. PreviewSchedules marks this short alarm auto;
        // the node fires it through Bots.firePreviewAlarm with the saved code and the original builder actor.
        const due = rig.alarms.get("core:timer");
        assert.ok(due !== undefined && due > startedAt && due - startedAt <= AUTO_ALARM_MS, "the preview fires this alarm automatically");
        // alarm() passes its scheduledAt into the event, so core runs the due timer without sleeping.
        const question = await rig.alarm();
        assert.ok(question, "the first question's alarm is set");
        assert.equal(question.outcome.ok, true, JSON.stringify(question.outcome));
        const sent = question.actions.filter(action => action.type === "send");
        assert.equal(sent.length, 1, "the timer posts the first question");
        assert.match(textOf(sent[0]!.message), /Question 1 of 10/);
        const answers = components(sent[0]!.message);
        assert.ok(answers.length === 2 || answers.length === 4, "the question has answer buttons");
        assert.ok(answers.every(button => String(button.customId ?? "").startsWith("trivia:a:")));
      }
      if (slug === "ticket") assert.ok(buttons.some(button => String(button.customId ?? "").startsWith("tickets:")), text);
      if (slug === "economy") assert.match(text, /coins|daily/i);
      if (slug === "giveaway") assert.match(text, /mystery prize/i);
      assert.equal(aiCalls, 0, "no AI, including calls whose error the template catches");
      assert.equal(rig.agentSends.length, 0, "no agent turns");
    } finally { rig.close(); }
  });
}
