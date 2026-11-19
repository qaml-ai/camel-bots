// Dice notation and rolling: "d20", "2d6+3", "4d6kh3" (keep the highest 3), "2d20kl1" (keep the lowest), "adv" and
// "dis" (2d20kh1, 2d20kl1), and whole numbers, joined by + or -. Change the limits here; add a word like "adv" to
// SHORTCUTS.

/** Most dice in one roll, and most sides a die may have. */
export const MAX_DICE = 100;
export const MAX_SIDES = 1_000;
/** Biggest whole number a roll may add. */
const MAX_NUMBER = 1_000_000;
/** Words read as notation, and how a roll of one reads in the reply. */
const SHORTCUTS: Readonly<Record<string, { notation: string; shown: string }>> = {
  adv: { notation: "2d20kh1", shown: "a d20 with advantage" },
  dis: { notation: "2d20kl1", shown: "a d20 with disadvantage" },
};
/** Rolls of more than this many dice or terms are shown as their total alone, so the reply stays short. */
const SHOW_DICE_UP_TO = 30;

/** One part of a roll: dice (`count`d`sides`, maybe keeping some), or a number. `sign` is 1 or -1. */
export type Term =
  | { kind: "dice"; sign: 1 | -1; count: number; sides: number; keep?: { high: boolean; count: number } }
  | { kind: "number"; sign: 1 | -1; value: number };

/** What was rolled: the total, and each term's dice (dropped ones marked). */
export interface Rolled {
  total: number;
  terms: Array<{ term: Term; dice: Array<{ value: number; dropped: boolean }> }>;
}

/**
 * A typed roll as terms, `notation` as it is rolled again (a do-again button) and `shown` as the reply says it; or why
 * it can't be rolled: "bad" (not notation) or "big" (over the limits).
 */
export function parseNotation(text: string): { terms: Term[]; notation: string; shown: string } | { error: "bad" | "big" } {
  const typed = text.toLowerCase().replace(/\s+/g, "").replace(/−/g, "-");
  const shortcut = Object.hasOwn(SHORTCUTS, typed) ? SHORTCUTS[typed] : undefined;
  const cleaned = shortcut?.notation ?? typed;
  if (!/^[+-]?[0-9dkhl]+([+-][0-9dkhl]+)*$/.test(cleaned)) return { error: "bad" };
  const terms: Term[] = [];
  let dice = 0;
  for (const part of cleaned.match(/[+-]?[^+-]+/g) ?? []) {
    const sign = part.startsWith("-") ? -1 : 1;
    const body = part.replace(/^[+-]/, "");
    const number = /^\d+$/.exec(body);
    if (number) {
      const value = Number(body);
      if (value > MAX_NUMBER) return { error: "big" };
      terms.push({ kind: "number", sign, value });
      continue;
    }
    const found = /^(\d*)d(\d+)(?:k([hl])(\d+))?$/.exec(body);
    if (!found) return { error: "bad" };
    const count = found[1] ? Number(found[1]) : 1;
    const sides = Number(found[2]);
    if (count < 1 || sides < 2) return { error: "bad" };
    dice += count;
    if (count > MAX_DICE || sides > MAX_SIDES || dice > MAX_DICE) return { error: "big" };
    const term: Term = { kind: "dice", sign, count, sides };
    if (found[3]) {
      const keep = Number(found[4]);
      if (keep < 1 || keep >= count) return { error: "bad" };
      term.keep = { high: found[3] === "h", count: keep };
    }
    terms.push(term);
  }
  if (!terms.some(term => term.kind === "dice")) return { error: "bad" };
  const notation = shortcut ? typed : terms.map((term, index) => termText(term, index === 0)).join("");
  return { terms, notation, shown: shortcut?.shown ?? notation };
}

/** A term as it reads in the reply: "2d6", "+3", "-d4", "4d6kh3". */
function termText(term: Term, first: boolean): string {
  const sign = term.sign < 0 ? "-" : first ? "" : "+";
  if (term.kind === "number") return `${sign}${term.value}`;
  const keep = term.keep ? `k${term.keep.high ? "h" : "l"}${term.keep.count}` : "";
  return `${sign}${term.count === 1 ? "" : term.count}d${term.sides}${keep}`;
}

/** Roll the terms. `random` gives a number in [0, 1) (tests pass their own). */
export function roll(terms: readonly Term[], random: () => number = Math.random): Rolled {
  let total = 0;
  const rolled: Rolled["terms"] = [];
  for (const term of terms) {
    if (term.kind === "number") {
      total += term.sign * term.value;
      rolled.push({ term, dice: [] });
      continue;
    }
    const values = Array.from({ length: term.count }, () => 1 + Math.floor(random() * term.sides));
    // Which dice a "keep" drops: the lowest (kh) or highest (kl) beyond the count kept.
    const order = values.map((value, index) => ({ value, index })).sort((a, b) => (term.keep?.high ? b.value - a.value : a.value - b.value));
    const kept = new Set(order.slice(0, term.keep?.count ?? term.count).map(die => die.index));
    const dice = values.map((value, index) => ({ value, dropped: !kept.has(index) }));
    for (const die of dice) if (!die.dropped) total += term.sign * die.value;
    rolled.push({ term, dice });
  }
  return { total, terms: rolled };
}

/** How the dice read in brackets: "3 + 5 + 3", "~~2~~ + 4 + 5 + 6", "14 - 2". Empty when there are too many. */
export function diceText(rolled: Rolled): string {
  if (rolled.terms.length > SHOW_DICE_UP_TO || rolled.terms.reduce((sum, part) => sum + part.dice.length, 0) > SHOW_DICE_UP_TO) return "";
  return rolled.terms.map((part, index) => {
    const values = part.term.kind === "number" ? String(part.term.value) : part.dice.map(die => (die.dropped ? `~~${die.value}~~` : String(die.value))).join(" + ");
    const wrapped = part.term.sign < 0 && part.dice.length > 1 ? `(${values})` : values;
    return index === 0 ? (part.term.sign < 0 ? `-${wrapped}` : wrapped) : `${part.term.sign < 0 ? " - " : " + "}${wrapped}`;
  }).join("");
}

/** The dice that count, without markdown, and the ones a keep left out. */
export function plainDice(rolled: Rolled): { kept: string; dropped: number[] } {
  if (rolled.terms.length > SHOW_DICE_UP_TO || rolled.terms.reduce((sum, part) => sum + part.dice.length, 0) > SHOW_DICE_UP_TO) return { kept: "", dropped: [] };
  const dropped: number[] = [];
  const kept = rolled.terms.map((part, index) => {
    const dice = part.dice.filter(die => { if (die.dropped) dropped.push(die.value); return !die.dropped; });
    const values = part.term.kind === "number" ? String(part.term.value) : dice.map(die => String(die.value)).join(" + ");
    const wrapped = part.term.sign < 0 && dice.length > 1 ? `(${values})` : values;
    return index === 0 ? (part.term.sign < 0 ? `-${wrapped}` : wrapped) : `${part.term.sign < 0 ? " - " : " + "}${wrapped}`;
  }).join("");
  return { kept, dropped };
}

/** Whether the roll is one kept die and nothing else: "rolled a d20". */
export function singleDie(rolled: Rolled): boolean {
  return rolled.terms.length === 1 && rolled.terms[0]!.dice.length === 1;
}

/** The one d20 kept, when the roll has exactly one (a natural 20 or a 1 shows), else null. */
export function keptD20(rolled: Rolled): number | null {
  const kept = rolled.terms.filter(part => part.term.kind === "dice" && part.term.sides === 20).flatMap(part => part.dice.filter(die => !die.dropped));
  return kept.length === 1 ? kept[0]!.value : null;
}

/** "a, b, c" → the options, trimmed, empty ones left out. */
export function splitOptions(text: string): string[] {
  return text.split(",").map(option => option.trim()).filter(Boolean);
}
