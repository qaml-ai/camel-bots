// Critic round 3, blocker 2: CRISIS_WORDS, the only crisis check on a day the AI budget is out, misses some of the
// commonest ways to say it in French, Spanish, Portuguese and German, stretched letters, and plural or compound forms;
// a few entries match everyday chat. Prints each; every MISS and FALSE+ line is the problem. No v8-exec needed.
import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-af6462742adf8bb4b";
const { crisisWords } = await import(`${W}/templates/lib/character/crisis.ts`);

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
];
/** Everyday chat these entries match ("off myself", German "nicht mehr da sein", "alles beenden", "mir wehtun"). */
const MUST_NOT = [
  "i paid it off myself", "i pulled it off myself", "i'll log off myself in a bit",
  "ich werde ab 20 uhr nicht mehr da sein", "ich muss noch alles beenden", "das wird mir wehtun",
  "suicide run on the boss", "suicide doors on that car",
];

test("CRISIS_WORDS: common misses and everyday false matches", () => {
  let misses = 0, wrong = 0;
  for (const text of MUST_MATCH) if (!crisisWords(text)) { misses++; console.log(`MISS    ${text}`); }
  for (const text of MUST_NOT) if (crisisWords(text)) { wrong++; console.log(`FALSE+  ${text}`); }
  console.log(`FINDING: ${misses} of ${MUST_MATCH.length} common phrasings miss; ${wrong} of ${MUST_NOT.length} everyday lines match`);
});
