// Who it answers, in order: bots (only with HEAR_BOTS, when they talk to it), quiet channels (never), messages that
// address it (its name or prefix first, @mention, a reply to it, a DM), every message in a chat channel (not one meant
// for someone else), its name anywhere and follow-ups (one ctx.decide each), then the rare join-in. Most messages stop
// after one query of its own: the conversation's row, which notes the line (`noteMessage`). No AI, no Discord call.
// ctx.decide shares the bot's AI budget with the agent, so wherever it can't answer the crisis check is CRISIS_WORDS.
import type { Attachment, Ctx, MessageEvent } from "camel-bots";
import { errorText, escapeMarkdown, fillTemplate, isBusy, timestamp } from "../core/index.ts";
import { DECIDE, FOLLOW_UPS, HEAR_BOTS, NAME_ANYWHERE, ONLY_CHAT_CHANNELS, PER_PERSON, STARTER } from "./config.ts";
import { SAY } from "./copy.ts";
import { CHARACTER } from "./persona.ts";
import type { CharacterCore, CharacterSettings } from "./settings.ts";
import { DAY, HOUR, MINUTE, convoKey, countPerson, countServer, giveReply, jsonOf, nextMidnight, noteMessage, peopleRows, saveConvo, setStarterNext, type Convo, type Server } from "./store.ts";
import { NO_ANSWER, answer, checksFor, crisisCheck, crisisLine, flagsOf, helpedLately, limitLine, nouls, restLine, restingUntil, type Place, type Teller } from "./converse.ts";
import { clean, type Heard } from "./turn.ts";
import { joinIn } from "./chime.ts";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** One of its names as a whole word, in any script. */
const NAME = new RegExp(`(?<![\\p{L}\\p{N}_])(${CHARACTER.names.map(escape).join("|")})(?![\\p{L}\\p{N}_])`, "iu");
const IMAGE = /^image\/(png|jpe?g|gif|webp)$/;

export const TO_IT = {
  type: "noul",
  instructions: "message is said to the character (it asks, answers, greets or tells the character something, or reacts to last_message), rather than talking about the character, or to other people in the channel.",
} as const;

export async function listen(event: MessageEvent, ctx: Ctx, core: CharacterCore): Promise<void> {
  const message = event.message;
  if (message.forOtherBot) return;
  if (message.fromBot && !(HEAR_BOTS && message.fromBot.camelBot && message.mentionsBot)) return;
  const guild = event.guild ?? "";
  const settings = await core.settings(guild);
  if (guild && settings.quietChannels.includes(event.channel)) return;
  // With ONLY_CHAT_CHANNELS, a server that picked chat channels hears it nowhere else.
  if (guild && ONLY_CHAT_CHANNELS && settings.chatChannels.length && !settings.chatChannels.includes(event.channel)) return;
  const now = Date.now();
  const convo = await noteMessage(ctx, guild, convoKey(event.guild, event.channel, event.user.id), event.channel,
    [message.id, event.user.name, clean(message.content, 200), now], message.mentionsBot);
  const place: Place = { guild, convo, settings, tell: replyTo(ctx), helpline: replyTo(ctx, true), react: message.mentionsBot };
  const heard = heardOf(event, now);
  const quieted = (convo.quiet_until ?? 0) > now;
  // A hush (a member's, for a day) stops only join-ins and starters: a chat channel still answers everyone.
  const chat = guild !== "" && !quieted && settings.chatChannels.includes(event.channel) && !forSomeoneElse(event);
  if (message.mentionsBot || chat) return reply(event, ctx, core, place, heard, false);
  const named = NAME_ANYWHERE && NAME.test(message.content);
  if (named || (FOLLOW_UPS && !quieted && followsUp(event, convo, now))) return judge(event, ctx, core, place, heard, named);
  if (guild) await joinIn(event, ctx, core, place, now);
}

/**
 * Says a line as a reply. A reply that fails throws, so the event is undone (as for any limit's line); with `waitable`, the
 * line is false instead, whatever the reason (Discord or camel said wait, the message is gone, a permission is missing): the
 * helpline can't be undone with the event, which would lose the message waiting for a turn. A channel's timer posts it
 * instead, and a DM's person is owed it.
 */
function replyTo(ctx: Ctx, waitable = false): Teller {
  return async text => {
    try {
      await ctx.reply(text);
      return true;
    } catch (error) {
      if (!waitable) throw error;
      if (!isBusy(error)) console.warn(`[character] the helpline reply failed, so it is sent another way: ${errorText(error)}`);
      return false;
    }
  };
}

/** A reply to someone else, or a message mentioning another person: not for it, even in a chat channel. */
function forSomeoneElse(event: MessageEvent): boolean {
  return (event.message.replyTo !== undefined && !event.message.mentionsBot) || /<@!?\d+>/.test(event.message.content);
}

/** The person it just answered (3 minutes), going on with a few words for nobody else. */
function followsUp(event: MessageEvent, convo: Convo, now: number): boolean {
  if ((convo.last_reply_at ?? 0) < now - 3 * MINUTE) return false;
  if (!jsonOf<string[]>(convo.last_reply_to, []).includes(event.user.id)) return false;
  return !forSomeoneElse(event) && event.message.content.trim().split(/\s+/).length >= 2;
}

function heardOf(event: MessageEvent, now: number): Heard {
  const files = event.message.attachments ?? [];
  const images = files.filter(file => IMAGE.test(file.contentType ?? "")).slice(0, 4);
  const audio = files.filter((file: Attachment) => file.voice || /^audio\//.test(file.contentType ?? "")).slice(0, 5);
  // The text as the AI reads it (turn.ts and the checks cut it to 2,000 characters): what waits for a turn is kept that short.
  return { id: event.message.id, user: { id: event.user.id, name: event.user.name }, text: clean(event.message.content, 2000), images, audio, flags: null, at: now };
}

/**
 * Its name anywhere, or a follow-up: one decision says whether it's said to it (and asks the safety, picture and hush
 * checks along). Talked about rather than to: its emoji, at most once per conversation every 10 minutes.
 */
async function judge(event: MessageEvent, ctx: Ctx, core: CharacterCore, place: Place, heard: Heard, named: boolean): Promise<void> {
  const { convo, guild, settings } = place;
  // Resting (ctx.decide would fail too): not for it to answer, but CRISIS_WORDS still gives a helpline, never just a 💤.
  if (await restingUntil(ctx, heard.at)) {
    if ((await crisisCheck(ctx, heard, false)) > DECIDE.crisis) await crisisLine(ctx, core, convo, [event.user.id], place.helpline, NO_ANSWER);
    return;
  }
  const lastReply = (convo.last_reply_at ?? 0) > heard.at - 3 * MINUTE ? convo.last_reply : null;
  const state = {
    character: `${CHARACTER.name}, ${CHARACTER.oneLine}`,
    ...(lastReply ? { last_message: lastReply } : {}),
    message: { from: event.user.name, text: clean(heard.text, 2000) },
  };
  // Can't decide (the AI budget ran out, a failure, or told to wait): it stays out of it this time, unless CRISIS_WORDS
  // says it may be one. Nothing says the message was for it, so it isn't kept to try again (a message to it always is).
  const answers = await nouls(ctx, state, { to_it: TO_IT, ...checksFor(guild, settings) }).catch(() => null);
  if (!answers) {
    if ((await crisisCheck(ctx, heard, false)) > DECIDE.crisis) await reply(event, ctx, core, place, heard, true);
    return;
  }
  const toIt = answers.to_it ?? 0;
  const flags = flagsOf(answers);
  // Said to it, or (whoever it was said to) someone who may be in crisis: answered.
  if ((named ? toIt >= DECIDE.name : toIt > DECIDE.followUp) || flags.crisis > DECIDE.crisis) {
    await reply(event, ctx, core, place, { ...heard, flags }, true);
    return;
  }
  // A complaint about it ("mochi talks way too much"): it stays out of this channel's conversations for a day.
  if (guild && flags.hush > DECIDE.hush) {
    convo.hush_until = heard.at + DAY;
    await saveConvo(ctx, convo);
    return;
  }
  if (!named || (convo.last_react_at ?? 0) > heard.at - 10 * MINUTE) return;
  convo.last_react_at = heard.at;
  await saveConvo(ctx, convo);
  await ctx.discord.react(CHARACTER.emoji);
}

/**
 * A message it will answer: the AI budget, the server's and the person's limits, then the turn. A message a limit
 * would stop is asked the crisis check first: one that may be a crisis goes through (resting: it gets the helpline).
 */
async function reply(event: MessageEvent, ctx: Ctx, core: CharacterCore, place: Place, heard: Heard, restChecked: boolean): Promise<void> {
  const { guild, settings } = place;
  const now = heard.at;
  const addressed = event.message.mentionsBot;
  if (!restChecked && (await restingUntil(ctx, now))) {
    // Resting: ctx.decide would fail with the same budget, so CRISIS_WORDS decides. A match gets the helpline, never a 💤.
    // So does anyone it went to in the last hour (it is sent again when due): they get no 💤 or rest line while it rests.
    if ((await crisisCheck(ctx, heard, false)) > DECIDE.crisis || (await helpedLately(ctx, guild, event.user.id, now))) {
      await crisisLine(ctx, core, place.convo, [event.user.id], place.helpline, NO_ANSWER);
    } else await restLine(ctx, place, now, addressed);
    return;
  }
  const server = await countServer(ctx, guild, now, 1, 0);
  const capped = server.replies > settings.dailyReplies;
  // A server at its cap counts nobody more (one query fewer for each message past it).
  const person = capped ? null : await countPerson(ctx, guild, event.user.id, now);
  // A DM's helpline that was told to wait is owed to the person (a timer can't post into a DM): whatever they write now, their
  // turn is a crisis one, past every limit. (A capped server reads no row, so only a DM's cap looks.)
  const owes = person ? person.crisis_owed === 1 : capped && guild === "" && (await peopleRows(ctx, guild, [event.user.id]))[0]?.crisis_owed === 1;
  if (owes) heard.flags = { picture: 0, hush: 0, ...heard.flags, crisis: 1 };
  const stop =!person ? "server" : person.hour_count > PER_PERSON.hour ? "hour" : person.day_count > PER_PERSON.day ? "day" : null;
  if (stop && (await crisisCheck(ctx, heard)) <= DECIDE.crisis) {
    // A person's own limit doesn't use up the server's Replies a day: their count goes back.
    if (person) await giveReply(ctx, guild, now);
    // Each limit's line goes out once: the server's once per channel a day (then 💤), a person's as they pass it.
    const name = escapeMarkdown(event.user.name);
    if (!person) await limitLine(ctx, place, "cap", fillTemplate(SAY.serverBreak, { time: timestamp(nextMidnight(now)) }), addressed, now);
    else if (stop === "hour" && person.hour_count === PER_PERSON.hour + 1) await ctx.reply(fillTemplate(SAY.hourBreak, { name, time: timestamp(person.hour_at + HOUR) }));
    else if (stop === "day" && person.day_count === PER_PERSON.day + 1) await ctx.reply(fillTemplate(SAY.dayBreak, { name, time: timestamp(nextMidnight(now)) }));
    return;
  }
  if (guild) await armStarter(core, ctx, guild, settings, server, now);
  await answer(ctx, core, place, heard, true, "reply", person ?? undefined);
}

/** The starter's timer, every few hours, while it has a chat channel and Starts conversations is on. */
export async function armStarter(core: CharacterCore, ctx: Ctx, guild: string, settings: CharacterSettings, server: Server | null, now: number): Promise<void> {
  if (!settings.starter || !settings.chatChannels.length || (server?.starter_next ?? 0) > now) return;
  const next = now + STARTER.everyHours * HOUR;
  await core.timers.set({ guild, kind: "starter", key: guild, when: new Date(next) });
  await setStarterNext(ctx, guild, next);
}
