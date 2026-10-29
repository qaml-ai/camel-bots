// The casino's table: who may play where, one game as one `bet()`, the game card with Again and Odds, and the Odds
// card with this server's last 30 days. A new game (dice, roulette) is a file like flip.ts, added to GAMES below.
import type { Ctx, LayoutMessage } from "camel-bots";
import { card, channelMention, joinList, plural, privately, userMention } from "../../core/index.ts";
import { bet, book } from "../ledger.ts";
import { cmd, money } from "../format.ts";
import type { EconomyCore, Values } from "../settings.ts";
import { wallet } from "../store.ts";
import { GAME_GAP_MS, MIN_BET, oddsLines, percent } from "./odds.ts";
import { flipRound } from "./flip.ts";
import { slotsRound } from "./slots.ts";

/** One game played: what it paid, and its card once the balance is known. */
export interface Round { payout: number; again: string; footer: string; card(balance: number): { title: string; text: string[] } }

/** The games, by their command's name; `call` is a flip's heads or tails. */
const GAMES: Record<string, (s: Values, bet: number, call: string) => Round> = { flip: flipRound, slots: (s, bet) => slotsRound(s, bet) };

/** Play `game` for `user`: its public card, or why not (private). */
export async function playGame(ctx: Ctx, core: EconomyCore, guild: string, channel: string, user: { id: string; name: string }, game: string, wager: number, call: string): Promise<LayoutMessage | string> {
  const s = await core.settings(guild);
  const round = GAMES[game];
  if (!s.casino || !round) return "The casino is off in this server.";
  if (s.casinoChannels.length && !s.casinoChannels.includes(channel)) return `The casino is in ${joinList(s.casinoChannels.map(channelMention), "or")}.`;
  if (!Number.isInteger(wager) || wager < MIN_BET || wager > s.maxBet) return `Bets are from ${money(s, MIN_BET)} to ${money(s, s.maxBet)}.`;
  const b = await book(ctx, core, guild);
  const w = await wallet(ctx, guild, user.id);
  if (w.balance < wager) return `You have ${money(s, w.balance)}, which isn't enough for that bet.`;
  if (w.frozen) return "Staff froze your coins, so you can't bet.";
  const wait = w.game_at + GAME_GAP_MS - b.now;
  if (wait > 0) return `Next game in ${plural(Math.ceil(wait / 1000), "second")}.`;
  const played = round(s, wager, call);
  const balance = await bet(b, w, user.name, wager, played.payout);
  if (balance === null) return `You have ${money(s, w.balance)}, which isn't enough for that bet.`;
  const shown = played.card(balance);
  return card({
    ...shown, footer: played.footer,
    rows: [{ type: "row", components: [
      { type: "button", customId: `economy:again:${game}:${wager}:${call || "-"}:${user.id}`, label: `${played.again} · ${money(s, wager)}`, style: "primary" },
      { type: "button", customId: "economy:odds", label: "Odds", style: "secondary" },
    ] }],
  });
}

/** Again: only the player, the same bet, on the same card. */
export async function playAgain(ctx: Ctx, core: EconomyCore, guild: string, channel: string, user: { id: string; name: string }, parts: string[], messageId?: string): Promise<void> {
  const [game = "", wager = "", call = "", player = ""] = parts;
  if (player !== user.id) return void (await ctx.reply(privately(`This is ${userMention(player)}'s game. Start your own with ${cmd(game)}.`)));
  const played = await playGame(ctx, core, guild, channel, user, game, Number(wager), call === "-" ? "" : call);
  if (typeof played === "string") await ctx.reply(privately(played));
  else if (messageId) await ctx.discord.edit(messageId, played);
  else await ctx.reply(played);
}

/** How the casino pays, and what it paid back here in the last 30 days (private). */
export async function oddsCard(ctx: Ctx, core: EconomyCore, guild: string): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const b = await book(ctx, core, guild);
  const [row] = await ctx.sql.query<{ games: number; wagered: number; won: number }>(
    "select coalesce(sum(games), 0) as games, coalesce(sum(wagered), 0) as wagered, coalesce(sum(won), 0) as won from economy_days where guild_id = ? and day > ?", guild, b.day - 30);
  const here = row?.games
    ? `**Here, last 30 days.** ${plural(row.games, "game")}. ${money(s, row.wagered)} bet. ${money(s, row.won)} paid back (${percent(row.won / row.wagered)}).`
    : "**Here, last 30 days.** Nobody has played here in the last 30 days.";
  return card({
    title: "How the casino pays", ephemeral: true, text: [...oddsLines(), here],
    footer: "Coins are for fun. They can't be bought with money or cashed out. A payout that isn't a whole number of coins rounds up or down by chance, so on average each game pays exactly what it says.",
  });
}
