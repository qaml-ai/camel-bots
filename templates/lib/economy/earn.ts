// Chat coins: run for every message in the bot's channels, so it is kept cheap. Economy answers no message, so it
// reads every one on purpose. Bots earn nothing; a message addressed to another camel bot still does (a person talking
// here). After core's two queries a message costs one statement (the upsert that pays or doesn't), and a paid one (at
// most one a minute a member) a second (its day row). No Discord call, no AI.
import type { Ctx, MessageEvent } from "camel-bots";
import { earnChat, MAX_AMOUNT } from "./ledger.ts";
import { here, roll } from "./format.ts";
import { multiplierNow, type EconomyCore } from "./settings.ts";

/** Shorter messages earn nothing. */
export const MIN_CHARACTERS = 4;

export async function chatCoins(event: MessageEvent, ctx: Ctx, core: EconomyCore): Promise<void> {
  const text = event.message.content.trim();
  if (!event.guild || event.message.fromBot || text.length < MIN_CHARACTERS) return;
  const h = await here(ctx, core, event.guild);
  if (!h.s.chatCoins || h.s.noCoinChannels.includes(event.channel)) return;
  // Nothing pays during a raid (core's raid mode, one per server, read free with the settings): paying the rows of new
  // accounts talking would make the raid worth doing. Earning, buying and playing are still open.
  if (await core.raid.get(event.guild)) return;
  const amount = Math.min(Math.round(roll(h.s.chatMin, h.s.chatMax) * multiplierNow(h.s, h.now)), h.s.chatDailyCap || MAX_AMOUNT);
  if (amount >= 1) await earnChat(h, event.user.id, event.user.name, amount, hashText(text));
}

/** A 32-bit hash (FNV-1a) of a message's words: the last paid message is kept as this, never as text. */
export function hashText(text: string): number {
  let hash = 0x811c9dc5;
  for (const char of text.toLowerCase().replace(/\s+/g, " ")) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  return (hash >>> 0) || 1;
}
