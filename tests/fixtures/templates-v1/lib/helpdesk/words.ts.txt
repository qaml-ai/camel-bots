// The word index: no vectors and no full-text search (SQLite's fts5 is refused), so each note keeps its words in
// helpdesk_terms, weighted (title and "other ways people ask" 3, its text 1, words learned from questions that helped
// 0.5), and a search scores notes by the question's words, rarer words counting more. A FAQ that fits LIMITS.wholeFaq
// goes to the check whole, so the index matters for bigger ones, for search_notes, notesFor and the AI-off quotes.
import type { Ctx } from "camel-bots";
import { LIMITS } from "./config.ts";

/** Common English words that say nothing about which note answers. */
const STOP = " a an and are as at be but by can do does for from get got have how i if in into is it its me my no not of on or our so that the their them then there they this to was we what when where which who why will with you your ";
/** Scripts written without spaces: their words become pairs of characters. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

/** English endings trimmed, so "roles" finds "role", "verified" finds "verify" and "closing" finds "close". */
function stem(word: string): string {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  let base = word;
  if (/i(es|ed)$/.test(base)) base = `${base.slice(0, -3)}y`;
  else if (/(s|x|z|ch|sh)es$/.test(base)) base = base.slice(0, -2);
  else if (base.endsWith("ing") && base.length >= 6) base = base.slice(0, -3);
  else if (base.endsWith("ed") && base.length >= 5) base = base.slice(0, -2);
  else if (/[^s]s$/.test(base)) base = base.slice(0, -1);
  return base.length >= 4 && base.endsWith("e") ? base.slice(0, -1) : base;
}

/** A text's search words, in order, repeats kept: lowercase, accents gone, common English words dropped. */
export function words(text: string): string[] {
  const plain = text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "");
  const found: string[] = [];
  for (const word of plain.split(/[^\p{L}\p{N}]+/u)) {
    if (!word) continue;
    if (UNSPACED.test(word)) {
      const chars = [...word];
      if (chars.length === 1) found.push(word);
      for (let at = 0; at + 1 < chars.length; at++) found.push(chars[at]! + chars[at + 1]!);
      continue;
    }
    if (STOP.includes(` ${word} `) || (word.length < 2 && !/\d/.test(word))) continue;
    found.push(stem(word));
  }
  return found;
}

/** A question's words as one line ("asked 3 times" groups questions by it). */
export const normalize = (text: string) => words(text).slice(0, 30).join(" ");

/** A note's terms and weights: its title and other ways people ask 3, its text 1; at most LIMITS.termsPerNote. */
export function noteTerms(note: { title: string; body: string; also: string }): Array<[string, number]> {
  const weights = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const word of words(`${note.title} ${note.also}`)) weights.set(word, 3);
  for (const word of words(note.body)) {
    if (!weights.has(word)) weights.set(word, 1);
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...weights].sort((a, b) => b[1] - a[1] || (counts.get(b[0]) ?? 0) - (counts.get(a[0]) ?? 0)).slice(0, LIMITS.termsPerNote);
}

/** Index a note again (its learned words stay). `fresh`: a note just made, with no words to replace. */
export async function indexNote(ctx: Ctx, guild: string, id: number, note: { title: string; body: string; also: string }, fresh = false): Promise<void> {
  if (!fresh) await ctx.sql.exec("delete from helpdesk_terms where guild_id = ? and note_id = ? and learned = 0", guild, id);
  await ctx.sql.exec(
    `insert into helpdesk_terms (guild_id, term, note_id, weight, learned) select ?, json_extract(value, '$[0]'), ?, json_extract(value, '$[1]'), 0
     from json_each(?) where true on conflict (guild_id, term, note_id) do update set weight = excluded.weight, learned = 0`,
    guild, id, JSON.stringify(noteTerms(note)));
}

/** A question that helped teaches its notes the words people use (0.5 each, LIMITS.learnedPerNote a note). */
export async function learnWords(ctx: Ctx, guild: string, ids: readonly number[], question: string): Promise<void> {
  const terms = JSON.stringify([...new Set(words(question))].slice(0, LIMITS.queryTerms));
  for (const id of ids) {
    await ctx.sql.exec(
      `insert into helpdesk_terms (guild_id, term, note_id, weight, learned) select ?, value, ?, 0.5, 1 from json_each(?)
       where (select count(*) from helpdesk_terms where guild_id = ? and note_id = ? and learned = 1) < ? on conflict (guild_id, term, note_id) do nothing`,
      guild, id, terms, guild, id, LIMITS.learnedPerNote);
  }
}

/** A note the search found: its score, how many of the question's words it has, and whether one is in its title. */
export interface Found { id: number; title: string; body: string; also: string; source: string; score: number; matched: number; titled: number }

/**
 * The notes that best match `text`, best first: each word scores its weight over how many notes have it, then a note
 * gains 5% for each 👍 (10 at most) and loses 30% when 👎 outnumber 👍 by 3 or more. One query.
 */
export async function search(ctx: Ctx, guild: string, text: string, limit: number): Promise<Found[]> {
  const terms = [...new Set(words(text))].slice(0, LIMITS.queryTerms);
  if (!terms.length) return [];
  const rows = await ctx.sql.query<Found & { helpful: number; unhelpful: number }>(
    `select t.note_id as id, n.title, n.body, n.also, n.source, n.helpful, n.unhelpful, sum(t.weight / df.n) as score,
       count(*) as matched, max(case when t.weight >= 3 then 1 else 0 end) as titled
     from helpdesk_terms t
     join (select term, count(*) as n from helpdesk_terms where guild_id = ? and term in (select value from json_each(?)) group by term) df on df.term = t.term
     join helpdesk_notes n on n.guild_id = t.guild_id and n.id = t.note_id
     where t.guild_id = ? and t.term in (select value from json_each(?)) group by t.note_id order by score desc limit ?`,
    guild, JSON.stringify(terms), guild, JSON.stringify(terms), limit * 3);
  return rows.map(row => {
    const liked = 1 + 0.05 * Math.min(row.helpful, 10);
    const disliked = row.unhelpful >= row.helpful + 3 ? 0.7 : 1;
    return { id: row.id, title: row.title, body: row.body, also: row.also, source: row.source, score: row.score * liked * disliked, matched: row.matched, titled: row.titled };
  }).sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * The note that matches so clearly it can stand without AI (the AI off, or unavailable): two or more of the question's
 * words, one in its title or other ways people ask, and at least twice the next note's score.
 */
export function strongMatch(found: readonly Found[]): Found | null {
  const [first, second] = found;
  if (!first || first.matched < 2 || !first.titled) return null;
  return !second || first.score >= second.score * 2 ? first : null;
}
