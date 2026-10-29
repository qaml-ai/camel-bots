// Economy on core's bus (seams.md, section 3). Other modules pay and charge through economy's two requests, answered
// in the asker's own event (so a charge and what it paid for are saved together, or not at all), and two other
// modules' events become coins. Coins for another module's event (applications:decided, shifts:ended) are a listener in
// the bot's own `custom` module that emits economy:reward.
import type { Ctx } from "camel-bots";
import type { AnswerOf, Events } from "../core/index.ts";
import { book, charge, isAmount, reward } from "./ledger.ts";
import { money } from "./format.ts";
import type { EconomyCore } from "./settings.ts";

/** Trivia: a coin for this many points (rounded down). */
export const TRIVIA_POINTS_PER_COIN = 10;
/** A trivia round pays only with this many players, so nobody farms coins alone; a daily answer always pays. */
export const TRIVIA_MIN_PLAYERS = 2;
/** Coins for each level reached: a level-up to level 5 pays 5 × this. */
export const LEVEL_UP_COINS = 100;

/** economy:reward: a prize, never multiplied, frozen or not. Nothing is answered (not paid) for a bad amount. */
export async function onReward(data: Events["economy:reward"], ctx: Ctx, core: EconomyCore): Promise<AnswerOf<"economy:reward"> | undefined> {
  if (!isAmount(data.amount)) return void core.log(`economy:reward from ${data.from}: ${data.amount} isn't a whole amount from 1 to 1,000,000,000`);
  return { balance: await reward(await book(ctx, core, data.guild), data.user, data.name, data.amount, data.from, data.note) };
}

/** economy:charge: a fee; refused with the sentence to show when they're short or frozen. */
export async function onCharge(data: Events["economy:charge"], ctx: Ctx, core: EconomyCore): Promise<AnswerOf<"economy:charge">> {
  const s = await core.settings(data.guild);
  if (!isAmount(data.amount)) return { ok: false, text: "That costs an amount the bot can't charge." };
  const charged = await charge(await book(ctx, core, data.guild), data.user, data.amount, data.from, data.note);
  if (charged.ok) return charged;
  return { ok: false, text: charged.frozen ? "Staff froze your coins, so you can't spend them." : `You need ${money(s, charged.short)} more.` };
}

/** trivia:points: a coin for each TRIVIA_POINTS_PER_COIN points. Staff changes to points emit nothing. */
export async function onTrivia(data: Events["trivia:points"], ctx: Ctx, core: EconomyCore): Promise<void> {
  const coins = Math.floor(data.points / TRIVIA_POINTS_PER_COIN);
  if (coins < 1 || (data.reason === "round" && data.players < TRIVIA_MIN_PLAYERS)) return;
  await reward(await book(ctx, core, data.guild), data.user, data.name, coins, "trivia");
}

/** leveling:level-up (chat only; staff XP changes emit nothing). */
export async function onLevelUp(data: Events["leveling:level-up"], ctx: Ctx, core: EconomyCore): Promise<void> {
  if (data.level > data.from) await reward(await book(ctx, core, data.guild), data.user, data.name, Math.min(data.level * LEVEL_UP_COINS, 1_000_000_000), "leveling");
}
