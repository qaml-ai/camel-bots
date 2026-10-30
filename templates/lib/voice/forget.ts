// Forgetting: `voice forget-me` (anyone: the notes saved about them) and `voice forget` (Manage Server: the server's
// call memory, its saved notes, or everything). Call memory is camelRun's agent conversations, the call's
// ("voice-<server>") and each text chat's: reset, not deleted row by row.
import type { CommandEvent, Ctx } from "camel-bots";
import { privately } from "../core/index.ts";
import { callIn, leaveCall } from "./calls.ts";
import { chatKey } from "./chat.ts";
import { FORGET, commandWords } from "./commands.ts";
import { FORGOT } from "./copy.ts";
import { forgetNotes, forgetServerNotes } from "./memory.ts";
import { dropLines, dropLinesOf } from "./notes.ts";
import type { VoiceCore } from "./settings.ts";
import { takeChats } from "./store.ts";

export async function forgetMeCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const count = await forgetNotes(ctx, core, guild, event.user.id);
  // What they said in calls, kept as text for call notes, goes too.
  const lines = await dropLinesOf(ctx, guild, event.user.id);
  return ctx.reply(privately(`${FORGOT.mine(count)}\n${FORGOT.callMemoryStays(lines)}`));
}

export async function forgetCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const what = event.options.what;
  // With ai-character the notes are the character's (null): each person clears theirs there, and Everything leaves them.
  const notes = what === FORGET.calls ? 0 : await forgetServerNotes(ctx, core, guild);
  if (what === FORGET.notes) return ctx.reply(privately(notes === null ? FORGOT.characterNotes : FORGOT.notes(notes)));
  if (what === FORGET.all) {
    await ctx.sql.exec("delete from voice_game where guild_id = ?", guild);
    await dropLines(ctx, guild);
  }
  // Out of the call first, since it was using that memory.
  const chats = await takeChats(ctx, guild);
  const left = (await callIn(ctx, guild)) !== null && await leaveCall(ctx, guild);
  const keys = [`voice-${guild}`, ...chats.map(chatKey)];
  for (const key of keys) await ctx.agent(key, "voice").reset();
  core.log(`forgot call memory: reset ${keys.join(", ")}`);
  return ctx.reply(privately([what === FORGET.all ? FORGOT.all : FORGOT.calls, left ? FORGOT.leftCall(commandWords(core)) : ""].filter(Boolean).join("\n")));
}
