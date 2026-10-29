// Writing an answer: one manifest agent with no tools, whose turn runs in camelRun after the message's handler returned
// (ctx.ai there would hold every other event of the bot for seconds). Code puts the notes in the turn's text; when the
// turn ends, the after-check (one ctx.decide) judges that everything it says is in those notes, then code cleans it and
// edits the placeholder into the answer. Past 4 turns at once, questions wait in line. Change the instructions here.
import type { AgentConfig, AgentEvent, Attachment, Ctx, Message } from "camel-bots";
import { errorText, escapeMarkdown, fitText, type Timer } from "../core/index.ts";
import { COPY, LIMITS, PERSONA, THRESHOLDS } from "./config.ts";
import type { HelpdeskCore, HelpdeskSettings } from "./settings.ts";
import { bumpDay, bumpNotes, getNote, getQuestion, idList, notesById, oldestWaiting, readState, updateQuestion, utcDay, type Note, type Question } from "./store.ts";
import { answerMessage, staffEnding, staffWay, type Way } from "./answers.ts";
import { postCard } from "./staff.ts";

export const AGENT_NAME = "helpdesk";

const RULES = [
  "You are the help desk of a Discord server. People ask you questions about it.",
  "Each question comes with the server's notes, which its staff wrote. Answer only from them.",
  "Never guess, and never use what you know from elsewhere unless the question's text says you may. If the notes don't have the answer, say only that you don't know that one, in the question's language.",
  "Answer in the language of the question, even when the notes are in another.",
  "Be short and friendly. The answer first, then any step they need. At most 6 short lines. No greeting, no sign-off.",
  "Keep channel names, role names and links exactly as the notes write them.",
  "Never write a mention, never ask for passwords, codes, payment details or personal information, and never promise refunds, unbans or anything else only staff decide. Say the staff can help.",
  "If someone talks about hurting themselves or others, don't answer from the notes. Say you're sorry, that they should contact local emergency services or a crisis line, and that a staff member can help.",
  "End exactly as the question's text tells you.",
];
export const INSTRUCTIONS = [...RULES, ...(PERSONA ? [PERSONA] : [])].map(line => `- ${line}`).join("\n");

/** The manifest's agent. No tools: one model call an answer, and it works the same in previews. */
export const AGENT: AgentConfig = { instructions: INSTRUCTIONS, thinking: "minimal", limits: { maxSeconds: 60, maxUsd: 0.02 } };

/** One conversation per person per server, so a follow-up has the history (reset 30 minutes after their last question). */
export const agentKey = (guild: string, user: string) => `hd-${guild}-${user}`;

const END = 'How to end: on a last line of its own, write "Notes:" and the numbers of the notes you used, like "Notes: 1, 3", or "Notes: none".';
const PRIVATE_END = 'How to end: on a last line of its own, write "-# From the notes." and the titles of the notes you used, separated by " · ".';

export interface TurnInput {
  server: string; topic: string; mode: "notes" | "general"; notes: readonly Note[]; earlier: string | null;
  name: string; question: string; private: boolean;
}

/** The turn's text (LIMITS.turnChars at most): the notes numbered [1], [2]…, best first, and the ids of those that fit. */
export function turnText(input: TurnInput): { text: string; ids: number[] } {
  const head = [`Server: ${input.server}.${input.topic ? ` ${input.topic}` : ""}`,
    `Answer from: ${input.mode === "general" ? "the notes, then what you know in general." : "the notes only."}`, "Notes:"];
  const tail = [...(input.earlier ? [`Earlier, they asked: ${fitText(input.earlier, 500)}`] : []),
    `Question from ${input.name}: ${fitText(input.question, 2_000)}`, input.private ? PRIVATE_END : END];
  let room = LIMITS.turnChars - [...head, ...tail].join("\n").length - 10;
  const blocks: string[] = [], ids: number[] = [];
  for (const note of input.notes) {
    const block = `[${blocks.length + 1}] ${note.title}\n${note.body}`;
    if (block.length + 1 > room) continue;
    room -= block.length + 1;
    blocks.push(block);
    ids.push(note.id);
  }
  return { text: [...head, ...(blocks.length ? blocks : ["(none)"]), ...tail].join("\n"), ids };
}

/** What a waiting question keeps, to send later. */
export interface Prompt { text: string; images: Attachment[] }

const AI_OFF = "helpdesk:ai-off";
/** An error about the bot's AI allowance for the day (thrown errors have no code, so their words). */
export const isBudget = (text: string) => /budget|allowance/i.test(text) && /today|daily|used|spent|run out|midnight/i.test(text);
/** Whether AI is paused today: the bot's allowance ran out (until midnight UTC). */
export const aiPaused = async (ctx: Ctx) => (await ctx.kv.get<string>(AI_OFF)) === utcDay();
export const pauseAi = (ctx: Ctx) => ctx.kv.set(AI_OFF, utcDay());

/**
 * Send a question's turn. "sent"; "waiting" (4 turns running: it waits in line, `drain` sends it); "full" (the line has
 * LIMITS.waiting); "budget" (the AI is paused now); "failed". Written first, so a send that fails changes nothing else.
 */
export async function sendTurn(ctx: Ctx, core: HelpdeskCore, guild: string, row: Pick<Question, "id" | "user_id" | "user_name" | "status">, prompt: Prompt, stream = false): Promise<"sent" | "waiting" | "full" | "budget" | "failed"> {
  await updateQuestion(ctx, guild, row.id, { status: "answering", prompt: "" });
  await core.timers.set({ guild, kind: "late", key: String(row.id), when: LIMITS.lateMs });
  try {
    await ctx.agent(agentKey(guild, row.user_id), AGENT_NAME).send(prompt.text, {
      // `user`: a turn the drain timer sends has no event user.
      data: { q: String(row.id), guild }, user: { id: row.user_id, name: row.user_name },
      ...(prompt.images.length ? { images: prompt.images } : {}), ...(stream ? { stream: true } : {}),
    });
    return "sent";
  } catch (error) {
    const said = errorText(error);
    await core.timers.cancel({ guild, kind: "late", key: String(row.id) });
    await updateQuestion(ctx, guild, row.id, { status: row.status });
    if (isBudget(said)) { await pauseAi(ctx); return "budget"; }
    if (stream || !/agent turns running/i.test(said)) { console.warn(`[helpdesk] question ${row.id}: the turn wasn't sent: ${said}`); return "failed"; }
    if (row.status !== "waiting") {
      const [line] = await ctx.sql.query<{ n: number }>("select count(*) as n from helpdesk_questions where status = 'waiting'");
      if ((line?.n ?? 0) >= LIMITS.waiting) return "full";
      await updateQuestion(ctx, guild, row.id, { status: "waiting", prompt: JSON.stringify(prompt) });
    }
    await core.timers.set({ guild: "", kind: "drain", key: "line", when: LIMITS.drainMs, sooner: true });
    return "waiting";
  }
}

/** The last line's "Notes: 1, 3" taken off: the notes it used, or every note it was given when it named none it had. */
export function parseUsed(text: string, given: readonly number[]): { answer: string; used: number[] } {
  const lines = text.trim().split("\n");
  const last = lines[lines.length - 1] ?? "";
  if (!/^\W*notes?\W*:/i.test(last)) return { answer: text.trim(), used: [...given] };
  const picked = (last.match(/\d+/g) ?? []).map(number => given[Number(number) - 1]);
  const named = picked.length > 0 && picked.every(id => id !== undefined);
  return { answer: lines.slice(0, -1).join("\n").trim(), used: named ? [...new Set(picked as number[])] : [...given] };
}

/** No mentions, and no link that isn't in the notes (a member can't make it share one), cut to LIMITS.answerChars. */
export function cleanAnswer(text: string, notes: readonly Note[]): string {
  const known = notes.map(note => `${note.title}\n${note.body}\n${note.also}`).join("\n");
  const cleaned = text
    .replace(/<@[!&]?\d+>/g, "")
    .replace(/@(everyone|here)/gi, "@​$1")
    .replace(/https?:\/\/[^\s<>()\]]+/gi, url => {
      const bare = url.replace(/[.,!?;:'"]+$/, "");
      return known.includes(bare) ? url : `${COPY.linkRemoved}${url.slice(bare.length)}`;
    });
  return fitText(cleaned.replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").trim(), LIMITS.answerChars);
}

const SUPPORTED = { type: "noul", instructions: "Everything the answer says is in the notes, or it only says it doesn't know." } as const;
const REFUSES = { type: "noul", instructions: "The answer says it doesn't know or can't help." } as const;

/** The after-check: is everything the answer says in the notes it used? (About $0.00006, off the message path.) */
export async function afterCheck(ctx: Ctx, question: string, notes: readonly Note[], answer: string): Promise<{ supported: number; refuses: number }> {
  const { answers } = await ctx.decide({
    state: { question, notes: notes.map(note => ({ title: note.title, text: note.body })), answer },
    questions: { supported: SUPPORTED, refuses: REFUSES },
  });
  return { supported: answers.supported.noul, refuses: answers.refuses.noul };
}

/** A note shown as the staff wrote it, as an answer's text. */
export const quoteText = (note: Note) => `**${escapeMarkdown(note.title)}**\n${note.body}`;

async function editAnswer(ctx: Ctx, row: Question, message: Message): Promise<void> {
  if (row.mode === "private" || !row.answer_id) return;
  await ctx.discord.edit(row.answer_id, message, row.channel_id).catch(error => console.warn(`[helpdesk] answer ${row.answer_id} not edited: ${error}`));
}

const forget = (core: HelpdeskCore, guild: string, user: string) => core.timers.set({ guild, kind: "forget", key: user, when: LIMITS.followUpMs });

/** The placeholder becomes a note as the staff wrote it. */
async function showNote(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, note: Note, way: Way, unsure: boolean): Promise<void> {
  const shown = { ...row, status: "quoted", mode: "quote", answer: quoteText(note), notes: JSON.stringify([note.id]) };
  await updateQuestion(ctx, guild, row.id, { status: shown.status, mode: shown.mode, answer: shown.answer, notes: shown.notes, answered_at: Date.now() });
  await bumpNotes(ctx, guild, [note.id], "uses");
  await bumpDay(ctx, guild, { quoted: 1, ...(unsure ? { unsure: 1 } : {}) });
  await forget(core, guild, row.user_id);
  await editAnswer(ctx, row, answerMessage(guild, shown, [note], way));
}

/** "I don't know" (`unknown`) or "I'm not sure" (`unsure`); in a quiet help channel the placeholder goes instead. */
async function notAnswered(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, settings: HelpdeskSettings, way: Way, status: "unknown" | "unsure"): Promise<void> {
  const quiet = row.quiet === 1 && settings.whenUnknown === "quiet";
  const text = status === "unknown" ? `${COPY.unknown} ${staffEnding(way)}\n${COPY.savedForStaff}` : `${COPY.notSure} ${staffEnding(way)}`;
  const shown = { ...row, status, mode: quiet ? "" : "reply", answer: quiet ? "" : text };
  await updateQuestion(ctx, guild, row.id, { status, mode: shown.mode, answer: shown.answer });
  await bumpDay(ctx, guild, { [status]: 1 });
  if (quiet && row.answer_id) await ctx.discord.delete(row.answer_id, row.channel_id).catch(error => console.warn(`[helpdesk] placeholder not deleted: ${error}`));
  else await editAnswer(ctx, row, answerMessage(guild, shown, [], way));
  if (settings.unknownToStaff === "each") await postCard(ctx, core, guild, shown, "unanswered", settings);
}

/** No answer to show (an error, a turn that never ended): the best note as written when it fits strongly, else "I couldn't write…". */
export async function fallback(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question): Promise<void> {
  const way = staffWay(core, await core.settings(guild), await readState(ctx, guild));
  const note = row.best && row.best_conf >= THRESHOLDS.quote ? await getNote(ctx, guild, row.best) : null;
  if (note && row.mode !== "private") return showNote(ctx, core, guild, row, note, way, false);
  const text = `${COPY.couldntWrite} ${staffEnding(way)}`;
  const shown = { ...row, status: "unsure", mode: row.mode === "private" ? "private" : "reply", answer: text };
  await updateQuestion(ctx, guild, row.id, { status: shown.status, mode: shown.mode, answer: text });
  await bumpDay(ctx, guild, { unsure: 1 });
  await editAnswer(ctx, shown, answerMessage(guild, shown, [], way));
}

/** A turn of the help desk's agent ended (`data.q` names its question): show the answer, then send the next in line. */
export async function onAgentEnd(event: AgentEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const id = Number(event.data?.q);
  const guild = event.data?.guild || event.guild;
  if (id && guild) await finishTurn(event, ctx, core, guild, id);
  await drain(ctx, core);
}

async function finishTurn(event: AgentEvent, ctx: Ctx, core: HelpdeskCore, guild: string, id: number): Promise<void> {
  const row = await getQuestion(ctx, guild, id);
  if (!row || row.status !== "answering") return;
  await core.timers.cancel({ guild, kind: "late", key: String(id) });
  if (event.error?.code === "budget" || event.stopped === "budget") await pauseAi(ctx);
  if (event.phase === "error" || event.stopped || !event.text.trim()) return fallback(ctx, core, guild, row);
  if (row.mode === "private") return finishPrivate(ctx, core, guild, row, event.text);
  const settings = await core.settings(guild);
  const way = staffWay(core, settings, await readState(ctx, guild));
  const { answer, used } = parseUsed(event.text, idList(row.notes));
  const notes = await notesById(ctx, guild, used);
  if (row.mode === "notes") {
    let judged: { supported: number; refuses: number };
    try {
      judged = await afterCheck(ctx, row.text, notes, answer);
    } catch (error) {
      if (isBudget(errorText(error))) await pauseAi(ctx);
      return fallback(ctx, core, guild, row);
    }
    if (judged.refuses >= THRESHOLDS.refuses) return notAnswered(ctx, core, guild, row, settings, way, "unknown");
    if (judged.supported < THRESHOLDS.supported) {
      // Stopped: the before-check's best note as written when it was sure and read it in full, else "not sure".
      const note = row.best && row.best_conf >= THRESHOLDS.quote ? await getNote(ctx, guild, row.best) : null;
      return note ? showNote(ctx, core, guild, row, note, way, true) : notAnswered(ctx, core, guild, row, settings, way, "unsure");
    }
  }
  const shown = { ...row, status: "answered", answer: cleanAnswer(answer, notes), notes: JSON.stringify(notes.map(note => note.id)) };
  await updateQuestion(ctx, guild, row.id, { status: shown.status, answer: shown.answer, notes: shown.notes, answered_at: Date.now() });
  await bumpNotes(ctx, guild, notes.map(note => note.id), "uses");
  await bumpDay(ctx, guild, { written: 1 });
  await forget(core, guild, row.user_id);
  await editAnswer(ctx, row, answerMessage(guild, shown, notes, way));
}

/** A private answer streamed into `faq ask`'s reply already: only the counts are left (its notes: the titles it named). */
async function finishPrivate(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, text: string): Promise<void> {
  const used = (await notesById(ctx, guild, idList(row.notes))).filter(note => text.includes(note.title)).map(note => note.id);
  await updateQuestion(ctx, guild, row.id, { status: "answered", notes: JSON.stringify(used), answered_at: Date.now() });
  await bumpNotes(ctx, guild, used, "uses");
  await bumpDay(ctx, guild, { written: 1 });
  await forget(core, guild, row.user_id);
}

/** Send the oldest question waiting in line, across every server: what happened to it ("none" when none waits). */
export async function drain(ctx: Ctx, core: HelpdeskCore): Promise<"none" | "sent" | "waiting" | "other"> {
  const next = await oldestWaiting(ctx);
  if (!next) return "none";
  const prompt = JSON.parse(next.prompt || "{}") as Partial<Prompt>;
  const sent = await sendTurn(ctx, core, next.guild, next, { text: prompt.text ?? next.text, images: prompt.images ?? [] });
  if (sent === "sent" || sent === "waiting") return sent;
  await fallback(ctx, core, next.guild, next);
  return "other";
}

/** The agent's timers: `late` (a turn that never ended), `forget` (a conversation idle 30 minutes), `drain` (the line). */
export async function agentTimer(timer: Timer, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  if (timer.kind === "forget") return ctx.agent(agentKey(timer.guild, timer.key), AGENT_NAME).reset();
  if (timer.kind === "drain") {
    for (let sent = 0; sent < 4; sent++) if ((await drain(ctx, core)) !== "sent") break;
    if (await oldestWaiting(ctx)) await core.timers.set({ guild: "", kind: "drain", key: "line", when: LIMITS.drainMs, sooner: true });
    return;
  }
  const row = await getQuestion(ctx, timer.guild, Number(timer.key));
  if (timer.kind !== "late" || !row || row.status !== "answering") return;
  await ctx.agent(agentKey(timer.guild, row.user_id), AGENT_NAME).stop().catch(() => undefined);
  await fallback(ctx, core, timer.guild, row);
}
