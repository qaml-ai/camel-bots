// A posted answer: a plain message (content and one row), so the placeholder can be edited into it, rebuilt from its
// question's row whenever it changes (rated, passed to the staff). Its buttons: That helped and That didn't help (only
// the asker), and Ask the staff whenever the server has a way to reach them: tickets, or the help requests channel.
import type { Button, ContentMessage, Ctx, InteractionEvent, MessageDeletedEvent, Row } from "camel-bots";
import { escapeMarkdown, fillTemplate, fitText, idParts, privately } from "../core/index.ts";
import { COPY, LIMITS, ROLE_PINGS, TICKETS_TYPE } from "./config.ts";
import type { HelpdeskCore, HelpdeskSettings } from "./settings.ts";
import { aiPending, bumpDay, bumpNotes, cancelTurnTimers, discordBusy, dropFinishedDeletion, erasedLine, forgetQuestion, getQuestion, idList, notesById, readState, replyBlock,
  unlessBusy, updateQuestion, type Note, type Question, type QuestionChange, type State } from "./store.ts";
import { learnWords } from "./words.ts";
import { erasedCardState, postCard, redrawErasedCards } from "./staff.ts";
import { eraseReply } from "./agent.ts";

/** How a member reaches the staff here: a ticket (the tickets module and TICKETS_TYPE), or the help requests channel. */
export interface Way { tickets: boolean; channel: string | null }

export function staffWay(core: HelpdeskCore, settings: HelpdeskSettings, state: State | null): Way {
  // A channel core.post stopped posting in counts as none, so answers stop offering it.
  const channel = settings.staffChannel && settings.staffChannel !== state?.staff_down ? settings.staffChannel : null;
  return { tickets: TICKETS_TYPE !== null && core.module("tickets") !== null, channel };
}

export const hasWay = (way: Way) => way.tickets || way.channel !== null;
/** "The staff can help you." with a way to them, else "Please ask a staff member." */
export const staffEnding = (way: Way) => (hasWay(way) ? COPY.staffCanHelp : COPY.askAStaffMember);

const button = (customId: string, label: string, emoji: string, style: Button["style"] = "secondary"): Button => ({ type: "button", customId, label, emoji, style });
const staffButton = (question: number) => button(`helpdesk:staff:${question}`, COPY.askStaff, "🙋", "primary");
export const staffRow = (question: number, way: Way): Row | null => (hasWay(way) ? { type: "row", components: [staffButton(question)] } : null);

/** What an answer message is made of: its question's row, or the parts of one. */
export type Answered = Pick<Question, "id" | "mode" | "answer" | "rating" | "handed_at" | "staff_answer" | "user_name">;
export const isAnswer = (mode: string) => mode === "notes" || mode === "general" || mode === "quote";
export const messageLink = (guild: string, channel: string, message: string) => `https://discord.com/channels/${guild}/${channel}/${message}`;

/** With ROLE_PINGS on (the platform then pings any role a message mentions), a role mention in text the bot repeats is replaced, so only the Ping a role mention pings. */
export const withoutRoleMentions = (text: string) => (ROLE_PINGS ? text.replace(/<@&\d+>/g, COPY.roleRemoved) : text);
/** A member's words, repeated by the bot: nobody they mention is pinged. */
export const unmentioned = (text: string) => withoutRoleMentions(text.replace(/<@!?\d+>/g, COPY.memberRemoved));

/** "From the notes." and the notes used (3 at most): one imported from a channel links to its message, one added by hand is its title. */
function sourcesLine(guild: string, notes: readonly Note[]): string {
  const titles = notes.slice(0, 3).map(note => (note.source_message ? `[${escapeMarkdown(note.title)}](${messageLink(guild, note.source_channel, note.source_message)})` : escapeMarkdown(note.title)));
  return fillTemplate(COPY.sources, { titles: titles.join(" · ") });
}

export function answerMessage(guild: string, row: Answered, used: readonly Note[], way: Way): ContentMessage {
  const name = escapeMarkdown(row.user_name);
  const footer = row.mode === "notes" ? sourcesLine(guild, used) : row.mode === "general" ? COPY.general : row.mode === "quote" ? COPY.quoted : null;
  const lines = footer ? [row.answer, footer] : [row.answer];
  if (row.rating) lines.push(fillTemplate(row.rating === 1 ? COPY.helpedLine : COPY.unhelpedLine, { name }));
  if (row.handed_at) lines.push(COPY.passedLine);
  const staff = replyBlock(row);
  if (staff) lines.push("", staff);
  const buttons: Button[] = isAnswer(row.mode) && !row.rating
    ? [button(`helpdesk:helped:${row.id}`, COPY.helped, "👍"), button(`helpdesk:unhelped:${row.id}`, COPY.unhelped, "👎")] : [];
  if (hasWay(way) && !row.handed_at && row.rating !== 1) buttons.push(staffButton(row.id));
  return { content: fitText(lines.join("\n"), 2_000), components: buttons.length ? [{ type: "row", components: buttons }] : [] };
}

/** Edit a question's posted answer to show its row now (rated, passed on): whether it was edited. Nothing when it's gone. */
export async function refreshAnswer(ctx: Ctx, guild: string, row: Question, way: Way, retryRating?: HelpdeskCore): Promise<boolean> {
  if (!row.answer_id || row.mode === "private" || erasedLine(row)) return false;
  const message = answerMessage(guild, row, await notesById(ctx, guild, idList(row.notes)), way);
  return ctx.discord.edit(row.answer_id, message, row.channel_id).then(() => true, async error => {
    if (retryRating && discordBusy(error)) await retryRating.timers.set({ guild, kind: "rating", key: String(row.id), when: 30_000 });
    else unlessBusy(`answer ${row.answer_id} not edited`)(error);
    return false;
  });
}

/** Rate an answer once: its notes get a 👍 or 👎, and a 👍 teaches them the question's words. The row as it is now. */
export async function rate(ctx: Ctx, guild: string, row: Question, value: 1 | -1): Promise<Question> {
  if (row.rating) return row;
  const used = idList(row.notes);
  await updateQuestion(ctx, guild, row.id, { rating: value });
  await bumpNotes(ctx, guild, used, value === 1 ? "helpful" : "unhelpful");
  await bumpDay(ctx, guild, value === 1 ? { helpful: 1 } : { unhelpful: 1 });
  if (value === 1) await learnWords(ctx, guild, used, row.text);
  return { ...row, rating: value };
}

/** That helped (`helpdesk:helped:<question>`), That didn't help (`unhelped`), or Ask the staff (`staff`). */
export async function answerClick(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const [action, id] = idParts(event.customId);
  const row = await getQuestion(ctx, guild, Number(id));
  const say = (text: string) => ctx.reply(privately(text));
  if (!row || (action !== "staff" && !isAnswer(row.mode))) return void (await say(COPY.gone));
  if (row.user_id !== event.user.id) return void (await say(fillTemplate(action === "staff" ? COPY.onlyAskerPasses : COPY.onlyAskerRates, { name: row.user_name })));
  const settings = await core.settings(guild);
  const way = staffWay(core, settings, await readState(ctx, guild));
  // The answer itself is edited, wherever the button was (Ask the staff is on the "Sorry…" follow-up too).
  if (action !== "staff") {
    const rated = await rate(ctx, guild, row, action === "helped" ? 1 : -1);
    await refreshAnswer(ctx, guild, rated, way);
    return void (await say(rated.rating === 1 ? COPY.thanks : hasWay(way) ? COPY.sorry : COPY.sorryNoStaff));
  }
  if (row.handed_at) return void (await say(COPY.alreadyPassed));
  const passed = await passToStaff(ctx, core, guild, row, settings, way);
  if (passed === "none") return void (await say(COPY.noHelpRequests));
  if (passed === "ticket") {
    // The tickets module's own button, without its form: the question is the ticket's first text (tickets reads handoffFor).
    return void (await ctx.reply({
      content: COPY.ticketCard, ephemeral: true,
      components: [{ type: "row", components: [button(`tickets:open:${TICKETS_TYPE}`, COPY.openTicket, "🎫", "primary")] }],
    }));
  }
  await refreshAnswer(ctx, guild, { ...row, handed_at: Date.now() }, way);
  await say(COPY.passed);
}

/**
 * A ticket opened: the question its opener passed on (Ask the staff, `handoff_at`) in the last 15 minutes is handed to
 * the staff now, and its answer says so. Pressing Ask the staff and never opening the ticket hands nothing over.
 */
export async function ticketOpened(guild: string, opener: string, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const [row] = await ctx.sql.query<Question>(
    "select * from helpdesk_questions where guild_id = ? and user_id = ? and handoff_at > ? and handed_at = 0 order by handoff_at desc limit 1",
    guild, opener, Date.now() - LIMITS.handoffMs);
  if (!row) return;
  await updateQuestion(ctx, guild, row.id, { status: "handed", handed_at: Date.now() });
  await bumpDay(ctx, guild, { handed: 1 });
  // The answer's own note, best effort: the question is handed over whatever Discord says to the edit.
  await refreshAnswer(ctx, guild, { ...row, handed_at: Date.now() }, staffWay(core, await core.settings(guild), await readState(ctx, guild))).catch(() => undefined);
}

/**
 * Pass a question to the staff: a ticket when the bot has tickets (handed once it opens), else a help request (posted
 * now, or in a moment when Discord is busy). "none": no way to them, or the channel refused it.
 */
export async function passToStaff(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, settings: HelpdeskSettings, way: Way): Promise<"ticket" | "posted" | "none"> {
  if (way.tickets) {
    await updateQuestion(ctx, guild, row.id, { handoff_at: Date.now() });
    return "ticket";
  }
  if (!way.channel) return "none";
  // Written first: a click Discord retries finds it passed already.
  await updateQuestion(ctx, guild, row.id, { status: "handed", handed_at: Date.now() });
  if ((await postCard(ctx, core, guild, row.id, "request", settings)) === "refused") {
    await updateQuestion(ctx, guild, row.id, { status: row.status, handed_at: 0 });
    return "none";
  }
  await bumpDay(ctx, guild, { handed: 1 });
  return "posted";
}

// A corrected verdict waiting for Discord has either a recorded answer (no timer data) or a fixed reply in notice.
const CANCEL_DEFERRED_REPLY = `delete from core_timers where module = 'helpdesk' and guild = ? and kind = 'show' and key = ?
  and (json_extract(data, '$') is null or json_type(data, '$.notice') = 'object')`;

/** Erase a member's words, including a queued prompt. An in-flight turn then has no question left to answer. */
export async function eraseQuestion(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, removal: boolean | "empty edit", replyGone = false): Promise<void> {
  if (row.prompt === "deleted" && !row.answer) return;
  const deleted = Boolean(removal) || row.prompt === "deleted";
  if (removal === "empty edit" && row.changed_reply) return;
  const turnPending = aiPending(row);
  const replyPending = turnPending || (row.edits > 0 && (await ctx.sql.exec(CANCEL_DEFERRED_REPLY, guild, String(row.id))).changes > 0);
  // The changed-message notice can be removed later without making it a rating target.
  let reply = deleted || replyPending ? row.answer_id || row.changed_reply : "";
  if (deleted && !reply && row.prompt === "edited") {
    // Deletion also removes a notice that Discord was still too busy to show.
    const [notice] = await ctx.sql.query<{ message: string }>(`select json_extract(data, '$.message') as message
      from core_timers where module = 'helpdesk' and guild = ? and kind = 'show' and key = ? and json_extract(data, '$.changed') = 1`,
      guild, String(row.id));
    if (notice) {
      if (removal === "empty edit") return;
      reply = notice.message;
      await core.timers.cancel({ guild, kind: "show", key: String(row.id) });
    }
  }
  const change: QuestionChange = { text: "", norm: "", answer: "", prompt: deleted ? "deleted" : "edited",
    reply_to: "", changed_reply: deleted || replyPending ? "" : row.changed_reply, card_state: erasedCardState(row),
    ...(deleted || replyPending ? { answer_id: "" } : {}), ...(turnPending ? { status: "unknown" } : {}) };
  await updateQuestion(ctx, guild, row.id, change);
  await forgetQuestion(ctx, core, guild, row);
  if (turnPending) await cancelTurnTimers(ctx, guild, row);
  const erased = { ...row, ...change };
  await redrawErasedCards(ctx, core, guild, erased);
  if (deleted) await dropFinishedDeletion(ctx, guild, erased, (await core.settings(guild)).helpChannels);
  if (reply && !replyGone) {
    await eraseReply(ctx, core, guild, { ...row, answer_id: reply }, replyPending && !deleted);
  }
}

/** A deleted answer still counts as a 👎 for the notes it used. */
export async function questionsDeleted(event: MessageDeletedEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const messages = event.messages?.filter(Boolean);
  if (!messages?.length) return;
  const ids = JSON.stringify(messages);
  const rows = await ctx.sql.query<Question>(
    "select * from helpdesk_questions where guild_id = ? and channel_id = ? and (message_id in (select value from json_each(?)) or answer_id in (select value from json_each(?)))",
    event.guild, event.channel, ids, ids);
  for (const row of rows) {
    if (messages.includes(row.message_id)) {
      await eraseQuestion(ctx, core, event.guild, row, true, messages.includes(row.answer_id || row.changed_reply));
    } else if (row.edits && aiPending(row)) {
      // Only the corrected question's placeholder was removed. Deliver its answer in a new message.
      await updateQuestion(ctx, event.guild, row.id, { answer_id: "" });
    } else if (row.mode) {
      await updateQuestion(ctx, event.guild, row.id, { status: "removed" });
      if (isAnswer(row.mode) && row.rating !== -1) await bumpNotes(ctx, event.guild, idList(row.notes), "unhelpful");
    }
  }
}
