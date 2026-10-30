// Text replies: a message addressed to it (a mention, its name first, a reply to it) gets an answer streamed from the
// same character, its `voice` agent, one conversation per channel. The manifest asks only for addressed messages, so
// the rest never become events; an addressed one costs a cooldown query and a chat row here, then one agent send.
import type { Ctx, MessageEvent } from "camel-bots";
import { errorText, isBusy } from "../core/index.ts";
import { isBudget } from "./calls.ts";
import { CRISIS_EVERY_MS, TEXT_COOLDOWN_MS } from "./config.ts";
import { CALL, nextMidnight, resting, TEXT } from "./copy.ts";
import { crisisWords } from "./safety.ts";
import type { VoiceCore } from "./settings.ts";

/** The agent conversation of a text channel (`voice forget` resets them). */
export const chatKey = (channel: string) => `chat-${channel}`;

export async function textReply(event: MessageEvent, ctx: Ctx, core: VoiceCore): Promise<void> {
  const { message, guild, channel } = event;
  if (!message.mentionsBot || message.forOtherBot || message.fromBot || !guild) return;
  // ai-character and ai-helpdesk answer text when they're in the bot.
  if (core.module("character") || core.module("helpdesk")) return;
  const settings = await core.settings(guild);
  if (!settings.textReplies || await core.raid.get(guild)) return;
  if (await core.cooldown(guild, event.user.id, "text", TEXT_COOLDOWN_MS)) return;
  await ctx.sql.exec("insert into voice_chats (guild_id, channel_id) values (?, ?) on conflict do nothing", guild, channel);
  // A voice message gets a written answer too.
  const audio = (message.attachments ?? []).filter(file => file.voice);
  try {
    await ctx.agent(chatKey(channel), "voice").send(message.content, { stream: true, user: { id: event.user.id, name: event.user.name }, ...(audio.length ? { audio } : {}) });
  } catch (error) {
    const budget = isBudget(error), turnsBusy = /turns running/i.test(errorText(error));
    // Nothing answers (the day's budget is used, or camel is busy) and the words may mean they are in danger: the helpline
    // goes in place of the rest or busy line, once an hour a person.
    if ((budget || turnsBusy || isBusy(error)) && crisisWords(message.content) && !(await core.cooldown(guild, event.user.id, "crisis", CRISIS_EVERY_MS))) {
      return void await ctx.reply(CALL.crisis);
    }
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
