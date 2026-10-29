// The ledger: the only code that changes a balance. Each change is recorded exactly once, in the same event:
// - routine earnings (daily, role pay, work, chat), prizes without a note and casino games go into the member's day row
//   (economy_days), as that day's totals;
// - everything else (gifts, purchases, refunds, fees, noted prizes, staff changes) is one line of economy_log.
// So for every member, before old rows are pruned:
//   balance = Σ day rows (daily + pay + work + chat + prizes + won − wagered) + Σ log lines' delta, and balance ≥ 0.
// A bot's events run one at a time and an event's writes are saved together or not at all, so each function reads,
// checks, then writes, and a balance and its record can't come apart. Debits still say `balance >= ?`, so a bug can
// never take a balance below 0. Other modules never import this file: they ask on the bus (listen.ts).
import type { Ctx } from "camel-bots";
import { dayOf } from "./format.ts";
import type { EconomyCore } from "./settings.ts";
import { nextIds, wallet, type Wallet } from "./store.ts";

/** The biggest balance, and the biggest single amount anything moves: far inside JavaScript's safe whole numbers. */
export const MAX_BALANCE = 1_000_000_000_000;
export const MAX_AMOUNT = 1_000_000_000;

/** Where an entry goes: the server, now, and its day and time zone. */
export interface Book { ctx: Ctx; guild: string; now: number; day: number; zone: string }

export async function book(ctx: Ctx, core: EconomyCore, guild: string): Promise<Book> {
  const now = Date.now(), zone = await core.timezone(guild);
  return { ctx, guild, now, zone, day: dayOf(now, zone) };
}

/** A whole amount from 1 to MAX_AMOUNT. */
export const isAmount = (amount: unknown): amount is number => Number.isInteger(amount) && (amount as number) >= 1 && (amount as number) <= MAX_AMOUNT;

/** What fits under the biggest balance. */
const room = (balance: number, amount: number) => Math.max(0, Math.min(amount, MAX_BALANCE - balance));

type DayPart = "daily" | "pay" | "work" | "works" | "chat" | "chats" | "prizes" | "wins" | "wagered" | "won" | "games";
const DAY_PARTS: readonly DayPart[] = ["daily", "pay", "work", "works", "chat", "chats", "prizes", "wins", "wagered", "won", "games"];

async function addDay(b: Book, user: string, parts: Partial<Record<DayPart, number>>): Promise<void> {
  await b.ctx.sql.exec(
    `insert into economy_days (guild_id, user_id, day, daily, pay, work, works, chat, chats, prizes, wins, wagered, won, games) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, user_id, day) do update set daily = daily + excluded.daily, pay = pay + excluded.pay, work = work + excluded.work,
       works = works + excluded.works, chat = chat + excluded.chat, chats = chats + excluded.chats, prizes = prizes + excluded.prizes,
       wins = wins + excluded.wins, wagered = wagered + excluded.wagered, won = won + excluded.won, games = games + excluded.games`,
    b.guild, user, b.day, ...DAY_PARTS.map(part => parts[part] ?? 0));
}

/** One line of the log. `other`: the other member of a gift; `staff`: who made a staff change; `source`: a module. */
export interface Line { user: string; kind: string; delta: number; other?: string; item?: number; staff?: string; source?: string; note?: string }

async function addLog(b: Book, ...lines: Line[]): Promise<void> {
  const first = await nextIds(b.ctx, b.guild, "log", lines.length);
  for (const [index, line] of lines.entries()) {
    await b.ctx.sql.exec("insert into economy_log (guild_id, id, user_id, at, kind, delta, other_id, item_id, staff_id, source, note) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      b.guild, first + index, line.user, b.now, line.kind, line.delta, line.other ?? null, line.item ?? null, line.staff ?? null, line.source ?? null, line.note ?? null);
  }
}

/** Add to a balance (a first coin makes the member's row). `earned`: it counts toward Earned in all. */
async function credit(b: Book, user: string, name: string, amount: number, earned = false): Promise<void> {
  await b.ctx.sql.exec(
    `insert into economy_members (guild_id, user_id, name, balance, earned) values (?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set balance = balance + excluded.balance, earned = earned + excluded.earned, name = coalesce(nullif(excluded.name, ''), name)`,
    b.guild, user, name, amount, earned ? amount : 0);
}

/** Take from a balance if it's there: false (nothing changed) when it isn't. */
async function debit(b: Book, user: string, amount: number, spent = 0): Promise<boolean> {
  const { changes } = await b.ctx.sql.exec("update economy_members set balance = balance - ?, spent = spent + ? where guild_id = ? and user_id = ? and balance >= ?", amount, spent, b.guild, user, amount);
  return changes > 0;
}

/** The daily: its pay and role pay (already multiplied), the new streak, the claim time. Their balance after. */
export async function earnDaily(b: Book, w: Wallet, name: string, daily: number, pay: number, streak: number): Promise<number> {
  const d = room(w.balance, daily), p = room(w.balance + d, pay);
  await b.ctx.sql.exec(
    `insert into economy_members (guild_id, user_id, name, balance, earned, streak, best_streak, daily_at) values (?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set name = excluded.name, balance = balance + excluded.balance, earned = earned + excluded.earned,
       streak = excluded.streak, best_streak = max(best_streak, excluded.streak), daily_at = excluded.daily_at`,
    b.guild, w.user_id, name, d + p, d + p, streak, streak, b.now);
  await addDay(b, w.user_id, { daily: d, pay: p });
  return w.balance + d + p;
}

/** One shift's pay. Their balance after. */
export async function earnWork(b: Book, w: Wallet, name: string, amount: number): Promise<number> {
  const paid = room(w.balance, amount);
  await b.ctx.sql.exec(
    `insert into economy_members (guild_id, user_id, name, balance, earned, work_at) values (?, ?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set name = excluded.name, balance = balance + excluded.balance, earned = earned + excluded.earned, work_at = excluded.work_at`,
    b.guild, w.user_id, name, paid, paid, b.now);
  await addDay(b, w.user_id, { work: paid, works: 1 });
  return w.balance + paid;
}

/**
 * Chat coins, the message path: one statement that pays `amount` only if their cooldown passed, the text isn't their
 * last paid one (`hash`), and it keeps them within the day's cap (0: none) and the biggest balance. A paid message adds
 * its day row. Whether it paid.
 */
export async function earnChat(b: Book, user: string, name: string, amount: number, cooldownMs: number, cap: number, hash: number): Promise<boolean> {
  // "Today's chat coins so far" is chat_today when chat_day is today, else 0 (a new day).
  const paid = await b.ctx.sql.query(
    `insert into economy_members (guild_id, user_id, name, balance, earned, chat_at, chat_day, chat_today, chat_hash) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, user_id) do update set name = excluded.name, balance = balance + excluded.balance, earned = earned + excluded.balance,
       chat_at = excluded.chat_at, chat_today = (case when chat_day = excluded.chat_day then chat_today else 0 end) + excluded.balance,
       chat_day = excluded.chat_day, chat_hash = excluded.chat_hash
     where chat_at <= ? and chat_hash <> excluded.chat_hash and balance + excluded.balance <= ?
       and (case when chat_day = excluded.chat_day then chat_today else 0 end) + excluded.balance <= ?
     returning balance`,
    b.guild, user, name, amount, amount, b.now, b.day, amount, hash, b.now - cooldownMs, MAX_BALANCE, cap || MAX_BALANCE);
  if (paid.length) await addDay(b, user, { chat: amount, chats: 1 });
  return paid.length > 0;
}

/**
 * A prize from another module (`source`, its id), never multiplied, frozen or not. Without a note it's a day total
 * (trivia, level-ups: frequent); with one, a `reward` log line the history shows ("Got 🪙 140 from collecting."). Their
 * balance after.
 */
export async function reward(b: Book, user: string, name: string, amount: number, source: string, note?: string): Promise<number> {
  const w = await wallet(b.ctx, b.guild, user);
  const paid = room(w.balance, amount);
  await credit(b, user, name, paid, true);
  if (note) await addLog(b, { user, kind: "reward", delta: paid, source, note });
  else await addDay(b, user, { prizes: paid, wins: 1 });
  return w.balance + paid;
}

/** Another module's fee: their balance after, or what stops it (how many coins short, or frozen). */
export async function charge(b: Book, user: string, amount: number, source: string, note?: string): Promise<{ ok: true; balance: number } | { ok: false; short: number; frozen: boolean }> {
  const w = await wallet(b.ctx, b.guild, user);
  if (w.frozen || w.balance < amount) return { ok: false, short: Math.max(0, amount - w.balance), frozen: w.frozen > 0 };
  if (!(await debit(b, user, amount))) return { ok: false, short: amount, frozen: false };
  await addLog(b, { user, kind: "charge", delta: -amount, source, ...(note ? { note } : {}) });
  return { ok: true, balance: w.balance - amount };
}

/** A gift between members (checked in give.ts): two log lines, and the receiver's tally toward the receive limit. */
export async function send(b: Book, from: string, to: { id: string; name: string }, amount: number, note: string): Promise<boolean> {
  if (!(await debit(b, from, amount))) return false;
  await credit(b, to.id, to.name, amount);
  await b.ctx.sql.exec("update economy_members set got_today = (case when got_day = ? then got_today else 0 end) + ?, got_day = ? where guild_id = ? and user_id = ?", b.day, amount, b.day, b.guild, to.id);
  const said = note ? { note } : {};
  await addLog(b, { user: from, kind: "sent", delta: -amount, other: to.id, ...said }, { user: to.id, kind: "got", delta: amount, other: from, ...said });
  return true;
}

/** A purchase: false when they don't have it (nothing changed). */
export async function spend(b: Book, user: string, amount: number, item: number): Promise<boolean> {
  if (!(await debit(b, user, amount, amount))) return false;
  await addLog(b, { user, kind: "bought", delta: -amount, item });
  return true;
}

/** A purchase given back (a role the bot couldn't give after all). */
export async function refund(b: Book, user: string, amount: number, item: number): Promise<void> {
  await b.ctx.sql.exec("update economy_members set balance = balance + ?, spent = max(0, spent - ?) where guild_id = ? and user_id = ?", amount, amount, b.guild, user);
  await addLog(b, { user, kind: "refund", delta: amount, item });
}

/** A request item used: a line of no coins, so the history shows it. */
export async function logUse(b: Book, user: string, item: number): Promise<void> {
  await addLog(b, { user, kind: "used", delta: 0, item });
}

/** One casino game: the bet and the payout together. Their balance after, or null when they can't bet it. */
export async function bet(b: Book, w: Wallet, name: string, wager: number, payout: number): Promise<number | null> {
  const won = room(w.balance - wager, payout);
  const { changes } = await b.ctx.sql.exec(
    "update economy_members set balance = balance - ? + ?, game_at = ?, name = ? where guild_id = ? and user_id = ? and balance >= ? and frozen = 0",
    wager, won, b.now, name, b.guild, w.user_id, wager);
  if (!changes) return null;
  await addDay(b, w.user_id, { wagered: wager, won, games: 1 });
  return w.balance - wager + won;
}

/**
 * A staff change by `delta` (give, take, set, or undo one): a take takes at most what's there. What it came to: the
 * balance before, after, and the change made.
 */
export async function staffChange(b: Book, user: string, name: string, kind: string, delta: number, staff: string, note: string): Promise<{ had: number; balance: number; change: number }> {
  const w = await wallet(b.ctx, b.guild, user);
  const change = delta >= 0 ? room(w.balance, delta) : -Math.min(w.balance, -delta);
  if (change >= 0) await credit(b, user, name, change);
  else if (!(await debit(b, user, -change))) throw new Error("the balance changed under a staff change");
  await addLog(b, { user, kind, delta: change, staff, ...(note ? { note } : {}) });
  return { had: w.balance, balance: w.balance + change, change };
}

/** Freeze or unfreeze a member's coins (a log line of no coins). */
export async function setFrozen(b: Book, user: string, name: string, frozen: boolean, staff: string, note: string): Promise<void> {
  await b.ctx.sql.exec(
    "insert into economy_members (guild_id, user_id, name, frozen) values (?, ?, ?, ?) on conflict (guild_id, user_id) do update set frozen = excluded.frozen",
    b.guild, user, name, frozen ? 1 : 0);
  await addLog(b, { user, kind: frozen ? "freeze" : "unfreeze", delta: 0, staff, ...(note ? { note } : {}) });
}

/** Forget a member's coins, items, streak and history (also how a member is forgotten when they ask). What they had. */
export async function resetMember(b: Book, user: string, staff: string): Promise<number> {
  const had = (await wallet(b.ctx, b.guild, user)).balance;
  await b.ctx.sql.exec("delete from economy_members where guild_id = ? and user_id = ?", b.guild, user);
  await b.ctx.sql.exec("delete from economy_days where guild_id = ? and user_id = ?", b.guild, user);
  await b.ctx.sql.exec("delete from economy_log where guild_id = ? and user_id = ?", b.guild, user);
  await b.ctx.sql.exec("delete from economy_inventory where guild_id = ? and user_id = ?", b.guild, user);
  await addLog(b, { user, kind: "staff_reset", delta: 0, staff, note: `They had ${had}.` });
  return had;
}

/** Everyone's coins, items, streaks and history go; the shop, jobs, role pay and settings stay. How many members. */
export async function resetEveryone(b: Book, staff: string): Promise<number> {
  const { changes } = await b.ctx.sql.exec("delete from economy_members where guild_id = ?", b.guild);
  await b.ctx.sql.exec("delete from economy_days where guild_id = ?", b.guild);
  await b.ctx.sql.exec("delete from economy_log where guild_id = ?", b.guild);
  await b.ctx.sql.exec("delete from economy_inventory where guild_id = ?", b.guild);
  await b.ctx.sql.exec("delete from economy_pending where guild_id = ?", b.guild);
  await addLog(b, { user: "*", kind: "reset_all", delta: 0, staff, note: `${changes} members.` });
  return changes;
}
