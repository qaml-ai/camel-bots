// Notes: what the help desk answers from. Saving one (the form, an import, a staff answer, the starter notes) keeps its
// word index and the server's note count and size up to date. Staff see, replace and remove them with `faq notes`.
import type { Ctx, InteractionEvent } from "camel-bots";
import { card, fillTemplate, fitText, idParts, privately, userMention } from "../core/index.ts";
import { ADDRESSED_ONLY, COPY, LIMITS, STARTER_NOTES } from "./config.ts";
import type { HelpdeskCore } from "./settings.ts";
import { closeSameWording, countNotes, getNote, readState, refreshCounts, type Question, type State } from "./store.ts";
import { indexNote } from "./words.ts";
import { notesCard, noteView } from "./views.ts";
import { armWeekly, quoted } from "./staff.ts";
import { parseFile } from "./importer.ts";

export interface NoteInput {
  title: string; body: string; also?: string;
  /** staff, import, file, setup, tickets. */
  source: string;
  channel?: string; message?: string; file?: string;
  author?: { id: string; name: string };
}

/** Save a new note: its id, or null at the server's cap (LIMITS.notes). The server's state row must exist. */
export async function saveNote(ctx: Ctx, guild: string, note: NoteInput): Promise<number | null> {
  const [next] = await ctx.sql.query<{ id: number }>(
    "update helpdesk_state set next_note = next_note + 1 where guild_id = ? and notes < ? returning next_note - 1 as id", guild, LIMITS.notes);
  if (!next) return null;
  const now = Date.now();
  const clean = { title: fitText(note.title.trim(), 100), body: fitText(note.body.trim(), LIMITS.noteChars), also: fitText((note.also ?? "").trim(), 300) };
  await ctx.sql.exec(
    `insert into helpdesk_notes (guild_id, id, title, body, also, source, source_channel, source_message, source_file, author_id, author_name, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    guild, next.id, clean.title, clean.body, clean.also, note.source, note.channel ?? "", note.message ?? "", note.file ?? "",
    note.author?.id ?? "", note.author?.name ?? "", now, now);
  await indexNote(ctx, guild, next.id, clean);
  await refreshCounts(ctx, guild);
  return next.id;
}

/** Change a note's words. One that came from a channel stops following its message (`detach`). */
export async function changeNote(ctx: Ctx, guild: string, id: number, note: { title: string; body: string; also: string }, detach: boolean): Promise<void> {
  const clean = { title: fitText(note.title.trim(), 100), body: fitText(note.body.trim(), LIMITS.noteChars), also: fitText(note.also.trim(), 300) };
  await ctx.sql.exec(
    `update helpdesk_notes set title = ?, body = ?, also = ?, updated_at = ?,
     source = case when ? then 'staff' else source end, source_message = case when ? then '' else source_message end where guild_id = ? and id = ?`,
    clean.title, clean.body, clean.also, Date.now(), detach, detach, guild, id);
  await indexNote(ctx, guild, id, clean);
  await refreshCounts(ctx, guild);
}

export async function removeNotes(ctx: Ctx, guild: string, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  const list = JSON.stringify(ids);
  await ctx.sql.exec("delete from helpdesk_notes where guild_id = ? and id in (select value from json_each(?))", guild, list);
  await ctx.sql.exec("delete from helpdesk_terms where guild_id = ? and note_id in (select value from json_each(?))", guild, list);
  await refreshCounts(ctx, guild);
}

const DAY_MS = 86_400_000;

/**
 * The server's state row, made the first time the help desk is used there: the starter notes (config.ts) and a FAQ
 * typed into tickets go in once, the weekly summary is armed, and the server's name is kept (read again daily).
 */
export async function ensureState(ctx: Ctx, core: HelpdeskCore, guild: string): Promise<State> {
  const state = await readState(ctx, guild);
  if (state?.seeded && state.name_at > Date.now() - DAY_MS) return state;
  if (!state) await ctx.sql.exec("insert into helpdesk_state (guild_id) values (?) on conflict (guild_id) do nothing", guild);
  if (!state?.seeded) {
    for (const note of STARTER_NOTES) await saveNote(ctx, guild, { ...note, source: "setup" });
    // A bot that had tickets first: its typed FAQ becomes notes, so the server keeps one FAQ.
    const tickets = core.module("tickets");
    const typed = typeof tickets?.faqText === "function" ? await tickets.faqText(guild).catch(() => "") : "";
    for (const note of typed ? parseFile(typed) : []) await saveNote(ctx, guild, { ...note, source: "tickets" });
    await ctx.sql.exec("update helpdesk_state set seeded = 1 where guild_id = ?", guild);
    await armWeekly(core, guild);
  }
  const name = await ctx.discord.getServer(guild).then(server => server.name, () => "");
  await ctx.sql.exec("update helpdesk_state set server_name = ?, name_at = ? where guild_id = ?", name, Date.now(), guild);
  return (await readState(ctx, guild))!;
}

/** The first tip that applies while something basic is missing, else "". */
export async function tipFor(ctx: Ctx, core: HelpdeskCore, guild: string): Promise<string> {
  const settings = await core.settings(guild);
  if (!(await countNotes(ctx, guild))) return COPY.tipNotes;
  if (!settings.staffChannel) return COPY.tipStaffChannel;
  if (!ADDRESSED_ONLY && !settings.helpChannels.length) return COPY.tipHelpChannel;
  return "";
}

const withTip = (text: string, tip: string) => (tip ? `${text}\n${tip}` : text);
const formNote = (event: InteractionEvent) => ({ title: event.fields?.title ?? "", body: event.fields?.body ?? "", also: event.fields?.also ?? "" });

/** `faq note`'s form, sent (its customId is the command's name), or Replace's (`helpdesk:replace:<id>`). */
export async function noteFormSent(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const note = formNote(event);
  if (!note.title.trim() || !note.body.trim()) return;
  await ensureState(ctx, core, guild);
  const [action, id] = idParts(event.customId);
  if (action === "replace") {
    const old = await getNote(ctx, guild, Number(id));
    if (!old) return void (await ctx.reply(privately(COPY.noteGone)));
    await changeNote(ctx, guild, old.id, note, old.source === "import");
  } else if ((await saveNote(ctx, guild, { ...note, source: "staff", author: event.user })) === null) {
    return void (await ctx.reply(privately(COPY.noteCap)));
  }
  await ctx.reply(privately(withTip(fillTemplate(COPY.noteSaved, { title: fitText(note.title.trim(), 100) }), await tipFor(ctx, core, guild))));
}

/** `faq notes`, its pages (`helpdesk:notes:<page>`), a note picked, Remove and its confirm. */
export async function notesCommand(guild: string, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  await ensureState(ctx, core, guild);
  await ctx.reply(await notesCard(ctx, guild, 0, await tipFor(ctx, core, guild)));
}

export async function notesClick(event: InteractionEvent, ctx: Ctx): Promise<void> {
  const guild = event.guild!;
  const [action = "", value] = idParts(event.customId);
  if (action === "notes") {
    if (event.message) await ctx.discord.edit(event.message.id, await notesCard(ctx, guild, Number(value) || 0, ""));
    return;
  }
  const id = Number(action === "pick" ? event.values?.[0] : value);
  const note = await getNote(ctx, guild, id);
  if (!note) return void (await ctx.reply(privately(COPY.noteGone)));
  if (action === "pick") return void (await ctx.reply({ ...noteView(guild, note), ephemeral: true }));
  if (action === "remove") {
    const ask = fillTemplate(COPY.removeAsk, { title: note.title });
    const row = { type: "row" as const, components: [
      { type: "button" as const, customId: `helpdesk:remove-yes:${id}`, label: COPY.removeIt, style: "danger" as const },
      { type: "button" as const, customId: `helpdesk:keep:${id}`, label: COPY.keepIt, style: "secondary" as const },
    ] };
    if (event.message) await ctx.discord.edit(event.message.id, card({ text: ask, rows: [row] }));
    return;
  }
  if (action === "remove-yes") {
    await removeNotes(ctx, guild, [id]);
    if (event.message) await ctx.discord.edit(event.message.id, card({ text: fillTemplate(COPY.removed, { title: note.title }) }));
    return;
  }
  if (action === "keep" && event.message) await ctx.discord.edit(event.message.id, noteView(guild, note));
}

/**
 * Teach me the answer (the form on an unanswered question): a note from the staff's answer (the question's words as
 * its other ways people ask), the same questions marked answered, and, ticked and within 7 days, the person told in
 * the question's channel. True when it saved the note.
 */
export async function teach(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore, row: Question): Promise<boolean> {
  const guild = event.guild!;
  const answer = (event.fields?.answer ?? "").trim();
  if (!answer) return false;
  const title = fitText((event.fields?.title ?? "").trim() || row.text.replace(/\s+/g, " "), 100);
  await ensureState(ctx, core, guild);
  if ((await saveNote(ctx, guild, { title, body: answer, also: fitText(row.text, 300), source: "staff", author: event.user })) === null) {
    await ctx.reply(privately(COPY.noteCap));
    return false;
  }
  await closeSameWording(ctx, guild, row.norm, "answered");
  const tell = event.checked?.tell !== false && Date.now() - row.asked_at < LIMITS.tellMs && row.mode !== "private" && row.channel_id && row.user_id;
  if (tell) {
    const text = `${fillTemplate(COPY.staffAdded, { member: userMention(row.user_id) })}\n${quoted(fitText(row.text, 500))}\n${answer}`;
    await ctx.discord.send(row.channel_id, fitText(text, 2_000)).catch(error => console.warn(`[helpdesk] couldn't tell ${row.user_id} in ${row.channel_id}: ${error}`));
  }
  await ctx.reply(privately(fillTemplate(COPY.noteSaved, { title })));
  return true;
}
