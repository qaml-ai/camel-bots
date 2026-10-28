// Tickets' settings, as /settings shows them (in this order): what each server's staff change. Change a default here;
// add a setting here and read it with `(await core.settings(guild)).<key>`. The ticket types are in config.ts.
import type { Core, Settings } from "../core/index.ts";

export const SETTINGS = {
  staffRoles: { kind: "roles", label: "Ticket staff roles", max: 10, help: "Named on new tickets and let into ticket channels. They (and General's staff roles) may claim and close tickets." },
  logChannel: { kind: "channel", label: "Log channel", empty: "None", channelTypes: ["text"], help: "New tickets (with a Join button for staff) and transcripts go here. Keep it staff-only." },
  where: { kind: "choice", label: "Tickets are", default: "thread", choices: { thread: "Private threads in the panel's channel", channel: "Private channels (in the category below)" } },
  category: { kind: "channel", label: "Ticket category", empty: "None", channelTypes: ["category"], help: "Where private ticket channels go." },
  maxOpen: { kind: "number", label: "Open tickets of a type", default: 1, min: 1, max: 10, integer: true, help: "How many tickets of each type one person may have open at once." },
  deleteAfter: { kind: "duration", label: "Delete closed channels after", default: 3_600_000, min: 60_000, max: 7 * 86_400_000, help: "Ticket channels only: a closed thread is locked and kept." },
  transcripts: { kind: "toggle", label: "Transcripts", default: true, help: "Post a closed ticket's messages to the log channel as a file." },
} as const satisfies Settings;

export type TicketsCore = Core<typeof SETTINGS>;
export type TicketSettings = Awaited<ReturnType<TicketsCore["settings"]>>;
