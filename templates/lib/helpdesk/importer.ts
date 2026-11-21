// Notes from text staff already wrote: a channel (#rules, #faq) whose notes then follow its new posts, edits and
// deletes, and a .txt or .md file in the export's format. Imports read only trusted authors (IMPORT_FROM): the
// server's owner, bots, the person importing, staff who imported that channel before, and people with a staff role.
// Embeds count as text (a bot's rules embed), so only pictures can't be read.
import type { Attachment, CommandEvent, Ctx, FetchedMessage, MessageDeletedEvent, MessageEditedEvent, MessageEvent, ReceivedEmbed } from "camel-bots";
import { channelMention, escapeMarkdown, fillTemplate, fitText, isBusy, privately, type Timer } from "../core/index.ts";
import { COPY, IMPORT_FROM, LIMITS } from "./config.ts";
import type { HelpdeskCore, HelpdeskSettings } from "./settings.ts";
import { allNotes, notesFromMessage, type Note } from "./store.ts";
import { changeNote, clean, ensureState, removeNotes, saveNote, tipFor } from "./notes.ts";
import { named } from "./views.ts";

export interface Piece { title: string; body: string; also: string }

export type Imported =
  | { kind: "staff" }
  | { kind: "unreadable"; name: string }
  | { kind: "done"; name: string; existing: boolean; updated: number; added: number; removed: number; used: number;
      skipped: number; pictures: number; full: boolean; hidden: boolean; more: boolean };

/** A heading: `#` or `##`, a whole **bold** line, or a FAQ's "Q:" (its "A:" lines are the note). */
const HEADING = /^\s*#{1,6}\s+(.+?)\s*#*\s*$|^\s*(?:\*\*|__)([^*_].*?)(?:\*\*|__):?\s*$|^\s*q\s*[:.]\s*(.+?)\s*$/i;
const NUMBERED = /^\s*(?:\*\*)?(?:rule\s*)?(\d{1,3})(?:[.):]|\s*-)(?:\*\*)?\s+(.+)$/i;
/** Authors an import checks for a staff role at most (each a Discord read). */
const ROLE_CHECKS = 30;

const plainTitle = (line: string) => fitText(line.replace(/[*_#`>|~]/g, "").replace(/\s+/g, " ").trim().replace(/:$/, ""), 80);

/** A piece too long for one note, split at paragraphs (then lines) into notes of LIMITS.noteChars. */
function fitPieces(title: string, body: string, also = ""): Piece[] {
  const parts: string[] = [];
  for (const paragraph of body.length > LIMITS.noteChars ? body.split(/\n\s*\n|\n/) : [body]) {
    const last = parts.length - 1;
    if (last >= 0 && parts[last]!.length + paragraph.length + 2 <= LIMITS.noteChars) parts[last] += `\n\n${paragraph}`;
    else parts.push(paragraph);
  }
  return parts.map((text, index) => ({ title: index ? fitText(`${title} (${index + 1})`, 100) : title, body: fitText(text, LIMITS.noteChars), also }));
}

/** Text under a heading or numbered item is a note however short ("1. No ads."); text with neither needs this many characters. */
const MIN_PLAIN_CHARS = 20;

/**
 * A message's notes: a note per heading (`#`, `##`, a whole **bold** line, a FAQ's "Q:"), else per numbered item ("1."
 * or "Rule 1", titled "Rule 3: …"), else one note titled by its first line. Text under a heading or item is kept
 * however short; loose text under 20 characters is skipped (chatter, an intro like "Server rules").
 */
export function splitNotes(text: string): Piece[] {
  const lines = text.replace(/\r/g, "").split("\n");
  const headings = lines.some(line => HEADING.test(line));
  const numbered = !headings && lines.filter(line => NUMBERED.test(line)).length >= 2;
  const sections: Array<{ title: string; body: string[] }> = [{ title: "", body: [] }];
  for (const line of lines) {
    const heading = headings ? HEADING.exec(line) : null;
    const item = numbered ? NUMBERED.exec(line) : null;
    if (heading) sections.push({ title: plainTitle(heading[1] ?? heading[2] ?? heading[3] ?? ""), body: [] });
    else if (item) sections.push({ title: fillTemplate(COPY.ruleTitle, { n: item[1]!, words: plainTitle(item[2]!).split(" ").slice(0, 6).join(" ") }), body: [item[2]!] });
    else sections[sections.length - 1]!.body.push(line.replace(/^\s*a\s*:\s*/i, ""));
  }
  return sections.flatMap(section => {
    const body = section.body.join("\n").trim();
    return body && (section.title || body.length >= MIN_PLAIN_CHARS) ? fitPieces(section.title || plainTitle(body.split("\n")[0]!), body) : [];
  });
}

/** A file's notes: `## ` lines start notes and "Also asked as:" fills their other ways; else read as a message. */
export function parseFile(text: string): Piece[] {
  const lines = text.replace(/\r/g, "").split("\n");
  if (!lines.some(line => /^##\s+\S/.test(line))) return splitNotes(text);
  const notes: Array<{ title: string; body: string[]; also: string }> = [];
  for (const line of lines) {
    const opened = /^##\s+(.+)$/.exec(line);
    const note = notes[notes.length - 1];
    if (opened) notes.push({ title: fitText(opened[1]!.trim(), 100), body: [], also: "" });
    else if (note && line.trim().toLowerCase().startsWith(COPY.alsoAsked.toLowerCase())) note.also = line.trim().slice(COPY.alsoAsked.length).trim();
    else note?.body.push(line);
  }
  return notes.flatMap(note => (note.body.join("\n").trim() ? fitPieces(note.title, note.body.join("\n").trim(), note.also) : []));
}

/** Every note in the file format imports read back. */
export function exportText(notes: readonly Note[]): string {
  return `${notes.map(note => `## ${note.title}\n${note.body}${note.also ? `\n${COPY.alsoAsked} ${note.also}` : ""}`).join("\n\n")}\n`;
}

/** A message's words, its embeds' too (their titles as headings, fields as bold lines). */
const messageText = (content: string, embeds: readonly ReceivedEmbed[] = []) => [content, ...embeds.flatMap(embed => [
  embed.title ? `## ${embed.title}` : "", embed.description ?? "", ...(embed.fields ?? []).map(field => `**${field.name}**\n${field.value}`),
])].filter(text => text.trim()).join("\n");

/** UTF-8 bytes of a text (a file to attach: the sandbox has no TextEncoder), and back. */
const utf8 = (text: string) => Uint8Array.from(unescape(encodeURIComponent(text)), char => char.charCodeAt(0));
const fromUtf8 = (bytes: Uint8Array) => decodeURIComponent(Array.from(bytes, byte => `%${byte.toString(16).padStart(2, "0")}`).join(""));

/** A message's notes, kept in step with what it says now: matched in order, then added or removed. */
async function syncMessage(ctx: Ctx, guild: string, channel: string, message: string, pieces: readonly Piece[], old: readonly Note[], author?: { id: string; name: string }) {
  const counts = { updated: 0, added: 0, removed: 0, full: false };
  for (const [index, piece] of pieces.entries()) {
    const note = old[index];
    if (note && (note.title !== piece.title || note.body !== piece.body)) {
      await changeNote(ctx, guild, note.id, { ...piece, also: note.also }, false);
      counts.updated++;
    } else if (!note) {
      if ((await saveNote(ctx, guild, { ...piece, source: "import", channel, message, author })) === null) counts.full = true;
      else counts.added++;
    }
  }
  const extra = old.slice(pieces.length).map(note => note.id);
  await removeNotes(ctx, guild, extra);
  counts.removed = extra.length;
  return counts;
}

/** Whether a channel's new posts and edits make notes: a synced one, but never the help requests channel (the staff's talk). */
export const following = (settings: Pick<HelpdeskSettings, "syncChannels" | "staffChannel">, channel: string) =>
  settings.syncChannels.includes(channel) && channel !== settings.staffChannel;

/** Who is trusted in a synced channel: their new posts and edits there make notes (one kv read). */
const trustKey = (guild: string, channel: string) => `helpdesk:sync:${guild}:${channel}`;
const trusted = async (ctx: Ctx, guild: string, channel: string, user: string) =>
  IMPORT_FROM === "anyone" || ((await ctx.kv.get<string[]>(trustKey(guild, channel))) ?? []).includes(user);

type Person = { id: string; name: string };
/** What an import that ran out of room keeps in its timer: the channel or the file to go on with, and who asked. */
interface ImportLater { channel?: string; file?: { name: string; url: string; size: number }; by: Person }

/** Platform calls an import leaves unspent before it stops and goes on from a timer (core keeps 100 more for itself). */
const IMPORT_ROOM = 150;
/** Whether an import must stop here: the event is short of platform calls or time. */
const outOfRoom = (core: Pick<HelpdeskCore, "callsLeft" | "timeLeft">) => core.callsLeft() < IMPORT_ROOM || core.timeLeft() < 4_000;
/** Go on with an import in a second, from the start: what it made already is skipped at no cost. */
const goOn = (core: HelpdeskCore, guild: string, key: string, later: ImportLater) => core.timers.set({ guild, kind: "import", key, when: 1_000, data: { ...later } });

/** The channel's name and whether @everyone can't see it: its notes are still answers for everyone. One read. */
async function hiddenFromEveryone(ctx: Ctx, guild: string, channel: string): Promise<{ name: string; hidden: boolean }> {
  try {
    const found = (await ctx.discord.listChannels(guild)).find(({ id }) => id === channel);
    return { name: found?.name ?? "", hidden: Boolean(found?.overwrites.some(overwrite => "role" in overwrite && overwrite.role === guild && overwrite.deny.includes("view"))) };
  } catch (error) {
    if (isBusy(error)) throw error;
    return { name: "", hidden: false };
  }
}

/**
 * Import a channel's notes and report what changed, for a command or page. `listed`: only a channel in the server's
 * own channel list (a page's id may be anything; a command's picker is the server's).
 */
export async function importChannel(ctx: Ctx, core: HelpdeskCore, guild: string, channel: string, by: Person, listed = false): Promise<Imported> {
  const settings = await core.settings(guild);
  // The help requests channel is the staff's own talk: never made into answers anyone can get.
  if (channel === settings.staffChannel) return { kind: "staff" };
  const { name, hidden } = await hiddenFromEveryone(ctx, guild, channel);
  if (listed && !name) return { kind: "unreadable", name };
  // The newest LIMITS.importMessages messages, oldest first, 100 at a time while the event has time.
  const messages: FetchedMessage[] = [];
  let all = false;
  try {
    while (messages.length < LIMITS.importMessages && core.timeLeft() > 8_000) {
      const page = await ctx.discord.fetchMessages(channel, { limit: 100, ...(messages[0] ? { before: messages[0].id } : {}) });
      messages.unshift(...page);
      if (page.length < 100) { all = true; break; }
    }
  } catch (error) {
    if (isBusy(error)) throw error;
    console.warn(`[helpdesk] import of ${channel}: ${error}`);
    return { kind: "unreadable", name };
  }
  const before = (await ctx.kv.get<string[]>(trustKey(guild, channel))) ?? [];
  const people = new Set([...before, by.id, (await ctx.discord.getServer(guild)).owner]);
  // Each author once: the owner, staff roles, or (IMPORT_FROM "anyone") everyone.
  const authors = [...new Set(messages.filter(({ author }) => !author.bot && !people.has(author.id)).map(({ author }) => author.id))];
  for (const author of IMPORT_FROM === "anyone" ? authors : authors.slice(0, ROLE_CHECKS)) {
    if (IMPORT_FROM === "anyone" || (core.timeLeft() > 5_000 && (await core.isStaff(guild, author)))) people.add(author);
  }
  // Synced from now on, and everyone it trusted here (never a bot: bots' posts don't reach it) is followed too. Saved
  // before the messages are read, so an import that goes on from a timer starts from the same people.
  const synced = settings.syncChannels;
  if (!synced.includes(channel) && synced.length < 10) await core.setSetting(guild, "syncChannels", [...synced, channel]);
  await ctx.kv.set(trustKey(guild, channel), [...people].slice(0, 100));
  const existing = (await allNotes(ctx, guild)).filter(note => note.source === "import" && note.source_channel === channel);
  // History can see an edit before its event. Existing note sources still sync; a question's edit cannot start a note.
  const edited = messages.filter(message => message.editedAt).map(message => message.id);
  const erased = new Set((await ctx.sql.query<{ message_id: string }>(
    `select message_id from helpdesk_questions where guild_id = ? and channel_id = ? and message_id in (select value from json_each(?))
     and (prompt in ('edited', 'deleted') or message_id in (select value from json_each(?)))`,
    guild, channel, JSON.stringify(messages.map(message => message.id)), JSON.stringify(edited)))
    .map(row => row.message_id));
  const totals = { updated: 0, added: 0, removed: 0, used: 0, skipped: 0, pictures: 0, full: false };
  let more = false;
  for (const message of messages) {
    if (outOfRoom(core)) { more = true; break; }
    const old = existing.filter(note => note.source_message === message.id);
    if (erased.has(message.id) && !old.length) continue;
    const text = messageText(message.content, message.embeds);
    if (!message.author.bot && !people.has(message.author.id)) totals.skipped += text.trim() ? 1 : 0;
    else if (!text.trim()) totals.pictures += message.attachments?.length ? 1 : 0;
    else {
      const pieces = splitNotes(text);
      const done = await syncMessage(ctx, guild, channel, message.id, pieces, old, message.author);
      totals.updated += done.updated; totals.added += done.added; totals.removed += done.removed; totals.full ||= done.full;
      if (pieces.length) totals.used++;
    }
  }
  if (more) await goOn(core, guild, channel, { channel, by });
  else {
    // Notes whose message is gone: within what was read (all of it, or from its oldest message on).
    const read = new Set(messages.map(message => message.id));
    const oldest = BigInt(messages[0]?.id ?? "0");
    const gone = existing.filter(note => !read.has(note.source_message) && (all || BigInt(note.source_message || "0") > oldest)).map(note => note.id);
    await removeNotes(ctx, guild, gone);
    totals.removed += gone.length;
  }
  return { kind: "done", name, existing: existing.length > 0, ...totals, hidden, more };
}

/** The import command's words, also usable by a page. `where` is the channel mention. */
export function importWords(core: HelpdeskCore, result: Imported, where: string): string {
  if (result.kind === "staff") return named(core, fillTemplate(COPY.cantImportStaff, { channel: where }));
  if (result.kind === "unreadable") return named(core, fillTemplate(COPY.cantRead, { channel: where }));
  // At the cap nothing was made, and the cap's own words say so.
  const said = result.existing ? fillTemplate(COPY.reimported, { u: result.updated, a: result.added, r: result.removed, channel: where })
    : result.added ? COPY.imported(result.added, result.used, where) : result.used ? "" : fillTemplate(COPY.nothingUsable, { channel: where });
  return named(core, [said, result.skipped ? COPY.skipped(result.skipped) : "", result.pictures ? COPY.pictures(result.pictures) : "", result.full ? COPY.noteCap : "",
    result.hidden ? fillTemplate(COPY.hiddenChannel, { channel: where }) : "", result.more ? COPY.importMore : ""].filter(Boolean).join("\n"));
}

const sameTitle = (title: string) => clean({ title, body: "" }).title.toLowerCase();

/**
 * A file's notes against the server's: a note of the same title changes in place (an export, edited, then imported;
 * two notes with one title pair off in order), a new title makes a note, and one this file made before and left out
 * now goes, so importing a file again never makes doubles. `more`: it ran out of room, and goes on from a timer.
 */
export async function mergeFile(ctx: Ctx, core: Pick<HelpdeskCore, "callsLeft" | "timeLeft">, guild: string, text: string, fileName: string, by: Person): Promise<{ said: string; more: boolean }> {
  const name = escapeMarkdown(fileName);
  const pieces = parseFile(text);
  if (!pieces.length) return { said: fillTemplate(COPY.nothingUsable, { channel: name }), more: false };
  const notes = await allNotes(ctx, guild);
  const open = new Map<string, Note[]>();
  for (const note of notes) open.set(sameTitle(note.title), [...(open.get(sameTitle(note.title)) ?? []), note]);
  const paired = new Set<number>();
  const counts = { u: 0, a: 0, r: 0, full: false };
  let more = false;
  for (const piece of pieces) {
    if (outOfRoom(core)) { more = true; break; }
    const same = open.get(sameTitle(piece.title))?.shift();
    if (same) {
      paired.add(same.id);
      // Compared as stored (an "Also asked as" over 300 characters is cut when saved), so a file read again changes nothing.
      const stored = clean(piece);
      if (same.body !== stored.body || same.also !== stored.also) { await changeNote(ctx, guild, same.id, piece, same.source === "import"); counts.u++; }
    } else if (!counts.full) {
      // At the cap a new piece is skipped, and the rest are still paired, so the notes this file made before stay.
      if ((await saveNote(ctx, guild, { ...piece, source: "file", file: fileName, author: by })) === null) counts.full = true;
      else counts.a++;
    }
  }
  if (!more) {
    const gone = notes.filter(note => note.source === "file" && note.source_file === fileName && !paired.has(note.id)).map(note => note.id);
    await removeNotes(ctx, guild, gone);
    counts.r = gone.length;
  }
  const said = counts.u || counts.r ? fillTemplate(COPY.reimported, { u: counts.u, a: counts.a, r: counts.r, channel: name })
    : counts.a ? COPY.fileMade(counts.a, name) : counts.full ? "" : fillTemplate(COPY.fileUnchanged, { file: name });
  return { said: [said, counts.full ? COPY.noteCap : "", more ? COPY.importMore : ""].filter(Boolean).join("\n"), more };
}

async function importFile(ctx: Ctx, core: HelpdeskCore, guild: string, file: Attachment, by: Person): Promise<string> {
  if (!/\.(txt|md)$/i.test(file.name)) return COPY.fileTypes;
  if (file.size > LIMITS.fileBytes) return COPY.fileTooBig;
  let text: string;
  try {
    const response = await ctx.fetch(file.url);
    if (!response.ok) throw new Error(`status ${response.status}`);
    text = response.file ? fromUtf8(await ctx.files.read(response.file)) : response.body;
  } catch (error) {
    if (isBusy(error)) throw error;
    console.warn(`[helpdesk] file ${file.name}: ${error}`);
    return COPY.fileUnreadable;
  }
  const { said, more } = await mergeFile(ctx, core, guild, text, file.name, by);
  if (more) await goOn(core, guild, file.name, { file: { name: file.name, url: file.url, size: file.size }, by });
  return said;
}

/** An import that ran out of room (a long channel, a big file) goes on a second later, from the start. */
export async function importTimer(timer: Timer, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const { channel, file, by } = timer.data as unknown as ImportLater;
  if (channel) await importChannel(ctx, core, timer.guild, channel, by);
  else if (file) await importFile(ctx, core, timer.guild, file as Attachment, by);
}

/** `faq import-notes channel: file:`. */
export async function importCommand(event: CommandEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const channel = typeof event.options.channel === "string" ? event.options.channel : null;
  const file = typeof event.options.file === "object" ? event.options.file : null;
  if (!channel && !file) return void (await ctx.reply(privately(COPY.pickOne)));
  await ensureState(ctx, core, guild);
  // Discord or camel asking to wait: nothing is lost (what was made stays, and an import goes on where it left off), so
  // the person is asked to try again.
  const said = await (file ? importFile(ctx, core, guild, file, event.user)
    : importChannel(ctx, core, guild, channel!, event.user).then(result => importWords(core, result, channelMention(channel!))))
    .catch(error => { if (isBusy(error)) return COPY.busy; throw error; });
  const tip = await tipFor(ctx, core, guild);
  await ctx.reply(privately(named(core, tip ? `${said}\n${tip}` : said)));
}

/** `faq export-notes`: every note as help-desk-notes.md. */
export async function exportCommand(event: CommandEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  await ensureState(ctx, core, guild);
  const notes = await allNotes(ctx, guild);
  const tip = await tipFor(ctx, core, guild);
  await ctx.reply({
    content: fitText(named(core, `${COPY.exported(notes.length)}${tip ? `\n${tip}` : ""}`), 2_000), ephemeral: true,
    files: [{ name: COPY.exportFile, data: utf8(exportText(notes)), contentType: "text/markdown" }],
  });
}

/** A new post in a synced channel: notes from it when its author is trusted there. */
export async function syncPosted(event: MessageEvent, ctx: Ctx): Promise<void> {
  const guild = event.guild!;
  if (!(await trusted(ctx, guild, event.channel, event.user.id))) return;
  const pieces = splitNotes(messageText(event.message.content, event.message.embeds));
  if (pieces.length) await syncMessage(ctx, guild, event.channel, event.message.id, pieces, await notesFromMessage(ctx, guild, event.message.id), event.user);
}

/** An edit in a synced channel: its notes follow (or, by a trusted author, it makes some). */
export async function syncEdited(event: MessageEditedEvent, ctx: Ctx, core: HelpdeskCore, existingOnly = false): Promise<void> {
  const guild = event.guild;
  if (!guild || !following(await core.settings(guild), event.channel)) return;
  const old = await notesFromMessage(ctx, guild, event.message.id);
  if (!old.length && (existingOnly || !(await trusted(ctx, guild, event.channel, event.user.id)))) return;
  await syncMessage(ctx, guild, event.channel, event.message.id, splitNotes(messageText(event.message.content, event.message.embeds)), old, event.user);
}

/** Messages deleted in a synced channel: their notes go. */
export async function syncDeleted(event: Pick<MessageDeletedEvent, "guild" | "channel" | "messages">, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const messages = event.messages?.filter(Boolean);
  if (!messages?.length) return;
  if (!(await core.settings(event.guild)).syncChannels.includes(event.channel)) return;
  const notes = await ctx.sql.query<{ id: number }>(
    "select id from helpdesk_notes where guild_id = ? and source_message in (select value from json_each(?))", event.guild, JSON.stringify(messages));
  await removeNotes(ctx, event.guild, notes.map(note => note.id));
}

/** Synced channels a server removed forget who was trusted there. */
export async function forgetUnsynced(ctx: Ctx, guild: string, synced: readonly string[]): Promise<void> {
  for (const { key } of await ctx.kv.list(`helpdesk:sync:${guild}:`)) if (!synced.includes(key.split(":").pop()!)) await ctx.kv.delete(key);
}
