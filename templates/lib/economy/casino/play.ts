// The casino's table: who may play where, one game as one `bet()`, the game card with Again and Odds, and the Odds
// card with this server's last 30 days. A new game (dice, roulette) is a file like flip.ts, added to GAMES below.
import type { LayoutMessage } from "camel-bots";
import { card, channelMention, joinList, plural, privately, userMention } from "../../core/index.ts";
import { bet } from "../ledger.ts";
import { button, buttons, cmd, money, type Here } from "../format.ts";
import { wallet } from "../store.ts";
import { GAME_GAP_MS, MIN_BET, oddsLines, percent } from "./odds.ts";
import { flipRound } from "./flip.ts";
import { slotsRound } from "./slots.ts";

/** One game played: what it paid, and its card once the balance is known. */
export interface Round { payout: number; again: string; footer: string; card(balance: number): { title: string; text: string[] } }

/** The games, by their command's name; `call` is a flip's heads or tails. */
const GAMES: Record<string, (h: Here, bet: number, call: string) => Round> = { flip: flipRound, slots: (h, bet) => slotsRound(h, bet) };

/** Play `game` for `user`: its public card, or why not (private). */
export async function playGame(h: Here, user: { id: string; name: string }, game: string, wager: number, call: string): Promise<LayoutMessage | string> {
  const { s } = h, round = GAMES[game];
  if (!s.casino || !round) return "The casino is off in this server.";
  if (s.casinoChannels.length && !s.casinoChannels.includes(h.channel)) return `The casino is in ${joinList(s.casinoChannels.map(channelMention), "or")}.`;
  if (!Number.isInteger(wager) || wager < MIN_BET || wager > s.maxBet) return `Bets are from ${money(h, MIN_BET)} to ${money(h, s.maxBet)}.`;
  const w = await wallet(h.ctx, h.guild, user.id);
  if (w.balance < wager) return `You have ${money(h, w.balance)}, which isn't enough for that bet.`;
  if (w.frozen) return "Staff froze your coins, so you can't bet.";
  const wait = w.game_at + GAME_GAP_MS - h.now;
  if (wait > 0) return `Next game in ${plural(Math.ceil(wait / 1000), "second")}.`;
  const played = round(h, wager, call);
  const balance = await bet(h, w, user.name, wager, played.payout);
  if (balance === null) return `You have ${money(h, w.balance)}, which isn't enough for that bet.`;
  return card({
    ...played.card(balance), footer: played.footer,
    rows: [buttons(button(`again:${game}:${wager}:${call || "-"}:${user.id}`, `${played.again} · ${money(h, wager)}`, "primary"), button("odds", "Odds"))],
  });
}

/** Again: only the player, the same bet, on the same card. */
export async function playAgain(h: Here, user: { id: string; name: string }, parts: string[], messageId?: string): Promise<void> {
  const [game = "", wager = "", call = "", player = ""] = parts;
  if (player !== user.id) return void (await h.ctx.reply(privately(`This is ${userMention(player)}'s game. Start your own with ${cmd(h, game)}.`)));
  const played = await playGame(h, user, game, Number(wager), call === "-" ? "" : call);
  if (typeof played === "string") await h.ctx.reply(privately(played));
  else if (messageId) await h.ctx.discord.edit(messageId, played);
  else await h.ctx.reply(played);
}

/** The casino here over the last 30 days: games played, coins bet and paid back. The Odds card and the page show it. */
export async function casinoMonth(h: Here): Promise<{ games: number; wagered: number; won: number }> {
  const [row] = await h.ctx.sql.query<{ games: number; wagered: number; won: number }>(
    "select coalesce(sum(games), 0) as games, coalesce(sum(wagered), 0) as wagered, coalesce(sum(won), 0) as won from economy_days where guild_id = ? and day > ?", h.guild, h.day - 30);
  return row ?? { games: 0, wagered: 0, won: 0 };
}

/** How the casino pays, and what it paid back here in the last 30 days (private). */
export async function oddsCard(h: Here): Promise<LayoutMessage> {
  const row = await casinoMonth(h);
  const here = row.games
    ? `${plural(row.games, "game")}. ${money(h, row.wagered)} bet. ${money(h, row.won)} paid back (${percent(row.won / row.wagered)}).`
    : "Nobody has played here in the last 30 days.";
  return card({
    title: "How the casino pays", ephemeral: true, text: [...oddsLines(), `**Here, last 30 days.** ${here}`],
    footer: "Coins are for fun. They can't be bought with money or cashed out. A payout that isn't a whole number of coins rounds up or down by chance, so on average each game pays exactly what it says.",
  });
}
