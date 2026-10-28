// Tickets' code defaults: the kinds of ticket the panel offers (with their forms) and the words people see. What a bot
// owner asks for when the bot is made lands here ("add an Order ticket that asks for the order number", "say Thanks for
// reaching out"). What a server's staff change themselves (staff roles, log channel, threads or channels) is in
// settings.ts.

/** One question of a ticket type's form: a text box. 5 at most a type. */
export interface Question {
  /** Its key in the form: 1-40 letters, digits, - or _. */
  id: string;
  /** 45 characters at most. */
  label: string;
  /** "paragraph" for a long answer; "short" (one line) by default. */
  style?: "short" | "paragraph";
  /** true by default. */
  required?: boolean;
  placeholder?: string;
  /** Characters at most: 1,000 by default, 4,000 at most. */
  max?: number;
}

/** A kind of ticket: a button on the panel (or an option of its select), and the name of its tickets ("support-12"). */
export interface TicketType {
  /** 1-16 lowercase letters, digits and -: in customIds, its form's name and its tickets' names. Never change one in use. */
  id: string;
  /** What the panel's button says. */
  name: string;
  emoji: string;
  /** One line: under the select's option, and on the alert staff get. */
  description: string;
  /** Asked in a form before the ticket opens; none: it opens at once. Answers show on the ticket's first message. */
  questions?: readonly Question[];
}

/** The panel's ticket types, in order. Production bots ask most for support, order, appeal, report and partner. */
export const TICKET_TYPES: readonly TicketType[] = [
  { id: "support", name: "Support", emoji: "🛟", description: "Help with anything on this server." },
  {
    id: "report", name: "Report", emoji: "🚩", description: "Report a member or a problem to the staff.",
    questions: [
      { id: "who", label: "Who or what are you reporting?", max: 200 },
      { id: "what", label: "What happened?", style: "paragraph" },
    ],
  },
  {
    id: "appeal", name: "Appeal", emoji: "⚖️", description: "Appeal a warning, mute or ban.",
    questions: [
      { id: "action", label: "What are you appealing?", max: 200 },
      { id: "why", label: "Why should it be lifted?", style: "paragraph" },
    ],
  },
];

/** The panel staff post with `ticket panel`. */
export const PANEL = {
  title: "🎫 Need help?",
  text: "Open a ticket and the staff will answer you privately.",
  /** The select's placeholder, when there are more types than BUTTONS_UP_TO. */
  placeholder: "What is your ticket about?",
};

/** Up to this many types show as buttons; more as a select (25 at most). */
export const BUTTONS_UP_TO = 4;

/** A new ticket's first message. {user} mentions who opened it, {type} is its type's name, {number} its number. */
export const OPENED_TEXT = "Thanks for opening a ticket, {user}! Tell us what you need here: the staff will be with you soon.";

/** Said in the ticket when a staff member claims it. {staff} mentions them. */
export const CLAIMED_TEXT = "🙋 {staff} will help you with this ticket.";

/** The ticket type with this id, or undefined (a type taken out of TICKET_TYPES since). */
export function ticketType(id: string): TicketType | undefined {
  return TICKET_TYPES.find(type => type.id === id);
}

/** The manifest form of a type with questions: `tickets-<id>`. */
export function formName(type: TicketType): string {
  return `tickets-${type.id}`;
}
