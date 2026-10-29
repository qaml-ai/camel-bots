// `/coins manage`: the staff card (Manage Server, private) with the shop's items, jobs, role pay, the coin boost, the
// posted shop button, export and reset, and its five forms. Every button edits the private card in place: it is on a
// private reply to a Manage Server command (as leveling's reset button is), so no other check is needed. A form can't
// start with an item's values, so the card above it shows them; empty fields keep them, and `none` clears one.
import type { Ctx, InteractionEvent, LayoutMessage, Modal } from "camel-bots";
import { channelMention, fitText, parseDuration, plural, roleMention, timestamp } from "../core/index.ts";
import { REQUEST_TICKET_TYPE } from "./items.ts";
import { resetConfirm } from "./admin.ts";
import { addItem, about, ensureSeeded, realMoney, REAL_MONEY_TEXT, SHOP_POST, starterShop } from "./shop.ts";
import { MAX_JOBS, writeLines } from "./work.ts";
import { beside, box, button, buttons, cmd, DAY, inWords, log, money, noPing, safe } from "./format.ts";
import { boostOn, type EconomyCore, type Values } from "./settings.ts";
import { getItem, listItems, listJobs, listPay, nextIds, type Item } from "./store.ts";

const short = (id: string, label: string, max: number, placeholder: string) => ({ id, label, style: "short" as const, required: false, max, placeholder });
const long = (id: string, label: string, max: number) => ({ id, label, style: "paragraph" as const, required: false, max, placeholder: "Empty keeps it. Type none to clear it." });

/** The staff card's forms (in the manifest: a form opens only as a button's first answer). */
export const MODALS: Record<string, Modal> = {
  "economy-item": { title: "A shop item", fields: [
    short("name", "Name", 60, "Like VIP for a week"), short("price", "Price", 13, "A whole number of coins"),
    { id: "role", label: "Role it gives", type: "roleSelect", required: false },
    short("duration", "How long the role lasts", 20, "Like 7d. Empty: for good. none clears it."), short("stock", "Stock", 10, "Empty: no limit. none clears it."),
  ] },
  "economy-item-more": { title: "Details and limits", fields: [
    long("description", "Description", 200), short("limit", "Each member can buy", 10, "Empty: no limit. none clears it."),
    { id: "needs", label: "Only members with this role can buy", type: "roleSelect", required: false },
    long("reply", "Message after buying or using", 300), { id: "tell", label: "Tell staff when it's used", type: "checkbox" },
  ] },
  "economy-job": { title: "A job", fields: [
    short("name", "Name", 40, "Like Police officer"), { id: "role", label: "Needs this role", type: "roleSelect", required: false },
    short("min", "Least pay", 9, "Coins a shift"), short("max", "Most pay", 9, "Coins a shift"),
    { id: "lines", label: "What they do", style: "paragraph", required: false, max: 1000, placeholder: "One line each. {coins} is the pay. Empty: written for you." },
  ] },
  "economy-pay": { title: "Role pay", fields: [
    { id: "role", label: "Role", type: "roleSelect" }, short("amount", "Coins a day", 9, "0 removes it"),
  ] },
  "economy-boost": { title: "Coin boost", fields: [short("x", "Multiplier", 4, "From 1.1 to 10, like 2"), short("length", "For how long", 10, "Like 48h, up to 14 days")] },
};

/** The most a boost lasts. */
export const MAX_BOOST_MS = 14 * DAY;

/** A typed whole number from `min` to `max` (commas allowed), or null. */
const whole = (text: string, min: number, max: number) => {
  const n = Number(text.replace(/[,\s]/g, ""));
  return text.trim() && Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** One emoji, or one of a server's (`<:taco:123…>`). */
const EMOJI = /^(<a?:\w{2,32}:\d{17,20}>|(\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[#*0-9]️?⃣)[️‍\p{Extended_Pictographic}\p{Emoji_Modifier}]*)$/u;

/** `/coins manage [name] [emoji]`: renames the money first, then the staff card. */
export async function manageCommand(ctx: Ctx, core: EconomyCore, guild: string, name: unknown, emoji: unknown): Promise<LayoutMessage> {
  let notice = "";
  if (typeof emoji === "string" && !EMOJI.test(emoji.trim())) return box(["That isn't an emoji. Pick one from the emoji list, or one of this server's."]);
  if (typeof name === "string" && (!name.trim() || name.trim().length > 24)) return box(["A name is 1 to 24 characters."]);
  if (typeof name === "string") await core.setSetting(guild, "currencyName", name.trim());
  if (typeof emoji === "string") await core.setSetting(guild, "currencyEmoji", emoji.trim());
  if (typeof name === "string" || typeof emoji === "string") {
    const s = await core.settings(guild);
    notice = `Your money is now called ${safe(s.currencyName)} ${s.currencyEmoji}.`;
  }
  return staffCard(ctx, core, guild, notice);
}

const GET_STARTED = [
  "> **Get started**",
  `> 1. Name your money. Run \`${cmd("manage")}\` with a name and an emoji, like \`name: tacos\` and \`emoji: 🌮\`.`,
  "> 2. Put roles in the shop. Press **Starter shop** for a ready VIP role, or **Add an item**.",
  "> 3. In `/settings`, pick a log channel so staff see big sends and staff changes. Pick a casino channel too, so games stay in one place.",
].join("\n");

export async function staffCard(ctx: Ctx, core: EconomyCore, guild: string, notice = ""): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  await ensureSeeded(ctx, core, guild, s);
  const items = await listItems(ctx, guild, true), jobs = await listJobs(ctx, guild), pays = await listPay(ctx, guild);
  const boosted = boostOn(s, Date.now());
  const rate = boosted ? `🔥 ${s.boostX}× coins until ${timestamp(s.boostUntil, "f")}.` : `The coin multiplier is ${s.multiplier}×.`;
  return box([
    notice ? `> ${notice}` : "",
    `## Economy\nYour money is **${safe(s.currencyName)}** ${s.currencyEmoji}. Rename it with \`${cmd("manage")} name: … emoji: …\`.\nThe casino is ${s.casino ? "on" : "off"}. ${rate}`,
    items.some(item => item.created_by) ? null : GET_STARTED,
    items.some(item => item.created_by) ? null : buttons(!s.starterUsed && button("m:starter", "Starter shop", "primary"), button("mi:new:form", "Add an item", "secondary", { modal: "economy-item" })),
    beside(`**Shop** · ${plural(items.length, "item")}`, button("m:items", "Shop items")),
    beside(`**Jobs** · ${jobs.length ? plural(jobs.length, "job") : "Odd jobs only"}`, button("m:jobs", "Jobs")),
    beside(`**Role pay** · ${pays.length ? pays.map(pay => `${roleMention(pay.role_id)} ${money(s, pay.amount)}`).join(", ") : "none"}`, button("m:pay", "Role pay")),
    buttons(button("m:boost", "Coin boost", "secondary", { modal: "economy-boost" }), boosted && button("m:unboost", "End boost"), button("m:post", "Post the shop here"), button("export:1", "Export"), button("m:reset", "Reset everyone", "danger")),
    "-# Amounts, cooldowns and limits are in /settings.",
  ]);
}

const back = button("m:home", "Back");

async function itemsPage(ctx: Ctx, core: EconomyCore, guild: string, notice = ""): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const items = await listItems(ctx, guild, true);
  return box([
    [notice ? `> ${notice}` : "", "## Shop items", ...items.slice(0, 25).map(item => `**${safe(item.name)}** · ${money(s, item.price)}${item.hidden ? " · hidden" : ""}`), items.length ? "" : "None yet."].filter(Boolean).join("\n"),
    items.length ? { type: "row", components: [{ type: "select", customId: "economy:mi:pick", placeholder: "Pick an item to change", options: items.slice(0, 25).map(item => ({ label: fitText(item.name, 100), value: String(item.id) })) }] } : null,
    buttons(button("mi:new:form", "Add an item", "primary", { modal: "economy-item" }), !s.starterUsed && button("m:starter", "Starter shop"), back),
  ]);
}

async function itemCard(ctx: Ctx, core: EconomyCore, guild: string, item: Item, notice = ""): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const id = item.id;
  return box([
    [notice ? `> ${notice}` : "", `## ${safe(item.name)}`, about(item) || "A collectible.",
      `**Price** · ${money(s, item.price)}`,
      `**Role** · ${item.role_id ? `${roleMention(item.role_id)}, ${item.duration_ms ? `for ${inWords(item.duration_ms)}` : "for good"}` : "none"}`,
      `**Stock** · ${item.stock === null ? "no limit" : `${item.stock} left`}, ${item.sold} sold`,
      `**Each member can buy** · ${item.per_member ?? "no limit"}`,
      `**Only for** · ${item.needs_role ? roleMention(item.needs_role) : "anyone"}`,
      `**Tells staff when used** · ${item.tell_staff ? "yes" : "no"}`,
      `**Message after buying or using** · ${item.reply ? noPing(item.reply) : "none"}`,
    ].filter(Boolean).join("\n"),
    buttons(button(`mi:${id}:form`, "Change", "primary", { modal: "economy-item" }), button(`mi:${id}:more`, "Details and limits", "secondary", { modal: "economy-item-more" }),
      button(`mi:${id}:${item.hidden ? "unhide" : "hide"}`, item.hidden ? "Show in shop" : "Hide from shop"), button(`mi:${id}:delete`, "Delete", "danger"), button("m:items", "Back")),
    "-# Forms can't start with these values. Empty fields keep them, and none clears one.",
  ]);
}

/** Why a role can't be a shop role ("" when it can). */
async function roleProblem(ctx: Ctx, core: EconomyCore, guild: string, role: string): Promise<string> {
  const found = role === guild ? undefined : (await ctx.discord.listRoles(guild)).find(known => known.id === role);
  if (!found || found.managed) return `I can't give ${roleMention(role)}. My role must be above it, and I need Manage Roles.`;
  if ((await core.module("leveling")?.rewardRoles(guild))?.includes(role)) return `${roleMention(role)} is a level reward, so the shop can't sell it.`;
  return "";
}

/** The real-money check, said and logged. "" when the item is fine. */
async function moneyProblem(ctx: Ctx, core: EconomyCore, s: Values, guild: string, staff: string, name: string, description: string): Promise<string> {
  if (!(await realMoney(ctx, name, description))) return "";
  await log(core, s, guild, `🚫 ${safe(staff)} tried to add ${safe(name)} to the shop. Coins can't buy things that cost real money.`);
  return REAL_MONEY_TEXT;
}

/** The item form: a new item (`itemId` null) or changes to one. */
async function itemForm(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, itemId: number | null): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const field = (id: string) => (event.fields?.[id] ?? "").trim();
  const old = itemId === null ? null : await getItem(ctx, guild, itemId);
  if (itemId !== null && !old) return itemsPage(ctx, core, guild, "That item is gone.");
  const name = fitText(field("name") || old?.name || "", 60), priceText = field("price"), role = event.selected?.role?.[0] ?? old?.role_id ?? null;
  if (!name || (!priceText && !old)) return itemsPage(ctx, core, guild, "Give the item a name and a price.");
  const price = priceText ? whole(priceText, 1, 1_000_000_000) : old!.price;
  if (price === null) return itemsPage(ctx, core, guild, "The price is a whole number from 1 to 1,000,000,000.");
  const durationText = field("duration").toLowerCase(), stockText = field("stock").toLowerCase();
  const duration = !durationText ? old?.duration_ms ?? null : durationText === "none" ? null : parseDuration(durationText);
  if (duration !== null && (duration < 60_000 || duration > 365 * DAY)) return itemsPage(ctx, core, guild, "How long the role lasts is a time like 7d or 12h, up to a year.");
  const stock = !stockText ? old?.stock ?? null : stockText === "none" ? null : whole(stockText, 0, 1_000_000_000);
  if (stockText && stockText !== "none" && stock === null) return itemsPage(ctx, core, guild, "Stock is a whole number, or none for no limit.");
  const why = (role && role !== old?.role_id ? await roleProblem(ctx, core, guild, role) : "")
    || (name !== old?.name ? await moneyProblem(ctx, core, s, guild, event.user.name, name, old?.description ?? "") : "");
  if (why) return itemsPage(ctx, core, guild, why);
  if (!old) {
    const id = await addItem(ctx, guild, { name, price, description: "", roleId: role, durationMs: duration, stock }, event.user.id);
    return itemCard(ctx, core, guild, (await getItem(ctx, guild, id))!, `Added ${safe(name)} to the shop.`);
  }
  await ctx.sql.exec("update economy_items set name = ?, price = ?, role_id = ?, duration_ms = ?, stock = ? where guild_id = ? and id = ?", name, price, role, duration, stock, guild, old.id);
  return itemCard(ctx, core, guild, (await getItem(ctx, guild, old.id))!, "Saved.");
}

/** Details and limits. */
async function moreForm(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, item: Item): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const field = (id: string) => (event.fields?.[id] ?? "").trim();
  const kept = (text: string, was: string) => (!text ? was : text.toLowerCase() === "none" ? "" : text);
  const description = fitText(kept(field("description"), item.description), 200), reply = fitText(kept(field("reply"), item.reply), 300);
  const limitText = field("limit").toLowerCase();
  const limit = !limitText ? item.per_member : limitText === "none" ? null : whole(limitText, 1, 1_000_000);
  if (limitText && limitText !== "none" && limit === null) return itemCard(ctx, core, guild, item, "Each member can buy a whole number, or none for no limit.");
  const tell = event.checked?.tell === true;
  if (tell && !s.requestChannel && !s.logChannel && !(REQUEST_TICKET_TYPE && core.module("tickets"))) return itemCard(ctx, core, guild, item, "Pick a request or log channel in /settings first, so I can tell staff.");
  const why = description !== item.description ? await moneyProblem(ctx, core, s, guild, event.user.name, item.name, description) : "";
  if (why) return itemCard(ctx, core, guild, item, why);
  await ctx.sql.exec("update economy_items set description = ?, reply = ?, per_member = ?, needs_role = ?, tell_staff = ? where guild_id = ? and id = ?",
    description, reply, limit, event.selected?.needs?.[0] ?? item.needs_role, tell ? 1 : 0, guild, item.id);
  return itemCard(ctx, core, guild, (await getItem(ctx, guild, item.id))!, "Saved.");
}

async function jobsPage(ctx: Ctx, core: EconomyCore, guild: string, notice = ""): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const jobs = await listJobs(ctx, guild);
  return box([
    [notice ? `> ${notice}` : "", "## Jobs", `Members work the best job they can: of the jobs whose role they have, the one with the highest top pay. Others do Odd jobs (${money(s, s.workMin)} to ${money(s, s.workMax)}).`,
      ...jobs.map(job => `**${safe(job.name)}** · ${money(s, job.pay_min)} to ${money(s, job.pay_max)}${job.role_id ? ` · needs ${roleMention(job.role_id)}` : ""}`)].filter(Boolean).join("\n"),
    jobs.length ? { type: "row", components: [{ type: "select", customId: "economy:mj:pick", placeholder: "Pick a job to change", options: jobs.map(job => ({ label: fitText(job.name, 100), value: String(job.id) })) }] } : null,
    buttons(jobs.length < MAX_JOBS && button("mj:new:form", "Add a job", "primary", { modal: "economy-job" }), back),
  ]);
}

async function jobCard(ctx: Ctx, core: EconomyCore, guild: string, id: number, notice = ""): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const job = (await listJobs(ctx, guild)).find(found => found.id === id);
  if (!job) return jobsPage(ctx, core, guild, "That job is gone.");
  return box([
    [notice ? `> ${notice}` : "", `## ${safe(job.name)}`, `**Pay** · ${money(s, job.pay_min)} to ${money(s, job.pay_max)} a shift`, `**Needs** · ${job.role_id ? roleMention(job.role_id) : "no role"}`,
      "**What they do**", ...(job.lines ? job.lines.split("\n").map(line => `- ${noPing(line)}`) : ["- You worked a shift and earned {coins}."])].filter(Boolean).join("\n"),
    buttons(button(`mj:${id}:form`, "Change", "primary", { modal: "economy-job" }), button(`mj:${id}:gone`, "Delete", "danger"), button("m:jobs", "Back")),
  ]);
}

async function jobForm(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, id: number | null): Promise<LayoutMessage> {
  const field = (key: string) => (event.fields?.[key] ?? "").trim();
  const old = id === null ? null : (await listJobs(ctx, guild)).find(found => found.id === id) ?? null;
  if (id === null && (await listJobs(ctx, guild)).length >= MAX_JOBS) return jobsPage(ctx, core, guild, `A server has ${MAX_JOBS} jobs at most.`);
  const name = fitText(field("name") || old?.name || "", 40);
  const low = field("min") ? whole(field("min"), 0, 1_000_000) : old?.pay_min ?? null, high = field("max") ? whole(field("max"), 0, 1_000_000) : old?.pay_max ?? null;
  if (!name || low === null || high === null) return jobsPage(ctx, core, guild, "Give the job a name, and its least and most pay as whole numbers.");
  const typed = field("lines").split("\n").map(line => line.trim()).filter(Boolean).map(line => (line.includes("{coins}") ? line : `${line} You earned {coins}.`));
  const lines = typed.length ? typed.join("\n") : old?.lines || (await writeLines(ctx, name));
  const role = event.selected?.role?.[0] ?? old?.role_id ?? null;
  const jobId = old?.id ?? (await nextIds(ctx, guild, "job"));
  await ctx.sql.exec(
    "insert into economy_jobs (guild_id, id, name, role_id, pay_min, pay_max, lines) values (?, ?, ?, ?, ?, ?, ?) on conflict (guild_id, id) do update set name = excluded.name, role_id = excluded.role_id, pay_min = excluded.pay_min, pay_max = excluded.pay_max, lines = excluded.lines",
    guild, jobId, name, role, Math.min(low, high), Math.max(low, high), lines);
  return jobCard(ctx, core, guild, jobId, "Saved.");
}

async function payPage(ctx: Ctx, core: EconomyCore, guild: string, notice = ""): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const pays = await listPay(ctx, guild);
  return box([
    [notice ? `> ${notice}` : "", "## Role pay", ...pays.map(pay => `Members with ${roleMention(pay.role_id)} get ${money(s, pay.amount)} more with each daily.`),
      pays.length ? "-# Pay from several roles adds up. Set a role's pay to 0 to remove it." : "None yet. Members with a role can get more coins with each daily."].filter(Boolean).join("\n"),
    buttons(button("mp:form", "Add role pay", "primary", { modal: "economy-pay" }), back),
  ]);
}

/** A boost: its line, and the card with Announce it here and End it now. */
const boostLine = (x: number, until: number) => `🔥 ${x}× coins until ${timestamp(until, "f")}. Daily, work, chat and role pay count ${x === 2 ? "double" : `${x} times`}.`;

/** The staff card's buttons and forms (`economy:m:…`, `mi:…`, `mj:…`, `mp:…`). */
export async function manageClick(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, parts: string[]): Promise<LayoutMessage | null> {
  const [area = "", first = "", action = ""] = parts;
  const value = event.values?.[0];
  if (area === "mi") {
    if (first === "pick") return itemCardById(ctx, core, guild, Number(value));
    if (first === "new") return itemForm(event, ctx, core, guild, null);
    const item = await getItem(ctx, guild, Number(first));
    if (!item || item.deleted) return itemsPage(ctx, core, guild, "That item is gone.");
    if (action === "form") return itemForm(event, ctx, core, guild, item.id);
    if (action === "more") return moreForm(event, ctx, core, guild, item);
    if (action === "hide" || action === "unhide") {
      await ctx.sql.exec("update economy_items set hidden = ? where guild_id = ? and id = ?", action === "hide" ? 1 : 0, guild, item.id);
      return itemCardById(ctx, core, guild, item.id);
    }
    if (action === "delete") return box([`Delete ${safe(item.name)}? It leaves the shop for good. Members keep what they bought.`, buttons(button(`mi:${item.id}:gone`, "Delete", "danger"), button(`mi:${item.id}:show`, "Back"))]);
    if (action === "gone") {
      // The row stays, marked deleted, so members' items keep their names.
      await ctx.sql.exec("update economy_items set deleted = 1 where guild_id = ? and id = ?", guild, item.id);
      return itemsPage(ctx, core, guild, `Deleted ${safe(item.name)}.`);
    }
    return itemCard(ctx, core, guild, item);
  }
  if (area === "mj") {
    if (first === "pick") return jobCard(ctx, core, guild, Number(value));
    if (first === "new") return jobForm(event, ctx, core, guild, null);
    if (action === "form") return jobForm(event, ctx, core, guild, Number(first));
    if (action === "gone") {
      await ctx.sql.exec("delete from economy_jobs where guild_id = ? and id = ?", guild, Number(first));
      return jobsPage(ctx, core, guild, "Deleted.");
    }
    return jobCard(ctx, core, guild, Number(first));
  }
  if (area === "mp") return payForm(event, ctx, core, guild);
  if (first === "items") return itemsPage(ctx, core, guild);
  if (first === "jobs") return jobsPage(ctx, core, guild);
  if (first === "pay") return payPage(ctx, core, guild);
  if (first === "starter") return staffCard(ctx, core, guild, await starterShop(ctx, core, guild, event.user.id));
  if (first === "boost") return boostForm(event, ctx, core, guild);
  if (first === "unboost") return staffCard(ctx, core, guild, (await endBoost(core, guild, null)) ? "The coin boost ended." : "No boost is on.");
  if (first === "announce") {
    const s = await core.settings(guild);
    if (!boostOn(s, Date.now())) return staffCard(ctx, core, guild, "No boost is on.");
    const posted = await core.post({ guild, channel: event.channel, purpose: "boost" }, boostLine(s.boostX, s.boostUntil));
    return staffCard(ctx, core, guild, posted.ok ? `Announced in ${channelMention(event.channel)}.` : "I can't post here. Add me to this channel first.");
  }
  if (first === "post") {
    const posted = await core.post({ guild, channel: event.channel, purpose: "shop" }, SHOP_POST);
    return staffCard(ctx, core, guild, posted.ok ? `Posted the shop in ${channelMention(event.channel)}.` : "I can't post here. Add me to this channel first.");
  }
  if (first === "reset") return resetConfirm();
  if (first === "home") return staffCard(ctx, core, guild);
  return null;
}

async function itemCardById(ctx: Ctx, core: EconomyCore, guild: string, id: number): Promise<LayoutMessage> {
  const item = await getItem(ctx, guild, id);
  return item && !item.deleted ? itemCard(ctx, core, guild, item) : itemsPage(ctx, core, guild, "That item is gone.");
}

async function payForm(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string): Promise<LayoutMessage> {
  const role = event.selected?.role?.[0] ?? event.values?.[0];
  const amount = whole(event.fields?.amount ?? "", 0, 1_000_000);
  if (!role || amount === null) return payPage(ctx, core, guild, "Pick a role, and coins a day as a whole number.");
  if (role === guild) return payPage(ctx, core, guild, "Everyone has @everyone. Raise Daily coins in /settings instead.");
  if (amount === 0) await ctx.sql.exec("delete from economy_pay where guild_id = ? and role_id = ?", guild, role);
  else await ctx.sql.exec("insert into economy_pay (guild_id, role_id, amount) values (?, ?, ?) on conflict (guild_id, role_id) do update set amount = excluded.amount", guild, role, amount);
  return payPage(ctx, core, guild, "Saved.");
}

async function boostForm(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string): Promise<LayoutMessage> {
  const x = Number((event.fields?.x ?? "").replace(/[×x]/gi, "").trim());
  const ms = parseDuration(event.fields?.length ?? "");
  if (!(x >= 1.1 && x <= 10) || ms === null || ms < 60_000 || ms > MAX_BOOST_MS) return staffCard(ctx, core, guild, "A boost's multiplier is from 1.1 to 10, for up to 14 days (like 2 and 48h).");
  const until = Date.now() + ms;
  const multiplier = Math.round(x * 10) / 10;
  await core.setSetting(guild, "boostX", multiplier);
  await core.setSetting(guild, "boostUntil", until);
  await core.timers.set({ guild, kind: "boost", key: "boost", when: new Date(until), data: { until } });
  await log(core, await core.settings(guild), guild, `🔥 ${safe(event.user.name)} started a coin boost. ${boostLine(multiplier, until)}`);
  return box([boostLine(multiplier, until), buttons(button("m:announce", "Announce it here", "primary"), button("m:unboost", "End it now", "danger"), back)]);
}

/**
 * End the boost: by staff (`until` null), or by its timer, which ends only the boost it was set for (a new one moved
 * it), so a late or repeated timer changes nothing. Whether one ended.
 */
export async function endBoost(core: EconomyCore, guild: string, until: number | null): Promise<boolean> {
  const s = await core.settings(guild);
  if (!s.boostX || (until !== null && s.boostUntil !== until)) return false;
  await core.setSetting(guild, "boostX", 0);
  await core.setSetting(guild, "boostUntil", 0);
  await log(core, s, guild, `🔥 The ${s.boostX}× coin boost ended.`);
  return true;
}
