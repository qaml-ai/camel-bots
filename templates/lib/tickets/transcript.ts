// A closed ticket's transcript: its messages read back from Discord (100 a page, newest first, while the event has
// time), written as a plain .txt file with the form's answers and staff notes, an AI summary of two sentences for the
// staff, and posted to the Transcripts channel (or onto the closed staff card). Get a copy makes the same file without
// the notes. It runs as a queued job: the summary is saved before anything is posted, so a retry doesn't write it again.
import type { BotFile, Ctx, FetchedMessage } from "camel-bots";
import { fitText, zonedParts, type Job } from "../core/index.ts";
import { PRIORITIES, SUMMARY_PROMPT, TEXT, TRANSCRIPT_DM, TRANSCRIPT_MAX } from "./config.ts";
import type { TicketsCore } from "./settings.ts";
import { getState, getTicket, save, type Ticket } from "./store.ts";
import { logCard, refreshCards, today, transcriptName, typeName } from "./cards.ts";
import { aiFailed, burstOn } from "./ai.ts";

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
async function transcriptFile(ctx: Ctx, core: TicketsCore, t: Ticket, notes: boolean) {
  const read = await readMessages(ctx, core, t.channel_id).catch(() => null);
  if (!read) return null;
  const server = (await ctx.discord.getServer(t.guild_id).catch(() => null))?.name ?? "this server";
  const text = transcriptText(t, read, { guild: t.guild_id, server, zone: await core.timezone(t.guild_id), notes });
  const file: BotFile = { name: transcriptName(t), data: utf8(text), contentType: "text/plain" };
  return { file, read, text };
}

/** Get a copy's file: without staff notes. */
export async function copyFile(ctx: Ctx, core: TicketsCore, t: Ticket): Promise<BotFile | null> {
  return (await transcriptFile(ctx, core, t, false))?.file ?? null;
}

/** Two sentences for the staff, when the AI is on and three or more people's messages are there; "" when not. */
async function summaryOf(ctx: Ctx, core: TicketsCore, t: Ticket, messages: readonly FetchedMessage[], text: string): Promise<string> {
  const s = await core.settings(t.guild_id), state = await getState(ctx, t.guild_id);
  if (t.summary || messages.filter(message => !message.author.bot).length < 3 || s.ai === "off" || state.ai_off_day === today() || burstOn(state)) return t.summary;
  const prompt = `${SUMMARY_PROMPT}\n\n${text.length > 12_000 ? `${text.slice(0, 8_000)}\n…\n${text.slice(-4_000)}` : text}`;
  return ctx.ai({ prompt }).then(reply => fitText(reply.text.trim(), 400), error => aiFailed(ctx, core, t.guild_id, error).then(() => ""));
}

/** The transcript job, queued as a ticket closes: the log card in the Transcripts channel, else the file on the staff card. */
export async function transcriptJob(job: Job, ctx: Ctx, core: TicketsCore): Promise<void> {
  const t = await getTicket(ctx, job.guild, Number((job.data as { n?: number }).n));
  const made = t?.status === "closed" && !t.transcript_message_id ? await transcriptFile(ctx, core, t, true) : null;
  if (!t || !made) return;
  // Saved before anything is posted: a retry doesn't ask the AI again.
  await save(ctx, t, { summary: await summaryOf(ctx, core, t, made.read.messages, made.text), message_count: made.read.messages.length });
  const channel = (await core.settings(t.guild_id)).transcriptChannel;
  if (channel) {
    const posted = await core.post({ guild: t.guild_id, channel, purpose: "transcript" }, { ...logCard(t), files: [made.file] });
    if (posted.ok) await save(ctx, t, { transcript_message_id: posted.id });
  } else if (t.staff_message_id) {
    await save(ctx, t, { transcript_message_id: t.staff_message_id });
    await refreshCards(ctx, core, { ...t, message_id: "" }, [made.file]);
  }
  if (TRANSCRIPT_DM) await ctx.discord.dm(t.opener_id, { content: TEXT.copyHere, files: [(await copyFile(ctx, core, t)) ?? made.file] }).catch(() => undefined);
}
