// A posted answer: a plain message (content and one row), so the placeholder can be edited into it, rebuilt from its
// question's row whenever it changes (rated, passed to the staff). Its buttons: That helped and That didn't help (only
// the asker), and Ask the staff whenever the server has a way to reach them: tickets, or the help requests channel.
import type { ContentMessage, Ctx, InteractionEvent, MessageDeletedEvent, Row } from "camel-bots";
import { escapeMarkdown, fillTemplate, fitText, idParts, privately } from "../core/index.ts";
import { COPY, TICKETS_TYPE } from "./config.ts";
import type { HelpdeskCore, HelpdeskSettings } from "./settings.ts";
import { bumpDay, bumpNotes, getQuestion, idList, notesById, readState, updateQuestion, type Note, type Question, type State } from "./store.ts";
import { learnWords } from "./words.ts";
import { postCard } from "./staff.ts";

/** How a member reaches the staff here: a ticket (the tickets module and TICKETS_TYPE), or the help requests channel. */
export interface Way { tickets: boolean; channel: string | null }

export function staffWay(core: HelpdeskCore, settings: HelpdeskSettings, state: State | null): Way {
  const tickets = TICKETS_TYPE !== null && core.module("tickets") !== null;
  // A channel core.post stopped posting in counts as none, so answers stop offering it.
  const channel = settings.staffChannel && settings.staffChannel !== state?.staff_down ? settings.staffChannel : null;
  return { tickets, channel };
}

export const hasWay = (way: Way) => way.tickets || way.channel !== null;
/** "The staff can help you." with a way to them, else "Please ask a staff member." */
export const staffEnding = (way: Way) => (hasWay(way) ? COPY.staffCanHelp : COPY.askAStaffMember);

export function staffButton(question: number): Row["components"][number] {
  return { type: "button", customId: `helpdesk:staff:${question}`, label: COPY.askStaff, emoji: "🙋", style: "primary" };
}
export const staffRow = (question: number, way: Way): Row | null => (hasWay(way) ? { type: "row", components: [staffButton(question)] } : null);

/** What an answer message is made of: its question's row, or the parts of one. */
export type Answered = Pick<Question, "id" | "mode" | "answer" | "rating" | "handed_at" | "staff_answer" | "user_name">;
export const isAnswer = (mode: string) => mode === "notes" || mode === "general" || mode === "quote";

/** A link to a message in Discord. */
export const messageLink = (guild: string, channel: string, message: string) => `https://discord.com/channels/${guild}/${channel}/${message}`;

/** "From the notes." and the notes used: one imported from a channel links to its message, one added by hand is its title. */
export function sourcesLine(guild: string, notes: readonly Note[]): string {
  const titles = notes.map(note => {
    const title = escapeMarkdown(note.title);
    return note.source_message && note.source_channel ? `[${title}](${messageLink(guild, note.source_channel, note.source_message)})` : title;
  });
  return fillTemplate(COPY.sources, { titles: titles.join(" · ") });
}

export function answerMessage(guild: string, row: Answered, used: readonly Note[], way: Way): ContentMessage {
  const name = escapeMarkdown(row.user_name);
  const lines = [row.answer];
  if (row.mode === "notes") lines.push(sourcesLine(guild, used));
  if (row.mode === "general") lines.push(COPY.general);
  if (row.mode === "quote") lines.push(COPY.quoted);
  if (row.rating === 1) lines.push(fillTemplate(COPY.helpedLine, { name }));
  if (row.rating === -1) lines.push(fillTemplate(COPY.unhelpedLine, { name }));
  if (row.handed_at) lines.push(COPY.passedLine);
  if (row.staff_answer) lines.push("", row.staff_answer);
  const buttons: Row["components"] = [];
  if (isAnswer(row.mode) && row.rating === 0) {
    buttons.push({ type: "button", customId: `helpdesk:helped:${row.id}`, label: COPY.helped, emoji: "👍", style: "secondary" });
    buttons.push({ type: "button", customId: `helpdesk:unhelped:${row.id}`, label: COPY.unhelped, emoji: "👎", style: "secondary" });
  }
  if (hasWay(way) && !row.handed_at && row.rating !== 1) buttons.push(staffButton(row.id));
  return { content: fitText(lines.join("\n"), 2_000), components: buttons.length ? [{ type: "row", components: buttons }] : [] };
}

/** Edit a question's posted answer to show its row now (a follow-up rated it). Nothing when it's gone. */
export async function refreshAnswer(ctx: Ctx, guild: string, row: Question, way: Way): Promise<void> {
  if (!row.answer_id || !row.channel_id || row.mode === "private") return;
  const used = await notesById(ctx, guild, idList(row.notes));
  await ctx.discord.edit(row.answer_id, answerMessage(guild, row, used, way), row.channel_id).catch(error => console.warn(`[helpdesk] answer ${row.answer_id} not edited: ${error}`));
}

/**
 * Rate an answer once: the notes it used get a 👍 or 👎, and a 👍 teaches them the question's words. The row as it is
 * now.
 */
export async function rate(ctx: Ctx, guild: string, row: Question, value: 1 | -1): Promise<Question> {
  if (row.rating !== 0) return row;
  const used = idList(row.notes);
  await updateQuestion(ctx, guild, row.id, { rating: value });
  await bumpNotes(ctx, guild, used, value === 1 ? "helpful" : "unhelpful");
  await bumpDay(ctx, guild, value === 1 ? { helpful: 1 } : { unhelpful: 1 });
  if (value === 1) await learnWords(ctx, guild, used, row.text);
  return { ...row, rating: value };
}

/** That helped (`helpdesk:helped:<question>`) or That didn't help (`helpdesk:unhelped:<question>`). */
export async function rateClick(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const [action, id] = idParts(event.customId);
  const row = await getQuestion(ctx, guild, Number(id));
  if (!row || !isAnswer(row.mode)) return void (await ctx.reply(privately(COPY.gone)));
  if (row.user_id !== event.user.id) return void (await ctx.reply(privately(fillTemplate(COPY.onlyAskerRates, { name: row.user_name }))));
  const rated = await rate(ctx, guild, row, action === "helped" ? 1 : -1);
  const way = staffWay(core, await core.settings(guild), await readState(ctx, guild));
  if (event.message) await ctx.discord.edit(event.message.id, answerMessage(guild, rated, await notesById(ctx, guild, idList(rated.notes)), way));
  await ctx.reply(privately(rated.rating === 1 ? COPY.thanks : hasWay(way) ? COPY.sorry : COPY.sorryNoStaff));
}

/** The tickets module's own button, without its form: the question is the ticket's first text (tickets reads handoffFor). */
function ticketCard(): ContentMessage {
  return {
    content: COPY.ticketCard, ephemeral: true,
    components: [{ type: "row", components: [{ type: "button", customId: `tickets:open:${TICKETS_TYPE}`, label: COPY.openTicket, emoji: "🎫", style: "primary" }] }],
  };
}

/**
 * Pass a question to the staff: a ticket when the bot has tickets, else a help request in the help requests channel.
 * What happened: "ticket", "posted", or "none" (no way, or the channel refused it).
 */
export async function passToStaff(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, settings: HelpdeskSettings, way: Way): Promise<"ticket" | "posted" | "none"> {
  if (!way.tickets && !way.channel) return "none";
  const now = Date.now();
  // Written first: a click Discord retries finds it passed already.
  await updateQuestion(ctx, guild, row.id, { status: "handed", handed_at: now });
  if (way.tickets) {
    await bumpDay(ctx, guild, { handed: 1 });
    return "ticket";
  }
  if (await postCard(ctx, core, guild, { ...row, status: "handed", handed_at: now }, "request", settings)) {
    await bumpDay(ctx, guild, { handed: 1 });
    return "posted";
  }
  await updateQuestion(ctx, guild, row.id, { status: row.status, handed_at: 0 });
  return "none";
}

/** Ask the staff (`helpdesk:staff:<question>`), on an answer or a reply that offered them. */
export async function askStaffClick(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const row = await getQuestion(ctx, guild, Number(idParts(event.customId)[1]));
  if (!row) return void (await ctx.reply(privately(COPY.gone)));
  if (row.user_id !== event.user.id) return void (await ctx.reply(privately(fillTemplate(COPY.onlyAskerPasses, { name: row.user_name }))));
  if (row.handed_at) return void (await ctx.reply(privately(COPY.alreadyPassed)));
  const settings = await core.settings(guild);
  const way = staffWay(core, settings, await readState(ctx, guild));
  const passed = await passToStaff(ctx, core, guild, row, settings, way);
  if (passed === "ticket") return void (await ctx.reply(ticketCard()));
  if (passed === "none") return void (await ctx.reply(privately(COPY.noHelpRequests)));
  if (event.message && row.mode !== "private") {
    const shown = { ...row, handed_at: Date.now() };
    await ctx.discord.edit(event.message.id, answerMessage(guild, shown, await notesById(ctx, guild, idList(row.notes)), way));
  }
  await ctx.reply(privately(COPY.passed));
}

/**
 * Messages deleted: a deleted question takes its row and the bot's answer with it; a deleted answer (staff removed
 * it) marks its question removed and counts as a 👎 for the notes it used, so a bad note shows in `faq notes`.
 */
export async function questionsDeleted(event: MessageDeletedEvent, ctx: Ctx): Promise<void> {
  const guild = event.guild;
  const ids = JSON.stringify(event.messages);
  const rows = await ctx.sql.query<Pick<Question, "id" | "message_id" | "answer_id" | "channel_id" | "notes" | "mode" | "rating">>(
    `select id, message_id, answer_id, channel_id, notes, mode, rating from helpdesk_questions
     where guild_id = ? and (message_id in (select value from json_each(?)) or answer_id in (select value from json_each(?)))`, guild, ids, ids);
  for (const row of rows) {
    if (event.messages.includes(row.message_id)) {
      await ctx.sql.exec("delete from helpdesk_questions where guild_id = ? and id = ?", guild, row.id);
      if (row.answer_id && !event.messages.includes(row.answer_id)) await ctx.discord.delete(row.answer_id, row.channel_id).catch(() => undefined);
      continue;
    }
    await updateQuestion(ctx, guild, row.id, { status: "removed" });
    if (isAnswer(row.mode) && row.rating !== -1) await bumpNotes(ctx, guild, idList(row.notes), "unhelpful");
  }
}
