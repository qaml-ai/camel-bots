// A question, from the message to the placeholder. The cheap path first: outside help channels and not addressed,
// nothing beyond core's two queries; in a help channel, the skip rules (chat, members helping each other, raids) stop
// most messages before any query or AI. Then the slow path: limits, the conversation, one ctx.decide (check.ts), and
// what it found: a written answer (agent.ts), a note as written, or one of the fixed replies (COPY in config.ts).
import type { Attachment, CommandEvent, ContentMessage, Ctx, MessageEditedEvent, MessageEvent } from "camel-bots";
import { STOP, channelMention, isDayBudget, errorText, escapeMarkdown, fillTemplate, fitText, isBusy, type Stop, type Timer } from "../core/index.ts";
import { ADDRESSED_ONLY, CHAT_MODULE, COPY, LIMITS } from "./config.ts";
import type { HelpdeskCore, HelpdeskSettings } from "./settings.ts";
import { addQuestion, agentKey, aiPending, askedPrivately, askerToday, beginReask, bumpDay, bumpNotes, cancelTurnTimers, countCheck, discordBusy, erasedLine, forgetQuestion, getNote, markTold, nextQuestionId, questionBy, questionChecks, recordedReply, replyContext, turnState, turnTimerKey, unlessBusy, updateQuestion, type DayCounts, type Note, type Question, type State } from "./store.ts";
import { normalize, search, strongMatch } from "./words.ts";
import { notesForCheck, runCheck, type Verdict } from "./check.ts";
import { aiPaused, eraseReply, fallback, isBudget, pauseAi, quoteText, replacePlaceholder, sendTurn, showLooking, turnText } from "./agent.ts";
import { answerMessage, eraseQuestion, hasWay, isAnswer, rate, refreshAnswer, staffEnding, staffRow, staffWay, type Way } from "./answers.ts";
import { ensureState } from "./notes.ts";
import { cardsOf, postCard } from "./staff.ts";
import { following, syncPosted } from "./importer.ts";

/**
 * A question as the slow path sees it. sourceId is the Discord message id or the private command's interaction id.
 * `tally`: the day's counts it adds to, written once at the end.
 */
export interface Asking {
  guild: string; channel: string; user: { id: string; name: string }; text: string; sourceId: string;
  addressed: boolean; inHelp: boolean; parent?: string; private: boolean; images: Attachment[]; replyTo: string | null; tally: DayCounts;
  edit?: { row: Question; key: string; shown: string; recordedStatus: string; deferred?: ContentMessage };
}

/** What the slow path knows once the check ran. */
interface Found { settings: HelpdeskSettings; state: State; way: Way; verdict: Verdict; earlier: Question | null; ratingTarget: Question | null; hasNotes: boolean }

const LETTERS = /[\p{L}\p{N}]/u;

/** In a help channel, messages it never judges (before any query): chat, other bots' commands, mentions of members. */
export function skipped(content: string): boolean {
  const text = content.trim();
  return !text || /<@!?\d+>/.test(text) || (text.length < 8 && !text.includes("?")) || !LETTERS.test(text) || /^[!?.$-]\p{L}/u.test(text);
}

/** The question as asked of the bot: without its mention in front, or its name in front ("mochi, how do I…"). */
export function asked(content: string, namedFirst: boolean): string {
  const text = content.replace(/^\s*(<@[!&]?\d+>[\s,:]*)+/, "").trim();
  return namedFirst && text === content.trim() ? text.replace(/^[^\s,:]{1,24}[,:]\s+/, "") : text;
}

// The gateway supplies a thread's parent on messages only. A pending turn keeps it for the edit timer.
function inHelpChannel(settings: HelpdeskSettings, channel: string, addressed: boolean, parent?: string): boolean {
  return !ADDRESSED_ONLY && (settings.helpChannels.includes(channel) || Boolean(addressed && parent && settings.helpChannels.includes(parent)));
}

async function acceptsMessage(core: HelpdeskCore, guild: string, settings: HelpdeskSettings, inHelp: boolean, addressed: boolean, content: string): Promise<boolean> {
  if (addressed) return inHelp || (!CHAT_MODULE && settings.answerAddressed);
  return inHelp && !skipped(content) && !(await core.raid.get(guild));
}

/** Every message the bot hears. STOP for a help-channel message it judged a question, so a chat module stays out. */
export async function onMessage(event: MessageEvent, ctx: Ctx, core: HelpdeskCore): Promise<Stop | void> {
  const guild = event.guild;
  const message = event.message;
  if (!guild || message.fromBot) return;
  const settings = await core.settings(guild);
  if (following(settings, event.channel)) await syncPosted(event, ctx);
  // A help channel's thread counts as the help channel only when the bot is addressed there. The event doesn't say
  // whether a thread is private, and a private one's quiet questions would be kept and shown to staff who can't see it.
  const inHelp = inHelpChannel(settings, event.channel, message.mentionsBot, event.parent);
  if (message.forOtherBot) return;
  if (!message.mentionsBot && message.replyTo) {
    if (inHelp) await othersHelping(ctx, guild, message.replyTo, event.user.id);
    return;
  }
  if (!(await acceptsMessage(core, guild, settings, inHelp, message.mentionsBot, message.content))) return;
  const judged = await ask(ctx, core, settings, {
    guild, channel: event.channel, user: { id: event.user.id, name: event.user.name }, sourceId: message.id,
    text: message.mentionsBot ? asked(message.content, !message.replyTo) : message.content,
    addressed: message.mentionsBot, inHelp, parent: event.parent, private: false, replyTo: message.replyTo ?? null,
    images: (message.attachments ?? []).filter(file => file.contentType?.startsWith("image/")).slice(0, 4),
  });
  return inHelp && judged ? STOP : undefined;
}

/** `faq ask question:`: the same check, answered privately. */
export async function askCommand(event: CommandEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const text = String(event.options.question ?? "").trim();
  if (!text) return;
  await ask(ctx, core, await core.settings(event.guild!), {
    guild: event.guild!, channel: event.channel, user: { id: event.user.id, name: event.user.name }, text, sourceId: event.interaction.id,
    addressed: true, inHelp: false, private: true, images: [], replyTo: null,
  });
}

/** Read one exact message. A missing reference or a history refusal never identifies the addressee. */
async function messageById(ctx: Ctx, channel: string, id: string) {
  if (!id) return null;
  const [message] = await ctx.discord.fetchMessages(channel, { before: String(BigInt(id) + 1n), limit: 1 })
    .catch(error => { console.warn(`[helpdesk] message reference unavailable: ${errorText(error)}`); return []; });
  return message?.id === id ? message : null;
}

/** An edit has no gateway routing flags. The question's placeholder identifies its Discord author. A recorded reply target identifies a help desk reply. */
async function correctionAddress(ctx: Ctx, guild: string, row: Question, content: string, replyTo: string | null): Promise<boolean> {
  const bare = content.replace(/^\s*(<@[!&]?\d+>\s*)*/, "").normalize("NFC").toLowerCase();
  const name = ctx.commandPrefix.normalize("NFC").toLowerCase();
  if (name && bare.startsWith(name) && !/^[\p{L}\p{N}\p{M}_-]/u.test(bare.slice(name.length))) return true;
  if (replyTo && (turnState(row.prompt).replyTo === replyTo || await recordedReply(ctx, guild, replyTo))) return true;
  if (!replyTo && !/<@[!&]?\d+>/.test(content)) return false;

  const placeholder = await messageById(ctx, row.channel_id, row.answer_id);
  if (!placeholder?.author.bot) return false;
  const self = placeholder.author.id;
  const mentionsUser = content.includes(`<@${self}>`) || content.includes(`<@!${self}>`);
  if (mentionsUser && !name) return true;
  // On its own app, a reply to any message from the same bot user addresses it. Shared-app authors can be shared.
  if (!name && replyTo && (await messageById(ctx, row.channel_id, replyTo))?.author.id === self) return true;
  if (!mentionsUser && !/<@&\d+>/.test(content)) return false;
  const member = await ctx.discord.fetchMember(guild, self).catch(() => null);
  if (mentionsUser) return member?.bot === true; // A shared-app webhook is not a mentionable bot user.
  if (!member?.roles.some(id => content.includes(`<@&${id}>`))) return false;
  // The SDK omits roles' bot_id tags. The bot's integration role is identifiable if it has just one managed role.
  let managed = "";
  for (const id of member.roles) {
    const role = await ctx.discord.getRole(guild, id).catch(() => null);
    if (!role) return false;
    if (role.managed) {
      if (managed) return false;
      managed = id;
    }
  }
  return Boolean(managed && content.includes(`<@&${managed}>`));
}

/** Invalidate the old attempt in the edit's transaction. Only a later timer can ask the AI again. */
export async function reaskEdited(event: MessageEditedEvent, ctx: Ctx, core: HelpdeskCore, row: Question, content: string): Promise<boolean> {
  const guild = event.guild!;
  const at = event.message.editedAt;
  // asked_at keeps the accepted edit's timestamp even after its words are erased.
  if (row.edits && at <= row.asked_at) return true;
  const words = content.trim();
  if (!words || !aiPending(row) || askedPrivately(row) || row.edits >= LIMITS.reasks || row.user_id !== event.user.id
    || row.handed_at || row.claimed_by || row.staff_answer || cardsOf(row).length || (await questionChecks(ctx, guild))[row.id]) return false;
  const turn = turnState(row.prompt);
  if (row.edits && turn.key) {
    // A written answer stays "answering" until Discord accepts it. A later edit replaces that answer with the notice.
    const [answer] = await ctx.sql.query(`select 1 from core_timers where module = 'helpdesk' and guild = ?
      and kind = 'show' and key = ? and json_type(data, '$.answer') = 'text'`, guild, turnTimerKey(row.id, turn.key));
    if (answer) return false;
  }
  let replyTo = turn.replyTo ?? null;
  if (!replyTo && row.reply_to !== "") {
    const original = await messageById(ctx, row.channel_id, row.message_id);
    if (original?.author.id === row.user_id) replyTo = original.replyTo ?? null;
  }
  const addressed = await correctionAddress(ctx, guild, row, content, replyTo);
  if (!addressed && (replyTo || row.reply_to === "reply" || /<@!?\d+>/.test(content))) return false;
  const text = addressed ? asked(content, !replyTo) : words;
  if (!text) return false;
  await forgetQuestion(ctx, core, guild, row);
  await cancelTurnTimers(ctx, guild, row);
  await beginReask(ctx, guild, row, text, normalize(text), at, !addressed);
  const images = (event.message.attachments ?? []).filter(file => file.contentType?.startsWith("image/")).slice(0, 4);
  await core.timers.set({ guild, kind: "reask", key: String(row.id), when: 0, data: { edits: row.edits + 1, images } });
  return true;
}

type Correction = { edits: number; images: Attachment[]; waited?: boolean };

export async function reaskTimer(timer: Timer, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const data = timer.data as unknown as Correction;
  // A timer can roll back after a send. A replay gets a fresh key even for the same Discord edit.
  const [row] = await ctx.sql.query<Question & { nonce: string }>(
    "select *, hex(randomblob(8)) as nonce from helpdesk_questions where guild_id = ? and id = ? and edits = ?",
    timer.guild, Number(timer.key), data.edits);
  const pending = row && turnState(row.prompt);
  if (!row || !pending?.reask) return; // A deletion, a later edit or a completed attempt owns this row now.
  if (row.status !== "answering") return eraseQuestion(ctx, core, timer.guild, { ...row, status: "answering" }, false);
  const run = () => askCorrection(timer, ctx, core, row, data, pending.parent);
  // Core drops a timer after five failures. Roll back the last try's partial writes before using K2.
  if (timer.tries < 4) return run();
  try {
    await ctx.sql.transaction(run);
  } catch (error) {
    console.warn(`[helpdesk] correction ${row.id} could not finish: ${errorText(error)}`);
    await eraseQuestion(ctx, core, timer.guild, row, false);
  }
}

async function askCorrection(timer: Timer, ctx: Ctx, core: HelpdeskCore, row: Question & { nonce: string }, data: Correction, parent?: string): Promise<void> {
  const settings = await core.settings(timer.guild);
  const addressed = !row.quiet;
  const inHelp = inHelpChannel(settings, row.channel_id, addressed, parent);
  if (!(await acceptsMessage(core, timer.guild, settings, inHelp, addressed, row.text))) return eraseQuestion(ctx, core, timer.guild, row, false);
  if (row.quiet && !data.waited) {
    // Allow the original question's cooldown to expire once. A newer cooldown belongs to another ask.
    const wait = await core.cooldown(timer.guild, row.user_id, "ask", 0);
    if (wait) return core.timers.set({ guild: timer.guild, kind: "reask", key: timer.key, when: wait, data: { ...data, waited: true } });
  }
  let replyTo: string | null = null;
  if (row.reply_to === null && !row.quiet) {
    // The previous prompt was erased. Get only the reference from the asker's own Discord message.
    const [message] = await ctx.discord.fetchMessages(row.channel_id, { before: String(BigInt(row.message_id) + 1n), limit: 1 })
      .catch(error => { unlessBusy("original reply target unavailable")(error); return []; });
    if (message?.id === row.message_id && message.author.id === row.user_id) {
      replyTo = message.replyTo ?? null;
      row.reply_to = replyTo ? "reply" : "";
    }
  }
  const edit: NonNullable<Asking["edit"]> = { row, key: `hd-edit-${row.message_id}-${row.asked_at.toString(36)}-${row.nonce}`, shown: "", recordedStatus: "" };
  await ask(ctx, core, settings, {
    guild: timer.guild, channel: row.channel_id, user: { id: row.user_id, name: row.user_name }, text: row.text, sourceId: row.message_id,
    addressed, inHelp, parent, private: false, replyTo, images: data.images, edit,
  });
  if (edit.recordedStatus === "answering") {
    // The turn owns its Looking line and its final delivery. Only a permanent refusal prevents it starting.
    if (!edit.shown && !edit.deferred) await eraseQuestion(ctx, core, timer.guild, row, false);
    return;
  }
  if (!edit.recordedStatus) {
    await updateQuestion(ctx, timer.guild, row.id, { status: "removed", text: "", norm: "", answer: "", prompt: "edited", answer_id: edit.deferred ? row.answer_id : edit.shown, reply_to: "", changed_reply: "" });
  }
  if (edit.deferred) {
    // Redraw a recorded answer from its current row. A greeting or other unrecorded reply keeps its fixed message here.
    await core.timers.set({ guild: timer.guild, kind: "show", key: timer.key, when: 30_000,
      data: edit.recordedStatus ? null : { notice: edit.deferred, edits: row.edits } });
  } else if (!edit.shown && row.answer_id) await eraseReply(ctx, core, timer.guild, row, false);
}

async function othersHelping(ctx: Ctx, guild: string, replyTo: string, user: string): Promise<void> {
  const question = await questionBy(ctx, guild, "message_id", replyTo);
  if (question && question.user_id !== user) await updateQuestion(ctx, guild, question.id, { people_at: Date.now() });
}

/** The slow path, then the day's counts in one write. True when it judged the message a question (answered or not). */
export async function ask(ctx: Ctx, core: HelpdeskCore, settings: HelpdeskSettings, question: Omit<Asking, "tally">): Promise<boolean> {
  const q: Asking = { ...question, tally: {} };
  const judged = await judge(ctx, core, settings, q);
  await bumpDay(ctx, q.guild, q.tally);
  return judged;
}

async function judge(ctx: Ctx, core: HelpdeskCore, settings: HelpdeskSettings, q: Asking): Promise<boolean> {
  const state = await ensureState(ctx, core, q.guild);
  const way = staffWay(core, settings, state);
  const quiet = q.inHelp && !q.addressed;
  if (q.addressed && q.images.length && !LETTERS.test(q.text)) {
    await say(ctx, core, q, COPY.pictureAlone);
    return true;
  }
  const now = Date.now();
  const today = await askerToday(ctx, q, now - LIMITS.followUpMs);
  const checksUsed = today.checks >= LIMITS.checksPerPerson || (quiet && state.checked >= LIMITS.checksPerServer);
  if (today.replied >= settings.perPerson) {
    // Past their answers for today: told once when they ask the bot, silent (and left to others) in a help channel.
    if (quiet) return false;
    await limitReached(ctx, core, q, way, today.told);
    return true;
  }
  if (checksUsed) {
    if (q.private) await say(ctx, core, q, COPY.limit);
    return false;
  }
  // Without a verified target, a correction must not pick an unrelated recent question. A quiet ask never was a reply.
  const recent = q.edit?.row.reply_to === null && !quiet ? null : today.earlier;
  // Someone else is helping them: wait until they address the bot.
  if (quiet && Math.max(recent?.people_at ?? 0, q.edit?.row.people_at ?? 0) > now - LIMITS.stepBackMs) return false;
  // No check when the AI is paused (the checks are what costs).
  if (aiPaused(state)) return withoutAi(ctx, core, q, way);
  const ratingTarget = await replyContext(ctx, q, recent);
  const earlier = ratingTarget?.text && !erasedLine(ratingTarget) ? ratingTarget : null;
  const notes = await notesForCheck(ctx, q.guild, state, earlier ? `${earlier.text}\n${q.text}` : q.text);
  let verdict: Verdict;
  try {
    verdict = await runCheck(ctx, q.guild, {
      server: serverName(state), topic: settings.topic, question: q.text, earlier: earlier?.text ?? null,
      answeredBefore: ratingTarget !== null && isAnswer(ratingTarget.mode), addressed: q.addressed, notes, confidence: settings.confidence,
    });
  } catch (error) {
    const said = errorText(error);
    console.warn(`[helpdesk] the check didn't run: ${said}`);
    // The AI service saying wait: no answer, no guess. Nothing is kept, and whoever asked is asked to try again.
    if (isBusy(error) && !isDayBudget(error)) return busy(ctx, core, q);
    // The AI allowance used (paused for the rest of the hour), or decisions unavailable (this question only): notes as written.
    if (isBudget(error)) await pauseAi(ctx);
    return withoutAi(ctx, core, q, way);
  }
  await countCheck(ctx, q.guild, q.user.id);
  q.tally.checked = 1;
  return act(ctx, core, q, { settings, state, way, verdict, earlier, ratingTarget, hasNotes: notes.titles.length > 0 });
}

async function act(ctx: Ctx, core: HelpdeskCore, q: Asking, found: Found): Promise<boolean> {
  const { verdict, way, settings, ratingTarget } = found;
  const server = serverName(found.state);
  const quiet = q.inHelp && !q.addressed;
  switch (verdict.kind) {
    case "thanks": await followUp(ctx, core, q, ratingTarget!, way, 1); return true;
    case "unhappy": await followUp(ctx, core, q, ratingTarget!, way, -1); return true;
    case "chat":
      // Not a question: a greeting when addressed (unless a chat module answers those), else nothing.
      if (q.private || (q.addressed && !CHAT_MODULE)) await say(ctx, core, q, fillTemplate(COPY.greeting, { name: escapeMarkdown(q.user.name), server }));
      return false;
    case "answer": await answer(ctx, core, q, found); return true;
    case "staff":
      // Only the staff can do it: offered to them; quiet in a help channel when there's no way to reach them.
      if ((!quiet || hasWay(way)) && (await goAhead(core, q))) {
        await record(ctx, core, q, way, { status: "staff", text: `${COPY.onlyStaff} ${hasWay(way) ? COPY.onlyStaffButton : COPY.askAStaffMember}`, counts: { asked: 1 } });
      }
      return true;
    case "offtopic":
      if (!quiet) await say(ctx, core, q, fillTemplate(COPY.offTopic, { server }));
      return true;
    default: await unknown(ctx, core, q, found); return true;
  }
}

const serverName = (state: State) => state.server_name || COPY.thisServer;

/**
 * Whether it may reply now: 15 s between one person's questions in a help channel. Asked directly (a mention, its
 * name, a reply, `faq ask`) it always answers; their answers and checks a day bound the cost.
 */
async function goAhead(core: HelpdeskCore, q: Asking): Promise<boolean> {
  return q.addressed || (await core.cooldown(q.guild, q.user.id, "ask", LIMITS.cooldownMs)) === 0;
}

/** A reply to the question (privately for `faq ask`): its id ("" for a private one), or null when Discord refused (shown in /settings). */
async function say(ctx: Ctx, core: HelpdeskCore, q: Asking, message: string | ContentMessage): Promise<string | null> {
  const content = typeof message === "string" ? { content: fitText(message, 2_000) } : message;
  try {
    if (!q.edit) return (await ctx.reply({ ...content, ...(q.private ? { ephemeral: true } : {}) })).id ?? "";
    q.edit.shown = await replacePlaceholder(ctx, q.channel, q.edit.row.answer_id, { components: [], ...content });
    q.edit.row.answer_id = q.edit.shown; // Also the target for K2 if this last attempt rolls back.
    return q.edit.shown;
  } catch (error) {
    if (discordBusy(error)) {
      if (!q.edit) throw error;
      q.edit.deferred = { components: [], ...content };
      return q.edit.row.answer_id;
    }
    await core.problem(q.guild, "answer", `I can't post in ${channelMention(q.channel)}. ${errorText(error)}`);
    return null;
  }
}

interface Reply {
  status: string; counts?: DayCounts; notes?: number[]; best?: number; bestConf?: number;
  /** The reply's text ("" posts nothing); `message` builds the reply from the row's id instead (a note's buttons). */
  text?: string; mode?: string; message?: (id: number) => ContentMessage;
}

/**
 * A question's row and its reply, with Ask the staff when the server has a way (`faq ask`'s are mode "private"). Its
 * id comes first, so the reply's buttons can name it and the row is written once, with the reply's id.
 */
async function record(ctx: Ctx, core: HelpdeskCore, q: Asking, way: Way, reply: Reply): Promise<{ id: number; answerId: string }> {
  const id = q.edit?.row.id ?? await nextQuestionId(ctx, q.guild);
  const mode = reply.mode ?? (reply.text ? "reply" : "");
  const row = staffRow(id, way);
  const answerId = !reply.text ? ""
    : (await say(ctx, core, q, reply.message && !q.private ? reply.message(id) : { content: fitText(reply.text, 2_000), ...(row ? { components: [row] } : {}) })) ?? "";
  if (q.edit) {
    q.edit.recordedStatus = reply.status;
    await updateQuestion(ctx, q.guild, id, {
      status: reply.status, mode, notes: JSON.stringify(reply.notes ?? []), best: reply.best ?? 0, prompt: "",
      best_conf: reply.bestConf ?? 0, answer: reply.text ?? "", answer_id: answerId,
      ...(q.edit.row.reply_to !== null ? { reply_to: q.edit.row.reply_to } : {}),
    });
  } else await addQuestion(ctx, q.guild, id, {
    user: q.user, channel: q.channel, message: q.private ? "" : q.sourceId, replyTo: q.replyTo, text: q.text, norm: normalize(q.text), status: reply.status,
    mode: q.private && mode ? "private" : mode, quiet: q.inHelp && !q.addressed, notes: reply.notes, answer: reply.text,
    best: reply.best, bestConf: reply.bestConf, answerId,
  });
  for (const [column, count] of Object.entries(reply.counts ?? {}) as Array<[keyof DayCounts, number]>) q.tally[column] = (q.tally[column] ?? 0) + count;
  return { id, answerId };
}

/** The check didn't run because the AI service is busy: true when the asker was told so (nobody is in a help channel). */
async function busy(ctx: Ctx, core: HelpdeskCore, q: Asking): Promise<boolean> {
  const quiet = q.inHelp && !q.addressed;
  if (!quiet) await say(ctx, core, q, COPY.answeringMany);
  return !quiet;
}

/** Past `perPerson` answers today: told once a day (`faq ask` every time), then silence. */
async function limitReached(ctx: Ctx, core: HelpdeskCore, q: Asking, way: Way, told: boolean): Promise<void> {
  if (!q.private && told) return;
  await markTold(ctx, q.guild, q.user.id);
  await record(ctx, core, q, way, { status: "limited", text: hasWay(way) ? `${COPY.limit} ${COPY.limitButton}` : COPY.limit });
}

/** A follow-up that says thanks (✅, rated helped) or that the answer didn't help (rated, and the staff offered). */
async function followUp(ctx: Ctx, core: HelpdeskCore, q: Asking, earlier: Question, way: Way, value: 1 | -1): Promise<void> {
  await refreshAnswer(ctx, q.guild, await rate(ctx, q.guild, earlier, value), way, q.edit ? core : undefined);
  if (value === 1 && !q.private) {
    await ctx.discord.react("✅", q.sourceId, q.channel).catch(q.edit
      ? error => console.warn(`[helpdesk] no ✅: ${errorText(error)}`) : unlessBusy("no ✅"));
    return;
  }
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
  // A private answer streams into the command's reply, so nothing may reply first; else the placeholder, then its turn.
  const { id, answerId } = await record(ctx, core, q, way, {
    status: "answering", mode: verdict.mode, notes: ids, counts: { asked: 1 }, text: q.private ? "" : COPY.looking, message: () => ({ content: COPY.looking }),
    ...(verdict.full ? { best: verdict.best!.id, bestConf: verdict.bestConf } : {}),
  });
  // The placeholder was refused (shown in /settings): no turn to write into it.
  if (!q.private && !answerId && !q.edit?.deferred) return updateQuestion(ctx, q.guild, id, { status: "unknown", mode: "" });
  const row = { id, user_id: q.user.id, user_name: q.user.name, status: "answering" };
  const key = q.edit?.key ?? agentKey(q.guild, q.sourceId, q.private ? "interaction" : "message");
  const sent = await sendTurn(ctx, core, q.guild, row, {
    key, text, images: q.images, parent: q.parent, earlierId: earlier?.id ?? 0, earlierEdits: earlier?.edits,
    replyTo: earlier && q.replyTo === earlier.answer_id ? q.replyTo : undefined,
  }, q.private);
  if (q.edit?.deferred && (sent === "sent" || sent === "waiting")) {
    await core.timers.set({ guild: q.guild, kind: "show", key: turnTimerKey(id, key), when: 30_000, data: { looking: key } });
    return;
  }
  if (sent === "sent") return;
  if (q.private) {
    if (sent === "keysFull") {
      const reply = await fallback(ctx, core, q.guild, id, sent);
      await say(ctx, core, q, reply ?? COPY.answeringMany);
      return;
    }
    const said = sent === "budget" ? `${COPY.aiPaused} ${staffEnding(way)}` : COPY.answeringMany;
    await updateQuestion(ctx, q.guild, id, { status: "unsure", answer: said });
    return void (await say(ctx, core, q, said));
  }
  // The note about the line is only a nicety: Discord too busy for it must not undo the question and its placeholder.
  if (sent === "waiting") {
    if (q.edit) await showLooking(ctx, core, q.guild, q.edit.row, key, COPY.lookingQueued);
    else await ctx.discord.edit(answerId, COPY.lookingQueued, q.channel).catch(error => console.warn(`[helpdesk] placeholder not edited: ${errorText(error)}`));
  } else await fallback(ctx, core, q.guild, id, sent);
}

/** Nothing in the notes: "I don't know" when addressed (quiet in a help channel, as set), and on the unanswered list. */
async function unknown(ctx: Ctx, core: HelpdeskCore, q: Asking, found: Found): Promise<void> {
  const { settings, way } = found;
  const quiet = q.inHelp && !q.addressed && settings.whenUnknown === "quiet";
  const text = found.hasNotes ? `${COPY.unknown} ${staffEnding(way)}\n${COPY.savedForStaff}` : COPY.noNotes;
  const speak = !quiet && (await goAhead(core, q));
  const { id } = await record(ctx, core, q, way, { status: "unknown", text: speak ? text : "", counts: { asked: 1, unknown: 1 } });
  if (settings.unknownToStaff === "each") await postCard(ctx, core, q.guild, id, "unanswered", settings);
}

/**
/**
 * No check could run (the AI paused, busy or down): a note as written when the words match it clearly, or "I can't
 * answer right now." In a help channel, with no check to tell questions from chat, only a message with a "?" goes on
 * the unanswered list.
 */
async function withoutAi(ctx: Ctx, core: HelpdeskCore, q: Asking, way: Way): Promise<boolean> {
  const match = strongMatch(await search(ctx, q.guild, q.text, 2));
  const note = match ? await getNote(ctx, q.guild, match.id) : null;
  if (note) {
    await quote(ctx, core, q, note, way);
    return true;
  }
  const quiet = q.inHelp && !q.addressed;
  if (quiet && !q.text.includes("?")) return false;
  await record(ctx, core, q, way, { status: "unknown", text: quiet ? "" : `${COPY.aiPaused} ${staffEnding(way)}`, counts: { asked: 1, unknown: 1 } });
  return true;
}
