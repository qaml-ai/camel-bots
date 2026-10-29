// `/coins manage`: the staff card (Manage Server, private) with the shop's items, jobs, role pay, the coin boost, the
// posted shop button, export and reset, and its five forms. Every button edits the private card in place: it is on a
// private reply to a Manage Server command (as leveling's reset button is), so no other check is needed. A form can't
// start with an item's values, so the card above it shows them; empty fields keep them, and `none` clears one.
import type { InteractionEvent, LayoutMessage, Modal } from "camel-bots";
import { channelMention, fitText, parseDuration, plural, timestamp } from "../core/index.ts";
import { REQUEST_TICKET_TYPE } from "./items.ts";
import { resetConfirm } from "./admin.ts";
import { addItem, about, ensureSeeded, realMoney, REAL_MONEY_TEXT, SHOP_POST, starterShop } from "./shop.ts";
import { MAX_JOBS, writeLines } from "./work.ts";
import { beside, box, button, buttons, cmd, DAY, inWords, lines, log, money, noPing, reread, roleName, safe, select, type Here } from "./format.ts";
import { boostOn } from "./settings.ts";
import { getItem, listItems, listJobs, listPay, nextIds, type Item } from "./store.ts";

const CLEARS = "Empty keeps it. none clears it.";
const field = (id: string, label: string, max: number, placeholder = CLEARS, style: "short" | "paragraph" = "short") => ({ id, label, style, required: false, max, placeholder });
const role = (id: string, label: string, required = false) => ({ id, label, type: "roleSelect" as const, required });

/** The staff card's forms (in the manifest: a form opens only as a button's or select's first answer). */
export const MODALS: Record<string, Modal> = {
  "economy-item": { title: "A shop item", fields: [
    field("name", "Name", 60, "Like VIP for a week"), field("price", "Price", 13, "A whole number of coins"), role("role", "Role it gives"),
    field("duration", "How long the role lasts", 20, "Like 7d. Empty: for good. none clears it."), field("stock", "Stock", 10, "Empty: no limit. none clears it."),
  ] },
  "economy-item-more": { title: "Details and limits", fields: [
    field("description", "Description", 200, CLEARS, "paragraph"), field("limit", "Each member can buy", 10, "Empty: no limit. none clears it."),
    role("needs", "Only members with this role can buy"), field("reply", "Message after buying or using", 300, CLEARS, "paragraph"),
    { id: "tell", label: "Tell staff when it's used", type: "checkbox" },
  ] },
  "economy-job": { title: "A job", fields: [
    field("name", "Name", 40, "Like Police officer. none deletes the job."), role("role", "Needs this role"),
    field("min", "Least pay", 9, "Coins a shift"), field("max", "Most pay", 9, "Coins a shift"),
    field("lines", "What they do", 1000, "One line each. {coins} is the pay. Empty: written for you.", "paragraph"),
  ] },
  "economy-pay": { title: "Role pay", fields: [role("role", "Role", true), field("amount", "Coins a day", 9, "0 removes it")] },
  "economy-boost": { title: "Coin boost", fields: [field("x", "Multiplier", 4, "From 1.1 to 10, like 2"), field("length", "For how long", 10, "Like 48h, up to 14 days")] },
};

/** The most a boost lasts. */
export const MAX_BOOST_MS = 14 * DAY;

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
const EMOJI = /^(<a?:\w{2,32}:\d{17,20}>|(\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3)[\uFE0F\u200D\p{Extended_Pictographic}\p{Emoji_Modifier}]*)$/u;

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
    buttons(button("m:boost", "Coin boost", "secondary", { modal: "economy-boost" }), boosted && button("m:unboost", "End boost"), button("m:post", "Post the shop here"), button("export:1", "Export"), button("m:reset", "Reset everyone", "danger")),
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
    buttons(button(`mi:${id}:form`, "Change", "primary", { modal: "economy-item" }), button(`mi:${id}:more`, "Details and limits", "secondary", { modal: "economy-item-more" }),
      button(`mi:${id}:${item.hidden ? "unhide" : "hide"}`, item.hidden ? "Show in shop" : "Hide from shop"), button(`mi:${id}:delete`, "Delete", "danger"), button("m:items", "Back")),
    "-# Forms can't start with these values. Empty fields keep them, and none clears one.",
  ]);
}

/** Why a role can't be a shop role ("" when it can). */
async function roleProblem(h: Here, roleId: string): Promise<string> {
  const found = roleId === h.guild ? undefined : (await h.ctx.discord.listRoles(h.guild)).find(known => known.id === roleId);
  if (!found || found.managed) return `I can't give ${roleName(roleId, found?.name)}. My role must be above it, and I need Manage Roles.`;
  if ((await h.core.module("leveling")?.rewardRoles(h.guild))?.includes(roleId)) return `${roleName(roleId, found.name)} is a level reward, so the shop can't sell it.`;
  return "";
}

/** The real-money check, said and logged. "" when the item is fine. */
async function moneyProblem(h: Here, staff: string, name: string, description: string): Promise<string> {
  if (!(await realMoney(h, name, description))) return "";
  await log(h, `🚫 ${safe(staff)} tried to add ${safe(name)} to the shop. Coins can't buy things that cost real money.`);
  return REAL_MONEY_TEXT;
}

/** The item form: a new item (`old` null) or changes to one. */
async function itemForm(h: Here, event: InteractionEvent, old: Item | null): Promise<LayoutMessage> {
  const name = fitText(typed(event, "name") || old?.name || "", 60), priceText = typed(event, "price"), given = picked(event, "role");
  if (!name || (!priceText && !old)) return itemsPage(h, "Give the item a name and a price.");
  const price = priceText ? whole(priceText, 1, 1_000_000_000) : old!.price;
  if (price === null) return itemsPage(h, "The price is a whole number from 1 to 1,000,000,000.");
  const duration = kept(event, "duration", old?.duration_ms ?? null, text => {
    const ms = parseDuration(text);
    return ms !== null && ms >= 60_000 && ms <= 365 * DAY ? ms : null;
  });
  if (duration === undefined) return itemsPage(h, "How long the role lasts is a time like 7d or 12h, up to a year.");
  const stock = kept(event, "stock", old?.stock ?? null, text => whole(text, 0, 1_000_000_000));
  if (stock === undefined) return itemsPage(h, "Stock is a whole number, or none for no limit.");
  const why = (given && given.id !== old?.role_id ? await roleProblem(h, given.id) : "") || (name !== old?.name ? await moneyProblem(h, event.user.name, name, old?.description ?? "") : "");
  if (why) return itemsPage(h, why);
  const roleId = given?.id ?? old?.role_id ?? null, roleNamed = given?.name ?? old?.role_name ?? "";
  if (!old) {
    const id = await addItem(h, { name, price, description: "", roleId, roleName: roleNamed, durationMs: duration, stock }, event.user.id);
    return itemCard(h, (await getItem(h.ctx, h.guild, id))!, `Added ${safe(name)} to the shop.`);
  }
  await h.ctx.sql.exec("update economy_items set name = ?, price = ?, role_id = ?, role_name = ?, duration_ms = ?, stock = ? where guild_id = ? and id = ?", name, price, roleId, roleNamed, duration, stock, h.guild, old.id);
  return itemCard(h, (await getItem(h.ctx, h.guild, old.id))!, "Saved.");
}

/** Details and limits. */
async function moreForm(h: Here, event: InteractionEvent, item: Item): Promise<LayoutMessage> {
  const words = (id: string, was: string, max: number) => fitText(kept(event, id, was, text => text) ?? "", max);
  const description = words("description", item.description, 200), reply = words("reply", item.reply, 300);
  const limit = kept(event, "limit", item.per_member, text => whole(text, 1, 1_000_000));
  if (limit === undefined) return itemCard(h, item, "Each member can buy a whole number, or none for no limit.");
  const tell = event.checked?.tell === true;
  if (tell && !h.s.requestChannel && !h.s.logChannel && !(REQUEST_TICKET_TYPE && h.core.module("tickets"))) return itemCard(h, item, "Pick a request or log channel in /settings first, so I can tell staff.");
  const why = description !== item.description ? await moneyProblem(h, event.user.name, item.name, description) : "";
  if (why) return itemCard(h, item, why);
  await h.ctx.sql.exec("update economy_items set description = ?, reply = ?, per_member = ?, needs_role = ?, tell_staff = ? where guild_id = ? and id = ?",
    description, reply, limit, picked(event, "needs")?.id ?? item.needs_role, tell ? 1 : 0, h.guild, item.id);
  return itemCard(h, (await getItem(h.ctx, h.guild, item.id))!, "Saved.");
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

/** The job form: a new job, or (from the select) changes to one; `none` as its name deletes it. */
async function jobForm(h: Here, event: InteractionEvent, id: number | null): Promise<LayoutMessage> {
  const jobs = await listJobs(h.ctx, h.guild), old = jobs.find(job => job.id === id) ?? null;
  if (old && typed(event, "name").toLowerCase() === "none") {
    await h.ctx.sql.exec("delete from economy_jobs where guild_id = ? and id = ?", h.guild, old.id);
    return jobsPage(h, `Deleted ${safe(old.name)}.`);
  }
  if (!old && jobs.length >= MAX_JOBS) return jobsPage(h, `A server has ${MAX_JOBS} jobs at most.`);
  const name = fitText(typed(event, "name") || old?.name || "", 40);
  const pay = (key: string, was?: number) => (typed(event, key) ? whole(typed(event, key), 0, 1_000_000) : was ?? null);
  const low = pay("min", old?.pay_min), high = pay("max", old?.pay_max);
  if (!name || low === null || high === null) return jobsPage(h, "Give the job a name, and its least and most pay as whole numbers.");
  const written = typed(event, "lines").split("\n").map(line => line.trim()).filter(Boolean).map(line => (line.includes("{coins}") ? line : `${line} You earned {coins}.`));
  const jobLines = written.length ? written.join("\n") : old?.lines || (await writeLines(h.ctx, name));
  const jobId = old?.id ?? (await nextIds(h.ctx, h.guild, "job"));
  await h.ctx.sql.exec(
    "insert into economy_jobs (guild_id, id, name, role_id, pay_min, pay_max, lines) values (?, ?, ?, ?, ?, ?, ?) on conflict (guild_id, id) do update set name = excluded.name, role_id = excluded.role_id, pay_min = excluded.pay_min, pay_max = excluded.pay_max, lines = excluded.lines",
    h.guild, jobId, name, picked(event, "role")?.id ?? old?.role_id ?? null, Math.min(low, high), Math.max(low, high), jobLines);
  return jobsPage(h, `Saved ${safe(name)}.${jobLines ? ` What they do: ${noPing(jobLines.split("\n")[0]!)}` : ""}`);
}

async function payPage(h: Here, said = ""): Promise<LayoutMessage> {
  const pays = await listPay(h.ctx, h.guild);
  return box([
    lines(notice(said), "## Role pay", ...pays.map(pay => `Members with ${roleName(pay.role_id, pay.role_name)} get ${money(h, pay.amount)} more with each daily.`),
      pays.length ? "-# Pay from several roles adds up. Set a role's pay to 0 to remove it." : "None yet. Members with a role can get more coins with each daily."),
    buttons(button("mp:form", "Add role pay", "primary", { modal: "economy-pay" }), BACK),
  ]);
}

async function payForm(h: Here, event: InteractionEvent): Promise<LayoutMessage> {
  const given = picked(event, "role"), amount = whole(typed(event, "amount"), 0, 1_000_000);
  if (!given || amount === null) return payPage(h, "Pick a role, and coins a day as a whole number.");
  if (given.id === h.guild) return payPage(h, "Everyone has @everyone. Raise Daily coins in /settings instead.");
  if (amount === 0) await h.ctx.sql.exec("delete from economy_pay where guild_id = ? and role_id = ?", h.guild, given.id);
  else await h.ctx.sql.exec("insert into economy_pay (guild_id, role_id, role_name, amount) values (?, ?, ?, ?) on conflict (guild_id, role_id) do update set role_name = excluded.role_name, amount = excluded.amount", h.guild, given.id, given.name, amount);
  return payPage(h, "Saved.");
}

/** A boost's line: what it does and until when. */
const boostLine = (x: number, until: number) => `🔥 ${x}× coins until ${timestamp(until, "f")}. Daily, work, chat and role pay count ${x === 2 ? "double" : `${x} times`}.`;

async function boostForm(h: Here, event: InteractionEvent): Promise<LayoutMessage> {
  const x = Math.round(Number(typed(event, "x").replace(/[×x]/gi, "")) * 10) / 10, ms = parseDuration(typed(event, "length"));
  if (!(x >= 1.1 && x <= 10) || ms === null || ms < 60_000 || ms > MAX_BOOST_MS) return staffCard(h, "A boost's multiplier is from 1.1 to 10, for up to 14 days (like 2 and 48h).");
  const until = h.now + ms;
  await h.core.setSetting(h.guild, "boostX", x);
  await h.core.setSetting(h.guild, "boostUntil", until);
  await h.core.timers.set({ guild: h.guild, kind: "boost", key: "boost", when: new Date(until), data: { until } });
  await log(h, `🔥 ${safe(event.user.name)} started a coin boost. ${boostLine(x, until)}`);
  return box([boostLine(x, until), buttons(button("m:announce", "Announce it here", "primary"), button("m:unboost", "End it now", "danger"), BACK)]);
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

/** The staff card's buttons, selects and forms: `economy:m:<page>`, `mi:<item>:<action>`, `mj:…`, `mp:form`. */
export async function manageClick(h: Here, event: InteractionEvent, [area = "", first = "", action = ""]: string[]): Promise<LayoutMessage | null> {
  const value = Number(event.values?.[0]);
  if (area === "mj") return jobForm(h, event, first === "pick" ? value : null);
  if (area === "mp") return payForm(h, event);
  if (area === "mi") {
    if (first === "new") return itemForm(h, event, null);
    const item = await getItem(h.ctx, h.guild, first === "pick" ? value : Number(first));
    if (!item || item.deleted) return itemsPage(h, "That item is gone.");
    if (action === "form") return itemForm(h, event, item);
    if (action === "more") return moreForm(h, event, item);
    if (action === "delete") return box([`Delete ${safe(item.name)}? It leaves the shop for good. Members keep what they bought.`, buttons(button(`mi:${item.id}:gone`, "Delete", "danger"), button(`mi:${item.id}:show`, "Back"))]);
    if (action === "gone") {
      // The row stays, marked deleted, so members' items keep their names.
      await h.ctx.sql.exec("update economy_items set deleted = 1 where guild_id = ? and id = ?", h.guild, item.id);
      return itemsPage(h, `Deleted ${safe(item.name)}.`);
    }
    if (action === "hide" || action === "unhide") await h.ctx.sql.exec("update economy_items set hidden = ? where guild_id = ? and id = ?", action === "hide" ? 1 : 0, h.guild, item.id);
    return itemCard(h, (await getItem(h.ctx, h.guild, item.id))!);
  }
  switch (first) {
    case "items": return itemsPage(h);
    case "jobs": return jobsPage(h);
    case "pay": return payPage(h);
    case "starter": return staffCard(h, await starterShop(h, event.user.id));
    case "boost": return boostForm(h, event);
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
