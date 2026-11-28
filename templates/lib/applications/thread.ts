// The applicant's side of the private thread: one question at a time, each answer checked and saved as it comes, any
// answer changeable before Send (reply to its question, press another choice, or Change an answer on the check card),
// and the one cheap AI check that may hold back an obvious non-answer ("brb") with a button to keep it.
import type { Ctx, InteractionEvent, Message, MessageEvent, Questions } from "camel-bots";
import { errorText, fitText, privately, type Timer } from "../core/index.ts";
import { HASH_MIN, HOLD_NON_ANSWERS, LONG_MAX, NOT_ANSWER_AT, NOT_ANSWER_LENGTH, SHORT_MAX } from "./config.ts";
import { COPY } from "./copy.ts";
import { discordWait } from "./discord.ts";
import { armDraft } from "./end.ts";
import { hash64, type Question } from "./positions.ts";
import { rereadEdits } from "./reread.ts";
import type { AppsCore } from "./settings.ts";
import { clearAnswer, getApp, listAnswers, saveAnswer, saveApp, type Answer, type App } from "./store.ts";
import { button, checkCard, choicesOf, introMessage, messageLink, questionMessage, row, safe } from "./views.ts";

const NOT_ANSWER = {
  notAnswer: { type: "noul", instructions: "The message is not an attempt to answer the question. It is chat, a question for the staff, a test, or something like \"brb\" or \"wait\"." },
} as const satisfies Questions;

/** Post in the application's thread (the bot's own), in a try: the new message's id, or null when Discord refused. */
export async function say(ctx: Ctx, core: AppsCore, app: App, message: Message, onBusy?: () => Promise<void>): Promise<string | null> {
  try {
    return (await ctx.discord.send(app.thread_id, message)).id;
  } catch (error) {
    if (onBusy && discordWait(error)) await onBusy();
    else core.log(`application ${app.number}: not posted in its thread: ${errorText(error)}`);
    return null;
  }
}

/**
 * A reply or redraw that comes after the event changed Discord: a busy Discord there is let go, as a thrown busy would
 * undo the event's writes while Discord kept the change.
 */
export const orBusy = (work: Promise<unknown>): Promise<void> => work.then(() => undefined, error => { if (!discordWait(error)) throw error; });

/** A short private answer to a click: often after the click changed Discord (Accept, Reopen, Post again), so orBusy. */
export async function tell(ctx: Ctx, text: string): Promise<void> {
  await orBusy(ctx.reply(privately(text)));
}

/**
 * A setup card drawn and shown after a setup step changed Discord (ruling 59): any failure there, busy or not, is
 * logged and never fails the event, so a retry makes nothing twice; they're told the change is saved instead.
 */
export async function showAfterChange(ctx: Ctx, core: AppsCore, show: () => Promise<unknown>): Promise<void> {
  try {
    await show();
  } catch (error) {
    core.log(`the setup card wasn't shown again: ${errorText(error)}`);
    await ctx.reply(privately(COPY.setupSaved)).catch(() => undefined);
  }
}

/** The application a thread button names, for its applicant only: null once it has said why not. */
export async function applicantApp(event: InteractionEvent, ctx: Ctx, number: number): Promise<App | null> {
  const app = await getApp(ctx, event.guild!, number);
  if (!app || app.status === "cancelled" || app.status === "expired") await ctx.reply(privately(COPY.gone));
  else if (app.user_id !== event.user.id) await ctx.reply(privately(COPY.notYours(safe(app.user_name))));
  else return app;
  return null;
}

/** Ask question `i` (store its message, so replies and its buttons find it). */
export async function ask(ctx: Ctx, core: AppsCore, app: App, i: number, answer?: Answer, changing = false): Promise<void> {
  const id = await say(ctx, core, app, questionMessage(app, i, answer, changing), () =>
    retryStep(core, app, changing ? { changing: i, previous: lastQuestion(app, i) } : {}));
  if (id) await saveApp(ctx, app, { question_messages: { ...app.question_messages, [id]: i } });
}

/** Remember the intro separately from the numbered questions. Older drafts have no intro field. */
async function postIntro(ctx: Ctx, core: AppsCore, app: App, retry: StepRetry): Promise<boolean> {
  let busy = false;
  const id = await say(ctx, core, app, introMessage(app, await core.settings(app.guild_id)), async () => {
    busy = true;
    await retryStep(core, app, retry);
  });
  const messages = { ...app.question_messages };
  if (busy || id) messages.intro = id ?? "";
  else delete messages.intro;
  await saveApp(ctx, app, { question_messages: messages });
  return !busy;
}

/** The intro and the first question (or the check card, for a position with none). */
export async function startThread(ctx: Ctx, core: AppsCore, app: App): Promise<void> {
  if (!await postIntro(ctx, core, app, {})) return;
  if (app.questions.length) await ask(ctx, core, app, 0);
  else await postCheckCard(ctx, core, app);
}

/** The check card, with edits picked up first; a new one replaces the one before. */
export async function postCheckCard(ctx: Ctx, core: AppsCore, app: App): Promise<void> {
  const answers = await rereadEdits(ctx, core, app);
  const previous = app.check_message_id;
  const id = await say(ctx, core, app, checkCard(app, answers), () => retryStep(core, app, { check: previous }));
  if (!id) return;
  await saveApp(ctx, app, { check_message_id: id });
  if (previous) await ctx.discord.delete(previous, app.thread_id).catch(() => undefined);
}

const lastQuestion = (app: App, i: number) => Object.entries(app.question_messages).filter(([, index]) => index === i).pop()?.[0] ?? "";
type StepRetry = { check?: string; changing?: number; previous?: string };
const retryStep = (core: AppsCore, app: App, data: StepRetry) =>
  core.timers.set({ guild: app.guild_id, kind: "step", key: String(app.number), when: 30_000, sooner: true, data });

/** Follow the current draft. A replacement is due only while the old message is still the newest. */
export async function stepTimer(timer: Timer, ctx: Ctx, core: AppsCore): Promise<void> {
  const app = await getApp(ctx, timer.guild, Number(timer.key));
  if (app?.status !== "drafting") return;
  const retry = (timer.data ?? {}) as StepRetry;
  if (app.question_messages.intro === "" && !await postIntro(ctx, core, app, retry)) return;
  if (atCheck(app)) {
    if (!app.check_message_id || app.check_message_id === retry.check) await postCheckCard(ctx, core, app);
  } else if (app.changing >= 0) {
    const i = app.changing;
    if (retry.changing === i && retry.previous === lastQuestion(app, i)) {
      await ask(ctx, core, app, i, (await listAnswers(ctx, timer.guild, app.number)).get(app.questions[i]!.id), true);
    }
  } else if (!lastQuestion(app, app.step)) await ask(ctx, core, app, app.step);
}

const isText = (question: Question) => question.kind === "long" || question.kind === "short";

/** A written answer as it is kept: 4,000 characters at most, with a hash to find copies when it is long enough. */
export function textAnswer(question: Question, text: string, message: string): Answer {
  const kept = fitText(text, LONG_MAX);
  const plain = kept.toLowerCase().replace(/[\s\p{P}]/gu, "");
  return { question_id: question.id, text: kept, files: null, message_id: message, hash: kept.length >= HASH_MIN ? hash64(plain) : null, at: Date.now() };
}

/** The choices someone typed ("7 to 15", or "Monday, Friday" for Pick several), or null when they match none. */
function typedChoices(question: Question, typed: string): string[] | null {
  const choices = choicesOf(question);
  const find = (word: string) => choices.find(choice => choice.toLowerCase() === word.trim().toLowerCase());
  const whole = find(typed);
  if (whole) return [whole];
  if (question.kind !== "many") return null;
  const parts = typed.split(/[,\n]/).filter(part => part.trim()).map(find);
  return parts.length && parts.every(Boolean) ? [...new Set(parts as string[])] : null;
}

/** A message as an answer to `question`: the answer, or what to say instead (too long, no file…). */
export function readAnswer(question: Question, message: { id: string; content: string; attachments?: Array<{ name: string }> }, link: string): Answer | string {
  const text = message.content.trim();
  const files = message.attachments ?? [];
  if (question.kind === "file") {
    if (!files.length) return COPY.needsFile(question.optional === true);
    return { question_id: question.id, text: fitText(text, 1_000), files: { names: files.map(file => file.name), link }, message_id: message.id, hash: null, at: Date.now() };
  }
  if (isText(question)) {
    if (!text) return COPY.needsText;
    if (question.kind === "short" && text.length > SHORT_MAX) return COPY.tooLong;
    return textAnswer(question, text, message.id);
  }
  const picked = typedChoices(question, text);
  return picked ? { question_id: question.id, text: picked.join("\n"), files: null, message_id: message.id, hash: null, at: Date.now() } : COPY.pickAbove;
}

/** The non-answer check: true when a short message is surely not an answer. Any error lets it through. */
async function notAnAnswer(ctx: Ctx, core: AppsCore, app: App, question: Question, answer: Answer): Promise<boolean> {
  if (!HOLD_NON_ANSWERS || !isText(question) || answer.text.length > NOT_ANSWER_LENGTH || !(await core.settings(app.guild_id)).aiNotes) return false;
  try {
    const { answers } = await ctx.decide({ state: { question: question.text, message: answer.text }, questions: NOT_ANSWER });
    return answers.notAnswer.noul >= NOT_ANSWER_AT;
  } catch (error) {
    core.log(`non-answer check skipped: ${errorText(error)}`);
    return false;
  }
}

/** The question being answered now: the one being changed from the check card, else the current one. */
const currentOf = (app: App) => (app.changing >= 0 ? app.changing : app.step);
const atCheck = (app: App) => app.changing < 0 && app.step >= app.questions.length;

/** After the current question's answer (null: skipped): mark a pick's buttons, then the next question or the check card. */
async function answered(ctx: Ctx, core: AppsCore, app: App, i: number, answer: Answer | null, pressed?: string): Promise<void> {
  await markChoice(ctx, app, i, answer, pressed);
  const changing = app.changing >= 0;
  await saveApp(ctx, app, { ...(changing ? { changing: -1 } : { step: i + 1 }), last_at: Date.now(), nudged: 0 });
  await armDraft(core, app, await core.settings(app.guild_id));
  if (!changing && app.step < app.questions.length) await ask(ctx, core, app, app.step);
  else await postCheckCard(ctx, core, app);
}

/** A pick question's message, edited so the choice shows (its newest message, or the one pressed). */
async function markChoice(ctx: Ctx, app: App, i: number, answer: Answer | null, pressed?: string): Promise<void> {
  const question = app.questions[i]!;
  if (isText(question) || question.kind === "file") return;
  const message = pressed ?? lastQuestion(app, i);
  if (message) await ctx.discord.edit(message, questionMessage(app, i, answer ?? undefined, app.changing === i), app.thread_id).catch(() => undefined);
}

/** A message in a draft's thread from its applicant (the message handler found the draft). */
export async function draftMessage(event: MessageEvent, ctx: Ctx, core: AppsCore, app: App): Promise<void> {
  const replied = event.message.replyTo === undefined ? undefined : app.question_messages[event.message.replyTo];
  const current = currentOf(app);
  // A reply to an earlier question's message changes that answer; a reply to anything else answers the current one.
  const earlier = typeof replied === "number" && replied !== current;
  const i = earlier ? replied : current;
  const held = app.held;
  if (held) await saveApp(ctx, app, { held: null });
  if (!earlier && atCheck(app)) {
    await ctx.reply(COPY.atCheck);
    return;
  }
  const question = app.questions[i]!;
  const answer = readAnswer(question, event.message, messageLink(app.guild_id, app.thread_id, event.message.id));
  if (typeof answer === "string") {
    await ctx.reply(answer);
    return;
  }
  // The check runs once a question: after a hold, the next message for it is saved as it is.
  if (!earlier && held?.i !== i && (await notAnAnswer(ctx, core, app, question, answer))) {
    await saveApp(ctx, app, { held: { i, text: answer.text } });
    await ctx.reply({ content: COPY.held(i + 1), components: [row(button(`applications:keep:${app.number}:${i}`, COPY.saveHeld))] });
    return;
  }
  await saveAnswer(ctx, app.guild_id, app.number, answer);
  if (!earlier) return answered(ctx, core, app, i, answer);
  await ctx.discord.react("✅", event.message.id, app.thread_id).catch(() => undefined);
  await markChoice(ctx, app, i, answer);
  if (atCheck(app)) await postCheckCard(ctx, core, app);
}

/** A choice pressed or picked on a question (`applications:pick:{n}:{i}[:{k}]`): answers it, or changes an earlier answer. */
export async function pickClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, i: number, k?: number): Promise<void> {
  const app = await applicantApp(event, ctx, number);
  if (!app) return;
  const question = app.questions[i];
  if (app.status !== "drafting") return tell(ctx, COPY.alreadySent);
  if (!question) return;
  const choices = choicesOf(question);
  const picked = (k === undefined ? (event.values ?? []).map(Number) : [k]).map(index => choices[index]).filter((choice): choice is string => !!choice);
  if (!picked.length) return;
  // Pressed, not typed: no message of theirs to read back for edits.
  const answer: Answer = { question_id: question.id, text: picked.join("\n"), files: null, message_id: "", hash: null, at: Date.now() };
  await saveAnswer(ctx, app.guild_id, number, answer);
  if (app.held) await saveApp(ctx, app, { held: null });
  if (i === currentOf(app)) return answered(ctx, core, app, i, answer, event.message?.id);
  await markChoice(ctx, app, i, answer, event.message?.id);
  await orBusy(ctx.reply(privately(COPY.changed(i + 1))));
  if (atCheck(app)) await postCheckCard(ctx, core, app);
}

/** Skip on an optional question: no answer for it (an earlier one's is cleared). */
export async function skipClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, i: number): Promise<void> {
  const app = await applicantApp(event, ctx, number);
  if (!app) return;
  if (app.status !== "drafting") return tell(ctx, COPY.alreadySent);
  if (!app.questions[i]?.optional) return;
  await clearAnswer(ctx, app.guild_id, number, app.questions[i]!.id);
  if (i === currentOf(app)) return answered(ctx, core, app, i, null);
  await markChoice(ctx, app, i, null);
  await orBusy(ctx.reply(privately(COPY.changed(i + 1))));
  if (atCheck(app)) await postCheckCard(ctx, core, app);
}

/** Save it as my answer: the held message becomes the answer (until the next message). */
export async function keepClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, i: number): Promise<void> {
  const app = await applicantApp(event, ctx, number);
  if (!app) return;
  if (app.status !== "drafting") return tell(ctx, COPY.alreadySent);
  if (!app.held || app.held.i !== i) return tell(ctx, COPY.notHeld);
  const answer = textAnswer(app.questions[i]!, app.held.text, "");
  await saveAnswer(ctx, app.guild_id, number, answer);
  await saveApp(ctx, app, { held: null });
  if (event.message) await ctx.discord.delete(event.message.id).catch(() => undefined);
  if (i === currentOf(app)) await answered(ctx, core, app, i, answer);
}

/** Change an answer, from the check card: that question is asked again, and the check card comes after it. */
export async function changeSelect(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const app = await applicantApp(event, ctx, number);
  if (!app) return;
  if (app.status !== "drafting") return tell(ctx, COPY.alreadySent);
  const i = Number(event.values?.[0]);
  if (!app.questions[i]) return;
  await saveApp(ctx, app, { changing: i, held: null });
  await ask(ctx, core, app, i, (await listAnswers(ctx, app.guild_id, number)).get(app.questions[i]!.id), true);
}
