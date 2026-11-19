// `/coins give`: members send coins to each other. Small gifts just go; big ones ask first (a one-use confirm). The
// alt rules bind the sender only: new Discord accounts and new members can't send, and nobody gets more than the
// receive limit a day from other members. Anyone may send to a newcomer, and earning, buying and playing are never
// limited this way.
import type { CommandEvent, InteractionEvent } from "camel-bots";
import { fitText, privately, timestamp, userMention } from "../core/index.ts";
import { isAmount, MAX_AMOUNT, send } from "./ledger.ts";
import { button, buttons, dayStart, inWords, log, money, quote, safe, type Here } from "./format.ts";
import { addPending, wallet } from "./store.ts";

/** A gift this big, or half their balance or more, asks to confirm first. */
export const CONFIRM_FROM = 1_000;
/** Gifts this big go in the log channel. */
export const LOG_FROM = 5_000;

export type Gift = { to: string; toName: string; amount: number; note: string };

/** When a Discord account was made, from its id. */
export const accountMade = (user: string) => Number((BigInt(user) >> 22n) + 1_420_070_400_000n);

export async function giveCommand(h: Here, event: CommandEvent): Promise<void> {
  const to = String(event.options.member ?? ""), resolved = event.resolved?.users?.[to];
  const gift: Gift = {
    to, toName: resolved?.name ?? "That member", amount: Number(event.options.amount),
    note: typeof event.options.note === "string" ? fitText(event.options.note.trim(), 100) : "",
  };
  const balance = resolved?.bot ? "Bots don't have coins." : await checkGift(h, event.user.id, gift);
  if (typeof balance === "string") return void (await h.ctx.reply(privately(balance)));
  if (gift.amount < CONFIRM_FROM && gift.amount < balance / 2) return give(h, event.user, gift, line => h.ctx.reply(line));
  const id = await addPending(h.ctx, h.guild, event.user.id, "give", gift);
  await h.ctx.reply({
    content: `Send ${money(h, gift.amount)} to ${safe(gift.toName)}? You'll have ${money(h, balance - gift.amount)} left.`, ephemeral: true,
    components: [buttons(button(`ok:${id}`, `Send ${money(h, gift.amount)}`, "success"), button(`no:${id}`, "Cancel"))],
  });
}

/**
 * The confirm's Send: checked again as it is now, then the coins move, the public line goes out and the confirm says
 * "Sent." The line is the click's own public answer, which Discord takes in a channel that hides the bot or won't let
 * it post, so no channel post is ever refused here. A line that still can't go keeps the gift and says so in the
 * confirm: the confirm is used either way, so it is never pressed twice.
 */
export async function giveConfirmed(h: Here, event: InteractionEvent, gift: Gift): Promise<void> {
  const balance = await checkGift(h, event.user.id, gift);
  if (typeof balance === "string") {
    if (event.message) await h.ctx.discord.edit(event.message.id, { content: balance, components: [] });
    return;
  }
  let done = "Sent.";
  await give(h, event.user, gift, line => h.ctx.reply(line).catch(() => { done = `Sent. I couldn't post it in this channel, so ${safe(gift.toName)} wasn't told.`; }));
  if (event.message) await h.ctx.discord.edit(event.message.id, { content: done, components: [] });
}

async function give(h: Here, from: { id: string; name: string }, gift: Gift, say: (line: string) => Promise<unknown>): Promise<void> {
  if (!(await send(h, from.id, { id: gift.to, name: gift.toName }, gift.amount, gift.note))) throw new Error("the sender's balance changed after it was checked");
  await say(`💸 ${safe(from.name)} sent **${money(h, gift.amount)}** to ${userMention(gift.to)}.${quote(gift.note)}`);
  if (gift.amount >= LOG_FROM) await log(h, `💸 ${safe(from.name)} sent ${money(h, gift.amount)} to ${safe(gift.toName)}.${quote(gift.note)}`);
}

/** Why the gift can't go (in the spec's order), or the sender's balance when it can. */
async function checkGift(h: Here, from: string, gift: Gift): Promise<string | number> {
  const { s, now } = h;
  if (gift.to === from) return "You can't send coins to yourself.";
  if (!Number.isInteger(gift.amount) || gift.amount < 1) return `Send at least ${money(h, 1)}.`;
  if (!isAmount(gift.amount)) return `Send at most ${money(h, MAX_AMOUNT)} at a time.`;
  const receiver = await h.core.member(h.guild, gift.to);
  if (!receiver) return `${safe(gift.toName)} isn't in this server.`;
  if (receiver.bot) return "Bots don't have coins.";
  const sender = await wallet(h.ctx, h.guild, from);
  if (sender.frozen) return "Staff froze your coins, so you can't send them.";
  const made = accountMade(from);
  if (now - made < s.minAccountAge) return `Your Discord account is too new to send coins. You can from ${timestamp(made + s.minAccountAge)}.`;
  const joined = (await h.core.member(h.guild, from))?.joinedAt ?? 0;
  if (now - joined < s.newMemberWait) return `New members can send coins ${inWords(s.newMemberWait)} after joining. You can from ${timestamp(joined + s.newMemberWait)}.`;
  if (sender.balance < gift.amount) return `You have ${money(h, sender.balance)}, so you can't send ${money(h, gift.amount)}.`;
  const got = await wallet(h.ctx, h.guild, gift.to);
  const today = got.got_day === h.day ? got.got_today : 0;
  if (s.receiveLimit && today + gift.amount > s.receiveLimit) {
    return `${safe(gift.toName)} can only get ${money(h, Math.max(0, s.receiveLimit - today))} more from other members today. That resets ${timestamp(dayStart(h.day + 1, h.zone))}.`;
  }
  return sender.balance;
}
