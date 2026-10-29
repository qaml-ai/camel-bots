// `/coins give`: members send coins to each other. Small gifts just go; big ones ask first (a one-use confirm). The
// alt rules bind the sender only: new Discord accounts and new members can't send, and nobody gets more than the
// receive limit a day from other members. Anyone may send to a newcomer, and earning, buying and playing are never
// limited this way.
import type { CommandEvent, Ctx, InteractionEvent } from "camel-bots";
import { fitText, privately, timestamp, userMention } from "../core/index.ts";
import { book, isAmount, MAX_AMOUNT, send, type Book } from "./ledger.ts";
import { dayStart, inWords, log, money, quote, safe } from "./format.ts";
import type { EconomyCore, Values } from "./settings.ts";
import { addPending, wallet } from "./store.ts";

/** A gift this big, or half their balance or more, asks to confirm first. */
export const CONFIRM_FROM = 1_000;
/** Gifts this big go in the log channel. */
export const LOG_FROM = 5_000;

type Gift = { to: string; toName: string; amount: number; note: string };

/** When a Discord account was made, from its id. */
export const accountMade = (user: string) => Number((BigInt(user) >> 22n) + 1_420_070_400_000n);

export async function giveCommand(event: CommandEvent, ctx: Ctx, core: EconomyCore, guild: string): Promise<void> {
  const to = String(event.options.member ?? "");
  const gift: Gift = {
    to, toName: event.resolved?.users?.[to]?.name ?? "That member", amount: Number(event.options.amount),
    note: typeof event.options.note === "string" ? fitText(event.options.note.trim(), 100) : "",
  };
  const s = await core.settings(guild);
  const b = await book(ctx, core, guild);
  const refused = await checkGift(core, s, b, event.user.id, gift, event.resolved?.users?.[to]?.bot === true);
  if (typeof refused === "string") return void (await ctx.reply(privately(refused)));
  if (gift.amount < CONFIRM_FROM && gift.amount < refused / 2) return void (await give(core, s, b, event.user.name, event.user.id, gift, line => ctx.reply(line)));
  const id = await addPending(ctx, guild, event.user.id, "give", gift);
  await ctx.reply({
    content: `Send ${money(s, gift.amount)} to ${safe(gift.toName)}? You'll have ${money(s, refused - gift.amount)} left.`, ephemeral: true,
    components: [{ type: "row", components: [
      { type: "button", customId: `economy:ok:${id}`, label: `Send ${money(s, gift.amount)}`, style: "success" },
      { type: "button", customId: `economy:no:${id}`, label: "Cancel", style: "secondary" },
    ] }],
  });
}

/** The confirm's Send: checked again as it is now, then the public line in the channel. */
export async function giveConfirmed(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, gift: Gift): Promise<void> {
  const s = await core.settings(guild);
  const b = await book(ctx, core, guild);
  const refused = await checkGift(core, s, b, event.user.id, gift, false);
  const done = typeof refused === "string" ? refused : "Sent.";
  if (event.message) await ctx.discord.edit(event.message.id, { content: done, components: [] });
  else await ctx.reply(privately(done));
  // The public line goes in the channel where they sent it: the event's channel, which always works.
  if (typeof refused !== "string") await give(core, s, b, event.user.name, event.user.id, gift, line => ctx.discord.send(event.channel, line));
}

async function give(core: EconomyCore, s: Values, b: Book, fromName: string, from: string, gift: Gift, say: (line: string) => Promise<unknown>): Promise<void> {
  if (!(await send(b, from, { id: gift.to, name: gift.toName }, gift.amount, gift.note))) throw new Error("the sender's balance changed after it was checked");
  await say(`💸 ${safe(fromName)} sent **${money(s, gift.amount)}** to ${userMention(gift.to)}.${quote(gift.note)}`);
  if (gift.amount >= LOG_FROM) await log(core, s, b.guild, `💸 ${safe(fromName)} sent ${money(s, gift.amount)} to ${safe(gift.toName)}.${quote(gift.note)}`);
}

/** Why the gift can't go (in the spec's order), or the sender's balance when it can. */
async function checkGift(core: EconomyCore, s: Values, b: Book, from: string, gift: Gift, toBot: boolean): Promise<string | number> {
  if (gift.to === from) return "You can't send coins to yourself.";
  if (toBot) return "Bots don't have coins.";
  if (!Number.isInteger(gift.amount) || gift.amount < 1) return `Send at least ${money(s, 1)}.`;
  if (!isAmount(gift.amount)) return `Send at most ${money(s, MAX_AMOUNT)} at a time.`;
  const receiver = await core.member(b.guild, gift.to);
  if (!receiver) return `${safe(gift.toName)} isn't in this server.`;
  if (receiver.bot) return "Bots don't have coins.";
  const sender = await wallet(b.ctx, b.guild, from);
  if (sender.frozen) return "Staff froze your coins, so you can't send them.";
  const made = accountMade(from);
  if (b.now - made < s.minAccountAge) return `Your Discord account is too new to send coins. You can from ${timestamp(made + s.minAccountAge)}.`;
  const joined = (await core.member(b.guild, from))?.joinedAt ?? 0;
  if (b.now - joined < s.newMemberWait) return `New members can send coins ${inWords(s.newMemberWait)} after joining. You can from ${timestamp(joined + s.newMemberWait)}.`;
  if (sender.balance < gift.amount) return `You have ${money(s, sender.balance)}, so you can't send ${money(s, gift.amount)}.`;
  const got = await wallet(b.ctx, b.guild, gift.to);
  const today = got.got_day === b.day ? got.got_today : 0;
  if (s.receiveLimit && today + gift.amount > s.receiveLimit) {
    return `${safe(gift.toName)} can only get ${money(s, Math.max(0, s.receiveLimit - today))} more from other members today. That resets ${timestamp(dayStart(b.day + 1, b.zone))}.`;
  }
  return sender.balance;
}
