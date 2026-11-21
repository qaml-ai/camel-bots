// Voice's settings, as /settings shows them on its "Voice" page (in this order): what each server's staff change.
// Change a default here. The character, its name and its voice are the bot owner's, in code (persona.ts, config.ts).
// Help is fixed text, so it names commands by their own name: whether they sit in a group depends on the bot.
import type { Ctx } from "camel-bots";
import type { Core, Settings } from "../core/index.ts";
import { TALKS, TEXT_REPLIES } from "./config.ts";
import { dropLines } from "./notes.ts";

const MINUTE = 60_000;

export const SETTINGS = {
  serverNotes: {
    kind: "text", label: "What it should know", default: "", max: 1_000,
    help: "Facts about this server it can use, like rules, events, inside jokes and who's who. Anyone may hear them.",
  },
  textReplies: {
    kind: "toggle", label: "Answers when typed to", default: true,
    help: "When someone mentions it or replies to it in a channel it's in, it answers in writing, as the same character.",
  },
  memory: {
    kind: "toggle", label: "Remembers when asked", default: true,
    help: "It keeps short notes about people who ask it to remember something about themselves. Anyone can clear theirs with its forget-me command.",
  },
  idleLeave: {
    kind: "duration", label: "Leaves a quiet call after", default: 15 * MINUTE, min: 0, max: 240 * MINUTE,
    help: "When people in a call haven't talked to it for this long, it leaves. Type 0 to keep it in until camel's own limits (30 minutes of silence, 4 hours).",
  },
  hint: {
    kind: "toggle", label: "How-to line in calls", default: true,
    help: "When it joins a call, one small line in the call's chat says how to talk to it, send it away, or stop it hearing you. At most every 6 hours.",
  },
  notes: {
    kind: "toggle", label: "Takes notes of calls", default: false,
    help: "Keeps what's said in calls as text for 7 days to summarize them. It says so at the start of every call. People who spoke get a summary with its notes command.",
  },
  notesChannel: {
    kind: "channel", label: "Where call notes go", channelTypes: ["text", "announcement"],
    help: "After each call, a summary goes here. Pick a channel for the people who use these calls. Empty means only its notes command.",
  },
} as const satisfies Settings;

export type VoiceSettings = typeof SETTINGS;
export type VoiceCore = Core<VoiceSettings>;

/** Settings another module owns, or that this bot doesn't use. Shared by /settings and the dashboard. */
export function hiddenSettings(core: VoiceCore): Array<keyof VoiceSettings> {
  const character = core.module("character") !== null;
  const textElsewhere = !TEXT_REPLIES || character || core.module("helpdesk") !== null;
  return [
    ...(character ? (["serverNotes", "memory"] as const) : []),
    ...(textElsewhere ? (["textReplies"] as const) : []),
    ...(TALKS ? [] : (["idleLeave"] as const)),
  ];
}

/** Turning notes off deletes every line and summary kept in that server. */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: VoiceCore): Promise<void> {
  if (changed.includes("notes") && !(await core.settings(guild)).notes) await dropLines(ctx, guild);
}
