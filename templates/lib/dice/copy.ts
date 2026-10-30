// Every word dice says, in one place: change the voice or translate here. Names and anything people typed come in
// escaped already (index.ts's `echo`).
import { formatNumber as n } from "../core/index.ts";

export const COPY = {
  rolledOne: (name: string, shown: string, total: number) => `🎲 ${name} rolled a ${shown} and got **${n(total)}**.`,
  rolled: (name: string, shown: string, total: number, dice: string) => `🎲 ${name} rolled ${shown} and got **${n(total)}**${dice ? ` (${dice})` : ""}.`,
  natural20: " Natural 20!",
  natural1: " Ouch, a 1.",
  cantRoll: (text: string) => `I can't roll “${text}”. Try something like d20, 2d6 or 3d8+2.`,
  tooMany: "That's too many dice. Roll up to 100 dice with up to 1,000 sides.",
  flipped: (name: string, heads: boolean) => `🪙 ${name} flipped a coin. **${heads ? "Heads" : "Tails"}.**`,
  picked: (option: string) => `🤔 I pick **${option}**.`,
  pickTooFew: "Give me two or more options, split by commas.",
  pickTooMany: "That's too many options. 25 at most.",
  wait: "One moment. Try again in a second.",
  rollAgain: "Roll again",
  flipAgain: "Flip again",
  pickAgain: "Pick again",
};
