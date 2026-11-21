// The server log's settings, as /settings shows them (in this order). Change a default here.
import type { Core, Settings, SettingValues } from "../core/index.ts";

export const SETTINGS = {
  logChannel: { kind: "channel", label: "Server log", empty: "No log", channelTypes: ["text"], help: "Deleted and edited messages, joins, role and server changes. Only staff should see it." },
  logDeletes: { kind: "toggle", label: "Log deleted messages", default: true },
  logEdits: { kind: "toggle", label: "Log edited messages", default: true },
  logJoins: { kind: "choice", label: "Log joins and leaves", default: "new", choices: { new: "Joins of new accounts", all: "Every join and leave", off: "Off" }, help: "Only when the bot can see joins." },
  logRoles: { kind: "toggle", label: "Log roles and staff actions", default: true, help: "Roles given or taken, and bans, unbans, kicks and timeouts staff make in Discord." },
  logServer: { kind: "toggle", label: "Log server changes", default: true },
  // A group's own channel (entries.ts GROUPS): empty, its entries post in the server log. Nothing is logged without one.
  messagesChannel: { kind: "channel", label: "Channel for messages", empty: "The server log", channelTypes: ["text"], help: "Deleted and edited messages post here instead of the server log." },
  joinsChannel: { kind: "channel", label: "Channel for joins and leaves", empty: "The server log", channelTypes: ["text"], help: "Joins and leaves post here instead of the server log." },
  rolesChannel: { kind: "channel", label: "Channel for roles and staff actions", empty: "The server log", channelTypes: ["text"], help: "Role changes, bans, kicks and timeouts post here instead of the server log." },
  serverChannel: { kind: "channel", label: "Channel for server changes", empty: "The server log", channelTypes: ["text"], help: "Channel, role, permission, webhook and bot changes post here instead of the server log." },
  logSkip: { kind: "channels", label: "Channels the log skips" },
  keepText: { kind: "duration", label: "Keep message text for", default: 86_400_000, min: 3_600_000, max: 3 * 86_400_000, help: "How long the bot keeps what messages say. A message deleted or edited after this isn't logged. With moderation in the bot, its setting is used." },
} as const satisfies Settings;

export type LogsCore = Core<typeof SETTINGS>;
export type LogsSettings = SettingValues<typeof SETTINGS>;
