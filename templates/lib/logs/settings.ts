// The server log's settings, as /settings shows them (in this order). Change a default here.
import type { Core, Settings, SettingValues } from "../core/index.ts";

export const SETTINGS = {
  logChannel: { kind: "channel", label: "Server log", empty: "No log", channelTypes: ["text"], help: "Deleted and edited messages, joins, role and server changes. Only staff should see it." },
  logDeletes: { kind: "toggle", label: "Log deleted messages", default: true },
  logEdits: { kind: "toggle", label: "Log edited messages", default: true },
  logJoins: { kind: "choice", label: "Log joins and leaves", default: "new", choices: { new: "Only new accounts", all: "Everyone", off: "Off" }, help: "Only when the bot can see joins." },
  logRoles: { kind: "toggle", label: "Log role changes", default: true, help: "Also bans, kicks and timeouts staff give in Discord." },
  logServer: { kind: "toggle", label: "Log server changes", default: true },
  logSkip: { kind: "channels", label: "Channels the log skips" },
  keepText: { kind: "duration", label: "Keep message text for", default: 86_400_000, min: 3_600_000, max: 3 * 86_400_000, help: "To show what deleted messages said. Then it's deleted. With moderation in the bot, its setting is the one used." },
} as const satisfies Settings;

export type LogsCore = Core<typeof SETTINGS>;
export type LogsSettings = SettingValues<typeof SETTINGS>;
