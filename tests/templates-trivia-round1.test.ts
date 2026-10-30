// Trivia, after the critic's round 1 (docs/templates/work/findings.md, "games"): the typed-answer matcher against the
// bank's own wrong options, and the bank's edits. The busy AI is in -busy, the busy posts in -posts, AI rounds in -ai,
// the smaller fixes in -fixes; their helpers are in tests/templates-games-rig.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { IDS, TemplateRig } from "./template-harness.ts";
import { bo, cy, fireUntil, replies, revealText, reveals, guesses, decideWith, points, typedRound } from "./templates-games-rig.ts";
import { codeMatches, namesWrongOption } from "../templates/lib/trivia/judge.ts";
import { bank } from "../templates/lib/trivia/questions.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const typeable = () => bank().filter(question => question.kind === "any");

test("B1: the critic's wrong answers are no longer right, by structure and by the wrong options", () => {
  // One letter or a prefix away, and a different answer.
  assert.equal(codeMatches("Vitamin A", ["Vitamin C"]), false);
  assert.equal(codeMatches("Vitamin B", ["Vitamin C"]), false);
  assert.equal(codeMatches("A negative", ["O negative"]), false);
  assert.equal(codeMatches("Invertebrates", ["Vertebrates"]), false);
  assert.equal(codeMatches("Louis XIV", ["Louis XVI"]), false);
  assert.equal(codeMatches("Louis XVII", ["Louis XVIII"]), false);
  assert.equal(codeMatches("Henry VII", ["Henry VIII"]), false);
  // A typo of a long word is only a typo when it keeps the first letter, and a short word has none.
  assert.equal(codeMatches("Cat", ["Car"]), false);
  assert.equal(codeMatches("Madrid", ["Padrid"]), false, "a first letter is never a typo");
  // A wrong option said as typed, or a typo nearer to it than to the right answer: never right.
  assert.equal(codeMatches("QWERTZ", ["QWERTY"], ["AZERTY", "QWERTZ", "Dvorak"]), false);
  assert.equal(codeMatches("Childrens", ["Children"], ["Childs", "Childes", "Childrens"]), false);
  assert.equal(codeMatches("Dvorack", ["QWERTY"], ["AZERTY", "QWERTZ", "Dvorak"]), false);
  assert.equal(namesWrongOption("qwertz", ["QWERTY"], ["AZERTY", "QWERTZ", "Dvorak"]), true);
  assert.equal(namesWrongOption("QWERTY", ["QWERTY"], ["QWERTZ"]), false);
  assert.equal(namesWrongOption("Boston", ["New York City"], ["Chicago"]), false, "not a wrong option, only wrong: the AI may look");
  // The typo that is nearer the right answer still passes, wrong options or not.
  assert.equal(codeMatches("QWERTI", ["QWERTY"], ["AZERTY", "QWERTZ", "Dvorak"]), false, "as near to QWERTZ as to QWERTY: not sure, so not right");
  assert.equal(codeMatches("Mitocondria", ["Mitochondria"], ["Chloroplast", "Nucleus", "Ribosome"]), true);
});

test("B1, the bank: no wrong option of any typeable question is accepted; every right answer and its variants still are", () => {
  const accepted: string[] = [], refused: string[] = [], nearby: string[] = [];
  for (const question of typeable()) {
    const right = [question.a, ...question.also];
    for (const answer of right) if (!codeMatches(answer, right, question.wrong)) refused.push(`${question.key}: "${answer}"`);
    for (const wrong of question.wrong) {
      if (codeMatches(wrong, right, question.wrong)) accepted.push(`${question.key}: "${wrong}" for "${question.a}"`);
      // A typo of a wrong option (the middle letter missing) is no more right than the option.
      const word = wrong.trim();
      if (/^\p{L}{6,}$/u.test(word)) {
        const typo = word.slice(0, Math.floor(word.length / 2)) + word.slice(Math.floor(word.length / 2) + 1);
        if (codeMatches(typo, right, question.wrong)) nearby.push(`${question.key}: "${typo}" for "${question.a}"`);
      }
    }
  }
  assert.ok(typeable().length > 400);
  assert.deepEqual(accepted, []);
  assert.deepEqual(refused, []);
  assert.deepEqual(nearby, []);
});

test("B1: common real typos of long words still pass, in single words and in names", () => {
  const typos: Array<[string, string[]]> = [
    ["mitocondria", ["Mitochondria"]], ["Mississipi", ["Mississippi"]], ["Pyrenes", ["Pyrenees"]], ["Tchaikovski", ["Tchaikovsky"]],
    ["photosyntesis", ["Photosynthesis"]], ["Sceince", ["Science"]], ["Hipopotamus", ["Hippopotamus"]], ["Cheeta", ["Cheetah"]],
    ["Phillidelphia", ["Philadelphia"]], ["Leonardo da Vinic", ["Leonardo da Vinci"]], ["Tutankamun", ["Tutankhamun"]],
    ["Alexander the Greta", ["Alexander the Great"]], ["Beethovan", ["Beethoven"]],
    ["Canbera", ["Canberra"]], ["Ulaanbataar", ["Ulaanbaatar"]], ["Switzerlnad", ["Switzerland"]],
  ];
  const lost = typos.filter(([guess, answers]) => !codeMatches(guess, answers, ["Something", "Else", "Entirely"])).map(([guess]) => guess);
  assert.deepEqual(lost, []);
  // A typo in two different words, or past the answer's allowance, goes to the AI instead.
  assert.equal(codeMatches("Nwe Yrok Citty", ["New York City"]), false);
  assert.equal(codeMatches("Mitocondrea", ["Mitochondria"]), true);
});

test("B1 in a round: Vitamin A for Vitamin C is wrong at once, and no AI check is spent on it", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  let asked = 0;
  rig.decide = (async (request: never) => { asked++; return decideWith(0.95)(request, undefined as never); }) as never;
  try {
    await rig.command("help");
    await typedRound(rig, "Which vitamin are oranges famous for?", "Vitamin C", ["C"], ["Vitamin A", "Vitamin D", "Vitamin K"]);
    await rig.message("Vitamin A", { user: bo });
    assert.deepEqual(guesses(rig), [{ user_id: IDS.bo, state: "wrong" }]);
    await rig.message("vitamin  d", { user: cy });
    assert.deepEqual(guesses(rig).map(guess => guess.state), ["wrong", "wrong"]);
    const revealed = await fireUntil(rig, reveals);
    assert.match(revealText(revealed), /Nobody got this one\. The answer is \*\*Vitamin C\*\*\./);
    assert.equal(asked, 0, "a wrong option is wrong without asking the AI");
    assert.equal(points(rig, IDS.bo), 0);
  } finally { rig.close(); }
});

test("B1, the daily: a typed answer one letter off is not right; the right one still is", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["trivia"], pool);
  try {
    await rig.command("help");
    const snap = { key: "q:1", q: "Which vitamin are oranges famous for?", a: "Vitamin C", also: [], wrong: [], kind: "typed", cat: "Our questions", d: "m", why: "", options: [], right: -1, typed: true };
    rig.exec("insert into trivia_daily (guild_id, day, date, qkey, snap, channel_id, message_id, posted_at, closes_at) values (?, 5, '2026-10-29', 'q:1', ?, ?, '900000000000000555', 0, ?)",
      IDS.guildA, JSON.stringify(snap), IDS.general, Date.now() + 86_400_000);
    const wrong = await rig.click("trivia:dt:5", { modal: "trivia-daily", fields: { answer: "Vitamin A" }, user: cy });
    assert.match(replies(wrong)[0]!, /^Not this time\. The answer is \*\*Vitamin C\*\*/);
    const right = await rig.click("trivia:dt:5", { modal: "trivia-daily", fields: { answer: "vitamin c" }, user: bo });
    assert.match(replies(right)[0]!, /^Right!/);
  } finally { rig.close(); }
});

test("the bank's round-1 edits: the typed answers people give are accepted, three why lines say the whole fact, two ambiguous questions are fixed", () => {
  const byKey = (id: string) => bank().find(question => question.key === `b:${id}`)!;
  const accepts: Array<[string, string[]]> = [
    ["ani06", ["Kira", "Light", "Light Yagami"]], ["his40", ["Persian", "Persia", "Persian Empire"]], ["his13", ["MLK Jr", "MLK Jr.", "Dr King", "Martin Luther King"]],
    ["his14", ["Tut", "King Tut"]], ["his22", ["Spartans", "Sparta"]], ["gen14", ["San Fran", "SF", "San Francisco"]], ["sci45", ["Sputnik I", "Sputnik", "Sputnik 1"]],
  ];
  for (const [id, guesses] of accepts) {
    const question = byKey(id);
    for (const guess of guesses) assert.ok(codeMatches(guess, [question.a, ...question.also], question.wrong), `${id}: ${guess}`);
  }
  assert.match(byKey("spo41").why, /seven players in the pool, usually six field players and a goalkeeper/);
  assert.match(byKey("food39").why, /Vanilla planifolia, a climbing orchid native to Mexico/);
  assert.match(byKey("sci18").why, /holds the protons and neutrons/);
  assert.match(byKey("spo12").q, /regular 5-on-5 basketball game/);
  assert.equal(byKey("food04").kind, "choice", "buttons only: several fruits could be argued");
});

test("round 2: a leading 'A' that is part of the answer is kept ('A negative', 'A-ha'); 'The' and a 'A' before a longer title still don't matter", () => {
  assert.equal(codeMatches("negative", ["A negative"], ["O negative", "B negative"]), false);
  assert.equal(codeMatches("a negative", ["A negative"]), true);
  assert.equal(codeMatches("A Negative", ["A negative"], ["O negative"]), true);
  assert.equal(codeMatches("major", ["A major"]), false);
  assert.equal(codeMatches("ha", ["A-ha"]), false);
  assert.equal(codeMatches("a-ha", ["A-ha"]), true);
  assert.equal(codeMatches("Clockwork Orange", ["A Clockwork Orange"]), true);
  assert.equal(codeMatches("A Clockwork Orange", ["Clockwork Orange"]), true);
  assert.equal(codeMatches("Beatles", ["The Beatles"]), true);
  assert.equal(codeMatches("The Beatles", ["Beatles"]), true);
  assert.equal(codeMatches("an inconvenient truth", ["Inconvenient Truth"]), true);
});

test("round 2 S1: real words one changed letter away are different answers; an added, dropped or swapped letter is a typo", () => {
  const apart: Array<[string, string]> = [
    ["Manet", "Monet"], ["Rhone", "Rhine"], ["Rhône", "Rhine"], ["Mouse", "Moose"], ["Photon", "Proton"], ["Hindi", "Hindu"], ["Hindu", "Hindi"],
    ["Athens", "Athena"], ["Plato", "Pluto"], ["Iceland", "Ireland"], ["Ireland", "Iceland"], ["Lactase", "Lactose"], ["Cerium", "Cesium"],
    ["Freyr", "Freya"], ["Linus", "Linux"], ["Carver", "Carter"], ["Ilium", "Ileum"], ["Hermes", "Herpes"], ["Sweden", "Swedes"], ["Slovakia", "Slovenia"],
  ];
  const accepted = apart.filter(([guess, right]) => codeMatches(guess, [right])).map(([guess, right]) => `${guess} for ${right}`);
  assert.deepEqual(accepted, []);
  // Added, dropped and swapped letters, in 5 to 8 letter words, are still typos; a changed letter is when the word is long.
  const typos: Array<[string, string]> = [
    ["Mose", "Moose"], ["Mosoe", "Moose"], ["Moosee", "Moose"], ["Plutoo", "Pluto"], ["Plto", "Pluto"], ["Pluot", "Pluto"], ["Protn", "Proton"], ["Photn", "Photon"],
    ["Ireand", "Ireland"], ["Irelnad", "Ireland"], ["Monnet", "Monet"], ["Slovenai", "Slovenia"], ["Beethovan", "Beethoven"], ["Tchaikovski", "Tchaikovsky"],
  ];
  assert.deepEqual(typos.filter(([guess, right]) => !codeMatches(guess, [right])).map(([guess]) => guess), []);
  // A changed letter in a word of 9 letters or more is still a typo ("Beethovan"), but not in a short one.
  assert.equal(codeMatches("Mitochondrea", ["Mitochondria"]), true);
  assert.equal(codeMatches("Mooze", ["Moose"]), false);
});
