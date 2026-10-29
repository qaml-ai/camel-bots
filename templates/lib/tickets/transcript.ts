// A closed ticket's transcript: its messages read back from Discord (100 a page, newest first, while the event has
// time), written as a plain .txt file with the form's answers and staff notes, an AI summary of two sentences for the
// staff, and posted to the Transcripts channel (or onto the closed staff card). Get a copy makes the same file without
// the notes. It runs as a queued job: the summary is saved before anything is posted, so a retry doesn't write it again.
import type { BotFile, Ctx, FetchedMessage } from "camel-bots";
import { errorText, fitText, zonedParts, type Job } from "../core/index.ts";
import { PRIORITIES, SUMMARY_PROMPT, TEXT, TRANSCRIPT_DM, TRANSCRIPT_MAX } from "./config.ts";
import type { TicketsCore } from "./settings.ts";
import { getState, getTicket, saveState, updateTicket, type Ticket } from "./store.ts";
import { aiOffToday, logCard, staffCard, transcriptName, typeName } from "./cards.ts";
import { burstOn } from "./ai.ts";

const PAGE = 100;
/** Time kept back from reading, to write the file and post it. */
const ROOM_MS = 8_000;

/** Up to TRANSCRIPT_MAX of a channel's newest messages, oldest first; `complete` false when older ones were left. */
export async function readMessages(ctx: Ctx, core: TicketsCore, channel: string): Promise<{ messages: FetchedMessage[]; complete: boolean }> {
  const pages: FetchedMessage[][] = [];
  let before: string | undefined;
  for (let count = 0; count < TRANSCRIPT_MAX;) {
    if (core.timeLeft() < ROOM_MS) return { messages: pages.reverse().flat(), complete: false };
    const page = await ctx.discord.fetchMessages(channel, { limit: PAGE, ...(before ? { before } : {}) });
    pages.push(page);
    count += page.length;
    if (page.length < PAGE || !page[0]) return { messages: pages.reverse().flat(), complete: true };
    before = page[0].id;
  }
  return { messages: pages.reverse().flat().slice(-TRANSCRIPT_MAX), complete: false };
}

/** "2026-10-28 14:05 UTC" in the server's time zone (`clock`: "14:05" only). */
function when(at: number, zone: string, clock = false): string {
  const p = zonedParts(at, zone);
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${two(p.hour)}:${two(p.minute)}`;
  return clock ? time : `${p.year}-${two(p.month)}-${two(p.day)} ${time} ${zone}`;
}

/** The file's text: who and what, the form's answers, staff notes (`notes`), then a line per message. */
export function transcriptText(t: Ticket, read: { messages: readonly FetchedMessage[]; complete: boolean }, opts: { guild: string; server: string; zone: string; notes: boolean }): string {
  const names = new Map(read.messages.map(message => [message.author.id, message.author.name]));
  const name = (id: string) => names.get(id) ?? id;
  const z = opts.zone;
  const lines = [
    `${typeName(t)} ticket #${t.number} on ${opts.server}`,
    `Opened by ${t.opener_name} (${t.opener_id}) on ${when(t.opened_at, z)}`,
    ...(t.claimed_by ? [`Claimed by ${name(t.claimed_by)}`] : []),
    ...(t.closed_at ? [`Closed by ${t.closed_by ? name(t.closed_by) : "the bot"} on ${when(t.closed_at, z)}.${t.close_reason ? ` Reason: ${t.close_reason}` : ""}`] : []),
    `Priority: ${PRIORITIES[t.priority]?.slice(2) ?? "Normal"}${t.priority_by === "ai" ? " (set by the AI)" : ""}.${t.rating > 0 ? ` Rating: ${t.rating} of 5.` : ""}${t.rating_note ? ` "${t.rating_note}"` : ""}`,
  ];
  if (t.answers.length) lines.push("", t.extra.heading ?? "What they wrote in the form", ...t.answers.flatMap(answer => [answer.label, ...answer.value.split("\n").map(line => `  ${line}`)]));
  if (t.extra.lines?.length) lines.push(...t.extra.lines);
  if (opts.notes && t.notes.length) lines.push("", "Staff notes", ...t.notes.map(note => `[${when(note.at, z, true)}] ${note.name}: ${note.text}`));
  lines.push("", `Messages (${read.messages.length})`);
  if (!read.complete) lines.push(`(The oldest messages were left out. This keeps the newest ${TRANSCRIPT_MAX.toLocaleString("en-US")}.)`);
  for (const message of read.messages) {
    const who = message.author.bot ? " (bot)" : message.author.id === t.opener_id || t.members.includes(message.author.id) ? "" : " (staff)";
    const text = message.content.trim() || (message.attachments?.length ? "" : message.author.bot ? "(a card)" : "(no text)");
    lines.push(`[${when(message.at, z).slice(0, 16)}] ${message.author.name}${who}: ${text}`);
    for (const file of message.attachments ?? []) {
      lines.push(`  File: ${file.name}  https://discord.com/channels/${opts.guild}/${t.channel_id}/${message.id} (open the message to see it)`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Text as UTF-8 bytes, for a file. */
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

/** A ticket's transcript as a file (`notes`: with staff notes), or null when its messages are gone. */
async function transcriptFile(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, notes: boolean): Promise<{ file: BotFile; read: { messages: FetchedMessage[]; complete: boolean }; text: string } | null> {
  let read;
  try { read = await readMessages(ctx, core, t.channel_id); } catch { return null; }
  const server = (await ctx.discord.getServer(guild).catch(() => null))?.name ?? "this server";
  const text = transcriptText(t, read, { guild, server, zone: await core.timezone(guild), notes });
  return { file: { name: transcriptName(t), data: utf8(text), contentType: "text/plain" }, read, text };
}

/** Get a copy's file: without staff notes. */
export async function copyFile(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket): Promise<BotFile | null> {
  return (await transcriptFile(ctx, core, guild, t, false))?.file ?? null;
}

/** The transcript job, queued as a ticket closes. */
export async function transcriptJob(job: Job, ctx: Ctx, core: TicketsCore): Promise<void> {
  const guild = job.guild;
  const t = await getTicket(ctx, guild, Number((job.data as { n?: number }).n));
  if (!t || t.status !== "closed" || t.transcript_message_id) return;
  const made = await transcriptFile(ctx, core, guild, t, true);
  if (!made) return;
  const s = await core.settings(guild);
  const state = await getState(ctx, guild);
  const people = made.read.messages.filter(message => !message.author.bot).length;
  if (!t.summary && people >= 3 && s.ai !== "off" && !aiOffToday(state.ai_off_day) && !burstOn(state)) {
    const text = made.text.length > 12_000 ? `${made.text.slice(0, 8_000)}\n…\n${made.text.slice(-4_000)}` : made.text;
    try {
      t.summary = fitText((await ctx.ai({ prompt: `${SUMMARY_PROMPT}\n\n${text}` })).text.trim(), 400);
    } catch (error) {
      core.log(`ticket #${t.number}: no summary: ${errorText(error)}`);
      if (/budget/i.test(errorText(error))) await saveState(ctx, guild, { ai_off_day: new Date().toISOString().slice(0, 10) });
    }
  }
  t.message_count = made.read.messages.length;
  await updateTicket(ctx, guild, t.number, { summary: t.summary, message_count: t.message_count });
  if (s.transcriptChannel) {
    const posted = await core.post({ guild, channel: s.transcriptChannel, purpose: "transcript" }, { ...logCard(t), files: [made.file] });
    if (posted.ok) t.transcript_message_id = posted.id;
  } else if (t.staff_message_id) {
    t.transcript_message_id = t.staff_message_id;
    await ctx.discord.edit(t.staff_message_id, { ...staffCard(t, s), files: [made.file] }, t.staff_channel_id).catch(error => core.log(`ticket #${t.number}: transcript not on its staff card: ${errorText(error)}`));
  }
  if (t.transcript_message_id) await updateTicket(ctx, guild, t.number, { transcript_message_id: t.transcript_message_id });
  if (TRANSCRIPT_DM) await ctx.discord.dm(t.opener_id, { content: TEXT.copyHere, files: [(await copyFile(ctx, core, guild, t)) ?? made.file] }).catch(() => undefined);
}
