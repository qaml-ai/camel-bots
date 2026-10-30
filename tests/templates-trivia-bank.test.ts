// Trivia's built-in bank (templates/lib/trivia/bank.ts, docs/templates/games.md 8.6, scenario 47): every line parses,
// the counts and splits, true/false at most 10%, unique ids and questions, four distinct short options with the answer
// among them, the answer not the longest option too often, a `why` everywhere, nothing dated. The facts themselves were
// checked by an independent review before the lines went in (games.md 8.6); this keeps the format honest after edits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BANK, CATEGORIES, categoryFor } from "../templates/lib/trivia/bank.ts";
import { normalize } from "../templates/lib/trivia/judge.ts";
import { bank } from "../templates/lib/trivia/questions.ts";

const FEW_HARD = new Set(["vg", "ani", "mus"]);
const DATED = /\b(currently|as of|this year|latest|newest|recent|recently|now|today|nowadays)\b|\b202[5-9]\b/i;

test("the bank: every line parses, 35 to 40+ a category with an honest split, true/false at most 10%, unique ids and questions", () => {
  const lines = BANK.split("\n").filter(Boolean);
  assert.ok(lines.length >= 420, `${lines.length} questions`);
  const ids = new Set<string>();
  const texts = new Set<string>();
  for (const line of lines) {
    const fields = line.split("|");
    assert.equal(fields.length, 9, line);
    const [id, cat, d, kind, question, answer, wrong, , why] = fields as [string, string, string, string, string, string, string, string, string];
    assert.ok(Object.hasOwn(CATEGORIES, cat), `${id}: category ${cat}`);
    assert.match(id, new RegExp(`^${cat}\\d{2,3}$`), id);
    assert.ok(!ids.has(id), `${id} twice`);
    ids.add(id);
    assert.ok(["e", "m", "h"].includes(d) && ["a", "c", "t"].includes(kind), `${id}: ${d} ${kind}`);
    assert.ok(question.length >= 10 && question.length <= 200, `${id}: question length`);
    assert.ok(why.trim().length > 0, `${id}: no why`);
    assert.ok(!DATED.test(`${question} ${answer} ${why}`), `${id}: dated words`);
    const norm = normalize(question);
    assert.ok(!texts.has(norm), `${id}: a question twice`);
    texts.add(norm);
    if (answer.length >= 4 && kind !== "t") assert.ok(!question.toLowerCase().includes(answer.toLowerCase()), `${id}: the answer is in the question`);
    const options = [answer, ...wrong.split(";")];
    if (kind === "t") {
      assert.ok(answer === "True" || answer === "False", `${id}: ${answer}`);
      assert.deepEqual(wrong, answer === "True" ? "False" : "True", id);
    } else {
      assert.equal(options.length, 4, `${id}: options`);
      assert.equal(new Set(options.map(normalize)).size, 4, `${id}: options alike`);
      for (const option of options) assert.ok(option.length >= 1 && option.length <= 60, `${id}: option "${option}"`);
    }
  }
  const all = bank();
  assert.ok(all.filter(question => question.kind === "tf").length <= all.length * 0.1, "true/false over 10%");
  for (const [code, name] of Object.entries(CATEGORIES)) {
    const mine = all.filter(question => question.cat === name);
    assert.ok(mine.length >= 35, `${name}: ${mine.length}`);
    const count = (d: string) => mine.filter(question => question.d === d).length;
    if (FEW_HARD.has(code)) {
      assert.ok(count("h") <= 5 && count("e") >= 15 && count("m") >= 15, `${name}: ${count("e")}/${count("m")}/${count("h")}`);
    } else {
      for (const [d, share] of [["e", 0.4], ["m", 0.4], ["h", 0.2]] as const) assert.ok(Math.abs(count(d) - Math.round(mine.length * share)) <= 1, `${name}: ${d} ${count(d)} of ${mine.length}`);
    }
    // Players learn "pick the longest" if it pays: the answer is the longest option in at most half of the choice questions.
    const choice = mine.filter(question => question.kind !== "tf");
    const longest = choice.filter(question => question.wrong.every(wrong => question.a.length > wrong.length)).length;
    assert.ok(longest <= choice.length / 2, `${name}: the answer is the longest option in ${longest} of ${choice.length}`);
  }
});

test("topics that name a category play the bank", () => {
  assert.equal(categoryFor("Movies"), "tv");
  assert.equal(categoryFor(" animals "), "nat");
  assert.equal(categoryFor("gaming"), "vg");
  assert.equal(categoryFor("ours"), "own");
  assert.equal(categoryFor("volcanoes"), null);
});
