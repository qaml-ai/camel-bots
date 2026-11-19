// Notes: what the help desk answers from. Saving one (the form, an import, a staff answer, the starter notes) keeps its
// word index and the server's note count and size up to date. Staff see, replace and remove them with `faq notes`.
import type { Ctx, InteractionEvent, Message } from "camel-bots";
import { card, fillTemplate, fitText, idParts, isBusy, privately, userMention } from "../core/index.ts";
import { ADDRESSED_ONLY, COPY, LIMITS, STARTER_NOTES } from "./config.ts";
import type { HelpdeskCore } from "./settings.ts";
import { askedPrivately, closeSameWording, getNote, readState, refreshCounts, unlessBusy, type Question, type State } from "./store.ts";
import { indexNote } from "./words.ts";
import { named, notesCard, noteView } from "./views.ts";
import { armWeekly, quoted, refuse, type Actor, type Result } from "./staff.ts";
import { parseFile } from "./importer.ts";

export interface NoteInput {
  title: string; body: string; also?: string;
  /** staff, import, file, setup, tickets. */
  source: string;
  channel?: string; message?: string; file?: string; author?: { id: string; name: string };
}

/** How long a server's name is kept before it is read again. */
const NAME_KEPT_MS = 86_400_000;

/** A note's words as they are stored (an import compares these, not the text it read). */
export const clean = (note: { title: string; body: string; also?: string }) =>
  ({ title: fitText(note.title.replace(/\s+/g, " ").trim(), 100), body: fitText(note.body.trim(), LIMITS.noteChars), also: fitText((note.also ?? "").trim(), 300) });

/**
 * Save a new note: its id, or null at the server's cap (LIMITS.notes). The server's state row must exist. Three platform
 * calls (the count and size are added to in the first), since an import makes up to 250 of them in one run.
 */
export async function saveNote(ctx: Ctx, guild: string, note: NoteInput): Promise<number | null> {
  const words = clean(note);
  const [next] = await ctx.sql.query<{ id: number }>(
    "update helpdesk_state set next_note = next_note + 1, notes = notes + 1, chars = chars + ? where guild_id = ? and notes < ? returning next_note - 1 as id",
    words.title.length + words.body.length + words.also.length, guild, LIMITS.notes);
  if (!next) return null;
  await ctx.sql.exec(
    `insert into helpdesk_notes (guild_id, id, title, body, also, source, source_channel, source_message, source_file, author_id, author_name, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    guild, next.id, words.title, words.body, words.also, note.source, note.channel ?? "", note.message ?? "", note.file ?? "",
    note.author?.id ?? "", note.author?.name ?? "", Date.now(), Date.now());
  await indexNote(ctx, guild, next.id, words, true);
  return next.id;
}

/** Change a note's words. One that came from a channel stops following its message when `detach`. */
export async function changeNote(ctx: Ctx, guild: string, id: number, note: { title: string; body: string; also: string }, detach: boolean): Promise<void> {
  const words = clean(note);
  await ctx.sql.exec(
    `update helpdesk_notes set title = ?, body = ?, also = ?, updated_at = ?, source = case when ? then 'staff' else source end,
     source_message = case when ? then '' else source_message end where guild_id = ? and id = ?`,
    words.title, words.body, words.also, Date.now(), detach, detach, guild, id);
  await indexNote(ctx, guild, id, words);
  await refreshCounts(ctx, guild);
}

export async function removeNotes(ctx: Ctx, guild: string, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  await ctx.sql.exec("delete from helpdesk_notes where guild_id = ? and id in (select value from json_each(?))", guild, JSON.stringify(ids));
  await ctx.sql.exec("delete from helpdesk_terms where guild_id = ? and note_id in (select value from json_each(?))", guild, JSON.stringify(ids));
  await refreshCounts(ctx, guild);
}

/**
 * The server's state row, made the first time the help desk is used there: the starter notes (config.ts) and a FAQ
 * typed into tickets go in once, the weekly summary is armed, and the server's name is kept (read again daily).
 */
export async function ensureState(ctx: Ctx, core: HelpdeskCore, guild: string): Promise<State> {
  const state = await readState(ctx, guild);
  if (state?.seeded && state.name_at > Date.now() - NAME_KEPT_MS) return state;
  if (!state?.seeded) {
    // A server first used later in a day the AI allowance ran out is paused too (the allowance is the bot's: `ai_off`).
    await ctx.sql.exec(
      "insert into helpdesk_state (guild_id, seeded, ai_off) values (?, 1, coalesce((select max(ai_off) from helpdesk_state), '')) on conflict (guild_id) do update set seeded = 1", guild);
    for (const note of STARTER_NOTES) await saveNote(ctx, guild, { ...note, source: "setup" });
    // A bot that had tickets first: its typed FAQ becomes notes, so the server keeps one FAQ.
    const tickets = core.module("tickets");
    // Discord or camel saying wait undoes the seeding (it is all one event), so it is done again next time.
    const typed = typeof tickets?.faqText === "function" ? await tickets.faqText(guild).catch(error => { if (isBusy(error)) throw error; return ""; }) : "";
    for (const note of typed ? parseFile(typed) : []) await saveNote(ctx, guild, { ...note, source: "tickets" });
    await armWeekly(core, guild);
  }
  // A name it couldn't read stays as it was, and is read again in 5 minutes (it is kept a day when read).
  const name = await ctx.discord.getServer(guild).then(server => server.name, () => null);
  const readAt = name === null ? Date.now() - NAME_KEPT_MS + 5 * 60_000 : Date.now();
  await ctx.sql.exec("update helpdesk_state set server_name = ?, name_at = ? where guild_id = ?", name ?? state?.server_name ?? "", readAt, guild);
  return (await readState(ctx, guild))!;
}

/** The first tip that applies while something basic is missing, else "". */
export async function tipFor(ctx: Ctx, core: HelpdeskCore, guild: string): Promise<string> {
  const settings = await core.settings(guild);
  if (!(await readState(ctx, guild))?.notes) return named(core, COPY.tipNotes);
  if (!settings.staffChannel) return COPY.tipStaffChannel;
  return ADDRESSED_ONLY || settings.helpChannels.length ? "" : COPY.tipHelpChannel;
}

const reply = (ctx: Ctx, text: string) => ctx.reply(privately(text));

/** Add staff notes in order, stopping at the cap. */
export async function addNotes(ctx: Ctx, core: HelpdeskCore, guild: string, actor: Actor, notes: Array<{ title: string; body: string; also: string }>): Promise<Result<{ saved: number; titles: string[]; full: boolean }>> {
  await ensureState(ctx, core, guild);
  const titles: string[] = [];
  let full = false;
  for (const note of notes) {
    if ((await saveNote(ctx, guild, { ...note, source: "staff", author: actor })) === null) { full = true; break; }
    titles.push(clean(note).title);
  }
  if (!titles.length && full) return refuse("cap", named(core, COPY.noteCap));
  return { ok: true, text: titles.length ? fillTemplate(COPY.noteSaved, { title: titles[0]! }) : "", saved: titles.length, titles, full };
}

/** Replace a note; an imported note stops following its message. */
export async function editNote(ctx: Ctx, core: HelpdeskCore, guild: string, id: number, note: { title: string; body: string; also: string }): Promise<Result<{ title: string }>> {
  await ensureState(ctx, core, guild);
  const old = await getNote(ctx, guild, id);
  if (!old) return refuse("gone", COPY.noteGone);
  await changeNote(ctx, guild, old.id, note, old.source === "import");
  const title = clean(note).title;
  return { ok: true, text: fillTemplate(COPY.noteSaved, { title }), title };
}

/** Remove a note and its word index. */
export async function deleteNote(ctx: Ctx, guild: string, id: number): Promise<Result<{ title: string }>> {
  const note = await getNote(ctx, guild, id);
  if (!note) return refuse("gone", COPY.noteGone);
  await removeNotes(ctx, guild, [note.id]);
  return { ok: true, text: fillTemplate(COPY.removed, { title: note.title }), title: note.title };
}

/** `faq note`'s form, sent (its customId is the command's name), or Replace's (`helpdesk:replace:<id>`). */
export async function noteFormSent(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const note = { title: event.fields?.title ?? "", body: event.fields?.body ?? "", also: event.fields?.also ?? "" };
  if (!note.title.trim() || !note.body.trim()) return;
  const [action, id] = idParts(event.customId);
  const result = action === "replace" ? await editNote(ctx, core, guild, Number(id), note) : await addNotes(ctx, core, guild, event.user, [note]);
  if (!result.ok) return void (await reply(ctx, result.text));
  const tip = await tipFor(ctx, core, guild);
  await reply(ctx, `${result.text}${tip ? `\n${tip}` : ""}`);
}

/** `faq notes`, then its pages (`helpdesk:notes:<page>`), a note picked, Remove and its confirm, Keep it. */
export async function notesCommand(guild: string, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  await ensureState(ctx, core, guild);
  await ctx.reply(await notesCard(ctx, core, guild, 0, await tipFor(ctx, core, guild)));
}

export async function notesClick(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const [action = "", value] = idParts(event.customId);
  const edit = async (message: Message) => { if (event.message) await ctx.discord.edit(event.message.id, message); };
  if (action === "notes") return edit(await notesCard(ctx, core, guild, Number(value) || 0, ""));
  if (action === "remove-yes") {
    const result = await deleteNote(ctx, guild, Number(value));
    if (!result.ok) return void (await reply(ctx, result.text));
    return edit(card({ text: result.text }));
  }
  const note = await getNote(ctx, guild, Number(action === "pick" ? event.values?.[0] : value));
  if (!note) return void (await reply(ctx, COPY.noteGone));
  if (action === "pick") return void (await ctx.reply({ ...noteView(note), ephemeral: true }));
  if (action === "keep") return edit(noteView(note));
  if (action === "remove") {
    return edit(card({ text: fillTemplate(COPY.removeAsk, { title: note.title }), rows: [{ type: "row", components: [
      { type: "button", customId: `helpdesk:remove-yes:${note.id}`, label: COPY.removeIt, style: "danger" },
      { type: "button", customId: `helpdesk:keep:${note.id}`, label: COPY.keepIt, style: "secondary" },
    ] }] }));
  }
}

/**
 * Teach an answer: optionally save a note, close the same questions and, within 7 days, tell the person in their channel.
 * A question asked privately is never told, and its words never go in a note: its note is saved only under a title the
 * staff wrote (the card's form for it asks for one; the page's switch starts off), else nothing is done.
 */
export async function teachQuestion(
  ctx: Ctx, core: HelpdeskCore, guild: string, actor: Actor, row: Question,
  work: { answer: string; title?: string; tell?: boolean; save?: boolean },
): Promise<Result<{ saved: boolean; told: boolean; title: string; same: number }>> {
  const answer = work.answer.trim();
  if (!answer) return refuse("nothing", "");
  const secret = askedPrivately(row);
  if (secret && work.save === false) return refuse("unsaved", COPY.privateUnsaved);
  const title = clean({ title: work.title?.trim() || (secret ? "" : row.text), body: "" }).title;
  if (secret && !title) return refuse("untitled", COPY.privateUntitled);
  await ensureState(ctx, core, guild);
  const saved = work.save !== false;
  if (saved && (await saveNote(ctx, guild, { title, body: answer, also: secret ? "" : row.text, source: "staff", author: actor })) === null) {
    return refuse("cap", named(core, COPY.noteCap));
  }
  const same = await closeSameWording(ctx, guild, row.norm, "answered", (await core.settings(guild)).helpChannels);
  let told = false;
  if (work.tell !== false && Date.now() - row.asked_at < LIMITS.tellMs && !secret && row.channel_id && row.user_id) {
    const text = `${fillTemplate(COPY.staffAdded, { member: userMention(row.user_id) })}\n${quoted(fitText(row.text, 500))}\n${answer}`;
    told = await ctx.discord.send(row.channel_id, fitText(text, 2_000)).then(() => true, error => {
      unlessBusy(`couldn't tell ${row.user_id}`)(error);
      return false;
    });
  }
  return { ok: true, text: saved ? fillTemplate(COPY.noteSaved, { title }) : "", saved, told, title, same };
}

/** Teach's "Save it as a note": only the private question's form asks (unticked to start); the other always saves. */
export const saveTicked = (event: InteractionEvent) => (event.modal === "helpdesk-teach-private" ? event.checked?.save === true : true);

/** The card's or unanswered list's Teach form: say what happened, and whether it saved a note. */
export async function teach(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore, row: Question): Promise<boolean> {
  const result = await teachQuestion(ctx, core, event.guild!, event.user, row, {
    answer: event.fields?.answer ?? "", title: event.fields?.title, tell: event.checked?.tell, save: saveTicked(event),
  });
  if (result.text) await reply(ctx, result.text);
  return result.ok && result.saved;
}
