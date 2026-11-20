// The shop: what's in it on day one (DEFAULT_ITEMS) and with Starter shop (STARTER_ITEMS), the real-money check on
// every new item, the private shop card, and buying: the confirm, the charge, and the role. A role item gives its role
// at once (timed ones end by a timer, and buying again adds time); a request item is kept until used (items.ts); any
// other item is a collectible, shown on the balance card. Categories, sales and selling back go here too.
import type { Ctx, GuildRole, InteractionEvent, LayoutMessage } from "camel-bots";
import { errorText, isBusy, isDayBudget, timestamp, type Job, type Timer } from "../core/index.ts";
import { IN_GAME_ITEMS_OK } from "./config.ts";
import { refund, spend } from "./ledger.ts";
import { beside, box, button, buttons, cmd, here, inWords, lines, log, money, noPing, roleName, safe, staffPowers, type Here } from "./format.ts";
import type { EconomyCore } from "./settings.ts";
import { addPending, getItem, inventory, listItems, nextIds, shopRoles, takeAi, wallet, type Held, type Item, type ShopRole, type Wallet } from "./store.ts";

/** An item as written in code: `role` gives Starter shop's role, `days` for how long; `request` makes a request item. */
export interface ItemSpec { name: string; price: number; description: string; perMember?: number | null; role?: boolean; days?: number; request?: boolean }

/** Added the first time anyone opens the shop, the staff card or a balance card, so members have something to save for. */
export const DEFAULT_ITEMS: readonly ItemSpec[] = [
  { name: "🎖️ Medal", price: 5_000, description: "A medal for your balance card. One each.", perMember: 1 },
  { name: "🏆 Golden trophy", price: 25_000, description: "A trophy for your balance card. One each.", perMember: 1 },
];
/** Starter shop's role (gold, no permissions, at the bottom of the list so the bot can give it) and items. */
export const STARTER_ROLE = { name: "VIP ⭐", color: 0xf1c40f };
export const STARTER_ITEMS: readonly ItemSpec[] = [
  { name: "VIP for a week", price: 3_000, description: "Buying it again adds 7 days.", role: true, days: 7 },
  // Added only when a request or log channel is set, so staff hear of it.
  { name: "Shout-out", price: 2_000, description: "Using it tells staff, who give you a shout-out.", request: true },
];

/** Items on a page of the shop. */
export const PER_PAGE = 6;
/** ctx.decide's chance an item is about real money, above which it's refused. Raise it if fair items are refused. */
export const REAL_MONEY_LINE = 0.8;
/** When the AI budget is out (ctx.decide throws), these words refuse an item. */
export const REAL_MONEY_WORDS = /\b(nitro|gift ?cards?|robux|v-?bucks|crypto|bitcoin|btc|ethereum|usdt|paypal|cash ?app|venmo|steam (gift|card|wallet)|real money|irl money|\d+ ?(usd|eur|gbp|dollars?|euros?|pounds))\b|[$€£]\s?\d/i;
export const REAL_MONEY_TEXT = "This shop is for things in this server, like roles and perks. Coins can't buy things that cost real money, such as Nitro, gift cards, Robux or crypto. To give those away, use a giveaway.";
const REAL_MONEY = {
  type: "noul",
  instructions: `This shop item gives something that costs real money or can be sold for it, such as Nitro, gift cards, Robux, V-Bucks, crypto or cash${IN_GAME_ITEMS_OK ? "" : ", or items in a game"}.`,
  criteria: { false: `Roles, perks and fun things in this server${IN_GAME_ITEMS_OK ? ", and items inside a game the server plays" : ""}.` },
} as const;

/**
 * Whether an item's name or description is about real money (Principle 1: coins are for fun). `capped`: staff saves
 * have used the server's AI for today (AI_A_DAY), so the word list decided.
 */
export async function realMoney(h: Here, name: string, description: string): Promise<{ money: boolean; capped: boolean }> {
  const text = `${name}\n${description}`;
  if (!(await takeAi(h.ctx, h.guild, h.now))) return { money: REAL_MONEY_WORDS.test(text), capped: true };
  try {
    return { money: (await h.ctx.decide({ state: text, questions: { money: REAL_MONEY } })).answers.money.noul > REAL_MONEY_LINE, capped: false };
  } catch (error) {
    // Camel saying wait isn't an answer either way: the event is undone and staff try again, rather than a fair item
    // being refused or a real-money one let in. Only the day's AI budget (or a decision service that is down) falls
    // back on the word list, which refuses the real-money words it knows.
    if (isBusy(error) && !isDayBudget(error, /day|daily|budget|allowance/i)) throw error;
    return { money: REAL_MONEY_WORDS.test(text), capped: false };
  }
}

/** A new item; `by` is who added it ("" for the defaults). */
export async function addItem(h: Here, spec: ItemSpec & { roleId?: string | null; roleName?: string; durationMs?: number | null; stock?: number | null; perMember?: number | null; reply?: string }, by: string): Promise<number> {
  const id = await nextIds(h.ctx, h.guild, "item");
  await h.ctx.sql.exec(
    "insert into economy_items (guild_id, id, name, description, price, role_id, role_name, duration_ms, stock, per_member, tell_staff, reply, created_by, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    h.guild, id, spec.name, spec.description, spec.price, spec.roleId ?? null, spec.roleName ?? "", spec.durationMs ?? null, spec.stock ?? null, spec.perMember ?? null,
    spec.request ? 1 : 0, spec.reply ?? "", by, h.now);
  return id;
}

/** The default items, once per server (staff who delete them don't see them come back). */
export async function ensureSeeded(h: Here): Promise<void> {
  if (h.s.seeded) return;
  for (const spec of DEFAULT_ITEMS) await addItem(h, spec, "");
  await h.core.setSetting(h.guild, "seeded", true);
  h.s.seeded = true;
}

/**
 * What one member can and can't buy: their wallet, what they hold, their roles (when an item needs them), gone roles,
 * the roles the shop can't sell them (staff powers, one of the bot's staff roles, or above their own if they are staff
 * by their roles), as reason codes, and the server's roles as this read found them (`known`, read when an item gives a
 * role), so a later look at a role's permissions reuses the one read.
 */
export interface Shopper { w: Wallet; held: Map<number, Held>; roles: string[]; gone: Set<string>; barred: Map<string, Barred>; shop: ShopRole[]; known: GuildRole[] }

/** Why a role item's role isn't sold (#785): it has staff powers, it is one of the bot's staff roles, or it is above a buyer who has staff powers. */
export type Barred = "powers" | "staffRole" | "above";

/**
 * What whyNotBuy needs about `user` for `items`: their member (core reads it once per event, and a page's press has
 * read it already) when an item needs a role or gives one, and the server's roles when one gives a role. `report`: a
 * deleted role, or one the shop can't sell, shows as a problem on the Economy page of /settings (a page's read can't
 * write, so it passes false). `serverRoles` false: the server's roles aren't read, so a deleted or barred role isn't
 * seen (the page's shop list, whose Buy checks them at the press).
 */
export async function shopper(h: Here, user: string, items: readonly Item[], report = true, serverRoles = true): Promise<Shopper> {
  const held = new Map((await inventory(h.ctx, h.guild, user)).map(row => [row.item_id, row]));
  // Their Discord roles: for an item that needs one, and for a role item, since a timed role they got elsewhere is not
  // sold to them (its end would take it away).
  const roles = items.some(item => item.needs_role || item.role_id) ? (await h.core.member(h.guild, user))?.roles ?? [] : [];
  const gone = new Set<string>(), barred = new Map<string, Barred>();
  let known: GuildRole[] = [];
  if (serverRoles && items.some(item => item.role_id)) {
    known = await h.ctx.discord.listRoles(h.guild);
    const byId = new Map(known.map(role => [role.id, role])), staff = await h.core.staffRoles(h.guild);
    // A buyer whose roles give a staff power can't buy a role above their own highest one: the shop would lift them past
    // what other staff gave them. From the same reads, so no other call to Discord.
    const theirs = roles.map(id => byId.get(id)).filter(role => role !== undefined);
    const top = Math.max(0, ...theirs.map(role => role.position)), strong = theirs.some(role => staffPowers(role.permissions));
    for (const item of items) {
      if (!item.role_id) continue;
      const role = byId.get(item.role_id);
      if (!role) {
        gone.add(item.role_id);
        if (report) await h.core.problem(h.guild, "shop-roles", `The role of ${safe(item.name)} was deleted, so it can't be bought. Change or delete it with ${cmd(h, "manage")}.`);
        continue;
      }
      // Read now, not when staff picked it (manage.ts refuses both there): an item set up before that check, a role
      // given staff powers since, or one made a staff role since, must not sell them for coins.
      const powers = staffPowers(role.permissions), named = `${roleName(item.role_id, role.name)}, the role of ${safe(item.name)},`;
      if (powers) {
        barred.set(item.role_id, "powers");
        if (report) await h.core.problem(h.guild, "shop-roles", `${named} has staff powers (${powers}), so it can't be bought. Give the item a role without staff powers with ${cmd(h, "manage")}.`);
      } else if (staff.includes(item.role_id)) {
        barred.set(item.role_id, "staffRole");
        if (report) await h.core.problem(h.guild, "shop-roles", `${named} is one of the bot's staff roles, so it can't be bought. Give the item another role with ${cmd(h, "manage")}.`);
      } else if (strong && role.position >= top && !roles.includes(item.role_id)) {
        // This buyer's alone, so no problem for staff. A role they hold already (their highest) is left to "You have this".
        barred.set(item.role_id, "above");
      }
    }
  }
  return { w: await wallet(h.ctx, h.guild, user), held, roles, gone, barred, shop: await shopRoles(h.ctx, h.guild, user), known };
}

/** Why an item can't be bought now: the card words it (whyWords), and the page in its own words. */
export type WhyNot =
  | { why: "frozen" } | { why: "gone" } | { why: Barred } | { why: "soldOut" } | { why: "onlyFor"; role: string } | { why: "have" }
  | { why: "timed"; role: string; name: string } | { why: "short"; need: number };

/** Why `item` can't be bought now (null when it can), in the order the card says it. */
export function whyNotBuy(item: Item, p: Shopper): WhyNot | null {
  if (p.w.frozen) return { why: "frozen" };
  if (item.role_id && p.gone.has(item.role_id)) return { why: "gone" };
  const barred = item.role_id && p.barred.get(item.role_id);
  if (barred) return { why: barred };
  if (item.stock !== null && item.stock <= 0) return { why: "soldOut" };
  if (item.needs_role && !p.roles.includes(item.needs_role)) return { why: "onlyFor", role: item.needs_role };
  if (item.per_member !== null && (p.held.get(item.id)?.bought ?? 0) >= item.per_member) return { why: "have" };
  // A role for good: Discord's, or the shop's row while a queued grant hasn't reached Discord yet.
  if (item.role_id && !item.duration_ms && (p.roles.includes(item.role_id) || p.shop.some(row => row.role_id === item.role_id))) return { why: "have" };
  // A timed one, on a role they have without a shop row (a boost, staff): its end would take their role away.
  if (item.role_id && item.duration_ms && p.roles.includes(item.role_id) && !p.shop.some(row => row.role_id === item.role_id)) {
    return { why: "timed", role: item.role_id, name: item.role_name };
  }
  if (p.w.balance < item.price) return { why: "short", need: item.price - p.w.balance };
  return null;
}

/** A reason in the card's words. */
function whyWords(h: Here, no: WhyNot | null): string {
  switch (no?.why) {
    case undefined: return "";
    case "frozen": return "Staff froze your coins, so you can't buy.";
    case "gone": return "Its role is gone. Staff have been told.";
    case "powers": return "Its role has staff powers, so it can't be bought until staff change the item. They have been told.";
    case "staffRole": return "Its role is one of the bot's staff roles, so it can't be bought until staff change the item. They have been told.";
    case "above": return "Its role is above your own highest role, and you have staff powers, so you can't buy it.";
    case "soldOut": return "Sold out.";
    case "onlyFor": return `Only for <@&${no.role}>.`;
    case "have": return "You have this.";
    case "timed": return `You already have ${roleName(no.role, no.name)}, so a timed one would take it away at the end.`;
    case "short": return `You need ${money(h, no.need)} more.`;
  }
}

/** Why `item` can't be bought now ("" when it can). */
const whyNot = (h: Here, item: Item, p: Shopper) => whyWords(h, whyNotBuy(item, p));

/** What an item is, in one line: its role, its description, its stock. */
export function about(item: Item): string {
  const role = item.role_id && `Gives ${roleName(item.role_id, item.role_name)}${item.duration_ms ? ` for ${inWords(item.duration_ms)}` : ""}.`;
  return [role, noPing(item.description), item.stock !== null && item.stock > 0 && `${item.stock} left.`].filter(Boolean).join(" ");
}

/** A page of the private shop (from 0), with a notice on top (why a buy didn't go). */
export async function shopCard(h: Here, user: string, page: number, notice = ""): Promise<LayoutMessage> {
  await ensureSeeded(h);
  const items = await listItems(h.ctx, h.guild);
  if (!items.length) return box([lines("## 🛒 Shop", notice, `The shop is empty for now. Staff can fill it with ${cmd(h, "manage")}.`)]);
  const pages = Math.ceil(items.length / PER_PAGE), at = Math.min(Math.max(0, page), pages - 1);
  const shown = items.slice(at * PER_PAGE, (at + 1) * PER_PAGE);
  const p = await shopper(h, user, shown);
  return box([
    lines("## 🛒 Shop", notice, `You have ${money(h, p.w.balance)}.`),
    ...shown.map(item => {
      const why = whyNot(h, item, p);
      return beside([`**${safe(item.name)}** · ${money(h, item.price)}`, [about(item), why].filter(Boolean).join(" ") || "…"], button(`buy:${item.id}`, "Buy", "primary", { disabled: !!why }));
    }),
    pages > 1 && buttons(button(`shop:${at - 1}`, "◀", "secondary", { disabled: at === 0 }), button("shop:at", `${at + 1} / ${pages}`, "secondary", { disabled: true }), button(`shop:${at + 1}:next`, "▶", "secondary", { disabled: at >= pages - 1 })),
    "-# Buying asks you to confirm first.",
  ]);
}

/** Buy: the same private message becomes a confirm, for the price seen now. */
export async function buyClick(h: Here, user: string, itemId: number): Promise<LayoutMessage> {
  const item = await getItem(h.ctx, h.guild, itemId);
  if (!item || item.deleted || item.hidden) return shopCard(h, user, 0, "That item isn't in the shop any more.");
  const p = await shopper(h, user, [item]);
  const why = whyNot(h, item, p);
  if (why) return shopCard(h, user, 0, why);
  const id = await addPending(h.ctx, h.guild, user, "buy", { item: item.id, price: item.price });
  const had = item.duration_ms ? p.shop.find(row => row.role_id === item.role_id && row.expires_at) : undefined;
  return box([
    `**Buy ${safe(item.name)} for ${money(h, item.price)}?** You'll have ${money(h, p.w.balance - item.price)} left.${had ? ` You already have ${roleName(had.role_id, item.role_name)} until ${timestamp(had.expires_at!, "f")}, so this adds ${inWords(item.duration_ms!)}.` : ""}`,
    buttons(button(`ok:${id}`, `Buy for ${money(h, item.price)}`, "success"), button(`no:${id}`, "Back")),
  ]);
}

/** A role Discord refused to give (permissions, role order): the purchase is undone. */
class RoleRefused extends Error {}

/** How long a role Discord refused to give or take back is answered from its mark, without asking Discord again. */
export const REFUSED_MS = 10 * 60_000;
const refusedKey = (guild: string, role: string) => `economy:refused:${guild}:${role}`;

/**
 * Whether Discord refused to give `role`, or to take it back, in this server in the last 10 minutes (the mark buyItem,
 * roleJob and takeBack set, in kv under `economy:refused:<guild>:<role>`, the time it refused): a buy of an item with
 * that role is then answered as that refusal was, before any charge and without asking Discord, so several members
 * pressing Buy ask Discord once. The mark only runs out.
 */
export async function refusedLately(h: Here, role: string): Promise<boolean> {
  const at = await h.ctx.kv.get<number>(refusedKey(h.guild, role));
  return typeof at === "number" && h.now - at < REFUSED_MS;
}

/** refusedLately for a timer, the queue or the sweep, which have no Here: the mark, judged by the clock now. */
async function markedLately(ctx: Ctx, guild: string, role: string): Promise<boolean> {
  const at = await ctx.kv.get<number>(refusedKey(guild, role));
  return typeof at === "number" && Date.now() - at < REFUSED_MS;
}

/** What a purchase did: bought (the role's end, whether a queued grant still has to give it), or why not. */
export type Bought =
  | { ok: true; item: Item; left: number; until: number | null; onItsWay: boolean }
  | { ok: false; why: "missing" } | { ok: false; why: "price"; price: number } | { ok: false; why: "role"; item: Item }
  | { ok: false; why: "cannot"; no: WhyNot; balance: number };

/**
 * Buy `seen.item` for `user` at the price they saw: checked again as it is now, charged only that price, then the role.
 * The card's confirm and the page's Buy both buy through this. `p`: what the page already read of them for this item
 * (shopper), so nothing is read twice. A role Discord refuses undoes the charge, the stock and the item together, and
 * is marked (refusedLately): for 10 minutes, a buy of an item with that role gets the same answer before anything is
 * read or charged. The mark only runs out: nothing clears it sooner, not even staff setting the item's role again.
 */
export async function buyItem(h: Here, user: { id: string; name: string }, seen: { item: number; price: number }, p?: Shopper): Promise<Bought> {
  const item = await getItem(h.ctx, h.guild, seen.item);
  if (!item || item.deleted || item.hidden) return { ok: false, why: "missing" };
  if (item.price !== seen.price) return { ok: false, why: "price", price: item.price };
  if (item.role_id && await refusedLately(h, item.role_id)) return { ok: false, why: "role", item };
  const them = p ?? await shopper(h, user.id, [item]);
  const no = whyNotBuy(item, them);
  if (no) return { ok: false, why: "cannot", no, balance: them.w.balance };
  let given: { until: number | null; onItsWay: boolean };
  try {
    // In a savepoint: a role Discord refuses undoes the charge, the stock and the item together.
    given = await h.ctx.sql.transaction(async () => {
      if (!(await spend(h, user.id, item.price, item.id))) throw new Error("the balance changed after it was checked");
      await h.ctx.sql.exec("update economy_items set sold = sold + 1, stock = stock - 1 where guild_id = ? and id = ?", h.guild, item.id);
      await h.ctx.sql.exec(
        "insert into economy_inventory (guild_id, user_id, item_id, qty, bought) values (?, ?, ?, ?, 1) on conflict (guild_id, user_id, item_id) do update set qty = qty + excluded.qty, bought = bought + 1",
        h.guild, user.id, item.id, item.role_id ? 0 : 1);
      return item.role_id ? giveShopRole(h, user.id, item, them.shop.find(row => row.role_id === item.role_id)) : { until: null, onItsWay: false };
    });
  } catch (error) {
    if (!(error instanceof RoleRefused)) throw error;
    // A buyer who left mid-press (or a role deleted under it) says nothing about the role order: no mark, no problem.
    if (!gone(error.message)) {
      await h.core.problem(h.guild, "shop-roles", `I can't give ${roleName(item.role_id!, item.role_name)}. My role must be above it, and I need Manage Roles.`);
      await h.ctx.kv.set(refusedKey(h.guild, item.role_id!), h.now);
    }
    return { ok: false, why: "role", item };
  }
  await log(h, `🛒 ${safe(user.name)} bought ${safe(item.name)} for ${money(h, item.price)}.`);
  return { ok: true, item, left: them.w.balance - item.price, ...given };
}

/** The confirm's Buy: buyItem, in the card's words. */
export async function buyConfirmed(h: Here, event: InteractionEvent, seen: { item: number; price: number }): Promise<LayoutMessage> {
  const user = event.user.id;
  const done = await buyItem(h, event.user, seen);
  if (!done.ok) {
    if (done.why === "missing") return shopCard(h, user, 0, "That item isn't in the shop any more.");
    if (done.why === "price") return shopCard(h, user, 0, `The price changed to ${money(h, done.price)}. Press Buy again to pay that.`);
    if (done.why === "role") return box([`I couldn't give you ${roleName(done.item.role_id!, done.item.role_name)}, so you weren't charged. Staff have been told.`]);
    const said = done.no.why === "soldOut" ? "Someone bought the last one." : done.no.why === "short" ? `You have ${money(h, done.balance)} now, which isn't enough.` : whyWords(h, done.no);
    return shopCard(h, user, 0, said);
  }
  const { item } = done;
  const role = item.role_id ? ` You have ${roleName(item.role_id, item.role_name)}${done.until ? ` until ${timestamp(done.until, "f")}` : ""}.` : "";
  return box([
    `✅ You bought **${safe(item.name)}**.${role} You have ${money(h, done.left)} left.${done.onItsWay ? " Your role is on its way. It can take a minute." : ""}`,
    item.reply && noPing(item.reply),
  ]);
}

/** The member or role isn't there any more: nothing to give or take. */
const gone = (said: string) => /isn't a member|unknown (member|role)/i.test(said);

/** The shop's row for a role goes (the role was given, or it is gone). */
const dropRole = (ctx: Ctx, guild: string, user: string, role: string) =>
  ctx.sql.exec("delete from economy_roles where guild_id = ? and user_id = ? and role_id = ?", guild, user, role);

/** The log line of a member's last purchase of an item (0 when there is none). */
async function lastBought(ctx: Ctx, guild: string, user: string, item: number): Promise<number> {
  const [row] = await ctx.sql.query<{ id: number }>("select id from economy_log where guild_id = ? and user_id = ? and item_id = ? and kind = 'bought' order by id desc limit 1", guild, user, item);
  return row?.id ?? 0;
}

/** Whether the shop's row for a role still runs (for good, or to a time ahead): the role is theirs to keep. */
async function stillHeld(ctx: Ctx, guild: string, user: string, role: string): Promise<boolean> {
  const [row] = await ctx.sql.query<{ expires_at: number | null }>("select expires_at from economy_roles where guild_id = ? and user_id = ? and role_id = ?", guild, user, role);
  return !!row && (row.expires_at === null || row.expires_at > Date.now());
}

/** A shop role, kept in economy_roles (with its end, and a timer, for a timed one), then given. */
async function giveShopRole(h: Here, user: string, item: Item, had: ShopRole | undefined): Promise<{ until: number | null; onItsWay: boolean }> {
  const role = item.role_id!;
  const until = item.duration_ms ? Math.max(h.now, had?.expires_at ?? 0) + item.duration_ms : null;
  await h.ctx.sql.exec(
    "insert into economy_roles (guild_id, user_id, role_id, item_id, expires_at) values (?, ?, ?, ?, ?) on conflict (guild_id, user_id, role_id) do update set item_id = excluded.item_id, expires_at = excluded.expires_at",
    h.guild, user, role, item.id, until);
  if (until) await h.core.timers.set({ guild: h.guild, kind: "role", key: `${user}:${role}`, when: new Date(until), data: { user, role } });
  try {
    // Always given, bought again or not: Discord is what says who has a role (a member back from a leave has none, and
    // staff may have taken it), and adding a role they already have changes nothing. The row above is the shop's own
    // record: how long it runs, and what a take-back leaves alone.
    await h.ctx.discord.addRole(h.guild, user, role, { reason: `Economy: bought ${item.name}` });
    return { until, onItsWay: false };
  } catch (error) {
    if (!isBusy(error)) throw new RoleRefused(errorText(error));
    // The queue gives it later. The job carries this purchase's log line, so a grant that never arrives can give back
    // every purchase of it since, a rebuy made while it waited included.
    const from = await lastBought(h.ctx, h.guild, user, item.id);
    await h.core.queue.add(h.guild, "role", [{ user, role, add: true, item: item.id, from }], "moderation");
    return { until, onItsWay: true };
  }
}

/**
 * Staff are told a shop role can't be taken back: by the refusal itself, and while the role is marked only when
 * /settings shows no shop-roles problem, so a reset's take-backs of one role write it once.
 */
async function cantTakeBack(core: EconomyCore, guild: string, role: string, refusedNow: boolean): Promise<void> {
  if (!refusedNow && (await core.problems(guild)).some(problem => problem.purpose === "shop-roles")) return;
  await core.problem(guild, "shop-roles", `I can't take back <@&${role}>. My role must be above it, and I need Manage Roles.`);
}

/**
 * One take-back of a shop role, safe to run twice. Taken, or nothing to take (a member who left, a role that's gone):
 * its row goes. Discord saying wait throws, for the caller to queue it or the queue to try again. Anything else Discord
 * says is final at once, never retried: the role is marked as a refused grant marks it (the same key and time), staff
 * see the problem, and the row stays (the sweep tries it again later). While the role is marked, Discord isn't asked:
 * a reset's take-backs of one refused role ask Discord once.
 */
async function takeBack(ctx: Ctx, core: EconomyCore, guild: string, user: string, role: string): Promise<void> {
  if (await markedLately(ctx, guild, role)) return cantTakeBack(core, guild, role, false);
  try {
    await ctx.discord.removeRole(guild, user, role, { reason: "Economy: shop role ended" });
  } catch (error) {
    if (isBusy(error)) throw error;
    if (!gone(errorText(error))) {
      await ctx.kv.set(refusedKey(guild, role), Date.now());
      return cantTakeBack(core, guild, role, true);
    }
  }
  await dropRole(ctx, guild, user, role);
}

/** Take a shop role now (its end came, or the sweep found it late): takeBack, and if Discord says wait, the queue's (roleJob). */
export async function takeShopRole(ctx: Ctx, core: EconomyCore, guild: string, user: string, role: string): Promise<void> {
  try {
    await takeBack(ctx, core, guild, user, role);
  } catch (error) {
    if (!isBusy(error)) throw error;
    await core.queue.add(guild, "role", [{ user, role, add: false }], "moderation");
  }
}

/** A timed shop role's end: safe to run twice (a role already gone is done). */
export async function roleTimer(timer: Timer, ctx: Ctx, core: EconomyCore): Promise<void> {
  const { user, role } = timer.data as { user: string; role: string };
  const [row] = await ctx.sql.query<{ expires_at: number | null }>("select expires_at from economy_roles where guild_id = ? and user_id = ? and role_id = ?", timer.guild, user, role);
  if (!row || row.expires_at === null) return;
  if (row.expires_at > timer.due + 60_000) return void (await core.timers.set({ guild: timer.guild, kind: "role", key: timer.key, when: new Date(row.expires_at), data: timer.data }));
  await takeShopRole(ctx, core, timer.guild, user, role);
}

/**
 * A grant the queue gave up on: every purchase of the item since this job's own (a rebuy made while the grant waited,
 * too) comes back, with the stock and the item, as the in-event refusal does. A refund line cancels the purchase before
 * it, so a second job for the same grant gives back nothing twice.
 */
async function undoGrant(h: Here, user: string, item: number, from: number): Promise<void> {
  const lines = await h.ctx.sql.query<{ kind: string; delta: number }>(
    "select kind, delta from economy_log where guild_id = ? and user_id = ? and item_id = ? and id >= ? and kind in ('bought', 'refund') order by id",
    h.guild, user, item, from);
  const owed: number[] = [];
  for (const line of lines) {
    if (line.kind === "bought") owed.push(-line.delta);
    else if (owed.length) owed.shift();
  }
  if (!owed.length) return;
  for (const amount of owed) await refund(h, user, amount, item);
  await h.ctx.sql.exec("update economy_items set sold = max(0, sold - ?), stock = case when stock is null then null else stock + ? end where guild_id = ? and id = ?",
    owed.length, owed.length, h.guild, item);
  await h.ctx.sql.exec("update economy_inventory set bought = max(0, bought - ?) where guild_id = ? and user_id = ? and item_id = ?", owed.length, h.guild, user, item);
  await h.ctx.sql.exec("delete from economy_inventory where guild_id = ? and user_id = ? and item_id = ? and qty <= 0 and bought <= 0", h.guild, user, item);
}

/**
 * A queued role change (a grant that hit the rate limit, a take-back). Each is tried once, Discord's wait aside: a
 * take-back is takeBack, and a grant Discord refuses is final on that try, as a take-back's refusal is (a marked role
 * isn't tried at all). A grant that never goes is given back.
 */
export async function roleJob(job: Job, ctx: Ctx, core: EconomyCore): Promise<void> {
  const change = job.data as { user: string; role: string; add: boolean; item?: number; from?: number };
  if (!change.add) {
    // A take-back that waited while they bought the role again: their row runs on, so it is left alone.
    if (await stillHeld(ctx, job.guild, change.user, change.role)) return;
    // Busy throws, and the queue tries again without counting a try; any other answer is final.
    return takeBack(ctx, core, job.guild, change.user, change.role);
  }
  // A role Discord refused lately (the mark) isn't asked for again: the grant ends as refused, as below.
  const refusedNow = await markedLately(ctx, job.guild, change.role);
  try {
    if (refusedNow) throw new RoleRefused("refused lately");
    await ctx.discord.addRole(job.guild, change.user, change.role, { reason: "Economy: bought in the shop" });
  } catch (error) {
    // Busy waits: the queue tries again without counting a try.
    if (!refusedNow && isBusy(error)) throw error;
    // Anything else is final on this try, as a take-back's refusal is: throwing for a retry would undo the mark with the
    // job's other writes. A refusal that isn't about the member marks the role, so no other queued grant of it and no
    // buy asks Discord for 10 minutes. A member who left, or a role that is gone, is nothing to mark.
    const none = gone(errorText(error));
    if (!none && !refusedNow) await ctx.kv.set(refusedKey(job.guild, change.role), Date.now());
    // A grant that never went: every purchase of it comes back, and the report says why. A job from before the purchase
    // line was kept with it gives back its last purchase.
    if (change.item) await undoGrant(await here(ctx, core, job.guild), change.user, change.item, change.from || (await lastBought(ctx, job.guild, change.user, change.item)));
    await dropRole(ctx, job.guild, change.user, change.role);
    if (!none) await core.problem(job.guild, "shop-roles", `I can't give <@&${change.role}>. My role must be above it, and I need Manage Roles.`);
  }
}

/** Starter shop: the VIP ⭐ role and the starter items. What to tell staff. */
export async function starterShop(h: Here, by: string): Promise<string> {
  if (h.s.starterUsed) return "Starter shop was used already.";
  let role: string;
  try {
    role = (await h.ctx.discord.createRole({ guild: h.guild, name: STARTER_ROLE.name, color: STARTER_ROLE.color, permissions: [] })).id;
  } catch (error) {
    return `I couldn't make the ${STARTER_ROLE.name} role: ${errorText(error)}`;
  }
  const added: string[] = [];
  for (const spec of STARTER_ITEMS) {
    if (spec.request && !h.s.requestChannel && !h.s.logChannel) continue;
    await addItem(h, { ...spec, ...(spec.role ? { roleId: role, roleName: STARTER_ROLE.name } : {}), durationMs: spec.days ? spec.days * 86_400_000 : null }, by);
    added.push(spec.name);
  }
  await h.core.setSetting(h.guild, "starterUsed", true);
  h.s.starterUsed = true;
  return `Added ${added.join(" and ")} to the shop, and made the ${STARTER_ROLE.name} role.`;
}

/** The posted shop button: a public card that lists no items, so it never goes out of date. */
export const SHOP_POST = box(["## 🛒 Shop\nSpend your coins on roles and perks.", buttons(button("shop", "Open the shop", "primary"))], false);
