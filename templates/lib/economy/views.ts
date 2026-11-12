// What members look at: the balance card, the two leaderboards and the history. Change their look here. Boards show
// stored names, never mentions, so nobody on them is pinged; the history is private, so it may mention people.
import type { LayoutMessage } from "camel-bots";
import { card, fillTemplate, formatNumber, pageOf, pager, timestamp, userMention } from "../core/index.ts";
import { box, button, buttons, cmd, DAY, lines, money, quote, safe, type Here } from "./format.ts";
import { STREAK_MS } from "./daily.ts";
import { roleLine } from "./items.ts";
import { ensureSeeded } from "./shop.ts";
import { inventory, shopRoles, wallet } from "./store.ts";

type Who = { id: string; name: string; avatar?: string };

/** `/coins balance`: public. Its buttons work for whoever presses them, privately. */
export async function balanceCard(h: Here, who: Who, self: boolean): Promise<LayoutMessage> {
  await ensureSeeded(h);
  const w = await wallet(h.ctx, h.guild, who.id);
  const shared = { title: safe(who.name), ...(who.avatar ? { thumbnail: who.avatar } : {}), rows: [buttons(button("daily", "Daily", "primary"), button("work", "Work"), button("shop", "Shop"), button("items", "Items"), button("hist:me", "History"))] };
  if (!w.balance && !w.earned && !w.spent) return card({ ...shared, text: self ? `You have ${money(h, 0)} so far. Get your first coins with ${cmd(h, "daily")}.` : `${safe(who.name)} has no coins yet.` });
  const rank = await placeOf(h, w);
  const held = (await inventory(h.ctx, h.guild, who.id)).filter(row => row.qty > 0 && !row.role_id);
  return card({
    ...shared,
    text: lines(
      `${h.s.currencyEmoji} **${formatNumber(w.balance)}**.${rank ? ` Number ${formatNumber(rank.n)} of ${formatNumber(rank.of)} in this server.` : ""}`,
      w.frozen > 0 && "❄️ Staff froze these coins. They can't be sent, bet or spent for now.",
      w.streak > 1 && h.now - w.daily_at <= STREAK_MS && `🔥 ${w.streak}-day daily streak.`,
      held.map(row => `${safe(row.name)}${row.qty > 1 ? ` ×${row.qty}` : ""}`).join(" · "),
      (await shopRoles(h.ctx, h.guild, who.id)).map(roleLine).join("\n"),
    ),
    ...(w.earned || w.spent ? { footer: `Earned ${money(h, w.earned)} in all. Spent ${money(h, w.spent)} in the shop.` } : {}),
  });
}

/** A member's place on the richest board (number `n` of `of`), or undefined off it: frozen, or no coins. */
export async function placeOf(h: Here, w: { balance: number; frozen: number }): Promise<{ n: number; of: number } | undefined> {
  const [rank] = w.frozen || !w.balance ? [] : await h.ctx.sql.query<{ n: number; of: number }>(
    "select count(*) + 1 as n, (select count(*) from economy_members where guild_id = ? and balance > 0 and frozen = 0) as of from economy_members where guild_id = ? and balance > ? and frozen = 0",
    h.guild, h.guild, w.balance);
  return rank;
}

/** Members on a page of a board. */
export const BOARD_SIZE = 10;
export type Board = "rich" | "week";

/**
 * Rows of a board, `limit` from `offset`: the richest, or the top earners of the last 7 days (daily, role pay, work,
 * chat and prizes; not the casino, not gifts), so newcomers can win it. Frozen members are left off both. Each row
 * has the board's `total`. The card's board and the page's both read this.
 */
export async function boardRows(h: Here, board: Board, limit: number, offset: number): Promise<Array<{ user_id: string; name: string; n: number; total: number }>> {
  return board === "rich"
    ? h.ctx.sql.query<{ user_id: string; name: string; n: number; total: number }>(
      "select user_id, name, balance as n, count(*) over () as total from economy_members where guild_id = ? and balance > 0 and frozen = 0 order by balance desc, user_id limit ? offset ?",
      h.guild, limit, offset)
    : h.ctx.sql.query<{ user_id: string; name: string; n: number; total: number }>(
      `select t.user_id, m.name, sum(t.n) as n, count(*) over () as total from (
         select user_id, daily + pay + work + chat + prizes as n from economy_days where guild_id = ? and day > ?
         union all select user_id, delta from economy_log where guild_id = ? and kind = 'reward' and at > ?
       ) t join economy_members m on m.guild_id = ? and m.user_id = t.user_id and m.frozen = 0
       group by t.user_id having sum(t.n) > 0 order by n desc, t.user_id limit ? offset ?`,
      h.guild, h.day - 7, h.guild, h.now - 7 * DAY, h.guild, limit, offset);
}

/**
 * A page of a board (from 0): the richest, or the top earners of the last 7 days (daily, role pay, work, chat and
 * prizes; not the casino, not gifts), so newcomers can win it. Frozen members are left off both.
 */
export async function boardCard(h: Here, board: Board, page: number): Promise<LayoutMessage> {
  const at = Math.max(0, page);
  const rows = await boardRows(h, board, BOARD_SIZE, at * BOARD_SIZE);
  if (!rows.length && at > 0) return boardCard(h, board, 0);
  const tab = (which: Board, label: string) => button(`top:${which}:0:tab`, label, board === which ? "primary" : "secondary");
  return box([
    lines(`## 🏆 ${board === "rich" ? "Richest members" : "Top earners this week"}`,
      ...rows.map((row, index) => `${at * BOARD_SIZE + index + 1}. **${safe(row.name || "A member")}** · ${money(h, row.n)}`),
      !rows.length && `Nobody has any coins yet. Try ${cmd(h, "daily")}.`),
    buttons(tab("rich", "Richest"), tab("week", "Top earners this week")),
    pager(`economy:top:${board}`, at, Math.ceil((rows[0]?.total ?? 0) / BOARD_SIZE)),
  ], false);
}

/** A board button's board and page: `economy:top:<board>:<page>`. */
export function boardOf(customId: string): [Board, number] {
  const board: Board = customId.startsWith("economy:top:week") ? "week" : "rich";
  return [board, pageOf(customId, `economy:top:${board}`)];
}

/** Log lines on a page of the history. */
export const HISTORY_SIZE = 5;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export type Day = { day: number; daily: number; pay: number; work: number; works: number; chat: number; prizes: number; wagered: number; won: number; games: number };
type LogRow = { at: number; kind: string; delta: number; other_id: string | null; staff_id: string | null; source: string | null; note: string | null; item: string | null };

/** A member's last 7 days (today first). The card's history and the page's wallet both read this. */
export const lastDays = (h: Here, user: string) =>
  h.ctx.sql.query<Day>("select * from economy_days where guild_id = ? and user_id = ? and day > ? order by day desc", h.guild, user, h.day - 7);

/**
 * One day's line, with `amount` writing an amount ("🪙 100") and `signed` one with + or −: its label ("Today",
 * "Nov 10"), its total, and what made it, biggest first ("Daily 🪙 100, chat 🪙 40, casino 2 games −🪙 30").
 */
export function dayWords(today: number, day: Day, amount: (n: number) => string, signed: (n: number) => string): { label: string; total: number; said: string } {
  const casino = day.won - day.wagered;
  const parts: Array<[string, number]> = [["daily", day.daily], ["role pay", day.pay], [day.works === 1 ? "1 shift" : `${day.works} shifts`, day.work], ["chat", day.chat], ["prizes", day.prizes]];
  const shown = parts.filter(([, n]) => n > 0).map(([what, n]): [string, number] => [`${what} ${amount(n)}`, n]);
  if (day.games) shown.push([`casino ${day.games === 1 ? "1 game" : `${day.games} games`} ${signed(casino)}`, Math.abs(casino)]);
  const said = shown.sort((a, b) => b[1] - a[1]).map(([text]) => text).join(", ");
  return { label: dayLabel(today, day.day), total: day.daily + day.pay + day.work + day.chat + day.prizes + casino, said: `${said.charAt(0).toUpperCase()}${said.slice(1)}` };
}

/** A day (a number of days since 1970 in the server's zone) as the history names it: "Today", "Nov 10". */
export function dayLabel(today: number, day: number): string {
  const date = new Date(day * DAY);
  return day === today ? "Today" : `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

/** Each log line's words: {coins} the amount, {signed} it with + or −, {other}, {staff}, {item}, {source}, {note}. */
export const LOG_TEXT: Readonly<Record<string, string>> = {
  sent: "Sent {coins} to {other}.{note}", got: "Got {coins} from {other}.{note}", bought: "Bought {item} for {coins}.", refund: "Got {coins} back for {item}.",
  used: "Used {item}.", reward: "Got {coins} from {source}.{note}", charge: "Paid {coins} to {source}.{note}",
  staff_give: "Staff ({staff}) gave {coins}.{note}", staff_take: "Staff ({staff}) took {coins}.{note}", staff_set: "Staff ({staff}) set the balance, {signed}.{note}",
  undo: "Staff ({staff}) undid a change, {signed}.", freeze: "Staff ({staff}) froze these coins.{note}", unfreeze: "Staff ({staff}) unfroze these coins.{note}",
  staff_reset: "Staff ({staff}) reset these coins.",
};

/** "+🪙 340", "−🪙 220". */
const signed = (h: Here, n: number) => `${n < 0 ? "−" : "+"}${money(h, Math.abs(n))}`;

/** `/coins coin-history` (private): the last 7 days' totals, then the other changes, newest first. */
export async function historyCard(h: Here, who: { id: string; name: string }, page: number): Promise<LayoutMessage> {
  const days = await lastDays(h, who.id);
  const log = await h.ctx.sql.query<LogRow>(
    "select l.at, l.kind, l.delta, l.other_id, l.staff_id, l.source, l.note, i.name as item from economy_log l left join economy_items i on i.guild_id = l.guild_id and i.id = l.item_id where l.guild_id = ? and l.user_id = ? order by l.id desc limit ? offset ?",
    h.guild, who.id, HISTORY_SIZE + 1, page * HISTORY_SIZE);
  const dayLines = days.map(day => {
    const { label, total, said } = dayWords(h.day, day, n => money(h, n), n => signed(h, n));
    return `**${label}** ${signed(h, total)}. ${said}.`;
  });
  const recent = log.slice(0, HISTORY_SIZE).map(line => `${timestamp(line.at)} ${fillTemplate(LOG_TEXT[line.kind] ?? line.kind, {
    coins: money(h, Math.abs(line.delta)), signed: signed(h, line.delta), note: quote(line.note), item: safe(line.item ?? "an item"),
    other: line.other_id ? userMention(line.other_id) : "a member", staff: line.staff_id ? userMention(line.staff_id) : "?", source: safe(line.source ?? "a prize"),
  })}`);
  return box([
    lines(`## ${safe(who.name)}'s last 7 days`, ...dayLines),
    recent.length > 0 && lines("## Recent", ...recent),
    !days.length && !recent.length && "Nothing here yet.",
    (page > 0 || log.length > HISTORY_SIZE) && buttons(
      button(`hist:${who.id}:${page - 1}`, "◀ Newer", "secondary", { disabled: page === 0 }), button(`hist:${who.id}:${page + 1}`, "Older ▶", "secondary", { disabled: log.length <= HISTORY_SIZE })),
    "-# Daily totals are kept 35 days, other changes 180 days.",
  ]);
}
