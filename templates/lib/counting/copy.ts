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
