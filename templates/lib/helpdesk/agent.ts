// Writing an answer: one manifest agent with no tools, whose turn runs in camelRun after the message's handler returned
// (ctx.ai there would hold every other event of the bot for seconds). Code puts the notes in the turn's text; when the
// turn ends, the after-check (one ctx.decide) judges that everything it says is in those notes, then code cleans it and
// edits the placeholder into the answer. When the bot's turn slots are full, public questions wait in line.
import type { AgentConfig, AgentEvent, Attachment, ContentMessage, Ctx } from "camel-bots";
import { isDayBudget, errorText, escapeMarkdown, fitText, isBusy, type Timer } from "../core/index.ts";
import { COPY, LIMITS, PERSONA, ROLE_PINGS, THRESHOLDS } from "./config.ts";
import type { HelpdeskCore } from "./settings.ts";
import { agentKey, askedPrivately, bumpDay, bumpNotes, cancelTurnTimers, contextIntact, discordBusy, erasedLine, forgetQuestion, getNote, getQuestion, idList, notesById, oldestWaiting,
  queuedEarlier, readState, turnState, turnTimerKey, unlessBusy, updateQuestion, utcDay, type Note, type Question, type State } from "./store.ts";
import { answerMessage, refreshAnswer, staffEnding, staffWay, withoutRoleMentions } from "./answers.ts";
import { postCard } from "./staff.ts";

export const AGENT_NAME = "helpdesk";
export { agentKey } from "./store.ts";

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

export interface Prompt { key: string; text: string; images: Attachment[]; earlierId: number; earlierEdits?: number; replyTo?: string; parent?: string }

/** The daily limit field, with camel's words as a fallback on older platforms. */
export const isBudget = (error: unknown) => isDayBudget(error, /^(?=[\s\S]*(?:budget|allowance))(?=[\s\S]*(?:today|daily|used|spent|run out|midnight))/i);
/** Whether AI is paused today in this server's state row: the bot's allowance ran out (until midnight UTC). */
export const aiPaused = (state: Pick<State, "ai_off"> | null) => state?.ai_off === utcDay();
/** The allowance is the bot's, so every server's row says so at once. */
export async function pauseAi(ctx: Ctx): Promise<void> {
  await ctx.shared.kv.set("helpdesk:ai-off", utcDay());
  await ctx.sql.exec("update helpdesk_state set ai_off = ?", utcDay());
}

/**
 * A public question waits in line when the bot's turn slots are full. A full line, a full key pool, a spent
 * budget or another send failure gets a fallback. A queued send keeps its key until its context changes.
 */
export async function sendTurn(ctx: Ctx, core: HelpdeskCore, guild: string, row: Pick<Question, "id" | "user_id" | "user_name" | "status">, prompt: Prompt, privateAsk = false): Promise<"sent" | "waiting" | "full" | "keysFull" | "budget" | "failed"> {
  const { key, images, earlierId } = prompt;
  const saved = JSON.stringify({
    key, earlierId, earlierEdits: prompt.earlierEdits, replyTo: prompt.replyTo, parent: prompt.parent, ...(images.length ? { images } : {}),
  });
  const late = { guild, kind: "late", key: turnTimerKey(row.id, key) };
  const forget = { guild, kind: "forget", key };
  await core.timers.set({ ...late, when: LIMITS.lateMs, data: key });
  try {
    // `user`: a turn the drain timer sends has no event user.
    await ctx.agent(key, AGENT_NAME).send(prompt.text, {
      data: { q: String(row.id), guild, earlier: String(earlierId) }, user: { id: row.user_id, name: row.user_name },
      ...(images.length ? { images } : {}), ...(privateAsk ? { stream: true } : {}),
    });
  } catch (error) {
    const said = errorText(error);
    await core.timers.cancel(late);
    if (/\b(?:has|have) [\d,]+ agents; reset\b/i.test(said)) return "keysFull";
    // The host can allocate the key before it refuses to start the turn, even when the waiting line is full.
    await core.timers.set({ ...forget, when: 0, sooner: true });
    if (isBudget(error)) {
      await pauseAi(ctx);
      return "budget";
    }
    // All turn slots taken, or the AI service saying wait: the drain timer tries this public question again.
    if (privateAsk || !(/agent turns running/i.test(said) || isBusy(error))) {
      console.warn(`[helpdesk] question ${row.id}: the turn wasn't sent: ${said}`);
      return "failed";
    }
    if (row.status !== "waiting") {
      const [line] = await ctx.sql.query<{ n: number }>("select count(*) as n from helpdesk_questions where status = 'waiting'");
      if (line!.n >= LIMITS.waiting) return "full";
      // Keep a reference to the earlier question. Its words may be erased before this turn gets a place.
      await updateQuestion(ctx, guild, row.id, { status: "waiting", prompt: saved });
    }
    await core.timers.set({ guild: "", kind: "drain", key: "line", when: LIMITS.drainMs, sooner: true });
    return "waiting";
  }
  // Arm cleanup even if no end event arrives. A successful retry replaces the failed send's cleanup.
  await core.timers.set({ ...forget, when: LIMITS.followUpMs });
  await updateQuestion(ctx, guild, row.id, { status: "answering", prompt: saved });
  return "sent";
}

/** The answer's last line when it is "Notes: 1, 3" or "Notes: none" (and nothing else). */
const NOTES_LINE = /^\W*notes?\W*:\W*(none|\d+(?:\W*(?:and\W+)?\d+)*)\W*$/i;

/**
 * The last line's "Notes: 1, 3" taken off: the notes it used, none for "Notes: none", or every note it was given when
 * it wrote no such line or named a note it wasn't given.
 */
export function parseUsed(text: string, given: readonly number[]): { answer: string; used: number[] } {
  const lines = text.trim().split("\n");
  const named = NOTES_LINE.exec(lines[lines.length - 1] ?? "");
  if (!named) return { answer: text.trim(), used: [...given] };
  const answer = lines.slice(0, -1).join("\n").trim();
  if (/none/i.test(named[1]!)) return { answer, used: [] };
  const picked = named[1]!.match(/\d+/g)!.map(number => given[Number(number) - 1]);
  return { answer, used: picked.every(id => id !== undefined) ? [...new Set(picked as number[])] : [...given] };
}

const URL = /https?:\/\/[^\s<>()\]]+/gi;
const bareUrl = (url: string) => url.replace(/[.,!?;:'"]+$/, "");

/**
 * No mentions of people, and no link that isn't one of the notes' own (a member can't make it share one), cut to
 * LIMITS.answerChars. A role mention a note has stays (it shows as the role's name), unless ROLE_PINGS makes it ping.
 */
export function cleanAnswer(text: string, notes: readonly Note[]): string {
  const known = new Set(notes.flatMap(note => `${note.title}\n${note.body}\n${note.also}`.match(URL) ?? []).map(bareUrl));
  const cleaned = text.replace(ROLE_PINGS ? /<@[!&]?\d+>/g : /<@!?\d+>/g, "").replace(/@(everyone|here)/gi, "@​$1").replace(URL, url => {
    const bare = bareUrl(url);
    return known.has(bare) ? url : `${COPY.linkRemoved}${url.slice(bare.length)}`;
  });
  return fitText(cleaned.replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").trim(), LIMITS.answerChars);
}

const SUPPORTED = { type: "noul", instructions: "Everything the answer says is in the notes, or it only says it doesn't know." } as const;
const REFUSES = { type: "noul", instructions: "The answer only says it doesn't know, and gives nothing from the notes." } as const;

/** The after-check: is everything the answer says in the notes it used? (About $0.00006, off the message path.) */
async function afterCheck(ctx: Ctx, question: string, notes: readonly Note[], answer: string): Promise<{ supported: number; refuses: number }> {
  const { answers } = await ctx.decide({
    state: { question, notes: notes.map(note => ({ title: note.title, text: note.body })), answer },
    questions: { supported: SUPPORTED, refuses: REFUSES },
  });
  return { supported: answers.supported.noul, refuses: answers.refuses.noul };
}

/** A note shown as the staff wrote it, as an answer's text. */
export const quoteText = (note: Note) => `**${escapeMarkdown(note.title)}**\n${withoutRoleMentions(note.body)}`;

/** A timer has no event message to reply to. If its placeholder is gone, send in the question's channel. */
export async function replacePlaceholder(ctx: Ctx, channel: string, id: string, message: ContentMessage): Promise<string> {
  if (id) {
    try {
      await ctx.discord.edit(id, message, channel);
      return id;
    } catch (error) {
      if (!/\b10008\b|unknown message/i.test(errorText(error))) throw error;
    }
  }
  return (await ctx.discord.send(channel, message)).id;
}

async function showReply(ctx: Ctx, guild: string, row: Question, message: ContentMessage): Promise<void> {
  if (!row.edits) return ctx.discord.edit(row.answer_id, message, row.channel_id);
  const id = await replacePlaceholder(ctx, row.channel_id, row.answer_id, message);
  if (id !== row.answer_id) await updateQuestion(ctx, guild, row.id, { answer_id: id });
}

/**
 * A question with no written answer to show: `failed` (an error, a turn that never ended), `stopped` (the after-check
 * found it unsupported) or `refused` (it said it doesn't know). The first two show the before-check's best note as
 * written when it was sure and read it in full; otherwise "I couldn't write…", "I'm not sure…" or "I don't know…",
 * and in a help channel set to stay quiet the placeholder goes instead of the last two.
 */
async function endWithout(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, why: "failed" | "stopped" | "refused" | "keysFull"): Promise<string> {
  const settings = await core.settings(guild);
  const way = staffWay(core, settings, await readState(ctx, guild));
  const canQuote = why === "keysFull" || (row.mode !== "private" && (why === "failed" || why === "stopped"));
  const note = canQuote && row.best && row.best_conf >= THRESHOLDS.quote ? await getNote(ctx, guild, row.best) : null;
  const unknown = why === "refused" || why === "stopped";
  const quiet = !note && unknown && row.quiet === 1 && settings.whenUnknown === "quiet";
  const status = note ? "quoted" : why === "refused" ? "unknown" : "unsure";
  const replies = {
    keysFull: COPY.answeringMany, refused: `${COPY.unknown} ${staffEnding(way)}\n${COPY.savedForStaff}`,
    stopped: `${COPY.notSure} ${staffEnding(way)}`, failed: `${COPY.couldntWrite} ${staffEnding(way)}`,
  };
  const shown = {
    ...row, status, answer: note ? quoteText(note) : quiet ? "" : replies[why], notes: note ? JSON.stringify([note.id]) : row.notes,
    mode: row.mode === "private" ? "private" : note ? "quote" : quiet ? "" : "reply",
  };
  // Quiet, its placeholder goes, and so does the row's link to it: the question stays on the unanswered list.
  const key = turnState(row.prompt).key;
  await updateQuestion(ctx, guild, row.id, { status, mode: shown.mode, answer: shown.answer, notes: shown.notes, prompt: key ? JSON.stringify({ key }) : "", ...(quiet ? { answer_id: "" } : {}) });
  await forgetQuestion(ctx, core, guild, row);
  if (note) await bumpNotes(ctx, guild, [note.id], "uses");
  await bumpDay(ctx, guild, note ? { quoted: 1, unsure: why === "stopped" ? 1 : 0 } : { [status]: 1 });
  if (row.mode !== "private" && (row.answer_id || (row.edits && !quiet))) {
    await tidy(ctx, core, guild, row, quiet ? { message: row.answer_id, channel: row.channel_id } : null,
      quiet ? ctx.discord.delete(row.answer_id, row.channel_id) : showReply(ctx, guild, row, answerMessage(guild, shown, note ? [note] : [], way)));
  }
  if (!note && unknown && settings.unknownToStaff === "each") await postCard(ctx, core, guild, row.id, "unanswered", settings);
  return note ? `${shown.answer}\n${COPY.quoted}` : shown.answer;
}

type Placeholder = { message: string; channel: string; changed?: boolean };
type FixedReply = { notice: ContentMessage; edits: number };

/**
 * The last Discord step of an answer. Discord too busy for it is no reason to undo the row: a `show` timer retries.
 * A placeholder can outlive its question, so its edit or deletion keeps the target in the timer.
 */
async function tidy(ctx: Ctx, core: HelpdeskCore, guild: string, row: Pick<Question, "id">, target: Placeholder | FixedReply | null, step: Promise<unknown>): Promise<boolean> {
  return step.then(() => true, async error => {
    if (discordBusy(error)) await core.timers.set({ guild, kind: "show", key: String(row.id), when: 30_000, ...(target ? { data: target } : {}) });
    else console.warn(`[helpdesk] answer ${row.id} not shown: ${errorText(error)}`);
    return false;
  });
}

async function clearReply(ctx: Ctx, core: HelpdeskCore, guild: string, id: number, target: Placeholder): Promise<void> {
  const step = target.changed ? ctx.discord.edit(target.message, COPY.changedWhileAnswering, target.channel) : ctx.discord.delete(target.message, target.channel);
  const delivered = await tidy(ctx, core, guild, { id }, target, step);
  // Only the delivered, fixed notice may be kept here. A refused edit can leave different words on Discord.
  if (delivered && target.changed) await updateQuestion(ctx, guild, id, { changed_reply: target.message });
}

export async function eraseReply(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, changed: boolean): Promise<void> {
  const target = { message: row.answer_id, channel: row.channel_id, changed };
  await clearReply(ctx, core, guild, row.id, target);
}

/** A question whose turn won't come (an error, the line full): the best note as written, or "I couldn't write…". */
export async function fallback(ctx: Ctx, core: HelpdeskCore, guild: string, id: number, sent: "full" | "budget" | "failed" | "keysFull" = "failed"): Promise<string | undefined> {
  const row = await getQuestion(ctx, guild, id);
  if (row && (row.status === "answering" || row.status === "waiting")) return endWithout(ctx, core, guild, row, sent === "keysFull" ? sent : "failed");
}

/** A turn of the help desk's agent ended (`data.q` names its question): show the answer, then send the next in line. */
export async function onAgentEnd(event: AgentEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  if (event.agent.name !== AGENT_NAME) return;
  const id = Number(event.data?.q);
  const guild = event.data?.guild || event.guild || "";
  const row = id && guild ? await getQuestion(ctx, guild, id) : null;
  // A rollback can give the row number to a different question. Only the attempt saved on this row owns the result.
  if (!row || row.status !== "answering" || turnState(row.prompt).key !== event.agent.key) {
    if (event.agent.key.startsWith("hd-")) await core.timers.set({ guild, kind: "forget", key: event.agent.key, when: 0, sooner: true });
  } else if (!(await dropIfContextErased(ctx, core, guild, row, event.agent.key))) {
    await core.timers.set({ guild, kind: "forget", key: event.agent.key, when: LIMITS.followUpMs });
    if ((event.error?.limit === undefined ? event.error?.code === "budget" : event.error.limit === "day")
      || (event.stoppedBy === undefined ? event.stopped === "budget" : event.stoppedBy === "day")) await pauseAi(ctx);
    if (event.phase === "error" || event.stopped || !event.text.trim()) {
      await core.timers.cancel({ guild, kind: "late", key: turnTimerKey(id, event.agent.key) });
      await endWithout(ctx, core, guild, row, "failed");
    } else await showAnswer(ctx, core, guild, row, event.text);
  }
  await drain(ctx, core);
}

function retryKey(guild: string, message: string, key: string): string {
  return key.startsWith("hd-edit-") ? key.replace("hd-edit-", "hd-redo-") : agentKey(guild, message, "retry");
}

/** Check even after the context window expires. An intact public follow-up gets one fresh turn on its own words. */
async function dropIfContextErased(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, key: string): Promise<boolean> {
  const { earlierId, earlierEdits = 0, images, parent } = turnState(row.prompt);
  if (earlierId === 0) return false;
  if (earlierId && await contextIntact(ctx, guild, row, earlierId, earlierEdits)) return false;
  // The old key still contains the erased context even if its reset is delayed. The retry never uses that key.
  await core.timers.set({ guild, kind: "forget", key, when: 0, sooner: true });
  await cancelTurnTimers(ctx, guild, row);
  if (row.message_id && row.text && (row.answer_id || row.edits) && !askedPrivately(row)) {
    const [line] = await ctx.sql.query<{ n: number }>("select count(*) as n from helpdesk_questions where status = 'waiting'");
    if (line!.n < LIMITS.waiting) {
      const prompt = JSON.stringify({ key: retryKey(guild, row.message_id, key), earlierId: 0, images, parent });
      await updateQuestion(ctx, guild, row.id, { status: "waiting", prompt, answer: "" });
      await core.timers.set({ guild: "", kind: "drain", key: "line", when: 0, sooner: true });
      return true;
    }
  }
  await endWithout(ctx, core, guild, row, "failed");
  return true;
}

/**
 * The turn's text, judged by the after-check and shown (or stopped). The AI service too busy to judge it: the text is
 * kept and judged again in 30 s, until the `late` timer (2 minutes after the turn was sent) ends the question.
 */
async function showAnswer(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, text: string): Promise<void> {
  const { answer, used } = parseUsed(text, idList(row.notes));
  const key = turnState(row.prompt).key!;
  // A private answer streamed already: its notes are those whose titles it named.
  const notes = (await notesById(ctx, guild, used)).filter(note => row.mode !== "private" || text.includes(note.title));
  let ended: "failed" | "refused" | "stopped" | null = null;
  if (row.mode === "notes") {
    try {
      const judged = await afterCheck(ctx, row.text, notes, answer);
      // "Notes: none" from the notes alone: what it says came from nowhere, unless it only says it doesn't know.
      ended = judged.refuses >= THRESHOLDS.refuses ? "refused" : !notes.length || judged.supported < THRESHOLDS.supported ? "stopped" : null;
    } catch (error) {
      if (isBusy(error)) {
        // Only the timer can read this draft. Pages, cards and handoffs read the published answer field.
        await core.timers.set({ guild, kind: "recheck", key: turnTimerKey(row.id, key), when: 30_000, data: { key, text } });
        return;
      }
      if (isBudget(error)) await pauseAi(ctx);
      ended = "failed";
    }
  }
  await core.timers.cancel({ guild, kind: "late", key: turnTimerKey(row.id, key) });
  if (ended) await endWithout(ctx, core, guild, row, ended);
  else await publishAnswer(ctx, core, guild, row, cleanAnswer(answer, notes), notes);
}

/** Keep a delayed edit in its timer until Discord accepts it. Every reader of the row still sees the placeholder. */
async function publishAnswer(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, answer: string, notes: Note[]): Promise<void> {
  const ids = notes.map(note => note.id), key = turnState(row.prompt).key!;
  const shown = { ...row, status: "answered", answer, notes: JSON.stringify(ids) };
  if (row.mode !== "private" && (row.answer_id || row.edits)) {
    const way = staffWay(core, await core.settings(guild), await readState(ctx, guild));
    try {
      await showReply(ctx, guild, row, answerMessage(guild, shown, notes, way));
    } catch (error) {
      if (discordBusy(error)) {
        await core.timers.set({ guild, kind: "show", key: turnTimerKey(row.id, key), when: 30_000, data: { key, answer, ids } });
        return;
      }
      unlessBusy("answer not shown")(error);
    }
  }
  await updateQuestion(ctx, guild, row.id, { status: shown.status, answer, notes: shown.notes, prompt: JSON.stringify({ key }), answered_at: Date.now() });
  await forgetQuestion(ctx, core, guild, row);
  await bumpNotes(ctx, guild, ids, "uses");
  await bumpDay(ctx, guild, { written: 1 });
}

/** Send the oldest question waiting in line, across every server: what happened ("none" when none waits). */
export async function drain(ctx: Ctx, core: HelpdeskCore): Promise<string> {
  const next = await oldestWaiting(ctx);
  if (!next) return "none";
  // Older queued rows contain a prebuilt prompt with a copy of the earlier question. Rebuild those too.
  const queued = turnState(next.prompt);
  const guild = next.guild_id;
  const source = await queuedEarlier(ctx, next, queued);
  const earlier = source && source.edits === (queued.earlierEdits ?? 0) ? source.text : null;
  let key = queued.key ?? agentKey(guild, next.message_id, "message");
  if (queued.key && queued.earlierId && !earlier) {
    // A rolled-back drain may already have sent the earlier wording under this key.
    await core.timers.set({ guild, kind: "forget", key, when: 0, sooner: true });
    key = retryKey(guild, next.message_id, key);
    await updateQuestion(ctx, guild, next.id, { prompt: JSON.stringify({ key, earlierId: 0, images: queued.images, parent: queued.parent }) });
  }
  const notes = await notesById(ctx, guild, idList(next.notes));
  const { text, ids } = turnText({
    server: (await readState(ctx, guild))?.server_name || COPY.thisServer, topic: (await core.settings(guild)).topic,
    mode: next.mode === "general" ? "general" : "notes", name: next.user_name, question: next.text, notes,
    earlier, private: false,
  });
  if (next.notes !== JSON.stringify(ids)) await updateQuestion(ctx, guild, next.id, { notes: JSON.stringify(ids) });
  const sent = await sendTurn(ctx, core, guild, next, {
    key, text, images: queued.images ?? [], parent: queued.parent, earlierId: earlier ? queued.earlierId! : 0,
    earlierEdits: earlier ? source!.edits : undefined, replyTo: earlier ? queued.replyTo : undefined,
  });
  if (sent === "sent" && next.edits) {
    // The send has already gone out. A busy placeholder edit must not replay it.
    await showLooking(ctx, core, guild, next, key, COPY.looking);
  }
  if (sent !== "sent" && sent !== "waiting") await fallback(ctx, core, guild, next.id, sent);
  return sent;
}

export async function showLooking(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, key: string, content: string): Promise<void> {
  try {
    await showReply(ctx, guild, row, { content, components: [] });
  } catch (error) {
    if (!discordBusy(error)) return void console.warn(`[helpdesk] placeholder not edited: ${errorText(error)}`);
    await core.timers.set({ guild, kind: "show", key: turnTimerKey(row.id, key), when: 30_000, data: { looking: key } });
  }
}

/**
 * Agent timers include `late` (a turn that never ended), `recheck` (an answer waiting to be judged),
 * `show` (a reply waiting on Discord), `rating` (redraw an earlier answer rated by a correction),
 * `forget` (a conversation idle for 30 minutes) and `drain` (the waiting line).
 */
export async function agentTimer(timer: Timer, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  if (timer.kind === "forget") {
    let { key } = timer;
    if (!key.startsWith("hd-")) {
      // Older forget timers kept just the member id.
      if (!/^\d+$/.test(key)) return;
      key = `hd-${timer.guild}-${key}`;
    }
    // Core reads a batch of due timers up front. Its drain can successfully retry a send before this same
    // batch reaches the refused attempt's cleanup. Preserve the new turn's deadline in that case.
    const [writing] = await ctx.sql.query<{ due: number }>(`select t.due from core_timers t join helpdesk_questions q
      on q.guild_id = t.guild and q.id = cast(t.key as integer) where t.module = 'helpdesk' and t.guild = ?
      and t.kind = 'late' and t.data = ? and q.status = 'answering'`,
      timer.guild, JSON.stringify(key));
    if (writing && timer.due < writing.due) {
      await core.timers.set({ guild: timer.guild, kind: "forget", key: timer.key, when: new Date(writing.due - LIMITS.lateMs + LIMITS.followUpMs) });
      return;
    }
    try {
      await ctx.agent(key, AGENT_NAME).reset();
    } catch (error) {
      if (isBusy(error)) throw error; // Core retries these every 30 seconds.
      // Keep the retention timer through a long refusal, even after core's usual four retries would end.
      const delay = Math.min(LIMITS.followUpMs, typeof timer.data === "number" ? timer.data * 2 : 30_000);
      await core.timers.set({ guild: timer.guild, kind: "forget", key: timer.key, when: delay, data: delay });
    }
    return;
  }
  if (timer.kind === "rating") {
    const row = await getQuestion(ctx, timer.guild, Number(timer.key));
    if (row?.rating && row.status !== "removed" && !erasedLine(row)) {
      const way = staffWay(core, await core.settings(timer.guild), await readState(ctx, timer.guild));
      await refreshAnswer(ctx, timer.guild, row, way, core);
    }
    return;
  }
  if (timer.kind === "show") {
    // Retry delivery against the current question. A later edit or a finished turn supersedes its Looking line.
    const target = timer.data as Placeholder | FixedReply | { looking: string } | { key: string; answer: string; ids: number[] } | null;
    const id = Number.parseInt(timer.key, 10);
    const shown = await getQuestion(ctx, timer.guild, id);
    if (target && "looking" in target) {
      if (shown && (shown.status === "answering" || shown.status === "waiting") && turnState(shown.prompt).key === target.looking) {
        await showLooking(ctx, core, timer.guild, shown, target.looking, shown.status === "waiting" ? COPY.lookingQueued : COPY.looking);
      }
      return;
    }
    if (target && "notice" in target) {
      if (shown?.status === "removed" && shown.prompt === "edited" && shown.edits === target.edits) {
        await tidy(ctx, core, timer.guild, shown, target, showReply(ctx, timer.guild, shown, target.notice));
      }
      return;
    }
    if (target && "message" in target) {
      if (target.changed) {
        if (!shown || shown.prompt === "deleted") target.changed = false;
        else if (shown.prompt !== "edited") return;
      }
      return clearReply(ctx, core, timer.guild, id, target);
    }
    if (target) {
      if (shown?.status === "answering" && turnState(shown.prompt).key === target.key && !(await dropIfContextErased(ctx, core, timer.guild, shown, target.key))) {
        await publishAnswer(ctx, core, timer.guild, shown, target.answer, await notesById(ctx, timer.guild, target.ids));
      }
      return;
    }
    // Older show timers carried no source. Never publish an untracked AI draft after the update.
    if (shown && (shown.mode === "notes" || shown.mode === "general")) {
      if (shown.status === "answered" && !shown.staff_answer && !erasedLine(shown) && !turnState(shown.prompt).key) {
        await dropIfContextErased(ctx, core, timer.guild, shown, `hd-${timer.guild}-${shown.user_id}`);
      }
      return;
    }
    if (!shown || (shown.edits && shown.status === "removed")) return;
    const way = staffWay(core, await core.settings(timer.guild), await readState(ctx, timer.guild));
    if (shown.edits && shown.answer && !erasedLine(shown) && shown.mode !== "private") {
      const message = answerMessage(timer.guild, shown, await notesById(ctx, timer.guild, idList(shown.notes)), way);
      await tidy(ctx, core, timer.guild, shown, null, showReply(ctx, timer.guild, shown, message));
    } else await refreshAnswer(ctx, timer.guild, shown, way);
    return;
  }
  if (timer.kind === "recheck") {
    const waiting = await getQuestion(ctx, timer.guild, Number.parseInt(timer.key, 10));
    const draft = timer.data as { key: string; text: string } | null;
    if (waiting?.status === "answering" && draft?.key && turnState(waiting.prompt).key === draft.key
      && !(await dropIfContextErased(ctx, core, timer.guild, waiting, draft.key))) {
      await showAnswer(ctx, core, timer.guild, waiting, draft.text);
    }
    return;
  }
  if (timer.kind === "drain") {
    for (let sent = 0; sent < 4 && (await drain(ctx, core)) === "sent"; sent++);
    if (await oldestWaiting(ctx)) await core.timers.set({ guild: "", kind: "drain", key: "line", when: LIMITS.drainMs, sooner: true });
    return;
  }
  if (timer.kind !== "late") return;
  const row = await getQuestion(ctx, timer.guild, Number.parseInt(timer.key, 10));
  const activeKey = row && turnState(row.prompt).key;
  if (row?.status !== "answering" || (activeKey && activeKey !== timer.data)) {
    // Before sends armed their own cleanup, this could be the only record left of an erased turn whose end was lost.
    if (typeof timer.data === "string") await core.timers.set({ guild: timer.guild, kind: "forget", key: timer.data, when: 0, sooner: true });
    return;
  }
  const key = typeof timer.data === "string" ? timer.data : `hd-${timer.guild}-${row.user_id}`;
  if (await dropIfContextErased(ctx, core, timer.guild, row, key)) return;
  await ctx.agent(key, AGENT_NAME).stop().catch(() => undefined);
  await core.timers.set({ guild: timer.guild, kind: "forget", key, when: 0, sooner: true });
  await endWithout(ctx, core, timer.guild, row, "failed");
}
