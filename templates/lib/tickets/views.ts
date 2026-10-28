// What tickets shows: the panel, a ticket's first message, the close confirm, staff's alert in the log channel. All
// Components V2 cards (core's `card`). Change the look and words here; the types and longer texts are in config.ts.
import type { LayoutMessage, Row } from "camel-bots";
import { COLORS, card, channelMention, escapeMarkdown, fillTemplate, fitText, roleMention, timestamp, userMention } from "../core/index.ts";
import { BUTTONS_UP_TO, OPENED_TEXT, PANEL, TICKET_TYPES, formName, ticketType } from "./config.ts";
import type { Answer, Ticket } from "./store.ts";

/** customIds: the panel's buttons are `tickets:open:<type>` (its select `tickets:open`), a ticket's `tickets:claim:<number>` and so on. */
export const OPEN = "tickets:open";
export const CLAIM = "tickets:claim";
export const CLOSE = "tickets:close";
export const CLOSE_YES = "tickets:close-yes";
export const JOIN = "tickets:join";

/** The panel: a button per type (with its form, if it has one), or a select when there are more than BUTTONS_UP_TO. */
export function panelMessage(): LayoutMessage {
  const types = TICKET_TYPES.slice(0, 25);
  const rows: Row[] = [];
  if (types.length <= BUTTONS_UP_TO) {
    for (let at = 0; at < types.length; at += 5) {
      rows.push({
        type: "row", components: types.slice(at, at + 5).map(type => ({
          type: "button" as const, customId: `${OPEN}:${type.id}`, label: type.name, emoji: type.emoji, style: "primary" as const,
          ...(type.questions?.length ? { modal: formName(type) } : {}),
        })),
      });
    }
  } else {
    rows.push({
      type: "row", components: [{
        type: "select", customId: OPEN, placeholder: PANEL.placeholder,
        options: types.map(type => ({ label: fitText(`${type.emoji} ${type.name}`, 100), value: type.id, description: fitText(type.description, 100) })),
      }],
    });
  }
  const list = types.length <= BUTTONS_UP_TO ? types.map(type => `${type.emoji} **${type.name}**: ${type.description}`).join("\n") : "";
  return card({ title: PANEL.title, text: [PANEL.text, list], rows });
}

/** A ticket's first message: who opened it, its form's answers, who claimed it, and Claim and Close while it is open. */
export function ticketCard(ticket: Ticket, staffRoles: readonly string[]): LayoutMessage {
  const type = ticketType(ticket.type);
  const open = ticket.status === "open";
  const text = [
    fillTemplate(OPENED_TEXT, { user: userMention(ticket.opener_id), type: type?.name ?? ticket.type, number: ticket.number }),
    ...answerLines(ticket.answers),
    open && !ticket.claimed_by && staffRoles.length ? `-# Staff: ${staffRoles.map(roleMention).join(" ")}` : "",
    ticket.claimed_by ? `🙋 Claimed by ${userMention(ticket.claimed_by)}` : "",
    open ? "" : `🔒 Closed by ${userMention(ticket.closed_by)} ${timestamp(ticket.closed_at)}`,
  ];
  const rows: Row[] = open ? [{
    type: "row", components: [
      { type: "button", customId: `${CLAIM}:${ticket.number}`, label: ticket.claimed_by ? "Claimed" : "Claim", emoji: "🙋", style: "primary", disabled: !!ticket.claimed_by },
      { type: "button", customId: `${CLOSE}:${ticket.number}`, label: "Close", emoji: "🔒", style: "danger" },
    ],
  }] : [];
  return card({ title: ticketTitle(ticket), text, rows, color: open ? COLORS.brand : COLORS.muted });
}

/** "🛟 Support ticket #12". */
export function ticketTitle(ticket: Ticket): string {
  const type = ticketType(ticket.type);
  return `${type?.emoji ?? "🎫"} ${type?.name ?? ticket.type} ticket #${ticket.number}`;
}

/** The private "are you sure" before a ticket closes. */
export function closeConfirm(ticket: Ticket): LayoutMessage {
  return card({
    title: `Close ticket #${ticket.number}?`, color: COLORS.bad, ephemeral: true,
    text: ticket.kind === "thread" ? "The thread is locked: nobody can write in it any more." : "Nobody can write here any more, and the channel is deleted a while later.",
    rows: [{ type: "row", components: [{ type: "button", customId: `${CLOSE_YES}:${ticket.number}`, label: "Close ticket", emoji: "🔒", style: "danger" }] }],
  });
}

/** Said in the ticket as it closes. */
export function closedText(ticket: Ticket, deleteAt: number | null): string {
  const after = deleteAt === null ? " This thread is locked now." : ` This channel is deleted ${timestamp(deleteAt)}.`;
  return `🔒 Ticket closed by ${userMention(ticket.closed_by)}.${after}`;
}

/** Staff's alert in the log channel: a new ticket, with a Join button (a private thread is hidden from staff until they join). */
export function staffAlert(ticket: Ticket, staffRoles: readonly string[]): LayoutMessage {
  const roles = staffRoles.length ? `${staffRoles.map(roleMention).join(" ")} ` : "";
  return card({
    title: `New ${ticketTitle(ticket)}`,
    text: [`${roles}**${escapeMarkdown(ticket.opener_name)}** opened ${channelMention(ticket.channel_id)}.`, ...answerLines(ticket.answers)],
    rows: [{ type: "row", components: [{ type: "button", customId: `${JOIN}:${ticket.number}`, label: "Join", emoji: "👋", style: "secondary" }] }],
  });
}

/** A form's answers, a paragraph each. Mentions typed in them are shown, not pinged (a ping would add people to a private thread). */
function answerLines(answers: readonly Answer[]): string[] {
  return answers.map(answer => `**${escapeMarkdown(answer.label)}**\n${noPings(answer.value)}`);
}

export function noPings(text: string): string {
  return text.replace(/<@/g, "<​@");
}
