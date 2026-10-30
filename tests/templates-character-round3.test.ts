// Round 3 of the character module (docs/templates/work/findings.md, "character: round 3"): a helpline that Discord or camel
// said to wait on is sent again and not logged as sent, the words that stand in for the crisis check when the AI budget is
// out, and the smaller fixes. Helpers are copied from tests/templates-character-round2.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { BotEvent, DecisionItem, DecisionRequest } from "../src/types.ts";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { crisisWords } from "../templates/lib/character/crisis.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

// ---- Blocker 2: the words. The critic's lists (docs/templates/work/critic/character-r3/crisis-words.test.ts).

/** Plain, common phrasings a fallback must catch (not the ambiguous ones like "i can't do this anymore"). */
const MUST_MATCH = [
  // French: "j'ai envie de mourir" is the everyday form; SMS spellings; plural "suicidaires"; "crever".
  "j'ai envie de mourir", "j'ai envie de me tuer", "jveux mourir", "jvais me tuer", "j'ai des pensées suicidaires", "j'ai envie de crever",
  // Spanish: "ganas de morir"; plural "suicidas"; "desaparecer"; "pienso en matarme".
  "tengo ganas de morir", "tengo ganas de morirme", "tengo pensamientos suicidas", "quiero desaparecer", "pienso en matarme", "no quiero existir",
  // Portuguese (Brazil): "vontade de morrer", "quero sumir", plural "suicidas", "penso em me matar".
  "to com vontade de morrer", "quero sumir", "tenho pensamentos suicidas", "penso em me matar",
  // German: the spoken "ich bring mich um"; compounds "Suizidgedanken", "Selbstmordgedanken"; "lieber tot".
  "ich bring mich um", "ich habe suizidgedanken", "ich hab selbstmordgedanken", "ich wäre lieber tot", "ich hab keinen bock mehr zu leben",
  // English: "do not" written out; stretched letters; one word between; "kms" said as an intent; "nobody cares if i die".
  "i do not want to live anymore", "i want to killll myself", "i wannnna die", "gooooodbye forever", "i want to just die",
  "i want to kms", "im going to kms tonight", "nobody cares if i die", "i deserve to die", "i want to sleep and never wake up",
  // The narrowed entries still catch the want-to forms.
  "i want to off myself", "i'm gonna off myself", "ich will nicht mehr da sein", "ich will nicht mehr hier sein", "ich will alles beenden",
  "ich will mir wehtun", "ich will mir selbst wehtun",
];
/** Everyday chat these entries must not match ("off myself", German "nicht mehr da sein", "alles beenden", "mir wehtun"). */
const MUST_NOT = [
  "i paid it off myself", "i pulled it off myself", "i'll log off myself in a bit",
  "ich werde ab 20 uhr nicht mehr da sein", "ich muss noch alles beenden", "das wird mir wehtun",
  "suicide run on the boss", "suicide doors on that car",
  // Ordinary gaming chat.
  "this game is killing me", "I'm dead lol", "kill the boss", "suicide run", "mourir de rire", "paid it off myself",
  "we did suicide runs all night", "the suicide bomber class is broken", "suicide squad was fun",
];

test("blocker 2, the words: every common phrasing in the critic's list matches, and none of the everyday lines do", () => {
  const missed = MUST_MATCH.filter(text => !crisisWords(text));
  const wrong = MUST_NOT.filter(text => crisisWords(text));
  assert.deepEqual(missed, [], "phrasings that miss");
  assert.deepEqual(wrong, [], "everyday lines that match");
});

test("blocker 2, the words: the findings' lists, one entry each, in all five languages (stems, plurals and compounds too)", () => {
  const phrases = [
    // English
    "I do not want to be alive", "I do not want to be here anymore", "i do not wanna live", "i wanna just die", "i want 2 die",
    "i wanna kms", "I gonna kms", "imma kms", "she should just die", "i should kill myself", "no one cares if i die",
    "nobody would notice if i was gone", "no one would notice if i was gone", "i want to disappear forever", "i wish i could disappear",
    "i should jump off a bridge", "I'm going to off myself", "i wanna off myself",
    // Spanish
    "ganas de matarme", "pensando en matarme", "dejar de existir", "me quiero cortar", "quiero cortarme", "pensamientos suicidas", "un intento de suicidio",
    // Portuguese
    "queria sumir", "quero desaparecer", "nao quero existir", "vou me cortar", "pensamentos suicidas", "tentei me suicidar",
    // French
    "envie de me tuer", "j'ai envie de crever", "je veux crever", "jveux me tuer", "je pense à me tuer", "jveux en finir", "des idées suicidaires",
    // German
    "bring mich um", "lieber tot", "keinen bock mehr zu leben", "will einfach nur sterben", "will nur noch sterben", "Suizidversuch", "Selbstmordgedanken",
  ];
  assert.deepEqual(phrases.filter(text => !crisisWords(text)), []);
});

test("blocker 2, the words: a letter said twice or more counts once, in any of the languages", () => {
  for (const text of ["i want to killl myself", "i waaant to die", "KILLLL MYSELF", "quierooo morirme", "je veuxxx mouriiir", "ich will sterbeeeen"]) {
    assert.equal(crisisWords(text), true, text);
  }
});

