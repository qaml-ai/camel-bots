// Being in a call: `voice join` and `voice leave`, and the helpers the rest share (its call in a server, tuning people
// out of it, posting in its chat). camel does the call itself: joining, its notice, leaving by itself and saying why.
import type { CommandEvent, Ctx, Message, VoiceCall } from "camel-bots";
import { errorText, privately } from "../core/index.ts";
import { commandWords } from "./commands.ts";
import { BUSY_CALL_MS, GREET_ON_JOIN, TALKS } from "./config.ts";
import { CALL, JOIN, resting } from "./copy.ts";
import type { VoiceCore } from "./settings.ts";
import { endCall, getCall, ignoreList, queuePost } from "./store.ts";

/** camel's refusals that mean the day's AI budget is used up. */
export const isBudget = (error: unknown) => /budget/i.test(errorText(error));

/** The bot's call in this server, as camel says (one per server), or null. */
export async function callIn(ctx: Ctx, guild: string): Promise<VoiceCall | null> {
  return (await ctx.voice.list()).find(call => call.guild === guild) ?? null;
}

/**
 * Tune out everyone on the server's list, now: a join to the channel it's in (camel adds them to the call's ignore
 * list, and never takes anyone off). With `whenListed`, only if that person is on it (not waiting for room). A refusal
 * is logged: the next call starts with the list anyway.
 */
export async function applyIgnore(ctx: Ctx, core: VoiceCore, guild: string, channel: string, whenListed?: string): Promise<void> {
  const ignore = await ignoreList(ctx, guild);
  if (!ignore.length || (whenListed && !ignore.includes(whenListed))) return;
  await ctx.voice.join(channel, { ignore }).catch(error => core.log("the call didn't take the ignore list:", errorText(error)));
}

/**
 * Post in a call's chat from a tool, which has no channel of its own: straight there when the voice channel is one of
 * the bot's channels, else it waits for the call's next speech event (whose channel it is). true, or "soon".
 */
export async function postInCall(ctx: Ctx, guild: string, channel: string, message: Message): Promise<true | "soon"> {
  try {
    await ctx.discord.send(channel, message);
    return true;
  } catch {
    await queuePost(ctx, guild, channel, message, Date.now());
    return "soon";
  }
}

export async function joinCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const picked = typeof event.options.channel === "string" ? event.options.channel : null;
  const target = picked ?? await ctx.voice.channelOf(event.user.id, guild);
  if (!target) return ctx.reply(privately(JOIN.notInVoice));
  const here = await callIn(ctx, guild);
  if (here?.channel === target) return ctx.reply(privately(JOIN.already(target)));
  // Moving away from a call people are using would cut them off.
  const stored = here ? await getCall(ctx, guild) : null;
  if (here && stored?.channel_id === here.channel && Date.now() - stored.last_speech_at < BUSY_CALL_MS) return ctx.reply(privately(JOIN.elsewhere(here.channel)));
  const ignore = await ignoreList(ctx, guild);
  // The next speech starts a new call record (its how-to and notes lines, cleanup).
  await endCall(ctx, guild);
  try {
    // No style or voice: calls it joins by itself take none, so every call sounds the same.
    await ctx.voice.join(picked ?? undefined, ignore.length ? { ignore } : undefined);
  } catch (error) {
    return ctx.reply(privately(isBudget(error) ? resting() : JOIN.refused(errorText(error))));
  }
  if (here) return ctx.reply(JOIN.moved(target));
  // It can speak first now (ctx.voice.prompt): a hello in its own words, so people hear it arrive.
  if (TALKS && GREET_ON_JOIN) await ctx.voice.prompt(CALL.greeting, { guild }).catch(error => core.log("no greeting:", errorText(error)));
  return ctx.reply(JOIN.joined(target, (await core.settings(guild)).notes, commandWords(core)));
}

export async function leaveCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const here = await callIn(ctx, guild);
  if (!here) return ctx.reply(privately(JOIN.notInCall));
  if (await ctx.voice.channelOf(event.user.id, guild) !== here.channel) return ctx.reply(privately(JOIN.notYourCall));
  await leaveCall(ctx, guild);
  return ctx.reply(JOIN.bye(commandWords(core)));
}

/** Leave the server's call (`voice leave`, a tool, `voice forget`): false when it wasn't in one. */
export async function leaveCall(ctx: Ctx, guild: string): Promise<boolean> {
  await endCall(ctx, guild);
  return (await ctx.voice.leave(guild)).left;
}
