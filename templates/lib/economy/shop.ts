// The shop: what's in it on day one (DEFAULT_ITEMS) and with Starter shop (STARTER_ITEMS), the real-money check on
// every new item, the private shop card, and buying: the confirm, the charge, and the role. A role item gives its role
// at once (timed ones end by a timer, and buying again adds time); a request item is kept until used (items.ts); any
// other item is a collectible, shown on the balance card. Categories, sales and selling back go here too.
import type { Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { errorText, roleMention, timestamp, type Job, type Timer } from "../core/index.ts";
import { IN_GAME_ITEMS_OK } from "./config.ts";
import { book, refund, spend, type Book } from "./ledger.ts";
import { beside, box, button, buttons, cmd, inWords, log, money, noPing, safe } from "./format.ts";
import type { EconomyCore, Values } from "./settings.ts";
import { addPending, getItem, inventory, listItems, nextIds, shopRoles, wallet, type Held, type Item, type ShopRole, type Wallet } from "./store.ts";

/** An item as written in code: `role` gives the starter role, `days` how long, `request` makes it a request item. */
export interface ItemSpec { name: string; price: number; description: string; perMember?: number; role?: boolean; days?: number; request?: boolean }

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
  criteria: { false: IN_GAME_ITEMS_OK ? "Roles, perks and fun things in this server, and items inside a game the server plays." : "Roles, perks and fun things in this server." },
} as const;

/** Whether an item's name or description is about real money (Principle 1: coins are for fun). */
export async function realMoney(ctx: Ctx, name: string, description: string): Promise<boolean> {
  const text = `${name}\n${description}`;
  try {
    const { answers } = await ctx.decide({ state: text, questions: { money: REAL_MONEY } });
    return answers.money.noul > REAL_MONEY_LINE;
  } catch {
    return REAL_MONEY_WORDS.test(text);
  }
}

/** A new item; `by` is who added it ("" for the defaults). */
export async function addItem(ctx: Ctx, guild: string, spec: ItemSpec & { roleId?: string | null; durationMs?: number | null; stock?: number | null; needsRole?: string | null; reply?: string }, by: string): Promise<number> {
  const id = await nextIds(ctx, guild, "item");
  await ctx.sql.exec(
    "insert into economy_items (guild_id, id, name, description, price, role_id, duration_ms, stock, per_member, needs_role, tell_staff, reply, created_by, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    guild, id, spec.name, spec.description, spec.price, spec.roleId ?? null, spec.durationMs ?? null, spec.stock ?? null, spec.perMember ?? null,
    spec.needsRole ?? null, spec.request ? 1 : 0, spec.reply ?? "", by, Date.now());
  return id;
}

/** The default items, once per server (staff who delete them don't see them come back). */
export async function ensureSeeded(ctx: Ctx, core: EconomyCore, guild: string, s: Values): Promise<void> {
  if (s.seeded) return;
  for (const spec of DEFAULT_ITEMS) await addItem(ctx, guild, spec, "");
  await core.setSetting(guild, "seeded", true);
}

/** What one member can and can't buy: their wallet, what they hold, their roles (when an item needs them), gone roles. */
interface Shopper { s: Values; w: Wallet; held: Map<number, Held>; roles: string[]; gone: Set<string>; shop: ShopRole[] }

async function shopper(ctx: Ctx, core: EconomyCore, guild: string, user: string, items: readonly Item[]): Promise<Shopper> {
  const s = await core.settings(guild);
  const held = new Map((await inventory(ctx, guild, user)).map(row => [row.item_id, row]));
  const needsRoles = items.some(item => item.needs_role || (item.role_id && !item.duration_ms));
  const roles = needsRoles ? (await core.member(guild, user))?.roles ?? [] : [];
  const gone = new Set<string>();
  if (items.some(item => item.role_id)) {
    const known = new Set((await ctx.discord.listRoles(guild)).map(role => role.id));
    for (const item of items) if (item.role_id && !known.has(item.role_id)) gone.add(item.role_id);
    for (const role of gone) await core.problem(guild, "shop-roles", `${roleMention(role)} was deleted, so its item can't be bought. Change or delete the item with ${cmd("manage")}.`);
  }
  return { s, w: await wallet(ctx, guild, user), held, roles, gone, shop: await shopRoles(ctx, guild, user) };
}

/** Why `item` can't be bought now ("" when it can). */
function whyNot(item: Item, p: Shopper): string {
  if (item.role_id && p.gone.has(item.role_id)) return "Its role is gone. Staff have been told.";
  if (item.stock !== null && item.stock <= 0) return "Sold out.";
  if (item.needs_role && !p.roles.includes(item.needs_role)) return `Only for ${roleMention(item.needs_role)}.`;
  if (item.per_member !== null && (p.held.get(item.id)?.bought ?? 0) >= item.per_member) return "You have this.";
  if (item.role_id && !item.duration_ms && p.roles.includes(item.role_id)) return "You have this.";
  if (p.w.balance < item.price) return `You need ${money(p.s, item.price - p.w.balance)} more.`;
  return "";
}

/** What an item is, in one line: its role, its description, its stock. */
export function about(item: Item): string {
  const role = item.role_id ? `Gives ${roleMention(item.role_id)}${item.duration_ms ? ` for ${inWords(item.duration_ms)}` : ""}.` : "";
  return [role, noPing(item.description), item.stock !== null && item.stock > 0 ? `${item.stock} left.` : ""].filter(Boolean).join(" ");
}

/** A page of the private shop (from 0), with a notice on top (why a buy didn't go). */
export async function shopCard(ctx: Ctx, core: EconomyCore, guild: string, user: string, page: number, notice = ""): Promise<LayoutMessage> {
  await ensureSeeded(ctx, core, guild, await core.settings(guild));
  const items = await listItems(ctx, guild);
  const pages = Math.max(1, Math.ceil(items.length / PER_PAGE));
  const at = Math.min(Math.max(0, page), pages - 1);
  if (!items.length) return box([["## 🛒 Shop", notice, `The shop is empty for now. Staff can fill it with ${cmd("manage")}.`].filter(Boolean).join("\n")]);
  const shown = items.slice(at * PER_PAGE, (at + 1) * PER_PAGE);
  const p = await shopper(ctx, core, guild, user, shown);
  return box([
    ["## 🛒 Shop", notice, `You have ${money(p.s, p.w.balance)}.`].filter(Boolean).join("\n"),
    ...shown.map(item => {
      const why = whyNot(item, p);
      return beside([`**${safe(item.name)}** · ${money(p.s, item.price)}`, [about(item), why].filter(Boolean).join(" ") || "…"], button(`buy:${item.id}`, "Buy", "primary", { disabled: !!why }));
    }),
    pages > 1 ? buttons(button(`shop:${at - 1}`, "◀", "secondary", { disabled: at === 0 }), button("shop:at", `${at + 1} / ${pages}`, "secondary", { disabled: true }), button(`shop:${at + 1}:next`, "▶", "secondary", { disabled: at >= pages - 1 })) : null,
    "-# Buying asks you to confirm first.",
  ]);
}

/** Buy: the same private message becomes a confirm, for the price seen now. */
export async function buyClick(ctx: Ctx, core: EconomyCore, guild: string, user: string, itemId: number): Promise<LayoutMessage> {
  const item = await getItem(ctx, guild, itemId);
  if (!item || item.deleted || item.hidden) return shopCard(ctx, core, guild, user, 0, "That item isn't in the shop any more.");
  const p = await shopper(ctx, core, guild, user, [item]);
  const why = p.w.frozen ? "Staff froze your coins, so you can't buy." : whyNot(item, p);
  if (why) return shopCard(ctx, core, guild, user, 0, why);
  const id = await addPending(ctx, guild, user, "buy", { item: item.id, price: item.price });
  const had = item.role_id && item.duration_ms ? p.shop.find(row => row.role_id === item.role_id && row.expires_at) : undefined;
  const adds = had ? ` You already have ${roleMention(item.role_id!)} until ${timestamp(had.expires_at!, "f")}, so this adds ${inWords(item.duration_ms!)}.` : "";
  return box([
    `**Buy ${safe(item.name)} for ${money(p.s, item.price)}?** You'll have ${money(p.s, p.w.balance - item.price)} left.${adds}`,
    buttons(button(`ok:${id}`, `Buy for ${money(p.s, item.price)}`, "success"), button(`no:${id}`, "Back")),
  ]);
}

/** A role Discord refused to give (permissions, role order): the purchase is undone. */
class RoleRefused extends Error {}

/** The confirm's Buy: checked again as it is now, charged only the price they saw, then the role. */
export async function buyConfirmed(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, seen: { item: number; price: number }): Promise<LayoutMessage> {
  const user = event.user.id;
  const item = await getItem(ctx, guild, seen.item);
  if (!item || item.deleted || item.hidden) return shopCard(ctx, core, guild, user, 0, "That item isn't in the shop any more.");
  if (item.price !== seen.price) return shopCard(ctx, core, guild, user, 0, `The price changed to ${money(await core.settings(guild), item.price)}. Press Buy again to pay that.`);
  const p = await shopper(ctx, core, guild, user, [item]);
  let why = p.w.frozen ? "Staff froze your coins, so you can't buy." : whyNot(item, p);
  if (why === "Sold out.") why = "Someone bought the last one.";
  if (why.startsWith("You need")) why = `You have ${money(p.s, p.w.balance)} now, which isn't enough.`;
  if (why) return shopCard(ctx, core, guild, user, 0, why);
  const b = await book(ctx, core, guild);
  let given: { until: number | null; onItsWay: boolean };
  try {
    // In a savepoint: a role Discord refuses undoes the charge, the stock and the item together.
    given = await ctx.sql.transaction(async () => {
      if (!(await spend(b, user, item.price, item.id))) throw new Error("the balance changed after it was checked");
      await ctx.sql.exec("update economy_items set sold = sold + 1, stock = stock - 1 where guild_id = ? and id = ?", guild, item.id);
      await ctx.sql.exec(
        "insert into economy_inventory (guild_id, user_id, item_id, qty, bought) values (?, ?, ?, ?, 1) on conflict (guild_id, user_id, item_id) do update set qty = qty + excluded.qty, bought = bought + 1",
        guild, user, item.id, item.role_id ? 0 : 1);
      return item.role_id ? giveShopRole(ctx, core, b, user, item, p.shop.find(row => row.role_id === item.role_id)) : { until: null, onItsWay: false };
    });
  } catch (error) {
    if (!(error instanceof RoleRefused)) throw error;
    await core.problem(guild, "shop-roles", `I can't give ${roleMention(item.role_id!)}. My role must be above it, and I need Manage Roles.`);
    return box([`I couldn't give you ${roleMention(item.role_id!)}, so you weren't charged. Staff have been told.`]);
  }
  await log(core, p.s, guild, `🛒 ${safe(event.user.name)} bought ${safe(item.name)} for ${money(p.s, item.price)}.`);
  const role = item.role_id ? ` You have ${roleMention(item.role_id)}${given.until ? ` until ${timestamp(given.until, "f")}` : ""}.` : "";
  return box([
    `✅ You bought **${safe(item.name)}**.${role} You have ${money(p.s, p.w.balance - item.price)} left.${given.onItsWay ? " Your role is on its way. It can take a minute." : ""}`,
    item.reply ? noPing(item.reply) : null,
  ]);
}

/** Discord's "wait": a rate limit, camel's cap, a backlog. */
const busy = (said: string) => /slow down|rate.?limit|try it again later/i.test(said);
/** The member or role isn't there any more: nothing to give or take. */
const gone = (said: string) => /isn't a member|unknown (member|role)/i.test(said);

/** A shop role, kept in economy_roles (with its end, and a timer, for a timed one), then given. */
async function giveShopRole(ctx: Ctx, core: EconomyCore, b: Book, user: string, item: Item, had: ShopRole | undefined): Promise<{ until: number | null; onItsWay: boolean }> {
  const role = item.role_id!;
  const until = item.duration_ms ? Math.max(b.now, had?.expires_at ?? 0) + item.duration_ms : null;
  await ctx.sql.exec(
    "insert into economy_roles (guild_id, user_id, role_id, item_id, expires_at) values (?, ?, ?, ?, ?) on conflict (guild_id, user_id, role_id) do update set item_id = excluded.item_id, expires_at = excluded.expires_at",
    b.guild, user, role, item.id, until);
  if (until) await core.timers.set({ guild: b.guild, kind: "role", key: `${user}:${role}`, when: new Date(until), data: { user, role } });
  if (had?.expires_at) return { until, onItsWay: false };
  try {
    await ctx.discord.addRole(b.guild, user, role, { reason: `Economy: bought ${item.name}` });
  } catch (error) {
    const said = errorText(error);
    if (!busy(said)) throw new RoleRefused(said);
    await core.queue.add(b.guild, "role", [{ user, role, add: true, item: item.id, price: item.price }], "moderation");
    return { until, onItsWay: true };
  }
  return { until, onItsWay: false };
}

type RoleChange = { user: string; role: string; add: boolean; item?: number; price?: number };

/** Take a shop role now; if Discord says wait or no, the queue tries again (roleJob). */
export async function takeShopRole(ctx: Ctx, core: EconomyCore, guild: string, user: string, role: string): Promise<void> {
  try {
    await ctx.discord.removeRole(guild, user, role, { reason: "Economy: shop role ended" });
  } catch (error) {
    if (!gone(errorText(error))) await core.queue.add(guild, "role", [{ user, role, add: false }], "moderation");
  }
}

/** A timed shop role's end: safe to run twice (a role already gone is done). */
export async function roleTimer(timer: Timer, ctx: Ctx, core: EconomyCore): Promise<void> {
  const { user, role } = timer.data as { user: string; role: string };
  const [row] = await ctx.sql.query<{ expires_at: number | null }>("select expires_at from economy_roles where guild_id = ? and user_id = ? and role_id = ?", timer.guild, user, role);
  if (!row || row.expires_at === null) return;
  if (row.expires_at > timer.due + 60_000) return void (await core.timers.set({ guild: timer.guild, kind: "role", key: timer.key, when: new Date(row.expires_at), data: timer.data }));
  await ctx.sql.exec("delete from economy_roles where guild_id = ? and user_id = ? and role_id = ?", timer.guild, user, role);
  await takeShopRole(ctx, core, timer.guild, user, role);
}

/** A queued role change (a grant that hit the rate limit, a take-back). Three tries; a grant that never goes is refunded. */
export async function roleJob(job: Job, ctx: Ctx, core: EconomyCore): Promise<void> {
  const change = job.data as RoleChange;
  try {
    if (change.add) await ctx.discord.addRole(job.guild, change.user, change.role, { reason: "Economy: bought in the shop" });
    else await ctx.discord.removeRole(job.guild, change.user, change.role, { reason: "Economy: shop role ended" });
  } catch (error) {
    const said = errorText(error);
    if (gone(said)) return;
    if (busy(said) || job.tries < 2) throw error;
    if (change.add && change.item && change.price) {
      await refund(await book(ctx, core, job.guild), change.user, change.price, change.item);
      await ctx.sql.exec("delete from economy_roles where guild_id = ? and user_id = ? and role_id = ?", job.guild, change.user, change.role);
    }
    await core.problem(job.guild, "shop-roles", `I can't ${change.add ? "give" : "take back"} ${roleMention(change.role)}. My role must be above it, and I need Manage Roles.`);
  }
}

/** Starter shop: the VIP ⭐ role and the starter items. What to tell staff. */
export async function starterShop(ctx: Ctx, core: EconomyCore, guild: string, by: string): Promise<string> {
  const s = await core.settings(guild);
  if (s.starterUsed) return "Starter shop was used already.";
  let role: string;
  try {
    role = (await ctx.discord.createRole({ guild, name: STARTER_ROLE.name, color: STARTER_ROLE.color, permissions: [] })).id;
  } catch (error) {
    return `I couldn't make the ${STARTER_ROLE.name} role: ${errorText(error)}`;
  }
  const added: string[] = [];
  for (const spec of STARTER_ITEMS) {
    if (spec.request && !s.requestChannel && !s.logChannel) continue;
    await addItem(ctx, guild, { ...spec, roleId: spec.role ? role : null, durationMs: spec.days ? spec.days * 86_400_000 : null }, by);
    added.push(spec.name);
  }
  await core.setSetting(guild, "starterUsed", true);
  return `Added ${added.join(" and ")} to the shop, and made the ${roleMention(role)} role.`;
}

/** The posted shop button: a public card that lists no items, so it never goes out of date. */
export const SHOP_POST = box(["## 🛒 Shop\nSpend your coins on roles and perks.", buttons(button("shop", "Open the shop", "primary"))], false);
