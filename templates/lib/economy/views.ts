// What members look at: the balance card, the two leaderboards and the history. Change their look here. Boards show
// stored names, never mentions, so nobody on them is pinged; private cards (the history) may mention.
import type { Ctx, LayoutMessage } from "camel-bots";
import { card, formatNumber, pageOf, pager, timestamp, userMention } from "../core/index.ts";
import { book } from "./ledger.ts";
import { box, button, buttons, cmd, DAY, money, quote, safe } from "./format.ts";
import { STREAK_MS } from "./daily.ts";
import { roleLine } from "./items.ts";
import { ensureSeeded } from "./shop.ts";
import type { EconomyCore, Values } from "./settings.ts";
import { inventory, shopRoles, wallet } from "./store.ts";

type Who = { id: string; name: string; avatar?: string };

/** `/coins balance`: public. Its buttons work for whoever presses them, privately. */
export async function balanceCard(ctx: Ctx, core: EconomyCore, guild: string, who: Who, self: boolean): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  await ensureSeeded(ctx, core, guild, s);
  const w = await wallet(ctx, guild, who.id);
  const shortcuts = buttons(button("daily", "Daily", "primary"), button("work", "Work"), button("shop", "Shop"), button("items", "Items"), button("hist:me", "History"));
  const thumbnail = who.avatar ? { thumbnail: who.avatar } : {};
  if (!w.balance && !w.earned && !w.spent) {
    return card({ title: safe(who.name), text: self ? `You have ${money(s, 0)} so far. Get your first coins with ${cmd("daily")}.` : `${safe(who.name)} has no coins yet.`, rows: [shortcuts], ...thumbnail });
  }
  const [rank] = w.frozen ? [] : await ctx.sql.query<{ n: number; of: number }>(
    "select count(*) + 1 as n, (select count(*) from economy_members where guild_id = ? and balance > 0 and frozen = 0) as of from economy_members where guild_id = ? and balance > ? and frozen = 0",
    guild, guild, w.balance);
  const held = (await inventory(ctx, guild, who.id)).filter(row => row.qty > 0 && !row.role_id);
  return card({
    title: safe(who.name), rows: [shortcuts], ...thumbnail,
    text: [
      `${s.currencyEmoji} **${formatNumber(w.balance)}**.${rank && w.balance > 0 ? ` Number ${formatNumber(rank.n)} of ${formatNumber(rank.of)} in this server.` : ""}`,
      w.frozen ? "❄️ Staff froze these coins. They can't be sent, bet or spent for now." : "",
      w.streak > 1 && Date.now() - w.daily_at <= STREAK_MS ? `🔥 ${w.streak}-day daily streak.` : "",
      held.map(row => `${safe(row.name)}${row.qty > 1 ? ` ×${row.qty}` : ""}`).join(" · "),
      (await shopRoles(ctx, guild, who.id)).map(roleLine).join("\n"),
    ].filter(Boolean).join("\n"),
    ...(w.earned || w.spent ? { footer: `Earned ${money(s, w.earned)} in all. Spent ${money(s, w.spent)} in the shop.` } : {}),
  });
}

/** Members on a page of a board. */
export const BOARD_SIZE = 10;
export type Board = "rich" | "week";

/**
 * A page of a board (from 0): the richest, or the top earners of the last 7 days (daily, role pay, work, chat and
 * prizes; not the casino, not gifts), so newcomers can win it. Frozen members are left off both.
 */
export async function boardCard(ctx: Ctx, core: EconomyCore, guild: string, board: Board, page: number): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const b = await book(ctx, core, guild);
  const at = Math.max(0, page);
  const rows = board === "rich"
    ? await ctx.sql.query<{ name: string; n: number; total: number }>(
      "select name, balance as n, count(*) over () as total from economy_members where guild_id = ? and balance > 0 and frozen = 0 order by balance desc, user_id limit ? offset ?",
      guild, BOARD_SIZE, at * BOARD_SIZE)
    : await ctx.sql.query<{ name: string; n: number; total: number }>(
      `select m.name, sum(t.n) as n, count(*) over () as total from (
         select user_id, daily + pay + work + chat + prizes as n from economy_days where guild_id = ? and day > ?
         union all select user_id, delta from economy_log where guild_id = ? and kind = 'reward' and at > ?
       ) t join economy_members m on m.guild_id = ? and m.user_id = t.user_id and m.frozen = 0
       group by t.user_id having sum(t.n) > 0 order by n desc, t.user_id limit ? offset ?`,
      guild, b.day - 7, guild, b.now - 7 * DAY, guild, BOARD_SIZE, at * BOARD_SIZE);
  if (!rows.length && at > 0) return boardCard(ctx, core, guild, board, 0);
  const tabs = buttons(button("top:rich:0:tab", "Richest", board === "rich" ? "primary" : "secondary"), button("top:week:0:tab", "Top earners this week", board === "week" ? "primary" : "secondary"));
  const lines = rows.map((row, index) => `${at * BOARD_SIZE + index + 1}. **${safe(row.name || "A member")}** · ${money(s, row.n)}`);
  return box([
    `## 🏆 ${board === "rich" ? "Richest members" : "Top earners this week"}\n${lines.join("\n") || `Nobody has any coins yet. Try ${cmd("daily")}.`}`,
    tabs, pager(`economy:top:${board}`, at, Math.ceil((rows[0]?.total ?? 0) / BOARD_SIZE)),
  ], false);
}

/** A board button's board and page: `economy:top:<board>:<page>`. */
export const boardOf = (customId: string): [Board, number] => {
  const board: Board = customId.startsWith("economy:top:week") ? "week" : "rich";
  return [board, pageOf(customId, `economy:top:${board}`)];
};

/** Log lines on a page of the history. */
export const HISTORY_SIZE = 5;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

type Day = { day: number; daily: number; pay: number; work: number; works: number; chat: number; prizes: number; wins: number; wagered: number; won: number; games: number };
type LogRow = { at: number; kind: string; delta: number; other_id: string | null; staff_id: string | null; source: string | null; note: string | null; item: string | null };

/** "+🪙 340", "−🪙 220". */
const signed = (s: Values, n: number) => `${n < 0 ? "−" : "+"}${money(s, Math.abs(n))}`;

/** `/coins coin-history` (private): the last 7 days' totals, then the other changes, newest first. */
export async function historyCard(ctx: Ctx, core: EconomyCore, guild: string, who: { id: string; name: string }, page: number): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const b = await book(ctx, core, guild);
  const days = await ctx.sql.query<Day>("select * from economy_days where guild_id = ? and user_id = ? and day > ? order by day desc", guild, who.id, b.day - 7);
  const lines = await ctx.sql.query<LogRow>(
    "select l.at, l.kind, l.delta, l.other_id, l.staff_id, l.source, l.note, i.name as item from economy_log l left join economy_items i on i.guild_id = l.guild_id and i.id = l.item_id where l.guild_id = ? and l.user_id = ? order by l.id desc limit ? offset ?",
    guild, who.id, HISTORY_SIZE + 1, page * HISTORY_SIZE);
  const dayLines = days.map(day => {
    const parts: Array<[string, number]> = [["daily", day.daily], ["role pay", day.pay], [day.works === 1 ? "1 shift" : `${day.works} shifts`, day.work], ["chat", day.chat], ["prizes", day.prizes]];
    const shown = parts.filter(([, n]) => n > 0).map(([what, n]): [string, number] => [`${what} ${money(s, n)}`, n]);
    if (day.games) shown.push([`casino ${day.games === 1 ? "1 game" : `${day.games} games`} ${signed(s, day.won - day.wagered)}`, Math.abs(day.won - day.wagered)]);
    const said = shown.sort((x, y) => y[1] - x[1]).map(([text]) => text).join(", ");
    const net = day.daily + day.pay + day.work + day.chat + day.prizes + day.won - day.wagered;
    const date = new Date(day.day * DAY);
    return `**${day.day === b.day ? "Today" : `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`}** ${signed(s, net)}. ${said.charAt(0).toUpperCase()}${said.slice(1)}.`;
  });
  const recent = lines.slice(0, HISTORY_SIZE).map(line => `${timestamp(line.at)} ${logText(s, line)}`);
  const more = page > 0 || lines.length > HISTORY_SIZE;
  return box([
    [`## ${safe(who.name)}'s last 7 days`, ...dayLines].join("\n"),
    recent.length ? ["## Recent", ...recent].join("\n") : "",
    !days.length && !recent.length ? "Nothing here yet." : "",
    more ? buttons(button(`hist:${who.id}:${page - 1}`, "◀ Newer", "secondary", { disabled: page === 0 }), button(`hist:${who.id}:${page + 1}`, "Older ▶", "secondary", { disabled: lines.length <= HISTORY_SIZE })) : null,
    "-# Daily totals are kept 35 days, other changes 180 days.",
  ]);
}

/** One log line in words. */
function logText(s: Values, line: LogRow): string {
  const amount = money(s, Math.abs(line.delta)), note = quote(line.note), item = safe(line.item ?? "an item");
  const other = line.other_id ? userMention(line.other_id) : "a member", staff = `Staff (${line.staff_id ? userMention(line.staff_id) : "?"})`;
  switch (line.kind) {
    case "sent": return `Sent ${amount} to ${other}.${note}`;
    case "got": return `Got ${amount} from ${other}.${note}`;
    case "bought": return `Bought ${item} for ${amount}.`;
    case "refund": return `Got ${amount} back for ${item}.`;
    case "used": return `Used ${item}.`;
    case "reward": return `Got ${amount} from ${safe(line.source ?? "a prize")}.${note}`;
    case "charge": return `Paid ${amount} to ${safe(line.source ?? "the bot")}.${note}`;
    case "staff_give": return `${staff} gave ${amount}.${note}`;
    case "staff_take": return `${staff} took ${amount}.${note}`;
    case "staff_set": return `${staff} set the balance, ${signed(s, line.delta)}.${note}`;
    case "undo": return `${staff} undid a change, ${signed(s, line.delta)}.`;
    case "freeze": return `${staff} froze these coins.${note}`;
    case "unfreeze": return `${staff} unfroze these coins.${note}`;
    default: return `${staff} reset these coins.`;
  }
}
