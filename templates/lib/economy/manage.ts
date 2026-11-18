// `/coins manage`: the staff card (Manage Server, private) with the shop's items, jobs, role pay, the coin boost, the
// posted shop button, export and reset. Every button edits the private card in place: it is on a private reply to a
// Manage Server command (as leveling's reset button is), so no other check is needed. A form can't start with an
// item's values, so the card above it shows them; empty fields keep them, and `none` clears one.
// The bot has 25 forms in all, and the commonest all-in-one (core's two, moderation's eight, welcome's five, tickets'
// eight) leaves room for two: an item's role, stock and limits are pickers on its own page, and role pay and boosts
// are picked from short lists instead of typed. The item's words and a job's are the two forms.
import type { InteractionEvent, LayoutMessage, Modal } from "camel-bots";
import { channelMention, fitText, plural, timestamp } from "../core/index.ts";
import { REQUEST_TICKET_TYPE } from "./items.ts";
import { resetConfirm } from "./admin.ts";
import { addItem, about, ensureSeeded, realMoney, REAL_MONEY_TEXT, SHOP_POST, starterShop } from "./shop.ts";
import { MAX_JOBS, writeLines } from "./work.ts";
import { beside, box, button, buttons, cmd, DAY, inWords, lines, log, money, noPing, picker, reread, roleName, safe, select, staffPowers, type Here } from "./format.ts";
import { boostOn } from "./settings.ts";
import { getItem, listItems, listJobs, listPay, nextIds, type Item, type Job } from "./store.ts";

const CLEARS = "Empty keeps it. none clears it.";
const field = (id: string, label: string, max: number, placeholder = CLEARS, style: "short" | "paragraph" = "short") => ({ id, label, style, required: false, max, placeholder });
const role = (id: string, label: string, required = false) => ({ id, label, type: "roleSelect" as const, required });

/** The staff card's two forms (in the manifest: a form opens only as a button's or select's first answer). */
export const MODALS: Record<string, Modal> = {
  "economy-item": { title: "A shop item", fields: [
    field("name", "Name", 60, "Like VIP for a week"), field("price", "Price", 13, "A whole number of coins"),
    field("description", "Description", 200, CLEARS, "paragraph"), field("reply", "Message after buying or using", 300, CLEARS, "paragraph"),
    field("limit", "Each member can buy", 10, "Empty: no limit. none clears it."),
  ] },
  "economy-job": { title: "A job", fields: [
    field("name", "Name", 40, "Like Police officer. none deletes the job."), role("role", "Needs this role"),
    field("min", "Least pay", 9, "Coins a shift"), field("max", "Most pay", 9, "Coins a shift"),
    field("lines", "What they do", 1000, "One line each. {coins} is the pay. Empty: written for you.", "paragraph"),
  ] },
};

/** The most a boost lasts. */
export const MAX_BOOST_MS = 14 * DAY;

/** The role lengths, stocks, role pays and boosts staff pick from: short lists, because the forms are spent. The page offers the same. */
export const DURATIONS = [
  { label: "For good", value: "none" }, { label: "1 hour", value: String(3_600_000) }, { label: "1 day", value: String(DAY) },
  { label: "3 days", value: String(3 * DAY) }, { label: "1 week", value: String(7 * DAY) }, { label: "2 weeks", value: String(14 * DAY) },
  { label: "30 days", value: String(30 * DAY) }, { label: "90 days", value: String(90 * DAY) }, { label: "A year", value: String(365 * DAY) },
];
export const STOCKS = [{ label: "No limit", value: "none" }, ...[1, 2, 3, 5, 10, 25, 50, 100, 250, 500, 1_000].map(n => ({ label: String(n), value: String(n) }))];
export const PAYS = [0, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000].map(n => ({ label: String(n), value: String(n) }));
export const BOOSTS = [1.5, 2, 3, 4, 5, 10].map(x => ({ label: `${x}×`, value: String(x) }));
export const BOOST_LENGTHS = [{ label: "1 hour", value: String(3_600_000) }, { label: "6 hours", value: String(6 * 3_600_000) }, { label: "12 hours", value: String(12 * 3_600_000) },
  { label: "1 day", value: String(DAY) }, { label: "2 days", value: String(2 * DAY) }, { label: "3 days", value: String(3 * DAY) },
  { label: "1 week", value: String(7 * DAY) }, { label: "2 weeks", value: String(14 * DAY) }];

/** A typed whole number from `min` to `max` (commas allowed), or null. */
const whole = (text: string, min: number, max: number) => {
  const n = Number(text.replace(/[,\s]/g, ""));
  return text.trim() && Number.isInteger(n) && n >= min && n <= max ? n : null;
};
/** A form's text field, trimmed. */
const typed = (event: InteractionEvent, id: string) => (event.fields?.[id] ?? "").trim();
/** A field that keeps `was` when left empty and clears with "none": `undefined` when what was typed doesn't fit. */
function kept<T>(event: InteractionEvent, id: string, was: T | null, read: (text: string) => T | null): T | null | undefined {
  const text = typed(event, id);
  return !text ? was : text.toLowerCase() === "none" ? null : read(text) ?? undefined;
}
/** A form's role pick, with its name (shop roles and role pay are named in words, so they never ping). */
const picked = (event: InteractionEvent, id: string) => {
  const roleId = event.selected?.[id]?.[0];
  return roleId ? { id: roleId, name: event.resolved?.roles?.[roleId]?.name ?? "" } : null;
};
const notice = (text: string) => text && `> ${text}`;

/** One emoji, or one of a server's (`<:taco:123…>`). */
export const EMOJI = /^(<a?:\w{2,32}:\d{17,20}>|(\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3)[\uFE0F\u200D\p{Extended_Pictographic}\p{Emoji_Modifier}]*)$/u;

/** `/coins manage [name] [emoji]`: renames the money first, then the staff card. */
export async function manageCommand(h: Here, name: unknown, emoji: unknown): Promise<LayoutMessage> {
  if (typeof emoji === "string" && !EMOJI.test(emoji.trim())) return box(["That isn't an emoji. Pick one from the emoji list, or one of this server's."]);
  if (typeof name === "string" && (!name.trim() || name.trim().length > 24)) return box(["A name is 1 to 24 characters."]);
  if (typeof name === "string") await h.core.setSetting(h.guild, "currencyName", name.trim());
  if (typeof emoji === "string") await h.core.setSetting(h.guild, "currencyEmoji", emoji.trim());
  if (typeof name !== "string" && typeof emoji !== "string") return staffCard(h);
  const s = await reread(h);
  return staffCard(h, `Your money is now called ${safe(s.currencyName)} ${s.currencyEmoji}.`);
}

export async function staffCard(h: Here, said = ""): Promise<LayoutMessage> {
  await ensureSeeded(h);
  const { s } = h, items = await listItems(h.ctx, h.guild, true), jobs = await listJobs(h.ctx, h.guild), pays = await listPay(h.ctx, h.guild);
  const boosted = boostOn(s, h.now), started = items.some(item => item.created_by);
  return box([
    notice(said),
    lines("## Economy", `Your money is **${safe(s.currencyName)}** ${s.currencyEmoji}. Rename it with \`${cmd(h, "manage")} name: … emoji: …\`.`,
      `The casino is ${s.casino ? "on" : "off"}. ${boosted ? `🔥 ${s.boostX}× coins until ${timestamp(s.boostUntil, "f")}.` : `The coin multiplier is ${s.multiplier}×.`}`),
    !started && lines(
      "> **Get started**",
      `> 1. Name your money. Run \`${cmd(h, "manage")}\` with a name and an emoji, like \`name: tacos\` and \`emoji: 🌮\`.`,
      "> 2. Put roles in the shop. Press **Starter shop** for a ready VIP role, or **Add an item**.",
      "> 3. In `/settings`, pick a log channel so staff see big sends and staff changes. Pick a casino channel too, so games stay in one place."),
    !started && buttons(!s.starterUsed && button("m:starter", "Starter shop", "primary"), button("mi:new:form", "Add an item", "secondary", { modal: "economy-item" })),
    beside(`**Shop** · ${plural(items.length, "item")}`, button("m:items", "Shop items")),
    beside(`**Jobs** · ${jobs.length ? plural(jobs.length, "job") : "Odd jobs only"}`, button("m:jobs", "Jobs")),
    beside(`**Role pay** · ${pays.map(pay => `${roleName(pay.role_id, pay.role_name)} ${money(h, pay.amount)}`).join(", ") || "none"}`, button("m:pay", "Role pay")),
    buttons(button("m:boost", "Coin boost"), boosted && button("m:unboost", "End boost"), button("m:post", "Post the shop here"), button("export:1", "Export"), button("m:reset", "Reset everyone", "danger")),
    "-# Amounts, cooldowns and limits are in /settings.",
  ]);
}

const BACK = button("m:home", "Back");

async function itemsPage(h: Here, said = ""): Promise<LayoutMessage> {
  const items = await listItems(h.ctx, h.guild, true);
  return box([
    lines(notice(said), "## Shop items", ...items.slice(0, 25).map(item => `**${safe(item.name)}** · ${money(h, item.price)}${item.hidden ? " · hidden" : ""}`), !items.length && "None yet."),
    items.length > 0 && select("mi:pick", "Pick an item to change", items.map(item => ({ label: fitText(item.name, 100), value: String(item.id) }))),
    buttons(button("mi:new:form", "Add an item", "primary", { modal: "economy-item" }), !h.s.starterUsed && button("m:starter", "Starter shop"), BACK),
  ]);
}

async function itemCard(h: Here, item: Item, said = ""): Promise<LayoutMessage> {
  const id = item.id;
  return box([
    lines(notice(said), `## ${safe(item.name)}`, about(item) || "A collectible.",
      `**Price** · ${money(h, item.price)}`,
      `**Role** · ${item.role_id ? `${roleName(item.role_id, item.role_name)}, ${item.duration_ms ? `for ${inWords(item.duration_ms)}` : "for good"}` : "none"}`,
      `**Stock** · ${item.stock === null ? "no limit" : `${item.stock} left`}, ${item.sold} sold`,
      `**Each member can buy** · ${item.per_member ?? "no limit"} · **Only for** · ${item.needs_role ? `<@&${item.needs_role}>` : "anyone"}`,
      `**Tells staff when used** · ${item.tell_staff ? "yes" : "no"} · **Message after buying or using** · ${item.reply ? noPing(item.reply) : "none"}`),
    buttons(button(`mi:${id}:form`, "Change", "primary", { modal: "economy-item" }), button(`mi:${id}:more`, "Role and stock"),
      button(`mi:${id}:${item.hidden ? "unhide" : "hide"}`, item.hidden ? "Show in shop" : "Hide from shop"), button(`mi:${id}:delete`, "Delete", "danger"), button("m:items", "Back")),
    "-# Change changes its name, price, words and how many each member can buy; empty fields keep them, none clears one. Role and stock has the rest.",
  ]);
}

/**
 * Why a role can't be a shop role ("" when it can): Discord's to manage, above the bot's own role, not below the
 * presser's own highest role (the server's owner may pick any), with staff powers, one of the bot's staff roles (core's
 * General setting, which makes its holders staff here), verification's Verified role (bought, it would skip the gate),
 * or a level reward. Whoever sets an item's role can buy it, so without these the shop would sell them more than they
 * have. These are leveling's checkReward's checks (lib/leveling/admin.ts), and the top role is read as it reads it. A
 * buy checks staff powers and staff roles again (shop.ts): both can change.
 */
export async function roleProblem(h: Here, presser: string, roleId: string): Promise<string> {
  const roles = roleId === h.guild ? [] : await h.ctx.discord.listRoles(h.guild), found = roles.find(known => known.id === roleId);
  // The bot's role has to be above it, or Discord refuses the give after the charge (the buy is then refunded and shown
  // as a problem). Read ctx.discord.botRole, as core does before it gives a role; refused here instead, when staff add it.
  const mine = await h.ctx.discord.botRole(h.guild).catch(() => null);
  if (!found || found.managed || (mine && found.position >= mine.position)) return `I can't give ${roleName(roleId, found?.name)}. My role must be above it, and I need Manage Roles.`;
  const name = roleName(roleId, found.name);
  if ((await h.ctx.discord.getServer(h.guild)).owner !== presser) {
    const held = (await h.core.member(h.guild, presser))?.roles ?? [];
    const top = Math.max(0, ...roles.filter(role => held.includes(role.id)).map(role => role.position));
    if (found.position >= top) return `${name} isn't below your highest role, so you can't put it in the shop. Pick a role below yours.`;
  }
  const powers = staffPowers(found.permissions);
  if (powers) return `${name} has staff powers (${powers}), so the shop can't sell it. Pick a role without staff powers.`;
  if ((await h.core.staffRoles(h.guild)).includes(roleId)) return `${name} is one of the bot's staff roles, so the shop can't sell it. Pick another role.`;
  if ((await h.core.module("verification")?.verifiedRole(h.guild)) === roleId) return `${name} is the role members get when they verify, so the shop can't sell it. Pick another role.`;
  if ((await h.core.module("leveling")?.rewardRoles(h.guild))?.includes(roleId)) return `${name} is a level reward, so the shop can't sell it.`;
  return "";
}

/**
 * The real-money check (the name, the description and the item's own message), said and logged: "" when it is fine.
 * `capped`: the word list checked it, as today's AI for staff saves is used.
 */
async function moneyProblem(h: Here, staff: string, name: string, text: string): Promise<{ why: string; capped: boolean }> {
  const { money, capped } = await realMoney(h, name, text);
  if (!money) return { why: "", capped };
  await log(h, `🚫 ${safe(staff)} tried to add ${safe(name)} to the shop. Coins can't buy things that cost real money.`);
  return { why: REAL_MONEY_TEXT, capped };
}

/** An item's words, price and limit: what the item form sets. */
export interface ItemWords { name: string; price: number; description: string; reply: string; perMember: number | null }

/** What the card says after a save that the word list checked (today's AI for staff saves is used). */
export const CAPPED_ITEM = "Today's AI for staff saves is used up, so a word list checked its words instead.";
/** What the card says after a new job that got the plain line for the same reason. */
export const CAPPED_JOB = "Today's AI for staff saves is used up, so it has a plain line. Add your own lines any time.";

/**
 * Save an item's words, price and limit: a new item (`old` null, added by `staff`) or changes to one. Its words are
 * checked for real money when any changed (`capped`: by the word list, today's AI being used). The id, or why not
 * (nothing saved). The card's form and the page's both save through this.
 */
export async function saveItem(h: Here, staff: { id: string; name: string }, old: Item | null, spec: ItemWords): Promise<{ ok: true; id: number; capped: boolean } | { ok: false; text: string }> {
  const { name, price, description, reply, perMember } = spec;
  let capped = false;
  // The item's own message is checked too: it is read by the member who buys it, so it could say "DM me for $10 PayPal".
  if (name !== old?.name || description !== old?.description || reply !== old?.reply) {
    const checked = await moneyProblem(h, staff.name, name, `${description}\n${reply}`);
    if (checked.why) return { ok: false, text: checked.why };
    capped = checked.capped;
  }
  if (!old) return { ok: true, id: await addItem(h, { name, price, description, reply, perMember }, staff.id), capped };
  await h.ctx.sql.exec("update economy_items set name = ?, price = ?, description = ?, reply = ?, per_member = ? where guild_id = ? and id = ?", name, price, description, reply, perMember, h.guild, old.id);
  return { ok: true, id: old.id, capped };
}

/** The item form: a new item (`old` null) or changes to one. `reply` and the limit are here; role and stock are on its page. */
async function itemForm(h: Here, event: InteractionEvent, old: Item | null): Promise<LayoutMessage> {
  const name = fitText(typed(event, "name") || old?.name || "", 60), priceText = typed(event, "price");
  if (!name || (!priceText && !old)) return itemsPage(h, "Give the item a name and a price.");
  const price = priceText ? whole(priceText, 1, 1_000_000_000) : old!.price;
  if (price === null) return itemsPage(h, "The price is a whole number from 1 to 1,000,000,000.");
  const words = (id: string, was: string, max: number) => fitText(kept(event, id, was, text => text) ?? "", max);
  const description = words("description", old?.description ?? "", 200), reply = words("reply", old?.reply ?? "", 300);
  const limit = kept(event, "limit", old?.per_member ?? null, text => whole(text, 1, 1_000_000));
  if (limit === undefined) return itemsPage(h, "Each member can buy a whole number, or none for no limit.");
  const saved = await saveItem(h, event.user, old, { name, price, description, reply, perMember: limit });
  if (!saved.ok) return itemsPage(h, saved.text);
  const item = (await getItem(h.ctx, h.guild, saved.id))!;
  const done = old ? "Saved." : `Added ${safe(name)} to the shop. ${cmd(h, "manage")} → Shop items → Role and stock gives it a role.`;
  return itemCard(h, item, saved.capped ? `${done} ${CAPPED_ITEM}` : done);
}

/**
 * The rest of an item, each part on its own (a picker on the card's Role and stock page) or several at once (the
 * page's form): its role (null: none, and no length), how long the role lasts, stock, the role that may buy it,
 * whether using it tells staff, and whether it shows in the shop. `role.name` is read only once the role passes.
 */
export interface ItemChange {
  role?: { id: string; name: () => Promise<string> } | null; durationMs?: number | null; stock?: number | null;
  needsRole?: string | null; tell?: boolean; hidden?: boolean;
}

/**
 * Why `change` can't be made to `item` (null: one not added yet) by `presser`, or "": changeItem's checks, which the
 * page makes before it saves anything. A role is checked (roleProblem, against the presser's own roles) when it is
 * picked, or with `recheck` false only when it is a new one. Staff are told of a request only where the bot can tell
 * them.
 */
export async function changeProblem(h: Here, presser: string, item: Pick<Item, "role_id" | "tell_staff"> | null, change: ItemChange, recheck = true): Promise<string> {
  if (change.role && (recheck || change.role.id !== item?.role_id)) {
    const why = await roleProblem(h, presser, change.role.id);
    if (why) return why;
  }
  if (change.tell && !item?.tell_staff && !h.s.requestChannel && !h.s.logChannel && !(REQUEST_TICKET_TYPE && h.core.module("tickets"))) {
    return "Pick a request or log channel in /settings first, so I can tell staff.";
  }
  return "";
}

/** Change those parts of `item` for `presser`: "" when done, else why not (changeProblem), and nothing changed. */
export async function changeItem(h: Here, presser: string, item: Item, change: ItemChange, recheck = true): Promise<string> {
  const why = await changeProblem(h, presser, item, change, recheck);
  if (why) return why;
  await applyChange(h, item, change);
  return "";
}

/**
 * Write a change changeProblem passed. A refused grant's mark (buyItem) is never cleared here: it runs out after 10
 * minutes whatever staff save, so no press, however often, lets buys ask Discord for a refused role more than once in
 * that time.
 */
export async function applyChange(h: Here, item: Item, change: ItemChange): Promise<void> {
  const { guild } = h, id = item.id, sql = h.ctx.sql;
  if (change.role === null) await sql.exec("update economy_items set role_id = null, role_name = '', duration_ms = null where guild_id = ? and id = ?", guild, id);
  else if (change.role) {
    await sql.exec("update economy_items set role_id = ?, role_name = ? where guild_id = ? and id = ?", change.role.id, await change.role.name(), guild, id);
  }
  if (change.durationMs !== undefined && change.role !== null) await sql.exec("update economy_items set duration_ms = ? where guild_id = ? and id = ?", change.durationMs, guild, id);
  if (change.stock !== undefined) await sql.exec("update economy_items set stock = ? where guild_id = ? and id = ?", change.stock, guild, id);
  if (change.needsRole !== undefined) await sql.exec("update economy_items set needs_role = ? where guild_id = ? and id = ?", change.needsRole, guild, id);
  if (change.tell !== undefined) await sql.exec("update economy_items set tell_staff = ? where guild_id = ? and id = ?", change.tell ? 1 : 0, guild, id);
  if (change.hidden !== undefined) await sql.exec("update economy_items set hidden = ? where guild_id = ? and id = ?", change.hidden ? 1 : 0, guild, id);
}

/** Delete an item: the row stays, marked deleted, so members' items keep their names. */
export async function deleteItem(h: Here, item: Item): Promise<void> {
  await h.ctx.sql.exec("update economy_items set deleted = 1 where guild_id = ? and id = ?", h.guild, item.id);
}

/** An item's role, length, stock, who may buy it and whether staff hear: picked on the card, as the forms are spent. */
async function itemMorePage(h: Here, item: Item, said = ""): Promise<LayoutMessage> {
  const id = item.id;
  return box([
    lines(notice(said), `## ${safe(item.name)} · role and stock`,
      `**Role** · ${item.role_id ? `${roleName(item.role_id, item.role_name)}, ${item.duration_ms ? `for ${inWords(item.duration_ms)}` : "for good"}` : "none"}`,
      `**Stock** · ${item.stock === null ? "no limit" : `${item.stock} left`}, ${item.sold} sold`,
      `**Only for** · ${item.needs_role ? `<@&${item.needs_role}>` : "anyone"} · **Tells staff when used** · ${item.tell_staff ? "yes" : "no"}`),
    picker(`mi:${id}:role`, "The role it gives"),
    select(`mi:${id}:len`, "How long the role lasts", DURATIONS),
    select(`mi:${id}:stock`, "Stock", STOCKS),
    picker(`mi:${id}:needs`, "Only members with this role can buy"),
    buttons(button(`mi:${id}:norole`, "No role", "secondary", { disabled: !item.role_id }), button(`mi:${id}:anyone`, "Anyone", "secondary", { disabled: !item.needs_role }), button(`mi:${id}:tell`, item.tell_staff ? "Tells staff: yes" : "Tells staff: no"), button(`mi:${id}:show`, "Back")),
  ]);
}

/** The role a picker or a command named, with its name in words (so no role is pinged). */
async function roleNamed(h: Here, event: InteractionEvent, roleId: string): Promise<string> {
  return event.resolved?.roles?.[roleId]?.name ?? (await h.ctx.discord.listRoles(h.guild)).find(role => role.id === roleId)?.name ?? "";
}

async function jobsPage(h: Here, said = ""): Promise<LayoutMessage> {
  const jobs = await listJobs(h.ctx, h.guild);
  return box([
    lines(notice(said), "## Jobs", `Members work the best-paid job whose role they have, or Odd jobs (${money(h, h.s.workMin)} to ${money(h, h.s.workMax)}).`,
      ...jobs.map(job => `**${safe(job.name)}** · ${money(h, job.pay_min)} to ${money(h, job.pay_max)}${job.role_id ? ` · needs <@&${job.role_id}>` : ""} · ${plural(job.lines ? job.lines.split("\n").length : 1, "line")}`)),
    jobs.length > 0 && select("mj:pick", "Pick a job to change", jobs.map(job => ({ label: fitText(job.name, 100), value: String(job.id) })), "economy-job"),
    buttons(jobs.length < MAX_JOBS && button("mj:new", "Add a job", "primary", { modal: "economy-job" }), BACK),
  ]);
}

/**
 * Save a job (`old` null: a new one, while the server has fewer than MAX_JOBS): its name, the role it needs, its least
 * and most pay (either order), and what they do, one line each. A line without {coins} gets "You earned {coins}.";
 * no lines keep the old ones, or AI writes them (`capped`: today's AI for staff saves is used, so the plain line).
 * Its lines, or why not when it can't be added.
 */
export async function saveJob(h: Here, old: Job | null, spec: { name: string; roleId: string | null; low: number; high: number; lines: string }): Promise<{ ok: true; lines: string; capped: boolean } | { ok: false }> {
  if (!old && (await listJobs(h.ctx, h.guild)).length >= MAX_JOBS) return { ok: false };
  const written = spec.lines.split("\n").map(line => line.trim()).filter(Boolean).map(line => (line.includes("{coins}") ? line : `${line} You earned {coins}.`));
  const wrote = written.length || old?.lines ? null : await writeLines(h, spec.name);
  const jobLines = written.length ? written.join("\n") : old?.lines || wrote!.lines;
  const jobId = old?.id ?? (await nextIds(h.ctx, h.guild, "job"));
  await h.ctx.sql.exec(
    "insert into economy_jobs (guild_id, id, name, role_id, pay_min, pay_max, lines) values (?, ?, ?, ?, ?, ?, ?) on conflict (guild_id, id) do update set name = excluded.name, role_id = excluded.role_id, pay_min = excluded.pay_min, pay_max = excluded.pay_max, lines = excluded.lines",
    h.guild, jobId, spec.name, spec.roleId, Math.min(spec.low, spec.high), Math.max(spec.low, spec.high), jobLines);
  return { ok: true, lines: jobLines, capped: wrote?.capped ?? false };
}

/** Delete a job. */
export async function deleteJob(h: Here, job: Job): Promise<void> {
  await h.ctx.sql.exec("delete from economy_jobs where guild_id = ? and id = ?", h.guild, job.id);
}

/** The job form: a new job, or (from the select) changes to one; `none` as its name deletes it. */
async function jobForm(h: Here, event: InteractionEvent, id: number | null): Promise<LayoutMessage> {
  const jobs = await listJobs(h.ctx, h.guild), old = jobs.find(job => job.id === id) ?? null;
  if (old && typed(event, "name").toLowerCase() === "none") {
    await deleteJob(h, old);
    return jobsPage(h, `Deleted ${safe(old.name)}.`);
  }
  if (!old && jobs.length >= MAX_JOBS) return jobsPage(h, `A server has ${MAX_JOBS} jobs at most.`);
  const name = fitText(typed(event, "name") || old?.name || "", 40);
  const pay = (key: string, was?: number) => (typed(event, key) ? whole(typed(event, key), 0, 1_000_000) : was ?? null);
  const low = pay("min", old?.pay_min), high = pay("max", old?.pay_max);
  if (!name || low === null || high === null) return jobsPage(h, "Give the job a name, and its least and most pay as whole numbers.");
  const saved = await saveJob(h, old, { name, roleId: picked(event, "role")?.id ?? old?.role_id ?? null, low, high, lines: typed(event, "lines") });
  if (!saved.ok) return jobsPage(h, `A server has ${MAX_JOBS} jobs at most.`);
  return jobsPage(h, `Saved ${safe(name)}.${saved.lines ? ` What they do: ${noPing(saved.lines.split("\n")[0]!)}` : ""}${saved.capped ? ` ${CAPPED_JOB}` : ""}`);
}

async function payPage(h: Here, said = ""): Promise<LayoutMessage> {
  const pays = await listPay(h.ctx, h.guild);
  return box([
    lines(notice(said), "## Role pay", ...pays.map(pay => `Members with ${roleName(pay.role_id, pay.role_name)} get ${money(h, pay.amount)} more with each daily.`),
      pays.length ? "-# Pay from several roles adds up. 0 coins a day removes one." : "None yet. Members with a role can get more coins with each daily."),
    picker("mp:role", "The role members need"),
    buttons(BACK),
  ]);
}

/** A role's pay, picked from a short list (the forms are spent). */
async function payAmountPage(h: Here, roleId: string, name: string, said = ""): Promise<LayoutMessage> {
  return box([
    lines(notice(said), "## Role pay", `${roleName(roleId, name)}: how many coins with each daily?`),
    select(`mp:amount:${roleId}`, "Coins a day", PAYS),
    buttons(button("m:pay", "Back")),
  ]);
}

/**
 * Role pay: members with `roleId` get `amount` more with each daily (0 removes it). Why not, or "" when saved: not
 * @everyone, whose pay is Daily coins.
 */
export async function setPay(h: Here, roleId: string, name: string, amount: number): Promise<string> {
  if (roleId === h.guild) return "Everyone has @everyone. Raise Daily coins in /settings instead.";
  if (amount === 0) await h.ctx.sql.exec("delete from economy_pay where guild_id = ? and role_id = ?", h.guild, roleId);
  else await h.ctx.sql.exec("insert into economy_pay (guild_id, role_id, role_name, amount) values (?, ?, ?, ?) on conflict (guild_id, role_id) do update set role_name = excluded.role_name, amount = excluded.amount", h.guild, roleId, name, amount);
  return "";
}

/** A boost's line: what it does and until when. */
const boostLine = (x: number, until: number) => `🔥 ${x}× coins until ${timestamp(until, "f")}. Daily, work, chat and role pay count ${x === 2 ? "double" : `${x} times`}.`;

/**
 * Start a boost of `x` for `ms` (1.1 to 10, a minute to 14 days), replacing one that runs, with its end's timer and a
 * log line. Its end, or 0 when the numbers don't fit. The card's picks and the page's form both start it here.
 */
export async function boostStart(h: Here, by: { name: string }, x: number, ms: number): Promise<number> {
  if (!(x >= 1.1 && x <= 10) || !(ms >= 60_000 && ms <= MAX_BOOST_MS)) return 0;
  const until = h.now + ms;
  await h.core.setSetting(h.guild, "boostX", x);
  await h.core.setSetting(h.guild, "boostUntil", until);
  await h.core.timers.set({ guild: h.guild, kind: "boost", key: "boost", when: new Date(until), data: { until } });
  await log(h, `🔥 ${safe(by.name)} started a coin boost. ${boostLine(x, until)}`);
  return until;
}

/** Start a boost, from the multiplier and length picked on its card. */
async function startBoost(h: Here, by: { name: string }, x: number, ms: number): Promise<LayoutMessage> {
  const until = await boostStart(h, by, x, ms);
  if (!until) return boostPage(h, "A boost's multiplier is from 1.1 to 10, for up to 14 days.");
  return box([boostLine(x, until), buttons(button("m:announce", "Announce it here", "primary"), button("m:unboost", "End it now", "danger"), BACK)]);
}

/** The boost page: a multiplier, then a length. Both are picked, since a bot has room for two forms. */
async function boostPage(h: Here, said = ""): Promise<LayoutMessage> {
  const boosted = boostOn(h.s, h.now);
  return box([
    lines(notice(said), "## Coin boost", boosted ? boostLine(h.s.boostX, h.s.boostUntil) : "No boost is on.",
      "Daily, work, chat and role pay count more while it runs."),
    select("m:bx", "The multiplier", BOOSTS),
    "-# Pick the multiplier, then how long it lasts (up to 14 days).",
    boosted ? buttons(button("m:unboost", "End it now", "danger"), BACK) : buttons(BACK),
  ]);
}

async function boostLengthPage(h: Here, x: number): Promise<LayoutMessage> {
  return box([`## Coin boost`, `${x}× for how long?`, select(`m:bl:${x}`, "For how long", BOOST_LENGTHS), buttons(button("m:boost", "Back"))]);
}

/**
 * End the boost: by staff (`until` null), or by its timer, which ends only the boost it was set for (a new one moved
 * it), so a late or repeated timer changes nothing. Whether one ended.
 */
export async function endBoost(h: Here, until: number | null): Promise<boolean> {
  const { boostX, boostUntil } = h.s;
  if (!boostX || (until !== null && boostUntil !== until)) return false;
  await h.core.setSetting(h.guild, "boostX", 0);
  await h.core.setSetting(h.guild, "boostUntil", 0);
  h.s.boostX = 0;
  await log(h, `🔥 The ${boostX}× coin boost ended.`);
  return true;
}

/** The staff card's buttons, selects and forms: `economy:m:<page>`, `mi:<item>:<action>`, `mj:…`, `mp:<what>`. */
export async function manageClick(h: Here, event: InteractionEvent, [area = "", first = "", action = ""]: string[]): Promise<LayoutMessage | null> {
  const value = Number(event.values?.[0]);
  if (area === "mj") return jobForm(h, event, first === "pick" ? value : null);
  if (area === "mp") {
    // A role picked, then its coins a day (`mp:amount:<role>`).
    if (first === "role") {
      const roleId = event.values?.[0];
      if (!roleId) return payPage(h, "Pick a role.");
      if (roleId === h.guild) return payPage(h, "Everyone has @everyone. Raise Daily coins in /settings instead.");
      return payAmountPage(h, roleId, await roleNamed(h, event, roleId));
    }
    const roleId = action, amount = value;
    if (!roleId || !Number.isInteger(amount)) return payPage(h, "Pick a role, then the coins it gets a day.");
    await setPay(h, roleId, amount === 0 ? "" : await roleNamed(h, event, roleId), amount);
    return payPage(h, "Saved.");
  }
  if (area === "mi") {
    if (first === "new") return itemForm(h, event, null);
    const item = await getItem(h.ctx, h.guild, first === "pick" ? value : Number(first));
    if (!item || item.deleted) return itemsPage(h, "That item is gone.");
    if (action === "form") return itemForm(h, event, item);
    if (action === "more") return itemMorePage(h, item);
    // Its role, length, stock, who may buy it, and whether staff hear: each changes the item and edits this page.
    const picks = event.values?.[0];
    let change: ItemChange | null = null;
    if (action === "role") {
      if (!picks) return itemMorePage(h, item, "Pick a role.");
      change = { role: { id: picks, name: () => roleNamed(h, event, picks) } };
    } else if (action === "norole") change = { role: null };
    else if (action === "len") change = { durationMs: picks === "none" ? null : value };
    else if (action === "stock") change = { stock: picks === "none" ? null : value };
    else if (action === "needs") change = picks ? { needsRole: picks } : {};
    else if (action === "anyone") change = { needsRole: null };
    else if (action === "tell") change = { tell: !item.tell_staff };
    else if (action === "delete") return box([`Delete ${safe(item.name)}? It leaves the shop for good. Members keep what they bought.`, buttons(button(`mi:${item.id}:gone`, "Delete", "danger"), button(`mi:${item.id}:show`, "Back"))]);
    else if (action === "gone") {
      await deleteItem(h, item);
      return itemsPage(h, `Deleted ${safe(item.name)}.`);
    } else if (action === "hide" || action === "unhide") change = { hidden: action === "hide" };
    const why = change ? await changeItem(h, event.user.id, item, change) : "";
    if (why) return itemMorePage(h, item, why);
    const fresh = (await getItem(h.ctx, h.guild, item.id))!;
    // Back from the role and stock page; a hide or show changed the card, not that page.
    if (action === "show" || action === "hide" || action === "unhide") return itemCard(h, fresh);
    return itemMorePage(h, fresh, "Saved.");
  }
  switch (first) {
    case "items": return itemsPage(h);
    case "jobs": return jobsPage(h);
    case "pay": return payPage(h);
    case "starter": return staffCard(h, await starterShop(h, event.user.id));
    case "boost": return boostPage(h);
    case "bx": return Number.isFinite(value) ? boostLengthPage(h, value) : boostPage(h, "Pick a multiplier.");
    case "bl": return startBoost(h, event.user, Number(action), value);
    case "unboost": return staffCard(h, (await endBoost(h, null)) ? "The coin boost ended." : "No boost is on.");
    case "reset": return resetConfirm();
    case "announce": case "post": {
      if (first === "announce" && !boostOn(h.s, h.now)) return staffCard(h, "No boost is on.");
      const posted = await h.core.post({ guild: h.guild, channel: event.channel, purpose: first === "post" ? "shop" : "boost" }, first === "post" ? SHOP_POST : boostLine(h.s.boostX, h.s.boostUntil));
      return staffCard(h, posted.ok ? `${first === "post" ? "Posted the shop" : "Announced"} in ${channelMention(event.channel)}.` : "I can't post here. Add me to this channel first.");
    }
    case "home": return staffCard(h);
  }
  return null;
}
