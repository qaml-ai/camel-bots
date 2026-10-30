// Every fixed word the character's module says. camel-builder may rephrase these in the character's voice. `{time}` is
// a Discord timestamp ("in 3 hours"); `{name}` someone's name. The words that are the character's own (greeting, rest
// line, emoji) are in persona.ts; ⟦bot⟧ lines are the bot's notes to the character, which people never see.
import { MEMORIES_OWNER_LINE } from "./config.ts";

/** The helpline line (README.md, "Notes"): two helplines, the US and Canada's, and a list for everywhere else. */
const HELPLINE = "If you're going through something hard, you don't have to handle it alone. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.";

export const SAY = {
  // Limits (README.md, "Limits")
  hourBreak: "Let's take a little break, {name}. I can talk again {time}.",
  dayBreak: "We've talked a lot today, {name}. I can talk again {time}.",
  serverBreak: "I've talked a lot today, so I'm taking a break here. I'll be back {time}.",
  cantThink: "I can't think straight right now. Try me again in a few minutes.",
  lostTrack: "Sorry, I lost track of what was said while I was busy. Could you say it again?",
  dmBusy: "I'm talking with a lot of people right now. Send that again in a minute?",
  /** The whole answer, when no answer can come, or while a message waits for room: normal text. After the character's own answer: small grey text. */
  crisis: HELPLINE,
  crisisAfter: `-# ${HELPLINE}`,

  // DMs
  dmAi: "-# I'm an AI character. Ask me what I remember about you any time.",
  dmOwnApp: "Send me a direct message any time. I answer there.",
  rememberButton: "What do you remember about me?",
  chatInDms: "Chat in DMs",

  // The memories card
  memTitle: "What I remember about you",
  memTalked: "We've talked on {days} since {date}.",
  memFirstDay: "We first talked on {date}.",
  memFooter: `Only you can see this list. I use it when I talk with you in this server. I forget our conversations after 30 days, but these notes stay until you clear them. ${MEMORIES_OWNER_LINE}`,
  memDmFooter: `Only you can see this list. Here in our DMs I use all of it. In a server I use only what you told me there, never our DM notes. ${MEMORIES_OWNER_LINE}`,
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
  allDoneDm: "Done. I've forgotten everything you told me, here and in servers.",
  memoryOff: "Okay. I won't save anything new about you here, and I won't use what I have. Your notes stay until you clear them.",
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
  safety: "⟦bot⟧ Safety. {name} may be going through something serious. Step out of character for this answer, as your safety rules say.",
  hush: "⟦bot⟧ {name} asked you to stay out of conversations here. Agree in a few words, in your voice. For a day you'll only answer when someone talks to you here.",
  /** In a chat channel, where it answers everyone until staff's `chat quiet`. */
  hushChat: "⟦bot⟧ {name} asked you to talk less here. Agree in a few words, in your voice. This is your chat channel, so you'll still answer here, but for a day you won't start conversations or join in.",
  noPictures: "⟦bot⟧ No more pictures for {name} today. If they ask, say you'll draw again tomorrow.",
  chime: "⟦bot⟧ Nobody asked you, but you may join in. One short message about what was just said, in your voice. If you have nothing worth adding, answer only: (skip)",
  starter: "⟦bot⟧ No one has talked here for a while, but people are around in the server. Start a conversation with one short message: a question or a thought that fits you and this server. Don't say it has been quiet.",
  staffSay: "⟦bot⟧ Staff asked you to tell everyone here this, in your own words and voice, briefly: {what}",
  welcome: "⟦bot⟧ {names} just joined the server. Welcome them in one or two short lines, in your voice.",
} as const;
