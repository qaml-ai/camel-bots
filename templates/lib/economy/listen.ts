// Economy on core's bus (seams.md, section 3). Other modules pay and charge through economy's two requests, answered
// in the asker's own event (so a charge and what it paid for are saved together, or not at all), and two other
// modules' events become coins. Coins for another module's event (applications:decided, shifts:ended) are a listener in
// the bot's own `custom` module that emits economy:reward.
import type { Ctx } from "camel-bots";
import type { AnswerOf, Events } from "../core/index.ts";
import { charge, isAmount, reward } from "./ledger.ts";
import { here, money } from "./format.ts";
import { ticketClosed } from "./items.ts";
import type { EconomyCore } from "./settings.ts";

/** Trivia: a coin for this many points (rounded down). */
export const TRIVIA_POINTS_PER_COIN = 10;
/** A trivia round pays only with this many players, so nobody farms coins alone; a daily answer always pays. */
export const TRIVIA_MIN_PLAYERS = 2;
/** Coins for each level reached: a level-up to level 5 pays 5 × this. */
export const LEVEL_UP_COINS = 100;

type On<K extends keyof Events> = (data: Events[K], ctx: Ctx, core: EconomyCore) => Promise<AnswerOf<K> | void>;

export const LISTENERS: { [K in "economy:reward" | "economy:charge" | "trivia:points" | "leveling:level-up" | "tickets:closed"]: On<K> } = {
  // A prize, never multiplied, frozen or not. A bad amount isn't paid (nothing is answered).
  "economy:reward": async (data, ctx, core) => {
    if (!isAmount(data.amount)) return core.log(`economy:reward from ${data.from}: ${data.amount} isn't a whole amount from 1 to 1,000,000,000`);
    return { balance: await reward(await here(ctx, core, data.guild), data.user, data.name, data.amount, data.from, data.note) };
  },
  // A fee: refused, with the sentence to show, when they're short or frozen.
  "economy:charge": async (data, ctx, core) => {
    if (!isAmount(data.amount)) return { ok: false, text: "That costs an amount the bot can't charge." };
    const h = await here(ctx, core, data.guild);
    const charged = await charge(h, data.user, data.amount, data.from, data.note);
    if (charged.ok) return charged;
    return { ok: false, text: charged.frozen ? "Staff froze your coins, so you can't spend them." : `You need ${money(h, charged.short)} more.` };
  },
  // A coin for each TRIVIA_POINTS_PER_COIN points. Staff changes to points emit nothing.
  "trivia:points": async (data, ctx, core) => {
    const coins = Math.floor(data.points / TRIVIA_POINTS_PER_COIN);
    if (coins >= 1 && (data.reason === "daily" || data.players >= TRIVIA_MIN_PLAYERS)) await reward(await here(ctx, core, data.guild), data.user, data.name, coins, "trivia");
  },
  // Chat took them to a new level (staff XP changes emit nothing).
  "leveling:level-up": async (data, ctx, core) => {
    if (data.level > data.from) await reward(await here(ctx, core, data.guild), data.user, data.name, Math.min(data.level * LEVEL_UP_COINS, 1_000_000_000), "leveling");
  },
  // A request item that opened a ticket is done when its ticket closes.
  "tickets:closed": async (data, ctx, core) => ticketClosed(await here(ctx, core, data.guild), data.ticket, data.by),
};
