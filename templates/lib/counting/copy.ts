// Every word counting says, in one place: change the voice or translate here. `name`s come in escaped already;
// `channel` is a channel mention.
import { formatNumber as n, plural } from "../core/index.ts";

/** "1 save is", "2 saves are", "no saves are". */
const savesLeft = (saves: number) => (saves === 0 ? "no saves are" : saves === 1 ? "1 save is" : `${n(saves)} saves are`);

export const COPY = {
  // `first` is the number a count starts from (nextNumber(0) in rules.ts: 1, or 2 when counting by 2s).
  reset: (name: string, said: number, next: number, first: number) => `❌ ${name} said ${n(said)}, but the next number was ${n(next)}. The count starts again. The next number is **${n(first)}**.`,
  resetTwice: (name: string, first: number) => `❌ ${name}, someone else has to count before you go again. The count starts again. The next number is **${n(first)}**.`,
  runReached: (run: number, best: number) => ` This run reached ${n(run)}. The best is ${n(best)}.`,
  saved: (name: string, said: number, next: number, left: number) =>
    `❌ ${name} said ${n(said)}, but the next number was ${n(next)}. A save kept the count going, and ${savesLeft(left)} left. The next number is still **${n(next)}**.`,
  savedTwice: (name: string, next: number, left: number) =>
    `❌ ${name}, someone else has to count before you go again. A save kept the count going, and ${savesLeft(left)} left. The next number is still **${n(next)}**.`,
  saveEarned: (count: number, saves: number) => `💯 ${n(count)}! The channel earned a save. It has ${n(saves)} now.`,
  deleted: (name: string, count: number, next: number) => `${name}'s ${n(count)} was deleted, so yours counts instead. The next number is **${n(next)}**.`,
  edited: (name: string, count: number, next: number) => `${name}'s message said ${n(count)} when it counted. The next number is **${n(next)}**.`,
  behind: (said: number, next: number) => `I missed some messages here, so I've taken ${n(said)} as the count. The next number is **${n(next)}**.`,
  cantReact: (channel: string) => `I can't add reactions in ${channel}, so I count without them. Give me Add Reactions there.`,
  cantReply: (channel: string) => `I can't send messages in ${channel}, so I count without saying anything. Give me Send Messages there.`,
  cantReadBack: (channel: string) => `I can't read back in ${channel}, so I can't check for missed numbers. Give me Read Message History there.`,
  noContent: "I can't read messages in this server, so typed answers and counting don't work. If this bot has its own app, turn on Message Content Intent in the Discord Developer Portal.",

  intro: { title: "Counting", start: (first: number) => `Count up from ${n(first)} here, one number a message.`, turns: "Take turns, since nobody counts twice in a row.",
    resets: "A wrong number starts the count again", resetsUnlessSave: ", unless the channel has a save", ignored: "Wrong numbers are ignored.",
    earns: "Every 100 numbers earns a save.", next: (next: number) => `The next number is **${n(next)}**.` },

  statsTitle: "Counting",
  statsAt: (channel: string, count: number, best: number, bestAt: string) => `${channel} is at **${n(count)}**. The best run reached **${n(best)}**, ${bestAt}.`,
  statsSaves: (saves: number) => `The channel has ${saves === 1 ? "1 save" : `${n(saves)} saves`}.`,
  topTitle: "### Top counters",
  topLine: (place: number, name: string, counts: number) => `**${place}.** ${name} · ${plural(counts, "number")}`,
  off: "Counting is off. Staff pick a counting channel in /settings.",
  nobodyYet: (channel: string, first: number) => `Nobody has counted yet. Type ${n(first)} in ${channel} to start.`,
  restored: (channel: string, count: number, next: number) => `${channel} is at ${n(count)} now. The next number is ${n(next)}.`,
  restoreNoChannel: "Pick a counting channel in /settings first.",
  restoreRange: "Give a number from 0 to 10,000,000.",
  inServers: "Counting is played in servers.",
  panelOn: (channel: string, count: number, best: number) => `**Counting.** ${channel} is at ${n(count)}. The best is ${n(best)}.`,
  panelOff: "**Counting.** Off. Pick a channel below.",
};

/** The dashboard's words: plain names and sentences, without Discord markup. */
export const PAGE = {
  member: "Member",
  nextLine: (next: number) => `${n(next)} is next.`,
  bestLine: (ago: string) => `Reached ${ago}.`,
  nobodyYet: "Nobody has counted yet.",
  savesLine: (_most: number, every: number) => `One per ${n(every)} numbers.`,
  peopleLine: "Counted at least once.",
  recordLine: (more: number) => `${n(more)} more to beat it.`,
  lastLine: (name: string, ago: string) => `Last counted by ${name}, ${ago}.`,
  savesHint: (every: number, most: number) => `Every ${n(every)} numbers earns a save, ${n(most)} at most. A mistake uses one instead of starting again.`,
  savesLocked: "Saves only work when a wrong number starts again.",
  setLine: (count: number, next: number) => `It's at ${n(count)} now, so the next number is ${n(next)}.`,
  ago: (count: number, unit: string) => `${plural(count, unit)} ago`,
  justNow: "just now",
  problems: {
    "counting-react": "The bot can't add reactions in the counting channel. Give the bot's role Add Reactions there in the channel's settings.",
    "counting-reply": "The bot can't send messages in the counting channel. Give it Send Messages there.",
    "counting-history": "The bot can't read back in the counting channel. Give it Read Message History there.",
    "message-content": "The bot can't read messages here. If it has its own app, turn on Message Content Intent in the Discord Developer Portal.",
    "counting-intro": "The bot couldn't post how counting works. Check it is added to the channel and has View Channel, Send Messages and Embed Links there.",
  },
  problemOther: "Counting needs a check. Open its settings in Discord to see what needs fixing.",
  rule: {
    turns: { on: "Turns are on.", off: "Turns are off. Members may count twice in a row." },
    resets: { on: "A wrong number starts again from 1.", off: "Wrong numbers are ignored. The count stays." },
    saves: { on: "Saves are on.", off: "Saves are off." },
    react: { on: "Reactions to right numbers are on.", off: "Reactions to right numbers are off. Records, ties, mistakes and earned saves still get one." },
  },
  savesFirst: "Saves only work when a wrong number starts again. Turn that on first.",
  channelOn: "Counting is on. The bot posted how it works in the channel.",
  channelOff: "Counting is off.",
  introBusy: "Counting is on. The bot will try posting how it works again shortly.",
  introNotPosted: "Counting is on, but the bot couldn't post how it works. Check the channel's permissions and Counting's settings in Discord.",
  channelInvalid: "Pick a text channel in this server.",
  channelRead: "Couldn't check that channel. Try again in a minute.",
  channelPermission: "You can't send messages in that channel, so you can't make the bot count there.",
  permissionRead: "Couldn't check your permissions there. Try again.",
  sameChannel: "Counting is already in that channel.",
  setDone: (count: number, next: number) => `The count is at ${n(count)}. The next number is ${n(next)}.`,
  setNoChannel: "Pick a counting channel first.",
  setRange: "Give a number from 0 to 10,000,000.",
  reload: "That choice no longer fits. Reload the page and try again.",
};
