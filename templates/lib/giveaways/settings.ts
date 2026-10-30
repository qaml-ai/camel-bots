// Giveaways' settings, as /settings shows them (in this order). Change a default here; add a setting here and read it
// with `(await core.settings(guild)).<key>`. They are read live: a change applies from the next Join or draw.
import type { Core, Settings } from "../core/index.ts";

const DAY = 86_400_000;

export const SETTINGS = {
  channel: { kind: "channel", label: "Giveaway channel", empty: "Where the command is used", channelTypes: ["text", "announcement"], help: "Where giveaways go unless the command picks a channel. The bot must be added there." },
  pingRole: { kind: "role", label: "Ping a role", empty: "No ping", help: "This role is pinged when a giveaway starts. Discord pings it only if the role lets anyone mention it." },
  logChannel: { kind: "channel", label: "Staff log", empty: "No log", channelTypes: ["text"], help: "Where the bot notes each start, end, redraw and claim." },
  accountAge: { kind: "duration", label: "Account age to enter", default: 7 * DAY, min: 0, max: 365 * DAY, help: "New Discord accounts can't enter until they're this old. This stops most alts. 0 lets anyone in." },
  memberAge: { kind: "duration", label: "Time in the server to enter", default: 0, min: 0, max: 365 * DAY, help: "How long someone must be in the server before they can enter. 0 lets them enter right after they join." },
  blockedRoles: { kind: "roles", label: "Roles that can't enter", max: 10, help: "Members with any of these can't enter." },
  bonusRoles: { kind: "roles", label: "Roles with extra entries", max: 10, help: "Members with any of these get extra entries." },
  bonusEntries: { kind: "number", label: "Extra entries for those roles", default: 1, min: 1, max: 10, integer: true, help: "How many extra entries those roles give." },
  claimTime: { kind: "duration", label: "Time to claim a prize", default: 0, min: 0, max: 30 * DAY, help: "0 means no claiming. Otherwise winners press Claim in time, or a new winner is drawn." },
  message: { kind: "text", label: "Winner message", default: "🎉 Congratulations {winners}! You won **{prize}**.", max: 300, help: "{winners} mentions the winners. {prize} is the prize. {host} is the host's name." },
} as const satisfies Settings;

export type GiveawaysCore = Core<typeof SETTINGS>;
export type GiveawaySettings = Awaited<ReturnType<GiveawaysCore["settings"]>>;
