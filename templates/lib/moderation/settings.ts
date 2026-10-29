// Moderation's settings, as /settings shows them (in this order). Change a default here. The rules themselves are in
// /mod rules (a list with its own fields), not here.
import type { Core, Settings, SettingValues } from "../core/index.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;

export const SETTINGS = {
  alertChannel: { kind: "channel", label: "Mod alerts", empty: "Made for you on the first card", channelTypes: ["text"], help: "Staff-only cards about what the bot did, with buttons." },
  notice: { kind: "toggle", label: "Say why in the channel", default: true, help: "A short note where the message was. It deletes itself after 15 seconds." },
  dm: { kind: "toggle", label: "Tell them by DM", default: true, help: "What happened and what comes next, with an Appeal button." },
  unsure: { kind: "toggle", label: "Ask staff when unsure", default: true, help: "When the AI isn't sure, it leaves the message and asks on a card. 20 an hour at most." },
  ai: { kind: "toggle", label: "AI check", default: true, help: "Checks the AI rules. Uses the bot's AI budget, about 4 cents per 1,000 messages." },
  pingRole: { kind: "role", label: "Ping a role", empty: "Nobody", help: "Urgent cards also ping this role. The role must allow anyone to mention it." },
  trustedRoles: { kind: "roles", label: "Roles the rules skip", help: "Staff and the owner are always skipped." },
  skipChannels: { kind: "channels", label: "Channels the rules skip", help: "Mod alerts and Server log are always skipped." },
  steps: { kind: "text", label: "Strike steps", default: "2 = 10m, 3 = 1h, 4 = 1d, 5 = 7d", max: 100, help: "At how many strikes what happens: a time is a timeout, or kick or ban (6 = ban)." },
  strikesLast: { kind: "duration", label: "Strikes last", default: 30 * DAY, min: DAY, max: 365 * DAY, help: "Each strike goes away this long after it was given." },
  appeals: { kind: "choice", label: "Appeals", default: "on", choices: { on: "On", nobans: "On, but not for bans", off: "Off" } },
  appealChannel: { kind: "channel", label: "Appeals channel", empty: "Same as Mod alerts", channelTypes: ["text"] },
  raid: { kind: "choice", label: "Raid protection", default: "act", choices: { act: "Alert and act", watch: "Alert staff only", off: "Off" } },
  raidJoins: { kind: "number", label: "Joins that start a raid", default: 10, min: 3, max: 500, integer: true, help: "In one minute, and 4 times the usual. Only when the bot can see joins." },
  newAccount: { kind: "duration", label: "New account means younger than", default: 7 * DAY, min: HOUR, max: 90 * DAY, help: "In a raid, new accounts are held and treated strictly." },
  raidLock: { kind: "choice", label: "Lock channels in a raid", default: "ask", choices: { ask: "Ask, then lock after 5 minutes", never: "Only when staff press Lock", now: "Right away" } },
  lockChannels: { kind: "channels", label: "Channels to lock", help: "Empty: the 15 busiest of the last day." },
  lockFor: { kind: "duration", label: "Lockdowns last", default: 30 * 60_000, min: 5 * 60_000, max: DAY, help: "It always ends by itself." },
  logChannel: { kind: "channel", label: "Server log", empty: "No log", channelTypes: ["text"], help: "Deleted and edited messages, joins, role and server changes." },
  logDeletes: { kind: "toggle", label: "Log deleted messages", default: true },
  logEdits: { kind: "toggle", label: "Log edited messages", default: true },
  logJoins: { kind: "choice", label: "Log joins and leaves", default: "new", choices: { new: "Only new accounts", all: "Everyone", off: "Off" }, help: "Only when the bot can see joins." },
  logRoles: { kind: "toggle", label: "Log role changes", default: true, help: "Also bans, kicks and timeouts staff give in Discord." },
  logServer: { kind: "toggle", label: "Log server changes", default: true },
  logSkip: { kind: "channels", label: "Channels the log skips" },
  keepText: { kind: "duration", label: "Keep message text for", default: DAY, min: HOUR, max: 3 * DAY, help: "For logs, undo and context. Then it's deleted." },
  allowedSites: { kind: "text", label: "Allowed sites", default: "youtube.com, youtu.be, tenor.com, giphy.com, twitch.tv, imgur.com, reddit.com, x.com, twitter.com, wikipedia.org, github.com, spotify.com", max: 1000, help: "For the links and invites checks. discord.gg/yourcode allows that invite." },
  blockedWords: { kind: "text", label: "This server's blocked words", default: "", max: 1000, help: "Comma-separated." },
  allowedWords: { kind: "text", label: "Words never blocked", default: "", max: 1000, help: "Takes a built-in word out for this server (a reclaimed word, a name)." },
  mentionLimit: { kind: "number", label: "People one message may mention", default: 5, min: 1, max: 50, integer: true },
  floodLimit: { kind: "number", label: "Messages in 8 seconds", default: 6, min: 3, max: 30, integer: true },
  repeatLimit: { kind: "number", label: "Same message this many times", default: 3, min: 2, max: 20, integer: true, help: "Within 60 seconds." },
} as const satisfies Settings;

/** The settings only lockdown uses (LOCKDOWN in config.ts): hidden while it's off. */
export const LOCK_SETTINGS = ["raidLock", "lockChannels", "lockFor"] as const;

export type ModCore = Core<typeof SETTINGS>;
export type ModSettings = SettingValues<typeof SETTINGS>;
