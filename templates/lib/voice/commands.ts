// Voice's slash commands, and how people type them: every line of copy names a command through commandWords, so
// renaming one here changes it everywhere.
import type { Command } from "camel-bots";
import type { VoiceCore } from "./settings.ts";

export const GROUP = "voice";

/** Each command's name, as its handler and the copy read it. */
export const NAMES = {
  join: "join", leave: "leave", ignoreMe: "ignore-me", ignore: "ignore", forgetMe: "forget-me", forget: "forget", notes: "notes",
} as const;

/**
 * How people type its commands now, in backticks, for copy: `/join` in a bot of voice alone, `/voice join` once it has
 * another template module (core.command follows how compose registered them: founder decision #6). A command moved out
 * of the group (README.md, "Command names") is named as it is.
 */
export function commandWords(core: VoiceCore): Record<keyof typeof NAMES, string> {
  const typed = (name: string) => `\`/${core.command(name)}\``;
  return {
    join: typed(NAMES.join), leave: typed(NAMES.leave), ignoreMe: typed(NAMES.ignoreMe), ignore: typed(NAMES.ignore),
    forgetMe: typed(NAMES.forgetMe), forget: typed(NAMES.forget), notes: typed(NAMES.notes),
  };
}
export type CommandWords = ReturnType<typeof commandWords>;

/** `voice forget`'s choices. */
export const FORGET = { calls: "calls", notes: "notes", all: "all" } as const;

export const COMMAND_LIST: Command[] = [
  {
    name: NAMES.join, group: GROUP, description: "Join your voice channel, or the one you pick",
    options: [{ name: "channel", description: "A voice channel", type: "channel", channelTypes: ["voice"] }],
  },
  { name: NAMES.leave, group: GROUP, description: "Leave the voice call" },
  { name: NAMES.ignoreMe, group: GROUP, description: "Stop me hearing you in calls here, or undo it", ephemeral: true },
  {
    name: NAMES.ignore, group: GROUP, description: "Stop me hearing a member in calls, or undo it", requires: ["timeout"], ephemeral: true,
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
