// The AI: one ctx.decide triage per ticket (how urgent, and whether the server's FAQ answers it), and only then a
// ctx.ai answer from the FAQ, with "Yes, close my ticket" and "I need a person" under it. It stops for good when a
// staff member writes, after AI_MAX_ANSWERS answers, or while the bot is out of AI. All of it runs in queued jobs,
// never in a click or the message handler. This is the one place to switch to an agent for a very busy bot.
import type { Ctx, Questions } from "camel-bots";
import { channelMention, isDayBudget, errorText, fitText, isBusy, type Job } from "../core/index.ts";
import { AI_ANSWER_AT, AI_INSTRUCTIONS, AI_MAX_ANSWERS, BURST, BURST_MS, FAQ, TEXT } from "./config.ts";
import type { TicketSettings, TicketsCore } from "./settings.ts";
import { getFaq, getState, getTicket, save, saveFaq, saveState, type State, type Ticket } from "./store.ts";
import { aiCard, aiHour, fill, orNull, quietly, refreshCards, sendIn, typeName, typeOf } from "./cards.ts";
import { pingStaff, rolePing } from "./staff.ts";
import { setCheck } from "./timers.ts";

/** The most of the FAQ the AI reads, in characters. */
const FAQ_MAX = 12_000;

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

/** When this server's tickets opened in the last BURST_MS. */
export const recentOpens = (state: State) => state.burst.filter(at => at > Date.now() - BURST_MS);
/** Whether BURST tickets opened in the last BURST_MS (a raid): no AI answers or summaries meanwhile. */
export const burstOn = (state: State) => recentOpens(state).length >= BURST;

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
  const channel = (await core.settings(guild)).faqChannel, faq = await getFaq(ctx, guild);
  let read = faq.channel_id === channel ? faq.channel_text : "";
  // The FAQ channel is read at most once an hour per server; its embeds can't be read.
  if (channel && (faq.channel_id !== channel || Date.now() - faq.read_at > 3_600_000)) {
    const messages = await ctx.discord.fetchMessages(channel, { limit: 50 }).catch(orNull);
    await core.problem(guild, "faq", messages ? null : fill(TEXT.faqProblem, { channel: channelMention(channel), command: `/${core.command("panel")}` }));
    read = fitText((messages ?? []).map(message => message.content.trim()).filter(Boolean).join("\n"), FAQ_MAX);
    await saveFaq(ctx, guild, { ...faq, channel_text: read, channel_id: channel, read_at: Date.now() });
  }
  return fitText([FAQ.trim(), faq.text, read].filter(Boolean).join("\n\n"), FAQ_MAX);
}

/** An AI call that threw: out of budget turns the AI off in this server until the next UTC hour. */
export async function aiFailed(ctx: Ctx, core: TicketsCore, guild: string, error: unknown): Promise<void> {
  // Camel or Discord said wait: the job runs again later, not as "no AI".
  if (isBusy(error) && !isDayBudget(error)) throw error;
  core.log(`AI: ${errorText(error)}`);
  if (isDayBudget(error, /budget/i)) await saveState(ctx, guild, { ai_off_day: aiHour() });
}

/**
 * The AI is done with a ticket: staff are asked now (pinged when the AI held their first ping back, or `ping`), `said`
 * is posted in the ticket, and the cards say so. The member is told nothing about the AI. When staff are asked now the
 * ticket waits on them from now: their reminders count from here, and the member isn't asked to close it.
 */
export async function handOff(ctx: Ctx, core: TicketsCore, t: Ticket, said: string | null, ping: boolean): Promise<void> {
  const held = !t.asked_at && !t.first_reply_at, now = Date.now();
  const asked = held || ping ? { asked_at: t.asked_at || now, last_side: "member" as const, last_at: now, reminders: 0 } : {};
  await save(ctx, t, { ai_state: "off", ...asked });
  // The held first ping is the new ticket's, so it carries the Ping a role mention. A busy Discord throws here, before anything is posted.
  if (ping || held) await pingStaff(ctx, core, t, held && !ping ? TEXT.waiting : TEXT.needsPerson, held ? await rolePing(ctx, t.guild_id, await core.settings(t.guild_id)) : "");
  // Sent: if the staff card is still to be posted (Discord was busy), it comes without a second ping.
  if (held) await save(ctx, t, { extra: { ...t.extra, pingSent: true } });
  // After the ping, and never thrown: a busy Discord would undo the save and the ping would come again.
  if (said) await sendIn(ctx, core, t, said).catch(() => null);
  await setCheck(ctx, core, t);
  await refreshCards(ctx, core, t);
}

/** An answer fit to post: no mentions, no link the FAQ doesn't have (a member can't make it post a phishing link). */
export function clean(answer: string, faq: string): string {
  const text = answer.replace(/<@[!&]?\d+>|@(everyone|here)/g, "").replace(/https?:\/\/[^\s<>()"']+/g, url => (faq.includes(url) ? url : ""));
  return fitText(text.replace(/[ \t]{2,}/g, " ").trim(), 1500);
}

/** The model's answer (its JSON, or JSON in its text), cleaned; "" for a hand-off or anything else. */
async function write(ctx: Ctx, t: Ticket, faq: string, question: string): Promise<string> {
  const prompt = `FAQ:\n${faq}\n\nTicket type: ${typeName(t)}\n${t.ai_answers ? "The ticket so far, in order (answer the member's newest words):" : "What the member wrote:"}\n${fitText(question, 4_000)}\n\nReply as JSON: {"answer": "…", "handOff": false}.`;
  const reply = await ctx.ai({ system: AI_INSTRUCTIONS, prompt, json: true });
  let json = reply.json as { answer?: unknown; handOff?: unknown } | undefined;
  try { json ??= JSON.parse(/\{[\s\S]*\}/.exec(reply.text)?.[0] ?? ""); } catch { return ""; }
  return json?.handOff !== true && typeof json?.answer === "string" ? clean(json.answer, faq) : "";
}

/** One AI answer from the FAQ, posted with its buttons; a hand-off when it can't, or after AI_MAX_ANSWERS. */
async function answer(ctx: Ctx, core: TicketsCore, t: Ticket, faq: string, question: string): Promise<void> {
  if (t.ai_answers >= AI_MAX_ANSWERS) return handOff(ctx, core, t, TEXT.maxAnswers, true);
  const text = await write(ctx, t, faq, question).catch(error => aiFailed(ctx, core, t.guild_id, error).then(() => ""));
  if (!text) return handOff(ctx, core, t, null, false);
  // Saved before it's posted: a job runs again after a throw.
  await save(ctx, t, { ai_state: "answering", ai_answers: t.ai_answers + 1, last_side: "bot", last_at: Date.now() });
  const id = await sendIn(ctx, core, t, aiCard(t.number, text));
  if (id) await save(ctx, t, { extra: { ...t.extra, ai: { ...t.extra.ai, [id]: text } } });
  await setCheck(ctx, core, t);
  // The welcome card stops saying the FAQ is being checked.
  await refreshCards(ctx, core, t);
}

/** The opener's words for the AI: the form's answers, then what they wrote. */
const question = (t: Ticket, text: string) => [...t.answers.map(found => `${found.label}: ${found.value}`), text].filter(Boolean).join("\n");

/**
 * A later answer's question: the form, then the ticket in order, what the member wrote and what was answered. The
 * newest 30 messages are read back (our answers are known by their ids); `latest` is the message that started the job,
 * added when it isn't there yet. `member` is only the member's words, for finding the FAQ's notes.
 */
async function conversation(ctx: Ctx, t: Ticket, latest: string): Promise<{ text: string; member: string }> {
  const read = (await ctx.discord.fetchMessages(t.channel_id, { limit: 30 }).catch(orNull)) ?? [];
  const lines: Array<{ ours: boolean; text: string }> = [];
  for (const message of read) {
    const ours = t.extra.ai?.[message.id], text = message.content.trim();
    if (ours) lines.push({ ours: true, text: ours });
    else if (text && !message.author.bot && (message.author.id === t.opener_id || t.members.includes(message.author.id))) lines.push({ ours: false, text });
  }
  if (latest && (lines.at(-1)?.ours !== false || lines.at(-1)?.text !== latest)) lines.push({ ours: false, text: latest });
  const form = t.answers.map(found => `${found.label}: ${found.value}`);
  const said = lines.map(line => `${line.ours ? "Your earlier answer" : "The member"}: ${line.text}`);
  const text = [...form, ...said].join("\n");
  // Too long: the oldest words go, not the newest.
  return { text: text.length > 4_000 ? `…${text.slice(-3_999)}` : text, member: [...form, ...lines.filter(line => !line.ours).map(line => line.text)].join("\n") };
}

/**
 * The AI's jobs. "triage": urgency always, then whether the FAQ answers it (and the answer) only when the AI may answer
 * first. "answer": the opener wrote again while the AI answers (no new triage).
 */
export async function aiJob(job: Job, ctx: Ctx, core: TicketsCore): Promise<void> {
  const data = job.data as { n: number; text: string; answer: boolean };
  const t = await getTicket(ctx, job.guild, data.n);
  if (t?.status !== "open" || (job.kind === "answer" && t.ai_state !== "waiting")) return;
  const s = await core.settings(t.guild_id), state = await getState(ctx, t.guild_id);
  if (s.ai === "off" || state.ai_off_day === aiHour()) return handOff(ctx, core, t, null, false);
  if (job.kind === "answer") {
    const talk = await conversation(ctx, t, data.text);
    return answer(ctx, core, t, await faqFor(ctx, core, t.guild_id, talk.member), talk.text);
  }
  const asked = question(t, data.text);
  const may = data.answer && t.ai_state === "waiting" && typeOf(t.type)?.ai !== false && s.ai === "answer" && !t.from_module && !burstOn(state);
  const faq = may ? await faqFor(ctx, core, t.guild_id, data.text) : "";
  const questions = faq ? TRIAGE : { urgency: TRIAGE.urgency };
  const decided = await ctx.decide({ state: { type: typeName(t), question: fitText(asked, 4_000), ...(faq ? { faq } : {}) }, questions })
    .catch(error => aiFailed(ctx, core, t.guild_id, error).then(() => null));
  if (!decided) return handOff(ctx, core, t, null, false);
  const answers = decided.answers as { urgency?: { score?: number }; answerable?: { noul?: number } };
  const score = answers.urgency?.score;
  // Staff's choice of priority sticks.
  if (t.priority_by !== "staff" && Number.isFinite(score)) {
    await save(ctx, t, { priority: Math.max(0, Math.min(3, Math.round(score!))), priority_by: "ai" });
    await setCheck(ctx, core, t, s);
  }
  if (faq && (answers.answerable?.noul ?? 0) >= AI_ANSWER_AT) return answer(ctx, core, t, faq, asked);
  await handOff(ctx, core, t, null, false);
}

/**
 * "I need a person" on an AI card (the opener or staff): the AI is off here, every AI card loses its buttons, and staff
 * are pinged once, when the AI stops. A second press, or one on an older card, pings nobody.
 */
export async function needPerson(ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  // Staff first: a busy Discord then undoes the save and leaves the cards as they were, for the next press.
  await handOff(ctx, core, t, null, await save(ctx, t, { ai_state: "off" }, "aiOn"));
  // Then, never thrown (staff are pinged by now): the cards lose their buttons and the member is told.
  for (const [card, shown] of Object.entries(t.extra.ai ?? {})) await quietly(ctx.discord.edit(card, aiCard(t.number, shown, false), t.channel_id));
  await quietly(ctx.reply(TEXT.humanOk));
}
