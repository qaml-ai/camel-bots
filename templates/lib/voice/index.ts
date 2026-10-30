// Voice: a character people talk with in Discord voice calls. It joins by itself, camel's realtime voice talks as its
// persona (instructions.ts), its agent does look-ups, notes and scores with this module's tools, and this code does the
// text side: commands, what's said in calls (speech.ts), text replies, call notes. README.md says what to change where.
import type { CommandEvent, Ctx, Manifest } from "camel-bots";
import { defineModule } from "../core/index.ts";
import { QUIET_TIMER, callIn, joinCommand, leaveCommand, quietTimer } from "./calls.ts";
import { CRISIS_TIMER, crisisTimer, textReply } from "./chat.ts";
import { COMMAND_LIST, NAMES, commandWords } from "./commands.ts";
import { AUTO_JOIN, CONTEXT_TOKENS, TALKS, TEXT_REPLIES } from "./config.ts";
import { PANEL } from "./copy.ts";
import { FORGET_TIMER, forgetCommand, forgetMeCommand, forgetTimer } from "./forget.ts";
import { ignoreMeCommand, ignoreMemberCommand } from "./ignore.ts";
import { INSTRUCTIONS } from "./instructions.ts";
import { dropLines, notesCommand, notesTimer, NOTES_TIMER } from "./notes.ts";
import { CHARACTER } from "./persona.ts";
import { SETTINGS, type VoiceCore } from "./settings.ts";
import { onSpeech } from "./speech.ts";
import { MIGRATIONS } from "./store.ts";
import { TOOL_NAMES, TOOLS } from "./tools.ts";

// The manifest: it listens and (TALKS) talks, joins by itself (AUTO_JOIN), answers to its names (camel adds the bot's
// own; in a group call it answers only turns that name it, or someone already talking with it), and gets only the
// messages addressed to it (its text replies). Its agent is the bot's first (firstAgent): camel's voice speaks as
// it, and asks it for anything beyond talk.
const MANIFEST: Manifest = {
  listen: true,
  ...(TALKS ? { speak: true } : {}),
  ...(AUTO_JOIN === false ? {} : { autoJoin: AUTO_JOIN === true ? true : [...AUTO_JOIN] }),
  wakeWords: [...CHARACTER.names],
  ...(TEXT_REPLIES ? { messageEvents: "addressed" as const } : {}),
  agents: { voice: { instructions: INSTRUCTIONS, builtins: ["web"], tools: TOOL_NAMES, thinking: "off", limits: { maxSeconds: 60, maxUsd: 0.05, contextTokens: CONTEXT_TOKENS } } },
  commands: COMMAND_LIST,
};

/** Each command's handler, by its name (commands.ts). Its commands are for servers: Discord shows them nowhere else. */
const COMMAND_HANDLERS: Record<string, (event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string) => Promise<unknown>> = {
  [NAMES.join]: joinCommand, [NAMES.leave]: leaveCommand, [NAMES.ignoreMe]: ignoreMeCommand, [NAMES.ignore]: ignoreMemberCommand,
  [NAMES.forgetMe]: forgetMeCommand, [NAMES.forget]: forgetCommand, [NAMES.notes]: notesCommand,
};

export default defineModule({
  id: "voice",
  title: "Voice",
  description: "A character people talk with in voice calls: games, notes people ask it to keep, optional call notes.",
  firstAgent: true,
  timezone: true,
  migrations: MIGRATIONS,
  settings: SETTINGS,
  manifest: MANIFEST,
  tools: TOOLS,
  async command(event, ctx, core) {
    if (event.guild) await COMMAND_HANDLERS[event.name]?.(event, ctx, core, event.guild);
  },

  speech: onSpeech,
  ...(TEXT_REPLIES ? { message: textReply } : {}),

  async timer(timer, ctx, core) {
    if (timer.kind === NOTES_TIMER) await notesTimer(timer, ctx, core);
    if (timer.kind === QUIET_TIMER) await quietTimer(timer, ctx, core);
    if (timer.kind === FORGET_TIMER) await forgetTimer(timer, ctx, core);
    if (timer.kind === CRISIS_TIMER) await crisisTimer(timer, ctx);
  },

  // Turning notes off deletes every line kept in that server.
  async settingsChanged(guild, changed, ctx, core) {
    if (changed.includes("notes") && !(await core.settings(guild)).notes) await dropLines(ctx, guild);
  },

  // What another module makes unused here: the character keeps What it should know and Memory; the character or the
  // help desk answers text. A listen-only bot never leaves a quiet call by itself.
  hidden(guild, ctx, core) {
    const character = core.module("character") !== null;
    const textElsewhere = !TEXT_REPLIES || character || core.module("helpdesk") !== null;
    return [
      ...(character ? (["serverNotes", "memory"] as const) : []),
      ...(textElsewhere ? (["textReplies"] as const) : []),
      ...(TALKS ? [] : (["idleLeave"] as const)),
    ];
  },

  async panelText(guild, ctx, core) {
    const here = await callIn(ctx, guild);
    const [tuned] = await ctx.sql.query<{ self: number | null; moderators: number | null }>(
      "select sum(ignored = 1) as self, sum(ignored = 2) as moderators from voice_people where guild_id = ?", guild);
    return [
      here ? PANEL.inCall(here.channel, here.since) : PANEL.notInCall,
      PANEL.joins(commandWords(core)),
      PANEL.ignored(tuned?.self ?? 0, tuned?.moderators ?? 0),
      PANEL.owner,
    ].filter(Boolean).join("\n");
  },
});
