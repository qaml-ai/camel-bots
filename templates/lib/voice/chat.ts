// Text replies: a message addressed to it (a mention, its name first, a reply to it) gets an answer streamed from the
// same character, its `voice` agent, one conversation per channel. The manifest asks only for addressed messages, so
// the rest never become events; an addressed one costs a cooldown query and a chat row here, then one agent send.
// A message that may mean they are in danger gets the helpline first (once an hour a person), whatever else is off or busy.
import type { Ctx, MessageEvent } from "camel-bots";
import { errorText, isBusy, type Timer } from "../core/index.ts";
import { isBudget } from "./calls.ts";
import { CRISIS_EVERY_MS, CRISIS_RETRY_MS, TEXT_COOLDOWN_MS } from "./config.ts";
import { CALL, nextMidnight, resting, TEXT } from "./copy.ts";
import { isCrisis, mayBeCrisis } from "./safety.ts";
import type { VoiceCore } from "./settings.ts";
import { keepChat } from "./store.ts";

export const CRISIS_TIMER = "crisis";

/** The agent conversation of a text channel (`voice forget` resets them). */
export const chatKey = (channel: string) => `chat-${channel}`;

export async function textReply(event: MessageEvent, ctx: Ctx, core: VoiceCore): Promise<void> {
  const { message, guild, channel } = event;
  if (!message.mentionsBot || message.forOtherBot || message.fromBot) return;
  // ai-character and ai-helpdesk answer text when they're in the bot.
  if (core.module("character") || core.module("helpdesk")) return;
  // Before everything that can stop an answer: text replies off, a raid, a DM, the 3 s cooldown, a busy or refused agent.
  const helpline = await helplineFor(event, ctx, core);
  if (!guild) return;
  const settings = await core.settings(guild);
  if (!settings.textReplies || await core.raid.get(guild)) return;
  if (await core.cooldown(guild, event.user.id, "text", TEXT_COOLDOWN_MS)) return;
  await keepChat(ctx, guild, channel, Date.now());
  // A voice message gets a written answer too.
  const audio = (message.attachments ?? []).filter(file => file.voice);
  try {
    await ctx.agent(chatKey(channel), "voice").send(message.content, { stream: true, user: { id: event.user.id, name: event.user.name }, ...(audio.length ? { audio } : {}) });
  } catch (error) {
    // The helpline went: whatever the agent said no to, they have been helped. Nothing is added, and nothing is thrown,
    // since a throw would undo the hour's cooldown and send the line again.
    if (helpline) return core.log(`no answer after the helpline: ${errorText(error)}`);
    const budget = isBudget(error), turnsBusy = /turns running/i.test(errorText(error));
    if (budget) {
      // Its rest line once a channel until midnight UTC, then nothing.
      if (!(await core.cooldown(guild, channel, "rest", nextMidnight() - Date.now()))) await ctx.reply(resting());
    } else if (turnsBusy) {
      // All the turns camel lets a bot run at once are busy.
      await ctx.reply(TEXT.busy);
    } else {
      throw error;
    }
  }
}

/**
 * The helpline for a message that may mean they are in danger: the question is asked once (safety.ts), and when it
 * can't be answered the words decide. Once an hour a person, in a server or a DM. When Discord says wait, it goes in a
 * timer a little later. Whether the helpline went (or is on its way).
 */
async function helplineFor(event: MessageEvent, ctx: Ctx, core: VoiceCore): Promise<boolean> {
  const { guild, channel, user, message } = event;
  if (!mayBeCrisis(message.content) || !(await isCrisis(ctx, message.content))) return false;
  if (await core.cooldown(guild ?? "", user.id, "crisis", CRISIS_EVERY_MS)) return false;
  try {
    await ctx.reply(CALL.crisis);
  } catch (error) {
    if (!isBusy(error)) throw error;
    await core.timers.set({ guild: guild ?? "", kind: CRISIS_TIMER, key: `${channel}:${user.id}`, when: CRISIS_RETRY_MS, data: { channel } });
  }
  return true;
}

/** The helpline Discord said wait for, said where it was meant (core runs the timer again while Discord still refuses). */
export async function crisisTimer(timer: Timer, ctx: Ctx): Promise<void> {
  const channel = (timer.data as { channel?: string } | null)?.channel;
  if (channel) await ctx.discord.send(channel, CALL.crisis);
}
