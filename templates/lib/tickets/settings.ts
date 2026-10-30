// Tickets' settings, as the Tickets page of /settings shows them (in this order): what each server's staff change.
// Change a default here; add a setting here and read it with `(await core.settings(guild)).<key>`. Ticket types,
// panels and words are code (config.ts). One "{Type} team" setting is made for each ticket type.
import type { Core, Settings } from "../core/index.ts";
import { TICKET_TYPES } from "./config.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;

/** The "{Type} team" setting's key: who handles that type instead of Ticket staff. */
export const teamKey = (type: string) => `team_${type}` as const;

type Team = { kind: "roles"; label: string; max: number; help: string };
const TEAMS = Object.fromEntries(TICKET_TYPES.map(type => [teamKey(type.id), {
  kind: "roles", label: `${type.name} team`, max: 10, help: `Who handles ${type.name} tickets. Empty: Ticket staff.`,
}])) as Record<`team_${string}`, Team>;

export const SETTINGS = {
  staffRoles: { kind: "roles", label: "Ticket staff", max: 10, help: "They can join, claim, close and add people. The owner and General's staff roles can too." },
  logChannel: { kind: "channel", label: "Staff channel", empty: "None (pinged staff are added to each ticket)", channelTypes: ["text"], help: "Keep it staff-only. New tickets show up here with buttons to join them." },
  transcriptChannel: { kind: "channel", label: "Transcripts channel", empty: "The staff channel", channelTypes: ["text"], help: "Keep it staff-only." },
  where: { kind: "choice", label: "Tickets are", default: "thread", choices: { thread: "Private threads in the panel's channel", channel: "Private channels" }, help: "Open tickets keep their own." },
  category: { kind: "channel", label: "Category for ticket channels", empty: "None", channelTypes: ["category"], help: "Only when tickets are private channels." },
  ...TEAMS,
  maxOpen: { kind: "number", label: "Open tickets per type", default: 1, min: 1, max: 5, integer: true, help: "How many tickets of one type a person may have open at once." },
  blockedRole: { kind: "role", label: "Can't open tickets", empty: "Nobody", help: "Give this role to someone who abuses tickets." },
  pingRole: { kind: "role", label: "Ping a role", empty: "Nobody", help: "Pinged for every new ticket. The role must let anyone mention it." },
  ai: {
    kind: "choice", label: "AI", default: "answer", help: "The AI reads new tickets. It answers only from your FAQ, and a person is always one press away.",
    choices: { off: "Off", sort: "Sorts by urgency and sums up closed tickets", answer: "Also answers first from your FAQ" },
  },
  faqChannel: { kind: "channel", label: "FAQ channel", empty: "None", channelTypes: ["text"], help: "The AI reads its newest 50 messages. Add the bot to it. Embeds can't be read. Not used when this bot has the help desk, whose notes are the FAQ." },
  remindStaff: { kind: "duration", label: "Remind staff after", default: HOUR, min: 0, max: 7 * DAY, help: "0 turns reminders off." },
  quietClose: { kind: "duration", label: "Close quiet tickets after", default: 2 * DAY, min: 0, max: 30 * DAY, help: "Counts from the staff's last answer. The member is asked at half. 0 never closes them." },
  deleteAfter: { kind: "duration", label: "Delete closed channels after", default: DAY, min: HOUR, max: 30 * DAY, help: "Closed threads are locked and kept." },
  ratings: { kind: "toggle", label: "Ask for a rating", default: true },
  transcripts: { kind: "toggle", label: "Transcripts", default: true, help: "A file of each closed ticket's messages, for the staff." },
} as const satisfies Settings;

export type TicketsCore = Core<typeof SETTINGS>;
export type TicketSettings = Awaited<ReturnType<TicketsCore["settings"]>>;

/** A type's own team (its "{Type} team" roles), [] when none is set or the type has no setting (one taken out since). */
export const teamOf = (s: TicketSettings, type: string): string[] => (s as unknown as Record<string, string[] | undefined>)[teamKey(type)] ?? [];
