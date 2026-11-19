// Economy's dashboard reads and actions (page.tsx). Members read their own wallet and history, and what any member can
// see in Discord: the shop (/coins shop), the boards (/coins richest) and the casino's odds. They buy and use for
// themselves only, through the cards' own functions and checks. Staff (Manage Server, asked of Discord on every press)
// read and change the rest. Reads stay in this server and change nothing. copy.ts keeps the page's words.
import type { Ctx, JsonSchema } from "camel-bots";
import { fillTemplate, fitText, formatNumber, zoneOffset, type ModuleUi, type PageCaller, type PostProblem } from "../core/index.ts";
import { PAGE } from "./copy.ts";
import { DAY, cmd, here, inWords, type Here } from "./format.ts";
import { boostOn, multiplierNow, type EconomyCore, type SETTINGS, type Values } from "./settings.ts";
import { getItem, inventory, listItems, listJobs, listPay, shopRoles, wallet, type Item } from "./store.ts";
import { READY_MS, STREAK_MS } from "./daily.ts";
import { MAX_JOBS } from "./work.ts";
import { buyItem, ensureSeeded, refusedLately, shopper, whyNotBuy, type WhyNot } from "./shop.ts";
import { REQUEST_TICKET_TYPE, donePost, markDone, useItem } from "./items.ts";
import { changeCoins, undoChange, type Change, type Undo } from "./admin.ts";
import {
  BOOST_LENGTHS, BOOSTS, DURATIONS, EMOJI, PAYS, applyChange, boostStart, changeItem, changeProblem, deleteItem, deleteJob, endBoost, roleProblem, saveItem, saveJob, setPay,
  type ItemChange,
} from "./manage.ts";
import { boardRows, dayLabel, dayWords, lastDays, placeOf } from "./views.ts";
import { casinoMonth } from "./casino/play.ts";
import { oddsLines, percent } from "./casino/odds.ts";

type Args = Record<string, unknown>;
type Row = Record<string, string | number | boolean>;
const manager = ["manageServer"] as const;

// ── Words for the page ──

const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
/** Without bidi controls: the page isolates each value, but one inside a _line would turn the rest of it around. */
const bare = (text: string) => text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
/** Member- or staff-written text, as the page shows it: no control or bidi characters, cut to `most`. */
const plain = (text: string | null | undefined, most = 500) => fitText(bare(cleanText(text ?? "")).trim(), most);
/** A stored name, or `fallback`. */
const nameOr = (name: string | null | undefined, fallback: string) => plain(name, 64) || fallback;
/** A role by its stored name, never a mention. */
const roleWords = (name: string | null | undefined) => (plain(name, 64) ? `@${plain(name, 64)}` : PAGE.aRole);

/** A server's own emoji (`<:taco:123…>`) can't show on the page, so its money is named in words instead. */
const CUSTOM = /^<a?:\w{2,32}:\d{15,21}>$/;
/**
 * An amount as the page writes it: "🪙 1,250", or "1,250 tacos" when the money's emoji is one of the server's. A
 * no-break space joins the two, so a narrow screen never puts the number on the line after its emoji.
 */
function cash(s: Values, amount: number): string {
  const emoji = s.currencyEmoji.trim();
  return !emoji || CUSTOM.test(emoji) ? `${formatNumber(amount)}\u00a0${plain(s.currencyName, 24) || "coins"}` : `${emoji}\u00a0${formatNumber(amount)}`;
}
/** "+🪙 340", "−🪙 220". */
const signed = (s: Values, amount: number) => `${amount < 0 ? "−" : "+"}${cash(s, Math.abs(amount))}`;
const toneOf = (amount: number) => (amount > 0 ? "success" : amount < 0 ? "danger" : "muted");

/**
 * The plain functions' own sentences, fit for the page: Discord's markup out (a role or channel mention becomes words,
 * a server emoji its name), and markdown's marks and escapes gone. Never Discord's or the host's own words: those
 * the plain functions never return.
 */
function pageWords(text: string): string {
  return text.replace(/<@&\d+>/g, PAGE.thatRole).replace(/<@!?\d+>/g, "them").replace(/<#\d+>/g, "that channel").replace(/<t:\d+(:\w)?>/g, "soon")
    .replace(/<a?:(\w+):\d+>/g, ":$1:").replace(/\*\*|__|~~|`/g, "").replace(/\\([\\*_~|`>#-])/g, "$1").replace(/@\u200b/g, "@").trim();
}

// ── What the page sends ──

function pageOf(args: Args, most: number) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 10, most);
  return { limit, offset: (page - 1) * limit };
}

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.reload);
  return value as T;
}

function textArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (typeof value !== "string") who.refuse(PAGE.reload);
  return value;
}

/** A Discord id (a member's or a role's): 15 to 21 digits, and a 64-bit number, as every Discord id is. */
function idArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.reload);
  return value;
}

/** A row's number (items, jobs, requests and confirms are numbered per server from 1). */
function rowArg(value: unknown, who: PageCaller, least = 1): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < least) who.refuse(PAGE.reload);
  return value;
}

/** A typed whole number from `low` to `high`, or the page's words saying so. Left empty: `empty`. */
function wholeArg(value: unknown, low: number, high: number, who: PageCaller, words: string, empty?: number): number {
  if (value === undefined && empty !== undefined) return empty;
  if (typeof value !== "number" || !Number.isInteger(value) || value < low || value > high) who.refuse(words);
  return value;
}

const search = (args: Args, who: PageCaller) => textArg(args.q, who).trim().slice(0, 100);
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;

/**
 * `h` with the server's role reads (listRoles, botRole, getServer) made at most once for the whole call, so checking
 * the role of every item on a page asks Discord as often as checking one.
 */
function readOnce(h: Here): Here {
  const { discord } = h.ctx, once = new Map<string, Promise<unknown>>();
  const shared = <A extends unknown[], R>(name: string, read: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    const key = `${name}:${JSON.stringify(args)}`;
    if (!once.has(key)) once.set(key, read(...args));
    return once.get(key) as Promise<R>;
  };
  // ctx and ctx.discord are plain objects of functions (frozen), so a copy with three of them shared works as they do.
  const reads = { ...discord, listRoles: shared("listRoles", discord.listRoles), botRole: shared("botRole", discord.botRole), getServer: shared("getServer", discord.getServer) };
  return { ...h, ctx: { ...h.ctx, discord: reads } as Ctx };
}

// ── The top of the page and Wallet: the viewer's own ──

/** An item as the shop shows it: its role and how long (or that staff do a request), its description, how many are left. */
function aboutLine(item: Item): string {
  const role = item.role_id ? PAGE.gives(roleWords(item.role_name), item.duration_ms ? inWords(item.duration_ms) : null) : item.tell_staff ? PAGE.asksStaff : "";
  return [role, plain(item.description, 200), item.stock !== null && item.stock > 0 ? PAGE.left(item.stock) : ""].filter(Boolean).join(" ");
}

async function me(_args: Args, who: PageCaller, ctx: Ctx, core: EconomyCore) {
  const h = await here(ctx, core, who.guild.id), s = h.s, user = who.user.id;
  const w = await wallet(ctx, h.guild, user), place = await placeOf(h, w);
  const alive = w.daily_at > 0 && h.now - w.daily_at <= STREAK_MS;
  const daily = cmd(h, "daily"), work = cmd(h, "work");
  const daily_line = !w.daily_at ? PAGE.dailyFirst(daily)
    : h.now - w.daily_at < READY_MS ? PAGE.dailyWait(inWords(w.daily_at + READY_MS - h.now))
      : alive && w.streak > 1 ? PAGE.dailyKeep(daily, w.streak) : PAGE.dailyReady(daily);
  const shift = w.work_at + s.workCooldown;
  const x = multiplierNow(s, h.now), pay = (n: number) => Math.round(n * x);
  const chat_line = s.chatCoins ? PAGE.chat(cash(s, pay(s.chatMin)), cash(s, pay(s.chatMax)), inWords(s.chatCooldown), s.chatDailyCap ? cash(s, s.chatDailyCap) : null) : PAGE.chatOff;
  const days = (await lastDays(h, user)).map(day => {
    const { label, total, said } = dayWords(h.day, day, n => cash(s, n), n => signed(s, n));
    return { id: day.day, label, total_line: signed(s, total), tone: toneOf(total), line: `${said}.` };
  });
  const held = (await inventory(ctx, h.guild, user)).filter(row => row.qty > 0 && !row.role_id).slice(0, 50);
  // As useItem tells staff: a ticket, else a post in the request channel (or the log channel), else nowhere.
  const use_line = REQUEST_TICKET_TYPE ? PAGE.useTicket : (s.requestChannel ?? s.logChannel) ? PAGE.useChannel : PAGE.useNoChannel;
  const about = new Map((held.length ? await ctx.sql.query<{ id: number; description: string }>(
    "select id, description from economy_items where guild_id = ? and id in (select value from json_each(?))", h.guild, JSON.stringify(held.map(row => row.item_id))) : []).map(row => [row.id, row.description]));
  const items = held.map(row => {
    const name = nameOr(row.name, "An item");
    return {
      id: row.item_id, item_id: row.item_id, name, can_use: row.tell_staff > 0, use_label: PAGE.useLabel(fitText(name, 32)), ...(row.tell_staff > 0 ? { use_line } : {}),
      ...(row.qty > 1 ? { qty_line: `×${formatNumber(row.qty)}` } : {}),
      ...(plain(about.get(row.item_id), 200) ? { about_line: plain(about.get(row.item_id), 200) } : {}),
      ...(plain(row.reply, 300) ? { reply_line: plain(row.reply, 300) } : {}),
    };
  });
  const shop = (await shopRoles(ctx, h.guild, user)).slice(0, 25);
  const replies = new Map((shop.length ? await ctx.sql.query<{ id: number; reply: string }>(
    "select id, reply from economy_items where guild_id = ? and id in (select value from json_each(?))", h.guild, JSON.stringify(shop.map(row => row.item_id))) : []).map(row => [row.id, row.reply]));
  const roles = shop.map(row => ({
    id: row.role_id, role_id: row.role_id,
    until_line: row.expires_at ? PAGE.roleFor(inWords(Math.max(60_000, row.expires_at - h.now))) : PAGE.roleForGood,
    ...(plain(replies.get(row.item_id), 300) ? { reply_line: plain(replies.get(row.item_id), 300) } : {}),
  }));
  let casino;
  if (s.casino) {
    const [flip = "", slots = ""] = oddsLines().map(line => pageWords(line));
    const month = await casinoMonth(h);
    casino = {
      flip_line: flip, slots_line: slots,
      here_line: month.games ? PAGE.casinoHere(month.games, cash(s, month.wagered), cash(s, month.won), percent(month.won / month.wagered)) : PAGE.casinoNobody,
      where_line: PAGE.casinoWhere(cmd(h, "flip"), cmd(h, "slots"), s.casinoChannels.length),
    };
  }
  return {
    balance_line: cash(s, w.balance), earned_line: cash(s, w.earned),
    place_line: place ? `${formatNumber(place.n)} of ${formatNumber(place.of)}` : PAGE.notOnBoard,
    streak_line: alive && w.streak > 0 ? PAGE.streak(w.streak) : PAGE.noStreak,
    daily_line, work_line: h.now >= shift ? PAGE.workReady(work) : PAGE.workWait(inWords(shift - h.now)), chat_line,
    ...(w.frozen ? { frozen_line: PAGE.frozen } : {}),
    ...(boostOn(s, h.now) ? { boost_line: PAGE.boost(s.boostX, inWords(s.boostUntil - h.now)) } : {}),
    days, items, roles, has_roles: roles.length > 0, ...(items.some(row => row.can_use) ? { request_line: PAGE.requestFoot } : {}), ...(casino ? { casino } : {}),
  };
}

/** Why an item can't be bought, in the page's words: `roles` names a role by the server's list when it has it. */
function whyWords(s: Values, no: WhyNot, named: (role: string) => string): string {
  switch (no.why) {
    case "frozen": return PAGE.why.frozen;
    case "gone": return PAGE.why.gone;
    case "powers": return PAGE.why.powers;
    case "staffRole": return PAGE.why.staffRole;
    case "above": return PAGE.why.above;
    case "soldOut": return PAGE.why.soldOut;
    case "onlyFor": return PAGE.why.onlyFor(named(no.role));
    case "have": return PAGE.why.have;
    case "timed": return PAGE.why.timed(roleWords(no.name));
    case "short": return PAGE.why.short(cash(s, no.need));
  }
}

/**
 * A page of the shop, as /coins shop shows it to the viewer: what each costs, and why they can't buy one yet. One
 * Discord read at most: their member, for an item that needs a role or gives one. The server's roles aren't read, so
 * what a role itself keeps from being sold (deleted, staff powers, a staff role, above them) is said when they press
 * Buy, and an "only for" role shows by its id (`needs_role`), as the page shows any role.
 */
async function shopRows(h: Here, user: string, limit: number, offset: number) {
  const all = await listItems(h.ctx, h.guild), shown = all.slice(offset, offset + limit);
  const p = await shopper(h, user, shown, false, false);
  const rows = shown.map(item => {
    const no = whyNotBuy(item, p), price = cash(h.s, item.price);
    const had = item.duration_ms ? p.shop.find(row => row.role_id === item.role_id && row.expires_at) : undefined;
    // Short of coins is a goal, not a refusal: the card shows how far they've saved, with what's left under it.
    const short = no?.why === "short" ? PAGE.why.short(cash(h.s, no.need)) : "";
    const why_line = !no || short ? "" : no.why === "onlyFor" ? PAGE.why.onlyForRole : whyWords(h.s, no, () => PAGE.aRole);
    const until = had ? inWords(Math.max(60_000, had.expires_at! - h.now)) : "";
    return {
      id: String(item.id), item_id: item.id, name: nameOr(item.name, "An item"), price: item.price, price_line: price, cannot: no !== null, buy_label: PAGE.buyLabel(price),
      buy_line: [PAGE.afterBuy(cash(h.s, p.w.balance - item.price)), had ? PAGE.adds(roleWords(item.role_name), until, inWords(item.duration_ms!)) : ""].filter(Boolean).join(" "),
      ...(aboutLine(item) ? { about_line: aboutLine(item) } : {}), ...(why_line ? { why_line } : {}), ...(no?.why === "onlyFor" ? { needs_role: no.role } : {}),
      ...(had ? { have_line: PAGE.haveRole(until, inWords(item.duration_ms!)) } : {}), ...(short ? { saved: p.w.balance, saved_line: short } : {}),
    };
  });
  return { rows, total: all.length };
}

type LogLine = { id: number; at: number; kind: string; delta: number; note: string | null; source: string | null; item: string | null; other: string | null; staff: string | null; staff_id: string | null };

/**
 * Someone's log lines, newest first: LOG_TEXT's (the card's) as the page says them (PAGE.log), with stored names where
 * the card mentions people, and the amount left to the line's `delta_line` tag, so it isn't said twice.
 */
async function logRows(h: Here, user: string, limit: number, offset: number) {
  const lines = await h.ctx.sql.query<LogLine>(
    `select l.id, l.at, l.kind, l.delta, l.note, l.source, l.staff_id, i.name as item,
       (select name from economy_members m where m.guild_id = l.guild_id and m.user_id = l.other_id) as other,
       (select name from economy_members m where m.guild_id = l.guild_id and m.user_id = l.staff_id) as staff
     from economy_log l left join economy_items i on i.guild_id = l.guild_id and i.id = l.item_id
     where l.guild_id = ? and l.user_id = ? order by l.id desc limit ? offset ?`, h.guild, user, limit, offset);
  const [count] = await h.ctx.sql.query<{ n: number }>("select count(*) as n from economy_log where guild_id = ? and user_id = ?", h.guild, user);
  const rows = lines.map(line => {
    const staff = line.staff_id ? plain(line.staff, 64) : "";
    const template = (PAGE.log[line.kind] ?? PAGE.aChange).replace(" ({staff})", staff ? " ({staff})" : "");
    const said = fillTemplate(template, {
      note: plain(line.note, 200) ? ` "${plain(line.note, 200)}"` : "",
      item: nameOr(line.item, "an item"), other: nameOr(line.other, PAGE.aMember), staff, source: plain(line.source, 32) || "a prize",
    });
    return { id: String(line.id), at: line.at, line: fitText(said, 500), tone: toneOf(line.delta), ...(line.delta ? { delta_line: signed(h.s, line.delta) } : {}) };
  });
  return { rows, total: count?.n ?? 0 };
}

async function lists(args: Args, who: PageCaller, ctx: Ctx, core: EconomyCore) {
  const view = choice(args.view, ["shop", "history", "board"] as const, who);
  const board = choice(args.board, ["rich", "week"] as const, who, "rich");
  const { limit, offset } = pageOf(args, 25), h = await here(ctx, core, who.guild.id);
  if (view === "shop") return shopRows(h, who.user.id, limit, offset);
  if (view === "history") return logRows(h, who.user.id, limit, offset);
  const rows = await boardRows(h, board, limit, offset);
  return {
    rows: rows.map((row, index) => {
      const name = nameOr(row.name, "A member");
      return { id: row.user_id, user_id: row.user_id, place: offset + index + 1, name: row.user_id === who.user.id ? PAGE.you(name) : name, amount_line: cash(h.s, row.n) };
    }),
    total: rows[0]?.total ?? 0,
  };
}

// ── Staff's reads ──

const SHOWN = ["currencyName", "currencyEmoji", "dailyAmount", "streakBonus", "streakMax", "workMin", "workMax", "workCooldown", "chatCoins", "chatMin", "chatMax",
  "chatCooldown", "chatDailyCap", "noCoinChannels", "multiplier", "casino", "casinoChannels", "maxBet", "minAccountAge", "newMemberWait", "receiveLimit",
  "logChannel", "requestChannel", "staffSelfEdit"] as const;
type Shown = typeof SHOWN[number];
/** The settings whose Fields are pickers or durations: the page names them `economy_<key>` (a Field's name is one type in every page of a bot). */
const PICKED: readonly Shown[] = ["workCooldown", "chatCooldown", "noCoinChannels", "casinoChannels", "minAccountAge", "newMemberWait", "logChannel", "requestChannel"];
const fieldName = (key: Shown) => (PICKED.includes(key) ? `economy_${key}` : key);

/** The server's money over the last `days` days, by day: earned (routine pay, prizes, rewards), spent in the shop, lost at the casino. */
async function moneyDays(h: Here, days: number) {
  const since = h.day - days, offset = zoneOffset(h.now, h.zone);
  const routine = await h.ctx.sql.query<{ day: number; earned: number; lost: number }>(
    "select day, sum(daily + pay + work + chat + prizes) as earned, sum(wagered - won) as lost from economy_days where guild_id = ? and day > ? group by day", h.guild, since);
  const logged = await h.ctx.sql.query<{ day: number; reward: number; spent: number }>(
    `select cast((at + ?) / ? as integer) as day, sum(case when kind = 'reward' then delta else 0 end) as reward,
       sum(case when kind = 'bought' then -delta when kind = 'refund' then -delta else 0 end) as spent
     from economy_log where guild_id = ? and at >= ? and kind in ('reward', 'bought', 'refund') group by 1`, offset, DAY, h.guild, (since + 1) * DAY - offset);
  const byDay = new Map<number, { earned: number; spent: number; lost: number }>();
  for (let day = since + 1; day <= h.day; day++) byDay.set(day, { earned: 0, spent: 0, lost: 0 });
  for (const row of routine) { const one = byDay.get(row.day); if (one) { one.earned += row.earned; one.lost += row.lost; } }
  for (const row of logged) { const one = byDay.get(row.day); if (one) { one.earned += row.reward; one.spent += row.spent; } }
  return [...byDay].map(([day, one]) => ({ id: day, day: dayLabel(h.day, day), earned: one.earned, spent: Math.max(0, one.spent), lost: Math.max(0, one.lost) }));
}

async function serverView(h: Here) {
  const { s } = h;
  const [held] = await h.ctx.sql.query<{ held: number; members: number }>(
    "select coalesce(sum(balance), 0) as held, coalesce(sum(balance > 0), 0) as members from economy_members where guild_id = ?", h.guild);
  const days = await moneyDays(h, 14), week = days.slice(-7);
  const items = await listItems(h.ctx, h.guild, true), month = await casinoMonth(h);
  const [open] = await h.ctx.sql.query<{ n: number }>("select count(*) as n from economy_requests where guild_id = ? and status = 'open'", h.guild);
  const settings = Object.fromEntries(SHOWN.flatMap(key => (s[key] === null ? [] : [[fieldName(key), s[key]]])));
  const manage = cmd(h, "manage"), jobs = await listJobs(h.ctx, h.guild);
  // The medal and trophy come the first time anyone opens the shop (a read can't add them); staff's own items start it.
  const start_line = !items.length && !s.seeded ? PAGE.unseeded(manage) : !items.length ? PAGE.emptyShop(manage) : !items.some(item => item.created_by) ? PAGE.start(manage) : "";
  return {
    held_line: cash(s, held?.held ?? 0), members: held?.members ?? 0,
    earned_line: cash(s, week.reduce((sum, day) => sum + day.earned, 0)), spent_line: cash(s, week.reduce((sum, day) => sum + day.spent, 0)),
    days, open_requests: open?.n ?? 0, boost_on: boostOn(s, h.now),
    boost_line: boostOn(s, h.now) ? PAGE.boostNow(s.boostX, inWords(s.boostUntil - h.now)) : PAGE.boostOff,
    casino_line: !s.casino ? PAGE.casinoOff : month.games ? PAGE.casinoOn(percent(month.won / month.wagered)) : PAGE.casinoQuiet,
    ...(start_line ? { start_line } : {}), items_help: PAGE.itemsHelp, discord_line: PAGE.inDiscord(manage), work_line: PAGE.workJobs, settings,
    jobs: jobs.map(job => ({
      id: job.id, job_id: job.id, name: nameOr(job.name, "A job"), pay_line: PAGE.pay(cash(s, job.pay_min), cash(s, job.pay_max)), ...(job.role_id ? { role_id: job.role_id } : {}),
    })),
    can_add_job: jobs.length < MAX_JOBS,
    pay: (await listPay(h.ctx, h.guild)).map(row => ({ id: row.role_id, role_id: row.role_id, amount_line: PAGE.payDaily(cash(s, row.amount)) })),
  };
}

/** The viewer's live Undo of a change to `member`: their newest, while it works (15 minutes, once). */
async function undoOf(h: Here, viewer: string, member: string): Promise<{ id: number; change: number } | null> {
  const found = await h.ctx.sql.query<{ id: number; data: string }>(
    "select id, data from economy_pending where guild_id = ? and user_id = ? and kind = 'undo' and expires_at > ? order by id desc limit 20", h.guild, viewer, h.now);
  for (const row of found) {
    const undo = JSON.parse(row.data) as Undo;
    if (undo.user === member) return { id: row.id, change: undo.change };
  }
  return null;
}

/**
 * One member, for the member window: their coins, items and roles, and whether the viewer may change them (the role
 * order and the self rule, as /coins change asks them: two to four Discord reads).
 */
async function memberView(h: Here, who: PageCaller, member: string) {
  const { s } = h, w = await wallet(h.ctx, h.guild, member), place = await placeOf(h, w);
  const found = await h.core.member(h.guild, member).catch(() => null);
  const name = nameOr(w.name || found?.name, "This member");
  const self = member === who.user.id;
  const order = self ? null : await h.core.mayActOn(h.guild, who.user.id, member, "change").catch(() => PAGE.reload);
  const selfBlocked = self && !s.staffSelfEdit && (await h.ctx.discord.getServer(h.guild)).owner !== who.user.id;
  const cant = found?.bot ? PAGE.bot : order ? pageWords(order) : selfBlocked ? PAGE.cantSelf : "";
  const held = (await inventory(h.ctx, h.guild, member)).filter(row => row.qty > 0 && !row.role_id);
  const roles = await shopRoles(h.ctx, h.guild, member);
  const undo = cant ? null : await undoOf(h, who.user.id, member);
  const balance = cash(s, w.balance);
  return {
    name, balance_line: balance, earned_line: cash(s, w.earned), spent_line: cash(s, w.spent),
    streak_line: w.daily_at > 0 && h.now - w.daily_at <= STREAK_MS && w.streak > 0 ? PAGE.streak(w.streak) : PAGE.noStreak,
    place_line: place ? `${formatNumber(place.n)} of ${formatNumber(place.of)}` : PAGE.notOnBoard,
    frozen: w.frozen > 0, can_change: !cant,
    ...(w.frozen ? { frozen_line: PAGE.frozen } : {}),
    ...(held.length ? { items_list: PAGE.items(held.slice(0, 8).map(row => `${nameOr(row.name, "An item")}${row.qty > 1 ? ` ×${formatNumber(row.qty)}` : ""}`), Math.max(0, held.length - 8)) } : {}),
    ...(roles.length ? { roles_list: PAGE.roles(roles.slice(0, 8).map(row => `${roleWords(row.role_name)} ${row.expires_at ? `for ${inWords(Math.max(60_000, row.expires_at - h.now))}` : PAGE.forGood}`)) } : {}),
    ...(cant ? { cant_line: cant } : !found ? { cant_line: PAGE.notIn } : {}),
    give_line: PAGE.giveLine(name, balance), take_line: PAGE.takeLine(name, balance), set_line: PAGE.setLine(name, balance),
    freeze_line: PAGE.freezeLine(name), reset_line: PAGE.resetLine(name, balance),
    ...(undo ? { undo_id: undo.id, undo_line: undoLine(s, undo.change, name, w.balance) } : {}),
  };
}

/** The Undo window's line: the change, and the member's coins after it is taken back, as staffChange takes it (never below 0). */
function undoLine(s: Values, change: number, name: string, balance: number): string {
  const after = change > 0 ? Math.max(0, balance - change) : balance - change;
  return PAGE.undoLine(signed(s, change), name, cash(s, after), change > balance ? cash(s, balance) : null);
}

async function overview(args: Args, who: PageCaller, ctx: Ctx, core: EconomyCore) {
  const view = choice(args.view, ["server", "member"] as const, who, "server"), h = await here(ctx, core, who.guild.id);
  return view === "server" ? serverView(h) : memberView(h, who, idArg(args.member, who));
}

/** What an item is, for staff: its role and how long, a request, or a collectible. */
const givesLine = (item: Item) => (item.role_id ? `${roleWords(item.role_name)} ${item.duration_ms ? `for ${inWords(item.duration_ms)}` : PAGE.forGood}` : item.tell_staff ? PAGE.tellsStaff : PAGE.collectible);

/**
 * roleProblem's words for an item's role, fit for the page ("" when it is fine, or the role couldn't be checked): what
 * keeps it from being sold or given now (#785's checks, and the bot's role). Asked as the server's owner would be, so the
 * line is about the role, not about whose highest role is above it: that check is the one who picks it (changeItem).
 */
async function roleLine(h: Here, item: Item): Promise<string> {
  if (!item.role_id) return "";
  const owner = (await h.ctx.discord.getServer(h.guild).catch(() => null))?.owner;
  return owner ? pageWords(await roleProblem(h, owner, item.role_id).catch(() => "")) : "";
}

async function records(args: Args, who: PageCaller, ctx: Ctx, core: EconomyCore) {
  const view = choice(args.view, ["members", "history", "requests", "items", "item", "job"] as const, who);
  const h = await here(ctx, core, who.guild.id), { s } = h, guild = h.guild, { limit, offset } = pageOf(args, 50);
  if (view === "history") return logRows(h, idArg(args.member, who), limit, offset);
  if (view === "members") {
    const show = choice(args.show, ["all", "frozen"] as const, who, "all"), q = search(args, who);
    // The same filter in both: this server, Frozen coins or everyone, and the search as a name or an exact id.
    const bound = [guild, show, q, q, like(q)];
    const found = await ctx.sql.query<{ user_id: string; name: string; balance: number; earned: number; streak: number; frozen: number; last_at: number }>(
      `select user_id, name, balance, earned, streak, frozen, max(daily_at, work_at, chat_at, game_at,
         coalesce((select max(at) from (select at from economy_log l where l.guild_id = m.guild_id and l.user_id = m.user_id and l.kind in ('bought', 'used', 'sent') order by id desc limit 1)), 0)) as last_at
       from economy_members m where guild_id = ? and (? = 'all' or frozen = 1) and (? = '' or user_id = ? or name like ? escape '\\' collate nocase)
       order by balance desc, user_id limit ? offset ?`, ...bound, limit, offset);
    const [count] = await ctx.sql.query<{ n: number }>(
      "select count(*) as n from economy_members where guild_id = ? and (? = 'all' or frozen = 1) and (? = '' or user_id = ? or name like ? escape '\\' collate nocase)", ...bound);
    return {
      rows: found.map(row => ({
        id: row.user_id, user_id: row.user_id, name: nameOr(row.name, "A member"), balance_line: cash(s, row.balance), earned_line: cash(s, row.earned), streak: row.streak,
        name_line: row.frozen ? PAGE.frozenName(nameOr(row.name, "A member")) : nameOr(row.name, "A member"),
        ...(row.last_at ? { last_at: row.last_at } : {}),
      })),
      total: count?.n ?? 0,
    };
  }
  if (view === "requests") {
    const status = choice(args.status, ["open", "done"] as const, who, "open");
    const found = await ctx.sql.query<{ id: number; user_id: string; name: string | null; item: string | null; about: string | null; channel: string | null; message_id: string | null; ticket: number | null; at: number; done: string | null }>(
      `select r.id, r.user_id, r.channel, r.message_id, r.ticket, r.at, m.name, i.name as item, i.description as about, d.name as done
       from economy_requests r left join economy_members m on m.guild_id = r.guild_id and m.user_id = r.user_id
         left join economy_items i on i.guild_id = r.guild_id and i.id = r.item_id left join economy_members d on d.guild_id = r.guild_id and d.user_id = r.done_by
       where r.guild_id = ? and r.status = ?
       order by case when r.status = 'open' then 0 else -coalesce(r.done_at, 0) end, case when r.status = 'open' then r.id else -r.id end
       limit ? offset ?`, guild, status, limit, offset);
    const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from economy_requests where guild_id = ? and status = ?", guild, status);
    return {
      rows: found.map(row => ({
        id: String(row.id), request_id: row.id, user_id: row.user_id, name: nameOr(row.name, "A member"), at: row.at,
        item_line: PAGE.usedItem(nameOr(row.item, "an item")), ...(plain(row.about, 200) ? { about_line: plain(row.about, 200) } : {}), can_done: status === "open", ...(row.channel && row.message_id ? { channel_id: row.channel, message_id: row.message_id } : row.channel && row.ticket ? { ticket_id: row.channel } : {}),
        ...(status === "done" ? { done_line: row.ticket ? PAGE.doneByTicket : PAGE.doneBy(nameOr(row.done, "staff")) } : row.ticket ? { done_line: PAGE.inTicket } : {}),
      })),
      total: count?.n ?? 0,
    };
  }
  if (view === "job") {
    const job = (await listJobs(ctx, guild)).find(found => found.id === rowArg(args.job, who));
    if (!job) who.refuse(PAGE.jobGone);
    return { name: job.name, low: job.pay_min, high: job.pay_max, lines: job.lines, ...(job.role_id ? { economy_role: job.role_id } : {}) };
  }
  // Each item's role is checked as the staff card checks a new one (roleProblem), the server's roles read once.
  const once = readOnce(h);
  if (view === "item") {
    const item = await getItem(ctx, guild, rowArg(args.item, who));
    if (!item || item.deleted) who.refuse(PAGE.itemGone);
    const role_line = await roleLine(once, item);
    return {
      name: item.name, price: item.price, description: item.description, reply: item.reply, limit: item.per_member ?? 0,
      kind: item.role_id ? "role" : item.tell_staff ? "request" : "collectible", length: item.duration_ms ? String(item.duration_ms) : "none",
      in_shop: !item.hidden, sold: item.sold, gives_line: givesLine(item),
      ...(item.stock !== null ? { stock: item.stock } : {}), ...(item.role_id ? { economy_role: item.role_id } : {}),
      ...(item.needs_role ? { economy_only_for: item.needs_role } : {}), ...(role_line ? { role_line } : {}),
    };
  }
  const all = await listItems(ctx, guild, true), shown = all.slice(offset, offset + limit);
  const rows = [];
  for (const item of shown) {
    const role_line = await roleLine(once, item);
    rows.push({
      id: String(item.id), item_id: item.id, name: nameOr(item.name, "An item"), price_line: cash(s, item.price), gives_line: role_line ? PAGE.cantGive(roleWords(item.role_name)) : givesLine(item),
      stock_line: item.stock === null ? PAGE.noLimit : PAGE.stockLeft(item.stock), sold: item.sold, in_shop: !item.hidden, ...(role_line ? { role_line } : {}),
    });
  }
  return { rows, total: all.length };
}

// ── Members' actions: for themselves ──

/** The gap between one member's purchases and uses, so a held key or a script can't run them back to back. */
export const BUY_GAP_MS = 3_000;

/** Why a Use didn't reach staff, from core.post's answer: staff are told only where post() kept the problem for /settings. */
function untoldWords(problem: PostProblem): string {
  if (problem === "no_channel") return PAGE.noRequestChannel;
  if (problem === "busy" || problem === "empty") return PAGE.untold;
  return PAGE.cantPost;
}

/**
 * Buy or use, for the person pressing alone. The free checks first, from this server's rows (the gap, the item, the
 * price seen, frozen, stock, the limit, the balance), then what Discord says: their member, read already by camel's
 * check that they are in the server, and the server's roles for an item that gives one (the one read a press makes).
 * Then the card's own buyItem or useItem, which check it all again. What Discord refuses after that (the role, the
 * request's post) is answered with done words, never refused: a refusal would undo the gap, the refusal count
 * core.post keeps (it stops after three) and the problem staff see in /settings, and the next press would ask Discord
 * again at once. So is every no found once the server's roles were read for a role item (a deleted role, staff powers,
 * a staff role, one above a buyer with staff powers, or the buyer's own roles): those reads were made, and the gap
 * holds the next press. A role Discord refused lately (buyItem's mark) is answered before those reads, so several
 * members pressing Buy ask Discord once.
 */
async function item(args: Args, who: PageCaller, ctx: Ctx, core: EconomyCore) {
  const what = choice(args.what, ["buy", "use"] as const, who), id = rowArg(args.item, who);
  const h = await here(ctx, core, who.guild.id), user = who.user.id;
  // Taken now and kept by every answer. A refusal undoes it, and every refusal comes before Discord is asked to give or post anything.
  if (await core.cooldown(h.guild, user, "item", BUY_GAP_MS)) who.refuse(PAGE.oneAtATime);
  if (what === "use") {
    const held = (await inventory(ctx, h.guild, user)).find(row => row.item_id === id && row.qty > 0);
    if (!held) who.refuse(PAGE.noItem);
    if (!held.tell_staff) who.refuse(PAGE.notRequest);
    if (((await core.member(h.guild, user))?.timedOutUntil ?? 0) > h.now) who.refuse(PAGE.timedOut);
    const used = await useItem(h, who.user, id);
    if (!used.ok) {
      if (used.why === "none") who.refuse(PAGE.noItem);
      return { done: used.why === "refused" ? pageWords(used.text) || PAGE.ticketNo : untoldWords(used.problem) };
    }
    return { done: used.ticket ? PAGE.usedTicket : PAGE.used };
  }
  const price = rowArg(args.price, who);
  const found = await getItem(ctx, h.guild, id);
  if (!found || found.deleted || found.hidden) who.refuse(PAGE.itemGone);
  if (found.price !== price) who.refuse(PAGE.priceChanged(cash(h.s, found.price)));
  const w = await wallet(ctx, h.guild, user);
  if (w.frozen) who.refuse(PAGE.why.frozen);
  if (found.stock !== null && found.stock <= 0) who.refuse(PAGE.soldOut);
  if (found.per_member !== null) {
    const [bought] = await ctx.sql.query<{ n: number }>("select bought as n from economy_inventory where guild_id = ? and user_id = ? and item_id = ?", h.guild, user, id);
    if ((bought?.n ?? 0) >= found.per_member) who.refuse(PAGE.why.have);
  }
  if (w.balance < found.price) who.refuse(PAGE.notEnough(cash(h.s, w.balance)));
  if (((await core.member(h.guild, user))?.timedOutUntil ?? 0) > h.now) who.refuse(PAGE.timedOut);
  // Discord refused this role lately: buyItem's answer, before the server's roles are read and before any charge.
  if (found.role_id && await refusedLately(h, found.role_id)) return { done: PAGE.roleRefused(roleWords(found.role_name)) };
  const p = await shopper(h, user, [found]);
  const done = await buyItem(h, who.user, { item: id, price }, p);
  if (!done.ok) {
    // Discord refused the role: buyItem undid the charge, the stock and the item, and kept the problem for /settings.
    if (done.why === "role") return { done: PAGE.roleRefused(roleWords(done.item.role_name)) };
    if (done.why === "missing") who.refuse(PAGE.itemGone);
    if (done.why === "price") who.refuse(PAGE.priceChanged(cash(h.s, done.price)));
    const words = done.no.why === "soldOut" ? PAGE.soldOut : done.no.why === "short" ? PAGE.notEnough(cash(h.s, done.balance))
      : whyWords(h.s, done.no, role => roleWords(p.known.find(found => found.id === role)?.name));
    // Nothing was charged. Found after the server's roles were read (a role item): done words, so the gap and the
    // problem staff see in /settings (shopper's) are kept. A refusal would undo both, and the next press would read again.
    if (found.role_id) return { done: words };
    who.refuse(words);
  }
  const bought = done.item;
  const role = bought.role_id ? PAGE.boughtRole(roleWords(bought.role_name), done.until ? inWords(Math.max(60_000, done.until - h.now)) : null) : "";
  const message = bought.reply && !bought.role_id ? PAGE.itsMessage : "";
  return { done: `${PAGE.bought(nameOr(bought.name, "it"), cash(h.s, done.left))}${role}${done.onItsWay ? PAGE.onItsWay : message}` };
}

// ── Staff's actions ──

async function change(args: Args, who: PageCaller, ctx: Ctx, core: EconomyCore) {
  const member = idArg(args.member, who), what = choice(args.what, ["give", "take", "set", "reset", "freeze", "unfreeze", "undo"] as const, who);
  const h = await here(ctx, core, who.guild.id), { s } = h;
  if (what === "undo") {
    const undone = await undoChange(h, who.user, rowArg(args.undo, who));
    if (!undone.ok) who.refuse(PAGE.undoGone);
    const name = nameOr(undone.name, "They");
    return { done: undone.whole ? PAGE.undone(name, cash(s, undone.balance)) : PAGE.undonePart(name, cash(s, undone.had)) };
  }
  const reason = fitText(textArg(args.reason, who).trim(), 200);
  const amount = what === "give" || what === "take" || what === "set" ? args.amount : undefined;
  if (amount !== undefined && typeof amount !== "number") who.refuse(PAGE.amount(what === "set" ? 0 : 1));
  const stored = (await wallet(ctx, h.guild, member)).name;
  const found = await core.member(h.guild, member).catch(() => null);
  const name = nameOr(stored || found?.name, "That member");
  const done = await changeCoins(h, who.user, { id: member, name, bot: found?.bot === true }, what as Change, amount as number | undefined, reason);
  if (!done.ok) {
    if (done.why === "bot") who.refuse(PAGE.bot);
    if (done.why === "order") who.refuse(pageWords(done.text));
    if (done.why === "amount") who.refuse(PAGE.amount(done.least));
    who.refuse(PAGE.cantSelf);
  }
  const words = PAGE.changed;
  return {
    done: what === "give" ? words.give(name, cash(s, done.balance), cash(s, done.change))
      : what === "take" ? words.take(name, cash(s, done.balance), cash(s, -done.change), -done.change < (amount as number) ? cash(s, done.had) : null)
        : what === "set" ? words.set(name, cash(s, done.balance), cash(s, done.had))
          : what === "reset" ? words.reset(name) : what === "freeze" ? words.freeze(name) : words.unfreeze(name),
  };
}

/** A role a Field picked (named `economy_<name>`), with its name from the server's list, read once for the call. */
async function pickedRole(h: Here, value: unknown, who: PageCaller): Promise<{ id: string; name: () => Promise<string> } | null> {
  if (value === undefined || value === "") return null;
  const id = idArg(value, who);
  return { id, name: async () => (await h.ctx.discord.listRoles(h.guild)).find(role => role.id === id)?.name ?? "" };
}

async function shop(args: Args, who: PageCaller, ctx: Ctx, core: EconomyCore) {
  const what = choice(args.what, ["save", "show", "delete"] as const, who), id = rowArg(args.item, who, 0);
  const h = readOnce(await here(ctx, core, who.guild.id));
  // As the staff card does before it shows the shop: the default items, once per server.
  await ensureSeeded(h);
  const old = id ? await getItem(ctx, h.guild, id) : null;
  if (id && (!old || old.deleted)) who.refuse(PAGE.itemGone);
  if (what === "show" || what === "delete") {
    if (!old) who.refuse(PAGE.reload);
    const name = nameOr(old.name, "It");
    if (what === "delete") {
      await deleteItem(h, old);
      return { done: PAGE.deleted(name) };
    }
    if (typeof args.on !== "boolean") who.refuse(PAGE.reload);
    await changeItem(h, who.user.id, old, { hidden: !args.on });
    return { done: args.on ? PAGE.inShop(name) : PAGE.hidden(name) };
  }
  const name = fitText(textArg(args.name, who).trim(), 60);
  if (!name) who.refuse(PAGE.needName);
  const price = wholeArg(args.price, 1, 1_000_000_000, who, PAGE.price);
  const limit = wholeArg(args.limit, 0, 1_000_000, who, PAGE.limit, 0) || null;
  const stock = args.stock === undefined ? null : wholeArg(args.stock, 0, 1_000_000, who, PAGE.limit);
  // The stock the item's window loaded (none sent: no limit). Members buy while it is open, so its Stock field is
  // written only when staff changed it from that: a fixed typo never puts back what sold.
  const stockWas = args.stock_was === undefined ? null : typeof args.stock_was === "number" && Number.isInteger(args.stock_was) ? args.stock_was : who.refuse(PAGE.reload);
  const kind = choice(args.kind, ["collectible", "role", "request"] as const, who, "collectible");
  const role = kind === "role" ? await pickedRole(h, args.economy_role, who) : null;
  if (kind === "role" && !role) who.refuse(PAGE.needRole);
  const length = kind !== "role" ? "none" : choice(args.length, DURATIONS.map(entry => entry.value), who, "none");
  const only = await pickedRole(h, args.economy_only_for, who);
  const change: ItemChange = {
    role, durationMs: length === "none" ? null : Number(length), needsRole: only?.id ?? null, tell: kind === "request", ...(old && stock === stockWas ? {} : { stock }),
  };
  // Every check that can refuse comes before the real-money check: its AI use is counted for the day (takeAi), and a
  // refusal would undo the count. A role kept as it was isn't checked again (the card checks one when it is picked).
  const why = await changeProblem(h, who.user.id, old, change, false);
  if (why) who.refuse(pageWords(why));
  const saved = await saveItem(h, who.user, old, { name, price, description: fitText(textArg(args.description, who).trim(), 200), reply: fitText(textArg(args.reply, who).trim(), 300), perMember: limit });
  if (!saved.ok) return { done: PAGE.notSaved(pageWords(saved.text)) };
  await applyChange(h, (await getItem(ctx, h.guild, saved.id))!, change);
  return { done: `${old ? PAGE.saved : PAGE.added(name)}${saved.capped ? PAGE.cappedItem : ""}` };
}

async function staff(args: Args, who: PageCaller, ctx: Ctx, core: EconomyCore) {
  const what = choice(args.what, ["done", "job", "delete_job", "pay", "unpay", "boost", "end_boost"] as const, who);
  const h = await here(ctx, core, who.guild.id), { s } = h;
  if (what === "done") {
    const id = rowArg(args.request, who);
    const [request] = await ctx.sql.query<{ status: string; channel: string | null; message_id: string | null }>(
      "select status, channel, message_id from economy_requests where guild_id = ? and id = ?", h.guild, id);
    if (!request) who.refuse(PAGE.requestGone);
    if (request.status !== "open") who.refuse(PAGE.requestDone);
    const row = (await markDone(h, who.user.id, id))!;
    if (!request.channel || !request.message_id) return { done: PAGE.markedDone };
    // Its post becomes what Done on it makes it. A post someone deleted can't be: the request is done all the same.
    try {
      await ctx.discord.edit(request.message_id, donePost(row, who.user.name), request.channel);
      return { done: PAGE.markedDone };
    } catch {
      return { done: PAGE.markedDone + PAGE.postNotUpdated };
    }
  }
  if (what === "job" || what === "delete_job") {
    const jobs = await listJobs(ctx, h.guild), id = rowArg(args.job, who, 0), old = jobs.find(job => job.id === id) ?? null;
    if (id && !old) who.refuse(PAGE.jobGone);
    if (what === "delete_job") {
      if (!old) who.refuse(PAGE.reload);
      await deleteJob(h, old);
      return { done: PAGE.jobDeleted(nameOr(old.name, "It")) };
    }
    const name = fitText(textArg(args.name, who).trim(), 40);
    if (!name) who.refuse(PAGE.jobName);
    const low = wholeArg(args.low, 0, 1_000_000, who, PAGE.jobPay), high = wholeArg(args.high, 0, 1_000_000, who, PAGE.jobPay);
    const role = await pickedRole(h, args.economy_role, who);
    const saved = await saveJob(h, old, { name, roleId: role?.id ?? null, low, high, lines: fitText(textArg(args.lines, who), 1000) });
    if (!saved.ok) who.refuse(PAGE.jobs(MAX_JOBS));
    return { done: `${PAGE.jobSaved(name)}${saved.capped ? PAGE.cappedJob : ""}` };
  }
  if (what === "pay" || what === "unpay") {
    if (what === "unpay") {
      const role = idArg(args.pay, who), found = (await listPay(ctx, h.guild)).find(row => row.role_id === role);
      if (!found) who.refuse(PAGE.reload);
      await setPay(h, role, "", 0);
      return { done: PAGE.payRemoved(roleWords(found.role_name)) };
    }
    const role = await pickedRole(h, args.economy_role, who);
    if (!role) who.refuse(PAGE.pickRole);
    if (role.id === h.guild) who.refuse(PAGE.payEveryone);
    const coins = args.coins;
    if (typeof coins !== "number" || !PAYS.some(entry => Number(entry.value) === coins) || coins === 0) who.refuse(PAGE.reload);
    const name = await role.name();
    await setPay(h, role.id, name, coins);
    return { done: PAGE.paySaved(roleWords(name), cash(s, coins)) };
  }
  if (what === "end_boost") return { done: (await endBoost(h, null)) ? PAGE.boostEnded : PAGE.noBoost };
  const times = args.times, length = args.length;
  if (!BOOSTS.some(entry => Number(entry.value) === times) || !BOOST_LENGTHS.some(entry => Number(entry.value) === length)) who.refuse(PAGE.boostBad);
  if (!(await boostStart(h, who.user, times as number, length as number))) who.refuse(PAGE.boostBad);
  return { done: PAGE.boostStarted(times as number, inWords(length as number)) };
}

/** The forms of the Earning and Settings tabs: a channel Field left empty is sent as nothing, so its form clears it. */
const FORMS: Readonly<Record<string, readonly Shown[]>> = { channels: ["logChannel", "requestChannel"] };

/**
 * What /settings does with the values the page sent: each checked by /settings' own checks (core.checkSetting, and the
 * money's name and emoji as /coins manage checks them; a channel with core.checkSettingIn, which also reads that it is
 * this server's and of the setting's kind, as Discord's picker offers), then core.setSetting for each. The page's
 * picker Fields (economy_logChannel, economy_requestChannel, economy_noCoinChannels, economy_casinoChannels) check
 * their ids too, but only where this bot's page offers the method: a bot can have the method without the page (an
 * update never adds one), so a call can name another server's channel. Economy has no settingsChanged, so nothing is
 * called after. A value that doesn't fit refuses the whole save, in /settings' words.
 *
 * Every caller also sends `was`: the settings its form loaded (the same `settings` its defaults come from, by Field
 * name). Only a value the person changed from that is checked and saved, so a form left open in another tab never
 * puts back what someone changed since in /settings or on the page. /settings changes one value a click, and so does
 * this: whatever the form sends unchanged stays as it is now.
 */
async function settings(args: Args, who: PageCaller, ctx: Ctx, core: EconomyCore) {
  const guild = who.guild.id, form = args.form === undefined ? undefined : choice(args.form, Object.keys(FORMS), who);
  // The schema keeps `was` to the shown settings' Field names (settingsOutput), so only its presence is checked here.
  const was = args.was;
  if (!was || typeof was !== "object" || Array.isArray(was)) who.refuse(PAGE.reload);
  const loaded = (name: string) => JSON.stringify((was as Args)[name] ?? null);
  const changes: Array<[Shown, unknown]> = [];
  let sentAny = false;
  for (const key of SHOWN) {
    const sent = args[fieldName(key)];
    if (sent === undefined && !(form && FORMS[form]!.includes(key))) continue;
    sentAny = true;
    // A setting the form loaded as null (none) isn't in `was`: an empty channel Field matches it.
    if (JSON.stringify(sent ?? null) === loaded(fieldName(key))) continue;
    let value: unknown = sent === undefined ? null : sent;
    if (key === "currencyName") {
      value = typeof sent === "string" ? sent.trim() : "";
      if (!value || (value as string).length > 24) who.refuse(PAGE.nameLength);
    }
    if (key === "currencyEmoji" && (typeof sent !== "string" || !EMOJI.test(sent.trim()))) who.refuse(PAGE.notEmoji);
    if (key === "currencyEmoji") value = (sent as string).trim();
    // A channel is also checked to be this server's, of the kind the setting takes (one read of its channels).
    const picked = SETTINGS_KINDS[key] === "channel" || SETTINGS_KINDS[key] === "channels";
    const checked = picked ? await core.checkSettingIn(guild, key, value) : core.checkSetting(key, value);
    if (!checked.ok) who.refuse(pageWords(checked.words));
    changes.push([key, checked.value]);
  }
  if (!sentAny) who.refuse(PAGE.reload);
  if (!changes.length) return { done: PAGE.nothingChanged };
  for (const [key, value] of changes) await core.setSetting(guild, key, value as never);
  // Economy has no settingsChanged: nothing in it follows a setting's change but the values it reads each event.
  return { done: PAGE.saved };
}

// ── The schemas: closed, every field the page reads, each view's optional ones too ──

const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const list = (row: JsonSchema): JsonSchema => ({ type: "array", items: row });
const listOutput = (row: JsonSchema) => object({ rows: list(row), total: integer });
const emptyList = { rows: [], total: 0 };
const id: JsonSchema = { type: "string", maxLength: 21 }, short: JsonSchema = { type: "string", maxLength: 1000 };
/** The most pages a list has: 20,000 members at 10 a page (a page past SQLite's offset would be its error, not a no). */
const paging = { page: { type: "integer", minimum: 1, maximum: 10_000 } as JsonSchema, limit: { type: "integer", minimum: 1, maximum: 200 } as JsonSchema };
/** Each shown setting's kind, for the schemas (settings.ts, SETTINGS). */
const SETTINGS_KINDS: Readonly<Record<Shown, string>> = {
  currencyName: "text", currencyEmoji: "text", dailyAmount: "number", streakBonus: "number", streakMax: "number", workMin: "number", workMax: "number",
  workCooldown: "duration", chatCoins: "toggle", chatMin: "number", chatMax: "number", chatCooldown: "duration", chatDailyCap: "number", noCoinChannels: "channels",
  multiplier: "number", casino: "toggle", casinoChannels: "channels", maxBet: "number", minAccountAge: "duration", newMemberWait: "duration", receiveLimit: "number",
  logChannel: "channel", requestChannel: "channel", staffSelfEdit: "toggle",
};
const settingsOutput = object(Object.fromEntries(SHOWN.map(key => {
  const kind = (SETTINGS_KINDS as Record<string, string>)[key];
  return [fieldName(key), kind === "toggle" ? boolean : kind === "channels" ? list(string) : kind === "number" || kind === "duration" ? number : string];
})), []);
const settingsInput = object({
  form: oneOf(...Object.keys(FORMS)), was: settingsOutput,
  ...Object.fromEntries(SHOWN.map(key => {
    const kind = (SETTINGS_KINDS as Record<string, string>)[key];
    return [fieldName(key), kind === "toggle" ? boolean : kind === "channels" ? { type: "array", items: id, maxItems: 25 } as JsonSchema : kind === "number" || kind === "duration" ? number : { type: "string", maxLength: 100 } as JsonSchema];
  })),
}, []);
const method = (input: JsonSchema, run: typeof change, needs: readonly ("manageServer")[] = manager) => ({ needs, input, output: object({ done: string }), run });


export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    // The viewer's own wallet: anyone in the server, for themselves. No member is named in what the page sends.
    me: {
      needs: [], run: me, empty: { days: [], items: [], roles: [] },
      output: object({
        ...fields(string, "balance_line earned_line place_line streak_line daily_line work_line chat_line frozen_line boost_line request_line"),
        has_roles: boolean,
        days: list(object({ id: integer, ...fields(string, "label total_line tone line") })),
        items: list(object({ ...fields(integer, "id item_id"), can_use: boolean, ...fields(string, "name use_label use_line qty_line about_line reply_line") }, ["id", "item_id", "can_use", "name", "use_label"])),
        roles: list(object({ ...fields(string, "id role_id until_line reply_line") }, ["id", "role_id", "until_line"])),
        casino: object(fields(string, "flip_line slots_line here_line where_line")),
      }, ["days", "items", "roles"]),
    },
    // What every member can see in Discord: the shop (for the viewer), their own history, the boards.
    lists: {
      needs: [], run: lists, empty: emptyList,
      input: object({ ...paging, view: oneOf("shop", "history", "board"), board: oneOf("rich", "week") }, ["view"]),
      output: listOutput(object({
        ...fields(integer, "item_id price place saved"), id: { type: "string", maxLength: 21 }, ...fields(number, "at"), cannot: boolean,
        ...fields(string, "user_id name price_line about_line why_line have_line saved_line buy_label buy_line amount_line line tone delta_line"), needs_role: id,
      }, ["id"])),
    },
    overview: {
      needs: manager, run: overview, empty: { days: [], jobs: [], pay: [], open_requests: 0, boost_on: false },
      input: object({ view: oneOf("server", "member"), member: id }, []),
      output: object({
        ...fields(string, "held_line earned_line spent_line boost_line casino_line start_line items_help discord_line work_line"), members: integer,
        ...fields(string, "name balance_line streak_line place_line frozen_line items_list roles_list cant_line give_line take_line set_line freeze_line reset_line undo_line"),
        ...fields(boolean, "boost_on frozen can_change can_add_job"), ...fields(integer, "open_requests undo_id"),
        days: list(object({ id: integer, day: string, ...fields(number, "earned spent lost") })),
        jobs: list(object({ ...fields(integer, "id job_id"), ...fields(string, "name pay_line role_id") }, ["id", "job_id", "name", "pay_line"])),
        pay: list(object(fields(string, "id role_id amount_line"))),
        settings: settingsOutput,
      }, []),
    },
    records: {
      needs: manager, run: records, empty: emptyList,
      input: object({
        ...paging, q: { type: "string", maxLength: 100 }, view: oneOf("members", "history", "requests", "items", "item", "job"),
        show: oneOf("all", "frozen"), status: oneOf("open", "done"), member: id, item: integer, job: integer,
      }, ["view"]),
      output: object({
        rows: list(object({
          id: { type: "string", maxLength: 21 }, ...fields(integer, "item_id request_id sold streak"), ...fields(number, "at last_at"), ...fields(boolean, "in_shop can_done"),
          ...fields(string, "user_id name name_line balance_line earned_line line tone delta_line item_line about_line channel_id message_id ticket_id done_line price_line gives_line stock_line role_line"),
        }, ["id"])),
        total: integer,
        ...fields(string, "name description reply kind length economy_role economy_only_for role_line gives_line lines"),
        ...fields(number, "price limit stock sold low high"), in_shop: boolean,
      }, []),
    },
  },
  methods: {
    // Buy or use one of the viewer's own: anyone in the server, for themselves alone.
    item: method(object({ item: { type: "integer", minimum: 1 }, what: oneOf("buy", "use"), price: integer }, ["item", "what"]), item, []),
    change: method(object({ member: id, what: oneOf("give", "take", "set", "reset", "freeze", "unfreeze", "undo"), amount: number, reason: { type: "string", maxLength: 300 }, undo: integer }, ["member", "what"]), change),
    shop: method(object({
      item: { type: "integer", minimum: 0 }, what: oneOf("save", "show", "delete"), on: boolean, ...fields(number, "price limit stock"), stock_was: integer,
      name: { type: "string", maxLength: 100 }, ...fields(short, "description reply"), kind: oneOf("collectible", "role", "request"), length: { type: "string", maxLength: 20 },
      ...fields(id, "economy_role economy_only_for"),
    }, ["item", "what"]), shop),
    staff: method(object({
      what: oneOf("done", "job", "delete_job", "pay", "unpay", "boost", "end_boost"), ...fields(integer, "request job"), name: { type: "string", maxLength: 100 },
      ...fields(id, "economy_role pay"), ...fields(number, "low high coins times length"), lines: { type: "string", maxLength: 2000 },
    }, ["what"]), staff),
    settings: method(settingsInput, settings),
  },
};

