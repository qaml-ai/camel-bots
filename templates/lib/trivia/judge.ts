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
  if (words.length > 1 && /^(the|a|an)$/.test(words[0]!)) words.shift();
  return words.join(" ");
}

/** Edits between two texts (Damerau-Levenshtein, with swaps of two neighbours as one edit). */
export function distance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = best;
    }
  }
  return rows[a.length]![b.length]!;
}

/** Whether code accepts `guess` for an answer (or one of its other right answers). */
export function codeMatches(guess: string, answers: readonly string[]): boolean {
  const typed = normalize(guess);
  if (!typed) return false;
  // A guess listing several answers ("paris or rome", "a, b") only counts as one answer that is written that way.
  if (/\bor\b|\/|,(?!\d{3})/.test(guess.toLowerCase())) return answers.some(answer => normalize(answer) === typed);
  return answers.some(answer => {
    const right = normalize(answer);
    if (!right) return false;
    if (typed === right || typed.replace(/ /g, "") === right.replace(/ /g, "")) return true;
    // Numbers and short answers must match exactly; longer ones may be a typo away.
    if (/\d/.test(right) || right.length < 5) return false;
    return distance(typed, right) <= (right.length >= 10 ? 2 : 1);
  });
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
