// Every fixed word the character's module says. camel-builder may rephrase these in the character's voice. `{time}` is
// a Discord timestamp ("in 3 hours"); `{name}` someone's name. The words that are the character's own (greeting, rest
// line, emoji) are in persona.ts; ⟦bot⟧ lines are the bot's notes to the character, which people never see. PAGE is
// what the dashboard (page.tsx, dashboard.ts) says to staff.
import { formatNumber, joinList, plural } from "../core/index.ts";
import { MEMORIES_OWNER_LINE } from "./config.ts";

export const SAY = {
  // Limits (README.md, "Limits")
  hourBreak: "Let's take a little break, {name}. I can talk again {time}.",
  dayBreak: "We've talked a lot today, {name}. I can talk again {time}.",
  serverBreak: "I've talked a lot today, so I'm taking a break here. I'll be back {time}.",
  cantThink: "I can't think straight right now. Try me again in a few minutes.",
  lostTrack: "Sorry, I lost track of what was said while I was busy. Could you say it again?",
  dmBusy: "I'm talking with a lot of people right now. Send that again in a minute?",

  // DMs
  dmAi: "-# I'm an AI character. Ask me what I remember about you any time.",
  dmOwnApp: "Send me a direct message any time. I answer there.",
  /** Chat in DMs, when the DM couldn't be sent: for now (Camel's app paused DMs), or for good (a rule it breaks). */
  dmCantOpen: "I can't send you a DM right now. Try again later.",
  dmCantSend: "I can't send you a DM from here.",
  /** An old Chat in DMs button, after DM_CHAT was turned off. */
  dmOff: "I don't chat in DMs.",
  rememberButton: "What do you remember about me?",
  chatInDms: "Chat in DMs",

  // The memories card
  memTitle: "What I remember about you",
  memTalked: "We've talked on {days} since {date}.",
  memFirstDay: "We first talked on {date}.",
  // Footers are cut at 300 characters (card()): keep each under it.
  memFooter: `Only you can see what this list says. This server's staff can see how many notes I keep about you and can clear them. I use it when I talk with you here. I forget our conversations after 30 days, but notes stay until they're cleared. ${MEMORIES_OWNER_LINE}`,
  memDmFooter: `Only you can see what this list says. Here in our DMs I use all of it. In a server I use only what you told me there, never our DM notes. Each server's staff can see how many notes I keep about you there and can clear them. ${MEMORIES_OWNER_LINE}`,
  memDmScopedFooter: `Only you can see this list. Our DM notes and each server's notes stay separate. ${MEMORIES_OWNER_LINE}`,
  memNone: "Nothing yet. Tell me about yourself, and I'll remember the important things.",
  memServerOff: "This server has turned my memory off, so I don't keep notes here.",
  memFromDms: "From our DMs",
  memFromServers: "From servers",
  forgetOne: "Forget one…",
  forgetAll: "Forget everything",
  stopRemembering: "Stop remembering me",
  rememberAgain: "Remember me again",
  startOver: "Start our chat over",
  keepIt: "Keep it",
  forgotten: "Forgotten.",
  confirmAll: "Forget everything you've told me here? I can't undo this.",
  allDone: "Done. I've forgotten everything you told me here.",
  allDoneDmScoped: "Done. I've forgotten everything you told me in our DMs. Your server notes stay separate.",
  allDoneDm: "Done. I've forgotten everything you told me, here and in servers.",
  memoryOff: "Okay. I won't save anything new about you here, and I won't use what I have. Your notes stay until they're cleared.",
  memoryOn: "Okay. I'll remember you again.",
  dmStartedOver: "Started over. I've forgotten our conversation. I still remember what you told me about yourself.",

  // Staff's commands
  restarted: "Started over. I've forgotten this channel's conversation. I still remember what people told me about themselves.",
  quieted: "Okay. I'll stay out of conversations here for {for}. I'll still answer anyone who talks to me.",
  unquieted: "I'm back to joining in here.",
  saying: "Okay. I'm saying it now.",
  sayQueued: "Okay. I'll say it as soon as I finish what I'm saying here.",
  sayResting: "I'm resting until {time}, so I can't say it now.",
  sayRefused: "I can't talk in this channel. Check that I'm added here and can send messages.",
  sayQuiet: "This channel is quiet for me, so I can't talk here. Change that in /settings.",
  introPosted: "Posted. To change where I chat and what I know about this server, use /settings.",
  serverOnly: "Use this in a server channel.",

  // The intro card
  introTitle: "Hi, I'm {name}",
  introHow: "Say **{word}** anywhere in a message, @mention me, or reply to me.",
  introHowFirst: "Start a message with **{word}**, @mention me, or reply to me.",
  introChat: "Here I answer everyone.",
  introPictures: "Ask me for a picture any time.",
  introAi: "-# I'm an AI character, so I can get things wrong. Tell me to hush if I talk too much.",
  introFanMade: "-# I'm a fan-made AI character, so I can get things wrong. Tell me to hush if I talk too much.",
} as const;

/** The bot's notes to the character: lines starting ⟦bot⟧ in a turn (instructions.ts tells it what they are). */
export const BOT = {
  teen: "⟦bot⟧ Content here. Teen (mild swearing, spooky stories, romance only between story characters, nothing sexual).",
  kids: "⟦bot⟧ Content here. Kid-friendly (no swearing, no romance, no scary stories, nothing sexual).",
  picturesOn: "Pictures are on.",
  picturesOff: "Pictures are off here. If asked, say you can't send pictures here.",
  server: "⟦bot⟧ About this server. {notes}",
  about: "⟦bot⟧ About {name}. {notes}",
  talked: "You've talked on {days} since {date}.",
  firstDay: "You first talked today.",
  before: "⟦bot⟧ Just before this, in the channel. {lines}",
  batch: "⟦bot⟧ Several people wrote while you were answering.",
  hush: "⟦bot⟧ {name} asked you to stay out of conversations here. Agree in a few words, in your voice. For a day you'll only answer when someone talks to you here.",
  /** In a chat channel, where it answers everyone until staff's `chat quiet`. */
  hushChat: "⟦bot⟧ {name} asked you to talk less here. Agree in a few words, in your voice. This is your chat channel, so you'll still answer here, but for a day you won't start conversations or join in.",
  noPictures: "⟦bot⟧ No more pictures for {name} today. If they ask, say you'll draw again tomorrow.",
  chime: "⟦bot⟧ Nobody asked you, but you may join in. One short message about what was just said, in your voice. If you have nothing worth adding, answer only: (skip)",
  starter: "⟦bot⟧ No one has talked here for a while, but people are around in the server. Start a conversation with one short message: a question or a thought that fits you and this server. Don't say it has been quiet.",
  staffSay: "⟦bot⟧ Staff asked you to tell everyone here this, in your own words and voice, briefly: {what}",
  welcome: "⟦bot⟧ {names} just joined the server. Welcome them in one or two short lines, in your voice.",
} as const;

/**
 * The dashboard's words for staff (page.tsx has its fixed labels; the settings' labels and help are settings.ts's). The
 * page speaks about the character, as the cards' staff lines do. Notes are never shown: only who has them, and how many.
 */
export const PAGE = {
  // The head: whether it answers now.
  ready: "Ready",
  /** The head's tag says why it rests; "Back" beside it says when. */
  resting: "Out of AI for today",
  restingHere: "Out of replies here today",
  /** The owner's AI budget: buying credits lifts it (credits.ts, bot_credit_out), and the character tries again hourly. */
  restingLine: "This bot's AI for today is used up, so it isn't answering in any server. It answers again within the hour after the bot's owner buys credits.",
  /** Replies today's hint while it rests for the AI budget, so its count isn't read as the reason. */
  repliesPaused: "Paused. The bot's AI for today is used up.",
  restingHereLine: "It used all of today's replies in this server. Raise Replies a day in In this server to let it answer again now.",

  // About (the page says above them that the owner changes all of it by asking camel-builder).
  dmOn: "People can chat with it in DMs.",
  dmOff: "It doesn't answer DMs.",

  // In this server
  starterNeedsChannel: "It can't start conversations until you pick a chat channel in Where it talks.",
  memoryOffLine: "Memory is off here, so it doesn't save or use notes about people. What it kept is deleted 30 days after Memory was turned off, unless you turn it on again.",

  // Memory
  memoriesLine: (command: string) => `You see who it remembers and how many notes it keeps, never what they say. Wrong note? Forget that person's notes here. They can also see and clear their own with /${command}.`,
  /** The choices of Joining in and Content as the page's selects show them (any other choice: its words to the first period). */
  choiceLabels: {
    off: "Never (only when someone talks to it)", rarely: "Rarely (a few times a day)", sometimes: "Sometimes (up to 20 times a day)",
    kids: "Kid-friendly (for younger servers)", teen: "Teen (mild swearing, spooky stories)",
  } as Readonly<Record<string, string>>,
  offForThem: "Off for them",
  noNotes: "It keeps no notes about them here.",
  theyTurnedOff: "They turned memory off for themselves, so it doesn't save or use notes about them here.",
  /** Forget their notes' window, then what happens next: new notes (with /memories' name), they turned it off, or the server did. */
  forgetPersonLine: (notes: number, after: { next: "new"; command: string } | { next: "theyOff" | "serverOff" }) =>
    `The ${plural(notes, "note")} it keeps about them here ${notes === 1 ? "is" : "are"} deleted. Nobody is told. ${
      after.next === "new" ? `It starts new notes the next time they talk to it, unless they turn memory off with /${after.command}.`
        : after.next === "theyOff" ? "Memory stays off for them." : "Memory is off in this server, so it doesn't start new ones."}`,
  /** Forget everything's window: `memoryOn`, whether it starts new notes as people talk to it. */
  forgetServerLine: (notes: number, people: number, memoryOn: boolean) =>
    `${plural(notes, "note")} about ${plural(people, "person", "people")} ${notes === 1 ? "is" : "are"} deleted. Nobody is told. ${
      memoryOn ? "It starts new notes as people talk to it. To stop that, turn off Memory on the In this server tab." : "Memory is off here, so it doesn't start new ones."}`,

  // Done
  saved: "Saved.",
  toggled: {
    memory: { on: "Memory is on. It remembers what people tell it here again.", off: "Memory is off. It stops saving and using notes here now, and deletes them in 30 days unless you turn it on again." },
    pictures: { on: "Pictures are on here.", off: "Pictures are off here." },
    starter: { on: "It starts conversations in its first chat channel again.", off: "It won't start conversations here." },
  },
  forgotPerson: (notes: number) => `Forgot ${plural(notes, "note")} about them. Nobody is told.`,
  forgotServer: (notes: number, people: number) => `Forgot ${plural(notes, "note")} about ${plural(people, "person", "people")} here. Nobody is told.`,

  // Saying no
  reload: "That didn't work. Reload the page and try again.",
  /** A channel that isn't one of this server's listed channels: on the page, a newly picked thread (a read it can't make). */
  channelsNotListed: "Pick channels from this server's list. New threads are added in Discord, with the bot's settings command.",
  cantReadChannels: "The bot can't read this server's channels right now, so it can't save them. Try again later.",
  changed: "Something changed since you opened this. Open it again.",
  /** Forget everything when the count moved since the window opened (a note saved meanwhile): the new count, press again. */
  changedServer: (notes: number, people: number) =>
    `Something changed. It now keeps ${plural(notes, "note")} about ${plural(people, "person", "people")} here. Press Forget everything again to forget them all.`,
  noNotesHere: "It keeps no notes in this server.",
  noPictures: "This bot doesn't make pictures. The bot's owner can turn them on by asking camel-builder.",
  /** Replies a day above the most allowed in a server someone else added the bot to. */
  othersDailyReplies: (most: number) => `In this server the bot's owner allows up to ${formatNumber(most)} replies a day.`,
  // A value /settings wouldn't take is refused in core.checkSetting's own sentence ("Replies a day takes …").

  // Changes made on this page (its fold): one line each.
  log: {
    turned: (label: string, on: boolean) => `Turned ${label} ${on ? "on" : "off"}.`,
    changed: (labels: readonly string[]) => `Changed ${joinList([...labels])}.`,
    forgotPerson: (notes: number) => `Forgot ${plural(notes, "note")} about a member.`,
    forgotServer: (notes: number, people: number) => `Forgot ${plural(notes, "note")} about ${plural(people, "person", "people")}.`,
    someone: "Someone",
  },
} as const;
