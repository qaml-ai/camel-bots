// Moderation: staff commands (warn, timeout, kick, ban, purge…), warnings that add up to a timeout, kick or ban, a mod
// log, and automod on every message (cheap checks in code, then one AI check). README.md says what to change where.
import type { Command } from "camel-bots";
import { defineModule, formatDuration } from "../core/index.ts";
import { BLOCKED_WORDS } from "./config.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS } from "./store.ts";
import { automod } from "./automod.ts";
import { ladder, stepText } from "./strikes.ts";
import {
  banCommand, kickCommand, purgeCommand, timeoutCommand, unbanCommand, unwarnCommand, warnCommand, warningsCommand, type CommandHandler,
} from "./commands.ts";

const member = (description: string) => ({ name: "member", description, type: "user", required: true }) as const;
// The reason goes in the server's audit log, the mod log and the member's DM.
const reason = { name: "reason", description: "Why", type: "string" } as const;

// Each needs the Discord permission its action does (warnings lead to timeouts): Discord hides it from everyone else.
// Their names, descriptions and options count towards Discord's 8,000 characters for all of a bot's commands.
const COMMANDS: Command[] = [
  { name: "warn", group: "mod", description: "Warn a member", requires: ["timeout"], ephemeral: true, options: [member("Who"), { ...reason, required: true }] },
  { name: "warnings", group: "mod", description: "A member's active warnings", requires: ["timeout"], ephemeral: true, options: [member("Whose")] },
  { name: "unwarn", group: "mod", description: "Remove a warning, or all of a member's", requires: ["timeout"], ephemeral: true, options: [member("Whose"), { name: "number", description: "Which one (none: all)", type: "integer" }] },
  { name: "timeout", group: "mod", description: "Time a member out", requires: ["timeout"], ephemeral: true, options: [member("Who"), { name: "duration", description: "10m, 2h, 1d (0 lifts it)", type: "string", required: true }, reason] },
  { name: "kick", group: "mod", description: "Kick a member", requires: ["kick"], ephemeral: true, options: [member("Who"), reason] },
  { name: "ban", group: "mod", description: "Ban someone", requires: ["ban"], ephemeral: true, options: [member("Who"), reason, { name: "days", description: "Days of their messages to delete (0-7)", type: "integer" }] },
  { name: "unban", group: "mod", description: "Unban someone", requires: ["ban"], ephemeral: true, options: [member("Who"), reason] },
  { name: "purge", group: "mod", description: "Delete recent messages here", requires: ["manageMessages"], ephemeral: true, options: [{ name: "count", description: "How many (1-100)", type: "integer", required: true }, { ...member("Only theirs"), required: false }] },
];

const HANDLERS: Readonly<Record<string, CommandHandler>> = {
  warn: warnCommand, warnings: warningsCommand, unwarn: unwarnCommand, timeout: timeoutCommand,
  kick: kickCommand, ban: banCommand, unban: unbanCommand, purge: purgeCommand,
};

export default defineModule({
  id: "moderation",
  title: "Moderation",
  description: "Warnings that add up, staff commands, a mod log and automod.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // Automod lets staff be (core.isStaff), so /settings shows the server's staff roles.
  staff: true,
  // moderation: timeouts, kicks and bans, and reading members' roles; messages: deleting anyone's messages, and DMs;
  // history: reading a channel's messages to purge them.
  manifest: { moderation: true, messages: true, history: true, commands: COMMANDS },

  async message(event, ctx, core) {
    // A filter reads every message on purpose: those addressed to other camel bots (forOtherBot) too.
    return automod(event, ctx, core);
  },

  async command(event, ctx, core) {
    await HANDLERS[event.name]?.(event, ctx, core);
  },

  async panelText(guild, ctx, core) {
    const settings = await core.settings(guild);
    const steps = ladder(settings).reverse().map(step => `${step.at} → ${stepText(step)}`);
    const lasts = settings.warnExpiry ? `warnings last ${formatDuration(settings.warnExpiry)}` : "warnings never expire";
    return `**Strikes**: ${steps.length ? steps.join(" · ") : "warnings only"} (${lasts}).\n-# The bot's own blocked words: ${BLOCKED_WORDS.length} (lib/moderation/config.ts).`;
  },
});
