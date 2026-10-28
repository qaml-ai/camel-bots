// A closed ticket's transcript: its messages read back (fetchMessages, a page of 100 at a time, newest first) while the
// event has time, written as a text file and posted to the log channel. MAX_MESSAGES and the time left cut it; the
// file and the post say so when the oldest were left out.
import type { Ctx, FetchedMessage, LayoutMessage } from "camel-bots";
import { COLORS, errorText, escapeMarkdown, plural } from "../core/index.ts";
import type { TicketsCore } from "./settings.ts";
import type { Ticket } from "./store.ts";
import { ticketTitle } from "./views.ts";

/** The newest messages a transcript keeps. */
export const MAX_MESSAGES = 1_000;
const PAGE = 100;
/** Time kept back from reading, to post the file and lock the ticket. */
const ROOM_MS = 8_000;

/** Read the ticket's messages, oldest first, and post them to `channel` as a file. */
export async function postTranscript(ctx: Ctx, core: TicketsCore, guild: string, ticket: Ticket, closedBy: string, channel: string) {
  let read: { messages: FetchedMessage[]; complete: boolean; problem?: string };
  try {
    read = await readMessages(ctx, core, ticket.channel_id);
  } catch (error) {
    read = { messages: [], complete: false, problem: errorText(error) };
  }
  const name = `${ticket.type}-${ticket.number}.txt`;
  const summary = read.problem
    ? `I couldn't read its messages: ${read.problem}`
    : `${plural(read.messages.length, "message")}${read.complete ? "" : " (the oldest left out)"}`;
  const message: LayoutMessage = {
    layout: [{
      type: "container", accentColor: COLORS.muted, components: [
        { type: "text", content: `## 🗂️ ${ticketTitle(ticket)} closed` },
        { type: "text", content: `Opened by **${escapeMarkdown(ticket.opener_name)}**, closed by **${escapeMarkdown(closedBy)}** · ${summary}` },
        ...(read.problem ? [] : [{ type: "file" as const, url: `attachment://${name}` }]),
      ],
    }],
    ...(read.problem ? {} : { files: [{ name, data: utf8(transcriptText(ticket, closedBy, read.messages, read.complete)), contentType: "text/plain" }] }),
  };
  return core.post({ guild, channel, purpose: "transcript" }, message);
}

/** Up to MAX_MESSAGES of a channel's newest messages, oldest first; `complete` false when older ones were left. */
export async function readMessages(ctx: Ctx, core: TicketsCore, channel: string): Promise<{ messages: FetchedMessage[]; complete: boolean }> {
  const pages: FetchedMessage[][] = [];
  let before: string | undefined;
  for (let count = 0; count < MAX_MESSAGES;) {
    if (core.timeLeft() < ROOM_MS) return { messages: pages.reverse().flat(), complete: false };
    const page = await ctx.discord.fetchMessages(channel, { limit: PAGE, ...(before ? { before } : {}) });
    pages.push(page);
    count += page.length;
    if (page.length < PAGE || !page[0]) return { messages: pages.reverse().flat(), complete: true };
    before = page[0].id;
  }
  return { messages: pages.reverse().flat(), complete: false };
}

/** The file's text: who opened and closed it, the form's answers, then a line per message. */
export function transcriptText(ticket: Ticket, closedBy: string, messages: readonly FetchedMessage[], complete: boolean): string {
  const lines = [
    ticketTitle(ticket),
    `Opened by ${ticket.opener_name} (${ticket.opener_id}) on ${when(ticket.opened_at)}`,
    `Closed by ${closedBy} on ${when(ticket.closed_at)}`,
    ...(ticket.claimed_by ? [`Claimed by ${ticket.claimed_by}`] : []),
    ...ticket.answers.map(answer => `${answer.label}: ${answer.value}`),
    ...(complete ? [] : [`(Older messages were left out: this keeps the newest ${messages.length}.)`]),
    "",
  ];
  for (const message of messages) {
    const text = message.content.trim() || (message.attachments?.length ? "" : "(no text)");
    lines.push(`[${when(message.at)}] ${message.author.name}${message.author.bot ? " (bot)" : ""}: ${text}`);
    for (const file of message.attachments ?? []) lines.push(`  📎 ${file.name}: ${file.url}`);
  }
  return `${lines.join("\n")}\n`;
}

/** "2026-10-28 14:05 UTC". */
function when(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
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
