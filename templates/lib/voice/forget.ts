// Forgetting: `voice forget-me` (anyone: the notes saved about them) and `voice forget` (Manage Server: the server's
// call memory, its saved notes, or everything). Call memory is camelRun's agent conversations, the call's
// ("voice-<server>") and each text chat's: reset, not deleted row by row. A server with many chats resets CHATS_PER_RUN a
// run (each reset is a platform call, and a run may make 1,000), and a timer does the rest.
import type { CommandEvent, Ctx } from "camel-bots";
import { privately, type Timer } from "../core/index.ts";
import { callIn, leaveCall } from "./calls.ts";
import { chatKey } from "./chat.ts";
import { FORGET, commandWords } from "./commands.ts";
import { CHATS_PER_RUN, FORGET_AGAIN_MS, RESET_ROOM_MS } from "./config.ts";
import { FORGOT } from "./copy.ts";
import { forgetNotes, forgetServerNotes } from "./memory.ts";
import { dropLines, dropLinesOf } from "./notes.ts";
import type { VoiceCore } from "./settings.ts";
import { putBackChats, takeChats } from "./store.ts";

export const FORGET_TIMER = "forget";

/**
 * Reset the text chats' conversations, as many as this run can in the calls and the time it has (the first reset is
 * always made): how many chats are left for the timer.
 */
async function resetChats(ctx: Ctx, core: VoiceCore, guild: string, also: string[] = []): Promise<number> {
  // Room for this run's own queries, and for core's.
  const { channels, left } = await takeChats(ctx, guild, Math.min(CHATS_PER_RUN, core.callsLeft() - 10 - also.length));
  const keys = [...also, ...channels.map(chatKey)];
  let done = 0;
  while (done < keys.length && (done === 0 || core.timeLeft() > RESET_ROOM_MS)) await ctx.agent(keys[done++]!, "voice").reset();
  // The chats it had no time for go back on the list.
  const undone = channels.slice(Math.max(0, done - also.length));
  await putBackChats(ctx, guild, undone);
  core.log(`forgot call memory: reset ${keys.slice(0, Math.min(done, 10)).join(", ")}${done > 10 ? ` and ${done - 10} more` : ""}`);
  if (left + undone.length) await core.timers.set({ guild, kind: FORGET_TIMER, key: "chats", when: FORGET_AGAIN_MS });
  return left + undone.length;
}

/** The chats `voice forget` left for later. */
export async function forgetTimer(timer: Timer, ctx: Ctx, core: VoiceCore): Promise<void> {
  await resetChats(ctx, core, timer.guild);
}

export async function forgetMember(ctx: Ctx, core: VoiceCore, guild: string, member: string): Promise<string> {
  const count = await forgetNotes(ctx, core, guild, member);
  // What they said in calls, kept as text for call notes, goes too.
  const lines = await dropLinesOf(ctx, guild, member);
  return FORGOT.me(count, lines);
}

export async function forgetMeCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  return ctx.reply(privately(await forgetMember(ctx, core, guild, event.user.id)));
}

export async function forgetServer(ctx: Ctx, core: VoiceCore, guild: string, what: "calls" | "notes" | "all"): Promise<string> {
  // With ai-character the notes are the character's (null): each person clears theirs there, and Everything leaves them.
  const notes = what === FORGET.calls ? 0 : await forgetServerNotes(ctx, core, guild);
  if (what === FORGET.notes) return notes === null ? FORGOT.characterNotes : FORGOT.notes(notes);
  if (what === FORGET.all) {
    await ctx.sql.exec("delete from voice_game where guild_id = ?", guild);
    await dropLines(ctx, guild);
  }
  // Out of the call first, since it was using that memory.
  const leftCall = (await callIn(ctx, guild)) !== null && await leaveCall(ctx, guild);
  const more = await resetChats(ctx, core, guild, [`voice-${guild}`]);
  return [what === FORGET.all ? FORGOT.all : FORGOT.calls, more ? FORGOT.moreChats : "", leftCall ? FORGOT.leftCall(commandWords(core)) : ""].filter(Boolean).join("\n");
}

export async function forgetCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const what = event.options.what as "calls" | "notes" | "all";
  return ctx.reply(privately(await forgetServer(ctx, core, guild, what)));
}
