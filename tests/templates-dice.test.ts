// The dice template (templates/lib/dice/, docs/templates/games.md 5.12): notation, rolls, coin flips and picks, and the
// do-again buttons, through the real runtime (tests/template-harness.ts) and as plain functions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { diceText, keptD20, parseNotation, roll } from "../templates/lib/dice/notation.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" };
const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
/** A notation that parses: its terms. */
const termsOf = (text: string) => {
  const parsed = parseNotation(text);
  assert.ok(!("error" in parsed), text);
  return parsed.terms;
};
const reply = (run: Run) => {
  const found = run.actions.find(action => action.type === "reply");
  assert.ok(found?.type === "reply", "no reply");
  return found.message as { content?: string; ephemeral?: boolean };
};

test("notation: dice, keeps, adv and dis, numbers, limits; rolls stay in range and drop the right dice", () => {
  const parsed = parseNotation("2d6+3");
  assert.ok(!("error" in parsed));
  assert.equal(parsed.notation, "2d6+3");
  assert.deepEqual(parseNotation("1d20"), { terms: [{ kind: "dice", sign: 1, count: 1, sides: 20 }], notation: "d20", shown: "d20" });
  assert.deepEqual(parseNotation("2x6"), { error: "bad" });
  assert.deepEqual(parseNotation("101d6"), { error: "big" });
  assert.deepEqual(parseNotation("d1001"), { error: "big" });
  assert.deepEqual(parseNotation("4d6kh4"), { error: "bad" });
  assert.deepEqual(parseNotation("60d6+50d6"), { error: "big" });
  const adv = parseNotation("ADV");
  assert.ok(!("error" in adv));
  assert.equal(adv.notation, "adv");
  assert.equal(adv.shown, "a d20 with advantage");
  // Fixed dice: 4d6kh3 rolling 2, 4, 5, 6 drops the 2.
  const values = [2, 4, 5, 6].map(value => (value - 1) / 6 + 0.01);
  const kept = roll(termsOf("4d6kh3"), () => values.shift()!);
  assert.equal(kept.total, 15);
  assert.equal(diceText(kept), "~~2~~ + 4 + 5 + 6");
  const minus = roll(termsOf("d20-2"), () => 0.99);
  assert.equal(minus.total, 18);
  assert.equal(diceText(minus), "20 - 2");
  assert.equal(keptD20(minus), 20);
  for (let i = 0; i < 200; i++) {
    const { total } = roll(termsOf("3d8+2"));
    assert.ok(total >= 5 && total <= 26, String(total));
  }
});

test("dice: roll, coinflip and pick reply publicly with do-again buttons; bad input gets a private reply; do-again has a 2 s cooldown", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["dice"], pool);
  try {
    // A bot of dice alone has flat commands (/roll); the rig finds them by group too.
    assert.deepEqual((rig.version.manifest.commands ?? []).map(command => command.name).sort(), ["coinflip", "help", "pick", "roll", "rolls"]);
    assert.equal(rig.version.manifest.messageEvents, undefined);
    const rolled = await rig.command("fun roll", { dice: "2d6+3" });
    ok(rolled);
    const text = reply(rolled).content!;
    const total = Number(/rolled 2d6\+3 and got \*\*(\d+)\*\* \(\d \+ \d \+ 3\)\./.exec(text)?.[1]);
    assert.ok(total >= 5 && total <= 15, text);
    assert.match(text, /^🎲 Ada rolled/);
    assert.equal(reply(rolled).ephemeral, undefined);
    assert.deepEqual(components(lastMessage(rolled)).map(button => [button.customId, button.label]), [["dice:roll:2d6+3", "Roll again"]]);

    const bad = await rig.command("fun roll", { dice: "2x6" });
    assert.equal(reply(bad).content, "I can't roll “2x6”. Try something like d20, 2d6 or 3d8+2.");
    assert.equal(reply(bad).ephemeral, true);
    assert.equal(reply(await rig.command("fun roll", { dice: "200d6" })).content, "That's too many dice. Roll up to 100 dice with up to 1,000 sides.");
    assert.match(reply(await rig.command("fun roll")).content!, /^🎲 Ada rolled a d20 and got \*\*(\d+)\*\*\.( Natural 20!| Ouch, a 1\.)?$/);
    assert.match(reply(await rig.command("fun roll", { dice: "adv" })).content!, /^🎲 Ada rolled a d20 with advantage and got \*\*\d+\*\* \((~~\d+~~ \+ \d+|\d+ \+ ~~\d+~~)\)\./);

    assert.match(reply(await rig.command("fun coinflip")).content!, /^🪙 Ada flipped a coin\. \*\*(Heads|Tails)\.\*\*$/);
    const picked = await rig.command("fun pick", { options: "pizza, tacos" });
    assert.match(reply(picked).content!, /^🤔 I pick \*\*(pizza|tacos)\*\*\.$/);
    assert.equal(components(lastMessage(picked))[0]!.customId, "dice:pick:pizza,tacos");
    assert.equal(reply(await rig.command("fun pick", { options: "a" })).content, "Give me two or more options, split by commas.");
    assert.equal(reply(await rig.command("fun pick", { options: Array.from({ length: 26 }, (_, n) => `o${n}`).join(",") })).content, "That's too many options. 25 at most.");

    // Anyone may press a do-again button: a new public reply in their name, once every 2 seconds.
    const again = await rig.click("dice:roll:2d6+3", { messageId: rig.lastMessageId(rolled), user: bo });
    ok(again);
    assert.match(reply(again).content!, /^🎲 Bo rolled 2d6\+3 and got/);
    const soon = await rig.click("dice:flip", { messageId: rig.lastMessageId(rolled), user: bo });
    assert.deepEqual(reply(soon), { content: "One moment. Try again in a second.", ephemeral: true });
    assert.match(reply(await rig.click("dice:pick:pizza,tacos", { user: { id: IDS.cy, name: "Cy" } })).content!, /I pick \*\*(pizza|tacos)\*\*/);
    assert.match(textOf(lastMessage(again)), /Roll again/);
  } finally { rig.close(); }
});
