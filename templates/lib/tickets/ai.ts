// The AI: one ctx.decide triage per ticket (how urgent, and whether the server's FAQ answers it), and only then a
// ctx.ai answer from the FAQ, with "Yes, close my ticket" and "I need a person" under it. It stops for good when a
// staff member writes, after AI_MAX_ANSWERS answers, or when the day's budget is used. All of it runs in queued jobs,
// never in a click or the message handler. This is the one place to switch to an agent for a very busy bot.
import type { Ctx, Questions } from "camel-bots";
import { channelMention, errorText, fitText, type Job } from "../core/index.ts";
import { AI_ANSWER_AT, AI_INSTRUCTIONS, AI_MAX_ANSWERS, BURST, BURST_MS, COMMAND, FAQ, TEXT } from "./config.ts";
import type { TicketSettings, TicketsCore } from "./settings.ts";
import { getFaq, getState, getTicket, saveFaq, saveState, updateTicket, type State, type Ticket } from "./store.ts";
import { aiCard, aiOffToday, fill, refreshCards, sendIn, typeName, typeOf } from "./cards.ts";
import { pingStaff } from "./staff.ts";
import { setCheck } from "./timers.ts";

/** The FAQ the AI reads, in characters at most (the question: 4,000). */
const FAQ_MAX = 12_000;
const HOUR = 3_600_000;

export const TRIAGE = {
  urgency: {
    type: "score", instructions: "How soon the server's staff should answer this support ticket.",
    criteria: ["low: no hurry, a general question or an idea", "normal: a usual request for help",
      "high: they can't use the server, or lost something they paid for", "urgent: someone is in danger, harassed or scammed right now, or the server is under attack"],
  },
  answerable: {
    type: "noul", instructions: "The FAQ in the state answers the member's question, so no staff member is needed.",
    criteria: { true: "the FAQ states the answer", false: "the FAQ doesn't cover it, or only staff can do what they ask (refunds, bans, roles, anything about another member)" },
  },
} satisfies Questions;

/** Whether more than BURST tickets opened in the last BURST_MS (a raid): no AI answers or summaries meanwhile. */
export const burstOn = (state: State) => state.burst.filter(at => at > Date.now() - BURST_MS).length >= BURST;

/** Whether this server has a FAQ the AI could answer from (the help desk's notes, when it is in the bot). */
export async function hasFaq(ctx: Ctx, core: TicketsCore, guild: string, s: TicketSettings): Promise<boolean> {
  const helpdesk = core.module("helpdesk");
  if (helpdesk) return (await helpdesk.noteCount(guild)) > 0;
  return !!(FAQ.trim() || (await getFaq(ctx, guild)).text || s.faqChannel);
}

/** The FAQ for a question: the help desk's notes, else FAQ in code, the one typed in setup, and the FAQ channel's. */
export async function faqFor(ctx: Ctx, core: TicketsCore, guild: string, question: string): Promise<string> {
  const helpdesk = core.module("helpdesk");
  if (helpdesk) return fitText(await helpdesk.notesFor(guild, question, FAQ_MAX), FAQ_MAX);
  const s = await core.settings(guild);
  const faq = await getFaq(ctx, guild);
  let channelText = faq.channel_id === s.faqChannel ? faq.channel_text : "";
  // The channel is read at most once an hour per server.
  if (s.faqChannel && (faq.channel_id !== s.faqChannel || Date.now() - faq.read_at > HOUR)) {
    try {
      channelText = fitText((await ctx.discord.fetchMessages(s.faqChannel, { limit: 50 })).map(message => message.content.trim()).filter(Boolean).join("\n"), FAQ_MAX);
      await core.problem(guild, "faq", null);
    } catch (error) {
      core.log(`can't read the FAQ channel: ${errorText(error)}`);
      await core.problem(guild, "faq", fill(TEXT.faqProblem, { channel: channelMention(s.faqChannel), command: COMMAND }));
    }
    await saveFaq(ctx, guild, { ...faq, channel_text: channelText, channel_id: s.faqChannel, read_at: Date.now() });
  }
  return fitText([FAQ, faq.text, channelText].map(part => part.trim()).filter(Boolean).join("\n\n"), FAQ_MAX);
}

/** A thrown AI call: out of budget marks the server "AI off today". */
async function failed(ctx: Ctx, core: TicketsCore, guild: string, error: unknown): Promise<void> {
  core.log(`AI: ${errorText(error)}`);
  if (/budget/i.test(errorText(error))) await saveState(ctx, guild, { ai_off_day: new Date().toISOString().slice(0, 10) });
}

/**
 * The AI is done with a ticket: staff are asked now (pinged, when the AI held their first ping back, or `ping`), the
 * cards say so, and `said` is posted in the ticket. The member is told nothing about the AI.
 */
export async function handOff(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, said: string | null, ping: boolean): Promise<void> {
  const held = !t.asked_at;
  Object.assign(t, { ai_state: "off", asked_at: t.asked_at || Date.now() });
  await updateTicket(ctx, guild, t.number, { ai_state: "off", asked_at: t.asked_at });
  if (said) await sendIn(ctx, core, guild, t, said);
  if (ping || held) await pingStaff(ctx, core, guild, t, held && !ping ? TEXT.waiting : TEXT.needsPerson);
  await refreshCards(ctx, core, guild, t);
}

/** The model's JSON answer, or JSON written in its text; null for anything else. */
function parsed(reply: { text: string; json?: unknown }): { answer?: unknown; handOff?: unknown } | null {
  if (reply.json && typeof reply.json === "object") return reply.json as { answer?: unknown };
  try { return JSON.parse(/\{[\s\S]*\}/.exec(reply.text)?.[0] ?? ""); } catch { return null; }
}

/** An answer fit to post: no mentions, no link the FAQ doesn't have (a member can't make it post a phishing link). */
export function clean(answer: string, faq: string): string {
  const text = answer.replace(/<@[!&]?\d+>|@(everyone|here)/g, "").replace(/https?:\/\/[^\s<>()"']+/g, url => (faq.includes(url) ? url : ""));
  return fitText(text.replace(/[ \t]{2,}/g, " ").trim(), 1500);
}

/** One AI answer from the FAQ, posted with its buttons; a hand-off when it can't, or after AI_MAX_ANSWERS. */
async function answer(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, faq: string, question: string): Promise<void> {
  if (t.ai_answers >= AI_MAX_ANSWERS) return handOff(ctx, core, guild, t, TEXT.maxAnswers, true);
  let text = "";
  try {
    const prompt = `FAQ:\n${faq}\n\nTicket type: ${typeName(t)}\nWhat the member wrote:\n${fitText(question, 4_000)}\n\nReply as JSON: {"answer": "…", "handOff": false}.`;
    const reply = parsed(await ctx.ai({ system: AI_INSTRUCTIONS, prompt, json: true }));
    if (reply && reply.handOff !== true && typeof reply.answer === "string") text = clean(reply.answer, faq);
  } catch (error) {
    await failed(ctx, core, guild, error);
  }
  if (!text) return handOff(ctx, core, guild, t, null, false);
  // Saved before it's posted (a job runs again after a throw).
  Object.assign(t, { ai_state: "answering", ai_answers: t.ai_answers + 1, last_side: "bot", last_at: Date.now() });
  await updateTicket(ctx, guild, t.number, { ai_state: t.ai_state, ai_answers: t.ai_answers, last_side: t.last_side, last_at: t.last_at });
  const id = await sendIn(ctx, core, guild, t, aiCard(t.number, text));
  if (id) await updateTicket(ctx, guild, t.number, { extra: { ...t.extra, ai: { ...(t.extra.ai ?? {}), [id]: text } } });
  await setCheck(ctx, core, guild, t);
}

/** The opener's words for the AI: the form's answers, then what they wrote. */
const question = (t: Ticket, text: string) => [t.answers.map(found => `${found.label}: ${found.value}`).join("\n"), text].filter(Boolean).join("\n");

/** The triage job: urgency always; whether the FAQ answers it (then the answer) only when the AI may answer first. */
export async function triageJob(job: Job, ctx: Ctx, core: TicketsCore): Promise<void> {
  const guild = job.guild, data = job.data as { n: number; text: string; answer: boolean };
  const t = await getTicket(ctx, guild, data.n);
  if (!t || t.status !== "open") return;
  const s = await core.settings(guild);
  const state = await getState(ctx, guild);
  if (s.ai === "off" || aiOffToday(state.ai_off_day)) return handOff(ctx, core, guild, t, null, false);
  const type = typeOf(t.type);
  const may = data.answer && t.ai_state === "waiting" && type?.ai !== false && s.ai === "answer" && !t.from_module && !burstOn(state);
  const faq = may ? await faqFor(ctx, core, guild, data.text) : "";
  const asked = question(t, data.text);
  let answers;
  try {
    answers = (await ctx.decide({ state: { type: typeName(t), question: fitText(asked, 4_000), ...(faq ? { faq } : {}) }, questions: faq ? TRIAGE : { urgency: TRIAGE.urgency } })).answers;
  } catch (error) {
    await failed(ctx, core, guild, error);
    return handOff(ctx, core, guild, t, null, false);
  }
  const score = (answers.urgency as { score?: number }).score;
  if (t.priority_by !== "staff" && Number.isFinite(score)) {
    Object.assign(t, { priority: Math.max(0, Math.min(3, Math.round(score!))), priority_by: "ai" });
    await updateTicket(ctx, guild, t.number, { priority: t.priority, priority_by: "ai" });
    await setCheck(ctx, core, guild, t, s);
  }
  const answerable = (answers as { answerable?: { noul?: number } }).answerable?.noul ?? 0;
  if (faq && answerable >= AI_ANSWER_AT) return answer(ctx, core, guild, t, faq, asked);
  return handOff(ctx, core, guild, t, null, false);
}

/** The answer job: the opener wrote again while the AI answers (no new triage). */
export async function answerJob(job: Job, ctx: Ctx, core: TicketsCore): Promise<void> {
  const guild = job.guild, data = job.data as { n: number; text: string };
  const t = await getTicket(ctx, guild, data.n);
  if (!t || t.status !== "open" || t.ai_state !== "waiting") return;
  if (aiOffToday((await getState(ctx, guild)).ai_off_day)) return handOff(ctx, core, guild, t, null, false);
  if (t.ai_answers >= AI_MAX_ANSWERS) return handOff(ctx, core, guild, t, TEXT.maxAnswers, true);
  await answer(ctx, core, guild, t, await faqFor(ctx, core, guild, data.text), question(t, data.text));
}

/** "I need a person" on an AI card (the opener or staff): the AI is off here, staff are pinged, its buttons go. */
export async function needPerson(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, messageId: string | undefined): Promise<void> {
  await ctx.reply(TEXT.humanOk);
  const shown = messageId ? t.extra.ai?.[messageId] : undefined;
  if (messageId && shown) await ctx.discord.edit(messageId, aiCard(t.number, shown, false)).catch(() => undefined);
  await handOff(ctx, core, guild, t, null, true);
}
