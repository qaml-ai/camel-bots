// The challenges: tap the named emoji (default), agree to the rules, and the question judged by ctx.decide. A new kind
// of challenge is a card function here, a step in check.ts's Plan, and a choice of the Challenge setting.
//
// What the emoji stops, honestly: scripts that press the panel's button and nothing else, and anything that taps
// without reading. A random tap passes one time in five, so a miss adds the question. A script written for this bot
// passes it: account age, the question, raid mode and staff review are the layers for that.
import type { Ctx, InteractionEvent, NoulQuestion, Row } from "camel-bots";
import { channelMention, errorText, isBusy, isDayBudget, timestamp, userMention } from "../core/index.ts";
import { ANSWER_QUESTIONS, BAD_AT, BUDGET_OR_REFUSED, EMOJI, FAST_TAP_MS, MISS_AT, MISS_BREAK_MS, NAME_AT, PASS_AT, TEXT, UNSURE_PASS_AT } from "./config.ts";
import { advance, finish, miss, reachable, resume, show, type Flow, type Plan } from "./check.ts";
import { log } from "./gate.ts";
import { getServer, newAttempt, saveServer } from "./store.ts";
import { buttons, privateCard } from "./views.ts";
import type { VerificationCore } from "./settings.ts";

/**
 * The emoji card: tap the one named in words (never shown as the emoji, so a tool matching a button to the text
 * doesn't pass). Five from the pool, shuffled; the buttons carry the step's id and a place, never the answer. With the
 * rules to agree to, one tap does both. `again`: after a wrong tap, a new set.
 */
export async function emojiCard(flow: Flow, plan: Plan, again: boolean): Promise<void> {
  const set = [...EMOJI].sort(() => Math.random() - 0.5).slice(0, 5);
  const target = Math.floor(Math.random() * 5);
  const name = set[target]![0];
  const id = await newAttempt(flow.ctx, flow.guild, flow.person.id, "emoji", plan, target);
  const rules = plan.agree ? await rulesPart(flow) : null;
  const line = again ? TEXT.notQuite(name) : !rules ? TEXT.tap(name) : rules.welcome ? TEXT.readThenTap(name) : TEXT.tapToAgree(name);
  const picks: Row = { type: "row", components: set.map(([, emoji], place) => ({ type: "button", customId: `verification:pick:${id}:${place}`, label: emoji, style: "secondary" })) };
  await show(flow, privateCard(TEXT.quickTitle, [...(rules?.lines ?? []), line], [picks, rules?.row ?? null]));
}

/** The rules as the check shows them: welcome's (its Rules button) when it is in the bot, else the Rules setting. */
async function rulesPart(flow: Flow): Promise<{ lines: string[]; row: Row | null; welcome: boolean }> {
  if (flow.core.module("welcome")) return { lines: [], row: buttons({ type: "button", customId: "welcome:rules", label: "Rules", emoji: "📜", style: "secondary" }), welcome: true };
  const { rules, rulesChannel } = flow.settings;
  return { lines: [rules, rulesChannel ? `-# ${TEXT.fullRules(channelMention(rulesChannel))}` : ""], row: null, welcome: false };
}

/** A tap on one of the emoji. */
export async function tapEmoji(event: InteractionEvent, ctx: Ctx, core: VerificationCore, id: string, place: number): Promise<void> {
  const step = await resume(event, ctx, core, id);
  if (!step) return;
  const { flow, plan } = step;
  // Faster than a person can find it: not failed, but they answer the question too. A signal, not a defense.
  if (event.at - step.madeAt < FAST_TAP_MS) {
    if (!plan.signals.includes(TEXT.signals.fast)) plan.signals.push(TEXT.signals.fast);
    plan.question ??= "everyone";
    return advance(flow, plan);
  }
  if (place !== step.expected) {
    plan.question ??= "missed";
    const outcome = await miss(flow, plan);
    if (outcome === "staff") return finish(flow, plan);
    if (outcome === "day") return show(flow, privateCard(null, [TEXT.dayMisses]));
    if (outcome !== "break") return emojiCard(flow, plan, true);
    await log(core, flow.guild, flow.settings, TEXT.log.missedEmoji(userMention(flow.person.id), timestamp(flow.now + MISS_BREAK_MS)), true);
    return show(flow, privateCard(null, [TEXT.threeMisses]));
  }
  if (plan.agree) {
    plan.agree = false;
    plan.agreedAt = flow.now;
  }
  await advance(flow, plan);
}

/** The rules with I agree, for checks that don't tap an emoji (Just press Verify, a link, the question). */
export async function agreeCard(flow: Flow, plan: Plan): Promise<void> {
  const id = await newAttempt(flow.ctx, flow.guild, flow.person.id, "agree", plan);
  const rules = await rulesPart(flow);
  await show(flow, privateCard(TEXT.rulesTitle, rules.lines, [rules.row, buttons(
    { type: "button", customId: `verification:agree:${id}`, label: TEXT.agree, style: "success" },
    { type: "button", customId: `verification:agree:${id}:no`, label: TEXT.notNow, style: "secondary" },
  )]));
}

export async function pressAgree(event: InteractionEvent, ctx: Ctx, core: VerificationCore, id: string, notNow: boolean): Promise<void> {
  const step = await resume(event, ctx, core, id);
  if (!step) return;
  if (notNow) return show(step.flow, privateCard(null, [TEXT.maybeLater]));
  step.plan.agree = false;
  step.plan.agreedAt = step.flow.now;
  await advance(step.flow, step.plan);
}

/** The question card: why it is asked (or that the last answer missed), the question, and Answer (its form). */
export async function questionCard(flow: Flow, plan: Plan, missed: boolean, note?: string): Promise<void> {
  const id = await newAttempt(flow.ctx, flow.guild, flow.person.id, "question", plan);
  await show(flow, privateCard(TEXT.questionTitle, [note ?? (missed ? TEXT.answerMiss : TEXT.questionWhy[plan.question ?? "everyone"]), `**${flow.settings.question}**`], [
    buttons({ type: "button", customId: `verification:answer:${id}`, label: TEXT.answer, style: "primary", modal: "verification-answer" }),
  ]));
}

/** An answer, from the form: two misses go to staff (a real person who writes oddly gets a human). */
export async function submitAnswer(event: InteractionEvent, ctx: Ctx, core: VerificationCore, id: string): Promise<void> {
  const step = await resume(event, ctx, core, id);
  if (!step) return;
  const { flow, plan } = step;
  const text = (event.fields?.answer ?? "").trim();
  const verdict = await judge(flow, plan, text);
  // camel said wait and it isn't the budget: the answer wasn't judged, so it is neither a pass nor a miss. Ask again.
  if (verdict === "busy") return questionCard(flow, plan, false, TEXT.aiBusy);
  plan.answer = text;
  if (verdict !== "miss") {
    plan.question = null;
    if (verdict !== "pass") plan.staff.push(verdict.staff);
    return advance(flow, plan);
  }
  plan.answerMisses++;
  const outcome = await miss(flow, plan);
  if (outcome === "day") return show(flow, privateCard(null, [TEXT.dayMisses]));
  if (outcome === "break") return show(flow, privateCard(null, [TEXT.threeMisses]));
  if (outcome !== "staff" && !(plan.answerMisses >= 2 && reachable(flow.settings))) return questionCard(flow, plan, true);
  if (outcome !== "staff") plan.staff.push(TEXT.reasons.missedTwice);
  await finish(flow, plan);
}

/** A link, an invite, or a bare domain: an answer pointing elsewhere. */
const LINK = /https?:\/\/|discord\.gg|discord(app)?\.com\/invite|www\.|\b[a-z0-9-]+\.(com|gg|net|org|io|xyz|ru|me)\b/i;
const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Whether an answer passes: free checks first (too short, one letter over and over, the question copied, a link), then
 * one ctx.decide (the answer's questions, and the name when it wasn't judged yet). When it isn't sure, staff look (with
 * "When the checks aren't sure" and a staff channel); otherwise it passes at UNSURE_PASS_AT. "busy": camel said wait
 * (or was briefly out) and it isn't the day's budget: the answer wasn't judged.
 */
async function judge(flow: Flow, plan: Plan, answer: string): Promise<"pass" | "miss" | "busy" | { staff: string }> {
  const { settings } = flow;
  const plain = letters(answer);
  if (plain.length < 2 || /^(.)\1*$/u.test(plain) || plain === letters(settings.question) || LINK.test(answer)) return "miss";
  const unsureToStaff = settings.review === "unsure" && !!settings.staffChannel;
  const askName = settings.checkNames && !plan.named;
  const ask = (instructions: string): NoulQuestion => ({ type: "noul", instructions });
  const questions: Record<string, NoulQuestion> = {
    genuine: ask(ANSWER_QUESTIONS.genuine), ad: ask(ANSWER_QUESTIONS.ad), hostile: ask(ANSWER_QUESTIONS.hostile),
    ...(settings.goodAnswer ? { fits: ask(ANSWER_QUESTIONS.fits(settings.goodAnswer)) } : {}),
    ...(askName ? { name: ask(ANSWER_QUESTIONS.name) } : {}),
  };
  let answers: Record<string, { noul: number } | undefined>;
  try {
    const server = (await flow.ctx.discord.getServer(flow.guild)).name;
    ({ answers } = await flow.ctx.decide({ state: { server, question: settings.question, answer, ...(askName ? { name: flow.person.name } : {}) }, questions }));
  } catch (error) {
    // camel's own request refused (a provider's refusal, usually the answer: hateful, sexual or threatening): the
    // answer didn't pass. It is not the day's budget, so it is a miss, not a pass with a budget line in the log.
    if (/request was refused/i.test(errorText(error))) return "miss";
    // Only the day's AI budget falls back to the free checks (logged once a day). camel saying wait, or being out, is
    // no verdict: the answer is asked again, never counted as a miss or let through unjudged.
    if ((isBusy(error) && !isDayBudget(error)) || !isDayBudget(error, BUDGET_OR_REFUSED)) return "busy";
    await noteNoAi(flow, error);
    return unsureToStaff ? { staff: TEXT.reasons.noAi } : "pass";
  }
  plan.named ||= askName;
  const score = (key: string) => answers[key]?.noul ?? 0;
  const fits = settings.goodAnswer ? score("fits") : 1;
  if (askName && score("name") > NAME_AT && reachable(settings)) plan.staff.push(TEXT.reasons.name);
  if (score("ad") >= BAD_AT || score("hostile") >= BAD_AT || score("genuine") < MISS_AT || fits < MISS_AT) return "miss";
  if (score("genuine") >= PASS_AT && fits >= PASS_AT) return "pass";
  if (unsureToStaff) return { staff: TEXT.reasons.unsure };
  return score("genuine") >= UNSURE_PASS_AT ? "pass" : "miss";
}

/** Once a day in the log: answers get the simpler check while the AI budget is used up. */
async function noteNoAi(flow: Flow, error: unknown): Promise<void> {
  flow.core.log("answer judged without AI:", String(error));
  const day = new Date().toISOString().slice(0, 10);
  if ((await getServer(flow.ctx, flow.guild))?.ai_note_day === day) return;
  await saveServer(flow.ctx, flow.guild, { ai_note_day: day });
  await log(flow.core, flow.guild, flow.settings, TEXT.log.noAi, false);
}
