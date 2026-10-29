// The ledger: the only code that changes a balance. Each change is recorded exactly once, in the same event:
// - routine earnings (daily, role pay, work, chat), prizes without a note and casino games go into the member's day row
//   (economy_days), as that day's totals;
// - everything else (gifts, purchases, refunds, fees, noted prizes, staff changes) is one line of economy_log.
// So for every member, before old rows are pruned:
//   balance = Σ day rows (daily + pay + work + chat + prizes + won − wagered) + Σ log lines' delta, and balance ≥ 0.
// A bot's events run one at a time and an event's writes are saved together or not at all, so each function reads,
// checks, then writes, and a balance and its record can't come apart. Debits still say `balance >= ?`, so a bug can
// never take a balance below 0. Other modules never import this file: they ask on the bus (listen.ts).
import type { Here } from "./format.ts";
import { nextIds, wallet, type Wallet } from "./store.ts";

/** The biggest balance, and the biggest single amount anything moves: far inside JavaScript's safe whole numbers. */
export const MAX_BALANCE = 1_000_000_000_000;
export const MAX_AMOUNT = 1_000_000_000;

/** A whole amount from 1 to MAX_AMOUNT. */
export const isAmount = (amount: unknown): amount is number => Number.isInteger(amount) && (amount as number) >= 1 && (amount as number) <= MAX_AMOUNT;

/** What fits under the biggest balance. */
const room = (balance: number, amount: number) => Math.max(0, Math.min(amount, MAX_BALANCE - balance));

type DayPart = "daily" | "pay" | "work" | "works" | "chat" | "chats" | "prizes" | "wins" | "wagered" | "won" | "games";
const DAY_PARTS: readonly DayPart[] = ["daily", "pay", "work", "works", "chat", "chats", "prizes", "wins", "wagered", "won", "games"];

/** Add to a member's day row (one per member per day). */
async function addDay(h: Here, user: string, parts: Partial<Record<DayPart, number>>): Promise<void> {
  await h.ctx.sql.exec(
    `insert into economy_days (guild_id, user_id, day, daily, pay, work, works, chat, chats, prizes, wins, wagered, won, games) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, user_id, day) do update set daily = daily + excluded.daily, pay = pay + excluded.pay, work = work + excluded.work,
       works = works + excluded.works, chat = chat + excluded.chat, chats = chats + excluded.chats, prizes = prizes + excluded.prizes,
       wins = wins + excluded.wins, wagered = wagered + excluded.wagered, won = won + excluded.won, games = games + excluded.games`,
    h.guild, user, h.day, ...DAY_PARTS.map(part => parts[part] ?? 0));
}

/** One line of the log. `other`: the other member of a gift; `staff`: who made a staff change; `source`: a module. */
export interface Line { user: string; kind: string; delta: number; other?: string; item?: number; staff?: string; source?: string; note?: string }

async function addLog(h: Here, ...entries: Line[]): Promise<void> {
  const first = await nextIds(h.ctx, h.guild, "log", entries.length);
  for (const [index, line] of entries.entries()) {
    await h.ctx.sql.exec("insert into economy_log (guild_id, id, user_id, at, kind, delta, other_id, item_id, staff_id, source, note) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      h.guild, first + index, line.user, h.now, line.kind, line.delta, line.other ?? null, line.item ?? null, line.staff ?? null, line.source ?? null, line.note || null);
  }
}

/** Add to a balance (a first coin makes the member's row). `earned`: it counts toward Earned in all. */
async function credit(h: Here, user: string, name: string, amount: number, earned = false): Promise<void> {
  await h.ctx.sql.exec(
    `insert into economy_members (guild_id, user_id, name, balance, earned) values (?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set balance = balance + excluded.balance, earned = earned + excluded.earned, name = coalesce(nullif(excluded.name, ''), name)`,
    h.guild, user, name, amount, earned ? amount : 0);
}

/** Take from a balance if it's there: false (nothing changed) when it isn't. `spent`: it counts as spent in the shop. */
async function debit(h: Here, user: string, amount: number, spent = 0): Promise<boolean> {
  const { changes } = await h.ctx.sql.exec("update economy_members set balance = balance - ?, spent = spent + ? where guild_id = ? and user_id = ? and balance >= ?", amount, spent, h.guild, user, amount);
  return changes > 0;
}

/** The daily: its pay and role pay (already multiplied), and the new streak. */
export async function earnDaily(h: Here, w: Wallet, name: string, daily: number, pay: number, streak: number): Promise<void> {
  const d = room(w.balance, daily), p = room(w.balance + d, pay);
  await credit(h, w.user_id, name, d + p, true);
  await h.ctx.sql.exec("update economy_members set streak = ?, best_streak = max(best_streak, ?), daily_at = ? where guild_id = ? and user_id = ?", streak, streak, h.now, h.guild, w.user_id);
  await addDay(h, w.user_id, { daily: d, pay: p });
}

/** One shift's pay. */
export async function earnWork(h: Here, w: Wallet, name: string, amount: number): Promise<void> {
  const paid = room(w.balance, amount);
  await credit(h, w.user_id, name, paid, true);
  await h.ctx.sql.exec("update economy_members set work_at = ? where guild_id = ? and user_id = ?", h.now, h.guild, w.user_id);
  await addDay(h, w.user_id, { work: paid, works: 1 });
}

/**
 * Chat coins, the message path: one statement that pays `amount` only if their cooldown passed, the text isn't their
 * last paid one (`hash`), and it keeps them within the day's cap (0: none) and the biggest balance. Today's chat coins
 * so far are chat_today when chat_day is today, else 0. A paid message adds its day row.
 */
export async function earnChat(h: Here, user: string, name: string, amount: number, hash: number): Promise<void> {
  const paid = await h.ctx.sql.query(
    `insert into economy_members (guild_id, user_id, name, balance, earned, chat_at, chat_day, chat_today, chat_hash) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set name = excluded.name, balance = balance + excluded.balance, earned = earned + excluded.balance,
       chat_at = excluded.chat_at, chat_today = (case when chat_day = excluded.chat_day then chat_today else 0 end) + excluded.balance,
       chat_day = excluded.chat_day, chat_hash = excluded.chat_hash
     where chat_at <= ? and chat_hash <> excluded.chat_hash and balance + excluded.balance <= ?
       and (case when chat_day = excluded.chat_day then chat_today else 0 end) + excluded.balance <= ?
     returning balance`,
    h.guild, user, name, amount, amount, h.now, h.day, amount, hash, h.now - h.s.chatCooldown, MAX_BALANCE, h.s.chatDailyCap || MAX_BALANCE);
  if (paid.length) await addDay(h, user, { chat: amount, chats: 1 });
}

/**
 * A prize from another module (`source`, its id), never multiplied, frozen or not. Without a note it's a day total
 * (trivia, level-ups: frequent); with one, a `reward` log line the history shows ("Got 🪙 140 from collecting."). Their
 * balance after.
 */
export async function reward(h: Here, user: string, name: string, amount: number, source: string, note?: string): Promise<number> {
  const w = await wallet(h.ctx, h.guild, user);
  const paid = room(w.balance, amount);
  await credit(h, user, name, paid, true);
  if (note) await addLog(h, { user, kind: "reward", delta: paid, source, note });
  else await addDay(h, user, { prizes: paid, wins: 1 });
  return w.balance + paid;
}

/** Another module's fee: their balance after, or what stops it (how many coins short, or frozen). */
export async function charge(h: Here, user: string, amount: number, source: string, note?: string): Promise<{ ok: true; balance: number } | { ok: false; short: number; frozen: boolean }> {
  const w = await wallet(h.ctx, h.guild, user);
  if (w.frozen || !(await debit(h, user, amount))) return { ok: false, short: Math.max(0, amount - w.balance), frozen: w.frozen > 0 };
  await addLog(h, { user, kind: "charge", delta: -amount, source, note });
  return { ok: true, balance: w.balance - amount };
}

/** A gift between members (checked in give.ts): two log lines, and the receiver's tally toward the receive limit. */
export async function send(h: Here, from: string, to: { id: string; name: string }, amount: number, note: string): Promise<boolean> {
  if (!(await debit(h, from, amount))) return false;
  await credit(h, to.id, to.name, amount);
  await h.ctx.sql.exec("update economy_members set got_today = (case when got_day = ? then got_today else 0 end) + ?, got_day = ? where guild_id = ? and user_id = ?", h.day, amount, h.day, h.guild, to.id);
  await addLog(h, { user: from, kind: "sent", delta: -amount, other: to.id, note }, { user: to.id, kind: "got", delta: amount, other: from, note });
  return true;
}

/** A purchase: false when they don't have it (nothing changed). */
export async function spend(h: Here, user: string, amount: number, item: number): Promise<boolean> {
  if (!(await debit(h, user, amount, amount))) return false;
  await addLog(h, { user, kind: "bought", delta: -amount, item });
  return true;
}

/** A purchase given back (a role the bot couldn't give after all). */
export async function refund(h: Here, user: string, amount: number, item: number): Promise<void> {
  await h.ctx.sql.exec("update economy_members set balance = balance + ?, spent = max(0, spent - ?) where guild_id = ? and user_id = ?", amount, amount, h.guild, user);
  await addLog(h, { user, kind: "refund", delta: amount, item });
}

/** A request item used: a line of no coins, so the history shows it. */
export async function logUse(h: Here, user: string, item: number): Promise<void> {
  await addLog(h, { user, kind: "used", delta: 0, item });
}

/** One casino game: the bet and the payout together. Their balance after, or null when they can't bet it. */
export async function bet(h: Here, w: Wallet, name: string, wager: number, payout: number): Promise<number | null> {
  const won = room(w.balance - wager, payout);
  const { changes } = await h.ctx.sql.exec(
    "update economy_members set balance = balance - ? + ?, game_at = ?, name = ? where guild_id = ? and user_id = ? and balance >= ? and frozen = 0",
    wager, won, h.now, name, h.guild, w.user_id, wager);
  if (!changes) return null;
  await addDay(h, w.user_id, { wagered: wager, won, games: 1 });
  return w.balance - wager + won;
}

/**
 * A staff change by `delta` (`kind` staff_give, staff_take, staff_set, or undo): a take takes at most what's there.
 * The balance before and after, and the change made.
 */
export async function staffChange(h: Here, user: string, name: string, kind: string, delta: number, staff: string, note = ""): Promise<{ had: number; balance: number; change: number }> {
  const w = await wallet(h.ctx, h.guild, user);
  const change = delta >= 0 ? room(w.balance, delta) : -Math.min(w.balance, -delta);
  if (change >= 0) await credit(h, user, name, change);
  else if (!(await debit(h, user, -change))) throw new Error("the balance changed under a staff change");
  await addLog(h, { user, kind, delta: change, staff, note });
  return { had: w.balance, balance: w.balance + change, change };
}

/** Freeze or unfreeze a member's coins (a log line of no coins). */
export async function setFrozen(h: Here, user: string, name: string, frozen: boolean, staff: string, note: string): Promise<void> {
  await h.ctx.sql.exec(
    "insert into economy_members (guild_id, user_id, name, frozen) values (?, ?, ?, ?) on conflict (guild_id, user_id) do update set frozen = excluded.frozen",
    h.guild, user, name, frozen ? 1 : 0);
  await addLog(h, { user, kind: frozen ? "freeze" : "unfreeze", delta: 0, staff, note });
}

/** Forget a member's coins, items, streak and history (also how a member is forgotten when they ask). What they had. */
export async function resetMember(h: Here, user: string, staff: string): Promise<number> {
  const had = (await wallet(h.ctx, h.guild, user)).balance;
  await h.ctx.sql.exec("delete from economy_members where guild_id = ? and user_id = ?", h.guild, user);
  await h.ctx.sql.exec("delete from economy_days where guild_id = ? and user_id = ?", h.guild, user);
  await h.ctx.sql.exec("delete from economy_log where guild_id = ? and user_id = ?", h.guild, user);
  await h.ctx.sql.exec("delete from economy_inventory where guild_id = ? and user_id = ?", h.guild, user);
  await addLog(h, { user, kind: "staff_reset", delta: 0, staff, note: `They had ${had}.` });
  return had;
}

/** Everyone's coins, items, streaks and history go; the shop, jobs, role pay and settings stay. How many members. */
export async function resetEveryone(h: Here, staff: string): Promise<number> {
  const { changes } = await h.ctx.sql.exec("delete from economy_members where guild_id = ?", h.guild);
  await h.ctx.sql.exec("delete from economy_days where guild_id = ?", h.guild);
  await h.ctx.sql.exec("delete from economy_log where guild_id = ?", h.guild);
  await h.ctx.sql.exec("delete from economy_inventory where guild_id = ?", h.guild);
  await h.ctx.sql.exec("delete from economy_pending where guild_id = ?", h.guild);
  await addLog(h, { user: "*", kind: "reset_all", delta: 0, staff, note: `${changes} members.` });
  return changes;
}
