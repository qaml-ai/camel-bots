// A question, from the message to the placeholder. The cheap path first: outside help channels and not addressed,
// nothing beyond core's two queries; in a help channel, the skip rules (chat, members helping each other, raids) stop
// most messages before any query or AI. Then the slow path: limits, the conversation, one ctx.decide (check.ts), and
// what it found: a written answer (agent.ts), a note as written, or one of the fixed replies (COPY in config.ts).
import type { Attachment, CommandEvent, ContentMessage, Ctx, MessageEvent } from "camel-bots";
import { STOP, channelMention, errorText, escapeMarkdown, fillTemplate, fitText, type Stop } from "../core/index.ts";
import { ADDRESSED_ONLY, CHAT_MODULE, COPY, LIMITS } from "./config.ts";
import type { HelpdeskCore, HelpdeskSettings } from "./settings.ts";
import { addQuestion, bumpDay, bumpNotes, getNote, lastQuestion, questionBy, repliedToday, updateQuestion, utcDay, type DayCounts, type Note, type Question, type State } from "./store.ts";
import { normalize, search, strongMatch } from "./words.ts";
import { notesForCheck, runCheck, type Verdict } from "./check.ts";
import { aiPaused, fallback, isBudget, pauseAi, quoteText, sendTurn, turnText } from "./agent.ts";
import { answerMessage, hasWay, isAnswer, rate, refreshAnswer, staffEnding, staffRow, staffWay, type Way } from "./answers.ts";
import { ensureState } from "./notes.ts";
import { postCard } from "./staff.ts";
import { syncPosted } from "./importer.ts";

/** A question as the slow path sees it: from a message (`message` its id), or `faq ask` (private, `message` ""). */
export interface Asking {
  guild: string; channel: string; user: { id: string; name: string }; text: string; message: string;
  addressed: boolean; inHelp: boolean; private: boolean; images: Attachment[]; replyTo: string | null;
}

/** What the slow path knows once the check ran. */
interface Found { settings: HelpdeskSettings; state: State; way: Way; verdict: Verdict; earlier: Question | null; hasNotes: boolean }

const LETTERS = /[\p{L}\p{N}]/u;

/** In a help channel, messages it never judges (before any query): chat, other bots' commands, mentions of members. */
export function skipped(content: string): boolean {
  const text = content.trim();
  return !text || /<@!?\d+>/.test(text) || (text.length < 8 && !text.includes("?")) || !LETTERS.test(text) || /^[!?.$-]\p{L}/u.test(text);
}

/** Every message the bot hears. STOP for a help-channel message it judged a question, so a chat module stays out. */
export async function onMessage(event: MessageEvent, ctx: Ctx, core: HelpdeskCore): Promise<Stop | void> {
  const guild = event.guild;
  const message = event.message;
  if (!guild || message.fromBot) return;
  const settings = await core.settings(guild);
  if (settings.syncChannels.includes(event.channel)) await syncPosted(event, ctx);
  if (message.forOtherBot) return;
  const inHelp = !ADDRESSED_ONLY && settings.helpChannels.includes(event.channel);
  if (!message.mentionsBot) {
    if (!inHelp) return;
    // Members helping each other: a reply to someone else's question makes the bot step back from it.
    if (message.replyTo) return othersHelping(ctx, guild, message.replyTo, event.user.id);
    if (skipped(message.content) || (await core.raid.get(guild))) return;
  } else if (!inHelp && (CHAT_MODULE || !settings.answerAddressed)) return;
  const judged = await ask(ctx, core, settings, {
    guild, channel: event.channel, user: { id: event.user.id, name: event.user.name }, text: message.content, message: message.id,
    addressed: message.mentionsBot, inHelp, private: false, replyTo: message.replyTo ?? null,
    images: (message.attachments ?? []).filter(file => file.contentType?.startsWith("image/")).slice(0, 4),
  });
  return inHelp && judged ? STOP : undefined;
}

/** `faq ask question:`: the same check, answered privately. */
export async function askCommand(event: CommandEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const text = String(event.options.question ?? "").trim();
  if (!text) return;
  await ask(ctx, core, await core.settings(event.guild!), {
    guild: event.guild!, channel: event.channel, user: { id: event.user.id, name: event.user.name }, text, message: "",
    addressed: true, inHelp: false, private: true, images: [], replyTo: null,
  });
}

async function othersHelping(ctx: Ctx, guild: string, replyTo: string, user: string): Promise<void> {
  const question = await questionBy(ctx, guild, "message_id", replyTo);
  if (question && question.user_id !== user) await updateQuestion(ctx, guild, question.id, { people_at: Date.now() });
}

/** The slow path. True when it judged the message a question (answered or not). */
export async function ask(ctx: Ctx, core: HelpdeskCore, settings: HelpdeskSettings, q: Asking): Promise<boolean> {
  const state = await ensureState(ctx, core, q.guild);
  const way = staffWay(core, settings, state);
  if (q.addressed && q.images.length && !LETTERS.test(q.text.replace(/<@!?\d+>/g, ""))) {
    if (await goAhead(core, q)) await say(ctx, core, q, COPY.pictureAlone);
    return true;
  }
  if ((await repliedToday(ctx, q.guild, q.user.id)) >= settings.perPerson) {
    await limitReached(ctx, core, q, way);
    return true;
  }
  const checksKey = `helpdesk:checks:${q.guild}:${q.user.id}`;
  const seen = await ctx.kv.get<{ day: string; n: number }>(checksKey);
  const checks = seen?.day === utcDay() ? seen.n : 0;
  if (checks >= LIMITS.checksPerPerson || (!q.addressed && state.checked >= LIMITS.checksPerServer)) {
    if (q.private) await say(ctx, core, q, COPY.limit);
    return false;
  }
  const now = Date.now();
  const replied = q.replyTo ? await questionBy(ctx, q.guild, "answer_id", q.replyTo) : null;
  const earlier = replied?.user_id === q.user.id ? replied : await lastQuestion(ctx, q.guild, q.user.id, now - LIMITS.followUpMs);
  // Someone else is helping them: wait until they address the bot.
  if (q.inHelp && !q.addressed && earlier && earlier.people_at > now - LIMITS.stepBackMs) return false;
  if (await aiPaused(ctx)) return withoutAi(ctx, core, q, way);
  const notes = await notesForCheck(ctx, q.guild, state, earlier ? `${earlier.text}\n${q.text}` : q.text);
  let verdict: Verdict;
  try {
    verdict = await runCheck(ctx, q.guild, {
      server: serverName(state), topic: settings.topic, question: q.text, earlier: earlier?.text ?? null,
      answeredBefore: earlier !== null && isAnswer(earlier.mode), addressed: q.addressed, notes, confidence: settings.confidence,
    });
  } catch (error) {
    // The AI allowance used (paused for the day), or decisions unavailable (this question only): notes as written.
    const said = errorText(error);
    console.warn(`[helpdesk] the check didn't run: ${said}`);
    if (isBudget(said)) await pauseAi(ctx);
    return withoutAi(ctx, core, q, way);
  }
  await ctx.kv.set(checksKey, { day: utcDay(), n: checks + 1 });
  await bumpDay(ctx, q.guild, { checked: 1 });
  return act(ctx, core, q, { settings, state, way, verdict, earlier, hasNotes: notes.titles.length > 0 });
}

async function act(ctx: Ctx, core: HelpdeskCore, q: Asking, found: Found): Promise<boolean> {
  const { verdict, way, settings, earlier } = found;
  const server = serverName(found.state);
  const quiet = q.inHelp && !q.addressed;
  switch (verdict.kind) {
    case "danger": await safety(ctx, core, q, settings); return true;
    case "thanks": await followUp(ctx, core, q, earlier!, way, 1); return true;
    case "unhappy": await followUp(ctx, core, q, earlier!, way, -1); return true;
    case "chat":
      // Not a question: a greeting when addressed (unless a chat module answers those), else nothing.
      if ((q.private || (q.addressed && !CHAT_MODULE)) && (await goAhead(core, q))) {
        await say(ctx, core, q, fillTemplate(COPY.greeting, { name: escapeMarkdown(q.user.name), server }));
      }
      return false;
    case "answer": await answer(ctx, core, q, found); return true;
    case "staff":
      // Only the staff can do it: offered to them; quiet in a help channel when there's no way to reach them.
      if ((!quiet || hasWay(way)) && (await goAhead(core, q))) {
        await record(ctx, core, q, way, { status: "staff", text: `${COPY.onlyStaff} ${hasWay(way) ? COPY.onlyStaffButton : COPY.askAStaffMember}`, counts: { asked: 1 } });
      }
      return true;
    case "offtopic":
      if (!quiet && (await goAhead(core, q))) await say(ctx, core, q, fillTemplate(COPY.offTopic, { server }));
      return true;
    default: await unknown(ctx, core, q, found); return true;
  }
}

const serverName = (state: State) => state.server_name || COPY.thisServer;

/** Whether it may reply now: 15 s between one person's questions (none for `faq ask`). */
async function goAhead(core: HelpdeskCore, q: Asking): Promise<boolean> {
  return q.private || (await core.cooldown(q.guild, q.user.id, "ask", LIMITS.cooldownMs)) === 0;
}

/** A reply to the question (privately for `faq ask`): its id, or "" when Discord refused (shown in /settings). */
async function say(ctx: Ctx, core: HelpdeskCore, q: Asking, message: string | ContentMessage): Promise<string> {
  const content = typeof message === "string" ? { content: fitText(message, 2_000) } : message;
  try {
    return (await ctx.reply({ ...content, ...(q.private ? { ephemeral: true } : {}) })).id ?? "";
  } catch (error) {
    await core.problem(q.guild, "answer", `I can't post in ${channelMention(q.channel)}. ${errorText(error)}`);
    return "";
  }
}

interface Reply {
  status: string; counts?: DayCounts; notes?: number[]; best?: number; bestConf?: number;
  /** The reply's text ("" posts nothing); `message` builds the reply from the row's id instead (a note's buttons). */
  text?: string; mode?: string; message?: (id: number) => ContentMessage;
}

/** A question's row, then its reply, with Ask the staff when the server has a way (`faq ask`'s are mode "private"). */
async function record(ctx: Ctx, core: HelpdeskCore, q: Asking, way: Way, reply: Reply): Promise<number> {
  const mode = reply.mode ?? (reply.text ? "reply" : "");
  const id = await addQuestion(ctx, q.guild, {
    user: q.user, channel: q.channel, message: q.message, text: q.text, norm: normalize(q.text), status: reply.status,
    mode: q.private && mode ? "private" : mode, quiet: q.inHelp && !q.addressed, notes: reply.notes, answer: reply.text,
    best: reply.best, bestConf: reply.bestConf,
  });
  if (reply.counts) await bumpDay(ctx, q.guild, reply.counts);
  if (!reply.text) return id;
  const row = staffRow(id, way);
  const sent = await say(ctx, core, q, reply.message && !q.private ? reply.message(id) : { content: fitText(reply.text, 2_000), ...(row ? { components: [row] } : {}) });
  if (sent) await updateQuestion(ctx, q.guild, id, { answer_id: sent });
  return id;
}

/** Past `perPerson` answers today: told once a day (`faq ask` every time), then silence. */
async function limitReached(ctx: Ctx, core: HelpdeskCore, q: Asking, way: Way): Promise<void> {
  const key = `helpdesk:limit:${q.guild}:${q.user.id}`;
  if (!q.private && (await ctx.kv.get<string>(key)) === utcDay()) return;
  await ctx.kv.set(key, utcDay());
  await record(ctx, core, q, way, { status: "limited", text: hasWay(way) ? `${COPY.limit} ${COPY.limitButton}` : COPY.limit });
}

/** Someone may be in danger: the fixed safety reply, never AI-written, and an alert to the staff. */
async function safety(ctx: Ctx, core: HelpdeskCore, q: Asking, settings: HelpdeskSettings): Promise<void> {
  let told = false;
  if (settings.staffChannel) {
    const id = await record(ctx, core, q, { tickets: false, channel: null }, { status: "safety", mode: q.private ? "private" : "" });
    told = await postCard(ctx, core, q.guild, id, "safety", settings);
  }
  await say(ctx, core, q, told ? `${COPY.safety} ${COPY.safetyTold}` : COPY.safety);
}

/** A follow-up that says thanks (✅, rated helped) or that the answer didn't help (rated, and the staff offered). */
async function followUp(ctx: Ctx, core: HelpdeskCore, q: Asking, earlier: Question, way: Way, value: 1 | -1): Promise<void> {
  await refreshAnswer(ctx, q.guild, await rate(ctx, q.guild, earlier, value), way);
  if (value === 1 && !q.private) return void (await ctx.discord.react("✅").catch(error => console.warn(`[helpdesk] no ✅: ${error}`)));
  if (value === 1) return void (await say(ctx, core, q, COPY.thanks));
  if (!(await goAhead(core, q))) return;
  const row = earlier.handed_at ? null : staffRow(earlier.id, way);
  await say(ctx, core, q, { content: hasWay(way) ? COPY.sorry : COPY.sorryNoStaff, ...(row ? { components: [row] } : {}) });
}

/** A note as the staff wrote it (the daily cap, the AI off), with the answer's buttons. */
async function quote(ctx: Ctx, core: HelpdeskCore, q: Asking, note: Note, way: Way): Promise<void> {
  if (!(await goAhead(core, q))) return;
  const text = quoteText(note);
  await bumpNotes(ctx, q.guild, [note.id], "uses");
  await record(ctx, core, q, way, {
    status: "quoted", mode: "quote", notes: [note.id], counts: { asked: 1, quoted: 1 }, text: q.private ? `${text}\n${COPY.quoted}` : text,
    message: id => answerMessage(q.guild, { id, mode: "quote", answer: text, rating: 0, handed_at: 0, staff_answer: "", user_name: q.user.name }, [note], way),
  });
}

/** The notes answer it: a written answer (the placeholder now, the agent's answer when its turn ends). */
async function answer(ctx: Ctx, core: HelpdeskCore, q: Asking, found: Found): Promise<void> {
  const { verdict, settings, state, way, earlier } = found;
  // Past the server's written answers today: the best note as written, which costs nothing.
  if (state.written >= settings.dailyAnswers) return verdict.best ? quote(ctx, core, q, verdict.best, way) : unknown(ctx, core, q, found);
  if (!(await goAhead(core, q))) return;
  const { text, ids } = turnText({
    server: serverName(state), topic: settings.topic, mode: verdict.mode, notes: verdict.turnNotes, earlier: earlier?.text ?? null,
    name: q.user.name, question: q.text, private: q.private,
  });
  const id = await record(ctx, core, q, way, {
    status: "answering", mode: verdict.mode, notes: ids, counts: { asked: 1 }, ...(verdict.full ? { best: verdict.best!.id, bestConf: verdict.bestConf } : {}),
  });
  const row = { id, user_id: q.user.id, user_name: q.user.name, status: "answering" };
  if (q.private) {
    // Streamed into the command's private reply, so nothing may reply first.
    const sent = await sendTurn(ctx, core, q.guild, row, { text, images: [] }, true);
    if (sent === "sent") return;
    const said = sent === "budget" ? `${COPY.aiPaused} ${staffEnding(way)}` : COPY.busy;
    await updateQuestion(ctx, q.guild, id, { status: "unsure", answer: said });
    return void (await say(ctx, core, q, said));
  }
  const placeholder = await say(ctx, core, q, COPY.looking);
  if (!placeholder) return updateQuestion(ctx, q.guild, id, { status: "unknown", mode: "" });
  await updateQuestion(ctx, q.guild, id, { answer_id: placeholder });
  const sent = await sendTurn(ctx, core, q.guild, row, { text, images: q.images });
  if (sent === "waiting") await ctx.discord.edit(placeholder, COPY.lookingQueued).catch(error => console.warn(`[helpdesk] placeholder: ${error}`));
  else if (sent !== "sent") await fallback(ctx, core, q.guild, id);
}

/** Nothing in the notes: "I don't know" when addressed (quiet in a help channel, as set), and on the unanswered list. */
async function unknown(ctx: Ctx, core: HelpdeskCore, q: Asking, found: Found): Promise<void> {
  const { settings, way } = found;
  const quiet = q.inHelp && !q.addressed && settings.whenUnknown === "quiet";
  const text = found.hasNotes ? `${COPY.unknown} ${staffEnding(way)}\n${COPY.savedForStaff}` : COPY.noNotes;
  const speak = !quiet && (await goAhead(core, q));
  const id = await record(ctx, core, q, way, { status: "unknown", text: speak ? text : "", counts: { asked: 1, unknown: 1 } });
  if (settings.unknownToStaff === "each") await postCard(ctx, core, q.guild, id, "unanswered", settings);
}

/** The AI paused or unavailable: a note as written when the words match it clearly, else "I can't answer right now." */
async function withoutAi(ctx: Ctx, core: HelpdeskCore, q: Asking, way: Way): Promise<boolean> {
  const match = strongMatch(await search(ctx, q.guild, q.text, 2));
  const note = match ? await getNote(ctx, q.guild, match.id) : null;
  if (note) {
    await quote(ctx, core, q, note, way);
    return true;
  }
  const speak = !(q.inHelp && !q.addressed) && (await goAhead(core, q));
  await record(ctx, core, q, way, { status: "unknown", text: speak ? `${COPY.aiPaused} ${staffEnding(way)}` : "", counts: { asked: 1, unknown: 1 } });
  return true;
}
