// Slots: three reels; three of a kind or two 🍒 pay (odds.ts has the tables).
import { money } from "../format.ts";
import type { Here } from "../format.ts";
import { payout, slotsFooter, slotsPays, spinReel } from "./odds.ts";
import type { Round } from "./play.ts";

export function slotsRound(h: Here, bet: number): Round {
  const reels = [spinReel(), spinReel(), spinReel()];
  const times = slotsPays(reels);
  const paid = times ? payout(bet, times) : 0;
  const what = reels[0] === reels[1] && reels[1] === reels[2] ? `Three ${reels[0]}!` : "Two cherries!";
  return {
    payout: paid, again: "Spin again", footer: slotsFooter(),
    card: balance => ({
      title: "🎰 Slots",
      text: [reels.join(" "), paid ? `${what} You won **${money(h, paid - bet)}**. You have ${money(h, balance)}.` : `No luck this time. You lost ${money(h, bet)}. You have ${money(h, balance)}.`],
    }),
  };
}
