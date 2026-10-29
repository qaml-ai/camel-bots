// Notes from text staff already wrote: a channel (#rules, #faq) whose notes then follow its new posts, edits and
// deletes, and a .txt or .md file in the export's format. Imports read only trusted authors (IMPORT_FROM): the
// server's owner, bots, the person importing, staff who imported that channel before, and people with a staff role.
import type { Attachment, CommandEvent, Ctx, FetchedMessage, MessageDeletedEvent, MessageEditedEvent, MessageEvent, ReceivedEmbed } from "camel-bots";
import { channelMention, escapeMarkdown, fillTemplate, fitText, privately } from "../core/index.ts";
import { COPY, IMPORT_FROM, LIMITS } from "./config.ts";
import type { HelpdeskCore } from "./settings.ts";
import { allNotes, notesFromMessage, type Note } from "./store.ts";
import { changeNote, ensureState, removeNotes, saveNote, tipFor } from "./notes.ts";

export interface Piece { title: string; body: string; also: string }

const HEADING = /^\s*#{1,6}\s+(.+?)\s*#*\s*$|^\s*(?:\*\*|__)([^*_].*?)(?:\*\*|__):?\s*$/;
const NUMBERED = /^\s*(?:\*\*)?(?:rule\s*)?(\d{1,3})(?:[.):]|\s*-)(?:\*\*)?\s+(.+)$/i;
/** Authors an import checks for a staff role at most (each a Discord read). */
const ROLE_CHECKS = 30;

const plainTitle = (line: string) => fitText(line.replace(/[*_#`>|~]/g, "").replace(/\s+/g, " ").trim().replace(/:$/, ""), 80);

/** A piece too long for one note, split at paragraphs (then lines) into notes of LIMITS.noteChars. */
function fitPieces(title: string, body: string, also = ""): Piece[] {
  if (body.length <= LIMITS.noteChars) return [{ title, body, also }];
  const parts: string[] = [];
  let part = "";
  for (const paragraph of body.split(/\n\s*\n|\n/)) {
    if (part && part.length + paragraph.length + 2 > LIMITS.noteChars) { parts.push(part); part = ""; }
    part = part ? `${part}\n\n${paragraph}` : paragraph;
  }
  if (part) parts.push(part);
  return parts.map((text, index) => ({ title: index ? fitText(`${title} (${index + 1})`, 100) : title, body: fitText(text, LIMITS.noteChars), also }));
}

/**
 * A message's notes: a note per heading (`#`, `##`, a whole **bold** line), else per numbered item ("1." or "Rule 1",
 * titled "Rule 3: …"), else one note titled by its first line. Pieces under 20 characters are skipped.
 */
export function splitNotes(text: string): Piece[] {
  const lines = text.replace(/\r/g, "").split("\n");
  const headings = lines.filter(line => HEADING.test(line)).length;
  const numbered = lines.filter(line => NUMBERED.test(line)).length;
  const sections: Array<{ title: string | null; lines: string[]; raw: string[] }> = [{ title: null, lines: [], raw: [] }];
  for (const line of lines) {
    const heading = headings ? HEADING.exec(line) : null;
    const item = !headings && numbered >= 2 ? NUMBERED.exec(line) : null;
    if (heading) sections.push({ title: plainTitle(heading[1] ?? heading[2] ?? ""), lines: [], raw: [line] });
    else if (item) {
      const words = plainTitle(item[2]!).split(" ").slice(0, 6).join(" ");
      sections.push({ title: fillTemplate(COPY.ruleTitle, { n: item[1]!, words }), lines: [item[2]!], raw: [line] });
    } else {
      sections[sections.length - 1]!.lines.push(line);
      sections[sections.length - 1]!.raw.push(line);
    }
  }
  const pieces: Piece[] = [];
  for (const section of sections) {
    const body = section.lines.join("\n").trim();
    if (!body || section.raw.join("\n").trim().length < 20) continue;
    pieces.push(...fitPieces(section.title || plainTitle(body.split("\n")[0]!), body));
  }
  return pieces;
}

/** A file's notes: `## ` lines start notes and "Also asked as:" fills their other ways; or Q: and A: pairs; or as a message. */
export function parseFile(text: string): Piece[] {
  const lines = text.replace(/\r/g, "").split("\n");
  const pieces: Piece[] = [];
  const isAlso = (line: string) => line.trim().toLowerCase().startsWith(COPY.alsoAsked.toLowerCase());
  const starts = lines.some(line => /^##\s+\S/.test(line)) ? /^##\s+(.+)$/ : lines.some(line => /^\s*q\s*:/i.test(line)) ? /^\s*q\s*:\s*(.+)$/i : null;
  if (!starts) return splitNotes(text);
  let current: { title: string; body: string[]; also: string } | null = null;
  const close = () => { if (current && current.body.join("\n").trim()) pieces.push(...fitPieces(fitText(current.title, 100), current.body.join("\n").trim(), current.also)); };
  for (const line of lines) {
    const start = starts.exec(line);
    if (start) { close(); current = { title: start[1]!.trim(), body: [], also: "" }; continue; }
    if (!current) continue;
    if (isAlso(line)) current.also = line.trim().slice(COPY.alsoAsked.length).trim();
    else current.body.push(line.replace(/^\s*a\s*:\s*/i, ""));
  }
  close();
  return pieces;
}

/** Every note in the file format imports read back. */
export function exportText(notes: readonly Note[]): string {
  return `${notes.map(note => `## ${note.title}\n${note.body}${note.also ? `\n${COPY.alsoAsked} ${note.also}` : ""}`).join("\n\n")}\n`;
}

/** An embed's words, as a message's would be: its title a heading, its fields bold lines. */
function embedText(embed: ReceivedEmbed): string {
  return [embed.title ? `## ${embed.title}` : "", embed.description ?? "", ...(embed.fields ?? []).map(field => `**${field.name}**\n${field.value}`)]
    .filter(Boolean).join("\n");
}
export const messageText = (content: string, embeds: readonly ReceivedEmbed[] = []) => [content, ...embeds.map(embedText)].filter(text => text.trim()).join("\n");

/** UTF-8 bytes of a text (a file to attach), and back. */
export function utf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return new Uint8Array(bytes);
}
const fromUtf8 = (bytes: Uint8Array) => decodeURIComponent(Array.from(bytes, byte => `%${byte.toString(16).padStart(2, "0")}`).join(""));

/** A message's notes, kept in step with what it says now: matched in order, then added or removed. */
async function syncMessage(ctx: Ctx, guild: string, channel: string, message: string, pieces: readonly Piece[], old: readonly Note[], author?: { id: string; name: string }) {
  const counts = { updated: 0, added: 0, removed: 0, full: false };
  for (const [index, piece] of pieces.entries()) {
    const note = old[index];
    if (note) {
      if (note.title === piece.title && note.body === piece.body) continue;
      await changeNote(ctx, guild, note.id, { ...piece, also: note.also }, false);
      counts.updated++;
    } else if ((await saveNote(ctx, guild, { ...piece, source: "import", channel, message, ...(author ? { author } : {}) })) === null) counts.full = true;
    else counts.added++;
  }
  const extra = old.slice(pieces.length).map(note => note.id);
  await removeNotes(ctx, guild, extra);
  counts.removed = extra.length;
  return counts;
}

const trustKey = (guild: string, channel: string) => `helpdesk:sync:${guild}:${channel}`;

/** The newest LIMITS.importMessages messages of a channel, oldest first, 100 at a time while the event has time. */
async function readChannel(ctx: Ctx, core: HelpdeskCore, channel: string): Promise<{ messages: FetchedMessage[]; all: boolean }> {
  const messages: FetchedMessage[] = [];
  let before: string | undefined;
  while (messages.length < LIMITS.importMessages) {
    const page = await ctx.discord.fetchMessages(channel, { limit: 100, ...(before ? { before } : {}) });
    messages.unshift(...page);
    if (page.length < 100) return { messages, all: true };
    before = page[0]!.id;
    if (core.timeLeft() < 8_000) break;
  }
  return { messages, all: false };
}

/** Who an import trusts: those named, bots, and (IMPORT_FROM "trusted") the owner and people with a staff role. */
async function trustedIn(core: HelpdeskCore, guild: string, messages: readonly FetchedMessage[], named: Set<string>): Promise<Set<string>> {
  const trusted = new Set(named);
  let checks = 0;
  for (const { author } of messages) {
    if (trusted.has(author.id) || author.bot) continue;
    if (IMPORT_FROM === "anyone") trusted.add(author.id);
    else if (checks++ < ROLE_CHECKS && core.timeLeft() > 5_000 && (await core.isStaff(guild, author.id))) trusted.add(author.id);
  }
  return trusted;
}

async function importChannel(ctx: Ctx, core: HelpdeskCore, guild: string, channel: string, by: { id: string; name: string }): Promise<string> {
  const where = channelMention(channel);
  const read = await readChannel(ctx, core, channel).catch(error => { console.warn(`[helpdesk] import of ${channel}: ${error}`); return null; });
  if (!read) return fillTemplate(COPY.cantRead, { channel: where });
  const before = (await ctx.kv.get<string[]>(trustKey(guild, channel))) ?? [];
  const owner = await ctx.discord.getServer(guild).then(server => [server.owner], () => []);
  const trusted = await trustedIn(core, guild, read.messages, new Set([...before, by.id, ...owner]));
  const existing = (await allNotes(ctx, guild)).filter(note => note.source === "import" && note.source_channel === channel);
  const totals = { updated: 0, added: 0, removed: 0, used: 0, skipped: 0, pictures: 0, full: false };
  for (const message of read.messages) {
    const text = messageText(message.content, message.embeds);
    if (!message.author.bot && !trusted.has(message.author.id)) { if (text.trim()) totals.skipped++; continue; }
    if (!text.trim()) { if (message.attachments?.length) totals.pictures++; continue; }
    const pieces = splitNotes(text);
    const done = await syncMessage(ctx, guild, channel, message.id, pieces, existing.filter(note => note.source_message === message.id), message.author);
    totals.updated += done.updated; totals.added += done.added; totals.removed += done.removed; totals.full ||= done.full;
    if (pieces.length) totals.used++;
  }
  // Notes whose message is gone: within what was read (all of it, or from its oldest message on).
  const fetched = new Set(read.messages.map(message => message.id));
  const oldest = read.messages[0]?.id;
  const gone = existing.filter(note => !fetched.has(note.source_message) && (read.all || (oldest !== undefined && BigInt(note.source_message || "0") > BigInt(oldest))));
  await removeNotes(ctx, guild, gone.map(note => note.id));
  totals.removed += gone.length;

  const settings = await core.settings(guild);
  if (!settings.syncChannels.includes(channel) && settings.syncChannels.length < 10) await core.setSetting(guild, "syncChannels", [...settings.syncChannels, channel]);
  // Everyone it trusted here (never a bot: bots' posts don't reach it), so their new posts and edits follow too.
  await ctx.kv.set(trustKey(guild, channel), [...trusted].slice(0, 100));

  const said = existing.length
    ? fillTemplate(COPY.reimported, { u: totals.updated, a: totals.added, r: totals.removed, channel: where })
    : totals.used ? COPY.imported(totals.added, totals.used, where) : fillTemplate(COPY.nothingUsable, { channel: where });
  return [said, totals.skipped ? COPY.skipped(totals.skipped) : "", totals.pictures ? COPY.pictures(totals.pictures) : "", totals.full ? COPY.noteCap : ""]
    .filter(Boolean).join("\n");
}

async function importFile(ctx: Ctx, guild: string, file: Attachment, by: { id: string; name: string }): Promise<string> {
  if (!/\.(txt|md)$/i.test(file.name)) return COPY.fileTypes;
  if (file.size > LIMITS.fileBytes) return COPY.fileTooBig;
  let text: string;
  try {
    const response = await ctx.fetch(file.url);
    if (!response.ok) throw new Error(`status ${response.status}`);
    text = response.file ? fromUtf8(await ctx.files.read(response.file)) : response.body;
  } catch (error) {
    console.warn(`[helpdesk] file ${file.name}: ${error}`);
    return COPY.fileUnreadable;
  }
  // A file imported again replaces the notes it made before.
  await removeNotes(ctx, guild, (await allNotes(ctx, guild)).filter(note => note.source === "file" && note.source_file === file.name).map(note => note.id));
  let made = 0, full = false;
  for (const piece of parseFile(text)) {
    if ((await saveNote(ctx, guild, { ...piece, source: "file", file: file.name, author: by })) === null) { full = true; break; }
    made++;
  }
  return [COPY.fileMade(made, escapeMarkdown(file.name)), full ? COPY.noteCap : ""].filter(Boolean).join("\n");
}

/** `faq import-notes channel: file:`. */
export async function importCommand(event: CommandEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const channel = typeof event.options.channel === "string" ? event.options.channel : null;
  const file = typeof event.options.file === "object" ? event.options.file : null;
  if (!channel && !file) return void (await ctx.reply(privately(COPY.pickOne)));
  await ensureState(ctx, core, guild);
  const said = file ? await importFile(ctx, guild, file, event.user) : await importChannel(ctx, core, guild, channel!, event.user);
  const tip = await tipFor(ctx, core, guild);
  await ctx.reply(privately(tip ? `${said}\n${tip}` : said));
}

/** `faq export-notes`: every note as help-desk-notes.md. */
export async function exportCommand(event: CommandEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  await ensureState(ctx, core, guild);
  const notes = await allNotes(ctx, guild);
  const tip = await tipFor(ctx, core, guild);
  await ctx.reply({
    content: fitText(`${COPY.exported(notes.length)}${tip ? `\n${tip}` : ""}`, 2_000), ephemeral: true,
    files: [{ name: COPY.exportFile, data: utf8(exportText(notes)), contentType: "text/markdown" }],
  });
}

/** A new post in a synced channel: notes from it when its author is trusted there (one kv read). */
export async function syncPosted(event: MessageEvent, ctx: Ctx): Promise<void> {
  const guild = event.guild!;
  const trusted = (await ctx.kv.get<string[]>(trustKey(guild, event.channel))) ?? [];
  if (!trusted.includes(event.user.id) && IMPORT_FROM !== "anyone") return;
  const pieces = splitNotes(messageText(event.message.content, event.message.embeds));
  if (pieces.length) await syncMessage(ctx, guild, event.channel, event.message.id, pieces, await notesFromMessage(ctx, guild, event.message.id), event.user);
}

/** An edit in a synced channel: its notes follow (or, by a trusted author, it makes some). */
export async function syncEdited(event: MessageEditedEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild;
  if (!guild || !(await core.settings(guild)).syncChannels.includes(event.channel)) return;
  const old = await notesFromMessage(ctx, guild, event.message.id);
  if (!old.length) {
    const trusted = (await ctx.kv.get<string[]>(trustKey(guild, event.channel))) ?? [];
    if (!trusted.includes(event.user.id) && IMPORT_FROM !== "anyone") return;
  }
  await syncMessage(ctx, guild, event.channel, event.message.id, splitNotes(messageText(event.message.content, event.message.embeds)), old, event.user);
}

/** Messages deleted in a synced channel: their notes go. */
export async function syncDeleted(event: MessageDeletedEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  if (!(await core.settings(event.guild)).syncChannels.includes(event.channel)) return;
  const notes = await ctx.sql.query<{ id: number }>(
    "select id from helpdesk_notes where guild_id = ? and source_message in (select value from json_each(?))", event.guild, JSON.stringify(event.messages));
  await removeNotes(ctx, event.guild, notes.map(note => note.id));
}

/** Synced channels a server removed forget who was trusted there. */
export async function forgetUnsynced(ctx: Ctx, guild: string, synced: readonly string[]): Promise<void> {
  for (const { key } of await ctx.kv.list(`helpdesk:sync:${guild}:`)) {
    if (!synced.includes(key.split(":").pop()!)) await ctx.kv.delete(key);
  }
}
