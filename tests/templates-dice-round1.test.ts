// Dice, after the critic's round 1 (docs/templates/work/findings.md, "games"): what a pick says back can't ping
// everyone or a role and keeps member mentions, long text is cut, and big totals read with commas.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { components, IDS, lastMessage, TemplateRig, type Run } from "./template-harness.ts";
import { bo } from "./templates-games-rig.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const content = (run: Run): string => {
  assert.equal(run.outcome.ok, true, run.outcome.error);
  const found = run.actions.find(action => action.type === "reply");
  assert.ok(found?.type === "reply", "no reply");
  return (found.message as { content?: string }).content ?? "";
};
const ZWSP = "​";

test("S1: a pick can't say @everyone, @here or a role: it breaks them with a zero-width space, the button too", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["dice"], pool);
  try {
    assert.equal(content(await rig.command("fun pick", { options: "@everyone, @everyone" })), `🤔 I pick **@${ZWSP}everyone**.`);
    assert.equal(content(await rig.command("fun pick", { options: "@here,@here" })), `🤔 I pick **@${ZWSP}here**.`);
    const role = await rig.command("fun pick", { options: "<@&400000000000000001>, <@&400000000000000001>" });
    assert.ok(!content(role).includes("<@&"), content(role));
    assert.ok(content(role).includes(`<@${ZWSP}&400000000000000001`));
    // Anyone pressing Pick again: the same.
    const pressed = await rig.click("dice:pick:@everyone,@everyone", { messageId: rig.lastMessageId(role), user: bo });
    assert.equal(content(pressed), `🤔 I pick **@${ZWSP}everyone**.`);
    // A name that says @everyone says it quietly too.
    const named = await rig.command("fun roll", {}, { user: { id: IDS.bo, name: "@everyone" } });
    assert.ok(content(named).startsWith(`🎲 @${ZWSP}everyone rolled`), content(named));
  } finally { rig.close(); }
});

test("S2: member mentions in a pick stay mentions; other markdown is still escaped", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["dice"], pool);
  try {
    const picked = await rig.command("fun pick", { options: `<@${IDS.bo}>, <@${IDS.bo}>` });
    assert.equal(content(picked), `🤔 I pick **<@${IDS.bo}>**.`);
    assert.equal(content(await rig.command("fun pick", { options: "*bold* _x_, *bold* _x_" })), "🤔 I pick **\\*bold\\* \\_x\\_**.");
    assert.equal(content(await rig.command("fun pick", { options: `<@!${IDS.cy}> and <@${IDS.bo}>, <@!${IDS.cy}> and <@${IDS.bo}>` })), `🤔 I pick **<@!${IDS.cy}> and <@${IDS.bo}>**.`);
  } finally { rig.close(); }
});

test("S3: long text is cut where it is said back: a roll that can't be read, a pick's option, a roll of thousands of terms", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["dice"], pool);
  try {
    const long = "x".repeat(3_000);
    const bad = content(await rig.command("fun roll", { dice: long }));
    assert.ok(bad.length < 120, `${bad.length} characters`);
    assert.match(bad, /^I can't roll “x{20,}…”\. Try something like d20, 2d6 or 3d8\+2\.$/);
    const picked = content(await rig.command("fun pick", { options: `${long}, ${long}` }));
    assert.ok(picked.length < 160, `${picked.length} characters`);
    assert.match(picked, /^🤔 I pick \*\*x{50,}…\*\*\.$/);
    // Two thousand "+1" terms: the reply shows the start, not all of it.
    const many = content(await rig.command("fun roll", { dice: `d20${"+1".repeat(2_000)}` }));
    assert.ok(many.length <= 2_000, `${many.length} characters`);
    assert.match(many, /^🎲 Ada rolled d20\+1\+1/);
    // And no button for what is too long to carry in one.
    assert.deepEqual(components(lastMessage(await rig.command("fun roll", { dice: `d20${"+1".repeat(2_000)}` }))), []);
  } finally { rig.close(); }
});

test("a big total reads with commas", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["dice"], pool);
  try {
    assert.match(content(await rig.command("fun roll", { dice: "1000000+d2" })), /got \*\*1,000,00[12]\*\*/);
    assert.match(content(await rig.command("fun roll", { dice: "100d1000+999000" })), /got \*\*\d{1,3}(,\d{3})+\*\*/);
  } finally { rig.close(); }
});
