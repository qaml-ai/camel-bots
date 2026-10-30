// Every fixed word voice posts or replies, in one place. A line that names a command takes `words` (commandWords in
// commands.ts: how people type them in this bot), so a rename shows here at once; the character's name is persona.ts's.
import { channelMention, escapeMarkdown, fillTemplate, joinList, plural, timestamp } from "../core/index.ts";
import type { CommandWords } from "./commands.ts";
import { AUTO_JOIN, IGNORE_MAX, TALKS } from "./config.ts";
import { CHARACTER } from "./persona.ts";

const named = (name: string) => `**${escapeMarkdown(name)}**`;
const talkToMe = TALKS ? `Say “${CHARACTER.name}” to talk to me.` : "";
const sendAway = (words: CommandWords) => `To send me away, use ${words.leave}. To stop me hearing you, use ${words.ignoreMe}.`;
const spaced = (...parts: string[]) => parts.filter(Boolean).join(" ");

/** The next midnight UTC, when the day's AI budget starts again. */
export function nextMidnight(now = Date.now()): number {
  const day = new Date(now);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
}

/** The persona's line for a used-up budget, with when it's back, and a plain line under it saying why. */
export const resting = (now = Date.now()) =>
  `${fillTemplate(CHARACTER.restText, { time: timestamp(nextMidnight(now)) })}\n-# This bot's AI budget for today is used up.`;

/** Lines posted in the call's own chat (from a speech event, with ctx.reply), and what the voice is asked to say on `voice join`. */
export const CALL = {
  hint: (words: CommandWords) => `-# ${spaced(talkToMe, sendAway(words))}`,
  notes: (words: CommandWords) => `-# I'm keeping notes of this call. What people say here is kept as text for 7 days, for a summary. To stop me hearing you, use ${words.ignoreMe}.`,
  quiet: (words: CommandWords) => `I'll head out, since nobody has talked to me for a while. Use ${words.join} to bring me back.`,
  crisis: "-# If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.",
  greeting: "Someone just brought you into this voice call. Say hello to everyone in one short sentence, in character.",
};

/** Where it joins by itself, under `voice join`'s reply. */
const joinsByItself = AUTO_JOIN === true ? "-# I also join by myself when someone comes into a voice channel."
  : Array.isArray(AUTO_JOIN) && AUTO_JOIN.length ? `-# I also join by myself when someone comes into ${joinList(AUTO_JOIN.map(channelMention), "or")}.` : "";

export const JOIN = {
  joined: (channel: string, notes: boolean, words: CommandWords) => [spaced(`I'm in ${channelMention(channel)}.`, talkToMe), joinsByItself, notes ? CALL.notes(words) : ""].filter(Boolean).join("\n"),
  already: (channel: string) => spaced(`I'm already in ${channelMention(channel)}.`, talkToMe),
  moved: (channel: string) => `I moved to ${channelMention(channel)}.`,
  elsewhere: (channel: string) => `I'm in a call in ${channelMention(channel)} right now. Come over, or ask them to send me away first.`,
  notInVoice: "Join a voice channel first, or pick one with `channel`.",
  tooSoon: "I only just did that. Give me a moment, then try again.",
  refused: (reason: string) => `I can't join. ${reason.trim().replace(/[.;:,]*$/, "")}.`,
  bye: (words: CommandWords) => `Bye! I'll stay out for 10 minutes unless someone uses ${words.join}.`,
  notInCall: "I'm not in a voice call here.",
  notYourCall: "Only people in the call can send me away. Staff can also disconnect me from the channel.",
  tunedOut: "A moderator tuned you out of voice calls here, so you can't send me away. Staff can disconnect me from the channel.",
};

export const IGNORE = {
  on: (words: CommandWords) => `Got it. I won't hear you in voice calls in this server, so nothing you say there reaches me. Use ${words.ignoreMe} again to undo.`,
  firstWords: "-# If you're the first to speak when I join a call by myself, I may hear that once.",
  full: (whose: "yours" | "theirs") => `I can tune out ${IGNORE_MAX} people in a call, and this server has more. ${whose === "yours" ? "Yours" : "Theirs"} applies when there's room.`,
  off: "Okay, I can hear you in voice calls here again.",
  nextCall: "-# That starts the next time I join a call.",
  linesGone: (count: number) => `-# I also deleted ${plural(count, "thing")} you said that I'd kept for call notes.`,
  byModerator: "A moderator tuned you out of voice calls here already. Only a moderator can undo that.",
  member: (name: string) => `I won't hear ${named(name)} in voice calls here. Use this again to undo.`,
  memberOff: (name: string) => `I can hear ${named(name)} in voice calls here again, from the next call.`,
  bot: "Other bots are never heard in calls.",
  theyAsked: (name: string) => `${named(name)} asked me not to hear them. Only they can undo that.`,
};

const forgotMine = (count: number) =>
  (count === 0 ? "I had nothing saved about you." : count === 1 ? "Done. I forgot the one note I'd saved about you." : `Done. I forgot the ${count} notes I'd saved about you.`);

export const FORGOT = {
  /** `voice forget-me`: what was deleted first (saved notes, or failing those the call-note lines), then what stays. */
  me: (notes: number, lines: number) => {
    const lead = notes === 0 && lines > 0 ? `Done. I deleted ${plural(lines, "thing")} you said that I'd kept for call notes.` : forgotMine(notes);
    const also = notes > 0 && lines > 0 ? `I also deleted ${plural(lines, "thing")} you said that I'd kept for call notes. ` : "";
    return `${lead}\n-# ${also}What you asked me in calls stays in this server's call memory until staff clear it, or until 30 days pass without a call.`;
  },
  calls: "Done. I forgot what was asked in this server's calls and chats.",
  moreChats: "-# There are a lot of chats here. I'm clearing the rest over the next few minutes.",
  leftCall: (words: CommandWords) => `I left the call to start fresh. Use ${words.join} to bring me back.`,
  notes: (count: number) => `Done. I forgot ${plural(count, "note")} about people here.`,
  all: "Done. I forgot everything from this server.",
  characterNotes: "Notes about people are the character's in this bot. Each person clears theirs on its memories card.",
};

export const NOTES = {
  off: "I'm not taking notes in this server. Staff can turn notes on in /settings.",
  notThere: "Notes are for people who were in the call.",
  none: "There's no call in the last 7 days to take notes from.",
  later: (now = Date.now()) => `I can't write the summary until ${timestamp(nextMidnight(now))}. The notes are kept for 7 days.`,
  title: (channel: string) => `Notes from the call in ${channelMention(channel)}`,
  when: (start: number, end: number, people: number, minutes: number | null) =>
    `-# ${timestamp(start, "t")} to ${timestamp(end, "t")} · ${plural(people, "person", "people")} spoke${minutes ? ` · the last ${plural(minutes, "minute")}` : ""}`,
  cameUp: "What came up", decided: "Decided", toDo: "To do",
  nothing: "Nothing to note.",
  footer: "Made from speech-to-text, so it can be wrong.",
};

export const TEXT = {
  busy: "I'm busy right now. Try me again in a moment.",
};

/** What tools answer the voice (it says it in its own words). */
export const TOOL = {
  whoAsked: "I can't tell who asked. Ask them to say it again.",
  memoryOff: "This server has memory turned off.",
  notSaved: "I couldn't save that just now.",
  sayWhat: "Say what to remember.",
  sayWhich: "Say which note to forget (a few of its words), or all of them.",
  textChat: "You're in a text chat. Write it in your answer.",
  wait: "Wait a moment before posting again.",
  noCall: "I'm not in a voice call in this server.",
  onlyInCall: "Only people in the voice call can do that.",
  tunedOut: "A moderator tuned this person out of voice calls here, so they can't do that.",
  noGame: "No game is running. Start one first.",
  needPlayer: "Say which player.",
};

export const SCORES = {
  title: (game: string) => `🏆 ${game}: final scores`,
  medals: ["🥇", "🥈", "🥉"],
  wins: (names: string[]) => (names.length === 1 ? `${names[0]} wins!` : `${joinList(names)} tie!`),
  noPoints: "Nobody scored.",
  footer: (channel: string, start: number, end: number) => `Kept by ${CHARACTER.name} in ${channelMention(channel)} · ${timestamp(start, "t")} to ${timestamp(end, "t")}`,
};

/** The lines on its /settings page. */
export const PANEL = {
  inCall: (channel: string, since: number) => `In a call in ${channelMention(channel)}, since ${timestamp(since)}.`,
  notInCall: "Not in a call right now.",
  joins: (words: CommandWords) => (AUTO_JOIN === true ? "Joins by itself when someone comes into any voice channel."
    : Array.isArray(AUTO_JOIN) && AUTO_JOIN.length ? `Joins by itself in ${joinList(AUTO_JOIN.map(channelMention))}.` : `Joins only when someone uses ${words.join}.`),
  ignored: (self: number, moderators: number) => [
    self ? `${plural(self, "member")} asked not to be heard.` : "",
    moderators ? `Moderators tuned out ${moderators}.` : "",
  ].filter(Boolean).join(" "),
  owner: "-# Its character, name and voice are set by the bot's owner.",
};
