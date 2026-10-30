// Judging a typed answer by code, the way a fair host would (games.md 8.4): case, accents, punctuation, a leading
// "the", number words and small typos don't matter. What code can't settle goes to ctx.decide (ai.ts), if it looks
// like an answer at all. Also the hint's pattern. Pure functions, no queries.

const NUMBER_WORDS: Readonly<Record<string, string>> = {
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15", sixteen: "16", seventeen: "17", eighteen: "18",
  nineteen: "19", twenty: "20", thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90",
};

/** An answer as code compares it: no accents or punctuation, lower case, "&" as "and", number words as digits, no leading article. */
export function normalize(text: string): string {
  const words = text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ")
    .replace(/(\d),(\d{3})/g, "$1$2").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean)
    .map(word => NUMBER_WORDS[word] ?? word);
  // "The" never matters; "a" and "an" only before a title of two words or more ("A Clockwork Orange", not "A negative" or "A-ha").
  if (/^(the|a|an)$/.test(words[0] ?? "") && words.length > (words[0] === "the" ? 1 : 2)) words.shift();
  return words.join(" ");
}

/**
 * Edits between two texts (Damerau-Levenshtein, with swaps of two neighbours as one edit). `changes` false: a letter can't
 * be changed for another, only added, dropped or swapped with its neighbour ("Monet" and "Manet" are then 2 apart).
 */
export function distance(a: string, b: string, changes = true): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : changes ? 1 : Infinity;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = best;
    }
  }
  return rows[a.length]![b.length]!;
}

/** A Roman numeral ("xiv", "xviii"): one letter apart is another number, so it never takes a typo. */
const NUMERAL = /^(?=[mdclxvi])m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/;

/** The same text, or the same without its spaces ("newyork city"). */
const same = (typed: string, right: string) => typed === right || typed.replace(/ /g, "") === right.replace(/ /g, "");

/** From this many letters a typo may be a changed letter (and 2 edits); a shorter word's typo is an added, dropped or swapped one. */
const CHANGE_FROM = 9;

/** How many edits a typed word may be from this right word: none in short words, numbers and numerals, else 1 or 2. */
function allowance(word: string): number {
  if (word.length < 5 || /\d/.test(word) || NUMERAL.test(word)) return 0;
  return word.length >= CHANGE_FROM ? 2 : 1;
}

/**
 * Whether `typed` is a typo of `right` (both normalized): the same number of words, 1 edit in all (2 in an answer of 10
 * letters or more), only inside words of 5 letters or more, and a word keeps its first letter and stays 4 letters or
 * more. In a word under CHANGE_FROM letters the edit is an added, dropped or swapped letter, never a changed one: real
 * words one letter apart (Monet and Manet, Rhine and Rhone, Pluto and Plato) are different answers.
 */
function isTypo(typed: string, right: string): boolean {
  const a = typed.split(" "), b = right.split(" ");
  if (a.length !== b.length || /\d/.test(right)) return false;
  let left = right.length >= 10 ? 2 : 1;
  for (let i = 0; i < b.length; i++) {
    if (a[i] === b[i]) continue;
    const room = Math.min(left, allowance(b[i]!));
    if (!room || a[i]![0] !== b[i]![0] || a[i]!.length < 4) return false;
    const edits = distance(a[i]!, b[i]!, b[i]!.length >= CHANGE_FROM);
    if (edits > room) return false;
    left -= edits;
  }
  return true;
}

/**
 * Whether a guess names a wrong option and not the right answer: it says one (case, accents and spaces aside), or it is
 * a typo as near to one as to the right answer ("QWERTZ" for QWERTY). Such a guess is never right, and needs no AI.
 */
export function namesWrongOption(guess: string, answers: readonly string[], wrong: readonly string[]): boolean {
  const typed = normalize(guess);
  const right = answers.map(normalize).filter(Boolean), options = wrong.map(normalize).filter(Boolean);
  if (!typed || !options.length || right.some(answer => same(typed, answer))) return false;
  if (options.some(option => same(typed, option))) return true;
  const nearest = Math.min(...right.map(answer => distance(typed, answer)));
  return options.some(option => isTypo(typed, option) && distance(typed, option) <= nearest);
}

/**
 * Whether code accepts `guess` for an answer (or one of its other right answers): the same text, or a typo of it.
 * `wrong` are the question's wrong options: a guess that says one, or is as near to one, is never right.
 */
export function codeMatches(guess: string, answers: readonly string[], wrong: readonly string[] = []): boolean {
  const typed = normalize(guess);
  if (!typed) return false;
  // A guess listing several answers ("paris or rome", "a, b") only counts as one answer that is written that way.
  if (/\bor\b|\/|,(?!\d{3})/.test(guess.toLowerCase())) return answers.some(answer => normalize(answer) === typed);
  const right = answers.map(normalize).filter(Boolean);
  if (right.some(answer => same(typed, answer))) return true;
  return !namesWrongOption(guess, answers, wrong) && right.some(answer => isTypo(typed, answer));
}

/** Whether a message looks like an answer worth asking the AI about: short, not a question, no link. */
export function looksLikeAnswer(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.length <= 60 && trimmed.split(/\s+/).length <= 6 && !trimmed.endsWith("?") && !/https?:\/\/|www\./i.test(trimmed);
}

/** The hint: each word's first letter, an underscore for every other letter or digit ("N__ Y___ C___"). */
export function hintPattern(answer: string): { pattern: string; letters: number } {
  let letters = 0;
  const pattern = answer.replace(/[\p{L}\p{N}]+/gu, word => {
    letters += word.length;
    return word[0] + "_".repeat(word.length - 1);
  });
  return { pattern, letters };
}
