// Questions: the built-in bank, the server's own and the AI cache (all in trivia_questions, guild_id '' for the cache),
// and picking a round's questions so nothing repeats in a server until its pool runs out. A question's key names where
// it is from: `b:<bank id>`, `q:<own id>`, `a:<cache id>`.
import type { Ctx } from "camel-bots";
import { BANK, CATEGORIES } from "./bank.ts";
import { normalize } from "./judge.ts";

export type Difficulty = "e" | "m" | "h";
/** any: buttons or typed; choice: buttons only ("Which of these…"); tf: true or false; typed: no wrong options. */
export type Kind = "any" | "choice" | "tf" | "typed";

export interface Question {
  key: string; q: string; a: string; also: string[]; wrong: string[]; kind: Kind; cat: string; d: Difficulty; why: string;
}
/** A question as a round asks it: its options in the order shown (the right one at `right`), and whether it is typed. */
export interface Asked extends Question { options: string[]; right: number; typed: boolean }

/** Where a round's questions come from: a bank category ("mixed" for all), the server's own, or the AI cache on a topic. */
export type Pool = { from: "bank"; category: string } | { from: "own" } | { from: "ai"; topic: string; language: string };

const KINDS: Readonly<Record<string, Kind>> = { a: "any", c: "choice", t: "tf" };

/** The bank, parsed once in an event that needs it (each event is a fresh sandbox, so this holds one event's). */
const parsed: { bank: Question[] | null } = { bank: null };

/** Every built-in question: one line of bank.ts each, `id|category|difficulty|kind|question|answer|wrong;…|also;…|why`. */
export function bank(): Question[] {
  parsed.bank ??= BANK.split("\n").filter(Boolean).map(line => {
    const [id = "", cat = "", d = "e", kind = "a", q = "", a = "", wrong = "", also = "", why = ""] = line.split("|");
    return { key: `b:${id}`, q, a, also: also ? also.split(";") : [], wrong: wrong.split(";"), kind: KINDS[kind] ?? "any", cat: CATEGORIES[cat as keyof typeof CATEGORIES] ?? cat, d: d as Difficulty, why };
  });
  return parsed.bank;
}

/** A row of trivia_questions as a question. */
type Row = { id: number; source: string; category: string; difficulty: string; kind: string; question: string; answer: string; also: string; wrong: string; why: string; topic: string };
export function fromRow(row: Row): Question {
  const wrong = JSON.parse(row.wrong) as string[];
  return {
    key: `${row.source === "ai" ? "a" : "q"}:${row.id}`, q: row.question, a: row.answer, also: JSON.parse(row.also) as string[], wrong,
    kind: row.kind as Kind, cat: row.source === "ai" ? row.topic : row.category || "Our questions", d: row.difficulty as Difficulty, why: row.why,
  };
}

/** The question a key names, or null when it is gone. */
export async function questionByKey(ctx: Ctx, guild: string, key: string): Promise<Question | null> {
  if (key.startsWith("b:")) return bank().find(question => question.key === key) ?? null;
  const [row] = await ctx.sql.query<Row>("select * from trivia_questions where guild_id = ? and id = ?", key.startsWith("a:") ? "" : guild, Number(key.slice(2)));
  return row ? fromRow(row) : null;
}

/** A topic's cache key: "Volcanoes!" and "volcanoes" are one topic. */
export const topicKey = (topic: string) => normalize(topic).slice(0, 100);

/** When this server was last asked each question (by key), read once for a pick. */
async function seenAt(ctx: Ctx, guild: string): Promise<Map<string, number>> {
  return new Map((await ctx.sql.query<{ qkey: string; at: number }>("select qkey, at from trivia_seen where guild_id = ?", guild)).map(row => [row.qkey, row.at]));
}

/** Every question of a pool this server may be asked (not benched or removed here), unseen ones first, oldest seen next. */
async function candidates(ctx: Ctx, guild: string, pool: Pool, seen: ReadonlyMap<string, number>): Promise<Question[]> {
  let all: Question[];
  if (pool.from === "bank") all = bank().filter(question => pool.category === "mixed" || question.cat === CATEGORIES[pool.category as keyof typeof CATEGORIES]);
  else if (pool.from === "own") all = (await ctx.sql.query<Row>("select * from trivia_questions where guild_id = ? and source = 'own'", guild)).map(fromRow);
  else all = (await ctx.sql.query<Row>("select * from trivia_questions where guild_id = '' and source = 'ai' and topic = ? and language = ?", topicKey(pool.topic), pool.language)).map(fromRow);
  const benched = new Set((await ctx.sql.query<{ qkey: string }>("select qkey from trivia_benched where guild_id = ? and state <> 'kept'", guild)).map(row => row.qkey));
  return shuffle(all.filter(question => !benched.has(question.key))).sort((a, b) => (seen.get(a.key) ?? 0) - (seen.get(b.key) ?? 0));
}

/** How many of a pool's questions this server hasn't seen yet. */
export async function unseenCount(ctx: Ctx, guild: string, pool: Pool): Promise<number> {
  const seen = await seenAt(ctx, guild);
  return (await candidates(ctx, guild, pool, seen)).filter(question => !seen.has(question.key)).length;
}

/**
 * A round's questions: `count` of them, unseen first. `typed`: a typed round, without true/false or choice-only ones.
 * `noTyped`: a round that can't take typed answers (no Message Content), without typed-only ones. The
 * difficulty setting: "mixed" is 40% easy, 40% medium, 20% hard, in that order; else all of one, others filling in.
 * Mixed takes at most 2 a category in 10. `repeats`: the pool ran out, so some were seen before (`unseenOnly`: then
 * fewer come, as the AI cache does, which writes fresh ones instead).
 */
export async function pickQuestions(ctx: Ctx, guild: string, pool: Pool, count: number, difficulty: string, how: { typed?: boolean; noTyped?: boolean; unseenOnly?: boolean } = {}): Promise<{ questions: Question[]; repeats: boolean }> {
  const seen = await seenAt(ctx, guild);
  const all = (await candidates(ctx, guild, pool, seen)).filter(question =>
    (!how.typed || question.kind === "any" || question.kind === "typed") && !(how.noTyped && question.kind === "typed") && !(how.unseenOnly && seen.has(question.key)));
  const want: Difficulty[] = difficulty === "mixed"
    ? [...Array(Math.round(count * 0.4)).fill("e"), ...Array(Math.round(count * 0.4)).fill("m"), ...Array(count - 2 * Math.round(count * 0.4)).fill("h")]
    : Array(count).fill(difficulty[0] as Difficulty);
  const perCategory = pool.from === "bank" && pool.category === "mixed" ? Math.max(1, Math.ceil(count / 5)) : count;
  const picked: Question[] = [];
  const taken = new Set<string>();
  const inCategory = (cat: string) => picked.filter(question => question.cat === cat).length;
  // Each slot: its difficulty within the category cap, else any difficulty within it, else anything left.
  for (const d of want) {
    const fits = [(q: Question) => q.d === d && inCategory(q.cat) < perCategory, (q: Question) => inCategory(q.cat) < perCategory, () => true];
    const next = fits.map(fit => all.find(question => !taken.has(question.key) && fit(question))).find(Boolean);
    if (!next) break;
    picked.push(next);
    taken.add(next.key);
  }
  const order: Readonly<Record<Difficulty, number>> = { e: 0, m: 1, h: 2 };
  if (difficulty === "mixed") picked.sort((a, b) => order[a.d] - order[b.d]);
  return { questions: picked, repeats: picked.some(question => seen.has(question.key)) };
}

/** Note that a server was asked these (a question seen again moves to the back of its pool). */
export async function markSeen(ctx: Ctx, guild: string, keys: readonly string[], at: number): Promise<void> {
  if (!keys.length) return;
  // json_each turns one JSON array into rows, so one statement covers them all.
  await ctx.sql.exec("insert into trivia_seen (guild_id, qkey, at) select ?, value, ? from json_each(?) where true on conflict (guild_id, qkey) do update set at = excluded.at",
    guild, at, JSON.stringify(keys));
}

/** The question as a round asks it: options shuffled once (True and False stay in that order), or none when typed. */
export function toAsk(question: Question, typedRound: boolean): Asked {
  const typed = question.kind === "typed" || (typedRound && question.kind !== "tf" && question.kind !== "choice");
  if (typed) return { ...question, options: [], right: -1, typed: true };
  const options = question.kind === "tf" ? ["True", "False"] : shuffle([question.a, ...question.wrong]);
  return { ...question, options, right: options.indexOf(question.a), typed: false };
}

export function shuffle<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

/** A server's own question to store: checked as the add form and the import check it. */
export interface NewQuestion { question: string; answer: string; also: string[]; wrong: string[]; category: string }

/** Why a new question can't be stored ("two wrong", "wrong is right"), or null. */
export function newQuestionProblem(item: NewQuestion): "no answer" | "wrong count" | "wrong is right" | null {
  if (!item.answer.trim() || !item.question.trim()) return "no answer";
  if (item.wrong.length !== 0 && item.wrong.length !== 3) return "wrong count";
  if (item.wrong.some(wrong => normalize(wrong) === normalize(item.answer))) return "wrong is right";
  return null;
}

/** The server's own question with the same text, or null. */
export async function findOwn(ctx: Ctx, guild: string, question: string): Promise<number | null> {
  const norm = normalize(question);
  const rows = await ctx.sql.query<{ id: number; question: string }>("select id, question from trivia_questions where guild_id = ? and source = 'own'", guild);
  return rows.find(row => normalize(row.question) === norm)?.id ?? null;
}

/**
 * Store questions (the server's own, or AI ones in the bot-wide cache with guild ''): their new ids, from a counter, so
 * an id is never used twice (a removed question's benched, report and seen rows can't meet a new question). Two
 * statements whatever the count.
 */
export async function addQuestions(ctx: Ctx, guild: string, items: ReadonlyArray<NewQuestion & { source: "own" | "ai"; d: Difficulty; why?: string; topic?: string; language?: string; by: string }>, at: number): Promise<number[]> {
  if (!items.length) return [];
  await ctx.sql.exec("insert into trivia_ids (guild_id, last) select ?, coalesce(max(id), 0) from trivia_questions where guild_id = ? on conflict (guild_id) do nothing", guild, guild);
  const [counter] = await ctx.sql.query<{ last: number }>("update trivia_ids set last = last + ? where guild_id = ? returning last", items.length, guild);
  const first = (counter?.last ?? items.length) - items.length + 1;
  const rows = items.map(item => ({
    source: item.source, topic: item.topic ?? "", language: item.language ?? "", category: item.category, d: item.d, kind: item.wrong.length ? "any" : "typed",
    question: item.question, answer: item.answer, also: JSON.stringify(item.also), wrong: JSON.stringify(item.wrong), why: item.why ?? "", by: item.by,
  }));
  // json_each's key is each one's place in the array (0 first).
  await ctx.sql.exec(
    `insert into trivia_questions (guild_id, id, source, topic, language, category, difficulty, kind, question, answer, also, wrong, why, added_by, at, used_at)
     select ?, ? + j.key, json_extract(j.value, '$.source'), json_extract(j.value, '$.topic'), json_extract(j.value, '$.language'), json_extract(j.value, '$.category'),
       json_extract(j.value, '$.d'), json_extract(j.value, '$.kind'), json_extract(j.value, '$.question'), json_extract(j.value, '$.answer'), json_extract(j.value, '$.also'),
       json_extract(j.value, '$.wrong'), json_extract(j.value, '$.why'), json_extract(j.value, '$.by'), ?, ? from json_each(?) j`,
    guild, first, at, at, JSON.stringify(rows),
  );
  return items.map((_, index) => first + index);
}
