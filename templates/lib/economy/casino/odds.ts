// What the games pay, exactly, and what the Odds card says (worked out from these tables, so a change here changes it).
// Every game keeps a small, stated edge: a new one keeps between 1% and 5%.
import { formatNumber } from "../../core/text.ts";
import { random } from "./rng.ts";

/** The least bet; the most is the Biggest bet setting. */
export const MIN_BET = 10;
/** Time between a member's games. */
export const GAME_GAP_MS = 3_000;

/** Coin flip: a right call (one in two) pays this many times the bet (the bet back plus 95%). */
export const FLIP_PAYS = 1.95;

/** Slots: three independent reels, each symbol's chance out of 100. */
export const REEL: ReadonlyArray<{ symbol: string; weight: number }> = [
  { symbol: "🍒", weight: 25 }, { symbol: "🍋", weight: 22 }, { symbol: "🔔", weight: 20 },
  { symbol: "⭐", weight: 16 }, { symbol: "💎", weight: 11 }, { symbol: "7️⃣", weight: 6 },
];
/** Three of a kind pays this many times the bet. */
export const THREE_PAY: Readonly<Record<string, number>> = { "🍒": 10, "🍋": 12, "🔔": 20, "⭐": 30, "💎": 60, "7️⃣": 150 };
/** Exactly two 🍒 pays this; anything else pays nothing. No result pays less than the bet back. */
export const TWO_CHERRIES = 2;

/**
 * A payout of `bet` × `times` in whole coins: one that isn't whole (1.95× of 🪙 15 is 29.25) rounds up with the chance
 * of its fraction and down otherwise, so on average every game pays exactly what it says, at every bet.
 */
export function payout(bet: number, times: number): number {
  const hundredths = Math.round(bet * times * 100);
  return Math.floor(hundredths / 100) + (random() * 100 < hundredths % 100 ? 1 : 0);
}

/** One reel's symbol. */
export function spinReel(): string {
  let at = random() * REEL.reduce((sum, face) => sum + face.weight, 0);
  for (const face of REEL) if ((at -= face.weight) < 0) return face.symbol;
  return REEL[REEL.length - 1]!.symbol;
}

/** What three reels pay, as times the bet. */
export function slotsPays(reels: readonly string[]): number {
  if (reels[0] === reels[1] && reels[1] === reels[2]) return THREE_PAY[reels[0]!] ?? 0;
  return reels.filter(symbol => symbol === "🍒").length === 2 ? TWO_CHERRIES : 0;
}

const chance = (symbol: string) => (REEL.find(face => face.symbol === symbol)?.weight ?? 0) / REEL.reduce((sum, face) => sum + face.weight, 0);
/** Chance of exactly two 🍒. */
const twoCherries = () => 3 * chance("🍒") ** 2 * (1 - chance("🍒"));

/** What slots pay back over many spins (0.9604 for the tables above). */
export function slotsReturn(): number {
  return REEL.reduce((sum, face) => sum + chance(face.symbol) ** 3 * (THREE_PAY[face.symbol] ?? 0), 0) + twoCherries() * TWO_CHERRIES;
}

/** "1 in 4,630". */
const oneIn = (p: number) => `1 in ${formatNumber(Math.round(1 / p))}`;
/** "2.5%". */
export const percent = (share: number, digits = 1) => `${formatNumber(Number((share * 100).toFixed(digits)))}%`;

/** The Odds card's lines about each game. */
export function oddsLines(): string[] {
  const three = [...REEL].reverse().map(face => `Three ${face.symbol} ${THREE_PAY[face.symbol]}× (${oneIn(chance(face.symbol) ** 3)})`);
  three[0] = three[0]!.replace(/ (\d+×)/, " pay $1");
  const back = slotsReturn();
  return [
    `**Coin flip.** You win half the time. A win pays ${FLIP_PAYS}× your bet. The house keeps ${percent(1 - FLIP_PAYS / 2)}.`,
    `**Slots.** ${three.join(". ")}. Two 🍒 ${TWO_CHERRIES}× (${oneIn(twoCherries())}). It pays back ${(back * 100).toFixed(1)}%, so the house keeps ${percent(1 - back, 0)}.`,
  ];
}

/** The small line under a game. */
export const FLIP_FOOTER = `A right call pays ${FLIP_PAYS}× your bet. The house keeps ${percent(1 - FLIP_PAYS / 2)}.`;
export const slotsFooter = () => `Pays from ${TWO_CHERRIES}× (two 🍒) to ${Math.max(...Object.values(THREE_PAY))}× (three 7️⃣). It pays back ${percent(slotsReturn(), 0)} over many spins.`;
