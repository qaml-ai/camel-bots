// Voice's slash commands, and how people type them: every line of copy names a command through COMMANDS, so renaming
// one here changes it everywhere.
import type { Command } from "camel-bots";
import { CHARACTER } from "./persona.ts";

export const GROUP = "voice";

/** Each command's name, as its handler and COMMANDS read it. */
export const NAMES = {
  join: "join", leave: "leave", ignoreMe: "ignore-me", ignore: "ignore", forgetMe: "forget-me", forget: "forget", notes: "notes",
} as const;

/**
 * How people type a command. On camel's shared app a bot's commands sit under its name (BOT_NAME, "mochi"); on its own
 * app they are top level, so BOT_NAME is "" there. GROUPED: false while voice is the bot's only template module, since
 * compose then registers its commands without their group (`/mochi join`); set it to true once the bot has another
 * template module, when they become `/mochi voice join` (core's COMMAND_NAMES, founder decision #6).
 */
export const BOT_NAME: string = CHARACTER.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
export const GROUPED: boolean = false;

const typed = (name: string) => `/${[BOT_NAME, GROUPED ? GROUP : "", name].filter(Boolean).join(" ")}`;

/** "/mochi join", for copy (copy.ts puts them in backticks). */
export const COMMANDS = Object.fromEntries(Object.entries(NAMES).map(([key, name]) => [key, typed(name)])) as Record<keyof typeof NAMES, string>;

/** `voice forget`'s choices. */
export const FORGET = { calls: "calls", notes: "notes", all: "all" } as const;

export const COMMAND_LIST: Command[] = [
  {
    name: NAMES.join, group: GROUP, description: "Join your voice channel, or the one you pick",
    options: [{ name: "channel", description: "A voice channel", type: "channel", channelTypes: ["voice"] }],
  },
  { name: NAMES.leave, group: GROUP, description: "Leave the voice call" },
  { name: NAMES.ignoreMe, group: GROUP, description: "Stop me hearing you in voice calls here, or undo it", ephemeral: true },
  {
    name: NAMES.ignore, group: GROUP, description: "Stop me hearing a member in voice calls, or undo it", requires: ["timeout"], ephemeral: true,
    options: [{ name: "member", description: "Who", type: "user", required: true }],
  },
  { name: NAMES.forgetMe, group: GROUP, description: "Forget what I saved about you", ephemeral: true },
  {
    name: NAMES.forget, group: GROUP, description: "Forget this server's call memory or notes", requires: ["manageServer"], ephemeral: true,
    options: [{
      name: "what", description: "What to forget", type: "string", required: true,
      choices: [{ name: "Call memory", value: FORGET.calls }, { name: "Saved notes", value: FORGET.notes }, { name: "Everything", value: FORGET.all }],
    }],
  },
  { name: NAMES.notes, group: GROUP, description: "Notes from the last voice call", ephemeral: true },
];
