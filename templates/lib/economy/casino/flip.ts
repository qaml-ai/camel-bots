// Coin flip: call heads or tails; a right call pays FLIP_PAYS × the bet.
import { money } from "../format.ts";
import type { Here } from "../format.ts";
import { FLIP_FOOTER, FLIP_PAYS, payout } from "./odds.ts";
import { random } from "./rng.ts";
import type { Round } from "./play.ts";

export function flipRound(h: Here, bet: number, call: string): Round {
  const side = random() < 0.5 ? "heads" : "tails";
  const called = call === "tails" ? "tails" : "heads";
  const paid = side === called ? payout(bet, FLIP_PAYS) : 0;
  return {
    payout: paid, again: "Flip again", footer: FLIP_FOOTER,
    card: balance => ({
      title: `🪙 ${side === "heads" ? "Heads" : "Tails"}`,
      text: [paid ? `You called ${called} and won **${money(h, paid - bet)}**. You have ${money(h, balance)}.` : `You called ${called} and lost ${money(h, bet)}. You have ${money(h, balance)}.`],
    }),
  };
}
