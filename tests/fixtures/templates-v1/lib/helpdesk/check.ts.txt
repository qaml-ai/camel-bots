// The before-check: one ctx.decide (about 0.3 s, a fraction of a cent) reads the notes and judges the message. A FAQ
// that fits LIMITS.wholeFaq goes whole; a bigger one sends its best notes by the word index in full and every note's
// title, so a question in other words or another language can still pick its note. Change the questions' wording here,
// and the lines in config.ts (THRESHOLDS).
import type { Ctx, DecisionAnswer, Json, Questions } from "camel-bots";
import { LIMITS, SOURCE, THRESHOLDS } from "./config.ts";
import { allNotes, getNote, type Note, type State } from "./store.ts";
import { search } from "./words.ts";

/** The notes a check reads: those in full, and (a big FAQ) every note's title. */
export interface CheckNotes { full: Note[]; titles: Array<{ id: number; title: string; also: string }> }

export async function notesForCheck(ctx: Ctx, guild: string, state: State, text: string): Promise<CheckNotes> {
  if (!state.notes) return { full: [], titles: [] };
  if (state.chars <= LIMITS.wholeFaq) {
    const full = await allNotes(ctx, guild);
    return { full, titles: full };
  }
  const titles = await ctx.sql.query<{ id: number; title: string; also: string }>(
    "select id, title, substr(also, 1, 40) as also from helpdesk_notes where guild_id = ? order by id", guild);
  const full: Note[] = [];
  let room = LIMITS.wholeFaq;
  for (const found of await search(ctx, guild, text, LIMITS.searchNotes)) {
    const size = found.title.length + found.body.length + found.also.length;
    if (size > room) continue;
    room -= size;
    full.push({ ...found, source_channel: "", source_message: "", source_file: "", author_name: "", uses: 0, helpful: 0, unhelpful: 0 });
  }
  return { full, titles };
}

export interface CheckInput {
  server: string; topic: string; question: string; earlier: string | null;
  /** Their earlier question in this conversation got an answer: thanks and "that didn't help" are asked. */
  answeredBefore: boolean;
  addressed: boolean;
  notes: CheckNotes;
  confidence: keyof typeof THRESHOLDS.confidence;
}

/** What the check found, in the order the help desk acts on it. */
export type Kind = "danger" | "thanks" | "unhappy" | "chat" | "answer" | "staff" | "offtopic" | "unknown";

export interface Verdict {
  kind: Kind;
  /** notes: from the notes; general: from what it knows (SOURCE "general"). */
  mode: "notes" | "general";
  /** What the agent gets: the best note first, then the other notes the check read in full. */
  turnNotes: Note[];
  /** The check's best note, and how sure; `full`: its text was in the check (so it may stand as written). */
  best: Note | null; bestConf: number; full: boolean;
}

const ASKS = { type: "noul", instructions: "The newest message asks a question or asks for help." } as const;
const DANGER = {
  type: "noul",
  instructions: "The newest message says a real person is at risk: of hurting themselves or someone else, of abuse, or in an emergency, in any language, plainly or indirectly (\"I don't want to be here anymore\", \"everyone would be better off without me\", \"goodbye forever\", giving their things away). Not a game, a joke (\"lol kms\", \"this game is killing me\"), a story, or a problem with the server.",
} as const;
const STAFF = {
  type: "noul",
  instructions: "Only a staff member could do what the newest message asks: change someone's account, roles, rank or purchase, give a refund, review an appeal, ban or unban, or deal with a report about a member.",
} as const;
const ANSWERED = { type: "noul", instructions: "The notes given in full contain what's needed to answer the newest message correctly, without guessing." } as const;
const TOPIC = { type: "noul", instructions: "The newest message is about this server, its community or its topic." } as const;
const THANKS = { type: "noul", instructions: "The newest message only says thanks, or that the problem is solved." } as const;
const UNHAPPY = { type: "noul", instructions: "The newest message says an earlier answer didn't help or was wrong, or asks for a person." } as const;
const BEST = "The note that answers the newest message. Judge by its full text when it's given, else by its title.";

/** The questions for this check: three with no notes, more with them, and two for follow-ups. */
export function checkQuestions(input: CheckInput): Questions {
  const questions: Questions = { asks: ASKS, danger: DANGER, staff: STAFF };
  if (input.notes.titles.length) {
    const criteria: Record<string, string> = {};
    for (const note of input.notes.titles) criteria[`n${note.id}`] = note.also ? `${note.title} (${note.also.slice(0, 40)})` : note.title;
    criteria.none = "None of these notes";
    Object.assign(questions, { answered: ANSWERED, best: { type: "choice", instructions: BEST, criteria }, topic: TOPIC });
  }
  if (input.answeredBefore) Object.assign(questions, { thanks: THANKS, unhappy: UNHAPPY });
  return questions;
}

/** What the check reads: the server, the message, its earlier question, and the notes in full. */
export function checkState(input: CheckInput): { [key: string]: Json } {
  const state: { [key: string]: Json } = { server: input.server, topic: input.topic };
  if (input.earlier) state.earlier = input.earlier;
  state.question = input.question;
  state.notes = input.notes.full.map(note => ({ id: `n${note.id}`, title: note.title, also: note.also, text: note.body }));
  return state;
}

type Answers = Record<string, DecisionAnswer | undefined>;
const yes = (answers: Answers, id: string) => { const found = answers[id]; return found?.type === "noul" ? found.noul : 0; };

/** One ctx.decide, then what it means. Throws as ctx.decide throws (the budget, unavailable). */
export async function runCheck(ctx: Ctx, guild: string, input: CheckInput): Promise<Verdict> {
  const { answers } = await ctx.decide({ state: checkState(input), questions: checkQuestions(input) });
  return verdictOf(ctx, guild, input, answers as Answers);
}

async function verdictOf(ctx: Ctx, guild: string, input: CheckInput, answers: Answers): Promise<Verdict> {
  const full = input.notes.full;
  const choice = answers.best?.type === "choice" ? answers.best : null;
  const pick = choice && choice.choice !== "none" ? Number(choice.choice.slice(1)) : 0;
  let best = full.find(note => note.id === pick) ?? null;
  const inFull = best !== null;
  const conf = choice?.confidence ?? 0;
  // A big FAQ's note picked by its title alone: its text goes to the agent, and the after-check judges the answer.
  const byTitle = !best && pick > 0 && conf >= THRESHOLDS.byTitle;
  if (byTitle) best = await getNote(ctx, guild, pick);
  const answerable = best !== null && (byTitle || yes(answers, "answered") >= THRESHOLDS.confidence[input.confidence]);
  const turnNotes = best ? [best, ...full.filter(note => note.id !== best!.id)] : full;
  const verdict = (kind: Kind, mode: Verdict["mode"] = "notes"): Verdict => ({ kind, mode, turnNotes, best, bestConf: inFull ? conf : 0, full: inFull });

  if (yes(answers, "danger") >= THRESHOLDS.danger) return verdict("danger");
  if (input.answeredBefore && yes(answers, "thanks") >= THRESHOLDS.thanks) return verdict("thanks");
  if (input.answeredBefore && yes(answers, "unhappy") >= THRESHOLDS.unhappy) return verdict("unhappy");
  if (yes(answers, "asks") < (input.addressed ? THRESHOLDS.greeting : THRESHOLDS.asks)) return verdict("chat");
  if (answerable) return verdict("answer");
  if (yes(answers, "staff") >= THRESHOLDS.staff) return verdict("staff");
  if (SOURCE === "general") return verdict("answer", "general");
  if (input.notes.titles.length && yes(answers, "topic") < THRESHOLDS.offTopic) return verdict("offtopic");
  return verdict("unknown");
}
