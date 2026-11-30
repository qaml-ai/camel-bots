// Every fixed word voice posts or replies, in one place. A line that names a command takes `words` (commandWords in
// commands.ts: how people type them in this bot), so a rename shows here at once; the character's name is persona.ts's.
import { channelMention, errorText, escapeMarkdown, fillTemplate, joinList, plural, timestamp } from "../core/index.ts";
import type { CommandWords } from "./commands.ts";
import { AUTO_JOIN, IGNORE_MAX, TALKS } from "./config.ts";
import { CHARACTER } from "./persona.ts";

const named = (name: string) => `**${escapeMarkdown(name)}**`;
const talkToMe = TALKS ? `Say “${CHARACTER.name}” to talk to me.` : "";
const sendAway = (words: CommandWords) => `To send me away, use ${words.leave}. To stop me hearing you, use ${words.ignoreMe}.`;
const spaced = (...parts: string[]) => parts.filter(Boolean).join(" ");

/** The end of this channel's daily window for the rest line. */
export function nextMidnight(now = Date.now()): number {
  const day = new Date(now);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
}

/** When camel says AI comes back by itself. */
export function backAt(error: unknown): number | null {
  const back = error && typeof error === "object" && "backAt" in error ? error.backAt : null;
  return typeof back === "number" && Number.isFinite(back) && back > Date.now() ? back : null;
}

/** camel's words for why AI was refused, with when it comes back. */
export const budgetWords = (error: unknown) => errorText(error).trim() || "This bot is out of AI for now.";

/** Use the persona's line only when camel gives {time} a real time. Otherwise use camel's words alone. */
export function resting(error: unknown): string {
  const said = budgetWords(error), back = backAt(error);
  return back ? `${fillTemplate(CHARACTER.restText, { time: timestamp(back) })}\n-# ${said}` : said;
}

/** Lines posted in the call's own chat (from a speech event, with ctx.reply), and what the voice is asked to say on `voice join`. */
export const CALL = {
  hint: (words: CommandWords) => `-# ${spaced(talkToMe, sendAway(words))}`,
  notes: (words: CommandWords) => `-# I'm keeping notes of this call. What people say here is kept as text for 7 days, for a summary. To stop me hearing you, use ${words.ignoreMe}.`,
  quiet: (words: CommandWords) => `I'll head out, since nobody has talked to me for a while. Use ${words.join} to bring me back.`,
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
  alreadyOff: (name: string) => `${named(name)} is already tuned out.`,
  alreadyOn: (name: string) => `It already hears ${named(name)}.`,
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
  later: (said: string) => `I can't write the summary right now. ${said} The notes are kept for 7 days.`,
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

/** Dashboard words. Fixed sentences also appear literally in page.tsx: pages can only import @camel/ui. */
export const PAGE = {
  // Shared functions return these card words; dashboard.ts removes their Discord formatting.
  forgot: FORGOT, listening: IGNORE,
  someone: "Someone", left: "Someone who left", thatMember: "That member",
  inCall: "In a call", notInCall: "Not in a call",
  joins: "Joins on its own.",
  /** The empty Voice tab's one line; `command` is how people type /join here (core.command). */
  joinLine: (command: string) => AUTO_JOIN === true || (Array.isArray(AUTO_JOIN) && AUTO_JOIN.length > 0)
    ? `It joins when someone starts a voice call, or when asked with ${command}.` : `It joins when asked with ${command}.`,
  askedToJoin: "Joins when asked.",
  since: (minutes: number) => minutes ? `Joined ${plural(minutes, "minute")} ago.` : "Just joined.",
  call: (people: number | undefined, minutes: number, idle: number) => spaced(
    // `people` counts who has talked to it since the call was recorded, not who is connected now.
    `In a call${minutes ? ` for ${plural(minutes, "minute")}` : ""}.`,
    people ? `${plural(people, "person", "people")} ${people === 1 ? "has" : "have"} talked to it.` : "",
    idle > 0 ? `It leaves on its own after ${plural(idle / 60_000, "minute")} of quiet.` : "It stays until the call ends or camel's own limits apply.",
  ),
  who: (name: string, oneLine: string) => `${name}, ${oneLine.replace(/[.!?]+$/, "")}.`,
  wake: (names: string) => `In a group call it answers when someone says ${names}. Alone with one person, it just talks.`,
  listensOnly: "It listens in calls without speaking.",
  games: (games: string) => `It can host ${games}.`,
  character: "The character keeps people's memories. Each person manages theirs with its memories command.",
  notesTo: (name?: string) => `Call notes are on. Summaries go to ${name || "the channel you picked"}. Summaries are kept for 7 days.`,
  notesOnly: "Call notes are on. Use its notes command to make a summary. Summaries are kept for 7 days.",
  tuned: (self: number) => `People staff told it not to listen to.${self ? ` ${self} more turned it off for themselves; their names stay private.` : ""}`,
  hidden: "Some summaries are of channels you can't see.",
  callTitle: (name?: string) => name ? `Call in ${name}` : "A call",
  /** "Yesterday, 45 minutes": how long ago it began, never a raw date. */
  when: (ago: number, minutes: number) => `${ago <= 0 ? "Today" : ago === 1 ? "Yesterday" : `${ago} days ago`}, ${plural(minutes, "minute")}`,
  people: (count: number) => `${plural(count, "person", "people")} spoke in this call.`,
  reload: "That choice couldn't be used. Reload the page and try again.",
  pickMember: "Pick a member, then try again.",
  pickForget: "Choose recent calls, saved notes, everything, or one member, then try again.",
  characterSetting: "That setting belongs to the character here.",
  listenOnlySetting: "This bot only listens in calls, so this form isn't used here. Reload the page and try again.",
  notesTooLong: "With its links and mentions this is over 1,000 characters. Shorten it and try again.",
  pickChannel: "Pick a channel for summaries, then turn call notes on.",
  channelPermission: "Choose a channel where you have View Channel and Send Messages, then try again.",
  theyAreNotHere: "They aren't in the server.",
  memberRead: "The bot couldn't check that person. Try again in a moment.",
  channelRead: "The bot couldn't check that channel. Try again in a minute.",
  notYourself: "Use ignore-me in Discord to change whether it hears you.",
  theyAsked: IGNORE.theyAsked("That member"),
  noCall: "It isn't in a call.",
  leaveLater: "It couldn't leave just now. Try again in a moment.",
  forgetLater: "It couldn't forget just now. Nothing was changed. Try again in a moment.",
  leftCall: "It left the call. Someone can ask it to join again.",
  changed: (key: "textReplies" | "memory" | "hint", on: boolean) => ({
    textReplies: on ? "It answers in writing when typed to here." : "It no longer answers typed messages here.",
    memory: on ? "It remembers when people ask it to here." : "It no longer saves new notes about people here. Notes it already kept stay.",
    hint: on ? "Its how-to line is on for calls here." : "Its how-to line is off for calls here.",
  })[key],
  savedForm: "Saved the quiet-call time and what it should know about this server.",
  savedIdle: "Saved the quiet-call time.",
  notesStarted: (channel: boolean) => channel ? "Call notes are on. Summaries go to the channel you picked. It announces notes when it first hears someone in a call."
    : "Call notes are on. Only its notes command shows summaries. It announces notes when it first hears someone in a call.",
  notesStopped: "Call notes are off. What it kept for call notes and every summary here are deleted.",
  /** forget-me's counts, addressed to staff reading about someone else. */
  forgotMember: (words: string) => words.replace(/\byou said\b/g, "they said").replace(/\byou asked\b/g, "they asked").replace(/\babout you\b/g, "about them"),
  forgotServer: (words: string, what: "calls" | "notes" | "all", memoryHere: boolean) => what !== "all" || memoryHere ? words
    : words.replace(FORGOT.all, "Done. I forgot this server's calls, chats, call notes, summaries and current game. The character's saved notes stay."),
  fixed: {
    leave: "It leaves the call now. Someone can ask it to join again.",
    leaveTitle: "Send it out of the call?",
    owner: "Its name, character and voice are the bot owner's. Change them by chatting with camel-builder.",
    textReplies: "When someone mentions it or replies to it in a channel, it answers in writing, as the same character.",
    memory: "People can ask it to remember something about themselves. Anyone can clear theirs with their own forget‑me command.",
    hint: "When it hears the first words in a call, one small line in the call's chat says how to talk to it. At most every 6 hours.",
    idle: "It leaves when nobody has talked to it for this long. 0 keeps it until camel's own limits: a silent or empty call, 4 hours, or the bot running out of AI.",
    serverNotes: "Facts about this server, like rules, events and who's who. Anyone in a call may hear them.",
    notesOff: "Get a short summary after each call. It says who talked and what was decided. It keeps what's said in calls as text for 7 days. It announces notes when it first hears someone in a call.",
    notesOn: "It announces notes when it first hears someone in a call. What's said is kept for 7 days.",
    notesTitle: "Take notes of calls?",
    notesChannel: "Leave it empty and people ask the bot for them.",
    noCalls: "No summaries to show here yet. Summaries posted to the notes channel show here.",
    stopNotes: "What it kept for call notes and every summary are deleted now. Its conversation memory and saved notes about people stay.",
    stopNotesTitle: "Stop taking notes?",
    privateNotes: "It never shows what people asked it to remember. When memory is on, each person can hear theirs by asking it. They can clear theirs with their own forget‑me command.",
    noMemory: "It doesn't remember anything about anyone yet.",
    forgetMember: "It forgets what they asked it to remember and the call notes of their words. Summaries already posted stay.",
    forgetMemberTitle: (name: string) => `Forget ${name}?`,
    forgetCalls: "It forgets recent calls and text chats, and leaves a call it's in now. Call notes and summaries stay.",
    forgetCallsTitle: "Forget recent calls?",
    forgetNotes: "Every person's saved notes are deleted. Calls, chats and summaries stay.",
    forgetNotesTitle: "Forget everyone's notes?",
    forgetAll: "Calls, text chats, call notes, summaries, the current game and voice's saved notes are cleared. Notes kept by the character stay.",
    forgetAllTitle: "Forget everything?",
    noTuned: "Staff haven't told it to stop listening to anyone.",
    listen: "It hears them again from the next call.",
    listenTitle: (name: string) => `Listen to ${name} again?`,
    stopListening: "The bot stops hearing them in calls. A call can leave out only a few people, so it may wait for room.",
  },
};
